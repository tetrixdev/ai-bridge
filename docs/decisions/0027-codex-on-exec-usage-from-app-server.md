---
status: accepted
date: 2026-12-12
supersedes:
superseded_by:
revisit_when: a chat needs Codex text token by token, mid-turn input or helper activity (only the app server has them), or `codex exec --json` loses a feature the adapter uses
---
# Codex turns run on `codex exec --json`; only usage asks `codex app-server`

## Context
Codex CLI 0.177.3 offers two ways in: `codex exec --json` (one process per
turn, NDJSON of whole items) and `codex app-server` (a JSON-RPC server with
streamed deltas, approvals, rate limits). The adapter was written for `exec`.
Checked against 0.177.3 with gpt-6.3-astra, `exec` still gives everything a
turn needs: sessions and resume, `--image`, MCP servers by `-c`, sandbox and
approval settings, tool items, usage counts. What it lacks: text deltas (each
message arrives whole), and the account's allowance.

## Decision
Turns stay on `codex exec --json`, one process per turn as for Claude, with
the prompt on stdin (`-- -`): an argument over 128 KB fails the spawn with
E2BIG, and a fresh session's system prompt plus history easily passes that. The
allowance for `usage_request` is asked of a short-lived `codex app-server`
(`account/rateLimits/read`), from the CLI's own sign-in, so the bridge never
handles an OpenAI token.

## Consequences
- A Codex answer appears per message, not word by word.
- Moving turns to the app server is a rewrite of the adapter (its own event
  model, approvals answered by the bridge); this record is where to reopen it.
