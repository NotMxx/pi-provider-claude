// Use records and cleanup: which processes use a version, when an unused version is removed, and the sweep of dead records.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptTest as test } from '../fixtures/platform.ts';
import { binaryPath, ensureBinary, installedBinary, previousBinary } from '../../src/binary.ts';
import { scratch as tempDir } from '../fixtures/scratch.ts';
import { scratch, HOUR, DAY, OLD, NEW, clock, place, folderOf, markUsed, userEntry, deadPid, NO_PROC, startOf, installPin, lockOf, emptyProc, noProc } from '../fixtures/binary-store.ts';

const lastUsed = (paths: ReturnType<typeof scratch>, version: string) => readFileSync(join(folderOf(paths, version), '.last-used'), 'utf8');

const binaryPathOf = (paths: ReturnType<typeof scratch>, version: string) => binaryPath(paths, version);

test('a version in use by a live process keeps its binary when another session installs a newer pin', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  // The session pinned to 2.1.347 resolves its binary: this process is its live user.
  assert.equal(await installedBinary(paths, { version: OLD, now: time.now }), join(folderOf(paths, OLD), 'claude'));
  // The other session installs 2.1.348 two days later: the grace of a day is over, but the user is alive.
  time.set(time.now() + 2 * DAY);
  assert.equal(await installPin(paths, NEW, time.now), binaryPathOf(paths, NEW));
  assert.ok(existsSync(join(folderOf(paths, OLD), 'claude')), 'bin/2.1.347/claude is still there');
  assert.ok(existsSync(binaryPathOf(paths, NEW)));
  assert.equal(await installedBinary(paths, { version: OLD, now: time.now }), join(folderOf(paths, OLD), 'claude'), 'and still the old session\'s binary');
});

test('resolving a binary records its user with the process start time, and the time of its last use', { skip: NO_PROC }, async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  await installedBinary(paths, { version: OLD, now: time.now });
  assert.equal(readFileSync(join(folderOf(paths, OLD), '.users', String(process.pid)), 'utf8').trim(), `${process.pid} ${startOf(process.pid)}`);
  assert.equal(lastUsed(paths, OLD), String(time.now()));
  // The previous binary of a newer pin is a use as well.
  place(paths, '2.1.300');
  time.set(time.now() + HOUR);
  assert.equal(await previousBinary(paths, { version: OLD, now: time.now }), join(folderOf(paths, '2.1.300'), 'claude'));
  assert.ok(existsSync(join(folderOf(paths, '2.1.300'), '.users', String(process.pid))));
  assert.equal(lastUsed(paths, '2.1.300'), String(time.now()));
  // A later use refreshes the mark.
  time.set(time.now() + HOUR);
  await installedBinary(paths, { version: OLD, now: time.now });
  assert.equal(lastUsed(paths, OLD), String(time.now()));
});

test('a user whose process is gone does not protect a version unused for more than a day, and its entry is removed', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  place(paths, '2.1.340');
  const dead = deadPid();
  for (const version of [OLD, '2.1.340']) userEntry(paths, version, dead, `${dead} 12345`);
  markUsed(paths, OLD, time.now() - DAY - 1);
  markUsed(paths, '2.1.340', time.now() - HOUR);
  await installPin(paths, NEW, time.now);
  assert.equal(existsSync(folderOf(paths, OLD)), false, 'unused for more than a day and no live user: deleted');
  assert.ok(existsSync(join(folderOf(paths, '2.1.340'), 'claude')), 'used an hour ago: kept');
  assert.equal(existsSync(join(folderOf(paths, '2.1.340'), '.users', String(dead))), false, 'the dead user\'s entry is gone');
});

test('a pid that was reused by another process (another start time) does not protect a version', { skip: NO_PROC }, async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  place(paths, '2.1.340');
  // This very process is alive, but it did not start at the time the entry says.
  for (const version of [OLD, '2.1.340']) userEntry(paths, version, process.pid, `${process.pid} 1`);
  markUsed(paths, OLD, time.now() - 2 * DAY);
  markUsed(paths, '2.1.340', time.now() - HOUR);
  await installPin(paths, NEW, time.now);
  assert.equal(existsSync(folderOf(paths, OLD)), false);
  assert.ok(existsSync(join(folderOf(paths, '2.1.340'), 'claude')));
  assert.equal(existsSync(join(folderOf(paths, '2.1.340'), '.users', String(process.pid))), false, 'the entry of the reused pid is removed');
});

