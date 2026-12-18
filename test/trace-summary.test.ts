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
  end('2026-12-14T06:00:05.000Z', 0, 60_000), // the first turn writes the whole prefix: nothing before it to lose
  turn('2026-12-14T06:01:00.000Z'),
  line('2026-12-14T06:01:00.050Z', 'decision', { decision: 'continued-user-input', process: 'aaaaaaaa', messages: 1 }),
  end('2026-12-14T06:01:03.000Z', 60_000, 500),
  turn('2026-12-14T06:02:00.000Z'),
  line('2026-12-14T06:02:00.020Z', 'skip', { process: 'aaaaaaaa', reason: 'config-change', changed: ['maxTokens', 'effort'] }),
  line('2026-12-14T06:02:00.030Z', 'skip', { process: 'cccccccc', reason: 'history-prefix-mismatch', index: 4 }),
  line('2026-12-14T06:02:00.040Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb', contextReused: true }),
  end('2026-12-14T06:02:09.000Z', 20_000, 45_000, 'bbbbbbbb'), // a break: 60,500 were cached before it, 20,000 are read
  turn('2026-12-14T06:03:00.000Z'),
  line('2026-12-14T06:03:00.020Z', 'decision', { decision: 'continued-tool-results', process: 'bbbbbbbb', results: 1 }),
  end('2026-12-14T06:03:02.000Z', 65_000, 500, 'bbbbbbbb'), // reads all that was cached before it: no break
  turn('2026-12-14T06:04:00.000Z'),
  end('2026-12-14T06:04:02.000Z', 65_500, 20_000, 'bbbbbbbb'), // the conversation grows by 20,000: not a break, however much it writes
  line('2026-12-14T06:05:00.000Z', 'process-end', { process: 'aaaaaaaa', cause: 'idle-timeout', code: null, signal: null }),
  line('2026-12-14T06:05:01.000Z', 'process-end', { process: 'bbbbbbbb', cause: 'idle-timeout', code: null, signal: null }),
  line('2026-12-14T06:05:02.000Z', 'process-end', { process: 'cccccccc', cause: 'exit', code: 1, signal: null }),
].join('\n') + '\n';

test('the summary counts turns and cache, new processes with their reasons, cache breaks and process ends', () => {
  const s = summarizeTrace(TRACE);
  assert.equal(s.turns, 5);
  assert.equal(s.cacheRead, 210_500);
  assert.equal(s.cacheWrite, 126_000);
  assert.deepEqual(s.newProcesses, [
    { t: '2026-12-14T06:00:00.100Z', process: 'aaaaaaaa', reasons: ['no warm process (context notes: none-kept)'] },
    { t: '2026-12-14T06:02:00.040Z', process: 'bbbbbbbb', reasons: ['config-change (maxTokens, effort)', 'history-prefix-mismatch (first difference at message 4)'] },
  ]);
  assert.deepEqual(s.breaks.map((b) => [b.t, b.tokens]), [['2026-12-14T06:02:09.000Z', 40_500]]);
  assert.deepEqual(s.breaks[0]!.reasons, ['config-change (maxTokens, effort)', 'history-prefix-mismatch (first difference at message 4)', 'new-process']);
  assert.equal(s.tokensLost, 40_500);
  assert.deepEqual(s.ends, { 'idle-timeout': 2, exit: 1 });
  assert.equal(s.malformed, 0);
  assert.equal(s.truncated, false);
});

