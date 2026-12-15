import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { disableIdleCompaction, hideAccountEmail } from '../src/privacy.ts';
import { scratch } from './fixtures/scratch.ts';

function config(value: unknown): { dir: string; file: string } {
  const dir = join(scratch('ppc-privacy-'), 'claude-code');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '.claude.json');
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return { dir, file };
}

test('the account email is removed from Claude Code\'s config, and everything else is kept', () => {
  const { dir, file } = config({ oauthAccount: { accountUuid: 'a', emailAddress: 'owner@example.invalid', fullName: 'Owner' }, userID: 'u' });
  hideAccountEmail(dir);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { oauthAccount: { accountUuid: 'a', fullName: 'Owner' }, userID: 'u' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a config without the email is left untouched, and a missing or unreadable one is no error', () => {
  const { dir, file } = config({ oauthAccount: { accountUuid: 'a' } });
  const before = statSync(file).mtimeMs;
  const text = readFileSync(file, 'utf8');
  hideAccountEmail(dir);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.equal(statSync(file).mtimeMs, before);
  const empty = join(scratch('ppc-privacy-'), 'none');
  hideAccountEmail(empty);
  assert.equal(existsSync(empty), false);
  writeFileSync(file, '{not json');
  hideAccountEmail(dir);
  assert.equal(readFileSync(file, 'utf8'), '{not json');
});

test('a config that cannot be written is left as it is, with no error and no temporary file left behind', () => {
  const { dir, file } = config({ oauthAccount: { emailAddress: 'owner@example.invalid' } });
  const text = readFileSync(file, 'utf8');
  chmodSync(dir, 0o500);
  try {
    hideAccountEmail(dir);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.deepEqual(readdirSync(dir), ['.claude.json']);
});

test('other shapes of config are not written, and a linked config is not followed', () => {
  for (const value of [{ oauthAccount: null }, [], 'x', null]) {
    const { dir, file } = config(value);
    const before = statSync(file).mtimeMs;
    hideAccountEmail(dir);
    assert.equal(statSync(file).mtimeMs, before, JSON.stringify(value));
  }
  const { file: target } = config({ oauthAccount: { emailAddress: 'owner@example.invalid' } });
  const dir = join(scratch('ppc-privacy-'), 'claude-code');
  mkdirSync(dir, { recursive: true });
  symlinkSync(target, join(dir, '.claude.json'));
  hideAccountEmail(dir);
  assert.ok(lstatSync(join(dir, '.claude.json')).isSymbolicLink());
  assert.match(readFileSync(target, 'utf8'), /owner@example\.invalid/);
});

test('Claude Code\'s own idle compaction is turned off in the config folder\'s settings.json, keeping the other settings and the rights', () => {
  const dir = join(scratch('ppc-privacy-'), 'claude-code');
  mkdirSync(dir, { recursive: true });
  disableIdleCompaction(dir);
  const file = join(dir, 'settings.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { idleCompaction: false });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  writeFileSync(file, JSON.stringify({ model: 'x', idleCompaction: true }), { mode: 0o600 });
  disableIdleCompaction(dir);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { model: 'x', idleCompaction: false });
  const before = statSync(file).mtimeMs;
  disableIdleCompaction(dir);
  assert.equal(statSync(file).mtimeMs, before, 'already off: not written again');
  assert.deepEqual(readdirSync(dir), ['settings.json']);
});

test('an unreadable, linked or missing settings.json folder is left as it is, with no error', () => {
  const dir = join(scratch('ppc-privacy-'), 'claude-code');
  disableIdleCompaction(dir);
  assert.equal(existsSync(dir), false, 'a missing config folder is not made');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  writeFileSync(file, '{not json');
  disableIdleCompaction(dir);
  assert.equal(readFileSync(file, 'utf8'), '{not json');
  writeFileSync(file, '[1]');
  disableIdleCompaction(dir);
  assert.equal(readFileSync(file, 'utf8'), '[1]');
  const target = join(scratch('ppc-privacy-'), 'target.json');
  writeFileSync(target, '{}');
  const linked = join(scratch('ppc-privacy-'), 'claude-code');
  mkdirSync(linked, { recursive: true });
  symlinkSync(target, join(linked, 'settings.json'));
  disableIdleCompaction(linked);
  assert.equal(readFileSync(target, 'utf8'), '{}', 'a linked settings.json is not followed');
});
