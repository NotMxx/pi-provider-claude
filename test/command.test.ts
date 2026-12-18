// The commands against the fake binary; nothing signs in or downloads the real Claude Code.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { join, win32 } from 'node:path';
import { PassThrough } from 'node:stream';
import { NOT_MAC, scriptTest as test } from './fixtures/platform.ts';
import { test as nodeTest } from 'node:test';
import { binaryPath, DownloadDeclined, ensureBinary, experimentalNote } from '../src/binary.ts';
import { installSource } from '../src/channel.ts';
import { COMMANDS, printable, runCommand, SIGN_IN_AGAIN } from '../src/command.ts';
import { CLAUDE_CODE_VERSION, dataPaths, type DataPaths } from '../src/env.ts';
import { loggedOutSince } from '../src/provider/context.ts';
import { readClaudeSettings } from '../src/settings.ts';
import { openTrace, traceFileName } from '../src/trace.ts';
import { fakeClaudeSource, fakePackage, fakeWindowsSource } from './fixtures/tarball.ts';
import { scratch as tempDir } from './fixtures/scratch.ts';
import { escapeRegExp } from './fixtures/regexp.ts';

// No control or invisible characters but new lines and tabs, at most 8000 characters.
const UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/;

function scratch() {
  return dataPaths(tempDir('ppc-command-'));
}

function placeBinary(paths: DataPaths) {
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(binaryPath(paths), fakeClaudeSource(), { mode: 0o700 });
}

function signIn(paths: DataPaths) {
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a' } }));
}

/**
 * An owner that answers questions, confirmations and menus from lists and records everything. A menu answer is the
 * index of the option chosen, or null for a cancel.
 */
function fakeOwner(answers: (string | null)[] = [], confirms: boolean[] = [], choices: (number | null)[] = []) {
  const printed: string[] = [];
  const asked: string[] = [];
  const confirmed: string[] = [];
  const menus: [string, string[]][] = [];
  return {
    printed,
    asked,
    confirmed,
    menus,
    async choose(title: string, options: string[]) {
      menus.push([title, options]);
      const index = choices.shift();
      return index === undefined || index === null ? null : options[index]!;
    },
    async print(text: string) {
      assert.ok(text.length <= 8000, 'print text too long');
      assert.doesNotMatch(text.replace(/\n/g, ''), UNSAFE);
      printed.push(text);
    },
    async ask(question: string) {
      assert.ok(question.length <= 200 && !question.includes('\n'));
      asked.push(question);
      return answers.shift() ?? null;
    },
    async confirm(question: string) {
      confirmed.push(question);
      return confirms.shift() ?? false;
    },
  };
}

/** Deps that place the fake binary instead of downloading, and record every process started. */
function fakeDeps(env: Record<string, string> = {}) {
  const spawned: { command: string; args: readonly string[]; options: any }[] = [];
  return {
    spawned,
    deps: {
      ensureBinary: (async (p: DataPaths, options?: { say?: (t: string) => void; confirm?: (q: string) => Promise<boolean> }) => {
        if (options?.confirm && !(await options.confirm('Download it now? (y/n)'))) throw new DownloadDeclined();
        options?.say?.(`Downloading Claude Code ${CLAUDE_CODE_VERSION} (linux-x64)…`);
        placeBinary(p);
        return binaryPath(p);
      }) as any,
      spawn: ((command: string, args: readonly string[], options: any) => {
        spawned.push({ command, args, options });
        return spawn(command, args, { ...options, env: { ...options.env, ...env } });
      }) as any,
      // What the tests that use these deps say is what Linux and Windows say; macOS differs (see the macOS tests below).
      platform: NOT_MAC,
    },
  };
}

test('login asks before the download, forwards the sign-in with its URL, asks for the code and returns its exit code', async () => {
  const paths = scratch();
  const owner = fakeOwner(['good-code'], [true]);
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-login', '', owner, paths, fake.deps), 0);
  assert.deepEqual(owner.confirmed, ['Download it now? (y/n)']);
  assert.deepEqual(owner.asked, ['Paste the code from the browser:']);
  assert.deepEqual(owner.printed, [
    `Downloading Claude Code ${CLAUDE_CODE_VERSION} (linux-x64)…`,
    'Opening browser to sign in',
    "If the browser didn't open, visit: https://claude.ai/oauth/authorize?code=true",
    'Login successful.',
  ]);
  assert.equal(fake.spawned.length, 1);
  const [call] = fake.spawned;
  assert.equal(call!.command, binaryPath(paths));
  assert.deepEqual(call!.args, ['auth', 'login']);
  assert.equal(call!.options.stdio, 'pipe');
  assert.equal(call!.options.env.CLAUDE_CONFIG_DIR, paths.configDir);
  assert.equal(statSync(paths.configDir).mode & 0o777, 0o700);
  assert.ok(existsSync(join(paths.configDir, '.credentials.json')));
});

test('login when already signed in downloads the pin and keeps the sign-in, without running the sign-in again', async () => {
  const paths = scratch();
  signIn(paths);
  const owner = fakeOwner([], [true, false]);
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-login', '', owner, paths, fake.deps), 0);
  assert.deepEqual(fake.spawned, [], 'no sign-in ran');
  assert.deepEqual(owner.asked, []);
  assert.deepEqual(owner.confirmed, ['Download it now? (y/n)', SIGN_IN_AGAIN]);
  assert.deepEqual(owner.printed, [
    `Downloading Claude Code ${CLAUDE_CODE_VERSION} (linux-x64)…`,
    'You are signed in to your Claude subscription; the sign-in is kept. To sign in with another account, run /claude-logout first.',
  ]);
  assert.ok(existsSync(binaryPath(paths)));
});

test('login when signed in signs in again if the owner says so (a sign-in Anthropic revoked looks the same here)', async () => {
  const paths = scratch();
  signIn(paths);
  const owner = fakeOwner(['good-code'], [true, true]);
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-login', '', owner, paths, fake.deps), 0);
  assert.deepEqual(owner.confirmed, ['Download it now? (y/n)', SIGN_IN_AGAIN]);
  assert.deepEqual(fake.spawned.map((c) => c.args), [['auth', 'login']]);
});

test('login with a sign-in that has expired signs in again without asking', async () => {
  const paths = scratch();
  mkdirSync(paths.configDir, { recursive: true });
  const past = Date.now() - 1000;
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: past, refreshTokenExpiresAt: past } }));
  const owner = fakeOwner(['good-code'], [true]);
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-login', '', owner, paths, fake.deps), 0);
  assert.deepEqual(owner.confirmed, ['Download it now? (y/n)'], 'no question about signing in again');
  assert.deepEqual(fake.spawned.map((c) => c.args), [['auth', 'login']]);
});

test('status names the previous Claude Code that turns use until the pin is downloaded', async () => {
  const paths = scratch();
  signIn(paths);
  mkdirSync(join(paths.binDir, '2.1.300'), { recursive: true });
  writeFileSync(join(paths.binDir, '2.1.300', 'claude'), fakeClaudeSource('2.1.300'), { mode: 0o700 });
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-status', '', owner, paths, { platform: NOT_MAC }), 0);
  assert.match(owner.printed[0]!, new RegExp(`^Claude Code ${escapeRegExp(CLAUDE_CODE_VERSION)}: not downloaded yet; turns use 2\\.1\\.300 until /claude-login downloads it\n`));
});

