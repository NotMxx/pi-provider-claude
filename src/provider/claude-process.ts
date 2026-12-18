// One warm `claude -p` process: the pinned binary, signed in with the owner's own login in the extension's own Claude
// Code folder, with everything of Claude Code's own switched off (its built-in tools too). It is only the transport to
// the subscription.
//
// pi's tools reach it as an in-process ("sdk") MCP server, the mechanism the Agent SDK uses: Claude Code sends each MCP
// message to the extension as a control request on its stdout, and the extension answers on its stdin. A tool call is
// answered only when pi's own agent loop has run the tool, so the call waits as long as that takes. No extra process,
// socket, proxy or secret.
import { spawn, type ChildProcess } from 'node:child_process';
import { killTree } from '../process-tree.ts';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { canonical, toolId, userBlocks, type ImagePart, type TextPart } from './history.ts';
import { hideAccountEmail } from '../privacy.ts';

export type McpTool = { name: string; description: string; inputSchema: unknown };
export type ToolResult = { content: string | Array<TextPart | ImagePart>; isError?: boolean };

export interface ClaudeLaunch {
  claudePath: string;
  /** The whole environment of the process (see `claudeEnv`): nothing else of pi's reaches it. */
  env: Record<string, string>;
  model: string;
  systemPrompt: string;
  /** Keep Claude Code's own system prompt and add `systemPrompt` to it, instead of replacing it. */
  claudeCodeContext?: boolean;
  tools: McpTool[];
  /** `low` … `max`, or undefined for no thinking. */
  effort?: string;
  /** A Claude Code session file to resume from, or undefined for an empty conversation. */
  session?: string;
  /**
   * A session Claude Code recorded (in its config folder) to resume natively as a fork, up to and including the transcript
   * entry `at`: `--resume <id> --fork-session --resume-session-at <at>`. Instead of `session`.
   */
  resume?: { id: string; at: string };
  /**
   * Called when the process has ended, with the session Claude Code recorded for it and its folder, before it is removed.
   * `exited` resolves after what it returns has settled (a failure is ignored: keeping the transcript only helps the next process).
   */
  onRecord?: (text: string, folder: string) => void | Promise<void>;
  /** The working folder: empty, and the same for one conversation, because Claude Code's context depends on it. */
  cwd: string;
  /** Where the private folder for the session file goes. */
  runDir: string;
  /** The Node platform (default: this system's): how the process is ended, which is by its tree on Windows. */
  platform?: string;
  /** Starts the process (default: `child_process.spawn`); a test replaces it. */
  spawn?: typeof spawn;
}

export const SERVER = 'pi';

/** The tool setting that raises Claude Code's 50,000-character limit on one result (documented: MCP output limits, at most 500,000). */
export const MAX_RESULT_SIZE = 'anthropic/maxResultSizeChars';
export const MAX_RESULT_CHARS = 500_000;

/** A process's mark in its pi's run folder: `<session id>.record`. */
export const RECORD = '.record';

/** The end of the temporary file a transcript is written to before it is renamed into `<id>.jsonl`. */
export const TEMP = '.tmp';

/** Where Claude Code records a session: `<config>/projects/<folder>/<id>.jsonl`, and the folder of the same name. */
function recordFiles(configDir: string, sessionId: string): string[] {
  const projects = join(configDir, 'projects');
  let folders: string[];
  try { folders = readdirSync(projects); } catch { return []; }
  return folders.flatMap((f) => [join(projects, f, `${sessionId}.jsonl`), join(projects, f, `${sessionId}.jsonl${TEMP}`), join(projects, f, sessionId)]);
}

/**
 * How long a record can go untouched while its process lives: a process waiting for one of pi's tools is kept a day
 * (see the provider's pool), and one that runs writes to its record.
 */
export const RECORD_MAX_AGE_MS = 25 * 3600_000;

/**
 * Removes records untouched for longer than a process lives: those of a pi that died whose pid another process took,
 * so its run folder was never swept.
 */
