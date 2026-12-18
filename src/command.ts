// The pi commands: `/claude-login`, `/claude-logout`, `/claude-status`, `/claude-settings` and `/claude-trace`.
// Everything the owner sees goes through `owner.print` and every answer comes from `owner.ask`, `owner.confirm` or
// `owner.choose` (pi's `ctx.ui`), so the extension never drives the terminal: Claude Code's sign-in runs with piped
// stdio, its output is cleaned and forwarded, and its code prompt becomes a question.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { signedIn, signInExpired, signInState } from './account.ts';
import { installSource } from './channel.ts';
import { binaryPath, DownloadDeclined, ensureBinary as nodeEnsureBinary, experimentalNote, previousBinary } from './binary.ts';
import { CLAUDE_CODE_VERSION, claudeEnv, type DataPaths } from './env.ts';
import { killTree } from './process-tree.ts';
import { markLoggedOut } from './provider/context.ts';
import { formatTraceSummary, summarizeTrace } from './trace-summary.ts';
import { TRACE_ENV, traceFileName } from './trace.ts';
import { usageText } from './status.ts';
import { USAGE_FILE, type ProviderUsage } from './usage.ts';
import { CONTEXT_WINDOWS, EXTRA_USAGE_MODES, IDLE_COMPACTIONS, readClaudeSettings, writeClaudeSettings, type ClaudeSettings, type ContextWindow, type ExtraUsageMode, type IdleCompaction } from './settings.ts';

export interface Owner {
  print(text: string): Promise<void>;
  /** A free-text answer, or null when the owner cancels or cannot be asked. */
  ask(question: string): Promise<string | null>;
  /** A yes or no; false when the owner cannot be asked. */
  confirm(question: string): Promise<boolean>;
  /** One of `options`, or null when the owner cancels. Absent when the owner cannot be asked (no UI). */
  choose?(title: string, options: string[]): Promise<string | null>;
}

export interface CommandDeps {
  ensureBinary?: typeof nodeEnsureBinary;
  spawn?: typeof nodeSpawn;
  /** Accepts Extra Usage for one pi session (from `/claude-settings`), in memory only. */
  allowSession?: (session: string) => void;
  /**
   * An Extra Usage mode was chosen: past declines no longer hold, so ask asks again. `changed` is true when it is a
   * different mode than before; only then do strict blocks end too.
   */
  extraUsageChanged?: (changed: boolean) => void;
  /** Shows or hides the web tools in the running session, after `/claude-settings` saved the setting. */
  webToolsChanged?: (on: boolean) => void;
  /** Declares the models' new context window to pi, after `/claude-settings` saved it. */
  contextWindowChanged?: (window: ContextWindow) => void;
  /**
   * The plan usage the extension knows (the snapshot its usage source gives Gentle Shell), for `/claude-status`. Without it
   * (a caller that has none) the status has no usage section; a reading that fails leaves it out too.
   */
  usage?: () => Promise<ProviderUsage>;
  /** The environment `/claude-trace` reads `PI_PROVIDER_CLAUDE_TRACE` from (default: the process's). */
  env?: NodeJS.ProcessEnv;
  /** The Node platform the commands act for (default: this system's); tests run macOS and Windows on Linux with it. */
  platform?: string;
  /** The package folder `/claude-status` names the install source of (tests); default this package. */
  packageRoot?: string;
}

/** The commands with what they take, as pi lists them. */
export const COMMANDS = {
  'claude-login': { args: '', text: 'Download the pinned Claude Code (asks first) and sign in to your Claude subscription (when already signed in, it asks first)' },
  'claude-logout': { args: '', text: 'Sign out and forget the Claude Code login' },
  'claude-status': { args: '', text: 'Show Claude Code\'s version, whether you are signed in, the plan usage, the settings and where this plugin was installed from' },
  'claude-settings': { args: '', text: 'Choose the settings: Claude Code context, Extra Usage, the web tools, the context window, the trace, idle compaction and the API-equivalent cost' },
  'claude-trace': { args: '', text: 'Summarize this pi session\'s trace: turns, cache usage, new processes (why there was no warm one, and how long they took to start) and cache breaks with their reasons, call and phase times, one-shot calls, process age and memory, Extra Usage, system-prompt reminders, failed turns by cause, tool calls answered, cache plateaus, plan usage and cost (needs Trace on in /claude-settings)' },
} as const;
export type CommandName = keyof typeof COMMANDS;

