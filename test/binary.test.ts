import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import * as lib from '../src/binary.ts';
import { binaryPath, DownloadDeclined, claudePlatform, ensureBinary, installedBinary, newerVersion, PinReplaced, PINNED, previousBinary, replacedMessage } from '../src/binary.ts';
import { CLAUDE_CODE_VERSION, dataPaths } from '../src/env.ts';
import { fakeClaudeSource, fakePackage, tar } from './fixtures/tarball.ts';
import { gzipSync } from 'node:zlib';
import { scratch as tempDir } from './fixtures/scratch.ts';

const URL_X64 = `https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-${CLAUDE_CODE_VERSION}.tgz`;

function scratch() {
  return dataPaths(tempDir('ppc-binary-'));
}

/** A fetch that answers `body` and records every URL it was asked for. */
function stubFetch(body: Buffer | (() => Response)) {
  const urls: string[] = [];
  const fetch = (async (url: string | URL) => {
    urls.push(String(url));
    await new Promise((r) => setTimeout(r, 20));
    return typeof body === 'function' ? body() : new Response(new Uint8Array(body));
  }) as typeof globalThis.fetch;
  return { fetch, urls };
}

const pinned = (integrity: string) => ({ 'linux-x64': { integrity } });

// The values themselves are checked where they matter: `npm run conformance` downloads the pin and checks it against
// them, and the pin script (scripts/pin-claude-code.ts) writes them from Anthropic's signed manifest.
test('PINNED holds an npm integrity and the sizes of both Linux packages of the pinned Claude Code', () => {
  assert.match(CLAUDE_CODE_VERSION, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(PINNED).sort(), ['linux-arm64', 'linux-x64']);
  for (const pin of Object.values(PINNED)) {
    assert.match(pin.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    assert.ok(Number.isSafeInteger(pin.bytes) && pin.bytes! > 0 && Number.isSafeInteger(pin.unpacked) && pin.unpacked! > pin.bytes!);
  }
});

test('claudePlatform names x64 and arm64 Linux and refuses anything else', () => {
  assert.equal(claudePlatform('linux', 'x64', false), 'linux-x64');
  assert.equal(claudePlatform('linux', 'arm64', false), 'linux-arm64');
  assert.throws(() => claudePlatform('darwin', 'arm64', false), /darwin-arm64.*linux-x64, linux-arm64/);
  assert.throws(() => claudePlatform('linux', 'x64', true), /musl.*linux-x64, linux-arm64/);
});

test('binaryPath is the pinned version folder under binDir', () => {
  const paths = dataPaths('/data');
  assert.equal(binaryPath(paths), `/data/bin/${CLAUDE_CODE_VERSION}/claude`);
});

test('ensureBinary downloads, checks and installs the pinned binary, removing other versions', async () => {
  const paths = scratch();
  mkdirSync(join(paths.binDir, '2.1.200'), { recursive: true });
  writeFileSync(join(paths.binDir, '2.1.200', 'claude'), 'old');
  // Unused for more than a day: only then is a version removed.
  writeFileSync(join(paths.binDir, '2.1.200', '.last-used'), String(Date.now() - 25 * 3600_000));
  const pkg = fakePackage();
  const { fetch, urls } = stubFetch(pkg.tgz);
  const said: string[] = [];
  const bin = await ensureBinary(paths, { fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity), say: (t) => said.push(t) });
  assert.equal(bin, binaryPath(paths));
  assert.deepEqual(urls, [URL_X64]);
  assert.equal(statSync(bin).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(paths.binDir), [CLAUDE_CODE_VERSION]);
  // The installing process is a user of what it installed: its entry and the mark of its last use sit beside the binary.
  assert.deepEqual(readdirSync(join(paths.binDir, CLAUDE_CODE_VERSION)).sort(), ['.last-used', '.users', 'claude']);
  assert.deepEqual(said, [`Downloading Claude Code ${CLAUDE_CODE_VERSION} (linux-x64)…`, `Claude Code ${CLAUDE_CODE_VERSION} is ready.`]);
});

