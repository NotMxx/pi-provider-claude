#!/usr/bin/env node
// A stand-in for the `claude` binary: the same stream-json and control protocol, including the in-process ("sdk") MCP
// server whose messages travel as control requests to the host (the extension). Responses follow a script; everything is logged.
//
// The extension passes only a few variables through, so the fake finds its files in CLAUDE_CONFIG_DIR, which it always gets.
// `script.json` there: an array of { match?: string, steps: Step[] }. The first entry whose `match` appears in the
// system prompt is used; its position is kept in `script.json.<entry>.pos`, so it continues across processes.
// Step: { text?, thinking?: {text, signature}, toolCalls?: [{name, args, callAs?}], usage?, stop?, error?, crash?, slowMs?, crashCode?, crashSignal?, repeatReport?, limit?, overage?, overageInUse?, billingDelayMs?, diagnostics?, local?, syntheticNote?, responseModel?, resultDelayMs? }
// A tool call to a name the host's tool list does not have is answered by the fake itself, as Claude Code does ("No such tool
// available"): it never reaches the host (log `mcp-skipped`). `callAs: { name?, args?, id? }` makes the call to the host with another
// name, arguments or tool_use id than the answer's tool_use block has. As Claude Code does (2.1.348), the call names its tool_use
// in `_meta["claudecode/toolUseId"]`; `id: null` leaves `_meta` out, as an older Claude Code would.
// `local` is a turn Claude Code answers itself, with no request to the API (a message it reads as one of its own commands, such
// as `/help`): as in 2.1.346, a synthetic assistant message (model `<synthetic>`) and a successful `result` with `num_turns: 0`,
// and no stream event at all. `syntheticNote` puts such a synthetic assistant message before a real answer; `responseModel` is the
// model the API's message names; `resultDelayMs` sends the turn's `result` that long after the message (a loaded machine).
// `empty` is a response the API answers with an empty message, as Claude Code 2.1.346 sees it (recorded on the real binary): message_start,
// message_delta `end_turn` with `output_tokens` 0, message_stop, no content block and no `assistant` event; then the billing report,
// a `user` event with `isSynthetic` and the text of Claude Code's nudge, and `system` status `requesting`; the next step answers the
// request that follows, in the same turn (one `result` for the turn, with `num_turns` and cumulative `usage`). The nudge goes into
// the next request as a `<system-reminder>` block of the user message before it, and the empty answer is not recorded.
// Like the real binary (2.1.346, test/conformance/slash.conformance.ts), a user message whose LAST content block is a text that
// starts with the name of one of its commands (`/help`, `/compact`, `/context`, `/clear`) is answered like a `local` step, with
// no request and without taking a step, whatever the script says; a block after it (the extension's blank text block) keeps it
// from being read as a command, and blank text blocks are dropped from what the process sends the API (`request` in the log),
// though the transcript keeps them.
// Every request starts with a `system` status `requesting`. A call to a tool the host does not have is also answered by the fake
// with a `user` event carrying the error `tool_result`, right after the call's `assistant` event, and the turn goes on to the next step.
// `ghostDelayMs` is how long Claude Code takes, after a response whose calls it answered itself, to make its next request (a loaded machine: it writes its transcript first).
// `nudgeDelayMs` is the same after an empty response: how long before Claude Code asks again by itself.
// `startDelayMs` is how long the API takes to start answering: after the request (and its `system` status) and before `message_start`.
// `diagnostics` goes out on the message as the API reports it (`{ cache_miss_reason: { type } }`), for Claude Code to pass on.
// `overage` marks the response as drawn from usage credits (Extra Usage) with `isUsingOverage` (a plan window used up);
// `overageInUse` marks it the way Anthropic reports third-party Extra Usage billing (`overageInUse`, `rateLimitType: overage`).
// The billing state goes out as a `rate_limit_event` after the message ends, and only when it changed, as Claude Code does
// (`repeatReport` sends it again as it was, which Claude Code does not do, to see how a reader treats a report read again).
// `resetsAt` adds the plan window's reset time to the billing report; `rateLimit` merges any other fields into it.
// `limit` is a rate_limit_info sent with status `rejected`, followed by an error result, as when the plan limit is reached.
// An entry may list `refuseModels`, which `set_model` refuses, and `models`, which `initialize` reports; and `exitDelayMs`, how
// long the process takes to exit once it is told to (an interrupt, or the end of its input): a slow retiring process.
// `exitAfterMessage` ends the process right after the message and its billing report (exit code `crashCode`, default 3).
// `initDelayMs` is how long `initialize` takes to answer: a slow process start.
// `mcp_status` (the control request the extension sends after a message that calls tools, to learn when the billing report is
// behind it) is answered with `{ mcpServers: [] }` as the real binary does; it comes after the billing report, which the fake writes
// with the message. An entry's `statusDelayMs` delays that answer; `statusReply: 'none'` never answers it, and `'error'` answers with an error.
// `log.jsonl` there: JSON lines of what happened. Besides the raw stdin, `tool-answer` is the host's answer to a tool call (in
// stdin order, so it can be compared with a `stdin` user message). As in Claude Code (2.1.346), a user message that arrives
// while a turn runs is queued (`queued-user`) and goes into the turn's next request (`injected-user`); one that arrives
// after that request was made is a turn of its own, answered with the next step, after the first (`late-user`).
// With `--session-id`, the session is recorded in `projects/<folder>/<id>.jsonl` there, as Claude Code does: its context
// note follows the first user message of the process, unless the resumed session already has one. The record holds what a
// resumed session held, then every user message, answer block (one entry each, with a `uuid`, which the `assistant` event
// of stream-json carries too) and tool result of the process, and `request` in the log is what the process would send the
// API at each turn: those entries as alternating messages.
// `--resume` takes a session file (a path) or, with `--fork-session`, a session id found under `projects/` in CLAUDE_CONFIG_DIR,
// and `--resume-session-at <uuid>` keeps the entries up to and including that one, as Claude Code does (2.1.346); an unknown
// session or uuid exits with code 1 and the error Claude Code prints.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const SCRIPT = join(process.env.CLAUDE_CONFIG_DIR, 'script.json');
const LOG = join(process.env.CLAUDE_CONFIG_DIR, 'log.jsonl');

