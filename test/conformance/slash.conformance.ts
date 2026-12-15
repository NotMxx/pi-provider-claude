// Messages that start with "/" on the real pinned binary (release-gaps T5/S7). Claude Code 2.1.346 reads the LAST content block
// of a user message: when it is a text that starts with the name of one of its commands (/help, /compact, /context, /clear) it
// answers itself with a synthetic message and no request to the API; a name it does not know (/foo) reaches the model with a
// `<system-reminder>` of its own in front, and a text such as "/home/max/file.txt" reaches the model with its block rewritten (a
// plain string, keys in another order) when it is alone. A block after the text, even a blank one, keeps the message from being
// read as a command, and Claude Code drops a blank text block before the request, so the model reads exactly the user's text.
// The extension adds that blank block (ClaudeProcess.send); these cases pin both halves on the binary, and that the history
// of such a message replays byte for byte on the next process (warm, natively resumed, and rebuilt from pi's transcript).
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { normalizeContext, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService, type ClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { startMockApi, type Captured, type MockApi } from './mock-api.ts';
import { start, turn as readTurn, type Started } from './native.ts';

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'allow', webTools: true, contextWindow: '400k' };
const MODEL = claudeModel('claude-sonnet-5-5')!;
const SYSTEM = 'You are pi, a coding agent. SLASH-SYSTEM-MARKER';
const PROBES = ['/help', '/compact keep the tests', '/foo', '/home/max/file.txt', ' /help', '/', '/context', '/clear'];

let api: MockApi;
let binary: string;
const roots: string[] = [];
const services: ClaudeService[] = [];
const processes: Started[] = [];

before(async () => {
  binary = await pinnedBinary();
  sealNetwork();
  api = await startMockApi();
});
after(async () => {
  await Promise.all(processes.map((p) => p.proc.stop()));
  await Promise.all(services.map((s) => s.close()));
  await api?.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const lastUser = (req: Captured) => req.body.messages.findLast((m: any) => m.role === 'user')?.content;
const block = (text: string) => ({ type: 'text', text });

async function open(): Promise<Started> {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  const p = await start(made, join(made.root, 'work'));
  processes.push(p);
  assert.equal(p.refused, undefined, p.refused);
  return p;
}

/** What Claude Code did with one user message written as is: the requests it made and its result. */
async function ask(content: unknown, escaped: boolean): Promise<{ requests: Captured[]; result: any }> {
  const p = await open();
  const from = api.requests.length;
  if (escaped) p.proc.send(content as unknown[]);
  else (p.proc as any).write({ type: 'user', message: { role: 'user', content } });
  assert.equal(await readTurn(p), 'result');
  return { requests: api.requests.slice(from), result: p.log.at(-1) };
}

// The half of the escape that is Claude Code's: without it these are answered as commands.
for (const t of ['/help', '/compact keep the tests', '/context', '/clear']) {
  test(`written as is (a text block, a plain string), "${t}" is answered by Claude Code itself with no request to the API`, async () => {
    for (const content of [[block(t)], t]) {
      const { requests, result } = await ask(content, false);
      assert.equal(requests.length, 0, `${JSON.stringify(content)} reached the API`);
      assert.equal(result.num_turns, 0);
      assert.match(result.result, new RegExp(`^${t.split(' ')[0]} isn't available in this environment`));
    }
  });
}

test('only the last block is read: a command name in a block that is not the last reaches the API, and one after other blocks does not', async () => {
  const first = await ask([block('/help'), block('then')], false);
  assert.deepEqual(lastUser(first.requests[0]!), [block('/help'), block('then')]);
  const last = await ask([block('before'), block('/help')], false);
  assert.equal(last.requests.length, 0);
});

// The escape: every message reaches the API as exactly the user's text, as one block.
for (const t of PROBES) {
  test(`through the extension's own send, "${t}" reaches the API as exactly the user's text, one text block, with no note of Claude Code's`, async () => {
    const { requests, result } = await ask([block(t)], true);
    assert.equal(requests.length, 1, `Claude Code answered ${JSON.stringify(t)} itself: ${result.result}`);
    assert.equal(JSON.stringify(lastUser(requests[0]!)), JSON.stringify([block(t)]));
    assert.equal(result.num_turns, 1);
    assert.equal(result.result, 'OK');
  });
}

test('through send, a message that does not start with "/" is sent as before (no extra block), and one with other blocks first keeps them', async () => {
  const plain = await ask([block('plain')], true);
  assert.equal(JSON.stringify(lastUser(plain.requests[0]!)), JSON.stringify([block('plain')]));
  const several = await ask([block('<system-reminder>\nnote\n</system-reminder>'), block('/help')], true);
  assert.equal(several.requests.length, 1);
  assert.equal(JSON.stringify(lastUser(several.requests[0]!)), JSON.stringify([block('<system-reminder>\nnote\n</system-reminder>'), block('/help')]));
});

// The service: the history of such a message is what the next process replays.
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
function service(made = fakeInstall(binary, api.url)): { s: ClaudeService; made: ReturnType<typeof fakeInstall> } {
  roots.push(made.root);
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS });
  services.push(s);
  return { s, made };
}
async function step(s: ClaudeService, messages: Message[]): Promise<AssistantMessage> {
  const stream = s.streamSimple(MODEL, normalizeContext({ systemPrompt: SYSTEM, messages, tools: [] }), { sessionId: 'slash', signal: AbortSignal.timeout(30_000) });
  for await (const _ of stream) { /* drained */ }
  const message = await stream.result();
  messages.push(message);
  return message;
}
/** The user message of a request that holds `text`, as JSON. */
const holding = (req: Captured, text: string): string | undefined => req.body.messages.filter((m: any) => m.role === 'user').map((m: any) => JSON.stringify(m)).find((m: string) => m.includes(JSON.stringify(text).slice(1, -1)));