test('a new process says whether it resumed natively or was rebuilt, and why not; anything not enumerated is left out', () => {
  const text = [
    turn('2026-12-14T06:00:00.000Z'),
    line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa', resume: 'native', resumedMessages: 4 }),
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

test('a native resume says which system prompt it started with, and why the current one; anything not enumerated is left out', () => {
  const text = [
    turn('2026-12-14T06:00:00.000Z'),
    line('2026-12-14T06:00:00.100Z', 'decision', { decision: 'new-process', process: 'aaaaaaaa', resume: 'native', system: 'kept', reminderChars: 40 }),
    turn('2026-12-14T06:01:00.000Z'),
    line('2026-12-14T06:01:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb', resume: 'native', system: 'current', systemMiss: 'reminder-cap' }),
    turn('2026-12-14T06:02:00.000Z'),
    line('2026-12-14T06:02:00.100Z', 'decision', { decision: 'new-process', process: 'cccccccc', resume: 'native', system: 'current', systemMiss: 'Secret Text!' }),
    turn('2026-12-14T06:03:00.000Z'),
    line('2026-12-14T06:03:00.100Z', 'decision', { decision: 'new-process', process: 'dddddddd', resume: 'native', system: 'Secret Text!' }),
    turn('2026-12-14T06:04:00.000Z'),
    line('2026-12-14T06:04:00.100Z', 'decision', { decision: 'new-process', process: 'eeeeeeee', resume: 'rebuilt', nativeMiss: 'none-saved', system: 'current' }),
  ].join('\n') + '\n';
  const s = summarizeTrace(text);
  assert.deepEqual(s.newProcesses.map((p) => p.reasons), [
    ['no warm process (native resume, system prompt kept)'], ['no warm process (native resume, system prompt current: reminder-cap)'],
    ['no warm process (native resume, system prompt current)'], ['no warm process (native resume)'], ['no warm process (rebuilt: none-saved)'],
  ]);
  assert.match(formatTraceSummary(s, 'f'), /aaaaaaaa {2}no warm process \(native resume, system prompt kept\)/);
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
    'Cache: 210,500 tokens read, 126,000 written',
    'Calls: 5 in 5 prompts; tool rounds per prompt: median 0, mean 0.0, most 0',
    'Call time, median / 90th percentile: answer 5 ms / 5 ms (3 calls), new process 5 ms / 5 ms (2 calls)',
    'New processes: 2',
    '  2026-12-14T06:00:00.100Z  aaaaaaaa  no warm process (context notes: none-kept)',
    '  2026-12-14T06:02:00.040Z  bbbbbbbb  config-change (maxTokens, effort); history-prefix-mismatch (first difference at message 4)',
    'Cache breaks (more than 10,000 tokens, and more than 25%, of what the call before had cached were not read): 1, 40,500 tokens not read',
    '  2026-12-14T06:02:09.000Z  40,500 tokens not read (45,000 written)  config-change (maxTokens, effort); history-prefix-mismatch (first difference at message 4); new-process',
    'Process ends: idle-timeout 2, exit 1',
    'API-equivalent cost: not priced on any of the 5 turns (the setting was off, or the trace is from before it)', // the turns have no `priced` field
    '1 line could not be read and was ignored.',
  ].join('\n'));
});

test('a trace without breaks, new processes or ends says so, and long lists are cut with a count', () => {
  const quiet = formatTraceSummary(summarizeTrace(`${turn('2026-12-14T06:00:00.000Z')}\n${end('2026-12-14T06:00:01.000Z', 10, 10)}\n`), 'f');
  assert.match(quiet, /^New processes: 0$/m);
  assert.match(quiet, /^Cache breaks .*: none$/m);
  assert.match(quiet, /^Process ends: none$/m);
  const many = Array.from({ length: 31 }, (_, i) => [turn(`2026-12-14T06:${String(i).padStart(2, '0')}:00.000Z`), end(`2026-12-14T06:${String(i).padStart(2, '0')}:01.000Z`, 0, 30_000)]).flat().join('\n');
  const text = formatTraceSummary(summarizeTrace(many), 'f');
  assert.match(text, /Cache breaks .*: 30, 900,000 tokens not read/); // the first call has nothing before it; each later one read none of the 30,000 before
  assert.match(text, /\.\.\. and 10 more/);
  assert.ok(text.length < 8000, 'fits one print');
});

