/**
 * Codex CLI Adapter
 *
 * Wraps the OpenAI Codex CLI to produce normalized stream events.
 *
 * CLI invocation (the prompt is read from stdin, `-`, never argv: see below):
 *   New session:    codex exec --json --skip-git-repo-check [-m <model>] [--image=<file>...] [-c ...] [--cd <dir>] -- -
 *   Resume session: codex exec resume <SESSION_ID> --json --skip-git-repo-check [-m <model>] [--image=<file>...] [-c ...] -- -
 *
 * Verified against Codex CLI 0.177.3 (gpt-6.3-astra, ChatGPT sign-in).
 *
 * Output format (NDJSON):
 *   {"type":"thread.started","thread_id":"..."}
 *   {"type":"turn.started"}
 *   {"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"..."}}
 *   {"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"...","phase":"final_answer"}}
 *   {"type":"item.started","item":{"id":"item_2","type":"command_execution","command":"...","status":"in_progress"}}
 *   {"type":"item.completed","item":{"id":"item_2","type":"command_execution","command":"...","aggregated_output":"...","exit_code":0,"status":"completed"}}
 *   {"type":"turn.completed","usage":{"input_tokens":...,"output_tokens":...}}
 *   {"type":"error","message":"..."}
 *   {"type":"turn.failed","error":{"message":"..."}}
 */

import { spawn } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ModelInfo } from '../protocol/types.js';
import { ProviderAdapter, createFinalizer, type ExecutionContext, type AdapterStreamEvent } from './base.js';
import { buildSpawnEnv, buildCombinedPrompt, appendStderr, formatStderrMessage, resolveSystemPrompt, joinSystemPrompt } from './env.js';
import { startTurnTimeouts, clearRequestTimeout, type TurnTimeouts } from './timeout.js';
import { buildCodexMcpArgs, CODEX_BEARER_ENV_VAR } from '../mcp/cli-config.js';
import { resumeAwareErrorCode } from './session-error.js';
import { boundArgumentText, boundArguments, safeStringify, toolResultEventData, withoutBinaryParts } from './result-text.js';
import { createLogger, isDebugEnabled } from '../utils/logger.js';
import { stopTurn, stoppedByUs } from './stop.js';
import { logIgnoredSubagentPrompt } from './subagent-prompt.js';
import { CLAUDE_EFFORT_LEVELS } from './claude-effort.js';

const log = createLogger('CodexAdapter');

/**
 * The image types `codex exec --image` takes. An attachment of one of these is
 * handed to the model as an image as well as named in the preamble, so it is
 * SEEN rather than left as a path the model would have to open with a shell
 * it may not have (the `isolated` sandbox, or a machine where codex's sandbox
 * cannot start).
 */
const CODEX_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * The levels `options.effort` takes for Codex, passed as
 * `-c model_reasoning_effort=<level>`. The same list the bridge advertises as
 * `hello.effort_levels` (it is Claude's, and every one of them is a Codex
 * level too); a model whose own list (models_cache.json) lacks the level gets
 * none, and runs at its default.
 */
const CODEX_EFFORT_LEVELS: readonly string[] = CLAUDE_EFFORT_LEVELS;

/**
 * Whether the installed codex accepts `--cd`, probed once per process.
 *
 * Setting the child's cwd is already enough to make codex work in the right
 * directory, so this is belt-and-braces: codex resolves some of its own
 * notions of "the workspace" from the flag rather than from cwd, and passing
 * both means the two agree. Older builds do not have the flag and reject it
 * outright, which would turn a working turn into a spawn failure — hence the
 * probe rather than just passing it.
 */
let codexSupportsCdPromise: Promise<boolean> | null = null;

