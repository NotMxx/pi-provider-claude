// Contract tests with Gentle Shell (the npm package `gentle-pi`): what this extension's workarounds rely on, checked by running
// this extension's real output (snapshots built by its own UsageTracker, messages made by its own billing code, the overlay its own
// code writes) through Gentle Shell's real lib code. `GENTLE_SHELL_DIR` names the directory of an installed gentle-pi (CI installs
// the version of .github/gentle-shell-version.json; the weekly gentle-shell-update workflow installs the latest and opens a pull
// request when these pass, an issue when they do not). Skipped without it, like the e2e test without PI_CLI. Every assertion says
// which workaround of the extension breaks if it fails, so a red run says what to change.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { blockedMessage, classifiedMessage, declinedMessage, guardExtraUsage, limitMessage, sideTurnMessage, type RateLimitInfo } from '../../src/billing.ts';
import { PROVIDER_ID } from '../../src/env.ts';
import { gentleConfigHome, syncOverlay } from '../../src/gentle-shell.ts';
import { claudeModels } from '../../src/models.ts';
import type { ClaudeSettings } from '../../src/settings.ts';
import { PENDING_NOTE, UsageTracker, USAGE_SOURCE_EVENT, USAGE_SOURCE_SCHEMA, usageSource } from '../../src/usage.ts';
import { loadGentleShell, type GentleShell } from './load.ts';

const dir = process.env.GENTLE_SHELL_DIR;
const skip = !dir && 'GENTLE_SHELL_DIR is not set (the directory of an installed gentle-pi, e.g. <prefix>/node_modules/gentle-pi: see "Gentle Shell updates" in docs/maintaining.md)';
// Not loaded when skipped: a run without Gentle Shell never touches it.
const gs: GentleShell = dir ? await loadGentleShell(dir) : (undefined as never);

const scratches: string[] = [];
after(() => { for (const path of scratches) rmSync(path, { recursive: true, force: true }); });
const scratch = (prefix: string) => { const path = mkdtempSync(join(tmpdir(), prefix)); scratches.push(path); return path; };

/** The failure message of an assertion: which workaround of ours stops working, and what Gentle Shell did instead. */
const breaks = (workaround: string, detail: string) => `Gentle Shell changed and this workaround no longer works: ${workaround}. ${detail}`;

const T0 = 1_797_000_000_000; // ms
const H = 3_600_000;
const FIVE_HOUR_RESET = T0 + 2 * H;
const WEEK_RESET = T0 + 48 * H;
const sec = (ms: number) => ms / 1000;
const MODELS = claudeModels(1_000_000).map((m) => `${PROVIDER_ID}/${m.id}`);
const FABLE = 'claude-fable-5-2';
const win = (utilization: number | undefined, reset: number, status = 'allowed') => ({ ...(utilization === undefined ? {} : { utilization }), resetsAt: sec(reset), status });

/**
 * What Gentle Shell does with the usage our source answers at `now`: our tracker's snapshot goes through the source's `fetch`, the
 * public parser of a source's answer (which runs the non-exported `parseSourceUsageLimit` on each limit) and the cooldown sync.
 */
async function usageFrom(tracker: UsageTracker, now: number) {
  const answer = await usageSource(tracker).fetch(undefined, fetch, now);
  const usage = gs.usage.parseProviderUsage(answer, PROVIDER_ID);
  assert.ok(usage, breaks('the plan usage in the usage panel and the fallback cooldown (src/usage.ts)', `parseProviderUsage rejected the answer of our usage source: ${JSON.stringify(answer)}`));
  assert.deepEqual(usage.limits, answer.limits, breaks('the plan usage (src/usage.ts)', 'parsing a source limit changed or dropped a field of the shape we send, so the cooldown reads something else than we reported'));
  // A cooldown that is read at its end forgets itself (`available` clears what has expired), so each question gets its own,
  // synced at `now` like Gentle Shell syncs it when it reads the usage.
  const available = (model: string, at: number) => {
    const cooldown = new gs.policy.ModelCooldown();
    gs.policy.syncUsageCooldown(usage, cooldown, now);
    return cooldown.available(model, at);
  };
  return { answer, usage, available };
}

