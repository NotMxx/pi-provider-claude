// Idle compaction on the real pinned binary, against the scripted API (mock-api.ts), no account: the summary is asked through
// the service's own `continueConversation` (src/provider/provider.ts) with the extension's own request text
// (src/idle-compaction.ts), and what the API receives is checked. Odd/tasks/idle-compaction.md, L2 (the spike these cases were
// made from): (a) the warm process continues the conversation, so the summary request extends the last request of the
// conversation whole (same system prompt, tools, model, thinking and every message), which the prompt cache reads;
// (c) when the warm process is gone, a new one resumes Claude Code's own transcript natively and the request extends it too;
// a summary turn that calls a tool is discarded and the conversation goes on from where it was, natively.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { normalizeContext, type AssistantMessage, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { SUMMARY_REQUEST } from '../../src/idle-compaction.ts';
import { claudeModel } from '../../src/models.ts';
import { ContinuationError, openClaudeService, type ClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { sharedPrefix, startMockApi, uncached, type Captured, type MockApi } from './mock-api.ts';

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'allow', webTools: true, contextWindow: '400k', trace: true };
const MODEL = claudeModel('claude-sonnet-5-5')!;
const SYSTEM = 'You are pi, a coding agent. IDLE-COMPACTION-SYSTEM-MARKER';
const TOOL = { name: 'read_note', description: 'Read a note by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };
const SESSION = 'idle-compaction';
const SUMMARY_TEXT = '## Summary\nIDLE-SUMMARY-TEXT';

let api: MockApi;
let binary: string;
const roots: string[] = [];
const services: ClaudeService[] = [];
/** What the summary request is answered with: the summary, or a call to the tool (the model ignoring "do not call any tools"). */
let summaryReply: 'text' | 'tool' = 'text';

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

const lastUser = (body: any): string => JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content ?? '');
function reply(req: Captured) {
  const last = lastUser(req.body);
  if (last.includes('Do not call any tools')) {
    return summaryReply === 'tool'
      ? { blocks: [{ type: 'tool_use' as const, id: 'toolu_idle_2', name: 'mcp__pi__read_note', input: { name: 'groceries' } }] }
      : { blocks: [{ type: 'text' as const, text: SUMMARY_TEXT }] };
  }
  if (last.includes('tool_result')) return { blocks: [{ type: 'text' as const, text: 'The note has mango.' }] };
  if (last.includes('Which fruit')) return { blocks: [{ type: 'tool_use' as const, id: 'toolu_idle_1', name: 'mcp__pi__read_note', input: { name: 'groceries' } }] };
  return { blocks: [{ type: 'text' as const, text: `Answer ${req.body.messages.filter((m: any) => m.role === 'user').length}` }] };
}

function install() {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  api.reply = reply;
  summaryReply = 'text';
  return made;
}
function service(made: ReturnType<typeof install>, options: { idleMs?: number } = {}): ClaudeService {
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS, ...options });
  services.push(s);
  return s;
}

const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });

/** One turn as pi's agent loop makes it: the system prompt and tools, the messages so far; the answer is appended. */
async function ask(s: ClaudeService, messages: Message[], options: SimpleStreamOptions = {}): Promise<AssistantMessage> {
  const stream = s.streamSimple(MODEL, normalizeContext({ systemPrompt: SYSTEM, messages, tools: [TOOL] as any }), { sessionId: SESSION, ...options });
  for await (const _ of stream) { /* drained */ }
  const message = await stream.result();
  messages.push(message);
  return message;
}

/** A conversation with a tool round and three user turns; returns the messages and the last request sent for them. */
async function converse(s: ClaudeService, options: SimpleStreamOptions = {}): Promise<{ messages: Message[]; last: Captured }> {
  const messages: Message[] = [user('Which fruit is on my groceries note?')];
  const first = await ask(s, messages, options);
  assert.equal(first.stopReason, 'toolUse', first.errorMessage);
  const call = first.content.find((c) => c.type === 'toolCall') as any;
  messages.push({ role: 'toolResult', toolCallId: call.id, toolName: 'read_note', content: [{ type: 'text', text: 'mango' }], isError: false, timestamp: Date.now() } as Message);
  assert.equal((await ask(s, messages, options)).stopReason, 'stop');
  messages.push(user('Thanks. And what else did we say?'));
  assert.equal((await ask(s, messages, options)).stopReason, 'stop');
  return { messages, last: api.requests.at(-1)! };
}

