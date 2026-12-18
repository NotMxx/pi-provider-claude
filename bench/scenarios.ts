// The scenarios that follow the conversation, and the pure part of each: the scripted answers, what is counted from the requests and from the
// wrapper's log, and the record each run leaves in the results. The conversation itself is in `scenario.ts`; `measure.ts` runs all of them.
//
//   email   the first two prompts of the conversation; counts the request bodies that hold the sign-in's account email
//   quit    the same two prompts, then pi is closed: which `claude` processes are still running 5 s later
//   abort   a prompt whose answer is held open, an RPC abort in the middle of it, then another prompt: does it complete, and how many processes run
//   rounds  one prompt whose answer asks for 8 tool calls, one per answer, before it answers in text
import { readFileSync } from 'node:fs';
import type { Captured, Reply } from '../test/conformance/mock-api.ts';
import type { Host } from './hosts.ts';
import { readToolName, FILE_NAMES, lastUserText } from './scenario.ts';

export const SCENARIOS = ['conversation', 'email', 'quit', 'abort', 'rounds'] as const;
export type ScenarioId = (typeof SCENARIOS)[number];
export type ExtraScenario = Exclude<ScenarioId, 'conversation'>;

/** The tag in each scenario's prompts, which the scripted API reads to choose its answer. */
export const MARK = { abort: '[bench-abort]', after: '[bench-after]', rounds: '[bench-rounds]' } as const;

/** How many tool calls the many-rounds scenario asks for, one per answer. */
export const ROUNDS = 8;
/** How long after pi has exited the `claude` processes are counted. */
export const QUIT_WAIT_MS = 5000;

export const ABORT_PROMPT = `${MARK.abort} Describe both files in detail.`;
export const AFTER_ABORT_PROMPT = `${MARK.after} Are you still there?`;
export const AFTER_ABORT_REPLY = 'Still here after the abort.';
export const ROUNDS_PROMPT = `${MARK.rounds} Read the notes, one file at a time, as many times as you need.`;
export const FINAL_ROUNDS_REPLY = 'All the rounds are done.';

const OK: Reply = { blocks: [{ type: 'text', text: 'OK' }] };

/** The marker of `markers` whose last occurrence in `text` is the latest (a history that holds several still ends with the newest prompt). */
export function latestMarker<T extends string>(text: string, markers: readonly T[]): T | undefined {
  let best: T | undefined;
  let at = -1;
  for (const marker of markers) {
    const i = text.lastIndexOf(marker);
    if (i > at) { at = i; best = marker; }
  }
  return best;
}

/**
 * The abort scenario's answers: the first prompt gets some text and then the answer is held open (see `hold` in the scripted API), so the turn is
 * in the middle of its answer; the prompt after the abort gets a complete one. A request that does not offer the `read` tool (a title, a quota
 * check) is answered "OK".
 */
export function replyForAbort(request: Captured): Reply {
  if (!readToolName(request.body)) return OK;
  const marker = latestMarker(lastUserText(request.body), [MARK.abort, MARK.after]);
  if (marker === MARK.abort) return { blocks: [{ type: 'text', text: 'Looking at the first file. ' }], hold: true };
  if (marker === MARK.after) return { blocks: [{ type: 'text', text: AFTER_ABORT_REPLY }] };
  return OK;
}

/** The `tool_result` blocks in every message of the request: how many tool calls have been answered. */
export function toolResultCount(body: any): number {
  let count = 0;
  for (const message of body.messages ?? []) {
    if (Array.isArray(message?.content)) count += message.content.filter((block: any) => block?.type === 'tool_result').length;
  }
  return count;
}

/** Whether the request belongs to the many-rounds turn: its history holds the scenario's prompt. */
const inRoundsTurn = (body: any): boolean => JSON.stringify(body.messages ?? []).includes(MARK.rounds);

/**
 * The many-rounds scenario's answers: one `read` call per answer (a different file each time, a new id each time) until `ROUNDS` results are
 * back, then text. A request that does not offer the `read` tool, or is not part of the turn, is answered "OK", which ends the turn early.
 */
export function replyForRounds(request: Captured): Reply {
  const name = readToolName(request.body);
  if (!name || !inRoundsTurn(request.body)) return OK;
  const done = toolResultCount(request.body);
  if (done >= ROUNDS) return { blocks: [{ type: 'text', text: FINAL_ROUNDS_REPLY }] };
  return { blocks: [{ type: 'tool_use', id: `toolu_rounds_${done + 1}`, name, input: { path: FILE_NAMES[done % FILE_NAMES.length] } }] };
}

