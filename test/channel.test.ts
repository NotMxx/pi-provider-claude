// Where the plugin was installed from (git = main, npm = releases, or a folder), as /claude-status shows it.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { installSource } from '../src/channel.ts';
import { scratch } from './fixtures/scratch.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';

function packageDir(parent: string = scratch('ppc-channel-')): string {
  const root = join(parent, 'pi-provider-claude');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pi-provider-claude', version: '9.8.7-rc.6' }));
  return root;
}

test('an npm install is the release channel, with the version from package.json', () => {
  const root = packageDir(join(scratch('ppc-channel-'), 'lib', 'node_modules'));
  assert.equal(installSource(root), 'pi-provider-claude 9.8.7-rc.6 from npm (releases)');
});

test('a git checkout on a branch names the branch and the short commit, from a loose ref or packed-refs', () => {
  const loose = packageDir();
  mkdirSync(join(loose, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(loose, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(loose, '.git', 'refs', 'heads', 'main'), `${SHA}\n`);
  assert.equal(installSource(loose), 'pi-provider-claude 9.8.7-rc.6 from git: main @ 0123456');

  const packed = packageDir();
  mkdirSync(join(packed, '.git'));
  writeFileSync(join(packed, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(packed, '.git', 'packed-refs'), `# pack-refs with: peeled fully-peeled sorted\n${SHA} refs/heads/main\n`);
  assert.equal(installSource(packed), 'pi-provider-claude 9.8.7-rc.6 from git: main @ 0123456');
});

test('a detached git checkout names the commit, and a linked worktree is followed to its refs', () => {
  const detached = packageDir();
  mkdirSync(join(detached, '.git'));
  writeFileSync(join(detached, '.git', 'HEAD'), `${SHA}\n`);
  assert.equal(installSource(detached), 'pi-provider-claude 9.8.7-rc.6 from git: 0123456');

  const common = scratch('ppc-channel-git-');
  const own = join(common, 'worktrees', 'wt');
  mkdirSync(own, { recursive: true });
  mkdirSync(join(common, 'refs', 'heads'), { recursive: true });
  writeFileSync(join(common, 'refs', 'heads', 'main'), `${SHA}\n`);
  writeFileSync(join(own, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(own, 'commondir'), '../..\n');
  const worktree = packageDir();
  writeFileSync(join(worktree, '.git'), `gitdir: ${own}\n`);
  assert.equal(installSource(worktree), 'pi-provider-claude 9.8.7-rc.6 from git: main @ 0123456');
});

test('a folder that is neither npm nor git is named as a folder, and an unreadable git directory still names git', () => {
  const folder = packageDir();
  assert.equal(installSource(folder), `pi-provider-claude 9.8.7-rc.6 from the folder ${folder}`);

  const broken = packageDir();
  mkdirSync(join(broken, '.git'));
  assert.equal(installSource(broken), 'pi-provider-claude 9.8.7-rc.6 from git');

  const bare = scratch('ppc-channel-');
  assert.equal(installSource(bare), `pi-provider-claude (version unknown) from the folder ${bare}`);
});

test('the source of this checkout is read without a git process and names the package version', () => {
  assert.match(installSource(), /^pi-provider-claude \d+\.\d+\.\d+\S* from /);
});
