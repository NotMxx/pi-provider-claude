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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resetTime, type RateLimitInfo } from './billing.ts';
import { PROVIDER_ID } from './env.ts';

export const USAGE_SOURCE_EVENT = 'gentle-pi:usage-source/v1';
export const USAGE_SOURCE_SCHEMA = 'gentle-pi.usage-source/v1';
/**
 * What the panel says until the first report arrives. It is the source's `pendingNote` and also the `plan` of the snapshot a
 * fresh session answers with: Gentle Shell shows its own "fetch failed" for a `fetch` that returns nothing, and runs that
 * fetch the moment the source is registered, so the note itself would never be seen.
 */
export const PENDING_NOTE = 'usage arrives with the first response';
/** The file, in the extension's data folder, where sessions share the last plan usage they were told. */
export const USAGE_FILE = 'usage.json';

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
  fetch(apiKey: string | undefined, fetchFn: typeof fetch, now: number): Promise<ProviderUsage>;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/**
 * What is known of one plan window: its newest report. `percent` is absent for a rejected window Claude Code gave none for,
 * and for the mark that an allowed report with no figure leaves where a rejection was (nothing to show, and newer than the
 * rejection it replaces, which a session that reads the shared file needs to see).
 */
interface Held {
  percent: number | undefined;
  rejected: boolean;
  resetAt: number | null;
  /** When the report was read, which bounds a window that came with no reset time (it ends one window length later). */
  at: number;
}

/** When the window the report describes ends: its reset, or one window length after it was read when it gave none. */
const endsAt = (key: string, w: Held): number => w.resetAt ?? w.at + WINDOWS[key]!.seconds * 1000;

/** The windows of the shared file that make sense; anything else in it is ignored, never an error. */
function readShared(file: string | undefined): Map<string, Held> {
  const read = new Map<string, Held>();
  if (!file) return read;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { windows?: Record<string, Partial<Held> | null> } | null;
    for (const [key, w] of Object.entries(saved?.windows ?? {})) {
      if (!WINDOWS[key] || !w || typeof w !== 'object') continue;
      const { percent, rejected, resetAt, at } = w;
      if (typeof rejected !== 'boolean' || !finite(at) || !(resetAt === null || finite(resetAt))) continue;
      if (percent !== undefined && !finite(percent)) continue;
      read.set(key, { percent, rejected, resetAt, at });
    }
  } catch { /* no file, or one that is not ours: nothing is shared yet */ }
  return read;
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
   * With a `file`, the sessions of one data folder share what they were told: the windows it holds that have not ended are
   * adopted now (a fresh session shows the plan before its first turn), each report that changes something is written
   * back, and `sync` adopts what another session wrote since.
   */
  private readonly file: string | undefined;

  constructor(file?: string, now: number = Date.now()) {
    this.file = file;
    this.adopt(now);
  }

  /** Takes from the shared file each window newer than the one held, unless it has ended. Never counts as a new report. */
  private adopt(now: number): void {
    for (const [key, w] of readShared(this.file)) {
      if (endsAt(key, w) <= now) continue;
      const held = this.windows.get(key);
      if (held && held.at >= w.at) continue;
      this.windows.set(key, w);
      this.observedAt = Math.max(this.observedAt ?? 0, w.at);
    }
  }

  /** Reads what the other sessions wrote to the shared file. */
  sync(now: number = Date.now()): void {
    this.adopt(now);
  }

  /**
   * Writes the windows held, newest of each against the file's (another session may have written meanwhile), as one atomic
   * replacement: a reader sees the old file or the new one, never half of it. Windows that have ended are not kept. A
   * folder that cannot be written is not an error: the usage just stays this session's.
   */
  private save(now: number): void {
    if (!this.file) return;
    try {
      const merged = readShared(this.file);
      for (const [key, w] of this.windows) if ((merged.get(key)?.at ?? -1) < w.at) merged.set(key, w);
      const windows = Object.fromEntries([...merged].filter(([key, w]) => endsAt(key, w) > now));
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = join(dirname(this.file), `.${USAGE_FILE}.${process.pid}`);
      writeFileSync(temp, JSON.stringify({ windows }) + '\n', { mode: 0o600 });
      renameSync(temp, this.file);
    } catch { /* the plan usage is a courtesy: it never breaks a turn */ }
  }

  /**
   * Takes one `rate_limit_info`. A window's percent is Claude Code's `utilization` times 100. A rejected window with no
   * utilization has no percent (the limit is reached, and the snapshot says only that); an allowed one with none is left
   * out, never given a made-up percent. A report replaces what was known of the windows it names and of no other: an allowed
   * report of one window never clears the rejection of another. Per-model windows are ignored (see `WINDOWS`).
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
        if (typeof w.status === 'string' && this.windows.get(key)?.rejected) {
          this.windows.set(key, { percent: undefined, rejected: false, resetAt: resetTime(w.resetsAt) ?? null, at });
        }
        continue;
      }
      this.windows.set(key, { percent, rejected, resetAt: resetTime(w.resetsAt) ?? null, at });
      seen = true;
    }
    if (seen) this.observedAt = at;
    if (this.shown() !== before) {
      this.version++;
      this.save(at);
    }
  }

  /**
   * The usage as of `now`: windows that have ended since they were read are dropped, with any rejection they held (a window
   * that came with no reset time ends one window length after it was read, rejected or not). `limitReached` is true while a
   * window that is left is rejected.
   *
   * A rejected window with no utilization is reported without a window: Gentle Shell's windows all carry a percent, and
   * nothing is made up for it, so the limit is reached (the one thing known, which its fallback cooldown reads) and the
   * `plan` says which window ("5h limit reached"), as Gentle Shell's panel draws no other text for a limit. The windows
   * that end after it are held back with it, as Gentle Shell reads a spent limit as spent until the last of its windows
   * resets, and the week must not keep the plan cooling down once the 5 hours are over. When nothing is known the snapshot has no
   * limits and says `PENDING_NOTE` as its plan: a `fetch` that returned nothing would be shown as "fetch failed".
   */
  snapshot(now: number): ProviderUsage {
    const held = WINDOW_ORDER.flatMap((key) => {
      const w = this.windows.get(key);
      const ends = w ? endsAt(key, w) : 0;
      return w && ends > now ? [{ key, w, ends }] : [];
    });
    const unnumbered = held.filter(({ w }) => w.rejected && w.percent === undefined);
    const until = Math.min(Infinity, ...unnumbered.map(({ ends }) => ends));
    const windows = held.flatMap(({ key, w, ends }) =>
      w.percent === undefined || (!w.rejected && ends > until) ? [] : [{ label: WINDOWS[key]!.label, usedPercent: w.percent, windowSeconds: WINDOWS[key]!.seconds, resetAt: w.resetAt }]);
    const limitReached = held.some(({ w }) => w.rejected);
    if (!limitReached && !windows.length) return { provider: PROVIDER_ID, plan: PENDING_NOTE, fetchedAt: now, limits: [] };
    const plan = unnumbered.length ? `${unnumbered.map(({ key }) => WINDOWS[key]!.label).join(' + ')} limit reached` : undefined;
    return { provider: PROVIDER_ID, ...(plan ? { plan } : {}), fetchedAt: this.observedAt ?? now, limits: [{ name: LIMIT_NAME, limitReached, windows }] };
  }
}

