// Idle compaction through the extension as pi loads it (S1, S2, S4): a fake pi that runs `ctx.compact` the way pi does
// (`session_before_compact` handlers, then the compaction or its cancel), a fake UI context, and the scripted fake `claude`
// as the binary, so the summary request goes through the real provider path. The delay is shortened; its default is
// checked as the provider's warm idle time minus five minutes.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after } from 'node:test';
import { scriptTest as nodeTest } from './fixtures/platform.ts';
import { normalizeContext, type AssistantMessage, type Message, type Provider } from '@earendil-works/pi-ai';
import { binaryPath } from '../src/binary.ts';
import { CLAUDE_CODE_VERSION, dataPaths, PROVIDER_ID, type DataPaths } from '../src/env.ts';
import { createExtension } from '../src/extension.ts';
import { endsWithAnswer, IDLE_COMPACTION_DELAY_MS, IDLE_COMPACTION_LEAD_MS, SUMMARY_REQUEST } from '../src/idle-compaction.ts';
import { WARM_IDLE_MS } from '../src/provider/provider.ts';
import { openTrace } from '../src/trace.ts';
import { writeClaudeSettings, type IdleCompaction } from '../src/settings.ts';
import { scratch } from './fixtures/scratch.ts';

// These tests may run inside a Gentle Shell subagent, which marks its process with this variable: the extension would
// then never compact, whatever the test sets up. The test that needs it sets it itself.
delete process.env.GENTLE_PI_AGENTS_CHILD;
const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
const DELAY = 40;
const MODEL = 'claude-haiku-5-5';
const SESSION = 'session-1';
const tools = [{ name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } }];
const worlds: World[] = [];
// Every world's service (and its warm processes) closes with the pi session, as it does for pi.
after(async () => { for (const w of worlds) await w.emit('session_shutdown'); });
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => boolean) => {
  const end = Date.now() + 8000;
  while (!ok() && Date.now() < end) await sleep(10);
  assert.ok(ok(), what);
};

interface World {
  paths: DataPaths;
  provider: Provider;
  handlers: Map<string, ((event: any, ctx: any) => unknown)[]>;
  ctx: any;
  /** What pi did: the compactions it appended and the ones it ran its own default for. */
  appended: any[];
  defaults: any[];
  compactions: { customInstructions?: string }[];
  notices: [string, string?][];
  entries: any[];
  state: { tokens: number | null; idle: boolean; hasUI: boolean; provider: string; model: string; abort: AbortController; beforeCompact?: () => void; beforeTimer?: () => void };
  emit(event: string, data?: object): Promise<void>;
  /** One turn of the conversation, as pi's agent loop makes it, then `agent_end`. */
  turn(text: string): Promise<AssistantMessage>;
  log(): any[];
  trace(): any[];
}

