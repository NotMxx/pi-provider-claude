// How each host is started (bench/hosts.ts): the same pi arguments in both, and what Gentle Shell needs on top.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOSTS, hostLaunch } from '../../bench/hosts.ts';

const tools = { node: '/n/node', piCli: '/p/cli.js', gentleShell: '/g/bin/gentle-shell.mjs' };
const piArgs = ['-e', '/x/ext.ts', '--model', 'provider/model'];

test('the two hosts are pi and gentle-shell', () => {
  assert.deepEqual([...HOSTS], ['pi', 'gentle-shell']);
});

test('pi runs its entry file in RPC mode with no discovered extension, then the project\'s arguments, and needs no variable', () => {
  assert.deepEqual(hostLaunch('pi', tools, '/a', piArgs), { command: '/n/node', args: ['/p/cli.js', '--mode', 'rpc', '-ne', ...piArgs], env: {} });
  assert.deepEqual(hostLaunch('pi', tools, '/a', [...piArgs, '--continue']).args.slice(-1), ['--continue']);
});

test('Gentle Shell runs its launcher with everything for pi after `--`, the same arguments as pi, and the pi, home and no-setup variables', () => {
  const launch = hostLaunch('gentle-shell', tools, '/scratch/agent', [...piArgs, '--continue']);
  assert.equal(launch.command, '/n/node');
  assert.deepEqual(launch.args, ['/g/bin/gentle-shell.mjs', '--', '--mode', 'rpc', '-ne', ...piArgs, '--continue']);
  assert.deepEqual(launch.env, { GENTLE_SHELL_PI: '/p/cli.js', GENTLE_SHELL_HOME: '/scratch/agent', GENTLE_SHELL_NO_AUTO_SETUP: '1' });
  assert.deepEqual(launch.args.slice(launch.args.indexOf('--') + 1).slice(3, 3 + piArgs.length), piArgs, 'pi gets the project\'s arguments unchanged');
});

test('Gentle Shell without its launcher is an error that names it, and pi does not need it', () => {
  assert.throws(() => hostLaunch('gentle-shell', { node: '/n/node', piCli: '/p/cli.js' }, '/a', piArgs), /gentle-shell needs the path of its launcher/);
  assert.doesNotThrow(() => hostLaunch('pi', { node: '/n/node', piCli: '/p/cli.js' }, '/a', piArgs));
});
