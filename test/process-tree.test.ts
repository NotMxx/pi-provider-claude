// Ending a Claude Code process: on Windows the process and what it started (taskkill), elsewhere the signal, or the whole
// process group for a process that was started in its own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { killTree } from '../src/process-tree.ts';

/** A child process that records how it was killed, and a `spawn` that records the commands and hands out controllable ones. */
function fakes(pid: number | null = 4242) {
  const killed: (string | number | undefined)[] = [];
  const child = { pid: pid ?? undefined, kill: (signal?: string | number) => { killed.push(signal); return true; } } as any;
  const commands: { file: string; args: string[]; options: any; process: EventEmitter }[] = [];
  const fakeSpawn = ((file: string, args: string[], options: any) => {
    const process = new EventEmitter();
    commands.push({ file, args, options, process });
    return process;
  }) as any;
  return { child, killed, commands, spawn: fakeSpawn };
}

test('on Windows the process and everything it started are ended with taskkill, hidden', () => {
  const f = fakes();
  killTree(f.child, { platform: 'win32', spawn: f.spawn });
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0]!.file, 'C:\\Windows\\System32\\taskkill.exe', 'by its full path, never looked for by name');
  assert.deepEqual(f.commands[0]!.args, ['/pid', '4242', '/T', '/F']);
  assert.deepEqual(f.commands[0]!.options, { stdio: 'ignore', windowsHide: true });
  f.commands[0]!.process.emit('exit', 0);
  assert.deepEqual(f.killed, [], 'taskkill did it');
});

test('taskkill is the one under the SystemRoot of the environment (any case of its name), and C:\\Windows when that is missing or not an absolute path: never a name looked up in the working folder or the PATH', () => {
  const file = (env: NodeJS.ProcessEnv) => {
    const f = fakes();
    killTree(f.child, { platform: 'win32', spawn: f.spawn, env });
    return f.commands[0]!.file;
  };
  assert.equal(file({ SystemRoot: 'D:\\WINNT' }), 'D:\\WINNT\\System32\\taskkill.exe');
  assert.equal(file({ SYSTEMROOT: 'E:\\Win\\' }), 'E:\\Win\\System32\\taskkill.exe');
  for (const env of [{}, { SystemRoot: '' }, { SystemRoot: '.' }, { SystemRoot: 'Windows' }, { SystemRoot: '..\\evil' }, { SystemRoot: 'C:evil' }, { Path: 'C:\\evil' }]) {
    assert.equal(file(env), 'C:\\Windows\\System32\\taskkill.exe', JSON.stringify(env));
  }
});

test('on Windows a process that already ended is not taskkilled (its pid may be another process\'s by now), whether it exited or was ended by a signal', () => {
  for (const ended of [{ exitCode: 0, signalCode: null }, { exitCode: 1, signalCode: null }, { exitCode: null, signalCode: 'SIGTERM' }]) {
    const f = fakes();
    Object.assign(f.child, ended);
    killTree(f.child, { platform: 'win32', spawn: f.spawn });
    assert.deepEqual([f.commands.length, f.killed.length], [0, 0], JSON.stringify(ended));
  }
  const running = fakes();
  Object.assign(running.child, { exitCode: null, signalCode: null });
  killTree(running.child, { platform: 'win32', spawn: running.spawn });
  assert.equal(running.commands.length, 1, 'one that still runs is');
});

test('elsewhere a process that already ended is still signalled as before (its group may hold what it started)', () => {
  const f = fakes();
  Object.assign(f.child, { exitCode: 0, signalCode: null });
  killTree(f.child, { platform: 'darwin', spawn: f.spawn });
  assert.deepEqual(f.killed, ['SIGKILL']);
});

test('on Windows a taskkill that fails, or cannot start, falls back to ending the process itself, and a process that never started is just killed', () => {
  const failed = fakes();
  killTree(failed.child, { platform: 'win32', spawn: failed.spawn });
  failed.commands[0]!.process.emit('exit', 128);
  assert.equal(failed.killed.length, 1);
  const missing = fakes();
  killTree(missing.child, { platform: 'win32', spawn: missing.spawn });
  missing.commands[0]!.process.emit('error', new Error('spawn taskkill ENOENT'));
  missing.commands[0]!.process.emit('exit', null);
  assert.equal(missing.killed.length, 1, 'once, though both events came');
  const never = fakes(null);
  killTree(never.child, { platform: 'win32', spawn: never.spawn });
  assert.deepEqual([never.commands.length, never.killed.length], [0, 1]);
});

test('elsewhere the process gets the signal asked for, SIGKILL unless said, and no command is run', () => {
  for (const platform of ['linux', 'darwin']) {
    const f = fakes();
    killTree(f.child, { platform, spawn: f.spawn });
    killTree(f.child, { platform, spawn: f.spawn, signal: 'SIGTERM' });
    assert.deepEqual(f.killed, ['SIGKILL', 'SIGTERM'], platform);
    assert.equal(f.commands.length, 0);
  }
});

test('a process started in its own group is ended with everything in the group', { skip: process.platform === 'win32' && 'process groups are POSIX' }, async () => {
  const child = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const inner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stdout.write(inner.pid + '\\n');
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const [chunk] = await once(child.stdout!, 'data');
  const inner = Number(String(chunk).trim());
  assert.ok(Number.isInteger(inner) && inner > 0);
  const exited = once(child, 'exit');
  killTree(child, { group: true });
  await exited;
  const gone = async () => { for (let i = 0; i < 100; i++) { try { process.kill(inner, 0); } catch { return true; } await new Promise((r) => setTimeout(r, 20)); } return false; };
  assert.equal(await gone(), true, 'what it started is gone too');
});

test('a process that is already gone is not an error', { skip: process.platform === 'win32' && 'process groups are POSIX' }, async () => {
  const child = spawn(process.execPath, ['-e', '0'], { detached: true, stdio: 'ignore' });
  await once(child, 'exit');
  assert.doesNotThrow(() => killTree(child, { group: true }));
  assert.doesNotThrow(() => killTree(child));
});
