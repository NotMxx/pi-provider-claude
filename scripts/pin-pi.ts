// Moves "the newest pi tested": `node scripts/pin-pi.ts [latest|<version>]` (default `latest`, the npm `latest`
// dist-tag of @earendil-works/pi-coding-agent). The version is written to the one place of .github/pi-versions.json
// that names it (the `newest` key; ci.yml's pi jobs read the file, so no workflow is ever edited and the App that
// lands the change needs no Workflows permission) and to the one sentence of the README that says it ("the newest pi
// it was tested with, X.Y.Z"). The caller (pi-update.yml) only asks for a version whose canary (typecheck, tests, e2e
// with pi-ai and pi-coding-agent at that version) is green, so the dev pi moves with it: `dev` in pi-versions.json, the
// two pi devDependencies of package.json and the README's "the dev pi its types come from, X.Y.Z". The lock file is not
// written here: the workflow runs `npm install --package-lock-only` after this script, so npm writes it. A wanted version
// that is not newer is left alone: it never goes backwards. Only a release (X.Y.Z) is accepted, never a pre-release or a
// tag name. It prints one JSON line: { from, to, changed }, or { failed, message } with exit code 1.
// pi is chosen by the user and runs the extension in-process, so nothing here pins pi for users; this only records
// what CI was shown to work with (pi-update.yml runs the canary first and lands the change through a pull request).
// Tests drive the same code through `run(argv, sources)` with `sources` pointing at a local server and a scratch copy
// of the files; the command line itself always uses the real address and this repository.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

/** `text` as a regular expression that matches exactly it: every character with a meaning in a pattern is escaped. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const ROOT = join(import.meta.dirname, '..');

/** Where a run gets the latest version, and the tree it rewrites. */
export interface Sources {
  distTags: string;
  root: string;
}

/** The real sources: what the command line always uses. */
const SOURCES: Sources = {
  distTags: 'https://registry.npmjs.org/-/package/@earendil-works/pi-coding-agent/dist-tags',
  root: ROOT,
};

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const VERSIONS = join('.github', 'pi-versions.json');
const VERSIONS_NAME = 'pi-versions.json';
const PACKAGE = 'package.json';
/** The `newest` line of pi-versions.json (2-space JSON, as this script writes it): the only place it is set. */
const FILE_NEWEST = /^( {2}"newest": ")(\d+\.\d+\.\d+)(",?)$/m;
/** The `dev` line of pi-versions.json. */
const FILE_DEV = /^( {2}"dev": ")(\d+\.\d+\.\d+)(",?)$/m;
/** The README's one statement of each. */
const README_NEWEST = /(the newest pi it was tested with, )(\d+\.\d+\.\d+)(?!\d)/;
const README_DEV = /(the dev pi its types come from, )(\d+\.\d+\.\d+)(?!\d)/;
/** The pi devDependencies of package.json (4-space indent, an exact version): `"name": "X.Y.Z"` is only ever there; the peer ones are ranges. */
const DEV_PACKAGES = ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent'] as const;
const packageLine = (name: string) => new RegExp(`^( {4}"${escapeRegExp(name)}": ")(\\d+\\.\\d+\\.\\d+)(",?)$`, 'm');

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

