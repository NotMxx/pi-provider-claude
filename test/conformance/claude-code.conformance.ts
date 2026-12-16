// What the extension depends on in Claude Code, checked on the real binary of the pin (S3 of the update plan): the
// extension's own service drives it, as pi would, against a scripted Anthropic API (mock-api.ts) with a made-up
// subscription sign-in, and nothing leaves the machine. Each case checks something the extension relies on and breaks if
// Claude Code stops doing it: none compares Claude Code's own prompt text, which changes with every release.
// `npm run conformance` downloads the pinned binary once (the extension's own checked download) and runs these.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { getSupportedThinkingLevels, normalizeContext, type AssistantMessage, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { claudeModel, claudeModels } from '../../src/models.ts';
import { scopeReports } from '../../src/billing.ts';
import { UsageTracker } from '../../src/usage.ts';
import { openClaudeService, type ClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { claudeRunner } from '../../src/web/run.ts';
import { webRequests } from '../../src/web/web.ts';
import { EMAIL, fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { sharedPrefix, startMockApi, type Captured, type MockApi } from './mock-api.ts';

/**
 * The same for the second request of a warm process: Claude Code sends its environment message as a list of blocks
 * first and as a string after, so the first turn's tail is written to the cache again once per process. Every later
 * request must extend the one before it whole.
 */
const SECOND_REQUEST_PREFIX = 1;

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'allow', webTools: true, contextWindow: '400k' };
/** The headers of a request Anthropic billed to Extra Usage. */
const OVERAGE = { 'anthropic-ratelimit-unified-overage-in-use': 'true', 'anthropic-ratelimit-unified-overage-status': 'allowed', 'anthropic-ratelimit-unified-representative-claim': 'overage' };
const MODEL = claudeModel('claude-sonnet-5-5')!;
const SYSTEM = 'You are pi, a coding agent. CONFORMANCE-SYSTEM-MARKER';
const TOOL = { name: 'read_note', description: 'Read a note by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };

let api: MockApi;
let binary: string;
const roots: string[] = [];
const services: ClaudeService[] = [];

before(async () => {
  binary = await pinnedBinary();
  sealNetwork();
  api = await startMockApi();
});
after(async () => {
  await Promise.all(services.map((s) => s.close()));
  await api?.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function install() {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  return made;
}

/** A service on its own fake install, or on `made` (the same data folder: pi started again). */
function service(settings: Partial<ClaudeSettings> = {}, made = install()): ClaudeService {
  const { paths, binary: bin } = made;
  const s = openClaudeService({ paths, binary: async () => bin, settings: () => ({ ...SETTINGS, ...settings }) });
  services.push(s);
  return s;
}

const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });

/** One turn as pi's agent loop runs it: the transcript in, pi's final message out and added to the transcript. */
async function turn(s: ClaudeService, messages: Message[], options: SimpleStreamOptions = {}, model = MODEL): Promise<AssistantMessage> {
  const stream = s.streamSimple(model, normalizeContext({ systemPrompt: SYSTEM, messages, tools: [TOOL] as any }), { sessionId: 'conformance', ...options });
  for await (const _ of stream) { /* drained */ }
  const message = await stream.result();
  messages.push(message);
  return message;
}

/** The requests sent since `from`. */
const since = (from: number): Captured[] => api.requests.slice(from);
const texts = (body: any): string => JSON.stringify(body.messages);
const lastUserText = (body: any): string => JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content ?? '');

test('a turn: pi\'s system prompt and model reach the API, and only pi\'s tools, under the plugin\'s names', async () => {
  const s = service();
  const from = api.requests.length;
  api.reply = () => ({ blocks: [{ type: 'text', text: 'Hello from the mock.' }] });
  const m = await turn(s, [user('Hello')]);
  assert.equal(m.stopReason, 'stop', m.errorMessage);
  assert.deepEqual(m.content, [{ type: 'text', text: 'Hello from the mock.' }]);
  const [req] = since(from);
  assert.ok(req, 'Claude Code sent no request');
  assert.equal(req.body.model, MODEL.id);
  assert.match(JSON.stringify(req.body.system), /CONFORMANCE-SYSTEM-MARKER/);
  // Claude Code's own tools would reach the model beside pi's: the extension promises pi's tools only.
  assert.deepEqual((req.body.tools ?? []).map((t: any) => t.name), ['mcp__pi__read_note']);
  assert.match(String(req.headers.authorization), /^Bearer sk-ant-oat01-conformance/, 'the subscription sign-in is not what authenticates the request');
});

// Claude Code puts the account's email in front of the first message (for commit authorship). With its context off the
// extension removes the email from Claude Code's config, so the model never sees it; with it on, Claude Code keeps it.
test('the account email reaches the model only with Claude Code context on', async () => {
  for (const claudeCodeContext of [false, true]) {
    const s = service({ claudeCodeContext });
    const from = api.requests.length;
    api.reply = () => ({ blocks: [{ type: 'text', text: 'ok' }] });
    await turn(s, [user('Hello')]);
    assert.equal(JSON.stringify(since(from)[0]!.body).includes(EMAIL), claudeCodeContext, `context ${claudeCodeContext ? 'on' : 'off'}`);
  }
});

// pi offers "off" only where Claude Code turns thinking off: the extension marks it unsupported on the models where it
// does not, and pi moves it to the lowest level instead.
test('thinking off is off on the models that offer it', async () => {
  const offering = claudeModels(1_000_000).filter((m) => getSupportedThinkingLevels(m).includes('off'));
  assert.ok(offering.length > 0);
  for (const model of offering) {
    const off = service();
    const from = api.requests.length;
    api.reply = () => ({ blocks: [{ type: 'text', text: 'ok' }] });
    await turn(off, [user('No thinking, please')], {}, model);
    const plain = since(from)[0]!.body;
    assert.equal(plain.model, model.id);
    assert.deepEqual(plain.thinking, { type: 'disabled' }, `${model.id}: thinking was not disabled`);
  }
});

// The API can turn Haiku 5.5's thinking off, but Claude Code 2.1.346 keeps it on, so the extension does not offer "off"
// there. Once a new Claude Code turns it off, this fails: offer "off" on Haiku 5.5 again (src/models.ts).
test('Claude Code still keeps thinking on for Haiku 5.5 when told to turn it off', async () => {
  const off = service();
  const from = api.requests.length;
  api.reply = () => ({ blocks: [{ type: 'text', text: 'ok' }] });
  await turn(off, [user('No thinking, please')], {}, claudeModel('claude-haiku-5-5')!);
  assert.equal(since(from)[0]!.body.thinking?.type, 'adaptive');
});

test('a thinking level is sent as an effort', async () => {
  const on = service();
  const from = api.requests.length;
  api.reply = () => ({ blocks: [{ type: 'text', text: 'ok' }] });
  await turn(on, [user('Think hard')], { reasoning: 'high' });
  const thinking = since(from)[0]!.body;
  assert.ok(thinking.thinking && thinking.thinking.type !== 'disabled', `thinking was not enabled: ${JSON.stringify(thinking.thinking)}`);
  assert.equal(thinking.output_config?.effort, 'high');
});

test('a conversation with a tool call, thinking and usage on a warm process', async (t) => {
  const made = install();
  const s = service({}, made);
  const messages: Message[] = [user('Hello')];
  const from = api.requests.length;
  api.reply = (req) => {
    const last = lastUserText(req.body);
    if (last.includes('tool_result')) return { blocks: [{ type: 'text', text: 'The note has one fruit.' }] };
    if (last.includes('Which fruit')) {
      return { blocks: [{ type: 'thinking', thinking: 'I should read the note.', signature: 'SIG-CONFORMANCE' }, { type: 'tool_use', id: 'toolu_conformance_1', name: 'mcp__pi__read_note', input: { name: 'groceries' } }] };
    }
    return { blocks: [{ type: 'text', text: 'Hi.' }], usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 13, cache_creation_input_tokens: 17 } };
  };

  const first = await turn(s, messages, { reasoning: 'high' });
  assert.equal(first.stopReason, 'stop', first.errorMessage);
  assert.deepEqual({ input: first.usage.input, output: first.usage.output, cacheRead: first.usage.cacheRead, cacheWrite: first.usage.cacheWrite },
    { input: 11, output: 7, cacheRead: 13, cacheWrite: 17 }, 'usage was not mapped from the API');

  messages.push(user('Which fruit is on my groceries note?'));
  const call = await turn(s, messages, { reasoning: 'high' });
  assert.equal(call.stopReason, 'toolUse', call.errorMessage);
  const thinking = call.content.find((c) => c.type === 'thinking');
  assert.deepEqual(thinking && { thinking: thinking.thinking, signature: thinking.thinkingSignature }, { thinking: 'I should read the note.', signature: 'SIG-CONFORMANCE' });
  const toolCall = call.content.find((c) => c.type === 'toolCall');
  assert.deepEqual(toolCall && { name: toolCall.name, arguments: toolCall.arguments }, { name: 'read_note', arguments: { name: 'groceries' } });

  messages.push({ role: 'toolResult', toolCallId: toolCall!.id, toolName: 'read_note', content: [{ type: 'text', text: 'mango' }], isError: false, timestamp: Date.now() } as Message);
  const answer = await turn(s, messages, { reasoning: 'high' });
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  assert.deepEqual(answer.content, [{ type: 'text', text: 'The note has one fruit.' }]);

  const warm = since(from);
  assert.equal(warm.length, 3, `expected one request per turn, got ${warm.length}`);
  const result = warm[2]!.body.messages.at(-1).content.find((c: any) => c.type === 'tool_result');
  assert.equal(result?.tool_use_id, 'toolu_conformance_1');
  assert.match(JSON.stringify(result?.content), /mango/);
  // The thinking block goes back with its signature, or the API refuses the next request with a tool result.
  assert.match(texts(warm[2]!.body), /SIG-CONFORMANCE/);
  // Each warm request starts with the whole previous one: what the prompt cache reads instead of writing again.
  const second = sharedPrefix(warm[0]!, warm[1]!);
  t.diagnostic(`the second request shares ${second} of ${warm[0]!.body.messages.length} messages with the first`);
  assert.ok(second >= SECOND_REQUEST_PREFIX, `the second request shares ${second} leading messages with the first, fewer than ${SECOND_REQUEST_PREFIX}`);
  for (let i = 2; i < warm.length; i++) {
    const shared = sharedPrefix(warm[i - 1]!, warm[i]!);
    assert.equal(shared, warm[i - 1]!.body.messages.length, `request ${i + 1} does not extend request ${i} (shared ${shared} messages): the cache would be written again`);
  }

  resumedConversation = { messages, lastWarm: warm[2]!, made, warmService: s };
});

