// The benchmark's metric calculations (bench/metrics.ts), on made-up requests: what a request is in cache order, the prefix two
// requests share, the share a request repeats, which requests are the conversation's, the median and spread of repeats, the count of
// `claude` starts, and that published text names no local path.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byteLength, cacheOrder, commonPrefixBytes, countProcesses, findPath, isConversation, median, partBytes, repeatOf, scrubPaths, summarize, type RequestBody } from '../bench/metrics.ts';

const tools = [{ name: 'read', description: 'Read a file.' }];
const user = (text: string, extra: object = {}) => ({ role: 'user', content: [{ type: 'text', text, ...extra }] });
const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });
const request = (messages: unknown[], head: Partial<RequestBody> = {}): RequestBody => ({ model: 'm', max_tokens: 4096, tools, system: [{ type: 'text', text: 'be brief' }], messages, ...head });

test('cache order lists model and thinking, tools, system and each message, without cache_control', () => {
  const body = request([user('hi', { cache_control: { type: 'ephemeral' } })], { thinking: { type: 'enabled' } });
  const lines = cacheOrder(body).split('\n');
  assert.equal(lines.length, 4);
  assert.deepEqual(JSON.parse(lines[0]!), { model: 'm', thinking: { type: 'enabled' } });
  assert.deepEqual(JSON.parse(lines[1]!), tools);
  assert.deepEqual(JSON.parse(lines[2]!), [{ type: 'text', text: 'be brief' }]);
  assert.deepEqual(JSON.parse(lines[3]!), user('hi'));
  assert.ok(!cacheOrder(body).includes('cache_control'));
});

test('cache order does not depend on the order of the keys in the body, only on what the cache reads', () => {
  const a = request([user('hi')]);
  const b = { messages: a.messages, tools: a.tools, system: a.system, max_tokens: 1, model: 'm' } as RequestBody;
  assert.equal(cacheOrder(a), cacheOrder(b), 'max_tokens and key order are not part of it');
});

test('common prefix is counted in UTF-8 bytes', () => {
  assert.equal(commonPrefixBytes('abcdef', 'abcxyz'), 3);
  assert.equal(commonPrefixBytes('abc', 'abc'), 3);
  assert.equal(commonPrefixBytes('', 'abc'), 0);
  assert.equal(commonPrefixBytes('año', 'años'), byteLength('año'), 'a two-byte character counts as two');
  assert.equal(commonPrefixBytes('ña', 'nb'), 0);
});

test('a request that continues the one before repeats it whole, and its share is the earlier size over its own', () => {
  const first = request([user('one')]);
  const second = request([user('one'), assistant('two'), user('three')]);
  const r = repeatOf(first, second);
  assert.equal(r.extendsWhole, true);
  assert.equal(r.divergedAt, null);
  assert.equal(r.prefixBytes, byteLength(cacheOrder(first)));
  assert.equal(r.laterBytes, byteLength(cacheOrder(second)));
  assert.equal(r.share, r.prefixBytes / r.laterBytes);
  assert.ok(r.share > 0 && r.share < 1);
  assert.equal(repeatOf(first, first).share, 1, 'the same request repeats whole');
});

test('cache_control markers that move from request to request do not break the prefix', () => {
  const first = request([user('one', { cache_control: { type: 'ephemeral' } })]);
  const second = request([user('one'), assistant('two'), user('three', { cache_control: { type: 'ephemeral' } })]);
  assert.equal(repeatOf(first, second).extendsWhole, true);
});

test('a rewritten message ends the prefix there, and the report names where', () => {
  const first = request([user('one'), assistant('two'), user('three')]);
  const rewritten = request([user('one'), assistant('TWO'), user('three'), assistant('four')]);
  const r = repeatOf(first, rewritten);
  assert.equal(r.extendsWhole, false);
  assert.equal(r.divergedAt, 'message 2');
  assert.ok(r.prefixBytes > 0 && r.prefixBytes < byteLength(cacheOrder(first)));
  assert.equal(repeatOf(first, request(first.messages!, { tools: [] })).divergedAt, 'tools');
  assert.equal(repeatOf(first, request(first.messages!, { system: 'other' })).divergedAt, 'system');
  assert.equal(repeatOf(first, request(first.messages!, { model: 'n' })).divergedAt, 'model/thinking');
});

test('a message that only grows is not a repeat of the earlier one whole', () => {
  const r = repeatOf(request([user('one')]), request([user('one and more')]));
  assert.equal(r.extendsWhole, false);
  assert.equal(r.divergedAt, 'message 1');
});

test('part sizes add up to the request in cache order', () => {
  const body = request([user('one'), assistant('two')]);
  const p = partBytes(body);
  assert.equal(p.toolCount, 1);
  assert.equal(p.tools, byteLength(JSON.stringify(tools)));
  assert.equal(p.system, byteLength(JSON.stringify(body.system)));
  const head = byteLength(JSON.stringify({ model: 'm' })) ;
  assert.equal(head + 1 + p.tools + 1 + p.system + 1 + p.messages - 1, byteLength(cacheOrder(body)), 'head, tools, system and messages with their separators');
});

test('only requests with tools and more than a probe\'s few tokens are the conversation\'s', () => {
  assert.equal(isConversation(request([user('hi')])), true);
  assert.equal(isConversation(request([user('title?')], { tools: [], max_tokens: 32_000 })), false, 'a title: no tools');
  assert.equal(isConversation({ model: 'h', max_tokens: 1, messages: [user('quota')] }), false, 'a quota check');
  assert.equal(isConversation(request([user('hi')], { max_tokens: 1 })), false, 'a few tokens only');
  assert.equal(isConversation(request([user('hi')], { max_tokens: undefined })), true, 'no limit named');
});

test('median takes the middle, or the mean of the two middle ones, and summary gives the spread', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.ok(Number.isNaN(median([])));
  assert.deepEqual(summarize([5, 1, 9, 3, 7]), { n: 5, median: 5, min: 1, max: 9 });
  const none = summarize([]);
  assert.equal(none.n, 0);
  assert.ok(Number.isNaN(none.median) && Number.isNaN(none.min) && Number.isNaN(none.max));
});

test('process starts: conversation processes and probes are counted apart', () => {
  const lines = ['--version', '--version', '-p --input-format --output-format --verbose', 'auth status', 'auth', '--output-format --resume --model', ''];
  assert.deepEqual(countProcesses(lines), { sessions: 2, probes: 5 });
  assert.deepEqual(countProcesses([]), { sessions: 0, probes: 0 });
});

test('published text names no local path', () => {
  const text = 'failed in /tmp/ppc-conformance-abc123/data/work and C:\\Users\\me\\x\\y, see /home/max/.pi/agent/auth';
  const clean = scrubPaths(text);
  assert.equal(clean, 'failed in <path> and <path>, see <path>');
  assert.equal(findPath(clean), undefined);
  assert.equal(findPath('opened /home/max/.claude/x'), '/home/max/.claude/x');
  assert.equal(findPath('opened C:\\Users\\me\\x'), 'C:\\Users\\me\\x');
  assert.equal(findPath('text/event-stream and application/json'), undefined, 'a media type is not a path');
});
