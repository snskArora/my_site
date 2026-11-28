import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { beforeAll, describe, expect, it } from 'vitest';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/content');
process.env.CONTENT_DIR = fixture;
process.env.CONTENT_SECTION = 'posts';
process.env.SECTION_BASE = '/blogs';

const content = await import('../src/lib/content');
const obsidian = await import('../src/lib/obsidian');
const { remarkObsidian } = await import('../src/plugins/remark-obsidian');
const { rehypeExtras } = await import('../src/plugins/rehype-extras');

type Site = ReturnType<typeof content.loadSite>;
let site: Site;

async function render(key: string): Promise<string> {
  const file = path.join(fixture, 'posts', key);
  const out = await unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkObsidian)
    .use(remarkRehype)
    .use(rehypeExtras)
    .use(rehypeStringify)
    .process({ path: file, value: fs.readFileSync(file, 'utf8') });
  return String(out);
}

beforeAll(() => {
  site = content.loadSite();
});

describe('content index', () => {
  it('lists only real posts', () => {
    expect(site.notes.map((n) => n.key).sort()).toEqual([
      'Series One/Episode 1 - First.md',
      'Series One/Episode 10 - Tenth.md',
      'Series One/Episode 2 - Second.md',
      'Series One/Sub A/Alpha Post.md',
      'Series One/Sub B/Beta Post.md',
      '🧭 Standalone Post.md',
    ]);
  });

  it('reads title from filename, tags from the first line and ids from the manifest', () => {
    const note = site.byKey.get('🧭 Standalone Post.md')!;
    expect(note.title).toBe('🧭 Standalone Post');
    expect(note.tags).toEqual(['tooling', 'neovim']);
    expect(note.url).toBe('/blogs/standalone-post-aaaaaa');
    expect(note.description).toMatch(/^This standalone post/);
  });

  it('builds the series tree with landing titles and the agreed ordering', () => {
    const series = site.root.children[0];
    expect(series.title).toBe('The First Series');
    expect(series.url).toBe('/blogs/series/series-one');
    expect(series.landing).toBe('Series One/_landing.md');
    expect(series.children.map((c) => c.title)).toEqual(['Sub A', 'Sub B']);
    expect(series.posts.map((p) => p.name)).toEqual(['Episode 1 - First', 'Episode 2 - Second', 'Episode 10 - Tenth']);
    expect(site.root.posts.map((p) => p.name)).toEqual(['🧭 Standalone Post']);
  });

  it('orders latest posts newest first with reversed natural ties', () => {
    expect(content.latest(site, 10).map((n) => n.name)).toEqual([
      '🧭 Standalone Post',
      'Episode 10 - Tenth',
      'Episode 2 - Second',
      'Episode 1 - First',
      'Alpha Post',
      'Beta Post',
    ]);
  });

  it('orders same-day posts by filename regardless of time', () => {
    const at = (name: string, iso: string) => ({ ...site.notes[0], name, published: new Date(iso) });
    const evening = at('A first by name', '2026-10-01T22:00:00+05:30');
    const morning = at('B second by name', '2026-10-01T08:00:00+05:30');
    const nextDay = at('A next day', '2026-10-02T00:30:00+05:30');
    expect([nextDay, morning, evening].sort(content.oldestFirst).map((n) => n.name)).toEqual(['A first by name', 'B second by name', 'A next day']);
  });

  it('cleans wikilink syntax out of descriptions and reads comma separated tags', () => {
    const alpha = site.notes.find((n) => n.name === 'Alpha Post')!;
    expect(alpha.tags).toEqual(['sub', 'extra']);
    expect(alpha.description).toContain('links to beta inline');
    expect(alpha.description).not.toContain('[[');
    expect(obsidian.plainText('See [[Note#Part|here]], [[Other#H]] and [[::restricted::]] ![[x.png]]')).toBe('See here, Other › H and access restricted');
  });

  it('resolves notes the way Obsidian does', () => {
    const from = '🧭 Standalone Post.md';
    expect(content.resolveNote(site, 'Episode 1 - First', from)?.id).toBe('bbbbbb');
    expect(content.resolveNote(site, 'Series%20One/Episode%202%20-%20Second.md', from)?.id).toBe('cccccc');
    expect(content.resolveNote(site, 'standalone post', 'Series One/Episode 2 - Second.md')).toBeUndefined();
    expect(content.resolveNote(site, '🧭 Standalone Post', 'Series One/Episode 2 - Second.md')?.id).toBe('aaaaaa');
    expect(content.resolveNote(site, 'Hidden', from)).toBeUndefined();
  });

  it('leaves callout markers and titles out of descriptions', () => {
    const { description } = content.analyse('> [!abstract] What this covers\n> Everything on the data side of a GPS recorder, built up from first principles.');
    expect(description).toBe('Everything on the data side of a GPS recorder, built up from first principles.');
  });

  it('resolves links to a series landing page to the series page', () => {
    expect(content.resolveNote(site, '_landing', 'Series One/Episode 1 - First.md')?.url).toBe('/blogs/series/series-one');
    expect(content.resolveNote(site, '_landing', 'Series One/Sub A/Alpha Post.md')?.url).toBe('/blogs/series/series-one');
  });

  it('matches heading fragments with Obsidian normalisation', () => {
    const note = site.byKey.get('Series One/Episode 2 - Second.md')!;
    expect(content.findHeading(note, ['Lab 1: Health Check'])?.id).toBe('lab-1-health-check');
    expect(content.findHeading(note, ['Lab%201%20Health%20Check'])?.id).toBe('lab-1-health-check');
    expect(content.findHeading(note, ['Lab 1 Health Check', 'Nested'])?.id).toBe('nested');
    expect(content.findHeading(note, ['Nested', 'Lab 1 Health Check'])).toBeUndefined();
  });
});

