import type { APIContext } from 'astro';
import { contentType, exportDevto } from '../../../lib/devto';

export async function getStaticPaths() {
  const { files } = await exportDevto();
  return [...files.keys()].map((file) => ({ params: { file } }));
}

export async function GET({ params }: APIContext) {
  const { files } = await exportDevto();
  const data = files.get(params.file as string);
  if (!data) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(data), { headers: { 'Content-Type': contentType(params.file as string) } });
}
