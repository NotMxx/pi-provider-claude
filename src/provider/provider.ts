// The owner's Claude subscription as pi's `streamSimple`. To pi it is a model like any other: text, thinking and tool
// calls as pi-ai's events, usage and a stop reason in the final message. Underneath, each conversation is a warm
// `claude` process (see claude-process.ts); a tool call Claude makes is handed to pi's own agent loop, and its result,
// which arrives with the next `streamSimple`, goes back into the same process, so the prompt cache keeps working turn
// after turn. Model, effort and tools change inside the warm process; only a new leading system prompt, thinking
// switched on or off, a new output limit or the Claude Code context switch needs a new one.
//
// A new process for a conversation that has tools resumes Claude Code's own transcript of it when one is kept (see
// context.ts): `--resume <session> --fork-session --resume-session-at <last answer pi's history shares with it>`, and only
// what comes after that answer goes in live, so its first request starts with the last request of the process before it and
// the prompt cache is read. Without a usable transcript (none kept, a history that left it, thinking switched, a resume
// Claude Code refuses; a model switch resumes natively) the conversation goes in as a rebuilt session file, as it did before.
//
// One turn can hold several requests that pi did not make: Claude Code asks again by itself after an empty reply from the API
// (a nudge it adds to the conversation), and goes on to a new response after calls it answered itself (to a tool pi does not
// have). pi gets the last response of the turn as the turn's one answer: nothing of an empty response, and none of the calls Claude
// Code answered itself, with the usage of every request. Claude Code's own state keeps those requests, and a process that goes on
// (warm, or resumed natively) sends them again as they were, so the prompt cache holds; a session file rebuilt from pi's history
// cannot have them, so its first request differs once from the one before it.
// A turn whose last response shows nothing (no text or tool call, thinking alone included, its retry too) ends as an error, and one
// turn follows Claude Code going on by itself at most `MAX_FOLLOW_UPS` times.
//
// A process started before a `/claude-logout` is never continued after it (`logged-out`): the next turn retires it and goes
// through the sign-in check; one that is streaming finishes.
//
// The system prompt is the start of every request, so a warm process keeps the one it started with. A change pi makes
// later in the conversation (a system message adding instructions, or replacing or removing a named section) goes in
// with the next user input as one `<system-reminder>` block, as Claude Code itself brings in changing context, so the
// cached prefix stays valid. The reminders one process takes stay within the larger of `maxReminderChars` and the size of the
// conversation a new process would rewrite (a reminder costs its own size once; the new process rewrites the whole
// conversation under the new prompt); past that, a new process starts from the whole current prompt.
// A new process that resumes natively starts with the prompt the process before it had (the saved marks count the system messages it
// started with and was told), and takes the later ones as the same reminder, so the prompt cache is read; the cap counts the reminders
// the earlier processes took, and a prompt that cannot be shown to be the same one (counts missing, other messages) is the current one.
//
// pi-ai's request hooks on a process-backed provider: Claude Code builds and sends the HTTP request itself, so
// `onPayload` is called once per turn with what goes to Claude Code (model, prompt, tools, effort, the resumed history
// and the live input) for inspection only, and a replacement it returns is ignored; `onResponse` does not apply (no
// HTTP response reaches the extension) and is never called; `onProviderStreamEvent` is awaited for every stream-json
// event Claude Code prints, before it is normalized. The abort signal stops the turn, and only the proxy variables of
// `options.env` reach Claude Code (see `claudeEnv`).
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// pi-ai is read as a namespace: a pi that lacks a value must reach the check in pi-check.ts, not fail when this module links.
import * as piAi from '@earendil-works/pi-ai';
import type {
  AssistantMessage, AssistantMessageEventStream, Model, SimpleStreamOptions, TextContent, ThinkingContent, ToolCall, TranscriptContext,
} from '@earendil-works/pi-ai';
import { isNotLoggedIn, NOT_SIGNED_IN } from '../account.ts';
import { claudeEnv, PROVIDER_ID, type DataPaths } from '../env.ts';
import {
  assertNotBlocked, classifiedMessage, declinedMessage, decideExtraUsage, EXTRA_USAGE_REJECTION, limitMessage, billedToExtraUsage, sideTurnMessage,
  type ExtraUsageHooks, type RateLimitInfo,
} from '../billing.ts';
import type { BinaryNote } from '../binary.ts';
import { apiListRates, withListRates, type RatesLookup } from '../cost.ts';
import { reportedUsage } from '../usage.ts';
import { readClaudeSettings, type ClaudeSettings } from '../settings.ts';
import { isAlive } from '../process-tree.ts';
import { openTrace, type Trace, type TraceFn } from '../trace.ts';
import { ClaudeProcess, RECORD, removeRecords, removeStaleRecords, type McpTool, type ToolResult } from './claude-process.ts';
import {
  inspectContext, inspectTranscript, keepContext, keepTranscript, keptSystem, loggedOutSince, markOf, notesOf, pruneContext, pruneTranscripts, restoreTranscript, RollingDigest, touchContext,
  type Mark, type NativeMiss, type SystemMiss,
} from './context.ts';
import {
  apiFailure, BILLING_WAIT_MS, CacheWatch, checkpoints, classifyFailure, endedBy, failure, impliedSignal, PLATEAU_STREAK, phaseTimes, reasoned, rssKb, toolUseAccounting,
  type BillingEnd, type Drift, type Failure, type Phases, type Stage, type ToolUseAccounting,
} from './observe.ts';
import { slimSchema, withoutToolList } from './lighten.ts';
import { TOOL_PREFIX, fingerprint, liveInput, sessionFile, systemKey, systemReminder, toAnthropic, toAnthropicWithIds, toolId, type Message } from './history.ts';

export { ASK_QUESTION, EXTRA_USAGE_WARNING, type ExtraUsageHooks } from '../billing.ts';

/**
 * How long a warm process with nothing to do lives by default: 55 minutes, inside the 1-hour lifetime of the prompt cache.
 * Idle compaction (src/idle-compaction.ts) fires a few minutes before it, while the process and the cache are still there.
 */
export const WARM_IDLE_MS = 55 * 60_000;

export interface ServiceOptions {
  paths: DataPaths;
  /**
   * The pinned binary's path; it throws, with what the owner should do, when the binary cannot be used. It is given a callback for
   * the events the diagnostic trace records about the binary (see `BinaryOptions.note`) when the trace is on for the turn.
   */
  binary: (note?: BinaryNote) => Promise<string>;
  /** The extension's settings, read again for every turn (default: the settings file in `paths.data`). */
  settings?: () => ClaudeSettings;
  /** At most this many warm processes; the least recently used one is closed first (default 4: a parked Claude Code process holds about 135 MB). */
  maxProcesses?: number;
  /**
   * A warm process with nothing to do is closed after this long (default `WARM_IDLE_MS`, 55 minutes, inside the 1-hour
   * lifetime of the prompt cache: a conversation picked up within it still reads the cache from the same process).
   */
  idleMs?: number;
  /**
   * The same for a process started with no tools, a one-shot call such as a reviewer or a compaction (default 30
   * seconds). A full pool evicts these first, so they never push out a conversation's warm process.
   */
  oneShotIdleMs?: number;
  /** How the owner is warned about, and asked to accept, a turn billed to Extra Usage (see `ExtraUsageHooks`). */
  extraUsage?: ExtraUsageHooks;
  /** Given every rate-limit report Claude Code sends during a turn (the plan's usage windows; see usage.ts). */
  onRateLimit?: (info: RateLimitInfo, model?: string) => void;
  /** The price lookup of the API-equivalent cost (default `apiListRates`, pi-ai's catalog); tests replace it. */
  rates?: RatesLookup;
  /** Told why, each time a turn with the API-equivalent cost on could not be priced because the catalog could not be read. */
  onCostUnpriced?: (reason: string) => void;
  /**
   * The most characters of `<system-reminder>` blocks one warm process is sent for system prompt changes, unless the
   * conversation a new process would rewrite is larger: then that size is the limit. Past it, a new process starts with the
   * whole current prompt as its baseline (default 32,000).
   */
  maxReminderChars?: number;
  /** The diagnostic trace to write to (default: one opened for this service). The extension shares one with its other writers. */
  trace?: Trace;
}

/**
 * A tool call's arguments from Claude's JSON text: an object is kept, empty text is `{}`, and anything else is `{}`
 * with the reason. pi-ai has `parseToolCallArguments` for this, but pi 1.2.0 does not give it to extensions.
 */
export function toolArguments(json: string | undefined): { arguments: ToolCall['arguments']; argumentsError?: string } {
  if (!json?.trim()) return { arguments: {} };
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Tool arguments must be a JSON object');
    return { arguments: parsed as ToolCall['arguments'] };
  } catch (error) {
    return { arguments: {}, argumentsError: error instanceof SyntaxError ? `Tool arguments are not valid JSON: ${error.message}` : (error as Error).message };
  }
}

/** The last answer the service served to a pi session's conversation (with tools), as pi keeps it: its model and identity. */
export interface ConversationEnd {
  model: { provider: string; id: string };
  /** The `timestamp` and `responseId` of the answer, which pi stores as they are. */
  timestamp: number;
  responseId?: string;
}

/** Why `continueConversation` gave no summary. */
export type ContinuationFailure = 'no-context' | 'model-changed' | 'tool-call' | 'error' | 'empty' | 'aborted' | 'extra-usage';

export class ContinuationError extends Error {
  readonly reason: ContinuationFailure;
  constructor(reason: ContinuationFailure, message: string = reason) {
    super(message);
    this.name = 'ContinuationError';
    this.reason = reason;
  }
}

export interface Continuation {
  /** What the model answered: the text of its message. */
  text: string;
  /** The whole answer, with its usage. */
  message: AssistantMessage;
}

