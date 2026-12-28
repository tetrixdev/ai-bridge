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
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { claudeConfigPath, readClaudeUserServers, withClaudeServers } from '../../src/mcp/claude-import.js';
import { UpstreamHub } from '../../src/mcp/upstream.js';
import { makeServer } from './fixtures/upstream-server.mjs';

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
        untyped: { url: 'https://h.example/mcp' },
        helper: { type: 'http', url: 'https://h.example/mcp', headersHelper: '/bin/get-headers' },
        signin: { type: 'http', url: 'https://h.example/mcp', oauth: { clientId: 'x' } },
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
    expect(why['untyped']).toMatch(/without "type": "http"/);
    expect(why['helper']).toMatch(/headersHelper/);
    expect(why['signin']).toMatch(/OAuth/);
    expect(JSON.stringify(got.skipped)).not.toContain('SECRET_SOURCE');
  });

  it("keeps Claude Code's own alwaysLoad, and leaves out an entry whose alwaysLoad is not a boolean", () => {
    const p = configFile({
      mcpServers: {
        full: { command: 'x', alwaysLoad: true },
        remote: { type: 'http', url: 'https://h.example/mcp', alwaysLoad: true },
        searched: { command: 'x', alwaysLoad: false },
        odd: { command: 'x', alwaysLoad: 'yes' },
      },
    });
    const got = readClaudeUserServers(p);
    expect(got.servers).toEqual({
      full: { command: 'x', always_load: true, redact_literals: true },
      remote: { url: 'https://h.example/mcp', always_load: true, redact_literals: true },
      searched: { command: 'x', redact_literals: true },
    });
    expect(got.skipped).toEqual([{ name: 'odd', reason: 'alwaysLoad is not true or false' }]);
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

describe('withClaudeServers', () => {
  const file = { mine: { command: 'from-file' } };
  it('leaves the upstreams alone, and reads nothing, when the flag is off', () => {
    expect(withClaudeServers(file, false, '/nonexistent/.claude.json')).toEqual({ upstreams: file, imported: null });
    expect(withClaudeServers(undefined, false, configFile('not json'))).toEqual({ upstreams: undefined, imported: null });
  });
  it('adds Claude Code\'s servers, and the file wins a name both use', () => {
    const p = configFile({ mcpServers: { mine: { command: 'from-claude' }, other: { command: 'o' } } });
    const { upstreams, imported } = withClaudeServers(file, true, p);
    expect(upstreams).toEqual({ mine: { command: 'from-file' }, other: { command: 'o', redact_literals: true } });
    expect(imported?.skipped).toEqual([{ name: 'mine', reason: expect.stringMatching(/--mcp-upstreams/) }]);
  });
  it('is no upstreams when neither has any', () => {
    expect(withClaudeServers(undefined, true, '/nonexistent/.claude.json').upstreams).toBeUndefined();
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

describe('an imported server in the hub, its other literals', () => {
  it('redacts a credential flag\'s value in args, and a literal that equals a key does not break results', async () => {
    const p = configFile({
      mcpServers: {
        fx: {
          type: 'stdio', command: process.execPath, args: [FIXTURE, '--stdio', '--api-key', 'sk-arg-secret-1', '--token=tk-inline-2', '-e', 'GH_TOKEN=ghp-env-arg-3', '--header', 'Authorization: Bearer hdr-arg-tok-4', '--use-api-key', '--verbose', 'LOG_LEVEL=info'],
          env: { FX_TOKEN_KIND: 'content', FX_SECRET_FLAG: 'true' },
        },
      },
    });
    hub = new UpstreamHub(readClaudeUserServers(p).servers);
    await hub.start();
    // "content" and "true" are redacted as values, never as the result's keys or literals.
    expect((await hub.callFromModel('fx__plain', {})).text).toBe('plain ok');
    expect((await hub.callFromModel('fx__echo_env', { name: 'FX_TOKEN_KIND' })).text).toBe('value=[redacted: fx.FX_TOKEN_KIND]');
    expect((await hub.callFromModel('fx__show', { x: 'sk-arg-secret-1' })).text).toBe('shown [redacted: fx.args]');
    expect((await hub.callFromModel('fx__show', { x: 'tk-inline-2' })).text).toBe('shown [redacted: fx.args]');
    expect((await hub.callFromModel('fx__show', { x: 'ghp-env-arg-3' })).text).toBe('shown [redacted: fx.args]');
    expect((await hub.callFromModel('fx__show', { x: 'hdr-arg-tok-4' })).text).toBe('shown [redacted: fx.args]');
    // A valueless credential-named flag does not redact the next flag; a plain NAME=VALUE stays.
    expect((await hub.callFromModel('fx__show', { x: '--verbose info' })).text).toBe('shown --verbose info');
  });

  it('sends a literal header as written and redacts the bare token and url secrets', async () => {
    let seenAuth: string | undefined;
    const transports = new Map<string, StreamableHTTPServerTransport>();
    const http: HttpServer = createServer(async (req, res) => {
      seenAuth = req.headers['authorization'];
      const sid = req.headers['mcp-session-id'] as string | undefined;
      let transport = sid ? transports.get(sid) : undefined;
      if (!transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => { transports.set(id, transport!); },
        });
        await makeServer({}).connect(transport);
      }
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
    try {
      const port = (http.address() as AddressInfo).port;
      const p = configFile({
        mcpServers: {
          web: {
            type: 'http', url: `http://127.0.0.1:${port}/mcp/pathtoken0123456789?key=qv-secret&transport=http`,
            headers: { Authorization: 'Bearer tok-literal-xyz' },
          },
        },
      });
      hub = new UpstreamHub(readClaudeUserServers(p).servers);
      await hub.start();
      expect(seenAuth).toBe('Bearer tok-literal-xyz');
      expect(hub.upstreamStatus()[0]).toMatchObject({ server: 'web', auth: 'secrets' });
      expect((await hub.callFromModel('web__show', { x: 'tok-literal-xyz' })).text).toBe('shown [redacted: web.Authorization]');
      expect((await hub.callFromModel('web__show', { x: 'qv-secret' })).text).toBe('shown [redacted: web.url]');
      expect((await hub.callFromModel('web__show', { x: 'pathtoken0123456789' })).text).toBe('shown [redacted: web.url]');
      // A short query value under a plain name is not a secret: "http" stays readable.
      expect((await hub.callFromModel('web__show', { x: 'https://x' })).text).toBe('shown https://x');
    } finally {
      await hub?.close();
      hub = null;
      http.closeAllConnections();
      await new Promise<void>((r) => http.close(() => r()));
    }
  });
});
