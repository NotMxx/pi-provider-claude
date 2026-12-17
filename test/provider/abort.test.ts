// An abort that arrives while the provider holds the stream: after the whole answer was buffered, while events are queued, or
// while the ask dialog of the Extra Usage guard is open. The turn ends aborted, with one terminal event, and nothing follows it.
import assert from 'node:assert/strict';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type AssistantMessageEvent } from '@earendil-works/pi-ai';
import { claudeModel } from '../../src/models.ts';
import { until } from '../fixtures/until.ts';
import { setup, tools, turn, user } from '../fixtures/fake-service.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 15_000 }, fn);

test('an abort after the whole answer was buffered still ends aborted, with one terminal event', async () => {
  const env = setup([{ steps: [{ text: 'short answer' }] }], { mode: 'ask' });
  try {
    const c = new AbortController();
    const r = await turn(env, [user('Hi')], { signal: c.signal }, (e) => { if (e.type === 'text_delta') c.abort(); });
    assert.equal(r.terminals, 1);
    assert.equal(r.msg.stopReason, 'aborted', `got ${r.msg.stopReason}: ${r.events.map((e) => e.type).join(',')}`);
    assert.equal(r.msg.errorMessage, 'Request was aborted');
  } finally { await env.service.close(); }
});

test('an abort while the ask dialog is open ends aborted; a late yes emits nothing more', async () => {
  let answer!: (v: boolean) => void;
  const env = setup([{ steps: [{ overageInUse: true, text: 'billed' }] }], { mode: 'ask', extraUsage: { ask: () => new Promise((r) => { answer = r; }), warn: () => {}, allowed: new Set() } });
  try {
    const c = new AbortController();
    const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages: [user('Hi')], tools }), { sessionId: 's1', signal: c.signal });
    const events: AssistantMessageEvent[] = [];
    const reading = (async () => { for await (const e of stream) events.push(e); })();
    await until(() => answer, 'the owner to be asked');
    c.abort();
    setTimeout(() => answer(true), 200);
    await reading;
    const msg = await stream.result();
    assert.equal(msg.stopReason, 'aborted');
    assert.equal(events.filter((e) => e.type === 'done' || e.type === 'error').length, 1);
  } finally { await env.service.close(); }
});

test('an abort while events are already queued ends aborted (abort raised from onProviderStreamEvent after a pause)', async () => {
  const env = setup([{ steps: [{ text: 'a fairly short answer' }] }], { mode: 'ask' });
  try {
    const c = new AbortController();
    let once = false;
    const r = await turn(env, [user('Hi')], {
      signal: c.signal,
      onProviderStreamEvent: async (e: any) => {
        if (!once && e.type === 'stream_event' && e.event?.type === 'message_start') { once = true; await new Promise((res) => setTimeout(res, 150)); c.abort(); }
      },
    });
    assert.equal(r.terminals, 1);
    assert.equal(r.msg.stopReason, 'aborted', `got ${r.msg.stopReason}: ${r.events.map((e) => e.type).join(',')}`);
  } finally { await env.service.close(); }
});
