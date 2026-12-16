// T7: Claude Code makes another request in the same turn without pi, and pi gets the turn's real final answer as one turn.
// Two cases (recorded on the real binary, see test/conformance/claude-code.conformance.ts):
//  A) the API answers with an empty message: Claude Code asks again by itself (a synthetic "no visible output" nudge) and the
//     turn's one `result` comes after the second response;
//  B) every call of an answer is to a tool pi does not have: Claude Code answers them itself and goes on to a new response.
// The fake (test/fixtures/fake-claude.mjs) has both with the events of the real binary.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type AssistantMessageEvent, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { openClaudeService } from '../../src/provider/provider.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const NUDGE = '[Your previous response had no visible output. Please continue and produce a user-visible response.]';
const settings = (): ClaudeSettings => ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true });

function setup(script: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-followup-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const open = () => openClaudeService({ paths, binary: async () => FAKE, settings });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const traceFile = join(paths.data, 'trace', 's1.jsonl');
  const trace = (): any[] => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { root, paths, service: open(), open, log, trace };
}
type Env = ReturnType<typeof setup>;

const tools = [
  { name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
  { name: 'get_weather', description: 'Weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const result = (id: string, name: string, text: string): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });

/** One streamSimple that fails within 5 s naming the turn, not a hang (a turn that waits for events that never come). */
async function step(env: Env, messages: Message[], extra: SimpleStreamOptions = {}) {
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }),
    { sessionId: 's1', signal: AbortSignal.timeout(5_000), ...extra });
  const events: AssistantMessageEvent[] = [];
  for await (const e of stream) events.push(e);
  const msg = await stream.result();
  assert.notEqual(msg.stopReason, 'aborted', `the turn after ${messages.length} messages got no answer in 5 s`);
  return { msg, events, kinds: events.map((e) => e.type) };
}
async function restart(env: Env) {
  await env.service.close();
  env.service = env.open();
}

const spawns = (env: Env) => env.log().filter((l) => l.kind === 'spawn');
const requests = (env: Env) => env.log().filter((l) => l.kind === 'request').map((l) => l.messages);
const live = (env: Env, pid: number) => env.log().filter((l) => l.pid === pid && l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content);
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
const kept = (env: Env) => existsSync(env.paths.transcriptDir) ? readdirSync(env.paths.transcriptDir) : [];
const answers = (env: Env): any[] => readFileSync(join(env.paths.transcriptDir, kept(env).find((n) => n.endsWith('.jsonl'))!), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'assistant');
const text = (t: string) => ({ type: 'text', text: t });
const ghost = { name: 'Ghost', args: { name: 'x' } };

// ---------------------------------------------------------------- A) an empty reply

