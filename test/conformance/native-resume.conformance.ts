// Claude Code's native resume at a message, checked on the real pinned binary against the scripted API (mock-api.ts), no
// account: a process A talks, its transcript is kept, A stops, and a process B starts with
// `--resume <A's session> --fork-session --resume-session-at <entry id>` and takes new live input. The question
// (odd/tasks/cache-junction.md, T4/S5) is whether B's first request starts with A's last request, so that the API reads the
// prompt cache A wrote instead of writing it again.
//
// The extension's own ClaudeProcess drives the binary (native.ts), with the resume flags added by a wrapper script;
// nothing in src/ knows about native resume yet. Cases here that pass pin what a later implementation relies on; a case
// named "known gap" pins something Claude Code does that costs cache, and fails once Claude Code stops doing it.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { sharedPrefix, startMockApi, uncached, type Captured, type MockApi } from './mock-api.ts';
import { end, READ_NOTE, refusal, resume, start, turn, type Saved, type Started } from './native.ts';

const TOOL_ID = 'toolu_native_1';
const SYNTHETIC = 'No response requested.';

let api: MockApi;
let binary: string;
const roots: string[] = [];
const started: Started[] = [];

before(async () => {
  binary = await pinnedBinary();
  sealNetwork();
  api = await startMockApi();
});
after(async () => {
  await Promise.all(started.map((p) => p.proc.stop()));
  await api?.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const lastUser = (body: any): string => JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content ?? '');
/** "Think about it" answers with a thinking block, a text block and a tool call; "Which fruit" calls the tool (again, when asked again); anything after a tool result is answered; the rest gets an answer numbered by the user messages so far (the same in every process). */
function reply(req: Captured) {
  const last = lastUser(req.body);
  if (last.includes('tool_result')) return { blocks: [{ type: 'text' as const, text: 'The note has mango.' }] };
  if (last.includes('Think about it')) return { blocks: [{ type: 'thinking' as const, thinking: 'Let me look.', signature: 'SIG-NATIVE' }, { type: 'text' as const, text: 'Considered.' }, { type: 'tool_use' as const, id: TOOL_ID, name: 'mcp__pi__read_note', input: { name: 'groceries' } }] };
  if (last.includes('Think about it')) return { blocks: [{ type: 'thinking' as const, thinking: 'Let me look.', signature: 'SIG-NATIVE' }, { type: 'text' as const, text: 'Considered.' }, { type: 'tool_use' as const, id: TOOL_ID, name: 'mcp__pi__read_note', input: { name: 'groceries' } }] };
  if (last.includes('Which fruit')) return { blocks: [{ type: 'tool_use' as const, id: TOOL_ID, name: 'mcp__pi__read_note', input: { name: 'groceries' } }] };
  return { blocks: [{ type: 'text' as const, text: `Answer ${req.body.messages.filter((m: any) => m.role === 'user').length}` }] };
}

/** A fresh install, its one working folder (Claude Code's environment note names it, so a resume keeps it), and the reply. */
function setup() {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  api.reply = reply;
  return { made, cwd: join(made.root, 'work') };
}

async function open(made: ReturnType<typeof setup>['made'], cwd: string): Promise<Started> {
  const p = await start(made, cwd);
  started.push(p);
  assert.equal(p.refused, undefined, p.refused);
  return p;
}
async function resumed(made: ReturnType<typeof setup>['made'], cwd: string, saved: Pick<Saved, 'id' | 'at'>, at = saved.at, options: Parameters<typeof resume>[4] = {}): Promise<Started> {
  const p = await resume(made, cwd, saved, at, options);
  started.push(p);
  return p;
}

const text = (t: string) => [{ type: 'text', text: t }];
async function say(p: Started, t: string) {
  p.proc.send(text(t));
  assert.equal(await turn(p), 'result', `the turn "${t}" did not end in a result`);
}
const since = (from: number): Captured[] => api.requests.slice(from);
/** The index of the assistant message that reads exactly like Claude Code's own placeholder, or -1. */
const syntheticAt = (body: any): number => body.messages.findIndex((m: any) => m.role === 'assistant' && JSON.stringify(m.content).includes(SYNTHETIC));
const brief = (c: Captured): string => c.body.messages.map((m: any) => `${m.role}:${typeof m.content === 'string' ? m.content.slice(0, 20) : m.content.map((b: any) => b.text?.slice(0, 20) ?? b.type).join('|')}`).join(' / ');
/** What the cache key holds besides the system prompt and the tools (which `sharedPrefix` compares): model and thinking settings. */
const head = (c: Captured): string => JSON.stringify(['model', 'max_tokens', 'thinking', 'output_config', 'context_management'].map((k) => (uncached(c.body) as any)[k]));
const tail = (c: Captured, from: number): string[] => (uncached(c.body) as any).messages.slice(from).map((m: any) => `${m.role}:${JSON.stringify(m.content)}`);

/** B's first request starts with the whole of `earlier`, the system prompt, the tools and the model settings too. */
function assertExtends(t: { diagnostic(m: string): void }, earlier: Captured, later: Captured, label: string) {
  const shared = sharedPrefix(earlier, later);
  t.diagnostic(`${label}: shares ${shared} of ${earlier.body.messages.length} messages (the later request has ${later.body.messages.length})`);
  assert.equal(shared, earlier.body.messages.length, `${label}: the request shares ${shared} of ${earlier.body.messages.length} leading messages (-1: the system prompt or the tools differ)\n  before: ${brief(earlier)}\n  after:  ${brief(later)}`);
  assert.equal(head(later), head(earlier), `${label}: the model settings differ`);
}

// (a) A native resume sends the previous process's last request whole, then its answer and the new message.
test('(a) a resume cut at the last answer sends the previous process\'s last request, its answer and the new message; the id is the transcript entry\'s uuid, which stream-json shows', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hello');
  await say(a, 'Second');
  const aLast = api.requests.at(-1)!;
  const saved = await end(made, a);

  // The id: the `uuid` of the assistant event of stream-json, which is the transcript entry's `uuid`, not the API's `message.id`.
  const event = a.log.findLast((e) => e.type === 'assistant');
  const entry = saved.entries.find((e) => e.uuid === saved.at);
  assert.equal(entry?.type, 'assistant');
  assert.equal(entry.message.id, event.message.id);
  assert.notEqual(saved.at, event.message.id);

  const from = api.requests.length;
  const b = await resumed(made, cwd, saved);
  assert.equal(b.refused, undefined, b.refused);
  b.proc.send(text('Third'));
  assert.equal(await turn(b), 'result');
  const requests = since(from);
  assert.equal(requests.length, 1, `B sent ${requests.length} requests`);
  const [req] = requests;
  assertExtends(t, aLast, req!, 'B after A');
  // After A's messages: A's answer as A wrote it, and the new live message, as it is (nothing wrapped around it).
  assert.deepEqual(tail(req!, aLast.body.messages.length), [`assistant:${JSON.stringify(text('Answer 2'))}`, `user:${JSON.stringify([{ type: 'text', text: 'Third' }])}`]);
  assert.equal(syntheticAt(req!.body), -1, 'a synthetic assistant message was added');

  // The next process resumes B's own transcript the same way: every generation extends the one before.
  const bSaved = await end(made, b);
  const c = await resumed(made, cwd, bSaved);
  assert.equal(c.refused, undefined, c.refused);
  const before = api.requests.length;
  c.proc.send(text('Fourth'));
  assert.equal(await turn(c), 'result');
  assertExtends(t, req!, since(before)[0]!, 'C after B');
});

