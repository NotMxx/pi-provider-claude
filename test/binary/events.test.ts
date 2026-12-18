// The binary's few events reach a callback; binary.ts does not depend on the trace.
import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptTest as test } from '../fixtures/platform.ts';
import * as lib from '../../src/binary.ts';
import { installedBinary } from '../../src/binary.ts';
import { scratch, HOUR, DAY, OLD, NEW, clock, place, folderOf, markUsed, userEntry, deadPid, NO_PROC, startOf, installPin, sleep, lockOf } from '../fixtures/binary-store.ts';
import { until } from '../fixtures/until.ts';


type Noted = { event: string; fields: Record<string, unknown> };

const noter = () => {
  const events: Noted[] = [];
  return { events, note: (event: string, fields: Record<string, unknown> = {}) => { events.push({ event, fields }); } };
};

test('trace: a lock that is free gives no event; a wait for a live holder records its length and that nothing was taken over', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const free = noter();
  await lib.withBinaryLock(paths, async () => {}, { note: free.note });
  assert.deepEqual(free.events, [], 'no wait, nothing to say');

  const waiting = noter();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let holding = false;
  const holder = lib.withBinaryLock(paths, async () => { holding = true; await held; });
  await until(() => holding, 'the holder to take the lock');
  const waiter = lib.withBinaryLock(paths, async () => {}, { note: waiting.note });
  await sleep(150);
  release();
  await holder;
  await waiter;
  assert.equal(waiting.events.length, 1);
  assert.equal(waiting.events[0]!.event, 'binary-lock');
  const { waitMs, tookOver, outcome, ...rest } = waiting.events[0]!.fields;
  assert.ok(typeof waitMs === 'number' && waitMs >= 100 && waitMs < 5_000, `waited ${waitMs}`);
  assert.deepEqual({ tookOver, outcome, ...rest }, { tookOver: false, outcome: 'acquired' });
});

test('trace: taking over a lock records the wait, that it was taken over and why (holder gone, untouched, unreadable)', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const gone = noter();
  writeFileSync(lockOf(paths), `${deadPid()}\n`);
  await lib.withBinaryLock(paths, async () => {}, { note: gone.note, lockWaitMs: 2000 });
  assert.equal(gone.events.length, 1);
  assert.deepEqual({ ...gone.events[0]!.fields, waitMs: undefined }, { waitMs: undefined, tookOver: true, reason: 'holder-gone', outcome: 'acquired' });

  const untouched = noter();
  writeFileSync(lockOf(paths), `${process.pid} ${NO_PROC ? '-' : startOf(process.pid)} aaaa\n`);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockOf(paths), old, old);
  await lib.withBinaryLock(paths, async () => {}, { note: untouched.note, lockWaitMs: 2000 });
  assert.equal(untouched.events[0]!.fields.reason, 'untouched');

  const unreadable = noter();
  writeFileSync(lockOf(paths), '');
  utimesSync(lockOf(paths), old, old);
  await lib.withBinaryLock(paths, async () => {}, { note: unreadable.note, lockWaitMs: 2000 });
  assert.equal(unreadable.events[0]!.fields.reason, 'unreadable');
});

test('trace: a wait that runs out records the timeout before the error', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${process.pid} ${NO_PROC ? '-' : startOf(process.pid)} bbbb\n`);
  const timed = noter();
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { note: timed.note, lockWaitMs: 150 }), /holds the lock/);
  assert.equal(timed.events.length, 1);
  assert.deepEqual({ ...timed.events[0]!.fields, waitMs: undefined }, { waitMs: undefined, tookOver: false, outcome: 'timeout' });
});

test('trace: registering a use records that it was registered and how many dead records it swept; a use not written again records nothing', { skip: NO_PROC }, async () => {
  const paths = scratch();
  place(paths, OLD);
  const dead = deadPid();
  userEntry(paths, OLD, dead, `${dead} 12345`);
  userEntry(paths, OLD, 1_999_999_999, '1999999999 1');
  const first = noter();
  assert.ok(await installedBinary(paths, { version: OLD, note: first.note }));
  assert.deepEqual(first.events, [{ event: 'binary-use', fields: { version: OLD, registered: true, swept: 2 } }]);
  const again = noter();
  assert.ok(await installedBinary(paths, { version: OLD, note: again.note }));
  assert.deepEqual(again.events, [], 'the record is fresh: nothing was written');
});

test('trace: the cleanup of an install records the folders it removed and the records it swept', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, '2.1.330');
  markUsed(paths, '2.1.330', time.now() - 5 * DAY);
  place(paths, '2.1.331');
  markUsed(paths, '2.1.331', time.now() - 5 * DAY);
  place(paths, '2.1.340');
  markUsed(paths, '2.1.340', time.now() - HOUR);
  const dead = deadPid();
  userEntry(paths, '2.1.340', dead, `${dead} 12345`);
  const cleaned = noter();
  await installPin(paths, NEW, time.now, { note: cleaned.note });
  const clean = cleaned.events.find((e) => e.event === 'binary-clean');
  assert.ok(clean, JSON.stringify(cleaned.events));
  assert.deepEqual(clean!.fields, { removedFolders: 2, removedTrash: 0, sweptRecords: 1 });
  assert.deepEqual(cleaned.events.filter((e) => e.event === 'binary-clean').length, 1);
});

test('trace: a callback that throws never changes what the binary functions do', async () => {
  const paths = scratch();
  place(paths, OLD);
  const throwing = () => { throw new Error('observer broke'); };
  assert.equal(await installedBinary(paths, { version: OLD, note: throwing }), join(folderOf(paths, OLD), 'claude'));
  await lib.withBinaryLock(paths, async () => {}, { note: throwing });
});
