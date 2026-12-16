// T8: across a long run of tool turns (single calls, parallel calls, tool results followed by user messages), every held call
// of Claude Code gets the real result of the call it is, also after a call that Claude Code answered without asking pi (a tool pi
// does not have) or that matched nothing pi waited for.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type AssistantMessageEvent, type Message } from '@earendil-works/pi-ai';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService } from '../../src/provider/provider.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 30_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function setup(script: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-bookkeeping-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const service = openClaudeService({ paths, binary: async () => FAKE });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { service, log };
}
type Env = ReturnType<typeof setup>;

const tools = [
  { name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
  { name: 'get_weather', description: 'Weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const result = (id: string, name: string, text: string): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });

// A turn that gets no answer in 5 s is a failure naming the turn, not a hang (a held call that is never answered leaves the turn waiting).
async function step(env: Env, messages: Message[]) {
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }), { sessionId: 's1', signal: AbortSignal.timeout(5_000) });
  const events: AssistantMessageEvent[] = [];
  for await (const e of stream) events.push(e);
  const msg = await stream.result();
  assert.notEqual(msg.stopReason, 'aborted', `the turn after ${messages.length} messages got no answer in 5 s`);
  return { msg, events };
}

const call = (name: string, args: Record<string, string>, callAs?: { name?: string; args?: Record<string, string>; id?: string | null }) => ({ name, args, ...(callAs ? { callAs } : {}) });
const note = (n: string) => call('read_note', { name: n });
const city = (c: string) => call('get_weather', { city: c });
const ghost = (n: string) => call('Ghost', { name: n });

/** Runs `turns` (each the tool calls of one answer, and the user messages that follow their results) and returns what each call was answered with. */
type Turn = { calls: ReturnType<typeof call>[]; users?: string[] };
async function run(env: Env, turns: Turn[]) {
  const messages: Message[] = [user('Start')];
  for (const turn of turns) {
    const r = await step(env, messages);
    assert.equal(r.msg.stopReason, 'toolUse', JSON.stringify(r.msg));
    const made = r.msg.content.filter((c) => c.type === 'toolCall');
    assert.equal(made.length, turn.calls.length);
    messages.push(r.msg);
    // pi finishes them in any order
    for (const c of [...made].reverse()) messages.push(result(c.id, c.name, `result of ${c.name} ${JSON.stringify(c.arguments)}`));
    for (const u of turn.users ?? []) messages.push(user(u));
  }
  const last = await step(env, messages);
  assert.equal(last.msg.stopReason, 'stop');
  return env.log().filter((l) => l.kind === 'mcp-result').map((l) => [l.name, l.args, l.result]);
}

const expected = (calls: ReturnType<typeof call>[]) => calls.map((c) => [c.name, c.args, { content: [{ type: 'text', text: `result of ${c.name} ${JSON.stringify(c.args)}` }], isError: false }]);

for (const [name, turns] of Object.entries({
  'single calls, then parallel calls, then single calls': [[note('a')], [note('b')], [city('x'), city('y')], [note('c')], [city('z')], [note('d')]].map((calls) => ({ calls })),
  'tool results followed by user messages in the middle of the sequence': [{ calls: [note('a')] }, { calls: [city('x'), city('y')], users: ['steer'] }, { calls: [note('b')] }, { calls: [note('c')], users: ['one', 'two'] }, { calls: [city('z')] }],
  'the same call twice in a row and a call repeated in a parallel turn': [{ calls: [note('a')] }, { calls: [note('a')] }, { calls: [note('a'), note('b')] }, { calls: [note('a')] }],
})) {
  test(`every call gets its own result: ${name}`, async () => {
    const env = setup([{ steps: [...turns.map((t) => ({ toolCalls: t.calls })), { text: 'Done.' }] }]);
    try {
      const got = await run(env, turns);
      assert.deepEqual(got, expected(turns.flatMap((t) => t.calls)));
      assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
    } finally { await env.service.close(); }
  });
}

/** The answers pi gave to the calls that reached it, with the call's name and arguments. */
const answers = (env: Env) => env.log().filter((l) => l.kind === 'tool-answer').map((l) => [l.name, l.result.isError === true, l.result.content[0].text]);
const refusal = (name: string) => `pi has no pending call ${name} with these arguments`;

// A tool_use of a name pi does not have is answered by Claude Code itself ("No such tool available") and never reaches pi, so what
// pi awaits for it is never asked for: it must not make the calls of the turns after it fail (seen in a subagent: after about 12
// calls every call came back as an error, with the process still continued on every turn).
for (const [name, turns] of Object.entries({
  'a tool pi does not have, beside a call it has': [{ calls: [note('a'), ghost('x')] }, { calls: [note('b')] }, { calls: [city('x'), city('y')] }, { calls: [note('c')] }],
  'the same, with a user message after its results': [{ calls: [note('a'), ghost('x')], users: ['steer'] }, { calls: [note('b')] }, { calls: [city('x')], users: ['one', 'two'] }, { calls: [note('c')] }],
  'two of them in one answer, then parallel calls': [{ calls: [ghost('x'), note('a'), ghost('y')] }, { calls: [city('x'), city('y')] }, { calls: [note('b')] }],
}) as Array<[string, Turn[]]>) {
  test(`T8: ${name}: the later calls get their own result and none is refused`, async () => {
    const env = setup([{ steps: [...turns.map((t) => ({ toolCalls: t.calls })), { text: 'Done.' }] }]);
    try {
      const got = await run(env, turns);
      assert.deepEqual(got, expected(turns.flatMap((t) => t.calls).filter((c) => c.name !== 'Ghost')));
      assert.deepEqual(answers(env).filter(([, , text]) => String(text).includes('no pending call')), [], 'no call was refused');
      assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1, 'one process for the whole run');
      assert.equal(env.log().filter((l) => l.kind === 'mcp-skipped').length, turns.flatMap((t) => t.calls).filter((c) => c.name === 'Ghost').length);
    } finally { await env.service.close(); }
  });
}

