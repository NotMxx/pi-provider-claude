// Claude Code's usage reports as the owner reads them: the plan limit reached, and the usage-credit (Extra Usage) guard.
// Conversation turns (provider.ts) and the web tools (web/run.ts) read the same `rate_limit_event`s, so both use this.
import type { ClaudeSettings } from './settings.ts';

/**
 * The owner's side of the usage-credit guard. `ask` returns whether the owner accepts Extra Usage for the session (false
 * when no one can be asked); `warn` shows a turn billed to Extra Usage; `allowed` holds the sessions the owner accepted
 * it for, in memory only, so a new session or a restart asks again.
 */
export interface ExtraUsageHooks {
  ask?: (session: string, message: string, signal?: AbortSignal) => Promise<boolean>;
  warn?: (message: string) => void;
  allowed?: Set<string>;
  /**
   * The sessions whose owner said no (or could not be asked): their next turns stop before anything reaches Claude
   * Code, so a host retrying on another model (Gentle Shell's fallback) is not billed again. Cleared by allow-session.
   */
  declined?: Set<string>;
  /**
   * The sessions blocked in `strict` mode after their first request billed to Extra Usage (from a turn or a web call):
   * their next turns and web calls stop before anything reaches Claude Code. The value is when the block ends, in
   * milliseconds since the epoch: the reset of the plan window Claude Code reported, or `undefined` when it reported none
   * (then it holds until the mode changes, allow-session, or a restart). In memory only, like `allowed`.
   */
  blocked?: Map<string, number | undefined>;
  /** The clock for a block's end (default `Date.now`); tests replace it. */
  now?: () => number;
  /**
   * Whether someone can answer right now (pi has a UI). Without one (print mode, a background subagent) an error does not
   * tell anyone to "try again". Default: yes.
   */
  interactive?: () => boolean;
}

/** What a request is called in its error: a conversation `turn`, or a web tool `call`. */
export type Subject = 'turn' | 'call';

/** How Claude Code names its limit windows (`rateLimitType`), as the owner reads them. */
const WINDOWS: Record<string, string> = {
  five_hour: '5-hour', seven_day: 'weekly', seven_day_opus: 'weekly Opus', seven_day_sonnet: 'weekly Sonnet',
  seven_day_overage_included: 'weekly', overage: 'extra usage',
};

/**
 * One plan window as Claude Code reports it in `unifiedWindows` (2.1.348): `utilization` is the fraction used (1 at the
 * limit, above 1 when usage ran past the cap), `resetsAt` is seconds since the epoch.
 */
export type WindowInfo = { utilization?: number; resetsAt?: number; status?: string; surpassedThreshold?: number };

export type RateLimitInfo = {
  status?: string; rateLimitType?: string; resetsAt?: number; isUsingOverage?: boolean; overageInUse?: boolean;
  /** The utilization of the window `rateLimitType` names, when Claude Code reports it at the top level. */
  utilization?: number;
  /** Every plan window Claude Code tracks, by `rateLimitType` name (`five_hour`, `seven_day`, ...). */
  unifiedWindows?: Record<string, WindowInfo | undefined>;
};

/**
 * The error a turn ends with when the plan limit is reached: the window, and when it resets in local time. It says
 * "usage limit", which Gentle Shell's subagents read as quota and answer with their fallback model.
 */
export function limitMessage(info: RateLimitInfo): string {
  const window = info.rateLimitType ? WINDOWS[info.rateLimitType] : undefined;
  let text = `Claude subscription usage limit reached${window ? ` (${window} window)` : ''}`;
  const reset = resetTime(info.resetsAt);
  if (reset !== undefined) text += `; it resets at ${localTime(reset)}`;
  return `${text}.`;
}

/** A reported reset time as milliseconds since the epoch: seconds as Claude Code reports it, or milliseconds as they are. */
export const resetTime = (resetsAt: unknown): number | undefined =>
  typeof resetsAt === 'number' && Number.isFinite(resetsAt) ? (resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) : undefined;

const localTime = (ms: number) => {
  const at = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};

// The usage-credit guard. Claude Code's `isUsingOverage` is set only when a plan window is used up and overage is
// allowed; Anthropic's third-party Extra Usage billing shows only as `overageInUse` (the
// `anthropic-ratelimit-unified-overage-in-use` header, with `rateLimitType: "overage"`), so any of them counts. The
// `extraUsage` setting decides what happens (strict, ask, allow). Every message says "billing", which pi does not retry.
export const billedToExtraUsage = (info: RateLimitInfo) =>
  info.overageInUse === true || info.isUsingOverage === true || (info.rateLimitType === 'overage' && info.status !== 'rejected');

const BILLED = 'Claude Code billing: this request was billed to Extra Usage (usage credits), not your Claude plan.';
export const EXTRA_USAGE_WARNING = 'Claude Code billing: this turn is billed to Extra Usage (usage credits), not your Claude plan.';
const strictMessage = (subject: Subject) =>
  `${BILLED} The ${subject} was stopped so no more requests are billed (extra usage: strict). Turn Extra Usage off at ` +
  'claude.ai/settings/usage, or change the mode to ask or allow with /claude-settings.';
