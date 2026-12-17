// After /claude-logout no process started before it answers another turn: the warm process of every session is retired, tool
// results are not delivered to it, and a turn running at the time finishes but is not followed by another from that process.
// Through the service with the fake Claude, and the command for the logout.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import type { Message } from '@earendil-works/pi-ai';
import { openClaudeService } from '../../src/provider/provider.ts';
import { until } from '../fixtures/until.ts';
import { answer, FAKE, NOT_SIGNED_IN, setup, settings, text, user, type Env } from '../fixtures/fake-service.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const spawns = (env: Env) => env.log().filter((l) => l.kind === 'spawn');
const requests = (env: Env) => env.log().filter((l) => l.kind === 'request');

test('after /claude-logout a warm process does not answer the next turn: it is retired and the sign-in check says not signed in', async () => {
  const env = setup([{ steps: [{ text: 'First.' }, { text: 'Must not be answered.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const first = await answer(env, messages);
    assert.deepEqual(first.msg.content, [text('First.')]);
    await env.logout();
    messages.push(first.msg, user('Again'));
    const second = await answer(env, messages);
    assert.equal(second.msg.stopReason, 'error');
    assert.equal(second.msg.errorMessage, NOT_SIGNED_IN);
    assert.deepEqual(second.msg.content, []);
    assert.equal(env.log().filter((l) => l.kind === 'request').length, 0, 'the old process made no request for the second turn (the log went with the logout)');
    assert.equal(env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').length, 0, 'the second turn was never sent to it');
    await until(() => env.trace().some((e) => e.event === 'process-end' && e.cause === 'logged-out'), 'the old process ended with cause logged-out');
    assert.ok(env.trace().some((e) => e.event === 'skip' && e.reason === 'logged-out'), 'the trace says why it was not continued');
  } finally { await env.service.close(); }
});

test('a turn already streaming when the owner signs out finishes; the one after it is not answered by that process', async () => {
  const env = setup([{ steps: [{ text: 'A slow first answer.', slowMs: 150 }, { text: 'Must not be answered.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    const turn = answer(env, messages);
    await until(() => env.log().some((l) => l.kind === 'request'), 'the turn started');
    await env.logout();
    const first = await turn;
    assert.equal(first.msg.stopReason, 'stop', first.msg.errorMessage);
    assert.deepEqual(first.msg.content, [text('A slow first answer.')]);
    messages.push(first.msg, user('Again'));
    const second = await answer(env, messages);
    assert.equal(second.msg.errorMessage, NOT_SIGNED_IN);
  } finally { await env.service.close(); }
});

test('a process that started after the logout is continued as usual', async () => {
  const env = setup([{ steps: [{ text: 'One.' }, { text: 'Two.' }] }]);
  try {
    await env.logout();
    // Signed in again: the config folder and the script are back.
    mkdirSync(env.paths.configDir, { recursive: true });
    writeFileSync(join(env.paths.configDir, 'script.json'), JSON.stringify([{ steps: [{ text: 'One.' }, { text: 'Two.' }] }]));
    (env as any).service = openClaudeService({ paths: env.paths, binary: async () => FAKE, settings });
    const messages: Message[] = [user('Hello')];
    messages.push((await answer(env, messages)).msg, user('Again'));
    const second = await answer(env, messages);
    assert.deepEqual(second.msg.content, [text('Two.')]);
    assert.equal(spawns(env).length, 1, 'one process answered both turns');
  } finally { await env.service.close(); }
});

test('with no logout a warm process continues the conversation', async () => {
  const env = setup([{ steps: [{ text: 'One.' }, { text: 'Two.' }] }]);
  try {
    const messages: Message[] = [user('Hello')];
    messages.push((await answer(env, messages)).msg, user('Again'));
    const second = await answer(env, messages);
    assert.equal(second.msg.stopReason, 'stop', second.msg.errorMessage);
    assert.deepEqual(second.msg.content, [text('Two.')]);
    assert.equal(spawns(env).length, 1);
    assert.ok(env.trace().some((e) => e.event === 'decision' && e.decision === 'continued-user-input'));
  } finally { await env.service.close(); }
});

test('logout retires another session\'s warm process too', async () => {
  const env = setup([{ steps: [{ text: 'One.' }] }, { steps: [{ text: 'Two.' }] }]);
  try {
    await answer(env, [user('Hi')], { sessionId: 'A' });
    await env.logout();
    const b = await answer(env, [user('Other')], { sessionId: 'B' });
    assert.equal(b.msg.errorMessage, NOT_SIGNED_IN);
    const traceA = join(env.paths.data, 'trace', 'A.jsonl');
    await until(() => existsSync(traceA) && readFileSync(traceA, 'utf8').includes('"cause":"logged-out"'), 'A\'s process ended as logged-out');
  } finally { await env.service.close(); }
});

test('tool results after logout are not delivered to the old process', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'n' } }] }, { text: 'Must not.' }] }]);
  try {
    const msgs: Message[] = [user('Hi')];
    const first = await answer(env, msgs);
    const call: any = first.msg.content.find((c: any) => c.type === 'toolCall');
    await env.logout();
    // The logout removes the config folder, the fake's log with it: whatever is logged from here on came after it.
    msgs.push(first.msg, { role: 'toolResult', toolCallId: call.id, toolName: 'read_note', content: [text('mango')], isError: false, timestamp: Date.now() } as any);
    const second = await answer(env, msgs);
    assert.equal(second.msg.errorMessage, NOT_SIGNED_IN);
    assert.equal(requests(env).length, 0, 'the old process made a request after the logout');
  } finally { await env.service.close(); }
});

test('a turn running at logout whose Claude Code crashes does not write claude-stderr.log again', async () => {
  const env = setup([{ steps: [{ empty: true, startDelayMs: 600 }, { crash: 'secret output\n' }] }]);
  try {
    const turn = answer(env, [user('Hi')]).catch(() => undefined);
    await until(() => requests(env).length > 0, 'the turn started');
    await env.logout();
    await turn;
    assert.ok(!existsSync(join(env.paths.data, 'claude-stderr.log')), 'claude-stderr.log was written after the logout');
  } finally { await env.service.close(); }
});
