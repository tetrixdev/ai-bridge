/**
 * How much of the Codex allowance is used, for `usage_request` (PROTOCOL.md).
 *
 * Asked of Codex itself rather than of OpenAI's endpoint: `codex app-server`
 * answers `account/rateLimits/read` from the CLI's own sign-in, so the bridge
 * never handles a ChatGPT token, and the figures are the ones the CLI enforces.
 * Verified against Codex CLI 0.177.3 on a ChatGPT Team sign-in:
 *   { rateLimitsByLimitId: { codex: { limitName: null,
 *       primary:   { usedPercent: 99, windowDurationMins: 300,   resetsAt: 1797124678 },
 *       secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: 1797711478 } } } }
 * One short-lived process per question, stopped as soon as it answered; a
 * server asks at most every few minutes.
 */

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { createLogger } from '../utils/logger.js';
import { stripCredentials } from './env.js';
import type { UsageAnswer, UsageLimit } from './usage.js';

const log = createLogger('usage');

/** How long to wait for Codex before giving up. A panel is waiting on this. */
const REQUEST_TIMEOUT_MS = 10_000;

interface CodexWindow {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
}

interface CodexLimit {
  limitId?: unknown;
  limitName?: unknown;
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
}

/** "Current session" for the 5-hour window, "This week" for the weekly one, else the length. */
function windowLabel(mins: number | null): { label: string; group: string } {
  if (mins === 10_080) return { label: 'This week', group: 'weekly' };
  if (mins !== null && mins <= 24 * 60) return { label: 'Current session', group: 'session' };
  if (mins !== null && mins % 1440 === 0) return { label: `${mins / 1440}-day window`, group: 'window' };
  return { label: 'Usage window', group: 'window' };
}

/** The windows of one `account/rateLimits/read` answer, named. Exported for tests. */
export function codexLimitsFrom(result: unknown): UsageLimit[] {
  const r = (result ?? {}) as { rateLimitsByLimitId?: Record<string, CodexLimit> | null; rateLimits?: CodexLimit | null };
  const byId: Array<[string, CodexLimit]> = r.rateLimitsByLimitId && typeof r.rateLimitsByLimitId === 'object'
    ? Object.entries(r.rateLimitsByLimitId)
    : r.rateLimits ? [['codex', r.rateLimits]] : [];

  const limits: UsageLimit[] = [];
  for (const [id, limit] of byId) {
    if (!limit || typeof limit !== 'object') continue;
    // The main allowance is unnamed; any other (a model's own) carries its name.
    const name = typeof limit.limitName === 'string' && limit.limitName !== '' ? limit.limitName : null;
    const prefix = id === 'codex' || name === null ? '' : `${name} `;
    for (const [slot, w] of [['primary', limit.primary], ['secondary', limit.secondary]] as const) {
      if (!w || typeof w !== 'object') continue;
      const used = typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent) ? w.usedPercent : null;
      if (used === null) continue;
      const mins = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : null;
      const { label, group } = windowLabel(mins);
      const resets = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt)
        ? new Date(w.resetsAt * 1000).toISOString()
        : undefined;
      limits.push({
        label: prefix ? `${prefix}${label.charAt(0).toLowerCase()}${label.slice(1)}` : label,
        percent: Math.max(0, Math.min(100, Math.round(used))),
        ...(resets ? { resets_at: resets } : {}),
        kind: `${id}.${slot}`,
        group,
      });
    }
  }
  return limits;
}

/**
 * Ask Codex for its allowance. `command` is a test seam (a fake app server).
 * An answer with an error naming the sign-in is `no_credential`; any other
 * failure, a timeout included, is `failed`.
 */
export function readCodexUsage(command = 'codex', args: string[] = ['app-server']): Promise<UsageAnswer> {
  return new Promise<UsageAnswer>((resolve) => {
    let settled = false;
    const env = stripCredentials({ ...process.env });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (err) {
      log.warn('could not start codex app-server for usage', { error: err instanceof Error ? err.message : String(err) });
      resolve({ ok: false, reason: 'failed' });
      return;
    }

    const finish = (answer: UsageAnswer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin?.end();
      child.kill('SIGTERM');
      resolve(answer);
    };
    const timer = setTimeout(() => {
      log.warn('codex app-server did not answer account/rateLimits/read in time');
      finish({ ok: false, reason: 'failed' });
    }, REQUEST_TIMEOUT_MS);

    child.on('error', (err) => {
      log.warn('codex app-server failed for usage', { error: err.message });
      finish({ ok: false, reason: 'failed' });
    });
    child.on('close', () => finish({ ok: false, reason: 'failed' }));
    child.stdin?.on('error', () => {});

    const send = (msg: unknown): void => {
      child.stdin?.write(JSON.stringify(msg) + '\n');
    };

    const rl = createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      let msg: { id?: unknown; result?: unknown; error?: { message?: unknown } };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        return;
      }
      if (msg.id === 1) {
        if (msg.error) {
          finish({ ok: false, reason: 'failed' });
          return;
        }
        send({ jsonrpc: '2.0', method: 'initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read' });
        return;
      }
      if (msg.id === 2) {
        if (msg.error) {
          const text = typeof msg.error.message === 'string' ? msg.error.message : '';
          log.warn('codex app-server refused account/rateLimits/read', { message: text.slice(0, 200) });
          finish({ ok: false, reason: /not logged in|log ?in|sign ?in|authenticat|unauthori[sz]ed|no credentials/i.test(text) ? 'no_credential' : 'failed' });
          return;
        }
        const limits = codexLimitsFrom(msg.result);
        finish(limits.length > 0 ? { ok: true, limits } : { ok: false, reason: 'failed' });
      }
    });

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'ai-bridge', version: '0' } } });
  });
}
