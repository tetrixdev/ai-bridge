import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * How full the conversation's context is, and where the CLI compacts it.
 *
 * Two halves. A tracker that reads the turn's frames as they pass (the main
 * assistant's per-request usage, and any `compact_boundary`), and a resolver
 * that works out, from the machine's own settings, the window the CLI
 * compacts against and the token count where it starts doing so. Both feed
 * `done.data.context` and `done.data.compactions`; see PROTOCOL.md.
 *
 * Nothing here throws. A settings file that is missing, unreadable or not
 * JSON counts as absent: a figure on a progress bar is never worth a turn.
 */

/**
 * What the CLI keeps free below the window for the answer it is writing
 * (`min(maxOutputTokens, 20000)`), and below that again for the summary a
 * compaction writes (13000). Read off Claude Code 2.1.323's bundle: the
 * effective window is `window - min(maxOutputTokens, 20000)` and the threshold
 * is `effective - 13000`. Together 33,000 for any model that may write 20K or
 * more: 400K compacts at 367K, 1M at 967K. Unchanged in 2.1.345, checked
 * against its own `get_context_usage` answer and by where it compacts.
 */
export const COMPACT_OUTPUT_RESERVE_TOKENS = 20_000;
export const COMPACT_SUMMARY_BUFFER_TOKENS = 13_000;

/** The window "auto" means for a model with a 1M context window (see autoWindow). */
export const AUTO_WINDOW_FOR_1M_MODEL = 400_000;
/** The smallest window the CLI takes: the environment is raised to it, a smaller setting is ignored. */
export const MIN_AUTO_COMPACT_WINDOW = 100_000;
const ONE_MILLION = 1_000_000;

export type AutoCompactSource = 'auto' | 'setting' | 'env' | 'off';

export interface AutoCompactState {
  /** The window the CLI compacts against; null when compaction is off or unknown. */
  window: number | null;
  source: AutoCompactSource;
  /** Token count where automatic compaction starts; null when off or unknown. */
  threshold: number | null;
}

export interface AutoCompactInputs {
  /** The model the CLI resolved for the turn (from `init`). */
  model: string | null;
  /** That model's context window, from the result's `modelUsage`. */
  modelWindow: number | null;
  /** That model's output cap, from the result's `modelUsage`. */
  maxOutputTokens?: number | null;
  /** The environment the CLI was started with. */
  env: NodeJS.ProcessEnv;
  /** The turn's working folder; its `.claude/` settings count. */
  workingDir?: string;
  /** Overrides for tests. */
  homeDir?: string;
  managedSettingsPath?: string;
}

/** Where the managed (policy) settings live on this platform. */
function defaultManagedSettingsPath(): string {
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (process.platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';

  return '/etc/claude-code/managed-settings.json';
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));

    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function truthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;

  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * A token count written as text, as the environment and the CLI's notices do:
 * "400000", "400k", "501.3k" or "1m". Anything else is undefined.
 */
export function parseWindow(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;

  const text = value.trim().toLowerCase().replace(/[_,]/g, '');
  const match = /^(\d+(?:\.\d+)?)([km]?)$/.exec(text);
  if (match === null) return undefined;
  const factor = match[2] === 'k' ? 1_000 : match[2] === 'm' ? 1_000_000 : 1;
  const tokens = Math.floor(Number(match[1]) * factor);

  return tokens > 0 ? tokens : undefined;
}

/**
 * A window in a settings file: a whole number the CLI accepts, or "auto". The
 * CLI ignores anything else there, a string such as "300k" included.
 */
function settingWindow(value: unknown): number | 'auto' | undefined {
  if (value === 'auto') return 'auto';

  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_AUTO_COMPACT_WINDOW ? value : undefined;
}

/** A model id as settings name it: no `[1m]` suffix, no date stamp, lower case. */
function modelKey(model: string): string {
  return model.trim().toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
}

/**
 * The window one settings file sets for this model: per-model first, then top
 * level. "auto" for a model asks for the default; a top-level "auto" is the
 * same as saying nothing, so a lower level's figure still counts.
 */
