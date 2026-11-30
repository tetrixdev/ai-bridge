/**
 * Per-request timeout helper for provider adapters.
 *
 * The server sends `request_timeout` (seconds) in the welcome config; each
 * adapter arms a timer for the duration of its CLI subprocess and kills the
 * process if the timer fires. Before this helper existed (ai-bridge#2) the
 * value was stored but never enforced, so a stuck CLI would run forever.
 */

/** Handle returned by startRequestTimeout. */
export interface RequestTimeoutHandle {
  /** Cancel the timer if it has not yet fired. Idempotent. */
  cancel(): void;
}

/**
 * Arm a timer that fires `onTimeout` after `seconds` real-world seconds. A
 * non-positive `seconds` value disables the timer entirely (returns a no-op
 * handle), so adapters do not need to special-case "no timeout".
 *
 * The seconds value is clamped at the source (clampRequestTimeout) so this
 * function trusts what it gets.
 */
export function startRequestTimeout(
  seconds: number,
  onTimeout: () => void,
): RequestTimeoutHandle {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return { cancel: () => undefined };
  }
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timer = null;
    onTimeout();
  }, seconds * 1000);
  // Unref so a fired-and-forgotten timer can never keep the Node process
  // alive past the rest of the bridge shutting down.
  timer.unref?.();
  return {
    cancel: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/** Alias kept for readability at call sites. */
export function clearRequestTimeout(handle: RequestTimeoutHandle): void {
  handle.cancel();
}

/**
 * The reason a turn's clock killed the CLI, or null if neither fired.
 *
 * Reported as an error code rather than left to surface as "exited with code
 * 143" — which is true, describes the signal, and says nothing about the
 * decision. A consumer cannot render "stopped after 5 minutes" from a signal
 * number.
 */
export type TimeoutReason = 'silence_timeout_exceeded' | 'request_timeout_exceeded';

/**
 * What a call to notice() reports.
 *
 * - `cli`: the CLI wrote something (a frame, a `main_state`). Resets the
 *   silence clock, and answers an outstanding check-in.
 * - `progress`: the WORK made progress: a background command's output grew, a
 *   background task ended, or the person sent a message. Resets the silence
 *   clock and the check-in backoff, but does not answer a check-in (the
 *   assistant has not said anything yet).
 */
export type NoticeKind = 'cli' | 'progress';

/** Both clocks that bound a turn, and which of them fired. */
export interface TurnTimeouts {
  /** Called on every event the adapter emits; resets the silence clock. */
  notice(kind?: NoticeKind): void;
  /** Stop both clocks. Idempotent. */
  cancel(): void;
  /** Why the CLI was killed, or null if this was not a timeout. */
  reason(): TimeoutReason | null;
  /** The limit that fired, in seconds. */
  limit(): number | null;
  /** Check-ins sent since the work last made progress. */
  checkIns(): number;
  /** True when the turn was stopped because the assistant did not answer a check-in. */
  checkInUnanswered(): boolean;
}

/**
 * Checking in with the assistant instead of stopping the turn when it goes
 * silent. See silence-check-in.ts.
 */
export interface SilenceCheckIn {
  /**
   * Can a check-in reach the assistant right now (input-open turn, main
   * assistant idle, background work still running, nothing pending)? When
   * false the bound fires exactly as before.
   */
  eligible(): boolean;
  /**
   * Write the check-in. `sent` is how many were sent before this one since
   * the work last made progress. Returns false if it could not be written,
   * and the bound fires.
   */
  deliver(sent: number): boolean;
  /** The gap before check-in `sent + 1`, in seconds. */
  gapSeconds(sent: number): number;
}

/**
 * Bound a turn by SILENCE, and optionally by wall clock as well.
 *
 * The wall clock alone cannot tell a stuck CLI from a busy one: an assistant
 * reading a codebase, waiting on a build or running a test suite emits nothing
 * for minutes and is working the whole time, and a turn streaming tool results
 * continuously for five minutes is in the healthiest state a long turn has. It
 * was killed anyway, punctually, mid-work.
 *
 * Silence is the measure that separates stuck from busy, so it is the one that
 * kills by default. The wall clock stays available for a server that wants a
 * hard ceiling, and is disabled by a non-positive value.
 *
 * With `checkIn`, a run-out while the assistant waits on background work does
 * not kill: the adapter writes a check-in to the assistant, and the turn goes
 * on. The next check-in follows only after a growing gap of continued silence
 * (`gapSeconds`), reset by progress. If the CLI writes nothing at all within
 * one silence bound of a check-in, the assistant itself is hung, and the
 * bound fires as before.
 */
export function startTurnTimeouts(opts: {
  silenceSeconds: number;
  requestSeconds: number;
  onFire: (reason: TimeoutReason, limitSeconds: number) => void;
  /**
   * Asked first whenever the silence bound runs out. Returning true means the
   * adapter ended the turn gently itself; the bound does not fire, and the
   * silence clock starts over, so a turn that still does not end is stopped
   * at the next run-out (onSilence is not asked again once it said true).
   * Without `checkIn`, false fires the bound, so it is asked only once.
   */
  onSilence?: () => boolean;
  /** Check in instead of stopping; absent keeps the old behaviour. */
  checkIn?: SilenceCheckIn;
}): TurnTimeouts {
  let fired: TimeoutReason | null = null;
  let firedLimit: number | null = null;
  // Set by cancel(). notice() must respect it: adapters cancel on child close
  // and THEN finalize, and the finalizer's own `error`/`done` pass back through
  // the wrapper that calls notice() — which re-armed a fresh clock on a turn
  // already over, and later logged a false timeout and signalled a dead child.
  let cancelled = false;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;
  let softEnded = false;
  /** When the work last made progress (or the turn started). */
  let lastProgressAt = Date.now();
  /** When the last check-in was written, since the last progress. */
  let lastCheckInAt: number | null = null;
  let checkInsSent = 0;
  /** Armed when a check-in is written; cleared by the CLI's next frame. */
  let replyTimer: ReturnType<typeof setTimeout> | null = null;
  let unanswered = false;
  const bounded = Number.isFinite(opts.silenceSeconds) && opts.silenceSeconds > 0;

  const fire = (reason: TimeoutReason, limitSeconds: number) => {
    // First one wins. Both clocks can be close together, and killing twice
    // would report the second reason for the first decision.
    if (fired !== null) return;
    fired = reason;
    firedLimit = limitSeconds;
    if (replyTimer) clearTimeout(replyTimer);
    replyTimer = null;
    opts.onFire(reason, limitSeconds);
  };

  const armSilence = (ms = opts.silenceSeconds * 1000) => {
    if (!bounded) return;
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = setTimeout(onRunOut, Math.max(1, ms));
    silenceTimer.unref?.();
  };

  const onRunOut = (): void => {
    silenceTimer = null;
    if (fired !== null || cancelled) return;
    // A check-in is outstanding: its own reply clock decides.
    if (replyTimer !== null) return;
    if (!softEnded && opts.onSilence !== undefined && opts.onSilence()) {
      softEnded = true;
      armSilence();

      return;
    }
    // Ended gently and still not gone: stop it.
    if (softEnded || opts.checkIn === undefined || !opts.checkIn.eligible()) {
      fire('silence_timeout_exceeded', opts.silenceSeconds);

      return;
    }
    const now = Date.now();
    const since = Math.max(lastProgressAt, lastCheckInAt ?? 0);
    const dueMs = opts.checkIn.gapSeconds(checkInsSent) * 1000 - (now - since);
    // The assistant answered the last check-in and the work is still quiet,
    // but not for long enough yet: look again when the gap is up.
    if (dueMs > 1000) {
      armSilence(dueMs);

      return;
    }
    if (!opts.checkIn.deliver(checkInsSent)) {
      fire('silence_timeout_exceeded', opts.silenceSeconds);

      return;
    }
    checkInsSent++;
    lastCheckInAt = now;
    replyTimer = setTimeout(() => {
      replyTimer = null;
      if (fired !== null || cancelled) return;
      unanswered = true;
      fire('silence_timeout_exceeded', opts.silenceSeconds);
    }, opts.silenceSeconds * 1000);
    replyTimer.unref?.();
  };

  // Silence is armed FIRST so that when the two clocks coincide it is the one
  // that reports. That is not a coin toss: if silence fired, the turn produced
  // nothing for its whole duration, so "the CLI was wedged" is the accurate
  // diagnosis and "it ran too long" is merely also true.
  armSilence();

  const wall = startRequestTimeout(
    opts.requestSeconds,
    () => fire('request_timeout_exceeded', opts.requestSeconds),
  );

  return {
    notice: (kind = 'cli') => {
      if (fired !== null || cancelled) return;
      if (kind === 'progress') {
        lastProgressAt = Date.now();
        lastCheckInAt = null;
        checkInsSent = 0;
      } else if (replyTimer !== null) {
        // The CLI is alive and took the check-in in.
        clearTimeout(replyTimer);
        replyTimer = null;
      }
      armSilence();
    },
    cancel: () => {
      cancelled = true;
      if (silenceTimer) {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }
      if (replyTimer) {
        clearTimeout(replyTimer);
        replyTimer = null;
      }
      wall.cancel();
    },
    reason: () => fired,
    limit: () => firedLimit,
    checkIns: () => checkInsSent,
    checkInUnanswered: () => unanswered,
  };
}