test('a live user with this very start time protects a version unused for any time', { skip: NO_PROC }, async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  userEntry(paths, OLD, process.pid, `${process.pid} ${startOf(process.pid)}`);
  markUsed(paths, OLD, time.now() - 30 * DAY);
  await installPin(paths, NEW, time.now);
  assert.ok(existsSync(join(folderOf(paths, OLD), 'claude')));
  assert.ok(existsSync(join(folderOf(paths, OLD), '.users', String(process.pid))), 'a live entry is not removed');
});

test('a version without a live user is deleted only after more than 24 hours since its last use', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, '2.1.330');
  place(paths, '2.1.331');
  place(paths, '2.1.332');
  markUsed(paths, '2.1.330', time.now() - DAY + 1);
  markUsed(paths, '2.1.331', time.now() - DAY);
  markUsed(paths, '2.1.332', time.now() - DAY - 1);
  await installPin(paths, NEW, time.now);
  assert.deepEqual(readdirSync(paths.binDir).sort(), ['2.1.330', '2.1.331', NEW]);
  assert.equal(lastUsed(paths, '2.1.330'), String(time.now() - DAY + 1), 'the mark of a kept version is not refreshed by the cleanup');
});

test('a version without a last-use mark is kept when first seen, marked, and its day starts then', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, '2.1.330');
  await installPin(paths, NEW, time.now);
  assert.ok(existsSync(join(folderOf(paths, '2.1.330'), 'claude')), 'left by code without the mark: kept');
  assert.equal(lastUsed(paths, '2.1.330'), String(time.now()));
  // A later install, after a day and a bit: now it is old enough.
  time.set(time.now() + DAY + 1);
  place(paths, '2.1.349');
  rmSync(folderOf(paths, NEW), { recursive: true });
  await installPin(paths, '2.1.350', time.now);
  assert.equal(existsSync(folderOf(paths, '2.1.330')), false);
  assert.ok(existsSync(folderOf(paths, '2.1.349')), 'but 2.1.349, first seen just now, is kept');
});

test('the cleanup of an install waits for the lock too, so it does not delete a version a user is registering', { skip: NO_PROC }, async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  markUsed(paths, OLD, time.now() - 5 * DAY);
  const lock = join(paths.binDir, '.lock');
  writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  let done = false;
  const pending = installPin(paths, NEW, time.now).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(done, false);
  assert.ok(existsSync(join(folderOf(paths, OLD), 'claude')), 'nothing deleted while the lock is held');
  // The holder registers its use of 2.1.347 and lets go.
  userEntry(paths, OLD, process.pid, `${process.pid} ${startOf(process.pid)}`);
  rmSync(lock);
  await pending;
  assert.ok(existsSync(join(folderOf(paths, OLD), 'claude')), 'the cleanup saw the user registered under the lock');
  assert.equal(existsSync(lock), false);
});

test('stale .trash-* folders left by a crashed cleanup are removed by the next one', async () => {
  const paths = scratch();
  const time = clock();
  mkdirSync(join(paths.binDir, '.trash-999-abcd'), { recursive: true });
  writeFileSync(join(paths.binDir, '.trash-999-abcd', 'claude'), 'half deleted');
  place(paths, OLD);
  markUsed(paths, OLD, time.now() - 2 * DAY);
  await installPin(paths, NEW, time.now);
  assert.deepEqual(readdirSync(paths.binDir), [NEW], 'neither the stale trash nor the unused version is left');
});

