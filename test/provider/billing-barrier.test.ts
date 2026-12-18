// The wait after a message that calls tools (src/provider/provider.ts `settle`): Claude Code writes its billing report before
// it answers a control request, so the extension asks one (`mcp_status`) and ends the wait at the answer instead of at the
// 100 ms ceiling. If no answer comes, the wait is the ceiling as before; a report that comes before the answer still stops a
// billed request. Through the service against the fake `claude`, which writes the report with the message, as Claude Code does.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { normalizeContext, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import { writeClaudeSettings } from '../../src/settings.ts';
import { openClaudeService } from '../../src/provider/provider.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 30_000 }, fn);
const FAKE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs');
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** A service whose `claude` is the fake, following `script` (an entry's `statusDelayMs` and `statusReply` shape its `mcp_status` answer). */
function setup(script: unknown[], extraUsage: 'strict' | 'allow' = 'allow') {
  const root = mkdtempSync(join(tmpdir(), 'ppc-barrier-'));
  roots.push(root);
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  writeClaudeSettings(paths.data, { claudeCodeContext: false, extraUsage });
  const service = openClaudeService({ paths, binary: async () => FAKE });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { service, log };
}
type Env = ReturnType<typeof setup>;

const tools = [{ name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } }];
const call = { name: 'read_note', args: { name: 'groceries' } };
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const result = (id: string, text: string): Message =>
  ({ role: 'toolResult', toolCallId: id, toolName: 'read_note', content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });

/** One turn; `waited` is the time from the end of the last tool call block (just before the message ends) to the turn's end. */
async function turn(env: Env, messages: Message[]) {
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }), { sessionId: 's1' });
  let blockEnd = 0;
  let end = 0;
  for await (const e of stream) {
    if (e.type === 'toolcall_end') blockEnd = performance.now();
    if (e.type === 'done' || e.type === 'error') end = performance.now();
  }
  return { msg: await stream.result(), waited: blockEnd ? end - blockEnd : 0 };
}
const toolId = (msg: AssistantMessage) => msg.content.find((c) => c.type === 'toolCall')!.id;
const statusRequests = (env: Env) => env.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'control_request' && l.msg.request.subtype === 'mcp_status');
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

test('a message that calls tools ends the billing wait at the control response, well under the 100 ms ceiling', async () => {
  const rounds = 5;
  const env = setup([{ steps: [...Array.from({ length: rounds }, () => ({ toolCalls: [call] })), { text: 'Done.' }] }]);
  try {
    const messages: Message[] = [user('Go')];
    const waits: number[] = [];
    for (let i = 0; i < rounds; i++) {
      const r = await turn(env, messages);
      assert.equal(r.msg.stopReason, 'toolUse', r.msg.errorMessage);
      waits.push(r.waited);
      messages.push(r.msg, result(toolId(r.msg), 'a mango'));
    }
    const last = await turn(env, messages);
    assert.equal(last.msg.stopReason, 'stop');
    assert.deepEqual(last.msg.content, [{ type: 'text', text: 'Done.' }], 'the answers are what they were');
    assert.ok(median(waits) < 60, `the median wait was ${median(waits).toFixed(1)} ms (${waits.map((w) => w.toFixed(0)).join(', ')})`);
    assert.equal(statusRequests(env).length, rounds, 'one control request after each message that called tools, none after the text answer');
    assert.equal(env.log().filter((l) => l.kind === 'mcp-result').length, rounds, 'every tool result reached Claude Code');
  } finally { await env.service.close(); }
});