test('status shows where the plugin was installed from, before the data folder', async () => {
  const root = join(tempDir('ppc-command-'), 'node_modules', 'pi-provider-claude');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pi-provider-claude', version: '9.8.7-rc.6' }));
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-status', '', owner, scratch(), { platform: NOT_MAC, packageRoot: root }), 0);
  assert.match(owner.printed[0]!, /\nPlugin: pi-provider-claude 9\.8\.7-rc\.6 from npm \(releases\)\nData: /);
});

test('login asks before downloading Claude Code with its size, and a no cancels it with nothing downloaded', async () => {
  const paths = scratch();
  const owner = fakeOwner([], [false]);
  const fake = fakeDeps();
  const pkg = fakePackage();
  const fetched: string[] = [];
  fake.deps.ensureBinary = ((p: DataPaths, options: object) => ensureBinary(p, {
    ...options, platform: 'linux-x64', pinned: { 'linux-x64': { integrity: pkg.integrity, bytes: 132_803_556, unpacked: 293_777_338 } },
    fetch: (async (url: string | URL) => { fetched.push(String(url)); return new Response(new Uint8Array(pkg.tgz)); }) as typeof fetch,
  })) as any;
  assert.equal(await runCommand('claude-login', '', owner, paths, fake.deps), 1);
  assert.deepEqual(owner.confirmed, [`Claude Code ${CLAUDE_CODE_VERSION} needs a one-time download of about 127 MB (280 MB on disk). Download it now? (y/n)`]);
  assert.deepEqual(owner.printed, ['Sign-in cancelled; nothing was downloaded.']);
  assert.deepEqual(fetched, []);
  assert.equal(existsSync(binaryPath(paths)), false);
  assert.equal(fake.spawned.length, 0);
});

test('login in a session whose pin another session replaced downloads nothing, asks nothing and says to restart', async () => {
  const paths = scratch();
  signIn(paths);
  mkdirSync(join(paths.binDir, '99.0.0'), { recursive: true });
  writeFileSync(join(paths.binDir, '99.0.0', 'claude'), fakeClaudeSource('99.0.0'), { mode: 0o700 });
  const owner = fakeOwner([], [true, true]);
  const fake = fakeDeps();
  const pkg = fakePackage();
  const fetched: string[] = [];
  fake.deps.ensureBinary = ((p: DataPaths, options: object) => ensureBinary(p, {
    ...options, platform: 'linux-x64', pinned: { 'linux-x64': { integrity: pkg.integrity } },
    fetch: (async (url: string | URL) => { fetched.push(String(url)); return new Response(new Uint8Array(pkg.tgz)); }) as typeof fetch,
  })) as any;
  assert.equal(await runCommand('claude-login', '', owner, paths, fake.deps), 1);
  assert.deepEqual(owner.printed, [`Claude Code ${CLAUDE_CODE_VERSION} was replaced by an update from another pi session (99.0.0 is installed). Restart this session to use it.`]);
  assert.deepEqual(owner.confirmed, []);
  assert.deepEqual(fetched, []);
  assert.equal(fake.spawned.length, 0);
  assert.equal(existsSync(binaryPath(paths)), false);
  assert.ok(existsSync(join(paths.binDir, '99.0.0', 'claude')), 'the newer version is untouched');
});

test('login returns the failure of a wrong code', async () => {
  const paths = scratch();
  const owner = fakeOwner(['bad-code'], [true]);
  assert.equal(await runCommand('claude-login', '', owner, paths, fakeDeps().deps), 1);
  assert.equal(owner.printed.at(-1), 'Invalid code');
  assert.ok(!existsSync(join(paths.configDir, '.credentials.json')));
});

test('a cancelled login stops the sign-in and returns 1', async () => {
  const paths = scratch();
  const owner = fakeOwner([null], [true]);
  assert.equal(await runCommand('claude-login', '', owner, paths, fakeDeps({ FAKE_CLAUDE_LOGIN: 'hang' }).deps), 1);
  assert.deepEqual(owner.asked, ['Paste the code from the browser:']);
  assert.equal(owner.printed.at(-1), 'Sign-in cancelled.');
  assert.ok(!existsSync(join(paths.configDir, '.credentials.json')));
});

test('login reports a failed download and returns 1', async () => {
  const paths = scratch();
  const owner = fakeOwner();
  const fake = fakeDeps();
  fake.deps.ensureBinary = (async () => { throw new Error('The Claude Code download does not match its pin'); }) as any;
  assert.equal(await runCommand('claude-login', '', owner, paths, fake.deps), 1);
  assert.deepEqual(owner.printed, ['The Claude Code download does not match its pin']);
  assert.equal(fake.spawned.length, 0);
});

test('logout signs out and removes the config folder', async () => {
  const paths = scratch();
  placeBinary(paths);
  signIn(paths);
  const owner = fakeOwner();
  const fake = fakeDeps();
  mkdirSync(paths.contextDir, { recursive: true });
  writeFileSync(join(paths.contextDir, 'notes.json'), '{"entries":["the account\'s email"]}');
  assert.equal(await runCommand('claude-logout', '', owner, paths, fake.deps), 0);
  assert.deepEqual(fake.spawned.map((s) => s.args), [['auth', 'logout']]);
  assert.equal(fake.spawned[0]!.options.stdio, 'pipe');
  assert.ok(!existsSync(paths.configDir));
  assert.ok(!existsSync(paths.contextDir), 'the kept context notes name the account: they go with the sign-in');
  assert.deepEqual(owner.printed, ['Successfully logged out from your Anthropic account.', 'Signed out; the Claude Code login is removed.']);
});

test('logout without the binary removes the config folder without running anything', async () => {
  const paths = scratch();
  signIn(paths);
  const owner = fakeOwner();
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-logout', '', owner, paths, fake.deps), 0);
  assert.equal(fake.spawned.length, 0);
  assert.ok(!existsSync(paths.configDir));
  assert.deepEqual(owner.printed, ['Signed out; the Claude Code login is removed.']);
});

test('logout also removes the trace folder, and the printed text is the same as before', async () => {
  const paths = scratch();
  signIn(paths);
  mkdirSync(paths.traceDir, { recursive: true });
  writeFileSync(join(paths.traceDir, 's.jsonl'), '{"event":"turn"}\n');
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-logout', '', owner, paths, fakeDeps().deps), 0);
  assert.ok(!existsSync(paths.traceDir), 'traces name sessions and models: they go with the sign-in');
  assert.deepEqual(owner.printed, ['Signed out; the Claude Code login is removed.']);
  const alone = scratch();
  mkdirSync(alone.traceDir, { recursive: true });
  assert.equal(await runCommand('claude-logout', '', fakeOwner(), alone, fakeDeps().deps), 0, 'with no login either');
  assert.ok(!existsSync(alone.traceDir));
});

test('(7) logout also removes the transcripts kept per conversation, which hold the conversation itself', async () => {
  const paths = scratch();
  signIn(paths);
  mkdirSync(paths.transcriptDir, { recursive: true });
  writeFileSync(join(paths.transcriptDir, 'k.jsonl'), '{"type":"user"}\n');
  writeFileSync(join(paths.transcriptDir, 'k.json'), '{}');
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-logout', '', owner, paths, fakeDeps().deps), 0);
  assert.ok(!existsSync(paths.transcriptDir));
  assert.deepEqual(owner.printed, ['Signed out; the Claude Code login is removed.']);
});