/**
 * What a turn or web call ends with when its session is blocked after a first request billed to Extra Usage in strict
 * mode: nothing was sent to Claude Code. `until` is when the block ends, when Claude Code reported the plan window's reset.
 */
export const blockedMessage = (until?: number) =>
  `${BILLED} Nothing was sent: this session stays stopped after its first request billed to Extra Usage (extra usage: strict), so ` +
  `no more requests are billed${until === undefined ? '' : `; it is released when the plan window resets at ${localTime(until)}`}. ` +
  'Turn Extra Usage off at claude.ai/settings/usage, or change the mode to ask or allow with /claude-settings, ' +
  'or choose allow-session under Extra usage in /claude-settings.';
/**
 * What a request ends with when Extra Usage was not accepted for its session. A turn tells the owner to choose allow-session
 * "and try again" only while someone can answer (`interactive`); a web call never does, as the model must not retry it
 * (the owner is told instead).
 */
export const declinedMessage = (subject: Subject = 'turn', interactive = true) =>
  `${BILLED} The ${subject} was stopped: Extra Usage was not accepted for this session (extra usage: ask). To accept it for this ` +
  `session only, ${subject === 'call' ? 'the user can choose' : 'choose'} allow-session under Extra usage in /claude-settings${subject === 'turn' && interactive ? ' and try again' : ''}.`;
/**
 * What a side turn (an idle compaction's summary, which the owner did not start and may not be watching) ends with when
 * Extra Usage is not accepted for its session in `ask` mode: nothing is asked, and the session is not marked declined.
 */
export const sideTurnMessage = () =>
  `${BILLED} The summary was stopped: Extra Usage is not asked about for a request you did not make (extra usage: ask). ` +
  'To accept it for this session only, choose allow-session under Extra usage in /claude-settings.';
export const ASK_QUESTION = `${BILLED} Continue this pi session on Extra Usage? A yes holds for this session only.`;

/** Anthropic's refusal to bill a request it classified as Extra Usage. */
export const EXTRA_USAGE_REJECTION = /out of extra usage|third-party apps now draw from your extra usage|draws? from your usage credits/i;

export const classifiedMessage = (original: string) =>
  'Claude Code billing: Anthropic classified this request as Extra Usage (not plan usage) and refused it, since Extra Usage is ' +
  'off or used up. The wording of the system prompt can cause this; try turning Claude Code context on in /claude-settings (keep ' +
  `Claude Code's own system prompt) or change pi's system prompt. Original error: ${original}`;

/**
 * What the `extraUsage` setting says for a request billed to Extra Usage: go on (with a warning) or throw. Shared by
 * conversation turns and the web tools, so both answer to the same mode and the same session's yes or no.
 */
export async function guardExtraUsage(hooks: ExtraUsageHooks, current: ClaudeSettings, session: string, signal?: AbortSignal, info?: RateLimitInfo, subject: Subject = 'turn'): Promise<void> {
  if (current.extraUsage === 'strict') {
    blockSession(hooks, session, info);
    throw new Error(strictMessage(subject));
  }
  if (current.extraUsage === 'ask' && !hooks.allowed?.has(session)) {
    // Claude Code keeps streaming while the owner decides; its events wait in the queue.
    const yes = await (hooks.ask?.(session, ASK_QUESTION, signal) ?? Promise.resolve(false)).catch(() => false);
    // A turn aborted while the owner decided ends aborted, and a late yes allows nothing.
    signal?.throwIfAborted();
    if (!yes) { hooks.declined?.add(session); throw new Error(declinedMessage(subject, hooks.interactive?.() ?? true)); }
    hooks.allowed?.add(session);
  }
  hooks.warn?.(EXTRA_USAGE_WARNING);
}

/** Blocks the session after its first request billed to Extra Usage, until the plan window's reset when that is reported and still ahead. */
function blockSession(hooks: ExtraUsageHooks, session: string, info?: RateLimitInfo) {
  if (!hooks.blocked) return;
  const reset = resetTime(info?.resetsAt);
  hooks.blocked.set(session, reset !== undefined && reset > (hooks.now ?? Date.now)() ? reset : undefined);
}

/**
 * Strict mode: throws before anything reaches Claude Code when the session is blocked. A block past the plan window's reset
 * is lifted here. Other modes never block (a block from before a mode change is cleared by the change).
 */
export function assertNotBlocked(hooks: ExtraUsageHooks, current: ClaudeSettings, session: string): void {
  if (current.extraUsage !== 'strict' || !hooks.blocked?.has(session)) return;
  const until = hooks.blocked.get(session);
  if (until !== undefined && (hooks.now ?? Date.now)() >= until) { hooks.blocked.delete(session); return; }
  throw new Error(blockedMessage(until));
}
