// The extension on the real pinned Claude Code binary of the system it runs on (Linux, macOS or Windows; x64 or arm64), with no
// shell wrapper: `npm run smoke`. The binary is the extension's own checked download (ensureBinary: integrity and extraction
// are real), driven by the extension's own ClaudeProcess and web runner against a scripted API (test/conformance/mock-api.ts)
// on 127.0.0.1. ClaudeProcess gets the mock through the environment it is given (`claudeEnv(paths, extra)`), the web runner
// through a `spawn` that adds the same variables, since a wrapper script cannot start as claude.exe.
//
// The binary is kept in `PI_PROVIDER_CLAUDE_CONFORMANCE_CACHE` (default ~/.cache/pi-provider-claude-conformance, shared with
// `npm run conformance`), so it is downloaded once.
//
// The sign-in is a made-up token in the environment (`CLAUDE_CODE_OAUTH_TOKEN`), never a sign-in: nothing is written to
// Claude Code's credential file and macOS's Keychain is not used for it. What that leaves unproven: reading and refreshing
// `.credentials.json`, the Keychain on macOS, the extension's own sign-in check (src/account.ts) and a real account; those
// stay with a person on a Mac and on Windows. Every other request goes to a proxy that does not exist.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { binaryName, claudePlatform, reportedVersion } from '../../src/binary.ts';
import { CLAUDE_CODE_VERSION, claudeEnv, dataPaths, type DataPaths } from '../../src/env.ts';
import { ClaudeProcess, type McpTool } from '../../src/provider/claude-process.ts';
import { toolId } from '../../src/provider/history.ts';
import { killTree } from '../../src/process-tree.ts';
import { claudeRunner, type RunClaude } from '../../src/web/run.ts';
import { webRequests } from '../../src/web/web.ts';
import { pinnedBinary, sealNetwork } from '../conformance/claude.ts';
import { startMockApi, type Captured, type MockApi, type Reply } from '../conformance/mock-api.ts';

const MODEL = 'claude-sonnet-5-5';
const TOKEN = 'sk-ant-oat01-smoke-not-real';

// Text that is hard to pass through a command line or a pipe on Windows: quotes of both kinds, JSON, a backslash path with a
// trailing backslash, a newline, a tab, a percent variable, shell characters and non-ASCII text (accents, CJK, an emoji).
const AWKWARD = `say "hi" and 'bye' {"k":[1,"two",null]} C:\\temp\\new folder\\ %PATH% $HOME ^& | > < ; \`x\`\n\tline two: ñandú, 日本語, 😀`;
const SYSTEM = `You are pi, a coding agent. SMOKE-SYSTEM-MARKER ${AWKWARD}`;
const TOOL_ARGS = { name: AWKWARD, empty: '', json: '{"a":"b \\"c\\""}', list: ['', 'x y', '日本'] };
const TOOL_RESULT = `result: ${AWKWARD}`;
const READ_NOTE: McpTool = {
  name: 'read_note', description: `Read a note by name. ${AWKWARD}`,
  inputSchema: { type: 'object', properties: { name: { type: 'string' }, empty: { type: 'string' }, json: { type: 'string' }, list: { type: 'array', items: { type: 'string' } } }, required: ['name'] },
};

let api: MockApi;
let binary: string;
let root: string;
let paths: DataPaths;
const processes: ClaudeProcess[] = [];

before(async () => {
  // The binary is downloaded and checked first, with the real network; then the network is sealed.
  binary = await pinnedBinary();
  sealNetwork();
  api = await startMockApi();
  root = mkdtempSync(join(tmpdir(), 'ppc-smoke-'));
  paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
}, { timeout: 15 * 60_000 });