const WEB_TOOLS = {
  on: 'on (the model sees claude_web_search and claude_web_fetch; each call is a Haiku turn on your plan)',
  off: 'off (the model does not see claude_web_search or claude_web_fetch)',
};

const TRACE = {
  on: 'on (each turn records why warm processes are continued, started or retired, and its cache usage, with no conversation text)',
  off: 'off (nothing is recorded)',
};

const API_COST = {
  on: 'on (each turn\'s cost is its tokens at Anthropic\'s API list price for the same model: an estimate of what the API would charge, not what your subscription bills)',
  off: 'off (default: a turn shows no cost, as your subscription is billed by plan, not per token)',
};

const PRINT_MAX = 8000;
const PROMPT = /Paste code here if prompted\s*>\s*$/;
// What turning it on costs, measured on the first request, context on vs off (bench/results/2026-12-18.md): system prompt
// 7,401 vs 2,811 bytes, messages 1,882 vs 1,195; and Claude Code puts the account email in with it on only.
const CONTEXT = {
  on: 'on (Claude Code keeps its own system prompt and pi\'s is added to it: +4,590 bytes of system prompt and +687 bytes of messages in the first request, measured, and your account email is sent)',
  off: 'off (pi\'s system prompt replaces Claude Code\'s)',
};
// What is said after a choice is saved: the choice was shown with its cost, so it is not repeated.
const CONTEXT_SAVED = {
  on: 'on (Claude Code keeps its own system prompt and pi\'s is added to it)',
  off: CONTEXT.off,
};
const EXTRA_USAGE: Record<ExtraUsageMode, string> = {
  strict: 'strict (a turn billed to Extra Usage is stopped, never let through)',
  ask: 'ask (you are warned and asked; a yes holds for that pi session only)',
  allow: 'allow (a turn billed to Extra Usage goes on, with a warning every time)',
};
const CONTEXT_WINDOW: Record<ContextWindow, string> = {
  '400k': '400K (pi compacts the conversation near 400K tokens, Claude Code\'s default)',
  '1m': '1M (pi compacts the conversation near the models\' full 1M tokens)',
};
const IDLE_COMPACTION_TEXT = (label: string, tokens: string) =>
  `${label} (${tokens === '200K' ? 'default: ' : ''}after about 50 minutes idle, a conversation over ${tokens} tokens is summarized before its prompt cache expires)`;
const IDLE_COMPACTION: Record<IdleCompaction, string> = {
  off: 'off (a long conversation left idle is never summarized for you)',
  '100k': IDLE_COMPACTION_TEXT('100K', '100K'),
  '200k': IDLE_COMPACTION_TEXT('200K', '200K'),
  '300k': IDLE_COMPACTION_TEXT('300K', '300K'),
};
const IDLE_LABEL: Record<IdleCompaction, string> = { off: 'off', '100k': '100K', '200k': '200K', '300k': '300K' };
const WINDOW_LABEL: Record<ContextWindow, string> = { '400k': '400K', '1m': '1M' };
const ALLOW_SESSION = 'allow-session (accept Extra Usage for this pi session only; the mode is kept)';
const DONE = 'Done';

/** The settings, one per line, as `/claude-status` and `/claude-settings` show them. */
function settingsText(settings: ClaudeSettings): string {
  return `Claude Code context: ${settings.claudeCodeContext ? CONTEXT.on : CONTEXT.off}\nExtra usage: ${EXTRA_USAGE[settings.extraUsage]}\n` +
    `Web tools: ${settings.webTools ? WEB_TOOLS.on : WEB_TOOLS.off}\nContext window: ${CONTEXT_WINDOW[settings.contextWindow]}\n` +
    `Trace: ${settings.trace ? TRACE.on : TRACE.off}\nIdle compaction: ${IDLE_COMPACTION[settings.idleCompaction ?? '200k']}\n` +
    `API-equivalent cost: ${settings.apiCost ? API_COST.on : API_COST.off}`;
}

// Terminal escape sequences (CSI, OSC, then any other ESC pair), and control or invisible characters besides new lines
// and tabs.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]?/g;
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g;

