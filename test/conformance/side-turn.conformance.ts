// A side turn on a warm process, checked on the real pinned binary against the scripted API (mock-api.ts), no account: a
// request on the conversation that pi does not keep (idle compaction's summary is asked as a continuation of the cached
// conversation) goes into the warm process, which then holds a turn pi's history lacks. The next real turn of pi, without
// it, must retire that process and resume its transcript natively at the last answer pi has, so its request starts with
// the one before the side turn and the prompt cache is read (odd/tasks/idle-compaction.md, T1/S3).
// Run: node --test --test-concurrency=1 test/conformance/side-turn.conformance.ts
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { normalizeContext, type AssistantMessage, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService, type ClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { sharedPrefix, startMockApi, type Captured, type MockApi } from './mock-api.ts';

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'allow', webTools: true, contextWindow: '400k', trace: true };
const MODEL = claudeModel('claude-sonnet-5-5')!;
const SYSTEM = 'You are pi, a coding agent. SIDE-TURN-SYSTEM-MARKER';
const TOOL = { name: 'read_note', description: 'Read a note by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };
const SESSION = 'side';
const SIDE_ASK = 'SIDE-TURN-ASK: write a structured summary of the conversation so far. Do not call any tools.';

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

const lastUser = (body: any): string => JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content ?? '');
function reply(req: Captured) {
  const last = lastUser(req.body);
  if (last.includes('SIDE-TURN-ASK')) return { blocks: [{ type: 'text' as const, text: '## Summary\nSIDE-TURN-SUMMARY-TEXT' }] };
  return { blocks: [{ type: 'text' as const, text: `Answer ${req.body.messages.filter((m: any) => m.role === 'user').length}` }] };
}

const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
async function ask(s: ClaudeService, messages: Message[], options: SimpleStreamOptions = {}, keep = true): Promise<AssistantMessage> {
  const stream = s.streamSimple(MODEL, normalizeContext({ systemPrompt: SYSTEM, messages, tools: [TOOL] as any }), { sessionId: SESSION, ...options });
  for await (const _ of stream) { /* drained */ }
  const message = await stream.result();
  if (keep) messages.push(message);
  return message;
}

test('a warm side turn, then pi\'s next turn without it: the old process ends and the new one resumes natively before the side turn', async (t) => {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  api.reply = reply;
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS });
  services.push(s);

  const messages: Message[] = [user('Hello, first question.')];
  assert.equal((await ask(s, messages)).stopReason, 'stop');
  messages.push(user('Thanks. And a second one?'));
  assert.equal((await ask(s, messages)).stopReason, 'stop');
  const before = api.requests.at(-1)!;

  const side = await ask(s, [...messages, user(SIDE_ASK)], {}, false);
  assert.equal(side.stopReason, 'stop', side.errorMessage);
  assert.ok(JSON.stringify(side.content).includes('SIDE-TURN-SUMMARY-TEXT'));

  // pi went on without the side turn.
  messages.push(user('A third question, as if no summary had been asked.'));
  const from = api.requests.length;
  const next = await ask(s, messages);
  assert.equal(next.stopReason, 'stop', next.errorMessage);
  const requests = api.requests.slice(from);
  assert.equal(requests.length, 1);

  const events: Array<Record<string, any>> = readFileSync(join(made.paths.traceDir, `${SESSION}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const decisions = events.filter((e) => e.event === 'decision').map((e) => [e.decision, e.resume, e.nativeMiss]);
  t.diagnostic(`decisions: ${JSON.stringify(decisions)}`);
  assert.deepEqual(decisions, [
    ['new-process', 'rebuilt', 'none-saved'], ['continued-user-input', undefined, undefined], ['continued-user-input', undefined, undefined], ['new-process', 'native', undefined]]);
  assert.deepEqual(events.filter((e) => e.event === 'skip').map((e) => e.reason), ['history-prefix-mismatch']);
  assert.deepEqual(events.filter((e) => e.event === 'process-end').map((e) => e.cause), ['session-sibling']);

  // The request is the one before the side turn, plus the answer and the new message: the cache it wrote is read.
  const after = requests[0]!;
  assert.equal(sharedPrefix(before, after), before.body.messages.length, 'the request starts with the one before the side turn');
  assert.ok(!JSON.stringify(after.body.messages).includes('SIDE-TURN'), 'nothing of the side turn is resumed');
});
