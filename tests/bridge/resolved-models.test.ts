/** Model versions over a real WebSocket: reported after the handshake, and again only when they change. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { ResolvedModels } from '../../src/protocol/types.js';
import type { ProviderAdapter } from '../../src/providers/base.js';

vi.mock('../../src/providers/detector.js', () => ({
  detectProviders: async () => [{ name: 'claude', version: '2.1.357', available: true }],
}));
const { Bridge } = await import('../../src/bridge.js');

let wss: WebSocketServer;
let bridge: InstanceType<typeof Bridge>;
let updates: Array<Array<{ resolved_models?: ResolvedModels }>>;
let hellos: typeof updates;

const versions = (model: string): ResolvedModels => ({ default: model, aliases: { opus: model }, folders: [] });

async function start(options: { resolve: () => Promise<ResolvedModels | null>; fingerprint: () => string }): Promise<void> {
  updates = [];
  hellos = [];
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  wss.on('connection', (ws) => ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as { type: string; providers: never };
    if (frame.type === 'hello') hellos.push(frame.providers);
    if (frame.type === 'hello') ws.send(JSON.stringify({ type: 'welcome', session_id: 's', tools: [], config: { heartbeat_interval: 30, request_timeout: 30 } }));
    if (frame.type === 'providers_update') updates.push(frame.providers);
  }));
  bridge = new Bridge({
    serverUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws`, token: 't', sessionStorePath: null,
    providers: [{ name: 'claude', version: '2.1.357', available: true } as never],
    adapters: new Map([['claude', { listModels: async () => [] } as unknown as ProviderAdapter]]),
    claudeModels: { ...options, checkMs: 20 },
  });
  bridge.connect();
}

/** Wait for what must happen; `settle()` only then checks that nothing more does. */
const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 4000 });
const settle = (ms = 200): Promise<void> => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  await bridge.disconnect();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
});

describe('resolved_models', () => {
  it('is reported after the handshake, once while nothing changes, and again after a change', async () => {
    let model = 'claude-opus-5-5';
    const resolve = vi.fn(async () => versions(model));
    await start({ resolve, fingerprint: () => model });
    await until(() => expect(updates).toHaveLength(1));
    await settle();
    expect(updates.map((u) => u[0]!.resolved_models?.default)).toEqual(['claude-opus-5-5']);
    expect(resolve).toHaveBeenCalledTimes(1);

    model = 'claude-opus-5-6';
    await until(() => expect(updates).toHaveLength(2));
    await settle();
    expect(updates.map((u) => u[0]!.resolved_models?.default)).toEqual(['claude-opus-5-5', 'claude-opus-5-6']);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('withdraws the versions when Claude Code stops answering, and does not ask again every check', async () => {
    let answers = true;
    const resolve = vi.fn(async () => (answers ? versions('claude-opus-5-6') : null));
    await start({ resolve, fingerprint: () => String(answers) });
    await until(() => expect(updates).toHaveLength(1));
    answers = false;
    await until(() => expect(updates).toHaveLength(2));
    await settle();
    expect(updates).toHaveLength(2);
    expect(updates[1]![0]).not.toHaveProperty('resolved_models');
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('asks once when the answer takes longer than a check', async () => {
    const resolve = vi.fn(async () => { await settle(150); return versions('claude-opus-5-6'); });
    await start({ resolve, fingerprint: () => 'x' });
    await until(() => expect(updates).toHaveLength(1));
    await settle();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);
  });

  it('repeats the last known versions in the hello of a reconnect', async () => {
    await start({ resolve: async () => versions('claude-opus-5-6'), fingerprint: () => 'x' });
    await until(() => expect(updates).toHaveLength(1));
    expect(hellos[0]![0]).not.toHaveProperty('resolved_models');
    for (const client of wss.clients) client.terminate();
    await vi.waitFor(() => expect(hellos).toHaveLength(2), { timeout: 8000 });
    expect(hellos[1]![0]!.resolved_models?.default).toBe('claude-opus-5-6');
    await settle();
    expect(updates).toHaveLength(1);
  }, 10_000);

  it('survives a failing question', async () => {
    const resolve = vi.fn(async () => { throw new Error('boom'); });
    await start({ resolve, fingerprint: () => 'x' });
    await until(() => expect(resolve).toHaveBeenCalled());
    await settle();
    expect(updates).toHaveLength(0);
    expect(bridge.isConnected()).toBe(true);
  });
});
