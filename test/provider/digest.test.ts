// The digest of the history kept as a running state (src/provider/context.ts): the same hex as hashing the whole list, fed only what is new.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { inspectTranscript, keepTranscript, markOf, RollingDigest } from '../../src/provider/context.ts';

const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** What the digest is: sha256 of the JSON of the whole list. */
const whole = (list: string[]) => createHash('sha256').update(JSON.stringify(list)).digest('hex');

/** A small deterministic generator (mulberry32), so a failure replays. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const PIECES = ['a', 'b', '"q"', '\\', '\n', '\u2028', 'ß', 'Å', '😀', '\ud83d', '\ude00', ',', '[', ']', '{"k":1}', ''];
const element = (rnd: () => number) => { let s = ''; for (let n = Math.floor(rnd() * 6); n > 0; n--) s += PIECES[Math.floor(rnd() * PIECES.length)]; return s; };

test('the rolling digest is the digest of the whole list when the list grows, is replaced, is cut short or branches', () => {
  const rolling = new RollingDigest();
  const steps: string[][] = [
    [], ['a'], ['a'], ['a', 'b'], ['a', 'b', 'c', 'd'],
    ['a', 'b', 'c', 'D'],               // the last element replaced
    ['a', 'b'],                         // shortened
    ['a', 'b', 'x', 'y', 'z'],          // branched after two
    ['q'],                              // branched at the first
    [], ['q', ''], ['q', '', ''],       // empty elements
    ['"', '\\', '\u2028', '\ud83d', 'ß', '😀', ',', ']'],
    ['"', '\\', '\u2028', '\ud83d', 'ß', '😀', ',', ']', '['],
  ];
  for (const list of steps) {
    assert.equal(rolling.of(list), whole(list), JSON.stringify(list));
    assert.equal(rolling.of(list), whole(list), `asked again: ${JSON.stringify(list)}`);
  }
  // A new array with equal elements is the same list; so is the same array grown in place.
  const grown: string[] = [];
  for (let i = 0; i < 20; i++) { grown.push(`m${i}`); assert.equal(rolling.of(grown), whole(grown)); }
  assert.equal(rolling.of([...grown]), whole(grown));
});

test('the rolling digest follows a random history through 3,000 changes of every kind', () => {
  const rnd = random(20261218);
  const rolling = new RollingDigest();
  let list: string[] = [];
  for (let step = 0; step < 3000; step++) {
    const kind = rnd();
    if (kind < 0.55) for (let n = 1 + Math.floor(rnd() * 3); n > 0; n--) list.push(element(rnd));
    else if (kind < 0.7) list = list.slice(0, Math.floor(rnd() * (list.length + 1)));
    else if (kind < 0.85 && list.length) { const at = Math.floor(rnd() * list.length); list = [...list.slice(0, at), element(rnd), ...list.slice(at + 1)]; }
    else if (kind < 0.95) list = [...list];
    else { list = []; for (let n = Math.floor(rnd() * 5); n > 0; n--) list.push(element(rnd)); }
    assert.equal(rolling.of(list), whole(list), `step ${step}: ${JSON.stringify(list)}`);
  }
});

test('a mark made with the rolling digest is the mark made without it, system messages included', () => {
  const rolling = new RollingDigest();
  const list: string[] = [];
  const keys = ['k1', 'k2'];
  for (let i = 0; i < 12; i++) {
    list.push(`m${i}`);
    assert.deepEqual(markOf(list, `u${i}`, ['c'], 1, keys, rolling), markOf(list, `u${i}`, ['c'], 1, keys));
    if (i === 5) keys.push('k3'); // the same array grown in place: the system digest follows
    if (i === 8) keys[0] = 'edited';
  }
  assert.deepEqual(markOf(['x'], 'u', [], undefined, undefined, rolling), markOf(['x'], 'u', []), 'no system messages: no system marks');
  assert.equal(rolling.system([]), whole([]));
});

test('inspecting a transcript picks the same mark as hashing each candidate prefix: the newest whose prefix matches and that leaves something after it', async () => {
  const rnd = random(7);
  const history = Array.from({ length: 40 }, () => element(rnd) + rnd());
  for (let round = 0; round < 60; round++) {
    const marks = [];
    // Marks over the history, some with another history's prefix, some twice at one length, one longer than the history.
    for (let n = 1 + Math.floor(rnd() * 8); n > 0; n--) {
      const length = 1 + Math.floor(rnd() * 44);
      const base = rnd() < 0.7 ? history : history.map((h) => h + 'x');
      marks.push({ ...markOf(base.slice(0, length), `99999999-2222-4333-8444-${String(marks.length).padStart(12, '0')}`, []), messages: length });
    }
    const asked = history.slice(0, 1 + Math.floor(rnd() * 40));
    if (rnd() < 0.3 && asked.length > 3) asked[1 + Math.floor(rnd() * (asked.length - 2))] += '!';
    const expected = [...marks].sort((a, b) => b.messages - a.messages).find((m) => m.messages < asked.length && whole(asked.slice(0, m.messages)) === m.prefix);
    const root = mkdtempSync(join(tmpdir(), 'ppc-digest-'));
    roots.push(root);
    const dir = join(root, 'context');
    const saved = { session: '11111111-2222-4333-8444-555555555555', folder: '-work', model: 'm', thinking: false, context: false, marks };
    await keepTranscript(dir, 'k', saved, marks.map((m) => m.uuid).join('\n'));
    const found = inspectTranscript(dir, 'k', 'm', false, false, asked);
    if (expected) { assert.ok('mark' in found, `round ${round}`); assert.deepEqual(found.mark, expected, `round ${round}`); }
    else assert.deepEqual(found, { miss: 'history-mismatch' }, `round ${round}`);
  }
});

test('the marks the old code saved for a conversation (test/fixtures/old-digests.json) are the marks the rolling digest makes, one answer at a time', () => {
  const old = JSON.parse(readFileSync(new URL('../fixtures/old-digests.json', import.meta.url), 'utf8')) as { keys: string[]; fingerprints: string[]; marks: ReturnType<typeof markOf>[] };
  const rolling = new RollingDigest();
  const seen: string[] = [];
  const made = old.marks.map((mark) => {
    seen.push(...old.fingerprints.slice(seen.length, mark.messages));
    return markOf(seen, mark.uuid, mark.calls, 2, old.keys, rolling);
  });
  assert.deepEqual(made, old.marks);
});

test('a rolling digest that failed half-way through a list starts again, so its next digest is still right', () => {
  const rolling = new RollingDigest();
  assert.throws(() => rolling.of(['a', undefined as unknown as string, 'b']));
  const whole = (list: string[]) => createHash('sha256').update(JSON.stringify(list)).digest('hex');
  assert.equal(rolling.of(['a', 'b']), whole(['a', 'b']));
  assert.equal(rolling.of(['a', 'b', 'c']), whole(['a', 'b', 'c']));
});
