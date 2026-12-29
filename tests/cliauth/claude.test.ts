/**
 * The CLI's own sign-in, relayed: link out, code in, one result per attempt, and nothing of
 * the link or the code in the log.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { CliAuthRunner, parseAuthorizationUrl, signedInFromStatus } from '../../src/cliauth/claude.js';
import { setLogFile, closeLogFile } from '../../src/utils/logger.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz';
const CODE = 'AbC123#state-part';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  written = '';
  killed: string[] = [];
  constructor() {
    super();
    this.stdin.on('data', (chunk) => { this.written += chunk.toString(); });
  }
  kill(signal: string): boolean {
    this.killed.push(signal);
    this.signalCode = signal;
    setImmediate(() => { this.emit('exit', null, signal); this.emit('close', null, signal); });
    return true;
  }
  printLink(): void {
    this.stdout.write('Opening browser to sign in…\nIf the browser didn\'t open, visit:\n');
    this.stdout.write(`\u001b[1m${URL}\u001b[0m\n`);
    this.stdout.write('Paste code here if prompted > ');
  }
  exit(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

let frames: Record<string, unknown>[];
let children: FakeChild[];
let finished: number;
let dir: string;

const tick = () => new Promise((r) => setImmediate(r));

function runner(opts: { signedIn?: boolean | null; timeoutMs?: number; answerTimeoutMs?: number; statusMs?: number } = {}): CliAuthRunner {
  return new CliAuthRunner((m) => frames.push(m as unknown as Record<string, unknown>), {
    spawn: () => {
      const child = new FakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    },
    status: async () => {
      if (opts.statusMs) await new Promise((resolve) => setTimeout(resolve, opts.statusMs));
      return { signed_in: opts.signedIn ?? true, auth_method: 'login' };
    },
    environmentKey: () => false,
    checkKeyFile: () => undefined,
    hasKey: () => false,
    retireKey: () => () => undefined,
    statusRetryMs: 0,
    timeoutMs: opts.timeoutMs,
    answerTimeoutMs: opts.answerTimeoutMs,
    onFinished: () => { finished++; },
  });
}

beforeEach(() => {
  frames = [];
  children = [];
  finished = 0;
  dir = mkdtempSync(join(tmpdir(), 'aib-cliauth-'));
  setLogFile(join(dir, 'bridge.log'));
});

afterEach(() => {
  closeLogFile();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('parsing', () => {
  it('finds the link on its own line, without colour codes', () => {
    expect(parseAuthorizationUrl(`Opening browser to sign in…\nIf the browser didn't open, visit:\n\u001b[1m${URL}\u001b[0m\nPaste code here if prompted >`)).toBe(URL);
    expect(parseAuthorizationUrl('Opening browser to sign in…')).toBeNull();
  });

  it('waits for the rest of a link that arrived in part, also inside a terminal hyperlink', () => {
    expect(parseAuthorizationUrl(`visit:\n${URL}`)).toBeNull();
    expect(parseAuthorizationUrl(`\u001b]8;id=x1;${URL.slice(0, 50)}`)).toBeNull();
    expect(parseAuthorizationUrl(`\u001b]8;id=x1;${URL}\u0007${URL}\u001b]8;;\u0007\r\n`)).toBe(URL);
  });

  it('hands out no other link than the sign-in one', () => {
    expect(parseAuthorizationUrl('Update available: https://code.claude.com/docs/en/setup\n')).toBeNull();
    expect(parseAuthorizationUrl(`See https://code.claude.com/docs\n${URL}\n`)).toBe(URL);
  });

  it('reads loggedIn from the status answer', () => {
    expect(signedInFromStatus('{"loggedIn": false, "authMethod": "none"}')).toBe(false);
    expect(signedInFromStatus('{"loggedIn": true}')).toBe(true);
    expect(signedInFromStatus('not json')).toBeNull();
    expect(signedInFromStatus('{"other": 1}')).toBeNull();
  });
});

describe('an attempt', () => {
  it('hands out the link, writes the code unchanged, and answers ok', async () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    children[0].printLink();
    await tick();

    const required = frames.find((f) => f['type'] === 'cli_auth_required')!;
    expect(required).toMatchObject({ provider: 'claude', attempt: 'a1', authorization_url: URL });
    expect(Date.parse(String(required['expires_at']))).toBeGreaterThan(Date.now() + 9 * 60 * 1000);

    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    await tick();
    expect(children[0].written).toBe(`${CODE}\n`);

    children[0].exit(0);
    await tick();
    expect(frames.at(-1)).toEqual({ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: true });
    expect(finished).toBe(1);
    expect(r.running()).toBe(false);
  });

  it('a wrong code: the CLI exits non-zero and the answer says wrong_code', async () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    children[0].printLink();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: 'made-up' });
    children[0].exit(1);
    await tick();
    expect(frames.at(-1)).toEqual({ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'wrong_code' });
  });

  it('exit 0 while status still says signed out is a failure', async () => {
    const r = runner({ signedIn: false });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    children[0].printLink();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    children[0].exit(0);
    await tick();
    await tick();
    expect(frames.at(-1)).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('one attempt at a time: a start replaces an attempt that still waits, which ends cancelled', () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a2' });
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'cancelled' }]);
    expect(children[0].killed).toContain('SIGTERM');
    expect(children).toHaveLength(2);
    r.stopAll();
  });

  it('a sign-in being put to use is not replaced, cancelled or timed out: its real result follows', async () => {
    const r = runner({ timeoutMs: 20, statusMs: 60 });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    children[0].printLink();
    await tick();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    children[0].exit(0);
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a2' });
    r.handle({ type: 'cli_auth_cancel', provider: 'claude', attempt: 'a1' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(frames.filter((f) => f['type'] === 'cli_auth_result')).toEqual([
      { type: 'cli_auth_result', provider: 'claude', attempt: 'a2', ok: false, reason: 'already_running' },
      { type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: true },
    ]);
  });

  it('Claude that never answers the code is stopped as failed', async () => {
    const r = runner({ answerTimeoutMs: 20 });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    children[0].printLink();
    await tick();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(children[0].killed).toContain('SIGTERM');
    expect(frames.at(-1)).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('another provider is not_supported', () => {
    runner().handle({ type: 'cli_auth_start', provider: 'codex', attempt: 'a1' });
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'codex', attempt: 'a1', ok: false, reason: 'not_supported' }]);
    expect(children).toHaveLength(0);
  });

  it('cancel stops the CLI and answers cancelled', async () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    children[0].printLink();
    r.handle({ type: 'cli_auth_cancel', provider: 'claude', attempt: 'a1' });
    await tick();
    expect(children[0].killed).toContain('SIGTERM');
    expect(frames.filter((f) => f['type'] === 'cli_auth_result')).toEqual([
      { type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'cancelled' },
    ]);
  });

  it('no code in time: stopped and answered expired', async () => {
    vi.useFakeTimers();
    const r = runner({ timeoutMs: 1000 });
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    vi.advanceTimersByTime(1001);
    expect(children[0].killed).toContain('SIGTERM');
    expect(frames.at(-1)).toMatchObject({ type: 'cli_auth_result', attempt: 'a1', ok: false, reason: 'expired' });
  });

  it('a code for an attempt that is gone is answered expired', () => {
    runner().handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'old', code: CODE });
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 'old', ok: false, reason: 'expired' }]);
  });

  it.each(['abc\nrm -rf', 'abc\u0003', '\u001b[2Jabc'])('a code with a line break or control character is refused, not written', async (code) => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    children[0].printLink();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code });
    await tick();
    expect(children[0].written).toBe('');
    expect(frames.at(-1)).toMatchObject({ ok: false, reason: 'wrong_code' });
  });

  it('never logs the link or the code', async () => {
    const r = runner();
    r.handle({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1' });
    children[0].printLink();
    await tick();
    r.handle({ type: 'cli_auth_code', provider: 'claude', attempt: 'a1', code: CODE });
    children[0].exit(0);
    await tick();
    closeLogFile();
    const logged = readFileSync(join(dir, 'bridge.log'), 'utf8');
    expect(logged).toContain('Sign-in result');
    expect(logged).not.toContain('claude.ai/oauth');
    expect(logged).not.toContain('AbC123');
  });
});
