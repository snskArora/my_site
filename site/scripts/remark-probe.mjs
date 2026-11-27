import { readFileSync } from 'node:fs';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';

const FRONTMATTER = /(?:^﻿?|^\s*\n)(?:---|\+\+\+)([\s\S]*?\n)(?:---|\+\+\+)/;
const FLOW = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);
const PHRASING = new Set(['text', 'emphasis', 'strong', 'delete', 'inlineCode', 'break', 'link', 'image', 'linkReference', 'imageReference', 'footnoteReference']);

const docs = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const processor = unified().use(remarkParse).use(remarkGfm);

const out = docs.map((doc) => {
  const front = FRONTMATTER.exec(doc);
  const body = front ? doc.slice(front[0].length) : doc;
  const tree = processor.parse(body);
  const visible = body.split('');
  const lines = {};
  const mark = (node, kind) => {
    const { start, end } = node.position;
    const last = end.column === 1 && end.line > start.line ? end.line - 1 : end.line;
    for (let l = start.line; l <= last; l++) lines[l] = kind;
  };
  const exposed = [];
  const code = [];
  const inline = [];
  const blocks = [];
  visit(tree, (node, _index, parent) => {
    if (node.type === 'code' || node.type === 'inlineCode') {
      for (let i = node.position.start.offset; i < node.position.end.offset; i++) if (!'\r\n'.includes(visible[i])) visible[i] = ' ';
    }
    if (node.type === 'code') {
      mark(node, 'code');
      code.push(node.value);
      blocks.push('code');
      return;
    }
    if (node.type === 'inlineCode') {
      inline.push(node.value);
      return;
    }
    const flowHtml = node.type === 'html' && parent && FLOW.has(parent.type);
    if (node.type === 'table') mark(node, 'table');
    if (flowHtml) mark(node, 'html');
    if (node.type === 'text' || node.type === 'html') exposed.push(node.value);
    for (const key of ['url', 'title', 'alt']) if (typeof node[key] === 'string') exposed.push(node[key]);
    if (node.type !== 'root' && node.type !== 'tableCell' && !PHRASING.has(node.type) && (node.type !== 'html' || flowHtml)) {
      blocks.push([node.type, node.depth ?? '', node.ordered ?? '', node.spread ?? '', node.checked ?? '', node.type === 'tableRow' ? node.children.length : ''].join(':'));
    }
  });
  const uncommented = visible.join('').replace(/%%[\s\S]*?(?:%%|$)|<!--[\s\S]*?(?:-->|$)/g, '');
  return { lines, front: front ? front[0] : '', exposed: exposed.join('\n'), uncommented, code, inline, blocks };
});
process.stdout.write(JSON.stringify(out));
