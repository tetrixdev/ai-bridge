/**
 * `--mcp-from-claude`: the MCP servers the operator registered for Claude Code
 * at USER scope (`claude mcp add -s user`, kept under `mcpServers` in
 * `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`), offered to turns as
 * upstream servers, exactly like `--mcp-upstreams` ones (decision 0028).
 *
 * Read once, at start. Only user scope: a project or local scope server belongs
 * to one folder, and a turn is not that project.
 *
 * An entry is taken as the operator wrote it for their own CLI. Unlike an
 * upstreams file, a literal credential in `env` or `headers` is NOT refused:
 * it already sits in that file, and refusing would only make the person copy
 * it somewhere else. Every such value is redacted from what leaves the bridge
 * (`redact_literals`), and none is ever logged.
 *
 * Skipped, with a log line naming the server and the reason, never fatal:
 *   - a name an upstream cannot have (`NAME`, no `__`), or `bridge`, which is
 *     the bridge's own (its `bridge__*` tools always win);
 *   - a name `--mcp-upstreams` already uses: the explicit file wins;
 *   - `type: "sse"` (the hub speaks stdio and Streamable HTTP only), or any
 *     other type it does not know;
 *   - `${VAR}` expansion anywhere: Claude Code expands it from its own
 *     environment, the bridge does not guess at one;
 *   - credentials in the url, or a url that is not http(s);
 *   - `headersHelper` or `oauth`, which only Claude Code itself acts on;
 *   - a url without `type: "http"` (Claude Code allows a missing type only for stdio);
 *   - an `alwaysLoad` that is not true or false.
 *
 * Claude Code's own `alwaysLoad: true` on an entry becomes `always_load`, so a
 * server the operator has Claude load in full is loaded in full here too.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { UPSTREAM_SEPARATOR, type UpstreamConfig } from './upstream.js';

/** The name of the bridge's own MCP server; an imported server never takes it. */
export const RESERVED_UPSTREAM_NAMES = new Set(['bridge']);

const NAME = /^[a-z0-9_-]{1,32}$/i;

export interface ClaudeImport {
  /** Where it read from. */
  path: string;
  servers: Record<string, UpstreamConfig>;
  /** Servers left out, with why. Names and reasons only, never a value. */
  skipped: Array<{ name: string; reason: string }>;
}

/** Where Claude Code keeps its user configuration. */
export function claudeConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env['CLAUDE_CONFIG_DIR'];
  return dir ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
}

function stringMap(v: unknown): Record<string, string> | null {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val !== 'string') return null;
    out[k] = val;
  }
  return out;
}

const EXPANSION = /\$\{[^}]*\}/;

/** One entry of Claude Code's `mcpServers`, as an upstream; a string is why it was skipped. */
function convert(raw: unknown): UpstreamConfig | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  const c = raw as Record<string, unknown>;
  // Claude Code's own per-server switch, so a server it always loads stays always loaded here.
  const alwaysLoad = c['alwaysLoad'];
  if (alwaysLoad !== undefined && typeof alwaysLoad !== 'boolean') return 'alwaysLoad is not true or false';
  const loading = alwaysLoad === true ? { always_load: true } : {};
  // Claude Code allows a missing type only for stdio.
  if (c['type'] === undefined && c['url'] !== undefined) return 'a url without "type": "http"';
  const type = c['type'] ?? 'stdio';
  if (type === 'stdio') {
    if (typeof c['command'] !== 'string' || c['command'] === '') return 'stdio without a command';
    const args = c['args'] ?? [];
    if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) return 'args is not a list of strings';
    const env = stringMap(c['env']);
    if (!env) return 'env is not a map of strings';
    if ([c['command'], ...args, ...Object.values(env)].some((s) => EXPANSION.test(s as string))) {
      return 'uses ${VAR} expansion, which only Claude Code does';
    }
    return {
      command: c['command'],
      ...(args.length ? { args: args as string[] } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...loading,
      redact_literals: true,
    };
  }
  if (type === 'http') {
    if (typeof c['url'] !== 'string') return 'http without a url';
    // Claude Code signs these in itself; here they would connect without it.
    if (c['headersHelper'] !== undefined) return 'headersHelper, which only Claude Code runs';
    if (c['oauth'] !== undefined) return 'Claude Code\'s own OAuth sign-in; give it "auth": "oauth" in an --mcp-upstreams file';
    const headers = stringMap(c['headers']);
    if (!headers) return 'headers is not a map of strings';
    if ([c['url'], ...Object.values(headers)].some((s) => EXPANSION.test(s))) {
      return 'uses ${VAR} expansion, which only Claude Code does';
    }
    let url: URL;
    try { url = new URL(c['url']); } catch { return 'url is not a URL'; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'url is not http(s)';
    if (url.username || url.password) return 'credentials in the url';
    return {
      url: c['url'],
      ...(Object.keys(headers).length ? { headers } : {}),
      ...loading,
      redact_literals: true,
    };
  }
  if (type === 'sse') return 'SSE transport, which the bridge does not speak (stdio and Streamable HTTP only)';
  return `unknown type ${JSON.stringify(String(type)).slice(0, 40)}`;
}

/**
 * Read Claude Code's user-scope MCP servers. `taken` are names already used
 * (the `--mcp-upstreams` file), which win. A missing file is no servers; an
 * unreadable or non-JSON one throws, naming the path (never its contents).
 */
export function readClaudeUserServers(path: string, taken: Iterable<string> = []): ClaudeImport {
  const out: ClaudeImport = { path, servers: {}, skipped: [] };
  if (!existsSync(path)) return out;
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    // The parser's message can quote the file, which may hold a credential.
    throw new Error(`--mcp-from-claude: cannot read ${path} as JSON${err instanceof SyntaxError ? '' : ` (${err instanceof Error ? (err as NodeJS.ErrnoException).code ?? 'error' : 'error'})`}`);
  }
  const map = doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>)['mcpServers'] : undefined;
  if (map === undefined) return out;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new Error(`--mcp-from-claude: "mcpServers" in ${path} is not an object`);
  }
  const used = new Set(taken);
  for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
    if (!NAME.test(name) || name.includes(UPSTREAM_SEPARATOR)) {
      out.skipped.push({ name, reason: `a name is 1-32 letters, digits, "-" or "_", without "${UPSTREAM_SEPARATOR}"` });
      continue;
    }
    if (RESERVED_UPSTREAM_NAMES.has(name.toLowerCase())) {
      out.skipped.push({ name, reason: 'the name is the bridge\'s own' });
      continue;
    }
    if (used.has(name)) {
      out.skipped.push({ name, reason: '--mcp-upstreams has a server of that name, and it wins' });
      continue;
    }
    const cfg = convert(raw);
    if (typeof cfg === 'string') {
      out.skipped.push({ name, reason: cfg });
      continue;
    }
    out.servers[name] = cfg;
  }
  return out;
}

/**
 * The upstreams a bridge runs with: the `--mcp-upstreams` file's, plus Claude
 * Code's user-scope servers when the operator asked (`fromClaude`). The file
 * wins a name both use. Throws only as readClaudeUserServers does.
 */
export function withClaudeServers(
  explicit: Record<string, UpstreamConfig> | undefined,
  fromClaude: boolean,
  path: string,
): { upstreams: Record<string, UpstreamConfig> | undefined; imported: ClaudeImport | null } {
  if (!fromClaude) return { upstreams: explicit, imported: null };
  const imported = readClaudeUserServers(path, Object.keys(explicit ?? {}));
  const merged = { ...imported.servers, ...(explicit ?? {}) };
  return { upstreams: Object.keys(merged).length ? merged : undefined, imported };
}
