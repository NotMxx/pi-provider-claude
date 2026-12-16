// The extension as pi loads it, with a fake `pi` that records what is registered and a fake UI context. The binary is
// the scripted fake behind a wrapper that answers `--version` with the pin; nothing downloads or signs in for real.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOT_MAC, scriptTest as nodeTest } from './fixtures/platform.ts';
import { normalizeContext, type AssistantMessageEvent, type Message, type Provider } from '@earendil-works/pi-ai';
import { binaryPath, claudePlatform, DownloadDeclined, PINNED } from '../src/binary.ts';
import { CLAUDE_CODE_VERSION, dataPaths, PROVIDER_ID, type DataPaths } from '../src/env.ts';
import { createExtension, ownerOf, type ExtensionOptions } from '../src/extension.ts';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { writeClaudeSettings } from '../src/settings.ts';
import { createLimiter, WEB_CONCURRENCY, type Limiter } from '../src/web/limit.ts';
import { EXTRA_USAGE_WARNING } from '../src/provider/provider.ts';
import { scratch } from './fixtures/scratch.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 15_000 }, fn);
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
const FAKE_RUN = join(import.meta.dirname, 'fixtures', 'fake-claude-run.mjs');
// Opus 5.5 first: pi (and Gentle Shell's subagents without a route) takes the first model when none is set.
const PLUGIN_MODELS = ['claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5', 'claude-opus-5', 'claude-sonnet-5'];

/** A fake pi API recording registrations, and a UI context recording what the extension shows and asks. */
function load(paths: DataPaths, ui: { confirm?: boolean[]; inputs?: (string | undefined)[]; selects?: (string | undefined)[] } = {}, otherTools: string[] = [], ensureBinary?: ExtensionOptions['ensureBinary'], gentleConfigHome: string | null = null, now?: () => number, limiter?: Limiter, more: Partial<ExtensionOptions> = {}) {
  const providers: Provider[] = [];
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const shown: { notify: [string, string?][]; confirm: [string, string][]; input: string[]; select: [string, string[]][]; status: [string, string | undefined][] } = { notify: [], confirm: [], input: [], select: [], status: [] };
  const confirms = [...(ui.confirm ?? [])];
  const inputs = [...(ui.inputs ?? [])];
  // A select answer is the start of the option chosen; undefined is a cancel.
  const selects = [...(ui.selects ?? [])];
  let sessionId = 'session-1';
  const ctx: any = {
    hasUI: true,
    ui: {
      notify: (m: string, t?: string) => { shown.notify.push([m, t]); },
      setStatus: (key: string, text: string | undefined) => { shown.status.push([key, text]); },
      confirm: async (title: string, message: string) => { shown.confirm.push([title, message]); return confirms.shift() ?? false; },
      input: async (title: string) => { shown.input.push(title); return inputs.shift(); },
      select: async (title: string, options: string[]) => {
        shown.select.push([title, options]);
        const start = selects.shift();
        return start === undefined ? undefined : options.find((o) => o.startsWith(start));
      },
    },
    // As ExtensionContext's `model`: the active model, ours unless a test switches it.
    model: { provider: PROVIDER_ID, id: 'claude-opus-5-5' } as { provider: string; id: string } | undefined,
    sessionManager: { getSessionId: () => sessionId },
  };
  // pi's active tools: another package's first, then the extension's as it registers them.
  const active: string[] = [...otherTools];
  const activeSets: string[][] = [];
  // pi's event bus: what is emitted on it is recorded, and subscribers get it (no replay, as in pi).
  const emitted: { event: string; payload: any }[] = [];
  const events = {
    emit: (event: string, payload: unknown) => { emitted.push({ event, payload }); },
    on: () => () => {},
  };
  const pi: any = {
    events,
    registerProvider: (p: Provider) => providers.push(p),
    registerCommand: (name: string, options: unknown) => commands.set(name, options),
    registerTool: (tool: any) => { tools.set(tool.name, tool); active.push(tool.name); },
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => { active.splice(0, active.length, ...names); activeSets.push([...names]); },
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
  };
  // The sign-in is the file here, as on Linux and Windows; the macOS tests say `platform: 'darwin'`.
  createExtension({ paths, ensureBinary, gentleConfigHome, platform: NOT_MAC, ...(now ? { now } : {}), ...(limiter ? { limiter } : {}), ...more })(pi);
  const emit = async (event: string, data: object = {}) => { for (const h of handlers.get(event) ?? []) await h({ type: event, ...data }, ctx); };
  /** Runs a registered tool as pi's agent loop would. */
  const callTool = (name: string, params: unknown, signal?: AbortSignal) => tools.get(name).execute('call-1', params, signal, undefined, ctx);
  return { providers, commands, tools, handlers, shown, ctx, emit, emitted, callTool, active, activeSets, setSession: (id: string) => { sessionId = id; }, setProvider: (provider: string | undefined) => { ctx.model = provider === undefined ? undefined : { provider, id: 'some-model' }; } };
}

/**
 * The web tools' stand-in (fake-claude-run.mjs) as the installed pinned binary, signed in, behaving as `mode`. Its copy
 * sits in its own folder, where it records each run in `record.json`.
 */
function installWeb(paths: DataPaths, mode: string) {
  const dir = scratch('ppc-ext-web-');
  copyFileSync(FAKE_RUN, join(dir, 'claude.mjs'));
  writeFileSync(join(dir, 'mode'), mode);
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), `#!/bin/sh\nif [ "$1" = --version ]; then echo "${CLAUDE_CODE_VERSION} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" "${join(dir, 'claude.mjs')}" "$@"\n`, { mode: 0o700 });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake' } }));
  return { starts: () => (existsSync(join(dir, 'starts.log')) ? readFileSync(join(dir, 'starts.log'), 'utf8').length : 0), ran: () => existsSync(join(dir, 'record.json')), record: () => JSON.parse(readFileSync(join(dir, 'record.json'), 'utf8')), reset: () => rmSync(join(dir, 'record.json'), { force: true }) };
}

/** The scripted fake as the installed pinned binary, signed in, following `script`. */
function install(paths: DataPaths, script: unknown[]) {
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), `#!/bin/sh\nif [ "$1" = --version ]; then echo "${CLAUDE_CODE_VERSION} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o700 });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake' } }));
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
}

async function turn(provider: Provider, messages: Message[], sessionId = 'session-1', modelId = 'claude-haiku-5-5') {
  const model = provider.getModels().find((m) => m.id === modelId)!;
  const stream = provider.streamSimple(model, normalizeContext({ systemPrompt: 'You are pi.', messages }), { sessionId });
  const kinds: string[] = [];
  for await (const e of stream as AsyncIterable<AssistantMessageEvent>) kinds.push(e.type);
  return { kinds, msg: await stream.result() };
}
const user = (text: string): Message => ({ role: 'user', content: text, timestamp: 1 });

test('the extension registers the claude-subscription provider with the plugin\'s models and the /claude-* commands, and starts nothing', () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths);
  assert.equal(pi.providers.length, 1);
  const [provider] = pi.providers;
  assert.equal(provider!.id, PROVIDER_ID);
  assert.deepEqual(provider!.getModels().map((m) => m.id), PLUGIN_MODELS);
  for (const m of provider!.getModels()) {
    assert.equal(m.provider, PROVIDER_ID);
    assert.deepEqual([m.contextWindow, m.maxTokens, m.reasoning, m.input], [400_000, 128_000, true, ['text', 'image']], 'pi compacts near 400K by default, as Claude Code does');
    assert.deepEqual(m.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 'a subscription, not per-token billing');
    assert.equal(m.promptCache, undefined, 'no cache warming requests on the plan');
  }
  assert.deepEqual([...pi.commands.keys()], ['claude-login', 'claude-logout', 'claude-status', 'claude-settings', 'claude-trace']);
  assert.deepEqual([...pi.tools.keys()], ['claude_web_search', 'claude_web_fetch']);
  assert.deepEqual([...pi.handlers.keys()].sort(), ['agent_end', 'agent_start', 'input', 'model_select', 'session_before_compact', 'session_compact', 'session_shutdown', 'session_start']);
  assert.equal(existsSync(paths.data), false, 'loading writes nothing');
});

test('the provider is configured without any key, since the sign-in is Claude Code\'s own', async () => {
  const pi = load(dataPaths(join(scratch('ppc-ext-'), 'data')));
  const resolved = await pi.providers[0]!.auth.apiKey!.resolve({ ctx: {} as any, signal: new AbortController().signal });
  assert.deepEqual(resolved, { auth: {}, source: 'Claude Code login (/claude-login)' });
});

test('a turn without the binary ends with an error telling the owner to run /claude-login, and downloads nothing', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths);
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.deepEqual(r.kinds, ['error']);
  assert.equal(r.msg.stopReason, 'error');
  assert.equal(r.msg.errorMessage, `Claude Code ${CLAUDE_CODE_VERSION} is not installed for pi-provider-claude. Run /claude-login: it asks before downloading it (about ${Math.round(Math.max(...Object.values(PINNED).map((p) => p.bytes!)) / (1024 * 1024))} MB) and then signs you in to your Claude subscription.`);
  assert.equal(existsSync(paths.binDir), false);
});

/** The scripted fake as the binary a former pin left (`version`), signed in; the pin itself is not downloaded. */
function installPrevious(paths: DataPaths, version: string, script: unknown[]) {
  mkdirSync(join(paths.binDir, version), { recursive: true });
  writeFileSync(join(paths.binDir, version, 'claude'), `#!/bin/sh\nif [ "$1" = --version ]; then echo "${version} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o700 });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake' } }));
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
}

const settle = () => new Promise((r) => setTimeout(r, 100));
/** Waits until `done` holds: the offer runs unawaited, and checks the binary's version first (slow on a busy runner). */
async function until(done: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
}

test('after a new pin, turns keep using the previous Claude Code until the owner downloads the new one', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installPrevious(paths, '2.1.300', [{ steps: [{ text: 'Still here.' }] }]);
  const pi = load(paths);
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.deepEqual(r.msg.content, [{ type: 'text', text: 'Still here.' }], r.msg.errorMessage);
  await pi.emit('session_shutdown');
});

test('S4: when another session replaced the pin, a turn says to restart this session instead of to download, and runs nothing newer', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installPrevious(paths, '99.0.0', [{ steps: [{ text: 'must not run' }] }]);
  const pi = load(paths);
  const message = `Claude Code ${CLAUDE_CODE_VERSION} was replaced by an update from another pi session (99.0.0 is installed). Restart this session to use it.`;
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.deepEqual(r.kinds, ['error']);
  assert.equal(r.msg.errorMessage, message);
  await assert.rejects(pi.callTool('claude_web_search', { query: 'q' }), (error: Error) => error.message.includes(message) && !/Run \/claude-login/.test(error.message));
  // An older version still runs, as before: the turns keep going on what a former pin left.
  installPrevious(paths, '2.1.300', [{ steps: [{ text: 'Still here.' }] }]);
  const again = await turn(pi.providers[0]!, [user('Hi')]);
  assert.deepEqual(again.msg.content, [{ type: 'text', text: 'Still here.' }], again.msg.errorMessage);
  await pi.emit('session_shutdown');
});

test('S4: a session start does not offer a download of a pin another session replaced, and says to restart', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installPrevious(paths, '2.1.300', []);
  installPrevious(paths, '99.0.0', []);
  const pi = load(paths, { confirm: [true] });
  await pi.emit('session_start');
  await until(() => pi.shown.notify.length > 0);
  assert.deepEqual(pi.shown.confirm, []);
  assert.deepEqual(pi.shown.notify.at(-1), [`Claude Code ${CLAUDE_CODE_VERSION} was replaced by an update from another pi session (99.0.0 is installed). Restart this session to use it.`, 'warning']);
  assert.equal(existsSync(binaryPath(paths)), false, 'nothing downloaded');
});

