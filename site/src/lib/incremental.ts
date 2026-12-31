import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { loadSite, resolveNote, type Note, type Site } from './content';
import { safeDecode } from './obsidian';

const HIDDEN = ['!**/_*/**', '!**/.*/**', '!**/._*'];

const unitOf = (key: string) => key.split('/')[0];
const nameOf = (target: string) => path.posix.basename(safeDecode(target).trim().replace(/\\/g, '/')).replace(/\.md$/i, '').toLowerCase();

// Notes to render: every note of a changed top-level series (or the loose note itself), and every note that links to one.
// Links are also compared by name with the changed files, so added, renamed and deleted targets count too.
export function affectedNotes(site: Site, changed: string[]): Set<string> {
  const units = new Set(changed.map(unitOf));
  const names = new Set(changed.map(nameOf));
  const touches = (note: Note) =>
    note.links.some((link) => {
      if (names.has(nameOf(link))) return true;
      const target = resolveNote(site, link, note.key);
      return target !== undefined && units.has(unitOf(target.key));
    });
  return new Set(site.notes.filter((note) => units.has(unitOf(note.key)) || touches(note)).map((note) => note.key));
}

const htmlDir = () => path.join(config.incrementalBase, 'html');
const filesOf = (note: Note) => [`${note.url.slice(1)}.html`, `og/${note.slug}-${note.id}.png`];

let reused: Map<string, Note> | undefined;

function load(): Map<string, Note> {
  if (reused) return reused;
  reused = new Map();
  if (!config.incrementalBase) return reused;
  const prefix = `${config.section}/`;
  const changed = fs
    .readFileSync(path.join(config.incrementalBase, 'changed.txt'), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
  const site = loadSite();
  const affected = affectedNotes(site, changed);
  for (const note of site.notes) {
    if (!affected.has(note.key) && filesOf(note).every((file) => fs.existsSync(path.join(htmlDir(), file)))) reused.set(note.key, note);
  }
  return reused;
}

export const reusedNotes = (): Note[] => [...load().values()];
export const isReused = (note: Note): boolean => load().has(note.key);

export function contentPatterns(): string[] {
  if (!config.incrementalBase) return ['**/*.md', ...HIDDEN];
  const rendered = loadSite().notes.filter((note) => !isReused(note));
  return ['**/_landing.md', ...rendered.map((note) => note.key.replace(/[\\()[\]{}!*?@+|]/g, '\\$&')), ...HIDDEN];
}

export function copyReused(dist: string): void {
  if (!config.incrementalBase) return;
  const base = htmlDir();
  const assetNames = fs.existsSync(path.join(base, '_astro')) ? fs.readdirSync(path.join(base, '_astro')) : [];
  const copy = (file: string) => {
    fs.mkdirSync(path.dirname(path.join(dist, file)), { recursive: true });
    fs.copyFileSync(path.join(base, file), path.join(dist, file));
  };
  const copyAsset = (name: string) => {
    if (!assetNames.includes(name) || fs.existsSync(path.join(dist, '_astro', name))) return;
    copy(`_astro/${name}`);
    if (!/\.(css|js)$/.test(name)) return;
    const text = fs.readFileSync(path.join(base, '_astro', name), 'utf8');
    assetNames.filter((other) => text.includes(other)).forEach(copyAsset);
  };
  const notes = reusedNotes();
  for (const note of notes) {
    filesOf(note).forEach(copy);
    const html = fs.readFileSync(path.join(base, filesOf(note)[0]), 'utf8');
    for (const match of html.matchAll(/\/_astro\/([^"'\s)?#&,<>\\]+)/g)) copyAsset(safeDecode(match[1]));
  }
  console.log(`[incremental] rendered ${loadSite().notes.length - notes.length} notes, reused ${notes.length} from the published site`);
}
