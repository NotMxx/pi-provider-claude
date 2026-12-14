// The diagnostic trace through the service against the fake `claude`: what it records about each turn, and that it
// is opt-in, holds no conversation text and never fails a turn. Everything is read from the trace file.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { normalizeContext, type AssistantMessageEvent, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { openClaudeService } from '../../src/provider/provider.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 15_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const ENV = 'PI_PROVIDER_CLAUDE_TRACE';
const MARKER = 'ZEBRA-MARKER-7731';
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const settings = (change: Partial<ClaudeSettings> = {}): ClaudeSettings =>
  ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true, ...change });

function setup(script: unknown[], options: { settings?: () => ClaudeSettings; maxProcesses?: number; idleMs?: number } = {}) {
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
async function until(check: () => boolean) {
  const end = Date.now() + 8_000;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.ok(check(), 'the expected trace event did not appear');
}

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

test('user messages after tool results start a new process, and the reason and the old process end are recorded', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Done.' }] }], { settings: () => settings() });
  try {
    const first = await step(env, [user('Fruit?')]);
    const second = await step(env, [user('Fruit?'), first.msg, result('toolu_fake_1_0', 'read_note', 'eggs'), user('A note from pi')]);
    assert.deepEqual(second.msg.content, [{ type: 'text', text: 'Done.' }]);
    assert.deepEqual(decisions(env), ['new-process', 'new-process']);
    const [skip] = named(env.trace(), 'skip');
    assert.equal(skip.reason, 'new-input-not-continuable');
    assert.deepEqual(skip.roles, ['toolResult', 'user']);
    await until(() => named(env.trace(), 'process-end').length === 1);
    assert.equal(named(env.trace(), 'process-end')[0].cause, 'not-continuable');
    assert.equal(skip.process, named(env.trace(), 'process-end')[0].process);
    assert.notEqual(skip.process, named(env.trace(), 'decision')[1].process);
  } finally { await env.service.close(); }
});

test('a config change names the field that changed, and kept context notes are reused by the new process', async () => {
  let claudeCodeContext = false;
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { settings: () => settings({ claudeCodeContext }) });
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
    await until(() => named(env.trace(), 'process-end').length === 1);
    assert.equal(named(env.trace(), 'process-end')[0].cause, 'session-sibling');
  } finally { await env.service.close(); }
});

test('process ends record the cause: idle timeout, pool eviction, an error, an abort and the process exiting by itself', async () => {
  const idle = setup([{ steps: [{ text: 'a' }] }], { settings: () => settings(), idleMs: 100 });
  try {
    await step(idle, [user('hi')]);
    await until(() => named(idle.trace(), 'process-end').length === 1);
    assert.equal(named(idle.trace(), 'process-end')[0].cause, 'idle-timeout');
  } finally { await idle.service.close(); }

  const pool = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { settings: () => settings(), maxProcesses: 1 });
  try {
    await step(pool, [user('hi')]);
    await step(pool, [user('hi')], { sessionId: 's2' });
    await until(() => named(pool.trace('s1'), 'process-end').length === 1);
    assert.equal(named(pool.trace('s1'), 'process-end')[0].cause, 'pool-eviction');
  } finally { await pool.service.close(); }

  const failing = setup([{ steps: [{ error: 'boom' }, { crash: 'bye\n' }] }], { settings: () => settings() });
  try {
    assert.equal((await step(failing, [user('hi')])).msg.stopReason, 'error');
    assert.equal((await step(failing, [user('again')], { sessionId: 's3' })).msg.stopReason, 'error');
    await until(() => named(failing.trace('s1'), 'process-end').length === 1 && named(failing.trace('s3'), 'process-end').length === 1);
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
    await until(() => named(abort.trace(), 'process-end').length === 1);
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
