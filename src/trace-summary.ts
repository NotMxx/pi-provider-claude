// Reads a session's trace (see trace.ts) back for `/claude-trace`: turns, cache usage, new processes with their reasons,
// cache breaks and process ends. Pure: it takes the file's text and gives text, and it only ever sees the metadata the
// trace holds. Lines that are not events are ignored and counted.
import { BILLING_WAIT_MS, PLATEAU_STREAK } from './provider/observe.ts';

/**
 * A call is a cache break when it did not read more than `BREAK_MIN_TOKENS` tokens, and more than `BREAK_MIN_SHARE` of them, of
 * what the call before it had cached (its cache read plus what it wrote). What a call writes beyond that is the conversation growing.
 */
export const BREAK_MIN_TOKENS = 10_000;
export const BREAK_MIN_SHARE = 0.25;
/** How long a cache entry lives (the 1-hour cache): a call after longer than this idle found it gone, whatever the extension did. */
export const CACHE_LIFETIME_MS = 3_600_000;
/** How many new processes and breaks the text lists; the rest are counted. */
const LISTED = 20;

export interface NewProcess { t: string; process: string; reasons: string[] }
/**
 * `tokens`: the tokens the call did not read of what the call before had cached; `written`: what it wrote; `expired`: the call came
 * more than an hour after the one before, so the cache was gone by time; `cacheMissReason`: what the API itself said about the miss.
 */
export interface CacheBreak { t: string; tokens: number; written: number; expired: boolean; reasons: string[]; cacheMissReason?: string }

/** The number of values, their median and their 90th percentile (nearest rank). */
export interface Stat { n: number; median: number; p90: number }

/**
 * An idle compaction (see idle-compaction.ts): `outcome` is `compacted`, `cancelled` or `failed` (`?` for anything else),
 * `reason` the enumerated one when there is one, `tokensBefore` the context it summarized, the cache usage of its summary
 * turn when it had one, and `ms` how long it took.
 */
export interface IdleCompactionRecord { t: string; outcome: string; reason?: string; tokensBefore: number; cacheRead?: number; cacheWrite?: number; ms: number }

/** A turn that failed: when, the enumerated reason (`?` for any other word) and the numbers and words that go with it. */
export interface ErrorTurn { t: string; reason: string; detail: string }

/** A cache plateau (see provider/observe.ts): turns in a row that mostly wrote the cache, and what differed from the turn before. */
export interface PlateauRecord {
  t: string; streak: number; read: number; write: number; newProcess: boolean; systemChanged: boolean; toolsChanged: boolean;
  /** The first message that is not what the last turn had (-1: none; the history was only added to). */
  diffIndex: number;
}

/** A process the extension did not end: what it left with. */
export interface ExternalEnd { t: string; process: string; code?: number; signal?: string; impliedSignal?: string }

export interface ToolUseTotals { turns: number; emitted: number; answered: number; unmatched: number; orphans: number; byId: number; byArgs: number; refused: number }

export interface BinaryTotals {
  lockWaits: number; tookOver: number; timedOut: number; longestWaitMs: number; usesRegistered: number; recordsSwept: number; foldersRemoved: number;
}

