// review-hardening T3 (S4): the warm process is kept when the next input is tool results with user text in any order, and a
// process whose conversation pi compacted is retired at once, also when the compaction collapsed pi's system messages.
// Against the fake `claude` (test/fixtures/fake-claude.mjs); the trace says what the provider decided.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const settings = (): ClaudeSettings => ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true });

function setup(script: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-warm-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const service = openClaudeService({ paths, binary: async () => FAKE, settings, idleMs: 60_000 });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const traceFile = join(paths.data, 'trace', 's1.jsonl');
  const trace = (): any[] => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { root, paths, service, log, trace };
}
type Env = ReturnType<typeof setup>;

const tools = [
  { name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
  { name: 'get_weather', description: 'Weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const sys = (content: string): Message => ({ role: 'system', content, timestamp: Date.now() });
const image = { type: 'image' as const, data: 'aGk=', mimeType: 'image/png' };
const result = (id: string, name: string, text: string, withImage = false): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }, ...(withImage ? [image] : [])], isError: false, timestamp: Date.now() });
const text = (t: string) => ({ type: 'text', text: t });

async function step(env: Env, messages: Message[], extra: { systemPrompt?: string } & SimpleStreamOptions = {}) {
  const { systemPrompt = 'You are pi.', ...options } = extra;
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt, messages, tools }),
    { sessionId: 's1', signal: AbortSignal.timeout(8_000), ...options });
  const events: AssistantMessageEvent[] = [];
  for await (const e of stream) events.push(e);
  const msg = await stream.result();
  assert.notEqual(msg.stopReason, 'aborted', `the turn after ${messages.length} messages got no answer in 8 s`);
  return { msg, events };
}

const named = (events: any[], event: string) => events.filter((e) => e.event === event);
const spawns = (env: Env) => env.log().filter((l) => l.kind === 'spawn');
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
}
/** What the warm process is sent, in the order the fake received it: user input, and the host's answers to Claude's calls. */
const wireOrder = (env: Env) => env.log().filter((l) => l.kind === 'tool-answer' || (l.kind === 'stdin' && l.msg.type === 'user'))
  .map((l) => l.kind === 'tool-answer' ? `answer ${l.name}: ${JSON.stringify(l.result.content[0].text)}` : `user ${JSON.stringify(l.msg.message.content)}`);

const two = { toolCalls: [{ name: 'read_note', args: { name: 'a' } }, { name: 'get_weather', args: { city: 'x' } }] };
const A = 'toolu_fake_1_0', B = 'toolu_fake_1_1';
const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } };

// ---------------------------------------------------------------- S4: user text with the tool results, in any order

type Shape = { name: string; after: (first: Message) => Message[]; users: unknown[]; answers: string[]; userMessages: number };
const shapes: Shape[] = [
  { name: 'results, then one user message', after: () => [result(A, 'read_note', 'A'), result(B, 'get_weather', 'sunny'), user('Stop.')],
    users: [text('Stop.')], answers: ['A', 'sunny'], userMessages: 1 },
  { name: 'results, then several user messages', after: () => [result(A, 'read_note', 'A'), result(B, 'get_weather', 'sunny'), user('Stop.'), user('Say why.'), user('Briefly.')],
    users: [text('Stop.'), text('Say why.'), text('Briefly.')], answers: ['A', 'sunny'], userMessages: 3 },
  { name: 'results with an image, then a user message with an image', after: () => [result(A, 'read_note', 'A', true), result(B, 'get_weather', 'sunny'),
    { role: 'user', content: [text('Look.'), image], timestamp: 1 } as Message], users: [text('Look.'), block], answers: ['A', 'sunny'], userMessages: 1 },
  { name: 'a user message before the results', after: () => [user('A note from an extension.'), result(A, 'read_note', 'A'), result(B, 'get_weather', 'sunny')],
    users: [text('A note from an extension.')], answers: ['A', 'sunny'], userMessages: 1 },
  { name: 'user messages before and after the results', after: () => [user('First.'), result(A, 'read_note', 'A'), result(B, 'get_weather', 'sunny'), user('Second.')],
    users: [text('First.'), text('Second.')], answers: ['A', 'sunny'], userMessages: 2 },
  { name: 'a user message between the results', after: () => [result(A, 'read_note', 'A'), user('In between.'), result(B, 'get_weather', 'sunny')],
    users: [text('In between.')], answers: ['A', 'sunny'], userMessages: 1 },
];

for (const shape of shapes) {
  test(`S4: ${shape.name} continue the warm process: the user text goes in first, the results answer the awaited calls`, async () => {
    const env = setup([{ steps: [two, { text: 'Steered.' }, { text: 'And on.' }] }]);
    try {
      const messages: Message[] = [user('Go')];
      const first = await step(env, messages);
      const pid = spawns(env)[0].pid;
      messages.push(first.msg, ...shape.after(first.msg));
      const r = await step(env, messages);
      assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
      assert.deepEqual(r.msg.content, [text('Steered.')]);
      assert.deepEqual(spawns(env).map((l) => l.pid), [pid], 'no new process');
      assert.deepEqual(wireOrder(env), [
        `user ${JSON.stringify([text('Go')])}`,
        `user ${JSON.stringify(shape.users)}`,
        ...shape.answers.map((a, i) => `answer ${i ? 'get_weather' : 'read_note'}: ${JSON.stringify(a)}`),
      ]);
      assert.deepEqual(env.log().filter((l) => l.kind === 'injected-user').map((l) => l.count), [1], 'the user text went into the request that carries the results');
      assert.deepEqual(env.log().filter((l) => l.kind === 'late-user'), [], 'and not into a turn of its own');
      assert.deepEqual(named(env.trace(), 'skip'), [], 'nothing was skipped');
      const decision = named(env.trace(), 'decision')[1];
      assert.deepEqual([decision.decision, decision.results, decision.userMessages], ['continued-tool-results', 2, shape.userMessages]);
      assert.equal(alive(pid), true, 'the process is still the conversation\'s');
      // And the conversation goes on in that process.
      messages.push(r.msg, user('Thanks'));
      assert.deepEqual((await step(env, messages)).msg.content, [text('And on.')]);
      assert.equal(spawns(env).length, 1);
    } finally { await env.service.close(); }
  });
}

