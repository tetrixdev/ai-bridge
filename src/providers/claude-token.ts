/**
 * Long-lived Claude tokens for a bridge that runs as a service.
 *
 * `claude setup-token` prints a token (CLAUDE_CODE_OAUTH_TOKEN) meant for
 * exactly this: a machine nobody signs into interactively, such as a server
 * reached over SSH. Claude Code reads it from its environment, so the bridge
 * puts it into the environment of every Claude run it spawns.
 *
 * The tokens live in a file of their own (0600), named by AI_BRIDGE_CLAUDE_ENV
 * or `--claude-env`, rather than in the bridge's env file or the unit. The file
 * may hold one token or several named ones, one of which is active:
 *
 *   CLAUDE_CODE_OAUTH_TOKEN=<token>          the single token (name "default")
 *   CLAUDE_CODE_OAUTH_TOKEN_<NAME>=<token>   a named token, e.g. _WORK
 *   CLAUDE_TOKEN_ACTIVE=<name>               which one runs use
 *
 * Without CLAUDE_TOKEN_ACTIVE the single token is used, so a file from before
 * named tokens means what it always meant. An active name whose line is empty
 * means no token: Claude uses its own sign-in. The file is read again for
 * every Claude run, so `ai-bridge claude-token use <name>` switches accounts
 * without a restart. A token already in the bridge's own environment wins, so
 * a person can still override the file for one run.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const CLAUDE_TOKEN_KEY = 'CLAUDE_CODE_OAUTH_TOKEN';
export const CLAUDE_TOKEN_ACTIVE_KEY = 'CLAUDE_TOKEN_ACTIVE';
/** The name the single, unnamed CLAUDE_CODE_OAUTH_TOKEN line goes by. */
export const DEFAULT_TOKEN_NAME = 'default';

export type ClaudeTokenOutcome =
  | { status: 'loaded'; path: string; name: string }
  | { status: 'already_set' }
  | { status: 'unreadable'; path: string; reason: string }
  | { status: 'no_token'; path: string; name?: string }
  | { status: 'unknown_active'; path: string; name: string }
  | { status: 'too_open'; path: string; mode: string };

export interface ClaudeTokenFile {
  /** Name (lowercase) to token value; '' for a slot left empty. In file order. */
  tokens: Map<string, string>;
  /** CLAUDE_TOKEN_ACTIVE, lowercased; null when the file has no such line. */
  active: string | null;
}

const NAME = /^[a-z0-9_]+$/;

/** One KEY=value line, or null. `export ` and one pair of quotes are accepted,
 *  since that is how people write a file they also `source`. */
function pairOf(raw: string): [string, string] | null {
  const line = raw.trim().replace(/^export\s+/, '');
  if (line.startsWith('#')) return null;
  const eq = line.indexOf('=');
  if (eq <= 0) return null;
  const key = line.slice(0, eq).trim();
  let value = line.slice(eq + 1).trim();
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
    value = value.slice(1, -1);
  }
  return [key, value];
}

/** The slot a line's key stands for, lowercased, or null when it is no token line. */
function slotOf(key: string): string | null {
  if (key === CLAUDE_TOKEN_KEY) return DEFAULT_TOKEN_NAME;
  const name = key.startsWith(`${CLAUDE_TOKEN_KEY}_`) ? key.slice(CLAUDE_TOKEN_KEY.length + 1).toLowerCase() : '';

  return NAME.test(name) ? name : null;
}

/** Every token slot in the file and which one is active. */
export function parseClaudeTokenFile(text: string): ClaudeTokenFile {
  const tokens = new Map<string, string>();
  let active: string | null = null;
  for (const raw of text.split('\n')) {
    const pair = pairOf(raw);
    if (!pair) continue;
    const [key, value] = pair;
    if (key === CLAUDE_TOKEN_ACTIVE_KEY) {
      // A value that is not a name (a token pasted in by mistake) is never
      // echoed back: it becomes a placeholder that matches no slot.
      if (active === null) active = value === '' ? '' : NAME.test(value.toLowerCase()) ? value.toLowerCase() : '(not a valid name)';
      continue;
    }
    const name = slotOf(key);
    // The first line for a name wins, except that a filled line beats an
    // empty placeholder above it.
    if (name === null || (tokens.has(name) && tokens.get(name) !== '')) continue;
    tokens.set(name, value);
  }
  return { tokens, active };
}