test('a session start offers the new Claude Code to a signed-in owner once; a yes downloads it and keeps the sign-in', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installPrevious(paths, '2.1.300', []);
  const downloads: unknown[] = [];
  const pi = load(paths, { confirm: [true] }, [], async (_p, options) => {
    downloads.push(options);
    if (options?.confirm && !(await options.confirm(`Claude Code ${CLAUDE_CODE_VERSION} needs a one-time download of about 148 MB (291 MB on disk). Download it now? (y/n)`))) throw new Error('declined');
    options?.say?.(`Claude Code ${CLAUDE_CODE_VERSION} is ready.`);
    return binaryPath(paths);
  });
  await pi.emit('session_start');
  await until(() => pi.shown.notify.length > 0);
  assert.deepEqual(pi.shown.confirm, [['Claude Code update', `Claude Code ${CLAUDE_CODE_VERSION} needs a one-time download of about 148 MB (291 MB on disk). Download it now? Until then pi keeps using Claude Code 2.1.300; your sign-in is kept.`]]);
  assert.equal(downloads.length, 1);
  assert.deepEqual(pi.shown.notify.at(-1), [`Claude Code ${CLAUDE_CODE_VERSION} is ready.`, 'info']);
  await pi.emit('session_start');
  await settle();
  assert.equal(pi.shown.confirm.length, 1, 'asked once per pi');
});

test('a no at session start downloads nothing and is not asked again in this pi; without a UI or a sign-in nothing is asked', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installPrevious(paths, '2.1.300', []);
  const pi = load(paths, { confirm: [false] }, [], async (_p, options) => {
    if (options?.confirm && !(await options.confirm('Download it now? (y/n)'))) throw new DownloadDeclined();
    throw new Error('no download expected');
  });
  await pi.emit('session_start');
  await until(() => pi.shown.notify.length > 0);
  assert.equal(pi.shown.confirm.length, 1);
  assert.deepEqual(pi.shown.notify.at(-1), [`Claude Code ${CLAUDE_CODE_VERSION} was not downloaded; pi keeps using 2.1.300. /claude-login downloads it.`, 'info']);
  await pi.emit('session_start');
  await settle();
  assert.equal(pi.shown.confirm.length, 1);

  const headless = load(paths, {}, [], async () => { throw new Error('no download expected'); });
  headless.ctx.hasUI = false;
  await headless.emit('session_start');
  rmSync(paths.configDir, { recursive: true, force: true });
  const signedOut = load(paths, {}, [], async () => { throw new Error('no download expected'); });
  await signedOut.emit('session_start');
  await settle();
  assert.deepEqual([headless.shown.confirm, signedOut.shown.confirm], [[], []]);
});

test('a turn with the binary but no sign-in tells the owner to run /claude-login', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'never' }] }]);
  const { rmSync } = await import('node:fs');
  rmSync(join(paths.configDir, '.credentials.json'));
  const r = await turn(load(paths).providers[0]!, [user('Hi')]);
  assert.match(r.msg.errorMessage!, /^Not signed in to Claude for pi-provider-claude\. Run \/claude-login/);
});

test('a signed-in turn streams through the provider pi registered, and session_shutdown stops the warm process', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  const pi = load(paths);
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.deepEqual(r.kinds, ['start', 'text_start', 'text_delta', 'text_end', 'done']);
  assert.deepEqual(r.msg.content, [{ type: 'text', text: 'Hello.' }]);
  const log = readFileSync(join(paths.configDir, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const pid = log.find((l) => l.kind === 'spawn').pid;
  assert.doesNotThrow(() => process.kill(pid, 0), 'warm after the turn');
  await pi.emit('session_shutdown');
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), 'stopped with the session');
});

test('extra usage, ask (default): pi\'s UI asks; a yes holds for this session, with a warning each billed turn; another session is asked again', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ overageInUse: true, text: 'one' }, { overageInUse: true, text: 'two' }, { overageInUse: true, text: 'three' }] }]);
  const pi = load(paths, { confirm: [true, false] });
  await pi.emit('session_start');
  const messages: Message[] = [user('Hi')];
  const first = await turn(pi.providers[0]!, messages);
  assert.deepEqual(first.msg.content, [{ type: 'text', text: 'one' }]);
  messages.push(first.msg, user('more'));
  assert.deepEqual((await turn(pi.providers[0]!, messages)).msg.content, [{ type: 'text', text: 'two' }]);
  assert.equal(pi.shown.confirm.length, 1, 'asked once for the session');
  assert.equal(pi.shown.confirm[0]![0], 'Claude Extra Usage');
  assert.deepEqual(pi.shown.notify, [[EXTRA_USAGE_WARNING, 'warning'], [EXTRA_USAGE_WARNING, 'warning']]);
  const other = await turn(pi.providers[0]!, [user('new')], 'session-2');
  assert.equal(pi.shown.confirm.length, 2);
  assert.match(other.msg.errorMessage!, /not accepted for this session/);
  await pi.emit('session_shutdown');
});

test('extra usage: allow-session in /claude-settings accepts it for the current session without asking', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ overageInUse: true, text: 'billed' }] }]);
  const pi = load(paths, { selects: ['Extra usage', 'allow-session', 'Done'] });
  pi.setSession('session-9');
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(pi.shown.notify.at(-1), ['Extra Usage is accepted for this pi session only, from the next Claude turn.', 'info']);
  const r = await turn(pi.providers[0]!, [user('Hi')], 'session-9');
  assert.deepEqual(r.msg.content, [{ type: 'text', text: 'billed' }]);
  assert.equal(pi.shown.confirm.length, 0);
  await pi.emit('session_shutdown');
});

test('commands print through pi\'s notifications and ask through its dialogs; a declined download downloads nothing', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths, { confirm: [false], selects: ['Claude Code context', 'on', 'Done'] });
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(pi.shown.select.map(([title]) => title), ['Claude settings', 'Claude Code context', 'Claude settings']);
  assert.deepEqual(pi.shown.notify, [["Claude Code context: on (Claude Code keeps its own system prompt and pi's is added to it); it applies from the next Claude turn.", 'info']]);
  await pi.commands.get('claude-login').handler('', pi.ctx);
  assert.equal(pi.shown.confirm[0]![0], 'Claude Code download');
  // The sizes are this machine's platform's.
  const pin = PINNED[claudePlatform()]!;
  const mb = (n: number) => Math.round(n / (1024 * 1024));
  assert.equal(pi.shown.confirm[0]![1], `Claude Code ${CLAUDE_CODE_VERSION} needs a one-time download of about ${mb(pin.bytes!)} MB (${mb(pin.unpacked!)} MB on disk). Download it now?`);
  assert.deepEqual(pi.shown.notify.at(-1), ['Sign-in cancelled; nothing was downloaded.', 'info']);
  assert.equal(existsSync(paths.binDir), false);
});

test('the web tools say what they use and take a query, or a URL and an optional question', () => {
  const pi = load(dataPaths(join(scratch('ppc-ext-'), 'data')));
  const search = pi.tools.get('claude_web_search');
  const fetch = pi.tools.get('claude_web_fetch');
  assert.match(search.description, /Claude Code's WebSearch/);
  assert.match(search.description, /one Haiku turn on your Claude plan per call/);
  assert.match(search.description, /up to 8 results/i);
  assert.match(search.description, /claude_web_fetch/, 'a result is read with the fetch tool');
  assert.match(fetch.description, /Claude Code's WebFetch/);
  assert.match(fetch.description, /one Haiku turn on your Claude plan per call/);
  assert.match(fetch.description, /untrusted/, 'a page is data, not instructions');
  assert.match(fetch.description, /24 KB.*narrower question/, 'the model knows the answer is cut, and what to do');
  assert.match(fetch.description, /without a question|no question|omit/i, 'the model knows the question is optional');
  for (const tool of [search, fetch]) assert.match(tool.promptSnippet, /Claude Code/);
  // Both descriptions and both snippets go in every request: 586 bytes before, kept under 500.
  const sent = [search, fetch].reduce((n, tool) => n + Buffer.byteLength(tool.description) + Buffer.byteLength(tool.promptSnippet), 0);
  assert.ok(sent <= 500, `descriptions and snippets are ${sent} bytes`);
  assert.deepEqual(search.parameters.required, ['query']);
  assert.deepEqual(Object.keys(fetch.parameters.properties).sort(), ['question', 'url']);
  assert.deepEqual(fetch.parameters.required, ['url']);
  for (const tool of [search, fetch]) {
    assert.deepEqual(tool.annotations, { readOnlyHint: true, openWorldHint: true }, `${tool.name} only reads, from the open web`);
  }
});

test('a web tool without the binary tells the owner to run /claude-login, and downloads nothing', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths);
  await assert.rejects(pi.callTool('claude_web_search', { query: 'q' }), /is not installed for pi-provider-claude\. Run \/claude-login/);
  assert.equal(existsSync(paths.binDir), false);
});

test('claude_web_search answers the results as a list, with the results in details, from one Claude Code run on Haiku', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'search-results');
  const out = await load(paths).callTool('claude_web_search', { query: 'node lts' });
  assert.deepEqual(out.content, [{ type: 'text', text: '1. Node.js 24\n   https://nodejs.org/24\n   LTS' }]);
  assert.deepEqual(out.details, { results: [{ title: 'Node.js 24', url: 'https://nodejs.org/24', snippet: 'LTS' }] });
  assert.deepEqual(out.usage, { input: 100, output: 20, cacheRead: 5, cacheWrite: 7, totalTokens: 132, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, 'pi counts the Haiku turn in the session totals');
  const seen = fake.record();
  assert.equal(seen.argv[seen.argv.indexOf('--model') + 1], 'claude-haiku-5-5');
  assert.equal(seen.argv[seen.argv.indexOf('--tools') + 1], 'WebSearch');
  assert.equal(seen.input, 'Search the web once for: node lts');
});

test('claude_web_fetch answers the page text from WebFetch', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'fetched');
  const out = await load(paths).callTool('claude_web_fetch', { url: 'https://example.com/a' });
  assert.deepEqual(out.content, [{ type: 'text', text: 'the page text' }]);
  assert.equal(out.usage.totalTokens, 132);
});

/**
 * A web stand-in whose run uses its allowed tool and answers exactly the text in `answer.json` (its copy sits in its own
 * folder, so a test sets the answer), as Claude Code does with a long page or a long list of results.
 */
function installAnswer(paths: DataPaths, answer: string) {
  const dir = scratch('ppc-ext-answer-');
  writeFileSync(join(dir, 'answer.json'), JSON.stringify(answer));
  writeFileSync(join(dir, 'claude.mjs'), [
    "import { readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "process.stdin.resume().on('data', () => {}).on('end', () => {",
    "  const argv = process.argv.slice(2);",
    "  const tool = argv[argv.indexOf('--tools') + 1];",
    "  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
    "  out({ type: 'assistant', message: { content: [{ type: 'server_tool_use', name: tool, input: {} }] } });",
    "  out({ type: 'result', is_error: false, result: JSON.parse(readFileSync(join(import.meta.dirname, 'answer.json'), 'utf8')), usage: { input_tokens: 1, output_tokens: 1 } });",
    '});',
  ].join('\n'));
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), `#!/bin/sh\nif [ "$1" = --version ]; then echo "${CLAUDE_CODE_VERSION} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" "${join(dir, 'claude.mjs')}" "$@"\n`, { mode: 0o700 });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake' } }));
}

const FETCH_CAP = 24 * 1024;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
/** What claude_web_fetch gives the model for a page answer. */
async function fetched(answer: string) {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installAnswer(paths, answer);
  const out = await load(paths).callTool('claude_web_fetch', { url: 'https://example.com/a', question: 'q' });
  assert.equal(out.content.length, 1);
  assert.equal(out.content[0].type, 'text');
  return out.content[0].text as string;
}

test('claude_web_fetch cuts a long answer to 24 KB in all, with a marker that says it was cut and how to get the rest', async () => {
  const text = await fetched('a'.repeat(100_000));
  assert.equal(bytes(text), FETCH_CAP, 'the answer and its marker fill 24 KB (24576 bytes) exactly');
  const [, kept, marker] = /^(a+)(\n[\s\S]*)$/.exec(text)!;
  assert.match(marker, /cut/);
  assert.match(marker, /narrower question/);
  assert.ok(kept.length > 24_000 && marker.length < 200, 'the marker is short and the page text is what the cap keeps');
  assert.equal(marker.startsWith('\n'), true, 'the marker is apart from the page text');
});

