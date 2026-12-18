// The lock of the binary folder: who holds it, the heartbeat, the takeover of a stale lock, and the waits and races around it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptTest as test } from '../fixtures/platform.ts';
import { spawn, spawnSync } from 'node:child_process';
import * as lib from '../../src/binary.ts';
import { ensureBinary, installedBinary, previousBinary } from '../../src/binary.ts';
import { until } from '../fixtures/until.ts';
import { scratch, DAY, OLD, NEW, clock, place, folderOf, markUsed, deadPid, NO_PROC, startOf, installPin, sleep, lockOf, ago, emptyProc, noProc } from '../fixtures/binary-store.ts';

const age = (file: string, ms: number) => utimesSync(file, ago(ms), ago(ms));

const eperm = () => Object.assign(new Error('operation not permitted'), { code: 'EPERM' });

const hexToken = '[0-9a-f]{16}';

/** A process that waits, for the holder of a lock. */
const sleeper = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });

test('registering a use waits for a lock held by a live process, then goes on and leaves no lock', async () => {
  const paths = scratch();
  place(paths, OLD);
  const lock = join(paths.binDir, '.lock');
  writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  let done = false;
  const pending = installedBinary(paths, { version: OLD }).then((bin) => { done = true; return bin; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(done, false, 'waits while the lock is held');
  assert.equal(existsSync(join(folderOf(paths, OLD), '.users')), false, 'and writes nothing');
  rmSync(lock);
  assert.equal(await pending, join(folderOf(paths, OLD), 'claude'));
  assert.ok(existsSync(join(folderOf(paths, OLD), '.users', String(process.pid))));
  assert.equal(existsSync(lock), false);
});

test('a lock whose process is dead, or that is older than ten minutes, is taken over', async () => {
  const paths = scratch();
  place(paths, OLD);
  const lock = join(paths.binDir, '.lock');
  writeFileSync(lock, `${deadPid()}\n`);
  assert.equal(await installedBinary(paths, { version: OLD }), join(folderOf(paths, OLD), 'claude'));
  assert.equal(existsSync(lock), false);
  rmSync(join(folderOf(paths, OLD), '.users'), { recursive: true });
  // Held by a live process (this one), but for eleven minutes.
  writeFileSync(lock, `${process.pid}\n`);
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(lock, old, old);
  assert.equal(await installedBinary(paths, { version: OLD }), join(folderOf(paths, OLD), 'claude'));
  assert.ok(existsSync(join(folderOf(paths, OLD), '.users', String(process.pid))));
  assert.equal(existsSync(lock), false);
});

test('concurrent registrations and installs leave one consistent folder and no lock', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  markUsed(paths, OLD, time.now() - 3 * DAY);
  await Promise.all([
    installedBinary(paths, { version: OLD, now: time.now }),
    installPin(paths, NEW, time.now),
    installedBinary(paths, { version: OLD, now: time.now }),
  ]);
  // Either the use was registered first (kept) or the cleanup came first (deleted whole); never half of one.
  const left = readdirSync(paths.binDir).sort();
  assert.ok(left.length === 1 && left[0] === NEW || left.length === 2 && left[0] === OLD && left[1] === NEW, left.join());
  if (left.includes(OLD)) assert.ok(existsSync(join(folderOf(paths, OLD), 'claude')));
});

test('two takers that both judged the same lock stale never hold the lock together', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${deadPid()}\n`);
  let inside = 0;
  let most = 0;
  let judged = 0;
  let bothJudged!: () => void;
  const both = new Promise<void>((r) => { bothJudged = r; });
  let someoneHolds!: () => void;
  const holds = new Promise<void>((r) => { someoneHolds = r; });
  // The taker whose judgement came first goes on once both have judged; the other is held back until that one holds the lock it took.
  const afterJudgedStale = async () => {
    const me = ++judged;
    if (me === 2) bothJudged();
    await both;
    if (me === 2) await holds;
  };
  const hold = async () => {
    most = Math.max(most, ++inside);
    someoneHolds();
    await sleep(100);
    inside--;
  };
  const first = lib.withBinaryLock(paths, hold, { afterJudgedStale });
  const second = lib.withBinaryLock(paths, hold, { afterJudgedStale });
  await Promise.all([first, second]);
  assert.equal(most, 1, 'the later taker displaced the lock the earlier one had taken');
  assert.equal(existsSync(lockOf(paths)), false, 'the last holder leaves no lock');
  assert.deepEqual(readdirSync(paths.binDir), [], 'and no leftover');
});

test('a holder taken over after a hang does not remove its successor\'s lock when it lets go', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  let releaseHung!: () => void;
  const hungGoesOn = new Promise<void>((r) => { releaseHung = r; });
  let hungInside = false;
  const hung = lib.withBinaryLock(paths, async () => { hungInside = true; await hungGoesOn; });
  await until(() => hungInside, 'the first holder to be inside the lock');
  // The hung holder's lock is over ten minutes old: another session takes it over.
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(lockOf(paths), old, old);
  let releaseSuccessor!: () => void;
  const successorGoesOn = new Promise<void>((r) => { releaseSuccessor = r; });
  let successorInside = false;
  const successor = lib.withBinaryLock(paths, async () => { successorInside = true; await successorGoesOn; });
  await until(() => successorInside, 'the successor to be inside the lock');
  const successorsLock = readFileSync(lockOf(paths), 'utf8');
  // The hung holder wakes and lets go: the lock now is the successor's, and stays.
  releaseHung();
  await hung;
  const kept = existsSync(lockOf(paths)) && readFileSync(lockOf(paths), 'utf8');
  releaseSuccessor();
  await successor;
  assert.equal(kept, successorsLock, 'the successor still holds its lock');
  assert.equal(existsSync(lockOf(paths)), false, 'the successor removes its own lock');
});

test('letting go removes the lock of this process only', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  await lib.withBinaryLock(paths, async () => {
    // Someone else's lock took its place (after a takeover): this holder must not remove it.
    rmSync(lockOf(paths));
    writeFileSync(lockOf(paths), `${process.pid} someone-else\n`);
  });
  assert.deepEqual(existsSync(lockOf(paths)) && readFileSync(lockOf(paths), 'utf8'), `${process.pid} someone-else\n`);
});

test('a takeover that sets a stale lock aside leaves nothing, and a later cleanup removes leftover .lock.stale-* files over ten minutes old', async () => {
  const paths = scratch();
  const time = clock();
  mkdirSync(paths.binDir, { recursive: true });
  const crashed = join(paths.binDir, '.lock.stale-123-aaaa');
  const recent = join(paths.binDir, '.lock.stale-124-bbbb');
  writeFileSync(crashed, '123\n');
  writeFileSync(recent, '124\n');
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(crashed, old, old);
  await installPin(paths, NEW, time.now);
  assert.deepEqual(readdirSync(paths.binDir).sort(), ['.lock.stale-124-bbbb', NEW], 'the old leftover is gone, the young one kept');
});

test('a lock busy for longer than the wait does not make registration skip: the use is recorded and the path returned', async () => {
  const paths = scratch();
  place(paths, OLD);
  const lock = lockOf(paths);
  writeFileSync(lock, `${process.pid} held-by-a-live-process\n`, { flag: 'wx' });
  const started = Date.now();
  assert.equal(await installedBinary(paths, { version: OLD, lockWaitMs: 100 }), join(folderOf(paths, OLD), 'claude'));
  assert.ok(Date.now() - started < 5_000, 'it waited the injected time, not 30 s');
  assert.ok(existsSync(join(folderOf(paths, OLD), '.users', String(process.pid))), 'its use is recorded');
  assert.ok(existsSync(join(folderOf(paths, OLD), '.last-used')));
  assert.equal(readFileSync(lock, 'utf8'), `${process.pid} held-by-a-live-process\n`, 'the busy lock is left alone');
  // Resolving the previous binary does the same.
  place(paths, '2.1.300');
  assert.equal(await previousBinary(paths, { version: OLD, lockWaitMs: 100 }), join(folderOf(paths, '2.1.300'), 'claude'));
  assert.ok(existsSync(join(folderOf(paths, '2.1.300'), '.users', String(process.pid))));
});

test('ensureBinary of an installed pin records its use too when the lock stays busy', async () => {
  const paths = scratch();
  place(paths, OLD);
  writeFileSync(lockOf(paths), `${process.pid} held\n`, { flag: 'wx' });
  const fetch = (async () => { throw new Error('no fetch expected'); }) as typeof globalThis.fetch;
  assert.equal(await ensureBinary(paths, { fetch, platform: 'linux-x64', version: OLD, lockWaitMs: 100 }), join(folderOf(paths, OLD), 'claude'));
  assert.ok(existsSync(join(folderOf(paths, OLD), '.users', String(process.pid))));
});

test('lock: it records the pid, the process start time and a random token of its holder, a different token each time', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const seen: string[] = [];
  for (let i = 0; i < 2; i++) await lib.withBinaryLock(paths, async () => { seen.push(readFileSync(lockOf(paths), 'utf8')); });
  for (const content of seen) assert.match(content, new RegExp(`^${process.pid} ${startOf(process.pid)} ${hexToken}\\n$`));
  assert.notEqual(seen[0], seen[1]);
  assert.equal(existsSync(lockOf(paths)), false);
});

test('lock: where there is no /proc the start time is recorded as unknown', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  await lib.withBinaryLock(paths, async () => { assert.match(readFileSync(lockOf(paths), 'utf8'), new RegExp(`^${process.pid} - ${hexToken}\\n$`)); }, { procRoot: emptyProc() });
});

test('lock: a lock whose pid is alive but started at another time (a reused pid) is stale', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  // Fresh, and its pid is this very live process; only the start time says it is not the holder.
  writeFileSync(lockOf(paths), `${process.pid} 1 ${'a'.repeat(16)}\n`);
  let ran = false;
  await lib.withBinaryLock(paths, async () => { ran = true; }, { lockWaitMs: 300 });
  assert.equal(ran, true);
  assert.deepEqual(readdirSync(paths.binDir), [], 'taken over, and nothing left behind');
});

test('lock: a lock whose pid and start time match a live process is kept while its heartbeat is fresh', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const content = `${process.pid} ${startOf(process.pid)} ${'b'.repeat(16)}\n`;
  writeFileSync(lockOf(paths), content);
  age(lockOf(paths), 5_000);
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 200 }), /holds the lock/);
  assert.equal(readFileSync(lockOf(paths), 'utf8'), content);
});

test('lock: a lock of a live holder with no heartbeat for over 30 seconds is stale', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${process.pid} ${startOf(process.pid)} ${'c'.repeat(16)}\n`);
  age(lockOf(paths), 2 * 60_000);
  let ran = false;
  await lib.withBinaryLock(paths, async () => { ran = true; }, { lockWaitMs: 300 });
  assert.equal(ran, true, 'two minutes without a heartbeat is not a 10-minute wait any more');
  assert.deepEqual(readdirSync(paths.binDir), []);
});

