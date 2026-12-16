// The pure helpers behind the trace's reasons, tool-use accounting and cache plateaus (src/provider/observe.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  apiFailure, CacheWatch, checkpoints, classifyFailure, dominatedByWrites, endedBy, failure, firstDifference, impliedSignal, PLATEAU_CHECKPOINTS,
  PLATEAU_MIN_WRITE, PLATEAU_READ_SHARE, PLATEAU_STREAK, reasoned, toolUseAccounting,
} from '../../src/provider/observe.ts';

test('the plateau thresholds are constants: 2 turns, under half read, over 20,000 written', () => {
  assert.deepEqual([PLATEAU_STREAK, PLATEAU_READ_SHARE, PLATEAU_MIN_WRITE], [2, 0.5, 20_000]);
  assert.equal(dominatedByWrites(1_000, 30_000), true);
  assert.equal(dominatedByWrites(0, 20_000), false, 'exactly the minimum is not over it');
  assert.equal(dominatedByWrites(0, 20_001), true);
  assert.equal(dominatedByWrites(30_000, 30_000), false, 'half read is not under half');
  assert.equal(dominatedByWrites(29_999, 30_001), true);
});

test('a reason is attached to the error without touching its message, and the first reason stays', () => {
  const error = failure('api-error', 'claude: the text', { apiStatus: 529 });
  assert.equal(error.message, 'claude: the text');
  assert.deepEqual(Object.keys(error), [], 'nothing enumerable is added');
  assert.equal(reasoned(error, 'other'), error);
  assert.deepEqual(classifyFailure(error, { aborted: false, stage: 'stream' }), { reason: 'api-error', phase: 'stream', apiStatus: 529 });
});

test('a failure is classified by, in order: abort, a start that failed, the reason given, a process that exited, a system error, the stage', () => {
  const exited = { exit: { code: 129, signal: null } };
  assert.deepEqual(classifyFailure(failure('api-error', 'x'), { aborted: true, stage: 'stream', proc: exited }), { reason: 'aborted', phase: 'stream' });
  assert.deepEqual(classifyFailure(new Error('x'), { aborted: false, stage: 'spawn', proc: { spawnError: 'EACCES', exit: { code: null, signal: 'EACCES' } } }),
    { reason: 'spawn-failed', phase: 'spawn', code: 'EACCES' });
  assert.deepEqual(classifyFailure(failure('process-exited', 'x'), { aborted: false, stage: 'stream', proc: exited }), { reason: 'process-exited', phase: 'stream', code: 129 });
  assert.deepEqual(classifyFailure(failure('process-exited', 'x'), { aborted: false, stage: 'stream', proc: { exit: { code: null, signal: 'SIGHUP' } } }), { reason: 'process-exited', phase: 'stream', signal: 'SIGHUP' });
  assert.deepEqual(classifyFailure(new Error('x'), { aborted: false, stage: 'stream', proc: exited }), { reason: 'process-exited', phase: 'stream', code: 129 });
  assert.deepEqual(classifyFailure(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }), { aborted: false, stage: 'stream' }), { reason: 'timeout', phase: 'stream', code: 'ETIMEDOUT' });
  assert.deepEqual(classifyFailure(Object.assign(new Error('x'), { code: 'EPIPE' }), { aborted: false, stage: 'stream' }), { reason: 'system-error', phase: 'stream', code: 'EPIPE' });
  assert.deepEqual(classifyFailure(Object.assign(new Error('x'), { name: 'TimeoutError' }), { aborted: false, stage: 'stream' }), { reason: 'timeout', phase: 'stream' });
  const stages = { setup: 'setup-failed', 'extra-usage': 'extra-usage-stopped', continue: 'continue-failed', binary: 'binary-unavailable', spawn: 'start-failed', stream: 'unclassified' } as const;
  for (const [stage, reason] of Object.entries(stages)) assert.deepEqual(classifyFailure(new Error('x'), { aborted: false, stage: stage as keyof typeof stages }), { reason, phase: stage });
  assert.deepEqual(classifyFailure(undefined, { aborted: false, stage: 'stream' }), { reason: 'unclassified', phase: 'stream' });
});

test('a reason, a code, a signal or an API type that is not an enumerated word is dropped, never recorded', () => {
  assert.equal(classifyFailure(failure('Secret Reason!', 'x'), { aborted: false, stage: 'binary' }).reason, 'binary-unavailable');
  assert.deepEqual(classifyFailure(failure('api-error', 'x', { apiType: 'Free text', apiStatus: 1.5 }), { aborted: false, stage: 'stream' }), { reason: 'api-error', phase: 'stream' });
  assert.deepEqual(classifyFailure(new Error('x'), { aborted: false, stage: 'stream', proc: { exit: { code: null, signal: 'a free text signal' } } }), { reason: 'process-exited', phase: 'stream' });
  assert.deepEqual(classifyFailure(Object.assign(new Error('x'), { code: '/home/me/secret' }), { aborted: false, stage: 'stream' }), { reason: 'unclassified', phase: 'stream' });
});

