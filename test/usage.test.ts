// S1: the plan usage the source reports, from Claude Code's rate-limit reports, through the tracker's public interface
// (`record` and `snapshot`; the source's `fetch` is the snapshot, see extension.test.ts for the registration).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { scopeReports, type RateLimitInfo } from '../src/billing.ts';
import { PENDING_NOTE, reportedUsage, UsageTracker, USAGE_FILE } from '../src/usage.ts';
import { scratch } from './fixtures/scratch.ts';

const T0 = 1_797_000_000_000; // ms
const sec = (ms: number) => ms / 1000;
const H = 3_600_000;
const FIVE_HOUR_RESET = T0 + 2 * H;
const WEEK_RESET = T0 + 48 * H;
const OPUS_RESET = T0 + 24 * H;

/** A report as Claude Code sends it: the top-level fields and the per-window entries. */
const report = (status: string, rateLimitType: string, windows: RateLimitInfo['unifiedWindows'] = {}, resetsAt?: number): RateLimitInfo =>
  ({ status, rateLimitType, ...(resetsAt === undefined ? {} : { resetsAt: sec(resetsAt) }), unifiedWindows: windows });
const win = (utilization: number | undefined, reset: number, status = 'allowed') => ({ ...(utilization === undefined ? {} : { utilization }), resetsAt: sec(reset), status });

const limits = (t: UsageTracker, now = T0) => t.snapshot(now)?.limits;
const labels = (t: UsageTracker, now = T0) => limits(t, now)?.[0]?.windows.map((w) => w.label);
/** What a fresh session (or one whose windows all ended) answers with: no limits, and the pending note as the plan. */
const PENDING = (now: number) => ({ provider: 'claude-subscription', plan: PENDING_NOTE, fetchedAt: now, limits: [] });

test('the claude limit holds only the provider-wide windows: per-model weekly windows are not reported', () => {
  const t = new UsageTracker();
  t.record(report('allowed', 'five_hour', {
    five_hour: win(0.2, FIVE_HOUR_RESET), seven_day: win(0.3, WEEK_RESET), seven_day_opus: win(0.9, OPUS_RESET),
    seven_day_sonnet: win(0.1, OPUS_RESET), seven_day_overage_included: win(0.5, OPUS_RESET),
  }), T0);
  const snap = t.snapshot(T0)!;
  assert.deepEqual(snap.limits.map((l) => l.name), ['claude'], 'no limit of its own for a model window');
  assert.deepEqual(snap.limits[0]!.windows.map((w) => [w.label, w.usedPercent]), [['5h', 20], ['week', 30]]);
});

test('a rejected per-model window does not mark the provider limit reached, and shows nothing when nothing provider-wide is known', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'seven_day_opus', { seven_day_opus: win(1, OPUS_RESET, 'rejected') }, OPUS_RESET), T0);
  assert.deepEqual(t.snapshot(T0), PENDING(T0));
  t.record(report('allowed', 'five_hour', { five_hour: win(0.2, FIVE_HOUR_RESET) }), T0);
  assert.equal(limits(t)![0]!.limitReached, false, 'Sonnet is still usable on this plan');
  t.record(report('rejected', 'seven_day_opus', { seven_day_opus: win(1, OPUS_RESET, 'rejected') }, OPUS_RESET), T0);
  assert.deepEqual(limits(t)!.map((l) => [l.name, l.limitReached]), [['claude', false]]);
});

test('a rejected provider-wide window marks the limit reached, from the top-level report alone or from its own entry', () => {
  const top = new UsageTracker();
  top.record(report('rejected', 'five_hour', { five_hour: { resetsAt: sec(FIVE_HOUR_RESET), status: 'rejected' } }, FIVE_HOUR_RESET), T0);
  assert.deepEqual(top.snapshot(T0), { provider: 'claude-subscription', fetchedAt: T0, limits: [{ name: 'claude', limitReached: false, windows: [{ label: '5h', usedPercent: 100, windowSeconds: 18_000, resetAt: FIVE_HOUR_RESET }] }] },
    'S1: rejected with no utilization but with its reset: 100% until that reset (Gentle Shell cools down until then)');
  const full = new UsageTracker();
  full.record(report('rejected', 'five_hour', { five_hour: win(1, FIVE_HOUR_RESET, 'rejected') }, FIVE_HOUR_RESET), T0);
  assert.deepEqual(limits(full), [{ name: 'claude', limitReached: false, windows: [{ label: '5h', usedPercent: 100, windowSeconds: 18_000, resetAt: FIVE_HOUR_RESET }] }], 'a reported 100% is shown');
  assert.equal(full.snapshot(T0).plan, undefined);
  const own = new UsageTracker();
  own.record(report('allowed', 'five_hour', { seven_day: win(1.02, WEEK_RESET, 'rejected') }), T0);
  assert.deepEqual(limits(own)!.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]), [[false, [['week', 102]]]]);
});

