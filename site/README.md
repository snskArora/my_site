# site

The Astro site: home page (`/`) and the blog (`/blogs`), rendered from Obsidian markdown. Details of the content model and pipeline are in [../wiki.md](../wiki.md).

## Commands

| Command | What it does |
|---|---|
| `npm run preview:vault` | Syncs your local vault (`VAULT_DIR`, default `~/Documents/notes`) into `.preview-content/` and starts the dev server |
| `npm run preview:vault -- --build` | Same, but a full production build served on port 4321 (search works here) |
| `npm run build` | Production build into `dist/` plus the Pagefind search index (always from an empty content cache) |
| `npm test` | Unit tests (content index, Obsidian links, rendering) |
| `npm run test:fixture` | Builds the test fixture site and checks every internal link and anchor |
| `npm run check:links` | Checks internal links and anchors in `dist/` |
| `npm run sync:check` | Runs the vault sync against remark on thousands of generated notes: same block structure, nothing private left outside code, code and structure unchanged (local only; reads `sync.py` from `VAULT_DIR`) |
| `npm run verify [dir]` | Headless Chrome over key pages at phone, tablet, laptop and wide sizes: console/CSP errors, horizontal overflow, theme, search; screenshots into `dir` |

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `CONTENT_DIR` | `../content` | Folder holding `manifest.json` and the synced folders (relative to this folder) |
| `CONTENT_SECTION` | `posts` | Which synced folder this build renders |
| `SECTION_BASE` | `/blogs` | URL prefix of that section (routes, links, feed and checks all follow it) |
| `SECTION_TITLE` | `Blogs` | Its display name |
| `SITE_URL` | `https://sanskararora.in` | Canonical origin |
| `GOATCOUNTER_URL` | empty | Public GoatCounter origin; analytics script is only added when set |
| `STRICT` | unset | `1` fails the build when a post has no manifest entry (used in CI) |

## Layout

- `src/lib/` content index (`content.ts`), Obsidian helpers, config, formatting
- `src/plugins/` remark plugin for Obsidian syntax, rehype extras (heading anchors, table wrappers)
- `src/pages/` home, OG images, 404, robots
- `src/routes/section/` blog index, posts, series, tags and RSS, registered under `SECTION_BASE` in `astro.config.ts`
- `deploy/nginx.conf`, `Dockerfile` the runtime image (copies `dist/`)
- `scripts/` link checker, browser verification, static server, vault preview, sync checker
- `test/` unit tests and a fixture vault