test('the installed gentle-pi is the one asked for', { skip }, () => {
  const pkg = JSON.parse(readFileSync(join(dir!, 'package.json'), 'utf8')) as { name?: string; version?: string };
  assert.equal(pkg.name, 'gentle-pi', `GENTLE_SHELL_DIR=${dir} is not a gentle-pi package: nothing below checks Gentle Shell`);
  if (process.env.GENTLE_SHELL_VERSION) assert.equal(pkg.version, process.env.GENTLE_SHELL_VERSION, 'the version installed is not the one this run says it tests');
});

test('usage source: Gentle Shell takes our registration (event, schema, provider, pending note)', { skip }, () => {
  assert.equal(gs.usage.USAGE_SOURCE_EVENT, USAGE_SOURCE_EVENT, breaks('registering the usage source on pi.events (src/usage.ts, src/extension.ts)', 'its event name changed, so the panel never hears our source'));
  assert.equal(gs.usage.USAGE_SOURCE_SCHEMA, USAGE_SOURCE_SCHEMA, breaks('registering the usage source (src/usage.ts)', 'its source schema changed, so it rejects our payload'));
  const source = gs.usage.parseUsageSource(usageSource(new UsageTracker()));
  assert.ok(source, breaks('the usage panel showing claude-subscription (src/usage.ts usageSource)', 'parseUsageSource rejects our source payload'));
  assert.equal(source.provider, PROVIDER_ID);
  assert.equal(source.pendingNote, PENDING_NOTE, breaks('PENDING_NOTE (src/usage.ts)', 'it no longer keeps our pending note'));
});

// ---- the usage cooldown ---------------------------------------------------------------------------------------------------

test('usage cooldown: a week window reached with its reset (at 100%) cools every model down until that reset, not the 5h one', { skip }, async () => {
  const tracker = new UsageTracker();
  const info: RateLimitInfo = { status: 'rejected', rateLimitType: 'seven_day', resetsAt: sec(WEEK_RESET), unifiedWindows: { five_hour: win(0.1, FIVE_HOUR_RESET), seven_day: { resetsAt: sec(WEEK_RESET), status: 'rejected' } } };
  tracker.record(info, T0);
  const { usage, available } = await usageFrom(tracker, T0);
  const claude = usage.limits[0]!;
  assert.deepEqual([claude.name, claude.limitReached], ['claude', false], breaks('reporting a reached window as 100% with its reset instead of limitReached (UsageTracker.snapshot, src/usage.ts)', 'the claude limit must be spent through its week window alone'));
  const detail = 'with a spent week and an allowed 5h window, the fallback cooldown should wait for the week reset';
  for (const model of MODELS) {
    assert.equal(available(model, T0), false, breaks('the week cooldown (100%-with-reset, src/usage.ts)', `${model} is not cooling down at all: ${detail}`));
    assert.equal(available(model, FIVE_HOUR_RESET + 1), false, breaks('the week cooldown (100%-with-reset, src/usage.ts)', `${model} was released at the 5h reset: ${detail}`));
    assert.equal(available(model, WEEK_RESET - 1), false, breaks('the week cooldown (100%-with-reset, src/usage.ts)', `${model} was released before the week reset: ${detail}`));
    assert.equal(available(model, WEEK_RESET), true, breaks('the week cooldown (100%-with-reset, src/usage.ts)', `${model} is still cooling down after the week reset`));
  }
});

test('usage cooldown: a 5h window reached with its reset cools every model down until that reset', { skip }, async () => {
  const tracker = new UsageTracker();
  tracker.record({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: sec(FIVE_HOUR_RESET), unifiedWindows: { five_hour: win(1, FIVE_HOUR_RESET, 'rejected'), seven_day: win(0.4, WEEK_RESET) } }, T0);
  const { available } = await usageFrom(tracker, T0);
  for (const model of MODELS) {
    assert.equal(available(model, T0), false, breaks('the 5h cooldown (UsageTracker.snapshot, src/usage.ts)', `${model} is not cooling down while the 5h window is spent`));
    assert.equal(available(model, FIVE_HOUR_RESET - 1), false, breaks('the 5h cooldown (UsageTracker.snapshot, src/usage.ts)', `${model} was released before the 5h reset`));
    assert.equal(available(model, FIVE_HOUR_RESET), true, breaks('the 5h cooldown (UsageTracker.snapshot, src/usage.ts)', `${model} is still cooling down after the 5h reset`));
  }
});

