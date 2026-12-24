/**
 * Claude's own sign-in, run on request of the server (PROTOCOL.md, "Signing in the CLI").
 *
 * `claude auth login` is started in the bridge's own user and config. Without a terminal it
 * prints a link and reads the code the person got at the end of the sign-in from standard input.
 * The bridge only relays both: the link out (`cli_auth_required`), the code in (`cli_auth_code`),
 * and the outcome back (`cli_auth_result`). What Claude stores after a sign-in never leaves the
 * machine. Neither the link nor the code is logged, put in an error, or kept after the attempt.
 *
 * Revision 2 (decision 0030): `method: "token"` runs `claude setup-token` in a pseudo-terminal
 * (`token.ts`) and writes the key it prints into the bridge's token file, and `cli_auth_sign_out`
 * signs Claude out. The key never leaves this file's attempt, and is gone when the attempt ends.
 *
 * A stored key wins over Claude's own sign-in, so a normal sign-in empties it, and only once Claude
 * says it is signed in without it. Either change of the key is undone when Claude then says it is not
 * signed in: a sign-in that fails leaves the machine as it was. A key in the bridge's own environment
 * cannot be removed from here and is answered `environment_key`.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { BridgeToServerMessage } from '../protocol/types.js';
import {
  applyClaudeToken, checkClaudeTokenFile, claudeSignInChanged, claudeSignInIsRefused, clearClaudeToken, configuredClaudeTokenFile,
  defaultClaudeTokenFile, forgetOwnSignInRefusal, loadClaudeToken, readClaudeTokenRecord, saveClaudeToken, undoableClaudeTokenChange, useClaudeTokenFile,
} from '../providers/claude-token.js';
import { stripCredentials } from '../providers/env.js';
import { createLogger } from '../utils/logger.js';
import { findClaudeKey, plainTerminalText, ptyCommand, PTY_COLUMNS, refusedCode, type PtyCommand } from './token.js';

const log = createLogger('CliAuth');

/** Revision of the `cli_auth_*` frames, advertised as `hello.cli_auth`. */
export const CLI_AUTH_REVISION = 2;

/** An attempt that has not received a code by then is stopped and answered `expired`. */
export const CLI_AUTH_TIMEOUT_MS = 10 * 60 * 1000;

/** Claude takes code and Enter in one write as one paste, and then waits for Enter forever. */
export const CLI_AUTH_ENTER_DELAY_MS = 500;

/** How long Claude gets to answer a code before the attempt is stopped as `failed`. */
export const CLI_AUTH_ANSWER_TIMEOUT_MS = 90 * 1000;

/** How long the output must be quiet after a key before the key counts, when Claude does not exit. */
export const CLI_AUTH_KEY_SETTLE_MS = 3000;

/** How often Claude is asked how it is signed in when it gives no answer, and the wait in between. */
const STATUS_TRIES = 3;
const STATUS_RETRY_MS = 1000;

/** How long after its exit the command's last output may still arrive, when something keeps its pipes open. */
const DRAIN_MS = 1000;

/** The providers whose sign-in this bridge can run. */
export const CLI_AUTH_PROVIDERS = ['claude'] as const;

export type CliAuthReason = 'wrong_code' | 'expired' | 'cancelled' | 'already_running' | 'not_supported' | 'environment_key' | 'save_failed' | 'failed';

/** `login`: Claude's own sign-in. `token`: the sign-in for a year, a key in the bridge's file. */
export type CliAuthMethod = 'login' | 'token';

/** How Claude on this machine is signed in, as `providers[]` reports it. */
export interface ClaudeAuthState {
  signed_in: boolean | null;
  auth_method: CliAuthMethod | null;
  auth_expires_at: string | null;
}

const MAX_OUTPUT = 64 * 1024;
const MAX_CODE = 4096;
const MAX_ATTEMPT = 128;

type Spawn = (command: string, args: string[], method: CliAuthMethod) => ChildProcess;
type Status = (storedKey: boolean) => Promise<Omit<ClaudeAuthState, 'auth_expires_at'> & Partial<ClaudeAuthState>>;
type Undo = () => void;

