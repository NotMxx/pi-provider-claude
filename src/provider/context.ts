// Claude Code's own context for a conversation, kept so a later process starts the conversation the same way.
//
// Claude Code adds notes to the first message of a process: its environment, the model, the account and the date. They
// depend on the working folder, the model, the sign-in and the day, not on the conversation. A process that resumes a
// session file without them adds them after its newest message, so its request would share no leading message with the
// process before it, and the whole conversation would be written to the prompt cache again. Each process records its
// session (in the extension's own Claude Code folder); the notes it added are read from there and kept here, with the
// conversation they follow, until the prompt cache they serve has expired.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionContext } from './history.ts';
import { TEMP } from './claude-process.ts';

/** How long kept notes are used: the prompt cache's lifetime (Claude Code asks for one hour), after which they serve nothing. */
export const CONTEXT_TTL_MS = 60 * 60_000;

type Kept = { model: string; claudeCodeContext: boolean; day: string; messages: number; prefix: string; entries: Array<Record<string, unknown>> };

/** The local day, as Claude Code dates its note. */
const dayOf = (time: number) => { const d = new Date(time); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const digest = (fingerprints: readonly string[]) => createHash('sha256').update(JSON.stringify(fingerprints)).digest('hex');

/**
 * `digest` of a growing list of strings without hashing the whole list again at each answer. The sha256 of `JSON.stringify(list)`
 * is the sha256 of `[`, the JSON of each element with `,` between them, and `]`, so the state after the elements fed so far is
 * kept and only the elements added since are fed. `of(list)` is `digest(list)`; a list that does not start with the elements fed
 * before (every one is compared) is hashed from the start.
 */
export class RollingDigest {
  private hash = createHash('sha256').update('[');
  /** The elements fed, to compare the next list with. */
  private fed: string[] = [];
  /** The keys `system` last digested, and their digest. */
  private keys: string[] = [];
  private keysDigest = digest([]);

  of(list: readonly string[]): string {
    let same = 0;
    while (same < this.fed.length && same < list.length && this.fed[same] === list[same]) same++;
    if (same < this.fed.length) { this.hash = createHash('sha256').update('['); this.fed = []; same = 0; }
    try {
      for (let i = same; i < list.length; i++) {
        if (i) this.hash.update(',');
        this.hash.update(JSON.stringify(list[i]));
        this.fed.push(list[i]!);
      }
    } catch (error) {
      // A list that could not be hashed whole leaves the hash part-fed: start again next time.
      this.hash = createHash('sha256').update('['); this.fed = [];
      throw error;
    }
    return this.hash.copy().update(']').digest('hex');
  }

  /** `digest(keys)`, not computed again while the keys are the same (the system messages can be large and rarely change). */
  system(keys: readonly string[]): string {
    if (keys.length !== this.keys.length || keys.some((k, i) => k !== this.keys[i])) { this.keys = [...keys]; this.keysDigest = digest(this.keys); }
    return this.keysDigest;
  }
}

/** `digest(fingerprints.slice(0, n))` for each n of `lengths` (each from 0 to `fingerprints.length`), hashing the list once. */
function prefixDigests(fingerprints: readonly string[], lengths: readonly number[]): Map<number, string> {
  const wanted = new Set(lengths);
  const out = new Map<number, string>();
  const most = lengths.reduce((a, b) => Math.max(a, b), 0);
  const hash = createHash('sha256').update('[');
  if (wanted.has(0)) out.set(0, hash.copy().update(']').digest('hex'));
  for (let i = 0; i < most; i++) {
    if (i) hash.update(',');
    hash.update(JSON.stringify(fingerprints[i]));
    if (wanted.has(i + 1)) out.set(i + 1, hash.copy().update(']').digest('hex'));
  }
  return out;
}
const fileOf = (dir: string, key: string) => join(dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);

/**
 * Writes `data` to `file` as a new private file (0600, whatever the old file's rights were): a temporary file beside it
 * is written whole and renamed over it, so a crash leaves the old file or the new one, never half of one, and a reader
 * that has the old one open keeps it. `temp` names the temporary file (default: a random name).
 */
export function writePrivate(file: string, data: string | Buffer, temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`) {
  try {
    writeFileSync(temp, data, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** The most characters of a string that are turned into bytes at one time: encoding a few megabytes at once holds the loop for tens of milliseconds. */
export const WRITE_SLICE = 256 * 1024;

/** Writes `data` to `file` (a new file, 0600) the way `writeFileSync(file, data, { mode: 0o600 })` does, the bytes of a long string made a slice at a time. */
async function writeNew(file: string, data: string | Buffer): Promise<void> {
  if (typeof data !== 'string' || data.length <= WRITE_SLICE) return writeFile(file, data, { mode: 0o600 });
  const handle = await open(file, 'w', 0o600);
  try {
    for (let from = 0; from < data.length;) {
      let to = Math.min(from + WRITE_SLICE, data.length);
      // Never between the two halves of a character outside the BMP: the bytes are those of the whole string.
      const last = data.charCodeAt(to - 1);
      if (to < data.length && last >= 0xd800 && last <= 0xdbff) to++;
      await handle.writeFile(Buffer.from(data.slice(from, to)));
      from = to;
    }
  } finally {
    await handle.close();
  }
}

/** `writePrivate` without holding up the event loop: the same file, the same rights, the same order of steps, the same cleanup on failure. */
export async function writePrivateAsync(file: string, data: string | Buffer, temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`): Promise<void> {
  try {
    await writeNew(temp, data);
    await chmod(temp, 0o600);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Where `/claude-logout` leaves the time it ran, in the data folder (not in a folder it removes). */
const LOGOUT_MARK = 'logged-out';

/**
 * Records that the owner signed out now. A process that was started before it, and that is still running or still
 * exiting, keeps nothing of its conversation afterwards (`loggedOutSince`): the folders the logout removed are not
 * written again by those processes.
 */
export function markLoggedOut(data: string, now = Date.now()) {
  try {
    if (existsSync(data)) writePrivate(join(data, LOGOUT_MARK), String(now));
  } catch { /* the logout goes on */ }
}

/** Whether the owner signed out at or after `since` (a process's start). */
export function loggedOutSince(data: string, since: number): boolean {
  try { return Number(readFileSync(join(data, LOGOUT_MARK), 'utf8')) >= since; } catch { return false; }
}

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
 * for `key`, with the Claude Code context setting it ran with: the notes hold what that context added (the account's
 * email among it), so they are not put back once the setting is switched.
 */
export function keepContext(dir: string, key: string, model: string, claudeCodeContext: boolean, fingerprints: string[], entries: Array<Record<string, unknown>>, now = Date.now()) {
  if (!entries.length) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const kept: Kept = { model, claudeCodeContext, day: dayOf(now), messages: fingerprints.length, prefix: digest(fingerprints), entries };
  writePrivate(fileOf(dir, key), JSON.stringify(kept));
}

/**
 * The notes kept for `key`, if they are recent, from today (one of them says the date), name `model` (one says which
 * model answers; another model's process starts a new cache anyway), were saved with the same Claude Code context setting
 * (`claudeCodeContext`: with it on they hold the account's email, which must not reach a model that was not meant to see
 * it; notes saved before the setting was stored count as another one) and follow a leading part of the conversation
 * `fingerprints` other than all of it, with how many pi messages they follow.
 */
export function keptContext(dir: string, key: string, model: string, claudeCodeContext: boolean, fingerprints: string[], now = Date.now()): { messages: number; entries: SessionContext['entries'] } | undefined {
  const found = inspectContext(dir, key, model, claudeCodeContext, fingerprints, now);
  return 'miss' in found ? undefined : found;
}

/** Why `keptContext` found nothing (the diagnostic trace records it). */
export type ContextMiss = 'none-kept' | 'unreadable' | 'older-than-1h' | 'other-model' | 'context-changed' | 'other-day' | 'invalid-count' | 'ahead-of-conversation' | 'prefix-differs';

/** What `keptContext` returns, or the first condition that failed. */
export function inspectContext(dir: string, key: string, model: string, claudeCodeContext: boolean, fingerprints: string[], now = Date.now()):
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
  if (kept.claudeCodeContext !== claudeCodeContext) return { miss: 'context-changed' };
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

/**
 * The system messages (pi's, counted in order) a process had at an answer: `spawn`, how many its system prompt was made
 * from when it started, `told`, how many it had been given by then (those and the ones sent as reminders), and `prefix`,
 * the digest of the `told` messages' keys. Counts and a digest, never text: a later resume checks with them that they are
 * still the conversation's first ones.
 */
export type SystemMarks = { spawn: number; told: number; prefix: string };
/**
 * Where pi's conversation stood after one of the process's answers, and the answer's last transcript entry; `system` is
 * missing in a record saved before it was kept (it is read as absent when it is not what this code writes).
 */
export type Mark = { messages: number; prefix: string; uuid: string; calls: string[]; system?: unknown };
/**
 * What is saved of a process's transcript: its session and the folder Claude Code recorded it in, the model and whether
 * thinking was on (the answers' signatures and the cache belong to them), whether Claude Code's context was on (the
 * transcript holds what that context added, the account's email among it), and the marks.
 */
type SavedTranscript = { session: string; folder: string; model: string; thinking: boolean; context: boolean; marks: Mark[] };

/** Why a native resume was not used (the diagnostic trace records it). */
export type NativeMiss = 'none-saved' | 'history-mismatch' | 'refused' | 'other-model' | 'context-changed';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A folder name of Claude Code's record folder: letters, digits and `._-`, and not only dots (`.` and `..` leave the projects folder). */
const FOLDER = /^(?!\.+$)[A-Za-z0-9._-]+$/;
const isMark = (m: any): m is Mark => typeof m === 'object' && m !== null && Number.isInteger(m.messages) && m.messages >= 1 && typeof m.prefix === 'string'
  && typeof m.uuid === 'string' && m.uuid.length > 0 && Array.isArray(m.calls) && m.calls.every((c: unknown) => typeof c === 'string');
const baseOf = (dir: string, key: string) => join(dir, createHash('sha256').update(key).digest('hex').slice(0, 32));

/**
 * The mark of an answer: pi's conversation `fingerprints` up to and including it, its last entry's `uuid` and the tool calls
 * (ids) it made, with the process's system messages: `spawn` of them made its prompt and `told` (the keys `told`) it has been given.
 */
export const markOf = (fingerprints: string[], uuid: string, calls: string[], spawn?: number, told?: string[], rolling?: RollingDigest): Mark => ({
  messages: fingerprints.length, prefix: rolling ? rolling.of(fingerprints) : digest(fingerprints), uuid, calls,
  ...(spawn !== undefined && told ? { system: { spawn, told: told.length, prefix: rolling ? rolling.system(told) : digest(told) } satisfies SystemMarks } : {}),
});

/** Why a native resume cannot start with the previous process's system prompt. */
export type SystemMiss = 'not-recorded' | 'messages-differ';

/**
 * The system messages the process of `mark` had, when they are still the first ones of the conversation whose system message
 * keys are `keys`; otherwise why not: the mark holds no counts (a record saved before they were kept, or one that is not what
 * this code writes), or the first `told` system messages are not the ones it was told (an edit, another leading prompt, fewer).
 */
export function keptSystem(mark: Mark, keys: string[]): { spawn: number; told: number } | { miss: SystemMiss } {
  const s = mark.system as Partial<SystemMarks> | null | undefined;
  if (typeof s !== 'object' || s === null || !Number.isInteger(s.spawn) || !Number.isInteger(s.told) || typeof s.prefix !== 'string'
    || s.spawn! < 0 || s.told! < s.spawn!) return { miss: 'not-recorded' };
  if (s.told! > keys.length || digest(keys.slice(0, s.told)) !== s.prefix) return { miss: 'messages-differ' };
  return { spawn: s.spawn!, told: s.told! };
}

/** The keeps of each transcript that are not done: one at a time per conversation, in the order asked for (see `keepTranscript`). */
const keeping = new Map<string, Promise<void>>();

/**
 * Keeps the transcript `text` of the process `saved.session` for `key`, with the marks whose entry it holds (one Claude
 * Code had not written yet when the process ended is left out). Nothing is kept for a process with no mark of its own, so
 * the transcript of an earlier process stays.
 *
 * It is done without holding up the event loop (a long conversation's record is megabytes): the files are the same, written
 * the same way, and the promise settles when they are. Keeps for one conversation in one process go one at a time, so the
 * transcript and the index that are left are always those of one call, the last one asked for.
 */
export function keepTranscript(dir: string, key: string, saved: SavedTranscript, text: string, wanted: () => boolean = () => true): Promise<void> {
  const base = baseOf(dir, key);
  const run = (keeping.get(base) ?? Promise.resolve()).then(async () => {
    const marks = await marksIn(text, saved.marks);
    // `wanted` is asked again now and once the files are written (a /claude-logout may come while this waits or writes): a keep
    // it overtook writes nothing, or removes what it wrote, so no conversation is left on disk after the logout removed it.
    if (!marks.length || !wanted()) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    // The transcript first: an index that names a transcript is never written before it, and one the transcript lost an entry of is refused.
    await writePrivateAsync(`${base}.jsonl`, text);
    await writePrivateAsync(`${base}.json`, JSON.stringify({ ...saved, marks }));
    if (!wanted()) await Promise.all([rm(`${base}.jsonl`, { force: true }), rm(`${base}.json`, { force: true })]);
  });
  const tail = run.catch(() => {}).then(() => { if (keeping.get(base) === tail) keeping.delete(base); });
  keeping.set(base, tail);
  return run;
}

/** The marks of `marks` whose entry `text` holds, looking in slices of a few milliseconds: a search of a long record is not one stall. */
async function marksIn(text: string, marks: Mark[]): Promise<Mark[]> {
  const found: Mark[] = [];
  let sliceStart = performance.now();
  for (const mark of marks) {
    if (text.includes(mark.uuid)) found.push(mark);
    if (performance.now() - sliceStart > 4) {
      await new Promise((resolve) => setImmediate(resolve));
      sliceStart = performance.now();
    }
  }
  return found;
}

/**
 * The newest answer of the transcript kept for `key` that is a leading part of the conversation `fingerprints` (with
 * something after it), or the reason there is none: nothing kept (or kept more than an hour ago, or an index that is not
 * what this code writes: whatever it holds, this never throws), thinking switched on or off (the signatures belong to
 * the setting; another model alone does resume, as Claude Code's own /model does: its API accepts the signatures and
 * the return reads the first model's cache), Claude Code's context switched on or off (the transcript holds what the
 * context added, the account's email among it, which must not reach a model that was not meant to see it), or a history
 * that has left it.
 */
export function inspectTranscript(dir: string, key: string, _model: string, thinking: boolean, claudeCodeContext: boolean, fingerprints: string[], now = Date.now()):
  { saved: SavedTranscript; mark: Mark } | { miss: NativeMiss } {
  const base = baseOf(dir, key);
  try {
    if (now - statSync(`${base}.json`).mtimeMs > CONTEXT_TTL_MS) return { miss: 'none-saved' };
    const saved = JSON.parse(readFileSync(`${base}.json`, 'utf8')) as SavedTranscript;
    statSync(`${base}.jsonl`);
    if (typeof saved !== 'object' || saved === null || typeof saved.session !== 'string' || !UUID.test(saved.session)
      || typeof saved.folder !== 'string' || !FOLDER.test(saved.folder) || !Array.isArray(saved.marks) || !saved.marks.every(isMark)) return { miss: 'none-saved' };
    // Not the model: the signatures of one model's thinking were accepted by another in a real-API spike, and a return to the first reads its cache.
    if (saved.thinking !== thinking) return { miss: 'other-model' };
    if (saved.context !== claudeCodeContext) return { miss: 'context-changed' };
    const candidates = [...saved.marks].sort((a, b) => b.messages - a.messages).filter((mark) => mark.messages < fingerprints.length);
    const digests = prefixDigests(fingerprints, candidates.map((mark) => mark.messages));
    for (const mark of candidates) {
      if (digests.get(mark.messages) === mark.prefix) return { saved, mark };
    }
    return { miss: 'history-mismatch' };
  } catch {
    return { miss: 'none-saved' };
  }
}

/**
 * Puts the kept transcript back where Claude Code finds a session to resume (its record folder, under the extension's own
 * config). It never throws: the reason it could not is returned (`none-saved`: the transcript is gone; `refused`: it could
 * not be written there), and the turn goes on rebuilt.
 */
export async function restoreTranscript(dir: string, key: string, configDir: string, saved: Pick<SavedTranscript, 'session' | 'folder'>): Promise<NativeMiss | undefined> {
  let text: Buffer;
  try {
    text = await readFile(`${baseOf(dir, key)}.jsonl`);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none-saved' : 'refused';
  }
  try {
    const folder = join(configDir, 'projects', saved.folder);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    // The temporary file has a name `removeRecords` knows, so a pi that dies between the write and the rename leaves nothing behind.
    const file = join(folder, `${saved.session}.jsonl`);
    await writePrivateAsync(file, text, `${file}${TEMP}`);
    return undefined;
  } catch {
    return 'refused';
  }
}

/** Removes transcripts not used for an hour (both files of each). */
export function pruneTranscripts(dir: string, now = Date.now()) {
  pruneContext(dir, now);
}
