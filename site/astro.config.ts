import { unified } from '@astrojs/markdown-remark';
import sitemap from '@astrojs/sitemap';
import expressiveCode from 'astro-expressive-code';
import type { AstroIntegration } from 'astro';
import { defineConfig } from 'astro/config';
import { config } from './src/lib/config';
import { closeMermaid } from './src/lib/mermaid';
import { rehypeExtras } from './src/plugins/rehype-extras';
import { remarkCallouts } from './src/plugins/remark-callouts';
import { remarkMermaid } from './src/plugins/remark-mermaid';
import { remarkObsidian } from './src/plugins/remark-obsidian';

const sectionRoutes: AstroIntegration = {
  name: 'section-routes',
  hooks: {
    'astro:config:setup': ({ injectRoute }) => {
      if (config.basePath) injectRoute({ pattern: '/', entrypoint: './src/routes/home.astro' });
      const routes: [string, string][] = [
        ['', 'index.astro'],
        ['/[slug]', '[slug].astro'],
        ['/series/[...path]', 'series/[...path].astro'],
        ['/tags/[tag]', 'tags/[tag].astro'],
        ['/rss.xml', 'rss.xml.ts'],
        ['/originals/[file]', 'originals.ts'],
      ];
      if (config.copy.crossposted) routes.push(['/devto/posts.json', 'devto/posts.json.ts'], ['/devto/files/[file]', 'devto/[file].ts']);
      for (const [pattern, entry] of routes) {
        injectRoute({ pattern: `${config.basePath}${pattern}` || '/', entrypoint: `./src/routes/section/${entry}` });
      }
    },
  },
};

const mermaidBrowser: AstroIntegration = {
  name: 'mermaid-browser',
  hooks: {
    'astro:build:done': closeMermaid,
    'astro:server:done': closeMermaid,
  },
};

const goatcounterOrigin = config.goatcounter ? new URL(config.goatcounter).origin : '';
const extra = (value: string) => (value ? [value] : []);

export default defineConfig({
  site: config.siteUrl,
  trailingSlash: 'never',
  build: { format: 'file' },
  prefetch: { prefetchAll: true, defaultStrategy: 'hover' },
  image: { layout: 'constrained', responsiveStyles: true },
  markdown: {
    syntaxHighlight: false,
    processor: unified({
      gfm: true,
      smartypants: false,
      remarkPlugins: [remarkObsidian, remarkCallouts, remarkMermaid],
      rehypePlugins: [rehypeExtras],
    }),
  },
  integrations: [
    sectionRoutes,
    mermaidBrowser,
    expressiveCode({
      themes: ['github-dark-dimmed', 'github-light'],
      themeCssSelector: (theme) => `[data-theme='${theme.type}']`,
      useDarkModeMediaQuery: false,
      defaultProps: { wrap: false },
      styleOverrides: {
        codeFontFamily: "'JetBrains Mono Variable', ui-monospace, SFMono-Regular, Menlo, monospace",
        codeFontSize: '0.875rem',
        borderRadius: '0.5rem',
      },
    }),
    sitemap({ filter: (page) => !page.includes('/og/') && !page.includes('/devto/') && !page.includes('/originals/') }),
  ],
  security: {
    csp: {
      directives: [
        "default-src 'self'",
        `img-src 'self' data: ${goatcounterOrigin}`.trim(),
        "font-src 'self'",
        `connect-src 'self' ${goatcounterOrigin}`.trim(),
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ],
      styleDirective: { resources: ["'self'", { resource: "'unsafe-inline'", kind: 'attribute' }] },
      scriptDirective: { resources: ["'self'", "'wasm-unsafe-eval'", ...extra(goatcounterOrigin)] },
    },
  },
  vite: {
    build: { assetsInlineLimit: 0 },
    server: { fs: { allow: ['.', config.contentDir] } },
  },
});
