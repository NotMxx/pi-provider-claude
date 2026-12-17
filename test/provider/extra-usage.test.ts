// The Extra Usage guard through the service: every signal that a response is billed to Extra Usage counts (strict stops the turn
// with one terminal event, also after tool results in the warm process), and allow warns on every billed response.
import assert from 'node:assert/strict';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import type { Message } from '@earendil-works/pi-ai';
import { setup, turn, user } from '../fixtures/fake-service.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 15_000 }, fn);
const result = (id: string, text: string): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: 'read_note', content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });

test('rateLimitType "overage" alone counts as billed to Extra Usage (strict stops it)', async () => {
  const env = setup([{ steps: [{ overageTypeOnly: true, text: 'billed' }] }], { mode: 'strict' });
  try {
    const r = await turn(env, [user('Hi')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage!, /extra usage: strict/);
    assert.equal(r.terminals, 1);
  } finally { await env.service.close(); }
});

test('strict also stops a billed continuation after tool results in the warm process', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { overageInUse: true, text: 'billed' }] }], { mode: 'strict' });
  try {
    const messages: Message[] = [user('Hi')];
    const first = await turn(env, messages);
    assert.equal(first.msg.stopReason, 'toolUse');
    messages.push(first.msg, result('toolu_fake_1_0', 'x'));
    const second = await turn(env, messages);
    assert.equal(second.msg.stopReason, 'error');
    assert.match(second.msg.errorMessage!, /extra usage: strict/);
    assert.deepEqual(second.msg.content, []);
  } finally { await env.service.close(); }
});

test('allow warns on every billed response, tool rounds included', async () => {
  const warned: string[] = [];
  const env = setup([{ steps: [{ overageInUse: true, toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { overageInUse: true, text: 'ok' }] }], { mode: 'allow', extraUsage: { warn: (m) => warned.push(m), allowed: new Set() } });
  try {
    const messages: Message[] = [user('Hi')];
    const first = await turn(env, messages);
    messages.push(first.msg, result('toolu_fake_1_0', 'x'));
    const second = await turn(env, messages);
    assert.equal(second.msg.stopReason, 'stop');
    assert.equal(warned.length, 2);
  } finally { await env.service.close(); }
});
