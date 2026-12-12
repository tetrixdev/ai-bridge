#!/usr/bin/env node
/**
 * End-to-end checks of the Codex provider: the built bridge, a fake server,
 * and the real `codex` on PATH, signed in. Not part of `npm test`; see
 * README.md in this directory. Run from the repo root after `npm run build`.
 *
 *   node tests/manual/codex.mjs                      # spends no tokens
 *   node tests/manual/codex.mjs --with-cli           # also real turns
 *   CODEX_E2E_MODEL=gpt-6.2-sol node tests/manual/codex.mjs --with-cli
 *
 * Without --with-cli it still starts Codex once, with a 200 KB prompt: either
 * the turn runs, or Codex refuses for a spent allowance, which is then checked
 * to arrive as `rate_limited`. Either way the prompt reached Codex.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WITH_CLI, SHAPES_PNG, counts, check, turn, aiRequest } from './harness.mjs';

const MODEL = process.env['CODEX_E2E_MODEL'] ?? 'gpt-6.3-astra';
const LIMIT = /out of credits|usage limit|rate limit/i;

/** A Codex ai_request. */
const codex = (extra = {}) => aiRequest({ provider: 'codex', options: { model: MODEL }, ...extra });

/** The turn ran out of allowance: say so instead of failing the check it was for. */
function spent(r) {
  if (r.errorCode === 'rate_limited' && LIMIT.test(r.errorMessage ?? '')) {
    console.log(`  SKIP  (Codex refused: ${r.errorMessage})`);
    return true;
  }
  return false;
}

console.log(`\nCodex, model ${MODEL}: no tokens\n`);

let r = await turn({ request: null });
const hello = r.frames.find((f) => f.type === 'hello');
const codexCap = hello?.providers?.find((p) => p.name === 'codex');
check('hello reports codex', codexCap?.available === true, JSON.stringify(codexCap ?? null).slice(0, 200));
check(`...with ${MODEL} among its models`, (codexCap?.models ?? []).some((m) => m.id === MODEL),
  `models: ${(codexCap?.models ?? []).map((m) => m.id).join(', ')}`);
check('...and effort levels for options.effort', (hello?.effort_levels ?? []).includes('high'));

r = await turn({
  request: null,
  afterRequest: (send) => send({ type: 'usage_request', id: 'u1', provider: 'codex' }),
  until: (m) => m.type === 'usage_result',
  timeoutMs: 30_000,
});
const usage = r.frames.find((f) => f.type === 'usage_result');
check('usage_request for codex is answered with its windows',
  usage?.ok === true && usage.limits.some((l) => l.label === 'Current session'),
  JSON.stringify(usage ?? null).slice(0, 300));

// 200 KB of system prompt plus history: one argument that size fails the
// spawn with E2BIG. Sent on stdin it reaches Codex.
const big = 'Background, to ignore. '.repeat(9_000);
r = await turn({
  request: codex({
    system_prompt: big,
    history: [{ role: 'user', content: 'My favourite colour is teal.' }, { role: 'assistant', content: 'Noted.' }],
    message: 'What is my favourite colour? One word.',
  }),
  isolation: 'isolated',
  timeoutMs: 300_000,
});
check('a 200 KB prompt reaches Codex (no spawn failure)',
  r.spawned && r.errorCode !== 'provider_spawn_error' && !/E2BIG/.test(r.errorMessage ?? '') && r.sawDone,
  `code ${r.errorCode}: ${r.errorMessage}`);
if (r.errorCode === 'rate_limited') {
  check('...a spent allowance comes back as rate_limited, in Codex\'s words', LIMIT.test(r.errorMessage ?? ''), r.errorMessage);
} else {
  check('...and the history in it is read', /teal/i.test(r.text), `said: ${r.text.slice(0, 200)}`);
}