export function removeStaleRecords(configDir: string, now = Date.now()) {
  const projects = join(configDir, 'projects');
  let folders: string[];
  try { folders = readdirSync(projects); } catch { return; }
  for (const folder of folders) {
    let names: string[];
    try { names = readdirSync(join(projects, folder)); } catch { continue; }
    for (const name of names) {
      const id = name.replace(/\.jsonl$/, '');
      try {
        if (name.endsWith('.jsonl') && now - statSync(join(projects, folder, name)).mtimeMs > RECORD_MAX_AGE_MS) removeRecords(configDir, id);
      } catch { /* gone */ }
    }
  }
}

/** Removes what Claude Code recorded for a session: the conversation, with the account's context notes. */
export function removeRecords(configDir: string, sessionId: string) {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return;
  for (const file of recordFiles(configDir, sessionId)) rmSync(file, { recursive: true, force: true });
}
/** The key under which Claude Code names, in a call's `_meta`, the tool_use block the call is for (2.1.348; undocumented). */
export const TOOL_USE_ID = 'claudecode/toolUseId';

type Held = { name: string; args: unknown; toolUseId?: string; reply: (result: { content: unknown[]; isError: boolean }) => void };

export class ClaudeProcess {
  readonly child: ChildProcess;
  /** Fingerprints of every message this process has seen or produced, in order. */
  seen: string[] = [];
  /** Tool calls from the last assistant message that pi has not answered yet, in order. */
  awaiting: Array<{ id: string; name: string; args: unknown }> = [];
  busy = false;
  exited: Promise<number | null>;
  /** How the process ended (set when it has): its exit code and the signal or start error that ended it. */
  exit?: { code: number | null; signal: string | null };
  /** The errno code (`ENOENT`, `EACCES`...) of a start that failed: the binary is missing or cannot be executed. */
  spawnError?: string;
  lastUsed = Date.now();
  model: string;
  effort?: string;
  /** How long `stop` waits for Claude Code to exit on its own before a kill. */
  graceMs = 10_000;
  readonly ready: Promise<void>;
  /** The session Claude Code records for this process, in its config folder (`transcript`). */
  readonly sessionId = randomUUID();
  /** The `uuid` of the transcript entry of the last answer the provider read: `stop` waits for it to be on disk when the record is kept. */
  entry?: string;
  private keeps = false;
  private platform: string;
  private starter: typeof spawn;
  private configDir?: string;
  private mark: string;
  /** The mark of the session this process resumes, which was put back in Claude Code's folder for it (see `RECORD`). */
  private resumeMark?: string;

  private tools: McpTool[];
  private dir?: string;
  private events: any[] = [];
  private wake?: () => void;
  private closed = false;
  private calls: Held[] = [];
  private results = new Map<string, ToolResult>();
  private requests = new Map<string, (response: any) => void>();
  private nextRequest = 0;
  private matched = { byId: 0, byArgs: 0, refused: 0 };

  constructor(launch: ClaudeLaunch) {
    this.tools = launch.tools;
    this.model = launch.model;
    this.effort = launch.effort;
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--tools', '', '--setting-sources', '',
      // pi owns compaction: Claude Code's own idle compaction would leave this process with a turn pi never saw. The flag
      // settings are read whatever the setting sources are (checked on the pinned binary: `--settings` applies with
      // `--setting-sources ''`); DISABLE_AUTO_COMPACT (env.ts) turns it off too.
      '--settings', '{"idleCompaction":false}', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome',
      '--mcp-config', JSON.stringify({ mcpServers: { [SERVER]: { type: 'sdk', name: SERVER } } }),
      // Every tool of pi's server, including ones added later in the conversation.
      '--allowedTools', `mcp__${SERVER}`,
      '--model', launch.model, '--system-prompt-snapshot', 'off'];
    if (launch.effort) args.push('--effort', launch.effort, '--thinking-display', 'summarized');
    else args.push('--thinking=disabled');
    if (launch.session !== undefined) {
      mkdirSync(launch.runDir, { recursive: true, mode: 0o700 });
      this.dir = mkdtempSync(join(launch.runDir, 'session-')); // mode 0700
      const file = join(this.dir, 'session.jsonl');
      writeFileSync(file, launch.session, { mode: 0o600 });
      args.push('--resume', file, '--fork-session');
    }
    // Claude Code records the session under its own id in its config folder; `transcript` reads it, and it is removed
    // when the process ends.
    if (launch.resume) args.push('--resume', launch.resume.id, '--fork-session', '--resume-session-at', launch.resume.at);
    args.push('--session-id', this.sessionId);
    this.configDir = launch.env.CLAUDE_CONFIG_DIR;
    this.keeps = launch.onRecord !== undefined;
    // A pi that dies cannot remove the record; the mark in its run folder lets the next pi do it (`removeRecords`).
    mkdirSync(launch.runDir, { recursive: true, mode: 0o700 });
    this.mark = join(launch.runDir, `${this.sessionId}${RECORD}`);
    writeFileSync(this.mark, '', { mode: 0o600 });
    // The same for the transcript a native resume put back for this process: it is removed when the process ends, and by the next pi if this one dies.
    if (launch.resume) {
      this.resumeMark = join(launch.runDir, `${launch.resume.id}${RECORD}`);
      writeFileSync(this.resumeMark, '', { mode: 0o600 });
    }