test('usage cooldown: a rejection with no reset (limitReached, no window) cools every model down for its default time', { skip }, async () => {
  const tracker = new UsageTracker();
  tracker.record({ status: 'rejected', rateLimitType: 'five_hour', unifiedWindows: {} }, T0);
  const { usage, available } = await usageFrom(tracker, T0);
  assert.equal(usage.limits[0]!.limitReached, true, breaks('limitReached for a rejection with no reset (UsageTracker.snapshot, src/usage.ts)', 'the source no longer reports it'));
  const { exhausted } = gs.policy.COOLDOWN_MS;
  for (const model of MODELS) {
    assert.equal(available(model, T0 + exhausted - 1), false, breaks('limitReached for a rejection with no reset (src/usage.ts)', `${model} is not cooling down for Gentle Shell's default time (${exhausted} ms)`));
    assert.equal(available(model, T0 + exhausted), true, breaks('limitReached for a rejection with no reset (src/usage.ts)', `${model} is still cooling down after its default time`));
  }
});

test('usage cooldown: a spent model scope cools only that model down, because the claude limit always exists', { skip }, async () => {
  const scoped = (percent: number, atLimit: boolean): RateLimitInfo => ({
    status: 'allowed', rateLimitType: 'five_hour',
    unifiedWindows: { five_hour: win(0.2, FIVE_HOUR_RESET) },
    usageScopes: { claimed: { usage_scope: 'fable_weekly', utilization: percent, resets_at: sec(WEEK_RESET), at_limit: atLimit } },
  });
  for (const [name, report] of [['with the plan windows known', scoped(1, true)], ['with only the scope known', { usageScopes: scoped(1, true).usageScopes }]] as const) {
    const tracker = new UsageTracker();
    tracker.record(report, T0, FABLE);
    const { usage, available } = await usageFrom(tracker, T0);
    assert.deepEqual(usage.limits.map((l) => l.name), ['claude', FABLE], breaks('the always-present claude limit and the per-model limit named with the model id (UsageTracker.snapshot, src/usage.ts)', `${name}: Gentle Shell kept other limits than ours`));
    const detail = 'a spent model limit with the claude limit not spent must cool that model only; if the claude limit stops counting, every model reads as spent';
    assert.equal(available(`${PROVIDER_ID}/${FABLE}`, T0), false, breaks('the Fable (model scope) cooldown (src/usage.ts)', `${name}: ${FABLE} is not cooling down. ${detail}`));
    assert.equal(available(`${PROVIDER_ID}/${FABLE}`, WEEK_RESET - 1), false, breaks('the Fable (model scope) cooldown (src/usage.ts)', `${name}: ${FABLE} was released before the scope's reset`));
    assert.equal(available(`${PROVIDER_ID}/${FABLE}`, WEEK_RESET), true, breaks('the Fable (model scope) cooldown (src/usage.ts)', `${name}: ${FABLE} is still cooling down after the scope's reset`));
    for (const model of MODELS.filter((m) => m !== `${PROVIDER_ID}/${FABLE}`)) {
      assert.equal(available(model, T0), true, breaks('the always-present empty claude limit and per-model limits (src/usage.ts)', `${name}: ${model} cools down for ${FABLE}'s spent scope. ${detail}`));
    }
  }
});

test('usage cooldown: the pending snapshot (nothing known yet) cools nothing down and is not "fetch failed"', { skip }, async () => {
  const { usage, available } = await usageFrom(new UsageTracker(), T0);
  assert.equal(usage.plan, PENDING_NOTE, breaks('PENDING_NOTE as the plan of the pending snapshot (src/usage.ts)', 'parsing dropped it, so the panel shows something else for a fresh session'));
  assert.deepEqual(usage.limits, [], breaks('the pending snapshot with no limits (src/usage.ts)', 'Gentle Shell now reads it with limits'));
  for (const model of MODELS) assert.equal(available(model, T0), true, breaks('the pending snapshot (src/usage.ts)', `${model} cools down on a session that has no usage yet: the fallback would skip every model`));
});

// ---- quota classification -------------------------------------------------------------------------------------------------