const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
// The log's folder is made again when it is gone (a /claude-logout while the process runs), as Claude Code makes its own.
const log = (o) => { mkdirSync(dirname(LOG), { recursive: true }); appendFileSync(LOG, JSON.stringify({ pid: process.pid, ...o }) + '\n'); };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const parse = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const refuse = (stderr) => { log({ kind: 'spawn', args: argv, resumeId: arg('--resume'), resumeAt: arg('--resume-session-at') }); log({ kind: 'refused', stderr }); process.stderr.write(stderr); process.exit(1); };
/** The record of session `id` under `projects/`, wherever Claude Code put it. */
const findRecord = (id) => {
  const projects = join(process.env.CLAUDE_CONFIG_DIR, 'projects');
  for (const folder of existsSync(projects) ? readdirSync(projects) : []) if (existsSync(join(projects, folder, `${id}.jsonl`))) return join(projects, folder, `${id}.jsonl`);
};
let resume, resumeId, resumed = [];
if (arg('--resume')) {
  if (existsSync(arg('--resume'))) { resume = readFileSync(arg('--resume'), 'utf8'); resumed = parse(resume); }
  else {
    resumeId = arg('--resume');
    const file = findRecord(resumeId);
    if (!file) refuse(`No conversation found with session ID: ${resumeId}\n`);
    resumed = parse(readFileSync(file, 'utf8'));
    const at = arg('--resume-session-at');
    if (at) {
      const i = resumed.findIndex((e) => e.uuid === at);
      if (i < 0) refuse(`No message found with message.uuid of: ${at}\n`);
      resumed = resumed.slice(0, i + 1);
    }
  }
}
const mcpConfig = JSON.parse(arg('--mcp-config')).mcpServers;
log({ kind: 'spawn', args: argv, env: process.env, cwd: process.cwd(), resume, resumeId, resumeAt: arg('--resume-session-at'), mcpConfig });

