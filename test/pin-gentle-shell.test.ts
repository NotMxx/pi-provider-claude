// The Gentle Shell pin script (scripts/pin-gentle-shell.ts): it moves "the Gentle Shell version the contract tests are run
// against" in .github/gentle-shell-version.json (never backwards, never to a non-release), reads the TAP output of those
// tests into a verdict and the text of the issue that reports a break, writes the body of the pull request that bumps the
// pin, and turns the state of the Gentle Shell issues the extension waits on into the issues to open here.
// No network: the npm dist-tags and the GitHub issues come from a local server, and the files from a scratch copy.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseTap, prBody, run, TRACKED, upstream, verdict } from '../scripts/pin-gentle-shell.ts';
import { newer } from '../scripts/pin-pi.ts';
import { scratch } from './fixtures/scratch.ts';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const PIN = '.github/gentle-shell-version.json';
const CI = '.github/workflows/ci.yml';
const UPDATE = '.github/workflows/gentle-shell-update.yml';
const current = (JSON.parse(read(PIN)) as { 'gentle-pi': string })['gentle-pi'];
const RUN = 'https://github.com/smugtoast/pi-provider-claude/actions/runs/42';

interface Served { dist?: { status?: number; body?: string }; issues?: Record<number, { status?: number; body?: unknown }> }

