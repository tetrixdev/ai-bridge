/**
 * The auto-compact window and threshold, resolved from the machine's settings
 * the way the CLI resolves them. Every file lives in a scratch folder, so the
 * real machine's settings never leak in.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COMPACT_OUTPUT_RESERVE_TOKENS,
  COMPACT_SUMMARY_BUFFER_TOKENS,
  createContextTracker,
  parseWindow,
  resolveAutoCompact,
  thresholdFor,
} from '../../src/providers/claude-autocompact.js';

let root: string;
let home: string;
let work: string;
let managed: string;

function write(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

const userSettings = () => join(home, '.claude', 'settings.json');
const projectSettings = () => join(work, '.claude', 'settings.json');
const localSettings = () => join(work, '.claude', 'settings.local.json');

function resolveFor(env: NodeJS.ProcessEnv = {}, model = 'claude-sonnet-5', modelWindow: number | null = 1_000_000) {
  return resolveAutoCompact({ model, modelWindow, maxOutputTokens: 64_000, env, workingDir: work, homeDir: home, managedSettingsPath: managed });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'autocompact-'));
  home = join(root, 'home');
  work = join(root, 'work');
  managed = join(root, 'managed', 'managed-settings.json');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the buffer below the window', () => {
  it('is 33,000 for a model that may write 20K or more: 400K compacts at 367K, 1M at 967K', () => {
    expect(COMPACT_OUTPUT_RESERVE_TOKENS + COMPACT_SUMMARY_BUFFER_TOKENS).toBe(33_000);
    expect(thresholdFor(400_000, 64_000, {})).toBe(367_000);
    expect(thresholdFor(1_000_000, 64_000, {})).toBe(967_000);
  });

  it('keeps only the output cap free when that is under 20K', () => {
    expect(thresholdFor(200_000, 8_000, {})).toBe(200_000 - 8_000 - 13_000);
  });

  it('follows CLAUDE_AUTOCOMPACT_PCT_OVERRIDE downwards, never above the default', () => {
    expect(thresholdFor(400_000, 64_000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' })).toBe(190_000);
    expect(thresholdFor(400_000, 64_000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '100' })).toBe(367_000);
    expect(thresholdFor(400_000, 64_000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: 'nonsense' })).toBe(367_000);
  });
});

describe('parseWindow', () => {
  it('reads numbers with k/m suffixes; anything else is absent', () => {
    expect(parseWindow('300000')).toBe(300_000);
    expect(parseWindow('300_000')).toBe(300_000);
    expect(parseWindow('300k')).toBe(300_000);
    expect(parseWindow('501.3k')).toBe(501_300);
    expect(parseWindow('1m')).toBe(1_000_000);
    expect(parseWindow('auto')).toBeUndefined();
    expect(parseWindow('lots')).toBeUndefined();
    expect(parseWindow('-5')).toBeUndefined();
    expect(parseWindow(undefined)).toBeUndefined();
  });
});

describe('resolveAutoCompact', () => {
  it('with nothing set: 400K for a 1M model, the whole window for a smaller one', () => {
    expect(resolveFor()).toEqual({ window: 400_000, source: 'auto', threshold: 367_000 });
    expect(resolveFor({}, 'claude-haiku-4-5', 200_000)).toEqual({ window: 200_000, source: 'auto', threshold: 167_000 });
  });

  it('without a known model window and nothing set, says auto with no figures', () => {
    expect(resolveFor({}, 'claude-sonnet-5', null)).toEqual({ window: null, source: 'auto', threshold: null });
  });

  it('takes the environment over every settings file', () => {
    write(managed, { autoCompactWindow: 300_000 });
    expect(resolveFor({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' })).toEqual({ window: 500_000, source: 'env', threshold: 467_000 });
  });

  it('clamps a configured window to the model window', () => {
    expect(resolveFor({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000' }, 'claude-haiku-4-5', 200_000).window).toBe(200_000);
  });

  it("reads the user's files under the CLI's own HOME, or CLAUDE_CONFIG_DIR", () => {
    write(userSettings(), { autoCompactWindow: 250_000 });
    const viaEnv = (env: NodeJS.ProcessEnv) => resolveAutoCompact({ model: 'claude-sonnet-5', modelWindow: 1_000_000, env, workingDir: work, managedSettingsPath: managed });
    expect(viaEnv({ HOME: home })).toMatchObject({ window: 250_000, source: 'setting' });
    expect(viaEnv({ HOME: root, CLAUDE_CONFIG_DIR: join(home, '.claude') })).toMatchObject({ window: 250_000, source: 'setting' });
    write(join(home, '.claude.json'), { autoCompactEnabled: false });
    expect(viaEnv({ HOME: home })).toMatchObject({ source: 'off' });
  });

  it('managed > local > project > user', () => {
    write(userSettings(), { autoCompactWindow: 100_000 });
    expect(resolveFor()).toMatchObject({ window: 100_000, source: 'setting' });
    write(projectSettings(), { autoCompactWindow: 200_000 });
    expect(resolveFor()).toMatchObject({ window: 200_000, source: 'setting' });
    write(localSettings(), { autoCompactWindow: 300_000 });
    expect(resolveFor()).toMatchObject({ window: 300_000, source: 'setting' });
    write(managed, { autoCompactWindow: 600_000 });
    expect(resolveFor()).toMatchObject({ window: 600_000, source: 'setting', threshold: 567_000 });
  });

  it('a per-model entry wins over the top level of the same file, and only for that model', () => {
    write(userSettings(), {
      autoCompactWindow: 300_000,
      modelSettings: { 'claude-sonnet-5': { autoCompactWindow: 700_000 } },
    });
    expect(resolveFor().window).toBe(700_000);
    expect(resolveFor({}, 'claude-opus-5', 1_000_000).window).toBe(300_000);
  });

  it('matches a per-model entry without the [1m] suffix or date stamp', () => {
    write(userSettings(), { modelSettings: { 'claude-sonnet-5': { autoCompactWindow: 800_000 } } });
    expect(resolveFor({}, 'claude-sonnet-5[1m]').window).toBe(800_000);
  });

  it('"auto" for the model restores the default over the same file and a lower level', () => {
    const perModel = { modelSettings: { 'claude-sonnet-5': { autoCompactWindow: 'auto' } } };
    write(userSettings(), { autoCompactWindow: 300_000, ...perModel });
    expect(resolveFor()).toEqual({ window: 400_000, source: 'auto', threshold: 367_000 });
    write(userSettings(), { autoCompactWindow: 300_000 });
    write(projectSettings(), perModel);
    expect(resolveFor()).toEqual({ window: 400_000, source: 'auto', threshold: 367_000 });
  });

  it('a top-level "auto" says nothing: a lower level still counts', () => {
    write(userSettings(), { autoCompactWindow: 300_000 });
    write(projectSettings(), { autoCompactWindow: 'auto' });
    expect(resolveFor()).toMatchObject({ window: 300_000, source: 'setting' });
  });

  it('ignores a setting the CLI ignores: under 100K, or text', () => {
    for (const value of [50_000, '300k', '300000']) {
      write(userSettings(), { autoCompactWindow: value });
      expect(resolveFor()).toEqual({ window: 400_000, source: 'auto', threshold: 367_000 });
    }
  });

  it('raises an environment window under 100K to 100K', () => {
    expect(resolveFor({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50000' })).toEqual({ window: 100_000, source: 'env', threshold: 67_000 });
  });

  it('reads the variables from a settings file\'s env block, over the process\'s own', () => {
    write(userSettings(), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' } });
    expect(resolveFor({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' })).toEqual({ window: 250_000, source: 'env', threshold: 217_000 });
    write(projectSettings(), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350000' } });
    expect(resolveFor()).toMatchObject({ window: 350_000, source: 'env' });
    write(projectSettings(), { env: { DISABLE_AUTO_COMPACT: '1' } });
    expect(resolveFor().source).toBe('off');
  });

  it('counts the whole window for a 200K model run at 1M', () => {
    expect(resolveFor({}, 'claude-sonnet-4-6[1m]')).toEqual({ window: 1_000_000, source: 'auto', threshold: 967_000 });
  });

  it('takes a percentage override of the whole window when none is configured', () => {
    expect(resolveFor({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' })).toEqual({ window: 1_000_000, source: 'auto', threshold: 490_000 });
    expect(resolveFor({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' }))
      .toEqual({ window: 300_000, source: 'env', threshold: 140_000 });
  });

  it('is off when autoCompactEnabled is false, in settings or the older global config', () => {
    write(userSettings(), { autoCompactEnabled: false, autoCompactWindow: 500_000 });
    expect(resolveFor()).toEqual({ window: null, source: 'off', threshold: null });
    rmSync(userSettings());
    write(join(home, '.claude.json'), { autoCompactEnabled: false });
    expect(resolveFor().source).toBe('off');
  });

  it('a higher level turning it back on beats a lower level turning it off', () => {
    write(userSettings(), { autoCompactEnabled: false });
    write(projectSettings(), { autoCompactEnabled: true });
    expect(resolveFor().source).toBe('auto');
  });

  it('is off when DISABLE_AUTO_COMPACT or DISABLE_COMPACT is set', () => {
    expect(resolveFor({ DISABLE_AUTO_COMPACT: '1' }).source).toBe('off');
    expect(resolveFor({ DISABLE_COMPACT: 'true', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' }).source).toBe('off');
  });

  it('treats an unreadable file as absent and never throws', () => {
    write(managed, '{ not json');
    write(userSettings(), { autoCompactWindow: 250_000 });
    expect(resolveFor()).toMatchObject({ window: 250_000, source: 'setting' });
  });

  it('reads user settings from CLAUDE_CONFIG_DIR when set', () => {
    const dir = join(root, 'config');
    write(join(dir, 'settings.json'), { autoCompactWindow: 450_000 });
    expect(resolveFor({ CLAUDE_CONFIG_DIR: dir }).window).toBe(450_000);
  });
});

describe('createContextTracker', () => {
  const assistant = (usage: Record<string, number>, parent?: string) => ({
    type: 'assistant',
    ...(parent ? { parent_tool_use_id: parent } : {}),
    message: { id: 'm', role: 'assistant', content: [], usage },
  });

  it('says nothing when there was no request, no compaction and no model window', () => {
    expect(createContextTracker().doneFields({}, null, { env: {} })).toEqual({});
  });

  it('ignores a synthetic frame reporting zero usage', () => {
    const track = createContextTracker();
    track.noteFrame(assistant({ input_tokens: 10, cache_read_input_tokens: 90 }));
    track.noteFrame(assistant({ input_tokens: 0, cache_read_input_tokens: 0 }));
    expect(track.doneFields({}, null, { env: {} }).context?.tokens).toBe(100);
  });
});