test('claude_web_fetch cuts on a character boundary: no multi-byte character is split at the limit', async () => {
  const marker = /^a+(\n[\s\S]*)$/.exec(await fetched('a'.repeat(100_000)))![1];
  const keep = FETCH_CAP - bytes(marker);
  // A character of 2, 3 and 4 bytes starting at every offset around the cut: the cut backs off to its start.
  for (const [char, size] of [['é', 2], ['€', 3], ['😀', 4]] as const) {
    for (let offset = 0; offset < size; offset++) {
      const before = keep - size + offset; // the character starts `size - offset` bytes before the cut, so the cut falls inside it when offset > 0
      const text = await fetched(`${'a'.repeat(before)}${char.repeat(200)}`);
      assert.ok(!text.includes('\uFFFD'), `${char} at ${offset}: no broken character`);
      assert.ok(bytes(text) <= FETCH_CAP, `${char} at ${offset}: within the limit`);
      assert.ok(bytes(text) > FETCH_CAP - size, `${char} at ${offset}: only the character that does not fit is dropped`);
      assert.ok(text.endsWith(marker), `${char} at ${offset}: ends with the marker`);
      const page = text.slice(0, -marker.length);
      assert.equal(page, `${'a'.repeat(before)}${char.repeat((bytes(page) - before) / size)}`, `${char} at ${offset}: whole characters of the page`);
    }
  }
});

test('claude_web_fetch leaves an answer within 24 KB as it is, even of multi-byte characters', async () => {
  const exact = `${'a'.repeat(FETCH_CAP - 3)}€`;
  assert.equal(bytes(exact), FETCH_CAP);
  assert.equal(await fetched(exact), exact, 'exactly at the limit');
  assert.equal(await fetched('the page says hi'), 'the page says hi');
  const accented = 'ñandú 日本語 😀\n'.repeat(500);
  assert.ok(bytes(accented) < FETCH_CAP);
  assert.equal(await fetched(accented), accented);
});

test('claude_web_search keeps its own cap on the results: at most 8, a snippet of at most 300 characters, and no 24 KB marker', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installAnswer(paths, JSON.stringify(Array.from({ length: 12 }, (_, n) => ({ title: `T${n}`, url: `https://example.com/${n}`, snippet: 's'.repeat(2000) }))));
  const out = await load(paths).callTool('claude_web_search', { query: 'q' });
  assert.equal(out.details.results.length, 8);
  assert.ok(out.details.results.every((r: { snippet: string }) => r.snippet === 's'.repeat(300)));
  assert.equal(out.content[0].text, out.details.results.map((r: { title: string; url: string; snippet: string }, i: number) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n'));
  assert.ok(!/cut/.test(out.content[0].text));
});

test('extra usage, ask (default): a billed web request asks pi\'s UI; a no stops it, and the session\'s later requests and turns stop before Claude Code', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  const pi = load(paths, { confirm: [false] });
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), { name: 'ClaudeRunError', message: /^Claude Code billing: .*not accepted for this session/ });
  assert.equal(pi.shown.confirm.length, 1);
  assert.equal(pi.shown.confirm[0]![0], 'Claude Extra Usage');
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_search', { query: 'q' }), /not accepted for this session/);
  assert.equal(fake.ran(), false, 'a declined session does not reach Claude Code again');
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.match(r.msg.errorMessage!, /not accepted for this session/, 'the provider honours the web tool\'s no');
  assert.equal(pi.shown.confirm.length, 1, 'asked once');
});

test('extra usage, ask: a yes holds for the session and warns; strict stops a billed web request without asking', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'billed');
  const pi = load(paths, { confirm: [true] });
  const out = await pi.callTool('claude_web_fetch', { url: 'https://example.com/a' });
  assert.deepEqual(out.content, [{ type: 'text', text: 'the answer' }]);
  assert.deepEqual(pi.shown.notify.at(-1), [EXTRA_USAGE_WARNING, 'warning']);
  await pi.callTool('claude_web_fetch', { url: 'https://example.com/b' });
  assert.equal(pi.shown.confirm.length, 1, 'the yes holds for this session');

  const strictPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(strictPaths, 'billed');
  writeFileSync(join(strictPaths.data, 'settings.json'), JSON.stringify({ extraUsage: 'strict' }));
  const strict = load(strictPaths, { confirm: [true] });
  await assert.rejects(strict.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  assert.equal(strict.shown.confirm.length, 0);
});

const BLOCKED = /Claude Code billing: .*Nothing was sent: this session stays stopped after its first request billed to Extra Usage \(extra usage: strict\)/;
const strictSettings = (paths: DataPaths) => writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ extraUsage: 'strict' }));

test('extra usage, strict: after the first billed web call the session\'s later web calls and turns fail before Claude Code starts; another session is not affected', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  strictSettings(paths);
  const pi = load(paths);
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  assert.equal(fake.ran(), true, 'the first call is the one that is billed');
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_search', { query: 'q' }), BLOCKED);
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/b' }), BLOCKED);
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.match(r.msg.errorMessage!, BLOCKED, 'a turn of the session stops too');
  assert.equal(fake.ran(), false, 'Claude Code was not started again');
  pi.setSession('session-2');
  await assert.rejects(pi.callTool('claude_web_search', { query: 'q' }), /extra usage: strict/);
  assert.equal(fake.ran(), true, 'another session starts Claude Code on its own');
  assert.equal(pi.shown.confirm.length, 0, 'strict never asks');
});

test('web calls: 10 parallel calls of both tools queue behind the cap (see web.test.ts) and all complete', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'search-results');
  const pi = load(paths);
  const results = await Promise.all(Array.from({ length: 10 }, (_, n) => (n % 2 ? pi.callTool('claude_web_search', { query: `q${n}` }) : pi.callTool('claude_web_fetch', { url: `https://example.com/${n}` }))));
  assert.equal(results.length, 10);
  for (const result of results) {
    assert.equal(result.isError, undefined, 'every call succeeds');
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    assert.match(result.content[0].text, /Node\.js 24|nodejs\.org/);
  }
  assert.equal(fake.starts(), 10);
});

test('web calls: both tools run on the limiter the extension is given', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'search-results');
  let runs = 0;
  const counting: Limiter = { run: (task, options) => { runs++; return createLimiter(WEB_CONCURRENCY).run(task, options); } };
  const pi = load(paths, {}, [], undefined, null, undefined, counting);
  await pi.callTool('claude_web_search', { query: 'q' });
  await pi.callTool('claude_web_fetch', { url: 'https://example.com/a' });
  assert.equal(runs, 2);
});

test('extra usage, strict: calls waiting in the queue when the session gets blocked fail with the block without starting Claude Code', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  strictSettings(paths);
  const pi = load(paths, {}, [], undefined, null, undefined, createLimiter(WEB_CONCURRENCY));
  // The first four start together and are billed; the other three wait, and by the time a slot frees the session is blocked.
  const calls = Array.from({ length: 7 }, (_, n) => pi.callTool('claude_web_fetch', { url: `https://example.com/${n}` }).then(() => 'ok', (e: Error) => e.message));
  const messages = await Promise.all(calls);
  assert.equal(fake.starts(), 4, 'only the calls that had a slot started Claude Code');
  for (const message of messages.slice(0, 4)) assert.match(message, /extra usage: strict/);
  for (const message of messages.slice(4)) assert.match(message, BLOCKED);
});

// A call that waited in the queue is guarded by the settings read when it leaves it (not those of when it queued). One slot, a
// call of another session holding it while the setting changes: session-2 runs first, session-1 waits.
test('extra usage: a web call queued under strict and then switched to allow is not treated as strict', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'billed');
  strictSettings(paths);
  const pi = load(paths, {}, [], undefined, null, undefined, createLimiter(1));
  pi.setSession('session-2');
  const holder = pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }).then(() => 'ok', (e: Error) => e.message);
  pi.setSession('session-1');
  const queued = pi.callTool('claude_web_fetch', { url: 'https://example.com/b' });
  writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ extraUsage: 'allow' }));
  assert.match(await holder, /extra usage: strict/, 'the call that started under strict is stopped by strict');
  const out = await queued;
  assert.deepEqual(out.content, [{ type: 'text', text: 'the answer' }], 'the queued call runs under the mode in force when it started');
  assert.deepEqual(pi.shown.notify.at(-1), [EXTRA_USAGE_WARNING, 'warning']);
});

test('extra usage: a web call queued under allow and then switched to strict is stopped, and blocks its session, when it is billed', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ extraUsage: 'allow' }));
  const pi = load(paths, {}, [], undefined, null, undefined, createLimiter(1));
  pi.setSession('session-2');
  const holder = pi.callTool('claude_web_fetch', { url: 'https://example.com/a' });
  pi.setSession('session-1');
  const queued = pi.callTool('claude_web_fetch', { url: 'https://example.com/b' }).then(() => 'ok', (e: Error) => e.message);
  strictSettings(paths);
  assert.deepEqual((await holder).content, [{ type: 'text', text: 'the answer' }]);
  assert.match(await queued, /extra usage: strict/);
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/c' }), BLOCKED);
  assert.equal(fake.ran(), false, 'its session is blocked now');
});

test('extra usage, strict: the first billed turn blocks the session\'s web calls before Claude Code starts', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ overageInUse: true, text: 'billed' }, { text: 'plan' }] }]);
  strictSettings(paths);
  const pi = load(paths);
  const first = await turn(pi.providers[0]!, [user('Hi')]);
  assert.match(first.msg.errorMessage!, /extra usage: strict/);
  assert.doesNotMatch(first.msg.errorMessage!, /Nothing was sent/, 'the first one is the plain strict stop');
  const spawns = () => (existsSync(join(paths.configDir, 'log.jsonl')) ? readFileSync(join(paths.configDir, 'log.jsonl'), 'utf8').trim().split('\n').length : 0);
  const before = spawns();
  await assert.rejects(pi.callTool('claude_web_search', { query: 'q' }), BLOCKED);
  assert.equal(spawns(), before, 'nothing reached Claude Code');
  await pi.emit('session_shutdown');
});

test('extra usage, ask: choosing ask again in /claude-settings after a no asks again', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  const pi = load(paths, { confirm: [false, true], selects: ['Extra usage', 'ask', 'Done'] });
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /not accepted for this session/);
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /not accepted for this session/);
  assert.equal(fake.ran(), false, 'declined: Claude Code does not start');
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual((await pi.callTool('claude_web_fetch', { url: 'https://example.com/a' })).content, [{ type: 'text', text: 'the answer' }]);
  assert.equal(pi.shown.confirm.length, 2, 'asked again, and the yes let it through');
  await pi.emit('session_shutdown');
});

test('extra usage, strict: changing the mode in /claude-settings releases the block', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  strictSettings(paths);
  const pi = load(paths, { selects: ['Extra usage', 'strict', 'Done', 'Extra usage', 'allow', 'Done'] });
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), BLOCKED);
  assert.equal(fake.ran(), false);
  // Choosing the mode it already has changes nothing: the block holds.
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), BLOCKED);
  assert.equal(fake.ran(), false, 're-selecting strict does not release it');
  // An actual change does.
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual((await pi.callTool('claude_web_fetch', { url: 'https://example.com/a' })).content, [{ type: 'text', text: 'the answer' }]);
  assert.equal(fake.ran(), true, 'released: Claude Code started again');
});

test('extra usage, strict: allow-session releases the block for that session only', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  strictSettings(paths);
  const pi = load(paths, { selects: ['Extra usage', 'allow-session', 'Done'] });
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  pi.setSession('session-2');
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  pi.setSession('session-1');
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), BLOCKED);
  assert.equal(fake.ran(), false);
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  assert.equal(fake.ran(), true, 'released for session-1');
  pi.setSession('session-2');
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), BLOCKED);
  assert.equal(fake.ran(), false, 'session-2 stays blocked');
});

test('extra usage, strict: the block ends at the plan window reset Claude Code reported', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed-resets'); // resets 2100-01-01T00:00:00Z
  strictSettings(paths);
  let clock = Date.UTC(2099, 11, 31);
  const pi = load(paths, {}, [], undefined, null, () => clock);
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), (e: Error) => BLOCKED.test(e.message) && /released when the plan window resets at 2(099-12-31|100-01-01) /.test(e.message));
  assert.equal(fake.ran(), false);
  clock = Date.UTC(2100, 0, 1, 0, 0, 1);
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  assert.equal(fake.ran(), true, 'past the reset, Claude Code starts again');
});

// What the model reads when a web call fails (S2): whether it is permanent, waits for a time or may pass, and what to do.
const NO_RETRY = 'Do not retry this tool; continue without web results or tell the user.';
const PERMANENT = `Permanent for this session. ${NO_RETRY}`;
const STRICT_CALL = 'Claude Code billing: this request was billed to Extra Usage (usage credits), not your Claude plan. The call was stopped so no ' +
  'more requests are billed (extra usage: strict). Turn Extra Usage off at claude.ai/settings/usage, or change the mode to ask or allow with /claude-settings.';

