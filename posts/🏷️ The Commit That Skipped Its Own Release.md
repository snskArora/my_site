#github #cicd #git #releaseautomation #jellyfin


Hey all 👋

At about a quarter to three in the morning I pushed the tag `v1.1.0` for a Jellyfin plugin. A tag is all a release takes now: GitHub sees it, builds the plugin, writes the release notes and publishes the zip.

GitHub saw nothing. What I typed next, exactly as typed:

> tag was pushed but relase workflwo never ran

Two typos in eight words. That is what a quarter to three looks like.

There was no failed run to open and no red cross to click. A workflow that fails leaves a log. A workflow that never starts leaves an Actions tab that looks precisely like it did five minutes ago.

---

## 🧾 One Command, Zero Hands

Some background on what was supposed to happen.

The plugin is a fork, and the release recipe it came with was all hands: bump the version in one file, write a changelog section in another, tag. At 02:29 that night the recipe became one command:

```bash
./scripts/release.sh 1.1.0
```

It checks that `main` is clean and pushed, then pushes the tag. A workflow listening for `v*.*.*` tags does the rest. That includes the release notes, which are built from the commit titles since the last release: `feat` commits go under "Added", `fix` under "Fixed", and the housekeeping types (`ci`, `docs`, `test`) are left out.

Which is where the trouble was born. Two commits from those same few minutes, one for docs and this one, carried a prefix:

```plaintext
[skip ci] ci(release,scripts): release notes from commits, version written by the release, one-command release script
```


The rule that sorts commits by type expected a title to *start* with its type. These two started with a bracket, so the notes would not have known them for the housekeeping they were.

Easy fix: teach the rule that a title may begin with `[skip ci]`. Two lines of JSON, committed at 02:43 with a nice, descriptive title.

---

## 🔍 Looking for a Run That Doesn't Exist

Back to the Actions tab and its poker face.

Was the tag really on GitHub?

```bash
git ls-remote --tags origin
```

It was, and it pointed at the 02:43 commit. Was the trigger wrong? `v*.*.*` matches `v1.1.0` on any day of the week. Was Actions itself having a night off? No: at 02:44 I had started the changelog preview by hand, on that very commit, and it ran in ten seconds.

Everything was in order, which is a deeply unhelpful thing for everything to be.

The clue was in the list of runs, and it was a gap. Not the missing release run. A second one. Every push to a branch starts CI in this repo, and the run list for that night goes:

```plaintext
02:37  CI                 push               6a32e50  success
02:44  Changelog preview  workflow_dispatch  b720ca3  success
```

`6a32e50` is the commit before. `b720ca3` is the one I tagged. It has a run I started by hand, and no run that a push started. Not for the branch, and not for the tag.

So GitHub wasn't ignoring my tag. It was ignoring that commit, and only when the commit arrived by push.

---

## 🪤 It Read the Title

Here is the title of `b720ca3`, exactly as committed:

```plaintext
ci(release): release notes recognise commit titles that start with [skip ci]
```

Read it the way a machine would.

GitHub does not ask whether `[skip ci]` is a prefix, an instruction or a topic of conversation. It asks whether the commit message contains it. This one did. I was describing the marker, and GitHub took the description as an order. The order covers workflows started by a push, and a pushed tag, as I found out, is judged by the message of the commit it points to. A run started by hand is exempt, which is why the preview had worked and told me nothing.

So the commit that taught my release notes to read `[skip ci]` had told GitHub to skip the release. It's the "do not read this sign" sign, except the reader is a build system and it complied.

The part that stings: I knew the rule. I had kept `[skip ci]` off the front of that commit on purpose, because it was the one about to be tagged. I guarded the front door and wrote the word on the doormat.

---

## 🩹 The Fix, and the Fix for Me

Nothing had been published, so the repair was short. The message of a pushed commit can't be changed without rewriting `main`, so: a new commit on top with a clean message, and the tag moved onto it.

```bash
git push origin :refs/tags/v1.1.0
git tag -d v1.1.0
./scripts/release.sh 1.1.0
```

The new tag was made at 02:52:55. The release run started at 02:52:58 and was done, zip and catalog entry and all, by 02:54:48. Under two minutes for the release itself, once something was allowed to start it.

The new commit wasn't empty. The release script now reads the message of the commit it is about to tag, and refuses if GitHub would look away:

```bash
if git log -1 --pretty=%B | grep -qiE '\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks: *true'; then
  fail "the last commit's message contains a skip marker such as [skip ci]: GitHub would not run the release. Add a commit without it."
fi
```

Five spellings, because GitHub accepts five, and a trailer form as well.

---

## 🎁 It Made the Changelog

It was the morning of the 24th, and one present was left under the tree. I had committed that guard as a `fix`, and `fix` commits go under "Fixed". So the notes for version 1.1.0, the ones Jellyfin shows on the plugin's page, are a list of rating buttons, home rows and a taste quiz, and then this as the last line:

```plaintext
- fix(release): refuse to tag a commit whose message would make GitHub skip the release
```

A plugin for rating films, informing its users about my tagging discipline. (The `fix(release):` at the front shouldn't be there either. The rule that strips prefixes did not strip. One thing at a time.)

It's there because the commit titles are the changelog now, and the changelog did exactly what the titles said.

---

## 🧠 What This Taught Me

- **`[skip ci]` is matched anywhere in the message.** Quoting it counts as saying it.
- **A pushed tag is judged by its commit's message.** A skipped commit means a skipped release.
- **Look for the run that should exist and doesn't.** The missing CI run on the commit explained the missing release on the tag.
- **A manual run proves less than it seems.** It worked on the very commit that push workflows were ignoring.
- **If the commit titles are the changelog, every title is public.**

## 📋 Quick Reference (For Skimmers)

| Purpose | Command |
| --- | --- |
| Is the tag on the remote, and where does it point | `git ls-remote --tags origin` |
| Would GitHub skip push workflows for the last commit | `git log -1 --pretty=%B \| grep -iE '\[(skip ci\|ci skip\|no ci\|skip actions\|actions skip)\]'` |
| Delete a tag on the remote | `git push origin :refs/tags/<tag>` |
| Delete the same tag locally | `git tag -d <tag>` |

## 🚀 What's Next

The release pipeline has now run exactly once, and its notes still wear the prefixes they were meant to shed. That gets fixed before the next tag. The plugin has a longer story of its own: getting a rating button onto Jellyfin's posters meant an evening inside someone else's code, and that one is written up next door.

## 💬 Final Thoughts

The commit messages people warn you about are the vague ones, the "fix stuff" and the "wip". It turns out a message can also be too accurate. Mine described the problem so exactly that it reproduced it.
