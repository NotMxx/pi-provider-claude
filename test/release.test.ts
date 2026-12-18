// The rules of the release automation (.github/workflows/release.yml, release-please-config.json) that a later edit could
// break with nothing failing until a release goes wrong: where a pre-release is published, who may publish, and what the
// first changelog looks like. docs/releasing.md explains the flow.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const workflow = read('.github/workflows/release.yml');
const pkg = JSON.parse(read('package.json'));

// The text of one job: from its key to the next job (jobs are the two-space keys under `jobs:`).
function job(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `release.yml has no job ${name}`);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

test('a pre-release is published to the dist-tag next, never to latest', () => {
  const publish = job('publish');
  const decision = publish.match(/^\s*(case "\$VERSION" in .* esac)$/m)?.[1];
  assert.ok(decision, 'the publish job decides the dist-tag in one `case "$VERSION"` line');
  const tagFor = (version: string) => execFileSync('bash', ['-c', `${decision}; printf %s "$dist_tag"`], { encoding: 'utf8', env: { VERSION: version, PATH: process.env.PATH } });
  for (const version of ['1.0.0-rc.1', '1.0.0-rc.12', '1.2.3-beta.4', '2.0.0-0']) assert.equal(tagFor(version), 'next', version);
  for (const version of ['1.0.0', '1.0.1', '2.10.3']) assert.equal(tagFor(version), 'latest', version);
  assert.match(publish, /npm publish "\$tarball" --tag "\$dist_tag" /);
  assert.doesNotMatch(workflow, /--tag[ =]"?latest/);
});

test('only the publish job can mint the OIDC token, and no job stores an npm token', () => {
  assert.equal([...workflow.matchAll(/^\s+id-token:/gm)].length, 1, 'id-token appears once');
  const publish = job('publish');
  assert.match(publish, /\n {4}environment: npm\n/);
  assert.match(publish, /\n {4}permissions:\n {6}id-token: write[^\n]*\n {6}contents: read\n {4}steps:/);
  assert.doesNotMatch(publish, /actions\/checkout|secrets\./);
  assert.doesNotMatch(workflow, /NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
  assert.equal([...workflow.matchAll(/^\s+npm publish /gm)].length, 1, 'one publish');
  // The GitHub App's key is in the release-please job only.
  for (const name of ['verify', 'publish', 'publish-release', 'alert']) assert.doesNotMatch(job(name), /secrets\./, name);
  assert.match(job('release-please'), /secrets\.CLAUDE_CODE_UPDATE_APP_KEY/);
});

test('the release is published after the package is on npm, and npm only after the checks', () => {
  assert.match(job('publish'), /\n {4}needs: \[release-please, verify, pack\]\n/);
  assert.match(job('publish-release'), /\n {4}needs: \[release-please, publish\]\n/);
  assert.match(job('verify'), /npm run typecheck\n[\s\S]*npm test\n/);
});

test('every action is pinned to a full commit with its version in a comment', () => {
  const uses = workflow.split('\n').filter((line) => /^\s*(- )?uses: /.test(line));
  assert.ok(uses.length >= 7);
  for (const line of uses) assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, line);
  assert.equal([...workflow.matchAll(/persist-credentials: false/g)].length, [...workflow.matchAll(/actions\/checkout@/g)].length);
});

test('release-please makes a draft, tagged pre-release candidate for a node package that is no longer private', () => {
  const config = JSON.parse(read('release-please-config.json'));
  assert.deepEqual(Object.keys(config.packages), ['.']);
  assert.deepEqual(
    { ...config.packages['.'], 'package-name': undefined },
    { 'release-type': 'node', 'include-component-in-tag': false, 'changelog-path': 'CHANGELOG.md', draft: true, 'force-tag-creation': true, prerelease: true, 'package-name': undefined },
  );
  assert.equal(config.packages['.']['package-name'], pkg.name);
  // Without a bootstrap point the first release PR would list the whole history; with a wrong one, too.
  if ('bootstrap-sha' in config) assert.match(config['bootstrap-sha'], /^[0-9a-f]{40}$/);
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.publishConfig.access, 'public');
  assert.deepEqual(JSON.parse(read('.release-please-manifest.json')), { '.': pkg.version });
});