test('an allowed report for one window does not clear the rejection of another', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', { five_hour: win(1, FIVE_HOUR_RESET, 'rejected') }, FIVE_HOUR_RESET), T0);
  t.record(report('allowed', 'seven_day', { seven_day: win(0.4, WEEK_RESET) }), T0 + 1000);
  assert.equal(limits(t, T0 + 1000)![0]!.windows.some((w) => w.usedPercent >= 100), true);
  assert.deepEqual(labels(t, T0 + 1000), ['5h', 'week']);
  // An allowed report that carries both windows (the usual one) replaces the rejection of the one it reports.
  t.record(report('allowed', 'five_hour', { five_hour: win(0.05, FIVE_HOUR_RESET), seven_day: win(0.4, WEEK_RESET) }), T0 + 2000);
  assert.equal(limits(t, T0 + 2000)![0]!.limitReached, false);
});

test('an allowed report with no utilization for the rejected window clears that rejection, and one for another window does not', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
  t.record({ status: 'allowed', rateLimitType: 'seven_day', resetsAt: sec(WEEK_RESET) }, T0 + 1);
  assert.equal(limits(t)![0]!.windows.some((w) => w.usedPercent >= 100), true, 'a report about the week says nothing of the 5-hour window');
  t.record({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: sec(FIVE_HOUR_RESET) }, T0 + 2);
  assert.deepEqual(t.snapshot(T0 + 2), PENDING(T0 + 2), 'no rejection and no percent left: no limits reported, not an invented figure');
});

test('a rejection holds until its window resets, and is not reported after (a rejected window stored without utilization expires at its reset)', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
  assert.equal(limits(t, FIVE_HOUR_RESET - 1)![0]!.windows.some((w) => w.usedPercent >= 100), true);
  assert.deepEqual(t.snapshot(FIVE_HOUR_RESET), PENDING(FIVE_HOUR_RESET), 'at the reset the window is a new one');
  assert.deepEqual(t.snapshot(FIVE_HOUR_RESET + H), PENDING(FIVE_HOUR_RESET + H));
});

test('after the 5-hour window resets, the week that was fine stays reported and the limit is no longer reached', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', { five_hour: win(1, FIVE_HOUR_RESET, 'rejected'), seven_day: win(0.4, WEEK_RESET) }, FIVE_HOUR_RESET), T0);
  assert.equal(limits(t)![0]!.windows.some((w) => w.usedPercent >= 100), true);
  const later = limits(t, FIVE_HOUR_RESET + 1)!;
  assert.deepEqual(later.map((l) => [l.limitReached, l.windows.map((w) => w.label)]), [[false, ['week']]]);
});

test('each window is tracked on its own: the week rejected and then the 5-hour window reported allowed leaves the week reached', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'seven_day', { seven_day: win(1, WEEK_RESET, 'rejected') }, WEEK_RESET), T0);
  t.record(report('allowed', 'five_hour', { five_hour: win(0.1, FIVE_HOUR_RESET) }), T0 + 5);
  assert.deepEqual(limits(t, T0 + 5)!.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]), [[false, [['5h', 10], ['week', 100]]]]);
  t.record(report('allowed', 'seven_day', { seven_day: win(0.01, WEEK_RESET) }), T0 + 10);
  assert.equal(limits(t, T0 + 10)![0]!.limitReached, false, 'a later report of the week replaces its rejection');
});

test('a rejection with no reset time and no percent reports the limit reached without a window, and is not kept past the length of its window', () => {
  const t = new UsageTracker();
  t.record({ status: 'rejected', rateLimitType: 'five_hour' }, T0);
  assert.deepEqual(t.snapshot(T0 + H), { provider: 'claude-subscription', plan: '5h limit reached', fetchedAt: T0, limits: [{ name: 'claude', limitReached: true, windows: [] }] });
  assert.equal(limits(t, T0 + 5 * H - 1)![0]!.limitReached, true);
  assert.deepEqual(t.snapshot(T0 + 5 * H), PENDING(T0 + 5 * H));
});

test('S3: a rejection with a utilization but no reset time keeps its percent, and ends one window length after it was read', () => {
  const t = new UsageTracker();
  t.record({ status: 'rejected', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1, status: 'rejected' } } }, T0);
  assert.deepEqual(limits(t, T0 + H)!.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent, w.resetAt])]), [[true, [['5h', 100, null]]]]);
  assert.deepEqual(t.snapshot(T0 + 5 * H), PENDING(T0 + 5 * H));
});