/** The conversation above and its last warm request, for the resume cases. */
let resumedConversation: { messages: Message[]; lastWarm: Captured; made: ReturnType<typeof install>; warmService: ClaudeService } | undefined;
let resumedRequest: Captured | undefined;

test('a new process (pi restarted, or the warm one went idle) carries the whole conversation on', async () => {
  assert.ok(resumedConversation, 'the conversation case did not finish');
  const { messages, made, warmService } = resumedConversation;
  // pi started again: the warm process is gone, and a new service runs on the same data folder.
  await warmService.close();
  const resumed = service({}, made);
  messages.push(user('And the second fruit?'));
  const before = api.requests.length;
  api.reply = () => ({ blocks: [{ type: 'text', text: 'There is no second fruit.' }] });
  const again = await turn(resumed, messages, { reasoning: 'high' });
  assert.equal(again.stopReason, 'stop', again.errorMessage);
  resumedRequest = since(before)[0];
  for (const part of ['Hello', 'Which fruit', 'The note has one fruit.', 'SIG-CONFORMANCE', 'And the second fruit?']) {
    assert.ok(texts(resumedRequest!.body).includes(part), `the resumed request lost "${part}"`);
  }
  const result = resumedRequest!.body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).find((c: any) => c.type === 'tool_result');
  assert.equal(result?.tool_use_id, 'toolu_conformance_1', 'the resumed request lost the tool result');
  assert.match(JSON.stringify(result.content), /mango/, 'the resumed request lost the tool result\'s content');
  // Each process's record of the conversation (a new one, and a resumed one under --fork-session) is removed with it.
  await resumed.close();
  const records = (dir: string): string[] => { try { return readdirSync(dir, { recursive: true }).map(String).filter((n) => n.endsWith('.jsonl')); } catch { return []; } };
  assert.deepEqual(records(join(made.paths.configDir, 'projects')), [], 'a record of the conversation was left behind');
});

