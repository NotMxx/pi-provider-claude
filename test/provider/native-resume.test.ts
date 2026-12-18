// Native resume through the service against the fake `claude` (test/fixtures/fake-claude.mjs, which keeps a transcript
// of uuid-named entries and honours `--resume <id> --fork-session --resume-session-at <uuid>` as the pinned binary does,
// see test/conformance/native-resume.conformance.ts): a conversation's Claude Code transcript is kept when its process
// ends, and the next process of the conversation resumes it at the last answer pi's history shares with it, so its
// request starts with the previous one and the prompt cache is read. Everything else rebuilds the session file as before.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { runCommand, type Owner } from '../../src/command.ts';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { openClaudeService } from '../../src/provider/provider.ts';
import { until } from '../fixtures/until.ts';
import { isAlive } from '../../src/process-tree.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const settings = (): ClaudeSettings => ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: true });

function setup(script: unknown[], options: { idleMs?: number; maxProcesses?: number; maxReminderChars?: number } = {}) {
  const current = settings();
  const root = mkdtempSync(join(tmpdir(), 'ppc-native-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  const open = () => openClaudeService({ paths, binary: async () => FAKE, settings: () => current, ...options });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const traceFile = join(paths.data, 'trace', 's1.jsonl');
  const trace = (): any[] => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const env = { root, paths, service: open(), open, log, trace, current };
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

async function step(env: Env, messages: Message[], extra: { model?: string; tools?: typeof tools; system?: string } & SimpleStreamOptions = {}) {
  const { model = 'claude-haiku-5-5', tools: toolList = tools, system = 'You are pi.', ...options } = extra;
  const stream = env.service.streamSimple(claudeModel(model)!, normalizeContext({ systemPrompt: system, messages, tools: toolList }), { sessionId: 's1', ...options });
  for await (const _ of stream) { /* drain */ }
  return stream.result();
}
/** What pi does when it restarts: the processes end and a new service serves the same data folder. */
async function restart(env: Env) {
  await env.service.close();
  env.service = env.open();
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

const A_TURNS = [{ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'four' }];

test('(1) a process restart (idle close, then a new turn) resumes natively at the last answer, and its request extends the previous one', async () => {
  const env = setup([{ steps: A_TURNS }], { idleMs: 100 });
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages), user('third'));
    const [first] = spawns(env);
    await until(() => !isAlive(first.pid) && kept(env).length === 2, 'the idle close');
    // The files are kept before the record is removed from Claude Code's folder, and the process has exited (its end is traced) after both.
    await until(() => env.trace().some((e) => e.event === 'process-end' && e.process === flag(first.args, '--session-id').slice(0, 8)), 'the process to have exited');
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

test('(4) a history that no longer matches (an edit) falls back to the session file, and the trace says why; so does thinking switched on, and nothing saved', async () => {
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

    // The same conversation with thinking switched on: the answers' signatures belong to the setting they were made with.
    await restart(env);
    await step(env, messages, { reasoning: 'high' });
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


// ---- Transcripts that cannot be put back, odd folder names, and the sweep of expired ones ----

const indexPath = (env: Env) => join(env.paths.transcriptDir, kept(env).find((n) => n.endsWith('.json'))!);
const index = (env: Env) => JSON.parse(readFileSync(indexPath(env), 'utf8'));
const rewriteIndex = (env: Env, edit: (saved: any) => void) => { const saved = index(env); edit(saved); writeFileSync(indexPath(env), JSON.stringify(saved)); };
/** An owner that only collects what a command prints. */
const owner = (printed: string[] = []): Owner => ({ print: async (t) => { printed.push(t); }, ask: async () => null, confirm: async () => false });

/**
 * Two turns of a conversation whose transcript is kept, pi restarted, `damage` done to what is kept, and the third turn.
 * What it returns is that turn's answer, and the environment (its service is closed after `check`).
 */
async function afterDamage(damage: (env: Env) => void, check: (env: Env, reply: Awaited<ReturnType<typeof step>>) => void | Promise<void>) {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages), user('third'));
    await restart(env);
    damage(env);
    const reply = await step(env, messages);
    await check(env, reply);
  } finally { await env.service.close(); }
}
const rebuiltBecause = (env: Env, reply: Awaited<ReturnType<typeof step>>, why: string) => {
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.deepEqual(reply.content, [{ type: 'text', text: 'three' }]);
  assert.deepEqual(decisions(env).map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['rebuilt', why]]);
  assert.equal(spawns(env).at(-1).args.includes('--resume-session-at'), false);
};

test('(blocker) a saved index whose marks are malformed rebuilds instead of failing the turn', async () => {
  await afterDamage((env) => rewriteIndex(env, (saved) => { saved.marks = [null]; }), (env, reply) => rebuiltBecause(env, reply, 'none-saved'));
});

const MALFORMED: Array<[string, (saved: any) => void]> = [
  ['a mark that is a string', (s) => { s.marks = ['x']; }],
  ['a good mark and a null one', (s) => { s.marks = [...s.marks, null]; }],
  ['a uuid that is a number', (s) => { s.marks = s.marks.map((m: any) => ({ ...m, uuid: 7 })); }],
  ['a message count that is a string', (s) => { s.marks = s.marks.map((m: any) => ({ ...m, messages: String(m.messages) })); }],
  ['a digest that is a number', (s) => { s.marks = s.marks.map((m: any) => ({ ...m, prefix: 7 })); }],
  ['calls that are not a list', (s) => { s.marks = s.marks.map((m: any) => ({ ...m, calls: 'x' })); }],
  ['marks that are not a list', (s) => { s.marks = { length: 1 }; }],
  ['a session that is not an id', (s) => { s.session = { id: 1 }; }],
];
for (const [name, damage] of MALFORMED) {
  test(`(blocker) a saved index with ${name} is none-saved and the turn is rebuilt`, async () => {
    await afterDamage((env) => rewriteIndex(env, damage), (env, reply) => rebuiltBecause(env, reply, 'none-saved'));
  });
}
test('(blocker) an index that is not JSON, or is JSON null, is none-saved too', async () => {
  await afterDamage((env) => writeFileSync(indexPath(env), 'null'), (env, reply) => rebuiltBecause(env, reply, 'none-saved'));
  await afterDamage((env) => writeFileSync(indexPath(env), '{not json'), (env, reply) => rebuiltBecause(env, reply, 'none-saved'));
});

test('a folder name made only of dots is none-saved, and nothing is written outside Claude Code\'s projects folder', async () => {
  for (const folder of ['.', '..', '...']) {
    await afterDamage((env) => rewriteIndex(env, (saved) => { saved.folder = folder; }), (env, reply) => {
      rebuiltBecause(env, reply, 'none-saved');
      assert.deepEqual(readdirSync(env.paths.configDir).filter((n) => /^[0-9a-f-]{36}\.jsonl$/.test(n)), [], `${folder}: a transcript was written outside projects/`);
    });
  }
});

test('a transcript that cannot be put back falls back to the rebuilt session in the same turn, nativeMiss refused', async () => {
  await afterDamage((env) => {
    // Where the transcript goes back is taken (by a folder): writing it fails with an I/O error.
    const { session, folder } = index(env);
    mkdirSync(join(env.paths.configDir, 'projects', folder, `${session}.jsonl`), { recursive: true });
  }, (env, reply) => {
    rebuiltBecause(env, reply, 'refused');
    assert.equal(spawns(env).length, 2, 'no process was started for the resume that could not be set up');
    assert.deepEqual(readdirSync(join(env.paths.configDir, 'projects', '-fake')).filter((n) => n.endsWith('.tmp')), [], 'no half-written file is left');
  });
});

test('(W1) a new process waits only for the retiring processes of its own conversation', async () => {
  const DELAY = 3000;
  const env = setup([{ match: 'SLOW', exitDelayMs: DELAY, steps: [{ text: 'b1' }, { text: 'b2' }] }, { steps: A_TURNS }]);
  try {
    const a: Message[] = [user('hi')];
    a.push(await step(env, a), user('second'));
    a.push(await step(env, a), user('third'));
    await restart(env); // conversation s1 has a transcript to resume
    const stops = () => env.log().filter((l) => l.kind === 'stdin' && l.msg?.request?.subtype === 'interrupt').length;
    const stopped = stops();
    // Conversation s2: its process is replaced by another one (an edited history), and the first takes DELAY ms to exit.
    const b = { sessionId: 's2', system: 'SLOW You are pi.' };
    assert.equal((await step(env, [user('b one')], b)).stopReason, 'stop');
    assert.equal((await step(env, [user('b other')], b)).stopReason, 'stop');
    await until(() => stops() > stopped, 'the first process of s2 is told to stop');
    const started = Date.now();
    const reply = await step(env, a);
    const elapsed = Date.now() - started;
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.equal(decisions(env).at(-1).resume, 'native');
    assert.ok(elapsed < DELAY / 2, `the turn waited ${elapsed} ms for another conversation's process to exit`);
  } finally { await env.service.close(); }
});

test('(W1) a new process still waits for its own conversation\'s retiring process, so it resumes the transcript that process keeps', async () => {
  const DELAY = 800;
  const env = setup([{ match: 'SLOW', exitDelayMs: DELAY, steps: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages, { system: 'SLOW pi' }), user('second'));
    // A new leading system prompt cannot go into the warm process: it is closed (it takes DELAY ms to exit) and a new one starts.
    const started = Date.now();
    const reply = await step(env, messages, { system: 'SLOW pi, changed' });
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.equal(decisions(env).at(-1).resume, 'native', 'the transcript the closing process kept was waited for');
    assert.ok(Date.now() - started >= DELAY - 100, 'the turn did not wait for the process of its own conversation');
  } finally { await env.service.close(); }
});

test('(W1) a process that ends by itself keeps its transcript before the next turn of its conversation starts a process, so that turn resumes it', async () => {
  const env = setup([{ steps: [{ text: 'one', exitAfterMessage: true, crashCode: 0 }] }, { steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    // The first process exits right after its answer, on its own: the turn comes once the exit is seen (the turn's own wait for it
    // is 100 ms, which a slow machine can overrun), while it is still handing its record over.
    await until(() => !isAlive(spawns(env)[0].pid), 'the first process to have exited');
    const reply = await step(env, messages);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.equal(spawns(env).length, 2);
    assert.equal(decisions(env).at(-1).resume, 'native', 'the transcript the process that ended kept was waited for');
  } finally { await env.service.close(); }
});

test('(W3) a restored transcript is marked in the run folder so a dead pi\'s next start removes it', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages), user('third'));
    await restart(env);
    const { session, folder } = index(env);
    const reply = await step(env, messages);
    assert.equal(decisions(env).at(-1).resume, 'native', reply.errorMessage);
    const mark = join(env.paths.runDir, String(process.pid), `${session}.record`);
    const restored = join(env.paths.configDir, 'projects', folder, `${session}.jsonl`);
    assert.ok(existsSync(restored), 'the transcript is back in Claude Code\'s folder while the process runs');
    assert.ok(existsSync(mark), 'and it has a mark in this pi\'s run folder, like the process\'s own record');
    await env.service.close();
    assert.ok(!existsSync(restored) && !existsSync(mark), 'both go when the process ends');

    // A pi that was killed leaves both behind; the next pi to start removes them.
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid!;
    mkdirSync(join(env.paths.runDir, String(dead)), { recursive: true });
    writeFileSync(join(env.paths.runDir, String(dead), `${session}.record`), '');
    mkdirSync(join(env.paths.configDir, 'projects', folder), { recursive: true });
    writeFileSync(restored, '{}\n');
    env.service = env.open();
    await step(env, [user('x')], { sessionId: 's9', tools: [] });
    assert.ok(!existsSync(restored), 'the dead pi\'s restored transcript is removed');
    assert.ok(!existsSync(join(env.paths.runDir, String(dead))));
  } finally { await env.service.close(); }
});

