// The pinned Claude Code binary, downloaded only when the owner says yes from `/claude-login`: the platform package's
// tarball from the npm registry, checked against the integrity pinned here, its one binary extracted with a minimal tar
// reader, checked to report the pin, then moved into place. Nothing half-written is ever left behind.
//
// Several pi sessions can share one data folder with different pins, so `bin/` is shared state. A session records that
// it uses a version (`bin/<version>/.users/<pid>`: its pid and process start time, so a reused pid is not mistaken for
// it; and `bin/<version>/.last-used`, when). The cleanup after an install removes a version other than its pin only
// when no live process uses it and it was last used more than 24 hours ago; a folder without a mark (left by code that
// did not write them) is marked when first seen, which starts its day. The cleaning takes the lock `bin/.lock` (holding
// the pid, the process start time and a random token of its owner, which alone releases it; its holder touches it every
// few seconds, and one that is not touched for 30 s, or whose process is gone, is stale), and a folder is renamed to
// `bin/.trash-*` before it is removed, so nobody sees half of one. The records of processes that are gone are swept
// from `.users` when a use is recorded and when the cleaning looks at a folder. A use is recorded without depending on the lock (the lock is waited for, but
// a busy one does not stop the record): the entry is written only where the version folder still exists, never
// recreating one, and the cleanup looks for users again after its rename and puts the folder back when one appeared.
//
// Linux is the stable platform; macOS and Windows (x64 and arm64) are experimental. There the binary is `claude.exe` on
// Windows, a binary that is running is replaced by moving it aside first (Windows will not overwrite it), and a process's
// start time, which Linux reads from /proc, comes from `ps` (macOS) or PowerShell (Windows), so a reused pid is still told
// from the process that used a version or held the lock.
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { chmod, link, mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { CLAUDE_CODE_VERSION, claudeEnv, windowsProgram, type DataPaths } from './env.ts';
import { isAlive } from './process-tree.ts';

const run = promisify(execFile);
const unzip = promisify(gunzip);

/**
 * npm's `dist.integrity` of `@anthropic-ai/claude-code-<platform>@2.1.353`, a hash of the .tgz bytes, with the size of
 * that .tgz (the registry's Content-Range) and npm's `dist.unpackedSize`, which the owner sees before the download.
 */
export const PINNED: Record<string, { integrity: string; bytes?: number; unpacked?: number }> = {
  'linux-x64': { integrity: 'sha512-LLVrbo5J4D4//6I7dIgjByiWa11cKTS4Urj61LyE454PR8oa4jnp9xmDXqTihZ9qd6tvGhVaxwHvUBsM2htqcg==', bytes: 164_645_468, unpacked: 324_371_706 },
  'linux-arm64': { integrity: 'sha512-iMeS4NTdjNypoqMUR+m/trI72QFVaFtNxKO6WsOHksDU3K+YLNBc759A3dxiz5qfIAxsplElfzlqMQc+GU7qnQ==', bytes: 169_107_981, unpacked: 348_186_778 },
  'darwin-arm64': { integrity: 'sha512-o5vzf9VKgwPGl5M3l9OFogz26AI/xo+bL+jjc4WxizIz2wy/gGIojT3ea1nX3UaGDK9ay5Ul1G0pKhJ781eE1g==', bytes: 159_367_734, unpacked: 337_297_905 },
  'darwin-x64': { integrity: 'sha512-x95twWZLgZD3JbnD4ZCreusZGjB6X3PPU20j9LM5AFPeezBOcp5Mv1JBSj+RlrJkgisvnyhDsM63KE0mIMhzJw==', bytes: 158_530_576, unpacked: 316_101_961 },
  'win32-x64': { integrity: 'sha512-vEibuwX/lH9VOGT/A4mOSTAlNSKeduY9o0vIQSnFCKbc38Gcrs6hbIuuUKfdAllH8Me6nfO2/s/+dxrBfCM8Sg==', bytes: 167_572_197, unpacked: 326_469_337 },
  'win32-arm64': { integrity: 'sha512-0nNB1xO8VHed/BcOF1XerGyp8LvafWySE4HthCl0Kr4lVnbRuxDvxjhobbS5p50796hQxEdQEDrbfe9QlZf/bg==', bytes: 168_558_701, unpacked: 346_491_617 },
};

const MAX_BYTES = 400 * 1024 * 1024;
// The unpacked package; the binary alone is under 300 MB.
const MAX_UNPACKED = 1024 * 1024 * 1024;

/** Whether `platform` (a Node platform, or a package suffix such as `win32-x64`) is Windows. */
const isWindows = (platform: string) => platform.startsWith('win32');

/** The file name of the Claude Code binary on `platform` (default: this system's): `claude.exe` on Windows, `claude` elsewhere. */
export const binaryName = (platform: string = process.platform) => (isWindows(platform) ? 'claude.exe' : 'claude');

/** Where the binary is in the platform package's tar archive. */
export const tarEntry = (platform: string = process.platform) => `package/${binaryName(platform)}`;

/** Whether this Linux runs on musl: glibc builds of Node report the glibc version they run on. */
function isMusl(): boolean {
  if (process.platform !== 'linux') return false;
  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
  return !report.header?.glibcVersionRuntime;
}

/** The suffix of `@anthropic-ai/claude-code-<platform>`: x64 or arm64 Linux on glibc. */
export function claudePlatform(platform: string = process.platform, arch: string = process.arch, musl: boolean = isMusl()): string {
  const name = `${platform}-${arch}${musl ? '-musl' : ''}`;
  if (!musl && Object.hasOwn(PINNED, name)) return name;
  throw new Error(`Claude Code is not available for ${name}; this extension supports ${Object.keys(PINNED).join(', ')}`);
}

/** `platform` (a Node platform or a package suffix, default this system's) names the binary: `claude.exe` on Windows. */
export function binaryPath(paths: DataPaths, version: string = CLAUDE_CODE_VERSION, platform: string = process.platform): string {
  return join(paths.binDir, version, binaryName(platform));
}

/**
 * The one line that says macOS and Windows are experimental (undefined on Linux), for where an install or the status is
 * reported. `platform` is a Node platform or a package suffix such as `darwin-arm64`.
 */
export function experimentalNote(platform: string = process.platform): string | undefined {
  const system = platform.startsWith('darwin') ? 'macOS' : isWindows(platform) ? 'Windows' : undefined;
  return system && `${system} support is experimental (Linux is the stable platform): please report problems.`;
}

/** What the binary functions take besides the data folder: the pin they act for and the clock, which tests replace. */
export interface BinaryOptions {
  /** The pin (default: this package's `CLAUDE_CODE_VERSION`); a test runs two pins on one data folder with it. */
  version?: string;
  /** The time, in milliseconds, for the marks of use and the day of grace (default: `Date.now`). */
  now?: () => number;
  /**
   * The system the binary is for: a Node platform or a package suffix such as `win32-x64` (default: this system's). It names
   * the binary (`claude.exe` on Windows) and says how a process's start time is found without /proc.
   */
  platform?: string;
  /**
   * Where `/proc` is (default `/proc`); a test points it at an empty folder to run the fallback of systems without one. A
   * test that gives one also gets no start time from the system, unless it gives `processStart` too.
   */
  procRoot?: string;
  /**
   * The start time of a process, as a string of digits, when `/proc` cannot say (default: `startTimeOf` for this system,
   * which asks `ps` on macOS and PowerShell on Windows). Undefined when it is not known: the pid is then taken as the holder.
   */
  processStart?: (pid: number) => string | undefined;
  /** How long a busy lock is waited for before a use is recorded without it (default 30 s); tests lower it. */
  lockWaitMs?: number;
  /**
   * Told of the few things worth a diagnostic trace, by name and with numbers and fixed words only (`binary-lock`: a wait for
   * the lock; `binary-use`: a use recorded and the dead records swept; `binary-clean`: what a cleanup removed). It only
   * observes: one that throws changes nothing. The trace itself is the caller's, so this file does not depend on it.
   */
  note?: BinaryNote;
}

/** Receives the events of `BinaryOptions.note`. */
export type BinaryNote = (event: string, fields: Record<string, unknown>) => void;

/** The options the functions here act on, with their defaults. */
interface Context {
  now: () => number;
  platform: string;
  procRoot: string;
  processStart: (pid: number) => string | undefined;
  lockWaitMs: number;
  /** How often the holder of the lock touches it. */
  heartbeatMs: number;
  /** How long a lock may go without a touch before it is stale. */
  lockStaleMs: number;
  /** Tells the observer of `BinaryOptions.note` about an event, never failing. */
  note: BinaryNote;
  /** Puts a lock that was set aside back (a hard link); tests make it fail, as on a file system without links. */
  link: (existing: string, path: string) => Promise<void>;
  /** For tests: runs once a lock was judged stale, before it is taken over. */
  afterJudgedStale?: () => Promise<void>;
  /** For tests: runs under the takeover guard, after the judgement and before the lock is set aside. */
  beforeSetAside?: () => Promise<void>;
  /** For tests: runs once the lock was set aside, before it is checked. */
  afterSetAside?: () => Promise<void>;
}

const context = (options: BinaryOptions): Context => ({
  now: options.now ?? Date.now,
  platform: options.platform ?? process.platform,
  procRoot: options.procRoot ?? '/proc',
  processStart: options.processStart ?? (options.procRoot ? () => undefined : (pid) => ownedStartTime(pid, options.platform ?? process.platform)),
  lockWaitMs: options.lockWaitMs ?? LOCK_WAIT_MS,
  heartbeatMs: HEARTBEAT_MS,
  lockStaleMs: LOCK_STALE_MS,
  note: (event, fields) => { try { options.note?.(event, fields); } catch { /* the observer never changes what happens */ } },
  link,
});

export interface EnsureOptions extends BinaryOptions {
  fetch?: typeof fetch;
  pinned?: typeof PINNED;
  say?: (text: string) => void;
  /** Asked before a download, with its size; false downloads nothing and throws `DownloadDeclined`. */
  confirm?: (question: string) => Promise<boolean>;
  /** The largest download accepted (default 400 MB); tests lower it. */
  maxBytes?: number;
  /** How long the download may take before it is given up (default 10 minutes). */
  downloadTimeoutMs?: number;
}

const DOWNLOAD_MS = 10 * 60_000;
// The version each binary file last answered with, so it is not run again for every cold start or status poll. Only a
// good answer is kept: a check that failed for a passing reason is tried again.
const answered = new Map<string, { file: string; version: string }>();
// The checks that are running, by file and state of that file: a pi start asks from several places at once (the footer, the
// update offer, the first turn), and one `claude --version` answers all of them. A file that changed meanwhile has another key.
const checking = new Map<string, Promise<string | undefined>>();

/** Where the answers of the checks are kept across pi starts, in the data folder. */
const checksFile = (paths: DataPaths) => join(paths.data, 'binary-versions.json');

/** What names a binary file for its record: inode, size and modification time. A file that was changed or replaced has another one. */
const identityOf = (path: string): string | undefined => {
  try {
    const { ino, size, mtimeMs } = statSync(path);
    return `${ino}:${size}:${mtimeMs}`;
  } catch {
    return undefined;
  }
};

type Checks = Record<string, { file: string; version: string }>;

/** The records on disk: `{ <binary path>: { file, version } }`. A file that is missing, cannot be read or is not that shape holds nothing, and so does each entry that is not. */
function readChecks(paths: DataPaths): Checks {
  try {
    const parsed: unknown = JSON.parse(readFileSync(checksFile(paths), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const checks: Checks = {};
    for (const [path, entry] of Object.entries(parsed)) {
      const { file, version } = (entry ?? {}) as Record<string, unknown>;
      if (typeof file === 'string' && typeof version === 'string' && /^\S+$/.test(version)) checks[path] = { file, version };
    }
    return checks;
  } catch {
    return {};
  }
}

/**
 * Keeps the version `bin` reported, for the file named by `file`, in the data folder (written whole to a temporary file and
 * renamed into place, so a crash leaves the old record or the new one). Records of files that are gone are dropped. Another pi
 * session writing at the same moment can undo this one: the file is then asked again. Never fails: a record that cannot be
 * written only means the next start asks.
 */
function recordCheck(paths: DataPaths, bin: string, file: string, version: string): void {
  const target = checksFile(paths);
  const temp = `${target}.${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const checks = readChecks(paths);
    for (const path of Object.keys(checks)) if (!existsSync(path)) delete checks[path];
    checks[bin] = { file, version };
    mkdirSync(paths.data, { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify(checks), { mode: 0o600 });
    renameSync(temp, target);
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* nothing to remove */ }
  }
}

/**
 * The version the binary at `bin` reports. Asked once per file, not once per pi start: the answer is kept in memory and in the
 * data folder, keyed by the path and the file's identity (inode, size and modification time), so a file that did not change
 * is not run again, and one that was changed or replaced, or whose record cannot be read, is. Callers that ask while it runs
 * share the one check; a check that failed is not kept.
 */
export async function checkedVersion(paths: DataPaths, bin: string): Promise<string | undefined> {
  const { ino, size, mtimeMs } = statSync(bin);
  const file = `${ino}:${size}:${mtimeMs}`;
  const last = answered.get(bin);
  if (last?.file === file) return last.version;
  const kept = readChecks(paths)[bin];
  if (kept?.file === file) {
    answered.set(bin, { file, version: kept.version });
    return kept.version;
  }
  const key = `${bin}\0${file}`;
  let pending = checking.get(key);
  if (!pending) {
    pending = reportedVersion(bin, paths).then((version) => {
      // Only for the file that was asked: one replaced while it ran is asked again.
      if (version !== undefined && identityOf(bin) === file) {
        answered.set(bin, { file, version });
        recordCheck(paths, bin, file, version);
      }
      return version;
    }).finally(() => checking.delete(key));
    checking.set(key, pending);
  }
  return pending;
}

/** The version `bin` reports, or undefined when it does not run or answers something else. */
export async function reportedVersion(bin: string, paths: DataPaths): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await run(bin, ['--version'], { env: claudeEnv(paths), timeout: 15_000, windowsHide: true });
      return /^(\S+) \(Claude Code\)/.exec(stdout.trim())?.[1];
    } catch (error) {
      // A file just written can be busy for a moment while another thread forks.
      if ((error as NodeJS.ErrnoException).code === 'ETXTBSY' && attempt < 5) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      return undefined;
    }
  }
}

/** The pinned binary's path when it is in place and reports the pin, recorded as in use; never downloads (the model's turns use this). */
export async function installedBinary(paths: DataPaths, options: BinaryOptions = {}): Promise<string | undefined> {
  const version = options.version ?? CLAUDE_CODE_VERSION;
  const bin = binaryPath(paths, version, options.platform);
  if (!existsSync(bin)) return undefined;
  if ((await checkedVersion(paths, bin)) !== version) return undefined;
  return (await registerUse(paths, version, context(options))) ? bin : undefined;
}

/** The names of the version folders in `bin/`, newest first. */
function versionFolders(paths: DataPaths): string[] {
  let names: string[];
  try {
    names = readdirSync(paths.binDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  return names.filter((n) => /^\d+\.\d+\.\d+$/.test(n)).sort((a, b) => byNumber(b, a));
}

const byNumber = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

/**
 * The binary a former pin left behind, while the pin is not downloaded yet: the newest version folder older than the pin
 * whose binary reports that version, recorded as in use. A plugin update moves the pin, and turns keep running on this
 * one until the owner accepts the new download.
 */
export async function previousBinary(paths: DataPaths, options: BinaryOptions = {}): Promise<string | undefined> {
  const pin = options.version ?? CLAUDE_CODE_VERSION;
  // Only older than the pin: a pin moved back from a bad release does not keep running it.
  for (const version of versionFolders(paths).filter((n) => byNumber(n, pin) < 0)) {
    const bin = binaryPath(paths, version, options.platform);
    if (existsSync(bin) && (await checkedVersion(paths, bin)) === version && (await registerUse(paths, version, context(options)))) return bin;
  }
  return undefined;
}

/** The newest installed version newer than the pin whose binary reports it: another session's pin that replaced this one. */
export async function newerVersion(paths: DataPaths, options: BinaryOptions = {}): Promise<string | undefined> {
  const pin = options.version ?? CLAUDE_CODE_VERSION;
  for (const version of versionFolders(paths).filter((n) => byNumber(n, pin) > 0)) {
    const bin = binaryPath(paths, version, options.platform);
    if (existsSync(bin) && (await checkedVersion(paths, bin)) === version) return version;
  }
  return undefined;
}

/** What a session whose pin another session replaced is told. */
export function replacedMessage(pin: string, installed: string): string {
  return `Claude Code ${pin} was replaced by an update from another pi session (${installed} is installed). Restart this session to use it.`;
}

/** The pin of this session is older than an installed version: downloading it again would only undo the other session. */
export class PinReplaced extends Error {
  readonly pin: string;
  readonly installed: string;
  constructor(pin: string, installed: string) {
    super(replacedMessage(pin, installed));
    this.pin = pin;
    this.installed = installed;
  }
}

/** The owner said no to the download. */
export class DownloadDeclined extends Error {
  constructor() {
    super('The Claude Code download was declined');
  }
}

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));

/** The question asked before a download: what it is and how large. */
function downloadQuestion(pin: { bytes?: number; unpacked?: number }, version: string): string {
  const size = pin.bytes ? ` of about ${mb(pin.bytes)} MB${pin.unpacked ? ` (${mb(pin.unpacked)} MB on disk)` : ''}` : '';
  return `Claude Code ${version} needs a one-time download${size}. Download it now? (y/n)`;
}

const inFlight = new Map<string, Promise<string>>();

/**
 * The pinned binary's path, downloading it first when it is missing or reports another version, and recorded as in use.
 * When a newer version is installed (another session's pin), it downloads nothing and throws `PinReplaced`.
 */
export function ensureBinary(paths: DataPaths, options: EnsureOptions = {}): Promise<string> {
  const bin = binaryPath(paths, options.version, options.platform);
  let pending = inFlight.get(bin);
  if (!pending) {
    pending = ensure(paths, bin, options).finally(() => inFlight.delete(bin));
    inFlight.set(bin, pending);
  }
  return pending;
}

async function ensure(paths: DataPaths, bin: string, options: EnsureOptions): Promise<string> {
  const version = options.version ?? CLAUDE_CODE_VERSION;
  const ctx = context(options);
  // A binary whose use cannot be recorded is not returned: it goes on as if it were not there.
  if (existsSync(bin) && (await checkedVersion(paths, bin)) === version && (await registerUse(paths, version, ctx))) return bin;
  const newer = await newerVersion(paths, { version });
  if (newer) throw new PinReplaced(version, newer);
  const platform = options.platform ?? claudePlatform();
  const pin = (options.pinned ?? PINNED)[platform];
  if (!pin) throw new Error(`There is no pinned Claude Code for ${platform}`);
  const say = options.say ?? (() => {});
  // Before the question, so the owner knows what they are saying yes to.
  const experimental = experimentalNote(platform);
  if (experimental) say(experimental);
  if (options.confirm && !(await options.confirm(downloadQuestion(pin, version)))) throw new DownloadDeclined();
  say(`Downloading Claude Code ${version} (${platform})…`);
  const tgz = await download(packageUrl(platform, version), options.fetch ?? fetch, options.maxBytes ?? MAX_BYTES, options.downloadTimeoutMs ?? DOWNLOAD_MS);
  const actual = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  if (actual !== pin.integrity) throw new Error(`The Claude Code download does not match its pin: expected ${pin.integrity}, got ${actual}`);
  const binary = extract(await unzip(tgz, { maxOutputLength: MAX_UNPACKED }), tarEntry(platform));
  await install(paths, bin, binary, version, { ...ctx, platform });
  if (!(await registerUse(paths, version, ctx))) throw new Error(`Claude Code ${version} is installed, but its use could not be recorded in ${join(dirname(bin), '.users')}`);
  say(`Claude Code ${version} is ready.`);
  return bin;
}

function packageUrl(platform: string, version: string): string {
  const name = `claude-code-${platform}`;
  return `https://registry.npmjs.org/@anthropic-ai/${name}/-/${name}-${version}.tgz`;
}

async function download(url: string, fetcher: typeof fetch, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  // A stalled registry or proxy would otherwise hold every turn that waits on this download.
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetchCapped(url, fetcher, maxBytes, signal);
  } catch (error) {
    if (signal.aborted) throw new Error(`The Claude Code download took longer than ${Math.round(timeoutMs / 60_000)} minutes; try again`);
    throw error;
  }
}

async function fetchCapped(url: string, fetcher: typeof fetch, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const tooLarge = () => new Error(`The Claude Code download is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB`);
  const response = await fetcher(url, { signal });
  if (!response.ok) throw new Error(`Could not download Claude Code from ${url}: ${response.status} ${response.statusText}`.trim());
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks);
}

/** The bytes of regular file `wanted` in a tar archive: ustar headers in 512-byte blocks, pax paths honoured. */
export function extract(archive: Buffer, wanted: string): Buffer {
  let offset = 0;
  let paxPath: string | undefined;
  for (;;) {
    if (offset + 512 > archive.length) throw new Error('The Claude Code package is truncated');
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header.subarray(124, 136));
    const type = String.fromCharCode(header[156]!);
    const start = offset + 512;
    if (start + size > archive.length) throw new Error('The Claude Code package is truncated');
    const body = archive.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1];
      continue;
    }
    const prefix = text(header.subarray(345, 500));
    const name = paxPath ?? (prefix ? `${prefix}/${text(header.subarray(0, 100))}` : text(header.subarray(0, 100)));
    paxPath = undefined;
    if (name === wanted && (type === '0' || type === '\0')) return body;
  }
  throw new Error(`The Claude Code package has no ${wanted}`);
}

