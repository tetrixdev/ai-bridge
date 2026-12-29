/**
 * Which model version Claude Code would really run: behind its default, and
 * behind the aliases a server can ask for (`resolved_models`, PROTOCOL.md).
 *
 * Asked of Claude Code itself, not worked out from its settings: only the CLI
 * knows which version an alias means today and how all its settings add up.
 * Two control requests on `claude -p` answer it, without a message, so without
 * using any allowance. Verified on Claude Code 2.1.357, in about 0.7 s:
 *   - `initialize`: `models[]` with `value` (the alias) and `resolvedModel`;
 *   - `get_settings`: `applied.model`, the model a fresh turn would run on.
 * The `default` entry of `initialize` is NOT used: it ignores a model named in
 * the settings.
 *
 * Claude Code is never started IN a project folder for this: that would run the
 * project's own commands (hooks, sign-in helpers) without anyone chatting. A
 * folder's model settings are handed over as data instead. See docs/decisions/0029.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

import type { ResolvedModels } from '../protocol/types.js';
import { createLogger } from '../utils/logger.js';
import { settingsFiles } from './claude-model.js';
import { applyClaudeToken, currentClaudeToken } from './claude-token.js';
import { buildSpawnEnv, getBridgeWorkingDir } from './env.js';

const log = createLogger('ClaudeModels');

/** The aliases reported; the CLI lists many more, most of them old versions. */
export const REPORTED_ALIASES = ['opus', 'fable', 'sonnet', 'haiku'] as const;

const REQUEST_TIMEOUT_MS = 10_000;
/** How long Claude Code gets to tidy up after itself before it is ended by force. */
const STOP_GRACE_MS = 2_000;

/** A settings file is a few KB; anything larger is not read. */
const MAX_SETTINGS_BYTES = 1024 * 1024;

const PROBE_ARGS = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--strict-mcp-config', '--no-session-persistence', '--settings',
];

/** Everything the owner's own settings could make this question run, switched off. */
const RUN_NOTHING = {
  disableAllHooks: true,
  apiKeyHelper: '',
  awsAuthRefresh: '',
  awsCredentialExport: '',
  gcpAuthRefresh: '',
  otelHeadersHelper: '',
};

/** The environment settings that decide which model a name stands for. */
const MODEL_ENV = /^(ANTHROPIC_MODEL|ANTHROPIC_DEFAULT_\w+|CLAUDE_CODE_USE_\w+|AWS_REGION|CLOUD_ML_REGION)$/;

/** A folder with one of these runs on another account or gateway, whose default is not ours to say. */
const OWN_ACCOUNT_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'];

/** A folder's settings that name a model, as `--settings` takes them. */
export interface ModelSettings {
  model?: string;
  modelOverrides?: Record<string, unknown>;
  env?: Record<string, string>;
}

interface FolderAnswer {
  model: string | null;
  aliases: Record<string, string>;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The environment a turn gets, the active Claude token included, so the answer is about the same account. */
function probeEnv(): NodeJS.ProcessEnv {
  const env = buildSpawnEnv();
  applyClaudeToken(env);
  return env;
}

/** Signal Claude Code and everything it started: it leads a process group of its own (as in stop.ts). */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid !== undefined) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Not a group leader, or already gone.
  }
  child.kill(signal);
}

/** Ask it to stop first: ended by force it leaves its session note behind in ~/.claude/sessions. */
function stop(child: ChildProcess): void {
  const force = (): void => signalGroup(child, 'SIGKILL');
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const timer = setTimeout(force, STOP_GRACE_MS);
  child.once('exit', () => {
    clearTimeout(timer);
    force();
  });
  signalGroup(child, 'SIGTERM');
}

/**
 * Ask Claude Code, with a folder's model settings on top of the owner's own.
 * `command` and `timeoutMs` are test seams. Null when it did not answer.
 */
export function askClaudeModels(settings: ModelSettings = {}, command = 'claude', timeoutMs = REQUEST_TIMEOUT_MS): Promise<FolderAnswer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const answer: FolderAnswer = { model: null, aliases: {} };
    const child = spawn(command, [...PROBE_ARGS, JSON.stringify({ ...settings, ...RUN_NOTHING })], {
      cwd: getBridgeWorkingDir(),
      env: probeEnv(),
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
    });

    const finish = (result: FolderAnswer | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      stop(child);
      resolve(result);
    };
    const timer = setTimeout(() => {
      log.debug('Claude Code did not say which models it uses in time');
      finish(null);
    }, timeoutMs);
    timer.unref();

    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => {});

    createInterface({ input: child.stdout }).on('line', (line) => {
      let frame: { type?: unknown; response?: { request_id?: unknown; response?: Record<string, unknown> } };
      try {
        frame = JSON.parse(line) as typeof frame;
      } catch {
        return;
      }
      if (frame?.type !== 'control_response') return;
      const body = frame.response?.response;

      if (frame.response?.request_id === 'models') {
        for (const entry of Array.isArray(body?.['models']) ? body['models'] as Array<Record<string, unknown> | null> : []) {
          const alias = text(entry?.['value']);
          const resolved = text(entry?.['resolvedModel']);
          if (alias && resolved && (REPORTED_ALIASES as readonly string[]).includes(alias)) answer.aliases[alias] = resolved;
        }
      } else if (frame.response?.request_id === 'settings') {
        answer.model = text((body?.['applied'] as Record<string, unknown> | undefined)?.['model']);
        finish(answer);
      }
    });

    child.stdin.write(
      `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`
      + `${JSON.stringify({ type: 'control_request', request_id: 'settings', request: { subtype: 'get_settings' } })}\n`,
    );
  });
}

