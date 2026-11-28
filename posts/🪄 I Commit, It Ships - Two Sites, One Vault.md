#homelab #astro #typescript #obsidian #github-actions #fluxcd #helm #kubernetes #cloudflare #pulumi #mermaid #gitops #privacy #cicd

Hey all 👋

Saturday night, 28 November. One post, one commit, and this:

| Time (IST) | What happened |
| --- | --- |
| 21:55:16 | I commit and push a post in my Obsidian vault |
| 21:55:34 | The vault's CI publishes it to the site repo |
| 21:55:37 | The site build starts |
| 21:57:26 | Two websites built, tested, link-checked and clicked through in headless Chrome |
| 21:57:52 | Two container images pushed |
| 21:58:01 | A signed webhook reaches Flux in my cluster |
| 21:58 | A bot commits the new image tag to my GitOps repo |
| 22:00:12 | Both sites serve the new build, five checks in a row |
| 22:00:42 | Cloudflare's cache purged, twice |

Four minutes and fifty-six seconds from commit to live. I did not open a terminal. I did not type an image tag. I did not touch a dashboard. I watched.

Getting to those 296 seconds took eight days, seventy-six written-down decisions, a privacy filter that was supposed to be tiny and is now 1,169 lines long, and one character in a Kubernetes label that took the website down.

We will get to the character.

---

## 🏚️ Previously, on sanskararora.in

Until Saturday evening, my domain served a GoDaddy placeholder page, passed through Cloudflare. Not a site I made. Its CSP header listed `godaddy.com`, `secureserver.net` and four of their dev and test domains as allowed frame ancestors, which is a lot of trust for a page with nothing on it.

My writing lived in two places: my Obsidian vault, where every post is written first, and copies on dev.to and Hashnode. The vault is a private repo, and it holds a lot more than blog posts.

So the brief I gave myself on 20 November was three lines long:

1. My own site, on my own cluster, behind the tunnel.
2. Posts come straight from the vault. Push a post, and it is live. No CMS, no copy-paste.
3. **Nothing else in the vault ever leaves the vault.**

Line three ate more time than everything else combined. As it should.

---

## 📐 Seventy-Six Decisions

Every decision got written down, with the options I turned down. By the time both sites were live there were 76 of them. The ones that shaped everything:

| Decision | Chosen | Turned down |
| --- | --- | --- |
| Hosting | My cluster, behind the Cloudflare Tunnel | Cloudflare Pages, GitHub Pages: free and simpler, but nothing learned and nothing reused |
| Framework | One Astro site, with framework islands where needed | Astro for `/blogs` and something else for the rest: two pipelines, two headers that drift apart |
| Publish rule | Every post that is pushed is live. No draft flag | A `draft:` flag: safer, but I never push drafts anyway |
| Publish date | The date of the git commit that first added the file | Frontmatter dates: manual. A bot writing dates into the vault: commits into my vault |
| URLs | Flat, `/blogs/<slug>-<id>`, with the id derived from the file's first commit | Nested series paths: readable, but the URL dies the moment a post moves |
| Search | Pagefind: a static index built with the site, fetched in chunks | Algolia: an external account for a personal blog |
| Code blocks | Expressive Code | Plain Shiki: zero JavaScript, fewer features |
| Raw HTML in posts | Shown as text, never interpreted | Allowed: flexible, but a leaked credential could inject scripts |
| Comments | Later | Remark42 on my new Postgres, which turned out to be impossible: it only stores data in BoltDB |

Two of these deserve a sentence each.

The publish rule works because of a habit, not a feature. Drafts never get committed in my vault, not even locally, so "first commit" really is "publish date."

The id in the URL is a hash of the first commit plus the file's path at that commit, cut to six characters. The commit alone was not enough: 12 of my 14 posts arrived in one bulk import commit, and would all have shared it. The id survives renames and moves between series, so a link to a post keeps working when I reorganise.

---

## 🔒 The Vault Problem

How do you publish one folder of a private repo without giving anything outside it a way in?