// Claude Code adds its account and environment context to the first message of a process. A process that resumes a
// session file without that context adds it after the newest message instead, so its request would share no leading
// message with the warm one and the whole conversation would be written to the cache again.
test('a resumed request extends the warm one, so the cache is read', (t) => {
  assert.ok(resumedConversation && resumedRequest, 'the resume case did not finish');
  const { lastWarm } = resumedConversation;
  const shared = sharedPrefix(lastWarm, resumedRequest);
  t.diagnostic(`the resumed request shares ${shared} of ${lastWarm.body.messages.length} messages with the warm one`);
  assert.equal(shared, lastWarm.body.messages.length);
});

const READ_NOTE_CALL = { name: 'mcp__pi__read_note', input: { name: 'groceries' } };
/** pi's own messages for one tool round: the question, the answer that calls the tool, and the tool's result. */
function toolRound(id: string): Message[] {
  return [
    user('Which fruit is on my groceries note?'),
    { role: 'assistant', api: MODEL.api, provider: MODEL.provider, model: MODEL.id, stopReason: 'toolUse', timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'toolCall', id, name: 'read_note', arguments: READ_NOTE_CALL.input }] } as Message,
    { role: 'toolResult', toolCallId: id, toolName: 'read_note', content: [{ type: 'text', text: 'mango' }], isError: false, timestamp: Date.now() } as Message,
  ];
}
const SYNTHETIC = 'No response requested.';
/** The index of the assistant message that reads exactly like Claude Code's own placeholder, or -1. */
const syntheticAt = (body: any): number => body.messages.findIndex((m: any) => m.role === 'assistant' && JSON.stringify(m.content).includes(SYNTHETIC));

// KNOWN GAP (Claude Code 2.1.346). Resuming a history that ends in a user message, Claude Code puts an assistant
// message of its own, "No response requested.", after it, whatever follows: a live user message, an empty trigger, or
// the live text already merged into that last message. The next process rebuilds the conversation from pi's
// messages, which have no such reply, so its request shares the cache prefix with the one before only up to that
// point, and everything after it is written to the cache again. Once Claude Code stops doing this, this case fails: then
// remove what works around it (see the note on the new-process branch of provider.ts).
test('a resume that ends in a user message gets Claude Code\'s own assistant reply, so the next process shares the cache prefix only up to it (known gap)', async (t) => {
  const made = install();
  const from = api.requests.length;
  api.reply = () => ({ blocks: [{ type: 'text', text: 'Noted.' }] });
  const messages: Message[] = [...toolRound('toolu_conformance_junction'), user('A note from pi')];
  await turn(service({}, made), messages);
  messages.push(user('And then?'));
  await turn(service({}, made), messages);
  const [first, second] = since(from);
  assert.ok(first && second, 'a process sent no request');
  const junction = syntheticAt(first.body);
  assert.ok(junction > 0, `Claude Code no longer puts "${SYNTHETIC}" after a resumed history that ends in a user message: ${JSON.stringify(first.body.messages.map((m: any) => m.role))}`);
  const shared = sharedPrefix(first, second);
  t.diagnostic(`the junction is message ${junction} of ${first.body.messages.length}; the next process shares ${shared} messages with the request before it`);
  assert.ok(shared <= junction, `the next process shares ${shared} messages, past the junction at ${junction}: the cache is read across it now`);
});

