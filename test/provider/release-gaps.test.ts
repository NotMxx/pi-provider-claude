// T1 of odd/tasks/release-gaps.md: (S1) a turn whose last response has nothing in it ends as an error and Claude Code's own
// follow-ups are capped; (S2) after /claude-logout no process started before it answers another turn. Through the service
// with the fake Claude, and the command for the logout.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { runCommand } from '../../src/command.ts';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import { MAX_FOLLOW_UPS, openClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { scratch as tempDir } from '../fixtures/scratch.ts';
import { readFileSync } from 'node:fs';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const settings = (): ClaudeSettings => ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true });
const NOT_SIGNED_IN = 'Not signed in to Claude for pi-provider-claude. Run /claude-login to sign in with your Claude subscription.';

function setup(script: unknown[]) {
  const root = tempDir('ppc-gaps-');
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  // As the extension's: a turn that finds no sign-in says so before anything starts.
  let signedIn = true;
  const service = openClaudeService({ paths, binary: async () => { if (!signedIn) throw new Error(NOT_SIGNED_IN); return FAKE; }, settings });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const traceFile = join(paths.data, 'trace', 's1.jsonl');
  const trace = (): any[] => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const logout = async () => {
    signedIn = false;
    const owner = { print: async () => {}, ask: async () => null, confirm: async () => false };
    assert.equal(await runCommand('claude-logout', '', owner, paths), 0);
  };
  return { root, paths, service, log, trace, logout };
}
type Env = ReturnType<typeof setup>;

const tools = [{ name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } }];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const text = (t: string) => ({ type: 'text', text: t });
const ghost = { name: 'Ghost', args: { name: 'x' } };

async function step(env: Env, messages: Message[], extra: SimpleStreamOptions = {}) {
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }),
    { sessionId: 's1', signal: AbortSignal.timeout(8_000), ...extra });
  const kinds: string[] = [];
  for await (const e of stream) kinds.push(e.type);
  const msg = await stream.result();
  assert.notEqual(msg.stopReason, 'aborted', 'the turn got no answer in time');
  return { msg, kinds };
}
const spawns = (env: Env) => env.log().filter((l) => l.kind === 'spawn');
const requests = (env: Env) => env.log().filter((l) => l.kind === 'request');
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(check(), what);
}

// ---------------------------------------------------------------- S1

