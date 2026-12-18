// What the trace records for the `/claude-trace` insight lines (see test/trace-insight.test.ts for how they read it back): phase times of a
// turn, one-shot calls, a process end's calls, age and memory, and Extra Usage. Through the service against the fake `claude`;
// everything is read from the trace file, which holds metadata only.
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
import { ContinuationError, openClaudeService, type ExtraUsageHooks, type ServiceOptions } from '../../src/provider/provider.ts';
import { BILLING_WAIT_MS, rssKb } from '../../src/provider/observe.ts';
import { until } from '../fixtures/until.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const MARKER = 'ZEBRA-MARKER-7731';
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const settings = (change: Partial<ClaudeSettings> = {}): ClaudeSettings =>
  ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true, ...change });

function setup(script: unknown[], options: Partial<ServiceOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-insight-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const service = openClaudeService({ paths, binary: async () => FAKE, settings: () => settings(), ...options });
  const file = join(paths.data, 'trace', 's1.jsonl');
  const trace = (): any[] => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const raw = () => existsSync(file) ? readFileSync(file, 'utf8') : '';
  return { root, paths, service, trace, raw };
}
type Env = ReturnType<typeof setup>;

const tools = [
  { name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const result = (id: string, text: string): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: 'read_note', content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });
const call = { name: 'read_note', args: { name: 'a' } };

async function step(env: Env, messages: Message[], extra: { tools?: typeof tools } & SimpleStreamOptions = {}) {
  const { tools: toolList = tools, ...options } = extra;
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools: toolList }), { sessionId: 's1', ...options });
  const events: AssistantMessageEvent[] = [];
  for await (const e of stream) events.push(e);
  return { msg: await stream.result(), events };
}
const named = (events: any[], event: string) => events.filter((e) => e.event === event);
const whole = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

// ---------------------------------------------------------------- phase times

test('a turn end records the phase times of the round: send, first text, billing wait and how it ended, and settle', async () => {
  const env = setup([{ steps: [{ toolCalls: [call] }, { text: `Done ${MARKER}.` }] }]);
  try {
    const first = await step(env, [user('Go')]);
    const second = await step(env, [user('Go'), first.msg, result('toolu_fake_1_0', 'eggs')]);
    assert.equal(second.msg.stopReason, 'stop');
    const [a, b] = named(env.trace(), 'turn-end');
    // A tool round: the billing wait ends at the control answer; no text was shown.
    assert.ok(whole(a.sendMs) && whole(a.billingMs) && whole(a.settleMs), JSON.stringify(a));
    assert.equal(a.billingEnd, 'answer');
    assert.equal(a.firstTextMs, undefined, 'a response with no text has no first text');
    assert.ok(a.settleMs >= a.billingMs, 'the settle holds the billing wait');
    assert.ok(a.ms >= a.sendMs + a.settleMs - 2, 'the phases are parts of the turn');
    // An answer: the turn's result ends the wait; the text came after the send.
    assert.ok(whole(b.sendMs) && whole(b.firstTextMs) && whole(b.billingMs) && whole(b.settleMs), JSON.stringify(b));
    assert.equal(b.billingEnd, 'result');
    assert.ok(b.firstTextMs >= b.sendMs);
    assert.ok(!env.raw().includes(MARKER));
  } finally { await env.service.close(); }
});

test('a billing wait that is never answered ends at the ceiling, and the turn end says so', async () => {
  const env = setup([{ statusReply: 'none', steps: [{ toolCalls: [call] }] }]);
  try {
    assert.equal((await step(env, [user('Go')])).msg.stopReason, 'toolUse');
    const [a] = named(env.trace(), 'turn-end');
    assert.equal(a.billingEnd, 'timeout');
    assert.ok(a.billingMs >= 90 && a.billingMs < 1000, String(a.billingMs));
  } finally { await env.service.close(); }
});

