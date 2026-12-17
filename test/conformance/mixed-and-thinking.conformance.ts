// Two responses of the API the extension has not met in the wild, checked on the real pinned binary against the scripted
// API: (1) one response with a call to a pi tool and a call to a tool Claude Code does not have (the one
// case that could hang a turn: the provider stops waiting for pi's call if Claude Code is seen to go on by itself), and (2)
// a first response with only a thinking block. The process cases record what Claude Code does event by event; the service
// cases drive the extension's own service as pi would and check what pi gets.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { normalizeContext, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService, type ClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { startMockApi, type Captured, type MockApi, type Reply } from './mock-api.ts';
import { READ_NOTE, start, type Started } from './native.ts';

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'allow', webTools: true, contextWindow: '400k' };
const MODEL = claudeModel('claude-sonnet-5-5')!;
const SYSTEM = 'You are pi, a coding agent. MIXED-THINKING-SYSTEM-MARKER';
const TOOL = { name: 'read_note', description: 'Read a note by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };
const NUDGE = 'no visible output';
const MISSING = 'No such tool available';

let api: MockApi;
let binary: string;
const roots: string[] = [];
const services: ClaudeService[] = [];
const processes: Started[] = [];

before(async () => {
  binary = await pinnedBinary();
  sealNetwork();
  api = await startMockApi();
});
after(async () => {
  await Promise.all(processes.map((p) => p.proc.stop()));
  await Promise.all(services.map((s) => s.close()));
  await api?.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const lastUser = (body: any): string => JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content ?? '');
const since = (from: number): Captured[] => api.requests.slice(from);
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });

const PI_CALL = { type: 'tool_use', id: 'toolu_mixed_pi', name: 'mcp__pi__read_note', input: { name: 'groceries' } } as const;
const MISSING_CALL = { type: 'tool_use', id: 'toolu_mixed_missing', name: 'mcp__pi__NoSuchTool', input: { x: 1 } } as const;
const THINKING = { type: 'thinking', thinking: 'Hmm, nothing to say yet.', signature: 'SIG-THINKING-ONLY' } as const;

/** One response with both calls, in the order given; the response after the results is text. */
function mixed(order: 'pi first' | 'missing first') {
  return (req: Captured): Reply => lastUser(req.body).includes('tool_result')
    ? { blocks: [{ type: 'text', text: 'Both calls answered.' }] }
    : { blocks: order === 'pi first' ? [PI_CALL, MISSING_CALL] : [MISSING_CALL, PI_CALL] };
}

/** A process on its own fake install, with the extension's own flags, tools and MCP server. */
async function open(): Promise<Started> {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  const p = await start(made, join(made.root, 'work'));
  processes.push(p);
  assert.equal(p.refused, undefined, p.refused);
  return p;
}

/** A short line per stream-json event: what a sequence is compared by. */
function describe(e: any): string {
  if (e.type === 'stream_event') return `stream:${e.event?.type}${e.event?.delta?.stop_reason ? `(${e.event.delta.stop_reason})` : ''}`;
  if (e.type === 'system') return `system:${e.subtype}${e.status ? `(${e.status})` : ''}`;
  const blocks = Array.isArray(e.message?.content) ? e.message.content.map((b: any) => b.type === 'tool_use' ? `tool_use ${b.name}` : b.type === 'tool_result' ? `tool_result ${b.tool_use_id}${b.is_error ? ' error' : ''}` : b.type).join('+') : '';
  return `${e.type}${e.isSynthetic === true ? ' synthetic' : ''}${blocks ? `[${blocks}]` : ''}`;
}
/** The events of a sequence that are not the streaming of a block: the ones the provider's settle() and loop look at. */
const outline = (events: any[]): string[] => events.filter((e) => e.type !== 'stream_event' || ['message_start', 'message_delta', 'message_stop'].includes(e.event?.type)).filter((e) => e.type !== 'system' || e.subtype === 'status').map(describe);

