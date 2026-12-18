// `canonical` writes plain JSON data directly; its text must be the text of the general way (a replacer that sorts the keys), byte for byte:
// fingerprints are digested and saved, so a different text would break every transcript saved before.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonical } from '../../src/provider/history.ts';

/** `canonical` as it was before the direct writer. */
const reference = (v: unknown): string | undefined => JSON.stringify(v, (_k, x) =>
  x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

/** The same text, or the same error, as the reference. */
function same(v: unknown, label: string) {
  let expected: unknown, got: unknown;
  try { expected = reference(v); } catch (e) { expected = { threw: (e as Error).constructor.name }; }
  try { got = canonical(v); } catch (e) { got = { threw: (e as Error).constructor.name }; }
  assert.deepEqual(got, expected, label);
}

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KEYS = ['a', 'b', 'B', 'A', 'z', 'Z', '_', '', ' ', 'é', 'e', 'ß', 'ss', 'Å', 'A\u030a', 'ä', 'æ', 'ñ', '😀', '日本', 'ключ', 'İ', 'ı', 'I', 'i',
  '0', '1', '2', '10', '9', '01', '-1', '1.5', '4294967294', '4294967295', '4294967296', '99999999999', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'k-1', 'k_1', 'K1'];
const NUMBERS = [0, -0, 1, -1, 1.5, 0.1, 1e21, 1e-7, 123456789012345680000, 2 ** 53, -(2 ** 31), Number.MAX_VALUE, Number.MIN_VALUE, 5e-324];
const STRINGS = ['', 'a', 'a"b', 'a\\b', 'line\nbreak', '\u2028\u2029', 'ß', '😀', '\ud83d', '\ude00x', '\u0000', '\u007f', 'tab\t'];

function value(rnd: () => number, depth: number): unknown {
  const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)]!;
  const kind = rnd() * (depth > 3 ? 5 : 9);
  if (kind < 1) return pick(STRINGS);
  if (kind < 2) return pick(NUMBERS);
  if (kind < 3) return rnd() < 0.5;
  if (kind < 4) return null;
  if (kind < 5) return pick(STRINGS) + pick(STRINGS);
  if (kind < 7) return Array.from({ length: Math.floor(rnd() * 5) }, () => value(rnd, depth + 1));
  const object: Record<string, unknown> = {};
  for (let n = Math.floor(rnd() * 7); n > 0; n--) Object.defineProperty(object, pick(KEYS), { value: value(rnd, depth + 1), enumerable: true, writable: true, configurable: true });
  return object;
}

test('canonical gives the text of the general way on 60,000 random values of plain JSON data (fixed seed)', () => {
  const rnd = random(20261218);
  for (let i = 0; i < 60_000; i++) {
    const v = value(rnd, 0);
    const got = canonical(v);
    assert.equal(got, reference(v), `value ${i}: ${got}`);
  }
});

