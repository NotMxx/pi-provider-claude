// T16 of stable-release: what a turn does before and while Claude Code answers. The first turn's directory scans (a dead pi's
// leftovers, expired context notes and transcripts, stale records) run after the first request is written, not before it; and a tool
// call's arguments, which Claude Code streams in many small pieces, are not parsed again from the start for every piece. Through
// the service against the fake `claude`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type AssistantMessage, type AssistantMessageEvent, type Message } from '@earendil-works/pi-ai';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import { reasoned } from '../../src/provider/observe.ts';
import { openClaudeService, type ServiceOptions } from '../../src/provider/provider.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 30_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const SPLIT = join(import.meta.dirname, 'split-deltas-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function setup(script: unknown[], options: Partial<ServiceOptions> & { split?: { size: number; gapMs: number } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ppc-hot-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  if (options.split) writeFileSync(join(paths.configDir, 'split.json'), JSON.stringify(options.split));
  const { split: _split, ...rest } = options;
  const service = openClaudeService({ paths, binary: async () => options.split ? SPLIT : FAKE, settings: () => ({ claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k' }), ...rest });
  return { paths, service };
}
type Env = ReturnType<typeof setup>;

const tools = [{ name: 'write_file', description: 'Write a file.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } }];
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const stream = (env: Env, messages: Message[]) =>
  env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }), { sessionId: 's1' });
async function until(check: () => boolean, what: string) {
  const end = Date.now() + 8_000;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.ok(check(), what);
}

// ---------------------------------------------------------------- 1. the first turn's scans come after its request

/** What a dead pi, and time, left behind: a run folder, a record Claude Code kept, an expired context note and an expired transcript. */
function leftovers(env: Env) {
  const dead = spawnSync(process.execPath, ['-e', '']).pid!;
  const run = join(env.paths.runDir, String(dead));
  mkdirSync(run, { recursive: true });
  const projects = join(env.paths.configDir, 'projects', '-somewhere');
  mkdirSync(projects, { recursive: true });
  const id = '00000000-0000-4000-8000-00000000dead';
  writeFileSync(join(run, `${id}.record`), '');
  writeFileSync(join(projects, `${id}.jsonl`), '{}\n');
  const old = (Date.now() - 26 * 3600_000) / 1000;
  const expired = [env.paths.contextDir, env.paths.transcriptDir].map((dir) => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'expired-conversation.json');
    writeFileSync(file, '{}\n');
    utimesSync(file, old, old);
    return file;
  });
  const stale = join(projects, '00000000-0000-4000-8000-0000000000d1.jsonl');
  writeFileSync(stale, '{}\n');
  utimesSync(stale, old, old);
  return { run, record: join(projects, `${id}.jsonl`), expired, stale };
}
/** Every file under `dir`, recursively. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => d.isDirectory() ? [join(dir, d.name), ...files(join(dir, d.name))] : [join(dir, d.name)]);
}
const isLeftover = (left: ReturnType<typeof leftovers>, f: string) => [left.run, left.record, ...left.expired, left.stale].some((l) => f === l || f.startsWith(`${l}/`)) || f.endsWith('script.json');
const remaining = (left: ReturnType<typeof leftovers>) => [left.run, left.record, ...left.expired, left.stale].filter((f) => existsSync(f));

test('1: the first request is written before the scans of the first turn run, and they still run', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }] }]);
  const left = leftovers(env);
  try {
    const s = stream(env, [user('Hello')]);
    let leftAtStart: string[] | undefined;
    let liveAtStart: string[] = [];
    for await (const e of s) if (e.type === 'start') { leftAtStart = remaining(left); liveAtStart = files(env.paths.data).filter((f) => !isLeftover(left, f)); }
    assert.equal((await s.result()).stopReason, 'stop');
    // `start` is pushed right after the request is written to Claude Code: nothing has been swept yet.
    assert.deepEqual(leftAtStart, [left.run, left.record, ...left.expired, left.stale], 'the request was written first');
    await until(() => remaining(left).length === 0, 'the leftovers of a dead pi, the expired notes and transcripts and the stale record are removed');
    // The sweep now runs beside a live Claude Code process: what this pi and that process had written stays.
    assert.ok(liveAtStart.some((f) => f.startsWith(join(env.paths.runDir, String(process.pid)))), 'this pi has its own run folder entry');
    assert.deepEqual(liveAtStart.filter((f) => !existsSync(f)), [], 'nothing of the live process was swept');
  } finally { await env.service.close(); }
});

test('1: a first turn that fails before its request still sweeps, and a later turn does not sweep again', async () => {
  const env = setup([{ steps: [{ text: 'Hi.' }] }], { binary: async () => { throw reasoned(new Error('Claude Code is not installed.'), 'binary-missing'); } });
  const left = leftovers(env);
  try {
    const failed = stream(env, [user('Hello')]);
    for await (const _ of failed) { /* drain */ }
    assert.equal((await failed.result()).stopReason, 'error');
    await until(() => remaining(left).length === 0, 'the sweep ran although the turn failed before its request');
    // The sweep is the first turn's, once: what a later turn finds is not swept.
    const later = leftovers(env);
    const again = stream(env, [user('Hello again')]);
    for await (const _ of again) { /* drain */ }
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(remaining(later), [later.run, later.record, ...later.expired, later.stale]);
  } finally { await env.service.close(); }
});

