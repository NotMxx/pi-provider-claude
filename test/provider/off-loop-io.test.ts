// The end-of-process transcript I/O (src/provider/context.ts and claude-process.ts) does not hold up the event loop: the same files, written atomically, in order.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { inspectTranscript, keepTranscript, markOf, restoreTranscript, WRITE_SLICE } from '../../src/provider/context.ts';
import { ClaudeProcess } from '../../src/provider/claude-process.ts';
import { assertMode, REPLACE_OPEN_FILE, scriptTest } from '../fixtures/platform.ts';

const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'ppc-offloop-')); roots.push(d); return d; };

const SESSION = '11111111-2222-4333-8444-555555555555';
const uuid = (n: number) => `99999999-2222-4333-8444-${String(n).padStart(12, '0')}`;
const saved = (marks: ReturnType<typeof markOf>[], session = SESSION) => ({ session, folder: '-work', model: 'm', thinking: false, context: false, marks });
const markFor = (n: number) => markOf(['a', 'b'], uuid(n), []);
/** A record of `lines` entries, the last ones being those of `marks` (so each mark's search runs over the whole text). */
const record = (lines: number, ends: number[], fill = 'é€ 𝒳 ') => Array.from({ length: lines }, (_, i) => `{"type":"user","text":"${fill.repeat(40)}${i}"}`).join('\n') + '\n' + ends.map((n) => `{"uuid":"${uuid(n)}"}`).join('\n') + '\n';

/** Counts the turns of the event loop that pass while `work` runs. */
async function ticksDuring(work: () => Promise<unknown>): Promise<number> {
  let ticks = 0;
  let going = true;
  const spin = (async () => { while (going) { ticks++; await new Promise((r) => setImmediate(r)); } })();
  try { await work(); } finally { going = false; await spin; }
  return ticks;
}

test('keepTranscript writes off the loop: nothing is on disk when it returns, the loop runs meanwhile, the bytes are the same, and the marks the text lacks are left out', async () => {
  const dir = join(scratch(), 'transcripts');
  const marks = [markFor(1), markFor(2), markFor(3)];
  const text = record(60_000, [1, 2]); // ~12 MB; mark 3 is not in it
  const index = { ...saved(marks) };
  let pending!: Promise<void>;
  const ticks = await ticksDuring(() => { pending = Promise.resolve(keepTranscript(dir, 'k', index, text)); assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [], 'nothing is written on the caller\'s turn'); return pending; });
  assert.ok(ticks >= 3, `the loop turned ${ticks} times while the files were written`);
  const names = readdirSync(dir).sort();
  assert.equal(names.length, 2, `no temporary file is left: ${names}`);
  const jsonl = join(dir, names.find((n) => n.endsWith('.jsonl'))!);
  const json = join(dir, names.find((n) => n.endsWith('.json'))!);
  assert.ok(readFileSync(jsonl).equals(Buffer.from(text)), 'the transcript is the text, byte for byte');
  assert.equal(readFileSync(json, 'utf8'), JSON.stringify({ ...index, marks: [marks[0], marks[1]] }));
  assertMode(jsonl, 0o600);
  assertMode(json, 0o600);
  assertMode(dir, 0o700);
  assert.ok('mark' in inspectTranscript(dir, 'k', 'm', false, false, ['a', 'b', 'c']));
});

test('keepTranscript keeps nothing for a process none of whose marks are in the text, and leaves the earlier transcript', async () => {
  const dir = join(scratch(), 'transcripts');
  await keepTranscript(dir, 'k', saved([markFor(1)]), record(3, [1]));
  const before = readdirSync(dir).map((n) => [n, readFileSync(join(dir, n), 'utf8')]);
  await keepTranscript(dir, 'k', saved([markFor(7)], '22222222-2222-4333-8444-555555555555'), record(3, [8]));
  assert.deepEqual(readdirSync(dir).map((n) => [n, readFileSync(join(dir, n), 'utf8')]), before);
});

test('a reader that polls while a transcript is replaced finds the old one or the new one, whole, and an index only after the transcript it names', { skip: REPLACE_OPEN_FILE }, async () => {
  const dir = join(scratch(), 'transcripts');
  const old = record(20_000, [1], 'old ');
  const fresh = record(20_000, [2], 'new ');
  await keepTranscript(dir, 'k', saved([markFor(1)]), old);
  const names = readdirSync(dir);
  const jsonl = join(dir, names.find((n) => n.endsWith('.jsonl'))!);
  const json = join(dir, names.find((n) => n.endsWith('.json'))!);
  const NEW = '22222222-2222-4333-8444-555555555555';
  let writing = true;
  const reads = { old: 0, fresh: 0 };
  const reader = (async () => {
    while (writing) {
      const index = JSON.parse(readFileSync(json, 'utf8'));
      const text = readFileSync(jsonl, 'utf8'); // read after the index: an index of the new transcript must find the new transcript
      if (text === old) { assert.equal(index.session === NEW, false, 'the new index is never there before the new transcript'); reads.old++; }
      else { assert.equal(text, fresh, 'never half of a transcript'); reads.fresh++; }
      await new Promise((r) => setImmediate(r));
    }
  })();
  await keepTranscript(dir, 'k', saved([markFor(2)], NEW), fresh);
  writing = false;
  await reader;
  assert.equal(readFileSync(jsonl, 'utf8'), fresh);
  assert.equal(JSON.parse(readFileSync(json, 'utf8')).session, NEW);
  assert.ok(reads.old + reads.fresh > 0);
});