export function probeCodexSupportsCd(): Promise<boolean> {
  if (codexSupportsCdPromise) {
    return codexSupportsCdPromise;
  }
  codexSupportsCdPromise = new Promise<boolean>((resolve) => {
    let output = '';
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    try {
      const child = spawn('codex', ['exec', '--help'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // A help probe that hangs must not hold up the turn that triggered it.
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(false);
      }, 5_000);
      child.stdout.on('data', (c: Buffer) => { output += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { output += c.toString(); });
      child.on('error', () => { clearTimeout(timer); finish(false); });
      child.on('close', () => {
        clearTimeout(timer);
        finish(/(^|\s)--cd\b/.test(output));
      });
    } catch {
      finish(false);
    }
  });
  return codexSupportsCdPromise;
}

/** Test seam — forget the cached probe result. */
export function resetCodexCdProbe(): void {
  codexSupportsCdPromise = null;
}

/** Test seam — answer the probe without running codex. */
export function setCodexCdProbe(supported: boolean): void {
  codexSupportsCdPromise = Promise.resolve(supported);
}

/**
 * A reported count, or null.
 *
 * `x as number` is a promise to the compiler, not a check: a provider sending
 * `"100"` would have had the string forwarded as if it were a count, and a
 * consumer adding it up gets string concatenation. Claude's adapter has always
 * validated; the siblings asserted.
 */
function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export class CodexAdapter extends ProviderAdapter {
  readonly providerName = 'codex';

  async execute(context: ExecutionContext, onEvent: (event: AdapterStreamEvent) => void): Promise<string | null> {
    // Every emission resets the silence clock; the wrapper goes here so no
    // call site can be missed.
    let timeouts: TurnTimeouts | null = null;
    const emit = onEvent;
    onEvent = (event: AdapterStreamEvent): void => {
      timeouts?.notice();
      emit(event);
    };
    const { request, signal, cliSessionId } = context;
    const requestId = request.request_id;
    const userMessage = request.message;

    log.info('Executing Codex request', { requestId });
    logIgnoredSubagentPrompt(request.subagent_prompt, 'codex', log);

    // Build CLI arguments
    let args: string[];

    // `-m` only when the request names a model. Absent means the CLI's own
    // default (PROTOCOL.md, options): a model named here would freeze today's
    // choice, and that is what broke — the `gpt-5.3-codex` this adapter used to
    // name is refused on a ChatGPT sign-in by Codex 0.177 ("The 'gpt-5.3-codex'
    // model is not supported when using Codex with a ChatGPT account"), so
    // every Codex chat without a model failed.
    const model = typeof request.options?.model === 'string' && request.options.model !== ''
      ? request.options.model
      : null;

    if (cliSessionId) {
      // Resume an existing session.
      // --skip-git-repo-check is required here just as on a new session:
      // without it codex refuses to run outside a trusted/git directory
      // ("Not inside a trusted directory and --skip-git-repo-check was not
      // specified."). `codex exec resume` accepts the flag.
      args = [
        'exec', 'resume', cliSessionId,
        '--json',
        '--skip-git-repo-check',
      ];
      log.debug('Resuming session', { cliSessionId });
    } else {
      // New session.
      // NOTE: do NOT pass --ephemeral here. --ephemeral runs codex "without
      // persisting session files to disk", so no rollout is written and a
      // later `codex exec resume <id>` fails with "no rollout found for
      // thread id". The bridge persists cli_session_id and resumes it on the
      // next turn, so the session MUST be persisted.
      args = [
        'exec',
        '--json',
        '--skip-git-repo-check',
      ];
    }
    if (model !== null) {
      args.push('-m', model);
    }

    // Thinking level (options.effort), when the model takes it.
    const effort = await resolveCodexEffort(request.options?.effort, model);
    if (effort !== null) {
      args.push('-c', `model_reasoning_effort=${effort}`);
    }

    // Image attachments, handed over as images (`--image`, accepted by both
    // `exec` and `exec resume`). The `=` form, one flag per file: `-i` takes
    // several values, and in the separate form it would swallow whatever
    // followed it.
    // The declared type is the server's word: only a file whose first bytes
    // are that kind of image is handed over, so a mislabelled one stays a path
    // in the preamble instead of failing the turn when codex cannot load it.
    for (const file of context.attachments ?? []) {
      if (CODEX_IMAGE_TYPES.has(file.mimeType.toLowerCase()) && await looksLikeImage(file.path)) {
        args.push(`--image=${file.path}`);
      }
    }

    // Surface the model's reasoning. Codex's `exec --json` stream only emits
    // `item.completed` items of type `reasoning` when `model_reasoning_summary`
    // is `detailed` (or `concise`). The CLI default is `auto`, which does NOT
    // surface reasoning summaries in exec/json mode — verified even at
    // `model_reasoning_effort=high` with hundreds of reasoning tokens, zero
    // reasoning items were emitted. Without this override the bridge captures
    // no `thinking` blocks for Codex. `-c` is accepted by both `codex exec`
    // and `codex exec resume`, so this applies to new and resumed sessions.
    args.push('-c', 'model_reasoning_summary=detailed');

    // Wire up the bridge's MCP server. Server-declared tools are reached
    // through that channel only — Codex's own built-in `shell` tool is left
    // at its default sandbox (read-only, no network) unless the operator
    // opted into `native` mode. sandbox_mode=read-only stops writes and
    // network, not reads: a shell command can still read any file the user
    // can (the machine-secrets store included, docs/isolation.md), and with
    // no approval_policy override the operator's ~/.codex/config.toml decides
    // whether a command needs approval.
    //
    // Note: Codex's user-level `~/.codex/AGENTS.md`, skills, and plugins
    // still load in `isolated` mode (cwd is pinned but $HOME is not). Closing
    // that residual leakage requires CODEX_HOME redirection with auth file
    // symlinking — tracked in tasks/open/cli-isolation-layer-b.md.
    if (context.mcp) {
      args.push(...buildCodexMcpArgs(context.mcp));
    }

    // Sandbox posture. Kept out of the `context.mcp` block above because it
    // has nothing to do with whether the server registered any tools — a
    // `workspace` turn with no tools still has to be able to edit and build.
    if (context.cliIsolation === 'native') {
      // Legacy escape hatch for developers running the bridge against their
      // own machine. Matches the pre-MCP behaviour: the model can run
      // shell, edit files, and execute the wrapper scripts that used to
      // back the tool plumbing. Not safe when end users can send chat
      // messages.
      args.push(
        '-c', 'sandbox_mode=danger-full-access',
        '-c', 'approval_policy=never',
      );
    } else if (context.cliIsolation === 'isolated') {
      // Stated explicitly rather than left to codex's default, for the same
      // reason Claude is given an explicit permission mode above: the default
      // is read from the OPERATOR's `~/.codex/config.toml`, so an operator who
      // set `sandbox_mode = danger-full-access` there for their own work would
      // silently hand every `isolated` turn full access to their machine. The
      // posture has to be something the bridge asserts, not something it hopes
      // the local configuration happens to agree with.
      //
      // Accepted by Codex 0.177.3. Where Codex's sandbox cannot start (an
      // Ubuntu with unprivileged user namespaces restricted and no system
      // bubblewrap), every shell command then fails, which is the safe way.
      args.push('-c', 'sandbox_mode=read-only');
    } else if (context.cliIsolation === 'workspace') {
      // `workspace-write`, explicitly NOT `danger-full-access`: codex may
      // write inside the directory it was pointed at, and reaching outside it
      // is an escalation. `approval_policy=never` is required alongside —
      // `codex exec` is headless, so anything that asks for approval waits
      // for an answer that can never arrive, and the turn hangs until the
      // request timeout kills it rather than reporting anything useful.
      //
      // This bounds codex more tightly than the equivalent Claude posture
      // does. It is still not a sandbox in any sense the README would be
      // willing to claim: the model has a shell.
      args.push(
        '-c', 'sandbox_mode=workspace-write',
        '-c', 'approval_policy=never',
      );
    }

    // Point codex at the working directory explicitly when its build supports
    // it. `--skip-git-repo-check` above is now usually unnecessary — it exists
    // because the pinned scratch cwd was not a repository, and inside a real
    // checkout it is a no-op. It is left in place because it stays correct for
    // the scratch-directory case, which is still the default.
    //
    // Fresh sessions only: `codex exec resume` takes no `--cd` (0.177.3:
    // "unexpected argument '--cd' found"), and passing it there failed every
    // resumed turn. A resumed session keeps the directory it was started in,
    // and the child's cwd is set either way.
    if (!cliSessionId && await probeCodexSupportsCd()) {
      args.push('--cd', context.workingDir);
    }

    // The prompt goes in on STDIN (`-`), never as an argument. Linux caps one
    // argument at 128 KB (MAX_ARG_STRLEN) and the spawn then dies with
    // `spawn E2BIG` before codex ever runs: a fresh session carries the whole
    // system prompt and the folded conversation history, which together pass
    // that easily. Claude has been fed by stdin for the same reason. `--`
    // first, so nothing before it (an `--image=` value) can claim the `-`.
    //
    // Codex has no dedicated --system-prompt flag, so the resolved system
    // prompt is concatenated. With no server prompt only the addendum is
    // prepended, and Codex keeps its own built-in default.
    // The bridge's lifecycle addendum joins the server's prompt here rather
    // than riding its own flag: Codex has only the one prompt. Like the system
    // prompt itself it goes only on a fresh session — a resumed Codex session
    // already holds both.
    const systemPrompt = !cliSessionId
      ? joinSystemPrompt(
          resolveSystemPrompt(request.system_prompt, context.cliIsolation),
          context.bridgeAddendum,
        )
      : null;
    const prompt = systemPrompt !== null
      ? buildCombinedPrompt(systemPrompt, userMessage)
      : userMessage;
    args.push('--', '-');

    // Codex CLI does not support max_tokens directly — log a warning only; do
    // not emit a stream error (the server has no actionable response and it
    // would confuse users who see an error before a successful reply).
    if (request.options?.max_tokens) {
      log.warn('max_tokens option specified but Codex CLI does not support it directly — ignoring', {
        max_tokens: request.options.max_tokens,
      });
    }

    // Only build the truncated arg array when debug logging is active
    if (isDebugEnabled()) {
      log.debug('Spawning codex', { args: args.map((a) => a.length > 50 ? a.substring(0, 50) + '...' : a) });
    }

    return new Promise<string | null>((resolve) => {
      let sessionId: string | null = null;
      let blockIndex = 0;
      /** Tool items whose call block went out, by Codex's item id: their tool_call_id. */
      const openToolCalls = new Map<string, string>();
      /**
       * Every call shown as started gets a result: one the turn ended under
       * (failed, stopped, timed out, crashed) is reported failed, rather than
       * left looking as if it were still running.
       */
      const closeOpenToolCalls = (): void => {
        for (const toolCallId of openToolCalls.values()) {
          for (const data of toolResultEventData(toolCallId, 'Error: the turn ended before the call finished', true)) {
            onEvent({ event: 'tool_result', data });
          }
        }
        openToolCalls.clear();
      };
      let settled = false;

      if (context.mcp) {
        log.info('Bridge MCP server registered for Codex request', {
          toolCount: context.tools.length,
        });
      }
      // Codex reads the MCP bearer token from this env var (configured by
      // buildCodexMcpArgs as bearer_token_env_var). The env var name must
      // match between the codex config and the spawn env.
      const env = buildSpawnEnv(
        context.requestId,
        context.mcp
          ? { ...context.bridgeEnv, [CODEX_BEARER_ENV_VAR]: context.mcp.bearerToken }
          : { ...context.bridgeEnv },
      );

      const child = this.spawnCli('codex', args, env, prompt, context.workingDir);

      // Enforce the server-configured request_timeout (ai-bridge#2).
      timeouts = startTurnTimeouts({
        silenceSeconds: context.silenceTimeoutSeconds,
        requestSeconds: context.requestTimeoutSeconds,
        onFire: (reason, limitSeconds) => {
          log.warn('Turn timed out — killing codex process', {
            requestId,
            reason,
            limitSeconds,
          });
          stopTurn(child, { requestId, provider: 'codex' });
        },
      });
      const timeoutTimer = { cancel: () => timeouts?.cancel() };

      // Set up abort handling
      const onAbort = () => {
        clearRequestTimeout(timeoutTimer);
        log.info('Request aborted — killing codex process', { requestId });
        stopTurn(child, { requestId, provider: 'codex' });
      };
      signal.addEventListener('abort', onAbort, { once: true });

      // Track stderr in a variable so the finalizer closure can access it.
      let stderrBuffer = '';

      const finalizer = createFinalizer({
        getTimeout: () => {
          const reason = timeouts?.reason();
          const limitSeconds = timeouts?.limit();

          return reason && limitSeconds !== null && limitSeconds !== undefined
            ? { reason, limitSeconds }
            : null;
        },
        providerName: 'codex',
        terminalEvent: 'turn.completed',
        onBeforeFinalize: closeOpenToolCalls,
        getSettled: () => settled,
        setSettled: () => { settled = true; },
        getSessionId: () => sessionId,
        getStderr: () => stderrBuffer,
        onEvent,
        resolve,
        signal,
        onAbort,
      });

      // Parse NDJSON from stdout line by line
      const rl = createInterface({ input: child.stdout });

      rl.on('line', (line) => {
        if (!line.trim()) return;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          log.debug('Skipping non-JSON line', { line: line.substring(0, 100) });
          return;
        }

        const type = parsed['type'] as string;

        // ── thread.started ─────────────────────────────────
        if (type === 'thread.started') {
          sessionId = (parsed['thread_id'] as string) ?? null;
          log.debug('Thread started', { sessionId });
          return;
        }

        // ── turn.started ───────────────────────────────────
        if (type === 'turn.started') {
          log.debug('Turn started');
          return;
        }

        // ── item.started / item.updated / item.completed ───
        if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
          const item = parsed['item'] as Record<string, unknown> | undefined;
          if (!item) return;
          const itemType = item['type'] as string;

          // A tool Codex runs: its call block goes out when it starts, so the
          // chat shows what is running while it runs; the result follows on
          // completion. A call first seen completed gets both at once.
          const tool = describeCodexToolItem(item);
          if (tool !== null) {
            if (type === 'item.updated') return;
            // Without an id a start cannot be paired with its completion:
            // such a call is shown once, whole, when it completes.
            const hasId = typeof item['id'] === 'string' && item['id'] !== '';
            if (!hasId && type === 'item.started') return;
            const itemId = hasId ? item['id'] as string : `noid_${blockIndex}`;
            let toolCallId = openToolCalls.get(itemId);
            if (toolCallId === undefined) {
              // Codex numbers items per run (`item_0`, `item_1`, ...), so the
              // same id comes back on every turn of a conversation. A consumer
              // keys calls by id across the conversation; prefixing the request
              // id keeps two turns' calls apart.
              toolCallId = `codex_${requestId}_${itemId}`;
              openToolCalls.set(itemId, toolCallId);
              onEvent({
                event: 'block_start',
                data: {
                  block_index: blockIndex,
                  block_type: 'tool_call',
                  tool_name: tool.name,
                  tool_call_id: toolCallId,
                },
              });
              onEvent({ event: 'block_delta', data: { block_index: blockIndex, content: tool.args } });
              onEvent({ event: 'block_stop', data: { block_index: blockIndex } });
              blockIndex++;
            }
            if (type !== 'item.completed') return;
            openToolCalls.delete(itemId);

            // `is_error` is passed ONLY when Codex reported a verdict — absent
            // means "not reported" and never "succeeded".
            for (const data of toolResultEventData(toolCallId, tool.result, tool.failed)) {
              onEvent({ event: 'tool_result', data });
            }
            log.info('Codex tool call surfaced', { itemType, toolName: tool.name, failed: tool.failed });
            return;
          }

          if (type !== 'item.completed') return;

          if (itemType === 'agent_message' || itemType === 'reasoning') {
            // Text response (agent_message, `phase` commentary or
            // final_answer: both are the model speaking to the person) or a
            // reasoning summary.
            const text = typeof item['text'] === 'string' ? item['text'] : '';
            if (!text) return;

            onEvent({
              event: 'block_start',
              data: { block_index: blockIndex, block_type: itemType === 'reasoning' ? 'thinking' : 'text' },
            });
            onEvent({ event: 'block_delta', data: { block_index: blockIndex, content: text } });
            onEvent({ event: 'block_stop', data: { block_index: blockIndex } });
            blockIndex++;
          } else if (itemType === 'error') {
            // An error ITEM is Codex's non-fatal kind (its SDK: "ErrorItem"):
            // a warning the turn goes on after, such as "Model metadata for
            // `x` not found. Defaulting to fallback metadata". Ending the turn
            // on one cut off a turn that then carried on and answered; a fatal
            // error arrives as `error` / `turn.failed`, handled below.
            const message = typeof item['message'] === 'string' ? item['message'] : 'Unknown Codex error';
            log.warn('Codex warning item', { message: message.substring(0, 200) });
          }
          // Other items (todo_list, and kinds a newer Codex adds) are not relayed.
          return;
        }

        // ── turn.completed ─────────────────────────────────
        if (type === 'turn.completed') {
          // Guard against duplicate done events — an error item may already
          // have settled the stream before turn.completed arrives.
          if (settled) return;

          closeOpenToolCalls();
          const usage = parsed['usage'] as Record<string, unknown> | undefined;

          onEvent({
            event: 'done',
            data: {
              usage: {
                input_tokens: numberOrNull(usage?.['input_tokens']),
                output_tokens: numberOrNull(usage?.['output_tokens']),
                // Codex says `cached_input_tokens`, and it was being dropped.
                // PROTOCOL.md is emphatic that the cache counts are not a
                // detail: a consumer shown only input and output understates a
                // resumed turn by orders of magnitude and cannot reconcile its
                // own numbers against the provider's bill.
                cache_read_input_tokens: numberOrNull(usage?.['cached_input_tokens']),
              },
            },
          });
          settled = true;
          return;
        }

        // ── turn.failed ────────────────────────────────────
        if (type === 'turn.failed') {
          // Codex writes the reason twice, as a top-level `error` and then as
          // this; the first already ended the turn, and a second error frame
          // would show the person the same failure twice.
          if (settled) return;
          // Not ours to report if we are the ones who stopped this turn: the
          // finalizer says why, with the limit when a bound fired.
          if (stoppedByUs(signal, timeouts)) return;

          closeOpenToolCalls();
          const error = parsed['error'] as Record<string, unknown> | undefined;
          const message = (error?.['message'] as string) ?? 'Codex turn failed';
          log.warn('Codex turn failed', { message: message.substring(0, 200) });

          onEvent({
            event: 'error',
            data: { code: codexErrorCode(cliSessionId, message), message },
          });

          onEvent({ event: 'done', data: {} });
          settled = true;
          return;
        }

        // ── error (top-level) ──────────────────────────────
        if (type === 'error') {
          if (settled) return;
          // See turn.failed below.
          if (stoppedByUs(signal, timeouts)) return;

          closeOpenToolCalls();
          const message = (parsed['message'] as string) ?? 'Unknown Codex error';
          log.warn('Codex error event', { message: message.substring(0, 200) });

          // Emit error + done so the server is always informed, even if
          // Codex exits with code 0 after this and no turn.failed follows.
          onEvent({
            event: 'error',
            data: { code: codexErrorCode(cliSessionId, message), message },
          });
          onEvent({ event: 'done', data: {} });
          settled = true;
          return;
        }

        // Ignore other event types (response_item with session_meta, turn_context, etc.)
        log.debug('Unhandled Codex event type', { type });
      });

      rl.on('close', finalizer.onRlClose);

      // Capture stderr for error logging (capped at 10KB)
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuffer = appendStderr(stderrBuffer, chunk.toString());
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        log.error('Failed to spawn codex', { error: err.message });
        // Provide user-friendly message for ENOENT
        const errorMessage = err.code === 'ENOENT'
          ? 'codex CLI not found. Install it or ensure it is on your PATH.'
          : `Failed to spawn codex: ${err.message}`;
        signal.removeEventListener('abort', onAbort);
        clearRequestTimeout(timeoutTimer);

        if (!settled) {
          settled = true;
          onEvent({
            event: 'error',
            data: {
              code: 'provider_spawn_error',
              message: errorMessage,
            },
          });
          onEvent({ event: 'done', data: {} });
          resolve(null);
        }
      });

      child.on('close', (code) => {
        log.debug('Codex process closed', { code, sessionId });
        clearRequestTimeout(timeoutTimer);
        finalizer.onChildClose(code);
      });
    });
  }

  async listModels(): Promise<ModelInfo[]> {
    const cache = await readCodexModelsCache();
    if (cache === null) {
      // No cache yet (codex never ran here) or an unreadable one. Nothing is
      // guessed: an empty list leaves the model to the CLI's own default, and
      // a server reads it as "no model to pick" rather than as a model that
      // may be refused (the old fallback named one a ChatGPT sign-in refuses).
      log.warn('Failed to read the Codex models cache. Run codex once to populate it.');
      return [];
    }
    const configured = await readCodexConfiguredModel();
    return cache
      .filter((m) => m.visibility !== 'hide') // Exclude hidden models like codex-auto-review
      .map((m) => ({
        id: m.slug,
        name: m.display_name ?? m.slug,
        description: m.description,
        // The model codex runs when the request names none: the operator's
        // `model` in ~/.codex/config.toml. Without one nothing is marked, since
        // the CLI's built-in choice is not written anywhere the bridge can read.
        is_default: m.slug === configured,
      }));
  }
}