function setup(script: unknown[], options: { idle?: IdleCompaction; trace?: boolean; delayMs?: number; openTrace?: typeof openTrace; extraUsage?: 'ask' | 'strict' | 'allow' } = {}): World {
  const paths = dataPaths(join(scratch('ppc-idle-ext-'), 'data'));
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), `#!/bin/sh\nif [ "$1" = --version ]; then echo "${CLAUDE_CODE_VERSION} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o700 });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake' } }));
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  writeClaudeSettings(paths.data, { claudeCodeContext: false, extraUsage: options.extraUsage ?? 'strict', trace: options.trace ?? true, idleCompaction: options.idle ?? '200k' });

  const providers: Provider[] = [];
  const handlers = new Map<string, ((event: any, ctx: any) => unknown)[]>();
  const appended: any[] = [];
  const defaults: any[] = [];
  const compactions: { customInstructions?: string }[] = [];
  const notices: [string, string?][] = [];
  const entries: any[] = [];
  const state: World['state'] = { tokens: 250_000, idle: true, hasUI: true, provider: PROVIDER_ID, model: MODEL, abort: new AbortController() };
  const ctx: any = {
    get hasUI() { return state.hasUI; },
    get model() { return { provider: state.provider, id: state.model }; },
    isIdle: () => state.idle,
    getContextUsage: () => state.tokens === null ? undefined : { tokens: state.tokens, contextWindow: 400_000, percent: 0 },
    sessionManager: { getSessionId: () => SESSION, getBranch: () => entries },
    ui: { notify: (m: string, t?: string) => { notices.push([m, t]); }, confirm: async () => false, input: async () => undefined, select: async () => undefined },
    // pi's `compact`: the handlers decide, else its own default; ends in onComplete or onError.
    compact(opts: { customInstructions?: string; onComplete?: (r: any) => void; onError?: (e: Error) => void }) {
      compactions.push({ customInstructions: opts.customInstructions });
      void (async () => {
        state.beforeCompact?.();
        const event = {
          type: 'session_before_compact', reason: 'manual', willRetry: false, customInstructions: opts.customInstructions, signal: state.abort.signal,
          preparation: { firstKeptEntryId: 'kept-1', tokensBefore: state.tokens ?? 0, messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false },
          branchEntries: [...entries],
        };
        let result: any;
        for (const h of handlers.get('session_before_compact') ?? []) result = (await h(event, ctx)) ?? result;
        if (result?.cancel) return opts.onError?.(new Error('Compaction cancelled'));
        if (!result?.compaction) { defaults.push(event); return opts.onError?.(new Error('default compaction is not run by this fake')); }
        appended.push(result.compaction);
        opts.onComplete?.({ ...result.compaction, estimatedTokensAfter: 1000 });
      })();
    },
  };
  const pi: any = {
    registerProvider: (p: Provider) => providers.push(p),
    registerCommand: () => {},
    registerTool: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
  };
  createExtension({ paths, gentleConfigHome: null, idleCompactionDelayMs: options.delayMs ?? DELAY, ...(options.openTrace ? { openTrace: options.openTrace } : {}) })(pi);
  const emit = async (event: string, data: object = {}) => { for (const h of handlers.get(event) ?? []) await h({ type: event, ...data }, ctx); };
  const logFile = join(paths.configDir, 'log.jsonl');
  const traceFile = join(paths.traceDir, `${SESSION}.jsonl`);
  const messages: Message[] = [];
  const world: World = {
    paths, provider: providers[0]!, handlers, ctx, appended, defaults, compactions, notices, entries, state, emit,
    async turn(text) {
      messages.push(user(text));
      entries.push({ type: 'message', message: messages.at(-1) });
      const model = providers[0]!.getModels().find((m) => m.id === MODEL)!;
      const stream = providers[0]!.streamSimple(model, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }), { sessionId: SESSION });
      for await (const _ of stream) { /* drain */ }
      const answer = await stream.result();
      messages.push(answer);
      entries.push({ type: 'message', message: answer });
      await emit('agent_end', { messages: [answer] });
      return answer;
    },
    log: () => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [],
    trace: () => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [],
  };
  worlds.push(world);
  return world;
}

const userInputs = (w: World) => w.log().filter((l) => l.kind === 'stdin' && l.msg.type === 'user').map((l) => l.msg.message.content);
const SCRIPT = [{ steps: [{ text: 'one' }, { text: 'two' }, { text: '## 1. Primary Request and Intent\nSUMMARY-BODY', usage: { cache_read_input_tokens: 240_000, cache_creation_input_tokens: 50, input_tokens: 3 } }] }];

test('the delay is the provider\'s warm idle time minus five minutes, so 50 minutes', () => {
  assert.equal(WARM_IDLE_MS, 55 * 60_000);
  assert.equal(IDLE_COMPACTION_LEAD_MS, 5 * 60_000);
  assert.equal(IDLE_COMPACTION_DELAY_MS, 50 * 60_000);
});

test('S1+S2: idle with a long conversation, the summary is asked as a continuation and becomes pi\'s compaction, with a notice and a trace event', async () => {
  const w = setup(SCRIPT);
  await w.turn('hello');
  await w.turn('second');
  assert.equal(w.compactions.length, 0, 'not at the end of the turn: only when it has been idle');
  await until('the idle compaction', () => w.appended.length === 1);

  assert.equal(w.compactions.length, 1);
  assert.match(w.compactions[0]!.customInstructions!, /^[0-9a-f-]{36}$/, 'pi\'s compaction carries a marker of ours, not instructions');
  const [compaction] = w.appended;
  assert.equal(compaction.summary, '## 1. Primary Request and Intent\nSUMMARY-BODY');
  assert.equal(compaction.firstKeptEntryId, 'kept-1', 'pi\'s own cut');
  assert.equal(compaction.tokensBefore, 250_000);
  assert.deepEqual([compaction.usage.cacheRead, compaction.usage.cacheWrite, compaction.usage.input], [240_000, 50, 3], 'the usage of the summary turn, for pi\'s totals');
  assert.deepEqual(compaction.details, { idleCompaction: true });
  assert.equal(w.defaults.length, 0);
  assert.deepEqual(w.notices, [['Compacted while idle: 250,000 tokens summarized', 'info']]);

  // The request: the conversation's last request plus one user message, in the process that holds it.
  assert.equal(w.log().filter((l) => l.kind === 'spawn').length, 1);
  assert.deepEqual(userInputs(w), [[{ type: 'text', text: 'hello' }], [{ type: 'text', text: 'second' }], [{ type: 'text', text: SUMMARY_REQUEST }]]);
  assert.equal(w.log().filter((l) => l.kind === 'spawn')[0].env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined, 'no maxTokens');
  const nine = ['Primary Request and Intent', 'Key Technical Concepts', 'Files and Code Sections', 'Errors and Fixes', 'Problem Solving', 'All User Messages', 'Pending Tasks', 'Current Work', 'Optional Next Step'];
  let from = 0;
  for (const title of nine) { const at = SUMMARY_REQUEST.indexOf(title, from); assert.ok(at >= from, title); from = at; }
  assert.match(SUMMARY_REQUEST, /Do not call any tools/);
  assert.match(SUMMARY_REQUEST, /Reply only with the summary/);

  const [event] = w.trace().filter((e) => e.event === 'idle-compaction');
  assert.deepEqual(Object.keys(event).sort(), ['cacheRead', 'cacheWrite', 'duration', 'event', 'input', 'outcome', 'output', 't', 'tokensBefore']);
  assert.deepEqual([event.outcome, event.tokensBefore, event.cacheRead, event.cacheWrite, event.input], ['compacted', 250_000, 240_000, 50, 3]);
  assert.equal(typeof event.duration, 'number');
  assert.ok(!readFileSync(join(w.paths.traceDir, `${SESSION}.jsonl`), 'utf8').includes('SUMMARY-BODY'), 'metadata only, never the summary');
  assert.equal(w.compactions.length, 1, 'once: nothing reschedules it until the next run ends');
  await sleep(DELAY * 3);
  assert.equal(w.compactions.length, 1);
});

test('one trace writer: the extension opens the trace once, and the turns and the idle compaction event go through it', async () => {
  let opened = 0;
  const w = setup(SCRIPT, { openTrace: (...args) => { opened++; return openTrace(...args); } });
  await w.turn('hello');
  await w.turn('second');
  await until('the idle compaction', () => w.appended.length === 1);
  assert.equal(opened, 1);
  const events = w.trace().map((e) => e.event);
  assert.ok(events.includes('turn') && events.includes('idle-compaction'), 'both kinds of event are in the session\'s trace');
});

test('S1: it does not fire below the threshold, and the values of the setting are the thresholds', async () => {
  for (const [idle, tokens, fires] of [['200k', 199_999, false], ['200k', 200_000, true], ['100k', 100_000, true], ['100k', 99_999, false], ['300k', 250_000, false], ['300k', 300_000, true]] as const) {
    const w = setup(SCRIPT, { idle });
    w.state.tokens = tokens;
    await w.turn('hello');
    if (fires) await until(`${idle} at ${tokens}`, () => w.compactions.length === 1);
    else { await sleep(DELAY * 4); assert.equal(w.compactions.length, 0, `${idle} at ${tokens}`); }
  }
});

test('S1: it does not fire with the setting off, without a UI, on another provider, with an unknown size, or while pi is busy', async () => {
  const cases: [string, (w: World) => void, IdleCompaction?][] = [
    ['off', () => {}, 'off'],
    ['no UI (print mode)', (w) => { w.state.hasUI = false; }],
    ['another provider', (w) => { w.state.provider = 'anthropic'; }],
    ['unknown context size', (w) => { w.state.tokens = null; }],
    ['not idle when it fires', (w) => { w.state.idle = false; }],
    // gentle-pi runs its subagents in RPC mode, where pi reports a UI; it marks them with this variable.
    ['a Gentle Shell subagent', () => { process.env.GENTLE_PI_AGENTS_CHILD = '1'; }],
    // The timer's clock stops while the machine sleeps; the cache's does not. An hour later on the wall clock, it is gone.
    ['woken after the cache expired', (w) => { const real = Date.now; w.state.beforeTimer = () => { Date.now = () => real() + 3_600_000; }; }],
  ];
  for (const [name, change, idle] of cases) {
    const w = setup(SCRIPT, { ...(idle ? { idle } : {}) });
    const now = Date.now;
    change(w);
    try {
      await w.turn('hello');
      w.state.beforeTimer?.();
      await sleep(DELAY * 4);
    } finally {
      Date.now = now;
      delete process.env.GENTLE_PI_AGENTS_CHILD;
    }
    assert.equal(w.compactions.length, 0, name);
    assert.equal(w.log().filter((l) => l.kind === 'spawn').length, 1, `${name}: only the turn's process`);
    assert.deepEqual(userInputs(w), [[{ type: 'text', text: 'hello' }]], `${name}: no summary request`);
  }
});

