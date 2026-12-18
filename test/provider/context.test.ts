// Claude Code's context notes, kept so a later process starts the conversation the same way (src/provider/context.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CONTEXT_TTL_MS, inspectTranscript, keepContext, keepTranscript, keptContext, keptSystem, markOf, notesOf, pruneContext, restoreTranscript, touchContext } from '../../src/provider/context.ts';
import { fingerprint, sessionFile, systemKey, toAnthropic } from '../../src/provider/history.ts';
import { assertMode } from '../fixtures/platform.ts';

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
  // A fixed noon: the notes are valid only on the day they name, so a real clock near midnight would cross it.
  const noon = new Date(); noon.setHours(12, 0, 0, 0);
  const now = noon.getTime();
  keepContext(d, 'k', 'm', false, ['a'], [note('date', 'x')], now);
  touchContext(d, 'k', now);
  assertMode(readdirSync(d).map((n) => join(d, n))[0]!, 0o600, 'the notes name the account: only the owner reads them');
  assert.deepEqual(keptContext(d, 'k', 'm', false, conversation, now), { messages: 1, entries: [note('date', 'x')] });
  assert.equal(keptContext(d, 'other', 'm', false, conversation, now), undefined, 'another conversation');
  assert.equal(keptContext(d, 'k', 'another model', false, conversation, now), undefined, 'they name the model that answered');
  // The notes say the date: after midnight a new process gets today's, not yesterday's.
  const late = new Date(); late.setHours(23, 59, 0, 0);
  keepContext(d, 'late', 'm', false, ['a'], [note('date', 'today')], late.getTime());
  touchContext(d, 'late', late.getTime());
  assert.ok(keptContext(d, 'late', 'm', false, conversation, late.getTime() + 30_000), 'the same day');
  assert.equal(keptContext(d, 'late', 'm', false, conversation, late.getTime() + 90_000), undefined, 'the next day');
  assert.equal(keptContext(d, 'k', 'm', false, ['z', 'b', 'c'], now), undefined, 'the message they follow changed');
  assert.equal(keptContext(d, 'k', 'm', false, ['a'], now), undefined, 'nothing after them to resume');
  assert.equal(keptContext(d, 'k', 'm', false, conversation, now + CONTEXT_TTL_MS + 1000), undefined, 'their prompt cache expired');
  touchContext(d, 'k', now + CONTEXT_TTL_MS);
  assert.ok(keptContext(d, 'k', 'm', false, conversation, now + CONTEXT_TTL_MS + 1000), 'a turn that read the cache keeps them');
  rmSync(join(d, readdirSync(d).find((n) => statSync(join(d, n)).mtimeMs === late.getTime())!));
  pruneContext(d, Math.max(now, late.getTime()) + 3 * CONTEXT_TTL_MS);
  assert.deepEqual(readdirSync(d), [], 'expired notes are removed');
  keepContext(d, 'k', 'm', false, ['a'], []);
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

// Claude Code's own transcript, kept per conversation (the native resume's side of the same file).
const SESSION = '11111111-2222-4333-8444-555555555555';
const ENTRY = '99999999-2222-4333-8444-555555555555';
const saved = { session: SESSION, folder: '-work', model: 'm', thinking: false, context: false, marks: [markOf(['a', 'b'], ENTRY, [])] };

test('a transcript is restored where Claude Code finds it; what cannot be restored is reported, never thrown', async () => {
  const root = dir();
  const config = join(root, '..', 'config');
  await keepTranscript(root, 'k', saved, `{"uuid":"${ENTRY}"}\n`);
  assert.equal(await restoreTranscript(root, 'k', config, saved), undefined);
  assert.equal(readFileSync(join(config, 'projects', '-work', `${SESSION}.jsonl`), 'utf8'), `{"uuid":"${ENTRY}"}\n`);
  assertMode(join(config, 'projects', '-work', `${SESSION}.jsonl`), 0o600);
  // The transcript went away after it was inspected: nothing saved.
  for (const name of readdirSync(root)) if (name.endsWith('.jsonl')) rmSync(join(root, name));
  assert.equal(await restoreTranscript(root, 'k', config, saved), 'none-saved');
  // The place for it is not writable: the resume is refused.
  await keepTranscript(root, 'k', saved, `{"uuid":"${ENTRY}"}\n`);
  rmSync(join(config, 'projects'), { recursive: true });
  writeFileSync(join(config, 'projects'), 'a file where the folder goes');
  assert.equal(await restoreTranscript(root, 'k', config, saved), 'refused');
});

