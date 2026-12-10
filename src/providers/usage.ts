import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { createLogger } from '../utils/logger.js';
import { activeClaudeLogin } from './claude-login.js';
import { currentClaudeToken } from './claude-token.js';

const log = createLogger('usage');

/** How long to wait on the vendor before giving up. A panel is waiting on this. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * One allowance window, already named.
 *
 * The label is composed here rather than by whoever asked, because this is the layer that
 * knows which CLI answered and what its vocabulary means. A consumer renders the list as
 * given, so a window kind nobody has seen yet still arrives with something readable on it.
 */
export interface UsageLimit {
  /** Human-readable, e.g. "Current session", "This week", "Fable this week". */
  label: string;
  /** Whole percent of the allowance consumed, 0-100. */
  percent: number;
  /** ISO 8601 instant at which this allowance refills, when the CLI says. */
  resets_at?: string;
  /** The CLI's own identifier for the window, passed through untranslated. */
  kind?: string;
  /** Coarse grouping the CLI puts the window in (e.g. session, weekly). */
  group?: string;
}

export type UsageAnswer =
  | { ok: true; limits: UsageLimit[] }
  /**
   * `unsupported` — this CLI has no notion of a subscription allowance.
   * `no_credential` — it has one, but nobody is signed in (or the sign-in expired).
   * `failed` — it tried and could not.
   */
  | { ok: false; reason: 'unsupported' | 'no_credential' | 'failed' }
  /**
   * `rate_limited` — the vendor refused with 429; `retry_at` (ISO 8601) is the moment it may
   * be asked again. Until then no process on this machine asks for this credential.
   */
  | { ok: false; reason: 'rate_limited'; retry_at: string };

/**
 * How long a successful answer is shared. Several bridges and the CLI itself often share one
 * sign-in on a machine, and the vendor rate-limits the endpoint per sign-in, so bridges asked
 * within a few minutes of each other share one call. A window moves by the percent over hours.
 */
const SHARE_OK_MS = 5 * 60_000;

/** How long to stay away after a 429 that did not say (no or unreadable Retry-After). */
const DEFAULT_BACKOFF_MS = 5 * 60_000;

/** The longest lockout believed; a Retry-After beyond it is clamped rather than obeyed for days. */
const MAX_BACKOFF_MS = 24 * 60 * 60_000;

/** The shortest: a Retry-After of 0 or a date already past (clock skew) still waits this long. */
const MIN_BACKOFF_MS = 60_000;

/**
 * What every process on this machine knows about the usage endpoint, per sign-in: the last
 * successful answer and when the vendor said to come back. Holds figures and times only. A
 * long-lived token is named by a short one-way fingerprint; the CLI's own sign-in by `cli` and
 * the fingerprint of its account id when the credentials carry one (`cli:acct:<hex>`), else its
 * saved profile name (`cli:work`), else nothing more, because the CLI rotates that token and a
 * lockout has to outlive the rotation. A shared answer is served only to the exact token it was read
 * with (`token`, a fingerprint), so a switch of account is never answered with the other's figures.
 */
const STATE_FILE = () => join(homedir(), '.ai-bridge', 'usage-state.json');

interface StateEntry {
  ok?: { at: string; token: string; limits: UsageLimit[] };
  retry_at?: string;
}
type State = Record<string, StateEntry>;

/** Where the Claude CLI keeps the credential it signs in with. */
const CLAUDE_CREDENTIALS = () => join(homedir(), '.claude', '.credentials.json');

/**
 * Read what is left of the subscription the Claude CLI on THIS machine is signed in as.
 *
 * The credential never leaves here. This reads it, calls the vendor, and returns only the
 * resulting figures, which is the whole reason the bridge does the asking rather than the
 * server that wanted to know.
 *
 * The token is re-read on every call, deliberately: the CLI refreshes it in place, so a
 * cached copy goes stale and starts failing for no visible reason.
 */