test('an error result is an API error with its status and type, a timeout, or the result\'s own subtype; only enumerated values come out', () => {
  assert.deepEqual(apiFailure({}, 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), { reason: 'api-error', detail: { apiStatus: 529, apiType: 'overloaded_error' } });
  assert.deepEqual(apiFailure({ api_error_status: 429 }, 'rate limited'), { reason: 'api-error', detail: { apiStatus: 429 } });
  assert.deepEqual(apiFailure({ subtype: 'error_during_execution' }, 'boom'), { reason: 'api-error', detail: { apiType: 'error_during_execution' } });
  assert.deepEqual(apiFailure({ subtype: 'success' }, 'boom'), { reason: 'api-error', detail: {} }, 'success is no type');
  assert.equal(apiFailure({}, 'Request timed out').reason, 'timeout');
  assert.equal(apiFailure({}, 'ETIMEDOUT: timeout').reason, 'timeout');
  assert.equal(apiFailure({}, 'API Error: 504 gateway').reason, 'timeout');
  assert.deepEqual(apiFailure({ api_error_status: 99_999, subtype: 'Not A Word' }, ''), { reason: 'api-error', detail: {} });
});

test('exit codes of 128 and more are the signal a shell reports (129 is SIGHUP); who ended a process follows from its cause, signal and code', () => {
  assert.equal(impliedSignal(129), 'SIGHUP');
  assert.equal(impliedSignal(143), 'SIGTERM');
  assert.equal(impliedSignal(137), 'SIGKILL');
  for (const code of [0, 1, 3, 128, 500, null, undefined]) assert.equal(impliedSignal(code), undefined, String(code));
  assert.equal(endedBy('idle-timeout', { code: 0, signal: null }), 'extension');
  assert.equal(endedBy('abort', { code: null, signal: 'SIGKILL' }), 'extension', 'a kill the extension made is its own');
  assert.equal(endedBy(undefined, { code: 129, signal: null }), 'external');
  assert.equal(endedBy(undefined, { code: null, signal: 'SIGHUP' }), 'external');
  assert.equal(endedBy(undefined, { code: 3, signal: null }), 'self');
  assert.equal(endedBy(undefined, { code: 0, signal: null }), 'self');
  assert.equal(endedBy(undefined, { code: null, signal: 'ENOENT' }), 'self', 'a start that failed is not a signal');
  assert.equal(endedBy(undefined, undefined), 'self');
});

test('tool-use accounting reads the last answer\'s calls against the results after it, by normalized id', () => {
  const call = (id: string) => ({ type: 'toolCall', id, name: 'n', arguments: {} });
  const answer = (...ids: string[]) => ({ role: 'assistant', content: [{ type: 'text', text: 'x' }, ...ids.map(call)] }) as any;
  const result = (id: string) => ({ role: 'toolResult', toolCallId: id, toolName: 'n', content: [], isError: false }) as any;
  const user = { role: 'user', content: 'hi' } as any;
  assert.equal(toolUseAccounting([user]), undefined, 'no answer');
  assert.equal(toolUseAccounting([user, { role: 'assistant', content: [{ type: 'text', text: 'x' }] } as any, user]), undefined, 'the last answer called nothing');
  assert.deepEqual(toolUseAccounting([user, answer('a', 'b'), result('a'), result('b')]), { emitted: 2, answered: 2, unmatched: 0, orphans: 0 });
  assert.deepEqual(toolUseAccounting([user, answer('a', 'b'), result('a')]), { emitted: 2, answered: 1, unmatched: 1, orphans: 0 });
  assert.deepEqual(toolUseAccounting([user, answer('a'), result('a'), result('zz')]), { emitted: 1, answered: 1, unmatched: 0, orphans: 1 });
  assert.deepEqual(toolUseAccounting([user, answer('a|1'), result('a|1')]), { emitted: 1, answered: 1, unmatched: 0, orphans: 0 }, 'ids that need normalizing match');
  assert.deepEqual(toolUseAccounting([user, answer('old'), result('old'), answer('new'), result('old')]), { emitted: 1, answered: 0, unmatched: 1, orphans: 1 }, 'only the last answer counts');
  assert.deepEqual(toolUseAccounting([user, answer('a', 'a'), result('a')]), { emitted: 1, answered: 1, unmatched: 0, orphans: 0 }, 'a repeated id is one call');
});

