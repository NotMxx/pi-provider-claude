// The rules of the release automation (.github/workflows/release.yml, release-please-config.json) that a later edit could
// break with nothing failing until a release goes wrong: where a pre-release is published, who may publish, and what the
// first changelog looks like. docs/releasing.md explains the flow.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
  assert.match(job('publish'), /\n {4}needs: \[release-please, verify\]\n/);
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