type Event = { event: string; [k: string]: any };
const events = (made: ReturnType<typeof install>): Event[] => {
  try { return readFileSync(join(made.paths.traceDir, `${SESSION}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; }
};
/** What the trace decided from event index `from`: decisions, skips and process ends, compact. */
const decided = (made: ReturnType<typeof install>, from: number): string[] => events(made).slice(from)
  .filter((e) => e.event === 'decision' || e.event === 'skip' || e.event === 'process-end')
  .map((e) => e.event === 'decision' ? `${e.decision}${e.resume ? `(${e.resume}${e.nativeMiss ? `,miss=${e.nativeMiss}` : ''})` : ''}`
    : e.event === 'skip' ? `skip:${e.reason}` : `end:${e.cause}`);

const brief = (c: Captured): string => c.body.messages.map((m: any) => `${m.role}:${typeof m.content === 'string' ? m.content.slice(0, 18) : m.content.map((b: any) => b.type === 'text' ? b.text.slice(0, 18) : b.type).join('|')}`).join(' / ');
const HEAD = ['model', 'max_tokens', 'thinking', 'output_config', 'context_management', 'tool_choice', 'temperature'];
/** The request extends `earlier` whole: system, tools, the head fields (model, output limit, thinking) and every message of it. */
function assertExtends(earlier: Captured, later: Captured, label: string) {
  const x = uncached(earlier.body) as any;
  const y = uncached(later.body) as any;
  assert.equal(JSON.stringify(x.system), JSON.stringify(y.system), `${label}: system prompt`);
  assert.equal(JSON.stringify(x.tools ?? []), JSON.stringify(y.tools ?? []), `${label}: tools`);
  for (const k of HEAD) assert.equal(JSON.stringify(x[k]), JSON.stringify(y[k]), `${label}: ${k}`);
  assert.equal(sharedPrefix(earlier, later), earlier.body.messages.length, `${label}: messages\n before: ${brief(earlier)}\n after:  ${brief(later)}`);
}

test('(a) warm: the summary asked through the service continues the warm process, and its request extends the conversation\'s last one whole', async () => {
  const made = install();
  const s = service(made);
  const { messages, last } = await converse(s);
  const mark = events(made).length;
  const from = api.requests.length;

  const summary = await s.continueConversation(SESSION, SUMMARY_REQUEST, { model: { provider: MODEL.provider, id: MODEL.id } });
  assert.equal(summary.text, SUMMARY_TEXT);
  assert.deepEqual(decided(made, mark), ['continued-user-input']);
  const requests = api.requests.slice(from);
  assert.equal(requests.length, 1, 'one request for the summary');
  assertExtends(last, requests[0]!, 'summary request vs the last request of the conversation');
  assert.deepEqual(requests[0]!.body.messages.slice(last.body.messages.length).map((m: any) => m.role), ['assistant', 'user'], 'the conversation, its last answer and one user message');
  assert.ok(JSON.stringify(requests[0]!.body.messages.at(-1)).includes('Do not call any tools'));

  // The conversation goes on in pi without the summary turn (cancelled idle compaction, or any other turn): the process that
  // holds the side turn is closed and the next one resumes Claude Code's transcript before it, natively.
  const mark2 = events(made).length;
  const from2 = api.requests.length;
  messages.push(user('Next real question'));
  assert.equal((await ask(s, messages)).stopReason, 'stop');
  const next = api.requests.slice(from2);
  assert.equal(next.length, 1);
  assert.deepEqual(decided(made, mark2).filter((d) => d !== 'skip:history-prefix-mismatch'), ['end:session-sibling', 'new-process(native)']);
  assertExtends(last, next[0]!, 'the next real request vs the last request before the summary');
  assert.ok(!JSON.stringify(next[0]!.body.messages).includes('IDLE-SUMMARY-TEXT') && !JSON.stringify(next[0]!.body.messages).includes('Do not call any tools'), 'the side turn is not in it');
});

test('(c) gone: after the warm process idles out, the summary resumes Claude Code\'s transcript natively and its request extends the conversation\'s last one whole', async () => {
  const made = install();
  const s = service(made, { idleMs: 400 });
  const { last } = await converse(s);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !events(made).some((e) => e.event === 'process-end' && e.cause === 'idle-timeout')) await new Promise((r) => setTimeout(r, 100));
  assert.ok(events(made).some((e) => e.event === 'process-end' && e.cause === 'idle-timeout'), 'the warm process never idled out');
  await new Promise((r) => setTimeout(r, 1500)); // its transcript is kept when it exits
  const mark = events(made).length;
  const from = api.requests.length;

  const summary = await s.continueConversation(SESSION, SUMMARY_REQUEST);
  assert.equal(summary.text, SUMMARY_TEXT);
  assert.ok(decided(made, mark).includes('new-process(native)'), `not a native resume: ${decided(made, mark).join(' | ')}`);
  const requests = api.requests.slice(from);
  assert.equal(requests.length, 1);
  assertExtends(last, requests[0]!, 'summary request (native resume) vs the last request of the conversation');
});

test('a summary turn that calls a tool is refused, its process is closed, and the conversation goes on natively from where it was', async () => {
  const made = install();
  const s = service(made);
  const { messages, last } = await converse(s);
  summaryReply = 'tool';
  const mark = events(made).length;
  await assert.rejects(s.continueConversation(SESSION, SUMMARY_REQUEST), (e: unknown) => e instanceof ContinuationError && e.reason === 'tool-call');
  summaryReply = 'text';
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !events(made).slice(mark).some((e) => e.event === 'process-end' && e.cause === 'side-turn-tool-call')) await new Promise((r) => setTimeout(r, 100));
  assert.ok(events(made).slice(mark).some((e) => e.event === 'process-end' && e.cause === 'side-turn-tool-call'), 'the process waiting for a tool result was closed');
  await new Promise((r) => setTimeout(r, 1500));
  const mark2 = events(made).length;
  const from = api.requests.length;
  messages.push(user('Next real question'));
  assert.equal((await ask(s, messages)).stopReason, 'stop');
  assert.ok(decided(made, mark2).includes('new-process(native)'), decided(made, mark2).join(' | '));
  assertExtends(last, api.requests[from]!, 'the next real request vs the last request before the summary');
});

test('the options of the last turn travel with the summary request: the same output limit and thinking, so the head of the request does not change', async () => {
  const made = install();
  const s = service(made);
  const { last } = await converse(s, { reasoning: 'medium', maxTokens: 20_000 });
  const from = api.requests.length;
  await s.continueConversation(SESSION, SUMMARY_REQUEST);
  const request = api.requests[from]!;
  assert.ok((last.body as any).thinking, 'the conversation thinks');
  assert.equal(JSON.stringify((request.body as any).thinking), JSON.stringify((last.body as any).thinking));
  assert.equal((request.body as any).max_tokens, (last.body as any).max_tokens);
  assertExtends(last, request, 'summary request with reasoning and an output limit');
});