test('S1: an empty reply and an empty retry: the turn is an error naming the empty answer, never a blank stop', async () => {
  const env = setup([{ steps: [{ empty: true }, {}] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage ?? '', /^Claude Code's answer was empty: no text and no tool calls/);
    assert.deepEqual(r.msg.content, []);
    assert.equal(r.kinds.at(-1), 'error');
    assert.ok(!r.kinds.includes('done'));
    assert.equal(env.trace().find((e) => e.event === 'turn-end').stopReason, 'error');
    // The process of a failed turn is not kept.
    await until(() => env.trace().some((e) => e.event === 'process-end' && e.cause === 'error'), 'the process ended with cause error');
  } finally { await env.service.close(); }
});

test('S1: a single response with no content and no calls is that error too', async () => {
  const env = setup([{ steps: [{}] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage ?? '', /answer was empty/);
  } finally { await env.service.close(); }
});

// T3 (S4 on the real binary): Claude Code nudges once after a thinking-only response and ends the turn with a successful
// empty result when the retry is thinking-only too; thinking alone shows nothing, so that last response is empty.
test('S1/S4: a last response with only thinking is that error too (nothing to show)', async () => {
  const env = setup([{ steps: [{ thinking: { text: 'Hmm.', signature: 'sig' } }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage ?? '', /answer was empty/);
  } finally { await env.service.close(); }
});

test('S1/S4 PRESERVE: thinking followed by text is an answer', async () => {
  const env = setup([{ steps: [{ thinking: { text: 'Hmm.', signature: 'sig' }, text: 'Hi.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop');
    assert.deepEqual(r.msg.content.map((b: any) => b.type), ['thinking', 'text']);
  } finally { await env.service.close(); }
});

test('S1: an empty response after calls Claude Code answered itself is that error too', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost] }, {}] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage ?? '', /answer was empty/);
  } finally { await env.service.close(); }
});

// T4 (S5, S6: review advisories R3-001, R4-001).
test('S5: a last response cut by the output limit with nothing shown is an error naming the limit', async () => {
  for (const first of [{ stop: 'max_tokens' }, { stop: 'max_tokens', thinking: { text: 'Hmm.', signature: 'sig' } }]) {
    const env = setup([{ steps: [first] }]);
    try {
      const r = await step(env, [user('Hello')]);
      assert.equal(r.msg.stopReason, 'error');
      assert.match(r.msg.errorMessage ?? '', /output limit/);
      assert.doesNotMatch(r.msg.errorMessage ?? '', /answer was empty/);
    } finally { await env.service.close(); }
  }
});

test('S6: text shown before calls Claude Code answered itself is the answer when the follow-up is empty', async () => {
  const env = setup([{ steps: [{ text: 'Let me check.', toolCalls: [ghost] }, {}] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content.filter((b: any) => b.type !== 'thinking'), [text('Let me check.')]);
  } finally { await env.service.close(); }
});

test('S1: Claude Code going on by itself is capped: past the cap the turn is an error and no further request is awaited', async () => {
  const env = setup([{ steps: [...Array.from({ length: MAX_FOLLOW_UPS + 4 }, () => ({ empty: true })), { text: 'Too late.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.equal(r.msg.errorMessage, `Claude Code went on by itself more than ${MAX_FOLLOW_UPS} times in one turn; the turn was stopped`);
    assert.deepEqual(r.msg.content, []);
    assert.equal(r.kinds.at(-1), 'error');
  } finally { await env.service.close(); }
});

test('S1: Claude Code going on by itself exactly as many times as the cap is still an answer', async () => {
  const env = setup([{ steps: [...Array.from({ length: MAX_FOLLOW_UPS }, () => ({ empty: true })), { text: 'Just in time.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Just in time.')]);
    assert.equal(requests(env).length, MAX_FOLLOW_UPS + 1);
  } finally { await env.service.close(); }
});

test('S1 PRESERVE: two empty replies then text: pi gets the text with the usage of the three requests', async () => {
  const env = setup([{ steps: [{ empty: true }, { empty: true }, { text: 'Third time.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Third time.')]);
    assert.equal(r.msg.usage.input, 30);
  } finally { await env.service.close(); }
});

test('S1 PRESERVE: a hidden call to a tool pi lacks is removed and the follow-up is the answer', async () => {
  const env = setup([{ steps: [{ text: 'Let me check.', toolCalls: [ghost] }, { text: 'Without it, then.' }] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Let me check.'), text('Without it, then.')]);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- S2

test('S2: after /claude-logout a warm process does not answer the next turn: it is retired and the sign-in check says not signed in', async () => {
  const env = setup([{ steps: [{ text: 'First.' }, { text: 'Must not be answered.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const first = await step(env, messages);
    assert.deepEqual(first.msg.content, [text('First.')]);
    await env.logout();
    messages.push(first.msg, user('Again'));
    const second = await step(env, messages);
    assert.equal(second.msg.stopReason, 'error');
    assert.equal(second.msg.errorMessage, NOT_SIGNED_IN);
    assert.deepEqual(second.msg.content, []);
    assert.equal(env.log().filter((l) => l.kind === 'request').length, 0, 'the old process made no request for the second turn (the log went with the logout)');
    assert.equal(env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').length, 0, 'the second turn was never sent to it');
    await until(() => env.trace().some((e) => e.event === 'process-end' && e.cause === 'logged-out'), 'the old process ended with cause logged-out');
    assert.ok(env.trace().some((e) => e.event === 'skip' && e.reason === 'logged-out'), 'the trace says why it was not continued');
  } finally { await env.service.close(); }
});

test('S2: a turn already streaming when the owner signs out finishes; the one after it is not answered by that process', async () => {
  const env = setup([{ steps: [{ text: 'A slow first answer.', slowMs: 150 }, { text: 'Must not be answered.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const turn = step(env, messages);
    await until(() => env.log().some((l) => l.kind === 'request'), 'the turn started');
    await env.logout();
    const first = await turn;
    assert.equal(first.msg.stopReason, 'stop', first.msg.errorMessage);
    assert.deepEqual(first.msg.content, [text('A slow first answer.')]);
    messages.push(first.msg, user('Again'));
    const second = await step(env, messages);
    assert.equal(second.msg.errorMessage, NOT_SIGNED_IN);
  } finally { await env.service.close(); }
});

test('S2: a process that started after the logout is continued as usual', async () => {
  const env = setup([{ steps: [{ text: 'One.' }, { text: 'Two.' }] }]);
  try {
    await env.logout();
    // Signed in again: the config folder and the script are back.
    mkdirSync(env.paths.configDir, { recursive: true });
    writeFileSync(join(env.paths.configDir, 'script.json'), JSON.stringify([{ steps: [{ text: 'One.' }, { text: 'Two.' }] }]));
    (env as any).service = openClaudeService({ paths: env.paths, binary: async () => FAKE, settings });
    const messages: Message[] = [user('Hello')];
    messages.push((await step(env, messages)).msg, user('Again'));
    const second = await step(env, messages);
    assert.deepEqual(second.msg.content, [text('Two.')]);
    assert.equal(spawns(env).length, 1, 'one process answered both turns');
  } finally { await env.service.close(); }
});

test('S2 PRESERVE: with no logout a warm process continues the conversation', async () => {
  const env = setup([{ steps: [{ text: 'One.' }, { text: 'Two.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    messages.push((await step(env, messages)).msg, user('Again'));
    const second = await step(env, messages);
    assert.equal(second.msg.stopReason, 'stop', second.msg.errorMessage);
    assert.deepEqual(second.msg.content, [text('Two.')]);
    assert.equal(spawns(env).length, 1);
    assert.ok(env.trace().some((e) => e.event === 'decision' && e.decision === 'continued-user-input'));
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- verifier follow-ups (mxo1v6hr)

test('S2: logout retires another session\'s warm process too', async () => {
  const env = setup([{ steps: [{ text: 'One.' }] }, { steps: [{ text: 'Two.' }] }]);
  try {
    await step(env, [user('Hi')], { sessionId: 'A' });
    await env.logout();
    const b = await step(env, [user('Other')], { sessionId: 'B' });
    assert.equal(b.msg.errorMessage, NOT_SIGNED_IN);
    const traceA = join(env.paths.data, 'trace', 'A.jsonl');
    await until(() => existsSync(traceA) && readFileSync(traceA, 'utf8').includes('"cause":"logged-out"'), 'A\'s process ended as logged-out');
  } finally { await env.service.close(); }
});

test('S2: tool results after logout are not delivered to the old process', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'n' } }] }, { text: 'Must not.' }] }]);
  try {
    const msgs: Message[] = [user('Hi')];
    const first = await step(env, msgs);
    const call: any = first.msg.content.find((c: any) => c.type === 'toolCall');
    await env.logout();
    // The logout removes the config folder, the fake's log with it: whatever is logged from here on came after it.
    msgs.push(first.msg, { role: 'toolResult', toolCallId: call.id, toolName: 'read_note', content: [text('mango')], isError: false, timestamp: Date.now() } as any);
    const second = await step(env, msgs);
    assert.equal(second.msg.errorMessage, NOT_SIGNED_IN);
    assert.equal(requests(env).length, 0, 'the old process made a request after the logout');
  } finally { await env.service.close(); }
});

test('S2: a turn running at logout whose Claude Code crashes does not write claude-stderr.log again', async () => {
  const env = setup([{ steps: [{ empty: true, startDelayMs: 600 }, { crash: 'secret output\n' }] }]);
  try {
    const turn = step(env, [user('Hi')]).catch(() => undefined);
    await until(() => requests(env).length > 0, 'the turn started');
    await env.logout();
    await turn;
    assert.ok(!existsSync(join(env.paths.data, 'claude-stderr.log')), 'claude-stderr.log was written after the logout');
  } finally { await env.service.close(); }
});

test('S1: a single empty response says it was empty, without claiming a retry', async () => {
  const env = setup([{ steps: [{}] }]);
  try {
    const r = await step(env, [user('Hello')]);
    assert.equal(r.msg.errorMessage, "Claude Code's answer was empty: no text and no tool calls");
  } finally { await env.service.close(); }
});
