// Pins a Claude Code release: `node scripts/pin-claude-code.ts [latest|stable|<version>]` (default `latest`, Claude
// Code's own default channel). Nothing is trusted on its own:
//   1. the release's manifest must carry Anthropic's signature, made with the release key kept in this repository
//      (claude-code-release-key.asc, fingerprint below, as code.claude.com/docs/en/setup gives it);
//   2. each platform package must match the integrity npm publishes for it;
//   3. the binary inside each package (`package/claude`, `package/claude.exe` on Windows) must be the one the signed
//      manifest names (its file name, sha256 and size).
// Every platform of `PLATFORMS` is checked this way: Linux (stable) and macOS and Windows (experimental), x64 and arm64.
// Then the version, the integrities and the sizes are written into src/env.ts, src/binary.ts and README.md. A version
// that is not newer than the pin is left alone, except that the version already pinned is pinned again for a platform
// src/binary.ts has no pin for yet (how a platform is added: add it to `PLATFORMS`, run this script for the pinned
// version, and every value comes from the signed manifest). It prints one JSON line: { from, to, changed }.
// `--body-file <path>` also writes the text of the pull request that lands the pin when it changed: what was verified,
// then the release's CHANGELOG.md entries (unsigned text from anthropics/claude-code, in a code fence, bounded, and
// never a reason for the pin to fail) and a `Closes #n` line for each number of `--close 1,2`.
// A pin whose release needs a human look says so: when the CHANGELOG has no entry for the new version, or a line of the
// entries (from the old pin up to the new version) touches what the provider depends on (`SENSITIVE_TERMS`), the printed
// line also carries `review: { reason, terms }` and the body says why. The workflow then labels the pull request and does not
// turn auto-merge on. Only a run with `--body-file` reads the changelog, so only it decides this.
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
import { binaryName, extract, tarEntry } from '../src/binary.ts';

/** `text` as a regular expression that matches exactly it: every character with a meaning in a pattern is escaped. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The primary key fingerprint of Anthropic's Claude Code release signing key. */
export const FINGERPRINT = '31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE';

/** The platforms the extension downloads Claude Code for: the suffixes of `@anthropic-ai/claude-code-<platform>`. */
export const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64'] as const;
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
 * The pin of one platform package: its bytes must match npm's integrity, and its binary (`entry`, `package/claude` unless
 * given) must be the one the signed manifest names.
 */
