// What `/claude-trace` makes of a session's trace beyond the counts: cache breaks measured against the call before, why each new
// process had no warm process to continue, the time lines, the plan line, phase times, one-shot calls, the processes' age,
// calls and memory, and Extra Usage. From crafted trace lines; the lines are the whole input, and the text the whole output.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTraceSummary, summarizeTrace } from '../src/trace-summary.ts';

const line = (t: string, event: string, fields: Record<string, unknown> = {}) => JSON.stringify({ t, event, ...fields });
const join = (...lines: string[]) => lines.join('\n') + '\n';
const turn = (t: string, fields: Record<string, unknown> = {}) => line(t, 'turn', { session: 's', model: 'claude-opus-5-5', tools: 2, messages: 3, ...fields });
const end = (t: string, cacheRead: number, cacheWrite: number, fields: Record<string, unknown> = {}) =>
  line(t, 'turn-end', { process: 'aaaaaaaa', input: 1, output: 2, cacheRead, cacheWrite, stopReason: 'stop', ms: 5, ...fields });
/** The summary's lines that start with `prefix`, with the indented lines that follow each. */
function section(text: string, prefix: string): string[] {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.startsWith(prefix)) continue;
    out.push(lines[i]!);
    while (lines[i + 1]?.startsWith('  ')) out.push(lines[++i]!);
  }
  return out;
}
const text = (trace: string) => formatTraceSummary(summarizeTrace(trace), 'f');

// ---- 1. breaks are measured against the call before ----

const BREAKS = join(
  turn('2026-12-14T06:00:00.000Z'), line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa' }),
  end('2026-12-14T06:00:05.000Z', 0, 60_000), // the first call writes the whole prefix: nothing before it to lose
  turn('2026-12-14T06:01:00.000Z'), end('2026-12-14T06:01:03.000Z', 60_000, 35_000), // growth: the old floor called it a break
  turn('2026-12-14T06:02:00.000Z'), end('2026-12-14T06:02:03.000Z', 95_000, 500),
  turn('2026-12-14T06:03:00.000Z'), line('2026-12-14T06:03:00.050Z', 'skip', { process: 'aaaaaaaa', reason: 'config-change', changed: ['maxTokens'] }),
  line('2026-12-14T06:03:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb' }),
  end('2026-12-14T06:03:09.000Z', 20_000, 5_000, { process: 'bbbbbbbb' }), // 95,500 cached before, 20,000 read: a loss that wrote under the old floor
  turn('2026-12-14T06:04:00.000Z'), end('2026-12-14T06:04:03.000Z', 25_000, 100, { process: 'bbbbbbbb' }),
  turn('2026-12-14T06:05:00.000Z'), end('2026-12-14T06:05:03.000Z', 15_100, 0, { process: 'bbbbbbbb' }), // 25,100 before: 10,000 not read, not over 10,000
  turn('2026-12-14T06:06:00.000Z'), end('2026-12-14T06:06:03.000Z', 11_000, 4_100, { process: 'bbbbbbbb' }), // 15,100 before: 4,100 not read
  turn('2026-12-14T06:07:00.000Z'), end('2026-12-14T06:07:03.000Z', 85_000, 20_000, { process: 'bbbbbbbb' }), // 15,100 before: more cached, nothing lost
);

test('breaks: a call that did not read what the call before had cached is a break, whatever it wrote; growth and the first call are not', () => {
  const s = summarizeTrace(BREAKS);
  assert.deepEqual(s.breaks.map((b) => [b.t, b.tokens, b.written]), [['2026-12-14T06:03:09.000Z', 75_500, 5_000]]);
  assert.deepEqual(s.breaks[0]!.reasons, ['config-change (maxTokens)', 'new-process']);
  assert.equal(s.tokensLost, 75_500);
  assert.deepEqual(section(text(BREAKS), 'Cache breaks'), [
    'Cache breaks (more than 10,000 tokens, and more than 25%, of what the call before had cached were not read): 1, 75,500 tokens not read',
    '  2026-12-14T06:03:09.000Z  75,500 tokens not read (5,000 written)  config-change (maxTokens); new-process',
  ]);
});

