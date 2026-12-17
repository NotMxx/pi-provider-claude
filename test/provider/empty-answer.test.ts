// A turn whose last response has nothing in it (no text, no calls, only thinking, or cut by the output limit) ends as an error that
// says so, never a blank stop; Claude Code's own follow-up requests in a turn are capped. Through the service with the fake Claude.
import assert from 'node:assert/strict';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { MAX_FOLLOW_UPS } from '../../src/provider/provider.ts';
import { until } from '../fixtures/until.ts';
import { answer, setup, text, user, type Env } from '../fixtures/fake-service.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const ghost = { name: 'Ghost', args: { name: 'x' } };
const requests = (env: Env) => env.log().filter((l) => l.kind === 'request');

test('an empty reply and an empty retry: the turn is an error naming the empty answer, never a blank stop', async () => {
  const env = setup([{ steps: [{ empty: true }, {}] }]);
  try {
    const r = await answer(env, [user('Hello')]);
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

test('a single response with no content and no calls is that error too', async () => {
  const env = setup([{ steps: [{}] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage ?? '', /answer was empty/);
  } finally { await env.service.close(); }
});

// Claude Code (the pinned binary) nudges once after a thinking-only response and ends the turn with a successful
// empty result when the retry is thinking-only too; thinking alone shows nothing, so that last response is empty.
test('a last response with only thinking is that error too (nothing to show)', async () => {
  const env = setup([{ steps: [{ thinking: { text: 'Hmm.', signature: 'sig' } }] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage ?? '', /answer was empty/);
  } finally { await env.service.close(); }
});

test('thinking followed by text is an answer', async () => {
  const env = setup([{ steps: [{ thinking: { text: 'Hmm.', signature: 'sig' }, text: 'Hi.' }] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop');
    assert.deepEqual(r.msg.content.map((b: any) => b.type), ['thinking', 'text']);
  } finally { await env.service.close(); }
});

test('an empty response after calls Claude Code answered itself is that error too', async () => {
  const env = setup([{ steps: [{ toolCalls: [ghost] }, {}] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage ?? '', /answer was empty/);
  } finally { await env.service.close(); }
});

test('a last response cut by the output limit with nothing shown is an error naming the limit', async () => {
  for (const first of [{ stop: 'max_tokens' }, { stop: 'max_tokens', thinking: { text: 'Hmm.', signature: 'sig' } }]) {
    const env = setup([{ steps: [first] }]);
    try {
      const r = await answer(env, [user('Hello')]);
      assert.equal(r.msg.stopReason, 'error');
      assert.match(r.msg.errorMessage ?? '', /output limit/);
      assert.doesNotMatch(r.msg.errorMessage ?? '', /answer was empty/);
    } finally { await env.service.close(); }
  }
});

test('text shown before calls Claude Code answered itself is the answer when the follow-up is empty', async () => {
  const env = setup([{ steps: [{ text: 'Let me check.', toolCalls: [ghost] }, {}] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content.filter((b: any) => b.type !== 'thinking'), [text('Let me check.')]);
  } finally { await env.service.close(); }
});

test('Claude Code going on by itself is capped: past the cap the turn is an error and no further request is awaited', async () => {
  const env = setup([{ steps: [...Array.from({ length: MAX_FOLLOW_UPS + 4 }, () => ({ empty: true })), { text: 'Too late.' }] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.equal(r.msg.errorMessage, `Claude Code went on by itself more than ${MAX_FOLLOW_UPS} times in one turn; the turn was stopped`);
    assert.deepEqual(r.msg.content, []);
    assert.equal(r.kinds.at(-1), 'error');
  } finally { await env.service.close(); }
});

test('Claude Code going on by itself exactly as many times as the cap is still an answer', async () => {
  const env = setup([{ steps: [...Array.from({ length: MAX_FOLLOW_UPS }, () => ({ empty: true })), { text: 'Just in time.' }] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Just in time.')]);
    assert.equal(requests(env).length, MAX_FOLLOW_UPS + 1);
  } finally { await env.service.close(); }
});

test('two empty replies then text: pi gets the text with the usage of the three requests', async () => {
  const env = setup([{ steps: [{ empty: true }, { empty: true }, { text: 'Third time.' }] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Third time.')]);
    assert.equal(r.msg.usage.input, 30);
  } finally { await env.service.close(); }
});

test('a hidden call to a tool pi lacks is removed and the follow-up is the answer', async () => {
  const env = setup([{ steps: [{ text: 'Let me check.', toolCalls: [ghost] }, { text: 'Without it, then.' }] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Let me check.'), text('Without it, then.')]);
  } finally { await env.service.close(); }
});

test('a single empty response says it was empty, without claiming a retry', async () => {
  const env = setup([{ steps: [{}] }]);
  try {
    const r = await answer(env, [user('Hello')]);
    assert.equal(r.msg.errorMessage, "Claude Code's answer was empty: no text and no tool calls");
  } finally { await env.service.close(); }
});
