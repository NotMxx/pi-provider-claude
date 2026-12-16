// The conversion of pi's transcript to the Anthropic messages a cold Claude Code process resumes from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROVIDER_ID } from '../../src/env.ts';
import * as piAi from '@earendil-works/pi-ai';
import { fingerprint, sessionFile, systemReminder, toAnthropic, TOOL_PREFIX, toolId } from '../../src/provider/history.ts';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (content: any[], extra: Record<string, unknown> = {}): any =>
  ({ role: 'assistant', api: 'claude-code-process', provider: PROVIDER_ID, model: 'claude-opus-5-5', usage, stopReason: 'toolUse', timestamp: 1, content, ...extra });

test('the tool prefix names pi\'s in-process MCP server', () => {
  assert.equal(TOOL_PREFIX, 'mcp__pi__');
});

test('thinking with its signature is kept for a process that thinks with the model that wrote it; without a signature, from another provider or model, or for a process that does not think, it is left out', () => {
  const ours = assistant([
    { type: 'thinking', thinking: 'look it up', thinkingSignature: 'sig-1' },
    { type: 'thinking', thinking: '[Reasoning redacted]', thinkingSignature: 'opaque', redacted: true },
    { type: 'text', text: 'Checking.' },
    { type: 'toolCall', id: 'call|1', name: 'read', arguments: { path: 'a' } },
  ]);
  const unsigned = assistant([{ type: 'thinking', thinking: 'no sig' }, { type: 'text', text: 'Hi.' }], { stopReason: 'stop' });
  const foreign = assistant([{ type: 'thinking', thinking: 'theirs', thinkingSignature: 'x' }, { type: 'text', text: 'Yo.' }], { provider: 'anthropic', stopReason: 'stop' });
  const messages: any[] = [
    { role: 'system', content: 'You are pi.', timestamp: 1 },
    { role: 'user', content: 'go', timestamp: 1 },
    ours,
    { role: 'toolResult', toolCallId: 'call|1', toolName: 'read', content: [{ type: 'text', text: 'A' }], isError: false, timestamp: 1 },
    unsigned,
    { role: 'user', content: 'again', timestamp: 1 },
    foreign,
  ];
  assert.deepEqual(toAnthropic(messages, { thinkingModel: 'claude-opus-5-5' }), [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'look it up', signature: 'sig-1' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: 'Checking.' },
      { type: 'tool_use', id: 'call_1', name: 'mcp__pi__read', input: { path: 'a' } },
    ] },
    { role: 'user', content: [{ tool_use_id: 'call_1', type: 'tool_result', content: [{ type: 'text', text: 'A' }] }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Hi.' }] },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Yo.' }] },
  ]);
  const plain = toAnthropic(messages, {});
  const otherModel = toAnthropic(messages, { thinkingModel: 'claude-sonnet-5-5' });
  assert.deepEqual(otherModel, plain, 'a signature is valid only for the model that produced it');
  assert.ok(plain.every((m) => m.content.every((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking')));
});

test('a failed or aborted answer is not part of the history, and the session file chains its entries', () => {
  const messages: any[] = [
    { role: 'user', content: 'a', timestamp: 1 },
    assistant([{ type: 'text', text: 'half' }], { stopReason: 'error' }),
    assistant([{ type: 'text', text: 'cut' }], { stopReason: 'aborted' }),
    { role: 'user', content: 'b', timestamp: 1 },
  ];
  const history = toAnthropic(messages, {});
  assert.deepEqual(history, [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }]);
  const lines = sessionFile([...history, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }], '/w', 'm').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].parentUuid, null);
  assert.equal(lines[1].parentUuid, lines[0].uuid);
  assert.equal(lines[1].message.stop_reason, 'end_turn');
});

test('a fingerprint ignores what pi adds around a message: signatures, usage, timestamps', () => {
  const a = assistant([{ type: 'thinking', thinking: 'x', thinkingSignature: 's1' }, { type: 'text', text: 'y' }]);
  const b = { ...assistant([{ type: 'thinking', thinking: 'x', thinkingSignature: 's2' }, { type: 'text', text: 'y' }]), timestamp: 99, usage: { ...usage, input: 5 } };
  assert.equal(fingerprint(a), fingerprint(b));
  assert.notEqual(fingerprint(a), fingerprint(assistant([{ type: 'text', text: 'y' }])));
});

