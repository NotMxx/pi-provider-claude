// Idle compaction: as Claude Code's own (2.1.299 and later), a long conversation left idle is summarized shortly before
// its prompt cache expires, so the next prompt starts from a short context and the long one is never written to the cache
// again. The summary is asked as a continuation of the cached conversation (`ClaudeService.continueConversation`): the
// request of the last turn plus one user message, so the process that holds the conversation answers it and the prompt
// cache is read, not rewritten. pi's own compaction would send the conversation again under another prompt, with no
// tools: a request that shares nothing with the cache.
//
// How it runs:
// - `agent_end` starts a timer of `IDLE_COMPACTION_DELAY_MS` (the provider's warm idle time minus five minutes: 50 minutes).
//   Any activity cancels it: a prompt (`input`), a new run (`agent_start`), a model change, a compaction (another one's
//   `session_before_compact`, `session_compact`), the end of the session (`session_shutdown`, which also covers /new,
//   /resume, /fork and reload) or the start of one (`session_start`).
// - When it fires it checks that it still applies (the setting, a pi with a UI, the claude-subscription provider, the context
//   size, an idle agent, and a recorded conversation of this session that pi's own history ends with) and starts pi's
//   compaction, `ctx.compact`, with a one-time marker as its instructions. Only a compaction with that marker takes this
//   path: /compact, the threshold and the overflow compactions are pi's own, untouched.
// - That compaction's `session_before_compact` asks the summary and returns it with pi's own cut (`firstKeptEntryId`) and
//   token count. A summary turn that calls a tool, fails, is empty or is aborted, or a conversation that is not the
//   recorded one any more, cancels the compaction: it never falls back to pi's default, which is an uncached request.
// - A message typed while the summary runs is not lost: pi queues it ("Queued message for after compaction") and sends it
//   when the compaction ends, whatever the outcome; in RPC mode pi refuses a prompt during a compaction with an error, to
//   send again. Escape aborts the compaction (`event.signal`), which aborts the summary turn, and the queued message goes
//   at once.
// - Gentle Shell subagents never compact like this: they run `pi --mode rpc`, where pi reports a UI (`hasUI` is true, its dialogs
//   and `setStatus` go over the RPC protocol), so only the `GENTLE_PI_AGENTS_CHILD=1` marker Gentle Shell sets keeps them out.
//   A child of another harness that runs pi in RPC mode has `hasUI` true and no such marker, so it may compact like a session
//   with a terminal.
//
// The only thing recorded is metadata: the trace's `idle-compaction` event (see trace.ts), never the summary text.
import { randomUUID } from 'node:crypto';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { PROVIDER_ID } from './env.ts';
import { idleCompactionOffMessage, missingContextApis } from './pi-check.ts';
import { ContinuationError, WARM_IDLE_MS, type ClaudeService, type ConversationEnd } from './provider/provider.ts';
import { IDLE_COMPACTION_TOKENS, type ClaudeSettings } from './settings.ts';
import type { Trace } from './trace.ts';

/** How long before the warm process closes (and the cache expires) the summary is asked. */
export const IDLE_COMPACTION_LEAD_MS = 5 * 60_000;
/** How long after the last activity the summary is asked: the provider's warm idle time minus five minutes (50 minutes). */
export const IDLE_COMPACTION_DELAY_MS = WARM_IDLE_MS - IDLE_COMPACTION_LEAD_MS;

/** The user message that asks for the summary: nine sections, in our own wording. */
export const SUMMARY_REQUEST = `Pause the work: write a summary of this whole conversation so far. It will replace the conversation in a fresh context, so the work must be able to go on from it with nothing else.

Do not call any tools. Reply only with the summary, as plain text: no preamble, no closing remarks, nothing before the first section.

Be thorough and exact. Keep names, paths, commands, identifiers, error messages and numbers as they appeared, and any short excerpt of code that is needed. Write these nine sections, in this order, each under its title:

1. Primary Request and Intent: what the user asked for and why, including how the request changed along the way.
2. Key Technical Concepts: the technologies, frameworks, patterns and constraints that matter.
3. Files and Code Sections: every file read, created or changed, why it matters, what was done to it, and the code needed to continue.
4. Errors and Fixes: every error met, how it was fixed, and what the user said about it.
5. Problem Solving: the problems solved and the ones still open, with the reasoning and decisions behind them.
6. All User Messages: every message of the user that was not a tool result, in order, condensed in your own words, keeping every instruction and preference.
7. Pending Tasks: what was asked and is not done yet.
8. Current Work: exactly what was being done just before this message, with the files and code involved.
9. Optional Next Step: the step that follows directly from the current work and from the user's latest request, quoting their words where they say it; leave it out when there is none.`;