test('lock: an empty or unparseable lock is stale after a few seconds, and left alone while it is young (being written)', async () => {
  for (const content of ['', '   \n', 'not a lock\n', '0 x\n']) {
    const paths = scratch();
    mkdirSync(paths.binDir, { recursive: true });
    writeFileSync(lockOf(paths), content);
    await assert.rejects(lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 150 }), /holds the lock/, `young ${JSON.stringify(content)}`);
    assert.equal(readFileSync(lockOf(paths), 'utf8'), content);
    age(lockOf(paths), 10_000);
    let ran = false;
    await lib.withBinaryLock(paths, async () => { ran = true; }, { lockWaitMs: 300 });
    assert.equal(ran, true, `old ${JSON.stringify(content)}`);
    assert.deepEqual(readdirSync(paths.binDir), []);
  }
});

test('lock: a crash between creating the lock and writing it does not block registration', async () => {
  const paths = scratch();
  place(paths, OLD);
  writeFileSync(lockOf(paths), '');
  age(lockOf(paths), 10_000);
  assert.equal(await installedBinary(paths, { version: OLD, lockWaitMs: 300 }), join(folderOf(paths, OLD), 'claude'));
  assert.equal(existsSync(lockOf(paths)), false, 'the empty lock was taken over, not waited for');
});