test('each cache break shows the API\'s cache miss reason when it reported one, and a turn that is not a break does not', () => {
  const trace = [
    turn('2026-12-14T05:59:00.000Z'),
    line('2026-12-14T05:59:03.000Z', 'turn-end', { cacheRead: 100_000, cacheWrite: 0, stopReason: 'stop' }),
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
  assert.match(text, /^  2026-12-14T06:00:05\.000Z  54,000 tokens not read \(60,000 written\)  no warm process: no process end recorded; 57\.0 s since the last call; new-process  \(API cache miss reason: previous_message_not_found\)$/m);
  assert.match(text, /^  2026-12-14T06:02:03\.000Z  105,500 tokens not read \(50,000 written\)  no reason recorded$/m, 'no reported reason adds nothing');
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

// ---- reasons, tool uses, plateaus, the binary's events and cost ----

const OBSERVED = [
  turn('2026-12-16T02:08:23.614Z'),
  line('2026-12-16T02:08:23.615Z', 'turn-end', { stopReason: 'error', cacheRead: 0, cacheWrite: 0, reason: 'binary-missing', phase: 'binary', ms: 4 }),
  turn('2026-12-16T02:09:00.000Z'),
  line('2026-12-16T02:09:01.000Z', 'turn-end', { stopReason: 'error', cacheRead: 0, cacheWrite: 0, reason: 'process-exited', phase: 'stream', code: 129, signal: null }),
  turn('2026-12-16T02:10:00.000Z'),
  line('2026-12-16T02:10:01.000Z', 'turn-end', { stopReason: 'error', cacheRead: 0, cacheWrite: 0, reason: 'api-error', phase: 'stream', apiStatus: 529, apiType: 'overloaded_error' }),
  turn('2026-12-16T02:11:00.000Z'),
  line('2026-12-16T02:11:01.000Z', 'turn-end', { stopReason: 'error', cacheRead: 0, cacheWrite: 0, reason: 'Not enumerated: free text', phase: 'Secret Text!' }),
  line('2026-12-16T02:12:00.000Z', 'tool-use', { process: 'aaaaaaaa', emitted: 3, answered: 2, unmatched: 1, orphans: 0, byId: 2, byArgs: 0, refused: 1 }),
  line('2026-12-16T02:13:00.000Z', 'tool-use', { process: 'aaaaaaaa', emitted: 1, answered: 1, unmatched: 0, orphans: 2, byId: 0, byArgs: 1, refused: 0 }),
  line('2026-12-16T02:14:00.000Z', 'cache-plateau', { process: 'aaaaaaaa', streak: 2, read: 1_000, write: 30_000, newProcess: false, diffIndex: 4, systemChanged: false, toolsChanged: false, messages: 9, checkpoints: [[0, 'aaaaaaaaaaaa']] }),
  line('2026-12-16T02:15:00.000Z', 'cache-plateau', { process: 'bbbbbbbb', streak: 3, read: 2_000, write: 40_000, newProcess: true, diffIndex: -1, systemChanged: true, toolsChanged: true, messages: 10 }),
  line('2026-12-16T02:16:00.000Z', 'process-end', { process: 'aaaaaaaa', cause: 'idle-timeout', code: 0, signal: null, by: 'extension' }),
  line('2026-12-16T02:16:01.000Z', 'process-end', { process: 'bbbbbbbb', cause: 'exit', code: 129, signal: null, by: 'external', impliedSignal: 'SIGHUP' }),
  line('2026-12-16T02:16:02.000Z', 'process-end', { process: 'cccccccc', cause: 'exit', code: 3, signal: null, by: 'self' }),
  line('2026-12-16T02:17:00.000Z', 'binary-lock', { waitMs: 1200, tookOver: true, reason: 'holder-gone', outcome: 'acquired' }),
  line('2026-12-16T02:17:01.000Z', 'binary-lock', { waitMs: 30_000, tookOver: false, outcome: 'timeout' }),
  line('2026-12-16T02:17:02.000Z', 'binary-use', { version: '2.1.348', registered: true, swept: 2 }),
  line('2026-12-16T02:17:03.000Z', 'binary-clean', { removedFolders: 1, removedTrash: 0, sweptRecords: 3 }),
  line('2026-12-16T02:18:00.000Z', 'turn-end', { stopReason: 'stop', cacheRead: 100, cacheWrite: 10, cost: 0.5, priced: true }),
  line('2026-12-16T02:19:00.000Z', 'turn-end', { stopReason: 'stop', cacheRead: 100, cacheWrite: 10, cost: 0.25, priced: true }),
  line('2026-12-16T02:20:00.000Z', 'turn-end', { stopReason: 'stop', cacheRead: 100, cacheWrite: 10, cost: 0, priced: false }),
].join('\n') + '\n';

test('summary: failed turns are counted by reason with their detail, and a reason that is not enumerated is not shown', () => {
  const s = summarizeTrace(OBSERVED);
  assert.deepEqual(s.errors, { 'binary-missing': 1, 'process-exited': 1, 'api-error': 1, '?': 1 });
  assert.deepEqual(s.errorTurns.map((e) => [e.t, e.reason, e.detail]), [
    ['2026-12-16T02:08:23.615Z', 'binary-missing', 'binary'],
    ['2026-12-16T02:09:01.000Z', 'process-exited', 'stream, code 129'],
    ['2026-12-16T02:10:01.000Z', 'api-error', 'stream, status 529, overloaded_error'],
    ['2026-12-16T02:11:01.000Z', '?', ''],
  ]);
  const text = formatTraceSummary(s, 'f');
  assert.match(text, /^Failed turns: 4 \(binary-missing 1, process-exited 1, api-error 1, \? 1\)$/m);
  assert.match(text, /^ {2}2026-12-16T02:08:23\.615Z {2}binary-missing \(binary\)$/m);
  assert.match(text, /^ {2}2026-12-16T02:09:01\.000Z {2}process-exited \(stream, code 129\)$/m);
  assert.match(text, /^ {2}2026-12-16T02:10:01\.000Z {2}api-error \(stream, status 529, overloaded_error\)$/m);
  assert.ok(!text.includes('free text') && !text.includes('Secret'));
});

test('summary: tool uses are totalled across turns, with the unmatched ones, orphans and refused calls', () => {
  const s = summarizeTrace(OBSERVED);
  assert.deepEqual(s.toolUse, { turns: 2, emitted: 4, answered: 3, unmatched: 1, orphans: 2, byId: 2, byArgs: 1, refused: 1 });
  assert.match(formatTraceSummary(s, 'f'), /^Tool uses: 4 emitted, 3 answered \(3 matched: 2 by id, 1 by name and arguments\), 1 unmatched, 2 orphan results, 1 refused$/m);
});

test('summary: cache plateaus are counted and listed with the first differing message and what changed', () => {
  const s = summarizeTrace(OBSERVED);
  assert.deepEqual(s.plateaus.map((p) => [p.t, p.streak, p.read, p.write, p.diffIndex, p.newProcess, p.systemChanged, p.toolsChanged]), [
    ['2026-12-16T02:14:00.000Z', 2, 1_000, 30_000, 4, false, false, false],
    ['2026-12-16T02:15:00.000Z', 3, 2_000, 40_000, -1, true, true, true],
  ]);
  const text = formatTraceSummary(s, 'f');
  assert.match(text, /^Cache plateaus \(2 or more turns in a row mostly writing the cache\): 2, longest 3 turns$/m);
  assert.match(text, /^ {2}2026-12-16T02:14:00\.000Z {2}turn 2 {2}1,000 read, 30,000 written {2}first difference at message 4$/m);
  assert.match(text, /^ {2}2026-12-16T02:15:00\.000Z {2}turn 3 {2}2,000 read, 40,000 written {2}new process; system prompt changed; tools changed$/m);
});

test('summary: process ends say who ended them, the binary\'s events are totalled and the cost is summed', () => {
  const s = summarizeTrace(OBSERVED);
  assert.deepEqual(s.endedBy, { extension: 1, external: 1, self: 1 });
  assert.deepEqual(s.binary, { lockWaits: 2, tookOver: 1, timedOut: 1, longestWaitMs: 30_000, usesRegistered: 1, recordsSwept: 5, foldersRemoved: 1 });
  assert.deepEqual(s.cost, { total: 0.75, pricedTurns: 2, unpricedTurns: 1 });
  const text = formatTraceSummary(s, 'f');
  assert.match(text, /^Process ends: idle-timeout 1, exit 2$/m);
  assert.match(text, /^Ended by: extension 1, external 1, self 1$/m);
  assert.deepEqual(s.externalEnds, [{ t: '2026-12-16T02:16:01.000Z', process: 'bbbbbbbb', code: 129, signal: undefined, impliedSignal: 'SIGHUP' }]);
  assert.match(text, /^ {2}2026-12-16T02:16:01\.000Z {2}bbbbbbbb {2}ended from outside: exit 129 \(SIGHUP\)$/m);
  assert.match(text, /^Binary: 2 lock waits \(1 taken over, 1 timed out, longest 30\.0 s\), 1 use registered, 5 dead records swept, 1 folder removed$/m);
  assert.match(text, /^API-equivalent cost: \$0\.75 over 2 turns \(1 not priced\)$/m);
});

test('summary: a trace with none of the new events shows none of the new lines, and the old events read as before', () => {
  const text = formatTraceSummary(summarizeTrace(TRACE), 'f');
  for (const heading of ['Failed turns', 'Tool uses', 'Cache plateaus', 'Ended by', 'Binary:', 'Reminders', 'Process start']) assert.ok(!text.includes(heading), heading);
  assert.match(text, /^API-equivalent cost: not priced on any of the 5 turns/m, 'turns with no priced field are said to be unpriced');
});

// ---- trace-summary-gaps: reminders, unpriced turns, why a skip could not continue, how long a process takes to start ----

test('summary: the reminders sent are counted with their total size and the largest with its time; decisions without one add nothing', () => {
  const text = [
    turn('2026-12-16T03:24:00.000Z'),
    line('2026-12-16T03:24:47.000Z', 'decision', { decision: 'continued-user-input', process: 'aaaaaaaa', messages: 1, reminderChars: 48_213 }),
    turn('2026-12-16T04:00:00.000Z'),
    line('2026-12-16T04:00:01.000Z', 'decision', { decision: 'continued-user-input', process: 'aaaaaaaa', messages: 1, reminderChars: 0 }),
    turn('2026-12-16T05:00:00.000Z'),
    line('2026-12-16T05:00:01.000Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb', resume: 'native', system: 'kept', reminderChars: 1_000 }),
    turn('2026-12-16T17:08:00.000Z'),
    line('2026-12-16T17:08:26.000Z', 'decision', { decision: 'continued-tool-results', process: 'bbbbbbbb', results: 2, userMessages: 1, reminderChars: 48_213 }),
    turn('2026-12-16T18:00:00.000Z'),
    line('2026-12-16T18:00:01.000Z', 'decision', { decision: 'continued-user-input', process: 'bbbbbbbb', messages: 1, reminderChars: 'Secret Text!' }),
    line('2026-12-16T18:00:02.000Z', 'decision', { decision: 'continued-user-input', process: 'bbbbbbbb', messages: 1 }),
  ].join('\n') + '\n';
  const s = summarizeTrace(text);
  assert.deepEqual(s.reminders, { count: 3, chars: 97_426, largest: { t: '2026-12-16T03:24:47.000Z', chars: 48_213 } });
  assert.match(formatTraceSummary(s, 'f'), /^Reminders: 3 sent, 97,426 characters in all, the largest 48,213 characters at 2026-12-16T03:24:47\.000Z$/m);
  const one = formatTraceSummary(summarizeTrace(`${turn('2026-12-16T03:24:00.000Z')}\n${line('2026-12-16T03:24:47.000Z', 'decision', { decision: 'continued-user-input', reminderChars: 40 })}\n`), 'f');
  assert.match(one, /^Reminders: 1 sent, 40 characters in all, the largest 40 characters at 2026-12-16T03:24:47\.000Z$/m);
  assert.ok(!formatTraceSummary(s, 'f').includes('Secret'));
  const none = summarizeTrace(TRACE);
  assert.equal(none.reminders.count, 0);
  assert.ok(!formatTraceSummary(none, 'f').includes('Reminders'));
});

test('summary: turns that ended with no priced field are counted as not priced, and the cost line says so; failed turns are not counted', () => {
  const unpriced = Array.from({ length: 3 }, (_, i) => [turn(`2026-12-16T06:0${i}:00.000Z`), end(`2026-12-16T06:0${i}:05.000Z`, 10, 10)]).flat();
  const failed = [turn('2026-12-16T06:09:00.000Z'), line('2026-12-16T06:09:01.000Z', 'turn-end', { stopReason: 'error', cacheRead: 0, cacheWrite: 0, reason: 'binary-missing' })];
  const none = summarizeTrace([...unpriced, ...failed].join('\n') + '\n');
  assert.deepEqual(none.cost, { total: 0, pricedTurns: 0, unpricedTurns: 3 });
  assert.match(formatTraceSummary(none, 'f'), /^API-equivalent cost: not priced on any of the 3 turns \(the setting was off, or the trace is from before it\)$/m);
  const mixed = summarizeTrace([...unpriced, turn('2026-12-16T06:10:00.000Z'),
    line('2026-12-16T06:10:05.000Z', 'turn-end', { stopReason: 'stop', cacheRead: 1, cacheWrite: 1, cost: 1.5, priced: true })].join('\n') + '\n');
  assert.deepEqual(mixed.cost, { total: 1.5, pricedTurns: 1, unpricedTurns: 3 });
  assert.match(formatTraceSummary(mixed, 'f'), /^API-equivalent cost: \$1\.5 over 1 turn \(3 not priced\)$/m);
  const one = summarizeTrace(`${turn('2026-12-16T06:00:00.000Z')}\n${end('2026-12-16T06:00:05.000Z', 10, 10)}\n`);
  assert.match(formatTraceSummary(one, 'f'), /^API-equivalent cost: not priced on any of the 1 turn \(/m);
});

test('summary: a new-input-not-continuable skip shows the tool results awaited and how many of the new ones matched; counts that are not numbers are left out', () => {
  const skip = (fields: Record<string, unknown>) => line('2026-12-16T07:00:00.020Z', 'skip', { process: 'aaaaaaaa', reason: 'new-input-not-continuable', ...fields });
  const text = [
    turn('2026-12-16T07:00:00.000Z'), skip({ roles: ['toolResult', 'user'], awaiting: 2, matched: 1, unmatched: 0 }),
    line('2026-12-16T07:00:00.100Z', 'decision', { decision: 'new-process', process: 'bbbbbbbb' }),
    turn('2026-12-16T07:01:00.000Z'), skip({ roles: ['toolResult'], awaiting: 0, matched: 0, unmatched: 1 }),
    line('2026-12-16T07:01:00.100Z', 'decision', { decision: 'new-process', process: 'cccccccc' }),
    turn('2026-12-16T07:02:00.000Z'), skip({ roles: ['user'], awaiting: 'Secret Text!', matched: null }),
    line('2026-12-16T07:02:00.100Z', 'decision', { decision: 'new-process', process: 'dddddddd' }),
    turn('2026-12-16T07:03:00.000Z'), skip({ roles: ['user'] }), // a trace from before the counts
    line('2026-12-16T07:03:00.100Z', 'decision', { decision: 'new-process', process: 'eeeeeeee' }),
  ].join('\n') + '\n';
  const s = summarizeTrace(text);
  assert.deepEqual(s.newProcesses.map((p) => p.reasons), [
    ['new-input-not-continuable (toolResult, user; awaiting 2 tool results, 1 matched, 0 not)'],
    ['new-input-not-continuable (toolResult; awaiting 0 tool results, 0 matched, 1 not)'],
    ['new-input-not-continuable (user)'],
    ['new-input-not-continuable (user)'],
  ]);
  assert.match(formatTraceSummary(s, 'f'), /bbbbbbbb {2}new-input-not-continuable \(toolResult, user; awaiting 2 tool results, 1 matched, 0 not\)$/m);
  assert.ok(!formatTraceSummary(s, 'f').includes('Secret'));
});

test('summary: the median and the slowest process start are shown, from the new processes that were timed; a trace without them says nothing', () => {
  const start = (n: number, readyMs: unknown) => [turn(`2026-12-16T08:0${n}:00.000Z`),
    line(`2026-12-16T08:0${n}:01.000Z`, 'decision', { decision: 'new-process', process: `process${n}`, resume: 'rebuilt', ...(readyMs === undefined ? {} : { readyMs }) })];
  const s = summarizeTrace([...start(0, 1200), ...start(1, 4500), ...start(2, 800), ...start(3, undefined), ...start(4, 'Secret Text!')].join('\n') + '\n');
  assert.deepEqual(s.starts, { count: 3, medianMs: 1200, slowest: { t: '2026-12-16T08:01:01.000Z', process: 'process1', ms: 4500 } });
  assert.match(formatTraceSummary(s, 'f'), /^Process start \(spawn to ready\), 3 timed: median 1\.2 s, slowest 4\.5 s \(process1 at 2026-12-16T08:01:01\.000Z\)$/m);
  const even = summarizeTrace([...start(0, 1000), ...start(1, 2000)].join('\n') + '\n');
  assert.equal(even.starts.medianMs, 1500);
  const none = summarizeTrace(TRACE);
  assert.equal(none.starts.count, 0);
  assert.ok(!formatTraceSummary(none, 'f').includes('Process start'));
});

test('summary: the plan used is the last figures a turn carried, per window, and the line is absent when no turn has any', () => {
  const ended = (i: number, fields: Record<string, unknown>) => [turn(`2026-12-16T08:0${i}:00.000Z`),
    line(`2026-12-16T08:0${i}:05.000Z`, 'turn-end', { stopReason: 'stop', cacheRead: 1, cacheWrite: 1, ...fields })];
  const s = summarizeTrace([...ended(1, { fiveHourPercent: 42, weekPercent: 10 }), ...ended(2, { fiveHourPercent: 50 }), ...ended(3, {})].join('\n') + '\n');
  assert.deepEqual(s.plan, { fiveHourPercent: 50, weekPercent: 10 });
  assert.match(formatTraceSummary(s, 'f'), /^Plan used at the last report: 5 hours 50%, week 10%$/m);
  const week = summarizeTrace(ended(1, { weekPercent: 12.5 }).join('\n') + '\n');
  assert.match(formatTraceSummary(week, 'f'), /^Plan used at the last report: week 12\.5%$/m);
  const wrong = summarizeTrace(ended(1, { fiveHourPercent: 'lots', weekPercent: null }).join('\n') + '\n');
  assert.deepEqual(wrong.plan, {});
  assert.ok(!formatTraceSummary(wrong, 'f').includes('Plan used'));
  assert.ok(!formatTraceSummary(summarizeTrace(TRACE), 'f').includes('Plan used'));
});
