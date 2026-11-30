/**
 * Silence on a waiting turn leads to a check-in with the assistant, not a kill.
 *
 * A background command that printed nothing (its output sent to `> file`, or a
 * tool without progress output) looked exactly like a wedged CLI, and the
 * bridge stopped the whole turn after 15 minutes without a word to the
 * assistant or the person. Now the bridge asks the assistant to look, and
 * stops the turn only when the assistant itself does not answer.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { startTurnTimeouts, type SilenceCheckIn } from '../../src/providers/timeout.js';
import {
  checkInGapSeconds, checkInMessage, parseSilenceAction,
} from '../../src/providers/silence-check-in.js';

afterEach(() => {
  vi.useRealTimers();
});

/** A check-in seam that records what it delivered. */
function seam(opts: { eligible?: () => boolean; deliver?: boolean; silenceSeconds?: number } = {}) {
  const delivered: Array<{ sent: number; at: number }> = [];
  const checkIn: SilenceCheckIn = {
    eligible: opts.eligible ?? (() => true),
    deliver: (sent) => {
      delivered.push({ sent, at: Date.now() });

      return opts.deliver ?? true;
    },
    gapSeconds: (sent) => checkInGapSeconds(opts.silenceSeconds ?? 10, sent),
  };

  return { checkIn, delivered };
}

describe('the check-in message', () => {
  it('says who speaks, that it is not a stop request, and asks for evidence before a decision', () => {
    expect(checkInMessage({ description: 'npm test > test.log', silentSeconds: 900 })).toBe(
      "Check-in from the bridge, not from the person: background task 'npm test > test.log' has written no "
      + 'output for 15 minutes and is still running. This is not a request to stop it. First check its '
      + 'progress: its output file, whether its process or container still uses CPU or writes files, its logs. '
      + 'Then decide on that evidence: keep waiting, or change something. Stop it only if the evidence shows it '
      + 'is stuck or doing the wrong thing. Tell the person in one line what you found and what you decided.',
    );
  });

  it('names other running work, flattens and bounds the label, and never says 0 minutes', () => {
    const text = checkInMessage({ description: 'docker build\n  .', silentSeconds: 20, othersRunning: 2 });
    expect(text).toContain("background task 'docker build .' has written no output for 1 minute");
    expect(text).toContain('(2 other tasks are also still running)');

    const long = checkInMessage({ description: 'x'.repeat(500), silentSeconds: 3600 });
    expect(long).toContain(`'${'x'.repeat(157)}...'`);
    expect(long).toContain('for 60 minutes');

    expect(checkInMessage({ silentSeconds: 900 })).toContain(': a background task has written no output');
  });
});

describe('the operator setting', () => {
  it('defaults to check-in and accepts stop', () => {
    expect(parseSilenceAction(undefined)).toBe('check_in');
    expect(parseSilenceAction('')).toBe('check_in');
    expect(parseSilenceAction('check-in')).toBe('check_in');
    expect(parseSilenceAction('CHECK_IN')).toBe('check_in');
    expect(parseSilenceAction('stop')).toBe('stop');
  });

  it('refuses a typo instead of guessing', () => {
    expect(() => parseSilenceAction('stpo')).toThrow(/--silence-action must be/);
  });
});

describe('the gap between check-ins', () => {
  it('is 15, 30, 60, then 60 minutes at the default bound', () => {
    expect([0, 1, 2, 3, 4].map((n) => checkInGapSeconds(900, n))).toEqual([900, 1800, 3600, 3600, 3600]);
  });

  it('doubles from a short bound up to an hour, and never shrinks below a long one', () => {
    expect([0, 1, 2].map((n) => checkInGapSeconds(10, n))).toEqual([10, 20, 40]);
    expect(checkInGapSeconds(10, 20)).toBe(3600);
    expect(checkInGapSeconds(7200, 3)).toBe(7200);
  });
});

