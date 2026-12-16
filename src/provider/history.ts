// pi's transcript in the shape Claude Code keeps its own sessions in: Anthropic messages, one per line, chained by
// uuid. A new `claude` process resumes from such a file, so it sees real tool_use and tool_result blocks rather than a
// text summary.
//
// Thinking: pi keeps `thinkingSignature` on the
// thinking blocks this provider streams, so a thinking block goes back in with its signature when the process that
// resumes thinks and runs the model that wrote it, as pi-ai's own Anthropic provider does: a signature is valid only for
// the model that produced it, and a process without thinking takes none. Anthropic requires the thinking of an
// unfinished tool-use turn when thinking is on, so a cold resume mid-tool now keeps it.
import { randomUUID } from 'node:crypto';
import * as piAi from '@earendil-works/pi-ai';
import { CLAUDE_CODE_VERSION, PROVIDER_ID } from '../env.ts';

/** Claude Code names an MCP tool `mcp__<server>__<tool>`; the bridge's server is `pi`. */
export const TOOL_PREFIX = 'mcp__pi__';

// The parts of pi-ai's messages this provider reads (pi-ai's `Message`, read defensively).
export type TextPart = { type: 'text'; text: string };
export type ImagePart = { type: 'image'; data: string; mimeType: string };
export type ThinkingPart = { type: 'thinking'; thinking: string; thinkingSignature?: string; redacted?: boolean };
export type ToolCallPart = { type: 'toolCall'; id: string; name: string; arguments: unknown };
export type AssistantPart = TextPart | ThinkingPart | ToolCallPart;
export type Message =
  | { role: 'system'; content?: unknown; sections?: Record<string, string | null> }
  | { role: 'user'; content: string | Array<TextPart | ImagePart> }
  | { role: 'assistant'; content: AssistantPart[]; stopReason?: string; provider?: string; model?: string; responseId?: string }
  | { role: 'toolResult'; toolCallId: string; content: string | Array<TextPart | ImagePart>; isError?: boolean };

type Block = Record<string, unknown>;
export type AnthropicMessage = { role: 'user' | 'assistant'; content: Block[] };

/**
 * Anthropic accepts tool ids made of letters, digits, `_` and `-`, up to 64 characters; other providers' ids are mapped the
 * same way every time (as pi-ai's `normalizeToolCallId` does: replace, then cut), so a call and its result still pair.
 */
export const toolId = (id: string) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

/** An answer that failed or was aborted is not part of the conversation Claude continues. */
const failed = (m: Message) => m.role === 'assistant' && (m.stopReason === 'error' || m.stopReason === 'aborted');

const list = <T>(v: unknown): T[] => (Array.isArray(v) ? v : []);

export function userBlocks(content: unknown): Block[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return list<any>(content).flatMap((c): Block[] => c?.type === 'text' ? [{ type: 'text', text: String(c.text) }]
    : c?.type === 'image' ? [{ type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } }] : []);
}

export interface HistoryOptions {
  /** The model of a process that thinks; its own signed thinking blocks go back in. Undefined: no thinking. */
  thinkingModel?: string;
}

function assistantBlocks(m: Extract<Message, { role: 'assistant' }>, options: HistoryOptions): Block[] {
  const keepThinking = options.thinkingModel !== undefined && m.provider === PROVIDER_ID && m.model === options.thinkingModel;
  return list<AssistantPart>(m.content).flatMap((c): Block[] => {
    if (c?.type === 'text') return c.text ? [{ type: 'text', text: c.text }] : [];
    if (c?.type === 'toolCall') return [{ type: 'tool_use', id: toolId(c.id), name: TOOL_PREFIX + c.name, input: c.arguments ?? {} }];
    if (c?.type === 'thinking' && keepThinking && c.thinkingSignature) {
      return [c.redacted ? { type: 'redacted_thinking', data: c.thinkingSignature } : { type: 'thinking', thinking: c.thinking, signature: c.thinkingSignature }];
    }
    return [];
  });
}