test('breaks: exactly 10,000 tokens or exactly a quarter not read is not over the limits, and a little more is', () => {
  const lost = (...reads: Array<[number, number]>) => summarizeTrace(join(...reads.flatMap(([read, write], i) =>
    [turn(`2026-12-14T06:0${i}:00.000Z`), end(`2026-12-14T06:0${i}:05.000Z`, read, write)]))).breaks.map((b) => b.tokens);
  assert.deepEqual(lost([40_000, 0], [30_000, 0]), [], '10,000 of 40,000: a quarter, and not over 10,000');
  assert.deepEqual(lost([30_000, 0], [20_000, 0]), [], '10,000 of 30,000: over a quarter, not over 10,000');
  assert.deepEqual(lost([80_000, 0], [60_000, 0]), [], '20,000 of 80,000: exactly a quarter');
  assert.deepEqual(lost([100_000, 0], [74_999, 0]), [25_001]);
  assert.deepEqual(lost([60_000, 1_000], [44_999, 0]), [16_001]);
  assert.deepEqual(lost([30_000, 30_000], [60_000, 1_000], [60_000, 1_000]), [], 'all read');
});

test('breaks: a failed call neither is one nor changes what the call after it is measured against; a model switch is named', () => {
  const trace = join(
    turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:05.000Z', 50_000, 0),
    turn('2026-12-14T06:01:00.000Z'), line('2026-12-14T06:01:01.000Z', 'turn-end', { stopReason: 'error', reason: 'api-error', cacheRead: 0, cacheWrite: 0 }),
    turn('2026-12-14T06:02:00.000Z', { model: 'claude-haiku-5-5' }), end('2026-12-14T06:02:05.000Z', 3_000, 47_000, { model: 'claude-haiku-5-5' }),
  );
  const s = summarizeTrace(trace);
  assert.deepEqual(s.breaks.map((b) => [b.tokens, b.written]), [[47_000, 47_000]]);
  assert.deepEqual(s.breaks[0]!.reasons, ['model changed (claude-opus-5-5 to claude-haiku-5-5)']);
});

test('breaks: a call after more than an hour idle is marked expired by time, apart from the losses that were not', () => {
  const trace = join(
    turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:05.000Z', 80_000, 100),
    turn('2026-12-14T06:30:00.000Z'), end('2026-12-14T06:30:05.000Z', 0, 80_100), // 30 minutes later: the 1-hour cache should still be there
    turn('2026-12-14T08:30:00.000Z'), end('2026-12-14T08:30:05.000Z', 0, 80_100), // 2 hours later: expired
  );
  const s = summarizeTrace(trace);
  assert.deepEqual(s.breaks.map((b) => [b.t, b.tokens, b.expired]), [['2026-12-14T06:30:05.000Z', 80_100, false], ['2026-12-14T08:30:05.000Z', 80_100, true]]);
  const out = text(trace);
  assert.equal(section(out, 'Cache breaks')[0], 'Cache breaks (more than 10,000 tokens, and more than 25%, of what the call before had cached were not read): 2, 160,200 tokens not read (1 expired by time, 80,100 tokens)');
  assert.match(out, /^ {2}2026-12-14T08:30:05\.000Z {2}80,100 tokens not read \(80,100 written\) {2}expired by time: idle for more than an hour, the cache lasts 1 hour$/m);
  assert.match(out, /^ {2}2026-12-14T06:30:05\.000Z {2}80,100 tokens not read \(80,100 written\) {2}no reason recorded$/m);
});

// ---- 2. why a new process had no warm process ----

