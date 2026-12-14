// Native resume through the service against the fake `claude` (test/fixtures/fake-claude.mjs, which keeps a transcript
// of uuid-named entries and honours `--resume <id> --fork-session --resume-session-at <uuid>` as the pinned binary does,
// see test/conformance/native-resume.conformance.ts): a conversation's Claude Code transcript is kept when its process
// ends, and the next process of the conversation resumes it at the last answer pi's history shares with it, so its
// request starts with the previous one and the prompt cache is read. Everything else rebuilds the session file as before.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { normalizeContext, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { openClaudeService } from '../../src/provider/provider.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const settings = (): ClaudeSettings => ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true });

function setup(script: unknown[], options: { idleMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-native-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const open = () => openClaudeService({ paths, binary: async () => FAKE, settings, ...options });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const traceFile = join(paths.data, 'trace', 's1.jsonl');
  const trace = (): any[] => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const env = { root, paths, service: open(), open, log, trace };
  return env;
}
type Env = ReturnType<typeof setup>;

const tools = [
  { name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
  { name: 'get_weather', description: 'Weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const result = (id: string, name: string, text: string): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });

async function step(env: Env, messages: Message[], extra: { model?: string; tools?: typeof tools } & SimpleStreamOptions = {}) {
  const { model = 'claude-haiku-5-5', tools: toolList = tools, ...options } = extra;
  const stream = env.service.streamSimple(claudeModel(model)!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools: toolList }), { sessionId: 's1', ...options });
  for await (const _ of stream) { /* drain */ }
  return stream.result();
}
/** What pi does when it restarts: the processes end and a new service serves the same data folder. */
async function restart(env: Env) {
  await env.service.close();
  env.service = env.open();
}
async function until(what: string, check: () => boolean) {
  const end = Date.now() + 8_000;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.ok(check(), `${what} did not happen`);
}

const spawns = (env: Env) => env.log().filter((l) => l.kind === 'spawn');
const requests = (env: Env) => env.log().filter((l) => l.kind === 'request').map((l) => l.messages);
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
const live = (env: Env, pid: number) => env.log().filter((l) => l.pid === pid && l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content);
/** The transcripts kept, as the extension keeps them: one transcript file per conversation, besides its index. */
const kept = (env: Env) => existsSync(env.paths.transcriptDir) ? readdirSync(env.paths.transcriptDir) : [];
const transcript = (env: Env): any[] => readFileSync(join(env.paths.transcriptDir, kept(env).find((n) => n.endsWith('.jsonl'))!), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const answers = (env: Env) => transcript(env).filter((e) => e.type === 'assistant');
const decisions = (env: Env) => env.trace().filter((e) => e.event === 'decision' && e.decision === 'new-process');
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const A_TURNS = [{ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'four' }];

test('(1) a process restart (idle close, then a new turn) resumes natively at the last answer, and its request extends the previous one', async () => {
  const env = setup([{ steps: A_TURNS }], { idleMs: 100 });
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages), user('third'));
    const [first] = spawns(env);
    await until('the idle close', () => !alive(first.pid) && kept(env).length === 2);
    assert.deepEqual(readdirSync(join(env.paths.configDir, 'projects', '-fake')), [], 'the record Claude Code made is moved out of its folder');
    assert.equal(statSync(env.paths.transcriptDir).mode & 0o777, 0o700);
    for (const name of kept(env)) assert.equal(statSync(join(env.paths.transcriptDir, name)).mode & 0o777, 0o600, name);

    const reply = await step(env, messages);
    assert.deepEqual(reply.content, [{ type: 'text', text: 'three' }]);
    const [, second] = spawns(env);
    assert.deepEqual(second.args.slice(second.args.indexOf('--resume'), second.args.indexOf('--resume') + 5), [
      '--resume', flag(first.args, '--session-id'), '--fork-session', '--resume-session-at', answers(env).at(-1).uuid]);
    assert.equal(answers(env).at(-1).message.content[0].text, 'two', 'the cut is the last answer pi has');
    assert.equal(second.resume, undefined, 'no session file is made');
    assert.deepEqual(live(env, second.pid), [[{ type: 'text', text: 'third' }]], 'only what comes after the cut goes in live');
    const [, previous, next] = requests(env);
    assert.deepEqual(next.slice(0, previous.length), previous, 'the new process starts with the previous request');
    assert.deepEqual(next.slice(previous.length), [
      { role: 'assistant', content: [{ type: 'text', text: 'two' }] }, { role: 'user', content: [{ type: 'text', text: 'third' }] }]);
    assert.deepEqual(decisions(env).map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['native', undefined]]);
  } finally { await env.service.close(); }
});