    // With Claude Code's context off, the model sees only what pi sends: not the account email either.
    if (!launch.claudeCodeContext && this.configDir) hideAccountEmail(this.configDir);
    this.platform = launch.platform ?? process.platform;
    this.starter = launch.spawn ?? spawn;
    // `windowsHide`: on Windows a console program started from one without a console would open a window of its own.
    this.child = this.starter(launch.claudePath, args, { cwd: launch.cwd, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    this.child.stderr!.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    this.child.stdin!.on('error', () => { /* reported through the exit */ });
    // `exit`, not `close`: anything the binary left behind may hold the inherited pipes open. A binary that cannot be
    // started (missing, not executable) emits `error` instead, and may or may not emit `exit` after it; the first ends
    // the process, so that request fails and pi keeps running.
    this.exited = new Promise((resolve) => {
      let finished = false;
      const finish = (code: number | null, reason: string | null) => {
        if (finished) return;
        finished = true;
        this.exit = { code, signal: reason };
        const settle = async () => {
          const why = code || reason;
          if (why) this.events.push({ type: 'exit', code: why, stderr });
          this.closed = true;
          for (const r of this.requests.values()) r({ subtype: 'error', error: why ? `claude exited with ${why}` : 'claude exited' });
          this.requests.clear();
          this.wake?.();
          if (this.dir) rmSync(this.dir, { recursive: true, force: true });
          try {
            if (this.configDir) {
              // The record is read, and handed over, without holding up the loop: it is megabytes in a long conversation.
              const record = await this.recordAsync();
              if (record) try { await launch.onRecord?.(record.text, record.folder); } catch { /* keeping the transcript only helps the next process */ }
              removeRecords(this.configDir, this.sessionId);
              if (launch.resume) removeRecords(this.configDir, launch.resume.id);
            }
            rmSync(this.mark, { force: true });
            if (this.resumeMark) rmSync(this.resumeMark, { force: true });
          } finally {
            resolve(code);
          }
        };
        setImmediate(() => void settle());
      };
      this.child.on('exit', (code, sig) => finish(code, sig));
      this.child.on('error', (error: NodeJS.ErrnoException) => {
        // An error after a start (a failed kill) leaves the process running; only a failed start ends it.
        if (this.child.pid === undefined) {
          if (typeof error.code === 'string') this.spawnError = error.code;
          finish(null, error.code ?? error.message);
        }
      });
    });
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      if (!line.trim()) return;
      let e: any;
      try { e = JSON.parse(line); } catch { e = { type: 'unparsed', line }; }
      if (e?.type === 'control_response') {
        const resolve = this.requests.get(e.response?.request_id);
        this.requests.delete(e.response?.request_id);
        resolve?.(e.response);
      } else if (e?.type === 'control_request') {
        this.answerControl(e);
      } else {
        // Claude Code starts a new response only once it has an answer to every call of the last one, so what pi was still
        // awaited to be asked for (a call Claude Code answered itself, such as one to a tool pi does not have) will never be.
        if (e?.type === 'stream_event' && e.event?.type === 'message_start' && !e.parent_tool_use_id) this.forgetAwaited();
        this.events.push(e);
        this.wake?.();
      }
    });
    const prompt = launch.claudeCodeContext ? { appendSystemPrompt: launch.systemPrompt } : { systemPrompt: [launch.systemPrompt] };
    this.ready = this.request({ subtype: 'initialize', sdkMcpServers: [SERVER], ...prompt }).then((r) => {
      if (r.subtype !== 'success') throw new Error(`claude refused to start: ${r.error}`);
    });
    this.ready.catch(() => {});
  }

  private write(o: unknown) {
    if (!this.closed) this.child.stdin!.write(JSON.stringify(o) + '\n');
  }

  /**
   * A control request to Claude Code, resolved with its control response. It never rejects: a process that exits, or is gone
   * already, answers it with an error response, and so does a write that fails. A process that is alive and never answers leaves
   * it pending until the process exits, unless `signal` aborts first (the request is then dropped and answered with an error;
   * a response that comes later is ignored).
   */
  request(request: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    if (this.closed) return Promise.resolve({ subtype: 'error', error: 'claude exited' });
    const id = `pi-${++this.nextRequest}`;
    return new Promise((resolve) => {
      const give = (response: any) => {
        signal?.removeEventListener('abort', abandon);
        resolve(response);
      };
      const abandon = () => { if (this.requests.delete(id)) give({ subtype: 'error', error: 'request abandoned' }); };
      this.requests.set(id, give);
      signal?.addEventListener('abort', abandon, { once: true });
      if (signal?.aborted) { abandon(); return; }
      try {
        this.write({ type: 'control_request', request_id: id, request });
      } catch (error) {
        this.requests.delete(id);
        give({ subtype: 'error', error: `claude could not be written to: ${(error as Error).message}` });
      }
    });
  }

  /** Claude Code asking the extension something: only messages for pi's MCP server are answered. */
  private answerControl(e: any) {
    const respond = (response: unknown) => this.write({ type: 'control_response', response: { subtype: 'success', request_id: e.request_id, response } });
    if (e.request?.subtype !== 'mcp_message' || e.request.server_name !== SERVER) {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: e.request_id, error: `pi does not handle ${e.request?.subtype}` } });
      return;
    }
    const m = e.request.message ?? {};
    if (m.method === 'initialize') {
      respond({ mcp_response: { jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: SERVER, version: '1' },
      } } });
    } else if (m.method === 'tools/list') {
      respond({ mcp_response: { jsonrpc: '2.0', id: m.id, result: { tools: this.tools.map((tool) => ({ ...tool, _meta: { [MAX_RESULT_SIZE]: MAX_RESULT_CHARS } })) } } });
    } else if (m.method === 'tools/call') {
      const toolUseId = m.params?._meta?.[TOOL_USE_ID];
      this.calls.push({
        name: m.params?.name, args: m.params?.arguments ?? {}, ...(typeof toolUseId === 'string' ? { toolUseId } : {}),
        reply: (r) => respond({ mcp_response: { jsonrpc: '2.0', id: m.id, result: r } }),
      });
      this.answer();
    } else {
      respond({ mcp_response: { jsonrpc: '2.0', id: m.id ?? 0, result: {} } });
    }
  }

  /**
   * Writes one stream-json user message; empty content is the trigger that continues a resumed conversation.
   *
   * Claude Code (2.1.346) reads the last block of a message: a text that starts with "/" is taken for one of its slash commands.
   * One that names a command of its own (/help, /compact, /context, /clear) is answered by Claude Code itself, with no request;
   * one that does not (/foo, a path) reaches the model with a note of Claude Code's in front, or rewritten as a plain string. A
   * blank text block after it keeps it from being read that way, and Claude Code drops a blank text block before the request, so
   * the model reads exactly the user's text and the request is the one pi's history rebuilds (test/conformance/slash.conformance.ts).
   */
  send(content: unknown[]) {
    const last = content.at(-1) as { type?: unknown; text?: unknown } | undefined;
    const escaped = last?.type === 'text' && typeof last.text === 'string' && last.text.startsWith('/') ? [...content, { type: 'text', text: '' }] : content;
    this.write({ type: 'user', message: { role: 'user', content: escaped } });
  }

  /** Changes the model, the effort or the tool set without a new process; Claude Code keeps the conversation. */
  async update(next: { model: string; effort?: string; tools: McpTool[] }) {
    if (next.model !== this.model) {
      const r = await this.request({ subtype: 'set_model', model: next.model });
      if (r.subtype !== 'success') throw new Error(`could not switch model: ${r.error}`);
      this.model = next.model;
    }
    if (next.effort !== this.effort) {
      const r = await this.request({ subtype: 'apply_flag_settings', settings: { effortLevel: next.effort } });
      if (r.subtype !== 'success') throw new Error(`could not change effort: ${r.error}`);
      this.effort = next.effort;
    }
    if (JSON.stringify(next.tools) !== JSON.stringify(this.tools)) {
      this.tools = next.tools;
      const r = await this.request({ subtype: 'mcp_message', server_name: SERVER, message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } });
      if (r.subtype !== 'success') throw new Error(`could not update tools: ${r.error}`);
    }
  }

  /**
   * Drops the calls of the last response that Claude Code did not make, and the results pi has for them. Left in `awaiting`
   * they would make every later call look like one pi has no pending call for, and be refused for as long as the process lives.
   */
  private forgetAwaited() {
    for (const a of this.awaiting) this.results.delete(a.id);
    this.awaiting = [];
  }

  /** pi ran the tools; their results answer the held calls in the order Claude asked for them. */
  deliver(results: Map<string, ToolResult>) {
    for (const [id, r] of results) this.results.set(id, r);
    this.answer();
  }

  /**
   * Answers each held call with the result of the tool call it is. A call that names its tool_use (`_meta`, see `TOOL_USE_ID`)
   * is that one, with the same name, whatever its arguments: Claude Code rewrites a tool_use's input after the API sent it (the
   * text backslash-u-2060 in a string becomes the character U+2060, in 2.1.347 and 2.1.348), so its call need not have the
   * arguments pi parsed from the stream and ran the tool with. A call that names none is the first one with the same name and
   * arguments, in Claude's order. Claude Code calls them one at a time, in order, today; matching does not depend on it.
   */
  private answer() {
    for (let i = 0; i < this.calls.length;) {
      const call = this.calls[i];
      const index = call.toolUseId !== undefined
        ? this.awaiting.findIndex((a) => a.id === toolId(call.toolUseId!) && a.name === call.name)
        : this.awaiting.findIndex((a) => a.name === call.name && canonical(a.args) === canonical(call.args));
      // A call can arrive before the provider has recorded what it waits for; it is held until then.
      if (index < 0 && !this.awaiting.length) { i++; continue; }
      if (index < 0) {
        this.calls.splice(i, 1);
        this.matched.refused++;
        call.reply({ content: [{ type: 'text', text: `pi has no pending call ${call.name} with these arguments` }], isError: true });
        continue;
      }
      const expected = this.awaiting[index];
      if (!this.results.has(expected.id)) { i++; continue; }
      if (call.toolUseId !== undefined) this.matched.byId++; else this.matched.byArgs++;
      this.calls.splice(i, 1);
      this.awaiting.splice(index, 1);
      const result = this.results.get(expected.id)!;
      this.results.delete(expected.id);
      // MCP content: text as it is, an image as base64 with its type.
      const content = userBlocks(result.content).map((b: any) => b.type === 'text' ? b : { type: 'image', data: b.source.data, mimeType: b.source.media_type });
      call.reply({ content, isError: result.isError === true });
    }
  }

  /**
   * How the calls Claude Code made were answered since this was last asked, and the count starts again: by the `tool_use` id
   * they named, by name and arguments (a Claude Code that names none), or refused because pi had no such pending call.
   */
  takeMatches(): { byId: number; byArgs: number; refused: number } {
    const taken = this.matched;
    this.matched = { byId: 0, byArgs: 0, refused: 0 };
    return taken;
  }

  /** Events read from Claude Code that `next` has not returned yet. */
  queued(): readonly any[] {
    return this.events;
  }

  /** Puts back an event `next` returned that the caller turned out not to be the one to read: it is the next one `next` returns. */
  unread(event: unknown) {
    this.events.unshift(event);
  }

  /** The next stream-json event, or undefined once the process is gone. */
  async next(signal?: AbortSignal): Promise<any> {
    for (;;) {
      if (this.events.length) return this.events.shift();
      if (this.closed) return undefined;
      signal?.throwIfAborted();
      const onAbort = () => this.wake?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await new Promise<void>((resolve) => { this.wake = resolve; });
      } finally {
        signal?.removeEventListener('abort', onAbort);
        this.wake = undefined;
      }
    }
  }

  /** The session Claude Code has recorded for this process so far (JSON lines) and the folder it is in, if it has. */
  private record(): { text: string; folder: string } | undefined {
    for (const file of this.configDir ? recordFiles(this.configDir, this.sessionId) : []) {
      try { return { text: readFileSync(file, 'utf8'), folder: basename(dirname(file)) }; } catch { /* not this folder */ }
    }
    return undefined;
  }

  /** `record`, read without holding up the event loop. */
  private async recordAsync(): Promise<{ text: string; folder: string } | undefined> {
    for (const file of this.configDir ? recordFiles(this.configDir, this.sessionId) : []) {
      try { return { text: await readFile(file, 'utf8'), folder: basename(dirname(file)) }; } catch { /* not this folder */ }
    }
    return undefined;
  }

  /** The session Claude Code has recorded for this process so far (JSON lines), or '' when there is none. */
  transcript(): string {
    return this.record()?.text ?? '';
  }

  /**
   * Whether the record holds `entry`, as `transcript().includes(entry)` says it, reading only what Claude Code wrote since the last
   * ask (`seen`: the file it found the record in and how much of it was read): a record only grows, and a long conversation's is
   * megabytes. It backs up by the entry's length less one byte to find an entry the last read cut in two.
   */
  private recordHolds(entry: string, seen: { file?: string; ino?: number; size: number }): boolean {
    const needle = Buffer.from(entry);
    for (const file of seen.file ? [seen.file] : this.configDir ? recordFiles(this.configDir, this.sessionId) : []) {
      let fd: number | undefined;
      try {
        fd = openSync(file, 'r');
        const { size, ino } = fstatSync(fd);
        // A record that is another file than the one read (renamed over it), or shorter than what was read, was replaced: read it whole.
        const from = file === seen.file && ino === seen.ino && size >= seen.size ? Math.max(0, seen.size - needle.length + 1) : 0;
        const buffer = Buffer.alloc(size - from);
        let read = 0;
        while (read < buffer.length) {
          const n = readSync(fd, buffer, read, buffer.length - read, from + read);
          if (!n) break;
          read += n;
        }
        seen.file = file;
        seen.ino = ino;
        seen.size = from + read;
        return buffer.subarray(0, read).includes(needle);
      } catch {
        // Not this folder, or the record moved (the temporary file was renamed): look for it again.
        if (file === seen.file) { seen.file = undefined; seen.ino = undefined; seen.size = 0; return this.recordHolds(entry, seen); }
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    return false;
  }

  /** Asks Claude Code to stop the turn and exit; it gets time to clean up after itself before a kill. */
  async stop() {
    if (this.closed) return;
    // Claude Code writes an answer's entry to its record a moment after it streams it (about 250 ms in 2.1.346); a record
    // that is kept for the next process must have it.
    if (this.keeps && this.entry) {
      const end = Date.now() + 2000;
      const seen: { file?: string; ino?: number; size: number } = { size: 0 };
      while (!this.closed && Date.now() < end && !this.recordHolds(this.entry, seen)) await new Promise((r) => setTimeout(r, 25));
      if (this.closed) return;
    }
    void this.request({ subtype: 'interrupt' });
    this.child.stdin!.end();
    const timer = setTimeout(() => this.end(), this.graceMs);
    await this.exited;
    clearTimeout(timer);
  }

  kill() {
    if (!this.closed) this.end();
  }

  /** Ends the process, and on Windows what it started, which `child.kill()` leaves running. */
  private end() {
    killTree(this.child, { platform: this.platform, spawn: this.starter });
  }

  get alive() {
    return !this.closed;
  }
}
