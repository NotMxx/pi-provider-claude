import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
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
