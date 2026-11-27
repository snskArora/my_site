export interface Env {
  DEVTO_URL: string;
  HASHNODE_URL: string;
}

const ORIGIN_DOWN = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);

function wantsPage(request: Request): boolean {
  return (request.method === 'GET' || request.method === 'HEAD') && (request.headers.get('accept') ?? '').includes('text/html');
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function fallbackPage(env: Env): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Back soon · Sanskar Arora</title>
<style>
:root{color-scheme:dark light;--bg:#0c0e13;--fg:#e4e7ee;--muted:#8a93a3;--accent:#8fb2ff;--border:#252b37}
@media (prefers-color-scheme:light){:root{--bg:#fbfbfd;--fg:#171a21;--muted:#646d7d;--accent:#2f5fd0;--border:#e2e5ec}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:1.5rem;background:var(--bg);color:var(--fg);font:1.0625rem/1.65 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:32rem}
p.tag{margin:0 0 .8rem;color:var(--muted);font:.78rem ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase}
h1{margin:0 0 .8rem;font-size:clamp(1.8rem,1.4rem + 2vw,2.4rem);line-height:1.15;letter-spacing:-.02em}
p{color:var(--muted)}
ul{display:flex;flex-wrap:wrap;gap:.75rem;margin:1.6rem 0 0;padding:0;list-style:none}
a{display:inline-block;padding:.6rem 1rem;border:1px solid var(--border);border-radius:.6rem;color:var(--accent);text-decoration:none;font-weight:600}
a:hover{border-color:var(--accent)}
</style>
</head>
<body>
<main>
<p class="tag">sanskararora.in · temporarily offline</p>
<h1>The homelab behind this site is taking a break.</h1>
<p>This site runs on a cluster in my house, and right now it is not answering. Everything I write is also published on dev.to and Hashnode, so you can keep reading there.</p>
<ul>
<li><a href="${escape(env.DEVTO_URL)}">Read on dev.to</a></li>
<li><a href="${escape(env.HASHNODE_URL)}">Read on Hashnode</a></li>
</ul>
</main>
</body>
</html>`;
  return new Response(html, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '300',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(request);
    } catch {
      return wantsPage(request) ? fallbackPage(env) : new Response('Origin unavailable', { status: 503 });
    }
    if (ORIGIN_DOWN.has(response.status) && wantsPage(request)) return fallbackPage(env);
    return response;
  },
};
