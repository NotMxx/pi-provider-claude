// What `npm publish` would ship, and the fields pi and npm read. npm does not read .git/info/exclude, so without a
// `files` list it would also pack local notes that git ignores.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

type Packed = { files: { path: string }[] };

/** The packed file list of what `npm pack --json` printed: a list of results, one result, or results keyed by package name (npm 12). */
function packedOf(output: string): Packed {
  const parsed = JSON.parse(output);
  const found: unknown = Array.isArray(parsed) ? parsed[0] : Array.isArray(parsed?.files) ? parsed : Object.values(parsed ?? {})[0];
  assert.ok(Array.isArray((found as Packed | undefined)?.files), `npm pack --json printed a shape this test does not know: ${output.slice(0, 200)}`);
  return found as Packed;
}

/** The files under src/ that npm should pack: git's list (tracked, or new and not ignored) in a checkout, else the folder itself (a source archive has no .git). */
function sourceFiles(): string[] {
  try {
    return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      .split('\n').filter(Boolean);
  } catch {
    return (readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => `src/${join(entry.parentPath, entry.name).slice(join(root, 'src').length + 1).split('\\').join('/')}`);
  }
}

test('the package ships the extension and its documents, nothing else', () => {
  const pack = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' });
  assert.ifError(pack.error);
  assert.equal(pack.status, 0, `npm pack exited with ${pack.status}:\n${pack.stderr}`);
  const paths = packedOf(pack.stdout).files.map((file) => file.path);
  const sources = sourceFiles();
  const documents = ['CHANGELOG.md', 'LICENSE', 'README.md', 'package.json'];

  assert.deepEqual(paths.filter((path) => !path.startsWith('src/') && !documents.includes(path)), []);
  assert.deepEqual(paths.filter((path) => path.startsWith('src/')).sort(), sources.sort());
  for (const path of ['LICENSE', 'README.md', 'package.json']) assert.ok(paths.includes(path), `${path} is not packed`);
});

test('pi can load the package and its gallery can find it', () => {
  assert.deepEqual(pkg.pi.extensions, ['./src/extension.ts']);
  assert.ok(pkg.keywords?.includes('pi-package'));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
});
