import type { Element, ElementContent, Root } from 'hast';
import { SKIP, visit } from 'unist-util-visit';

const ANCHORED = new Set(['h2', 'h3', 'h4']);

export function rehypeExtras() {
  return (tree: Root) => {
    visit(tree, 'element', (node: Element, index, parent) => {
      if (ANCHORED.has(node.tagName) && typeof node.properties?.id === 'string') {
        const anchor: ElementContent = {
          type: 'element',
          tagName: 'a',
          properties: { className: ['anchor'], href: `#${node.properties.id}`, ariaLabel: 'Link to this section', dataPagefindIgnore: '' },
          children: [{ type: 'text', value: '#' }],
        };
        node.children.push(anchor);
        return;
      }
      if (node.tagName === 'table' && parent && index !== undefined) {
        const wrapper: Element = {
          type: 'element',
          tagName: 'div',
          properties: { className: ['table-wrap'], tabIndex: 0 },
          children: [node],
        };
        parent.children.splice(index, 1, wrapper);
        return [SKIP, index + 1];
      }
      if (node.tagName === 'a' && typeof node.properties?.href === 'string' && /^https?:\/\//.test(node.properties.href)) {
        node.properties.rel = ['noopener', 'noreferrer'];
      }
    });
  };
}
