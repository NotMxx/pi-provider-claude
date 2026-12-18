// What CI promises and the repository states about it: the systems the jobs run on and their check names (which `main` requires),
// the Node floor, the composite setup action, the gpg tests that must run on Linux, Dependabot's coverage of the composite
// action, and the squash merge the update workflows ask for. The workflows are read as text (no YAML parser is a dependency);
// actionlint and zizmor, which the `lint` job runs, check their syntax and security.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GPG, gpgSkip } from './fixtures/platform.ts';
import { escapeRegExp } from './fixtures/regexp.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const ci = read('.github/workflows/ci.yml');

/** The text of job `id` in ci.yml: from its key to the next job's. */
function job(id: string): string {
  const start = ci.search(new RegExp(`^  ${id}:\\n`, 'm'));
  assert.ok(start >= 0, `ci.yml has no job ${id}`);
  const rest = ci.slice(start + 1);
  const next = rest.search(/^  [a-z][\w-]*:\n/m);
  return next < 0 ? rest : rest.slice(0, next);
}

const matrixOs = (text: string): string[] => /matrix:\n\s+os: \[([^\]]+)\]/.exec(text)![1]!.split(',').map((s) => s.trim());

/** The six systems: Linux, macOS and Windows, x64 and arm64 each, with the labels GitHub documents for public repositories. */
const SYSTEMS = ['ubuntu-24.04', 'ubuntu-24.04-arm', 'macos-26', 'macos-26-intel', 'windows-2025', 'windows-11-arm'];

test('the test and smoke jobs run on the six systems, and the first two keep the names `main` requires', () => {
  for (const id of ['test', 'smoke']) {
    const text = job(id);
    assert.deepEqual(matrixOs(text), SYSTEMS, id);
    assert.match(text, /runs-on: \$\{\{ matrix\.os \}\}/, id);
    assert.doesNotMatch(text, /^    name:/m, `${id}: a name would change the check names, which are "${id} (<label>)"`);
    assert.match(text, /fail-fast: false/, `${id}: one system failing must not hide the others`);
  }
});

test('every job checks out first without keeping credentials, and sets up through the composite action, never setup-node itself', () => {
  assert.doesNotMatch(ci, /actions\/setup-node/);
  assert.doesNotMatch(ci, /npm install -g/);
  for (const id of ['test', 'node-floor', 'pi', 'conformance', 'smoke', 'gentle-shell']) {
    const text = job(id);
    assert.match(text, /steps:\n      - uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+\n        with:\n          persist-credentials: false\n      - uses: \.\/\.github\/actions\/setup/, id);
  }
  assert.doesNotMatch(job('lint'), /actions\/setup/);
});

test('the Node floor job runs the typecheck and the tests on the oldest Node `engines` allows, with the npm that ships with it', () => {
  const floor = /^>=(\d+\.\d+\.\d+)$/.exec(JSON.parse(read('package.json')).engines.node)![1]!;
  const text = job('node-floor');
  assert.match(text, new RegExp(`node-version: ${floor.replaceAll('.', '\\.')}\\n`));
  assert.match(text, /npm-version: ''/, 'npm 12 does not run on every Node the floor allows');
  assert.match(text, /- run: npm run typecheck\n/);
  assert.match(text, /run: npm test \| node test\/fixtures\/require-tests\.mjs\n/);
  // The `test` job's Node is a major above the floor, so the floor is a different run.
  assert.doesNotMatch(floor, /^24\./);
});

test('the gpg tests must run, not skip, on the Linux jobs', () => {
  assert.match(job('test'), /PI_PROVIDER_CLAUDE_REQUIRE_GPG: \$\{\{ runner\.os == 'Linux' && '1' \|\| '' \}\}\n        shell: bash\n        run: npm test/);
  assert.match(job('node-floor'), /PI_PROVIDER_CLAUDE_REQUIRE_GPG: '1'\n        shell: bash\n        run: npm test/);
});

