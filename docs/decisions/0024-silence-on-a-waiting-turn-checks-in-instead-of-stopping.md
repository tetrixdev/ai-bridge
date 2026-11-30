---
status: proposed
date: 2026-11-30
supersedes:
superseded_by:
revisit_when: Claude Code gets a native way to nudge an idle assistant, a check-in is seen to derail a healthy turn, a CLI version stops handing a stdin message to an idle assistant at once, or Codex or Gemini get input-open turns
---
# Silence on a waiting turn checks in with the assistant instead of stopping the turn

## Context
The silence bound (`silence_timeout`, 900 s by default) stops the CLI when a
turn produces nothing for that long. Since 0.23.0 a background command's
output file growing counts as activity, and since 0.30.0 a turn left with only
finished helpers' commands is ended gently (`leftovers_silent`). What remained:
a main-assistant background command that prints nothing, because its output
went to `> file` or the tool has no progress output, looked exactly like a
wedged CLI. After 15 minutes the bridge signalled the CLI, every background
task died, and neither the assistant nor the person was told why. In one
deployment seven turns were stopped this way in five days, several of them
healthy test runs and builds.

The bridge cannot tell a slow command from a stuck one. The assistant can, in a
minute: read the output file, look at CPU and file writes, read the logs.

## Decision
On an input-open Claude turn, when the silence bound runs out while the main
assistant is idle, has read every accepted message, and at least one task it or
a helper started is still running, the bridge writes a check-in to the CLI's
stdin in the same frame a person's `turn_input` uses. It says it comes from the
bridge, names the quietest task and how long it has been silent, says it is not
a request to stop, and asks the assistant to verify before deciding and to tell
the person in one line. Nothing is killed or signalled.

- The next check-in comes only after a doubling gap of continued silence,
  counted from the previous one: 15, 30, 60, then every 60 minutes at the
  default bound (`checkInGapSeconds`). Progress of the work (output growth, a
  background task ending, a person's message) resets it; the assistant's own
  frames do not, so investigating does not shorten the gap.
- If the CLI writes nothing at all within one silence bound of a check-in, the
  assistant itself is hung, and the turn is stopped as before:
  `silence_timeout_exceeded`, with a message saying a check-in went unanswered.
- In every other silent state (the assistant mid-step, nothing running, input
  closed, a turn without `accepts_input`, Codex, Gemini) the bound stops the
  turn exactly as before. `leftovers_silent` is tried first, unchanged, and the
  wall-clock `request_timeout` still bounds the turn.
- The check-in is not the person's message: it does not go through the
  `TurnInputPort`, is never reported as `user_input`, and does not hold the
  terminal rule. Its echo matches no pending message and is passed over.
- The operator can switch back: `--silence-action stop` (or
  `AI_BRIDGE_SILENCE_ACTION=stop`). The default is `check-in`. The session
  addendum describes whichever applies, and asks for visible progress output
  (`| tee file` rather than `> file`).

No protocol change: no new frame or field; the server sees the assistant's
reply as ordinary stream output.

## Consequences
- A background command that is healthy but quiet now runs to its end; the
  assistant reports what it checked. A genuinely stuck one is stopped by the
  assistant on evidence, with a line to the person.
- A turn can now stay open far longer than the bound while waiting on a quiet
  command; `request_timeout` is the ceiling.
- The check-in costs a model turn each time; the backoff keeps that to a few
  per hour at most.
- A server cannot see that a check-in happened except through the assistant's
  reply and the bridge log. An additive `turn_note`-style event can be added if
  a consumer needs to render it.

## Rejected
- **Stop the turn (the old behaviour) as the default**: kills healthy work with
  no evidence and no message; kept as `--silence-action stop`.
- **Count "a task is running" as activity**: a hung `sleep 99999` would hold the
  turn open until the wall clock, and nobody would look at it.
- **Raise the bound**: delays both the false stops and the real ones, and still
  tells nobody.
- **Have the bridge inspect the process itself (CPU, file writes)**: platform
  specific, misses containers and remote work, and still has to decide without
  knowing what the command is for. The assistant knows.
