# sanskararora.in wiki

Full documentation of the site, its content pipeline and its deployment. Decisions and their reasoning are recorded separately in `decision.md` and `pad.md` (local, not committed).

## Architecture

```
Obsidian vault (private repo)
  posts/, learningDocs/        ── push ──▶  vault workflow (.github/workflows/site-sync.yml)
                                              sync.py: copy, git dates + ids, scrub private links
                                              GitHub App token (contents:write on my_site only)
                                                   │ push
                                                   ▼
my_site repo, branch `content`  ── repository_dispatch ──▶  main_site workflow (.github/workflows/main_site.yml)
                                                              test, build, link check, browser check
                                                              image ghcr.io/snskarora/my_site/main_site:<ts>-<sha>
                                                                   │ tag pinned by hand in lab (automatic deploys later, P30)
                                                                   ▼
lab cluster: Kustomization `apps` ─▶ Deployment `main-site` in namespace `main-site` (nginx, 2 replicas)
                                                                   │
Cloudflare: Tunnel ─▶ edge cache (HTML 30 days, purged on deploy) ─▶ fallback Worker ─▶ visitors
```

Trust boundaries:

- Nothing that can read the vault ever leaves it. The vault pushes; the site repo never holds a vault credential (D18, D44).
- The vault's credential can only write repository contents of `my_site`, not workflows, and a ruleset keeps `main` for the owner, so a leaked credential can only change posts (D22, D36). Raw HTML in posts is shown as text and unsafe link schemes are dropped, so posts cannot inject scripts (D35).
- Links from posts to anything outside the synced folders are replaced in the vault before they leave it, so private note names do not reach the public repo (D25). The sync parses notes with the block rules of the site's renderer (remark), including its quirks, and `npm run sync:check` tests that on tens of thousands of generated notes; it scrubs its own output again until nothing changes, then checks the published text against the list of private vault files and stops without writing anything if a reference survives (in code only references that look real are checked; details in `pad.md` P32, P46, P50 to P52). Obsidian comments (`%% … %%`, `<!-- … -->`) are removed together with everything inside them, only notes and images are published, and symlinks are never followed. Images are searched the same way, including their metadata, compressed PNG text and embedded Excalidraw scenes (P47). Not covered: a private note's name written as plain text (not a link) is published as written.

## Content model

Source folders in the vault: `posts/` (the blog) and `learningDocs/` (a future clone at notes.sanskararora.in). The same rules apply to both.

| Thing | Rule |
|---|---|
| Post | Any `.md` file under the section folder (lowercase extension, like Obsidian) |
| Title | The filename without `.md` (emoji included). A YAML `title:` overrides it |
| Tags | The first non-empty line when it consists only of `#tags` (e.g. `#kubernetes #homelab` or `#kubernetes, #homelab`); removed from the body. A YAML `tags:` list overrides it. Tags elsewhere in the body are left as text |
| Series | A folder directly under the section; folders inside it are sub-series, to any depth |
| Series name | The folder name, unless the first line of the folder's `_landing.md` is `title: Something` (or YAML `title:`) |
| Series landing page | `_landing.md` in the folder; its body is shown above the post list. The list is always shown, even without a landing page |
| Static folders | Folders starting with `_` (e.g. `_static` for pasted images) and dot folders are never listed as series; their files can still be linked and embedded |
| macOS leftovers | Anything starting with `._` is skipped entirely |
| Publish date | First commit that added the file (renames keep it). Shown in IST |
| Updated date | Last commit that touched the file; shown when it differs from the publish date |
| Id | 6 hex characters derived from the first commit and the original path; stable across renames and moves |
| Drafts | Not a concept: anything pushed is published (D4) |

### URLs

| Page | URL |
|---|---|
| Home | `/` |
| Blog index | `/blogs` |
| Post | `/blogs/<slug>-<id>` (slug from the filename, emoji and punctuation dropped) |
| Series / sub-series | `/blogs/series/<series>/<sub-series>...` |
| Tag | `/blogs/tags/<tag>` |
| Feed | `/blogs/rss.xml` |
| Sitemap | `/sitemap-index.xml` |
| Social image | `/og/<slug>-<id>.png` |

Moving a post between series keeps its URL. Renaming the file changes the slug part, so the URL changes and the old one stops working, like a deleted post (D5).

### Ordering

- Blog index: the latest 10 posts by publish date, newest first.
- The "All posts" tree and series pages: series and sub-series alphabetically, then posts oldest to newest. Sub-series come before posts at every level.
- Alphabetical and tie-breaking comparisons ignore leading emoji and use natural number order (Episode 2 before Episode 10). Posts published on the same day (IST) are ordered by filename, whatever the time of day.

## Obsidian support

