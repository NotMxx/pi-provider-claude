// The pin script (scripts/pin-claude-code.ts): the chain from Anthropic's signed manifest to the npm package the
// extension downloads, and the rewrite of the pin. gpg runs for real, with a throwaway key.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Mismatch, changelogBetween, checkPackage, FINGERPRINT, newer, renderBody, rewrite, verifyManifest, type Pin } from '../scripts/pin-claude-code.ts';
import { fakeClaudeSource, fakePackage } from './fixtures/tarball.ts';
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

test('the key in the repository is Anthropic\'s Claude Code release key, the fingerprint its docs give', () => {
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

test('verifyManifest accepts a manifest signed by the pinned key and returns it', async () => {
  const s = signer();
  const data = manifest('9.9.9');
  assert.deepEqual(await verifyManifest(data, s.sign(data), s.keyFile, s.fingerprint), JSON.parse(data.toString()));
});

test('verifyManifest refuses a changed manifest, another key\'s signature, and a key that is not the pinned one', async () => {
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

const PIN: Pin = {
  version: '2.1.400',
  date: '2027-01-02',
  source: 'the `stable` channel',
  platforms: {
    'linux-x64': { integrity: `sha512-${'A'.repeat(86)}==`, bytes: 160 * 1024 * 1024, unpacked: 300 * 1024 * 1024 },
    'linux-arm64': { integrity: `sha512-${'B'.repeat(86)}==`, bytes: 170 * 1024 * 1024, unpacked: 320 * 1024 * 1024 },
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
  assert.match(out.readme, /pinned Claude Code release \(2\.1\.400\)/);
  assert.match(out.readme, /about 160 MB, 300 MB on disk, on x64; 170 MB and 320 MB on arm64/);
  assert.deepEqual(rewrite(out, PIN), out, 'a second rewrite changes nothing');
  // Only the pin changes.
  const changed = (a: string, b: string) => a.split('\n').filter((line, i) => line !== b.split('\n')[i]).length;
  assert.equal(changed(files.env, out.env), 2);
  assert.equal(changed(files.binary, out.binary), 3);
  assert.equal(changed(files.readme, out.readme), 2);
});

test('rewrite refuses files whose pin it cannot find', () => {
  const files = { env: read('src/env.ts'), binary: read('src/binary.ts'), readme: read('README.md') };
  assert.throws(() => rewrite({ ...files, binary: files.binary.replace("'linux-arm64'", "'linux-arm'") }, PIN), /src\/binary\.ts/);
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