test('S3: a window that is allowed and has no reset time expires one window length after it was read, and drops out', () => {
  const t = new UsageTracker();
  t.record({ status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.4, status: 'allowed' }, seven_day: { utilization: 0.2, status: 'allowed' } } }, T0);
  assert.deepEqual(limits(t, T0 + 5 * H - 1)![0]!.windows.map((w) => [w.label, w.usedPercent, w.resetAt]), [['5h', 40, null], ['week', 20, null]]);
  assert.deepEqual(limits(t, T0 + 5 * H)![0]!.windows.map((w) => w.label), ['week'], 'the 5-hour window is gone after its length');
  assert.deepEqual(t.snapshot(T0 + 168 * H), PENDING(T0 + 168 * H), 'and the week after its own');
});

test('S1: a rejected window with no utilization and no reset reports no percent: the limit is reached, the plan says which window, and the windows that end after it are held back', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', { five_hour: { status: 'rejected' }, seven_day: win(0.4, WEEK_RESET) }), T0);
  const snap = t.snapshot(T0 + H);
  assert.deepEqual(snap, { provider: 'claude-subscription', plan: '5h limit reached', fetchedAt: T0, limits: [{ name: 'claude', limitReached: true, windows: [] }] },
    'the week is not reported while the 5 hours are spent: Gentle Shell would keep the plan cooling down until the week resets');
  assert.ok(!JSON.stringify(snap).includes('100'));
  const later = t.snapshot(T0 + 5 * H);
  assert.deepEqual(later.limits.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]), [[false, [['week', 40]]]]);
  assert.equal(later.plan, undefined);
  // The week rejected with no utilization and no reset as well: both are named, and neither has a percent.
  t.record(report('rejected', 'seven_day', { seven_day: { status: 'rejected' } }), T0 + 1);
  assert.equal(t.snapshot(T0 + H).plan, '5h + week limit reached');
});

test('S1: a rejected window with no utilization but with a reset is 100% until that reset, the window that is fine stays, and nothing is left to say in the plan', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', { five_hour: { resetsAt: sec(FIVE_HOUR_RESET), status: 'rejected' }, seven_day: win(0.4, WEEK_RESET) }, FIVE_HOUR_RESET), T0);
  const snap = t.snapshot(T0 + H);
  // The spent window says so with its 100% and its reset: `limitReached` would make Gentle Shell wait for the earliest
  // reset of every window instead.
  assert.deepEqual(snap, { provider: 'claude-subscription', fetchedAt: T0, limits: [{ name: 'claude', limitReached: false, windows: [
    { label: '5h', usedPercent: 100, windowSeconds: 18_000, resetAt: FIVE_HOUR_RESET },
    { label: 'week', usedPercent: 40, windowSeconds: 604_800, resetAt: WEEK_RESET },
  ] }] });
  // At the 5-hour reset the rejection is over and the week stays.
  assert.deepEqual(limits(t, FIVE_HOUR_RESET)!.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]), [[false, [['week', 40]]]]);
  // The week alone, rejected with its reset and no figure: 100% for the week.
  const w = new UsageTracker();
  w.record({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: sec(WEEK_RESET) }, T0);
  assert.deepEqual(limits(w), [{ name: 'claude', limitReached: false, windows: [{ label: 'week', usedPercent: 100, windowSeconds: 604_800, resetAt: WEEK_RESET }] }]);
  assert.equal(w.snapshot(T0).plan, undefined);
});

test('S1: a rejected week with its reset next to a 5-hour window that is fine cools down until the week resets, not the 5 hours', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'seven_day', { five_hour: win(0.1, FIVE_HOUR_RESET), seven_day: { resetsAt: sec(WEEK_RESET), status: 'rejected' } }, WEEK_RESET), T0);
  const [claude] = limits(t)!;
  assert.equal(claude!.limitReached, false);
  // Gentle Shell's cooldown: a limit is spent when reached or when a window is at 100%, and waits for the earliest reset of
  // the windows that are full.
  const full = claude!.windows.filter((w) => claude!.limitReached || w.usedPercent >= 100);
  assert.deepEqual(full.map((w) => [w.label, w.resetAt]), [['week', WEEK_RESET]]);
  assert.deepEqual(claude!.windows.map((w) => [w.label, w.usedPercent]), [['5h', 10], ['week', 100]]);
});

test('S1: a rejected window that reports a figure under 100 with its reset is still shown spent, at 100%', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', { five_hour: { utilization: 0.97, resetsAt: sec(FIVE_HOUR_RESET), status: 'rejected' } }, FIVE_HOUR_RESET), T0);
  assert.deepEqual(limits(t)!.map((l) => [l.limitReached, l.windows.map((w) => w.usedPercent)]), [[false, [100]]]);
});

