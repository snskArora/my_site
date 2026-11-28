import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { afterAll, describe, expect, it } from 'vitest';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/content');
process.env.CONTENT_DIR = fixture;
process.env.CONTENT_SECTION = 'posts';
process.env.SECTION_BASE = '/blogs';

const { remarkCallouts } = await import('../src/plugins/remark-callouts');
const { remarkMermaid } = await import('../src/plugins/remark-mermaid');
const { closeMermaid } = await import('../src/lib/mermaid');
const { loadSite } = await import('../src/lib/content');

afterAll(closeMermaid);

async function render(markdown: string) {
  const file = await unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkCallouts)
    .use(remarkMermaid)
    .use(remarkRehype)
    .use(rehypeStringify)
    .process({ path: path.join(fixture, 'posts', '🧭 Standalone Post.md'), value: markdown });
  return { html: String(file), data: file.data as { astro?: { frontmatter?: { styleHashes?: string[] } } } };
}

describe('callouts', () => {
  it('renders type, custom title with inline markdown, and body', async () => {
    const { html } = await render('> [!TIP] Read **this** [first](https://example.com)\n> Body line\n> second line');
    expect(html).toContain('<div class="callout" data-callout="tip">');
    expect(html).toContain('<div class="callout-title"><span class="callout-icon"><svg');
    expect(html).toMatch(/<span class="callout-title-text">Read <strong>this<\/strong> <a href="https:\/\/example.com">first<\/a><\/span>/);
    expect(html).toContain('<div class="callout-content"><p>Body line\nsecond line</p></div>');
  });

  it('uses the type as the default title and maps aliases and unknown types', async () => {
    expect((await render('> [!note]\n> Body')).html).toContain('<span class="callout-title-text">Note</span>');
    expect((await render('> [!summary] S\n> Body')).html).toContain('data-callout="abstract"');
    const unknown = (await render('> [!custom-type]\n> Body')).html;
    expect(unknown).toContain('data-callout="note"');
    expect(unknown).toContain('<span class="callout-title-text">Custom-type</span>');
  });

  it('turns foldable callouts into details and summary', async () => {
    const closed = (await render('> [!warning]- Closed\n> Hidden')).html;
    expect(closed).toMatch(/<details class="callout" data-callout="warning">\s*<summary class="callout-title">/);
    const open = (await render('> [!success]+ Open\n> Shown')).html;
    expect(open).toMatch(/<details class="callout" data-callout="success" open>\s*<summary class="callout-title">/);
  });

  it('nests callouts, leaves title-only callouts without a body, and ignores plain quotes', async () => {
    const nested = (await render('> [!question] Outer\n> Outer body\n>\n> > [!example] Inner\n> > Inner body')).html;
    expect(nested).toMatch(/data-callout="question"[\s\S]*data-callout="example"[\s\S]*Inner body/);
    expect((await render('> [!info] Title only')).html).not.toContain('callout-content');
    const plain = (await render('> Just a quote [!note]\n\n> [!note text')).html;
    expect(plain).not.toContain('callout');
    expect(plain).toContain('<blockquote>');
  });
});

describe('mermaid', { timeout: 60_000 }, () => {
  it('renders light and dark SVGs at build time and reports their style hashes', async () => {
    const { html, data } = await render('```mermaid\nflowchart LR\n  a[Vault] --> b[Site]\n```');
    expect(html).toMatch(/^<figure class="mermaid"><div class="mermaid-light"><svg id="mermaid-[0-9a-f]{8}-0-light"/);
    expect(html).toContain('<div class="mermaid-dark" data-pagefind-ignore=""><svg id="mermaid-');
    expect(html).toContain('Vault');
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1].replaceAll('&#x3C;', '<').replaceAll('&#x26;', '&').replaceAll('&lt;', '<').replaceAll('&amp;', '&'));
    expect(styles).toHaveLength(2);
    const hashes = styles.map((s) => `sha256-${crypto.createHash('sha256').update(s).digest('base64')}`);
    expect(data.astro?.frontmatter?.styleHashes?.sort()).toEqual(hashes.sort());
  });

  it('keeps a broken diagram as code and records a warning', async () => {
    const { html } = await render('```mermaid\nflowchart LR\n  a --> \n```');
    expect(html).toContain('<pre><code class="language-mermaid">');
    expect(loadSite().warnings.some((w) => w.includes('Mermaid diagram 1 could not be rendered'))).toBe(true);
  });
});
