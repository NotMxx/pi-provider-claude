// The diagnostic trace through the service against the fake `claude`: what it records about each turn, and that it
// is opt-in, holds no conversation text and never fails a turn. Everything is read from the trace file.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type AssistantMessageEvent, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { inspectContext, keepContext } from '../../src/provider/context.ts';
import { openClaudeService, usageFields } from '../../src/provider/provider.ts';
import { until } from '../fixtures/until.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 15_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const ENV = 'PI_PROVIDER_CLAUDE_TRACE';
const MARKER = 'ZEBRA-MARKER-7731';
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const settings = (change: Partial<ClaudeSettings> = {}): ClaudeSettings =>
  ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true, ...change });

function setup(script: unknown[], options: { settings?: () => ClaudeSettings; maxProcesses?: number; idleMs?: number; maxReminderChars?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-trace-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const service = openClaudeService({ paths, binary: async () => FAKE, ...options });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const file = (session = 's1') => join(paths.data, 'trace', `${session}.jsonl`);
  const trace = (session = 's1'): any[] => existsSync(file(session)) ? readFileSync(file(session), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { root, paths, service, log, file, trace };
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
const decisions = (env: Env, session?: string) => named(env.trace(session), 'decision').map((e) => e.decision);

test('trace is off by default: no trace folder or file is written, with or without the variable set to something else', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }, { text: 'Again.' }] }], { settings: () => settings({ trace: false }) });
  process.env[ENV] = '0';
  try {
    assert.deepEqual((await step(env, [user('Hi')])).msg.content, [{ type: 'text', text: 'Hi.' }]);
    assert.equal(existsSync(join(env.paths.data, 'trace')), false);
  } finally { delete process.env[ENV]; await env.service.close(); }
  const plain = setup([{ steps: [{ text: 'Hi.' }] }]);
  try {
    await step(plain, [user('Hi')]);
    assert.equal(existsSync(join(plain.paths.data, 'trace')), false, 'with no settings file either');
  } finally { await plain.service.close(); }
});

test('the setting turns the trace on from the next turn: one JSON object per line with a time and an event, in a private file', async () => {
  let on = false;
  const env = setup([{ steps: [{ text: 'One.' }, { text: 'Two.' }] }], { settings: () => settings({ trace: on }) });
  try {
    const first = await step(env, [user('Hi')]);
    assert.equal(existsSync(env.file()), false, 'the first turn ran with the trace off');
    on = true;
    await step(env, [user('Hi'), first.msg, user('Again')]);
    const lines = readFileSync(env.file(), 'utf8').trim().split('\n');
    assert.ok(lines.length >= 3);
    for (const line of lines) {
      const e = JSON.parse(line);
      assert.equal(new Date(e.t).toISOString(), e.t);
      assert.equal(typeof e.event, 'string');
    }
    assert.deepEqual(env.trace().filter((e) => e.event === 'turn').map((e) => e.messages), [3], 'only the turn with the trace on');
    assert.equal(statSync(env.file()).mode & 0o777, 0o600);
    assert.equal(statSync(join(env.paths.data, 'trace')).mode & 0o777, 0o700);
  } finally { await env.service.close(); }
});

test('PI_PROVIDER_CLAUDE_TRACE=1 turns the trace on with the setting off, and never reaches Claude Code', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }] }], { settings: () => settings({ trace: false }) });
  process.env[ENV] = '1';
  try {
    assert.deepEqual((await step(env, [user('Hi')], { sessionId: undefined })).msg.content, [{ type: 'text', text: 'Hi.' }]);
    assert.ok(named(env.trace('no-session'), 'turn').length === 1, 'a turn with no pi session id goes to no-session.jsonl');
    assert.equal(env.log().find((l) => l.kind === 'spawn').env[ENV], undefined);
  } finally { delete process.env[ENV]; await env.service.close(); }
});