// KNOWN GAP (Claude Code 2.1.346): the same one a warm process has (SECOND_REQUEST_PREFIX in the other conformance file).
// Claude Code sends its environment message as a list of blocks in a process's first request and as a string after, so a
// resume cut after a process's first answer shares only the first message with that request; one cut after a later answer
// shares it all. The extension would pay this once per conversation (the first process's first request), not once per resume.
test('a resume cut after a process\'s first answer shares only the first message with that request (known gap)', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hello');
  const aFirst = api.requests.at(-1)!;
  const saved = await end(made, a);
  const from = api.requests.length;
  const b = await resumed(made, cwd, saved);
  b.proc.send(text('Second'));
  assert.equal(await turn(b), 'result');
  const shared = sharedPrefix(aFirst, since(from)[0]!);
  t.diagnostic(`shares ${shared} of ${aFirst.body.messages.length} messages with A's first request`);
  assert.equal(shared, 1, `Claude Code now shares ${shared} of ${aFirst.body.messages.length} messages: it sends the environment message the same way in a first request; remove this case and the allowance for it`);
});

// What a cut keeps: everything up to and including the entry named, nothing after it.
test('the cut is inclusive and drops every later entry; cut at a user message, the live text joins it and no synthetic reply is added', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hello');
  await say(a, 'Second');
  const aLast = api.requests.at(-1)!;
  const saved = await end(made, a);
  const answersOf = saved.entries.filter((e) => e.type === 'assistant');
  const users = saved.entries.filter((e) => e.type === 'user');
  t.diagnostic(`transcript entry types: ${saved.entries.map((e) => e.type + (e.attachment ? `:${e.attachment.type}` : '')).join(' ')}`);
  assert.equal(answersOf.length, 2);

  // At the first answer: the second question and its answer are gone, the new message follows the first answer.
  let from = api.requests.length;
  let b = await resumed(made, cwd, saved, answersOf[0].uuid);
  b.proc.send(text('Third'));
  assert.equal(await turn(b), 'result');
  let req = since(from)[0]!;
  assert.equal(req.body.messages.length, 4, brief(req));
  assert.ok(!JSON.stringify(req.body.messages).includes('Second') && !JSON.stringify(req.body.messages).includes('Answer 2'), `entries after the cut are still there: ${brief(req)}`);
  assert.equal(sharedPrefix(aLast, req), 3, 'the first three messages are the same as A\'s: both questions\' common start');

  // At a user message: that message is kept, the live message joins it as one user message, and no assistant is added.
  from = api.requests.length;
  b = await resumed(made, cwd, saved, users[1].uuid);
  b.proc.send(text('Third'));
  assert.equal(await turn(b), 'result');
  req = since(from)[0]!;
  assert.equal(syntheticAt(req.body), -1, `a synthetic reply was added after the user message: ${brief(req)}`);
  assert.equal(sharedPrefix(aLast, req), 3);
  // Claude Code joins them with a line break after the kept message's text.
  assert.deepEqual(req.body.messages.at(-1).content.map((c: any) => c.text.trim()), ['Second', 'Third'], brief(req));
  assert.equal(req.body.messages.length, aLast.body.messages.length, 'the live text should be in the same user message');
});

