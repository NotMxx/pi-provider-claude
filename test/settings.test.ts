// The settings file: what each field reads as when it is missing or odd.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { IDLE_COMPACTION_TOKENS, IDLE_COMPACTIONS, readClaudeSettings, writeClaudeSettings } from '../src/settings.ts';
import { scratch } from './fixtures/scratch.ts';

test('a settings file without the trace field reads as trace off, and the other settings read as before', () => {
  const dir = scratch('ppc-settings-');
  assert.deepEqual(readClaudeSettings(dir), { claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k', trace: false, idleCompaction: '200k', apiCost: false }, 'no file');
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ claudeCodeContext: true, extraUsage: 'strict', webTools: false, contextWindow: '1m' }));
  assert.deepEqual(readClaudeSettings(dir), { claudeCodeContext: true, extraUsage: 'strict', webTools: false, contextWindow: '1m', trace: false, idleCompaction: '200k', apiCost: false });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ trace: 'yes' }));
  assert.equal(readClaudeSettings(dir).trace, false, 'only true turns it on');
});

test('the trace setting is saved and read back, and saving the others keeps it off', () => {
  const dir = scratch('ppc-settings-');
  writeClaudeSettings(dir, { claudeCodeContext: false, extraUsage: 'ask', trace: true });
  assert.equal(readClaudeSettings(dir).trace, true);
  writeClaudeSettings(dir, { claudeCodeContext: false, extraUsage: 'ask' });
  assert.equal(readClaudeSettings(dir).trace, false);
});

test('idle compaction: off, 100k, 200k (the default) or 300k; anything else, or nothing, reads as 200k', () => {
  assert.deepEqual([...IDLE_COMPACTIONS], ['off', '100k', '200k', '300k']);
  assert.deepEqual(IDLE_COMPACTION_TOKENS, { '100k': 100_000, '200k': 200_000, '300k': 300_000 });
  const dir = scratch('ppc-settings-');
  assert.equal(readClaudeSettings(dir).idleCompaction, '200k', 'no file');
  for (const value of IDLE_COMPACTIONS) {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ idleCompaction: value }));
    assert.equal(readClaudeSettings(dir).idleCompaction, value);
  }
  for (const odd of ['500k', 'on', true, false, 200000, null]) {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ idleCompaction: odd }));
    assert.equal(readClaudeSettings(dir).idleCompaction, '200k', JSON.stringify(odd));
  }
});

test('idle compaction is saved and read back, and saving the others without it resets it to the default', () => {
  const dir = scratch('ppc-settings-');
  writeClaudeSettings(dir, { claudeCodeContext: false, extraUsage: 'ask', idleCompaction: 'off' });
  assert.equal(readClaudeSettings(dir).idleCompaction, 'off');
  assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).idleCompaction, 'off');
  writeClaudeSettings(dir, { claudeCodeContext: false, extraUsage: 'ask', idleCompaction: '300k' });
  assert.equal(readClaudeSettings(dir).idleCompaction, '300k');
  writeClaudeSettings(dir, { claudeCodeContext: false, extraUsage: 'ask' });
  assert.equal(readClaudeSettings(dir).idleCompaction, '200k');
});

test('API-equivalent cost: only true turns it on; an older file without the key, or an odd value, reads as off, and the other settings read as before (S2)', () => {
  const dir = scratch('ppc-settings-');
  assert.equal(readClaudeSettings(dir).apiCost, false, 'no file');
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ claudeCodeContext: true, extraUsage: 'allow', webTools: false, contextWindow: '1m', trace: true, idleCompaction: '100k' }));
  assert.deepEqual(readClaudeSettings(dir), { claudeCodeContext: true, extraUsage: 'allow', webTools: false, contextWindow: '1m', trace: true, idleCompaction: '100k', apiCost: false });
  for (const odd of ['yes', 1, null, 'true']) {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ apiCost: odd }));
    assert.equal(readClaudeSettings(dir).apiCost, false, JSON.stringify(odd));
  }
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ apiCost: true }));
  assert.equal(readClaudeSettings(dir).apiCost, true);
});

test('API-equivalent cost is saved and read back, and saving the others without it resets it to off', () => {
  const dir = scratch('ppc-settings-');
  writeClaudeSettings(dir, { claudeCodeContext: false, extraUsage: 'ask', apiCost: true });
  assert.equal(readClaudeSettings(dir).apiCost, true);
  assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).apiCost, true);
  writeClaudeSettings(dir, { claudeCodeContext: false, extraUsage: 'ask' });
  assert.equal(readClaudeSettings(dir).apiCost, false);
  assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).apiCost, false);
});