test('web errors: a permanent failure (strict stop, the block, a classified rejection, no binary) ends with the no-retry instruction', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'billed');
  strictSettings(paths);
  const pi = load(paths);
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), { name: 'ClaudeRunError', message: `${STRICT_CALL} ${PERMANENT}` });
  await assert.rejects(pi.callTool('claude_web_search', { query: 'q' }), (e: Error) => BLOCKED.test(e.message) && e.message.endsWith(` ${PERMANENT}`));

  const classifiedPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(classifiedPaths, 'classified');
  await assert.rejects(load(classifiedPaths).callTool('claude_web_search', { query: 'q' }),
    (e: Error) => /^Claude Code billing: Anthropic classified this request as Extra Usage/.test(e.message) && e.message.endsWith(`Original error: Third-party apps now draw from your extra usage. ${PERMANENT}`));

  const bare = load(dataPaths(join(scratch('ppc-ext-'), 'data')));
  await assert.rejects(bare.callTool('claude_web_search', { query: 'q' }), (e: Error) => /is not installed for pi-provider-claude\. Run \/claude-login/.test(e.message) && e.message.endsWith(` ${PERMANENT}`));
});

test('web errors: a reached plan limit says it waits, until when it resets, and not to retry before then', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'rejected-resets');
  await assert.rejects(load(paths).callTool('claude_web_search', { query: 'q' }), (e: Error) =>
    /^Claude subscription usage limit reached \(5-hour window\); it resets at (2099-12-31|2100-01-01) \d\d:\d\d\. Temporary: wait until it resets\. Do not retry this tool before then; continue without web results or tell the user\.$/.test(e.message));
});

test('web errors: a transient failure says it may be retried once, then not', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'crash');
  await assert.rejects(load(paths).callTool('claude_web_search', { query: 'q' }), { name: 'ClaudeRunError',
    message: 'Claude Code exited with 3. Temporary: this may work if retried once. If it fails again, do not retry this tool; continue without web results or tell the user.' });
});

const USAGE = { input: 100, output: 20, cacheRead: 5, cacheWrite: 7, totalTokens: 132, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

test('a failed web call that Claude Code billed tokens for reports them to pi: an error result with the usage and the same error text', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'error-usage');
  const pi = load(paths);
  const out = await pi.callTool('claude_web_search', { query: 'q' });
  assert.equal(out.isError, true, 'pi shows the model an error, and codemode scripts get a rejected call');
  assert.deepEqual(out.content, [{ type: 'text', text: 'Claude Code failed (error_during_execution). Temporary: this may work if retried once. If it fails again, do not retry this tool; continue without web results or tell the user.' }]);
  assert.deepEqual(out.usage, USAGE, 'pi counts the failed run in the session totals');
  assert.deepEqual(out.details, {});

  const fetched = await pi.callTool('claude_web_fetch', { url: 'https://example.com/a' });
  assert.equal(fetched.isError, true);
  assert.match(fetched.content[0].text, /^Claude Code failed \(error_during_execution\)\. Temporary: this may work if retried once\./);
  assert.deepEqual(fetched.usage, USAGE);

  const limitPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(limitPaths, 'rejected-usage');
  const limit = await load(limitPaths).callTool('claude_web_fetch', { url: 'https://example.com/a' });
  assert.equal(limit.isError, true);
  assert.match(limit.content[0].text, /^Claude subscription usage limit reached \(5-hour window\); it resets at .* Temporary: wait until it resets\. Do not retry this tool before then; /);
  assert.deepEqual(limit.usage, USAGE);

  const memoryPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(memoryPaths, 'no-tool-usage');
  const memory = await load(memoryPaths).callTool('claude_web_search', { query: 'q' });
  assert.equal(memory.isError, true, 'an answer refused for not using the tool was still billed');
  assert.match(memory.content[0].text, /^Claude Code answered without using WebSearch\. Temporary: /);
  assert.deepEqual(memory.usage, USAGE);
});

test('a web call that never started, or whose run reported no usage, throws and carries no usage', async () => {
  const failed = (call: Promise<unknown>) => call.then(() => assert.fail('expected the call to fail'), (e: Error & { usage?: unknown }) => { assert.equal(e.usage, undefined); return e; });
  // Not installed.
  assert.match((await failed(load(dataPaths(join(scratch('ppc-ext-'), 'data'))).callTool('claude_web_search', { query: 'q' }))).message, /is not installed/);
  // Declined: the second call stops before Claude Code starts.
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  const pi = load(paths, { confirm: [false] });
  await failed(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }));
  fake.reset();
  assert.match((await failed(pi.callTool('claude_web_search', { query: 'q' }))).message, /not accepted for this session/);
  assert.equal(fake.ran(), false);
  // Blocked after the first Extra Usage charge in strict.
  const strictPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const strictFake = installWeb(strictPaths, 'billed');
  strictSettings(strictPaths);
  const strict = load(strictPaths);
  await failed(strict.callTool('claude_web_fetch', { url: 'https://example.com/a' }));
  strictFake.reset();
  assert.match((await failed(strict.callTool('claude_web_search', { query: 'q' }))).message, BLOCKED);
  assert.equal(strictFake.ran(), false);
  // A run that failed without a result event reports no usage.
  const crashPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(crashPaths, 'crash');
  await failed(load(crashPaths).callTool('claude_web_search', { query: 'q' }));
  // A cancelled call.
  const hangPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(hangPaths, 'hang');
  const controller = new AbortController();
  const cancelled = failed(load(hangPaths).callTool('claude_web_search', { query: 'q' }, controller.signal));
  setTimeout(() => controller.abort(), 300);
  await cancelled;
});

test('web errors: Extra Usage declined with no UI (a background subagent) does not say to try again, before and after Claude Code starts', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const fake = installWeb(paths, 'billed');
  const pi = load(paths);
  pi.ctx.hasUI = false;
  const declined = 'Claude Code billing: this request was billed to Extra Usage (usage credits), not your Claude plan. The call was stopped: Extra Usage was not ' +
    'accepted for this session (extra usage: ask). To accept it for this session only, the user can choose allow-session under Extra usage in /claude-settings.';
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), { message: `${declined} ${PERMANENT}` });
  fake.reset();
  await assert.rejects(pi.callTool('claude_web_search', { query: 'q' }), { message: `${declined} ${PERMANENT}` });
  assert.equal(fake.ran(), false, 'the second call stopped before Claude Code');
});

test('web errors say call, never turn', async () => {
  const messages: string[] = [];
  const failure = async (mode: string, extraUsage: string, ui = true, calls = 1) => {
    const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
    installWeb(paths, mode);
    writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ extraUsage }));
    const pi = load(paths);
    pi.ctx.hasUI = ui;
    for (let i = 0; i < calls; i++) await pi.callTool('claude_web_search', { query: 'q' }).catch((e: Error) => { messages.push(e.message); });
  };
  await failure('billed', 'strict', true, 2); // the stop and then the block
  await failure('billed', 'ask', true, 2); // declined, and declined again before Claude Code
  await failure('billed', 'ask', false);
  await failure('classified', 'allow');
  await failure('rejected-resets', 'allow');
  await failure('crash', 'allow');
  assert.equal(messages.length, 8);
  for (const m of messages) assert.doesNotMatch(m, /\bturns?\b/, m);
});

test('provider turns keep their own billing messages: the turn wording, and "try again" while a UI can answer', async () => {
  const strictPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(strictPaths, [{ steps: [{ overageInUse: true, text: 'billed' }, { text: 'plan' }] }]);
  strictSettings(strictPaths);
  const strict = load(strictPaths);
  const first = await turn(strict.providers[0]!, [user('Hi')]);
  assert.equal(first.msg.errorMessage, 'Claude Code billing: this request was billed to Extra Usage (usage credits), not your Claude plan. The turn was stopped so no ' +
    'more requests are billed (extra usage: strict). Turn Extra Usage off at claude.ai/settings/usage, or change the mode to ask or allow with /claude-settings.');
  await strict.emit('session_shutdown');

  const askPaths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(askPaths, [{ steps: [{ overageInUse: true, text: 'billed' }, { text: 'plan' }] }]);
  const ask = load(askPaths, { confirm: [false] });
  await ask.emit('agent_start'); // pi's context, with its UI, reaches the extension as the agent starts
  const declined = await turn(ask.providers[0]!, [user('Hi')]);
  assert.equal(declined.msg.errorMessage, 'Claude Code billing: this request was billed to Extra Usage (usage credits), not your Claude plan. The turn was stopped: Extra Usage was ' +
    'not accepted for this session (extra usage: ask). To accept it for this session only, choose allow-session under Extra usage in /claude-settings and try again.');
  const again = await turn(ask.providers[0]!, [user('Hi')]);
  assert.equal(again.msg.errorMessage, declined.msg.errorMessage, 'the next turn stops before Claude Code with the same words');
  await ask.emit('session_shutdown');
});

test('the sign-in code is asked as a login (blockedKind auth), so a host shows it as one; without a UI nothing is asked', async () => {
  const calls: unknown[][] = [];
  const ctx: any = { hasUI: true, ui: { input: async (...args: unknown[]) => { calls.push(args); return 'the-code'; } } };
  assert.equal(await ownerOf(ctx).ask('Paste the code from the browser:'), 'the-code');
  assert.deepEqual(calls, [['Paste the code from the browser:', undefined, { blockedKind: 'auth' }]]);
  assert.equal(await ownerOf({ hasUI: false } as any).ask('q'), null);
  assert.equal(ownerOf({ hasUI: false } as any).choose, undefined, 'without a UI /claude-settings prints instead of asking');
});

test('web tools off in /claude-settings hides them at once and in every later session; on brings them back; others are untouched', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths, { selects: ['Web tools', 'off', 'Done', 'Web tools', 'on', 'Done'] }, ['read', 'web_search']);
  await pi.emit('session_start', { reason: 'startup' });
  assert.deepEqual(pi.activeSets, [], 'on by default: the tool set is left alone');
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(pi.active, ['read', 'web_search']);
  const next = load(paths, {}, ['read']);
  await next.emit('session_start', { reason: 'startup' });
  assert.deepEqual(next.active, ['read'], 'a new session, or a subagent, starts with them off');
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(pi.active, ['read', 'web_search', 'claude_web_search', 'claude_web_fetch']);
});

test('context window 1M in /claude-settings registers the provider again with 1M models; a new pi starts with them', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths, { selects: ['Context window', '1M', 'Done'] });
  await pi.emit('session_start', { reason: 'startup' });
  assert.equal(pi.providers.length, 1, 'an unchanged window is not registered again');
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.equal(pi.providers.length, 2);
  assert.deepEqual(new Set(pi.providers[1]!.getModels().map((m) => m.contextWindow)), new Set([1_000_000]));
  assert.equal(pi.providers[1]!.id, PROVIDER_ID);
  const next = load(paths);
  assert.deepEqual(new Set(next.providers[0]!.getModels().map((m) => m.contextWindow)), new Set([1_000_000]));
  // A window changed by another pi applies from this one's next session.
  writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ contextWindow: '400k' }));
  await pi.emit('session_start', { reason: 'new' });
  assert.equal(pi.providers.length, 3);
  assert.deepEqual(new Set(pi.providers[2]!.getModels().map((m) => m.contextWindow)), new Set([400_000]));
});

test('with the web tools on, a session that left them out (pi --tools) is not changed', async () => {
  const pi = load(dataPaths(join(scratch('ppc-ext-'), 'data')), {}, ['read']);
  pi.active.splice(1);
  await pi.emit('session_start', { reason: 'startup' });
  assert.deepEqual(pi.active, ['read']);
});

// Gentle Shell: the extension's drop-in in gentle-pi's tool overlay folder, which adds the web tools to gentle-ai-explore.
const DROP_IN = 'pi-provider-claude.json';
const DROP_IN_TEXT = JSON.stringify({ 'gentle-ai-explore': { add: ['claude_web_search', 'claude_web_fetch'] } }, null, 2) + '\n';
const dropInDir = (home: string) => join(home, 'agent-overlays.d');
/** A Gentle AI config home that exists, in a fresh scratch folder. */
function gentleHome() {
  const home = join(scratch('ppc-gentle-'), 'gentle-ai');
  mkdirSync(home);
  return home;
}
const setWebTools = (paths: DataPaths, webTools: boolean) => { mkdirSync(paths.data, { recursive: true }); writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ webTools })); };

