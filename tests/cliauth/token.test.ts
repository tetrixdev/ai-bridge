/**
 * The sign-in for a year (decision 0030): `claude setup-token` in a pseudo-terminal, the key
 * caught and saved on the machine, and never in a frame or a log line. Fake keys only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authMethodFromStatus, CliAuthRunner, CLI_AUTH_REVISION } from '../../src/cliauth/claude.js';
import { findClaudeKey, plainTerminalText, ptyCommandFor } from '../../src/cliauth/token.js';
import {
  applyClaudeToken, clearClaudeToken, parseClaudeEnv, readClaudeTokenRecord, saveClaudeToken, useClaudeToken, useClaudeTokenFile,
} from '../../src/providers/claude-token.js';
import { setLogFile, closeLogFile } from '../../src/utils/logger.js';

const URL = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz';
const CODE = 'AbC123#state-part';
const KEY = `sk-ant-oat01-${'Fake_key-0123456789'.repeat(5)}`;
const OTHER_KEY = `sk-ant-oat01-${'Other_key-987654321'.repeat(5)}`;

class FakePty extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  written = '';
  constructor(readonly command: string, readonly args: string[]) {
    super();
    this.stdin.on('data', (chunk) => { this.written += chunk.toString(); });
  }
  kill(signal: string): boolean {
    this.signalCode = signal;
    setImmediate(() => { this.emit('exit', null, signal); this.emit('close', null, signal); });
    return true;
  }
  /** As Claude Code 2.1.352 prints it in a terminal: cursor moves between words, an OSC 8 link. */
  printLink(): void {
    this.stdout.write('\u001b[2GBrowser\u001b[10Gdidn\'t\u001b[17Gopen?\r\r\n\r\r\n');
    this.stdout.write(`\u001b]8;id=x1;${URL}\u0007\u001b[37m\u001b[2m${URL}\u001b[22m\u001b[39m\u001b]8;;\u0007\r\r\n`);
    this.stdout.write('\u001b[2GPaste\u001b[8Gcode\u001b[13Ghere\u001b[18Gif\u001b[21Gprompted\r\r\n> ');
  }
  echoCodeAndPrintKey(key = KEY): void {
    this.stdout.write(`${CODE}\r\n`);
    this.stdout.write('\u001b[2GYour\u001b[7GOAuth\u001b[13Gtoken:\r\r\n');
    // In two chunks, so the key arrives split over writes.
    this.stdout.write(`\u001b[2G\u001b[1m${key.slice(0, 40)}`);
    this.stdout.write(`${key.slice(40)}\u001b[22m\r\r\n\u001b[2GStore\u001b[8Gthis\u001b[13Gtoken\r\r\n`);
  }
  exit(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

let frames: Record<string, unknown>[];
let ptys: FakePty[];
let saved: string[];
/** What the runner reported of the sign-in, and how many frames had been sent by then. */
let reported: { state: unknown; before: number }[];
let dir: string;

const tick = () => new Promise((r) => setImmediate(r));

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function runner(opts: { enterDelayMs?: number; answerTimeoutMs?: number; keySettleMs?: number; pty?: boolean; signedIn?: boolean | null; saveFails?: boolean; unwritable?: boolean; signOut?: () => Promise<void> } = {}): CliAuthRunner {
  return new CliAuthRunner((m) => frames.push(m as unknown as Record<string, unknown>), {
    spawn: (command, args) => {
      const child = new FakePty(command, args);
      ptys.push(child);
      return child as unknown as ChildProcess;
    },
    pty: () => (opts.pty === false ? null : { command: 'script', args: ['-qfec', 'claude setup-token', '/dev/null'] }),
    saveKey: (key) => {
      if (opts.saveFails) throw new Error(`disk full ${key}`);
      saved.push(key);
      return () => { saved.pop(); };
    },
    checkKeyFile: () => { if (opts.unwritable) throw new Error('/x/claude.env can be read by others (mode 644)'); },
    hasKey: () => false,
    retireKey: () => () => undefined,
    statusRetryMs: 0,
    onFinished: (state) => { if (state !== undefined) reported.push({ state, before: frames.length }); },
    status: async () => ({ signed_in: opts.signedIn === undefined ? true : opts.signedIn, auth_method: 'token' }),
    environmentKey: () => false,
    signOut: opts.signOut,
    enterDelayMs: opts.enterDelayMs ?? 0,
    answerTimeoutMs: opts.answerTimeoutMs,
    keySettleMs: opts.keySettleMs,
  });
}

async function signInForAYear(r: CliAuthRunner, attempt = 'a1', key = KEY, exitCode = 0): Promise<void> {
  r.handle({ type: 'cli_auth_start', provider: 'claude', attempt, method: 'token' });
  ptys.at(-1)!.printLink();
  await tick();
  r.handle({ type: 'cli_auth_code', provider: 'claude', attempt, code: CODE });
  ptys.at(-1)!.echoCodeAndPrintKey(key);
  await tick();
  ptys.at(-1)!.exit(exitCode);
  await tick();
  await tick();
}

beforeEach(() => {
  frames = [];
  ptys = [];
  saved = [];
  reported = [];
  dir = mkdtempSync(join(tmpdir(), 'aib-token-'));
  setLogFile(join(dir, 'bridge.log'));
});

afterEach(() => {
  closeLogFile();
  rmSync(dir, { recursive: true, force: true });
});

describe('the pseudo-terminal', () => {
  it('uses script on Linux and macOS, nothing elsewhere or without script', () => {
    expect(ptyCommandFor('linux', true)).toEqual({ command: 'script', args: ['-qfec', expect.stringContaining('exec claude setup-token'), '/dev/null'] });
    expect(ptyCommandFor('darwin', true)).toEqual({ command: 'script', args: ['-q', '/dev/null', 'sh', '-c', expect.stringContaining('exec claude setup-token')] });
    expect(ptyCommandFor('win32', true)).toBeNull();
    expect(ptyCommandFor('linux', false)).toBeNull();
  });

  it('makes the terminal wide, so the key is not wrapped', () => {
    expect(ptyCommandFor('linux', true)!.args[1]).toBe('stty cols 1000 && exec claude setup-token');
  });
});

describe('finding the key', () => {
  it('in coloured output split by cursor moves, without the words around it', () => {
    expect(findClaudeKey(`Your\u001b[7Gtoken:\r\n\u001b[2G\u001b[1m${KEY}\u001b[22m\r\n\u001b[2GStore\u001b[8Gthis`)).toBe(KEY);
  });

  it('not in output without one', () => {
    expect(findClaudeKey('Paste code here if prompted > sk-ant-oat01-short')).toBeNull();
  });

  it('never a part of a longer one', () => {
    expect(findClaudeKey(`sk-ant-oat01-${'x'.repeat(600)}`)).toBeNull();
  });

  it('keeps words apart where the screen moved the cursor', () => {
    expect(plainTerminalText('Paste\u001b[8Gcode')).toBe('Paste code');
  });
});

describe('how Claude is signed in', () => {
  it('reads a key from authMethod oauth_token, its own sign-in from claude.ai, and nothing from an API key', () => {
    expect(authMethodFromStatus('{"loggedIn": true, "authMethod": "oauth_token"}')).toBe('token');
    expect(authMethodFromStatus('{"loggedIn": true, "authMethod": "claude.ai"}')).toBe('login');
    expect(authMethodFromStatus('{"loggedIn": false, "authMethod": "none"}')).toBeNull();
    expect(authMethodFromStatus('{"loggedIn": true, "authMethod": "api_key"}')).toBeNull();
    expect(authMethodFromStatus('nonsense')).toBeNull();
  });

  it('advertises revision 2', () => {
    expect(CLI_AUTH_REVISION).toBe(2);
  });
});

describe('a sign-in for a year', () => {
  it('runs setup-token in the pseudo-terminal, hands out the link and saves the key', async () => {
    const r = runner();
    await signInForAYear(r);

    expect(ptys[0].command).toBe('script');
    expect(frames.find((f) => f['type'] === 'cli_auth_required')).toMatchObject({ attempt: 'a1', authorization_url: URL });
    expect(saved).toEqual([KEY]);
    expect(frames.at(-1)).toEqual({ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: true });
  });

  it('types the code first and presses Enter apart from it, or Claude takes both as one paste', async () => {
    const r = runner({ enterDelayMs: 40 });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    ptys[0].printLink();
    await tick();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    await tick();
    expect(ptys[0].written).toBe(CODE);
    await wait(80);
    expect(ptys[0].written).toBe(`${CODE}\r`);
    r.stopAll();
  });

  it('ends as failed when Claude never answers the code', async () => {
    const r = runner({ answerTimeoutMs: 30 });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    ptys[0].printLink();
    await tick();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    await wait(70);
    expect(frames.at(-1)).toMatchObject({ type: 'cli_auth_result', ok: false, reason: 'failed' });
    expect(saved).toEqual([]);
  });

  it('saves the whole key once when Claude prints it in late pieces and then stays open', async () => {
    const r = runner({ keySettleMs: 60 });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    ptys[0].printLink();
    await tick();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    ptys[0].stdout.write(KEY.slice(0, 80));
    await wait(20);
    ptys[0].stdout.write(`${KEY.slice(80)}\r\n`);
    await wait(120);
    expect(saved).toEqual([KEY]);
    expect(frames.filter((f) => f['type'] === 'cli_auth_result')).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: true }]);
  });

  it('saves the key when its end arrives after the command already ended', async () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    ptys[0].printLink();
    await tick();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    ptys[0].stdout.write(KEY.slice(0, 80));
    await tick();
    ptys[0].exitCode = 0;
    ptys[0].emit('exit', 0, null);
    ptys[0].stdout.write(`${KEY.slice(80)}\r\n`);
    await tick();
    ptys[0].emit('close', 0, null);
    await tick();
    expect(saved).toEqual([KEY]);
    expect(frames.at(-1)).toMatchObject({ ok: true });
  });

  it('saves the key when Claude finished in a browser on the machine, without a code', async () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    ptys[0].printLink();
    await tick();
    ptys[0].stdout.write(`${KEY}\r\n`);
    await tick();
    ptys[0].exit(0);
    await tick();
    expect(saved).toEqual([KEY]);
    expect(frames.at(-1)).toMatchObject({ ok: true });
  });

  it('never puts the key or the code in a frame or a log line', async () => {
    await signInForAYear(runner());
    closeLogFile();
    const logged = readFileSync(join(dir, 'bridge.log'), 'utf8');
    const sent = JSON.stringify(frames);

    expect(logged).toContain('Sign-in result');
    for (const secret of [KEY, 'sk-ant-oat01', 'AbC123']) {
      expect(logged).not.toContain(secret);
      expect(sent).not.toContain(secret);
    }
  });

  it('a wrong code: no key, nothing saved, answered wrong_code', async () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    ptys[0].printLink();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: 'made-up' });
    ptys[0].stdout.write('OAuth error: Invalid code\r\n');
    ptys[0].exit(1);
    await tick();
    expect(saved).toEqual([]);
    expect(frames.at(-1)).toEqual({ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'wrong_code' });
  });

  it('a refused code: Claude offers to retry instead of exiting, the bridge stops it as wrong_code', async () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    ptys[0].printLink();
    await tick();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: 'made-up' });
    ptys[0].stdout.write('\u001b[95m\u2718\u001b[4GOAuth error: That code wasn\'t accepted.\u001b[39m\r\r\n\u001b[2GPress\u001b[8G\u001b[1mEnter\u001b[22m to\u001b[17Gretry\r\r\n');
    await tick();
    await tick();
    expect(ptys[0].signalCode).toBe('SIGTERM');
    expect(saved).toEqual([]);
    expect(frames.filter((f) => f['type'] === 'cli_auth_result')).toEqual([
      { type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'wrong_code' },
    ]);
  });

  it('a key printed by a command that then failed is not saved', async () => {
    await signInForAYear(runner(), 'a1', KEY, 1);
    expect(saved).toEqual([]);
    expect(frames.at(-1)).toMatchObject({ ok: false, reason: 'wrong_code' });
  });

  it('a key that cannot be saved is save_failed, and the log says why without the key', async () => {
    await signInForAYear(runner({ saveFails: true }));
    closeLogFile();
    expect(frames.at(-1)).toMatchObject({ ok: false, reason: 'save_failed' });
    const logged = readFileSync(join(dir, 'bridge.log'), 'utf8');
    expect(logged).toContain('disk full [key]');
    expect(logged).not.toContain('sk-ant-oat01');
  });

  it('a token file that cannot be written is save_failed before anybody signs in', () => {
    runner({ unwritable: true }).handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    expect(ptys).toHaveLength(0);
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'save_failed' }]);
  });

  it('a new key Claude does not sign in with is taken back', async () => {
    await signInForAYear(runner({ signedIn: false }));
    expect(saved).toEqual([]);
    expect(frames.at(-1)).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('a status without an answer is no refusal: the key stays and the sign-in counts', async () => {
    await signInForAYear(runner({ signedIn: null }));
    await wait(30);
    expect(saved).toEqual([KEY]);
    expect(frames.at(-1)).toMatchObject({ ok: true });
  });

  it('reports the new state before the result', async () => {
    await signInForAYear(runner());
    expect(reported).toEqual([{ state: { signed_in: true, auth_method: 'token', auth_expires_at: null }, before: frames.length - 1 }]);
  });

  it('without a pseudo-terminal it is not_supported and nothing starts', () => {
    runner({ pty: false }).handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    expect(ptys).toHaveLength(0);
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'not_supported' }]);
  });

  it('an unknown method is not_supported', () => {
    runner().handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'password' });
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'not_supported' }]);
  });

  it('a start without method (revision 1 server) is the normal sign-in', () => {
    runner().handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    expect(ptys[0].command).toBe('claude');
    expect(ptys[0].args).toEqual(['auth', 'login']);
  });
});

