// The measuring half of the benchmark. It runs inside the sandbox `run.ts` builds (no network but loopback, no real home) and
// does not install anything: it takes a plan, runs each project's variants through the scenario in a real pi against the
// scripted API on 127.0.0.1, and writes the numbers (never the requests, which hold local paths) to the plan's output file.
//
//   node bench/measure.ts <plan.json>
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fakeInstall, sealNetwork } from '../test/conformance/claude.ts';
import { startMockApi, type Captured, type MockApi } from '../test/conformance/mock-api.ts';
import { CLAUDE_CODE_VERSION } from '../src/env.ts';
import { byteLength, cacheOrder, countProcesses, isConversation, partBytes, repeatOf, scrubPaths } from './metrics.ts';
import { PiProcess } from './pi-rpc.ts';
import { PROJECTS, type Project, type RunDirs, type Variant } from './projects.ts';
import { files, prompts, replyFor, type Size } from './scenario.ts';

export interface Plan {
  out: string;
  node: string;
  piCli: string;
  /** The pinned Claude Code binary every project is pointed at. */
  claude: string;
  repeats: number;
  sizes: Size[];
  cells: Array<{ project: string; variant: string; /** The installed package's entry file; the checkout's own for ours. */ extension: string }>;
}

export interface RequestRecord {
  turn: string;
  kind: 'conversation' | 'auxiliary';
  model: string | null;
  maxTokens: number | null;
  tools: number;
  /** The request's size on the wire: its Content-Length (the body re-serialized when the header is missing). */
  bytes: number;
  /** The request in the order the cache reads it, without `cache_control`, in bytes. */
  cacheBytes: number;
  /** Where those bytes go. */
  parts: { tools: number; toolCount: number; system: number; messages: number };
  /** Conversation requests only, from the second on: what it repeats of the conversation request before it. */
  prefixBytes: number | null;
  share: number | null;
  /** Conversation requests only, from the second on: whether it starts with the whole request before it, and where it first differs when not. */
  extendsWhole: boolean | null;
  divergedAt: string | null;
  /** From the prompt (or, for a request that follows a tool call, from the answer to the one before) to this request's arrival. */
  msSinceTrigger: number;
  afterToolCall: boolean;
}

export interface RunRecord {
  project: string;
  variant: string;
  size: Size;
  repeat: number;
  ok: boolean;
  error?: string;
  requests: RequestRecord[];
  /** `claude` processes the project started, and the ones that only asked something (version, sign-in). */
  processes: { sessions: number; probes: number; afterRestart: { sessions: number; probes: number } };
  /** The flag names of each `claude` start, in order (their values are not kept). */
  starts: string[];
  /** HTTP requests to the scripted API that are not Messages requests (token counts, profile lookups). */
  otherRequests: number;
  /** Milliseconds from pi starting until it answered its first command, for each of the two pi processes. */
  startupMs: number[];
}

const now = () => performance.timeOrigin + performance.now();
const readText = (file: string): string => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };

function wrapperScript(binary: string, apiUrl: string, log: string): string {
  // Appends a line per start with the time and the flag names only (never their values), then runs the real binary.
  return [
    '#!/bin/sh',
    `printf '%s\\t' "$(date +%s%N)" >> '${log}'`,
    `case "$1" in -*) ;; *) printf '%s ' "$1" >> '${log}' ;; esac`,
    `for a in "$@"; do case "$a" in -*) printf '%s ' "\${a%%=*}" >> '${log}' ;; esac; done`,
    `printf '\\n' >> '${log}'`,
    `export ANTHROPIC_BASE_URL='${apiUrl}'`,
    `exec '${binary}' "$@"`,
    '',
  ].join('\n');
}

/** The environment of every process of a run: scratch folders, a made-up sign-in's config folder, no credential, a sealed network. */
function confinedEnv(plan: Plan, dirs: RunDirs, extra: Record<string, string>): Record<string, string> {
  const proxy = 'http://127.0.0.1:9';
  return {
    PATH: `${dirname(plan.node)}:/usr/bin:/bin`,
    HOME: dirs.home, TMPDIR: dirs.tmp, LANG: 'C.UTF-8',
    PI_CODING_AGENT_DIR: dirs.agent, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
    CLAUDE_CONFIG_DIR: dirs.claudeConfig,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
    ...extra,
  };
}

