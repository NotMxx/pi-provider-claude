import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { signedIn, signInState } from '../src/account.ts';
import { claudeEnv, dataDir, dataPaths } from '../src/env.ts';
import { POSIX_ONLY } from './fixtures/platform.ts';
import { scratch as tempDir } from './fixtures/scratch.ts';

function scratch() {
  return dataPaths(tempDir('ppc-account-'));
}

function credentials(paths: ReturnType<typeof scratch>, value: unknown) {
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, '.credentials.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

test('the data folder is under pi\'s agent folder, follows PI_CODING_AGENT_DIR, and PI_PROVIDER_CLAUDE_DATA overrides it', { skip: POSIX_ONLY && 'the paths it compares are written with POSIX separators' }, () => {
  assert.equal(dataDir({}), join(homedir(), '.pi', 'agent', 'pi-provider-claude'));
  assert.equal(dataDir({ PI_CODING_AGENT_DIR: '/agent' }), '/agent/pi-provider-claude');
  assert.equal(dataDir({ PI_CODING_AGENT_DIR: '~/elsewhere' }), join(homedir(), 'elsewhere', 'pi-provider-claude'));
  assert.equal(dataDir({ PI_CODING_AGENT_DIR: '/agent', PI_PROVIDER_CLAUDE_DATA: '/tmp/x' }), '/tmp/x');
  assert.deepEqual(dataPaths('/d'), {
    data: '/d', binDir: '/d/bin', configDir: '/d/claude-code', workDir: '/d/work', runDir: '/d/run', tmpDir: '/d/tmp', contextDir: '/d/context', transcriptDir: '/d/transcripts', traceDir: '/d/trace',
  });
});

test('claudeEnv passes only the minimal passthrough, the switches and the extension\'s own config folder', () => {
  const env = claudeEnv(dataPaths('/d'), { EXTRA: '1' }, {
    PATH: '/bin', HOME: '/h', HTTPS_PROXY: 'http://p', ANTHROPIC_API_KEY: 'secret', AWS_SECRET_ACCESS_KEY: 's', CLAUDE_CONFIG_DIR: '/home/me/.claude',
  });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HOME, '/h');
  assert.equal(env.HTTPS_PROXY, 'http://p');
  assert.equal(env.ANTHROPIC_API_KEY, undefined, 'no other credentials');
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, dataPaths('/d').configDir, 'never the owner\'s ~/.claude');
  assert.equal(env.DISABLE_AUTOUPDATER, '1');
  assert.equal(env.DISABLE_AUTO_COMPACT, '1');
  assert.equal(env.EXTRA, '1');
});