test('logout records when it ran, for processes started before it (they keep nothing afterwards), and makes no folder for it', async () => {
  const paths = scratch();
  signIn(paths);
  const before = Date.now();
  assert.equal(await runCommand('claude-logout', '', fakeOwner(), paths, fakeDeps().deps), 0);
  assert.equal(loggedOutSince(paths.data, before), true, 'a process started before the logout');
  assert.equal(loggedOutSince(paths.data, Date.now() + 1000), false, 'a process started after it');
  assert.equal(statSync(join(paths.data, 'logged-out')).mode & 0o777, 0o600);
  const alone = dataPaths(join(tempDir('ppc-command-'), 'not-made'));
  assert.equal(await runCommand('claude-logout', '', fakeOwner(), alone, fakeDeps().deps), 0);
  assert.ok(!existsSync(alone.data), 'nothing was kept, so nothing is left');
});

test('logout also removes usage.json, the plan usage of the account that signs out', async () => {
  const paths = scratch();
  signIn(paths);
  writeFileSync(join(paths.data, 'usage.json'), '{}', { mode: 0o600 });
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-logout', '', owner, paths, fakeDeps().deps), 0);
  assert.ok(!existsSync(join(paths.data, 'usage.json')), 'another account must not see these limits');
  assert.deepEqual(owner.printed, ['Signed out; the Claude Code login is removed.']);
});

test('logout also removes claude-stderr.log, the error output of a process that exited mid-turn, and the printed text is the same', async () => {
  const paths = scratch();
  signIn(paths);
  writeFileSync(join(paths.data, 'claude-stderr.log'), 'something broke\n', { mode: 0o600 });
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-logout', '', owner, paths, fakeDeps().deps), 0);
  assert.ok(!existsSync(join(paths.data, 'claude-stderr.log')), 'the error output can quote the conversation: it goes with the sign-in');
  assert.ok(existsSync(join(paths.data, 'logged-out')), 'the rest of the logout is as before');
  assert.deepEqual(owner.printed, ['Signed out; the Claude Code login is removed.']);
  const alone = dataPaths(join(tempDir('ppc-command-'), 'not-made'));
  assert.equal(await runCommand('claude-logout', '', fakeOwner(), alone, fakeDeps().deps), 0, 'with no log either');
  assert.ok(!existsSync(alone.data));
});

test('status shows the version, the sign-in, the settings (defaults: context off, extra usage ask) and the data folder', async () => {
  const paths = scratch();
  const owner = fakeOwner();
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-status', '', owner, paths, fake.deps), 0);
  placeBinary(paths);
  signIn(paths);
  assert.equal(await runCommand('claude-status', '', owner, paths, fake.deps), 0);
  const settings = "Claude Code context: off (pi's system prompt replaces Claude Code's)\nExtra usage: ask (you are warned and asked; a yes holds for that pi session only)\n" +
    "Web tools: on (the model sees claude_web_search and claude_web_fetch; each call is a Haiku turn on your plan)\n" +
    "Context window: 400K (pi compacts the conversation near 400K tokens, Claude Code's default)\nTrace: off (nothing is recorded)\nIdle compaction: " + "200K (default: after about 50 minutes idle, a conversation over 200K tokens is summarized before its prompt cache expires)\n" +
    "API-equivalent cost: off (default: a turn shows no cost, as your subscription is billed by plan, not per token)";
  assert.deepEqual(owner.printed, [
    `Claude Code ${CLAUDE_CODE_VERSION}: not downloaded yet\nSigned in: no\n${settings}\nPlugin: ${installSource()}\nData: ${paths.data}`,
    `Claude Code ${CLAUDE_CODE_VERSION}: downloaded\nSigned in: yes\n${settings}\nPlugin: ${installSource()}\nData: ${paths.data}`,
  ]);
  assert.equal(fake.spawned.length, 0);
});

// The cost is the measured difference of the first request, context on vs off (bench/results/2026-12-18.md: system prompt
// 7,401 vs 2,811 bytes, messages 1,882 vs 1,195), and the account email that Claude Code adds only with it on.
const CONTEXT_ON = "on (Claude Code keeps its own system prompt and pi's is added to it: +4,590 bytes of system prompt and +687 bytes of messages in the first request, measured, and your account email is sent)";
const CONTEXT_OFF = "off (pi's system prompt replaces Claude Code's)";
const STRICT = 'strict (a turn billed to Extra Usage is stopped, never let through)';
const ASK = 'ask (you are warned and asked; a yes holds for that pi session only)';
const ALLOW = 'allow (a turn billed to Extra Usage goes on, with a warning every time)';
const ALLOW_SESSION = 'allow-session (accept Extra Usage for this pi session only; the mode is kept)';
const WEB_ON = 'on (the model sees claude_web_search and claude_web_fetch; each call is a Haiku turn on your plan)';
const WEB_OFF = 'off (the model does not see claude_web_search or claude_web_fetch)';
const WINDOW_400K = "400K (pi compacts the conversation near 400K tokens, Claude Code's default)";
const WINDOW_1M = "1M (pi compacts the conversation near the models' full 1M tokens)";
const TRACE_ON = 'on (each turn records why warm processes are continued, started or retired, and its cache usage, with no conversation text)';
const TRACE_OFF = 'off (nothing is recorded)';
const IDLE_OFF = 'off (a long conversation left idle is never summarized for you)';
const IDLE_100K = '100K (after about 50 minutes idle, a conversation over 100K tokens is summarized before its prompt cache expires)';
const IDLE_200K = '200K (default: after about 50 minutes idle, a conversation over 200K tokens is summarized before its prompt cache expires)';
const IDLE_300K = '300K (after about 50 minutes idle, a conversation over 300K tokens is summarized before its prompt cache expires)';
const API_COST_ON = "on (each turn's cost is its tokens at Anthropic's API list price for the same model: an estimate of what the API would charge, not what your subscription bills)";
const API_COST_OFF = 'off (default: a turn shows no cost, as your subscription is billed by plan, not per token)';
const menu = (context: string, extra: string, web: string, window = '400K', trace = 'off', idle = '200K', apiCost = 'off'): [string, string[]] =>
  ['Claude settings', [`Claude Code context: ${context}`, `Extra usage: ${extra}`, `Web tools: ${web}`, `Context window: ${window}`, `Trace: ${trace}`, `Idle compaction: ${idle}`, `API-equivalent cost: ${apiCost}`, 'Done']];

test('settings: the menu shows each setting with its value (defaults: context off, extra usage ask, web on, window 400K) and Done ends it', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  const owner = fakeOwner([], [], [7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, fakeDeps().deps, 'session-1'), 0);
  assert.deepEqual(owner.menus, [menu('off', 'ask', 'on')]);
  assert.deepEqual(owner.printed, []);
  assert.equal(existsSync(join(paths.data, 'settings.json')), false, 'nothing is saved');
  // A cancel of the menu ends it too.
  const cancelled = fakeOwner([], [], [null]);
  assert.equal(await runCommand('claude-settings', '', cancelled, paths, fakeDeps().deps), 0);
  assert.equal(cancelled.menus.length, 1);
});