test('gpgSkip names the skip when gpg is missing, and throws instead when the CI says it must be there', () => {
  const empty = mkdtempSync(join(tmpdir(), 'ppc-nogpg-'));
  const path = process.env.PATH;
  try {
    process.env.PATH = empty;
    assert.equal(gpgSkip({}, 'linux'), 'gpg is not installed');
    assert.equal(gpgSkip({ PI_PROVIDER_CLAUDE_REQUIRE_GPG: '' }, 'linux'), 'gpg is not installed');
    assert.throws(() => gpgSkip({ PI_PROVIDER_CLAUDE_REQUIRE_GPG: '1' }, 'linux'), /gpg is not installed, and PI_PROVIDER_CLAUDE_REQUIRE_GPG says it must be/);
  } finally {
    process.env.PATH = path;
    rmSync(empty, { recursive: true, force: true });
  }
  if (!GPG) assert.equal(gpgSkip({ PI_PROVIDER_CLAUDE_REQUIRE_GPG: '1' }, 'linux'), false, 'with gpg installed nothing is skipped and nothing throws');
  assert.equal(gpgSkip({}, 'win32'), 'the pin scripts run gpg on Linux only', 'on Windows the gpg tests skip, with gpg or without');
});

test('the smoke job runs the real binary of each system from its own cache, with no secret', () => {
  const text = job('smoke');
  assert.match(text, /run: npm run smoke \| node test\/fixtures\/require-tests\.mjs\n/);
  assert.match(text, /PI_PROVIDER_CLAUDE_CONFORMANCE_CACHE: \$\{\{ runner\.temp \}\}\/claude-code-smoke\n/);
  assert.match(text, /path: \$\{\{ runner\.temp \}\}\/claude-code-smoke\/bin\n\s+key: claude-code-smoke-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\$\{\{ hashFiles\('src\/binary\.ts', 'src\/env\.ts'\) \}\}/);
  assert.doesNotMatch(text, /secrets\./);
  assert.equal(JSON.parse(read('package.json')).scripts.smoke, 'node --test test/platform/smoke.platform.ts');
});

