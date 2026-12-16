// The one scenario every project runs, and the scripted answers that drive it. The conversation: a first prompt that makes the
// model call pi's `read` twice in one answer (a parallel tool call), the tool results and the final answer, a follow-up prompt,
// then pi is closed and started again on the same session and one more prompt is sent. Short and long differ only in the size
// of the text: the prompts, the two files the tools read and the answers.
import type { Captured, Reply } from '../test/conformance/mock-api.ts';

export const SIZES = ['short', 'long'] as const;
export type Size = (typeof SIZES)[number];

export const FILE_NAMES = ['notes-a.txt', 'notes-b.txt'] as const;

/** Deterministic filler text of about `bytes` bytes: numbered lines of a fixed word list, the same on every run. */
export function filler(seed: string, bytes: number): string {
  const words = ['harbor', 'lantern', 'meadow', 'copper', 'orchard', 'signal', 'ribbon', 'granite', 'compass', 'willow', 'ember', 'thistle'];
  const lines: string[] = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const line = `${seed} ${String(i).padStart(5, '0')}: ${[0, 1, 2, 3, 4, 5, 6].map((k) => words[(i * 7 + k * 5 + seed.length) % words.length]).join(' ')}`;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join('\n');
}

const BYTES: Record<Size, { prompt: number; file: number; answer: number }> = {
  short: { prompt: 0, file: 300, answer: 40 },
  long: { prompt: 3000, file: 40_000, answer: 2000 },
};

/** The files the tools read, by name. */
export function files(size: Size): Record<string, string> {
  return Object.fromEntries(FILE_NAMES.map((name) => [name, filler(name, BYTES[size].file)]));
}

export const MARKERS = ['[bench-1]', '[bench-2]', '[bench-3]'] as const;

/** The three prompts, each with its marker, which the scripted API reads to choose its answer. */
export function prompts(size: Size): [string, string, string] {
  const pad = (seed: string) => (BYTES[size].prompt ? `\n\nBackground, which does not need an answer:\n${filler(seed, BYTES[size].prompt)}` : '');
  return [
    `${MARKERS[0]} Read ${FILE_NAMES[0]} and ${FILE_NAMES[1]} and tell me what they have in common.${pad('background-one')}`,
    `${MARKERS[1]} Thanks. Which of the two is longer?${pad('background-two')}`,
    `${MARKERS[2]} We restarted. Summarize what we covered.${pad('background-three')}`,
  ];
}

const answerText = (size: Size, label: string) => `${label}. ${BYTES[size].answer ? filler(label, BYTES[size].answer) : 'Done.'}`;

/** The last user message of a request, as text: what the model was just told. */
export function lastUserText(body: any): string {
  const last = [...(body.messages ?? [])].reverse().find((m: any) => m.role === 'user');
  return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
}

const hasToolResult = (body: any): boolean => {
  const last = [...(body.messages ?? [])].reverse().find((m: any) => m.role === 'user');
  return Array.isArray(last?.content) && last.content.some((block: any) => block?.type === 'tool_result');
};

/** The name under which the request offers pi's `read` tool (`read`, `mcp__pi__read`, `mcp__custom-tools__read`...), if it does. */
export function readToolName(body: any): string | undefined {
  return (body.tools ?? []).map((t: any) => String(t?.name)).find((name: string) => name === 'read' || name.endsWith('__read'));
}

/**
 * The scripted API's answer to one request: the first prompt gets two `read` calls in one answer, the tool results get a
 * final answer, and every other request, a plain answer. A request that does not offer the `read` tool (a title, a quota
 * check) is answered "OK" and is not part of the conversation.
 */
export function replyFor(size: Size, request: Captured): Reply {
  const name = readToolName(request.body);
  if (!name) return { blocks: [{ type: 'text', text: 'OK' }] };
  if (hasToolResult(request.body)) return { blocks: [{ type: 'text', text: answerText(size, 'Both files read') }] };
  const text = lastUserText(request.body);
  if (text.includes(MARKERS[0]) && !text.includes('tool_result')) {
    const id = (n: number) => `toolu_bench_${n}`;
    return { blocks: FILE_NAMES.map((file, n) => ({ type: 'tool_use' as const, id: id(n + 1), name, input: { path: file } })) };
  }
  const label = text.includes(MARKERS[2]) ? 'Summary after the restart' : 'The second is longer';
  return { blocks: [{ type: 'text', text: answerText(size, label) }] };
}
