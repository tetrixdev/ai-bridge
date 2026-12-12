/**
 * The Codex adapter against what Codex CLI 0.177.3 takes and writes.
 *
 * Each case is a failure seen on a real Codex 0.177.3 (ChatGPT sign-in,
 * gpt-6.3-astra), replayed here without spending a turn:
 * - the default model the adapter named (`gpt-5.3-codex`) is refused on a
 *   ChatGPT sign-in, so a chat with no model failed;
 * - a fresh session's prompt (system prompt + folded history) went in as ONE
 *   argument, and past 128 KB the spawn died with `spawn E2BIG`;
 * - a non-fatal error ITEM (a warning) ended the turn;
 * - image attachments were only named as paths, never handed over as images;
 * - `options.effort` was ignored;
 * - Codex's own shell commands and file edits never reached the chat.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { CodexAdapter, codexErrorCode, resetCodexCdProbe, setCodexCdProbe } from '../../src/providers/codex.js';
import type { AdapterStreamEvent, ExecutionContext } from '../../src/providers/base.js';

interface Run {
  args: string[];
  stdin: string | undefined;
  events: AdapterStreamEvent[];
}

let codexHome: string;
const savedCodexHome = process.env['CODEX_HOME'];

beforeEach(() => {
  codexHome = mkdtempSync(join(tmpdir(), 'codex-home-'));
  process.env['CODEX_HOME'] = codexHome;
  // As Codex 0.177.3 answers it, whatever is installed where the suite runs.
  setCodexCdProbe(true);
});

afterEach(() => {
  rmSync(codexHome, { recursive: true, force: true });
  resetCodexCdProbe();
  if (savedCodexHome === undefined) delete process.env['CODEX_HOME'];
  else process.env['CODEX_HOME'] = savedCodexHome;
});

/** Run the real adapter with a fake codex that prints `lines`; record what it was given. */
async function run(
  lines: unknown[],
  overrides: Partial<ExecutionContext> & { options?: Record<string, unknown>; systemPrompt?: string | null } = {},
): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'codex-cli-'));
  const path = join(dir, 'stream.ndjson');
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const seen: { args: string[]; stdin: string | undefined } = { args: [], stdin: undefined };

  class Fake extends CodexAdapter {
    protected override spawnCli(
      _command: string,
      args: string[],
      _env: NodeJS.ProcessEnv,
      stdinInput?: string,
    ): ChildProcessByStdio<Writable | null, Readable, Readable> {
      seen.args = args;
      seen.stdin = stdinInput;
      return spawn(
        process.execPath,
        ['-e', 'process.stdout.write(require("fs").readFileSync(process.argv[1], "utf8"))', path],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      ) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    }
  }

  const { options, systemPrompt, ...context } = overrides;
  const events: AdapterStreamEvent[] = [];
  try {
    await new Fake().execute({
      request: {
        type: 'ai_request', request_id: 'req_1', conversation_id: 'c', provider: 'codex',
        message: 'hello there', system_prompt: systemPrompt ?? null, options: options ?? {},
        cli_session_id: context.cliSessionId ?? null,
      },
      requestId: 'req_1',
      tools: [],
      mcp: null,
      cliIsolation: 'isolated',
      workingDir: process.cwd(),
      signal: new AbortController().signal,
      requestTimeoutSeconds: 30,
      silenceTimeoutSeconds: 0,
      cliSessionId: null,
      attachmentDir: null,
      bridgeEnv: {},
      bridgeAddendum: null,
      ...context,
    }, (e) => events.push(e));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { ...seen, events };
}

const OK_TURN = [
  { type: 'thread.started', thread_id: 't1' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Hi.', phase: 'final_answer' } },
  { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } },
];