test('version counts the reports that changed the snapshot, not the ones that repeat it or only concern a model window', () => {
  const t = new UsageTracker();
  assert.equal(t.version, 0);
  const first = report('allowed', 'five_hour', { five_hour: win(0.2, FIVE_HOUR_RESET) });
  t.record(first, T0);
  assert.equal(t.version, 1);
  t.record(first, T0);
  assert.equal(t.version, 1);
  t.record(first, T0 + 60_000);
  assert.equal(t.version, 1, 'the same report read later is not new usage');
  t.record(report('allowed', 'seven_day_opus', { seven_day_opus: win(0.9, OPUS_RESET) }), T0);
  assert.equal(t.version, 1);
  t.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
  assert.equal(t.version, 2);
});

// S3: the sessions of one data folder share the last plan usage they were told, in `usage.json`.
const shared = () => join(scratch('ppc-usage-'), 'data', USAGE_FILE);
const five = (pct: number) => report('allowed', 'five_hour', { five_hour: win(pct, FIVE_HOUR_RESET) });
const week = (pct: number) => report('allowed', 'seven_day', { seven_day: win(pct, WEEK_RESET) });
const shown = (t: UsageTracker, now = T0) => limits(t, now)![0]!.windows.map((w) => [w.label, w.usedPercent]);
const modeOf = (f: string) => statSync(f).mode & 0o777;

test('S3: a report that changes the usage is written to the shared file as one atomic replacement, readable by the owner only, and the folder is created', () => {
  const file = shared();
  const t = new UsageTracker(file, T0);
  assert.equal(existsSync(file), false, 'nothing is written before a report');
  t.record(five(0.31), T0);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.windows), ['five_hour']);
  assert.deepEqual(readdirSync(join(file, '..')), [USAGE_FILE], 'no temporary file is left');
  assert.equal(modeOf(file), 0o600);
});

test('S3: a fresh tracker is seeded from the shared file with the windows that have not ended, before any report', () => {
  const file = shared();
  const first = new UsageTracker(file, T0);
  first.record(report('allowed', 'five_hour', { five_hour: win(0.31, FIVE_HOUR_RESET), seven_day: win(0.43, WEEK_RESET) }), T0);
  const second = new UsageTracker(file, T0 + 1000);
  assert.deepEqual(shown(second, T0 + 1000), [['5h', 31], ['week', 43]]);
  assert.equal(second.version, 0, 'what was read is not a new report of this session');
  assert.equal(second.snapshot(T0 + 1000).fetchedAt, T0, 'and it is as old as the report that made it');
  const later = new UsageTracker(file, FIVE_HOUR_RESET + 1);
  assert.deepEqual(shown(later, FIVE_HOUR_RESET + 1), [['week', 43]], 'a window that ended before the load is not adopted');
  assert.deepEqual(new UsageTracker(file, WEEK_RESET + 1).snapshot(WEEK_RESET + 1), PENDING(WEEK_RESET + 1));
});

test('S3: a rejection is shared too, and an allowed report with no figure that ends it is shared as well', () => {
  const file = shared();
  const a = new UsageTracker(file, T0);
  a.record(report('rejected', 'five_hour', { five_hour: { status: 'rejected' } }), T0);
  const b = new UsageTracker(file, T0 + 1);
  assert.equal(b.snapshot(T0 + 1).plan, '5h limit reached');
  assert.equal(limits(b, T0 + 1)![0]!.limitReached, true);
  b.record({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: sec(FIVE_HOUR_RESET) }, T0 + 2);
  assert.deepEqual(new UsageTracker(file, T0 + 3).snapshot(T0 + 3), PENDING(T0 + 3), 'the rejection that ended is not brought back by the file');
});

test('S3: an absent, malformed or foreign file is ignored without a word, and the next report replaces it', () => {
  for (const content of [undefined, '', '{', 'null', '[]', '{"windows":null}', '{"windows":{"five_hour":{"rejected":"yes","at":1}}}',
    '{"windows":{"five_hour":{"percent":"20","rejected":false,"resetAt":null,"at":1797000000000}}}', '{"windows":{"nope":{"percent":1,"rejected":false,"resetAt":null,"at":1797000000000}}}']) {
    const file = shared();
    if (content !== undefined) { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content); }
    const t = new UsageTracker(file, T0);
    assert.deepEqual(t.snapshot(T0), PENDING(T0), String(content));
    t.record(five(0.2), T0);
    assert.deepEqual(shown(new UsageTracker(file, T0), T0), [['5h', 20]], String(content));
  }
});

test('S3: a report that repeats the usage does not write the file again, and one that changes it does', () => {
  const file = shared();
  const t = new UsageTracker(file, T0);
  t.record(five(0.2), T0);
  writeFileSync(file, '{"windows":{}}\n');
  t.record(five(0.2), T0 + 60_000);
  assert.equal(readFileSync(file, 'utf8'), '{"windows":{}}\n');
  t.record(five(0.3), T0 + 120_000);
  assert.notEqual(readFileSync(file, 'utf8'), '{"windows":{}}\n');
});