test('gentle shell: a session start writes the drop-in that adds the web tools to gentle-ai-explore, and leaves the other overlay files alone', async () => {
  const home = gentleHome();
  mkdirSync(dropInDir(home));
  writeFileSync(join(dropInDir(home), 'other.json'), '{"x":{"add":["y"]}}\n');
  writeFileSync(join(home, 'tools.json'), '{"gentle-ai-worker":{"add":["z"]}}\n');
  const pi = load(dataPaths(join(scratch('ppc-ext-'), 'data')), {}, ['read'], undefined, home);
  await pi.emit('session_start', { reason: 'startup' });
  assert.equal(readFileSync(join(dropInDir(home), DROP_IN), 'utf8'), DROP_IN_TEXT);
  assert.deepEqual(readdirSync(dropInDir(home)).sort(), ['other.json', DROP_IN], 'no temporary file is left behind');
  assert.equal(readFileSync(join(dropInDir(home), 'other.json'), 'utf8'), '{"x":{"add":["y"]}}\n');
  assert.equal(readFileSync(join(home, 'tools.json'), 'utf8'), '{"gentle-ai-worker":{"add":["z"]}}\n');
});

test('gentle shell: without a Gentle AI config home nothing is created, not even the home', async () => {
  const parent = scratch('ppc-gentle-');
  const home = join(parent, 'gentle-ai');
  const pi = load(dataPaths(join(scratch('ppc-ext-'), 'data')), { selects: ['Web tools', 'off', 'Done', 'Web tools', 'on', 'Done'] }, ['read'], undefined, home);
  await pi.emit('session_start', { reason: 'startup' });
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(readdirSync(parent), []);
});

test('gentle shell: a drop-in that is already current is not written again', async () => {
  const home = gentleHome();
  const pi = load(dataPaths(join(scratch('ppc-ext-'), 'data')), {}, ['read'], undefined, home);
  await pi.emit('session_start', { reason: 'startup' });
  const file = join(dropInDir(home), DROP_IN);
  const old = new Date('2020-01-01T00:00:00Z');
  utimesSync(file, old, old);
  const before = statSync(file);
  await pi.emit('session_start', { reason: 'new' });
  const after = statSync(file);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, old.getTime());
  // A changed file is put right again.
  writeFileSync(file, '{}\n');
  await pi.emit('session_start', { reason: 'new' });
  assert.equal(readFileSync(file, 'utf8'), DROP_IN_TEXT);
});

test('gentle shell: with the web tools off a session start removes the drop-in and only that file; with no drop-in nothing is created', async () => {
  const home = gentleHome();
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  setWebTools(paths, false);
  const empty = load(paths, {}, ['read'], undefined, home);
  await empty.emit('session_start', { reason: 'startup' });
  assert.deepEqual(readdirSync(home), [], 'no folder is made to remove nothing');
  mkdirSync(dropInDir(home));
  writeFileSync(join(dropInDir(home), DROP_IN), DROP_IN_TEXT);
  writeFileSync(join(dropInDir(home), 'other.json'), '{"x":{"add":["y"]}}\n');
  const pi = load(paths, {}, ['read'], undefined, home);
  await pi.emit('session_start', { reason: 'startup' });
  assert.deepEqual(readdirSync(dropInDir(home)), ['other.json']);
  assert.equal(readFileSync(join(dropInDir(home), 'other.json'), 'utf8'), '{"x":{"add":["y"]}}\n');
});

test('gentle shell: web tools off and on in /claude-settings remove and write the drop-in at once', async () => {
  const home = gentleHome();
  const pi = load(dataPaths(join(scratch('ppc-ext-'), 'data')), { selects: ['Web tools', 'off', 'Done', 'Web tools', 'on', 'Done'] }, ['read'], undefined, home);
  const file = join(dropInDir(home), DROP_IN);
  await pi.emit('session_start', { reason: 'startup' });
  assert.equal(readFileSync(file, 'utf8'), DROP_IN_TEXT);
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.equal(existsSync(file), false);
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.equal(readFileSync(file, 'utf8'), DROP_IN_TEXT);
});

test('gentle shell: a drop-in that cannot be written breaks neither the session start nor /claude-settings', async () => {
  const home = gentleHome();
  writeFileSync(dropInDir(home), 'not a folder');
  const pi = load(dataPaths(join(scratch('ppc-ext-'), 'data')), { selects: ['Web tools', 'off', 'Done'] }, ['read', 'web_search'], undefined, home);
  await pi.emit('session_start', { reason: 'startup' });
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(pi.active, ['read', 'web_search']);
  assert.equal(readFileSync(dropInDir(home), 'utf8'), 'not a folder');
});

test('gentle shell: with a config home the web tools are still hidden and shown as before', async () => {
  const home = gentleHome();
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths, { selects: ['Web tools', 'off', 'Done', 'Web tools', 'on', 'Done'] }, ['read', 'web_search'], undefined, home);
  await pi.emit('session_start', { reason: 'startup' });
  assert.deepEqual(pi.activeSets, []);
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(pi.active, ['read', 'web_search']);
  const next = load(paths, {}, ['read'], undefined, home);
  await next.emit('session_start', { reason: 'startup' });
  assert.deepEqual(next.active, ['read']);
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(pi.active, ['read', 'web_search', 'claude_web_search', 'claude_web_fetch']);
});

test('S4: /claude-trace is registered and summarizes the trace the provider wrote for the current session, and no other', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  mkdirSync(paths.data, { recursive: true });
  writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ trace: true }));
  const pi = load(paths);
  await turn(pi.providers[0]!, [user('Hi')], 'session-1');
  await pi.commands.get('claude-trace').handler('', pi.ctx);
  assert.equal(pi.shown.notify.length, 1);
  const [text, level] = pi.shown.notify[0]!;
  assert.equal(level, 'info');
  assert.match(text, new RegExp(`^Claude trace of this pi session: ${join(paths.traceDir, 'session-1.jsonl')}\\nTurns: 1\\n`));
  assert.match(text, /New processes: 1\n  \S+  \S{8}  no warm process/);
  pi.setSession('session-2');
  await pi.commands.get('claude-trace').handler('', pi.ctx);
  assert.match(pi.shown.notify[1]![0], /^The trace is on, but this session has no turns yet \(.*session-2\.jsonl\)/);
});

// S1: the usage source for Gentle Shell's alt+u panel.
const USAGE_EVENT = 'gentle-pi:usage-source/v1';
const RESET_5H = 1797392400; // seconds, as Claude Code reports them
const RESET_7D = 1797494400;
const BEFORE_RESET = RESET_5H * 1000 - 3_600_000;
const sources = (pi: ReturnType<typeof load>) => pi.emitted.filter((e) => e.event === USAGE_EVENT).map((e) => e.payload);
/** What Gentle Shell's `parseProviderUsage` accepts: every field checked, so a malformed snapshot never reaches the panel. */
function assertPanelShape(usage: any) {
  assert.equal(usage.provider, 'claude-subscription');
  assert.ok(usage.plan === undefined || typeof usage.plan === 'string');
  assert.ok(Number.isFinite(usage.fetchedAt));
  for (const limit of usage.limits) {
    assert.equal(typeof limit.name, 'string');
    assert.equal(typeof limit.limitReached, 'boolean');
    for (const w of limit.windows) {
      assert.equal(typeof w.label, 'string');
      assert.ok(Number.isFinite(w.usedPercent) && Number.isFinite(w.windowSeconds));
      assert.ok(w.resetAt === null || Number.isFinite(w.resetAt));
    }
  }
}
const windowsOf = (usage: any) => usage.limits[0].windows;
/** What the source answers with while it knows nothing: not `undefined`, which Gentle Shell shows as "fetch failed". */
const PENDING_USAGE = (now: number) => ({ provider: PROVIDER_ID, plan: 'usage arrives with the first response', fetchedAt: now, limits: [] });

test('S1: loading registers the claude-subscription usage source on pi.events, and a session start registers it again', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths);
  assert.equal(sources(pi).length, 1, 'registered when the extension loads');
  const [source] = sources(pi);
  assert.deepEqual(Object.keys(source).sort(), ['fetch', 'pendingNote', 'provider', 'schema']);
  assert.equal(source.schema, 'gentle-pi.usage-source/v1');
  assert.equal(source.provider, PROVIDER_ID);
  assert.equal(source.pendingNote, 'usage arrives with the first response');
  const pending = await source.fetch(undefined, fetch, BEFORE_RESET);
  assert.deepEqual(pending, PENDING_USAGE(BEFORE_RESET), 'a fresh session answers with the pending note, not with nothing (Gentle Shell shows "fetch failed" for nothing)');
  assertPanelShape(pending);
  // pi's event bus does not replay: a Gentle Shell that subscribed after this extension loaded gets it at session start.
  await pi.emit('session_start', { reason: 'startup' });
  assert.equal(sources(pi).length, 2);
  assert.equal(sources(pi)[1].provider, PROVIDER_ID);
  assert.equal(existsSync(paths.data), false, 'registering writes nothing');
});

test('S1: a pi without an event bus still loads', () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi: any = { registerProvider() {}, registerCommand() {}, registerTool() {}, getActiveTools: () => [], setActiveTools() {}, on() {} };
  assert.doesNotThrow(() => createExtension({ paths, gentleConfigHome: null })(pi));
});

test('S1: a turn\'s plan windows (5-hour and weekly, from Claude Code\'s report) become the source\'s usage, as percentages with their resets', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { rateLimitType: 'five_hour', resetsAt: RESET_5H, unifiedWindows: {
    five_hour: { utilization: 0.31, resetsAt: RESET_5H, status: 'allowed' }, seven_day: { utilization: 0.43, resetsAt: RESET_7D, status: 'allowed' } } } }] }]);
  const pi = load(paths);
  await pi.emit('session_start', { reason: 'startup' });
  await turn(pi.providers[0]!, [user('Hi')]);
  const usage = await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET);
  assertPanelShape(usage);
  assert.deepEqual(usage.limits, [{ name: 'claude', limitReached: false, windows: [
    { label: '5h', usedPercent: 31, windowSeconds: 18_000, resetAt: RESET_5H * 1000 },
    { label: 'week', usedPercent: 43, windowSeconds: 604_800, resetAt: RESET_7D * 1000 },
  ] }]);
  assert.ok(usage.fetchedAt <= Date.now() && usage.fetchedAt > Date.now() - 60_000, 'fetchedAt is when Claude Code reported it');
  await pi.emit('session_shutdown');
});

test('S1: the source is announced again when a turn ends with new usage, so Gentle Shell refreshes at once, and not when nothing changed', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: RESET_5H } } } }] }]);
  const pi = load(paths);
  await pi.emit('agent_end');
  assert.equal(sources(pi).length, 1, 'no usage yet, nothing to announce');
  await turn(pi.providers[0]!, [user('Hi')]);
  await pi.emit('agent_end');
  assert.equal(sources(pi).length, 2);
  await pi.emit('agent_end');
  assert.equal(sources(pi).length, 2, 'the same usage is not announced twice');
  await pi.emit('session_shutdown');
});

test('S1: a web tool call updates the same snapshot; the newest report of each window wins and the others stay', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { unifiedWindows: {
    five_hour: { utilization: 0.31, resetsAt: RESET_5H }, seven_day: { utilization: 0.43, resetsAt: RESET_7D } } } }] }]);
  const pi = load(paths);
  await turn(pi.providers[0]!, [user('Hi')]);
  const fake = installWeb(paths, 'usage');
  await pi.callTool('claude_web_fetch', { url: 'https://example.com/a' });
  assert.ok(fake.ran());
  const usage = await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET);
  assertPanelShape(usage);
  assert.deepEqual(windowsOf(usage).map((w: any) => [w.label, w.usedPercent]), [['5h', 50], ['week', 43]]);
  await pi.emit('session_shutdown');
});

test('S1: a web call alone gives usage before any conversation turn', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'usage');
  const pi = load(paths);
  assert.deepEqual(await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET), PENDING_USAGE(BEFORE_RESET));
  await pi.callTool('claude_web_fetch', { url: 'https://example.com/a' });
  assert.deepEqual(windowsOf(await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET)).map((w: any) => w.usedPercent), [50]);
});

