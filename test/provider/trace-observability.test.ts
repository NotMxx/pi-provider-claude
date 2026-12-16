// S2 of review-hardening: what the trace says about why a turn failed or a process ended, how the tool calls of a turn were
// answered, the plan usage and cost of a turn, and a cache that keeps being written. Through the service against the fake
// `claude`; everything is read from the trace file, which holds metadata only.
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
import { openClaudeService, type ServiceOptions } from '../../src/provider/provider.ts';
import { reasoned } from '../../src/provider/observe.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const settings = (change: Partial<ClaudeSettings> = {}): ClaudeSettings =>
  ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true, ...change });

function setup(script: unknown[], options: Partial<ServiceOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-obs-'));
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
  { name: 'get_weather', description: 'Weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const result = (id: string, name: string, text: string): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });

async function step(env: Env, messages: Message[], extra: { model?: string; systemPrompt?: string; tools?: typeof tools } & SimpleStreamOptions = {}) {
  const { model = 'claude-haiku-5-5', systemPrompt = 'You are pi.', tools: toolList = tools, ...options } = extra;
  const stream = env.service.streamSimple(claudeModel(model)!, normalizeContext({ systemPrompt, messages, tools: toolList }), { sessionId: 's1', ...options });
  const events: AssistantMessageEvent[] = [];
  for await (const e of stream) events.push(e);
  return { msg: await stream.result(), events };
}

const named = (events: any[], event: string) => events.filter((e) => e.event === event);
async function until(check: () => boolean, what = 'the expected trace event did not appear') {
  const end = Date.now() + 8_000;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.ok(check(), what);
}
const lastEnd = (env: Env) => named(env.trace(), 'turn-end').at(-1);

// ---------------------------------------------------------------- 1. cause of errors and exits

test('1: a turn that fails before any process (the binary is missing) records a reason and the phase, in the 2026-12-16 02:08Z shape: turn, then turn-end, nothing else', async () => {
  const env = setup([{ steps: [{ text: 'never' }] }], { binary: async () => { throw reasoned(new Error('Claude Code is not installed. /path/with/Secret'), 'binary-missing'); } });
  try {
    const r = await step(env, [user('Hi')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.deepEqual(env.trace().map((e) => e.event), ['turn', 'turn-end']);
    const end = lastEnd(env);
    assert.deepEqual([end.stopReason, end.reason, end.phase], ['error', 'binary-missing', 'binary']);
    assert.ok(!env.raw().includes('Secret') && !env.raw().includes('/path'), 'the error text is not recorded');
  } finally { await env.service.close(); }
});

test('1: not signed in and a replaced pin are told apart from a binary that cannot be used for another reason', async () => {
  for (const [tag, expected] of [['not-signed-in', 'not-signed-in'], ['pin-replaced', 'pin-replaced'], [undefined, 'binary-unavailable']] as const) {
    const env = setup([{ steps: [] }], { binary: async () => { throw tag ? reasoned(new Error('x'), tag) : new Error('some failure of the download'); } });
    try {
      await step(env, [user('Hi')]);
      assert.equal(lastEnd(env).reason, expected);
    } finally { await env.service.close(); }
  }
});

test('1: a binary that cannot be started is spawn-failed with the errno code', async () => {
  const env = setup([{ steps: [] }], { binary: async () => join(tmpdir(), `definitely-missing-${process.pid}`, 'claude') });
  try {
    const r = await step(env, [user('Hi')]);
    assert.equal(r.msg.stopReason, 'error');
    const end = lastEnd(env);
    assert.deepEqual([end.reason, end.phase, end.code], ['spawn-failed', 'spawn', 'ENOENT']);
  } finally { await env.service.close(); }
});

test('1: a process that exits by itself mid-turn: process-exited with its code, never its stderr; process-end says it ended by itself', async () => {
  const env = setup([{ steps: [{ crash: 'LEAKED-STDERR-TEXT\n' }] }]);
  try {
    const r = await step(env, [user('Hi')]);
    assert.equal(r.msg.stopReason, 'error');
    const end = lastEnd(env);
    assert.deepEqual([end.reason, end.phase, end.code], ['process-exited', 'stream', 3]);
    await until(() => named(env.trace(), 'process-end').length === 1);
    const ended = named(env.trace(), 'process-end')[0];
    assert.deepEqual([ended.cause, ended.code, ended.signal, ended.by], ['exit', 3, null, 'self']);
    assert.ok(!env.raw().includes('LEAKED'), 'stderr content is not recorded');
  } finally { await env.service.close(); }
});

test('1: exit 129 (SIGHUP) and a process killed by SIGHUP are external ends, with the signal named', async () => {
  const code = setup([{ steps: [{ crash: true, crashCode: 129 }] }]);
  try {
    await step(code, [user('Hi')]);
    assert.deepEqual([lastEnd(code).reason, lastEnd(code).code], ['process-exited', 129]);
    await until(() => named(code.trace(), 'process-end').length === 1);
    const ended = named(code.trace(), 'process-end')[0];
    assert.deepEqual([ended.code, ended.by, ended.impliedSignal], [129, 'external', 'SIGHUP']);
  } finally { await code.service.close(); }
  const killed = setup([{ steps: [{ crash: true, crashSignal: 'SIGHUP' }] }]);
  try {
    await step(killed, [user('Hi')]);
    assert.deepEqual([lastEnd(killed).reason, lastEnd(killed).signal], ['process-exited', 'SIGHUP']);
    await until(() => named(killed.trace(), 'process-end').length === 1);
    const ended = named(killed.trace(), 'process-end')[0];
    assert.deepEqual([ended.signal, ended.by], ['SIGHUP', 'external']);
  } finally { await killed.service.close(); }
});

test('1: an abort is aborted, and the process the extension stops ends by the extension', async () => {
  const env = setup([{ steps: [{ text: 'a long answer that keeps streaming', slowMs: 100 }] }]);
  try {
    const controller = new AbortController();
    const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'p', messages: [user('hi')], tools }), { sessionId: 's1', signal: controller.signal });
    for await (const e of stream) if (e.type === 'text_delta') controller.abort();
    assert.equal((await stream.result()).stopReason, 'aborted');
    assert.equal(lastEnd(env).reason, 'aborted');
    await until(() => named(env.trace(), 'process-end').length === 1);
    assert.deepEqual([named(env.trace(), 'process-end')[0].cause, named(env.trace(), 'process-end')[0].by], ['abort', 'extension']);
  } finally { await env.service.close(); }
});

test('1: an API error records its status and type, a timeout and a reached plan limit are told apart, and none of their text is recorded', async () => {
  const body = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded PRIVATE-DETAIL"}}';
  const env = setup([{ steps: [{ error: body }, { error: 'Request timed out after 600s PRIVATE-DETAIL' }, { limit: { rateLimitType: 'five_hour' } }, { error: 'something else PRIVATE-DETAIL' }] }]);
  try {
    for (const n of [1, 2, 3, 4]) await step(env, [user(`go ${n}`)]);
    const ends = named(env.trace(), 'turn-end');
    assert.deepEqual([ends[0].reason, ends[0].apiStatus, ends[0].apiType], ['api-error', 529, 'overloaded_error']);
    assert.deepEqual(ends.slice(1).map((e) => e.reason), ['timeout', 'limit-reached', 'api-error']);
    assert.equal(ends[3].apiStatus, undefined);
    assert.ok(!env.raw().includes('PRIVATE-DETAIL') && !env.raw().includes('Overloaded'), 'no text of the error is recorded');
  } finally { await env.service.close(); }
});

test('1: an empty answer has its own reason; a turn that succeeds has none', async () => {
  const env = setup([{ steps: [{ empty: true }, {}, { text: 'fine' }] }]);
  try {
    await step(env, [user('one')]);
    assert.equal(lastEnd(env).reason, 'empty-answer');
    const ok = await step(env, [user('two')]);
    assert.equal(ok.msg.stopReason, 'stop');
    assert.equal(lastEnd(env).reason, undefined);
    assert.equal(lastEnd(env).phase, undefined);
  } finally { await env.service.close(); }
});

test('1: a process ended by the pool or the idle timeout is ended by the extension', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }] }], { idleMs: 60 });
  try {
    await step(env, [user('Hi')]);
    await until(() => named(env.trace(), 'process-end').length === 1);
    const ended = named(env.trace(), 'process-end')[0];
    assert.deepEqual([ended.cause, ended.by], ['idle-timeout', 'extension']);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- 2. tool_use accounting

const calls = { toolCalls: [{ name: 'read_note', args: { name: 'a' } }, { name: 'get_weather', args: { city: 'x' } }] };

test('2: a turn counts the tool calls it emitted; the next turn counts how many were answered by id, and none unmatched', async () => {
  const env = setup([{ steps: [calls, { text: 'ok' }] }]);
  try {
    const first = await step(env, [user('go')]);
    assert.equal(lastEnd(env).toolUses, 2);
    assert.equal(named(env.trace(), 'tool-use').length, 0, 'the first turn answers no calls');
    await step(env, [user('go'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs'), result('toolu_fake_1_1', 'get_weather', 'sun')]);
    const [accounting] = named(env.trace(), 'tool-use');
    assert.deepEqual({ ...accounting, t: undefined, process: undefined }, { t: undefined, event: 'tool-use', process: undefined, emitted: 2, answered: 2, unmatched: 0, orphans: 0, byId: 2, byArgs: 0, refused: 0 });
    assert.equal(lastEnd(env).toolUses, undefined, 'a turn that calls no tool says nothing of tool uses');
    assert.ok(!env.raw().includes('eggs') && !env.raw().includes('toolu_fake'), 'neither the results nor the ids are recorded');
  } finally { await env.service.close(); }
});

test('2: a call Claude Code makes without naming its tool_use is matched by name and arguments, and counted as such', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' }, callAs: { id: null } }] }, { text: 'ok' }] }]);
  try {
    const first = await step(env, [user('go')]);
    await step(env, [user('go'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs')]);
    const accounting = named(env.trace(), 'tool-use')[0];
    assert.deepEqual([accounting.emitted, accounting.answered, accounting.byId, accounting.byArgs, accounting.refused], [1, 1, 0, 1, 0]);
  } finally { await env.service.close(); }
});

test('2: a call pi has no pending call for is refused and counted', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' }, callAs: { id: 'toolu_unknown_9' } }] }, { text: 'ok' }] }]);
  try {
    const first = await step(env, [user('go')]);
    await step(env, [user('go'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs')]);
    const accounting = named(env.trace(), 'tool-use')[0];
    assert.equal(accounting.refused, 1);
  } finally { await env.service.close(); }
});

test('2: a result missing for one of two calls is unmatched, and a result nobody asked for is an orphan', async () => {
  const missing = setup([{ steps: [calls, { text: 'ok' }] }]);
  try {
    const first = await step(missing, [user('go')]);
    await step(missing, [user('go'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs')]);
    const accounting = named(missing.trace(), 'tool-use')[0];
    assert.deepEqual([accounting.emitted, accounting.answered, accounting.unmatched, accounting.orphans], [2, 1, 1, 0]);
  } finally { await missing.service.close(); }
  const orphan = setup([{ steps: [calls, { text: 'ok' }] }]);
  try {
    const first = await step(orphan, [user('go')]);
    await step(orphan, [user('go'), first.msg, result('toolu_fake_1_0', 'read_note', 'a'), result('toolu_fake_1_1', 'get_weather', 'b'), result('toolu_other', 'read_note', 'c')]);
    const accounting = named(orphan.trace(), 'tool-use')[0];
    assert.deepEqual([accounting.emitted, accounting.answered, accounting.unmatched, accounting.orphans], [2, 2, 0, 1]);
  } finally { await orphan.service.close(); }
});

test('2: ids that pi and Claude Code write differently (characters outside letters, digits, _ and -) still match', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'ok' }] }]);
  try {
    const first = await step(env, [user('go')]);
    const call = (first.msg.content as any[]).find((c) => c.type === 'toolCall');
    call.id = 'toolu_fake_1_0|ext';
    await step(env, [user('go'), first.msg, result('toolu_fake_1_0|ext', 'read_note', 'eggs')]);
    const accounting = named(env.trace(), 'tool-use')[0];
    assert.deepEqual([accounting.emitted, accounting.answered, accounting.unmatched], [1, 1, 0]);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- 4. usage and cost

test('4: a rate-limit report records the plan windows and whether the limit is reached, and again only when it changed', async () => {
  const report = (five: number, week: number, status = 'allowed') => ({
    rateLimit: { status, rateLimitType: 'five_hour', utilization: five, resetsAt: 1797392400, unifiedWindows: {
      five_hour: { utilization: five, resetsAt: 1797392400, status }, seven_day: { utilization: week, resetsAt: 1797900000, status: 'allowed' },
    } },
  });
  const env = setup([{ steps: [{ text: 'a', ...report(0.42, 0.1) }, { text: 'b', repeatReport: true, ...report(0.42, 0.1) }, { text: 'c', ...report(0.5, 0.1) }, { limit: { rateLimitType: 'five_hour', utilization: 1 } }] }]);
  try {
    const messages: Message[] = [];
    for (const text of ['one', 'two', 'three']) { messages.push(user(text)); messages.push((await step(env, messages)).msg); }
    const usage = named(env.trace(), 'usage');
    assert.equal(usage.length, 2, 'the second turn carried the same report');
    assert.deepEqual(usage[0].windows, [{ window: 'five_hour', percent: 42, status: 'allowed', resetsAt: 1797392400 }, { window: 'seven_day', percent: 10, status: 'allowed', resetsAt: 1797900000 }]);
    assert.deepEqual([usage[0].status, usage[0].limitReached], ['allowed', false]);
    assert.equal(usage[1].windows[0].percent, 50);
    messages.push(user('four'));
    await step(env, messages);
    const reached = named(env.trace(), 'usage').at(-1);
    assert.deepEqual([reached.status, reached.limitReached], ['rejected', true]);
  } finally { await env.service.close(); }
});

test('4: a report with usage scopes records them (id, percent, whether at limit, the model that claimed it), and again only when they changed', async () => {
  const scope = (utilization: number, atLimit = false) => ({ rateLimit: { usageScopes: { claimed: { usage_scope: '264d05e766ec', utilization, resets_at: 1797494400, at_limit: atLimit }, others: {} } } });
  const env = setup([{ steps: [{ text: 'a', ...scope(0.25) }, { text: 'b', repeatReport: true, ...scope(0.25) }, { text: 'c', ...scope(1, true) }] }]);
  try {
    const messages: Message[] = [];
    for (const text of ['one', 'two', 'three']) { messages.push(user(text)); messages.push((await step(env, messages, { model: 'claude-fable-5-2' })).msg); }
    const usage = named(env.trace(), 'usage');
    assert.equal(usage.length, 2, 'the second turn carried the same report');
    assert.deepEqual(usage[0].scopes, [{ scope: '264d05e766ec', percent: 25, atLimit: false, resetsAt: 1797494400, models: ['claude-fable-5-2'] }]);
    assert.deepEqual(usage[1].scopes, [{ scope: '264d05e766ec', percent: 100, atLimit: true, resetsAt: 1797494400, models: ['claude-fable-5-2'] }]);
    assert.equal(usage[1].limitReached, false, 'a spent scope is not the plan limit');
  } finally { await env.service.close(); }
});

test('4: a window with no figure is recorded without a percent, never an invented one', async () => {
  const env = setup([{ steps: [{ limit: { rateLimitType: 'five_hour' } }] }]);
  try {
    await step(env, [user('go')]);
    const [usage] = named(env.trace(), 'usage');
    assert.deepEqual(usage.windows, [{ window: 'five_hour', status: 'rejected' }]);
    assert.equal(usage.limitReached, true);
  } finally { await env.service.close(); }
});

test('4: with the API-equivalent cost on, the turn-end records the turn\'s cost; with it off it records none', async () => {
  const rates = async () => ({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  const on = setup([{ steps: [{ text: 'a', usage: { input_tokens: 1_000_000, output_tokens: 100_000 } }] }], { settings: () => settings({ apiCost: true }), rates });
  try {
    await step(on, [user('go')]);
    assert.deepEqual([lastEnd(on).cost, lastEnd(on).priced], [4.5, true]);
  } finally { await on.service.close(); }
  const unlisted = setup([{ steps: [{ text: 'a' }] }], { settings: () => settings({ apiCost: true }), rates: async () => undefined });
  try {
    await step(unlisted, [user('go')]);
    assert.deepEqual([lastEnd(unlisted).cost, lastEnd(unlisted).priced], [0, false], 'a model the catalog does not list is shown as not priced');
  } finally { await unlisted.service.close(); }
  const off = setup([{ steps: [{ text: 'a', usage: { input_tokens: 1_000_000 } }] }], { rates });
  try {
    await step(off, [user('go')]);
    assert.equal('cost' in lastEnd(off), false);
    assert.equal('priced' in lastEnd(off), false);
  } finally { await off.service.close(); }
});

// ---------------------------------------------------------------- 5. cache plateau

const BIG_WRITE = { input_tokens: 10, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 30_000 };
const GOOD_READ = { input_tokens: 10, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 500 };

test('5: two consecutive turns that mostly write the cache emit cache-plateau on the second, with the checkpoints and where the history differs', async () => {
  const env = setup([{ steps: [{ text: 'a', usage: BIG_WRITE }, { text: 'b', usage: BIG_WRITE }, { text: 'c', usage: BIG_WRITE }, { text: 'd', usage: GOOD_READ }, { text: 'e', usage: BIG_WRITE }] }]);
  try {
    const messages: Message[] = [];
    const turn = async (text: string) => { messages.push(user(text)); messages.push((await step(env, messages)).msg); };
    await turn('one');
    assert.equal(named(env.trace(), 'cache-plateau').length, 0, 'one turn is not a plateau');
    await turn('two');
    const [first] = named(env.trace(), 'cache-plateau');
    assert.ok(first, 'two in a row is');
    assert.deepEqual([first.streak, first.read, first.write, first.messages], [2, 1_000, 30_000, 3]);
    assert.equal(first.diffIndex, -1, 'the history was only added to');
    assert.equal(first.toolsChanged, false);
    assert.equal(first.systemChanged, false);
    assert.equal(first.newProcess, false);
    assert.ok(Array.isArray(first.checkpoints) && first.checkpoints.length >= 1);
    for (const [index, hash] of first.checkpoints) { assert.equal(typeof index, 'number'); assert.match(hash, /^[0-9a-f]{12}$/); }
    assert.equal(first.checkpoints.at(-1)[0], 2, 'the last checkpoint is the last message');
    await turn('three');
    assert.deepEqual(named(env.trace(), 'cache-plateau').map((e) => e.streak), [2, 3]);
    await turn('four');
    assert.equal(named(env.trace(), 'cache-plateau').length, 2, 'a turn that read the cache ends the plateau');
    await turn('five');
    assert.equal(named(env.trace(), 'cache-plateau').length, 2, 'and the count starts again: one turn is not a plateau');
  } finally { await env.service.close(); }
});

test('5: the plateau names the first message that differs from the previous turn\'s history, the tools and the system part that changed, and holds no message text', async () => {
  const env = setup([{ steps: [{ text: 'a', usage: BIG_WRITE }, { text: 'b', usage: BIG_WRITE }] }]);
  try {
    const first = await step(env, [user('SECRET-ONE'), user('x'), user('y')]);
    await step(env, [user('SECRET-ONE'), user('x'), user('CHANGED-TEXT'), user('z')], { tools: [tools[0]!] });
    const [plateau] = named(env.trace(), 'cache-plateau');
    assert.ok(plateau);
    assert.equal(plateau.diffIndex, 2, 'the first message that is not what the last turn had');
    assert.equal(plateau.toolsChanged, true);
    assert.ok(!env.raw().includes('SECRET-ONE') && !env.raw().includes('CHANGED-TEXT'), 'hashes only');
    void first;
  } finally { await env.service.close(); }
});

test('5: a plateau across processes of one session is one plateau: the streak survives a new process, which the event says', async () => {
  const env = setup([{ steps: [{ text: 'a', usage: BIG_WRITE }, { text: 'b', usage: BIG_WRITE }] }]);
  try {
    // Two processes (one-shot tool lists differ in the leading prompt), same session: a different system prompt starts the second.
    await step(env, [user('one')], { systemPrompt: 'You are pi.' });
    await step(env, [user('one')], { systemPrompt: 'You are pi, and different.' });
    const plateau = named(env.trace(), 'cache-plateau');
    assert.equal(plateau.length, 1);
    assert.equal(plateau[0].newProcess, true);
    assert.equal(plateau[0].systemChanged, true);
  } finally { await env.service.close(); }
});

test('5: below the thresholds there is no plateau: a write of 20,000 or less, or a read of half or more', async () => {
  const small = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 20_000 };
  const half = { input_tokens: 10, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 30_000 };
  const env = setup([{ steps: [{ text: 'a', usage: small }, { text: 'b', usage: small }, { text: 'c', usage: half }, { text: 'd', usage: half }] }]);
  try {
    const messages: Message[] = [];
    for (const text of ['1', '2', '3', '4']) { messages.push(user(text)); messages.push((await step(env, messages)).msg); }
    assert.equal(named(env.trace(), 'cache-plateau').length, 0);
  } finally { await env.service.close(); }
});

test('5: a failed turn neither counts toward nor breaks a plateau', async () => {
  const env = setup([{ steps: [{ text: 'a', usage: BIG_WRITE }, { error: 'boom' }, { text: 'c', usage: BIG_WRITE }] }]);
  try {
    const messages: Message[] = [];
    messages.push(user('1')); messages.push((await step(env, messages)).msg);
    messages.push(user('2'));
    await step(env, messages);
    assert.equal(named(env.trace(), 'cache-plateau').length, 0);
    await step(env, messages);
    assert.equal(named(env.trace(), 'cache-plateau').length, 1, 'the two turns that wrote are consecutive turns of the session');
  } finally { await env.service.close(); }
});

test('with the trace off none of the new events is written, and nothing is computed for a turn', async () => {
  const env = setup([{ steps: [calls, { text: 'ok', usage: BIG_WRITE }] }], { settings: () => settings({ trace: false }) });
  try {
    const first = await step(env, [user('go')]);
    await step(env, [user('go'), first.msg, result('toolu_fake_1_0', 'read_note', 'a'), result('toolu_fake_1_1', 'get_weather', 'b')]);
    assert.equal(existsSync(join(env.paths.data, 'trace')), false);
  } finally { await env.service.close(); }
});

test('a binary callback hands the binary\'s events to the turn\'s trace', async () => {
  const env = setup([{ steps: [{ text: 'a' }] }], { binary: async (note) => { note?.('binary-use', { version: '2.1.348', registered: true, swept: 1 }); return FAKE; } });
  try {
    await step(env, [user('go')]);
    assert.deepEqual(named(env.trace(), 'binary-use').map(({ t: _t, event: _e, ...rest }) => rest), [{ version: '2.1.348', registered: true, swept: 1 }]);
  } finally { await env.service.close(); }
  const off = setup([{ steps: [{ text: 'a' }] }], { settings: () => settings({ trace: false }), binary: async (note) => { assert.equal(note, undefined, 'no callback with the trace off'); return FAKE; } });
  try { await step(off, [user('go')]); } finally { await off.service.close(); }
});

// ---------------------------------------------------------------- 6. plan usage per turn

test('6: a turn-end says which model and effort answered and what the turn used: input, output, cache read and cache written', async () => {
  const env = setup([{ steps: [{ text: 'a', usage: { input_tokens: 12, output_tokens: 40, cache_read_input_tokens: 4000, cache_creation_input_tokens: 300 } }] }]);
  try {
    await step(env, [user('go')], { reasoning: 'high' });
    const end = lastEnd(env);
    assert.deepEqual([end.model, end.effort, end.input, end.output, end.cacheRead, end.cacheWrite], ['claude-haiku-5-5', 'high', 12, 40, 4000, 300]);
  } finally { await env.service.close(); }
});

test('6: the cache written is split by lifetime (5 minutes, 1 hour) when Claude Code reports the split, and not otherwise', async () => {
  const split = setup([{ steps: [{ text: 'a', usage: { cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } } }] }]);
  try {
    await step(split, [user('go')]);
    assert.deepEqual([lastEnd(split).cacheWrite, lastEnd(split).cacheWrite5m, lastEnd(split).cacheWrite1h], [300, 100, 200]);
  } finally { await split.service.close(); }
  const plain = setup([{ steps: [{ text: 'a', usage: { cache_creation_input_tokens: 300 } }] }]);
  try {
    await step(plain, [user('go')]);
    const end = lastEnd(plain);
    assert.equal(end.cacheWrite, 300);
    assert.ok(!('cacheWrite5m' in end) && !('cacheWrite1h' in end), 'no split is invented');
  } finally { await plain.service.close(); }
});

test('6: a turn-end carries the latest 5-hour and weekly utilization Claude Code reported, also on a turn that came with no new report', async () => {
  const report = (five: number, week: number) => ({
    rateLimit: { status: 'allowed', rateLimitType: 'five_hour', utilization: five, resetsAt: 1797392400, unifiedWindows: {
      five_hour: { utilization: five, resetsAt: 1797392400, status: 'allowed' }, seven_day: { utilization: week, resetsAt: 1797900000, status: 'allowed' },
    } },
  });
  const env = setup([{ steps: [{ text: 'a', ...report(0.42, 0.1) }, { text: 'b', ...report(0.42, 0.1) }, { text: 'c', ...report(0.5, 0.125) }] }]);
  try {
    const messages: Message[] = [];
    for (const text of ['one', 'two', 'three']) { messages.push(user(text)); messages.push((await step(env, messages)).msg); }
    assert.deepEqual(named(env.trace(), 'turn-end').map((e) => [e.fiveHourPercent, e.weekPercent]), [[42, 10], [42, 10], [50, 12.5]]);
    assert.equal(named(env.trace(), 'usage').length, 2, 'the second turn had no new report, and still carries the figures');
  } finally { await env.service.close(); }
});

test('6: what Claude Code did not report is left out of the turn-end, and the new fields hold no text of the conversation', async () => {
  const env = setup([{ steps: [{ text: `answer ${'SECRET-MARKER'}` }] }]);
  try {
    await step(env, [user('go SECRET-MARKER')]);
    const end = lastEnd(env);
    for (const field of ['effort', 'cacheWrite5m', 'cacheWrite1h', 'fiveHourPercent', 'weekPercent']) assert.ok(!(field in end), `${field} is not in a turn that did not report it`);
    assert.ok(!env.raw().includes('SECRET-MARKER'));
  } finally { await env.service.close(); }
});
