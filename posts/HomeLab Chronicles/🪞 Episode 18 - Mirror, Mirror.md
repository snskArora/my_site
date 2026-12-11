#homelab #devto #cicd #cloudflare #astro #githubactions

Hey all 👋

Friday, 11 December, 23:36 IST. A CI job finishes and writes this at the bottom of its summary:

```plaintext
22 posts, 18 dev.to articles (4 not linked to a post, left alone), 22 change(s).
...
All changes applied.
```

Three minutes and twenty-five seconds earlier, every post on my blog existed in exactly one place that I trusted. Now it existed in two, and a bot kept them in sync.

The last line is true. Every change was applied. One of them just did not do anything.

Hold on to that sentence. It comes back.

---

## 🍿 Previously, on the Backlog

[[🧾 Episode 17 - Checksum and Chill|Episode 17]] ended with a list of what was next, and the last item said this:

> **Alerting.** Episode 14 put it at the top of the backlog. Episode 15 said it was getting comfortable there. [...] It is next. For real this time.

It was not next.

What was next was a sentence I wrote two weeks ago in [[🪄 I Commit, It Ships - Two Sites, One Vault|I Commit, It Ships]], in its own "What Is Next" list:

> **The fallback page.** When my homelab is down, a Cloudflare Worker should serve a "read it on dev.to or Hashnode instead" page, not Cloudflare's error page.

Read that again. It assumes two things: that my posts are on dev.to and Hashnode, and that the fallback page exists. On Thursday evening, I found out that one of those was out of date and the other had never been true.

---

## ✂️ Copy, Paste, Fix, Repeat

Every post starts in my Obsidian vault. Since [[🪄 I Commit, It Ships - Two Sites, One Vault|I Commit, It Ships]], a commit to the vault puts it on my site in under five minutes, without me.

dev.to and Hashnode were a different story. I copied each post by hand, into two editors, and then fixed what broke: callouts that turned into quotes with `[!tip]` printed in them, Mermaid blocks that turned into code, links between episodes that pointed to notes in a vault nobody else can see.

By December, the score was:

| Where | Posts |
| --- | --- |
| In the vault and on both platforms | 14 |
| In the vault only (never copied) | 8 |
| On the platforms only (older than the vault) | 4 |

Eight posts behind. The copy-paste had quietly stopped happening, which is what manual steps do.

And the copies matter more than they used to. My site runs on a cluster in my house, and this series is a long list of reasons that cluster is not always answering. The copies are the backup.

So the request was one line long: _whenever I push a post, add or update it on dev.to and Hashnode._

One-line requests are how episodes start.

---

## 💸 Five Dollars a Month to Say Hello

dev.to's API turned out to do everything I wanted. Create, update, canonical URL, series, cover image, tags. And one detail that would decide the whole design later: updating an article with `published: false` sends it back to draft. There is no delete endpoint at all.

Hashnode was a different conversation. The public API address, `gql.hashnode.com`, now redirects to a changelog entry from 13 May 2026: _"GraphQL API is moving to a paid offering."_ Every request, reads included, needs a Pro plan on the publication. $5 a month per seat. And even with Pro, there is no way to send a post back to draft. The API can remove a post, which is a soft delete with no restore.

The options were: pay, copy by hand forever, or leave.

I like Hashnode's editor more than dev.to's. I also like my rules more than I like Hashnode's editor. I left. The 18 Hashnode posts stay up, with a note on the blog pointing readers to my site, and dev.to as the backup:

> **This blog has moved.** I no longer publish on Hashnode, and the posts here will not be updated.

That note is the last thing I will ever paste into Hashnode. Fitting.

---

## 📏 The Rules

Before any code, I wrote down what "in sync" means. These are the ones that shaped the rest:

1. **Every post in the vault goes out.** No opt-in tag. Pushed means published.
2. **The vault wins.** If I edit a post on dev.to by hand, the next run overwrites it. Comments and reactions are dev.to's and stay.
3. **The 4 platform-only posts are never touched.** They predate the vault, and the automation has no business with them.
4. **The canonical URL is my site.** Search engines should treat sanskararora.in as the original and dev.to as the copy.
5. **Renames update in place.** Every post has a stable id, so a new title is an edit, not a new post.
6. **All 8 missing posts go out at once.** Original dates are lost on dev.to either way. I do not care.

And the one I argued with myself about:

> **Delete means draft.** When a post leaves the vault, its dev.to copy goes back to draft. Never deleted. Anything the automation does, the automation can undo.

