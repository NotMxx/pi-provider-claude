// The report (bench/report.ts), from made-up runs: what a cell counts over its successful runs, what a failed run or a missing
// position does to it, and what the Markdown says.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RequestRecord, RunRecord } from '../../bench/measure.ts';
import type { ScenarioRecord } from '../../bench/scenarios.ts';
import { aggregate, aggregateScenario, render, type Result } from '../../bench/report.ts';

const request = (n: number, extra: Partial<RequestRecord> = {}): RequestRecord => ({
  turn: ['first', 'first', 'follow-up', 'resumed'][n - 1]!, kind: 'conversation', model: 'm', maxTokens: 4096, tools: 4,
  bytes: 1000 * n, cacheBytes: 900 * n, parts: { tools: 100, toolCount: 4, system: 200, messages: 300 * n },
  prefixBytes: n === 1 ? null : 500 * n, share: n === 1 ? null : 0.5, extendsWhole: n === 1 ? null : n !== 2, divergedAt: n === 2 ? 'message 3' : null,
  msSinceTrigger: 10 * n, afterToolCall: n === 2, ...extra,
});
const run = (repeat: number, extra: Partial<RunRecord> = {}, count = 4, scale = 1): RunRecord => ({
  host: 'pi', project: 'ours', variant: 'default', size: 'short', repeat, ok: true,
  requests: [...Array.from({ length: count }, (_, i) => request(i + 1, { bytes: 1000 * (i + 1) * scale })), { ...request(1), kind: 'auxiliary' }],
  processes: { sessions: 2, probes: 6, afterRestart: { sessions: 1, probes: 3 } }, starts: [], otherRequests: 1, startupMs: [1900, 1700], ...extra,
});

test('a cell sums up its successful runs: medians and spreads per position, the processes and the latencies', () => {
  const cell = aggregate('pi', 'ours', 'default', 'short', [run(1), run(2, {}, 4, 2), run(3)]);
  assert.equal(cell.runs, 3);
  assert.equal(cell.ok, 3);
  assert.equal(cell.error, undefined);
  assert.deepEqual(cell.requests, { n: 3, median: 4, min: 4, max: 4 });
  assert.equal(cell.byPosition.length, 4);
  assert.deepEqual(cell.byPosition[0]!.bytes, { n: 3, median: 1000, min: 1000, max: 2000 }, 'range over the repeats');
  assert.deepEqual(cell.byPosition[0]!.share, { n: 0, median: NaN, min: NaN, max: NaN }, 'the first request has no share');
  assert.equal(cell.byPosition[1]!.share.median, 0.5);
  assert.equal(cell.byPosition[1]!.extendsWhole, false);
  assert.equal(cell.byPosition[1]!.divergedAt, 'message 3');
  assert.equal(cell.byPosition[2]!.extendsWhole, true);
  assert.equal(cell.byPosition[0]!.extendsWhole, null);
  assert.equal(cell.sessions.median, 2);
  assert.equal(cell.sessionsAfterRestart.median, 1);
  assert.equal(cell.probes.median, 6);
  assert.equal(cell.auxiliary.median, 1, 'auxiliary requests are counted apart');
  assert.equal(cell.otherRequests.median, 1);
  assert.equal(cell.latency.first.median, 10);
  assert.equal(cell.latency.toolRound.median, 20, 'the request after a tool call is the tool round, not the first prompt');
  assert.equal(cell.latency['follow-up'].median, 30);
  assert.equal(cell.latency.resumed.median, 40);
  assert.equal(cell.startupMs.median, 1900, 'the first pi start of each run');
});

test('other cells\' runs are not counted: host, project, variant and size must all match', () => {
  const other = [run(1, { project: 'bridge' }), run(1, { variant: 'plain' }), run(1, { size: 'long' }), run(1, { host: 'gentle-shell' })];
  const cell = aggregate('pi', 'ours', 'default', 'short', [...other, run(1)]);
  assert.equal(cell.runs, 1);
});