interface Attempt {
  provider: string;
  attempt: string;
  method: CliAuthMethod;
  child: ChildProcess;
  output: string;
  /** The key `claude setup-token` printed; only in this attempt, emptied when it ends. */
  key: string | null;
  urlSent: boolean;
  codeSent: boolean;
  finished: boolean;
  /** The sign-in succeeded and is being put to use: no cancel, time limit or later exit changes it. */
  accepting: boolean;
  timer: NodeJS.Timeout;
  enterTimer?: NodeJS.Timeout;
  settleTimer?: NodeJS.Timeout;
  drainTimer?: NodeJS.Timeout;
}

export interface CliAuthOptions {
  spawn?: Spawn;
  /** How Claude is signed in, with the stored key as runs get it, or without: its own sign-in. */
  status?: Status;
  /** Whether the bridge's own environment carries a key, which wins over anything signed in here. */
  environmentKey?: () => boolean;
  timeoutMs?: number;
  enterDelayMs?: number;
  answerTimeoutMs?: number;
  keySettleMs?: number;
  statusRetryMs?: number;
  /**
   * Called for every attempt that ran, so the bridge can report how Claude is signed in now. With
   * the state, before the result is sent, when the attempt touched the sign-in; else after it.
   */
  onFinished?: (state?: ClaudeAuthState) => void;
  /** The pseudo-terminal for `method: "token"`; default detected on this machine. */
  pty?: () => PtyCommand;
  /** Throws when what `method` does to the stored key cannot be written; asked before anything starts. */
  checkKeyFile?: (method: CliAuthMethod) => void;
  /** Whether runs get a key from the token file. */
  hasKey?: () => boolean;
  /** Where a caught key goes; default the bridge's token file (decision 0030). Gives back how to undo it. */
  saveKey?: (key: string) => Undo;
  /** Empties the stored key, once a normal sign-in is confirmed without it. Gives back how to undo it. */
  retireKey?: () => Undo;
  /** Signs Claude out: the key and Claude's own sign-in. */
  signOut?: () => Promise<void>;
}

/** The sign-in link in what Claude printed; null until something follows it, since output arrives in pieces. */
export function parseAuthorizationUrl(output: string): string | null {
  const match = plainTerminalText(output).match(/https:\/\/[^\s"'<>\u0007\u001b]*\/oauth\/authorize\?[^\s"'<>\u0007\u001b]+(?=[\s"'<>\u0007\u001b])/);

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

/** `authMethod` from `claude auth status --json`; null for a way that is neither, such as an API key. */
export function authMethodFromStatus(stdout: string): CliAuthMethod | null {
  try {
    const parsed = JSON.parse(stdout) as { loggedIn?: unknown; authMethod?: unknown };
    if (parsed.loggedIn !== true) return null;

    return parsed.authMethod === 'oauth_token' ? 'token' : parsed.authMethod === 'claude.ai' ? 'login' : null;
  } catch {
    return null;
  }
}

/** What Claude Code takes from its environment before its own sign-in. */
const ENVIRONMENT_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;

function hasEnvironmentKey(): boolean {
  return ENVIRONMENT_KEYS.some((name) => !!process.env[name]);
}

/** The bridge's environment, with the active key of the token file as runs get it, or without. */
function claudeEnv(storedKey: boolean): NodeJS.ProcessEnv {
  const env = stripCredentials({ ...process.env });
  if (storedKey) applyClaudeToken(env);

  return env;
}

/** When the stored key ends, if the bridge saved it itself. */
function storedKeyExpiry(): string | null {
  const file = configuredClaudeTokenFile();

  return file !== null && !process.env['CLAUDE_CODE_OAUTH_TOKEN'] ? readClaudeTokenRecord(file)?.expires_at ?? null : null;
}

