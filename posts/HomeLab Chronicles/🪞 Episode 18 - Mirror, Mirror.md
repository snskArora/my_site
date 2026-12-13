#homelab #devto #cicd #cloudflare #githubactions

Hey all 👋

Late on a Friday night, a CI job finished and wrote this at the bottom of its summary:

```plaintext
22 posts, 18 dev.to articles (4 not linked to a post, left alone), 22 change(s).
...
All changes applied.
```

Three minutes and twenty-five seconds earlier, my blog had lived in exactly one place I trusted. Now it lived in two, and a bot kept them in sync.

That last line is true. Every change was applied. Almost every article was still wrong.

Let's reflect.

---

## ✂️ Copy, Paste, Fix, Regret

Every post starts in my Obsidian vault, and since [[🪄 I Commit, It Ships - Two Sites, One Vault|I Commit, It Ships]], a commit to the vault puts it on my site in under five minutes, without me.

dev.to and Hashnode were another story. I copied each post by hand into two editors and then fixed what broke: callouts that became quotes with `[!tip]` printed in them, diagrams that became code, links between episodes pointing into a vault nobody else can see.

By December, the score was:

| Where | Posts |
| --- | --- |
| In the vault and on both platforms | 14 |
| In the vault only (never copied) | 8 |
| On the platforms only (older than the vault) | 4 |

Eight posts behind. The copy-paste had quietly stopped happening, which is what manual steps do.

And the copies matter. My site runs on a cluster in my house, and this series is a long list of reasons that cluster isn't always answering. The copies are the backup.

So the request was short: _whenever I push a post, add or update it on dev.to and Hashnode._

---

## 💸 Five Dollars a Month to Say Hello

dev.to's API does everything I wanted: create, update, canonical URL, cover image, tags. One detail ended up shaping the design: updating an article with `published: false` sends it back to draft, and there is no delete endpoint at all.

Hashnode was a different conversation. Its public API address now redirects to a changelog entry from May: _"GraphQL API is moving to a paid offering."_ Every request, reads included, needs a Pro plan. $5 a month per seat. And even then there's no way to send a post back to draft, only a soft delete with no restore.

Pay, copy by hand forever, or leave.

I like Hashnode's editor more than dev.to's. I also like my rules more than I like Hashnode's editor. I left. The 18 posts there stay up, under a note that says the blog has moved.

That note is the last thing I will ever paste into Hashnode. Fitting.

---

## 📏 Delete Means Draft

Before any code, I wrote down what "in sync" means. The short ones: every post in the vault goes out. The vault wins over hand edits on dev.to. The canonical URL is my site, so search engines treat dev.to as the copy. The 4 posts that predate the vault are never touched. And every post has a stable id, so a rename is an edit, not a new post.

Then the one I argued with myself about:

> **Delete means draft.** When a post leaves the vault, its dev.to copy goes back to draft. Never deleted. Anything the automation does, the automation can undo.

The first draft of the design said "deletions: do nothing", and here's why that was tempting. The automation can't tell a deleted post from a missing one. A sync bug that publishes an empty folder, a post moved somewhere private, a change to which folders get synced: to the script, all of those look like "the author deleted everything." A mirror that simply obeys would unpublish my whole blog in one run, at whatever hour the bug landed.

So deletion is allowed, inside a fence:

- **More than 2 unpublishes in one run:** none happen, and the job fails. Two is a person tidying up. Twenty is a bug.
- **An empty export:** the job refuses to start.
- **A new post with the same title as one being unpublished:** both are skipped. That's almost always a post that lost its id, and publishing a duplicate would bury the original's comments.
- **A post that comes back:** its draft is republished in place, comments and all.

---

## 🔗 No State, One Label

The usual way to sync two systems is a state file: post id here, article id there. It has to be stored, it has to be committed, and the day it disagrees with reality, reality loses.

I didn't want one, and didn't need one. Every copy already wears a name tag. The canonical URL points at my site, and every post URL there ends in the post's id:

```plaintext
https://sanskararora.in/blogs/episode-17-checksum-and-chill-913011
                                                            ^^^^^^
```

