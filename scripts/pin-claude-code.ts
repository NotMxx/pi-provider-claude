// Pins a Claude Code release: `node scripts/pin-claude-code.ts [latest|stable|<version>]` (default `latest`, Claude
// Code's own default channel). Nothing is trusted on its own:
//   1. the release's manifest must carry Anthropic's signature, made with the release key kept in this repository
//      (claude-code-release-key.asc, fingerprint below, as code.claude.com/docs/en/setup gives it);
//   2. each platform package must match the integrity npm publishes for it;
//   3. the binary inside each package must be the one the signed manifest names (sha256 and size).
// Then the version, the integrities and the sizes are written into src/env.ts, src/binary.ts and README.md. A version
// that is not newer than the pin is left alone. It prints one JSON line: { from, to, changed }.
// `--body-file <path>` also writes the text of the pull request that lands the pin when it changed: what was verified,
// then the release's CHANGELOG.md entries (unsigned text from anthropics/claude-code, in a code fence, bounded, and
// never a reason for the pin to fail) and a `Closes #n` line for each number of `--close 1,2`.
// Tests drive the same code through `run(argv, sources)` with `sources` pointing at a local server, a throwaway key
// and a scratch copy of the files; the command line itself always uses the real addresses, key and fingerprint, and
// no environment variable or flag can change what is trusted.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { extract } from '../src/binary.ts';

/** The primary key fingerprint of Anthropic's Claude Code release signing key. */
export const FINGERPRINT = '31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE';

const PLATFORMS = ['linux-x64', 'linux-arm64'] as const;
const ROOT = join(import.meta.dirname, '..');
const MAX_TGZ = 400 * 1024 * 1024;

/** Where a run gets the release, its packages and its changelog, the key it trusts, and the tree it rewrites. */
export interface Sources {
  releases: string;
  registry: string;
  changelog: string;
  keyFile: string;
  fingerprint: string;
  root: string;
}

/** The real sources: what the command line always uses. */
const SOURCES: Sources = {
  releases: 'https://downloads.claude.ai/claude-code-releases',
  registry: 'https://registry.npmjs.org',
  changelog: 'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md',
  keyFile: join(ROOT, 'scripts', 'claude-code-release-key.asc'),
  fingerprint: FINGERPRINT,
  root: ROOT,
};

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
  platforms: Record<string, { integrity: string; bytes: number; unpacked: number; /** The sha256 of the binary, from the signed manifest. */ sha256?: string }>;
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

async function get(url: string, max = 16 * 1024 * 1024, timeout = 10 * 60_000): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  if (Number(response.headers.get('content-length') ?? 0) > max) throw new Error(`${url} is larger than ${mb(max)} MB`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > max) throw new Error(`${url} is larger than ${mb(max)} MB`);
  return body;
}

/** The checked pin of `version`. */
export async function pinOf(version: string, date: string, source: string, sources: Sources = SOURCES): Promise<Pin> {
  const { releases: RELEASES, registry: REGISTRY } = sources;
  const manifest = await verifyManifest(await get(`${RELEASES}/${version}/manifest.json`), await get(`${RELEASES}/${version}/manifest.json.sig`), sources.keyFile, sources.fingerprint);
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
    platforms[platform] = { ...checkPackage(await get(tarball, MAX_TGZ), meta.dist, signed), sha256: signed.checksum };
  }
  return { version, date, source, platforms };
}

/** The most characters of changelog put in a pull request body (GitHub's limit is 65,536 for the whole body). */
export const CHANGELOG_MAX = 20_000;

/** The changelog entries of a pin: found (maybe cut short), none for these versions, or not fetched at all. */
export type Changelog = { status: 'found'; text: string; truncated: boolean } | { status: 'none' } | { status: 'unavailable' };

/**
 * The entries of anthropics/claude-code's CHANGELOG.md (`## <version>` headings, newest first) for the versions newer
 * than `from` up to and including `to`, as they are written. Never throws: text with no such entry is `none`. The
 * text is cut at a line end to `max` characters.
 */
export function changelogBetween(changelog: string, from: string, to: string, max = CHANGELOG_MAX): Changelog {
  const entries: string[][] = [];
  let current: string[] | undefined;
  for (const line of changelog.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^## /.test(line)) {
      current = undefined;
      const version = /^## (\d+\.\d+\.\d+)\s*$/.exec(line)?.[1];
      if (version && newer(version, from) && !newer(version, to)) entries.push((current = [line]));
    } else current?.push(line);
  }
  const text = entries.map((entry) => entry.join('\n').trim()).join('\n\n');
  if (!text) return { status: 'none' };
  if (text.length <= max) return { status: 'found', text, truncated: false };
  const cut = text.slice(0, max);
  const lineEnd = cut.lastIndexOf('\n');
  return { status: 'found', text: (lineEnd > 0 ? cut.slice(0, lineEnd) : cut).trimEnd(), truncated: true };
}

/** A code fence longer than any run of backticks in `text`, so nothing in `text` can close it. */
function fenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/**
 * `text` with every issue reference defused by an invisible word joiner (U+2060) before its number: `#n` (alone or
 * after owner/repo), `GH-n`, and the number of an issues or pull URL. GitHub is not known to parse a code fence for
 * closing keywords, but unsigned text must not be able to close issues of this repository even if it did.
 */
