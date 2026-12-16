// pi 1.2.0 hands extensions its own copy of pi-ai, which lacks some later helpers (parseToolCallArguments among them),
// so a missing one fails only at the first tool call. The extension uses from pi-ai only the values checked
// present there, and parses tool arguments itself. It reads pi-ai as a namespace (`import * as piAi`) so that a pi lacking
// a value reaches the load check in src/pi-check.ts instead of failing when the module links.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PI_AI_VALUES, PI_METHODS } from '../src/pi-check.ts';
import { toolArguments } from '../src/provider/provider.ts';

// Checked in pi 1.2.0's extension runtime on 2026-11-10; renderSystemMessageUpdate on 2026-12-16, also in pi 0.99.1 (the extension runtime's pi-ai entry re-exports pi-ai's index).
const IN_PI_1_2 = ['calculateCost', 'createAssistantMessageEventStream', 'createProvider', 'getCurrentSystemPrompt', 'getCurrentTools', 'parseStreamingJson', 'renderSystemMessageUpdate'];

/** The text of every source file of the extension, by path. */
function sources() {
  const src = join(import.meta.dirname, '..', 'src');
  return readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => [f, readFileSync(join(src, f), 'utf8')] as const);
}

test('pi-ai is imported as a namespace, never by named values: a pi that lacks one must reach the load check', () => {
  const named: string[] = [];
  for (const [f, text] of sources()) {
    for (const m of text.matchAll(/(?:import|export)\s*\{([^}]*)\}\s*from\s*'@earendil-works\/pi-ai'/g)) {
      if (!/(?:import|export)\s+type\b/.test(m[0]) && m[1]!.split(',').some((n) => n.trim() && !n.trim().startsWith('type '))) named.push(f);
    }
  }
  assert.deepEqual(named, []);
});

test('the extension uses from pi-ai only values pi 1.2.0 gives extensions, and the load check lists exactly those', () => {
  const used = new Set<string>();
  for (const [, text] of sources()) for (const m of text.matchAll(/\bpiAi\.(\w+)/g)) used.add(m[1]!);
  assert.deepEqual([...used].filter((n) => !IN_PI_1_2.includes(n)), []);
  assert.deepEqual([...used].sort(), [...PI_AI_VALUES].sort());
});

test('the extension calls on `pi` only the methods the load check lists', () => {
  const used = new Set<string>();
  for (const [, text] of sources()) for (const m of text.matchAll(/\bpi\.(\w+)\(/g)) used.add(m[1]!);
  assert.deepEqual([...used].sort(), [...PI_METHODS].sort());
});

test('tool arguments: a JSON object is kept; empty is {}; anything else is {} with the reason', () => {
  assert.deepEqual(toolArguments('{"path":"a.txt"}'), { arguments: { path: 'a.txt' } });
  assert.deepEqual(toolArguments(''), { arguments: {} });
  assert.deepEqual(toolArguments('  '), { arguments: {} });
  const list = toolArguments('[1,2]');
  assert.deepEqual(list.arguments, {});
  assert.match(list.argumentsError!, /must be a JSON object/);
  const broken = toolArguments('{"path": ');
  assert.deepEqual(broken.arguments, {});
  assert.match(broken.argumentsError!, /JSON/);
});
