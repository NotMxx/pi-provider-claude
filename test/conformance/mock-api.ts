// A scripted Anthropic Messages API for the conformance run: the real Claude Code binary sends its requests here
// (ANTHROPIC_BASE_URL), each one is recorded, and the scenario's `reply` decides the answer, streamed as Anthropic's SSE
// events. Nothing here knows Claude Code's prompt; scenarios read the requests for what the extension depends on.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

export interface Captured {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

export type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'server_tool_use'; id: string; name: string; input: unknown }
  | { type: 'web_search_tool_result'; tool_use_id: string; content: unknown };

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/**
 * What one request is answered with: a streamed message, or an HTTP error with a JSON body. With `hold`, the message is streamed up to its
 * last block and then left open (no `message_delta`, no `message_stop`) until the client closes the request: a turn that is in the middle of
 * an answer, for a test that aborts it.
 */
export type Reply =
  | { blocks: Block[]; stop?: string; usage?: Partial<Usage>; headers?: Record<string, string>; hold?: boolean }
  | { status: number; error: { type: string; message: string }; headers?: Record<string, string> };

export interface MockApi {
  url: string;
  /** Every Messages request, in order; `count_tokens` and other paths are in `others`. */
  requests: Captured[];
  others: string[];
  /** Answers the next requests; the default answers every request with the text "OK". */
  reply: (request: Captured) => Reply;
  close(): Promise<void>;
}

const USAGE: Usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

/** The plan's headers on every answer: allowed, 5-hour window. */
export const PLAN_HEADERS = {
  'anthropic-ratelimit-unified-status': 'allowed',
  'anthropic-ratelimit-unified-representative-claim': 'five_hour',
  'anthropic-ratelimit-unified-5h-utilization': '0.1',
  'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600),
};

export async function startMockApi(): Promise<MockApi> {
  const api: MockApi = {
    url: '',
    requests: [],
    others: [],
    reply: () => ({ blocks: [{ type: 'text', text: 'OK' }] }),
    close: async () => {},
  };
  let n = 0;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8').on('data', (chunk: string) => { raw += chunk; }).on('end', () => {
      const path = req.url ?? '';
      if (req.method !== 'POST' || !path.startsWith('/v1/messages') || path.startsWith('/v1/messages/count_tokens')) {
        api.others.push(`${req.method} ${path}`);
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"not here"}}');
        return;
      }
      const captured: Captured = { url: path, headers: req.headers, body: JSON.parse(raw) };
      api.requests.push(captured);
      // `CONFORMANCE_DUMP` keeps every request, to compare two Claude Code versions by hand.
      const dump = process.env.CONFORMANCE_DUMP;
      if (dump) { mkdirSync(dump, { recursive: true }); writeFileSync(join(dump, `${String(api.requests.length).padStart(3, '0')}.json`), JSON.stringify(captured, null, 1)); }
      let reply: Reply;
      try {
        reply = api.reply(captured);
      } catch (error) {
        reply = { status: 500, error: { type: 'api_error', message: `mock: ${(error as Error).message}` } };
      }
      const headers = { ...PLAN_HEADERS, ...reply.headers };
      if ('status' in reply) {
        res.writeHead(reply.status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ type: 'error', error: reply.error }));
        return;
      }
      n++;
      res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
      const usage = { ...USAGE, ...reply.usage };
      const send = (event: string, data: object) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      send('message_start', { message: { id: `msg_mock_${n}`, type: 'message', role: 'assistant', model: captured.body.model, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } });
      reply.blocks.forEach((block, index) => {
        if (block.type === 'text') {
          send('content_block_start', { index, content_block: { type: 'text', text: '' } });
          send('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
        } else if (block.type === 'thinking') {
          send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
          send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: block.thinking } });
          send('content_block_delta', { index, delta: { type: 'signature_delta', signature: block.signature } });
        } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
          send('content_block_start', { index, content_block: { type: block.type, id: block.id, name: block.name, input: {} } });
          send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
        } else {
          send('content_block_start', { index, content_block: block });
        }
        send('content_block_stop', { index });
      });
      if (reply.hold) return;
      const stop = reply.stop ?? (reply.blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
      send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
      send('message_stop', {});
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api.close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return api;
}

/** A request's content without `cache_control`, whose markers move from turn to turn without changing the prefix. */
export function uncached(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(uncached);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'cache_control').map(([k, v]) => [k, uncached(v)]));
  }
  return value;
}

/**
 * How many leading messages `later` shares with `earlier` when the system prompt and tools are also the same (the
 * cacheable prefix, in messages), or -1 when the system prompt or the tools differ.
 */
export function sharedPrefix(earlier: Captured, later: Captured): number {
  const a = uncached(earlier.body) as any;
  const b = uncached(later.body) as any;
  if (JSON.stringify(a.system) !== JSON.stringify(b.system) || JSON.stringify(a.tools ?? []) !== JSON.stringify(b.tools ?? [])) return -1;
  let i = 0;
  while (i < a.messages.length && i < b.messages.length && JSON.stringify(a.messages[i]) === JSON.stringify(b.messages[i])) i++;
  return i;
}
