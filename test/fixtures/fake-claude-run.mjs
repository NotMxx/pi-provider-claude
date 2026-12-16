#!/usr/bin/env node
// A stand-in `claude` for the web tools' one-shot runner (src/web/run.ts), from sottile-plugin-claude. It records its arguments, environment, folder and stdin into
// `record.json` next to itself, then behaves as the `mode` file next to itself says. Tests copy it into a scratch
// folder, so each copy has its own record and mode.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname;
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  writeFileSync(join(here, 'record.json'), JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), input }));
  appendFileSync(join(here, 'starts.log'), '.'); // one mark per start, whatever the other runs record
  const mode = readFileSync(join(here, 'mode'), 'utf8');
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  if (mode === 'hang') return setTimeout(() => {}, 60_000);
  out({ type: 'system', subtype: 'init' });
  const rateLimit = (info) => out({ type: 'rate_limit_event', rate_limit_info: info });
  // Uses the tool it was allowed (`--tools`), as the real one does when asked to search or fetch.
  const argv = process.argv.slice(2);
  const allowed = argv[argv.indexOf('--tools') + 1];
  const useTool = () => { if (allowed) out({ type: 'assistant', message: { content: [{ type: 'server_tool_use', name: allowed, input: {} }] } }); };
  if (mode === 'search-results') {
    useTool();
    return out({ type: 'result', is_error: false, result: `Results:\n${JSON.stringify([{ title: 'Node.js 24', url: 'https://nodejs.org/24', snippet: 'LTS' }])}`, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 } });
  }
  // As Claude Code reports a run's tokens on its result event.
  const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 7, server_tool_use: { web_search_requests: 1 } };
  // `cache_creation` is how Claude Code 2.1.348 splits the cache write by lifetime on its result event (checked on the real binary).
  if (mode === 'fetched-1h') { useTool(); return out({ type: 'result', is_error: false, result: 'the page text', usage: { ...usage, cache_creation: { ephemeral_1h_input_tokens: 4, ephemeral_5m_input_tokens: 3 } } }); }
  if (mode === 'fetched') { useTool(); return out({ type: 'result', is_error: false, result: 'the page text', usage }); }
  // Billed to Extra Usage as Claude Code reports Anthropic's third-party billing, then (after a pause) an answer.
  if (mode === 'billed' || mode === 'billed-hang' || mode === 'billed-crash' || mode === 'billed-resets') {
    // `billed-resets` also reports when the plan window resets: 2100-01-01T00:00:00Z, in seconds.
    rateLimit({ status: 'allowed', rateLimitType: 'overage', overageInUse: true, isUsingOverage: false, ...(mode === 'billed-resets' ? { resetsAt: 4102444800 } : {}) });
    if (mode === 'billed-hang') return setTimeout(() => {}, 60_000);
    if (mode === 'billed-crash') process.exit(3);
    useTool();
    return setTimeout(() => out({ type: 'result', is_error: false, result: 'the answer' }), 300);
  }
  // The plan windows as Claude Code 2.1.348 reports them: `unifiedWindows`, utilization as a fraction, resets in seconds.
  if (mode === 'usage') {
    rateLimit({ status: 'allowed', resetsAt: 1797392400, rateLimitType: 'five_hour', isUsingOverage: false, unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1797392400, status: 'allowed' } } });
    useTool();
    return out({ type: 'result', is_error: false, result: 'the answer' });
  }
  // The usage scope a turn on another model reports under `others` (Claude Code 2.1.348): 60% used, the reset in seconds.
  if (mode === 'usage-scopes') {
    rateLimit({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1797392400, unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1797392400, status: 'allowed' } },
      usageScopes: { others: { '264d05e766ec': { utilization: 0.6, resets_at: 1797494400, at_limit: false } } } });
    useTool();
    return out({ type: 'result', is_error: false, result: 'the answer' });
  }
  if (mode === 'plan') {
    rateLimit({ status: 'allowed', isUsingOverage: false });
    useTool();
    return out({ type: 'result', is_error: false, result: 'the answer' });
  }
  if (mode === 'rejected') {
    rateLimit({ status: 'rejected', rateLimitType: 'five_hour' });
    return out({ type: 'result', is_error: true, subtype: 'success', result: 'Claude AI usage limit reached' });
  }
  if (mode === 'rejected-resets') {
    // The plan limit reached, with the window's reset (2100-01-01T00:00:00Z, in seconds).
    rateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 4102444800 });
    return out({ type: 'result', is_error: true, subtype: 'success', result: 'Claude AI usage limit reached' });
  }
  // What Claude Code answers when there is no sign-in: a result error whose subtype still says `success`.
  if (mode === 'not-logged-in') return out({ type: 'result', is_error: true, subtype: 'success', result: 'Not logged in · Please run /login' });
  if (mode === 'other-failure') return out({ type: 'result', is_error: true, subtype: 'success', result: 'Something else went wrong' });
  if (mode === 'classified') return out({ type: 'result', is_error: true, subtype: 'success', result: 'Third-party apps now draw from your extra usage.' });
  if (mode === 'limit') return out({ type: 'result', is_error: true, subtype: 'success', result: 'Claude AI usage limit reached' });
  // A run that was billed its tokens and then failed: Claude Code reports the usage on the result event of an error too.
  if (mode === 'error-usage') return out({ type: 'result', is_error: true, subtype: 'error_during_execution', result: 'something broke', usage });
  if (mode === 'rejected-usage') {
    rateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 4102444800 });
    return out({ type: 'result', is_error: true, subtype: 'success', result: 'Claude AI usage limit reached', usage });
  }
  if (mode === 'no-tool-usage') return out({ type: 'result', is_error: false, result: 'from memory', usage }); // answers without using the tool
  if (mode === 'error') return out({ type: 'result', is_error: true, subtype: 'error_during_execution', result: 'something broke' });
  if (mode === 'searched') {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: {} }] } });
    return out({ type: 'result', is_error: false, result: 'found' });
  }
  if (mode === 'crash') { process.stderr.write('boom'); process.exit(3); }
  if (mode === 'partial-limit') { process.stdout.write('not json'); process.stderr.write('Rate limit exceeded'); process.exit(1); }
  if (mode === 'flood') {
    const line = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(64 * 1024) }] } })}\n`;
    for (let i = 0; i < 64; i++) process.stdout.write(line);
    return setTimeout(() => {}, 60_000);
  }
  if (mode === 'helper') {
    const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
    writeFileSync(join(here, 'helper.pid'), String(helper.pid));
    return setTimeout(() => {}, 60_000);
  }
  out({ type: 'result', is_error: false, result: 'the answer' });
});
