import path from 'node:path';

const siteRoot = process.cwd();

function env(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

function sectionBase(value: string): string {
  const base = `/${value.replace(/^\/+|\/+$/g, '')}`;
  if (base === '/' || !/^\/[a-z0-9][a-z0-9/_-]*$/i.test(base)) throw new Error(`SECTION_BASE must look like /blogs, got "${value}"`);
  return base;
}

export const config = {
  siteUrl: env('SITE_URL', 'https://sanskararora.in'),
  siteName: env('SITE_NAME', 'Sanskar Arora'),
  contentDir: path.resolve(siteRoot, env('CONTENT_DIR', '../content')),
  section: env('CONTENT_SECTION', 'posts'),
  basePath: sectionBase(env('SECTION_BASE', '/blogs')),
  sectionTitle: env('SECTION_TITLE', 'Blogs'),
  goatcounter: process.env.GOATCOUNTER_URL?.trim() || '',
  strict: process.env.STRICT === '1',
  links: {
    devto: 'https://dev.to/snskarora/',
    hashnode: 'https://sunny-snskarora.hashnode.dev/',
    airflow: 'https://airflow.sanskararora.in/',
    grafana: 'https://grafana.sanskararora.in/',
  },
};

export const sectionDir = path.join(config.contentDir, config.section);

export function pagePath(pathname: string): string {
  return pathname.replace(/\.html$/, '').replace(/\/index$/, '') || '/';
}