test('settings: Claude Code context is switched and saved, and the menu comes back with the new value', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  // context → on, context → off, Done.
  const owner = fakeOwner([], [], [0, 0, 0, 1, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, fakeDeps().deps), 0);
  assert.deepEqual(owner.menus, [
    menu('off', 'ask', 'on'), ['Claude Code context', [CONTEXT_ON, CONTEXT_OFF]],
    menu('on', 'ask', 'on'), ['Claude Code context', [CONTEXT_ON, CONTEXT_OFF]],
    menu('off', 'ask', 'on'),
  ]);
  assert.deepEqual(owner.printed, [
    `Claude Code context: on (Claude Code keeps its own system prompt and pi's is added to it); it applies from the next Claude turn.`,
    `Claude Code context: ${CONTEXT_OFF}; it applies from the next Claude turn.`,
  ]);
  assert.deepEqual(readClaudeSettings(paths.data), { claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k', trace: false, idleCompaction: '200k', apiCost: false });
  assert.equal(statSync(join(paths.data, 'settings.json')).mode & 0o777, 0o600);
});

test('settings: Extra usage sets strict, ask or allow without touching the other settings and clears past declines', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  let changed = 0;
  const deps = { ...fakeDeps().deps, extraUsageChanged: () => { changed++; } };
  // context → on, extra usage → strict, extra usage → allow, Done.
  const owner = fakeOwner([], [], [0, 0, 1, 0, 1, 2, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, deps), 0);
  assert.deepEqual(owner.menus[3], ['Extra usage', [STRICT, ASK, ALLOW]], 'no allow-session without a session to accept it for');
  assert.deepEqual(owner.menus.at(-1), menu('on', 'allow', 'on'));
  assert.deepEqual(readClaudeSettings(paths.data), { claudeCodeContext: true, extraUsage: 'allow', webTools: true, contextWindow: '400k', trace: false, idleCompaction: '200k', apiCost: false });
  assert.equal(changed, 2);
  assert.deepEqual(owner.printed.slice(1), [
    `Extra usage: ${STRICT}; it applies from the next Claude turn.`,
    `Extra usage: ${ALLOW}; it applies from the next Claude turn.`,
  ]);
  writeFileSync(join(paths.data, 'settings.json'), '{"extraUsage":"sometimes"}');
  assert.equal(readClaudeSettings(paths.data).extraUsage, 'ask', 'an unknown mode reads as the default');
});

test('settings: choosing the Extra usage mode it already has saves it and clears declines, but is not a change of mode', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  const calls: boolean[] = [];
  const deps = { ...fakeDeps().deps, extraUsageChanged: (changed: boolean) => { calls.push(changed); } };
  // extra usage → ask (the default), extra usage → strict, extra usage → strict again, Done.
  const owner = fakeOwner([], [], [1, 1, 1, 0, 1, 0, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, deps), 0);
  assert.deepEqual(calls, [false, true, false], 'only the change from ask to strict is a change of mode');
  assert.equal(readClaudeSettings(paths.data).extraUsage, 'strict');
  assert.deepEqual(owner.printed, [
    `Extra usage: ${ASK}; it applies from the next Claude turn.`,
    `Extra usage: ${STRICT}; it applies from the next Claude turn.`,
    `Extra usage: ${STRICT}; it applies from the next Claude turn.`,
  ]);
});

test('settings: allow-session accepts Extra Usage for the current pi session only, in memory', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  const allowed: string[] = [];
  const deps = { ...fakeDeps().deps, allowSession: (s: string) => allowed.push(s) };
  const owner = fakeOwner([], [], [1, 3, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, deps, 'session-1'), 0);
  assert.deepEqual(owner.menus[1], ['Extra usage', [STRICT, ASK, ALLOW, ALLOW_SESSION]]);
  assert.deepEqual(allowed, ['session-1']);
  assert.equal(existsSync(join(paths.data, 'settings.json')), false, 'nothing is saved');
  assert.deepEqual(owner.printed, ['Extra Usage is accepted for this pi session only, from the next Claude turn.']);
});

test('settings: Web tools are switched at once without touching the other settings', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  const changes: boolean[] = [];
  const deps = { ...fakeDeps().deps, webToolsChanged: (on: boolean) => { changes.push(on); } };
  // extra usage → strict, web → off, web → on, Done.
  const owner = fakeOwner([], [], [1, 0, 2, 1, 2, 0, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, deps), 0);
  assert.deepEqual(owner.menus[3], ['Web tools', [WEB_ON, WEB_OFF]]);
  assert.deepEqual(owner.menus[4], menu('off', 'strict', 'off'));
  assert.deepEqual(changes, [false, true]);
  assert.deepEqual(readClaudeSettings(paths.data), { claudeCodeContext: false, extraUsage: 'strict', webTools: true, contextWindow: '400k', trace: false, idleCompaction: '200k', apiCost: false });
  assert.deepEqual(owner.printed.slice(1), [`Web tools: ${WEB_OFF}; it applies now.`, `Web tools: ${WEB_ON}; it applies now.`]);
});

test('settings: Context window is switched between 400K and 1M at once without touching the other settings', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  const windows: string[] = [];
  const deps = { ...fakeDeps().deps, contextWindowChanged: (w: string) => { windows.push(w); } };
  // web → off, window → 1M, window → 400K, Done.
  const owner = fakeOwner([], [], [2, 1, 3, 1, 3, 0, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, deps), 0);
  assert.deepEqual(owner.menus[3], ['Context window', [WINDOW_400K, WINDOW_1M]]);
  assert.deepEqual(owner.menus[4], menu('off', 'ask', 'off', '1M'));
  assert.deepEqual(windows, ['1m', '400k']);
  assert.deepEqual(readClaudeSettings(paths.data), { claudeCodeContext: false, extraUsage: 'ask', webTools: false, contextWindow: '400k', trace: false, idleCompaction: '200k', apiCost: false });
  assert.deepEqual(owner.printed.slice(1), [`Context window: ${WINDOW_1M}; it applies now.`, `Context window: ${WINDOW_400K}; it applies now.`]);
  writeFileSync(join(paths.data, 'settings.json'), '{"contextWindow":"2m"}');
  assert.equal(readClaudeSettings(paths.data).contextWindow, '400k', 'an unknown window reads as the default');
});

test('settings: a cancelled choice of a value changes nothing and shows the menu again', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  const changes: boolean[] = [];
  const owner = fakeOwner([], [], [2, null, 0, null, 1, null, 3, null, 4, null, 5, null, 6, null, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, { ...fakeDeps().deps, webToolsChanged: (on) => { changes.push(on); } }), 0);
  assert.equal(owner.menus.filter(([title]) => title === 'Claude settings').length, 8);
  assert.deepEqual(owner.printed, []);
  assert.deepEqual(changes, []);
  assert.equal(existsSync(join(paths.data, 'settings.json')), false);
});

test('settings: Trace is switched on and off and saved without touching the other settings, and it applies from the next turn', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  // web → off, trace → on, trace → off, trace → on, Done.
  const owner = fakeOwner([], [], [2, 1, 4, 0, 4, 1, 4, 0, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, fakeDeps().deps), 0);
  assert.deepEqual(owner.menus[3], ['Trace', [TRACE_ON, TRACE_OFF]]);
  assert.deepEqual(owner.menus[4], menu('off', 'ask', 'off', '400K', 'on'));
  assert.deepEqual(owner.menus.at(-1), menu('off', 'ask', 'off', '400K', 'on'));
  assert.deepEqual(readClaudeSettings(paths.data), { claudeCodeContext: false, extraUsage: 'ask', webTools: false, contextWindow: '400k', trace: true, idleCompaction: '200k', apiCost: false });
  assert.deepEqual(owner.printed.slice(1), [`Trace: ${TRACE_ON}; it applies from the next Claude turn.`, `Trace: ${TRACE_OFF}; it applies from the next Claude turn.`, `Trace: ${TRACE_ON}; it applies from the next Claude turn.`]);
});

