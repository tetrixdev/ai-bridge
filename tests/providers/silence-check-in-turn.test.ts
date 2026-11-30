/**
 * The check-in end to end: a stand-in CLI that waits on a silent background
 * command, and the adapter that writes the check-in to its stdin instead of
 * stopping the turn. See silence-check-in.ts.
 */

import { describe, it, expect, vi } from 'vitest';
import { runInputTurn, of, type Step } from './support/input-turn.js';
import { checkInMessage } from '../../src/providers/silence-check-in.js';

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
const text = (value: string, stop: string | null = 'end_turn'): Step => line({
  type: 'assistant', parent_tool_use_id: null,
  message: { id: `msg_${value}`, role: 'assistant', content: [{ type: 'text', text: value }], stop_reason: stop },
});
const result = (extra: Record<string, unknown> = {}): Step => line({
  type: 'result', subtype: 'success', is_error: false, session_id: 's1', num_turns: 1,
  usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 },
  ...extra,
});
const bashStarted = (id: string, description: string): Step => line({
  type: 'system', subtype: 'task_started', task_id: id, tool_use_id: `toolu_${id}`,
  task_type: 'local_bash', is_backgrounded: true, description,
});
const taskFinished = (id: string): Step => line({
  type: 'system', subtype: 'task_notification', task_id: id, tool_use_id: `toolu_${id}`, status: 'completed',
});

const COMMAND = 'npm test > /tmp/test.log';
/** What the stand-in echoes back: the check-in as the adapter writes it at a 1 s bound. */
const CHECK_IN = checkInMessage({ description: COMMAND, silentSeconds: 1 });

const userFrames = (frames: string[]): string[] =>
  frames.map((f) => (JSON.parse(f) as { message: { content: string } }).message.content);

describe('a silent background command on a waiting turn', () => {
  it('gets the assistant a check-in on stdin instead of stopping the turn', async () => {
    const turn = await runInputTurn({
      message: 'run the tests',
      silenceTimeoutSeconds: 1,
      steps: [
        echo('run the tests'), init,
        bashStarted('b1', COMMAND),
        text('Started the tests in the background.'), result(),
        // The command prints nothing. After the bound, the check-in arrives.
        { waitInput: 2 },
        echo(CHECK_IN), init,
        text('Checked: the test runner still uses CPU and test.log grows. Waiting.'), result(),
        { sleep: 200 },
        taskFinished('b1'), { sleep: 100 },
        init, text('All tests passed.'), result({ origin: { kind: 'task-notification' } }),
        { waitEof: true },
      ],
    });

    const written = userFrames(turn.record.frames);
    expect(written).toHaveLength(2);
    expect(written[1]).toBe(CHECK_IN);
    expect(written[1]).toMatch(/^Check-in from the bridge, not from the person: background task 'npm test > \/tmp\/test\.log'/);
    expect(written[1]).toContain('This is not a request to stop it.');

    // Not the person's message: never reported as their input.
    expect(of(turn.events, 'user_input')).toEqual([]);
    expect(of(turn.events, 'error')).toEqual([]);
    expect(of(turn.events, 'input_closed').map((e) => e.data)).toEqual([{ reason: 'idle' }]);
    expect(of(turn.events, 'done')).toHaveLength(1);
  });

  it('stops the turn, saying why, when the assistant does not respond to the check-in', async () => {
    const turn = await runInputTurn({
      message: 'run the tests',
      silenceTimeoutSeconds: 1,
      steps: [
        echo('run the tests'), init,
        bashStarted('b1', COMMAND),
        text('Started.'), result(),
        { waitInput: 2 },
        // The CLI took the message in and then wrote nothing: hung.
        { sleep: 5000 },
      ],
    });

    expect(userFrames(turn.record.frames)[1]).toBe(CHECK_IN);
    const [error] = of(turn.events, 'error');
    expect(error.data).toMatchObject({ code: 'silence_timeout_exceeded', limit_seconds: 1 });
    expect((error.data as { message: string }).message).toContain('checked in with the assistant');
  });

  it('stops the turn straight away, as before, with --silence-action stop', async () => {
    const turn = await runInputTurn({
      message: 'run the tests',
      silenceTimeoutSeconds: 1,
      silenceAction: 'stop',
      steps: [
        echo('run the tests'), init,
        bashStarted('b1', COMMAND),
        text('Started.'), result(),
        { sleep: 5000 },
      ],
    });

    expect(turn.record.frames).toHaveLength(1);
    const [error] = of(turn.events, 'error');
    expect(error.data).toMatchObject({ code: 'silence_timeout_exceeded' });
    expect((error.data as { message: string }).message).toContain('produced nothing for 1s');
  });

  it('does not check in while the main assistant is itself working (a hung step is stopped as before)', async () => {
    const turn = await runInputTurn({
      message: 'run the tests',
      silenceTimeoutSeconds: 1,
      steps: [
        echo('run the tests'), init,
        bashStarted('b1', COMMAND),
        // Mid-message (it goes on to call a tool), no result: still in its step.
        text('Started, now reading files.', 'tool_use'),
        { sleep: 5000 },
      ],
    });

    expect(turn.record.frames).toHaveLength(1);
    expect(of(turn.events, 'error')[0].data).toMatchObject({ code: 'silence_timeout_exceeded' });
  });
});
