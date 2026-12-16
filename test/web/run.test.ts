// The one-shot Claude Code runner behind the web tools, on a stand-in binary (test/fixtures/fake-claude-run.mjs).
// Ported from sottile-plugin-claude, plus the usage-credit guard this extension owes every request.
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after } from 'node:test';
import { scriptTest as test } from '../fixtures/platform.ts';
import { dataPaths, SWITCHES } from '../../src/env.ts';
import { claudeRunner, ClaudeRunError } from '../../src/web/run.ts';
import { scratch } from '../fixtures/scratch.ts';

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude-run.mjs');

const saved = { key: process.env.ANTHROPIC_API_KEY, marker: process.env.SPC_TEST_MARKER };
after(() => {
  for (const [name, value] of [['ANTHROPIC_API_KEY', saved.key], ['SPC_TEST_MARKER', saved.marker]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

/** A runner on a copy of the stand-in in its own scratch folder, which is also the plugin's data folder. */
async function fakeClaude(mode: string) {
  const dir = scratch('ppc-run-');
  const binary = join(dir, 'claude.mjs');
  await copyFile(FIXTURE, binary);
  await chmod(binary, 0o755);
  await writeFile(join(dir, 'mode'), mode);
  process.env.ANTHROPIC_API_KEY = 'sk-not-to-be-passed';
  process.env.SPC_TEST_MARKER = 'not passed';
  const paths = dataPaths(join(dir, 'data'));
  return { run: claudeRunner(paths, async () => binary), paths, dir, read: async () => JSON.parse(await readFile(join(dir, 'record.json'), 'utf8')) };
}

const kind = (k: string, message?: RegExp) => (e: unknown) => e instanceof ClaudeRunError && e.kind === k && (!message || message.test(e.message));
const leftIn = async (folder: string) => { try { return await readdir(folder); } catch { return []; } };

test('Claude Code runs with only the tools named, the plugin\'s config folder, no API key, the prompt on stdin, in a folder under tmpDir removed afterwards', async () => {
  const fake = await fakeClaude('ok');
  const answer = await fake.run({ prompt: 'the prompt', system: 'the system', model: 'claude-haiku-5-5', tools: 'WebFetch' });
  assert.equal(answer, 'the answer');
  const seen = await fake.read();
  const arg = (name: string) => seen.argv[seen.argv.indexOf(name) + 1];
  assert.equal(arg('--output-format'), 'stream-json');
  assert.equal(arg('--tools'), 'WebFetch');
  assert.equal(arg('--allowedTools'), 'WebFetch');
  assert.equal(arg('--model'), 'claude-haiku-5-5');
  assert.equal(arg('--system-prompt'), 'the system');
  assert.equal(arg('--setting-sources'), '');
  for (const flag of ['-p', '--verbose', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--no-chrome']) {
    assert.ok(seen.argv.includes(flag), flag);
  }
  assert.equal(seen.input, 'the prompt');
  assert.equal(seen.env.CLAUDE_CONFIG_DIR, fake.paths.configDir);
  for (const [key, value] of Object.entries(SWITCHES)) assert.equal(seen.env[key], value, key);
  assert.equal(seen.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(seen.env.SPC_TEST_MARKER, undefined, 'only an allow-list of the environment is passed');
  assert.ok(seen.cwd.startsWith(`${fake.paths.tmpDir}/`), `ran in ${seen.cwd}`);
  assert.deepEqual(await leftIn(fake.paths.tmpDir), [], 'the working folder is removed');
});

test('a run that must use a tool is refused when it answered without it', async () => {
  await assert.rejects((await fakeClaude('ok')).run({ prompt: 'p', system: 's', model: 'm', tools: 'WebSearch', requireTool: 'WebSearch' }),
    { name: 'ClaudeRunError', message: 'Claude Code answered without using WebSearch' });
  assert.equal(await (await fakeClaude('searched')).run({ prompt: 'p', system: 's', model: 'm', tools: 'WebSearch', requireTool: 'WebSearch' }), 'found');
});

test('no tools means an empty tool list and no allowed tools', async () => {
  const fake = await fakeClaude('ok');
  await fake.run({ prompt: 'p', system: 's', model: 'm' });
  const seen = await fake.read();
  assert.equal(seen.argv[seen.argv.indexOf('--tools') + 1], '');
  assert.ok(!seen.argv.includes('--allowedTools'));
});

test('a usage limit, an error result, a crash, the time cap, too much output and a cancel are errors of their kind, and the folder goes', async () => {
  const run = { prompt: 'p', system: 's', model: 'm' };
  const cases: [string, object, (e: unknown) => boolean][] = [
    ['limit', {}, kind('limit')],
    ['partial-limit', {}, kind('limit', /exited with 1/)],
    ['error', {}, kind('failed', /error_during_execution/)],
    ['crash', {}, kind('failed', /exited with 3/)],
    ['hang', { timeoutMs: 300 }, kind('failed', /took too long/)],
    ['flood', { timeoutMs: 20_000 }, kind('failed', /wrote too much/)],
  ];
  for (const [mode, extra, check] of cases) {
    const fake = await fakeClaude(mode);
    await assert.rejects(fake.run({ ...run, ...extra }), check, mode);
    assert.deepEqual(await leftIn(fake.paths.tmpDir), [], `${mode}: the working folder is removed`);
  }
  const controller = new AbortController();
  const pending = (await fakeClaude('hang')).run({ ...run, signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(pending, kind('failed', /cancelled/));
});

test('the time cap ends the run even when a helper of Claude Code holds its output open, and the helper is stopped too', async () => {
  const fake = await fakeClaude('helper');
  const started = Date.now();
  await assert.rejects(fake.run({ prompt: 'p', system: 's', model: 'm', timeoutMs: 500 }), ClaudeRunError);
  assert.ok(Date.now() - started < 5000);
  const pid = Number(await readFile(join(fake.dir, 'helper.pid'), 'utf8'));
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('a binary that cannot be had or started is a failure, not a crash', async () => {
  const fake = await fakeClaude('ok');
  const missing = claudeRunner(fake.paths, async () => { throw new Error('download failed'); });
  await assert.rejects(missing({ prompt: 'p', system: 's', model: 'm' }), kind('unavailable', /Claude Code is not available \(download failed\)/));
  const absent = claudeRunner(fake.paths, async () => join(fake.dir, 'nothing-here'));
  await assert.rejects(absent({ prompt: 'p', system: 's', model: 'm' }), kind('unavailable', /could not start \(ENOENT\)/));
  assert.deepEqual(await leftIn(fake.paths.tmpDir), []);
});

test('a request billed to Extra Usage asks the guard once, while Claude Code keeps going; a yes gives the answer', async () => {
  const fake = await fakeClaude('billed');
  let asked = 0;
  const answer = await fake.run({ prompt: 'p', system: 's', model: 'm', onBilled: async () => { asked++; await new Promise((r) => setTimeout(r, 400)); } });
  assert.equal(answer, 'the answer', 'the run waits for the guard even when Claude Code finished first');
  assert.equal(asked, 1);
});

test('a guard that refuses Extra Usage stops the run at once as a billing error, and the folder goes', async () => {
  const fake = await fakeClaude('billed-hang');
  const started = Date.now();
  await assert.rejects(fake.run({ prompt: 'p', system: 's', model: 'm', timeoutMs: 20_000, onBilled: async () => { throw new Error('Claude Code billing: no'); } }),
    kind('billing', /^Claude Code billing: no$/));
  assert.ok(Date.now() - started < 5000, 'stopped without waiting for the time cap');
  assert.deepEqual(await leftIn(fake.paths.tmpDir), []);
});

test('a request on the plan never asks the guard', async () => {
  let asked = 0;
  assert.equal(await (await fakeClaude('plan')).run({ prompt: 'p', system: 's', model: 'm', onBilled: async () => { asked++; } }), 'the answer');
  assert.equal(asked, 0);
});

test('the plan limit names its window and says "usage limit"; Anthropic refusing Extra Usage is a billing error', async () => {
  await assert.rejects((await fakeClaude('rejected')).run({ prompt: 'p', system: 's', model: 'm' }),
    kind('limit', /^Claude subscription usage limit reached \(5-hour window\)\.$/));
  await assert.rejects((await fakeClaude('classified')).run({ prompt: 'p', system: 's', model: 'm' }),
    kind('billing', /^Claude Code billing: Anthropic classified this request as Extra Usage/));
});

test('a Claude Code that exits while the guard decides still ends with the guard\'s refusal', async () => {
  const fake = await fakeClaude('billed-crash');
  await assert.rejects(fake.run({ prompt: 'p', system: 's', model: 'm', onBilled: async () => { await new Promise((r) => setTimeout(r, 300)); throw new Error('Claude Code billing: no'); } }),
    kind('billing', /^Claude Code billing: no$/));
  assert.deepEqual(await leftIn(fake.paths.tmpDir), []);
});

test('the run reports the tokens of its result to onUsage, in pi\'s shape, at no cost (a subscription)', async () => {
  const seen: unknown[] = [];
  assert.equal(await (await fakeClaude('fetched')).run({ prompt: 'p', system: 's', model: 'm', tools: 'WebFetch', onUsage: (u) => seen.push(u) }), 'the page text');
  assert.deepEqual(seen, [{ input: 100, output: 20, cacheRead: 5, cacheWrite: 7, totalTokens: 132, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }]);
  const none: unknown[] = [];
  await (await fakeClaude('ok')).run({ prompt: 'p', system: 's', model: 'm', onUsage: (u) => none.push(u) });
  assert.deepEqual(none, [], 'a result without usage reports nothing');
});

test('the run reports the 1-hour part of the cache write when Claude Code splits it, so a price counts it at the 1-hour rate', async () => {
  const seen: unknown[] = [];
  await (await fakeClaude('fetched-1h')).run({ prompt: 'p', system: 's', model: 'm', tools: 'WebFetch', onUsage: (u) => seen.push(u) });
  assert.deepEqual(seen, [{ input: 100, output: 20, cacheRead: 5, cacheWrite: 7, cacheWrite1h: 4, totalTokens: 132, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }]);
});

test('a run removes the account email from Claude Code\'s config with its context off, and leaves it with it on', async () => {
  for (const claudeCodeContext of [false, true]) {
    const dir = scratch('ppc-run-');
    const binary = join(dir, 'claude.mjs');
    await copyFile(FIXTURE, binary);
    await chmod(binary, 0o755);
    await writeFile(join(dir, 'mode'), 'ok');
    const paths = dataPaths(join(dir, 'data'));
    await mkdir(paths.configDir, { recursive: true });
    const config = join(paths.configDir, '.claude.json');
    await writeFile(config, JSON.stringify({ oauthAccount: { accountUuid: 'a', emailAddress: 'owner@example.invalid' } }));
    await claudeRunner(paths, async () => binary, () => claudeCodeContext)({ prompt: 'p', system: 's', model: 'claude-haiku-5-5', tools: 'WebFetch' });
    const account = JSON.parse(await readFile(config, 'utf8')).oauthAccount;
    assert.equal('emailAddress' in account, claudeCodeContext, `context ${claudeCodeContext ? 'on' : 'off'}`);
  }
});

test('S2: the listener of a run\'s rate-limit reports is told the model the run used', async () => {
  const dir = scratch('ppc-run-');
  const binary = join(dir, 'claude.mjs');
  await copyFile(FIXTURE, binary);
  await chmod(binary, 0o755);
  await writeFile(join(dir, 'mode'), 'usage-scopes');
  const seen: [unknown, string | undefined][] = [];
  const run = claudeRunner(dataPaths(join(dir, 'data')), async () => binary, () => false, (info, model) => seen.push([info.usageScopes, model]));
  assert.equal(await run({ prompt: 'p', system: 's', model: 'claude-haiku-5-5', tools: 'WebFetch' }), 'the answer');
  assert.deepEqual(seen, [[{ others: { '264d05e766ec': { utilization: 0.6, resets_at: 1797494400, at_limit: false } } }, 'claude-haiku-5-5']]);
});

// ---- Windows: no console window, no process group to signal ----

test('on Windows a web run is hidden and not detached (a detached console program gets a window), and a finished run ends the tree with taskkill', async () => {
  const dir = scratch('ppc-run-');
  const calls: { file: string; args: string[]; options: any }[] = [];
  const children: any[] = [];
  const spawn = ((file: string, args: string[], options: any) => {
    calls.push({ file, args, options });
    const child = Object.assign(new EventEmitter(), { pid: 4321, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { return true; } });
    children.push(child);
    return child;
  }) as any;
  const run = claudeRunner(dataPaths(join(dir, 'data')), async () => 'C:\\claude.exe', () => false, undefined, { platform: 'win32', spawn });
  const answer = run({ prompt: 'p', system: 's', model: 'claude-haiku-5-5' });
  for (let i = 0; i < 100 && !calls.length; i++) await new Promise((r) => setTimeout(r, 10));
  children[0].stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'the answer' })}\n`);
  children[0].emit('close', 0);
  assert.equal(await answer, 'the answer');
  assert.deepEqual([calls[0]!.file, calls[0]!.options.windowsHide, calls[0]!.options.detached], ['C:\\claude.exe', true, undefined]);
  assert.deepEqual(calls.slice(1).map((c) => [c.file, c.args]), [['taskkill', ['/pid', '4321', '/T', '/F']]]);
});

test('elsewhere a web run leads its own process group, so its end also ends what Claude Code started', async () => {
  const fake = await fakeClaude('ok');
  const seen: any[] = [];
  const run = claudeRunner(fake.paths, async () => join(fake.dir, 'claude.mjs'), () => false, undefined, { platform: 'linux', spawn: ((file: string, args: string[], options: any) => { seen.push(options); return realSpawn(file, args, options); }) as any });
  assert.equal(await run({ prompt: 'p', system: 's', model: 'm' }), 'the answer');
  assert.deepEqual([seen[0].detached, seen[0].windowsHide], [true, true]);
});