test('a billing report that comes before the control response still stops a billed answer before pi runs its tool', async () => {
  const env = setup([{ statusDelayMs: 80, steps: [{ overageInUse: true, billingDelayMs: 40, toolCalls: [call] }, { text: 'never' }] }], 'strict');
  try {
    const r = await turn(env, [user('Fruit on my note?')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage!, /billed to Extra Usage.*extra usage: strict/);
    assert.deepEqual(r.msg.content, [], 'the billed tool call is not handed to pi');
    assert.equal(statusRequests(env).length, 1, 'the barrier was asked');
    assert.deepEqual(env.log().filter((l) => l.kind === 'mcp-result'), [], 'no tool result reached Claude Code');
  } finally { await env.service.close(); }
});

for (const statusReply of ['none', 'error'] as const) {
  test(`with no control response (${statusReply}) the wait is the 100 ms ceiling, and the call goes to pi`, async () => {
    const env = setup([{ statusReply, steps: [{ toolCalls: [call] }, { text: 'Mango.' }] }]);
    try {
      const messages: Message[] = [user('Go')];
      const r = await turn(env, messages);
      assert.equal(r.msg.stopReason, 'toolUse', r.msg.errorMessage);
      assert.ok(r.waited >= 95, `ended after ${r.waited.toFixed(1)} ms, before the ceiling`);
      assert.ok(r.waited < 2_000, `ended after ${r.waited.toFixed(1)} ms`);
      assert.equal(statusRequests(env).length, 1);
      messages.push(r.msg, result(toolId(r.msg), 'a mango'));
      assert.deepEqual((await turn(env, messages)).msg.content, [{ type: 'text', text: 'Mango.' }], 'the turn goes on');
    } finally { await env.service.close(); }
  });
}

test('a process that exits right after a message that calls tools ends the turn without an unhandled rejection or a hang', async () => {
  const env = setup([{ steps: [{ toolCalls: [call], exitAfterMessage: true }] }]);
  const seen: unknown[] = [];
  const on = (e: unknown) => seen.push(e);
  process.on('unhandledRejection', on);
  process.on('uncaughtException', on);
  try {
    const r = await turn(env, [user('Go')]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(r.msg.stopReason === 'toolUse' || r.msg.stopReason === 'error', `${r.msg.stopReason}: ${r.msg.errorMessage}`);
    assert.ok(r.waited < 2_000, `ended after ${r.waited.toFixed(1)} ms`);
    assert.deepEqual(seen, [], 'nothing was left unhandled');
  } finally {
    process.off('unhandledRejection', on);
    process.off('uncaughtException', on);
    await env.service.close();
  }
});

test('a message with parallel tool calls sends one control request and hands pi every call', async () => {
  const env = setup([{ steps: [{ toolCalls: [call, { name: 'read_note', args: { name: 'todo' } }] }, { text: 'ok' }] }]);
  try {
    const r = await turn(env, [user('Both notes?')]);
    assert.equal(r.msg.stopReason, 'toolUse', r.msg.errorMessage);
    assert.equal(r.msg.content.filter((c) => c.type === 'toolCall').length, 2);
    assert.equal(statusRequests(env).length, 1);
    assert.ok(r.waited < 60, `waited ${r.waited.toFixed(1)} ms`);
  } finally { await env.service.close(); }
});

test('calls Claude Code answers itself send no control request: the turn waits for the next response as before', async () => {
  const env = setup([{ steps: [{ toolCalls: [{ name: 'NoSuchTool', args: {} }] }, { text: 'after' }] }]);
  try {
    const r = await turn(env, [user('Go')]);
    assert.equal(r.msg.stopReason, 'stop', r.msg.errorMessage);
    assert.deepEqual(r.msg.content, [{ type: 'text', text: 'after' }]);
    assert.equal(statusRequests(env).length, 0);
  } finally { await env.service.close(); }
});

test('a billing report that comes before a late control response, within the ceiling, still stops a billed answer', async () => {
  const env = setup([{ statusDelayMs: 150, steps: [{ overageInUse: true, billingDelayMs: 60, toolCalls: [call] }, { text: 'never' }] }], 'strict');
  try {
    const r = await turn(env, [user('Fruit on my note?')]);
    assert.equal(r.msg.stopReason, 'error');
    assert.match(r.msg.errorMessage!, /billed to Extra Usage/);
    assert.deepEqual(r.msg.content, []);
    assert.deepEqual(env.log().filter((l) => l.kind === 'mcp-result'), [], 'no tool result reached Claude Code');
  } finally { await env.service.close(); }
});