function text(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}

/** A size field: octal digits, or base-256 when its first byte has the high bit set. */
function octal(field: Buffer): number {
  if (field[0]! & 0x80) {
    let value = field[0]! & 0x7f;
    for (const byte of field.subarray(1)) value = value * 256 + byte;
    return value;
  }
  const digits = text(field).trim();
  if (!/^[0-7]*$/.test(digits)) throw new Error('The Claude Code package has a malformed header');
  return digits ? parseInt(digits, 8) : 0;
}

/** How old a temp file must be before an install removes it as left behind by a crash. */
const STALE_MS = 3600_000;

/** How old a lock a takeover set aside must be before a cleaning removes it as left behind by a crash. */
const ASIDE_MS = 10 * 60_000;

/** How long a version unused by any live process is kept after its last use. */
const GRACE_MS = 24 * 3600_000;

/** Writes the binary beside its place, checks it, moves it in and removes the versions nobody uses any more. */
async function install(paths: DataPaths, bin: string, binary: Buffer, version: string, ctx: Context): Promise<void> {
  await mkdir(paths.binDir, { recursive: true, mode: 0o700 });
  // Windows runs a file by its extension.
  const temp = join(paths.binDir, `.claude-${process.pid}-${randomBytes(4).toString('hex')}${isWindows(ctx.platform) ? '.exe' : ''}`);
  const folder = dirname(bin);
  let made = false;
  try {
    await writeFile(temp, binary, { mode: 0o700, flag: 'wx' });
    await chmod(temp, 0o700);
    const reported = await reportedVersion(temp, paths);
    if (reported !== version) throw new Error(`The downloaded Claude Code reports ${reported ?? 'no version'}, expected ${version}`);
    const checked = identityOf(temp);
    made = !existsSync(folder);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    // Files a former install moved aside and could not remove while they ran.
    if (isWindows(ctx.platform)) for (const name of await readdir(folder).catch(() => [] as string[])) if (name.startsWith(`${basename(bin)}.old-`)) await rm(join(folder, name), { force: true }).catch(() => {});
    await moveIn(temp, bin, isWindows(ctx.platform));
    // The file that was just checked is the one in place (a rename keeps its identity), so the first start has nothing to ask.
    if (checked !== undefined && identityOf(bin) === checked) recordCheck(paths, bin, checked, version);
  } catch (error) {
    await rm(temp, { force: true });
    if (made) await rm(folder, { recursive: true, force: true });
    throw error;
  }
  // The install itself is done: a cleanup that cannot take the lock or remove a folder waits for the next install.
  await withLock(paths, () => clean(paths, version, ctx), ctx).catch(() => {});
}