const GONE = join(
  turn('2026-12-14T06:00:00.000Z'), line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa', contextMiss: 'none-kept' }),
  end('2026-12-14T06:00:04.000Z', 0, 50_000),
  line('2026-12-14T06:30:00.000Z', 'process-end', { process: 'zzzzzzzz', cause: 'idle-timeout', code: null, signal: null, by: 'extension', oneShot: true, calls: 1, ageMs: 60_000 }),
  line('2026-12-14T06:55:00.000Z', 'process-end', { process: 'aaaaaaaa', cause: 'idle-timeout', code: null, signal: null, by: 'extension', calls: 12, ageMs: 3_300_000 }),
  turn('2026-12-14T07:13:00.000Z'), line('2026-12-14T07:13:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb', contextMiss: 'none-kept' }),
  end('2026-12-14T07:13:05.000Z', 0, 52_000, { process: 'bbbbbbbb' }),
);
const WHY = 'no warm process: previous process aaaaaaaa ended by idle timeout (after 55 min, 12 calls), 18 min before this call; 73 min since the last call';

test('new processes: with no skip, the last process end explains it: cause, age, calls, how long before, and the idle time since the last call', () => {
  const s = summarizeTrace(GONE);
  assert.deepEqual(s.newProcesses.map((p) => p.reasons), [['no warm process (context notes: none-kept)'], [`${WHY} (context notes: none-kept)`]]);
  const out = text(GONE);
  assert.match(out, new RegExp(`^ {2}2026-12-14T07:13:00\\.100Z {2}bbbbbbbb {2}${WHY.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} \\(context notes: none-kept\\)$`, 'm'));
  assert.deepEqual(s.breaks.map((b) => [b.tokens, b.expired]), [[50_000, true]]);
  assert.deepEqual(section(out, 'Cache breaks'), [
    'Cache breaks (more than 10,000 tokens, and more than 25%, of what the call before had cached were not read): 1, 50,000 tokens not read (1 expired by time, 50,000 tokens)',
    `  2026-12-14T07:13:05.000Z  50,000 tokens not read (52,000 written)  expired by time: idle for more than an hour, the cache lasts 1 hour; ${WHY}; new-process (context notes: none-kept)`,
  ]);
});

test('new processes: each cause is said in words, a one-shot process end is not the cause, and a skip already explains', () => {
  const after = (cause: string, extra: Record<string, unknown> = {}) => join(
    turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:04.000Z', 0, 50_000),
    line('2026-12-14T06:00:30.000Z', 'process-end', { process: 'aaaaaaaa', cause, by: 'extension', ...extra }),
    turn('2026-12-14T06:01:00.000Z'), line('2026-12-14T06:01:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb' }),
  );
  const why = (trace: string) => summarizeTrace(trace).newProcesses.at(-1)!.reasons[0];
  const tail = '30.0 s before this call; 56.0 s since the last call';
  assert.equal(why(after('service-closed')), `no warm process: previous process aaaaaaaa ended by pi closing or restarting, ${tail}`);
  assert.equal(why(after('abort', { calls: 1, ageMs: 4_000 })), `no warm process: previous process aaaaaaaa ended by an abort (after 4.0 s, 1 call), ${tail}`);
  assert.equal(why(after('error')), `no warm process: previous process aaaaaaaa ended by an error, ${tail}`);
  assert.equal(why(after('pool-eviction')), `no warm process: previous process aaaaaaaa ended by pool eviction, ${tail}`);
  assert.equal(why(after('exit', { by: 'external' })), `no warm process: previous process aaaaaaaa ended by exit, ${tail}`);
  assert.equal(why(after('Secret Text!')), `no warm process: previous process aaaaaaaa ended by ?, ${tail}`);
  const skipped = join(
    turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:04.000Z', 0, 50_000),
    line('2026-12-14T06:00:30.000Z', 'process-end', { process: 'aaaaaaaa', cause: 'not-continuable', by: 'extension' }),
    turn('2026-12-14T06:01:00.000Z'), line('2026-12-14T06:01:00.050Z', 'skip', { process: 'aaaaaaaa', reason: 'config-change', changed: ['effort'] }),
    line('2026-12-14T06:01:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb' }),
  );
  assert.deepEqual(summarizeTrace(skipped).newProcesses.at(-1)!.reasons, ['config-change (effort)']);
  const idleOnly = join(turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:04.000Z', 0, 50_000),
    turn('2026-12-14T06:01:00.000Z'), line('2026-12-14T06:01:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb' }));
  assert.equal(why(idleOnly), 'no warm process: no process end recorded; 56.0 s since the last call');
  const nothing = join(turn('2026-12-14T06:01:00.000Z'), line('2026-12-14T06:01:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb' }));
  assert.deepEqual(summarizeTrace(nothing).newProcesses.at(-1)!.reasons, ['no warm process']);
});

