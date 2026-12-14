// Claude Code's own context for a conversation, kept so a later process starts the conversation the same way.
//
// Claude Code adds notes to the first message of a process: its environment, the model, the account and the date. They
// depend on the working folder, the model, the sign-in and the day, not on the conversation. A process that resumes a
// session file without them adds them after its newest message, so its request would share no leading message with the
// process before it, and the whole conversation would be written to the prompt cache again. Each process records its
// session (in the extension's own Claude Code folder); the notes it added are read from there and kept here, with the
// conversation they follow, until the prompt cache they serve has expired.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionContext } from './history.ts';

/** How long kept notes are used: the prompt cache's lifetime (Claude Code asks for one hour), after which they serve nothing. */
export const CONTEXT_TTL_MS = 60 * 60_000;

type Kept = { model: string; day: string; messages: number; prefix: string; entries: Array<Record<string, unknown>> };

/** The local day, as Claude Code dates its note. */
const dayOf = (time: number) => { const d = new Date(time); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const digest = (fingerprints: string[]) => createHash('sha256').update(JSON.stringify(fingerprints)).digest('hex');
const fileOf = (dir: string, key: string) => join(dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);

/**
 * The notes a process added to its first message, from the session Claude Code recorded: the entries it shows the
 * model (`rendered`), in order, up to its first answer after them, without the fields that tie them to that session. A
 * resumed process's record starts with the conversation it resumed, so the notes follow the answers before them.
 */
export function notesOf(transcript: string): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  for (const line of transcript.split('\n')) {
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type === 'assistant' && entries.length) break;
    if (entry?.type !== 'attachment' || !Array.isArray(entry.rendered)) continue;
    const { parentUuid: _p, uuid: _u, sessionId: _s, cwd: _c, version: _v, isSidechain: _i, userType: _t, ...note } = entry;
    entries.push(note);
  }
  return entries;
}

/**
 * Keeps `entries`, the notes a process running `model` added after the conversation `fingerprints` (one per pi message),
 * for `key`.
 */
export function keepContext(dir: string, key: string, model: string, fingerprints: string[], entries: Array<Record<string, unknown>>, now = Date.now()) {
  if (!entries.length) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const kept: Kept = { model, day: dayOf(now), messages: fingerprints.length, prefix: digest(fingerprints), entries };
  writeFileSync(fileOf(dir, key), JSON.stringify(kept), { mode: 0o600 });
}

/**
 * The notes kept for `key`, if they are recent, from today (one of them says the date), name `model` (one says which
 * model answers; another model's process starts a new cache anyway) and follow a leading part of the conversation `fingerprints` other than all of it,
 * with how many pi messages they follow.
 */
export function keptContext(dir: string, key: string, model: string, fingerprints: string[], now = Date.now()): { messages: number; entries: SessionContext['entries'] } | undefined {
  const found = inspectContext(dir, key, model, fingerprints, now);
  return 'miss' in found ? undefined : found;
}

/** Why `keptContext` found nothing (the diagnostic trace records it). */
export type ContextMiss = 'none-kept' | 'unreadable' | 'older-than-1h' | 'other-model' | 'other-day' | 'invalid-count' | 'ahead-of-conversation' | 'prefix-differs';

