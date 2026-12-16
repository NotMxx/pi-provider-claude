// The results table, from the raw numbers: `node bench/report.ts bench/results/<date>.json` prints the Markdown that goes next to it.
import { readFileSync } from 'node:fs';
import { summarize, type Summary } from './metrics.ts';
import type { RequestRecord, RunRecord } from './measure.ts';
import type { Diagnosis } from './probe.ts';
import type { Project, Source, Variant } from './projects.ts';
import type { Size } from './scenario.ts';

/** What `run.ts` writes next to the report: every number the tables are made of. */
export interface Result {
  schema: 1;
  date: string;
  settings: { repeats: number; sizes: Size[]; sandbox: string };
  environment: Record<string, string | number | boolean>;
  projects: Array<Pick<Project, 'id' | 'name' | 'homepage' | 'notMeasured'> & {
    source: Source;
    installed?: Record<string, string | undefined>;
    variants: Array<Pick<Variant, 'id' | 'setting' | 'isDefault' | 'context'>>;
    diagnosis?: Diagnosis;
    skipped?: string;
  }>;
  runs: RunRecord[];
}

const TURNS = ['first', 'follow-up', 'resumed'] as const;
const conversation = (run: RunRecord): RequestRecord[] => run.requests.filter((r) => r.kind === 'conversation');

/** The numbers of one project variant at one size, over its successful runs. */
export interface Cell {
  project: string;
  variant: string;
  size: Size;
  runs: number;
  ok: number;
  error?: string;
  /** Conversation requests per run. */
  requests: Summary;
  /** The request at each position (1-based) of the conversation: bytes on the wire, and the cache-order share it repeats of the one before. */
  byPosition: Array<{ bytes: Summary; cacheBytes: Summary; tools: Summary; toolCount: Summary; system: Summary; messages: Summary; share: Summary; prefixBytes: Summary; extendsWhole: boolean | null; divergedAt: string | null }>;
  sessions: Summary;
  sessionsAfterRestart: Summary;
  probes: Summary;
  auxiliary: Summary;
  otherRequests: Summary;
  /** Milliseconds from the prompt to the first conversation request of each turn, and from a tool call's answer to the request that follows it. */
  latency: Record<(typeof TURNS)[number] | 'toolRound', Summary>;
  startupMs: Summary;
}

/** Aggregates the runs of one (project, variant, size). */
export function aggregate(project: string, variant: string, size: Size, all: RunRecord[]): Cell {
  const runs = all.filter((r) => r.project === project && r.variant === variant && r.size === size);
  const ok = runs.filter((r) => r.ok);
  const positions = Math.max(0, ...ok.map((r) => conversation(r).length));
  const byPosition = Array.from({ length: positions }, (_, i) => {
    const at = ok.map((r) => conversation(r)[i]).filter((x): x is RequestRecord => x !== undefined);
    const flags = at.map((x) => x.extendsWhole).filter((x): x is boolean => x !== null);
    return {
      bytes: summarize(at.map((x) => x.bytes)),
      cacheBytes: summarize(at.map((x) => x.cacheBytes)),
      tools: summarize(at.map((x) => x.parts.tools)), toolCount: summarize(at.map((x) => x.parts.toolCount)),
      system: summarize(at.map((x) => x.parts.system)), messages: summarize(at.map((x) => x.parts.messages)),
      share: summarize(at.map((x) => x.share).filter((x): x is number => x !== null)),
      prefixBytes: summarize(at.map((x) => x.prefixBytes).filter((x): x is number => x !== null)),
      extendsWhole: flags.length ? flags.every(Boolean) : null,
      divergedAt: at.find((x) => x.divergedAt)?.divergedAt ?? null,
    };
  });
  const firstOf = (turn: string) => ok.flatMap((r) => { const q = conversation(r).find((x) => x.turn === turn && !x.afterToolCall); return q ? [q.msSinceTrigger] : []; });
  return {
    project, variant, size, runs: runs.length, ok: ok.length, error: runs.find((r) => !r.ok)?.error,
    requests: summarize(ok.map((r) => conversation(r).length)),
    byPosition,
    sessions: summarize(ok.map((r) => r.processes.sessions)),
    sessionsAfterRestart: summarize(ok.map((r) => r.processes.afterRestart.sessions)),
    probes: summarize(ok.map((r) => r.processes.probes)),
    auxiliary: summarize(ok.map((r) => r.requests.filter((q) => q.kind === 'auxiliary').length)),
    otherRequests: summarize(ok.map((r) => r.otherRequests)),
    latency: {
      first: summarize(firstOf('first')), 'follow-up': summarize(firstOf('follow-up')), resumed: summarize(firstOf('resumed')),
      toolRound: summarize(ok.flatMap((r) => conversation(r).filter((q) => q.afterToolCall).map((q) => q.msSinceTrigger))),
    },
    startupMs: summarize(ok.flatMap((r) => r.startupMs.slice(0, 1))),
  };
}

