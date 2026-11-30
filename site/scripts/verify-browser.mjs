import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { serve } from './serve.mjs';

const dist = path.resolve('dist');
const outDir = path.resolve(process.argv[2] ?? '.verify');
const chrome = process.env.CHROME_PATH ?? ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
if (!chrome) throw new Error('No Chrome found; set CHROME_PATH');
fs.mkdirSync(outDir, { recursive: true });

const sitemap = fs.readFileSync(path.join(dist, 'sitemap-0.xml'), 'utf8');
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
const profile = JSON.parse(fs.readFileSync('sites.json', 'utf8'))[process.env.SITE ?? 'main_site'];
const trimmed = (process.env.SECTION_BASE ?? profile.base).replace(/^\/+|\/+$/g, '');
const prefix = trimmed ? `/${trimmed}` : '';
const base = prefix || '/';
const isPost = (u) => u.startsWith(`${prefix}/`) && /^[^/]+-[0-9a-f]{6,}$/.test(u.slice(prefix.length + 1));
const html = (u) => fs.readFileSync(path.join(dist, `${u}.html`), 'utf8');
const post = urls.find((u) => isPost(u) && html(u).includes('<img')) ?? urls.find(isPost);
if (!post) throw new Error(`No post pages under ${base} in the sitemap`);
const diagram = urls.find((u) => isPost(u) && u !== post && html(u).includes('class="mermaid"'));
const heading = html(post).match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1].replace(/<[^>]+>/g, '') ?? '';
const searchTerm = process.env.VERIFY_SEARCH ?? heading.split(/[^\p{L}]+/u).filter((w) => w.length >= 4).sort((a, b) => b.length - a.length)[0] ?? 'the';
const pages = [...new Set(['/', base, post, diagram, urls.find((u) => u.startsWith(`${prefix}/series/`)), urls.find((u) => u.startsWith(`${prefix}/tags/`)), '/does-not-exist'])].filter(Boolean);
const viewports = [
  { name: 'phone', width: 360, height: 740 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'laptop', width: 1366, height: 768 },
  { name: 'wide', width: 1920, height: 1080 },
];

const server = await serve(dist);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: chrome, headless: true });
const problems = [];

for (const viewport of viewports) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  for (const url of pages) {
    const page = await context.newPage();
    const issues = [];
    page.on('console', (msg) => {
      const source = msg.location()?.url ?? '';
      if (source && !source.startsWith(origin)) return;
      if (['error', 'warning'].includes(msg.type()) && !(url === '/does-not-exist' && msg.text().includes('status of 404'))) issues.push(`console ${msg.type()}: ${msg.text()}`);
    });
    page.on('pageerror', (err) => issues.push(`page error: ${err.message}`));
    page.on('response', (res) => {
      if (res.url().startsWith(origin) && res.status() >= 400 && !(url === '/does-not-exist' && res.url() === `${origin}${url}`)) issues.push(`HTTP ${res.status()} ${res.url()}`);
    });
    await page.goto(`${origin}${url}`, { waitUntil: 'networkidle' });
    const overflow = await page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      if (document.documentElement.scrollWidth <= width + 1) return [];
      return [...document.querySelectorAll('body *')]
        .filter((el) => el.getBoundingClientRect().right > width + 1 && !el.closest('.table-wrap, .expressive-code pre, .toc-side, figure.mermaid'))
        .slice(0, 5)
        .map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}`);
    });
    if (overflow.length) issues.push(`horizontal overflow: ${overflow.join(', ')}`);
    const name = `${viewport.name}${url === '/' ? '-home' : url.replace(/\//g, '-')}`.slice(0, 80);
    await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: url !== base || viewport.name !== 'wide' });
    for (const issue of issues) problems.push(`[${viewport.name}] ${url}: ${issue}`);
    await page.close();
  }
  await context.close();
}