test('an install removes a crashed download\'s temp file, but not one another process may still be writing', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const stale = join(paths.binDir, '.claude-1-dead');
  const fresh = join(paths.binDir, '.claude-2-busy');
  writeFileSync(stale, 'partial');
  writeFileSync(fresh, 'partial');
  const hourAgo = new Date(Date.now() - 2 * 3600_000);
  utimesSync(stale, hourAgo, hourAgo);
  const pkg = fakePackage();
  await ensureBinary(paths, { fetch: stubFetch(pkg.tgz).fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity) });
  assert.deepEqual(readdirSync(paths.binDir).sort(), ['.claude-2-busy', CLAUDE_CODE_VERSION]);
});

test('ensureBinary gives up on a download that stalls', async () => {
  const paths = scratch();
  const pkg = fakePackage();
  // A body that never ends, unless the request is cancelled.
  const stalled = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
    start(controller) { init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason)); },
  }))) as typeof fetch;
  await assert.rejects(ensureBinary(paths, { fetch: stalled, platform: 'linux-x64', pinned: pinned(pkg.integrity), downloadTimeoutMs: 50 }),
    { message: 'The Claude Code download took longer than 0 minutes; try again' });
  assert.equal(existsSync(binaryPath(paths)), false);
});

test('a binary that already answered with the pinned version is not run again until it changes', async () => {
  const paths = scratch();
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  const runs = join(paths.data, 'runs');
  writeFileSync(binaryPath(paths), `#!/bin/sh\necho x >> '${runs}'\necho "${CLAUDE_CODE_VERSION} (Claude Code)"\n`, { mode: 0o700 });
  for (let i = 0; i < 3; i++) await ensureBinary(paths, { fetch: stubFetch(Buffer.alloc(0)).fetch, platform: 'linux-x64' });
  assert.equal(readFileSync(runs, 'utf8'), 'x\n');
});

test('previousBinary finds the newest version a former pin left behind, only when its binary reports that version', async () => {
  const paths = scratch();
  assert.equal(await previousBinary(paths), undefined);
  const place = (folder: string, reports = folder) => {
    mkdirSync(join(paths.binDir, folder), { recursive: true });
    writeFileSync(join(paths.binDir, folder, 'claude'), fakeClaudeSource(reports), { mode: 0o700 });
  };
  place('2.1.300');
  place('2.1.332');
  place('2.1.333', '9.9.9');
  place('not-a-version');
  assert.equal(await previousBinary(paths), join(paths.binDir, '2.1.332', 'claude'));
  place(CLAUDE_CODE_VERSION);
  assert.equal(await previousBinary(paths), join(paths.binDir, '2.1.332', 'claude'), 'the pin itself is not a previous binary');
  // A pin moved back from a bad release must not keep running it.
  place('99.0.0');
  assert.equal(await previousBinary(paths), join(paths.binDir, '2.1.332', 'claude'), 'a version newer than the pin is not a previous binary');
});

test('ensureBinary keeps a good binary without fetching', async () => {
  const paths = scratch();
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), fakeClaudeSource(), { mode: 0o700 });
  const fetch = (async () => { throw new Error('no fetch expected'); }) as typeof globalThis.fetch;
  const said: string[] = [];
  assert.equal(await ensureBinary(paths, { fetch, platform: 'linux-x64', say: (t) => said.push(t) }), binaryPath(paths));
  assert.deepEqual(said, []);
});

test('ensureBinary replaces a binary at the pin that reports another version', async () => {
  const paths = scratch();
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), fakeClaudeSource('2.1.1'), { mode: 0o700 });
  const pkg = fakePackage();
  const { fetch, urls } = stubFetch(pkg.tgz);
  await ensureBinary(paths, { fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity) });
  assert.equal(urls.length, 1);
});

test('concurrent ensures share one download', async () => {
  const paths = scratch();
  const pkg = fakePackage();
  const { fetch, urls } = stubFetch(pkg.tgz);
  const options = { fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity) };
  const [a, b, c] = await Promise.all([ensureBinary(paths, options), ensureBinary(paths, options), ensureBinary(paths, options)]);
  assert.equal(urls.length, 1);
  assert.equal(a, b);
  assert.equal(b, c);
  assert.ok(existsSync(a));
});

/** Asserts that a failed ensure left nothing in binDir. */
async function refuses(paths: ReturnType<typeof scratch>, options: Parameters<typeof ensureBinary>[1], message: RegExp) {
  await assert.rejects(ensureBinary(paths, options), message);
  assert.deepEqual(existsSync(paths.binDir) ? readdirSync(paths.binDir) : [], []);
}

