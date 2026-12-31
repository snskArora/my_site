import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Resvg } from '@resvg/resvg-js';
import type { APIContext } from 'astro';
import satori from 'satori';
import { config } from '../../lib/config';
import { loadSite, type Note } from '../../lib/content';
import { isReused } from '../../lib/incremental';
import { formatDate } from '../../lib/format';

const require = createRequire(import.meta.url);
const font = (weight: 400 | 700) =>
  fs.readFileSync(require.resolve(`@fontsource/inter/files/inter-latin-${weight}-normal.woff`));
const fonts = [
  { name: 'Inter', data: font(400), weight: 400 as const, style: 'normal' as const },
  { name: 'Inter', data: font(700), weight: 700 as const, style: 'normal' as const },
];

const clean = (text: string) => text.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{2753}]/gu, '').replace(/\s+/g, ' ').trim();

export function getStaticPaths() {
  const site = loadSite();
  return [
    { params: { slug: 'default' }, props: { key: undefined } },
    ...site.notes.filter((note) => !isReused(note)).map((note) => ({ params: { slug: `${note.slug}-${note.id}` }, props: { key: note.key } })),
  ];
}

type El = { type: string; props: Record<string, unknown> };
const h = (type: string, style: Record<string, unknown>, children?: unknown): El => ({ type, props: { style, children } });

function card(note?: Note): El {
  const site = loadSite();
  const series = note?.folder.length ? site.seriesByPath.get(note.folder.join('/'))?.title : undefined;
  const title = note ? clean(note.title) : 'Homelab war stories, design notes and deep dives';
  const eyebrow = note ? (series ? clean(series) : config.sectionTitle) : config.siteName;
  const footerRight = note ? `${formatDate(note.published)}${note.tags.length ? ` · #${note.tags.slice(0, 3).join(' #')}` : ''}` : config.sectionTitle;
  return h(
    'div',
    {
      width: 1200,
      height: 630,
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'space-between',
      padding: '72px 80px',
      backgroundColor: '#0c0e13',
      backgroundImage: 'radial-gradient(circle at 88% 12%, rgba(143,178,255,0.28), rgba(12,14,19,0) 55%)',
      color: '#e4e7ee',
      fontFamily: 'Inter',
    },
    [
      h('div', { display: 'flex', fontSize: 26, color: '#8fb2ff', letterSpacing: 2, textTransform: 'uppercase' }, eyebrow),
      h('div', { display: 'flex', fontSize: title.length > 70 ? 54 : 66, fontWeight: 700, lineHeight: 1.12, letterSpacing: -1.5 }, title),
      h('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 24, color: '#8a93a3' }, [
        h('div', { display: 'flex', alignItems: 'center', gap: 16 }, [
          h(
            'div',
            {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 48,
              height: 48,
              borderRadius: 12,
              backgroundImage: 'linear-gradient(135deg, #8fb2ff, #b18cff)',
              color: '#0c0e13',
              fontWeight: 700,
              fontSize: 20,
            },
            'sa',
          ),
          h('div', { display: 'flex', color: '#e4e7ee' }, new URL(config.siteUrl).host),
        ]),
        h('div', { display: 'flex' }, footerRight),
      ]),
    ],
  );
}

export async function GET({ props }: APIContext) {
  const note = props.key ? loadSite().byKey.get(props.key as string) : undefined;
  const svg = await satori(card(note) as never, { width: 1200, height: 630, fonts });
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: 1200 } }).render().asPng();
  return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
}
