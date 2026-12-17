// The summary asked as a continuation of the conversation (idle compaction, S2): the service records, per pi session, the
// context of the last answer it served with tools, and `continueConversation` sends exactly that conversation plus one
// user message through the normal path, so the warm process (or a native resume) continues it and the prompt cache is read.
// Against the scripted fake `claude`; test/conformance/idle-compaction.conformance.ts checks it on the pinned binary.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { dataPaths, PROVIDER_ID } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import { ContinuationError, openClaudeService, WARM_IDLE_MS, type ExtraUsageHooks } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true };
const ASK = 'SUMMARIZE-NOW: reply only with the summary. Do not call tools.';
const HAIKU = claudeModel('claude-haiku-5-5')!;
const SONNET = claudeModel('claude-sonnet-5-5')!;

function setup(script: unknown[], options: { settings?: () => ClaudeSettings; extraUsage?: ExtraUsageHooks } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-idle-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const service = openClaudeService({ paths, binary: async () => FAKE, settings: options.settings ?? (() => SETTINGS), ...(options.extraUsage ? { extraUsage: options.extraUsage } : {}) });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const traceFile = join(paths.data, 'trace', 's1.jsonl');
  const trace = (): any[] => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { paths, service, log, trace };
}
type Env = ReturnType<typeof setup>;

const tools = [{ name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } }];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
async function step(env: Env, messages: Message[], extra: { tools?: typeof tools } & SimpleStreamOptions = {}) {
  const { tools: toolList = tools, ...options } = extra;
  const stream = env.service.streamSimple(HAIKU, normalizeContext({ systemPrompt: 'You are pi.', messages, tools: toolList }), { sessionId: 's1', ...options });
  for await (const _ of stream) { /* drain */ }
  return stream.result();
}
const spawns = (env: Env) => env.log().filter((l) => l.kind === 'spawn');
const userInputs = (env: Env) => env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content);
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
const until = async (what: string, ok: () => boolean) => {
  const end = Date.now() + 8000;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
  assert.ok(ok(), what);
};

/** A conversation of two answers; returns its messages as pi keeps them. */
async function converse(env: Env, extra: SimpleStreamOptions = {}): Promise<Message[]> {
  const messages: Message[] = [user('hello')];
  messages.push(await step(env, messages, extra), user('more'));
  messages.push(await step(env, messages, extra));
  return messages;
}

test('the warm idle time is a constant of the provider: 55 minutes', () => {
  assert.equal(WARM_IDLE_MS, 55 * 60_000);
});

test('the last answer of a session served with tools is recorded; nothing else is', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'reviewed' }, { toolCalls: [{ name: 'read_note', args: { name: 'x' } }] }] }]);
  try {
    assert.equal(env.service.lastEnd('s1'), undefined, 'nothing served yet');
    const messages: Message[] = [user('hello')];
    const first = await step(env, messages);
    assert.deepEqual(env.service.lastEnd('s1'), { model: { provider: PROVIDER_ID, id: 'claude-haiku-5-5' }, timestamp: first.timestamp, responseId: first.responseId });
    assert.equal(env.service.lastEnd('s2'), undefined, 'another session has its own');
    // A call with no tools (a reviewer, pi\'s own compaction) of the same session records nothing and clears nothing.
    messages.push(first, user('second'));
    await step(env, [user('one-shot')], { tools: [] });
    assert.equal(env.service.lastEnd('s1')!.timestamp, first.timestamp);
    // An answer that ends in a tool call leaves the conversation open: nothing to continue as a summary.
    const second = await step(env, messages);
    assert.equal(second.stopReason, 'toolUse');
    assert.equal(env.service.lastEnd('s1'), undefined);
  } finally { await env.service.close(); }
});

test('an error or an abort of the last turn clears the record', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { error: 'boom' }] }]);
  try {
    const messages: Message[] = [user('hello')];
    messages.push(await step(env, messages), user('second'));
    assert.ok(env.service.lastEnd('s1'));
    assert.equal((await step(env, messages)).stopReason, 'error');
    assert.equal(env.service.lastEnd('s1'), undefined);
  } finally { await env.service.close(); }
});