/** The version `pattern` finds in `text` (a file named `name`), or throws when there is not exactly one match. */
function only(name: string, text: string, pattern: RegExp): string {
  const count = text.match(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`))?.length ?? 0;
  if (count !== 1) throw new Error(`${name}: expected one match of ${pattern}, found ${count}`);
  return pattern.exec(text)![2]!;
}

interface Files {
  versions: string;
  readme: string;
  pkg: string;
}

/** The version `key` of pi-versions.json: the file must be JSON and name exactly one such line. */
function fileVersion(text: string, pattern: RegExp): string {
  try {
    JSON.parse(text);
  } catch {
    throw new Error(`${VERSIONS_NAME} is not valid JSON`);
  }
  return only(VERSIONS_NAME, text, pattern);
}

/** The version of each pi devDependency of package.json: the file must be JSON and name exactly one line for each. */
function packageDev(text: string): string[] {
  try {
    JSON.parse(text);
  } catch {
    throw new Error(`${PACKAGE} is not valid JSON`);
  }
  return DEV_PACKAGES.map((name) => only(PACKAGE, text, packageLine(name)));
}

/** The files with `version` written as the newest tested pi and as the dev pi; only those lines and sentences change. */
export function rewrite(files: Files, version: string): Files {
  fileVersion(files.versions, FILE_NEWEST);
  fileVersion(files.versions, FILE_DEV);
  only('README.md', files.readme, README_NEWEST);
  only('README.md', files.readme, README_DEV);
  packageDev(files.pkg);
  let pkg = files.pkg;
  for (const name of DEV_PACKAGES) pkg = pkg.replace(packageLine(name), `$1${version}$3`);
  return {
    versions: files.versions.replace(FILE_NEWEST, `$1${version}$3`).replace(FILE_DEV, `$1${version}$3`),
    readme: files.readme.replace(README_NEWEST, `$1${version}`).replace(README_DEV, `$1${version}`),
    pkg,
  };
}

/** The newest tested pi of each file; they must agree, and so must every place that names the dev pi. */
export function tested(files: Files): string {
  const versions = fileVersion(files.versions, FILE_NEWEST);
  const readme = only('README.md', files.readme, README_NEWEST);
  if (versions !== readme) throw new Error(`${VERSIONS_NAME} says the newest tested pi is ${versions} but README.md says ${readme}: make them agree first`);
  const dev = fileVersion(files.versions, FILE_DEV);
  const devReadme = only('README.md', files.readme, README_DEV);
  if (dev !== devReadme) throw new Error(`${VERSIONS_NAME} says the dev pi is ${dev} but README.md says ${devReadme}: make them agree first`);
  packageDev(files.pkg).forEach((found, i) => {
    if (found !== dev) throw new Error(`${VERSIONS_NAME} says the dev pi is ${dev} but ${PACKAGE} says ${found} for ${DEV_PACKAGES[i]}: make them agree first`);
  });
  return versions;
}

async function latest(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  const tags: unknown = await response.json();
  const version = typeof tags === 'object' && tags !== null && !Array.isArray(tags) ? (tags as Record<string, unknown>).latest : undefined;
  if (typeof version !== 'string' || !version) throw new Error(`${url} has no latest dist-tag`);
  return version;
}

/** The command: `argv` as given after the script name. Returns what it prints; throws what makes it fail. */
export async function run(argv: string[], sources: Sources = SOURCES): Promise<{ from: string; to: string; changed: boolean }> {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  if (positionals.length > 1) throw new Error('Takes at most one argument: latest or a version');
  const asked = positionals[0] ?? 'latest';
  if (asked !== 'latest' && !VERSION.test(asked)) throw new Error(`${asked} is not a release version (X.Y.Z), nor latest`);
  const to = asked === 'latest' ? await latest(sources.distTags) : asked;
  if (!VERSION.test(to)) throw new Error(`${to} is not a release version (X.Y.Z): the latest dist-tag does not name one`);
  const paths = { versions: join(sources.root, VERSIONS), readme: join(sources.root, 'README.md'), pkg: join(sources.root, PACKAGE) };
  const files = { versions: readFileSync(paths.versions, 'utf8'), readme: readFileSync(paths.readme, 'utf8'), pkg: readFileSync(paths.pkg, 'utf8') };
  const from = tested(files);
  if (!newer(to, from)) return { from, to, changed: false };
  // Every rewrite succeeds before any file is written.
  const out = rewrite(files, to);
  writeFileSync(paths.versions, out.versions);
  writeFileSync(paths.readme, out.readme);
  writeFileSync(paths.pkg, out.pkg);
  return { from, to, changed: true };
}

if (import.meta.main) {
  run(process.argv.slice(2)).then((result) => process.stdout.write(`${JSON.stringify(result)}\n`), (error) => {
    process.stdout.write(`${JSON.stringify({ failed: 'unchecked', message: (error as Error).message })}\n`);
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
