// The scenarios beyond the conversation (bench/scenarios.ts): the scripted answers of the abort and many-rounds scenarios, what is counted from
// the requests (the account email, the rounds), and how the wrapper's log of starts and /proc say which `claude` processes still run.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Captured } from '../conformance/mock-api.ts';
import {
  AFTER_ABORT_REPLY, emailCounts, FINAL_ROUNDS_REPLY, isFirstWords, isRunning, latestMarker, MARK, parseWrapperLog, replyForAbort, replyForRounds, roundsOutcome, ROUNDS, SCENARIOS, toolResultCount,
} from '../../bench/scenarios.ts';

const asRequest = (body: any): Captured => ({ url: '/v1/messages', headers: {}, body });
const tools = (...names: string[]) => names.map((name) => ({ name }));
const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
const results = (n: number) => ({ role: 'user', content: Array.from({ length: n }, (_, i) => ({ type: 'tool_result', tool_use_id: `t${i}`, content: 'x' })) });
const assistantCall = { role: 'assistant', content: [{ type: 'tool_use', id: 't0', name: 'read', input: {} }] };
const blocks = (reply: any) => reply.blocks as any[];

test('the scenarios are the conversation and the four that follow it, in this order', () => {
  assert.deepEqual([...SCENARIOS], ['conversation', 'email', 'quit', 'abort', 'rounds']);
});

test('latestMarker is the marker whose last occurrence is the latest, not the first one in the text', () => {
  assert.equal(latestMarker(`${MARK.abort} one ... ${MARK.after} two`, [MARK.abort, MARK.after]), MARK.after);
  assert.equal(latestMarker(`${MARK.after} two ... ${MARK.abort} one`, [MARK.abort, MARK.after]), MARK.abort);
  assert.equal(latestMarker(`${MARK.abort} ${MARK.after} ${MARK.abort}`, [MARK.abort, MARK.after]), MARK.abort);
  assert.equal(latestMarker('no marker', [MARK.abort, MARK.after]), undefined);
});

test('the abort scenario holds the answer to its first prompt open after a first piece of text, and answers the prompt after it in full', () => {
  const held = replyForAbort(asRequest({ tools: tools('bash', 'read'), messages: [user(`${MARK.abort} Describe the files in detail.`)] })) as any;
  assert.equal(held.hold, true, 'the answer is not finished until the client leaves');
  assert.equal(blocks(held)[0].type, 'text');
  assert.ok(blocks(held)[0].text.length > 0, 'something is streamed before the hold');
  const after = replyForAbort(asRequest({ tools: tools('read'), messages: [user(`${MARK.abort} Describe the files.`), { role: 'assistant', content: 'partial' }, user(`${MARK.after} Are you there?`)] })) as any;
  assert.equal(after.hold, undefined);
  assert.deepEqual(blocks(after), [{ type: 'text', text: AFTER_ABORT_REPLY }]);
  const folded = replyForAbort(asRequest({ tools: tools('read'), messages: [user(`History: ${MARK.abort} Describe. Then: ${MARK.after} Are you there?`)] })) as any;
  assert.deepEqual(blocks(folded), [{ type: 'text', text: AFTER_ABORT_REPLY }], 'a project that folds the history into one message gets the same answer');
});

test('a request that does not offer the read tool, or carries no marker, is answered OK and never held, in the abort scenario', () => {
  for (const body of [{ tools: [], messages: [user(`${MARK.abort} x`)] }, { tools: tools('read'), messages: [user('a title, please')] }]) {
    const reply = replyForAbort(asRequest(body)) as any;
    assert.deepEqual(blocks(reply), [{ type: 'text', text: 'OK' }]);
    assert.equal(reply.hold, undefined);
  }
});

test('toolResultCount counts the tool_result blocks in every message of the request', () => {
  assert.equal(toolResultCount({ messages: [user('p'), assistantCall, results(2), assistantCall, results(1)] }), 3);
  assert.equal(toolResultCount({ messages: [user('p')] }), 0);
  assert.equal(toolResultCount({ messages: [{ role: 'user', content: 'plain string' }] }), 0);
  assert.equal(toolResultCount({}), 0);
});

test('the many-rounds scenario asks for one read per answer, a different one each time, until the eighth result is back, then answers in text', () => {
  assert.equal(ROUNDS, 8);
  const ids: string[] = [];
  for (let done = 0; done < ROUNDS; done++) {
    const messages: any[] = [user(`${MARK.rounds} Read the notes.`)];
    for (let i = 0; i < done; i++) messages.push(assistantCall, results(1));
    const reply = replyForRounds(asRequest({ tools: tools('bash', 'mcp__pi__read'), messages }));
    assert.equal(blocks(reply).length, 1, 'one tool call per answer');
    assert.equal(blocks(reply)[0].type, 'tool_use');
    assert.equal(blocks(reply)[0].name, 'mcp__pi__read', 'under the name the request offers');
    ids.push(blocks(reply)[0].id);
  }
  assert.equal(new Set(ids).size, ROUNDS, 'every call has its own id');
  const messages: any[] = [user(`${MARK.rounds} Read the notes.`)];
  for (let i = 0; i < ROUNDS; i++) messages.push(assistantCall, results(1));
  assert.deepEqual(blocks(replyForRounds(asRequest({ tools: tools('read'), messages }))), [{ type: 'text', text: FINAL_ROUNDS_REPLY }]);
});

