/**
 * The model a RESUMED Claude turn runs on when the request names none.
 *
 * `claude --resume <id>` keeps the model the session started on unless
 * `--model` is passed: a fresh turn without `--model` gets the CLI's current
 * choice, a resumed one does not. So after a Claude Code update brought a new
 * model, every running conversation stayed on its starting model for good, and
 * so did every helper it started (they inherit it). Verified on Claude Code
 * 2.1.354: a session started on claude-opus-5-5 and resumed without `--model`
 * answers on 5.5; resumed with `--model default` it answers on 5.6, history
 * intact.
 *
 * So a resume with no requested model passes what a fresh turn would choose,
 * following the CLI's order (code.claude.com/docs/en/model-config):
 *   1. ANTHROPIC_MODEL: the `env` block of the highest-precedence settings file
 *      that sets it (a settings env block overrides the shell's, checked on
 *      2.1.354), else the process environment;
 *   2. `model` in the highest-precedence settings file that sets it;
 *   3. `default`, the account's current default.
 * Settings files, highest first: the managed file (per platform), the working
 * directory's .claude/settings.local.json and .claude/settings.json, then the
 * user's (under CLAUDE_CONFIG_DIR, else ~/.claude).
 *
 * Known limit: managed settings the bridge cannot read as a file (pushed from
 * the admin console, managed-settings.d drop-ins, MDM or plist policies) are
 * not seen. Where one of those sets a model, a resume passes the next source's
 * model or `default` instead.
 *
 * `default` is only passed on a CLI known to accept it (RESUME_MODEL_MIN_VERSION,
 * checked on 2.1.346, 2.1.353 and 2.1.354). On an older or undetected CLI the
 * resume runs as before, without `--model`, rather than risk every resumed turn
 * failing on a model name that CLI does not know.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getDetectedClaudeVersion, isVersionAtLeast } from './subagent-prompt.js';

/** Oldest Claude Code checked to accept `--model default` on a resume. */
export const RESUME_MODEL_MIN_VERSION = '2.1.346';

/** Where Claude Code reads its managed settings file on this platform. */
function managedSettingsPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

let managedOverride: string | null = null;

/** Point the managed settings file elsewhere, so tests do not read the host's. */
export function setManagedSettingsPathForTests(path: string | null): void {
  managedOverride = path;
}

/** The settings files that can name a model, highest precedence first. */
export function settingsFiles(
  env: NodeJS.ProcessEnv,
  workingDir: string | null,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const userDir = env['CLAUDE_CONFIG_DIR']?.trim() || join(env['HOME']?.trim() || homedir(), '.claude');
  return [
    managedOverride ?? managedSettingsPath(platform),
    ...(workingDir ? [join(workingDir, '.claude', 'settings.local.json'), join(workingDir, '.claude', 'settings.json')] : []),
    join(userDir, 'settings.json'),
  ];
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * The `--model` value for a resumed turn whose request named no model, or null
 * to pass none (a CLI older than RESUME_MODEL_MIN_VERSION, or one not detected).
 */
export function resumeModel(
  env: NodeJS.ProcessEnv,
  workingDir: string | null,
  version: string | null = getDetectedClaudeVersion(),
  readSettings: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): string | null {
  if (!isVersionAtLeast(version, RESUME_MODEL_MIN_VERSION)) return null;
  const settings = settingsFiles(env, workingDir).map((path) => {
    try {
      const parsed: unknown = JSON.parse(readSettings(path));
      return parsed !== null && typeof parsed === 'object' ? (parsed as { model?: unknown; env?: unknown }) : {};
    } catch {
      return {}; // Missing or not JSON: the CLI skips it too.
    }
  });
  const fromEnv =
    settings.map((s) => text((s.env as Record<string, unknown> | undefined)?.['ANTHROPIC_MODEL'])).find((m) => m !== null) ??
    text(env['ANTHROPIC_MODEL']);
  if (fromEnv) return fromEnv;
  return settings.map((s) => text(s.model)).find((m) => m !== null) ?? 'default';
}
