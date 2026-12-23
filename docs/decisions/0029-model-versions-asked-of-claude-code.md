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
`providers_update`. `hello` never waits for it, but repeats the last known answer on
a reconnect, because no update follows when nothing changed.

- The process never runs in a project folder. It asks by itself, without anyone
  chatting, so nothing a project contains may run. The folder's settings that decide
  the model (`model`, `modelOverrides` and the model variables of `env`) are read by
  the bridge and passed with `--settings`, as data, from the bridge's own empty
  folder.
- `--settings` also switches off hooks (`disableAllHooks`) and empties the sign-in and
  header commands (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`,
  `gcpAuthRefresh`, `otelHeadersHelper`): `disableAllHooks` does not cover those. With
  `--strict-mcp-config` and `--no-session-persistence` it starts no servers and leaves
  no session behind. After the answer it is asked to stop, so it can tidy up its own
  notes, and its whole process group is ended by force when it has not after 2 s.
- The `default` entry of `initialize` is not used. It names the account's default
  and ignores a model set in the settings.
- An allowed folder is asked separately only when it has such settings. Most do not,
  and each question costs a process. A folder that signs in as another account or
  through a gateway (an API key, token, base URL or `apiKeyHelper` of its own) is
  reported as unknown, not asked.
- A settings file is read only when it is a regular file of at most 1 MB: it is read
  every minute, and a project can hold a link to a device.
- Asked again when a fingerprint of the binary, the active token, Claude's own sign-in
  file and those settings files changes (checked every minute, no process), hourly,
  and ten minutes after no answer.
- No answer means the field is left out. An old version is never kept.

## Consequences
- Measured on Claude Code 2.1.357: about 0.7 seconds, no session file, no hook run,
  and the right answer with a model in user and in project settings, a pinned alias
  and `modelOverrides`; an `apiKeyHelper` in the user's settings did not run and the
  default was the same as with it (manual runs, 2026-12-23). `tests/providers/claude-resolved-models.test.ts` covers the parsing
  and flags with a fake CLI, `tests/bridge/resolved-models.test.ts` the frames.
- `initialize` and `get_settings` are what Anthropic's own SDK uses, but not a
  documented CLI contract. When they change, the field disappears and nothing else
  breaks.
- A model set in a file outside the user's and the folder's Claude settings (managed
  settings) is answered correctly, but a change in it is noticed only hourly.

- An alias that is pinned or overridden is missing from the CLI's own list, so it is
  reported as unknown rather than by its general version.
- On macOS a new sign-in is in the keychain, not in a file, and is noticed hourly.

## Options considered
- **Running it in the project folder with only the commands switched off**: gives the
  same answer, but every new kind of command in a project's settings would be a hole.
  Rejected.
- **Working it out from the settings files**: only the CLI knows what an alias means
  and what the account's default is. Rejected.
- **A tiny real turn per alias**: uses the person's allowance and takes seconds.
  Rejected.
- **A list in the bridge or the server**: wrong on every model release until someone
  edits it. Rejected.
- **Putting it in `hello`**: every connection would wait for a process. Rejected.