export interface IdleCompactionDeps {
  /** The extension's settings, read at every decision. */
  settings: () => ClaudeSettings;
  /** The running service, when there is one (none is opened until the first turn). */
  service: () => ClaudeService | undefined;
  /** The diagnostic trace, opened on first use. */
  trace: () => Trace;
  /** Milliseconds from the end of a run to the summary (default `IDLE_COMPACTION_DELAY_MS`); tests shorten it. */
  delayMs?: number;
}

/** One idle compaction, from the moment pi was asked to compact until it ends. */
interface Attempt {
  /** The compaction's `customInstructions`: only a compaction carrying it is this one. */
  marker: string;
  session: string;
  started: number;
  /** The context size when it started. */
  tokens: number;
  /** Whether its end was recorded (once). */
  done: boolean;
  /** What the summary turn gave, once it has. */
  summary?: { tokensBefore: number; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } };
}

/** What the owner is told when the compaction is cancelled, by reason (the trace holds the reason only). */
const REASONS: Record<string, string> = {
  'no-context': 'this session\'s conversation was not served since the extension started',
  'model-changed': 'the model changed',
  'conversation-changed': 'the conversation changed after its last answer',
  'tool-call': 'the model called a tool instead of writing the summary',
  empty: 'the summary was empty',
  'extra-usage': 'the summary would be billed to Extra Usage, which is not asked while you are away',
};

/**
 * Whether pi's own history ends with the recorded answer: the last entry that adds to the context is that assistant
 * message. Anything after it (a prompt, a shell command's output, a note) is a conversation the recorded one does not hold.
 */
export function endsWithAnswer(entries: readonly { type: string; message?: unknown }[], end: ConversationEnd): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === 'message') {
      const message = entry.message as { role?: string; timestamp?: number; responseId?: string } | undefined;
      return message?.role === 'assistant' && message.timestamp === end.timestamp && (end.responseId === undefined || message.responseId === end.responseId);
    }
    if (entry.type === 'custom_message' || entry.type === 'branch_summary' || entry.type === 'compaction') return false;
  }
  return false;
}

