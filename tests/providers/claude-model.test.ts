/**
 * A resumed Claude turn with no requested model runs on what a fresh turn would
 * use (ANTHROPIC_MODEL, settings.json `model`, else `default`), so a Claude Code
 * update reaches running conversations. A requested model always wins; a fresh
 * turn's arguments are unchanged.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { ClaudeAdapter } from '../../src/providers/claude.js';
import { resumeModel } from '../../src/providers/claude-model.js';
import type { AdapterStreamEvent, ExecutionContext } from '../../src/providers/base.js';
import type { AiRequestMessage } from '../../src/protocol/types.js';

let workingDir: string;
let configDir: string;
const SID = '11111111-2222-3333-4444-555555555555';

beforeAll(() => {
  workingDir = realpathSync(mkdtempSync(join(tmpdir(), 'claude-model-')));
  configDir = join(workingDir, 'cfg');
  mkdirSync(configDir);
});

afterAll(() => {
  rmSync(workingDir, { recursive: true, force: true });
});

async function launch(
  options: Record<string, unknown>,
  cliSessionId: string | null,
  bridgeEnv: Record<string, string | null> = {},
): Promise<string[]> {
  let recorded: string[] = [];
  class Probe extends ClaudeAdapter {
    protected override spawnCli(
      _command: string,
      args: string[],
      env: NodeJS.ProcessEnv,
      stdinInput?: string,
      cwd?: string,
    ): ChildProcessByStdio<Writable | null, Readable, Readable> {
      recorded = args;
      return spawn(process.execPath, ['-e', ''], {
        env,
        cwd,
        stdio: [stdinInput !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    }
  }
  const request = {
    type: 'ai_request', request_id: 'req_model', conversation_id: 'conv_1', provider: 'x',
    message: 'hi', system_prompt: null, options, cli_session_id: cliSessionId,
  } as AiRequestMessage;
  const context: ExecutionContext = {
    request, requestId: request.request_id, tools: [], mcp: null, cliIsolation: 'workspace',
    workingDir, signal: new AbortController().signal, requestTimeoutSeconds: 30,
    silenceTimeoutSeconds: 0, cliSessionId, attachmentDir: null, bridgeEnv, bridgeAddendum: null,
  };
  await new Probe().execute(context, (_e: AdapterStreamEvent) => undefined);
  return recorded;
}

const modelOf = (args: string[]): string | null => {
  const i = args.indexOf('--model');
  return i >= 0 ? args[i + 1]! : null;
};

describe('resumeModel()', () => {
  const none = (): string => { throw new Error('ENOENT'); };
  it('takes ANTHROPIC_MODEL first', () => {
    expect(resumeModel({ ANTHROPIC_MODEL: 'sonnet' }, () => '{"model":"haiku"}')).toBe('sonnet');
  });
  it('then the model in settings.json, under CLAUDE_CONFIG_DIR when set', () => {
    let read = '';
    expect(resumeModel({ CLAUDE_CONFIG_DIR: '/x' }, (p) => { read = p; return '{"model":"haiku"}'; })).toBe('haiku');
    expect(read).toBe('/x/settings.json');
  });
  it('else default, also for a missing or broken settings file', () => {
    expect(resumeModel({ HOME: '/nowhere' }, none)).toBe('default');
    expect(resumeModel({ HOME: '/nowhere' }, () => 'not json')).toBe('default');
    expect(resumeModel({ HOME: '/nowhere' }, () => '{"model":""}')).toBe('default');
    expect(resumeModel({ HOME: '/nowhere' }, () => 'null')).toBe('default');
  });
});

describe('claude --model on a resume', () => {
  it('passes what a fresh turn would use when the request names no model', async () => {
    const args = await launch({}, SID, { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_MODEL: null });
    expect(args).toContain('--resume');
    expect(modelOf(args)).toBe('default');
  });

  it('follows ANTHROPIC_MODEL and settings.json as the CLI would', async () => {
    writeFileSync(join(configDir, 'settings.json'), '{"model":"opus"}');
    expect(modelOf(await launch({}, SID, { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_MODEL: null }))).toBe('opus');
    expect(modelOf(await launch({}, SID, { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_MODEL: 'sonnet' }))).toBe('sonnet');
    rmSync(join(configDir, 'settings.json'));
  });

  it('keeps a requested model, once', async () => {
    const args = await launch({ model: 'haiku' }, SID);
    expect(modelOf(args)).toBe('haiku');
    expect(args.filter((a) => a === '--model')).toHaveLength(1);
  });

  it('adds nothing to a fresh turn without a model', async () => {
    expect(await launch({}, null)).not.toContain('--model');
  });
});