test('a turn records its settings, tools and hashes, whether it continued with tool results or user input, and its cache usage', async () => {
  const usage = { input_tokens: 12, cache_read_input_tokens: 500, cache_creation_input_tokens: 70, output_tokens: 7 };
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }], usage }, { text: 'Mango.', usage: { ...usage, cache_creation_input_tokens: 0 } }, { text: 'Welcome.' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user('Fruit?')];
    const first = await step(env, messages, { maxTokens: 4000 });
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'eggs'));
    const second = await step(env, messages, { maxTokens: 4000 });
    messages.push(second.msg, user('Thanks'));
    await step(env, messages, { maxTokens: 4000 });

    assert.deepEqual(decisions(env), ['new-process', 'continued-tool-results', 'continued-user-input']);
    const turns = named(env.trace(), 'turn');
    assert.deepEqual(turns.map((t) => t.messages), [1, 3, 5]);
    const { t: _t, toolsHash: _th, systemHash: _sh, ...fields } = turns[0];
    assert.deepEqual(fields, { event: 'turn', session: 's1', model: 'claude-haiku-5-5', maxTokens: 4000, claudeCodeContext: false, tools: 2, systemMessages: 1, messages: 1, pool: 0 });
    assert.match(turns[0].toolsHash, /^[0-9a-f]{12}$/);
    assert.match(turns[0].systemHash, /^[0-9a-f]{12}$/);
    assert.equal(turns[1].toolsHash, turns[0].toolsHash);
    const ends = named(env.trace(), 'turn-end');
    assert.deepEqual(ends.map(({ input, output, cacheRead, cacheWrite, stopReason }) => ({ input, output, cacheRead, cacheWrite, stopReason })), [
      { input: 12, output: 7, cacheRead: 500, cacheWrite: 70, stopReason: 'toolUse' },
      { input: 12, output: 7, cacheRead: 500, cacheWrite: 0, stopReason: 'stop' },
      { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, stopReason: 'stop' },
    ]);
    const first_ = named(env.trace(), 'decision')[0];
    assert.equal(first_.contextReused, false);
    assert.equal(first_.contextMiss, 'none-kept', 'no context notes were kept for a new conversation');
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
  } finally { await env.service.close(); }
});

test('turn-end records the API\'s cache miss reason as a bounded enumerated string, and nothing when it is not reported or is not one', async () => {
  const miss = (cache_miss_reason: unknown) => ({ diagnostics: { cache_miss_reason } });
  const env = setup([{ steps: [
    { text: 'a', ...miss({ type: 'previous_message_not_found' }) }, { text: 'b' }, { text: 'c', ...miss({ type: MARKER }) },
    { text: 'd', ...miss({ type: 'x'.repeat(65) }) }, { text: 'e', ...miss({ type: 'a'.repeat(64) }) }, { text: 'f', ...miss({ type: 7 }) }, { text: 'g', ...miss('Not enumerated: free text') },
  ] }], { settings: () => settings() });
  try {
    const messages: Message[] = [];
    for (const text of ['1', '2', '3', '4', '5', '6', '7']) {
      messages.push(user(text));
      messages.push((await step(env, messages)).msg as Message);
    }
    const ends = named(env.trace(), 'turn-end');
    assert.deepEqual(ends.map((e) => e.cacheMissReason), ['previous_message_not_found', undefined, undefined, undefined, 'a'.repeat(64), undefined, undefined]);
    assert.equal('cacheMissReason' in ends[1], false, 'absent, not null, when nothing was reported');
    const text = readFileSync(env.file(), 'utf8');
    assert.ok(!text.includes(MARKER) && !text.includes('free text'), 'a value that is not an enumerated reason is not written');
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
  } finally { await env.service.close(); }
});

test('user messages after only some of the awaited tool results start a new process, and the reason and the old process end are recorded', async () => {
  const calls = { toolCalls: [{ name: 'read_note', args: { name: 'a' } }, { name: 'get_weather', args: { city: 'x' } }] };
  const env = setup([{ steps: [calls, { text: 'Done.' }] }], { settings: () => settings() });
  try {
    const first = await step(env, [user('Fruit?')]);
    const second = await step(env, [user('Fruit?'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs'), user('A note from pi')]);
    assert.deepEqual(second.msg.content, [{ type: 'text', text: 'Done.' }]);
    assert.deepEqual(decisions(env), ['new-process', 'new-process']);
    const [skip] = named(env.trace(), 'skip');
    assert.equal(skip.reason, 'new-input-not-continuable');
    assert.deepEqual(skip.roles, ['toolResult', 'user']);
    await until(() => named(env.trace(), 'process-end').length === 1, 'the process end in the trace');
    assert.equal(named(env.trace(), 'process-end')[0].cause, 'not-continuable');
    assert.equal(skip.process, named(env.trace(), 'process-end')[0].process);
    assert.notEqual(skip.process, named(env.trace(), 'decision')[1].process);
  } finally { await env.service.close(); }
});

test('S2: tool results followed by user messages are recorded as continued-tool-results with the number of user messages, and no skip', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Done.' }] }], { settings: () => settings() });
  try {
    const first = await step(env, [user('Fruit?')]);
    await step(env, [user('Fruit?'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs'), user('A note from pi'), user('Another')]);
    assert.deepEqual(decisions(env), ['new-process', 'continued-tool-results']);
    assert.deepEqual(named(env.trace(), 'skip'), []);
    const { process: id, results, userMessages } = named(env.trace(), 'decision')[1];
    assert.deepEqual([results, userMessages], [1, 2]);
    assert.equal(id, named(env.trace(), 'decision')[0].process, 'the same process');
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
  } finally { await env.service.close(); }
});

test('a config change names the field that changed, and kept context notes are reused by the new process', async () => {
  let claudeCodeContext = false;
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { settings: () => settings({ claudeCodeContext }) });
  // These cases are about the rebuilt session file (the fallback of a native resume): with nothing kept to resume, a new process rebuilds.
  writeFileSync(env.paths.transcriptDir, '');
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages, { maxTokens: 1000 })).msg, user('two'));
    messages.push((await step(env, messages, { maxTokens: 2000 })).msg, user('three'));
    claudeCodeContext = true;
    await step(env, messages, { maxTokens: 2000, model: 'claude-sonnet-5-5' });
    const skips = named(env.trace(), 'skip');
    assert.deepEqual(skips.map((s) => [s.reason, s.changed]), [['config-change', ['maxTokens']], ['config-change', ['claudeCodeContext']]]);
    const [, second, third] = named(env.trace(), 'decision');
    assert.deepEqual([second.decision, second.contextReused, second.contextMiss], ['new-process', true, undefined], 'the notes the first process kept follow the conversation');
    assert.deepEqual([third.contextReused, third.contextMiss], [false, 'other-model'], 'the notes name the model that answered');
  } finally { await env.service.close(); }
});