// ---------------------------------------------------------------- 2. streaming tool arguments

const CONTENT = Array.from({ length: 4096 }, (_, i) => `line ${i} ${'x'.repeat(50)}\n`).join('');
const WRITE = { path: 'big.txt', content: CONTENT };

/** What pi sees of a streaming call: each `toolcall_delta` with the call's arguments as they were the moment it was pushed. */
async function streamWrite(env: Env, args: Record<string, unknown>) {
  const s = stream(env, [user('Write it')]);
  const pushed: { at: number; args: object; text: string; delta: string }[] = [];
  const push = s.push.bind(s);
  s.push = (e: AssistantMessageEvent) => {
    if (e.type === 'toolcall_delta') {
      const call = e.partial.content[e.contentIndex] as { arguments: object };
      pushed.push({ at: Date.now(), args: call.arguments, text: JSON.stringify(call.arguments), delta: e.delta });
    }
    push(e);
  };
  const events: AssistantMessageEvent[] = [];
  for await (const e of s) events.push(e);
  const msg: AssistantMessage = await s.result();
  return { msg, events, pushed };
}

test('2: a large tool call streamed in small pieces is not parsed again for every piece', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'write_file', args: WRITE }] }] }], { split: { size: 128, gapMs: 0 } });
  try {
    const { pushed } = await streamWrite(env, WRITE);
    assert.ok(pushed.length > 1_500, `the call came in many pieces (${pushed.length})`);
    // Every parse gives pi a new arguments object: at most one per 50 ms of the stream, and one more for the first piece and the last.
    const parses = new Set(pushed.map((p) => p.args)).size;
    const seconds = (pushed.at(-1)!.at - pushed[0]!.at) / 1000;
    assert.ok(parses <= Math.ceil(seconds * 20) + 2, `${parses} parses of ${pushed.length} pieces in ${seconds} s`);
  } finally { await env.service.close(); }
});

test('2: the final arguments of a call streamed in small pieces are the same, and every piece reaches pi', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'write_file', args: WRITE }] }] }], { split: { size: 128, gapMs: 0 } });
  try {
    const { msg, events, pushed } = await streamWrite(env, WRITE);
    const end = events.find((e) => e.type === 'toolcall_end');
    assert.deepEqual((end as { toolCall: { arguments: unknown } }).toolCall.arguments, WRITE);
    assert.deepEqual(msg.content, [{ type: 'toolCall', id: 'toolu_fake_1_0', name: 'write_file', arguments: WRITE }]);
    assert.equal(pushed.map((p) => p.delta).join(''), JSON.stringify(WRITE), 'the pieces are the call\'s JSON, in order');
  } finally { await env.service.close(); }
});

test('2: while a call streams slowly pi gets its growing partial arguments', async () => {
  const args = { path: 'note.txt', content: Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n') };
  const env = setup([{ steps: [{ toolCalls: [{ name: 'write_file', args }] }] }], { split: { size: 16, gapMs: 5 } });
  try {
    const { msg, pushed } = await streamWrite(env, args);
    const partials = [...new Set(pushed.map((p) => p.text))].map((t) => JSON.parse(t) as { path?: string; content?: string });
    const growing = partials.filter((p) => typeof p.content === 'string' && p.content.length > 0 && p.content !== args.content);
    assert.ok(growing.length >= 3, `partial arguments were seen while it streamed (${growing.length})`);
    for (const p of growing) assert.ok(args.content.startsWith(p.content!), 'a partial is the start of the final content');
    assert.ok(growing.every((p, i) => i === 0 || p.content!.length > growing[i - 1]!.content!.length), 'and it only grows');
    assert.deepEqual((msg.content[0] as { arguments: unknown }).arguments, args);
  } finally { await env.service.close(); }
});
