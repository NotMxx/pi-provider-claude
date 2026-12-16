// What `npm publish` would ship, and the fields pi and npm read. npm does not read .git/info/exclude, so without a
// `files` list it would also pack local notes that git ignores.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

test('the package ships the extension and its documents, nothing else', () => {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: process.platform === 'win32',
  });
  const parsed = JSON.parse(output);
  // npm 12 keys the result by package name; earlier versions return a list.
  const [packed] = Array.isArray(parsed) ? parsed : Object.values(parsed) as { files: { path: string }[] }[];
  const paths = packed.files.map((file: { path: string }) => file.path);
  const sources = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], { cwd: root, encoding: 'utf8' })
    .split('\n').filter(Boolean);
  const documents = ['CHANGELOG.md', 'LICENSE', 'README.md', 'package.json'];

  assert.deepEqual(paths.filter((path: string) => !path.startsWith('src/') && !documents.includes(path)), []);
  assert.deepEqual(paths.filter((path: string) => path.startsWith('src/')).sort(), sources.sort());
  for (const path of ['LICENSE', 'README.md', 'package.json']) assert.ok(paths.includes(path), `${path} is not packed`);
});

test('pi can load the package and its gallery can find it', () => {
  assert.deepEqual(pkg.pi.extensions, ['./src/extension.ts']);
  assert.ok(pkg.keywords?.includes('pi-package'));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
});
