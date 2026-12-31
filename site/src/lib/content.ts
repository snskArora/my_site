import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Nodes } from 'mdast';
import { toString } from 'mdast-util-to-string';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import YAML from 'yaml';
import { config, sectionDir } from './config';
import { dayKey } from './format';
import {
  headingKey,
  naturalCompare,
  newHeadingSlugger,
  normalizeTags,
  parseTagLine,
  parseWikilink,
  inlineText,
  safeDecode,
  slugify,
  restrictUnresolved,
  type Resolves,
} from './obsidian';

export interface Heading {
  depth: number;
  text: string;
  display: string;
  id: string;
}

export interface Note {
  key: string;
  file: string;
  name: string;
  title: string;
  tags: string[];
  slug: string;
  id: string;
  url: string;
  published: Date;
  updated: Date;
  folder: string[];
  headings: Heading[];
  description: string;
  words: number;
  links: string[];
}

export interface Series {
  name: string;
  title: string;
  segments: string[];
  slugs: string[];
  url: string;
  landing?: string;
  children: Series[];
  posts: Note[];
  parent?: Series;
}

export interface Tag {
  slug: string;
  name: string;
  url: string;
  notes: Note[];
}

export interface Site {
  notes: Note[];
  byKey: Map<string, Note>;
  landings: Map<string, Note>;
  root: Series;
  seriesByPath: Map<string, Series>;
  tags: Tag[];
  assets: string[];
  warnings: string[];
}

interface ManifestEntry {
  id: string;
  published: string;
  updated: string;
}

const LANDING = '_landing.md';
const processor = unified().use(remarkParse).use(remarkGfm);

export function isSkippedEntry(name: string): boolean {
  return name.startsWith('._');
}

export function isHiddenDir(name: string): boolean {
  return name.startsWith('_') || name.startsWith('.');
}

export function splitFrontmatter(source: string): { data: Record<string, unknown>; body: string } {
  const match = source.match(/^(?:﻿?|\s*\n)(?:---|\+\+\+)([\s\S]*?\n)(?:---|\+\+\+)/);
  if (!match) return { data: {}, body: source };
  let data: Record<string, unknown> = {};
  try {
    const parsed = YAML.parse(match[1]);
    if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
  } catch {
    data = {};
  }
  return { data, body: source.slice(match[0].length) };
}

export function extractTagLine(body: string): { tags?: string[]; body: string } {
  const lines = body.split('\n');
  const index = lines.findIndex((line) => line.trim() !== '');
  if (index === -1) return { body };
  const tags = parseTagLine(lines[index]);
  if (!tags) return { body };
  lines.splice(index, 1);
  return { tags, body: lines.join('\n') };
}

export function extractLandingTitle(source: string): string | undefined {
  const { data, body } = splitFrontmatter(source);
  if (typeof data.title === 'string' && data.title.trim()) return data.title.trim();
  const first = body.split('\n')[0] ?? '';
  const match = first.match(/^\s*title:\s*(.+?)\s*$/i);
  return match ? match[1] : undefined;
}

const COMMENTS = /<!--[\s\S]*?(?:-->|$)|%%[\s\S]*?(?:%%|$)/g;

const always: Resolves = () => true;
const CALLOUT_LINE = /^\s*\[![^\]\s]+\][+-]?[^\n]*(?:\n|$)/;

export function headingText(node: Nodes, resolves: Resolves = always): string {
  if (node.type === 'html') return node.value.replace(COMMENTS, '');
  if (node.type === 'text') return restrictUnresolved(node.value.replace(/%%[\s\S]*?%%/g, ''), resolves);
  if ('children' in node) return node.children.map((child) => headingText(child, resolves)).join('');
  return toString(node);
}

function displayText(node: Nodes, resolves: Resolves): string {
  if (node.type === 'inlineCode') return node.value;
  if (node.type === 'text') return inlineText(node.value, resolves);
  if (node.type === 'image') return node.alt ?? '';
  if ('children' in node) return node.children.map((child) => displayText(child, resolves)).join('');
  if (node.type === 'html') return node.value.replace(COMMENTS, '');
  return 'value' in node ? String(node.value) : '';
}

function display(node: Nodes, resolves: Resolves): string {
  return displayText(node, resolves).replace(/\s+/g, ' ').trim();
}