test('S1: the setting is read when it fires, so turning it off while waiting stops it', async () => {
  const w = setup(SCRIPT, { delayMs: 150 });
  await w.turn('hello');
  writeClaudeSettings(w.paths.data, { claudeCodeContext: false, extraUsage: 'strict', idleCompaction: 'off' });
  await sleep(400);
  assert.equal(w.compactions.length, 0);
});

test('S1: it does not fire when this session was not served by the provider (a restarted pi), or the last turn ended in a tool call', async () => {
  const w = setup([{ steps: [{ toolCalls: [{ name: 'read_note', args: { name: 'x' } }] }] }]);
  await w.turn('hello');
  await sleep(DELAY * 4);
  assert.equal(w.compactions.length, 0, 'the answer was a tool call: the conversation is not at rest');
  const fresh = setup(SCRIPT);
  await fresh.emit('agent_end', { messages: [] });
  await sleep(DELAY * 4);
  assert.equal(fresh.compactions.length, 0, 'nothing recorded for this session');
});

test('S1: any activity cancels it: a prompt, a run, a model change, a compaction, the end of the session or a new one', async () => {
  for (const event of ['input', 'agent_start', 'model_select', 'session_shutdown', 'session_start', 'session_compact']) {
    const w = setup(SCRIPT, { delayMs: 120 });
    await w.turn('hello');
    await sleep(20);
    await w.emit(event);
    await sleep(350);
    assert.equal(w.compactions.length, 0, event);
  }
  // pi's own compaction of another origin (here a threshold one) ends the wait too.
  const w = setup(SCRIPT, { delayMs: 120 });
  await w.turn('hello');
  await w.emit('session_before_compact', { reason: 'threshold', customInstructions: undefined, branchEntries: [], preparation: {}, signal: new AbortController().signal });
  await sleep(350);
  assert.equal(w.compactions.length, 0, 'session_before_compact of pi');
});