describe('helpers', () => {
  it('parses wikilinks', () => {
    expect(obsidian.parseWikilink('Note#H1#H2|Alias')).toEqual({ target: 'Note', headings: ['H1', 'H2'], alias: 'Alias', block: undefined, size: undefined });
    expect(obsidian.parseWikilink('img.png|300x200').size).toEqual({ width: 300, height: 200 });
    expect(obsidian.parseWikilink('a\\|b').alias).toBe('b');
  });

  it('parses tag lines and rejects prose', () => {
    expect(obsidian.parseTagLine('#k8s #home-lab #a/b')).toEqual(['k8s', 'home-lab', 'a/b']);
    expect(obsidian.parseTagLine('#1 is not a tag')).toBeUndefined();
    expect(obsidian.parseTagLine('#2024')).toBeUndefined();
  });

  it('sorts naturally ignoring leading emoji', () => {
    const names = ['🍓 Episode 12', '🏠 Episode 2', '❓ Episode 10', 'apple'];
    expect([...names].sort(obsidian.naturalCompare)).toEqual(['apple', '🏠 Episode 2', '❓ Episode 10', '🍓 Episode 12']);
  });

  it('slugifies filenames', () => {
    expect(obsidian.slugify('🍓 Episode 12 - One Pi, Two Cables')).toBe('episode-12-one-pi-two-cables');
    expect(obsidian.slugify("Don't Panic")).toBe('dont-panic');
  });
});

describe('markdown rendering', () => {
  it('resolves links, strips the tag line and neutralises unsafe content', async () => {
    const html = await render('🧭 Standalone Post.md');
    expect(html).not.toContain('#tooling');
    expect(html).toContain('href="/blogs/episode-2-second-cccccc#lab-1-health-check">the health check</a>');
    expect(html).toContain('href="/blogs/episode-1-first-bbbbbb"');
    expect(html).toContain('href="#second-heading"');
    expect(html).toContain('href="/blogs/episode-2-second-cccccc#lab-1-health-check">ep two</a>');
    expect(html.match(/class="restricted"/g)?.length).toBe(2);
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&#x3C;script>');
    expect(html).toContain('&#x3C;leader>ff');
    expect(html).toContain('[[ $a == $(cmd) ]]');
    expect(html).toContain('<code>[[also not a link]]</code>');
    expect(html).toContain('<h2 id="second-heading">');
  });

  it('turns embeds into optimisable relative images', async () => {
    const html = await render('Series One/Episode 1 - First.md');
    expect(html).toContain('src="./_static/diagram%20one.png"');
    expect(html).toContain('width="320"');
    expect(html.match(/<img /g)?.length).toBe(2);
  });

  it('strips the title line from landing pages', async () => {
    const html = await render('Series One/_landing.md');
    expect(html).not.toContain('title:');
    expect(html).toContain('href="/blogs/standalone-post-aaaaaa">a link</a>');
  });

  it('resolves reference links, drops comments and links external images', async () => {
    const html = await render('Series One/Sub A/Alpha Post.md');
    expect(html).toContain('href="/blogs/beta-post-');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('::restricted::');
    expect(html.match(/class="restricted"/g)?.length).toBe(1);
    expect(html).toContain('class="external-image"');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('private aside');
    expect(html).not.toContain('html comment');
    expect(html).not.toContain('hidden note');
    expect(html).toContain('Visible after the comment.');
    expect(html).toMatch(/href="\/blogs\/beta-post-[0-9a-f]+">the \[draft\] doc<\/a>/);
  });

  it('keeps comments out of heading ids and the table of contents', async () => {
    const alpha = site.notes.find((n) => n.name === 'Alpha Post')!;
    const setup = alpha.headings.find((h) => h.text.startsWith('Setup'))!;
    expect(setup.id).toBe('setup');
    expect(setup.display).toBe('Setup');
    const html = await render('Series One/Sub A/Alpha Post.md');
    expect(html).toContain('<h2 id="setup">');
    expect(html).not.toContain('private thing');
  });

  it('never shows the target of a link that does not resolve', () => {
    const body = '## About [[Nowhere]] and [[Beta Post]]\n\nA paragraph that mentions [[Nowhere|a private alias]] and is long enough to be the description.\n';
    const known = (target: string) => target === 'Beta Post';
    const { headings, description } = content.analyse(body, known);
    expect(headings[0].display).toBe('About access restricted and Beta Post');
    expect(headings[0].id).toBe('about-access-restricted-and-beta-post');
    expect(description).toContain('mentions access restricted and');
    expect(JSON.stringify({ headings, description })).not.toMatch(/Nowhere|private alias/);
  });

  it('keeps inline code verbatim in display text', () => {
    const alpha = site.notes.find((n) => n.name === 'Alpha Post')!;
    expect(alpha.headings.find((h) => h.text.startsWith('Using'))?.display).toBe('Using [[ -f file ]] and printf %%d in bash');
  });

  it('links landing pages to their own headings', async () => {
    const html = await render('Series One/_landing.md');
    expect(html).toContain('href="#reading-order">reading order</a>');
    expect(html).toContain('href="#reading-order">this anchor</a>');
    expect(html).not.toContain('class="restricted"');
  });

  it('resolves nested heading links within the same note', async () => {
    const html = await render('Series One/Episode 2 - Second.md');
    expect(html).toContain('href="#nested">nested</a>');
    expect(html).toContain('href="/blogs/standalone-post-aaaaaa#first-heading"');
    expect(html).toContain('href="/blogs/episode-1-first-bbbbbb#intro"');
  });
});