test('a failed run is counted in runs, keeps its reason, and adds nothing to the numbers', () => {
  const failed = run(2, { ok: false, error: 'pi exited while waiting for the end of first: boom', requests: [request(1, { bytes: 99_999 })] });
  const cell = aggregate('pi', 'ours', 'default', 'short', [run(1), failed, run(3)]);
  assert.equal(cell.runs, 3);
  assert.equal(cell.ok, 2);
  assert.equal(cell.error, 'pi exited while waiting for the end of first: boom');
  assert.deepEqual(cell.requests, { n: 2, median: 4, min: 4, max: 4 });
  assert.deepEqual(cell.byPosition[0]!.bytes, { n: 2, median: 1000, min: 1000, max: 1000 });
  assert.equal(cell.sessions.n, 2);
});

test('a cell whose runs all failed has no positions and empty summaries', () => {
  const cell = aggregate('pi', 'ours', 'default', 'short', [run(1, { ok: false, error: 'no model' }, 0)]);
  assert.equal(cell.runs, 1);
  assert.equal(cell.ok, 0);
  assert.equal(cell.error, 'no model');
  assert.deepEqual(cell.byPosition, []);
  assert.equal(cell.requests.n, 0);
  assert.deepEqual(aggregate('pi', 'none', 'x', 'short', []).byPosition, []);
});

test('a successful run with a missing position leaves that position to the runs that have it', () => {
  const cell = aggregate('pi', 'ours', 'default', 'short', [run(1), run(2, {}, 3)]);
  assert.equal(cell.byPosition.length, 4);
  assert.equal(cell.byPosition[2]!.bytes.n, 2);
  assert.equal(cell.byPosition[3]!.bytes.n, 1, 'only the run that sent a fourth request');
  assert.deepEqual(cell.requests, { n: 2, median: 3.5, min: 3, max: 4 });
  const only3 = aggregate('pi', 'ours', 'default', 'short', [run(1, {}, 3)]);
  assert.equal(only3.byPosition.length, 3);
});

const result = (runs: RunRecord[], extra: Partial<Result> = {}): Result => ({
  schema: 2, date: '2026-01-02', settings: { repeats: 3, sizes: ['short'], hosts: ['pi'], scenarios: ['conversation'], sandbox: 'bubblewrap: no network but loopback, no real home' },
  environment: { os: 'linux 6 x64', pi: '1.10.0', claudeCode: '2.1.348' },
  hosts: [{ id: 'pi', name: 'pi', version: '1.10.0', how: '`pi --mode rpc`' }],
  projects: [
    { id: 'ours', name: 'pi-provider-claude', homepage: 'https://example.test/ours', source: { kind: 'local' }, installed: { version: '1.0.0' }, variants: [{ id: 'default', setting: 'context off', isDefault: true, context: 'off' }] },
    { id: 'other', name: 'Other', homepage: 'https://example.test/other', source: { kind: 'npm', name: 'other', version: '0.1.0' }, installed: { version: '0.1.0', gitHead: 'abcdef0123456789' }, variants: [{ id: 'default', setting: 'default', isDefault: true, context: 'on' }] },
    { id: 'relay', name: 'Relay', homepage: 'https://example.test/relay', source: { kind: 'git', repo: 'https://example.test/r.git', commit: '0123456789abcdef' }, notMeasured: 'it talks to api.anthropic.com only', variants: [], diagnosis: { project: 'relay', exit: 1, requestsAtApi: 0, said: 'EAI_AGAIN' } as any },
    { id: 'skipped', name: 'Skipped', homepage: 'https://example.test/s', source: { kind: 'npm', name: 's', version: '1.0.0' }, skipped: 'no sandbox on this machine', variants: [{ id: 'default', setting: 'default', isDefault: true, context: 'off' }] },
  ],
  runs, scenarios: [], ...extra,
});