test('S3: two sessions keep each other\'s windows, the newest report of a window wins, and sync reads what the other wrote', () => {
  const file = shared();
  const a = new UsageTracker(file, T0);
  const b = new UsageTracker(file, T0);
  a.record(five(0.2), T0 + 10);
  b.record(week(0.5), T0 + 20);
  assert.deepEqual(shown(new UsageTracker(file, T0 + 30), T0 + 30), [['5h', 20], ['week', 50]], 'b did not overwrite a\'s window with its own file');
  assert.deepEqual(shown(a, T0 + 30), [['5h', 20]]);
  a.sync(T0 + 30);
  assert.deepEqual(shown(a, T0 + 30), [['5h', 20], ['week', 50]]);
  assert.equal(a.version, 1, 'the other session\'s report is not a new one of this session');
  // An older report written late never replaces a newer one.
  b.record(five(0.1), T0 + 5);
  assert.deepEqual(shown(new UsageTracker(file, T0 + 40), T0 + 40), [['5h', 20], ['week', 50]]);
  a.record(five(0.6), T0 + 50);
  b.sync(T0 + 60);
  assert.deepEqual(shown(b, T0 + 60), [['5h', 60], ['week', 50]]);
});

test('S3: a shared file that cannot be written is not an error, and the session keeps its own usage', () => {
  const blocker = join(scratch('ppc-usage-'), 'file');
  writeFileSync(blocker, 'not a folder');
  const t = new UsageTracker(join(blocker, USAGE_FILE), T0);
  assert.doesNotThrow(() => t.record(five(0.2), T0));
  assert.deepEqual(shown(t), [['5h', 20]]);
});

test('PRESERVE: a tracker with no shared file behaves as before: it reads and writes nothing', () => {
  const t = new UsageTracker();
  t.record(five(0.2), T0);
  t.sync(T0);
  assert.deepEqual(shown(t), [['5h', 20]]);
  assert.equal(t.version, 1);
});

// ---- S2: what a report says, for the trace ----

test('S2 reportedUsage: every window a report names with its percent, status and reset, and whether the limit is reached', () => {
  assert.deepEqual(reportedUsage({
    status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.1, resetsAt: 5,
    unifiedWindows: { five_hour: { utilization: 0.423, resetsAt: 1797392400, status: 'allowed_warning' }, seven_day: { utilization: 0.1, resetsAt: 1797900000, status: 'allowed' } },
  }), {
    status: 'allowed_warning', limitReached: false,
    windows: [{ window: 'five_hour', percent: 42.3, status: 'allowed_warning', resetsAt: 1797392400 }, { window: 'seven_day', percent: 10, status: 'allowed', resetsAt: 1797900000 }],
  }, 'the per-window entry says more of the window the top level repeats');
  assert.deepEqual(reportedUsage({ status: 'rejected', rateLimitType: 'five_hour' }), { status: 'rejected', limitReached: true, windows: [{ window: 'five_hour', status: 'rejected' }] }, 'no figure, no percent');
  assert.equal(reportedUsage({ status: 'allowed', unifiedWindows: { seven_day: { status: 'rejected', utilization: 1 } } }).limitReached, true, 'a rejected window is a reached limit');
  assert.deepEqual(reportedUsage({}), { limitReached: false, windows: [] });
});

test('S2 reportedUsage: only words and numbers are kept, and at most eight windows', () => {
  const windows = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`w_${String.fromCharCode(97 + i)}`, { utilization: 0.5 }]));
  const r = reportedUsage({ status: 'Free text!', rateLimitType: 'five_hour', unifiedWindows: { ...windows, 'Bad Key': { utilization: 0.5 }, seven_day: { utilization: Infinity, status: 'a b', resetsAt: NaN } as never } });
  assert.equal(r.status, undefined);
  assert.equal(r.windows.length, 8);
  assert.ok(r.windows.every((w) => /^[a-z_]+$/.test(w.window)));
  assert.deepEqual(reportedUsage({ rateLimitType: 'seven_day', unifiedWindows: { seven_day: { utilization: Infinity, status: 'a b', resetsAt: NaN } as never } }).windows, [{ window: 'seven_day' }]);
});

test('S1: the 100% of a rejected window with a reset is shared through usage.json, and ends at the reset', () => {
  const file = shared();
  const a = new UsageTracker(file, T0);
  a.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
  const b = new UsageTracker(file, T0 + 1);
  assert.deepEqual(limits(b, T0 + 1), [{ name: 'claude', limitReached: false, windows: [{ label: '5h', usedPercent: 100, windowSeconds: 18_000, resetAt: FIVE_HOUR_RESET }] }]);
  assert.deepEqual(new UsageTracker(file, FIVE_HOUR_RESET).snapshot(FIVE_HOUR_RESET), PENDING(FIVE_HOUR_RESET));
});

