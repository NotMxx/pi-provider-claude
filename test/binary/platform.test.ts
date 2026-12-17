// Which system the binary is for, how a start time is read, and the programs the extension starts to read it.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptTest as test } from '../fixtures/platform.ts';
import { test as nodeTest } from 'node:test';
import { spawnSync } from 'node:child_process';
import { PLATFORMS } from '../../scripts/pin-claude-code.ts';
import { binaryName, binaryPath, claudePlatform, ensureBinary, experimentalNote, startTimeOf, PINNED } from '../../src/binary.ts';
import { CLAUDE_CODE_VERSION, dataPaths } from '../../src/env.ts';
import { fakePackage } from '../fixtures/tarball.ts';
import { scratch, stubFetch, deadPid } from '../fixtures/binary-store.ts';

/** An `exec` that answers `text` and records its program, arguments and environment. */
function execAnswering(text: string) {
  const calls: { file: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  return { calls, exec: ((file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => { calls.push({ file, args, env: options.env }); return text; }) as any };
}

// The values themselves are checked where they matter: `npm run conformance` downloads the pin and checks it against
// them, and the pin script (scripts/pin-claude-code.ts) writes them from Anthropic's signed manifest.
nodeTest('PINNED holds an npm integrity and the sizes of every platform package of the pinned Claude Code: Linux, macOS and Windows', () => {
  assert.match(CLAUDE_CODE_VERSION, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(PINNED).sort(), [...PLATFORMS].sort(), 'the platforms the pin script pins');
  for (const pin of Object.values(PINNED)) {
    assert.match(pin.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    assert.ok(Number.isSafeInteger(pin.bytes) && pin.bytes! > 0 && Number.isSafeInteger(pin.unpacked) && pin.unpacked! > pin.bytes!);
  }
});

nodeTest('claudePlatform names x64 and arm64 Linux, macOS and Windows, and refuses anything else', () => {
  assert.equal(claudePlatform('linux', 'x64', false), 'linux-x64');
  assert.equal(claudePlatform('linux', 'arm64', false), 'linux-arm64');
  assert.equal(claudePlatform('darwin', 'arm64', false), 'darwin-arm64');
  assert.equal(claudePlatform('darwin', 'x64', false), 'darwin-x64');
  assert.equal(claudePlatform('win32', 'x64', false), 'win32-x64');
  assert.equal(claudePlatform('win32', 'arm64', false), 'win32-arm64');
  assert.throws(() => claudePlatform('linux', 'x64', true), /musl.*linux-x64, linux-arm64/);
});

nodeTest('claudePlatform refuses what has no package (musl, 32-bit, other systems) with a clear error naming what is supported', () => {
  const supported = /this extension supports linux-x64, linux-arm64, darwin-arm64, darwin-x64, win32-x64, win32-arm64$/;
  assert.throws(() => claudePlatform('linux', 'arm64', true), (e: Error) => /^Claude Code is not available for linux-arm64-musl; /.test(e.message) && supported.test(e.message));
  assert.throws(() => claudePlatform('win32', 'ia32', false), (e: Error) => /not available for win32-ia32;/.test(e.message) && supported.test(e.message));
  assert.throws(() => claudePlatform('freebsd', 'x64', false), (e: Error) => /not available for freebsd-x64;/.test(e.message) && supported.test(e.message));
  assert.throws(() => claudePlatform('darwin', 'x64', true), /darwin-x64-musl/, 'musl names a Linux libc: it never counts for macOS');
});

nodeTest('macOS and Windows are one short line of "experimental" where install is reported; Linux says nothing', () => {
  assert.equal(experimentalNote('linux-x64'), undefined);
  assert.equal(experimentalNote('linux-arm64'), undefined);
  assert.equal(experimentalNote('darwin-arm64'), 'macOS support is experimental (Linux is the stable platform): please report problems.');
  assert.equal(experimentalNote('darwin'), experimentalNote('darwin-x64'), 'a Node platform names it too');
  assert.equal(experimentalNote('win32-x64'), 'Windows support is experimental (Linux is the stable platform): please report problems.');
  for (const platform of ['darwin-arm64', 'win32-arm64']) assert.ok(!experimentalNote(platform)!.includes('\n') && experimentalNote(platform)!.length < 100);
});

test('ensureBinary says a platform is experimental before it asks for the download, once, and only for macOS and Windows', async () => {
  for (const [platform, note] of [['darwin-arm64', 'macOS support is experimental (Linux is the stable platform): please report problems.'], ['win32-arm64', 'Windows support is experimental (Linux is the stable platform): please report problems.'], ['linux-x64', undefined]] as const) {
    const paths = scratch();
    const pkg = fakePackage({ platform });
    const said: string[] = [];
    const asked: string[] = [];
    await ensureBinary(paths, { fetch: stubFetch(pkg.tgz).fetch, platform, pinned: { [platform]: { integrity: pkg.integrity } }, say: (t) => said.push(t), confirm: async (q) => { asked.push(said.join('|')); return true; } });
    assert.deepEqual(said, [...(note ? [note] : []), `Downloading Claude Code ${CLAUDE_CODE_VERSION} (${platform})…`, `Claude Code ${CLAUDE_CODE_VERSION} is ready.`], platform);
    assert.deepEqual(asked, [note ?? ''], 'the line is out before the question');
  }
});

nodeTest('the binary is claude.exe on Windows and claude elsewhere', () => {
  const paths = dataPaths('/data');
  assert.equal(binaryName('win32'), 'claude.exe');
  assert.equal(binaryName('win32-arm64'), 'claude.exe');
  for (const platform of ['linux', 'linux-x64', 'darwin', 'darwin-arm64']) assert.equal(binaryName(platform), 'claude');
  assert.equal(binaryName(), process.platform === 'win32' ? 'claude.exe' : 'claude');
  assert.equal(binaryPath(paths, CLAUDE_CODE_VERSION, 'win32-x64'), join('/data', 'bin', CLAUDE_CODE_VERSION, 'claude.exe'));
  assert.equal(binaryPath(paths, CLAUDE_CODE_VERSION, 'darwin-arm64'), join('/data', 'bin', CLAUDE_CODE_VERSION, 'claude'));
});

nodeTest('startTimeOf asks macOS\'s ps and Windows\'s PowerShell for a process\'s start, as digits, and says nothing it cannot read', () => {
  const asked: [string, string[]][] = [];
  const answer = (text: string | Error) => (file: string, args: string[]) => { asked.push([file, args]); if (text instanceof Error) throw text; return text; };
  const at = Date.parse('2026-12-16T14:31:00Z');
  assert.equal(startTimeOf(123, 'darwin', answer('Wed Dec 16 14:31:00 2026\n')), String(Math.floor(at / 1000)));
  assert.deepEqual(asked[0], ['/bin/ps', ['-o', 'lstart=', '-p', '123']]);
  assert.equal(startTimeOf(123, 'win32', answer('134100000000000000\r\n'), { SystemRoot: 'C:\\Windows' }), '134100000000000000');
  assert.equal(asked[1]![0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.ok(asked[1]![1].includes('-NoProfile') && asked[1]![1].at(-1)!.includes('-Id 123') && asked[1]![1].at(-1)!.includes('StartTime'));
  for (const bad of ['', '\n', 'not a date', 'Fri Foo 99 99:99:99 20xx']) assert.equal(startTimeOf(123, 'darwin', answer(bad)), undefined, JSON.stringify(bad));
  assert.equal(startTimeOf(123, 'win32', answer('Get-Process : Cannot find a process\n')), undefined);
  assert.equal(startTimeOf(123, 'darwin', answer(new Error('no ps'))), undefined);
  assert.equal(startTimeOf(123, 'win32', answer(new Error('access denied'))), undefined);
  const before = asked.length;
  assert.equal(startTimeOf(123, 'linux', answer('x')), undefined, 'Linux reads /proc, never a command');
  assert.equal(startTimeOf(0, 'darwin', answer('x')), undefined);
  assert.equal(startTimeOf(1.5, 'win32', answer('x')), undefined, 'only a whole pid is ever put in a command');
  assert.equal(asked.length, before);
});

test('startTimeOf with the real ps tells a live process from one that is gone (ps -o lstart= is the same on Linux)', { skip: (!existsSync('/bin/ps') || spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)]).status !== 0) && 'ps cannot print a start time here' }, () => {
  const mine = startTimeOf(process.pid, 'darwin');
  assert.match(mine!, /^\d{9,}$/);
  assert.equal(startTimeOf(process.pid, 'darwin'), mine, 'stable for one process');
  assert.equal(startTimeOf(deadPid(), 'darwin'), undefined, 'a process that is gone has none');
});

nodeTest('the programs startTimeOf runs are /bin/ps and the PowerShell of the SystemRoot (C:\\Windows when it is missing or relative), never a name looked up in the working folder or the PATH', () => {
  const mac = execAnswering('Wed Dec 16 14:31:00 2026');
  startTimeOf(123, 'darwin', mac.exec, { PATH: '/evil' });
  assert.equal(mac.calls[0]!.file, '/bin/ps');
  const powershell = (env: NodeJS.ProcessEnv) => {
    const win = execAnswering('134100000000000000');
    startTimeOf(123, 'win32-x64', win.exec, env);
    return win.calls[0]!;
  };
  assert.equal(powershell({ SystemRoot: 'D:\\WINNT' }).file, 'D:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(powershell({ SYSTEMROOT: 'E:\\Win' }).file, 'E:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  for (const env of [{}, { SystemRoot: '.' }, { SystemRoot: 'evil' }, { PATH: 'C:\\evil' }]) assert.equal(powershell(env).file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', JSON.stringify(env));
  assert.equal(powershell({ SystemRoot: 'D:\\WINNT', windir: 'D:\\WINNT', SECRET: 'x' }).env.SystemRoot, 'D:\\WINNT', 'PowerShell is given where Windows is');
  assert.equal(powershell({ SystemRoot: 'D:\\WINNT', SECRET: 'x' }).env.SECRET, undefined, 'and nothing else of the environment');
});

nodeTest('no program the extension starts is a bare name: every first argument of spawn, execFile and exec in src is a full path', () => {
  const calls: string[] = [];
  for (const name of readdirSync(new URL('../../src', import.meta.url), { recursive: true }) as string[]) {
    if (!name.endsWith('.ts')) continue;
    const text = readFileSync(new URL(`../../src/${name}`, import.meta.url), 'utf8');
    for (const match of text.matchAll(/\b(?:\w*[sS]pawn\w*|execFile\w*|exec\w*|fork)\)?\(\s*(['"`])([^'"`]*)\1/g)) calls.push(`${name}: ${match[2]}`);
  }
  for (const call of calls) assert.match(call.split(': ')[1]!, /^\//, `${call} is not a full path`);
});

nodeTest('a start time does not depend on the time zone of the process: ps runs with TZ=UTC and its answer is read as UTC', () => {
  const zone = process.env.TZ;
  try {
    const seen = new Set<string | undefined>();
    for (const tz of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles']) {
      process.env.TZ = tz;
      const ps = execAnswering('Wed Dec 16 14:31:00 2026');
      seen.add(startTimeOf(123, 'darwin', ps.exec));
      assert.equal(ps.calls[0]!.env.TZ, 'UTC', tz);
    }
    assert.deepEqual([...seen], [String(Date.UTC(2026, 11, 16, 14, 31, 0) / 1000)]);
    // A day of one digit is padded with a blank, as ps writes it.
    assert.equal(startTimeOf(123, 'darwin', execAnswering('Wed Dec  2 04:05:06 2026\n').exec), String(Date.UTC(2026, 11, 2, 4, 5, 6) / 1000));
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});