/** How Claude on this machine is signed in; without `storedKey`, what Claude says of its own sign-in only. */
export function claudeAuthState(storedKey = true, timeoutMs = 10_000): Promise<ClaudeAuthState> {
  return new Promise((resolve) => {
    execFile('claude', ['auth', 'status', '--json'], { timeout: timeoutMs, env: claudeEnv(storedKey) }, (_err, stdout) => {
      const text = String(stdout ?? '');
      const signedIn = signedInFromStatus(text);
      if (storedKey && signedIn === false) forgetOwnSignInRefusal();
      // `auth status` does not ask Anthropic, so it calls a refused sign-in signed in.
      if (storedKey && signedIn === true && claudeSignInIsRefused()) {
        resolve({ signed_in: false, auth_method: null, auth_expires_at: null });
        return;
      }
      const method = authMethodFromStatus(text);
      resolve({ signed_in: signedIn, auth_method: method, auth_expires_at: method === 'token' ? storedKeyExpiry() : null });
    });
  });
}

const defaultSpawn: Spawn = (command, args, method) => spawn(command, args, {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: method === 'token'
    // `script` runs its command through $SHELL, which for a service user may be one that refuses.
    ? { ...stripCredentials({ ...process.env }), SHELL: '/bin/sh', TERM: 'xterm', COLUMNS: String(PTY_COLUMNS), LINES: '50' }
    : { ...stripCredentials({ ...process.env }), NO_COLOR: '1' },
});

const keyFile = (): string => configuredClaudeTokenFile() ?? defaultClaudeTokenFile();

/** Whether runs get a key from the token file; one they cannot use does not stand in the way. */
const hasStoredKey = (): boolean => loadClaudeToken(keyFile(), {}).status === 'loaded';

function defaultCheckKeyFile(method: CliAuthMethod): void {
  if (method === 'token' || hasStoredKey()) checkClaudeTokenFile(keyFile());
}

/** Write a caught key into the token file runs read, and read that file from now on. */
function defaultSaveKey(key: string): Undo {
  const path = keyFile();
  const undo = undoableClaudeTokenChange(path, () => { saveClaudeToken(path, key); });
  if (configuredClaudeTokenFile() === null) useClaudeTokenFile(path);

  return undo;
}

function defaultRetireKey(): Undo {
  if (!hasStoredKey()) return () => undefined;
  const path = keyFile();

  return undoableClaudeTokenChange(path, () => { clearClaudeToken(path); });
}

/** Why something failed, for the log: a path or a permission, and never a key. */
function reasonOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/sk-ant-[\w-]+/g, '[key]');
}

/** Empty the key of the token file and end Claude's own sign-in. */
async function defaultSignOut(): Promise<void> {
  let failure: unknown;
  try {
    clearClaudeToken(keyFile());
  } catch (err) {
    failure = err;
  }
  await new Promise<void>((resolve) => {
    execFile('claude', ['auth', 'logout'], { timeout: 30_000, env: stripCredentials({ ...process.env }) }, () => resolve());
  });
  if (failure !== undefined) throw failure;
}

