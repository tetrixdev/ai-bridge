/**
 * Claude's own sign-in, run on request of the server (PROTOCOL.md, "Signing in the CLI").
 *
 * `claude auth login` is started in the bridge's own user and config. Without a terminal it
 * prints a link and reads the code the person got at the end of the sign-in from standard input.
 * The bridge only relays both: the link out (`cli_auth_required`), the code in (`cli_auth_code`),
 * and the outcome back (`cli_auth_result`). What Claude stores after a sign-in never leaves the
 * machine. Neither the link nor the code is logged, put in an error, or kept after the attempt.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { BridgeToServerMessage } from '../protocol/types.js';
import { stripCredentials } from '../providers/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('CliAuth');

/** Revision of the `cli_auth_*` frames, advertised as `hello.cli_auth`. */
export const CLI_AUTH_REVISION = 1;

/** An attempt that has not received a code by then is stopped and answered `expired`. */
export const CLI_AUTH_TIMEOUT_MS = 10 * 60 * 1000;

/** The providers whose sign-in this bridge can run. */
export const CLI_AUTH_PROVIDERS = ['claude'] as const;

export type CliAuthReason = 'wrong_code' | 'expired' | 'cancelled' | 'already_running' | 'not_supported' | 'failed';

const MAX_OUTPUT = 64 * 1024;
const MAX_CODE = 4096;
const MAX_ATTEMPT = 128;

type Spawn = (command: string, args: string[]) => ChildProcess;
type SignedIn = () => Promise<boolean | null>;

interface Attempt {
  provider: string;
  attempt: string;
  child: ChildProcess;
  output: string;
  urlSent: boolean;
  codeSent: boolean;
  finished: boolean;
  timer: NodeJS.Timeout;
}

export interface CliAuthOptions {
  spawn?: Spawn;
  signedIn?: SignedIn;
  timeoutMs?: number;
  /** Called after every attempt that ran, so the bridge can report the new state. */
  onFinished?: () => void;
}

/** The first https link in what `claude auth login` printed, without terminal colour codes. */
export function parseAuthorizationUrl(output: string): string | null {
  const plain = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\u001b\][^\u0007]*\u0007/g, '');
  const match = plain.match(/https:\/\/[^\s"'<>]+/);

  return match ? match[0] : null;
}

/** `loggedIn` from `claude auth status --json`, which exits 1 when nobody is signed in. */
export function signedInFromStatus(stdout: string): boolean | null {
  try {
    const parsed = JSON.parse(stdout) as { loggedIn?: unknown };

    return typeof parsed.loggedIn === 'boolean' ? parsed.loggedIn : null;
  } catch {
    return null;
  }
}

/** Whether Claude on this machine is signed in: true, false, or null when it cannot tell. */
export function claudeSignedIn(timeoutMs = 10_000): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile('claude', ['auth', 'status', '--json'], { timeout: timeoutMs, env: stripCredentials({ ...process.env }) }, (_err, stdout) => {
      resolve(signedInFromStatus(String(stdout ?? '')));
    });
  });
}

const defaultSpawn: Spawn = (command, args) => spawn(command, args, {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...stripCredentials({ ...process.env }), NO_COLOR: '1' },
});

export class CliAuthRunner {
  private current: Attempt | null = null;
  private readonly spawnFn: Spawn;
  private readonly signedIn: SignedIn;
  private readonly timeoutMs: number;

  constructor(private readonly send: (message: BridgeToServerMessage) => void, private readonly options: CliAuthOptions = {}) {
    this.spawnFn = options.spawn ?? defaultSpawn;
    this.signedIn = options.signedIn ?? (() => claudeSignedIn());
    this.timeoutMs = options.timeoutMs ?? CLI_AUTH_TIMEOUT_MS;
  }

  /** Whether an attempt is running now. */
  running(): boolean {
    return this.current !== null && !this.current.finished;
  }

  handle(message: { type: string; provider?: unknown; attempt?: unknown; code?: unknown }): void {
    const provider = typeof message.provider === 'string' ? message.provider : '';
    const attempt = typeof message.attempt === 'string' && message.attempt !== '' && message.attempt.length <= MAX_ATTEMPT ? message.attempt : null;
    if (attempt === null) {
      log.warn('cli_auth frame without a usable attempt id; ignored', { type: message.type });
      return;
    }

    if (message.type === 'cli_auth_start') this.start(provider, attempt);
    else if (message.type === 'cli_auth_code') this.code(provider, attempt, message.code);
    else if (message.type === 'cli_auth_cancel') this.cancel(provider, attempt);
  }