test('S1: a run that ends before it fires starts the wait again; only the last wait counts', async () => {
  const w = setup(SCRIPT, { delayMs: 400 });
  await w.turn('hello');
  await sleep(250);
  await w.turn('second');
  await sleep(250);
  assert.equal(w.compactions.length, 0, 'the first wait was cancelled by the second run');
  await until('the second wait', () => w.appended.length === 1);
  assert.equal(w.compactions.length, 1);
});

test('S2: a summary turn that calls a tool cancels the compaction: nothing falls back to pi\'s default, the owner is told, the trace says why', async () => {
  const w = setup([{ steps: [{ text: 'one' }, { text: 'two' }, { toolCalls: [{ name: 'read_note', args: { name: 'x' } }] }] }]);
  await w.turn('hello');
  await w.turn('second');
  await until('the cancel', () => w.notices.length === 1);
  assert.deepEqual([w.appended.length, w.defaults.length], [0, 0]);
  assert.deepEqual(w.notices[0]![1], 'warning');
  assert.match(w.notices[0]![0], /^Idle compaction skipped: the model called a tool instead of writing the summary\./);
  const [event] = w.trace().filter((e) => e.event === 'idle-compaction');
  assert.deepEqual([event.outcome, event.reason, event.tokensBefore], ['cancelled', 'tool-call', 250_000]);
  assert.deepEqual([event.cacheRead, event.cacheWrite], [null, null]);
  await sleep(DELAY * 3);
  assert.equal(w.compactions.length, 1, 'it does not try again until the conversation goes on');
  assert.equal(w.trace().filter((e) => e.event === 'idle-compaction').length, 1, 'once, though pi\'s own error followed');
});

