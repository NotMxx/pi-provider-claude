// The trace summary: parsing a session's JSONL and reading it back as text, from crafted lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTraceSummary, summarizeTrace } from '../src/trace-summary.ts';

const line = (t: string, event: string, fields: Record<string, unknown> = {}) => JSON.stringify({ t, event, ...fields });
const turn = (t: string) => line(t, 'turn', { session: 's', model: 'claude-opus-5-5', messages: 3 });
const end = (t: string, cacheRead: number, cacheWrite: number, process = 'aaaaaaaa') => line(t, 'turn-end', { process, input: 1, output: 2, cacheRead, cacheWrite, stopReason: 'stop', ms: 5 });

const TRACE = [
  turn('2026-12-14T06:00:00.000Z'),
  line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa', contextReused: false, contextMiss: 'none-kept' }),
  end('2026-12-14T06:00:05.000Z', 0, 60_000), // a break: the first turn writes the whole prefix
  turn('2026-12-14T06:01:00.000Z'),
  line('2026-12-14T06:01:00.050Z', 'decision', { decision: 'continued-user-input', process: 'aaaaaaaa', messages: 1 }),
  end('2026-12-14T06:01:03.000Z', 60_000, 500),
  turn('2026-12-14T06:02:00.000Z'),
  line('2026-12-14T06:02:00.020Z', 'skip', { process: 'aaaaaaaa', reason: 'config-change', changed: ['maxTokens', 'effort'] }),
  line('2026-12-14T06:02:00.030Z', 'skip', { process: 'cccccccc', reason: 'history-prefix-mismatch', index: 4 }),
  line('2026-12-14T06:02:00.040Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb', contextReused: true }),
  end('2026-12-14T06:02:09.000Z', 20_000, 45_000, 'bbbbbbbb'), // a break
  turn('2026-12-14T06:03:00.000Z'),
  line('2026-12-14T06:03:00.020Z', 'decision', { decision: 'continued-tool-results', process: 'bbbbbbbb', results: 1 }),
  end('2026-12-14T06:03:02.000Z', 30_000, 30_000), // writes as much as it reads: not a break (not more than read, and under the floor)
  turn('2026-12-14T06:04:00.000Z'),
  end('2026-12-14T06:04:02.000Z', 10_000, 20_000), // exactly 20,000 is not over the floor
  line('2026-12-14T06:05:00.000Z', 'process-end', { process: 'aaaaaaaa', cause: 'idle-timeout', code: null, signal: null }),
  line('2026-12-14T06:05:01.000Z', 'process-end', { process: 'bbbbbbbb', cause: 'idle-timeout', code: null, signal: null }),
  line('2026-12-14T06:05:02.000Z', 'process-end', { process: 'cccccccc', cause: 'exit', code: 1, signal: null }),
].join('\n') + '\n';

test('the summary counts turns and cache, new processes with their reasons, cache breaks and process ends', () => {
  const s = summarizeTrace(TRACE);
  assert.equal(s.turns, 5);
  assert.equal(s.cacheRead, 120_000);
  assert.equal(s.cacheWrite, 155_500);
  assert.deepEqual(s.newProcesses, [
    { t: '2026-12-14T06:00:00.100Z', process: 'aaaaaaaa', reasons: ['no warm process (context notes: none-kept)'] },
    { t: '2026-12-14T06:02:00.040Z', process: 'bbbbbbbb', reasons: ['config-change (maxTokens, effort)', 'history-prefix-mismatch (first difference at message 4)'] },
  ]);
  assert.deepEqual(s.breaks.map((b) => [b.t, b.tokens]), [['2026-12-14T06:00:05.000Z', 60_000], ['2026-12-14T06:02:09.000Z', 45_000]]);
  assert.deepEqual(s.breaks[1]!.reasons, ['config-change (maxTokens, effort)', 'history-prefix-mismatch (first difference at message 4)', 'new-process']);
  assert.equal(s.tokensLost, 105_000);
  assert.deepEqual(s.ends, { 'idle-timeout': 2, exit: 1 });
  assert.equal(s.malformed, 0);
  assert.equal(s.truncated, false);
});

test('a new process says whether it resumed natively or was rebuilt, and why not; anything not enumerated is left out', () => {
  const text = [
    turn('2026-12-14T06:00:00.000Z'),
    line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa', resume: 'native', resumedMessages: 4 }),
    end('2026-12-14T06:00:05.000Z', 0, 60_000),
    turn('2026-12-14T06:01:00.000Z'),
    line('2026-12-14T06:01:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb', resume: 'rebuilt', nativeMiss: 'history-mismatch', contextMiss: 'none-kept' }),
    turn('2026-12-14T06:02:00.000Z'),
    line('2026-12-14T06:02:00.100Z', 'decision', { decision: 'new-process', process: 'cccccccc', resume: 'rebuilt', nativeMiss: 'Secret Text!' }),
  ].join('\n') + '\n';
  const s = summarizeTrace(text);
  assert.deepEqual(s.newProcesses.map((p) => p.reasons), [
    ['no warm process (native resume)'], ['no warm process (rebuilt: history-mismatch) (context notes: none-kept)'], ['no warm process (rebuilt)'],
  ]);
  assert.match(formatTraceSummary(s, 'f'), /bbbbbbbb {2}no warm process \(rebuilt: history-mismatch\)/);
  assert.ok(!formatTraceSummary(s, 'f').includes('Secret'));
});