test('settings: Idle compaction is off, 100K, 200K (the default) or 300K, saved without touching the other settings, and it applies from the end of the next turn', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  // web → off, idle → 100K, idle → off, idle → 300K, idle → 200K, Done.
  const owner = fakeOwner([], [], [2, 1, 5, 1, 5, 0, 5, 3, 5, 2, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, fakeDeps().deps), 0);
  assert.deepEqual(owner.menus[3], ['Idle compaction', [IDLE_OFF, IDLE_100K, IDLE_200K, IDLE_300K]]);
  assert.deepEqual(owner.menus[4], menu('off', 'ask', 'off', '400K', 'off', '100K'));
  assert.deepEqual(owner.menus[6], menu('off', 'ask', 'off', '400K', 'off', 'off'));
  assert.deepEqual(owner.menus[8], menu('off', 'ask', 'off', '400K', 'off', '300K'));
  assert.deepEqual(owner.menus.at(-1), menu('off', 'ask', 'off', '400K', 'off', '200K'));
  assert.deepEqual(readClaudeSettings(paths.data), { claudeCodeContext: false, extraUsage: 'ask', webTools: false, contextWindow: '400k', trace: false, idleCompaction: '200k', apiCost: false });
  assert.deepEqual(owner.printed.slice(1), [IDLE_100K, IDLE_OFF, IDLE_300K, IDLE_200K].map((text) => `Idle compaction: ${text}; it applies from the end of the next turn.`));
  assert.equal(JSON.parse(readFileSync(join(paths.data, 'settings.json'), 'utf8')).idleCompaction, '200k');
  assert.equal(statSync(join(paths.data, 'settings.json')).mode & 0o777, 0o600);
});

test('settings: API-equivalent cost is off by default, switched on and off and saved without touching the other settings, and it applies from the next turn', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  // web → off, cost → on, cost → off, cost → on, Done.
  const owner = fakeOwner([], [], [2, 1, 6, 0, 6, 1, 6, 0, 7]);
  assert.equal(await runCommand('claude-settings', '', owner, paths, fakeDeps().deps), 0);
  assert.deepEqual(owner.menus[3], ['API-equivalent cost', [API_COST_ON, API_COST_OFF]]);
  assert.deepEqual(owner.menus[4], menu('off', 'ask', 'off', '400K', 'off', '200K', 'on'));
  assert.deepEqual(owner.menus[6], menu('off', 'ask', 'off', '400K', 'off', '200K', 'off'));
  assert.deepEqual(owner.menus.at(-1), menu('off', 'ask', 'off', '400K', 'off', '200K', 'on'));
  assert.deepEqual(readClaudeSettings(paths.data), { claudeCodeContext: false, extraUsage: 'ask', webTools: false, contextWindow: '400k', trace: false, idleCompaction: '200k', apiCost: true });
  assert.deepEqual(owner.printed.slice(1), [API_COST_ON, API_COST_OFF, API_COST_ON].map((text) => `API-equivalent cost: ${text}; it applies from the next Claude turn.`));
  assert.equal(statSync(join(paths.data, 'settings.json')).mode & 0o777, 0o600);
  for (const text of [API_COST_ON, API_COST_OFF]) assert.match(text, /not per token|not what your subscription bills/, 'it says it is an estimate and not the subscription\'s bill');
  assert.match(API_COST_ON, /an estimate of what the API would charge, not what your subscription bills/);
});

test('settings without a UI prints the settings and asks nothing', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  const { choose: _, ...owner } = fakeOwner();
  const printed = owner.printed;
  assert.equal(await runCommand('claude-settings', '', owner, paths, fakeDeps().deps), 0);
  assert.deepEqual(printed, [
    `Claude Code context: ${CONTEXT_OFF}\nExtra usage: ${ASK}\nWeb tools: ${WEB_ON}\nContext window: ${WINDOW_400K}\nTrace: ${TRACE_OFF}\nIdle compaction: ${IDLE_200K}\nAPI-equivalent cost: ${API_COST_OFF}\nRun /claude-settings in pi's interactive UI to change them.`,
  ]);
});

test('the commands are login, logout, status, settings and trace', () => {
  assert.deepEqual(Object.keys(COMMANDS), ['claude-login', 'claude-logout', 'claude-status', 'claude-settings', 'claude-trace']);
});

test('wrong arguments print the command\'s usage and return 2', async () => {
  for (const [name, args] of [['claude-login', 'now'], ['claude-status', 'x'], ['claude-settings', 'web off'], ['claude-trace', 'all']] as const) {
    const owner = fakeOwner();
    assert.equal(await runCommand(name, args, owner, scratch(), fakeDeps().deps), 2);
    const { args: usage, text } = COMMANDS[name];
    assert.deepEqual(owner.printed, [`Usage: /${name}${usage ? ` ${usage}` : ''}  ${text}`]);
  }
});

test('printable strips escapes and control characters and splits long text', () => {
  assert.deepEqual(printable('\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07ok​\tx\x00'), ['red\nok\tx']);
  const parts = printable('a'.repeat(20_000));
  assert.deepEqual(parts.map((p) => p.length), [8000, 8000, 4000]);
});

// ---- /claude-trace and the Trace setting surviving other saves.

const NO_TRACE_ON = 'The trace is off, so nothing was recorded for this session. Turn on Trace in /claude-settings, or set PI_PROVIDER_CLAUDE_TRACE=1, and run a turn; then run /claude-trace again.';

/** Writes a session's trace through the trace module itself, as the provider does. */
function recordTurns(paths: DataPaths, session: string | undefined) {
  const at = openTrace(paths, () => ({ ...readClaudeSettings(paths.data), trace: true }), {}).at(session);
  at('turn', { session, model: 'claude-opus-5-5', messages: 3 });
  at('decision', { decision: 'new-process', process: 'aaaaaaaa', contextReused: false, contextMiss: 'other-day' });
  at('turn-end', { process: 'aaaaaaaa', input: 1, output: 2, cacheRead: 0, cacheWrite: 61_000, stopReason: 'stop', ms: 5 });
  at('turn', { session, model: 'claude-opus-5-5', messages: 5 });
  at('decision', { decision: 'continued-user-input', process: 'aaaaaaaa' });
  at('turn-end', { process: 'aaaaaaaa', input: 1, output: 2, cacheRead: 61_000, cacheWrite: 400, stopReason: 'stop', ms: 5 });
  at('turn', { session, model: 'claude-opus-5-5', messages: 7 });
  at('skip', { process: 'aaaaaaaa', reason: 'config-change', changed: ['effort'] });
  at('decision', { decision: 'new-process', process: 'bbbbbbbb', contextReused: false, contextMiss: 'other-day' });
  at('turn-end', { process: 'bbbbbbbb', input: 1, output: 2, cacheRead: 1_000, cacheWrite: 60_000, stopReason: 'stop', ms: 5 });
  at('process-end', { process: 'aaaaaaaa', cause: 'idle-timeout', code: null, signal: null });
}