export function defuseReferences(text: string): string {
  return text.replace(/#(?=\d)|\bGH-(?=\d)|(?<=\/(?:issues|pull)\/)(?=\d)/gi, (m) => `${m}\u2060`);
}

/**
 * The body of the pull request that lands a pin: what was verified, then the changelog as unsigned text from
 * anthropics/claude-code in a code fence (so mentions, links and HTML in it stay inert), then a `Closes #n` line per
 * issue number.
 */
export function renderBody(args: { from: string; to: string; pin: Pin; changelog: Changelog; closes?: number[] }): string {
  const { from, to, pin, changelog } = args;
  const lines = [
    `Pins Claude Code ${from} → ${to}, written by the claude-code-update workflow after these checks:`,
    '',
    `- The release manifest is signed by Anthropic's release key \`${FINGERPRINT}\` (the key kept in \`scripts/claude-code-release-key.asc\`).`,
    '- Each npm package matches the integrity npm publishes, and its `package/claude` is the binary the signed manifest names.',
    '',
    '| Platform | npm integrity | Binary sha256 (signed manifest) |',
    '| --- | --- | --- |',
    ...Object.entries(pin.platforms).map(([platform, p]) => `| \`${platform}\` | \`${p.integrity}\` | ${p.sha256 ? `\`${p.sha256}\`` : 'n/a'} |`),
    '',
    'The checks of `ci.yml` run on this pull request, the conformance run on the real new binary included; it merges itself only when they all pass.',
    '',
    `## Changelog ${from} → ${to}`,
    '',
  ];
  if (changelog.status === 'found') {
    lines.push(
      `Unsigned text copied from [anthropics/claude-code's CHANGELOG.md](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md). It is **not** covered by the signature or the hashes above; it is shown as plain text only, and its issue references carry an invisible character so they cannot link to or close anything:`,
      '',
      fenced(defuseReferences(changelog.text)),
    );
    if (changelog.truncated) lines.push('', `_The changelog is cut here to keep this description short; read the rest in the CHANGELOG.md linked above._`);
  } else if (changelog.status === 'none') {
    lines.push(`No entry for ${to} was found in anthropics/claude-code's CHANGELOG.md (it can lag a release). The pin does not depend on it.`);
  } else {
    lines.push("The changelog could not be fetched from anthropics/claude-code (network or GitHub). The pin does not depend on it.");
  }
  const closes = (args.closes ?? []).filter((n) => Number.isSafeInteger(n) && n > 0);
  if (closes.length) lines.push('', ...closes.map((n) => `Closes #${n}`));
  return `${lines.join('\n')}\n`;
}

/** The changelog entries for a pin; a failure to fetch is a result, never a throw. */
async function fetchChangelog(from: string, to: string, url: string): Promise<Changelog> {
  try {
    // A slow changelog must not push the job past its timeout: it is extra, the pin is not.
    return changelogBetween((await get(url, 16 * 1024 * 1024, 30_000)).toString('utf8'), from, to);
  } catch {
    return { status: 'unavailable' };
  }
}

/** The command: `argv` as given after the script name. Returns what it prints; throws what makes it fail. */
export async function run(argv: string[], sources: Sources = SOURCES): Promise<{ from: string; to: string; changed: boolean }> {
  const { releases: RELEASES, root } = sources;
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { 'body-file': { type: 'string' }, close: { type: 'string', default: '' } },
  });
  if (!/^(\d+(,\d+)*)?$/.test(values.close)) throw new Error('--close takes issue numbers separated by commas');
  const wanted = positionals[0] ?? 'latest';
  const version = VERSION.test(wanted) ? wanted : (await get(`${RELEASES}/${wanted}`)).toString('utf8').trim();
  const files = { env: join(root, 'src', 'env.ts'), binary: join(root, 'src', 'binary.ts'), readme: join(root, 'README.md') };
  const current = /export const CLAUDE_CODE_VERSION = '([^']*)';/.exec(readFileSync(files.env, 'utf8'))?.[1];
  if (!current) throw new Error('src/env.ts has no CLAUDE_CODE_VERSION');
  if (!newer(version, current)) {
    return { from: current, to: version, changed: false };
  }
  const source = VERSION.test(wanted) ? 'asked for by version' : `the \`${wanted}\` channel`;
  const pin = await pinOf(version, new Date().toISOString().slice(0, 10), source, sources);
  const out = rewrite({ env: readFileSync(files.env, 'utf8'), binary: readFileSync(files.binary, 'utf8'), readme: readFileSync(files.readme, 'utf8') }, pin);
  writeFileSync(files.env, out.env);
  writeFileSync(files.binary, out.binary);
  writeFileSync(files.readme, out.readme);
  if (values['body-file']) {
    const closes = values.close ? values.close.split(',').map(Number) : [];
    writeFileSync(values['body-file'], renderBody({ from: current, to: version, pin, changelog: await fetchChangelog(current, version, sources.changelog), closes }));
  }
  return { from: current, to: version, changed: true };
}

if (import.meta.main) {
  // A failure says on stdout whether the release did not match (a security signal) or could not be checked (an outage).
  run(process.argv.slice(2)).then((result) => process.stdout.write(`${JSON.stringify(result)}\n`), (error) => {
    process.stdout.write(`${JSON.stringify({ failed: error instanceof Mismatch ? 'mismatch' : 'unchecked', message: (error as Error).message })}\n`);
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
