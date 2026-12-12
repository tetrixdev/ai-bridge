/**
 * The pieces every manual end-to-end script shares: a fake server, a real
 * bridge process, and a turn's frames as the server saw them. See README.md.
 */

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws');

export const WITH_CLI = process.argv.includes('--with-cli');
/** 240x160 PNG: a red triangle left, a blue square right, "K7" in black below. */
export const SHAPES_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAPAAAACgCAIAAAC9uXYyAAAELUlEQVR4nO3dy3EiURBEUYzAiPHfHvmiWWgiRhKfoqtfk51Z90YtCWiSs+fySRTURf0ARCsDNEUFaIoK0BQVoCkqQFNUgKaoAE1RAZqiAjRFBWiKCtAUFaApKkBTVJagP65X9SPQSXMFjWm6mx/oL82AprsZg8Y03WYG+rtmQNNt3qCHmL7++Zh27a2cQN9qBnTqtbeyBz3BtJwXoNf3SDOgI6+9VQLoeNNyXoBe3HPNgM679lYhoLNNy3kBemWvaAZ02LW3ygEdbFrOC9DLel0zoJOuvVUU6FTTcl6AXtNWzYCOufZWaaAjTct5AXpBPc2Azrj2VoGg80zLeQF6b3s0Azrg2ltlgg4zLecF6F3t1wxo92tvFQs6ybScF6D7rdIMaOtrb5UMOsa0nBegm63VDGjfa28VDjrDtJwXoDsdoRnQptfeKh90gGk5L0Bv7jjNgHa89lYjQLublvMC9LaO1gxou2tvNQW0tWk5L0Bv6D2aAe117a0GgfY1LecF6Fd7p2ZAG117q1mgTU3LeQH6pd6vGdAu195qHGhH03JegK5TaQa0xbW3mgjazrScF6CLtJoBff5rbzUUtJdpOS9AP0tOGdDnv/ZWc0EbmZbzAvTD5IgBbXHtrUaDdjEt5wXo+8n5Atrl2ltNB21hWs4L0HeSwwW00bW3ArSBaTkvQP9OThbQXtfeCtAGpuW8AP0jOVZA2117K0AbmJbzAvT/5EwB7XjtrQBtYFrOC9D/kgMFtOm1twK0gWk5L0B/mmoG9EmuvRWgDUzLeQHaWDOgz3DtrQBtYFrOazpoOUdAu197K0AbmJbzGg1aDhHQAdfeCtAGpuW85oKWEwR0xrW3ArSBaTmvoaDl+AAdc+2tAG1gWs5rImg5O0AnXXsrQBuYlvMaB1oODtBh194K0Aam5bxmgZZTA3TetbcCtIFpOa9BoOXIAB157a0AbWBazmsKaDkvQKdeeytAG5iW8xoBWg4L0MHX3grQBqblvPJBy0kBOvvaWwHawLScVzhoOaYzXHtxOjRAYzqqzaDljM5zx/witCtAYzqqbaDlgM52h/0u1Ozd//VNdGiApqgATVEBmqICNEUFaIoK0BQVoCkqQFNUgKaoAE1RAZqiAjRFBWiKCtBFl2+tev1lR0u/XGAMVARorxioCNBeMVARoL1ioKKtQFXPQF8xUBGgvWKgIkB7xUBFgPaKgYoeYQLxOWOsIkB7xVhFgPaKsYoA7RVjFV0edPRnHfH+E2K4IkB7xXBFgPaK4YoA7RXDFT1CtgofiNfGiEWA9ooRiwDtFSMWAdorRix6BdwelIBeGyMWAdorRiwCtFeMWARorxixaCu4o19Pz2PEIkB7xYhFgPaKEYsA7RUjUlSApqgATVEBmqICNEUFaIoK0BQVoCkqQFNUgKaoAE1RAZqi+gvIkNhYcWcjZQAAAABJRU5ErkJggg==';
const BRIDGE = new URL('../../dist/cli.js', import.meta.url).pathname;

if (!existsSync(BRIDGE)) {
  console.error('dist/cli.js is missing — run `npm run build` first.');
  process.exit(1);
}

export const counts = { passed: 0, failed: 0 };