/** `text` as `owner.print` takes it: no escapes or unsafe characters, in parts of at most 8000 characters. */
export function printable(text: string): string[] {
  let clean = text.replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(UNSAFE, '').replace(/\n+$/, '');
  const parts: string[] = [];
  while (clean.length > PRINT_MAX) {
    let cut = clean.lastIndexOf('\n', PRINT_MAX);
    if (cut <= 0) cut = /[\ud800-\udbff]/.test(clean[PRINT_MAX - 1]!) ? PRINT_MAX - 1 : PRINT_MAX;
    parts.push(clean.slice(0, cut));
    clean = clean.slice(clean[cut] === '\n' ? cut + 1 : cut);
  }
  if (clean.trim()) parts.push(clean);
  return parts;
}

/** Prints and questions in order; a refused print does not stop the command. */
function speaker(owner: Owner) {
  let queue: Promise<unknown> = Promise.resolve();
  const then = <T>(step: () => Promise<T>): Promise<T> => {
    const next = queue.then(step);
    queue = next.catch(() => {});
    return next;
  };
  const oneLine = (question: string) => question.replace(/[\r\n]+/g, ' ').slice(0, 200);
  return {
    say: (text: string) => { for (const part of printable(text)) void then(() => owner.print(part)).catch(() => {}); },
    ask: (question: string) => then(() => owner.ask(oneLine(question))),
    confirm: (question: string) => then(() => owner.confirm(question)),
    drained: () => queue,
  };
}

/** Runs the binary with piped stdio, forwarding its output line by line; the code prompt calls `onPrompt`. */
function runClaude(bin: string, args: string[], paths: DataPaths, out: ReturnType<typeof speaker>, spawn: typeof nodeSpawn, platform: string,
  onPrompt?: (child: ReturnType<typeof nodeSpawn>) => void): Promise<number | null> {
  return new Promise((resolve) => {
    // `windowsHide`: on Windows a console program started from one without a console would open a window of its own.
    const child = spawn(bin, args, { env: claudeEnv(paths, {}, process.env, platform), stdio: 'pipe', cwd: paths.configDir, windowsHide: true });
    child.stdin?.on('error', () => {}); // a child that already left
    const flushers: (() => void)[] = [];
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      let partial = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        partial += chunk;
        const end = partial.lastIndexOf('\n');
        if (end >= 0) {
          for (const line of partial.slice(0, end).split('\n')) out.say(line);
          partial = partial.slice(end + 1);
        }
        if (onPrompt && PROMPT.test(partial)) {
          partial = '';
          onPrompt(child);
        }
      });
      flushers.push(() => { out.say(partial); partial = ''; });
    }
    child.on('error', (error) => { out.say(`Could not run Claude Code: ${error.message}`); resolve(null); });
    child.on('close', (code) => {
      for (const flush of flushers) flush();
      resolve(code);
    });
  });
}

async function login(paths: DataPaths, out: ReturnType<typeof speaker>, deps: CommandDeps): Promise<number> {
  const platform = deps.platform ?? process.platform;
  let bin: string;
  try {
    // The download is large, so the owner says yes to it first.
    bin = await (deps.ensureBinary ?? nodeEnsureBinary)(paths, { say: out.say, confirm: out.confirm });
  } catch (error) {
    out.say(error instanceof DownloadDeclined ? 'Sign-in cancelled; nothing was downloaded.' : (error as Error).message);
    return 1;
  }
  // After an update only the binary is new: the sign-in in the extension's folder still holds, unless it ran out. One
  // Anthropic revoked looks the same here, so the owner may sign in again. (On macOS, with no file, the sign-in may be in the
  // Keychain, which is not read: that is not known, so it signs in, which is harmless when there already is one.)
  if (signedIn(paths, { platform }) && !signInExpired(paths) && !(await out.confirm(SIGN_IN_AGAIN))) {
    out.say('You are signed in to your Claude subscription; the sign-in is kept. To sign in with another account, run /claude-logout first.');
    return 0;
  }
  await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  let cancelled = false;
  const start = deps.spawn ?? nodeSpawn;
  // A cancelled sign-in ends the process and what it started (on Windows `taskkill`, started by the same `spawn`).
  const cancel = (child: ReturnType<typeof nodeSpawn>) => { cancelled = true; killTree(child, { signal: 'SIGTERM', platform, spawn: start }); };
  const code = await runClaude(bin, ['auth', 'login'], paths, out, start, platform, (child) => {
    void out.ask('Paste the code from the browser:').then((answer) => {
      if (answer === null) cancel(child);
      else child.stdin?.write(`${answer.replace(/[\r\n]+/g, '')}\n`);
    }, () => cancel(child));
  });
  await out.drained();
  if (cancelled) {
    out.say('Sign-in cancelled.');
    return 1;
  }
  return code ?? 1;
}