test('quota: our plan-limit and Extra Usage messages are classified as quota, which Gentle Shell answers with its fallback', { skip }, async () => {
  const resets = sec(FIVE_HOUR_RESET);
  const strict = await guardExtraUsage({}, { extraUsage: 'strict' } as ClaudeSettings, 'session').then(() => undefined, (error: Error) => error.message);
  assert.ok(strict, 'the strict guard throws');
  const messages: Record<string, string> = {
    'the 5h limit (limitMessage)': limitMessage({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: resets }),
    'the weekly limit (limitMessage)': limitMessage({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: resets }),
    'the weekly Opus limit (limitMessage)': limitMessage({ status: 'rejected', rateLimitType: 'seven_day_opus' }),
    'a limit with no window (limitMessage)': limitMessage({ status: 'rejected' }),
    'strict mode (guardExtraUsage)': strict,
    'a session blocked after Extra Usage (blockedMessage)': blockedMessage(),
    'a block with its end (blockedMessage)': blockedMessage(FIVE_HOUR_RESET),
    'Extra Usage not accepted, a turn (declinedMessage)': declinedMessage('turn'),
    'Extra Usage not accepted, a turn nobody can answer (declinedMessage)': declinedMessage('turn', false),
    'Extra Usage not accepted, a web call (declinedMessage)': declinedMessage('call'),
    'a side turn (sideTurnMessage)': sideTurnMessage(),
    'Anthropic refusing a request it billed as Extra Usage (classifiedMessage)': classifiedMessage('Third-party apps now draw from your extra usage'),
  };
  for (const [name, errorMessage] of Object.entries(messages)) {
    const category = gs.protocol.assistantErrorCategory({ stopReason: 'error', errorMessage });
    assert.equal(category, gs.protocol.TERMINAL_ERROR_CATEGORY.QUOTA, breaks('"usage limit" / "billing" in our error messages, which make a subagent fall back instead of retrying (src/billing.ts)', `${name} is classified as ${category}, not quota: ${errorMessage.slice(0, 120)}`));
    assert.equal(gs.policy.shouldFallBack(category), true, breaks('our limit messages answered by a fallback model (src/billing.ts)', `${name}: quota no longer falls back`));
  }
});

// ---- the markers Gentle Shell sets ------------------------------------------------------------------------------------------

test('markers: its launcher sets PI_PROGRAM_STATUS_APP=gentle-shell in the pi it starts', { skip }, () => {
  for (const home of [{ mode: 'link', dir: '/pi/agent', source: 'flag' }, { mode: 'isolated', dir: '/gentle-shell/agent', source: 'default' }]) {
    const built = gs.launcher.buildPiInvocation({
      runtime: { kind: 'path', command: '/usr/bin/pi', args: [] }, home, packageRoot: '/pkg', declaration: { kind: 'npm' }, takeOver: false,
      otherPackagePaths: [], passthrough: [], baseEnv: { PATH: '/usr/bin' }, homedir: '/home/u', cwd: '/work',
    });
    assert.equal(built.env.PI_PROGRAM_STATUS_APP, 'gentle-shell', breaks('hiding our own usage line when Gentle Shell shows the plan usage (PI_PROGRAM_STATUS_APP in src/extension.ts)', `its launcher (${home.mode} home) no longer sets it`));
  }
});