The first draft of the design said "deletions: do nothing", and it was the recommended option. The reason is worth spelling out, because it is the reason for every guardrail below.

The automation cannot tell a deleted post from a missing one. A sync bug that publishes an empty folder, a post moved into a private folder, a change to which folders get synced: to the script, all of those look like "the author deleted everything." A mirror that obeys would unpublish my entire blog in one run, at whatever hour the bug happened to land.

So deletion is allowed, inside a fence:

- **More than 2 unpublishes in one run:** none happen, and the job fails. Two is a person cleaning up. Twenty is a bug.
- **An empty export:** the job refuses to start.
- **A new post with the same title as one being unpublished:** both are skipped, and the job fails. That is almost always a post that was copied to a new file and lost its id, and the fix is to link them by hand, not to publish a duplicate and bury the original's comments.
- **Two dev.to articles claiming one post:** fail, fix by hand.
- **A post that comes back:** its draft is republished in place, comments and all.

---

## 🔗 No State, One Map

The usual way to sync two systems is a state file: post id here, article id there. It has to be stored, it has to be committed, and the day it disagrees with reality, reality loses.

I did not want one. Every copy already carries its own label: the canonical URL. It points at my site, and every post URL there ends in the post's id:

```plaintext
https://sanskararora.in/blogs/episode-17-checksum-and-chill-913011
                                                            ^^^^^^
```

So each run lists every article on my dev.to account, drafts included, reads the id off the end of each canonical URL, and knows which post it belongs to. Nothing stored anywhere.