export interface TraceSummary {
  turns: number;
  cacheRead: number;
  cacheWrite: number;
  newProcesses: NewProcess[];
  breaks: CacheBreak[];
  /** The tokens the break calls did not read. */
  tokensLost: number;
  /** The calls of conversations (not one-shot calls, not failed ones in the times): how many, in how many prompts, the tool rounds per prompt, the time spent and the time by kind. */
  calls: { count: number; prompts: number; toolRounds: number; perPrompt?: { median: number; mean: number; most: number }; totalMs: number; kinds: { toolRound?: Stat; answer?: Stat; newProcess?: Stat } };
  /** The phase times of the turns that recorded them (see trace.ts), and how the billing waits ended. */
  phases: { send?: Stat; firstText?: Stat; billing?: Stat; settle?: Stat; billingEnds: Record<string, number>; slowestBillingMs?: number };
  /** The calls with no tools (a reviewer, a compaction): how many, and the cache they read and wrote. */
  oneShot: { calls: number; cacheRead: number; cacheWrite: number };
  /** The conversation processes that ended and said their age and calls (one-shot processes are left out), and their memory when the extension stopped them. */
  processes: { timed: number; medianAgeMs: number; longestAgeMs: number; medianCalls?: number; mostCalls?: number; sampled: number; medianRssKb: number; largestRssKb: number };
  /** The responses billed to Extra Usage, by mode and decision. */
  extraUsage: Record<string, number>;
  /** Process ends by cause. */
  ends: Record<string, number>;
  /** The idle compactions, in order. */
  idleCompactions: IdleCompactionRecord[];
  /** Failed turns by reason, and each of them. */
  errors: Record<string, number>;
  errorTurns: ErrorTurn[];
  /** How the tool calls of answers were answered (the `tool-use` events, summed). */
  toolUse: ToolUseTotals;
  plateaus: PlateauRecord[];
  /** Who ended the processes (`extension`, `external`, `self`), and those that were ended from outside. */
  endedBy: Record<string, number>;
  externalEnds: ExternalEnd[];
  /** The binary events, summed. */
  binary: BinaryTotals;
  /** The API-equivalent cost of the turns that had one; `unpricedTurns`: answered turns with no price (priced false, or no `priced` field). */
  cost: { total: number; pricedTurns: number; unpricedTurns: number };
  /** The latest percent used of the 5-hour and the weekly plan window that a turn's end carried (a window no turn had a figure for is absent). */
  plan: { fiveHourPercent?: number; weekPercent?: number };
  /** The system-prompt reminders sent to warm or resumed processes: how many, their characters in all, and the largest. */
  reminders: { count: number; chars: number; largest?: { t: string; chars: number } };
  /** How long the new processes took from spawn to ready, for those that said (`readyMs`): the median, and the slowest. */
  starts: { count: number; medianMs: number; slowest?: { t: string; process: string; ms: number } };
  /** Lines that were not events. */
  malformed: number;
  /** The file was cut at its size limit. */
  truncated: boolean;
}

/**
 * `resume`: how a new process got its conversation: `native resume` (and which system prompt it started with), or `rebuilt: <why no native resume>`.
 * `why`: what a new process with no skip to explain it can say of why there was no warm process (see `explainNewProcess`).
 */
interface Turn { t: string; skips: string[]; decision?: string; miss?: string; resume?: string; model?: string; oneShot: boolean; why?: string }

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0;
const str = (v: unknown) => typeof v === 'string' ? v : '?';

/** A skip event as a reason: its enumerated reason with the detail the event holds. */
function skipReason(e: Record<string, unknown>): string {
  const reason = str(e.reason);
  if (Array.isArray(e.changed) && e.changed.length) return `${reason} (${e.changed.map(String).join(', ')})`;
  if (typeof e.index === 'number') return `${reason} (first difference at message ${e.index})`;
  const roles = Array.isArray(e.roles) && e.roles.length ? e.roles.map(String).join(', ') : '';
  // Counts of why a new input could not continue the process (metadata only; traces from before them have none).
  const counts = [e.awaiting, e.matched, e.unmatched].every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0)
    ? `awaiting ${e.awaiting} tool result${e.awaiting === 1 ? '' : 's'}, ${e.matched} matched, ${e.unmatched} not` : '';
  const detail = [roles, counts].filter(Boolean).join('; ');
  return detail ? `${reason} (${detail})` : reason;
}

const missNote = (turn: Turn) => `${turn.resume ? ` (${turn.resume})` : ''}${turn.miss ? ` (context notes: ${turn.miss})` : ''}`;

const OUTCOMES = ['compacted', 'cancelled', 'failed'];
const WORD = /^[a-z][a-z0-9-]{0,39}$/;
const TYPE = /^[a-z][a-z_]{0,39}$/;
const SIGNAL = /^SIG[A-Z0-9]{1,12}$/;
const whole = (v: unknown) => typeof v === 'number' && Number.isInteger(v) ? v : undefined;

