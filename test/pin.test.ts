// The pin script (scripts/pin-claude-code.ts): the chain from Anthropic's signed manifest to the npm package the
// extension downloads, and the rewrite of the pin. gpg runs for real, with a throwaway key.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Mismatch, changelogBetween, checkPackage, FINGERPRINT, newer, PLATFORMS, renderBody, rewrite, run, verifyManifest, type Pin } from '../scripts/pin-claude-code.ts';
import { fakeClaudeSource, fakePackage, fakeWindowsSource } from './fixtures/tarball.ts';
import { GPG } from './fixtures/platform.ts';
import { scratch } from './fixtures/scratch.ts';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

test('newer compares release versions by number, and refuses anything else', () => {
  assert.equal(newer('2.1.347', '2.1.346'), true);
  assert.equal(newer('2.10.0', '2.9.99'), true);
  assert.equal(newer('2.1.346', '2.1.346'), false);
  assert.equal(newer('2.1.332', '2.1.346'), false);
  assert.throws(() => newer('2.1.346-beta', '2.1.346'), /not a release version/);
});

test('the key in the repository is Anthropic\'s Claude Code release key, the fingerprint its docs give', { skip: GPG }, () => {
  const home = scratch('ppc-pin-gpg-');
  const out = execFileSync('gpg', ['--batch', '--with-colons', '--show-keys', join(root, 'scripts', 'claude-code-release-key.asc')], { env: { ...process.env, GNUPGHOME: home }, encoding: 'utf8' });
  assert.equal(out.split('\n').find((l) => l.startsWith('fpr:'))?.split(':')[9], FINGERPRINT);
  assert.equal(FINGERPRINT, '31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE');
});

/** A throwaway signing key, its public key file, and a detached signature maker. */
function signer() {
  const home = scratch('ppc-pin-sign-');
  const env = { ...process.env, GNUPGHOME: home };
  execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', 'Pin Test <pin@example.invalid>', 'ed25519', 'sign', 'never'], { env, stdio: 'ignore' });
  const fingerprint = execFileSync('gpg', ['--batch', '--with-colons', '--list-keys'], { env, encoding: 'utf8' }).split('\n').find((l) => l.startsWith('fpr:'))!.split(':')[9]!;
  const keyFile = join(home, 'key.asc');
  writeFileSync(keyFile, execFileSync('gpg', ['--batch', '--armor', '--export', fingerprint], { env }));
  const sign = (data: Buffer) => {
    writeFileSync(join(home, 'data'), data);
    execFileSync('gpg', ['--batch', '--yes', '--detach-sign', '--output', join(home, 'data.sig'), join(home, 'data')], { env, stdio: 'ignore' });
    return readFileSync(join(home, 'data.sig'));
  };
  return { fingerprint, keyFile, sign };
}

const manifest = (version: string) => Buffer.from(JSON.stringify({ version, platforms: { 'linux-x64': { checksum: 'a'.repeat(64), size: 1 } } }));

test('verifyManifest accepts a manifest signed by the pinned key and returns it', { skip: GPG }, async () => {
  const s = signer();
  const data = manifest('9.9.9');
  assert.deepEqual(await verifyManifest(data, s.sign(data), s.keyFile, s.fingerprint), JSON.parse(data.toString()));
});

test('verifyManifest refuses a changed manifest, another key\'s signature, and a key that is not the pinned one', { skip: GPG }, async () => {
  const s = signer();
  const other = signer();
  const data = manifest('9.9.9');
  const signature = s.sign(data);
  await assert.rejects(verifyManifest(manifest('9.9.8'), signature, s.keyFile, s.fingerprint), /not signed by/);
  await assert.rejects(verifyManifest(data, other.sign(data), s.keyFile, s.fingerprint), /not signed by/);
  await assert.rejects(verifyManifest(data, signature, s.keyFile, FINGERPRINT), /not signed by/);
  await assert.rejects(verifyManifest(data, signature, s.keyFile, FINGERPRINT), Mismatch);
  // A signature gpg cannot read (a broken download) was not checked: not a mismatch.
  await assert.rejects(verifyManifest(data, Buffer.from('not a signature'), s.keyFile, s.fingerprint), (e: Error) => !(e instanceof Mismatch) && /could not check/.test(e.message));
  await assert.rejects(verifyManifest(data, other.sign(data), s.keyFile, s.fingerprint), Mismatch, 'signed by another key');
});