export interface ClaudeService {
  streamSimple(model: Model<string>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream;
  /** The last answer served to `session`'s conversation, when it ended the turn (no tool call, no error); none otherwise. */
  lastEnd(session: string): ConversationEnd | undefined;
  /**
   * Asks `text` as one more user message of `session`'s conversation, as the request of the last turn plus that message: same
   * model, system prompt, tools, messages, session and options (the output limit and reasoning of that turn: another would
   * start a new process, and its prompt cache), through the normal path, so the warm process continues it, or a new one
   * resumes Claude Code's transcript natively. Nothing of it is recorded as the conversation's last answer. `model`, when
   * given, must be the conversation's. It throws `ContinuationError`: with no recorded conversation, another model, a
   * message that calls a tool (its process, which waits for the result, is closed), an error, an empty or aborted answer.
   */
  continueConversation(session: string, text: string, options?: { model?: { provider: string; id: string }; signal?: AbortSignal }): Promise<Continuation>;
  close(): Promise<void>;
}

/**
 * What a turn ends with when Claude Code exits mid-turn. Its error output goes to a private file in the data folder, not
 * into the message: pi (1.6.0 and later) starts a turn again when the message reads like a transient error ("500",
 * "rate limit", "internal error"...), and that new request would be another one on the plan, unseen by the owner. The
 * message names the file but not its folder, whose path (a home or agent folder named like "503" or "timeout") could
 * read as such an error too.
 */
function exitMessage(code: unknown, stderr: string, data: string, born: number): string {
  const text = stderr.trim();
  // A process started before a /claude-logout keeps nothing afterwards, its error output included (it can quote the conversation).
  if (!text || loggedOutSince(data, born)) return `claude exited with ${code}`;
  const file = join(data, 'claude-stderr.log');
  try {
    mkdirSync(data, { recursive: true, mode: 0o700 });
    writeFileSync(file, stderr, { mode: 0o600 });
    chmodSync(file, 0o600);
    return `claude exited with ${code}; its error output is in claude-stderr.log in the extension's data folder (/claude-status shows the folder)`;
  } catch {
    return `claude exited with ${code}`;
  }
}

/** pi's thinking level as Claude Code's effort, through the model's thinking-level map; none is no thinking. */
function effortOf(model: Model<string>, level?: string): string | undefined {
  if (!model.reasoning || !level || level === 'off') return undefined;
  const mapped = model.thinkingLevelMap?.[level as keyof NonNullable<Model<string>['thinkingLevelMap']>];
  if (typeof mapped === 'string') return mapped;
  return level === 'minimal' ? 'low' : level;
}

/**
 * A pooled process: its settings, the pi session it serves, whether it started with no tools (a one-shot call), the
 * system messages it has been given (its prompt, then those sent as reminders; `systemKey` each) and the characters of
 * reminders sent to it. `overage` is the billing state it last reported: Claude Code reports the state only when it
 * changes, so a process billed to Extra Usage stays so for the next responses until it reports otherwise.
 */
type Pooled = ClaudeProcess & {
  configKey: string; config: Config; session?: string; oneShot: boolean; system: string[]; reminded: number; overage?: boolean;
  /** How many of pi's system messages its system prompt was made from (the first ones of `system`): a native resume starts with that prompt again. */
  spawned: number;
  /** The conversation key its context notes are kept under; `capture`: the conversation they follow, until they are read. */
  contextKey?: string; capture?: string[];
  /** Where pi's conversation stood after each of its answers and the answer's last transcript entry, for the next process to resume from. */
  marks: Mark[];
  /** The digest of what it has seen, kept so each answer's mark feeds only what is new. */
  rolling: RollingDigest;
  /** Why the provider ended it, for the trace; none: it exited on its own. */
  endCause?: string;
  /** When it was started: a `/claude-logout` after that keeps what it holds of the conversation out of the saved files. */
  born: number;
  /** How many turns it was sent a request for, and its resident memory in kilobytes when the extension stopped it (Linux, trace on): both for the trace's `process-end`. */
  served: number;
  rssKb?: number;
};
/** What a process was started with that cannot change inside it, by name (`configKey` is their digest). */
/** The latest percent used (to a tenth) of the plan's 5-hour and weekly windows that Claude Code reported; a window it gave no figure for is absent. */
type PlanPercent = { fiveHourPercent?: number; weekPercent?: number };
/** What a turn learned that its end records in the trace. */
type Reported = { cacheMissReason?: string; entry?: string; priced?: boolean; plan?: PlanPercent };
type Config = { effort: boolean; maxTokens?: number; claudeCodeContext: boolean };

/** The model Claude Code names on the messages it writes itself, with no request to the API. */
const SYNTHETIC_MODEL = '<synthetic>';
/**
 * How many times one turn follows Claude Code going on by itself (it asks the API again after an empty response, or after
 * calls it answered itself). Past it the turn ends with an error instead of waiting for a loop to stop.
 */
export const MAX_FOLLOW_UPS = 8;
/**
 * A side turn (`continueConversation`): not recorded as the conversation's last one; `proc` is the process it ran in.
 * It never asks about Extra Usage (`extraUsage`: it ended because the session had not accepted it in `ask` mode).
 */
type Side = { proc?: Pooled; extraUsage?: boolean };
/** How many sessions' last turns are kept at once; the oldest is forgotten first. */
const MAX_RECORDED = 16;
/** The least time between two parses of a tool call's partial arguments while it streams. */
const ARGUMENT_PARSE_MS = 50;
type SystemState = { messages: Message[]; keys: string[] };
/** The system messages a new process has been told when it starts: their keys, how many its prompt is made of, and the reminder characters it took. */
type Held = { keys: string[]; spawned: number; reminded: number };
type Want = { model: string; effort?: string; tools: McpTool[] };

export function openClaudeService(options: ServiceOptions): ClaudeService {
  const { paths } = options;
  const settings = options.settings ?? (() => readClaudeSettings(paths.data));
  // This pi's session files; another pi on the same data folder keeps its own.
  const runDir = join(paths.runDir, String(process.pid));
  const madeWork = new Set<string>();
  let closed = false;
  let started = false;
  const idleMs = options.idleMs ?? WARM_IDLE_MS;
  const oneShotIdleMs = options.oneShotIdleMs ?? 30_000;
  const maxProcesses = options.maxProcesses ?? 4;
  const maxReminderChars = options.maxReminderChars ?? 32_000;
  /**
   * What a process may be told as reminders over its life: `within(reminded, added)` is whether it can take `added` more
   * characters after `reminded`. What a new process would rewrite in the prompt cache is the conversation as it goes on the
   * wire, measured as the character length of its JSON once converted to Anthropic messages (cheap, deterministic, counted
   * once and only when a reminder passes `maxReminderChars`). The system prompt and the tool list are not part of it: they
   * are the same either way.
   */
  const reminderCap = (conversation: Message[]) => {
    let wire: number | undefined;
    const allowance = () => Math.max(maxReminderChars, wire ??= JSON.stringify(toAnthropic(conversation)).length);
    return { allowance, within: (reminded: number, added: number) => added === 0 || reminded + added <= maxReminderChars || reminded + added <= allowance() };
  };
  const pool = new Set<Pooled>();
  // Processes that were stopped and have not exited yet: their transcripts are kept when they do (a new process waits for that).
  const retiring = new Set<Pooled>();
  // The newest process of each conversation: the only one whose transcript is kept, so an older branch's does not replace it.
  const latest = new Map<string, string>();
  let reap: NodeJS.Timeout | undefined;
  // Per pi session: the context of the last answer served with tools (its messages, that answer included, and the options of
  // its turn), for `continueConversation`. Oldest forgotten first past `MAX_RECORDED`.
  const lastTurns = new Map<string, { model: Model<string>; messages: Message[]; opts: SimpleStreamOptions; end: ConversationEnd }>();
  const trace = options.trace ?? openTrace(paths, settings);
  const noTrace: TraceFn = () => {};
  // The turns of each session whose cache is mostly written (see observe.ts), and the plan usage each session was last told.
  const watch = new CacheWatch();
  const usageSeen = new Map<string, string>();
  // The latest percent used of the 5-hour and the weekly plan window each session was told, which each turn's end records.
  const planSeen = new Map<string, PlanPercent>();
  const idOf = (p: Pooled) => p.sessionId.slice(0, 8);

  /**
   * The turn that just ended is the session's last one when it ended with an answer (no tool call, nothing cut short); its
   * messages and the options it ran with are what a continuation sends again, with the answer itself in them.
   */
  function record(model: Model<string>, context: TranscriptContext, opts: SimpleStreamOptions, output: AssistantMessage) {
    const session = opts.sessionId!;
    lastTurns.delete(session);
    // Only idle compaction reads them: with it off, no conversation is kept.
    if (output.stopReason !== 'stop' || settings().idleCompaction === 'off') return;
    const { reasoning, maxTokens, env } = opts;
    lastTurns.set(session, {
      model, messages: [...context.messages, output as Message],
      opts: { sessionId: session, ...(reasoning !== undefined ? { reasoning } : {}), ...(maxTokens !== undefined ? { maxTokens } : {}), ...(env !== undefined ? { env } : {}) },
      end: { model: { provider: model.provider, id: model.id }, timestamp: output.timestamp, ...(output.responseId !== undefined ? { responseId: output.responseId } : {}) },
    });
    for (const old of lastTurns.keys()) { if (lastTurns.size <= MAX_RECORDED) break; lastTurns.delete(old); }
  }

  /**
   * A side turn that must not ask about Extra Usage: the session has not accepted it in `ask` mode. It ends as failed (reason
   * `extra-usage`) and the session is not marked declined, so the owner is asked at their own next turn.
   */
  function sideStop(side: Side): Error {
    side.extraUsage = true;
    return failure('extra-usage-side-turn', sideTurnMessage());
  }
  const sideAsks = (side: Side | undefined, current: ClaudeSettings, session: string): side is Side =>
    side !== undefined && current.extraUsage === 'ask' && !options.extraUsage?.allowed?.has(session);

  /** The memory of a process the extension is about to stop, for the trace: read once, and only with the trace on (a process that is gone has none). */
  function noteMemory(p: Pooled) {
    if (p.rssKb !== undefined || !p.alive || !trace.enabled()) return;
    p.rssKb = rssKb(p.child.pid);
  }

  /** Removes a process from the pool and stops it, noting why for the trace (its end is recorded when it exits). */
  function retire(p: Pooled, cause: string) {
    p.endCause ??= cause;
    pool.delete(p);
    leave(p);
    void p.stop();
  }
  function leave(p: Pooled) {
    noteMemory(p);
    retiring.add(p);
    void p.exited.then(() => retiring.delete(p));
  }

  /**
   * What the first turn cleans up, once the turn's request is written (or the turn failed before it): the scans read folders, and
   * the first request must not wait for them. They run on the next turn of the event loop, so the request is already on its way.
   */
  let swept = false;
  function sweepOnce() {
    if (swept) return;
    swept = true;
    setImmediate(() => {
      try {
        // Session files a dead pi left behind; a live one's are its own.
        try {
          for (const name of readdirSync(paths.runDir)) {
            const pid = /^\d+$/.test(name) ? Number(name) : undefined;
            if (pid === undefined || (pid !== process.pid && !isAlive(pid))) {
              // What Claude Code recorded for the processes of a pi that died: their own exit did not remove it.
              try {
                for (const mark of readdirSync(join(paths.runDir, name))) if (mark.endsWith(RECORD)) removeRecords(paths.configDir, mark.slice(0, -RECORD.length));
              } catch { /* not a folder */ }
              rmSync(join(paths.runDir, name), { recursive: true, force: true });
            }
          }
        } catch { /* no run folder yet */ }
        pruneContext(paths.contextDir);
        pruneTranscripts(paths.transcriptDir);
        removeStaleRecords(paths.configDir);
      } catch { /* a cleanup that fails is tried again by the next pi: it never fails a turn */ }
    });
  }

  /** Background work starts with the first turn, never when the extension loads. */
  function start() {
    if (started) return;
    started = true;
    // A process waiting for one of pi's tools is kept as long as the tool may take; an idle one for idleMs, or
    // oneShotIdleMs when it started with no tools.
    const expired = (p: Pooled) => Date.now() - p.lastUsed > (p.awaiting.length ? 24 * 3600_000 : p.oneShot ? oneShotIdleMs : idleMs);
    reap = setInterval(() => {
      for (const p of pool) if (!p.busy && expired(p)) retire(p, 'idle-timeout');
      // What was kept for a conversation that is not used again goes an hour after its last use, with no turn to sweep it.
      pruneContext(paths.contextDir);
      pruneTranscripts(paths.transcriptDir);
    }, Math.min(idleMs, oneShotIdleMs, 60_000));
    reap.unref();
  }

  function streamSimple(model: Model<string>, context: TranscriptContext, opts: SimpleStreamOptions = {}, side?: Side): AssistantMessageEventStream {
    const stream = piAi.createAssistantMessageEventStream();
    const output: AssistantMessage = {
      role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'pending', timestamp: Date.now(),
    };
    void run(model, context, opts, stream, output, side);
    return stream;
  }

  async function run(model: Model<string>, context: TranscriptContext, opts: SimpleStreamOptions, stream: AssistantMessageEventStream, output: AssistantMessage, side?: Side) {
    const signal = opts.signal;
    let proc: Pooled | undefined;
    // Whether this turn's context may become the session's last one (a conversation with tools, not a side turn).
    let recordable = false;
    let tr = noTrace;
    const startedAt = Date.now();
    // Clock marks for the phase times of the turn's end; only taken (and only allocated) with the trace on.
    let phases: Phases | undefined;
    // A call with no tools (a reviewer, a compaction): the trace marks it, so it is not read as a conversation losing its cache.
    let oneShot = false;
    // What the API reported about the response that the trace records (see `cacheMissReason`); `priced`: the turn's cost was asked for
    // (the API-equivalent cost is on) and whether the catalog had a price for the model.
    const reported: Reported = {};
    // Where the turn is, which names the cause of a failure that nothing more specific does (see `classifyFailure`).
    let stage: Stage = 'setup';
    // What the trace compares this turn with (computed only when it is on): how the last answer's tool calls were answered, how
    // the request differs from the session's last turn, and what it asked.
    let accounting: ToolUseAccounting | undefined;
    let drift: Drift | undefined;
    let shape: { fps: string[]; systemKeys: string[]; systemHash: string; toolsHash: string } | undefined;
    // A session's calls with no tools (a reviewer, a compaction) are conversations of their own: they are watched apart.
    let watched = opts.sessionId ?? 'no-session';
    // The end of the turn is recorded after anything else it does, and never fails it: with the trace off nothing is computed.
    const traceEnd = (why?: Failure) => {
      if (tr === noTrace) return;
      try {
        const toolUses = output.stopReason === 'toolUse' ? output.content.filter((c) => c.type === 'toolCall').length : 0;
        const matches = proc?.takeMatches();
        if (accounting || (matches && (matches.byId || matches.byArgs || matches.refused))) {
          tr('tool-use', { process: proc && idOf(proc), ...(accounting ?? {}), byId: matches?.byId ?? 0, byArgs: matches?.byArgs ?? 0, refused: matches?.refused ?? 0 });
        }
        tr('turn-end', {
          model: model.id, ...(effortOf(model, opts.reasoning) ? { effort: effortOf(model, opts.reasoning) } : {}), ...(oneShot ? { oneShot: true } : {}),
          ...usageFields(output, proc, startedAt, reported.cacheMissReason), ...(phases ? phaseTimes(phases, performance.now()) : {}),
          ...(reported.plan ?? {}), ...(why ?? {}), ...(toolUses ? { toolUses } : {}),
          ...(reported.priced !== undefined ? { cost: Math.round((output.usage.cost?.total ?? 0) * 1e6) / 1e6, priced: reported.priced } : {}),
        });
        // A turn that answered: is the session's cache mostly being written, turn after turn?
        if (!why && proc && shape && drift) {
          const { cacheRead: read, cacheWrite: write } = output.usage;
          const { streak, newProcess } = watch.end(watched, read, write, { seen: [...proc.seen], systemKeys: shape.systemKeys, systemHash: shape.systemHash, toolsHash: shape.toolsHash, process: idOf(proc) });
          if (streak >= PLATEAU_STREAK) {
            tr('cache-plateau', {
              process: idOf(proc), streak, read, write, share: Math.round((read / (read + write)) * 100) / 100, newProcess, messages: shape.fps.length,
              ...drift, checkpoints: checkpoints(shape.fps),
            });
          }
        }
      } catch { /* the trace only observes */ }
    };
    try {
      if (closed) throw failure('provider-closed', `${PROVIDER_ID} provider is closed`);
      if (model.provider !== PROVIDER_ID) throw failure('wrong-provider', `this extension serves ${PROVIDER_ID}, not ${model.provider}`);
      signal?.throwIfAborted();
      start();
      // The JSON round trip drops what is not part of a tool's schema on the wire (TypeBox's symbol keys). The model gets the schema slimmed
      // (lighten.ts) and the prompt without its list of the same tools: both are in every request. pi still checks a call against its own schema.
      const tools: McpTool[] = piAi.getCurrentTools(context.messages).map((t) => ({ name: t.name, description: t.description, inputSchema: slimSchema(JSON.parse(JSON.stringify(t.parameters ?? {}))) }));
      const toolNames = tools.map((t) => t.name);
      const systemPrompt = withoutToolList(piAi.getCurrentSystemPrompt(context.messages), toolNames);
      const conversation = context.messages.filter((m) => m.role !== 'system') as unknown as Message[];
      const effort = effortOf(model, opts.reasoning);
      const maxTokens = opts.maxTokens;
      recordable = !side && opts.sessionId !== undefined && tools.length > 0;
      if (!tools.length) { watched += '/one-shot'; oneShot = true; }
      const want: Want = { model: model.id, effort, tools };
      const current = settings();
      // The system prompt is not part of it: a warm process takes later system messages as reminders.
      const config: Config = { effort: Boolean(effort), maxTokens, claudeCodeContext: current.claudeCodeContext };
      const configKey = createHash('sha256').update(JSON.stringify([config.effort, maxTokens, current.claudeCodeContext])).digest('hex');
      const systemMessages = context.messages.filter((m) => m.role === 'system') as unknown as Message[];
      const system: SystemState = { messages: systemMessages, keys: systemMessages.map(systemKey) };
      const fps = conversation.map(fingerprint);
      if (trace.enabled(current.trace)) {
        tr = trace.at(opts.sessionId, true);
        phases = {};
        const toolsHash = trace.hash(JSON.stringify(tools));
        const systemHash = trace.hash(systemPrompt);
        tr('turn', {
          session: opts.sessionId, model: model.id, effort, maxTokens, claudeCodeContext: current.claudeCodeContext, tools: tools.length,
          ...(oneShot ? { oneShot: true } : {}), toolsHash, systemHash, systemMessages: systemMessages.length,
          messages: conversation.length, pool: pool.size,
        });
        try {
          // A copy: the process takes `fps` as what it has seen and adds the answer to it.
          shape = { fps: [...fps], systemKeys: system.keys, systemHash, toolsHash };
          drift = watch.drift(watched, shape);
          accounting = toolUseAccounting(conversation);
        } catch { /* the trace only observes */ }
      }
      // A session that declined Extra Usage is not sent again (on any model) until it is accepted for the session.
      stage = 'extra-usage';
      const sessionKey = opts.sessionId ?? `conversation:${fps[0] ?? 'empty'}`;
      const hooks = options.extraUsage ?? {};
      if (current.extraUsage === 'ask' && hooks.declined?.has(sessionKey) && !hooks.allowed?.has(sessionKey)) {
        throw side ? sideStop(side) : failure('extra-usage-declined', declinedMessage('turn', hooks.interactive?.() ?? true));
      }
      // A strict session already billed to Extra Usage is not sent again until the mode changes, allow-session or the plan window resets.
      try { assertNotBlocked(hooks, current, sessionKey); } catch (error) { throw reasoned(error as Error, 'extra-usage-blocked'); }
      // What the process is started with: pi's current prompt, or the one the process before it had (a native resume).
      let promptSent = systemPrompt;
      const payload = (input: unknown, history?: unknown) => opts.onPayload?.({
        model: model.id, systemPrompt: promptSent, claudeCodeContext: current.claudeCodeContext, effort, maxTokens, tools, ...(history ? { history } : {}), input,
      }, model);

      stage = 'continue';
      proc = await continueWarm(configKey, want, system, conversation, fps, payload, opts?.sessionId, tools.length === 0, { current, sessionKey, signal, side }, { tr, config });
      if (!proc) {
        stage = 'binary';
        const claudePath = await options.binary(tr === noTrace ? undefined : tr);
        stage = 'spawn';
        if (closed) throw failure('provider-closed', `${PROVIDER_ID} provider is closed`);
        signal?.throwIfAborted();
        // A new process gets the conversation as a native session file, in a working folder kept per conversation.
        const conversationKey = opts.sessionId ?? fps[0] ?? 'empty';
        const cwd = join(paths.workDir, createHash('sha256').update(conversationKey).digest('hex').slice(0, 16));
        mkdirSync(cwd, { recursive: true, mode: 0o700 });
        madeWork.add(cwd);
        const last = conversation.at(-1);
        const base = {
          claudePath, env: claudeEnv(paths, maxTokens ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) } : {}, { ...process.env, ...opts.env }),
          model: model.id, systemPrompt, claudeCodeContext: current.claudeCodeContext, tools, effort, cwd, runDir,
        };
        const launch = (extra: { session?: string; resume?: { id: string; at: string }; systemPrompt?: string }, capture?: string[],
          held: Held = { keys: system.keys, spawned: system.keys.length, reminded: 0 }): Pooled => {
          const born = Date.now();
          const made: Pooled = Object.assign(new ClaudeProcess({
            ...base, ...extra,
            // The transcript is kept for the next process of a conversation; a one-shot call's conversation is its own.
            onRecord: tools.length ? async (text, folder) => {
              // Not after a /claude-logout: it removed what is kept, and this process (still running, or still exiting) would write it again.
              if (latest.get(conversationKey) === made.sessionId && !loggedOutSince(paths.data, born)) {
                await keepTranscript(paths.transcriptDir, conversationKey,
                  { session: made.sessionId, folder, model: made.model, thinking: Boolean(made.effort), context: config.claudeCodeContext, marks: made.marks }, text,
                  () => !loggedOutSince(paths.data, born));
              }
            } : undefined,
          }), {
            configKey, config, session: opts.sessionId, oneShot: tools.length === 0, system: held.keys, spawned: held.spawned, reminded: held.reminded, marks: [] as Mark[], rolling: new RollingDigest(), served: 0,
            contextKey: tools.length ? conversationKey : undefined, capture, born,
          });
          return made;
        };
        // A transcript kept for this conversation is resumed natively at the last answer pi's history shares with it;
        // what comes after goes in live: the user messages, or the answers to its tool calls and then the messages.
        let nativeMiss: NativeMiss | undefined;
        // How long the process took from spawn to ready, for the trace's `new-process` decision.
        let readyMs: number | undefined;
        let native: { proc: Pooled; input: unknown[]; messages: number; system: { reminderChars: number } | { miss: SystemMiss | 'reminder-cap' } } | undefined;
        if (tools.length) {
          // A process of this conversation stopped a moment ago keeps its transcript when it exits; another conversation's does not matter.
          await Promise.allSettled([...retiring].filter((p) => p.contextKey === conversationKey).map((p) => p.exited));
          const found = inspectTranscript(paths.transcriptDir, conversationKey, model.id, Boolean(effort), current.claudeCodeContext, fps);
          const input = 'miss' in found ? undefined : liveInput(conversation.slice(found.mark.messages), found.mark.calls);
          // Put back where Claude Code finds it; one that cannot be (gone, or not writable) is the same as one Claude Code refuses.
          const restoreFailed = 'miss' in found || !input ? undefined : await restoreTranscript(paths.transcriptDir, conversationKey, paths.configDir, found.saved);
          if ('miss' in found) nativeMiss = found.miss;
          else if (!input) nativeMiss = 'history-mismatch';
          else if (restoreFailed) nativeMiss = restoreFailed;
          else {
            // The process starts with the system prompt the one before it had, when the system messages it was told are still the
            // conversation's first ones and the rest fit as a reminder; the rest goes in with this input (after the tool results,
            // before the user messages), or with the next user input of the process when there is none to go with.
            const told = keptSystem(found.mark, system.keys);
            const cap = reminderCap(conversation);
            const already = 'miss' in told ? '' : systemReminder(system.messages.slice(told.spawn, told.told));
            const later = 'miss' in told ? '' : systemReminder(system.messages.slice(told.told));
            const kept = !('miss' in told) && cap.within(already.length, later.length) ? told : undefined;
            const at = (input as Array<{ type?: string }>).findIndex((b) => b?.type !== 'tool_result');
            const carried = later && at >= 0;
            const sent = kept && carried ? [...input.slice(0, at), { type: 'text', text: later }, ...input.slice(at)] : input;
            const keptPrompt = kept ? withoutToolList(piAi.getCurrentSystemPrompt(system.messages.slice(0, kept.spawn)), toolNames) : undefined;
            const attempt = kept
              ? launch({ resume: { id: found.saved.session, at: found.mark.uuid }, systemPrompt: keptPrompt }, undefined,
                { keys: carried || !later ? system.keys : system.keys.slice(0, kept.told), spawned: kept.spawn, reminded: already.length + (carried ? later.length : 0) })
              : launch({ resume: { id: found.saved.session, at: found.mark.uuid } });
            try {
              await attempt.ready;
              readyMs = Date.now() - attempt.born;
              native = { proc: attempt, input: sent, messages: found.mark.messages,
                system: kept ? { reminderChars: carried ? later.length : 0 } : { miss: 'miss' in told ? told.miss : 'reminder-cap' } };
              if (keptPrompt !== undefined) promptSent = keptPrompt;
            } catch {
              // Claude Code would not take the resume (the transcript lost the entry): the turn goes on with a rebuilt session file.
              attempt.endCause = 'native-refused';
              attempt.kill();
              nativeMiss = 'refused';
            }
          }
        }
        let live: unknown[];
        let resumedMessages: number;
        let rebuilt: Record<string, unknown> = {};
        if (native) {
          proc = native.proc;
          live = native.input;
          resumedMessages = native.messages;
          await payload(live);
        } else {
          // The newest user message goes in live, as in a warm process; a history that ends in tool results is
          // continued with an empty trigger, the only way Claude Code takes them.
          const converted = toAnthropicWithIds(last?.role === 'user' ? conversation.slice(0, -1) : conversation, { thinkingModel: effort ? model.id : undefined });
          const history = converted.messages;
          live = last?.role === 'user' ? toAnthropic([last])[0]?.content ?? [] : [];
          resumedMessages = history.length;
          await payload(live, history);
          // Claude Code's context notes go back where the process that added them had them; a process that has none to
          // put back records the ones Claude Code adds after its live message, for the processes after it. Not for
          // one-shot calls, whose conversation is their own.
          const found = tools.length ? inspectContext(paths.contextDir, conversationKey, model.id, current.claudeCodeContext, fps) : undefined;
          const kept = found && !('miss' in found) ? found : undefined;
          const after = kept ? toAnthropic(conversation.slice(0, kept.messages)).length : 0;
          const context = kept && after <= history.length ? { after, entries: kept.entries } : undefined;
          rebuilt = { contextReused: Boolean(context), contextMiss: !found ? 'one-shot' : 'miss' in found ? found.miss : context ? undefined : 'too-long' };
          proc = launch({ session: history.length ? sessionFile(history, cwd, model.id, context, converted.ids) : undefined },
            tools.length && !context && last?.role === 'user' ? [...fps] : undefined);
        }
        if (tools.length) latest.set(conversationKey, proc.sessionId);
        const spawned = proc;
        void spawned.exited.then(() => {
          pool.delete(spawned);
          const by = endedBy(spawned.endCause, spawned.exit);
          const implied = by === 'external' ? impliedSignal(spawned.exit?.code) : undefined;
          trace.at(spawned.session)('process-end', {
            process: idOf(spawned), cause: spawned.endCause ?? 'exit', code: spawned.exit?.code ?? null, signal: spawned.exit?.signal ?? null,
            by, ...(implied ? { impliedSignal: implied } : {}),
            calls: spawned.served, ageMs: Date.now() - spawned.born, ...(spawned.rssKb !== undefined ? { rssKb: spawned.rssKb } : {}), ...(spawned.oneShot ? { oneShot: true } : {}),
          });
        });
        // Which system prompt the process started with: the previous process's (`kept`) or pi's current one, and why not on a native resume.
        // Recorded once the process is ready (or has failed to be), which is when its start time is known.
        const used = native ? native.system : undefined;
        const decide = () => tr('decision', {
          decision: 'new-process', process: idOf(spawned), resume: native ? 'native' : 'rebuilt', resumedMessages, ...rebuilt, ...(nativeMiss ? { nativeMiss } : {}),
          system: used && !('miss' in used) ? 'kept' : 'current', ...(used && 'miss' in used ? { systemMiss: used.miss } : {}),
          ...(used && !('miss' in used) && used.reminderChars ? { reminderChars: used.reminderChars } : {}),
          ...(readyMs !== undefined ? { readyMs } : {}),
        });
        // This session's conversation went somewhere its idle processes cannot follow (a compaction, a branch): they
        // would never be continued. Only those with the same settings, and between conversations with tools whatever
        // their leading prompt (pi's compaction replaces the base prompt and the later system messages with one
        // message that holds them all, so the leading prompt of the compacted conversation is not the old process's).
        // A reviewer or compaction call of the same session (no tools) has its own system prompt, or reuses it, and must
        // not end a warm process with tools; one-shot processes are only ended by a call with the same leading prompt.
        if (opts.sessionId !== undefined) {
          for (const p of pool) {
            const sameKind = tools.length > 0 && !p.oneShot || p.oneShot && p.system[0] === spawned.system[0];
            if (p.session === opts.sessionId && p.configKey === configKey && sameKind && !p.busy && !p.awaiting.length) retire(p, 'session-sibling');
          }
        }
        if (pool.size >= maxProcesses) {
          // One-shot processes first, then the least recently used, and one that waits for a tool only when nothing
          // else can go.
          const idle = [...pool].filter((p) => !p.busy).sort((a, b) => Number(a.awaiting.length > 0) - Number(b.awaiting.length > 0)
            || Number(b.oneShot) - Number(a.oneShot) || a.lastUsed - b.lastUsed)[0];
          if (idle) retire(idle, 'pool-eviction');
        }
        pool.add(proc);
        proc.busy = true;
        try {
          await proc.ready;
          readyMs ??= Date.now() - proc.born;
        } finally { decide(); }
        proc.send(live);
      }
      stage = 'stream';
      proc.served++;
      if (phases) phases.sent = performance.now();
      proc.seen = fps;
      if (side) side.proc = proc;
      // The request is written: the first turn's scans can run now.
      sweepOnce();
      // The request is set up: Claude Code has the input.
      stream.push({ type: 'start', partial: output });
      await consume(proc, model, output, stream, opts, current, sessionKey, reported, tr, phases, side);
      proc.seen.push(fingerprint(output as unknown as Message));
      // Where this answer is in Claude Code's transcript (its last entry), for the next process to resume from.
      if (proc.contextKey !== undefined && reported.entry) {
        proc.entry = reported.entry;
        proc.marks.push(markOf(proc.seen, reported.entry, output.content.flatMap((c) => c.type === 'toolCall' ? [toolId(c.id)] : []), proc.spawned, proc.system, proc.rolling));
      }
      if (proc.contextKey !== undefined) {
        if (proc.capture) { if (!loggedOutSince(paths.data, proc.born)) keepContext(paths.contextDir, proc.contextKey, proc.model, proc.config.claudeCodeContext, proc.capture, notesOf(proc.transcript())); }
        else touchContext(paths.contextDir, proc.contextKey);
        proc.capture = undefined;
      }
      proc.awaiting = output.stopReason === 'toolUse'
        ? output.content.flatMap((c) => c.type === 'toolCall' ? [{ id: toolId(c.id), name: c.name, args: c.arguments }] : []) : [];
      proc.busy = false;
      proc.lastUsed = Date.now();
      if (recordable) record(model, context, opts, output);
      traceEnd();
      stream.push({ type: 'done', reason: output.stopReason as 'stop' | 'length' | 'toolUse', message: output });
      stream.end();
    } catch (e) {
      // The conversation's last turn did not end: there is no answer to continue from.
      if (recordable) lastTurns.delete(opts.sessionId!);
      // Why, before the process is stopped: how it ended is part of it.
      let why: Failure | undefined;
      try { why = classifyFailure(e, { aborted: signal?.aborted === true, stage, proc }); } catch { /* the trace only observes */ }
      // An abort lets Claude Code exit on its own; anything else is not trusted to.
      if (proc) {
        // A process that has already exited ended itself: the exit is its cause.
        if (proc.alive) proc.endCause ??= signal?.aborted ? 'abort' : 'error';
        pool.delete(proc);
        leave(proc);
        if (signal?.aborted) void proc.stop(); else proc.kill();
      }
      output.stopReason = signal?.aborted ? 'aborted' : 'error';
      sweepOnce();
      traceEnd(why ?? { reason: 'unclassified', phase: stage });
      output.errorMessage = signal?.aborted ? 'Request was aborted' : e instanceof Error ? e.message : String(e);
      stream.push({ type: 'error', reason: output.stopReason, error: output });
      stream.end();
    }
  }

  /**
   * A warm process that has seen everything but the newest input, and is in a state to take it. Its system messages
   * must be the first of the current ones; the others go in with the next user input as a reminder (after tool results,
   * which reach Claude Code as answers to its calls, they wait for that input).
   */
  async function continueWarm(configKey: string, want: Want, system: SystemState, conversation: Message[], fps: string[], payload: (input: unknown) => unknown,
    session: string | undefined, oneShot: boolean, billing: { current: ClaudeSettings; sessionKey: string; signal?: AbortSignal; side?: Side },
    observe: { tr: TraceFn; config: Config }) {
    const { tr, config } = observe;
    const skip = (p: Pooled, reason: string, fields: Record<string, unknown> = {}) => tr('skip', { process: idOf(p), reason, ...fields });
    const { allowance, within } = reminderCap(conversation);
    // The index of the first message the process saw that is not the conversation's, or -1.
    const firstDiff = (p: Pooled) => p.seen.findIndex((f, i) => i < fps.length && f !== fps[i]);
    // pi's history is not what this process has seen (it holds a turn pi's history lacks, as after a side turn pi did not
    // keep, or pi went back or branched): it is never continued. A process of this session that a new process of a
    // conversation with tools would retire as its sibling (`retire(p, 'session-sibling')` below, same conditions) is
    // retired now instead, so the new process waits for it to exit and resumes the transcript it keeps, cut at the last
    // answer pi's history shares with it, not rebuilt from pi's messages. Other sessions' processes, one-shot calls and
    // processes with a tool call pending are left as they were. The leading system message is not compared: after a
    // compaction pi's one leading message holds the base prompt and every later system message, so it is not the one the
    // process started with, and the process would be left to its idle timeout.
    const leftHistory = (p: Pooled) => {
      if (session !== undefined && p.session === session && !oneShot && !p.oneShot && p.configKey === configKey && !p.awaiting.length) retire(p, 'session-sibling');
    };
    for (const p of pool) {
      // One that ended by itself may not have exited yet (it is still keeping its transcript): a process of this conversation waits for that.
      if (!p.alive) { skip(p, 'not-alive'); pool.delete(p); leave(p); continue; }
      // Started before a /claude-logout: it still holds the old login and answers on its account (for as long as it lives).
      // A turn that is streaming finishes; it is retired here, and the new process goes through the sign-in check.
      if (!p.busy && loggedOutSince(paths.data, p.born)) { skip(p, 'logged-out'); retire(p, 'logged-out'); continue; }
      // Another session's process, even with the same opening, is never continued or closed from here. It is checked
      // first so the trace says so, whatever else is true of that process (busy, a history that does not fit).
      if (session !== undefined && p.session !== undefined && p.session !== session) { skip(p, 'other-session'); continue; }
      if (p.busy) { skip(p, 'busy'); continue; }
      if (p.seen.length >= fps.length) {
        const index = firstDiff(p);
        if (index >= 0) skip(p, 'history-prefix-mismatch', { index }); else skip(p, 'history-not-longer');
        leftHistory(p);
        continue;
      }
      // A one-shot call (no tools: a reviewer, a compaction) resends the history under a prompt of its own: it never
      // goes into, or closes, a conversation that has tools; the conversation goes on in this process after it.
      if (oneShot && !p.oneShot) { skip(p, 'one-shot-mismatch'); continue; }
      if (!p.seen.every((f, i) => f === fps[i])) { skip(p, 'history-prefix-mismatch', { index: firstDiff(p) }); leftHistory(p); continue; }
      // This conversation goes on now, in this process or in a new one: a billing report that came after its last answer
      // went to pi is checked before anything more is sent.
      await guardLateBilling(p, billing, tr);
      const rest = conversation.slice(p.seen.length);
      const fits = p.configKey === configKey && p.system.length <= system.keys.length && p.system.every((k, i) => k === system.keys[i]);
      // The tool results the process awaits, with user messages among them or after them (a note pi or an extension adds,
      // a steering message; an extension's message can land before the results): the results answer Claude's calls and the
      // messages, as one input in the order they came, go to the same request. Without all the results, with anything
      // else among them (an answer this process did not give), or past the reminder cap, it is a new process.
      const answers = rest.filter((m) => m?.role === 'toolResult');
      const following = rest.filter((m) => m?.role === 'user');
      const onlyThose = answers.length + following.length === rest.length;
      const results = new Map<string, ToolResult>(answers.map((m: any) => [toolId(m.toolCallId), m as ToolResult]));
      const answered = p.awaiting.length > 0 && p.awaiting.every((a) => results.has(a.id));
      const toolReminder = fits && following.length ? systemReminder(system.messages.slice(p.system.length)) : '';
      const capped = following.length > 0 && !within(p.reminded, toolReminder.length);
      if (fits && answered && onlyThose && !capped) {
        p.busy = true;
        await updateOrRetire(p, want, skip);
        const input = following.length ? [...(toolReminder ? [{ type: 'text', text: toolReminder }] : []), ...(toAnthropic(following)[0]?.content ?? [])] : [];
        await payload([...answers.map((m: any) => ({ type: 'tool_result', tool_use_id: toolId(m.toolCallId) })), ...input]);
        tr('decision', { decision: 'continued-tool-results', process: idOf(p), results: results.size, ...(following.length ? { userMessages: following.length } : {}),
          ...(toolReminder ? { reminderChars: toolReminder.length } : {}) });
        // The messages go in first, while Claude Code waits for its tool: it takes a message that arrives during a turn
        // into the next request, beside the tool results (2.1.346), where one sent after the results would be a turn of
        // its own, with an answer pi never reads.
        if (input.length) {
          p.send(input);
          p.system = system.keys;
          p.reminded += toolReminder.length;
        }
        p.deliver(results);
        return p;
      }
      // New user messages, one or several at once (pi can add a note or a background agent's wake beside the prompt):
      // they go in as one input, in order, as the history conversion merges consecutive user messages.
      // A system prompt change since its last input goes first, as a reminder, while the reminders stay within the cap.
      const reminder = fits ? systemReminder(system.messages.slice(p.system.length)) : '';
      if (fits && !p.awaiting.length && rest.length && rest.every((m) => m?.role === 'user') && within(p.reminded, reminder.length)) {
        p.busy = true;
        await updateOrRetire(p, want, skip);
        const input = [...(reminder ? [{ type: 'text', text: reminder }] : []), ...(toAnthropic(rest)[0]?.content ?? [])];
        await payload(input);
        tr('decision', { decision: 'continued-user-input', process: idOf(p), messages: rest.length, reminderChars: reminder.length });
        p.send(input);
        p.system = system.keys;
        p.reminded += reminder.length;
        return p;
      }
      // The conversation went on past what this process can take (a message pi added after the tool results, a new
      // leading prompt or setting, too many reminders): a new process resumes it, and this one would never be continued.
      if (p.configKey !== configKey) skip(p, 'config-change', { changed: (['effort', 'maxTokens', 'claudeCodeContext'] as const).filter((k) => p.config[k] !== config[k]) });
      else if (!fits) skip(p, p.system[0] !== system.keys[0] ? 'system-prompt-changed' : 'system-messages-changed');
      else if (p.awaiting.length && rest.every((m) => m?.role === 'toolResult')) skip(p, 'tool-results-missing');
      else if (!p.awaiting.length && rest.every((m) => m?.role === 'user')) skip(p, 'reminder-cap-reached', { reminded: p.reminded, reminderChars: reminder.length, allowance: allowance() });
      else if (answered && onlyThose) skip(p, 'reminder-cap-reached', { reminded: p.reminded, reminderChars: toolReminder.length, allowance: allowance() });
      else {
        // Counts only, to explain why: the tool results the process awaited, and how many of the new ones were for them.
        const matched = answers.filter((m: any) => p.awaiting.some((a) => a.id === toolId(m.toolCallId))).length;
        skip(p, 'new-input-not-continuable', { roles: rest.map((m) => m?.role), awaiting: p.awaiting.length, matched, unmatched: answers.length - matched });
      }
      retire(p, 'not-continuable');
    }
    return undefined;
  }

  /**
   * A billing report that came after the answer was handed to pi (later than the turn waits for it) is still in the
   * process's queue when the conversation goes on. Its tool results or the next message are what makes a request, so an
   * answer billed to Extra Usage is stopped (strict) or asked about (ask) here, before another billed request is made.
   * The turn that reads the report warns as usual; a process that is stopped here is retired.
   */
  async function guardLateBilling(p: Pooled, billing: { current: ClaudeSettings; sessionKey: string; signal?: AbortSignal; side?: Side }, tr: TraceFn) {
    const mode = billing.current.extraUsage;
    if (mode !== 'strict' && mode !== 'ask') return;
    const reports = p.queued().filter((e) => e?.type === 'rate_limit_event');
    if (!reports.length || !billedToExtraUsage(reports.at(-1).rate_limit_info ?? {})) return;
    // A side turn does not ask: it stops here, and the process (with the late report in its queue) stays for the next real turn, which asks.
    const note = (decision: string) => tr('extra-usage', { process: idOf(p), mode, decision, late: true });
    if (sideAsks(billing.side, billing.current, billing.sessionKey)) { note('not-asked'); throw sideStop(billing.side); }
    try {
      note(await decideExtraUsage({ ...(options.extraUsage ?? {}), warn: undefined }, billing.current, billing.sessionKey, billing.signal, reports.at(-1).rate_limit_info));
    } catch (e) {
      note((e as { extraUsageDecision?: string }).extraUsageDecision ?? 'aborted');
      retire(p, 'billing-guard');
      throw reasoned(e as Error, 'extra-usage-stopped');
    }
  }

  /** A refused hot change (a model not on the plan, a dead process) retires the process instead of leaving it busy. */
  async function updateOrRetire(p: Pooled, want: Want, skip: (p: Pooled, reason: string) => void) {
    try {
      await p.update(want);
    } catch (e) {
      skip(p, 'update-refused');
      retire(p, 'update-refused');
      throw reasoned(e as Error, 'update-refused');
    }
  }

  /** Reads one API response from the process and streams it into `output` as pi-ai's events. */
  async function consume(proc: Pooled, model: Model<string>, output: AssistantMessage, stream: AssistantMessageEventStream,
    opts: SimpleStreamOptions, current: ClaudeSettings, session: string, reported: Reported, tr: TraceFn, phases: Phases | undefined, side?: Side): Promise<void> {
    const signal = opts.signal;
    // Anthropic block index → the block in `output.content`; a tool call keeps its arguments' JSON text.
    const open = new Map<number, { index: number; json?: string; parsedAt?: number; took?: number }>();
    // A rejected rate-limit notice comes just before the error result that ends a turn over the plan limit.
    let limit: RateLimitInfo | undefined;
    // Claude Code's own message (model `<synthetic>`) seen in this turn: it never is, or becomes, a response of the API.
    let synthetic = false;
    const usage = output.usage;
    // What the session was last told of its plan windows goes into this turn's end, even when no report comes with it.
    const known = planSeen.get(session);
    if (known) reported.plan = known;
    // The model as the usage is priced: the subscription's (cost 0) unless the owner turned on the API-equivalent cost and
    // the catalog has this model (see cost.ts); a turn is priced with the setting read when it started.
    let priced = model;
    if (current.apiCost) {
      const rates = await (options.rates ?? apiListRates)(model.id, options.onCostUnpriced);
      priced = withListRates(model, rates);
      reported.priced = rates !== undefined;
    }
    // A turn can be several responses (see `settle`): Claude Code reports usage per response, `carried` is what the earlier
    // ones counted, and `own` is the response that is streaming.
    const carried: Partial<Record<UsageField, number>> = {};
    let own = freshUsage();
    const count = (u: unknown) => {
      applyUsage(own, u);
      for (const field of USAGE_FIELDS) {
        if (own[field] !== undefined || carried[field] !== undefined) usage[field] = (carried[field] ?? 0) + (own[field] ?? 0);
      }
    };
    // The calls of the response that is streaming, which pi does not run if Claude Code answered them itself.
    let calls: ToolCall[] = [];
    // The calls Claude Code answered itself (a tool pi does not have): it reports each one's result before the message ends.
    const selfAnswered = new Set<string>();
    // Whether the response that is streaming shows anything: text or a tool call (thinking alone shows nothing; Claude Code
    // 2.1.346 nudges once after it and then ends the turn with an empty successful result). One that shows nothing ends the
    // turn as an error (see the end of the response), and `followUps` counts the times Claude Code went on by itself.
    let shown = false;
    let followUps = 0;
    const total = () => {
      usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      // The models cost 0 (a subscription), so this stays 0 unless the owner gives them a price in models.json or turns on
      // the API-equivalent cost in /claude-settings.
      piAi.calculateCost(priced, usage);
    };
    // Whether this response was put to the Extra Usage guard; a response is guarded once.
    let guarded = false;
    const guard = async (info?: RateLimitInfo) => {
      if (guarded) return;
      guarded = true;
      if (sideAsks(side, current, session)) { tr('extra-usage', { process: idOf(proc), mode: current.extraUsage, decision: 'not-asked' }); throw sideStop(side); }
      try {
        const decision = await decideExtraUsage(options.extraUsage ?? {}, current, session, signal, info);
        tr('extra-usage', { process: idOf(proc), mode: current.extraUsage, decision });
      } catch (error) {
        tr('extra-usage', { process: idOf(proc), mode: current.extraUsage, decision: (error as { extraUsageDecision?: string }).extraUsageDecision ?? 'aborted' });
        throw reasoned(error as Error, 'extra-usage-stopped');
      }
      signal?.throwIfAborted();
    };
    // The plan windows a report names, told to the trace again only when they changed since the session was last told.
    const noteUsage = (info: RateLimitInfo) => {
      if (tr === noTrace) return;
      try {
        const windows = reportedUsage(info, model.id);
        // The latest figures of the two windows that cover every model, kept for this and the turns that follow.
        const plan: PlanPercent = { ...planSeen.get(session) };
        for (const w of windows.windows) {
          if (w.percent === undefined) continue;
          if (w.window === 'five_hour') plan.fiveHourPercent = w.percent;
          if (w.window === 'seven_day') plan.weekPercent = w.percent;
        }
        planSeen.delete(session);
        planSeen.set(session, plan);
        for (const old of planSeen.keys()) { if (planSeen.size <= MAX_RECORDED) break; planSeen.delete(old); }
        reported.plan = plan;
        const key = JSON.stringify(windows);
        if (usageSeen.get(session) === key) return;
        usageSeen.delete(session);
        usageSeen.set(session, key);
        for (const old of usageSeen.keys()) { if (usageSeen.size <= MAX_RECORDED) break; usageSeen.delete(old); }
        tr('usage', windows);
      } catch { /* the trace only observes */ }
    };
    const billing = async (info: RateLimitInfo) => {
      // A listener (the usage tracker) never skips the Extra Usage guard below or fails the turn, as in web/run.ts.
      try { options.onRateLimit?.(info, model.id); } catch { /* observation only */ }
      noteUsage(info);
      proc.overage = billedToExtraUsage(info);
      if (proc.overage) await guard(info);
      limit = info.status === 'rejected' ? info : undefined;
    };
    /**
     * After the message: Claude Code reports a change of billing state just after a message ends (2.1.346), then sends
     * the result, or waits for pi's tools. A billed answer is stopped here, before pi runs its tools, and the guard also
     * holds for a response billed like the one before it, which Claude Code does not report again.
     *
     * It returns whether Claude Code goes on in this turn without pi: it asks the API again by itself after a response that
     * was empty (its own "no visible output" user message) or whose calls it answered itself (to a tool pi does not have).
     * Both show as a new request (`system` status `requesting`) or response before any `result`; the turn then goes on
     * with that response, whenever it comes, and only the last response of the turn is pi's.
     */
    const settle = async (): Promise<boolean> => {
      const waitFrom = phases ? performance.now() : 0;
      let how: BillingEnd = 'exit';
      // A response whose calls Claude Code all answered itself, or that showed nothing, is followed by another request of its
      // own or by the turn's `result`, whenever Claude Code gets to it (a loaded machine can take longer than the billing
      // report does): there is nothing to cut the wait short for. Any other response waits only for the billing report.
      const unbounded = calls.length > 0 ? calls.every((c) => selfAnswered.has(c.id)) : !shown;
      // A response with calls for pi also asks Claude Code something: it writes the billing report before it
      // answers, so its answer ends the wait, and the ceiling stays for the answer that never comes (or comes as an error).
      const ended = new AbortController();
      // The request is dropped when the wait is over (`finished`), so one that is never answered does not stay pending.
      const finished = new AbortController();
      if (!unbounded && calls.length > 0) {
        // `request` does not reject; the handler keeps it so whatever happens, and only a success ends the wait.
        proc.request({ subtype: 'mcp_status' }, finished.signal).then((r) => { if (r?.subtype === 'success') ended.abort(); }, () => {});
      }
      const wait = unbounded ? undefined : AbortSignal.any([AbortSignal.timeout(BILLING_WAIT_MS), ended.signal]);
      let continues = false;
      try {
        for (;;) {
          let e: any;
          try {
            const stop = [signal, wait].filter((s): s is AbortSignal => s !== undefined);
            e = await proc.next(stop.length > 1 ? AbortSignal.any(stop) : stop[0]);
          } catch (error) {
            // Only the end of the wait ends it quietly.
            if (signal?.aborted || !wait?.aborted) throw error;
            how = ended.signal.aborted ? 'answer' : 'timeout';
            break;
          }
          if (e === undefined || e.type === 'exit') break;
          // The next response itself: it is read, with its hook, by the loop that streams it.
          if (e.type === 'stream_event' && e.event?.type === 'message_start' && !e.parent_tool_use_id) { proc.unread(e); continues = true; how = 'next'; break; }
          await opts.onProviderStreamEvent?.(e, model);
          noteEntry(e);
          if (e.type === 'result') { how = 'result'; break; }
          if (e.type === 'rate_limit_event') await billing(e.rate_limit_info ?? {});
          else if ((e.type === 'user' && e.isSynthetic === true) || (e.type === 'system' && e.subtype === 'status' && e.status === 'requesting')) { continues = true; how = 'next'; break; }
        }
        // How long the wait took (the guard below is the owner's answer, not the wait) and what ended it, for the trace.
        if (phases) { phases.billingMs = performance.now() - waitFrom; phases.billingEnd = how; }
        if (proc.overage) await guard();
      } finally {
        finished.abort();
      }
      return continues;
    };
    /** The transcript entry an answer of the API wrote (its `uuid`; each block of an answer has an entry, the last one is the cut). */
    const noteEntry = (e: any) => {
      if (e.type === 'assistant' && e.message?.model !== SYNTHETIC_MODEL && typeof e.uuid === 'string') reported.entry = e.uuid;
    };
    const onAbort = () => { proc.endCause ??= 'abort'; void proc.stop(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const e = await proc.next(signal);
        if (e === undefined) throw failure('process-exited', 'the claude process ended before the response finished');
        if (e.type === 'exit') throw failure('process-exited', exitMessage(e.code, String(e.stderr ?? ''), paths.data, proc.born));
        await opts.onProviderStreamEvent?.(e, model);
        // Claude Code keeps streaming into the queue while a hook or the guard is awaited, so an abort meanwhile must
        // end the turn here: the queued events would otherwise finish it as done.
        signal?.throwIfAborted();
        if (e.type === 'result' && e.is_error) {
          if (limit) throw failure('limit-reached', limitMessage(limit));
          const text = String(e.result ?? ((e.errors ?? []).join('; ') || e.subtype));
          if (isNotLoggedIn(text)) throw failure('not-signed-in', NOT_SIGNED_IN);
          if (EXTRA_USAGE_REJECTION.test(text)) throw failure('extra-usage-rejected', classifiedMessage(text));
          const api = apiFailure(e, text);
          throw failure(api.reason, `claude: ${text}`, api.detail);
        }
        if (e.type === 'rate_limit_event') {
          await billing(e.rate_limit_info ?? {});
          continue;
        }
        // A message of Claude Code's own ("No response requested.", an answer to a command such as /help, a notice) is not
        // an answer of the API: nothing of it goes into the turn.
        if (e.type === 'assistant' && e.message?.model === SYNTHETIC_MODEL) synthetic = true;
        noteEntry(e);
        if (e.type === 'user' && !e.parent_tool_use_id && Array.isArray(e.message?.content)) {
          for (const b of e.message.content) if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') selfAnswered.add(b.tool_use_id);
        }
        // A successful result here is not the end of a response (those end at message_stop, and their result is read
        // after it): Claude Code answered with a message of its own and made no request, so nothing else is coming. A
        // result that is late for the turn before has no synthetic message and a turn behind it.
        if (e.type === 'result' && (synthetic || e.num_turns === 0)) {
          const text = typeof e.result === 'string' ? e.result.slice(0, 200) : '';
          throw failure('answered-itself', `claude answered ${text ? `"${text}" ` : ''}itself, without calling the model, so there is no response to show (a message that starts with "/" can be read as a Claude Code command)`);
        }
        if (e.type !== 'stream_event') continue;
        const ev = e.event ?? {};
        if (ev.type === 'message_start') {
          if (phases && phases.started === undefined) phases.started = performance.now();
          if (ev.message?.model === SYNTHETIC_MODEL) throw failure('synthetic-message', 'claude sent a message of its own (model <synthetic>), not a response from the API');
          if (ev.message?.id) output.responseId = String(ev.message.id);
          if (ev.message?.model && ev.message.model !== model.id) output.responseModel = String(ev.message.model);
          reported.cacheMissReason = cacheMissReason(ev.message?.diagnostics) ?? reported.cacheMissReason;
          count(ev.message?.usage);
          total();
        } else if (ev.type === 'content_block_start') {
          const b = ev.content_block ?? {};
          const index = output.content.length;
          if (b.type === 'tool_use') shown = true;
          if (b.type === 'text') {
            output.content.push({ type: 'text', text: '' });
            open.set(ev.index, { index });
            stream.push({ type: 'text_start', contentIndex: index, partial: output });
          } else if (b.type === 'thinking' || b.type === 'redacted_thinking') {
            output.content.push(b.type === 'thinking' ? { type: 'thinking', thinking: '', thinkingSignature: String(b.signature ?? '') }
              : { type: 'thinking', thinking: '[Reasoning redacted]', thinkingSignature: String(b.data ?? ''), redacted: true });
            open.set(ev.index, { index });
            stream.push({ type: 'thinking_start', contentIndex: index, partial: output });
          } else if (b.type === 'tool_use') {
            const name = String(b.name).startsWith(TOOL_PREFIX) ? String(b.name).slice(TOOL_PREFIX.length) : String(b.name);
            const call: ToolCall = { type: 'toolCall', id: String(b.id), name, arguments: {} };
            output.content.push(call);
            calls.push(call);
            open.set(ev.index, { index, json: '' });
            stream.push({ type: 'toolcall_start', contentIndex: index, partial: output });
          }
        } else if (ev.type === 'content_block_delta') {
          const at = open.get(ev.index);
          if (!at) continue;
          const block = output.content[at.index]!;
          const d = ev.delta ?? {};
          if (block.type === 'text' && d.type === 'text_delta' && typeof d.text === 'string') {
            (block as TextContent).text += d.text;
            if (d.text) {
              shown = true;
              if (phases && phases.firstText === undefined) phases.firstText = performance.now();
            }
            stream.push({ type: 'text_delta', contentIndex: at.index, delta: d.text, partial: output });
          } else if (block.type === 'thinking' && d.type === 'thinking_delta' && typeof d.thinking === 'string') {
            (block as ThinkingContent).thinking += d.thinking;
            stream.push({ type: 'thinking_delta', contentIndex: at.index, delta: d.thinking, partial: output });
          } else if (block.type === 'thinking' && d.type === 'signature_delta') {
            (block as ThinkingContent).thinkingSignature = ((block as ThinkingContent).thinkingSignature ?? '') + String(d.signature ?? '');
          } else if (block.type === 'toolCall' && d.type === 'input_json_delta') {
            const piece = String(d.partial_json ?? '');
            at.json += piece;
            // pi shows the partial arguments, but parsing the whole text again for every piece of a large write costs the square of its
            // size: it is parsed at most once per `ARGUMENT_PARSE_MS`, and for longer when a parse itself takes longer (a quarter of
            // the time at most). The text at the end of the block is parsed in full whatever happened here (`toolArguments`).
            const now = Date.now();
            if (at.parsedAt === undefined || now - at.parsedAt >= Math.max(ARGUMENT_PARSE_MS, 4 * (at.took ?? 0))) {
              (block as ToolCall).arguments = piAi.parseStreamingJson(at.json) as ToolCall['arguments'];
              at.parsedAt = Date.now();
              at.took = at.parsedAt - now;
            }
            stream.push({ type: 'toolcall_delta', contentIndex: at.index, delta: piece, partial: output });
          }
        } else if (ev.type === 'content_block_stop') {
          const at = open.get(ev.index);
          open.delete(ev.index);
          if (!at) continue;
          const block = output.content[at.index]!;
          if (block.type === 'text') stream.push({ type: 'text_end', contentIndex: at.index, content: block.text, partial: output });
          else if (block.type === 'thinking') stream.push({ type: 'thinking_end', contentIndex: at.index, content: block.thinking, partial: output });
          else {
            // Valid parsed arguments by toolcall_end; text that is not a JSON object leaves `{}` and says why.
            const parsed = toolArguments(at.json);
            block.arguments = parsed.arguments;
            if (parsed.argumentsError) block.argumentsError = parsed.argumentsError;
            stream.push({ type: 'toolcall_end', contentIndex: at.index, toolCall: block, partial: output });
          }
        } else if (ev.type === 'message_delta') {
          if (ev.delta?.stop_reason) output.rawStopReason = String(ev.delta.stop_reason);
          reported.cacheMissReason = cacheMissReason(ev.diagnostics) ?? reported.cacheMissReason;
          count(ev.usage);
          total();
        } else if (ev.type === 'message_stop') {
          // As pi-ai's Anthropic provider maps them; a refusal or an unknown reason is an error, and the process goes.
          const raw = output.rawStopReason;
          if (raw === 'refusal') throw failure('refusal', 'The model refused to complete the request');
          if (raw === 'sensitive') throw failure('sensitive-stop', 'Provider stopped with: sensitive');
          if (!['end_turn', 'pause_turn', 'stop_sequence', 'tool_use', 'max_tokens'].includes(String(raw))) throw failure('unhandled-stop-reason', `Unhandled stop reason: ${raw}`);
          if (phases) phases.stopped = performance.now();
          let continues: boolean;
          try {
            continues = await settle();
          } catch (error) {
            // Nothing of a stopped answer is passed on: its tool calls must not run.
            output.content = [];
            throw error;
          }
          if (continues) {
            if (++followUps > MAX_FOLLOW_UPS) throw failure('too-many-follow-ups', `Claude Code went on by itself more than ${MAX_FOLLOW_UPS} times in one turn; the turn was stopped`);
            // Claude Code makes another request in this turn: this response was empty, or its calls were answered by Claude
            // Code itself, so they are not pi's to run (pi would answer a tool it does not have with an error Claude Code
            // never sees). What this response showed stays; the turn's answer is the last response, and the usage is the sum.
            for (const call of calls) output.content.splice(output.content.indexOf(call), 1);
            calls = [];
            for (const field of USAGE_FIELDS) if (usage[field] !== undefined) carried[field] = usage[field];
            own = freshUsage();
            open.clear();
            delete output.rawStopReason;
            shown = false;
            continue;
          }
          // Nothing was said and nothing was called in the turn (text an earlier response showed before calls Claude Code
          // answered itself stays, and is the answer): pi would show a blank answer.
          const visible = shown || output.content.some((b) => b.type === 'text' && b.text.length > 0);
          if (!visible && raw === 'max_tokens') throw failure('output-limit', 'Claude Code\'s answer reached the output limit before it showed any text or tool call (raise the max tokens, or lower the thinking effort)');
          if (!visible) throw failure('empty-answer', `Claude Code's answer was empty: no text and no tool calls${followUps ? ', even after Claude Code asked again' : ''}`);
          output.stopReason = raw === 'tool_use' ? 'toolUse' : raw === 'max_tokens' ? 'length' : 'stop';
          return;
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function continueConversation(session: string, text: string, given: { model?: { provider: string; id: string }; signal?: AbortSignal } = {}): Promise<Continuation> {
    const last = lastTurns.get(session);
    if (!last) throw new ContinuationError('no-context', 'there is no recorded conversation to continue');
    if (given.model && (given.model.provider !== last.end.model.provider || given.model.id !== last.end.model.id)) {
      throw new ContinuationError('model-changed', `the conversation's model is ${last.end.model.provider}/${last.end.model.id}, not ${given.model.provider}/${given.model.id}`);
    }
    const ask = { role: 'user' as const, content: text, timestamp: Date.now() };
    const side: Side = {};
    const stream = streamSimple(last.model, { messages: [...last.messages, ask] } as unknown as TranscriptContext,
      { ...last.opts, ...(given.signal ? { signal: given.signal } : {}) }, side);
    for await (const _ of stream) { /* the answer is read from the result */ }
    const message = await stream.result();
    if (message.stopReason === 'aborted') throw new ContinuationError('aborted', 'the summary was aborted');
    if (side.extraUsage) throw new ContinuationError('extra-usage', message.errorMessage);
    if (message.stopReason === 'toolUse' || message.content.some((c) => c.type === 'toolCall')) {
      // The process waits for the result of a call pi will never answer: it is closed, not left in the pool for hours.
      if (side.proc && side.proc.alive) retire(side.proc, 'side-turn-tool-call');
      throw new ContinuationError('tool-call', 'the model called a tool instead of writing the summary');
    }
    if (message.stopReason !== 'stop') throw new ContinuationError('error', message.errorMessage ?? `the answer ended with ${message.stopReason}`);
    const answer = message.content.flatMap((c) => c.type === 'text' ? [c.text] : []).join('\n').trim();
    if (!answer) throw new ContinuationError('empty', 'the summary was empty');
    return { text: answer, message };
  }

  return {
    streamSimple,
    lastEnd: (session) => lastTurns.get(session)?.end,
    continueConversation,
    async close() {
      closed = true;
      lastTurns.clear();
      if (reap) clearInterval(reap);
      await Promise.all([...pool].map((p) => { p.endCause ??= 'service-closed'; noteMemory(p); return p.stop(); }));
      pool.clear();
      // The empty working folders this pi made; a later service recreates the same ones, so the prompt (and its cache)
      // is unchanged.
      for (const dir of madeWork) rmSync(dir, { recursive: true, force: true });
      madeWork.clear();
      rmSync(runDir, { recursive: true, force: true });
    },
  };
}

/**
 * What a turn ended with, for the trace: the cache usage and the stop reason. It never throws, whatever the usage holds:
 * a counter that is not a number is `null`.
 */
export function usageFields(output: AssistantMessage, proc: Pooled | undefined, startedAt: number, cacheMissReason?: string) {
  const count = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null;
  const usage: Partial<AssistantMessage['usage']> = output?.usage ?? {};
  return {
    process: proc && String(proc.sessionId).slice(0, 8), input: count(usage.input), output: count(usage.output),
    cacheRead: count(usage.cacheRead), cacheWrite: count(usage.cacheWrite), stopReason: output?.stopReason, ms: Date.now() - startedAt,
    // The cache written by lifetime, only when Claude Code split it: the 5-minute part is what the 1-hour part leaves.
    ...(cacheSplit(usage) ?? {}),
    ...(cacheMissReason !== undefined ? { cacheMissReason } : {}),
  };
}

/** The cache written for 5 minutes and for 1 hour, when Claude Code reported the 1-hour part and it fits in what was written. */
function cacheSplit(usage: Partial<AssistantMessage['usage']>): { cacheWrite5m: number; cacheWrite1h: number } | undefined {
  const { cacheWrite: all, cacheWrite1h: hour } = usage;
  const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  return number(all) && number(hour) && hour <= all ? { cacheWrite5m: all - hour, cacheWrite1h: hour } : undefined;
}

/**
 * Why the API says the prompt cache missed, from the `diagnostics` of a response (`{ cache_miss_reason: { type } }`, as
 * Claude Code passes it on). The trace keeps only an enumerated value: lowercase letters and underscores, 64 characters
 * at most; anything else (it is not ours to say what it holds) is dropped.
 */
export function cacheMissReason(diagnostics: unknown): string | undefined {
  const reason = (diagnostics as { cache_miss_reason?: unknown } | null | undefined)?.cache_miss_reason;
  const type = typeof reason === 'string' ? reason : (reason as { type?: unknown } | null | undefined)?.type;
  return typeof type === 'string' && /^[a-z_]{1,64}$/.test(type) ? type : undefined;
}

const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning'] as const;
type UsageField = typeof USAGE_FIELDS[number];
const freshUsage = (): AssistantMessage['usage'] => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

/** Anthropic's usage counters, as pi-ai counts them; Claude Code reports cumulative values on each event. */
function applyUsage(usage: AssistantMessage['usage'], u: any) {
  if (!u) return;
  if (u.input_tokens != null) usage.input = u.input_tokens;
  if (u.output_tokens != null) usage.output = u.output_tokens;
  if (u.cache_read_input_tokens != null) usage.cacheRead = u.cache_read_input_tokens;
  if (u.cache_creation_input_tokens != null) usage.cacheWrite = u.cache_creation_input_tokens;
  if (u.cache_creation?.ephemeral_1h_input_tokens != null) usage.cacheWrite1h = u.cache_creation.ephemeral_1h_input_tokens;
  if (u.output_tokens_details?.thinking_tokens != null) usage.reasoning = u.output_tokens_details.thinking_tokens;
}