/** The numbers and words that go with a failed turn's reason; enumerated values only. */
function errorDetail(e: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof e.phase === 'string' && WORD.test(e.phase)) parts.push(e.phase);
  if (typeof e.code === 'number' && Number.isInteger(e.code)) parts.push(`code ${e.code}`);
  else if (typeof e.code === 'string' && /^E[A-Z0-9]{1,31}$/.test(e.code)) parts.push(e.code);
  if (typeof e.signal === 'string' && SIGNAL.test(e.signal)) parts.push(e.signal);
  if (whole(e.apiStatus) !== undefined) parts.push(`status ${e.apiStatus}`);
  if (typeof e.apiType === 'string' && TYPE.test(e.apiType)) parts.push(e.apiType);
  return parts.join(', ');
}
const counter = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** An idle compaction event as a record: enumerated values only, anything else is not ours to show. */
function idleCompaction(t: string, e: Record<string, unknown>): IdleCompactionRecord {
  const cacheRead = counter(e.cacheRead), cacheWrite = counter(e.cacheWrite);
  return {
    t, outcome: typeof e.outcome === 'string' && OUTCOMES.includes(e.outcome) ? e.outcome : '?',
    ...(typeof e.reason === 'string' && /^[a-z-]{1,32}$/.test(e.reason) ? { reason: e.reason } : {}),
    tokensBefore: num(e.tokensBefore),
    ...(cacheRead !== undefined && cacheWrite !== undefined ? { cacheRead, cacheWrite } : {}),
    ms: num(e.duration),
  };
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROCESS_ID = /^[A-Za-z0-9-]{1,40}$/;
/** How the trace's causes of a process end read in the summary; any other enumerated word is shown as it is. */
const CAUSE_WORDS: Record<string, string> = {
  'idle-timeout': 'idle timeout', 'service-closed': 'pi closing or restarting', abort: 'an abort', error: 'an error', 'pool-eviction': 'pool eviction', 'logged-out': 'a sign-out',
};

/** A time as it reads best: milliseconds, seconds, minutes (up to two hours) or hours. */
export function span(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 2 * 3600_000) return `${Math.round(ms / 60_000)} min`;
  return `${(ms / 3600_000).toFixed(1)} h`;
}
const plain = (n: number) => String(Number(n.toFixed(1)));
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const stat = (values: number[]): Stat | undefined => {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, median: median(sorted), p90: sorted[Math.ceil(0.9 * sorted.length) - 1]! };
};
const timeOf = (t: string) => { const ms = Date.parse(t); return Number.isFinite(ms) ? ms : undefined; };

/** A process end that explains the next new process: the last one of a conversation process. */
interface EndedProcess { t: string; process: string; cause: string; ageMs?: number; calls?: number }

/**
 * Why a new process had no warm process to continue, from the last conversation process that ended before it and the time since the
 * call before it. Metadata the trace already holds: the cause word, the process's age and calls, and the times of the events.
 */
function explainNewProcess(turn: Turn, ended: EndedProcess | undefined, lastCall: { endMs: number } | undefined): string | undefined {
  const at = timeOf(turn.t);
  const parts: string[] = [];
  if (ended) {
    const age = ended.ageMs !== undefined ? `after ${span(ended.ageMs)}` : '';
    const calls = ended.calls !== undefined ? `${ended.calls} call${ended.calls === 1 ? '' : 's'}` : '';
    const detail = [age, calls].filter(Boolean).join(', ');
    const when = at !== undefined && timeOf(ended.t) !== undefined ? `, ${span(Math.max(0, at - timeOf(ended.t)!))} before this call` : '';
    parts.push(`previous process ${ended.process} ended by ${CAUSE_WORDS[ended.cause] ?? ended.cause}${detail ? ` (${detail})` : ''}${when}`);
  } else if (lastCall) parts.push('no process end recorded');
  if (lastCall && at !== undefined) parts.push(`${span(Math.max(0, at - lastCall.endMs))} since the last call`);
  return parts.length ? `no warm process: ${parts.join('; ')}` : undefined;
}