// Tool results that arrive with a user message (a note pi adds, a steering message) continue the same Claude Code
// process: the message is sent while Claude Code waits for its tool, and Claude Code puts it into the request that
// carries the results. It wraps the text in a sentence of its own (2.1.346), so a process that rebuilds the conversation
// from pi's plain message shares the request only up to that message: the cache written before it is read.
test('tool results followed by a user message continue the warm process in one request; the next process\'s request shares everything before that message', async (t) => {
  const made = install();
  const s = service({}, made);
  const from = api.requests.length;
  api.reply = (req) => lastUserText(req.body).includes('tool_result')
    ? { blocks: [{ type: 'text', text: 'Noted, and brief.' }] }
    : { blocks: [{ type: 'tool_use', id: 'toolu_conformance_steer', ...READ_NOTE_CALL }] };
  const messages: Message[] = [user('Which fruit is on my groceries note?')];
  const call = await turn(s, messages);
  assert.equal(call.stopReason, 'toolUse', call.errorMessage);
  const id = (call.content.find((c) => c.type === 'toolCall') as { id: string }).id;
  messages.push({ role: 'toolResult', toolCallId: id, toolName: 'read_note', content: [{ type: 'text', text: 'mango' }], isError: false, timestamp: Date.now() } as Message, user('Also: be brief.'));
  const answer = await turn(s, messages);
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  const warm = since(from);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(since(from).length, 2, 'the message was answered as a turn of its own');
  assert.equal(syntheticAt(warm[1]!.body), -1, 'the continued process has a synthetic reply');
  const last = warm[1]!.body.messages.at(-1);
  assert.equal(last.role, 'user');
  assert.ok(last.content.some((c: any) => c.type === 'tool_result' && c.tool_use_id === id), 'the tool result is not in the last message');
  assert.match(JSON.stringify(last.content), /Also: be brief\./, 'the user message is not in the request that carries the result');
  assert.ok(JSON.stringify(last.content).indexOf('tool_result') < JSON.stringify(last.content).indexOf('Also: be brief.'), 'the user message does not follow the result');
  const shared = sharedPrefix(warm[0]!, warm[1]!);
  t.diagnostic(`the continued request shares ${shared} of ${warm[0]!.body.messages.length} messages with the first`);
  assert.ok(shared >= SECOND_REQUEST_PREFIX);

  // pi started again: the next process resumes the conversation natively (and a rebuilt one would end in an answer too), so no junction of its own.
  await s.close();
  messages.push(user('Thanks.'));
  api.reply = () => ({ blocks: [{ type: 'text', text: 'You are welcome.' }] });
  const before = api.requests.length;
  await turn(service({}, made), messages);
  const rebuilt = since(before)[0]!;
  assert.equal(syntheticAt(rebuilt.body), -1);
  const extends_ = sharedPrefix(warm[1]!, rebuilt);
  t.diagnostic(`the next process shares ${extends_} of ${warm[1]!.body.messages.length} messages with the continued request`);
  assert.ok(extends_ >= warm[1]!.body.messages.length - 1, `the next process shares ${extends_} of ${warm[1]!.body.messages.length} messages with the continued request: more than the message with the user text differs, and the cache would be written again`);
});

// Native resume, end to end: the extension's own service keeps Claude Code's transcript when its process ends and the next
// process of the conversation resumes it at pi's last answer, sending only what comes after it live (the previous cases in
// native-resume.conformance.ts pin what Claude Code does; these pin that the extension asks for it right).
const transcriptsKept = (made: ReturnType<typeof install>): string[] => { try { return readdirSync(made.paths.transcriptDir); } catch { return []; } };
const recordsLeft = (made: ReturnType<typeof install>): string[] => { try { return readdirSync(join(made.paths.configDir, 'projects'), { recursive: true }).map(String).filter((n) => n.endsWith('.jsonl')); } catch { return []; } };

test('native resume: a turn, pi restarted, a turn: the second process\'s first request starts with the whole previous request', async (t) => {
  const made = install();
  const first = service({}, made);
  api.reply = (req) => ({ blocks: [{ type: 'text', text: `Answer ${req.body.messages.filter((m: any) => m.role === 'user').length}` }] });
  const messages: Message[] = [user('Hello')];
  const from = api.requests.length;
  await turn(first, messages);
  messages.push(user('Second'));
  await turn(first, messages);
  const [one, two] = since(from);
  await first.close(); // pi restarted: the process ends and its transcript is kept
  assert.equal(transcriptsKept(made).length, 2, 'the transcript and its index are kept');
  assert.deepEqual(recordsLeft(made), [], 'the record Claude Code made is moved out of its folder');

  messages.push(user('Third'));
  const second = service({}, made);
  const at = api.requests.length;
  const reply = await turn(second, messages);
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  const req = since(at);
  assert.equal(req.length, 1, `the resumed process sent ${req.length} requests`);
  assert.equal(syntheticAt(req[0]!.body), -1, 'Claude Code added a synthetic reply');
  const shared = sharedPrefix(two!, req[0]!);
  t.diagnostic(`the resumed request shares ${shared} of ${two!.body.messages.length} messages with the last request of the process before it`);
  assert.equal(shared, two!.body.messages.length, 'the new process\'s request does not start with the previous one: the prompt cache would be written again');
  assert.equal(req[0]!.body.messages.length, two!.body.messages.length + 2, 'the answer and the new message, nothing else');

  // A process whose only answer is its first one: the documented known gap of the other cases (the environment message is
  // sent as blocks in a process's first request and as a string after), once per conversation.
  await second.close();
  const other = install();
  const a = service({}, other);
  const b: Message[] = [user('Hello')];
  const start = api.requests.length;
  await turn(a, b);
  await a.close();
  b.push(user('Second'));
  const resumed = await turn(service({}, other), b);
  assert.equal(resumed.stopReason, 'stop', resumed.errorMessage);
  const [firstRequest, resumedRequest] = since(start);
  const gap = sharedPrefix(firstRequest!, resumedRequest!);
  t.diagnostic(`after a process's first answer the resumed request shares ${gap} of ${firstRequest!.body.messages.length} messages`);
  assert.ok(gap >= SECOND_REQUEST_PREFIX);
  assert.equal(syntheticAt(resumedRequest!.body), -1);
});

test('native resume: pi restarted while a tool call waits: the tool result goes in live and the request extends the previous one', async (t) => {
  const made = install();
  const first = service({}, made);
  api.reply = (req) => lastUserText(req.body).includes('tool_result')
    ? { blocks: [{ type: 'text', text: 'It is a mango.' }] }
    : lastUserText(req.body).includes('groceries') ? { blocks: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'toolu_conformance_native', ...READ_NOTE_CALL }] }
    : { blocks: [{ type: 'text', text: 'Hello.' }] };
  const messages: Message[] = [user('Hi')];
  await turn(first, messages);
  messages.push(user('Which fruit is on my groceries note?'));
  const from = api.requests.length;
  const call = await turn(first, messages);
  assert.equal(call.stopReason, 'toolUse', call.errorMessage);
  const asked = since(from);
  assert.equal(asked.length, 1);
  await first.close(); // the process was waiting for pi's tool
  messages.push({ role: 'toolResult', toolCallId: 'toolu_conformance_native', toolName: 'read_note', content: [{ type: 'text', text: 'mango' }], isError: false, timestamp: Date.now() } as Message);
  const at = api.requests.length;
  const answer = await turn(service({}, made), messages);
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  assert.deepEqual(answer.content, [{ type: 'text', text: 'It is a mango.' }]);
  const req = since(at);
  assert.equal(req.length, 1, `the resumed process sent ${req.length} requests`);
  const shared = sharedPrefix(asked[0]!, req[0]!);
  t.diagnostic(`the resumed request shares ${shared} of ${asked[0]!.body.messages.length} messages with the request that asked for the tool`);
  assert.equal(shared, asked[0]!.body.messages.length);
  assert.equal(syntheticAt(req[0]!.body), -1);
  assert.deepEqual(req[0]!.body.messages.slice(-2).map((m: any) => [m.role, m.content.map((c: any) => c.type)]), [['assistant', ['text', 'tool_use']], ['user', ['tool_result']]]);
});

