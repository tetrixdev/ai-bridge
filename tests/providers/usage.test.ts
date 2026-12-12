/**
 * The usage_request / usage_result pair, and the reading behind it.
 *
 * Two things are worth guarding. The wiring: a `usage_request` arriving on the WebSocket must
 * always produce exactly one `usage_result` carrying the same id, including when the machine
 * cannot help — an unanswered request is indistinguishable from a bridge too old to know the
 * question, and the asker can only find out by waiting out a timeout.
 *
 * And the labelling: a window kind this bridge has never met must still come back with
 * something readable on it. Which allowances exist, and which model gets one of its own, is
 * the vendor's to change; a row that renders as nothing is the failure mode to avoid.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bridge } from '../../src/bridge.js';
import type { ProviderAdapter } from '../../src/providers/base.js';
import type { BridgeToServerMessage, UsageResultMessage } from '../../src/protocol/types.js';
import { readClaudeUsage } from '../../src/providers/usage.js';

// Never the real `codex app-server`: it would ask OpenAI with the developer's own sign-in.
const codexUsage = vi.hoisted(() => vi.fn());
vi.mock('../../src/providers/codex-usage.js', () => ({ readCodexUsage: codexUsage }));

/** A bridge with its socket replaced by a list, so the real dispatch runs. */
function harness(providers: string[] = ['claude']) {
  const bridge = new Bridge({
    serverUrl: 'wss://example.test/bridge',
    token: 'irrelevant',
    providers: providers.map((name) => ({
      name,
      version: '1.0.0',
      available: true,
      supports_streaming: true,
    })) as never,
    adapters: new Map<string, ProviderAdapter>(),
    // Never the operator's real store — the suite must not overwrite it.
    sessionStorePath: null,
  });

  const sent: BridgeToServerMessage[] = [];
  const inner = bridge as unknown as {
    send(m: BridgeToServerMessage): void;
    onMessage(data: Buffer): void;
  };
  inner.send = (m) => {
    sent.push(m);
  };

  return {
    sent,
    deliver: (id: string, provider?: string) =>
      inner.onMessage(Buffer.from(JSON.stringify({ type: 'usage_request', id, ...(provider ? { provider } : {}) }))),
    answer: async (): Promise<UsageResultMessage> => {
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 15_000 });
      return sent[0] as UsageResultMessage;
    },
  };
}

/** Stand in for the vendor. `undefined` body means the credential read should fail first. */
function vendorReturns(status: number, body?: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body ?? {},
    })),
  );
}

describe('usage_request wiring', () => {
  const HOME = process.env['HOME'];

  beforeEach(() => {
    // BOTH of these are load-bearing. Without the home override this reads the operator's real
    // ~/.claude/.credentials.json, and without the fetch stub it makes a LIVE, AUTHENTICATED,
    // BILLABLE call to the vendor on every run of the suite — spending the developer's own
    // subscription to assert that a frame came back. An earlier version of this file did
    // exactly that, on the assumption that a build machine has no credential.
    process.env['HOME'] = '/nonexistent-home-for-tests';
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('the network is not available in tests'); }));
  });

  afterEach(() => {
    if (HOME === undefined) delete process.env['HOME'];
    else process.env['HOME'] = HOME;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('answers the same id, and says WHY it cannot help rather than merely answering', async () => {
    const h = harness();
    h.deliver('req-abc');

    const answer = await h.answer();

    expect(answer.type).toBe('usage_result');
    expect(answer.id).toBe('req-abc');
    // Asserting the actual outcome, not just that something came back: the previous version
    // checked only `typeof ok === 'boolean'`, which a completely broken bridge would satisfy.
    expect(answer.ok).toBe(false);
    expect(answer.reason).toBe('no_credential');
  });

  it('never sends the credential back, only figures', async () => {
    const h = harness();
    h.deliver('req-secret');

    const answer = await h.answer();

    expect(JSON.stringify(answer)).not.toMatch(/accessToken|Bearer|sk-ant|ghp_/i);
  });

  it('asks Codex, not Claude, when the CLI asked about is Codex', async () => {
    codexUsage.mockResolvedValueOnce({ ok: true, limits: [{ label: 'Current session', percent: 99 }] });
    const h = harness(['codex']);
    h.deliver('req-codex', 'codex');

    const answer = await h.answer();

    expect(answer).toMatchObject({ ok: true, limits: [{ label: 'Current session', percent: 99 }] });
    expect(codexUsage).toHaveBeenCalledTimes(1);
  });

  it('refuses to report for a CLI without an allowance to read', async () => {
    const h = harness(['gemini']);
    h.deliver('req-gemini', 'gemini');

    const answer = await h.answer();

    expect(answer).toMatchObject({ ok: false, reason: 'unsupported' });
  });

  it('refuses to guess when a machine has several CLIs and the server named none', async () => {
    // Answering Claude's figures here would label one subscription as another's, which is
    // worse than reporting nothing because the number looks right.
    const h = harness(['claude', 'codex']);
    h.deliver('req-ambiguous');

    const answer = await h.answer();

    expect(answer).toMatchObject({ ok: false, reason: 'unsupported' });
  });

  it('answers for Claude when the server names it, even on a multi-CLI machine', async () => {
    const h = harness(['claude', 'codex']);
    h.deliver('req-named', 'claude');

    const answer = await h.answer();

    // Gets as far as reading the credential, which the stubbed home does not have.
    expect(answer).toMatchObject({ ok: false, reason: 'no_credential' });
  });
});

