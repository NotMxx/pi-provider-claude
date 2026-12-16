// S2: reading pi-ai's price catalog. A catalog that cannot be read is not remembered as missing: the next ask tries again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiListRates, catalogReader, type Rates } from '../src/cost.ts';

const RATES: Rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

test('a catalog that failed to load is asked again by the next call, and each failure says why', async () => {
  let loads = 0;
  let failing = true;
  const rates = catalogReader(async () => {
    loads++;
    if (failing) throw new Error('boom');
    return new Map([['claude-x', RATES]]);
  });
  const why: string[] = [];
  assert.equal(await rates('claude-x', (reason) => why.push(reason)), undefined);
  assert.equal(await rates('claude-x', (reason) => why.push(reason)), undefined);
  assert.deepEqual(why, ['boom', 'boom']);
  assert.equal(loads, 2, 'a failure is not cached');
  failing = false;
  assert.deepEqual(await rates('claude-x', (reason) => why.push(reason)), RATES);
  assert.equal(why.length, 2, 'nothing is reported when it works');
  assert.deepEqual(await rates('claude-x'), RATES);
  assert.equal(loads, 3, 'a catalog that loaded is read once');
});

test('a model the catalog does not have is not a failure: no price, nothing reported', async () => {
  const rates = catalogReader(async () => new Map([['claude-x', RATES]]));
  const why: string[] = [];
  assert.equal(await rates('claude-unknown', (reason) => why.push(reason)), undefined);
  assert.deepEqual(why, []);
});

test('the default reader prices a model of the real catalog', async () => {
  const found = await apiListRates('claude-sonnet-5-5');
  assert.ok(found && found.input > 0);
});