test('S1: a reached plan limit with no percent reported but with its reset is 100% until that reset, as the panel and the fallback cooldown read it', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ limit: { rateLimitType: 'five_hour', resetsAt: RESET_5H } }] }]);
  const pi = load(paths);
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.match(r.msg.errorMessage!, /^Claude subscription usage limit reached \(5-hour window\)/, 'the turn still ends as before');
  const usage = await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET);
  assertPanelShape(usage);
  assert.deepEqual(usage.limits, [{ name: 'claude', limitReached: false, windows: [{ label: '5h', usedPercent: 100, windowSeconds: 18_000, resetAt: RESET_5H * 1000 }] }]);
  assert.equal(usage.plan, undefined);
  await pi.emit('session_shutdown');
});

test('S1: a reached plan limit with no percent and no reset is the limit reached with no window and no figure, and the plan says which', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ limit: { rateLimitType: 'five_hour' } }] }]);
  const pi = load(paths);
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.match(r.msg.errorMessage!, /^Claude subscription usage limit reached \(5-hour window\)/, 'the turn still ends as before');
  const usage = await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET);
  assertPanelShape(usage);
  assert.deepEqual(usage.limits, [{ name: 'claude', limitReached: true, windows: [] }]);
  assert.equal(usage.plan, '5h limit reached');
  // No percent is invented: the deep equality above already shows the limit has no window and so no figure.
  await pi.emit('session_shutdown');
});

test('S1: a report with no utilization for a window that is not rejected gives no percent: the source reports no limits rather than 0', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { rateLimitType: 'five_hour', resetsAt: RESET_5H } }] }]);
  const pi = load(paths);
  await turn(pi.providers[0]!, [user('Hi')]);
  assert.deepEqual(await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET), PENDING_USAGE(BEFORE_RESET));
  await pi.emit('session_shutdown');
});

test('S1: a window whose reset has passed is dropped (its reading is of a window that no longer exists)', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { unifiedWindows: {
    five_hour: { utilization: 0.31, resetsAt: RESET_5H }, seven_day: { utilization: 0.43, resetsAt: RESET_7D } } } }] }]);
  const pi = load(paths);
  await turn(pi.providers[0]!, [user('Hi')]);
  const between = await sources(pi)[0].fetch(undefined, fetch, RESET_5H * 1000 + 1);
  assertPanelShape(between);
  assert.deepEqual(windowsOf(between).map((w: any) => w.label), ['week']);
  assert.deepEqual(await sources(pi)[0].fetch(undefined, fetch, RESET_7D * 1000 + 1), PENDING_USAGE(RESET_7D * 1000 + 1), 'with every window ended Gentle Shell is told so, not left with the last reading');
  await pi.emit('session_shutdown');
});

const SCOPE_ID = '264d05e766ec';
const claimedScope = (utilization: number, atLimit = false) => ({ usageScopes: { claimed: { usage_scope: SCOPE_ID, utilization, resets_at: RESET_7D, at_limit: atLimit }, others: {} } });
test('S2: a Fable turn that claims a usage scope shows it as that model\'s limit next to the claude limit, and a web call on Haiku updates it', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { rateLimitType: 'five_hour', resetsAt: RESET_5H, unifiedWindows: { five_hour: { utilization: 0.31, resetsAt: RESET_5H, status: 'allowed' } }, ...claimedScope(0.2) } }] }]);
  const pi = load(paths);
  await turn(pi.providers[0]!, [user('Hi')], 'session-1', 'claude-fable-5-2');
  const first = await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET);
  assertPanelShape(first);
  assert.deepEqual(first.limits, [
    { name: 'claude', limitReached: false, windows: [{ label: '5h', usedPercent: 31, windowSeconds: 18_000, resetAt: RESET_5H * 1000 }] },
    { name: 'claude-fable-5-2', limitReached: false, windows: [{ label: 'week', usedPercent: 20, windowSeconds: 604_800, resetAt: RESET_7D * 1000 }] },
  ]);
  installWeb(paths, 'usage-scopes');
  await pi.callTool('claude_web_fetch', { url: 'https://example.com/a' });
  const second = await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET);
  assertPanelShape(second);
  assert.deepEqual(second.limits.map((l: any) => [l.name, l.windows.map((w: any) => w.usedPercent)]), [['claude', [50]], ['claude-fable-5-2', [60]]]);
  await pi.emit('session_shutdown');
});

test('S2: a spent Fable scope marks only the Fable limit reached, and a new session of the folder knows which model owns the scope', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { rateLimitType: 'five_hour', resetsAt: 4102444800, unifiedWindows: { five_hour: { utilization: 0.31, resetsAt: 4102444800, status: 'allowed' } },
    usageScopes: { claimed: { usage_scope: SCOPE_ID, utilization: 1, resets_at: 4102531200, at_limit: true }, others: {} } } }] }]);
  const pi = load(paths);
  await turn(pi.providers[0]!, [user('Hi')], 'session-1', 'claude-fable-5-2');
  await pi.emit('session_shutdown');
  const next = load(paths);
  const usage = await sources(next)[0].fetch(undefined, fetch, Date.now());
  assertPanelShape(usage);
  assert.deepEqual(usage.limits.map((l: any) => [l.name, l.limitReached]), [['claude', false], ['claude-fable-5-2', true]]);
  assert.equal(JSON.parse(readFileSync(join(paths.data, 'usage.json'), 'utf8')).scopes[SCOPE_ID].models[0], 'claude-fable-5-2');
  await next.emit('session_shutdown');
});

// Resets far in the future (2100): a session adopts the shared windows by the real clock, which must not outlive them.
const FAR_5H = 4102444800;
const FAR_7D = 4102531200;
test('S3: the plan usage is shared through usage.json: a second session of the same data folder shows the windows before its first turn, and a session start announces it', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { unifiedWindows: {
    five_hour: { utilization: 0.31, resetsAt: FAR_5H }, seven_day: { utilization: 0.43, resetsAt: FAR_7D } } } }] }]);
  const first = load(paths);
  assert.equal(existsSync(join(paths.data, 'usage.json')), false, 'nothing is written before a report');
  await turn(first.providers[0]!, [user('Hi')]);
  assert.equal(existsSync(join(paths.data, 'usage.json')), true);
  const second = load(paths);
  await second.emit('session_start', { reason: 'startup' });
  const usage = await sources(second)[0].fetch(undefined, fetch, BEFORE_RESET);
  assertPanelShape(usage);
  assert.deepEqual(windowsOf(usage).map((w: any) => [w.label, w.usedPercent, w.resetAt]), [['5h', 31, FAR_5H * 1000], ['week', 43, FAR_7D * 1000]]);
  await second.emit('agent_end');
  assert.equal(sources(second).length, 2, 'what was read from the file is not announced as new usage at the end of a turn');
  await first.emit('session_shutdown');
  // A file that is not ours is ignored: the session starts as if fresh.
  writeFileSync(join(paths.data, 'usage.json'), 'garbage');
  assert.deepEqual(await sources(load(paths))[0].fetch(undefined, fetch, BEFORE_RESET), PENDING_USAGE(BEFORE_RESET));
});

test('S3: a session sees what another session of the data folder reported since it loaded, when Gentle Shell fetches', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.', rateLimit: { unifiedWindows: { five_hour: { utilization: 0.31, resetsAt: FAR_5H } } } }] }]);
  const reader = load(paths);
  assert.deepEqual(await sources(reader)[0].fetch(undefined, fetch, BEFORE_RESET), PENDING_USAGE(BEFORE_RESET));
  const writer = load(paths);
  await turn(writer.providers[0]!, [user('Hi')]);
  assert.deepEqual(windowsOf(await sources(reader)[0].fetch(undefined, fetch, BEFORE_RESET)).map((w: any) => [w.label, w.usedPercent]), [['5h', 31]]);
  await writer.emit('session_shutdown');
});

test('PRESERVE: a turn\'s answer and the billing guard are unchanged by the usage source', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ overageInUse: true, text: 'billed', rateLimit: { unifiedWindows: { five_hour: { utilization: 1.2, resetsAt: RESET_5H } } } }] }]);
  const pi = load(paths, { confirm: [true] });
  await pi.emit('session_start', { reason: 'startup' });
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.deepEqual(r.msg.content, [{ type: 'text', text: 'billed' }]);
  assert.equal(pi.shown.confirm.length, 1);
  assert.deepEqual(pi.shown.notify.at(-1), [EXTRA_USAGE_WARNING, 'warning']);
  assert.equal(windowsOf(await sources(pi)[0].fetch(undefined, fetch, BEFORE_RESET))[0].usedPercent, 120, 'past the cap is reported as it is');
  await pi.emit('session_shutdown');
});

// S2 for the web tools: a call is a Claude Haiku turn on the plan, so with the API-equivalent cost on it is priced as one.
const haiku = () => getBuiltinModels('anthropic').find((m) => m.id === 'claude-haiku-5-5')!.cost;
const haikuCost = () => {
  const r = haiku();
  const cost = { input: 100 * r.input / 1e6, output: 20 * r.output / 1e6, cacheRead: 5 * r.cacheRead / 1e6, cacheWrite: 7 * r.cacheWrite / 1e6 };
  return { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite, totalFromProvider: false };
};
const closeTo = (actual: Record<string, unknown>, expected: Record<string, unknown>) => {
  for (const k of Object.keys(expected)) {
    if (typeof expected[k] === 'number') assert.ok(Math.abs((actual[k] as number) - (expected[k] as number)) < 1e-12, `${k}: ${actual[k]} vs ${expected[k]}`);
    else assert.equal(actual[k], expected[k], k);
  }
};

test('API-equivalent cost on: a web call\'s usage, answered or failed after its run reported its tokens, is priced at the Haiku list price; off it stays 0', async () => {
  for (const mode of ['search-results', 'fetched', 'error-usage'] as const) {
    const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
    installWeb(paths, mode);
    mkdirSync(paths.data, { recursive: true });
    const pi = load(paths);
    const call = () => mode === 'fetched' ? pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }) : pi.callTool('claude_web_search', { query: 'q' });
    assert.deepEqual((await call()).usage.cost, USAGE.cost, `${mode}: off by default`);
    writeClaudeSettings(paths.data, { claudeCodeContext: false, extraUsage: 'ask', apiCost: true });
    const on = await call();
    assert.equal(on.isError, mode === 'error-usage' ? true : undefined);
    assert.ok(on.usage.cost.total > 0);
    assert.deepEqual([on.usage.input, on.usage.output, on.usage.cacheRead, on.usage.cacheWrite, on.usage.totalTokens], [100, 20, 5, 7, 132]);
    closeTo(on.usage.cost, haikuCost());
    writeClaudeSettings(paths.data, { claudeCodeContext: false, extraUsage: 'ask' });
    assert.deepEqual((await call()).usage.cost, USAGE.cost, `${mode}: off again`);
  }
});

// S2 (R4-002): a price catalog that cannot be read leaves the cost at 0 for that turn, says so once, and is tried again.
const NOT_PRICED = /^pi-provider-claude: API-equivalent cost is on, but the model price catalog could not be read \(cannot find module\); turns and web calls show cost 0 until it can, and it is tried again on every turn\.$/;
const flaky = () => {
  const state = { available: false, asked: 0 };
  const rates = async (id: string, skipped?: (reason: string) => void) => {
    state.asked++;
    if (!state.available) { skipped?.('cannot find module'); return undefined; }
    return getBuiltinModels('anthropic').find((m) => m.id === id)?.cost;
  };
  return { state, rates };
};

test('API-equivalent cost on, catalog unreadable: a turn ends at cost 0 with one warning however many turns follow, and a later turn is priced', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'a', usage: { input_tokens: 10, output_tokens: 5 } }, { text: 'b', usage: { input_tokens: 10, output_tokens: 5 } }, { text: 'c', usage: { input_tokens: 10, output_tokens: 5 } }] }]);
  mkdirSync(paths.data, { recursive: true });
  writeClaudeSettings(paths.data, { claudeCodeContext: false, extraUsage: 'ask', apiCost: true });
  const { state, rates } = flaky();
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, { rates });
  await pi.emit('session_start', { reason: 'startup' });
  const messages: Message[] = [user('one')];
  const costs: number[] = [];
  for (const back of [false, false, true]) {
    state.available = back;
    const r = await turn(pi.providers[0]!, messages);
    assert.equal(r.msg.stopReason, 'stop');
    costs.push(r.msg.usage.cost.total);
    messages.push(r.msg, user('next'));
  }
  assert.deepEqual(costs.slice(0, 2), [0, 0]);
  assert.ok(costs[2]! > 0, 'priced as soon as the catalog is readable');
  assert.equal(state.asked, 3, 'asked again on every turn');
  assert.deepEqual(pi.shown.notify.filter(([m]) => /API-equivalent/.test(m)).map(([m, t]) => [NOT_PRICED.test(m), t]), [[true, 'warning']], 'one warning');
  await pi.emit('session_shutdown');
});