// (b) A process that waited for a tool: B takes the tool result as its live stream-json message.
test('(b) a resume cut at the answer that called a tool takes the tool result as a live user message: the previous request is kept, nothing is made up', async (t) => {
  const { made, cwd } = setup();
  // The reference: the same conversation on a warm process that gets the result through the MCP call.
  const warm = await open(made, cwd);
  await say(warm, 'Hi there');
  warm.proc.send(text('Which fruit is on my groceries note?'));
  assert.equal(await turn(warm), 'tool');
  warm.proc.awaiting = [{ id: TOOL_ID, name: 'read_note', args: { name: 'groceries' } }];
  warm.proc.deliver(new Map([[TOOL_ID, { content: [{ type: 'text', text: 'mango' }] }]]));
  assert.equal(await turn(warm), 'result');
  const warmResult = api.requests.at(-1)!;
  await warm.proc.stop();

  const a = await open(made, cwd);
  await say(a, 'Hi there');
  a.proc.send(text('Which fruit is on my groceries note?'));
  assert.equal(await turn(a), 'tool');
  const aLast = api.requests.at(-1)!;
  // A stops while its tool call waits; the answer's entry is on disk by then (`end` waits for it).
  const saved = await end(made, a);
  assert.equal(saved.entries.find((e) => e.uuid === saved.at).message.content.at(-1).type, 'tool_use');

  // The tool result alone.
  let from = api.requests.length;
  const b = await resumed(made, cwd, saved);
  assert.equal(b.refused, undefined, b.refused);
  b.proc.send([{ type: 'tool_result', tool_use_id: TOOL_ID, content: [{ type: 'text', text: 'mango' }] }]);
  assert.equal(await turn(b), 'result');
  const req = since(from);
  assert.equal(req.length, 1, `B sent ${req.length} requests`);
  assertExtends(t, aLast, req[0]!, 'B after A');
  assert.equal(syntheticAt(req[0]!.body), -1, 'a synthetic reply was added');
  assert.equal(req[0]!.body.messages.at(-2).role, 'assistant');
  assert.equal(req[0]!.body.messages.at(-2).content.at(-1).id, TOOL_ID);
  // It is the request the warm process sent when its tool call was answered, message for message.
  assert.deepEqual(uncached(req[0]!.body.messages), uncached(warmResult.body.messages), 'B\'s request differs from the warm process\'s');
  // ... and the answer is the process's: the tool result was understood.
  assert.equal(b.log.findLast((e) => e.type === 'assistant').message.content[0].text, 'The note has mango.');

  // The tool result with a user message after it: one live message, in order, the text as it is.
  from = api.requests.length;
  const b2 = await resumed(made, cwd, saved);
  b2.proc.send([{ type: 'tool_result', tool_use_id: TOOL_ID, content: [{ type: 'text', text: 'mango' }] }, { type: 'text', text: 'Also: be brief.' }]);
  assert.equal(await turn(b2), 'result');
  const withText = since(from);
  assert.equal(withText.length, 1, `B sent ${withText.length} requests`);
  assertExtends(t, aLast, withText[0]!, 'B with a message after the result');
  assert.deepEqual(uncached(withText[0]!.body.messages.at(-1).content), [{ type: 'tool_result', tool_use_id: TOOL_ID, content: [{ type: 'text', text: 'mango' }] }, { type: 'text', text: 'Also: be brief.' }]);
});

