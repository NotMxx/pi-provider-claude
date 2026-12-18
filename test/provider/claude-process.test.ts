// The warm process wrapper on its own, against tiny stand-in binaries.
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

// ---- stop() waits for the answer's entry in the record ----

/** A process that exits when its input ends, with a config folder it records its session in, and a `kept` the record it hands over at its end goes to. */
function recording(entry: string) {
  const root = scratch();
  const claudePath = join(root, 'claude');
  writeFileSync(claudePath, '#!/bin/sh\ncat >/dev/null\n');
  chmodSync(claudePath, 0o755);
  const config = join(root, 'config');
  const folder = join(config, 'projects', '-work');
  mkdirSync(folder, { recursive: true });
  const kept: string[] = [];
  const proc = new ClaudeProcess({
    claudePath, env: { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: config }, model: 'm', systemPrompt: 'p', tools: [], cwd: root, runDir: join(root, 'run'),
    onRecord: (text) => { kept.push(text); },
  });
  proc.entry = entry;
  return { proc, kept, file: join(folder, `${proc.sessionId}.jsonl`), folder };
}
const ENTRY = '99999999-2222-4333-8444-555555555555';
const line = (uuid: string) => `{"type":"assistant","uuid":"${uuid}"}\n`;

test('stop waits for the answer\'s entry to be appended to the record, and the record kept holds it', { timeout: 10_000 }, async () => {
  const { proc, kept, file } = recording(ENTRY);
  writeFileSync(file, line('11111111-2222-4333-8444-000000000001').repeat(2000));
  const stopping = proc.stop();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(proc.alive, true, 'not stopped while the entry is not in the record');
  appendFileSync(file, line('11111111-2222-4333-8444-000000000002'));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(proc.alive, true, 'an entry that is another one does not end the wait');
  const started = Date.now();
  appendFileSync(file, line(ENTRY));
  await stopping;
  assert.ok(Date.now() - started < 1_500, 'the wait ended when the entry came, not at its limit');
  assert.equal(proc.alive, false);
  assert.equal(kept.length, 1);
  assert.ok(kept[0]!.includes(ENTRY));
});

test('stop finds an entry the record received in two pieces, with a read between them', { timeout: 10_000 }, async () => {
  const { proc, kept, file } = recording(ENTRY);
  writeFileSync(file, line('11111111-2222-4333-8444-000000000001'));
  const stopping = proc.stop();
  await new Promise((r) => setTimeout(r, 120));
  appendFileSync(file, `{"type":"assistant","uuid":"${ENTRY.slice(0, 20)}`);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(proc.alive, true, 'half of the entry is not the entry');
  appendFileSync(file, `${ENTRY.slice(20)}"}\n`);
  await stopping;
  assert.equal(proc.alive, false);
  assert.ok(kept[0]!.includes(ENTRY));
});

test('stop finds the entry in a record that is renamed or replaced while it waits, and one that was complete at once', { timeout: 15_000 }, async () => {
  const early = recording(ENTRY);
  writeFileSync(early.file, line(ENTRY));
  const started = Date.now();
  await early.proc.stop();
  assert.ok(Date.now() - started < 1_000, 'an entry already there: no wait');
  assert.ok(early.kept[0]!.includes(ENTRY));
  // The record is first a temporary file that is renamed, and a shorter file replaces it.
  const moved = recording(ENTRY);
  const temporary = `${moved.file}.tmp`;
  writeFileSync(temporary, line('11111111-2222-4333-8444-000000000001').repeat(50));
  const stopping = moved.proc.stop();
  await new Promise((r) => setTimeout(r, 120));
  renameSync(temporary, moved.file);
  await new Promise((r) => setTimeout(r, 120));
  writeFileSync(moved.file, line(ENTRY)); // shorter than what was read
  await stopping;
  assert.equal(moved.proc.alive, false);
  assert.ok(moved.kept[0]!.includes(ENTRY));
});

test('stop sees an entry already in a record that a larger file replaced by rename, without waiting for its limit', { timeout: 10_000 }, async () => {
  const { proc, kept, file } = recording(ENTRY);
  writeFileSync(file, line('11111111-2222-4333-8444-000000000001').repeat(100));
  const stopping = proc.stop();
  await new Promise((r) => setTimeout(r, 120));
  const other = `${file}.new`;
  writeFileSync(other, line(ENTRY) + line('11111111-2222-4333-8444-000000000003').repeat(200));
  const started = Date.now();
  renameSync(other, file);
  await stopping;
  assert.ok(Date.now() - started < 1_000, 'the new file was read from its start');
  assert.ok(kept[0]!.includes(ENTRY));
});

