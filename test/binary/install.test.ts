// What an install leaves on disk: reuse of a binary that answers, replaced pins, the version check, and the differences of macOS and Windows.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { POSIX_ONLY, scriptTest as test } from '../fixtures/platform.ts';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import * as lib from '../../src/binary.ts';
import { binaryPath, ensureBinary, installedBinary, newerVersion, PinReplaced, previousBinary, replacedMessage } from '../../src/binary.ts';
import { CLAUDE_CODE_VERSION, dataPaths } from '../../src/env.ts';
import { fakeClaudeSource, fakePackage, fakeWindowsSource } from '../fixtures/tarball.ts';
import { scratch, stubFetch, pinned, refuses, OLD, NEW, place, folderOf } from '../fixtures/binary-store.ts';


/** Installs the fake as the pin of `platform` from a stub registry, as `ensureBinary` would on that system. */
async function installOn(paths: ReturnType<typeof scratch>, platform: string, extra: Partial<Parameters<typeof ensureBinary>[1]> = {}) {
  const pkg = fakePackage({ platform });
  return ensureBinary(paths, { fetch: stubFetch(pkg.tgz).fetch, platform, pinned: { [platform]: { integrity: pkg.integrity } }, ...extra });
}

/** Windows will not rename a file over a binary that is running: `rename` onto an existing file fails with EPERM, as there. */
function windowsRename() {
  const original = fsp.rename;
  const calls: [string, string][] = [];
  mock.method(fsp, 'rename', async (from: string, to: string) => {
    calls.push([from, to]);
    if (existsSync(to) && !statSync(to).isDirectory()) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    return original(from, to);
  });
  syncBuiltinESMExports();
  return { calls, restore: () => { mock.restoreAll(); syncBuiltinESMExports(); } };
}

/** `rename` that fails with `code` for its first `times` calls on a downloaded file (`.claude-*`), as a Windows virus scanner holding it does. */
function scannedRename(code: string, times: number) {
  const original = fsp.rename;
  const calls: [string, string][] = [];
  let failed = 0;
  mock.method(fsp, 'rename', async (from: string, to: string) => {
    calls.push([from, to]);
    if (failed < times && /[\\/]\.claude-/.test(from)) { failed++; throw Object.assign(new Error(`${code}: held by a scanner`), { code }); }
    return original(from, to);
  });
  syncBuiltinESMExports();
  return { calls, restore: () => { mock.restoreAll(); syncBuiltinESMExports(); } };
}