/** The value after `flag`, or undefined. */
function after(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

describe('codex model', () => {
  it('names no model when the request names none, so the CLI default runs', async () => {
    const r = await run(OK_TURN);
    expect(r.args).not.toContain('-m');
    expect(r.args.join(' ')).not.toContain('gpt-5.3-codex');
  });

  it('passes the model the request names, on a new and on a resumed session', async () => {
    const fresh = await run(OK_TURN, { options: { model: 'gpt-6.3-astra' } });
    expect(after(fresh.args, '-m')).toBe('gpt-6.3-astra');

    const resumed = await run(OK_TURN, { options: { model: 'gpt-6.3-astra' }, cliSessionId: 't1' });
    expect(resumed.args.slice(0, 3)).toEqual(['exec', 'resume', 't1']);
    expect(after(resumed.args, '-m')).toBe('gpt-6.3-astra');
  });

  it('lists the cached models, hides hidden ones, and marks the configured default', async () => {
    writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
      models: [
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list' },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list' },
        { slug: 'codex-auto-review', display_name: 'Review', visibility: 'hide' },
      ],
    }));
    writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.2-sol"\n[mcp_servers.x]\nmodel = "no"\n');
    const models = await new CodexAdapter().listModels();
    expect(models.map((m) => m.id)).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol']);
    expect(models.filter((m) => m.is_default).map((m) => m.id)).toEqual(['gpt-6.2-sol']);
  });

  it('lists nothing, rather than a model that may be refused, without a cache', async () => {
    expect(await new CodexAdapter().listModels()).toEqual([]);
  });
});

describe('codex arguments', () => {
  // Exactly what Codex 0.177.3 accepts: `codex exec --help` and
  // `codex exec resume --help` (which has no --cd).
  it('starts a new session with flags `codex exec` takes', async () => {
    const r = await run(OK_TURN, { options: { model: 'gpt-6.3-astra' }, workingDir: '/w' });
    expect(r.args).toEqual([
      'exec', '--json', '--skip-git-repo-check', '-m', 'gpt-6.3-astra',
      '-c', 'model_reasoning_summary=detailed', '-c', 'sandbox_mode=read-only',
      '--cd', '/w', '--', '-',
    ]);
  });

  it('resumes without --cd, which `codex exec resume` refuses', async () => {
    const r = await run(OK_TURN, { options: { model: 'gpt-6.3-astra' }, cliSessionId: 't1', workingDir: '/w' });
    expect(r.args).toEqual([
      'exec', 'resume', 't1', '--json', '--skip-git-repo-check', '-m', 'gpt-6.3-astra',
      '-c', 'model_reasoning_summary=detailed', '-c', 'sandbox_mode=read-only',
      '--', '-',
    ]);
  });
});

describe('codex prompt', () => {
  it('sends the prompt on stdin, not as an argument, however large', async () => {
    // Past 128 KB one argument fails the spawn with E2BIG (Linux MAX_ARG_STRLEN).
    const big = 'S'.repeat(200_000);
    const r = await run(OK_TURN, { systemPrompt: big });
    expect(r.args.slice(-2)).toEqual(['--', '-']);
    expect(r.args.every((a) => a.length < 10_000)).toBe(true);
    expect(r.stdin).toContain(big);
    expect(r.stdin).toContain('hello there');
  });

  it('sends only the message on a resumed session', async () => {
    const r = await run(OK_TURN, { systemPrompt: 'SYSTEM', cliSessionId: 't1' });
    expect(r.stdin).toBe('hello there');
    expect(r.args.slice(-2)).toEqual(['--', '-']);
  });
});

