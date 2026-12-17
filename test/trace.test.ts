// The trace's files and their names, through the public interface of the trace module.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { dataPaths } from '../src/env.ts';
import { openTrace } from '../src/trace.ts';
import { assertMode } from './fixtures/platform.ts';
import { scratch } from './fixtures/scratch.ts';

test('the trace file is named after the sanitized session id, or no-session, in a 0700 folder with 0600 files', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const trace = openTrace(paths, () => ({ claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k', trace: true }));
  trace.at('2026-12-14T06-23_abc')('turn', { messages: 1 });
  trace.at('../../evil/..\\x')('turn', {});
  trace.at(undefined)('turn', {});
  const names = readdirSync(paths.traceDir).sort();
  assert.equal(names.length, 3);
  assert.deepEqual(names.filter((n) => !n.startsWith('.._.._evil_.._x-')), ['2026-12-14T06-23_abc.jsonl', 'no-session.jsonl'], 'a safe id keeps its plain name');
  assert.match(names.find((n) => n.startsWith('.._.._evil_.._x-'))!, /^\.\._\.\._evil_\.\._x-[0-9a-f]{12}\.jsonl$/);
  assertMode(paths.traceDir, 0o700);
  assertMode(join(paths.traceDir, 'no-session.jsonl'), 0o600);
  const [line] = readFileSync(join(paths.traceDir, '2026-12-14T06-23_abc.jsonl'), 'utf8').trim().split('\n');
  const { t, ...event } = JSON.parse(line!);
  assert.equal(new Date(t).toISOString(), t);
  assert.deepEqual(event, { event: 'turn', messages: 1 });
});

test('with the trace off nothing is written, and short hashes are 12 hex characters of a sha256', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const trace = openTrace(paths, () => ({ claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k' }), {});
  trace.at('s')('turn', {});
  assert.equal(existsSync(paths.traceDir), false);
  assert.match(trace.hash('anything'), /^[0-9a-f]{12}$/);
  assert.equal(trace.hash('a'), trace.hash('a'));
  assert.notEqual(trace.hash('a'), trace.hash('b'));
});

test('an environment with PI_PROVIDER_CLAUDE_TRACE=1 turns it on whatever the setting says', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const off = () => ({ claudeCodeContext: false, extraUsage: 'ask' as const, webTools: true, contextWindow: '400k' as const, trace: false });
  openTrace(paths, off, { PI_PROVIDER_CLAUDE_TRACE: '0' }).at('s')('turn', {});
  assert.equal(existsSync(paths.traceDir), false);
  openTrace(paths, off, { PI_PROVIDER_CLAUDE_TRACE: '1' }).at('s')('turn', {});
  assert.equal(existsSync(join(paths.traceDir, 's.jsonl')), true);
});

test('R3-005: ids that sanitize to the same name, or are too long, get different files; safe ids keep their plain name', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const trace = openTrace(paths, () => ({ claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k', trace: true }));
  const long = 'x'.repeat(130);
  const ids = ['a_b', 'a/b', 'a\\b', 'a b', 'no-session', long, `${long}y`];
  for (const id of ids) trace.at(id)('turn', { id });
  trace.at(undefined)('turn', { id: 'none' });
  const names = readdirSync(paths.traceDir);
  assert.equal(names.length, ids.length + 1, 'every id has a file of its own');
  assert.ok(names.includes('a_b.jsonl'), 'a safe id keeps its plain name');
  for (const name of names) assert.ok(name.length <= 120, 'a short name');
  for (const id of ids) {
    const lines = names.flatMap((n) => readFileSync(join(paths.traceDir, n), 'utf8').trim().split('\n')).filter((l) => JSON.parse(l).id === id);
    assert.equal(lines.length, 1, `one event for ${id.slice(0, 12)}`);
  }
  assert.equal(JSON.parse(readFileSync(join(paths.traceDir, 'no-session.jsonl'), 'utf8')).id, 'none', 'only no session goes to no-session.jsonl');
});

// ---- T2: retention and size.

const ON = () => ({ claudeCodeContext: false, extraUsage: 'ask' as const, webTools: true, contextWindow: '400k' as const, trace: true });
const DAY = 24 * 3600_000;
const events = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

/** A trace file last written `ageMs` before `now`. */
function oldFile(paths: ReturnType<typeof dataPaths>, name: string, ageMs: number, now = Date.now()) {
  mkdirSync(paths.traceDir, { recursive: true });
  const file = join(paths.traceDir, name);
  writeFileSync(file, '{"event":"turn"}\n');
  utimesSync(file, new Date(now - ageMs), new Date(now - ageMs));
  return file;
}

test('S5: opening the trace deletes files not written for more than 7 days, by mtime, and keeps the others', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const old = oldFile(paths, 'old.jsonl', 7 * DAY + 60_000);
  const edge = oldFile(paths, 'recent.jsonl', 7 * DAY - 3600_000);
  const fresh = oldFile(paths, 'fresh.jsonl', 1000);
  openTrace(paths, () => ({ claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k' }), {});
  assert.deepEqual([existsSync(old), existsSync(edge), existsSync(fresh)], [false, true, true], 'also with the trace off, which writes nothing');
  assert.deepEqual(readdirSync(paths.traceDir).sort(), ['fresh.jsonl', 'recent.jsonl']);
});

test('S5: a write sweeps again once an hour has passed, not before', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  let now = Date.now();
  const trace = openTrace(paths, ON, {}, { now: () => now });
  const aging = oldFile(paths, 'aging.jsonl', 7 * DAY - 1000, now);
  now += 30 * 60_000; // half an hour later it is over 7 days old, but the sweep is not due
  trace.at('s')('turn', {});
  assert.equal(existsSync(aging), true, 'no sweep within the hour');
  now += 31 * 60_000;
  trace.at('s')('turn', {});
  assert.equal(existsSync(aging), false, 'swept on the first write after an hour');
  assert.equal(events(join(paths.traceDir, 's.jsonl')).length, 2, 'the writes themselves were kept');
});

test('S5: the age limit is an option, and a file the sweep cannot delete does not stop a write', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const old = oldFile(paths, 'old.jsonl', 2000);
  mkdirSync(join(paths.traceDir, 'dir.jsonl'));
  const trace = openTrace(paths, ON, {}, { maxAgeMs: 1000 });
  assert.equal(existsSync(old), false);
  trace.at('s')('turn', {});
  assert.equal(events(join(paths.traceDir, 's.jsonl')).length, 1);
});

test('S5: a file stops growing past its size limit with one final truncated event, and later events are dropped, also after a restart', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const file = join(paths.traceDir, 's.jsonl');
  const trace = openTrace(paths, ON, {}, { maxBytes: 400 });
  for (let i = 0; i < 20; i++) trace.at('s')('turn', { i, pad: 'x'.repeat(40) });
  const written = events(file);
  assert.equal(written.filter((e) => e.event === 'truncated').length, 1);
  assert.equal(written.at(-1).event, 'truncated', 'the last event says it was cut');
  assert.equal(written.at(-1).maxBytes, 400);
  const turns = written.filter((e) => e.event === 'turn').length;
  assert.ok(turns >= 3 && turns < 20, `some events were kept and later ones dropped (${turns})`);
  assert.ok(statSync(file).size < 400 + 200, 'it stopped near the limit');
  const size = statSync(file).size;
  trace.at('s')('turn-end', {});
  openTrace(paths, ON, {}, { maxBytes: 400 }).at('s')('turn', {});
  assert.equal(statSync(file).size, size, 'nothing more after the cut, from this or a later process');
  trace.at('other')('turn', {});
  assert.equal(events(join(paths.traceDir, 'other.jsonl')).length, 1, 'other sessions keep their own files');
});

test('S5: the default limits are 7 days and 5 MB', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const kept = oldFile(paths, 'kept.jsonl', 7 * DAY - 3600_000);
  const dropped = oldFile(paths, 'dropped.jsonl', 7 * DAY + 3600_000);
  const trace = openTrace(paths, ON, {});
  assert.deepEqual([existsSync(kept), existsSync(dropped)], [true, false]);
  const file = join(paths.traceDir, 'big.jsonl');
  writeFileSync(file, 'x'.repeat(5 * 1024 * 1024 - 10) + '\n');
  trace.at('big')('turn', { n: 1 });
  trace.at('big')('turn', { n: 2 });
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.deepEqual(lines.slice(1).map((l) => JSON.parse(l).event), ['turn', 'truncated'], 'the event that fits is kept, then the cut is marked');
});
