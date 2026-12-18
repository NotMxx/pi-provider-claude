// What every request carries, made smaller: the prompt without its list of tools, and tool schemas without what only repeats or closes them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Type } from 'typebox';
import { slimSchema, withoutToolList } from '../../src/provider/lighten.ts';

const SECTION = '<tools>\n- read: Read file contents\n- bash: Execute bash commands (ls, grep, find, etc.)\n\nAdditional tools may be available.\n</tools>';
const prompt = (tools = SECTION) => `You are a coding assistant.\n\n${tools}\n\n<rules>\n- Use read to examine files.\n</rules>\n\n<cwd>\n/work\n</cwd>`;

test('the prompt loses its <tools> list, one blank line goes with it, and nothing else changes', () => {
  assert.equal(withoutToolList(prompt(), ['read', 'bash']), 'You are a coding assistant.\n\n<rules>\n- Use read to examine files.\n</rules>\n\n<cwd>\n/work\n</cwd>');
  // At the end of the prompt too.
  assert.equal(withoutToolList(`Hello.\n\n${SECTION}`, ['read', 'bash']), 'Hello.');
  // More tools than the list names are fine: the list is a subset of what the request offers.
  assert.equal(withoutToolList(prompt(), ['read', 'bash', 'edit', 'mcp_x']), 'You are a coding assistant.\n\n<rules>\n- Use read to examine files.\n</rules>\n\n<cwd>\n/work\n</cwd>');
});

test('the <tools> list stays when it is not the list pi writes, or names a tool the request does not offer', () => {
  const same = (text: string, names = ['read', 'bash']) => assert.equal(withoutToolList(text, names), text);
  same(prompt(), ['read']); // bash is not offered: the model would lose the only mention of it
  same(prompt(), []);
  same(prompt('<tools>\n(none)\n\nAdditional tools may be available.\n</tools>'));
  same(prompt('<tools>\n- read: Read file contents\n</tools>')); // no closing sentence
  same(prompt('<tools>\n- read: Read\n  continued on a second line\n\nAdditional tools may be available.\n</tools>'));
  same(prompt('<tools>\n- read Read file contents\n\nAdditional tools may be available.\n</tools>'));
  same(`${prompt()}\n\n${SECTION}`); // two sections: not the shape it was written for
  same('No section at all.');
  same(`${SECTION}\n\n<rules>\nx\n</rules>`); // at the very start: no blank line before it
  same('You are x.\n\n<tools>\n- read: Read file contents\n\nAdditional tools may be available.\n</tools> and more text');
});

test('anyOf of const branches becomes enum, with its type, and keeps what else the node says', () => {
  const mode = Type.Union([Type.Literal('fast'), Type.Literal('slow')], { description: 'How', default: 'fast' });
  assert.deepEqual(JSON.parse(JSON.stringify(mode)), { anyOf: [{ const: 'fast', type: 'string' }, { const: 'slow', type: 'string' }], description: 'How', default: 'fast' });
  assert.deepEqual(slimSchema(JSON.parse(JSON.stringify(mode))), { description: 'How', default: 'fast', type: 'string', enum: ['fast', 'slow'] });
  assert.deepEqual(slimSchema({ anyOf: [{ const: 1, type: 'number' }, { const: 2, type: 'number' }] }), { type: 'number', enum: [1, 2] });
  assert.deepEqual(slimSchema({ anyOf: [{ const: 'a' }, { const: 7 }] }), { enum: ['a', 7] });
  // Inside properties, items and a branch that is not a plain list of constants, too.
  const nested = { type: 'object', properties: { a: { type: 'array', items: { anyOf: [{ const: 'x', type: 'string' }, { const: 'y', type: 'string' }] } } } };
  assert.deepEqual(slimSchema(nested), { type: 'object', properties: { a: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } } } });
});

test('anyOf stays when its branches are more than constants of one type', () => {
  const same = (schema: unknown) => assert.deepEqual(slimSchema(schema), schema);
  same({ anyOf: [{ const: 'a', type: 'string' }, { type: 'string' }] }); // one branch takes any string
  same({ anyOf: [{ const: 'a', type: 'string' }, { const: 1, type: 'number' }] }); // two types
  same({ anyOf: [{ const: 'a', type: 'string', description: 'the first' }, { const: 'b', type: 'string' }] }); // a branch says more
  same({ anyOf: [{ const: 'a', type: 'string' }] }); // one branch
  same({ type: 'string', anyOf: [{ const: 'a' }, { const: 'b' }] }); // the node has a type of its own
  same({ anyOf: [{ const: 'a', type: 'number' }, { const: 'b', type: 'number' }] }); // a constant that is not of the type: never valid, left as written
});

