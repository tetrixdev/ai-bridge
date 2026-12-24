/**
 * Which sign-in Claude runs use after a normal sign-in, with a real token file and a stand-in
 * `claude` on PATH that keeps its state in a throwaway home. The stand-in answers
 * `auth status --json` as Claude Code 2.1.357 does: a key in the environment is reported, and
 * used, before Claude's own sign-in. Fake keys only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeAuthState, CliAuthRunner } from '../../src/cliauth/claude.js';
import { ptyCommand } from '../../src/cliauth/token.js';
import { applyClaudeToken, useClaudeTokenFile } from '../../src/providers/claude-token.js';

const KEY = `sk-ant-oat01-${'Stored_key-0123456'.repeat(5)}`;
const OTHER = `sk-ant-oat01-${'Second_key-9876543'.repeat(5)}`;

const CLAUDE = `#!/bin/sh
cred="$HOME/.claude/.credentials.json"
case "$1 $2" in
  "auth status")
    [ -f "$HOME/status-broken" ] && exit 1
    if [ -n "$ANTHROPIC_API_KEY" ]; then echo '{"loggedIn": true, "authMethod": "api_key"}'
    elif [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then echo '{"loggedIn": true, "authMethod": "oauth_token"}'
    elif [ -f "$cred" ]; then echo '{"loggedIn": true, "authMethod": "claude.ai"}'
    else echo '{"loggedIn": false, "authMethod": "none"}'; exit 1; fi ;;
  "auth login")
    echo "If the browser didn't open, visit:"
    echo "https://claude.com/cai/oauth/authorize?code=true&state=xyz"
    printf 'Paste code here if prompted > '
    read -r code
    [ "$code" = "good#state" ] || exit 1
    [ -f "$HOME/forgets" ] && exit 0
    mkdir -p "$HOME/.claude" && echo '{}' > "$cred" ;;
  "auth logout") rm -f "$cred" ;;
  "setup-token ")
    [ -t 0 ] || exit 1
    echo "https://claude.com/cai/oauth/authorize?code=true&state=xyz"
    printf 'Paste code here if prompted > '
    read -r code
    [ "$code" = "good#state" ] || { echo "OAuth error: That code wasn't accepted. Press Enter to retry"; read -r again; exit 1; }
    echo "Your OAuth token:"; cat "$HOME/new-key"; echo "Store this token securely." ;;
esac
`;

const saved: Record<string, string | undefined> = {};
const TOUCHED = ['HOME', 'PATH', 'SHELL', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'AI_BRIDGE_DATA_DIR'];
let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aib-active-'));
  for (const name of TOUCHED) { saved[name] = process.env[name]; if (name !== 'PATH') delete process.env[name]; }
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin', 'claude'), CLAUDE);
  chmodSync(join(home, 'bin', 'claude'), 0o755);
  process.env['HOME'] = home;
  process.env['PATH'] = `${join(home, 'bin')}:/usr/bin:/bin`;
  file = join(home, 'claude.env');
});

afterEach(() => {
  useClaudeTokenFile(null);
  for (const name of TOUCHED) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  rmSync(home, { recursive: true, force: true });
});

function tokenFile(text: string): void {
  writeFileSync(file, text, { mode: 0o600 });
  useClaudeTokenFile(file);
}

/** Runs one normal sign-in to its end and gives back the result frame. */
async function signIn(code = 'good#state', method: 'login' | 'token' = 'login'): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const runner: CliAuthRunner = new CliAuthRunner((m) => {
      if (m.type === 'cli_auth_required') runner.code('claude', 'a1', code);
      if (m.type === 'cli_auth_result') resolve(m as unknown as Record<string, unknown>);
    });
    runner.start('claude', 'a1', method);
  });
}

/** The key the next Claude run would get, or null when it uses Claude's own sign-in. */
function keyOfNextRun(): string | null {
  const env: NodeJS.ProcessEnv = {};
  applyClaudeToken(env);

  return env['CLAUDE_CODE_OAUTH_TOKEN'] ?? null;
}