test('markers: its subagent children carry GENTLE_PI_AGENTS_CHILD=1, which it reads as a child session', { skip }, () => {
  assert.equal(gs.childSession.isChildSession({ GENTLE_PI_AGENTS_CHILD: '1' }), true, breaks('idle compaction staying out of subagents (GENTLE_PI_AGENTS_CHILD in src/idle-compaction.ts)', 'its child-session check no longer reads GENTLE_PI_AGENTS_CHILD=1'));
  assert.equal(gs.childSession.isChildSession({}), false);
  // The runner that sets it is only reachable through a whole process spawn, so this reads its source: the marker's name and value.
  const runner = readFileSync(join(dir!, 'lib', 'agents-runner.ts'), 'utf8');
  assert.match(runner, /CHILD_MARKER\s*=\s*["']GENTLE_PI_AGENTS_CHILD["']/, breaks('idle compaction staying out of subagents (GENTLE_PI_AGENTS_CHILD in src/idle-compaction.ts)', 'lib/agents-runner.ts no longer names the marker GENTLE_PI_AGENTS_CHILD (look for where its children are spawned)'));
  assert.match(runner, /\[CHILD_MARKER\]\s*:\s*["']1["']/, breaks('idle compaction staying out of subagents (GENTLE_PI_AGENTS_CHILD in src/idle-compaction.ts)', 'lib/agents-runner.ts no longer sets the marker to 1 in its children\'s environment'));
});

// ---- the agent overlay ----------------------------------------------------------------------------------------------------

test('overlay: the config home we write to is the one it reads, for every way of naming it', { skip }, () => {
  const cases: Record<string, string | undefined>[] = [
    {}, { GENTLE_PI_CONFIG_HOME: '/x/cfg' }, { GENTLE_SHELL_CONFIG_HOME: '/y/home' }, { GENTLE_SHELL_CONFIG_HOME: 'relative/home' },
    { GENTLE_PI_CONFIG_HOME: '/x/cfg', GENTLE_SHELL_CONFIG_HOME: '/y/home' }, { GENTLE_PI_CONFIG_HOME: '', GENTLE_SHELL_CONFIG_HOME: '' },
  ];
  for (const env of cases) {
    assert.equal(gentleConfigHome(env, homedir()), gs.agentHome.gentlePiConfigHome(env), breaks('writing the agent overlay where Gentle Shell reads it (gentleConfigHome, src/gentle-shell.ts)', `with ${JSON.stringify(env)} its config home is not the folder we resolve`));
  }
});

test('overlay: the drop-in we write adds our web tools to a subagent that exists in Gentle Shell, and it reads it without a notice', { skip }, () => {
  const configHome = scratch('ppc-gs-config-');
  const cwd = scratch('ppc-gs-cwd-');
  syncOverlay(configHome, true);
  const folders = readdirSync(configHome);
  assert.equal(folders.length, 1, `syncOverlay wrote ${JSON.stringify(folders)} into the config home`);
  const files = readdirSync(join(configHome, folders[0]!));
  assert.equal(files.length, 1, `syncOverlay wrote ${JSON.stringify(files)} into ${folders[0]}`);
  const written = JSON.parse(readFileSync(join(configHome, folders[0]!, files[0]!), 'utf8')) as Record<string, { add: string[] }>;
  const agentNames = Object.keys(written);
  assert.ok(agentNames.length > 0, 'the drop-in names an agent');

  const overlays = gs.overlay.loadToolOverlays(configHome, cwd);
  assert.deepEqual(overlays.notices, [], breaks('the agent overlay drop-in (src/gentle-shell.ts)', `Gentle Shell ignores or complains about the file we write: ${JSON.stringify(overlays.notices)}`));
  for (const name of agentNames) {
    assert.deepEqual(overlays.entries[name]?.add, written[name]!.add, breaks('adding the web tools to gentle-ai-explore through agent-overlays.d (src/gentle-shell.ts)', `Gentle Shell does not read our drop-in (folder ${folders[0]}) for ${name}: it found ${JSON.stringify(overlays.entries)}`));
  }

  // The agents its own package ships, discovered the way its subagent runner does, with our drop-in applied.
  const found = gs.agents.discoverAgentsIn({ cwd, home: cwd, configHome }, [{ dir: join(dir!, 'assets', 'agents'), scope: gs.agents.AGENT_SCOPE.GLOBAL, source: 'builtin' }]);
  for (const name of agentNames) {
    const agent = found.agents.find((a) => a.name === name);
    assert.ok(agent, breaks(`adding the web tools to ${name} (src/gentle-shell.ts)`, `the agent ${name} is no longer one of Gentle Shell's own (assets/agents): ${JSON.stringify(found.agents.map((a) => a.name))}${found.errors.length ? `; errors: ${JSON.stringify(found.errors)}` : ''}`));
    for (const tool of written[name]!.add) assert.ok(agent.tools.includes(tool), breaks(`adding the web tools to ${name} (src/gentle-shell.ts)`, `${tool} is not among the tools of ${name} once our drop-in is applied: ${JSON.stringify(agent.tools)}`));
    assert.ok(!found.notices.some((n) => n.includes(name)), breaks('the agent overlay drop-in (src/gentle-shell.ts)', `Gentle Shell notes something about ${name}: ${JSON.stringify(found.notices)}`));
  }
});

test('overlay: turning the web tools off removes only our drop-in', { skip }, () => {
  const configHome = scratch('ppc-gs-config-');
  mkdirSync(join(configHome, 'agent-overlays.d'), { recursive: true });
  syncOverlay(configHome, true);
  const cwd = scratch('ppc-gs-cwd-');
  assert.notDeepEqual(gs.overlay.loadToolOverlays(configHome, cwd).entries, {});
  syncOverlay(configHome, false);
  assert.deepEqual(gs.overlay.loadToolOverlays(configHome, cwd), { entries: {}, notices: [] }, breaks('removing the agent overlay when the web tools setting is off (src/gentle-shell.ts)', 'Gentle Shell still reads an overlay after our file is removed'));
});