test('a rebuilt process whose kept context notes were saved with the other Claude Code context setting shows context-changed', () => {
  const s = summarizeTrace([
    turn('2026-12-14T06:00:00.000Z'),
    line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa', resume: 'rebuilt', nativeMiss: 'context-changed', contextReused: false, contextMiss: 'context-changed' }),
  ].join('\n') + '\n');
  assert.deepEqual(s.newProcesses.map((p) => p.reasons), [['no warm process (rebuilt: context-changed) (context notes: context-changed)']]);
  assert.match(formatTraceSummary(s, 'f'), /aaaaaaaa {2}no warm process \(rebuilt: context-changed\) \(context notes: context-changed\)/);
});

test('malformed lines are ignored and counted, and counters that are not numbers count as zero', () => {
  const s = summarizeTrace([
    'not json', '', '[1,2]', '{"event":3}', '{"t":"x"}', 'null',
    turn('2026-12-14T06:00:00.000Z'),
    line('2026-12-14T06:00:01.000Z', 'turn-end', { cacheRead: 'many', cacheWrite: null }),
    '{"t":"2026-12-14T06:00:02.000Z","event":"turn"', // cut off in the middle
  ].join('\n'));
  assert.equal(s.turns, 1);
  assert.equal(s.cacheRead + s.cacheWrite, 0);
  assert.equal(s.malformed, 6, 'blank lines are not counted');
});

test('a truncated event marks the summary, and it is shown', () => {
  const s = summarizeTrace(`${turn('2026-12-14T06:00:00.000Z')}\n${line('2026-12-14T06:00:01.000Z', 'truncated', { maxBytes: 5242880 })}\n`);
  assert.equal(s.truncated, true);
  assert.equal(s.turns, 1);
  assert.match(formatTraceSummary(s, '/data/trace/s.jsonl'), /truncated: the file reached its size limit/i);
});

test('the text shows the file, the totals, each new process, each break with its time, tokens and reasons, and the ends', () => {
  const text = formatTraceSummary(summarizeTrace(TRACE + 'garbage\n'), '/data/trace/s.jsonl');
  assert.equal(text, [
    'Claude trace of this pi session: /data/trace/s.jsonl',
    'Turns: 5',
    'Cache: 120,000 tokens read, 155,500 written',
    'New processes: 2',
    '  2026-12-14T06:00:00.100Z  aaaaaaaa  no warm process (context notes: none-kept)',
    '  2026-12-14T06:02:00.040Z  bbbbbbbb  config-change (maxTokens, effort); history-prefix-mismatch (first difference at message 4)',
    'Cache breaks (more than 20,000 tokens written, and more than read): 2, 105,000 tokens rewritten',
    '  2026-12-14T06:00:05.000Z  60,000 tokens  new-process (context notes: none-kept)',
    '  2026-12-14T06:02:09.000Z  45,000 tokens  config-change (maxTokens, effort); history-prefix-mismatch (first difference at message 4); new-process',
    'Process ends: idle-timeout 2, exit 1',
    '1 line could not be read and was ignored.',
  ].join('\n'));
});

test('a trace without breaks, new processes or ends says so, and long lists are cut with a count', () => {
  const quiet = formatTraceSummary(summarizeTrace(`${turn('2026-12-14T06:00:00.000Z')}\n${end('2026-12-14T06:00:01.000Z', 10, 10)}\n`), 'f');
  assert.match(quiet, /^New processes: 0$/m);
  assert.match(quiet, /^Cache breaks .*: none$/m);
  assert.match(quiet, /^Process ends: none$/m);
  const many = Array.from({ length: 30 }, (_, i) => [turn(`2026-12-14T06:${String(i).padStart(2, '0')}:00.000Z`), end(`2026-12-14T06:${String(i).padStart(2, '0')}:01.000Z`, 0, 30_000)]).flat().join('\n');
  const text = formatTraceSummary(summarizeTrace(many), 'f');
  assert.match(text, /Cache breaks .*: 30, 900,000 tokens rewritten/);
  assert.match(text, /\.\.\. and 10 more/);
  assert.ok(text.length < 8000, 'fits one print');
});

