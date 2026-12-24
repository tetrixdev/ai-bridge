/**
 * Both sign-ins against the real `claude` (and `script`), in a throwaway home, with a made-up code
 * as long as a real one: no account is signed in and nothing is saved. Run with AIB_LIVE=1.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliAuthRunner } from '../../src/cliauth/claude.js';

describe.skipIf(process.env['AIB_LIVE'] !== '1')('the real sign-in commands', () => {
  it.each(['login', 'token'])('%s: hands out the link and ends a made-up code as wrong_code, saving nothing', async (method) => {
    const home = mkdtempSync(join(tmpdir(), 'aib-live-year-'));
    const realHome = process.env['HOME'];
    process.env['HOME'] = home;
    const frames: Record<string, unknown>[] = [];
    let saved = 0;
    try {
      const done = new Promise<void>((resolve) => {
        const runner: CliAuthRunner = new CliAuthRunner((m) => {
          frames.push(m as unknown as Record<string, unknown>);
          if (m.type === 'cli_auth_required') setTimeout(() => runner.code('claude', 'live', `${'A'.repeat(43)}#${'B'.repeat(43)}`), 1500);
          if (m.type === 'cli_auth_result') resolve();
        }, { saveKey: () => { saved++; return () => undefined; }, status: async () => ({ signed_in: false, auth_method: null }), environmentKey: () => false, timeoutMs: 90_000 });
        runner.start('claude', 'live', method);
      });
      await done;
    } finally {
      process.env['HOME'] = realHome;
    }
    expect(frames[0]).toMatchObject({ type: 'cli_auth_required', authorization_url: expect.stringMatching(/^https:\/\//) });
    expect(frames.at(-1)).toMatchObject({ type: 'cli_auth_result', ok: false, reason: 'wrong_code' });
    expect(saved).toBe(0);
    expect(existsSync(join(home, '.ai-bridge', 'claude-token.env'))).toBe(false);
    rmSync(home, { recursive: true, force: true });
  }, 120_000);
});
