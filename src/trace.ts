// The diagnostic trace: an opt-in record of why the provider continued, started or retired a warm Claude Code process
// and what each turn cost in prompt cache, to diagnose cache misses from evidence. One JSON object per line (`t`, the
// ISO time, `event` and its fields) in `<data>/trace/<pi session id>.jsonl`. Only metadata goes in: ids, counts, lengths,
// short hashes and enumerated reasons, never prompt, answer, thinking, tool or account text. It only observes: a
// failure to write it is swallowed, and with it off nothing is written.
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, readdirSync, readSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { DataPaths } from './env.ts';
import type { ClaudeSettings } from './settings.ts';

/** The environment variable that turns the trace on whatever the setting says (for subagents, CI or print mode). */
export const TRACE_ENV = 'PI_PROVIDER_CLAUDE_TRACE';

/** Trace files not written for this long are deleted. */
export const TRACE_MAX_AGE_MS = 7 * 24 * 3600_000;
/** A trace file stops growing past this size; one final `truncated` event says it was cut. */
export const TRACE_MAX_BYTES = 5 * 1024 * 1024;
/** Old files are looked for when the trace opens and, at most, once an hour of writes after that. */
const SWEEP_EVERY_MS = 3600_000;

/** The retention limits, replaceable in tests. */
export interface TraceLimits {
  maxAgeMs?: number;
  maxBytes?: number;
  now?: () => number;
}

export type TraceFn = (event: string, fields?: Record<string, unknown>) => void;

export interface Trace {
  /** Records events for `session` (none: `no-session`). `on` is the turn's reading of the setting; absent, it is read now. */
  at(session: string | undefined, on?: boolean): TraceFn;
  /** Whether the trace is on: the environment variable, or `on` (a turn's reading of the setting; absent, it is read now). */
  enabled(on?: boolean): boolean;
  /** A short sha256 prefix (12 hex characters) that tells whether two texts are the same, without holding them. */
  hash(text: string): string;
}

/**
 * The file name of a session's trace: its id when that is already safe (letters, digits and `._-`, at most 120 characters),
 * otherwise the id with anything else replaced, cut, and a short hash of the raw id so that ids which sanitize to the
 * same name keep files of their own. No session is `no-session`.
 */
export function traceFileName(session: string | undefined): string {
  if (!session) return 'no-session.jsonl';
  const safe = session.replace(/[^A-Za-z0-9._-]/g, '_');
  if (safe === session && session.length <= 120 && session !== 'no-session') return `${session}.jsonl`;
  return `${safe.slice(0, 80)}-${createHash('sha256').update(session).digest('hex').slice(0, 12)}.jsonl`;
}

/** Whether the file's last events include its `truncated` marker. */
function endsTruncated(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    const buffer = Buffer.alloc(Math.min(size, 300));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8').includes('"event":"truncated"');
  } finally { closeSync(fd); }
}

export function openTrace(paths: DataPaths, settings: () => ClaudeSettings, env: NodeJS.ProcessEnv = process.env, limits: TraceLimits = {}): Trace {
  const { maxAgeMs = TRACE_MAX_AGE_MS, maxBytes = TRACE_MAX_BYTES, now = Date.now } = limits;
  const enabled = (on?: boolean) => {
    if (env[TRACE_ENV] === '1' || on === true) return true;
    try { return on === undefined && settings().trace === true; } catch { return false; }
  };
  /** Deletes the trace files that were not written for `maxAgeMs`; one that cannot be deleted is left. */
  const sweep = () => {
    try {
      for (const name of readdirSync(paths.traceDir)) {
        try {
          const file = join(paths.traceDir, name);
          const stat = statSync(file);
          if (name.endsWith('.jsonl') && stat.isFile() && now() - stat.mtimeMs > maxAgeMs) unlinkSync(file);
        } catch { /* left for the next sweep */ }
      }
    } catch { /* no folder yet */ }
  };
  const cut = new Set<string>(); // files known to end with their marker, so dropped events cost no reads
  let swept = now();
  sweep();
  const append = (file: string, event: string, fields: Record<string, unknown>) => {
    const line = JSON.stringify({ t: new Date(now()).toISOString(), event, ...fields }) + '\n';
    appendFileSync(file, line, { mode: 0o600 });
    return Buffer.byteLength(line);
  };
  return {
    enabled,
    hash: (text) => createHash('sha256').update(text).digest('hex').slice(0, 12),
    at(session, on) {
      return (event, fields = {}) => {
        try {
          if (!enabled(on)) return;
          if (now() - swept >= SWEEP_EVERY_MS) { swept = now(); sweep(); }
          mkdirSync(paths.traceDir, { recursive: true, mode: 0o700 });
          chmodSync(paths.traceDir, 0o700);
          const file = join(paths.traceDir, traceFileName(session));
          let size = 0;
          try { size = statSync(file).size; } catch { /* a new file */ }
          if (size >= maxBytes) {
            // Already cut: it stays so, with its one marker (also when another process cut it).
            if (!cut.has(file) && !endsTruncated(file)) append(file, 'truncated', { maxBytes });
            cut.add(file);
            return;
          }
          size += append(file, event, fields);
          if (size >= maxBytes) { append(file, 'truncated', { maxBytes }); cut.add(file); }
        } catch { /* the trace is best effort: it never changes what a turn does */ }
      };
    },
  };
}
