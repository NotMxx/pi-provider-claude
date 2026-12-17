// Reads a session's trace (see trace.ts) back for `/claude-trace`: turns, cache usage, new processes with their reasons,
// cache breaks and process ends. Pure: it takes the file's text and gives text, and it only ever sees the metadata the
// trace holds. Lines that are not events are ignored and counted.
import { PLATEAU_STREAK } from './provider/observe.ts';

/** A turn is a cache break when it wrote more than this many tokens to the cache, and more than it read. */
export const BREAK_FLOOR = 20_000;
/** How many new processes and breaks the text lists; the rest are counted. */
const LISTED = 20;

export interface NewProcess { t: string; process: string; reasons: string[] }
/** `cacheMissReason`: what the API itself said about the miss, when it said anything. */
export interface CacheBreak { t: string; tokens: number; reasons: string[]; cacheMissReason?: string }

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
  /** The cache written by the break turns. */
  tokensLost: number;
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

/** `resume`: how a new process got its conversation: `native resume` (and which system prompt it started with), or `rebuilt: <why no native resume>`. */
interface Turn { skips: string[]; decision?: string; miss?: string; resume?: string }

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

export function summarizeTrace(text: string): TraceSummary {
  const summary: TraceSummary = {
    turns: 0, cacheRead: 0, cacheWrite: 0, newProcesses: [], breaks: [], tokensLost: 0, ends: {}, idleCompactions: [], errors: {}, errorTurns: [],
    toolUse: { turns: 0, emitted: 0, answered: 0, unmatched: 0, orphans: 0, byId: 0, byArgs: 0, refused: 0 }, plateaus: [], endedBy: {}, externalEnds: [],
    binary: { lockWaits: 0, tookOver: 0, timedOut: 0, longestWaitMs: 0, usesRegistered: 0, recordsSwept: 0, foldersRemoved: 0 },
    cost: { total: 0, pricedTurns: 0, unpricedTurns: 0 }, plan: {}, reminders: { count: 0, chars: 0 }, starts: { count: 0, medianMs: 0 }, malformed: 0, truncated: false,
  };
  const startTimes: number[] = [];
  const created: { t: string; process: string; turn: Turn }[] = [];
  let turn: Turn = { skips: [] };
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
      case 'turn': summary.turns++; turn = { skips: [] }; break;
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
        if (written > BREAK_FLOOR && written > read) {
          summary.breaks.push({ t, tokens: written, reasons: [...turn.skips, ...(turn.decision ? [`${turn.decision}${missNote(turn)}`] : [])],
            ...(typeof e.cacheMissReason === 'string' && /^[a-z_]{1,64}$/.test(e.cacheMissReason) ? { cacheMissReason: e.cacheMissReason } : {}) });
          summary.tokensLost += written;
        }
        break;
      }
      case 'process-end': {
        const cause = str(e.cause);
        summary.ends[cause] = (summary.ends[cause] ?? 0) + 1;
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
  if (startTimes.length) {
    const sorted = [...startTimes].sort((a, b) => a - b), mid = sorted.length >> 1;
    summary.starts.medianMs = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  }
  for (const { t, process, turn } of created) {
    const reasons = turn.skips.length ? [...turn.skips] : ['no warm process'];
    reasons[reasons.length - 1] += missNote(turn);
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

/** The summary as text for `/claude-trace`; `file` is the trace file's path. */
export function formatTraceSummary(s: TraceSummary, file: string): string {
  const more = (list: unknown[]) => list.length > LISTED ? [`  ... and ${list.length - LISTED} more`] : [];
  const lines = [
    `Claude trace of this pi session: ${file}`,
    ...(s.truncated ? ['The trace was truncated: the file reached its size limit and later events were dropped.'] : []),
    `Turns: ${s.turns}`,
    `Cache: ${count(s.cacheRead)} tokens read, ${count(s.cacheWrite)} written`,
    `New processes: ${s.newProcesses.length}`,
    ...s.newProcesses.slice(0, LISTED).map((p) => `  ${p.t}  ${p.process}  ${p.reasons.join('; ')}`),
    ...more(s.newProcesses),
    `Cache breaks (more than ${count(BREAK_FLOOR)} tokens written, and more than read): ` +
      (s.breaks.length ? `${s.breaks.length}, ${count(s.tokensLost)} tokens rewritten` : 'none'),
    ...s.breaks.slice(0, LISTED).map((b) => `  ${b.t}  ${count(b.tokens)} tokens  ${b.reasons.join('; ') || 'no reason recorded'}`
      + (b.cacheMissReason ? `  (API cache miss reason: ${b.cacheMissReason})` : '')),
    ...more(s.breaks),
    `Process ends: ${Object.entries(s.ends).map(([cause, n]) => `${cause} ${n}`).join(', ') || 'none'}`,
    ...(Object.keys(s.endedBy).length ? [`Ended by: ${Object.entries(s.endedBy).map(([by, n]) => `${by} ${n}`).join(', ')}`,
      ...s.externalEnds.slice(0, LISTED).map((x) => `  ${x.t}  ${x.process}  ended from outside: ${x.signal ? x.signal : `exit ${x.code ?? '?'}`}${x.impliedSignal ? ` (${x.impliedSignal})` : ''}`), ...more(s.externalEnds)] : []),
    ...(s.errorTurns.length ? [`Failed turns: ${s.errorTurns.length} (${Object.entries(s.errors).map(([reason, n]) => `${reason} ${n}`).join(', ')})`,
      ...s.errorTurns.slice(0, LISTED).map((x) => `  ${x.t}  ${x.reason}${x.detail ? ` (${x.detail})` : ''}`), ...more(s.errorTurns)] : []),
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