// ---- 3. time lines and the plan line ----

const TIMES = join(
  turn('2026-12-14T06:00:00.000Z'), line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa' }),
  end('2026-12-14T06:00:06.000Z', 0, 50_000, { stopReason: 'toolUse', ms: 6000 }),
  turn('2026-12-14T06:00:07.000Z'), end('2026-12-14T06:00:11.000Z', 50_000, 500, { stopReason: 'toolUse', ms: 4000 }),
  turn('2026-12-14T06:00:12.000Z'), end('2026-12-14T06:00:22.000Z', 50_500, 500, { stopReason: 'stop', ms: 10_000 }),
  turn('2026-12-14T06:01:00.000Z'), end('2026-12-14T06:01:05.000Z', 51_000, 500, { stopReason: 'toolUse', ms: 5000 }),
  turn('2026-12-14T06:01:06.000Z'), end('2026-12-14T06:01:18.000Z', 51_500, 500, { stopReason: 'stop', ms: 12_000 }),
  turn('2026-12-14T06:02:00.000Z'), line('2026-12-14T06:02:00.800Z', 'turn-end', { stopReason: 'aborted', reason: 'aborted', phase: 'stream', cacheRead: 0, cacheWrite: 0, ms: 800 }),
);

test('time lines: calls and prompts, tool rounds per prompt, call time by kind, and the billing wait bound', () => {
  const out = text(TIMES);
  assert.match(out, /^Calls: 6 in 3 prompts; tool rounds per prompt: median 1, mean 1\.0, most 2$/m);
  assert.match(out, /^Call time, median \/ 90th percentile: tool round 4\.5 s \/ 5\.0 s \(2 calls\), answer 11\.0 s \/ 12\.0 s \(2 calls\), new process 6\.0 s \/ 6\.0 s \(1 call\)$/m);
  assert.match(out, /^Billing wait: at most 100 ms per tool round, 300 ms over 3 tool rounds \(0\.8% of the 37\.8 s spent in calls\)$/m);
  assert.deepEqual(summarizeTrace(TIMES).breaks, [], 'the aborted call is not measured against anything');
});

