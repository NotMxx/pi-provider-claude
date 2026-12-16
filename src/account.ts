// Whether the owner is signed in to the extension's own Claude Code folder. Read-only: it never runs
// `claude auth status`, which writes `.claude.json` and `backups/` into the config folder, and it never reads a token out
// of anything (it only sees whether the file holds one) or runs any command, `security` included.
//
// Where the sign-in lives depends on the system (code.claude.com/docs/en/authentication): `.credentials.json` in the
// config folder on Linux and Windows; on macOS the Keychain, with an entry keyed to `CLAUDE_CONFIG_DIR`, and the file only as
// the fallback when the Keychain rejects the write. The Keychain entry cannot be looked at safely from here (its service
// name is Claude Code's own and not documented, and reading it would put a secret in this process), so on macOS a missing
// file is "unknown", not "signed out": the turn goes on and Claude Code itself reports a sign-in error, which is what the
// owner needs to see. A present file with a token is still a yes.
import { closeSync, constants, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataPaths } from './env.ts';

/** What the owner is told when there is no sign-in: `/claude-login` is this extension's command (`/login` is pi's own). */
export const NOT_SIGNED_IN = 'Not signed in to Claude for pi-provider-claude. Run /claude-login to sign in with your Claude subscription.';

/**
 * Whether `text` is Claude Code's own answer to a request made without a sign-in ("Not logged in · Please run /login", as
 * its `result` event says it). The one way turns and web tools recognize it, so each tells the owner `NOT_SIGNED_IN` instead.
 */
export const isNotLoggedIn = (text: unknown): boolean => typeof text === 'string' && /^\s*Not logged in\b/i.test(text);

/** What the checks here can be told about the system, for tests. */
export interface System {
  /** The Node platform (default: this system's). */
  platform?: string;
  /** The open flag that refuses a link (default: `O_NOFOLLOW`, which Windows does not have). */
  noFollow?: number;
}

/**
 * Whether Claude Code's folder holds a sign-in, read from the file it keeps it in (`.credentials.json`, its
 * `claudeAiOauth` entry). Only whether a token is present is read; a link is never followed, and nothing of the file
 * is kept or logged. A yes only: on macOS the sign-in may be in the Keychain (see above), and `signInState` says so.
 */
export function signedIn(paths: DataPaths, system: System = {}): boolean {
  return signInState(paths, system) === true;
}

/** Whether the sign-in has run out: its refresh token's expiry (Claude Code's `refreshTokenExpiresAt`, ms) is past. */
export function signInExpired(paths: DataPaths, now = Date.now()): boolean {
  try {
    const oauth = JSON.parse(readFileSync(join(paths.configDir, '.credentials.json'), 'utf8'))?.claudeAiOauth;
    return typeof oauth?.refreshTokenExpiresAt === 'number' && oauth.refreshTokenExpiresAt < now;
  } catch {
    return false;
  }
}

/**
 * The sign-in: yes when the file holds a token, no when it does not say so (Linux and Windows), and `unknown` when the file
 * is there but cannot be read or understood, or, on macOS, whenever it holds no token: the Keychain may.
 */
export function signInState(paths: DataPaths, system: System = {}): boolean | 'unknown' {
  const state = fileState(paths, system.noFollow ?? constants.O_NOFOLLOW ?? 0);
  return state === false && (system.platform ?? process.platform) === 'darwin' ? 'unknown' : state;
}

function fileState(paths: DataPaths, noFollow: number): boolean | 'unknown' {
  const file = join(paths.configDir, '.credentials.json');
  let text: string;
  try {
    // Where a link cannot be refused at open (Windows has no O_NOFOLLOW), the entry is looked at first.
    if (!noFollow && lstatSync(file).isSymbolicLink()) return 'unknown';
    const fd = openSync(file, constants.O_RDONLY | noFollow);
    try { text = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : 'unknown';
  }
  try {
    const oauth = JSON.parse(text)?.claudeAiOauth;
    return nonEmpty(oauth?.accessToken) || nonEmpty(oauth?.refreshToken);
  } catch {
    return 'unknown';
  }
}

const nonEmpty = (value: unknown) => typeof value === 'string' && value !== '';
