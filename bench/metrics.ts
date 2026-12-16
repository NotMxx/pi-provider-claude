// The benchmark's metric calculations, pure and offline: they take the requests the scripted API recorded and return numbers.
// A request body is read in the order the prompt cache reads it (tools, then system prompt, then messages), without the
// `cache_control` markers that move from turn to turn without changing what is cached.
import { uncached } from '../test/conformance/mock-api.ts';

/** The parts of an Anthropic Messages request the metrics read. */
export interface RequestBody {
  model?: string;
  max_tokens?: number;
  thinking?: unknown;
  tools?: unknown[];
  system?: unknown;
  messages?: unknown[];
}

const json = (value: unknown): string => JSON.stringify(value ?? null);

/**
 * The request as the cache reads it, one text: the model and thinking setting, the tools, the system prompt and every
 * message, each as compact JSON on a line of its own, `cache_control` removed.
 */
export function cacheOrder(body: RequestBody): string {
  const clean = uncached(body) as RequestBody;
  return [json({ model: clean.model, thinking: clean.thinking }), json(clean.tools ?? []), json(clean.system), ...(clean.messages ?? []).map(json)].join('\n');
}

/** Where a request's bytes (in cache order) go: the tools, the system prompt and the messages, and how many tools there are. */
export function partBytes(body: RequestBody): { tools: number; toolCount: number; system: number; messages: number } {
  const clean = uncached(body) as RequestBody;
  return {
    tools: byteLength(json(clean.tools ?? [])), toolCount: clean.tools?.length ?? 0, system: byteLength(json(clean.system)),
    messages: (clean.messages ?? []).reduce((sum: number, m) => sum + byteLength(json(m)) + 1, 0),
  };
}

/** Bytes of a text as UTF-8. */
export const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/** How many leading bytes the two texts share (as UTF-8; the prefix may end inside a multi-byte character). */
export function commonPrefixBytes(a: string, b: string): number {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  const limit = Math.min(x.length, y.length);
  let i = 0;
  while (i < limit && x[i] === y[i]) i++;
  return i;
}

export interface Repeat {
  /** Bytes at the start of the later request that the earlier one also starts with. */
  prefixBytes: number;
  /** The later request's size in the same order, in bytes. */
  laterBytes: number;
  /** `prefixBytes / laterBytes`: the share of the later request that repeats the one before (0 to 1). */
  share: number;
  /** Whether the later request starts with the whole earlier one (nothing before its end was rewritten). */
  extendsWhole: boolean;
  /** Where the two first differ when they do: `model/thinking`, `tools`, `system` or `message N` (1 is the first message). */
  divergedAt: string | null;
}

/** The part of a request's cache order (see `cacheOrder`) that holds the byte at `offset`. */
function partAt(order: string, offset: number): string {
  let start = 0;
  const parts = order.split('\n');
  for (let i = 0; i < parts.length; i++) {
    const end = start + byteLength(parts[i]!) + 1;
    if (offset < end) return i === 0 ? 'model/thinking' : i === 1 ? 'tools' : i === 2 ? 'system' : `message ${i - 2}`;
    start = end;
  }
  return 'end';
}

/** What `later` repeats of `earlier` from its start. */
export function repeatOf(earlier: RequestBody, later: RequestBody): Repeat {
  const a = cacheOrder(earlier);
  const b = cacheOrder(later);
  const prefixBytes = commonPrefixBytes(a, b);
  const laterBytes = byteLength(b);
  // Every part is complete JSON, so the later request carries the whole earlier one exactly when the earlier text is the start of it.
  const extendsWhole = b.startsWith(a);
  return { prefixBytes, laterBytes, share: laterBytes === 0 ? 0 : prefixBytes / laterBytes, extendsWhole, divergedAt: extendsWhole ? null : partAt(a, prefixBytes) };
}

/**
 * Whether a request belongs to the conversation: it carries tools (the harness's own) and asks for more than a probe's
 * few tokens. Titles, quota checks and the like are the other requests: they carry no tools, or ask for a handful of tokens.
 */
export function isConversation(body: RequestBody): boolean {
  return (body.tools?.length ?? 0) > 0 && (body.max_tokens ?? Infinity) > 16;
}

/** The median of a list of numbers (the mean of the two middle ones for an even count); NaN for none. */
export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((p, q) => p - q);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface Summary {
  n: number;
  median: number;
  min: number;
  max: number;
}

/** The median and spread (smallest and largest) of repeated measurements. */
export function summarize(values: number[]): Summary {
  if (values.length === 0) return { n: 0, median: NaN, min: NaN, max: NaN };
  return { n: values.length, median: median(values), min: Math.min(...values), max: Math.max(...values) };
}

/**
 * The `claude` command lines a wrapper logged (the flag names of each, one per process): which of them started a
 * conversation process and which only asked something (its version, the sign-in).
 */
export function countProcesses(lines: string[]): { sessions: number; probes: number } {
  let sessions = 0;
  let probes = 0;
  for (const line of lines) {
    const words = line.trim().split(/\s+/).filter(Boolean);
    const probe = words.length === 0 || words.every((w) => PROBE_WORDS.has(w));
    if (probe) probes++; else sessions++;
  }
  return { sessions, probes };
}

const PROBE_WORDS = new Set(['--version', '-v', '-V', '--help', '-h', 'auth', 'status', 'doctor', 'mcp', 'config', 'update', 'plugin', 'install', '--json']);

/** Replaces every absolute path in `text` (Unix and Windows drive paths) with `<path>`, so published numbers name no machine. */
export function scrubPaths(text: string): string {
  return text.replace(/(?:[A-Za-z]:\\|\/)(?:[\w.@%+~-]+[\\/])+[\w.@%+~-]*/g, '<path>');
}

/** The first absolute path left in a published text, if any. */
export function findPath(text: string): string | undefined {
  return /(?:^|[\s"'(=:])((?:\/(?:tmp|home|root|Users|var|usr|opt|etc|run|mnt)\b|[A-Za-z]:\\)[^\s"']*)/.exec(text)?.[1];
}