after(async () => {
  for (const p of processes) { p.kill(); await p.exited; }
  await api?.close();
  // A moment's retry: on Windows a folder is busy while the process that was in it is still ending.
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** What points Claude Code at the mock and signs it in with a made-up token (not a sign-in: no file, no Keychain). */
const apiEnv = (): Record<string, string> => ({ ANTHROPIC_BASE_URL: api.url, CLAUDE_CODE_OAUTH_TOKEN: TOKEN });

const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };

async function until<T>(what: string, check: () => T | undefined | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const lastUser = (body: any): string => JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content ?? '');
const systemText = (body: any): string => (typeof body.system === 'string' ? body.system : (body.system ?? []).map((b: any) => b.text).join('\n'));

function launch(extra: Record<string, string> = {}): ClaudeProcess {
  const cwd = mkdtempSync(join(root, 'cwd-'));
  const proc = new ClaudeProcess({
    claudePath: binary, env: claudeEnv(paths, { ...apiEnv(), ...extra }), model: MODEL, systemPrompt: SYSTEM, tools: [READ_NOTE], effort: undefined,
    cwd, runDir: join(paths.runDir, 'smoke'),
  });
  processes.push(proc);
  return proc;
}

/** Reads events until the turn ends (a result), or until an answer calls a tool (Claude Code then waits for pi). */
async function turn(proc: ClaudeProcess): Promise<{ end: 'result' | 'tool'; events: any[] }> {
  const signal = AbortSignal.timeout(60_000);
  const events: any[] = [];
  for (;;) {
    const e = await proc.next(signal);
    if (e === undefined) throw new Error(`claude exited: ${JSON.stringify(proc.exit)} ${JSON.stringify(proc.queued())}`);
    events.push(e);
    if (e.type === 'result') return { end: 'result', events };
    if (e.type === 'assistant' && e.message?.content?.some((c: any) => c.type === 'tool_use')) return { end: 'tool', events };
  }
}

const texts = (events: any[]): string[] => events.filter((e) => e.type === 'assistant').flatMap((e) => e.message.content).filter((c: any) => c.type === 'text').map((c: any) => c.text);

test('the pinned binary of this system downloads through the extension, runs, and reports the pin', async () => {
  assert.equal(binary.endsWith(binaryName()), true, binary);
  assert.ok(claudePlatform(), 'this system has a pin');
  assert.equal(await reportedVersion(binary, paths), CLAUDE_CODE_VERSION);
});

test('a turn, a tool call answered by pi, a follow-up in the same process and a clean stop, with awkward text arriving unchanged', async (t) => {
  api.reply = (req: Captured): Reply => {
    const last = lastUser(req.body);
    if (last.includes('tool_result')) return { blocks: [{ type: 'text', text: 'The note says: done.' }] };
    if (last.includes('USE-THE-TOOL')) return { blocks: [{ type: 'tool_use', id: 'toolu_smoke_1', name: 'mcp__pi__read_note', input: TOOL_ARGS }] };
    if (last.includes('FOLLOW-UP')) return { blocks: [{ type: 'text', text: 'Follow-up answered.' }] };
    return { blocks: [{ type: 'text', text: `Hello ${AWKWARD}` }] };
  };
  const from = api.requests.length;
  const proc = launch();
  await proc.ready;
  const pid = proc.child.pid!;
  assert.ok(isAlive(pid));

  // 1. A text answer.
  proc.send([{ type: 'text', text: `Hello. ${AWKWARD}` }]);
  const first = await turn(proc);
  assert.equal(first.end, 'result');
  assert.deepEqual(texts(first.events), [`Hello ${AWKWARD}`]);
  assert.equal(first.events.findLast((e) => e.type === 'result').is_error, false);

  // 2. A tool call: the API calls pi's tool, pi (here the test) answers it, and the API gets the result.
  proc.send([{ type: 'text', text: 'USE-THE-TOOL' }]);
  const call = await turn(proc);
  assert.equal(call.end, 'tool');
  proc.awaiting = [{ id: toolId('toolu_smoke_1'), name: 'read_note', args: TOOL_ARGS }];
  // What pi's tool is called with: the arguments of the MCP call, as Claude Code sent them.
  const held = await until('the MCP tool call', () => (proc as any).calls[0]);
  assert.equal(held.name, 'read_note');
  assert.deepEqual(held.args, TOOL_ARGS, 'the arguments reached pi\'s tool changed');
  proc.deliver(new Map([[toolId('toolu_smoke_1'), { content: TOOL_RESULT }]]));
  const answered = await turn(proc);
  assert.equal(answered.end, 'result');
  assert.deepEqual(texts(answered.events), ['The note says: done.']);

  // 3. A follow-up in the same process.
  proc.send([{ type: 'text', text: 'FOLLOW-UP' }]);
  const follow = await turn(proc);
  assert.deepEqual(texts(follow.events), ['Follow-up answered.']);
  assert.equal(proc.child.pid, pid);
  assert.ok(proc.alive && isAlive(pid));

  // What reached the API, byte for byte.
  const sent = api.requests.slice(from);
  assert.equal(sent.length, 4, 'one request per answer');
  for (const req of sent) {
    assert.equal(req.body.model, MODEL);
    assert.ok(systemText(req.body).includes(SYSTEM), 'the system prompt reached the API changed');
    assert.deepEqual((req.body.tools ?? []).map((tool: any) => tool.name), ['mcp__pi__read_note'], 'only pi\'s tool reaches the model');
    assert.match(String(req.headers.authorization), /^Bearer sk-ant-oat01-smoke-not-real$/);
  }
  assert.equal(sent[0]!.body.tools[0].description, READ_NOTE.description, 'the tool description reached the API changed');
  assert.ok(JSON.stringify(sent[0]!.body.messages).includes(JSON.stringify(`Hello. ${AWKWARD}`).slice(1, -1)), 'the user text reached the API changed');
  const back = sent[2]!.body.messages;
  const use = back.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).find((b: any) => b.type === 'tool_use');
  assert.deepEqual(use.input, TOOL_ARGS, 'the tool arguments came back to the API changed');
  const result = back.at(-1).content.find((b: any) => b.type === 'tool_result');
  assert.equal(result.tool_use_id, 'toolu_smoke_1');
  assert.notEqual(result.is_error, true, JSON.stringify(result));
  assert.equal(result.content.map((b: any) => b.text ?? '').join(''), TOOL_RESULT, 'pi\'s result reached the API changed');
  // The follow-up carries the conversation so far: the same prefix, one answer longer.
  assert.ok(sent[3]!.body.messages.length > sent[2]!.body.messages.length);
  assert.equal(JSON.stringify(sent[3]!.body.messages[0]), JSON.stringify(sent[0]!.body.messages[0]));
  t.diagnostic(`4 requests, one process (pid ${pid}), ${JSON.stringify(TOOL_ARGS).length} bytes of tool arguments`);

  // 4. A clean stop: the process exits by itself, and nothing of it is left.
  await proc.stop();
  assert.equal(proc.alive, false);
  assert.ok(proc.exit, 'the process did not end');
  assert.equal(isAlive(pid), false, 'the process is still running after stop');
  assert.equal(existsSync(join(paths.runDir, 'smoke', `${proc.sessionId}.record`)), false, 'the process left its mark behind');
});

