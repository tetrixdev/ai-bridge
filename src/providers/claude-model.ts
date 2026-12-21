/**
 * The model a RESUMED Claude turn runs on when the request names none.
 *
 * `claude --resume <id>` keeps the model the session started on unless
 * `--model` is passed: a fresh turn without `--model` gets the CLI's current
 * default, a resumed one does not. So after a Claude Code update brings a new
 * model, every running conversation stayed on its starting model for good, and
 * so did every helper it started (they inherit it). Verified on Claude Code
 * 2.1.354: a session started on claude-opus-5-5 and resumed without `--model`
 * answers on 5.5; resumed with `--model default` it answers on 5.6, history
 * intact.
 *
 * So a resume with no requested model passes what a fresh turn would have
 * used, in the CLI's own order: ANTHROPIC_MODEL, then `model` in the user's
 * settings.json, then `default` (the account's current default model).
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The `--model` value for a resumed turn whose request named no model. */
export function resumeModel(
  env: NodeJS.ProcessEnv,
  readSettings: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): string {
  const fromEnv = env['ANTHROPIC_MODEL']?.trim();
  if (fromEnv) return fromEnv;
  const dir = env['CLAUDE_CONFIG_DIR']?.trim() || join(env['HOME']?.trim() || homedir(), '.claude');
  try {
    const parsed: unknown = JSON.parse(readSettings(join(dir, 'settings.json')));
    const model = (parsed as { model?: unknown } | null)?.model;
    if (typeof model === 'string' && model.trim()) return model.trim();
  } catch {
    // No settings file, or not JSON: the CLI then uses its default too.
  }
  return 'default';
}
