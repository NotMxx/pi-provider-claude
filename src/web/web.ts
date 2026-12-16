// What the web tools ask Claude Code, from sottile-plugin-claude's `src/web/web.ts`: Claude Code's own `WebSearch` for a
// search and its `WebFetch` to read a page, each one run on Haiku with only that tool, which it must use. Each call is a
// turn on the owner's Claude plan.
import { capAnswer, EXTRACT_SYSTEM, parseModelResults, RESULTS_FORMAT, type SearchResult } from './prompts.ts';
import { webLimiter, type Limiter } from './limit.ts';
import type { ClaudeRun, RunClaude } from './run.ts';

export { WEB_CONCURRENCY } from './limit.ts';

/** The model the web runs use: the smallest, as the run only searches or reads and reports. */
export const WEB_MODEL = 'claude-haiku-5-5';

/**
 * A search or a page can take a while; past this the run stops with its own reason. It counts from when the run starts,
 * not while the call waits for a free slot (see limit.ts), so a queued call is not timed out before it ran.
 */
const TIMEOUT_MS = 90_000;

const SEARCH_SYSTEM = `You run exactly one web search with the WebSearch tool and report its results. Never search twice. ${RESULTS_FORMAT}`;
const WEBFETCH_SYSTEM = `Fetch the page with the WebFetch tool once, then answer for another assistant. ${EXTRACT_SYSTEM}`;

export type WebOptions = Pick<ClaudeRun, 'signal' | 'onBilled' | 'onUsage'> & {
  /** Run as a call that had to wait leaves the queue, before Claude Code starts; it throws to refuse the call. */
  beforeStart?: () => void;
};

export interface WebRequests {
  search(query: string, options?: WebOptions): Promise<SearchResult[]>;
  fetch(url: string, question?: string, options?: WebOptions): Promise<string>;
}

const isWebUrl = (url: string) => { try { return ['http:', 'https:'].includes(new URL(url).protocol); } catch { return false; } };

/**
 * The requests on a runner; bad input is refused before anything runs, and a run's error passes through. At most
 * `WEB_CONCURRENCY` runs go at once in the process (`limiter`, shared by both tools); the other calls wait in order.
 */
export function webRequests(run: RunClaude, limiter: Limiter = webLimiter): WebRequests {
  const limited = (request: ClaudeRun, { beforeStart, ...options }: WebOptions) =>
    limiter.run(() => run({ ...request, ...options }), { signal: options.signal, beforeStart });
  return {
    async search(query, options = {}) {
      if (typeof query !== 'string' || !query.trim()) throw new Error('claude_web_search needs a query');
      const text = await limited({
        system: SEARCH_SYSTEM, prompt: `Search the web once for: ${query}`, tools: 'WebSearch', requireTool: 'WebSearch',
        model: WEB_MODEL, timeoutMs: TIMEOUT_MS,
      }, options);
      return parseModelResults(text);
    },
    async fetch(url, question, options = {}) {
      if (typeof url !== 'string' || !isWebUrl(url)) throw new Error('claude_web_fetch needs an http or https URL');
      const ask = typeof question === 'string' && question.trim() ? question : 'Give the text of the page.';
      const answer = await limited({
        system: WEBFETCH_SYSTEM, prompt: `URL: ${url}\nQuestion: ${ask}`, tools: 'WebFetch', requireTool: 'WebFetch',
        model: WEB_MODEL, timeoutMs: TIMEOUT_MS,
      }, options);
      return capAnswer(answer);
    },
  };
}
