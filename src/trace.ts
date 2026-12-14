// The diagnostic trace: an opt-in record of why the provider continued, started or retired a warm Claude Code process
// and what each turn cost in prompt cache, to diagnose cache misses from evidence. One JSON object per line (`t`, the
// ISO time, `event` and its fields) in `<data>/trace/<pi session id>.jsonl`. Only metadata goes in: ids, counts, lengths,
// short hashes and enumerated reasons, never prompt, answer, thinking, tool or account text. It only observes: a
// failure to write it is swallowed, and with it off nothing is written.
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DataPaths } from './env.ts';
import type { ClaudeSettings } from './settings.ts';

/** The environment variable that turns the trace on whatever the setting says (for subagents, CI or print mode). */
export const TRACE_ENV = 'PI_PROVIDER_CLAUDE_TRACE';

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

export function openTrace(paths: DataPaths, settings: () => ClaudeSettings, env: NodeJS.ProcessEnv = process.env): Trace {
  const enabled = (on?: boolean) => {
    if (env[TRACE_ENV] === '1' || on === true) return true;
    try { return on === undefined && settings().trace === true; } catch { return false; }
  };
  return {
    enabled,
    hash: (text) => createHash('sha256').update(text).digest('hex').slice(0, 12),
    at(session, on) {
      return (event, fields = {}) => {
        try {
          if (!enabled(on)) return;
          mkdirSync(paths.traceDir, { recursive: true, mode: 0o700 });
          chmodSync(paths.traceDir, 0o700);
          appendFileSync(join(paths.traceDir, traceFileName(session)), JSON.stringify({ t: new Date().toISOString(), event, ...fields }) + '\n', { mode: 0o600 });
        } catch { /* the trace is best effort: it never changes what a turn does */ }
      };
    },
  };
}
