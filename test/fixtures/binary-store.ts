// What the tests of src/binary.ts share: a data folder in a scratch directory, a stub registry, and the fake binaries and use records of a version folder.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureBinary } from '../../src/binary.ts';
import { dataPaths } from '../../src/env.ts';
import { fakeClaudeSource, fakePackage } from './tarball.ts';
import { scratch as tempDir } from './scratch.ts';

export function scratch() {
  return dataPaths(tempDir('ppc-binary-'));
}

/** A fetch that answers `body` and records every URL it was asked for. */
export function stubFetch(body: Buffer | (() => Response)) {
  const urls: string[] = [];
  const fetch = (async (url: string | URL) => {
    urls.push(String(url));
    await new Promise((r) => setTimeout(r, 20));
    return typeof body === 'function' ? body() : new Response(new Uint8Array(body));
  }) as typeof globalThis.fetch;
  return { fetch, urls };
}

export const pinned = (integrity: string) => ({ 'linux-x64': { integrity } });

/** Asserts that a failed ensure left nothing in binDir. */
export async function refuses(paths: ReturnType<typeof scratch>, options: Parameters<typeof ensureBinary>[1], message: RegExp) {
  await assert.rejects(ensureBinary(paths, options), message);
  assert.deepEqual(existsSync(paths.binDir) ? readdirSync(paths.binDir) : [], []);
}


export const HOUR = 3600_000;

export const DAY = 24 * HOUR;

export const OLD = '2.1.347';

export const NEW = '2.1.348';

/** A clock the test moves. */
export function clock(start = Date.now()) {
  let t = start;
  return { now: () => t, set: (value: number) => { t = value; } };
}

/** The fake binary of `version` in its folder, as a pin of that version left it. */
export function place(paths: ReturnType<typeof scratch>, version: string, reports = version) {
  mkdirSync(join(paths.binDir, version), { recursive: true });
  writeFileSync(join(paths.binDir, version, 'claude'), fakeClaudeSource(reports), { mode: 0o700 });
}

export const folderOf = (paths: ReturnType<typeof scratch>, version: string) => join(paths.binDir, version);

export const markUsed = (paths: ReturnType<typeof scratch>, version: string, at: number) => writeFileSync(join(folderOf(paths, version), '.last-used'), String(at));

export function userEntry(paths: ReturnType<typeof scratch>, version: string, pid: number, content: string) {
  mkdirSync(join(folderOf(paths, version), '.users'), { recursive: true });
  writeFileSync(join(folderOf(paths, version), '.users', String(pid)), content);
}

/** The pid of a process that has exited (and was reaped). */
export const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid!;

/** Whether this system has no /proc (not Linux): the tests that need a process start time skip there. */
export const NO_PROC = !existsSync('/proc/self/stat') ? 'there is no /proc on this system, so no process start time' : false;

/** Field 22 of /proc/<pid>/stat, parsed independently of the code under test. */
export const startOf = (pid: number) => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ')[19]!;

/** Installs `version` as the pin of a session, from a stub registry. */
export async function installPin(paths: ReturnType<typeof scratch>, version: string, now?: () => number, extra: Partial<Parameters<typeof ensureBinary>[1]> = {}) {
  const pkg = fakePackage({ version });
  return ensureBinary(paths, { fetch: stubFetch(pkg.tgz).fetch, platform: 'linux-x64', pinned: pinned(pkg.integrity), version, ...(now ? { now } : {}), ...extra });
}


export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const lockOf = (paths: ReturnType<typeof scratch>) => join(paths.binDir, '.lock');


export const ago = (ms: number) => new Date(Date.now() - ms);

export const emptyProc = () => tempDir('ppc-noproc-');

// Without /proc (macOS, Windows) a process's start time comes from the system, so a reused pid is told from the holder.
export const noProc = emptyProc;