test('S4: a system change among the tool results and user messages goes in as one reminder, and the process stays', async () => {
  const env = setup([{ steps: [two, { text: 'Steered.' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages);
    messages.push(first.msg, user('Before.'), result(A, 'read_note', 'A'), sys('Be brief.'), result(B, 'get_weather', 'sunny'));
    assert.deepEqual((await step(env, messages)).msg.content, [text('Steered.')]);
    assert.equal(spawns(env).length, 1);
    assert.deepEqual(wireOrder(env).slice(1), [
      `user ${JSON.stringify([{ type: 'text', text: '<system-reminder>\nBe brief.\n</system-reminder>' }, text('Before.')])}`,
      'answer read_note: "A"', 'answer get_weather: "sunny"',
    ]);
  } finally { await env.service.close(); }
});

test('PRESERVE: a result missing among the awaited ones, or an answer this process never gave, still starts a new process and says why', async () => {
  const missing = setup([{ steps: [two, { text: 'Fresh.' }] }]);
  try {
    const first = await step(missing, [user('Go')]);
    await step(missing, [user('Go'), first.msg, user('Hold on.'), result(A, 'read_note', 'A')]);
    assert.equal(spawns(missing).length, 2);
    const [skip] = named(missing.trace(), 'skip');
    assert.deepEqual([skip.reason, skip.roles], ['new-input-not-continuable', ['user', 'toolResult']]);
  } finally { await missing.service.close(); }

  const foreign = setup([{ steps: [two, { text: 'Fresh.' }] }]);
  try {
    const first = await step(foreign, [user('Go')]);
    const other = { role: 'assistant', content: [text('Another model said this.')], stopReason: 'stop', timestamp: 1 } as unknown as Message;
    await step(foreign, [user('Go'), first.msg, result(A, 'read_note', 'A'), result(B, 'get_weather', 'sunny'), other, user('Go on.')]);
    assert.equal(spawns(foreign).length, 2, 'an assistant message the process did not produce is not continued past');
    const [skip] = named(foreign.trace(), 'skip');
    assert.deepEqual([skip.reason, skip.roles], ['new-input-not-continuable', ['toolResult', 'toolResult', 'assistant', 'user']]);
  } finally { await foreign.service.close(); }
});

// ---------------------------------------------------------------- S4: the process of a compacted conversation is retired at once

test('S4: a compaction that collapsed pi\'s system messages into one retires the old process on the first compacted turn', async () => {
  // pi writes the replayed system message into the compaction entry (session-manager appendCompaction, buildSessionContext):
  // the base prompt and every later system message are one leading message, so its key is not the base prompt's.
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }] }]);
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, sys('Be brief.'), user('two'));
    messages.push((await step(env, messages)).msg);
    const [old] = spawns(env).map((l) => l.pid);
    const compacted = await step(env, [user('Summary of the conversation so far.'), user('three')], { systemPrompt: 'You are pi.\n\nBe brief.' });
    assert.deepEqual(compacted.msg.content, [text('c')]);
    const [, fresh] = spawns(env).map((l) => l.pid);
    await until(() => !alive(old));
    assert.equal(alive(old), false, 'the process of the longer history was closed, not left until the idle timeout');
    assert.equal(alive(fresh), true, 'the new one stays warm');
    await until(() => named(env.trace(), 'process-end').length === 1);
    assert.equal(named(env.trace(), 'process-end')[0].cause, 'session-sibling');
    // It was the conversation's only other process; the next turn continues the new one.
    await step(env, [user('Summary of the conversation so far.'), user('three'), compacted.msg as Message, user('four')], { systemPrompt: 'You are pi.\n\nBe brief.' });
    assert.equal(spawns(env).length, 2);
  } finally { await env.service.close(); }
});

test('PRESERVE: a compaction that keeps the base prompt still retires the old process at once', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }]);
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    messages.push((await step(env, messages)).msg);
    const [old] = spawns(env).map((l) => l.pid);
    await step(env, [user('Summary of the conversation so far.'), user('three')]);
    await until(() => !alive(old));
    assert.equal(alive(old), false);
    assert.equal(named(env.trace(), 'process-end').find((e) => e.cause === 'session-sibling') !== undefined, true);
  } finally { await env.service.close(); }
});

test('PRESERVE: another session\'s process and a process waiting for tool results are left alone by a compacted history', async () => {
  const env = setup([{ steps: [{ text: 'a' }, two, { text: 'b' }] }]);
  try {
    await step(env, [user('mine')], { sessionId: 'other' });
    const first = await step(env, [user('Go')]);
    assert.equal(first.msg.stopReason, 'toolUse');
    const [other, waiting] = spawns(env).map((l) => l.pid);
    // The same session now sends a different, shorter history, but the process still waits for its tool results.
    await step(env, [user('Summary.'), user('three')], { systemPrompt: 'You are pi.\n\nExtra.' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(alive(other), true, 'another session\'s process is never closed from here');
    assert.equal(alive(waiting), true, 'a process with calls pending is not closed');
  } finally { await env.service.close(); }
});