/** Asked by `/claude-login` when the owner is already signed in. */
export const SIGN_IN_AGAIN = 'You are already signed in to your Claude subscription. Sign in again? (y/n)';

async function logout(paths: DataPaths, out: ReturnType<typeof speaker>, deps: CommandDeps): Promise<number> {
  // A Claude Code process of this pi that is still running or exiting would write its transcript again after the folders
  // below are removed: the provider keeps nothing from a process that started before this.
  markLoggedOut(paths.data);
  const platform = deps.platform ?? process.platform;
  let bin: string | undefined = binaryPath(paths, undefined, platform);
  // On macOS the login may be in the Keychain, where only Claude Code's own sign-out clears it (the entry is keyed to the
  // config folder, which is removed below): a binary an older pin left will do as well as the pinned one.
  if (!existsSync(bin)) bin = platform === 'darwin' ? await previousBinary(paths, { platform }) : undefined;
  // Looked at before anything runs or is removed: the sign-out below is Claude Code's, and it runs in this folder.
  const had = existsSync(paths.configDir);
  // A first sign-out that failed removed the folder, and the next one must still have it to run in (its working folder, and the
  // key of the Keychain entry): without it Claude Code could not start and the login could never be cleared by trying again.
  if (bin && platform === 'darwin') await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
  const code = bin ? await runClaude(bin, ['auth', 'logout'], paths, out, deps.spawn ?? nodeSpawn, platform) : undefined;
  await rm(paths.configDir, { recursive: true, force: true });
  // Claude Code's context notes kept per conversation name the account.
  await rm(paths.contextDir, { recursive: true, force: true });
  // And so do the transcripts kept per conversation: they hold the conversation itself.
  await rm(paths.transcriptDir, { recursive: true, force: true });
  // So do the traces: they name sessions and models.
  await rm(paths.traceDir, { recursive: true, force: true });
  // And the error output of a Claude Code process that exited mid-turn: it can quote the conversation.
  await rm(join(paths.data, 'claude-stderr.log'), { force: true });
  // And the plan usage shared by the sessions: it is this account's, not the next one's.
  await rm(join(paths.data, USAGE_FILE), { force: true });
  if (platform === 'darwin' && code !== 0) {
    // The login is claimed removed only when Claude Code's own sign-out finished: until then it may still be in the Keychain.
    out.say(had ? 'The extension\'s Claude Code folder and the files kept for your account were removed.' : 'There was no Claude Code folder of the extension to remove.');
    const remains = 'a sign-in kept in the macOS Keychain may remain';
    if (code === undefined) out.say(`Claude Code is not downloaded here, so its own sign-out could not run: ${remains}. Download Claude Code with /claude-login, then run /claude-logout again.`);
    else if (code === null) out.say(`Claude Code's own sign-out did not run: ${remains}. Run /claude-logout again.`);
    else out.say(`Claude Code's own sign-out failed (exit ${code}): ${remains}. Run /claude-logout again.`);
  } else if (had) {
    out.say('Signed out; the Claude Code login is removed.');
  } else {
    // On macOS a finished sign-out may have cleared a Keychain login even with no folder left (an earlier attempt removed it).
    out.say(platform === 'darwin' ? 'Signed out; Claude Code\'s own sign-out finished.' : 'Not signed in; there was no login to remove.');
  }
  return 0;
}

async function save(paths: DataPaths, change: Partial<ClaudeSettings>) {
  await mkdir(paths.data, { recursive: true, mode: 0o700 });
  writeClaudeSettings(paths.data, { ...readClaudeSettings(paths.data), ...change });
}

