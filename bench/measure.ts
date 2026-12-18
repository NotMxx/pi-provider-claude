// The measuring half of the benchmark. It runs inside the sandbox `run.ts` builds (no network but loopback, no real home) and
// does not install anything: it takes a plan, runs each project's variants through the scenario in a real pi against the
// scripted API on 127.0.0.1, and writes the numbers (never the requests, which hold local paths) to the plan's output file.
//
//   node bench/measure.ts <plan.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { sealNetwork } from '../test/conformance/claude.ts';
import { startMockApi, type MockApi } from '../test/conformance/mock-api.ts';
import type { Host } from './hosts.ts';
import { byteLength, cacheOrder, countProcesses, isConversation, partBytes, repeatOf, scrubPaths } from './metrics.ts';
import { PROJECTS, type Project, type Variant } from './projects.ts';
import { checkScenario, prompts, replyFor, type Size } from './scenario.ts';
import { runExtraScenario } from './scenario-runs.ts';
import type { ScenarioId, ScenarioRecord } from './scenarios.ts';
import { now, Session, sleep } from './session.ts';

export interface Plan {
  out: string;
  node: string;
  piCli: string;
  /** Gentle Shell's launcher (`bin/gentle-shell.mjs` of the installed `gentle-pi`), when the host `gentle-shell` is to run. */
  gentleShell?: string;
  /** The pinned Claude Code binary every project is pointed at. */
  claude: string;
  repeats: number;
  sizes: Size[];
  hosts: Host[];
  scenarios: ScenarioId[];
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

/** What `measure.ts` writes to the plan's output file. */
export interface Output { runs: RunRecord[]; scenarios: ScenarioRecord[] }

/** One run of the conversation scenario. */
export interface RunRecord {
  host: Host;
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


async function runConversation(plan: Plan, host: Host, project: Project, variant: Variant, extension: string, size: Size, repeat: number, api: MockApi): Promise<RunRecord> {
  const session = new Session(plan, host, variant, extension, api, size);
  const record: RunRecord = {
    host, project: project.id, variant: variant.id, size, repeat, ok: false, requests: [],
    processes: { sessions: 0, probes: 0, afterRestart: { sessions: 0, probes: 0 } }, otherRequests: 0, startupMs: [], starts: [],
  };
  session.answerWith((request) => replyFor(size, request));
  const [first, second, third] = prompts(size);
  let restartAt = Infinity;
  try {
    const pi1 = session.start();
    try {
      record.startupMs.push(await session.ready(pi1, 'first pi', now()));
      await session.ask(pi1, 'first', first);
      await session.ask(pi1, 'follow-up', second);
    } finally { await pi1.close(); }
    await sleep(500);
    restartAt = now();
    const pi2 = session.start(['--continue']);
    try {
      record.startupMs.push(await session.ready(pi2, 'restarted pi', restartAt));
      await session.ask(pi2, 'resumed', third);
    } finally { await pi2.close(); }
    await sleep(500);
    record.ok = true;
  } catch (error) {
    record.error = scrubPaths(String((error as Error).message ?? error)).slice(0, 400);
  }

  // A run counts as ok only when the scenario really happened: the conversation requests in order and a tool round.
  if (record.ok) {
    const problem = checkScenario(session.captured);
    if (problem) { record.ok = false; record.error = problem; }
  }

  // The requests, in arrival order, with what each repeats of the conversation request before it.
  let previous: any;
  let previousTurn = '';
  let previousReplyAt = 0;
  let previousCalled = false;
  for (const c of session.captured) {
    const conversation = isConversation(c.body);
    const afterToolCall = conversation && previousCalled && c.turn === previousTurn;
    const triggerAt = afterToolCall ? previousReplyAt : session.turnStarts.find((t) => t.name === c.turn)?.sentAt ?? c.at;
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
  const starts = session.claudeLog().starts;
  const split = (list: typeof starts) => countProcesses(list.map((s) => s.flags));
  record.processes = { ...split(starts), afterRestart: split(starts.filter((s) => s.at >= restartAt)) };
  record.starts = starts.map((s) => s.flags);
  record.otherRequests = api.others.length;
  await session.destroy();
  return record;
}

async function main(planFile: string): Promise<void> {
  const plan: Plan = JSON.parse(readFileSync(planFile, 'utf8'));
  sealNetwork();
  const api = await startMockApi();
  const output: Output = { runs: [], scenarios: [] };
  const save = () => writeFileSync(plan.out, JSON.stringify(output));
  const find = (cell: Plan['cells'][number]) => ({ project: PROJECTS.find((p) => p.id === cell.project)!, variant: PROJECTS.find((p) => p.id === cell.project)!.variants.find((v) => v.id === cell.variant)! });
  try {
    // One run per host that is not kept: the first start of a 300 MB binary, of pi and of Gentle Shell reads them from disk, which would land in whichever cell ran first.
    const first = plan.cells[0];
    if (first) {
      const { project, variant } = find(first);
      for (const host of plan.hosts) {
        const warm = await runConversation(plan, host, project, variant, first.extension, 'short', 0, api);
        process.stderr.write(`warm-up in ${host} (not kept): ${warm.ok ? 'ok' : `failed: ${warm.error}`}\n`);
      }
    }
    for (const scenario of plan.scenarios) {
      for (const size of scenario === 'conversation' ? plan.sizes : ['short' as Size]) {
        for (const host of plan.hosts) {
          for (const cell of plan.cells) {
            const { project, variant } = find(cell);
            for (let repeat = 1; repeat <= plan.repeats; repeat++) {
              let ok: boolean;
              let line: string;
              if (scenario === 'conversation') {
                const run = await runConversation(plan, host, project, variant, cell.extension, size, repeat, api);
                output.runs.push(run);
                ok = run.ok;
                line = run.ok ? `(${run.requests.filter((r) => r.kind === 'conversation').length} conversation requests, ${run.processes.sessions} claude)` : `: ${run.error}`;
              } else {
                const run = await runExtraScenario(plan, scenario, host, project, variant, cell.extension, repeat, api);
                output.scenarios.push(run);
                ok = run.ok;
                line = run.ok ? JSON.stringify(run.counts) : `: ${run.error}`;
              }
              save();
              process.stderr.write(`${ok ? 'ok  ' : 'FAIL'} ${host} ${project.id}/${variant.id} ${scenario}${scenario === 'conversation' ? ` ${size}` : ''} #${repeat} ${line}\n`);
              if (!ok && repeat === 1) break; // a cell that fails its first run is reported as not measured, not repeated
            }
          }
        }
      }
    }
  } finally {
    await api.close();
  }
}

if (process.argv[2]) await main(process.argv[2]);