test('stop gives up waiting for an entry that never comes, after two seconds, and still ends the process', { timeout: 15_000 }, async () => {
  const { proc, file } = recording(ENTRY);
  writeFileSync(file, line('11111111-2222-4333-8444-000000000001'));
  const started = Date.now();
  await proc.stop();
  const took = Date.now() - started;
  assert.ok(took >= 1_900 && took < 6_000, `waited ${took} ms`);
  assert.equal(proc.alive, false);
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

// ---- control requests: they never reject, and one that is never answered does not stay pending ----

nodeTest('a control request is answered with an error, not rejected, when the process exits meanwhile or is gone already', async () => {
  const fake = fakeSpawn();
  const proc = launchWith('linux', fake);
  const pending = proc.request({ subtype: 'mcp_status' });
  fake.children[0]!.emit('exit', 1, null);
  assert.deepEqual(await pending, { subtype: 'error', error: 'claude exited with 1' });
  await proc.exited;
  assert.deepEqual(await proc.request({ subtype: 'mcp_status' }), { subtype: 'error', error: 'claude exited' });
});

nodeTest('a control request whose write fails is answered with an error, not rejected, and a response that comes for it later is ignored', async () => {
  const fake = fakeSpawn();
  const proc = launchWith('linux', fake);
  const child = fake.children[0]!;
  (child as any).stdin.write = () => { throw new Error('write failed'); };
  const seen: unknown[] = [];
  const on = (e: unknown) => seen.push(e);
  process.on('unhandledRejection', on);
  try {
    assert.deepEqual(await proc.request({ subtype: 'mcp_status' }), { subtype: 'error', error: 'claude could not be written to: write failed' });
    (child as any).stdout.write('{"type":"control_response","response":{"subtype":"success","request_id":"pi-2"}}\n');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(seen, [], 'no unhandled rejection');
  } finally { process.off('unhandledRejection', on); }
});

nodeTest('a control request that is never answered is dropped when its signal aborts, and an answer that comes later changes nothing', async () => {
  const fake = fakeSpawn();
  const proc = launchWith('linux', fake);
  const child = fake.children[0]!;
  const written: string[] = [];
  (child as any).stdin.on('data', (d: Buffer) => written.push(String(d)));
  const controller = new AbortController();
  const pending = proc.request({ subtype: 'mcp_status' }, controller.signal);
  let answered = false;
  void pending.then(() => { answered = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(answered, false, 'pending while alive, with no answer and no abort: there is no timeout of its own');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort();
  assert.deepEqual(await pending, { subtype: 'error', error: 'request abandoned' });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const id = JSON.parse(written.join('').trim().split('\n').find((l) => l.includes('mcp_status'))!).request_id;
  (child as any).stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id } }) + '\n');
  await new Promise((r) => setTimeout(r, 20));
  // an already aborted signal writes nothing
  const before = written.join('').split('\n').filter((l) => l.includes('mcp_status')).length;
  assert.deepEqual(await proc.request({ subtype: 'mcp_status' }, AbortSignal.abort()), { subtype: 'error', error: 'request abandoned' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(written.join('').split('\n').filter((l) => l.includes('mcp_status')).length, before);
});

test('next hands back what is already queued before it honours an aborted signal, so a billing report read before the wait ends is never dropped', { timeout: 10_000 }, async () => {
  const root = scratch();
  const claudePath = join(root, 'claude');
  // The report and the answer that ends the billing wait, written in one chunk, as Claude Code writes them back to back.
  writeFileSync(claudePath, `#!/bin/sh\nprintf '%s\\n%s\\n' '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}' '{"type":"system","subtype":"status"}'\ncat >/dev/null\n`);
  chmodSync(claudePath, 0o755);
  const proc = new ClaudeProcess({ claudePath, env: { PATH: process.env.PATH ?? '' }, model: 'm', systemPrompt: 'p', tools: [], cwd: root, runDir: join(root, 'run') });
  try {
    assert.equal((await proc.next()).type, 'rate_limit_event');
    await new Promise((r) => setTimeout(r, 200));
    const ended = AbortSignal.abort();
    assert.equal((await proc.next(ended)).type, 'system', 'the queued line comes back although the signal is aborted');
    await assert.rejects(proc.next(ended), 'with nothing queued, the aborted signal ends the wait');
  } finally { await proc.stop(); }
});