describe('codex images and effort', () => {
  it('hands image attachments over as images, one --image= per file', async () => {
    const png = join(codexHome, 'shot.png');
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const jpg = join(codexHome, 'photo.jpg');
    writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
    const fakePng = join(codexHome, 'fake.png');
    writeFileSync(fakePng, 'not an image at all');
    const r = await run(OK_TURN, {
      attachments: [
        { path: png, mimeType: 'image/png' },
        { path: join(codexHome, 'notes.txt'), mimeType: 'text/plain' },
        { path: jpg, mimeType: 'IMAGE/JPEG' },
        // Labelled an image and is not: stays a path, rather than failing the turn.
        { path: fakePng, mimeType: 'image/png' },
      ],
    });
    expect(r.args.filter((a) => a.startsWith('--image'))).toEqual([`--image=${png}`, `--image=${jpg}`]);
    // The `=` form: nothing after it can be read as another image.
    expect(r.args.indexOf(`--image=${jpg}`)).toBeLessThan(r.args.indexOf('--'));
  });

  it('passes options.effort as model_reasoning_effort', async () => {
    const r = await run(OK_TURN, { options: { model: 'gpt-6.3-astra', effort: 'xhigh' } });
    expect(r.args).toContain('model_reasoning_effort=xhigh');
  });

  it('ignores an unknown level, and one the model does not list', async () => {
    writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
      models: [{ slug: 'small', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] }],
    }));
    const unknown = await run(OK_TURN, { options: { effort: 'turbo' } });
    expect(unknown.args.join(' ')).not.toContain('model_reasoning_effort');
    const unlisted = await run(OK_TURN, { options: { model: 'small', effort: 'max' } });
    expect(unlisted.args.join(' ')).not.toContain('model_reasoning_effort');
    const listed = await run(OK_TURN, { options: { model: 'small', effort: 'medium' } });
    expect(listed.args).toContain('model_reasoning_effort=medium');
    // No model named: the configured one decides.
    writeFileSync(join(codexHome, 'config.toml'), 'model = "small"\n');
    const configured = await run(OK_TURN, { options: { effort: 'max' } });
    expect(configured.args.join(' ')).not.toContain('model_reasoning_effort');
  });
});

