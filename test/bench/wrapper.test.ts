// The `claude` wrapper (bench/wrapper.ts): one log line per start, flag names only, written with a single printf so that
// concurrent starts cannot interleave. The wrapper is a POSIX shell script and the benchmark runs on Linux only, so these skip on Windows.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptTest as test } from '../fixtures/platform.ts';
import { promisify } from 'node:util';
import { countProcesses } from '../../bench/metrics.ts';
import { wrapperScript } from '../../bench/wrapper.ts';

const exec = promisify(execFile);

/** A wrapper around a fake `claude` that prints its arguments and the API URL it was given, in a new folder. */
function setup(): { dir: string; wrapper: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ppc-bench-wrapper-'));
  const binary = join(dir, 'claude-real');
  const log = join(dir, 'starts.log');
  const wrapper = join(dir, 'claude');
  writeFileSync(binary, '#!/bin/sh\nprintf "real %s url=%s\\n" "$*" "$ANTHROPIC_BASE_URL"\n');
  writeFileSync(wrapper, wrapperScript(binary, 'http://127.0.0.1:1234', log));
  chmodSync(binary, 0o700);
  chmodSync(wrapper, 0o700);
  return { dir, wrapper, log };
}

test('the wrapper writes one tab-separated line per start: the time, the first word, the flag names without their values', () => {
  const { dir, wrapper, log } = setup();
  try {
    const out = execFileSync(wrapper, ['-p', '--model=secret-model', '--resume', 'sess-secret', '--verbose'], { encoding: 'utf8' });
    assert.equal(out, 'real -p --model=secret-model --resume sess-secret --verbose url=http://127.0.0.1:1234\n', 'the real binary gets every argument and the scripted API');
    execFileSync(wrapper, ['auth', 'status'], { encoding: 'utf8' });
    execFileSync(wrapper, ['--version'], { encoding: 'utf8' });
    const lines = readFileSync(log, 'utf8').split('\n');
    assert.equal(lines.pop(), '');
    assert.equal(lines.length, 3);
    const [ns, flags] = lines[0]!.split('\t');
    assert.match(ns!, /^\d{15,}$/);
    assert.equal(flags, '-p --model --resume --verbose ');
    assert.equal(lines[1]!.split('\t')[1], 'auth ');
    assert.equal(lines[2]!.split('\t')[1], '--version ');
    assert.ok(!readFileSync(log, 'utf8').includes('secret'));
    assert.deepEqual(countProcesses(lines.map((l) => l.split('\t')[1]!)), { sessions: 1, probes: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the log is written by one command, not one per piece of the line', () => {
  const script = wrapperScript('/bin/true', 'http://127.0.0.1:1', '/x/starts.log');
  assert.equal(script.split('>> ').length - 1, 1, script);
  assert.equal((script.match(/printf/g) ?? []).length, 1, script);
});

test('forty starts at once leave forty whole lines', async () => {
  const { dir, wrapper, log } = setup();
  try {
    await Promise.all(Array.from({ length: 40 }, (_, i) => exec(wrapper, [i % 2 ? '--version' : '-p', '--output-format', 'json', '--resume', `s${i}`])));
    const lines = readFileSync(log, 'utf8').split('\n');
    assert.equal(lines.pop(), '');
    assert.equal(lines.length, 40);
    for (const line of lines) assert.match(line, /^\d{15,}\t(--version|-p) --output-format --resume $/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