/** The active token's name and value: the named one when CLAUDE_TOKEN_ACTIVE
 *  says which, else the single token. */
export function selectClaudeToken(file: ClaudeTokenFile):
  | { name: string; token: string }
  | { name: string | undefined; token: null; unknown: boolean } {
  const name = file.active || DEFAULT_TOKEN_NAME;
  const token = file.tokens.get(name);
  if (token) return { name, token };
  return { name: file.active || (file.tokens.has(DEFAULT_TOKEN_NAME) ? DEFAULT_TOKEN_NAME : undefined), token: null, unknown: !!file.active && token === undefined };
}

/** The single token in a KEY=value file, or null. Kept for callers that only
 *  want "is there a usable token": it answers with the active one. */
export function parseClaudeEnv(text: string): string | null {
  return selectClaudeToken(parseClaudeTokenFile(text)).token;
}

/** The file's text, refusing one others can read. */
function readPrivate(path: string): { text: string } | { status: 'too_open'; mode: string } | { status: 'unreadable'; reason: string } {
  try {
    const mode = statSync(path).mode & 0o777;
    if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
      return { status: 'too_open', mode: mode.toString(8).padStart(3, '0') };
    }
    return { text: readFileSync(path, 'utf8') };
  } catch (err) {
    return { status: 'unreadable', reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Put the active token from `path` into `env`, unless one is already there.
 *
 * Refuses a file others can read rather than using it: a token anybody on the
 * machine could copy is a sign-in anybody on the machine has. Every refusal is
 * returned with its reason, for the caller to log; none of them is fatal,
 * because a bridge with other CLIs still has work to do without Claude, and
 * Claude may still have a sign-in of its own.
 */
export function loadClaudeToken(path: string, env: NodeJS.ProcessEnv = process.env): ClaudeTokenOutcome {
  if (env[CLAUDE_TOKEN_KEY]) return { status: 'already_set' };
  const read = readPrivate(path);
  if ('status' in read) return read.status === 'too_open' ? { status: 'too_open', path, mode: read.mode } : { status: 'unreadable', path, reason: read.reason };
  const chosen = selectClaudeToken(parseClaudeTokenFile(read.text));
  if (chosen.token === null) {
    if (chosen.unknown && chosen.name) return { status: 'unknown_active', path, name: chosen.name };
    return chosen.name ? { status: 'no_token', path, name: chosen.name } : { status: 'no_token', path };
  }
  env[CLAUDE_TOKEN_KEY] = chosen.token;
  return { status: 'loaded', path, name: chosen.name };
}

/* ------------------------- per-run selection ------------------------- */

/** The file set at start, or null when there is none or the environment
 *  carried a token of its own (which then wins for every run). */
let configuredFile: string | null = null;
let configuredMayBeMissing = false;
let lastReported: string | null = null;
let reporter: ((outcome: ClaudeTokenOutcome) => void) | null = null;

/**
 * Name the token file every Claude run reads. Called once at start; a token in
 * the bridge's own environment still wins over it. `report` hears an
 * outcome whenever it differs from the last one (a switch, a file gone bad),
 * so the log says which account runs use without a line per turn. With
 * `mayBeMissing` a file that is not there is simply no token: the default file,
 * which a sign-in for a year makes later, perhaps through another bridge.
 */
export function useClaudeTokenFile(path: string | null, report?: (outcome: ClaudeTokenOutcome) => void, mayBeMissing = false): ClaudeTokenOutcome | null {
  configuredFile = path;
  configuredMayBeMissing = mayBeMissing;
  lastReported = null;
  reporter = report ?? null;
  return path ? applyClaudeToken({ [CLAUDE_TOKEN_KEY]: process.env[CLAUDE_TOKEN_KEY] }) : null;
}

/**
 * Give one Claude run's environment the active token, read from the file now.
 * Leaves `env` alone when it already carries a token (the bridge's own
 * environment wins) or no file is configured. With no usable token the key is
 * left unset, so Claude falls back to its own sign-in.
 */
export function applyClaudeToken(env: NodeJS.ProcessEnv): ClaudeTokenOutcome | null {
  if (!configuredFile) return null;
  if (configuredMayBeMissing && !existsSync(configuredFile)) {
    lastReported = null;
    return null;
  }
  const outcome = loadClaudeToken(configuredFile, env);
  const key = outcome.status === 'loaded' ? `loaded:${outcome.name}` : outcome.status === 'already_set' ? null : `${outcome.status}:${'name' in outcome ? outcome.name ?? '' : ''}`;
  if (key !== null && key !== lastReported) {
    lastReported = key;
    reporter?.(outcome);
  }
  return outcome;
}

/** The token file runs read now, or null when none is configured. */
export function configuredClaudeTokenFile(): string | null {
  return configuredFile;
}

/** Where a key the bridge saves itself goes when no `--claude-env` names a file. */
export function defaultClaudeTokenFile(): string {
  return join(process.env['AI_BRIDGE_DATA_DIR'] ?? join(homedir(), '.ai-bridge'), 'claude-token.env');
}

/** The token the next Claude run would get, or null: the environment's, else
 *  the file's active one. For asking about that account (usage), never logged. */
export function currentClaudeToken(): string | null {
  const fromEnv = process.env[CLAUDE_TOKEN_KEY];
  if (fromEnv) return fromEnv;
  const probe: NodeJS.ProcessEnv = {};
  applyClaudeToken(probe);
  return probe[CLAUDE_TOKEN_KEY] || null;
}

/* ------------------------- sign-ins Claude refused ------------------------- */

/** How long a refusal that is only in memory counts: its sign-in may have been renewed without us. */
export const REFUSAL_MEMORY_MS = 15 * 60 * 1000;

/** The sign-in one Claude run was started with, so its outcome is never held against a later one. */
export interface ClaudeRunSignIn {
  /** Fingerprint of the long-lived token; null for Claude's own sign-in. */
  key: string | null;
  change: number;
}

/** Counts the sign-ins and sign-outs made by this bridge. */
let signInChanges = 0;
let refusedInMemory: { key: string | null; until: number; credentials: string } | null = null;

/** What changes when somebody replaces a file: never its contents. Empty when it is not there. */
function stampOf(path: string): string {
  try {
    const { mtimeMs, size, ino } = statSync(path);
    return `${mtimeMs}:${size}:${ino}`;
  } catch {
    return '';
  }
}

/** Where Claude keeps its own sign-in, except on macOS (the Keychain). */
function claudeCredentialsStamp(): string {
  return stampOf(join(process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude'), '.credentials.json'));
}

/** Differs once anybody on this machine, in a terminal or through another bridge, signed Claude in or out. */
export function claudeSignInStamp(): string {
  const file = configuredFile;

  return [claudeCredentialsStamp(), ...(file === null ? [] : [stampOf(file), stampOf(claudeTokenRecordPath(file))])].join('|');
}

/** Claude says nobody is signed in, so a refusal of its own sign-in is about one that is gone. */
export function forgetOwnSignInRefusal(): void {
  if (refusedInMemory?.key === null) refusedInMemory = null;
}

export function claudeRunSignIn(env: NodeJS.ProcessEnv): ClaudeRunSignIn {
  const token = env[CLAUDE_TOKEN_KEY];

  return { key: token ? tokenFingerprint(token) : null, change: signInChanges };
}

/** Somebody signed in or out: what was refused before says nothing about what is there now. */
export function claudeSignInChanged(): void {
  signInChanges++;
  refusedInMemory = null;
}

/**
 * Claude refused the sign-in of `run`. A key from the token file is remembered beside that file,
 * by its fingerprint, until it is replaced or works again. Claude's own sign-in, and a key in the
 * bridge's environment, are remembered in memory for a while; the first only as long as Claude's
 * credentials file stays as it is. Throws when the file cannot be
 * written; the refusal then counts in memory.
 */
export function noteClaudeSignInRefused(run: ClaudeRunSignIn, now: Date = new Date()): void {
  if (run.change !== signInChanges) return;
  const file = process.env[CLAUDE_TOKEN_KEY] ? null : configuredFile;
  if (run.key === null || file === null) {
    refusedInMemory = { key: run.key, until: now.getTime() + REFUSAL_MEMORY_MS, credentials: claudeCredentialsStamp() };
    return;
  }
  try {
    writeRecords(file, [currentText(file)], { [run.key]: { ...readRecords(file)[run.key], refused_at: iso(now) } });
  } catch (err) {
    refusedInMemory = { key: run.key, until: now.getTime() + REFUSAL_MEMORY_MS, credentials: claudeCredentialsStamp() };
    throw err;
  }
}

/** Claude answered on the sign-in of `run`, so an earlier refusal of it no longer counts. */
export function noteClaudeSignInWorks(run: ClaudeRunSignIn): void {
  if (run.change !== signInChanges) return;
  if (refusedInMemory?.key === run.key) refusedInMemory = null;
  const file = process.env[CLAUDE_TOKEN_KEY] ? null : configuredFile;
  if (run.key === null || file === null) return;
  const { refused_at, ...record } = readRecords(file)[run.key] ?? {};
  if (refused_at !== undefined) writeRecords(file, [currentText(file)], { [run.key]: record });
}

/** Whether Claude refused the sign-in the next run would use. */
export function claudeSignInIsRefused(now: Date = new Date()): boolean {
  const token = currentClaudeToken();
  const key = token === null ? null : tokenFingerprint(token);
  if (refusedInMemory !== null && refusedInMemory.key === key && now.getTime() < refusedInMemory.until
    && (key !== null || refusedInMemory.credentials === claudeCredentialsStamp())) return true;

  return key !== null && configuredFile !== null && !process.env[CLAUDE_TOKEN_KEY] && readRecords(configuredFile)[key]?.refused_at !== undefined;
}

/* ------------------------- the claude-token command ------------------------- */

export interface ClaudeTokenListing {
  path: string;
  active: string | null;
  /** The name runs actually use, or null when they use Claude's own sign-in. */
  inUse: string | null;
  slots: { name: string; filled: boolean; active: boolean }[];
}

/** What the file holds, by name and filled-or-empty only. Never a value. */
export function listClaudeTokens(path: string): ClaudeTokenListing {
  const read = readPrivate(path);
  if ('status' in read) throw new Error(read.status === 'too_open' ? `${path} can be read by others (mode ${read.mode}). Run: chmod 600 ${path}` : `cannot read ${path}: ${read.reason}`);
  const file = parseClaudeTokenFile(read.text);
  const chosen = selectClaudeToken(file);
  const activeName = file.active || DEFAULT_TOKEN_NAME;
  return {
    path,
    active: file.active,
    inUse: chosen.token ? chosen.name : null,
    slots: [...file.tokens].map(([name, value]) => ({ name, filled: value !== '', active: name === activeName })),
  };
}

/**
 * Make `name` the active token: rewrite only the CLAUDE_TOKEN_ACTIVE line (or
 * add one), atomically, keeping the file 0600. Refuses a name with no line in
 * the file, listing the ones there are. An empty slot may be chosen: runs then
 * use Claude's own sign-in until it is filled, which the caller says.
 */
export function useClaudeToken(path: string, rawName: string): { name: string; filled: boolean } {
  const name = rawName.trim().toLowerCase();
  const read = readPrivate(path);
  if ('status' in read) throw new Error(read.status === 'too_open' ? `${path} can be read by others (mode ${read.mode}). Run: chmod 600 ${path}` : `cannot read ${path}: ${read.reason}`);
  const file = parseClaudeTokenFile(read.text);
  if (!file.tokens.has(name)) {
    const names = [...file.tokens.keys()];
    throw new Error(names.length
      ? `${path} has no token named "${rawName}". Names there: ${names.join(', ')}`
      : `${path} has no token lines yet. Add one, e.g. ${CLAUDE_TOKEN_KEY}_${rawName.toUpperCase()}=<token from \`claude setup-token\`>`);
  }
  const lines = read.text.split('\n');
  let replaced = false;
  const out = lines.map((raw) => {
    const pair = pairOf(raw);
    if (replaced || !pair || pair[0] !== CLAUDE_TOKEN_ACTIVE_KEY) return raw;
    replaced = true;
    return `${CLAUDE_TOKEN_ACTIVE_KEY}=${name}`;
  });
  if (!replaced) {
    if (out.length && out.at(-1) === '') out.splice(out.length - 1, 0, `${CLAUDE_TOKEN_ACTIVE_KEY}=${name}`);
    else out.push(`${CLAUDE_TOKEN_ACTIVE_KEY}=${name}`);
  }
  writePrivateFile(path, out.join('\n'));
  return { name, filled: (file.tokens.get(name) ?? '') !== '' };
}

/**
 * Replace `path` with `text` atomically, keeping it private. Written beside the
 * file and renamed over it: a reader meanwhile sees the old file or the new one,
 * never half of one. Through a symlink to the real file, so the link stays a
 * link; created exclusively and 0600 so the contents are never readable by
 * others, not even for a moment; given the original's owner (when there is an
 * original), so `sudo` cannot leave a service a file it cannot read.
 */
export function writePrivateFile(path: string, text: string): void {
  let real = path;
  let owner: { uid: number; gid: number } | null = null;
  try {
    real = realpathSync(path);
    owner = statSync(real);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    // Not there yet is fine; a symlink pointing nowhere is refused, not
    // replaced by a file of its own.
    let isLink = false;
    try { isLink = lstatSync(path).isSymbolicLink(); } catch { /* nothing at all */ }
    if (isLink) throw new Error(`${path} is a symlink to a file that does not exist`);
  }
  const tmp = join(dirname(real), `.${basename(real)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    if (owner && process.platform !== 'win32' && process.getuid?.() !== owner.uid) chownSync(tmp, owner.uid, owner.gid);
    renameSync(tmp, real);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/* ------------------------- keys the bridge saves itself ------------------------- */

export interface ClaudeTokenRecord {
  /** ISO 8601 UTC. */
  saved_at: string;
  /** ISO 8601 UTC: saved plus 365 days, the bridge's own count. */
  expires_at: string;
}

/** What the record file holds of one key; `refused_at` (ISO 8601 UTC) once Claude refused it. */
type StoredRecord = Partial<ClaudeTokenRecord> & { refused_at?: string };

/** The records beside a token file, each under the fingerprint of the key it is about. Never a key. */
export function claudeTokenRecordPath(path: string): string {
  return `${path}.meta.json`;
}

/** A stable name for a token that reveals nothing of it. */
export function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

/**
 * The file's text with the slot runs use set to `value`, keeping every other
 * line. Every line of that slot counts, however it is spelled: a second one
 * left filled would become the active key.
 */
function withActiveSlot(text: string, value: string): string {
  const name = parseClaudeTokenFile(text).active || DEFAULT_TOKEN_NAME;
  if (!NAME.test(name)) {
    if (value === '') return text;
    throw new Error(`${CLAUDE_TOKEN_ACTIVE_KEY} in the token file is not a valid name`);
  }
  let placed = false;
  const lines = text.split('\n').map((raw) => {
    const pair = pairOf(raw);
    if (!pair || slotOf(pair[0]) !== name) return raw;
    const line = `${/^\s*export\s/.test(raw) ? 'export ' : ''}${pair[0]}=${placed ? '' : value}`;
    placed = true;
    return line;
  });
  if (!placed && value !== '') {
    const line = `${name === DEFAULT_TOKEN_NAME ? CLAUDE_TOKEN_KEY : `${CLAUDE_TOKEN_KEY}_${name.toUpperCase()}`}=${value}`;
    if (lines.at(-1) === '') lines.splice(lines.length - 1, 0, line);
    else lines.push(line, '');
  }

  return lines.join('\n');
}

function currentText(path: string): string {
  const read = readPrivate(path);
  if ('text' in read) return read.text;
  if (read.status === 'too_open') throw new Error(`${path} can be read by others (mode ${read.mode})`);
  if (!/ENOENT/.test(read.reason)) throw new Error(`cannot read ${path}: ${read.reason}`);
  return '';
}

function readRecords(path: string): Record<string, StoredRecord> {
  try {
    const parsed = JSON.parse(readFileSync(claudeTokenRecordPath(path), 'utf8')) as Record<string, StoredRecord | null>;
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, StoredRecord] => typeof e[1] === 'object' && e[1] !== null));
  } catch {
    return {};
  }
}

/** Keep only the records of keys that are in one of `texts`, with `added` among them. */
function writeRecords(path: string, texts: string[], added: Record<string, StoredRecord> = {}): void {
  const present = new Set(texts.flatMap((text) => [...parseClaudeTokenFile(text).tokens.values()]).filter((t) => t !== '').map(tokenFingerprint));
  const kept = Object.entries({ ...readRecords(path), ...added }).filter(([key, record]) => present.has(key) && Object.keys(record).length > 0);
  if (kept.length === 0) rmSync(claudeTokenRecordPath(path), { force: true });
  else writePrivateFile(claudeTokenRecordPath(path), `${JSON.stringify(Object.fromEntries(kept))}\n`);
}

/**
 * Put `token` in the slot runs use and a record of when it ends beside the
 * file. Creates the file (and its folder, 0700) when there is none. The record
 * goes first: a key that then cannot be written leaves the old one as it was.
 * The key is never returned, logged or put in an error.
 */
export function saveClaudeToken(path: string, token: string, now: Date = new Date()): ClaudeTokenRecord {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const before = currentText(path);
  const after = withActiveSlot(before, token);
  const record: ClaudeTokenRecord = {
    saved_at: iso(now),
    expires_at: iso(new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000)),
  };
  writeRecords(path, [before, after], { [tokenFingerprint(token)]: record });
  writePrivateFile(path, after);
  return record;
}

/** Empty the slot runs use and remove its record. A file that is not there is fine. */
export function clearClaudeToken(path: string): void {
  if (!existsSync(path)) return;
  const after = withActiveSlot(currentText(path), '');
  writePrivateFile(path, after);
  writeRecords(path, [after]);
}

/** The record of the active key, or null when the bridge did not save that key itself. */
export function readClaudeTokenRecord(path: string): ClaudeTokenRecord | null {
  const read = readPrivate(path);
  const token = 'text' in read ? parseClaudeEnv(read.text) : null;

  if (token === null) return null;
  const { saved_at, expires_at } = readRecords(path)[tokenFingerprint(token)] ?? {};

  return typeof saved_at === 'string' && typeof expires_at === 'string' ? { saved_at, expires_at } : null;
}

/**
 * Throws, with the reason, when a key could not be saved in `path` now. Tried for real, with a
 * file beside it, since that is how the file is replaced. The message never holds a key.
 */
export function checkClaudeTokenFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withActiveSlot(currentText(path), 'x');
  const real = existsSync(path) ? realpathSync(path) : path;
  const probe = join(dirname(real), `.${basename(real)}.${randomBytes(6).toString('hex')}.check`);
  try {
    writePrivateFile(probe, 'x'.repeat(4096));
  } finally {
    rmSync(probe, { force: true });
  }
}

/**
 * Run `change` on the token file and give back how to undo it: the file and its records as they
 * were, unless somebody else changed the file since. A change that fails half way is undone at once.
 */
export function undoableClaudeTokenChange(path: string, change: () => void): () => void {
  const existed = existsSync(path);
  const before = currentText(path);
  const records = readRecords(path);
  const restore = (): void => {
    if (!existed) rmSync(path, { force: true });
    else if (currentText(path) !== before) writePrivateFile(path, before);
    writeRecords(path, [before], records);
  };
  try {
    change();
  } catch (err) {
    try { restore(); } catch { /* the first failure is the one to report */ }
    throw err;
  }
  const after = currentText(path);

  return () => {
    if (currentText(path) === after) restore();
  };
}

function iso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