test('(2) after a tool call: native resume at the answer\'s last block, and pi\'s tool result goes in live', async () => {
  const call = { name: 'read_note', args: { name: 'groceries' } };
  const env = setup([{ steps: [{ thinking: { text: 'hm', signature: 'SIG' }, text: 'Checking.', toolCalls: [call] }, { text: 'Mango.' }] }]);
  try {
    const messages: Message[] = [user('Fruit?')];
    const asked = await step(env, messages, { reasoning: 'high' });
    assert.equal(asked.stopReason, 'toolUse');
    messages.push(asked, result('toolu_fake_1_0', 'read_note', 'mango'));
    await restart(env); // the process waits for its tool when pi goes away
    const reply = await step(env, messages, { reasoning: 'high' });
    assert.deepEqual(reply.content, [{ type: 'text', text: 'Mango.' }]);
    const [first, second] = spawns(env);
    const blocks = answers(env);
    assert.deepEqual(blocks.map((e) => e.message.content[0].type), ['thinking', 'text', 'tool_use']);
    assert.equal(flag(second.args, '--resume-session-at'), blocks.at(-1).uuid, 'the cut is the answer\'s LAST entry, or the answer is cut in the middle');
    assert.equal(flag(second.args, '--resume'), flag(first.args, '--session-id'));
    assert.deepEqual(live(env, second.pid), [[{ type: 'tool_result', tool_use_id: 'toolu_fake_1_0', content: [{ type: 'text', text: 'mango' }] }]]);
    assert.deepEqual(env.log().filter((l) => l.pid === second.pid && l.kind === 'mcp-result'), [], 'the result is a message, not an answer to a held call');
    const [before, after] = requests(env);
    assert.deepEqual(after.slice(0, before.length), before);
    assert.deepEqual(after.slice(before.length).map((m: any) => [m.role, m.content.map((b: any) => b.type)]), [['assistant', ['thinking', 'text', 'tool_use']], ['user', ['tool_result']]]);
    assert.equal(decisions(env).at(-1).resume, 'native');
  } finally { await env.service.close(); }
});

test('(3) after tool results followed by a user message: one live input, results first, as the warm path sends them', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Brief.' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const asked = await step(env, messages);
    messages.push(asked, result('toolu_fake_1_0', 'read_note', 'A'), user('Also: be brief.'));
    await restart(env);
    assert.deepEqual((await step(env, messages)).content, [{ type: 'text', text: 'Brief.' }]);
    const [, second] = spawns(env);
    assert.equal(flag(second.args, '--resume-session-at'), answers(env).at(-1).uuid);
    assert.deepEqual(live(env, second.pid), [[{ type: 'tool_result', tool_use_id: 'toolu_fake_1_0', content: [{ type: 'text', text: 'A' }] }, { type: 'text', text: 'Also: be brief.' }]]);
    const [before, after] = requests(env);
    assert.deepEqual(after.slice(0, before.length), before);
    assert.equal(after.length, before.length + 2, 'the answer, then the results and the message as one user message');
  } finally { await env.service.close(); }
});

test('a branch of the conversation resumes at the last answer it still shares', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: 'branch' }] }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages));
    await restart(env);
    // pi went back to its first answer and said something else.
    assert.deepEqual((await step(env, [messages[0]!, messages[1]!, user('instead')])).content, [{ type: 'text', text: 'branch' }]);
    const second = spawns(env)[1];
    assert.equal(flag(second.args, '--resume-session-at'), answers(env)[0]!.uuid, 'the first answer, not the last');
    assert.equal(answers(env).length, 2, 'the kept transcript is the first process\'s: it ends with the second answer');
    const [, , cut] = requests(env);
    assert.ok(!JSON.stringify(cut).includes('second') && !JSON.stringify(cut).includes('"two"'), 'the entries after the cut are not in the request');
    assert.deepEqual(live(env, second.pid), [[{ type: 'text', text: 'instead' }]]);
  } finally { await env.service.close(); }
});

