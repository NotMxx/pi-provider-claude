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

/** The windows Claude Code names, as Gentle Shell labels its own (`5h`, `week`), and their length in seconds. */
const WINDOWS: Record<string, { label: string; seconds: number }> = {
  five_hour: { label: '5h', seconds: 18_000 },
  seven_day: { label: 'week', seconds: 604_800 },
  seven_day_opus: { label: 'week Opus', seconds: 604_800 },
  seven_day_sonnet: { label: 'week Sonnet', seconds: 604_800 },
  seven_day_overage_included: { label: 'week incl. overage', seconds: 604_800 },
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

/** The newest report of each plan window, and whether the newest report said the limit was reached. */
export class UsageTracker {
  private windows = new Map<string, { usedPercent: number; resetAt: number | null }>();
  private reached = false;
  private observedAt: number | undefined;
  /** Counts the reports that changed something, so a caller can tell whether a snapshot is new. */
  version = 0;

  /**
   * Takes one `rate_limit_info`. A window's percent is Claude Code's `utilization` times 100; a rejected window with no
   * utilization is 100 (the limit is reached); a window with neither is left out, never given a made-up percent.
   */
  record(info: RateLimitInfo, at: number = Date.now()): void {
    const before = JSON.stringify([[...this.windows], this.reached]);
    const reports: [string, { utilization?: unknown; resetsAt?: unknown; status?: unknown }][] = [];
    if (info.rateLimitType !== undefined) reports.push([info.rateLimitType, { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status }]);
    // The per-window entries are more exact than the top-level fields for the window they repeat.
    for (const [key, w] of Object.entries(info.unifiedWindows ?? {})) if (w && typeof w === 'object') reports.push([key, w]);
    let seen = false;
    for (const [key, w] of reports) {
      if (!WINDOWS[key]) continue;
      const used = finite(w.utilization) ? w.utilization * 100 : w.status === 'rejected' ? 100 : undefined;
      if (used === undefined) continue;
      const reset = resetTime(w.resetsAt);
      this.windows.set(key, { usedPercent: used, resetAt: reset ?? null });
      seen = true;
    }
    if (typeof info.status === 'string') this.reached = info.status === 'rejected';
    if (seen) this.observedAt = at;
    if (JSON.stringify([[...this.windows], this.reached]) !== before) this.version++;
  }

  /** The usage as of `now`: windows that have reset since they were read are dropped. Undefined when nothing is known. */
  snapshot(now: number): ProviderUsage | undefined {
    const windows = WINDOW_ORDER.flatMap((key) => {
      const w = this.windows.get(key);
      if (!w || (w.resetAt !== null && w.resetAt <= now)) return [];
      return [{ label: WINDOWS[key]!.label, usedPercent: w.usedPercent, windowSeconds: WINDOWS[key]!.seconds, resetAt: w.resetAt }];
    });
    if (!windows.length) return undefined;
    return { provider: PROVIDER_ID, fetchedAt: this.observedAt ?? now, limits: [{ name: LIMIT_NAME, limitReached: this.reached, windows }] };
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