describe('signing out', () => {
  it('signs out and answers ok when Claude reports no sign-in', async () => {
    let called = 0;
    const r = runner({ signedIn: false, signOut: async () => { called++; } });
    await r.signOut('claude', 's1');
    expect(called).toBe(1);
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 's1', ok: true }]);
  });

  it('answers failed when Claude still reports a sign-in', async () => {
    const r = runner({ signedIn: true, signOut: async () => undefined });
    await r.signOut('claude', 's1');
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 's1', ok: false, reason: 'failed' }]);
  });

  it('answers failed when Claude cannot say', async () => {
    const r = runner({ signedIn: null, signOut: async () => undefined });
    await r.signOut('claude', 's1');
    expect(frames.at(-1)).toMatchObject({ attempt: 's1', ok: false, reason: 'failed' });
  });

  it('stops a sign-in that still waits first, and starts only when that has ended', async () => {
    let signalAtSignOut: string | null = null;
    const r = runner({ signedIn: false, signOut: async () => { signalAtSignOut = ptys[0].signalCode; } });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'token' });
    await r.signOut('claude', 's1');
    expect(signalAtSignOut).toBe('SIGTERM');
    expect(frames).toEqual([
      { type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'cancelled' },
      { type: 'cli_auth_result', provider: 'claude', attempt: 's1', ok: true },
    ]);
  });

  it('is refused while another sign-out runs', async () => {
    const r = runner({ signedIn: false, signOut: () => wait(20) });
    const first = r.signOut('claude', 's1');
    await r.signOut('claude', 's2');
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 's2', ok: false, reason: 'already_running' }]);
    await first;
  });
});