So each run lists every article on my dev.to account, drafts included, reads the id off the end of each canonical URL, and knows which post it belongs to. Nothing stored anywhere.

(Except for the 14 old articles, whose canonical URLs pointed at dev.to itself because I'd never set one. They get a [one-time map](https://github.com/snskArora/my_site/blob/ceb0e9d9f582c6e26147ad52497c35984d0ae5e7/site/devto-seed.json), matched by title, needed for exactly one run.)

---

## 🧪 Lost in Translation, Found in CI

dev.to speaks plain Markdown. My vault speaks Obsidian. The site already translates one into the other for its own pages, so the dev.to copy goes through the [same code](https://github.com/snskArora/my_site/blob/ceb0e9d9f582c6e26147ad52497c35984d0ae5e7/site/src/lib/devto.ts), plus a few extra steps:

- **Links between posts** become full URLs to my site.
- **Callouts** become plain quotes with a bold title. Not as pretty. Never broken.
- **Mermaid diagrams** become PNGs. The site build already runs a headless Chrome to render them, so now it also takes a screenshot.
- **A note goes on top** of every copy, saying the original lives on sanskararora.in.

The cover image is each post's social preview card, which I'd forgotten I had. I made those two weeks ago and never looked at one again, because the site itself never displays them. They'd been sitting in a drawer like wedding china. Now they're on every dev.to post.

A new CI job does the posting, and only after the deploy job has confirmed the site is live, so every link and image already works when dev.to fetches it:

```mermaid
flowchart LR
  vault[Vault commit] --> build[Site build<br/>pages + posts.json]
  build --> deploy[Deploy and wait<br/>until live]
  deploy --> crosspost[crosspost job]
  crosspost -->|create / update / draft| devto[dev.to]
```

One detour while building it. My AI agent (Claude Code, last seen in [[🧊 RCA - The Agent That Ate My RAM|an RCA about RAM]]) wanted to type-check the new code and ran `npx tsc --noEmit`. The site has no TypeScript compiler installed directly, so `npx` did what `npx` does with a name it can't find locally: it fetched whatever npm publishes under that name. The package called `tsc` is not TypeScript. All it does is print a red banner:

```plaintext
This is not the tsc command you are looking for
```

Harmless, this time: one 48-line script, read and then deleted, and from then on only `npx --no-install`. But the name belonged to someone polite. It didn't have to.

---

## 👀 Look Before You Leap

The job has a switch, a repository variable called `DEVTO_ENABLED`. Until it says `true`, the job does everything except write: lists the articles, makes the plan, prints it, changes nothing.

The first run was the preview:

![[Episode 18 - crosspost preview.png]]

8 creates, 14 updates, 4 articles left alone. Every update said `canonical` and `cover`, which is exactly what the old articles were missing. No unpublishes. No errors.

I flipped the switch and ran it again:

![[Episode 18 - crosspost live.png]]

Eight posts appeared on dev.to. Fourteen old ones got canonical URLs and covers. Episode 1 and its three older friends sat there untouched.

All changes applied.

---

## 🏷️ Tag, You're Not It

Then I checked the result against the export, one article at a time. Not the API responses. The actual articles.

The body of Episode 9 on dev.to: 8,013 characters. In the export: 8,013 characters. Titles matched. Canonical URLs matched. Covers: there.

Tags: wrong. Nearly all of them. The old articles still had the tags I'd picked by hand months ago, and the 8 new ones had tags I'd never seen:

| Post | Tags I sent | Tags it got |
| --- | --- | --- |
| Episode 13 - Moving In | homelab, kubernetes, microk8s, gitops | database, devops, infrastructure, postgres |
| Episode 17 - Checksum and Chill | homelab, jellyfin, btrfs, dataintegrity | debugging, linux |
| RCA - The Agent That Ate My RAM | rca, postmortem, linux, debian | agents, ai, claude, debugging |

Something on dev.to's side picked those, and for the RCA, honestly, it didn't pick badly.

The cause was one line. The job sent tags the way I'd read the docs, as one comma-separated string. dev.to wanted a list, and like a waiter who nods and writes nothing down, it said success and ignored the field.

```diff
-    tags: post.tags.join(', '),
+    tags: post.tags,
```

Here's the part I like. Every run compares everything against what is actually on dev.to, so the next run found every article with the wrong tags and fixed them all in one go. No special case, no one-off script. The run after that had nothing to do.

So "All changes applied" was true. Every request went out and every request succeeded. One field just never landed, and the job couldn't know, because it believed the response.

> **A green check means the step ran. It does not mean the thing happened.**

That rule needed a second example to stick. It got one the same night.

---

## 🧯 The Backup Plan Was a File

Leaving Hashnode meant removing it everywhere, including the fallback page. That's a Cloudflare Worker in front of my site: if the cluster doesn't answer, it serves a small "the homelab is taking a break" page with a button to read on dev.to, in place of Cloudflare's error screen. I deleted the Hashnode button. The Worker's workflow ran, and failed:

```plaintext
✘ [ERROR] In a non-interactive environment, it's necessary to set a
CLOUDFLARE_API_TOKEN environment variable for wrangler to work.
```

The workflow reads that token from a secret called `CF_WORKERS_TOKEN`. The secret didn't exist. It never had. My own setup docs, written two weeks earlier, end a long step with: _"Later: ... `CF_ACCOUNT_ID` with `CF_WORKERS_TOKEN` for the Worker."_

Later never came.

Then I looked at the Worker's run history. Exactly one earlier run, from the day the site went live, 27 November. Tests passed. The deploy step said **skipped**, because deploys weren't switched on yet that day. Nothing in that folder changed afterwards, so the workflow never ran again.

The page my homelab was supposed to fall back on existed in a repo, tested, green, and nowhere else. A fire extinguisher, still in the shop, with a very nice receipt. For two weeks, an outage would've shown everyone Cloudflare's error screen on every page it hadn't cached.

The fix took twelve minutes: a token with exactly two permissions, added to the repo, and a re-run. Then I tested the page, which I'd never done either.

![[Episode 18 - fallback page.png]]

So the first version of the fallback page that ever reached Cloudflare is the one without Hashnode on it. It skipped straight past being out of date.

A skipped step is grey, not red. Nobody gets an email about grey.

---

## 🏃 One for the Road

Past midnight, I noticed every vault commit rebuilt both sites. A new blog post rebuilt 857 pages of notes, which is the slow build: about 4 minutes, against a minute and a half for the blog.

Each site already serves a `/version.txt` naming the exact commits it was built from. So every run now starts by asking each site what it's running, and builds only what differs. Comparing against what's *live*, not against the previous push, means a run that fails halfway heals itself on the next commit.

The first push with only a blog post in it is this episode. If you're reading this on dev.to, at least half of it worked.

---

## 🧠 What This Taught Me

- **Verify the result, not the response.** The job believed the success codes; reading the actual articles took one minute.
- **A skipped step is not a passing step.** The Worker was "green" for two weeks without ever being deployed.
- **Make deletion the hardest thing the automation can do.** Delete means draft, capped at two, refused when it looks like a rename.
- **Compare against what's live, not what you did last time.** That's why one fix repaired every article, and why a failed run heals itself.
- **`npx` runs a name, not an intention.**

## 🚀 What's Next

Alerting. It's no longer at the top of the backlog. It's the backlog's oldest resident, and it has started receiving mail there.

It also has a new job waiting: a workflow that says it deploys should prove it deployed something, and grey should page me too. Still queued behind it, from [[🧾 Episode 17 - Checksum and Chill|Episode 17]]: a backup host for the media disks, dell's paperwork, and IPv6 WireGuard.

## 💬 Final Thoughts

I thought this was a feature: post to dev.to on push. It turned out to be a list of promises. The vault is the original, nothing is lost by accident, every change can be undone. Those are what made it safe to hand a bot an API key to my blog and go to sleep. Budgeted: one evening. Delivered: a different feature, and a backlog item now old enough to vote.

The list continues, one word per episode:

Popcorn 🍿, and a mirror 🪞, for a blog that now lives in two places and only has to be written in one.
