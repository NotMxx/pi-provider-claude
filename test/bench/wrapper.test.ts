// The `claude` wrapper (bench/wrapper.ts): one log line per start, with the pid the binary runs as, flag names only, written with a single printf so that
// concurrent starts cannot interleave; then it `exec`s the real binary, which keeps the pid, its stdin and every signal, as without the wrapper. The wrapper is a POSIX shell script and the benchmark runs on Linux only, so these skip on Windows.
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

test('the wrapper writes one start line per run: the time, the pid the binary runs as, the flag names without their values', () => {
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
    assert.equal(lines.length, 3, 'one line per start, none for an exit');
    const first = lines[0]!.split('\t');
    assert.match(first[0]!, /^\d{15,}$/);
    assert.deepEqual(first.slice(1), ['start', pid, '-p --model --resume --verbose '], 'the logged pid is the one the binary ran as: nothing sits between');
    assert.equal(lines[1]!.split('\t')[3], 'auth ');
    assert.equal(lines[2]!.split('\t')[3], '--version ');
    assert.ok(!text.includes('secret'));
    const parsed = parseWrapperLog(text);
    assert.equal(parsed.starts.length, 3);
    assert.deepEqual(countProcesses(parsed.starts.map((s) => s.flags)), { sessions: 1, probes: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the real binary gets the wrapper\'s stdin, and its exit code is the one the caller sees', () => {
  const { dir, wrapper } = setup('cat\nexit 7\n');
  try {
    const result = spawnSync(wrapper, ['-p'], { input: 'a line on stdin\n', encoding: 'utf8' });
    assert.equal(result.stdout, 'a line on stdin\n');
    assert.equal(result.status, 7);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  test(`a ${signal} sent to the logged pid reaches the binary itself, as that signal`, async () => {
    const { dir, wrapper, log } = setup(`for s in INT TERM HUP; do trap "printf %s $s > '$(dirname "$0")/signal'; exit 5" $s; done\nprintf up > "$(dirname "$0")/up"\nwhile :; do sleep 0.05; done\n`);
    try {
      const child = spawn(wrapper, ['-p'], { stdio: ['pipe', 'ignore', 'ignore'] });
      const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
      const started = await until(() => parseWrapperLog(existsSync(log) ? readFileSync(log, 'utf8') : '').starts[0], 'the start line');
      assert.equal(started.pid, child.pid, 'the process the caller started is the one that runs the binary');
      await until(() => existsSync(join(dir, 'up')), 'the binary to have set its traps');
      process.kill(started.pid, signal);
      assert.equal(await closed, 5, 'the binary\'s own handler ended it');
      assert.equal(readFileSync(join(dir, 'signal'), 'utf8'), signal.slice(3), 'the binary saw the signal that was sent');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

// The benchmark counts running processes from /proc, which only Linux has.
const NO_PROC: string | false = process.platform === 'linux' ? false : 'the benchmark reads running processes from /proc, which only Linux has';

test('a SIGKILL sent to the process the caller started kills the binary, as without the wrapper: no process is left running', { skip: NO_PROC }, async () => {
  const { dir, wrapper, log } = setup('exec sleep 60\n');
  try {
    const child = spawn(wrapper, ['-p'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.on('close', (code, signal) => resolve([code, signal])));
    const started = await until(() => parseWrapperLog(existsSync(log) ? readFileSync(log, 'utf8') : '').starts[0], 'the start line');
    assert.equal(started.pid, child.pid);
    assert.equal(isRunning(started.pid), true);
    child.kill('SIGKILL');
    assert.deepEqual(await closed, [null, 'SIGKILL']);
    assert.equal(isRunning(started.pid), false, 'the logged pid is gone');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the line of the log is written by one command, not one per piece of the line, and nothing else is written', () => {
  const script = wrapperScript('/bin/true', 'http://127.0.0.1:1', '/x/starts.log');
  assert.equal(script.split('>> ').length - 1, 1, script);
  assert.equal((script.match(/printf/g) ?? []).length, 1, script);
  assert.match(script, /\nexec '\/bin\/true' "\$@"\n/, 'the binary is exec\'d, not run as a child');
});

test('forty runs at once leave forty whole start lines', async () => {
  const { dir, wrapper, log } = setup();
  try {
    await Promise.all(Array.from({ length: 40 }, (_, i) => exec(wrapper, [i % 2 ? '--version' : '-p', '--output-format', 'json', '--resume', `s${i}`])));
    const lines = readFileSync(log, 'utf8').split('\n');
    assert.equal(lines.pop(), '');
    assert.equal(lines.length, 40);
    for (const line of lines) assert.match(line, /^\d{15,}\tstart\t\d+\t(--version|-p) --output-format --resume $/);
    assert.equal(new Set(parseWrapperLog(lines.join('\n')).starts.map((s) => s.pid)).size, 40);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
