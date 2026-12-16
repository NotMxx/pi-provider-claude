// The plan usage Claude Code reports, offered to harnesses that show it. Gentle Shell (gentle-pi) reads a provider's usage
// from a source registered on `pi.events` under `gentle-pi:usage-source/v1` (its alt+u panel and status bar); a harness that
// does not listen simply never sees it. Nothing here asks Anthropic for anything: the source only holds what Claude Code
// already sent with conversation turns (provider.ts) and web tool calls (web/run.ts), the `rate_limit_event`s.
//
// What Claude Code 2.1.348 sends in `rate_limit_info` (read from a real run and from the binary's own schema text):
// `status` (allowed, allowed_warning, rejected), `rateLimitType`, `resetsAt` (seconds), and `unifiedWindows`, one entry per
// plan window (`five_hour`, `seven_day`, and for some accounts per-model or overage-included weekly ones) with
// `utilization` (the fraction used, 1 at the limit), `resetsAt` and `status`. Older reports and some events carry only the
// top-level fields, with or without a `utilization`. A limit that belongs to some models (Fable's weekly one) is not in
// `unifiedWindows` but in `usageScopes`: `claimed` is the scope the request's own model draws from and `others` the scopes
// of the account that request does not (`{usage_scope, utilization, resets_at, at_limit}`, an opaque id each; the fraction
// used and the reset in seconds as in `unifiedWindows`). See `UsageTracker` for how they become per-model limits.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MOST_SCOPES, resetTime, SCOPE_ID, scopeReports, type RateLimitInfo } from './billing.ts';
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

/** The window of a usage scope, as Claude Code 2.1.348 reports it (Fable's is a weekly one). */
const SCOPE_WINDOW = { label: 'week', seconds: 604_800 };
/** What Gentle Shell accepts as a model name for a limit (lib/model-fallback-policy.ts `SAFE_MODEL_NAME`), and a bound on it. */
const MODEL_NAME = /^[A-Za-z0-9._~:@+%-]{1,64}$/;
/** More models than this claiming one scope is no Claude Code behaviour: the rest are not kept. */
const MOST_MODELS = 16;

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
/** A fraction used as a percent, without the float noise of the product (0.55 is 55, not 55.00000000000001). */
const percentOf = (fraction: number): number => Math.round(fraction * 1e8) / 1e6;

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

/** What is known of one usage scope's use: its newest report (`percent` is the fraction used times 100). */
interface HeldScope { percent: number; atLimit: boolean; resetAt: number | null; at: number }
const scopeEnds = (w: HeldScope): number => w.resetAt ?? w.at + SCOPE_WINDOW.seconds * 1000;

/** A scope of the shared file: the models that claimed it (it is theirs), and its newest figure while that has not ended. */
interface SharedScope { models: Set<string>; held?: HeldScope }
interface Shared { windows: Map<string, Held>; scopes: Map<string, SharedScope> }

/** The windows and scopes of the shared file that make sense; anything else in it is ignored, never an error. */
function readShared(file: string | undefined): Shared {
  const read: Shared = { windows: new Map(), scopes: new Map() };
  if (!file) return read;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { windows?: Record<string, Partial<Held> | null>; scopes?: Record<string, Record<string, unknown> | null> } | null;
    for (const [key, w] of Object.entries(saved?.windows ?? {})) {
      if (!WINDOWS[key] || !w || typeof w !== 'object') continue;
      const { percent, rejected, resetAt, at } = w;
      if (typeof rejected !== 'boolean' || !finite(at) || !(resetAt === null || finite(resetAt))) continue;
      if (percent !== undefined && !finite(percent)) continue;
      read.windows.set(key, { percent, rejected, resetAt, at });
    }
    const scopes = saved?.scopes;
    for (const [id, s] of scopes && typeof scopes === 'object' ? Object.entries(scopes) : []) {
      if (read.scopes.size >= MOST_SCOPES) break;
      if (!SCOPE_ID.test(id) || !s || typeof s !== 'object' || !Array.isArray(s.models)) continue;
      const models = new Set((s.models as unknown[]).filter((m): m is string => typeof m === 'string' && MODEL_NAME.test(m)).slice(0, MOST_MODELS));
      const { percent, atLimit, resetAt, at } = s;
      const held = finite(percent) && typeof atLimit === 'boolean' && finite(at) && (resetAt === null || finite(resetAt)) ? { percent, atLimit, resetAt, at } : undefined;
      read.scopes.set(id, { models, ...(held ? { held } : {}) });
    }
  } catch { /* no file, or one that is not ours: nothing is shared yet */ }
  return read;
}

