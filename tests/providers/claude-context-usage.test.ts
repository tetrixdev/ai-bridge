/**
 * `done.context` and `done.compactions`: how full the conversation is at the
 * end of a turn, and whether it was compacted on the way.
 *
 * The figure is the LAST main-assistant request's input side, never the
 * result's `usage` (a sum over every request of the turn, which is the cost).
 * The tool-results fixture is a real turn of Claude Code 2.1.261 with two tool
 * calls, so three requests; the compaction frames are shaped as Claude Code
 * 2.1.323 writes them for `/compact` and for an automatic compaction.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import { ClaudeAdapter } from '../../src/providers/claude.js';
import type { AdapterStreamEvent } from '../../src/providers/base.js';
import type { AiRequestMessage } from '../../src/protocol/types.js';

vi.mock('../../src/providers/claude-capabilities.js', () => ({
  supportsPartialMessages: () => Promise.resolve(true),
  resetPartialMessageSupportCache: () => {},
  noteCliRejectedPartialFlag: () => false,
}));

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
/** A folder with no settings in it, so the machine's own never count. */
const EMPTY = mkdtempSync(join(tmpdir(), 'context-usage-'));
afterAll(() => rmSync(EMPTY, { recursive: true, force: true }));

async function replay(source: { fixture: string } | { lines: unknown[] }, bridgeEnv: Record<string, string> = {}): Promise<AdapterStreamEvent[]> {
  let path: string;
  if ('fixture' in source) {
    path = join(FIXTURES, source.fixture);
  } else {
    path = join(EMPTY, `stream-${Math.random().toString(36).slice(2)}.ndjson`);
    writeFileSync(path, source.lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }

  class Replay extends ClaudeAdapter {
    protected override spawnCli(): ChildProcessByStdio<Writable | null, Readable, Readable> {
      return spawn(
        process.execPath,
        ['-e', 'process.stdout.write(require("fs").readFileSync(process.argv[1], "utf8"))', path],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      ) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    }
  }

  const request: AiRequestMessage = {
    type: 'ai_request',
    request_id: 'req_ctx',
    conversation_id: 'c',
    provider: 'claude',
    message: 'go',
    system_prompt: null,
    options: {},
    cli_session_id: null,
  };
  const events: AdapterStreamEvent[] = [];
  await new Replay().execute({
    request,
    requestId: request.request_id,
    tools: [],
    mcp: null,
    cliIsolation: 'native',
    workingDir: EMPTY,
    signal: new AbortController().signal,
    requestTimeoutSeconds: 30,
    silenceTimeoutSeconds: 0,
    cliSessionId: null,
    attachmentDir: null,
    bridgeEnv: { CLAUDE_CONFIG_DIR: EMPTY, ...bridgeEnv },
    bridgeAddendum: null,
  }, (e) => events.push(e));

  return events;
}

const doneOf = (events: AdapterStreamEvent[]) => {
  const done = events.filter((e) => e.event === 'done');
  expect(done).toHaveLength(1);

  return done[0].data as Record<string, unknown>;
};

const init = { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-sonnet-5', claude_code_version: '2.1.323' };
const assistant = (id: string, usage: Record<string, number>, parent?: string) => ({
  type: 'assistant',
  ...(parent ? { parent_tool_use_id: parent } : {}),
  session_id: 's1',
  message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage },
});
const boundary = (trigger: 'manual' | 'auto', pre: number, post: number) => ({
  type: 'system',
  subtype: 'compact_boundary',
  session_id: 's1',
  compact_metadata: { trigger, pre_tokens: pre, post_tokens: post },
});
const result = (usage: Record<string, number>) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: 's1',
  num_turns: 1,
  total_cost_usd: 0,
  usage,
  modelUsage: { 'claude-sonnet-5': { contextWindow: 1_000_000, maxOutputTokens: 64_000 } },
});
const zero = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