test('ensureBinary refuses bytes that do not match the pin, naming both hashes', async () => {
  const paths = scratch();
  const pkg = fakePackage();
  const { fetch } = stubFetch(pkg.tgz);
  const expected = PINNED['linux-x64']!.integrity;
  const message = new RegExp(`expected ${expected.replace(/[+/]/g, '\\$&')}.*got ${pkg.integrity.replace(/[+/]/g, '\\$&')}`);
  await refuses(paths, { fetch, platform: 'linux-x64' }, message);
});

test('ensureBinary refuses a body over the limit, by its length or as it streams', async () => {
  const paths = scratch();
  const big = stubFetch(() => new Response('x', { headers: { 'content-length': String(401 * 1024 * 1024) } }));
  await refuses(paths, { fetch: big.fetch, platform: 'linux-x64' }, /larger than 400 MB/);
  const stream = stubFetch(() => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024)); },
  })));
  await refuses(paths, { fetch: stream.fetch, platform: 'linux-x64', maxBytes: 64 * 1024 }, /larger than 0 MB/);
});

test('ensureBinary refuses a failed download', async () => {
  const paths = scratch();
  const { fetch } = stubFetch(() => new Response('nope', { status: 404, statusText: 'Not Found' }));
  await refuses(paths, { fetch, platform: 'linux-x64' }, /404/);
});

test('ensureBinary refuses a package without package/claude', async () => {
  const paths = scratch();
  const pkg = fakePackage({ entries: [{ name: 'package/package.json', body: '{}' }] });
  const { fetch } = stubFetch(pkg.tgz);
  await refuses(paths, { fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity) }, /no package\/claude/);
});

test('ensureBinary refuses a truncated archive', async () => {
  const paths = scratch();
  const whole = tar([{ name: 'package/claude', body: fakeClaudeSource() }]);
  const tgz = gzipSync(whole.subarray(0, 700));
  const { sri } = await import('./fixtures/tarball.ts');
  const { fetch } = stubFetch(tgz);
  await refuses(paths, { fetch, platform: 'linux-x64', pinned: pinned(sri(tgz)) }, /truncated/);
});

test('ensureBinary finds the binary under a ustar prefix', async () => {
  const paths = scratch();
  const { sri } = await import('./fixtures/tarball.ts');
  const tgz = gzipSync(tar([{ prefix: 'package', name: 'claude', body: fakeClaudeSource() }]));
  const { fetch } = stubFetch(tgz);
  assert.ok(existsSync(await ensureBinary(paths, { fetch, platform: 'linux-x64', pinned: pinned(sri(tgz)) })));
});

test('ensureBinary refuses a binary that reports another version', async () => {
  const paths = scratch();
  const pkg = fakePackage({ version: '2.1.299' });
  const { fetch } = stubFetch(pkg.tgz);
  await refuses(paths, { fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity) }, new RegExp(`reports 2\\.1\\.299, expected ${CLAUDE_CODE_VERSION.replaceAll('.', '\\.')}$`));
});

test('ensureBinary refuses a platform without a pin', async () => {
  const paths = scratch();
  const { fetch, urls } = stubFetch(Buffer.alloc(0));
  await refuses(paths, { fetch, platform: 'linux-x64', pinned: {} }, /no pinned Claude Code for linux-x64/);
  assert.deepEqual(urls, []);
});

test('ensureBinary asks before a download, with its size, and downloads nothing on a no', async () => {
  const paths = scratch();
  const pkg = fakePackage();
  const { fetch, urls } = stubFetch(pkg.tgz);
  const asked: string[] = [];
  const pins = { 'linux-x64': { integrity: pkg.integrity, bytes: 129_023_077, unpacked: 285_810_498 } };
  await assert.rejects(ensureBinary(paths, { fetch, platform: 'linux-x64', pinned: pins, confirm: async (q) => { asked.push(q); return false; } }), DownloadDeclined);
  assert.deepEqual(asked, [`Claude Code ${CLAUDE_CODE_VERSION} needs a one-time download of about 123 MB (273 MB on disk). Download it now? (y/n)`]);
  assert.deepEqual(urls, []);
  assert.equal(existsSync(binaryPath(paths)), false);

  // A yes downloads it; once it is in place, nothing asks again.
  await ensureBinary(paths, { fetch, platform: 'linux-x64', pinned: pins, confirm: async (q) => { asked.push(q); return true; } });
  assert.deepEqual(urls, [URL_X64]);
  await ensureBinary(paths, { fetch, platform: 'linux-x64', pinned: pins, confirm: async (q) => { asked.push(q); return true; } });
  assert.equal(asked.length, 2);
});