/**
 * The newest report of each provider-wide plan window, and of each usage scope a model claimed. Whether the plan limit is
 * reached is a property of each window (a rejected one), judged again at every snapshot against that window's own reset,
 * never one flag for the whole plan.
 *
 * A usage scope is a limit Claude Code reports outside `unifiedWindows` (Fable's weekly one). The scope a request
 * `claimed` belongs to the model that made it, so the tracker remembers which models claimed which scope (`claims`, kept
 * across resets, shared in the file); a scope no model ever claimed is never reported, as nothing says whose it is. Each
 * model that claimed a known scope gets a limit of its own, named with its pi model id: Gentle Shell cools a spent limit
 * down for the model of that name (lib/model-fallback-policy.ts `syncUsageCooldown`), which is the point, as the provider-wide
 * `claude` limit (always reported, first, and reached only by its own windows) would cool every model down.
 */
export class UsageTracker {
  private windows = new Map<string, Held>();
  /** The newest figure of each scope a model claimed; and which models claimed it. */
  private scopes = new Map<string, HeldScope>();
  private claims = new Map<string, Set<string>>();
  private observedAt: number | undefined;
  /** Counts the reports that changed something, so a caller can tell whether a snapshot is new. */
  version = 0;

  /**
   * With a `file`, the sessions of one data folder share what they were told: the windows and scopes it holds that have not
   * ended are adopted now (a fresh session shows the plan before its first turn), each report that changes something is
   * written back, and `sync` adopts what another session wrote since.
   */
  private readonly file: string | undefined;

  constructor(file?: string, now: number = Date.now()) {
    this.file = file;
    this.adopt(now);
  }

  /** Adds the models of a scope to the claims, as many as are kept. Returns whether any is new. */
  private claim(scope: string, models: Iterable<string>): boolean {
    let held = this.claims.get(scope);
    if (!held && this.claims.size >= MOST_SCOPES) return false;
    let added = false;
    for (const model of models) {
      if (!held) { held = new Set(); this.claims.set(scope, held); }
      if (held.has(model) || held.size >= MOST_MODELS) continue;
      held.add(model);
      added = true;
    }
    return added;
  }

  /**
   * Takes from the shared file each window and scope figure newer than the one held, unless it has ended, and every claim.
   * Never counts as a new report.
   */
  private adopt(now: number): void {
    const shared = readShared(this.file);
    for (const [key, w] of shared.windows) {
      if (endsAt(key, w) <= now) continue;
      const held = this.windows.get(key);
      if (held && held.at >= w.at) continue;
      this.windows.set(key, w);
      this.observedAt = Math.max(this.observedAt ?? 0, w.at);
    }
    for (const [id, s] of shared.scopes) {
      this.claim(id, s.models);
      if (!s.held || scopeEnds(s.held) <= now || !this.claims.has(id)) continue;
      const held = this.scopes.get(id);
      if (held && held.at >= s.held.at) continue;
      this.scopes.set(id, s.held);
      this.observedAt = Math.max(this.observedAt ?? 0, s.held.at);
    }
  }

  /** Reads what the other sessions wrote to the shared file. */
  sync(now: number = Date.now()): void {
    this.adopt(now);
  }

  /**
   * Writes what is held, newest of each against the file's (another session may have written meanwhile), as one atomic
   * replacement: a reader sees the old file or the new one, never half of it. Windows and scope figures that have ended are
   * not kept; the models that claimed a scope are, and are merged with the file's. A folder that cannot be written is not an
   * error: the usage just stays this session's.
   */
  private save(now: number): void {
    if (!this.file) return;
    try {
      const merged = readShared(this.file);
      for (const [key, w] of this.windows) if ((merged.windows.get(key)?.at ?? -1) < w.at) merged.windows.set(key, w);
      const windows = Object.fromEntries([...merged.windows].filter(([key, w]) => endsAt(key, w) > now));
      for (const [id, models] of this.claims) {
        const known = merged.scopes.get(id) ?? (merged.scopes.size < MOST_SCOPES ? { models: new Set<string>() } : undefined);
        if (!known) continue;
        for (const model of models) if (known.models.size < MOST_MODELS) known.models.add(model);
        const mine = this.scopes.get(id);
        if (mine && (known.held?.at ?? -1) < mine.at) known.held = mine;
        merged.scopes.set(id, known);
      }
      const scopes = Object.fromEntries([...merged.scopes].map(([id, { models, held }]) =>
        [id, { models: [...models].sort(), ...(held && scopeEnds(held) > now ? held : {}) }]));
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = join(dirname(this.file), `.${USAGE_FILE}.${process.pid}`);
      writeFileSync(temp, JSON.stringify({ windows, scopes }) + '\n', { mode: 0o600 });
      renameSync(temp, this.file);
    } catch { /* the plan usage is a courtesy: it never breaks a turn */ }
  }

