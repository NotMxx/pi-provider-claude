// What the real Claude Code sends to the API of pi's tools and system prompt, on the pinned binary against the scripted API: the prompt
// without pi's `<tools>` list, the tools under their own names (with Claude Code's `mcp__pi__` prefix) with their descriptions and parameters,
// and the schemas slimmed as src/provider/lighten.ts does. Nothing else of the request is the extension's to change here.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { normalizeContext, type Message } from '@earendil-works/pi-ai';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService, type ClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { startMockApi, type MockApi } from './mock-api.ts';

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'allow', webTools: true, contextWindow: '400k' };
const MODEL = claudeModel('claude-sonnet-5-5')!;
const LIST = '<tools>\n- read_note: Read a note by name.\n- edit_note: Edit a note.\n\nAdditional tools may be available.\n</tools>';
const SYSTEM = `You are pi, a coding agent. CONTEXT-LIGHT-MARKER\n\n${LIST}\n\n<rules>\n- Use read_note before edit_note.\n</rules>`;
const TOOLS = [
  { name: 'read_note', description: 'Read a note by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'edit_note', description: 'Edit a note.', parameters: {
    type: 'object', additionalProperties: false, required: ['name', 'mode'],
    properties: { name: { type: 'string' }, mode: { anyOf: [{ const: 'append', type: 'string' }, { const: 'replace', type: 'string' }], description: 'How' } },
  } },
];

let api: MockApi;
let binary: string;
const roots: string[] = [];
const services: ClaudeService[] = [];

before(async () => {
  binary = await pinnedBinary();
  sealNetwork();
  api = await startMockApi();
});
after(async () => {
  await Promise.all(services.map((s) => s.close()));
  await api?.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test('the request has pi\'s prompt without its <tools> list, and the tools with the same names, descriptions and parameters in slimmer schemas', async () => {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS });
  services.push(s);
  const from = api.requests.length;
  const messages: Message[] = [{ role: 'user', content: 'Hi', timestamp: Date.now() }];
  const stream = s.streamSimple(MODEL, normalizeContext({ systemPrompt: SYSTEM, messages, tools: TOOLS as any }), { sessionId: 'context-light', signal: AbortSignal.timeout(60_000) });
  for await (const _ of stream) { /* drained */ }
  const answer = await stream.result();
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  const requests = api.requests.slice(from);
  assert.equal(requests.length, 1);
  const body = requests[0]!.body;

  const system = body.system.map((b: any) => b.text).join('\n');
  assert.match(system, /CONTEXT-LIGHT-MARKER/);
  assert.match(system, /Use read_note before edit_note\./, 'the rules of the prompt are still there');
  assert.doesNotMatch(system, /<tools>|Additional tools may be available|- read_note: Read a note by name\./);
  assert.ok(system.includes('You are pi, a coding agent. CONTEXT-LIGHT-MARKER\n\n<rules>'), 'one blank line between what was before and after the list');

  // Claude Code orders the tools by name.
  const tool = (name: string) => body.tools.find((t: any) => t.name === `mcp__pi__${name}`);
  assert.deepEqual(body.tools.map((t: any) => [t.name, t.description]), [['mcp__pi__edit_note', 'Edit a note.'], ['mcp__pi__read_note', 'Read a note by name.']]);
  assert.deepEqual(tool('read_note').input_schema, { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] });
  assert.deepEqual(tool('edit_note').input_schema, { type: 'object', required: ['name', 'mode'], properties: { name: { type: 'string' }, mode: { description: 'How', type: 'string', enum: ['append', 'replace'] } } });
  for (const tool of body.tools) assert.ok(!('_meta' in tool), 'the result-size setting stays out of the request');
});