describe('done.context', () => {
  it('is the last request of a turn with two tool calls, not the summed usage', async () => {
    const data = doneOf(await replay({ fixture: 'claude-tool-results-turn.ndjson' }));

    // Summed for cost, as before.
    expect((data['usage'] as Record<string, number>)['cache_read_input_tokens']).toBe(66_013);
    // The third request: 2 + 163 + 23,800.
    expect(data['context']).toEqual({
      tokens: 23_965,
      model_window: 1_000_000,
      auto_compact_window: 400_000,
      auto_compact_source: 'auto',
      threshold: 367_000,
    });
    expect(data).not.toHaveProperty('compactions');
  });

  it('reports the window the environment sets', async () => {
    const data = doneOf(await replay({ fixture: 'claude-tool-results-turn.ndjson' }, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '600000' }));
    expect(data['context']).toMatchObject({ auto_compact_window: 600_000, auto_compact_source: 'env', threshold: 567_000 });
  });

  it('ignores a helper\'s requests, even the last one of the turn', async () => {
    const data = doneOf(await replay({
      lines: [
        init,
        assistant('m1', { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 20_000 }),
        assistant('h1', { input_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 500_000 }, 'toolu_helper'),
        result(zero),
      ],
    }));
    expect((data['context'] as Record<string, unknown>)['tokens']).toBe(20_105);
  });
});

describe('a window the CLI raised for this conversation', () => {
  // As Claude Code 2.1.345 writes it.
  const raised = (content = "Raised this conversation's auto-compact window from 400k to 501.3k tokens · /context to see why") => ({
    type: 'system', subtype: 'informational', level: 'notice', tag: 'auto_compact_window', session_id: 's1', content,
  });
  const turn = (notice: unknown) => ({
    lines: [
      init,
      assistant('m1', { input_tokens: 368_000 }),
      notice,
      assistant('m2', { input_tokens: 380_000 }),
      result(zero),
    ],
  });

  it('replaces the default window and its threshold', async () => {
    const data = doneOf(await replay(turn(raised())));
    expect(data['context']).toEqual({
      tokens: 380_000, model_window: 1_000_000, auto_compact_window: 501_300, auto_compact_source: 'auto', threshold: 468_300,
    });
  });

  it('never replaces a configured window, and an unreadable notice changes nothing', async () => {
    const configured = doneOf(await replay(turn(raised()), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '450000' }));
    expect(configured['context']).toMatchObject({ auto_compact_window: 450_000, auto_compact_source: 'env' });
    const reworded = doneOf(await replay(turn(raised('The window is bigger now'))));
    expect(reworded['context']).toMatchObject({ auto_compact_window: 400_000, threshold: 367_000 });
  });
});

describe('done.compactions', () => {
  it('a /compact-only turn: one manual entry, and no context (post_tokens leaves out the fixed part)', async () => {
    const events = await replay({ lines: [init, boundary('manual', 26_541, 7_874), result(zero)] });
    const data = doneOf(events);

    expect(data['compactions']).toEqual([{ trigger: 'manual', pre_tokens: 26_541, post_tokens: 7_874 }]);
    expect(data).not.toHaveProperty('context');
    // The boundary is no task and reaches the server as nothing else.
    expect(events.filter((e) => e.event === 'task')).toHaveLength(0);
  });

  it('an automatic compaction mid-turn: the request after it counts, the entry stays', async () => {
    const data = doneOf(await replay({
      lines: [
        init,
        assistant('m1', { input_tokens: 2, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 368_000 }),
        boundary('auto', 369_002, 41_800),
        assistant('m2', { input_tokens: 3, cache_creation_input_tokens: 41_800, cache_read_input_tokens: 20_000 }),
        result(zero),
      ],
    }));

    expect(data['compactions']).toEqual([{ trigger: 'auto', pre_tokens: 369_002, post_tokens: 41_800 }]);
    expect((data['context'] as Record<string, unknown>)['tokens']).toBe(61_803);
  });

  it('a compaction after the last request: no context, never post_tokens or the stale figure', async () => {
    const data = doneOf(await replay({
      lines: [
        init,
        assistant('m1', { input_tokens: 2, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 368_000 }),
        boundary('auto', 369_002, 41_800),
        result(zero),
      ],
    }));
    expect(data).not.toHaveProperty('context');
    expect(data['compactions']).toEqual([{ trigger: 'auto', pre_tokens: 369_002, post_tokens: 41_800 }]);
  });

  it('a helper\'s own compaction is not the conversation\'s', async () => {
    const data = doneOf(await replay({
      lines: [
        init,
        assistant('m1', { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 9_999 }),
        { ...boundary('auto', 180_000, 20_000), parent_tool_use_id: 'toolu_helper' },
        result(zero),
      ],
    }));
    expect(data).not.toHaveProperty('compactions');
    expect((data['context'] as Record<string, unknown>)['tokens']).toBe(10_000);
  });
});