test('a changed conversation records the first differing message and ends the sibling process, a model switch is no skip', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    messages.push((await step(env, messages, { model: 'claude-sonnet-5-5' })).msg);
    assert.deepEqual(named(env.trace(), 'skip'), [], 'a model change goes in the warm process');
    await step(env, [messages[0]!, messages[1]!, user('a different second message')]);
    const [skip] = named(env.trace(), 'skip');
    assert.deepEqual([skip.reason, skip.index], ['history-prefix-mismatch', 2]);
    await until(() => named(env.trace(), 'process-end').length === 1, 'the process end in the trace');
    assert.equal(named(env.trace(), 'process-end')[0].cause, 'session-sibling');
  } finally { await env.service.close(); }
});

test('process ends record the cause: idle timeout, pool eviction, an error, an abort and the process exiting by itself', async () => {
  const idle = setup([{ steps: [{ text: 'a' }] }], { settings: () => settings(), idleMs: 100 });
  try {
    await step(idle, [user('hi')]);
    await until(() => named(idle.trace(), 'process-end').length === 1, 'the process end in the trace');
    assert.equal(named(idle.trace(), 'process-end')[0].cause, 'idle-timeout');
  } finally { await idle.service.close(); }

  const pool = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings(), maxProcesses: 1 });
  try {
    await step(pool, [user('hi')]);
    await step(pool, [user('hi')], { sessionId: 's2' });
    await until(() => named(pool.trace('s1'), 'process-end').length === 1, 'the process end in the trace');
    assert.equal(named(pool.trace('s1'), 'process-end')[0].cause, 'pool-eviction');
  } finally { await pool.service.close(); }

  const failing = setup([{ steps: [{ error: 'boom' }, { crash: 'bye\n' }] }], { settings: () => settings() });
  try {
    assert.equal((await step(failing, [user('hi')])).msg.stopReason, 'error');
    assert.equal((await step(failing, [user('again')], { sessionId: 's3' })).msg.stopReason, 'error');
    await until(() => named(failing.trace('s1'), 'process-end').length === 1 && named(failing.trace('s3'), 'process-end').length === 1, 'the process end in the trace');
    assert.equal(named(failing.trace('s1'), 'process-end')[0].cause, 'error');
    assert.equal(named(failing.trace('s1'), 'turn-end')[0].stopReason, 'error');
    const exited = named(failing.trace('s3'), 'process-end')[0];
    assert.deepEqual([exited.cause, exited.code], ['exit', 3]);
  } finally { await failing.service.close(); }

  const abort = setup([{ steps: [{ text: 'a long answer that keeps streaming', slowMs: 100 }] }], { settings: () => settings() });
  try {
    const controller = new AbortController();
    const stream = abort.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'p', messages: [user('hi')], tools }), { sessionId: 's1', signal: controller.signal });
    for await (const e of stream) if (e.type === 'text_delta') controller.abort();
    assert.equal((await stream.result()).stopReason, 'aborted');
    await until(() => named(abort.trace(), 'process-end').length === 1, 'the process end in the trace');
    assert.equal(named(abort.trace(), 'process-end')[0].cause, 'abort');
  } finally { await abort.service.close(); }
});

test('the trace holds no prompt, answer, thinking, tool argument or tool result text', async () => {
  const env = setup([{ steps: [{ thinking: { text: `think ${MARKER}`, signature: 'sig' }, text: `answer ${MARKER}`, toolCalls: [{ name: 'read_note', args: { name: MARKER } }] }, { text: `final ${MARKER}` }] }], { settings: () => settings() });
  try {
    const noted = [{ ...tools[0]!, description: `Read ${MARKER}` }, tools[1]!];
    const messages: Message[] = [user(`prompt ${MARKER}`)];
    const first = await step(env, messages, { systemPrompt: `system ${MARKER}`, tools: noted, reasoning: 'high' });
    assert.equal(first.msg.stopReason, 'toolUse');
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', `result ${MARKER}`));
    await step(env, messages, { systemPrompt: `system ${MARKER}`, tools: noted, reasoning: 'high' });
    const text = readFileSync(env.file(), 'utf8');
    assert.ok(text.length > 0);
    assert.ok(!text.includes(MARKER), 'no conversation text in the trace');
    assert.ok(!text.includes('Read a note') && !text.includes('eggs'));
    assert.equal(named(env.trace(), 'turn')[0].effort, 'high');
  } finally { await env.service.close(); }
});

