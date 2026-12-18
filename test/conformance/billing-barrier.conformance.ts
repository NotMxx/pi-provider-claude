// The order the billing wait depends on, on the real pinned binary against the scripted API. After a message that calls pi's
// tools, `settle` (src/provider/provider.ts) sends Claude Code a control request (`mcp_status`) and stops waiting for the
// billing report (`rate_limit_event`) when the control response arrives: it relies on Claude Code writing the report to stdout
// BEFORE it answers the request (226 of 226 on 2.1.352). If a Claude Code update answers first, a billed answer could reach pi,
// and its tools run, before the Extra Usage guard saw the report.
//
// This case sends the request as the provider does (when `message_stop` is read) while the answer is billed to Extra Usage,
// so Claude Code writes a `rate_limit_event`, and reads the process's stdout lines in the order Claude Code wrote them.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';
import { startMockApi, type MockApi } from './mock-api.ts';
import { start, turn, type Started } from './native.ts';

/** The headers of a request Anthropic billed to Extra Usage. */
const OVERAGE = { 'anthropic-ratelimit-unified-overage-in-use': 'true', 'anthropic-ratelimit-unified-overage-status': 'allowed', 'anthropic-ratelimit-unified-representative-claim': 'overage' };

let api: MockApi;
let binary: string;
const roots: string[] = [];
const started: Started[] = [];

before(async () => {
  binary = await pinnedBinary();
  sealNetwork();
  api = await startMockApi();
});
after(async () => {
  await Promise.all(started.map((p) => p.proc.stop()));
  await api?.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The types of the lines Claude Code writes to stdout, in order (a control response is `control_response:<request id>`). */
function watch(p: Started): string[] {
  const seen: string[] = [];
  let rest = '';
  (p.proc as any).child.stdout.on('data', (chunk: Buffer) => {
    rest += chunk.toString('utf8');
    const lines = rest.split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        seen.push(e.type === 'control_response' ? `control_response:${e.response?.request_id}` : e.type === 'stream_event' ? `stream_event:${e.event?.type}` : e.type);
      } catch { /* not a JSON line */ }
    }
  });
  return seen;
}

test('after a billed message that calls a tool, Claude Code writes the rate_limit_event before it answers a control request (the billing wait ends at that answer)', async () => {
  for (let round = 1; round <= 3; round++) {
    const made = fakeInstall(binary, api.url);
    roots.push(made.root);
    api.reply = () => ({ blocks: [{ type: 'tool_use', id: `toolu_barrier_${round}`, name: 'mcp__pi__read_note', input: { name: 'groceries' } }], headers: OVERAGE });
    const p = await start(made, join(made.root, 'work'));
    started.push(p);
    assert.equal(p.refused, undefined, p.refused);
    const lines = watch(p);
    p.proc.send([{ type: 'text', text: 'Which fruit is on my groceries note?' }]);
    assert.equal(await turn(p), 'tool', `round ${round}: the answer did not call the tool`);
    // As the provider does: read up to the end of the message, then ask.
    const signal = AbortSignal.timeout(30_000);
    while (!p.log.some((e) => e.type === 'stream_event' && e.event?.type === 'message_stop')) {
      const e = await p.proc.next(signal);
      assert.ok(e && e.type !== 'exit', `round ${round}: the process ended before the message did`);
      p.log.push(e);
    }
    const answer = await p.proc.request({ subtype: 'mcp_status' });
    assert.equal(answer.subtype, 'success', `round ${round}: Claude Code answered mcp_status with ${JSON.stringify(answer).slice(0, 200)}`);
    const stop = lines.indexOf('stream_event:message_stop');
    const report = lines.indexOf('rate_limit_event', stop);
    const response = lines.findIndex((l, i) => i > stop && l.startsWith('control_response:'));
    assert.ok(stop >= 0 && response > stop, `round ${round}: the control response did not come after the message (${lines.slice(-8).join(', ')})`);
    assert.ok(report > stop, `round ${round}: Claude Code wrote no rate_limit_event after the message_stop of a billed answer (${lines.slice(stop).join(', ')})`);
    assert.ok(report < response,
      `round ${round}: Claude Code answered the control request BEFORE it wrote the rate_limit_event (${lines.slice(stop).join(', ')}). ` +
      'The billing wait in `settle` (src/provider/provider.ts) ends at that answer, so a billed answer could reach pi before the Extra Usage guard saw its report. ' +
      'Change `settle` to end the wait on something Claude Code writes after the report (another control request, or the first tools/call), or go back to waiting BILLING_WAIT_MS alone; then update this case and docs/plan-usage-and-cost.md.');
  }
});