function usage(name: CommandName): string {
  const { args, text } = COMMANDS[name];
  return `Usage: /${name}${args ? ` ${args}` : ''}  ${text}`;
}

/**
 * `/claude-settings`: a menu of the settings with their values; choosing one offers its values, saves the choice and
 * applies it, then shows the menu again until Done or a cancel. Without a UI it prints the settings.
 */
async function settingsMenu(owner: Owner, paths: DataPaths, out: ReturnType<typeof speaker>, deps: CommandDeps, session?: string): Promise<number> {
  if (!owner.choose) {
    out.say(`${settingsText(readClaudeSettings(paths.data))}\nRun /claude-settings in pi's interactive UI to change them.`);
    return 0;
  }
  // What was printed is shown before the next question.
  const choose = async (title: string, options: string[]) => { await out.drained(); return owner.choose!(title, options); };
  for (;;) {
    const current = readClaudeSettings(paths.data);
    const menu = [
      `Claude Code context: ${current.claudeCodeContext ? 'on' : 'off'}`,
      `Extra usage: ${current.extraUsage}`,
      `Web tools: ${current.webTools ? 'on' : 'off'}`,
      `Context window: ${WINDOW_LABEL[current.contextWindow]}`,
      `Trace: ${current.trace ? 'on' : 'off'}`,
      `Idle compaction: ${IDLE_LABEL[current.idleCompaction ?? '200k']}`,
      `API-equivalent cost: ${current.apiCost ? 'on' : 'off'}`,
      DONE,
    ];
    const picked = menu.indexOf((await choose('Claude settings', menu)) ?? DONE);
    if (picked === 0) {
      const value = await choose('Claude Code context', [CONTEXT.on, CONTEXT.off]);
      if (value === null) continue;
      const on = value === CONTEXT.on;
      await save(paths, { claudeCodeContext: on });
      out.say(`Claude Code context: ${on ? CONTEXT_SAVED.on : CONTEXT_SAVED.off}; it applies from the next Claude turn.`);
    } else if (picked === 1) {
      const canAllowSession = Boolean(session && deps.allowSession);
      const options = [...EXTRA_USAGE_MODES.map((m) => EXTRA_USAGE[m]), ...(canAllowSession ? [ALLOW_SESSION] : [])];
      const value = await choose('Extra usage', options);
      if (value === null) continue;
      if (value === ALLOW_SESSION) {
        deps.allowSession!(session!);
        const mode = readClaudeSettings(paths.data).extraUsage;
        out.say(`Extra Usage is accepted for this pi session only, from the next Claude turn.${mode === 'ask' ? '' : ` The mode is ${mode}, so it ${mode === 'strict' ? 'still stops every such turn' : 'already lets them through'}.`}`);
        continue;
      }
      const mode = EXTRA_USAGE_MODES[options.indexOf(value)]!;
      await save(paths, { extraUsage: mode });
      // Choosing a mode clears ask's past declines, so it asks again; strict blocks end only on a change of mode.
      deps.extraUsageChanged?.(mode !== current.extraUsage);
      out.say(`Extra usage: ${EXTRA_USAGE[mode]}; it applies from the next Claude turn.`);
    } else if (picked === 2) {
      const value = await choose('Web tools', [WEB_TOOLS.on, WEB_TOOLS.off]);
      if (value === null) continue;
      const on = value === WEB_TOOLS.on;
      await save(paths, { webTools: on });
      deps.webToolsChanged?.(on);
      out.say(`Web tools: ${on ? WEB_TOOLS.on : WEB_TOOLS.off}; it applies now.`);
    } else if (picked === 3) {
      const options = CONTEXT_WINDOWS.map((w) => CONTEXT_WINDOW[w]);
      const value = await choose('Context window', options);
      if (value === null) continue;
      const window = CONTEXT_WINDOWS[options.indexOf(value)]!;
      await save(paths, { contextWindow: window });
      deps.contextWindowChanged?.(window);
      out.say(`Context window: ${CONTEXT_WINDOW[window]}; it applies now.`);
    } else if (picked === 4) {
      const value = await choose('Trace', [TRACE.on, TRACE.off]);
      if (value === null) continue;
      const on = value === TRACE.on;
      await save(paths, { trace: on });
      out.say(`Trace: ${on ? TRACE.on : TRACE.off}; it applies from the next Claude turn.`);
    } else if (picked === 5) {
      const options = IDLE_COMPACTIONS.map((v) => IDLE_COMPACTION[v]);
      const value = await choose('Idle compaction', options);
      if (value === null) continue;
      const next = IDLE_COMPACTIONS[options.indexOf(value)]!;
      await save(paths, { idleCompaction: next });
      out.say(`Idle compaction: ${IDLE_COMPACTION[next]}; it applies from the end of the next turn.`);
    } else if (picked === 6) {
      const value = await choose('API-equivalent cost', [API_COST.on, API_COST.off]);
      if (value === null) continue;
      const on = value === API_COST.on;
      await save(paths, { apiCost: on });
      out.say(`API-equivalent cost: ${on ? API_COST.on : API_COST.off}; it applies from the next Claude turn.`);
    } else {
      return 0;
    }
  }
}