test('a binary in place whose use cannot be written is still returned, and ensureBinary neither asks nor downloads', async () => {
  const paths = scratch();
  place(paths, OLD);
  // `.users` is a file, so no entry can be written under it; the binary itself is still there.
  writeFileSync(join(folderOf(paths, OLD), '.users'), 'in the way');
  assert.equal(await installedBinary(paths, { version: OLD }), join(folderOf(paths, OLD), 'claude'));
  place(paths, '2.1.300');
  writeFileSync(join(folderOf(paths, '2.1.300'), '.users'), 'in the way');
  assert.equal(await previousBinary(paths, { version: '2.1.301' }), join(folderOf(paths, '2.1.300'), 'claude'));
  const asked: string[] = [];
  const fetch = (async () => { throw new Error('no fetch expected'); }) as typeof globalThis.fetch;
  assert.equal(await ensureBinary(paths, { fetch, platform: 'linux-x64', version: OLD, confirm: async (q) => { asked.push(q); return false; } }), join(folderOf(paths, OLD), 'claude'));
  assert.deepEqual(asked, [], 'no download question');
});

test('registering a use never recreates a version folder that a cleanup removed', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  // The lock stays busy, so the registration does not depend on it.
  writeFileSync(lockOf(paths), `${process.pid} held\n`, { flag: 'wx' });
  assert.equal(await installedBinary(paths, { version: OLD, now: time.now, lockWaitMs: 50 }), join(folderOf(paths, OLD), 'claude'));
  // Six minutes later the use is written again; the cleanup removes the folder just as this starts.
  time.set(time.now() + 6 * 60_000);
  let armed = true;
  const racing = () => {
    if (armed) {
      armed = false;
      rmSync(folderOf(paths, OLD), { recursive: true });
    }
    return time.now();
  };
  assert.equal(await installedBinary(paths, { version: OLD, now: racing, lockWaitMs: 50 }), undefined);
  assert.equal(existsSync(folderOf(paths, OLD)), false, 'no version folder without its claude');
});

test('a cleanup that races a registration keeps the version: a user that appeared after the check is found after the rename', { skip: NO_PROC }, async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  markUsed(paths, OLD, time.now() - 5 * DAY);
  // The cleanup has looked for users (none) and is about to rename the folder when this process registers.
  let armed = true;
  const racing = () => {
    if (armed) {
      armed = false;
      userEntry(paths, OLD, process.pid, `${process.pid} ${startOf(process.pid)}`);
    }
    return time.now();
  };
  await installPin(paths, NEW, racing);
  assert.ok(existsSync(join(folderOf(paths, OLD), 'claude')), 'the version stays whole');
  assert.ok(existsSync(join(folderOf(paths, OLD), '.users', String(process.pid))));
  assert.deepEqual(readdirSync(paths.binDir).sort(), [OLD, NEW]);
});

test('where /proc cannot be read, a pid that answers kill 0 counts as alive and a dead one does not', async () => {
  const paths = scratch();
  const time = clock();
  const noProc = tempDir('ppc-noproc-');
  for (const version of ['2.1.340', '2.1.341', '2.1.342']) {
    place(paths, version);
    markUsed(paths, version, time.now() - 5 * DAY);
  }
  const dead = deadPid();
  // A start time that would not match on Linux, an init process (EPERM for a user that is not root), and a dead pid.
  userEntry(paths, '2.1.340', process.pid, `${process.pid} 1`);
  userEntry(paths, '2.1.341', 1, '1 1');
  userEntry(paths, '2.1.342', dead, `${dead} 1`);
  await installPin(paths, NEW, time.now, { procRoot: noProc });
  assert.ok(existsSync(join(folderOf(paths, '2.1.340'), 'claude')), 'this live process is a user although its start time cannot be compared');
  assert.ok(existsSync(join(folderOf(paths, '2.1.341'), 'claude')), 'a process that exists but cannot be signalled (EPERM) counts as alive too');
  assert.equal(existsSync(folderOf(paths, '2.1.342')), false, 'a dead pid is no user');
  // The entry this process writes has no start time there.
  assert.equal(await installedBinary(paths, { version: NEW, now: time.now, procRoot: noProc }), binaryPathOf(paths, NEW));
  assert.equal(readFileSync(join(folderOf(paths, NEW), '.users', String(process.pid)), 'utf8'), `${process.pid}\n`);
});

