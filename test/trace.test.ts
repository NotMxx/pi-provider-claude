// The trace's files and their names, through the public interface of the trace module.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { dataPaths } from '../src/env.ts';
import { openTrace } from '../src/trace.ts';
import { scratch } from './fixtures/scratch.ts';

test('the trace file is named after the sanitized session id, or no-session, in a 0700 folder with 0600 files', () => {
  const paths = dataPaths(join(scratch('ppc-trace-'), 'data'));
  const trace = openTrace(paths, () => ({ claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k', trace: true }));
  trace.at('2026-12-14T06-23_abc')('turn', { messages: 1 });
  trace.at('../../evil/..\\x')('turn', {});
  trace.at(undefined)('turn', {});
  assert.deepEqual(readdirSync(paths.traceDir).sort(), ['.._.._evil_.._x.jsonl', '2026-12-14T06-23_abc.jsonl', 'no-session.jsonl'].sort());
  assert.equal(statSync(paths.traceDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(paths.traceDir, 'no-session.jsonl')).mode & 0o777, 0o600);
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