/** The payload of the registration event: Gentle Shell calls `fetch` when it refreshes, and never over the network here. */
export function usageSource(tracker: UsageTracker): UsageSource {
  return {
    schema: USAGE_SOURCE_SCHEMA,
    provider: PROVIDER_ID,
    pendingNote: PENDING_NOTE,
    fetch: async (_apiKey, _fetchFn, now) => {
      tracker.sync(now);
      return tracker.snapshot(now);
    },
  };
}

/** One plan window of a report, as the trace records it: its name, the percent used (when Claude Code gave a figure), its status and reset (seconds). */
export interface ReportedWindow { window: string; percent?: number; status?: string; resetsAt?: number }

const WORD = /^[a-z][a-z_]{0,39}$/;
const MOST_WINDOWS = 8;

/**
 * What one `rate_limit_info` says, for the trace: every window it names (the top-level one, then each of `unifiedWindows`, which
 * says more of the window it repeats) with its percent (`utilization` times 100, to a tenth), status and reset, and whether any is
 * rejected. Only what Claude Code gave: a window with no figure has no percent. Only words of letters and underscores are kept.
 */
export function reportedUsage(info: RateLimitInfo): { status?: string; limitReached: boolean; windows: ReportedWindow[] } {
  const entries: [string, { utilization?: unknown; resetsAt?: unknown; status?: unknown }][] = [];
  if (info.rateLimitType !== undefined) entries.push([info.rateLimitType, { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status }]);
  for (const [key, w] of Object.entries(info.unifiedWindows ?? {})) if (w && typeof w === 'object') entries.push([key, w]);
  const windows = new Map<string, ReportedWindow>();
  for (const [key, w] of entries) {
    if (!WORD.test(key) || (!windows.has(key) && windows.size >= MOST_WINDOWS)) continue;
    windows.set(key, {
      window: key,
      ...(finite(w.utilization) ? { percent: Math.round(w.utilization * 1000) / 10 } : {}),
      ...(typeof w.status === 'string' && WORD.test(w.status) ? { status: w.status } : {}),
      ...(finite(w.resetsAt) ? { resetsAt: w.resetsAt } : {}),
    });
  }
  const list = [...windows.values()];
  return {
    ...(typeof info.status === 'string' && WORD.test(info.status) ? { status: info.status } : {}),
    limitReached: info.status === 'rejected' || list.some((w) => w.status === 'rejected'),
    windows: list,
  };
}
