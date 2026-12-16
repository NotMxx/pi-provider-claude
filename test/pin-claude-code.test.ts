// The review guard of the pin script (scripts/pin-claude-code.ts): a pin whose CHANGELOG entry is missing, or mentions a term
// the provider depends on, is labelled for review by the claude-code-update workflow and not merged by itself. The decision
// is made here, in the script; the workflow only acts on it. (The rest of the script is tested in pin.test.ts.)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { changelogBetween, renderBody, reviewOf, run, SENSITIVE_TERMS, type Pin } from '../scripts/pin-claude-code.ts';
import { fakeClaudeSource, fakePackage } from './fixtures/tarball.ts';
import { scratch } from './fixtures/scratch.ts';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

/** A changelog with an entry for each of `entries` (newest first), each a list of lines. */
const changelog = (entries: Record<string, string[]>) =>
  `# Changelog\n\n${Object.entries(entries).map(([version, lines]) => `## ${version}\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`).join('\n')}`;

const WIRE = ['stream-json', 'control request', 'rate_limit_event', 'usage scope', 'unified window'];
// The flags the provider passes that are not terms, because they are in most changelog entries (see SENSITIVE_TERMS).
const UNLISTED_FLAGS = ['-p', '--verbose', '--model', '--resume'];

test('every flag the provider passes is a sensitive term, or one of the few that are in most entries', () => {
  const passed = new Set(['src/provider/claude-process.ts', 'src/web/run.ts'].flatMap((file) =>
    [...read(file).matchAll(/'(--?[a-zA-Z][A-Za-z0-9-]*)(?:=[^']*)?'/g)].map((m) => m[1]!)));
  const terms = new Set(SENSITIVE_TERMS.map(({ term }) => term));
  assert.ok(passed.size >= 20, 'the sources were read');
  assert.deepEqual([...passed].filter((flag) => !terms.has(flag) && !UNLISTED_FLAGS.includes(flag)), [], 'a flag the provider passes that the review gate does not know: add it to SENSITIVE_TERMS, or to UNLISTED_FLAGS here with the reason');
  assert.deepEqual(UNLISTED_FLAGS.filter((flag) => !passed.has(flag)), [], 'no longer passed: remove it');
  assert.deepEqual(SENSITIVE_TERMS.filter(({ term }) => term.startsWith('--') && !passed.has(term)).map(({ term }) => term), [], 'a flag term the provider no longer passes');
});

test('the wire terms are the stream-json protocol and the plan\'s rate-limit report; the other terms are what the provider depends on', () => {
  assert.deepEqual(SENSITIVE_TERMS.filter(({ wire }) => wire).map(({ term }) => term), WIRE);
  assert.deepEqual(SENSITIVE_TERMS.filter(({ wire, term }) => !wire && !term.startsWith('--')).map(({ term }) => term), ['rate limit', 'system prompt', 'idle compaction', 'CLAUDE_CONFIG_DIR']);
});

// What a changelog entry reads like (from the 2.1.34x entries): most bullets mention sessions, tools, MCP servers, permissions,
// usage limits, `claude -p` and `--resume`, and say they fixed, improved or added something. None of it is for a human to read first.
const ORDINARY = [
  'Added subscribing to events from MCP servers (opt-in beta on Pro, Max and Ultra). See https://code.claude.com/docs/en/mcp',
  'Added a sign-in prompt when an MCP server or a claude.ai connector asks for authentication during a tool call',
  'Fixed a resumed session sometimes running a command or edit again after Claude Code was killed or crashed in the middle of a reply',
  'Fixed Ctrl+C at an idle prompt stopping background agents for good: Claude can now resume them when you ask, also after `claude --resume`',
  'Fixed `--fork-session` copies working on the original session\'s `/goal` while the original is still open',
  'Fixed `-p` and SDK sessions losing a tool call when a `PreToolUse` hook deferred several in one response',
  'Fixed sandboxed Monitor tool commands always asking for permission when `sandbox.autoAllowBashIfSandboxed` is on',
  'Fixed `claude -p` on Google Cloud\'s Agent Platform ignoring `--settings \'{"fastMode":true}\'`',
  'Fixed the usage limit message repeating each time a background command woke Claude at the limit',
  'Fixed stream-json input: a user message whose `uuid` is null is handled as one without a uuid',
  'Fixed the system prompt keeping the earlier model\'s instructions when the model was changed after `/context`',
  'Improved cloud, `-p` and Agent SDK sessions: when a background command reaches its two-hour limit, Claude can now keep waiting',
  'Changed non-interactive (`-p`) mode to run fewer git commands before the first request',
  'Changed `claude rm` and the agents view to say a session is removed from the list, not deleted; `claude --resume` lists it',
  'Changed Agent SDK apps and Claude Code GitHub Actions: read-only Bash commands now need a `Bash` allow rule',
  'Deprecated fast mode for Opus 4.8; it will be removed on November 30, 2026',
  '[VSCode] Changed (breaking) the `--settings` panel and removed its stream-json log',
  'Self-hosted runner: Changed (breaking) a wrapper\'s `--system-prompt` or `--append-system-prompt` text to add to the server\'s prompt',
  'Windows: Changed (breaking) how `--settings` paths are read',
  'Remote Control: Changed the rate limit notice',
];

test('reviewOf asks for no review for what an ordinary entry says: fixes and improvements that mention the provider\'s parts, other surfaces, and unrelated changes', () => {
  assert.equal(reviewOf(changelog({ '2.1.348': ORDINARY, '2.1.346': ['Older'] }), '2.1.346', '2.1.348'), undefined);
  for (const line of ORDINARY) assert.equal(reviewOf(changelog({ '2.1.348': [line] }), '2.1.346', '2.1.348'), undefined, line);
});

test('reviewOf asks for a review for each wire term on any line that is not a fix (a field or message type added is a change too), in any case, and names it', () => {
  const sentences: Record<string, string> = {
    'stream-json': 'Added a `keep_alive` line to Stream-JSON output', 'control request': 'Added a new SDK control_request for plugins',
    rate_limit_event: 'Changed the `rate_limit_event` message to carry the reset', 'usage scope': 'Added `usageScopes` to what Claude Code reports',
    'unified window': 'Improved the unified windows it reports (anthropic-ratelimit-unified-5h-utilization)',
  };
  assert.deepEqual(Object.keys(sentences), WIRE);
  for (const [term, sentence] of Object.entries(sentences)) {
    assert.deepEqual(reviewOf(changelog({ '2.1.348': [sentence] }), '2.1.346', '2.1.348'), { reason: 'terms', terms: [term] }, sentence);
    assert.equal(reviewOf(changelog({ '2.1.348': [`Fixed ${sentence.replace(/^\w+ /, '')}`] }), '2.1.346', '2.1.348'), undefined, `a fix: ${sentence}`);
  }
});

test('reviewOf asks for a review for each other term on a line that changes, removes, deprecates or breaks it, and names it', () => {
  const things: Record<string, string> = {
    'rate limit': 'the rate limit notice', 'system prompt': 'the system prompt', 'idle compaction': 'idle compaction', CLAUDE_CONFIG_DIR: '`CLAUDE_CONFIG_DIR`',
    ...Object.fromEntries(SENSITIVE_TERMS.filter(({ term }) => term.startsWith('--')).map(({ term }) => [term, `\`${term}\``])),
  };
  assert.deepEqual(Object.keys(things), SENSITIVE_TERMS.filter(({ wire }) => !wire).map(({ term }) => term));
  for (const [term, thing] of Object.entries(things)) {
    for (const line of [`Changed ${thing} to work differently`, `Removed ${thing}`, `Deprecated ${thing}; it still applies`, `Renamed ${thing} to something else`,
      `Reverted ${thing} to the old way`, `Changed (breaking) ${thing}`, `Claude Code no longer reads ${thing}`, `Dropped ${thing}: it is removed`,
      `Linux: Changed ${thing}`, `Updated ${thing}, a breaking change`]) {
      assert.deepEqual(reviewOf(changelog({ '2.1.348': [line] }), '2.1.346', '2.1.348'), { reason: 'terms', terms: [term] }, line);
    }
    for (const line of [`Fixed ${thing} being ignored`, `Improved ${thing}`, `Added ${thing}`, `Fixed ${thing}: it was removed from the list`,
      `[VSCode] Changed ${thing}`, `Self-hosted runner: Changed (breaking) ${thing}`, `Windows: Changed ${thing}`, `Remote Control: Removed ${thing}`]) {
      assert.equal(reviewOf(changelog({ '2.1.348': [line] }), '2.1.346', '2.1.348'), undefined, line);
    }
  }
});

test('reviewOf matches whole words and flags, case-insensitively', () => {
  const hit = (line: string) => reviewOf(changelog({ '2.1.348': [line] }), '2.1.346', '2.1.348')?.terms;
  assert.deepEqual(hit('Changed `--TOOLS` handling'), ['--tools']);
  assert.deepEqual(hit('Changed STREAM_JSON output'), ['stream-json']);
  assert.deepEqual(hit('Changed the System-Prompt cache'), ['system prompt']);
  assert.deepEqual(hit('Changed rate-limits and idle_compaction'), ['rate limit', 'idle compaction']);
  assert.equal(hit('Changed `--toolsets`, `--tools-x` and `--no-tools`'), undefined, 'a flag is not found inside another');
  assert.equal(hit('Changed `--fork-session-id`, `--effortless` and `--thinking-mode`'), undefined);
  assert.equal(hit('Changed the upstream-json and restream_jsons formats; metasystem prompts'), undefined, 'a term is not found inside a word');
  assert.deepEqual(hit('Changed `--thinking=disabled`'), ['--thinking']);
  assert.deepEqual(hit('Changed `--thinking-display`'), ['--thinking-display']);
  // The label in front of a bullet is not mistaken for a verb: this is a fix, whatever its colon says.
  assert.equal(hit('Fixed stream-json input: a user message whose `uuid` is null is handled as one without a uuid'), undefined);
  assert.equal(hit('Fixed the system prompt: removed text no longer repeats'), undefined);
  assert.deepEqual(hit('Linux: Changed (breaking) `CLAUDE_CONFIG_DIR`'), ['CLAUDE_CONFIG_DIR']);
});

test('reviewOf lists every term that matched, once each, in the order of the list', () => {
  assert.deepEqual(reviewOf(changelog({ '2.1.348': ['Changed `--settings` and `--allowedTools`; Removed the system prompt', 'Added stream-json fields', 'Added stream-json fields again', 'Changed rate limits'] }), '2.1.346', '2.1.348'),
    { reason: 'terms', terms: ['stream-json', 'rate limit', 'system prompt', '--settings', '--allowedTools'] });
});

test('reviewOf reads the entries of the versions skipped, and no entry outside the pin\'s range', () => {
  const text = changelog({ '2.1.349': ['Removed `--settings`'], '2.1.348': ['Quiet fix'], '2.1.347': ['Changed `--tools` to take a list'], '2.1.346': ['Removed `--effort`'] });
  assert.deepEqual(reviewOf(text, '2.1.346', '2.1.348'), { reason: 'terms', terms: ['--tools'] }, 'a skipped version counts; the old pin and a newer one do not');
  assert.equal(reviewOf(text, '2.1.347', '2.1.348'), undefined);
});

test('reviewOf asks for a review when there is no entry for the new version, even if older ones are quiet, and still names what the older ones mention', () => {
  assert.deepEqual(reviewOf(changelog({ '2.1.346': ['Quiet'] }), '2.1.345', '2.1.347'), { reason: 'missing', terms: [] });
  assert.deepEqual(reviewOf(changelog({ '2.1.347': ['A quiet one'], '2.1.346': ['Removed `--tools`'] }), '2.1.345', '2.1.348'), { reason: 'missing', terms: ['--tools'] });
  assert.deepEqual(reviewOf('', '2.1.346', '2.1.347'), { reason: 'missing', terms: [] });
  assert.deepEqual(reviewOf('<html>not a changelog</html>', '2.1.346', '2.1.347'), { reason: 'missing', terms: [] });
  // The version is matched whole: an entry for 2.1.3480 or 2.1.34 is not one for 2.1.348.
  assert.equal(reviewOf(changelog({ '2.1.3480': ['Quiet'] }), '2.1.346', '2.1.348')?.reason, 'missing');
});

test('reviewOf asks for a review when the changelog could not be fetched', () => {
  assert.deepEqual(reviewOf(undefined, '2.1.346', '2.1.347'), { reason: 'unavailable', terms: [] });
});

test('reviewOf reads the whole entry: a term past what the pull request body shows still counts', () => {
  const lines = [...Array.from({ length: 2000 }, (_, i) => `Fixed a quiet thing number ${i}`), 'Removed `--tools` at the end'];
  const text = changelog({ '2.1.347': lines });
  assert.equal((changelogBetween(text, '2.1.346', '2.1.347', 1000) as { truncated: boolean }).truncated, true);
  assert.deepEqual(reviewOf(text, '2.1.346', '2.1.347'), { reason: 'terms', terms: ['--tools'] });
});

const PIN: Pin = {
  version: '2.1.400', date: '2027-01-02', source: 'the `stable` channel',
  platforms: {
    'linux-x64': { integrity: `sha512-${'A'.repeat(86)}==`, bytes: 160 * 1024 * 1024, unpacked: 300 * 1024 * 1024, sha256: 'a'.repeat(64) },
    'linux-arm64': { integrity: `sha512-${'B'.repeat(86)}==`, bytes: 170 * 1024 * 1024, unpacked: 320 * 1024 * 1024, sha256: 'b'.repeat(64) },
  },
};
const found = changelogBetween(changelog({ '2.1.348': ['Removed a flag'] }), '2.1.346', '2.1.348');

test('renderBody says a review is needed and why, and that auto-merge is off; without a review it says the pin merges itself', () => {
  const plain = renderBody({ from: '2.1.346', to: '2.1.348', pin: PIN, changelog: found });
  assert.match(plain, /it merges itself only when they all pass/);
  assert.doesNotMatch(plain, /human review|auto-merge/);
  const terms = renderBody({ from: '2.1.346', to: '2.1.348', pin: PIN, changelog: found, review: { reason: 'terms', terms: ['stream-json', '--tools'] } });
  assert.match(terms, /\*\*Needs a human review: auto-merge is not enabled on this pull request\.\*\* The changelog changes or mentions what the provider depends on: `stream-json`, `--tools`\./);
  assert.doesNotMatch(terms, /merges itself/);
  assert.ok(terms.indexOf('Needs a human review') < terms.indexOf('## Changelog'), 'before the changelog');
  const missing = renderBody({ from: '2.1.346', to: '2.1.348', pin: PIN, changelog: { status: 'none' }, review: { reason: 'missing', terms: [] } });
  assert.match(missing, /Needs a human review: auto-merge is not enabled[^\n]*The changelog has no entry for 2\.1\.348 yet\./);
  const unavailable = renderBody({ from: '2.1.346', to: '2.1.348', pin: PIN, changelog: { status: 'unavailable' }, review: { reason: 'unavailable', terms: [] } });
  assert.match(unavailable, /Needs a human review[^\n]*The changelog could not be fetched from anthropics\/claude-code, so what changed/);
  const both = renderBody({ from: '2.1.346', to: '2.1.348', pin: PIN, changelog: { status: 'none' }, review: { reason: 'missing', terms: ['--tools'] } });
  assert.match(both, /has no entry for 2\.1\.348 yet\. Entries before it mention: `--tools`\./);
});

/** A throwaway signing key and a detached signature maker (gpg runs for real, as in pin.test.ts). */
function signer() {
  const home = scratch('ppc-pinr-sign-');
  const env = { ...process.env, GNUPGHOME: home };
  execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', 'Pin Test <pin@example.invalid>', 'ed25519', 'sign', 'never'], { env, stdio: 'ignore' });
  const fingerprint = execFileSync('gpg', ['--batch', '--with-colons', '--list-keys'], { env, encoding: 'utf8' }).split('\n').find((l) => l.startsWith('fpr:'))!.split(':')[9]!;
  const keyFile = join(home, 'key.asc');
  writeFileSync(keyFile, execFileSync('gpg', ['--batch', '--armor', '--export', fingerprint], { env }));
  const sign = (data: Buffer) => {
    writeFileSync(join(home, 'data'), data);
    execFileSync('gpg', ['--batch', '--yes', '--detach-sign', '--output', join(home, 'data.sig'), join(home, 'data')], { env, stdio: 'ignore' });
    return readFileSync(join(home, 'data.sig'));
  };
  return { fingerprint, keyFile, sign };
}

/** The command with a body file, end to end against a local server for the release host, npm and the changelog (`undefined`: 404). */
async function pinRun(changelogText: string | undefined, args: (dir: string) => string[] = (d) => ['99.0.0', '--body-file', join(d, 'body.md')]) {
  const version = '99.0.0';
  const s = signer();
  const binary = Buffer.from(fakeClaudeSource(version));
  const checksum = createHash('sha256').update(binary).digest('hex');
  const platforms = ['linux-x64', 'linux-arm64'];
  const packed = fakePackage({ version });
  const data = Buffer.from(JSON.stringify({ version, platforms: Object.fromEntries(platforms.map((p) => [p, { checksum, size: binary.length }])) }));
  let base = '';
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    const send = (status: number, body: string | Buffer) => { res.statusCode = status; res.end(body); };
    if (url === `/releases/${version}/manifest.json`) return send(200, data);
    if (url === `/releases/${version}/manifest.json.sig`) return send(200, s.sign(data));
    if (url === '/changelog.md') return changelogText === undefined ? send(404, 'not found') : send(200, changelogText);
    for (const platform of platforms) {
      const name = `/registry/@anthropic-ai/claude-code-${platform}`;
      if (url === `${name}/${version}`) return send(200, JSON.stringify({ dist: { tarball: `${base}${name}/-/claude-code-${platform}-${version}.tgz`, integrity: packed.integrity, unpackedSize: 5000 } }));
      if (url === `${name}/-/claude-code-${platform}-${version}.tgz`) return send(200, packed.tgz);
    }
    return send(404, 'not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const dir = scratch('ppc-pinr-run-');
    mkdirSync(join(dir, 'src'));
    for (const file of ['src/env.ts', 'src/binary.ts', 'README.md']) writeFileSync(join(dir, file), read(file));
    const sources = { releases: `${base}/releases`, registry: `${base}/registry`, changelog: `${base}/changelog.md`, keyFile: s.keyFile, fingerprint: s.fingerprint, root: dir };
    const result = await run(args(dir), sources);
    return { result, body: () => readFileSync(join(dir, 'body.md'), 'utf8') };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const from = /CLAUDE_CODE_VERSION = '([^']*)'/.exec(read('src/env.ts'))![1]!;

test('the command reports a review, and writes why in the body, when the changelog mentions a sensitive term', async () => {
  const { result, body } = await pinRun(changelog({ '99.0.0': ['Changed how `--fork-session` copies a session', 'Fixed a resumed session', 'Added stream-json fields'], '2.0.0': ['Old'] }));
  assert.deepEqual(result, { from, to: '99.0.0', changed: true, review: { reason: 'terms', terms: ['stream-json', '--fork-session'] } });
  assert.match(body(), /Needs a human review: auto-merge is not enabled[^\n]*The changelog changes or mentions what the provider depends on: `stream-json`, `--fork-session`\./);
  assert.match(body(), /Changed how `--fork-session` copies a session/, 'the changelog is still in the body');
});

test('the command reports a review when the changelog has no entry for the new version, or cannot be fetched, and the pin still lands', async () => {
  const missing = await pinRun(changelog({ '2.0.0': ['Old'] }));
  assert.deepEqual(missing.result, { from, to: '99.0.0', changed: true, review: { reason: 'missing', terms: [] } });
  assert.match(missing.body(), /Needs a human review[^\n]*The changelog has no entry for 99\.0\.0 yet\./);
  const unavailable = await pinRun(undefined);
  assert.deepEqual(unavailable.result, { from, to: '99.0.0', changed: true, review: { reason: 'unavailable', terms: [] } });
  assert.match(unavailable.body(), /Needs a human review[^\n]*could not be fetched/);
});

test('the command reports no review for a quiet entry, and the body keeps saying the pin merges itself', async () => {
  const { result, body } = await pinRun(changelog({ '99.0.0': ORDINARY, '2.0.0': ['Old'] }));
  assert.deepEqual(result, { from, to: '99.0.0', changed: true });
  assert.ok(!('review' in result));
  assert.match(body(), /it merges itself only when they all pass/);
  assert.doesNotMatch(body(), /human review/);
});

test('without a body file the changelog is not read, so the command makes no review decision', async () => {
  const { result } = await pinRun(changelog({ '99.0.0': ['Removed a flag'] }), () => ['99.0.0']);
  assert.deepEqual(result, { from, to: '99.0.0', changed: true });
});

// The decision lives in the script; the workflow only acts on it. It must read the script's `review`, label the pull
// request and keep auto-merge off for it, and turn auto-merge on only without one.
const workflow = read('.github/workflows/claude-code-update.yml');

test('the workflow takes the review decision from the pin script, labels the pull request, and merges by itself only without one', () => {
  assert.match(workflow, /review: \$\{\{ steps\.pin\.outputs\.review \}\}/, 'the job passes the decision on');
  assert.match(workflow, /echo "review=\$\(node -p "JSON\.parse\(process\.argv\[1\]\)\.review \? 'true' : 'false'" "\$result"\)" >> "\$GITHUB_OUTPUT"/, 'read from the script\'s own output');
  const merge = workflow.split('\n').flatMap((line, i, lines) => (/^\s*gh pr merge .*--auto/.test(line) ? [{ line, before: lines.slice(Math.max(0, i - 4), i).join('\n') }] : []));
  assert.equal(merge.length, 1, 'one place turns auto-merge on');
  assert.match(merge[0]!.before, /if \[ "\$REVIEW" != true \]; then/, 'only without a review');
  assert.match(workflow, /gh pr merge "\$branch" --disable-auto/, 'a review turns auto-merge off on a pull request that had it');
  assert.match(workflow, /gh pr edit "\$branch" --add-label "\$LABEL"/, 'a review labels the pull request');
  assert.match(workflow, /gh pr edit "\$branch" --remove-label "\$LABEL"/, 'a pull request that no longer needs one loses the label');
  assert.match(workflow, /REVIEW: \$\{\{ steps\.pin\.outputs\.review \}\}/);
});