/** Reads the process's events, recording each, until `stop` says so, a `result` comes, or the time is up; returns the events. */
async function read(p: Started, stop: (e: any) => boolean, ms = 10_000): Promise<{ events: any[]; timedOut: boolean }> {
  const events: any[] = [];
  const signal = AbortSignal.timeout(ms);
  try {
    for (;;) {
      const e = await p.proc.next(signal);
      if (e === undefined) break;
      events.push(e);
      p.log.push(e);
      if (e.type === 'result' || stop(e)) break;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    return { events, timedOut: true };
  }
  return { events, timedOut: false };
}

/** Claude Code's process takes pi's result for the call it holds, as the provider's `deliver` does. */
function deliverPiResult(p: Started) {
  p.proc.awaiting = [{ id: PI_CALL.id, name: 'read_note', args: PI_CALL.input }];
  p.proc.deliver(new Map([[PI_CALL.id, { content: 'mango' }]]));
}

// Mixed calls: the event sequences, recorded on 2.1.346. Claude Code runs a response's calls one at a time, in the order of the response.
// A call to a tool it does not have is answered by Claude Code itself with an error tool_result (a plain `user` event: not
// `isSynthetic`), and no new request (`system` status `requesting`) starts before every call of the response has a result, so
// nothing "goes on by itself" while pi's call is pending: the provider's settle() keeps pi's call.
for (const order of ['pi first', 'missing first'] as const) {
  test(`a response that calls a pi tool and a missing tool (${order}): no synthetic user event and no new request before pi's result, which then ends the turn with both results in the next request`, async () => {
    const p = await open();
    api.reply = mixed(order);
    const from = api.requests.length;
    p.proc.send([{ type: 'text', text: 'Hello' }]);
    // The response up to its end, and the 1.5 s after it that the provider would be waiting in: pi has not answered.
    const first = await read(p, (e) => e.type === 'stream_event' && e.event?.type === 'message_stop');
    assert.equal(first.timedOut, false, 'the response did not end');
    const quiet = await read(p, () => false, 1500);
    assert.equal(quiet.timedOut, true, `Claude Code did not wait for pi: ${outline(quiet.events).join(' | ')}`);
    const before = [...first.events, ...quiet.events];
    const labels = outline(before);
    // The missing tool's result is written either while the response streams (it came first) or after pi's result (it came second).
    const missingResult = labels.findIndex((l) => l.includes('tool_result toolu_mixed_missing'));
    if (order === 'missing first') assert.ok(missingResult >= 0 && missingResult < labels.indexOf('stream:message_stop'), `the missing tool was not answered during the response: ${labels.join(' | ')}`);
    else assert.equal(missingResult, -1, `the missing tool was answered before pi's call: ${labels.join(' | ')}`);
    assert.ok(!before.some((e) => e.isSynthetic === true), `a synthetic user event before pi's result: ${labels.join(' | ')}`);
    assert.equal(before.filter((e) => e.type === 'system' && e.subtype === 'status' && e.status === 'requesting').length, 1, `a second request started before pi's result: ${labels.join(' | ')}`);
    assert.equal(api.requests.length - from, 1, 'Claude Code asked the API again before pi answered');
    assert.ok(before.some((e) => e.type === 'assistant' && e.message.content.some((b: any) => b.name === 'mcp__pi__read_note')), 'the pi call was not announced');
    assert.equal((p.proc as any).calls.length, 1, 'Claude Code does not hold pi\'s call');
    assert.equal((p.proc as any).calls[0].name, 'read_note');

    deliverPiResult(p);
    const rest = await read(p, () => false);
    assert.equal(rest.timedOut, false, 'the turn did not end after pi\'s result');
    const after = outline(rest.events);
    const requestingAt = after.indexOf('system:status(requesting)');
    assert.ok(requestingAt >= 0, after.join(' | '));
    // Every call has its result before the new request: pi's, and the missing tool's error (written then, when it came second).
    const results = after.slice(0, requestingAt).concat(order === 'missing first' ? labels : []);
    assert.ok(results.some((l) => l.includes('tool_result toolu_mixed_pi')), after.join(' | '));
    assert.ok(results.some((l) => l.includes('tool_result toolu_mixed_missing error')), after.join(' | '));
    assert.ok(rest.events.every((e) => e.isSynthetic !== true));
    assert.equal(rest.events.at(-1).type, 'result');
    assert.equal(rest.events.at(-1).result, 'Both calls answered.');
    const [, next] = since(from);
    assert.equal(api.requests.length - from, 2);
    const results2 = next!.body.messages.at(-1).content;
    assert.deepEqual(next!.body.messages.at(-2).content.map((b: any) => b.id), order === 'pi first' ? [PI_CALL.id, MISSING_CALL.id] : [MISSING_CALL.id, PI_CALL.id]);
    assert.deepEqual(results2.map((b: any) => b.tool_use_id).sort(), [MISSING_CALL.id, PI_CALL.id].sort(), 'the next request lacks a result');
    assert.match(JSON.stringify(results2.find((b: any) => b.tool_use_id === PI_CALL.id).content), /mango/);
    const missing = results2.find((b: any) => b.tool_use_id === MISSING_CALL.id);
    assert.equal(missing.is_error, true);
    assert.match(JSON.stringify(missing.content), new RegExp(MISSING));
  });
}

// Thinking only: a first response with only a thinking block. Claude Code treats it as an empty response, the same as one with no content:
// its own "no visible output" user message (synthetic) and a new request, with the thinking-only message left out of it.
test('a first response with only thinking: Claude Code nudges once with its synthetic "no visible output" message, drops the thinking-only message from the next request, and answers with the retry', async () => {
  const p = await open();
  api.reply = (req) => JSON.stringify(req.body.messages).includes(NUDGE) ? { blocks: [{ type: 'text', text: 'After the nudge.' }] } : { blocks: [THINKING] };
  const from = api.requests.length;
  p.proc.send([{ type: 'text', text: 'Hello' }]);
  const { events, timedOut } = await read(p, () => false);
  assert.equal(timedOut, false, 'no result');
  assert.deepEqual(outline(events), [
    'system:status(requesting)', 'stream:message_start', 'assistant[thinking]', 'stream:message_delta(end_turn)', 'stream:message_stop', 'rate_limit_event',
    'user synthetic[text]', 'system:status(requesting)', 'stream:message_start', 'assistant[text]', 'stream:message_delta(end_turn)', 'stream:message_stop', 'result',
  ]);
  const nudge = events.find((e) => e.isSynthetic === true);
  assert.match(JSON.stringify(nudge.message.content), /\[Your previous response had no visible output/);
  const requests = since(from);
  assert.equal(requests.length, 2);
  assert.ok(!requests[1]!.body.messages.some((m: any) => m.role === 'assistant'), 'the thinking-only message is in the next request');
  const merged = requests[1]!.body.messages.find((m: any) => JSON.stringify(m.content).includes(NUDGE));
  assert.equal(merged?.role, 'user');
  assert.match(JSON.stringify(merged.content), /Hello[^]*<system-reminder>[^]*no visible output/, 'the nudge is merged into the user message');
  const result = events.at(-1);
  assert.equal(result.is_error, false);
  assert.equal(result.result, 'After the nudge.');
});

test('a thinking-only response again after the nudge: Claude Code asks once, then ends the turn with a successful result that has an empty text', async () => {
  const p = await open();
  api.reply = () => ({ blocks: [THINKING] });
  const from = api.requests.length;
  p.proc.send([{ type: 'text', text: 'Hello' }]);
  const { events, timedOut } = await read(p, () => false);
  assert.equal(timedOut, false, 'no result');
  assert.equal(since(from).length, 2, 'Claude Code did not ask exactly twice');
  assert.equal(events.filter((e) => e.type === 'user' && e.isSynthetic === true).length, 1);
  const result = events.at(-1);
  assert.deepEqual([result.type, result.subtype, result.is_error, result.result], ['result', 'success', false, '']);
  // The events after the last message_stop are the result only: nothing else comes that the provider could wait for.
  assert.deepEqual(outline(events.slice(events.map((e) => e.event?.type).lastIndexOf('message_stop') + 1)).filter((l) => l !== 'rate_limit_event'), ['result']);
});

/** One turn as pi's agent loop runs it, with a limit so that a hang is a failure and not a stuck run. */
async function turn(s: ClaudeService, messages: Message[]): Promise<AssistantMessage> {
  const stream = s.streamSimple(MODEL, normalizeContext({ systemPrompt: SYSTEM, messages, tools: [TOOL] as any }), { sessionId: 'mixed-thinking', signal: AbortSignal.timeout(30_000) });
  for await (const _ of stream) { /* drained */ }
  const message = await stream.result();
  messages.push(message);
  return message;
}
function service(): ClaudeService {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS });
  services.push(s);
  return s;
}
const summary = (m: AssistantMessage) => m.content.map((c) => c.type === 'toolCall' ? `toolCall ${c.name}` : c.type);

