// What the diagnostic trace (see ../trace.ts) says about a turn beyond its cache usage: why it failed, how the tool calls of the
// last answer were answered, and a cache that keeps being written. Pure helpers: they hold no conversation text and give only
// enumerated words, counts and short hashes, so everything they return may go into the trace as it is.
import { createHash } from 'node:crypto';
import { constants } from 'node:os';
import { toolId, type Message } from './history.ts';

// ---------------------------------------------------------------- why a turn failed

/** Where a turn was when it failed: the part of `run` it was in, which names the cause when nothing more specific does. */
export type Stage = 'setup' | 'extra-usage' | 'continue' | 'binary' | 'spawn' | 'stream';

/**
 * Gives `error` the enumerated reason the trace records for it (and numbers or words that go with it), and returns it. The
 * error itself, its message included, is untouched and goes where it went; the trace never holds the message.
 */
export function reasoned<E extends Error>(error: E, reason: string, detail: Record<string, string | number> = {}): E {
  // The first reason stays: the code closest to the cause knew it best.
  if (Object.prototype.hasOwnProperty.call(error, 'traceReason')) return error;
  Object.defineProperty(error, 'traceReason', { value: reason, enumerable: false, configurable: true });
  Object.defineProperty(error, 'traceDetail', { value: detail, enumerable: false, configurable: true });
  return error;
}

/** A new error with a reason (see `reasoned`). */
export const failure = (reason: string, message: string, detail: Record<string, string | number> = {}): Error => reasoned(new Error(message), reason, detail);

/** What the trace records of why a turn failed. Only enumerated words and numbers. */
export interface Failure {
  reason: string;
  phase: Stage;
  /** The exit code of a process that exited, or the errno code of one that could not start. */
  code?: number | string;
  /** The signal that ended the process. */
  signal?: string;
  apiStatus?: number;
  apiType?: string;
}

const WORD = /^[a-z][a-z0-9-]{0,39}$/;
const ERRNO = /^E[A-Z0-9]{1,31}$/;
const TYPE = /^[a-z][a-z_]{0,39}$/;
const SIGNAL = /^SIG[A-Z0-9]{1,12}$/;

/** What a failed turn needs from its process to say how it ended. */
export interface Ended {
  /** How it ended, once it has: its exit code and the signal (or, for one that never started, the errno) that ended it. */
  exit?: { code: number | null; signal: string | null };
  /** The errno code of a start that failed (a missing or not executable binary). */
  spawnError?: string;
}

const defaults: Record<Stage, string> = {
  setup: 'setup-failed', 'extra-usage': 'extra-usage-stopped', continue: 'continue-failed', binary: 'binary-unavailable', spawn: 'start-failed', stream: 'unclassified',
};

/** How a process ended, as the trace's fields: a numeric exit code, or a signal when it was ended by one. */
export function exitFields(proc: Ended | undefined): { code?: number; signal?: string } {
  const exit = proc?.exit;
  if (!exit) return {};
  return { ...(exit.code !== null ? { code: exit.code } : {}), ...(exit.signal && SIGNAL.test(exit.signal) ? { signal: exit.signal } : {}) };
}

/**
 * Why a turn failed, as an enumerated reason: an abort, a binary that could not start, a reason the code that raised the error
 * gave it (`reasoned`), a process that exited, a system error, or, last, the part of the turn it was in.
 */
export function classifyFailure(error: unknown, ctx: { aborted: boolean; stage: Stage; proc?: Ended }): Failure {
  const { stage: phase, proc } = ctx;
  if (ctx.aborted) return { reason: 'aborted', phase };
  if (proc?.spawnError && ERRNO.test(proc.spawnError)) return { reason: 'spawn-failed', phase, code: proc.spawnError };
  const e = (error ?? {}) as { traceReason?: unknown; traceDetail?: Record<string, unknown>; code?: unknown; name?: unknown };
  if (typeof e.traceReason === 'string' && WORD.test(e.traceReason)) {
    const detail = e.traceDetail ?? {};
    return {
      reason: e.traceReason, phase,
      ...(e.traceReason === 'process-exited' ? exitFields(proc) : {}),
      ...(typeof detail.apiStatus === 'number' && Number.isInteger(detail.apiStatus) ? { apiStatus: detail.apiStatus } : {}),
      ...(typeof detail.apiType === 'string' && TYPE.test(detail.apiType) ? { apiType: detail.apiType } : {}),
    };
  }
  if (proc?.exit) return { reason: 'process-exited', phase, ...exitFields(proc) };
  if (typeof e.code === 'string' && ERRNO.test(e.code)) return e.code === 'ETIMEDOUT' ? { reason: 'timeout', phase, code: e.code } : { reason: 'system-error', phase, code: e.code };
  if (e.name === 'TimeoutError') return { reason: 'timeout', phase };
  return { reason: defaults[phase], phase };
}

