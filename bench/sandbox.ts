// The bubblewrap sandbox the measuring half of the benchmark runs in: no network but loopback, a read-only view of the system,
// no view of the real home folder, an empty environment, and only the folders it is given.
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';

/** Whether bubblewrap can build the sandbox here (it needs unprivileged user namespaces). */
export function sandboxAvailable(): boolean {
  return spawnSync('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true'], { stdio: 'ignore' }).status === 0;
}

/**
 * The command that runs `argv` with no network but loopback, no view of the home folder, an empty environment and only these folders,
 * and the folder of the running node (`node`: its path), read-only: a node under a home folder (nvm, fnm) would be hidden by the empty /home.
 */
export function sandboxed(argv: string[], readonly: string[], writable: string[], node = process.execPath): { command: string; args: string[] } {
  const nodeDir = dirname(node);
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/home', '--tmpfs', '/root', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', '--tmpfs', '/run'];
  for (const dir of new Set([...readonly, nodeDir])) args.push('--ro-bind', dir, dir);
  for (const dir of writable) args.push('--bind', dir, dir);
  args.push('--clearenv', '--setenv', 'PATH', `${nodeDir}:/usr/bin:/bin`, '--setenv', 'HOME', '/tmp/bench-home', ...argv);
  return { command: 'bwrap', args };
}