// (b, the other way) Cut before the tool call and let the model ask again: costs one answer, keeps the prefix, no filler either.
test('(b) a resume cut at the question and started with the empty trigger repeats A\'s last request: the model asks for the tool again', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hi there');
  a.proc.send(text('Which fruit is on my groceries note?'));
  assert.equal(await turn(a), 'tool');
  const aLast = api.requests.at(-1)!;
  const saved = await end(made, a);
  const question = saved.entries.findLast((e) => e.type === 'user' && JSON.stringify(e.message.content).includes('Which fruit'));
  assert.ok(question, 'the question is not in the transcript');
  const from = api.requests.length;
  const b = await resumed(made, cwd, saved, question.uuid);
  b.proc.send([]);
  assert.equal(await turn(b), 'tool');
  const req = since(from);
  assert.equal(req.length, 1);
  assertExtends(t, aLast, req[0]!, 'B after A');
  assert.equal(req[0]!.body.messages.length, aLast.body.messages.length, `B's request has more messages than A's: ${brief(req[0]!)}`);
  assert.equal(syntheticAt(req[0]!.body), -1);
});

// An answer of several blocks is several entries of the transcript (and several assistant events), one per block, each with
// its own uuid and the same message.id: the cut must name the LAST one, or the answer is cut in the middle.
test('an answer of several blocks is several entries: cut at the last one it is whole, thinking signature included; cut at an earlier one it is not', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hello');
  a.proc.send(text('Think about it'));
  assert.equal(await turn(a), 'tool');
  const aLast = api.requests.at(-1)!;
  const events = a.log.filter((e) => e.type === 'assistant').slice(-3);
  assert.deepEqual(events.map((e) => e.message.content.map((c: any) => c.type)), [['thinking'], ['text'], ['tool_use']]);
  assert.equal(new Set(events.map((e) => e.message.id)).size, 1, 'the blocks are not one API message');
  assert.equal(new Set(events.map((e) => e.uuid)).size, 3, 'the blocks share a uuid');
  const saved = await end(made, a);
  assert.equal(saved.at, events[2].uuid, 'the last event is not the answer\'s last entry');
  const result = [{ type: 'tool_result', tool_use_id: TOOL_ID, content: [{ type: 'text', text: 'mango' }] }];

  const from = api.requests.length;
  const b = await resumed(made, cwd, saved);
  b.proc.send(result);
  assert.equal(await turn(b), 'result');
  const whole = since(from)[0]!;
  assertExtends(t, aLast, whole, 'cut at the last block');
  const answer = whole.body.messages.at(-2);
  assert.deepEqual(answer.content.map((c: any) => c.type), ['thinking', 'text', 'tool_use']);
  assert.equal(answer.content[0].signature, 'SIG-NATIVE', 'the thinking block lost its signature');

  // Cut at the text block: the tool call is gone, so the result has nothing to answer and Claude Code drops it.
  const mid = await resumed(made, cwd, saved, events[1].uuid);
  const before = api.requests.length;
  mid.proc.send(result);
  assert.equal(await turn(mid), 'result');
  const cut = since(before)[0]!;
  t.diagnostic(`cut at the text block: ${brief(cut)}`);
  assert.ok(!JSON.stringify(cut.body.messages).includes('tool_use'), 'the tool call survived a cut before it');
});