function windowFrom(settings: Record<string, unknown>, model: string | null): number | 'auto' | undefined {
  const perModel = settings['modelSettings'];
  if (model !== null && typeof perModel === 'object' && perModel !== null && !Array.isArray(perModel)) {
    const wanted = modelKey(model);
    let loose: number | 'auto' | undefined;
    for (const [key, entry] of Object.entries(perModel as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null) continue;
      const value = settingWindow((entry as Record<string, unknown>)['autoCompactWindow']);
      if (value === undefined) continue;
      if (key === model) return value;
      if (modelKey(key) === wanted && loose === undefined) loose = value;
    }
    if (loose !== undefined) return loose;
  }

  const top = settingWindow(settings['autoCompactWindow']);

  return top === 'auto' ? undefined : top;
}

/** The variables that decide compaction; a settings file's `env` block may set them too. */
const COMPACT_ENV = ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT'];

/** The environment as the CLI sees it: each settings file's `env` over the process's, highest level last. */
function effectiveEnv(base: NodeJS.ProcessEnv, levels: Array<Record<string, unknown>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of COMPACT_ENV) env[name] = base[name];
  for (const settings of [...levels].reverse()) {
    const block = settings['env'];
    if (typeof block !== 'object' || block === null) continue;
    for (const name of COMPACT_ENV) {
      const value = (block as Record<string, unknown>)[name];
      if (typeof value === 'string' || typeof value === 'number') env[name] = String(value);
    }
  }

  return env;
}

/** CLAUDE_AUTOCOMPACT_PCT_OVERRIDE as a percentage, or null when it asks for nothing. */
function pctOverride(env: NodeJS.ProcessEnv): number | null {
  const pct = parseFloat(env['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'] ?? '');

  return pct > 0 && pct <= 100 ? pct : null;
}

/**
 * The window when nobody configured one. A model whose own window is 1M gets
 * 400K. The whole model window counts for a smaller model, for a 200K model
 * run at 1M (the CLI keeps `[1m]` in its id), and when a percentage override
 * is set, which the CLI takes of the whole window.
 */
function autoWindow(model: string | null, modelWindow: number, env: NodeJS.ProcessEnv): number {
  const whole = modelWindow < ONE_MILLION || model?.toLowerCase().endsWith('[1m]') === true || pctOverride(env) !== null;

  return whole ? modelWindow : AUTO_WINDOW_FOR_1M_MODEL;
}

/**
 * The threshold for a window: what the CLI keeps free below it subtracted, or
 * a lower figure when CLAUDE_AUTOCOMPACT_PCT_OVERRIDE asks for one (the CLI
 * takes that percentage of the effective window, never above the default).
 */
export function thresholdFor(window: number, maxOutputTokens: number | null | undefined, env: NodeJS.ProcessEnv): number {
  const reserve = Math.min(
    typeof maxOutputTokens === 'number' && maxOutputTokens > 0 ? maxOutputTokens : COMPACT_OUTPUT_RESERVE_TOKENS,
    COMPACT_OUTPUT_RESERVE_TOKENS,
  );
  const effective = window - reserve;
  const standard = effective - COMPACT_SUMMARY_BUFFER_TOKENS;
  const pct = pctOverride(env);
  const threshold = pct !== null
    ? Math.min(Math.floor(effective * (pct / 100)), standard)
    : standard;

  return Math.max(0, threshold);
}

/**
 * The window the CLI compacts this turn's conversation against, from the
 * machine's settings, re-read on every call (a setting changed between turns
 * counts from the next one).
 *
 * Precedence, highest first: the environment (a settings file's `env` block
 * included), managed settings, the working folder's
 * `.claude/settings.local.json` and `.claude/settings.json`, then the user's
 * `settings.json`. At each level a `modelSettings.<model>` entry wins over the
 * top-level `autoCompactWindow`. Nothing at all is the CLI's default, see
 * autoWindow. Every rule here was compared with what 2.1.345 answers to
 * `get_context_usage` for the same settings.
 */
export function resolveAutoCompact(inputs: AutoCompactInputs): AutoCompactState {
  try {
    return resolve(inputs);
  } catch {
    return { window: null, source: 'auto', threshold: null };
  }
}