test('a trace that cannot be written never fails a turn', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }, { text: 'Again.' }] }], { settings: () => settings() });
  try {
    writeFileSync(join(env.paths.data, 'trace'), 'a file where the folder should be');
    const first = await step(env, [user('Hi')]);
    assert.deepEqual(first.msg.content, [{ type: 'text', text: 'Hi.' }]);
    assert.equal(first.msg.stopReason, 'stop');
    assert.deepEqual((await step(env, [user('Hi'), first.msg, user('Again')])).msg.content, [{ type: 'text', text: 'Again.' }]);
  } finally { await env.service.close(); }
});

// ---- T1b: accurate skip and context-miss reasons, file names, and the error path.
const sys = (content: string) => ({ role: 'system', content, timestamp: Date.now() }) as never;
const reasons = (env: Env, session?: string) => named(env.trace(session), 'skip').map((s) => s.reason);

test('R3-001: another session\'s process is recorded as other-session whatever its state or history, and is neither continued nor closed', async () => {
  const idle = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings() });
  try {
    await step(idle, [user('one')]);
    // The same opening, not longer than what the other process saw: it was recorded as history-not-longer.
    await step(idle, [user('one')], { sessionId: 's2' });
    assert.deepEqual(reasons(idle, 's2'), ['other-session']);
    assert.deepEqual(named(idle.trace('s2'), 'decision').map((d) => d.decision), ['new-process']);
    const [first] = idle.log().filter((l) => l.kind === 'spawn');
    assert.doesNotThrow(() => process.kill(first.pid, 0), 'the other session\'s process stays');
    assert.equal(named(idle.trace('s1'), 'process-end').length, 0);
  } finally { await idle.service.close(); }

  const busy = setup([{ steps: [{ text: 'x'.repeat(40), slowMs: 100 }, { text: 'b' }, { text: 'c' }] }], { settings: () => settings() });
  try {
    const first = busy.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages: [user('one')], tools }), { sessionId: 's1' });
    for await (const e of first) if (e.type === 'text_delta') break; // its process is busy now
    await step(busy, [user('hi')], { sessionId: 's2' });
    assert.deepEqual(reasons(busy, 's2'), ['other-session'], 'busy, but not this session\'s');
    // Its own session's busy process is busy; the other session's idle one is another session's.
    await step(busy, [user('one'), user('two')], { sessionId: 's1' });
    assert.deepEqual(reasons(busy, 's1'), ['busy', 'other-session']);
    for await (const _ of first) { /* drain */ }
  } finally { await busy.service.close(); }
});

test('R3-002: a one-shot call is no continuation of a conversation with tools, and its context miss is one-shot', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    await step(env, messages, { tools: [] });
    assert.deepEqual(named(env.trace(), 'skip').map((s) => [s.reason]), [['one-shot-mismatch']]);
    const last = named(env.trace(), 'decision').at(-1);
    assert.deepEqual([last.decision, last.contextReused, last.contextMiss], ['new-process', false, 'one-shot']);
    assert.equal(named(env.trace(), 'process-end').length, 0, 'the conversation\'s process is not closed by it');
  } finally { await env.service.close(); }
});

test('R3-002: a changed leading system prompt, and a changed later system message, are told apart; a config change comes first', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }, { text: 'e' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, sys('Be brief.'), user('two'));
    messages.push((await step(env, messages)).msg); // continued with the reminder
    assert.deepEqual(reasons(env), []);
    // A later system message that went away.
    const without = messages.filter((m) => m.role !== 'system');
    messages.length = 0;
    messages.push(...without, user('three'));
    messages.push((await step(env, messages)).msg, user('four'));
    assert.deepEqual(reasons(env), ['system-messages-changed']);
    // The leading prompt.
    messages.push((await step(env, messages, { systemPrompt: 'You are pi, terser.' })).msg, user('five'));
    assert.deepEqual(reasons(env), ['system-messages-changed', 'system-prompt-changed']);
    // Both a setting and the prompt: the setting is named.
    await step(env, messages, { systemPrompt: 'You are pi, terser still.', maxTokens: 999 });
    assert.deepEqual(named(env.trace(), 'skip').at(-1).changed, ['maxTokens']);
    assert.equal(reasons(env).at(-1), 'config-change');
  } finally { await env.service.close(); }
});

