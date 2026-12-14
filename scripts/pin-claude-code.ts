// Pins a Claude Code release: `node scripts/pin-claude-code.ts [latest|stable|<version>]` (default `latest`, Claude
// Code's own default channel). Nothing is trusted on its own:
//   1. the release's manifest must carry Anthropic's signature, made with the release key kept in this repository
//      (claude-code-release-key.asc, fingerprint below, as code.claude.com/docs/en/setup gives it);
//   2. each platform package must match the integrity npm publishes for it;
//   3. the binary inside each package must be the one the signed manifest names (sha256 and size).
// Then the version, the integrities and the sizes are written into src/env.ts, src/binary.ts and README.md. A version
// that is not newer than the pin is left alone. It prints one JSON line: { from, to, changed }.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { extract } from '../src/binary.ts';

/** The primary key fingerprint of Anthropic's Claude Code release signing key. */
export const FINGERPRINT = '31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE';

const RELEASES = 'https://downloads.claude.ai/claude-code-releases';
const REGISTRY = 'https://registry.npmjs.org';
const PLATFORMS = ['linux-x64', 'linux-arm64'] as const;
const ROOT = join(import.meta.dirname, '..');
const KEY_FILE = join(ROOT, 'scripts', 'claude-code-release-key.asc');
const MAX_TGZ = 400 * 1024 * 1024;

/** A release that does not match Anthropic's signature or npm's hashes, as opposed to one that could not be checked. */
export class Mismatch extends Error {
  override name = 'Mismatch';
}

export interface Pin {
  version: string;
  /** The day it was pinned, YYYY-MM-DD. */
  date: string;
  /** Where the version came from: a release channel, or a version asked for by name. */
  source: string;
  platforms: Record<string, { integrity: string; bytes: number; unpacked: number }>;
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Whether release version `a` is newer than `b`. */
export function newer(a: string, b: string): boolean {
  const parse = (v: string) => {
    const m = VERSION.exec(v);
    if (!m) throw new Error(`${v} is not a release version`);
    return m.slice(1).map(Number);
  };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

function gpg(args: string[], home: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile('gpg', ['--batch', '--no-tty', ...args], { env: { ...process.env, GNUPGHOME: home }, encoding: 'utf8' }, (error, stdout) => {
      resolve({ code: error ? Number((error as NodeJS.ErrnoException & { code?: number }).code ?? 1) || 1 : 0, stdout });
    });
  });
}

/**
 * The manifest, once its detached signature is checked with the key in `keyFile` and found made by the key whose
 * primary fingerprint is `fingerprint`. A throwaway keyring is used; the owner's is never touched.
 */