test('a failed turn records only the phases it reached', async () => {
  const env = setup([{ steps: [{ error: 'boom' }] }]);
  try {
    assert.equal((await step(env, [user('Go')])).msg.stopReason, 'error');
    const [a] = named(env.trace(), 'turn-end');
    assert.equal(a.firstTextMs, undefined);
    assert.equal(a.billingMs, undefined);
    assert.equal(a.billingEnd, undefined);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- one-shot calls

test('a call with no tools is marked one-shot on its turn, its turn end and its process end; a call with tools is not', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }] }], { idleMs: 100, oneShotIdleMs: 100 });
  try {
    await step(env, [user('review this')], { tools: [] });
    await step(env, [user('chat')], { sessionId: 's1' });
    const events = env.trace();
    const [shot, chat] = named(events, 'turn');
    assert.equal(shot.oneShot, true);
    assert.equal(shot.tools, 0);
    assert.equal(chat.oneShot, undefined);
    const [shotEnd, chatEnd] = named(events, 'turn-end');
    assert.equal(shotEnd.oneShot, true);
    assert.equal(chatEnd.oneShot, undefined);
    await until(() => named(env.trace(), 'process-end').length === 2, 'both processes ended');
    const ends = named(env.trace(), 'process-end');
    assert.deepEqual(ends.map((e) => e.oneShot).sort(), [true, undefined]);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- process end: calls, age, memory

test('a process end records the calls the process served, its age and, on Linux, its memory when the extension stopped it', async () => {
  const env = setup([{ steps: [{ toolCalls: [call] }, { text: 'Done.' }] }], { idleMs: 300 });
  try {
    const first = await step(env, [user('Go')]);
    await step(env, [user('Go'), first.msg, result('toolu_fake_1_0', 'eggs')]);
    await until(() => named(env.trace(), 'process-end').length === 1, 'the process end in the trace');
    const [end] = named(env.trace(), 'process-end');
    assert.equal(end.cause, 'idle-timeout');
    assert.equal(end.calls, 2);
    assert.ok(whole(end.ageMs) && end.ageMs >= 300, String(end.ageMs));
    if (process.platform === 'linux') assert.ok(whole(end.rssKb) && end.rssKb > 0, `rssKb ${end.rssKb}`);
    else assert.equal(end.rssKb, undefined, 'memory is read from /proc, which only Linux has');
    assert.equal(end.oneShot, undefined);
  } finally { await env.service.close(); }
});

test('a process that left by itself has no memory figure: it was gone before anyone could read it', async () => {
  const env = setup([{ steps: [{ crash: 'bye\n' }] }]);
  try {
    assert.equal((await step(env, [user('hi')])).msg.stopReason, 'error');
    await until(() => named(env.trace(), 'process-end').length === 1, 'the process end in the trace');
    const [end] = named(env.trace(), 'process-end');
    assert.equal(end.calls, 1);
    assert.ok(whole(end.ageMs));
    assert.equal(end.rssKb, undefined);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- Extra Usage

const billed = { overageInUse: true };
const extra = (env: Env) => named(env.trace(), 'extra-usage');

test('strict: a billed response is recorded with its mode and the decision to stop and block, before the turn ends', async () => {
  const env = setup([{ steps: [{ ...billed, text: 'billed' }] }], { settings: () => settings({ extraUsage: 'strict' }) });
  try {
    assert.equal((await step(env, [user('Hi')])).msg.stopReason, 'error');
    const events = env.trace().map((e) => e.event);
    const [event] = extra(env);
    const { t: _t, process: id, ...fields } = event;
    assert.match(id, /^[0-9a-f]{8}$/);
    assert.deepEqual(fields, { event: 'extra-usage', mode: 'strict', decision: 'blocked' });
    assert.ok(events.indexOf('extra-usage') < events.indexOf('turn-end'));
  } finally { await env.service.close(); }
});

test('allow: a billed response is recorded as allowed; a response not billed records nothing', async () => {
  const env = setup([{ steps: [{ text: 'plan' }, { ...billed, text: 'billed' }] }], { settings: () => settings({ extraUsage: 'allow' }) });
  try {
    const messages: Message[] = [user('Hi')];
    messages.push((await step(env, messages)).msg, user('More'));
    assert.deepEqual(extra(env), []);
    await step(env, messages);
    assert.deepEqual(extra(env).map((e) => [e.mode, e.decision, e.late]), [['allow', 'allowed', undefined]]);
  } finally { await env.service.close(); }
});

test('ask: the owner\'s yes is accepted, a session that said yes is allowed, and a no is declined', async () => {
  let answer = true;
  const hooks = { ask: async () => answer, allowed: new Set<string>(), declined: new Set<string>(), blocked: new Map<string, number | undefined>(), warn: () => {} };
  const env = setup([{ steps: [{ ...billed, text: 'one' }, { ...billed, text: 'two' }] }], { settings: () => settings({ extraUsage: 'ask' }), extraUsage: hooks });
  try {
    const messages: Message[] = [user('Hi')];
    messages.push((await step(env, messages)).msg, user('More'));
    await step(env, messages);
    assert.deepEqual(extra(env).map((e) => [e.mode, e.decision]), [['ask', 'accepted'], ['ask', 'allowed']]);
  } finally { await env.service.close(); }
  answer = false;
  const no = setup([{ steps: [{ ...billed, text: 'one' }] }], { settings: () => settings({ extraUsage: 'ask' }), extraUsage: { ...hooks, allowed: new Set(), declined: new Set() } });
  try {
    assert.equal((await step(no, [user('Hi')])).msg.stopReason, 'error');
    assert.deepEqual(extra(no).map((e) => [e.mode, e.decision]), [['ask', 'declined']]);
  } finally { await no.service.close(); }
});

// ---------------------------------------------------------------- the rest of the outcomes the trace records

/** The fake's late billing report (`billingDelayMs`) has been sent, and the provider has had time to read it. */
async function lateReport(env: Env) {
  const log = join(env.paths.configDir, 'log.jsonl');
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('"late-billing"'), 'the late billing report');
  await new Promise((r) => setTimeout(r, 50));
}
/** The `extra-usage` events without their time and process: exactly the fields the trace holds. */
const decisions = (env: Env) => extra(env).map(({ t: _t, event: _e, process: id, ...fields }) => { assert.match(id, /^[0-9a-f]{8}$/); return fields; });
const askHooks = (answer: ExtraUsageHooks['ask']): ExtraUsageHooks => ({ ask: answer, allowed: new Set(), declined: new Set(), blocked: new Map(), warn: () => {} });

test('strict: a billing report that came after the answer is recorded as a late block, before the next request goes out', async () => {
  const env = setup([{ steps: [{ ...billed, billingDelayMs: 1000, toolCalls: [call] }, { text: 'never' }] }], { settings: () => settings({ extraUsage: 'strict' }) });
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages);
    assert.equal(first.msg.stopReason, 'toolUse');
    assert.deepEqual(extra(env), [], 'the report had not come yet');
    await lateReport(env);
    messages.push(first.msg, result('toolu_fake_1_0', 'eggs'));
    assert.equal((await step(env, messages)).msg.stopReason, 'error');
    assert.deepEqual(decisions(env), [{ mode: 'strict', decision: 'blocked', late: true }]);
  } finally { await env.service.close(); }
});

test('ask: a late report is asked about before the next request (late, accepted), and the turn that reads it records its own event', async () => {
  const env = setup([{ steps: [{ ...billed, billingDelayMs: 1000, toolCalls: [call] }, { ...billed, text: 'Done.' }] }],
    { settings: () => settings({ extraUsage: 'ask' }), extraUsage: askHooks(async () => true) });
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages);
    await lateReport(env);
    messages.push(first.msg, result('toolu_fake_1_0', 'eggs'));
    assert.equal((await step(env, messages)).msg.stopReason, 'stop');
    assert.deepEqual(decisions(env), [{ mode: 'ask', decision: 'accepted', late: true }, { mode: 'ask', decision: 'allowed' }]);
  } finally { await env.service.close(); }
});