test('the summary request is the conversation plus one user message, in the same warm process, with no output limit of its own', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: '## Summary\nBODY' }] }]);
  try {
    const messages = await converse(env);
    const end = env.service.lastEnd('s1')!;
    const before = env.log().filter((l) => l.kind === 'request').at(-1).messages;
    const done = await env.service.continueConversation('s1', ASK, { model: { provider: PROVIDER_ID, id: 'claude-haiku-5-5' } });
    assert.equal(done.text, '## Summary\nBODY');
    assert.equal(done.message.stopReason, 'stop');
    assert.equal(done.message.usage.output > 0, true, 'its usage is the summary turn\'s');

    assert.equal(spawns(env).length, 1, 'the warm process continued it');
    assert.deepEqual(userInputs(env), [[{ type: 'text', text: 'hello' }], [{ type: 'text', text: 'more' }], [{ type: 'text', text: ASK }]],
      'exactly one message more than the conversation');
    const requests = env.log().filter((l) => l.kind === 'request');
    assert.equal(requests.length, 3);
    const sent = requests.at(-1).messages;
    assert.deepEqual(sent.slice(0, before.length), before, 'the request starts with the last request of the conversation (the cached prefix)');
    assert.deepEqual(sent.slice(before.length).map((m: any) => [m.role, m.content.map((b: any) => b.text)]), [['assistant', ['two']], ['user', [ASK]]]);
    assert.equal(spawns(env)[0].env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined, 'no maxTokens');
    assert.deepEqual(env.service.lastEnd('s1'), end, 'the summary turn is not the conversation\'s last answer');
    assert.equal(messages.length, 4);
    assert.ok(env.trace().some((e) => e.event === 'decision' && e.decision === 'continued-user-input'));
  } finally { await env.service.close(); }
});

test('the summary turn carries the options of the conversation\'s last turn (output limit, reasoning, session), so no process is rebuilt', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: 'SUMMARY' }] }]);
  try {
    await converse(env, { maxTokens: 9000, reasoning: 'medium' });
    assert.equal(spawns(env).length, 1);
    const done = await env.service.continueConversation('s1', ASK);
    assert.equal(done.text, 'SUMMARY');
    assert.equal(spawns(env).length, 1, 'a different maxTokens, or thinking switched, would start a new process');
    assert.equal(spawns(env)[0].env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '9000');
    assert.equal(flag(spawns(env)[0].args, '--effort'), 'medium');
  } finally { await env.service.close(); }
});

test('the conversation goes on without the summary turn: the warm process that holds it is closed and the next process resumes natively before it', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: 'SUMMARY-BODY' }, { text: 'three' }] }]);
  try {
    const messages = await converse(env);
    await env.service.continueConversation('s1', ASK);
    messages.push(user('third'));
    const reply = await step(env, messages);
    assert.deepEqual(reply.content, [{ type: 'text', text: 'three' }]);
    const [first, second] = spawns(env);
    assert.equal(spawns(env).length, 2);
    assert.equal(flag(second.args, '--resume'), flag(first.args, '--session-id'), 'a native resume of the same conversation');
    assert.ok(flag(second.args, '--resume-session-at'));
    const sent = JSON.stringify(env.log().filter((l) => l.kind === 'request').at(-1).messages);
    assert.ok(!sent.includes('SUMMARY-BODY') && !sent.includes('SUMMARIZE-NOW'), 'the side turn is not in the next request');
    assert.ok(env.trace().some((e) => e.event === 'process-end' && e.cause === 'session-sibling'));
    assert.deepEqual(env.trace().filter((e) => e.event === 'decision' && e.decision === 'new-process').map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['native', undefined]]);
  } finally { await env.service.close(); }
});

test('no recorded conversation, or another model than the conversation\'s: it refuses before anything is sent', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: 'never' }] }]);
  try {
    await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'no-context');
    assert.equal(spawns(env).length, 0, 'no process for it');
    await converse(env);
    const sentBefore = userInputs(env).length;
    await assert.rejects(env.service.continueConversation('s1', ASK, { model: { provider: PROVIDER_ID, id: SONNET.id } }),
      (e: unknown) => e instanceof ContinuationError && e.reason === 'model-changed');
    await assert.rejects(env.service.continueConversation('s1', ASK, { model: { provider: 'other', id: HAIKU.id } }),
      (e: unknown) => e instanceof ContinuationError && e.reason === 'model-changed');
    assert.equal(userInputs(env).length, sentBefore, 'nothing was sent');
  } finally { await env.service.close(); }
});