| Syntax | Result |
|---|---|
| `[[Note]]`, `[[Note\|alias]]`, `[[folder/Note]]` | Link to the post; resolved like Obsidian (relative path, then section path, then filename, nearest wins) |
| `[[Note#Heading]]`, `[[#Heading]]`, `[[Note#H1#H2]]` | Link to the heading anchor |
| `[text](Note%20Name.md#Heading%20Text)`, `[text](#Heading%20Text)` | Same, for markdown-style links |
| `[text][ref]` with `[ref]: Note.md` | Same as the inline form |
| `![[image.png]]`, `![[image.png\|300]]`, `![alt](_static/x.png)` | Optimised responsive image (WebP, sized, lazy) |
| `![[Note]]` | A link to the note (no transclusion) |
| `![alt](https://…)` | A link to the external image (no third-party requests) |
| `%% comment %%`, `<!-- comment -->` | Removed (not in code or frontmatter; a stray `%%` starts a comment, as in Obsidian) |
| `[[image.png]]` (no `!`) | Plain text |
| Links to anything not on this site | A build warning and an "access restricted" marker (also on series landing pages, which can link to their own headings) |
| Raw HTML (`<tag>`) | Shown as text, never interpreted |
| `javascript:` and other non-web link schemes | Link removed, text kept, build warning |

Heading matching follows Obsidian's own rule: URL-decode the fragment, split nested parts on `#`, and compare after replacing ``!"#$%&()*+,.:;<=>?@^`{|}~/[]\`` with spaces, collapsing whitespace and lowercasing. Heading ids are github-slugger slugs, computed the same way for the index and the rendered page; the fixture build checks every anchor.

Code blocks and inline code are never changed, so bash `[[ … ]]` tests stay as written. The one exception to "anything goes in code": a code block that contains a link to a private note by its real name or path stops the sync (the error names the post and the reference), because publishing it would reveal the name.

## Content contract (the `content` branch)

```
manifest.json
posts/...
learningDocs/...
```

`manifest.json`:

```json
{
  "version": 1,
  "source": { "commit": "<vault HEAD sha>" },
  "folders": ["posts", "learningDocs"],
  "files": {
    "posts/HomeLab Chronicles/🔒 Episode 7 - Locked Out of My Own House.md": {
      "id": "505a87",
      "published": "2026-10-29T11:09:09+05:30",
      "updated": "2026-10-29T11:09:09+05:30"
    }
  }
}
```

Private links arrive as `[[::restricted::]]` (`:` cannot appear in an Obsidian note name, so it never collides). After pushing, the vault workflow sends `repository_dispatch` with `event_type: content-updated`.

## Site features

- Dark theme by default with a toggle that remembers the choice; no flash on load.
- Search (press `/` or Ctrl+K): Pagefind index built with the site, loaded only when the search opens, covering post bodies.
- Expressive Code for code blocks (copy button, light and dark themes).
- Table of contents (sidebar on wide screens, collapsible on small ones), heading anchors, reading time, previous/next within a series.
- RSS, sitemap, robots.txt, canonical URLs, Open Graph and Twitter cards with a generated image per post.
- GoatCounter analytics when `GOATCOUNTER_URL` is set; dashboard on the LAN only.
- Self-hosted fonts (Inter, JetBrains Mono), no third-party requests apart from analytics.
- Content Security Policy generated by Astro (hashed scripts and styles, `'wasm-unsafe-eval'` for Pagefind, inline style attributes allowed for code highlighting), plus `frame-ancestors 'none'`, `nosniff`, a strict referrer policy and a permissions policy from nginx. SVG files get a separate sandboxed CSP so scripts inside them cannot run.

## Pipeline

