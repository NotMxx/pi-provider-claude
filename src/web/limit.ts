// How many web runs go at once in this process. Each web call is one Claude Code process, and pi's codemode runs nested
// tool calls in parallel with no cap of its own (a subagent can fan out too), so `Promise.all` of N calls would start N
// processes at once, each a request on the owner's plan or Extra Usage. The runs past the cap wait in a queue.
import { ClaudeRunError } from './run.ts';

/** The most Claude Code web runs at once in one process, shared by `claude_web_search` and `claude_web_fetch`. */
export const WEB_CONCURRENCY = 4;

export interface Limiter {
  /**
   * Runs `task` when a slot is free, in the order the calls came. A call that waited runs `beforeStart` as it leaves the
   * queue, and its throw fails the call without running `task`. An abort of `signal` while it waits takes it out of the
   * queue at once and fails it as a cancelled call. The slot is free again whenever `task` ends, however it ends.
   */
  run<T>(task: () => Promise<T>, options?: { signal?: AbortSignal; beforeStart?: () => void }): Promise<T>;
}

const cancelled = () => new ClaudeRunError('failed', 'cancelled');

export function createLimiter(max: number): Limiter {
  let active = 0;
  const queue: (() => void)[] = [];
  const release = () => {
    active--;
    // The slot goes to the oldest waiting call, which owns it from now on.
    const next = queue.shift();
    if (next) { active++; next(); }
  };
  return {
    async run(task, { signal, beforeStart } = {}) {
      if (signal?.aborted) throw cancelled();
      if (active < max && queue.length === 0) active++;
      else {
        await new Promise<void>((resolve, reject) => {
          const start = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
          const onAbort = () => { queue.splice(queue.indexOf(start), 1); reject(cancelled()); };
          signal?.addEventListener('abort', onAbort, { once: true });
          queue.push(start);
        });
        // It owns a slot now; the session may have been blocked, or the call cancelled, while it waited.
        try {
          if (signal?.aborted) throw cancelled();
          beforeStart?.();
        } catch (error) {
          release();
          throw error;
        }
      }
      try { return await task(); } finally { release(); }
    },
  };
}

/** The process's one limiter for the web tools. */
export const webLimiter = createLimiter(WEB_CONCURRENCY);