test('API-equivalent cost on, catalog unreadable: a web call returns its usage at cost 0 and says so, and the next call is priced when the catalog is back', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'fetched');
  mkdirSync(paths.data, { recursive: true });
  writeClaudeSettings(paths.data, { claudeCodeContext: false, extraUsage: 'ask', apiCost: true });
  const { state, rates } = flaky();
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, { rates });
  const call = () => pi.callTool('claude_web_fetch', { url: 'https://example.com/a' });
  assert.equal((await call()).usage.cost.total, 0);
  assert.equal((await call()).usage.cost.total, 0);
  state.available = true;
  assert.ok((await call()).usage.cost.total > 0);
  assert.deepEqual(pi.shown.notify.filter(([m]) => /API-equivalent/.test(m)).map(([m, t]) => [NOT_PRICED.test(m), t]), [[true, 'warning']], 'one warning');
});

test('API-equivalent cost off: an unreadable catalog is never asked about, and nothing is said', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'a', usage: { input_tokens: 10, output_tokens: 5 } }] }]);
  const { state, rates } = flaky();
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, { rates });
  await pi.emit('session_start', { reason: 'startup' });
  assert.equal((await turn(pi.providers[0]!, [user('one')])).msg.usage.cost.total, 0);
  assert.equal(state.asked, 0);
  assert.deepEqual(pi.shown.notify, []);
  await pi.emit('session_shutdown');
});

// S2 (trace): why a turn that never reached a process failed, and the binary's events, from the extension's own wiring.
const traceOf = (paths: DataPaths, session = 'session-1'): any[] => readFileSync(join(paths.traceDir, `${session}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('S2 trace: a turn with no binary records binary-missing, and one with the binary but no sign-in records not-signed-in', async () => {
  const none = dataPaths(join(scratch('ppc-ext-'), 'data'));
  mkdirSync(none.data, { recursive: true });
  writeFileSync(join(none.data, 'settings.json'), JSON.stringify({ trace: true }));
  await turn(load(none).providers[0]!, [user('Hi')]);
  const end = traceOf(none).filter((e) => e.event === 'turn-end').at(-1);
  assert.deepEqual([end.stopReason, end.reason, end.phase], ['error', 'binary-missing', 'binary']);
  assert.deepEqual(traceOf(none).map((e) => e.event), ['turn', 'turn-end']);

  const signedOut = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(signedOut, [{ steps: [{ text: 'never' }] }]);
  writeFileSync(join(signedOut.data, 'settings.json'), JSON.stringify({ trace: true }));
  rmSync(join(signedOut.configDir, '.credentials.json'));
  await turn(load(signedOut).providers[0]!, [user('Hi')]);
  assert.equal(traceOf(signedOut).filter((e) => e.event === 'turn-end').at(-1).reason, 'not-signed-in');
});

test('S2 trace: a pin another session replaced records pin-replaced', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  mkdirSync(join(paths.binDir, '99.0.0'), { recursive: true });
  writeFileSync(join(paths.binDir, '99.0.0', 'claude'), `#!/bin/sh\nif [ "$1" = --version ]; then echo "99.0.0 (Claude Code)"; exit 0; fi\n`, { mode: 0o700 });
  mkdirSync(paths.data, { recursive: true });
  writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ trace: true }));
  await turn(load(paths).providers[0]!, [user('Hi')]);
  assert.equal(traceOf(paths).filter((e) => e.event === 'turn-end').at(-1).reason, 'pin-replaced');
});

test('S2 trace: the binary\'s use record reaches the turn\'s trace through the extension, and nothing of it is written with the trace off', async () => {
  const on = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(on, [{ steps: [{ text: 'Hello.' }] }]);
  writeFileSync(join(on.data, 'settings.json'), JSON.stringify({ trace: true }));
  const r = await turn(load(on).providers[0]!, [user('Hi')]);
  assert.equal(r.msg.stopReason, 'stop');
  const use = traceOf(on).find((e) => e.event === 'binary-use');
  assert.ok(use, JSON.stringify(traceOf(on).map((e) => e.event)));
  assert.deepEqual([use.version, use.registered, typeof use.swept], [CLAUDE_CODE_VERSION, true, 'number']);

  const off = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(off, [{ steps: [{ text: 'Hello.' }] }]);
  await turn(load(off).providers[0]!, [user('Hi')]);
  assert.equal(existsSync(off.traceDir), false);
});

// ---- portability-status S1: /claude-status shows the plan usage the usage source holds, in the UI and in text mode.
const localTime = (ms: number) => {
  const at = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};
/** The plan usage a session before this one shared (usage.json), so a fresh session knows it before its first turn. */
function seedUsage(paths: DataPaths) {
  const at = Date.now();
  const five = at + 3_600_000;
  const week = at + 3 * 86_400_000;
  mkdirSync(paths.data, { recursive: true });
  writeFileSync(join(paths.data, 'usage.json'), JSON.stringify({ windows: {
    five_hour: { percent: 42, rejected: false, resetAt: five, at },
    seven_day: { percent: 18, rejected: false, resetAt: week, at },
  }, scopes: {} }));
  return { five, week };
}
/** What `process.stdout` is given while `run` goes on, for the chunks that are ours; anything else (the test runner's own reports) goes on to the real stream. */
async function stdoutOf(run: () => Promise<void>): Promise<string> {
  const kept: string[] = [];
  const real = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    if (/^Claude Code \d/.test(text)) { kept.push(text); return true; }
    return (real as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
  try { await run(); } finally { process.stdout.write = real; }
  return kept.join('');
}

test('S1 status: /claude-status in the UI shows the plan usage the source holds (each window\'s percent and reset), between the sign-in and the settings', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const { five, week } = seedUsage(paths);
  const pi = load(paths);
  await pi.commands.get('claude-status').handler('', pi.ctx);
  const text = pi.shown.notify[0]![0];
  assert.match(text, new RegExp(`\\nSigned in: no\\nPlan usage \\(as of the last response\\):\\n  claude: 5h 42% \\(resets ${localTime(five)}\\), week 18% \\(resets ${localTime(week)}\\)\\nClaude Code context: `));
  // It is what the source gives Gentle Shell: the same windows and percents.
  const usage = await sources(pi)[0].fetch(undefined, fetch, Date.now());
  assert.deepEqual(windowsOf(usage).map((w: any) => [w.label, w.usedPercent]), [['5h', 42], ['week', 18]]);
});

test('S1 status: /claude-status in text mode (no UI) prints the same plan usage to stdout', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const { five, week } = seedUsage(paths);
  const pi = load(paths);
  pi.ctx.hasUI = false;
  const out = await stdoutOf(() => pi.commands.get('claude-status').handler('', pi.ctx));
  assert.match(out, new RegExp(`Plan usage \\(as of the last response\\):\\n  claude: 5h 42% \\(resets ${localTime(five)}\\), week 18% \\(resets ${localTime(week)}\\)\\n`));
  assert.deepEqual(pi.shown.notify, [], 'nothing goes to the UI');
});

test('S1 status: before any usage is known /claude-status says it arrives with the first response, in the UI and in text mode', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const pi = load(paths);
  await pi.commands.get('claude-status').handler('', pi.ctx);
  assert.match(pi.shown.notify[0]![0], /\nSigned in: no\nPlan usage: usage arrives with the first response\nClaude Code context: /);
  pi.ctx.hasUI = false;
  const out = await stdoutOf(() => pi.commands.get('claude-status').handler('', pi.ctx));
  assert.match(out, /\nPlan usage: usage arrives with the first response\n/);
});

// ---- portability-status S2: a persistent footer status for what the owner must act on, cleared when it ends.
const KEY = 'pi-provider-claude';
const PLAIN_PI = { env: {} as NodeJS.ProcessEnv };
const IN_GENTLE_SHELL = { env: { PI_PROGRAM_STATUS_APP: 'gentle-shell' } as NodeJS.ProcessEnv };
const NOT_SIGNED_IN = 'Claude: not signed in, run /claude-login';
const NO_BINARY = 'Claude Code unavailable: run /claude-login';
const BLOCKED_CHIP = 'Claude: Extra Usage blocked (strict)';
const lastStatus = (pi: ReturnType<typeof load>) => pi.shown.status.at(-1);

test('S2 footer: not signed in sets the status at session start, and signing in clears it', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  rmSync(join(paths.configDir, '.credentials.json'));
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await pi.emit('session_start');
  assert.deepEqual(lastStatus(pi), [KEY, NOT_SIGNED_IN]);
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake' } }));
  await pi.emit('agent_end');
  assert.deepEqual(lastStatus(pi), [KEY, undefined]);
  await pi.emit('session_shutdown');
});

test('S2 footer: a missing Claude Code binary sets the status, and a turn that finds it usable clears it', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake' } }));
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await pi.emit('session_start');
  await until(() => lastStatus(pi)?.[1] === NO_BINARY);
  assert.deepEqual(lastStatus(pi), [KEY, NO_BINARY]);
  const r = await turn(pi.providers[0]!, [user('Hi')]);
  assert.match(r.msg.errorMessage!, /is not installed for pi-provider-claude/);
  assert.deepEqual(lastStatus(pi), [KEY, NO_BINARY], 'a turn that fails for it keeps the status');
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  assert.equal((await turn(pi.providers[0]!, [user('Hi')])).msg.stopReason, 'stop');
  assert.deepEqual(lastStatus(pi), [KEY, undefined], 'the binary runs again');
  await pi.emit('session_shutdown');
});

test('S2 footer: a binary that is there but does not run is unusable, like a missing one', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake' } }));
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await pi.emit('session_start');
  await until(() => lastStatus(pi)?.[1] === NO_BINARY);
  assert.deepEqual(lastStatus(pi), [KEY, NO_BINARY]);
  await pi.emit('session_shutdown');
});

test('S2 footer: Extra Usage blocked (strict) sets the status when a turn is stopped by it, and changing the mode clears it', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ overageInUse: true, text: 'billed' }] }]);
  strictSettings(paths);
  const pi = load(paths, { selects: ['Extra usage', 'allow', 'Done'] }, [], undefined, null, undefined, undefined, PLAIN_PI);
  await pi.emit('session_start');
  assert.deepEqual(pi.shown.status, [], 'nothing while all is fine');
  const first = await turn(pi.providers[0]!, [user('Hi')]);
  assert.match(first.msg.errorMessage!, /extra usage: strict/);
  assert.deepEqual(lastStatus(pi), [KEY, BLOCKED_CHIP]);
  await pi.commands.get('claude-settings').handler('', pi.ctx);
  assert.deepEqual(lastStatus(pi), [KEY, undefined], 'the block ended');
  await pi.emit('session_shutdown');
});

test('S2 footer: a block that ends at the plan window reset clears the status when the next turn lifts it', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installWeb(paths, 'billed-resets'); // resets 2100-01-01T00:00:00Z
  strictSettings(paths);
  let clock = Date.UTC(2099, 11, 31);
  const pi = load(paths, {}, [], undefined, null, () => clock, undefined, PLAIN_PI);
  await pi.emit('session_start');
  await assert.rejects(pi.callTool('claude_web_fetch', { url: 'https://example.com/a' }), /extra usage: strict/);
  assert.deepEqual(lastStatus(pi), [KEY, BLOCKED_CHIP]);
  clock = Date.UTC(2100, 0, 1, 0, 0, 1);
  await pi.emit('agent_start');
  assert.deepEqual(lastStatus(pi), [KEY, undefined], 'past the reset the session is no longer blocked');
  await pi.emit('session_shutdown');
});