test('lock: the holder refreshes its lock while it holds it, and stops when it lets go', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  let first = 0;
  let last = 0;
  await lib.withBinaryLock(paths, async () => {
    age(lockOf(paths), 60_000);
    first = statSync(lockOf(paths)).mtimeMs;
    await sleep(400);
    last = statSync(lockOf(paths)).mtimeMs;
  }, { heartbeatMs: 20 });
  assert.ok(last > first + 50_000, `the mtime moved from ${first} to ${last}`);
  await sleep(100);
  assert.equal(existsSync(lockOf(paths)), false, 'no heartbeat recreates the lock after the release');
});

test('lock: a holder that heartbeats is not taken over by a waiter, however long it holds', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  // A wide margin between heartbeat and stale time, so a busy machine's stalls do not let the waiter in.
  const seams = { heartbeatMs: 20, lockStaleMs: 1_500 };
  let inside = 0;
  let most = 0;
  const hold = async () => { most = Math.max(most, ++inside); await sleep(600); inside--; };
  await Promise.all([
    lib.withBinaryLock(paths, hold, seams),
    // The second starts once the first holds the lock, whatever the machine's speed.
    until(() => inside > 0, 'the first holder to be inside').then(() => lib.withBinaryLock(paths, hold, { ...seams, lockWaitMs: 5_000 })),
  ]);
  assert.equal(most, 1);
});

