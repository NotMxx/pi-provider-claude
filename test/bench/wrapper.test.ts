// The `claude` wrapper (bench/wrapper.ts): one log line per start and one per exit, flag names only, each written with a single printf so that
// concurrent starts cannot interleave; the real binary keeps its stdin, its signals and its exit code. The wrapper is a POSIX shell script and the benchmark runs on Linux only, so these skip on Windows.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptTest as test } from '../fixtures/platform.ts';
import { promisify } from 'node:util';
import { countProcesses } from '../../bench/metrics.ts';
import { isRunning, parseWrapperLog } from '../../bench/scenarios.ts';
import { until } from '../fixtures/until.ts';
import { wrapperScript } from '../../bench/wrapper.ts';

const exec = promisify(execFile);

/** A wrapper around a fake `claude` (by default one that prints its arguments, its pid and the API URL it was given), in a new folder. */
function setup(fake = 'printf "real %s pid=%s url=%s\\n" "$*" "$$" "$ANTHROPIC_BASE_URL"\n'): { dir: string; wrapper: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ppc-bench-wrapper-'));
  const binary = join(dir, 'claude-real');
  const log = join(dir, 'starts.log');
  const wrapper = join(dir, 'claude');
  writeFileSync(binary, `#!/bin/sh\n${fake}`);
  writeFileSync(wrapper, wrapperScript(binary, 'http://127.0.0.1:1234', log));
  chmodSync(binary, 0o700);
  chmodSync(wrapper, 0o700);
  return { dir, wrapper, log };
}

test('the wrapper writes a start line and an exit line per run: the time, the real process\'s pid, the flag names without their values, then the exit code', () => {
  const { dir, wrapper, log } = setup();
  try {
    const out = execFileSync(wrapper, ['-p', '--model=secret-model', '--resume', 'sess-secret', '--verbose'], { encoding: 'utf8' });
    const pid = /pid=(\d+)/.exec(out)![1]!;
    assert.equal(out, `real -p --model=secret-model --resume sess-secret --verbose pid=${pid} url=http://127.0.0.1:1234\n`, 'the real binary gets every argument and the scripted API');
    execFileSync(wrapper, ['auth', 'status'], { encoding: 'utf8' });
    execFileSync(wrapper, ['--version'], { encoding: 'utf8' });
    const text = readFileSync(log, 'utf8');
    const lines = text.split('\n');
    assert.equal(lines.pop(), '');
    assert.equal(lines.length, 6, 'three starts and three exits');
    const first = lines[0]!.split('\t');
    assert.match(first[0]!, /^\d{15,}$/);
    assert.deepEqual(first.slice(1), ['start', pid, '-p --model --resume --verbose ']);
    assert.deepEqual(lines[1]!.split('\t').slice(1), ['exit', pid, '0']);
    assert.equal(lines[2]!.split('\t')[3], 'auth ');
    assert.equal(lines[4]!.split('\t')[3], '--version ');
    assert.ok(!text.includes('secret'));
    const parsed = parseWrapperLog(text);
    assert.equal(parsed.starts.length, 3);
    assert.deepEqual(parsed.exits.map((e) => e.code), [0, 0, 0]);
    assert.deepEqual(countProcesses(parsed.starts.map((s) => s.flags)), { sessions: 1, probes: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the real binary gets the wrapper\'s stdin, and its exit code is the wrapper\'s and the log\'s', () => {
  const { dir, wrapper, log } = setup('cat\nexit 7\n');
  try {
    const result = spawnSync(wrapper, ['-p'], { input: 'a line on stdin\n', encoding: 'utf8' });
    assert.equal(result.stdout, 'a line on stdin\n');
    assert.equal(result.status, 7);
    assert.deepEqual(parseWrapperLog(readFileSync(log, 'utf8')).exits.map((e) => e.code), [7]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a terminate signal to the wrapper ends the real binary too, and the exit is logged with the code of the signal', async () => {
  const { dir, wrapper, log } = setup('exec sleep 60\n');
  try {
    const child = spawn(wrapper, ['-p'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
    const started = await until(() => parseWrapperLog(existsSync(log) ? readFileSync(log, 'utf8') : '').starts[0], 'the start line');
    assert.equal(isRunning(started.pid), true, 'the real binary runs while the wrapper waits');
    child.kill('SIGTERM');
    assert.equal(await closed, 143);
    await until(() => !isRunning(started.pid), 'the real binary to end');
    assert.deepEqual(parseWrapperLog(readFileSync(log, 'utf8')).exits.map((e) => [e.pid, e.code]), [[started.pid, 143]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('each line of the log is written by one command, not one per piece of the line', () => {
  const script = wrapperScript('/bin/true', 'http://127.0.0.1:1', '/x/starts.log');
  assert.equal(script.split('>> ').length - 1, 2, script);
  assert.equal((script.match(/printf/g) ?? []).length, 2, script);
});

test('forty runs at once leave forty start lines and forty exit lines, all whole', async () => {
  const { dir, wrapper, log } = setup();
  try {
    await Promise.all(Array.from({ length: 40 }, (_, i) => exec(wrapper, [i % 2 ? '--version' : '-p', '--output-format', 'json', '--resume', `s${i}`])));
    const lines = readFileSync(log, 'utf8').split('\n');
    assert.equal(lines.pop(), '');
    assert.equal(lines.length, 80);
    for (const line of lines) assert.match(line, /^\d{15,}\t(start\t\d+\t(--version|-p) --output-format --resume |exit\t\d+\t0)$/);
    const parsed = parseWrapperLog(lines.join('\n'));
    assert.equal(parsed.starts.length, 40);
    assert.deepEqual(new Set(parsed.starts.map((s) => s.pid)), new Set(parsed.exits.map((e) => e.pid)), 'every start has its exit');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