test('(W4) a transcript saved with Claude Code context on is not resumed with it off: rebuilt, context-changed, shown by /claude-trace', async () => {
  const env = setup([{ steps: A_TURNS }]);
  env.current.claudeCodeContext = true;
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages), user('third'));
    await restart(env);
    env.current.claudeCodeContext = false; // the transcript may hold the account's email; the model must not see it now
    const reply = await step(env, messages);
    rebuiltBecause(env, reply, 'context-changed');
    const printed: string[] = [];
    assert.equal(await runCommand('claude-trace', '', owner(printed), env.paths, {}, 's1'), 0);
    assert.match(printed.join('\n'), /rebuilt: context-changed/);

    // The new process's transcript was saved with the setting off: with it off, the next resume is native.
    messages.push(reply, user('fourth'));
    await restart(env);
    await step(env, messages);
    assert.equal(decisions(env).at(-1).resume, 'native');
  } finally { await env.service.close(); }
});

test('/claude-logout during a turn leaves no transcript behind when the process ends afterwards', async () => {
  const script = [{ steps: [{ text: 'one' }, { text: 'A slow answer that goes on for a while, piece by piece.', slowMs: 150 }, { text: 'three' }] }];
  const env = setup(script);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    const turn = step(env, messages);
    await until(() => requests(env).length === 2, 'the second request');
    assert.equal(await runCommand('claude-logout', '', owner(), env.paths, {}), 0);
    const reply = await turn;
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    await env.service.close(); // the process ends: it would keep its transcript now
    assert.equal(existsSync(env.paths.transcriptDir), false, 'the conversation was kept after the owner signed out');
    assert.equal(existsSync(env.paths.contextDir), false);

    // A process started after the sign-out keeps its transcript again (the fake's script was in the folder the logout removed).
    mkdirSync(env.paths.configDir, { recursive: true });
    writeFileSync(join(env.paths.configDir, 'script.json'), JSON.stringify(script));
    env.service = env.open();
    messages.push(reply, user('third'));
    await step(env, messages);
    await env.service.close();
    assert.equal(kept(env).length, 2);
  } finally { await env.service.close(); }
});