export interface RoundsOutcome {
  /** Requests of the turn (those whose history holds the scenario's prompt). */
  requests: number;
  /** The tool results the API got back: the most in any request. */
  rounds: number;
  /** Whether every request of the turn offered the `read` tool (false when there was none). */
  offeredEvery: boolean;
  /** The fewest tools any request of the turn offered. */
  minTools: number;
}

/** What the API saw of the many-rounds turn, from every Messages request body it captured, in order. */
export function roundsOutcome(bodies: any[]): RoundsOutcome {
  const turn = bodies.filter(inRoundsTurn);
  return {
    requests: turn.length,
    rounds: Math.max(0, ...turn.map(toolResultCount)),
    offeredEvery: turn.length > 0 && turn.every((body) => readToolName(body) !== undefined),
    minTools: turn.length ? Math.min(...turn.map((body) => body.tools?.length ?? 0)) : 0,
  };
}

/** How many of the request bodies contain the account's email address (exactly as written, anywhere in the body). */
export function emailCounts(bodies: any[], email: string): { requests: number; withEmail: number } {
  return { requests: bodies.length, withEmail: bodies.filter((body) => JSON.stringify(body).includes(email)).length };
}

export interface WrapperLog {
  starts: Array<{ at: number; pid: number; flags: string }>;
}

/**
 * The wrapper's log (`wrapper.ts`): `<ns>\tstart\t<pid>\t<flag names>` when the real `claude` is started, with the pid it runs as.
 * Exits are not logged (the wrapper `exec`s the binary). Times are milliseconds. A line that is not a start is skipped.
 */
export function parseWrapperLog(text: string): WrapperLog {
  const log: WrapperLog = { starts: [] };
  for (const line of text.split('\n')) {
    const [ns, kind, pid, rest = ''] = line.split('\t');
    if (!/^\d+$/.test(ns ?? '') || !/^\d+$/.test(pid ?? '')) continue;
    if (kind === 'start') log.starts.push({ at: Number(ns) / 1e6, pid: Number(pid), flags: rest.trim() });
  }
  return log;
}

/** Whether the process is still running: it has a `/proc` entry whose state is not zombie (exited, waiting to be collected) or dead. */
export function isRunning(pid: number, proc = '/proc'): boolean {
  try {
    const stat = readFileSync(`${proc}/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state !== '' && state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

/** Fields every scenario record has. `starts` holds the flag names of each `claude` start of the run, in order. */
interface Base { host: Host; project: string; variant: string; repeat: number; ok: boolean; error?: string; starts: string[] }

export interface EmailRecord extends Base {
  scenario: 'email';
  /** Messages requests the API captured, and how many of their bodies hold the account email. */
  counts: { requests: number; withEmail: number };
}

export interface QuitRecord extends Base {
  scenario: 'quit';
  counts: {
    /** Every `claude` process started (conversation and probes). */
    started: number;
    /** Of the processes started, how many were running when pi had exited, and 5 s later. */
    runningAtExit: number; runningAfter5s: number;
    piExit: number | null;
  };
}

export interface AbortRecord extends Base {
  scenario: 'abort';
  counts: {
    /** pi had shown some of the answer's text when the abort was sent. The scripted API's answer was open (held) either way: the request had reached it. */
    textShown: boolean;
    /** pi accepted the abort and the turn ended (settled) within the time allowed. */
    abortSettled: boolean;
    /** The prompt after the abort ended with the scripted answer, within the time allowed. */
    nextCompleted: boolean;
    /** How that turn ended (`stop`, `error`, `aborted`...), or `none` when it did not end. */
    nextStopReason: string;
    /** Conversation processes started in all, and the ones that were running when the abort had settled, when the next prompt had completed, and 5 s after pi exited. */
    sessionsStarted: number; runningAfterAbort: number; runningAfterNext: number; runningAfterExit5s: number;
  };
}

export interface RoundsRecord extends Base {
  scenario: 'rounds';
  counts: RoundsOutcome & {
    /** The final text answer reached pi. */
    answered: boolean;
    /** How the turn ended in pi (`stop`, `error`, `aborted`...). */
    ended: string;
    /** `claude` processes that ran a conversation, and probes, started from the prompt until the turn ended. */
    sessionsDuringTurn: number; probesDuringTurn: number;
  };
}

export type ScenarioRecord = EmailRecord | QuitRecord | AbortRecord | RoundsRecord;

/**
 * Whether a pi RPC event shows the first words of an answer: a `message_update` whose `assistantMessageEvent` is a non-empty text delta.
 * pi's RPC `message_update` carries only `type`, `usage` and `assistantMessageEvent`, never the message itself.
 */
export function isFirstWords(event: { readonly [key: string]: unknown }): boolean {
  const e = event.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
  return event.type === 'message_update' && e?.type === 'text_delta' && typeof e.delta === 'string' && e.delta.length > 0;
}
