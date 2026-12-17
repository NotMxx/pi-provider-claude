import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { hideAccountEmail } from '../src/privacy.ts';
import { assertMode, POSIX_ONLY } from './fixtures/platform.ts';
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
  assertMode(file, 0o600);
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

test('a config that cannot be written is left as it is, with no error and no temporary file left behind', { skip: POSIX_ONLY }, () => {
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

test('other shapes of config are not written, and a linked config is not followed', { skip: POSIX_ONLY }, () => {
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