test('lock: a live legacy lock (<pid> <token>, written by a release without heartbeat) is kept past the stale time, and taken over after 10 minutes', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const lock = join(paths.binDir, '.lock');
  writeFileSync(lock, `${process.pid} 0123456789abcdef\n`);
  const past = (ms: number) => { const t = new Date(Date.now() - ms); utimesSync(lock, t, t); };
  past(40_000);
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 200 }), /holds the lock/);
  past(11 * 60_000);
  await lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 2_000 });
  assert.equal(existsSync(lock), false);
});

test('lock: a holder that stops heartbeating (hung) is taken over once its lock is older than the stale time', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  // The heartbeat is slower than the stale time, which stands for a holder whose event loop is stuck.
  const seams = { heartbeatMs: 60_000, lockStaleMs: 150 };
  let release!: () => void;
  const hung = lib.withBinaryLock(paths, () => new Promise<void>((r) => { release = r; }), seams);
  await sleep(50);
  let ran = false;
  await lib.withBinaryLock(paths, async () => { ran = true; }, { ...seams, lockWaitMs: 2_000 });
  assert.equal(ran, true);
  release();
  await hung;
  assert.deepEqual(readdirSync(paths.binDir), []);
});

test('takeover: when hard links are not supported, a live lock that was set aside by mistake is put back whole, not destroyed', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${deadPid()}\n`);
  const live = `${process.pid} - ${'d'.repeat(16)}\n`;
  // Between the judgement and the set-aside the stale lock is released and a live holder makes its own.
  const beforeSetAside = async () => { rmSync(lockOf(paths)); writeFileSync(lockOf(paths), live); };
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { procRoot: emptyProc(), lockWaitMs: 200, beforeSetAside, link: async () => { throw eperm(); } }), /holds the lock/);
  assert.equal(readFileSync(lockOf(paths), 'utf8'), live, 'the live holder still has its lock');
  assert.deepEqual(readdirSync(paths.binDir), ['.lock'], 'and nothing is left aside');
});

test('takeover: a live lock set aside by mistake is put back with a hard link when they work', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${deadPid()}\n`);
  const live = `${process.pid} - ${'e'.repeat(16)}\n`;
  const beforeSetAside = async () => { rmSync(lockOf(paths)); writeFileSync(lockOf(paths), live); };
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { procRoot: emptyProc(), lockWaitMs: 200, beforeSetAside }), /holds the lock/);
  assert.equal(readFileSync(lockOf(paths), 'utf8'), live);
  assert.deepEqual(readdirSync(paths.binDir), ['.lock']);
});

test('takeover: a lock another process created in the gap is not overwritten, and the one set aside is not deleted', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${deadPid()}\n`);
  const displaced = `${process.pid} - ${'f'.repeat(16)}\n`;
  const newcomer = `${process.pid} - ${'9'.repeat(16)}\n`;
  const beforeSetAside = async () => { rmSync(lockOf(paths)); writeFileSync(lockOf(paths), displaced); };
  // The displaced live lock is set aside; before it is put back, someone else finds no lock and creates one.
  const afterSetAside = async () => { writeFileSync(lockOf(paths), newcomer, { flag: 'wx' }); };
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { procRoot: emptyProc(), lockWaitMs: 200, beforeSetAside, afterSetAside }), /holds the lock/);
  assert.equal(readFileSync(lockOf(paths), 'utf8'), newcomer, 'the newcomer\'s lock is not displaced');
  const aside = readdirSync(paths.binDir).filter((n) => n.startsWith('.lock.stale-'));
  assert.equal(aside.length, 1);
  assert.equal(readFileSync(join(paths.binDir, aside[0]!), 'utf8'), displaced, 'what was set aside is kept, not removed');
});

test('takeover: a lock whose holder heartbeat between the judgement and the set-aside is put back, not taken', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const content = `${process.pid} ${startOf(process.pid)} ${'1'.repeat(16)}\n`;
  writeFileSync(lockOf(paths), content);
  age(lockOf(paths), 2 * 60_000);
  const beforeSetAside = async () => age(lockOf(paths), 0);
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 200, beforeSetAside }), /holds the lock/);
  assert.equal(readFileSync(lockOf(paths), 'utf8'), content);
  assert.deepEqual(readdirSync(paths.binDir), ['.lock']);
});

test('lock: a legacy two-field lock (<pid> <token>) of a live process is kept, of a dead one taken over', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const lock = join(paths.binDir, '.lock');
  writeFileSync(lock, `${process.pid} 1234567890123456\n`);
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 200 }), /holds the lock/);
  writeFileSync(lock, `${deadPid()} 0123456789abcdef\n`);
  await lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 2000 });
  assert.equal(existsSync(lock), false);
});

test('lock: the heartbeat does not keep the process alive after release', () => {
  const src = new URL('../../src/binary.ts', import.meta.url).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { withBinaryLock } from ${JSON.stringify(src)};
     import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'; import { join } from 'node:path'; import { tmpdir } from 'node:os';
     const root = mkdtempSync(join(tmpdir(), 'ppc-hb-')); const d = join(root, 'bin'); mkdirSync(d);
     await withBinaryLock({ binDir: d }, async () => {}, { heartbeatMs: 60_000 });
     rmSync(root, { recursive: true, force: true });`], { timeout: 5000 });
  assert.equal(r.status, 0, String(r.stderr));
});

