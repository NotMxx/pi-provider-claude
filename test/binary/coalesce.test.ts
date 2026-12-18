// Concurrent registrations of a use in one process share one registration (one lock, one record); other processes still see the record.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scriptTest as test } from '../fixtures/platform.ts';
import { installedBinary, previousBinary } from '../../src/binary.ts';
import { scratch, OLD, NO_PROC, startOf, place, folderOf, lockOf, clock } from '../fixtures/binary-store.ts';

type Noted = { event: string; fields: Record<string, unknown> };
const noter = () => {
  const events: Noted[] = [];
  return { events, note: (event: string, fields: Record<string, unknown> = {}) => { events.push({ event, fields }); } };
};
const entryOf = (paths: ReturnType<typeof scratch>, version: string, pid = process.pid) => join(folderOf(paths, version), '.users', String(pid));

test('concurrent registrations in one process make one registration, take the lock once, and all resolve the same binary', { skip: NO_PROC }, async () => {
  const paths = scratch();
  place(paths, OLD);
  const seen = noter();
  const bin = join(folderOf(paths, OLD), 'claude');
  const results = await Promise.all(Array.from({ length: 6 }, () => installedBinary(paths, { version: OLD, note: seen.note })));
  assert.deepEqual(results, Array(6).fill(bin));
  assert.deepEqual(seen.events, [{ event: 'binary-use', fields: { version: OLD, registered: true, swept: 0 } }], 'one record written, and no caller waited for the lock');
  assert.equal(readFileSync(entryOf(paths, OLD), 'utf8'), `${process.pid} ${startOf(process.pid)}\n`, 'the record is the one a single call writes');
  assert.deepEqual(readdirSync(folderOf(paths, OLD)).sort(), ['.last-used', '.users', 'claude']);
  assert.equal(existsSync(lockOf(paths)), false, 'no lock is left');
});

test('registrations of different versions in one process are not shared', async () => {
  const paths = scratch();
  place(paths, OLD);
  place(paths, '2.1.300');
  const [a, b] = await Promise.all([installedBinary(paths, { version: OLD }), previousBinary(paths, { version: OLD })]);
  assert.equal(a, join(folderOf(paths, OLD), 'claude'));
  assert.equal(b, join(folderOf(paths, '2.1.300'), 'claude'));
  assert.ok(existsSync(entryOf(paths, OLD)) && existsSync(entryOf(paths, '2.1.300')));
});

test('a second pi process still sees the record of each process, while both register concurrently under the one lock', { timeout: 30_000 }, async () => {
  const paths = scratch();
  place(paths, OLD);
  const script = `
    import { installedBinary } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../src/binary.ts')).href)};
    const paths = JSON.parse(process.argv[1]);
    const out = await Promise.all([1, 2, 3, 4].map(() => installedBinary(paths, { version: ${JSON.stringify(OLD)} })));
    console.log(JSON.stringify({ pid: process.pid, out }));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(paths)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  const exited = new Promise<number | null>((r) => child.on('exit', r));
  const bin = join(folderOf(paths, OLD), 'claude');
  const mine = await Promise.all([1, 2, 3, 4].map(() => installedBinary(paths, { version: OLD })));
  assert.deepEqual(mine, Array(4).fill(bin));
  assert.equal(await exited, 0);
  const theirs = JSON.parse(stdout) as { pid: number; out: unknown[] };
  assert.deepEqual(theirs.out, Array(4).fill(bin));
  assert.deepEqual(readdirSync(join(folderOf(paths, OLD), '.users')).sort(), [String(process.pid), String(theirs.pid)].sort());
  assert.match(readFileSync(entryOf(paths, OLD, theirs.pid), 'utf8'), new RegExp(`^${theirs.pid}( \\d+)?\\n$`));
  assert.equal(existsSync(lockOf(paths)), false, 'no lock is left');
});

test('a registration that cannot write its record is shared too: every caller still gets the binary, and a busy lock does not stop them', async () => {
  const paths = scratch();
  place(paths, OLD);
  writeFileSync(join(folderOf(paths, OLD), '.users'), 'in the way');
  const bin = join(folderOf(paths, OLD), 'claude');
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => installedBinary(paths, { version: OLD }))), Array(3).fill(bin));
  rmSync(join(folderOf(paths, OLD), '.users'));
  writeFileSync(lockOf(paths), `${process.pid} held\n`, { flag: 'wx' });
  const started = Date.now();
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => installedBinary(paths, { version: OLD, lockWaitMs: 100 }))), Array(3).fill(bin));
  assert.ok(Date.now() - started < 1_500, 'one wait for the busy lock, not three');
  assert.ok(existsSync(entryOf(paths, OLD)));
  assert.equal(readFileSync(lockOf(paths), 'utf8'), `${process.pid} held\n`, 'the busy lock is left alone');
});

test('callers that arrive while a registration runs get its answer: a binary removed meanwhile is false for all of them', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  let removed = false;
  // The clock is read while the record is written; the folder goes away then, as a cleanup would remove it.
  const racing = () => {
    if (!removed) { removed = true; rmSync(folderOf(paths, OLD), { recursive: true, force: true }); }
    return time.now();
  };
  const results = await Promise.all([1, 2, 3].map(() => installedBinary(paths, { version: OLD, now: racing })));
  assert.deepEqual(results, [undefined, undefined, undefined]);
  assert.equal(existsSync(folderOf(paths, OLD)), false, 'the folder is not created again');
});

test('a finished registration is not remembered: when the record is gone, the next call writes it again', async () => {
  const paths = scratch();
  place(paths, OLD);
  const bin = join(folderOf(paths, OLD), 'claude');
  await Promise.all([1, 2, 3].map(() => installedBinary(paths, { version: OLD })));
  rmSync(entryOf(paths, OLD));
  assert.equal(await installedBinary(paths, { version: OLD }), bin);
  assert.ok(existsSync(entryOf(paths, OLD)), 'written again');
  // And one that found the binary gone does not make a later call, with the binary back, wait for or return that answer.
  rmSync(folderOf(paths, OLD), { recursive: true });
  place(paths, OLD);
  rmSync(entryOf(paths, OLD), { force: true });
  assert.equal(await installedBinary(paths, { version: OLD }), bin);
});