test('the composite setup action pins every version, passes its inputs through env, and runs its shell steps with bash on every system', () => {
  const action = read('.github/actions/setup/action.yml');
  assert.match(action, /uses: actions\/setup-node@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/);
  assert.match(action, /package-manager-cache: false/);
  assert.match(action, /node-version:\n(?:.*\n)*?    default: '24'/);
  assert.match(action, /npm-version:\n(?:.*\n)*?    default: '12\.1\.0'/);
  assert.match(action, /run: npm install -g "npm@\$NPM_VERSION"/);
  assert.match(action, /run: npm ci --no-audit --no-fund --ignore-scripts\n/);
  assert.match(action, /run: npm audit signatures\n/);
  const runs = action.match(/^\s+run: /gm)!.length;
  assert.equal(action.match(/^\s+(?:- )?shell: bash$/gm)?.length, runs, 'a composite step needs its shell, and bash is on the Windows runners too');
  // No input in a script: it would be template injection.
  for (const line of action.split('\n').filter((l) => /^\s+run: /.test(l))) assert.doesNotMatch(line, /\$\{\{/);
});

/** The workflows and the composite action, as [name, text]. */
const automation = (): [string, string][] => [
  ...readdirSync(new URL('../.github/workflows', import.meta.url)).filter((f) => f.endsWith('.yml')).map((f): [string, string] => [f, read(`.github/workflows/${f}`)]),
  ['actions/setup/action.yml', read('.github/actions/setup/action.yml')],
];

test('no npm ci or npm install in CI runs the install scripts of what it installs, except npm itself', () => {
  let seen = 0;
  for (const [name, text] of automation()) {
    for (const line of text.split('\n').filter((l) => /^\s+(?:- )?run: npm (?:ci|install)\b/.test(l))) {
      if (/npm install -g "?npm@/.test(line)) continue;
      seen++;
      assert.match(line, / --ignore-scripts\b/, `${name}: ${line.trim()}`);
    }
  }
  assert.ok(seen >= 8, `only ${seen} installs found: the pattern no longer matches the workflows`);
});

test('the release verify job checks the registry signatures of what npm ci installed, as the setup action does', () => {
  const release = read('.github/workflows/release.yml');
  assert.match(release, /run: npm ci --no-audit --no-fund --ignore-scripts\n\s+- run: npm audit signatures\n/);
});

test('the versions pinned by hand, which Dependabot does not see, are the same everywhere they are written', () => {
  const npm = new Set<string>();
  const actionlint = new Set<string>();
  for (const [, text] of automation()) {
    for (const m of text.matchAll(/npm@(\d+\.\d+\.\d+)/g)) npm.add(m[1]!);
    for (const m of text.matchAll(/npm-version:\n(?:.*\n)*?    default: '(\d+\.\d+\.\d+)'/g)) npm.add(m[1]!);
    for (const m of text.matchAll(/actionlint[ _/v]+(\d+\.\d+\.\d+)/g)) actionlint.add(m[1]!);
    for (const m of text.matchAll(/download\/v(\d+\.\d+\.\d+)\/actionlint/g)) actionlint.add(m[1]!);
  }
  assert.equal(npm.size, 1, `npm is pinned to several versions: ${[...npm].join(', ')}`);
  assert.equal(actionlint.size, 1, `actionlint is named with several versions: ${[...actionlint].join(', ')}`);
});

test('Dependabot keeps the pins of the composite action current too, and leaves the pi pins to the pi workflow', () => {
  const dependabot = read('.github/dependabot.yml');
  const actions = readdirSync(new URL('../.github/actions', import.meta.url));
  assert.deepEqual(actions, ['setup']);
  assert.match(dependabot, /package-ecosystem: github-actions\n(?:.*\n)*?    directories:\n      - \/\n      - \/\.github\/actions\/\*\n/);
  const npm = dependabot.slice(dependabot.indexOf('package-ecosystem: npm'));
  for (const pinned of ["'@earendil-works/*'", 'typebox']) assert.match(npm, new RegExp(`dependency-name: ${escapeRegExp(pinned)}\\n`), `${pinned} is moved by pi-update.yml`);
  assert.match(npm, /dependency-name: '\*'\n\s+update-types: \['version-update:semver-major'\]/);
});

test('the update workflows merge by squash, and name docs/maintaining.md, not the README, for the sections that moved', () => {
  for (const name of ['claude-code-update', 'pi-update', 'gentle-shell-update']) {
    const text = read(`.github/workflows/${name}.yml`);
    assert.equal(text.match(/gh pr merge "\$branch" --auto --squash\n/g)?.length, 1, name);
    assert.doesNotMatch(text, /--auto --merge|--rebase|with a merge commit/, name);
    assert.match(text, /docs\/maintaining\.md/, name);
    assert.doesNotMatch(text, /in the README\.|README's Claude Code updates/, `${name} still points at the README for a section that moved`);
  }
  const anchors = (name: string) => [...read(`.github/workflows/${name}.yml`).matchAll(/docs\/maintaining\.md[^\s;)"]*#([\w-]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(anchors('claude-code-update'))].sort(), ['one-time-setup-of-the-update-workflow-repository-admin']);
  // Each workflow names a heading of docs/maintaining.md and its anchor; both must be in that file.
  const maintaining = read('docs/maintaining.md');
  const headings = [...maintaining.matchAll(/^#{1,6} (.+)$/gm)].map((m) => m[1]!);
  const anchorOf = (heading: string) => heading.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
  const named: [string, string, string][] = [
    ['claude-code-update', 'Claude Code updates', 'claude-code-updates'],
    ['pi-update', 'pi updates', 'pi-updates'],
    ['gentle-shell-update', 'Gentle Shell updates', 'gentle-shell-updates'],
  ];
  for (const [name, heading, anchor] of named) {
    assert.match(read(`.github/workflows/${name}.yml`), new RegExp(`"${heading}" in docs/maintaining\\.md \\(#${anchor}\\)`), name);
    assert.ok(headings.includes(heading), `${name} names "${heading}", and docs/maintaining.md has no heading with that text`);
    assert.equal(anchorOf(heading), anchor, `${name} links #${anchor}, which is not the anchor of "${heading}"`);
  }
  for (const name of ['claude-code-update', 'pi-update', 'gentle-shell-update']) {
    for (const anchor of anchors(name)) assert.ok(headings.some((h) => anchorOf(h) === anchor), `${name} links docs/maintaining.md#${anchor}, which no heading has`);
  }
  assert.match(read('test/gentle-shell/contract.test.ts'), /see "Gentle Shell updates" in docs\/maintaining\.md\)/);
  assert.ok(headings.includes('Gentle Shell updates'), 'the contract test names "Gentle Shell updates", and docs/maintaining.md has no such heading');
});

// ---- the tests really run on every system ----

test('the test script quotes its glob with double quotes, which cmd.exe (npm on Windows) and sh both take off; single quotes reach node as part of the pattern on Windows and no test runs', () => {
  const script: string = JSON.parse(read('package.json')).scripts.test;
  assert.equal(script, 'node --test --test-timeout=120000 "test/**/*.test.ts"');
  assert.doesNotMatch(script, /'/);
});

test('a test that hangs fails by name after 2 minutes, instead of the job being cancelled at its timeout with no log', () => {
  assert.match(JSON.parse(read('package.json')).scripts.test, /--test-timeout=120000 /);
});

test('every job that runs the suite pipes it through require-tests, in bash on every system, so a run in which no test ran fails', () => {
  for (const id of ['test', 'node-floor', 'smoke']) {
    const text = job(id);
    assert.match(text, /\n        shell: bash\n        run: npm (?:test|run smoke) \| node test\/fixtures\/require-tests\.mjs\n/, id);
  }
});

const REQUIRE_TESTS = fileURLToPath(new URL('./fixtures/require-tests.mjs', import.meta.url));
const through = (input: string) => spawnSync(process.execPath, [REQUIRE_TESTS], { input, encoding: 'utf8' });
const summary = (counts: Record<string, number>, mark = 'ℹ') => `${mark} suites 0\n${Object.entries(counts).map(([name, n]) => `${mark} ${name} ${n}`).join('\n')}\n${mark} duration_ms 12.5\n`;

test('require-tests passes a run that ran and passed through unchanged, in the spec summary of Node 24 and the TAP one of Node 22', () => {
  for (const mark of ['ℹ', '#']) {
    const output = `✔ a test (1ms)\n${summary({ tests: 3, pass: 2, fail: 0, cancelled: 0, skipped: 1, todo: 0 }, mark)}`;
    const result = through(output);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, output, ''], mark);
  }
});

test('require-tests fails a run in which no test ran, and says so, whatever the exit code of the runner was', () => {
  const result = through(summary({ tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /require-tests: no test ran \(the runner found no test file\)/);
  assert.match(result.stdout, /tests 0/, 'the output still goes through');
});

test('require-tests fails a run that printed no summary, one with failures or cancelled tests, and one in which nothing passed', () => {
  const cases: [string, RegExp][] = [
    ['✔ a test (1ms)\n', /printed no summary of tests, pass, fail, cancelled: the run did not finish/],
    ['', /printed no summary/],
    [summary({ tests: 3, pass: 2, fail: 1, cancelled: 0 }), /1 failed and 0 were cancelled/],
    [summary({ tests: 3, pass: 2, fail: 0, cancelled: 1 }), /0 failed and 1 were cancelled/],
    [summary({ tests: 2, pass: 0, fail: 0, cancelled: 0, skipped: 2 }), /no test passed/],
  ];
  for (const [input, expected] of cases) {
    const result = through(input);
    assert.equal(result.status, 1, input);
    assert.match(result.stderr, expected, input);
  }
});

test('the repository is checked out with LF line endings on every system, so the tests that compare text read what the workflows say', () => {
  const rules = read('.gitattributes').split('\n').filter((line) => line && !line.startsWith('#'));
  assert.deepEqual(rules, ['* text=auto eol=lf']);
});