test('native resume, second generation: three processes in a row, each request starts with the whole one before it', async (t) => {
  const made = install();
  api.reply = (req) => ({ blocks: [{ type: 'text', text: `Answer ${req.body.messages.filter((m: any) => m.role === 'user').length}` }] });
  const messages: Message[] = [user('Hello')];
  const from = api.requests.length;
  const first = service({}, made);
  await turn(first, messages);
  messages.push(user('Second'));
  await turn(first, messages);
  await first.close();
  messages.push(user('Third'));
  const second = service({}, made);
  await turn(second, messages);
  await second.close(); // the second process's transcript, which resumed the first one's, is the one kept now
  messages.push(user('Fourth'));
  const last = await turn(service({}, made), messages);
  assert.equal(last.stopReason, 'stop', last.errorMessage);
  const [, two, three, four] = since(from);
  assert.equal(since(from).length, 4, 'one request per turn: no resume sent a request of its own');
  for (const [before, after, label] of [[two!, three!, 'the second process'], [three!, four!, 'the third process']] as const) {
    const shared = sharedPrefix(before, after);
    t.diagnostic(`${label}: shares ${shared} of ${before.body.messages.length} messages with the request before it`);
    assert.equal(shared, before.body.messages.length, `${label} does not start with the request before it: the prompt cache would be written again`);
    assert.equal(syntheticAt(after.body), -1);
  }
});

test('native resume: an index that names an entry the transcript does not have is refused by Claude Code, and the same turn goes on rebuilt', async () => {
  const made = install();
  api.reply = (req) => ({ blocks: [{ type: 'text', text: `Answer ${req.body.messages.filter((m: any) => m.role === 'user').length}` }] });
  const messages: Message[] = [user('Hello')];
  const first = service({ trace: true }, made);
  await turn(first, messages);
  messages.push(user('Second'));
  await turn(first, messages);
  await first.close();
  const index = join(made.paths.transcriptDir, transcriptsKept(made).find((n) => n.endsWith('.json'))!);
  const saved = JSON.parse(readFileSync(index, 'utf8'));
  saved.marks = saved.marks.map((m: any) => ({ ...m, uuid: randomUUID() })); // an entry the transcript never had
  writeFileSync(index, JSON.stringify(saved));

  messages.push(user('Third'));
  const at = api.requests.length;
  const reply = await turn(service({ trace: true }, made), messages);
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.deepEqual(reply.content, [{ type: 'text', text: 'Answer 3' }]);
  assert.equal(since(at).length, 1, 'the refused process sent no request, the rebuilt one sent one');
  const decisions = readFileSync(join(made.paths.traceDir, 'conformance.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((e) => e.event === 'decision' && e.decision === 'new-process');
  assert.deepEqual(decisions.map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['rebuilt', 'refused']]);
});

test('a turn billed to Extra Usage is stopped in strict mode', async () => {
  const s = service({ extraUsage: 'strict' });
  api.reply = () => ({
    blocks: [{ type: 'text', text: 'billed' }],
    headers: OVERAGE,
  });
  const m = await turn(s, [user('Hello')]);
  assert.equal(m.stopReason, 'error');
  assert.match(String(m.errorMessage), /billed to Extra Usage.*extra usage: strict/);
});

test('a billed answer that calls a tool is stopped in strict mode before pi runs the tool', async () => {
  const s = service({ extraUsage: 'strict' });
  const from = api.requests.length;
  api.reply = () => ({ blocks: [{ type: 'tool_use', id: 'toolu_conformance_billed', name: 'mcp__pi__read_note', input: { name: 'groceries' } }], headers: OVERAGE });
  const m = await turn(s, [user('Which fruit is on my groceries note?')]);
  assert.equal(m.stopReason, 'error');
  assert.match(String(m.errorMessage), /billed to Extra Usage.*extra usage: strict/);
  assert.deepEqual(m.content, [], 'the billed tool call was handed to pi');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(since(from).length, 1, 'a second request went out after the billed one');
});

test('allow warns on every billed turn, though Claude Code reports the billing once', async () => {
  const { paths, binary: bin } = install();
  const warned: string[] = [];
  const s = openClaudeService({ paths, binary: async () => bin, settings: () => SETTINGS, extraUsage: { warn: (text) => warned.push(text) } });
  services.push(s);
  api.reply = () => ({ blocks: [{ type: 'text', text: 'billed' }], headers: OVERAGE });
  const messages: Message[] = [user('one')];
  for (const next of ['two', 'three']) {
    const m = await turn(s, messages);
    assert.equal(m.stopReason, 'stop', m.errorMessage);
    messages.push(user(next));
  }
  assert.equal((await turn(s, messages)).stopReason, 'stop');
  assert.equal(warned.length, 3, `${warned.length} warnings for 3 billed turns`);
});

test('the plan limit ends the turn with the window and when it resets', async () => {
  const s = service();
  const reset = Math.floor(Date.now() / 1000) + 7200;
  api.reply = () => ({
    status: 429,
    error: { type: 'rate_limit_error', message: 'rate limited' },
    headers: { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour', 'anthropic-ratelimit-unified-5h-utilization': '1.0', 'anthropic-ratelimit-unified-5h-reset': String(reset), 'anthropic-ratelimit-unified-reset': String(reset) },
  });
  const m = await turn(s, [user('Hello')]);
  assert.equal(m.stopReason, 'error');
  assert.match(String(m.errorMessage), /^Claude subscription usage limit reached \(5-hour window\); it resets at /);
});

test('the plan windows\' utilization reaches the usage tracker: Claude Code reports `unifiedWindows` with the fraction used and the reset', async () => {
  const made = install();
  const tracker = new UsageTracker();
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS, onRateLimit: (info) => tracker.record(info) });
  services.push(s);
  const reset5 = Math.floor(Date.now() / 1000) + 3600;
  const reset7 = Math.floor(Date.now() / 1000) + 86_400;
  api.reply = () => ({ blocks: [{ type: 'text', text: 'OK' }], headers: {
    'anthropic-ratelimit-unified-5h-utilization': '0.25', 'anthropic-ratelimit-unified-5h-reset': String(reset5),
    'anthropic-ratelimit-unified-7d-utilization': '0.4', 'anthropic-ratelimit-unified-7d-reset': String(reset7),
  } });
  assert.equal((await turn(s, [user('Hello')])).stopReason, 'stop');
  const usage = tracker.snapshot(Date.now());
  assert.ok(usage, 'Claude Code reported the plan windows');
  assert.deepEqual(usage.limits[0]!.windows.map((w) => [w.label, w.usedPercent, w.resetAt]), [['5h', 25, reset5 * 1000], ['week', 40, reset7 * 1000]]);
  assert.equal(usage.limits[0]!.limitReached, false);
});