/** One entry of ~/.codex/models_cache.json, as far as the bridge reads it. */
interface CodexCachedModel {
  slug: string;
  display_name?: string;
  description?: string;
  visibility?: string;
  supported_reasoning_levels?: Array<{ effort?: string }>;
}

function codexHome(): string {
  const fromEnv = process.env['CODEX_HOME'];
  return fromEnv && fromEnv !== '' ? fromEnv : join(homedir(), '.codex');
}

/** The models codex last fetched for this sign-in, or null when there is no readable cache. */
async function readCodexModelsCache(): Promise<CodexCachedModel[] | null> {
  try {
    const raw = await readFile(join(codexHome(), 'models_cache.json'), 'utf-8');
    const cache = JSON.parse(raw) as { models?: unknown };
    if (!Array.isArray(cache.models)) return null;
    return cache.models.filter(
      (m): m is CodexCachedModel => typeof m === 'object' && m !== null && typeof (m as CodexCachedModel).slug === 'string',
    );
  } catch {
    return null;
  }
}

/** `model = "..."` at the top level of ~/.codex/config.toml, or null. */
async function readCodexConfiguredModel(): Promise<string | null> {
  try {
    const raw = await readFile(join(codexHome(), 'config.toml'), 'utf-8');
    for (const line of raw.split('\n')) {
      // Top level only: the first table header ends it.
      if (/^\s*\[/.test(line)) break;
      const m = /^\s*model\s*=\s*["']([^"']+)["']/.exec(line);
      if (m) return m[1] ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The level to pass for `options.effort`, or null for none. Absent, null and
 * empty mean "not asked". A level outside CODEX_EFFORT_LEVELS, or one the
 * named model does not list in models_cache.json, is ignored (logged at
 * debug) and the turn runs at the model's default — never an error, as for
 * Claude. With no model named the configured one is checked; with none
 * configured, or no cache, the level is passed as asked.
 */
export async function resolveCodexEffort(value: unknown, model: string | null): Promise<string | null> {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !CODEX_EFFORT_LEVELS.includes(value)) {
    log.debug('Ignoring unsupported options.effort', {
      effort: typeof value === 'string' ? value.slice(0, 64) : typeof value,
    });
    return null;
  }
  // With no model named, the one the CLI will run: the operator's configured
  // model, when there is one.
  const effective = model ?? await readCodexConfiguredModel();
  if (effective !== null) {
    const entry = (await readCodexModelsCache())?.find((m) => m.slug === effective);
    const levels = entry?.supported_reasoning_levels
      ?.map((l) => l.effort)
      .filter((l): l is string => typeof l === 'string');
    if (levels && levels.length > 0 && !levels.includes(value)) {
      log.debug('Ignoring options.effort the model does not take', { effort: value, model: effective });
      return null;
    }
  }
  return value;
}

/** A tool call Codex reported, as the chat shows it. */
interface CodexToolCall {
  /** The name the server is told (`mcp__<server>__<tool>` for an MCP tool, as Claude names them). */
  name: string;
  /** The arguments as JSON text, bounded. */
  args: string;
  /** What the call returned, or an `Error: ` line. Meaningful only on completion. */
  result: string;
  /** true failed, false succeeded, undefined: Codex gave no verdict (yet). */
  failed: boolean | undefined;
}

/**
 * The tool call a Codex item stands for, or null when the item is not one.
 *
 * Read defensively: field names have moved between Codex versions
 * (server|server_name, tool|tool_name), and an item Codex adds later must not
 * break a turn. Shapes, as Codex 0.177.3 writes them:
 *   mcp_tool_call     { server, tool, arguments, result, error, status: in_progress|completed|failed }
 *   command_execution { command, aggregated_output, exit_code, status: in_progress|completed|failed|declined }
 *   file_change       { changes: [{ path, kind }], status: completed|failed }
 *   web_search        { query }
 */
export function describeCodexToolItem(item: Record<string, unknown>): CodexToolCall | null {
  const status = typeof item['status'] === 'string' ? item['status'] : undefined;
  const itemType = item['type'];

  if (itemType === 'mcp_tool_call') {
    const server = (item['server'] as string) ?? (item['server_name'] as string) ?? '';
    const toolName = (item['tool'] as string) ?? (item['tool_name'] as string) ?? '';
    const args = item['arguments'] as unknown;
    const result = item['result'] as unknown;
    const errorField = item['error'];
    // Arguments: pre-stringified or an object, bounded either way OUTSIDE the
    // ternary (inside it, the string branch once went out unbounded and a
    // 1.8 MB payload tore the connection down). The text bound is in raw
    // bytes, the ceiling the consumer measures.
    const argsContent = typeof args === 'string' ? boundArgumentText(args) : boundArguments(args ?? {});
    // Error: a string, or an object that templated as "[object Object]".
    const errorMsg = typeof errorField === 'string'
      ? errorField
      : errorField != null
        ? safeStringify(errorField, '"unserialisable error"')
        : undefined;
    // `failed` is Codex's word, `error` an older build's; reading only `error`
    // reported a failed call without an `error` field as a success.
    const failed = status === 'failed' || status === 'error' || errorMsg !== undefined;
    const succeeded = status === 'completed' && errorMsg === undefined;
    return {
      name: server !== '' ? `mcp__${server}__${toolName}` : toolName,
      args: argsContent,
      result: failed
        ? `Error: ${errorMsg ?? 'tool call failed'}`
        // An image the tool returned (tool_resolve.content) is described, not
        // forwarded: the echo goes to the server (withoutBinaryParts).
        : (typeof result === 'string' ? result : safeStringify(withoutBinaryParts(result ?? null), 'null')),
      failed: failed || succeeded ? failed : undefined,
    };
  }

  if (itemType === 'command_execution') {
    const command = typeof item['command'] === 'string' ? item['command'] : '';
    const output = typeof item['aggregated_output'] === 'string' ? item['aggregated_output'] : '';
    const exitCode = typeof item['exit_code'] === 'number' ? item['exit_code'] : null;
    const failed = status === 'failed' || status === 'declined' || (exitCode !== null && exitCode !== 0);
    const succeeded = status === 'completed' && (exitCode === null || exitCode === 0);
    return {
      // Named as Claude's shell tool is, so a consumer that titles a shell
      // call ("Ran ...") does so for Codex too.
      name: 'Bash',
      args: boundArguments({ command }),
      result: failed && output === ''
        ? `Error: ${status === 'declined' ? 'the command was not allowed' : `the command failed${exitCode !== null ? ` (exit ${exitCode})` : ''}`}`
        : output,
      failed: failed || succeeded ? failed : undefined,
    };
  }

  if (itemType === 'file_change') {
    const changes = Array.isArray(item['changes']) ? item['changes'] as Array<Record<string, unknown>> : [];
    const lines = changes.map((c) => `${String(c['kind'] ?? 'update')} ${String(c['path'] ?? '')}`);
    const first = changes[0]?.['path'];
    return {
      name: 'apply_patch',
      args: boundArguments({ ...(typeof first === 'string' ? { path: first } : {}), changes }),
      result: status === 'failed' ? `Error: the change was not applied\n${lines.join('\n')}` : lines.join('\n'),
      failed: status === 'failed' ? true : status === 'completed' ? false : undefined,
    };
  }

  if (itemType === 'web_search') {
    const query = typeof item['query'] === 'string' ? item['query'] : '';
    return { name: 'WebSearch', args: boundArguments({ query }), result: '', failed: undefined };
  }

  return null;
}

/**
 * The error code for a fatal Codex error. A spent allowance is `rate_limited`
 * (PROTOCOL.md, error codes), so a consumer can tell "come back later or top
 * up" from a fault; the message stays Codex's own words, which say which.
 * Seen on Codex 0.177.3: "Your workspace is out of credits. Ask your workspace
 * owner to refill in order to continue." and "You've hit your usage limit".
 * Narrow on purpose: a local failure that merely mentions a quota (a full
 * disk's "Disk quota exceeded") must stay a fault, not "try later".
 * Everything else is classified as before (session_lost on a lost resume).
 */
export function codexErrorCode(
  cliSessionId: string | null,
  message: string,
): 'rate_limited' | 'session_lost' | 'provider_error' {
  if (/out of credits|hit your usage limit|usage limit (reached|exceeded)|rate limit(ed)? (reached|exceeded)|too many requests|insufficient_quota|status:? 429/i.test(message)) {
    return 'rate_limited';
  }
  return resumeAwareErrorCode(cliSessionId, message);
}

/** Whether the file starts like a PNG, JPEG, GIF or WebP image. */
export async function looksLikeImage(path: string): Promise<boolean> {
  try {
    const handle = await open(path, 'r');
    try {
      const head = Buffer.alloc(12);
      const { bytesRead } = await handle.read(head, 0, 12, 0);
      const b = head.subarray(0, bytesRead);
      return (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
        || (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
        || (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1')))
        || (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP');
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}
