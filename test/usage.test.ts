// S1: the plan usage the source reports, from Claude Code's rate-limit reports, through the tracker's public interface
// (`record` and `snapshot`; the source's `fetch` is the snapshot, see extension.test.ts for the registration).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RateLimitInfo } from '../src/billing.ts';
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
  assert.deepEqual(top.snapshot(T0), { provider: 'claude-subscription', plan: '5h limit reached', fetchedAt: T0, limits: [{ name: 'claude', limitReached: true, windows: [] }] },
    'with a utilization of 1 it would be 100; with none, no percent is made up');
  const full = new UsageTracker();
  full.record(report('rejected', 'five_hour', { five_hour: win(1, FIVE_HOUR_RESET, 'rejected') }, FIVE_HOUR_RESET), T0);
  assert.deepEqual(limits(full), [{ name: 'claude', limitReached: true, windows: [{ label: '5h', usedPercent: 100, windowSeconds: 18_000, resetAt: FIVE_HOUR_RESET }] }], 'a reported 100% is shown');
  assert.equal(full.snapshot(T0).plan, undefined);
  const own = new UsageTracker();
  own.record(report('allowed', 'five_hour', { seven_day: win(1.02, WEEK_RESET, 'rejected') }), T0);
  assert.deepEqual(limits(own)!.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]), [[true, [['week', 102]]]]);
});

test('an allowed report for one window does not clear the rejection of another', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', { five_hour: win(1, FIVE_HOUR_RESET, 'rejected') }, FIVE_HOUR_RESET), T0);
  t.record(report('allowed', 'seven_day', { seven_day: win(0.4, WEEK_RESET) }), T0 + 1000);
  assert.equal(limits(t, T0 + 1000)![0]!.limitReached, true);
  assert.deepEqual(labels(t, T0 + 1000), ['5h', 'week']);
  // An allowed report that carries both windows (the usual one) replaces the rejection of the one it reports.
  t.record(report('allowed', 'five_hour', { five_hour: win(0.05, FIVE_HOUR_RESET), seven_day: win(0.4, WEEK_RESET) }), T0 + 2000);
  assert.equal(limits(t, T0 + 2000)![0]!.limitReached, false);
});

test('an allowed report with no utilization for the rejected window clears that rejection, and one for another window does not', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
  t.record({ status: 'allowed', rateLimitType: 'seven_day', resetsAt: sec(WEEK_RESET) }, T0 + 1);
  assert.equal(limits(t)![0]!.limitReached, true, 'a report about the week says nothing of the 5-hour window');
  t.record({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: sec(FIVE_HOUR_RESET) }, T0 + 2);
  assert.deepEqual(t.snapshot(T0 + 2), PENDING(T0 + 2), 'no rejection and no percent left: no limits reported, not an invented figure');
});

test('a rejection holds until its window resets, and is not reported after (a rejected window stored without utilization expires at its reset)', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
  assert.equal(limits(t, FIVE_HOUR_RESET - 1)![0]!.limitReached, true);
  assert.deepEqual(t.snapshot(FIVE_HOUR_RESET), PENDING(FIVE_HOUR_RESET), 'at the reset the window is a new one');
  assert.deepEqual(t.snapshot(FIVE_HOUR_RESET + H), PENDING(FIVE_HOUR_RESET + H));
});

test('after the 5-hour window resets, the week that was fine stays reported and the limit is no longer reached', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', { five_hour: win(1, FIVE_HOUR_RESET, 'rejected'), seven_day: win(0.4, WEEK_RESET) }, FIVE_HOUR_RESET), T0);
  assert.equal(limits(t)![0]!.limitReached, true);
  const later = limits(t, FIVE_HOUR_RESET + 1)!;
  assert.deepEqual(later.map((l) => [l.limitReached, l.windows.map((w) => w.label)]), [[false, ['week']]]);
});

test('each window is tracked on its own: the week rejected and then the 5-hour window reported allowed leaves the week reached', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'seven_day', { seven_day: win(1, WEEK_RESET, 'rejected') }, WEEK_RESET), T0);
  t.record(report('allowed', 'five_hour', { five_hour: win(0.1, FIVE_HOUR_RESET) }), T0 + 5);
  assert.deepEqual(limits(t, T0 + 5)!.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]), [[true, [['5h', 10], ['week', 100]]]]);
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

test('S3: a rejected window with no utilization reports no percent: the limit is reached, the plan says which window, and the others still ended by it are held back', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', { five_hour: { resetsAt: sec(FIVE_HOUR_RESET), status: 'rejected' }, seven_day: win(0.4, WEEK_RESET) }, FIVE_HOUR_RESET), T0);
  const snap = t.snapshot(T0 + H);
  assert.deepEqual(snap, { provider: 'claude-subscription', plan: '5h limit reached', fetchedAt: T0, limits: [{ name: 'claude', limitReached: true, windows: [] }] },
    'the week is not reported while the 5 hours are spent: Gentle Shell would keep the plan cooling down until the week resets');
  assert.ok(!JSON.stringify(snap).includes('100'));
  const later = t.snapshot(FIVE_HOUR_RESET + 1);
  assert.deepEqual(later.limits.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]), [[false, [['week', 40]]]]);
  assert.equal(later.plan, undefined);
  // The week rejected with no utilization as well: both are named, and neither has a percent.
  t.record(report('rejected', 'seven_day', { seven_day: { resetsAt: sec(WEEK_RESET), status: 'rejected' } }, WEEK_RESET), T0 + 1);
  assert.equal(t.snapshot(T0 + H).plan, '5h + week limit reached');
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
  a.record(report('rejected', 'five_hour', { five_hour: { resetsAt: sec(FIVE_HOUR_RESET), status: 'rejected' } }), T0);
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
