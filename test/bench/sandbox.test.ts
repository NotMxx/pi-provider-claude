// The sandbox command line (bench/sandbox.ts): the folder of the running node is mounted read-only, so that a node under a
// home folder (nvm, fnm), which the empty /home would hide, still starts.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { sandboxAvailable, sandboxed } from '../../bench/sandbox.ts';

const NVM = '/home/dev/.nvm/versions/node/v22.19.0/bin';
const mounts = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [[args[i + 1], args[i + 2]]] : []));

test('the folder of the running node is mounted read-only after /home is emptied', () => {
  const { command, args } = sandboxed(['node', 'x.ts'], ['/src/checkout'], ['/scratch/out'], `${NVM}/node`);
  assert.equal(command, 'bwrap');
  const home = args.indexOf('--tmpfs');
  assert.equal(args[home + 1], '/home');
  const bind = args.findIndex((a, i) => a === '--ro-bind' && args[i + 1] === NVM);
  assert.ok(bind > home, 'the mount comes after the tmpfs that would hide it');
  assert.equal(args[bind + 2], NVM);
  assert.equal(args[args.indexOf('--setenv') + 2].split(':')[0], NVM, 'and it is first in PATH');
});

test('the folder is mounted once, also when the caller lists it', () => {
  const { args } = sandboxed(['node'], [NVM, '/src/checkout'], [], `${NVM}/node`);
  assert.equal(mounts(args, '--ro-bind').filter(([from]) => from === NVM).length, 1);
});

test('the rest of the command line is as before: system read-only, no network, listed folders, empty environment, then the command', () => {
  const { args } = sandboxed(['node', 'measure.ts', 'plan.json'], ['/src/checkout'], ['/scratch/out'], '/usr/bin/node');
  assert.deepEqual(args.slice(0, 3), ['--unshare-all', '--die-with-parent', '--new-session']);
  assert.deepEqual(mounts(args, '--ro-bind').slice(0, 2), [['/', '/'], ['/src/checkout', '/src/checkout']]);
  assert.deepEqual(mounts(args, '--bind'), [['/scratch/out', '/scratch/out']]);
  assert.deepEqual(mounts(args, '--tmpfs').map(([dir]) => dir), ['/home', '/root', '/tmp', '/var/tmp', '/run']);
  assert.ok(args.includes('--clearenv'));
  assert.deepEqual(args.slice(-3), ['node', 'measure.ts', 'plan.json']);
  assert.deepEqual(args.slice(args.indexOf('--setenv'), args.indexOf('--setenv') + 3), ['--setenv', 'PATH', '/usr/bin:/usr/bin:/bin']);
});

test('a node whose folder is hidden by the empty /tmp starts in the sandbox only with the mount', { skip: !sandboxAvailable() && 'bubblewrap is not available here' }, (t) => {
  if (process.execPath.startsWith(tmpdir())) return t.skip('this node already lives under the temp folder');
  const dir = mkdtempSync(join(tmpdir(), 'ppc-bench-node-'));
  try {
    // A copy, not a link: a link's target could itself be under a folder the sandbox hides (a node of nvm under /home).
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    copyFileSync(process.execPath, join(bin, 'node'));
    chmodSync(join(bin, 'node'), 0o755);
    const probe = ['-e', 'console.log("alive")'];
    const without = sandboxed([join(bin, 'node'), ...probe], [], [], '/usr/bin/node');
    const hidden = spawnSync(without.command, without.args, { encoding: 'utf8' });
    assert.notEqual(hidden.status, 0, 'without the mount the node is not there');
    assert.match(hidden.stderr, /No such file or directory/, hidden.stderr);
    const withMount = sandboxed([join(bin, 'node'), ...probe], [], [], join(bin, 'node'));
    const result = spawnSync(withMount.command, withMount.args, { encoding: 'utf8' });
    assert.equal(result.stdout.trim(), 'alive', result.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