interface Captures { turn: string; at: number; repliedAt: number; body: any; length: number | undefined; toolCalled: boolean }

async function runOnce(plan: Plan, project: Project, variant: Variant, extension: string, size: Size, repeat: number, api: MockApi): Promise<RunRecord> {
  const made = fakeInstall(plan.claude, api.url);
  const dirs: RunDirs = {
    home: join(made.root, 'home'), agent: join(made.root, 'agent'), work: join(made.root, 'work'), tmp: join(made.root, 'tmp'),
    claudeConfig: made.paths.configDir, data: made.paths.data,
  };
  for (const dir of [dirs.home, dirs.agent, dirs.work, dirs.tmp]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(files(size))) writeFileSync(join(dirs.work, name), text);
  const spawnLog = join(made.root, 'claude-starts.log');
  const wrapper = join(made.root, 'claude-wrapper');
  writeFileSync(wrapper, wrapperScript(plan.claude, api.url, spawnLog));
  chmodSync(wrapper, 0o700);
  // Our extension runs the pinned version from its own data folder: the wrapper stands in that place.
  const ours = join(made.paths.binDir, CLAUDE_CODE_VERSION, 'claude');
  mkdirSync(dirname(ours), { recursive: true });
  writeFileSync(ours, readFileSync(wrapper));
  chmodSync(ours, 0o700);

  const record: RunRecord = {
    project: project.id, variant: variant.id, size, repeat, ok: false, requests: [],
    processes: { sessions: 0, probes: 0, afterRestart: { sessions: 0, probes: 0 } }, otherRequests: 0, startupMs: [], starts: [],
  };
  const captured: Captures[] = [];
  let turn = 'startup';
  api.requests.length = 0;
  api.others.length = 0;
  api.reply = (request: Captured) => {
    const at = now();
    const reply = replyFor(size, request);
    captured.push({
      turn, at, repliedAt: now(), body: request.body, length: Number(request.headers['content-length']) || undefined,
      toolCalled: 'blocks' in reply && reply.blocks.some((b) => b.type === 'tool_use'),
    });
    return reply;
  };

  const prepared = variant.prepare({ dirs, extension, claude: wrapper });
  const env = confinedEnv(plan, dirs, prepared.env);
  const start = (extraArgs: string[]) => new PiProcess(plan.node, [plan.piCli, '--mode', 'rpc', '-ne', ...prepared.args, ...extraArgs], { env, cwd: dirs.work });
  const turnStarts: Array<{ name: string; sentAt: number }> = [];
  const [first, second, third] = prompts(size);
  let restartAt = Infinity;

  const ask = async (pi: PiProcess, name: string, text: string) => {
    turn = name;
    const from = pi.events.length;
    turnStarts.push({ name, sentAt: now() });
    await pi.command({ type: 'prompt', message: text });
    await pi.waitFor((r) => r.type === 'agent_settled', 120_000, from, `the end of ${name}`);
    const failed = pi.events.slice(from).find((r) => r.type === 'message_end' && r.message?.role === 'assistant' && (r.message.stopReason === 'error' || r.message.stopReason === 'aborted'));
    if (failed) throw new Error(`the ${name} answer ended with ${failed.message.stopReason}: ${String(failed.message.errorMessage ?? '').slice(0, 300)}`);
  };
  const ready = async (pi: PiProcess, label: string, startedAt: number) => {
    const state = await pi.command({ type: 'get_state' }, 60_000);
    record.startupMs.push(Math.round(now() - startedAt));
    const model = state.data?.model;
    const want = prepared.args[prepared.args.indexOf('--model') + 1];
    if (!model || `${model.provider}/${model.id}` !== want) throw new Error(`${label}: pi selected ${model ? `${model.provider}/${model.id}` : 'no model'}, not ${want}`);
  };

  try {
    const pi1 = start([]);
    try {
      await ready(pi1, 'first pi', now());
      await ask(pi1, 'first', first);
      await ask(pi1, 'follow-up', second);
    } finally { await pi1.close(); }
    await new Promise((r) => setTimeout(r, 500));
    restartAt = now();
    const pi2 = start(['--continue']);
    try {
      await ready(pi2, 'restarted pi', restartAt);
      await ask(pi2, 'resumed', third);
    } finally { await pi2.close(); }
    await new Promise((r) => setTimeout(r, 500));
    record.ok = true;
  } catch (error) {
    record.error = scrubPaths(String((error as Error).message ?? error)).slice(0, 400);
  }

  // The requests, in arrival order, with what each repeats of the conversation request before it.
  let previous: any;
  let previousTurn = '';
  let previousReplyAt = 0;
  let previousCalled = false;
  for (const c of captured) {
    const conversation = isConversation(c.body);
    const afterToolCall = conversation && previousCalled && c.turn === previousTurn;
    const triggerAt = afterToolCall ? previousReplyAt : turnStarts.find((t) => t.name === c.turn)?.sentAt ?? c.at;
    const entry: RequestRecord = {
      turn: c.turn, kind: conversation ? 'conversation' : 'auxiliary', model: c.body.model ?? null, maxTokens: c.body.max_tokens ?? null,
      tools: c.body.tools?.length ?? 0, bytes: c.length ?? byteLength(JSON.stringify(c.body)), cacheBytes: byteLength(cacheOrder(c.body)), parts: partBytes(c.body),
      prefixBytes: null, share: null, extendsWhole: null, divergedAt: null, msSinceTrigger: Math.round((c.at - triggerAt) * 10) / 10, afterToolCall,
    };
    if (conversation) {
      if (previous) { const r = repeatOf(previous, c.body); entry.prefixBytes = r.prefixBytes; entry.share = Math.round(r.share * 10_000) / 10_000; entry.extendsWhole = r.extendsWhole; entry.divergedAt = r.divergedAt; }
      previous = c.body;
      previousTurn = c.turn;
      previousReplyAt = c.repliedAt;
      previousCalled = c.toolCalled;
    }
    record.requests.push(entry);
  }
  const starts = readText(spawnLog).split('\n').filter((line) => line.includes('\t')).map((line) => { const [ns, flags] = line.split('\t'); return { at: Number(ns) / 1e6, flags: flags ?? '' }; });
  const split = (list: typeof starts) => countProcesses(list.map((s) => s.flags));
  const all = split(starts);
  const after = split(starts.filter((s) => s.at >= restartAt));
  record.processes = { ...all, afterRestart: after };
  record.starts = starts.map((s) => s.flags.trim());
  record.otherRequests = api.others.length;
  rmSync(made.root, { recursive: true, force: true });
  return record;
}