test('checkPackage gives the pin when the npm package matches npm\'s integrity and the binary matches the signed manifest', () => {
  const { tgz, integrity } = fakePackage();
  const binary = Buffer.from(fakeClaudeSource());
  const signed = { checksum: createHash('sha256').update(binary).digest('hex'), size: binary.length };
  assert.deepEqual(checkPackage(tgz, { integrity, unpackedSize: 5000 }, signed), { integrity, bytes: tgz.length, unpacked: 5000 });
});

test('checkPackage refuses a package that is not npm\'s, or whose binary is not the one Anthropic signed', () => {
  const { tgz, integrity } = fakePackage();
  const binary = Buffer.from(fakeClaudeSource());
  const signed = { checksum: createHash('sha256').update(binary).digest('hex'), size: binary.length };
  assert.throws(() => checkPackage(tgz, { integrity: fakePackage({ version: '0.0.1' }).integrity, unpackedSize: 5000 }, signed), /does not match npm's integrity/);
  assert.throws(() => checkPackage(tgz, { integrity, unpackedSize: 5000 }, { ...signed, checksum: 'b'.repeat(64) }), /not the binary Anthropic signed/);
  assert.throws(() => checkPackage(tgz, { integrity, unpackedSize: 5000 }, { ...signed, size: signed.size + 1 }), /not the binary Anthropic signed/);
  // A package that does not match is a Mismatch, which the update workflow reports apart from an outage.
  assert.throws(() => checkPackage(tgz, { integrity, unpackedSize: 5000 }, { ...signed, size: signed.size + 1 }), Mismatch);
});

test('checkPackage reads the binary the platform runs: package/claude.exe for Windows, and refuses a package that holds only the other name', () => {
  const win = fakePackage({ platform: 'win32-x64' });
  const binary = Buffer.from(fakeWindowsSource());
  const signed = { checksum: createHash('sha256').update(binary).digest('hex'), size: binary.length };
  assert.deepEqual(checkPackage(win.tgz, { integrity: win.integrity, unpackedSize: 5000 }, signed, 'package/claude.exe'), { integrity: win.integrity, bytes: win.tgz.length, unpacked: 5000 });
  assert.throws(() => checkPackage(win.tgz, { integrity: win.integrity, unpackedSize: 5000 }, signed), /no package\/claude\b/);
  const posix = fakePackage();
  assert.throws(() => checkPackage(posix.tgz, { integrity: posix.integrity, unpackedSize: 5000 }, signed, 'package/claude.exe'), /no package\/claude\.exe/);
});

test('the pin covers Linux (stable) and macOS and Windows on x64 and arm64, and nothing else', () => {
  assert.deepEqual([...PLATFORMS].sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
});

const PIN: Pin = {
  version: '2.1.400',
  date: '2027-01-02',
  source: 'the `stable` channel',
  platforms: {
    'linux-x64': { integrity: `sha512-${'A'.repeat(86)}==`, bytes: 160 * 1024 * 1024, unpacked: 300 * 1024 * 1024 },
    'linux-arm64': { integrity: `sha512-${'B'.repeat(86)}==`, bytes: 170 * 1024 * 1024, unpacked: 320 * 1024 * 1024 },
    'darwin-arm64': { integrity: `sha512-${'C'.repeat(86)}==`, bytes: 150 * 1024 * 1024, unpacked: 310 * 1024 * 1024 },
    'darwin-x64': { integrity: `sha512-${'D'.repeat(86)}==`, bytes: 140 * 1024 * 1024, unpacked: 290 * 1024 * 1024 },
    'win32-x64': { integrity: `sha512-${'E'.repeat(86)}==`, bytes: 130 * 1024 * 1024, unpacked: 300 * 1024 * 1024 },
    'win32-arm64': { integrity: `sha512-${'F'.repeat(86)}==`, bytes: 135 * 1024 * 1024, unpacked: 320 * 1024 * 1024 },
  },
};

test('rewrite writes the version, the integrities and the sizes into the extension and the README', () => {
  const files = { env: read('src/env.ts'), binary: read('src/binary.ts'), readme: read('README.md') };
  const out = rewrite(files, PIN);
  assert.match(out.env, /export const CLAUDE_CODE_VERSION = '2\.1\.400';/);
  assert.match(out.env, /\(the `stable` channel on 2027-01-02\)/, 'where the version came from');
  assert.match(out.binary, /`@anthropic-ai\/claude-code-<platform>@2\.1\.400`/);
  assert.match(out.binary, /'linux-x64': \{ integrity: 'sha512-A{86}==', bytes: 167_772_160, unpacked: 314_572_800 \},/);
  assert.match(out.binary, /'linux-arm64': \{ integrity: 'sha512-B{86}==', bytes: 178_257_920, unpacked: 335_544_320 \},/);
  assert.match(out.binary, /'darwin-arm64': \{ integrity: 'sha512-C{86}==', bytes: 157_286_400, unpacked: 325_058_560 \},/);
  assert.match(out.binary, /'darwin-x64': \{ integrity: 'sha512-D{86}==', bytes: 146_800_640, unpacked: 304_087_040 \},/);
  assert.match(out.binary, /'win32-x64': \{ integrity: 'sha512-E{86}==', bytes: 136_314_880, unpacked: 314_572_800 \},/);
  assert.match(out.binary, /'win32-arm64': \{ integrity: 'sha512-F{86}==', bytes: 141_557_760, unpacked: 335_544_320 \},/);
  assert.match(out.readme, /pinned Claude Code release \(2\.1\.400\)/);
  assert.match(out.readme, /about 160 MB, 300 MB on disk, on x64; 170 MB and 320 MB on arm64/);
  assert.deepEqual(rewrite(out, PIN), out, 'a second rewrite changes nothing');
  // Only the pin changes.
  const changed = (a: string, b: string) => a.split('\n').filter((line, i) => line !== b.split('\n')[i]).length;
  assert.equal(changed(files.env, out.env), 2);
  assert.equal(changed(files.binary, out.binary), 7, 'the version in the comment and the six platforms');
  assert.equal(changed(files.readme, out.readme), 2);
});

test('rewrite refuses files whose pin it cannot find', () => {
  const files = { env: read('src/env.ts'), binary: read('src/binary.ts'), readme: read('README.md') };
  assert.throws(() => rewrite({ ...files, binary: files.binary.replace("'linux-arm64'", "'linux-arm'") }, PIN), /src\/binary\.ts/);
  assert.throws(() => rewrite({ ...files, binary: files.binary.replace("'win32-arm64'", "'win32-arm'") }, PIN), /src\/binary\.ts/);
  const { 'darwin-x64': _gone, ...fewer } = PIN.platforms;
  assert.throws(() => rewrite(files, { ...PIN, platforms: fewer }), /needs darwin-x64/, 'a pin that lacks a platform is never written half');
  assert.throws(() => rewrite({ ...files, readme: '# nothing here\n' }, PIN), /README\.md/);
});

const CHANGELOG = [
  '# Changelog',
  '',
  '## 2.1.348',
  '',
  '- Fixed a thing in 348',
  '- Fixed another with `code` and @octocat',
  '',
  '## 2.1.347',
  '',
  '- Added a thing in 347',
  '',
  '## 2.1.346',
  '',
  '- Old entry in 346',
  '',
  '## 2.1.341',
  '',
  '- Older entry in 341',
  '',
].join('\n');

test('changelogBetween gives the entries newer than the old pin up to the new one, as written', () => {
  const found = changelogBetween(CHANGELOG, '2.1.346', '2.1.348');
  assert.deepEqual(found, {
    status: 'found',
    truncated: false,
    text: '## 2.1.348\n\n- Fixed a thing in 348\n- Fixed another with `code` and @octocat\n\n## 2.1.347\n\n- Added a thing in 347',
  });
  // The new pin is included, the old one and anything newer than the new pin are not; skipped versions are fine.
  assert.equal((changelogBetween(CHANGELOG, '2.1.346', '2.1.347') as { text: string }).text, '## 2.1.347\n\n- Added a thing in 347');
  assert.match((changelogBetween(CHANGELOG, '2.1.340', '2.1.346') as { text: string }).text, /^## 2\.1\.346[\s\S]*## 2\.1\.341[\s\S]*Older entry in 341$/);
  assert.equal(changelogBetween(CHANGELOG.replace(/\n/g, '\r\n'), '2.1.346', '2.1.347').status, 'found');
});

test('changelogBetween says so when there is no entry, and never throws', () => {
  assert.deepEqual(changelogBetween(CHANGELOG, '2.1.348', '2.1.349'), { status: 'none' });
  assert.deepEqual(changelogBetween(CHANGELOG, '2.1.346', '2.1.346'), { status: 'none' });
  assert.deepEqual(changelogBetween('', '2.1.346', '2.1.347'), { status: 'none' });
  assert.deepEqual(changelogBetween('<html>not a changelog</html>\n## not a version\n## 2.1.347-beta\n', '2.1.346', '2.1.347'), { status: 'none' });
});

test('changelogBetween cuts long text at a line end and says it was cut', () => {
  const long = `## 2.1.347\n\n${Array.from({ length: 200 }, (_, i) => `- line ${i}`).join('\n')}\n`;
  const cut = changelogBetween(long, '2.1.346', '2.1.347', 100) as { status: string; text: string; truncated: boolean };
  assert.equal(cut.status, 'found');
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length <= 100);
  assert.ok(long.includes(cut.text) && long.startsWith(cut.text), 'a prefix of the entries');
  assert.match(cut.text.split('\n').at(-1)!, /^- line \d+$/, 'whole lines only');
  assert.equal((changelogBetween(long, '2.1.346', '2.1.347') as { truncated: boolean }).truncated, false);
});

const BODY_PIN: Pin = {
  ...PIN,
  platforms: {
    'linux-x64': { ...PIN.platforms['linux-x64']!, sha256: 'a'.repeat(64) },
    'linux-arm64': { ...PIN.platforms['linux-arm64']!, sha256: 'b'.repeat(64) },
  },
};

test('renderBody lists what was verified, then the changelog as unsigned text in a fence, then the issues it closes', () => {
  const changelog = changelogBetween(CHANGELOG, '2.1.346', '2.1.348');
  const body = renderBody({ from: '2.1.346', to: '2.1.348', pin: BODY_PIN, changelog, closes: [12, 7] });
  assert.match(body, /Pins Claude Code 2\.1\.346 → 2\.1\.348/);
  assert.ok(body.includes(FINGERPRINT), 'the signature key');
  assert.ok(body.includes(BODY_PIN.platforms['linux-x64']!.integrity) && body.includes(BODY_PIN.platforms['linux-arm64']!.integrity), 'the npm integrity');
  assert.ok(body.includes('a'.repeat(64)) && body.includes('b'.repeat(64)), 'the binary checksum');
  assert.ok(body.indexOf(FINGERPRINT) < body.indexOf('Unsigned text'), 'verification first');
  assert.match(body, /\*\*not\*\* covered by the signature/);
  assert.match(body, /^```text\n## 2\.1\.348\n[\s\S]*- Added a thing in 347\n```$/m);
  assert.ok(body.indexOf('Unsigned text') < body.indexOf('```text'), 'labeled before the fence');
  assert.ok(body.trimEnd().endsWith('Closes #12\nCloses #7'));
  assert.equal(renderBody({ from: '2.1.346', to: '2.1.348', pin: BODY_PIN, changelog }).includes('Closes'), false);
});

test('renderBody keeps the changelog inert: the fence is longer than any backtick run inside it', () => {
  const hostile = '## 2.1.347\n\n- ```` closes the shortest fences ````\n- ``` and this one ```\n```\n@everyone <img src=x onerror=alert(1)> [x](javascript:alert(1))\n- Closes #1\n';
  const body = renderBody({ from: '2.1.346', to: '2.1.347', pin: BODY_PIN, changelog: changelogBetween(hostile, '2.1.346', '2.1.347') });
  const opening = /^(`{3,})text$/m.exec(body)!;
  assert.equal(opening[1]!.length, 5, 'one more than the longest run (4)');
  const lines = body.split('\n');
  const start = lines.indexOf(opening[0]);
  const end = lines.findIndex((line, i) => i > start && /^`{3,}\s*$/.test(line) && line.trim().length >= opening[1]!.length);
  assert.ok(lines.slice(start + 1, end).join('\n').includes('@everyone <img'), 'the hostile text sits inside the fence');
  assert.equal(lines.slice(end + 1).filter((line) => /@everyone|<img|javascript:|Closes/.test(line)).length, 0, 'nothing of it outside the fence');
  assert.equal(lines.slice(start + 1, end).filter((line) => line.trim().length >= 5 && /^`+$/.test(line.trim())).length, 0, 'no line inside can close it');
});

test('renderBody keeps changelog text from closing issues: references inside the fence carry an invisible character, the real Closes lines do not', () => {
  const hostile = [
    '## 2.1.347',
    '',
    '- Closes #1, fixes #2 and Resolves NotMxx/pi-provider-claude#3',
    '- fixed GH-4 (see https://github.com/NotMxx/pi-provider-claude/issues/5 and /pull/6)',
    '- issue 7# 8 and a plain #-less 9',
  ].join('\n');
  const body = renderBody({ from: '2.1.346', to: '2.1.347', pin: BODY_PIN, changelog: changelogBetween(hostile, '2.1.346', '2.1.347'), closes: [12, 13] });
  const inside = body.slice(body.indexOf('```text'), body.lastIndexOf('```'));
  // Nothing in the fence is a reference GitHub could resolve: every number follows an invisible word joiner.
  assert.equal(/#\d|GH-\d|(issues|pull)\/\d/i.test(inside), false, 'no reference left intact in the fence');
  assert.ok(inside.includes('Closes #\u20601, fixes #\u20602 and Resolves NotMxx/pi-provider-claude#\u20603'));
  assert.ok(inside.includes('GH-\u20604') && inside.includes('/issues/\u20605') && inside.includes('/pull/\u20606'));
  assert.ok(inside.includes('issue 7# 8 and a plain #-less 9'), 'text that is no reference is left as written');
  // The pin's own closing lines, outside the fence, are untouched.
  assert.ok(body.trimEnd().endsWith('\n\nCloses #12\nCloses #13'));
  assert.equal(/#\u2060/.test(body.slice(body.lastIndexOf('```'))), false);
});

test('renderBody says so when the changelog has no entry or could not be fetched, and still lists what was verified', () => {
  for (const [changelog, text] of [[{ status: 'none' }, /No entry for 2\.1\.348 was found/], [{ status: 'unavailable' }, /could not be fetched/]] as const) {
    const body = renderBody({ from: '2.1.346', to: '2.1.348', pin: BODY_PIN, changelog, closes: [3] });
    assert.match(body, text);
    assert.ok(body.includes(FINGERPRINT));
    assert.equal(body.includes('```'), false);
    assert.ok(body.trimEnd().endsWith('Closes #3'));
  }
});

test('renderBody says when the changelog was cut', () => {
  const body = renderBody({ from: '2.1.346', to: '2.1.347', pin: BODY_PIN, changelog: { status: 'found', text: '## 2.1.347\n\n- a', truncated: true } });
  assert.match(body, /cut here/);
});

test('the CLI rejects a --close that is not issue numbers before anything is fetched, in the failure contract of the pin', () => {
  const closes = spawnSync(process.execPath, [join(root, 'scripts', 'pin-claude-code.ts'), '2.1.347', '--close', 'x; rm -rf'], { encoding: 'utf8' });
  assert.equal(closes.status, 1);
  assert.deepEqual(JSON.parse(closes.stdout), { failed: 'unchecked', message: '--close takes issue numbers separated by commas' });
  assert.equal(closes.stderr, '--close takes issue numbers separated by commas\n');
});

/**
 * The command end to end: a local server stands for the release host, npm and the changelog host, a throwaway key
 * signs the manifest, and the files the pin rewrites are a scratch copy. gpg and fetch run for real.
 */
async function pinRun(argv: (dir: string) => string[], options: { changelog?: string; latest?: string; manifestBinary?: Record<string, string>; edit?: (file: string, text: string) => string } = {}) {
  const version = '99.0.0';
  const s = signer();
  const bodyOf = (p: string) => Buffer.from(p.startsWith('win32') ? fakeWindowsSource(version) : fakeClaudeSource(version));
  const sha = (p: string) => createHash('sha256').update(bodyOf(p)).digest('hex');
  const platforms = PLATFORMS;
  const packed = Object.fromEntries(platforms.map((p) => [p, fakePackage({ version, platform: p })]));
  const named = (p: string) => options.manifestBinary?.[p] ?? (p.startsWith('win32') ? 'claude.exe' : 'claude');
  const data = Buffer.from(JSON.stringify({ version, platforms: Object.fromEntries(platforms.map((p) => [p, { binary: named(p), checksum: sha(p), size: bodyOf(p).length }])) }));
  const requests: string[] = [];
  let base = '';
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    requests.push(url);
    const send = (status: number, body: string | Buffer) => { res.statusCode = status; res.end(body); };
    if (url === '/releases/latest') return send(200, options.latest ?? version);
    if (url === `/releases/${version}/manifest.json`) return send(200, data);
    if (url === `/releases/${version}/manifest.json.sig`) return send(200, s.sign(data));
    if (url === '/changelog.md') return options.changelog === undefined ? send(404, 'not found') : send(200, options.changelog);
    for (const platform of platforms) {
      const name = `/registry/@anthropic-ai/claude-code-${platform}`;
      if (url === `${name}/${version}`) return send(200, JSON.stringify({ dist: { tarball: `${base}${name}/-/claude-code-${platform}-${version}.tgz`, integrity: packed[platform]!.integrity, unpackedSize: 5000 } }));
      if (url === `${name}/-/claude-code-${platform}-${version}.tgz`) return send(200, packed[platform]!.tgz);
    }
    return send(404, 'not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const dir = scratch('ppc-pin-run-');
    mkdirSync(join(dir, 'src'));
    for (const file of ['src/env.ts', 'src/binary.ts', 'README.md']) writeFileSync(join(dir, file), options.edit?.(file, read(file)) ?? read(file));
    const sources = { releases: `${base}/releases`, registry: `${base}/registry`, changelog: `${base}/changelog.md`, keyFile: s.keyFile, fingerprint: s.fingerprint, root: dir };
    const result = await run(argv(dir), sources);
    return { result, dir, requests, version };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the command with --body-file and --close writes the pin and a body with the changelog and the Closes lines', { skip: GPG }, async () => {
  const before = read('src/env.ts');
  const changelog = '# Changelog\n\n## 99.0.0\n\n- Fixed it, Closes #77 and NotMxx/pi-provider-claude#78\n\n## 2.0.0\n\n- Old\n';
  const { result, dir, version } = await pinRun((d) => ['latest', '--body-file', join(d, 'body.md'), '--close', '12,13'], { changelog });
  assert.deepEqual(result, { from: /CLAUDE_CODE_VERSION = '([^']*)'/.exec(before)![1], to: version, changed: true });
  assert.match(readFileSync(join(dir, 'src', 'env.ts'), 'utf8'), /CLAUDE_CODE_VERSION = '99\.0\.0'/);
  assert.equal(read('src/env.ts'), before, 'the repository\'s own files are not touched');
  const body = readFileSync(join(dir, 'body.md'), 'utf8');
  assert.match(body, /Pins Claude Code \S+ → 99\.0\.0/);
  assert.ok(body.includes('Fixed it, Closes #\u206077 and NotMxx/pi-provider-claude#\u206078'), 'the changelog, with its references defused');
  assert.ok(!body.includes('Old'), 'only the entries newer than the pin');
  assert.ok(body.trimEnd().endsWith('\n\nCloses #12\nCloses #13'));
  assert.equal(body.match(/^Closes #\d+$/gm)?.length, 2, 'the only closing lines are the two asked for');
});

test('the command writes the body with the changelog marked unavailable when the changelog cannot be fetched, and the pin still lands', { skip: GPG }, async () => {
  const { result, dir, requests } = await pinRun((d) => ['99.0.0', '--body-file', join(d, 'body.md'), '--close', '12,13']);
  assert.equal(result.changed, true);
  assert.ok(requests.includes('/changelog.md'), 'the changelog was asked for');
  assert.match(readFileSync(join(dir, 'src', 'env.ts'), 'utf8'), /CLAUDE_CODE_VERSION = '99\.0\.0'/);
  const body = readFileSync(join(dir, 'body.md'), 'utf8');
  assert.match(body, /The changelog could not be fetched from anthropics\/claude-code/);
  assert.equal(body.includes('```'), false);
  assert.ok(body.trimEnd().endsWith('\n\nCloses #12\nCloses #13'));
});

test('the command without --body-file writes no body, and a release that is not newer changes nothing', { skip: GPG }, async () => {
  const none = await pinRun((d) => ['99.0.0', '--close', '12'], { changelog: '## 99.0.0\n\n- x\n' });
  assert.equal(none.result.changed, true);
  assert.equal(existsSync(join(none.dir, 'body.md')), false);
  assert.equal(none.requests.includes('/changelog.md'), false, 'the changelog is only fetched for a body');
  const old = await pinRun((d) => ['latest', '--body-file', join(d, 'body.md')], { latest: '1.0.0' });
  assert.deepEqual(old.result, { from: /CLAUDE_CODE_VERSION = '([^']*)'/.exec(read('src/env.ts'))![1], to: '1.0.0', changed: false });
  assert.equal(existsSync(join(old.dir, 'body.md')), false);
  assert.equal(readFileSync(join(old.dir, 'src', 'env.ts'), 'utf8'), read('src/env.ts'));
  assert.deepEqual(old.requests, ['/releases/latest']);
});

test('the command pins every platform: each package is read for the binary it runs (claude.exe on Windows) and checked against the signed manifest', { skip: GPG }, async () => {
  const { result, dir, requests } = await pinRun(() => ['99.0.0']);
  assert.equal(result.changed, true);
  const binary = readFileSync(join(dir, 'src', 'binary.ts'), 'utf8');
  for (const platform of PLATFORMS) {
    assert.match(binary, new RegExp(`^  '${platform}': \\{ integrity: 'sha512-[A-Za-z0-9+/]{86}==', bytes: [\\d_]+, unpacked: 5_000 \\},$`, 'm'), platform);
    assert.ok(requests.includes(`/registry/@anthropic-ai/claude-code-${platform}/-/claude-code-${platform}-99.0.0.tgz`), `${platform} was downloaded`);
  }
});

test('the command refuses a signed manifest that names another binary than the one the extension runs, as a mismatch', { skip: GPG }, async () => {
  await assert.rejects(pinRun(() => ['99.0.0'], { manifestBinary: { 'win32-x64': 'claude' } }), (error: Error) => error instanceof Mismatch && /win32-x64.*claude\.exe/.test(error.message));
});

// The pin of a release the repository already pins, for a platform it did not cover yet: the way the macOS and Windows pins were added.
const withoutNewPlatforms = (file: string, text: string) => file === 'src/binary.ts'
  ? text.split('\n').filter((line) => !/^ {2}'(darwin|win32)-/.test(line)).join('\n')
  : file === 'src/env.ts' ? text.replace(/CLAUDE_CODE_VERSION = '[^']*'/, "CLAUDE_CODE_VERSION = '99.0.0'") : text;

test('the command adds the platforms a pin lacks to the version it already pins, and a pin that covers every platform stays as it is', { skip: GPG }, async () => {
  const { result, dir } = await pinRun(() => ['99.0.0'], { edit: withoutNewPlatforms });
  assert.deepEqual(result, { from: '99.0.0', to: '99.0.0', changed: true });
  const binary = readFileSync(join(dir, 'src', 'binary.ts'), 'utf8');
  for (const platform of PLATFORMS) assert.match(binary, new RegExp(`^  '${platform}': \\{ integrity: 'sha512-`, 'm'), platform);
  assert.equal(readFileSync(join(dir, 'src', 'env.ts'), 'utf8'), withoutNewPlatforms('src/env.ts', read('src/env.ts')), 'the version and its date are not rewritten');
  const again = await pinRun(() => ['99.0.0'], { edit: (file, text) => (file === 'src/env.ts' ? withoutNewPlatforms(file, text) : text) });
  assert.deepEqual(again.result, { from: '99.0.0', to: '99.0.0', changed: false });
  assert.deepEqual(again.requests.filter((url) => url.endsWith('.tgz')), [], 'nothing was downloaded');
});