test('R3-002: reminders past maxReminderChars and the conversation are reminder-cap-reached', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { settings: () => settings(), maxReminderChars: 60 });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, sys('Answer in Spanish.'), user('two'));
    messages.push((await step(env, messages)).msg, sys('Be brief.'), user('three'));
    assert.deepEqual(reasons(env), []);
    // Larger than the cap and than the whole conversation.
    messages.push((await step(env, messages)).msg, sys('x'.repeat(2_000)), user('four'));
    await step(env, messages);
    assert.deepEqual(named(env.trace(), 'skip').map((s) => s.reason), ['reminder-cap-reached']);
    await until(() => named(env.trace(), 'process-end').length === 1, 'the process end in the trace');
    assert.equal(named(env.trace(), 'process-end')[0].cause, 'not-continuable');
  } finally { await env.service.close(); }
});

// ---- S9: the reminder allowance is the larger of maxReminderChars and the size of the conversation a new process would rewrite.
const big = (n: number, c = 'x') => c.repeat(n);
const spawns = (env: Env) => env.log().filter((l) => l.kind === 'spawn').length;
const lastInput = (env: Env) => env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').at(-1).msg.message.content;

test('S9: a system message past maxReminderChars goes in as a reminder when the conversation is larger, on the user-input path', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user(big(60_000, 'h'))];
    messages.push((await step(env, messages)).msg, sys(big(33_000)), user('two'));
    assert.deepEqual((await step(env, messages)).msg.content, [{ type: 'text', text: 'b' }]);
    assert.equal(spawns(env), 1, 'no new process');
    assert.deepEqual(reasons(env), []);
    assert.equal(decisions(env).at(-1), 'continued-user-input');
    assert.equal(lastInput(env)[0].text, `<system-reminder>\n${big(33_000)}\n</system-reminder>`);
    assert.deepEqual(lastInput(env)[1], { type: 'text', text: 'two' });
  } finally { await env.service.close(); }
});

test('S9: the same on the tool-results path with messages after the results', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Steered.' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user(big(60_000, 'h'))];
    const first = await step(env, messages);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'), sys(big(33_000)), user('Actually, stop.'));
    assert.deepEqual((await step(env, messages)).msg.content, [{ type: 'text', text: 'Steered.' }]);
    assert.equal(spawns(env), 1, 'no new process');
    assert.deepEqual(reasons(env), []);
    assert.equal(decisions(env).at(-1), 'continued-tool-results');
    assert.equal(lastInput(env)[0].text, `<system-reminder>\n${big(33_000)}\n</system-reminder>`);
  } finally { await env.service.close(); }
});

test('S9: a reminder larger than both maxReminderChars and the conversation still starts a new process, and the skip says the sizes', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user('hi')];
    messages.push((await step(env, messages)).msg, sys(big(33_000)), user('two'));
    assert.deepEqual((await step(env, messages)).msg.content, [{ type: 'text', text: 'b' }]);
    assert.equal(spawns(env), 2);
    const [skip, ...more] = named(env.trace(), 'skip');
    assert.equal(more.length, 0);
    assert.equal(skip.reason, 'reminder-cap-reached');
    assert.deepEqual([skip.reminded, skip.reminderChars, skip.allowance], [0, `<system-reminder>\n${big(33_000)}\n</system-reminder>`.length, 32_000]);
    assert.deepEqual(lastInput(env), [{ type: 'text', text: 'two' }], 'the new process has the prompt, not a reminder');
  } finally { await env.service.close(); }
});

test('S9: the same cap on the tool-results path, with the sizes in the skip', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Fresh.' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'), sys(big(33_000)), user('Actually, stop.'));
    await step(env, messages);
    assert.equal(spawns(env), 2);
    const [skip] = named(env.trace(), 'skip');
    assert.equal(skip.reason, 'reminder-cap-reached');
    assert.deepEqual([skip.reminded, skip.allowance], [0, 32_000]);
    assert.equal(typeof skip.reminderChars, 'number');
  } finally { await env.service.close(); }
});

test('S9: reminders accumulate across turns and stop at the allowance, which grows with the conversation', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }, { text: 'e' }, { text: 'f' }] }], { settings: () => settings(), maxReminderChars: 10 });
  try {
    const messages: Message[] = [user(big(2_000, 'h'))];
    let last = await step(env, messages);
    let taken = 0;
    for (let i = 0; i < 6 && spawns(env) === 1; i++) {
      messages.push(last.msg, sys(big(700, String(i))), user(`next ${i}`));
      last = await step(env, messages);
      if (spawns(env) === 1) taken++;
    }
    assert.ok(taken >= 2, `several reminders go in before the allowance is reached (${taken})`);
    assert.equal(spawns(env), 2);
    const [skip] = named(env.trace(), 'skip');
    assert.equal(skip.reason, 'reminder-cap-reached');
    assert.ok(skip.reminded > 0 && skip.reminded + skip.reminderChars > skip.allowance, 'it stops past the allowance');
    assert.ok(skip.allowance > 10, 'the allowance is the conversation, not the small cap');
  } finally { await env.service.close(); }
});