function resolve(inputs: AutoCompactInputs): AutoCompactState {
  const { model, modelWindow, workingDir } = inputs;
  const off: AutoCompactState = { window: null, source: 'off', threshold: null };

  const configDir = inputs.env['CLAUDE_CONFIG_DIR'] || join(inputs.homeDir ?? homedir(), '.claude');
  const levels: Array<Record<string, unknown>> = [];
  for (const path of [
    inputs.managedSettingsPath ?? defaultManagedSettingsPath(),
    ...(workingDir ? [join(workingDir, '.claude', 'settings.local.json'), join(workingDir, '.claude', 'settings.json')] : []),
    join(configDir, 'settings.json'),
  ]) {
    const settings = readJson(path);
    if (settings !== null) levels.push(settings);
  }

  const env = effectiveEnv(inputs.env, levels);
  if (truthyEnv(env['DISABLE_AUTO_COMPACT']) || truthyEnv(env['DISABLE_COMPACT'])) return off;

  // Whether compaction runs at all: the first level that says, else the
  // CLI's older global config file, else on.
  let enabled: unknown;
  for (const settings of levels) {
    if (typeof settings['autoCompactEnabled'] === 'boolean') {
      enabled = settings['autoCompactEnabled'];
      break;
    }
  }
  if (enabled === undefined) {
    const legacy = readJson(inputs.env['CLAUDE_CONFIG_DIR'] ? join(inputs.env['CLAUDE_CONFIG_DIR'], '.claude.json') : join(inputs.homeDir ?? homedir(), '.claude.json'));
    if (typeof legacy?.['autoCompactEnabled'] === 'boolean') enabled = legacy['autoCompactEnabled'];
  }
  if (enabled === false) return off;

  const clamp = (window: number): number => (modelWindow !== null && modelWindow > 0 ? Math.min(window, modelWindow) : window);
  const finish = (window: number | null, source: AutoCompactSource): AutoCompactState => (window === null
    ? { window: null, source, threshold: null }
    : { window, source, threshold: thresholdFor(window, inputs.maxOutputTokens, env) });

  const fromEnv = parseWindow(env['CLAUDE_CODE_AUTO_COMPACT_WINDOW']);
  if (fromEnv !== undefined) return finish(clamp(Math.max(fromEnv, MIN_AUTO_COMPACT_WINDOW)), 'env');

  for (const settings of levels) {
    const value = windowFrom(settings, model);
    if (value === undefined) continue;
    if (value === 'auto') break;

    return finish(clamp(value), 'setting');
  }

  if (modelWindow === null || modelWindow <= 0) return finish(null, 'auto');

  return finish(autoWindow(model, modelWindow, env), 'auto');
}

/**
 * The CLI's notice that it moved this conversation's default window up, because
 * a large part of it (instructions, tools) cannot be compacted away: "Raised
 * this conversation's auto-compact window from 400k to 501.3k tokens". It comes
 * on every turn that reaches the default threshold, resumed ones included, and
 * is the only place an ordinary turn's stream names the new window (2.1.345).
 */
function raisedWindowFrom(frame: Record<string, unknown>): number | null {
  if (frame['subtype'] !== 'informational' || frame['tag'] !== 'auto_compact_window') return null;
  const match = /\bto ([\d.,]+[km]?) tokens/i.exec(typeof frame['content'] === 'string' ? frame['content'] : '');

  return parseWindow(match?.[1]) ?? null;
}

export interface Compaction {
  trigger: 'manual' | 'auto';
  pre_tokens: number | null;
  post_tokens: number | null;
}

