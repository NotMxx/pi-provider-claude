// The scripted API's `hold` (test/conformance/mock-api.ts): an answer that streams its blocks and then stays open until the client leaves, so that
// the benchmark can abort a turn in the middle of it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startMockApi } from '../conformance/mock-api.ts';

const post = (url: string, signal?: AbortSignal) => fetch(`${url}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'm', messages: [] }), signal });

test('a held answer sends its blocks and no end, until the client closes the request; the API stays usable', async () => {
  const api = await startMockApi();
  try {
    api.reply = () => ({ blocks: [{ type: 'text', text: 'first words' }], hold: true });
    const controller = new AbortController();
    const response = await post(api.url, controller.signal);
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    let seen = '';
    while (!seen.includes('first words')) seen += new TextDecoder().decode((await reader.read()).value);
    assert.ok(seen.includes('content_block_delta'));
    assert.ok(!seen.includes('message_stop'), 'the answer is not finished');
    const more = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r('still open'), 300))]);
    assert.equal(more, 'still open', 'nothing more arrives while the client waits');
    controller.abort();
    api.reply = () => ({ blocks: [{ type: 'text', text: 'second' }] });
    const next = await (await post(api.url)).text();
    assert.ok(next.includes('second') && next.includes('message_stop'), 'the next request is answered in full');
    assert.equal(api.requests.length, 2);
  } finally { await api.close(); }
});

test('an answer without `hold` ends as before', async () => {
  const api = await startMockApi();
  try {
    api.reply = () => ({ blocks: [{ type: 'text', text: 'all of it' }] });
    const text = await (await post(api.url)).text();
    assert.ok(text.includes('all of it') && text.includes('message_stop'));
  } finally { await api.close(); }
});