export async function readClaudeUsage(): Promise<UsageAnswer> {
  let accessToken: string;
  let accountKey: string | null = null;

  // A long-lived token in use (from the environment or the active one in the
  // token file) is the account Claude runs bill to, so its allowance is the one
  // asked about; the CLI's own sign-in may be a different account entirely.
  // When the vendor refuses to answer for that token, the answer is
  // no_credential, never the other account's figures.
  const longLived = currentClaudeToken();
  if (longLived) return remembered(`token:${fingerprint(longLived)}`, longLived);

  try {
    const raw = await readFile(CLAUDE_CREDENTIALS(), 'utf-8');
    const parsed = JSON.parse(raw) as {
      claudeAiOauth?: { accessToken?: unknown; accountUuid?: unknown; emailAddress?: unknown };
    };
    const token = parsed.claudeAiOauth?.accessToken;
    const account = [parsed.claudeAiOauth?.accountUuid, parsed.claudeAiOauth?.emailAddress].find(
      (v): v is string => typeof v === 'string' && v !== '',
    );
    if (account) accountKey = `cli:acct:${fingerprint(account)}`;

    if (typeof token !== 'string' || token === '') {
      log.debug('Claude credentials present but carry no access token');
      return { ok: false, reason: 'no_credential' };
    }

    accessToken = token;
  } catch (err) {
    // Not signed in, or signed in some other way. Not an error worth shouting about: it is
    // a normal state for a machine whose operator has not run `claude auth login`.
    log.debug('Could not read Claude credentials', { error: (err as Error).message });
    return { ok: false, reason: 'no_credential' };
  }

  if (accountKey) return remembered(accountKey, accessToken);
  let profile: string | null = null;
  try {
    profile = activeClaudeLogin();
  } catch {
    // An unreadable profiles directory only costs a finer key.
  }
  return remembered(profile ? `cli:${profile}` : 'cli', accessToken);
}

/** A stable name for a token that reveals nothing of it. */
function fingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

