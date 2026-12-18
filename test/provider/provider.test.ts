// The provider against a scripted stand-in for the `claude` binary (test/fixtures/fake-claude.mjs), which drives the
// real MCP bridge. No network and no real Claude login are used. Requests go in as pi-ai hands them to a provider
// (a normalized TranscriptContext), and each answer is pi's own final AssistantMessage, which the next request's
// transcript carries, as pi's agent loop does.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, mock } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { isRetryableAssistantError, normalizeContext, renderSystemMessageUpdate, type AssistantMessageEvent, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { CLAUDE_CODE_VERSION, dataPaths, PROVIDER_ID } from '../../src/env.ts';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import type { RateLimitInfo } from '../../src/billing.ts';
import type { Rates, RatesLookup } from '../../src/cost.ts';
import { claudeModel } from '../../src/models.ts';
import { writeClaudeSettings, type ClaudeSettings } from '../../src/settings.ts';
import { ASK_QUESTION, EXTRA_USAGE_WARNING, openClaudeService, type ExtraUsageHooks } from '../../src/provider/provider.ts';
import { isAlive } from '../../src/process-tree.ts';
import { until } from '../fixtures/until.ts';

/** Every case fails within 15 s instead of hanging the run. */
const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 15_000 }, fn);

const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

type Options = { binary?: string; settings?: () => ClaudeSettings; maxProcesses?: number; idleMs?: number; oneShotIdleMs?: number; extraUsage?: ExtraUsageHooks; maxReminderChars?: number;
  onRateLimit?: (info: RateLimitInfo, model?: string) => void; rates?: RatesLookup; onCostUnpriced?: (reason: string) => void };

/** A service whose `claude` is the fake, following `script`; `log()` returns what the fake was given. */
function setup(script: unknown[], options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-provider-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const binary = options.binary ?? FAKE;
  const service = openClaudeService({ paths, binary: async () => binary, settings: options.settings, maxProcesses: options.maxProcesses, idleMs: options.idleMs, oneShotIdleMs: options.oneShotIdleMs, extraUsage: options.extraUsage, maxReminderChars: options.maxReminderChars, onRateLimit: options.onRateLimit, rates: options.rates, onCostUnpriced: options.onCostUnpriced });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { root, paths, service, log };
}
type Env = ReturnType<typeof setup>;

const tools = [
  { name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
  { name: 'get_weather', description: 'Weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const result = (id: string, name: string, text: string): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });

type Extra = { model?: string; systemPrompt?: string; tools?: typeof tools } & SimpleStreamOptions;

/** One streamSimple; returns pi's final message, the events, and their types in order. */
/** Waits until the fake has sent its late billing report (`billingDelayMs`), and the provider has had time to read it. */
async function lateReport(env: Env) {
  await until(() => env.log().some((l) => l.kind === 'late-billing'), 'the late billing report');
  await new Promise((r) => setTimeout(r, 50));
}

async function step(env: Env, messages: Message[], extra: Extra = {}) {
  const { model = 'claude-haiku-5-5', systemPrompt = 'You are pi.', tools: toolList = tools, ...options } = extra;
  const context = normalizeContext({ systemPrompt, messages, tools: toolList });
  const stream = env.service.streamSimple(claudeModel(model)!, context, { sessionId: 's1', ...options });
  const events: AssistantMessageEvent[] = [];
  for await (const e of stream) events.push(e);
  const msg = await stream.result();
  return { msg, events, kinds: events.map((e) => e.type), done: events.at(-1)! };
}

const toolCalls = (events: AssistantMessageEvent[]) => events.flatMap((e) => e.type === 'toolcall_end' ? [e.toolCall] : []);

test('a tool call is handed to pi, and its result goes back into the same warm process', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'groceries' } }] }, { text: 'Mango.' }, { text: 'You are welcome.' }] }]);
  try {
    const messages: Message[] = [user('Fruit on my note?')];
    const first = await step(env, messages);
    assert.equal(first.msg.stopReason, 'toolUse');
    assert.deepEqual(first.kinds, ['start', 'toolcall_start', 'toolcall_delta', 'toolcall_delta', 'toolcall_end', 'done']);
    assert.deepEqual(toolCalls(first.events), [{ type: 'toolCall', id: 'toolu_fake_1_0', name: 'read_note', arguments: { name: 'groceries' } }],
      'one complete call, without the mcp__pi__ prefix');
    assert.deepEqual(first.msg.content, toolCalls(first.events));

    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'eggs and a mango'));
    const second = await step(env, messages);
    assert.equal(second.msg.stopReason, 'stop');
    assert.deepEqual(second.msg.content, [{ type: 'text', text: 'Mango.' }]);

    messages.push(second.msg, user('Thanks'));
    const third = await step(env, messages);
    assert.deepEqual(third.msg.content, [{ type: 'text', text: 'You are welcome.' }]);

    const log = env.log();
    assert.equal(log.filter((l) => l.kind === 'spawn').length, 1, 'one process for the whole conversation');
    assert.deepEqual(log.filter((l) => l.kind === 'mcp-result').map((l) => l.result),
      [{ content: [{ type: 'text', text: 'eggs and a mango' }], isError: false }], 'the held call got pi\'s result');
    const stdin = log.filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content);
    assert.deepEqual(stdin, [[{ type: 'text', text: 'Fruit on my note?' }], [{ type: 'text', text: 'Thanks' }]], 'each user message goes in live');
    assert.equal(log.find((l) => l.kind === 'spawn').resume, undefined, 'a new conversation needs no session file');
  } finally { await env.service.close(); }
});

test('text streams as balanced events in pi\'s order, with the partial message updated before each event', async () => {
  const env = setup([{ steps: [{ text: 'Hello there, friend.' }, { text: 'Again.' }] }]);
  try {
    const seen: string[] = [];
    const context = normalizeContext({ systemPrompt: 'You are pi.', messages: [user('Hi')], tools });
    const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, context, { sessionId: 's1' });
    // `partial` is pi's live response-so-far, so it is read the moment each event is pushed.
    const push = stream.push.bind(stream);
    stream.push = (e) => { if (e.type === 'text_delta') seen.push((e.partial.content[e.contentIndex] as { text: string }).text); push(e); };
    for await (const _ of stream) { /* drain */ }
    assert.deepEqual(seen, ['Hello th', 'Hello there, fri', 'Hello there, friend.'], 'each delta is already in the partial');
    const r = await step(env, [user('Hi'), await stream.result(), user('again')]);
    assert.deepEqual(r.kinds, ['start', 'text_start', 'text_delta', 'text_end', 'done']);
  } finally { await env.service.close(); }
});

test('two tool calls in one message: both reach pi, and the results answer the held calls in order', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'get_weather', args: { city: 'Monterrey' } }, { name: 'get_weather', args: { city: 'Oaxaca' } }] }, { text: 'Both sunny.' }] }]);
  try {
    const messages: Message[] = [user('Weather in both?')];
    const first = await step(env, messages);
    const calls = toolCalls(first.events);
    assert.deepEqual(calls.map((c) => c.arguments.city), ['Monterrey', 'Oaxaca']);
    // pi may finish them in any order.
    messages.push(first.msg, result(calls[1]!.id, 'get_weather', 'Oaxaca 30 C'), result(calls[0]!.id, 'get_weather', 'Monterrey 27 C'));
    assert.deepEqual((await step(env, messages)).msg.content, [{ type: 'text', text: 'Both sunny.' }]);
    assert.deepEqual(env.log().filter((l) => l.kind === 'mcp-result').map((l) => [l.args.city, l.result.content[0].text]),
      [['Monterrey', 'Monterrey 27 C'], ['Oaxaca', 'Oaxaca 30 C']]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
  } finally { await env.service.close(); }
});

test("the binary runs with all of Claude Code's own features off, pi's prompt replacing Claude Code's, pi's tools only, and no inherited secrets", async () => {
  process.env.PPC_SECRET_FOR_TEST = 'must-not-leak';
  const env = setup([{ steps: [{ text: 'Hi.' }] }]);
  try {
    const r = await step(env, [user('Hi')], { maxTokens: 9000 });
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'Hi.' }]);
    const spawned = env.log().find((l) => l.kind === 'spawn');
    const args: string[] = spawned.args;
    const flag = (name: string) => args[args.indexOf(name) + 1];
    assert.equal(flag('--tools'), '', 'Claude Code\'s built-in tools are off');
    assert.equal(flag('--setting-sources'), '');
    assert.equal(flag('--model'), 'claude-haiku-5-5');
    assert.equal(flag('--allowedTools'), 'mcp__pi', 'every tool of pi\'s server, also ones added later');
    assert.equal(flag('--system-prompt-snapshot'), 'off');
    assert.deepEqual(spawned.mcpConfig, { pi: { type: 'sdk', name: 'pi' } }, 'tools travel on the binary\'s own channel');
    for (const f of ['--strict-mcp-config', '--disable-slash-commands', '--no-chrome', '--thinking=disabled']) assert.ok(args.includes(f), f);
    assert.match(flag('--session-id'), /^[0-9a-f-]{36}$/, 'Claude Code records the session under an id the extension knows');
    assert.ok(!args.includes('--bare'), '--bare would switch off the subscription login');
    const init = env.log().find((l) => l.kind === 'initialize');
    assert.deepEqual([init.systemPrompt, init.appendSystemPrompt], [['You are pi.'], undefined], 'by default pi\'s prompt replaces Claude Code\'s');
    assert.equal(spawned.env.PPC_SECRET_FOR_TEST, undefined);
    assert.equal(spawned.env.CLAUDE_CONFIG_DIR, env.paths.configDir, 'the extension\'s own Claude Code folder');
    assert.equal(spawned.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    assert.equal(spawned.env.DISABLE_AUTO_COMPACT, '1');
    assert.equal(spawned.env.CLAUDE_CODE_DISABLE_FAST_MODE, '1', 'fast mode, which bills at a higher rate, is off');
    assert.equal(spawned.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '9000');
    assert.deepEqual(env.log().find((l) => l.kind === 'mcp-list').tools,
      tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters, _meta: { 'anthropic/maxResultSizeChars': 500000 } })),
      'every tool lifts Claude Code\'s 50,000-character limit on one result to the documented most (500,000), so a large result reaches the model and not a saved file it cannot read');
    // The process reports its folder by its real path (the system's temp folder may be a link, as on macOS).
    assert.ok(spawned.cwd.startsWith(realpathSync(env.paths.workDir) + sep), 'a working folder of its own');
    assert.deepEqual(readdirSync(spawned.cwd), [], 'an empty working folder');
  } finally { delete process.env.PPC_SECRET_FOR_TEST; await env.service.close(); }
});

test('Claude Code gets pi\'s prompt without its <tools> list and the tools with slimmer schemas: the same names, descriptions and parameters', async () => {
  const closedTool = { name: 'edit_note', description: 'Edit a note.', parameters: {
    type: 'object', additionalProperties: false, required: ['name', 'mode'],
    properties: { name: { type: 'string' }, mode: { anyOf: [{ const: 'append', type: 'string' }, { const: 'replace', type: 'string' }], description: 'How' } },
  } };
  const withTools = [tools[0]!, closedTool];
  const listed = '<tools>\n- read_note: Read a note.\n- edit_note: Edit a note.\n\nAdditional tools may be available.\n</tools>';
  const systemPrompt = `You are pi.\n\n${listed}\n\n<rules>\n- Use read_note first.\n</rules>`;
  const env = setup([{ steps: [{ text: 'Done.' }] }]);
  try {
    await step(env, [user('Hi')], { tools: withTools, systemPrompt });
    const log = env.log();
    const init = log.find((l) => l.kind === 'initialize');
    assert.deepEqual(init.systemPrompt, ['You are pi.\n\n<rules>\n- Use read_note first.\n</rules>'], 'only the list of the tools the request offers anyway is gone');
    assert.deepEqual(log.find((l) => l.kind === 'mcp-list').tools.map((t: any) => t.name), ['read_note', 'edit_note']);
    const [read, edit] = log.find((l) => l.kind === 'mcp-list').tools;
    assert.equal(read.description, 'Read a note.');
    assert.equal(edit.description, 'Edit a note.');
    assert.deepEqual(read.inputSchema, tools[0]!.parameters, 'a schema with nothing to slim is as pi wrote it');
    assert.deepEqual(edit.inputSchema, {
      type: 'object', required: ['name', 'mode'],
      properties: { name: { type: 'string' }, mode: { description: 'How', type: 'string', enum: ['append', 'replace'] } },
    });
    // pi still holds the original schema, which it checks the call against.
    assert.equal(closedTool.parameters.additionalProperties, false);
    assert.ok('anyOf' in closedTool.parameters.properties.mode);
  } finally { await env.service.close(); }
});