test('/claude-trace summarizes the current session\'s trace file, with a UI, and shows the file path', async () => {
  const paths = scratch();
  recordTurns(paths, 'sess-1');
  recordTurns(paths, 'other-session'); // another session's file is not read
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-trace', '', owner, paths, {}, 'sess-1'), 0);
  assert.equal(owner.printed.length, 1);
  const [text] = owner.printed as [string];
  const file = join(paths.traceDir, traceFileName('sess-1'));
  assert.match(text, new RegExp(`^Claude trace of this pi session: ${file}\\nTurns: 3\\nCache: 62,000 tokens read, 121,400 written\\nCalls: 3 in 3 prompts; tool rounds per prompt: median 0, mean 0\\.0, most 0\\nCall time, median / 90th percentile: answer 5 ms / 5 ms \\(1 call\\), new process 5 ms / 5 ms \\(2 calls\\)\\nNew processes: 2\\n`));
  assert.match(text, /aaaaaaaa  no warm process \(context notes: other-day\)\n/);
  assert.match(text, /bbbbbbbb  config-change \(effort\) \(context notes: other-day\)\n/);
  assert.match(text, /Cache breaks \(more than 10,000 tokens, and more than 25%, of what the call before had cached were not read\): 1, 60,400 tokens not read\n  \S+  60,400 tokens not read \(60,000 written\)  config-change \(effort\); new-process \(context notes: other-day\)\n/);
  assert.match(text, /\nProcess ends: idle-timeout 1\nAPI-equivalent cost: not priced on any of the 3 turns \(the setting was off, or the trace is from before it\)$/); // the recorded turns have no `priced` field
  assert.doesNotMatch(text, /claude-opus-5-5|sess-1\b(?!\.jsonl)/, 'metadata only: no model or session text beyond the file name');
  assert.deepEqual(owner.menus, [], 'nothing is asked');
});

test('without a UI /claude-trace prints the same text; with no session it reads no-session.jsonl', async () => {
  const paths = scratch();
  recordTurns(paths, undefined);
  const withUi = fakeOwner();
  const { choose: _, ...noUi } = fakeOwner();
  assert.equal(await runCommand('claude-trace', '', withUi, paths), 0);
  assert.equal(await runCommand('claude-trace', '', noUi, paths), 0);
  assert.deepEqual(noUi.printed, withUi.printed);
  assert.match(noUi.printed[0]!, /no-session\.jsonl\nTurns: 3\n/);
});

test('with no trace file /claude-trace says how to turn the trace on when it is off, and that there are no turns yet when it is on', async () => {
  const paths = scratch();
  const off = fakeOwner();
  assert.equal(await runCommand('claude-trace', '', off, paths, { env: {} }, 's'), 0);
  assert.deepEqual(off.printed, [NO_TRACE_ON]);
  assert.ok(!existsSync(paths.traceDir), 'reading writes nothing');
  mkdirSync(paths.data, { recursive: true });
  writeFileSync(join(paths.data, 'settings.json'), JSON.stringify({ trace: true }));
  const bySetting = fakeOwner();
  await runCommand('claude-trace', '', bySetting, paths, { env: {} }, 's');
  const none = `The trace is on, but this session has no turns yet (${join(paths.traceDir, 's.jsonl')}). Run a turn, then /claude-trace again.`;
  assert.deepEqual(bySetting.printed, [none]);
  const other = scratch();
  const byEnv = fakeOwner();
  await runCommand('claude-trace', '', byEnv, other, { env: { PI_PROVIDER_CLAUDE_TRACE: '1' } }, 's');
  assert.deepEqual(byEnv.printed, [`The trace is on, but this session has no turns yet (${join(other.traceDir, 's.jsonl')}). Run a turn, then /claude-trace again.`]);
});

test('a truncated trace is reported, and unreadable lines are counted', async () => {
  const paths = scratch();
  mkdirSync(paths.traceDir, { recursive: true });
  writeFileSync(join(paths.traceDir, 's.jsonl'), '{"t":"2026-12-14T06:00:00.000Z","event":"turn"}\nnot json\n{"t":"2026-12-14T06:00:01.000Z","event":"truncated","maxBytes":5242880}\n');
  const owner = fakeOwner();
  await runCommand('claude-trace', '', owner, paths, { env: {} }, 's');
  assert.match(owner.printed[0]!, /The trace was truncated: the file reached its size limit/);
  assert.match(owner.printed[0]!, /\n1 line could not be read and was ignored\.$/);
});

test('Trace stays on in settings.json when another setting is changed in /claude-settings', async () => {
  const paths = dataPaths(join(tempDir('ppc-command-'), 'data'));
  // Trace → on, Done; then, in a later menu, Web tools → off, Context window → 1M, Extra usage → strict, Context → on, Done.
  assert.equal(await runCommand('claude-settings', '', fakeOwner([], [], [4, 0, 7]), paths, fakeDeps().deps), 0);
  assert.equal(readClaudeSettings(paths.data).trace, true);
  assert.equal(await runCommand('claude-settings', '', fakeOwner([], [], [2, 1, 3, 1, 1, 0, 0, 0, 7]), paths, fakeDeps().deps), 0);
  assert.deepEqual(readClaudeSettings(paths.data), { claudeCodeContext: true, extraUsage: 'strict', webTools: false, contextWindow: '1m', trace: true, idleCompaction: '200k', apiCost: false });
  assert.equal(JSON.parse(readFileSync(join(paths.data, 'settings.json'), 'utf8')).trace, true, 'as saved on disk');
});

// ---- /claude-status shows the plan usage the extension knows (the usage source's snapshot).
const localTime = (ms: number) => {
  const at = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};
const RESET_A = Date.UTC(2030, 0, 2, 3, 4);
const RESET_B = Date.UTC(2030, 0, 6, 7, 8);
const usageOf = (limits: object[], plan?: string) => async () => ({ provider: 'claude-subscription', ...(plan ? { plan } : {}), fetchedAt: 1, limits }) as any;

test('status shows each limit with its windows\' percent and reset, the model limits and whether a limit is reached', async () => {
  const paths = scratch();
  const owner = fakeOwner();
  const usage = usageOf([
    { name: 'claude', limitReached: false, windows: [
      { label: '5h', usedPercent: 42, windowSeconds: 18_000, resetAt: RESET_A }, { label: 'week', usedPercent: 18.5, windowSeconds: 604_800, resetAt: RESET_B }] },
    { name: 'claude-fable-5-2', limitReached: true, windows: [{ label: 'week', usedPercent: 100, windowSeconds: 604_800, resetAt: null }] },
  ]);
  assert.equal(await runCommand('claude-status', '', owner, paths, { usage, platform: NOT_MAC }), 0);
  assert.match(owner.printed[0]!, new RegExp(`Signed in: no\nPlan usage \\(as of the last response\\):\n` +
    `  claude: 5h 42% \\(resets ${localTime(RESET_A)}\\), week 18.5% \\(resets ${localTime(RESET_B)}\\)\n` +
    `  claude-fable-5-2: week 100%, limit reached\nClaude Code context: `));
});

test('status says usage arrives with the first response while nothing is known', async () => {
  const owner = fakeOwner();
  const usage = usageOf([], 'usage arrives with the first response');
  assert.equal(await runCommand('claude-status', '', owner, scratch(), { usage, platform: NOT_MAC }), 0);
  assert.match(owner.printed[0]!, /Signed in: no\nPlan usage: usage arrives with the first response\nClaude Code context: /);
});

