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
my_site repo, branch `content`  ── repository_dispatch ──▶  sites workflow (.github/workflows/sites.yml)
                                                              per site (main_site, notes_site): test, build, link check, browser check
                                                              images ghcr.io/snskarora/my_site/{main_site,notes_site}:<ts>-<sha>
                                                                   │ HMAC-signed call to hooks.sanskararora.in (Cloudflare Access service token)
                                                                   ▼
lab cluster: Flux Receiver ─▶ ImageRepositories ─▶ ImagePolicies ─▶ ImageUpdateAutomation (commits the tag to lab)
            ─▶ Kustomization `apps` ─▶ HelmReleases `main-site`, `notes-site` (chart `charts/exposed-site`) in namespace `exposed-sites`
                                                                   │ CI waits for the new /version.txt on both sites, then purges
                                                                   ▼
Cloudflare: Tunnel ─▶ edge cache (HTML 30 days, purged on deploy) ─▶ fallback Worker ─▶ visitors
```

Trust boundaries:

- Nothing that can read the vault ever leaves it. The vault pushes; the site repo never holds a vault credential (D18, D44).
- The vault's credential can only write repository contents of `my_site`, not workflows, and a ruleset keeps `main` for the owner, so a leaked credential can only change posts (D22, D36). Raw HTML in posts is shown as text and unsafe link schemes are dropped, so posts cannot inject scripts (D35).
- Links from posts to anything outside the synced folders are replaced in the vault before they leave it, so private note names do not reach the public repo (D25). The sync parses notes with the block rules of the site's renderer (remark), including its quirks, and `npm run sync:check` tests that on tens of thousands of generated notes; it scrubs its own output again until nothing changes, then checks the published text against the list of private vault files and stops without writing anything if a reference survives (in code only references that look real are checked; details in `pad.md` P32, P46, P50 to P52). Obsidian comments (`%% … %%`, `<!-- … -->`) are removed together with everything inside them, only notes and images are published, and symlinks are never followed. Images are searched the same way, including their metadata, compressed PNG text and embedded Excalidraw scenes (P47). Not covered: a private note's name written as plain text (not a link) is published as written.

## Content model

Source folders in the vault: `posts/` (the blog at sanskararora.in/blogs) and `learningDocs/` (the notes site at notes.sanskararora.in). The same rules apply to both; see [Sites](#sites).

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

The notes site uses the same patterns at the root of notes.sanskararora.in (index `/`, notes `/<slug>-<id>`, series `/series/...`, tags `/tags/<tag>`, feed `/rss.xml`) and has no separate home page.

Moving a post between series keeps its URL. Renaming the file changes the slug part, so the URL changes and the old one stops working, like a deleted post (D5).

### Ordering

- Section index (`/blogs` and the notes index), top to bottom: intro, Series, Latest, "All posts" / "All notes", Tags.
- Series box: collapsible and open by default, listing the top-level series, each closed until clicked. It leaves out posts that are not in a series, and is hidden when there are no series (D79).
- In every tree, the arrow (or the empty part of the row) opens or closes a series, and its name links to the series page (D80).
- Latest: the 6 newest posts by publish date, newest first.
- The Series box, the "All posts" tree and series pages: series and sub-series alphabetically, then posts oldest to newest. Sub-series come before posts at every level.
- Tag pages: newest first.
- The notes site defaults to title A to Z for notes in the tree, series pages and tag pages (D67); its "Latest" list stays newest first.
- A sort control above each tree and on tag pages (kept in sync when a page has two) switches between the default order, newest/oldest published, most/least recently updated and title A to Z/Z to A. Series keep coming before posts, and a series sorts by its earliest publish date, latest update and title. The choice is stored in a `sort` cookie on `sanskararora.in`, so it applies on both sites; without JavaScript the default order is shown (D66).
- Alphabetical and tie-breaking comparisons ignore leading emoji and use natural number order (Episode 2 before Episode 10). Posts published on the same day (IST) are ordered by filename, whatever the time of day.

## Obsidian support

| Syntax | Result |
|---|---|
| `[[Note]]`, `[[Note\|alias]]`, `[[folder/Note]]` | Link to the post; resolved like Obsidian (relative path, then section path, then filename, nearest wins) |
| `[[Note#Heading]]`, `[[#Heading]]`, `[[Note#H1#H2]]` | Link to the heading anchor |
| `[text](Note%20Name.md#Heading%20Text)`, `[text](#Heading%20Text)` | Same, for markdown-style links |
| `[text][ref]` with `[ref]: Note.md` | Same as the inline form |
| `![[image.png]]`, `![[image.png\|300]]`, `![alt](_static/x.png)` | Optimised responsive image (WebP, sized, lazy); the original file is also published under `<base>/originals/` for the enlarged view |
| `![[Note]]` | A link to the note (no transclusion) |
| `![alt](https://…)` | A link to the external image (no third-party requests) |
| `%% comment %%`, `<!-- comment -->` | Removed (not in code or frontmatter; a stray `%%` starts a comment, as in Obsidian) |
| `> [!type] Title` callouts | Styled box with icon and title, as in Obsidian: all built-in types and aliases (note, abstract/summary/tldr, info, todo, tip/hint/important, success/check/done, question/help/faq, warning/caution/attention, failure/fail/missing, danger/error, bug, example, quote/cite); unknown types look like notes; no title means the type name; `[!type]-` and `[!type]+` fold (closed/open, no JavaScript); callouts nest |
| ` ```mermaid ` code blocks | Rendered to SVG at build time with headless Chrome (Mermaid 12, classic look, site colours), once per theme; no JavaScript on the page. A diagram that fails to render stays a code block with a build warning |
| `[[_landing]]`, `[[_landing#Heading]]` | Link to the series page of the nearest landing, like Obsidian resolves the file |
| `[[image.png]]` (no `!`) | Plain text |
| Links to anything not on this site | A build warning and an "access restricted" marker (also on series landing pages, which can link to their own headings) |
| Raw HTML (`<tag>`) | Shown as text, never interpreted |
| `javascript:` and other non-web link schemes | Link removed, text kept, build warning |

Heading matching follows Obsidian's own rule: URL-decode the fragment, split nested parts on `#`, and compare after replacing ``!"#$%&()*+,.:;<=>?@^`{|}~/[]\`` with spaces, collapsing whitespace and lowercasing. Heading ids are github-slugger slugs, computed the same way for the index and the rendered page; the fixture build checks every anchor.

Mermaid diagrams are code to the vault sync: a private note's name used as a node label is published as written, and the sync removes `%% … %%` everywhere, so Mermaid's own `%%` comments should stay on one line (a lone `%%` line starts an Obsidian comment).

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
- Header and footer link both sites (Blogs, Notes); both also link the SSO console (auth.sanskararora.in, sign-in and account management). The footer also links RSS, dev.to, Airflow and Grafana.
- Sort control on the post tree, series and tag pages (see Ordering).
- Search (press `/` or Ctrl+K): Pagefind index built with the site, loaded only when the search opens, covering post bodies.
- Expressive Code for code blocks (copy button, light and dark themes).
- Listen (both sites, `listen` in `sites.json`; D85 to D89): a player under the title reads the page aloud with the browser's own speech (Web Speech API), so it is free and needs no audio files. It reads paragraphs, list items, headings (with a pause), callouts with their title (folded ones too) and tables row by row as "header: value"; it says "Code block skipped.", "Diagram skipped." and an image's alt text (or "Image skipped."); web addresses (link text or bare text starting with `http(s)://` or `www.`) are read as "link to <domain>". The paragraph being read is highlighted and followed unless you scrolled in the last 4 seconds. The bar stays under the title; while listening is in progress (paused too, until closed or the end of the page) and its place is scrolled off screen, it floats pinned at the top under the site header, aligned with the text column. Close stops and puts it back. Controls: play/pause, previous/next paragraph, speed 0.75x to 2x (0.75, 0.9, 1, 1.1, 1.2, 1.3, 1.5, 1.75, 2; an older saved speed snaps to the nearest step), voice (best English voice by default), and an estimated clock with a seek bar (D87): the total is the 1x length (about 14 characters a second, plus a short pause after headings), and speed only changes how fast the clock runs. The clock ticks while playing and snaps to the start of each piece of text; seeking lands on the nearest sentence (the text is spoken in pieces of at most 220 characters, so that is as fine as it gets), and seeking while paused stays paused. The reading time next to the date is unchanged. On wide screens with a mouse, every paragraph shows a play button on hover; it stays visible for 0.6 s after the pointer leaves the paragraph and while hovered, so it can be clicked. On touch devices the player has a "Pick a paragraph" button: tap it, then tap any paragraph or table row to start there (Escape or tapping the button again cancels; taps on links do nothing while picking). Speed and voice are kept in a `listen` cookie on the parent domain; the position on each page (paragraph and sentence) in `localStorage`. The player stays hidden where the browser has no speech or no voices. Long text is spoken in pieces of at most 220 characters, because Chrome cuts off long utterances. Not known yet: whether speech continues with a phone's screen locked.
- Table of contents (sidebar on wide screens, collapsible on small ones), heading anchors, reading time, previous/next within a series.
- Enlarge (both sites; D90): every image and Mermaid diagram in a page gets an expand button in its top right corner (on hover with a mouse, always visible on touch screens); clicking the image or diagram itself opens it too, except an image that is a link. The view fills the screen, one item at a time: zoom in and out buttons, the zoom level, Fit, 1:1 (actual pixels), open the original file (images only) and close. Mouse wheel zooms around the pointer, drag moves, double click (double tap on phones) switches between fit and 100%, pinch zooms; keys `+`, `-`, `0` (fit), `1` (actual size), arrows and Escape. Images open the original file from the vault, byte for byte (`<base>/originals/<name>-<hash>.<ext>`, cached for a year), while the page keeps showing the small WebP; until the original has loaded the page's copy is shown. Diagrams are the same vector SVG as on the page, in the current theme, so they stay sharp at any zoom.
- RSS, sitemap, robots.txt, canonical URLs, Open Graph and Twitter cards with a generated image per post.
- GoatCounter analytics when `GOATCOUNTER_URL` is set; dashboard on the LAN only.
- Self-hosted fonts (Inter, JetBrains Mono), no third-party requests apart from analytics.
- Content Security Policy generated by Astro (hashed scripts and styles, including the `<style>` inside each Mermaid SVG, `'wasm-unsafe-eval'` for Pagefind, inline style attributes allowed for code highlighting), plus `frame-ancestors 'none'`, `nosniff`, a strict referrer policy and a permissions policy from nginx. SVG files get a separate sandboxed CSP so scripts inside them cannot run.

## Rendered note store

Astro keeps every rendered note in a store before it writes pages (about 177 MB for the 567 notes and 55 landing pages on 2026-12-31). `experimental.collectionStorage: 'chunked'` in `site/astro.config.ts` splits it into files of up to 20 MB. In the default single-file mode the whole store becomes one JavaScript module, and Node 26 aborts in CI while loading it (exit 134, `Zone Allocation failed`). Raising `--max-old-space-size` does not help with that.

## Pipeline

1. **Vault** (`site-sync.yml`, on pushes touching `posts/`, `learningDocs/` or the sync code): runs the sync tests, builds the tree with `--strict`, mints a GitHub App token, mirrors the tree onto `my_site`'s `content` branch and, if anything changed, dispatches `content-updated`.
2. **Sites** (`sites.yml`, on pushes to `main`, pull requests, `content-updated` and manual runs): a prepare job pins the `content` commit and one version for the run and decides which sites to build (D84): a site is rebuilt when its code (`site/`, `sites.yml`, `.github/scripts/`) or its folder (`posts/` or `learningDocs/`) changed since the commits named in its live `/version.txt`, when that file cannot be read, on pull requests, or when a manual run ticks "rebuild everything"; the reasons are in the run summary. A site set to incremental builds on its published image when only its content changed (see [Incremental builds](#incremental-builds)). Then, for each site to build, in parallel: unit tests and fixture build (main only), real build (`STRICT=1`), link check, headless Chrome check, stamps `dist/version.txt`. Without a `content` branch it builds and checks the fixture instead, and stops there. Runs on `main` queue rather than cancel each other; pull request runs cancel older ones.
3. **Images** (main only, when `DEPLOY_ENABLED` is `true`, both builds passed and used the real content): `ghcr.io/snskarora/my_site/main_site` and `.../notes_site`, same tag `<yyyymmddHHMMSS>-<sha7>`. The site files go into 6 layers, least changing first (D91): originals, `_astro`, `og`, `devto`, `pagefind`, then the pages and everything else. File times are pinned to 1970 (BuildKit in a container builder, `rewrite-timestamp`, `SOURCE_DATE_EPOCH=0`), so a layer whose files did not change has the same digest as last time and is not uploaded again. The upload is tried 3 times, 20 seconds apart, and one site's image failing does not cancel the other.
   The image job then deletes all but the newest 5 versions of each package (D76).
4. **Deploy** (once `FLUX_RECEIVER_URL` is set, D70 to D72): calls the Flux Receiver (HMAC + Cloudflare Access headers). Flux scans GHCR, commits the newest tag to both HelmReleases in lab and rolls them out. The job waits until every site's `/version.txt` returns the new version five times in a row, calls the Receiver once more if nothing changed after 3 minutes, and fails after 10 minutes (GitHub emails you). Then it purges the site hostnames from the Cloudflare cache twice, 30 seconds apart (everything, if purge by hostname is refused). Flux also checks GHCR every 12 hours in case a call is lost. Rolling back by hand is described in `lab/apps/homelab/exposed_sites/README.md`.
5. **dev.to** (job `crosspost`, after a successful deploy on `main`; D81 to D83): see [dev.to cross-posting](#devto-cross-posting).
6. **Worker** (`worker.yml`, when `worker/` changes): tests, then `wrangler deploy`.

### Incremental builds

`build` in `site/sites.json` is `full` (the default) or `incremental` per site (D92). With `incremental`, a run that has only content changes renders just the affected notes and copies the other note pages from the published image, `ghcr.io/snskarora/my_site/<site>:<live tag>`.

- **Rendered:** every note in a top-level series with a changed file (sub-series count as part of it), a changed note outside any series on its own, and every note that links to one of those or to an added, renamed or deleted file. Changed means `git diff` between the live and the new `content` commits, plus notes whose id or dates changed in `manifest.json`.
- **Copied:** the page, social image and `_astro` files of every other note.
- **Always written again:** index, series and tag pages, home page, feed, sitemap, search index and dev.to export.
- **Full build instead:** any code change (`site/`, `sites.yml`, `.github/scripts/`), a pull request, "rebuild everything", an unreadable live version, an unknown content commit, the first build of a new year (the footer shows the year), or a published image that cannot be fetched (a warning in the run).
- Changing a repository variable such as `GOATCOUNTER_URL` is not a code change: tick "rebuild everything" after it.

Files: `.github/scripts/plan-sites.sh` decides, `site/scripts/fetch-base.sh` fetches the image and lists the changes, `site/src/lib/incremental.ts` picks the notes and copies the rest.

### Caching

| Path | Browser | Cloudflare edge |
|---|---|---|
| `/_astro/*` (hashed) | 1 year, immutable | 1 year |
| Pagefind chunks (hashed) | 1 year, immutable | 30 days |
| `originals/*` (hashed) | 1 year, immutable | 1 year |
| HTML, feeds, images, `pagefind.js` | revalidate every time | 30 days, purged by CI after every deploy |
| 404 and other errors | revalidate | 60 seconds |
| `/version.txt` | no-store | no-store |

Edge TTLs come from the `Cloudflare-CDN-Cache-Control` header, which needs a Cache Rule that makes HTML eligible for caching.

## dev.to cross-posting

Every post in `posts/` is copied to dev.to (Hashnode was dropped: its API needs a paid plan, D82). The main site build writes the copies; a CI job after the deploy sends them.

- **Export (build):** `src/lib/devto.ts` writes `/blogs/devto/posts.json` (one entry per post: id, title, canonical URL, description, up to 4 tags, series, cover, body) and `/blogs/devto/files/<hash>.<ext>` (the images the copies link to). The body goes through the same `remarkObsidian` as the page, so links and "access restricted" behave the same; then callouts become plain quotes with a bold title, Mermaid becomes a PNG of the light theme, relative links and images become absolute URLs on the site, and the copy note goes on top. The cover is the post's social preview (`/og/<slug>-<id>.png`). Not in the sitemap.
- **Sync (CI):** `site/scripts/devto-sync.mjs` reads `posts.json` from the build artifact, lists all of the account's dev.to articles (drafts too) and links each to a post by the id at the end of its canonical URL, or through `site/devto-seed.json` for the 14 articles that existed before (their canonical URL was dev.to; after the first run it no longer matters). Articles linked to no post (the 4 platform-only ones) are never touched. `devto-plan.mjs` decides: create new posts; update an article when title, body, tags, canonical URL, cover or published state differ (series is always sent, not compared); unpublish (back to draft) articles whose post is gone.
- **Guardrails:** more than 2 unpublishes in one run: none are done and the job fails. A new post with the same title as one being unpublished: both are skipped and the job fails (link them by hand in `devto-seed.json`). Two articles for one post: fails. An empty export: fails.
- **Failures:** each call is retried 5 times, 40 s apart, on network errors, 429 and 5xx; 3 s between writes. A failure fails only this job; the next run compares everything again and catches up. The job summary lists every change.
- **Switches:** secret `DEV_TO_API_KEY` (dev.to → Settings → Extensions → API keys); without it the job skips. Variable `DEVTO_ENABLED=true` turns on writing; until then the job only prints what it would do (D83).
- **First run (2026-12-11):** 8 created, 14 updated, 4 left alone; see P73 for the tags fix that followed.
- **Rename a post:** title changes update in place (the id is stable). **Delete a post:** its article goes back to draft; restore the file and the next run republishes it.

## Fallback Worker

`worker/` runs on `sanskararora.in/*`. It passes everything through and only replaces page requests that fail because the origin is down (502 to 504, 520 to 527, 530, or a failed fetch) with a self-contained 503 page linking to dev.to. Cached pages keep being served by the edge during an outage; the Worker covers the rest.

## Setup (once)

### GitHub

1. Create the GitHub repo `my_site` (public), push `main`, and add a ruleset on `main` that only you can bypass.
2. Create a GitHub App (Settings → Developer settings → GitHub Apps): no webhook, repository permission Contents: read and write, nothing else. Install it on `my_site` only. Note the Client ID and generate a private key.
3. In the vault repo: variable `SITE_SYNC_CLIENT_ID`, variable `SITE_REPO_NAME=my_site`, secret `SITE_SYNC_PRIVATE_KEY`, and finally variable `SITE_SYNC_ENABLED=true`.
4. In `my_site`: secret `DEV_TO_API_KEY` and, after checking a preview run, variable `DEVTO_ENABLED=true` (see [dev.to cross-posting](#devto-cross-posting)); variables `DEPLOY_ENABLED=true` (CI pushes the images), `CF_ZONE_ID`, `FLUX_RECEIVER_URL` (`https://hooks.sanskararora.in` plus the Receiver's `/hook/...` path), and secrets `FLUX_RECEIVER_TOKEN` (`.exposed_sites.receiver_token` in lab's `passwords.json`), `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` (`.cloudflare.access_tokens["flux-hooks"]`), `CF_CACHE_PURGE_TOKEN`. The deploy job starts once `FLUX_RECEIVER_URL` is set. Later: `GOATCOUNTER_URL`, and `CF_ACCOUNT_ID` with `CF_WORKERS_TOKEN` for the Worker.
5. After the first image push, make the GHCR packages `my_site/main_site` and `my_site/notes_site` public (package settings). If the image job warns that it cannot delete old versions, give `my_site` the Admin role under each package's Manage Actions access.

### Cloudflare

Managed as code in `lab/infrastructure/iac/cloudflare` (run with `lab/scripts/14-cloudflare.sh`, D74):

1. Tunnel hostnames (`tunnelHostnames`): apex, www, notes and hooks (path `^/hook/`) as in `lab/apps/homelab/exposed_sites/README.md`; stats later, as in `lab/apps/homelab/goatcounter/README.md`.
2. Access application `flux-hooks` on `hooks.sanskararora.in` that only lets its service token through (`serviceTokenApps`); `access-tokens` saves the token for the GitHub secrets.
3. Rate limiting rule on `hooks.sanskararora.in`, 5 requests per 10 seconds per IP (`rateLimits`).
4. Cache rule for `sanskararora.in` and `notes.sanskararora.in`: eligible for cache, edge TTL from the origin's headers or bypass, browser TTL from the origin (`cacheHosts`). Airflow and Grafana stay out of it.
5. Redirect `www.sanskararora.in` → `https://sanskararora.in<path>`, 301, query string dropped (`hostRedirects`, D69).

By hand:

6. API tokens: one with Zone → Cache Purge on the zone (secret `CF_CACHE_PURGE_TOKEN`); later one with Account → Workers Scripts: Edit and Zone → Workers Routes: Edit for the Worker.
7. SSL/TLS: Always Use HTTPS and HSTS on the zone.

### Cluster (`lab` repo)

`apps/homelab/exposed_sites` (namespace `exposed-sites`, one HelmRelease per site from `charts/exposed-site`) is listed in `apps/homelab/kustomization.yaml`; its README and the chart's README have the details. Automatic deploys need the image controllers (in `clusters/homelab/flux-system/gotk-components.yaml`), `scripts/13-site-secrets.sh` (Receiver secret and write deploy key) and the printed key added to lab as a deploy key with write access. GoatCounter (`apps/homelab/goatcounter/README.md`) comes later.

## Local development

See [site/README.md](site/README.md). `npm run preview:vault` (add `-- --site notes_site` for the notes site) renders your local vault exactly as CI would, including uncommitted posts (with the file time as date and a temporary id). After changing the vault's `sync.py`, run `npm run sync:check` (needs the vault at `VAULT_DIR`, default `~/Documents/notes`; `--count` and `--seed` vary the run) to confirm its parsing still agrees with the site's and nothing private survives scrubbing.

## Sites

One codebase builds every site; `site/sites.json` holds a profile per site and `SITE` picks it (default `main_site`). Environment variables still override single values.

| | `main_site` | `notes_site` |
|---|---|---|
| URL | https://sanskararora.in/blogs (home page at `/`) | https://notes.sanskararora.in (index at `/`) |
| Vault folder | `posts/` | `learningDocs/` |
| Title, noun | Blogs, post | Notes, note |
| Default order | dates (see Ordering) | title A to Z |
| Build | full | incremental (see [Incremental builds](#incremental-builds)) |
| Image | `ghcr.io/snskarora/my_site/main_site` | `ghcr.io/snskarora/my_site/notes_site` |
| Cluster | HelmRelease `main-site` | HelmRelease `notes-site` |

The intro text of each section index (eyebrow, lede, description) is in the profile. Links between the two sites inside notes (a post linking to a learning doc or the other way) still show "access restricted" with a build warning; the header and footer link the sites.
