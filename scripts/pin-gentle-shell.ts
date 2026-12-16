// What the weekly Gentle Shell check (gentle-shell-update.yml) decides, so the workflow itself only moves data around.
// `node scripts/pin-gentle-shell.ts <command>`; every command prints to stdout and fails with exit 1 and `{ failed, message }`:
//   pin [latest|<version>]   Moves "the Gentle Shell version the contract tests run against" (the `gentle-pi` key of
//                            .github/gentle-shell-version.json, the file ci.yml's gentle-shell job reads, so no workflow is ever
//                            edited and the App that lands the change needs no Workflows permission). `latest` is the npm
//                            `latest` dist-tag of gentle-pi. A version that is not newer is left alone: it never goes
//                            backwards. Only a release (X.Y.Z) is accepted. Prints { from, to, changed }.
//   verdict <tap-file> --version X.Y.Z --run <url>
//                            Reads the output of `node --test --test-reporter=tap test/gentle-shell/*.test.ts` run against that
//                            gentle-pi: { ok, passed, skipped, failures } and, when not ok, `report`: the title and body of the one
//                            issue that says which assertions broke (the title is fixed, so a later run updates the issue). Tests
//                            that were all skipped (GENTLE_SHELL_DIR unset or wrong) are not a green run.
//   pr-body --from X.Y.Z --version X.Y.Z [--closes 12,15]
//                            The body of the pull request that bumps the pin, as markdown.
//   upstream                 The Gentle Shell issues this extension waits on (TRACKED), as { number, title, body } of each one that
//                            is closed: the issue to open here, naming the workaround it may make removable. Nothing of the
//                            response is copied but its state, its reason and the day it was closed.
// The workflow only runs these and the GitHub CLI; the pull request edits a data file, never a workflow. Like pin-pi.ts, tests
// drive the same code through `run(argv, sources)` with `sources` pointing at a local server and a scratch copy of the file.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { newer } from './pin-pi.ts';

const ROOT = join(import.meta.dirname, '..');

/** Where a run gets the latest version and the issues, and the tree it rewrites. */
export interface Sources {
  distTags: string;
  issue: (number: number) => string;
  root: string;
  /** A GitHub token for the issues (public ones need none; it only raises the rate limit). */
  token?: string | undefined;
}

const UPSTREAM = 'Gentleman-Programming/gentle-shell';

/** The real sources: what the command line always uses. */
const sources = (): Sources => ({
  distTags: 'https://registry.npmjs.org/-/package/gentle-pi/dist-tags',
  issue: (number) => `https://api.github.com/repos/${UPSTREAM}/issues/${number}`,
  root: ROOT,
  token: process.env.GH_TOKEN || undefined,
});

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const PIN = join('.github', 'gentle-shell-version.json');
const PIN_NAME = 'gentle-shell-version.json';
/** The one line of the pin file (2-space JSON, as this script writes it). */
const PIN_LINE = /^( {2}"gentle-pi": ")(\d+\.\d+\.\d+)(",?)$/m;

const release = (version: string): string => {
  if (!VERSION.test(version)) throw new Error(`${version} is not a release version (X.Y.Z)`);
  return version;
};

/** The pinned version of the pin file's text: it must be JSON and name exactly one such line. */
function pinned(text: string): string {
  try {
    JSON.parse(text);
  } catch {
    throw new Error(`${PIN_NAME} is not valid JSON`);
  }
  const count = text.match(new RegExp(PIN_LINE.source, 'gm'))?.length ?? 0;
  if (count !== 1) throw new Error(`${PIN_NAME}: expected one match of ${PIN_LINE}, found ${count}`);
  return PIN_LINE.exec(text)![2]!;
}