let system = '', entry = -1, model = arg('--model'), tools = [];
const nextStep = () => {
  const posFile = `${SCRIPT}.${entry}.pos`;
  const pos = existsSync(posFile) ? Number(readFileSync(posFile, 'utf8')) : 0;
  writeFileSync(posFile, String(pos + 1));
  return script[entry].steps[pos] ?? { text: 'script exhausted' };
};
const script = JSON.parse(readFileSync(SCRIPT, 'utf8'));
const leave = () => { const ms = script[entry]?.exitDelayMs ?? 0; if (ms) setTimeout(() => process.exit(0), ms); else process.exit(0); };

// Control requests to the host, answered by control responses.
const waiting = new Map();
let reqN = 0;
const toHost = (request) => new Promise((resolve) => { const id = `cli-${++reqN}`; waiting.set(id, { resolve, request }); out({ type: 'control_request', request_id: id, request }); });
const mcp = async (method, params) => (await toHost({ subtype: 'mcp_message', server_name: 'pi', message: { jsonrpc: '2.0', id: reqN + 1, method, params } })).response.mcp_response;
const listTools = async () => { tools = (await mcp('tools/list', {})).result.tools; log({ kind: 'mcp-list', tools }); };

// Like Claude Code, MCP servers are connected before the first turn runs.
let started;
let turnActive = false;
let queued = 0;
let msgN = resumeId ? new Set(resumed.filter((e) => e.type === 'assistant').map((e) => e.message?.id)).size : 0;
// The billing state last reported by this process.
let lastInfo;
// What Claude Code says when the API's message is empty, and the requests and usage of the turn so far (one `result` for them all).
const NUDGE = '[Your previous response had no visible output. Please continue and produce a user-visible response.]';
let turnRequests = 0, turnUsage = {};
let progress = 0;
const resetTurn = () => { turnRequests = 0; turnUsage = {}; };

const COMMANDS = /^\/(help|compact|context|clear)(\s|$)/;
/** Claude Code's own answer to a command, with no request to the API: a synthetic assistant message and a `result` with no turn. */
function answerLocally(text) {
  out({ type: 'assistant', message: { id: `synthetic_${++msgN}`, type: 'message', role: 'assistant', model: '<synthetic>', stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, content: [{ type: 'text', text }] },
    parent_tool_use_id: null, local_command_source: `<local-command-stdout>${text}</local-command-stdout>`, local_command_outcome: { kind: 'unavailable_headless' } });
  out({ type: 'result', subtype: 'success', is_error: false, result: text, stop_reason: null, num_turns: 0, duration_api_ms: 0 });
}
/** The text of a user message that Claude Code reads as one of its commands: its last block, when that is a text. */
function commandOf(content) {
  const last = typeof content === 'string' ? { type: 'text', text: content } : content?.at(-1);
  const m = last?.type === 'text' && typeof last.text === 'string' ? COMMANDS.exec(last.text) : null;
  return m ? `/${m[1]} isn't available in this environment.` : undefined;
}

