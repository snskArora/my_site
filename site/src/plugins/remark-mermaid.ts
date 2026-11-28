import crypto from 'node:crypto';
import type { Element, ElementContent, Root as HastRoot } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import type { Code, Parent, Root } from 'mdast';
import { visit } from 'unist-util-visit';
import type { VFile } from 'vfile';
import { config } from '../lib/config';
import { keyForFile, loadSite } from '../lib/content';
import { renderMermaid, type MermaidTheme } from '../lib/mermaid';

const THEMES: MermaidTheme[] = ['light', 'dark'];

function textOf(node: Element | HastRoot): string {
  return node.children.map((child) => (child.type === 'text' ? child.value : child.type === 'element' ? textOf(child) : '')).join('');
}

function styleHashes(node: Element | HastRoot, out: Set<string>): void {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (child.tagName === 'style') out.add(`sha256-${crypto.createHash('sha256').update(textOf(child)).digest('base64')}`);
    else styleHashes(child, out);
  }
}

function variant(svg: string, theme: MermaidTheme, hashes: Set<string>): Element {
  const parsed = fromHtml(svg, { fragment: true });
  const root = parsed.children.find((node): node is Element => node.type === 'element' && node.tagName === 'svg');
  if (!root) throw new Error('Mermaid returned no <svg>');
  styleHashes(root, hashes);
  return {
    type: 'element',
    tagName: 'div',
    properties: { className: [`mermaid-${theme}`], ...(theme === 'dark' ? { dataPagefindIgnore: '' } : {}) },
    children: [root as ElementContent],
  };
}

export function remarkMermaid() {
  return async (tree: Root, file: VFile) => {
    const blocks: { node: Code; parent: Parent; index: number }[] = [];
    visit(tree, 'code', (node: Code, index, parent) => {
      if (parent && index !== undefined && node.lang?.toLowerCase() === 'mermaid') blocks.push({ node, parent, index });
    });
    if (!blocks.length) return;

    const hashes = new Set<string>();
    await Promise.all(
      blocks.map(async ({ node, parent, index }, n) => {
        const id = `mermaid-${crypto.createHash('sha256').update(node.value).digest('hex').slice(0, 8)}-${n}`;
        const results = await Promise.all(THEMES.map((theme) => renderMermaid(`${id}-${theme}`, node.value, theme)));
        const failed = results.find((r) => 'error' in r);
        if (failed && 'error' in failed) {
          if (typeof file.path === 'string') {
            const site = loadSite();
            const text = `${config.section}/${keyForFile(file.path)}: Mermaid diagram ${n + 1} could not be rendered and is shown as code (${failed.error.split('\n')[0]})`;
            if (!site.warnings.includes(text)) site.warnings.push(text);
            console.warn(`[mermaid] ${text}`);
          }
          return;
        }
        const children = results.map((r, i) => variant((r as { svg: string }).svg, THEMES[i], hashes));
        parent.children[index] = {
          type: 'mermaidDiagram',
          data: { hName: 'figure', hProperties: { className: ['mermaid'] }, hChildren: children },
        } as unknown as Code;
      }),
    );

    const data = file.data as { astro?: { frontmatter?: Record<string, unknown> } };
    data.astro ??= {};
    data.astro.frontmatter ??= {};
    data.astro.frontmatter.styleHashes = [...hashes];
  };
}