/** A scratch tree with the pin file (the repository's, unless given), and a server for the npm dist-tags and the GitHub issues. */
async function served(options: Served & { pin?: string } = {}) {
  const requests: { url: string; authorization?: string }[] = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? '', authorization: req.headers.authorization });
    const issue = /^\/issues\/(\d+)$/.exec(req.url ?? '');
    const answer = issue
      ? options.issues?.[Number(issue[1])] ?? { status: 200, body: { number: Number(issue[1]), state: 'open', state_reason: null, closed_at: null } }
      : { status: options.dist?.status ?? 200, body: options.dist?.body ?? { latest: '99.0.0', next: '100.0.0-beta.1' } };
    res.statusCode = answer.status ?? 200;
    res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const dir = scratch('ppc-pin-gentle-shell-');
  mkdirSync(join(dir, '.github'), { recursive: true });
  writeFileSync(join(dir, PIN), options.pin ?? read(PIN));
  return {
    requests,
    dir,
    sources: { distTags: `${base}/dist-tags`, issue: (n: number) => `${base}/issues/${n}`, root: dir, token: undefined as string | undefined },
    pin: () => readFileSync(join(dir, PIN), 'utf8'),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const settle = <T>(promise: Promise<T>) => promise.then((result) => ({ result, error: undefined }), (error: Error) => ({ result: undefined, error }));

test('newer is the one of pin-pi.ts: releases by number, never a pre-release', () => {
  assert.equal(newer('5.10.0', '5.3.0'), true);
  assert.throws(() => newer('5.4.0-beta.1', '5.3.0'), /not a release version/);
});

test('the repository pins one Gentle Shell release in canonical JSON, and it is not a dependency', () => {
  const text = read(PIN);
  const pin = JSON.parse(text) as Record<string, string>;
  assert.deepEqual(Object.keys(pin), ['gentle-pi']);
  assert.match(pin['gentle-pi']!, /^\d+\.\d+\.\d+$/);
  assert.equal(text, `${JSON.stringify(pin, null, 2)}\n`, '2-space JSON with a trailing newline, as the script writes it');
  const pkg = JSON.parse(read('package.json')) as { dependencies?: Record<string, string>; devDependencies: Record<string, string> };
  assert.equal(pkg.devDependencies['gentle-pi'], undefined, 'Gentle Shell is not a devDependency: it would add pi and more to every CI install');
  assert.equal(pkg.dependencies?.['gentle-pi'], undefined);
});

test('ci.yml runs the contract tests against the pinned gentle-pi, installed without its scripts and outside the repository', () => {
  const ci = read(CI);
  assert.ok(ci.includes('\n  gentle-shell:'), 'a gentle-shell job');
  const job = ci.slice(ci.indexOf('\n  gentle-shell:'));
  assert.match(job, /\.github\/gentle-shell-version\.json/);
  assert.match(job, /npm install --no-save --ignore-scripts --no-audit --no-fund --prefix "\$RUNNER_TEMP\/gentle-shell" "gentle-pi@\$GENTLE_SHELL_VERSION"/);
  assert.match(job, /GENTLE_SHELL_DIR="\$RUNNER_TEMP\/gentle-shell\/node_modules\/gentle-pi" node --test test\/gentle-shell\/\*\.test\.ts/);
  assert.doesNotMatch(job, /gentle-pi@latest/, 'CI tests the pin, never the newest');
});

test('gentle-shell-update.yml runs weekly and by hand, uses this script for every decision, and needs no Workflows permission', () => {
  const update = read(UPDATE);
  assert.match(update, /^on:\n {2}schedule:\n(?: {4}#.*\n)* {4}- cron: '[^']+'\n {2}workflow_dispatch:/m);
  for (const command of ['pin', 'verdict', 'pr-body', 'upstream']) assert.match(update, new RegExp(`node scripts/pin-gentle-shell\\.ts ${command}\\b`), command);
  assert.doesNotMatch(update, /permission-workflows/);
  assert.doesNotMatch(update, /\.github\/workflows/, 'the update reads and writes no workflow file');
  assert.match(update, /--ignore-scripts/, 'the new gentle-pi is third-party code: its install scripts do not run');
});

test('a newer version rewrites the one line of the pin file, and nothing else', async () => {
  const s = await served();
  try {
    const before = s.pin();
    const { result, error } = await settle(run(['pin', '99.0.0'], s.sources));
    assert.equal(error, undefined);
    assert.deepEqual(JSON.parse(result!), { from: current, to: '99.0.0', changed: true });
    assert.deepEqual(s.requests, [], 'a version asked for by name needs no network');
    assert.equal(s.pin(), before.replace(`"${current}"`, '"99.0.0"'));
    assert.equal(s.pin(), `${JSON.stringify(JSON.parse(s.pin()), null, 2)}\n`);
  } finally {
    await s.close();
  }
});

test('`latest`, and no version, ask npm for the latest dist-tag of gentle-pi', async () => {
  for (const argv of [['pin', 'latest'], ['pin']]) {
    const s = await served();
    try {
      const { result, error } = await settle(run(argv, s.sources));
      assert.equal(error, undefined);
      assert.deepEqual(JSON.parse(result!), { from: current, to: '99.0.0', changed: true });
      assert.deepEqual(s.requests.map((r) => r.url), ['/dist-tags']);
      assert.match(s.pin(), /"gentle-pi": "99\.0\.0"/);
    } finally {
      await s.close();
    }
  }
});

test('a version that is not newer than the pin changes nothing', async () => {
  for (const wanted of [current, '5.0.0', '0.99.1']) {
    const s = await served();
    try {
      const before = s.pin();
      const { result, error } = await settle(run(['pin', wanted], s.sources));
      assert.equal(error, undefined);
      assert.deepEqual(JSON.parse(result!), { from: current, to: wanted, changed: false });
      assert.equal(s.pin(), before);
    } finally {
      await s.close();
    }
  }
});

test('a version that is not a release is refused, whether asked for or the latest tag, and nothing changes', async () => {
  for (const wanted of ['99.0.0-beta.1', '99.0', 'next', 'v99.0.0', '99.0.0 ', '99.0.0.1', '../99.0.0']) {
    const s = await served();
    try {
      const before = s.pin();
      const { result, error } = await settle(run(['pin', wanted], s.sources));
      assert.equal(result, undefined, wanted);
      assert.match(error!.message, /is not a release version/, wanted);
      assert.equal(s.pin(), before);
      assert.deepEqual(s.requests, []);
    } finally {
      await s.close();
    }
  }
  for (const latest of ['99.0.0-beta.1', 'next', '', 7, null]) {
    const s = await served({ dist: { body: JSON.stringify({ latest }) } });
    try {
      const before = s.pin();
      const { result, error } = await settle(run(['pin', 'latest'], s.sources));
      assert.equal(result, undefined, String(latest));
      assert.match(error!.message, /is not a release version|has no latest dist-tag/, String(latest));
      assert.equal(s.pin(), before);
    } finally {
      await s.close();
    }
  }
});

test('npm dist-tags that cannot be read are an error, and nothing changes', async () => {
  for (const dist of [{ status: 404, body: 'not found' }, { status: 200, body: 'not json' }, { status: 200, body: '[]' }, { status: 200, body: '{}' }]) {
    const s = await served({ dist });
    try {
      const before = s.pin();
      const { result, error } = await settle(run(['pin', 'latest'], s.sources));
      assert.equal(result, undefined, JSON.stringify(dist));
      assert.ok(error instanceof Error, JSON.stringify(dist));
      assert.equal(s.pin(), before);
    } finally {
      await s.close();
    }
  }
});

test('a pin file that does not name exactly one release is an error, and is not written', async () => {
  const text = read(PIN);
  const cases: Array<[string, string, RegExp]> = [
    ['two lines', text.replace('\n}', `,\n  "gentle-pi": "5.0.0"\n}`), /gentle-shell-version\.json.*found 2/],
    ['no line', text.replace('gentle-pi', 'gentle-shell'), /gentle-shell-version\.json.*found 0/],
    ['a pre-release', text.replace(`"${current}"`, '"5.4.0-rc.1"'), /gentle-shell-version\.json.*found 0/],
    ['not JSON', `${text}}`, /gentle-shell-version\.json is not valid JSON/],
  ];
  for (const [name, pin, message] of cases) {
    const s = await served({ pin });
    try {
      const { result, error } = await settle(run(['pin', '99.0.0'], s.sources));
      assert.equal(result, undefined, name);
      assert.match(error!.message, message, name);
      assert.equal(s.pin(), pin, name);
    } finally {
      await s.close();
    }
  }
});

test('an unknown command, or none, is an error that names the commands', async () => {
  const s = await served();
  try {
    for (const argv of [[], ['frobnicate'], ['--version', '1.0.0']]) {
      const { error } = await settle(run(argv, s.sources));
      assert.match(error!.message, /pin, verdict, pr-body, upstream/, JSON.stringify(argv));
    }
  } finally {
    await s.close();
  }
});

test('the command prints one JSON line: { from, to, changed } for a version not newer, { failed, message } and exit 1 for a refusal', () => {
  const env = { ...process.env, NODE_OPTIONS: '' };
  const ok = spawnSync(process.execPath, [join(root, 'scripts', 'pin-gentle-shell.ts'), 'pin', '0.99.1'], { cwd: root, encoding: 'utf8', env });
  assert.equal(ok.status, 0);
  assert.equal(ok.stderr, '');
  assert.deepEqual(JSON.parse(ok.stdout), { from: current, to: '0.99.1', changed: false });
  assert.equal(ok.stdout.trimEnd().split('\n').length, 1);
  const refused = spawnSync(process.execPath, [join(root, 'scripts', 'pin-gentle-shell.ts'), 'pin', '99.0.0-beta.1'], { cwd: root, encoding: 'utf8', env });
  assert.equal(refused.status, 1);
  const failure = JSON.parse(refused.stdout);
  assert.equal(failure.failed, 'unchecked');
  assert.match(failure.message, /99\.0\.0-beta\.1 is not a release version/);
  assert.equal(refused.stdout.trimEnd().split('\n').length, 1);
  assert.match(refused.stderr, /not a release version/);
  assert.equal(JSON.parse(read(PIN))['gentle-pi'], current, 'the repository\'s own files are not touched');
});

// ---- the verdict on the contract tests -------------------------------------------------------------------------------

/** What `node --test --test-reporter=tap` prints, as node 24 prints it (a skipped test counts under `skipped`, not `pass`). */
const TAP = (body: string, summary: { tests: number; pass: number; fail: number; cancelled?: number; skipped?: number }) => `TAP version 13
${body}1..${summary.tests}
# tests ${summary.tests}
# suites 0
# pass ${summary.pass}
# fail ${summary.fail}
# cancelled ${summary.cancelled ?? 0}
# skipped ${summary.skipped ?? 0}
# todo 0
# duration_ms 150.5
`;
const OK = (n: number, name: string) => `# Subtest: ${name}\nok ${n} - ${name}\n  ---\n  duration_ms: 1.5\n  type: 'test'\n  ...\n`;
const NOT_OK = (n: number, name: string, error: string[]) => `# Subtest: ${name}\nnot ok ${n} - ${name}\n  ---\n  duration_ms: 1.5\n  type: 'test'\n  failureType: 'testCodeFailure'\n  error: |-\n${error.map((l) => `    ${l}`).join('\n')}\n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n  stack: |-\n    at somewhere (file:///x.ts:1:1)\n  ...\n`;
const SKIPPED = (n: number, name: string) => `# Subtest: ${name}\nok ${n} - ${name} # SKIP GENTLE_SHELL_DIR is not set\n  ---\n  duration_ms: 0.1\n  type: 'test'\n  ...\n`;
const CTX = { version: '5.4.0', run: RUN, pinned: current };

test('parseTap reads the counts and the failed tests, with the first lines of their error', () => {
  const tap = parseTap(TAP(OK(1, 'good') + NOT_OK(2, 'usage cooldown: the week case', ['Gentle Shell breaks the week cooldown (src/usage.ts)', '', '1 !== 2', '']) + SKIPPED(3, 'later'), { tests: 3, pass: 1, fail: 1, skipped: 1 }));
  assert.deepEqual(tap, { complete: true, tests: 3, pass: 1, fail: 1, cancelled: 0, skipped: 1, failures: [{ name: 'usage cooldown: the week case', message: 'Gentle Shell breaks the week cooldown (src/usage.ts)' }] });
});

test('parseTap reads node\'s own output: a failing test, a passing one and a skipped one', () => {
  const dir = scratch('ppc-tap-');
  writeFileSync(join(dir, 'sample.test.ts'), `import { test } from 'node:test';
import assert from 'node:assert/strict';
test('good one', () => {});
test('bad one: the week cooldown', () => { assert.equal(1, 2, 'usage: the week case breaks'); });
test('skipped one', { skip: 'no dir' }, () => {});
`);
  // Not inside this run: a test runner started with NODE_TEST_CONTEXT set reports to its parent instead of printing.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const out = spawnSync(process.execPath, ['--test', '--test-reporter=tap', join(dir, 'sample.test.ts')], { cwd: dir, encoding: 'utf8', env: { ...env, NODE_OPTIONS: '' } });
  assert.equal(out.status, 1);
  const tap = parseTap(out.stdout);
  assert.equal(tap.complete, true);
  assert.deepEqual([tap.tests, tap.pass, tap.fail, tap.skipped], [3, 1, 1, 1]);
  assert.deepEqual(tap.failures.map((f) => f.name), ['bad one: the week cooldown']);
  assert.match(tap.failures[0]!.message, /^usage: the week case breaks/);
});

test('verdict: all passing is ok; any failure, a cancelled test, or output that stops short is not', () => {
  const passing = verdict(TAP(OK(1, 'a') + OK(2, 'b'), { tests: 2, pass: 2, fail: 0 }), CTX);
  assert.deepEqual(passing, { ok: true, passed: 2, skipped: 0, failures: [] });
  const failing = verdict(TAP(OK(1, 'a') + NOT_OK(2, 'b', ['b breaks X']), { tests: 2, pass: 1, fail: 1 }), CTX);
  assert.equal(failing.ok, false);
  assert.deepEqual(failing.failures, [{ name: 'b', message: 'b breaks X' }]);
  assert.ok(failing.report);
  const cancelled = verdict(TAP(OK(1, 'a'), { tests: 2, pass: 1, fail: 0, cancelled: 1 }), CTX);
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.report!.body, /cancelled/);
  const cut = verdict(`TAP version 13\n${OK(1, 'a')}`, CTX);
  assert.equal(cut.ok, false);
  assert.match(cut.report!.body, /did not finish/);
  const nothing = verdict('', CTX);
  assert.equal(nothing.ok, false);
  assert.match(nothing.report!.body, /did not finish/);
});

test('verdict: tests that were all skipped (GENTLE_SHELL_DIR unset or wrong) are not a green run', () => {
  const skipped = verdict(TAP(SKIPPED(1, 'a') + SKIPPED(2, 'b'), { tests: 2, pass: 0, fail: 0, skipped: 2 }), CTX);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.passed, 0);
  assert.equal(skipped.skipped, 2);
  assert.match(skipped.report!.body, /no contract test ran/);
});

test('a file that failed to load (an import that throws) is a failure with its error', () => {
  const tap = TAP(`# Subtest: /work/test/gentle-shell/contract.test.ts\nnot ok 1 - /work/test/gentle-shell/contract.test.ts\n  ---\n  duration_ms: 20.1\n  type: 'test'\n  failureType: 'testCodeFailure'\n  error: 'Cannot find module'\n  code: 'ERR_MODULE_NOT_FOUND'\n  ...\n`, { tests: 1, pass: 0, fail: 1 });
  const result = verdict(tap, CTX);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, [{ name: '/work/test/gentle-shell/contract.test.ts', message: 'Cannot find module' }]);
});