describe('the token file', () => {
  it('a saved key is private, the runs read it, and the record ends a year later', () => {
    const path = join(dir, 'claude-token.env');
    const record = saveClaudeToken(path, KEY, new Date('2026-12-23T10:00:00Z'));

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(parseClaudeEnv(readFileSync(path, 'utf8'))).toBe(KEY);
    expect(record).toEqual({ saved_at: '2026-12-23T10:00:00Z', expires_at: '2027-12-23T10:00:00Z' });
    expect(readClaudeTokenRecord(path)).toEqual(record);
    expect(readFileSync(`${path}.meta.json`, 'utf8')).not.toContain('sk-ant');
  });

  it('renewing replaces the key in the active slot and keeps the other lines', () => {
    const path = join(dir, 'claude-env');
    writeFileSync(path, `# mine\nCLAUDE_CODE_OAUTH_TOKEN_WORK=${OTHER_KEY}\nCLAUDE_CODE_OAUTH_TOKEN_HOME=\nCLAUDE_TOKEN_ACTIVE=home\n`, { mode: 0o600 });
    saveClaudeToken(path, KEY);
    const text = readFileSync(path, 'utf8');

    expect(text).toContain('# mine');
    expect(text).toContain(`CLAUDE_CODE_OAUTH_TOKEN_WORK=${OTHER_KEY}`);
    expect(text).toContain(`CLAUDE_CODE_OAUTH_TOKEN_HOME=${KEY}`);
    expect(parseClaudeEnv(text)).toBe(KEY);
  });

  it('signing out empties the active slot and removes the record', () => {
    const path = join(dir, 'claude-token.env');
    saveClaudeToken(path, KEY);
    clearClaudeToken(path);

    expect(parseClaudeEnv(readFileSync(path, 'utf8'))).toBeNull();
    expect(readFileSync(path, 'utf8')).not.toContain('sk-ant');
    expect(readClaudeTokenRecord(path)).toBeNull();
  });

  it('signing out without a file is fine', () => {
    expect(() => clearClaudeToken(join(dir, 'none.env'))).not.toThrow();
  });

  it('empties every line of the slot, however its name is spelled, so no second key becomes active', () => {
    const path = join(dir, 'claude-env');
    writeFileSync(path, `export CLAUDE_CODE_OAUTH_TOKEN_Work=${KEY}\nCLAUDE_CODE_OAUTH_TOKEN_WORK=${OTHER_KEY}\nCLAUDE_TOKEN_ACTIVE=work\n`, { mode: 0o600 });
    clearClaudeToken(path);
    expect(readFileSync(path, 'utf8')).toBe('export CLAUDE_CODE_OAUTH_TOKEN_Work=\nCLAUDE_CODE_OAUTH_TOKEN_WORK=\nCLAUDE_TOKEN_ACTIVE=work\n');
  });

  it('a renewed key is the active one when the slot is spelled in lower case', () => {
    const path = join(dir, 'claude-env');
    writeFileSync(path, `CLAUDE_CODE_OAUTH_TOKEN_work=${OTHER_KEY}\nCLAUDE_TOKEN_ACTIVE=work\n`, { mode: 0o600 });
    saveClaudeToken(path, KEY);
    expect(parseClaudeEnv(readFileSync(path, 'utf8'))).toBe(KEY);
  });

  it('does not write a key where no run would read it', () => {
    const path = join(dir, 'claude-env');
    const text = 'CLAUDE_TOKEN_ACTIVE=not a name\n';
    writeFileSync(path, text, { mode: 0o600 });
    expect(() => saveClaudeToken(path, KEY)).toThrow(/not a valid name/);
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('an end belongs to its own key: not to another slot, nor to a key pasted over it', () => {
    const path = join(dir, 'claude-env');
    writeFileSync(path, `CLAUDE_CODE_OAUTH_TOKEN_WORK=\nCLAUDE_CODE_OAUTH_TOKEN_HOME=${OTHER_KEY}\nCLAUDE_TOKEN_ACTIVE=work\n`, { mode: 0o600 });
    const record = saveClaudeToken(path, KEY);
    useClaudeToken(path, 'home');
    expect(readClaudeTokenRecord(path)).toBeNull();
    useClaudeToken(path, 'work');
    expect(readClaudeTokenRecord(path)).toEqual(record);
    writeFileSync(path, `CLAUDE_CODE_OAUTH_TOKEN_WORK=${OTHER_KEY}\nCLAUDE_TOKEN_ACTIVE=work\n`);
    expect(readClaudeTokenRecord(path)).toBeNull();
  });

  it('a default file made later, through another bridge, is read from the next run on', () => {
    const path = join(dir, 'later', 'claude-token.env');
    const heard: string[] = [];
    useClaudeTokenFile(path, (outcome) => heard.push(outcome.status), true);
    const next = () => { const env: NodeJS.ProcessEnv = {}; applyClaudeToken(env); return env['CLAUDE_CODE_OAUTH_TOKEN']; };
    expect(next()).toBeUndefined();
    saveClaudeToken(path, KEY);
    expect(next()).toBe(KEY);
    expect(heard).toEqual(['loaded']);
    useClaudeTokenFile(null);
  });
});