// ---------------------------------------------------------------- S2: usage scopes (Claude Code 2.1.348 `usageScopes`)
// A scope is an opaque id; the turn on model M that claims it says it is M's limit, turns on other models report it under `others`.
const SCOPE = '264d05e766ec';
const SCOPE_RESET = T0 + 72 * H;
const FABLE = 'claude-fable-5-2';
const FABLE_1 = 'claude-fable-5-1';
const HAIKU = 'claude-haiku-5-5';
const claimed = (utilization: number | undefined, atLimit = false, resetAt: number | null = SCOPE_RESET, id = SCOPE, more: Partial<RateLimitInfo> = {}): RateLimitInfo =>
  ({ status: 'allowed', ...more, usageScopes: { claimed: { usage_scope: id, ...(utilization === undefined ? {} : { utilization }), ...(resetAt === null ? {} : { resets_at: sec(resetAt) }), at_limit: atLimit }, others: {} } });
const others = (utilization: number, atLimit = false, id = SCOPE, resetAt = SCOPE_RESET): RateLimitInfo =>
  ({ status: 'allowed', usageScopes: { others: { [id]: { utilization, resets_at: sec(resetAt), at_limit: atLimit } } } });
const weekOf = (percent: number, resetAt = SCOPE_RESET) => ({ label: 'week', usedPercent: percent, windowSeconds: 604_800, resetAt });
const summary = (t: UsageTracker, now = T0) => limits(t, now)!.map((l) => [l.name, l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]);

test('S2 scopeReports: the claimed scope and the others as Claude Code sends them, resets in milliseconds, nothing else', () => {
  assert.deepEqual(scopeReports(claimed(0.25, false, SCOPE_RESET)), [{ scope: SCOPE, claimed: true, utilization: 0.25, resetAt: SCOPE_RESET, atLimit: false }]);
  assert.deepEqual(scopeReports(others(0.1, true)), [{ scope: SCOPE, claimed: false, utilization: 0.1, resetAt: SCOPE_RESET, atLimit: true }]);
  assert.deepEqual(scopeReports({ usageScopes: { claimed: { usage_scope: 'a1', utilization: 0.5, resets_at: sec(SCOPE_RESET), at_limit: false }, others: { b2: { utilization: 0.2, resets_at: sec(SCOPE_RESET), at_limit: false } } } }).map((r) => [r.scope, r.claimed]), [['a1', true], ['b2', false]]);
  assert.deepEqual(scopeReports({}), []);
  assert.deepEqual(scopeReports(claimed(undefined, true, null)), [{ scope: SCOPE, claimed: true, atLimit: true }], 'only what was given');
});

test('S2 scopeReports: malformed or hostile payloads are ignored without throwing', () => {
  const bad = (usageScopes: unknown) => scopeReports({ usageScopes } as never);
  assert.deepEqual(bad('x'), []);
  assert.deepEqual(bad(null), []);
  assert.deepEqual(bad([]), []);
  assert.deepEqual(bad({ claimed: 'x', others: 7 }), []);
  assert.deepEqual(bad({ claimed: { utilization: 0.5 } }), [], 'a claimed scope with no id says nothing');
  assert.deepEqual(bad({ claimed: { usage_scope: 'has space/..', utilization: 0.5 } }), [], 'ids are words');
  assert.deepEqual(bad({ others: { 'Bad Id!': { utilization: 0.5 }, ok1: { utilization: -1, resets_at: 'soon', at_limit: 'yes' } } }), [{ scope: 'ok1', claimed: false }], 'a figure that is not a number is dropped, the id kept');
  assert.deepEqual(bad({ others: { ok1: { utilization: Infinity } } }), [{ scope: 'ok1', claimed: false }]);
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`s${i}`, { utilization: 0.1 }]));
  assert.equal(bad({ others: many }).length, 8, 'at most eight');
});

test('S2: a scope claimed by a turn on model M is M\'s limit, a weekly window named with the model id, next to the provider-wide claude limit', () => {
  const t = new UsageTracker();
  t.record(claimed(0.45, false, SCOPE_RESET, SCOPE, { rateLimitType: 'five_hour', unifiedWindows: { five_hour: win(0.2, FIVE_HOUR_RESET), seven_day: win(0.3, WEEK_RESET) } }), T0, FABLE);
  assert.deepEqual(limits(t), [
    { name: 'claude', limitReached: false, windows: [{ label: '5h', usedPercent: 20, windowSeconds: 18_000, resetAt: FIVE_HOUR_RESET }, { label: 'week', usedPercent: 30, windowSeconds: 604_800, resetAt: WEEK_RESET }] },
    { name: FABLE, limitReached: false, windows: [weekOf(45)] },
  ]);
  assert.equal(t.snapshot(T0).plan, undefined);
});

