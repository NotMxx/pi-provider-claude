// The policy watch: `node scripts/policy-watch.ts check|update`. This extension works only while Anthropic lets a plan
// be used through `claude -p`, and that can change without notice. Once a week policy-watch.yml runs `check`: it
// fetches the pages docs/terms.md relies on, keeps the text of each one (one block per line, no scripts or menus) and
// compares it with the copy in .github/policy/, the text the maintainer last read. It prints one JSON line,
// { changed, failed }, and never writes. The workflow turns a change into an issue. After reading the change, the
// maintainer runs `update`, which saves the current text, reviews docs/terms.md, and commits the copies.
// A page that cannot be fetched, or whose text shrank below a fifth of the saved copy (a bot check or an empty shell
// page), counts as failed, never as a change, and its copy is left alone.
// Tests drive the same code through `run(argv, sources)` with `sources` pointing at a local server and a scratch
// folder; the command line always uses the real pages and this repository.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Page {
  slug: string;
  url: string;
}

export interface Sources {
  dir: string;
  pages: Page[];
}

export interface Changed extends Page {
  added: string[];
  removed: string[];
}

export interface Failed extends Page {
  error: string;
}

export interface Result {
  changed: Changed[];
  failed: Failed[];
}

/** The pages docs/terms.md relies on. */
export const PAGES: Page[] = [
  { slug: 'plan-usage', url: 'https://support.claude.com/en/articles/15036540' },
  { slug: 'consumer-terms', url: 'https://www.anthropic.com/legal/consumer-terms' },
  { slug: 'claude-code-legal', url: 'https://code.claude.com/docs/en/legal-and-compliance' },
];

const SOURCES: Sources = { dir: join(import.meta.dirname, '..', '.github', 'policy'), pages: PAGES };
const USAGE = 'usage: node scripts/policy-watch.ts check|update';
const AGENT = 'pi-provider-claude policy watch (+https://github.com/NotMxx/pi-provider-claude)';
const BLOCK = /<\/?(?:p|div|section|article|main|h[1-6]|li|ul|ol|tr|td|th|table|blockquote|pre|br|hr|dt|dd)\b[^>]*>/gi;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function inner(html: string, tag: string): string | undefined {
  const start = html.search(new RegExp(`<${tag}[\\s>]`, 'i'));
  if (start === -1) return undefined;
  const end = html.toLowerCase().lastIndexOf(`</${tag}>`);
  return end > start ? html.slice(start, end) : html.slice(start);
}

/** The readable text of a page: its article (or main, or body), one block per line, whitespace collapsed. */
export function pageText(html: string): string {
  const clean = html.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const part = inner(clean, 'article') ?? inner(clean, 'main') ?? inner(clean, 'body') ?? clean;
  const text = part
    .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(BLOCK, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (entity, name: string) => {
      if (ENTITIES[name.toLowerCase()] !== undefined) return ENTITIES[name.toLowerCase()];
      if (/^#x/i.test(name)) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
      if (name.startsWith('#')) return String.fromCodePoint(Number(name.slice(1)));
      return entity;
    });
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/** The lines only in `after` (added) and only in `before` (removed), in page order. */
export function lineChanges(before: string, after: string): { added: string[]; removed: string[] } {
  const split = (text: string) => text.split('\n').filter(Boolean);
  const old = new Set(split(before));
  const now = new Set(split(after));
  return { added: split(after).filter((line) => !old.has(line)), removed: split(before).filter((line) => !now.has(line)) };
}

/** Changed lines shown per page; a GitHub issue body holds at most 65,536 characters. */
const SHOWN = 60;

/** The issue body for a result with a change or a failure. */
export function report(result: Result): string {
  const parts: string[] = [];
  for (const page of result.changed) {
    const lines = [...page.removed.map((line) => `- ${line}`), ...page.added.map((line) => `+ ${line}`)];
    const shown = lines.slice(0, SHOWN).map((line) => (line.length > 600 ? `${line.slice(0, 600)}…` : line));
    const more = lines.length > SHOWN ? `\n\n${lines.length - SHOWN} more changed lines: run \`node scripts/policy-watch.ts check\` to see them all.` : '';
    parts.push(`### ${page.url}\n\n\`\`\`diff\n${shown.join('\n')}\n\`\`\`${more}`);
  }
  if (result.failed.length > 0) {
    parts.push(`### Could not be checked\n\n${result.failed.map((page) => `- ${page.url}: ${page.error}`).join('\n')}`);
  }
  parts.push(
    'Read the change, update docs/terms.md (and the code, if it changes what is allowed), then run ' +
      '`node scripts/policy-watch.ts update` and commit `.github/policy/` so the next check starts from what you read.',
  );
  return parts.join('\n\n');
}

async function fetchText(page: Page, saved: string | undefined): Promise<string> {
  const response = await fetch(page.url, { headers: { 'user-agent': AGENT }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = pageText(await response.text());
  if (text === '' || (saved !== undefined && text.length * 5 < saved.length)) {
    throw new Error('the page has almost no text (blocked or empty)');
  }
  return text;
}

export async function run(argv: string[], sources: Sources = SOURCES): Promise<Result> {
  const [command] = argv;
  if (argv.length !== 1 || (command !== 'check' && command !== 'update')) throw new Error(USAGE);
  const result: Result = { changed: [], failed: [] };
  for (const page of sources.pages) {
    const file = join(sources.dir, `${page.slug}.txt`);
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    let text: string;
    try {
      text = await fetchText(page, saved);
    } catch (error) {
      result.failed.push({ ...page, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (command === 'update') {
      mkdirSync(sources.dir, { recursive: true });
      writeFileSync(file, text);
      continue;
    }
    const { added, removed } = lineChanges(saved ?? '', text);
    if (added.length > 0 || removed.length > 0) result.changed.push({ ...page, added, removed });
  }
  return result;
}

if (import.meta.main) {
  run(process.argv.slice(2)).then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