1. **Vault** (`site-sync.yml`, on pushes touching `posts/`, `learningDocs/` or the sync code): runs the sync tests, builds the tree with `--strict`, mints a GitHub App token, mirrors the tree onto `my_site`'s `content` branch and, if anything changed, dispatches `content-updated`.
2. **Main site** (`main_site.yml`, on pushes to `main`, pull requests, `content-updated` and manual runs): unit tests, fixture build with link check, real build (`STRICT=1`), link check, headless Chrome check, stamps `dist/version.txt`. Without a `content` branch it builds and checks the fixture instead, and stops there. Runs on `main` queue rather than cancel each other; pull request runs cancel older ones.
3. **Image** (main only, when `DEPLOY_ENABLED` is `true` and the build used the real content): `ghcr.io/snskarora/my_site/main_site:<yyyymmddHHMMSS>-<sha7>`.
4. **Release** (by hand for now, D59): set the new tag in `lab/apps/homelab/main_site/deployment.yaml` and push (commands in that folder's README), then purge the Cloudflare cache.
5. **Deploy** (automatic deploys, not set up yet; runs only once `FLUX_RECEIVER_URL` is set): calls the Flux Receiver (HMAC + Cloudflare Access headers), waits until `https://sanskararora.in/version.txt` returns the new version five times in a row, then purges the Cloudflare cache twice, 30 seconds apart.
6. **Worker** (`worker.yml`, when `worker/` changes): tests, then `wrangler deploy`.

### Caching

| Path | Browser | Cloudflare edge |
|---|---|---|
| `/_astro/*` (hashed) | 1 year, immutable | 1 year |
| Pagefind chunks (hashed) | 1 year, immutable | 30 days |
| HTML, feeds, images, `pagefind.js` | revalidate every time | 30 days, purged on every deploy (by hand until automatic deploys) |
| 404 and other errors | revalidate | 60 seconds |
| `/version.txt` | no-store | no-store |

Edge TTLs come from the `Cloudflare-CDN-Cache-Control` header, which needs a Cache Rule that makes HTML eligible for caching.

## Fallback Worker

`worker/` runs on `sanskararora.in/*`. It passes everything through and only replaces page requests that fail because the origin is down (502 to 504, 520 to 527, 530, or a failed fetch) with a self-contained 503 page linking to dev.to and Hashnode. Cached pages keep being served by the edge during an outage; the Worker covers the rest.

## Setup (once)

### GitHub

1. Create the GitHub repo `my_site` (public), push `main`, and add a ruleset on `main` that only you can bypass.
2. Create a GitHub App (Settings → Developer settings → GitHub Apps): no webhook, repository permission Contents: read and write, nothing else. Install it on `my_site` only. Note the Client ID and generate a private key.
3. In the vault repo: variable `SITE_SYNC_CLIENT_ID`, variable `SITE_REPO_NAME=my_site`, secret `SITE_SYNC_PRIVATE_KEY`, and finally variable `SITE_SYNC_ENABLED=true`.
4. In `my_site`: variables `CF_ZONE_ID`, `CF_ACCOUNT_ID`, `FLUX_RECEIVER_URL` (full URL including the `/hook/...` path), `GOATCOUNTER_URL=https://stats.sanskararora.in`, and secrets `FLUX_RECEIVER_TOKEN`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `CF_CACHE_PURGE_TOKEN`, `CF_WORKERS_TOKEN`. Set `DEPLOY_ENABLED=true` to have CI push the image to GHCR; the deploy steps start once `FLUX_RECEIVER_URL` is set as well.
5. After the first image push, make the GHCR package `my_site/main_site` public (package settings).

### Cloudflare

1. Tunnel public hostnames live in `lab/infrastructure/iac/cloudflare/Pulumi.lab.yaml` (`tunnelHostnames`): apex and www as in `lab/apps/homelab/main_site/README.md` (hooks only for automatic deploys), and `lab/apps/homelab/goatcounter/README.md` (stats, paths `^/count(\.js)?$`, HTTP Host header `stats.lab.sanskararora.in`).
2. Redirect Rule: `www.sanskararora.in/*` → `https://sanskararora.in/${1}`, 301, keep query string.
3. Cache Rule: hostname equals `sanskararora.in` → eligible for cache, edge TTL "use cache-control header if present", browser TTL "respect origin".
4. Zero Trust Access: an application for `hooks.sanskararora.in` with a Service Auth policy using a new service token (its id and secret go into the `my_site` secrets).
5. WAF rate limiting rule on `hooks.sanskararora.in` (for example 10 requests per minute per IP).
6. API tokens: one with Zone → Cache Purge on the zone, one with Account → Workers Scripts: Edit and Zone → Workers Routes: Edit.
7. SSL/TLS: Always Use HTTPS and HSTS on the zone.

### Cluster (`lab` repo)

`apps/homelab/main_site` is listed in `apps/homelab/kustomization.yaml` with a pinned image tag (see its README). Automatic deploys (image controllers, `scripts/13-site-secrets.sh`, the write deploy key) and GoatCounter (`apps/homelab/goatcounter/README.md`) come later.

## Local development

See [site/README.md](site/README.md). `npm run preview:vault` renders your local vault exactly as CI would, including uncommitted posts (with the file time as date and a temporary id). After changing the vault's `sync.py`, run `npm run sync:check` (needs the vault at `VAULT_DIR`, default `~/Documents/notes`; `--count` and `--seed` vary the run) to confirm its parsing still agrees with the site's and nothing private survives scrubbing.

## The notes clone (later)

notes.sanskararora.in will be the same code built with `CONTENT_SECTION=learningDocs`, its own `SECTION_BASE`/`SECTION_TITLE`/`SITE_URL`, and its own image (`ghcr.io/snskarora/my_site/notes_site`) and deployment (`notes-site`). The section routes are registered under `SECTION_BASE` at build time, so no code changes are needed for another base path (checked with a fixture build under `/notes`). Until then, links from posts to learning docs render as "access restricted" with a build warning.