async function respond() {
  if (queued) { log({ kind: 'injected-user', count: queued }); queued = 0; }
  const step = nextStep();
  if (step.crash) {
    process.stderr.write(typeof step.crash === 'string' ? step.crash : 'fake crash: something broke\n');
    // `crashSignal` ends the process by that signal (it ends with no code); `crashCode` is the exit code (default 3).
    if (step.crashSignal) { process.kill(process.pid, step.crashSignal); await sleep(5_000); }
    process.exit(step.crashCode ?? 3);
  }
  if (step.limit) {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', ...step.limit } });
    out({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached' });
    return;
  }
  if (step.local !== undefined) {
    answerLocally(step.local);
    return;
  }
  out({ type: 'system', subtype: 'status', status: 'requesting', uuid: randomUUID(), session_id: arg('--session-id') });
  log({ kind: 'request', messages: requestMessages() });
  if (step.error) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: step.error }); return; }
  if (step.startDelayMs) await sleep(step.startDelayMs);
  const id = `msg_fake_${++msgN}`;
  const usage = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: step.empty ? 0 : 1, ...(step.usage ?? {}) };
  turnRequests++;
  for (const [k, v] of Object.entries(usage)) turnUsage[k] = (turnUsage[k] ?? 0) + v;
  const info = step.overageTypeOnly ? { status: 'allowed', rateLimitType: 'overage' } : step.overageInUse
    // As Claude Code reports Anthropic's third-party Extra Usage billing: the header's overageInUse, isUsingOverage false.
    ? { status: 'allowed', rateLimitType: 'overage', overageInUse: true, isUsingOverage: false }
    : { status: 'allowed', isUsingOverage: step.overage === true };
  if (step.resetsAt !== undefined) info.resetsAt = step.resetsAt; // when the plan window resets (seconds since the epoch)
  if (step.rateLimit) Object.assign(info, step.rateLimit); // more of the report as Claude Code sends it (`unifiedWindows`, `utilization`, ...)
  if (step.syntheticNote) out({ type: 'assistant', message: { id: `synthetic_${msgN}`, type: 'message', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: step.syntheticNote }] }, parent_tool_use_id: null });
  out({ type: 'stream_event', event: { type: 'message_start', message: { id, model: step.responseModel ?? model, usage: { ...usage, output_tokens: step.empty ? 0 : 1 }, ...(step.diagnostics !== undefined ? { diagnostics: step.diagnostics } : {}) } } });
  let index = 0;
  if (step.thinking) {
    out({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: step.thinking.text } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: step.thinking.signature } } });
    out({ type: 'stream_event', event: { type: 'content_block_stop', index } });
    answer(id, { type: 'thinking', thinking: step.thinking.text, signature: step.thinking.signature });
    index++;
  }
  if (step.text) {
    out({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } });
    for (const piece of step.text.match(/.{1,8}/gs)) {
      out({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } } });
      if (step.slowMs) await sleep(step.slowMs);
    }
    out({ type: 'stream_event', event: { type: 'content_block_stop', index } });
    answer(id, { type: 'text', text: step.text });
    index++;
  }
  const calls = (step.toolCalls ?? []).map((c, i) => ({ ...c, id: `toolu_fake_${msgN}_${i}` }));
  for (const c of calls) {
    out({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: c.id, name: `mcp__pi__${c.name}`, input: {} } } });
    const json = JSON.stringify(c.args);
    out({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 5) } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(5) } } });
    out({ type: 'stream_event', event: { type: 'content_block_stop', index } });
    answer(id, { type: 'tool_use', id: c.id, name: `mcp__pi__${c.name}`, input: c.args });
    // Claude Code answers a call to a tool it does not have by itself, at once: the error is in its output before the message ends.
    if (!tools.some((t) => t.name === c.name)) {
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `<tool_use_error>Error: No such tool available: mcp__pi__${c.name}</tool_use_error>`, is_error: true, tool_use_id: c.id }] }, parent_tool_use_id: null, session_id: arg('--session-id'), uuid: randomUUID() });
    }
    index++;
  }
  const stop = calls.length ? 'tool_use' : (step.stop ?? 'end_turn');
  out({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: usage.output_tokens } } });
  out({ type: 'stream_event', event: { type: 'message_stop' } });
  // As Claude Code 2.1.346 does: the billing state after the message has ended, and only when it changed.
  if (JSON.stringify(info) !== lastInfo || step.repeatReport) {
    lastInfo = JSON.stringify(info);
    // `billingDelayMs`: the report comes late (a loaded machine), after the extension stopped waiting for it.
    if (step.billingDelayMs) setTimeout(() => { out({ type: 'rate_limit_event', rate_limit_info: info }); log({ kind: 'late-billing' }); }, step.billingDelayMs);
    else out({ type: 'rate_limit_event', rate_limit_info: info });
  }
  // `exitAfterMessage`: the process exits (with `crashCode`, default 3) right after the message and its billing report, before it reads anything more.
  if (step.exitAfterMessage) process.exit(step.crashCode ?? 3);
  if (step.empty) {
    if (step.nudgeDelayMs) await sleep(step.nudgeDelayMs);
    // Claude Code asks again by itself: its nudge is a synthetic user message, merged into the user message of the next request.
    out({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: NUDGE }] }, isSynthetic: true, parent_tool_use_id: null, session_id: arg('--session-id'), uuid: randomUUID() });
    append({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${NUDGE}\n</system-reminder>` }] } });
    await respond();
    return;
  }
  if (!calls.length) {
    const result = () => out({ type: 'result', subtype: 'success', is_error: false, result: step.text ?? '', stop_reason: stop, num_turns: turnRequests, usage: { ...turnUsage } });
    if (step.resultDelayMs) setTimeout(result, step.resultDelayMs); else result();
    return;
  }
  // Like Claude Code: one MCP call at a time, in order, then the model continues on its own.
  for (const c of calls) {
    if (!tools.some((t) => t.name === c.name)) {
      if (step.ghostDelayMs) await sleep(step.ghostDelayMs);
      // Claude Code answers a call to a tool it does not have by itself, without asking the host.
      log({ kind: 'mcp-skipped', name: c.name, args: c.args });
      append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: c.id, is_error: true, content: `<tool_use_error>Error: No such tool available: mcp__pi__${c.name}</tool_use_error>` }] } });
      continue;
    }
    const toolUseId = c.callAs?.id === undefined ? c.id : c.callAs.id;
    const meta = toolUseId === null ? {} : { _meta: { 'claudecode/toolUseId': toolUseId, progressToken: ++progress } };
    const reply = await mcp('tools/call', { name: c.callAs?.name ?? c.name, arguments: c.callAs?.args ?? c.args, ...meta });
    log({ kind: 'mcp-result', name: c.callAs?.name ?? c.name, args: c.callAs?.args ?? c.args, result: reply.result });
    append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: c.id, content: (reply.result?.content ?? []).map((b) => b.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: b.mimeType, data: b.data } } : b) }] } });
  }
  await respond();
}

const recordFile = arg('--session-id') && join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-fake', `${arg('--session-id')}.jsonl`);
// The entries of the conversation so far (what a resumed session held, then this process's), chained by uuid.
const convo = resumed.filter((e) => e.type === 'user' || e.type === 'assistant');
let parentUuid = resumed.at(-1)?.uuid ?? null;
let recorded = false;
/** Records one entry of the conversation (a user message, an answer block or a tool result) and returns its uuid. */
function append(entry) {
  const full = { ...entry, uuid: randomUUID(), parentUuid, sessionId: arg('--session-id') };
  parentUuid = full.uuid;
  const first = !recorded;
  convo.push(full);
  if (!recordFile) return full.uuid;
  const lines = [];
  if (!recorded) { recorded = true; lines.push(...resumed); }
  lines.push(full);
  if (entry.type === 'user' && first && !/"type":"attachment"/.test(JSON.stringify(resumed))) {
    lines.push({ type: 'attachment', attachment: { type: 'date', date: '2026-12-13' }, rendered: [{ content: '<system-reminder>\nFake context.\n</system-reminder>' }], renderedRole: 'system', parentUuid: 'x', uuid: 'y', sessionId: arg('--session-id'), cwd: process.cwd() });
  }
  mkdirSync(join(recordFile, '..'), { recursive: true });
  appendFileSync(recordFile, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return full.uuid;
}
const record = (message) => append({ type: 'user', message });
/** One block of the answer `id`: its own entry and its own `assistant` event, both with the entry's uuid. */
function answer(id, block) {
  const message = { id, type: 'message', role: 'assistant', model, content: [block], stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn' };
  const uuid = append({ type: 'assistant', message });
  out({ type: 'assistant', uuid, message, parent_tool_use_id: null });
}
/** What the process would send the API now: the conversation as alternating messages. */
function requestMessages() {
  const messages = [];
  for (const e of convo) {
    const role = e.message.role;
    const blocks = (typeof e.message.content === 'string' ? [{ type: 'text', text: e.message.content }] : e.message.content).filter((b) => b.type !== 'text' || b.text.trim());
    if (!blocks.length) continue;
    if (messages.at(-1)?.role === role) messages.at(-1).content.push(...blocks); else messages.push({ role, content: [...blocks] });
  }
  return messages;
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_response') {
    const w = waiting.get(msg.response.request_id);
    if (w?.request.message?.method === 'tools/call') log({ kind: 'tool-answer', name: w.request.message.params.name, result: msg.response.response?.mcp_response?.result });
    w?.resolve(msg.response);
    waiting.delete(msg.response.request_id);
    return;
  }
  log({ kind: 'stdin', msg });
  if (msg.type === 'user') record(msg.message);
  const ok = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
  if (msg.type === 'control_request') {
    const r = msg.request;
    if (r.subtype === 'initialize') {
      system = (r.systemPrompt ?? []).join('\n') || (r.appendSystemPrompt ?? '');
      entry = script.findIndex((e) => !e.match || system.includes(e.match));
      log({ kind: 'initialize', system, systemPrompt: r.systemPrompt, appendSystemPrompt: r.appendSystemPrompt, sdkMcpServers: r.sdkMcpServers });
      if (script[entry].initDelayMs) await sleep(script[entry].initDelayMs);
      ok({ commands: [], models: script[entry].models ?? [] });
      started = (async () => {
        await mcp('initialize', { protocolVersion: '2025-06-18' });
        await listTools();
        out({ type: 'system', subtype: 'init', tools: tools.map((t) => `mcp__pi__${t.name}`), model });
      })();
    } else if (r.subtype === 'set_model') {
      if ((script[entry].refuseModels ?? []).includes(r.model)) out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'model not available' } });
      else { model = r.model; ok(null); }
    }
    else if (r.subtype === 'apply_flag_settings') { ok(null); }
    else if (r.subtype === 'mcp_status') {
      const reply = script[entry]?.statusReply;
      const answer = () => reply === 'error' ? out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'no status' } }) : ok({ mcpServers: [] });
      if (reply !== 'none') { if (script[entry]?.statusDelayMs) setTimeout(answer, script[entry].statusDelayMs); else answer(); }
    }
    else if (r.subtype === 'mcp_message' && r.message.method === 'notifications/tools/list_changed') { ok({ mcp_response: { jsonrpc: '2.0', result: {}, id: 0 } }); await listTools(); }
    else if (r.subtype === 'interrupt') { ok(null); leave(); }
    else out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'unsupported in fake' } });
    return;
  }
  if (msg.type === 'user') {
    if (turnActive) { queued++; log({ kind: 'queued-user' }); return; }
    const local = commandOf(msg.message.content);
    if (local !== undefined) { await started; log({ kind: 'local-command', text: local }); answerLocally(local); return; }
    turnActive = true;
    resetTurn();
    try {
      await started;
      await respond();
      while (queued) { log({ kind: 'late-user', count: queued }); queued = 0; resetTurn(); await respond(); }
    } finally { turnActive = false; }
  }
});
process.stdin.on('end', leave);
