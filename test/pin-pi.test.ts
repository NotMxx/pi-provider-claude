// The pi pin script (scripts/pin-pi.ts): it moves "the newest pi tested" in .github/pi-versions.json (the data file
// ci.yml's pi jobs read, so the update App never edits a workflow) and in the README, never backwards and never to a
// version that is not a release. The same move also brings the dev pi along: `dev` in pi-versions.json, the two pi
// devDependencies of package.json and the README's mention of it (the lock file is the workflow's `npm install`).
// No network: the npm dist-tags come from a local server, and the files from a scratch copy of the repository's own.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { newer, run } from '../scripts/pin-pi.ts';
import { scratch } from './fixtures/scratch.ts';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const CI = '.github/workflows/ci.yml';
const VERSIONS = '.github/pi-versions.json';
const NEWEST = /^ {2}"newest": "(\d+\.\d+\.\d+)",?$/m;
const README_NEWEST = /the newest pi it was tested with, (\d+\.\d+\.\d+)\b/;
const README_DEV = /the dev pi its types come from, (\d+\.\d+\.\d+)\b/;
const DEV = /^ {2}"dev": "(\d+\.\d+\.\d+)",?$/m;
const DEV_PACKAGES = ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent'];
const current = (JSON.parse(read(VERSIONS)) as { newest: string }).newest;
const currentDev = (JSON.parse(read(VERSIONS)) as { dev: string }).dev;

