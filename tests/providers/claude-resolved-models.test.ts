/**
 * Which versions Claude Code would run, asked of a fake CLI that answers the
 * two control requests the way 2.1.357 does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askClaudeModels, claudeModelsFingerprint, folderModelSettings, resolveClaudeModels, type ModelSettings } from '../../src/providers/claude-resolved-models.js';
import { getBridgeWorkingDir } from '../../src/providers/env.js';

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'claude-models-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A `claude` that records its arguments and answers each request with the given body. */
function fakeClaude(answers: { initialize?: unknown; get_settings?: unknown }, silent = false, onStop = ''): string {
  const file = join(dir, 'claude');
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), token: process.env.AI_BRIDGE_TOKEN ?? null }));
const answers = ${JSON.stringify(answers)};
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (${silent}) return;
  const { request_id, request } = JSON.parse(line);
  console.log('not json');
  console.log('null');
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response: answers[request.subtype] } }));
});
setInterval(() => {}, 1000);
${onStop}
`);
  chmodSync(file, 0o755);
  return file;
}

const MODELS = [
  { value: 'default', resolvedModel: 'claude-opus-5-6' },
  { value: 'opus', resolvedModel: 'claude-opus-5-6' },
  { value: 'fable', resolvedModel: 'claude-fable-5-2' },
  { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5' },
  { value: 'sonnet' },
  null,
];

describe('askClaudeModels()', () => {
  it('takes the default from the settings answer, never from the `default` entry, and only the known aliases', async () => {
    const answer = await askClaudeModels({}, fakeClaude({ initialize: { models: MODELS }, get_settings: { applied: { model: 'claude-haiku-5-5' } } }));
    expect(answer).toEqual({ model: 'claude-haiku-5-5', aliases: { opus: 'claude-opus-5-6', fable: 'claude-fable-5-2' } });
  });

  it('runs in a folder of the bridge itself with every command switched off, without MCP servers, a saved session or the bridge token', async () => {
    process.env['AI_BRIDGE_TOKEN'] = 'secret';
    try {
      await askClaudeModels({ model: 'haiku' }, fakeClaude({ initialize: {}, get_settings: {} }));
    } finally {
      delete process.env['AI_BRIDGE_TOKEN'];
    }
    const { args, cwd, token } = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')) as { args: string[]; cwd: string; token: string | null };
    expect(cwd).toBe(realpathSync(getBridgeWorkingDir()));
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({
      model: 'haiku', disableAllHooks: true, apiKeyHelper: '', awsAuthRefresh: '', awsCredentialExport: '', gcpAuthRefresh: '', otelHeadersHelper: '',
    });
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence']));
    expect(token).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('lets Claude Code tidy up, and ends one that does not stop', async () => {
    const note = join(dir, 'note');
    const pid = join(dir, 'pid');
    const start = `fs.writeFileSync(${JSON.stringify(note)}, ''); fs.writeFileSync(${JSON.stringify(pid)}, String(process.pid));`;
    await askClaudeModels({}, fakeClaude({}, false, `${start} process.on('SIGTERM', () => { fs.rmSync(${JSON.stringify(note)}); process.exit(0); });`));
    await vi.waitFor(() => expect(existsSync(note)).toBe(false), { timeout: 1500 });

    await askClaudeModels({}, fakeClaude({}, false, `${start} process.on('SIGTERM', () => {});`));
    const stubborn = Number(readFileSync(pid, 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(stubborn, 0)).toThrow(), { timeout: 5000 });
  }, 10_000);

  it('gives nothing for malformed answers, a silent CLI or a missing one', async () => {
    expect(await askClaudeModels({}, fakeClaude({ initialize: { models: 'x' }, get_settings: { applied: { model: 7 } } }))).toEqual({ model: null, aliases: {} });
    expect(await askClaudeModels({}, fakeClaude({}, true), 300)).toBeNull();
    expect(await askClaudeModels({}, join(dir, 'nope'))).toBeNull();
  });
});

describe('resolveClaudeModels()', () => {
  const project = (name: string, settings: unknown): string => {
    const root = join(dir, name);
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify(settings));
    return root;
  };

  const OPUS = { opus: 'claude-opus-5-6' };

  it('asks only about folders whose own settings name a model, and lists only what differs', async () => {
    const plain = project('plain', { permissions: {} });
    const same = project('same', { model: 'opus' });
    const other = project('other', { env: { ANTHROPIC_MODEL: 'haiku' } });
    const pinned = project('pinned', { env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5' } });
    const mute = project('mute', { model: 'x' });
    const gateway = project('gateway', { model: 'opus', env: { ANTHROPIC_BASE_URL: 'https://example.test' } });
    const asked: ModelSettings[] = [];
    const report = await resolveClaudeModels([plain, same, other, pinned, mute, gateway], async (settings) => {
      asked.push(settings);
      if (settings.model === 'x') return null;
      if (settings.env?.['ANTHROPIC_MODEL']) return { model: 'claude-haiku-5-5', aliases: OPUS };
      return { model: 'claude-opus-5-6', aliases: settings.env ? {} : OPUS };
    });
    expect(asked).toHaveLength(5);
    expect(report).toEqual({
      default: 'claude-opus-5-6',
      aliases: OPUS,
      folders: [
        { path: other, default: 'claude-haiku-5-5' },
        { path: pinned, default: 'claude-opus-5-6', aliases: {} },
        { path: mute, default: null, aliases: {} },
        { path: gateway, default: null, aliases: {} },
      ],
    });
  });

  it('takes only what names a model from a folder, the local file first, never its commands or other variables', () => {
    const root = project('mixed', {
      model: 'opus', modelOverrides: { a: 'b' }, hooks: { SessionStart: [] }, awsAuthRefresh: 'run-me',
      env: { ANTHROPIC_MODEL: 'opus', PATH: '/evil', NODE_OPTIONS: '--require x', CLAUDE_CODE_USE_BEDROCK: 1 },
    });
    writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_MODEL: 'haiku' } }));
    expect(folderModelSettings(root)).toEqual({ model: 'opus', modelOverrides: { a: 'b' }, env: { ANTHROPIC_MODEL: 'haiku', CLAUDE_CODE_USE_BEDROCK: '1' } });
    expect(folderModelSettings(project('list', [1]))).toBeNull();
    expect(folderModelSettings(project('helper', { model: 'opus', apiKeyHelper: 'run-me' }))).toBe('unknown');
  });

  it.skipIf(process.platform === 'win32')('does not read a settings file that is a device or very large', () => {
    const root = project('endless', {});
    const file = join(root, '.claude', 'settings.json');
    rmSync(file);
    symlinkSync('/dev/zero', file);
    expect(folderModelSettings(root)).toBeNull();
    expect(claudeModelsFingerprint([root], { PATH: dir, HOME: dir })).toMatch(/^[0-9a-f]{64}$/);
    rmSync(file);
    writeFileSync(file, JSON.stringify({ model: 'opus', pad: 'x'.repeat(1024 * 1024) }));
    expect(folderModelSettings(root)).toBeNull();
  });

  it('reports nothing when Claude Code does not answer', async () => {
    expect(await resolveClaudeModels([], async () => null)).toBeNull();
    expect(await resolveClaudeModels([], async () => ({ model: null, aliases: {} }))).toBeNull();
  });
});

describe('claudeModelsFingerprint()', () => {
  it('changes with the settings of the user or a folder, the sign-in, the token and the CLI', () => {
    const claude = fakeClaude({});
    const env = { PATH: dir, HOME: dir };
    const seen = [claudeModelsFingerprint([dir], env)];
    expect(claudeModelsFingerprint([dir], env)).toBe(seen[0]);
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude', 'settings.json'), '{"model":"opus"}');
    seen.push(claudeModelsFingerprint([dir], env));
    utimesSync(claude, 1, 1);
    seen.push(claudeModelsFingerprint([dir], env));
    writeFileSync(join(dir, '.claude', '.credentials.json'), '{}');
    seen.push(claudeModelsFingerprint([dir], env));
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'another-account');
    seen.push(claudeModelsFingerprint([dir], env));
    vi.unstubAllEnvs();
    expect(new Set(seen).size).toBe(5);
    expect(existsSync(claude)).toBe(true);
  });
});
