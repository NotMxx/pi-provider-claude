// Text and schemas that every request carries, made smaller without changing what the model is told. Claude Code sends pi's tools and
// system prompt with every request, so each byte here is paid on every round.
//
// Nothing here renames a tool, removes a parameter or reorders anything, and each rule applies only when the text or schema has exactly
// the shape it was written for; otherwise the input is returned as it is.

/**
 * The prompt without its `<tools>` section: the list of `- name: snippet` lines pi (and Gentle Shell) put in the system prompt, which the
 * request's own tool list says again with the full description of each tool. Removed only when the section is the list as pi writes it
 * (`<tools>`, one `- name: text` line per tool, a blank line, "Additional tools may be available.", `</tools>`, between two blank lines or
 * the end) and every name in it is one of `names`, so no tool is mentioned in the prompt that the model is not given.
 */
export function withoutToolList(prompt: string, names: readonly string[]): string {
  const section = /\n\n<tools>\n((?:- [^\n]+\n)+)\nAdditional tools may be available\.\n<\/tools>(?=\n\n|$)/g;
  const found = [...prompt.matchAll(section)];
  if (found.length !== 1) return prompt;
  const listed = found[0]![1]!.trimEnd().split('\n').map((line) => /^- ([^:\s]+): /.exec(line)?.[1]);
  if (!listed.every((name) => name !== undefined && names.includes(name))) return prompt;
  return prompt.replace(section, '');
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Keywords whose value is a map of schemas, a list of schemas, and one schema; each is a place the walk below goes into. */
const MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];
const LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];
const SINGLE = ['items', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'contains', 'propertyNames', 'not', 'if', 'then', 'else'];
/** Where a schema's meaning depends on the schemas around it (a branch that must fail, or the only one that matches): nothing is dropped inside. */
// `$defs` and `definitions` are in it too: a definition can be a branch through `$ref`. The keywords left out (`properties`, `items` and the
// like) hold a schema that is checked on its own part of the value, where closing it decides nothing else.
const CONTEXT = new Set(['anyOf', 'oneOf', 'allOf', 'not', 'if', 'then', 'else', 'contains', 'dependentSchemas', '$defs', 'definitions']);
/** Keywords next to which a closed object still decides what matches (they add properties of their own, or check what is left). */
const BESIDE = ['patternProperties', 'allOf', 'anyOf', 'oneOf', '$ref', 'unevaluatedProperties', 'dependentSchemas', 'if'];

/** `{ anyOf: [{ const: 'a', type: 'string' }, { const: 'b', type: 'string' }] }` as `{ type: 'string', enum: ['a', 'b'] }`: the same set of values, shorter. */
function collapseConsts(node: Json): Json {
  const branches = node.anyOf;
  if (!Array.isArray(branches) || branches.length < 2) return node;
  if ('enum' in node || 'const' in node || 'type' in node) return node;
  const values: unknown[] = [];
  let type: unknown;
  for (const [i, branch] of branches.entries()) {
    if (!isObject(branch) || !('const' in branch) || Object.keys(branch).some((k) => k !== 'const' && k !== 'type')) return node;
    if (i === 0) type = branch.type;
    else if (branch.type !== type) return node;
    if (type !== undefined && !(typeof branch.const === type || (type === 'integer' && Number.isInteger(branch.const)))) return node;
    values.push(branch.const);
  }
  const { anyOf: _, ...rest } = node;
  return { ...rest, ...(type !== undefined ? { type } : {}), enum: values };
}

/**
 * A tool's input schema without what only repeats or closes it, where that cannot change which schema matches: `anyOf` of `const` branches
 * becomes `enum` (the same set of values), and `additionalProperties: false` goes from an object that lists some `properties` (and no
 * `patternProperties`), outside every branch, `not`, `if` and the like, where it would decide which schema matches. pi checks a call's
 * arguments against the schema it was given, not this copy, so what a tool accepts is the same; only the model's copy is shorter.
 */
export function slimSchema(schema: unknown, closed = true): unknown {
  if (Array.isArray(schema)) return schema.map((item) => slimSchema(item, closed));
  if (!isObject(schema)) return schema;
  let node: Json = { ...schema };
  for (const key of MAPS) {
    const value = node[key];
    if (isObject(value)) node[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, slimSchema(child, closed && !CONTEXT.has(key))]));
  }
  for (const key of LISTS) {
    const value = node[key];
    if (Array.isArray(value)) node[key] = value.map((child) => slimSchema(child, closed && !CONTEXT.has(key)));
  }
  for (const key of SINGLE) {
    const value = node[key];
    if (isObject(value) || (key === 'items' && Array.isArray(value))) node[key] = slimSchema(value, closed && !CONTEXT.has(key));
  }
  if (closed && node.additionalProperties === false && isObject(node.properties) && Object.keys(node.properties).length > 0 && !BESIDE.some((key) => key in node)) delete node.additionalProperties;
  node = collapseConsts(node);
  return node;
}