test('R3-002: input a process cannot take is told apart: missing tool results, user messages instead of results, results nobody asked for', async () => {
  const calls = { toolCalls: [{ name: 'read_note', args: { name: 'a' } }, { name: 'get_weather', args: { city: 'x' } }] };
  const missing = setup([{ steps: [calls, { text: 'ok' }] }], { settings: () => settings() });
  try {
    const first = await step(missing, [user('go')]);
    await step(missing, [user('go'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs')]);
    assert.deepEqual(named(missing.trace(), 'skip').map((s) => s.reason), ['tool-results-missing'], 'one of two results');
  } finally { await missing.service.close(); }

  const users = setup([{ steps: [calls, { text: 'ok' }] }], { settings: () => settings() });
  try {
    const first = await step(users, [user('go')]);
    await step(users, [user('go'), first.msg, user('never mind')]);
    const [skip] = named(users.trace(), 'skip');
    assert.deepEqual([skip.reason, skip.roles], ['new-input-not-continuable', ['user']], 'user input while tool results are awaited is no cap');
  } finally { await users.service.close(); }

  const unasked = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings() });
  try {
    const first = await step(unasked, [user('go')]);
    await step(unasked, [user('go'), first.msg, result('toolu_x', 'read_note', 'eggs')]);
    const [skip] = named(unasked.trace(), 'skip');
    assert.deepEqual([skip.reason, skip.roles], ['new-input-not-continuable', ['toolResult']]);
  } finally { await unasked.service.close(); }
});

test('R3-002: a model the plan refuses on the warm process is update-refused, the turn ends with an error and the process ends with that cause', async () => {
  const env = setup([{ refuseModels: ['claude-sonnet-5-5'], steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    const second = await step(env, messages, { model: 'claude-sonnet-5-5' });
    assert.equal(second.msg.stopReason, 'error');
    assert.equal(second.events.at(-1)?.type, 'error');
    assert.deepEqual(reasons(env), ['update-refused']);
    await until(() => named(env.trace(), 'process-end').length === 1, 'the process end in the trace');
    assert.equal(named(env.trace(), 'process-end')[0].cause, 'update-refused');
    assert.equal(named(env.trace(), 'turn-end').at(-1).stopReason, 'error');
  } finally { await env.service.close(); }
});

// A new process after the first one, with the context notes the first one kept (changed by `tamper`).
async function secondProcess(tamper: (file: string) => void, extra: Parameters<typeof step>[2] = { maxTokens: 2000 }) {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings() });
  // These cases are about the rebuilt session file (the fallback of a native resume): with nothing kept to resume, a new process rebuilds.
  writeFileSync(env.paths.transcriptDir, '');
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages, { maxTokens: 1000 })).msg, user('two'));
    const [name] = readdirSync(env.paths.contextDir);
    assert.ok(name, 'the first process kept its notes');
    tamper(join(env.paths.contextDir, name!));
    await step(env, messages, extra);
    return named(env.trace(), 'decision').at(-1);
  } finally { await env.service.close(); }
}
const edit = (change: (kept: any) => void) => (file: string) => { const kept = JSON.parse(readFileSync(file, 'utf8')); change(kept); writeFileSync(file, JSON.stringify(kept)); };

test('R3-002/R3-004: each reason kept context notes are not used is recorded as its own', async () => {
  const reused = await secondProcess(() => {});
  assert.deepEqual([reused.contextReused, reused.contextMiss], [true, undefined], 'untouched notes are reused');
  const long = 2 * 3600_000;
  const old = await secondProcess((file) => utimesSync(file, (Date.now() - long) / 1000, (Date.now() - long) / 1000));
  assert.deepEqual([old.contextReused, old.contextMiss], [false, 'older-than-1h']);
  assert.equal((await secondProcess(edit((k) => { k.day = '1999-1-1'; }))).contextMiss, 'other-day');
  assert.equal((await secondProcess(() => {}, { maxTokens: 2000, model: 'claude-sonnet-5-5' })).contextMiss, 'other-model');
  assert.equal((await secondProcess(edit((k) => { k.prefix = 'x'; }))).contextMiss, 'prefix-differs');
  // R3-004: a notes file that is damaged or does not fit is not "none kept".
  assert.equal((await secondProcess((file) => writeFileSync(file, 'not json {'))).contextMiss, 'unreadable');
  assert.equal((await secondProcess((file) => writeFileSync(file, 'null'))).contextMiss, 'unreadable');
  assert.equal((await secondProcess(edit((k) => { k.entries = 'x'; }))).contextMiss, 'unreadable');
  assert.equal((await secondProcess(edit((k) => { k.messages = 0; }))).contextMiss, 'invalid-count');
  assert.equal((await secondProcess(edit((k) => { k.messages = 1.5; }))).contextMiss, 'invalid-count');
  assert.equal((await secondProcess(edit((k) => { k.messages = 'x'; }))).contextMiss, 'invalid-count');
  assert.equal((await secondProcess(edit((k) => { k.messages = 3; }))).contextMiss, 'ahead-of-conversation', 'not shorter than the conversation');
  assert.equal((await secondProcess(edit((k) => { k.messages = 99; }))).contextMiss, 'ahead-of-conversation');
});

