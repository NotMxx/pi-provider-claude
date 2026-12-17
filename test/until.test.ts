import assert from 'node:assert/strict';
import { test } from 'node:test';
import { until } from './fixtures/until.ts';

test('until returns the first value that is not empty, and checks again until then', async () => {
  let calls = 0;
  assert.equal(await until(() => (++calls >= 3 ? 'ready' : undefined), 'three calls'), 'ready');
  assert.equal(calls, 3);
});

test('until waits for a check that is asynchronous too', async () => {
  let calls = 0;
  assert.equal(await until(async () => ++calls >= 2, 'two calls'), true);
});

test('until throws after the time given, and says what it waited for and how long', async () => {
  await assert.rejects(until(() => false, 'the impossible', 60), { message: 'timed out after 60 ms waiting for the impossible' });
});
