// The settings file: what each field reads as when it is missing or odd.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readClaudeSettings, writeClaudeSettings } from '../src/settings.ts';
import { scratch } from './fixtures/scratch.ts';

test('a settings file without the trace field reads as trace off, and the other settings read as before', () => {
  const dir = scratch('ppc-settings-');
  assert.deepEqual(readClaudeSettings(dir), { claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k', trace: false }, 'no file');
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ claudeCodeContext: true, extraUsage: 'strict', webTools: false, contextWindow: '1m' }));
  assert.deepEqual(readClaudeSettings(dir), { claudeCodeContext: true, extraUsage: 'strict', webTools: false, contextWindow: '1m', trace: false });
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