test('installedBinary finds the pinned binary without downloading, and nothing for a missing or other-version binary', async () => {
  const paths = scratch();
  assert.equal(await installedBinary(paths), undefined);
  assert.equal(existsSync(paths.binDir), false, 'looking creates nothing');
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), fakeClaudeSource('2.1.1'), { mode: 0o700 });
  assert.equal(await installedBinary(paths), undefined);
  writeFileSync(binaryPath(paths) + '.new', fakeClaudeSource(), { mode: 0o700 });
  const { renameSync } = await import('node:fs');
  renameSync(binaryPath(paths) + '.new', binaryPath(paths));
  assert.equal(await installedBinary(paths), binaryPath(paths));
});

// --- Several pi sessions with different pins share one data folder (shared-binary-cleanup S1-S6). ---

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const OLD = '2.1.347';
const NEW = '2.1.348';

/** A clock the test moves. */
function clock(start = Date.now()) {
  let t = start;
  return { now: () => t, set: (value: number) => { t = value; } };
}

/** The fake binary of `version` in its folder, as a pin of that version left it. */
function place(paths: ReturnType<typeof scratch>, version: string, reports = version) {
  mkdirSync(join(paths.binDir, version), { recursive: true });
  writeFileSync(join(paths.binDir, version, 'claude'), fakeClaudeSource(reports), { mode: 0o700 });
}

const folderOf = (paths: ReturnType<typeof scratch>, version: string) => join(paths.binDir, version);
const markUsed = (paths: ReturnType<typeof scratch>, version: string, at: number) => writeFileSync(join(folderOf(paths, version), '.last-used'), String(at));
const lastUsed = (paths: ReturnType<typeof scratch>, version: string) => readFileSync(join(folderOf(paths, version), '.last-used'), 'utf8');
function userEntry(paths: ReturnType<typeof scratch>, version: string, pid: number, content: string) {
  mkdirSync(join(folderOf(paths, version), '.users'), { recursive: true });
  writeFileSync(join(folderOf(paths, version), '.users', String(pid)), content);
}
/** The pid of a process that has exited (and was reaped). */
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid!;
/** Whether this system has no /proc (not Linux): the tests that need a process start time skip there. */
const NO_PROC = !existsSync('/proc/self/stat') ? 'there is no /proc on this system, so no process start time' : false;
/** Field 22 of /proc/<pid>/stat, parsed independently of the code under test. */
const startOf = (pid: number) => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ')[19]!;

/** Installs `version` as the pin of a session, from a stub registry. */
async function installPin(paths: ReturnType<typeof scratch>, version: string, now?: () => number, extra: Partial<Parameters<typeof ensureBinary>[1]> = {}) {
  const pkg = fakePackage({ version });
  return ensureBinary(paths, { fetch: stubFetch(pkg.tgz).fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity), version, ...(now ? { now } : {}), ...extra });
}