/** What `keptContext` returns, or the first condition that failed. */
export function inspectContext(dir: string, key: string, model: string, fingerprints: string[], now = Date.now()):
  { messages: number; entries: SessionContext['entries'] } | { miss: ContextMiss } {
  const file = fileOf(dir, key);
  let mtime: number;
  try {
    mtime = statSync(file).mtimeMs;
  } catch (error) {
    return { miss: (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR' ? 'none-kept' : 'unreadable' };
  }
  if (now - mtime > CONTEXT_TTL_MS) return { miss: 'older-than-1h' };
  let kept: Kept;
  try {
    kept = JSON.parse(readFileSync(file, 'utf8')) as Kept;
    if (typeof kept !== 'object' || kept === null || !Array.isArray(kept.entries)) return { miss: 'unreadable' };
  } catch {
    return { miss: 'unreadable' };
  }
  if (kept.model !== model) return { miss: 'other-model' };
  if (kept.day !== dayOf(now)) return { miss: 'other-day' };
  if (!Number.isInteger(kept.messages) || kept.messages < 1) return { miss: 'invalid-count' };
  if (kept.messages >= fingerprints.length) return { miss: 'ahead-of-conversation' };
  if (digest(fingerprints.slice(0, kept.messages)) !== kept.prefix) return { miss: 'prefix-differs' };
  return { messages: kept.messages, entries: kept.entries };
}

/** Marks the notes kept for `key` as in use: a turn just read the prompt cache they serve, which keeps it alive. */
export function touchContext(dir: string, key: string, now = Date.now()) {
  try { utimesSync(fileOf(dir, key), now / 1000, now / 1000); } catch { /* none kept */ }
}

/** Removes notes whose prompt cache has expired. */
export function pruneContext(dir: string, now = Date.now()) {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const file = join(dir, name);
    try { if (now - statSync(file).mtimeMs > CONTEXT_TTL_MS) rmSync(file, { force: true }); } catch { /* gone */ }
  }
}

// Claude Code's own transcript of a conversation, kept when its process ends, so the next process resumes it natively
// (`--resume <session> --fork-session --resume-session-at <entry>`) and sends the same messages the process before it did:
// the API then reads the prompt cache instead of writing it again. The transcript is Claude Code's session record, copied
// from the extension's own Claude Code folder into `transcriptDir` (`<key>.jsonl`), with an index beside it (`<key>.json`)
// that ties pi's messages to the transcript's entries: after each answer, the fingerprints of pi's conversation up to
// it, as a digest, and the `uuid` of the answer's last entry (an answer of several blocks is several entries, and the cut
// must be at the last one). It lives as long as the context notes do (`CONTEXT_TTL_MS`); one that expired is not used.

/** Where pi's conversation stood after one of the process's answers, and the answer's last transcript entry. */
export type Mark = { messages: number; prefix: string; uuid: string; calls: string[] };
type SavedTranscript = { session: string; folder: string; model: string; thinking: boolean; marks: Mark[] };

/** Why a native resume was not used (the diagnostic trace records it). */
export type NativeMiss = 'none-saved' | 'history-mismatch' | 'refused' | 'other-model';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const baseOf = (dir: string, key: string) => join(dir, createHash('sha256').update(key).digest('hex').slice(0, 32));

/** The mark of an answer: pi's conversation `fingerprints` up to and including it, its last entry's `uuid` and the tool calls (ids) it made. */
export const markOf = (fingerprints: string[], uuid: string, calls: string[]): Mark => ({ messages: fingerprints.length, prefix: digest(fingerprints), uuid, calls });

/**
 * Keeps the transcript `text` of the process `saved.session` for `key`, with the marks whose entry it holds (one Claude
 * Code had not written yet when the process ended is left out). Nothing is kept for a process with no mark of its own, so
 * the transcript of an earlier process stays.
 */
export function keepTranscript(dir: string, key: string, saved: SavedTranscript, text: string) {
  const marks = saved.marks.filter((m) => text.includes(m.uuid));
  if (!marks.length) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const base = baseOf(dir, key);
  writeFileSync(`${base}.jsonl`, text, { mode: 0o600 });
  writeFileSync(`${base}.json`, JSON.stringify({ ...saved, marks }), { mode: 0o600 });
}

/**
 * The newest answer of the transcript kept for `key` that is a leading part of the conversation `fingerprints` (with
 * something after it), or the reason there is none: nothing kept (or kept more than an hour ago), another model or
 * thinking switched on or off (the signatures and the cache belong to the model), or a history that has left it.
 */
export function inspectTranscript(dir: string, key: string, model: string, thinking: boolean, fingerprints: string[], now = Date.now()):
  { saved: SavedTranscript; mark: Mark } | { miss: NativeMiss } {
  const base = baseOf(dir, key);
  let saved: SavedTranscript;
  try {
    if (now - statSync(`${base}.json`).mtimeMs > CONTEXT_TTL_MS) return { miss: 'none-saved' };
    saved = JSON.parse(readFileSync(`${base}.json`, 'utf8')) as SavedTranscript;
    statSync(`${base}.jsonl`);
    if (!UUID.test(saved.session) || !/^[A-Za-z0-9._-]+$/.test(saved.folder) || !Array.isArray(saved.marks)) return { miss: 'none-saved' };
  } catch {
    return { miss: 'none-saved' };
  }
  if (saved.model !== model || saved.thinking !== thinking) return { miss: 'other-model' };
  for (const mark of [...saved.marks].sort((a, b) => b.messages - a.messages)) {
    if (Number.isInteger(mark.messages) && mark.messages >= 1 && mark.messages < fingerprints.length && Array.isArray(mark.calls) && typeof mark.uuid === 'string'
      && digest(fingerprints.slice(0, mark.messages)) === mark.prefix) return { saved, mark };
  }
  return { miss: 'history-mismatch' };
}

/** Puts the kept transcript back where Claude Code finds a session to resume (its record folder, under the extension's own config). */
export function restoreTranscript(dir: string, key: string, configDir: string, saved: Pick<SavedTranscript, 'session' | 'folder'>) {
  const folder = join(configDir, 'projects', saved.folder);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, `${saved.session}.jsonl`), readFileSync(`${baseOf(dir, key)}.jsonl`), { mode: 0o600 });
}

/** Removes transcripts not used for an hour (both files of each). */
export function pruneTranscripts(dir: string, now = Date.now()) {
  pruneContext(dir, now);
}