describe('codex stream', () => {
  it('does not end the turn on a non-fatal error item', async () => {
    // As Codex 0.177.3 writes it before carrying on with the turn.
    const r = await run([
      { type: 'thread.started', thread_id: 't1' },
      { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Model metadata for `x` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.' } },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Still here.', phase: 'final_answer' } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    expect(r.events.some((e) => e.event === 'error')).toBe(false);
    expect(r.events.filter((e) => e.event === 'done')).toHaveLength(1);
    const text = r.events.filter((e) => e.event === 'block_delta').map((e) => (e.data as { content: string }).content).join('');
    expect(text).toBe('Still here.');
  });

  it('still ends the turn with the reason on turn.failed', async () => {
    const r = await run([
      { type: 'thread.started', thread_id: 't1' },
      { type: 'error', message: "The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account." },
      { type: 'turn.failed', error: { message: "The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account." } },
    ]);
    const errors = r.events.filter((e) => e.event === 'error');
    expect(errors).toHaveLength(1);
    expect((errors[0]!.data as { message: string }).message).toContain('not supported');
    expect(r.events.filter((e) => e.event === 'done')).toHaveLength(1);
  });

  it('shows a shell command when it starts and its output when it ends', async () => {
    const r = await run([
      { type: 'thread.started', thread_id: 't1' },
      { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'echo hello'", aggregated_output: '', exit_code: null, status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'echo hello'", aggregated_output: 'hello\n', exit_code: 0, status: 'completed' } },
      { type: 'item.started', item: { id: 'item_2', type: 'command_execution', command: 'false', aggregated_output: '', exit_code: null, status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'false', aggregated_output: '', exit_code: null, status: 'failed' } },
      ...OK_TURN.slice(2),
    ]);
    const starts = r.events.filter((e) => e.event === 'block_start' && (e.data as { block_type: string }).block_type === 'tool_call');
    expect(starts.map((e) => (e.data as { tool_name: string }).tool_name)).toEqual(['Bash', 'Bash']);
    const ids = starts.map((e) => (e.data as { tool_call_id: string }).tool_call_id);
    // Unique across the turns of a conversation, where Codex restarts at item_0.
    expect(ids).toEqual(['codex_req_1_item_1', 'codex_req_1_item_2']);
    const results = r.events.filter((e) => e.event === 'tool_result').map((e) => e.data as Record<string, unknown>);
    expect(results.map((x) => x['tool_call_id'])).toEqual(ids);
    expect(results[0]).toMatchObject({ result: 'hello\n', is_error: false });
    expect(results[1]).toMatchObject({ is_error: true });
    expect(String(results[1]!['result'])).toMatch(/^Error: /);
    // The call block precedes its result.
    const firstStart = r.events.indexOf(starts[0]!);
    const firstResult = r.events.findIndex((e) => e.event === 'tool_result');
    expect(firstStart).toBeLessThan(firstResult);
    const args = r.events.find((e) => e.event === 'block_delta')!.data as { content: string };
    expect(JSON.parse(args.content)).toEqual({ command: "/bin/bash -lc 'echo hello'" });
  });

  it('reports a call the turn ended under as failed, not running', async () => {
    const r = await run([
      { type: 'thread.started', thread_id: 't1' },
      { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'sleep 100', status: 'in_progress' } },
      { type: 'error', message: 'stream disconnected' },
      { type: 'turn.failed', error: { message: 'stream disconnected' } },
    ]);
    const results = r.events.filter((e) => e.event === 'tool_result').map((e) => e.data as Record<string, unknown>);
    expect(results).toEqual([expect.objectContaining({ tool_call_id: 'codex_req_1_item_1', is_error: true })]);
    // Before the error that ends the turn.
    expect(r.events.findIndex((e) => e.event === 'tool_result')).toBeLessThan(r.events.findIndex((e) => e.event === 'error'));
  });

  it('shows a call without an id once, whole, on completion', async () => {
    const r = await run([
      { type: 'thread.started', thread_id: 't1' },
      { type: 'item.started', item: { type: 'web_search', query: 'codex' } },
      { type: 'item.completed', item: { type: 'web_search', query: 'codex' } },
      ...OK_TURN.slice(2),
    ]);
    expect(r.events.filter((e) => e.event === 'block_start' && (e.data as { block_type: string }).block_type === 'tool_call')).toHaveLength(1);
    expect(r.events.filter((e) => e.event === 'tool_result')).toHaveLength(1);
  });

  it('names a bridge MCP tool as Claude does, and reports file changes', async () => {
    const r = await run([
      { type: 'thread.started', thread_id: 't1' },
      { type: 'item.started', item: { id: 'item_1', type: 'mcp_tool_call', server: 'bridge', tool: 'memory_query', arguments: { sql: 'SELECT 1' }, status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'item_1', type: 'mcp_tool_call', server: 'bridge', tool: 'memory_query', arguments: { sql: 'SELECT 1' }, result: { content: [{ type: 'text', text: '1' }] }, status: 'completed' } },
      { type: 'item.completed', item: { id: 'item_2', type: 'file_change', changes: [{ path: '/w/a.js', kind: 'update' }], status: 'completed' } },
      ...OK_TURN.slice(2),
    ]);
    const starts = r.events.filter((e) => e.event === 'block_start' && (e.data as { block_type: string }).block_type === 'tool_call');
    expect(starts.map((e) => (e.data as { tool_name: string }).tool_name)).toEqual(['mcp__bridge__memory_query', 'apply_patch']);
    const results = r.events.filter((e) => e.event === 'tool_result').map((e) => e.data as Record<string, unknown>);
    expect(results).toHaveLength(2);
    expect(results[1]).toMatchObject({ result: 'update /w/a.js', is_error: false });
  });
});

describe('codex limits', () => {
  it('keeps a local failure that mentions a quota a fault', () => {
    expect(codexErrorCode(null, 'failed to write rollout: Disk quota exceeded (os error 122)')).toBe('provider_error');
    expect(codexErrorCode(null, "You've hit your usage limit. Try again at 3:00 AM.")).toBe('rate_limited');
    expect(codexErrorCode(null, 'stream error: 429 Too Many Requests')).toBe('rate_limited');
  });

  it('reports a spent allowance as rate_limited, in Codex\'s own words', async () => {
    // Exactly as Codex 0.177.3 wrote it on 12 Dec 2026, workspace out of credits.
    const message = 'Your workspace is out of credits. Ask your workspace owner to refill in order to continue.';
    const r = await run([
      { type: 'thread.started', thread_id: 't1' },
      { type: 'turn.started' },
      { type: 'error', message },
      { type: 'turn.failed', error: { message } },
    ], { cliSessionId: 't1' });
    const errors = r.events.filter((e) => e.event === 'error').map((e) => e.data);
    expect(errors).toEqual([{ code: 'rate_limited', message }]);
    expect(r.events.filter((e) => e.event === 'done')).toHaveLength(1);
  });
});
