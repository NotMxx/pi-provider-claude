// The pi pin script (scripts/pin-pi.ts): it moves "the newest pi tested" in ci.yml's matrix and in the README, never
// backwards and never to a version that is not a release. No network: the npm dist-tags come from a local server, and
// the files from a scratch copy of the repository's own.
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
const NEWEST = /^ +- \{ role: newest, pi: '(\d+\.\d+\.\d+)' \}$/m;
const README_NEWEST = /the newest pi it was tested with, (\d+\.\d+\.\d+)\b/;
const current = NEWEST.exec(read(CI))![1]!;

/** A scratch tree with ci.yml and README.md (the repository's, unless given), and the npm dist-tags server. */
async function pinRun(argv: string[], options: { ci?: string; readme?: string; tags?: { status?: number; body?: string } } = {}) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    res.statusCode = options.tags?.status ?? 200;
    res.end(options.tags?.body ?? JSON.stringify({ latest: '99.0.0', next: '100.0.0-beta.1' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const dir = scratch('ppc-pin-pi-');
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    const files = { ci: options.ci ?? read(CI), readme: options.readme ?? read('README.md') };
    writeFileSync(join(dir, CI), files.ci);
    writeFileSync(join(dir, 'README.md'), files.readme);
    const sources = { distTags: `http://127.0.0.1:${(server.address() as { port: number }).port}/dist-tags`, root: dir };
    const outcome = await run(argv, sources).then((result) => ({ result, error: undefined }), (error: Error) => ({ result: undefined, error }));
    const after = { ci: readFileSync(join(dir, CI), 'utf8'), readme: readFileSync(join(dir, 'README.md'), 'utf8') };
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

test('the repository states its newest tested pi in one place of ci.yml and one of the README, and they agree', () => {
  assert.equal(read(CI).match(new RegExp(NEWEST.source, 'gm'))?.length, 1);
  assert.equal(read('README.md').match(new RegExp(README_NEWEST.source, 'g'))?.length, 1);
  assert.equal(README_NEWEST.exec(read('README.md'))![1], current);
});

test('a newer version rewrites the newest line of ci.yml and the README sentence, and nothing else', async () => {
  const { result, error, before, after, requests } = await pinRun(['99.0.0']);
  assert.equal(error, undefined);
  assert.deepEqual(result, { from: current, to: '99.0.0', changed: true });
  assert.deepEqual(requests, [], 'a version asked for by name needs no network');
  assert.equal(after.ci, before.ci.replace(`{ role: newest, pi: '${current}' }`, "{ role: newest, pi: '99.0.0' }"));
  assert.equal(after.readme, before.readme.replace(`the newest pi it was tested with, ${current}`, 'the newest pi it was tested with, 99.0.0'));
  assert.notEqual(after.ci, before.ci);
  assert.notEqual(after.readme, before.readme);
  // The other roles keep their versions, and the files still name the new one exactly once.
  assert.match(after.ci, /\{ role: oldest, pi: '0\.99\.1' \}/);
  assert.equal(NEWEST.exec(after.ci)![1], '99.0.0');
  assert.equal(README_NEWEST.exec(after.readme)![1], '99.0.0');
});

test('`latest`, and no argument, ask npm for the latest dist-tag of pi-coding-agent', async () => {
  for (const argv of [['latest'], []]) {
    const { result, error, after, requests } = await pinRun(argv);
    assert.equal(error, undefined);
    assert.deepEqual(result, { from: current, to: '99.0.0', changed: true });
    assert.deepEqual(requests, ['/dist-tags']);
    assert.equal(NEWEST.exec(after.ci)![1], '99.0.0');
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

test('anything but exactly one match in each file is an error, and neither file is written', async () => {
  const ci = read(CI);
  const readme = read('README.md');
  const newestLine = NEWEST.exec(ci)![0];
  const cases: Array<[string, { ci?: string; readme?: string }, RegExp]> = [
    ['two newest lines in ci.yml', { ci: ci.replace(newestLine, `${newestLine}\n${newestLine}`) }, /ci\.yml.*found 2/],
    ['no newest line in ci.yml', { ci: ci.replace(newestLine, '') }, /ci\.yml.*found 0/],
    ['two sentences in the README', { readme: `${readme}\nSee also the newest pi it was tested with, ${current}.\n` }, /README\.md.*found 2/],
    ['no sentence in the README', { readme: readme.replace('the newest pi it was tested with', 'the newest pi') }, /README\.md.*found 0/],
    ['a newest line that is not a release', { ci: ci.replace(`pi: '${current}' }`, "pi: '1.10.0-rc.1' }") }, /ci\.yml.*found 0/],
    ['the two files disagree', { readme: readme.replace(`the newest pi it was tested with, ${current}`, 'the newest pi it was tested with, 1.5.2') }, /ci\.yml says .* README\.md says/],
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
  assert.equal(read(CI).includes(`pi: '${current}'`), true, 'the repository\'s own files are not touched');
});
