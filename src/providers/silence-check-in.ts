/**
 * What the bridge does when a turn goes silent while the main assistant waits
 * on background work: check in with the assistant instead of killing the CLI.
 *
 * The silence bound used to be the end of the turn. A background command that
 * printed nothing (its output sent to `> file`, or a tool with no progress
 * output) looked exactly like a wedged CLI, and after 15 minutes the bridge
 * signalled the process: every background task died, the assistant was never
 * told, and the person saw a turn that simply stopped. Nothing about that
 * decision used evidence the assistant could have gathered in a minute.
 *
 * So, on an input-open turn whose main assistant is idle with background work
 * still running, a silent stretch is answered with a message: written to the
 * CLI's stdin exactly like a person's mid-turn `turn_input`, so the assistant
 * reads it after the step it is in, checks the work, and decides. Nothing is
 * killed or signalled. Only when the assistant itself does not respond within
 * the silence bound (the CLI, not the command, is hung) does the turn stop as
 * before.
 *
 * `stop` keeps the old behaviour for an operator who wants it
 * (`--silence-action stop` / `AI_BRIDGE_SILENCE_ACTION=stop`).
 */

/** What a silent stretch on an idle, waiting turn leads to. */
export type SilenceAction = 'check_in' | 'stop';

export const DEFAULT_SILENCE_ACTION: SilenceAction = 'check_in';

/** The longest gap between two check-ins, unless the bound itself is longer. */
const MAX_CHECK_IN_GAP_SECONDS = 3600;

/**
 * Read an operator's choice. Accepts `check-in`, `check_in`, `checkin` and
 * `stop` in any case; empty or absent is the default.
 *
 * @throws Error on anything else: a typo must not silently pick a behaviour.
 */
export function parseSilenceAction(raw: string | undefined | null): SilenceAction {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return DEFAULT_SILENCE_ACTION;
  if (value === 'stop' || value === 'kill') return 'stop';
  if (value === 'check-in' || value === 'check_in' || value === 'checkin') return 'check_in';
  throw new Error(`--silence-action must be "check-in" or "stop", not "${raw}"`);
}

/**
 * How long the work must have been silent before check-in number `sent + 1`,
 * counted from the previous check-in (or from the work's last sign of life
 * for the first). Doubles from the bound, capped at an hour: 15, 30, 60, 60…
 * minutes at the default 900 s bound.
 */
export function checkInGapSeconds(silenceSeconds: number, sent: number): number {
  const cap = Math.max(silenceSeconds, MAX_CHECK_IN_GAP_SECONDS);

  return Math.min(silenceSeconds * 2 ** Math.max(0, sent), cap);
}

/** Whole minutes, never "0 minutes" for a stretch that was actually silent. */
function minutesOf(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));

  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

/** Keep the task's label to one readable line. */
function labelOf(description: string | undefined): string {
  const flat = (description ?? '').replace(/\s+/g, ' ').trim();
  if (flat === '') return 'a background task';
  const bounded = flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;

  return `background task '${bounded}'`;
}

/**
 * The message the assistant receives. Neutral and factual: says who is
 * speaking (the bridge, not the person), that this is not a request to stop,
 * and asks for evidence before a decision.
 */
export function checkInMessage(opts: {
  /** The silent task's description or command, as the CLI reported it. */
  description?: string | undefined;
  /** How long it has written nothing. */
  silentSeconds: number;
  /** How many other tasks are also still running. */
  othersRunning?: number;
}): string {
  const others = (opts.othersRunning ?? 0) > 0
    ? ` (${opts.othersRunning} other task${opts.othersRunning === 1 ? ' is' : 's are'} also still running)`
    : '';

  return `Check-in from the bridge, not from the person: ${labelOf(opts.description)} has written no output `
    + `for ${minutesOf(opts.silentSeconds)} and is still running${others}. This is not a request to stop it. `
    + 'First check its progress: its output file, whether its process or container still uses CPU or writes '
    + 'files, its logs. Then decide on that evidence: keep waiting, or change something. Stop it only if the '
    + 'evidence shows it is stuck or doing the wrong thing. Tell the person in one line what you found and what '
    + 'you decided.';
}