test('claudeEnv on Windows passes what Windows programs need to find their files, whatever the case of its names, and still no other credentials', () => {
  const from = {
    Path: 'C:\\Windows\\System32', PATHEXT: '.EXE;.CMD', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe', USERPROFILE: 'C:\\Users\\me',
    appdata: 'C:\\Users\\me\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', TEMP: 'C:\\Temp', TMP: 'C:\\Temp', 'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    USERNAME: 'me', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe', HTTPS_PROXY: 'http://p',
    ANTHROPIC_API_KEY: 'secret', GITHUB_TOKEN: 'secret', AWS_SECRET_ACCESS_KEY: 's', CLAUDE_CONFIG_DIR: 'C:\\Users\\me\\.claude',
  };
  const env = claudeEnv(dataPaths('/d'), {}, from, 'win32');
  assert.equal(env.PATH, 'C:\\Windows\\System32', 'Path is found as PATH');
  for (const [name, value] of Object.entries({ PATHEXT: '.EXE;.CMD', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe', USERPROFILE: 'C:\\Users\\me', APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', TEMP: 'C:\\Temp', TMP: 'C:\\Temp', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', USERNAME: 'me', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe', HTTPS_PROXY: 'http://p' })) {
    assert.equal(env[name], value, name);
  }
  for (const secret of ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY']) assert.equal(env[secret], undefined, secret);
  assert.equal(env.CLAUDE_CONFIG_DIR, dataPaths('/d').configDir, 'the extension\'s own folder, never the owner\'s');
  assert.equal(env.DISABLE_AUTOUPDATER, '1', 'the switches are the same');
  assert.equal(claudeEnv(dataPaths('/d'), {}, { path: 'x' }, 'linux').PATH, undefined, 'on Linux names are exact: "path" is not PATH');
});

test('claudeEnv on macOS also passes the user name; on Linux the passthrough is unchanged', () => {
  const from = { PATH: '/bin', HOME: '/h', USER: 'me', LOGNAME: 'me', SystemRoot: 'C:\\Windows', APPDATA: 'x', ANTHROPIC_API_KEY: 'secret' };
  const mac = claudeEnv(dataPaths('/d'), {}, from, 'darwin');
  assert.deepEqual([mac.PATH, mac.HOME, mac.USER, mac.LOGNAME], ['/bin', '/h', 'me', 'me']);
  assert.equal(mac.SystemRoot, undefined);
  assert.equal(mac.ANTHROPIC_API_KEY, undefined);
  const linux = claudeEnv(dataPaths('/d'), {}, from, 'linux');
  assert.deepEqual([linux.PATH, linux.HOME, linux.USER, linux.LOGNAME, linux.SystemRoot, linux.APPDATA], ['/bin', '/h', undefined, undefined, undefined, undefined]);
});

test('a leading ~\\ is the home folder on Windows only', () => {
  assert.equal(dataDir({ PI_CODING_AGENT_DIR: '~\\elsewhere' }, 'win32'), join(homedir(), 'elsewhere', 'pi-provider-claude'));
  assert.equal(dataDir({ PI_CODING_AGENT_DIR: '~/elsewhere' }, 'win32'), join(homedir(), 'elsewhere', 'pi-provider-claude'));
  assert.equal(dataDir({ PI_CODING_AGENT_DIR: '~\\elsewhere' }, 'linux'), join('~\\elsewhere', 'pi-provider-claude'), 'a folder that happens to be named so on Linux is left alone');
});

test('signedIn reads a non-empty access or refresh token, and nothing else', () => {
  const paths = scratch();
  assert.equal(signedIn(paths), false);
  assert.equal(signInState(paths), false);
  credentials(paths, { claudeAiOauth: { accessToken: 'a' } });
  assert.equal(signedIn(paths), true);
  credentials(paths, { claudeAiOauth: { accessToken: '', refreshToken: 'r' } });
  assert.equal(signedIn(paths), true);
  credentials(paths, { claudeAiOauth: { accessToken: '', refreshToken: 7 } });
  assert.equal(signedIn(paths), false);
  credentials(paths, { other: { accessToken: 'a' } });
  assert.equal(signedIn(paths), false);
  credentials(paths, 'not json');
  assert.equal(signedIn(paths), false);
  assert.equal(signInState(paths), 'unknown', 'a file that cannot be understood is unknown, not signed out');
});

test('signedIn does not follow a symbolic link', { skip: process.platform === 'win32' && 'creating a symbolic link needs a privilege on Windows' }, () => {
  const paths = scratch();
  const elsewhere = join(paths.data, 'elsewhere.json');
  writeFileSync(elsewhere, JSON.stringify({ claudeAiOauth: { accessToken: 'a' } }));
  mkdirSync(paths.configDir, { recursive: true });
  symlinkSync(elsewhere, join(paths.configDir, '.credentials.json'));
  assert.equal(signedIn(paths), false);
});

test('on macOS no file is not "signed out": Claude Code keeps the sign-in in the Keychain, which is never read here, so it is unknown', () => {
  const paths = scratch();
  const mac = { platform: 'darwin' };
  assert.equal(signInState(paths, mac), 'unknown', 'no file');
  assert.equal(signedIn(paths, mac), false, 'and signedIn, which is only a yes, says no');
  credentials(paths, { claudeAiOauth: { accessToken: 'a' } });
  assert.equal(signInState(paths, mac), true, 'the file Claude Code falls back to when the Keychain rejects the write');
  credentials(paths, { claudeAiOauth: { accessToken: '', refreshToken: '' } });
  assert.equal(signInState(paths, mac), 'unknown', 'a file with no token says nothing of the Keychain');
  credentials(paths, 'not json');
  assert.equal(signInState(paths, mac), 'unknown');
});

test('on Linux and Windows the credentials file alone says whether the owner is signed in', () => {
  for (const platform of ['linux', 'win32']) {
    const paths = scratch();
    assert.equal(signInState(paths, { platform }), false, `${platform}: no file`);
    credentials(paths, { claudeAiOauth: { accessToken: 'a' } });
    assert.equal(signInState(paths, { platform }), true, platform);
    credentials(paths, { claudeAiOauth: {} });
    assert.equal(signInState(paths, { platform }), false, `${platform}: a file with no token`);
  }
});

test('the sign-in check never runs a command or reads a token out: only the file in the config folder is opened', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'account.ts'), 'utf8').replace(/\/\/.*$|\/\*[^]*?\*\//gm, '');
  assert.doesNotMatch(source, /child_process|execFile|spawn|security|keychain/i);
});

test('without O_NOFOLLOW (Windows) a link is still not followed', { skip: process.platform === 'win32' && 'creating a symbolic link needs a privilege on Windows' }, () => {
  const paths = scratch();
  const elsewhere = join(paths.data, 'elsewhere.json');
  writeFileSync(elsewhere, JSON.stringify({ claudeAiOauth: { accessToken: 'a' } }));
  mkdirSync(paths.configDir, { recursive: true });
  symlinkSync(elsewhere, join(paths.configDir, '.credentials.json'));
  assert.equal(signInState(paths, { noFollow: 0 }), 'unknown', 'the system that cannot refuse a link at open looks at the entry first');
  assert.equal(signInState(paths, { platform: 'win32', noFollow: 0 }), 'unknown');
});
