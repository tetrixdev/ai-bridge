/**
 * What the server hears about Claude's sign-in, through the whole Bridge and the real Claude
 * adapter, with a stand-in `claude` on PATH that keeps its state in a throwaway home: a sign-in in
 * a terminal, a key for a year that Anthropic refuses, and the state before the result.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { Bridge } from '../../src/bridge.js';
import { ptyCommand } from '../../src/cliauth/token.js';
import { claudeSignInChanged, saveClaudeToken, useClaudeTokenFile } from '../../src/providers/claude-token.js';
import { ClaudeAdapter } from '../../src/providers/claude.js';
import { detectProviders } from '../../src/providers/detector.js';
import type { ProviderAdapter } from '../../src/providers/base.js';

const KEY = `sk-ant-oat01-${'Stored_key-0123456'.repeat(5)}`;

/** `auth status` says what Claude Code 2.1.357 says, also of a key Anthropic no longer takes. */
const CLAUDE = `#!/bin/sh
cred="$HOME/.claude/.credentials.json"
case "$1 $2" in
  "--version ") echo "2.1.357 (Claude Code)"; exit 0 ;;
  "auth status")
    if [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then echo '{"loggedIn": true, "authMethod": "oauth_token"}'
    elif [ -f "$cred" ]; then echo '{"loggedIn": true, "authMethod": "claude.ai"}'
    else echo '{"loggedIn": false, "authMethod": "none"}'; exit 1; fi
    exit 0 ;;
  "auth logout") rm -f "$cred"; exit 0 ;;
  "auth login") exec sleep 30 ;;
esac
case " $* " in *" --help "*) echo "Usage: claude"; exit 0 ;; esac
cat > /dev/null
echo '{"type":"system","subtype":"init","session_id":"s-1","model":"m"}'
if [ -f "$HOME/refuse" ]; then
  echo '{"type":"assistant","error":"authentication_failed","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"Failed to authenticate. API Error: 401 OAuth access token is invalid."}]},"session_id":"s-1"}'
  echo '{"type":"result","subtype":"success","is_error":true,"result":"Failed to authenticate. API Error: 401 OAuth access token is invalid.","session_id":"s-1","usage":{"output_tokens":0}}'
  exit 1
fi
echo '{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"hello"}]},"session_id":"s-1"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"hello","session_id":"s-1","usage":{"output_tokens":3}}'
`;

const TOUCHED = ['HOME', 'PATH', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'AI_BRIDGE_DATA_DIR'];
const saved: Record<string, string | undefined> = {};
let home: string;
let wss: WebSocketServer;
let socket: WsSocket;
let frames: Record<string, unknown>[];
let bridge: Bridge | null = null;

async function waitFor(match: (f: Record<string, unknown>) => boolean, what: string, ms = 10_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = frames.find(match);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(frames).slice(0, 3000)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const claudeIn = (f: Record<string, unknown>) => (f['providers'] as Record<string, unknown>[] | undefined)?.find((p) => p['name'] === 'claude');
const updates = () => frames.filter((f) => f['type'] === 'providers_update').map(claudeIn);
const saidSignedIn = (value: boolean) => waitFor((f) => f['type'] === 'providers_update' && claudeIn(f)?.['signed_in'] === value, `signed_in ${value}`);

// One home and one CLI for the whole file: the adapter remembers where it found them.
let bin: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aib-signin-state-'));
  bin = mkdtempSync(join(tmpdir(), 'aib-signin-bin-'));
  writeFileSync(join(bin, 'claude'), CLAUDE);
  chmodSync(join(bin, 'claude'), 0o755);
});
afterAll(() => { for (const dir of [bin, home]) rmSync(dir, { recursive: true, force: true }); });

beforeEach(async () => {
  frames = [];
  for (const name of TOUCHED) { saved[name] = process.env[name]; if (name !== 'PATH') delete process.env[name]; }
  process.env['HOME'] = home;
  process.env['PATH'] = `${bin}:/usr/bin:/bin`;
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  wss.on('connection', (ws) => {
    socket = ws;
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
  });
});

afterEach(async () => {
  await stop();
  await new Promise<void>((r) => wss.close(() => r()));
  useClaudeTokenFile(null);
  claudeSignInChanged();
  for (const name of TOUCHED) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  for (const name of ['.claude', 'refuse', 'claude.env', 'claude.env.meta.json']) rmSync(join(home, name), { recursive: true, force: true });
});

async function stop(): Promise<void> {
  await bridge?.disconnect();
  bridge = null;
}