describe('readClaudeUsage', () => {
  const HOME = process.env['HOME'];

  beforeEach(() => {
    // Point HOME at somewhere with no credentials file, so "not signed in" is deterministic
    // rather than depending on whoever runs the suite.
    process.env['HOME'] = '/nonexistent-home-for-tests';
  });

  afterEach(() => {
    if (HOME === undefined) delete process.env['HOME'];
    else process.env['HOME'] = HOME;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reports no_credential when nobody is signed in, rather than failing', async () => {
    const answer = await readClaudeUsage();

    expect(answer).toEqual({ ok: false, reason: 'no_credential' });
  });

  it('labels the windows it knows, and still labels one it does not', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const home = mkdtempSync(join(tmpdir(), 'usage-home-'));
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'test-token' } }),
    );
    process.env['HOME'] = home;

    vendorReturns(200, {
      limits: [
        { kind: 'session', group: 'session', percent: 32, resets_at: '2026-09-21T11:10:00+00:00' },
        { kind: 'weekly_all', group: 'weekly', percent: 43, resets_at: '2026-09-24T00:00:00+00:00' },
        { kind: 'weekly_scoped', group: 'weekly', percent: 0, scope: { model: { display_name: 'Fable' } } },
        // A kind invented after this bridge shipped. It must still arrive, named.
        { kind: 'lunar_cycle', group: 'lunar', percent: 12 },
      ],
    });

    const answer = await readClaudeUsage();

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;

    expect(answer.limits.map((l) => l.label)).toEqual([
      'Current session',
      'This week',
      'Fable this week',
      'Lunar cycle',
    ]);
    expect(answer.limits[0]?.percent).toBe(32);
    expect(answer.limits[2]?.resets_at).toBeUndefined();
  });

  it('clamps and rounds a percentage, and drops a row with no figure', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const home = mkdtempSync(join(tmpdir(), 'usage-home-'));
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'test-token' } }),
    );
    process.env['HOME'] = home;

    vendorReturns(200, {
      limits: [
        { kind: 'a', percent: 140 },
        { kind: 'b', percent: -5 },
        { kind: 'c', percent: 42.6 },
        { kind: 'd' },
        'not an object',
      ],
    });

    const answer = await readClaudeUsage();

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.limits.map((l) => l.percent)).toEqual([100, 0, 43]);
  });

  it('separates a rejected credential from a broken call', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const home = mkdtempSync(join(tmpdir(), 'usage-home-'));
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'expired' } }),
    );
    process.env['HOME'] = home;

    vendorReturns(401);
    await expect(readClaudeUsage()).resolves.toEqual({ ok: false, reason: 'no_credential' });

    vendorReturns(500);
    await expect(readClaudeUsage()).resolves.toEqual({ ok: false, reason: 'failed' });

    vendorReturns(200, { nothing: true });
    await expect(readClaudeUsage()).resolves.toEqual({ ok: false, reason: 'failed' });
  });
});