test('without /proc, a lock whose pid is alive but whose recorded start differs from the system\'s answer (a reused pid) is stale at once', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${process.pid} 111 ${'a'.repeat(16)}\n`);
  let ran = false;
  await lib.withBinaryLock(paths, async () => { ran = true; }, { procRoot: noProc(), processStart: () => '222', lockWaitMs: 300 });
  assert.equal(ran, true);
  assert.deepEqual(readdirSync(paths.binDir), []);
});

test('without /proc, a lock whose pid and start time match what the system says is kept; one whose start time is unknown counts as alive', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${process.pid} 111 ${'a'.repeat(16)}\n`);
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { procRoot: noProc(), processStart: () => '111', lockWaitMs: 200 }), /holds the lock/);
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { procRoot: noProc(), processStart: () => undefined, lockWaitMs: 200 }), /holds the lock/);
});

test('without /proc, the holder\'s own start time comes from the system and is written into its lock and its use record', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const options = { procRoot: noProc(), processStart: (pid: number) => (pid === process.pid ? '4242' : undefined) };
  await lib.withBinaryLock(paths, async () => { assert.match(readFileSync(lockOf(paths), 'utf8'), new RegExp(`^${process.pid} 4242 ${hexToken}\\n$`)); }, options);
  place(paths, OLD);
  await installedBinary(paths, { version: OLD, ...options });
  assert.equal(readFileSync(join(folderOf(paths, OLD), '.users', String(process.pid)), 'utf8'), `${process.pid} 4242\n`);
});

test('a lock whose holder is alive is compared with the start time it names once, not at every poll of a wait (on macOS and Windows each comparison runs a program)', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const holder = sleeper();
  try {
    writeFileSync(lockOf(paths), `${holder.pid} 777 ${'b'.repeat(16)}\n`);
    const asked: number[] = [];
    const options = { procRoot: noProc(), processStart: (pid: number) => { asked.push(pid); return '777'; }, lockWaitMs: 700 };
    await assert.rejects(lib.withBinaryLock(paths, async () => {}, options), /holds the lock/);
    assert.deepEqual(asked.filter((pid) => pid === holder.pid), [holder.pid], 'asked once for this lock');
  } finally {
    holder.kill();
  }
});

test('the rule that stays: a pid that answers with another start time than its lock names is stale at once, and a confirmed holder that ends is found without waiting for the heartbeat', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const holder = sleeper();
  try {
    // Reused pid: alive, but it started at another time.
    writeFileSync(lockOf(paths), `${holder.pid} 111 ${'c'.repeat(16)}\n`);
    let ran = false;
    await lib.withBinaryLock(paths, async () => { ran = true; }, { procRoot: noProc(), processStart: () => '222', lockWaitMs: 300 });
    assert.equal(ran, true, 'the lock of a reused pid is taken over');
    // A holder that is what its lock says is kept, and when it ends the lock is stale although its heartbeat is fresh.
    writeFileSync(lockOf(paths), `${holder.pid} 222 ${'d'.repeat(16)}\n`);
    const began = Date.now();
    const waiting = lib.withBinaryLock(paths, async () => 'taken', { procRoot: noProc(), processStart: () => '222', lockWaitMs: 8_000 });
    await new Promise((r) => setTimeout(r, 300));
    const ended = new Promise((r) => holder.once('exit', r));
    holder.kill();
    await ended;
    assert.equal(await waiting, 'taken');
    assert.ok(Date.now() - began < 4_000, `taken over ${Date.now() - began} ms after it started, not after the 30 s of the heartbeat`);
  } finally {
    holder.kill();
  }
});