test('a prompt whose <tools> list names a tool the request does not offer is sent whole', async () => {
  const systemPrompt = 'You are pi.\n\n<tools>\n- read_note: Read a note.\n- ghost: Not offered.\n\nAdditional tools may be available.\n</tools>\n\n<rules>\n- x\n</rules>';
  const env = setup([{ steps: [{ text: 'Done.' }] }]);
  try {
    await step(env, [user('Hi')], { systemPrompt });
    assert.deepEqual(env.log().find((l) => l.kind === 'initialize').systemPrompt, [systemPrompt]);
  } finally { await env.service.close(); }
});

test('a new process (after a restart) gets the whole conversation as a native session, tool calls included, foreign or unsigned thinking left out', async () => {
  const env = setup([{ steps: [{ text: 'It was a mango.' }] }]);
  try {
    const prior: Message = { role: 'assistant', api: 'anthropic-messages', provider: 'anthropic', model: 'claude-haiku-5-5', stopReason: 'toolUse',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'thinking', thinking: 'look it up', thinkingSignature: 'theirs' }, { type: 'text', text: 'Checking.' }, { type: 'toolCall', id: 'call|1', name: 'read_note', arguments: { name: 'groceries' } }], timestamp: 1 };
    const failed: Message = { ...prior, content: [{ type: 'text', text: 'half' }], stopReason: 'error' };
    const messages = [user('Fruit on my note?'), prior, result('call|1', 'read_note', 'eggs and a mango'), failed, user('Which fruit was it?')];
    const r = await step(env, messages, { reasoning: 'high' });
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'It was a mango.' }]);
    const spawned = env.log().find((l) => l.kind === 'spawn');
    const session = spawned.resume.trim().split('\n').map((l: string) => JSON.parse(l));
    assert.deepEqual(session.map((e: any) => e.message.content), [
      [{ type: 'text', text: 'Fruit on my note?' }],
      [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'call_1', name: 'mcp__pi__read_note', input: { name: 'groceries' } }],
      [{ tool_use_id: 'call_1', type: 'tool_result', content: [{ type: 'text', text: 'eggs and a mango' }] }],
    ], 'another provider\'s signature is not sent, and a failed answer is left out');
    assert.equal(session[1].message.stop_reason, 'tool_use');
    assert.ok(session.every((e: any, i: number) => e.parentUuid === (i ? session[i - 1].uuid : null)), 'entries are chained');
    assert.ok(session.every((e: any) => e.version === CLAUDE_CODE_VERSION), 'the session names the pinned Claude Code version');
    assert.ok(spawned.args.includes('--resume'));
    assert.deepEqual(env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content),
      [[{ type: 'text', text: 'Which fruit was it?' }]], 'the newest user message goes in live, as in a warm process');
  } finally { await env.service.close(); }
});

test('a resumed session writes each answer under its real response id, msg_pi_<index> when it has none or the id repeats', async () => {
  const env = setup([{ steps: [{ text: 'Done.' }] }]);
  try {
    const answer = (text: string, responseId?: string): Message => ({ role: 'assistant', api: 'claude-code-process', provider: PROVIDER_ID, model: 'claude-haiku-5-5', stopReason: 'stop',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'text', text }], timestamp: 1, ...(responseId ? { responseId } : {}) } as Message);
    const messages = [user('one'), answer('a', 'msg_01REAL_ONE'), user('two'), answer('b'), user('three'), answer('c', 'msg_01REAL_ONE'), user('four')];
    assert.deepEqual((await step(env, messages)).msg.content, [{ type: 'text', text: 'Done.' }]);
    const session = env.log().find((l) => l.kind === 'spawn').resume.trim().split('\n').map((l: string) => JSON.parse(l));
    assert.deepEqual(session.filter((e: any) => e.type === 'assistant').map((e: any) => e.message.id), ['msg_01REAL_ONE', 'msg_pi_3', 'msg_pi_5']);
  } finally { await env.service.close(); }
});

test('a process after a restart gets Claude Code\'s context where the first process had it; the recorded sessions are removed', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }, { text: 'Again.' }] }]);
  // These cases are about the rebuilt session file (the fallback of a native resume): with nothing kept to resume, a new process rebuilds.
  writeFileSync(env.paths.transcriptDir, '');
  const recorded = () => { try { return readdirSync(join(env.paths.configDir, 'projects', '-fake')); } catch { return []; } };
  const messages = [user('Hello')];
  messages.push((await step(env, messages)).msg as Message);
  assert.equal(recorded().length, 1, 'the process records its session');
  await env.service.close();
  assert.deepEqual(recorded(), [], 'removed when the process ends');
  const again = { ...env, service: openClaudeService({ paths: env.paths, binary: async () => FAKE }) };
  try {
    messages.push(user('And now?'));
    assert.deepEqual((await step(again, messages)).msg.content, [{ type: 'text', text: 'Again.' }]);
    const spawned = env.log().filter((l) => l.kind === 'spawn');
    assert.equal(spawned.length, 2);
    const session = spawned[1].resume.trim().split('\n').map((l: string) => JSON.parse(l));
    assert.deepEqual(session.map((e: any) => e.type), ['user', 'attachment', 'assistant'], 'the context follows the first message, as in the first process');
    assert.deepEqual(session[1].rendered, [{ content: '<system-reminder>\nFake context.\n</system-reminder>' }]);
    assert.ok(spawned[1].args.includes('--fork-session'), 'a resumed process records a session of its own');
  } finally { await again.service.close(); }
  assert.deepEqual(recorded(), []);
});

test('what Claude Code recorded for a pi that died is removed when the next pi starts; a live pi\'s is kept', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }] }]);
  const dead = spawnSync(process.execPath, ['-e', '']).pid!;
  const projects = join(env.paths.configDir, 'projects', '-somewhere');
  mkdirSync(projects, { recursive: true });
  const leftBy = (pid: number, id: string) => {
    mkdirSync(join(env.paths.runDir, String(pid)), { recursive: true });
    writeFileSync(join(env.paths.runDir, String(pid), `${id}.record`), '');
    writeFileSync(join(projects, `${id}.jsonl`), '{"conversation":"and the account"}\n');
    mkdirSync(join(projects, id));
  };
  const deadId = '00000000-0000-4000-8000-00000000dead', liveId = '00000000-0000-4000-8000-0000000011fe';
  leftBy(dead, deadId);
  leftBy(process.ppid, liveId);
  try {
    await step(env, [user('Hello')]);
    assert.deepEqual(readdirSync(projects).sort(), [liveId, `${liveId}.jsonl`], 'the dead pi\'s record is gone, the live one\'s stays');
  } finally { await env.service.close(); }
});

test('a record no process has touched for longer than a process lives is removed, even if its pi seems alive', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }] }]);
  const projects = join(env.paths.configDir, 'projects', '-somewhere');
  mkdirSync(projects, { recursive: true });
  // The pid of a pi that died, taken by another process: its mark is never swept.
  const stale = join(projects, '00000000-0000-4000-8000-0000000000d1.jsonl'), recent = join(projects, '00000000-0000-4000-8000-0000000000e0.jsonl');
  writeFileSync(stale, '{}\n');
  writeFileSync(recent, '{}\n');
  const old = (Date.now() - 26 * 3600_000) / 1000;
  utimesSync(stale, old, old);
  try {
    await step(env, [user('Hello')]);
    assert.deepEqual(readdirSync(projects), ['00000000-0000-4000-8000-0000000000e0.jsonl']);
  } finally { await env.service.close(); }
});

test('a one-shot call (no tools) neither keeps nor gets the conversation\'s context', async () => {
  const env = setup([{ steps: [{ text: 'Summary.' }, { text: 'Summary 2.' }] }]);
  try {
    await step(env, [user('Summarize.')], { tools: [] });
    assert.ok(!existsSync(env.paths.contextDir) || readdirSync(env.paths.contextDir).length === 0);
  } finally { await env.service.close(); }
});

test('thinking this provider streamed keeps its signature, and a cold resume with the same model sends it back', async () => {
  const env = setup([{ steps: [{ thinking: { text: 'hmm', signature: 'sig-x' }, toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'ok' }] }]);
  const env2 = setup([{ steps: [{ text: 'resumed' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages, { reasoning: 'high' });
    assert.deepEqual(first.msg.content[0], { type: 'thinking', thinking: 'hmm', thinkingSignature: 'sig-x' });
    assert.deepEqual(first.kinds.slice(0, 4), ['start', 'thinking_start', 'thinking_delta', 'thinking_end']);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'));
    // Another service (a restart) has no warm process: it resumes mid-tool from the session file.
    const r = await step(env2, messages, { reasoning: 'high' });
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'resumed' }]);
    const session = env2.log().find((l) => l.kind === 'spawn').resume.trim().split('\n').map((l: string) => JSON.parse(l));
    assert.deepEqual(session[1].message.content[0], { type: 'thinking', thinking: 'hmm', signature: 'sig-x' });
  } finally { await env.service.close(); await env2.service.close(); }
});

test('a history that ends in tool results (a restart mid-tool) continues with an empty trigger', async () => {
  const env = setup([{ steps: [{ text: 'It was a mango.' }] }]);
  try {
    const prior = { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'read_note', arguments: { name: 'groceries' } }], timestamp: 1 } as unknown as Message;
    const r = await step(env, [user('Fruit?'), prior, result('c1', 'read_note', 'a mango')]);
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'It was a mango.' }]);
    const session = env.log().find((l) => l.kind === 'spawn').resume.trim().split('\n').map((l: string) => JSON.parse(l));
    assert.equal(session.at(-1).message.content[0].type, 'tool_result', 'the result is in the file');
    assert.deepEqual(env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content), [[]]);
  } finally { await env.service.close(); }
});

test('a message pi adds after only some of the awaited tool results resumes in a new process and retires the old one', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }, { name: 'get_weather', args: { city: 'x' } }] }, { text: 'Steered.' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'), user('Actually, stop.'));
    const r = await step(env, messages);
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'Steered.' }]);
    const spawns = env.log().filter((l) => l.kind === 'spawn');
    assert.equal(spawns.length, 2);
    assert.match(spawns[1].resume, /tool_result/);
    await until(() => !isAlive(spawns[0].pid), 'the superseded process to be stopped');
    assert.throws(() => process.kill(spawns[0].pid, 0), 'the superseded process was stopped');
  } finally { await env.service.close(); }
});

// What a warm process is sent when it is continued: the host's answers to Claude's tool calls and the user messages, in the
// order the fake received them. The messages go in first, while Claude waits for its tool, so that Claude Code takes them
// into the request that carries the results (`injected-user`); sent after the answers they would be a turn of their own
// (`late-user`), answered with a response pi never reads.
const wireOrder = (env: Env) => env.log().filter((l) => l.kind === 'tool-answer' || (l.kind === 'stdin' && l.msg.type === 'user'))
  .map((l) => l.kind === 'tool-answer' ? `answer ${l.name}: ${JSON.stringify(l.result.content[0].text)}` : `user ${JSON.stringify(l.msg.message.content)}`);