export async function verifyManifest(manifest: Buffer, signature: Buffer, keyFile: string, fingerprint = FINGERPRINT): Promise<any> {
  const home = mkdtempSync(join(tmpdir(), 'pin-gpg-'));
  try {
    const data = join(home, 'manifest.json');
    const sig = join(home, 'manifest.json.sig');
    writeFileSync(data, manifest);
    writeFileSync(sig, signature);
    const imported = await gpg(['--import', keyFile], home);
    if (imported.code !== 0) throw new Error(`gpg could not import ${keyFile}`);
    const verified = await gpg(['--status-fd', '1', '--verify', sig, data], home);
    // VALIDSIG <signing key fpr> <date> ... <primary key fpr>
    const status = verified.stdout.split('\n');
    const valid = status.find((line) => line.startsWith('[GNUPG:] VALIDSIG '))?.split(' ');
    if (verified.code === 0 && valid?.at(-1) === fingerprint) return JSON.parse(manifest.toString('utf8'));
    // A bad signature, one by another key (gpg has no public key for it), or a good one by another key is a mismatch;
    // gpg failing without saying so about the signature (a broken download, its own environment) could not check it.
    if (valid || status.some((line) => /^\[GNUPG:\] (BADSIG|ERRSIG|NO_PUBKEY) /.test(line))) {
      throw new Mismatch(`The manifest is not signed by the Claude Code release key ${fingerprint}`);
    }
    throw new Error(`gpg could not check the manifest's signature (exit ${verified.code})`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * The pin of one platform package: its bytes must match npm's integrity, and its `package/claude` must be the binary
 * the signed manifest names.
 */
export function checkPackage(tgz: Buffer, dist: { integrity: string; unpackedSize: number }, signed: { checksum: string; size: number }) {
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  if (integrity !== dist.integrity) throw new Mismatch(`The package does not match npm's integrity: npm has ${dist.integrity}, the download is ${integrity}`);
  const binary = extract(gunzipSync(tgz, { maxOutputLength: 1024 * 1024 * 1024 }), 'package/claude');
  const checksum = createHash('sha256').update(binary).digest('hex');
  if (checksum !== signed.checksum || binary.length !== signed.size) {
    throw new Mismatch(`The package's binary is not the binary Anthropic signed: sha256 ${checksum} (${binary.length} bytes), the manifest says ${signed.checksum} (${signed.size} bytes)`);
  }
  return { integrity, bytes: tgz.length, unpacked: dist.unpackedSize };
}

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '_');

/** Replaces the one match of `pattern` in `text` (a file named `name`), or throws when there is not exactly one. */
function once(name: string, text: string, pattern: RegExp, replacement: string): string {
  const count = text.match(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`))?.length ?? 0;
  if (count !== 1) throw new Error(`${name}: expected one match of ${pattern}, found ${count}`);
  return text.replace(pattern, replacement);
}

/** The files with `pin` written into them; only the pin's lines change. */
export function rewrite(files: { env: string; binary: string; readme: string }, pin: Pin) {
  const x64 = pin.platforms['linux-x64'];
  const arm = pin.platforms['linux-arm64'];
  if (!x64 || !arm) throw new Error('The pin needs linux-x64 and linux-arm64');
  const line = (platform: string, p: { integrity: string; bytes: number; unpacked: number }) =>
    `  '${platform}': { integrity: '${p.integrity}', bytes: ${grouped(p.bytes)}, unpacked: ${grouped(p.unpacked)} },`;
  let env = once('src/env.ts', files.env, /export const CLAUDE_CODE_VERSION = '[^']*';/, `export const CLAUDE_CODE_VERSION = '${pin.version}';`);
  env = once('src/env.ts', env, /\/\*\* The Claude Code release this extension is built and tested against \([^)]*\)\. \*\//,
    `/** The Claude Code release this extension is built and tested against (${pin.source} on ${pin.date}). */`);
  let binary = once('src/binary.ts', files.binary, /`@anthropic-ai\/claude-code-<platform>@[^`]*`/, `\`@anthropic-ai/claude-code-<platform>@${pin.version}\``);
  binary = once('src/binary.ts', binary, /^ {2}'linux-x64': \{ integrity: .*$/m, line('linux-x64', x64));
  binary = once('src/binary.ts', binary, /^ {2}'linux-arm64': \{ integrity: .*$/m, line('linux-arm64', arm));
  let readme = once('README.md', files.readme, /pinned Claude Code release \([^)]*\)/, `pinned Claude Code release (${pin.version})`);
  readme = once('README.md', readme, /about \d+ MB, \d+ MB on disk, on x64; \d+ MB and \d+ MB on arm64/,
    `about ${mb(x64.bytes)} MB, ${mb(x64.unpacked)} MB on disk, on x64; ${mb(arm.bytes)} MB and ${mb(arm.unpacked)} MB on arm64`);
  return { env, binary, readme };
}

async function get(url: string, max = 16 * 1024 * 1024): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  if (Number(response.headers.get('content-length') ?? 0) > max) throw new Error(`${url} is larger than ${mb(max)} MB`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > max) throw new Error(`${url} is larger than ${mb(max)} MB`);
  return body;
}

/** The checked pin of `version`. */
export async function pinOf(version: string, date: string, source: string): Promise<Pin> {
  const manifest = await verifyManifest(await get(`${RELEASES}/${version}/manifest.json`), await get(`${RELEASES}/${version}/manifest.json.sig`), KEY_FILE);
  if (manifest.version !== version) throw new Mismatch(`The signed manifest is for ${manifest.version}, not ${version}`);
  const platforms: Pin['platforms'] = {};
  for (const platform of PLATFORMS) {
    const name = `@anthropic-ai/claude-code-${platform}`;
    const meta = JSON.parse((await get(`${REGISTRY}/${name}/${version}`)).toString('utf8'));
    const tarball = `${REGISTRY}/${name}/-/claude-code-${platform}-${version}.tgz`;
    // The extension downloads from this address (src/binary.ts); npm must name the same one.
    // Missing data (a release still being published) could not be checked; data that differs does not match.
    if (!meta.dist?.tarball || !meta.dist?.integrity) throw new Error(`npm has no package data for ${name}@${version} yet`);
    if (meta.dist.tarball !== tarball) throw new Mismatch(`npm names ${meta.dist.tarball} for ${name}@${version}, not ${tarball}`);
    const signed = manifest.platforms?.[platform];
    if (!signed?.checksum || !signed?.size) throw new Error(`The signed manifest has no ${platform} yet`);
    platforms[platform] = checkPackage(await get(tarball, MAX_TGZ), meta.dist, signed);
  }
  return { version, date, source, platforms };
}

async function main() {
  const wanted = process.argv[2] ?? 'latest';
  const version = VERSION.test(wanted) ? wanted : (await get(`${RELEASES}/${wanted}`)).toString('utf8').trim();
  const files = { env: join(ROOT, 'src', 'env.ts'), binary: join(ROOT, 'src', 'binary.ts'), readme: join(ROOT, 'README.md') };
  const current = /export const CLAUDE_CODE_VERSION = '([^']*)';/.exec(readFileSync(files.env, 'utf8'))?.[1];
  if (!current) throw new Error('src/env.ts has no CLAUDE_CODE_VERSION');
  if (!newer(version, current)) {
    process.stdout.write(`${JSON.stringify({ from: current, to: version, changed: false })}\n`);
    return;
  }
  const source = VERSION.test(wanted) ? 'asked for by version' : `the \`${wanted}\` channel`;
  const pin = await pinOf(version, new Date().toISOString().slice(0, 10), source);
  const out = rewrite({ env: readFileSync(files.env, 'utf8'), binary: readFileSync(files.binary, 'utf8'), readme: readFileSync(files.readme, 'utf8') }, pin);
  writeFileSync(files.env, out.env);
  writeFileSync(files.binary, out.binary);
  writeFileSync(files.readme, out.readme);
  process.stdout.write(`${JSON.stringify({ from: current, to: version, changed: true })}\n`);
}

if (import.meta.main) {
  // A failure says on stdout whether the release did not match (a security signal) or could not be checked (an outage).
  main().catch((error) => {
    process.stdout.write(`${JSON.stringify({ failed: error instanceof Mismatch ? 'mismatch' : 'unchecked', message: (error as Error).message })}\n`);
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
