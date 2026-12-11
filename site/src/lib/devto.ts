import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Blockquote, Code, Image, Link, Paragraph, Root, RootContent } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { MARKER, splitFirstLine, trimTitle } from '../plugins/remark-callouts';
import { remarkObsidian } from '../plugins/remark-obsidian';
import { config } from './config';
import { loadSite, splitFrontmatter, type Note } from './content';
import { renderMermaidPng } from './mermaid';

export interface DevtoPost {
  id: string;
  title: string;
  url: string;
  description: string;
  tags: string[];
  series: string | null;
  cover: string;
  body: string;
}

export interface DevtoExport {
  version: 1;
  prefix: string;
  posts: DevtoPost[];
}

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

export const filesBase = `${config.basePath}/devto/files`;
export const absolute = (pathname: string) => new URL(pathname, config.siteUrl).href;
export const contentType = (name: string) => CONTENT_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
const sha = (data: string | Buffer, length: number) => crypto.createHash('sha256').update(data).digest('hex').slice(0, length);

// dev.to takes up to 4 tags, lowercase letters and digits only.
export function devtoTags(tags: string[]): string[] {
  const out: string[] = [];
  for (const tag of tags) {
    const clean = tag.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length === 4) break;
  }
  return out;
}

export function copyNote(note: Note): Blockquote {
  const url = absolute(note.url);
  return {
    type: 'blockquote',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: 'This post is copied here automatically from my blog. The original, with the latest edits, is at ' },
          { type: 'link', url, children: [{ type: 'text', value: url.replace(/^https?:\/\//, '') }] },
          { type: 'text', value: '.' },
        ],
      },
    ],
  };
}

function flattenCallout(node: Blockquote): void {
  const first = node.children[0];
  if (first?.type !== 'paragraph') return;
  const head = first.children[0];
  if (head?.type !== 'text') return;
  const match = MARKER.exec(head.value);
  if (!match) return;
  head.value = head.value.slice(match[0].length);
  const { title, rest } = splitFirstLine(first.children);
  const titleNodes = trimTitle(title);
  if (!titleNodes.length) titleNodes.push({ type: 'text', value: match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase() });
  const body: RootContent[] = node.children.slice(1);
  if (rest.some((n) => n.type !== 'text' || n.value.trim() !== '')) body.unshift({ type: 'paragraph', children: rest });
  node.children = [{ type: 'paragraph', children: [{ type: 'strong', children: titleNodes }] }, ...body] as Blockquote['children'];
}

function remarkDevto(options: { note: Note; files: Map<string, Buffer> }) {
  const { note, files } = options;
  const self = absolute(note.url);
  return async (tree: Root) => {
    visit(tree, 'blockquote', (node: Blockquote) => flattenCallout(node));

    const diagrams: { node: Code; parent: { children: RootContent[] }; index: number }[] = [];
    visit(tree, 'code', (node: Code, index, parent) => {
      if (parent && index !== undefined && node.lang?.toLowerCase() === 'mermaid') diagrams.push({ node, parent: parent as { children: RootContent[] }, index });
    });
    await Promise.all(
      diagrams.map(async ({ node, parent, index }, n) => {
        const id = `mermaid-${sha(node.value, 8)}-${n}`;
        const result = await renderMermaidPng(id, node.value);
        if ('error' in result) return;
        const name = `mermaid-${sha(result.png, 16)}.png`;
        files.set(name, result.png);
        const image: Image = { type: 'image', url: absolute(`${filesBase}/${name}`), alt: `Diagram ${n + 1}` };
        parent.children[index] = { type: 'paragraph', children: [image] } as Paragraph;
      }),
    );

    visit(tree, 'link', (node: Link) => {
      if (node.url.startsWith('#')) node.url = `${self}${node.url}`;
      else if (node.url.startsWith('/') && !node.url.startsWith('//')) node.url = absolute(node.url);
    });

    visit(tree, 'image', (node: Image) => {
      if (/^[a-z][a-z0-9+.-]*:/i.test(node.url) || node.url.startsWith('/')) return;
      const file = path.resolve(path.dirname(note.file), decodeURI(node.url));
      if (!fs.existsSync(file)) return;
      const data = fs.readFileSync(file);
      const name = `${sha(data, 16)}${path.extname(file).toLowerCase()}`;
      files.set(name, data);
      node.url = absolute(`${filesBase}/${name}`);
    });

    tree.children.unshift(copyNote(note));
  };
}

export async function devtoPost(note: Note, files: Map<string, Buffer>): Promise<DevtoPost> {
  const site = loadSite();
  const { body } = splitFrontmatter(fs.readFileSync(note.file, 'utf8'));
  const out = await unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkObsidian)
    .use(remarkDevto, { note, files })
    .use(remarkStringify, { bullet: '-', emphasis: '_', fences: true, listItemIndent: 'one', rule: '-' })
    .process({ path: note.file, value: body });
  const series = note.folder.length ? (site.seriesByPath.get(note.folder.join('/'))?.title ?? null) : null;
  return {
    id: note.id,
    title: note.title,
    url: absolute(note.url),
    description: note.description,
    tags: devtoTags(note.tags),
    series,
    cover: absolute(`/og/${note.slug}-${note.id}.png`),
    body: String(out).trim(),
  };
}

let exported: Promise<{ data: DevtoExport; files: Map<string, Buffer> }> | undefined;

// Every post's dev.to copy plus the image files those copies link to; built once per build.
export function exportDevto(): Promise<{ data: DevtoExport; files: Map<string, Buffer> }> {
  exported ??= (async () => {
    const files = new Map<string, Buffer>();
    const notes = [...loadSite().notes].sort((a, b) => a.id.localeCompare(b.id));
    const posts: DevtoPost[] = [];
    for (const note of notes) posts.push(await devtoPost(note, files));
    return { data: { version: 1, prefix: absolute(`${config.basePath}/`), posts }, files };
  })();
  return exported;
}
