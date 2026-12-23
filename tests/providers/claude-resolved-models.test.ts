/**
 * Which versions Claude Code would run, asked of a fake CLI that answers the
 * two control requests the way 2.1.357 does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askClaudeModels, claudeModelsFingerprint, resolveClaudeModels } from '../../src/providers/claude-resolved-models.js';

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'claude-models-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A `claude` that records its arguments and answers each request with the given body. */
function fakeClaude(answers: { initialize?: unknown; get_settings?: unknown }, silent = false): string {
  const file = join(dir, 'claude');
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify({ args: process.argv.slice(2), token: process.env.AI_BRIDGE_TOKEN ?? null }));
const answers = ${JSON.stringify(answers)};
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (${silent}) return;
  const { request_id, request } = JSON.parse(line);
  console.log('not json');
  console.log('null');
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response: answers[request.subtype] } }));
});
setInterval(() => {}, 1000);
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
    const answer = await askClaudeModels(dir, fakeClaude({ initialize: { models: MODELS }, get_settings: { applied: { model: 'claude-haiku-5-5' } } }));
    expect(answer).toEqual({ model: 'claude-haiku-5-5', aliases: { opus: 'claude-opus-5-6', fable: 'claude-fable-5-2' } });
  });

  it('runs without hooks, MCP servers, a saved session or a message, and without the bridge token', async () => {
    process.env['AI_BRIDGE_TOKEN'] = 'secret';
    try {
      await askClaudeModels(dir, fakeClaude({ initialize: {}, get_settings: {} }));
    } finally {
      delete process.env['AI_BRIDGE_TOKEN'];
    }
    const { args, token } = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')) as { args: string[]; token: string | null };
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({ disableAllHooks: true });
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence']));
    expect(token).toBeNull();
  });

  it('gives nothing for malformed answers, a silent CLI or a missing one', async () => {
    expect(await askClaudeModels(dir, fakeClaude({ initialize: { models: 'x' }, get_settings: { applied: { model: 7 } } }))).toEqual({ model: null, aliases: {} });
    expect(await askClaudeModels(dir, fakeClaude({}, true), 300)).toBeNull();
    expect(await askClaudeModels(dir, join(dir, 'nope'))).toBeNull();
  });
});

describe('resolveClaudeModels()', () => {
  const project = (name: string, settings: unknown): string => {
    const root = join(dir, name);
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify(settings));
    return root;
  };

  it('asks a folder only when its own settings name a model, and lists it only when it differs', async () => {
    const plain = project('plain', { permissions: {} });
    const same = project('same', { model: 'opus' });
    const other = project('other', { env: { ANTHROPIC_MODEL: 'haiku' } });
    const mute = project('mute', { model: 'x' });
    const asked: string[] = [];
    const report = await resolveClaudeModels([plain, same, other, mute], async (cwd) => {
      asked.push(cwd);
      if (cwd === mute) return null;
      return { model: cwd === other ? 'claude-haiku-5-5' : 'claude-opus-5-6', aliases: { opus: 'claude-opus-5-6' } };
    });
    expect(asked).not.toContain(plain);
    expect(report).toEqual({
      default: 'claude-opus-5-6',
      aliases: { opus: 'claude-opus-5-6' },
      folders: [{ path: other, default: 'claude-haiku-5-5' }, { path: mute, default: null }],
    });
  });

  it('reports nothing when Claude Code does not answer', async () => {
    expect(await resolveClaudeModels([], async () => null)).toBeNull();
    expect(await resolveClaudeModels([], async () => ({ model: null, aliases: {} }))).toBeNull();
  });
});

describe('claudeModelsFingerprint()', () => {
  it('changes with the settings of the user or a folder, and with the CLI', () => {
    const claude = fakeClaude({});
    const env = { PATH: dir, HOME: dir };
    const seen = [claudeModelsFingerprint([dir], env)];
    expect(claudeModelsFingerprint([dir], env)).toBe(seen[0]);
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude', 'settings.json'), '{"model":"opus"}');
    seen.push(claudeModelsFingerprint([dir], env));
    utimesSync(claude, 1, 1);
    seen.push(claudeModelsFingerprint([dir], env));
    expect(new Set(seen).size).toBe(3);
    expect(existsSync(claude)).toBe(true);
  });
});