test('tool ids are capped at 64 characters after the character replacement, the same on the call and its result; ids of 64 or fewer are unchanged', () => {
  const long = `call|${'x'.repeat(100)}`;
  const exact = 'y'.repeat(64);
  const short = 'toolu_01-A_b';
  const capped = `call_${'x'.repeat(59)}`;
  const messages: any[] = [
    { role: 'user', content: 'go', timestamp: 1 },
    assistant([{ type: 'toolCall', id: long, name: 'read', arguments: {} }, { type: 'toolCall', id: exact, name: 'read', arguments: {} }, { type: 'toolCall', id: short, name: 'read', arguments: {} }]),
    ...[long, exact, short].map((id) => ({ role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text: 'A' }], isError: false, timestamp: 1 })),
  ];
  const [, asked, answered] = toAnthropic(messages, {});
  assert.deepEqual(asked!.content.map((b) => b.id), [capped, exact, short]);
  assert.deepEqual(answered!.content.map((b) => b.tool_use_id), [capped, exact, short]);
  assert.equal(capped.length, 64);
  assert.equal(toolId('a'.repeat(65)), 'a'.repeat(64));
  assert.equal(toolId('a|'.repeat(40)), 'a_'.repeat(32));
});

const reminder = (text: string) => `<system-reminder>\n${text}\n</system-reminder>`;

test('a later system message is a reminder as pi-ai renders it: content only, sections updated, sections removed, several joined', () => {
  const contentOnly: any = { role: 'system', content: 'Be brief.', timestamp: 1 };
  const blocks: any = { role: 'system', content: [{ type: 'text', text: 'One.' }, { type: 'text', text: 'Two.' }], timestamp: 1 };
  const updated: any = { role: 'system', content: 'New rules.', sections: { Style: 'Be terse.' }, timestamp: 1 };
  const removed: any = { role: 'system', content: '', sections: { Style: null }, timestamp: 1 };
  assert.equal(systemReminder([contentOnly]), reminder('Be brief.'));
  assert.equal(systemReminder([blocks]), reminder('One.\nTwo.'));
  assert.equal(systemReminder([updated]), reminder('New rules.\n\nUpdated system prompt section "Style":\n\nBe terse.'));
  assert.equal(systemReminder([removed]), reminder('Removed system prompt section "Style".'));
  assert.equal(systemReminder([contentOnly, updated, removed]), reminder(['Be brief.', 'New rules.\n\nUpdated system prompt section "Style":\n\nBe terse.', 'Removed system prompt section "Style".'].join('\n\n')));
  for (const m of [contentOnly, blocks, updated, removed]) assert.equal(systemReminder([m]), reminder(piAi.renderSystemMessageUpdate(m)), 'the text is pi-ai\'s own');
  assert.equal(systemReminder([{ role: 'system', content: '', timestamp: 1 } as any]), '', 'a message that says nothing is no reminder');
});

test('a malformed system message never throws: what is renderable is rendered', () => {
  const missing: any = { role: 'system', sections: { Style: 'Be terse.' }, timestamp: 1 };
  const nulled: any = { role: 'system', content: null, sections: { Style: null }, timestamp: 1 };
  const noText: any = { role: 'system', content: [{ type: 'text' }, { type: 'text', text: 'Kept.' }, { type: 'image' }, null], timestamp: 1 };
  const badSections: any = { role: 'system', content: 'Hi.', sections: 'oops', timestamp: 1 };
  const badValue: any = { role: 'system', content: 'Hi.', sections: { A: 3, B: 'ok' }, timestamp: 1 };
  assert.equal(systemReminder([missing]), reminder('Updated system prompt section "Style":\n\nBe terse.'));
  assert.equal(systemReminder([nulled]), reminder('Removed system prompt section "Style".'));
  assert.equal(systemReminder([noText]), reminder('Kept.'));
  assert.equal(systemReminder([badSections]), reminder('Hi.'));
  assert.equal(systemReminder([badValue]), reminder('Hi.\n\nUpdated system prompt section "B":\n\nok'));
  assert.equal(systemReminder([{ role: 'system' } as any, { role: 'system', content: 7 } as any]), '');
});
