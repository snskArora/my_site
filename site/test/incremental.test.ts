import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

process.env.CONTENT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/content');
process.env.CONTENT_SECTION = 'posts';
process.env.SECTION_BASE = '/blogs';

const { loadSite } = await import('../src/lib/content');
const { affectedNotes } = await import('../src/lib/incremental');
const site = loadSite();
const inSeries = site.notes.filter((n) => n.key.startsWith('Series One/')).map((n) => n.key);
const standalone = '🧭 Standalone Post.md';

describe('affected notes', () => {
  it('is empty when nothing changed', () => {
    expect(affectedNotes(site, []).size).toBe(0);
  });

  it('takes the whole top-level series of a changed sub-series file', () => {
    const affected = affectedNotes(site, ['Series One/Sub A/Alpha Post.md']);
    for (const key of inSeries) expect(affected).toContain(key);
  });

  it('takes notes that link into a changed series or file', () => {
    const links = (key: string, target: string) => ({ ...site.byKey.get(key)!, links: [target] });
    const notes = [links(standalone, 'Alpha Post'), ...site.notes.filter((n) => n.key !== standalone)];
    expect(affectedNotes({ ...site, notes }, ['Series One/Sub B/Beta Post.md'])).toContain(standalone);
  });

  it('takes notes that link to a deleted note or a changed image, and no others', () => {
    const only = (links: string[]) => ({ ...site, notes: [{ ...site.byKey.get(standalone)!, links }] });
    expect(affectedNotes(only(['Old%20Note.md']), ['Gone/Old Note.md']).size).toBe(1);
    expect(affectedNotes(only(['_static/x.PNG']), ['_static/x.png']).size).toBe(1);
    expect(affectedNotes(only(['Elsewhere']), ['Gone/Old Note.md']).size).toBe(0);
  });
});
