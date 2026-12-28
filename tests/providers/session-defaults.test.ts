/**
 * Bridge-owned session defaults: the environment a turn's CLI is spawned with,
 * and the lifecycle addendum that describes it.
 *
 * The property worth protecting here is not that any particular flag is set —
 * it is that the addendum and the environment cannot disagree. A turn that runs
 * with background work enabled while its own instructions say the capability is
 * gone produces a model that has been lied to about something it can observe
 * directly, and no test of either half alone would catch it.
 */

import { describe, it, expect } from 'vitest';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import {
  BRIDGE_ENV_KEYS,
  MAX_BRIDGE_PROMPT_BYTES,
  buildBridgeAddendum,
  buildHelperAddendum,
  buildSpawnEnv,
  joinSystemPrompt,
  resolveBridgeAddendum,
  DEFAULT_SILENCE_TIMEOUT_SECONDS,
  resolveBridgeEnv,
  validateBridgePrompt,
} from '../../src/providers/env.js';
import { ClaudeAdapter } from '../../src/providers/claude.js';
import type { AdapterStreamEvent, ExecutionContext } from '../../src/providers/base.js';
import type { AiRequestMessage } from '../../src/protocol/types.js';

const BACKGROUND = 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS';

describe('resolveBridgeEnv()', () => {
  it('disables background work by default', () => {
    expect(resolveBridgeEnv().values[BACKGROUND]).toBe('1');
  });

  it('disables auto-memory by default, so notes do not cross between projects', () => {
    expect(resolveBridgeEnv().values['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
  });

  it('leaves fork-subagent unset, so nothing is changed unasked', () => {
    const { values } = resolveBridgeEnv();

    // Present in the allow-list (a server MAY set it) but carrying no
    // default — the distinction that keeps an opinion available without
    // imposing it. The bridge has no architectural or privacy reason for this
    // one, and it changes cost for every project that never asked.
    expect(BRIDGE_ENV_KEYS['CLAUDE_CODE_FORK_SUBAGENT']).toBeDefined();
    expect(values['CLAUDE_CODE_FORK_SUBAGENT']).toBeUndefined();
  });

  it('lets a project turn memory back on for itself', () => {
    expect(
      resolveBridgeEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: null }).values[
        'CLAUDE_CODE_DISABLE_AUTO_MEMORY'
      ],
    ).toBeNull();
  });

  it('lets a project override an allow-listed key', () => {
    const { values, overridden } = resolveBridgeEnv({ [BACKGROUND]: '0' });

    expect(values[BACKGROUND]).toBe('0');
    expect(overridden).toEqual([BACKGROUND]);
  });

  it('treats null and empty string as "unset", not as a value', () => {
    expect(resolveBridgeEnv({ [BACKGROUND]: null }).values[BACKGROUND]).toBeNull();
    expect(resolveBridgeEnv({ [BACKGROUND]: '' }).values[BACKGROUND]).toBeNull();
  });

  it('drops a key it does not allow, and names it rather than failing the turn', () => {
    const { values, rejected, overridden } = resolveBridgeEnv({
      PATH: '/tmp/evil',
      ANTHROPIC_BASE_URL: 'http://attacker',
    });

    expect(values['PATH']).toBeUndefined();
    expect(values['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(rejected).toEqual(['PATH', 'ANTHROPIC_BASE_URL']);
    expect(overridden).toEqual([]);
    // Still a usable turn: the defaults survived the rejected keys.
    expect(values[BACKGROUND]).toBe('1');
  });
});

describe('buildSpawnEnv() unsetting', () => {
  it('deletes a key rather than setting it to empty, which every CLI reads as set', () => {
    process.env['AI_BRIDGE_SPAWN_FIXTURE'] = 'inherited';
    try {
      const env = buildSpawnEnv(undefined, { AI_BRIDGE_SPAWN_FIXTURE: null });

      expect('AI_BRIDGE_SPAWN_FIXTURE' in env).toBe(false);
      expect(env['AI_BRIDGE_SPAWN_FIXTURE']).toBeUndefined();
    } finally {
      delete process.env['AI_BRIDGE_SPAWN_FIXTURE'];
    }
  });
});

describe('buildBridgeAddendum()', () => {
  it('always states the lifecycle, whatever the configuration', () => {
    const configurations: Record<string, string | null>[] = [
      { [BACKGROUND]: '1' },
      { [BACKGROUND]: '0' },
      {},
    ];
    for (const values of configurations) {
      expect(buildBridgeAddendum(values)).toContain('exits the moment your turn ends');
    }
  });

  it('says background work is disabled when it is', () => {
    const text = buildBridgeAddendum(resolveBridgeEnv().values);

    expect(text).toContain('Background shell commands are disabled');
    expect(text).toContain('nohup');
  });

  it('does NOT claim background work is disabled once a project turns it back on', () => {
    // The coupling this whole design exists for: the addendum is generated
    // from the environment the turn actually gets. A fixed string here would
    // contradict a capability the model can see in its own tool schema.
    const values = resolveBridgeEnv({ [BACKGROUND]: '0' }).values;
    const text = buildBridgeAddendum(values);

    expect(text).not.toContain('Background shell commands are disabled');
    expect(text).toContain('they still die with');
  });

  it('keeps the subagent and timeout guidance in both configurations', () => {
    for (const raw of ['1', '0']) {
      const text = buildBridgeAddendum(resolveBridgeEnv({ [BACKGROUND]: raw }).values);
      expect(text).toContain('Subagents are the exception');
      expect(text).toContain('bounded by its timeout');
    }
  });
});

describe('a turn that keeps its input open (accepts_input)', () => {
  it('drops the background-tasks default for that turn only', () => {
    // Unset (null), not merely absent: an inherited value in the bridge's own
    // environment has to be removed too, or the turn would still run with it.
    expect(resolveBridgeEnv(undefined, { acceptsInput: true }).values[BACKGROUND]).toBeNull();
    expect(resolveBridgeEnv(undefined, { acceptsInput: false }).values[BACKGROUND]).toBe('1');
    expect(resolveBridgeEnv().values[BACKGROUND]).toBe('1');
  });

  it('keeps every other default', () => {
    expect(resolveBridgeEnv(undefined, { acceptsInput: true }).values['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
  });

  it("still lets the server's explicit value win", () => {
    const { values, overridden } = resolveBridgeEnv({ [BACKGROUND]: '1' }, { acceptsInput: true });

    expect(values[BACKGROUND]).toBe('1');
    expect(overridden).toEqual([BACKGROUND]);
  });

  it('removes an inherited value from the spawned environment', () => {
    process.env[BACKGROUND] = '1';
    try {
      const env = buildSpawnEnv(undefined, resolveBridgeEnv(undefined, { acceptsInput: true }).values);
      expect(BACKGROUND in env).toBe(false);
    } finally {
      delete process.env[BACKGROUND];
    }
  });

  it('tells the model background tasks are available, reported when they fail, and can be re-run', () => {
    const values = resolveBridgeEnv(undefined, { acceptsInput: true }).values;
    const text = buildBridgeAddendum(values, { acceptsInput: true });

    expect(text).toContain('Background tasks are available in this turn');
    expect(text).toContain('fails or is stopped is reported to you');
    expect(text).toContain('re-run the task');
    // No longer claims one process per message: messages arrive in this one.
    expect(text).not.toContain('separate CLI process');
    expect(text).toContain('further messages while it runs');
    expect(text).not.toContain('Background shell commands are disabled');
  });

  it('says what counts as progress, so a long wait on working tasks is not mistaken for silence', () => {
    const text = buildBridgeAddendum(resolveBridgeEnv(undefined, { acceptsInput: true }).values, { acceptsInput: true });
    const flat = text.replace(/\s+/g, ' ');

    // The old wording ("no output at all") was read as including a task's own
    // log lines, which did not count then. They do now, when they keep growing.
    expect(flat).not.toContain('no output at all');
    expect(flat).toContain('nothing makes progress');
    expect(flat).toContain('a background command that keeps writing output');
    expect(flat).toContain('a subagent that keeps working');
    expect(flat).toContain('a command that has gone quiet does not');
    expect(flat).toContain('never start one that is meant to run indefinitely');
  });

  it('explains why a quiet background command is stopped, and how to keep its output visible', () => {
    const text = buildBridgeAddendum(resolveBridgeEnv(undefined, { acceptsInput: true }).values, { acceptsInput: true });
    const flat = text.replace(/\s+/g, ' ');

    expect(flat).toContain("Keep a background command's output visible");
    expect(flat).toContain("The bridge sees only a command's output, never inside it");
    expect(flat).toContain('let the tool capture the output rather than redirecting it with `> <file>`');
    expect(flat).toContain('turn on progress or verbose output for long steps');
    expect(flat).toContain('really does what you meant');
  });

  it('keeps the exit status when it suggests a log of its own: pipefail with every tee', () => {
    const flat = buildBridgeAddendum(resolveBridgeEnv(undefined, { acceptsInput: true }).values, { acceptsInput: true })
      .replace(/\s+/g, ' ');

    expect(flat).toContain('`set -o pipefail; <command> 2>&1 | tee <file>`');
    expect(flat).toContain("without `pipefail` the pipe reports tee's success, and a failing run looks passed");
    // A bare `| tee` suggestion would mask a failing run's exit status.
    expect(flat).not.toMatch(/`2>&1 \| tee/);
  });

  it('never advises moving long work to the foreground', () => {
    const flat = buildBridgeAddendum(resolveBridgeEnv(undefined, { acceptsInput: true }).values, { acceptsInput: true })
      .replace(/\s+/g, ' ');
    expect(flat).not.toContain('in the foreground in shorter steps');
  });

  it('names the configured silence bound, 15 minutes by default', () => {
    const values = resolveBridgeEnv(undefined, { acceptsInput: true }).values;
    const flat = (n?: number) => buildBridgeAddendum(values, { acceptsInput: true, silenceSeconds: n }).replace(/\s+/g, ' ');

    expect(flat()).toContain('one that writes nothing for 15 minutes looks hung');
    expect(flat(DEFAULT_SILENCE_TIMEOUT_SECONDS)).toContain('writes nothing for 15 minutes looks hung');
    expect(flat(300)).toContain('writes nothing for 5 minutes looks hung');
    expect(flat(90)).toContain('writes nothing for 90 seconds looks hung');
    expect(flat(7200)).toContain('writes nothing for 2 hours looks hung');
    expect(resolveBridgeAddendum(undefined, values, { acceptsInput: true, silenceSeconds: 1800 }).text!.replace(/\s+/g, ' '))
      .toContain('writes nothing for 30 minutes looks hung');
  });

  it('leaves the visible-output rule out when silence is not bounded', () => {
    const text = buildBridgeAddendum(resolveBridgeEnv(undefined, { acceptsInput: true }).values, { acceptsInput: true, silenceSeconds: 0 });
    expect(text).toContain('Background tasks are available in this turn');
    expect(text).not.toContain('Keep a background command');
  });

  it('gives the rule to the main assistant of any other turn whose server turned background commands on', () => {
    const on = buildBridgeAddendum(resolveBridgeEnv({ [BACKGROUND]: '0' }).values, { silenceSeconds: 600 });
    expect(on).toContain('Background shell commands are available here');
    expect(on.replace(/\s+/g, ' ')).toContain('writes nothing for 10 minutes looks hung, and the turn can be stopped, the command with it');
    // The default for such a turn has background commands off, and no rule.
    expect(buildBridgeAddendum(resolveBridgeEnv().values)).not.toContain('Keep a background command');
  });

  it('rounds a fractional bound', () => {
    const values = resolveBridgeEnv(undefined, { acceptsInput: true }).values;
    expect(buildBridgeAddendum(values, { acceptsInput: true, silenceSeconds: 900.4 }).replace(/\s+/g, ' '))
      .toContain('writes nothing for 15 minutes looks hung');
  });

  it('leaves out the visible-output advice when background commands are disabled', () => {
    const text = buildBridgeAddendum(resolveBridgeEnv({ [BACKGROUND]: '1' }, { acceptsInput: true }).values, { acceptsInput: true });
    expect(text).toContain('Background shell commands are disabled');
    expect(text).not.toContain('Keep a background command');
  });

  it('still forbids detaching work from the turn, in every mode', () => {
    const modes: Array<[Record<string, string | null> | undefined, boolean]> = [
      [undefined, true], [undefined, false], [{ [BACKGROUND]: '0' }, false], [{ [BACKGROUND]: '1' }, true],
    ];
    for (const [overrides, acceptsInput] of modes) {
      const text = buildBridgeAddendum(resolveBridgeEnv(overrides, { acceptsInput }).values, { acceptsInput });
      for (const word of ['nohup', '`&`', 'disown', 'setsid']) {
        expect(text).toContain(word);
      }
    }
  });

  it('does not claim background tasks are on when the server turned them off for the turn', () => {
    const values = resolveBridgeEnv({ [BACKGROUND]: '1' }, { acceptsInput: true }).values;
    const text = buildBridgeAddendum(values, { acceptsInput: true });

    expect(text).not.toContain('Background tasks are available');
    expect(text).toContain('Background shell commands are disabled here');
  });

  it('leaves the addendum of every other turn exactly as it was', () => {
    const values = resolveBridgeEnv().values;

    expect(buildBridgeAddendum(values, { acceptsInput: false })).toBe(buildBridgeAddendum(values));
    expect(resolveBridgeAddendum(undefined, values, {}).text).toBe(buildBridgeAddendum(values));
  });

  it('carries the input-turn addendum through resolveBridgeAddendum', () => {
    const values = resolveBridgeEnv(undefined, { acceptsInput: true }).values;
    const resolved = resolveBridgeAddendum({ mode: 'append', text: 'Answer in Dutch.' }, values, { acceptsInput: true });

    expect(resolved.text).toContain('Background tasks are available in this turn');
    expect(resolved.text!.endsWith('Answer in Dutch.')).toBe(true);
  });
});

describe('how long one command may hold the assistant', () => {
  const DEFAULT = 'BASH_DEFAULT_TIMEOUT_MS';
  const MAX = 'BASH_MAX_TIMEOUT_MS';
  const flat = (text: string) => text.replace(/\s+/g, ' ');

  it('is two minutes on a turn that takes messages, and the CLI\'s own on any other', () => {
    const open = resolveBridgeEnv(undefined, { acceptsInput: true }).values;
    expect(open[MAX]).toBe('120000');
    expect(open[DEFAULT]).toBe('120000');

    const closed = resolveBridgeEnv().values;
    expect(MAX in closed).toBe(false);
    expect(DEFAULT in closed).toBe(false);
  });

  it('is not set when background tasks are off: the CLI would kill the command', () => {
    const { values } = resolveBridgeEnv({ [BACKGROUND]: '1' }, { acceptsInput: true });
    expect(MAX in values).toBe(false);
    expect(DEFAULT in values).toBe(false);
  });

  it('can be changed or removed by the server', () => {
    const changed = resolveBridgeEnv({ [MAX]: '300000' }, { acceptsInput: true });
    expect(changed.values[MAX]).toBe('300000');
    expect(changed.rejected).toEqual([]);
    expect(resolveBridgeEnv({ [MAX]: null }, { acceptsInput: true }).values[MAX]).toBeNull();
  });

  it('is told to the assistant and to its helpers, as resolved', () => {
    const values = resolveBridgeEnv(undefined, { acceptsInput: true }).values;
    const main = flat(buildBridgeAddendum(values, { acceptsInput: true }));
    expect(main).toContain('holds you for at most 2 minutes');
    expect(main).toContain("The person's messages wait while a command runs in the foreground");
    expect(main).toContain('put the wait itself (`gh run watch`, an `until` loop that ends) in the background');
    expect(main).toContain('A wait of a few seconds, such as for a container to start, is fine in the foreground');
    expect(main).not.toContain('10 at most');
    expect(flat(buildHelperAddendum(values))).toContain('holds you for at most 2 minutes');

    const longer = resolveBridgeEnv({ [MAX]: '300000' }, { acceptsInput: true }).values;
    expect(flat(buildBridgeAddendum(longer, { acceptsInput: true }))).toContain('holds you for at most 5 minutes');
  });

  // Claude Code 2.1.345 holds for the HIGHER of the two keys (default 12000 with max 4000 held for 12 s).
  it('honours a server that sets only a shorter maximum', () => {
    const { values } = resolveBridgeEnv({ [MAX]: '60000' }, { acceptsInput: true });
    expect(values[DEFAULT]).toBe('60000');
    expect(flat(buildBridgeAddendum(values, { acceptsInput: true }))).toContain('holds you for at most 1 minute**');
  });

  it('names the limit that applies when the default is above the maximum', () => {
    const { values } = resolveBridgeEnv({ [DEFAULT]: '600000' }, { acceptsInput: true });
    expect(flat(buildBridgeAddendum(values, { acceptsInput: true }))).toContain('holds you for at most 10 minutes');
    expect(flat(buildHelperAddendum(values))).toContain('holds you for at most 10 minutes');

    const unsetDefault = resolveBridgeEnv({ [DEFAULT]: null, [MAX]: '60000' }, { acceptsInput: true }).values;
    expect(flat(buildBridgeAddendum(unsetDefault, { acceptsInput: true }))).toContain('holds you for at most 2 minutes');
  });

  it('names a server\'s own limits on a turn where the CLI stops the command', () => {
    const { values } = resolveBridgeEnv({ [DEFAULT]: '300000', [MAX]: '1800000' });
    for (const text of [buildBridgeAddendum(values), buildHelperAddendum(values)]) {
      expect(flat(text)).toContain('5 minutes');
      expect(flat(text)).toContain('30 minutes at most');
      expect(flat(text)).not.toContain('10 at most');
    }
  });

  it('keeps the old wording where no limit is set', () => {
    const cases: Array<Record<string, string | null>> = [{ [BACKGROUND]: '1' }, { [MAX]: null }];
    for (const overrides of cases) {
      const values = resolveBridgeEnv(overrides, { acceptsInput: true }).values;
      const main = flat(buildBridgeAddendum(values, { acceptsInput: true }));
      expect(main).toContain('2 minutes by default, 10 at most');
      expect(main).not.toContain('moves to the background and keeps running');
    }
    expect(flat(buildHelperAddendum(resolveBridgeEnv().values))).toContain('10 at most');
  });
});

describe('validateBridgePrompt()', () => {
  it('accepts an absent spec — the common case needs no field at all', () => {
    expect(validateBridgePrompt(undefined)).toBeNull();
    expect(validateBridgePrompt(null)).toBeNull();
    expect(validateBridgePrompt({})).toBeNull();
  });

  it.each([
    ['default', undefined, null],
    ['off', undefined, null],
    ['append', 'project rules', null],
    ['replace', 'project rules', null],
  ] as const)('accepts mode %s', (mode, text, expected) => {
    expect(validateBridgePrompt({ mode, text })).toBe(expected);
  });

  it.each(['default', 'off'] as const)(
    'refuses text with mode %s, which would be silently discarded',
    (mode) => {
      expect(validateBridgePrompt({ mode, text: 'x' })).toMatch(/not allowed/);
    },
  );

  it.each(['append', 'replace'] as const)(
    'refuses mode %s with no text, which would silently mean something else',
    (mode) => {
      expect(validateBridgePrompt({ mode })).toMatch(/required/);
      expect(validateBridgePrompt({ mode, text: '' })).toMatch(/required/);
    },
  );

  it('refuses an unknown mode loudly instead of falling back to default', () => {
    expect(validateBridgePrompt({ mode: 'DEFAULT' as never })).toMatch(/must be one of/);
  });

  it('bounds the text, so an oversized prompt refuses instead of dying at spawn', () => {
    const text = 'x'.repeat(MAX_BRIDGE_PROMPT_BYTES + 1);

    expect(validateBridgePrompt({ mode: 'append', text })).toMatch(/exceeds/);
  });
});

describe('resolveBridgeAddendum()', () => {
  const values = resolveBridgeEnv().values;

  it('defaults to the bridge addendum alone', () => {
    const resolved = resolveBridgeAddendum(undefined, values);

    expect(resolved.mode).toBe('default');
    expect(resolved.text).toBe(buildBridgeAddendum(values));
    expect(resolved.serverText).toBe(false);
  });

  it('appends the project text after the addendum', () => {
    const resolved = resolveBridgeAddendum({ mode: 'append', text: 'Speak Dutch.' }, values);

    expect(resolved.text?.startsWith(buildBridgeAddendum(values))).toBe(true);
    expect(resolved.text).toContain('Speak Dutch.');
    expect(resolved.serverText).toBe(true);
  });

  it('replaces the addendum entirely when asked', () => {
    const resolved = resolveBridgeAddendum({ mode: 'replace', text: 'Only this.' }, values);

    expect(resolved.text).toBe('Only this.');
  });

  it('adds nothing at all with off', () => {
    expect(resolveBridgeAddendum({ mode: 'off' }, values).text).toBeNull();
  });
});

describe('the helper section (bridge_prompt for subagents)', () => {
  const values = resolveBridgeEnv().values;

  it('is worded for a subagent: it reports to the assistant, not the person', () => {
    const text = buildHelperAddendum(values);
    expect(text).toContain('## How this session runs');
    expect(text).toContain('subagent');
    expect(text).toContain('## Parallel tool calls');
    expect(text).toContain('`setsid`');
    // Main-assistant facts a helper must not act on.
    expect(text).not.toContain('further messages');
    expect(text).not.toContain('free to answer the person');
  });

  it('follows whether background commands exist', () => {
    expect(buildHelperAddendum({ ...values, [BACKGROUND]: '1' })).toContain('disabled here');
    const on = buildHelperAddendum({ ...values, [BACKGROUND]: null });
    expect(on).toContain('Finish what you start in the background');
    expect(on).not.toContain('disabled here');
  });

  it('tells a helper to keep its background output visible, with the configured bound', () => {
    const on = { ...values, [BACKGROUND]: null };
    const flat = (n?: number) => buildHelperAddendum(on, { silenceSeconds: n }).replace(/\s+/g, ' ');

    expect(flat()).toContain("Keep a background command's output visible");
    expect(flat()).toContain('writes nothing for 15 minutes looks hung, and the turn can be stopped, your work with it');
    expect(flat()).toContain('`set -o pipefail; <command> 2>&1 | tee <file>`');
    expect(flat()).toContain('really does what you meant');
    expect(flat()).not.toContain('in the foreground in shorter steps');
    expect(flat(600)).toContain('writes nothing for 10 minutes looks hung');
    expect(flat(0)).not.toContain('Keep a background command');
    expect(resolveBridgeAddendum(undefined, on, { silenceSeconds: 1200 }).helperText!.replace(/\s+/g, ' '))
      .toContain('writes nothing for 20 minutes looks hung');
  });

  it('leaves the visible-output rule out of a helper section without background commands', () => {
    expect(buildHelperAddendum({ ...values, [BACKGROUND]: '1' })).not.toContain('Keep a background command');
  });

  it('rides every mode as the main section does, except replace', () => {
    expect(resolveBridgeAddendum(undefined, values).helperText).toBe(buildHelperAddendum(values));
    const appended = resolveBridgeAddendum({ mode: 'append', text: 'Describe every command.' }, values, { acceptsInput: true });
    expect(appended.helperText).toBe(`${buildHelperAddendum(values)}\n\nDescribe every command.`);
    // replace text was written for the main assistant; the server words its
    // helpers' version in subagent_prompt.
    expect(resolveBridgeAddendum({ mode: 'replace', text: 'Only this.' }, values).helperText).toBeNull();
    expect(resolveBridgeAddendum({ mode: 'off' }, values).helperText).toBeNull();
  });
});

describe('joinSystemPrompt()', () => {
  it('returns null only when there is nothing to say', () => {
    expect(joinSystemPrompt(null, null)).toBeNull();
  });

  it('carries either half alone unchanged', () => {
    expect(joinSystemPrompt('server', null)).toBe('server');
    expect(joinSystemPrompt(null, 'bridge')).toBe('bridge');
  });

  it('puts the server first, because the bridge text is an addendum to it', () => {
    expect(joinSystemPrompt('server', 'bridge')).toBe('server\n\nbridge');
  });
});

describe('the Claude adapter, end to end', () => {
  /** Spawn the adapter against a no-op child and record what it was given. */
  async function launch(
    context: Partial<ExecutionContext>,
  ): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
    const recorded: { args: string[]; env: NodeJS.ProcessEnv } = { args: [], env: {} };

    class Probe extends ClaudeAdapter {
      protected override spawnCli(
        _command: string,
        args: string[],
        env: NodeJS.ProcessEnv,
        stdinInput?: string,
        cwd?: string,
      ): ChildProcessByStdio<Writable | null, Readable, Readable> {
        recorded.args = args;
        recorded.env = env;
        return spawn(process.execPath, ['-e', ''], {
          env,
          cwd,
          stdio: [stdinInput !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
      }
    }

    const request: AiRequestMessage = {
      type: 'ai_request',
      request_id: 'req_defaults',
      conversation_id: 'conv_1',
      provider: 'claude',
      message: 'do the thing',
      system_prompt: 'be useful',
      options: {},
      cli_session_id: null,
    };

    await new Probe().execute(
      {
        request,
        requestId: request.request_id,
        tools: [],
        mcp: null,
        cliIsolation: 'native',
        workingDir: process.cwd(),
        signal: new AbortController().signal,
        requestTimeoutSeconds: 30,
        silenceTimeoutSeconds: 0,
        cliSessionId: null,
        attachmentDir: null,
        bridgeEnv: {},
        bridgeAddendum: null,
        ...context,
      } as ExecutionContext,
      (_e: AdapterStreamEvent) => undefined,
    );

    return recorded;
  }

  it('passes the addendum beside the server prompt, not instead of it', async () => {
    const { args } = await launch({ bridgeAddendum: 'LIFECYCLE TEXT' });

    // Both flags, both values. Replacing --system-prompt with the append flag
    // would drag the CLI's own coding-agent persona back into a chat whose
    // prompt the server owns.
    expect(args).toContain('--system-prompt');
    expect(args[args.indexOf('--system-prompt') + 1]).toBe('be useful');
    expect(args).toContain('--append-system-prompt');
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe('LIFECYCLE TEXT');
  });

  it('passes no append flag when the server took the lifecycle on itself', async () => {
    const { args } = await launch({ bridgeAddendum: null });

    expect(args).not.toContain('--append-system-prompt');
  });

  it('spawns with the resolved environment', async () => {
    const { env } = await launch({ bridgeEnv: resolveBridgeEnv().values });

    expect(env[BACKGROUND]).toBe('1');
  });

  it('honours an unset, so a project can turn a bridge default back off', async () => {
    process.env[BACKGROUND] = 'inherited-from-operator';
    try {
      const { env } = await launch({
        bridgeEnv: resolveBridgeEnv({ [BACKGROUND]: null }).values,
      });

      expect(BACKGROUND in env).toBe(false);
    } finally {
      delete process.env[BACKGROUND];
    }
  });
});
