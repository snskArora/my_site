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

const listenPage = urls.find((u) => isPost(u) && ['class="mermaid"', '<table', 'expressive-code'].every((m) => html(u).includes(m))) ?? diagram ?? post;
const fakeSpeech = () => {
  window.__spoken = [];
  const voices = [{ name: 'Test Natural', lang: 'en-US', voiceURI: 'test-natural', default: true, localService: true }];
  let timer;
  const synth = {
    getVoices: () => voices,
    addEventListener() {},
    pause() {},
    resume() {},
    cancel() {
      clearTimeout(timer);
    },
    speak(utterance) {
      window.__spoken.push({ text: utterance.text, rate: utterance.rate, voice: utterance.voice?.voiceURI });
      timer = setTimeout(() => utterance.onend?.(new Event('end')), 20);
    },
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text;
      this.rate = 1;
    }
  };
};
{
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await context.addInitScript(fakeSpeech);
  const page = await context.newPage();
  page.on('pageerror', (err) => problems.push(`[listen] page error: ${err.message}`));
  await page.goto(`${origin}${listenPage}`, { waitUntil: 'networkidle' });
  const player = page.locator('[data-listen]');
  if (!profile.listen) {
    if (await player.count()) problems.push('[listen] player is on a site without listen');
  } else if (!(await player.isVisible())) {
    problems.push(`[listen] player is not shown on ${listenPage}`);
  } else {
    const spoken = () => page.evaluate(() => window.__spoken.map((s) => s.text));
    const settle = () => page.waitForTimeout(250);
    await page.click('[data-listen-toggle]');
    await page.waitForFunction(() => window.__spoken.length >= 3);
    const first = (await spoken())[0];
    const opening = await page.evaluate(() => {
      const el = document.querySelector('.prose .listen-target');
      const copy = el.cloneNode(true);
      copy.querySelectorAll('.listen-play, .anchor, svg').forEach((n) => n.remove());
      return copy.textContent.replace(/\s+/g, ' ').trim();
    });
    if (!opening.startsWith(first.replace(/\.$/, '').slice(0, 40))) problems.push(`[listen] reading did not start at the top: "${first}" vs "${opening.slice(0, 60)}"`);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
    await page.waitForTimeout(300);
    const floating = await page.evaluate(() => {
      const el = document.querySelector('[data-listen]');
      return { on: el.classList.contains('is-floating'), top: el.getBoundingClientRect().top, header: document.querySelector('.site-header').getBoundingClientRect().bottom };
    });
    if (!floating.on || floating.top < floating.header - 1) problems.push(`[listen] player did not float under the header while playing: ${JSON.stringify(floating)}`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(300);
    if (await player.evaluate((el) => el.classList.contains('is-floating'))) problems.push('[listen] player kept floating at the top of the page');
    const addresses = await page.evaluate(() => [...document.querySelectorAll('.prose a')].some((a) => a.textContent.includes('://')));
    if ((await page.locator('.listen-current').count()) !== 1) problems.push('[listen] no single highlighted paragraph');
    await page.click('[data-listen-toggle]');
    await settle();
    const paused = (await spoken()).length;
    await settle();
    if ((await spoken()).length !== paused) problems.push('[listen] speech kept going after pause');
    for (const [selector, phrase] of [['figure.mermaid', 'Diagram skipped.'], ['.expressive-code', 'Code block skipped.'], ['.table-wrap', 'Table, ']]) {
      const target = page.locator(`.prose ${selector}`).first();
      if (!(await target.count())) continue;
      const before = (await spoken()).length;
      if (selector === '.table-wrap') {
        const heading = await target.evaluate((el) => {
          let node = el.previousElementSibling;
          while (node && !node.querySelector(':scope > .listen-play')) node = node.previousElementSibling;
          node?.querySelector(':scope > .listen-play')?.click();
          return Boolean(node);
        });
        if (!heading) continue;
        await page.waitForFunction((n) => { const t = window.__spoken.slice(n); const i = t.findIndex((s) => s.text.startsWith('Table, ')); return i !== -1 && t.length > i + 1; }, before, { timeout: 15000 }).catch(() => problems.push('[listen] a table was not announced'));
        const row = await page.evaluate((n) => window.__spoken.slice(n).find((s, i, all) => all[i - 1]?.text.startsWith('Table, '))?.text ?? '', before);
        if (!row.includes(': ')) problems.push(`[listen] table row not read as "header: value": "${row}"`);
      } else {
        await target.evaluate((el) => el.querySelector(':scope > .listen-play').click());
        await page.waitForFunction((n) => window.__spoken.length > n, before);
        if ((await spoken())[before] !== phrase) problems.push(`[listen] ${selector} was read as "${(await spoken())[before]}", expected "${phrase}"`);
      }
      await page.click('[data-listen-toggle]');
      await settle();
    }
    await page.selectOption('[data-listen-rate]', '1.5');
    const marked = await page.evaluate(() => [...document.querySelectorAll('.prose .listen-target')].indexOf(document.querySelector('.listen-current')));
    await page.click('[data-listen-next]');
    const moved = await page.evaluate(() => [...document.querySelectorAll('.prose .listen-target')].indexOf(document.querySelector('.listen-current')));
    if (moved < marked) problems.push('[listen] next paragraph did not move forward');
    await page.click('[data-listen-toggle]');
    await page.waitForFunction(() => window.__spoken.length > 0);
    await settle();
    if ((await page.evaluate(() => window.__spoken.at(-1).rate)) !== 1.5) problems.push('[listen] speed change was not used');
    const seconds = (value) => value.split(':').map(Number).reduce((sum, n) => sum * 60 + n, 0);
    const clock = async () => (await page.textContent('[data-listen-time]')).split(' / ');
    const [elapsed, total] = await clock();
    if (!/^\d+:\d\d(:\d\d)?$/.test(elapsed) || !/^\d+:\d\d(:\d\d)?$/.test(total) || seconds(elapsed) <= 0) problems.push(`[listen] clock looks wrong: "${elapsed} / ${total}"`);
    await page.click('[data-listen-toggle]');
    const max = Number(await page.getAttribute('[data-listen-seek]', 'max'));
    if (Math.abs(max - seconds(total)) > 1) problems.push(`[listen] seek bar max ${max} does not match total ${total}`);
    await page.$eval('[data-listen-seek]', (el, value) => {
      el.value = String(value);
      el.dispatchEvent(new Event('input'));
      el.dispatchEvent(new Event('change'));
    }, Math.floor(max * 0.9));
    const [sought, sameTotal] = await clock();
    if (sameTotal !== total || Math.abs(seconds(sought) - max * 0.9) > max * 0.1 + 30) problems.push(`[listen] seeking to 90% showed ${sought} / ${sameTotal}`);
    if (await player.evaluate((el) => el.classList.contains('is-playing'))) problems.push('[listen] seeking while paused started playback');
    const spokenBefore = (await spoken()).length;
    await page.click('[data-listen-toggle]');
    await page.waitForFunction((n) => window.__spoken.length > n, spokenBefore);
    const resumedAt = await page.evaluate(() => [...document.querySelectorAll('.prose .listen-target, .prose tr')].indexOf(document.querySelector('.listen-current')));
    const all = await page.evaluate(() => document.querySelectorAll('.prose .listen-target, .prose tr').length);
    if (resumedAt < all * 0.5) problems.push(`[listen] playback after seeking to 90% started at element ${resumedAt} of ${all}`);
    await page.click('[data-listen-toggle]');
    await page.reload({ waitUntil: 'networkidle' });
    if ((await page.textContent('[data-listen-label]')) !== 'Resume') problems.push('[listen] position was not remembered');
    if ((await page.inputValue('[data-listen-rate]')) !== '1.5') problems.push('[listen] speed was not remembered');
    await page.screenshot({ path: path.join(outDir, 'interact-listen.png') });
    await page.click('[data-listen-toggle]');
    await settle();
    await page.screenshot({ path: path.join(outDir, 'interact-listen-playing.png') });
    await page.click('[data-listen-toggle]');
    await settle();
    const picked = await page.evaluate(() => {
      document.querySelector('[data-listen-pick]').click();
      const target = document.querySelectorAll('.prose p.listen-target')[4];
      if (!target) return null;
      const inner = target.querySelector(':scope > :not(.listen-play)') ?? target;
      inner.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return { ok: document.querySelector('.listen-current') === target, picking: document.documentElement.classList.contains('listen-picking') };
    });
    if (picked) {
      await settle();
      const playingNow = await player.evaluate((el) => el.classList.contains('is-playing'));
      if (!picked.ok || picked.picking || !playingNow) problems.push(`[listen] picking a paragraph did not play from it: ${JSON.stringify({ ...picked, playingNow })}`);
    }
    if (addresses && (await spoken()).some((t) => t.includes('://'))) problems.push('[listen] a web address was read out letter by letter');
    await page.click('[data-listen-close]');
    const closed = await player.evaluate((el) => ({ floating: el.classList.contains('is-floating'), close: el.querySelector('[data-listen-close]').hidden }));
    if (closed.floating || !closed.close) problems.push(`[listen] close did not reset the player: ${JSON.stringify(closed)}`);
  }
  await context.close();
}

const zoomPages = [post, diagram].filter((u) => u && /<img|class="mermaid"/.test(html(u)));
for (const [label, options] of [
  ['laptop', { viewport: { width: 1366, height: 900 } }],
  ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }],
]) {
  const context = await browser.newContext(options);
  for (const url of zoomPages) {
    const page = await context.newPage();
    page.on('pageerror', (err) => problems.push(`[zoom ${label}] ${url}: page error: ${err.message}`));
    page.on('response', (res) => {
      if (res.url().startsWith(origin) && res.status() >= 400) problems.push(`[zoom ${label}] ${url}: HTTP ${res.status()} ${res.url()}`);
    });
    await page.goto(`${origin}${url}`, { waitUntil: 'networkidle' });
    const counts = await page.evaluate(() => ({
      images: document.querySelectorAll('.prose img').length,
      diagrams: document.querySelectorAll('.prose figure.mermaid').length,
      buttons: document.querySelectorAll('.prose .zoom-btn').length,
      originals: [...document.querySelectorAll('.prose img')].filter((img) => img.dataset.full).length,
    }));
    if (counts.buttons !== counts.images + counts.diagrams) problems.push(`[zoom ${label}] ${url}: ${counts.buttons} buttons for ${counts.images} images and ${counts.diagrams} diagrams`);
    if (counts.originals !== counts.images) problems.push(`[zoom ${label}] ${url}: only ${counts.originals} of ${counts.images} images link their original`);
    const state = () =>
      page.evaluate(() => {
        const dialog = document.querySelector('[data-zoom]');
        const content = dialog.querySelector('[data-zoom-content]');
        const img = content.querySelector('img');
        return {
          open: dialog.open,
          level: dialog.querySelector('[data-zoom-level]').textContent,
          transform: content.style.transform,
          src: img ? new URL(img.src).pathname : null,
          natural: img ? img.naturalWidth : null,
          svg: !!content.querySelector('svg'),
          box: content.getBoundingClientRect().width,
          locked: document.documentElement.classList.contains('zoom-open'),
        };
      });
    const kinds = [
      ['image', '.prose .zoom-frame:has(> img) .zoom-btn'],
      ['diagram', '.prose .zoom-figure .zoom-btn'],
    ];
    for (const [kind, selector] of kinds) {
      const btn = page.locator(selector).first();
      if (!(await btn.count())) continue;
      await btn.scrollIntoViewIfNeeded();
      await btn.click({ force: true });
      if (kind === 'image') {
        const full = await page.locator(selector).first().evaluate((el) => el.parentElement.querySelector('img').dataset.full);
        await page.waitForFunction((f) => new URL(document.querySelector('[data-zoom-content] img')?.src ?? 'http://x/').pathname === f, full, { timeout: 5000 }).catch(() => {});
        const opened = await state();
        const size = await page.evaluate((f) => new Promise((done) => { const i = new Image(); i.onload = () => done(i.naturalWidth); i.src = f; }), full);
        if (!opened.open || opened.src !== full || opened.natural !== size) problems.push(`[zoom ${label}] ${url}: image viewer did not show the original: ${JSON.stringify({ ...opened, full, size })}`);
      } else {
        const opened = await state();
        if (!opened.open || !opened.svg || opened.box < 50) problems.push(`[zoom ${label}] ${url}: diagram viewer is empty: ${JSON.stringify(opened)}`);
      }
      const fitted = await state();
      if (!fitted.locked) problems.push(`[zoom ${label}] ${url}: page behind the viewer can still scroll`);
      await page.screenshot({ path: path.join(outDir, `zoom-${label}-${kind}.png`) });
      await page.click('[data-zoom-in]');
      await page.click('[data-zoom-in]');
      const bigger = await state();
      if (parseInt(bigger.level) <= parseInt(fitted.level)) problems.push(`[zoom ${label}] ${url}: zoom in did not enlarge (${fitted.level} → ${bigger.level})`);
      const stage = await page.locator('[data-zoom-stage]').boundingBox();
      const cx = stage.x + stage.width / 2;
      const cy = stage.y + stage.height / 2;
      if (label === 'laptop') {
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx - 120, cy - 80, { steps: 5 });
        await page.mouse.up();
        const dragged = await state();
        if (dragged.transform === bigger.transform) problems.push(`[zoom ${label}] ${url}: dragging did not move the view`);
        await page.mouse.wheel(0, 400);
        const wheeled = await state();
        if (parseInt(wheeled.level) >= parseInt(bigger.level)) problems.push(`[zoom ${label}] ${url}: wheel did not zoom out (${bigger.level} → ${wheeled.level})`);
        await page.click('[data-zoom-actual]');
        if ((await state()).level !== '100%') problems.push(`[zoom ${label}] ${url}: 1:1 did not show actual size`);
      }
      await page.click('[data-zoom-fit]');
      const back = await state();
      if (back.level !== fitted.level) problems.push(`[zoom ${label}] ${url}: Fit did not return to ${fitted.level} (got ${back.level})`);
      if (label === 'phone') {
        await page.touchscreen.tap(cx, cy);
        await page.waitForTimeout(80);
        await page.touchscreen.tap(cx, cy);
        await page.waitForTimeout(80);
        const tapped = await state();
        if (tapped.level === back.level) problems.push(`[zoom ${label}] ${url}: double tap did not zoom`);
        await page.click('[data-zoom-fit]');
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      const closed = await state();
      if (closed.open || closed.locked) problems.push(`[zoom ${label}] ${url}: Escape did not close the viewer`);
    }
    const image = page.locator('.prose img.zoom-target').first();
    if (await image.count()) {
      await image.scrollIntoViewIfNeeded();
      await image.click();
      if (!(await state()).open) problems.push(`[zoom ${label}] ${url}: clicking the image did not open it`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
    }
    await page.close();
  }
  await context.close();
}

await browser.close();
server.close();
console.log(`Checked ${pages.length} pages at ${viewports.length} sizes; screenshots in ${outDir}`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
