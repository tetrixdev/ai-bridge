---
status: accepted
date: 2026-12-23
supersedes:
superseded_by:
revisit_when: Claude Code changes or drops the `initialize` or `get_settings` control request or `disableAllHooks`, offers a documented command that lists resolved models, or another provider can answer the same question
---
# Which model versions Claude Code runs is asked of Claude Code, without a message

## Context
A web application lets a person choose "Default" or an alias (`opus`) and wants to
show which version that is. It could only learn it from a finished turn, so after a
Claude Code update it kept showing the old version, and an alias it had never used
showed none. The version depends on the Claude Code release, the account, the
user's settings, the project's settings and the environment.

## Decision
The bridge starts `claude -p` with stream-json in and out, sends two control
requests, reads the answers and kills the process
(`src/providers/claude-resolved-models.ts`). No message is sent, so no allowance is
used. `get_settings` gives `applied.model`, the default; `initialize` gives the
alias list. The result goes to the server as `resolved_models` in
`providers_update`, never in `hello`.

- The process runs with `--settings '{"disableAllHooks":true}'`,
  `--strict-mcp-config` and `--no-session-persistence`: the question must not run a
  person's hooks, start their servers or leave a session behind.
- The `default` entry of `initialize` is not used. It names the account's default
  and ignores a model set in the settings.
- An allowed folder is asked separately only when its own `.claude/settings.json` or
  `settings.local.json` names a `model` or an `ANTHROPIC_*` / `CLAUDE_CODE_USE_*`
  variable. Most folders do not, and each question costs a process.
- Asked again when a fingerprint of the binary and those settings files changes
  (checked every minute, no process), hourly, and ten minutes after no answer.
- No answer means the field is left out. An old version is never kept.

## Consequences
- Measured on Claude Code 2.1.357: about 0.7 seconds, no session file, no hook run,
  and the right answer with a model in user and in project settings (manual run,
  2026-12-23). `tests/providers/claude-resolved-models.test.ts` covers the parsing
  and flags with a fake CLI, `tests/bridge/resolved-models.test.ts` the frames.
- `initialize` and `get_settings` are what Anthropic's own SDK uses, but not a
  documented CLI contract. When they change, the field disappears and nothing else
  breaks.
- A model set in a file outside the user's and the folder's Claude settings (managed
  settings) is answered correctly, but a change in it is noticed only hourly.

## Options considered
- **Working it out from the settings files**: only the CLI knows what an alias means
  and what the account's default is. Rejected.
- **A tiny real turn per alias**: uses the person's allowance and takes seconds.
  Rejected.
- **A list in the bridge or the server**: wrong on every model release until someone
  edits it. Rejected.
- **Putting it in `hello`**: every connection would wait for a process. Rejected.