test('a request of the rounds scenario that does not offer the read tool gets a text answer, which ends the turn early and shows in the outcome', () => {
  const reply = replyForRounds(asRequest({ tools: [], messages: [user(`${MARK.rounds} Read the notes.`)] }));
  assert.deepEqual(blocks(reply), [{ type: 'text', text: 'OK' }]);
});

test('the rounds outcome counts the turn\'s requests, the results the API got back and whether every request offered the tools', () => {
  const turn = (done: number, offered = true) => ({ tools: offered ? tools('bash', 'read') : tools('bash'), messages: [user(`${MARK.rounds} go`), ...Array.from({ length: done }, () => [assistantCall, results(1)]).flat()] });
  const aux = { tools: [], max_tokens: 8, messages: [user('title this conversation')] };
  const full = roundsOutcome([...Array.from({ length: ROUNDS + 1 }, (_, i) => turn(i)), aux]);
  assert.deepEqual(full, { requests: 9, rounds: 8, offeredEvery: true, minTools: 2 });
  const lost = roundsOutcome([turn(0), turn(1), turn(2, false)]);
  assert.deepEqual(lost, { requests: 3, rounds: 2, offeredEvery: false, minTools: 1 });
  assert.deepEqual(roundsOutcome([aux]), { requests: 0, rounds: 0, offeredEvery: false, minTools: 0 }, 'no request of the turn: nothing was offered');
});

test('the email count is the request bodies that contain the address, anywhere in them, out of all the Messages requests', () => {
  const email = 'someone@example.invalid';
  const bodies = [
    { system: [{ type: 'text', text: 'be brief' }], messages: [user('hello')] },
    { system: [{ type: 'text', text: 'be brief' }], messages: [user(`<system-reminder>userEmail: ${email}</system-reminder>`)] },
    { system: [{ type: 'text', text: `account ${email}` }], messages: [user('hello')] },
    { messages: [{ role: 'user', content: `mailto:${email.toUpperCase()}` }] },
  ];
  assert.deepEqual(emailCounts(bodies, email), { requests: 4, withEmail: 2 }, 'a different case is not the address');
  assert.deepEqual(emailCounts([], email), { requests: 0, withEmail: 0 });
});

test('the wrapper\'s log is read into starts (time, pid, flag names), and a broken line is skipped', () => {
  const text = ['1000\tstart\t41\t-p --verbose ', '1100\tstart\t42\t--version ', '1200\texit\t42\t0', '1300\tgarbage', '', '1500\tstart\tx\t-p '].join('\n');
  assert.deepEqual(parseWrapperLog(text), { starts: [{ at: 1000 / 1e6, pid: 41, flags: '-p --verbose' }, { at: 1100 / 1e6, pid: 42, flags: '--version' }] }, 'an exit line of an older log is not a start');
  assert.deepEqual(parseWrapperLog(''), { starts: [] });
});

test('isRunning reads /proc: a process whose state is anything but zombie or dead is running, a missing one is not', () => {
  const proc = mkdtempSync(join(tmpdir(), 'ppc-bench-proc-'));
  try {
    const put = (pid: number, stat: string) => { mkdirSync(join(proc, String(pid))); writeFileSync(join(proc, String(pid), 'stat'), stat); };
    put(10, '10 (claude) S 1 10 10 0 -1 4194560 100');
    put(11, '11 (claude) Z 1 11 11 0 -1 4194560 100');
    put(12, '12 (my (odd) name) R 1 12 12 0');
    put(13, '13 (claude) X 1 13 13 0');
    assert.equal(isRunning(10, proc), true);
    assert.equal(isRunning(11, proc), false, 'a zombie has exited and only waits to be collected');
    assert.equal(isRunning(12, proc), true, 'a name with brackets does not confuse the state');
    assert.equal(isRunning(13, proc), false);
    assert.equal(isRunning(99, proc), false);
  } finally { rmSync(proc, { recursive: true, force: true }); }
});

test('the first words of an answer are a text delta of pi\'s message_update, which carries no message', () => {
  assert.equal(isFirstWords({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', delta: 'Hel' } }), true);
  assert.equal(isFirstWords({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hm' } }), false, 'thinking is not words shown');
  assert.equal(isFirstWords({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '' } }), false, 'an empty delta shows nothing');
  assert.equal(isFirstWords({ type: 'message_end', assistantMessageEvent: { type: 'text_delta', delta: 'x' } }), false);
});
