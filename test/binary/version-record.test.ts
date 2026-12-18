// The answer of `claude --version` for a binary file is kept in the data folder, so a later pi start runs no probe for a file that did not change.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as lib from '../../src/binary.ts';
import { binaryPath, ensureBinary, installedBinary, newerVersion, previousBinary } from '../../src/binary.ts';
import { CLAUDE_CODE_VERSION } from '../../src/env.ts';
import { scriptTest as test } from '../fixtures/platform.ts';
import { fakePackage } from '../fixtures/tarball.ts';
import { scratch, stubFetch, OLD } from '../fixtures/binary-store.ts';

const exec = promisify(execFile);
const START = new URL('../fixtures/start-binary-check.ts', import.meta.url).pathname;

type Paths = ReturnType<typeof scratch>;
type Answers = { installed?: string; previous?: string; newer?: string };

/** A stand-in that logs each `--version` run to `runs` (the file's size is the probe count) and reports `reports`. */
const counting = (paths: Paths, reports: string, tail = '') => `#!/bin/sh\nif [ "$1" = --version ]; then echo x >> '${join(paths.data, 'runs')}'; echo "${reports} (Claude Code)"; exit 0; fi\n${tail}`;
const probes = (paths: Paths) => (existsSync(join(paths.data, 'runs')) ? readFileSync(join(paths.data, 'runs'), 'utf8').length / 2 : 0);

function put(paths: Paths, version: string, source: string) {
  mkdirSync(join(paths.binDir, version), { recursive: true });
  writeFileSync(binaryPath(paths, version), source, { mode: 0o700 });
}

/** A pi start: a new process that asks what a session start and a first turn ask. */
async function start(paths: Paths): Promise<Answers> {
  const { stdout } = await exec(process.execPath, [START, paths.data], { encoding: 'utf8' });
  return JSON.parse(stdout) as Answers;
}

const RECORD = (paths: Paths) => join(paths.data, 'binary-versions.json');

test('a second pi start with an unchanged binary runs no `--version`, and a first start runs one per binary file', async () => {
  const paths = scratch();
  put(paths, CLAUDE_CODE_VERSION, counting(paths, CLAUDE_CODE_VERSION));
  put(paths, OLD, counting(paths, OLD));
  const first = await start(paths);
  assert.equal(first.installed, binaryPath(paths));
  assert.equal(first.previous, binaryPath(paths, OLD));
  assert.equal(probes(paths), 2, 'the pin and the former pin, once each, however many places asked');
  const second = await start(paths);
  assert.deepEqual(second, first, 'the same answers');
  assert.equal(probes(paths), 2, 'and no probe at all');
});

test('a binary file that changed or was replaced is probed again, and a record for its old state is never used', async () => {
  const paths = scratch();
  put(paths, CLAUDE_CODE_VERSION, counting(paths, CLAUDE_CODE_VERSION));
  assert.equal((await start(paths)).installed, binaryPath(paths));
  assert.equal(probes(paths), 1);
  // Another size: the file is not the one the record was made for. It reports another version now, so it is not used.
  put(paths, CLAUDE_CODE_VERSION, counting(paths, '2.0.0', '# replaced\n'));
  assert.equal((await start(paths)).installed, undefined, 'the answer of the old file does not carry over');
  assert.equal(probes(paths), 2, 'it was asked again');
  // The old file comes back (the same bytes, a new file): asked again, and used for what it reports.
  put(paths, CLAUDE_CODE_VERSION, counting(paths, CLAUDE_CODE_VERSION));
  assert.equal((await start(paths)).installed, binaryPath(paths));
  assert.equal(probes(paths), 3);
  // A record that was copied from another path is not for this file.
  const other = scratch();
  put(other, CLAUDE_CODE_VERSION, counting(other, '2.0.0'));
  writeFileSync(RECORD(other), readFileSync(RECORD(paths)));
  assert.equal((await start(other)).installed, undefined, 'the record names another path');
  assert.equal(probes(other), 1);
  // A file that is gone: nothing is answered, and nothing is run.
  const gone = scratch();
  assert.equal((await start(gone)).installed, undefined);
  assert.equal(probes(gone), 0);
});

