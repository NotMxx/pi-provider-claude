// The policy watch (scripts/policy-watch.ts): once a week it compares the text of the pages this extension depends on
// (Anthropic's terms and the article on using the plan with `claude -p`) with the copy the maintainer last read, and
// reports what changed or what could not be fetched. No network: the pages come from a local server, and the copies
// from a scratch folder.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PAGES, lineChanges, pageText, report, run } from '../scripts/policy-watch.ts';

const PAGE = (body: string) =>
  `<html><head><title>T</title><style>p{color:red}</style><script>var x = "<p>no</p>";</script></head>` +
  `<body><nav>Menu Pricing</nav><header>Top</header><main><article><h1>Terms</h1>` +
  `<p>Effective&nbsp;Oct 8, 2025</p>${body}</article></main><footer>© 2026</footer></body></html>`;

let pages: Record<string, { status: number; html: string }> = {};
let server: Server;
let base = '';

before(async () => {
  server = createServer((request, response) => {
    const page = pages[request.url ?? ''];
    response.writeHead(page?.status ?? 404, { 'content-type': 'text/html' });
    response.end(page?.html ?? 'missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

const sources = (dir: string) => ({
  dir,
  pages: [
    { slug: 'a', url: `${base}/a` },
    { slug: 'b', url: `${base}/b` },
  ],
});

test('the watched pages are the three that docs/terms.md relies on', () => {
  const terms = readFileSync(join(import.meta.dirname, '..', 'docs', 'terms.md'), 'utf8');
  assert.equal(PAGES.length, 3);
  for (const page of PAGES) assert.ok(terms.includes(page.url), page.url);
  const saved = readdirSync(join(import.meta.dirname, '..', '.github', 'policy')).sort();
  assert.deepEqual(saved, PAGES.map((page) => `${page.slug}.txt`).sort());
});

test('pageText keeps only the article text, one block per line, without scripts, menus or entities', () => {
  const text = pageText(PAGE('<p>Use is   allowed.</p><ul><li>One &amp; two</li><li>Three</li></ul>'));
  assert.equal(text, 'Terms\nEffective Oct 8, 2025\nUse is allowed.\nOne & two\nThree\n');
});

test('pageText falls back to <main>, then to <body>, when there is no article', () => {
  assert.equal(pageText('<body><nav>x</nav><main><p>Only main</p></main></body>'), 'Only main\n');
  assert.equal(pageText('<body><p>Just body</p></body>'), 'Just body\n');
});

test('lineChanges lists the added and the removed lines, and nothing for a pure reorder of nothing', () => {
  assert.deepEqual(lineChanges('a\nb\nc\n', 'a\nc\nd\n'), { added: ['d'], removed: ['b'] });
  assert.deepEqual(lineChanges('a\nb\n', 'a\nb\n'), { added: [], removed: [] });
});

test('report names each changed page with its lines, and each page that could not be fetched', () => {
  const body = report({
    changed: [{ slug: 'a', url: 'https://x/a', added: ['new rule'], removed: ['old rule'] }],
    failed: [{ slug: 'b', url: 'https://x/b', error: 'HTTP 503' }],
  });
  assert.match(body, /https:\/\/x\/a/);
  assert.match(body, /^\+ new rule$/m);
  assert.match(body, /^- old rule$/m);
  assert.match(body, /https:\/\/x\/b: HTTP 503/);
  assert.match(body, /node scripts\/policy-watch\.ts update/);
});

test('report fits a GitHub issue: at most 60 lines per page, each cut at 300 characters, even when every page changed', () => {
  const added = Array.from({ length: 500 }, (_, n) => `${n} ${'x'.repeat(2000)}`);
  const one = report({ changed: [{ slug: 'a', url: 'https://x/a', added, removed: [] }], failed: [] });
  assert.equal(one.match(/^\+ /gm)?.length, 60);
  assert.match(one, /440 more changed lines/);
  const changed = ['a', 'b', 'c', 'd', 'e'].map((slug) => ({ slug, url: `https://x/${slug}`, added, removed: added }));
  const all = report({ changed, failed: [] });
  assert.ok(all.length < 65_536, String(all.length));
});

test('pageText leaves unknown and out-of-range entities as they are', () => {
  assert.equal(pageText('<body><p>&constructor; &#x110000; &#65;</p></body>'), '&constructor; &#x110000; A\n');
});

test('check reports no change when the pages match the saved copies, and writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  pages = { '/a': { status: 200, html: PAGE('<p>Same.</p>') }, '/b': { status: 200, html: PAGE('<p>B.</p>') } };
  writeFileSync(join(dir, 'a.txt'), pageText(pages['/a'].html));
  writeFileSync(join(dir, 'b.txt'), pageText(pages['/b'].html));
  const result = await run(['check'], sources(dir));
  assert.deepEqual(result, { changed: [], failed: [] });
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), pageText(pages['/a'].html));
});

test('check reports a changed page and a failed page, and leaves the saved copies as they were', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  writeFileSync(join(dir, 'a.txt'), 'Terms\nOld rule.\n');
  writeFileSync(join(dir, 'b.txt'), 'B\n');
  pages = { '/a': { status: 200, html: PAGE('<p>New rule.</p>') }, '/b': { status: 503, html: 'down' } };
  const result = await run(['check'], sources(dir));
  assert.deepEqual(result.changed, [
    { slug: 'a', url: `${base}/a`, added: ['Effective Oct 8, 2025', 'New rule.'], removed: ['Old rule.'] },
  ]);
  assert.deepEqual(result.failed, [{ slug: 'b', url: `${base}/b`, error: 'HTTP 503' }]);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'Terms\nOld rule.\n');
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'B\n');
});