test('the report is one issue text: a fixed title (so a later run updates it), the versions, the run and the failures in a code fence', () => {
  const failing = verdict(TAP(NOT_OK(1, 'usage cooldown: the week case', ['week: Gentle Shell no longer waits for the reset']) + NOT_OK(2, 'quota', ['our limit message is not quota']), { tests: 2, pass: 0, fail: 2 }), CTX);
  const { title, body } = failing.report!;
  assert.equal(title, 'Gentle Shell breaks a workaround of the extension');
  assert.ok(body.includes('gentle-pi 5.4.0'));
  assert.ok(body.includes(`gentle-pi ${current}`), 'the pin it is still tested against');
  assert.ok(body.includes(RUN));
  const fenced = body.slice(body.indexOf('```'), body.lastIndexOf('```') + 3);
  for (const text of ['usage cooldown: the week case', 'week: Gentle Shell no longer waits for the reset', 'our limit message is not quota']) assert.ok(fenced.includes(text), `${text} is inside the fence`);
  assert.match(body, /pin is unchanged/);
});

test('failure text from the run is bounded, cannot close the fence, and keeps no control characters', () => {
  const evil = ['``` @everyone [click](https://example.com) \u001b[31mred\u0007', 'x'.repeat(5000)];
  const many = Array.from({ length: 40 }, (_, i) => NOT_OK(i + 1, `t${i} ${'n'.repeat(500)}`, evil)).join('');
  const result = verdict(TAP(many, { tests: 40, pass: 0, fail: 40 }), CTX);
  const { body } = result.report!;
  assert.ok(body.length < 20_000, `body (GitHub takes 65536) is ${body.length} characters`);
  assert.equal(body.match(/```/g)!.length, 2, 'one fence, opened and closed by us');
  assert.doesNotMatch(body, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  assert.ok(result.failures.length <= 20, 'at most 20 failures are listed');
  assert.ok(body.includes('and 20 more'), 'the rest is counted');
  for (const f of result.failures) assert.ok(f.name.length <= 200 && f.message.length <= 600);
});

test('the report refuses a version or a run that is not what the workflow gives', () => {
  const tap = TAP(NOT_OK(1, 'a', ['x']), { tests: 1, pass: 0, fail: 1 });
  assert.throws(() => verdict(tap, { ...CTX, version: '5.4.0-rc.1' }), /is not a release version/);
  assert.throws(() => verdict(tap, { ...CTX, run: 'javascript:alert(1)' }), /run URL/);
  assert.throws(() => verdict(tap, { ...CTX, run: `${RUN} extra` }), /run URL/);
});

test('verdict through the command reads the TAP file, prints one JSON line, and succeeds even for a break (the line says it)', async () => {
  const s = await served();
  try {
    writeFileSync(join(s.dir, 'tap.txt'), TAP(OK(1, 'a') + NOT_OK(2, 'b', ['b breaks X']), { tests: 2, pass: 1, fail: 1 }));
    const out = await run(['verdict', join(s.dir, 'tap.txt'), '--version', '5.4.0', '--run', RUN], s.sources);
    assert.equal(out.trimEnd().split('\n').length, 1);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.report.title, 'Gentle Shell breaks a workaround of the extension');
    const missing = await settle(run(['verdict', join(s.dir, 'nope.txt'), '--version', '5.4.0', '--run', RUN], s.sources));
    assert.ok(missing.error, 'a TAP file that is not there is an error');
  } finally {
    await s.close();
  }
});

// ---- the pull request -------------------------------------------------------------------------------------------------

test('the pull request body says what passed, links the release notes without copying them, and closes the open update issues', () => {
  const body = prBody({ from: '5.3.0', version: '5.4.0', closes: '12,15' });
  assert.ok(body.includes('5.3.0') && body.includes('5.4.0'));
  assert.ok(body.includes('test/gentle-shell'));
  assert.ok(body.includes('.github/gentle-shell-version.json'));
  assert.match(body, /^Closes #12$/m);
  assert.match(body, /^Closes #15$/m);
  assert.doesNotMatch(prBody({ from: '5.3.0', version: '5.4.0', closes: '' }), /Closes/);
  assert.doesNotMatch(prBody({ from: '5.3.0', version: '5.4.0' }), /Closes/);
});

test('the pull request body takes only releases and issue numbers', () => {
  assert.throws(() => prBody({ from: '5.3.0', version: '5.4.0-rc.1' }), /is not a release version/);
  assert.throws(() => prBody({ from: 'x', version: '5.4.0' }), /is not a release version/);
  assert.throws(() => prBody({ from: '5.3.0', version: '5.4.0', closes: '12,x' }), /issue numbers/);
  assert.throws(() => prBody({ from: '5.3.0', version: '5.4.0', closes: '12\nCloses #1' }), /issue numbers/);
});

// ---- the Gentle Shell issues the extension waits on ----------------------------------------------------------------

test('the tracked issues are #3933, #3952, #3954 and #3955, each with what closing it means here', () => {
  assert.deepEqual(TRACKED.map((t) => t.number), [3933, 3952, 3954, 3955]);
  const by = Object.fromEntries(TRACKED.map((t) => [t.number, t]));
  assert.equal(by[3933]!.workaround, undefined);
  assert.equal(by[3952]!.workaround, undefined);
  assert.match(by[3954]!.workaround!, /PENDING_NOTE/);
  assert.match(by[3954]!.workaround!, /undefined/);
  assert.match(by[3955]!.workaround!, /100%/);
  assert.match(by[3955]!.workaround!, /limitReached/);
  assert.match(by[3955]!.workaround!, /`claude`/);
});

const closed = (number: number, reason: string | null = 'completed') => ({ status: 200, body: { number, state: 'closed', state_reason: reason, closed_at: '2026-12-20T10:11:12Z', title: 'ignored ``` @everyone', html_url: 'https://evil.example/x' } });

test('upstream: nothing is reported while the issues are open, and the four are asked for by number', async () => {
  const s = await served();
  try {
    assert.deepEqual(JSON.parse(await run(['upstream'], s.sources)), []);
    assert.deepEqual(s.requests.map((r) => r.url), ['/issues/3933', '/issues/3952', '/issues/3954', '/issues/3955']);
  } finally {
    await s.close();
  }
});

test('upstream: a closed issue becomes one issue to open here, with a fixed title per issue and the workaround it makes removable', async () => {
  const s = await served({ issues: { 3954: closed(3954), 3955: closed(3955) } });
  try {
    const reports = await upstream(s.sources);
    assert.deepEqual(reports.map((r) => r.number), [3954, 3955]);
    const [a, b] = reports;
    assert.match(a!.title, /^Gentle Shell #3954 is closed: /);
    assert.match(b!.title, /^Gentle Shell #3955 is closed: /);
    assert.ok(a!.body.includes('PENDING_NOTE'));
    assert.ok(a!.body.includes('src/usage.ts'));
    assert.ok(b!.body.includes('100%') && b!.body.includes('limitReached') && b!.body.includes('`claude`'));
    for (const r of reports) {
      assert.ok(r.body.includes('2026-12-20'), 'the day it was closed');
      assert.ok(r.body.includes(`https://github.com/Gentleman-Programming/gentle-shell/issues/${r.number}`));
      assert.ok(r.body.includes(current), 'the version the contract tests are pinned to');
      assert.ok(r.body.includes('release'), 'closed is not released: the fix must be in a release first');
    }
    // Nothing of the response is copied: the title and link a response carries are not ours to print.
    assert.doesNotMatch(JSON.stringify(reports), /everyone|evil\.example|ignored/);
    assert.deepEqual(JSON.parse(await run(['upstream'], s.sources)).map((r: { number: number }) => r.number), [3954, 3955]);
  } finally {
    await s.close();
  }
});

test('upstream: #3933 and #3952 are informational, and an issue closed as not planned leaves the workaround in place', async () => {
  const s = await served({ issues: { 3933: closed(3933), 3952: closed(3952), 3954: closed(3954, 'not_planned') } });
  try {
    const reports = await upstream(s.sources);
    assert.deepEqual(reports.map((r) => r.number), [3933, 3952, 3954]);
    assert.match(reports[0]!.body, /informational/i);
    assert.match(reports[0]!.body, /no workaround/i);
    assert.match(reports[1]!.body, /informational/i);
    assert.match(reports[2]!.body, /not planned/i);
    assert.match(reports[2]!.body, /stays/);
    assert.ok(!reports[2]!.body.includes('can be removed'));
  } finally {
    await s.close();
  }
});

test('upstream: the token, when there is one, is sent as a bearer token; none otherwise', async () => {
  const s = await served();
  try {
    await upstream(s.sources);
    assert.ok(s.requests.every((r) => r.authorization === undefined));
    await upstream({ ...s.sources, token: 'tok' });
    assert.equal(s.requests.length, 8);
    assert.ok(s.requests.slice(4).every((r) => r.authorization === 'Bearer tok'));
  } finally {
    await s.close();
  }
});

test('upstream: an answer that is not that issue, or cannot be read, is an error', async () => {
  const bad: Array<[string, Served['issues']]> = [
    ['not found', { 3954: { status: 404, body: { message: 'Not Found' } } }],
    ['not JSON', { 3954: { status: 200, body: 'nope' } }],
    ['another issue', { 3954: { status: 200, body: { number: 1, state: 'closed' } } }],
    ['an unknown state', { 3954: { status: 200, body: { number: 3954, state: 'merged' } } }],
    ['not an object', { 3954: { status: 200, body: [] } }],
  ];
  for (const [name, issues] of bad) {
    const s = await served({ issues });
    try {
      const { result, error } = await settle(upstream(s.sources));
      assert.equal(result, undefined, name);
      assert.ok(error instanceof Error, name);
    } finally {
      await s.close();
    }
  }
});

test('the report job trusts no text from the contract job: a fixed title, and the body bounded, stripped and without mentions', () => {
  const workflow = readFileSync(join(root, UPDATE), 'utf8');
  assert.doesNotMatch(workflow, /REPORT".*\.title/, 'the title is never read from the contract job');
  assert.match(workflow, /file 'Gentle Shell breaks a workaround of the extension' "\$body"/, 'the issue title is fixed in the report job');
  assert.match(workflow, /body=\$\(base64 -d <<< "\$REPORT" \| jq -r '\.body \/\/ ""' \| tr -d '[^']*`' \| sed 's\/@\/@\\xe2\\x80\\x8b\/g' \| head -c 8000\)/, 'the body is stripped of control characters and backticks, its mentions broken, and bounded');
});
