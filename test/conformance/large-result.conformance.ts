// A pi tool result over 50,000 characters, on the real pinned binary against the scripted API. Claude Code saves an MCP tool
// result that is too large to a file and sends the model only a note with the file's path; this extension starts Claude Code
// with `--tools ''`, so the model could not read that file and would never see pi's result. The case checks what the next
// request really holds: the whole text (the sentinel at its end included), not a path.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import { normalizeContext, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService, type ClaudeService } from '../../src/provider/provider.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { startMockApi, type Captured, type MockApi, type Reply } from './mock-api.ts';

const SETTINGS: ClaudeSettings = { claudeCodeContext: false, extraUsage: 'allow', webTools: true, contextWindow: '400k' };
const MODEL = claudeModel('claude-sonnet-5-5')!;
const SYSTEM = 'You are pi, a coding agent. LARGE-RESULT-SYSTEM-MARKER';
const TOOL = { name: 'read_note', description: 'Read a note by name.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };
const DONE = 'Read it all.';
const END = 'LARGE-RESULT-END-SENTINEL';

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

const lastUser = (body: any): string => JSON.stringify(body.messages.findLast((m: any) => m.role === 'user')?.content ?? '');

/** The text of `chars` characters (lines of 80, like a file) ending in the sentinel. */
const bigText = (chars: number): string => {
  const line = `${'0123456789'.repeat(7)}abcdefg\n`;
  return (line.repeat(Math.ceil(chars / line.length)).slice(0, chars - END.length) + END);
};

async function turn(s: ClaudeService, session: string, messages: Message[]): Promise<AssistantMessage> {
  const stream = s.streamSimple(MODEL, normalizeContext({ systemPrompt: SYSTEM, messages, tools: [TOOL] as any }), { sessionId: session, signal: AbortSignal.timeout(60_000) });
  for await (const _ of stream) { /* drained */ }
  const message = await stream.result();
  messages.push(message);
  return message;
}

/** Runs one call of `read_note` whose result is `text`; returns the tool_result block of the request that follows it. */
async function callWith(text: string | any[], session: string): Promise<{ block: any; content: string; raw: any }> {
  const made = fakeInstall(binary, api.url);
  roots.push(made.root);
  const s = openClaudeService({ paths: made.paths, binary: async () => made.binary, settings: () => SETTINGS });
  services.push(s);
  api.reply = (req: Captured): Reply => lastUser(req.body).includes('tool_result')
    ? { blocks: [{ type: 'text', text: DONE }] }
    : { blocks: [{ type: 'tool_use', id: 'toolu_large', name: 'mcp__pi__read_note', input: { name: 'big' } }] };
  const from = api.requests.length;
  const messages: Message[] = [{ role: 'user', content: 'Read the note', timestamp: Date.now() }];
  const call = await turn(s, session, messages);
  assert.equal(call.stopReason, 'toolUse', call.errorMessage);
  const id = call.content.find((c) => c.type === 'toolCall')!.id;
  messages.push({ role: 'toolResult', toolCallId: id, toolName: 'read_note', content: typeof text === 'string' ? [{ type: 'text', text }] : text, isError: false, timestamp: Date.now() } as Message);
  const answer = await turn(s, session, messages);
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  const requests = api.requests.slice(from);
  assert.equal(requests.length, 2);
  // The setting travels in the tool list only: the API gets the tools as before (no `_meta`).
  for (const r of requests) assert.ok(r.body.tools.every((tool: any) => !('_meta' in tool)), 'the tools sent to the API carry `_meta`');
  const block = requests[1]!.body.messages.at(-1).content.find((b: any) => b.type === 'tool_result');
  assert.ok(block, 'the request after the result has no tool_result');
  const content = typeof block.content === 'string' ? block.content : (block.content as any[]).map((c) => c.text ?? '').join('');
  return { block, content, raw: block.content };
}

for (const chars of [60_000, 200_000, 480_000]) {
  test(`a pi tool result of ${chars.toLocaleString('en')} characters reaches the model whole, not as the path of a saved file`, async (t) => {
    const text = bigText(chars);
    const { block, content } = await callWith(text, `large-${chars}`);
    t.diagnostic(`tool_result content ${content.length} characters, is_error ${block.is_error}, starts ${JSON.stringify(content.slice(0, 120))}`);
    assert.notEqual(block.is_error, true);
    assert.doesNotMatch(content, /saved to|Output has been saved|\/tool-results\//i, `the model got a note, not the result: ${content.slice(0, 300)}`);
    assert.equal(content.length, text.length);
    assert.equal(content, text);
  });
}

test('a small result is unchanged (the setting changes nothing below the limit)', async () => {
  const { content } = await callWith('mango-from-pi', 'large-small');
  assert.equal(content, 'mango-from-pi');
});

/** A valid PNG of `size` x `size` pixels of noise (it does not compress): about 3 bytes a pixel as base64 (4/3 of that). */
function noisePng(size: number): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header.set([8, 2, 0, 0, 0], 8);
  const rows = randomBytes((size * 3 + 1) * size);
  for (let i = 0; i < rows.length; i += size * 3 + 1) rows[i] = 0; // each row's filter byte: none
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

test('a large image result (pi\'s read of a screenshot, a noise PNG over 300,000 base64 characters) reaches the model as an image, not as a note', async (t) => {
  const data = noisePng(300);
  assert.ok(data.length > 300_000, `the picture is ${data.length} base64 characters`);
  const { block, raw } = await callWith([{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image', data, mimeType: 'image/png' }], 'large-image');
  const image = (raw as any[]).find((c) => c.type === 'image');
  t.diagnostic(`tool_result blocks ${JSON.stringify((raw as any[]).map((c) => ({ type: c.type, length: (c.text ?? c.source?.data ?? '').length })))}`);
  assert.notEqual(block.is_error, true);
  assert.ok(image, `no image reached the model: ${JSON.stringify(raw).slice(0, 300)}`);
  assert.doesNotMatch(JSON.stringify(raw), /saved to|exceeds maximum allowed tokens|persisted-output/i);
});
