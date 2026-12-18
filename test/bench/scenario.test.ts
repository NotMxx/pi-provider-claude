// The benchmark's scripted answers (bench/scenario.ts): which request gets which reply, how the tool name and the last
// user message are read, and the check that a run really played the scenario.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Captured } from '../conformance/mock-api.ts';
import { checkScenario, FILE_NAMES, filler, files, lastUserText, MARKERS, prompts, readToolName, replyFor } from '../../bench/scenario.ts';

const asRequest = (body: any): Captured => ({ url: '/v1/messages', headers: {}, body });
const tools = (...names: string[]) => names.map((name) => ({ name }));
const text = (t: string) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const toolResults = (...ids: string[]) => ({ role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'file text' })) });
const blocksOf = (reply: any) => reply.blocks as any[];

test('readToolName finds pi\'s read tool under any prefix, and nothing else', () => {
  assert.equal(readToolName({ tools: tools('bash', 'read') }), 'read');
  assert.equal(readToolName({ tools: tools('mcp__pi__read') }), 'mcp__pi__read');
  assert.equal(readToolName({ tools: tools('mcp__custom-tools__read', 'mcp__custom-tools__write') }), 'mcp__custom-tools__read');
  assert.equal(readToolName({ tools: tools('reader', 'spread', 'mcp__pi__thread', 'mcp__pi__read_file') }), undefined);
  assert.equal(readToolName({ tools: [] }), undefined);
  assert.equal(readToolName({}), undefined);
  assert.equal(readToolName({ tools: [null, {}, { name: 'read' }] }), 'read');
});

test('lastUserText is the text of the last user message, a string as it is and blocks as JSON', () => {
  assert.equal(lastUserText({ messages: [text('one'), { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }] }), 'three');
  assert.equal(lastUserText({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }), 'a', 'the assistant\'s message is not the last user message');
  assert.equal(lastUserText({ messages: [text('hi there')] }), JSON.stringify([{ type: 'text', text: 'hi there' }]));
  assert.match(lastUserText({ messages: [toolResults('t1')] }), /tool_result/);
  assert.equal(lastUserText({ messages: [] }), '""');
  assert.equal(lastUserText({}), '""');
});

test('the first prompt is answered with two read calls in one answer, under the name the request offers', () => {
  const [first] = prompts('short');
  for (const name of ['read', 'mcp__pi__read']) {
    const reply = replyFor('short', asRequest({ tools: tools('bash', name), messages: [text(first)] }));
    assert.deepEqual(blocksOf(reply), [
      { type: 'tool_use', id: 'toolu_bench_1', name, input: { path: FILE_NAMES[0] } },
      { type: 'tool_use', id: 'toolu_bench_2', name, input: { path: FILE_NAMES[1] } },
    ]);
  }
});

test('the tool results are answered with a final text; the first prompt is not read again as a first prompt', () => {
  const body = { tools: tools('read'), messages: [text(prompts('short')[0]), { role: 'assistant', content: [] }, toolResults('toolu_bench_1', 'toolu_bench_2')] };
  const reply = replyFor('short', asRequest(body));
  assert.deepEqual(blocksOf(reply), [{ type: 'text', text: `Both files read. ${filler('Both files read', 40)}` }]);
  assert.match(blocksOf(replyFor('long', asRequest(body)))[0].text, /^Both files read\. Both files read 00000: /);
});

test('the follow-up and the prompt after the restart get plain text answers, by their marker', () => {
  const [, second, third] = prompts('short');
  assert.deepEqual(blocksOf(replyFor('short', asRequest({ tools: tools('read'), messages: [text(second)] }))), [{ type: 'text', text: `The second is longer. ${filler('The second is longer', 40)}` }]);
  assert.deepEqual(blocksOf(replyFor('short', asRequest({ tools: tools('read'), messages: [text(third)] }))), [{ type: 'text', text: `Summary after the restart. ${filler('Summary after the restart', 40)}` }]);
  assert.match(blocksOf(replyFor('long', asRequest({ tools: tools('read'), messages: [text(third)] })))[0].text, /^Summary after the restart\. Summary after the restart 00000: /);
});