test('two keeps of one conversation at once do not interleave: the later one asked for is the one that is left, with its own index', async () => {
  const dir = join(scratch(), 'transcripts');
  const A = '22222222-2222-4333-8444-555555555555';
  const B = '33333333-2222-4333-8444-555555555555';
  const first = keepTranscript(dir, 'k', saved([markFor(1)], A), record(30_000, [1], 'aaa '));
  const second = keepTranscript(dir, 'k', saved([markFor(2)], B), record(5, [2], 'bbb '));
  await Promise.all([first, second]);
  const names = readdirSync(dir);
  assert.equal(names.length, 2);
  assert.equal(JSON.parse(readFileSync(join(dir, names.find((n) => n.endsWith('.json'))!), 'utf8')).session, B);
  assert.equal(readFileSync(join(dir, names.find((n) => n.endsWith('.jsonl'))!), 'utf8'), record(5, [2], 'bbb '));
});

test('a keep that cannot finish rejects as it threw, and leaves no temporary file', async () => {
  const dir = join(scratch(), 'transcripts');
  await keepTranscript(dir, 'k', saved([markFor(1)]), record(3, [1]));
  const index = join(dir, readdirSync(dir).find((n) => n.endsWith('.json'))!);
  rmSync(index);
  mkdirSync(join(index, 'in-the-way'), { recursive: true }); // the index is a folder with something in it: the rename fails
  await assert.rejects(async () => keepTranscript(dir, 'k', saved([markFor(1)]), record(3, [1])));
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temporary file');
});

test('restoreTranscript reads and writes off the loop and puts back the same bytes; the reasons it gives are the same', async () => {
  const root = scratch();
  const dir = join(root, 'transcripts');
  const config = join(root, 'config');
  const text = record(60_000, [1]);
  await keepTranscript(dir, 'k', saved([markFor(1)]), text);
  let result: unknown = 'not run';
  const ticks = await ticksDuring(async () => { result = await restoreTranscript(dir, 'k', config, { session: SESSION, folder: '-work' }); });
  assert.equal(result, undefined);
  assert.ok(ticks >= 3, `the loop turned ${ticks} times`);
  const file = join(config, 'projects', '-work', `${SESSION}.jsonl`);
  assert.ok(readFileSync(file).equals(Buffer.from(text)));
  assertMode(file, 0o600);
  assert.deepEqual(readdirSync(join(config, 'projects', '-work')), [`${SESSION}.jsonl`], 'no temporary file is left');
  assert.equal(await restoreTranscript(join(root, 'nothing'), 'k', config, { session: SESSION, folder: '-work' }), 'none-saved');
  rmSync(join(config, 'projects'), { recursive: true });
  writeFileSync(join(config, 'projects'), 'a file where the folder goes');
  assert.equal(await restoreTranscript(dir, 'k', config, { session: SESSION, folder: '-work' }), 'refused');
});

// ---- the process hands its record over before `exited` resolves ----

/** A process that exits when its input ends, with a record of its session in its config folder, and `onRecord` given. */
function ending(onRecord: ConstructorParameters<typeof ClaudeProcess>[0]['onRecord'], content = '{"uuid":"x"}\n') {
  const root = scratch();
  const claudePath = join(root, 'claude');
  writeFileSync(claudePath, '#!/bin/sh\ncat >/dev/null\n');
  chmodSync(claudePath, 0o755);
  const config = join(root, 'config');
  const folder = join(config, 'projects', '-work');
  mkdirSync(folder, { recursive: true });
  const proc = new ClaudeProcess({
    claudePath, env: { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: config }, model: 'm', systemPrompt: 'p', tools: [], cwd: root, runDir: join(root, 'run'), onRecord,
  });
  const file = join(folder, `${proc.sessionId}.jsonl`);
  writeFileSync(file, content);
  return { proc, file, root };
}