const ASK_SUMMARY = 'SUMMARIZE-NOW';
async function conversation(env: Env): Promise<void> {
  const messages: Message[] = [user('hello')];
  messages.push((await step(env, messages)).msg, user('more'));
  await step(env, messages);
}

test('a side turn (an idle compaction summary) is not asked in ask mode: its billed response records not-asked, and so does a late report', async () => {
  const asked: string[] = [];
  const hooks = askHooks(async (session) => { asked.push(session); return true; });
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { ...billed, text: 'SUMMARY' }] }], { settings: () => settings({ extraUsage: 'ask' }), extraUsage: hooks });
  try {
    await conversation(env);
    await assert.rejects(env.service.continueConversation('s1', ASK_SUMMARY), (e: unknown) => e instanceof ContinuationError && e.reason === 'extra-usage');
    assert.deepEqual(decisions(env), [{ mode: 'ask', decision: 'not-asked' }]);
    assert.deepEqual(asked, [], 'nobody was asked');
  } finally { await env.service.close(); }

  const late = setup([{ steps: [{ text: 'one' }, { ...billed, billingDelayMs: 300, text: 'two' }, { text: 'never' }] }], { settings: () => settings({ extraUsage: 'ask' }), extraUsage: askHooks(async () => true) });
  try {
    await conversation(late);
    await lateReport(late);
    await assert.rejects(late.service.continueConversation('s1', ASK_SUMMARY), (e: unknown) => e instanceof ContinuationError && e.reason === 'extra-usage');
    assert.deepEqual(decisions(late), [{ mode: 'ask', decision: 'not-asked', late: true }]);
  } finally { await late.service.close(); }
});

