/**
 * Codex's allowance, read through `codex app-server` (account/rateLimits/read),
 * against a fake app server: the real one would ask OpenAI with the
 * developer's own sign-in.
 */

import { describe, expect, it } from 'vitest';
import { codexLimitsFrom, readCodexUsage } from '../../src/providers/codex-usage.js';

/** As Codex 0.177.3 answered on a ChatGPT Team sign-in, 12 Dec 2026. */
const REAL_RESULT = {
  rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1797124678 }, secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: 1797711478 } },
  rateLimitsByLimitId: {
    codex: { limitId: 'codex', limitName: null, primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1797124678 }, secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: 1797711478 } },
  },
};

/** A fake app server: answers initialize, then `reply` to request 2. */
function fake(reply: unknown): string[] {
  return ['-e', `
    const rl = require('readline').createInterface({ input: process.stdin });
    rl.on('line', (l) => {
      const m = JSON.parse(l);
      if (m.id === 1) console.log(JSON.stringify({ id: 1, result: { userAgent: 'fake' } }));
      if (m.id === 2 && m.method === 'account/rateLimits/read') console.log(JSON.stringify(Object.assign({ id: 2 }, ${JSON.stringify(reply)})));
    });`];
}

describe('codex usage', () => {
  it('names the 5-hour and weekly windows, with percent and reset time', () => {
    expect(codexLimitsFrom(REAL_RESULT)).toEqual([
      { label: 'Current session', percent: 99, resets_at: new Date(1797124678 * 1000).toISOString(), kind: 'codex.primary', group: 'session' },
      { label: 'This week', percent: 15, resets_at: new Date(1797711478 * 1000).toISOString(), kind: 'codex.secondary', group: 'weekly' },
    ]);
  });

  it('prefixes a named limit beside the main one', () => {
    const limits = codexLimitsFrom({ rateLimitsByLimitId: { other: { limitName: 'Astra', primary: { usedPercent: 3.6, windowDurationMins: 10080 } } } });
    expect(limits).toEqual([{ label: 'Astra this week', percent: 4, kind: 'other.primary', group: 'weekly' }]);
  });

  it('asks the app server and answers with its figures', async () => {
    const answer = await readCodexUsage(process.execPath, fake({ result: REAL_RESULT }));
    expect(answer).toMatchObject({ ok: true, limits: [{ label: 'Current session', percent: 99 }, { label: 'This week', percent: 15 }] });
  });

  it('says no_credential when Codex is not signed in, failed otherwise', async () => {
    expect(await readCodexUsage(process.execPath, fake({ error: { code: -32600, message: 'not logged in: authentication required' } })))
      .toEqual({ ok: false, reason: 'no_credential' });
    expect(await readCodexUsage(process.execPath, fake({ error: { code: -32601, message: 'method not found' } })))
      .toEqual({ ok: false, reason: 'failed' });
    expect(await readCodexUsage('/nonexistent/codex', [])).toEqual({ ok: false, reason: 'failed' });
  });
});