// (c) A's history has tool results followed by a user message (the T2 path): Claude Code wraps the message into the request
// that carries the results, and a process that resumes the transcript keeps that request as it was sent.
test('(c) a resume cut at the answer after tool results and a user message keeps that request, wrapper included', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hi there');
  a.proc.send(text('Which fruit is on my groceries note?'));
  assert.equal(await turn(a), 'tool');
  // The message goes in while Claude Code waits for its tool, then the result is delivered (what the provider does).
  a.proc.send(text('Also: be brief.'));
  a.proc.awaiting = [{ id: TOOL_ID, name: 'read_note', args: { name: 'groceries' } }];
  a.proc.deliver(new Map([[TOOL_ID, { content: [{ type: 'text', text: 'mango' }] }]]));
  assert.equal(await turn(a), 'result');
  const aLast = api.requests.at(-1)!;
  const carried = aLast.body.messages.at(-1);
  assert.ok(carried.content.some((c: any) => c.type === 'tool_result') && JSON.stringify(carried.content).includes('Also: be brief.'), `the message is not in the request that carries the result: ${brief(aLast)}`);
  const saved = await end(made, a);

  const from = api.requests.length;
  const b = await resumed(made, cwd, saved);
  assert.equal(b.refused, undefined, b.refused);
  b.proc.send(text('Thanks.'));
  assert.equal(await turn(b), 'result');
  const req = since(from);
  assert.equal(req.length, 1, `B sent ${req.length} requests`);
  assertExtends(t, aLast, req[0]!, 'B after A (tool results and a message)');
  assert.deepEqual(tail(req[0]!, aLast.body.messages.length), [`assistant:${JSON.stringify(text('The note has mango.'))}`, `user:${JSON.stringify([{ type: 'text', text: 'Thanks.' }])}`]);
  assert.equal(syntheticAt(req[0]!.body), -1);
});