test('S2: a summary billed to Extra Usage in ask mode cancels the compaction without asking: the owner is told why, the dialog never shows, and the trace says so', async () => {
  const w = setup([{ steps: [{ text: 'one' }, { overageInUse: true, text: 'SUMMARY' }] }], { extraUsage: 'ask' });
  const asked: string[] = [];
  w.ctx.ui.confirm = async (title: string) => { asked.push(title); return true; };
  await w.turn('hello');
  await until('the cancel', () => w.notices.length === 1);
  assert.deepEqual([w.appended.length, w.defaults.length], [0, 0]);
  assert.deepEqual(asked, [], 'no Extra Usage dialog');
  assert.deepEqual(w.notices[0], ['Idle compaction skipped: the summary would be billed to Extra Usage, which is not asked while you are away. The conversation is as it was; pi\'s own compaction still applies when it needs it.', 'warning']);
  const [event] = w.trace().filter((e) => e.event === 'idle-compaction');
  assert.deepEqual([event.outcome, event.reason], ['cancelled', 'extra-usage']);
});

test('S2: a summary turn that fails or is empty cancels the compaction with its reason', async () => {
  for (const [step, reason, text] of [[{ error: 'boom' }, 'error', /the summary request failed \(claude: boom\)/], [{ text: '   ' }, 'empty', /the summary was empty/]] as const) {
    const w = setup([{ steps: [{ text: 'one' }, step] }]);
    await w.turn('hello');
    await until(reason, () => w.notices.length === 1);
    assert.equal(w.appended.length, 0);
    assert.match(w.notices[0]![0], text);
    assert.equal(w.trace().find((e) => e.event === 'idle-compaction').reason, reason);
    assert.ok(!JSON.stringify(w.trace()).includes('boom'), 'the trace holds the enumerated reason, not the error text');
  }
});

test('S2: an abort of the compaction (Escape) cancels the summary turn without a notice, and the queued prompt goes on a conversation as it was', async () => {
  const w = setup([{ steps: [{ text: 'one' }, { text: 'slow summary', slowMs: 400 }] }]);
  await w.turn('hello');
  await until('the summary request', () => userInputs(w).length === 2);
  w.state.abort.abort();
  await until('the cancel', () => w.trace().some((e) => e.event === 'idle-compaction'));
  assert.deepEqual([w.appended.length, w.defaults.length, w.notices.length], [0, 0, 0]);
  assert.deepEqual(w.trace().find((e) => e.event === 'idle-compaction').outcome, 'cancelled');
  assert.equal(w.trace().find((e) => e.event === 'idle-compaction').reason, 'aborted');
});

test('S2: a conversation that pi\'s history left after the wait began (a note, a shell output or a prompt after the answer) is not summarized, and nothing is sent', async () => {
  const note = () => ({ type: 'message', message: { role: 'bashExecution', command: 'ls', output: 'x', timestamp: Date.now() } });
  // Before it fires: it does not apply.
  const early = setup(SCRIPT, { delayMs: 120 });
  await early.turn('hello');
  early.entries.push(note());
  await sleep(350);
  assert.equal(early.compactions.length, 0);
  // After pi started the compaction, before the handler read the history: cancelled with its reason.
  const w = setup(SCRIPT);
  w.state.beforeCompact = () => { w.entries.push(note()); };
  await w.turn('hello');
  await until('the cancel', () => w.notices.length === 1);
  assert.match(w.notices[0]![0], /^Idle compaction skipped: the conversation changed after its last answer\./);
  assert.equal(w.trace().find((e) => e.event === 'idle-compaction').reason, 'conversation-changed');
  assert.deepEqual(userInputs(w), [[{ type: 'text', text: 'hello' }]], 'nothing was sent');
  assert.deepEqual([w.appended.length, w.defaults.length], [0, 0]);
});

test('S2: a model that changed since the last answer is not summarized, and nothing is sent', async () => {
  const early = setup(SCRIPT, { delayMs: 120 });
  await early.turn('hello');
  early.state.model = 'claude-sonnet-5-5';
  await sleep(350);
  assert.equal(early.compactions.length, 0, 'the wait does not apply to another model');
  const w = setup(SCRIPT);
  w.state.beforeCompact = () => { w.state.model = 'claude-sonnet-5-5'; };
  await w.turn('hello');
  await until('the cancel', () => w.notices.length === 1);
  assert.match(w.notices[0]![0], /^Idle compaction skipped: the model changed\./);
  assert.equal(w.trace().find((e) => e.event === 'idle-compaction').reason, 'model-changed');
  assert.deepEqual(userInputs(w), [[{ type: 'text', text: 'hello' }]]);
  assert.deepEqual([w.appended.length, w.defaults.length], [0, 0]);
});

