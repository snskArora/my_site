import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const env = { DEVTO_URL: 'https://dev.to/example/', HASHNODE_URL: 'https://example.hashnode.dev/' };
const page = (path = '/blogs') => new Request(`https://sanskararora.in${path}`, { headers: { accept: 'text/html,application/xhtml+xml' } });
const asset = () => new Request('https://sanskararora.in/_astro/a.css', { headers: { accept: 'text/css' } });

afterEach(() => vi.unstubAllGlobals());

describe('fallback worker', () => {
  it('passes healthy responses through untouched', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
    const res = await worker.fetch(page(), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('passes real 404s through', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nf', { status: 404 })));
    expect((await worker.fetch(page('/nope'), env)).status).toBe(404);
  });

  it.each([502, 504, 521, 530])('serves the fallback page when the origin returns %i', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status })));
    const res = await worker.fetch(page(), env);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.text();
    expect(body).toContain('https://dev.to/example/');
    expect(body).toContain('https://example.hashnode.dev/');
  });

  it('serves the fallback page when the fetch itself fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('boom'))));
    expect((await worker.fetch(page(), env)).status).toBe(503);
  });

  it('does not replace failing asset requests with HTML', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 530 })));
    const res = await worker.fetch(asset(), env);
    expect(res.status).toBe(530);
    expect(await res.text()).toBe('down');
  });
});
