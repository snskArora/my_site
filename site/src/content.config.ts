import { pathToFileURL } from 'node:url';
import { glob } from 'astro/loaders';
import { defineCollection } from 'astro:content';
import { sectionDir } from './lib/config';

export const collections = {
  notes: defineCollection({
    loader: glob({
      pattern: ['**/*.md', '!**/_*/**', '!**/.*/**', '!**/._*'],
      base: pathToFileURL(`${sectionDir}/`),
      generateId: ({ entry }) => entry,
    }),
  }),
};