test('inspecting a transcript never throws, whatever the index holds', async () => {
  const root = dir();
  await keepTranscript(root, 'k', saved, `{"uuid":"${ENTRY}"}\n`);
  const index = join(root, readdirSync(root).find((n) => n.endsWith('.json'))!);
  const inspect = () => inspectTranscript(root, 'k', 'm', false, false, ['a', 'b', 'c']);
  assert.ok('mark' in inspect());
  for (const text of ['null', '[]', '"x"', '7', '{"session":null}', '{}', JSON.stringify({ ...saved, marks: [null] }), JSON.stringify({ ...saved, marks: [{}] }),
    JSON.stringify({ ...saved, marks: [{ ...saved.marks[0], messages: {} }] }), JSON.stringify({ ...saved, folder: 7 })]) {
    writeFileSync(index, text);
    assert.deepEqual(inspect(), { miss: 'none-saved' }, text);
  }
  writeFileSync(index, JSON.stringify(saved));
  assert.ok('mark' in inspect());
  assert.deepEqual(inspectTranscript(root, 'k', 'm', false, true, ['a', 'b', 'c']), { miss: 'context-changed' });
  // Another model alone resumes; thinking switched on or off does not (the signatures belong to the setting).
  assert.ok('mark' in inspectTranscript(root, 'k', 'other', false, false, ['a', 'b', 'c']));
  assert.deepEqual(inspectTranscript(root, 'k', 'm', true, false, ['a', 'b', 'c']), { miss: 'other-model' });
  assert.deepEqual(inspectTranscript(root, 'k', 'other', true, true, ['a', 'b', 'c']), { miss: 'other-model' }, 'thinking is checked before the context');
});

// A transcript saved by the code before the rolling digest (test/fixtures/old-digests.json: the marks that code wrote for
// this conversation, digests included) resumes, so the digest of a saved index never changes.
const OLD = JSON.parse(readFileSync(new URL('../fixtures/old-digests.json', import.meta.url), 'utf8')) as {
  system: any[]; messages: any[]; keys: string[]; fingerprints: string[]; marks: ReturnType<typeof markOf>[];
};

test('a transcript saved with the digests of the old code resumes from its newest mark, and its system messages are the ones it was told', async () => {
  const fps = [...OLD.system, ...OLD.messages].map(fingerprint);
  assert.deepEqual(fps, OLD.fingerprints, 'the fingerprints are the ones the old code made');
  assert.deepEqual(OLD.system.map(systemKey), OLD.keys);
  const root = dir();
  const newest = OLD.marks.at(-1)!;
  await keepTranscript(root, 'k', { session: SESSION, folder: '-work', model: 'm', thinking: false, context: false, marks: OLD.marks }, OLD.marks.map((m) => `{"uuid":"${m.uuid}"}`).join('\n') + '\n');
  // pi's history now: the whole conversation (one message after the newest answer), or a branch from the middle of it.
  const found = inspectTranscript(root, 'k', 'm', false, false, fps);
  assert.ok('mark' in found);
  assert.deepEqual(found.mark, newest);
  assert.equal(found.mark.messages, fps.length - 1);
  assert.deepEqual(keptSystem(found.mark, OLD.keys), { spawn: 2, told: 2 });
  const branched = [...fps.slice(0, 6), fingerprint({ role: 'user', content: 'another turn', timestamp: 1 } as any), 'x', 'y'];
  const middle = inspectTranscript(root, 'k', 'm', false, false, branched);
  assert.ok('mark' in middle);
  assert.equal(middle.mark.messages, 6, 'the newest answer still a leading part of the branch');
  assert.deepEqual(middle.mark, OLD.marks[1]);
  assert.deepEqual(inspectTranscript(root, 'k', 'm', false, false, [...fps.slice(0, 3), 'x', ...fps.slice(4)]), { miss: 'history-mismatch' });
  assert.deepEqual(keptSystem(found.mark, [OLD.keys[0]!, 'edited']), { miss: 'messages-differ' });
});
