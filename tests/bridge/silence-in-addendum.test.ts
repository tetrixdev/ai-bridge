/**
 * The addendum names the silence bound the turn actually gets: the server's
 * `silence_timeout` from welcome, or the bridge's default when it sent none.
 * Driven over a real WebSocket; the adapter only records the context it was
 * handed, which carries both the main and the helper section.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { Bridge } from '../../src/bridge.js';
import { ProviderAdapter, type AdapterStreamEvent, type ExecutionContext } from '../../src/providers/base.js';
import type { ModelInfo } from '../../src/protocol/types.js';

class Recorder extends ProviderAdapter {
  readonly providerName = 'codex';
  readonly seen: ExecutionContext[] = [];
  execute(context: ExecutionContext, onEvent: (e: AdapterStreamEvent) => void): Promise<string | null> {
    this.seen.push(context);
    onEvent({ event: 'done', data: {} });
    return Promise.resolve(null);
  }
  listModels(): Promise<ModelInfo[]> { return Promise.resolve([]); }
}

let wss: WebSocketServer | null = null;
let socket: WsSocket;
let frames: Record<string, unknown>[];
let bridge: Bridge | null = null;
let root: string | null = null;
let recorder: Recorder;

async function waitFor(match: (f: Record<string, unknown>) => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!frames.some(match)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function connect(config: Record<string, unknown>): Promise<void> {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'silence-addendum-')));
  frames = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss = server;
  await new Promise<void>((resolve) => server.once('listening', resolve));
  server.once('connection', (ws) => {
    socket = ws;
    ws.on('message', (raw) => { frames.push(JSON.parse(raw.toString()) as Record<string, unknown>); });
  });
  recorder = new Recorder();
  bridge = new Bridge({
    serverUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, token: 'tok', sessionStorePath: null,
    providers: [{ name: 'codex', version: '1', available: true, supports_streaming: true, supports_tools: true, supports_thinking: false, supports_session_resume: true }],
    adapters: new Map<string, ProviderAdapter>([['codex', recorder]]),
    allowedRoots: [{ path: root, label: 'root' }],
  });
  bridge.connect();
  await waitFor((f) => f['type'] === 'hello', 'hello');
  socket.send(JSON.stringify({ type: 'welcome', session_id: 'conn-1', tools: [], config: { heartbeat_interval: 30, request_timeout: 30, ...config } }));
  await waitFor((f) => f['type'] === 'posture', 'posture');
}

/** One turn with background commands on, so both sections carry the rule. */
async function turn(): Promise<ExecutionContext> {
  const requestId = `req_${Math.random().toString(36).slice(2, 8)}`;
  socket.send(JSON.stringify({
    type: 'ai_request', request_id: requestId, conversation_id: 'conv-1', provider: 'codex',
    message: 'hello', system_prompt: 'be useful', options: {}, cli_session_id: null,
    bridge_env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0' },
  }));
  await waitFor((f) => f['type'] === 'stream' && f['request_id'] === requestId && f['event'] === 'done', 'done');
  return recorder.seen.at(-1)!;
}

const flat = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ');

afterEach(async () => {
  await bridge?.disconnect();
  bridge = null;
  if (wss) await new Promise<void>((resolve) => wss!.close(() => resolve()));
  wss = null;
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe('the silence bound in the addendum', () => {
  it("names the server's silence_timeout to the helpers", async () => {
    await connect({ silence_timeout: 1200 });
    const context = await turn();
    expect(context.silenceTimeoutSeconds).toBe(1200);
    expect(flat(context.bridgeHelperAddendum)).toContain('writes nothing for 20 minutes looks hung');
  });

  it("names the bridge's default when the server sent none", async () => {
    await connect({});
    const context = await turn();
    expect(flat(context.bridgeHelperAddendum)).toContain('writes nothing for 15 minutes looks hung');
  });

  it('leaves the rule out when the server turned the silence bound off', async () => {
    await connect({ silence_timeout: 0 });
    const context = await turn();
    expect(context.silenceTimeoutSeconds).toBe(0);
    expect(context.bridgeHelperAddendum).toContain('Finish what you start in the background');
    expect(context.bridgeHelperAddendum).not.toContain('Keep a background command');
  });
});
