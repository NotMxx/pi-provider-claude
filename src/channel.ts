// Where this plugin was installed from, for `/claude-status`: a git checkout follows main (`pi update` pulls it), an npm
// install follows the published releases, anything else is a folder. Git is read from its files; no git process runs.
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The folder of this package: the parent of `src/`. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** The git directory of a checkout at `root`: `.git` itself, or where a `.git` file (a linked worktree) points. */
function gitDir(root: string): string | undefined {
  const dotGit = join(root, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
  } catch {
    return undefined;
  }
  const target = /^gitdir: (.+)$/m.exec(read(dotGit) ?? '')?.[1]?.trim();
  return target === undefined ? dotGit : isAbsolute(target) ? target : resolve(root, target);
}

/** The commit `ref` points to, from a loose ref or packed-refs, in the worktree's own directory or the shared one. */
function refCommit(dir: string, ref: string): string | undefined {
  const common = read(join(dir, 'commondir'))?.trim();
  const dirs = common ? [dir, isAbsolute(common) ? common : resolve(dir, common)] : [dir];
  for (const d of dirs) {
    const loose = read(join(d, ref))?.trim();
    if (loose && /^[0-9a-f]{40,64}$/.test(loose)) return loose;
    for (const line of (read(join(d, 'packed-refs')) ?? '').split('\n')) {
      const [sha, name] = line.trim().split(' ');
      if (name === ref && sha && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
    }
  }
  return undefined;
}

/** `main @ 0123456`, `0123456` for a detached checkout, or undefined when the files do not say. */
function gitState(dir: string): string | undefined {
  const head = read(join(dir, 'HEAD'))?.trim();
  if (!head) return undefined;
  if (/^[0-9a-f]{40,64}$/.test(head)) return head.slice(0, 7);
  const ref = /^ref: (refs\/heads\/(.+))$/.exec(head);
  if (!ref) return undefined;
  const sha = refCommit(dir, ref[1]!);
  return sha ? `${ref[2]} @ ${sha.slice(0, 7)}` : ref[2];
}

/** One line naming the package, its version and where it was installed from. */
export function installSource(root: string = PACKAGE_ROOT): string {
  let version: string | undefined;
  try {
    const parsed = JSON.parse(read(join(root, 'package.json')) ?? '') as { version?: unknown };
    if (typeof parsed.version === 'string') version = parsed.version;
  } catch {
    version = undefined;
  }
  const name = `pi-provider-claude ${version ?? '(version unknown)'}`;
  const git = gitDir(root);
  if (git !== undefined) {
    const state = gitState(git);
    return state ? `${name} from git: ${state}` : `${name} from git`;
  }
  if (`${sep}${root}${sep}`.includes(`${sep}node_modules${sep}`)) return `${name} from npm (releases)`;
  return `${name} from the folder ${root}`;
}
