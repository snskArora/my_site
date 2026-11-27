import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { config } from '../../lib/config';
import { loadSite, newestFirst } from '../../lib/content';

export function GET(context: APIContext) {
  const site = loadSite();
  return rss({
    title: `${config.siteName} · ${config.sectionTitle}`,
    description: 'Homelab war stories, design notes and deep dives.',
    site: context.site ?? config.siteUrl,
    trailingSlash: false,
    items: [...site.notes].sort(newestFirst).map((note) => ({
      title: note.title,
      link: note.url,
      pubDate: note.published,
      description: note.description,
      categories: note.tags,
    })),
    customData: '<language>en</language>',
  });
}