describe('a silent stretch with check-in on', () => {
  it('checks in instead of stopping, and the turn goes on', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const { checkIn, delivered } = seam();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, checkIn });

    vi.advanceTimersByTime(10_001);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].sent).toBe(0);
    expect(onFire).not.toHaveBeenCalled();
    expect(timeouts.reason()).toBeNull();
    expect(timeouts.checkIns()).toBe(1);
  });

  it('backs off: the next check-in only after a growing gap of continued silence', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const { checkIn, delivered } = seam();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, checkIn });
    const t0 = Date.now();

    vi.advanceTimersByTime(10_001); // check-in 1 at 10 s
    vi.advanceTimersByTime(2_000);
    timeouts.notice(); // the assistant answers, then goes idle again

    vi.advanceTimersByTime(17_000); // 29 s: only 19 s since check-in 1, gap is 20
    expect(delivered).toHaveLength(1);
    vi.advanceTimersByTime(2_000); // 31 s
    expect(delivered).toHaveLength(2);
    expect(delivered[1].sent).toBe(1);
    expect(delivered[1].at - delivered[0].at).toBeGreaterThanOrEqual(20_000);

    timeouts.notice();
    vi.advanceTimersByTime(38_000);
    expect(delivered).toHaveLength(2);
    vi.advanceTimersByTime(2_000);
    expect(delivered).toHaveLength(3); // 40 s after check-in 2
    expect(delivered[2].at - t0).toBeGreaterThanOrEqual(70_000);
    expect(onFire).not.toHaveBeenCalled();
  });

  it('resets the backoff when the work makes progress again', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const { checkIn, delivered } = seam();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, checkIn });

    vi.advanceTimersByTime(10_001);
    timeouts.notice();
    expect(timeouts.checkIns()).toBe(1);

    // The command's output grows: progress, not just the assistant talking.
    vi.advanceTimersByTime(3_000);
    timeouts.notice('progress');
    expect(timeouts.checkIns()).toBe(0);

    vi.advanceTimersByTime(10_001); // one plain bound later, not the doubled gap
    expect(delivered).toHaveLength(2);
    expect(delivered[1].sent).toBe(0);
  });

  it('does not count the assistant\'s own frames as progress of the work', () => {
    vi.useFakeTimers();
    const { checkIn, delivered } = seam();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire: vi.fn(), checkIn });

    vi.advanceTimersByTime(10_001);
    // Investigating: a frame every few seconds for a while.
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(3_000);
      timeouts.notice();
    }
    expect(timeouts.checkIns()).toBe(1);
    vi.advanceTimersByTime(10_001); // 32 s: 22 s since check-in 1, past the 20 s gap
    expect(delivered.map((d) => d.sent)).toEqual([0, 1]);
  });

  it('falls back to the old stop when the assistant itself does not answer within one bound', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const { checkIn, delivered } = seam();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, checkIn });

    vi.advanceTimersByTime(10_001);
    expect(delivered).toHaveLength(1);
    vi.advanceTimersByTime(9_000);
    expect(onFire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_500);

    expect(onFire).toHaveBeenCalledWith('silence_timeout_exceeded', 10);
    expect(timeouts.checkInUnanswered()).toBe(true);
  });

  it('keeps the reply deadline while only the work moves: the assistant must still answer', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const { checkIn } = seam();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, checkIn });

    vi.advanceTimersByTime(10_001);
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(3_000);
      timeouts.notice('progress');
    }

    expect(onFire).toHaveBeenCalledWith('silence_timeout_exceeded', 10);
    expect(timeouts.checkInUnanswered()).toBe(true);
  });

  it('stops as before when a check-in cannot reach the assistant (not idle, nothing running, or input closed)', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const { checkIn, delivered } = seam({ eligible: () => false });
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, checkIn });

    vi.advanceTimersByTime(10_001);

    expect(delivered).toEqual([]);
    expect(onFire).toHaveBeenCalledWith('silence_timeout_exceeded', 10);
    expect(timeouts.checkInUnanswered()).toBe(false);
  });

  it('stops as before when writing the check-in fails', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const { checkIn } = seam({ deliver: false });
    startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, checkIn });

    vi.advanceTimersByTime(10_001);

    expect(onFire).toHaveBeenCalledWith('silence_timeout_exceeded', 10);
  });

  it('stops at the next run-out when the work stops being check-in-able after a check-in', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    let idle = true;
    const { checkIn } = seam({ eligible: () => idle });
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, checkIn });

    vi.advanceTimersByTime(10_001);
    timeouts.notice(); // answered, and now busy in a step that hangs
    idle = false;
    vi.advanceTimersByTime(10_001);

    expect(onFire).toHaveBeenCalledWith('silence_timeout_exceeded', 10);
    expect(timeouts.checkInUnanswered()).toBe(false);
  });

  it('still lets the leftovers rule end the turn gently first, and stops a CLI that then does not exit', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const onSilence = vi.fn(() => true);
    const { checkIn, delivered } = seam();
    startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, onSilence, checkIn });

    vi.advanceTimersByTime(10_001);
    expect(onSilence).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]);
    expect(onFire).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10_001);
    expect(onSilence).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]);
    expect(onFire).toHaveBeenCalledWith('silence_timeout_exceeded', 10);
  });

  it('asks the leftovers rule again at a later run-out, once the main assistant\'s own work is gone', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    let onlyLeftovers = false;
    const onSilence = vi.fn(() => onlyLeftovers);
    const { checkIn, delivered } = seam();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire, onSilence, checkIn });

    vi.advanceTimersByTime(10_001);
    expect(delivered).toHaveLength(1);
    timeouts.notice();
    onlyLeftovers = true;
    vi.advanceTimersByTime(10_001);

    expect(onSilence).toHaveBeenCalledTimes(2);
    expect(delivered).toHaveLength(1);
    expect(onFire).not.toHaveBeenCalled();
  });

  it('keeps the wall-clock ceiling: check-ins never extend the request beyond it', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const { checkIn } = seam();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 60, onFire, checkIn });

    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(5_000);
      timeouts.notice();
    }

    expect(onFire).toHaveBeenCalledWith('request_timeout_exceeded', 60);
  });

  it('changes nothing without a check-in seam (stop mode)', () => {
    vi.useFakeTimers();
    const onFire = vi.fn();
    const timeouts = startTurnTimeouts({ silenceSeconds: 10, requestSeconds: 0, onFire });

    vi.advanceTimersByTime(10_001);

    expect(onFire).toHaveBeenCalledWith('silence_timeout_exceeded', 10);
    expect(timeouts.checkIns()).toBe(0);
  });
});
