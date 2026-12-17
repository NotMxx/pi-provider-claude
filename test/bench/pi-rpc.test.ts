// bench/pi-rpc.ts against a stand-in for pi (a node one-liner): a crashed pi must fail a waiter at once, with its stderr tail.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PiProcess } from '../../bench/pi-rpc.ts';

const options = { env: { PATH: process.env.PATH ?? '' }, cwd: process.cwd() };
const crash = (script: string) => new PiProcess(process.execPath, ['-e', script], options);

test('a waiter registered while pi runs fails when pi exits, with the stderr tail, not after its timeout', async () => {
  const pi = crash('console.error("first"); console.error("boom: no model"); setTimeout(() => process.exit(3), 100)');
  const started = Date.now();
  await assert.rejects(pi.waitFor((r) => r.type === 'never', 20_000, 0, 'the answer'), /pi exited while waiting for the answer: .*first \| boom: no model/);
  assert.ok(Date.now() - started < 5000, 'it did not wait for the timeout');
});

test('a waiter registered after pi has exited fails at once with the stderr tail', async () => {
  const pi = crash('console.error("late words"); process.exit(1)');
  assert.equal(await pi.exit, 1);
  const started = Date.now();
  await assert.rejects(pi.waitFor((r) => r.type === 'never', 20_000, 0, 'the answer'), /pi exited while waiting for the answer: late words/);
  assert.ok(Date.now() - started < 1000);
});

test('records pi wrote before it exited are still found, by a waiter registered before or after the exit', async () => {
  const pi = crash('console.log(JSON.stringify({ type: "ready" })); process.exit(0)');
  assert.deepEqual(await pi.waitFor((r) => r.type === 'ready', 5000), { type: 'ready' });
  await pi.exit;
  assert.deepEqual(await pi.waitFor((r) => r.type === 'ready', 5000), { type: 'ready' });
});

test('a pi that stays silent still ends in the timeout message', async () => {
  const pi = crash('setTimeout(() => {}, 30_000)');
  try {
    await assert.rejects(pi.waitFor((r) => r.type === 'never', 200, 0, 'the answer'), /timed out after 200 ms waiting for the answer/);
  } finally { await pi.close(1000); }
});