// `usageScopes` is the limit some models have to themselves (Fable's weekly one), which is not in `unifiedWindows`. Claude Code
// reads it from the response header `anthropic-ratelimit-unified-usage-scopes`, a JSON object `{claimed, others}` (the name and the
// shape are in the binary's own schema text for `usageScopes`; the header is the only place it comes from), and puts it in the
// `rate_limit_info` of the `rate_limit_event` unchanged; a header that is not JSON gives no `usageScopes` at all.
const SCOPES_HEADER = 'anthropic-ratelimit-unified-usage-scopes';
const FABLE = claudeModel('claude-fable-5-2')!;

test('the usage scopes of a response reach the usage tracker: `usageScopes` claimed by the Fable turn is Fable\'s weekly limit, and the others update it', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3 * 86_400;
  const reset5 = Math.floor(Date.now() / 1000) + 3600;
  const tracker = new UsageTracker();
  const infos: any[] = [];
  const run = async (model: typeof MODEL, scopes: string) => {
    const made = install();
    const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS, onRateLimit: (info, id) => { infos.push(info); tracker.record(info, Date.now(), id); } });
    services.push(s);
    api.reply = () => ({ blocks: [{ type: 'text', text: 'OK' }], headers: {
      'anthropic-ratelimit-unified-5h-utilization': '0.25', 'anthropic-ratelimit-unified-5h-reset': String(reset5),
      [SCOPES_HEADER]: scopes,
    } });
    assert.equal((await turn(s, [user('Hello')], {}, model)).stopReason, 'stop');
  };
  const claimed = { usage_scope: 'conformance-scope', utilization: 0.3, resets_at: reset, at_limit: false };
  await run(FABLE, JSON.stringify({ claimed, others: {} }));
  assert.deepEqual(infos.at(-1).usageScopes, { claimed, others: {} }, 'Claude Code did not report the claimed scope as sent');
  assert.deepEqual(scopeReports(infos.at(-1)), [{ scope: 'conformance-scope', claimed: true, utilization: 0.3, resetAt: reset * 1000, atLimit: false }]);
  assert.deepEqual(tracker.snapshot(Date.now()).limits.map((l) => [l.name, l.limitReached, l.windows.map((w) => [w.label, w.usedPercent, w.resetAt])]),
    [['claude', false, [['5h', 25, reset5 * 1000]]], [FABLE.id, false, [['week', 30, reset * 1000]]]]);
  // A turn on another model reports the same scope under `others`, with a new figure: Fable's limit moves, and is reached.
  const spent = { utilization: 1, resets_at: reset, at_limit: true };
  await run(MODEL, JSON.stringify({ others: { 'conformance-scope': spent } }));
  assert.deepEqual(infos.at(-1).usageScopes, { others: { 'conformance-scope': spent } });
  assert.deepEqual(tracker.snapshot(Date.now()).limits.map((l) => [l.name, l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]),
    [['claude', false, [['5h', 25]]], [FABLE.id, true, [['week', 100]]]]);
});