for (const t of ['/help', '/foo', '/home/max/file.txt']) {
  test(`the service, "${t}": the model reads it, and the next request (warm, resumed natively, rebuilt) replays that message exactly as the first sent it`, async () => {
    api.reply = (req) => ({ blocks: [{ type: 'text', text: `Seen ${req.body.messages.filter((m: any) => m.role === 'user').length}` }] });
    const from = api.requests.length;
    const { s, made } = service();
    const messages: Message[] = [user(t)];
    const first = await step(s, messages);
    assert.equal(first.stopReason, 'stop', first.errorMessage);
    assert.match(JSON.stringify(first.content), /Seen/, 'pi did not get the model\'s answer');
    const sent = holding(api.requests[from]!, t);
    assert.equal(sent, JSON.stringify({ role: 'user', content: [block(t)] }).replace(/"cache_control":\{[^}]*\},?/, ''), `the model did not read exactly ${JSON.stringify(t)}`);
    const strip = (m: string | undefined) => m?.replace(/,"cache_control":\{[^}]*\}/, '');

    // Warm: another message (also a "/"), the same process.
    messages.push(user('/compact keep the tests'));
    await step(s, messages);
    assert.equal(strip(holding(api.requests[from + 1]!, t)), strip(sent), 'the warm process replays it differently');
    assert.equal(JSON.stringify(lastUser(api.requests[from + 1]!).map((b: any) => b.text ?? b)), JSON.stringify(['/compact keep the tests']));

    // pi started again: the next process resumes Claude Code's own transcript natively.
    await s.close();
    messages.push(user('/context'));
    await step(service(made).s, messages);
    assert.equal(strip(holding(api.requests[from + 2]!, t)), strip(sent), 'the natively resumed process replays it differently');
    assert.equal(JSON.stringify(lastUser(api.requests[from + 2]!).map((b: any) => b.text ?? b)), JSON.stringify(['/context']));

    // A fresh data folder: nothing to resume, the history is rebuilt from pi's messages.
    messages.push(user('/clear'));
    await step(service().s, messages);
    const rebuilt = api.requests[from + 3]!;
    assert.equal(strip(holding(rebuilt, t)), strip(sent), 'the rebuilt history replays it differently');
    assert.equal(JSON.stringify(lastUser(rebuilt).map((b: any) => b.text ?? b)), JSON.stringify(['/clear']));
    assert.equal(api.requests.length - from, 4, 'a message was answered as a command, or asked twice');
  });
}

// A message that comes with the results of a tool call is sent while Claude Code waits for its tool and goes into the request that
// carries the results, wrapped in a sentence of Claude Code's own (see claude-code.conformance.ts): it must be read as text there too.
test('the service, a "/help" message that comes with a tool result reaches the model beside the result (inside the wrapper Claude Code adds), not answered as a command', async () => {
  const tool = { name: 'read_note', description: 'Read a note by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };
  api.reply = (req) => JSON.stringify(req.body.messages).includes('tool_result')
    ? { blocks: [{ type: 'text', text: 'Both read.' }] }
    : { blocks: [{ type: 'tool_use', id: 'toolu_slash_note', name: 'mcp__pi__read_note', input: { name: 'groceries' } }] };
  const from = api.requests.length;
  const { s } = service();
  const messages: Message[] = [user('Read my note')];
  const run = async () => {
    const stream = s.streamSimple(MODEL, normalizeContext({ systemPrompt: SYSTEM, messages, tools: [tool] as any }), { sessionId: 'slash-tool', signal: AbortSignal.timeout(30_000) });
    for await (const _ of stream) { /* drained */ }
    const message = await stream.result();
    messages.push(message);
    return message;
  };
  const call = await run();
  assert.equal(call.stopReason, 'toolUse', call.errorMessage);
  const id = (call.content.find((c) => c.type === 'toolCall') as { id: string }).id;
  messages.push({ role: 'toolResult', toolCallId: id, toolName: 'read_note', content: [{ type: 'text', text: 'mango' }], isError: false, timestamp: Date.now() } as Message, user('/help'));
  const answer = await run();
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(api.requests.length - from, 2, 'the message was answered as a turn of its own, or as a command');
  const last = api.requests[from + 1]!.body.messages.at(-1);
  assert.equal(last.role, 'user');
  assert.deepEqual(answer.content, [{ type: 'text', text: 'Both read.' }]);
  assert.match(JSON.stringify(last.content.filter((b: any) => b.type === 'text')), /The user sent a new message while you were working:\\n\/help\\n/);
  assert.ok(last.content.some((b: any) => b.type === 'tool_result' && b.tool_use_id === 'toolu_slash_note'));
});
