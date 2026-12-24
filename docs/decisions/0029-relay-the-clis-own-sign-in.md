---
status: accepted
date: 2026-12-15
supersedes:
superseded_by:
revisit_when: Anthropic's terms say otherwise about relaying its sign-in, Claude Code changes how `claude auth login` asks for the code, or another CLI needs the same
---
# Claude's own sign-in may be relayed for the person's own account

## Context
A machine whose Claude is not signed in looks ready to a web application: the first
turn fails and the person reads a general error. Signing in means a terminal on the
machine, which many people who use these applications do not have. The bridge
already relays an outside sign-in (upstream OAuth, decision 0010: link out, code
back, result). PROTOCOL.md said "Developers must NOT offer claude.ai login
integration", written for an application that would take the person's Claude
credentials itself.

## Decision
The bridge may run Claude's own sign-in on a server's request and relay it
(`hello.cli_auth`, `cli_auth_start`, `cli_auth_required`, `cli_auth_code`,
`cli_auth_result`, `cli_auth_cancel`; `src/cliauth/claude.ts`):

- It runs `claude auth login` in the bridge's own user and configuration, one
  attempt at a time, stopped after 10 minutes without a code.
- It relays Claude's link to the server and the code the person copied back
  into Claude, unchanged, and nothing else.
- It reports whether Claude is signed in (`providers[].signed_in`, from
  `claude auth status --json`), after every detection, every attempt and every
  refused turn, and every 30 seconds while nobody is signed in or once the files
  of the sign-in changed.

What is allowed: relaying Claude's own link and code for the person's own
account, started by that person (or by somebody they trust with their machine).

What is not: handling the person's password or any credential Claude stores,
sending what Claude stores over the connection, and automating any step on
Anthropic's pages. Every step there is done by the person in their own browser.

The line in PROTOCOL.md is replaced by the section "Claude: relaying a sign-in", which also says what
Anthropic's own page allows and forbids. Anthropic has not reviewed or approved this reading.

## Consequences
- The link and the code are never logged, never in an error and not kept after
  the attempt (`tests/cliauth/claude.test.ts` checks the log).
- A wrong code ends the attempt (Claude exits non-zero); the application starts a
  new one. Nothing is retried by itself.
- A bridge without this release keeps its old behaviour: an application must not
  send the frames to it and keeps telling the person to sign in on the machine.
- Checked on Claude Code 2.1.345 without a terminal: it prints "Opening browser to
  sign in", "If the browser didn't open, visit:", the link on its own line and
  "Paste code here if prompted >", and reads the code from standard input.

## Options considered
- **Keep the ban, tell people to use a terminal.** Leaves exactly the people who
  cannot open one without Claude.
- **A long-lived token pasted into the web application.** The application would
  then hold a Claude credential, which is what the old line rightly forbade.
