---
status: accepted
date: 2026-11-30
supersedes:
superseded_by:
revisit_when: the silence clock learns to see a background command's progress other than through its output file, or Claude Code's Bash tool stops running commands in a shell that supports `set -o pipefail`
---
# Agents are told to keep background output visible, with the real silence bound and no foreground advice

## Context
The silence bound (`silence_timeout`, 900 s by default) stops a turn in
which nothing makes progress. A background shell command counts only while
the output file the CLI names for it grows (`task-output-watch.ts`). A command
redirected with `> file` writes nothing to that file, so healthy test runs and
builds were stopped as silent: seven times in five days in one deployment. The
addendum said a quiet command does not count, but not why a redirect makes a
command quiet or what to do instead.

A first draft of the rule (contributed in PR #93) suggested `2>&1 | tee <file>`,
named "15 minutes" as a fixed number, and advised checking on long silent steps
in the foreground in shorter steps.

## Decision
From 0.47.1 the main section (of a turn with its input open, and of any other
turn whose server turned background commands on) and the helper section carry a "Keep a background command's output visible" rule whenever
background commands are on:

- Let the tool capture the output rather than redirecting it, and turn on
  progress or verbose output for long steps.
- A log of one's own only as `set -o pipefail; <command> 2>&1 | tee <file>`.
  A bare `| tee` reports tee's exit status, so a failing run read as passed.
- The bound is the one the turn actually gets: `resolveBridgeAddendum` takes
  `silenceSeconds` from the bridge's `silence_timeout` (default
  `DEFAULT_SILENCE_TIMEOUT_SECONDS`), worded as minutes, hours or seconds.
  With silence unbounded (0) the rule is left out, since nothing then stops a
  quiet command.
- No advice to move work to the foreground: long work stays in the
  background, which keeps the main assistant free to answer and lets helpers
  run suites and builds unattended.
- Keep "check that a background command really does what you meant".

Worded for each reader (the helper's says the turn can be stopped with its
work). Tested per Engram's "writing prompt instructions" with fresh subagents
as readers: a practice set per section (stored beside the tests:
`tests/providers/input-turn-addendum.scenarios.md` and the background section
of `tests/providers/helper-addendum.scenarios.md`) passed in the first round,
and a new confirm set of six per section passed unchanged. A real Claude Code
session (stdin open, as the bridge runs it) given the main section and asked
to run a quiet, failing 60-second test script in the background with a log
kept it in the background, used `set -o pipefail; … | tee`, and reported the
failure (the CLI's own notification said `failed`).

## Consequences
- A server's `silence_timeout` now changes the addendum's words, not only the
  clock.
- Readers still guess what to do with a long step that cannot print progress
  at all (they flagged the risk, or kept checking on it); the text gives no
  workaround on purpose, since the obvious ones are foreground steps or a loop
  that prints regardless and hides a hung command. Revisit if such steps keep
  being stopped.

## Options considered

- `2>&1 | tee <file>` alone (the first draft): rejected; the pipe reports
  tee's exit status, so a failing test run reads as passed.
- A fixed "15 minutes": rejected; wrong for every server that sets its own
  `silence_timeout`, and the bridge knows the real bound when it builds the
  text.
- Advising to check on long silent steps in the foreground in shorter steps:
  rejected; it pulls long work out of the background, blocking the main
  assistant from answering and stopping helpers from running suites and
  builds unattended.
- A printing heartbeat loop beside the command: not suggested; it would make
  a hung command look alive and defeat the silence bound.