/**
 * Converts pi's messages to alternating Anthropic messages; system messages are carried by the system prompt instead.
 * `ids` has, for each message, the Anthropic `responseId` of the pi answer it came from (the first one of a merged run),
 * or undefined: what `sessionFile` writes as the message's id.
 */
export function toAnthropicWithIds(messages: Message[], options: HistoryOptions = {}): { messages: AnthropicMessage[]; ids: Array<string | undefined> } {
  const out: AnthropicMessage[] = [];
  const ids: Array<string | undefined> = [];
  const push = (role: 'user' | 'assistant', blocks: Block[], id?: string) => {
    if (!blocks.length) return;
    const last = out.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else { out.push({ role, content: blocks }); ids.push(id); }
  };
  for (const m of messages) {
    if (m?.role === 'user') push('user', userBlocks(m.content));
    else if (m?.role === 'toolResult') {
      // As Claude Code sends a result (its key order, `is_error` only when it is one), so a resumed request reads the same
      // as a warm one.
      push('user', [{ tool_use_id: toolId(m.toolCallId), type: 'tool_result', content: userBlocks(m.content), ...(m.isError === true ? { is_error: true } : {}) }]);
    } else if (m?.role === 'assistant' && !failed(m)) push('assistant', assistantBlocks(m, options), typeof m.responseId === 'string' && m.responseId ? m.responseId : undefined);
  }
  return { messages: out, ids };
}

/**
 * What goes in live to a process that resumes the conversation up to an answer that made the tool calls `calls` (ids; none
 * for an answer without): the answers to every one of those calls, then user messages, as one user message in order, as the
 * warm path delivers them. `rest` is pi's conversation after the answer; undefined when it holds anything else (another answer
 * or results for calls the answer did not make, or a call left without its result, which Claude Code would invent one for),
 * or nothing. A failed or aborted answer is not part of the conversation and is skipped.
 */
export function liveInput(rest: Message[], calls: string[]): Block[] | undefined {
  const lead = rest.findIndex((m) => m?.role !== 'toolResult');
  const results = (lead < 0 ? rest : rest.slice(0, lead)).map((m) => toolId((m as Extract<Message, { role: 'toolResult' }>).toolCallId));
  if (new Set(results).size !== results.length || results.length !== calls.length || !calls.every((id) => results.includes(id))) return undefined;
  if (!(lead < 0 ? [] : rest.slice(lead)).every((m) => m?.role === 'user' || (m?.role === 'assistant' && failed(m)))) return undefined;
  return toAnthropic(rest)[0]?.content;
}

/** Converts pi's messages to alternating Anthropic messages; system messages are carried by the system prompt instead. */
export const toAnthropic = (messages: Message[], options: HistoryOptions = {}): AnthropicMessage[] => toAnthropicWithIds(messages, options).messages;

/**
 * Claude Code's own context for a conversation (its environment, model, account and date notes), as entries of its
 * session file, and where it goes: after the first `after` messages.
 */
export type SessionContext = { after: number; entries: Array<Record<string, unknown>> };

/**
 * A Claude Code session file holding `messages`, for `claude --resume <path>`. Claude Code adds its context to the first
 * message of a process, and a resumed session that has none gets it after its newest message; `context` puts back the
 * context an earlier process added, where it added it, so the conversation starts the same and the prompt cache is read.
 * An answer is written with its real Anthropic response id when `ids` has one (`toAnthropicWithIds`), so the API's own
 * diagnostics can name it, and `msg_pi_<index>` otherwise or when an id was already used.
 */