test('R3-004: inspectContext tells a missing notes file from a damaged or unreadable one, and reuse is unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'ppc-ctx-'));
  roots.push(root);
  const dir = join(root, 'context');
  const now = Date.now();
  const fps = ['a', 'b', 'c'];
  assert.deepEqual(inspectContext(dir, 'k', 'm', false, fps, now), { miss: 'none-kept' }, 'no folder');
  keepContext(dir, 'k', 'm', false, ['a'], [{ type: 'attachment' }], now);
  assert.deepEqual(inspectContext(dir, 'other', 'm', false, fps, now), { miss: 'none-kept' }, 'no file for this key');
  assert.deepEqual(inspectContext(dir, 'k', 'm', false, fps, now), { messages: 1, entries: [{ type: 'attachment' }] });
  assert.deepEqual(inspectContext(dir, 'k', 'm', false, ['a'], now), { miss: 'ahead-of-conversation' });
  const [name] = readdirSync(dir);
  rmSync(join(dir, name!));
  mkdirSync(join(dir, name!));
  assert.deepEqual(inspectContext(dir, 'k', 'm', false, fps, now), { miss: 'unreadable' }, 'a folder where the file should be');
});

test('R3-006: the end of a turn reports only counters that are numbers, whatever the usage is, and an error turn still ends with an error event', async () => {
  const { ms, ...none } = usageFields({} as never, undefined, Date.now());
  assert.equal(typeof ms, 'number');
  assert.deepEqual(none, { process: undefined, input: null, output: null, cacheRead: null, cacheWrite: null, stopReason: undefined }, 'no usage at all');
  const env = setup([{ steps: [{ text: 'hi', stop: 'refusal', usage: { input_tokens: 'many', output_tokens: { x: 1 }, cache_read_input_tokens: 5, cache_creation_input_tokens: null } }] }], { settings: () => settings() });
  try {
    const { msg, events } = await step(env, [user('one')]);
    assert.equal(msg.stopReason, 'error');
    assert.equal(events.at(-1)?.type, 'error');
    const [end] = named(env.trace(), 'turn-end');
    assert.deepEqual([end.input, end.output, end.cacheRead, end.stopReason], [null, null, 5, 'error']);
  } finally { await env.service.close(); }
});

// T5c: kept context notes belong to the Claude Code context setting they were saved with (they hold the account's email when it was on).
// A new process after the first one, rebuilt (nothing kept to resume natively), the setting `first` for the first and `second` for the second.
async function contextSwitch(first: boolean, second: boolean, tamper: (file: string) => void = () => {}) {
  let on = first;
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings({ claudeCodeContext: on }) });
  writeFileSync(env.paths.transcriptDir, '');
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages, { maxTokens: 1000 })).msg, user('two'));
    const [name] = readdirSync(env.paths.contextDir);
    assert.ok(name, 'the first process kept its notes');
    tamper(join(env.paths.contextDir, name!));
    on = second;
    await step(env, messages, { maxTokens: 2000 });
    return { decision: named(env.trace(), 'decision').at(-1), kept: JSON.parse(readFileSync(join(env.paths.contextDir, name!), 'utf8')) };
  } finally { await env.service.close(); }
}

test('T5c: notes saved with Claude Code context on are not put back with it off, and the decision says context-changed', async () => {
  const { decision } = await contextSwitch(true, false);
  assert.deepEqual([decision.decision, decision.contextReused, decision.contextMiss], ['new-process', false, 'context-changed']);
});

test('T5c: notes saved with Claude Code context off are not put back with it on either', async () => {
  const { decision } = await contextSwitch(false, true);
  assert.deepEqual([decision.contextReused, decision.contextMiss], [false, 'context-changed']);
});

test('T5c (preserve): with the same setting the kept notes are still reused, on or off', async () => {
  for (const on of [true, false]) {
    const { decision, kept } = await contextSwitch(on, on);
    assert.deepEqual([decision.contextReused, decision.contextMiss], [true, undefined], `context ${on}`);
    assert.equal(kept.claudeCodeContext, on, 'the setting is stored with the notes');
  }
});

test('T5c: notes saved before the setting was stored are not put back, and are replaced by the new process\'s own', async () => {
  const { decision, kept } = await contextSwitch(false, false, edit((k) => { delete k.claudeCodeContext; }));
  assert.deepEqual([decision.contextReused, decision.contextMiss], [false, 'context-changed']);
  assert.equal(kept.claudeCodeContext, false, 'dropped once: the new process kept its own notes');
});