The obvious design is the dangerous one: give the site's build a deploy key to the vault and let it pull `posts/`. That key would live in the site's repo, which is public, and it would be able to read the **entire vault**.

So the arrow points the other way:

```mermaid
flowchart LR
  V[Private vault repo] -->|"vault CI: copy posts, scrub private links"| C[my_site: content branch]
  C -->|repository_dispatch| B[my_site CI on main: build, test, images]
  B -->|signed webhook| F[Flux in the lab cluster]
  F --> S[sanskararora.in and notes.sanskararora.in]
```

- **The vault pushes. The site never pulls.** A workflow in the private vault copies `posts/` (and later `learningDocs/`) into a dedicated `content` branch of the public site repo, [snskArora/my_site](https://github.com/snskArora/my_site).
- **The vault's credential is a GitHub App** installed only on the site repo, with one permission: Contents, read and write. It cannot touch workflows. Each run mints a short-lived token.
- **The bot can only change posts.** `main` is locked to me. The vault pushes to `content` and then sends a `repository_dispatch`, so the build runs the workflow from `main`, which the bot cannot edit. A leaked vault token can change what my posts say. It cannot change what my site runs.
- **No code from outside ever runs with vault access.** The sync script lives in the vault itself, in Python, standard library only. No `pip install`, no `npm install`, nothing third-party running next to my private notes.

That last rule had consequences.

### Sidequest: "Tiny"

The design note for the sync script says, word for word, "the script stays small."

It is 1,169 lines.

Here is how that happens. The script has one dangerous job. A post can link to a note that is not public, like `[[Some Private Note]]`, and that name must never reach the public repo. So links to anything outside the published folders get replaced with a marker, `[[::restricted::]]`, and the site renders it as "access restricted." (`:` is not allowed in Obsidian note names, so the marker can never collide with a real note.)

Find the links, replace them. Easy, right? Except:

- In bash, `[[ -d /opt/homelab ]]` is not a wikilink. In TOML, `[[services]]` is not a wikilink. And code must never change.
- So the script has to know exactly what is code, the way the site's markdown parser (remark) sees it: fenced code, indented code, inline code with backtick runs of any length, inside lists, inside quotes, inside lists inside quotes.
- And it cannot simply run remark, because remark is third-party npm code, and the rule says nothing third-party runs with vault access.

So my vault contains a CommonMark block parser with GFM tables, written for the Python standard library. Containers, tab stops, lazy continuation lines, HTML blocks, footnotes. Where remark's real behaviour differs from the spec, it follows remark, because "matches the spec" is useless if the site disagrees.

It went through **five audit rounds**, and every round found something the previous one missed. The sneakiest, from round four: a list item that held nothing but an Obsidian comment (`%% ... %%`, where I keep private asides) lost its list marker when the comment was removed, and that turned the fenced code block underneath it into a plain paragraph. With a live private link inside. The fix was to scrub to a fixpoint: after scrubbing, the script scrubs its own output again, reading it exactly as it will be published, until nothing changes.

Then a fuzzer settled the argument. [`sync-check.py`](https://github.com/snskArora/my_site/blob/ce030337b9c8ed27fd26a241a22865a9c7f910b9/site/scripts/sync-check.py), in the site repo, imports the vault's script and runs it against remark itself on generated notes that mix every construct I could think of with private links in every syntax. It checks that the two parsers agree on what is code, line by line; that nothing private survives outside code; that code and block structure never change; and that a note with nothing to scrub comes out byte-for-byte identical. Failures shrink themselves to a minimal example. Final score: **0 problems in 60,000+ generated notes**.

And then the paranoid layers on top:

- After scrubbing, the text is parsed once more and every remaining link is checked against the list of private files. Any hit stops the sync before anything is written.
- Images get scanned too: PNG text chunks, EXIF and XMP strings, Excalidraw scenes embedded in exported drawings, and base64 `data:` URIs inside any of those, two levels deep. A screenshot cannot smuggle out a file path.
- Symlinks are skipped, so a link cannot pull a private note into the public folder.
- Only `.md` files and images are published. Anything else gets skipped with a warning.

At 1:24 AM on Saturday I called time on the audits: fix what was found, finish the rest, ship it. "Tiny" now has 54 tests of its own.

### Sidequest: the merge that never happened

Enabling the sync found two last surprises. The first was a one-liner: the workflow was written to run on pushes to `main`, and the vault's only branch is called `notes`. It would never have run at all.

The second came from CI:

```plaintext
..................................FF......F.....
======================================================================
FAIL: test_modify_delete_merge_keeps_identity_delete_first (test_sync.SyncTest.test_modify_delete_merge_keeps_identity_delete_first)
----------------------------------------------------------------------
  File "/home/runner/work/my_obsidian_sync/my_obsidian_sync/.github/sync/test_sync.py", line 170, in merge_scenario
    self.assertEqual(after["id"], before["id"])
AssertionError: '80e425' != '776b6d'
```

Three tests, all about posts edited on one device and deleted or renamed on another, all passing on my machine. The assertion points straight at the id logic. The id logic was fine.

The tests build little git repos, and every git call goes through a helper that sets a test identity. Every call except two: the merges, which ran git directly, without the identity and without checking the exit code. A merge commit needs an author. My machine has one in its global git config, so the merges worked. GitHub's runners have none, so in CI `git merge` refused, nothing noticed, and the tests went on to compare ids from a merge that had never happened. The fix: send the merges through the helper too.

The first real sync landed at 03:48 on Saturday.

---

## 🚀 Live at 19:12

The first deploy was boring on purpose. CI built the site and pushed an image to GHCR, I pinned its tag in a Deployment in my lab repo by hand, and Flux applied it. The image is nginx-unprivileged on Alpine, running as uid 101 on a read-only root filesystem, with `/tmp` as its only writable path. My homelab already reaches the internet through a Cloudflare Tunnel, managed as code with Pulumi (how that went is [[☁️ Episode 14 - Cloudflare, But Make It Code|Episode 14 of my HomeLab Chronicles]]). It got two new routes in `Pulumi.lab.yaml`, `sanskararora.in` and `www`, pointing at the Service by its in-cluster name.

One snag: a CNAME cannot share a name with other records, and the apex still had GoDaddy's. Those went, by hand. At 19:12 Pulumi created the two CNAMEs, and by 19:14 `sanskararora.in` served something I had built.

![[i-commit-it-ships-blogs-dark.png]]

What is in it: dark theme by default with a toggle that remembers your choice, search on `/` or Ctrl+K, a table of contents, reading time, previous and next within a series, RSS, a sitemap, and a generated social image per post. Self-hosted fonts, and no third-party requests apart from analytics. The Content Security Policy only allows scripts and styles whose hashes Astro computed at build time.

Then the wishlist started.

---

## 🎨 Make It Look Like Obsidian

I write in Obsidian, so the posts use Obsidian's syntax. The site already handled wikilinks, embeds, heading links and tags. Two things were missing, and my notes are full of both.

### Callouts

`> [!tip] Title` in Obsidian is a coloured box with an icon. Now it is on the site too, from a small remark plugin, [`remark-callouts.ts`](https://github.com/snskArora/my_site/blob/ce030337b9c8ed27fd26a241a22865a9c7f910b9/site/src/plugins/remark-callouts.ts):

- Every built-in type and alias: `summary` and `tldr` are `abstract`, `hint` is `tip`, `error` is `danger`, and so on.
- `[!faq]-` folds closed and `[!faq]+` folds open, as a native `<details>` element. No JavaScript.
- The icons are Lucide, the same set Obsidian uses, inlined as SVG at build time.
- An unknown type gets the note style and keeps the name you wrote as its title.

![[i-commit-it-ships-callouts-light.png]]

One bug showed up on the notes site straight away. Every post's description, the snippet in lists, RSS and social cards, is its first long paragraph. In a lot of my notes, the first paragraph is a callout, so the descriptions started with a literal `[!abstract]`. The description now skips the callout marker.

### Mermaid, rendered before you arrive

The usual way to show Mermaid on a website is to ship Mermaid's JavaScript to every visitor and draw the diagrams in their browser. That is a big script on every page view, a CSP exception, and a diagram that pops in after the page loads.

So the diagrams are drawn at build time instead. [`mermaid.ts`](https://github.com/snskArora/my_site/blob/ce030337b9c8ed27fd26a241a22865a9c7f910b9/site/src/lib/mermaid.ts) opens one headless Chrome page per build, loads Mermaid 12.3.0 with the site's Inter font embedded (so labels are measured with the font the page actually uses), and renders every diagram twice: once with light colours, once with dark. Readers get plain SVG and zero JavaScript. CSS shows whichever one matches the theme.

![[i-commit-it-ships-mermaid-light.png]]

![[i-commit-it-ships-mermaid-dark.png]]

The CSP was the interesting part. Every Mermaid SVG carries its own `<style>` element, and my CSP only allows styles it has a hash for. So the plugin computes a SHA-256 for each diagram's `<style>`, hands the hashes to the page through its frontmatter, and the page registers them with `Astro.csp.insertStyleHash`. The diagrams get their styles, and the policy still has no `unsafe-inline` for style elements.

Three more details:

- Mermaid 12's default "neo" look added gradients and drop shadows. The site uses the classic look.
- Rendered SVGs are cached on disk, keyed by Mermaid's version, the theme and the diagram's code, so rebuilds only draw what changed.
- A diagram with a syntax error stays a code block and prints a build warning. One typo should not block every post from publishing.

And a trap for my future self: Obsidian comments are `%% ... %%`, and Mermaid comments also start with `%%`. The sync removes Obsidian comments, and a lone `%%` line starts one. So Mermaid comments stay on a single line, or half a diagram disappears.

### Sidequest: the test that needed a warm-up

The first CI run after Mermaid went in:

```plaintext
 FAIL  test/extras.test.ts > mermaid > renders light and dark SVGs at build time and reports their style hashes
TestTimeoutError: Test timed out in 5000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
```

On my machine Chrome was warm. On a fresh CI runner, the first test pays for starting Chrome from cold, and that took longer than Vitest's 5-second default. The Mermaid tests now get 60 seconds.

### Sort it your way

Every list on both sites now has a sort control: newest, oldest, recently updated, and title A to Z or Z to A. The choice is remembered, and here is the small trick. `localStorage` is separate for every hostname, so `sanskararora.in` and `notes.sanskararora.in` would each remember on their own. A cookie on the parent domain, `sanskararora.in`, is shared by both. One choice, both sites, in one small component: [`SortControl.astro`](https://github.com/snskArora/my_site/blob/ce030337b9c8ed27fd26a241a22865a9c7f910b9/site/src/components/SortControl.astro).

Titles sort the way a person expects: leading emoji ignored, numbers in natural order. Otherwise every post in my HomeLab Chronicles series would be sorted by its emoji, and Episode 10 would come before Episode 2.

---

## 📚 The Second Site

The vault has a second public folder, `learningDocs/`: my zero-to-hero guides to VictoriaMetrics, VictoriaLogs and Fluent Bit, a GPS data formats deep dive, and an identity and access management book still a WIP. They now live at `notes.sanskararora.in`.

Same code, different profile. [`sites.json`](https://github.com/snskArora/my_site/blob/ce030337b9c8ed27fd26a241a22865a9c7f910b9/site/sites.json) holds both sites: URL, vault folder, base path, title, the word for one item ("post" or "note"), the intro text, and the default order (by date for the blog, A to Z for the notes). One CI workflow builds both in a matrix, and both images get the same tag on every run.

The notes site found three bugs the blog never would have:

- **The root.** The blog lives under `/blogs`. The notes live at `/`. Every route assumed a prefix, so an empty one needed the home page to move out of the way.
- **`[[_landing]]`.** The IAM book links to its own landing page by file name, which Obsidian resolves to the nearest one. Now the site does too.
- **The link checker that read code.** It flagged a broken link to `photos/IMG_0042.jpg` in the GPS note. There was no link. It was example HTML inside inline code. The checker now only reads attributes inside real tags.

The IAM book is a work in progress, so its pages link to chapters that are not pushed yet. Those links show "access restricted" and print a build warning, 247 of them when I last counted. The site is honest about what it cannot show you.

---

## ⎈ One Chart, Many Sites

Two sites made the next step obvious. Every public website I host will look the same: a Deployment, a Service, and maybe one or two extras. So they all get one namespace, `exposed-sites`, and one Helm chart of my own in the lab repo, `charts/exposed-site`. Deployment and Service always, a PodDisruptionBudget only when there is more than one replica, and a [values schema](https://github.com/snskArora/lab/blob/128419540073b811d8763139840372ca16429109/charts/exposed-site/values.schema.json) that rejects unknown keys and requires an image. One HelmRelease per site.

Flux reads the chart straight from the lab repo with `reconcileStrategy: Revision`, so editing the chart needs no version bump. Remember that setting. It is about to matter.

The move to the new namespace was planned as one step with a short outage. It had two acts.

**Act one: the commit that only deleted things.** My `git add` listed a folder that no longer existed. Git refused the whole command, and the commit went out with nothing but the deletions: the old site's folder gone, and `apps/homelab/kustomization.yaml` still listing it. Flux:

```plaintext
kustomize build failed: accumulating resources: accumulation err='accumulating resources from 'main_site': open /tmp/kustomization-3445922276/apps/homelab/main_site: no such file or directory'
```

And then nothing happened. That is the good news. A Kustomization that fails to build applies nothing, so the old site kept serving. A broken commit, zero downtime. Flux being stubborn is a feature.

**Act two: 20:19, the real commit.** Flux pruned the old namespace (the planned short outage) and installed the two HelmReleases. Then this. See if you can spot it before I explain:

```plaintext
Helm install failed for release exposed-sites/main-site with chart exposed-site@0.1.0+391bde677aaa: server-side apply failed for object exposed-sites/main-site policy/v1, Kind=PodDisruptionBudget: PodDisruptionBudget.policy "main-site" is invalid: metadata.labels: Invalid value: "exposed-site-0.1.0+391bde677aaa": a valid label must be an empty string or consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character
```

There is the character I promised you: **`+`**.

With `reconcileStrategy: Revision`, Flux versions the chart as `0.1.0+<git sha>`, so every lab commit counts as a new chart revision. That `+` is perfectly valid semver build metadata. My chart also put the standard `helm.sh/chart: <name>-<version>` label on everything. And a Kubernetes label value cannot contain a `+`.

So the old site had been removed, the new one could not be installed, and at 20:28 `sanskararora.in/blogs` returned a 502.

The fix, at 20:29, in [`_helpers.tpl`](https://github.com/snskArora/lab/blob/128419540073b811d8763139840372ca16429109/charts/exposed-site/templates/_helpers.tpl):

```plaintext
{{- define "exposed-site.labels" -}}
{{ include "exposed-site.selector" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}
```

One more change while I was in there. The pod template now carries only the selector labels, not the chart label. Otherwise every lab commit would be a new chart revision, which would change the pod template, which would restart every pod of every site. For a commit that changed nothing about them.

Ten minutes from the push that broke it to the commit that fixed it. A short outage was always the plan. A plus sign was not.

---

## 🪄 I Commit, It Ships

The site worked, and every new post still needed me: wait for CI, copy the image tag, commit it to lab, push, then purge Cloudflare's cache. Five manual steps between writing a post and reading it online.

The goal: I commit to the vault, and everything after that happens by itself. Rebuild, image, deploy, rollout, cache purge.

### Who changes the tag?

| Option | How | Verdict |
| --- | --- | --- |
| A | Flux image automation watches GHCR and commits the new tag to lab | Two new controllers and a write deploy key, but the deployed version is always visible in git |
| B | CI publishes the manifests as an OCI artifact for Flux to pull | No new controllers, but the deployed tag disappears from the lab repo |
| C | CI commits the tag into lab itself | The site's CI would hold write access to the repo that defines my entire cluster. No |

A it is. The two controllers were not installed, and re-bootstrapping Flux needs a GitHub token. So I generated the install manifests with `flux install --export --components-extra=image-reflector-controller,image-automation-controller` from the same version the cluster runs, v2.9.4, and diffed them against what was there. The diff only added lines.

Image tags are `<UTC timestamp>-<commit>`, like `20261128162543-ce03033`, and an ImagePolicy picks the newest by timestamp. The tag in each HelmRelease carries a marker that tells the automation which line to rewrite:

```yaml
      tag: "20261128143357-9e533ae" # {"$imagepolicy": "flux-system:main-site:tag"}
```

The automation pushes with its own deploy key, which can write. Flux's main key stays read-only. All of it lives in [`image-automation.yaml`](https://github.com/snskArora/lab/blob/128419540073b811d8763139840372ca16429109/apps/homelab/exposed_sites/automation/image-automation.yaml).

### Push, don't poll

Flux can poll GHCR every minute. That is simple, but every deploy waits up to a minute for the next look, and the registry gets asked 1,440 times a day to catch a few pushes. A webhook is instant, but something has to be exposed to the internet. I took both: CI calls a Flux Receiver the moment the images are pushed, and Flux also checks GHCR every 12 hours in case a call goes missing. If nothing has changed 3 minutes after the call, CI calls again. At 10 minutes it gives up, fails the run, and GitHub emails me.

The [Receiver](https://github.com/snskArora/lab/blob/128419540073b811d8763139840372ca16429109/apps/homelab/exposed_sites/automation/receiver.yaml) checks an HMAC signature on every request, made with a shared token. And Flux picks the URL for you: it is `/hook/` followed by `sha256(token + receiver name + namespace)`. You cannot guess the URL without the token, you cannot get the token back from the URL, and rotating the token moves the URL.

It is reachable at `hooks.sanskararora.in`, and only on paths matching `^/hook/`. In front of that sit two more locks:

- **Cloudflare Access.** An Access application that only lets through requests carrying a specific service token. Anyone else gets a 401 at Cloudflare's edge and never reaches my cluster.
- **A rate limit**: 5 requests per 10 seconds per IP. The Free plan allows one rate limiting rule, and this is where it went.

All of that is code, in the same Pulumi program that manages the tunnel. [`__main__.py`](https://github.com/snskArora/lab/blob/128419540073b811d8763139840372ca16429109/infrastructure/iac/cloudflare/__main__.py) grew the Access application, its policy and the service token (valid for a year, exported as a secret), the rate limit, a cache rule for both sites, and a `www` -> apex redirect (301, query string dropped, because nothing on the site uses one). I had made the cache rule by hand in the dashboard earlier that evening, so the script grew an `adopt-rules` command. At 21:09 it imported my hand-made rule into Pulumi, and the next `up` rewrote it as code.

Pulumi's Cloudflare token learned exactly five new permissions: write access to the zone's WAF, cache rules and redirect rules, and to Access apps and policies and Access service tokens on the account. Nothing else.

### Wait, then purge

Caching first. HTML is cached at Cloudflare's edge for 30 days (`Cloudflare-CDN-Cache-Control`), browsers revalidate every time, hashed assets are marked immutable, and `/version.txt` is never cached. Thirty days at the edge makes the purge mandatory, and its timing matters. Purge right after the webhook, and the edge re-caches the old page from a pod that has not been replaced yet. For thirty days.

So [CI waits](https://github.com/snskArora/my_site/blob/ce030337b9c8ed27fd26a241a22865a9c7f910b9/.github/workflows/sites.yml). It reads `/version.txt` on both sites every five seconds and needs the new version five times in a row:

```bash
for attempt in $(seq 1 120); do
  if all_live; then streak=$((streak + 1)); else streak=0; fi
  if [ "$streak" -ge 5 ]; then echo "Live everywhere: $VERSION"; exit 0; fi
  if [ "$attempt" -eq 36 ] && [ "$streak" -eq 0 ]; then echo "Not live after 3 minutes; notifying Flux again"; notify || true; fi
  sleep 5
done
```

Then it purges the three site hostnames (Airflow and Grafana keep their cache), waits 30 seconds, and purges again, to catch any page cached from a pod that was still shutting down.

Last piece: GHCR keeps the newest 5 images per site, and the build deletes the rest.

### Sidequest: the first run

The first run with all of this, at 21:39:

```plaintext
Error: An error occurred trying to start process '/usr/bin/bash' with working directory '/home/runner/work/my_site/my_site/site'. No such file or directory
```

Every step in the workflow runs inside `site/` by default. The deploy job never checks out the repo, because it only makes HTTP calls. No checkout, no `site/` folder, no bash. And hiding behind that error was a second bug: the Receiver URL variable held only `https://hooks.sanskararora.in`, without the `/hook/...` path, so even a working call would have knocked on the wrong door.

The fix, at 21:46: the deploy job runs from the workspace root, and it refuses to start if the URL has no `/hook/` in it. At 21:50 a bot made its first commit to my lab repo. At 21:55:16 I committed a post, and you already know how the next 296 seconds went.

For the record, here is the bot's commit:

```plaintext
6330af6 fluxcdbot exposed-sites: deploy 20261128162543-ce03033 20261128162543-ce03033
```

Two HelmReleases changed, both to the same tag, so it says the tag twice. It is not wrong. It is just enthusiastic.

---

## 🧠 What This Taught Me

- **Let the private side push.** The vault holds a key to the public repo. The public repo holds no key to the vault.
- **A bot that can only change content cannot change code.** A separate branch plus a dispatch means the workflow always comes from `main`, which the bot cannot touch.
- **"Find the links" really means "parse the markdown exactly like the renderer does."** Anything less is a guess, and every one of five audit rounds caught a guess.
- **Fuzz your parser against the real one.** Five rounds of reading code kept finding bugs. 60,000 generated notes with zero disagreements is the closest thing to proof I have.
- **Scrub to a fixpoint.** Removing text can change what the remaining text means.
- **Do the work at build time when you can.** Mermaid diagrams cost readers nothing now: no script, no CSP exception, no diagram popping in late.
- **Semver build metadata is not a valid label value.** `0.1.0+391bde6` is a fine chart version and an invalid Kubernetes label.
- **A Kustomization that fails to build changes nothing.** My broken commit was harmless because Flux refused all of it.
- **Purge after the rollout, not after the webhook.** With a 30-day edge cache, a purge that races the rollout caches the old page for a month.
- **Every first run finds a default.** A default branch name, a missing git identity, a cold Chrome, a default working directory. None of them showed up on my machine.

---

## 🚀 What Is Next

- **GoatCounter.** Self-hosted analytics on the cluster's Postgres. The manifests are written and not listed yet.
- **The fallback page.** When my homelab is down, a Cloudflare Worker should serve a "read it on dev.to or Hashnode instead" page, not Cloudflare's error page.
- **Comments**, still in the backlog.
- **Alerting**, with one more reason now: site uptime.
- **A calendar reminder.** The Access service token expires a year after it was created, and on that day deploys will fail with a 401.

---

## 💬 Final Thoughts

The part of this build that matters most is the part with nothing to look at. When I commit a post, nothing happens on my side. Under five minutes later it is on the internet: built, tested, clicked through, deployed by a bot, with the edge cache purged behind it, on two websites, without me.

Everything visible was the easy part. Callouts, Mermaid, sorting and the entire notes site went out in a single commit. The time went into the invisible parts: a filter that reads markdown exactly like the renderer so a private note's name never escapes, a webhook behind three locks, a cache purge that waits for the rollout instead of racing it, and one label that could not hold a plus sign.

On Saturday morning, `sanskararora.in` was a GoDaddy placeholder. By Saturday night it was mine, and it updates itself.

The newest committer on my GitOps repo is a bot 🤖. It shows up every time I push a post, and it says everything twice.