export function registerIdleCompaction(pi: ExtensionAPI, deps: IdleCompactionDeps): void {
  const delay = deps.delayMs ?? IDLE_COMPACTION_DELAY_MS;
  let timer: NodeJS.Timeout | undefined;
  let running: Attempt | undefined;
  /** When the wait began, on the wall clock: a timer's clock stops while the machine sleeps, the prompt cache's does not. */
  let waitStarted = 0;

  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  /** The setting (read once) and the model when idle compaction is on for `ctx`: the setting, a pi with a UI (not a subagent), and a model of this provider. */
  const wanted = (ctx: ExtensionContext) => {
    const setting = deps.settings().idleCompaction ?? '200k';
    const model = ctx.model;
    // gentle-pi runs its subagents as `pi --mode rpc`, where pi reports a UI (rpc-extension-ui.md: `hasUI` is true in RPC); it marks them
    // with GENTLE_PI_AGENTS_CHILD. Other harnesses' RPC children carry no marker, so a UI is all that is checked for them.
    if (setting === 'off' || !ctx.hasUI || process.env.GENTLE_PI_AGENTS_CHILD === '1' || model?.provider !== PROVIDER_ID) return undefined;
    return { setting, model };
  };

  /** Whether an idle compaction applies to `ctx`'s session now, and with what context size and recorded answer. */
  const applies = (ctx: ExtensionContext): { session: string; tokens: number; end: ConversationEnd } | undefined => {
    const on = wanted(ctx);
    if (!on) return undefined;
    const { setting, model } = on;
    const tokens = ctx.getContextUsage()?.tokens;
    if (typeof tokens !== 'number' || tokens < IDLE_COMPACTION_TOKENS[setting]) return undefined;
    const session = ctx.sessionManager.getSessionId();
    const end = deps.service()?.lastEnd(session);
    if (!end || end.model.provider !== model.provider || end.model.id !== model.id) return undefined;
    return { session, tokens, end };
  };

  /** Whether the one warning of a pi without the context members was shown. */
  let warnedMissing = false;
  const schedule = (ctx: ExtensionContext) => {
    cancel();
    try {
      // An older pi may lack a member of the context: idle compaction is off for it, said once, instead of failing at each use.
      const missing = missingContextApis(ctx);
      if (missing.length) {
        if (!warnedMissing && wanted(ctx)) {
          warnedMissing = true;
          ctx.ui.notify(idleCompactionOffMessage(missing), 'warning');
        }
        return;
      }
      if (!applies(ctx)) return;
    } catch { return; } // a context of a session that was replaced
    waitStarted = Date.now();
    timer = setTimeout(() => fire(ctx), delay);
    timer.unref?.();
  };

  /** Records the attempt's end in the trace, once; false when it was recorded already. */
  const note = (attempt: Attempt, outcome: 'compacted' | 'cancelled' | 'failed', reason?: string) => {
    if (attempt.done) return false;
    attempt.done = true;
    try {
      const usage = attempt.summary?.usage;
      deps.trace().at(attempt.session)('idle-compaction', {
        tokensBefore: attempt.summary?.tokensBefore ?? attempt.tokens, outcome, ...(reason ? { reason } : {}),
        cacheRead: usage?.cacheRead ?? null, cacheWrite: usage?.cacheWrite ?? null, input: usage?.input ?? null, output: usage?.output ?? null,
        duration: Date.now() - attempt.started,
      });
    } catch { /* the trace only observes */ }
    return true;
  };

  const tell = (ctx: ExtensionContext, text: string, level: 'info' | 'warning') => {
    try { ctx.ui.notify(text, level); } catch { /* a context of a session that was replaced */ }
  };

  function fire(ctx: ExtensionContext) {
    timer = undefined;
    let found: ReturnType<typeof applies>;
    try {
      // Still idle (a run, a compaction or a retry may have started), and still the conversation that was recorded.
      // Woken after the warm process closed and the cache expired (a machine that slept): the summary would write it all again.
      if (Date.now() - waitStarted >= delay + IDLE_COMPACTION_LEAD_MS) return;
      found = ctx.isIdle() && !running ? applies(ctx) : undefined;
      if (!found || !endsWithAnswer(ctx.sessionManager.getBranch(), found.end)) return;
    } catch { return; }
    const attempt: Attempt = { marker: randomUUID(), session: found.session, started: Date.now(), tokens: found.tokens, done: false };
    running = attempt;
    const finished = () => { if (running === attempt) running = undefined; };
    try {
      ctx.compact({
        customInstructions: attempt.marker,
        onComplete: (result) => {
          finished();
          if (note(attempt, 'compacted')) tell(ctx, `Compacted while idle: ${(attempt.summary?.tokensBefore ?? result.tokensBefore).toLocaleString('en-US')} tokens summarized`, 'info');
        },
        onError: (error) => {
          finished();
          // A cancel of ours was told already; this is pi's own refusal ("Nothing to compact", "Already compacted"), or a failure after the summary.
          if (note(attempt, 'failed', 'pi-error')) tell(ctx, `Idle compaction did not run: ${error.message}`, 'warning');
        },
      });
    } catch {
      finished();
    }
  }

  pi.on('agent_end', (_event, ctx) => { schedule(ctx); });
  for (const event of ['agent_start', 'input', 'model_select', 'session_start', 'session_shutdown', 'session_compact'] as const) {
    pi.on(event as 'agent_start', () => { cancel(); });
  }

  pi.on('session_before_compact', async (event, ctx) => {
    const attempt = running;
    // Anyone else's compaction (/compact, the threshold, an overflow) is pi's own, and ends the idle wait.
    if (!attempt || event.reason !== 'manual' || event.customInstructions !== attempt.marker) {
      cancel();
      return undefined;
    }
    const cancelled = (reason: string, detail?: string) => {
      // An abort is the owner's own (Escape): nothing to explain.
      if (note(attempt, 'cancelled', reason) && reason !== 'aborted') {
        tell(ctx, `Idle compaction skipped: ${detail ?? REASONS[reason] ?? reason}. The conversation is as it was; pi's own compaction still applies when it needs it.`, 'warning');
      }
      return { cancel: true as const };
    };
    const service = deps.service();
    const end = service?.lastEnd(attempt.session);
    if (!service || !end) return cancelled('no-context');
    if (ctx.model?.provider !== end.model.provider || ctx.model.id !== end.model.id) return cancelled('model-changed');
    if (!endsWithAnswer(event.branchEntries, end)) return cancelled('conversation-changed');
    try {
      const { text, message } = await service.continueConversation(attempt.session, SUMMARY_REQUEST, { model: end.model, signal: event.signal });
      attempt.summary = { tokensBefore: event.preparation.tokensBefore, usage: message.usage };
      return {
        compaction: {
          summary: text,
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
          usage: message.usage,
          details: { idleCompaction: true },
        },
      };
    } catch (error) {
      if (error instanceof ContinuationError) return cancelled(error.reason, error.reason === 'error' ? `the summary request failed (${error.message})` : undefined);
      return cancelled('error', `the summary request failed (${error instanceof Error ? error.message : String(error)})`);
    }
  });
}
