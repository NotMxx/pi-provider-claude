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

/** One usage scope as Claude Code 2.1.348 reports it: `utilization` is the fraction used, `resets_at` is seconds since the epoch. */
export type ScopeInfo = { utilization?: number; resets_at?: number; at_limit?: boolean };
/** A scope claimed by the model that made the request, and the other scopes Claude Code knows (an opaque id each). */
export type UsageScopes = { claimed?: ScopeInfo & { usage_scope?: string }; others?: Record<string, ScopeInfo | undefined> };

/** A scope report, read: the scope id, whether the model of the request claimed it, and what was given (the reset in milliseconds). */
export type ScopeReport = { scope: string; claimed: boolean; utilization?: number; resetAt?: number; atLimit?: boolean };

/** The ids Claude Code gives a usage scope: opaque, of letters, digits, `_` and `-`. */
export const SCOPE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** At most this many scopes of one report are read: Claude Code reports a handful, and a report is never trusted for more. */
export const MOST_SCOPES = 8;
const num = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The usage scopes a report carries (`usageScopes`, Claude Code 2.1.348): first the one the request's own model claimed, then
 * the others, which a request on any other model reports. Only what is well formed is read: an id of letters, digits, `_` and
 * `-`; `utilization` a number of 0 or more (the fraction used), `resets_at` a time, `at_limit` a boolean. A field that is
 * not is left out, never an error, and a report that is no object says nothing.
 */
export function scopeReports(info: RateLimitInfo): ScopeReport[] {
  const scopes: unknown = info?.usageScopes;
  if (!isRecord(scopes)) return [];
  const read = (scope: string, claimed: boolean, raw: unknown): ScopeReport => {
    const r = isRecord(raw) ? raw : {};
    const resetAt = resetTime(r.resets_at);
    return {
      scope, claimed, ...(num(r.utilization) ? { utilization: r.utilization } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}), ...(typeof r.at_limit === 'boolean' ? { atLimit: r.at_limit } : {}),
    };
  };
  const reports: ScopeReport[] = [];
  const mine = scopes.claimed;
  if (isRecord(mine) && typeof mine.usage_scope === 'string' && SCOPE_ID.test(mine.usage_scope)) reports.push(read(mine.usage_scope, true, mine));
  if (isRecord(scopes.others)) {
    for (const [scope, raw] of Object.entries(scopes.others)) {
      if (reports.length >= MOST_SCOPES) break;
      if (SCOPE_ID.test(scope) && !reports.some((r) => r.scope === scope)) reports.push(read(scope, false, raw));
    }
  }
  return reports;
}

export type RateLimitInfo = {
  status?: string; rateLimitType?: string; resetsAt?: number; isUsingOverage?: boolean; overageInUse?: boolean;
  /** The utilization of the window `rateLimitType` names, when Claude Code reports it at the top level. */
  utilization?: number;
  /** Every plan window Claude Code tracks, by `rateLimitType` name (`five_hour`, `seven_day`, ...). */
  unifiedWindows?: Record<string, WindowInfo | undefined>;
  /** The limits that belong to a model (Fable's weekly one) and are not in `unifiedWindows`; see `scopeReports`. */
  usageScopes?: UsageScopes;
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

const pad = (n: number) => String(n).padStart(2, '0');
/** A time as the owner's local clock reads it: `2026-12-16 14:31`. */
export const localTime = (ms: number) => {
  const at = new Date(ms);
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
 * What the guard decided for a request billed to Extra Usage, for the diagnostic trace: `allowed` (the mode allows it, or the session
 * accepted it before), `accepted` (the owner said yes now), `declined` (the owner said no, or could not be asked), `blocked`
 * (strict: the request stopped and the session is blocked). A guard that throws gives its decision to the error as
 * `extraUsageDecision`; an error with none (the request was aborted while the owner decided) has not decided.
 */
export type ExtraUsageDecision = 'allowed' | 'accepted' | 'declined' | 'blocked';
const decided = <E extends Error>(error: E, decision: ExtraUsageDecision): E => Object.assign(error, { extraUsageDecision: decision });

/**
 * What the `extraUsage` setting says for a request billed to Extra Usage: go on (with a warning) or throw. Shared by
 * conversation turns and the web tools, so both answer to the same mode and the same session's yes or no. It returns what it
 * decided when it goes on (`guardExtraUsage` is the same without the answer).
 */
export async function decideExtraUsage(hooks: ExtraUsageHooks, current: ClaudeSettings, session: string, signal?: AbortSignal, info?: RateLimitInfo, subject: Subject = 'turn'): Promise<ExtraUsageDecision> {
  let decision: ExtraUsageDecision = 'allowed';
  if (current.extraUsage === 'strict') {
    blockSession(hooks, session, info);
    throw decided(new Error(strictMessage(subject)), 'blocked');
  }
  if (current.extraUsage === 'ask' && !hooks.allowed?.has(session)) {
    // Claude Code keeps streaming while the owner decides; its events wait in the queue.
    const yes = await (hooks.ask?.(session, ASK_QUESTION, signal) ?? Promise.resolve(false)).catch(() => false);
    // A turn aborted while the owner decided ends aborted, and a late yes allows nothing.
    signal?.throwIfAborted();
    if (!yes) { hooks.declined?.add(session); throw decided(new Error(declinedMessage(subject, hooks.interactive?.() ?? true)), 'declined'); }
    hooks.allowed?.add(session);
    decision = 'accepted';
  }
  hooks.warn?.(EXTRA_USAGE_WARNING);
  return decision;
}

export async function guardExtraUsage(...args: Parameters<typeof decideExtraUsage>): Promise<void> {
  await decideExtraUsage(...args);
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