const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
const page = await context.newPage();
page.on('pageerror', (err) => problems.push(`[interact] page error: ${err.message}`));
page.on('console', (msg) => msg.type() === 'error' && (msg.location()?.url ?? origin).startsWith(origin) && problems.push(`[interact] console: ${msg.text()}`));
await page.goto(`${origin}${base}`, { waitUntil: 'networkidle' });
if ((await page.getAttribute('html', 'data-theme')) !== 'dark') problems.push('[interact] default theme is not dark');
await page.click('[data-theme-toggle]');
await page.reload({ waitUntil: 'networkidle' });
if ((await page.getAttribute('html', 'data-theme')) !== 'light') problems.push('[interact] theme choice did not persist');
await page.screenshot({ path: path.join(outDir, 'interact-light-blogs.png'), fullPage: true });
await page.click('[data-theme-toggle]');
const seriesFold = page.locator('[data-fold="series"]');
if (await seriesFold.count()) {
  const state = await seriesFold.evaluate((fold) => {
    const top = [...fold.querySelectorAll('.fold-body > ul.tree > li')];
    return {
      open: fold.open,
      first: !fold.parentElement.previousElementSibling?.matches('section'),
      loose: top.filter((li) => li.matches('.leaf')).length,
      openSeries: fold.querySelectorAll('ul.tree details[open]').length,
    };
  });
  if (!state.open || !state.first || state.loose || state.openSeries) problems.push(`[interact] Series box is wrong: ${JSON.stringify(state)}`);
  await seriesFold.locator(':scope > summary').click();
  if (await seriesFold.evaluate((d) => d.open)) problems.push('[interact] Series box did not collapse');
  await seriesFold.locator(':scope > summary').click();
}
const branch = page.locator('[data-fold="series"] li.branch').first();
if (await branch.count()) {
  const details = branch.locator(':scope > details');
  const toggle = details.locator(':scope > summary > .toggle');
  const before = page.url();
  for (const open of [true, false]) {
    await toggle.click();
    if ((await details.evaluate((d) => d.open)) !== open || page.url() !== before) problems.push(`[interact] series arrow did not ${open ? 'expand' : 'collapse'} in place`);
  }
  const link = details.locator(':scope > summary > a.label');
  const target = new URL(await link.getAttribute('href'), origin).pathname;
  await link.click();
  await page.waitForURL((url) => url.pathname === target, { timeout: 5000 }).catch(() => problems.push(`[interact] series name did not open ${target}`));
  await page.goto(`${origin}${base}`, { waitUntil: 'networkidle' });
}
const latestCount = await page.locator('section[aria-labelledby="latest-heading"] time').count();
if (latestCount < 1 || latestCount > 6) problems.push(`[interact] Latest shows ${latestCount} posts, expected 1 to 6`);
const allFold = page.locator('[data-fold="all"]');
const sortSelect = allFold.locator('[data-sort-select]');
await allFold.locator(':scope > summary').click();
if (!(await allFold.evaluate((d) => d.open))) problems.push('[interact] All posts did not expand');
const leafTitles = () => page.$$eval('[data-fold="all"] ul.tree > li.leaf > a, [data-fold="all"] ul.tree > li.branch > details > summary .label', (els) => els.map((el) => el.textContent.trim()));
if (await allFold.locator('[data-sort-control]').isHidden()) problems.push('[interact] sort control is not shown');
const before = await leafTitles();
await sortSelect.selectOption('title-desc');
if ((await page.$$eval('[data-sort-select]', (els) => els.map((el) => el.value))).some((v) => v !== 'title-desc')) problems.push('[interact] sort controls are out of sync');
const after = await leafTitles();
await page.reload({ waitUntil: 'networkidle' });
await allFold.locator(':scope > summary').click();
if ((await sortSelect.inputValue()) !== 'title-desc') problems.push('[interact] sort choice did not persist');
if (JSON.stringify(await leafTitles()) !== JSON.stringify(after)) problems.push('[interact] saved sort order was not applied after reload');
if (before.length > 2 && JSON.stringify(before) === JSON.stringify(after)) problems.push('[interact] sorting by title Z-A did not change the order');
await sortSelect.selectOption('default');
if (JSON.stringify(await leafTitles()) !== JSON.stringify(before)) problems.push('[interact] default order was not restored');
await allFold.locator(':scope > summary').click();
await page.keyboard.press('/');
await page.fill('[data-search-input]', searchTerm);
try {
  await page.waitForSelector('[data-search-results] li', { timeout: 5000 });
  await page.screenshot({ path: path.join(outDir, 'interact-search.png') });
} catch {
  problems.push(`[interact] search for "${searchTerm}" returned no results (${await page.textContent('[data-search-status]')})`);
}
await context.close();

await browser.close();
server.close();
console.log(`Checked ${pages.length} pages at ${viewports.length} sizes; screenshots in ${outDir}`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
