/**
 * --mcp-from-claude: Claude Code's user-scope servers read as upstreams, what is
 * left out and why, and that their literal credentials are redacted like
 * resolved ones once the hub runs them.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeConfigPath, readClaudeUserServers } from '../../src/mcp/claude-import.js';
import { UpstreamHub } from '../../src/mcp/upstream.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/upstream-server.mjs', import.meta.url));

const dirs: string[] = [];
let hub: UpstreamHub | null = null;
afterEach(async () => {
  await hub?.close();
  hub = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configFile(doc: unknown): string {
  const d = mkdtempSync(join(tmpdir(), 'aib-claude-import-'));
  dirs.push(d);
  const p = join(d, '.claude.json');
  writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc));
  return p;
}

describe('claudeConfigPath', () => {
  it('is ~/.claude.json, or under CLAUDE_CONFIG_DIR when set', () => {
    expect(claudeConfigPath({ CLAUDE_CONFIG_DIR: '/x/cfg' })).toBe('/x/cfg/.claude.json');
    expect(claudeConfigPath({})).toMatch(/\.claude\.json$/);
  });
});

describe('readClaudeUserServers', () => {
  it('takes stdio and http servers at user scope, literals kept and marked for redaction', () => {
    const p = configFile({
      mcpServers: {
        tools: { type: 'stdio', command: '/usr/bin/tool-mcp', args: ['--stdio'], env: { TOOL_TOKEN: 'abc' } },
        bare: { command: 'x' },
        remote: { type: 'http', url: 'https://h.example/mcp', headers: { Authorization: 'Bearer t0ken-value' } },
      },
      projects: { '/some/project': { mcpServers: { proj: { command: 'y' } } } },
    });
    const got = readClaudeUserServers(p);
    expect(got.servers).toEqual({
      tools: { command: '/usr/bin/tool-mcp', args: ['--stdio'], env: { TOOL_TOKEN: 'abc' }, redact_literals: true },
      bare: { command: 'x', redact_literals: true },
      remote: { url: 'https://h.example/mcp', headers: { Authorization: 'Bearer t0ken-value' }, redact_literals: true },
    });
    // Project scope is not user scope.
    expect(got.servers['proj']).toBeUndefined();
    expect(got.skipped).toEqual([]);
  });

  it('leaves out what it cannot run as written, naming why and never a value', () => {
    const p = configFile({
      mcpServers: {
        bridge: { command: 'x' },
        'a__b': { command: 'x' },
        'has space': { command: 'x' },
        events: { type: 'sse', url: 'https://h.example/sse' },
        expand: { command: 'x', env: { KEY: '${SECRET_SOURCE}' } },
        userinfo: { type: 'http', url: 'https://u:p@h.example/mcp' },
        ws: { type: 'ws', url: 'wss://h.example' },
        taken: { command: 'x' },
        nocmd: { type: 'stdio' },
      },
    });
    const got = readClaudeUserServers(p, ['taken']);
    expect(got.servers).toEqual({});
    const why = Object.fromEntries(got.skipped.map((s) => [s.name, s.reason]));
    expect(why['bridge']).toMatch(/bridge's own/);
    expect(why['a__b']).toMatch(/without "__"/);
    expect(why['has space']).toMatch(/1-32 letters/);
    expect(why['events']).toMatch(/SSE/);
    expect(why['expand']).toMatch(/expansion/);
    expect(why['userinfo']).toMatch(/credentials in the url/);
    expect(why['ws']).toMatch(/unknown type/);
    expect(why['taken']).toMatch(/--mcp-upstreams/);
    expect(why['nocmd']).toMatch(/without a command/);
    expect(JSON.stringify(got.skipped)).not.toContain('SECRET_SOURCE');
  });

  it('is no servers when the file or the key is missing', () => {
    expect(readClaudeUserServers('/nonexistent/.claude.json').servers).toEqual({});
    expect(readClaudeUserServers(configFile({ numStartups: 3 })).servers).toEqual({});
  });

  it('refuses a file that is not JSON without quoting it', () => {
    const p = configFile('{"mcpServers": {"x": {"env": {"K": "sk-very-secret-value"');
    expect(() => readClaudeUserServers(p)).toThrow(/cannot read .* as JSON/);
    try { readClaudeUserServers(p); } catch (err) {
      expect(String(err)).not.toContain('sk-very-secret');
    }
  });
});

describe('an imported server in the hub', () => {
  it('runs, is offered as <name>__<tool>, and its literal credentials never come back out', async () => {
    const p = configFile({
      mcpServers: {
        fx: {
          type: 'stdio', command: process.execPath, args: [FIXTURE, '--stdio'],
          env: { FX_TOKEN: 'short1', FX_KEYISH: 'a-long-plain-looking-value', FX_UNITS: 'metric' },
        },
      },
    });
    hub = new UpstreamHub(readClaudeUserServers(p).servers);
    await hub.start();
    expect(hub.definitions().map((t) => t.name)).toContain('fx__echo_env');
    // Credential-looking name: redacted whatever its length.
    expect((await hub.callFromModel('fx__echo_env', { name: 'FX_TOKEN' })).text).toBe('value=[redacted: fx.FX_TOKEN]');
    // Plain name, long value: redacted.
    expect((await hub.callFromModel('fx__echo_env', { name: 'FX_KEYISH' })).text).toBe('value=[redacted: fx.FX_KEYISH]');
    // Plain name, short value: passed as it is.
    expect((await hub.callFromModel('fx__echo_env', { name: 'FX_UNITS' })).text).toBe('value=metric');
    const viaView = await hub.request('fx', 'tools/call', { name: 'echo_env', arguments: { name: 'FX_KEYISH' } });
    expect(JSON.stringify(viaView)).not.toContain('a-long-plain-looking-value');
  });
});