test('a page whose text shrank below a fifth of the saved copy counts as a failed fetch, not as a change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  writeFileSync(join(dir, 'a.txt'), Array.from({ length: 50 }, (_, n) => `Rule number ${n}.\n`).join(''));
  writeFileSync(join(dir, 'b.txt'), 'B\n');
  pages = { '/a': { status: 200, html: '<body><p>Checking your browser…</p></body>' }, '/b': { status: 200, html: PAGE('') } };
  const result = await run(['check'], sources(dir));
  assert.equal(result.changed.length, 1);
  assert.equal(result.changed[0].slug, 'b');
  assert.deepEqual(result.failed, [{ slug: 'a', url: `${base}/a`, error: 'the page has almost no text (blocked or empty)' }]);
  assert.match(readFileSync(join(dir, 'a.txt'), 'utf8'), /Rule number 49\./);
});

test('update saves the current text of every page that could be fetched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  writeFileSync(join(dir, 'a.txt'), 'old\n');
  pages = { '/a': { status: 200, html: PAGE('<p>Now.</p>') }, '/b': { status: 500, html: '' } };
  // b has no saved copy, and a failed page never creates one.
  const result = await run(['update'], sources(dir));
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), pageText(pages['/a'].html));
  assert.deepEqual(readdirSync(dir), ['a.txt']);
  assert.deepEqual(result.failed.map((page) => page.slug), ['b']);
});

test('update saves a page that shrank a lot, since the maintainer reads what it saves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  writeFileSync(join(dir, 'a.txt'), Array.from({ length: 50 }, (_, n) => `Rule number ${n}.\n`).join(''));
  pages = { '/a': { status: 200, html: PAGE('<p>Short now.</p>') }, '/b': { status: 200, html: PAGE('<p>B.</p>') } };
  const result = await run(['update'], sources(dir));
  assert.deepEqual(result.failed, []);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'Terms\nEffective Oct 8, 2025\nShort now.\n');
});

test('the command line exits 1 and prints the usage for an unknown command', () => {
  const script = join(import.meta.dirname, '..', 'scripts', 'policy-watch.ts');
  const bad = spawnSync(process.execPath, [script, 'publish'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /usage:/);
  assert.equal(bad.stdout, '');
});

test('an unknown command is refused', async () => {
  await assert.rejects(run(['publish'], sources(mkdtempSync(join(tmpdir(), 'policy-')))), /usage: node scripts\/policy-watch\.ts check\|update/);
});