test('a record that cannot be read or is not what the extension writes means probe, and the probe repairs it', async () => {
  for (const damage of ['{ not json', '[]', '"text"', JSON.stringify({ [binaryPath(scratch())]: 1 }), '', null]) {
    const paths = scratch();
    put(paths, CLAUDE_CODE_VERSION, counting(paths, CLAUDE_CODE_VERSION));
    await start(paths);
    assert.equal(probes(paths), 1);
    if (damage === null) {
      // Unreadable: a folder where the file should be.
      rmSync(RECORD(paths));
      mkdirSync(RECORD(paths));
    } else {
      writeFileSync(RECORD(paths), damage);
    }
    const again = await start(paths);
    assert.equal(again.installed, binaryPath(paths), String(damage));
    assert.equal(probes(paths), 2, `${damage}: probed again`);
    if (damage !== null) {
      assert.equal((await start(paths)).installed, binaryPath(paths));
      assert.equal(probes(paths), 2, `${damage}: and repaired, so the next start runs none`);
    }
  }
});

test('a record names the file by inode, size and modification time, and one for another identity is not believed', async () => {
  const paths = scratch();
  put(paths, CLAUDE_CODE_VERSION, counting(paths, CLAUDE_CODE_VERSION));
  await start(paths);
  const record = JSON.parse(readFileSync(RECORD(paths), 'utf8')) as Record<string, { file: string; version: string }>;
  const entry = record[binaryPath(paths)]!;
  assert.match(entry.file, /^\d+:\d+:[\d.]+$/, 'the record names the file by inode, size and modification time');
  assert.equal(entry.version, CLAUDE_CODE_VERSION);
  // The same path with another identity (written by hand): probed.
  record[binaryPath(paths)] = { ...entry, file: '1:2:3' };
  writeFileSync(RECORD(paths), JSON.stringify(record));
  await start(paths);
  assert.equal(probes(paths), 2);
});

test('a download is recorded as checked, so the first start after it runs no probe', async () => {
  const paths = scratch();
  const pkg = fakePackage({ entries: [{ name: 'package/claude', body: counting(paths, CLAUDE_CODE_VERSION) }] });
  const bin = await ensureBinary(paths, { fetch: stubFetch(pkg.tgz).fetch, pinned: { 'linux-x64': { integrity: pkg.integrity } }, platform: 'linux-x64' });
  assert.equal(probes(paths), 1, 'the install checked the download once');
  assert.equal((await start(paths)).installed, bin);
  assert.equal(probes(paths), 1, 'and the first start asked nothing: the file is the one that was checked');
});

test('callers that ask at the same time on a first start share one probe per file, and each caller answers as before', async () => {
  const paths = scratch();
  put(paths, CLAUDE_CODE_VERSION, `#!/bin/sh\necho x >> '${join(paths.data, 'runs')}'\nsleep 0.3\necho "${CLAUDE_CODE_VERSION} (Claude Code)"\n`);
  put(paths, OLD, counting(paths, '2.0.0'));
  put(paths, '99.0.0', counting(paths, '99.0.0'));
  const bin = binaryPath(paths);
  const answers = await Promise.all([lib.checkedVersion(paths, bin), installedBinary(paths), lib.checkedVersion(paths, bin), previousBinary(paths), newerVersion(paths)]);
  assert.deepEqual(answers, [CLAUDE_CODE_VERSION, bin, CLAUDE_CODE_VERSION, undefined, '99.0.0'], 'a former pin that reports another version is not used');
  assert.equal(probes(paths), 3, 'the pin, the former pin and the newer one, once each');
  assert.deepEqual(await start(paths), { installed: bin, newer: '99.0.0' }, 'the same answers in the next start');
  assert.equal(probes(paths), 3, 'from the records, also for the file that reported another version');
});

test('a binary that does not run is probed on every start: only a version it reported is kept', async () => {
  const paths = scratch();
  put(paths, CLAUDE_CODE_VERSION, `#!/bin/sh\necho x >> '${join(paths.data, 'runs')}'\nexit 1\n`);
  assert.equal((await start(paths)).installed, undefined);
  assert.equal((await start(paths)).installed, undefined);
  assert.equal(probes(paths), 2);
  assert.ok(!existsSync(RECORD(paths)) || !(binaryPath(paths) in JSON.parse(readFileSync(RECORD(paths), 'utf8'))));
});
