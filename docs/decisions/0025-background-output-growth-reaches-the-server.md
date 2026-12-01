---
status: accepted
date: 2026-12-01
supersedes:
superseded_by:
revisit_when: Claude Code starts reporting a background shell command's progress on the stream itself, or a server needs to tell a running command from a growing one
---
# A background command's output growth is sent to the server as a throttled `task` `output` event

## Context
A background shell command writes nothing to the CLI's stream while it runs.
Since 0.23.0 the bridge watches the output file the CLI names for it and counts
growth as activity for its own silence clock (`task-output-watch.ts`). But
the server half bounds a turn too, by the frames it receives (Engram: the
silence bound plus 120 s with no frame from the machine). Growth fed only the
bridge's clock, so on 2026-12-01 a turn whose background command printed
steadily was ended by the server as silent after about 17 minutes, while the
bridge logged the output growing every five.

## Decision
When a watched command's output file has grown since the last look, the
bridge also emits a `task` stream event with the new phase `output`
(`task_id`, `tool_use_id`, `task_type: local_bash`, `output_bytes`), at most
once per command per twice the poll interval (60 s at the default 900 s
bound). Any stream frame already resets a server's frame-based clock, so no
server change is needed for the turn to stay alive; the event is additive
(decision 0005) and consumers must accept a phase they do not know.

## Alternatives considered
- **Reuse phase `heartbeat`.** Documented as the CLI's own, with
  `elapsed_seconds` from its clock, for a helper the main assistant is blocked
  on; overloading it would make that meaning false.
- **A new top-level frame type.** Servers that do not know it would have to
  learn it before it did anything; a `task` event resets their clocks today.
- **Send on every growth.** A chatty command would produce a frame every
  poll (30 s), stored by servers that buffer stream events, for no extra
  information.
- **Send while a command runs, growing or not.** Would let a hung command hold
  a turn open at the server until the wall clock, which the growth-only rule
  exists to prevent.

## Consequences
- A server's frame-based bound must stay longer than the report interval
  (60 s at the default bound); one shorter than that would still end such a
  turn.
- With `silence_timeout` 0 the bridge watches nothing and sends nothing, as
  before.