export interface ContextFields {
  context?: {
    tokens: number;
    model_window: number | null;
    auto_compact_window: number | null;
    auto_compact_source: AutoCompactSource;
    threshold: number | null;
  };
  compactions?: Compaction[];
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The main assistant's frames carry no helper id. */
function isMain(frame: Record<string, unknown>): boolean {
  const parent = frame['parent_tool_use_id'];

  return !(typeof parent === 'string' && parent !== '');
}

/** The `modelUsage` entry of the turn's model: exact, then without a suffix, then the only one. */
function modelUsageOf(result: Record<string, unknown>, model: string | null): Record<string, unknown> | null {
  const usage = result['modelUsage'];
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return null;
  const entries = Object.entries(usage as Record<string, unknown>)
    .filter((e): e is [string, Record<string, unknown>] => typeof e[1] === 'object' && e[1] !== null);
  if (model !== null) {
    const exact = entries.find(([key]) => key === model);
    if (exact) return exact[1];
    const loose = entries.find(([key]) => modelKey(key) === modelKey(model));
    if (loose) return loose[1];
  }

  return entries.length === 1 ? entries[0][1] : null;
}

/**
 * Follows one turn's context. Feed it every frame; ask it for the `done`
 * fields at the end.
 *
 * The figure is the LAST main-assistant request's input side (fresh input +
 * cache writes + cache reads): that is what the conversation weighs now. The
 * `result` sums every request of the turn, which is the cost, not the size.
 * A compaction after that request leaves no figure until the next request.
 */
export function createContextTracker() {
  let tokens: number | null = null;
  let raisedWindow: number | null = null;
  const compactions: Compaction[] = [];

  return {
    /** Returns true when the frame was a compaction boundary (it carries nothing else). */
    noteFrame(frame: Record<string, unknown>): boolean {
      const type = frame['type'];
      if (type === 'assistant' && isMain(frame)) {
        const message = frame['message'] as Record<string, unknown> | undefined;
        const usage = message?.['usage'] as Record<string, unknown> | undefined;
        if (usage === undefined) return false;
        const parts = [usage['input_tokens'], usage['cache_creation_input_tokens'], usage['cache_read_input_tokens']].map(num);
        if (parts.every((p) => p === null)) return false;
        const sum = parts.reduce<number>((a, p) => a + (p ?? 0), 0);
        // A synthetic frame (an API error written as a message) reports zero:
        // it was no request and says nothing about the context.
        if (sum > 0) tokens = sum;

        return false;
      }
      if (type === 'system' && frame['subtype'] === 'compact_boundary') {
        if (!isMain(frame)) return true;
        const meta = (frame['compact_metadata'] ?? {}) as Record<string, unknown>;
        compactions.push({
          trigger: meta['trigger'] === 'manual' ? 'manual' : 'auto',
          pre_tokens: num(meta['pre_tokens']),
          post_tokens: num(meta['post_tokens']),
        });
        // `post_tokens` is only the compacted conversation part: the fixed
        // part (system prompt, tools, instruction files) is not in it, so it
        // understates the context many times over (measured: post 8,115, next
        // request 135,671). The figure from before the compaction is stale
        // too. No figure until the next request.
        tokens = null;

        return true;
      }
      if (type === 'system' && isMain(frame)) raisedWindow = raisedWindowFrom(frame) ?? raisedWindow;

      return false;
    },

    /** `context` and `compactions` for `done`; empty when there is nothing to say. */
    doneFields(result: Record<string, unknown>, model: string | null, settings: Omit<AutoCompactInputs, 'model' | 'modelWindow' | 'maxOutputTokens'>): ContextFields {
      try {
        const usage = modelUsageOf(result, model);
        const modelWindow = num(usage?.['contextWindow']);
        const fields: ContextFields = {};
        // No request since the last compaction (or none at all): no figure,
        // so no `context`. A consumer keeps its last reading.
        if (tokens !== null) {
          const maxOutputTokens = num(usage?.['maxOutputTokens']);
          let auto = resolveAutoCompact({ ...settings, model, modelWindow, maxOutputTokens });
          if (raisedWindow !== null && auto.source === 'auto' && auto.window !== null && raisedWindow > auto.window) {
            const window = modelWindow !== null ? Math.min(raisedWindow, modelWindow) : raisedWindow;
            auto = { window, source: 'auto', threshold: thresholdFor(window, maxOutputTokens, settings.env) };
          }
          fields.context = {
            tokens,
            model_window: modelWindow,
            auto_compact_window: auto.window,
            auto_compact_source: auto.source,
            threshold: auto.threshold,
          };
        }
        if (compactions.length > 0) fields.compactions = [...compactions];

        return fields;
      } catch {
        return {};
      }
    },
  };
}
