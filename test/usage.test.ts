// S1: the plan usage the source reports, from Claude Code's rate-limit reports, through the tracker's public interface
// (`record` and `snapshot`; the source's `fetch` is the snapshot, see extension.test.ts for the registration).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RateLimitInfo } from '../src/billing.ts';
import { UsageTracker } from '../src/usage.ts';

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
  assert.equal(t.snapshot(T0), undefined);
  t.record(report('allowed', 'five_hour', { five_hour: win(0.2, FIVE_HOUR_RESET) }), T0);
  assert.equal(limits(t)![0]!.limitReached, false, 'Sonnet is still usable on this plan');
  t.record(report('rejected', 'seven_day_opus', { seven_day_opus: win(1, OPUS_RESET, 'rejected') }, OPUS_RESET), T0);
  assert.deepEqual(limits(t)!.map((l) => [l.name, l.limitReached]), [['claude', false]]);
});

test('a rejected provider-wide window marks the limit reached, from the top-level report alone or from its own entry', () => {
  const top = new UsageTracker();
  top.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
  assert.deepEqual(limits(top), [{ name: 'claude', limitReached: true, windows: [{ label: '5h', usedPercent: 100, windowSeconds: 18_000, resetAt: FIVE_HOUR_RESET }] }]);
  const own = new UsageTracker();
  own.record(report('allowed', 'five_hour', { seven_day: win(1.02, WEEK_RESET, 'rejected') }), T0);
  assert.deepEqual(limits(own)!.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent])]), [[true, [['week', 102]]]]);
});

test('an allowed report for one window does not clear the rejection of another', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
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
  assert.equal(t.snapshot(T0 + 2), undefined, 'no rejection and no percent left: nothing is reported, not an invented figure');
});

test('a rejection holds until its window resets, and is not reported after (a rejected window stored without utilization expires at its reset)', () => {
  const t = new UsageTracker();
  t.record(report('rejected', 'five_hour', {}, FIVE_HOUR_RESET), T0);
  assert.equal(limits(t, FIVE_HOUR_RESET - 1)![0]!.limitReached, true);
  assert.equal(t.snapshot(FIVE_HOUR_RESET), undefined, 'at the reset the window is a new one');
  assert.equal(t.snapshot(FIVE_HOUR_RESET + H), undefined);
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

test('a rejection with no reset time is not kept past the length of its window', () => {
  const t = new UsageTracker();
  t.record({ status: 'rejected', rateLimitType: 'five_hour' }, T0);
  assert.deepEqual(limits(t, T0 + H)!.map((l) => [l.limitReached, l.windows.map((w) => [w.label, w.usedPercent, w.resetAt])]), [[true, [['5h', 100, null]]]]);
  assert.equal(t.snapshot(T0 + 5 * H + 1), undefined);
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
