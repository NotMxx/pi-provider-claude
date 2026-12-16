// One Claude Code run for the web tools, from sottile-plugin-claude's `src/web/run.ts`: the pinned binary, signed in with
// the owner's subscription in the extension's own config folder, answers one prompt with only the tools named
// (`WebSearch`, `WebFetch`, or none), in a private throwaway folder under `tmpDir`, and is stopped at the time cap.
// Nothing else of Claude Code is on: no settings, MCP servers, memory, skills or session file, and with the Claude Code
// context setting off, no account email.
//
// Unlike Sottile's, it reads Claude Code's events as they come, so a request billed to Extra Usage reaches the same
// usage-credit guard as a conversation turn (see billing.ts) while it runs, and a refusal stops it at once.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { billedToExtraUsage, classifiedMessage, EXTRA_USAGE_REJECTION, limitMessage, type RateLimitInfo } from '../billing.ts';
import type { Usage } from '@earendil-works/pi-ai';
import { isNotLoggedIn, NOT_SIGNED_IN } from '../account.ts';
import { claudeEnv, type DataPaths } from '../env.ts';
import { killTree } from '../process-tree.ts';
import { hideAccountEmail } from '../privacy.ts';

export interface ClaudeRun {
  prompt: string;
  system: string;
  model: string;
  /** Claude Code's own tools to allow, comma-separated; empty for none. */
  tools?: string;
  /** A tool the run must have called, or its answer is refused (an answer from memory is not a search). */
  requireTool?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Called once when Claude Code reports the request is billed to Extra Usage; it throws to stop the run. The run waits
   * for it before answering, even when Claude Code finished first.
   */
  onBilled?: (signal?: AbortSignal, info?: RateLimitInfo) => Promise<void>;
  /** Given the run's tokens, from Claude Code's result event, when it reports them. */
  onUsage?: (usage: Usage) => void;
}

/**
 * `limit`: the plan's usage limit or a rate limit; `billing`: Extra Usage refused or stopped; `unavailable`: Claude Code is
 * not installed, signed in or startable; `failed`: anything else.
 */
export type RunErrorKind = 'limit' | 'billing' | 'unavailable' | 'failed';
export class ClaudeRunError extends Error {
  override name = 'ClaudeRunError';
  readonly kind: RunErrorKind;
  constructor(kind: RunErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export type RunClaude = (run: ClaudeRun) => Promise<string>;

/** What Claude Code says when a request hit a usage or rate limit. */
export const LIMIT = /usage limit|rate limit|rate_limit|overloaded|quota|429/i;

const MAX_OUTPUT = 2 * 1024 * 1024;

type ResultUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cache_creation?: { ephemeral_1h_input_tokens?: number } };
type Event = {
  type?: string; rate_limit_info?: RateLimitInfo; message?: { content?: { type?: string; name?: string }[] };
  is_error?: boolean; result?: unknown; subtype?: string; usage?: ResultUsage;
};

const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);