test('T5c: inspectContext names context-changed, and keeps its other reasons', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ppc-ctx-'));
  roots.push(dir);
  const now = Date.now();
  keepContext(dir, 'k', 'm', false, ['a'], [{ type: 'attachment' }], now);
  assert.deepEqual(inspectContext(dir, 'k', 'm', false, ['a', 'b'], now), { messages: 1, entries: [{ type: 'attachment' }] });
  assert.deepEqual(inspectContext(dir, 'k', 'm', true, ['a', 'b'], now), { miss: 'context-changed' });
  assert.deepEqual(inspectContext(dir, 'k', 'other', true, ['a', 'b'], now), { miss: 'other-model' }, 'the model is checked first');
});


// ---------------------------------------------------------------- trace-summary-gaps

test('S3: a new-input-not-continuable skip carries counts of the tool results awaited, matched and not matched, and no ids or content', async () => {
  const calls = { toolCalls: [{ name: 'read_note', args: { name: 'a' } }, { name: 'get_weather', args: { city: 'x' } }] };
  const some = setup([{ steps: [calls, { text: 'ok' }] }], { settings: () => settings() });
  try {
    const first = await step(some, [user('go')]);
    await step(some, [user('go'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs'), user('A note from pi')]);
    const [skip] = named(some.trace(), 'skip');
    assert.deepEqual([skip.reason, skip.roles, skip.awaiting, skip.matched, skip.unmatched], ['new-input-not-continuable', ['toolResult', 'user'], 2, 1, 0]);
  } finally { await some.service.close(); }

  const stale = setup([{ steps: [calls, { text: 'ok' }] }], { settings: () => settings() });
  try {
    const first = await step(stale, [user('go')]);
    await step(stale, [user('go'), first.msg, result('toolu_stale_ZEBRA', 'read_note', MARKER), user('A note from pi')]);
    const [skip] = named(stale.trace(), 'skip');
    assert.deepEqual([skip.awaiting, skip.matched, skip.unmatched], [2, 0, 1]);
    const raw = readFileSync(stale.file(), 'utf8');
    assert.ok(!raw.includes('ZEBRA') && !raw.includes(MARKER), 'counts only: no tool id and no content');
  } finally { await stale.service.close(); }

  const unasked = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings() });
  try {
    const first = await step(unasked, [user('go')]);
    await step(unasked, [user('go'), first.msg, result('toolu_x', 'read_note', 'eggs')]);
    const [skip] = named(unasked.trace(), 'skip');
    assert.deepEqual([skip.reason, skip.roles, skip.awaiting, skip.matched, skip.unmatched], ['new-input-not-continuable', ['toolResult'], 0, 0, 1]);
  } finally { await unasked.service.close(); }
});

test('S4: a new process says how long it took from spawn to ready, rebuilt and native', async () => {
  const delay = 150;
  const env = setup([{ initDelayMs: delay, steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { settings: () => settings(), idleMs: 100 });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    await until(() => named(env.trace(), 'process-end').length === 1, 'the process end in the trace');
    await step(env, messages);
    const news = named(env.trace(), 'decision').filter((d) => d.decision === 'new-process');
    assert.deepEqual(news.map((d) => d.resume), ['rebuilt', 'native']);
    for (const d of news) assert.ok(Number.isInteger(d.readyMs) && d.readyMs >= delay && d.readyMs < 5_000, `${d.resume}: readyMs ${d.readyMs}`);
    const warm = named(env.trace(), 'decision').filter((d) => d.decision !== 'new-process');
    for (const d of warm) assert.equal('readyMs' in d, false);
  } finally { await env.service.close(); }
});

test('S1: a reminder that goes in with tool results is recorded as reminderChars, and none is recorded when there was none', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Steered.' }] }], { settings: () => settings() });
  try {
    const messages: Message[] = [user('hi')];
    const first = await step(env, messages);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'), { role: 'system', content: 'Be brief.', timestamp: Date.now() } as Message, user('Also.'));
    await step(env, messages);
    const done = named(env.trace(), 'decision').find((d) => d.decision === 'continued-tool-results');
    assert.equal(done.reminderChars, '<system-reminder>\nBe brief.\n</system-reminder>'.length);
    assert.equal(done.userMessages, 1);
  } finally { await env.service.close(); }

  const plain = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'ok' }] }], { settings: () => settings() });
  try {
    const first = await step(plain, [user('hi')]);
    await step(plain, [user('hi'), first.msg, result('toolu_fake_1_0', 'read_note', 'A')]);
    const done = named(plain.trace(), 'decision').find((d) => d.decision === 'continued-tool-results');
    assert.equal('reminderChars' in done, false);
  } finally { await plain.service.close(); }
});
