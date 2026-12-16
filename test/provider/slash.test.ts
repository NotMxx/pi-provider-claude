// A user message that starts with "/" reaches the model as the user's text (release-gaps S7). The pinned Claude Code reads a
// message whose last block is a text starting with the name of one of its commands as a command and answers it itself
// (test/conformance/slash.conformance.ts pins that on the real binary, and that a blank text block after it is dropped before the
// API, so the model reads exactly what the user wrote). The fake `claude` models both; here the extension's own service is driven
// through it, on every path a user message takes into a process.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type Message } from '@earendil-works/pi-ai';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const settings = (): ClaudeSettings => ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k' });
const tools = [{ name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } }];

function setup(script: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-slash-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const open = () => openClaudeService({ paths, binary: async () => FAKE, settings });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { paths, service: open(), open, log };
}
type Env = ReturnType<typeof setup>;

const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const result = (id: string, text: string): Message => ({ role: 'toolResult', toolCallId: id, toolName: 'read_note', content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });
async function step(env: Env, messages: Message[]) {
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }), { sessionId: 's1' });
  for await (const _ of stream) { /* drain */ }
  const msg = await stream.result();
  messages.push(msg);
  return msg;
}
const stdinUsers = (env: Env) => env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content);
/** What the fake sends the API at each request, as the last user message's blocks. */
const lastUser = (env: Env) => env.log().filter((l) => l.kind === 'request').map((l) => l.messages.findLast((m: any) => m.role === 'user').content);
const spawns = (env: Env) => env.log().filter((l) => l.kind === 'spawn').length;
const text = (t: string) => ({ type: 'text', text: t });

// The texts probed on the pinned binary (conformance): commands it answers itself, a name it does not know (it adds a note of its
// own), paths, a leading space and a lone slash.
const SLASH = ['/help', '/compact keep the tests', '/foo', '/home/max/file.txt', '/', '/context', '/clear'];

for (const t of SLASH) {
  test(`a first message "${t}" reaches the model as the user's text, unchanged`, async () => {
    const env = setup([{ steps: [{ text: 'seen' }] }]);
    try {
      const answer = await step(env, [user(t)]);
      assert.equal(answer.stopReason, 'stop', answer.errorMessage);
      assert.deepEqual(answer.content, [text('seen')]);
      assert.equal(env.log().filter((l) => l.kind === 'local-command').length, 0, 'Claude Code answered it as a command');
      assert.deepEqual(lastUser(env), [[text(t)]], 'what the API gets differs from what the user wrote');
    } finally { await env.service.close(); }
  });
}

test('the same on a warm process: a later message, a message after tool results, and the history it leaves stays what pi has', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'two' }, { text: 'three' }] }]);
  try {
    const messages: Message[] = [user('hello')];
    await step(env, messages);
    messages.push(user('/compact keep the tests'));
    const second = await step(env, messages);
    assert.equal(second.stopReason, 'toolUse', second.errorMessage);
    const id = (second.content.find((c) => c.type === 'toolCall') as { id: string }).id;
    messages.push(result(id, 'mango'), user('/help'));
    const third = await step(env, messages);
    assert.equal(third.stopReason, 'stop', third.errorMessage);
    messages.push(user('/context'));
    const fourth = await step(env, messages);
    assert.equal(fourth.stopReason, 'stop', fourth.errorMessage);
    assert.equal(spawns(env), 1, 'a message that starts with "/" ended the warm process');
    assert.equal(env.log().filter((l) => l.kind === 'local-command').length, 0, 'Claude Code answered one as a command');
    const asked = lastUser(env);
    assert.deepEqual(asked[0], [text('hello')]);
    assert.deepEqual(asked[1], [text('/compact keep the tests')]);
    assert.deepEqual(asked[2]!.filter((b: any) => b.type === 'text'), [text('/help')], 'the message after the tool results is not what the user wrote');
    assert.deepEqual(asked[3], [text('/context')]);
  } finally { await env.service.close(); }
});

test('the same on a process that resumes the conversation (pi restarted, and a rebuilt history), and what it replays is what pi has', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] }]);
  try {
    const messages: Message[] = [user('/help')];
    await step(env, messages);
    await env.service.close();
    env.service = env.open();
    messages.push(user('/clear'));
    const second = await step(env, messages);
    assert.equal(second.stopReason, 'stop', second.errorMessage);
    assert.equal(spawns(env), 2);
    const requests = env.log().filter((l) => l.kind === 'request').map((l) => l.messages);
    assert.deepEqual(requests[1]!.map((m: any) => m.content), [[text('/help')], [text('one')], [text('/clear')]], 'the resumed conversation is not pi\'s');
    // The history carried in is pi's, with no extra block: a second process's first message equals the first process's.
    assert.deepEqual(requests[1]![0], requests[0]![0]);
    assert.equal(env.log().filter((l) => l.kind === 'local-command').length, 0);
  } finally { await env.service.close(); }
});

test('a message that does not start with "/" is sent as before, with no extra block', async () => {
  const env = setup([{ steps: [{ text: 'a' }, { text: 'b' }] }]);
  try {
    const messages: Message[] = [user('plain'), ];
    await step(env, messages);
    messages.push(user('not /help'));
    await step(env, messages);
    assert.deepEqual(stdinUsers(env), [[text('plain')], [text('not /help')]]);
  } finally { await env.service.close(); }
});

test('a message that starts with "/" is followed by one blank text block on the wire, and nothing else about it changes', async () => {
  const env = setup([{ steps: [{ text: 'a' }] }]);
  try {
    await step(env, [user('/help')]);
    assert.deepEqual(stdinUsers(env), [[text('/help'), text('')]]);
  } finally { await env.service.close(); }
});

test('a command Claude Code still answers itself (a local answer) ends the turn in an error, as before', async () => {
  const env = setup([{ steps: [{ local: '/help isn\'t available in this environment.' }, { text: 'after' }] }]);
  try {
    const messages: Message[] = [user('/help')];
    const r = await step(env, messages);
    assert.equal(r.stopReason, 'error');
    assert.deepEqual(r.content, []);
    assert.match(r.errorMessage ?? '', /^claude answered "\/help isn't available in this environment\." itself, without calling the model/);
  } finally { await env.service.close(); }
});
