// The footer status text and the plan usage figure: pure, no pi.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FooterStatus, statusText, STATUS_KEY, usageFigure } from '../src/status.ts';

const usage = (limits: object[], plan?: string) => ({ provider: 'claude-subscription', ...(plan ? { plan } : {}), fetchedAt: 1, limits }) as any;
const WINDOWS = usage([{ name: 'claude', limitReached: false, windows: [
  { label: '5h', usedPercent: 42, windowSeconds: 18_000, resetAt: 1 }, { label: 'week', usedPercent: 18.5, windowSeconds: 604_800, resetAt: null }] }]);
const FINE = { binary: 'ok', signedIn: true, blocked: false } as const;

test('the key is the extension\'s own', () => {
  assert.equal(STATUS_KEY, 'pi-provider-claude');
});

test('nothing is said while everything is fine, and each state to act on has its own short text', () => {
  assert.equal(statusText(FINE), undefined);
  assert.equal(statusText({ ...FINE, signedIn: false }), 'Claude: not signed in, run /claude-login');
  assert.equal(statusText({ ...FINE, signedIn: 'unknown' }), undefined, 'a file that cannot be read says nothing');
  assert.equal(statusText({ ...FINE, binary: 'missing' }), 'Claude Code unavailable: run /claude-login');
  assert.equal(statusText({ ...FINE, binary: 'replaced' }), 'Claude Code updated by another session: restart pi');
  assert.equal(statusText({ ...FINE, blocked: true }), 'Claude: Extra Usage blocked (strict)');
  for (const text of [statusText({ ...FINE, signedIn: false }), statusText({ ...FINE, binary: 'replaced' })]) assert.ok(text!.length <= 52, text);
});

test('a state to act on wins over the usage figure, and the binary over the sign-in (login fixes both)', () => {
  assert.equal(statusText({ ...FINE, usage: WINDOWS }), 'Claude 5h 42% · week 18.5%');
  assert.equal(statusText({ ...FINE, signedIn: false, usage: WINDOWS }), 'Claude: not signed in, run /claude-login');
  assert.equal(statusText({ ...FINE, binary: 'missing', signedIn: false }), 'Claude Code unavailable: run /claude-login');
  assert.equal(statusText({ ...FINE, blocked: true, usage: WINDOWS }), 'Claude: Extra Usage blocked (strict)');
});

test('the usage figure is the plan windows, the reached limit when there are none, and nothing while usage is pending', () => {
  assert.equal(usageFigure(WINDOWS), '5h 42% · week 18.5%');
  assert.equal(usageFigure(usage([{ name: 'claude', limitReached: true, windows: [] }], '5h limit reached')), '5h limit reached');
  assert.equal(usageFigure(usage([{ name: 'claude', limitReached: true, windows: [] }])), 'limit reached');
  assert.equal(usageFigure(usage([], 'usage arrives with the first response')), undefined);
  assert.equal(usageFigure(usage([{ name: 'claude', limitReached: false, windows: [] }, { name: 'claude-fable-5-2', limitReached: false, windows: [
    { label: 'week', usedPercent: 5, windowSeconds: 1, resetAt: null }] }])), undefined, 'only the plan windows go in a footer chip');
});

test('the footer publishes only a change, only with a UI, and survives a UI that throws', () => {
  const calls: [string, string | undefined][] = [];
  const ctx = (hasUI: boolean, fail = false) => ({ hasUI, ui: { setStatus: (key: string, text?: string) => { if (fail) throw new Error('gone'); calls.push([key, text]); } } }) as any;
  const footer = new FooterStatus();
  footer.publish(ctx(false), 'x');
  assert.deepEqual(calls, []);
  footer.publish(ctx(true), undefined);
  assert.deepEqual(calls, [], 'nothing set, nothing to clear');
  footer.publish(ctx(true), 'x');
  footer.publish(ctx(true), 'x');
  footer.publish(ctx(true), undefined);
  assert.deepEqual(calls, [[STATUS_KEY, 'x'], [STATUS_KEY, undefined]]);
  assert.doesNotThrow(() => footer.publish(ctx(true, true), 'y'));
});
