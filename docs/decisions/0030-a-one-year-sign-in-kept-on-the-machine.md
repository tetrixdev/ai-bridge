---
status: accepted
date: 2026-12-23
supersedes:
superseded_by:
revisit_when: Claude Code reports the end date of a setup-token, stops needing a terminal for `claude setup-token`, changes the key's format, or the bridge gains a native pseudo-terminal
---
# A one-year sign-in may be run by the bridge, and its key stays on the machine

## Context
Decision 0029 lets the bridge relay `claude auth login` for the person's own
account. That sign-in lasts as long as Claude keeps it, and on a machine nobody
logs into it ends without anyone noticing. `claude setup-token` gives a key that
works for about a year, with the same steps for the person (open a link, copy a
code back), but it only runs inside a terminal, and it prints the key on screen.
Until now a person on the machine ran it and pasted the key into the bridge's
token file (decision 0017) by hand.

## Decision
The bridge may run `claude setup-token` on a server's request, for the person's
own account (`cli_auth_start.method: "token"`, revision 2 of the `cli_auth_*`
frames):

- It gives the command a pseudo-terminal of its own, without a native module:
  `script -qfec` on Linux, `script -q /dev/null` on macOS. Where neither exists
  (Windows) it answers `not_supported`, and an application offers the normal
  sign-in only.
- It relays Claude's link out and the code back, exactly as for 0029.
- It catches the key Claude prints at the end and writes it straight into the
  token file of decision 0017 (0600, through `writePrivateFile`): the file
  named by `--claude-env`, else `~/.ai-bridge/claude-token.env`, which every
  bridge without `--claude-env` reads as soon as it exists. A record beside it,
  `<token file>.meta.json` (0600), holds when the key was saved and when it ends
  (saved + 365 days, our own count: Claude does not report the end), under a
  one-way fingerprint of that key, so it never speaks for another one.
- It replaces an earlier key only after the new one was caught whole, from a
  command that ended cleanly or stayed open after printing it, so a failed renewal leaves the old key working. When Claude then reports that it is not signed in with the new key, the file is put back as it was; a status that gives no answer is asked again and never read as a refusal. Whether the file can be written is checked before the person starts (`save_failed`).
- The sign-in made last is the one in use. A key wins over Claude's own sign-in
  (checked on Claude Code 2.1.357: with both, `claude auth status` reports the
  key), so a normal sign-in empties the active slot of the token file, after
  Claude reports that it is signed in without the key and not before: a sign-in
  that fails never leaves the machine without one. Other slots stay. A key in the
  bridge's own environment cannot be removed by the bridge: a sign-in is then
  refused `environment_key` before it starts, and a sign-out removes the rest and
  answers the same.
- It reports per provider how Claude is signed in: `auth_method` (`login` or
  `token`) and, for a key, `auth_expires_at`. A machine whose only sign-in is
  the key counts as signed in.
- It can sign Claude out on request (`cli_auth_sign_out`): the key's line is
  emptied and the record removed, and `claude auth logout` ends the normal
  sign-in.

What never leaves the machine: the key, the terminal output it appeared in and
the code the terminal echoed. None of them is sent in a frame, logged, put in an
error or kept in memory after the attempt.

## Consequences
- One key per machine user (slot `default`, or the active slot of the named
  file), shared by every bridge that runs as that user. Signing in through one
  application signs in the others on the same machine too.
- `claude auth status` does not check a key against Claude (a made-up key reads
  `loggedIn: true`), so the bridge cannot tell a revoked key from a good one
  until a turn fails. It then remembers the refusal in the record, under the same
  fingerprint, and reports the machine as not signed in until the key is
  replaced, signed out or works again. A refusal of Claude's own sign-in is kept
  in memory, until Claude's credentials file changes and for 15 minutes at most:
  Claude renews that one by itself, and only a turn can make it do so. The end date is ours; the application counts a key past
  it as not signed in.
- A headless `claude -p` run does not need `hasCompletedOnboarding` (checked on
  Claude Code 2.1.352 with a fresh home: it goes straight to the API), so the
  bridge does not write `~/.claude.json`.
- A bridge with `--claude-env` keeps its own file: a sign-in through another
  bridge of the same user does not change which key it uses.
- A server can sign the machine in and out without a flag of the operator. It
  can already run turns on that sign-in, and a sign-in needs a person at
  Anthropic; a sign-out only costs signing in again.
- A terminal `claude` on the machine does not read the bridge's key file; it
  keeps its own sign-in.
- Checked on Claude Code 2.1.352 in a pseudo-terminal: it prints the link as
  text (and as an OSC 8 hyperlink) and "Paste code here if prompted", in raw
  mode. The code is written first and Enter (a carriage return) half a second later: written
  together, Claude takes them as one paste and waits for Enter forever. A code without an answer
  within 90 seconds ends as `failed`. When Claude prints the key and stays open, the key counts
  after three quiet seconds.

## Options considered
- **`node-pty`.** A native module would break `npx` installs on machines
  without a compiler.
- **Ask the person to paste the key into the web application.** The application
  would then hold a year-long Claude credential.
- **Keep the key in Claude's own credentials file.** `claude setup-token` does
  not store it there, and the bridge already reads its own file for every run.