test('S2 footer: the status is cleared on session_shutdown, and nothing is cleared when nothing was set', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  rmSync(join(paths.configDir, '.credentials.json'));
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await pi.emit('session_start');
  assert.deepEqual(lastStatus(pi), [KEY, NOT_SIGNED_IN]);
  await pi.emit('session_shutdown');
  assert.deepEqual(lastStatus(pi), [KEY, undefined]);
  const fine = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(fine, [{ steps: [{ text: 'Hello.' }] }]);
  const quiet = load(fine, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await quiet.emit('session_start');
  await settle();
  await quiet.emit('session_shutdown');
  assert.deepEqual(quiet.shown.status, [], 'signed in, binary there, no usage: nothing at all');
});

test('S2 footer: with no UI (print mode) nothing is set, whatever the state', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  seedUsage(paths);
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  pi.ctx.hasUI = false;
  await pi.emit('session_start');
  await pi.emit('agent_start');
  await pi.emit('agent_end');
  await settle();
  await pi.emit('session_shutdown');
  assert.deepEqual(pi.shown.status, []);
});

test('S2 footer: in plain pi (no Gentle Shell) the status carries the plan usage figure, and there is nothing to show when no usage is known', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  seedUsage(paths);
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await pi.emit('session_start');
  assert.deepEqual(lastStatus(pi), [KEY, 'Claude 5h 42% · week 18%']);
  rmSync(join(paths.data, 'usage.json'));
  const other = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await other.emit('session_start');
  assert.deepEqual(other.shown.status, [], 'no usage known, nothing to show');
  await pi.emit('session_shutdown');
});

test('S2 footer: inside Gentle Shell (its environment marker) the status never carries the usage figure, but still shows a state to act on', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  seedUsage(paths);
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, IN_GENTLE_SHELL);
  await pi.emit('session_start');
  await settle();
  await pi.emit('agent_end');
  assert.deepEqual(pi.shown.status, [], 'its own usage bar shows it');
  rmSync(join(paths.configDir, '.credentials.json'));
  await pi.emit('agent_end');
  assert.deepEqual(lastStatus(pi), [KEY, NOT_SIGNED_IN]);
  await pi.emit('session_shutdown');
});

test('S2 footer: a harness that fetches the usage source (a usage-source consumer, as Gentle Shell\'s listener) takes the figure off the status', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  seedUsage(paths);
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await pi.emit('session_start');
  assert.deepEqual(lastStatus(pi), [KEY, 'Claude 5h 42% · week 18%'], 'until someone reads the source');
  await sources(pi)[0].fetch(undefined, fetch, Date.now());
  assert.deepEqual(lastStatus(pi), [KEY, undefined], 'the consumer shows it');
  await pi.emit('agent_end');
  assert.deepEqual(lastStatus(pi), [KEY, undefined]);
  await pi.emit('session_shutdown');
});

// ---- the footer status is ours to show only while the active model is ours.
test('S2 footer: with another provider\'s model active, no state of ours is shown', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  rmSync(join(paths.configDir, '.credentials.json'));
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  pi.setProvider('openai');
  await pi.emit('session_start');
  await pi.emit('agent_start');
  await pi.emit('agent_end');
  await settle();
  await pi.emit('session_shutdown');
  assert.deepEqual(pi.shown.status, [], 'not signed in is nothing to the owner of another provider');
  const bare = load(dataPaths(join(scratch('ppc-ext-'), 'data')), {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  bare.setProvider('openai');
  await bare.emit('session_start');
  await until(() => false, 300);
  assert.deepEqual(bare.shown.status, [], 'nor is a missing Claude Code');
});

test('S2 footer: switching to our model shows the status at the next run start, and switching away clears it', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  rmSync(join(paths.configDir, '.credentials.json'));
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  pi.setProvider('openai');
  await pi.emit('session_start');
  assert.deepEqual(pi.shown.status, []);
  pi.setProvider(PROVIDER_ID);
  await pi.emit('agent_start');
  assert.deepEqual(lastStatus(pi), [KEY, NOT_SIGNED_IN]);
  pi.setProvider('openai');
  await pi.emit('agent_start');
  assert.deepEqual(lastStatus(pi), [KEY, undefined]);
  pi.setProvider(undefined);
  await pi.emit('agent_end');
  assert.deepEqual(pi.shown.status, [[KEY, NOT_SIGNED_IN], [KEY, undefined]], 'no model at all is not ours either');
  await pi.emit('session_shutdown');
});

test('S2 footer: a strict block is shown only while our model is active', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ overageInUse: true, text: 'billed' }] }]);
  strictSettings(paths);
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  await pi.emit('session_start');
  await turn(pi.providers[0]!, [user('Hi')]);
  assert.deepEqual(lastStatus(pi), [KEY, BLOCKED_CHIP]);
  pi.setProvider('openai');
  await pi.emit('agent_start');
  assert.deepEqual(lastStatus(pi), [KEY, undefined]);
  await pi.emit('session_shutdown');
});

test('S2 footer: in plain pi the usage figure is shown only while our model is active', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  seedUsage(paths);
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, PLAIN_PI);
  pi.setProvider('openai');
  await pi.emit('session_start');
  await pi.emit('agent_end');
  assert.deepEqual(pi.shown.status, [], 'another provider\'s session has no use for our usage');
  pi.setProvider(PROVIDER_ID);
  await pi.emit('agent_start');
  assert.deepEqual(lastStatus(pi), [KEY, 'Claude 5h 42% · week 18%']);
  await pi.emit('session_shutdown');
});

// ---- macOS and Windows (experimental) ----

/** Claude Code's `result` error for a turn: what it says when the owner is not signed in (as Claude Code words it, not this extension). */
const CLAUDE_SAYS = 'Not logged in · Please run /login';

test('on macOS a turn with no credentials file goes on to Claude Code, which reports a missing sign-in itself (the Keychain is never read); on Linux the extension stops it first', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ error: CLAUDE_SAYS }] }]);
  rmSync(join(paths.configDir, '.credentials.json'));
  const mac = await turn(load(paths, {}, [], undefined, null, undefined, undefined, { platform: 'darwin' }).providers[0]!, [user('Hi')]);
  assert.equal(mac.msg.stopReason, 'error');
  // Claude Code says "Please run /login", which is pi's own command: the owner is told this extension's.
  assert.equal(mac.msg.errorMessage, 'Not signed in to Claude for pi-provider-claude. Run /claude-login to sign in with your Claude subscription.');
  assert.doesNotMatch(mac.msg.errorMessage!, /\/login\b/);
  const linux = await turn(load(paths, {}, [], undefined, null, undefined, undefined, { platform: 'linux' }).providers[0]!, [user('Hi')]);
  assert.match(linux.msg.errorMessage!, /^Not signed in to Claude for pi-provider-claude\. Run \/claude-login/);
});

test('on macOS the footer does not say "not signed in" for a missing file, and says it on Linux, and with a token file neither does', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  rmSync(join(paths.configDir, '.credentials.json'));
  const mac = load(paths, {}, [], undefined, null, undefined, undefined, { ...PLAIN_PI, platform: 'darwin' });
  await mac.emit('session_start');
  assert.deepEqual(lastStatus(mac), undefined, 'nothing is shown: the owner is not told something that may be untrue');
  const linux = load(paths, {}, [], undefined, null, undefined, undefined, { ...PLAIN_PI, platform: 'linux' });
  await linux.emit('session_start');
  assert.deepEqual(lastStatus(linux), [KEY, NOT_SIGNED_IN]);
  await mac.emit('session_shutdown');
  await linux.emit('session_shutdown');
});

test('on Windows the extension runs claude.exe, which is not the binary of a Linux system', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  const exe = join(paths.binDir, CLAUDE_CODE_VERSION, 'claude.exe');
  copyFileSync(binaryPath(paths), exe);
  rmSync(binaryPath(paths));
  const windows = load(paths, {}, [], undefined, null, undefined, undefined, { platform: 'win32' });
  assert.equal((await turn(windows.providers[0]!, [user('Hi')])).msg.stopReason, 'stop');
  await windows.emit('session_shutdown');
  const linux = await turn(load(paths, {}, [], undefined, null, undefined, undefined, { platform: 'linux' }).providers[0]!, [user('Hi')]);
  assert.match(linux.msg.errorMessage!, /is not installed for pi-provider-claude/);
});

test('the /claude-status the extension runs says what platform is experimental (one line), for the platform it acts for', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  const out = async (platform: string) => stdoutOf(() => load(paths, {}, [], undefined, null, undefined, undefined, { env: {} as NodeJS.ProcessEnv, platform }).commands.get('claude-status').handler('', { ...{ hasUI: false }, sessionManager: { getSessionId: () => 's' } }));
  assert.match(await out('darwin'), /\nmacOS support is experimental \(Linux is the stable platform\): please report problems\.\nSigned in: unknown/);
  assert.doesNotMatch(await out('linux'), /experimental/);
});

test('S1: on macOS a turn Claude Code answers with "Not logged in" ends with the not-signed-in reason, and any other error of Claude Code keeps its message', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ error: CLAUDE_SAYS }] }]);
  writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ trace: true }));
  rmSync(join(paths.configDir, '.credentials.json'));
  const pi = load(paths, {}, [], undefined, null, undefined, undefined, { platform: 'darwin' });
  const signedOut = await turn(pi.providers[0]!, [user('Hi')]);
  assert.equal(signedOut.msg.stopReason, 'error');
  assert.equal(traceOf(paths).filter((e) => e.event === 'turn-end').at(-1).reason, 'not-signed-in');
  await pi.emit('session_shutdown');
  const other = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(other, [{ steps: [{ error: 'Something else went wrong' }] }]);
  const failed = await turn(load(other).providers[0]!, [user('Hi')]);
  assert.equal(failed.msg.errorMessage, 'claude: Something else went wrong');
});

test('S3: on macOS a session start offers the new Claude Code although there is no sign-in file (the Keychain may hold the sign-in); on Linux, with no sign-in, it does not', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  installPrevious(paths, '2.1.300', []);
  rmSync(join(paths.configDir, '.credentials.json'));
  const download = (calls: unknown[]) => async () => { calls.push(1); return binaryPath(paths); };
  const linuxCalls: unknown[] = [];
  const linux = load(paths, { confirm: [true] }, [], download(linuxCalls), null, undefined, undefined, { platform: 'linux' });
  await linux.emit('session_start');
  await settle();
  assert.deepEqual([linux.shown.confirm, linuxCalls], [[], []], 'signed out on Linux: nothing is offered');
  const macCalls: unknown[] = [];
  const mac = load(paths, { confirm: [true] }, [], async (_p, options) => {
    macCalls.push(1);
    await options?.confirm?.('Download it now? (y/n)');
    return binaryPath(paths);
  }, null, undefined, undefined, { platform: 'darwin' });
  await mac.emit('session_start');
  await until(() => macCalls.length > 0);
  assert.equal(mac.shown.confirm.length, 1, 'offered');
  assert.equal(mac.shown.confirm[0]![0], 'Claude Code update');
});

test('L29: a pi start asks the binary for its version once, however many places ask at the same time (the footer check, the update offer and the first turn were three), and again only when the file changes', async () => {
  const paths = dataPaths(join(scratch('ppc-ext-'), 'data'));
  install(paths, [{ steps: [{ text: 'Hello.' }] }]);
  const log = join(paths.data, 'versions.log');
  const wrapper = (extra: string) => `#!/bin/sh\nif [ "$1" = --version ]; then echo x >> '${log}'; sleep 0.4; echo "${CLAUDE_CODE_VERSION} (Claude Code)"; exit 0; fi\n${extra}exec "${process.execPath}" "${FAKE}" "$@"\n`;
  writeFileSync(binaryPath(paths), wrapper(''), { mode: 0o700 });
  const runs = () => (existsSync(log) ? readFileSync(log, 'utf8').length / 2 : 0);
  const pi = load(paths);
  await Promise.all([pi.emit('session_start'), turn(pi.providers[0]!, [user('Hi')]), pi.emit('agent_start')]);
  await settle();
  assert.equal(runs(), 1, 'one `claude --version` for the session start and its first turn');
  await turn(pi.providers[0]!, [user('Again')]);
  assert.equal(runs(), 1, 'a later turn uses the answer');
  // The file changes: the next check runs again.
  writeFileSync(binaryPath(paths), wrapper('# changed\n'), { mode: 0o700 });
  await pi.emit('session_start');
  await settle();
  await turn(pi.providers[0]!, [user('After the change')]);
  assert.equal(runs(), 2, 'a changed file is checked again, once');
  await pi.emit('session_shutdown');
});