test('status says which window a limit with no figures reached', async () => {
  const owner = fakeOwner();
  const usage = usageOf([{ name: 'claude', limitReached: true, windows: [] }], '5h limit reached');
  assert.equal(await runCommand('claude-status', '', owner, scratch(), { usage, platform: NOT_MAC }), 0);
  assert.match(owner.printed[0]!, /Signed in: no\nPlan usage \(as of the last response\):\n  claude: 5h limit reached\nClaude Code context: /);
});

test('a usage reading that fails leaves the rest of the status as it was', async () => {
  const paths = scratch();
  const plain = fakeOwner();
  await runCommand('claude-status', '', plain, paths, { platform: NOT_MAC });
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-status', '', owner, paths, { usage: async () => { throw new Error('no'); }, platform: NOT_MAC }), 0);
  assert.deepEqual(owner.printed, plain.printed);
});

test('the /claude-status help names the plan usage', () => {
  assert.equal(COMMANDS['claude-status'].text, 'Show Claude Code\'s version, whether you are signed in, the plan usage, the settings and where this plugin was installed from');
});

// ---- macOS and Windows (experimental) ----

const KEYCHAIN = 'Signed in: unknown (macOS keeps the sign-in in the Keychain, which is not read here; Claude Code reports it when a turn needs it)';
const MAC = { platform: 'darwin' };
const status = async (paths: DataPaths, deps: Parameters<typeof runCommand>[4]) => {
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-status', '', owner, paths, deps), 0);
  return owner.printed[0]!.split('\n');
};

nodeTest('status on macOS says the sign-in is unknown when there is no file (the Keychain may hold it), and yes when the file has a token', async () => {
  const paths = scratch();
  assert.deepEqual((await status(paths, MAC)).slice(0, 3), [`Claude Code ${CLAUDE_CODE_VERSION}: not downloaded yet`, 'macOS support is experimental (Linux is the stable platform): please report problems.', KEYCHAIN]);
  signIn(paths);
  assert.equal((await status(paths, MAC))[2], 'Signed in: yes');
});

nodeTest('status says macOS and Windows are experimental in one line, Linux says nothing, and Windows looks for claude.exe', async () => {
  const paths = scratch();
  assert.equal((await status(paths, { platform: 'linux' })).length, (await status(paths, MAC)).length - 1, 'Linux has no extra line');
  assert.ok(!(await status(paths, { platform: 'linux' })).some((line) => /experimental/.test(line)));
  const win = await status(paths, { platform: 'win32' });
  assert.deepEqual(win.slice(0, 3), [`Claude Code ${CLAUDE_CODE_VERSION}: not downloaded yet`, experimentalNote('win32'), 'Signed in: no']);
  mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
  writeFileSync(join(paths.binDir, CLAUDE_CODE_VERSION, 'claude.exe'), fakeWindowsSource(), { mode: 0o700 });
  assert.equal((await status(paths, { platform: 'win32' }))[0], `Claude Code ${CLAUDE_CODE_VERSION}: downloaded`);
  assert.equal((await status(paths, { platform: 'linux' }))[0], `Claude Code ${CLAUDE_CODE_VERSION}: not downloaded yet`, 'a claude.exe is nobody\'s binary on Linux');
});

test('login on macOS with no file signs in without asking whether to sign in again (it cannot know), and with a token file asks as before', async () => {
  const paths = scratch();
  const owner = fakeOwner(['good-code'], [true]);
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-login', '', owner, paths, { ...fake.deps, ...MAC }), 0);
  assert.deepEqual(owner.confirmed, ['Download it now? (y/n)'], 'only the download was asked');
  assert.deepEqual(fake.spawned.map((s) => s.args), [['auth', 'login']]);
  const again = fakeOwner([], [true, false]);
  assert.equal(await runCommand('claude-login', '', again, paths, { ...fakeDeps().deps, ...MAC }), 0);
  assert.deepEqual(again.confirmed, ['Download it now? (y/n)', SIGN_IN_AGAIN]);
});

test('every Claude Code process the commands start is hidden from the desktop on Windows (windowsHide), and keeps its piped stdio', async () => {
  const paths = scratch();
  const fake = fakeDeps();
  await runCommand('claude-login', '', fakeOwner(['good-code'], [true]), paths, fake.deps);
  await runCommand('claude-logout', '', fakeOwner(), paths, fake.deps);
  assert.equal(fake.spawned.length, 2);
  for (const call of fake.spawned) assert.deepEqual([call.options.windowsHide, call.options.stdio], [true, 'pipe']);
});

test('logout on macOS goes through Claude Code\'s own sign-out, in the extension\'s config folder (the Keychain entry is keyed to it), and says nothing more when it works', async () => {
  const paths = scratch();
  placeBinary(paths);
  signIn(paths);
  const owner = fakeOwner();
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-logout', '', owner, paths, { ...fake.deps, ...MAC }), 0);
  assert.deepEqual(fake.spawned.map((s) => [s.command, s.args, s.options.env.CLAUDE_CONFIG_DIR]), [[binaryPath(paths), ['auth', 'logout'], paths.configDir]]);
  assert.deepEqual(owner.printed, ['Successfully logged out from your Anthropic account.', 'Signed out; the Claude Code login is removed.']);
});

test('logout on macOS uses the binary an older pin left when the pinned one is not downloaded, as only Claude Code can clear the Keychain', async () => {
  const paths = scratch();
  mkdirSync(join(paths.binDir, '2.1.300'), { recursive: true });
  writeFileSync(join(paths.binDir, '2.1.300', 'claude'), fakeClaudeSource('2.1.300'), { mode: 0o700 });
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-logout', '', fakeOwner(), paths, { ...fake.deps, ...MAC }), 0);
  assert.deepEqual(fake.spawned.map((s) => [s.command, s.args]), [[join(paths.binDir, '2.1.300', 'claude'), ['auth', 'logout']]]);
  const linux = fakeDeps();
  assert.equal(await runCommand('claude-logout', '', fakeOwner(), paths, { ...linux.deps, platform: 'linux' }), 0);
  assert.deepEqual(linux.spawned, [], 'on Linux the login is the file, which the removal clears: nothing runs without the pinned binary');
});

test('logout on macOS with no Claude Code to run says the login may remain in the Keychain, and still removes everything of the extension\'s', async () => {
  const paths = scratch();
  signIn(paths);
  const owner = fakeOwner();
  const fake = fakeDeps();
  assert.equal(await runCommand('claude-logout', '', owner, paths, { ...fake.deps, ...MAC }), 0);
  assert.equal(fake.spawned.length, 0);
  assert.ok(!existsSync(paths.configDir));
  assert.deepEqual(owner.printed, [
    'The extension\'s Claude Code folder and the files kept for your account were removed.',
    'Claude Code is not downloaded here, so its own sign-out could not run: a sign-in kept in the macOS Keychain may remain. Download Claude Code with /claude-login, then run /claude-logout again.',
  ]);
});