describe('readClaudeUsage when the vendor rate-limits', () => {
  const HOME = process.env['HOME'];

  /** A fresh home signed in with a dummy credential, so every test has its own state file. */
  async function signedInHome(): Promise<string> {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = mkdtempSync(join(tmpdir(), 'usage-home-'));
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'test-token-rl' } }));
    process.env['HOME'] = home;
    return home;
  }

  /** The vendor, counting its calls. */
  function vendor(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
    const fn = vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      json: async () => body,
    }));
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  afterEach(() => {
    if (HOME === undefined) delete process.env['HOME'];
    else process.env['HOME'] = HOME;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('says rate_limited with the moment it may ask again, from Retry-After in seconds', async () => {
    await signedInHome();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T20:39:00Z') });
    vendor(429, { type: 'error', error: { type: 'rate_limit_error' } }, { 'retry-after': '3600' });

    await expect(readClaudeUsage()).resolves.toEqual({
      ok: false, reason: 'rate_limited', retry_at: '2026-12-10T21:39:00.000Z',
    });
  });

  it('does not call the vendor again before then, in this process or any other, and asks after', async () => {
    const home = await signedInHome();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T20:39:00Z') });
    vendor(429, {}, { 'retry-after': '304' });
    await readClaudeUsage();

    // The lockout is on disk, next to nothing secret, so another bridge reads it too.
    const { readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const file = join(home, '.ai-bridge', 'usage-state.json');
    const text = readFileSync(file, 'utf-8');
    expect(text).not.toContain('test-token-rl');
    expect(statSync(file).mode & 0o077).toBe(0);

    const second = vendor(200, { limits: [{ kind: 'session', percent: 5 }] });
    vi.setSystemTime(new Date('2026-12-10T20:43:00Z'));
    await expect(readClaudeUsage()).resolves.toEqual({
      ok: false, reason: 'rate_limited', retry_at: '2026-12-10T20:44:04.000Z',
    });
    expect(second).not.toHaveBeenCalled();

    vi.setSystemTime(new Date('2026-12-10T20:44:05Z'));
    await expect(readClaudeUsage()).resolves.toMatchObject({ ok: true });
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('reads Retry-After as an HTTP date, and waits five minutes when there is none', async () => {
    await signedInHome();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T20:00:00Z') });
    vendor(429, {}, { 'retry-after': 'Thu, 10 Dec 2026 20:30:00 GMT' });
    await expect(readClaudeUsage()).resolves.toMatchObject({ retry_at: '2026-12-10T20:30:00.000Z' });

    await signedInHome();
    vendor(429);
    await expect(readClaudeUsage()).resolves.toMatchObject({ retry_at: '2026-12-10T20:05:00.000Z' });
  });

  it('shares a successful answer for a few minutes, so several bridges on one sign-in make one call', async () => {
    await signedInHome();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T20:00:00Z') });
    const fn = vendor(200, { limits: [{ kind: 'session', percent: 40 }] });

    const first = await readClaudeUsage();
    vi.setSystemTime(new Date('2026-12-10T20:04:00Z'));
    const second = await readClaudeUsage();
    expect(second).toEqual(first);
    expect(fn).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-10T20:06:00Z'));
    await readClaudeUsage();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('reads junk or a past Retry-After as the default or the floor, never as no wait', async () => {
    await signedInHome();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T20:00:00Z') });
    vendor(429, {}, { 'retry-after': '1.5' });
    await expect(readClaudeUsage()).resolves.toMatchObject({ retry_at: '2026-12-10T20:05:00.000Z' });

    await signedInHome();
    vendor(429, {}, { 'retry-after': 'Thu, 10 Dec 2026 19:00:00 GMT' });
    await expect(readClaudeUsage()).resolves.toMatchObject({ retry_at: '2026-12-10T20:01:00.000Z' });
  });

  it('simultaneous requests in one process make one call', async () => {
    await signedInHome();
    const fn = vendor(200, { limits: [{ kind: 'session', percent: 9 }] });
    const answers = await Promise.all([readClaudeUsage(), readClaudeUsage(), readClaudeUsage()]);
    expect(answers.every((a) => a.ok)).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('never gives a new CLI sign-in the previous one\'s figures, and keeps accounts\' lockouts apart', async () => {
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const home = await signedInHome();
    const creds = join(home, '.claude', '.credentials.json');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T20:00:00Z') });

    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-a', accountUuid: 'acct-a' } }));
    vendor(429, {}, { 'retry-after': '600' });
    await readClaudeUsage();

    // Another account signed in with `claude /login`: its own key, so asked.
    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-b', accountUuid: 'acct-b' } }));
    const fn = vendor(200, { limits: [{ kind: 'session', percent: 70 }] });
    await expect(readClaudeUsage()).resolves.toMatchObject({ ok: true, limits: [{ percent: 70 }] });

    // Account a again, with a rotated token: still inside its lockout.
    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-a2', accountUuid: 'acct-a' } }));
    await expect(readClaudeUsage()).resolves.toMatchObject({ reason: 'rate_limited' });
    expect(fn).toHaveBeenCalledTimes(1);

    // Without an account id, a rotated token under the same key is asked, not served b's figures.
    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-c' } }));
    const fn2 = vendor(200, { limits: [{ kind: 'session', percent: 1 }] });
    await readClaudeUsage();
    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-d' } }));
    await expect(readClaudeUsage()).resolves.toMatchObject({ ok: true });
    expect(fn2).toHaveBeenCalledTimes(2);
  });

  it('keeps a long-lived token apart from the CLI sign-in', async () => {
    await signedInHome();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T20:00:00Z') });
    vendor(429, {}, { 'retry-after': '600' });
    await readClaudeUsage();

    process.env['CLAUDE_CODE_OAUTH_TOKEN'] = 'a-long-lived-test-token';
    try {
      const fn = vendor(200, { limits: [{ kind: 'session', percent: 7 }] });
      await expect(readClaudeUsage()).resolves.toMatchObject({ ok: true });
      expect(fn).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env['CLAUDE_CODE_OAUTH_TOKEN'];
    }
  });
});

describe('usage_request wiring when rate-limited', () => {
  const HOME = process.env['HOME'];
  afterEach(() => {
    if (HOME === undefined) delete process.env['HOME'];
    else process.env['HOME'] = HOME;
    vi.unstubAllGlobals();
  });

  it('carries retry_at on the frame', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = mkdtempSync(join(tmpdir(), 'usage-home-'));
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x' } }));
    process.env['HOME'] = home;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '60' }), json: async () => ({}) })));

    const h = harness();
    h.deliver('req-rl', 'claude');
    const answer = await h.answer();
    expect(answer).toMatchObject({ id: 'req-rl', ok: false, reason: 'rate_limited' });
    expect(Date.parse(answer.retry_at ?? '')).toBeGreaterThan(Date.now());
  });
});