test('a tool call left without its result (two calls, one result and a message) is not resumed natively: Claude Code would invent the result', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }, { name: 'get_weather', args: { city: 'x' } }] }, { text: 'steered' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const asked = await step(env, messages);
    messages.push(asked, result('toolu_fake_1_0', 'read_note', 'A'), user('Actually, stop.'));
    await restart(env);
    assert.deepEqual((await step(env, messages)).content, [{ type: 'text', text: 'steered' }]);
    const last = spawns(env).at(-1);
    assert.equal(last.args.includes('--resume-session-at'), false);
    assert.match(last.resume, /tool_result/);
    assert.equal(decisions(env).at(-1).nativeMiss, 'history-mismatch');
  } finally { await env.service.close(); }
});

test('(4) a history that no longer matches (an edit) falls back to the session file, and the trace says why; so do another model and nothing saved', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages), user('third'));
    await restart(env);
    const edited = [user('HELLO, edited'), ...messages.slice(1)];
    assert.deepEqual((await step(env, edited)).content, [{ type: 'text', text: 'three' }]);
    const rebuilt = spawns(env)[1];
    assert.equal(rebuilt.args.includes('--resume-session-at'), false);
    assert.equal(rebuilt.resumeId, undefined);
    assert.match(rebuilt.resume, /HELLO, edited/);
    assert.deepEqual(decisions(env).map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['rebuilt', 'history-mismatch']]);

    // The same conversation with another model: its answers' signatures and its cache belong to the first one.
    await restart(env);
    await step(env, messages, { model: 'claude-sonnet-5-5' });
    assert.equal(spawns(env)[2].args.includes('--resume-session-at'), false);
    assert.equal(decisions(env).at(-1).nativeMiss, 'other-model');
  } finally { await env.service.close(); }
});

test('(5) a resume Claude Code refuses falls back to the session file in the same turn, with no error', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    await restart(env);
    // The saved transcript lost the entry the cut names (what a transcript cut short by a kill looks like).
    const file = join(env.paths.transcriptDir, kept(env).find((n) => n.endsWith('.jsonl'))!);
    writeFileSync(file, readFileSync(file, 'utf8').split('\n').filter((l) => !l.includes('"type":"assistant"')).join('\n'));
    const reply = await step(env, messages);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.deepEqual(reply.content, [{ type: 'text', text: 'two' }]);
    const all = spawns(env);
    assert.equal(all.length, 3, 'the refused process and the rebuilt one');
    assert.match(env.log().find((l) => l.kind === 'refused').stderr, /^No message found with message.uuid of: /);
    assert.equal(all[2].args.includes('--resume-session-at'), false);
    assert.match(all[2].resume, /"hi"/);
    assert.deepEqual(live(env, all[2].pid), [[{ type: 'text', text: 'second' }]]);
    assert.deepEqual(decisions(env).map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['rebuilt', 'refused']]);
    // The next restart still has a transcript to resume: the one the rebuilt process kept.
    messages.push(reply, user('third'));
    await restart(env);
    await step(env, messages);
    assert.equal(decisions(env).at(-1).resume, 'native');
  } finally { await env.service.close(); }
});

test('(6) one-shot calls (no tools) are unchanged: the session file, no transcript kept, no native resume', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages, { tools: [] }), user('second'));
    await restart(env);
    assert.equal(existsSync(env.paths.transcriptDir), false, 'nothing is kept for a one-shot call');
    await step(env, messages, { tools: [] });
    const second = spawns(env)[1];
    assert.equal(second.args.includes('--resume-session-at'), false);
    assert.match(second.resume, /"hi"/);
    assert.deepEqual(decisions(env).map((d) => [d.resume, d.nativeMiss]), [['rebuilt', undefined], ['rebuilt', undefined]]);
    await env.service.close();
    assert.equal(existsSync(env.paths.transcriptDir), false);
  } finally { await env.service.close(); }
});

test('(7) saved transcripts are removed an hour after their last use, and a transcript that old is not resumed', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    await restart(env);
    assert.equal(kept(env).length, 2);
    const old = (Date.now() - 61 * 60_000) / 1000;
    for (const name of kept(env)) utimesSync(join(env.paths.transcriptDir, name), old, old);
    // The first turn of a service sweeps what has expired; this one then has nothing to resume.
    assert.deepEqual((await step(env, messages)).content, [{ type: 'text', text: 'two' }]);
    assert.equal(spawns(env)[1].args.includes('--resume-session-at'), false);
    assert.equal(decisions(env).at(-1).nativeMiss, 'none-saved');
    assert.deepEqual(kept(env), [], 'both files of the expired transcript are gone');
  } finally { await env.service.close(); }
});
