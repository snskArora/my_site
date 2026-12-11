import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';

const require = createRequire(import.meta.url);
const mermaidJs = require.resolve('mermaid/dist/mermaid.min.js');
const mermaidVersion: string = JSON.parse(fs.readFileSync(path.join(path.dirname(mermaidJs), '..', 'package.json'), 'utf8')).version;
const fontDir = path.dirname(require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'));
const cacheDir = path.resolve('node_modules/.cache/mermaid-svg');

export type MermaidTheme = 'light' | 'dark';

const fontFamily = "'Inter Variable', ui-sans-serif, system-ui, sans-serif";
const themes: Record<MermaidTheme, Record<string, unknown>> = {
  light: {
    theme: 'base',
    look: 'classic',
    themeVariables: {
      darkMode: false,
      fontFamily,
      fontSize: '15px',
      background: '#ffffff',
      primaryColor: '#e9effc',
      primaryBorderColor: '#2f5fd0',
      primaryTextColor: '#171a21',
      secondaryColor: '#f3f4f8',
      tertiaryColor: '#ffffff',
      lineColor: '#646d7d',
      textColor: '#171a21',
      edgeLabelBackground: '#ffffff',
      clusterBkg: '#f3f4f8',
      clusterBorder: '#cdd2dc',
      noteBkgColor: '#fbf3e0',
      noteTextColor: '#171a21',
      noteBorderColor: '#9a6500',
    },
  },
  dark: {
    theme: 'base',
    look: 'classic',
    themeVariables: {
      darkMode: true,
      fontFamily,
      fontSize: '15px',
      background: '#11141b',
      primaryColor: '#1b2232',
      primaryBorderColor: '#8fb2ff',
      primaryTextColor: '#e4e7ee',
      secondaryColor: '#161a23',
      tertiaryColor: '#11141b',
      lineColor: '#8a93a3',
      textColor: '#e4e7ee',
      edgeLabelBackground: '#11141b',
      clusterBkg: '#161a23',
      clusterBorder: '#343c4c',
      noteBkgColor: '#2a2415',
      noteTextColor: '#e4e7ee',
      noteBorderColor: '#f2c46d',
    },
  },
};

let browser: Promise<Browser> | undefined;
let page: Promise<Page> | undefined;
let shotPage: Promise<Page> | undefined;
let queue: Promise<unknown> = Promise.resolve();
const memory = new Map<string, Promise<RenderResult>>();
const pngMemory = new Map<string, Promise<PngResult>>();

export type RenderResult = { svg: string } | { error: string };
export type PngResult = { png: Buffer } | { error: string };

function chromePath(): string {
  const found = process.env.CHROME_PATH ?? ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
  if (!found) throw new Error('Mermaid diagrams are rendered with headless Chrome at build time, but no Chrome was found; set CHROME_PATH');
  return found;
}

function fontFace(file: string, range: string): string {
  const data = fs.readFileSync(path.join(fontDir, file)).toString('base64');
  return `@font-face{font-family:'Inter Variable';font-style:normal;font-weight:100 900;font-display:block;src:url(data:font/woff2;base64,${data}) format('woff2');unicode-range:${range};}`;
}

function fontCss(): string {
  return `${fontFace('inter-latin-wght-normal.woff2', 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD')}${fontFace('inter-latin-ext-wght-normal.woff2', 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF')}body{font-family:${fontFamily}}`;
}

async function openPage(): Promise<Page> {
  browser ??= chromium.launch({ executablePath: chromePath(), headless: true });
  const p = await (await browser).newPage();
  await p.setContent(`<!doctype html><html><head><style>${fontCss()}</style></head><body></body></html>`);
  await p.addScriptTag({ path: mermaidJs });
  await p.evaluate(() => document.fonts.load("16px 'Inter Variable'"));
  return p;
}

async function renderInBrowser(id: string, code: string, theme: MermaidTheme): Promise<RenderResult> {
  page ??= openPage();
  const p = await page;
  return p.evaluate(
    async ({ id, code, config }) => {
      const mermaid = (window as unknown as { mermaid: { initialize: (c: object) => void; render: (id: string, code: string) => Promise<{ svg: string }> } }).mermaid;
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', ...config });
      try {
        return { svg: (await mermaid.render(id, code)).svg };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      } finally {
        document.getElementById(`d${id}`)?.remove();
        document.getElementById(id)?.remove();
      }
    },
    { id, code, config: themes[theme] },
  );
}

export function renderMermaid(id: string, code: string, theme: MermaidTheme): Promise<RenderResult> {
  const key = crypto.createHash('sha256').update(JSON.stringify([mermaidVersion, themes[theme], id, code])).digest('hex');
  const cached = memory.get(key);
  if (cached) return cached;
  const file = path.join(cacheDir, `${key}.svg`);
  const result = (async (): Promise<RenderResult> => {
    if (fs.existsSync(file)) return { svg: fs.readFileSync(file, 'utf8') };
    const run = queue.then(() => renderInBrowser(id, code, theme));
    queue = run.catch(() => undefined);
    const rendered = await run;
    if ('svg' in rendered) {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(file, rendered.svg);
    }
    return rendered;
  })();
  memory.set(key, result);
  return result;
}

async function openShotPage(): Promise<Page> {
  browser ??= chromium.launch({ executablePath: chromePath(), headless: true });
  const p = await (await browser).newPage({ deviceScaleFactor: 2 });
  await p.setContent(
    `<!doctype html><html><head><style>${fontCss()}body{margin:0;background:#fff}#shot{display:inline-block;padding:24px;background:#fff}</style></head><body><div id="shot"></div></body></html>`,
  );
  await p.evaluate(() => document.fonts.load("16px 'Inter Variable'"));
  return p;
}

// A PNG of the light diagram, for places that cannot show inline SVG (the dev.to copies).
export function renderMermaidPng(id: string, code: string): Promise<PngResult> {
  const key = crypto.createHash('sha256').update(JSON.stringify(['png', mermaidVersion, themes.light, id, code])).digest('hex');
  const cached = pngMemory.get(key);
  if (cached) return cached;
  const file = path.join(cacheDir, `${key}.png`);
  const result = (async (): Promise<PngResult> => {
    if (fs.existsSync(file)) return { png: fs.readFileSync(file) };
    const rendered = await renderMermaid(`${id}-light`, code, 'light');
    if ('error' in rendered) return rendered;
    const run = queue.then(async () => {
      shotPage ??= openShotPage();
      const p = await shotPage;
      await p.evaluate((svg) => {
        const shot = document.getElementById('shot') as HTMLElement;
        shot.innerHTML = svg;
        const el = shot.querySelector('svg');
        const box = el?.viewBox.baseVal;
        if (el && box && box.width) {
          el.setAttribute('width', String(box.width));
          el.setAttribute('height', String(box.height));
          el.style.maxWidth = 'none';
        }
      }, rendered.svg);
      return p.locator('#shot').screenshot({ type: 'png' });
    });
    queue = run.catch(() => undefined);
    const png = await run;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, png);
    return { png };
  })();
  pngMemory.set(key, result);
  return result;
}

export async function closeMermaid(): Promise<void> {
  const open = browser;
  browser = undefined;
  page = undefined;
  shotPage = undefined;
  if (open) await (await open).close();
}
