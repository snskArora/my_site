# worker

A Cloudflare Worker on `sanskararora.in/*`. It forwards every request (through the Cloudflare cache) and, when the homelab does not answer (502, 503, 504, 520 to 527, 530 or a failed fetch) on a page request, serves a small "back soon" page that links to dev.to and Hashnode. Asset requests and real 404s pass through untouched.

| Command | What it does |
|---|---|
| `npm test` | Unit tests with a mocked origin |
| `npx wrangler deploy --dry-run` | Bundles without deploying |
| `npm run deploy` | Deploys (CI does this on `main` when `worker/` changes) |

The profile links are `vars` in [wrangler.jsonc](wrangler.jsonc). Setup and context are in [../wiki.md](../wiki.md#fallback-worker).