export function summarizeTrace(text: string): TraceSummary {
  const summary: TraceSummary = {
    turns: 0, cacheRead: 0, cacheWrite: 0, newProcesses: [], breaks: [], tokensLost: 0, ends: {}, idleCompactions: [], errors: {}, errorTurns: [],
    calls: { count: 0, prompts: 0, toolRounds: 0, totalMs: 0, kinds: {} }, phases: { billingEnds: {} }, oneShot: { calls: 0, cacheRead: 0, cacheWrite: 0 },
    processes: { timed: 0, medianAgeMs: 0, longestAgeMs: 0, sampled: 0, medianRssKb: 0, largestRssKb: 0 }, extraUsage: {},
    toolUse: { turns: 0, emitted: 0, answered: 0, unmatched: 0, orphans: 0, byId: 0, byArgs: 0, refused: 0 }, plateaus: [], endedBy: {}, externalEnds: [],
    binary: { lockWaits: 0, tookOver: 0, timedOut: 0, longestWaitMs: 0, usesRegistered: 0, recordsSwept: 0, foldersRemoved: 0 },
    cost: { total: 0, pricedTurns: 0, unpricedTurns: 0 }, plan: {}, reminders: { count: 0, chars: 0 }, starts: { count: 0, medianMs: 0 }, malformed: 0, truncated: false,
  };
  const startTimes: number[] = [];
  const created: { t: string; process: string; turn: Turn }[] = [];
  let turn: Turn = { t: '?', skips: [], oneShot: false };
  // The conversation's last answered call (what the next one is measured against), and the last conversation process that ended.
  let previous: { read: number; write: number; endMs: number; model?: string } | undefined;
  let lastEnded: EndedProcess | undefined;
  // The calls of conversations: tool rounds in the prompt that is running, per finished prompt, and the times by kind.
  let rounds = 0, running = false;
  const perPrompt: number[] = [];
  const kinds: Record<'toolRound' | 'answer' | 'newProcess', number[]> = { toolRound: [], answer: [], newProcess: [] };
  const phase: Record<'send' | 'firstText' | 'billing' | 'settle', number[]> = { send: [], firstText: [], billing: [], settle: [] };
  const ages: number[] = [], processCalls: number[] = [], memory: number[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let e: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.event !== 'string') throw new Error('not an event');
      e = parsed;
    } catch {
      summary.malformed++;
      continue;
    }
    const t = str(e.t);
    switch (e.event) {
      case 'turn':
        summary.turns++;
        turn = { t, skips: [], oneShot: e.oneShot === true || e.tools === 0, ...(typeof e.model === 'string' && MODEL.test(e.model) ? { model: e.model } : {}) };
        break;
      case 'skip': turn.skips.push(skipReason(e)); break;
      case 'decision':
        turn.decision = str(e.decision);
        if (typeof e.contextMiss === 'string') turn.miss = e.contextMiss;
        // Enumerated values only: anything else is not ours to show.
        if (e.resume === 'native') {
          // Which system prompt the resumed process started with (`kept`: the previous process's), and why the current one.
          const miss = typeof e.systemMiss === 'string' && /^[a-z-]{1,32}$/.test(e.systemMiss) ? `: ${e.systemMiss}` : '';
          turn.resume = `native resume${e.system === 'kept' ? ', system prompt kept' : e.system === 'current' ? `, system prompt current${miss}` : ''}`;
        }
        else if (e.resume === 'rebuilt') turn.resume = typeof e.nativeMiss === 'string' && /^[a-z-]{1,32}$/.test(e.nativeMiss) ? `rebuilt: ${e.nativeMiss}` : 'rebuilt';
        if (e.decision === 'new-process') {
          // A one-shot call has a process of its own that no conversation's warm process could have been; a skip already says why.
          if (!turn.oneShot && !turn.skips.length) turn.why = explainNewProcess(turn, lastEnded, previous);
          created.push({ t, process: str(e.process), turn });
          const ms = counter(e.readyMs);
          if (ms !== undefined && ms >= 0) {
            startTimes.push(ms);
            if (!summary.starts.slowest || ms > summary.starts.slowest.ms) summary.starts.slowest = { t, process: str(e.process), ms };
          }
        }
        {
          const chars = counter(e.reminderChars);
          if (chars !== undefined && chars > 0) {
            summary.reminders.count++;
            summary.reminders.chars += chars;
            if (!summary.reminders.largest || chars > summary.reminders.largest.chars) summary.reminders.largest = { t, chars };
          }
        }
        break;
      case 'turn-end': {
        const read = num(e.cacheRead), written = num(e.cacheWrite);
        const failed = typeof e.reason === 'string' || e.stopReason === 'error' || e.stopReason === 'aborted';
        const oneShot = e.oneShot === true || turn.oneShot;
        if (typeof e.reason === 'string') {
          const reason = WORD.test(e.reason) ? e.reason : '?';
          summary.errors[reason] = (summary.errors[reason] ?? 0) + 1;
          summary.errorTurns.push({ t, reason, detail: reason === '?' ? '' : errorDetail(e) });
        }
        // A turn that answered with no `priced` field (from before the cost, or with it off) was not priced; a failed turn has nothing to price.
        if (e.priced === true) { summary.cost.pricedTurns++; summary.cost.total += num(e.cost); }
        else if (e.priced === false || (typeof e.reason !== 'string' && e.priced === undefined)) summary.cost.unpricedTurns++;
        summary.cacheRead += read;
        summary.cacheWrite += written;
        for (const key of ['fiveHourPercent', 'weekPercent'] as const) { const percent = counter(e[key]); if (percent !== undefined && percent >= 0) summary.plan[key] = percent; }
        // The phase times the turn recorded (whole milliseconds), and how its billing wait ended.
        for (const [key, field] of [['send', 'sendMs'], ['firstText', 'firstTextMs'], ['billing', 'billingMs'], ['settle', 'settleMs']] as const) {
          const ms = counter(e[field]);
          if (ms !== undefined && ms >= 0) phase[key].push(ms);
        }
        if (typeof e.billingEnd === 'string' && WORD.test(e.billingEnd) && counter(e.billingMs) !== undefined) {
          summary.phases.billingEnds[e.billingEnd] = (summary.phases.billingEnds[e.billingEnd] ?? 0) + 1;
          summary.phases.slowestBillingMs = Math.max(summary.phases.slowestBillingMs ?? 0, num(e.billingMs));
        }
        if (oneShot) {
          // A call with no tools is its own conversation: it is no loss of the conversation's cache, and not one of its calls.
          if (!failed) { summary.oneShot.calls++; summary.oneShot.cacheRead += read; summary.oneShot.cacheWrite += written; }
          break;
        }
        // The conversation's calls: a prompt is a run of calls that ends with one that is not a tool round.
        const calls = summary.calls, ms = counter(e.ms);
        calls.count++;
        if (ms !== undefined && ms >= 0) calls.totalMs += ms;
        running = true;
        if (e.stopReason === 'toolUse') { calls.toolRounds++; rounds++; } else { calls.prompts++; perPrompt.push(rounds); rounds = 0; running = false; }
        if (failed) break;
        if (ms !== undefined && ms >= 0) kinds[turn.decision === 'new-process' ? 'newProcess' : e.stopReason === 'toolUse' ? 'toolRound' : 'answer'].push(ms);
        // Measured against the call before: what it had cached (read plus written) and this call did not read.
        const endMs = timeOf(t);
        const model = typeof e.model === 'string' && MODEL.test(e.model) ? e.model : turn.model;
        if (previous) {
          const before = previous.read + previous.write, lost = before - read;
          if (lost > BREAK_MIN_TOKENS && lost > BREAK_MIN_SHARE * before) {
            const began = timeOf(turn.t);
            const expired = began !== undefined && began - previous.endMs > CACHE_LIFETIME_MS;
            summary.breaks.push({
              t, tokens: lost, written, expired,
              reasons: [
                ...(expired ? ['expired by time: idle for more than an hour, the cache lasts 1 hour'] : []),
                ...(model && previous.model && model !== previous.model ? [`model changed (${previous.model} to ${model})`] : []),
                ...turn.skips, ...(turn.why ? [turn.why] : []), ...(turn.decision ? [`${turn.decision}${missNote(turn)}`] : []),
              ],
              ...(typeof e.cacheMissReason === 'string' && /^[a-z_]{1,64}$/.test(e.cacheMissReason) ? { cacheMissReason: e.cacheMissReason } : {}),
            });
            summary.tokensLost += lost;
          }
        }
        if (endMs !== undefined) previous = { read, write: written, endMs, ...(model ? { model } : {}) };
        break;
      }
      case 'usage':
        // The plan windows of a report: a turn's end that carries the percents is later or earlier than this one, and the latest figure wins.
        if (Array.isArray(e.windows)) {
          for (const w of e.windows) {
            const percent = w && typeof w === 'object' ? counter((w as Record<string, unknown>).percent) : undefined;
            if (percent === undefined || percent < 0) continue;
            const window = (w as Record<string, unknown>).window;
            if (window === 'five_hour') summary.plan.fiveHourPercent = percent;
            else if (window === 'seven_day') summary.plan.weekPercent = percent;
          }
        }
        break;
      case 'process-end': {
        const cause = str(e.cause);
        summary.ends[cause] = (summary.ends[cause] ?? 0) + 1;
        if (e.oneShot !== true) {
          const age = counter(e.ageMs), calls = counter(e.calls), rss = counter(e.rssKb);
          if (age !== undefined && age >= 0) ages.push(age);
          if (calls !== undefined && calls >= 0) processCalls.push(calls);
          if (rss !== undefined && rss >= 0) memory.push(rss);
          lastEnded = {
            t, process: typeof e.process === 'string' && PROCESS_ID.test(e.process) ? e.process : '?', cause: WORD.test(cause) ? cause : '?',
            ...(age !== undefined && age >= 0 ? { ageMs: age } : {}), ...(calls !== undefined && calls >= 0 ? { calls } : {}),
          };
        }
        if (e.by === 'extension' || e.by === 'external' || e.by === 'self') {
          summary.endedBy[e.by] = (summary.endedBy[e.by] ?? 0) + 1;
          if (e.by === 'external') {
            summary.externalEnds.push({
              t, process: str(e.process), code: whole(e.code), signal: typeof e.signal === 'string' && SIGNAL.test(e.signal) ? e.signal : undefined,
              impliedSignal: typeof e.impliedSignal === 'string' && SIGNAL.test(e.impliedSignal) ? e.impliedSignal : undefined,
            });
          }
        }
        break;
      }
      case 'extra-usage': {
        const word = (v: unknown) => typeof v === 'string' && WORD.test(v) ? v : '?';
        const key = `${word(e.mode)} ${word(e.decision)}`;
        summary.extraUsage[key] = (summary.extraUsage[key] ?? 0) + 1;
        break;
      }
      case 'tool-use': {
        const u = summary.toolUse;
        u.turns++;
        u.emitted += num(e.emitted); u.answered += num(e.answered); u.unmatched += num(e.unmatched); u.orphans += num(e.orphans);
        u.byId += num(e.byId); u.byArgs += num(e.byArgs); u.refused += num(e.refused);
        break;
      }
      case 'cache-plateau':
        summary.plateaus.push({
          t, streak: num(e.streak), read: num(e.read), write: num(e.write), newProcess: e.newProcess === true,
          systemChanged: e.systemChanged === true, toolsChanged: e.toolsChanged === true, diffIndex: whole(e.diffIndex) ?? -1,
        });
        break;
      case 'binary-lock': {
        const b = summary.binary;
        b.lockWaits++;
        if (e.tookOver === true) b.tookOver++;
        if (e.outcome === 'timeout') b.timedOut++;
        b.longestWaitMs = Math.max(b.longestWaitMs, num(e.waitMs));
        break;
      }
      case 'binary-use': summary.binary.usesRegistered++; summary.binary.recordsSwept += num(e.swept); break;
      case 'binary-clean': summary.binary.foldersRemoved += num(e.removedFolders); summary.binary.recordsSwept += num(e.sweptRecords); break;
      case 'idle-compaction': summary.idleCompactions.push(idleCompaction(t, e)); break;
      case 'truncated': summary.truncated = true; break;
    }
  }
  summary.starts.count = startTimes.length;
  if (startTimes.length) summary.starts.medianMs = median(startTimes);
  // A prompt that is still running (its last call was a tool round) is one too.
  if (running) { summary.calls.prompts++; perPrompt.push(rounds); }
  if (perPrompt.length) summary.calls.perPrompt = { median: median(perPrompt), mean: perPrompt.reduce((a, b) => a + b, 0) / perPrompt.length, most: Math.max(...perPrompt) };
  summary.calls.kinds = { ...(stat(kinds.toolRound) ? { toolRound: stat(kinds.toolRound)! } : {}), ...(stat(kinds.answer) ? { answer: stat(kinds.answer)! } : {}), ...(stat(kinds.newProcess) ? { newProcess: stat(kinds.newProcess)! } : {}) };
  for (const key of ['send', 'firstText', 'billing', 'settle'] as const) { const s = stat(phase[key]); if (s) summary.phases[key] = s; }
  if (ages.length) { summary.processes.timed = ages.length; summary.processes.medianAgeMs = median(ages); summary.processes.longestAgeMs = Math.max(...ages); }
  if (processCalls.length) { summary.processes.medianCalls = median(processCalls); summary.processes.mostCalls = Math.max(...processCalls); }
  if (memory.length) { summary.processes.sampled = memory.length; summary.processes.medianRssKb = median(memory); summary.processes.largestRssKb = Math.max(...memory); }
  for (const { t, process, turn } of created) {
    const reasons = turn.skips.length ? [...turn.skips] : [turn.why ?? 'no warm process'];
    reasons[reasons.length - 1] += missNote(turn) + (turn.oneShot ? ' (one-shot call)' : '');
    summary.newProcesses.push({ t, process, reasons });
  }
  return summary;
}