test('S6: a version in use by a live process keeps its binary when another session installs a newer pin', async () => {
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

const binaryPathOf = (paths: ReturnType<typeof scratch>, version: string) => binaryPath(paths, version);

test('S1: resolving a binary records its user with the process start time, and the time of its last use', { skip: NO_PROC }, async () => {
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

test('S1: a user whose process is gone does not protect a version unused for more than a day, and its entry is removed', async () => {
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

test('S1: a pid that was reused by another process (another start time) does not protect a version', { skip: NO_PROC }, async () => {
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

test('S1: a live user with this very start time protects a version unused for any time', { skip: NO_PROC }, async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  userEntry(paths, OLD, process.pid, `${process.pid} ${startOf(process.pid)}`);
  markUsed(paths, OLD, time.now() - 30 * DAY);
  await installPin(paths, NEW, time.now);
  assert.ok(existsSync(join(folderOf(paths, OLD), 'claude')));
  assert.ok(existsSync(join(folderOf(paths, OLD), '.users', String(process.pid))), 'a live entry is not removed');
});

test('S1: a version without a live user is deleted only after more than 24 hours since its last use', async () => {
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

test('S2: a version without a last-use mark is kept when first seen, marked, and its day starts then', async () => {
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

test('S3: registering a use waits for a lock held by a live process, then goes on and leaves no lock', async () => {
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

test('S3: the cleanup of an install waits for the lock too, so it does not delete a version a user is registering', { skip: NO_PROC }, async () => {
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

test('S3: a lock whose process is dead, or that is older than ten minutes, is taken over', async () => {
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

test('S3: concurrent registrations and installs leave one consistent folder and no lock', async () => {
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

test('S3: stale .trash-* folders left by a crashed cleanup are removed by the next one', async () => {
  const paths = scratch();
  const time = clock();
  mkdirSync(join(paths.binDir, '.trash-999-abcd'), { recursive: true });
  writeFileSync(join(paths.binDir, '.trash-999-abcd', 'claude'), 'half deleted');
  place(paths, OLD);
  markUsed(paths, OLD, time.now() - 2 * DAY);
  await installPin(paths, NEW, time.now);
  assert.deepEqual(readdirSync(paths.binDir), [NEW], 'neither the stale trash nor the unused version is left');
});

test('S3: the download is still checked against the pin and its --version before any version is removed', async () => {
  const paths = scratch();
  const time = clock();
  place(paths, OLD);
  markUsed(paths, OLD, time.now() - 5 * DAY);
  const pkg = fakePackage({ version: '2.1.299' });
  await assert.rejects(ensureBinary(paths, { fetch: stubFetch(pkg.tgz).fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity), version: NEW, now: time.now }), /reports 2\.1\.299, expected 2\.1\.348$/);
  assert.deepEqual(readdirSync(paths.binDir), [OLD]);
  await assert.rejects(ensureBinary(paths, { fetch: stubFetch(fakePackage({ version: NEW }).tgz).fetch, platform: 'linux-x64', pinned: pinned('sha512-nope'), version: NEW, now: time.now }), /does not match its pin/);
  assert.deepEqual(readdirSync(paths.binDir), [OLD]);
});

test('S4: newerVersion names an installed version newer than the pin whose binary reports it, and nothing else', async () => {
  const paths = scratch();
  assert.equal(await newerVersion(paths, { version: OLD }), undefined);
  place(paths, '2.1.340');
  place(paths, '2.1.360', '9.9.9');
  place(paths, 'not-a-version');
  assert.equal(await newerVersion(paths, { version: OLD }), undefined, 'older, other-reporting and misnamed folders do not count');
  place(paths, NEW);
  place(paths, '2.1.349');
  assert.equal(await newerVersion(paths, { version: OLD }), '2.1.349', 'the newest');
  assert.equal(await newerVersion(paths, { version: '2.1.349' }), undefined, 'the pin itself is not newer than the pin');
});

test('S4: the message of a replaced pin names both versions', () => {
  assert.equal(replacedMessage(OLD, NEW), 'Claude Code 2.1.347 was replaced by an update from another pi session (2.1.348 is installed). Restart this session to use it.');
});

test('S5: ensureBinary does not download a pin older than an installed version; it says the pin was replaced', async () => {
  const paths = scratch();
  place(paths, NEW);
  const asked: string[] = [];
  const pkg = fakePackage({ version: OLD });
  const { fetch, urls } = stubFetch(pkg.tgz);
  const error = await ensureBinary(paths, { fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity), version: OLD, confirm: async (q) => { asked.push(q); return true; } }).catch((e) => e);
  assert.ok(error instanceof PinReplaced);
  assert.equal(error.message, 'Claude Code 2.1.347 was replaced by an update from another pi session (2.1.348 is installed). Restart this session to use it.');
  assert.deepEqual(urls, [], 'nothing downloaded');
  assert.deepEqual(asked, [], 'nothing asked');
  assert.equal(existsSync(folderOf(paths, OLD)), false);
  assert.ok(existsSync(join(folderOf(paths, NEW), 'claude')), 'the newer version is untouched');
});

// --- Follow-up: the lock takeover, the use records under contention, and systems without /proc (S8-S10). ---

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const lockOf = (paths: ReturnType<typeof scratch>) => join(paths.binDir, '.lock');

test('S8: two takers that both judged the same lock stale never hold the lock together', async () => {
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

test('S8: a holder taken over after a hang does not remove its successor\'s lock when it lets go', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  let releaseHung!: () => void;
  const hungGoesOn = new Promise<void>((r) => { releaseHung = r; });
  let hungInside = false;
  const hung = lib.withBinaryLock(paths, async () => { hungInside = true; await hungGoesOn; });
  while (!hungInside) await sleep(5);
  // The hung holder's lock is over ten minutes old: another session takes it over.
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(lockOf(paths), old, old);
  let releaseSuccessor!: () => void;
  const successorGoesOn = new Promise<void>((r) => { releaseSuccessor = r; });
  let successorInside = false;
  const successor = lib.withBinaryLock(paths, async () => { successorInside = true; await successorGoesOn; });
  while (!successorInside) await sleep(5);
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

test('S8: letting go removes the lock of this process only', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  await lib.withBinaryLock(paths, async () => {
    // Someone else's lock took its place (after a takeover): this holder must not remove it.
    rmSync(lockOf(paths));
    writeFileSync(lockOf(paths), `${process.pid} someone-else\n`);
  });
  assert.deepEqual(existsSync(lockOf(paths)) && readFileSync(lockOf(paths), 'utf8'), `${process.pid} someone-else\n`);
});

test('S8: a takeover that sets a stale lock aside leaves nothing, and a later cleanup removes leftover .lock.stale-* files over ten minutes old', async () => {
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

test('S9: a lock busy for longer than the wait does not make registration skip: the use is recorded and the path returned', async () => {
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

test('S9: ensureBinary of an installed pin records its use too when the lock stays busy', async () => {
  const paths = scratch();
  place(paths, OLD);
  writeFileSync(lockOf(paths), `${process.pid} held\n`, { flag: 'wx' });
  const fetch = (async () => { throw new Error('no fetch expected'); }) as typeof globalThis.fetch;
  assert.equal(await ensureBinary(paths, { fetch, platform: 'linux-x64', version: OLD, lockWaitMs: 100 }), join(folderOf(paths, OLD), 'claude'));
  assert.ok(existsSync(join(folderOf(paths, OLD), '.users', String(process.pid))));
});

test('S9: a binary in place whose use cannot be written is still returned, and ensureBinary neither asks nor downloads', async () => {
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

test('S9: registering a use never recreates a version folder that a cleanup removed', async () => {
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

test('S9: a cleanup that races a registration keeps the version: a user that appeared after the check is found after the rename', { skip: NO_PROC }, async () => {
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

test('S10: where /proc cannot be read, a pid that answers kill 0 counts as alive and a dead one does not', async () => {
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

// --- Review hardening S1: the lock names its holder (pid, start time, token), is kept alive by a heartbeat, and a takeover never destroys a live lock. ---

const ago = (ms: number) => new Date(Date.now() - ms);
const age = (file: string, ms: number) => utimesSync(file, ago(ms), ago(ms));
const emptyProc = () => tempDir('ppc-noproc-');
const eperm = () => Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
const hexToken = '[0-9a-f]{16}';

test('S1 lock: it records the pid, the process start time and a random token of its holder, a different token each time', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const seen: string[] = [];
  for (let i = 0; i < 2; i++) await lib.withBinaryLock(paths, async () => { seen.push(readFileSync(lockOf(paths), 'utf8')); });
  for (const content of seen) assert.match(content, new RegExp(`^${process.pid} ${startOf(process.pid)} ${hexToken}\\n$`));
  assert.notEqual(seen[0], seen[1]);
  assert.equal(existsSync(lockOf(paths)), false);
});

test('S1 lock: where there is no /proc the start time is recorded as unknown', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  await lib.withBinaryLock(paths, async () => { assert.match(readFileSync(lockOf(paths), 'utf8'), new RegExp(`^${process.pid} - ${hexToken}\\n$`)); }, { procRoot: emptyProc() });
});

test('S1 lock: a lock whose pid is alive but started at another time (a reused pid) is stale', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  // Fresh, and its pid is this very live process; only the start time says it is not the holder.
  writeFileSync(lockOf(paths), `${process.pid} 1 ${'a'.repeat(16)}\n`);
  let ran = false;
  await lib.withBinaryLock(paths, async () => { ran = true; }, { lockWaitMs: 300 });
  assert.equal(ran, true);
  assert.deepEqual(readdirSync(paths.binDir), [], 'taken over, and nothing left behind');
});

test('S1 lock: a lock whose pid and start time match a live process is kept while its heartbeat is fresh', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const content = `${process.pid} ${startOf(process.pid)} ${'b'.repeat(16)}\n`;
  writeFileSync(lockOf(paths), content);
  age(lockOf(paths), 5_000);
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 200 }), /holds the lock/);
  assert.equal(readFileSync(lockOf(paths), 'utf8'), content);
});

test('S1 lock: a lock of a live holder with no heartbeat for over 30 seconds is stale', { skip: NO_PROC }, async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${process.pid} ${startOf(process.pid)} ${'c'.repeat(16)}\n`);
  age(lockOf(paths), 2 * 60_000);
  let ran = false;
  await lib.withBinaryLock(paths, async () => { ran = true; }, { lockWaitMs: 300 });
  assert.equal(ran, true, 'two minutes without a heartbeat is not a 10-minute wait any more');
  assert.deepEqual(readdirSync(paths.binDir), []);
});

test('S1 lock: an empty or unparseable lock is stale after a few seconds, and left alone while it is young (being written)', async () => {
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

test('S1 lock: a crash between creating the lock and writing it does not block registration', async () => {
  const paths = scratch();
  place(paths, OLD);
  writeFileSync(lockOf(paths), '');
  age(lockOf(paths), 10_000);
  assert.equal(await installedBinary(paths, { version: OLD, lockWaitMs: 300 }), join(folderOf(paths, OLD), 'claude'));
  assert.equal(existsSync(lockOf(paths)), false, 'the empty lock was taken over, not waited for');
});

test('S1 lock: the holder refreshes its lock while it holds it, and stops when it lets go', async () => {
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

test('S1 lock: a holder that heartbeats is not taken over by a waiter, however long it holds', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  // A wide margin between heartbeat and stale time, so a busy machine's stalls do not let the waiter in.
  const seams = { heartbeatMs: 20, lockStaleMs: 1_500 };
  let inside = 0;
  let most = 0;
  const hold = async () => { most = Math.max(most, ++inside); await sleep(600); inside--; };
  await Promise.all([
    lib.withBinaryLock(paths, hold, seams),
    sleep(50).then(() => lib.withBinaryLock(paths, hold, { ...seams, lockWaitMs: 5_000 })),
  ]);
  assert.equal(most, 1);
});

test('S1 lock: a live legacy lock (<pid> <token>, written by a release without heartbeat) is kept past the stale time, and taken over after 10 minutes', async () => {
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

test('S1 lock: a holder that stops heartbeating (hung) is taken over once its lock is older than the stale time', async () => {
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

test('S1 takeover: when hard links are not supported, a live lock that was set aside by mistake is put back whole, not destroyed', async () => {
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

test('S1 takeover: a live lock set aside by mistake is put back with a hard link when they work', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${deadPid()}\n`);
  const live = `${process.pid} - ${'e'.repeat(16)}\n`;
  const beforeSetAside = async () => { rmSync(lockOf(paths)); writeFileSync(lockOf(paths), live); };
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { procRoot: emptyProc(), lockWaitMs: 200, beforeSetAside }), /holds the lock/);
  assert.equal(readFileSync(lockOf(paths), 'utf8'), live);
  assert.deepEqual(readdirSync(paths.binDir), ['.lock']);
});

test('S1 takeover: a lock another process created in the gap is not overwritten, and the one set aside is not deleted', async () => {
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

test('S1 takeover: a lock whose holder heartbeat between the judgement and the set-aside is put back, not taken', { skip: NO_PROC }, async () => {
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

test('S1 clean: a folder whose check fails does not stop the cleaning of the others', async () => {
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

test('S1 sweep: a use registration removes the records of dead processes and of reused pids from its version folder, keeping live ones', { skip: NO_PROC }, async () => {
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

test('S1 sweep: an empty record of a live process (being written) is kept, an empty record of a dead one is removed', async () => {
  const paths = scratch();
  place(paths, OLD);
  const dead = deadPid();
  userEntry(paths, OLD, dead, '');
  userEntry(paths, OLD, process.ppid, '');
  await installedBinary(paths, { version: OLD });
  assert.deepEqual(readdirSync(join(folderOf(paths, OLD), '.users')).sort(), [String(process.pid), String(process.ppid)].sort());
});

test('S1 lock: a legacy two-field lock (<pid> <token>) of a live process is kept, of a dead one taken over', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const lock = join(paths.binDir, '.lock');
  writeFileSync(lock, `${process.pid} 1234567890123456\n`);
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 200 }), /holds the lock/);
  writeFileSync(lock, `${deadPid()} 0123456789abcdef\n`);
  await lib.withBinaryLock(paths, async () => {}, { lockWaitMs: 2000 });
  assert.equal(existsSync(lock), false);
});

test('S1 lock: the heartbeat does not keep the process alive after release', () => {
  const src = new URL('../src/binary.ts', import.meta.url).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { withBinaryLock } from ${JSON.stringify(src)};
     import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'; import { join } from 'node:path'; import { tmpdir } from 'node:os';
     const root = mkdtempSync(join(tmpdir(), 'ppc-hb-')); const d = join(root, 'bin'); mkdirSync(d);
     await withBinaryLock({ binDir: d }, async () => {}, { heartbeatMs: 60_000 });
     rmSync(root, { recursive: true, force: true });`], { timeout: 5000 });
  assert.equal(r.status, 0, String(r.stderr));
});

test('S1 sweep: where there is no /proc a registration still removes the records of dead pids', async () => {
  const paths = scratch();
  place(paths, OLD);
  const dead = deadPid();
  userEntry(paths, OLD, dead, `${dead}`);
  await installedBinary(paths, { version: OLD, procRoot: emptyProc() });
  assert.deepEqual(readdirSync(join(folderOf(paths, OLD), '.users')), [String(process.pid)]);
});

test('S1 sweep: the cleanup of an install removes the dead records of the versions it keeps', async () => {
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

// --- S2 (trace): the binary's few events reach a callback; binary.ts does not depend on the trace. ---

type Noted = { event: string; fields: Record<string, unknown> };
const noter = () => {
  const events: Noted[] = [];
  return { events, note: (event: string, fields: Record<string, unknown> = {}) => { events.push({ event, fields }); } };
};

test('S2 trace: a lock that is free gives no event; a wait for a live holder records its length and that nothing was taken over', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  const free = noter();
  await lib.withBinaryLock(paths, async () => {}, { note: free.note });
  assert.deepEqual(free.events, [], 'no wait, nothing to say');

  const waiting = noter();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const holder = lib.withBinaryLock(paths, async () => { await held; });
  await sleep(50);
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

test('S2 trace: taking over a lock records the wait, that it was taken over and why (holder gone, untouched, unreadable)', async () => {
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

test('S2 trace: a wait that runs out records the timeout before the error', async () => {
  const paths = scratch();
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(lockOf(paths), `${process.pid} ${NO_PROC ? '-' : startOf(process.pid)} bbbb\n`);
  const timed = noter();
  await assert.rejects(lib.withBinaryLock(paths, async () => {}, { note: timed.note, lockWaitMs: 150 }), /holds the lock/);
  assert.equal(timed.events.length, 1);
  assert.deepEqual({ ...timed.events[0]!.fields, waitMs: undefined }, { waitMs: undefined, tookOver: false, outcome: 'timeout' });
});

test('S2 trace: registering a use records that it was registered and how many dead records it swept; a use not written again records nothing', { skip: NO_PROC }, async () => {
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

test('S2 trace: the cleanup of an install records the folders it removed and the records it swept', async () => {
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

test('S2 trace: a callback that throws never changes what the binary functions do', async () => {
  const paths = scratch();
  place(paths, OLD);
  const throwing = () => { throw new Error('observer broke'); };
  assert.equal(await installedBinary(paths, { version: OLD, note: throwing }), join(folderOf(paths, OLD), 'claude'));
  await lib.withBinaryLock(paths, async () => {}, { note: throwing });
});