/**
 * An error result of Claude Code as a reason with what the API said, from the result event and its text, which are read here and
 * never kept: `timeout` when it says the request timed out, otherwise `api-error` with the HTTP status and the type of the API's
 * error (`overloaded_error`, `rate_limit_error`, ...) when the text carries them, or the result's own subtype (`error_during_execution`).
 */
export function apiFailure(result: { subtype?: unknown; api_error_status?: unknown }, text: string): { reason: string; detail: Record<string, string | number> } {
  const given = typeof result.api_error_status === 'number' && Number.isInteger(result.api_error_status) && result.api_error_status >= 100 && result.api_error_status < 600 ? result.api_error_status : undefined;
  const written = /API Error:?\s*\(?(\d{3})\b/i.exec(text)?.[1];
  const status = given ?? (written ? Number(written) : undefined);
  const typed = /"type"\s*:\s*"([a-z][a-z_]{0,30}_error)"/.exec(text)?.[1];
  const subtype = typeof result.subtype === 'string' && TYPE.test(result.subtype) && result.subtype !== 'success' ? result.subtype : undefined;
  const type = typed ?? subtype;
  const detail = { ...(status !== undefined ? { apiStatus: status } : {}), ...(type ? { apiType: type } : {}) };
  if (/timed?[ -]?out|timeout/i.test(text) || status === 408 || status === 504) return { reason: 'timeout', detail };
  return { reason: 'api-error', detail };
}

/** The signal a shell reports as exit code `128 + n` (129 is SIGHUP), when the code is one; the process died of it. */
export function impliedSignal(code: number | null | undefined): string | undefined {
  if (typeof code !== 'number' || code <= 128 || code >= 128 + 65) return undefined;
  return Object.entries(constants.signals).find(([, n]) => n === code - 128)?.[0];
}

/**
 * Who ended a process: the `extension` (it stopped, killed or retired it, so there is a cause of its own), `external` (a signal
 * or an exit code of 128 and more, which is how a shell reports a signal: the terminal closing, a kill from outside), or the
 * `process itself` (it left with an exit code, a clean one or an error of its own).
 */
export function endedBy(endCause: string | undefined, exit: { code: number | null; signal: string | null } | undefined): 'extension' | 'external' | 'self' {
  if (endCause) return 'extension';
  if (exit?.signal && SIGNAL.test(exit.signal)) return 'external';
  if (impliedSignal(exit?.code)) return 'external';
  return 'self';
}

// ---------------------------------------------------------------- how the tool calls of an answer were answered

/** The tool calls of the last answer in the conversation and how the results after it answer them, by tool_use id. */
export interface ToolUseAccounting {
  /** Tool calls the last answer made. */
  emitted: number;
  /** Of them, the ones a result after it answers. */
  answered: number;
  /** Of them, the ones no result answers. */
  unmatched: number;
  /** Results that answer none of them. */
  orphans: number;
}

/** Ids as Claude Code writes them: pi's may hold characters its API does not take (see `toolId`). */
export function toolUseAccounting(conversation: readonly Message[]): ToolUseAccounting | undefined {
  let at = -1;
  for (let i = conversation.length - 1; i >= 0; i--) if (conversation[i]?.role === 'assistant') { at = i; break; }
  if (at < 0) return undefined;
  const content = (conversation[at] as { content?: unknown }).content;
  const emitted = new Set<string>();
  for (const c of Array.isArray(content) ? content : []) if (c?.type === 'toolCall') emitted.add(toolId(c.id));
  if (!emitted.size) return undefined;
  const results = conversation.slice(at + 1).flatMap((m) => m?.role === 'toolResult' ? [toolId((m as { toolCallId: string }).toolCallId)] : []);
  const answered = [...emitted].filter((id) => results.includes(id)).length;
  return { emitted: emitted.size, answered, unmatched: emitted.size - answered, orphans: results.filter((id) => !emitted.has(id)).length };
}

// ---------------------------------------------------------------- a cache that keeps being written

/** A turn is part of a plateau when it read less than this share of what it read and wrote... */
export const PLATEAU_READ_SHARE = 0.5;
/** ...and wrote more than this many tokens to the cache. */
export const PLATEAU_MIN_WRITE = 20_000;
/** A plateau is this many such turns of one session in a row. */
export const PLATEAU_STREAK = 2;
/** A plateau event holds a cumulative hash of the conversation every this many messages (and one for the last)... */
export const PLATEAU_CHECKPOINT_STEP = 8;
/** ...and at most this many, the step growing with a longer conversation. */
export const PLATEAU_CHECKPOINTS = 16;
/** Sessions the watch keeps at once; the oldest is forgotten first. */
const WATCHED = 32;

/** Whether a turn's cache usage is a write that dominates: more than `PLATEAU_MIN_WRITE` written and under `PLATEAU_READ_SHARE` of it read. */
export const dominatedByWrites = (read: number, write: number): boolean => write > PLATEAU_MIN_WRITE && read < PLATEAU_READ_SHARE * (read + write);

/**
 * Cumulative hashes of the conversation's fingerprints at some of its messages: `[index, hash]` where the hash is of every message
 * up to and including `index`, so two events whose hashes agree up to a checkpoint and differ after it place the change between them.
 */
export function checkpoints(fps: readonly string[]): [number, string][] {
  const step = Math.max(PLATEAU_CHECKPOINT_STEP, Math.ceil(fps.length / PLATEAU_CHECKPOINTS));
  const hash = createHash('sha256');
  const out: [number, string][] = [];
  fps.forEach((fp, i) => {
    hash.update(`${fp.length}:`);
    hash.update(fp);
    if (i % step === 0 || i === fps.length - 1) out.push([i, hash.copy().digest('hex').slice(0, 12)]);
  });
  return out;
}

/** The index of the first element of `current` that is not what `previous` held (-1 when `previous` is a prefix of it; the length of `current` when it is a prefix of `previous`). */
export function firstDifference(previous: readonly string[], current: readonly string[]): number {
  const common = Math.min(previous.length, current.length);
  for (let i = 0; i < common; i++) if (previous[i] !== current[i]) return i;
  return current.length < previous.length ? current.length : -1;
}

/** What a turn asked, kept to compare the next turn of the session with. */
export interface TurnShape {
  /** What the process had seen at the end of the turn: the conversation and the answer. */
  seen: string[];
  systemKeys: string[];
  systemHash: string;
  toolsHash: string;
  process?: string;
}

/** How a turn differs from the session's last successful one. */
export interface Drift {
  /** The first message that is not what the last turn had (see `firstDifference`). */
  diffIndex: number;
  /** The first system message that differs, or -1. */
  systemDiff: number;
  systemChanged: boolean;
  toolsChanged: boolean;
}

/** The turns of each session whose cache is mostly written, in a row, and how each differs from the one before it. */
export class CacheWatch {
  private last = new Map<string, TurnShape>();
  private streaks = new Map<string, number>();

  /** How a turn about to run differs from the session's last successful one (nothing differs from no turn at all). */
  drift(session: string, now: { fps: readonly string[]; systemKeys: readonly string[]; systemHash: string; toolsHash: string }): Drift {
    const before = this.last.get(session);
    if (!before) return { diffIndex: -1, systemDiff: -1, systemChanged: false, toolsChanged: false };
    return {
      diffIndex: firstDifference(before.seen, now.fps), systemDiff: firstDifference(before.systemKeys, now.systemKeys),
      systemChanged: before.systemHash !== now.systemHash, toolsChanged: before.toolsHash !== now.toolsHash,
    };
  }

  /**
   * A turn of the session ended with this cache usage (`shape` is what it asked): the turns in a row that were mostly written
   * now, and whether it ran in another process than the turn before it. A turn that moved no cache at all (a failed one) is
   * not counted and changes nothing.
   */
  end(session: string, read: number, write: number, shape: TurnShape): { streak: number; newProcess: boolean } {
    if (!(read + write > 0)) return { streak: this.streaks.get(session) ?? 0, newProcess: false };
    const before = this.last.get(session);
    const streak = dominatedByWrites(read, write) ? (this.streaks.get(session) ?? 0) + 1 : 0;
    this.last.delete(session);
    this.streaks.delete(session);
    this.last.set(session, shape);
    this.streaks.set(session, streak);
    for (const old of this.last.keys()) { if (this.last.size <= WATCHED) break; this.last.delete(old); this.streaks.delete(old); }
    return { streak, newProcess: before !== undefined && before.process !== shape.process };
  }
}