const text = (t: string) => ({ type: 'text', text: t });

test('tool results followed by user messages continue the same process: the messages go in, in order, while it waits, and the results answer the awaited calls', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }, { name: 'get_weather', args: { city: 'x' } }] }, { text: 'Steered.' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages);
    const process0 = env.log().find((l) => l.kind === 'spawn').pid;
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'), result('toolu_fake_1_1', 'get_weather', 'sunny'), user('Actually, stop.'), user('And say why.'));
    const r = await step(env, messages);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [text('Steered.')]);
    const log = env.log();
    assert.deepEqual(log.filter((l) => l.kind === 'spawn').map((l) => l.pid), [process0], 'no new process');
    assert.deepEqual(log.filter((l) => l.kind === 'synthetic'), [], 'no resumed history, so no junction');
    assert.deepEqual(wireOrder(env), [
      `user ${JSON.stringify([text('Go')])}`,
      `user ${JSON.stringify([text('Actually, stop.'), text('And say why.')])}`,
      'answer read_note: "A"',
      'answer get_weather: "sunny"',
    ]);
    assert.deepEqual(log.filter((l) => l.kind === 'injected-user').map((l) => l.count), [1], 'the messages went into the request that carries the results');
    assert.deepEqual(log.filter((l) => l.kind === 'late-user'), [], 'and not into a turn of their own');
    assert.doesNotThrow(() => process.kill(process0, 0), 'the process is still the conversation\'s');
    // And it goes on: the next message is a plain continuation of that process.
    messages.push(r.msg, user('Thanks'));
    await step(env, messages);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
  } finally { await env.service.close(); }
});

test('a system change made with the tool results and the user message goes in as one reminder, before the user content', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Steered.' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'), sys('Be brief.'), user('Actually, stop.'));
    assert.deepEqual((await step(env, messages)).msg.content, [text('Steered.')]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
    assert.deepEqual(wireOrder(env).slice(1), [`user ${JSON.stringify([reminder('Be brief.'), text('Actually, stop.')])}`, 'answer read_note: "A"']);
  } finally { await env.service.close(); }
});

test('tool results and a user message still start a new process when a setting, the leading prompt or the reminder cap says so', async () => {
  const cases: Array<[string, (env: Env) => Extra, Options]> = [
    ['a changed reasoning level', () => ({ reasoning: 'high' }), {}],
    ['a changed leading prompt', () => ({ systemPrompt: 'You are another pi.' }), {}],
    ['reminders past the cap', () => ({}), { maxReminderChars: 5 }],
  ];
  for (const [name, change, options] of cases) {
    const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Fresh.' }] }], options);
    try {
      const messages: Message[] = [user('Go')];
      const first = await step(env, messages);
      messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'), ...(name === 'reminders past the cap' ? [sys('x'.repeat(2_000))] : []), user('Actually, stop.'));
      assert.deepEqual((await step(env, messages, change(env))).msg.content, [text('Fresh.')], name);
      assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 2, `${name}: a new process`);
    } finally { await env.service.close(); }
  }
});

test('PRESERVE: tool results alone continue the warm process with no user input sent', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Read.' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'));
    assert.deepEqual((await step(env, messages)).msg.content, [text('Read.')]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
    assert.deepEqual(wireOrder(env), [`user ${JSON.stringify([text('Go')])}`, 'answer read_note: "A"']);
    assert.equal(env.log().filter((l) => l.kind === 'queued-user').length, 0, 'no user input goes in with tool results alone');
  } finally { await env.service.close(); }
});

test('images in user messages and tool results reach Claude Code as Anthropic image blocks', async () => {
  const env = setup([{ steps: [{ text: 'A cat.' }] }]);
  try {
    const image = { type: 'image' as const, data: 'aGk=', mimeType: 'image/png' };
    const prior = { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'read_note', arguments: {} }], timestamp: 1 } as unknown as Message;
    const shot: Message = { role: 'toolResult', toolCallId: 'c1', toolName: 'read_note', content: [image], isError: true, timestamp: 1 };
    await step(env, [user('look'), prior, shot, { role: 'user', content: [{ type: 'text', text: 'and this?' }, image], timestamp: 1 }]);
    const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } };
    const session = env.log().find((l) => l.kind === 'spawn').resume.trim().split('\n').map((l: string) => JSON.parse(l));
    assert.deepEqual(session.at(-1).message.content, [{ type: 'tool_result', tool_use_id: 'c1', content: [block], is_error: true }]);
    assert.deepEqual(env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content),
      [[{ type: 'text', text: 'and this?' }, block]]);
  } finally { await env.service.close(); }
});

test('an image a warm tool call returns reaches Claude Code as MCP image content', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'pic' } }] }, { text: 'Seen.' }] }]);
  try {
    const messages: Message[] = [user('Show')];
    const first = await step(env, messages);
    messages.push(first.msg, { role: 'toolResult', toolCallId: 'toolu_fake_1_0', toolName: 'read_note', content: [{ type: 'text', text: 'here' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }], isError: false, timestamp: 1 });
    await step(env, messages);
    assert.deepEqual(env.log().find((l) => l.kind === 'mcp-result').result,
      { content: [{ type: 'text', text: 'here' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }], isError: false });
  } finally { await env.service.close(); }
});

test('model, effort and tools change inside the warm process; only a new leading system prompt starts another', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }, { text: 'e' }] }]);
  // These cases are about the rebuilt session file (the fallback of a native resume): with nothing kept to resume, a new process rebuilds.
  writeFileSync(env.paths.transcriptDir, '');
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages, { reasoning: 'low' })).msg, user('two'));
    messages.push((await step(env, messages, { reasoning: 'high' })).msg, user('three'));
    messages.push((await step(env, messages, { reasoning: 'high', tools: tools.slice(0, 1) })).msg, user('four'));
    messages.push((await step(env, messages, { reasoning: 'high', tools: tools.slice(0, 1), model: 'claude-sonnet-5-5' })).msg, user('five'));
    await step(env, messages, { reasoning: 'high', tools: tools.slice(0, 1), model: 'claude-sonnet-5-5', systemPrompt: 'You are pi, now terser.' });
    const log = env.log();
    assert.equal(log.filter((l) => l.kind === 'spawn').length, 2, 'only the new leading system prompt needed a new process');
    const controls = log.filter((l) => l.kind === 'stdin' && l.msg.type === 'control_request').map((l) => l.msg.request);
    assert.deepEqual(controls.filter((r) => r.subtype === 'apply_flag_settings').map((r) => r.settings), [{ effortLevel: 'high' }]);
    assert.deepEqual(controls.filter((r) => r.subtype === 'set_model').map((r) => r.model), ['claude-sonnet-5-5']);
    assert.equal(controls.filter((r) => r.message?.method === 'notifications/tools/list_changed').length, 1);
    assert.deepEqual(log.filter((l) => l.kind === 'mcp-list').map((l) => l.tools.length), [2, 1, 1], 'the warm process re-read its tools');
    const second = log.filter((l) => l.kind === 'spawn')[1];
    assert.equal(second.args[second.args.indexOf('--model') + 1], 'claude-sonnet-5-5');
    assert.ok(second.resume.includes('"four"'), 'the new process resumed the conversation');
  } finally { await env.service.close(); }
});

test("reasoning levels map to Claude Code efforts through the model's thinking-level map; none is no thinking", async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }] }]);
  try {
    const efforts: unknown[] = [];
    for (const reasoning of ['minimal', 'xhigh', 'max', undefined] as const) {
      await step(env, [user(`go ${reasoning}`)], { reasoning, sessionId: String(reasoning), model: 'claude-haiku-5-5' });
      const spawned = env.log().filter((l) => l.kind === 'spawn').at(-1);
      efforts.push(spawned.args.includes('--effort') ? spawned.args[spawned.args.indexOf('--effort') + 1] : spawned.args.includes('--thinking=disabled') && 'disabled');
    }
    assert.deepEqual(efforts, ['low', 'xhigh', 'max', 'disabled']);
  } finally { await env.service.close(); }
});

test('usage, cache counters and thinking come through as pi reads them; a subscription costs nothing per token', async () => {
  const env = setup([{ steps: [{ thinking: { text: 'hmm', signature: 'sig-x' }, text: 'Done.',
    usage: { input_tokens: 12, cache_read_input_tokens: 4000, cache_creation_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 200 }, output_tokens: 40 } }] }]);
  try {
    const r = await step(env, [user('Go')], { reasoning: 'high' });
    assert.deepEqual(r.kinds, ['start', 'thinking_start', 'thinking_delta', 'thinking_end', 'text_start', 'text_delta', 'text_end', 'done']);
    assert.equal(r.msg.stopReason, 'stop');
    assert.equal(r.msg.rawStopReason, 'end_turn');
    assert.equal(r.msg.responseId, 'msg_fake_1');
    assert.equal(r.msg.provider, PROVIDER_ID);
    assert.equal(r.msg.model, 'claude-haiku-5-5');
    assert.deepEqual(r.msg.usage, { input: 12, output: 40, cacheRead: 4000, cacheWrite: 300, cacheWrite1h: 200, totalTokens: 4352,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false } });
    const spawned = env.log().find((l) => l.kind === 'spawn');
    assert.equal(spawned.args[spawned.args.indexOf('--effort') + 1], 'high');
    assert.equal(spawned.args[spawned.args.indexOf('--thinking-display') + 1], 'summarized', 'thinking text reaches pi');
    assert.ok(!spawned.args.includes('--thinking=disabled'));
  } finally { await env.service.close(); }
});

test('a warm process continues after thinking', async () => {
  const env = setup([{ steps: [{ thinking: { text: 'hmm', signature: 'sig-x' }, toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'ok' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const first = await step(env, messages, { reasoning: 'high' });
    assert.deepEqual(first.msg.content.map((c) => c.type), ['thinking', 'toolCall']);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'A'));
    assert.deepEqual((await step(env, messages, { reasoning: 'high' })).msg.content, [{ type: 'text', text: 'ok' }]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
  } finally { await env.service.close(); }
});

test('aborting mid-stream ends with an aborted result and stops the process; the next call starts a fresh one', async () => {
  const env = setup([{ steps: [{ text: 'x'.repeat(400), slowMs: 30 }, { text: 'Fresh.' }] }]);
  try {
    const controller = new AbortController();
    const context = normalizeContext({ systemPrompt: 'You are pi.', messages: [user('Long')], tools });
    const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, context, { signal: controller.signal });
    const events: AssistantMessageEvent[] = [];
    for await (const e of stream) { events.push(e); if (e.type === 'text_delta') controller.abort(); }
    const msg = await stream.result();
    assert.equal(msg.stopReason, 'aborted');
    assert.equal(msg.errorMessage, 'Request was aborted');
    assert.equal(events.at(-1)!.type, 'error');
    assert.equal(events.filter((e) => e.type === 'error' || e.type === 'done').length, 1, 'exactly one terminal event');
    assert.ok(events.length < 50, 'the stream stopped early');
    const r = await step(env, [user('Again')]);
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'Fresh.' }]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 2);
    assert.ok(env.log().some((l) => l.kind === 'stdin' && l.msg.request?.subtype === 'interrupt'), 'asked Claude Code to interrupt');
  } finally { await env.service.close(); }
});