/** Resolves when the command has ended, or after three seconds. */
function ended(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();

  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

export class CliAuthRunner {
  private current: Attempt | null = null;
  private readonly spawnFn: Spawn;
  private readonly status: Status;
  private readonly environmentKey: () => boolean;
  private readonly timeoutMs: number;

  private signingOut = false;

  constructor(private readonly send: (message: BridgeToServerMessage) => void, private readonly options: CliAuthOptions = {}) {
    this.spawnFn = options.spawn ?? defaultSpawn;
    this.status = options.status ?? ((storedKey) => claudeAuthState(storedKey));
    this.environmentKey = options.environmentKey ?? hasEnvironmentKey;
    this.timeoutMs = options.timeoutMs ?? CLI_AUTH_TIMEOUT_MS;
  }

  /** Whether an attempt or a sign-out is running now. */
  running(): boolean {
    return this.signingOut || (this.current !== null && !this.current.finished);
  }

  /** Whether something runs that must reach its end: a sign-out, or a sign-in being put to use. */
  private busy(): boolean {
    return this.signingOut || (this.current !== null && !this.current.finished && this.current.accepting);
  }

  handle(message: { type: string; provider?: unknown; attempt?: unknown; code?: unknown; method?: unknown }): void {
    const provider = typeof message.provider === 'string' ? message.provider : '';
    const attempt = typeof message.attempt === 'string' && message.attempt !== '' && message.attempt.length <= MAX_ATTEMPT ? message.attempt : null;
    if (attempt === null) {
      log.warn('cli_auth frame without a usable attempt id; ignored', { type: message.type });
      return;
    }

    if (message.type === 'cli_auth_start') this.start(provider, attempt, message.method);
    else if (message.type === 'cli_auth_code') this.code(provider, attempt, message.code);
    else if (message.type === 'cli_auth_cancel') this.cancel(provider, attempt);
    else if (message.type === 'cli_auth_sign_out') void this.signOut(provider, attempt);
  }

  start(provider: string, attempt: string, rawMethod: unknown = 'login'): void {
    const method: CliAuthMethod | null = rawMethod === undefined || rawMethod === null || rawMethod === 'login' ? 'login' : rawMethod === 'token' ? 'token' : null;
    if (!(CLI_AUTH_PROVIDERS as readonly string[]).includes(provider) || method === null) {
      this.result(provider, attempt, false, 'not_supported');
      return;
    }
    if (this.busy()) {
      this.result(provider, attempt, false, 'already_running');
      return;
    }

    if (this.environmentKey()) {
      log.warn('Sign-in refused: a key in the bridge\'s own environment wins over any sign-in', { provider, attempt });
      this.result(provider, attempt, false, 'environment_key');
      return;
    }

    let command = 'claude';
    let args = ['auth', 'login'];
    if (method === 'token') {
      const pty = (this.options.pty ?? ptyCommand)();
      if (pty === null) {
        log.info('Sign-in for a year refused: no pseudo-terminal on this machine', { provider, attempt });
        this.result(provider, attempt, false, 'not_supported');
        return;
      }
      ({ command, args } = pty);
    }

    try {
      (this.options.checkKeyFile ?? defaultCheckKeyFile)(method);
    } catch (err) {
      log.warn('Sign-in refused: the token file cannot be changed, so the machine could not keep it', { provider, attempt, error: reasonOf(err) });
      this.result(provider, attempt, false, 'save_failed');
      return;
    }

    // The server keeps one attempt itself, so a start while one waits here means it lost that one (a restart).
    if (this.current !== null) this.stop(this.current, 'cancelled');

    let child: ChildProcess;
    try {
      child = this.spawnFn(command, args, method);
    } catch (err) {
      log.warn('could not start the sign-in', { attempt, error: err instanceof Error ? err.name : 'Error' });
      this.result(provider, attempt, false, 'failed');
      return;
    }

    const current: Attempt = {
      provider, attempt, method, child, output: '', key: null, urlSent: false, codeSent: false, finished: false, accepting: false,
      timer: setTimeout(() => this.stop(current, 'expired'), this.timeoutMs),
    };
    this.current = current;
    log.info('Sign-in started', { provider, attempt, method });

    const onOutput = (chunk: Buffer | string): void => {
      if (current.finished || current.accepting) return;
      if (current.urlSent) {
        // Also before a code: with a browser on this machine Claude can finish without one.
        if (current.method === 'token') this.watchForKey(current, chunk);
        return;
      }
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
    // `close`, not `exit`: the end of the output, where the key is, can arrive after the exit.
    child.on('close', (code) => void this.exited(current, code));
    child.on('exit', (code) => {
      current.drainTimer = setTimeout(() => void this.exited(current, code), DRAIN_MS);
    });
  }

  code(provider: string, attempt: string, code: unknown): void {
    const current = this.current;
    if (current === null || current.finished || current.attempt !== attempt || current.provider !== provider) {
      this.result(provider, attempt, false, 'expired');
      return;
    }
    if (typeof code !== 'string' || code.trim() === '' || code.length > MAX_CODE || /[\u0000-\u001f\u007f]/.test(code)) {
      log.warn('Sign-in code refused: not one line of plain text', { provider, attempt });
      this.stop(current, 'wrong_code');
      return;
    }
    if (current.codeSent) {
      log.info('A second code for one sign-in; ignored', { provider, attempt });
      return;
    }

    current.codeSent = true;
    current.output = '';
    if (current.method === 'token') {
      current.child.stdin?.write(code);
      current.enterTimer = setTimeout(() => {
        if (!current.finished) current.child.stdin?.write('\r');
      }, this.options.enterDelayMs ?? CLI_AUTH_ENTER_DELAY_MS);
    } else {
      current.child.stdin?.write(`${code}\n`);
    }
    clearTimeout(current.timer);
    current.timer = setTimeout(() => {
      log.warn('Claude gave no answer to the code in time', { provider, attempt });
      this.stop(current, 'failed');
    }, this.options.answerTimeoutMs ?? CLI_AUTH_ANSWER_TIMEOUT_MS);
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

  /**
   * Sign Claude out on this machine: the key and Claude's own sign-in. One `cli_auth_result`,
   * `ok` when Claude reports no sign-in afterwards. A key in the bridge's environment stays, and
   * is said (`environment_key`); the rest is removed all the same.
   */
  async signOut(provider: string, attempt: string): Promise<void> {
    if (!(CLI_AUTH_PROVIDERS as readonly string[]).includes(provider)) {
      this.result(provider, attempt, false, 'not_supported');
      return;
    }
    if (this.busy()) {
      this.result(provider, attempt, false, 'already_running');
      return;
    }
    this.signingOut = true;
    log.info('Sign-out started', { provider, attempt });
    let failed = false;
    try {
      if (this.current !== null && !this.current.finished) {
        this.stop(this.current, 'cancelled');
        await ended(this.current.child);
      }
      await (this.options.signOut ?? defaultSignOut)();
    } catch (err) {
      log.warn('Sign-out failed', { provider, attempt, error: reasonOf(err) });
      failed = true;
    }
    claudeSignInChanged();
    const now = await this.askStatus(true);
    const reason = failed ? 'failed' : this.environmentKey() ? 'environment_key' : now.signed_in === false ? undefined : 'failed';
    this.signingOut = false;
    this.options.onFinished?.(now);
    this.result(provider, attempt, reason === undefined, reason, 'Sign-out result');
  }

  /** Stop whatever runs, without an answer: the connection it was for is gone. */
  stopAll(): void {
    if (this.current !== null && !this.current.finished) {
      this.current.finished = true;
      this.clearTimers(this.current);
      this.kill(this.current.child);
      log.info('Sign-in stopped: the bridge is shutting down', { attempt: this.current.attempt });
    }
  }

  private stop(current: Attempt, reason: CliAuthReason): void {
    if (current.finished || current.accepting) return;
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

  /** Keep the output after the code only until the key is in it; never anywhere else. */
  private watchForKey(current: Attempt, chunk: Buffer | string): void {
    current.output = (current.output + chunk.toString()).slice(-MAX_OUTPUT);
    const key = findClaudeKey(current.output);
    if (key === null) {
      // Claude does not exit on a refused code: it offers "Press Enter to retry".
      if (current.codeSent && refusedCode(current.output)) this.stop(current, 'wrong_code');
      return;
    }
    // Not kept from the first sight only: a key can arrive split over writes.
    current.key = key;
    clearTimeout(current.settleTimer);
    current.settleTimer = setTimeout(() => {
      if (current.finished || current.accepting) return;
      void this.acceptKey(current);
      this.kill(current.child);
    }, this.options.keySettleMs ?? CLI_AUTH_KEY_SETTLE_MS);
  }

  private clearTimers(current: Attempt): void {
    clearTimeout(current.timer);
    clearTimeout(current.enterTimer);
    clearTimeout(current.settleTimer);
    clearTimeout(current.drainTimer);
  }

  private async exited(current: Attempt, code: number | null): Promise<void> {
    clearTimeout(current.drainTimer);
    if (current.finished || current.accepting) return;
    if (current.method === 'token') {
      await this.exitedToken(current, code);
      return;
    }
    if (code === 0) {
      current.accepting = true;
      this.clearTimers(current);
      await this.acceptLogin(current);
      return;
    }
    this.finish(current, false, current.codeSent ? 'wrong_code' : 'failed');
  }

  /** Make the normal sign-in the one runs use: only when it stands on its own, the stored key goes. */
  private async acceptLogin(current: Attempt): Promise<void> {
    claudeSignInChanged();
    const own = (await this.askStatus(false)).signed_in;
    // No answer is enough only when no stored key would be given up for it.
    if (own === false || (own === null && (this.options.hasKey ?? hasStoredKey)())) {
      this.finish(current, false, 'failed', await this.askStatus(true));
      return;
    }
    await this.useSignIn(current, () => (this.options.retireKey ?? defaultRetireKey)());
  }

  /**
   * Change the stored key and see that Claude is then signed in as asked. The change is undone when
   * Claude says it is not; no answer at all is no refusal, since the command itself ended well.
   */
  private async useSignIn(current: Attempt, change: () => Undo): Promise<void> {
    let undo: Undo;
    try {
      undo = change();
    } catch (err) {
      log.warn('The new sign-in could not be kept: the token file could not be changed', { attempt: current.attempt, error: reasonOf(err) });
      this.finish(current, false, 'save_failed', await this.askStatus(true));
      return;
    }
    const now = await this.askStatus(true);
    if (now.signed_in === null) {
      log.warn('Claude does not say how it is signed in; taking its clean end as the answer', { attempt: current.attempt });
      const expires = current.method === 'token' ? storedKeyExpiry() : null;
      this.finish(current, true, undefined, { signed_in: true, auth_method: current.method, auth_expires_at: expires });
      return;
    }
    if (now.signed_in && (now.auth_method === 'token') === (current.method === 'token')) {
      this.finish(current, true, undefined, now);
      return;
    }
    try {
      undo();
      log.warn('Claude is not signed in with the new sign-in; the token file is as it was', { attempt: current.attempt });
    } catch (err) {
      log.warn('Claude is not signed in with the new sign-in, and the token file could not be put back', { attempt: current.attempt, error: reasonOf(err) });
    }
    this.finish(current, false, 'failed', await this.askStatus(true));
  }

  /** How Claude is signed in, asked again a few times when it gives no answer (a busy machine). */
  private async askStatus(storedKey: boolean): Promise<ClaudeAuthState> {
    for (let tries = 1; ; tries++) {
      const now = await this.status(storedKey);
      if (now.signed_in !== null || tries === STATUS_TRIES) return { ...now, auth_expires_at: now.auth_expires_at ?? null };
      await new Promise((resolve) => setTimeout(resolve, this.options.statusRetryMs ?? STATUS_RETRY_MS));
    }
  }

  private async exitedToken(current: Attempt, code: number | null): Promise<void> {
    if (code !== 0 || current.key === null) {
      this.finish(current, false, current.codeSent ? 'wrong_code' : 'failed');
      return;
    }
    await this.acceptKey(current);
  }

  /** Save the key Claude printed, after a clean end or when it printed the key and then stayed open. */
  private async acceptKey(current: Attempt): Promise<void> {
    const key = current.key;
    if (key === null) return;
    current.accepting = true;
    this.clearTimers(current);
    current.key = null;
    current.output = '';
    await this.useSignIn(current, () => (this.options.saveKey ?? defaultSaveKey)(key));
  }

  private finish(current: Attempt, ok: boolean, reason?: CliAuthReason, state?: ClaudeAuthState): void {
    if (current.finished) return;
    current.finished = true;
    current.output = '';
    current.key = null;
    this.clearTimers(current);
    if (state !== undefined) this.options.onFinished?.(state);
    this.result(current.provider, current.attempt, ok, reason);
    if (state === undefined) this.options.onFinished?.();
  }

  private result(provider: string, attempt: string, ok: boolean, reason?: CliAuthReason, line = 'Sign-in result'): void {
    this.send({ type: 'cli_auth_result', provider, attempt, ok, ...(ok || reason === undefined ? {} : { reason }) });
    log.info(line, { provider, attempt, ok, ...(reason ? { reason } : {}) });
  }
}