test('expired transcripts are also swept on the periodic timer, not only when the service starts', async () => {
  const env = setup([{ steps: A_TURNS }], { idleMs: 100 });
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    await restart(env);
    assert.equal(kept(env).length, 2);
    // Another conversation's call starts the service (its start-up sweep finds nothing expired).
    await step(env, [user('other')], { sessionId: 's3', tools: [] });
    assert.equal(kept(env).length, 2);
    const old = (Date.now() - 2 * 3600_000) / 1000;
    for (const name of kept(env)) utimesSync(join(env.paths.transcriptDir, name), old, old);
    await until(() => kept(env).length === 0, 'the timer sweeps the expired transcript');
  } finally { await env.service.close(); }
});

test('files are written as new files with mode 0600: an older one with wider rights, or one that is held, is never rewritten in place', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages), user('third'));
    await restart(env);
    const held = join(env.root, 'held');
    mkdirSync(held);
    const before = new Map<string, string>();
    for (const name of kept(env)) {
      const file = join(env.paths.transcriptDir, name);
      chmodSync(file, 0o644);
      linkSync(file, join(held, name)); // what a reader that has the old file open sees
      before.set(name, readFileSync(file, 'utf8'));
    }
    await step(env, messages);
    await env.service.close(); // the new process ends and keeps its transcript over the old one
    assert.deepEqual(kept(env).sort(), [...before.keys()].sort(), 'no temporary file is left');
    for (const name of before.keys()) {
      assert.equal(statSync(join(env.paths.transcriptDir, name)).mode & 0o777, 0o600, name);
      assert.equal(readFileSync(join(held, name), 'utf8'), before.get(name), `${name} was written in place`);
      assert.notEqual(readFileSync(join(env.paths.transcriptDir, name), 'utf8'), before.get(name), `${name} was not replaced`);
    }
  } finally { await env.service.close(); }
});

