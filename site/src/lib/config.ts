import path from 'node:path';
import profiles from '../../sites.json';

const siteRoot = process.cwd();

function env(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

function sectionBase(value: string): string {
  const trimmed = value.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  const base = `/${trimmed}`;
  if (!/^\/[a-z0-9][a-z0-9/_-]*$/i.test(base)) throw new Error(`SECTION_BASE must look like /blogs or /, got "${value}"`);
  return base;
}

export type SiteKey = keyof typeof profiles;
const siteKey = env('SITE', 'main_site') as SiteKey;
const profile = profiles[siteKey];
if (!profile) throw new Error(`SITE must be one of ${Object.keys(profiles).join(', ')}, got "${siteKey}"`);
const basePath = sectionBase(env('SECTION_BASE', profile.base));

export const config = {
  site: siteKey,
  siteUrl: env('SITE_URL', profile.siteUrl),
  siteName: env('SITE_NAME', 'Sanskar Arora'),
  contentDir: path.resolve(siteRoot, env('CONTENT_DIR', '../content')),
  section: env('CONTENT_SECTION', profile.section),
  basePath,
  sectionHome: basePath || '/',
  sectionTitle: env('SECTION_TITLE', profile.title),
  noun: profile.noun,
  order: profile.order as 'date' | 'title',
  copy: { eyebrow: profile.eyebrow, description: profile.description, lede: profile.lede, crossposted: profile.crossposted },
  listen: profile.listen,
  sites: (Object.keys(profiles) as SiteKey[]).map((key) => ({
    key,
    title: profiles[key].title,
    href: key === siteKey ? basePath || '/' : new URL(profiles[key].base, profiles[key].siteUrl).href,
  })),
  goatcounter: process.env.GOATCOUNTER_URL?.trim() || '',
  incrementalBase: process.env.INCREMENTAL_BASE?.trim() ? path.resolve(siteRoot, process.env.INCREMENTAL_BASE.trim()) : '',
  strict: process.env.STRICT === '1',
  links: {
    devto: 'https://dev.to/snskarora/',
    airflow: 'https://airflow.sanskararora.in/',
    grafana: 'https://grafana.sanskararora.in/',
    sso: 'https://auth.sanskararora.in/',
  },
};

export const sectionDir = path.join(config.contentDir, config.section);

export function pagePath(pathname: string): string {
  return pathname.replace(/\.html$/, '').replace(/\/index$/, '') || '/';
}