test('a signal aborted before the call starts no process', async () => {
  const env = setup([{ steps: [{ text: 'never' }] }]);
  try {
    const controller = new AbortController();
    controller.abort();
    const r = await step(env, [user('Hi')], { signal: controller.signal });
    assert.equal(r.msg.stopReason, 'aborted');
    assert.deepEqual(r.kinds, ['error'], 'no start before setup succeeded');
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 0);
  } finally { await env.service.close(); }
});

test('a crash or an error result ends the stream with its reason, never a silent empty answer', async () => {
  const env = setup([{ steps: [{ crash: true }, { error: 'API Error: 529 overloaded' }] }]);
  try {
    const crash = await step(env, [user('Hi')]);
    assert.equal(crash.msg.stopReason, 'error');
    // No path in the message: a folder named like "503" or "timeout" would make pi retry the turn.
    assert.equal(crash.msg.errorMessage, "claude exited with 3; its error output is in claude-stderr.log in the extension's data folder (/claude-status shows the folder)");
    assert.match(readFileSync(join(env.paths.data, 'claude-stderr.log'), 'utf8'), /something broke/);
    assert.deepEqual(crash.kinds, ['start', 'error']);
    const overloaded = await step(env, [user('Hi again')]);
    assert.match(overloaded.msg.errorMessage!, /529 overloaded/);
  } finally { await env.service.close(); }
});

test('a binary that is missing or cannot be executed fails that request with an error, and pi survives', async () => {
  for (const breakIt of [(path: string) => rmSync(path), (path: string) => chmodSync(path, 0o644)]) {
    const dir = mkdtempSync(join(tmpdir(), 'ppc-provider-bin-'));
    roots.push(dir);
    const binary = join(dir, 'claude');
    copyFileSync(FAKE, binary);
    breakIt(binary);
    const env = setup([{ steps: [{ text: 'never' }] }], { binary });
    try {
      const r = await step(env, [user('Hi')]);
      assert.equal(r.msg.stopReason, 'error');
      assert.match(r.msg.errorMessage!, /claude (exited with|refused to start).*(ENOENT|EACCES)/);
    } finally { await env.service.close(); }
  }
});

test('a binary that cannot be had (not installed) fails that request before start with its reason', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ppc-provider-'));
  roots.push(root);
  const service = openClaudeService({ paths: dataPaths(root), binary: async () => { throw new Error('Claude Code is not installed; run /claude-login'); } });
  try {
    const stream = service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ messages: [user('Hi')] }), {});
    const kinds: string[] = [];
    for await (const e of stream) kinds.push(e.type);
    assert.deepEqual(kinds, ['error']);
    assert.equal((await stream.result()).errorMessage, 'Claude Code is not installed; run /claude-login');
  } finally { await service.close(); }
});

test('a resumed history lives in a private folder only while its process runs, and no socket or helper process exists', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'x' } }] }, { text: 'ok' }] }]);
  try {
    const noted = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'noted' }], timestamp: 1 } as unknown as Message;
    const first = await step(env, [user('earlier'), noted, user('go')]);
    assert.equal(first.msg.stopReason, 'toolUse');
    const mine = join(env.paths.runDir, String(process.pid));
    const dir = readdirSync(mine).find((n) => n.startsWith('session-'));
    assert.deepEqual(readdirSync(mine).filter((n) => n !== dir).map((n) => n.replace(/^[0-9a-f-]{36}/, '<id>')), ['<id>.record'], 'and the mark of the process\'s record');
    assert.equal(statSync(join(mine, readdirSync(mine).find((n) => n.endsWith('.record'))!)).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(mine, dir!)), ['session.jsonl'], 'only the session file: no socket, no MCP config file');
    assert.equal(statSync(join(mine, dir!)).mode & 0o777, 0o700);
    assert.equal(statSync(join(mine, dir!, 'session.jsonl')).mode & 0o777, 0o600);
    await env.service.close();
    assert.equal(existsSync(mine), false, 'removed with its process');
    assert.deepEqual(readdirSync(env.paths.workDir), [], 'the empty working folders this pi made go on close');
  } finally { await env.service.close(); }
});

test('session files a dead pi left behind are removed when the service first streams; a live pi\'s are kept', async () => {
  const env = setup([{ steps: [{ text: 'a' }] }]);
  try {
    const dead = join(env.paths.runDir, '999999999', 'session-x');
    const live = join(env.paths.runDir, String(process.ppid), 'session-y');
    for (const d of [dead, live]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'session.jsonl'), 'secret'); }
    assert.ok(existsSync(dead), 'opening the service touches nothing');
    await step(env, [user('one')]);
    assert.equal(existsSync(join(env.paths.runDir, '999999999')), false);
    assert.ok(existsSync(live));
  } finally { await env.service.close(); }
});

test('two conversations at once get their own processes and never cross', async () => {
  const env = setup([
    { match: 'pi A', steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'A done.' }] },
    { match: 'pi B', steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'b' } }] }, { text: 'B done.' }] },
  ]);
  try {
    const run = async (name: string) => {
      const messages: Message[] = [user(`note ${name}`)];
      const opts = { systemPrompt: `You are pi ${name}.`, sessionId: name };
      const first = await step(env, messages, opts);
      const call = toolCalls(first.events)[0]!;
      messages.push(first.msg, result(call.id, 'read_note', `content of ${name}`));
      return (await step(env, messages, opts)).msg.content;
    };
    const [a, b] = await Promise.all([run('A'), run('B')]);
    assert.deepEqual([a, b], [[{ type: 'text', text: 'A done.' }], [{ type: 'text', text: 'B done.' }]]);
    const results = env.log().filter((l) => l.kind === 'mcp-result').map((l) => [l.args.name, l.result.content[0].text]).sort();
    assert.deepEqual(results, [['a', 'content of A'], ['b', 'content of B']]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 2);
  } finally { await env.service.close(); }
});

test('a refused hot change retires that process, so it is neither stuck nor counted, and the next call works', async () => {
  const env = setup([{ refuseModels: ['claude-sonnet-5-5'], steps: [{ text: 'a' }, { text: 'b' }] }], { idleMs: 60_000 });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    const refused = await step(env, messages, { model: 'claude-sonnet-5-5' });
    assert.match(refused.msg.errorMessage!, /model not available/);
    assert.deepEqual(refused.kinds, ['error']);
    const firstPid = env.log().find((l) => l.kind === 'spawn').pid;
    await until(() => !isAlive(firstPid), 'the refused process to be stopped');
    assert.throws(() => process.kill(firstPid, 0), 'the refused process was stopped');
    assert.deepEqual((await step(env, messages)).msg.content, [{ type: 'text', text: 'b' }]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 2);
  } finally { await env.service.close(); }
});

test("stop reasons follow pi-ai's Anthropic provider: a refusal is an error, an unknown reason too", async () => {
  const env = setup([{ steps: [{ text: 'I cannot help.', stop: 'refusal' }, { text: 'x', stop: 'model_context_window_exceeded' }, { text: 'Long', stop: 'max_tokens' }, { text: 'p', stop: 'pause_turn' }] }]);
  try {
    assert.match((await step(env, [user('a')])).msg.errorMessage!, /The model refused to complete the request/);
    assert.match((await step(env, [user('b')])).msg.errorMessage!, /Unhandled stop reason: model_context_window_exceeded/);
    assert.equal((await step(env, [user('c')])).msg.stopReason, 'length');
    assert.equal((await step(env, [user('d')])).msg.stopReason, 'stop');
  } finally { await env.service.close(); }
});

test('a warm process that died while idle is not picked: the next turn starts fresh from the history', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }]);
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    process.kill(env.log().find((l) => l.kind === 'spawn').pid, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    const r = await step(env, messages);
    assert.equal(r.msg.stopReason, 'stop');
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'b' }]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 2);
  } finally { await env.service.close(); }
});

test('the pool keeps at most maxProcesses: the least recently used idle process is stopped first', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { maxProcesses: 1 });
  try {
    await step(env, [user('one')], { sessionId: 'x' });
    await step(env, [user('two')], { sessionId: 'y' });
    const [first, second] = env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid);
    await until(() => !isAlive(first), 'the older process to be stopped');
    assert.throws(() => process.kill(first, 0), 'the older process was stopped');
    assert.doesNotThrow(() => process.kill(second, 0), 'the newer one stays warm');
  } finally { await env.service.close(); }
});

test('by default the pool keeps at most 4 warm processes: a fifth conversation stops the least recently used one', async () => {
  const env = setup([{ steps: ['a', 'b', 'c', 'd', 'e'].map((text) => ({ text })) }]);
  try {
    for (const id of ['s1', 's2', 's3', 's4', 's5']) await step(env, [user(id)], { sessionId: id });
    const pids = env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid);
    assert.equal(pids.length, 5, 'one process per conversation');
    await until(() => !isAlive(pids[0]), 'the oldest process to be stopped');
    for (const pid of pids.slice(1)) assert.doesNotThrow(() => process.kill(pid, 0), 'the four newest stay warm');
  } finally { await env.service.close(); }
});

test('an idle process is stopped after idleMs; one awaiting a tool result is kept', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { toolCalls: [{ name: 'read_note', args: { name: 'n' } }] }] }], { idleMs: 100 });
  try {
    await step(env, [user('idle')], { systemPrompt: 'idle' });
    await step(env, [user('tool')], { systemPrompt: 'tool' });
    const [idle, awaiting] = env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid);
    await until(() => !isAlive(idle), 'the idle process to be stopped');
    assert.throws(() => process.kill(idle, 0), 'the idle process was stopped');
    assert.doesNotThrow(() => process.kill(awaiting, 0), 'the process awaiting a tool stays');
  } finally { await env.service.close(); }
});

/**
 * Runs a warm process through fake time and checks it at each step: `[minute, alive]`. A process that must be closed is
 * waited for until it exits (the real process exits on its own clock, which a slow machine stretches); one that must stay
 * is checked after 400 ms in which it had the chance to exit.
 */
async function expectAlive(pid: number, steps: [number, boolean][]) {
  let at = 0;
  for (const [m, alive] of steps) {
    mock.timers.tick((m - at) * 60_000);
    at = m;
    if (alive) {
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(isAlive(pid), `the warm process is still running at ${m} minutes`);
    } else {
      await until(() => !isAlive(pid), `the warm process to be closed at ${m} minutes`);
    }
  }
}

test('a warm process is kept 55 minutes by default, inside the 1-hour cache lifetime, and closed after it', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const env = setup([{ steps: [{ text: 'a' }] }]);
  try {
    await step(env, [user('hello')]);
    const pid = env.log().find((l) => l.kind === 'spawn').pid;
    await expectAlive(pid, [[10, true], [54, true], [56, false]]);
  } finally { mock.timers.reset(); await env.service.close(); }
});

test('an explicit idleMs still decides when a warm process is closed', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const env = setup([{ steps: [{ text: 'a' }] }], { idleMs: 5 * 60_000 });
  try {
    await step(env, [user('hello')]);
    const pid = env.log().find((l) => l.kind === 'spawn').pid;
    await expectAlive(pid, [[4, true], [6, false]]);
  } finally { mock.timers.reset(); await env.service.close(); }
});

// Claude Code reads a message that looks like one of its own commands (`/help`, `/context`...) itself: it answers with a
// synthetic assistant message (model `<synthetic>`) and a successful result, with no request to the API (2.1.346). pi must
// not be given that text as the model's answer, and the turn must end: there is no API response to wait for.
test('a turn Claude Code answers itself, with no request to the API, ends in an error and never hands pi the synthetic text', async () => {
  const synthetic = 'No response requested.';
  const env = setup([{ steps: [{ text: 'a' }, { local: synthetic }, { text: 'c' }] }]);
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('/context'));
    const local = await step(env, messages);
    assert.equal(local.msg.stopReason, 'error');
    assert.deepEqual(local.kinds, ['start', 'error']);
    assert.deepEqual(local.msg.content, [], 'no content reaches pi');
    assert.equal(local.msg.errorMessage, `claude answered "${synthetic}" itself, without calling the model, so there is no response to show (a message that starts with "/" can be read as a Claude Code command)`);
    assert.equal(isRetryableAssistantError(local.msg), false, 'pi must not send it again');
    // The process ended with Claude Code's own turn in its conversation: it is not kept, and the next turn starts a new one.
    messages.push(user('and now?'));
    const next = await step(env, messages);
    assert.equal(next.msg.stopReason, 'stop');
    assert.deepEqual(next.msg.content, [{ type: 'text', text: 'c' }]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 2, 'a new process after the local answer');
  } finally { await env.service.close(); }
});