test('a usage scopes header that is not JSON leaves `usageScopes` out of the report, and the turn goes on', async () => {
  const made = install();
  const infos: any[] = [];
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS, onRateLimit: (info) => infos.push(info) });
  services.push(s);
  api.reply = () => ({ blocks: [{ type: 'text', text: 'OK' }], headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.25', [SCOPES_HEADER]: '{not json' } });
  assert.equal((await turn(s, [user('Hello')], {}, FABLE)).stopReason, 'stop');
  assert.ok(infos.length > 0, 'Claude Code reported no rate limit info');
  assert.ok(infos.every((info) => info.usageScopes === undefined), 'a malformed header produced usageScopes');
});

test('a web search runs Claude Code\'s WebSearch and its results come back', async () => {
  const { paths, binary: bin } = install();
  const from = api.requests.length;
  api.reply = (req) => {
    const tools = (req.body.tools ?? []) as any[];
    // WebSearch's own request: Anthropic's server-side search tool.
    if (tools.some((t) => String(t.type ?? '').startsWith('web_search'))) {
      return {
        blocks: [
          { type: 'server_tool_use', id: 'srvtoolu_conformance', name: 'web_search', input: { query: 'conformance' } },
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_conformance', content: [{ type: 'web_search_result', title: 'Example', url: 'https://example.com/a', encrypted_content: 'x', page_age: null }] },
          { type: 'text', text: 'Example: https://example.com/a' },
        ],
      };
    }
    if (lastUserText(req.body).includes('tool_result')) {
      return { blocks: [{ type: 'text', text: '[{"title":"Example","url":"https://example.com/a","snippet":"An example."}]' }] };
    }
    return { blocks: [{ type: 'tool_use', id: 'toolu_conformance_web', name: 'WebSearch', input: { query: 'conformance' } }] };
  };
  const results = await webRequests(claudeRunner(paths, async () => bin)).search('conformance');
  assert.deepEqual(results, [{ title: 'Example', url: 'https://example.com/a', snippet: 'An example.' }]);
  const first = since(from)[0]!.body;
  assert.equal(first.model, 'claude-haiku-5-5');
  assert.deepEqual((first.tools ?? []).map((t: any) => t.name), ['WebSearch'], 'the search run sees tools besides WebSearch');
  assert.ok(!since(from).some((r) => JSON.stringify(r.body).includes(EMAIL)), 'the search run sent the account email with Claude Code context off');
});

// Claude Code makes another request in the same turn without pi (T7), recorded on the pinned binary. Either the API answers with an
// empty message and Claude Code asks again by itself (a synthetic user message, "[Your previous response had no visible output...]",
// merged into the next request's user message as a <system-reminder> block, the empty assistant message dropped), or every call of
// an answer is to a tool pi does not have and Claude Code answers them itself and goes on to a new response. Either way there is one
// `result` for the turn, after the last response, and pi must get that response as the turn's one answer. The conversation then goes
// on in the warm process, and in a process resumed natively after pi restarts: each request extends the one before it whole.
const NUDGE = 'no visible output';

/** Two more turns, 'Thanks' (warm process) and 'More' (a new process of a restarted pi, resumed natively), each answered by `api.reply`. */
async function goOn(t: { diagnostic(message: string): void }, made: ReturnType<typeof install>, s: ClaudeService, messages: Message[], last: Captured, warmShared = last.body.messages.length) {
  messages.push(user('Thanks'));
  const afterWarm = api.requests.length;
  const warm = await turn(s, messages);
  assert.deepEqual(warm.content, [{ type: 'text', text: 'Again.' }], warm.errorMessage);
  const [next] = since(afterWarm);
  const shared = sharedPrefix(last, next!);
  t.diagnostic(`the warm process's next request shares ${shared} of ${last.body.messages.length} messages with the one before it`);
  assert.ok(shared >= warmShared, `the warm process's next request shares ${shared} of ${last.body.messages.length} messages with the one before: the cache would be written again`);
  await s.close();
  messages.push(user('More'));
  const afterResume = api.requests.length;
  const resumed = await turn(service({}, made), messages);
  assert.deepEqual(resumed.content, [{ type: 'text', text: 'Last.' }], resumed.errorMessage);
  const [again] = since(afterResume);
  const sharedResumed = sharedPrefix(next!, again!);
  t.diagnostic(`the resumed process's first request shares ${sharedResumed} of ${next!.body.messages.length} messages with the one before it`);
  assert.ok(sharedResumed >= next!.body.messages.length, `the resumed process's first request shares ${sharedResumed} of ${next!.body.messages.length} messages with the one before: the cache would be written again`);
}

test('an empty reply from the API that Claude Code asks again by itself: pi gets the second response as one message with both requests\' usage, and the conversation goes on with the cache', async (t) => {
  const made = install();
  const s = service({}, made);
  const from = api.requests.length;
  api.reply = (req) => {
    const body = JSON.stringify(req.body.messages);
    if (body.includes('More')) return { blocks: [{ type: 'text', text: 'Last.' }] };
    if (body.includes('Thanks')) return { blocks: [{ type: 'text', text: 'Again.' }] };
    if (body.includes(NUDGE)) return { blocks: [{ type: 'text', text: 'The real answer.' }], usage: { input_tokens: 4, output_tokens: 6 } };
    return { blocks: [], usage: { input_tokens: 3, output_tokens: 0 } };
  };
  const messages: Message[] = [user('Hello')];
  const answer = await turn(s, messages);
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  assert.deepEqual(answer.content, [{ type: 'text', text: 'The real answer.' }], 'pi got the empty message, or lost the real answer');
  assert.deepEqual([answer.usage.input, answer.usage.output], [7, 6], 'the usage must count both requests');
  const requests = since(from);
  assert.equal(requests.length, 2, 'Claude Code asked the API twice');
  assert.ok(!requests[1]!.body.messages.some((m: any) => m.role === 'assistant'), 'the empty assistant message is not in the next request');
  assert.match(JSON.stringify(requests[1]!.body.messages[0].content), /<system-reminder>[^]*no visible output/, 'the nudge is merged into the user message');
  // The environment message is blocks in a process's first request and a string after, and the retry made this process's second request
  // still the first form: the request after it is where the tail is written again, once per process (SECOND_REQUEST_PREFIX).
  await goOn(t, made, s, messages, requests[1]!, SECOND_REQUEST_PREFIX);
});

test('an answer whose only call is to a tool pi lacks: Claude Code answers it itself and goes on, and pi gets the response after it, not the call', async (t) => {
  const made = install();
  const s = service({}, made);
  const from = api.requests.length;
  api.reply = (req) => {
    const body = JSON.stringify(req.body.messages);
    if (body.includes('More')) return { blocks: [{ type: 'text', text: 'Last.' }] };
    if (body.includes('Thanks')) return { blocks: [{ type: 'text', text: 'Again.' }] };
    if (body.includes('No such tool available')) return { blocks: [{ type: 'text', text: 'After the missing tool.' }], usage: { input_tokens: 4, output_tokens: 6 } };
    return { blocks: [{ type: 'tool_use', id: 'toolu_conformance_missing', name: 'mcp__pi__NoSuchTool', input: { name: 'x' } }], usage: { input_tokens: 3, output_tokens: 2 } };
  };
  const messages: Message[] = [user('Hello')];
  const answer = await turn(s, messages);
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  assert.deepEqual(answer.content, [{ type: 'text', text: 'After the missing tool.' }], 'pi got the call to the missing tool, or lost the response after it');
  assert.deepEqual([answer.usage.input, answer.usage.output], [7, 8], 'the usage must count both requests');
  const requests = since(from);
  assert.equal(requests.length, 2, 'Claude Code asked the API twice');
  assert.deepEqual(requests[1]!.body.messages.slice(-2).map((m: any) => [m.role, m.content.map((c: any) => c.type)]), [['assistant', ['tool_use']], ['user', ['tool_result']]]);
  await goOn(t, made, s, messages, requests[1]!);
});

// An orphan tool call (pi's history has no result for it: a crash while tools run, or /tree to that assistant entry)
// must reach the API paired with a result. Claude Code repairs the pairing itself ("ensureToolResultPairing").
test('an orphan tool call in a rebuilt history reaches the API with a result', async (t) => {
  const call = (id: string) => ({ type: 'toolCall', id, name: 'read_note', arguments: { name: 'a' } });
  const asst = (content: any[], stopReason: string) => ({ role: 'assistant', api: MODEL.api, provider: MODEL.provider, model: MODEL.id, content, stopReason, timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as any;
  const result = { role: 'toolResult', toolCallId: 'c1', toolName: 'read_note', content: [{ type: 'text', text: 'A' }], isError: false, timestamp: 1 } as any;
  const histories: Message[][] = [
    [user('go'), asst([call('c1')], 'toolUse'), user('next')],
    [user('go'), asst([call('c1')], 'toolUse'), user('next'), asst([{ type: 'text', text: 'ok' }], 'stop'), user('more')],
    [user('go'), asst([call('c1'), call('c2')], 'toolUse'), result, user('next')],
  ];
  for (const messages of histories) {
    const from = api.requests.length;
    api.reply = () => ({ blocks: [{ type: 'text', text: 'fine' }] });
    const answer = await turn(service(), messages);
    assert.equal(answer.stopReason, 'stop', answer.errorMessage);
    const sent = since(from)[0]!.body.messages;
    t.diagnostic(JSON.stringify(sent.map((m: any) => [m.role, Array.isArray(m.content) ? m.content.map((b: any) => b.type === 'tool_result' ? [b.type, b.tool_use_id, b.is_error, b.content] : b.type) : m.content])));
    sent.forEach((m: any, i: number) => {
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type !== 'tool_use') continue;
        assert.ok([sent[i + 1]?.content].flat().some((r: any) => r?.type === 'tool_result' && r.tool_use_id === b.id), `${b.id} has no result`);
      }
    });
  }
});

// An error tool result that holds an image. pi-ai's own Anthropic provider moves such images out of the is_error result
// (`splitErrorToolResultImages`), because Anthropic rejects images inside one. Through Claude Code the image never sits in
// an is_error result: it writes the failure as the text "This tool call failed." and sends the result with is_error false,
// image included. So the extension sends pi's result as it is and does not split it (observed on 2.1.348, warm and rebuilt).
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
test('an error tool result with an image reaches the API with the image, in a result that is not marked as an error', async () => {
  const errorResult = (id: string) => ({ role: 'toolResult', toolCallId: id, toolName: 'read_note', isError: true, timestamp: 1,
    content: [{ type: 'text', text: 'It failed' }, { type: 'image', data: PIXEL, mimeType: 'image/png' }] }) as Message;
  const resultOf = (body: any, id: string) => body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).find((c: any) => c.type === 'tool_result' && c.tool_use_id === id);
  const check = (body: any, id: string, how: string) => {
    const result = resultOf(body, id);
    assert.ok(result, `${how}: the request has no result for ${id}`);
    assert.ok(result.content.some((c: any) => c.type === 'image' && c.source?.data === PIXEL), `${how}: the image did not reach the API`);
    assert.ok(result.content.some((c: any) => c.type === 'text' && c.text.includes('It failed')), `${how}: the text did not reach the API`);
    assert.notEqual(result.is_error, true, `${how}: an image inside an is_error result is what Anthropic rejects`);
  };
  // Rebuilt: a new process gets the whole history.
  const rebuilt = [...toolRound('toolu_err_1').slice(0, 2), errorResult('toolu_err_1'), user('Go on')];
  let from = api.requests.length;
  api.reply = () => ({ blocks: [{ type: 'text', text: 'fine' }] });
  const first = await turn(service(), rebuilt);
  assert.equal(first.stopReason, 'stop', first.errorMessage);
  check(since(from)[0]!.body, 'toolu_err_1', 'rebuilt');
  // Warm: the result arrives while the process waits for it.
  const s = service();
  const warm: Message[] = [user('Which fruit is on my groceries note?')];
  api.reply = (req) => lastUserText(req.body).includes('tool_result') ? { blocks: [{ type: 'text', text: 'ok' }] } : { blocks: [{ type: 'tool_use', id: 'toolu_err_2', name: 'mcp__pi__read_note', input: { name: 'groceries' } }] };
  from = api.requests.length;
  const call = await turn(s, warm);
  assert.equal(call.stopReason, 'toolUse', call.errorMessage);
  warm.push(errorResult(call.content.find((c) => c.type === 'toolCall')!.id));
  const second = await turn(s, warm);
  assert.equal(second.stopReason, 'stop', second.errorMessage);
  check(since(from).at(-1)!.body, 'toolu_err_2', 'warm');
});

test('nothing but the Messages API was asked for', () => {
  // count_tokens or another endpoint would be a request on the owner's plan that the extension does not account for.
  assert.deepEqual(api.others, []);
});
