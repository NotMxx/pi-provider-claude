// The results table, from the raw numbers: `node bench/report.ts bench/results/<date>.json` prints the Markdown that goes next to it.
import { readFileSync } from 'node:fs';
import { EMAIL } from '../test/conformance/claude.ts';
import { summarize, type Summary } from './metrics.ts';
import type { RequestRecord, RunRecord } from './measure.ts';
import type { Diagnosis } from './probe.ts';
import type { Host } from './hosts.ts';
import type { Project, Source, Variant } from './projects.ts';
import type { Size } from './scenario.ts';
import { ROUNDS, type ExtraScenario, type ScenarioId, type ScenarioRecord } from './scenarios.ts';

/** What `run.ts` writes next to the report: every number the tables are made of. */
export interface Result {
  schema: 2;
  date: string;
  settings: { repeats: number; sizes: Size[]; hosts: Host[]; scenarios: ScenarioId[]; sandbox: string };
  environment: Record<string, string | number | boolean>;
  /** The hosts every cell ran in, and how each was started. A host that could not be set up has `skipped` and no runs. */
  hosts: Array<{ id: Host; name: string; version?: string; how: string; skipped?: string }>;
  projects: Array<Pick<Project, 'id' | 'name' | 'homepage' | 'notMeasured'> & {
    source: Source;
    installed?: Record<string, string | undefined>;
    variants: Array<Pick<Variant, 'id' | 'setting' | 'isDefault' | 'context'>>;
    diagnosis?: Diagnosis;
    skipped?: string;
  }>;
  /** The conversation scenario's runs. */
  runs: RunRecord[];
  /** The runs of every other scenario. */
  scenarios: ScenarioRecord[];
}

const TURNS = ['first', 'follow-up', 'resumed'] as const;
const conversation = (run: RunRecord): RequestRecord[] => run.requests.filter((r) => r.kind === 'conversation');