test('CHANGELOG.md has a version heading, so release-please writes above it instead of nesting its own heading', () => {
  const changelog = read('CHANGELOG.md');
  assert.ok(changelog.startsWith('# Changelog\n'));
  assert.match(changelog, /\n###? v?[0-9[]/);
});

test('a release that stops after its tag is always reported, and its package outlives the approval wait', () => {
  // The action can fail after it made the tag; the tag must still reach the later jobs and the alert.
  assert.match(job('release-please'), /- id: tag\n\s+if: \$\{\{ !cancelled\(\) \}\}/);
  // A rejected, expired or cancelled approval is not always a failure().
  assert.match(job('alert'), /if: \$\{\{ always\(\) && needs\.release-please\.outputs\.tag != '' && needs\.publish-release\.result != 'success' \}\}/);
  // GitHub drops an approval after 30 days.
  assert.ok(Number(job('pack').match(/retention-days: (\d+)/)?.[1]) > 30);
});

test('the package is packed where no dependency has run', () => {
  assert.match(job('pack'), /npm pack --ignore-scripts/);
  assert.doesNotMatch(job('pack'), /npm ci|npm test|npm run/);
  assert.doesNotMatch(job('verify'), /npm pack|upload-artifact/);
});

// The publish step itself, run with an `npm` that answers from variables and records what it is asked to publish or tag.
const step = job('publish').match(/\n {6}- env:\n {10}TAG:[\s\S]*?\n {8}run: \|\n([\s\S]*)$/)?.[1];
const script = (step ?? '').replace(/^ {10}/gm, '').replace('sleep 3', 'true');
function runPublishStep(version: string, registry: { published?: 'same' | 'other'; latest?: string; broken?: boolean; tagFails?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'release-step-'));
  try {
    const file = `pi-provider-claude-${version}.tgz`;
    mkdirSync(join(dir, 'package'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'package', 'package.json'), JSON.stringify({ name: 'pi-provider-claude', version }));
    execFileSync('tar', ['-czf', join(dir, 'package', file), '-C', dir, 'package/package.json']);
    const tarball = readFileSync(join(dir, 'package', file));
    const integrity = registry.published === 'same' ? `sha512-${createHash('sha512').update(tarball).digest('base64')}` : 'sha512-other';
    writeFileSync(join(dir, 'bin', 'npm'), `#!/bin/bash
if [ "$1" = publish ]; then echo "$*" >> "${dir}/published"; exit 0; fi
if [ "$1" = dist-tag ]; then echo "$*" >> "${dir}/tagged"; [ -z "$TAG_FAILS" ]; exit $?; fi
if [ -n "$BROKEN" ]; then echo "npm error code E500" >&2; exit 1; fi
case "$*" in
*dist-tags*) if [ -n "$LATEST" ]; then echo "{\\"latest\\":\\"$LATEST\\"}"; else echo "npm error code E404" >&2; exit 1; fi ;;
*dist.integrity*) if [ -n "$PUBLISHED" ]; then echo "$INTEGRITY"; else echo "npm error code E404" >&2; exit 1; fi ;;
*) echo "unexpected: $*" >&2; exit 9 ;;
esac
`);
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, 'summary'), TAG: `v${version}`, FILE: file,
        SHA256: createHash('sha256').update(tarball).digest('hex'), INTEGRITY: integrity, PUBLISHED: registry.published ?? '', LATEST: registry.latest ?? '', BROKEN: registry.broken ? '1' : '', TAG_FAILS: registry.tagFails ? '1' : '',
      },
    });
    let published = '';
    try { published = readFileSync(join(dir, 'published'), 'utf8').replace(dir, ''); } catch { /* nothing was published */ }
    let tagged = '';
    try { tagged = readFileSync(join(dir, 'tagged'), 'utf8'); } catch { /* no dist-tag was moved */ }
    return { status: result.status, published, tagged, output: result.stdout + result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the publish step publishes once, only what was packed, and never moves latest back', { skip: process.platform !== 'linux' && 'the step runs on Linux' }, () => {
  assert.ok(step, 'the publish job ends with its publish step');
  const run = runPublishStep;
  const command = (version: string, tag: string) => `publish /package/pi-provider-claude-${version}.tgz --tag ${tag} --provenance --access public\n`;

  const first = run('1.0.0-rc.1', {});
  assert.deepEqual([first.status, first.published], [0, command('1.0.0-rc.1', 'next')], first.output);
  const stable = run('1.10.0', { latest: '1.9.0' });
  assert.deepEqual([stable.status, stable.published], [0, command('1.10.0', 'latest')], stable.output);
  const afterCandidate = run('1.0.0', { latest: '1.0.0-rc.1' });
  assert.deepEqual([afterCandidate.status, afterCandidate.published], [0, command('1.0.0', 'latest')], afterCandidate.output);

  const already = run('1.0.0-rc.1', { published: 'same', latest: '1.0.0-rc.1' });
  assert.deepEqual([already.status, already.published], [0, ''], already.output);
  const other = run('1.0.0-rc.1', { published: 'other', latest: '1.0.0-rc.1' });
  assert.deepEqual([other.status, other.published], [1, ''], other.output);
  const older = run('1.9.0', { latest: '1.10.0' });
  assert.deepEqual([older.status, older.published], [1, ''], older.output);
  const broken = run('1.0.0', { broken: true });
  assert.deepEqual([broken.status, broken.published], [1, ''], broken.output);
  // Only a pre-release moves latest, and never a stable release (published with --tag latest already).
  for (const r of [first, stable, afterCandidate]) assert.equal(r.tagged, '', r.output);
});