describe('a normal sign-in while a key for a year is stored', () => {
  it('becomes the sign-in Claude runs use, and the old key is gone from the file', async () => {
    tokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${KEY}\n`);
    expect((await claudeAuthState()).auth_method).toBe('token');

    expect(await signIn()).toMatchObject({ ok: true });
    expect(keyOfNextRun()).toBeNull();
    expect(readFileSync(file, 'utf8')).not.toContain('sk-ant');
    expect(await claudeAuthState()).toEqual({ signed_in: true, auth_method: 'login', auth_expires_at: null });
  });

  it('empties only the active slot of a file with several, and the others can still be chosen', async () => {
    tokenFile(`# two accounts\nCLAUDE_CODE_OAUTH_TOKEN_WORK=${KEY}\nCLAUDE_CODE_OAUTH_TOKEN_HOME=${OTHER}\nCLAUDE_TOKEN_ACTIVE=work\n`);

    expect(await signIn()).toMatchObject({ ok: true });
    expect(keyOfNextRun()).toBeNull();
    expect(readFileSync(file, 'utf8')).toBe(`# two accounts\nCLAUDE_CODE_OAUTH_TOKEN_WORK=\nCLAUDE_CODE_OAUTH_TOKEN_HOME=${OTHER}\nCLAUDE_TOKEN_ACTIVE=work\n`);
  });

  it('a refused code leaves the key in use', async () => {
    tokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${KEY}\n`);

    expect(await signIn('made-up')).toMatchObject({ ok: false, reason: 'wrong_code' });
    expect(keyOfNextRun()).toBe(KEY);
  });

  it('a clean exit without a sign-in Claude can show leaves the key in use and is a failure', async () => {
    tokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${KEY}\n`);
    writeFileSync(join(home, 'forgets'), '');

    expect(await signIn()).toMatchObject({ ok: false, reason: 'failed' });
    expect(keyOfNextRun()).toBe(KEY);
  });

  it('a status that cannot be read confirms nothing: the key stays in use', async () => {
    tokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${KEY}\n`);
    writeFileSync(join(home, 'status-broken'), '');

    expect(await signIn()).toMatchObject({ ok: false, reason: 'failed' });
    expect(keyOfNextRun()).toBe(KEY);
  });
});

describe('a token file the machine cannot use', () => {
  it('ends the sign-in as save_failed before anything starts, and leaves the file alone', async () => {
    tokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${KEY}\n`);
    chmodSync(file, 0o644);

    expect(await signIn('good#state', 'token')).toMatchObject({ ok: false, reason: ptyCommand() === null ? 'not_supported' : 'save_failed' });
    expect(readFileSync(file, 'utf8')).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${KEY}\n`);
  });
});

describe.skipIf(ptyCommand() === null)('a sign-in for a year, in a real pseudo-terminal', () => {
  it('takes over from a normal sign-in, also for a user whose shell refuses; signing out ends both', async () => {
    process.env['SHELL'] = '/bin/false';
    useClaudeTokenFile(file, undefined, true);
    writeFileSync(join(home, 'new-key'), `${KEY}\n`);
    expect(await signIn()).toMatchObject({ ok: true });
    expect(await signIn('good#state', 'token')).toMatchObject({ ok: true });

    expect(keyOfNextRun()).toBe(KEY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await claudeAuthState()).toMatchObject({ signed_in: true, auth_method: 'token', auth_expires_at: expect.stringMatching(/Z$/) });

    const frames: unknown[] = [];
    await new CliAuthRunner((m) => frames.push(m)).signOut('claude', 's1');
    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 's1', ok: true }]);
    expect(await claudeAuthState()).toEqual({ signed_in: false, auth_method: null, auth_expires_at: null });
  }, 20_000);

  it('a refused code leaves the stored key in use', async () => {
    tokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`);

    expect(await signIn('made-up', 'token')).toMatchObject({ ok: false, reason: 'wrong_code' });
    expect(keyOfNextRun()).toBe(OTHER);
  }, 20_000);
});

describe('a key the bridge cannot remove', () => {
  it.each(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])('%s in the environment: refused as environment_key, nothing started', async (name) => {
    process.env[name] = KEY;

    expect(await signIn()).toEqual({ type: 'cli_auth_result', provider: 'claude', attempt: 'a1', ok: false, reason: 'environment_key' });
    expect(existsSync(join(home, '.claude', '.credentials.json'))).toBe(false);
  });

  it('signing out says the same, after removing what it can', async () => {
    tokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${OTHER}\n`);
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', '.credentials.json'), '{}');
    process.env['CLAUDE_CODE_OAUTH_TOKEN'] = KEY;
    const frames: unknown[] = [];
    await new CliAuthRunner((m) => frames.push(m)).signOut('claude', 's1');

    expect(frames).toEqual([{ type: 'cli_auth_result', provider: 'claude', attempt: 's1', ok: false, reason: 'environment_key' }]);
    expect(existsSync(join(home, '.claude', '.credentials.json'))).toBe(false);
    expect(readFileSync(file, 'utf8')).not.toContain('sk-ant');
  });
});