test('a second generation resumes natively too: native, restart, native again, each request extends the one before', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages), user('third'));
    await restart(env);
    messages.push(await step(env, messages), user('fourth'));
    await restart(env);
    const reply = await step(env, messages);
    assert.deepEqual(reply.content, [{ type: 'text', text: 'four' }]);
    assert.deepEqual(decisions(env).map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['native', undefined], ['native', undefined]]);
    const [first, second, third] = spawns(env);
    assert.equal(flag(second.args, '--resume'), flag(first.args, '--session-id'));
    assert.equal(flag(third.args, '--resume'), flag(second.args, '--session-id'), 'the third process resumes the second one\'s transcript');
    assert.deepEqual(live(env, third.pid), [[{ type: 'text', text: 'fourth' }]]);
    const all = requests(env);
    assert.equal(all.length, 4);
    for (const i of [2, 3]) assert.deepEqual(all[i].slice(0, all[i - 1].length), all[i - 1], `request ${i + 1} extends request ${i}`);
  } finally { await env.service.close(); }
});

test('a model switch and back resumes natively each time, with the model of the turn, and the return reads the first model\'s prefix', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const A = 'claude-haiku-5-5', B = 'claude-sonnet-5-5';
    const messages: Message[] = [user('hi')];
    // Thinking on throughout: its signatures are in the history that crosses the switch.
    messages.push(await step(env, messages, { model: A, reasoning: 'high' }), user('second'));
    await restart(env);
    messages.push(await step(env, messages, { model: B, reasoning: 'high' }), user('third'));
    await restart(env);
    const back = await step(env, messages, { model: A, reasoning: 'high' });
    assert.equal(back.stopReason, 'stop', back.errorMessage);
    assert.deepEqual(back.content, [{ type: 'text', text: 'three' }]);

    assert.deepEqual(decisions(env).map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['native', undefined], ['native', undefined]]);
    const [first, second, third] = spawns(env);
    assert.deepEqual([first, second, third].map((s) => flag(s.args, '--model')), [A, B, A]);
    assert.equal(flag(second.args, '--resume'), flag(first.args, '--session-id'));
    assert.equal(flag(third.args, '--resume'), flag(second.args, '--session-id'), 'the return resumes the fork the other model answered in');
    assert.equal(second.resume, undefined, 'no session file is made');
    assert.equal(third.resume, undefined, 'no session file is made');
    assert.deepEqual(live(env, second.pid), [[{ type: 'text', text: 'second' }]]);
    assert.deepEqual(live(env, third.pid), [[{ type: 'text', text: 'third' }]]);
    const all = requests(env);
    assert.equal(all.length, 3);
    for (const i of [1, 2]) assert.deepEqual(all[i].slice(0, all[i - 1].length), all[i - 1], `request ${i + 1} extends request ${i}`);
  } finally { await env.service.close(); }
});