test('a summary turn that calls a tool is discarded: its process, which waits for the result, is closed, and the conversation is unchanged', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { toolCalls: [{ name: 'read_note', args: { name: 'x' } }] }, { text: 'three' }] }]);
  try {
    const messages = await converse(env);
    const end = env.service.lastEnd('s1');
    await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'tool-call');
    assert.deepEqual(env.service.lastEnd('s1'), end);
    await until('the process closed', () => env.trace().some((e) => e.event === 'process-end' && e.cause === 'side-turn-tool-call'));
    messages.push(user('third'));
    assert.deepEqual((await step(env, messages)).content, [{ type: 'text', text: 'three' }]);
    assert.equal(spawns(env).length, 2, 'the next turn starts a process; the one waiting for a tool result is not left in the pool');
  } finally { await env.service.close(); }
});

test('a summary turn that errors, is empty or is aborted is refused with its reason, and the record stays', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { error: 'boom' }, { text: '   ' }, { text: 'late' }] }]);
  try {
    await converse(env);
    const end = env.service.lastEnd('s1');
    await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'error' && /boom/.test(e.message));
    assert.deepEqual(env.service.lastEnd('s1'), end);
    await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'empty');
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(env.service.continueConversation('s1', ASK, { signal: aborted.signal }), (e: unknown) => e instanceof ContinuationError && e.reason === 'aborted');
    assert.deepEqual(env.service.lastEnd('s1'), end);
  } finally { await env.service.close(); }
});

test('closing the service forgets the records', async () => {
  const env = setup([{ steps: [{ text: 'one' }] }]);
  await step(env, [user('hello')]);
  assert.ok(env.service.lastEnd('s1'));
  await env.service.close();
  assert.equal(env.service.lastEnd('s1'), undefined);
  await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'no-context');
});

test('with idle compaction off nothing of the conversation is recorded (and what was recorded is dropped); on, the default records it', async () => {
  for (const [name, idleCompaction] of [['off', 'off'], ['default', undefined], ['200k', '200k']] as const) {
    const settings: ClaudeSettings = { ...SETTINGS, ...(idleCompaction ? { idleCompaction } : {}) };
    const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }] }], { settings: () => settings });
    try {
      const first = await step(env, [user('hello')]);
      assert.equal(first.stopReason, 'stop');
      if (idleCompaction === 'off') {
        assert.equal(env.service.lastEnd('s1'), undefined, name);
        await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'no-context');
      } else {
        assert.equal(env.service.lastEnd('s1')?.timestamp, first.timestamp, name);
      }
    } finally { await env.service.close(); }
  }
  // Turned off after a turn was recorded: the next turn drops the entry.
  let current: ClaudeSettings = SETTINGS;
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }] }], { settings: () => current });
  try {
    const messages: Message[] = [user('hello')];
    messages.push(await step(env, messages), user('again'));
    assert.ok(env.service.lastEnd('s1'));
    current = { ...SETTINGS, idleCompaction: 'off' };
    assert.equal((await step(env, messages)).stopReason, 'stop');
    assert.equal(env.service.lastEnd('s1'), undefined, 'turned off: the recorded conversation is dropped');
  } finally { await env.service.close(); }
});

// The summary turn is a side turn: it never shows the Extra Usage dialog. Strict and allow are as for any turn.
const hooks = () => {
  const asked: string[] = [];
  const warned: string[] = [];
  const extra: ExtraUsageHooks = { allowed: new Set(), declined: new Set(), blocked: new Map(), ask: async (s) => { asked.push(s); return true; }, warn: (t) => warned.push(t) };
  return { asked, warned, extra };
};
const askSettings: ClaudeSettings = { ...SETTINGS, extraUsage: 'ask' };

