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
 * `disableAllHooks` is load-bearing: without it the question runs the project's
 * SessionStart hooks. See docs/decisions/0029.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';

import type { ResolvedModels } from '../protocol/types.js';
import { createLogger } from '../utils/logger.js';
import { settingsFiles } from './claude-model.js';
import { applyClaudeToken } from './claude-token.js';
import { buildSpawnEnv, getBridgeWorkingDir } from './env.js';

const log = createLogger('ClaudeModels');

/** The aliases reported; the CLI lists many more, most of them old versions. */
export const REPORTED_ALIASES = ['opus', 'fable', 'sonnet', 'haiku'] as const;

const REQUEST_TIMEOUT_MS = 10_000;

const PROBE_ARGS = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--strict-mcp-config', '--no-session-persistence', '--settings', '{"disableAllHooks":true}',
];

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

/** Ask Claude Code in one folder. `command` and `timeoutMs` are test seams. Null when it did not answer. */
export function askClaudeModels(cwd: string, command = 'claude', timeoutMs = REQUEST_TIMEOUT_MS): Promise<FolderAnswer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const answer: FolderAnswer = { model: null, aliases: {} };
    const child = spawn(command, PROBE_ARGS, { cwd, env: probeEnv(), stdio: ['pipe', 'pipe', 'ignore'] });

    const finish = (result: FolderAnswer | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill('SIGKILL');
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

/** Whether a folder's OWN settings can change the model; any other folder uses the general default and is not asked. */
function namesAModel(root: string): boolean {
  return ['settings.local.json', 'settings.json'].some((file) => {
    try {
      const parsed = JSON.parse(readFileSync(join(root, '.claude', file), 'utf8')) as { model?: unknown; env?: unknown } | null;
      return text(parsed?.model) !== null
        || Object.keys((parsed?.env ?? {}) as object).some((key) => key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_USE_'));
    } catch {
      return false;
    }
  });
}

/** The whole report for these allowed folders, or null when Claude Code did not answer. */
export async function resolveClaudeModels(
  roots: string[],
  ask: (cwd: string) => Promise<FolderAnswer | null> = askClaudeModels,
): Promise<ResolvedModels | null> {
  const general = await ask(getBridgeWorkingDir());
  if (general === null || (general.model === null && Object.keys(general.aliases).length === 0)) return null;

  const folders: ResolvedModels['folders'] = [];
  for (const path of roots.filter(namesAModel)) {
    // A folder that did not answer is listed without a model: its default is unknown, not the general one.
    const own = (await ask(path))?.model ?? null;
    if (own !== general.model) folders.push({ path, default: own });
  }
  return { default: general.model, aliases: general.aliases, folders };
}

/** Changes when Claude Code is replaced or a settings file that can name a model changes. Cheap: no process is started. */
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
  for (const file of new Set([null, ...roots].flatMap((root) => settingsFiles(env, root)))) {
    hash.update(`\n${file}\n`);
    try {
      hash.update(readFileSync(file));
    } catch {
      hash.update('-');
    }
  }
  return hash.digest('hex');
}