/** The numbers of one project variant in one host at one size, over its successful runs. */
export interface Cell {
  host: Host;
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

/** Aggregates the runs of one (host, project, variant, size). */
export function aggregate(host: Host, project: string, variant: string, size: Size, all: RunRecord[]): Cell {
  const runs = all.filter((r) => r.host === host && r.project === project && r.variant === variant && r.size === size);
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
    host, project, variant, size, runs: runs.length, ok: ok.length, error: runs.find((r) => !r.ok)?.error,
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
/** A count over the repeats: the median can be a half, so it is not rounded. */
const count = (s: Summary) => spread(s, (n) => String(Number(n.toFixed(1))));

const row = (cells: string[]) => `| ${cells.join(' | ')} |`;
const table = (head: string[], rows: string[][]) => [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');

/** What the successful runs of one scenario cell (host, project, variant) counted: each number over the repeats, each yes/no, each word. */
export interface ScenarioCell {
  host: Host;
  project: string;
  variant: string;
  scenario: ExtraScenario;
  runs: number;
  ok: number;
  error?: string;
  numbers: Record<string, Summary>;
  flags: Record<string, { yes: number; n: number }>;
  words: Record<string, Record<string, number>>;
}

/** Aggregates the records of one (host, project, variant, scenario): every raw count of the successful ones, by its kind. */
export function aggregateScenario(host: Host, project: string, variant: string, scenario: ExtraScenario, all: ScenarioRecord[]): ScenarioCell {
  const runs = all.filter((r) => r.host === host && r.project === project && r.variant === variant && r.scenario === scenario);
  const ok = runs.filter((r) => r.ok);
  const cell: ScenarioCell = { host, project, variant, scenario, runs: runs.length, ok: ok.length, error: runs.find((r) => !r.ok)?.error, numbers: {}, flags: {}, words: {} };
  const keys = new Set(ok.flatMap((r) => Object.keys(r.counts)));
  for (const key of keys) {
    const values = ok.map((r) => (r.counts as Record<string, unknown>)[key]);
    const numbers = values.filter((v): v is number => typeof v === 'number');
    const flags = values.filter((v): v is boolean => typeof v === 'boolean');
    const words = values.filter((v): v is string => typeof v === 'string');
    if (numbers.length) cell.numbers[key] = summarize(numbers);
    if (flags.length) cell.flags[key] = { yes: flags.filter(Boolean).length, n: flags.length };
    if (words.length) cell.words[key] = words.reduce<Record<string, number>>((seen, w) => ({ ...seen, [w]: (seen[w] ?? 0) + 1 }), {});
  }
  return cell;
}

const yesOf = (c: ScenarioCell, key: string) => (c.flags[key] ? `${c.flags[key]!.yes} of ${c.flags[key]!.n}` : 'n/a');
const wordsOf = (c: ScenarioCell, key: string) => Object.entries(c.words[key] ?? {}).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([w, n]) => (Object.keys(c.words[key]!).length > 1 ? `${w} (${n})` : w)).join(', ') || 'n/a';
const numOf = (c: ScenarioCell, key: string) => (c.numbers[key] ? count(c.numbers[key]!) : 'n/a');

/** How each scenario beyond the conversation is shown: its heading, what it measures, its columns, and a cell's row. */
const SCENARIO_TABLES: Record<ExtraScenario, { title: string; short: string; intro: string; head: string[]; row(c: ScenarioCell): string[] }> = {
  email: {
    title: 'Account email in the request bodies', short: 'account email',
    intro: `The first two prompts of the conversation. The sign-in's account email is made up (\`${EMAIL}\`); "Bodies with the email" is how many of the Messages requests the API captured contain it, anywhere in the body.`,
    head: ['Project — setting', 'Requests captured', 'Bodies with the email', 'Runs ok'],
    row: (c) => [numOf(c, 'requests'), numOf(c, 'withEmail'), `${c.ok} of ${c.runs}`],
  },
  quit: {
    title: '`claude` processes still running after pi exits', short: 'processes after pi exits',
    intro: 'The first two prompts of the conversation, then pi is closed (its stdin ends, as pi\'s RPC documentation asks) and the `claude` processes the wrapper logged are looked up in `/proc`: how many were still running when pi had exited, and 5 s later. "Exits logged" is how many of the processes started wrote an exit line.',
    head: ['Project — setting', '`claude` started', 'Exits logged', 'Running when pi exited', 'Running 5 s later', 'Runs ok'],
    row: (c) => [numOf(c, 'started'), numOf(c, 'exitsLogged'), numOf(c, 'runningAtExit'), numOf(c, 'runningAfter5s'), `${c.ok} of ${c.runs}`],
  },
  abort: {
    title: 'Abort in the middle of an answer, then another prompt', short: 'abort',
    intro: 'The scripted API streams the first words of an answer and holds it open, so the turn is in the middle of its answer; after 2 s (or when pi has shown some text) pi is sent an RPC `abort`, then another prompt. "Text shown before the abort" is whether pi had received any of the answer by then (Claude Code may hand pi nothing until an answer is whole). "Next prompt completed" is the answer to that prompt ending normally with the scripted text. The counts are `claude` processes still running 1 s after the abort settled, when the next prompt had completed, and 5 s after pi exited.',
    head: ['Project — setting', 'Text shown before the abort', 'Abort settled', 'Next prompt completed', 'How it ended', 'Conversation processes started', 'Running after the abort', 'Running after the next prompt', 'Running 5 s after pi exits', 'Runs ok'],
    row: (c) => [yesOf(c, 'textShown'), yesOf(c, 'abortSettled'), yesOf(c, 'nextCompleted'), wordsOf(c, 'nextStopReason'), numOf(c, 'sessionsStarted'), numOf(c, 'runningAfterAbort'), numOf(c, 'runningAfterNext'), numOf(c, 'runningAfterExit5s'), `${c.ok} of ${c.runs}`],
  },
  rounds: {
    title: 'Many tool rounds in one turn', short: 'many tool rounds',
    intro: `One prompt whose answer asks for ${ROUNDS} tool calls, one per answer, before it answers in text. "Rounds" is the tool results that reached the API; "Offered the tools" is whether every request of the turn still carried the \`read\` tool, and "Fewest tools" the smallest number of tools any of them carried; "Sessions" and "Probes" are the \`claude\` processes started from the prompt to the end of the turn.`,
    head: ['Project — setting', 'Rounds', 'Requests', 'Offered the tools', 'Fewest tools', 'Final answer', 'How the turn ended', 'Sessions', 'Probes', 'Runs ok'],
    row: (c) => [numOf(c, 'rounds'), numOf(c, 'requests'), yesOf(c, 'offeredEvery'), numOf(c, 'minTools'), yesOf(c, 'answered'), wordsOf(c, 'ended'), numOf(c, 'sessionsDuringTurn'), numOf(c, 'probesDuringTurn'), `${c.ok} of ${c.runs}`],
  },
};

/** A result written before the second host existed (schema 1) held pi alone and the conversation only. */
function upgrade(result: Result): Result {
  if ((result.schema as number) !== 1) return result;
  const old = result as unknown as Omit<Result, 'hosts' | 'scenarios'>;
  return {
    ...old, schema: 2,
    settings: { ...old.settings, hosts: ['pi'], scenarios: ['conversation'] },
    hosts: [{ id: 'pi', name: 'pi', version: String(old.environment.pi), how: '`pi --mode rpc`' }],
    runs: old.runs.map((r) => ({ ...r, host: 'pi' as const })),
    scenarios: [],
  };
}

/** The report: for each host the tables of every scenario, the projects not measured, and what the numbers do not say. */
export function render(input: Result): string {
  const result = upgrade(input);
  const out: string[] = [];
  const label = (p: Result['projects'][number], v: { setting: string }) => `${p.name} ${p.installed?.version ?? ''}`.trim() + ` — ${v.setting}`;
  const measured = result.projects.filter((p) => p.variants.length > 0 && !p.skipped);
  const hosts = result.settings.hosts.map((id) => result.hosts.find((h) => h.id === id) ?? { id, name: id, how: '' });
  const extra = result.settings.scenarios.filter((s): s is ExtraScenario => s !== 'conversation');
  const withConversation = result.settings.scenarios.includes('conversation');
  out.push(`# Benchmark results, ${result.date}`, '');
  out.push(`Offline: every request goes to a scripted API on 127.0.0.1, in a real pi (${result.environment.pi}) and the same Claude Code binary (${result.environment.claudeCode}) for every project.`);
  out.push(`Every cell ran in each host listed below: ${hosts.map((h) => h.name).join(', ')}.`);
  out.push(`Each cell ran ${result.settings.repeats} ${result.settings.repeats === 1 ? 'time' : 'times'} (after one warm-up run per host that is not kept). Timings are the median with [min–max]; sizes and counts are the median too, and are the same in every repeat unless a range is shown. Sandbox: ${result.settings.sandbox}.`, '');
  out.push('A stable prefix between consecutive requests is necessary for a prompt-cache read but not sufficient: this benchmark measures request bytes and prefixes only. It reports no dollars, no real cache hit rates and none of the usage numbers the scripted API makes up.', '');

  out.push('## Environment', '');
  out.push(table(['', 'value'], Object.entries(result.environment).map(([k, v]) => [k, String(v)])), '');
  out.push('## Hosts', '');
  out.push(table(['Host', 'Version', 'How pi is started'], hosts.map((h) => [h.name, h.version ?? 'n/a', h.how || 'n/a'])), '');
  out.push('## Projects', '');
  out.push(table(['Project', 'Version', 'Source', 'Agent SDK'], result.projects.map((p) => [
    `[${p.name}](${p.homepage})`, p.installed?.version ?? 'n/a',
    p.source.kind === 'npm' ? `npm ${p.source.name}@${p.source.version}${p.installed?.gitHead ? ` (git ${p.installed.gitHead.slice(0, 12)})` : ''}` : p.source.kind === 'git' ? `git ${p.source.commit.slice(0, 12)}` : 'this checkout',
    p.installed?.agentSdk ?? 'none / n/a',
  ])), '');

  for (const host of hosts) {
    out.push(`## Host: ${host.name}`, '');
    if ('skipped' in host && host.skipped) { out.push(`Not measured: ${host.skipped}`, ''); continue; }
    if (withConversation) for (const size of result.settings.sizes) {
      const cells = measured.flatMap((p) => p.variants.map((v) => ({ p, v, c: aggregate(host.id, p.id, v.id, size, result.runs) })));
      const bytes = (c: Cell, i: number) => (c.byPosition[i] ? spread(c.byPosition[i]!.bytes) : '—');
      out.push(`### ${size === 'short' ? 'Short' : 'Long'} conversation`, '');
      out.push('#### Request size and repeated prefix', '');
      out.push('Requests are the conversation\'s own, in order: 1 first prompt, 2 after the two parallel tool calls, 3 follow-up, 4 after the restart. "Repeats" is the share of the request (in cache order, without `cache_control`) that is a byte-for-byte repeat of the request before it, from the start.', '');
      out.push(table(['Project — setting', 'Requests', 'Bytes 1 / 2 / 3 / 4', 'Common prefix, bytes 2 / 3 / 4', 'Repeats 2 / 3 / 4', 'Extends the one before whole? 2 / 3 / 4'],
        cells.map(({ p, v, c }) => c.ok === 0 ? [label(p, v), 'not measured', '', '', '', c.error ?? 'no run recorded'] : [
          label(p, v), spread(c.requests),
          [0, 1, 2, 3].map((i) => bytes(c, i)).join(' / '),
          [1, 2, 3].map((i) => (c.byPosition[i] ? spread(c.byPosition[i]!.prefixBytes) : '—')).join(' / '),
          [1, 2, 3].map((i) => (c.byPosition[i] ? pct(c.byPosition[i]!.share.median) : '—')).join(' / '),
          [1, 2, 3].map((i) => { const b = c.byPosition[i]; return !b ? '—' : b.extendsWhole ? 'yes' : `no (${b.divergedAt ?? '?'})`; }).join(' / '),
        ])), '');
      out.push('#### Where the first request\'s bytes go', '');
      out.push('Request 1 in cache order, in bytes: the tools the model is offered (their number in brackets), the system prompt, and the messages (the prompt and what Claude Code adds to it).', '');
      out.push(table(['Project — setting', 'Tools', 'System prompt', 'Messages'],
        cells.map(({ p, v, c }) => c.ok === 0 || !c.byPosition[0] ? [label(p, v), 'not measured', '', c.error ?? 'no run recorded'] : [
          label(p, v), `${spread(c.byPosition[0].tools)} (${spread(c.byPosition[0].toolCount)})`, spread(c.byPosition[0].system), spread(c.byPosition[0].messages),
        ])), '');
      out.push('#### `claude` processes and other requests', '');
      out.push('Processes that run a conversation ("sessions") are counted apart from the ones that only ask something (`--version`, sign-in checks: "probes"). Auxiliary requests (titles, quota checks: no tools, or a few tokens) are not part of the conversation columns above.', '');
      out.push(table(['Project — setting', '`claude` sessions (all / after restart)', 'Probes', 'Auxiliary requests', 'Other API requests'],
        cells.map(({ p, v, c }) => c.ok === 0 ? [label(p, v), 'not measured', '', '', c.error ?? 'no run recorded'] : [
          label(p, v), `${spread(c.sessions)} / ${spread(c.sessionsAfterRestart)}`, spread(c.probes), spread(c.auxiliary), spread(c.otherRequests),
        ])), '');
      out.push('#### Time from the prompt to the request reaching the API (ms)', '');
      out.push('Prompt sent to pi → first conversation request arrives. "After tool call" is the time from the scripted API\'s answer with the two tool calls to the request that carries the results (pi runs the tools in between). "pi ready" is pi\'s start until it answers its first command.', '');
      out.push(table(['Project — setting', '1 First prompt', '2 After tool call', '3 Follow-up', '4 After restart', 'pi ready'],
        cells.map(({ p, v, c }) => c.ok === 0 ? [label(p, v), 'not measured', '', '', '', c.error ?? 'no run recorded'] : [
          label(p, v), spread(c.latency.first), spread(c.latency.toolRound), spread(c.latency['follow-up']), spread(c.latency.resumed), spread(c.startupMs),
        ])), '');
    }
    for (const scenario of extra) {
      const shape = SCENARIO_TABLES[scenario];
      out.push(`### ${shape.title}`, '', shape.intro, '');
      const rows = measured.flatMap((p) => p.variants.map((v) => {
        const c = aggregateScenario(host.id, p.id, v.id, scenario, result.scenarios);
        const cells = shape.row(c);
        return c.ok === 0 ? [label(p, v), 'not measured', ...cells.slice(2).map(() => ''), c.error ?? 'no run recorded'] : [label(p, v), ...cells];
      }));
      out.push(table(shape.head, rows), '');
    }
  }

  const failed = result.projects.filter((p) => p.notMeasured || p.skipped);
  out.push('## Not measured', '');
  if (failed.length === 0) out.push('Every project ran.', '');
  for (const p of failed) {
    out.push(`- **${p.name}**: ${p.skipped ?? p.notMeasured}`);
    if (p.diagnosis) out.push(`  - Diagnosis, run once with its documented setup and a \`claude\` that redirects nothing: pi exited ${p.diagnosis.exit}, ${p.diagnosis.requestsAtApi} request(s) reached the scripted API; pi said: ${p.diagnosis.said || '(nothing)'}`);
  }
  const brokenCells: string[] = [];
  for (const host of hosts) {
    for (const p of result.projects) {
      for (const v of p.variants) {
        const name = `${host.id}, ${p.name} — ${v.setting}`;
        if (withConversation) {
          for (const size of result.settings.sizes) {
            const c = aggregate(host.id, p.id, v.id, size, result.runs);
            if (c.ok < c.runs) brokenCells.push(`${name}, ${size}: ${c.runs - c.ok} of ${c.runs} runs failed${c.error ? ` (${c.error})` : ''}`);
          }
        }
        for (const scenario of extra) {
          const c = aggregateScenario(host.id, p.id, v.id, scenario, result.scenarios);
          if (c.ok < c.runs) brokenCells.push(`${name}, ${SCENARIO_TABLES[scenario].short}: ${c.runs - c.ok} of ${c.runs} runs failed${c.error ? ` (${c.error})` : ''}`);
        }
      }
    }
  }
  if (brokenCells.length) out.push('', '### Failed runs', '', ...brokenCells.map((b) => `- ${b}`));
  out.push('');
  return out.join('\n');
}

if (process.argv[2]) process.stdout.write(render(JSON.parse(readFileSync(process.argv[2], 'utf8'))));