const count = (n: number) => n.toLocaleString('en-US');
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** What differed at a plateau's turn from the one before it, in words. */
function plateauWhy(p: PlateauRecord): string {
  const parts = [
    ...(p.diffIndex >= 0 ? [`first difference at message ${p.diffIndex}`] : []), ...(p.newProcess ? ['new process'] : []),
    ...(p.systemChanged ? ['system prompt changed'] : []), ...(p.toolsChanged ? ['tools changed'] : []),
  ];
  return parts.join('; ') || 'history only added to, same process';
}

function toolUseLine(u: ToolUseTotals): string {
  const matched = u.byId + u.byArgs;
  return `Tool uses: ${u.emitted} emitted, ${u.answered} answered (${matched} matched: ${u.byId} by id, ${u.byArgs} by name and arguments), ${u.unmatched} unmatched, ${u.orphans} orphan result${u.orphans === 1 ? '' : 's'}, ${u.refused} refused`;
}

function binaryLine(b: BinaryTotals): string | undefined {
  if (!b.lockWaits && !b.usesRegistered && !b.recordsSwept && !b.foldersRemoved) return undefined;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return `Binary: ${plural(b.lockWaits, 'lock wait')} (${b.tookOver} taken over, ${b.timedOut} timed out, longest ${(b.longestWaitMs / 1000).toFixed(1)} s), ` +
    `${plural(b.usesRegistered, 'use')} registered, ${plural(b.recordsSwept, 'dead record')} swept, ${plural(b.foldersRemoved, 'folder')} removed`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The time lines: calls and prompts, the call time by kind, and what the billing wait can cost. */
function timeLines(c: TraceSummary['calls']): string[] {
  if (!c.count) return [];
  const kind = (label: string, s?: Stat) => s ? [`${label} ${span(s.median)} / ${span(s.p90)} (${plural(s.n, 'call')})`] : [];
  const times = [...kind('tool round', c.kinds.toolRound), ...kind('answer', c.kinds.answer), ...kind('new process', c.kinds.newProcess)];
  return [
    `Calls: ${c.count} in ${plural(c.prompts, 'prompt')}${c.perPrompt ? `; tool rounds per prompt: median ${plain(c.perPrompt.median)}, mean ${c.perPrompt.mean.toFixed(1)}, most ${c.perPrompt.most}` : ''}`,
    ...(times.length ? [`Call time, median / 90th percentile: ${times.join(', ')}`] : []),
    ...(c.toolRounds && c.totalMs > 0
      ? [`Billing wait: at most ${BILLING_WAIT_MS} ms per tool round, ${span(c.toolRounds * BILLING_WAIT_MS)} over ${plural(c.toolRounds, 'tool round')} (${(c.toolRounds * BILLING_WAIT_MS / c.totalMs * 100).toFixed(1)}% of the ${span(c.totalMs)} spent in calls)`] : []),
  ];
}

/** The phase times the turns recorded: the median of each, and how the billing waits ended. */
function phaseLines(p: TraceSummary['phases']): string[] {
  const parts = ([['send', p.send], ['first text', p.firstText], ['billing wait', p.billing], ['settle', p.settle]] as const)
    .flatMap(([label, s]) => s ? [`${label} ${span(s.median)} (${plural(s.n, 'call')})`] : []);
  const ends = Object.entries(p.billingEnds);
  return [
    ...(parts.length ? [`Phases, median: ${parts.join(', ')}`] : []),
    ...(ends.length ? [`Billing wait ended by: ${ends.map(([how, n]) => `${how} ${n}`).join(', ')}; slowest ${span(p.slowestBillingMs ?? 0)}`] : []),
  ];
}

/** How old the processes were when they ended, how many calls they served, and their memory when the extension stopped them. */
function processLines(p: TraceSummary['processes']): string[] {
  return [
    ...(p.timed ? [`Process age at the end (${p.timed} timed): median ${span(p.medianAgeMs)}, longest ${span(p.longestAgeMs)}${p.mostCalls !== undefined ? `; calls per process: median ${plain(p.medianCalls!)}, most ${p.mostCalls}` : ''}`] : []),
    ...(p.sampled ? [`Process memory when stopped (${p.sampled} sampled): median ${Math.round(p.medianRssKb / 1024)} MB, largest ${Math.round(p.largestRssKb / 1024)} MB`] : []),
  ];
}

/** The summary as text for `/claude-trace`; `file` is the trace file's path. */
export function formatTraceSummary(s: TraceSummary, file: string): string {
  const more = (list: unknown[]) => list.length > LISTED ? [`  ... and ${list.length - LISTED} more`] : [];
  const expired = s.breaks.filter((b) => b.expired);
  const billed = Object.entries(s.extraUsage);
  const lines = [
    `Claude trace of this pi session: ${file}`,
    ...(s.truncated ? ['The trace was truncated: the file reached its size limit and later events were dropped.'] : []),
    `Turns: ${s.turns}`,
    `Cache: ${count(s.cacheRead)} tokens read, ${count(s.cacheWrite)} written`,
    ...(s.oneShot.calls ? [`One-shot calls (no tools): ${s.oneShot.calls}, ${count(s.oneShot.cacheWrite)} tokens written, ${count(s.oneShot.cacheRead)} read`] : []),
    ...timeLines(s.calls),
    ...phaseLines(s.phases),
    `New processes: ${s.newProcesses.length}`,
    ...s.newProcesses.slice(0, LISTED).map((p) => `  ${p.t}  ${p.process}  ${p.reasons.join('; ')}`),
    ...more(s.newProcesses),
    `Cache breaks (more than ${count(BREAK_MIN_TOKENS)} tokens, and more than ${BREAK_MIN_SHARE * 100}%, of what the call before had cached were not read): ` +
      (s.breaks.length ? `${s.breaks.length}, ${count(s.tokensLost)} tokens not read${expired.length ? ` (${expired.length} expired by time, ${count(expired.reduce((n, b) => n + b.tokens, 0))} tokens)` : ''}` : 'none'),
    ...s.breaks.slice(0, LISTED).map((b) => `  ${b.t}  ${count(b.tokens)} tokens not read (${count(b.written)} written)  ${b.reasons.join('; ') || 'no reason recorded'}`
      + (b.cacheMissReason ? `  (API cache miss reason: ${b.cacheMissReason})` : '')),
    ...more(s.breaks),
    `Process ends: ${Object.entries(s.ends).map(([cause, n]) => `${cause} ${n}`).join(', ') || 'none'}`,
    ...(Object.keys(s.endedBy).length ? [`Ended by: ${Object.entries(s.endedBy).map(([by, n]) => `${by} ${n}`).join(', ')}`,
      ...s.externalEnds.slice(0, LISTED).map((x) => `  ${x.t}  ${x.process}  ended from outside: ${x.signal ? x.signal : `exit ${x.code ?? '?'}`}${x.impliedSignal ? ` (${x.impliedSignal})` : ''}`), ...more(s.externalEnds)] : []),
    ...processLines(s.processes),
    ...(s.errorTurns.length ? [`Failed turns: ${s.errorTurns.length} (${Object.entries(s.errors).map(([reason, n]) => `${reason} ${n}`).join(', ')})`,
      ...s.errorTurns.slice(0, LISTED).map((x) => `  ${x.t}  ${x.reason}${x.detail ? ` (${x.detail})` : ''}`), ...more(s.errorTurns)] : []),
    ...(billed.length ? [`Extra Usage: ${plural(billed.reduce((n, [, m]) => n + m, 0), 'response')} billed (${billed.map(([how, n]) => `${how} ${n}`).join(', ')})`] : []),
    ...(s.toolUse.turns ? [toolUseLine(s.toolUse)] : []),
    ...(s.plateaus.length ? [`Cache plateaus (${PLATEAU_STREAK} or more turns in a row mostly writing the cache): ${s.plateaus.length}, longest ${Math.max(...s.plateaus.map((p) => p.streak))} turns`,
      ...s.plateaus.slice(0, LISTED).map((p) => `  ${p.t}  turn ${p.streak}  ${count(p.read)} read, ${count(p.write)} written  ${plateauWhy(p)}`), ...more(s.plateaus)] : []),
    ...(binaryLine(s.binary) ? [binaryLine(s.binary)!] : []),
    ...(s.reminders.count ? [`Reminders: ${s.reminders.count} sent, ${count(s.reminders.chars)} characters in all, the largest ${count(s.reminders.largest!.chars)} characters at ${s.reminders.largest!.t}`] : []),
    ...(s.starts.count && s.starts.slowest ? [`Process start (spawn to ready), ${s.starts.count} timed: median ${seconds(s.starts.medianMs)}, slowest ${seconds(s.starts.slowest.ms)} (${s.starts.slowest.process} at ${s.starts.slowest.t})`] : []),
    ...(s.cost.pricedTurns ? [`API-equivalent cost: $${Number(s.cost.total.toFixed(4))} over ${s.cost.pricedTurns} turn${s.cost.pricedTurns === 1 ? '' : 's'}${s.cost.unpricedTurns ? ` (${s.cost.unpricedTurns} not priced)` : ''}`]
      : s.cost.unpricedTurns ? [`API-equivalent cost: not priced on any of the ${s.cost.unpricedTurns} turn${s.cost.unpricedTurns === 1 ? '' : 's'} (the setting was off, or the trace is from before it)`] : []),
    ...(s.plan.fiveHourPercent !== undefined || s.plan.weekPercent !== undefined
      ? [`Plan used at the last report: ${[...(s.plan.fiveHourPercent !== undefined ? [`5 hours ${s.plan.fiveHourPercent}%`] : []), ...(s.plan.weekPercent !== undefined ? [`week ${s.plan.weekPercent}%`] : [])].join(', ')}`] : []),
    ...(s.idleCompactions.length ? [`Idle compactions: ${s.idleCompactions.length}`, ...s.idleCompactions.slice(0, LISTED).map((c) =>
      `  ${c.t}  ${c.outcome}${c.reason ? ` (${c.reason})` : ''}  ${count(c.tokensBefore)} tokens` +
      `${c.cacheRead !== undefined ? `  cache ${count(c.cacheRead)} read, ${count(c.cacheWrite!)} written` : ''}  ${(c.ms / 1000).toFixed(1)} s`), ...more(s.idleCompactions)] : []),
    ...(s.malformed ? [`${s.malformed} line${s.malformed === 1 ? '' : 's'} could not be read and ${s.malformed === 1 ? 'was' : 'were'} ignored.`] : []),
  ];
  return lines.join('\n');
}