test('each cache break shows the API\'s cache miss reason when it reported one, and a turn that is not a break does not', () => {
  const trace = [
    turn('2026-12-14T06:00:00.000Z'),
    line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa', contextReused: true }),
    line('2026-12-14T06:00:05.000Z', 'turn-end', { cacheRead: 46_000, cacheWrite: 60_000, stopReason: 'stop', cacheMissReason: 'previous_message_not_found' }),
    turn('2026-12-14T06:01:00.000Z'),
    line('2026-12-14T06:01:03.000Z', 'turn-end', { cacheRead: 106_000, cacheWrite: 500, stopReason: 'stop', cacheMissReason: 'ignored_here' }),
    turn('2026-12-14T06:02:00.000Z'),
    line('2026-12-14T06:02:03.000Z', 'turn-end', { cacheRead: 1_000, cacheWrite: 50_000, stopReason: 'stop' }),
    turn('2026-12-14T06:03:00.000Z'),
    line('2026-12-14T06:03:03.000Z', 'turn-end', { cacheRead: 1_000, cacheWrite: 50_000, stopReason: 'stop', cacheMissReason: 42 }),
    turn('2026-12-14T06:04:00.000Z'),
    line('2026-12-14T06:04:03.000Z', 'turn-end', { cacheRead: 1_000, cacheWrite: 50_000, stopReason: 'stop', cacheMissReason: 'Not enumerated: free text' }),
  ].join('\n') + '\n';
  const s = summarizeTrace(trace);
  assert.deepEqual(s.breaks.map((b) => b.cacheMissReason), ['previous_message_not_found', undefined, undefined, undefined]);
  const text = formatTraceSummary(s, '/data/trace/s.jsonl');
  assert.match(text, /^  2026-12-14T06:00:05\.000Z  60,000 tokens  new-process  \(API cache miss reason: previous_message_not_found\)$/m);
  assert.match(text, /^  2026-12-14T06:02:03\.000Z  50,000 tokens  no reason recorded$/m, 'no reported reason adds nothing');
  assert.equal((text.match(/API cache miss reason/g) ?? []).length, 1);
  assert.ok(!text.includes('ignored_here') && !text.includes('free text'));
});

test('idle compactions are listed with their outcome, size, cache usage and duration; anything not enumerated is left out, and a trace with none says nothing', () => {
  const trace = [
    turn('2026-12-14T06:00:00.000Z'),
    line('2026-12-14T06:50:00.000Z', 'idle-compaction', { tokensBefore: 250_000, outcome: 'compacted', cacheRead: 240_000, cacheWrite: 50, input: 3, output: 900, duration: 42_000 }),
    line('2026-12-14T07:50:00.000Z', 'idle-compaction', { tokensBefore: 260_000, outcome: 'cancelled', reason: 'tool-call', cacheRead: null, cacheWrite: null, input: null, output: null, duration: 31_500 }),
    line('2026-12-14T08:50:00.000Z', 'idle-compaction', { tokensBefore: 270_000, outcome: 'failed', reason: 'pi-error', cacheRead: null, cacheWrite: null, duration: 5 }),
    line('2026-12-14T09:50:00.000Z', 'idle-compaction', { tokensBefore: 'many', outcome: 'Secret Text!', reason: 'Free text: the summary says', duration: 'long' }),
  ].join('\n') + '\n';
  const s = summarizeTrace(trace);
  assert.deepEqual(s.idleCompactions, [
    { t: '2026-12-14T06:50:00.000Z', outcome: 'compacted', tokensBefore: 250_000, cacheRead: 240_000, cacheWrite: 50, ms: 42_000 },
    { t: '2026-12-14T07:50:00.000Z', outcome: 'cancelled', reason: 'tool-call', tokensBefore: 260_000, ms: 31_500 },
    { t: '2026-12-14T08:50:00.000Z', outcome: 'failed', reason: 'pi-error', tokensBefore: 270_000, ms: 5 },
    { t: '2026-12-14T09:50:00.000Z', outcome: '?', tokensBefore: 0, ms: 0 },
  ]);
  const text = formatTraceSummary(s, 'f');
  assert.match(text, new RegExp([
    '^Process ends: none',
    'Idle compactions: 4',
    '  2026-12-14T06:50:00\\.000Z  compacted  250,000 tokens  cache 240,000 read, 50 written  42\\.0 s',
    '  2026-12-14T07:50:00\\.000Z  cancelled \\(tool-call\\)  260,000 tokens  31\\.5 s',
    '  2026-12-14T08:50:00\\.000Z  failed \\(pi-error\\)  270,000 tokens  0\\.0 s',
    '  2026-12-14T09:50:00\\.000Z  \\?  0 tokens  0\\.0 s$',
  ].join('\n'), 'm'));
  assert.ok(!text.includes('Secret') && !text.includes('Free text'));
  const none = formatTraceSummary(summarizeTrace(`${turn('2026-12-14T06:00:00.000Z')}\n`), 'f');
  assert.ok(!none.includes('Idle compactions'));
  assert.deepEqual(summarizeTrace(`${turn('2026-12-14T06:00:00.000Z')}\n`).idleCompactions, []);
});