test('a request that does not offer read (a title, a quota check) is answered OK, whatever it says', () => {
  const body = { tools: tools('bash'), messages: [text(prompts('short')[0])] };
  assert.deepEqual(replyFor('short', asRequest(body)), { blocks: [{ type: 'text', text: 'OK' }] });
  assert.deepEqual(replyFor('short', asRequest({ messages: [text('title this')] })), { blocks: [{ type: 'text', text: 'OK' }] });
});

test('the answer sizes follow the conversation size and the filler is the same on every call', () => {
  const long = blocksOf(replyFor('long', asRequest({ tools: tools('read'), messages: [text(prompts('long')[1])] })))[0].text as string;
  assert.ok(long.length > 2000 && long.length < 2200);
  assert.equal(filler('seed', 500), filler('seed', 500));
  assert.ok(filler('seed', 500).length >= 500);
  assert.equal(files('short')[FILE_NAMES[0]]!.length < 400, true);
  assert.ok(files('long')[FILE_NAMES[1]]!.length >= 40_000);
  assert.deepEqual(prompts('short').map((p, i) => p.startsWith(MARKERS[i]!)), [true, true, true]);
  assert.ok(prompts('long')[0].length > 3000);
});

// What the runner captures per conversation or auxiliary request: its turn, its body, and whether it was answered with tool calls.
const conv = (turn: string, messages: unknown[], toolCalled = false) => ({ turn, body: { tools: tools('read'), max_tokens: 4096, messages }, toolCalled });
const scenario = () => [
  conv('first', [text('p1')], true),
  conv('first', [text('p1'), { role: 'assistant', content: [] }, toolResults('a', 'b')]),
  conv('follow-up', [text('p2')]),
  conv('resumed', [text('p3')]),
];

test('a run that played the scenario has no problem, with or without auxiliary requests among its requests', () => {
  assert.equal(checkScenario(scenario()), undefined);
  const title = { turn: 'first', body: { max_tokens: 8, messages: [text('title')] }, toolCalled: false };
  assert.equal(checkScenario([title, ...scenario(), title]), undefined);
});

test('too few or too many conversation requests are a problem that says how many', () => {
  assert.match(checkScenario(scenario().slice(0, 3))!, /expected 4 conversation requests, saw 3/);
  assert.match(checkScenario([])!, /expected 4 conversation requests, saw 0/);
  assert.match(checkScenario([...scenario(), conv('resumed', [text('p4')])])!, /expected 4 conversation requests, saw 5/);
});

test('conversation requests out of order are a problem that names the turns', () => {
  const [a, b, c, d] = scenario();
  assert.match(checkScenario([a!, b!, d!, c!])!, /in the order first, first, follow-up, resumed.*saw first, first, resumed, follow-up/);
});

test('no tool round is a problem: the first request not answered with tool calls, or the second without a tool_result', () => {
  const [a, b, c, d] = scenario();
  assert.match(checkScenario([{ ...a!, toolCalled: false }, b!, c!, d!])!, /first request was not answered with tool calls/);
  assert.match(checkScenario([a!, conv('first', [text('p1'), { role: 'assistant', content: [] }, text('not a result')]), c!, d!])!, /second request does not carry a tool_result/);
  assert.match(checkScenario([a!, conv('first', [text('p1'), toolResults('a'), text('after')]), c!, d!])!, /second request does not carry a tool_result/, 'the result is in the last user message, not earlier');
});

test('checkScenario can be asked for fewer turns than the whole conversation: the first prompt with its tool round and the follow-up', () => {
  const asked = (turn: string, toolCalled: boolean, body: any) => ({ turn, toolCalled, body: { tools: tools('read'), max_tokens: 4096, ...body } });
  const sample = [
    asked('first', true, { messages: [text(prompts('short')[0])] }),
    asked('first', false, { messages: [toolResults('t1')] }),
    asked('follow-up', false, { messages: [toolResults('t1'), text('more')] }),
  ];
  assert.equal(checkScenario(sample, ['first', 'first', 'follow-up']), undefined);
  assert.equal(checkScenario(sample), 'expected 4 conversation requests, saw 3 (first, first, follow-up)', 'the whole conversation is still the default');
  assert.equal(checkScenario(sample, ['first', 'first']), 'expected 2 conversation requests, saw 3 (first, first, follow-up)');
  assert.match(checkScenario(sample, ['first', 'follow-up', 'first'])!, /expected the conversation requests in the order first, follow-up, first, saw first, first, follow-up/);
});