/**
 * Moves the downloaded `temp` to `bin`. Windows will not overwrite a binary that is running (EPERM, EBUSY or EACCES) but
 * lets it be renamed, so there the old one is moved aside first and removed (a file still running stays, and the next
 * install removes it). Elsewhere a rename over the old file is atomic and is all there is.
 */
async function moveIn(temp: string, bin: string, windows: boolean): Promise<void> {
  const aside = `${bin}.old-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    // A fresh file may be held for a moment by a virus scanner (EPERM or EBUSY), which a short wait clears; a binary that is
    // running stays busy, so that one goes aside at once.
    await (windows && !existsSync(bin) ? renameRetrying(temp, bin) : rename(temp, bin));
    return;
  } catch (error) {
    if (!windows || !existsSync(bin) || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  await renameRetrying(bin, aside);
  try {
    await renameRetrying(temp, bin);
  } catch (error) {
    // The old binary stays where it was.
    await rename(aside, bin).catch(() => {});
    throw error;
  }
  await rm(aside, { force: true }).catch(() => {});
}

/** Windows: a rename that fails with EPERM or EBUSY (a scanner or an indexer has the file open) is tried again up to five times, within a second. */
async function renameRetrying(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

/** Removes what is not in use: stale trash and temp files, and the versions other than `pin` that nothing uses. Under the lock. */
async function clean(paths: DataPaths, pin: string, ctx: Context): Promise<void> {
  const done = { removedFolders: 0, removedTrash: 0, sweptRecords: 0 };
  try {
    await cleanEntries(paths, pin, ctx, done);
  } finally {
    if (done.removedFolders || done.removedTrash || done.sweptRecords) ctx.note('binary-clean', done);
  }
}

async function cleanEntries(paths: DataPaths, pin: string, ctx: Context, done: { removedFolders: number; removedTrash: number; sweptRecords: number }): Promise<void> {
  for (const entry of (await readdir(paths.binDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(paths.binDir, entry.name);
    // One entry that cannot be cleaned (a folder in use that cannot be removed, a file that vanished) waits for the next
    // install and does not stop the cleaning of the others.
    try {
      if (entry.isDirectory() && entry.name.startsWith('.trash-')) { await rm(path, { recursive: true, force: true }); done.removedTrash++; }
      else if (entry.isDirectory() && entry.name !== pin) { if (await removeIfUnused(path, ctx, done)) done.removedFolders++; }
      // A download that crashed left its temp file; one younger than this may still be another process's.
      else if (entry.isFile() && entry.name.startsWith('.claude-') && Date.now() - (await stat(path)).mtimeMs > STALE_MS) await rm(path, { force: true });
      // A lock a takeover set aside and a crash kept: gone once it is old enough that nobody can still be waiting on it.
      else if (entry.isFile() && entry.name.startsWith('.lock.stale-') && Date.now() - (await stat(path)).mtimeMs > ASIDE_MS) await rm(path, { force: true });
    } catch {
      // Judged again at the next cleaning.
    }
  }
}

/** Removes a version folder when no live process uses it and its last use is over a day ago; marks one that has no mark. */
async function removeIfUnused(folder: string, ctx: Context, done?: { sweptRecords: number }): Promise<boolean> {
  if (await hasLiveUser(folder, ctx, done)) return false;
  const last = Number((await readFile(join(folder, '.last-used'), 'utf8').catch(() => '')).trim());
  if (!Number.isFinite(last) || last <= 0) {
    // Left by code that did not mark its uses: its day starts now.
    await writeFile(join(folder, '.last-used'), String(ctx.now())).catch(() => {});
    return false;
  }
  if (ctx.now() - last <= GRACE_MS) return false;
  // Renamed first, so no session sees a folder that is half removed.
  const trash = join(dirname(folder), `.trash-${process.pid}-${randomBytes(4).toString('hex')}`);
  await rename(folder, trash);
  // A session records its use without the lock: one that did so after the look above is found now, and gets its folder back.
  if (await hasLiveUser(trash, ctx)) {
    await rename(trash, folder);
    return false;
  }
  await rm(trash, { recursive: true, force: true });
  return true;
}

/** Whether a live process uses the version in `folder`; the entries of processes that are gone are removed (`swept` counts them). */
async function hasLiveUser(folder: string, ctx: Context, swept?: { sweptRecords: number }): Promise<boolean> {
  const dir = join(folder, '.users');
  let live = false;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const [pid, start] = (await readFile(join(dir, name), 'utf8').catch(() => '')).trim().split(/\s+/);
    if (pid === name && isSameProcess(Number(pid), ctx, start)) live = true;
    // An empty record of a live process is being written by it right now: kept, and that process counts as a user.
    else if (!pid && /^\d+$/.test(name) && isSameProcess(Number(name), ctx)) live = true;
    else { await rm(join(dir, name), { force: true }); if (swept) swept.sweptRecords++; }
  }
  return live;
}

/**
 * The state and start time of a process: fields 3 and 22 of `/proc/<pid>/stat` where there is a /proc (Linux), else the
 * start time the system gives (`ctx.processStart`: `ps` on macOS, PowerShell on Windows). Undefined when neither knows.
 */
function processInfo(pid: number, ctx: Context, ask = true): { state: string; start: string } | undefined {
  try {
    const stat = readFileSync(join(ctx.procRoot, String(pid), 'stat'), 'utf8');
    // The command name (field 2) is in parentheses and may hold spaces and parentheses itself: the rest follows the last one.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[19]) return { state: fields[0]!, start: fields[19] };
  } catch {
    // No /proc, or no such process in it.
  }
  // `ask` false: the system's answer (a program that takes a moment to run) is not wanted, only /proc's.
  const start = ask ? ctx.processStart(pid) : undefined;
  return start ? { state: '', start } : undefined;
}

/**
 * Whether `pid` is a live process, and, when `start` is given and known for it, the one that started then. The system is asked
 * for a start time (`ctx.processStart`: a program on macOS and Windows) only when there is one to compare and `ask` allows it;
 * /proc, where there is one, is always read.
 */
function isSameProcess(pid: number, ctx: Context, start?: string, ask = true): boolean {
  if (!isAlive(pid)) return false;
  // Where the start time is not known (no /proc, and no answer from the system) a pid that answers is taken as the user: a version is kept rather than lost.
  const info = processInfo(pid, ctx, ask && start !== undefined);
  if (!info) return true;
  return info.state !== 'Z' && (start === undefined || start === info.start);
}

/** What a command prints, as `execFileSync` returns it. */
type Exec = (file: string, args: string[], options: { encoding: 'utf8'; timeout: number; windowsHide: boolean; stdio: ['ignore', 'pipe', 'ignore']; env: NodeJS.ProcessEnv }) => string;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Epoch seconds of `ps -o lstart=`'s `Wed Dec 16 14:31:00 2026`, read as UTC (the `ps` that printed it ran with TZ=UTC); undefined for anything else. */
function lstartSeconds(text: string): number | undefined {
  const m = /^[A-Za-z]{3} ([A-Za-z]{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(text.trim());
  const month = m ? MONTHS.indexOf(m[1]!) : -1;
  if (!m || month < 0) return undefined;
  const at = Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  return Number.isFinite(at) ? Math.floor(at / 1000) : undefined;
}

/**
 * The start time of process `pid` on a system without /proc, as digits (epoch seconds on macOS, from `/bin/ps -o lstart=`; a
 * Windows file time, from PowerShell's `Get-Process`), or undefined when it cannot be told: another platform (Linux
 * reads /proc), a process that is gone or that the system will not describe, or an answer that is not a time. It only ever
 * runs those two programs, by their full path (a bare name is looked for in the working folder first on Windows, and in the
 * PATH elsewhere), with a whole pid. `ps` prints in the time zone of its environment, so it runs with TZ=UTC: two pi sessions
 * with different zones then agree on the one start time.
 */
export function startTimeOf(pid: number, platform: string = process.platform, exec: Exec = execFileSync as Exec, from: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const env = { ...(from.PATH ? { PATH: from.PATH } : {}), LC_ALL: 'C', TZ: 'UTC' };
  const options: Parameters<Exec>[2] = { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env };
  try {
    if (platform.startsWith('darwin')) {
      const at = lstartSeconds(exec('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], options));
      return at === undefined ? undefined : String(at);
    }
    if (isWindows(platform)) {
      // PowerShell needs the system's own variables to find its files.
      const system = Object.entries(from).filter(([name, value]) => value !== undefined && ['SYSTEMROOT', 'WINDIR'].includes(name.toUpperCase())).map(([name, value]) => [name, value!]);
      const out = exec(windowsProgram('WindowsPowerShell\\v1.0\\powershell.exe', from), ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], { ...options, env: { ...env, ...Object.fromEntries(system) } }).trim();
      return /^\d+$/.test(out) ? out : undefined;
    }
  } catch {
    // The process is gone, or the system will not say.
  }
  return undefined;
}

// This process's own start time does not change: asked once.
const own = new Map<string, string>();
function ownedStartTime(pid: number, platform: string): string | undefined {
  if (pid !== process.pid) return startTimeOf(pid, platform);
  const known = own.get(platform);
  if (known) return known;
  const start = startTimeOf(pid, platform);
  if (start) own.set(platform, start);
  return start;
}

/** How often a process writes its entry and mark again for a version it keeps resolving (a turn does, every time). */
const REFRESH_MS = 5 * 60_000;
const refreshed = new Map<string, number>();

/**
 * Records that this process uses `version` now; false when the folder or its binary is gone, and the binary is then not
 * used. A binary still in place whose use cannot be written (a read-only folder, or `.users` in the way) is used anyway:
 * the alternative, downloading the same version again, could not record its use either. Waits for the lock, which the cleanup holds, but does not depend on it:
 * the folder is never created here (a missing one is ENOENT), the entry is written, and the binary is looked for again
 * after it, so a cleanup that removed the version either left it out of this record or sees the entry and puts it back.
 */
async function registerUse(paths: DataPaths, version: string, ctx: Context): Promise<boolean> {
  const folder = join(paths.binDir, version);
  const bin = join(folder, binaryName(ctx.platform));
  const entry = join(folder, '.users', String(process.pid));
  const last = refreshed.get(entry);
  if (last !== undefined && ctx.now() - last >= 0 && ctx.now() - last < REFRESH_MS && existsSync(entry) && existsSync(bin)) return true;
  // Callers of this process that come while a registration of the same entry runs (the footer, the update offer and the first turn
  // do, at start) share it: each would otherwise queue on the file lock, polled every 25 ms, to write the same record again.
  // The answer is the one the registration reaches at its end, which is after the call: the record was written before it, and a
  // cleanup that ran since either saw it or left the version out of it. The cross-process lock and the record are the registration's own.
  const key = `${entry}\0${bin}`;
  const running = registering.get(key);
  if (running) return running;
  const shared = register(paths, version, folder, bin, entry, ctx).finally(() => registering.delete(key));
  registering.set(key, shared);
  return shared;
}

/** The registrations of this process that are running, by record and binary: one each, whoever asks meanwhile. */
const registering = new Map<string, Promise<boolean>>();

/** One registration: the record written under the lock (and without it when the lock cannot be had), the binary looked for again after it. */
async function register(paths: DataPaths, version: string, folder: string, bin: string, entry: string, ctx: Context): Promise<boolean> {
  const write = async () => {
    const swept = { sweptRecords: 0 };
    try {
      await mkdir(join(folder, '.users'), { mode: 0o700 }).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
      const start = processInfo(process.pid, ctx)?.start;
      await writeFile(entry, `${process.pid}${start ? ` ${start}` : ''}\n`);
      await writeFile(join(folder, '.last-used'), String(ctx.now()));
      // The records of processes that are gone (this process's own is alive) are of no use to anyone.
      await hasLiveUser(folder, ctx, swept).catch(() => {});
    } catch {
      // A removed folder fails here too (ENOENT), and then its binary is gone as well.
      return existsSync(bin);
    }
    if (!existsSync(bin)) return false;
    refreshed.set(entry, ctx.now());
    ctx.note('binary-use', { version, registered: true, swept: swept.sweptRecords });
    return true;
  };
  try {
    return await withLock(paths, write, ctx);
  } catch {
    // A lock that cannot be taken (busy for too long, or no folder) does not skip the record.
    return write();
  }
}

/** A lock whose holder has not touched it for this long is stale, whatever its process: a holder that hangs does not block for ever. */
const LOCK_STALE_MS = 30_000;
/** The holder touches its lock this often, several times within `LOCK_STALE_MS`. */
const HEARTBEAT_MS = 5_000;
/** A lock that holds no pid is being written (created, not yet filled) while it is younger than this; older, a crash left it. */
const UNREADABLE_MS = 3_000;
/** A lock written by an older release (`<pid> <token>`) is never touched: its live holder keeps it this long, as that release expects. */
const LEGACY_STALE_MS = 10 * 60_000;
const LOCK_WAIT_MS = 30_000;
/** A takeover guard older than this was left by a crash. */
const GUARD_STALE_MS = 10_000;

/** What `withBinaryLock` takes besides the data folder: the test seams of `BinaryOptions` and of the lock itself. */
export type LockSeams = Pick<BinaryOptions, 'procRoot' | 'processStart' | 'platform' | 'lockWaitMs' | 'note'> & Partial<Pick<Context, 'afterJudgedStale' | 'beforeSetAside' | 'afterSetAside' | 'link' | 'heartbeatMs' | 'lockStaleMs'>>;

/** The lock of `bin/`, for the tests: runs `fn` holding it. */
export const withBinaryLock = <T>(paths: DataPaths, fn: () => Promise<T>, seams: LockSeams = {}): Promise<T> => {
  const { procRoot, processStart, platform, lockWaitMs, note, ...rest } = seams;
  return withLock(paths, fn, { ...context({ ...(procRoot ? { procRoot } : {}), ...(processStart ? { processStart } : {}), ...(platform ? { platform } : {}), ...(lockWaitMs !== undefined ? { lockWaitMs } : {}), ...(note ? { note } : {}) }), ...rest });
};

/** What a lock says of its holder: `<pid> <start time or -> <token>`. An older lock has `<pid> <token>`: no start time to compare. */
function lockContent(ctx: Context): string {
  return `${process.pid} ${processInfo(process.pid, ctx)?.start ?? '-'} ${randomBytes(8).toString('hex')}\n`;
}

/** The pid and, when it is recorded, the start time of the holder named by a lock; undefined for a lock that names none. */
function lockHolder(content: string): { pid: number; start?: string; legacy: boolean } | undefined {
  const [first, second, token] = content.trim().split(/\s+/);
  const pid = Number(first);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const legacy = !token;
  return !legacy && second && /^\d+$/.test(second) ? { pid, start: second, legacy } : { pid, legacy };
}

/** Creates `file` holding `content`, failing when it exists. */
async function createExclusive(file: string, content: string): Promise<void> {
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

/**
 * Runs `fn` holding `bin/.lock` (created exclusively, naming its holder by pid, process start time and a random token).
 * The holder touches the lock every few seconds, and a waiter takes over one whose process is gone (or is another
 * process with that pid) or that was not touched for 30 s. Only the holder that still owns the lock releases it.
 */
async function withLock<T>(paths: DataPaths, fn: () => Promise<T>, ctx: Context): Promise<T> {
  const lock = join(paths.binDir, '.lock');
  const mine = lockContent(ctx);
  const began = Date.now();
  const deadline = began + ctx.lockWaitMs;
  // A wait is told of once it ends (the lock was free at the first try: nothing to tell).
  let waited = false;
  let tookOver: string | undefined;
  // The locks whose holder was already found to be the process that wrote them (see `staleLock`).
  const confirmed = new Set<string>();
  const told = (outcome: 'acquired' | 'timeout') => {
    if (waited) ctx.note('binary-lock', { waitMs: Date.now() - began, tookOver: tookOver !== undefined, ...(tookOver ? { reason: tookOver } : {}), outcome });
  };
  for (;;) {
    try {
      await createExclusive(lock, mine);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    waited = true;
    const judged = await staleLock(lock, ctx, confirmed);
    if (judged !== undefined) {
      await ctx.afterJudgedStale?.();
      if (await takeOver(lock, mine, ctx)) { tookOver = judged.reason; continue; }
    }
    if (Date.now() > deadline) {
      told('timeout');
      throw new Error('Another pi session holds the lock on the Claude Code folder');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  told('acquired');
  const heartbeat = setInterval(() => void touch(lock, mine), ctx.heartbeatMs);
  heartbeat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    // A holder that hung and was taken over finds its successor's lock here: that one is not its to remove.
    await removeIfContent(lock, mine);
  }
}

/** Marks the lock as alive, when it is still the holder's own. */
async function touch(lock: string, content: string): Promise<void> {
  try {
    if ((await readFile(lock, 'utf8')) !== content) return;
    const now = new Date();
    await utimes(lock, now, now);
  } catch {
    // Gone or taken over: the release finds out.
  }
}

/** Removes `file` when it still holds exactly `content`. */
async function removeIfContent(file: string, content: string): Promise<void> {
  if ((await readFile(file, 'utf8').catch(() => undefined)) === content) await rm(file, { force: true });
}

/**
 * Takes a stale lock away, true when it did. One taker at a time, under the guard `bin/.lock.takeover` (created
 * exclusively), which looks at the lock again: two takers that judged the same lock stale must not both remove it, the
 * second would remove the lock the first one's successor made. What was set aside is checked to be what was judged stale
 * (the same content and not touched since), and when it is not, it is put back, never over a lock that is there by now
 * and never deleted: a copy where hard links do not work, and when it cannot be put back it stays aside, as a
 * `.lock.stale-*` file the cleaning removes later.
 */
async function takeOver(lock: string, guardContent: string, ctx: Context): Promise<boolean> {
  const guard = `${lock}.takeover`;
  try {
    await createExclusive(guard, guardContent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    // A guard a crashed taker left must not stop takeovers for ever.
    if (Date.now() - ((await stat(guard).catch(() => undefined))?.mtimeMs ?? Date.now()) > GUARD_STALE_MS) await rm(guard, { force: true });
    return false;
  }
  try {
    const judged = await staleLock(lock, ctx);
    if (judged === undefined) return false;
    await ctx.beforeSetAside?.();
    const aside = `${lock}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
    if (!(await rename(lock, aside).then(() => true, () => false))) return false;
    await ctx.afterSetAside?.();
    const content = await readFile(aside, 'utf8').catch(() => undefined);
    const touched = (await stat(aside).catch(() => undefined))?.mtimeMs;
    if (content === judged.content && touched === judged.mtimeMs) {
      await rm(aside, { force: true });
      return true;
    }
    // Not the lock that was judged: a holder's own, which must keep it.
    if (await putBack(aside, lock, content, ctx)) await rm(aside, { force: true });
    return false;
  } finally {
    await removeIfContent(guard, guardContent);
  }
}