async function start(claudeRecheckMs = 60_000): Promise<Record<string, unknown>> {
  bridge = new Bridge({
    serverUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws`,
    token: 'tok-1',
    providers: await detectProviders(),
    adapters: new Map([['claude', new ClaudeAdapter() as unknown as ProviderAdapter]]),
    sessionStorePath: null,
    allowedRoots: [{ path: home, label: 'home' }],
    claudeRecheckMs,
  });
  bridge.connect();
  const hello = await waitFor((f) => f['type'] === 'hello', 'hello');
  socket.send(JSON.stringify({ type: 'welcome', session_id: 'conn-1', tools: [], config: { heartbeat_interval: 30, request_timeout: 30 }, cli_isolation: 'workspace' }));
  await waitFor((f) => f['type'] === 'posture', 'posture');

  return hello;
}

async function turn(id: string): Promise<Record<string, unknown>[]> {
  socket.send(JSON.stringify({
    type: 'ai_request', request_id: id, conversation_id: 'conv-1', provider: 'claude',
    message: 'go', system_prompt: null, options: {}, cli_session_id: null,
  }));
  await waitFor((f) => f['type'] === 'stream' && f['request_id'] === id && f['event'] === 'done', 'end of turn', 15_000);

  return frames.filter((f) => f['type'] === 'stream' && f['request_id'] === id);
}

function signInOnTerminal(content = 'first'): void {
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), content);
}

function storeKey(): string {
  const file = join(home, 'claude.env');
  writeFileSync(file, `CLAUDE_CODE_OAUTH_TOKEN=${KEY}\n`, { mode: 0o600 });
  useClaudeTokenFile(file);

  return file;
}

describe('what the server hears about the sign-in', () => {
  it('hello names the sign-ins this machine can run', async () => {
    expect((await start())['cli_auth']).toEqual({ revision: 2, methods: ptyCommand() === null ? ['login'] : ['login', 'token'] });
  });

  it('a sign-in made in a terminal is reported while the bridge stays connected', async () => {
    expect(claudeIn(await start(50))?.['signed_in']).toBe(false);
    signInOnTerminal();

    expect(claudeIn(await saidSignedIn(true))).toMatchObject({ auth_method: 'login' });
    expect(updates()).toHaveLength(1);
  });

  it('a key for a year that is refused: the turn says so, the machine is not signed in, and a restart does not forget it', async () => {
    const file = storeKey();
    expect(claudeIn(await start())).toMatchObject({ signed_in: true, auth_method: 'token' });
    writeFileSync(join(home, 'refuse'), '');

    const events = await turn('r1');
    expect(events.find((f) => f['event'] === 'error')?.['data']).toMatchObject({
      code: 'provider_error', message: 'Authentication required: Failed to authenticate. API Error: 401 OAuth access token is invalid.',
    });
    expect(claudeIn(await saidSignedIn(false))).toMatchObject({ auth_method: null, auth_expires_at: null });
    expect(readFileSync(`${file}.meta.json`, 'utf8')).not.toContain('sk-ant');

    await stop();
    frames.length = 0;
    expect(claudeIn(await start())?.['signed_in']).toBe(false);

    rmSync(join(home, 'refuse'));
    await turn('r2');
    await stop();
    frames.length = 0;
    expect(claudeIn(await start())?.['signed_in']).toBe(true);
  }, 40_000);

  it('a refused normal sign-in: a new one made in a terminal is seen at the next look', async () => {
    signInOnTerminal();
    expect(claudeIn(await start(200))?.['signed_in']).toBe(true);
    writeFileSync(join(home, 'refuse'), '');
    await turn('r1');
    await saidSignedIn(false);
    await new Promise((r) => setTimeout(r, 600));
    expect(updates()).toHaveLength(1);

    rmSync(join(home, 'refuse'));
    signInOnTerminal('the second sign-in');
    expect(claudeIn(await saidSignedIn(true))).toMatchObject({ auth_method: 'login' });
  }, 20_000);

  it('a turn that failed because nobody was signed in does not hide the first sign-in', async () => {
    writeFileSync(join(home, 'refuse'), '');
    expect(claudeIn(await start(200))?.['signed_in']).toBe(false);
    await turn('r1');
    rmSync(join(home, 'refuse'));
    signInOnTerminal();
    expect(claudeIn(await saidSignedIn(true))).toMatchObject({ auth_method: 'login' });
  }, 20_000);

  it('a renewal and a sign-out by another bridge of this user are seen while this one believes it is signed in', async () => {
    const file = storeKey();
    saveClaudeToken(file, KEY, new Date('2026-01-01T00:00:00Z'));
    expect(claudeIn(await start(50))).toMatchObject({ signed_in: true, auth_expires_at: '2027-01-01T00:00:00Z' });
    // Past the check that follows every handshake.
    await new Promise((r) => setTimeout(r, 500));

    saveClaudeToken(file, `${KEY}-renewed`, new Date('2026-06-01T00:00:00Z'));
    await waitFor((f) => f['type'] === 'providers_update' && claudeIn(f)?.['auth_expires_at'] === '2027-06-01T00:00:00Z', 'the new end date');

    writeFileSync(file, 'CLAUDE_CODE_OAUTH_TOKEN=\n', { mode: 0o600 });
    await saidSignedIn(false);
  }, 20_000);

  it('a bridge with a running sign-in is not idle, so an update does not restart it', async () => {
    await start();
    expect(bridge!.isIdle()).toBe(true);
    socket.send(JSON.stringify({ type: 'cli_auth_start', provider: 'claude', attempt: 'a1', method: 'login' }));
    await new Promise((r) => setTimeout(r, 200));
    expect(bridge!.isIdle()).toBe(false);

    socket.send(JSON.stringify({ type: 'cli_auth_cancel', provider: 'claude', attempt: 'a1' }));
    await waitFor((f) => f['type'] === 'cli_auth_result', 'result');
    await expect.poll(() => bridge!.isIdle()).toBe(true);
  }, 20_000);

  it('a turn that works changes nothing', async () => {
    signInOnTerminal();
    expect(claudeIn(await start())?.['signed_in']).toBe(true);
    const events = await turn('r1');
    expect(events.filter((f) => f['event'] === 'error')).toEqual([]);
    expect(updates()).toEqual([]);
  }, 20_000);

  it('signing out: the new state arrives before the result', async () => {
    storeKey();
    await start();
    socket.send(JSON.stringify({ type: 'cli_auth_sign_out', provider: 'claude', attempt: 's1' }));
    expect(await waitFor((f) => f['type'] === 'cli_auth_result', 'result')).toMatchObject({ attempt: 's1', ok: true });

    const at = (type: string) => frames.findIndex((f) => f['type'] === type);
    expect(at('providers_update')).toBeGreaterThan(-1);
    expect(at('providers_update')).toBeLessThan(at('cli_auth_result'));
    expect(updates()).toHaveLength(1);
  }, 20_000);
});
