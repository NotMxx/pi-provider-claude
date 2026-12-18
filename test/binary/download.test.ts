// Downloading the pinned binary: the checks on what arrives, what is refused, and the one download that concurrent calls share.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptTest as test } from '../fixtures/platform.ts';
import { binaryPath, DownloadDeclined, ensureBinary, PINNED } from '../../src/binary.ts';
import { CLAUDE_CODE_VERSION } from '../../src/env.ts';
import { fakeClaudeSource, fakePackage, tar } from '../fixtures/tarball.ts';
import { gzipSync } from 'node:zlib';
import { scratch, stubFetch, pinned, refuses, DAY, OLD, NEW, clock, place, markUsed } from '../fixtures/binary-store.ts';
import { escapeRegExp } from '../fixtures/regexp.ts';


const URL_X64 = `https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-${CLAUDE_CODE_VERSION}.tgz`;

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
  // A body that never ends, unless the request is cancelled. A real stalled download holds its socket open, which keeps the process
  // running; this one holds a timer, because `AbortSignal.timeout` does not (Node 22 ends the run, with the test still waiting).
  const stalled = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
    start(controller) {
      const open = setTimeout(() => {}, 60_000);
      init?.signal?.addEventListener('abort', () => { clearTimeout(open); controller.error(init.signal!.reason); });
    },
  }))) as typeof fetch;
  await assert.rejects(ensureBinary(paths, { fetch: stalled, platform: 'linux-x64', pinned: pinned(pkg.integrity), downloadTimeoutMs: 50 }),
    { message: 'The Claude Code download took longer than 0 minutes; try again' });
  assert.equal(existsSync(binaryPath(paths)), false);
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

test('ensureBinary refuses bytes that do not match the pin, naming both hashes', async () => {
  const paths = scratch();
  const pkg = fakePackage();
  const { fetch } = stubFetch(pkg.tgz);
  const expected = PINNED['linux-x64']!.integrity;
  const message = new RegExp(`expected ${escapeRegExp(expected)}.*got ${escapeRegExp(pkg.integrity)}`);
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
  const { sri } = await import('../fixtures/tarball.ts');
  const { fetch } = stubFetch(tgz);
  await refuses(paths, { fetch, platform: 'linux-x64', pinned: pinned(sri(tgz)) }, /truncated/);
});

test('ensureBinary finds the binary under a ustar prefix', async () => {
  const paths = scratch();
  const { sri } = await import('../fixtures/tarball.ts');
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

test('the download is still checked against the pin and its --version before any version is removed', async () => {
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
