import type { APIContext } from 'astro';
import fs from 'node:fs';
import { loadSite } from '../../lib/content';
import { contentType, IMAGE_EXT, originalName } from '../../lib/originals';

export function getStaticPaths() {
  return loadSite()
    .assets.filter((file) => IMAGE_EXT.test(file))
    .map((file) => ({ params: { file: originalName(file) }, props: { path: file } }));
}

export function GET({ params, props }: APIContext) {
  return new Response(new Uint8Array(fs.readFileSync(props.path as string)), { headers: { 'Content-Type': contentType(params.file as string) } });
}