async function main(planFile: string): Promise<void> {
  const plan: Plan = JSON.parse(readFileSync(planFile, 'utf8'));
  sealNetwork();
  const api = await startMockApi();
  const runs: RunRecord[] = [];
  try {
    // One run that is not kept: the first start of a 300 MB binary and of pi reads them from disk, which would land in whichever cell ran first.
    const first = plan.cells[0];
    if (first) {
      const project = PROJECTS.find((p) => p.id === first.project)!;
      const warm = await runOnce(plan, project, project.variants.find((v) => v.id === first.variant)!, first.extension, 'short', 0, api);
      process.stderr.write(`warm-up (not kept): ${warm.ok ? 'ok' : `failed: ${warm.error}`}\n`);
    }
    for (const size of plan.sizes) {
      for (const cell of plan.cells) {
        const project = PROJECTS.find((p) => p.id === cell.project)!;
        const variant = project.variants.find((v) => v.id === cell.variant)!;
        for (let repeat = 1; repeat <= plan.repeats; repeat++) {
          const run = await runOnce(plan, project, variant, cell.extension, size, repeat, api);
          runs.push(run);
          process.stderr.write(`${run.ok ? 'ok  ' : 'FAIL'} ${project.id}/${variant.id} ${size} #${repeat}${run.ok ? ` (${run.requests.filter((r) => r.kind === 'conversation').length} conversation requests, ${run.processes.sessions} claude)` : `: ${run.error}`}\n`);
          writeFileSync(plan.out, JSON.stringify(runs));
          if (!run.ok && repeat === 1) break; // a cell that fails its first run is reported as not measured, not repeated
        }
      }
    }
  } finally {
    await api.close();
  }
}

if (process.argv[2]) await main(process.argv[2]);