/** A scratch tree with pi-versions.json, README.md and package.json (the repository's, unless given), and the npm dist-tags server. */
async function pinRun(argv: string[], options: { versions?: string; readme?: string; pkg?: string; tags?: { status?: number; body?: string } } = {}) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    res.statusCode = options.tags?.status ?? 200;
    res.end(options.tags?.body ?? JSON.stringify({ latest: '99.0.0', next: '100.0.0-beta.1' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const dir = scratch('ppc-pin-pi-');
    mkdirSync(join(dir, '.github'), { recursive: true });
    const files = { versions: options.versions ?? read(VERSIONS), readme: options.readme ?? read('README.md'), pkg: options.pkg ?? read('package.json') };
    writeFileSync(join(dir, VERSIONS), files.versions);
    writeFileSync(join(dir, 'README.md'), files.readme);
    writeFileSync(join(dir, 'package.json'), files.pkg);
    const sources = { distTags: `http://127.0.0.1:${(server.address() as { port: number }).port}/dist-tags`, root: dir };
    const outcome = await run(argv, sources).then((result) => ({ result, error: undefined }), (error: Error) => ({ result: undefined, error }));
    const after = { versions: readFileSync(join(dir, VERSIONS), 'utf8'), readme: readFileSync(join(dir, 'README.md'), 'utf8'), pkg: readFileSync(join(dir, 'package.json'), 'utf8') };
    return { ...outcome, before: files, after, requests };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('newer compares release versions by number, and refuses anything else', () => {
  assert.equal(newer('1.10.1', '1.10.0'), true);
  assert.equal(newer('1.10.0', '1.9.99'), true);
  assert.equal(newer('2.0.0', '1.99.99'), true);
  assert.equal(newer('1.10.0', '1.10.0'), false);
  assert.equal(newer('1.5.2', '1.10.0'), false);
  assert.throws(() => newer('1.11.0-beta.1', '1.10.0'), /not a release version/);
  assert.throws(() => newer('1.10.0', '1.11'), /not a release version/);
});

test('the repository states its newest tested pi in one place of pi-versions.json and one of the README, and they agree', () => {
  assert.equal(read(VERSIONS).match(new RegExp(NEWEST.source, 'gm'))?.length, 1);
  assert.equal(read('README.md').match(new RegExp(README_NEWEST.source, 'g'))?.length, 1);
  assert.equal(README_NEWEST.exec(read('README.md'))![1], current);
});

test('the repository states its dev pi in pi-versions.json, both pi devDependencies of package.json and one place of the README, and they agree', () => {
  const pkg = JSON.parse(read('package.json')) as { devDependencies: Record<string, string> };
  assert.equal(read(VERSIONS).match(new RegExp(DEV.source, 'gm'))?.length, 1);
  assert.equal(read('README.md').match(new RegExp(README_DEV.source, 'g'))?.length, 1);
  assert.equal(README_DEV.exec(read('README.md'))![1], currentDev);
  for (const name of DEV_PACKAGES) assert.equal(pkg.devDependencies[name], currentDev, name);
});

test('pi-versions.json holds the three tested pi versions: oldest is the peer floor, dev the devDependency, and the file is canonical JSON', () => {
  const text = read(VERSIONS);
  const versions = JSON.parse(text) as Record<string, string>;
  const pkg = JSON.parse(read('package.json')) as { peerDependencies: Record<string, string>; devDependencies: Record<string, string> };
  assert.deepEqual(Object.keys(versions), ['oldest', 'dev', 'newest']);
  for (const version of Object.values(versions)) assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(text, `${JSON.stringify(versions, null, 2)}\n`, '2-space JSON with a trailing newline, as the script writes it');
  assert.equal(`>=${versions.oldest}`, pkg.peerDependencies['@earendil-works/pi-coding-agent']);
  assert.equal(versions.dev, pkg.devDependencies['@earendil-works/pi-coding-agent']);
  assert.equal(newer(versions.newest!, versions.dev!) || versions.newest === versions.dev, true, 'newest is not older than dev');
});

test('ci.yml reads the pi versions from pi-versions.json by role and holds none itself; the update workflow needs no Workflows permission', () => {
  const ci = read(CI);
  assert.match(ci, /matrix:\n\s+role: \[oldest, dev, newest\]/);
  assert.match(ci, /name: pi \(\$\{\{ matrix\.role \}\}\)/);
  assert.match(ci, /\.github\/pi-versions\.json/);
  assert.doesNotMatch(ci, /role: (oldest|dev|newest), pi:/);
  assert.doesNotMatch(ci, /matrix\.pi\b/);
  const update = read('.github/workflows/pi-update.yml');
  assert.doesNotMatch(update, /permission-workflows/);
  assert.doesNotMatch(update, /\.github\/workflows/, 'the canary and the PR read and write no workflow file');
});

test('a newer version rewrites the newest and dev lines of pi-versions.json, the two pi devDependencies, and the README sentences, and nothing else', async () => {
  const { result, error, before, after, requests } = await pinRun(['99.0.0']);
  assert.equal(error, undefined);
  assert.deepEqual(result, { from: current, to: '99.0.0', changed: true });
  assert.deepEqual(requests, [], 'a version asked for by name needs no network');
  assert.equal(after.versions, before.versions.replace(`"newest": "${current}"`, '"newest": "99.0.0"').replace(`"dev": "${currentDev}"`, '"dev": "99.0.0"'));
  assert.equal(after.readme, before.readme
    .replace(`the newest pi it was tested with, ${current}`, 'the newest pi it was tested with, 99.0.0')
    .replace(`the dev pi its types come from, ${currentDev}`, 'the dev pi its types come from, 99.0.0'));
  let pkg = before.pkg;
  for (const name of DEV_PACKAGES) pkg = pkg.replace(`"${name}": "${currentDev}"`, `"${name}": "99.0.0"`);
  assert.equal(after.pkg, pkg, 'only the two devDependencies move: the peer floor, typebox and the rest stay');
  assert.notEqual(after.versions, before.versions);
  assert.notEqual(after.readme, before.readme);
  assert.notEqual(after.pkg, before.pkg);
  // The oldest keeps its version, and the files still name the new one exactly once.
  assert.deepEqual({ ...JSON.parse(after.versions), newest: current, dev: currentDev }, JSON.parse(before.versions));
  assert.equal(after.versions, `${JSON.stringify(JSON.parse(after.versions), null, 2)}\n`);
  assert.equal(NEWEST.exec(after.versions)![1], '99.0.0');
  assert.equal(DEV.exec(after.versions)![1], '99.0.0');
  assert.equal(README_NEWEST.exec(after.readme)![1], '99.0.0');
  assert.equal(README_DEV.exec(after.readme)![1], '99.0.0');
  const devDependencies = (JSON.parse(after.pkg) as { devDependencies: Record<string, string>; peerDependencies: Record<string, string> });
  for (const name of DEV_PACKAGES) assert.equal(devDependencies.devDependencies[name], '99.0.0', name);
  assert.deepEqual(devDependencies.peerDependencies, (JSON.parse(before.pkg) as { peerDependencies: unknown }).peerDependencies);
});

test('`latest`, and no argument, ask npm for the latest dist-tag of pi-coding-agent', async () => {
  for (const argv of [['latest'], []]) {
    const { result, error, after, requests } = await pinRun(argv);
    assert.equal(error, undefined);
    assert.deepEqual(result, { from: current, to: '99.0.0', changed: true });
    assert.deepEqual(requests, ['/dist-tags']);
    assert.equal(NEWEST.exec(after.versions)![1], '99.0.0');
  }
});

test('a version that is not newer than the newest tested changes nothing', async () => {
  for (const wanted of [current, '1.5.2', '0.99.1']) {
    const { result, error, before, after } = await pinRun([wanted]);
    assert.equal(error, undefined);
    assert.deepEqual(result, { from: current, to: wanted, changed: false });
    assert.deepEqual(after, before);
  }
  const old = await pinRun(['latest'], { tags: { body: JSON.stringify({ latest: '1.0.0' }) } });
  assert.deepEqual(old.result, { from: current, to: '1.0.0', changed: false });
  assert.deepEqual(old.after, old.before);
});

test('a version that is not a release is refused, whether asked for or the latest tag, and nothing changes', async () => {
  for (const wanted of ['99.0.0-beta.1', '99.0', 'next', 'v99.0.0', '99.0.0 ', '99.0.0.1', '../99.0.0']) {
    const { result, error, before, after, requests } = await pinRun([wanted]);
    assert.equal(result, undefined, wanted);
    assert.match(error!.message, /is not a release version/, wanted);
    assert.deepEqual(after, before);
    assert.deepEqual(requests, []);
  }
  for (const latest of ['99.0.0-beta.1', 'next', '', 7, null]) {
    const { result, error, before, after } = await pinRun(['latest'], { tags: { body: JSON.stringify({ latest }) } });
    assert.equal(result, undefined, String(latest));
    assert.match(error!.message, /is not a release version|has no latest dist-tag/, String(latest));
    assert.deepEqual(after, before);
  }
});

test('npm dist-tags that cannot be read are an error, and nothing changes', async () => {
  for (const tags of [{ status: 404, body: 'not found' }, { status: 200, body: 'not json' }, { status: 200, body: '[]' }, { status: 200, body: '{}' }]) {
    const { result, error, before, after } = await pinRun(['latest'], { tags });
    assert.equal(result, undefined, JSON.stringify(tags));
    assert.ok(error instanceof Error, JSON.stringify(tags));
    assert.deepEqual(after, before);
  }
});

test('anything but exactly one match in each file is an error, and no file is written', async () => {
  const versions = read(VERSIONS);
  const readme = read('README.md');
  const pkg = read('package.json');
  const newestLine = NEWEST.exec(versions)![0];
  const cases: Array<[string, { versions?: string; readme?: string; pkg?: string }, RegExp]> = [
    ['two newest lines in pi-versions.json', { versions: versions.replace(newestLine, `${newestLine.replace(/,$/, '')},\n${newestLine}`) }, /pi-versions\.json.*found 2/],
    ['no newest line in pi-versions.json', { versions: versions.replace('"newest"', '"latest"') }, /pi-versions\.json.*found 0/],
    ['pi-versions.json that is not JSON', { versions: `${versions}}` }, /pi-versions\.json is not valid JSON/],
    ['two sentences in the README', { readme: `${readme}\nSee also the newest pi it was tested with, ${current}.\n` }, /README\.md.*found 2/],
    ['no sentence in the README', { readme: readme.replace('the newest pi it was tested with', 'the newest pi') }, /README\.md.*found 0/],
    ['a newest line that is not a release', { versions: versions.replace(`"${current}"`, '"1.10.0-rc.1"') }, /pi-versions\.json.*found 0/],
    ['a devDependency missing from package.json', { pkg: pkg.replace(`    "@earendil-works/pi-ai": "${currentDev}",\n`, '') }, /package\.json.*found 0/],
    ['a devDependency that is not a release', { pkg: pkg.replace(`"@earendil-works/pi-ai": "${currentDev}"`, '"@earendil-works/pi-ai": "^1.5.2"') }, /package\.json.*found 0/],
    ['package.json that is not JSON', { pkg: `${pkg}}` }, /package\.json is not valid JSON/],
    ['no dev line in pi-versions.json', { versions: versions.replace('"dev"', '"types"') }, /pi-versions\.json.*found 0/],
    ['no dev sentence in the README', { readme: readme.replace('the dev pi its types come from', 'the types') }, /README\.md.*found 0/],
    ['pi-versions.json and package.json disagree on dev', { pkg: pkg.replace(new RegExp(`("@earendil-works/pi-coding-agent": ")${currentDev}`), '$11.5.1') }, /pi-versions\.json says the dev pi is .* package\.json says/],
    ['pi-ai and pi-coding-agent disagree', { pkg: pkg.replace(new RegExp(`("@earendil-works/pi-ai": ")${currentDev}`), '$11.5.1') }, /pi-versions\.json says the dev pi is .* package\.json says/],
    ['the README and pi-versions.json disagree on dev', { readme: readme.replace(`the dev pi its types come from, ${currentDev}`, 'the dev pi its types come from, 1.5.1') }, /pi-versions\.json says the dev pi is .* README\.md says/],
    ['the two files disagree', { readme: readme.replace(`the newest pi it was tested with, ${current}`, 'the newest pi it was tested with, 1.5.2') }, /pi-versions\.json says .* README\.md says/],
  ];
  for (const [name, files, message] of cases) {
    const { result, error, before, after } = await pinRun(['99.0.0'], files);
    assert.equal(result, undefined, name);
    assert.match(error!.message, message, name);
    assert.deepEqual(after, before, name);
  }
});

test('the command prints one JSON line: { from, to, changed } for a version not newer, { failed, message } and exit 1 for a refusal', () => {
  const env = { ...process.env, NODE_OPTIONS: '' };
  const ok = spawnSync(process.execPath, [join(root, 'scripts', 'pin-pi.ts'), '0.99.1'], { cwd: root, encoding: 'utf8', env });
  assert.equal(ok.status, 0);
  assert.equal(ok.stderr, '');
  assert.deepEqual(JSON.parse(ok.stdout), { from: current, to: '0.99.1', changed: false });
  assert.equal(ok.stdout.trimEnd().split('\n').length, 1);
  const refused = spawnSync(process.execPath, [join(root, 'scripts', 'pin-pi.ts'), '99.0.0-beta.1'], { cwd: root, encoding: 'utf8', env });
  assert.equal(refused.status, 1);
  const failure = JSON.parse(refused.stdout);
  assert.equal(failure.failed, 'unchecked');
  assert.match(failure.message, /99\.0\.0-beta\.1 is not a release version/);
  assert.equal(refused.stdout.trimEnd().split('\n').length, 1);
  assert.match(refused.stderr, /not a release version/);
  assert.equal(JSON.parse(read(VERSIONS)).newest, current, 'the repository\'s own files are not touched');
});

test('pi-update.yml lands the dev bump with the newest one: the lock file comes from npm after the pin, and the whole change is committed together', () => {
  const update = read('.github/workflows/pi-update.yml');
  const pin = update.indexOf('node scripts/pin-pi.ts "$VERSION"');
  const lock = update.indexOf('npm install --package-lock-only --ignore-scripts');
  const commit = update.indexOf('git commit -am');
  assert.ok(pin > 0 && lock > pin && commit > lock, 'pin, then npm install for the lock file, then the commit');
  assert.doesNotMatch(update.slice(lock, commit), /package-lock\.json.*(sed|>|tee)/, 'the lock file is never edited by hand');
  assert.match(update.slice(0, pin), /npm install -g npm@12\.1\.0/, 'the lock is written by the same npm as ci');
  assert.match(update, /package-lock\.json/, 'the pull request says the lock file moves');
});
