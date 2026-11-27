import GithubSlugger from 'github-slugger';

export const RESTRICTED_TARGET = '::restricted::';

export interface Wikilink {
  target: string;
  headings: string[];
  block?: string;
  alias?: string;
  size?: { width?: number; height?: number };
}

export function parseWikilink(inner: string): Wikilink {
  const raw = inner.replace(/\\\|/g, '|');
  const pipe = raw.indexOf('|');
  const ref = (pipe === -1 ? raw : raw.slice(0, pipe)).trim();
  const after = pipe === -1 ? undefined : raw.slice(pipe + 1).trim();

  let size: Wikilink['size'];
  let alias: string | undefined = after || undefined;
  const sizeMatch = after?.match(/^(\d+)(?:x(\d+))?$/);
  if (sizeMatch) {
    size = { width: Number(sizeMatch[1]), height: sizeMatch[2] ? Number(sizeMatch[2]) : undefined };
    alias = undefined;
  }

  let target = ref;
  let block: string | undefined;
  const caret = target.indexOf('#^');
  if (caret !== -1) {
    block = target.slice(caret + 2);
    target = target.slice(0, caret);
  }
  const [file, ...headings] = target.split('#');
  return { target: file.trim(), headings: headings.map((h) => h.trim()).filter(Boolean), block, alias, size };
}

const OBSIDIAN_STRIP = /[!"#$%&()*+,.:;<=>?@^`{|}~/[\]\\]/g;

export function headingKey(text: string): string {
  return text.replace(OBSIDIAN_STRIP, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const LEADING_SYMBOLS = /^[^\p{L}\p{N}]+/u;

export function stripLeadingSymbols(text: string): string {
  return text.replace(LEADING_SYMBOLS, '').trim();
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function naturalCompare(a: string, b: string): number {
  return collator.compare(stripLeadingSymbols(a), stripLeadingSymbols(b));
}

export function slugify(text: string): string {
  return stripLeadingSymbols(text)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function newHeadingSlugger() {
  const slugger = new GithubSlugger();
  return (text: string) => slugger.slug(text);
}

const TAG_TOKEN = /^#[\p{L}\p{N}_\-/]+$/u;

export function parseTagLine(line: string): string[] | undefined {
  const tokens = line.trim().split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0 || !tokens.every((t) => TAG_TOKEN.test(t) && /[\p{L}_\-/]/u.test(t.slice(1)))) return undefined;
  return tokens.map((t) => t.slice(1).toLowerCase());
}

export function normalizeTags(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
  return list
    .map((t) => String(t).trim().replace(/^#/, '').toLowerCase())
    .filter(Boolean);
}

export function isSafeHref(href: string): boolean {
  const scheme = href.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!scheme) return true;
  return ['http', 'https', 'mailto'].includes(scheme[1].toLowerCase());
}

export type Resolves = (target: string) => boolean;
const always: Resolves = () => true;

function visible(link: Wikilink, resolves: Resolves): boolean {
  return link.target !== RESTRICTED_TARGET && (!link.target || resolves(link.target));
}

export function inlineText(text: string, resolves: Resolves = always): string {
  return text
    .replace(/!?\[\[([^\n]+?)\]\]/g, (whole, inner: string) => {
      if (whole.startsWith('!')) return '';
      const link = parseWikilink(inner);
      if (!visible(link, resolves)) return 'access restricted';
      return link.alias ?? [link.target, ...link.headings].filter(Boolean).join(' › ');
    })
    .replace(/%%[\s\S]*?%%/g, '');
}

export function restrictUnresolved(text: string, resolves: Resolves): string {
  return text.replace(/(!?)\[\[([^\n]+?)\]\]/g, (whole, bang: string, inner: string) =>
    bang || visible(parseWikilink(inner), resolves) ? whole : 'access restricted',
  );
}

export function plainText(text: string, resolves: Resolves = always): string {
  return inlineText(text, resolves).replace(/\s+/g, ' ').trim();
}
