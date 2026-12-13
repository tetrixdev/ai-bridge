---
status: accepted
date: 2026-12-13
supersedes:
superseded_by:
revisit_when: operators want it on by default (a choice for the owner), a person needs project-scope or Codex-configured servers too, servers should be picked up without a restart, Claude Code changes where or how it keeps user-scope servers, or a web application needs to show which servers its turns get
---
# Claude Code's user-scope MCP servers can be offered as upstreams, with the operator's opt-in

## Context
A person who registered an MCP server for Claude Code (`claude mcp add -s user`)
expects a web application's chats on their machine to be able to use it. They
cannot: every turn runs with `--strict-mcp-config` and the bridge's own
`mcp.json`, on purpose (0006, docs/isolation.md). The only route in was to write
the same server a second time into an `--mcp-upstreams` file (0008), in another
shape and with every credential moved to `{"env"}` or `{"vault"}`. Several bridges
for different web applications often run under the same user on one machine, so
whatever is decided must be per bridge, never per machine.

## Decision
A bridge started with `--mcp-from-claude` (or `AI_BRIDGE_MCP_FROM_CLAUDE=1`)
reads `mcpServers` at the top of `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`
when set), user scope only, once at start, and hands them to the same
`UpstreamHub` as `--mcp-upstreams` servers (`src/mcp/claude-import.ts`). So
everything 0008 and 0012 say holds unchanged: tools reach the CLI as
`mcp__bridge__<server>__<tool>`, in `workspace` (and `native`) turns only, never
in an `isolated` or narrowed one, for every provider, and Claude subagents get
them as they get every bridge tool.

- Off by default. No frame or field turns it on.
- Entries are taken as written. Literal `env` and `headers` values are not
  refused (they already sit in Claude Code's file), but are redacted from
  everything that leaves the bridge when the name looks like a credential or the
  value is 8 characters or longer, the bare token without a `Bearer ` prefix;
  so are a credential flag's value in `args` and a url's query values and long
  path segments (`redact_literals`). None is logged. Redaction walks a result's
  string values, never its JSON text, so a redacted word cannot rewrite a key.
- An upstream tool never takes a name the bridge or the server already uses
  (`registerBridgeTools`): theirs win, for every upstream.
- Left out with a warning naming the server and the reason: `sse` and unknown
  types, `${VAR}` expansion, credentials in a url, a url without
  `"type": "http"`, `headersHelper` and Claude Code's `oauth`, a name an upstream cannot
  have, the name `bridge` (the bridge's own tools always win), and a name the
  `--mcp-upstreams` file also uses (the file wins).
- A file that is not JSON is an error in the log and the bridge starts without
  these servers: Claude Code rewrites the file constantly, and a bridge that
  refuses to start takes every chat with it.

## Consequences
- Measured on Claude Code with a real stdio server registered at user scope: the
  main turn listed and called its tools, a subagent it started listed the same
  tools, and with the flag off, or in an `isolated` turn, no tool of it was
  offered (manual run, 2026-12-13). `tests/mcp/claude-import.test.ts` covers the
  import and the redaction of literals.
- Adding or removing a server needs a bridge restart.
- No protocol change: the server sees these servers in `upstream_status` like
  any other upstream.

## Options considered
- **Let Claude load them itself** (merge them into the bridge's `mcp.json`, or
  drop `--strict-mcp-config`): Claude only, no redaction, no MCP Apps views, and
  `--strict-mcp-config` is the line docs/isolation.md draws. Rejected.
- **Project and local scope too**: those belong to one folder; a turn is not
  that project. Left out until someone needs it.
- **Codex's `~/.codex/config.toml`**: needs a TOML parser, a new dependency, for
  servers that are usually registered in both. Left out until needed.
- **On by default**: a bridge for one web application would hand that
  application every server its operator ever registered for their own CLI.
  Rejected as a default; an installer may ask.
