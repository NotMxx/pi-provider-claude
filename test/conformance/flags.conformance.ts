// The command-line flags the extension passes to Claude Code (src/provider/claude-process.ts for a conversation's
// process, src/web/run.ts for the web tools), checked on the real binary of the pin: each one must still be known to
// it. Some are hidden (`--resume-session-at`, `--system-prompt-snapshot`) and absent from `--help`, so nothing here
// reads the help: Claude Code's option parser rejects an unknown option before it does anything else ("error: unknown
// option '--x'", exit 1), so a flag is accepted when running with it ends in anything but that error. The run has no
// prompt, so Claude Code stops right after parsing, with no request, no network and no account.
//
// FLAGS is the list to keep: a flag the source passes that is not here fails the first test (add it here with a value
// that parses), and one here that the source no longer passes fails it too, so the list never outlives the code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { claudeEnv } from '../../src/env.ts';
import { fakeInstall, pinnedBinary, sealNetwork } from './claude.ts';

/** Every flag the provider passes, as the source writes it (`--thinking=disabled` is `--thinking`), as an argument list that parses (the flag first). */
const FLAGS: Record<string, string[]> = {
  '-p': ['-p'],
  '--input-format': ['--input-format', 'stream-json'],
  '--output-format': ['--output-format', 'stream-json'],
  '--verbose': ['--verbose'],
  '--include-partial-messages': ['--include-partial-messages'],
  '--tools': ['--tools', ''],
  '--setting-sources': ['--setting-sources', ''],
  '--settings': ['--settings', '{"idleCompaction":false}'],
  '--strict-mcp-config': ['--strict-mcp-config'],
  '--disable-slash-commands': ['--disable-slash-commands'],
  '--no-chrome': ['--no-chrome'],
  '--mcp-config': ['--mcp-config', '{"mcpServers":{"pi":{"type":"sdk","name":"pi"}}}'],
  '--allowedTools': ['--allowedTools', 'mcp__pi'],
  '--model': ['--model', 'claude-sonnet-5-5'],
  '--system-prompt-snapshot': ['--system-prompt-snapshot', 'off'],
  '--effort': ['--effort', 'low'],
  '--thinking-display': ['--thinking-display', 'summarized'],
  '--thinking': ['--thinking=disabled'],
  '--resume': ['--resume', '00000000-0000-4000-8000-000000000003'],
  '--fork-session': ['--fork-session'],
  // The provider passes it with --resume; here the option only has to be known, which is decided before it is required.
  '--resume-session-at': ['--resume-session-at', '00000000-0000-4000-8000-000000000004'],
  '--session-id': ['--session-id', '00000000-0000-4000-8000-000000000005'],
  '--no-session-persistence': ['--no-session-persistence'],
  '--system-prompt': ['--system-prompt', 'conformance'],
};

const SOURCES = ['src/provider/claude-process.ts', 'src/web/run.ts'];
const ROOT = join(import.meta.dirname, '..', '..');

/** The flags a source file passes: its string literals that are an option (`-p`, `--model`, `--thinking=disabled`). */
function passed(file: string): string[] {
  return [...readFileSync(join(ROOT, file), 'utf8').matchAll(/'(--?[a-zA-Z][A-Za-z0-9-]*)(?:=[^']*)?'/g)].map((m) => m[1]!);
}

test('the flags the provider passes are the flags this list has', () => {
  const found = new Set(SOURCES.flatMap(passed));
  assert.ok(found.size >= 20, `read only ${found.size} flags from the sources: the reading of them is broken`);
  assert.deepEqual([...found].filter((flag) => !(flag in FLAGS)), [], 'passed by the provider, missing from FLAGS in this test: add them, and check the pinned binary accepts them');
  assert.deepEqual(Object.keys(FLAGS).filter((flag) => !found.has(flag)), [], 'in FLAGS, no longer passed by the provider: remove them');
});

let binary: string;
let root: string | undefined;
let cwd: string | undefined;
let env: Record<string, string>;

before(async () => {
  binary = await pinnedBinary();
  sealNetwork();
  const made = fakeInstall(binary, 'http://127.0.0.1:9');
  root = made.root;
  cwd = mkdtempSync(join(tmpdir(), 'ppc-flags-'));
  env = claudeEnv(made.paths);
});
after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

/** Runs the binary with `args` and no input; it never gets to a request, so it ends within moments. */
function run(args: string[]) {
  const r = spawnSync(binary, args, { cwd, env, input: '', encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

test('the binary rejects an option it does not know, which is what the checks below rely on', () => {
  const r = run(['-p', '--no-such-option-conformance']);
  assert.equal(r.status, 1);
  assert.match(r.output, /unknown option '--no-such-option-conformance'/i);
});

for (const [flag, args] of Object.entries(FLAGS)) {
  test(`the binary still knows ${flag}`, () => {
    // `-p` starts every run; each other flag is tried with it, in the form the provider passes it.
    const r = run(flag === '-p' ? args : ['-p', ...args]);
    assert.notEqual(r.status, null, 'the binary did not end in time or did not start');
    assert.doesNotMatch(r.output, /unknown (option|argument)/i, `Claude Code does not recognize ${flag} any more: ${r.output.trim().slice(0, 300)}`);
  });
}