async function getJson(url: string, token?: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'pi-provider-claude', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  try {
    return await response.json();
  } catch {
    throw new Error(`${url}: the answer is not JSON`);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

async function latest(url: string): Promise<string> {
  const tags = await getJson(url);
  const version = isRecord(tags) ? tags.latest : undefined;
  if (typeof version !== 'string' || !version) throw new Error(`${url} has no latest dist-tag`);
  return version;
}

/** Moves the pin to `asked` (a release, or `latest`) when that is newer. Every check passes before the file is written. */
export async function pin(asked: string, from: Sources): Promise<{ from: string; to: string; changed: boolean }> {
  if (asked !== 'latest') release(asked);
  const to = asked === 'latest' ? await latest(from.distTags) : asked;
  if (!VERSION.test(to)) throw new Error(`${to} is not a release version (X.Y.Z): the latest dist-tag does not name one`);
  const path = join(from.root, PIN);
  const text = readFileSync(path, 'utf8');
  const was = pinned(text);
  if (!newer(to, was)) return { from: was, to, changed: false };
  writeFileSync(path, text.replace(PIN_LINE, `$1${to}$3`));
  return { from: was, to, changed: true };
}

// ---- the verdict on the contract tests ----------------------------------------------------------------------------------

export interface Tap {
  /** Whether the output ends with node's summary: a run that was killed has none. */
  complete: boolean;
  tests: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  failures: { name: string; message: string }[];
}

/** Text of a run, made safe to print in a fenced code block of an issue: one line, no control characters, no backtick, bounded. */
const plain = (text: string, most: number): string => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/`/g, "'").replace(/ {2,}/g, ' ').trim().slice(0, most);

/**
 * What `node --test --test-reporter=tap` printed: node's own summary counts (a skipped test counts as skipped, not as passed) and
 * each test that failed at the top level, with the first paragraph of its error (the assertion's message).
 */
export function parseTap(text: string): Tap {
  const lines = text.split('\n');
  const counts: Record<string, number> = {};
  const failures: Tap['failures'] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const count = /^# (tests|pass|fail|cancelled|skipped) (\d+)$/.exec(line);
    if (count) counts[count[1]!] = Number(count[2]);
    const failed = /^not ok \d+ - (.*)$/.exec(line);
    if (!failed) continue;
    const message: string[] = [];
    for (let j = i + 1; j < lines.length && /^ /.test(lines[j]!); j++) {
      const error = /^ {2}error: (.*)$/.exec(lines[j]!);
      if (!error) continue;
      if (/^\|[-+]?$/.test(error[1]!)) {
        // A block: the lines indented 4, up to the first blank one.
        for (let k = j + 1; k < lines.length && /^ {4}/.test(lines[k]!) && lines[k]!.trim() !== ''; k++) message.push(lines[k]!.slice(4));
      } else {
        message.push(error[1]!.replace(/^'(.*)'$/s, '$1'));
      }
      break;
    }
    failures.push({ name: plain(failed[1]!, 200), message: plain(message.join(' '), 600) });
  }
  return {
    complete: counts.tests !== undefined && counts.fail !== undefined,
    tests: counts.tests ?? 0, pass: counts.pass ?? 0, fail: counts.fail ?? 0, cancelled: counts.cancelled ?? 0, skipped: counts.skipped ?? 0,
    failures,
  };
}

const MOST_FAILURES = 20;
const BREAKS = 'Gentle Shell breaks a workaround of the extension';

export interface Verdict {
  ok: boolean;
  passed: number;
  skipped: number;
  failures: { name: string; message: string }[];
  report?: { title: string; body: string };
}

/**
 * Whether the contract tests passed: node's summary must be there, nothing failed or was cancelled, and at least one test ran
 * (tests all skipped, because GENTLE_SHELL_DIR was unset or wrong, check nothing). `version` is the gentle-pi they ran against,
 * `pinned` the one CI still tests, `run` the URL of the workflow run.
 */
export function verdict(text: string, context: { version: string; run: string; pinned: string }): Verdict {
  release(context.version);
  release(context.pinned);
  if (!/^https:\/\/[^\s]+$/.test(context.run)) throw new Error(`${context.run} is not a run URL (https, no spaces)`);
  const tap = parseTap(text);
  const why: string[] = [];
  if (!tap.complete) why.push('the test run did not finish: its output has no summary (it was killed, or the tests could not start).');
  if (tap.fail > 0 || tap.failures.length > 0) why.push(`${Math.max(tap.fail, tap.failures.length)} failed.`);
  if (tap.cancelled > 0) why.push(`${tap.cancelled} cancelled.`);
  if (tap.complete && tap.pass === 0 && tap.fail === 0) why.push(`no contract test ran (${tap.skipped} skipped: is GENTLE_SHELL_DIR the installed gentle-pi?), so nothing was checked.`);
  const failures = tap.failures.slice(0, MOST_FAILURES);
  if (!why.length) return { ok: true, passed: tap.pass, skipped: tap.skipped, failures: [] };
  const listed = failures.map((f) => (f.message ? `${f.name}\n  ${f.message}` : f.name)).join('\n');
  const rest = tap.failures.length - failures.length;
  const body = [
    `The weekly Gentle Shell check ran the contract tests (\`test/gentle-shell\`) against gentle-pi ${context.version}: ${why.join(' ')}`,
    '',
    `The pin is unchanged: CI keeps testing gentle-pi ${context.pinned} (\`.github/gentle-shell-version.json\`) and no pull request was opened. Each message below says which workaround of the extension the assertion protects.`,
    '',
    `Run: ${context.run}`,
    ...(failures.length ? ['', 'Failing:', '', '```', listed, '```'] : []),
    ...(rest > 0 ? ['', `and ${rest} more not listed.`] : []),
  ].join('\n');
  return { ok: false, passed: tap.pass, skipped: tap.skipped, failures, report: { title: BREAKS, body } };
}

// ---- the pull request ---------------------------------------------------------------------------------------------------

/** The body of the pull request that bumps the pin: the two versions (releases) and the issue numbers it closes (digits). */
export function prBody(input: { from: string; version: string; closes?: string }): string {
  release(input.from);
  release(input.version);
  const closes = input.closes ?? '';
  if (closes && !/^\d+(,\d+)*$/.test(closes)) throw new Error(`Unexpected issue numbers: ${JSON.stringify(closes)}`);
  return [
    `Moves the Gentle Shell version the contract tests run against from ${input.from} to ${input.version}, written by the gentle-shell-update workflow after these passed with \`gentle-pi@${input.version}\` installed:`,
    '',
    "- `test/gentle-shell/*.test.ts`: the usage snapshots, billing messages and agent overlay this extension produces, run through Gentle Shell's own code (cooldown, error classification, launcher and child markers, agent overlay)",
    '',
    `Release: https://www.npmjs.com/package/gentle-pi/v/${input.version} (not copied here).`,
    '',
    'Only the version in `.github/gentle-shell-version.json` changes; no workflow file does. The CI checks run on this pull request, `gentle-shell` against the new version; it merges itself only when the checks `main` requires pass.',
    ...(closes ? ['', ...closes.split(',').map((n) => `Closes #${n}`)] : []),
    '',
  ].join('\n');
}

// ---- the Gentle Shell issues this extension waits on ----------------------------------------------------------------

export interface Tracked {
  number: number;
  /** What the title of the issue opened here says about it. */
  label: string;
  /** The workaround of this extension the issue makes removable; none when it is only informational. */
  workaround?: string;
}

export const TRACKED: readonly Tracked[] = [
  { number: 3933, label: 'informational' },
  { number: 3952, label: 'informational' },
  {
    number: 3954,
    label: 'PENDING_NOTE workaround',
    workaround: '`PENDING_NOTE` (src/usage.ts): until the first report arrives the usage source answers with an empty snapshot whose plan is the pending note, because Gentle Shell shows "fetch failed" for a `fetch` that returns `undefined`. Once it shows its own pending note for `undefined`, `fetch` can return `undefined` instead.',
  },
  {
    number: 3955,
    label: '100%-with-reset and always-present claude limit workarounds',
    workaround: 'In `UsageTracker.snapshot` (src/usage.ts): a rejected window with a reset is reported as 100% with that reset instead of `limitReached` (Gentle Shell waits only for the earliest reset of a `limitReached` limit, the 5 hours of a spent week), and the `claude` limit is always the first one, empty and not reached while only a model scope is known (a source\'s limit carries no `scope`, so a lone spent model limit would read as the whole provider spent). Once Gentle Shell keeps the provider scope of a source\'s limits and waits for the real reset, a window can be reported as `limitReached` and the always-present `claude` limit is not needed for it.',
  },
];

/** The issue to open here for a Gentle Shell issue that is closed. Only the state, its reason and the day come from the response. */
function report(tracked: Tracked, closedAt: unknown, reason: unknown, pin: string): { number: number; title: string; body: string } {
  const day = typeof closedAt === 'string' ? /^(\d{4}-\d{2}-\d{2})T/.exec(closedAt)?.[1] : undefined;
  const link = `https://github.com/${UPSTREAM}/issues/${tracked.number}`;
  const notPlanned = reason === 'not_planned';
  const lines = [`Gentle Shell issue #${tracked.number} (${link}) was closed${day ? ` on ${day}` : ''}${notPlanned ? ' as not planned' : ''}.`, ''];
  if (!tracked.workaround) {
    lines.push('It is informational: no workaround of ours depends on it, so there is nothing to remove. Read it, then close this issue.');
  } else if (notPlanned) {
    lines.push(`Gentle Shell will not change, so the workaround stays: ${tracked.workaround}`, '', 'Close this issue once the comment next to the workaround says it is permanent.');
  } else {
    lines.push(`It may make a workaround of ours removable: ${tracked.workaround}`, '',
      `Closed is not released: before removing it, check that the fix is in a published Gentle Shell release (the contract tests run against gentle-pi ${pin}, \`.github/gentle-shell-version.json\`), and that the contract tests of that release show the new behaviour (they assert today's). Close this issue when the workaround is gone.`);
  }
  return { number: tracked.number, title: `Gentle Shell #${tracked.number} is closed: ${tracked.label}`, body: lines.join('\n') };
}

/** The issues to open here: one for each tracked Gentle Shell issue that is closed. */
export async function upstream(from: Sources): Promise<{ number: number; title: string; body: string }[]> {
  const pinnedNow = pinned(readFileSync(join(from.root, PIN), 'utf8'));
  const reports: { number: number; title: string; body: string }[] = [];
  for (const tracked of TRACKED) {
    const url = from.issue(tracked.number);
    const issue = await getJson(url, from.token);
    if (!isRecord(issue) || issue.number !== tracked.number || (issue.state !== 'open' && issue.state !== 'closed')) throw new Error(`${url} is not issue #${tracked.number} with a state`);
    if (issue.state === 'closed') reports.push(report(tracked, issue.closed_at, issue.state_reason, pinnedNow));
  }
  return reports;
}

// ---- the command ----------------------------------------------------------------------------------------------------------

/** The command: `argv` as given after the script name. Returns what it prints; throws what makes it fail. */
export async function run(argv: string[], from: Sources = sources()): Promise<string> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'pin': {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      if (positionals.length > 1) throw new Error('pin takes at most one argument: latest or a version');
      return `${JSON.stringify(await pin(positionals[0] ?? 'latest', from))}\n`;
    }
    case 'verdict': {
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { version: { type: 'string' }, run: { type: 'string' } } });
      if (positionals.length !== 1 || !values.version || !values.run) throw new Error('verdict takes a TAP file, --version and --run');
      const result = verdict(readFileSync(positionals[0]!, 'utf8'), { version: values.version, run: values.run, pinned: pinned(readFileSync(join(from.root, PIN), 'utf8')) });
      return `${JSON.stringify(result)}\n`;
    }
    case 'pr-body': {
      const { values } = parseArgs({ args: rest, options: { from: { type: 'string' }, version: { type: 'string' }, closes: { type: 'string' } } });
      if (!values.from || !values.version) throw new Error('pr-body takes --from and --version');
      return prBody({ from: values.from, version: values.version, ...(values.closes === undefined ? {} : { closes: values.closes }) });
    }
    case 'upstream':
      return `${JSON.stringify(await upstream(from))}\n`;
    default:
      throw new Error('Commands are pin, verdict, pr-body, upstream');
  }
}

if (import.meta.main) {
  run(process.argv.slice(2)).then((out) => process.stdout.write(out), (error) => {
    process.stdout.write(`${JSON.stringify({ failed: 'unchecked', message: (error as Error).message })}\n`);
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