  start(provider: string, attempt: string): void {
    if (!(CLI_AUTH_PROVIDERS as readonly string[]).includes(provider)) {
      this.result(provider, attempt, false, 'not_supported');
      return;
    }
    if (this.running()) {
      this.result(provider, attempt, false, 'already_running');
      return;
    }

    let child: ChildProcess;
    try {
      child = this.spawnFn('claude', ['auth', 'login']);
    } catch (err) {
      log.warn('could not start the sign-in', { attempt, error: err instanceof Error ? err.name : 'Error' });
      this.result(provider, attempt, false, 'failed');
      return;
    }

    const current: Attempt = {
      provider, attempt, child, output: '', urlSent: false, codeSent: false, finished: false,
      timer: setTimeout(() => this.stop(current, 'expired'), this.timeoutMs),
    };
    this.current = current;
    log.info('Sign-in started', { provider, attempt });

    const onOutput = (chunk: Buffer | string): void => {
      if (current.finished || current.urlSent) return;
      current.output = (current.output + chunk.toString()).slice(-MAX_OUTPUT);
      const url = parseAuthorizationUrl(current.output);
      if (url === null) return;
      current.urlSent = true;
      current.output = '';
      this.send({
        type: 'cli_auth_required',
        provider,
        attempt,
        authorization_url: url,
        expires_at: new Date(Date.now() + this.timeoutMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      });
      log.info('Sign-in link handed to the server', { provider, attempt });
    };
    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);
    child.stdin?.on('error', () => undefined);
    child.on('error', () => this.finish(current, false, 'failed'));
    child.on('exit', (code) => void this.exited(current, code));
  }

  code(provider: string, attempt: string, code: unknown): void {
    const current = this.current;
    if (current === null || current.finished || current.attempt !== attempt || current.provider !== provider) {
      this.result(provider, attempt, false, 'expired');
      return;
    }
    if (typeof code !== 'string' || code.trim() === '' || code.length > MAX_CODE || /[\r\n]/.test(code)) {
      log.warn('Sign-in code refused: not a single line', { provider, attempt });
      this.stop(current, 'wrong_code');
      return;
    }
    if (current.codeSent) {
      log.info('A second code for one sign-in; ignored', { provider, attempt });
      return;
    }

    current.codeSent = true;
    current.child.stdin?.write(`${code}\n`);
    log.info('Sign-in code passed to the CLI', { provider, attempt });
  }

  cancel(provider: string, attempt: string): void {
    const current = this.current;
    if (current === null || current.finished || current.attempt !== attempt || current.provider !== provider) {
      log.info('cli_auth_cancel for no running sign-in; ignored', { provider, attempt });
      return;
    }
    this.stop(current, 'cancelled');
  }

  /** Stop whatever runs, without an answer: the connection it was for is gone. */
  stopAll(): void {
    if (this.current !== null && !this.current.finished) {
      this.current.finished = true;
      clearTimeout(this.current.timer);
      this.kill(this.current.child);
      log.info('Sign-in stopped: the bridge is shutting down', { attempt: this.current.attempt });
    }
  }

  private stop(current: Attempt, reason: CliAuthReason): void {
    if (current.finished) return;
    this.kill(current.child);
    this.finish(current, false, reason);
  }

  private kill(child: ChildProcess): void {
    try {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 2000).unref();
    } catch {
      // Already gone.
    }
  }

  private async exited(current: Attempt, code: number | null): Promise<void> {
    if (current.finished) return;
    if (code === 0) {
      const signedIn = await this.signedIn();
      this.finish(current, signedIn !== false, signedIn === false ? 'failed' : undefined);
      return;
    }
    this.finish(current, false, current.codeSent ? 'wrong_code' : 'failed');
  }

  private finish(current: Attempt, ok: boolean, reason?: CliAuthReason): void {
    if (current.finished) return;
    current.finished = true;
    current.output = '';
    clearTimeout(current.timer);
    this.result(current.provider, current.attempt, ok, reason);
    this.options.onFinished?.();
  }

  private result(provider: string, attempt: string, ok: boolean, reason?: CliAuthReason): void {
    this.send({ type: 'cli_auth_result', provider, attempt, ok, ...(ok || reason === undefined ? {} : { reason }) });
    log.info('Sign-in result', { provider, attempt, ok, ...(reason ? { reason } : {}) });
  }
}