test('S2: with only the scope known, the claude limit is still present (empty and not reached), first, so the provider is never cooled by the model\'s scope', () => {
  const t = new UsageTracker();
  t.record(claimed(0, false), T0, FABLE);
  assert.deepEqual(t.snapshot(T0), { provider: 'claude-subscription', fetchedAt: T0, limits: [{ name: 'claude', limitReached: false, windows: [] }, { name: FABLE, limitReached: false, windows: [weekOf(0)] }] });
});

test('S2: a spent scope (at_limit) makes only that model\'s limit reached; the claude limit is reached only by its own windows', () => {
  const t = new UsageTracker();
  t.record(claimed(1, true, SCOPE_RESET, SCOPE, { unifiedWindows: { five_hour: win(0.2, FIVE_HOUR_RESET) } }), T0, FABLE);
  assert.deepEqual(summary(t), [['claude', false, [['5h', 20]]], [FABLE, true, [['week', 100]]]]);
  t.record(report('rejected', 'five_hour', { five_hour: win(1, FIVE_HOUR_RESET, 'rejected') }, FIVE_HOUR_RESET), T0 + 1, HAIKU);
  assert.deepEqual(summary(t, T0 + 1).map(([n, r]) => [n, r]), [['claude', false], [FABLE, true]]);
  // The scope at its limit with no utilization is 100% too, with its reset.
  const u = new UsageTracker();
  u.record(claimed(undefined, true), T0, FABLE);
  assert.deepEqual(limits(u)![1], { name: FABLE, limitReached: true, windows: [weekOf(100)] });
});

test('S2: a scope at 100% that is not at_limit is not marked reached by us (limitReached is at_limit)', () => {
  const t = new UsageTracker();
  t.record(claimed(1, false), T0, FABLE);
  assert.deepEqual(limits(t)![1], { name: FABLE, limitReached: false, windows: [weekOf(100)] });
});

test('S2: a scope reported under others is not known until a model claims it, and then turns on other models update it', () => {
  const t = new UsageTracker();
  t.record(others(0.3), T0, HAIKU);
  assert.deepEqual(t.snapshot(T0), PENDING(T0), 'never claimed: unreported');
  assert.equal(t.version, 0);
  t.record(claimed(0.4), T0 + 1, FABLE);
  assert.deepEqual(summary(t, T0 + 1), [['claude', false, []], [FABLE, false, [['week', 40]]]]);
  t.record(others(0.55), T0 + 2, HAIKU);
  assert.deepEqual(summary(t, T0 + 2)[1], [FABLE, false, [['week', 55]]]);
  t.record(others(0.9, true), T0 + 3, 'claude-opus-5-5');
  assert.deepEqual(summary(t, T0 + 3)[1], [FABLE, true, [['week', 90]]]);
  assert.equal(t.version, 3, 'the claim and the two reports that moved the figure; the one before the claim counted none');
});

test('S2: every model that claimed the scope has its own limit, and an unrelated scope stays unreported', () => {
  const t = new UsageTracker();
  t.record(claimed(0.4), T0, FABLE);
  t.record(claimed(0.41), T0 + 1, FABLE_1);
  t.record(others(0.2, false, 'other-scope'), T0 + 2, HAIKU);
  assert.deepEqual(summary(t, T0 + 2), [['claude', false, []], [FABLE_1, false, [['week', 41]]], [FABLE, false, [['week', 41]]]]);
  t.record(others(0.6), T0 + 3, HAIKU);
  assert.deepEqual(summary(t, T0 + 3).slice(1), [[FABLE_1, false, [['week', 60]]], [FABLE, false, [['week', 60]]]]);
});

test('S2: a claim with no model (a report that does not say which) makes nothing known', () => {
  const t = new UsageTracker();
  t.record(claimed(0.4), T0);
  assert.deepEqual(t.snapshot(T0), PENDING(T0));
  t.record(claimed(0.4), T0, 'not a model id!');
  assert.deepEqual(t.snapshot(T0), PENDING(T0), 'a name Gentle Shell would not take as a model is not kept');
});

test('S2: the scope\'s figure expires at its reset (and one week after it was read when it has none), and the models stay known', () => {
  const t = new UsageTracker();
  t.record(claimed(0.4), T0, FABLE);
  assert.deepEqual(limits(t, SCOPE_RESET - 1)!.map((l) => l.name), ['claude', FABLE]);
  assert.deepEqual(t.snapshot(SCOPE_RESET), PENDING(SCOPE_RESET), 'a new week: nothing is known of it yet');
  // The next report of the scope (from any model) names it again, because the claim was kept.
  t.record(others(0.05, false, SCOPE, SCOPE_RESET + 168 * H), SCOPE_RESET + 1, HAIKU);
  assert.deepEqual(summary(t, SCOPE_RESET + 1), [['claude', false, []], [FABLE, false, [['week', 5]]]]);
  const open = new UsageTracker();
  open.record(claimed(0.4, false, null), T0, FABLE);
  assert.deepEqual(limits(open, T0 + 168 * H - 1)![1]!.windows, [{ label: 'week', usedPercent: 40, windowSeconds: 604_800, resetAt: null }]);
  assert.deepEqual(open.snapshot(T0 + 168 * H), PENDING(T0 + 168 * H));
});

