// Claude Code's context notes, kept so a later process starts the conversation the same way (src/provider/context.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CONTEXT_TTL_MS, keepContext, keptContext, notesOf, pruneContext, touchContext } from '../../src/provider/context.ts';
import { sessionFile, toAnthropic } from '../../src/provider/history.ts';

const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'ppc-context-')); roots.push(d); return join(d, 'context'); };

const note = (type: string, text: string) => ({ type: 'attachment', attachment: { type }, rendered: [{ content: text }], renderedRole: 'system' });
const own = (o: object) => JSON.stringify({ parentUuid: 'p', uuid: 'u', sessionId: 's', cwd: '/w', version: '9', isSidechain: false, userType: 'external', ...o });

test('the notes are the shown attachments before the first answer, without what ties them to their session', () => {
  const transcript = [
    own({ type: 'user', message: { role: 'user', content: 'Hello' } }),
    own(note('environment', 'env')),
    own({ type: 'attachment', attachment: { type: 'credential_org' } }),
    own(note('date', 'date')),
    'not json',
    own({ type: 'assistant', message: { role: 'assistant', content: [] } }),
    own(note('date', 'a later day')),
  ].join('\n');
  assert.deepEqual(notesOf(transcript), [note('environment', 'env'), note('date', 'date')]);
  assert.deepEqual(notesOf(''), []);
  // A resumed process's record starts with the conversation it resumed; its notes follow its live message.
  const resumed = [
    own({ type: 'user', message: { role: 'user', content: 'Hello' } }),
    own({ type: 'assistant', message: { role: 'assistant', content: [] } }),
    own({ type: 'user', message: { role: 'user', content: 'Second' } }),
    own(note('environment', 'env')),
    own({ type: 'assistant', message: { role: 'assistant', content: [] } }),
  ].join('\n');
  assert.deepEqual(notesOf(resumed), [note('environment', 'env')]);
});

test('kept notes are used for the conversation they follow while it goes on, and not once it changed or their cache expired', () => {
  const d = dir();
  const conversation = ['a', 'b', 'c'];
  keepContext(d, 'k', 'm', ['a'], [note('date', 'x')]);
  assert.equal(statSync(readdirSync(d).map((n) => join(d, n))[0]!).mode & 0o777, 0o600, 'the notes name the account: only the owner reads them');
  assert.deepEqual(keptContext(d, 'k', 'm', conversation), { messages: 1, entries: [note('date', 'x')] });
  assert.equal(keptContext(d, 'other', 'm', conversation), undefined, 'another conversation');
  assert.equal(keptContext(d, 'k', 'another model', conversation), undefined, 'they name the model that answered');
  // The notes say the date: after midnight a new process gets today's, not yesterday's.
  const late = new Date(); late.setHours(23, 59, 0, 0);
  keepContext(d, 'late', 'm', ['a'], [note('date', 'today')], late.getTime());
  touchContext(d, 'late', late.getTime());
  assert.ok(keptContext(d, 'late', 'm', conversation, late.getTime() + 30_000), 'the same day');
  assert.equal(keptContext(d, 'late', 'm', conversation, late.getTime() + 90_000), undefined, 'the next day');
  assert.equal(keptContext(d, 'k', 'm', ['z', 'b', 'c']), undefined, 'the message they follow changed');
  assert.equal(keptContext(d, 'k', 'm', ['a']), undefined, 'nothing after them to resume');
  assert.equal(keptContext(d, 'k', 'm', conversation, Date.now() + CONTEXT_TTL_MS + 1000), undefined, 'their prompt cache expired');
  touchContext(d, 'k', Date.now() + CONTEXT_TTL_MS);
  assert.ok(keptContext(d, 'k', 'm', conversation, Date.now() + CONTEXT_TTL_MS + 1000), 'a turn that read the cache keeps them');
  rmSync(join(d, readdirSync(d).find((n) => statSync(join(d, n)).mtimeMs === late.getTime())!));
  pruneContext(d, Date.now() + 3 * CONTEXT_TTL_MS);
  assert.deepEqual(readdirSync(d), [], 'expired notes are removed');
  keepContext(d, 'k', 'm', ['a'], []);
  assert.deepEqual(readdirSync(d), [], 'no notes, nothing kept');
});

test('a session file puts the notes after the message they followed, chained with the rest', () => {
  const messages = toAnthropic([
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: [{ type: 'text', text: 'Hi.' }] },
    { role: 'toolResult', toolCallId: 'c1', content: 'failed', isError: true },
  ]);
  assert.deepEqual(messages[2]!.content, [{ tool_use_id: 'c1', type: 'tool_result', content: [{ type: 'text', text: 'failed' }], is_error: true }], 'an error result says so');
  const entries = sessionFile(messages, '/w', 'm', { after: 1, entries: [note('environment', 'env'), note('date', 'date')] })
    .trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(entries.map((e) => e.attachment?.type ?? e.type), ['user', 'environment', 'date', 'assistant', 'user']);
  assert.ok(entries.every((e, i) => e.parentUuid === (i ? entries[i - 1].uuid : null) && e.sessionId === entries[0].sessionId && e.cwd === '/w'));
  assert.deepEqual(entries[1].rendered, [{ content: 'env' }]);
  const first = sessionFile(messages, '/w', 'm', { after: 0, entries: [note('date', 'date')] }).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(first[0].type, 'attachment');
});
