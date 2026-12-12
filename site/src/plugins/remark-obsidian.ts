import path from 'node:path';
import type { Definition, Html, Image, ImageReference, Link, LinkReference, Paragraph, PhrasingContent, Root, RootContent, Text } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { SKIP, visit } from 'unist-util-visit';
import type { VFile } from 'vfile';
import { config } from '../lib/config';
import { IMAGE_EXT, originalUrl } from '../lib/originals';
import { findHeading, headingText, keyForFile, loadSite, resolveAsset, resolveNote, type Note, type Site } from '../lib/content';
import {
  RESTRICTED_TARGET,
  isSafeHref,
  newHeadingSlugger,
  parseTagLine,
  parseWikilink,
  safeDecode,
} from '../lib/obsidian';

const WIKILINK = /(!?)\[\[([^\n]+?)\]\]/g;
const FLOW_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);

function restricted(): Text {
  return {
    type: 'text',
    value: 'access restricted',
    data: { hName: 'span', hProperties: { className: ['restricted'], title: 'This points to a note that is not public' } },
  };
}

function link(url: string, text: string, className?: string): Link {
  return {
    type: 'link',
    url,
    children: [{ type: 'text', value: text }],
    data: className ? { hProperties: { className: [className] } } : undefined,
  };
}

function relativeAssetUrl(noteFile: string, asset: string): string {
  let rel = path.relative(path.dirname(noteFile), asset).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return encodeURI(rel);
}

function stripFirstLine(tree: Root, test: (line: string) => boolean): void {
  const first = tree.children[0];
  if (!first || first.type !== 'paragraph') return;
  const head = first.children[0];
  if (!head || head.type !== 'text') return;
  const newline = head.value.indexOf('\n');
  const line = newline === -1 ? head.value : head.value.slice(0, newline);
  if (!test(line)) return;
  if (newline === -1 && first.children.length === 1) {
    tree.children.shift();
    return;
  }
  head.value = newline === -1 ? '' : head.value.slice(newline + 1);
  if (!head.value) first.children.shift();
}

