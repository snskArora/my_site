import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { Element, ElementContent } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import type { Blockquote, Paragraph, PhrasingContent, Root, RootContent } from 'mdast';
import { visit } from 'unist-util-visit';

const require = createRequire(import.meta.url);

const TYPES: Record<string, { icon: string; aliases: string[] }> = {
  note: { icon: 'pencil', aliases: [] },
  abstract: { icon: 'clipboard-list', aliases: ['summary', 'tldr'] },
  info: { icon: 'info', aliases: [] },
  todo: { icon: 'circle-check', aliases: [] },
  tip: { icon: 'flame', aliases: ['hint', 'important'] },
  success: { icon: 'check', aliases: ['check', 'done'] },
  question: { icon: 'circle-help', aliases: ['help', 'faq'] },
  warning: { icon: 'triangle-alert', aliases: ['caution', 'attention'] },
  failure: { icon: 'x', aliases: ['fail', 'missing'] },
  danger: { icon: 'zap', aliases: ['error'] },
  bug: { icon: 'bug', aliases: [] },
  example: { icon: 'list', aliases: [] },
  quote: { icon: 'quote', aliases: ['cite'] },
};

const CANONICAL = new Map<string, string>();
for (const [name, { aliases }] of Object.entries(TYPES)) {
  CANONICAL.set(name, name);
  for (const alias of aliases) CANONICAL.set(alias, name);
}

export const MARKER = /^\[!([^\]|\s]+)(?:\|[^\]]*)?\]([+-]?)(?:[ \t]+|(?=\n)|$)/;
const icons = new Map<string, Element>();

function icon(name: string): Element {
  let svg = icons.get(name);
  if (!svg) {
    const file = require.resolve(`lucide-static/icons/${name}.svg`);
    const parsed = fromHtml(fs.readFileSync(file, 'utf8'), { fragment: true, space: 'svg' });
    svg = parsed.children.find((node): node is Element => node.type === 'element');
    if (!svg) throw new Error(`lucide icon ${name} has no <svg>`);
    svg.properties = { ...svg.properties, className: ['callout-svg'], width: '18', height: '18', ariaHidden: 'true', focusable: 'false' };
    icons.set(name, svg);
  }
  return structuredClone(svg);
}

export function splitFirstLine(children: PhrasingContent[]): { title: PhrasingContent[]; rest: PhrasingContent[] } {
  const title: PhrasingContent[] = [];
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type === 'break') return { title, rest: children.slice(i + 1) };
    if (node.type === 'text') {
      const newline = node.value.indexOf('\n');
      if (newline !== -1) {
        const before = node.value.slice(0, newline);
        const after = node.value.slice(newline + 1);
        if (before) title.push({ type: 'text', value: before });
        const rest = children.slice(i + 1);
        return { title, rest: after ? [{ type: 'text', value: after }, ...rest] : rest };
      }
    }
    title.push(node);
  }
  return { title, rest: [] };
}

export function trimTitle(title: PhrasingContent[]): PhrasingContent[] {
  const last = title[title.length - 1];
  if (last?.type === 'text') last.value = last.value.replace(/[ \t]+$/, '');
  return title.filter((node) => node.type !== 'text' || node.value !== '');
}

export function remarkCallouts() {
  return (tree: Root) => {
    visit(tree, 'blockquote', (node: Blockquote) => {
      const first = node.children[0];
      if (first?.type !== 'paragraph') return;
      const head = first.children[0];
      if (head?.type !== 'text') return;
      const match = MARKER.exec(head.value);
      if (!match) return;

      const written = match[1];
      const type = CANONICAL.get(written.toLowerCase()) ?? 'note';
      const fold = match[2];
      head.value = head.value.slice(match[0].length);
      const { title, rest } = splitFirstLine(first.children);
      const titleNodes = trimTitle(title);
      if (!titleNodes.length) titleNodes.push({ type: 'text', value: written.charAt(0).toUpperCase() + written.slice(1).toLowerCase() });

      const body: RootContent[] = node.children.slice(1);
      const restNodes = rest.filter((n) => n.type !== 'text' || n.value.trim() !== '');
      if (restNodes.length) body.unshift({ ...first, children: rest } as Paragraph);

      const iconNode = { type: 'calloutIcon', data: { hName: 'span', hProperties: { className: ['callout-icon'] }, hChildren: [icon(TYPES[type].icon)] as ElementContent[] } };
      const titleInner = { type: 'calloutTitleText', children: titleNodes, data: { hName: 'span', hProperties: { className: ['callout-title-text'] } } };
      const titleNode = {
        type: 'calloutTitle',
        children: [iconNode, titleInner],
        data: { hName: fold ? 'summary' : 'div', hProperties: { className: ['callout-title'] } },
      };
      const content = { type: 'calloutContent', children: body, data: { hName: 'div', hProperties: { className: ['callout-content'] } } };

      node.children = (body.length ? [titleNode, content] : [titleNode]) as unknown as Blockquote['children'];
      node.data = {
        ...node.data,
        hName: fold ? 'details' : 'div',
        hProperties: { className: ['callout'], dataCallout: type, ...(fold === '+' ? { open: true } : {}) },
      };
    });
  };
}