if (!WITH_CLI) {
  console.log('\nSkipping the provider turns. Pass --with-cli to run them.\n');
} else {
  console.log('\nReal Codex turns: these spend tokens\n');

  // A plain turn, then a resume of it.
  r = await turn({ request: codex({ message: 'Remember the word PELICAN-42. Reply with just: ok.' }), isolation: 'isolated', timeoutMs: 300_000 });
  if (!spent(r)) {
    const session = r.doneData?.cli_session_id;
    check('a plain turn answers and names its session', r.text.length > 0 && typeof session === 'string',
      `said ${r.text.slice(0, 80)}; done ${JSON.stringify(r.doneData).slice(0, 200)}`);
    check('...and reports its token counts', typeof r.doneData?.usage?.input_tokens === 'number', JSON.stringify(r.doneData?.usage));
    r = await turn({ request: codex({ cli_session_id: session, message: 'Which word did I ask you to remember? Just the word.' }), isolation: 'isolated', timeoutMs: 300_000 });
    if (!spent(r)) check('a resumed turn remembers it', r.text.includes('PELICAN-42'), `said: ${r.text.slice(0, 200)}`);
  }

  // No model named: the CLI's own default.
  r = await turn({ request: aiRequest({ provider: 'codex', message: 'Reply with just: ok.' }), isolation: 'isolated', timeoutMs: 300_000 });
  if (!spent(r)) check('a turn with no model runs on the CLI default', /ok/i.test(r.text) && !r.errorCode, `${r.errorCode}: ${r.errorMessage ?? r.text.slice(0, 100)}`);

  // Effort.
  r = await turn({ request: codex({ message: 'Reply with just: ok.', options: { model: MODEL, effort: 'xhigh' } }), isolation: 'isolated', timeoutMs: 300_000 });
  if (!spent(r)) check('options.effort xhigh is accepted', /ok/i.test(r.text) && !r.errorCode, `${r.errorCode}: ${r.errorMessage ?? r.text.slice(0, 100)}`);

  // A server tool through the bridge's MCP server.
  r = await turn({
    isolation: 'isolated',
    tools: [{
      name: 'company_directory',
      description: 'Look up an employee by name. The ONLY way to get this information.',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    }],
    request: codex({ message: 'Use the company_directory tool to look up "Jasper". Report what it returns.' }),
    timeoutMs: 300_000,
  });
  if (!spent(r)) {
    check('a server tool is called and its answer used', r.toolCalled && /4471|Director/.test(r.text),
      `called=${r.toolCalled}, said: ${r.text.slice(0, 160)}`);
    check('...and shown as mcp__bridge__company_directory', r.toolBlocks.some((t) => t.name === 'mcp__bridge__company_directory'),
      JSON.stringify(r.toolBlocks));
  }

  // An image attachment, handed over with --image.
  const png = Buffer.from(SHAPES_PNG, 'base64');
  r = await turn({
    isolation: 'isolated',
    request: codex({
      message: 'Which shapes and colours does the attached picture show, and which characters are written in it? If you got no picture, say NO IMAGE.',
      attachments: [{ id: 'img1', name: 'shapes.png', mime_type: 'image/png', size: png.byteLength,
        sha256: createHash('sha256').update(png).digest('hex'), url: '__ORIGIN__/img' }],
    }),
    assets: { '/img': png },
    timeoutMs: 300_000,
  });
  if (!spent(r)) {
    check('an attached image is seen', /triangle/i.test(r.text) && /square/i.test(r.text) && r.text.includes('K7'),
      `said: ${r.text.slice(0, 200)}`);
  }

  // A server tool answering with an image (tool_resolve.content).
  r = await turn({
    isolation: 'isolated',
    tools: [{ name: 'show_picture', description: 'Shows you a picture. Takes no arguments.', parameters: { type: 'object', properties: {} } }],
    toolResult: 'Here is the picture.\n[image: image/png, 1 KB]',
    toolContent: [{ type: 'text', text: 'Here is the picture.' }, { type: 'image', mimeType: 'image/png', data: SHAPES_PNG }],
    request: codex({ message: 'Call show_picture once, then say which shapes and colours it shows, and what characters are written in it. If you got no picture, say NO IMAGE.' }),
    timeoutMs: 300_000,
  });
  if (!spent(r)) {
    check('a server tool\'s image is seen', r.toolCalled && /triangle/i.test(r.text) && r.text.includes('K7'),
      `called=${r.toolCalled}, said: ${r.text.slice(0, 200)}`);
  }

  // Codex's own shell, in a workspace.
  const dir = mkdtempSync(join(tmpdir(), 'codex-e2e-'));
  writeFileSync(join(dir, 'README.md'), 'codex e2e\n');
  r = await turn({
    isolation: 'workspace',
    args: ['--allow-dir', dir],
    request: codex({ working_dir: dir, message: 'Run the shell command `echo alpha` and then reply with just: done.' }),
    timeoutMs: 300_000,
  });
  if (!spent(r)) {
    check('a shell command reaches the server as a Bash call', r.toolBlocks.some((t) => t.name === 'Bash'), JSON.stringify(r.toolBlocks));
    check('...with its output (needs a working Codex sandbox on this machine)',
      r.toolResults.some((x) => String(x.result).includes('alpha')), JSON.stringify(r.toolResults).slice(0, 300));
  }

  // Stop: cancel a long turn after a few seconds.
  let cancelledAt = 0;
  r = await turn({
    isolation: 'isolated',
    request: codex({ request_id: 'manual_cancel', message: 'Count slowly from 1 to 500, one number per line, thinking about each.' }),
    afterRequest: (send) => setTimeout(() => { cancelledAt = Date.now(); send({ type: 'cancel', request_id: 'manual_cancel' }); }, 8_000),
    timeoutMs: 120_000,
  });
  const doneAt = r.frames.find((f) => f.type === 'stream' && f.event === 'done')?.__at ?? 0;
  check('a cancel stops the turn within 15 s', r.sawDone && doneAt - cancelledAt < 15_000, `done ${doneAt - cancelledAt} ms after cancel`);
}

console.log(`\n${counts.passed} passed, ${counts.failed} failed\n`);
process.exit(counts.failed === 0 ? 0 : 1);