export function remarkObsidian() {
  return (tree: Root, file: VFile) => {
    if (typeof file.path !== 'string') return;
    const site = loadSite();
    const key = keyForFile(file.path);
    const self = site.byKey.get(key) ?? site.landings.get(key);
    const isLanding = path.basename(file.path) === '_landing.md';
    const warn = (message: string) => {
      const text = `${config.section}/${key}: ${message}`;
      if (!site.warnings.includes(text)) site.warnings.push(text);
      console.warn(`[obsidian] ${text}`);
    };

    if (isLanding) stripFirstLine(tree, (line) => /^\s*title:/i.test(line));
    else stripFirstLine(tree, (line) => parseTagLine(line) !== undefined);

    const slug = newHeadingSlugger();
    visit(tree, 'heading', (node) => {
      const id = slug(headingText(node, (target) => resolveNote(site, target, key) !== undefined).trim());
      node.data = { ...node.data, hProperties: { ...(node.data?.hProperties ?? {}), id } };
    });

    const noteUrl = (note: Note, headings: string[], label: string): string => {
      const base = note === self ? '' : note.url;
      if (!headings.length) return base || '#';
      const heading = findHeading(note, headings);
      if (!heading) {
        warn(`heading "${headings.join('#')}" not found in "${note.name}" (${label})`);
        return base || '#';
      }
      return `${base}#${heading.id}`;
    };

    const definitions = new Map<string, Definition>();
    visit(tree, 'definition', (node: Definition, index, parent) => {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
      if (parent && index !== undefined) {
        (parent.children as RootContent[]).splice(index, 1);
        return [SKIP, index];
      }
    });
    visit(tree, (node, index, parent) => {
      if (!parent || index === undefined || (node.type !== 'linkReference' && node.type !== 'imageReference')) return;
      const ref = node as LinkReference | ImageReference;
      const def = definitions.get(ref.identifier);
      let replacement: PhrasingContent;
      if (!def) replacement = { type: 'text', value: ref.type === 'imageReference' ? (ref.alt ?? '') : toString(ref) };
      else if (ref.type === 'imageReference') replacement = { type: 'image', url: def.url, title: def.title, alt: ref.alt };
      else replacement = { type: 'link', url: def.url, title: def.title, children: ref.children };
      (parent.children as PhrasingContent[]).splice(index, 1, replacement);
      return [SKIP, index];
    });

    visit(tree, 'text', (node: Text) => {
      if (node.value.includes('%%')) node.value = node.value.replace(/%%[\s\S]*?%%/g, '');
    });

    visit(tree, 'html', (node: Html, index, parent) => {
      if (!parent || index === undefined) return;
      const value = node.value.includes('<!--') ? node.value.replace(/<!--[\s\S]*?(?:-->|$)/g, '') : node.value;
      if (!value.trim()) {
        (parent.children as RootContent[]).splice(index, 1);
        return [SKIP, index];
      }
      const text: Text = { type: 'text', value };
      const replacement = FLOW_PARENTS.has(parent.type) ? ({ type: 'paragraph', children: [text] } as Paragraph) : text;
      (parent.children as RootContent[]).splice(index, 1, replacement as RootContent);
      return SKIP;
    });

    visit(tree, 'text', (node: Text, index, parent) => {
      if (!parent || index === undefined || parent.type === 'link' || node.data?.hName) return;
      if (!node.value.includes('[[')) return;
      const parts: PhrasingContent[] = [];
      let last = 0;
      for (const match of node.value.matchAll(WIKILINK)) {
        const [whole, bang, inner] = match;
        if (match.index > last) parts.push({ type: 'text', value: node.value.slice(last, match.index) });
        last = match.index + whole.length;
        parts.push(...convertWikilink(site, self, key, file.path as string, bang === '!', inner, warn, noteUrl));
      }
      if (!parts.length) return;
      if (last < node.value.length) parts.push({ type: 'text', value: node.value.slice(last) });
      (parent.children as PhrasingContent[]).splice(index, 1, ...parts);
      return [SKIP, index + parts.length];
    });

    visit(tree, 'link', (node: Link, index, parent) => {
      if (!parent || index === undefined) return;
      const url = node.url.trim();
      if (url === RESTRICTED_TARGET) {
        warn('link to a private note (scrubbed before sync)');
        (parent.children as PhrasingContent[]).splice(index, 1, restricted());
        return [SKIP, index + 1];
      }
      if (!isSafeHref(url)) {
        warn(`removed unsafe link target "${url}"`);
        (parent.children as PhrasingContent[]).splice(index, 1, ...node.children);
        return [SKIP, index];
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//') || url.startsWith('/')) return;
      const hash = url.indexOf('#');
      const target = hash === -1 ? url : url.slice(0, hash);
      const headings = hash === -1 ? [] : url.slice(hash + 1).split('#').filter(Boolean);
      if (!target) {
        if (self && headings.length) node.url = noteUrl(self, headings, url);
        else if (headings.length) node.url = `#${headings.at(-1)}`;
        return;
      }
      if (/\.md$/i.test(safeDecode(target)) || !path.extname(safeDecode(target))) {
        const note = resolveNote(site, target, key);
        if (note) {
          node.url = noteUrl(note, headings, url);
          return;
        }
      }
      warn(`link target "${safeDecode(url)}" is not part of this site`);
      (parent.children as PhrasingContent[]).splice(index, 1, restricted());
      return [SKIP, index + 1];
    });

    visit(tree, 'image', (node: Image, index, parent) => {
      if (!parent || index === undefined) return;
      const url = node.url.trim();
      if (url === RESTRICTED_TARGET) {
        warn('image from a private folder (scrubbed before sync)');
        (parent.children as PhrasingContent[]).splice(index, 1, restricted());
        return [SKIP, index + 1];
      }
      if (/^https?:/i.test(url) || url.startsWith('//')) {
        const href = url.startsWith('//') ? `https:${url}` : url;
        const external: PhrasingContent = parent.type === 'link' ? { type: 'text', value: node.alt || '' } : link(href, node.alt || 'External image', 'external-image');
        (parent.children as PhrasingContent[]).splice(index, 1, external);
        return [SKIP, index + 1];
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('/')) {
        warn(`removed image with unsupported source "${url}"`);
        (parent.children as PhrasingContent[]).splice(index, 1, restricted());
        return [SKIP, index + 1];
      }
      const asset = resolveAsset(site, url, key);
      if (!asset) {
        warn(`image "${safeDecode(url)}" not found`);
        (parent.children as PhrasingContent[]).splice(index, 1, restricted());
        return [SKIP, index + 1];
      }
      node.url = relativeAssetUrl(file.path as string, asset);
      node.data = { ...node.data, hProperties: { ...(node.data?.hProperties ?? {}), 'data-full': originalUrl(asset) } };
    });
  };
}

function convertWikilink(
  site: Site,
  self: Note | undefined,
  key: string,
  filePath: string,
  embed: boolean,
  inner: string,
  warn: (message: string) => void,
  noteUrl: (note: Note, headings: string[], label: string) => string,
): PhrasingContent[] {
  const parsed = parseWikilink(inner);
  const label = `[[${inner}]]`;
  if (parsed.target === RESTRICTED_TARGET) {
    warn(`${embed ? 'embed' : 'link'} to a private note (scrubbed before sync)`);
    return [restricted()];
  }
  if (embed && IMAGE_EXT.test(parsed.target)) {
    const asset = resolveAsset(site, parsed.target, key);
    if (!asset) {
      warn(`embedded image "${parsed.target}" not found`);
      return [restricted()];
    }
    const image: Image = {
      type: 'image',
      url: relativeAssetUrl(filePath, asset),
      alt: parsed.alias ?? path.basename(parsed.target, path.extname(parsed.target)),
    };
    image.data = { hProperties: { 'data-full': originalUrl(asset), ...(parsed.size ? { width: parsed.size.width, ...(parsed.size.height ? { height: parsed.size.height } : {}) } : {}) } };
    return [image];
  }
  if (!embed && IMAGE_EXT.test(parsed.target)) {
    return [{ type: 'text', value: parsed.alias ?? parsed.target }];
  }
  const note = parsed.target ? resolveNote(site, parsed.target, key) : self;
  if (!note) {
    warn(`${embed ? 'embed' : 'link'} ${label} does not resolve to a page on this site`);
    return [restricted()];
  }
  const shown = parsed.alias ?? [parsed.target || undefined, ...parsed.headings].filter(Boolean).join(' › ');
  const url = noteUrl(note, parsed.headings, label);
  if (embed) return [link(url, `↪ ${parsed.alias ?? note.title}`, 'embed-link')];
  return [link(url, shown || note.title)];
}
