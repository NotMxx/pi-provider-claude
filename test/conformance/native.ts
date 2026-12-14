// A bare Claude Code process driver for the native-resume cases: the extension's own ClaudeProcess (so the flags,
// the initialize request and pi's MCP server are the ones the extension uses), with extra flags appended by a wrapper
// script, and the process's transcript kept on disk instead of removed with it.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeEnv, type DataPaths } from '../../src/env.ts';
import { ClaudeProcess, type McpTool } from '../../src/provider/claude-process.ts';

export const SYSTEM = 'You are pi, a coding agent. NATIVE-RESUME-SYSTEM-MARKER';
export const READ_NOTE: McpTool = { name: 'read_note', description: 'Read a note by name.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };

export interface Started {
  proc: ClaudeProcess;
  /** The stream-json events of the process, in order, including the ones read by `turn`. */
  log: any[];
  /** Set when Claude Code did not start (the initialize request failed): the extension's error. */
  refused?: string;
}

let counter = 0;

/**
 * Starts the pinned binary as the extension does. `extra` goes after every flag the extension passes (for example
 * `--resume <id> --fork-session --resume-session-at <id>`). `binary` is the install's wrapper that points it at the mock.
 */
export async function start(made: { paths: DataPaths; binary: string; root: string }, cwd: string, extra: string[] = [], options: { system?: string; tools?: McpTool[]; model?: string; drop?: string[] } = {}): Promise<Started> {
  let claudePath = made.binary;
  if (extra.length || options.drop?.length) {
    // `drop` names flags the extension passes that this process must not get: with their value, or alone when written `flag:0`.
    const drops = (options.drop ?? []).map((d) => d.endsWith(':0') ? `    ${d.slice(0, -2)}) ;;` : `    ${d}) shift; n=$((n-1)) ;;`);
    claudePath = join(made.root, `claude-extra-${++counter}`);
    writeFileSync(claudePath, [
      '#!/bin/sh', 'n=$#', 'while [ "$n" -gt 0 ]; do', '  a="$1"; shift; n=$((n-1))', '  case "$a" in', ...drops,
      '    *) set -- "$@" "$a" ;;', '  esac', 'done',
      `exec '${made.binary}' "$@" ${extra.map((a) => `'${a}'`).join(' ')}`, ''].join('\n'));
    chmodSync(claudePath, 0o700);
  }
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const proc = new ClaudeProcess({
    claudePath, env: claudeEnv(made.paths), model: options.model ?? 'claude-sonnet-5-5', systemPrompt: options.system ?? SYSTEM,
    tools: options.tools ?? [READ_NOTE], effort: undefined, cwd, runDir: join(made.paths.runDir, 'native'),
  });
  const started: Started = { proc, log: [] };
  await proc.ready.catch((error) => { started.refused = String(error.message); });
  return started;
}

/** Reads events until the turn ends: a result, or an answer that calls a tool (the process then waits for it). */
export async function turn(p: Started, signal = AbortSignal.timeout(30_000)): Promise<'result' | 'tool' | 'exit'> {
  for (;;) {
    const e = await p.proc.next(signal);
    if (e === undefined) return 'exit';
    p.log.push(e);
    if (e.type === 'result') return 'result';
    if (e.type === 'assistant' && Array.isArray(e.message?.content) && e.message.content.some((c: any) => c.type === 'tool_use')) return 'tool';
  }
}

type Made = { paths: DataPaths; binary: string; root: string };

/** Where Claude Code records session `id` (under the install's config folder, in the folder of its working directory). */
export function recordPath(made: Pick<Made, 'paths'>, id: string): string | undefined {
  const projects = join(made.paths.configDir, 'projects');
  for (const folder of readdirSync(projects)) {
    const file = join(projects, folder, `${id}.jsonl`);
    if (existsSync(file)) return file;
  }
  return undefined;
}

/** A process's transcript, kept: the session to resume and the entry to cut at (its last answer). */
export interface Saved {
  /** The process's session id: what `--resume` takes. */
  id: string;
  file: string;
  text: string;
  /** The `uuid` of the last assistant event the process wrote: what `--resume-session-at` takes. */
  at: string;
  /** The transcript's entries that have a `uuid`, parsed. */
  entries: any[];
}

export const entriesOf = (text: string): any[] => text.trim().split('\n').map((line) => JSON.parse(line));

/**
 * Stops a process and keeps its transcript: Claude Code writes an answer's entry to the file a moment after it streams
 * it (about 250 ms; at the end of a tool-calling answer the entry was not there yet), and the extension's process
 * removes the file when it exits, so this waits for the last assistant event's entry, copies the file, stops the
 * process and writes the copy back.
 */
export async function end(made: Pick<Made, 'paths'>, p: Started): Promise<Saved> {
  const at: string = p.log.findLast((e) => e.type === 'assistant')?.uuid;
  if (!at) throw new Error('the process answered nothing');
  const deadline = Date.now() + 5000;
  let file: string | undefined;
  let text = '';
  while (Date.now() < deadline) {
    file = recordPath(made, p.proc.sessionId);
    if (file) { text = readFileSync(file, 'utf8'); if (text.includes(at)) break; }
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!file || !text.includes(at)) throw new Error(`the transcript has no entry ${at} after 5 s`);
  await p.proc.stop();
  writeFileSync(file, text);
  return { id: p.proc.sessionId, file, text, at, entries: entriesOf(text).filter((e) => e.uuid) };
}

/** A process that resumes `saved` as a fork, cut after the entry `at` (default: the saved process's last answer). */
export function resume(made: Made, cwd: string, saved: Pick<Saved, 'id' | 'at'>, at = saved.at, options: Parameters<typeof start>[3] = {}): Promise<Started> {
  return start(made, cwd, ['--resume', saved.id, '--fork-session', '--resume-session-at', at], options);
}

/** What a process that Claude Code refused to start left: its exit and the error result it wrote. */
export function refusal(p: Started): { code: number | null; stderr: string; result: any } | undefined {
  const events = p.proc.queued();
  const exit = events.find((e) => e.type === 'exit');
  return exit ? { code: exit.code, stderr: exit.stderr, result: events.find((e) => e.type === 'result') } : undefined;
}