// What pi gets: Claude Code has not answered the missing tool's call when the response ends (it comes after pi's call, or is
// answered while the response streams), so the provider keeps every call of the response and pi gets both, in the response's order.
// pi answers the one it does not have with its own error, which Claude Code never reads: it has its own error result for that call.
for (const order of ['pi first', 'missing first'] as const) {
  test(`the service, a response that calls a pi tool and a missing tool (${order}): the turn ends with the calls for pi (not a hang), pi's results answer the pi call, and the conversation goes on in the warm process`, async (t) => {
    const s = service();
    api.reply = (req) => {
      const body = JSON.stringify(req.body.messages);
      if (body.includes('Thanks')) return { blocks: [{ type: 'text', text: 'Again.' }] };
      return mixed(order)(req);
    };
    const from = api.requests.length;
    const messages: Message[] = [user('Hello')];
    const call = await turn(s, messages);
    t.diagnostic(`pi got: ${call.stopReason} ${JSON.stringify(summary(call))}`);
    assert.equal(call.stopReason, 'toolUse', call.errorMessage);
    const calls = call.content.filter((c) => c.type === 'toolCall');
    assert.deepEqual(calls.map((c) => c.name), order === 'pi first' ? ['read_note', 'NoSuchTool'] : ['NoSuchTool', 'read_note'], 'pi did not get both calls of the response');
    assert.equal(since(from).length, 1, 'Claude Code asked the API again before pi answered');
    // As pi's agent loop answers them: the tool it has, and an error for the one it does not.
    for (const c of calls) {
      messages.push({ role: 'toolResult', toolCallId: c.id, toolName: c.name, content: [{ type: 'text', text: c.name === 'read_note' ? 'mango' : `Tool ${c.name} not found` }], isError: c.name !== 'read_note', timestamp: Date.now() } as Message);
    }
    const answer = await turn(s, messages);
    assert.equal(answer.stopReason, 'stop', answer.errorMessage);
    assert.deepEqual(answer.content, [{ type: 'text', text: 'Both calls answered.' }]);
    assert.equal(since(from).length, 2, 'the turn made another request than the one after the results');
    const results = since(from)[1]!.body.messages.at(-1).content;
    assert.deepEqual(results.map((b: any) => b.tool_use_id).sort(), [MISSING_CALL.id, PI_CALL.id].sort());
    assert.match(JSON.stringify(results.find((b: any) => b.tool_use_id === PI_CALL.id).content), /mango/);
    assert.match(JSON.stringify(results.find((b: any) => b.tool_use_id === MISSING_CALL.id).content), new RegExp(MISSING), 'the missing tool\'s result is not Claude Code\'s own');
    // The process is still the one conversation: another message goes to it, as the next request of the same conversation.
    messages.push(user('Thanks'));
    const next = await turn(s, messages);
    assert.deepEqual(next.content, [{ type: 'text', text: 'Again.' }], next.errorMessage);
    assert.equal(since(from).length, 3);
    assert.equal(since(from)[2]!.body.messages.length, since(from)[1]!.body.messages.length + 2, 'the warm process did not extend the conversation');
  });
}

test('the service, a first response with only thinking: pi gets the retry\'s answer after the thinking of the empty response', async (t) => {
  const s = service();
  api.reply = (req) => JSON.stringify(req.body.messages).includes(NUDGE) ? { blocks: [{ type: 'text', text: 'After the nudge.' }] } : { blocks: [THINKING] };
  const messages: Message[] = [user('Hello')];
  const answer = await turn(s, messages);
  t.diagnostic(`pi got: ${answer.stopReason} ${JSON.stringify(summary(answer))}`);
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  assert.deepEqual(summary(answer), ['thinking', 'text']);
  assert.deepEqual(answer.content.at(-1), { type: 'text', text: 'After the nudge.' });
});

test('the service, a response with only thinking and a retry with only thinking too: the turn is an error, never a blank answer', async () => {
  const s = service();
  api.reply = () => ({ blocks: [THINKING] });
  const answer = await turn(s, [user('Hello')]);
  assert.equal(answer.stopReason, 'error');
  assert.match(answer.errorMessage ?? '', /answer was empty/);
});