async function readState(): Promise<State> {
  try {
    const parsed = JSON.parse(await readFile(STATE_FILE(), 'utf-8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as State) : {};
  } catch {
    return {};
  }
}

/** Read-modify-write of one entry, replaced atomically. Losing a race costs one extra call. */
async function remember(key: string, entry: StateEntry): Promise<void> {
  try {
    const state = await readState();
    state[key] = entry;
    const dir = join(homedir(), '.ai-bridge');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${STATE_FILE()}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, STATE_FILE());
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  } catch (err) {
    log.debug('Could not write the usage state', { error: (err as Error).message });
  }
}

/** Asks in flight in this process, by key and token: simultaneous requests share one call. */
const inFlight = new Map<string, Promise<UsageAnswer>>();

/**
 * Answer from what this machine already knows when that is still good, and ask otherwise.
 * A lockout the vendor set is honoured by every process until it ends.
 */
function remembered(key: string, accessToken: string): Promise<UsageAnswer> {
  const id = `${key}\n${fingerprint(accessToken)}`;
  let pending = inFlight.get(id);
  if (!pending) {
    pending = rememberedOnce(key, accessToken).finally(() => inFlight.delete(id));
    inFlight.set(id, pending);
  }
  return pending;
}

async function rememberedOnce(key: string, accessToken: string): Promise<UsageAnswer> {
  const now = Date.now();
  const known = (await readState())[key] ?? {};

  if (known.retry_at && Date.parse(known.retry_at) > now) {
    return { ok: false, reason: 'rate_limited', retry_at: known.retry_at };
  }
  const token = fingerprint(accessToken);
  if (
    known.ok &&
    known.ok.token === token &&
    now - Date.parse(known.ok.at) < SHARE_OK_MS &&
    Array.isArray(known.ok.limits)
  ) {
    return { ok: true, limits: known.ok.limits };
  }

  const answer = await askUsage(accessToken);
  if (answer.ok) await remember(key, { ok: { at: new Date(now).toISOString(), token, limits: answer.limits } });
  else if (answer.reason === 'rate_limited') await remember(key, { ...known, retry_at: answer.retry_at });
  return answer;
}

/** Retry-After (seconds or an HTTP date) as an instant, defaulted and clamped. */
function retryAt(header: string | null): string {
  const now = Date.now();
  let wait = DEFAULT_BACKOFF_MS;
  const raw = header?.trim() ?? '';
  // Delta-seconds, or an HTTP date (which names a weekday or month, so has letters): V8's
  // Date.parse also reads bare numbers like "1.5" as dates in 2001, which is not one.
  if (/^\d+$/.test(raw)) wait = Number(raw) * 1000;
  else if (/[a-z]/i.test(raw) && !Number.isNaN(Date.parse(raw))) wait = Date.parse(raw) - now;
  wait = Math.min(Math.max(wait, MIN_BACKOFF_MS), MAX_BACKOFF_MS);
  return new Date(now + wait).toISOString();
}

/** The vendor's figures for one access token. */
async function askUsage(accessToken: string): Promise<UsageAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        authorization: `Bearer ${accessToken}`,
        // An OAuth subscription token is only accepted on this beta header; without it the
        // request is refused as if the credential were wrong.
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: 'no_credential' };
    }

    if (res.status === 429) {
      const retry = retryAt(res.headers?.get?.('retry-after') ?? null);
      log.debug('Usage endpoint rate-limited', { retry_at: retry });
      return { ok: false, reason: 'rate_limited', retry_at: retry };
    }

    if (!res.ok) {
      log.debug('Usage endpoint refused', { status: res.status });
      return { ok: false, reason: 'failed' };
    }

    const body = (await res.json()) as { limits?: unknown };

    if (!Array.isArray(body.limits)) {
      log.debug('Usage response carried no limits array');
      return { ok: false, reason: 'failed' };
    }

    return { ok: true, limits: body.limits.map(toLimit).filter((l): l is UsageLimit => l !== null) };
  } catch (err) {
    log.debug('Could not read usage', { error: (err as Error).message });
    return { ok: false, reason: 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

/** One vendor entry, narrowed to what a reader needs and named. Null when unusable. */
function toLimit(entry: unknown): UsageLimit | null {
  if (typeof entry !== 'object' || entry === null) return null;

  const row = entry as Record<string, unknown>;
  const percent = row['percent'];

  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;

  const kind = typeof row['kind'] === 'string' ? row['kind'] : undefined;
  const group = typeof row['group'] === 'string' ? row['group'] : undefined;
  const resetsAt = typeof row['resets_at'] === 'string' ? row['resets_at'] : undefined;

  return {
    label: labelFor(kind, scopedModel(row)),
    percent: Math.round(Math.max(0, Math.min(100, percent))),
    ...(resetsAt ? { resets_at: resetsAt } : {}),
    ...(kind ? { kind } : {}),
    ...(group ? { group } : {}),
  };
}

/** The model a window is scoped to, when it is scoped to one. */
function scopedModel(row: Record<string, unknown>): string | undefined {
  const scope = row['scope'];
  if (typeof scope !== 'object' || scope === null) return undefined;

  const model = (scope as Record<string, unknown>)['model'];
  if (typeof model !== 'object' || model === null) return undefined;

  const name = (model as Record<string, unknown>)['display_name'];
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/**
 * Put words on a window.
 *
 * Deliberately falls through to a readable default rather than dropping a kind it has not
 * met: which allowances exist, and which model gets one of its own, is the vendor's to
 * change, and a window that renders as nothing is worse than one named a little plainly.
 * Nothing downstream needs updating when a new kind appears.
 */
function labelFor(kind: string | undefined, model: string | undefined): string {
  if (model) {
    return `${model} this week`;
  }

  switch (kind) {
    case 'session':
      return 'Current session';
    case 'weekly_all':
      return 'This week';
    default:
      return humanise(kind);
  }
}

/** `some_new_window` -> `Some new window`. */
function humanise(kind: string | undefined): string {
  if (!kind) return 'Usage';

  const words = kind.replace(/[_-]+/g, ' ').trim();

  return words === '' ? 'Usage' : words.charAt(0).toUpperCase() + words.slice(1);
}