export function checkPackage(tgz: Buffer, dist: { integrity: string; unpackedSize: number }, signed: { checksum: string; size: number }, entry = 'package/claude') {
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  if (integrity !== dist.integrity) throw new Mismatch(`The package does not match npm's integrity: npm has ${dist.integrity}, the download is ${integrity}`);
  const binary = extract(gunzipSync(tgz, { maxOutputLength: 1024 * 1024 * 1024 }), entry);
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

/** The platforms of `PLATFORMS` that `binary` (the text of src/binary.ts) has no pin line for. */
export function unpinned(binary: string): string[] {
  return PLATFORMS.filter((platform) => !new RegExp(`^ {2}'${platform}': \\{ integrity: `, 'm').test(binary));
}

/** `binary` with an empty line for each platform it lacks, after the last pin line, for `rewrite` to fill in. Nothing else changes. */
function withLines(binary: string, platforms: string[]): string {
  const last = [...binary.matchAll(/^ {2}'[a-z0-9-]+': \{ integrity: .*$/gm)].at(-1);
  if (!last) throw new Error('src/binary.ts: found no pinned platform to add the others after');
  const at = last.index + last[0].length;
  return `${binary.slice(0, at)}${platforms.map((platform) => `\n  '${platform}': { integrity: '' },`).join('')}${binary.slice(at)}`;
}

/** The files with `pin` written into them; only the pin's lines change. */
export function rewrite(files: { env: string; binary: string; readme: string }, pin: Pin) {
  const missing = PLATFORMS.filter((platform) => !pin.platforms[platform]);
  if (missing.length) throw new Error(`The pin needs ${missing.join(', ')}`);
  // The README gives the sizes of the Linux packages.
  const x64 = pin.platforms['linux-x64']!;
  const arm = pin.platforms['linux-arm64']!;
  const line = (platform: string, p: { integrity: string; bytes: number; unpacked: number }) =>
    `  '${platform}': { integrity: '${p.integrity}', bytes: ${grouped(p.bytes)}, unpacked: ${grouped(p.unpacked)} },`;
  let env = once('src/env.ts', files.env, /export const CLAUDE_CODE_VERSION = '[^']*';/, `export const CLAUDE_CODE_VERSION = '${pin.version}';`);
  env = once('src/env.ts', env, /\/\*\* The Claude Code release this extension is built and tested against \([^)]*\)\. \*\//,
    `/** The Claude Code release this extension is built and tested against (${pin.source} on ${pin.date}). */`);
  let binary = once('src/binary.ts', files.binary, /`@anthropic-ai\/claude-code-<platform>@[^`]*`/, `\`@anthropic-ai/claude-code-<platform>@${pin.version}\``);
  for (const platform of PLATFORMS) binary = once('src/binary.ts', binary, new RegExp(`^ {2}'${platform}': \\{ integrity: .*$`, 'm'), line(platform, pin.platforms[platform]!));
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
    // The extension runs and extracts this file name (src/binary.ts); the signed manifest must name the same one.
    if (signed.binary !== binaryName(platform)) throw new Mismatch(`The signed manifest names ${signed.binary} for ${platform}, not ${binaryName(platform)}`);
    platforms[platform] = { ...checkPackage(await get(tarball, MAX_TGZ), meta.dist, signed, tarEntry(platform)), sha256: signed.checksum };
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

/** A flag as a whole word: `--fork-session` is not found in `--fork-session-x` or `foo--fork-session`. */
const flag = (name: string) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`, 'i');
/** A word or phrase (`_`, `-` or space between its words) as a whole. */
const phrase = (source: string) => new RegExp(`(?<![\\w-])(?:${source})(?![\\w-])`, 'i');

/**
 * What the pin script asks a human to look at, as whole words and phrases matched case-insensitively in the changelog.
 * Two kinds, both about what the provider depends on and a conformance run cannot prove for a release it has not seen:
 *  - `wire`: the stream-json protocol and its control requests, and the plan's rate-limit report (`rate_limit_event`,
 *    `usageScopes`, `unifiedWindows`). Any line that is not a fix and mentions one counts: a new message type or field
 *    is a change though it is "added".
 *  - the rest: the flags the provider passes (flags.conformance.ts), Claude Code's idle compaction and system prompt, the
 *    settings, the config folder and plan rate limits. These count only on a line that says something was changed,
 *    removed, deprecated, renamed or broken (`isChange`): the changelog mentions them in fixes and asides
 *    (about 1 release in 2 mentions `--resume`, which is not listed for that reason, and 1 in 4 `--settings`, mostly in a
 *    "Fixed"), and the conformance run (the flags, the turns, the resume, the usage) is there to catch those. `-p`,
 *    `--verbose`, `--model` and `--resume` are the flags the provider passes that are not listed: they are in most entries.
 * Not read: lines of surfaces the provider does not use (`isOtherSurface`).
 */
export const SENSITIVE_TERMS: readonly { term: string; pattern: RegExp; wire?: true }[] = [
  { term: 'stream-json', pattern: phrase('stream[-_ ]json'), wire: true },
  { term: 'control request', pattern: phrase('control[-_ ]requests?'), wire: true },
  { term: 'rate_limit_event', pattern: phrase('rate_limit_(?:event|info)s?'), wire: true },
  { term: 'usage scope', pattern: phrase('usage[-_ ]?scopes?'), wire: true },
  { term: 'unified window', pattern: phrase('unified[-_ ]?windows?|ratelimit-unified(?:-[\\w-]+)?'), wire: true },
  { term: 'rate limit', pattern: phrase('rate[-_ ]?limit(?:s|ed|ing)?') },
  { term: 'system prompt', pattern: phrase('system[-_ ]prompts?') },
  { term: 'idle compaction', pattern: phrase('idle[-_ ]?compaction') },
  { term: 'CLAUDE_CONFIG_DIR', pattern: phrase('CLAUDE_CONFIG_DIR') },
  ...[
    '--system-prompt', '--system-prompt-snapshot', '--settings', '--setting-sources', '--fork-session', '--resume-session-at', '--session-id',
    '--no-session-persistence', '--allowedTools', '--tools', '--mcp-config', '--strict-mcp-config', '--include-partial-messages',
    '--input-format', '--output-format', '--thinking', '--thinking-display', '--effort', '--disable-slash-commands', '--no-chrome',
  ].map((name) => ({ term: name, pattern: flag(name) })),
];

const VERB = /^(?:Fixed|Improved|Added|Changed|Removed|Deprecated|Renamed|Replaced|Reverted)\b/;
/** The words of a changelog bullet after its `- ` and its label, if any (`[Surface] ` or `Surface: `, unless the bullet starts with a verb). */
const head = (line: string) => (VERB.test(line.slice(2)) ? line.slice(2) : line.slice(2).replace(/^(?:\[[^\]]+\]|[A-Z][A-Za-z -]{2,30}:) /, ''));
/**
 * Bullets labelled for a surface the provider does not run on: the IDE, web, desktop and cloud clients, self-hosted runners,
 * Remote Control, gateways, Windows. The labels are the ones the changelog uses (`[VSCode]` in 1,099 bullets, `[Claude Tag]`,
 * `[Claude Code on the web]`, `[Cloud sessions]`, `[Code Review]`, `[Remote Control]`, `[IDE]`, `[Windows]`, `Self-hosted runner:`,
 * `Windows:`, `Remote Control:`, `Gateway:`, `VSCode:`...; `[JetBrains]`, `[Web]` and `[Desktop]` too, as they could be). Any
 * other label is read: `[SDK]`, `SDK:`, `Hooks:`, `Breaking change:` and `Linux:` are about what the provider runs on.
 */
const OTHER_SURFACE = new RegExp(`^- (?:\\[(?:VSCode|Claude Code on the web|Cloud sessions|Claude Tag|Code Review|Remote Control|IDE|Windows|JetBrains|Web|Desktop)\\]|(?:Self-hosted runner|Remote Control|Gateway|Windows|WSL|VSCode|VSCode Extension|VS Code|IDE|Cloud sessions):) `);
const isOtherSurface = (line: string) => OTHER_SURFACE.test(line);
const isFix = (line: string) => /^Fixed\b/.test(head(line));
/** A bullet that says something was changed, removed, deprecated, renamed, reverted or broken (not one that adds, improves or fixes). */
const isChange = (line: string) =>
  /^(?:Changed|Removed|Deprecated|Renamed|Replaced|Reverted)\b/.test(head(line)) ||
  (!/^(?:Fixed|Improved|Added)\b/.test(head(line)) && /\(breaking\b|\bbreaking change|\bdeprecated\b|\bno longer\b|\bremoved\b/i.test(line));

/**
 * The bullets of changelog `text` (entries and their `## <version>` headings): each `- ` line, with the indented lines (and
 * blank lines between them) that continue it, or nest under it, joined to it by a space. Any other line ends the bullet.
 */
