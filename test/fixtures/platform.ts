// What a test needs to know of the system it runs on, so the suite runs on Linux, macOS and Windows runners.
// Linux is the stable platform; macOS and Windows are experimental, and the suite cannot yet prove all of it on Windows.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { test as nodeTest } from 'node:test';

/**
 * Why a test that starts the stand-in Claude Code (`test/fixtures/fake-claude*.mjs`, a script) is skipped on Windows, or false
 * elsewhere: Windows starts a program by its file name and cannot start a `.mjs` script as `claude.exe`; a native stand-in
 * (for example a Node single-executable build) is what would let those tests run there.
 */
export const SCRIPT_FAKES: string | false = process.platform === 'win32' ? 'the stand-in Claude Code is a script, which Windows cannot start as claude.exe' : false;

/**
 * The platform to give code that takes one, for a test of what Linux and Windows both do and macOS does not (a sign-in that is
 * only in a file, the text of the sign-in check): this system's, unless it is macOS, which runs those tests as Linux. The tests of
 * macOS's own behaviour say `'darwin'`.
 */
export const NOT_MAC: string = process.platform === 'darwin' ? 'linux' : process.platform;

/** Why a test of POSIX file modes, links or permissions is skipped on Windows, or false elsewhere. */
export const POSIX_ONLY: string | false = process.platform === 'win32' ? 'POSIX file modes, links and permissions do not exist on Windows' : false;

/**
 * Why a test that renames a file over one another handle has open is skipped on Windows, or false elsewhere: Windows refuses
 * the rename (EPERM) while the old file is open, as it did for the synchronous write before, so a reader that polls the file
 * while it is replaced can only be tested where a rename replaces an open file.
 */
export const REPLACE_OPEN_FILE: string | false = process.platform === 'win32' ? 'Windows will not replace a file that another handle has open' : false;

/**
 * `node:test`'s `test`, skipped on Windows because the test needs the stand-in Claude Code to start (see `SCRIPT_FAKES`). The
 * same call forms as `test(name, fn)` and `test(name, options, fn)`.
 */
export const scriptTest = ((name: string, ...rest: unknown[]) => {
  if (!SCRIPT_FAKES) return (nodeTest as any)(name, ...rest);
  const fn = rest.at(-1);
  const options = typeof rest[0] === 'object' && rest[0] !== null ? rest[0] : {};
  return (nodeTest as any)(name, { ...options, skip: SCRIPT_FAKES }, fn);
}) as typeof nodeTest;

/** The file's permission bits are `expected` (checked where the system has them: not on Windows). */
export function assertMode(file: string, expected: number, message?: string): void {
  if (POSIX_ONLY) return;
  assert.equal(statSync(file).mode & 0o777, expected, message);
}

/**
 * Why a test that runs gpg for real (the pin script's) is skipped, or false when gpg is there: Windows runners may not have it on the
 * PATH. CI sets `PI_PROVIDER_CLAUDE_REQUIRE_GPG=1` where gpg is certain to be installed (the Linux jobs): there a missing gpg
 * throws, so the test files fail instead of skipping the tests that need it.
 */
export function gpgSkip(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | false {
  // The pin scripts that run gpg are the maintainer's, run by the update workflow on Linux; the gpg of Git for Windows reads
  // MSYS paths and refuses a Windows --homedir.
  if (platform === 'win32') return 'the pin scripts run gpg on Linux only';
  if (spawnSync('gpg', ['--version'], { stdio: 'ignore' }).status === 0) return false;
  if (env.PI_PROVIDER_CLAUDE_REQUIRE_GPG) throw new Error('gpg is not installed, and PI_PROVIDER_CLAUDE_REQUIRE_GPG says it must be: the tests that run it would be skipped');
  return 'gpg is not installed';
}

export const GPG: string | false = gpgSkip();
