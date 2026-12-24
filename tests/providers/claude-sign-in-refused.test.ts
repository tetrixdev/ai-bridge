/** Which failures of a Claude run mean that its sign-in was refused, and how long that is remembered. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropTokenAdvice } from '../../src/cli.js';
import {
  checkClaudeTokenFile, claudeRunSignIn, claudeSignInChanged, claudeSignInIsRefused, defaultClaudeTokenFile, noteClaudeSignInRefused,
  noteClaudeSignInWorks, parseClaudeEnv, readClaudeTokenRecord, REFUSAL_MEMORY_MS, saveClaudeToken, undoableClaudeTokenChange, useClaudeTokenFile,
} from '../../src/providers/claude-token.js';
import { claudeResultError } from '../../src/providers/session-error.js';

const KEY = `sk-ant-oat01-${'Stored_key-0123456'.repeat(5)}`;
const OTHER = `sk-ant-oat01-${'Second_key-9876543'.repeat(5)}`;
const failed = (fields: Record<string, unknown>) => ({ type: 'result', subtype: 'success', is_error: true, ...fields });

describe('a failed result', () => {
  it.each([
    ['OAuth access token is invalid', 'Failed to authenticate. API Error: 401 OAuth access token is invalid.'],
    ['revoked', 'API Error: 401 {"error":{"message":"OAuth token has been revoked"}}'],
    ['expired', 'OAuth token has expired'],
    ['nobody signed in', 'Not logged in · Please run /login'],
  ])('is a refused sign-in: %s', (_name, text) => {
    expect(claudeResultError(failed({ result: text }), false, null)).toEqual({ code: 'provider_error', message: `Authentication required: ${text}`, refused: true });
  });

  it.each([
    ['a limit', failed({ result: 'API Error: 429 rate limited' }), false],
    ['an outage, also when Claude marked it', failed({ result: 'API Error: 529 Overloaded' }), true],
    ['a proxy that answers 403', failed({ result: 'Failed to authenticate. API Error: 403 blocked' }), false],
    ['an error list about something else', failed({ subtype: 'error_during_execution', errors: ['MCP server x: invalid api key'] }), false],
  ])('is not a refused sign-in: %s', (_name, result, marked) => {
    expect(claudeResultError(result, marked, null).refused).toBe(false);
  });

  it('keeps Claude\'s own text, and still finds a lost session', () => {
    expect(claudeResultError(failed({ result: 'API Error: 529 Overloaded' }), false, null).message).toBe('API Error: 529 Overloaded');
    expect(claudeResultError(failed({ subtype: 'error_during_execution', errors: ['No conversation found with session ID: x'] }), false, 'x').code).toBe('session_lost');
  });
});

describe('remembering a refusal', () => {
  let dir: string;
  let path: string;
  const runWith = (key?: string) => claudeRunSignIn(key === undefined ? {} : { CLAUDE_CODE_OAUTH_TOKEN: key });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aib-refused-'));
    path = join(dir, 'claude.env');
    claudeSignInChanged();
  });
  afterEach(() => {
    useClaudeTokenFile(null);
    claudeSignInChanged();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a stored key: until it works again or is replaced, and its end date stays', () => {
    const record = saveClaudeToken(path, KEY);
    useClaudeTokenFile(path);
    noteClaudeSignInRefused(runWith(KEY));
    expect(claudeSignInIsRefused(new Date(Date.now() + 30 * 86_400_000))).toBe(true);
    expect(readClaudeTokenRecord(path)).toEqual(record);

    noteClaudeSignInWorks(runWith(KEY));
    expect(claudeSignInIsRefused()).toBe(false);

    noteClaudeSignInRefused(runWith(KEY));
    saveClaudeToken(path, OTHER);
    expect(claudeSignInIsRefused()).toBe(false);
    expect(readFileSync(`${path}.meta.json`, 'utf8')).not.toContain('sk-ant');
  });

  it('Claude\'s own sign-in: for a while only, since Claude renews it by itself', () => {
    noteClaudeSignInRefused(runWith());
    expect(claudeSignInIsRefused()).toBe(true);
    expect(claudeSignInIsRefused(new Date(Date.now() + REFUSAL_MEMORY_MS + 1000))).toBe(false);
  });

  it('a run from before a new sign-in says nothing about the new one', () => {
    const run = runWith();
    claudeSignInChanged();
    noteClaudeSignInRefused(run);
    expect(claudeSignInIsRefused()).toBe(false);
  });

  it('a change is undone to the byte, unless somebody changed the file since', () => {
    saveClaudeToken(path, OTHER);
    const before = readFileSync(path, 'utf8');
    const undo = undoableClaudeTokenChange(path, () => { saveClaudeToken(path, KEY); });
    expect(parseClaudeEnv(readFileSync(path, 'utf8'))).toBe(KEY);
    undo();
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(readClaudeTokenRecord(path)).not.toBeNull();

    const late = undoableClaudeTokenChange(path, () => { saveClaudeToken(path, KEY); });
    writeFileSync(path, `CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n# by hand\n`);
    late();
    expect(readFileSync(path, 'utf8')).toContain('# by hand');
  });

  it.skipIf(process.platform === 'win32')('the check beforehand names the file and why, and leaves nothing behind', () => {
    expect(() => checkClaudeTokenFile(path)).not.toThrow();
    writeFileSync(path, `CLAUDE_CODE_OAUTH_TOKEN=${KEY}\n`);
    chmodSync(path, 0o644);
    let message = '';
    try { checkClaudeTokenFile(path); } catch (err) { message = (err as Error).message; }
    expect(message).toContain(`${path} can be read by others`);
    expect(message).not.toContain('sk-ant');
  });
});

describe('the advice to stop using a stored key', () => {
  it('for the default file it does not send anybody back to that same file', () => {
    expect(dropTokenAdvice(defaultClaudeTokenFile())).toContain('sign Claude out from the web application');
    expect(dropTokenAdvice(defaultClaudeTokenFile())).not.toContain('--claude-env ""');
    expect(dropTokenAdvice('/etc/bridge/claude.env')).toContain('--claude-env ""');
  });
});