test('clean: a folder whose check fails does not stop the cleaning of the others', async () => {
  const paths = scratch();
  const time = clock();
  const versions = ['2.1.330', '2.1.331', '2.1.332', '2.1.333', '2.1.334', '2.1.335'];
  for (const version of versions) {
    place(paths, version);
    markUsed(paths, version, time.now() - 5 * DAY);
  }
  // `.users/<pid>` is a folder with something in it: reading it as an entry fails, and removing it as a dead one fails.
  mkdirSync(join(folderOf(paths, '2.1.330'), '.users', '777'), { recursive: true });
  writeFileSync(join(folderOf(paths, '2.1.330'), '.users', '777', 'x'), 'x');
  await installPin(paths, NEW, time.now);
  assert.ok(existsSync(join(folderOf(paths, '2.1.330'), 'claude')), 'the failing folder is kept');
  assert.deepEqual(readdirSync(paths.binDir).sort(), ['2.1.330', NEW], 'every other unused folder was removed');
});

test('sweep: a use registration removes the records of dead processes and of reused pids from its version folder, keeping live ones', { skip: NO_PROC }, async () => {
  const paths = scratch();
  place(paths, OLD);
  const dead = deadPid();
  userEntry(paths, OLD, dead, `${dead} 12345`);
  userEntry(paths, OLD, 1_999_999_999, '1999999999 1');
  userEntry(paths, OLD, process.ppid, `${process.ppid} ${startOf(process.ppid)}`);
  const reused = process.ppid === 1 ? 2 : 1;
  // A start time that is not that process's: pid 1 may well have started at tick 1.
  userEntry(paths, OLD, reused, `${reused} ${Number(startOf(reused)) + 7}`);
  writeFileSync(join(folderOf(paths, OLD), '.users', 'junk'), 'not a record');
  assert.equal(await installedBinary(paths, { version: OLD }), join(folderOf(paths, OLD), 'claude'));
  assert.deepEqual(readdirSync(join(folderOf(paths, OLD), '.users')).sort(), [String(process.pid), String(process.ppid)].sort(), 'only the live users remain');
});

test('sweep: an empty record of a live process (being written) is kept, an empty record of a dead one is removed', async () => {
  const paths = scratch();
  place(paths, OLD);
  const dead = deadPid();
  userEntry(paths, OLD, dead, '');
  userEntry(paths, OLD, process.ppid, '');
  await installedBinary(paths, { version: OLD });
  assert.deepEqual(readdirSync(join(folderOf(paths, OLD), '.users')).sort(), [String(process.pid), String(process.ppid)].sort());
});

test('sweep: where there is no /proc a registration still removes the records of dead pids', async () => {
  const paths = scratch();
  place(paths, OLD);
  const dead = deadPid();
  userEntry(paths, OLD, dead, `${dead}`);
  await installedBinary(paths, { version: OLD, procRoot: emptyProc() });
  assert.deepEqual(readdirSync(join(folderOf(paths, OLD), '.users')), [String(process.pid)]);
});

test('sweep: the cleanup of an install removes the dead records of the versions it keeps', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, '2.1.340');
  markUsed(paths, '2.1.340', time.now() - HOUR);
  const dead = deadPid();
  userEntry(paths, '2.1.340', dead, `${dead} 12345`);
  await installPin(paths, NEW, time.now);
  assert.ok(existsSync(join(folderOf(paths, '2.1.340'), 'claude')));
  assert.deepEqual(readdirSync(join(folderOf(paths, '2.1.340'), '.users')), []);
});

test('without /proc, a use record of a live pid with another start time (a reused pid) is no user, and one with the same start time is', async () => {
  const paths = scratch();
  const time = clock();
  for (const version of ['2.1.340', '2.1.341']) {
    place(paths, version);
    markUsed(paths, version, time.now() - 5 * DAY);
  }
  userEntry(paths, '2.1.340', process.pid, `${process.pid} 1`);
  userEntry(paths, '2.1.341', process.pid, `${process.pid} 2`);
  await installPin(paths, NEW, time.now, { procRoot: noProc(), processStart: () => '2' });
  assert.equal(existsSync(folderOf(paths, '2.1.340')), false, 'started at another time: the pid was reused');
  assert.ok(existsSync(join(folderOf(paths, '2.1.341'), 'claude')), 'the same start: this process still uses it');
});