test('canonical keeps the order of the general way: sorted with localeCompare, array-index keys first in numeric order, __proto__ as a key', () => {
  assert.equal(canonical({ b: 1, a: 2, 10: 'x', 2: 'y', B: 3, é: 4, e: 5, ß: 6, ss: 7, 4294967295: 8, 4294967294: 9, '01': 10, '-1': 11 }),
    '{"2":"y","10":"x","4294967294":9,"-1":11,"01":10,"4294967295":8,"a":2,"b":1,"B":3,"e":5,"é":4,"ss":7,"ß":6}');
  const own = JSON.parse('{"b":1,"__proto__":{"x":1},"a":2}');
  assert.equal(canonical(own), reference(own));
  assert.ok(canonical(own).includes('"__proto__":{"x":1}'), 'an own __proto__ key is a key like any other');
  assert.equal(canonical({ ß: 1, Å: 2, 'A\u030a': 3, 'ä': 4, '日本': 5, '😀': 6 }), reference({ ß: 1, Å: 2, 'A\u030a': 3, 'ä': 4, '日本': 5, '😀': 6 }));
  assert.equal(canonical(Object.assign(Object.create(null), { b: 1, a: [2, { d: 1, c: 2 }] })), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test('numbers are written as JSON.stringify writes them: -0 as 0, 1e21 as 1e+21, a number that is not finite as null', () => {
  for (const n of [-0, 0, 1e21, 1e-7, 1.5, 2 ** 53, NaN, Infinity, -Infinity, 5e-324]) {
    same(n, String(n));
    same([n], `[${String(n)}]`);
    same({ n }, `{n: ${String(n)}}`);
  }
  assert.equal(canonical([-0, 1e21, NaN, Infinity]), '[0,1e+21,null,null]');
});

test('what is not plain JSON data is written the general way: undefined, holes, functions, symbols, toJSON, class instances, dates, bigint, circular', () => {
  class Point { x = 1; y = 2; }
  class WithToJSON { a = 1; toJSON() { return { b: 2, a: 1 }; } }
  const own = { a: 1, toJSON: () => 'custom' };
  const array = Object.assign([1, 2], { toJSON: () => 'array custom' });
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  const cases: Array<[string, unknown]> = [
    ['undefined', undefined], ['function', () => 1], ['symbol', Symbol('s')], ['object with undefined', { b: undefined, a: 1 }], ['object with function', { f() { return 1; }, a: 1 }],
    ['object with symbol value', { s: Symbol('s'), a: 1 }], ['symbol key', { [Symbol('k')]: 1, a: 1 }], ['array with undefined', [1, undefined, 3]], ['array hole', [1, , 3]],
    ['array of functions', [() => 1, Symbol('s')]], ['sparse', Object.assign([], { 3: 'x' })], ['class instance', new Point()], ['nested class instance', { p: new Point(), a: 1 }],
    ['class toJSON', new WithToJSON()], ['own toJSON', own], ['array toJSON', array], ['date', new Date(0)], ['nested date', { when: new Date(1e12), a: 1 }], ['invalid date', new Date(NaN)],
    ['map', new Map([[1, 2]])], ['set', new Set([1])], ['typed array', new Uint8Array([3, 1])], ['regexp', /x/g], ['error', new Error('x')], ['boxed string', Object('s')], ['boxed number', Object(5)],
    ['boxed boolean', Object(true)], ['bigint', 10n], ['nested bigint', { a: 1n }], ['circular', circular], ['non-enumerable', Object.defineProperty({ a: 1 }, 'hidden', { value: 2, enumerable: false })],
    ['getter', { get g() { return { z: 1, y: 2 }; }, a: 1 }], ['throwing getter', { get g(): number { throw new RangeError('no'); } }],
    ['object with prototype', Object.create({ inherited: 1 }, { own: { value: 2, enumerable: true } })], ['arguments', (function (..._a: unknown[]) { return arguments; })(1, 2)],
  ];
  for (const [label, v] of cases) same(v, label);
  let deep: unknown = 'x';
  for (let i = 0; i < 20_000; i++) deep = [deep];
  same(deep, 'nested 20,000 deep');
});

test('canonical writes the shapes of pi messages as the general way does', () => {
  const messages = [
    ['u', 'Hello ß 😀'], ['u', [{ type: 'text', text: 'x' }, { type: 'image', data: 'AAA', mimeType: 'image/png' }]],
    ['r', 'toolu_01', [{ type: 'text', text: 'a\nb' }], false], ['r', 'toolu_02', [], true],
    ['a', '', [['t', 'hi'], ['k', 'thinking'], ['c', 'toolu_03', 'bash', { zed: 1, command: 'ls', 10: 'x', 2: 'y', nested: { b: [1, { d: 1, c: null }], a: 'é' } }]]],
    ['a', 'failed', []], ['s', 'You are...', { zeta: 'z', alpha: 'a' }], ['s', undefined],
  ];
  for (const m of messages) same(m, JSON.stringify(m));
});

/** The text, or the error, the replacer form gave before the direct writer. */
const before = (v: unknown) => { try { return JSON.stringify(v, (_k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x); } catch (e) { return `throws ${(e as Error).name}`; } };
const now = (v: unknown) => { try { return canonical(v); } catch (e) { return `throws ${(e as Error).name}`; } };

test('very deep data gives what it gave before, text or error, at every depth', () => {
  for (const depth of [1_000, 1_001, 1_500, 20_000]) { // far from where either form runs out of stack, so the outcome is the same on any machine
    let object: unknown = 1; let array: unknown = 1; let mixed: unknown = 1;
    for (let i = 0; i < depth; i++) { object = { k: object }; array = [array]; mixed = i % 2 ? [mixed] : { k: mixed }; }
    for (const [kind, v] of [['objects', object], ['arrays', array], ['mixed', mixed]] as const) assert.equal(now(v), before(v), `${depth} nested ${kind}`);
  }
});