function bullets(text: string): string[] {
  const found: string[] = [];
  let open = false;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.startsWith('- ')) { found.push(line.trim()); open = true; }
    else if (open && /^\s+\S/.test(line)) found[found.length - 1] += ` ${line.trim()}`;
    else if (line.trim() !== '') open = false;
  }
  return found;
}

/**
 * Why a pin needs a human review: the changelog could not be fetched, has no entry for the new version, has an entry with no
 * bullet to read (`unparsed`: the format changed, so nothing in it could be checked), or mentions `terms`.
 */
export interface Review {
  reason: 'unavailable' | 'missing' | 'unparsed' | 'terms';
  /** The `SENSITIVE_TERMS` the entries hit, in their order (also given when the entry is missing but older ones hit some). */
  terms: string[];
}

/**
 * Whether the pin from `from` to `to` needs a human review before it merges, given the text of anthropics/claude-code's
 * CHANGELOG.md (`undefined` when it could not be fetched): yes when it has no `## <to>` entry (it can lag a release; no
 * news is not good news), or when a line of an entry newer than `from` up to `to` hits a `SENSITIVE_TERMS` term as described
 * there. Never throws.
 */
export function reviewOf(changelog: string | undefined, from: string, to: string): Review | undefined {
  if (changelog === undefined) return { reason: 'unavailable', terms: [] };
  const entries = changelogBetween(changelog, from, to, Infinity);
  const text = entries.status === 'found' ? entries.text : '';
  const lines = bullets(text).filter((line) => !isOtherSurface(line) && !isFix(line));
  const changes = lines.filter(isChange);
  const terms = SENSITIVE_TERMS.filter(({ pattern, wire }) => (wire ? lines : changes).some((line) => pattern.test(line))).map(({ term }) => term);
  const own = new RegExp(`^## ${escapeRegExp(to)}\\s*$([^]*?)(?=^## |(?![^]))`, 'm').exec(text.replace(/\r\n?/g, '\n'));
  if (!own) return { reason: 'missing', terms };
  if (bullets(own[1]!).length === 0) return { reason: 'unparsed', terms };
  return terms.length ? { reason: 'terms', terms } : undefined;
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

/** One sentence on why `review` was asked for. */
function reviewWhy(review: Review, to: string): string {
  const terms = review.terms.map((t) => `\`${t}\``).join(', ');
  if (review.reason === 'unavailable') return "The changelog could not be fetched from anthropics/claude-code, so what changed in this release is not known.";
  if (review.reason === 'unparsed') return `The changelog entry for ${to} has no bullet this script can read, so it could not check what changed.${terms ? ` Other entries mention: ${terms}.` : ''}`;
  if (review.reason === 'missing') return `The changelog has no entry for ${to} yet.${terms ? ` Entries before it mention: ${terms}.` : ''}`;
  return `The changelog changes or mentions what the provider depends on: ${terms}.`;
}

/**
 * The body of the pull request that lands a pin: what was verified, then the changelog as unsigned text from
 * anthropics/claude-code in a code fence (so mentions, links and HTML in it stay inert), then a `Closes #n` line per
 * issue number.
 */
export function renderBody(args: { from: string; to: string; pin: Pin; changelog: Changelog; closes?: number[]; review?: Review }): string {
  const { from, to, pin, changelog, review } = args;
  const lines = [
    `Pins Claude Code ${from} → ${to}, written by the claude-code-update workflow after these checks:`,
    '',
    `- The release manifest is signed by Anthropic's release key \`${FINGERPRINT}\` (the key kept in \`scripts/claude-code-release-key.asc\`).`,
    '- Each npm package matches the integrity npm publishes, and its binary (`package/claude`, `package/claude.exe` on Windows) is the one the signed manifest names.',
    '',
    '| Platform | npm integrity | Binary sha256 (signed manifest) |',
    '| --- | --- | --- |',
    ...Object.entries(pin.platforms).map(([platform, p]) => `| \`${platform}\` | \`${p.integrity}\` | ${p.sha256 ? `\`${p.sha256}\`` : 'n/a'} |`),
    '',
    ...(review
      ? [
          '**Needs a human review: auto-merge is not enabled on this pull request.** ' + reviewWhy(review, to),
          '',
          'The checks of `ci.yml` run on this pull request, the conformance run on the real new binary included. Read the changelog, and merge it by hand when you are satisfied and they pass.',
        ]
      : ['The checks of `ci.yml` run on this pull request, the conformance run on the real new binary included; it merges itself only when they all pass.']),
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

/** The text of the changelog, or `undefined` when it cannot be fetched: a failure is a result, never a throw. */
async function fetchChangelog(url: string): Promise<string | undefined> {
  try {
    // A slow changelog must not push the job past its timeout: it is extra, the pin is not.
    return (await get(url, 16 * 1024 * 1024, 30_000)).toString('utf8');
  } catch {
    return undefined;
  }
}

/** The command: `argv` as given after the script name. Returns what it prints; throws what makes it fail. */
export async function run(argv: string[], sources: Sources = SOURCES): Promise<{ from: string; to: string; changed: boolean; review?: Review }> {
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
  const missing = unpinned(readFileSync(files.binary, 'utf8'));
  // The release already pinned is pinned again only to add a platform it has no pin for; any other version must be newer.
  const adds = version === current && missing.length > 0;
  if (!newer(version, current) && !adds) {
    return { from: current, to: version, changed: false };
  }
  const source = VERSION.test(wanted) ? 'asked for by version' : `the \`${wanted}\` channel`;
  const pin = await pinOf(version, new Date().toISOString().slice(0, 10), source, sources);
  const before = { env: readFileSync(files.env, 'utf8'), binary: readFileSync(files.binary, 'utf8'), readme: readFileSync(files.readme, 'utf8') };
  const out = rewrite({ ...before, binary: withLines(before.binary, missing) }, pin);
  // Adding a platform to the pinned release leaves the version, and the day it was pinned, as they are.
  if (!adds) writeFileSync(files.env, out.env);
  writeFileSync(files.binary, out.binary);
  writeFileSync(files.readme, out.readme);
  if (values['body-file']) {
    const closes = values.close ? values.close.split(',').map(Number) : [];
    const text = await fetchChangelog(sources.changelog);
    const changelog: Changelog = text === undefined ? { status: 'unavailable' } : changelogBetween(text, current, version);
    const review = reviewOf(text, current, version);
    writeFileSync(values['body-file'], renderBody({ from: current, to: version, pin, changelog, closes, review }));
    if (review) return { from: current, to: version, changed: true, review };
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