test('additionalProperties: false goes from an object that lists its properties, at the root and below, and from nowhere else', () => {
  const closed = Type.Object({ path: Type.String(), options: Type.Optional(Type.Object({ deep: Type.Boolean() }, { additionalProperties: false })) }, { additionalProperties: false });
  assert.deepEqual(slimSchema(JSON.parse(JSON.stringify(closed))), {
    type: 'object', properties: { path: { type: 'string' }, options: { type: 'object', properties: { deep: { type: 'boolean' } }, required: ['deep'] } }, required: ['path'],
  });
  // `true`, a schema, and an open object are left alone.
  const open = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: true };
  assert.deepEqual(slimSchema(open), open);
  const typed = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: { type: 'number' } };
  assert.deepEqual(slimSchema(typed), typed);
  // An object with no properties closed to everything: "takes no arguments" stays said.
  const empty = { type: 'object', properties: {}, additionalProperties: false };
  assert.deepEqual(slimSchema(empty), empty);
  const none = { type: 'object', additionalProperties: false };
  assert.deepEqual(slimSchema(none), none);
  const pattern = { type: 'object', properties: { a: { type: 'string' } }, patternProperties: { '^x-': { type: 'string' } }, additionalProperties: false };
  assert.deepEqual(slimSchema(pattern), pattern);
});

test('additionalProperties: false stays inside a branch, a negation or a condition, where it decides which schema matches', () => {
  const one = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false };
  const two = { type: 'object', properties: { b: { type: 'string' } }, additionalProperties: false };
  for (const keyword of ['oneOf', 'anyOf', 'allOf']) {
    const schema = { [keyword]: [one, two] };
    assert.deepEqual(slimSchema(schema), schema, keyword);
  }
  for (const keyword of ['not', 'if', 'then', 'else']) {
    const schema = { type: 'object', properties: { a: { type: 'string' } }, [keyword]: one };
    assert.deepEqual(slimSchema(schema), schema, keyword);
  }
  // Also deeper inside such a branch.
  const deep = { oneOf: [{ type: 'object', properties: { x: one } }, two] };
  assert.deepEqual(slimSchema(deep), deep);
  // But a constant list is the same set of values wherever it is.
  assert.deepEqual(slimSchema({ oneOf: [{ type: 'object', properties: { k: { anyOf: [{ const: 'a' }, { const: 'b' }] } } }, two] }),
    { oneOf: [{ type: 'object', properties: { k: { enum: ['a', 'b'] } } }, two] });
});

test('values a schema holds as data (default, const, enum, examples) and the names of properties are never read as schema', () => {
  const schema = {
    type: 'object',
    properties: { additionalProperties: { type: 'string', default: { additionalProperties: false, anyOf: [{ const: 1 }, { const: 2 }] } }, anyOf: { type: 'string', enum: ['a'] } },
    examples: [{ additionalProperties: false }],
  };
  assert.deepEqual(slimSchema(schema), schema);
});

test('the input is not changed, and what is not a schema comes back as it is', () => {
  const schema = { type: 'object', properties: { a: { anyOf: [{ const: 'x' }, { const: 'y' }] } }, additionalProperties: false };
  const before = JSON.stringify(schema);
  slimSchema(schema);
  assert.equal(JSON.stringify(schema), before);
  for (const value of [undefined, null, true, 7, 'text']) assert.equal(slimSchema(value), value);
  assert.deepEqual(slimSchema({}), {});
});

test('a closed object stays closed where it can decide which schema matches: inside $defs, and next to allOf, $ref or unevaluatedProperties', () => {
  const closed = (extra: Record<string, unknown> = {}) => ({ type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false, ...extra });
  const defs = { type: 'object', properties: { x: { oneOf: [{ $ref: '#/$defs/A' }, { $ref: '#/$defs/B' }] } }, $defs: { A: closed(), B: closed() } };
  assert.deepEqual(slimSchema(defs), defs, 'a definition can be a branch through $ref');
  for (const sibling of [{ allOf: [{ properties: { b: { type: 'number' } } }] }, { $ref: '#/$defs/A' }, { unevaluatedProperties: false }]) {
    const node = closed(sibling);
    assert.equal((slimSchema(node) as Record<string, unknown>).additionalProperties, false, `kept next to ${Object.keys(sibling)[0]}`);
  }
});