test('S2: a scope report counts as a new snapshot only when what it shows changes', () => {
  const t = new UsageTracker();
  t.record(claimed(0.4), T0, FABLE);
  assert.equal(t.version, 1);
  t.record(claimed(0.4), T0 + 60_000, FABLE);
  assert.equal(t.version, 1, 'the same report read again');
  t.record(claimed(0.4), T0 + 60_000, FABLE_1);
  assert.equal(t.version, 2, 'another model claiming the scope adds a limit');
  t.record(claimed(0.5), T0 + 60_000, FABLE);
  assert.equal(t.version, 3);
});

test('S2: the claims and the scope\'s figure are shared through usage.json, merged like the windows: models together, the newest figure wins', () => {
  const file = shared();
  const a = new UsageTracker(file, T0);
  a.record(claimed(0.4, false, SCOPE_RESET, SCOPE, { unifiedWindows: { five_hour: win(0.2, FIVE_HOUR_RESET) } }), T0, FABLE);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.scopes), [SCOPE]);
  assert.deepEqual(saved.scopes[SCOPE].models, [FABLE]);
  assert.ok(!JSON.stringify(saved).includes('264d05e766ec' + 'x'), 'only the scope id, figures and model ids are kept');
  // A fresh session knows the limit before its first turn.
  const fresh = new UsageTracker(file, T0 + 1);
  assert.deepEqual(summary(fresh, T0 + 1), [['claude', false, [['5h', 20]]], [FABLE, false, [['week', 40]]]]);
  // Two sessions: B claims the scope on another model with a newer figure; A claims nothing more. Each keeps the other's.
  const b = new UsageTracker(file, T0 + 2);
  b.record(claimed(0.5), T0 + 2, FABLE_1);
  a.record(others(0.45), T0 + 1, HAIKU); // older than B's: the file keeps B's figure
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).scopes[SCOPE].models.sort(), [FABLE, FABLE_1].sort());
  a.sync(T0 + 3);
  assert.deepEqual(summary(a, T0 + 3).slice(1), [[FABLE_1, false, [['week', 50]]], [FABLE, false, [['week', 50]]]]);
});

test('S2: a scope whose figure ended is not kept in the file with it, but its models are, and a fresh tracker shows nothing for it', () => {
  const file = shared();
  const a = new UsageTracker(file, T0);
  a.record(claimed(0.4), T0, FABLE);
  const later = SCOPE_RESET + H;
  const b = new UsageTracker(file, later);
  assert.deepEqual(b.snapshot(later), PENDING(later));
  b.record(five(0.1), later); // writes the file again
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(saved.scopes[SCOPE], { models: [FABLE] });
  b.record(others(0.02, false, SCOPE, later + 168 * H), later + 1, HAIKU);
  assert.deepEqual(limits(b, later + 1)!.map((l) => l.name), ['claude', FABLE]);
});

test('S2: a malformed scopes entry in the shared file is ignored without a word, the rest of the file still counts', () => {
  const file = shared();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify({ windows: { five_hour: { percent: 10, rejected: false, resetAt: FIVE_HOUR_RESET, at: T0 } }, scopes: {
    [SCOPE]: { models: [FABLE, 7, 'bad name!'], percent: 40, atLimit: false, resetAt: SCOPE_RESET, at: T0 },
    'Bad Id!': { models: [FABLE] }, broken: 'x', other: { models: 'x', percent: 'x' },
  } }));
  const t = new UsageTracker(file, T0);
  assert.deepEqual(summary(t), [['claude', false, [['5h', 10]]], [FABLE, false, [['week', 40]]]]);
  writeFileSync(file, JSON.stringify({ scopes: 'x' }));
  assert.deepEqual(new UsageTracker(file, T0).snapshot(T0), PENDING(T0));
});

test('S2 reportedUsage: the scopes of a report with their id, percent, whether at limit and the model that claimed it', () => {
  const r = reportedUsage(claimed(0.456, true, SCOPE_RESET), FABLE);
  assert.deepEqual(r.scopes, [{ scope: SCOPE, percent: 45.6, atLimit: true, resetsAt: sec(SCOPE_RESET), models: [FABLE] }]);
  assert.deepEqual(reportedUsage(others(0.1), HAIKU).scopes, [{ scope: SCOPE, percent: 10, atLimit: false, resetsAt: sec(SCOPE_RESET), models: [] }]);
  assert.equal('scopes' in reportedUsage({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1 }), false, 'a report with no scopes has none');
  assert.equal(r.limitReached, false, 'a spent scope is not the plan limit');
});