/** Claude Code's token counts in pi's shape. The plan is not billed per token, so the cost is 0, as for a turn. */
export function toUsage(u: ResultUsage): Usage {
  const usage = { input: count(u.input_tokens), output: count(u.output_tokens), cacheRead: count(u.cache_read_input_tokens), cacheWrite: count(u.cache_creation_input_tokens) };
  // The 1-hour part of the cache write, which Claude Code 2.1.348 reports on its result event (checked on the real binary).
  const oneHour = u.cache_creation?.ephemeral_1h_input_tokens;
  return { ...usage, ...(typeof oneHour === 'number' && Number.isFinite(oneHour) && oneHour >= 0 ? { cacheWrite1h: oneHour } : {}), totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

/**
 * A runner on the extension's Claude Code; `binary` gives its path, or throws why it cannot (it never downloads).
 * `claudeCodeContext` is the setting of that name: off, the account email is removed from the shared config first, as
 * a conversation's process does; on, it is left for the conversations that keep Claude Code's context. `onRateLimit` is
 * given every rate-limit report of a run (the plan's usage windows; see usage.ts).
 */
export function claudeRunner(paths: DataPaths, binary: () => Promise<string>, claudeCodeContext: () => boolean = () => false, onRateLimit?: (info: RateLimitInfo, model?: string) => void,
  system: { platform?: string; spawn?: typeof spawn; remove?: typeof rm } = {}): RunClaude {
  const platform = system.platform ?? process.platform;
  const start = system.spawn ?? spawn;
  const remove = system.remove ?? rm;
  const windows = platform === 'win32';
  return async (run) => {
    let file: string;
    try {
      file = await binary();
    } catch (error) {
      throw new ClaudeRunError('unavailable', `Claude Code is not available (${(error as Error).message})`);
    }
    const tools = run.tools ?? '';
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--tools', tools, ...(tools ? ['--allowedTools', tools] : []),
      '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--no-chrome',
      '--model', run.model, '--system-prompt', run.system];
    const env = claudeEnv(paths, {}, process.env, platform);
    if (!claudeCodeContext()) hideAccountEmail(paths.configDir);
    await mkdir(paths.tmpDir, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(paths.tmpDir, 'web-')); // mode 0700
    const events: Event[] = [];
    let stderr = '';
    try {
      await new Promise<void>((resolve, reject) => {
        // Its own process group, so a stop also ends anything Claude Code started. Not on Windows, where a detached console program
        // opens a window of its own and there are no groups to signal: there `killTree` ends the tree. `windowsHide` keeps it from
        // having a window either way.
        const child = start(file, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(windows ? {} : { detached: true }) });
        let pending = '';
        let size = 0;
        let settled = false;
        let guarded: Promise<void> = Promise.resolve();
        let billed = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          run.signal?.removeEventListener('abort', onAbort);
          killTree(child, { group: !windows, platform, spawn: start });
          if (error) reject(error); else resolve();
        };
        // A stop settles at once: a helper holding the pipes open must not keep the run waiting.
        const stop = (error: Error) => finish(error);
        const timer = setTimeout(() => stop(new ClaudeRunError('failed', 'Claude Code took too long')), run.timeoutMs ?? 60_000);
        const onAbort = () => stop(new ClaudeRunError('failed', 'cancelled'));
        run.signal?.addEventListener('abort', onAbort, { once: true });
        if (run.signal?.aborted) onAbort();
        const onLine = (line: string) => {
          let e: Event;
          try { e = JSON.parse(line); } catch { return; }
          events.push(e);
          if (e?.type === 'rate_limit_event') {
            try { onRateLimit?.(e.rate_limit_info ?? {}, run.model); } catch { /* a listener never breaks a run */ }
          }
          if (e?.type === 'rate_limit_event' && !billed && run.onBilled && billedToExtraUsage(e.rate_limit_info ?? {})) {
            billed = true;
            // Claude Code keeps going while the guard (and the owner) decides; a refusal stops it.
            guarded = run.onBilled(run.signal, e.rate_limit_info).catch((error: Error) => stop(new ClaudeRunError('billing', error.message)));
          }
        };
        child.stdout.setEncoding('utf8').on('data', (d: string) => {
          size += d.length;
          if (size > MAX_OUTPUT) return stop(new ClaudeRunError('failed', 'Claude Code wrote too much'));
          const lines = (pending + d).split('\n');
          pending = lines.pop()!;
          for (const line of lines) onLine(line);
        });
        child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-2000); });
        child.stdin.on('error', () => { /* reported through the exit */ });
        child.on('error', (error) => finish(new ClaudeRunError('unavailable', `Claude Code could not start (${(error as NodeJS.ErrnoException).code ?? error.name})`)));
        child.on('close', (code) => {
          if (pending) onLine(pending);
          pending = '';
          // A pending guard decides first, so its refusal is what the run ends with.
          if (code !== 0 && !events.some((e) => e?.type === 'result')) {
            const error = new ClaudeRunError(LIMIT.test(stderr) ? 'limit' : 'failed', `Claude Code exited with ${code}`);
            return void guarded.then(() => finish(error));
          }
          void guarded.then(() => finish());
        });
        child.stdin.end(run.prompt);
      });
      // The last event is the result. Tool calls come in the assistant events.
      const result = events.findLast((e) => e?.type === 'result');
      if (!result) throw new ClaudeRunError('failed', 'Claude Code gave no result');
      // Reported before the answer is checked below, so a run that then fails was still billed: the extension returns such a
      // failure as an error result carrying this usage (a thrown error would carry none), and pi counts it in its totals.
      // A run that ends without a result event (crash, time cap, cancel, a refused Extra Usage) reports none.
      if (result.usage && typeof result.usage === 'object') run.onUsage?.(toUsage(result.usage));
      const used = events.flatMap((e) => (e?.type === 'assistant' ? (e.message?.content ?? []) : []))
        .filter((b) => b?.type === 'tool_use' || b?.type === 'server_tool_use').map((b) => b.name);
      if (result.is_error || typeof result.result !== 'string') {
        const limit = events.findLast((e) => e?.type === 'rate_limit_event' && e.rate_limit_info?.status === 'rejected')?.rate_limit_info;
        if (limit) throw new ClaudeRunError('limit', limitMessage(limit));
        const text = String(result.result ?? result.subtype ?? '');
        if (isNotLoggedIn(text)) throw new ClaudeRunError('unavailable', NOT_SIGNED_IN);
        if (EXTRA_USAGE_REJECTION.test(text)) throw new ClaudeRunError('billing', classifiedMessage(text));
        throw new ClaudeRunError(LIMIT.test(text) ? 'limit' : 'failed', `Claude Code failed (${result.subtype ?? 'error'})`);
      }
      if (run.requireTool && !used.includes(run.requireTool)) throw new ClaudeRunError('failed', `Claude Code answered without using ${run.requireTool}`);
      return result.result;
    } finally {
      // A moment's retry: on Windows a folder is busy while the process that was in it is still ending.
      // A folder that cannot be removed stays in tmpDir; it must not replace the run's own answer or error.
      await remove(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  };
}
