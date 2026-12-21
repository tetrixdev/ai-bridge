/**
 * The grace a turn gives the CLI to answer a finished background task counts
 * only while the main assistant is idle.
 *
 * Seen in production on 2026-12-18 (Claude Code 2.1.345): a helper ended while
 * the main assistant was idle, so the grace started; the CLI's answer to it ran
 * longer than the grace, and a second helper ended meanwhile. The grace fired
 * mid-answer and wrote off BOTH owed answers, so the idle frame that closed the
 * first answer also closed stdin. The CLI then answered the second helper with
 * its input already closed, claimed the next Studio phase and spawned a review
 * helper: every message the person typed for the next minutes was refused as
 * `turn_ending`, until they stopped the turn.
 */

import { describe, it, expect, vi } from 'vitest';
import { runInputTurn, of, type Step } from './support/input-turn.js';
import type { AdapterStreamEvent } from '../../src/providers/base.js';
import type { TurnInputPort } from '../../src/providers/turn-input.js';

vi.mock('../../src/providers/claude-capabilities.js', () => ({
  supportsPartialMessages: () => Promise.resolve(true),
  resetPartialMessageSupportCache: () => {},
  noteCliRejectedPartialFlag: () => false,
}));

const line = (value: unknown): Step => ({ line: JSON.stringify(value) });
const init = line({ type: 'system', subtype: 'init', session_id: 's1', model: 'claude-sonnet-5' });
const echo = (content: string): Step => line({
  type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: 's1', isReplay: true,
});
const text = (value: string): Step => line({
  type: 'assistant', parent_tool_use_id: null,
  message: { id: `msg_${value}`, role: 'assistant', content: [{ type: 'text', text: value }], stop_reason: 'end_turn' },
});
const toolCall = (id: string): Step => line({
  type: 'assistant', parent_tool_use_id: null,
  message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: {} }], stop_reason: 'tool_use' },
});
const result = (extra: Record<string, unknown> = {}): Step => line({
  type: 'result', subtype: 'success', is_error: false, session_id: 's1', num_turns: 1,
  usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 },
  ...extra,
});
const stamped = result({ origin: { kind: 'task-notification' } });
const helperStarted = (id: string): Step => line({
  type: 'system', subtype: 'task_started', task_id: id, tool_use_id: `toolu_${id}`, description: id,
  subagent_type: 'general-purpose', is_backgrounded: true, spawn_depth: 1, task_type: 'local_agent',
});
const ended = (id: string): Step[] => [
  line({ type: 'system', subtype: 'task_updated', task_id: id, patch: { status: 'completed', end_time: 1 } }),
  line({ type: 'system', subtype: 'task_notification', task_id: id, tool_use_id: `toolu_${id}`, status: 'completed', summary: id }),
];

const GRACE_MS = 300;

/** The answer to a1 outlasts the grace, and a2 starts and ends during it. */
const script = (): Step[] => [
  echo('go'), init,
  helperStarted('a1'), text('Helper launched.'), result(),
  // a1 ends with the main assistant idle and nothing else running: the grace starts.
  ...ended('a1'),
  // The CLI answers a1: working, and for longer than the grace.
  init, toolCall('t1'),
  { sleep: GRACE_MS * 2 },
  // Meanwhile a second helper runs and ends (on 2026-12-18: a1 itself, resumed by SendMessage).
  helperStarted('a2'), { sleep: 20 }, ...ended('a2'),
  { sleep: 20 },
  text('a1 reported back.'), stamped,
  // Its answer to a2 comes right after, as it did on 2026-12-18 (2 ms after the close).
  { sleep: 20 },
  init, text('a2 reported back.'),
  { waitInput: 2 },
  echo('a message typed meanwhile'),
  text('Read your message.'), stamped,
  { waitEof: true },
];

describe('the notification grace while the main assistant works', () => {
  it('keeps the input open for an answer still owed after a long notification turn', async () => {
    let offered: { status: string; reason?: string } | null = null;
    let working = 0;
    const turn = await runInputTurn({
      message: 'go',
      steps: script(),
      notificationTurnGraceMs: GRACE_MS,
      onEvent: (event: AdapterStreamEvent, port: TurnInputPort) => {
        if (event.event !== 'main_state' || (event.data as { state: string }).state !== 'working') return;
        // The third time it starts working is the CLI's answer to a2: the person types now.
        if (++working === 3) offered = port.offer('m1', 'a message typed meanwhile');
      },
    });

    expect(offered).toEqual({ status: 'accepted' });
    expect(turn.record.frames.map((f) => JSON.parse(f).message.content)).toContain('a message typed meanwhile');
    expect(of(turn.events, 'input_closed').map((e) => e.data)).toEqual([{ reason: 'idle' }]);
    expect(turn.record.eofAt).toBe(turn.record.written);
    expect(of(turn.events, 'error')).toEqual([]);
  }, 20_000);

  it('still closes when the owed answer was folded into a turn already running', async () => {
    const started = Date.now();
    const turn = await runInputTurn({
      message: 'go',
      steps: [
        echo('go'), init,
        helperStarted('a1'), text('Helper launched.'), result(),
        ...ended('a1'),
        // Working again stops the grace; this turn's result is unstamped, so nothing settles a1.
        init, toolCall('t1'), { sleep: GRACE_MS * 2 }, text('Read it along the way.'), result(),
        { waitEof: true },
      ],
      notificationTurnGraceMs: GRACE_MS,
    });

    expect(turn.record.eofAt).toBe(turn.record.written);
    expect(of(turn.events, 'input_closed').map((e) => e.data)).toEqual([{ reason: 'idle' }]);
    expect(Date.now() - started).toBeLessThan(6000);
  }, 20_000);
});