test('checkpoints are cumulative hashes at spaced messages and at the last one: equal up to a change, different after it', () => {
  const fps = Array.from({ length: 20 }, (_, i) => `message ${i}`);
  const a = checkpoints(fps);
  assert.deepEqual(a.map(([i]) => i), [0, 8, 16, 19]);
  for (const [, hash] of a) assert.match(hash, /^[0-9a-f]{12}$/);
  assert.deepEqual(checkpoints(fps), a, 'deterministic');
  const changed = checkpoints(fps.map((fp, i) => i === 10 ? 'other' : fp));
  assert.deepEqual(changed.map(([, h], k) => h === a[k]![1]), [true, true, false, false], 'the change at message 10 shows from checkpoint 16 on');
  assert.ok(!JSON.stringify(a).includes('message'), 'hashes only');
  assert.deepEqual(checkpoints([]), []);
  assert.deepEqual(checkpoints(['x']).map(([i]) => i), [0]);
  assert.ok(checkpoints(Array.from({ length: 5_000 }, (_, i) => String(i))).length <= PLATEAU_CHECKPOINTS + 1, 'a long conversation keeps few checkpoints');
});

test('the first difference between two histories: -1 when the new one only adds, the index otherwise, the length when it was cut', () => {
  assert.equal(firstDifference(['a', 'b'], ['a', 'b', 'c']), -1);
  assert.equal(firstDifference(['a', 'b'], ['a', 'b']), -1);
  assert.equal(firstDifference(['a', 'b'], ['a', 'x', 'c']), 1);
  assert.equal(firstDifference(['a', 'b', 'c'], ['a', 'b']), 2);
  assert.equal(firstDifference([], ['a']), -1);
});

test('the watch counts turns in a row that mostly wrote the cache, per session, ignoring turns that moved no cache', () => {
  const watch = new CacheWatch();
  const shape = (process: string, seen: string[] = ['a']) => ({ seen, systemKeys: ['s'], systemHash: 'h1', toolsHash: 't1', process });
  assert.deepEqual(watch.end('s1', 100, 30_000, shape('p1')), { streak: 1, newProcess: false });
  assert.deepEqual(watch.end('other', 100, 30_000, shape('p9')), { streak: 1, newProcess: false }, 'another session counts apart');
  assert.deepEqual(watch.end('s1', 0, 0, shape('p1')), { streak: 1, newProcess: false }, 'a failed turn moves nothing');
  assert.deepEqual(watch.end('s1', 100, 30_000, shape('p2')), { streak: 2, newProcess: true });
  assert.deepEqual(watch.end('s1', 100, 30_000, shape('p2')), { streak: 3, newProcess: false });
  assert.deepEqual(watch.end('s1', 60_000, 500, shape('p2')), { streak: 0, newProcess: false }, 'a turn that read the cache ends it');
  assert.deepEqual(watch.end('s1', 100, 30_000, shape('p2')), { streak: 1, newProcess: false });
});

test('the watch tells how a turn differs from the session\'s last: history, system messages, system prompt and tools', () => {
  const watch = new CacheWatch();
  const now = { fps: ['a', 'b', 'c'], systemKeys: ['s1'], systemHash: 'h1', toolsHash: 't1' };
  assert.deepEqual(watch.drift('s', now), { diffIndex: -1, systemDiff: -1, systemChanged: false, toolsChanged: false }, 'nothing before it');
  watch.end('s', 0, 10, { seen: ['a', 'b', 'c', 'answer'], systemKeys: ['s1'], systemHash: 'h1', toolsHash: 't1' });
  assert.deepEqual(watch.drift('s', { ...now, fps: ['a', 'b', 'c', 'answer', 'd'] }), { diffIndex: -1, systemDiff: -1, systemChanged: false, toolsChanged: false });
  assert.deepEqual(watch.drift('s', { fps: ['a', 'X', 'c', 'answer'], systemKeys: ['s1', 'new'], systemHash: 'h2', toolsHash: 't2' }), { diffIndex: 1, systemDiff: -1, systemChanged: true, toolsChanged: true });
  assert.deepEqual(watch.drift('s', { ...now, systemKeys: ['changed'], fps: ['a'] }), { diffIndex: 1, systemDiff: 0, systemChanged: false, toolsChanged: false }, 'a history that was cut');
  assert.deepEqual(watch.drift('another', now), { diffIndex: -1, systemDiff: -1, systemChanged: false, toolsChanged: false });
});

test('the watch forgets the oldest sessions past its limit', () => {
  const watch = new CacheWatch();
  for (let i = 0; i < 40; i++) watch.end(`s${i}`, 0, 30_000, { seen: [], systemKeys: [], systemHash: '', toolsHash: '', process: 'p' });
  assert.equal(watch.end('s0', 0, 30_000, { seen: [], systemKeys: [], systemHash: '', toolsHash: '', process: 'p' }).streak, 1, 's0 was forgotten and starts again');
  assert.equal(watch.end('s39', 0, 30_000, { seen: [], systemKeys: [], systemHash: '', toolsHash: '', process: 'p' }).streak, 2);
});
