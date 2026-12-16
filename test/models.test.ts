import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { apiListRates } from '../src/cost.ts';
import { claudeModel, claudeModels } from '../src/models.ts';

// Claude Code 2.1.346 keeps adaptive thinking on for these models whatever it is told, so "off" would quietly run at
// the model's default effort (medium). Marked unsupported, pi does not offer it and moves it to the lowest level.
const ALWAYS_THINKING = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-haiku-5-5'];

test('pi does not offer "off" on a model whose thinking Claude Code cannot turn off, and moves it to the lowest level', () => {
  for (const id of ALWAYS_THINKING) {
    const model = claudeModel(id)!;
    assert.ok(!getSupportedThinkingLevels(model).includes('off'), `${id} offers off`);
    assert.notEqual(clampThinkingLevel(model, 'off'), 'off', id);
  }
  assert.equal(clampThinkingLevel(claudeModel('claude-haiku-5-5')!, 'off'), 'low');
});

test('pi still offers "off" on the models whose thinking Claude Code turns off', () => {
  const offering = claudeModels(1_000_000).filter((m) => getSupportedThinkingLevels(m).includes('off')).map((m) => m.id);
  assert.deepEqual(offering, ['claude-opus-5', 'claude-sonnet-5']);
});

// S3 (CI guard): the API-equivalent cost prices a model by its id in pi-ai's `anthropic` catalog (src/cost.ts); a model of
// ours the catalog lacks would silently be priced at 0. Adding a model to models.ts without a price fails here instead.
test('every model the extension declares has a price in the pi-ai anthropic catalog, the one the API-equivalent cost reads', async () => {
  const catalog = new Map(getBuiltinModels('anthropic').map((m) => [m.id, m.cost]));
  const ids = claudeModels(1_000_000).map((m) => m.id);
  assert.ok(ids.length > 0);
  const missing = ids.filter((id) => !catalog.has(id));
  assert.deepEqual(missing, [], `no price in the pi-ai catalog for: ${missing.join(', ')}`);
  for (const id of ids) {
    const rates = await apiListRates(id);
    assert.deepEqual(rates, catalog.get(id), `${id}: cost.ts reads the same price`);
    assert.ok(rates && rates.input > 0 && rates.output > 0 && rates.cacheRead > 0 && rates.cacheWrite > 0, `${id} is priced at 0`);
  }
});