test('time lines: a trace with no calls, or with no tool rounds, leaves out what it cannot say', () => {
  const none = text(join(turn('2026-12-14T06:00:00.000Z')));
  assert.ok(!none.includes('Calls:') && !none.includes('Call time') && !none.includes('Billing wait'));
  const answers = text(join(turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:03.000Z', 10, 10, { ms: 3000 })));
  assert.match(answers, /^Calls: 1 in 1 prompt; tool rounds per prompt: median 0, mean 0\.0, most 0$/m);
  assert.match(answers, /^Call time, median \/ 90th percentile: answer 3\.0 s \/ 3\.0 s \(1 call\)$/m);
  assert.ok(!answers.includes('Billing wait'));
});

test('the plan line takes the figures from usage events when turn ends carry none, and the latest report wins per window', () => {
  const usage = (t: string, five: number, week: number) => line(t, 'usage', { status: 'allowed', limitReached: false, windows: [
    { window: 'five_hour', percent: five, status: 'allowed', resetsAt: 1 }, { window: 'seven_day', percent: week, status: 'allowed' }, { window: 'overage' }] });
  const only = join(turn('2026-12-14T06:00:00.000Z'), usage('2026-12-14T06:00:01.000Z', 83.5, 59), end('2026-12-14T06:00:05.000Z', 1, 1));
  assert.deepEqual(summarizeTrace(only).plan, { fiveHourPercent: 83.5, weekPercent: 59 });
  assert.match(text(only), /^Plan used at the last report: 5 hours 83\.5%, week 59%$/m);
  const later = join(only.trimEnd(), end('2026-12-14T06:01:05.000Z', 1, 1, { fiveHourPercent: 84 }), usage('2026-12-14T06:02:00.000Z', 85, 60), end('2026-12-14T06:02:05.000Z', 1, 1, { weekPercent: 61 }));
  assert.deepEqual(summarizeTrace(later).plan, { fiveHourPercent: 85, weekPercent: 61 });
  const wrong = join(line('2026-12-14T06:00:01.000Z', 'usage', { windows: [{ window: 'five_hour', percent: 'lots' }, { window: 'seven_day' }, 7, null] }), line('2026-12-14T06:00:02.000Z', 'usage', { windows: 'x' }));
  assert.deepEqual(summarizeTrace(wrong).plan, {});
});

// ---- 4. phase times ----

test('phases: the median of each phase over the calls that recorded it, and how the billing wait ended', () => {
  const trace = join(
    turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:05.000Z', 1, 1, { stopReason: 'toolUse', sendMs: 800, billingMs: 40, billingEnd: 'answer', settleMs: 52 }),
    turn('2026-12-14T06:01:00.000Z'), end('2026-12-14T06:01:05.000Z', 1, 1, { stopReason: 'toolUse', sendMs: 900, billingMs: 100, billingEnd: 'timeout', settleMs: 112 }),
    turn('2026-12-14T06:02:00.000Z'), end('2026-12-14T06:02:05.000Z', 1, 1, { stopReason: 'stop', sendMs: 1000, firstTextMs: 1400, billingMs: 60, billingEnd: 'answer', settleMs: 70 }),
    turn('2026-12-14T06:03:00.000Z'), end('2026-12-14T06:03:05.000Z', 1, 1, { stopReason: 'stop', sendMs: 1100, firstTextMs: 1600, billingMs: 'Secret Text!', billingEnd: 'Secret Text!' }),
  );
  const out = text(trace);
  assert.match(out, /^Phases, median: send 950 ms \(4 calls\), first text 1\.5 s \(2 calls\), billing wait 60 ms \(3 calls\), settle 70 ms \(3 calls\)$/m);
  assert.match(out, /^Billing wait ended by: answer 2, timeout 1; slowest 100 ms$/m);
  assert.ok(!out.includes('Secret'));
  assert.ok(!text(join(turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:05.000Z', 1, 1))).includes('Phases'));
});

// ---- 5. one-shot calls ----

test('one-shot calls are counted apart: not breaks, not in the calls, and the line says what they wrote and read', () => {
  const trace = join(
    turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:05.000Z', 50_000, 100, { ms: 5000 }),
    turn('2026-12-14T06:01:00.000Z', { tools: 0, messages: 1 }), line('2026-12-14T06:01:00.100Z', 'decision', { decision: 'new-process', process: 'oooooooo' }),
    end('2026-12-14T06:01:20.000Z', 0, 30_000, { process: 'oooooooo', oneShot: true, ms: 20_000 }), // a one-shot: its own 30,000 are not a loss
    turn('2026-12-14T06:02:00.000Z', { oneShot: true }), end('2026-12-14T06:02:20.000Z', 0, 31_000, { process: 'pppppppp', oneShot: true }),
    turn('2026-12-14T06:03:00.000Z'), end('2026-12-14T06:03:05.000Z', 50_100, 100, { ms: 5000 }), // the conversation went on from 50,100 read: nothing lost
  );
  const s = summarizeTrace(trace);
  assert.deepEqual(s.breaks, []);
  assert.deepEqual(s.oneShot, { calls: 2, cacheRead: 0, cacheWrite: 61_000 });
  const out = text(trace);
  assert.match(out, /^One-shot calls \(no tools\): 2, 61,000 tokens written, 0 read$/m);
  assert.match(out, /^Calls: 2 in 2 prompts; /m, 'the calls are the conversation\'s');
  assert.match(out, /^Cache: 100,100 tokens read, 61,200 written$/m, 'the totals still count every call');
  assert.ok(!text(join(turn('2026-12-14T06:00:00.000Z'), end('2026-12-14T06:00:05.000Z', 1, 1))).includes('One-shot'));
  assert.deepEqual(s.newProcesses.map((p) => p.reasons), [['no warm process (one-shot call)']]);
});

// ---- 6. process ends: calls, age and memory ----

test('process ends: the age and calls of the processes that said, and the memory of those sampled; one-shot processes are left out', () => {
  const trace = join(
    line('2026-12-14T06:10:00.000Z', 'process-end', { process: 'aaaaaaaa', cause: 'idle-timeout', by: 'extension', calls: 4, ageMs: 1_200_000, rssKb: 491_520 }),
    line('2026-12-14T06:20:00.000Z', 'process-end', { process: 'bbbbbbbb', cause: 'abort', by: 'extension', calls: 12, ageMs: 3_300_000, rssKb: 983_040 }),
    line('2026-12-14T06:30:00.000Z', 'process-end', { process: 'cccccccc', cause: 'exit', by: 'self', calls: 1, ageMs: 600_000 }),
    line('2026-12-14T06:40:00.000Z', 'process-end', { process: 'dddddddd', cause: 'idle-timeout', by: 'extension', oneShot: true, calls: 1, ageMs: 5_000, rssKb: 100_000 }),
    line('2026-12-14T06:50:00.000Z', 'process-end', { process: 'eeeeeeee', cause: 'exit', by: 'self', calls: 'many', ageMs: 'old', rssKb: 'Secret Text!' }),
  );
  const s = summarizeTrace(trace);
  assert.deepEqual(s.processes, { timed: 3, medianAgeMs: 1_200_000, longestAgeMs: 3_300_000, medianCalls: 4, mostCalls: 12, sampled: 2, medianRssKb: 737_280, largestRssKb: 983_040 });
  const out = text(trace);
  assert.match(out, /^Process age at the end \(3 timed\): median 20 min, longest 55 min; calls per process: median 4, most 12$/m);
  assert.match(out, /^Process memory when stopped \(2 sampled\): median 720 MB, largest 960 MB$/m);
  assert.ok(!out.includes('Secret'));
  assert.ok(!text(join(line('2026-12-14T06:10:00.000Z', 'process-end', { process: 'aaaaaaaa', cause: 'exit', by: 'self' }))).includes('Process age'));
});

// ---- 7. Extra Usage ----

test('extra usage: each billed response is counted by mode and decision', () => {
  const trace = join(
    line('2026-12-14T06:00:00.000Z', 'extra-usage', { process: 'aaaaaaaa', mode: 'strict', decision: 'blocked' }),
    line('2026-12-14T06:10:00.000Z', 'extra-usage', { process: 'aaaaaaaa', mode: 'ask', decision: 'accepted' }),
    line('2026-12-14T06:11:00.000Z', 'extra-usage', { process: 'aaaaaaaa', mode: 'ask', decision: 'allowed' }),
    line('2026-12-14T06:12:00.000Z', 'extra-usage', { process: 'aaaaaaaa', mode: 'ask', decision: 'allowed', late: true }),
    line('2026-12-14T06:13:00.000Z', 'extra-usage', { process: 'aaaaaaaa', mode: 'Secret Text!', decision: 'declined' }),
  );
  const s = summarizeTrace(trace);
  assert.deepEqual(s.extraUsage, { 'strict blocked': 1, 'ask accepted': 1, 'ask allowed': 2, '? declined': 1 });
  const out = text(trace);
  assert.match(out, /^Extra Usage: 5 responses billed \(strict blocked 1, ask accepted 1, ask allowed 2, \? declined 1\)$/m);
  assert.ok(!out.includes('Secret'));
  assert.ok(!text(join(turn('2026-12-14T06:00:00.000Z'))).includes('Extra Usage'));
});
