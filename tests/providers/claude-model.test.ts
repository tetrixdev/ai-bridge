/**
 * A resumed Claude turn with no requested model runs on what a fresh turn would
 * use (ANTHROPIC_MODEL, then `model` in Claude's settings files, else `default`), so a Claude Code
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
import { resumeModel, settingsFiles, setManagedSettingsPathForTests } from '../../src/providers/claude-model.js';
import { noteDetectedClaudeVersion, getDetectedClaudeVersion } from '../../src/providers/subagent-prompt.js';
import type { AdapterStreamEvent, ExecutionContext } from '../../src/providers/base.js';
import type { AiRequestMessage } from '../../src/protocol/types.js';

let workingDir: string;
let configDir: string;
let savedVersion: string | null;
const SID = '11111111-2222-3333-4444-555555555555';

beforeAll(() => {
  workingDir = realpathSync(mkdtempSync(join(tmpdir(), 'claude-model-')));
  configDir = join(workingDir, 'cfg');
  mkdirSync(configDir);
  savedVersion = getDetectedClaudeVersion();
  noteDetectedClaudeVersion('2.1.354');
  setManagedSettingsPathForTests(join(workingDir, 'managed.json'));
});

afterAll(() => {
  noteDetectedClaudeVersion(savedVersion);
  setManagedSettingsPathForTests(null);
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
  const V = '2.1.354';
  beforeAll(() => setManagedSettingsPathForTests(null));
  afterAll(() => setManagedSettingsPathForTests(join(workingDir, 'managed.json')));
  const files = (map: Record<string, string>) => (p: string): string => {
    if (p in map) return map[p]!;
    throw new Error('ENOENT');
  };
  const env = { CLAUDE_CONFIG_DIR: '/u', ANTHROPIC_MODEL: undefined };
  const managed = '/etc/claude-code/managed-settings.json';

  it('reads the settings files highest first: managed, local, project, user', () => {
    expect(settingsFiles(env, '/w')).toEqual([managed, '/w/.claude/settings.local.json', '/w/.claude/settings.json', '/u/settings.json']);
    expect(settingsFiles({ HOME: '/h' }, null)).toEqual([managed, '/h/.claude/settings.json']);
  });

  it("takes ANTHROPIC_MODEL from a settings file's env block first, over the shell's", () => {
    expect(resumeModel({ ...env, ANTHROPIC_MODEL: 'sonnet' }, '/w', V, files({ '/u/settings.json': '{"env":{"ANTHROPIC_MODEL":"opus"}}' }))).toBe('opus');
  });

  it('then ANTHROPIC_MODEL from the environment, over any model setting', () => {
    expect(resumeModel({ ...env, ANTHROPIC_MODEL: 'sonnet' }, '/w', V, files({ [managed]: '{"model":"haiku"}' }))).toBe('sonnet');
    expect(resumeModel(env, '/w', V, files({ [managed]: '{"model":"haiku"}', '/u/settings.json': '{"env":{"ANTHROPIC_MODEL":"opus"}}' }))).toBe('opus');
  });

  it('finds the managed file per platform', () => {
    expect(settingsFiles({ HOME: '/h' }, null, 'darwin')[0]).toBe('/Library/Application Support/ClaudeCode/managed-settings.json');
    expect(settingsFiles({ HOME: '/h' }, null, 'win32')[0]).toBe('C:\\Program Files\\ClaudeCode\\managed-settings.json');
  });

  it('then the model of the highest-precedence file that sets one', () => {
    expect(resumeModel(env, '/w', V, files({ [managed]: '{"model":"haiku"}', '/u/settings.json': '{"model":"opus"}' }))).toBe('haiku');
    expect(resumeModel(env, '/w', V, files({ '/w/.claude/settings.json': '{"model":"haiku"}', '/u/settings.json': '{"model":"opus"}' }))).toBe('haiku');
    expect(resumeModel(env, '/w', V, files({ '/w/.claude/settings.local.json': '{"model":"sonnet"}', '/w/.claude/settings.json': '{"model":"haiku"}' }))).toBe('sonnet');
  });

  it('else default, also for missing, broken or empty settings', () => {
    expect(resumeModel(env, '/w', V, files({}))).toBe('default');
    expect(resumeModel(env, '/w', V, files({ '/u/settings.json': 'not json' }))).toBe('default');
    expect(resumeModel(env, '/w', V, files({ '/u/settings.json': '{"model":"  "}' }))).toBe('default');
    expect(resumeModel(env, '/w', V, files({ '/u/settings.json': 'null' }))).toBe('default');
  });

  it('passes nothing on a CLI older than 2.1.346 or not detected', () => {
    expect(resumeModel(env, '/w', '2.1.345', files({}))).toBeNull();
    expect(resumeModel(env, '/w', null, files({}))).toBeNull();
    expect(resumeModel(env, '/w', '2.1.346', files({}))).toBe('default');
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
    const args = await launch({ model: 'haiku' }, SID, { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_MODEL: null });
    expect(modelOf(args)).toBe('haiku');
    expect(args.filter((a) => a === '--model')).toHaveLength(1);
  });

  it('adds nothing on a CLI too old to be sure of it', async () => {
    noteDetectedClaudeVersion('2.1.300');
    try {
      expect(await launch({}, SID, { CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_MODEL: null })).not.toContain('--model');
    } finally {
      noteDetectedClaudeVersion('2.1.354');
    }
  });

  it('adds nothing to a fresh turn without a model', async () => {
    expect(await launch({}, null)).not.toContain('--model');
  });
});