// (d) Forks of one session are independent.
test('(d) two forks of the same session, at the same time, share A\'s prefix and do not see each other; the session they resume is left as it was', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hello');
  await say(a, 'Second');
  const aLast = api.requests.at(-1)!;
  const saved = await end(made, a);

  const from = api.requests.length;
  const [b1, b2] = await Promise.all([resumed(made, cwd, saved), resumed(made, cwd, saved)]);
  assert.equal(b1.refused, undefined, b1.refused);
  assert.equal(b2.refused, undefined, b2.refused);
  assert.notEqual(b1.proc.sessionId, b2.proc.sessionId);
  b1.proc.send(text('Fork ONE'));
  b2.proc.send(text('Fork TWO'));
  assert.deepEqual(await Promise.all([turn(b1), turn(b2)]), ['result', 'result']);
  const requests = since(from);
  assert.equal(requests.length, 2);
  for (const [name, own, other] of [['ONE', 'Fork ONE', 'Fork TWO'], ['TWO', 'Fork TWO', 'Fork ONE']] as const) {
    const req = requests.find((r) => JSON.stringify(r.body.messages).includes(own))!;
    assert.ok(req, `no request carries "${own}"`);
    assertExtends(t, aLast, req, `fork ${name}`);
    assert.ok(!JSON.stringify(req.body.messages).includes(other), `fork ${name} sees the other fork's message`);
  }
  // The transcript they resumed is byte for byte what it was, and a fork started after them still gets the prefix.
  assert.equal(readFileSync(saved.file, 'utf8'), saved.text, 'a fork changed the session it resumed');
  const before = api.requests.length;
  const c = await resumed(made, cwd, saved);
  c.proc.send(text('Fork THREE'));
  assert.equal(await turn(c), 'result');
  const third = since(before)[0]!;
  assertExtends(t, aLast, third, 'a fork after the others');
  assert.ok(!/Fork (ONE|TWO)/.test(JSON.stringify(third.body.messages)), 'the later fork sees an earlier fork\'s message');
  // Each fork records its own session; they are removed with their processes, the resumed one stays.
  assert.ok(b1.proc.transcript().includes('Fork ONE') && !b1.proc.transcript().includes('Fork TWO'));
  assert.ok(b2.proc.transcript().includes('Fork TWO') && !b2.proc.transcript().includes('Fork ONE'));
});

// (e) What a resume that cannot find its message does.
test('(e) a resume at a message id it does not have fails at once, with the id in the error, and sends no request', async () => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hello');
  await say(a, 'Second');
  const saved = await end(made, a);
  const apiMessageId = a.log.findLast((e) => e.type === 'assistant').message.id;
  for (const [name, id] of [['an unknown uuid', '00000000-0000-4000-8000-0000000000aa'], ['the API\'s message.id of an answer', apiMessageId]] as const) {
    const from = api.requests.length;
    const b = await resumed(made, cwd, saved, id);
    assert.ok(b.refused, `${name}: Claude Code started`);
    await b.proc.exited;
    const r = refusal(b)!;
    assert.deepEqual({ code: r.code, stderr: r.stderr }, { code: 1, stderr: `No message found with message.uuid of: ${id}\n` }, name);
    // Before the first request, the process answers its initialize with an error result, then exits with code 1.
    assert.equal(r.result.subtype, 'error_during_execution');
    assert.equal(r.result.is_error, true);
    assert.deepEqual(r.result.errors, [`No message found with message.uuid of: ${id}`]);
    assert.equal(since(from).length, 0, `${name}: a request went out`);
  }
  // The same for a session it does not have, and for the cut without a resume.
  for (const [extra, stderr] of [
    [['--resume', '11111111-2222-4333-8444-555555555555', '--fork-session', '--resume-session-at', saved.at], 'No conversation found with session ID: 11111111-2222-4333-8444-555555555555\n'],
    [['--resume-session-at', saved.at], 'Error: --resume-session-at requires --resume\n'],
    [['--resume', saved.id, '--resume-session-at', saved.at], 'Error: --session-id with --continue or --resume also needs --fork-session.\n'],
  ] as const) {
    const b = await start(made, cwd, [...extra]);
    started.push(b);
    assert.ok(b.refused, `${extra.join(' ')}: Claude Code started`);
    await b.proc.exited;
    assert.deepEqual({ code: refusal(b)!.code, stderr: refusal(b)!.stderr }, { code: 1, stderr }, extra.join(' '));
  }
});