test('while there is no stable release, latest follows the newest release candidate; a stable one stops it', { skip: process.platform !== 'linux' && 'the step runs on Linux' }, () => {
  const moved = (version: string) => `dist-tag add pi-provider-claude@${version} latest\n`;
  const cases: [string, { published?: 'same'; latest?: string; tagFails?: boolean }, string][] = [
    ['1.0.0-rc.3', { latest: '1.0.0-rc.2' }, moved('1.0.0-rc.3')],
    ['1.0.0-rc.10', { latest: '1.0.0-rc.9' }, moved('1.0.0-rc.10')],
    ['1.1.0-rc.1', { latest: '1.0.0-rc.4' }, moved('1.1.0-rc.1')],
    // A re-run of a candidate that is already on npm still moves latest to it.
    ['1.0.0-rc.3', { published: 'same', latest: '1.0.0-rc.2' }, moved('1.0.0-rc.3')],
    // Once a stable release is latest, candidates stay on next.
    ['1.1.0-rc.1', { latest: '1.0.0' }, ''],
    // Never back: an older candidate, or the one latest already is.
    ['1.0.0-rc.2', { latest: '1.0.0-rc.3' }, ''],
    ['1.0.0-rc.3', { latest: '1.0.0-rc.3' }, ''],
  ];
  for (const [version, registry, expected] of cases) {
    const r = runPublishStep(version, registry);
    assert.deepEqual([r.status, r.tagged], [0, expected], `${version} after ${registry.latest}: ${r.output}`);
  }
  // A refused move does not fail a release that is already on npm: it is a warning with the command to run.
  const refused = runPublishStep('1.0.0-rc.3', { latest: '1.0.0-rc.2', tagFails: true });
  assert.equal(refused.status, 0, refused.output);
  assert.match(refused.output, /::warning::.*npm dist-tag add pi-provider-claude@1\.0\.0-rc\.3 latest/);
});