test('a summary turn billed to Extra Usage in ask mode is not asked about: it fails with reason extra-usage, the session is not declined, and a normal turn still asks', async () => {
  const h = hooks();
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { overageInUse: true, text: 'SUMMARY' }, { overageInUse: true, text: 'three' }] }], { settings: () => askSettings, extraUsage: h.extra });
  try {
    const messages = await converse(env);
    const end = env.service.lastEnd('s1');
    await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'extra-usage' && /Extra Usage/.test(e.message));
    assert.deepEqual(h.asked, [], 'no dialog');
    assert.equal(h.extra.declined!.has('s1'), false, 'the session is not marked declined');
    assert.equal(h.extra.allowed!.has('s1'), false);
    assert.deepEqual(h.warned, []);
    assert.deepEqual(env.service.lastEnd('s1'), end, 'the conversation is as it was');
    // A normal turn of the same session still asks (and a yes allows it).
    messages.push(user('third'));
    const reply = await step(env, messages);
    assert.equal(reply.stopReason, 'stop');
    assert.equal(h.asked.length, 1);
    assert.ok(h.extra.allowed!.has('s1'));
  } finally { await env.service.close(); }
});

test('a summary turn in ask mode with the session already allowed goes on (warned, not asked); allow mode warns; strict stops it', async () => {
  const allowedHooks = hooks();
  allowedHooks.extra.allowed!.add('s1');
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { overageInUse: true, text: 'SUMMARY' }] }], { settings: () => askSettings, extraUsage: allowedHooks.extra });
  try {
    await converse(env);
    assert.equal((await env.service.continueConversation('s1', ASK)).text, 'SUMMARY');
    assert.deepEqual(allowedHooks.asked, []);
    assert.equal(allowedHooks.warned.length, 1);
  } finally { await env.service.close(); }

  const allow = hooks();
  const envAllow = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { overageInUse: true, text: 'SUMMARY' }] }], { settings: () => ({ ...SETTINGS, extraUsage: 'allow' }), extraUsage: allow.extra });
  try {
    await converse(envAllow);
    assert.equal((await envAllow.service.continueConversation('s1', ASK)).text, 'SUMMARY');
    assert.equal(allow.warned.length, 1);
  } finally { await envAllow.service.close(); }

  const strict = hooks();
  const envStrict = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { overageInUse: true, text: 'SUMMARY' }] }], { settings: () => SETTINGS, extraUsage: strict.extra });
  try {
    await converse(envStrict);
    await assert.rejects(envStrict.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'error' && /extra usage: strict/.test(e.message));
    assert.ok(strict.extra.blocked!.has('s1'));
  } finally { await envStrict.service.close(); }
});

test('a session that declined Extra Usage: the summary turn stops before anything is sent, with reason extra-usage, and asks nothing', async () => {
  const h = hooks();
  h.extra.declined!.add('s1');
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: 'never' }] }], { settings: () => askSettings, extraUsage: h.extra });
  try {
    // The conversation turns went before the decline.
    h.extra.declined!.delete('s1');
    await converse(env);
    h.extra.declined!.add('s1');
    const sent = userInputs(env).length;
    await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'extra-usage');
    assert.equal(userInputs(env).length, sent, 'nothing was sent');
    assert.deepEqual(h.asked, []);
  } finally { await env.service.close(); }
});

test('a billing report that came after the last answer is not asked about by the summary turn: it stops, the warm process stays, and the next normal turn asks', async () => {
  const h = hooks();
  const env = setup([{ steps: [{ text: 'one' }, { overageInUse: true, billingDelayMs: 300, text: 'two' }, { text: 'never' }, { overageInUse: true, text: 'three' }] }], { settings: () => askSettings, extraUsage: h.extra });
  try {
    const messages = await converse(env);
    await until('the late report was sent', () => env.log().some((l) => l.kind === 'late-billing'));
    await new Promise((r) => setTimeout(r, 50));
    const sent = userInputs(env).length;
    await assert.rejects(env.service.continueConversation('s1', ASK), (e: unknown) => e instanceof ContinuationError && e.reason === 'extra-usage');
    assert.deepEqual(h.asked, []);
    assert.equal(h.extra.declined!.has('s1'), false);
    assert.equal(userInputs(env).length, sent, 'nothing was sent');
    assert.equal(spawns(env).length, 1, 'the warm process was kept');
    messages.push(user('third'));
    assert.equal((await step(env, messages)).stopReason, 'stop');
    assert.equal(h.asked.length, 1, 'the owner is asked at their own turn');
  } finally { await env.service.close(); }
});