test('a first turn that Claude Code answers itself ends in an error too', async () => {
  const env = setup([{ steps: [{ local: '/help isn\'t available in this environment.' }] }]);
  try {
    const r = await step(env, [user('/help')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.deepEqual(r.msg.content, []);
    assert.match(r.msg.errorMessage ?? '', /^claude answered "\/help isn't available in this environment\." itself, without calling the model/);
  } finally { await env.service.close(); }
});

test('a synthetic assistant message beside a real answer is not part of it; one that names itself as the API\'s message is an error', async () => {
  const env = setup([{ steps: [{ text: 'Real answer.', syntheticNote: 'No response requested.' }, { text: 'x', responseModel: '<synthetic>' }] }]);
  try {
    const messages: Message[] = [user('one')];
    const first = await step(env, messages);
    assert.equal(first.msg.stopReason, 'stop');
    assert.deepEqual(first.msg.content, [{ type: 'text', text: 'Real answer.' }]);
    messages.push(first.msg, user('two'));
    const second = await step(env, messages);
    assert.equal(second.msg.stopReason, 'error');
    assert.deepEqual(second.msg.content, []);
    assert.equal(second.msg.errorMessage, 'claude sent a message of its own (model <synthetic>), not a response from the API');
  } finally { await env.service.close(); }
});

test('a result that comes late for the answer before is not taken for a turn without a response', async () => {
  const env = setup([{ steps: [{ text: 'a', resultDelayMs: 400 }, { text: 'b' }] }]);
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    const second = await step(env, messages);
    assert.equal(second.msg.stopReason, 'stop', second.msg.errorMessage);
    assert.deepEqual(second.msg.content, [{ type: 'text', text: 'b' }]);
  } finally { await env.service.close(); }
});

test('several user messages pi adds at once (a subagent wake, a note) continue the warm process as one input, in order', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }]);
  try {
    const image = { type: 'image' as const, data: 'aGk=', mimeType: 'image/png' };
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('Background agent finished.'),
      { role: 'user', content: [{ type: 'text', text: 'Reply in English.' }, image], timestamp: 1 });
    const r = await step(env, messages);
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'b' }]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1, 'the warm process is reused');
    const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } };
    assert.deepEqual(env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content),
      [[{ type: 'text', text: 'one' }], [{ type: 'text', text: 'Background agent finished.' }, { type: 'text', text: 'Reply in English.' }, block]]);
  } finally { await env.service.close(); }
});

test('a shorter history for the same session (after compaction) starts a new process and closes the old one', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { idleMs: 60_000 });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, user('two'));
    messages.push((await step(env, messages)).msg);
    const r = await step(env, [user('Summary of the conversation so far.'), user('three')]);
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'c' }]);
    const [old, fresh] = env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid);
    await until(() => !isAlive(old), 'the process of the longer history to be closed');
    assert.throws(() => process.kill(old, 0), 'the process of the longer history was closed');
    assert.doesNotThrow(() => process.kill(fresh, 0), 'the new one stays warm');
  } finally { await env.service.close(); }
});

test('a new process of another session leaves this session\'s warm process alone', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { idleMs: 60_000 });
  try {
    await step(env, [user('one')], { sessionId: 'x' });
    await step(env, [user('two')], { sessionId: 'y' });
    await new Promise((r) => setTimeout(r, 300));
    for (const pid of env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid)) assert.doesNotThrow(() => process.kill(pid, 0));
  } finally { await env.service.close(); }
});

test("a one-shot call that resends this session's history leaves the warm process to continue, whatever its prompt", async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }] }], { idleMs: 60_000 });
  const spawns = () => env.log().filter((l) => l.kind === 'spawn').length;
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages, { sessionId: 'x' })).msg);
    await step(env, [...messages, user('Summarize the conversation.')], { sessionId: 'x', systemPrompt: 'You summarize.', tools: [] });
    await step(env, [...messages, user('Name this conversation.')], { sessionId: 'x', tools: [] });
    assert.equal(spawns(), 3);
    messages.push(user('two'));
    assert.deepEqual((await step(env, messages, { sessionId: 'x' })).msg.content, [{ type: 'text', text: 'd' }]);
    assert.equal(spawns(), 3, "the session's process continued");
  } finally { await env.service.close(); }
});

test("another session with the same opening never continues this session's process", async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { idleMs: 60_000 });
  try {
    const opening: Message[] = [user('one')];
    const first = await step(env, opening, { sessionId: 'x' });
    await step(env, [...opening, first.msg, user('two')], { sessionId: 'y' });
    const pids = env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid);
    assert.equal(pids.length, 2, 'the other session got a process of its own');
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotThrow(() => process.kill(pids[0], 0), "and this session's process was left alone");
  } finally { await env.service.close(); }
});

test('a process started with no tools (a reviewer, a compaction) is stopped after oneShotIdleMs; one with tools stays', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { idleMs: 60_000, oneShotIdleMs: 100 });
  try {
    await step(env, [user('review')], { systemPrompt: 'reviewer', tools: [], sessionId: 'r' });
    await step(env, [user('work')], { systemPrompt: 'main', sessionId: 'm' });
    const [oneShot, main] = env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid);
    await until(() => !isAlive(oneShot), 'the one-shot process to be stopped');
    assert.throws(() => process.kill(oneShot, 0), 'the one-shot process was stopped');
    assert.doesNotThrow(() => process.kill(main, 0), 'the conversation stays warm');
  } finally { await env.service.close(); }
});

test('a full pool evicts a process with no tools before an older conversation', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { maxProcesses: 2, idleMs: 60_000 });
  try {
    await step(env, [user('work')], { systemPrompt: 'main', sessionId: 'm' });
    await step(env, [user('review')], { systemPrompt: 'reviewer', tools: [], sessionId: 'r' });
    await step(env, [user('other')], { systemPrompt: 'other', sessionId: 'o' });
    const [main, oneShot, other] = env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid);
    await until(() => !isAlive(oneShot), 'the one-shot process to be stopped');
    assert.throws(() => process.kill(oneShot, 0), 'the one-shot process went first');
    assert.doesNotThrow(() => process.kill(main, 0), 'the least recently used conversation stays');
    assert.doesNotThrow(() => process.kill(other, 0));
  } finally { await env.service.close(); }
});

test('after close() the service refuses new work instead of starting processes nobody reaps', async () => {
  const env = setup([{ steps: [{ text: 'a' }] }]);
  await env.service.close();
  assert.match((await step(env, [user('one')])).msg.errorMessage!, /closed/);
  assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 0);
});

test('a model of another provider is refused', async () => {
  const env = setup([{ steps: [{ text: 'a' }] }]);
  try {
    const stream = env.service.streamSimple({ ...claudeModel('claude-haiku-5-5')!, provider: 'other' }, normalizeContext({ messages: [user('one')] }), {});
    assert.match((await stream.result()).errorMessage!, /other/);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 0);
  } finally { await env.service.close(); }
});

// A later system message (pi's section patches, an extension's added instructions) does not restart Claude Code: the
// warm process keeps the prompt it started with, and the change goes in with the next input as a <system-reminder>.
const sys = (content: string, sections?: Record<string, string | null>): Message =>
  ({ role: 'system', content, ...(sections ? { sections } : {}), timestamp: Date.now() });