/** `/claude-trace`: the summary of the current pi session's trace file, or why there is none. */
async function traceSummary(paths: DataPaths, out: ReturnType<typeof speaker>, deps: CommandDeps, session?: string): Promise<number> {
  const file = join(paths.traceDir, traceFileName(session));
  let text: string | undefined;
  try { text = await readFile(file, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      out.say(`Could not read the trace file ${file}: ${(error as Error).message}`);
      return 1;
    }
  }
  if (text !== undefined) {
    out.say(formatTraceSummary(summarizeTrace(text), file));
    return 0;
  }
  const on = (deps.env ?? process.env)[TRACE_ENV] === '1' || readClaudeSettings(paths.data).trace === true;
  out.say(on ? `The trace is on, but this session has no turns yet (${file}). Run a turn, then /claude-trace again.`
    : 'The trace is off, so nothing was recorded for this session. Turn on Trace in /claude-settings, or set PI_PROVIDER_CLAUDE_TRACE=1, and run a turn; then run /claude-trace again.');
  return 0;
}

/**
 * Runs one command with its argument text (what follows the command name), answering with its exit code. `session`
 * is the pi session the command runs in (for accepting Extra Usage for that session from `/claude-settings`).
 */
export async function runCommand(name: CommandName, argText: string, owner: Owner, paths: DataPaths, deps: CommandDeps = {}, session?: string): Promise<number> {
  const out = speaker(owner);
  const args = argText.trim().split(/\s+/).filter(Boolean);
  let exit: number;
  if (name === 'claude-login' && args.length === 0) exit = await login(paths, out, deps);
  else if (name === 'claude-logout' && args.length === 0) exit = await logout(paths, out, deps);
  else if (name === 'claude-status' && args.length === 0) {
    const platform = deps.platform ?? process.platform;
    const downloaded = existsSync(binaryPath(paths, undefined, platform));
    const previous = downloaded ? undefined : await previousBinary(paths, { platform });
    const state = downloaded ? 'downloaded' : previous ? `not downloaded yet; turns use ${basename(dirname(previous))} until /claude-login downloads it` : 'not downloaded yet';
    const usage = await Promise.resolve().then(() => deps.usage?.()).catch(() => undefined);
    const experimental = experimentalNote(platform);
    // On macOS a missing file does not mean signed out: the Keychain may hold it (src/account.ts).
    const signIn = signInState(paths, { platform });
    const signed = signIn === true ? 'yes' : signIn === 'unknown' && platform === 'darwin' ? 'unknown (macOS keeps the sign-in in the Keychain, which is not read here; Claude Code reports it when a turn needs it)' : 'no';
    out.say(`Claude Code ${CLAUDE_CODE_VERSION}: ${state}\n${experimental ? `${experimental}\n` : ''}Signed in: ${signed}\n` +
      `${usage ? `${usageText(usage)}\n` : ''}${settingsText(readClaudeSettings(paths.data))}\nPlugin: ${installSource(deps.packageRoot)}\nData: ${paths.data}`);
    exit = 0;
  } else if (name === 'claude-settings' && args.length === 0) {
    exit = await settingsMenu(owner, paths, out, deps, session);
  } else if (name === 'claude-trace' && args.length === 0) {
    exit = await traceSummary(paths, out, deps, session);
  } else {
    out.say(usage(name));
    exit = 2;
  }
  await out.drained();
  return exit;
}
