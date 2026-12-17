// Ending a Claude Code process together with what it started. POSIX signals a process group for that (a process started
// `detached` leads its own); Windows has no groups to signal, and `child.kill()` ends only the process itself, so there
// `taskkill /T` ends the tree.
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { windowsProgram } from './env.ts';

/** Whether a process with this pid exists: a signal of 0 only checks. A process another user owns answers EPERM and counts as alive. */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface KillOptions {
  /** The signal on POSIX (default `SIGKILL`); Windows has only the one end. */
  signal?: NodeJS.Signals;
  /** The process leads its own group (it was started `detached`): on POSIX the whole group gets the signal. */
  group?: boolean;
  /** The Node platform (default: this system's). */
  platform?: string;
  /** For tests: starts `taskkill` (default: `child_process.spawn`). */
  spawn?: typeof nodeSpawn;
  /** Where Windows is (its `SystemRoot`) for the path of `taskkill` (default: this process's environment). */
  env?: NodeJS.ProcessEnv;
}

/** Ends `child`, and what it started where the system lets it be told: never throws, whether or not the process is already gone. */
export function killTree(child: ChildProcess, options: KillOptions = {}): void {
  const platform = options.platform ?? process.platform;
  const signal = options.signal ?? 'SIGKILL';
  if (platform === 'win32') {
    const fallback = once(() => { try { child.kill(); } catch { /* already gone */ } });
    if (child.pid === undefined) return fallback(); // it never started
    // One that already ended has no tree to end, and its pid may by now be another process's: taskkill would end that one.
    if (child.exitCode != null || child.signalCode != null) return;
    try {
      // The program of Windows itself, by its full path: a bare name is looked for in the working folder first.
      const taskkill = (options.spawn ?? nodeSpawn)(windowsProgram('taskkill.exe', options.env), ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      // A taskkill that fails (the process is gone, or it is not found) still leaves the process itself to end.
      taskkill.on('error', fallback);
      taskkill.on('exit', (code) => { if (code !== 0) fallback(); });
    } catch {
      fallback();
    }
    return;
  }
  try {
    if (options.group && child.pid !== undefined) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // Already gone, or never started.
  }
}

function once(fn: () => void): () => void {
  let done = false;
  return () => { if (!done) { done = true; fn(); } };
}