const reminder = (text: string) => ({ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` });
const userInputs = (env: Env) => env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content);

for (const claudeCodeContext of [false, true]) {
  test(`added instructions reach the warm process as a <system-reminder> before the next input (context ${claudeCodeContext ? 'on' : 'off'})`, async () => {
    const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }], { settings: () => ({ claudeCodeContext, extraUsage: 'strict', webTools: true, contextWindow: '400k' }) });
    try {
      const messages: Message[] = [user('one')];
      messages.push((await step(env, messages)).msg, sys('Answer in Spanish.'), sys('Be brief.'), user('two'));
      messages.push((await step(env, messages)).msg, user('three'));
      await step(env, messages);
      const log = env.log();
      assert.equal(log.filter((l) => l.kind === 'spawn').length, 1, 'the same warm process all along');
      const init = log.filter((l) => l.kind === 'initialize');
      assert.deepEqual(init.map((l) => l.system), ['You are pi.'], 'the process keeps the prompt it started with');
      assert.deepEqual(userInputs(env), [
        [{ type: 'text', text: 'one' }],
        [reminder('Answer in Spanish.\n\nBe brief.'), { type: 'text', text: 'two' }],
        [{ type: 'text', text: 'three' }],
      ], 'only the new instructions, once; an unchanged prompt adds nothing');
    } finally { await env.service.close(); }
  });
}

test('a replaced and a removed prompt section are described as such, as pi renders them', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }]);
  try {
    const added = sys('', { style: '<style>terse</style>', rules: '<rules>no emojis</rules>' });
    const changed = sys('', { style: '<style>verbose</style>', rules: null });
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, added, user('two'));
    messages.push((await step(env, messages)).msg, changed, user('three'));
    await step(env, messages);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
    const changedText = 'Updated system prompt section "style":\n\n<style>verbose</style>\n\nRemoved system prompt section "rules".';
    assert.equal(renderSystemMessageUpdate(changed as never), changedText, 'the same text pi-ai renders');
    assert.deepEqual(userInputs(env).slice(1), [
      [reminder(renderSystemMessageUpdate(added as never)), { type: 'text', text: 'two' }],
      [reminder(changedText), { type: 'text', text: 'three' }],
    ]);
  } finally { await env.service.close(); }
});

test('a changed leading system prompt starts a new process with the whole current prompt, and no reminder', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }], { idleMs: 60_000 });
  try {
    const messages: Message[] = [user('one')];
    messages.push((await step(env, messages)).msg, sys('Be brief.'), user('two'));
    await step(env, messages, { systemPrompt: 'You are pi, now terser.' });
    const log = env.log();
    const spawns = log.filter((l) => l.kind === 'spawn');
    assert.equal(spawns.length, 2);
    assert.deepEqual(log.filter((l) => l.kind === 'initialize').map((l) => l.system), ['You are pi.', 'You are pi, now terser.\n\nBe brief.']);
    assert.deepEqual(userInputs(env).at(-1), [{ type: 'text', text: 'two' }]);
    await until(() => !isAlive(spawns[0].pid), 'the old process, which can never be continued, to be closed');
    assert.throws(() => process.kill(spawns[0].pid, 0), 'the old process, which can never be continued, was closed');
  } finally { await env.service.close(); }
});

test('reminders past maxReminderChars for one process start a new one with the whole current prompt', async () => {
  // The reminders are larger than maxReminderChars, so the allowance is the conversation (one long message, then short ones):
  // the first block is 536 characters and the second 1,072, within it; the third would be 1,608, past it.
  const [spanish, brief, metric] = ['Answer in Spanish. ', 'Be brief. ', 'Use metric units. '].map((t) => t.repeat(Math.ceil(500 / t.length)).slice(0, 500));
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }] }], { maxReminderChars: 60 });
  try {
    const messages: Message[] = [user('o'.repeat(1_000))];
    messages.push((await step(env, messages)).msg, sys(spanish), user('two'));
    messages.push((await step(env, messages)).msg, sys(brief), user('three'));
    messages.push((await step(env, messages)).msg, sys(metric), user('four'));
    await step(env, messages);
    const log = env.log();
    assert.equal(log.filter((l) => l.kind === 'spawn').length, 2, 'one new process, then warm again from the new baseline');
    assert.deepEqual(log.filter((l) => l.kind === 'initialize').map((l) => l.system),
      ['You are pi.', `You are pi.\n\n${spanish}\n\n${brief}\n\n${metric}`]);
    assert.deepEqual(userInputs(env).slice(1), [
      [reminder(spanish), { type: 'text', text: 'two' }],
      [reminder(brief), { type: 'text', text: 'three' }],
      [{ type: 'text', text: 'four' }],
    ]);
  } finally { await env.service.close(); }
});

test('a system message added while a tool runs waits for the next user input of the same process', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'n' } }] }, { text: 'Read.' }, { text: 'Bye.' }] }]);
  try {
    const messages: Message[] = [user('Read my note')];
    const first = await step(env, messages);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'text'), sys('Be brief.'));
    messages.push((await step(env, messages)).msg, user('Thanks'));
    await step(env, messages);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
    assert.deepEqual(userInputs(env), [[{ type: 'text', text: 'Read my note' }], [reminder('Be brief.'), { type: 'text', text: 'Thanks' }]]);
  } finally { await env.service.close(); }
});

// The Claude Code context switch: off (default) replaces its system prompt, on keeps it and appends pi's.
test("the Claude Code context switch, read from the extension's settings: off replaces, on appends, and a change starts a new process", async () => {
  const env = setup([{ steps: [{ text: 'One.' }, { text: 'Two.' }, { text: 'Three.' }] }]);
  try {
    const messages: Message[] = [user('Hi')];
    const first = await step(env, messages);
    writeClaudeSettings(env.paths.data, { claudeCodeContext: true, extraUsage: 'strict' });
    messages.push(first.msg, user('Again'));
    const second = await step(env, messages);
    writeClaudeSettings(env.paths.data, { claudeCodeContext: false, extraUsage: 'strict' });
    messages.push(second.msg, user('Once more'));
    await step(env, messages);
    const inits = env.log().filter((l) => l.kind === 'initialize');
    assert.deepEqual(inits.map((l) => [l.systemPrompt, l.appendSystemPrompt]), [
      [['You are pi.'], undefined],
      [undefined, 'You are pi.'],
      [['You are pi.'], undefined],
    ]);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 3, 'each change of the switch starts a new process');
  } finally { await env.service.close(); }
});

test('the settings can come from the caller instead of the settings file', async () => {
  const env = setup([{ steps: [{ text: 'One.' }] }], { settings: () => ({ claudeCodeContext: true, extraUsage: 'strict', webTools: true, contextWindow: '400k' }) });
  try {
    await step(env, [user('Hi')]);
    assert.equal(env.log().find((l) => l.kind === 'initialize').appendSystemPrompt, 'You are pi.');
  } finally { await env.service.close(); }
});

// The plan limit ends the turn with the window and when it resets, not Claude's raw text.
test('a reached plan limit names its window and when it resets', async () => {
  const resetsAt = Math.floor(new Date(2026, 9, 30, 18, 5).getTime() / 1000);
  const env = setup([{ steps: [{ limit: { rateLimitType: 'five_hour', resetsAt } }, { limit: { rateLimitType: 'seven_day' } }, { limit: {} }] }]);
  try {
    assert.equal((await step(env, [user('Hi')])).msg.errorMessage, 'Claude subscription usage limit reached (5-hour window); it resets at 2026-10-30 18:05.');
    assert.equal((await step(env, [user('Hi again')])).msg.errorMessage, 'Claude subscription usage limit reached (weekly window).');
    const last = (await step(env, [user('And again')])).msg.errorMessage!;
    assert.equal(last, 'Claude subscription usage limit reached.');
    // Gentle Shell's subagent error classifier (lib/agents-protocol.ts), which moves to its fallback model on a match.
    assert.match(last, /quota|billing|out of budget|usage.?limit|credit balance/i, 'Gentle Shell reads a plan limit as quota');
  } finally { await env.service.close(); }
});

// The usage-credit guard: a turn billed to Extra Usage (usage credits) instead of the plan, by the `extraUsage` mode.
const extraSettings = (env: Env, extraUsage: ClaudeSettings['extraUsage']) => writeClaudeSettings(env.paths.data, { claudeCodeContext: false, extraUsage });

test('strict: a turn Claude Code reports as billed to Extra Usage (overageInUse or isUsingOverage) stops with a clear error and its process goes', async () => {
  const warned: string[] = [];
  const env = setup([{ steps: [{ overageInUse: true, text: 'billed' }, { overage: true, text: 'billed too' }, { text: 'plan' }] }], { extraUsage: { warn: (t) => warned.push(t), ask: async () => true } });
  try {
    extraSettings(env, 'strict');
    const first = await step(env, [user('Hi')]);
    assert.equal(first.msg.stopReason, 'error');
    assert.match(first.msg.errorMessage!, /^Claude Code billing: this request was billed to Extra Usage \(usage credits\), not your Claude plan\. The turn was stopped so no more requests are billed \(extra usage: strict\)\./);
    assert.match(first.msg.errorMessage!, /change the mode to ask or allow with \/claude-settings/);
    assert.deepEqual(first.msg.content, [], 'nothing of the billed answer is passed on');
    const second = await step(env, [user('Hi again')], { sessionId: 's2' });
    assert.match(second.msg.errorMessage!, /billed to Extra Usage/);
    for (const pid of env.log().filter((l) => l.kind === 'spawn').map((l) => l.pid)) await until(() => !isAlive(pid), 'the billed process to be stopped');
    assert.deepEqual((await step(env, [user('third')])).msg.content, [{ type: 'text', text: 'plan' }]);
    assert.deepEqual(warned, [], 'strict never asks or lets it through');
  } finally { await env.service.close(); }
});

test('strict: a billed answer that calls a tool is stopped before pi runs the tool', async () => {
  const env = setup([{ steps: [{ overageInUse: true, toolCalls: [{ name: 'read_note', args: { name: 'groceries' } }] }, { text: 'never' }] }]);
  try {
    extraSettings(env, 'strict');
    const r = await step(env, [user('Fruit on my note?')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage!, /billed to Extra Usage.*extra usage: strict/);
    assert.deepEqual(r.msg.content, [], 'the billed tool call is not handed to pi');
    assert.equal(r.done.type, 'error');
    assert.deepEqual(env.log().filter((l) => l.kind === 'mcp-result'), [], 'no tool result reached Claude Code, so no second request went out');
  } finally { await env.service.close(); }
});

test('strict: a billing report that comes after the wait still stops the tool results before Claude Code sends them on', async () => {
  const env = setup([{ steps: [{ overageInUse: true, billingDelayMs: 1000, toolCalls: [{ name: 'read_note', args: { name: 'groceries' } }] }, { text: 'never' }] }]);
  try {
    extraSettings(env, 'strict');
    const messages: Message[] = [user('Fruit on my note?')];
    const call = await step(env, messages);
    assert.equal(call.msg.stopReason, 'toolUse', 'the report had not come: the call goes to pi');
    await lateReport(env); // pi runs the tool, or the owner writes; the late report arrives meanwhile
    const id = call.msg.content.find((c) => c.type === 'toolCall')!.id;
    messages.push(call.msg as Message, result(id, 'read_note', 'a mango'));
    const r = await step(env, messages);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage!, /billed to Extra Usage.*extra usage: strict/);
    assert.deepEqual(env.log().filter((l) => l.kind === 'mcp-result'), [], 'the result never reached Claude Code, so no further billed request went out');
  } finally { await env.service.close(); }
});

test('strict: a late billing report also stops tool results that go to a new process (a changed setting)', async () => {
  const env = setup([{ steps: [{ overageInUse: true, billingDelayMs: 1000, toolCalls: [{ name: 'read_note', args: { name: 'groceries' } }] }, { text: 'never' }] }]);
  try {
    extraSettings(env, 'strict');
    const messages: Message[] = [user('Fruit on my note?')];
    const call = await step(env, messages);
    await lateReport(env); // pi runs the tool, or the owner writes; the late report arrives meanwhile
    const id = call.msg.content.find((c) => c.type === 'toolCall')!.id;
    messages.push(call.msg as Message, result(id, 'read_note', 'a mango'));
    // Thinking turned on: the warm process cannot take the results, and a new one would resume with them.
    const r = await step(env, messages, { reasoning: 'high' });
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage!, /billed to Extra Usage.*extra usage: strict/);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1, 'no new process made a request');
  } finally { await env.service.close(); }
});

test('strict: a late billing report after a text answer stops the next message before it goes out', async () => {
  const env = setup([{ steps: [{ overageInUse: true, billingDelayMs: 1000, text: 'Billed.' }, { text: 'never' }] }]);
  try {
    extraSettings(env, 'strict');
    const messages: Message[] = [user('Hi')];
    const first = await step(env, messages);
    assert.equal(first.msg.stopReason, 'stop', 'the report had not come: the answer went to pi');
    await lateReport(env); // pi runs the tool, or the owner writes; the late report arrives meanwhile
    messages.push(first.msg as Message, user('And then?'));
    const r = await step(env, messages);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage!, /billed to Extra Usage.*extra usage: strict/);
    assert.deepEqual(env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content),
      [[{ type: 'text', text: 'Hi' }]], 'the next message never reached Claude Code');
  } finally { await env.service.close(); }
});

test('ask: a late billing report is asked about before the tool results go on; a no keeps them from Claude Code', async () => {
  const asked: string[] = [];
  const env = setup([{ steps: [{ overageInUse: true, billingDelayMs: 1000, toolCalls: [{ name: 'read_note', args: { name: 'groceries' } }] }, { overageInUse: true, text: 'never' }] }],
    { extraUsage: { ask: async (s) => { asked.push(s); return false; }, allowed: new Set(), declined: new Set() } });
  try {
    extraSettings(env, 'ask');
    const messages: Message[] = [user('Fruit on my note?')];
    const call = await step(env, messages);
    await lateReport(env); // pi runs the tool, or the owner writes; the late report arrives meanwhile
    const id = call.msg.content.find((c) => c.type === 'toolCall')!.id;
    messages.push(call.msg as Message, result(id, 'read_note', 'a mango'));
    const r = await step(env, messages);
    assert.equal(r.msg.stopReason, 'error');
    assert.deepEqual(asked, ['s1'], 'asked once');
    assert.deepEqual(env.log().filter((l) => l.kind === 'mcp-result'), [], 'declined: the result never reached Claude Code');
  } finally { await env.service.close(); }
});

test('allow: a process still billed to Extra Usage warns on every turn, though Claude Code reports the state once', async () => {
  const warned: string[] = [];
  const env = setup([{ steps: [{ overageInUse: true, text: 'one' }, { overageInUse: true, text: 'two' }, { overageInUse: true, text: 'three' }] }], { extraUsage: { warn: (t) => warned.push(t) } });
  try {
    extraSettings(env, 'allow');
    const messages: Message[] = [user('Hi')];
    for (const expected of ['one', 'two', 'three']) {
      const r = await step(env, messages);
      assert.deepEqual(r.msg.content, [{ type: 'text', text: expected }]);
      messages.push(r.msg, user('next'));
    }
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1, 'one warm process');
    assert.deepEqual(warned, [EXTRA_USAGE_WARNING, EXTRA_USAGE_WARNING, EXTRA_USAGE_WARNING]);
  } finally { await env.service.close(); }
});

test('allow: a process that reports its turns are back on the plan stops warning', async () => {
  const warned: string[] = [];
  const env = setup([{ steps: [{ overageInUse: true, text: 'a' }, { text: 'b' }, { text: 'c' }, { overageInUse: true, text: 'd' }] }], { extraUsage: { warn: (t) => warned.push(t) } });
  try {
    extraSettings(env, 'allow');
    const messages: Message[] = [user('Hi')];
    for (const expected of ['a', 'b', 'c', 'd']) {
      const r = await step(env, messages);
      assert.deepEqual(r.msg.content, [{ type: 'text', text: expected }]);
      messages.push(r.msg, user('next'));
    }
    assert.deepEqual(warned, [EXTRA_USAGE_WARNING, EXTRA_USAGE_WARNING], 'a warning for a and d only');
  } finally { await env.service.close(); }
});

test('ask: a yes on a billed tool call holds for the tool result and later turns of the session, each warned', async () => {
  const asked: string[] = [];
  const warned: string[] = [];
  const env = setup([{ steps: [{ overageInUse: true, toolCalls: [{ name: 'read_note', args: {} }] }, { overageInUse: true, text: 'two' }, { overageInUse: true, text: 'three' }] }],
    { extraUsage: { allowed: new Set<string>(), warn: (t) => warned.push(t), ask: async (s) => { asked.push(s); return true; } } });
  try {
    extraSettings(env, 'ask');
    const messages: Message[] = [user('Hi')];
    const first = await step(env, messages);
    assert.equal(first.msg.stopReason, 'toolUse', first.msg.errorMessage);
    messages.push(first.msg, result('toolu_fake_1_0', 'read_note', 'x'));
    const second = await step(env, messages);
    assert.equal(second.msg.stopReason, 'stop', second.msg.errorMessage);
    messages.push(second.msg, user('next'));
    const third = await step(env, messages);
    assert.equal(third.msg.stopReason, 'stop', third.msg.errorMessage);
    assert.deepEqual(asked, ['s1']);
    assert.equal(warned.length, 3);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
  } finally { await env.service.close(); }
});

test('ask (the default when nothing is set): the owner is asked; a yes holds for that session only, and every billed turn warns', async () => {
  const asked: string[] = [];
  const warned: string[] = [];
  const allowed = new Set<string>();
  const answers = [true, false];
  const env = setup([{ steps: [{ overageInUse: true, text: 'one' }, { overageInUse: true, text: 'two' }, { overageInUse: true, text: 'other' }] }],
    { extraUsage: { allowed, warn: (t) => warned.push(t), ask: async (session, q) => { asked.push(`${session}: ${q}`); return answers.shift() ?? false; } } });
  try {
    // No settings file: the default mode asks.
    const messages: Message[] = [user('Hi')];
    const first = await step(env, messages, { sessionId: 'A' });
    assert.deepEqual(first.msg.content, [{ type: 'text', text: 'one' }]);
    messages.push(first.msg, user('more'));
    const second = await step(env, messages, { sessionId: 'A' });
    assert.deepEqual(second.msg.content, [{ type: 'text', text: 'two' }], 'accepted for session A: not asked again');
    assert.deepEqual([...allowed], ['A']);
    const other = await step(env, [user('elsewhere')], { sessionId: 'B' });
    assert.equal(other.msg.stopReason, 'error', 'another session is asked again, and a no stops it');
    assert.match(other.msg.errorMessage!, /Extra Usage was not accepted for this session \(extra usage: ask\)\. To accept it for this session only, choose allow-session under Extra usage in \/claude-settings/);
    assert.deepEqual(asked, [`A: ${ASK_QUESTION}`, `B: ${ASK_QUESTION}`]);
    assert.deepEqual(warned, [EXTRA_USAGE_WARNING, EXTRA_USAGE_WARNING]);
  } finally { await env.service.close(); }
});

test('ask with no one to ask stops the turn like strict', async () => {
  const env = setup([{ steps: [{ overageInUse: true, text: 'billed' }] }]);
  try {
    extraSettings(env, 'ask');
    const r = await step(env, [user('Hi')]);
    assert.match(r.msg.errorMessage!, /not accepted for this session/);
  } finally { await env.service.close(); }
});

test('a declined session is not sent again on another model (a fallback), until allow-session accepts it', async () => {
  // Gentle Shell retries a quota error on the next model of its chain; a request would be billed before the guard saw it.
  const declined = new Set<string>();
  const allowed = new Set<string>();
  const env = setup([{ steps: [{ overageInUse: true, text: 'billed' }, { overageInUse: true, text: 'billed for s2' }, { text: 'after allow' }] }], { extraUsage: { ask: async () => false, declined, allowed } });
  try {
    extraSettings(env, 'ask');
    const first = await step(env, [user('Hi')]);
    assert.match(first.msg.errorMessage!, /not accepted for this session/);
    assert.deepEqual([...declined], ['s1']);
    const spawned = env.log().length;
    const fallback = await step(env, [user('Hi')], { model: 'claude-sonnet-5-5' });
    assert.match(fallback.msg.errorMessage!, /not accepted for this session/);
    assert.equal(env.log().length, spawned, 'nothing reached Claude Code for the declined session');
    // Another session is asked on its own.
    const other = await step(env, [user('Hi')], { sessionId: 's2' });
    assert.match(other.msg.errorMessage!, /not accepted for this session/);
    // allow-session clears the decline.
    allowed.add('s1'); declined.delete('s1');
    const after = await step(env, [user('Hi')], { model: 'claude-sonnet-5-5' });
    assert.equal(after.msg.stopReason, 'stop');
  } finally { await env.service.close(); }
});

const BLOCKED = /Claude Code billing: .*Nothing was sent: this session stays stopped after its first request billed to Extra Usage \(extra usage: strict\)/;

test('strict: after the first billed turn the session\'s next turns stop before Claude Code starts; another session is not affected', async () => {
  const blocked = new Map<string, number | undefined>();
  const env = setup([{ steps: [{ overageInUse: true, text: 'billed' }, { text: 'plan' }] }], { extraUsage: { blocked } });
  try {
    extraSettings(env, 'strict');
    const first = await step(env, [user('Hi')]);
    assert.match(first.msg.errorMessage!, /extra usage: strict/);
    assert.doesNotMatch(first.msg.errorMessage!, /Nothing was sent/);
    assert.deepEqual([...blocked], [['s1', undefined]], 'no reset time was reported: held until released');
    const spawned = env.log().length;
    for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5']) {
      const again = await step(env, [user('Hi again')], { model });
      assert.equal(again.msg.stopReason, 'error');
      assert.match(again.msg.errorMessage!, BLOCKED);
      assert.deepEqual(again.msg.content, []);
    }
    assert.equal(env.log().length, spawned, 'nothing reached Claude Code for the blocked session');
    assert.deepEqual((await step(env, [user('Hi')], { sessionId: 's2' })).msg.content, [{ type: 'text', text: 'plan' }], 'another session goes on');
    // Releasing the block (allow-session, a mode change) removes the entry; the mode decides after that.
    blocked.delete('s1');
    assert.equal((await step(env, [user('Hi')])).msg.stopReason, 'stop');
  } finally { await env.service.close(); }
});

test('strict: a block only holds in strict mode, so a changed mode is not held back by an old one', async () => {
  const env = setup([{ steps: [{ text: 'plan' }] }], { extraUsage: { blocked: new Map([['s1', undefined]]) } });
  try {
    extraSettings(env, 'ask');
    assert.equal((await step(env, [user('Hi')])).msg.stopReason, 'stop');
  } finally { await env.service.close(); }
});

test('strict: the block ends at the plan window reset Claude Code reported; a reset already past or none holds', async () => {
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const blocked = new Map<string, number | undefined>();
  const inAnHour = Math.floor(clock / 1000) + 3600;
  const env = setup([{ steps: [{ overageInUse: true, resetsAt: inAnHour, text: 'billed' }, { text: 'plan' }, { overageInUse: true, resetsAt: Math.floor(clock / 1000) - 60, text: 'billed 2' }] }], { extraUsage: { blocked, now: () => clock } });
  try {
    extraSettings(env, 'strict');
    await step(env, [user('Hi')]);
    assert.deepEqual([...blocked], [['s1', inAnHour * 1000]]);
    const spawned = env.log().length;
    const held = await step(env, [user('Hi')]);
    assert.match(held.msg.errorMessage!, BLOCKED);
    assert.match(held.msg.errorMessage!, /released when the plan window resets at \d{4}-\d\d-\d\d \d\d:\d\d/);
    assert.equal(env.log().length, spawned);
    clock += 3600_000 - 1;
    assert.match((await step(env, [user('Hi')])).msg.errorMessage!, BLOCKED, 'one millisecond before the reset');
    clock += 1;
    assert.equal((await step(env, [user('Hi')])).msg.stopReason, 'stop', 'at the reset the session is released');
    assert.equal(blocked.size, 0);
    // A reset time that already passed releases nothing the block could wait for: it holds until released.
    await step(env, [user('Hi')]);
    assert.deepEqual([...blocked], [['s1', undefined]]);
  } finally { await env.service.close(); }
});

test('ask: a declined session is only declined, never blocked; strict first billed turn keeps its own message', async () => {
  const blocked = new Map<string, number | undefined>();
  const declined = new Set<string>();
  const env = setup([{ steps: [{ overageInUse: true, text: 'billed' }] }], { extraUsage: { ask: async () => false, declined, allowed: new Set(), blocked } });
  try {
    extraSettings(env, 'ask');
    const first = await step(env, [user('Hi')]);
    assert.match(first.msg.errorMessage!, /not accepted for this session/);
    assert.deepEqual([[...declined], [...blocked]], [['s1'], []]);
    assert.match((await step(env, [user('Hi')])).msg.errorMessage!, /not accepted for this session/);
  } finally { await env.service.close(); }
});

test('allow: the turn goes on, with a warning every time it is billed to Extra Usage', async () => {
  const warned: string[] = [];
  const env = setup([{ steps: [{ overageInUse: true, text: 'billed' }, { text: 'plan' }, { overage: true, text: 'billed again' }] }], { extraUsage: { warn: (t) => warned.push(t) } });
  try {
    extraSettings(env, 'allow');
    const messages: Message[] = [user('Hi')];
    for (const expected of ['billed', 'plan', 'billed again']) {
      const r = await step(env, messages);
      assert.deepEqual(r.msg.content, [{ type: 'text', text: expected }]);
      messages.push(r.msg, user('next'));
    }
    assert.deepEqual(warned, [EXTRA_USAGE_WARNING, EXTRA_USAGE_WARNING], 'one warning per billed turn, none for a plan turn');
  } finally { await env.service.close(); }
});

test('"out of extra usage" without a plan-limit rejection says the request was classified as Extra Usage and points at the prompt and the Claude Code context setting', async () => {
  const env = setup([{ steps: [{ error: "API Error: 400 You're out of extra usage. Add more at claude.ai/settings/usage" }, { limit: { rateLimitType: 'five_hour' } }] }]);
  try {
    const r = await step(env, [user('Hi')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage!, /^Claude Code billing: Anthropic classified this request as Extra Usage \(not plan usage\)/);
    assert.match(r.msg.errorMessage!, /system prompt/);
    assert.match(r.msg.errorMessage!, /Claude Code context on in \/claude-settings/);
    assert.match(r.msg.errorMessage!, /You're out of extra usage/);
    assert.match((await step(env, [user('Hi again')])).msg.errorMessage!, /^Claude subscription usage limit reached \(5-hour window\)/, 'a plan rejection keeps the limit message');
  } finally { await env.service.close(); }
});

test('pi\'s request hooks: onPayload sees what goes to Claude Code, onProviderStreamEvent sees each event before it is normalized', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }] }]);
  try {
    const payloads: any[] = [];
    const raw: string[] = [];
    await step(env, [user('Hi')], {
      onPayload: (payload) => { payloads.push(payload); return undefined; },
      onProviderStreamEvent: async (data: any) => { raw.push(data.type === 'stream_event' ? data.event.type : data.type); },
    });
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].model, 'claude-haiku-5-5');
    assert.equal(payloads[0].systemPrompt, 'You are pi.');
    assert.deepEqual(payloads[0].input, [{ type: 'text', text: 'Hi' }]);
    // As Claude Code sends them: each block's own `assistant` event after it, the billing state after the message, then the result.
    assert.deepEqual(raw.filter((t) => t !== 'system'), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'assistant', 'message_delta', 'message_stop', 'rate_limit_event', 'result']);
  } finally { await env.service.close(); }
});

test('a crash whose error output reads like a transient error is not retried by pi: the output goes to a private file, not the message', async () => {
  const noisy = 'Error: 500 Internal server error (rate limit, ECONNRESET, "type":"api_error")\n';
  const env = setup([{ steps: [{ crash: noisy }] }]);
  try {
    const r = await step(env, [user('Hi')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.equal(isRetryableAssistantError(r.msg), false, 'pi would start the turn again, a second request on the plan');
    assert.equal(r.msg.errorMessage, "claude exited with 3; its error output is in claude-stderr.log in the extension's data folder (/claude-status shows the folder)");
    const file = join(env.paths.data, 'claude-stderr.log');
    assert.equal(readFileSync(file, 'utf8'), noisy);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { await env.service.close(); }
});

// The API-equivalent cost. Prices are pi-ai's catalog for the `anthropic` provider's model with the same id, per million tokens.
const listed = (id: string) => getBuiltinModels('anthropic').find((m) => m.id === id)!.cost;
const NO_PRICE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false };
const USAGE_STEP = { input_tokens: 12, cache_read_input_tokens: 4000, cache_creation_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 200 }, output_tokens: 40 };
/** The turn above at the list price `r`: the 1-hour part of the cache write costs twice the input price, as Anthropic bills it. */
const priced = (r: { input: number; output: number; cacheRead: number; cacheWrite: number }) => {
  const cost = { input: 12 * r.input / 1e6, output: 40 * r.output / 1e6, cacheRead: 4000 * r.cacheRead / 1e6, cacheWrite: (100 * r.cacheWrite + 200 * r.input * 2) / 1e6 };
  return { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite, totalFromProvider: false };
};
const close = (actual: Record<string, unknown>, expected: Record<string, unknown>) => {
  for (const k of Object.keys(expected)) {
    if (typeof expected[k] === 'number') assert.ok(Math.abs((actual[k] as number) - (expected[k] as number)) < 1e-12, `${k}: ${actual[k]} vs ${expected[k]}`);
    else assert.equal(actual[k], expected[k], k);
  }
};

test('API-equivalent cost on: a turn\'s usage.cost is its tokens at the list price of the same model, with 1-hour cache writes at twice the input price; the declared model stays at cost 0', async () => {
  const env = setup([{ steps: [{ text: 'a', usage: USAGE_STEP }] }]);
  try {
    writeClaudeSettings(env.paths.data, { claudeCodeContext: false, extraUsage: 'ask', apiCost: true });
    const r = await step(env, [user('Go')], { model: 'claude-sonnet-5-5' });
    assert.equal(r.msg.stopReason, 'stop');
    assert.deepEqual([r.msg.usage.input, r.msg.usage.output, r.msg.usage.cacheRead, r.msg.usage.cacheWrite, r.msg.usage.totalTokens], [12, 40, 4000, 300, 4352], 'the tokens are as before');
    close(r.msg.usage.cost, priced(listed('claude-sonnet-5-5')));
    assert.ok(r.msg.usage.cost.total > 0);
    for (const m of ['claude-sonnet-5-5', 'claude-haiku-5-5']) assert.deepEqual(claudeModel(m)!.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 'pi still sees a model at no cost');
  } finally { await env.service.close(); }
});

test('API-equivalent cost on: a turn over the catalog\'s long-context threshold is priced with its tier, and every turn reports its own cost', async () => {
  const model = listed('claude-haiku-5-5');
  const tier = model.tiers![0]!;
  const env = setup([{ steps: [{ text: 'a', usage: { input_tokens: 10, cache_read_input_tokens: tier.inputTokensAbove + 1000, output_tokens: 1_000_000 } }] }]);
  try {
    writeClaudeSettings(env.paths.data, { claudeCodeContext: false, extraUsage: 'ask', apiCost: true });
    const r = await step(env, [user('Go')], { model: 'claude-haiku-5-5' });
    close(r.msg.usage.cost, { output: tier.output, input: 10 * tier.input / 1e6, cacheRead: (tier.inputTokensAbove + 1000) * tier.cacheRead / 1e6 });
  } finally { await env.service.close(); }
});

test('API-equivalent cost off (the default): cost stays 0 whether the setting is absent, false, or the settings file does not exist', async () => {
  for (const apiCost of [undefined, false] as const) {
    const env = setup([{ steps: [{ text: 'a', usage: USAGE_STEP }] }], { settings: () => ({ claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k', ...(apiCost === undefined ? {} : { apiCost }) }) });
    try {
      assert.deepEqual((await step(env, [user('Go')], { model: 'claude-sonnet-5-5' })).msg.usage.cost, NO_PRICE, `apiCost ${apiCost}`);
    } finally { await env.service.close(); }
  }
  const file = setup([{ steps: [{ text: 'a', usage: USAGE_STEP }] }]);
  try {
    assert.equal(existsSync(join(file.paths.data, 'settings.json')), false);
    assert.deepEqual((await step(file, [user('Go')], { model: 'claude-sonnet-5-5' })).msg.usage.cost, NO_PRICE);
  } finally { await file.service.close(); }
});

test('API-equivalent cost is read again for every turn: turned on it prices the next turn, turned off it stops', async () => {
  const env = setup([{ steps: [{ text: 'a', usage: USAGE_STEP }, { text: 'b', usage: USAGE_STEP }, { text: 'c', usage: USAGE_STEP }] }]);
  try {
    const messages: Message[] = [user('one')];
    const save = (apiCost: boolean) => writeClaudeSettings(env.paths.data, { claudeCodeContext: false, extraUsage: 'ask', apiCost });
    const costs = [];
    for (const [i, on] of [false, true, false].entries()) {
      save(on);
      const r = await step(env, messages, { model: 'claude-sonnet-5-5' });
      costs.push(r.msg.usage.cost);
      messages.push(r.msg, user(`next ${i}`));
    }
    assert.deepEqual(costs[0], NO_PRICE);
    close(costs[1]!, priced(listed('claude-sonnet-5-5')));
    assert.deepEqual(costs[2], NO_PRICE);
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1, 'the setting does not restart the warm process');
  } finally { await env.service.close(); }
});

test('API-equivalent cost on, a model with no match in the catalog: its cost stays 0', async () => {
  const env = setup([{ steps: [{ text: 'a', usage: USAGE_STEP }] }]);
  try {
    writeClaudeSettings(env.paths.data, { claudeCodeContext: false, extraUsage: 'ask', apiCost: true });
    const unlisted = { ...claudeModel('claude-sonnet-5-5')!, id: 'claude-not-in-the-catalog-9' };
    const stream = env.service.streamSimple(unlisted, normalizeContext({ systemPrompt: 'You are pi.', messages: [user('Go')], tools }), { sessionId: 's1' });
    for await (const _ of stream) { /* drain */ }
    const msg = await stream.result();
    assert.equal(msg.stopReason, 'stop');
    assert.equal(msg.usage.totalTokens, 4352);
    assert.deepEqual(msg.usage.cost, NO_PRICE);
  } finally { await env.service.close(); }
});

// A listener of the rate-limit reports (the usage tracker) never breaks the turn or the Extra Usage guard that follows it.
test('a throwing rate-limit listener does not skip the Extra Usage guard or fail the turn', async () => {
  const seen: RateLimitInfo[] = [];
  const asked: string[] = [];
  const env = setup([{ steps: [{ overageInUse: true, text: 'billed' }, { text: 'plan' }] }], {
    onRateLimit: (info) => { seen.push(info); throw new Error('a tracker that breaks'); },
    extraUsage: { ask: async () => { asked.push('asked'); return false; }, warn: () => {} },
  });
  try {
    extraSettings(env, 'ask');
    const billed = await step(env, [user('Hi')]);
    assert.ok(seen.length >= 1, 'the listener was called');
    assert.deepEqual(asked, ['asked'], 'the guard still ran');
    assert.equal(billed.msg.stopReason, 'error');
    assert.match(billed.msg.errorMessage!, /^Claude Code billing: this request was billed to Extra Usage .*Extra Usage was not accepted/s, 'the guard\'s own refusal, not the listener\'s error');
    const plain = setup([{ steps: [{ text: 'plan' }] }], { onRateLimit: () => { throw new Error('a tracker that breaks'); } });
    try {
      const ok = await step(plain, [user('Hi')]);
      assert.equal(ok.msg.stopReason, 'stop');
      assert.deepEqual(ok.msg.content, [{ type: 'text', text: 'plan' }]);
    } finally { await plain.service.close(); }
  } finally { await env.service.close(); }
});

// The listener is told which model the turn ran on, so a usage scope the turn claims is that model's limit.
test('the rate-limit listener is given the model of the turn, with the usage scopes the report carries', async () => {
  const seen: [string | undefined, unknown][] = [];
  const scopes = { claimed: { usage_scope: '264d05e766ec', utilization: 0.25, resets_at: 1797494400, at_limit: false }, others: {} };
  const env = setup([{ steps: [{ text: 'fable', rateLimit: { usageScopes: scopes } }] }], { onRateLimit: (info, model) => { seen.push([model, info.usageScopes]); } });
  try {
    const r = await step(env, [user('Hi')], { model: 'claude-fable-5-2' });
    assert.equal(r.msg.stopReason, 'stop');
    assert.deepEqual(seen, [['claude-fable-5-2', scopes]]);
  } finally { await env.service.close(); }
});

// A catalog that could not be read is tried again on a later turn, and says once that cost stays 0.
test('API-equivalent cost on, the price catalog unavailable: the turn goes on at cost 0, the owner is told once, and a later turn is priced when the catalog is back', async () => {
  const unpriced: string[] = [];
  let calls = 0;
  let available = false;
  const rates = async (id: string, skipped?: (reason: string) => void) => {
    calls++;
    if (!available) { skipped?.('cannot find module'); return undefined; }
    return listed(id);
  };
  const env = setup([{ steps: [{ text: 'a', usage: USAGE_STEP }, { text: 'b', usage: USAGE_STEP }, { text: 'c', usage: USAGE_STEP }] }], { rates, onCostUnpriced: (reason) => unpriced.push(reason) });
  try {
    writeClaudeSettings(env.paths.data, { claudeCodeContext: false, extraUsage: 'ask', apiCost: true });
    const messages: Message[] = [user('one')];
    const costs = [];
    for (const [i, back] of [false, false, true].entries()) {
      available = back;
      const r = await step(env, messages, { model: 'claude-sonnet-5-5' });
      assert.equal(r.msg.stopReason, 'stop');
      costs.push(r.msg.usage.cost);
      messages.push(r.msg, user(`next ${i}`));
    }
    assert.deepEqual(costs.slice(0, 2), [NO_PRICE, NO_PRICE]);
    close(costs[2]!, priced(listed('claude-sonnet-5-5')));
    assert.equal(calls, 3, 'asked again on every turn');
    assert.deepEqual(unpriced, ['cannot find module', 'cannot find module'], 'reported each time it fails to the extension, which says it once');
  } finally { await env.service.close(); }
});
