// The plan usage Claude Code reports, offered to harnesses that show it. Gentle Shell (gentle-pi) reads a provider's usage
// from a source registered on `pi.events` under `gentle-pi:usage-source/v1` (its alt+u panel and status bar); a harness that
// does not listen simply never sees it. Nothing here asks Anthropic for anything: the source only holds what Claude Code
// already sent with conversation turns (provider.ts) and web tool calls (web/run.ts), the `rate_limit_event`s.
//
// What Claude Code 2.1.348 sends in `rate_limit_info` (read from a real run and from the binary's own schema text):
// `status` (allowed, allowed_warning, rejected), `rateLimitType`, `resetsAt` (seconds), and `unifiedWindows`, one entry per
// plan window (`five_hour`, `seven_day`, and for some accounts per-model or overage-included weekly ones) with
// `utilization` (the fraction used, 1 at the limit), `resetsAt` and `status`. Older reports and some events carry only the
// top-level fields, with or without a `utilization`.
import { resetTime, type RateLimitInfo } from './billing.ts';
import { PROVIDER_ID } from './env.ts';

export const USAGE_SOURCE_EVENT = 'gentle-pi:usage-source/v1';
export const USAGE_SOURCE_SCHEMA = 'gentle-pi.usage-source/v1';
/** What the panel says until the first report arrives. */
export const PENDING_NOTE = 'usage arrives with the first response';

/**
 * The plan windows that cover every model of the subscription, as Gentle Shell labels its own (`5h`, `week`), and their
 * length in seconds. Claude Code also reports per-model weekly windows (`seven_day_opus`, `seven_day_sonnet`,
 * `seven_day_overage_included`); they are left out on purpose. Gentle Shell's fallback cooldown (lib/model-fallback-policy.ts,
 * `syncUsageCooldown`) takes a spent limit it cannot tell is provider-wide (a source's limit never carries `scope`, see
 * `parseSourceUsageLimit` in lib/shell-usage.ts) for the whole provider when it is the only one, and for one model only when
 * its name is a model id. A name such as `week Opus` is no model id of ours (`claude-opus-5-5`, ...), so it would cool
 * nothing down by itself, and inside the `claude` limit it would make Sonnet look spent when only Opus is.
 */
const WINDOWS: Record<string, { label: string; seconds: number }> = {
  five_hour: { label: '5h', seconds: 18_000 },
  seven_day: { label: 'week', seconds: 604_800 },
};
const WINDOW_ORDER = Object.keys(WINDOWS);

/** Gentle Shell's own name for the main Anthropic limit, so the panel reads the same as for an API key. */
const LIMIT_NAME = 'claude';

/** The usage of one provider, as Gentle Shell's `ProviderUsage` (`parseProviderUsage` checks every field). */
export interface ProviderUsage {
  provider: string;
  plan?: string;
  fetchedAt: number;
  limits: { name: string; limitReached: boolean; windows: { label: string; usedPercent: number; windowSeconds: number; resetAt: number | null }[] }[];
}

export interface UsageSource {
  schema: typeof USAGE_SOURCE_SCHEMA;
  provider: string;
  pendingNote: string;
  fetch(apiKey: string | undefined, fetchFn: typeof fetch, now: number): Promise<ProviderUsage | undefined>;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** What is known of one plan window: its newest report. `percent` is absent for a rejected window Claude Code gave none for. */
interface Held {
  percent: number | undefined;
  rejected: boolean;
  resetAt: number | null;
  /** When the report was read, which bounds a rejection that came with no reset time. */
  at: number;
}

/**
 * The newest report of each provider-wide plan window. Whether the limit is reached is a property of each window (a
 * rejected one), judged again at every snapshot against that window's own reset, never one flag for the whole plan.
 */
export class UsageTracker {
  private windows = new Map<string, Held>();
  private observedAt: number | undefined;
  /** Counts the reports that changed something, so a caller can tell whether a snapshot is new. */
  version = 0;

  /**
   * Takes one `rate_limit_info`. A window's percent is Claude Code's `utilization` times 100; a rejected window with no
   * utilization is 100 (the limit is reached); a window with neither is left out, never given a made-up percent. A report
   * replaces what was known of the windows it names and of no other: an allowed report of one window never clears the
   * rejection of another. Per-model windows are ignored (see `WINDOWS`).
   */
  /** What the windows say, without when they were read: the same report read again later is not new usage. */
  private shown(): string {
    return JSON.stringify([...this.windows].map(([key, { at: _at, ...w }]) => [key, w]));
  }

  record(info: RateLimitInfo, at: number = Date.now()): void {
    const before = this.shown();
    const reports: [string, { utilization?: unknown; resetsAt?: unknown; status?: unknown }][] = [];
    if (info.rateLimitType !== undefined) reports.push([info.rateLimitType, { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status }]);
    // The per-window entries are more exact than the top-level fields for the window they repeat.
    for (const [key, w] of Object.entries(info.unifiedWindows ?? {})) if (w && typeof w === 'object') reports.push([key, w]);
    let seen = false;
    for (const [key, w] of reports) {
      if (!WINDOWS[key]) continue;
      const rejected = w.status === 'rejected';
      const percent = finite(w.utilization) ? w.utilization * 100 : undefined;
      if (percent === undefined && !rejected) {
        // Allowed, with no figure: whatever rejection the window held is over, and a figure it held is kept.
        if (typeof w.status === 'string' && this.windows.get(key)?.rejected) this.windows.delete(key);
        continue;
      }
      this.windows.set(key, { percent, rejected, resetAt: resetTime(w.resetsAt) ?? null, at });
      seen = true;
    }
    if (seen) this.observedAt = at;
    if (this.shown() !== before) this.version++;
  }

  /**
   * The usage as of `now`: windows that have reset since they were read are dropped, with any rejection they held (a
   * rejection with no reset time is dropped once a window's length has passed). `limitReached` is true when a window that is
   * left is rejected. Undefined when nothing is known.
   */
  snapshot(now: number): ProviderUsage | undefined {
    let limitReached = false;
    const windows = WINDOW_ORDER.flatMap((key) => {
      const w = this.windows.get(key);
      if (!w) return [];
      const ends = w.resetAt ?? (w.rejected ? w.at + WINDOWS[key]!.seconds * 1000 : null);
      if (ends !== null && ends <= now) return [];
      if (w.rejected) limitReached = true;
      return [{ label: WINDOWS[key]!.label, usedPercent: w.percent ?? 100, windowSeconds: WINDOWS[key]!.seconds, resetAt: w.resetAt }];
    });
    if (!windows.length) return undefined;
    return { provider: PROVIDER_ID, fetchedAt: this.observedAt ?? now, limits: [{ name: LIMIT_NAME, limitReached, windows }] };
  }
}

/** The payload of the registration event: Gentle Shell calls `fetch` when it refreshes, and never over the network here. */
export function usageSource(tracker: UsageTracker): UsageSource {
  return {
    schema: USAGE_SOURCE_SCHEMA,
    provider: PROVIDER_ID,
    pendingNote: PENDING_NOTE,
    fetch: async (_apiKey, _fetchFn, now) => tracker.snapshot(now),
  };
}
