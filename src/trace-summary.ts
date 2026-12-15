// Reads a session's trace (see trace.ts) back for `/claude-trace`: turns, cache usage, new processes with their reasons,
// cache breaks and process ends. Pure: it takes the file's text and gives text, and it only ever sees the metadata the
// trace holds. Lines that are not events are ignored and counted.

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
  /** Lines that were not events. */
  malformed: number;
  /** The file was cut at its size limit. */
  truncated: boolean;
}

/** `resume`: how a new process got its conversation: `native resume`, or `rebuilt: <why no native resume>`. */
interface Turn { skips: string[]; decision?: string; miss?: string; resume?: string }

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0;
const str = (v: unknown) => typeof v === 'string' ? v : '?';

/** A skip event as a reason: its enumerated reason with the detail the event holds. */
function skipReason(e: Record<string, unknown>): string {
  const reason = str(e.reason);
  if (Array.isArray(e.changed) && e.changed.length) return `${reason} (${e.changed.map(String).join(', ')})`;
  if (typeof e.index === 'number') return `${reason} (first difference at message ${e.index})`;
  if (Array.isArray(e.roles) && e.roles.length) return `${reason} (${e.roles.map(String).join(', ')})`;
  return reason;
}

const missNote = (turn: Turn) => `${turn.resume ? ` (${turn.resume})` : ''}${turn.miss ? ` (context notes: ${turn.miss})` : ''}`;

const OUTCOMES = ['compacted', 'cancelled', 'failed'];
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
  const summary: TraceSummary = { turns: 0, cacheRead: 0, cacheWrite: 0, newProcesses: [], breaks: [], tokensLost: 0, ends: {}, idleCompactions: [], malformed: 0, truncated: false };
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
        if (e.resume === 'native') turn.resume = 'native resume';
        else if (e.resume === 'rebuilt') turn.resume = typeof e.nativeMiss === 'string' && /^[a-z-]{1,32}$/.test(e.nativeMiss) ? `rebuilt: ${e.nativeMiss}` : 'rebuilt';
        if (e.decision === 'new-process') created.push({ t, process: str(e.process), turn });
        break;
      case 'turn-end': {
        const read = num(e.cacheRead), written = num(e.cacheWrite);
        summary.cacheRead += read;
        summary.cacheWrite += written;
        if (written > BREAK_FLOOR && written > read) {
          summary.breaks.push({ t, tokens: written, reasons: [...turn.skips, ...(turn.decision ? [`${turn.decision}${missNote(turn)}`] : [])],
            ...(typeof e.cacheMissReason === 'string' && /^[a-z_]{1,64}$/.test(e.cacheMissReason) ? { cacheMissReason: e.cacheMissReason } : {}) });
          summary.tokensLost += written;
        }
        break;
      }
      case 'process-end': { const cause = str(e.cause); summary.ends[cause] = (summary.ends[cause] ?? 0) + 1; break; }
      case 'idle-compaction': summary.idleCompactions.push(idleCompaction(t, e)); break;
      case 'truncated': summary.truncated = true; break;
    }
  }
  for (const { t, process, turn } of created) {
    const reasons = turn.skips.length ? [...turn.skips] : ['no warm process'];
    reasons[reasons.length - 1] += missNote(turn);
    summary.newProcesses.push({ t, process, reasons });
  }
  return summary;
}

const count = (n: number) => n.toLocaleString('en-US');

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
    ...(s.idleCompactions.length ? [`Idle compactions: ${s.idleCompactions.length}`, ...s.idleCompactions.slice(0, LISTED).map((c) =>
      `  ${c.t}  ${c.outcome}${c.reason ? ` (${c.reason})` : ''}  ${count(c.tokensBefore)} tokens` +
      `${c.cacheRead !== undefined ? `  cache ${count(c.cacheRead)} read, ${count(c.cacheWrite!)} written` : ''}  ${(c.ms / 1000).toFixed(1)} s`), ...more(s.idleCompactions)] : []),
    ...(s.malformed ? [`${s.malformed} line${s.malformed === 1 ? '' : 's'} could not be read and ${s.malformed === 1 ? 'was' : 'were'} ignored.`] : []),
  ];
  return lines.join('\n');
}