test('A: an empty reply that Claude Code asks again by itself: pi gets the second response as the one answer, never the empty message', async () => {
  const env = setup([{ steps: [{ empty: true }, { text: 'The real answer.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('The real answer.')]);
    assert.deepEqual(r.kinds, ['start', 'text_start', 'text_delta', 'text_delta', 'text_end', 'done'], 'one message: nothing of the empty one, one start');
    assert.equal(r.msg.responseId, 'msg_fake_2', 'the id of the response pi shows');
    assert.equal(spawns(env).length, 1);
    assert.equal(requests(env).length, 2, 'two requests were made');
    assert.deepEqual(live(env, spawns(env)[0].pid), [[text('Hello')]], 'pi sent one message; the nudge is Claude Code\'s own');
  } finally { await env.service.close(); }
});

test('A: Claude Code slow to ask again after an empty reply (a loaded machine): the turn still waits for its second response', async () => {
  const env = setup([{ steps: [{ empty: true, nudgeDelayMs: 400 }, { text: 'The real answer.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('The real answer.')]);
    assert.equal(requests(env).length, 2);
  } finally { await env.service.close(); }
});

test('A: the turn\'s usage counts both requests', async () => {
  const env = setup([{ steps: [{ empty: true, usage: { input_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } },
    { text: 'The real answer.', usage: { input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 200, cache_creation_input_tokens: 11 } }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.deepEqual([r.msg.usage.input, r.msg.usage.output, r.msg.usage.cacheRead, r.msg.usage.cacheWrite, r.msg.usage.totalTokens], [10, 9, 300, 16, 335]);
    assert.equal(env.trace().find((e) => e.event === 'turn-end').cacheRead, 300, 'the trace counts both too');
  } finally { await env.service.close(); }
});

test('A: two empty replies in a row, then the answer: still one message, usage of the three requests', async () => {
  const env = setup([{ steps: [{ empty: true }, { empty: true }, { text: 'Third time.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Third time.')]);
    assert.deepEqual(r.kinds.filter((k) => k === 'start' || k === 'done'), ['start', 'done']);
    assert.equal(r.msg.usage.input, 30);
    assert.equal(requests(env).length, 3);
  } finally { await env.service.close(); }
});

test('A: an empty reply that Claude Code retries into a tool call: pi gets the tool call, and its result goes on in the same process', async () => {
  const env = setup([{ steps: [{ empty: true }, { toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Done.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const first = await step(env, messages);
    assert.equal(first.msg.stopReason, 'toolUse', first.msg.errorMessage);
    assert.deepEqual(first.msg.content.map((c) => c.type), ['toolCall']);
    messages.push(first.msg, result('toolu_fake_2_0', 'read_note', 'A'));
    const second = await step(env, messages);
    assert.deepEqual(second.msg.content, [text('Done.')]);
    assert.equal(spawns(env).length, 1);
  } finally { await env.service.close(); }
});

test('A: the next message continues the same process; its request has the nudge merged into the first user message and the answer after it', async () => {
  const env = setup([{ steps: [{ empty: true }, { text: 'The real answer.' }, { text: 'Again.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const first = await step(env, messages);
    assert.deepEqual(first.msg.content, [text('The real answer.')]);
    messages.push(first.msg, user('Thanks'));
    const r = await step(env, messages);
    assert.deepEqual(r.msg.content, [text('Again.')]);
    assert.equal(spawns(env).length, 1, 'a warm process continues: pi\'s history is what it saw');
    assert.deepEqual(live(env, spawns(env)[0].pid), [[text('Hello')], [text('Thanks')]]);
    const [, second, third] = requests(env);
    assert.deepEqual(second, [{ role: 'user', content: [text('Hello'), text(`<system-reminder>\n${NUDGE}\n</system-reminder>`)] }]);
    assert.deepEqual(third.slice(0, second.length), second, 'the next request extends the one before it');
    assert.deepEqual(third.slice(second.length), [{ role: 'assistant', content: [text('The real answer.')] }, { role: 'user', content: [text('Thanks')] }]);
  } finally { await env.service.close(); }
});

test('A: the resume mark of the turn is the last entry of the final answer, and a new process resumes there with the previous request as its prefix', async () => {
  const env = setup([{ steps: [{ empty: true }, { text: 'The real answer.' }, { text: 'Again.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const answered = await step(env, messages);
    assert.deepEqual(answered.msg.content, [text('The real answer.')]);
    messages.push(answered.msg, user('Thanks'));
    await restart(env);
    const r = await step(env, messages);
    assert.deepEqual(r.msg.content, [text('Again.')]);
    const [first, second] = spawns(env);
    const final = answers(env).at(-1);
    assert.equal(final.message.content[0].text, 'The real answer.');
    assert.equal(flag(second.args, '--resume-session-at'), final.uuid, 'the cut is the final answer\'s entry');
    assert.equal(flag(second.args, '--resume'), flag(first.args, '--session-id'));
    assert.deepEqual(live(env, second.pid), [[text('Thanks')]]);
    const [, before, after] = requests(env);
    assert.deepEqual(after.slice(0, before.length), before, 'the nudge stays in the resumed wire: the prefix is the previous request');
    assert.equal(env.trace().filter((e) => e.event === 'decision' && e.decision === 'new-process').at(-1).resume, 'native');
  } finally { await env.service.close(); }
});

test('A: a rebuilt process (no transcript kept) cannot rebuild the merged nudge: its first message differs from the old wire by exactly that block (a one-time prefix break)', async () => {
  const env = setup([{ steps: [{ empty: true }, { text: 'The real answer.' }, { text: 'Again.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    messages.push((await step(env, messages)).msg, user('Thanks'));
    await restart(env);
    rmSync(env.paths.transcriptDir, { recursive: true, force: true });
    const r = await step(env, messages);
    assert.deepEqual(r.msg.content, [text('Again.')]);
    assert.equal(spawns(env).length, 2);
    assert.equal(spawns(env)[1].resumeId, undefined, 'rebuilt, not native');
    const [, old, rebuilt] = requests(env);
    assert.deepEqual(old[0].content.slice(0, 1), rebuilt[0].content.slice(0, 1));
    assert.deepEqual(old[0].content.slice(1), [text(`<system-reminder>\n${NUDGE}\n</system-reminder>`)], 'what the old wire has and pi\'s history cannot give');
    assert.deepEqual(rebuilt, [{ role: 'user', content: [text('Hello')] }, { role: 'assistant', content: [text('The real answer.')] }, { role: 'user', content: [text('Thanks')] }]);
  } finally { await env.service.close(); }
});

test('A: the second response may take as long as the API takes: nothing is cut off while it is awaited', async () => {
  const env = setup([{ steps: [{ empty: true }, { text: 'Slow answer.', startDelayMs: 600 }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Slow answer.')]);
  } finally { await env.service.close(); }
});

test('A: the retry fails: the turn is that error, not an empty message', async () => {
  const env = setup([{ steps: [{ empty: true }, { error: 'API Error: overloaded' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.equal(r.msg.errorMessage, 'claude: API Error: overloaded');
    assert.deepEqual(r.msg.content, []);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- B) run-ahead

test('B: every call of an answer is to a tool pi lacks: pi gets the response Claude Code goes on to, not the hidden call', async () => {
  const env = setup([{ steps: [{ text: 'Let me check.', toolCalls: [ghost] }, { text: 'Without it, then.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Let me check.'), text('Without it, then.')], 'what was shown stays; the hidden call is not in the message');
    assert.equal(r.msg.responseId, 'msg_fake_2');
    assert.deepEqual(r.kinds.filter((k) => k === 'start' || k === 'done'), ['start', 'done']);
    assert.equal(env.log().filter((l) => l.kind === 'mcp-skipped').length, 1, 'Claude Code answered the call itself');
    assert.equal(requests(env).length, 2);
  } finally { await env.service.close(); }
});

test('B: the follow-up may take as long as the API takes: nothing is cut off while it is awaited', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost] }, { text: 'Slow answer.', startDelayMs: 600 }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Slow answer.')]);
  } finally { await env.service.close(); }
});

test('B: an answer that is only a call to a tool pi lacks: pi gets just the follow-up, usage of both requests', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost, { name: 'Other', args: {} }], usage: { input_tokens: 4, output_tokens: 6 } }, { text: 'After.', usage: { input_tokens: 5, output_tokens: 8 } }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('After.')]);
    assert.deepEqual([r.msg.usage.input, r.msg.usage.output], [9, 14]);
  } finally { await env.service.close(); }
});

test('B: Claude Code slow to make its next request after answering the calls itself (a loaded machine): the calls are still not pi\'s, and the turn goes on to the follow-up', async () => {
  for (const delay of [250, 1200]) {
    const env = setup([{ steps: [{ text: 'Checking.', toolCalls: [ghost, { name: 'Other', args: {} }], ghostDelayMs: delay }, { text: 'After.' }] }]);
    try {
      const r = await step(env, [user('Hello')]);
      assert.equal(r.msg.stopReason, 'stop', `${delay} ms: ${r.msg.errorMessage}`);
      assert.deepEqual(r.msg.content, [text('Checking.'), text('After.')], `${delay} ms`);
      assert.deepEqual(r.kinds.filter((k) => k === 'start' || k === 'done'), ['start', 'done']);
      assert.equal(requests(env).length, 2);
    } finally { await env.service.close(); }
  }
});

test('B: the follow-up calls a tool pi has: pi gets that call, and its result continues the same process', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost] }, { toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Done.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const first = await step(env, messages);
    assert.equal(first.msg.stopReason, 'toolUse', first.msg.errorMessage);
    assert.deepEqual(first.msg.content.map((c) => c.type === 'toolCall' && [c.name, c.arguments]), [['read_note', { name: 'a' }]], 'the hidden call is not handed to pi');
    messages.push(first.msg, result('toolu_fake_2_0', 'read_note', 'A'));
    const second = await step(env, messages);
    assert.deepEqual(second.msg.content, [text('Done.')]);
    assert.equal(spawns(env).length, 1);
    assert.deepEqual(env.log().filter((l) => l.kind === 'mcp-result').map((l) => l.name), ['read_note']);
  } finally { await env.service.close(); }
});

test('B: pi\'s next request and Claude Code\'s own state: the warm process continues, and its wire keeps the hidden exchange', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost] }, { text: 'Without it, then.' }, { text: 'Again.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    messages.push((await step(env, messages)).msg, user('Thanks'));
    const r = await step(env, messages);
    assert.deepEqual(r.msg.content, [text('Again.')]);
    assert.equal(spawns(env).length, 1);
    const [, second, third] = requests(env);
    assert.deepEqual(second.map((m: any) => [m.role, m.content.map((b: any) => b.type)]), [['user', ['text']], ['assistant', ['tool_use']], ['user', ['tool_result']]]);
    assert.deepEqual(third.slice(0, second.length), second, 'the next request extends the one before it, hidden exchange included');
  } finally { await env.service.close(); }
});

test('B: the resume mark is the last entry of the final answer, and a new process resumes there with the previous request as its prefix', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost] }, { text: 'Without it, then.' }, { text: 'Again.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    messages.push((await step(env, messages)).msg, user('Thanks'));
    await restart(env);
    const r = await step(env, messages);
    assert.deepEqual(r.msg.content, [text('Again.')]);
    const [first, second] = spawns(env);
    const final = answers(env).at(-1);
    assert.equal(final.message.content[0].text, 'Without it, then.');
    assert.equal(flag(second.args, '--resume-session-at'), final.uuid);
    assert.equal(flag(second.args, '--resume'), flag(first.args, '--session-id'));
    const [, before, after] = requests(env);
    assert.deepEqual(after.slice(0, before.length), before);
  } finally { await env.service.close(); }
});

test('B: a rebuilt process leaves out the hidden exchange pi never saw (a one-time prefix break)', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost] }, { text: 'Without it, then.' }, { text: 'Again.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    messages.push((await step(env, messages)).msg, user('Thanks'));
    await restart(env);
    rmSync(env.paths.transcriptDir, { recursive: true, force: true });
    const r = await step(env, messages);
    assert.deepEqual(r.msg.content, [text('Again.')]);
    const [, , rebuilt] = requests(env);
    assert.deepEqual(rebuilt.map((m: any) => m.role), ['user', 'assistant', 'user']);
    assert.deepEqual(rebuilt[1].content, [text('Without it, then.')]);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- PRESERVE

test('PRESERVE: a call to a tool pi lacks beside a call it has is still handed to pi (Claude Code waits for pi, nothing runs ahead)', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }, ghost] }, { text: 'Done.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const first = await step(env, messages);
    assert.equal(first.msg.stopReason, 'toolUse');
    assert.deepEqual(first.msg.content.map((c) => c.type === 'toolCall' && c.name), ['read_note', 'Ghost']);
    messages.push(first.msg, result('toolu_fake_1_1', 'Ghost', 'no such tool'), result('toolu_fake_1_0', 'read_note', 'A'));
    const second = await step(env, messages);
    assert.deepEqual(second.msg.content, [text('Done.')]);
    assert.equal(spawns(env).length, 1);
  } finally { await env.service.close(); }
});

test('PRESERVE: a normal single-request turn is unchanged: events, usage and one request', async () => {
  const env = setup([{ steps: [{ text: 'Hello there.', usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 30, cache_creation_input_tokens: 2 } }] }]);
  try {
    const r = await step(env, [user('Hi')]);
    assert.deepEqual(r.kinds, ['start', 'text_start', 'text_delta', 'text_delta', 'text_end', 'done']);
    assert.deepEqual(r.msg.content, [text('Hello there.')]);
    assert.deepEqual([r.msg.usage.input, r.msg.usage.output, r.msg.usage.cacheRead, r.msg.usage.cacheWrite], [12, 4, 30, 2]);
    assert.equal(r.msg.responseId, 'msg_fake_1');
    assert.equal(requests(env).length, 1);
  } finally { await env.service.close(); }
});

// The waits that have no time limit (every call answered by Claude Code itself, or a response that shows nothing) still end
// on an abort, and a response with one of pi's calls keeps the short billing wait: none of them can hang a turn.
async function aborted(env: Env, messages: Message[], abortMs: number) {
  const started = Date.now();
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }),
    { sessionId: 's1', signal: AbortSignal.timeout(abortMs) });
  for await (const _ of stream) { /* drained */ }
  return { msg: await stream.result(), ms: Date.now() - started };
}

test('settle: Claude Code silent after answering every call itself, an abort still ends the turn', async () => {
  const env = setup([{ steps: [{ text: 'Checking.', toolCalls: [ghost], ghostDelayMs: 60_000 }, { text: 'After.' }] }]);
  try {
    const r = await aborted(env, [user('Hello')], 800);
    assert.equal(r.msg.stopReason, 'aborted');
    assert.ok(r.ms < 3_000, `ended after ${r.ms} ms`);
  } finally { await env.service.close(); }
});

test('settle: Claude Code silent after an empty reply, an abort still ends the turn', async () => {
  const env = setup([{ steps: [{ empty: true, nudgeDelayMs: 60_000 }, { text: 'The real answer.' }] }]);
  try {
    const r = await aborted(env, [user('Hello')], 800);
    assert.equal(r.msg.stopReason, 'aborted');
    assert.ok(r.ms < 3_000, `ended after ${r.ms} ms`);
  } finally { await env.service.close(); }
});

for (const order of ['ghost first', 'pi first'] as const) {
  test(`settle: a pi call beside a call Claude Code answers itself (${order}) keeps the short wait and goes to pi`, async () => {
    const pi = { name: 'read_note', args: { name: 'a' } };
    const env = setup([{ steps: [{ text: 'Checking.', toolCalls: order === 'ghost first' ? [ghost, pi] : [pi, ghost] }] }]);
    try {
      const started = Date.now();
      const r = await step(env, [user('Hello')]);
      assert.equal(r.msg.stopReason, 'toolUse', r.msg.errorMessage);
      assert.ok(r.msg.content.some((c) => c.type === 'toolCall' && c.name === 'read_note'));
      assert.ok(Date.now() - started < 3_000);
    } finally { await env.service.close(); }
  });
}

test('settle: a call answered by Claude Code in one response does not make the next response\'s pi call its own', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost], ghostDelayMs: 300 }, { toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'toolUse', r.msg.errorMessage);
    assert.deepEqual(r.msg.content.flatMap((c) => c.type === 'toolCall' ? [c.name] : []), ['read_note']);
  } finally { await env.service.close(); }
});