export function sessionFile(messages: AnthropicMessage[], cwd: string, model: string, context?: SessionContext, ids: Array<string | undefined> = []): string {
  const sessionId = randomUUID();
  const used = new Set<string>();
  const idOf = (i: number) => {
    const id = ids[i];
    if (id === undefined || used.has(id)) return `msg_pi_${i}`;
    used.add(id);
    return id;
  };
  let parentUuid: string | null = null;
  const chain = (entry: Record<string, unknown>) => {
    const uuid = randomUUID();
    const line = JSON.stringify({ ...entry, parentUuid, isSidechain: false, userType: 'external', cwd, sessionId, version: CLAUDE_CODE_VERSION, uuid });
    parentUuid = uuid;
    return line;
  };
  const notes = (i: number) => (context?.after === i ? context.entries.map(chain) : []);
  return [...notes(0), ...messages.flatMap((message, i) => [chain({
    type: message.role, timestamp: new Date(0).toISOString(),
    message: message.role === 'user' ? message : {
      id: idOf(i), type: 'message', role: 'assistant', model, content: message.content,
      stop_reason: message.content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  }), ...notes(i + 1)])].join('\n') + '\n';
}

/** JSON with object keys sorted, so two equal objects compare equal whatever their key order. */
export const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

/**
 * What a message says, without what pi adds around it (timestamps, usage, signatures). An answer is read as a run of
 * blocks: consecutive text or thinking makes one block, and empty ones are none. Two transcripts with the same
 * fingerprints are the same conversation, so a warm process that has seen one can continue the other.
 */
export function fingerprint(m: Message): string {
  if (m?.role === 'user') return canonical(['u', m.content]);
  if (m?.role === 'toolResult') return canonical(['r', m.toolCallId, m.content, m.isError === true]);
  if (m?.role === 'assistant') {
    const parts: unknown[][] = [];
    for (const c of list<any>(m.content)) {
      if (c?.type === 'toolCall') { parts.push(['c', c.id, c.name, c.arguments ?? {}]); continue; }
      const kind = c?.type === 'text' ? 't' : c?.type === 'thinking' ? 'k' : undefined;
      const text = String((kind === 't' ? c.text : c?.thinking) ?? '');
      if (!kind || !text) continue;
      const last = parts.at(-1);
      if (last?.[0] === kind) last[1] = String(last[1]) + text;
      else parts.push([kind, text]);
    }
    return canonical(['a', failed(m) ? 'failed' : '', parts]);
  }
  return canonical(['s', (m as { content?: unknown })?.content]);
}

/** What a system message says to the model (its text and sections); its tool changes reach Claude Code on their own. */
export const systemKey = (m: Message): string =>
  canonical(['s', (m as { content?: unknown }).content ?? '', (m as { sections?: unknown }).sections ?? {}]);

/**
 * A later system message as pi-ai renders it for a model that takes system messages mid-conversation: its instructions,
 * then each section it replaces or removes, named. pi-ai's own `renderSystemMessageUpdate` does it, so the framing follows
 * the running pi. A malformed message (no or null content, a text block without text, a section that is neither text nor
 * null) throws in pi-ai, so only what is renderable goes in and a bad message never fails a turn.
 */
function renderSystemUpdate(m: Message): string {
  const { content, sections } = m as { content?: unknown; sections?: unknown };
  const blocks = list<any>(content).filter((c) => c?.type === 'text' && typeof c.text === 'string');
  const rendered: Record<string, string | null> = {};
  if (sections && typeof sections === 'object' && !Array.isArray(sections)) {
    for (const [name, value] of Object.entries(sections)) if (value === null || typeof value === 'string') rendered[name] = value;
  }
  return piAi.renderSystemMessageUpdate({ role: 'system', content: typeof content === 'string' ? content : blocks, sections: rendered, timestamp: 0 } as any);
}

/**
 * Later system messages as one `<system-reminder>` block, the way Claude Code itself brings changing context into a
 * conversation whose system prompt stays fixed; empty when they say nothing (tool changes only).
 */
export function systemReminder(messages: Message[]): string {
  const text = messages.map(renderSystemUpdate).filter((t) => t.length > 0).join('\n\n');
  return text ? `<system-reminder>\n${text}\n</system-reminder>` : '';
}