test('render writes the tables for each size, in the numbers of the successful runs', () => {
  const text = render(result([run(1), run(2), run(3)]));
  assert.match(text, /^# Benchmark results, 2026-01-02\n/);
  assert.match(text, /real pi \(1\.10\.0\) and the same Claude Code binary \(2\.1\.348\)/);
  assert.match(text, /Each cell ran 3 times/);
  assert.match(text, /## Host: pi\n/);
  assert.match(text, /### Short conversation/);
  assert.doesNotMatch(text, /### Long conversation/);
  assert.match(text, /\| pi-provider-claude 1\.0\.0 — context off \| 4 \| 1,000 \/ 2,000 \/ 3,000 \/ 4,000 \| 1,000 \/ 1,500 \/ 2,000 \| 50\.0% \/ 50\.0% \/ 50\.0% \| no \(message 3\) \/ yes \/ yes \|/);
  assert.match(text, /\| 2 \/ 1 \| 6 \| 1 \| 1 \|/);
  assert.match(text, /\| 10 \| 20 \| 30 \| 40 \| 1,900 \|/);
  assert.match(text, /\[Other\]\(https:\/\/example\.test\/other\) \| 0\.1\.0 \| npm other@0\.1\.0 \(git abcdef012345\)/);
  assert.match(text, /\| \[Relay\]\(https:\/\/example\.test\/relay\) \| n\/a \| git 0123456789ab \|/);
  assert.doesNotMatch(text, /### Failed runs/);
});

test('render lists what was not measured, with the diagnosis, and a cell without a successful run as not measured', () => {
  const text = render(result([run(1, { project: 'other', ok: false, error: 'no model' }, 0)]));
  assert.match(text, /## Not measured\n\n- \*\*Relay\*\*: it talks to api\.anthropic\.com only\n  - Diagnosis, .*pi exited 1, 0 request\(s\) reached the scripted API; pi said: EAI_AGAIN/);
  assert.match(text, /- \*\*Skipped\*\*: no sandbox on this machine/);
  assert.match(text, /\| Other 0\.1\.0 — default \| not measured \| {2}\| {2}\| {2}\| no model \|/);
  assert.doesNotMatch(text, /Skipped.*— default/, 'a skipped project has no rows');
});

test('render lists failed runs with their count and reason, also when other runs of the cell succeeded', () => {
  const text = render(result([run(1), run(2, { ok: false, error: 'expected 4 conversation requests, saw 3' }, 3), run(3)]));
  assert.match(text, /### Failed runs\n\n- pi, pi-provider-claude — context off, short: 1 of 3 runs failed \(expected 4 conversation requests, saw 3\)/);
  assert.match(text, /\| pi-provider-claude 1\.0\.0 — context off \| 4 \|/, 'the numbers are the successful runs\'');
});

test('render shows a dash for a position no run reached, and every project as run when nothing is missing', () => {
  const three = render(result([run(1, {}, 3), run(2, {}, 3)]));
  assert.match(three, /\| 3 \| 1,000 \/ 2,000 \/ 3,000 \/ — \| 1,000 \/ 1,500 \/ — \| 50\.0% \/ 50\.0% \/ — \| no \(message 3\) \/ yes \/ — \|/);
  const clean = render(result([run(1)], { projects: result([]).projects.filter((p) => p.id === 'ours') }));
  assert.match(clean, /## Not measured\n\nEvery project ran\./);
});

test('render shows a range when the repeats differ, and writes both sizes in the order of the settings', () => {
  const long = (n: number, scale: number) => run(n, { size: 'long' }, 4, scale);
  const text = render(result([run(1), run(2), long(1, 1), long(2, 3)], { settings: { repeats: 2, sizes: ['long', 'short'], hosts: ['pi'], scenarios: ['conversation'], sandbox: 'none' } }));
  assert.ok(text.indexOf('### Long conversation') < text.indexOf('### Short conversation'));
  assert.match(text, /2,000 \[1,000–3,000\] \/ 4,000 \[2,000–6,000\]/);
});

const hostsBoth: Result['hosts'] = [
  { id: 'pi', name: 'pi', version: '1.10.0', how: '`pi --mode rpc`' },
  { id: 'gentle-shell', name: 'Gentle Shell', version: 'gentle-pi 5.3.0', how: '`gentle-shell -- --mode rpc`' },
];
const both = (runs: RunRecord[], scenarios: ScenarioRecord[] = [], extra: Partial<Result> = {}) =>
  result(runs, { hosts: hostsBoth, settings: { repeats: 3, sizes: ['short'], hosts: ['pi', 'gentle-shell'], scenarios: ['conversation'], sandbox: 'none' }, scenarios, ...extra });

test('render groups the tables by host, each with the runs of its own host', () => {
  const text = render(both([run(1), run(2), run(3), run(1, { host: 'gentle-shell' }, 4, 3), run(2, { host: 'gentle-shell' }, 4, 3)]));
  const pi = text.indexOf('## Host: pi\n');
  const shell = text.indexOf('## Host: Gentle Shell\n');
  assert.ok(pi >= 0 && shell > pi, 'both hosts, in the order of the settings');
  const piPart = text.slice(pi, shell);
  const shellPart = text.slice(shell);
  assert.match(piPart, /\| 1,000 \/ 2,000 \/ 3,000 \/ 4,000 \|/);
  assert.doesNotMatch(piPart, /3,000 \/ 6,000/);
  assert.match(shellPart, /\| 3,000 \/ 6,000 \/ 9,000 \/ 12,000 \|/);
  assert.match(text, /\| Gentle Shell \| gentle-pi 5\.3\.0 \| `gentle-shell -- --mode rpc` \|/, 'the hosts table says how each is started');
});

test('render says why a host did not run, with no tables for it', () => {
  const hosts: Result['hosts'] = [hostsBoth[0]!, { ...hostsBoth[1]!, skipped: 'install failed: no network' }];
  const text = render(both([run(1), run(2), run(3)], [], { hosts }));
  assert.match(text, /## Host: Gentle Shell\n\nNot measured: install failed: no network\n/);
  assert.equal((text.match(/### Short conversation/g) ?? []).length, 1, 'only the host that ran has the tables');
});

const scen = (scenario: ScenarioRecord['scenario'], counts: any, extra: Partial<ScenarioRecord> = {}): ScenarioRecord => ({
  scenario, host: 'pi', project: 'ours', variant: 'default', repeat: 1, ok: true, starts: [], counts, ...extra,
} as ScenarioRecord);

test('aggregateScenario sums up the successful runs of one cell: numbers as median and spread, yes/no as a count, text as the values seen', () => {
  const cell = aggregateScenario('pi', 'ours', 'default', 'abort', [
    scen('abort', { textShown: true, nextCompleted: true, nextStopReason: 'stop', runningAfterNext: 1 }),
    scen('abort', { textShown: true, nextCompleted: false, nextStopReason: 'error', runningAfterNext: 3 }, { repeat: 2 }),
    scen('abort', { textShown: true, nextCompleted: true, nextStopReason: 'stop', runningAfterNext: 2 }, { repeat: 3 }),
    scen('abort', { textShown: false, nextCompleted: false, nextStopReason: 'none', runningAfterNext: 99 }, { repeat: 4, ok: false, error: 'pi exited' }),
    scen('abort', { runningAfterNext: 50 }, { host: 'gentle-shell' }),
    scen('email', { requests: 5 }),
  ]);
  assert.equal(cell.runs, 4);
  assert.equal(cell.ok, 3);
  assert.equal(cell.error, 'pi exited');
  assert.deepEqual(cell.numbers.runningAfterNext, { n: 3, median: 2, min: 1, max: 3 });
  assert.deepEqual(cell.flags.nextCompleted, { yes: 2, n: 3 });
  assert.deepEqual(cell.flags.textShown, { yes: 3, n: 3 });
  assert.deepEqual(cell.words.nextStopReason, { stop: 2, error: 1 });
  assert.equal(aggregateScenario('pi', 'ours', 'default', 'rounds', []).ok, 0);
});

test('render writes a table for each scenario that was run, per host, with the raw counts of the successful runs', () => {
  const settings: Result['settings'] = { repeats: 2, sizes: ['short'], hosts: ['pi', 'gentle-shell'], scenarios: ['conversation', 'email', 'quit', 'abort', 'rounds'], sandbox: 'none' };
  const records: ScenarioRecord[] = [
    scen('email', { requests: 3, withEmail: 0 }), scen('email', { requests: 3, withEmail: 0 }, { repeat: 2 }),
    scen('email', { requests: 3, withEmail: 3 }, { host: 'gentle-shell' }),
    scen('quit', { started: 3, exitsLogged: 3, runningAtExit: 1, runningAfter5s: 0, piExit: 0 }),
    scen('quit', { started: 3, exitsLogged: 2, runningAtExit: 1, runningAfter5s: 1, piExit: 0 }, { repeat: 2 }),
    scen('abort', { textShown: true, abortSettled: true, nextCompleted: true, nextStopReason: 'stop', sessionsStarted: 2, runningAfterAbort: 1, runningAfterNext: 1, runningAfterExit5s: 0 }),
    scen('rounds', { requests: 9, rounds: 8, offeredEvery: true, minTools: 4, answered: true, ended: 'stop', sessionsDuringTurn: 1, probesDuringTurn: 0 }),
    scen('rounds', { requests: 9, rounds: 8, offeredEvery: true, minTools: 4, answered: true, ended: 'stop', sessionsDuringTurn: 1, probesDuringTurn: 0 }, { repeat: 2 }),
  ];
  const text = render(both([run(1), run(2)], records, { settings }));
  const pi = text.slice(text.indexOf('## Host: pi\n'), text.indexOf('## Host: Gentle Shell\n'));
  const shell = text.slice(text.indexOf('## Host: Gentle Shell\n'));
  assert.match(pi, /### Account email in the request bodies\n[\s\S]*\| pi-provider-claude 1\.0\.0 — context off \| 3 \| 0 \| 2 of 2 \|/);
  assert.match(shell, /### Account email in the request bodies\n[\s\S]*\| pi-provider-claude 1\.0\.0 — context off \| 3 \| 3 \| 1 of 1 \|/);
  assert.match(pi, /### `claude` processes still running after pi exits\n[\s\S]*\| pi-provider-claude 1\.0\.0 — context off \| 3 \| 2\.5 \[2–3\] \| 1 \| 0\.5 \[0–1\] \| 2 of 2 \|/);
  assert.match(pi, /### Abort in the middle of an answer, then another prompt\n[\s\S]*\| pi-provider-claude 1\.0\.0 — context off \| 1 of 1 \| 1 of 1 \| 1 of 1 \| stop \| 2 \| 1 \| 1 \| 0 \|/);
  assert.match(pi, /### Many tool rounds in one turn\n[\s\S]*\| pi-provider-claude 1\.0\.0 — context off \| 8 \| 9 \| 2 of 2 \| 4 \| 2 of 2 \| stop \| 1 \| 0 \| 2 of 2 \|/);
  assert.match(shell, /\| Other 0\.1\.0 — default \| not measured \|/, 'a cell with no record in a scenario that was run says so');
});

test('render shows a scenario cell whose runs all failed as not measured with the reason, and lists its failed runs with the host', () => {
  const settings: Result['settings'] = { repeats: 2, sizes: ['short'], hosts: ['pi'], scenarios: ['conversation', 'rounds'], sandbox: 'none' };
  const records = [scen('rounds', {}, { ok: false, error: 'the turn ended after 3 rounds' }), scen('rounds', { requests: 9, rounds: 8, offeredEvery: true, minTools: 4, answered: true, ended: 'stop', sessionsDuringTurn: 1, probesDuringTurn: 0 }, { project: 'other', repeat: 2 })];
  const text = render(result([run(1), run(2), run(3)], { settings, scenarios: records }));
  assert.match(text, /### Many tool rounds in one turn\n[\s\S]*\| pi-provider-claude 1\.0\.0 — context off \| not measured \| {2}\| {2}\| {2}\| {2}\| {2}\| {2}\| {2}\| the turn ended after 3 rounds \|/);
  assert.match(text, /### Failed runs\n\n- pi, pi-provider-claude — context off, many tool rounds: 1 of 1 runs failed \(the turn ended after 3 rounds\)/);
});

test('render leaves out a scenario that was not selected, and an older result without hosts is read as pi alone', () => {
  const text = render(result([run(1)]));
  assert.doesNotMatch(text, /Account email|still running after pi exits|Abort in the middle|Many tool rounds/);
  const { hosts, scenarios, ...rest } = result([run(1)]);
  const legacy = { ...rest, schema: 1, settings: { repeats: 3, sizes: ['short'], sandbox: 'none' }, runs: [(({ host, ...r }) => r)(run(1))] } as unknown as Result;
  const old = render(legacy);
  assert.match(old, /## Host: pi\n/);
  assert.match(old, /\| pi-provider-claude 1\.0\.0 — context off \| 4 \|/);
});
