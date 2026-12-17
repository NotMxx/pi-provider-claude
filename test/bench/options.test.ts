// BENCH_REPEATS and BENCH_SIZES are checked before anything is installed or run (bench/options.ts), and `npm run bench`
// stops on a bad one with one line on stderr, exit code 1 and no file written under bench/results.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseRepeats, parseSizes, readOptions } from '../../bench/options.ts';

const run = join(import.meta.dirname, '..', '..', 'bench', 'run.ts');
const results = join(import.meta.dirname, '..', '..', 'bench', 'results');

test('the repeat count is a positive integer, 5 when unset', () => {
  assert.equal(parseRepeats(undefined), 5);
  assert.equal(parseRepeats('1'), 1);
  assert.equal(parseRepeats(' 12 '), 12);
  for (const bad of ['', 'abc', '0', '-1', '2.5', '1e3', '3x', ' ', '99999999999999999999']) {
    assert.throws(() => parseRepeats(bad), (error: Error) => /^BENCH_REPEATS must be a positive whole number/.test(error.message) && error.message.includes(JSON.stringify(bad)) && !error.message.includes('\n'), `rejects ${JSON.stringify(bad)}`);
  }
});

test('the sizes are known sizes, both when unset, each once and in the order given', () => {
  assert.deepEqual(parseSizes(undefined), ['short', 'long']);
  assert.deepEqual(parseSizes('long'), ['long']);
  assert.deepEqual(parseSizes(' long , short '), ['long', 'short']);
  assert.deepEqual(parseSizes('short,short'), ['short']);
  for (const bad of ['', 'medium', 'short,', 'short,huge', ',']) {
    assert.throws(() => parseSizes(bad), (error: Error) => /^BENCH_SIZES must list sizes from: short, long/.test(error.message) && error.message.includes(JSON.stringify(bad)) && !error.message.includes('\n'), `rejects ${JSON.stringify(bad)}`);
  }
});

test('readOptions reads both from the environment', () => {
  assert.deepEqual(readOptions({}), { repeats: 5, sizes: ['short', 'long'] });
  assert.deepEqual(readOptions({ BENCH_REPEATS: '2', BENCH_SIZES: 'short' }), { repeats: 2, sizes: ['short'] });
  assert.throws(() => readOptions({ BENCH_REPEATS: 'many' }), /BENCH_REPEATS/);
  assert.throws(() => readOptions({ BENCH_SIZES: 'tiny' }), /BENCH_SIZES/);
});

for (const [name, value] of [['BENCH_REPEATS', 'many'], ['BENCH_REPEATS', '0'], ['BENCH_SIZES', 'tiny']] as const) {
  test(`npm run bench with ${name}=${value} stops before installing anything: one line, exit code 1, no result file`, () => {
    const before = existsSync(results) ? readdirSync(results).sort() : [];
    const started = Date.now();
    const result = spawnSync(process.execPath, [run], { env: { PATH: process.env.PATH ?? '', [name]: value }, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(`^bench: ${name} `));
    assert.equal(result.stderr.trimEnd().split('\n').length, 1, result.stderr);
    assert.ok(Date.now() - started < 30_000, 'it did not start installing');
    assert.deepEqual(existsSync(results) ? readdirSync(results).sort() : [], before);
  });
}