Except for the 14 old ones. Their canonical URLs pointed at dev.to itself, because I had never set one. For those, there is a [one-time map](https://github.com/snskArora/my_site/blob/ceb0e9d9f582c6e26147ad52497c35984d0ae5e7/site/devto-seed.json), matched by title, all 14 of them:

```json
{
  "5c4e46": 4470045,
  "fd82c6": 4470094,
  "...": "..."
}
```

After the first run, every old article gets its new canonical URL, and the map is never needed again. It stays in the repo as the place to fix things by hand when a guardrail asks for it.

---

## 🧪 Obsidian, Translated

dev.to speaks plain Markdown. My vault speaks Obsidian. The site already translates one into the other for its own pages, so the dev.to copy goes through the [same code](https://github.com/snskArora/my_site/blob/ceb0e9d9f582c6e26147ad52497c35984d0ae5e7/site/src/lib/devto.ts), with a few extra steps at the end:

- **Links between posts** point at my site, as full URLs. A link to "Episode 13" on dev.to sends you to the original.
- **Callouts** become plain quotes with a bold title. Not as pretty. Never broken.
- **Private links** become the words "access restricted", exactly like on the site.
- **Mermaid diagrams** become PNG images. The site build already starts a headless Chrome to render diagrams before you arrive; now it also takes a screenshot of the light version at twice the size. dev.to gets a picture, the site serves the file.
- **Images** are served from the site, under a name made from their own checksum, so the same image always has the same URL.
- **A note goes on top** of every copy: _this post is copied here automatically from my blog; the original, with the latest edits, is on sanskararora.in._
- **The cover image** is the post's social preview.

That last one I had forgotten I had. Every post on the site gets a 1200×630 card, generated at build time, with the title, series and date. It is what WhatsApp, Slack or LinkedIn shows when someone pastes a link. I made them two weeks ago and then never looked at one again, because the site itself never displays them. Now they are on every dev.to post, where people actually see them.

The build writes all of it into one file, `posts.json`, next to the site. A new CI job runs after the deploy job has confirmed the site is live, so every link and image in the copies already works when dev.to fetches them:

```mermaid
flowchart LR
  vault[Vault commit] --> build[Site build<br/>pages + posts.json]
  build --> deploy[Deploy and wait<br/>until live]
  deploy --> crosspost[crosspost job]
  crosspost -->|create / update / draft| devto[dev.to]
```

The dev.to API key lives in the site repo's secrets. The private vault never sees it.

---

## 👀 Look Before You Leap

The job has a switch, a repository variable called `DEVTO_ENABLED`. Until it says `true`, the job does everything except write: it lists the articles, makes the plan, prints it, and changes nothing.

The first run, from the push at 23:16, was the preview:

![[Episode 18 - crosspost preview.png]]

8 creates, 14 updates, 4 articles left alone. Every update listed what it would change, and they all said `canonical` and `cover`, which is exactly what the old articles were missing. No unpublishes. No errors.

I flipped the switch and re-ran the job:

![[Episode 18 - crosspost live.png]]

23:33 to 23:36. Eight posts appeared on dev.to, all dated 11 December, which is the price of rule 6 and I said I did not care. Fourteen old posts got new titles, new canonical URLs and covers. Episode 1 and its three older friends sat there untouched.

All changes applied.

---

## 🏷️ All Changes Applied

I checked the result against the export, one article at a time. Not the API responses. The actual articles.

The body of Episode 9 on dev.to: 8,013 characters. The body in `posts.json`: 8,013 characters. Identical, down to the last one. Titles: matched. Canonical URLs: matched. Covers: there.

Tags: wrong. Nearly all of them.

The old articles still had the tags I had picked by hand months ago (three of them happened to match already). The 8 new ones had tags I had never seen:

| Post | Tags I sent | Tags it got |
| --- | --- | --- |
| Episode 13 - Moving In | homelab, kubernetes, microk8s, gitops | database, devops, infrastructure, postgres |
| Episode 17 - Checksum and Chill | homelab, jellyfin, btrfs, dataintegrity | debugging, linux |
| RCA - The Agent That Ate My RAM | rca, postmortem, linux, debian | agents, ai, claude, debugging |

I did not send those. Something on dev.to's side picked them, and for the RCA, honestly, it did not pick badly.

The cause was one line. The job sent tags the way I had read the docs, as one comma-separated string: `"homelab, kubernetes, microk8s, gitops"`. dev.to accepted the request, returned success, and ignored the field. No error. No warning. A success code and a shrug.

The fix sends a list instead:

```diff
-    tags: post.tags.join(', '),
+    tags: post.tags,
```

Pushed at 23:50. At 23:59 the job ran again, and since every run compares everything with what is actually on dev.to, it found every article with the wrong tags and fixed them in one go. No special case, no one-off script. The next run after that had nothing to do.

So "All changes applied" was true. Every request went out, and every request succeeded. One field in every request just did not land, and the job had no way to know, because it believed the response.

> **A green check means the step ran. It does not mean the thing happened.**

That rule needed a second example to stick. It got one the same night.

---

## 🧩 Sidequest: Not the tsc You Are Looking For

Halfway through the build, my AI agent (Claude Code, last seen in [[🧊 RCA - The Agent That Ate My RAM|an RCA about RAM]]) wanted to type-check the new code. It ran `npx tsc --noEmit`.

The site has no TypeScript compiler installed directly. Astro brings its own checks. So `npx` did what `npx` does with a name it cannot find locally: it went to npm and downloaded whatever is published under that name.

The package called `tsc` is not TypeScript. It is `tsc@2.0.4`, described as "A deprecated release of the TypeScript compiler", and the only thing it does is print a red banner:

```plaintext
This is not the tsc command you are looking for
```

This one is harmless. The agent stopped, read the package (one 48-line script, colour codes and a message, no file or network access), and deleted it from the npx cache. From then on it only ran tools already installed in the project, with `npx --no-install`.

But the shape of it is not harmless. `npx <name>` runs code from the internet that matched a name, not code that matched an intention. This time the name belonged to someone polite.

---

## 🏃 Only Build What Changed

Saturday, 00:10. I looked at the run list and noticed every vault commit rebuilt both sites. A fix to one note rebuilt the blog. A new blog post rebuilt 857 pages of notes. The notes build is the slow one: about 4 minutes, against about a minute and a half for the blog. So every blog post waited on notes it had nothing to do with.

[[🪄 I Commit, It Ships - Two Sites, One Vault|I Commit, It Ships]] already gave each site a `/version.txt`, so CI could wait until the new build was live. It looks like this:

```plaintext
20261211182009-fa469f0-6f413e0
```

A timestamp, the code commit, and the vault content commit. Which means each site already says exactly what it was built from. So the first job of every run now asks each site that question, and compares the answer with what the run is about to build:

| What changed since the live build | What runs |
| --- | --- |
| A post | The blog, then dev.to |
| A note | The notes site. No dev.to |
| The site's code or the workflow | Both |
| Nothing | Nothing |
| A site does not answer | That site rebuilds, to be safe |

Comparing against what is live, not against the previous push, matters more than it looks. If a run fails halfway, the site is still on the old build, so the next run sees the difference and rebuilds it. A failure fixes itself on the next commit, whatever that commit touches.

The first real test came at 00:57, when I synced the vault with changes only in my notes. The run built one site instead of two: notes built, blog skipped, dev.to skipped, and the run summary said why for each. The deploy only waited for the notes site and only purged its cache.

The first push with only a blog post in it is this episode. If its summary says `notes_site: skip`, it worked. If you are reading this on dev.to, at least half of it worked.

---

## 🧯 Side Note: The Fallback Page That Never Was

Removing Hashnode meant removing it everywhere: the line under the blog title, the footer, and the fallback page.

The fallback page is a Cloudflare Worker that sits in front of the site. If my cluster does not answer, it serves a small "the homelab is taking a break" page instead of Cloudflare's error screen, with a button to read on dev.to. I changed one sentence and deleted the Hashnode button. The Worker has its own workflow, which runs only when its folder changes. It ran at 23:16 and failed:

```plaintext
✘ [ERROR] In a non-interactive environment, it's necessary to set a
CLOUDFLARE_API_TOKEN environment variable for wrangler to work.
```

`wrangler` is Cloudflare's command-line tool for Workers. It uploads the code and attaches it to `sanskararora.in/*`. It needs a token, and the workflow reads one from a secret called `CF_WORKERS_TOKEN`.

That secret did not exist. It never had. The setup docs I wrote two weeks ago say, at the end of a long setup step: _"Later: ... `CF_ACCOUNT_ID` with `CF_WORKERS_TOKEN` for the Worker."_ Later never came.

Then I looked at the Worker's run history. It had exactly one earlier run, from the day the site went live, 27 November. Its tests passed. Its deploy step said **skipped**, because deploys were not switched on yet that day. Nothing in `worker/` changed after that, so the workflow never ran again.

The page my homelab was supposed to fall back on existed in a repo, tested, green, and nowhere else. For two weeks, if my cluster had gone down, Cloudflare would still have served the pages it had cached, and every other page would have been Cloudflare's error screen. The backup plan was a file.

The fix took twelve minutes: an API token with exactly two permissions (edit Worker scripts on the account, edit Worker routes on the zone), the token and the account id added to the repo, and a re-run. Green at 23:28. Then I tested it, which I had never done either.

![[Episode 18 - fallback page.png]]

So the first version of the fallback page that ever reached Cloudflare is the one without Hashnode on it. It skipped straight past being out of date.

And that is the second example. A skipped step is grey, not red. Nobody gets an email about grey.

---

## 🧠 What This Taught Me

- **Verify the result, not the response.** The dev.to job believed the success codes. The tags were wrong on almost every article. Reading back the actual articles took one minute.
- **A skipped step is not a passing step.** The Worker was "green" for two weeks without ever being deployed.
- **Make deletion the hardest thing the automation can do.** Delete means draft, capped at two, and refused when it looks like a rename. Every other action is cheap to get wrong and cheap to undo. That one is not.
- **Label the copy, skip the state file.** The canonical URL already said which post each article belongs to. A state file would have been a second source of truth, and the first one to drift.
- **Compare against what is live.** Both the dev.to job and the build planner ask "what is actually out there?" rather than "what did I do last time?" That is why one fix repaired every article, and why a failed run heals itself.
- **Preview before the first write.** The dry run cost one extra click. It is also the only reason I trusted the first real run enough to press the button at 23:33.
- **`npx` runs a name, not an intention.**

---

## 🚀 What Is Next

Alerting. It is no longer at the top of the backlog. It is the backlog's oldest resident, and it has started receiving mail there.

Also still waiting, from [[🧾 Episode 17 - Checksum and Chill|Episode 17]]: a backup host for the media disks, dell's paperwork, and IPv6 WireGuard, which is still waiting on my ISP.

And one new item this episode added: a check that a workflow which says it deploys has actually deployed something. Grey should page me too. Which, of course, needs alerting.

---

## 💬 Final Thoughts

When I started, I thought this was a feature: "post to dev.to on push." It turned out to be a list of promises. The vault is the original. Nothing is lost by accident. Every change can be undone. A copy is labelled with where it came from. The bot never does more than two scary things in one night.

The code is the easy part. The promises are what made it safe to give a bot an API key to my blog and go to sleep.

And the evening went the way these evenings go. It started at 22:11 with "let's talk about integrating my blogs." It was budgeted as one evening. It ended at 00:57 with a different feature than the one I started, a Worker deployed for the first time, a platform I left, and a backlog item that is now old enough to vote.

The list continues, one word per episode:

Popcorn 🍿, and a mirror 🪞, for a blog that now lives in two places and only has to be written in one.