test('logout on macOS says so when Claude Code\'s own sign-out fails or cannot start, and Linux says nothing of the kind', async () => {
  const exiting = (code: number) => ((_c: string, _a: string[], options: any) => spawn(process.execPath, ['-e', `process.exit(${code})`], options)) as any;
  const missing = ((_c: string, _a: string[], options: any) => spawn(join(options.cwd, 'no-such-claude'), [], options)) as any;
  const run = async (spawnDep: any, platform: string) => {
    const paths = scratch();
    placeBinary(paths);
    signIn(paths);
    const owner = fakeOwner();
    assert.equal(await runCommand('claude-logout', '', owner, paths, { ...fakeDeps().deps, spawn: spawnDep, platform }), 0);
    assert.ok(!existsSync(paths.configDir), 'the extension\'s own files go either way');
    return owner.printed;
  };
  assert.deepEqual(await run(exiting(3), 'darwin'), [
    'The extension\'s Claude Code folder and the files kept for your account were removed.',
    'Claude Code\'s own sign-out failed (exit 3): a sign-in kept in the macOS Keychain may remain. Run /claude-logout again.',
  ]);
  const notStarted = await run(missing, 'darwin');
  assert.match(notStarted[0]!, /^Could not run Claude Code: /);
  assert.deepEqual(notStarted.slice(1), [
    'The extension\'s Claude Code folder and the files kept for your account were removed.',
    'Claude Code\'s own sign-out did not run: a sign-in kept in the macOS Keychain may remain. Run /claude-logout again.',
  ]);
  assert.deepEqual(await run(exiting(3), 'linux'), ['Signed out; the Claude Code login is removed.']);
});

test('a macOS logout whose Claude Code sign-out failed can be run again: the config folder it runs in is made again, and only a sign-out that finished says the login is removed', async () => {
  const paths = scratch();
  placeBinary(paths);
  signIn(paths);
  const exiting = (code: number) => ((_c: string, _a: string[], options: any) => spawn(process.execPath, ['-e', `process.exit(${code})`], options)) as any;
  const first = fakeOwner();
  assert.equal(await runCommand('claude-logout', '', first, paths, { ...fakeDeps().deps, spawn: exiting(3), platform: 'darwin' }), 0);
  assert.ok(!existsSync(paths.configDir), 'the folder the failed attempt removed');
  assert.ok(!first.printed.some((line) => /login is removed/.test(line)), 'a failed sign-out does not say the login is removed');
  // The next attempt runs Claude Code in the config folder, whose Keychain entry is keyed to it: the folder is there when it starts.
  const second = fakeOwner();
  const fake = fakeDeps();
  const folderAtStart: boolean[] = [];
  const spawnOnce = ((command: string, args: readonly string[], options: any) => { folderAtStart.push(existsSync(options.cwd)); return fake.deps.spawn(command, args, options); }) as any;
  assert.equal(await runCommand('claude-logout', '', second, paths, { ...fake.deps, spawn: spawnOnce, platform: 'darwin' }), 0);
  assert.deepEqual(folderAtStart, [true]);
  assert.deepEqual(fake.spawned.map((s) => [s.args, s.options.cwd, s.options.env.CLAUDE_CONFIG_DIR]), [[['auth', 'logout'], paths.configDir, paths.configDir]]);
  assert.ok(!second.printed.some((line) => /^Could not run Claude Code/.test(line)), second.printed.join(' | '));
  assert.ok(!second.printed.some((line) => /Keychain may remain/.test(line)), 'it finished this time');
  assert.ok(!existsSync(paths.configDir), 'and the folder is removed again');
});

nodeTest('the folder that held a login says it was removed, and a macOS logout that finished says the login is', async () => {
  const done = (code: number) => ((_c: string, _a: string[], options: any) => spawn(process.execPath, ['-e', `process.exit(${code})`], options)) as any;
  const run = async (deps: object, withLogin: boolean) => {
    const paths = scratch();
    // The sign-out is a node process, so the file only has to be where macOS looks for the binary.
    mkdirSync(join(paths.binDir, CLAUDE_CODE_VERSION), { recursive: true });
    writeFileSync(binaryPath(paths, undefined, 'darwin'), 'not run');
    if (withLogin) signIn(paths);
    const owner = fakeOwner();
    assert.equal(await runCommand('claude-logout', '', owner, paths, deps), 0);
    return owner.printed;
  };
  assert.deepEqual(await run({ spawn: done(0), platform: 'darwin' }, true), ['Signed out; the Claude Code login is removed.']);
  assert.deepEqual(await run({ spawn: done(2), platform: 'darwin' }, false), ['There was no Claude Code folder of the extension to remove.', 'Claude Code\'s own sign-out failed (exit 2): a sign-in kept in the macOS Keychain may remain. Run /claude-logout again.']);
  // A retry after a failed sign-out has no folder left, but Claude Code's own sign-out may just have cleared the Keychain.
  assert.deepEqual(await run({ spawn: done(0), platform: 'darwin' }, false), ['Signed out; Claude Code\'s own sign-out finished.']);
  // Elsewhere the login is only the folder: with none there was nothing to remove.
  const owner = fakeOwner();
  assert.equal(await runCommand('claude-logout', '', owner, scratch(), { ...fakeDeps().deps, platform: 'linux' }), 0);
  assert.deepEqual(owner.printed, ['Not signed in; there was no login to remove.']);
});

/** A Claude Code process that prints its code prompt and never ends by itself, and the `spawn` that hands it out, and then `taskkill`s. */
function hangingLogin() {
  const killed: (string | number | undefined)[] = [];
  const child: any = new EventEmitter();
  Object.assign(child, { pid: 4321, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: (signal?: string) => { killed.push(signal); setImmediate(() => child.emit('close', null)); return true; } });
  const started: { file: string; args: readonly string[]; options: any }[] = [];
  const fakeSpawn = ((file: string, args: readonly string[], options: any) => {
    started.push({ file, args, options });
    if (started.length === 1) {
      setImmediate(() => child.stdout.write('Paste code here if prompted > '));
      return child;
    }
    const taskkill: any = new EventEmitter();
    setImmediate(() => { taskkill.emit('exit', 0); child.emit('close', 1); });
    return taskkill;
  }) as any;
  return { killed, started, spawn: fakeSpawn };
}

nodeTest('cancelling the sign-in on Windows ends the process and what it started with taskkill, by its full path, started the same way as Claude Code', async () => {
  const paths = scratch();
  const login = hangingLogin();
  const owner = fakeOwner([null], [true]);
  assert.equal(await runCommand('claude-login', '', owner, paths, { ...fakeDeps().deps, spawn: login.spawn, platform: 'win32' }), 1);
  assert.equal(owner.printed.at(-1), 'Sign-in cancelled.');
  assert.equal(login.started.length, 2, 'Claude Code, then taskkill');
  assert.equal(login.started[1]!.file, win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'));
  assert.deepEqual(login.started[1]!.args, ['/pid', '4321', '/T', '/F']);
  assert.deepEqual(login.killed, [], 'taskkill did it, and the process itself was not killed on its own');
});

nodeTest('elsewhere cancelling the sign-in signals the process (SIGTERM) and starts no program', async () => {
  const paths = scratch();
  const login = hangingLogin();
  const owner = fakeOwner([null], [true]);
  assert.equal(await runCommand('claude-login', '', owner, paths, { ...fakeDeps().deps, spawn: login.spawn, platform: 'linux' }), 1);
  assert.equal(owner.printed.at(-1), 'Sign-in cancelled.');
  assert.deepEqual(login.killed, ['SIGTERM']);
  assert.equal(login.started.length, 1);
});
