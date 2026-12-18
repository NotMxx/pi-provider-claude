// A tool call whose string argument holds the text backslash-u-2060, on the real pinned binary against the scripted API.
// Claude Code 2.1.347 and 2.1.348 rewrite a tool_use's input after the API sent it: inside a string value, the six characters
// backslash-u-2060 become the character U+2060 (and the same for code points from U+00A0 up). The MCP tools/call it then sends
// to pi's server carries the rewritten arguments, which are not the ones pi parsed from the stream and ran the tool with, so
// matching a call by name and arguments refused it ("pi has no pending call <tool> with these arguments") although pi had run
// the tool. The provider now matches a call by the tool_use id Claude Code names in the call's `_meta` (ClaudeProcess,
// TOOL_USE_ID = 'claudecode/toolUseId'), and keeps the name-and-arguments match for a call without it (a fallback this case
// does not exercise: here the arguments differ, so only the id can match). Claude Code 2.1.352 no longer rewrites: the history it
// sends back holds the text as the API sent it. The id match stays: it is harmless there and still needed by any pin that rewrites.
//
// This case would be red if a Claude Code update dropped `_meta`: the fallback would then refuse the rewritten call. The
// provider's API does not expose the call's `_meta`, so the proof that it still arrives is the result: the call is answered with
// pi's tool result, which with the arguments differing only the id can pair. A third check pins the rewrite itself, so that a
// pin that starts rewriting again is noticed.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { normalizeContext, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService, type ClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { startMockApi, type Captured, type MockApi, type Reply } from './mock-api.ts';

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'allow', webTools: true, contextWindow: '400k' };
const MODEL = claudeModel('claude-sonnet-5-5')!;
const SYSTEM = 'You are pi, a coding agent. TOOL-USE-ID-SYSTEM-MARKER';
const TOOL = { name: 'read_note', description: 'Read a note by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };
const TOOL_USE = 'toolu_uid_pi';
const PI_RESULT = 'mango-from-pi';
const DONE = 'Answered by id.';

/** The text backslash-u-2060: one backslash, then u2060. Built in code so that no escaping can turn it into the character. */
const TEXT = `${String.fromCharCode(92)}u2060`;
/** The character the text becomes in Claude Code's rewrite. */
const CHARACTER = String.fromCharCode(0x2060);
const NAME = `note${TEXT}end`;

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

/** The API answers with the call (the mock encodes the backslash as `\\`, so the decoded string has one), then, after the result, with text. */
const reply = (req: Captured): Reply => lastUser(req.body).includes('tool_result')
  ? { blocks: [{ type: 'text', text: DONE }] }
  : { blocks: [{ type: 'tool_use', id: TOOL_USE, name: 'mcp__pi__read_note', input: { name: NAME } }] };

/** One turn as pi's agent loop runs it, with a limit so that a hang is a failure and not a stuck run. */
async function turn(s: ClaudeService, messages: Message[]): Promise<AssistantMessage> {
  const stream = s.streamSimple(MODEL, normalizeContext({ systemPrompt: SYSTEM, messages, tools: [TOOL] as any }), { sessionId: 'tool-use-id', signal: AbortSignal.timeout(30_000) });
  for await (const _ of stream) { /* drained */ }
  const message = await stream.result();
  messages.push(message);
  return message;
}

test('a call whose argument holds the text backslash-u-2060: pi gets the text as the API sent it, its result answers the call (matched by tool_use id), and Claude Code sends the same text back in the history', async (t) => {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS });
  services.push(s);
  api.reply = reply;
  const from = api.requests.length;
  const messages: Message[] = [{ role: 'user', content: 'Read the note', timestamp: Date.now() }];

  const call = await turn(s, messages);
  assert.equal(call.stopReason, 'toolUse', call.errorMessage);
  const calls = call.content.filter((c) => c.type === 'toolCall');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, 'read_note');
  // 1. pi's arguments are the API's: the text, one backslash and u2060, not the character.
  const args = (calls[0] as any).arguments;
  assert.deepEqual(args, { name: NAME });
  assert.equal(args.name.length, 'note'.length + 6 + 'end'.length);
  assert.ok(!args.name.includes(CHARACTER), 'pi got the rewritten character');

  messages.push({ role: 'toolResult', toolCallId: calls[0]!.id, toolName: 'read_note', content: [{ type: 'text', text: PI_RESULT }], isError: false, timestamp: Date.now() } as Message);
  const answer = await turn(s, messages);
  // 2. pi's result answers the call: no "pi has no pending call", and the tool_result Claude Code sends to the API is pi's.
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  assert.deepEqual(answer.content, [{ type: 'text', text: DONE }]);
  const requests = api.requests.slice(from);
  assert.equal(requests.length, 2, 'the turn made another request than the one after the result');
  const next = requests[1]!.body.messages;
  const results = next.at(-1).content;
  assert.equal(results.length, 1);
  assert.equal(results[0].type, 'tool_result');
  assert.equal(results[0].tool_use_id, TOOL_USE);
  assert.notEqual(results[0].is_error, true, JSON.stringify(results[0]));
  assert.match(JSON.stringify(results[0].content), new RegExp(PI_RESULT));
  assert.doesNotMatch(JSON.stringify(results[0].content), /no pending call/);

  // 3. Since 2.1.352 the tool_use input in the history Claude Code sends back is the API's text; 2.1.347 and 2.1.348 put the character there.
  const use = next.at(-2).content.find((b: any) => b.type === 'tool_use');
  assert.equal(use.id, TOOL_USE);
  t.diagnostic(`tool_use input Claude Code sent back: ${JSON.stringify(use.input)} (codes ${[...use.input.name].map((c: string) => c.codePointAt(0)!.toString(16)).join(' ')})`);
  assert.deepEqual(use.input, { name: NAME }, 'Claude Code rewrites the text again: only the tool_use id can match the call (pin changed)');
});
