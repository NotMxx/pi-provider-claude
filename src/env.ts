// Where the extension keeps its files, and the environment every Claude Code process gets. Everything the extension
// writes goes under one data folder in pi's agent folder, separate from the owner's own `~/.claude`.
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';

/** The Claude Code release this extension is built and tested against (the `latest` channel on 2026-12-18). */
export const CLAUDE_CODE_VERSION = '2.1.352';

/** The provider id pi's model selection names. */
export const PROVIDER_ID = 'claude-subscription';

/** The model API id of this provider: a process-backed transport, not an HTTP API pi-ai knows. */
export const API_ID = 'claude-code-process';

export interface DataPaths {
  /** The extension's data folder. */
  data: string;
  /** The pinned binary, downloaded by `/claude-login`. */
  binDir: string;
  /** Claude Code's config and login (`CLAUDE_CONFIG_DIR`): the extension's own sign-in. */
  configDir: string;
  /** Empty working folders, one per conversation. */
  workDir: string;
  /** Private folders for session files. */
  runDir: string;
  /** Private folders for one-shot runs. */
  tmpDir: string;
  /** Claude Code's context notes per conversation, kept while their prompt cache lives (see provider/context.ts). */
  contextDir: string;
  /** Claude Code's own transcript of each conversation, kept for a later process to resume (see provider/context.ts). */
  transcriptDir: string;
  /** The diagnostic trace, one file per pi session (see trace.ts). */
  traceDir: string;
}

// `~\` is the home folder on Windows, where it is a separator; on other systems it is just a name.
const expandHome = (path: string, platform: string = process.platform) =>
  path === '~' ? homedir() : path.startsWith('~/') || (platform === 'win32' && path.startsWith('~\\')) ? join(homedir(), path.slice(2)) : path;

/**
 * The data folder: `PI_PROVIDER_CLAUDE_DATA` when set (tests), otherwise `pi-provider-claude` in pi's agent folder,
 * which is `PI_CODING_AGENT_DIR` when set and `~/.pi/agent` otherwise, as pi's own `getAgentDir()` resolves it.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  if (env.PI_PROVIDER_CLAUDE_DATA) return expandHome(env.PI_PROVIDER_CLAUDE_DATA, platform);
  const agent = env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR, platform) : join(homedir(), '.pi', 'agent');
  return join(agent, 'pi-provider-claude');
}

/** The paths under `data` (default: `dataDir()`). */
export function dataPaths(data = dataDir()): DataPaths {
  return {
    data,
    binDir: join(data, 'bin'),
    configDir: join(data, 'claude-code'),
    workDir: join(data, 'work'),
    runDir: join(data, 'run'),
    tmpDir: join(data, 'tmp'),
    contextDir: join(data, 'context'),
    transcriptDir: join(data, 'transcripts'),
    traceDir: join(data, 'trace'),
  };
}

/** Claude Code's own features that pi replaces, or that would add to the conversation or touch shared state. */
export const SWITCHES = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
  CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_AUTO_COMPACT: '1', // pi owns compaction
  DISABLE_COMPACT: '1',
  CLAUDE_CODE_DISABLE_FAST_MODE: '1', // fast mode bills at a higher rate; this is Claude Code's documented switch (code.claude.com/docs/en/env-vars)
  // Documented in code.claude.com/docs/en/env-vars. The sign-in of this extension is its own, in a folder that is new on every first start:
  // without these, that start registers the official plugin marketplace, may fetch the claude.ai connectors of the account (more tools and a
  // request in front of the first prompt) and makes a small-model request for a terminal title the extension never shows.
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
  MCP_TOOL_TIMEOUT: String(24 * 3600_000), // a tool call waits as long as pi's tool takes
};

/** What a Claude Code process may see of pi's environment: the proxy, never other credentials. */
const PASSTHROUGH = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY'];

/** On macOS, who the user is (the Keychain is the user's). */
const MACOS = ['USER', 'LOGNAME'];

/**
 * On Windows, what programs there use to find the user's folders, the system's programs and a console-less temp folder: without
 * `SystemRoot` and `ComSpec` a process cannot start others, and without `USERPROFILE` and `APPDATA` it has no home.
 * `CLAUDE_CODE_GIT_BASH_PATH` is Claude Code's own setting for where Git Bash is.
 */
const WINDOWS = [
  'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'ALLUSERSPROFILE', 'TEMP', 'TMP', 'USERNAME', 'USERDOMAIN', 'OS',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'CLAUDE_CODE_GIT_BASH_PATH',
];

/**
 * The environment of a Claude Code process: the passthrough, the switches, and its config folder. `platform` (default this
 * system's) adds what macOS or Windows needs; Windows names are found whatever their case (`Path` is `PATH`), as Windows does.
 */
export function claudeEnv(paths: DataPaths, extra: Record<string, string> = {}, from: NodeJS.ProcessEnv = process.env, platform: string = process.platform): Record<string, string> {
  const windows = platform === 'win32';
  const names = [...PASSTHROUGH, ...(platform === 'darwin' ? MACOS : []), ...(windows ? WINDOWS : [])];
  const keys = windows ? new Map(Object.keys(from).map((key) => [key.toUpperCase(), key])) : undefined;
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = keys ? from[keys.get(name.toUpperCase()) ?? name] : from[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...SWITCHES, CLAUDE_CONFIG_DIR: paths.configDir, ...extra };
}

/**
 * The full path of a program of Windows itself (`System32\<relative>`), under the `SystemRoot` of `env` (default: this process's;
 * its name found whatever its case) and `C:\Windows` when that is missing or not an absolute path. Never a bare name: Windows
 * looks for a bare name in the working folder first, where a cloned repository could have put a program of its own.
 */
export function windowsProgram(relative: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'SYSTEMROOT');
  const root = key ? env[key] : undefined;
  return win32.join(root && win32.isAbsolute(root) ? root : 'C:\\Windows', 'System32', relative);
}