export function analyse(body: string, resolves: Resolves = always): { headings: Heading[]; description: string; words: number; links: string[] } {
  const tree = processor.parse(body);
  const slug = newHeadingSlugger();
  const headings: Heading[] = [];
  let description = '';
  let fallback = '';
  let words = 0;
  const links = new Set<string>();
  visit(tree, (node, index, parent) => {
    if (node.type === 'heading') {
      const text = headingText(node, resolves).trim();
      headings.push({ depth: node.depth, text, display: display(node, resolves), id: slug(text) });
    } else if (node.type === 'paragraph' && !description) {
      const raw = displayText(node, resolves);
      const calloutHead = parent?.type === 'blockquote' && index === 0 ? raw.replace(CALLOUT_LINE, '') : raw;
      const text = calloutHead.replace(/\s+/g, ' ').trim();
      if (!fallback && text) fallback = text;
      if (text.length >= 60) description = text;
    }
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') {
      const target = node.url.split('#')[0].trim();
      if (target && !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(target)) links.add(target);
    } else if (node.type === 'text') {
      for (const match of node.value.matchAll(/\[\[([^\n]+?)\]\]/g)) {
        const { target } = parseWikilink(match[1]);
        if (target) links.add(target);
      }
    }
    if (node.type === 'text' || node.type === 'inlineCode') {
      words += node.value.split(/\s+/).filter(Boolean).length;
    }
  });
  return { headings, description: truncate(description || fallback, 180), words, links: [...links] };
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : max).replace(/[\s,.;:–-]+$/, '')}…`;
}

function readManifest(): Record<string, ManifestEntry> {
  const file = path.join(config.contentDir, 'manifest.json');
  if (!fs.existsSync(file)) return {};
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return parsed?.files ?? {};
}

function shortHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 6);
}

interface Walk {
  notes: string[];
  landings: string[];
  assets: string[];
  signature: string[];
}

function walk(dir: string, rel: string, out: Walk, hidden: boolean) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (isSkippedEntry(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    const key = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walk(abs, key, out, hidden || isHiddenDir(entry.name));
      continue;
    }
    if (!entry.isFile()) continue;
    out.signature.push(`${key}:${fs.statSync(abs).mtimeMs}`);
    if (entry.name.endsWith('.md')) {
      if (hidden) continue;
      if (entry.name === LANDING) {
        if (rel) out.landings.push(key);
      } else {
        out.notes.push(key);
      }
    } else {
      out.assets.push(abs);
    }
  }
}

function fail(site: { warnings: string[] }, message: string, hard = false) {
  if (hard || config.strict) throw new Error(message);
  site.warnings.push(message);
  console.warn(`[content] ${message}`);
}

function build(found: Walk): Site {
  const manifest = readManifest();
  const site: Site = {
    notes: [],
    byKey: new Map(),
    landings: new Map(),
    root: { name: '', title: config.sectionTitle, segments: [], slugs: [], url: config.sectionHome, children: [], posts: [] },
    seriesByPath: new Map(),
    tags: [],
    assets: found.assets,
    warnings: [],
  };
  site.seriesByPath.set('', site.root);

  const ids = new Map<string, string>();
  const bodies: [Note, string][] = [];
  for (const key of found.notes) {
    const file = path.join(sectionDir, key);
    const source = fs.readFileSync(file, 'utf8');
    const { data, body: afterFrontmatter } = splitFrontmatter(source);
    const { tags: lineTags, body } = extractTagLine(afterFrontmatter);
    const name = path.posix.basename(key, path.posix.extname(key));
    const folder = key.split('/').slice(0, -1);
    const meta = manifest[`${config.section}/${key}`];
    let published: Date;
    let updated: Date;
    let id: string;
    if (meta) {
      published = new Date(meta.published);
      updated = new Date(meta.updated);
      id = meta.id;
    } else {
      fail(site, `No manifest entry for ${config.section}/${key}; using file time and a path-based id`);
      const mtime = fs.statSync(file).mtime;
      published = mtime;
      updated = mtime;
      id = shortHash(`local:${config.section}/${key}`);
    }
    if (ids.has(id)) fail(site, `Duplicate post id ${id}: ${ids.get(id)} and ${key}`, true);
    ids.set(id, key);
    const slug = slugify(name) || 'post';
    const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : name;
    const tags = data.tags !== undefined ? normalizeTags(data.tags) : (lineTags ?? []);
    const note: Note = {
      key,
      file,
      name,
      title,
      tags: [...new Set(tags)],
      slug,
      id,
      url: `${config.basePath}/${slug}-${id}`,
      published,
      updated,
      folder,
      headings: [],
      description: '',
      words: 0,
      links: [],
    };
    bodies.push([note, body]);
    site.notes.push(note);
    site.byKey.set(key, note);
    seriesFor(site, folder).posts.push(note);
  }

  for (const key of found.landings) {
    const folder = key.split('/').slice(0, -1);
    const series = site.seriesByPath.get(folder.join('/'));
    if (!series) continue;
    series.landing = key;
    const file = path.join(sectionDir, key);
    const source = fs.readFileSync(file, 'utf8');
    const title = extractLandingTitle(source);
    if (title) series.title = title;
    const epoch = new Date(0);
    site.landings.set(key, {
      key,
      file,
      name: series.name,
      title: series.title,
      tags: [],
      slug: series.slugs.at(-1) ?? '',
      id: '',
      url: series.url,
      published: epoch,
      updated: epoch,
      folder,
      headings: [],
      description: '',
      words: 0,
      links: [],
    });
    bodies.push([site.landings.get(key)!, splitFrontmatter(source).body]);
  }
  for (const [note, body] of bodies) Object.assign(note, analyse(body, (target) => resolveNote(site, target, note.key) !== undefined));

  sortSeries(site, site.root);

  const tags = new Map<string, Tag>();
  for (const note of site.notes) {
    for (const name of note.tags) {
      const slug = slugify(name) || name;
      const tag = tags.get(slug) ?? { slug, name, url: `${config.basePath}/tags/${slug}`, notes: [] };
      tag.notes.push(note);
      tags.set(slug, tag);
    }
  }
  site.tags = [...tags.values()].sort((a, b) => naturalCompare(a.name, b.name));
  for (const tag of site.tags) tag.notes.sort(config.order === 'title' ? byTitle : newestFirst);
  return site;
}

function seriesFor(site: Site, folder: string[]): Series {
  let current = site.root;
  for (let i = 0; i < folder.length; i++) {
    const keyPath = folder.slice(0, i + 1).join('/');
    let next = site.seriesByPath.get(keyPath);
    if (!next) {
      const name = folder[i];
      const slugs = [...current.slugs, slugify(name) || 'series'];
      next = {
        name,
        title: name,
        segments: folder.slice(0, i + 1),
        slugs,
        url: `${config.basePath}/series/${slugs.join('/')}`,
        children: [],
        posts: [],
        parent: current,
      };
      const clash = current.children.find((c) => c.slugs.at(-1) === slugs.at(-1));
      if (clash) fail(site, `Series folders "${clash.name}" and "${name}" produce the same URL ${next.url}`, true);
      current.children.push(next);
      site.seriesByPath.set(keyPath, next);
    }
    current = next;
  }
  return current;
}

export function oldestFirst(a: Note, b: Note): number {
  const dayA = dayKey(a.published);
  const dayB = dayKey(b.published);
  return (dayA < dayB ? -1 : dayA > dayB ? 1 : 0) || naturalCompare(a.name, b.name);
}

export function newestFirst(a: Note, b: Note): number {
  return -oldestFirst(a, b);
}

export function titleKey(title: string): string {
  return title.replace(/^[^\p{L}\p{N}]+/u, '') || title;
}

export function byTitle(a: Note, b: Note): number {
  return naturalCompare(titleKey(a.title), titleKey(b.title)) || naturalCompare(a.name, b.name);
}

function sortSeries(site: Site, series: Series) {
  series.posts.sort(config.order === 'title' ? byTitle : oldestFirst);
  series.children.sort((a, b) => naturalCompare(titleKey(a.title), titleKey(b.title)) || naturalCompare(a.title, b.title));
  for (const child of series.children) sortSeries(site, child);
}

export function countPosts(series: Series): number {
  return series.posts.length + series.children.reduce((sum, child) => sum + countPosts(child), 0);
}

export function allSeries(series: Series): Series[] {
  return series.children.flatMap((child) => [child, ...allSeries(child)]);
}

export function latest(site: Site, count: number): Note[] {
  return [...site.notes].sort(newestFirst).slice(0, count);
}

export function neighbours(site: Site, note: Note): { prev?: Note; next?: Note } {
  if (note.folder.length === 0) return {};
  const posts = site.seriesByPath.get(note.folder.join('/'))?.posts ?? [];
  const index = posts.indexOf(note);
  return { prev: posts[index - 1], next: posts[index + 1] };
}

function cleanTarget(target: string): string {
  return safeDecode(target).trim().replace(/^\.\//, '').replace(/\\/g, '/');
}

function stripMd(target: string): string {
  return target.replace(/\.md$/i, '');
}

export function resolveNote(site: Site, target: string, fromKey: string): Note | undefined {
  const wanted = stripMd(cleanTarget(target));
  if (!wanted) return site.byKey.get(fromKey);
  const fromDir = path.posix.dirname(fromKey);
  const candidates = [
    path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, wanted)),
    wanted.replace(/^\/+/, ''),
    wanted.startsWith(`${config.section}/`) ? wanted.slice(config.section.length + 1) : '',
  ].filter((c) => c && !c.startsWith('..'));
  for (const candidate of candidates) {
    const hit = site.byKey.get(`${candidate}.md`) ?? site.landings.get(`${candidate}.md`) ?? findCaseInsensitive(site, `${candidate}.md`);
    if (hit) return hit;
  }
  const base = path.posix.basename(wanted).toLowerCase();
  const matches = site.notes.filter((n) => n.name.toLowerCase() === base);
  if (!matches.length && base === '_landing') matches.push(...site.landings.values());
  return nearest(matches, fromDir, (n) => n.key);
}

function findCaseInsensitive(site: Site, key: string): Note | undefined {
  const lower = key.toLowerCase();
  return site.notes.find((n) => n.key.toLowerCase() === lower);
}

function nearest<T>(items: T[], fromDir: string, keyOf: (item: T) => string): T | undefined {
  if (items.length <= 1) return items[0];
  const inDir = items.filter((i) => path.posix.dirname(keyOf(i)) === fromDir);
  if (inDir.length) return inDir[0];
  return [...items].sort((a, b) => keyOf(a).split('/').length - keyOf(b).split('/').length || keyOf(a).localeCompare(keyOf(b)))[0];
}

export function resolveAsset(site: Site, target: string, fromKey: string): string | undefined {
  const wanted = cleanTarget(target);
  if (!wanted) return undefined;
  const fromDir = path.posix.dirname(fromKey);
  const candidates = [
    path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, wanted)),
    wanted.replace(/^\/+/, ''),
    wanted.startsWith(`${config.section}/`) ? wanted.slice(config.section.length + 1) : '',
  ].filter((c) => c && !c.startsWith('..'));
  const relOf = (abs: string) => path.relative(sectionDir, abs).split(path.sep).join('/');
  for (const candidate of candidates) {
    const hit = site.assets.find((a) => relOf(a).toLowerCase() === candidate.toLowerCase());
    if (hit) return hit;
  }
  const base = path.posix.basename(wanted).toLowerCase();
  const matches = site.assets.filter((a) => path.basename(a).toLowerCase() === base);
  return nearest(matches, fromDir, relOf);
}

export function findHeading(note: Note, segments: string[]): Heading | undefined {
  let start = 0;
  let found: Heading | undefined;
  for (const raw of segments) {
    const segment = safeDecode(raw);
    const key = headingKey(segment);
    const index = note.headings.findIndex((h, i) => i >= start && (headingKey(h.text) === key || h.id === segment));
    if (index === -1) return undefined;
    found = note.headings[index];
    start = index + 1;
  }
  return found;
}

let cached: { signature: string; site: Site } | undefined;
let checkedAt = 0;

export function loadSite(): Site {
  const now = Date.now();
  if (cached && now - checkedAt < 1000) return cached.site;
  checkedAt = now;
  const found: Walk = { notes: [], landings: [], assets: [], signature: [] };
  walk(sectionDir, '', found, false);
  const manifestFile = path.join(config.contentDir, 'manifest.json');
  if (fs.existsSync(manifestFile)) found.signature.push(`manifest:${fs.statSync(manifestFile).mtimeMs}`);
  const signature = found.signature.sort().join('|');
  if (cached?.signature === signature) return cached.site;
  if (!fs.existsSync(sectionDir)) throw new Error(`Content folder not found: ${sectionDir} (set CONTENT_DIR)`);
  cached = { signature, site: build(found) };
  return cached.site;
}

export function noteForFile(site: Site, file: string): Note | undefined {
  const rel = path.relative(sectionDir, file).split(path.sep).join('/');
  return site.byKey.get(rel);
}

export function keyForFile(file: string): string {
  return path.relative(sectionDir, file).split(path.sep).join('/');
}