/**
 * A settings file's text, or null when it is absent or no ordinary small file.
 * A project can hold a link to a device or a pipe, and this runs every minute.
 */
function readSettingsText(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    let length = 0;
    while (length < stat.size) {
      const read = readSync(fd, buffer, length, stat.size - length, null);
      if (read === 0) break;
      length += read;
    }
    return buffer.toString('utf8', 0, length);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const record = (v: unknown): Record<string, unknown> =>
  (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/**
 * What a folder's OWN settings say about the model: null when nothing (the
 * general answer holds there), 'unknown' when it signs in as another account.
 */
export function folderModelSettings(root: string): ModelSettings | 'unknown' | null {
  const found: ModelSettings = {};
  const env: Record<string, string> = {};
  // Lowest precedence first, so the local file wins.
  for (const file of ['settings.json', 'settings.local.json']) {
    let settings: Record<string, unknown>;
    try {
      settings = record(JSON.parse(readSettingsText(join(root, '.claude', file)) ?? '{}'));
    } catch {
      continue;
    }
    const fileEnv = record(settings['env']);
    if (text(settings['apiKeyHelper']) || OWN_ACCOUNT_ENV.some((key) => text(fileEnv[key]))) return 'unknown';
    const model = text(settings['model']);
    if (model) found.model = model;
    const overrides = record(settings['modelOverrides']);
    if (Object.keys(overrides).length > 0) found.modelOverrides = { ...found.modelOverrides, ...overrides };
    for (const [key, value] of Object.entries(fileEnv)) {
      if (MODEL_ENV.test(key) && typeof value !== 'object') env[key] = String(value);
    }
  }
  if (Object.keys(env).length > 0) found.env = env;
  return Object.keys(found).length > 0 ? found : null;
}

const sameAliases = (a: Record<string, string>, b: Record<string, string>): boolean =>
  REPORTED_ALIASES.every((alias) => a[alias] === b[alias]);

/** The whole report for these allowed folders, or null when Claude Code did not answer. */
export async function resolveClaudeModels(
  roots: string[],
  ask: (settings: ModelSettings) => Promise<FolderAnswer | null> = askClaudeModels,
): Promise<ResolvedModels | null> {
  const general = await ask({});
  if (general === null || (general.model === null && Object.keys(general.aliases).length === 0)) return null;

  const folders: ResolvedModels['folders'] = [];
  for (const path of roots) {
    const settings = folderModelSettings(path);
    if (settings === null) continue;
    // No answer: this folder's versions are unknown, not the general ones.
    const own = (settings === 'unknown' ? null : await ask(settings)) ?? { model: null, aliases: {} };
    const aliases = sameAliases(own.aliases, general.aliases) ? {} : { aliases: own.aliases };
    if (own.model !== general.model || 'aliases' in aliases) folders.push({ path, default: own.model, ...aliases });
  }
  return { default: general.model, aliases: general.aliases, folders };
}

/** Changes when Claude Code, the account or a settings file that can name a model changes. Starts no process. */
export function claudeModelsFingerprint(roots: string[], env: NodeJS.ProcessEnv = process.env): string {
  const hash = createHash('sha256');
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    try {
      const binary = realpathSync(join(dir, 'claude'));
      hash.update(`${binary}:${statSync(binary).mtimeMs}`);
      break;
    } catch {
      continue;
    }
  }
  hash.update(`\n${currentClaudeToken() ?? '-'}\n`);
  const files = new Set([null, ...roots].flatMap((root) => settingsFiles(env, root)));
  const signIn = join(dirname(settingsFiles(env, null).at(-1)!), '.credentials.json');
  try {
    hash.update(String(statSync(signIn).mtimeMs));
  } catch {
    hash.update('-');
  }
  for (const file of files) hash.update(`\n${file}\n${readSettingsText(file) ?? '-'}`);
  return hash.digest('hex');
}
