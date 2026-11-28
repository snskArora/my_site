import fs from 'node:fs';
import path from 'node:path';

const dist = path.resolve(process.argv[2] ?? 'dist');
const pages = new Map();

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs);
    else if (entry.name.endsWith('.html')) pages.set(abs, fs.readFileSync(abs, 'utf8'));
  }
}

function resolveTarget(urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0]);
  const base = path.join(dist, clean);
  for (const candidate of [base, `${base}.html`, path.join(base, 'index.html')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

const TAG = /<[a-zA-Z][^\s>/]*(?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*\s*\/?>/g;
const tagsOf = (html) => [...html.matchAll(TAG)].map((m) => m[0]).join('\n');

const idsCache = new Map();
function ids(file) {
  if (!idsCache.has(file)) {
    const html = pages.get(file) ?? fs.readFileSync(file, 'utf8');
    idsCache.set(file, new Set([...tagsOf(html).matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
  }
  return idsCache.get(file);
}

walk(dist);
const problems = [];
let checked = 0;
for (const [file, html] of pages) {
  const from = '/' + path.relative(dist, file).split(path.sep).join('/');
  const tags = tagsOf(html);
  const refs = [...tags.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
  const srcsets = [...tags.matchAll(/\ssrcset="([^"]+)"/g)].flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+/)[0]));
  for (const raw of [...refs, ...srcsets]) {
    const ref = raw.replace(/&amp;/g, '&');
    if (/^(https?:|mailto:|data:|\/\/)/.test(ref)) continue;
    checked++;
    const [urlPath, fragment] = ref.split('#');
    const target = urlPath ? resolveTarget(urlPath.startsWith('/') ? urlPath : path.posix.join(path.posix.dirname(from), urlPath)) : file;
    if (!target) {
      problems.push(`${from}: missing target ${ref}`);
      continue;
    }
    if (fragment && target.endsWith('.html') && !ids(target).has(decodeURIComponent(fragment))) {
      problems.push(`${from}: missing anchor ${ref}`);
    }
  }
}

console.log(`Checked ${checked} internal references across ${pages.size} pages.`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