test('aborting a turn that waits for pi\'s tool ends the process', async () => {
  api.reply = () => ({ blocks: [{ type: 'tool_use', id: 'toolu_smoke_abort', name: 'mcp__pi__read_note', input: { name: 'x' } }] });
  const proc = launch();
  await proc.ready;
  const pid = proc.child.pid!;
  proc.send([{ type: 'text', text: 'USE-THE-TOOL' }]);
  assert.equal((await turn(proc)).end, 'tool');
  assert.ok(isAlive(pid));
  proc.kill();
  await Promise.race([proc.exited, new Promise((_, reject) => setTimeout(() => reject(new Error('the process did not end after kill')), 20_000))]);
  assert.equal(proc.alive, false);
  await until('the process to be gone', () => !isAlive(pid));
});

/** A runner on the pinned binary, pointed at the mock: `spawn` adds the variables the web runner's environment does not carry. */
function runner(): RunClaude {
  const starter = ((file: string, args: string[], options: any) => spawn(file, args, { ...options, env: { ...options.env, ...apiEnv() } })) as typeof spawn;
  return claudeRunner(paths, async () => binary, () => false, undefined, { spawn: starter });
}

test('a web run: arguments with an empty value, quotes, JSON, a newline and non-ASCII text arrive unchanged, and a search returns its results', async () => {
  // 1. A run with no tool (`--tools ''` is an empty value) and a hard system prompt on the command line.
  api.reply = () => ({ blocks: [{ type: 'text', text: `echo ${AWKWARD}` }] });
  let from = api.requests.length;
  const system = `Answer. ${AWKWARD} {"json":true}`;
  const answer = await runner()({ prompt: `Say it. ${AWKWARD}`, system, model: MODEL, tools: '', timeoutMs: 60_000 });
  assert.equal(answer, `echo ${AWKWARD}`);
  const [plain] = api.requests.slice(from);
  assert.ok(systemText(plain!.body).includes(system), 'the system prompt reached the API changed');
  assert.ok(JSON.stringify(plain!.body.messages).includes(JSON.stringify(`Say it. ${AWKWARD}`).slice(1, -1)), 'the prompt reached the API changed');
  assert.deepEqual(plain!.body.tools ?? [], [], 'a run with no tools offered tools');

  // 2. A search: Claude Code's WebSearch, answered by the scripted server-side search.
  api.reply = (req) => {
    const tools = (req.body.tools ?? []) as any[];
    if (tools.some((tool) => String(tool.type ?? '').startsWith('web_search'))) {
      return { blocks: [
        { type: 'server_tool_use', id: 'srvtoolu_smoke', name: 'web_search', input: { query: 'smoke' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_smoke', content: [{ type: 'web_search_result', title: 'Example', url: 'https://example.com/a', encrypted_content: 'x', page_age: null }] },
        { type: 'text', text: 'Example: https://example.com/a' },
      ] };
    }
    if (lastUser(req.body).includes('tool_result')) return { blocks: [{ type: 'text', text: '[{"title":"Example","url":"https://example.com/a","snippet":"An example."}]' }] };
    return { blocks: [{ type: 'tool_use', id: 'toolu_smoke_web', name: 'WebSearch', input: { query: 'smoke' } }] };
  };
  from = api.requests.length;
  const results = await webRequests(runner()).search('smoke');
  assert.deepEqual(results, [{ title: 'Example', url: 'https://example.com/a', snippet: 'An example.' }]);
  assert.deepEqual((api.requests[from]!.body.tools ?? []).map((tool: any) => tool.name), ['WebSearch']);
});

// A run that is working when it is cancelled: its API is a server that takes the request and never answers. The processes under
// Claude Code are listed then (whatever it starts: on Linux and macOS `ps`, on Windows PowerShell), and after the abort it and
// every one of them must be gone.
test('aborting a running web run ends Claude Code and everything it started', async (t) => {
  let asked = 0;
  const stuck = createServer((req) => { asked++; req.resume(); });
  await new Promise<void>((resolve) => stuck.listen(0, '127.0.0.1', resolve));
  try {
    let claude: number | undefined;
    const starter = ((file: string, args: string[], options: any) => {
      const child = spawn(file, args, { ...options, env: { ...options.env, ...apiEnv(), ANTHROPIC_BASE_URL: `http://127.0.0.1:${(stuck.address() as AddressInfo).port}` } });
      claude = child.pid;
      return child;
    }) as typeof spawn;
    const abort = new AbortController();
    const run = claudeRunner(paths, async () => binary, () => false, undefined, { spawn: starter })({
      prompt: 'Wait.', system: 'You answer.', model: MODEL, tools: '', timeoutMs: 120_000, signal: abort.signal,
    });
    const failure = run.then(() => undefined, (error: Error) => error);
    await until('Claude Code to ask the API', () => asked > 0, 60_000);
    assert.ok(claude !== undefined && isAlive(claude), 'Claude Code runs before the abort');
    const tree = descendants(claude!);
    t.diagnostic(`Claude Code (pid ${claude}) has ${tree.length} process(es) under it while the run waits`);
    abort.abort();
    const error = await failure;
    assert.match(String(error?.message), /cancelled/);
    await until('Claude Code to be gone', () => !isAlive(claude!), 20_000);
    for (const pid of tree) await until(`process ${pid} under Claude Code to be gone`, () => !isAlive(pid), 20_000);
  } finally {
    stuck.closeAllConnections();
    await new Promise((r) => stuck.close(r));
  }
});

// Claude Code starts nothing of its own under the extension's flags (the test above lists 0), so the tree the extension ends is
// shown with a real one: a process that starts another, ended the way the web runner ends a run (a process group on Linux and
// macOS, `taskkill /T` on Windows). It proves the system's own mechanism, which no stand-in Claude Code can.
test('killTree ends a process and the process it started, on this system', async () => {
  const windows = process.platform === 'win32';
  const dir = mkdtempSync(join(root, 'kill-'));
  const pidFile = join(dir, 'grandchild.txt');
  const code = `const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)', ${JSON.stringify(pidFile)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore', windowsHide: true, ...(windows ? {} : { detached: true }) });
  const grandchild = Number(await until('the grandchild to start', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim(), 30_000));
  assert.ok(isAlive(child.pid!) && isAlive(grandchild));
  killTree(child, { group: !windows });
  await until('the process to be gone', () => !isAlive(child.pid!), 20_000);
  await until('the process it started to be gone', () => !isAlive(grandchild), 20_000);
});

/** The processes under `pid` (children, their children...), by their parent links. */
function descendants(pid: number): number[] {
  const table = process.platform === 'win32'
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.ParentProcessId }"], { encoding: 'utf8', windowsHide: true })
    : execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  const parents = new Map<number, number[]>();
  for (const line of table.split(/\r?\n/)) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child && parent) parents.set(parent, [...(parents.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  for (const next = [pid]; next.length;) for (const child of parents.get(next.shift()!) ?? []) { found.push(child); next.push(child); }
  return found;
}