test('a turn aborted while the owner is asked records that it was aborted, not a yes or a no', async () => {
  const controller = new AbortController();
  const env = setup([{ steps: [{ ...billed, text: 'billed' }] }],
    { settings: () => settings({ extraUsage: 'ask' }), extraUsage: askHooks(async () => { controller.abort(); return true; }) });
  try {
    const r = await step(env, [user('Hi')], { signal: controller.signal });
    assert.equal(r.msg.stopReason, 'aborted');
    assert.deepEqual(decisions(env), [{ mode: 'ask', decision: 'aborted' }]);
  } finally { await env.service.close(); }
});

test('a billing wait that Claude Code\'s next response cut short ends with next, and the process leaving ends it with exit', async () => {
  // An empty response: Claude Code asks again by itself, so the wait of the first response ends at the next one. The second fails the turn,
  // which keeps the phases it had reached.
  const next = setup([{ steps: [{ empty: true }, { error: 'boom' }] }]);
  try {
    assert.equal((await step(next, [user('Go')])).msg.stopReason, 'error');
    const [end] = named(next.trace(), 'turn-end');
    assert.equal(end.reason, 'api-error');
    assert.equal(end.billingEnd, 'next');
    assert.ok(whole(end.billingMs) && whole(end.sendMs), JSON.stringify(end));
  } finally { await next.service.close(); }

  const exit = setup([{ steps: [{ toolCalls: [call], exitAfterMessage: true }] }]);
  try {
    await step(exit, [user('Go')]);
    const [end] = named(exit.trace(), 'turn-end');
    // The wait ends at the exit or at the ceiling, whichever comes first. Linux sees the exit well within it, so the exit is what it
    // must record there; a slower runner (macOS in CI) can see the exit later, and then only a ceiling that really ran out may end it.
    if (process.platform === 'linux' || end.billingEnd !== 'timeout') assert.equal(end.billingEnd, 'exit', JSON.stringify(end));
    else assert.ok(end.billingMs >= BILLING_WAIT_MS - 1, JSON.stringify(end));
    assert.ok(whole(end.billingMs) && end.billingMs < 1000, JSON.stringify(end));
  } finally { await exit.service.close(); }
});

test('memory is read from /proc on Linux only: a positive whole number of kilobytes there, nothing anywhere else or for a process that is gone', () => {
  for (const platform of ['darwin', 'win32', 'freebsd']) assert.equal(rssKb(process.pid, platform), undefined, platform);
  assert.equal(rssKb(undefined, 'linux'), undefined);
  assert.equal(rssKb(2 ** 22 + 1, 'linux'), undefined, 'a pid that is not running');
  const own = rssKb(process.pid);
  if (process.platform === 'linux') assert.ok(Number.isInteger(own) && own! > 0, String(own));
  else assert.equal(own, undefined);
});
