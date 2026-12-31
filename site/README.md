# site

The Astro code behind both sites: the main site (home page `/` and the blog `/blogs`) and the notes site (notes.sanskararora.in), rendered from Obsidian markdown. `SITE` picks the profile from `sites.json`. Details of the content model and pipeline are in [../wiki.md](../wiki.md).

## Commands

| Command | What it does |
|---|---|
| `npm run preview:vault` | Syncs your local vault (`VAULT_DIR`, default `~/Documents/notes`) into `.preview-content/` and starts the dev server |
| `npm run preview:vault -- --build` | Same, but a full production build served on port 4321 (search works here) |
| `npm run preview:vault -- --site notes_site` | Same for the notes site (combine with `--build`) |
| `npm run build` | Production build into `dist/` plus the Pagefind search index (always from an empty content cache) |
| `npm test` | Unit tests (content index, Obsidian links, rendering, callouts, Mermaid) |
| `npm run test:fixture` | Builds the test fixture site and checks every internal link and anchor |
| `npm run check:links` | Checks internal links and anchors in `dist/` |
| `npm run sync:check` | Runs the vault sync against remark on thousands of generated notes: same block structure, nothing private left outside code, code and structure unchanged (local only; reads `sync.py` from `VAULT_DIR`) |
| `npm run verify [dir]` | Headless Chrome over key pages at phone, tablet, laptop and wide sizes: console/CSP errors, horizontal overflow, theme, sort control, search; screenshots into `dir` (set `SITE` for the notes site) |

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `SITE` | `main_site` | Site profile from `sites.json` (`main_site`, `notes_site`); the defaults below come from it |
| `CONTENT_DIR` | `../content` | Folder holding `manifest.json` and the synced folders (relative to this folder) |
| `CONTENT_SECTION` | from profile | Which synced folder this build renders |
| `SECTION_BASE` | from profile | URL prefix of that section, or `/` for the root (routes, links, feed and checks all follow it) |
| `SECTION_TITLE` | from profile | Its display name |
| `SITE_URL` | from profile | Canonical origin |
| `CHROME_PATH` | system Chrome | Browser used to render Mermaid diagrams at build time and for `verify` |
| `GOATCOUNTER_URL` | empty | Public GoatCounter origin; analytics script is only added when set |
| `INCREMENTAL_BASE` | unset | Folder made by `scripts/fetch-base.sh`; note pages not affected by the changes are copied from it (set by CI for sites with `"build": "incremental"`) |
| `STRICT` | unset | `1` fails the build when a post has no manifest entry (used in CI) |

## Layout

- `src/lib/` content index (`content.ts`), Obsidian helpers, config, formatting
- `src/plugins/` remark plugins for Obsidian syntax, callouts and Mermaid (rendered by `src/lib/mermaid.ts`), rehype extras (heading anchors, table wrappers)
- `src/pages/` OG images, 404, robots
- `src/routes/home.astro` the main site's home page, registered at `/` only when the section has a base path
- `src/routes/section/` section index, notes, series, tags and RSS, registered under `SECTION_BASE` in `astro.config.ts`
- `deploy/nginx.conf`, `Dockerfile` the runtime image (copies `dist/`)
- `scripts/` published site fetcher for incremental builds, link checker, browser verification, static server, vault preview, sync checker
- `test/` unit tests and a fixture vault