export function check(name, ok, detail = '') {
  if (ok) {
    counts.passed++;
    console.log(`  PASS  ${name}`);
  } else {
    counts.failed++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`);
  }
}

/**
 * Run one turn against a real bridge process and collect what the server saw.
 *
 * `isolation` of 'omit' leaves `cli_isolation` off the welcome entirely, which
 * is how a server predating this feature behaves.
 */
export async function turn({ isolation = 'workspace', request, args = [], assets = {}, tools = [], toolResult = null, toolContent = null, silenceTimeout = null, timeoutMs = 120_000, afterRequest = null, until = null }) {
  const frames = [];
  let requestSentAt = 0;
  let advertised = null;
  let toolCalled = false;

  const http = createServer((req, res) => {
    const body = assets[(req.url ?? '').split('?')[0]];
    if (!body) return void res.writeHead(404).end('no');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(body);
  });
  const wss = new WebSocketServer({ server: http });

  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  const port = http.address().port;
  const origin = `http://127.0.0.1:${port}`;

  const bridgeLog = [];
  const child = spawn(process.execPath, [
    BRIDGE, '--server', `ws://127.0.0.1:${port}`, '--token', 'manual-e2e',
    '--api', origin, ...args,
  ]);
  child.stdout.on('data', (c) => bridgeLog.push(c.toString()));
  child.stderr.on('data', (c) => bridgeLog.push(c.toString()));

  const done = new Promise((resolve) => {
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        msg.__at = Date.now();
        frames.push(msg);

        if (msg.type === 'hello') {
          advertised = msg.workspaces ?? [];
          ws.send(JSON.stringify({
            type: 'welcome',
            session_id: 'manual-e2e',
            tools,
            config: {
              heartbeat_interval: 30,
              request_timeout: 86400,
              silence_timeout: silenceTimeout ?? 900,
            },
            ...(isolation === 'omit' ? {} : { cli_isolation: isolation }),
          }));
          if (request) {
            // The port is only known now, so callers write __ORIGIN__.
            requestSentAt = Date.now();
            ws.send(JSON.stringify(request).replaceAll('__ORIGIN__', origin));
            // More frames for the same connection (a cancel, a usage_request).
            if (afterRequest) afterRequest((frame) => ws.send(JSON.stringify(frame)));
          } else if (afterRequest) {
            afterRequest((frame) => ws.send(JSON.stringify(frame)));
          } else {
            setTimeout(resolve, 400);
          }
        }
        if (msg.type === 'tool_call') {
          toolCalled = true;
          ws.send(JSON.stringify({
            type: 'tool_resolve', request_id: msg.request_id,
            tool_call_id: msg.tool_call_id,
            result: toolResult ?? 'Jasper Bauer — Director, badge 4471',
            ...(toolContent ? { content: toolContent } : {}),
          }));
        }
        if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
        if (until ? until(msg) : (msg.type === 'stream' && msg.event === 'done')) setTimeout(resolve, 200);
      });
    });
  });

  const timer = setTimeout(() => undefined, timeoutMs);
  await Promise.race([done, new Promise((r) => setTimeout(r, timeoutMs))]);
  clearTimeout(timer);

  child.kill();
  wss.close();
  await new Promise((r) => http.close(r));

  const stream = frames.filter((f) => f.type === 'stream');
  return {
    frames,
    advertised,
    toolCalled,
    log: bridgeLog.join(''),
    errorCode: stream.find((f) => f.event === 'error')?.data?.code ?? null,
    errorMessage: stream.find((f) => f.event === 'error')?.data?.message ?? null,
    sawDone: stream.some((f) => f.event === 'done'),
    spawned: /Executing (Claude|Codex|Gemini) request/.test(bridgeLog.join('')),
    text: stream.filter((f) => f.event === 'block_delta').map((f) => f.data.content).join(''),
    // What the server was told about the tools that ran on this machine.
    toolBlocks: stream.filter((f) => f.event === 'block_start' && f.data.block_type === 'tool_call')
      .map((f) => ({ name: f.data.tool_name, id: f.data.tool_call_id })),
    toolResults: stream.filter((f) => f.event === 'tool_result').map((f) => f.data),
    doneData: stream.find((f) => f.event === 'done')?.data ?? null,
    // The longest the bridge said NOTHING. This is the quantity the silence
    // bound measures, so it is the only way to check the bound against a real
    // turn rather than against an assumption about one.
    // Counted from when the REQUEST went out, not from the first frame. Starting
    // at the first frame misses the longest silence a turn can have — the one
    // before it says anything at all — and makes a one-frame turn report zero.
    maxSilenceMs: stream.reduce(
      (max, f, i) => Math.max(max, (f.__at ?? 0) - (i === 0 ? requestSentAt : (stream[i - 1].__at ?? 0))),
      0,
    ),
    // Every stream frame, verbatim, so a run can be replayed through the OTHER
    // implementation. Every other check here reads the bridge's output with the
    // bridge's own eyes; this is the only way to see whether the server can
    // actually make sense of a real turn.
    rawStream: stream.map((f) => ({ event: f.event, data: f.data })),
    // Arrival times of the text deltas, relative to the first stream frame.
    // Counting deltas alone cannot tell streaming apart from a CLI that
    // buffered the whole answer and flushed it in pieces at the end.
    textDeltaTimes: (() => {
      const textBlocks = new Set(stream.filter((f) => f.event === 'block_start'
        && (f.data.block_type ?? 'text') === 'text').map((f) => f.data.block_index));
      const first = stream[0]?.__at ?? 0;
      return stream
        .filter((f) => f.event === 'block_delta' && textBlocks.has(f.data.block_index))
        .map((f) => f.__at - first);
    })(),
    turnMs: stream.length ? (stream.at(-1).__at - stream[0].__at) : 0,
  };
}

export function aiRequest(extra = {}) {
  return {
    type: 'ai_request',
    request_id: `manual_${Math.random().toString(36).slice(2, 8)}`,
    conversation_id: 'manual-conv',
    provider: 'claude',
    message: 'hello',
    system_prompt: null,
    options: {},
    cli_session_id: null,
    ...extra,
  };
}