// PRESERVE: without the tool_use id (a Claude Code that sends no `_meta`), a call that matches nothing pi waits for by name and
// arguments is still refused, with the same message, and the turns after it work.
test('T8: a call that matches nothing pi waits for gets the refusal, and the calls after it are answered', async () => {
  const turns: Turn[] = [{ calls: [note('a'), call('read_note', { name: 'b' }, { args: { name: 'other' }, id: null })] }, { calls: [note('c')] }, { calls: [city('x'), city('y')] }, { calls: [note('d')] }];
  const env = setup([{ steps: [...turns.map((t) => ({ toolCalls: t.calls })), { text: 'Done.' }] }]);
  try {
    const got = await run(env, turns);
    assert.deepEqual(answers(env).filter(([, , text]) => String(text).includes('no pending call')), [['read_note', true, refusal('read_note')]]);
    assert.deepEqual(got.filter(([, , r]) => r.isError !== true), expected([note('a'), note('c'), city('x'), city('y'), note('d')]));
    assert.equal(env.log().filter((l) => l.kind === 'spawn').length, 1);
  } finally { await env.service.close(); }
});

// Claude Code (2.1.347, 2.1.348) rewrites a tool_use's input after the API sent it: the text backslash-u-2060 in a string becomes the
// character U+2060, so the call it makes no longer has the arguments pi parsed from the stream (and ran the tool with). The call
// names its tool_use in `_meta["claudecode/toolUseId"]`: it gets the result of that call, whatever its arguments.
const BACKSLASH = String.fromCharCode(92);
const WORD_JOINER = String.fromCharCode(0x2060);
test('T8: a call whose arguments Claude Code rewrote gets the result of the tool_use it names', async () => {
  const rewritten = call('read_note', { name: `#${BACKSLASH}u2060 1` }, { args: { name: `#${WORD_JOINER} 1` } });
  const turns: Turn[] = [{ calls: [note('a'), rewritten] }, { calls: [note('b')] }];
  const env = setup([{ steps: [...turns.map((t) => ({ toolCalls: t.calls })), { text: 'Done.' }] }]);
  try {
    const got = await run(env, turns);
    assert.deepEqual(answers(env).filter(([, , text]) => String(text).includes('no pending call')), [], 'no call was refused');
    assert.deepEqual(got.map(([, , r]) => r), expected([note('a'), call('read_note', rewritten.args), note('b')]).map(([, , r]) => r));
  } finally { await env.service.close(); }
});

// A call naming a tool_use pi does not wait for is refused, with the same message, even when its name and arguments match one it does.
test('T8: a call naming a tool_use pi does not wait for is refused, and the calls after it are answered', async () => {
  const turns: Turn[] = [{ calls: [note('a'), call('read_note', { name: 'b' }, { id: 'toolu_unknown' })] }, { calls: [note('c')] }];
  const env = setup([{ steps: [...turns.map((t) => ({ toolCalls: t.calls })), { text: 'Done.' }] }]);
  try {
    const got = await run(env, turns);
    assert.deepEqual(answers(env).filter(([, , text]) => String(text).includes('no pending call')), [['read_note', true, refusal('read_note')]]);
    assert.deepEqual(got.filter(([, , r]) => r.isError !== true), expected([note('a'), note('c')]));
  } finally { await env.service.close(); }
});

// A call naming the right tool_use under another name is refused, and the turns after it work.
test('T8: a call naming the right tool_use with another name is refused', async () => {
  const turns: Turn[] = [{ calls: [note('a'), call('read_note', { name: 'b' }, { name: 'get_weather' })] }, { calls: [note('c')] }];
  const env = setup([{ steps: [...turns.map((t) => ({ toolCalls: t.calls })), { text: 'Done.' }] }]);
  try {
    const got = await run(env, turns);
    assert.deepEqual(answers(env).filter(([, , text]) => String(text).includes('no pending call')), [['get_weather', true, refusal('get_weather')]]);
    assert.deepEqual(got.filter(([, , r]) => r.isError !== true), expected([note('a'), note('c')]));
  } finally { await env.service.close(); }
});

// A `_meta` tool_use id that is not a string is not an id: the call is matched by name and arguments.
test('T8: a call whose tool_use id is not a string is matched by name and arguments', async () => {
  const turns: Turn[] = [{ calls: [note('a'), call('read_note', { name: 'b' }, { id: 42 as unknown as string })] }];
  const env = setup([{ steps: [...turns.map((t) => ({ toolCalls: t.calls })), { text: 'Done.' }] }]);
  try {
    const got = await run(env, turns);
    assert.deepEqual(answers(env).filter(([, , text]) => String(text).includes('no pending call')), []);
    assert.deepEqual(got, expected([note('a'), note('b')]));
  } finally { await env.service.close(); }
});