/** Puts the lock set aside back where it was, true when it is there again. Never replaces a lock that exists. */
async function putBack(aside: string, lock: string, content: string | undefined, ctx: Context): Promise<boolean> {
  try {
    await ctx.link(aside, lock);
    return true;
  } catch (error) {
    // Someone made a lock in the gap: that one stands, and what was set aside stays.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
  }
  // No hard links here: the same content in a new file, which is as exclusive.
  if (content === undefined) return false;
  try {
    await createExclusive(lock, content);
    return true;
  } catch {
    return false;
  }
}

/** The lock as it was judged stale: its content and time of last touch. */
interface JudgedLock {
  content: string;
  mtimeMs: number;
  /** Why it is stale, for the trace: its holder is gone, nobody touched it, or it names no holder. */
  reason: 'holder-gone' | 'untouched' | 'unreadable';
}

/**
 * The lock when it is stale: its holder's process is gone (or another process has its pid), or nobody touched it for 30
 * s, or it names no holder and was left so a few seconds ago. Undefined when it is not, or is gone.
 */
async function staleLock(lock: string, ctx: Context, confirmed?: Set<string>): Promise<JudgedLock | undefined> {
  try {
    const { mtimeMs } = await stat(lock);
    const content = await readFile(lock, 'utf8');
    const age = Date.now() - mtimeMs;
    const holder = lockHolder(content);
    // No pid yet and young: being written. Older: a crash between creating it and writing it.
    if (!holder) return age > UNREADABLE_MS ? { content, mtimeMs, reason: 'unreadable' } : undefined;
    // The rule kept: a pid that answers but started at another time than the lock says is a reused pid, and its lock is stale.
    // /proc is read at every poll, as before. Where there is none (macOS, Windows) the comparison runs a program, and a wait
    // polls every 25 ms: a lock's content is unique (its holder's pid, start time and a random token), so the program is asked
    // once per lock; afterwards only whether the pid still answers, and a holder that ended is found as before. A pid reused
    // after that leaves a lock nobody touches, which goes stale within 30 s by its heartbeat, as any lock of a holder that hangs.
    const known = confirmed?.has(content) === true;
    if (!isSameProcess(holder.pid, ctx, holder.start, !known)) return { content, mtimeMs, reason: 'holder-gone' };
    confirmed?.add(content);
    return age > (holder.legacy ? LEGACY_STALE_MS : ctx.lockStaleMs) ? { content, mtimeMs, reason: 'untouched' } : undefined;
  } catch {
    // Gone between the attempt and the look: try again at once.
    return undefined;
  }
}