// What B must be given again: Claude Code does not keep A's system prompt or tools for B.
test('a resume takes the system prompt and the tools it is given, not the previous process\'s; the settings that only the extension passes do not change the request', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hello');
  await say(a, 'Second');
  const aLast = api.requests.at(-1)!;
  const saved = await end(made, a);
  const request = async (name: string, options: Parameters<typeof resume>[4]): Promise<Captured> => {
    const from = api.requests.length;
    const b = await resumed(made, cwd, saved, saved.at, options);
    assert.equal(b.refused, undefined, `${name}: ${b.refused}`);
    b.proc.send(text('Third'));
    assert.equal(await turn(b), 'result', name);
    await b.proc.stop();
    return since(from)[0]!;
  };
  const results: string[] = [];
  const probe = async (name: string, options: Parameters<typeof resume>[4]) => {
    const req = await request(name, options);
    results.push(`${name}: shared ${sharedPrefix(aLast, req)}`);
    return req;
  };

  const same = await probe('same flags', {});
  assert.equal(sharedPrefix(aLast, same), aLast.body.messages.length);
  // A different system prompt in the initialize request replaces A's: the request starts differently, and the cache is not read.
  const system = await probe('another system prompt', { system: 'A different system prompt' });
  assert.equal(sharedPrefix(aLast, system), -1);
  assert.ok(JSON.stringify(system.body.system).includes('A different system prompt'));
  assert.ok(!JSON.stringify(system.body.system).includes('NATIVE-RESUME-SYSTEM-MARKER'), 'A\'s system prompt is still there');
  // The same for the tools of pi's MCP server.
  const tools = await probe('another tool set', { tools: [{ ...READ_NOTE, name: 'other_tool' }] });
  assert.equal(sharedPrefix(aLast, tools), -1);
  assert.deepEqual((tools.body.tools ?? []).map((x: any) => x.name), ['mcp__pi__other_tool']);
  // `--tools ''` is what keeps Claude Code's own tools out; without it they are back, and the tools differ.
  const builtIn = await probe('without --tools', { drop: ['--tools'] });
  assert.equal(sharedPrefix(aLast, builtIn), -1);
  assert.ok((builtIn.body.tools ?? []).length > 1, 'Claude Code\'s own tools did not come back without --tools');
  // These flags do not change what is sent in 2.1.346 (the extension passes them for a new process; a resume passes them again).
  for (const drop of [['--mcp-config'], ['--allowedTools'], ['--setting-sources'], ['--strict-mcp-config:0'], ['--system-prompt-snapshot'], ['--disable-slash-commands:0']]) {
    const req = await probe(`without ${drop[0]!.replace(':0', '')}`, { drop });
    assert.equal(sharedPrefix(aLast, req), aLast.body.messages.length, `${drop[0]}`);
  }
  t.diagnostic(results.join('; '));
  // Another model keeps the messages and adds a system note after the new message, but the cache is per model anyway.
  const model = await probe('another model', { model: 'claude-haiku-5-5' });
  assert.equal(model.body.model, 'claude-haiku-5-5');
  assert.equal(sharedPrefix(aLast, model), aLast.body.messages.length);
});

// A conversation's records are in a folder per working directory; Claude Code finds the session from another one, but the
// environment note changes, so the extension keeps one working folder per conversation (it already does).
test('a resume from another working folder still finds the session and appends an environment update after the new message', async (t) => {
  const { made, cwd } = setup();
  const a = await open(made, cwd);
  await say(a, 'Hello');
  await say(a, 'Second');
  const aLast = api.requests.at(-1)!;
  const saved = await end(made, a);
  const from = api.requests.length;
  const b = await resumed(made, join(made.root, 'elsewhere'), saved);
  assert.equal(b.refused, undefined, b.refused);
  b.proc.send(text('Third'));
  assert.equal(await turn(b), 'result');
  const req = since(from)[0]!;
  const shared = sharedPrefix(aLast, req);
  t.diagnostic(`shares ${shared} of ${aLast.body.messages.length} messages; ${brief(req)}`);
  assert.equal(shared, aLast.body.messages.length);
  assert.equal(req.body.messages.length, aLast.body.messages.length + 3, `the request is not A's, its answer, the new message and one note: ${brief(req)}`);
  assert.equal(req.body.messages.at(-1).role, 'system');
});