// A side turn: a request on the conversation that pi does not keep (idle compaction's summary asks it as a continuation of
// the cached conversation, then pi replaces the history with the summary or goes on without it). The warm process holds
// turns pi's history lacks, so the next real turn must resume natively at the last answer pi has, never after the side turn.
test('(side turn) the turn after a warm side turn pi did not keep resumes natively at the last answer pi has, before the side turn', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: 'summary' }, { text: 'three' }] }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages));
    const side = await step(env, [...messages, user('SUMMARIZE-THIS')]);
    assert.deepEqual(side.content, [{ type: 'text', text: 'summary' }]);
    assert.equal(spawns(env).length, 1, 'the side turn went into the warm process');
    const [first] = spawns(env);

    const reply = await step(env, [...messages, user('third')]);
    assert.deepEqual(reply.content, [{ type: 'text', text: 'three' }]);
    const [, second] = spawns(env);
    assert.equal(spawns(env).length, 2);
    assert.deepEqual(env.trace().filter((e) => e.event === 'skip').map((s) => [s.reason, s.index]), [['history-prefix-mismatch', 4]]);
    assert.deepEqual(decisions(env).map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved'], ['native', undefined]]);
    assert.equal(flag(second.args, '--resume'), flag(first.args, '--session-id'));
    const kept = answers(env);
    assert.deepEqual(kept.map((a) => a.message.content[0].text), ['one', 'two', 'summary'], 'the old process\'s transcript, side turn included');
    assert.equal(flag(second.args, '--resume-session-at'), kept[1]!.uuid, 'the cut is the last answer pi has, not the side turn\'s');
    assert.deepEqual(live(env, second.pid), [[{ type: 'text', text: 'third' }]]);
    const [, previous, , next] = requests(env);
    assert.deepEqual(next.slice(0, previous.length), previous, 'the new request starts with the one before the side turn');
    assert.ok(!JSON.stringify(next).includes('SUMMARIZE-THIS') && !JSON.stringify(next).includes('summary'), 'the side turn is not resumed');
    await until(() => env.trace().some((e) => e.event === 'process-end' && e.process === first.args[first.args.indexOf('--session-id') + 1].slice(0, 8)), 'the old process end');
    assert.equal(isAlive(first.pid), false);
  } finally { await env.service.close(); }
});

test('(side turn) another session\'s warm process is never retired by a turn that does not fit it', async () => {
  const env = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { text: 'other' }] }]);
  try {
    const messages: Message[] = [user('hi')];
    messages.push(await step(env, messages), user('second'));
    messages.push(await step(env, messages));
    const [first] = spawns(env);
    // Another session whose history is shorter than the first's process has seen: a new process, the first one stays.
    const reply = await step(env, [user('elsewhere')], { sessionId: 's2' });
    assert.deepEqual(reply.content, [{ type: 'text', text: 'other' }]);
    assert.equal(spawns(env).length, 2);
    assert.equal(isAlive(first.pid), true, 'the other session\'s process keeps running');
    const own = env.trace().filter((e) => e.event === 'process-end');
    assert.deepEqual(own, [], 'no process of session s1 ended');
    const other = readFileSync(join(env.paths.data, 'trace', 's2.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(other.filter((e) => e.event === 'skip').map((s) => s.reason), ['other-session']);
    assert.deepEqual(other.filter((e) => e.event === 'decision').map((d) => [d.resume, d.nativeMiss]), [['rebuilt', 'none-saved']]);
    // The first session goes on in its own process.
    assert.equal(spawns(env).length, 2);
  } finally { await env.service.close(); }
});