  /** What the windows and scopes say, without when they were read: the same report read again later is not new usage. */
  private shown(): string {
    return JSON.stringify([
      [...this.windows].map(([key, { at: _at, ...w }]) => [key, w]),
      [...this.scopes].map(([id, { at: _at, ...w }]) => [id, w]),
      [...this.claims].map(([id, models]) => [id, [...models].sort()]),
    ]);
  }

  /**
   * Takes one `rate_limit_info`. A window's percent is Claude Code's `utilization` times 100. A rejected window with no
   * utilization has no stored percent: the snapshot reports it as 100% until its reset when it has one, and as the limit
   * reached without a window when it has none. An allowed one with none is left out, never given a made-up percent. A report
   * replaces what was known of the windows it names and of no other: an allowed report of one window never clears the
   * rejection of another. Per-model windows are ignored (see `WINDOWS`).
   *
   * `model` is the pi model id of the request the report came from. A scope the report says that request `claimed` becomes
   * that model's; a scope in `others` updates the figure of a scope some model already claimed, and no other. A scope's
   * percent is `utilization` times 100 (100 for one that is `at_limit` and gave none).
   */
  record(info: RateLimitInfo, at: number = Date.now(), model?: string): void {
    const before = this.shown();
    const reports: [string, { utilization?: unknown; resetsAt?: unknown; status?: unknown }][] = [];
    if (info.rateLimitType !== undefined) reports.push([info.rateLimitType, { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status }]);
    // The per-window entries are more exact than the top-level fields for the window they repeat.
    for (const [key, w] of Object.entries(info.unifiedWindows ?? {})) if (w && typeof w === 'object') reports.push([key, w]);
    let seen = false;
    for (const [key, w] of reports) {
      if (!WINDOWS[key]) continue;
      const rejected = w.status === 'rejected';
      const percent = finite(w.utilization) ? percentOf(w.utilization) : undefined;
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
    for (const r of scopeReports(info)) {
      if (r.claimed && model !== undefined && MODEL_NAME.test(model)) this.claim(r.scope, [model]);
      if (!this.claims.has(r.scope)) continue; // no model claimed it: whose limit it is, is not known
      const percent = r.utilization !== undefined ? percentOf(r.utilization) : r.atLimit ? 100 : undefined;
      if (percent === undefined) continue;
      this.scopes.set(r.scope, { percent, atLimit: r.atLimit === true, resetAt: r.resetAt ?? null, at });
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
   * window that is left is rejected and has no reset (one with a reset is a window at 100%, see below).
   *
   * A rejected window with no utilization but with a reset is reported as 100% until that reset: the limit is spent, and
   * Gentle Shell's fallback cooldown waits for the reset it reads in the window. Without a reset there is nothing to wait
   * for and no percent to give, and none is made up: the window is left out, so the limit is reached (the one thing known,
   * which the cooldown reads) and the `plan` says which window ("5h limit reached"), as Gentle Shell's panel draws no other
   * text for a limit. The windows that end after it are held back with it, as Gentle Shell reads a spent limit as spent until
   * the last of its windows resets, and the week must not keep the plan cooling down once the 5 hours are over.
   *
   * After the `claude` limit come the limits of the models that claimed a usage scope whose figure has not ended, one each,
   * named with the model id and holding its weekly window; each is reached when Claude Code said its scope is `at_limit`.
   * When nothing is known the snapshot has no limits and says `PENDING_NOTE` as its plan: a `fetch` that returned nothing
   * would be shown as "fetch failed". When only scopes are known, the `claude` limit is there all the same, empty and not
   * reached, so a spent scope never reads as the whole provider spent.
   */
  snapshot(now: number): ProviderUsage {
    const held = WINDOW_ORDER.flatMap((key) => {
      const w = this.windows.get(key);
      const ends = w ? endsAt(key, w) : 0;
      return w && ends > now ? [{ key, w, ends }] : [];
    });
    // The percent shown: the one reported; a rejected window that says when it resets is spent, so at least 100.
    const shownPercent = (w: Held) => (w.rejected && w.resetAt !== null ? Math.max(w.percent ?? 100, 100) : w.percent);
    const unnumbered = held.filter(({ w }) => w.rejected && shownPercent(w) === undefined);
    const until = Math.min(Infinity, ...unnumbered.map(({ ends }) => ends));
    const windows = held.flatMap(({ key, w, ends }) => {
      const usedPercent = shownPercent(w);
      return usedPercent === undefined || (!w.rejected && ends > until) ? [] : [{ label: WINDOWS[key]!.label, usedPercent, windowSeconds: WINDOWS[key]!.seconds, resetAt: w.resetAt }];
    });
    // A spent window with its reset says so by its 100%: Gentle Shell then waits for that reset. `limitReached` would make it
    // read every window as full and wait only for the earliest reset (the 5 hours of a spent week), so it is kept for a
    // rejection with no reset, which has no window to say it.
    const limitReached = held.some(({ w }) => w.rejected && w.resetAt === null);
    const byModel = new Map<string, HeldScope[]>();
    for (const [id, models] of this.claims) {
      const scope = this.scopes.get(id);
      if (!scope || scopeEnds(scope) <= now) continue;
      for (const model of [...models].sort()) if (model !== LIMIT_NAME) byModel.set(model, [...(byModel.get(model) ?? []), scope]);
    }
    const modelLimits = [...byModel].map(([name, scopes]) => ({
      name, limitReached: scopes.some((s) => s.atLimit),
      windows: scopes.map((s) => ({ label: SCOPE_WINDOW.label, usedPercent: s.percent, windowSeconds: SCOPE_WINDOW.seconds, resetAt: s.resetAt })),
    }));
    if (!limitReached && !windows.length && !modelLimits.length) return { provider: PROVIDER_ID, plan: PENDING_NOTE, fetchedAt: now, limits: [] };
    const plan = unnumbered.length ? `${unnumbered.map(({ key }) => WINDOWS[key]!.label).join(' + ')} limit reached` : undefined;
    return { provider: PROVIDER_ID, ...(plan ? { plan } : {}), fetchedAt: this.observedAt ?? now, limits: [{ name: LIMIT_NAME, limitReached, windows }, ...modelLimits] };
  }
}

/**
 * The usage as the source answers it: what the other sessions wrote to the shared file, adopted, then the snapshot. The usage
 * source and `/claude-status` both read it here, so the owner sees what Gentle Shell's panel does.
 */
export function usageSnapshot(tracker: UsageTracker, now: number): ProviderUsage {
  tracker.sync(now);
  return tracker.snapshot(now);
}

/**
 * The payload of the registration event: Gentle Shell calls `fetch` when it refreshes, and never over the network here.
 * `onFetch` is told of each call: only a harness that listens to the source ever makes one.
 */
export function usageSource(tracker: UsageTracker, onFetch?: () => void): UsageSource {
  return {
    schema: USAGE_SOURCE_SCHEMA,
    provider: PROVIDER_ID,
    pendingNote: PENDING_NOTE,
    fetch: async (_apiKey, _fetchFn, now) => {
      try { onFetch?.(); } catch { /* an observer never breaks the answer */ }
      return usageSnapshot(tracker, now);
    },
  };
}

/** One usage scope of a report, as the trace records it: its id, the percent used and whether it is at its limit (when Claude Code said), its reset (seconds), and the model that claimed it. */
export interface ReportedScope { scope: string; percent?: number; atLimit?: boolean; resetsAt?: number; models: string[] }

/** One plan window of a report, as the trace records it: its name, the percent used (when Claude Code gave a figure), its status and reset (seconds). */
export interface ReportedWindow { window: string; percent?: number; status?: string; resetsAt?: number }

const WORD = /^[a-z][a-z_]{0,39}$/;
const MOST_WINDOWS = 8;

/**
 * What one `rate_limit_info` says, for the trace: every window it names (the top-level one, then each of `unifiedWindows`, which
 * says more of the window it repeats) with its percent (`utilization` times 100, to a tenth), status and reset, and whether any is
 * rejected. Only what Claude Code gave: a window with no figure has no percent. Only words of letters and underscores are kept.
 * The usage scopes of the report (see `scopeReports`) follow, each with its id, percent, whether it is at its limit, its reset
 * (seconds) and `models`: the `model` of the request when the report says it claimed the scope. A spent scope is no plan limit,
 * so it does not count in `limitReached`.
 */
export function reportedUsage(info: RateLimitInfo, model?: string): { status?: string; limitReached: boolean; windows: ReportedWindow[]; scopes?: ReportedScope[] } {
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
  const scopes = scopeReports(info).map((r): ReportedScope => ({
    scope: r.scope,
    ...(r.utilization !== undefined ? { percent: Math.round(r.utilization * 1000) / 10 } : {}),
    ...(r.atLimit !== undefined ? { atLimit: r.atLimit } : {}),
    ...(r.resetAt !== undefined ? { resetsAt: Math.round(r.resetAt / 1000) } : {}),
    models: r.claimed && model !== undefined && MODEL_NAME.test(model) ? [model] : [],
  }));
  return {
    ...(typeof info.status === 'string' && WORD.test(info.status) ? { status: info.status } : {}),
    limitReached: info.status === 'rejected' || list.some((w) => w.status === 'rejected'),
    windows: list,
    ...(scopes.length ? { scopes } : {}),
  };
}