const num = (n: number) => (Number.isFinite(n) ? n.toLocaleString('en-US') : 'n/a');
const pct = (share: number) => (Number.isFinite(share) ? `${(share * 100).toFixed(1)}%` : 'n/a');
/** `median` and, when the repeats differ, `[min–max]`. */
const spread = (s: Summary, f: (n: number) => string = (n) => num(Math.round(n))) => (s.n === 0 ? 'n/a' : s.min === s.max ? f(s.median) : `${f(s.median)} [${f(s.min)}–${f(s.max)}]`);

const row = (cells: string[]) => `| ${cells.join(' | ')} |`;
const table = (head: string[], rows: string[][]) => [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');

/** The report: the tables for each size, the projects not measured, and what the numbers do not say. */
export function render(result: Result): string {
  const out: string[] = [];
  const label = (p: Result['projects'][number], v: { setting: string }) => `${p.name} ${p.installed?.version ?? ''}`.trim() + ` — ${v.setting}`;
  const measured = result.projects.filter((p) => p.variants.length > 0 && !p.skipped);
  out.push(`# Benchmark results, ${result.date}`, '');
  out.push(`Offline: every request goes to a scripted API on 127.0.0.1, in a real pi (${result.environment.pi}) and the same Claude Code binary (${result.environment.claudeCode}) for every project.`);
  out.push(`Each cell ran ${result.settings.repeats} times (after one warm-up run that is not kept). Timings are the median with [min–max]; sizes are the median too, and are the same in every repeat unless a range is shown. Sandbox: ${result.settings.sandbox}.`, '');
  out.push('A stable prefix between consecutive requests is necessary for a prompt-cache read but not sufficient: this benchmark measures request bytes and prefixes only. It reports no dollars, no real cache hit rates and none of the usage numbers the scripted API makes up.', '');

  out.push('## Environment', '');
  out.push(table(['', 'value'], Object.entries(result.environment).map(([k, v]) => [k, String(v)])), '');
  out.push('## Projects', '');
  out.push(table(['Project', 'Version', 'Source', 'Agent SDK'], result.projects.map((p) => [
    `[${p.name}](${p.homepage})`, p.installed?.version ?? 'n/a',
    p.source.kind === 'npm' ? `npm ${p.source.name}@${p.source.version}${p.installed?.gitHead ? ` (git ${p.installed.gitHead.slice(0, 12)})` : ''}` : p.source.kind === 'git' ? `git ${p.source.commit.slice(0, 12)}` : 'this checkout',
    p.installed?.agentSdk ?? 'none / n/a',
  ])), '');

  for (const size of result.settings.sizes) {
    const cells = measured.flatMap((p) => p.variants.map((v) => ({ p, v, c: aggregate(p.id, v.id, size, result.runs) })));
    const bytes = (c: Cell, i: number) => (c.byPosition[i] ? spread(c.byPosition[i]!.bytes) : '—');
    out.push(`## ${size === 'short' ? 'Short' : 'Long'} conversation`, '');
    out.push('### Request size and repeated prefix', '');
    out.push('Requests are the conversation\'s own, in order: 1 first prompt, 2 after the two parallel tool calls, 3 follow-up, 4 after the restart. "Repeats" is the share of the request (in cache order, without `cache_control`) that is a byte-for-byte repeat of the request before it, from the start.', '');
    out.push(table(['Project — setting', 'Requests', 'Bytes 1 / 2 / 3 / 4', 'Common prefix, bytes 2 / 3 / 4', 'Repeats 2 / 3 / 4', 'Extends the one before whole? 2 / 3 / 4'],
      cells.map(({ p, v, c }) => c.ok === 0 ? [label(p, v), 'not measured', '', '', '', c.error ?? ''] : [
        label(p, v), spread(c.requests),
        [0, 1, 2, 3].map((i) => bytes(c, i)).join(' / '),
        [1, 2, 3].map((i) => (c.byPosition[i] ? spread(c.byPosition[i]!.prefixBytes) : '—')).join(' / '),
        [1, 2, 3].map((i) => (c.byPosition[i] ? pct(c.byPosition[i]!.share.median) : '—')).join(' / '),
        [1, 2, 3].map((i) => { const b = c.byPosition[i]; return !b ? '—' : b.extendsWhole ? 'yes' : `no (${b.divergedAt ?? '?'})`; }).join(' / '),
      ])), '');
    out.push('### Where the first request\'s bytes go', '');
    out.push('Request 1 in cache order, in bytes: the tools the model is offered (their number in brackets), the system prompt, and the messages (the prompt and what Claude Code adds to it).', '');
    out.push(table(['Project — setting', 'Tools', 'System prompt', 'Messages'],
      cells.map(({ p, v, c }) => c.ok === 0 || !c.byPosition[0] ? [label(p, v), 'not measured', '', ''] : [
        label(p, v), `${spread(c.byPosition[0].tools)} (${spread(c.byPosition[0].toolCount)})`, spread(c.byPosition[0].system), spread(c.byPosition[0].messages),
      ])), '');
    out.push('### `claude` processes and other requests', '');
    out.push('Processes that run a conversation ("sessions") are counted apart from the ones that only ask something (`--version`, sign-in checks: "probes"). Auxiliary requests (titles, quota checks: no tools, or a few tokens) are not part of the conversation columns above.', '');
    out.push(table(['Project — setting', '`claude` sessions (all / after restart)', 'Probes', 'Auxiliary requests', 'Other API requests'],
      cells.map(({ p, v, c }) => c.ok === 0 ? [label(p, v), 'not measured', '', '', ''] : [
        label(p, v), `${spread(c.sessions)} / ${spread(c.sessionsAfterRestart)}`, spread(c.probes), spread(c.auxiliary), spread(c.otherRequests),
      ])), '');
    out.push('### Time from the prompt to the request reaching the API (ms)', '');
    out.push('Prompt sent to pi → first conversation request arrives. "After tool call" is the time from the scripted API\'s answer with the two tool calls to the request that carries the results (pi runs the tools in between). "pi ready" is pi\'s start until it answers its first command.', '');
    out.push(table(['Project — setting', '1 First prompt', '2 After tool call', '3 Follow-up', '4 After restart', 'pi ready'],
      cells.map(({ p, v, c }) => c.ok === 0 ? [label(p, v), 'not measured', '', '', '', ''] : [
        label(p, v), spread(c.latency.first), spread(c.latency.toolRound), spread(c.latency['follow-up']), spread(c.latency.resumed), spread(c.startupMs),
      ])), '');
  }

  const failed = result.projects.filter((p) => p.notMeasured || p.skipped);
  out.push('## Not measured', '');
  if (failed.length === 0) out.push('Every project ran.', '');
  for (const p of failed) {
    out.push(`- **${p.name}**: ${p.skipped ?? p.notMeasured}`);
    if (p.diagnosis) out.push(`  - Diagnosis, run once with its documented setup and a \`claude\` that redirects nothing: pi exited ${p.diagnosis.exit}, ${p.diagnosis.requestsAtApi} request(s) reached the scripted API; pi said: ${p.diagnosis.said || '(nothing)'}`);
  }
  const brokenCells: string[] = [];
  for (const p of result.projects) {
    for (const v of p.variants) {
      for (const size of result.settings.sizes) {
        const c = aggregate(p.id, v.id, size, result.runs);
        if (c.ok < c.runs) brokenCells.push(`${p.name} — ${v.setting}, ${size}: ${c.runs - c.ok} of ${c.runs} runs failed${c.error ? ` (${c.error})` : ''}`);
      }
    }
  }
  if (brokenCells.length) out.push('', '### Failed runs', '', ...brokenCells.map((b) => `- ${b}`));
  out.push('');
  return out.join('\n');
}

if (process.argv[2]) process.stdout.write(render(JSON.parse(readFileSync(process.argv[2], 'utf8'))));