test('(side turn) Claude Code\'s own idle compaction is turned off on its command line, with its setting sources empty, and nothing is written to its config', async () => {
  const env = setup([{ steps: [{ text: 'one' }] }]);
  try {
    await step(env, [user('hi')]);
    const args: string[] = spawns(env)[0].args;
    assert.equal(flag(args, '--settings'), '{"idleCompaction":false}', 'the flag settings are read whatever the setting sources are');
    assert.equal(flag(args, '--setting-sources'), '');
    assert.equal(existsSync(join(env.paths.configDir, 'settings.json')), false, 'no settings.json is written in the config folder');
  } finally { await env.service.close(); }
});

// The system prompt of a native resume: the process a resume starts has the prompt
// the process before it started with, and the system messages pi added since reach the model as the warm path's reminder, so
// the prompt cache is read instead of written again.
const sys = (content: string, sections?: Record<string, string | null>): Message =>
  ({ role: 'system', content, ...(sections ? { sections } : {}), timestamp: Date.now() });
const reminder = (text: string) => ({ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` });
const prompts = (env: Env) => env.log().filter((l) => l.kind === 'initialize').map((l) => l.system);
const lastDecision = (env: Env) => decisions(env).at(-1);

/** One process's two turns, the second with a system message `Be brief.` added (the warm process was told it), then pi restarts and `later` follows. */
async function resumeAfterReminder(env: Env, ...later: Message[]) {
  const messages: Message[] = [user('one')];
  messages.push(await step(env, messages), sys('Be brief.'), user('two'));
  messages.push(await step(env, messages), ...later, user('three'));
  await restart(env);
  return messages;
}

test('the saved index keeps, per answer, how many system messages the process started with and has been told, with a digest and no text', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages: Message[] = [user('one')];
    messages.push(await step(env, messages), sys('Be brief.'), user('two'));
    messages.push(await step(env, messages));
    await restart(env);
    const raw = readFileSync(indexPath(env), 'utf8');
    const marks = JSON.parse(raw).marks;
    assert.deepEqual(marks.map((m: any) => [m.system.spawn, m.system.told]), [[1, 1], [1, 2]]);
    for (const m of marks) assert.match(m.system.prefix, /^[0-9a-f]{64}$/);
    assert.notEqual(marks[0].system.prefix, marks[1].system.prefix, 'the digest follows the system messages told');
    for (const text of ['You are pi.', 'Be brief.']) assert.ok(!raw.includes(text), `the saved index holds no system prompt text (${text})`);
  } finally { await env.service.close(); }
});

test('a native resume starts with the prompt the previous process had and sends the later system messages as the reminder, so the cache is read', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages = await resumeAfterReminder(env, sys('Use metric units.'));
    const reply = await step(env, messages);
    assert.deepEqual(reply.content, [{ type: 'text', text: 'three' }]);
    assert.deepEqual(prompts(env), ['You are pi.', 'You are pi.'], 'the resumed process has the first process\'s prompt, not the folded current one');
    const [, resumed] = spawns(env);
    assert.equal(flag(resumed.args, '--resume-session-at') !== undefined, true);
    assert.deepEqual(live(env, resumed.pid), [[reminder('Use metric units.'), { type: 'text', text: 'three' }]], 'only the system messages it was not told yet');
    const [, previous, next] = requests(env);
    assert.deepEqual(next.slice(0, previous.length), previous, 'the request starts with the previous one');
    const last = lastDecision(env);
    assert.deepEqual([last.resume, last.system, last.systemMiss], ['native', 'kept', undefined]);
    assert.equal(last.reminderChars, reminder('Use metric units.').text.length);

    // It is told them: the warm process goes on with no reminder, and a later one resumed again keeps the first prompt and sends only what is new.
    messages.push(reply, sys('Be formal.'), user('four'));
    await restart(env);
    await step(env, messages);
    assert.deepEqual(prompts(env), ['You are pi.', 'You are pi.', 'You are pi.']);
    assert.deepEqual(live(env, spawns(env)[2].pid), [[reminder('Be formal.'), { type: 'text', text: 'four' }]]);
    assert.equal(lastDecision(env).system, 'kept');
    const printed: string[] = [];
    assert.equal(await runCommand('claude-trace', '', owner(printed), env.paths, {}, 's1'), 0);
    assert.match(printed.join('\n'), /native resume, system prompt kept/);
  } finally { await env.service.close(); }
});

test('the reminder of a resume that has nothing later to say is empty, and the prompt is the same either way', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages = await resumeAfterReminder(env);
    await step(env, messages);
    assert.deepEqual(prompts(env), ['You are pi.', 'You are pi.']);
    assert.deepEqual(live(env, spawns(env)[1].pid), [[{ type: 'text', text: 'three' }]]);
    assert.deepEqual([lastDecision(env).resume, lastDecision(env).system], ['native', 'kept']);
  } finally { await env.service.close(); }
});

test('system messages that are not the first ones the process was told (one edited) start the process with the current prompt, and say why', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages = await resumeAfterReminder(env, sys('Use metric units.'));
    const edited = messages.map((m) => m.role === 'system' && (m as any).content === 'Be brief.' ? sys('Be terse.') : m);
    const reply = await step(env, edited);
    assert.deepEqual(reply.content, [{ type: 'text', text: 'three' }]);
    assert.deepEqual(prompts(env), ['You are pi.', 'You are pi.\n\nBe terse.\n\nUse metric units.']);
    assert.deepEqual(live(env, spawns(env)[1].pid), [[{ type: 'text', text: 'three' }]], 'no reminder: the prompt has it all');
    const last = lastDecision(env);
    assert.deepEqual([last.resume, last.system, last.systemMiss, last.reminderChars], ['native', 'current', 'messages-differ', undefined]);
    const printed: string[] = [];
    assert.equal(await runCommand('claude-trace', '', owner(printed), env.paths, {}, 's1'), 0);
    assert.match(printed.join('\n'), /native resume, system prompt current: messages-differ/);
  } finally { await env.service.close(); }
});

test('a changed leading prompt is not the one the process had: current prompt', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages = await resumeAfterReminder(env);
    await step(env, messages, { system: 'You are pi, now terser.' });
    assert.deepEqual(prompts(env).at(-1), 'You are pi, now terser.\n\nBe brief.');
    assert.deepEqual([lastDecision(env).resume, lastDecision(env).system, lastDecision(env).systemMiss], ['native', 'current', 'messages-differ']);
  } finally { await env.service.close(); }
});

test('a reminder past the cap (the larger of maxReminderChars and the conversation) starts the process with the current prompt', async () => {
  const env = setup([{ steps: A_TURNS }], { maxReminderChars: 60 });
  try {
    const long = 'Use metric units. '.repeat(100);
    const messages = await resumeAfterReminder(env, sys(long));
    await step(env, messages);
    assert.deepEqual(prompts(env), ['You are pi.', `You are pi.\n\nBe brief.\n\n${long}`]);
    assert.deepEqual(live(env, spawns(env)[1].pid), [[{ type: 'text', text: 'three' }]]);
    const last = lastDecision(env);
    assert.deepEqual([last.resume, last.system, last.systemMiss], ['native', 'current', 'reminder-cap']);
  } finally { await env.service.close(); }
});

test('the cap counts the reminders the process before it was told too: the first process\'s reminders and a new one together past it start a new baseline', async () => {
  const [spanish, brief, metric] = ['Answer in Spanish. ', 'Be brief. ', 'Use metric units. '].map((t) => t.repeat(Math.ceil(500 / t.length)).slice(0, 500));
  const env = setup([{ steps: A_TURNS }], { maxReminderChars: 60 });
  try {
    const messages: Message[] = [user('o'.repeat(1_000))];
    messages.push(await step(env, messages), sys(spanish), user('two'));
    messages.push(await step(env, messages), sys(brief), user('three'));
    messages.push(await step(env, messages), sys(metric), user('four'));
    await restart(env);
    await step(env, messages);
    assert.deepEqual(prompts(env), ['You are pi.', `You are pi.\n\n${spanish}\n\n${brief}\n\n${metric}`]);
    assert.equal(lastDecision(env).systemMiss, 'reminder-cap');
  } finally { await env.service.close(); }
});

test('a record saved before the system counts existed resumes natively with the current prompt', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages = await resumeAfterReminder(env, sys('Use metric units.'));
    rewriteIndex(env, (saved) => { for (const m of saved.marks) delete m.system; });
    const reply = await step(env, messages);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.deepEqual(prompts(env), ['You are pi.', 'You are pi.\n\nBe brief.\n\nUse metric units.']);
    assert.deepEqual(live(env, spawns(env)[1].pid), [[{ type: 'text', text: 'three' }]]);
    const last = lastDecision(env);
    assert.deepEqual([last.resume, last.system, last.systemMiss], ['native', 'current', 'not-recorded']);
  } finally { await env.service.close(); }
});

test('a malformed system record is read as none', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages = await resumeAfterReminder(env, sys('Use metric units.'));
    rewriteIndex(env, (saved) => { for (const m of saved.marks) m.system = { spawn: 'one', told: -1, prefix: 3 }; });
    const reply = await step(env, messages);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.deepEqual([lastDecision(env).resume, lastDecision(env).system, lastDecision(env).systemMiss], ['native', 'current', 'not-recorded']);
  } finally { await env.service.close(); }
});

test('a reminder with only tool results to go with waits for the next user input of the resumed process', async () => {
  const call = { name: 'read_note', args: { name: 'a' } };
  const env = setup([{ steps: [{ toolCalls: [call] }, { text: 'Mango.' }, { text: 'Bye.' }] }]);
  try {
    const messages: Message[] = [user('Fruit?')];
    const asked = await step(env, messages);
    messages.push(asked, result('toolu_fake_1_0', 'read_note', 'mango'), sys('Be brief.'));
    await restart(env);
    messages.push(await step(env, messages), user('Thanks'));
    const resumed = spawns(env)[1];
    assert.deepEqual(prompts(env), ['You are pi.', 'You are pi.'], 'the resumed process has the prompt the first one had');
    assert.deepEqual(live(env, resumed.pid), [[{ type: 'tool_result', tool_use_id: 'toolu_fake_1_0', content: [{ type: 'text', text: 'mango' }] }]]);
    assert.deepEqual([lastDecision(env).resume, lastDecision(env).system], ['native', 'kept']);
    await step(env, messages);
    assert.equal(spawns(env).length, 2, 'the same warm process goes on');
    assert.deepEqual(live(env, resumed.pid).at(-1), [reminder('Be brief.'), { type: 'text', text: 'Thanks' }]);
  } finally { await env.service.close(); }
});

test('with tool results and a user message, the reminder goes after the results and before the message', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'a' } }] }, { text: 'Brief.' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const asked = await step(env, messages);
    messages.push(asked, result('toolu_fake_1_0', 'read_note', 'A'), sys('Be brief.'), user('Also: thanks.'));
    await restart(env);
    await step(env, messages);
    assert.deepEqual(prompts(env), ['You are pi.', 'You are pi.']);
    assert.deepEqual(live(env, spawns(env)[1].pid), [[
      { type: 'tool_result', tool_use_id: 'toolu_fake_1_0', content: [{ type: 'text', text: 'A' }] }, reminder('Be brief.'), { type: 'text', text: 'Also: thanks.' }]]);
  } finally { await env.service.close(); }
});

test('a rebuilt process is unchanged: the current prompt, no reminder, and the trace says current without a reason', async () => {
  const env = setup([{ steps: A_TURNS }]);
  try {
    const messages = await resumeAfterReminder(env, sys('Use metric units.'));
    const edited = [user('HELLO, edited'), ...messages.slice(1)];
    await step(env, edited);
    assert.deepEqual(prompts(env), ['You are pi.', 'You are pi.\n\nBe brief.\n\nUse metric units.']);
    assert.deepEqual(live(env, spawns(env)[1].pid), [[{ type: 'text', text: 'three' }]]);
    const last = lastDecision(env);
    assert.deepEqual([last.resume, last.nativeMiss, last.system, last.systemMiss], ['rebuilt', 'history-mismatch', 'current', undefined]);
    assert.deepEqual([decisions(env)[0].resume, decisions(env)[0].system, decisions(env)[0].systemMiss], ['rebuilt', 'current', undefined]);
  } finally { await env.service.close(); }
});
