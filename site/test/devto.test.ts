import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/content');
process.env.CONTENT_DIR = fixture;
process.env.CONTENT_SECTION = 'posts';
process.env.SECTION_BASE = '/blogs';
process.env.SITE_URL = 'https://example.org';

const { devtoPost, devtoTags } = await import('../src/lib/devto');
const { loadSite } = await import('../src/lib/content');
const { closeMermaid } = await import('../src/lib/mermaid');
// @ts-expect-error plain .mjs module
const { plan, payload } = await import('../scripts/devto-plan.mjs');

const prefix = 'https://example.org/blogs/';
const post = (id: string, title = `Post ${id}`) => ({
  id,
  title,
  url: `${prefix}post-${id}`,
  description: 'd',
  tags: ['homelab'],
  series: null,
  cover: `https://example.org/og/post-${id}.png`,
  body: `body ${id}`,
});
const article = (id: number, p: ReturnType<typeof post>, extra: Record<string, unknown> = {}) => ({
  id,
  title: p.title,
  body_markdown: p.body,
  tag_list: p.tags,
  canonical_url: p.url,
  cover_image: 'https://media.dev.to/x.png',
  published: true,
  ...extra,
});

describe('dev.to plan', () => {
  it('creates new posts, leaves matching ones and unlinked articles alone', () => {
    const a = post('aaaaaa');
    const b = post('bbbbbb');
    const result = plan([a, b], [article(1, a), { id: 9, title: 'Old', canonical_url: '', published: true }], { prefix });
    expect(result.actions.map((x: { kind: string }) => x.kind)).toEqual(['create']);
    expect(result.untouched).toBe(1);
    expect(result.errors).toEqual([]);
  });

  it('links seeded articles and updates what differs', () => {
    const a = post('aaaaaa');
    const old = article(7, a, { canonical_url: null, title: 'Old title', cover_image: null });
    const result = plan([a], [old], { prefix, seed: { aaaaaa: 7 } });
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].changed).toEqual(['title', 'canonical', 'cover']);
  });

  it('republishes a draft whose post is back', () => {
    const a = post('aaaaaa');
    const result = plan([a], [article(1, a, { published: false })], { prefix });
    expect(result.actions[0].changed).toEqual(['published']);
    expect(payload(a).published).toBe(true);
    expect(payload(a).tags).toEqual(['homelab']);
  });

  it('unpublishes removed posts, up to the limit', () => {
    const [a, b, c] = ['aaaaaa', 'bbbbbb', 'cccccc'].map((id) => post(id));
    const keep = post('dddddd');
    const two = plan([keep], [article(1, a), article(2, b), article(4, keep)], { prefix });
    expect(two.actions.map((x: { kind: string }) => x.kind)).toEqual(['unpublish', 'unpublish']);
    const three = plan([keep], [article(1, a), article(2, b), article(3, c), article(4, keep)], { prefix });
    expect(three.actions).toEqual([]);
    expect(three.errors[0]).toMatch(/3 posts would be unpublished/);
  });

  it('does not unpublish an article that is already a draft', () => {
    const a = post('aaaaaa');
    const result = plan([post('dddddd')], [article(1, a, { published: false }), article(4, post('dddddd'))], { prefix });
    expect(result.actions).toEqual([]);
  });

  it('stops when a new post has the same title as one being unpublished', () => {
    const old = post('aaaaaa', 'Same');
    const renewed = post('bbbbbb', 'Same');
    const result = plan([renewed], [article(1, old)], { prefix });
    expect(result.actions).toEqual([]);
    expect(result.errors[0]).toMatch(/re-created post/);
  });

  it('refuses two articles for one post', () => {
    const a = post('aaaaaa');
    const result = plan([a], [article(1, a), article(2, a)], { prefix });
    expect(result.errors[0]).toMatch(/two dev.to articles/);
  });
});

describe('dev.to copy', () => {
  it('keeps at most four clean tags', () => {
    expect(devtoTags(['Home-Lab', 'k8s', 'homelab', 'a b', 'x', 'y'])).toEqual(['homelab', 'k8s', 'ab', 'x']);
  });

  it('converts a post: note, absolute links, plain callouts, diagram and image files', async () => {
    const site = loadSite();
    const files = new Map<string, Buffer>();
    const standalone = site.notes.find((n) => n.title.includes('Standalone'))!;
    const copy = await devtoPost(standalone, files);
    const body = copy.body;
    expect(body.startsWith('> This post is copied here automatically from my blog. The original, with the latest edits, is at [example.org/blogs/')).toBe(true);
    expect(body).not.toContain('[[Episode');
    expect(body).not.toContain('[!tip]');
    expect(body).toContain('> **Read the [first episode](https://example.org/blogs/');
    expect(body).toContain(`](${copy.url}#second-heading)`);
    expect(body).toContain('access restricted');
    expect(body).not.toContain('javascript:');
    expect(body).toMatch(/!\[Diagram 1\]\(https:\/\/example\.org\/blogs\/devto\/files\/mermaid-[0-9a-f]{16}\.png\)/);
    expect(body).toContain('[[ $a == $(cmd) ]]');
    expect(copy.cover).toBe(`https://example.org/og/${standalone.slug}-${standalone.id}.png`);
    const png = [...files.values()][0];
    expect(png.subarray(1, 4).toString()).toBe('PNG');

    const first = site.notes.find((n) => n.title === 'Episode 1 - First')!;
    const ep = await devtoPost(first, files);
    expect(ep.series).toBeTruthy();
    expect(ep.body).toMatch(/!\[diagram one\]\(https:\/\/example\.org\/blogs\/devto\/files\/[0-9a-f]{16}\.png\)/);
    await closeMermaid();
  }, 60_000);
});
