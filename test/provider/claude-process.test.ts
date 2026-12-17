// The warm process wrapper on its own, against tiny stand-in binaries.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { getEventListeners, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { scriptTest as test } from '../fixtures/platform.ts';
import { ClaudeProcess } from '../../src/provider/claude-process.ts';
import { until } from '../fixtures/until.ts';

const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'ppc-process-'));
  roots.push(root);
  return root;
}

function launch(script: string) {
  const root = scratch();
  const claudePath = join(root, 'claude');
  writeFileSync(claudePath, `#!/bin/sh\n${script}\n`);
  chmodSync(claudePath, 0o755);
  return new ClaudeProcess({ claudePath, env: { PATH: process.env.PATH ?? '' }, model: 'm', systemPrompt: 'p', tools: [], cwd: root, runDir: root });
}

test('each wait for the next event removes its abort listener once it resolves', { timeout: 10_000 }, async () => {
  const proc = launch(`for i in 1 2 3 4 5; do sleep 0.05; echo '{"type":"tick"}'; done; cat >/dev/null`);
  const controller = new AbortController();
  try {
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(await proc.next(controller.signal), { type: 'tick' });
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0, `no listener left after wait ${i + 1}`);
    }
  } finally {
    proc.kill();
    await proc.exited;
  }
});

test('an abort still ends a wait', { timeout: 10_000 }, async () => {
  const proc = launch('cat >/dev/null');
  const controller = new AbortController();
  try {
    const waiting = proc.next(controller.signal);
    setTimeout(() => controller.abort(new Error('stop')), 50);
    await assert.rejects(waiting, /stop/);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  } finally {
    proc.kill();
    await proc.exited;
  }
});

test('a binary that cannot be started ends the process with an exit event instead of an unhandled error', { timeout: 10_000 }, async () => {
  const root = scratch();
  const proc = new ClaudeProcess({ claudePath: join(root, 'missing'), env: {}, model: 'm', systemPrompt: 'p', tools: [], cwd: root, runDir: root });
  await assert.rejects(proc.ready, /claude refused to start/);
  await proc.exited;
  assert.equal(proc.alive, false);
  const event = await proc.next();
  assert.equal(event.type, 'exit');
  assert.equal(event.code, 'ENOENT');
  assert.equal(await proc.next(), undefined);
});

test('a process that ignores the interrupt is killed after the grace period', { timeout: 10_000 }, async () => {
  const proc = launch(`trap '' TERM; while true; do sleep 0.05; done`);
  proc.graceMs = 100;
  const started = Date.now();
  await proc.stop();
  assert.equal(proc.alive, false);
  assert.ok(Date.now() - started < 5_000, 'stopped within the grace period, not the default 10 s');
});

// ---- Windows: no console window, and the whole tree is ended ----

/** A stand-in for `spawn` that starts nothing: it hands out a child that records how it was killed, and records every command. */
function fakeSpawn() {
  const calls: { file: string; args: string[]; options: any }[] = [];
  const children: (EventEmitter & { pid: number; killed: (string | number | undefined)[] })[] = [];
  const spawn = ((file: string, args: string[], options: any) => {
    calls.push({ file, args, options });
    const child = Object.assign(new EventEmitter(), {
      pid: 1000 + calls.length, killed: [] as (string | number | undefined)[], stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill(signal?: string | number) { this.killed.push(signal); return true; },
    });
    children.push(child);
    return child;
  }) as any;
  return { spawn, calls, children };
}
const launchWith = (platform: string, fake: ReturnType<typeof fakeSpawn>) => {
  const root = scratch();
  return new ClaudeProcess({ claudePath: join(root, 'claude.exe'), env: {}, model: 'm', systemPrompt: 'p', tools: [], cwd: root, runDir: root, platform, spawn: fake.spawn });
};

// The two tests below start nothing: a fake `spawn` stands in for it, so they need no script and run on every system.
nodeTest('Claude Code is started with no console window of its own (windowsHide), and its stdio piped', () => {
  for (const platform of ['win32', 'linux']) {
    const fake = fakeSpawn();
    launchWith(platform, fake);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]!.options.windowsHide, true, platform);
    assert.deepEqual(fake.calls[0]!.options.stdio, ['pipe', 'pipe', 'pipe']);
  }
});

const TASKKILL = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');

nodeTest('on Windows kill() and the kill after the grace period end the process and what it started (taskkill /T, by its full path), elsewhere the process gets SIGKILL', async () => {
  const win = fakeSpawn();
  const proc = launchWith('win32', win);
  proc.kill();
  assert.deepEqual(win.calls.slice(1).map((c) => [c.file, c.args, c.options.windowsHide]), [[TASKKILL, ['/pid', String(win.children[0]!.pid), '/T', '/F'], true]]);
  assert.deepEqual(win.children[0]!.killed, [], 'taskkill is the kill');
  const stopping = fakeSpawn();
  const slow = launchWith('win32', stopping);
  slow.graceMs = 20;
  const stopped = slow.stop();
  await until(() => stopping.calls.length > 1, 'the kill of a process that ignores the interrupt');
  assert.deepEqual(stopping.calls.slice(1).map((c) => c.file), [TASKKILL], 'a process that ignores the interrupt is killed as a tree');
  stopping.children[0]!.emit('exit', 1, null);
  await stopped;
  const posix = fakeSpawn();
  launchWith('linux', posix).kill();
  assert.equal(posix.calls.length, 1, 'no taskkill');
  assert.deepEqual(posix.children[0]!.killed, ['SIGKILL']);
});