test('S2: /compact, threshold and overflow compactions stay pi\'s own: the handler answers nothing and sends nothing', async () => {
  const w = setup(SCRIPT, { delayMs: 60_000 });
  await w.turn('hello');
  const before = userInputs(w).length;
  const handler = w.handlers.get('session_before_compact')!;
  assert.equal(handler.length, 1);
  const signal = new AbortController().signal;
  for (const event of [
    { reason: 'manual', customInstructions: undefined }, { reason: 'manual', customInstructions: 'focus on the tests' },
    { reason: 'threshold', customInstructions: undefined }, { reason: 'overflow', customInstructions: undefined, willRetry: true },
  ]) {
    assert.equal(await handler[0]!({ type: 'session_before_compact', branchEntries: [...w.entries], preparation: { tokensBefore: 1, firstKeptEntryId: 'k' }, signal, willRetry: false, ...event }, w.ctx), undefined, JSON.stringify(event));
  }
  assert.equal(userInputs(w).length, before, 'no request');
  assert.equal(w.trace().filter((e) => e.event === 'idle-compaction').length, 0);
  assert.deepEqual(w.notices, []);
});

test('S2: while an idle compaction runs, another compaction (/compact with its own instructions, a forged marker) is still pi\'s own', async () => {
  const w = setup([{ steps: [{ text: 'one' }, { text: 'slow summary', slowMs: 200 }] }]);
  await w.turn('hello');
  await until('the summary request', () => w.compactions.length === 1 && userInputs(w).length === 2);
  const handler = w.handlers.get('session_before_compact')![0]!;
  for (const customInstructions of [undefined, 'focus on the tests', '00000000-0000-4000-8000-000000000000']) {
    assert.equal(await handler({ type: 'session_before_compact', reason: 'manual', customInstructions, branchEntries: [...w.entries], preparation: {}, signal: new AbortController().signal }, w.ctx), undefined, String(customInstructions));
  }
  assert.equal(userInputs(w).length, 2, 'no second summary request');
  await until('the idle compaction ends', () => w.appended.length === 1);
  assert.equal(w.appended[0].summary, 'slow summary');
});

test('S4: pi\'s own refusal of the compaction (nothing to compact) is a failed attempt: noted once, with a warning', async () => {
  const w = setup(SCRIPT);
  w.ctx.compact = (opts: { onError?: (e: Error) => void; customInstructions?: string }) => { w.compactions.push({ customInstructions: opts.customInstructions }); opts.onError?.(new Error('Nothing to compact (session too small)')); };
  await w.turn('hello');
  await until('the failure', () => w.notices.length === 1);
  assert.deepEqual(w.notices[0], ['Idle compaction did not run: Nothing to compact (session too small)', 'warning']);
  const [event] = w.trace().filter((e) => e.event === 'idle-compaction');
  assert.deepEqual([event.outcome, event.reason], ['failed', 'pi-error']);
});

test('S4: with the trace off nothing is written, and the notice is shown all the same', async () => {
  const w = setup(SCRIPT, { trace: false });
  await w.turn('hello');
  await until('the idle compaction', () => w.appended.length === 1);
  assert.deepEqual(w.notices, [['Compacted while idle: 250,000 tokens summarized', 'info']]);
  assert.equal(existsSync(w.paths.traceDir), false);
});

test('the answer pi\'s history must end with: the recorded assistant message, with nothing that adds to the context after it', () => {
  const end = { model: { provider: PROVIDER_ID, id: MODEL }, timestamp: 42, responseId: 'msg_1' };
  const answer = { type: 'message', message: { role: 'assistant', timestamp: 42, responseId: 'msg_1' } };
  const note = (type: string) => ({ type });
  assert.equal(endsWithAnswer([{ type: 'message', message: { role: 'user' } }, answer], end), true);
  assert.equal(endsWithAnswer([answer, note('model_change'), note('thinking_level_change'), note('label'), note('custom'), note('usage')], end), true, 'bookkeeping entries are not context');
  assert.equal(endsWithAnswer([answer, { type: 'message', message: { role: 'user' } }], end), false);
  assert.equal(endsWithAnswer([answer, note('custom_message')], end), false);
  assert.equal(endsWithAnswer([answer, note('compaction')], end), false);
  assert.equal(endsWithAnswer([{ type: 'message', message: { role: 'assistant', timestamp: 43, responseId: 'msg_1' } }], end), false);
  assert.equal(endsWithAnswer([{ type: 'message', message: { role: 'assistant', timestamp: 42, responseId: 'msg_2' } }], end), false);
  assert.equal(endsWithAnswer([{ type: 'message', message: { role: 'assistant', timestamp: 42 } }], { ...end, responseId: undefined }), true);
  assert.equal(endsWithAnswer([], end), false);
});
