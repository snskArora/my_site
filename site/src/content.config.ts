import { pathToFileURL } from 'node:url';
import { glob } from 'astro/loaders';
import { defineCollection } from 'astro:content';
import { sectionDir } from './lib/config';
import { contentPatterns } from './lib/incremental';

export const collections = {
  notes: defineCollection({
    loader: glob({
      pattern: contentPatterns(),
      base: pathToFileURL(`${sectionDir}/`),
      generateId: ({ entry }) => entry,
    }),
  }),
};