test('binaryPath is the pinned version folder under binDir', { skip: POSIX_ONLY }, () => {
  const paths = dataPaths('/data');
  assert.equal(binaryPath(paths), `/data/bin/${CLAUDE_CODE_VERSION}/claude`);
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

test('newerVersion names an installed version newer than the pin whose binary reports it, and nothing else', async () => {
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

test('the message of a replaced pin names both versions', () => {
  assert.equal(replacedMessage(OLD, NEW), 'Claude Code 2.1.347 was replaced by an update from another pi session (2.1.348 is installed). Restart this session to use it.');
});

test('ensureBinary does not download a pin older than an installed version; it says the pin was replaced', async () => {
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

test('on Windows the package\'s claude.exe is installed as claude.exe, found again by every lookup, and recorded as in use', async () => {
  const paths = scratch();
  const pkg = fakePackage({ platform: 'win32-x64' });
  const { fetch, urls } = stubFetch(pkg.tgz);
  const bin = await ensureBinary(paths, { fetch, platform: 'win32-x64', pinned: { 'win32-x64': { integrity: pkg.integrity } } });
  assert.equal(bin, join(paths.binDir, CLAUDE_CODE_VERSION, 'claude.exe'));
  assert.deepEqual(urls, [`https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/-/claude-code-win32-x64-${CLAUDE_CODE_VERSION}.tgz`]);
  assert.deepEqual(readdirSync(join(paths.binDir, CLAUDE_CODE_VERSION)).sort(), ['.last-used', '.users', 'claude.exe']);
  assert.equal(await installedBinary(paths, { platform: 'win32-x64' }), bin);
  assert.equal(await installedBinary(paths), undefined, 'a lookup for this system\'s own binary name does not find it (Linux here)');
  place(paths, '2.1.300');
  rmSync(join(paths.binDir, '2.1.300', 'claude'));
  writeFileSync(join(paths.binDir, '2.1.300', 'claude.exe'), fakeWindowsSource('2.1.300'), { mode: 0o700 });
  assert.equal(await previousBinary(paths, { platform: 'win32-x64' }), join(paths.binDir, '2.1.300', 'claude.exe'));
  rmSync(join(paths.binDir, '2.1.300'), { recursive: true });
  place(paths, '2.1.999');
  rmSync(join(paths.binDir, '2.1.999', 'claude'));
  writeFileSync(join(paths.binDir, '2.1.999', 'claude.exe'), fakeWindowsSource('2.1.999'), { mode: 0o700 });
  assert.equal(await newerVersion(paths, { platform: 'win32-x64' }), '2.1.999');
});

test('on macOS the package\'s claude is installed as claude, as on Linux', async () => {
  const paths = scratch();
  assert.equal(await installOn(paths, 'darwin-arm64'), join(paths.binDir, CLAUDE_CODE_VERSION, 'claude'));
  assert.equal(await installedBinary(paths, { platform: 'darwin-arm64' }), join(paths.binDir, CLAUDE_CODE_VERSION, 'claude'));
});

test('a Windows package that holds only package/claude (the other system\'s name) is refused, and nothing is left behind', async () => {
  const paths = scratch();
  const pkg = fakePackage();
  await refuses(paths, { fetch: stubFetch(pkg.tgz).fetch, platform: 'win32-x64', pinned: { 'win32-x64': { integrity: pkg.integrity } } }, /no package\/claude\.exe/);
});

test('on Windows a binary that is running is replaced by moving it aside first, and the displaced file is removed (or left for the next install)', async () => {
  const paths = scratch();
  const folder = join(paths.binDir, CLAUDE_CODE_VERSION);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'claude.exe'), fakeWindowsSource('2.1.1'), { mode: 0o700 });
  // A displaced file an earlier install could not remove (it was running then).
  writeFileSync(join(folder, 'claude.exe.old-1-dead'), 'left');
  const windows = windowsRename();
  try {
    const bin = await installOn(paths, 'win32-x64');
    assert.equal(bin, join(folder, 'claude.exe'));
    assert.equal(await lib.reportedVersion(bin, paths), CLAUDE_CODE_VERSION, 'the new binary is in place');
    assert.match(windows.calls[0]![0], /\.claude-\d+-[0-9a-f]+\.exe$/, 'a downloaded file Windows can run is named for it: .exe');
    assert.deepEqual(readdirSync(folder).sort(), ['.last-used', '.users', 'claude.exe'], 'the displaced files are gone');
    // The same install on a system that does not move aside is the failure Windows would give.
    const other = scratch();
    mkdirSync(join(other.binDir, CLAUDE_CODE_VERSION), { recursive: true });
    writeFileSync(join(other.binDir, CLAUDE_CODE_VERSION, 'claude'), fakeClaudeSource('2.1.1'), { mode: 0o700 });
    await assert.rejects(installOn(other, 'linux-x64'), /operation not permitted/);
  } finally {
    windows.restore();
  }
});

test('on Windows, a displaced binary that is still running and cannot be removed does not fail the install', async () => {
  const paths = scratch();
  const folder = join(paths.binDir, CLAUDE_CODE_VERSION);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'claude.exe'), fakeWindowsSource('2.1.1'), { mode: 0o700 });
  const windows = windowsRename();
  const originalRm = fsp.rm;
  mock.method(fsp, 'rm', async (path: string, options?: object) => {
    if (String(path).includes('.old-')) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    return originalRm(path, options);
  });
  syncBuiltinESMExports();
  try {
    const bin = await installOn(paths, 'win32-x64');
    assert.equal(await lib.reportedVersion(bin, paths), CLAUDE_CODE_VERSION);
    assert.equal(readdirSync(folder).filter((n) => n.startsWith('claude.exe.old-')).length, 1, 'kept for the next install to remove');
  } finally {
    windows.restore();
  }
});

test('callers that ask for a binary\'s version while its check runs share that one check, and a file that changed is checked again', async () => {
  const paths = scratch();
  const runs = join(paths.data, 'runs');
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  const bin = binaryPath(paths);
  const script = (reports: string) => `#!/bin/sh\necho x >> '${runs}'\nsleep 0.3\necho "${reports} (Claude Code)"\n`;
  writeFileSync(bin, script(CLAUDE_CODE_VERSION), { mode: 0o700 });
  const answers = await Promise.all([lib.checkedVersion(paths, bin), lib.checkedVersion(paths, bin), installedBinary(paths), lib.newerVersion(paths, { version: '2.1.1' }), lib.checkedVersion(paths, bin)]);
  assert.deepEqual(answers, [CLAUDE_CODE_VERSION, CLAUDE_CODE_VERSION, bin, CLAUDE_CODE_VERSION, CLAUDE_CODE_VERSION]);
  assert.equal(readFileSync(runs, 'utf8'), 'x\n', 'one run answered every caller');
  assert.equal(await lib.checkedVersion(paths, bin), CLAUDE_CODE_VERSION);
  assert.equal(readFileSync(runs, 'utf8'), 'x\n', 'and a later call uses its answer');
  // The file changes (another size): the next check runs again, and so does one that asks while it runs.
  writeFileSync(bin, `${script('2.1.1')}# changed\n`, { mode: 0o700 });
  const [again, together] = await Promise.all([lib.checkedVersion(paths, bin), lib.checkedVersion(paths, bin)]);
  assert.deepEqual([again, together], ['2.1.1', '2.1.1']);
  assert.equal(readFileSync(runs, 'utf8'), 'x\nx\n');
});

test('a check that failed is shared by the callers that asked while it ran, and tried again by the next one', async () => {
  const paths = scratch();
  const runs = join(paths.data, 'runs');
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  const bin = binaryPath(paths);
  writeFileSync(bin, `#!/bin/sh\necho x >> '${runs}'\nsleep 0.2\nexit 1\n`, { mode: 0o700 });
  assert.deepEqual(await Promise.all([lib.checkedVersion(paths, bin), lib.checkedVersion(paths, bin)]), [undefined, undefined]);
  assert.equal(readFileSync(runs, 'utf8'), 'x\n');
  assert.equal(await lib.checkedVersion(paths, bin), undefined);
  assert.equal(readFileSync(runs, 'utf8'), 'x\nx\n', 'a failure is not remembered');
});

test('on Windows the install\'s rename is tried again when a scanner holds the new file (EPERM or EBUSY), and installs once it lets go', async () => {
  for (const code of ['EPERM', 'EBUSY']) {
    const paths = scratch();
    const scanner = scannedRename(code, 2);
    try {
      const bin = await installOn(paths, 'win32-x64');
      assert.equal(await lib.reportedVersion(bin, paths), CLAUDE_CODE_VERSION, code);
      assert.equal(scanner.calls.length, 3, `${code}: two refusals and the rename that worked`);
    } finally {
      scanner.restore();
    }
  }
});

test('the rename is given up after five more tries, with its own error and nothing left behind; another error, and any system but Windows, are not retried', async () => {
  const stays = scratch();
  const always = scannedRename('EPERM', 99);
  try {
    await assert.rejects(installOn(stays, 'win32-x64'), /EPERM: held by a scanner/);
    assert.equal(always.calls.length, 6);
    assert.deepEqual(readdirSync(stays.binDir).filter((n) => n.startsWith('.claude-')), [], 'the downloaded file is removed');
    assert.equal(existsSync(join(stays.binDir, CLAUDE_CODE_VERSION)), false, 'and the folder made for it');
  } finally {
    always.restore();
  }
  for (const [platform, code] of [['win32-x64', 'ENOSPC'], ['linux-x64', 'EPERM'], ['darwin-arm64', 'EBUSY']] as const) {
    const paths = scratch();
    const once = scannedRename(code, 99);
    try {
      await assert.rejects(installOn(paths, platform), new RegExp(`${code}: held by a scanner`), platform);
      assert.equal(once.calls.length, 1, `${platform} ${code}: one try`);
    } finally {
      once.restore();
    }
  }
});