scriptTest('exited resolves only after what onRecord returned has settled, and the record and marks are removed after it', { timeout: 10_000 }, async () => {
  let handed: [string, string] | undefined;
  let finished = false;
  let fileAtHandover: boolean | undefined;
  const where: { file?: string } = {};
  const made = ending(async (text, folder) => {
    handed = [text, folder];
    fileAtHandover = existsSync(where.file!);
    await new Promise((r) => setTimeout(r, 150));
    finished = true;
  });
  where.file = made.file;
  await made.proc.stop();
  await made.proc.exited;
  assert.deepEqual(handed, ['{"uuid":"x"}\n', '-work']);
  assert.equal(fileAtHandover, true, 'the record is still there when it is handed over');
  assert.equal(finished, true, 'exited waited for the handover');
  assert.equal(existsSync(made.file), false, 'the record is removed once it is kept');
  assert.deepEqual(readdirSync(join(made.root, 'run')), [], 'and its mark');
});

scriptTest('an onRecord that throws or rejects never stops the process from ending, and its record is removed all the same', { timeout: 10_000 }, async () => {
  const sync = ending(() => { throw new Error('disk full'); });
  await sync.proc.stop();
  assert.equal(sync.proc.alive, false);
  assert.equal(existsSync(sync.file), false);
  const later = ending(async () => { throw new Error('disk full'); });
  await later.proc.stop();
  assert.equal(await later.proc.exited, 0);
  assert.equal(existsSync(later.file), false);
});

scriptTest('the record is read off the loop: the loop turns before onRecord is called', { timeout: 10_000 }, async () => {
  let ticks = 0;
  let atHandover: number | undefined;
  const made = ending(() => { atHandover = ticks; }, `{"type":"user","text":"${'x'.repeat(30_000_000)}"}\n`);
  // Our listener comes after the process's own: its `finish` has been scheduled when this runs.
  made.proc.child.once('exit', () => { const spin = () => { ticks++; if (atHandover === undefined) setImmediate(spin); }; setImmediate(spin); });
  await made.proc.stop();
  await made.proc.exited;
  assert.ok(atHandover !== undefined && atHandover >= 1, `the loop turned ${atHandover} times before the handover`);
});

scriptTest('a process with no record to keep ends as before', { timeout: 10_000 }, async () => {
  let called = false;
  const made = ending(() => { called = true; });
  rmSync(made.file);
  await made.proc.stop();
  assert.equal(called, false);
  assert.equal(statSync(made.root).isDirectory(), true);
});

test('a long transcript is encoded a slice at a time and the bytes are those of the whole string, whatever sits on a slice boundary', async () => {
  const dir = join(scratch(), 'transcripts');
  const odd = ['\ud83d', '\ude00', '\ud83d\ude00', 'é', '€'];
  let n = 0;
  for (const edge of [WRITE_SLICE - 2, WRITE_SLICE - 1, WRITE_SLICE, WRITE_SLICE + 1]) {
    for (const piece of odd) {
      const text = 'x'.repeat(edge) + piece + 'y'.repeat(WRITE_SLICE + 7) + '\ud83d' + `{"uuid":"${uuid(1)}"}\n` + '\ude00\ud83d';
      await keepTranscript(dir, `k${n++}`, saved([markFor(1)]), text);
    }
  }
  n = 0;
  for (const edge of [WRITE_SLICE - 2, WRITE_SLICE - 1, WRITE_SLICE, WRITE_SLICE + 1]) {
    for (const piece of odd) {
      const text = 'x'.repeat(edge) + piece + 'y'.repeat(WRITE_SLICE + 7) + '\ud83d' + `{"uuid":"${uuid(1)}"}\n` + '\ude00\ud83d';
      const key = `k${n++}`;
      await restoreTranscript(dir, key, join(dir, '..', 'config'), { session: SESSION, folder: '-work' });
      assert.ok(readFileSync(join(dir, '..', 'config', 'projects', '-work', `${SESSION}.jsonl`)).equals(Buffer.from(text)), `edge ${edge} piece ${JSON.stringify(piece)}`);
    }
  }
});

test('a keep that a /claude-logout overtakes leaves nothing: before it writes, or after, it removes what it wrote', async () => {
  for (const flipAt of [1, 2]) {
    const dir = join(scratch(), 'transcripts');
    let asked = 0;
    // The keep asks whether it is still wanted before it writes and once its writes are done; the logout lands before the `flipAt`-th ask.
    await keepTranscript(dir, 'k', saved([markFor(1)]), record(3, [1]), () => ++asked < flipAt);
    assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [], `nothing is left when the logout came before ask ${flipAt}`);
    assert.equal(asked, flipAt, 'it asked until the answer was no');
  }
  const dir = join(scratch(), 'transcripts');
  await keepTranscript(dir, 'k', saved([markFor(1)]), record(3, [1]), () => true);
  assert.deepEqual(readdirSync(dir).map((f) => f.replace(/^[0-9a-f]+/, '')).sort(), ['.json', '.jsonl'], 'a keep still wanted keeps the transcript and its index');
});
