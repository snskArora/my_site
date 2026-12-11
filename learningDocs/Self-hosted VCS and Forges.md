#vcs #homelab #git

A source-backed guide to choosing and running a self-hosted version control setup for this homelab: a forge on the single `msi` node as the primary home for code, public read-only access with tightly controlled writes, and GitHub as the offsite copy. It explains how each version control system actually works (git, Jujutsu, Sapling, Fossil, Mercurial, Pijul, Darcs, Subversion, Got), compares the servers that host them, and then goes deep on the three things that have to work in practice: syncing to GitHub, backing up the forge, and wiring a self-built CI into it.

How to use this guide:

- Sections 1 and 2 set up the problem and the mental model (three separate layers: VCS, forge, sync).
- Section 3 is the "understand it" part: how each VCS stores history and what that changes for you.
- Section 4 compares the forges, with pros, cons and best fit for each.
- Sections 5 to 9 are the practical depth for the likely pick: public read-only hosting, GitHub sync, backup, running Forgejo on Kubernetes, and CI.
- Section 10 is the decision guide and a recommendation. The recommendation is a proposal, not a recorded decision.
- Sections 11 to 13 are risks, open questions and sources.

Every non-obvious claim links to its source, checked on 2026-12-12. Nothing here was run on the lab.

## Versions this guide refers to

Checked on 2026-12-12.

| Tool | Version | Where it was checked |
|---|---|---|
| Forgejo (LTS) | v15.0.13, released 10 Dec 2026, supported until 15 Jul 2027 | [Forgejo releases](https://forgejo.org/releases/) |
| Forgejo (stable) | v17.0.3, released 10 Dec 2026, supported until 28 Jan 2027 | [Forgejo releases](https://forgejo.org/releases/) |
| Forgejo Helm chart | 17.3.4 (11 Dec 2026), ships Forgejo 15.0.13 by default | [Artifact Hub package](https://artifacthub.io/packages/helm/forgejo-helm/forgejo) |
| Gitea | 28.4.0 (15 Nov 2026) | [Gitea releases](https://github.com/go-gitea/gitea/releases) |
| Gogs | 0.14.4 (12 Nov 2026) | [Gogs releases](https://github.com/gogs/gogs/releases) |
| GitBucket | 4.48.0 (20 Sep 2026) | [GitBucket releases](https://github.com/gitbucket/gitbucket/releases) |
| Gerrit | 3.14 (3.15 in development) | [Gerrit releases](https://www.gerritcodereview.com/releases-readme.html) |
| Jujutsu (jj) | v0.48.0 (3 Dec 2026) | [jj releases](https://github.com/jj-vcs/jj/releases) |
| Fossil | 2.28 (11 Mar 2026) | [Fossil change log](https://fossil-scm.org/home/doc/trunk/www/changes.wiki) |
| Mercurial | 7.2 line; 7.2.6 is a critical security release | [Mercurial downloads](https://www.mercurial-scm.org/downloads) |
| Pijul | 1.0.0-beta.26 (30 Oct 2026) | [crates.io](https://crates.io/crates/pijul) |
| Darcs | 2.18.6 | [Hackage](https://hackage.haskell.org/package/darcs) |
| Subversion | 1.15.0 (8 Oct 2026) | [subversion.apache.org](https://subversion.apache.org/) |
| Game of Trees (Got) | 0.132 (3 Dec 2026) | [gameoftrees.org](https://gameoftrees.org/) |
| Git LFS | v3.8.1 | [git-lfs.com](https://git-lfs.com/) |

## Table of contents

- [1. The problem and the constraints](#1.%20The%20problem%20and%20the%20constraints)
- [2. The mental model, three separate layers](#2.%20The%20mental%20model,%20three%20separate%20layers)
- [3. How version control systems work](#3.%20How%20version%20control%20systems%20work)
- [4. Forges compared](#4.%20Forges%20compared)
- [5. Public read-only hosting with tight write control](#5.%20Public%20read-only%20hosting%20with%20tight%20write%20control)
- [6. Syncing to GitHub](#6.%20Syncing%20to%20GitHub)
- [7. Backing up the forge](#7.%20Backing%20up%20the%20forge)
- [8. Running Forgejo on the lab](#8.%20Running%20Forgejo%20on%20the%20lab)
- [9. Wiring a self-built CI](#9.%20Wiring%20a%20self-built%20CI)
- [10. Decision guide and recommendation](#10.%20Decision%20guide%20and%20recommendation)
- [11. Risks and gotchas](#11.%20Risks%20and%20gotchas)
- [12. Open questions](#12.%20Open%20questions)
- [13. Sources](#13.%20Sources)

## 1. The problem and the constraints

The goal is a self-hosted, GitHub-like system on the homelab that is the primary place code lives, with a backup sync to GitHub, and with room to explore version control systems other than git.

What is settled (confirmed on 2026-12-12):

- The homelab is the source of truth. GitHub receives a copy; it is not the origin and there is no two-way sync as the default.
- Public hosting is wanted, but read-only: anyone may browse and clone the public repositories, and write access is tightly controlled. The details get worked out when the forge is designed.
- The CI is self-built. How it gets triggered is not decided yet, so webhooks are one candidate, not a fixed part of the design (section 9 lays out the options).
- Low RAM, low CPU and efficient storage are preferences to keep in mind, not hard limits. Nothing is ruled out on resources alone.

The lab as it stands:

| Constraint | What it means for the choice |
|---|---|
| Single node: `msi` on MicroK8s, Ubuntu 26.04, with `dell` leaving | No high availability. The forge, its database and its repository volume sit on one disk, so backups matter more than clustering. |
| Homelab is primary, GitHub is the copy | Needs a built-in push mirror (sync on every push) or a git-native way to fan out to GitHub. |
| Public read, controlled write | The forge must serve anonymous readers safely: closed registration, per-repository visibility, and protection against crawlers. |
| CI is self-built | The forge needs at least one clean way to tell the CI about a push, and an API to show pass or fail on a commit. Built-in CI is a bonus. |
| Network: Envoy Gateway, Cloudflare tunnel, WARP private network, CGNAT, no IPv6 | HTTPS clone works through the tunnel. SSH clone needs WARP or a `cloudflared` proxy on the client, because a plain tunnel hostname carries HTTP. |
| Infra as code (Pulumi, the `lab` repo on GitHub) | Bootstrap problem: the repository that deploys the forge cannot live only inside the forge. |

## 2. The mental model, three separate layers

Three different things get called "the VCS", and each can change without the others.

```mermaid
flowchart LR
  A[VCS client on the laptop<br>git, jj, sl, fossil, hg, pijul] -->|push / pull| B[Forge on msi<br>repos, users, web UI, API, hooks]
  B -->|push mirror| C[GitHub<br>offsite copy of git refs]
  B -->|dump / volume backup| D[Backup storage<br>database, config, repos]
  B -->|event| E[Self-built CI]
  E -->|commit status| B
```

- **VCS (version control system).** The repository format and the command-line tool that records history: git, Mercurial, Fossil, Pijul. Jujutsu and Sapling are a special case: new tools and new mental models that still store git underneath.
- **Forge.** The server and web application that hosts repositories and adds users, permissions, pull requests, issues, webhooks and an API. Forgejo, Gitea, GitLab, OneDev and Gerrit are forges. Most forges only speak git.
- **Sync.** Whatever copies the repositories somewhere else. Usually that is a push mirror from the forge to GitHub, plus an ordinary backup of the forge's database and disk.

Why the split matters: if the VCS stays git-compatible (git, jj, Sapling, Got), every forge in section 4 works and the GitHub copy is free. Leaving git (Fossil, Mercurial, Pijul, Darcs, Subversion) means the VCS also picks the server, and the GitHub copy becomes a conversion job or disappears.

## 3. How version control systems work

### 3.1 Two axes: where history lives, and what a change is

**Centralized or distributed.** In a centralized system there is one server holding the history and clients hold a working copy; Subversion describes itself as a "centralized version control system" ([Apache Subversion](https://subversion.apache.org/)). In a distributed system every clone carries the full history, so a clone on GitHub or on a laptop is a complete copy of the repository. Git, Mercurial, Fossil, Pijul and Darcs are distributed.

**Snapshots or patches.** Git, Mercurial, Fossil and Subversion store snapshots: a commit is the state of the whole tree at a point in time, and a merge is computed from snapshots. Darcs and Pijul store patches: a change is the first-class object, and independent changes can be applied in any order with the same result ([Why Pijul](https://pijul.org/manual/why_pijul)). That one difference explains most of the behaviour differences later in this section, including why patch-based systems cannot simply push to GitHub.

### 3.2 Git

Git is "a content-addressable filesystem": at its core is a key-value store where the key is a hash of the content ([Pro Git: Git Objects](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects)). Everything else is built on that.

- **Objects.** File contents are stored as *blob* objects and directories as *tree* objects; a tree lists entries, each the SHA-1 hash of a blob or a subtree with its mode and filename ([Pro Git: Git Objects](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects)). A *commit* object points at one tree plus its parent commits, so a commit is a full snapshot with a link to what came before.
- **References.** A branch or tag is a name that points at a commit ([Pro Git: Git References](https://git-scm.com/book/en/v2/Git-Internals-Git-References)). This is why "mirroring a repository" in practice means "copying its refs and the objects they reach".
- **Packfiles.** Git periodically packs objects into packfiles, which is how it stores similar versions compactly ([Pro Git: Packfiles](https://git-scm.com/book/en/v2/Git-Internals-Packfiles)).
- **Hooks.** A server-side repository can run scripts when it receives a push. `pre-receive` runs just before refs are updated and its exit status decides whether the push is accepted; `post-receive` runs once after the refs have been updated ([githooks](https://git-scm.com/docs/githooks)). Forges build their webhooks, mirrors and branch protection on these.
- **Mirror push.** `git push --mirror` pushes every ref under `refs/`: new refs are created on the remote, changed refs are force-updated, and refs deleted locally are removed from the remote ([git-push](https://git-scm.com/docs/git-push)). Section 6 depends on this.

What git does not give you by itself: users, permissions, a web UI, pull requests or issues. That is the forge's job.

### 3.3 Jujutsu (jj)

Jujutsu is a new command-line tool and model that uses a git repository as its storage, so the server side does not change at all.

- **The working copy is a commit.** jj automatically commits the working-copy contents when they change; most commands snapshot the working copy first, and new files are tracked by default ([working copy](https://docs.jj-vcs.dev/latest/working-copy/)). There is no staging area: "because the working copy is automatically committed, an index-like concept doesn't make sense" ([Git comparison](https://docs.jj-vcs.dev/latest/git-comparison/)).
- **The operation log.** Every operation that modifies the repository is recorded with a snapshot of where every bookmark, tag and git ref pointed. `jj undo` reverses the last operation, `jj op revert` reverses a specific one, and `jj op restore` puts the whole repository back to an earlier point ([operation log](https://docs.jj-vcs.dev/latest/operation-log/)). Git's reflog is per ref; this is per repository.
- **Conflicts are stored in commits.** A rebase that conflicts still succeeds; the conflict is recorded in the rebased commit and can be resolved later, and what is stored is a logical representation, not conflict markers ([conflicts](https://docs.jj-vcs.dev/latest/conflicts/)).
- **Descendants rebase automatically.** Rewriting a commit rebases all its descendants and moves any bookmarks pointing at them ([Git comparison](https://docs.jj-vcs.dev/latest/git-comparison/)).
- **Bookmarks, not branches.** There is no "current branch"; bookmarks are named pointers you move yourself ([Git comparison](https://docs.jj-vcs.dev/latest/git-comparison/)).
- **Colocated workspaces.** `jj git init` and `jj git clone` create a workspace with both a `.jj` and a `.git` directory by default, so git and jj commands can be mixed in the same checkout; an existing workspace is converted with `jj git colocation enable` ([Git compatibility](https://docs.jj-vcs.dev/latest/git-compatibility/)).

A first session looks like this (commands from the [tutorial](https://docs.jj-vcs.dev/latest/tutorial/)):

```sh
jj git clone https://github.com/octocat/Hello-World
jj status        # the working copy is already a commit
jj describe      # give that commit a message
jj new           # start a new empty commit on top
jj log
jj undo          # take back the last operation
```

Limits to know: the README still labels jj "an experimental version control system" while saying git compatibility is stable ([README](https://github.com/jj-vcs/jj)). Git hooks, submodules and Git LFS are not supported, and shallow clones only partly; mixing jj and git commands in a colocated workspace can produce confusing bookmark conflicts, though "these never lose data" ([Git compatibility](https://docs.jj-vcs.dev/latest/git-compatibility/)). The missing LFS support matters if any repository here uses LFS.

Best fit: the cheapest way to explore beyond git. Nothing on the forge or on GitHub changes, and one repository can be tried and abandoned with nothing to migrate.

### 3.4 Sapling (sl)

Sapling is "a source control system developed and used at Meta that places special emphasis on usability and scalability" ([introduction](https://sapling-scm.com/docs/introduction/)). Its client works against git repositories. The server (Mononoke) and the virtual filesystem (EdenFS) are listed in the README as not yet supported for outside use ([README](https://raw.githubusercontent.com/facebook/sapling/main/README.md)), so only the client is usable here.

Best fit: trying stacked-commit workflows. jj covers most of the same ground.

### 3.5 Fossil

Fossil is version control plus a forge in one executable, with each repository stored as a single SQLite database.

- **Storage.** A repository is "an unordered set of immutable artifacts"; the artifacts are stored as BLOBs in the repository database with zlib and delta compression. Fossil uses three kinds of SQLite database: a per-user configuration database, the repository database, and a checkout database in each working directory ([technical overview](https://fossil-scm.org/home/doc/trunk/www/tech_overview.wiki)).
- **Built-in forge.** It adds "an integrated wiki, ticketing & bug tracking, embedded documentation, technical notes, a web forum, and a chat service" behind one web UI with role-based access control. Cloning a Fossil repository brings all of that along, not just the code ([Fossil vs Git](https://fossil-scm.org/home/doc/trunk/www/fossil-v-git.wiki)).
- **Autosync.** Explicit pushes are uncommon: by default each commit syncs immediately to the repository it was cloned from ([Fossil vs Git](https://fossil-scm.org/home/doc/trunk/www/fossil-v-git.wiki)).
- **No history rewriting.** "There is no rebase in Fossil, on purpose" ([Fossil vs Git](https://fossil-scm.org/home/doc/trunk/www/fossil-v-git.wiki)). The philosophy is that what was committed stays as it was.
- **Hosting.** A Fossil server "can run comfortably on a generic $5/month virtual host or on a small device like a Raspberry Pi"; the stock container image is under 11 MB ([server docs](https://fossil-scm.org/home/doc/trunk/www/server/), [Fossil vs Git](https://fossil-scm.org/home/doc/trunk/www/fossil-v-git.wiki)).
- **GitHub copy.** `fossil git export /path/to/git/repo --autopush <url>` maintains a git mirror and pushes it. The mirror is one-way: commits made on GitHub do not come back ([mirroring to GitHub](https://fossil-scm.org/home/doc/trunk/www/mirrortogithub.md)). Wiki, tickets, technotes and forum content are not exported, and some version-control detail (cherry-pick records, named branches, non-unique tags, amended check-ins) is lost or approximated ([mirror limitations](https://fossil-scm.org/home/doc/trunk/www/mirrorlimitations.md)).

Pros: the lightest complete stack in this guide; a repository backup is one file; docs and tickets travel with the code. Cons: it does not fit the pull-request world, tooling around it is thin compared with git, and the GitHub copy is code-only and one-way.

Best fit: self-contained personal projects where documentation and tickets should live with the code.

### 3.6 Mercurial (hg)

Mercurial is git's long-standing peer: distributed and snapshot-based.

- **Storage.** History is kept in *revlogs*: each tracked file has its own append-only log with an index (for example `.hg/store/data/somefile.i`) that records, for each version, its node id and its parents ([Revlog](https://wiki.mercurial-scm.org/Revlog)).
- **Phases.** Every changeset is public, draft or secret. Public changesets are treated as immutable, which stops you from accidentally rewriting history that others already have ([Phases](https://wiki.mercurial-scm.org/Phases)). Git has no equivalent built in.

Cons for this lab: GitHub does not host Mercurial. The main self-hosted forge is Heptapod, which is "GitLab with Mercurial support" ([Heptapod](https://heptapod.net/)) and so inherits GitLab's weight; Kallithea is a lighter GPLv3 server that hosts both Mercurial and git ([Kallithea](https://kallithea-scm.org/)). Mercurial 7.2.6 is flagged on the download page as a critical security release that all users should install ([downloads](https://www.mercurial-scm.org/downloads)); see also the [oss-security advisory](https://www.openwall.com/lists/oss-security/2026/12/03/15).

Best fit: joining projects that already use it. Not worth a migration here.

### 3.7 Pijul and Darcs (patch-based)

Pijul models a repository as a set of changes, not a chain of snapshots.

- **Commutation.** "For any two changes A and B, either A and B can be applied in any order, or A depends on B, or B depends on A." Independent changes can be applied in any order without changing the result or the version identifier ([Why Pijul](https://pijul.org/manual/why_pijul), [pijul.org](https://pijul.org/)).
- **What that buys.** You can pull just the changes you want from another line of work, and they "do not change when imported". In git, a cherry-pick creates a new commit with a new identity ([Why Pijul](https://pijul.org/manual/why_pijul)).
- **Merge correctness.** Pijul's documentation shows a case where git's three-way merge silently swaps the relative order of lines without reporting a conflict, because it only compares versions. Pijul preserves the order, and reports a conflict when the order is truly unknown ([Why Pijul](https://pijul.org/manual/why_pijul)).
- **How it is stored.** A file is a graph. Each line is a vertex identified by the hash of the change that introduced it plus a position in that change, so a line keeps its identity wherever the change is applied. Deleting a line does not remove it; the change relabels an edge from alive to dead, so the structure is append-only ([theory](https://pijul.org/manual/theory.html)).

Darcs is the original patch-based system and is still published (2.18.6 on [Hackage](https://hackage.haskell.org/package/darcs)). Pijul says it "is inspired by Darcs, but aims at solving the soundness and performance issues of Darcs" ([Why Pijul](https://pijul.org/manual/why_pijul)).

Cons: Pijul is still in beta (1.0.0-beta.26, [crates.io](https://crates.io/crates/pijul)). There is no path to a GitHub copy. Self-hosting options are thin; a community Cloudron package of the Nest server exists ([Cloudron forum](https://forum.cloudron.io/topic/15785/pijul-nest-community-package-now-available)).

Best fit: a scratch repository for understanding merges at a deeper level. Not a primary VCS.

### 3.8 Subversion (svn)

Subversion is the centralized model: one server holds the history and clients check out a working copy. It versions directories as well as files, commits are atomic, branching and tagging are constant-time copies, and files can be locked so that two people do not edit the same binary at once ([features](https://subversion.apache.org/features.html)). It is still maintained: 1.15.0 was released on 8 October 2026 ([subversion.apache.org](https://subversion.apache.org/)).

Best fit: large binary assets and teams that want locking. For a personal code forge it removes the property that makes the GitHub copy easy (every clone is a full copy).

### 3.9 Got and Breezy

- **Game of Trees (Got)** is OpenBSD's version control system. Its long-term goal is to "remain on-disk compatible with bare Git repositories" without chasing git compatibility beyond that, and it includes its own server (`gotd`) and web browser (`gotwebd`) ([goals](https://gameoftrees.org/goals.html)). Because the repository format is git's, it belongs in the git-compatible group; how well its client works against a particular forge was not checked here.
- **Breezy** is a Python version control system with built-in support for the git and Bazaar formats and network protocols ([breezy-vcs.org](https://www.breezy-vcs.org/)). It is mainly of interest for old Bazaar repositories.

### 3.10 Large files: Git LFS and git-annex

Git stores every version of every file, which gets expensive for large binaries. Two add-ons address that while staying inside git:

- **Git LFS** "replaces large files such as audio samples, videos, datasets, and graphics with text pointers inside Git, while storing the file contents on a remote server" ([git-lfs.com](https://git-lfs.com/)). The forge has to run an LFS server; in Forgejo it is the `LFS_START_SERVER` setting, off by default ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)).
- **git-annex** "allows managing large files with git, without storing the file contents in git" and can sync and archive them across many storage locations ([git-annex](https://git-annex.branchable.com/)).

Two knock-on effects for this lab: Forgejo push mirrors over SSH do not mirror LFS objects ([repo mirrors](https://forgejo.org/docs/latest/user/repo-mirror/)), and jj does not support LFS ([Git compatibility](https://docs.jj-vcs.dev/latest/git-compatibility/)).

### 3.11 Side by side

| VCS | Model | Storage | Keeps the forge and GitHub copy? | Self-hosting | Maturity |
|---|---|---|---|---|---|
| git | Distributed, snapshots | Content-addressed objects and refs | Yes | Any forge in section 4 | The default |
| [Jujutsu](https://github.com/jj-vcs/jj) | Distributed, snapshots, working copy is a commit | A git repository | Yes, it is git on disk | Any git forge | v0.48.0, labelled experimental; git compatibility stable |
| [Sapling](https://sapling-scm.com/docs/introduction/) | Distributed, snapshots | Works against git repositories | Yes | Any git forge; its own server is not available outside Meta | Client usable, server not |
| [Got](https://gameoftrees.org/) | Distributed, snapshots | Bare git repositories | Yes, same on-disk format | Its own `gotd`; other git servers not checked | 0.132, OpenBSD-focused |
| [Fossil](https://fossil-scm.org/home/doc/trunk/www/index.wiki) | Distributed, snapshots, no rewriting | One SQLite file per repository | One-way export, code only | Built in, single binary | 2.28 |
| [Mercurial](https://www.mercurial-scm.org/) | Distributed, snapshots, phases | Revlogs | No, GitHub cannot host it | Heptapod, Kallithea, hgweb | 7.2 |
| [Pijul](https://pijul.org/) | Distributed, patches that commute | Graph of lines | No | SSH remote; Nest packaging is new | 1.0 beta |
| [Darcs](https://darcs.net/) | Distributed, patches | Patches | No | SSH or HTTP | 2.18.6, niche |
| [Subversion](https://subversion.apache.org/) | Centralized, snapshots | Server-side revisions | No (conversion only) | Its own server | 1.15.0 |

## 4. Forges compared

A forge is the piece that turns bare git repositories into something like GitHub. The table is the overview; each option then gets its pros, cons and best fit.

### 4.1 Overview

| Forge | Stack | Footprint | Push mirror to GitHub | Events and status API for CI | Built-in CI | License and steward | State (Dec 2026) |
|---|---|---|---|---|---|---|---|
| [Forgejo](https://forgejo.org/2026-04-release-v15-0) | Go; SQLite, PostgreSQL or MySQL | Small; about 512 MB minimum ([estimate](https://dev.to/royce_fabbd83cb268312e928/gitea-vs-forgejo-vs-gitlab-self-hosted-2026-2pc9)) | Built in, sync on push | Webhooks, commit statuses, runner protocol | Forgejo Actions (optional) | GPL-3.0+, Codeberg e.V. (non-profit) | v15 LTS to 15 Jul 2027; v17 stable |
| [Gitea](https://blog.gitea.com/release-of-28.0.0/) | Go; SQLite, PostgreSQL or MySQL | Same class as Forgejo | Built in | Webhooks, commit statuses | Gitea Actions (optional) | MIT, Gitea Ltd (company) | 28.4.0 |
| [GitLab CE](https://docs.gitlab.com/install/requirements) | Ruby, Go, PostgreSQL, Redis | 16 GB baseline; lower with tuning (see 4.4) | Built in (push mirroring is in the Free tier) | Richest webhook and API set | GitLab CI | MIT core, GitLab Inc. | Active |
| [OneDev](https://github.com/QcoderWho/onedev) | Java | About 2 cores and 2 GB | Not verified | Yes | Strong, GUI-built pipelines | MIT, small team | Active |
| [Gogs](https://github.com/gogs/gogs) | Go | Raspberry Pi is enough; 2 cores and 512 MB for a team | Mirrors listed in README | Webhooks and server-side git hooks | None | MIT, one maintainer | 0.14.4 |
| [Gerrit](https://gerrit-review.googlesource.com/Documentation/intro-how-gerrit-works.html) | Java | JVM service | Replication plugin | Its own events and plugins | None (pairs with external CI) | Open source | 3.14 |
| [gitolite](https://gitolite.com/gitolite/overview.html) + [cgit](https://git.zx2c4.com/cgit/about/) | Perl access layer + C web viewer | Minimal | Your own hook, or gitolite mirroring to another gitolite | Plain git hooks only | None | Open source (cgit is GPLv2) | Mature |
| [GitBucket](https://github.com/gitbucket/gitbucket) | Scala on the JVM (Java 17) | JVM service | Not verified | Not verified | Not verified | Open source | 4.48.0 |
| [Soft Serve](https://github.com/charmbracelet/soft-serve) | Go, SSH terminal UI | Tiny | Pull mirrors only | Push, collaborator and tag events | None | MIT, Charm | Sunset; archived 26 Oct 2026 |
| [SourceHut](https://man.sr.ht/git.sr.ht/installation.md) | Python and Go services, PostgreSQL, Redis | Several services | Not built in | GraphQL API, webhooks | builds.sr.ht (VMs) | AGPL-3.0 | Active, complex to self-host |
| [Radicle](https://radicle.xyz/2024/09/10/radicle-1.0.0) | Rust, peer-to-peer node | Light | Not a forge-to-GitHub mirror | Local-first, no classic webhooks | Radicle CI (separate) | MIT/Apache | 1.x |
| [Tangled](https://tangled.org/tjh.dev/test/blob/HEAD/docs/DOCS.md) | Go "knot" plus AT Protocol | Knot fits a Pi | Not built in | Via its own platform | Spindle CI | Open source | Alpha |

### 4.2 Forgejo

Forgejo describes itself as "a lightweight, community-developed, self-hosted platform for code collaboration" ([v17 announcement](https://forgejo.org/2026-10-release-v17-0/)).

Pros:

- One Go binary with SQLite built in; no other service is required ([database preparation](https://forgejo.org/docs/latest/admin/installation/database-preparation/)).
- A predictable release train: a stable release every quarter, and the first release of each year is an LTS that gets critical fixes and security support for one year and three months. v15 is supported until 15 July 2027 and v19, the next LTS, is due on 15 April 2027 ([release schedule](https://forgejo.org/docs/latest/admin/release-schedule/), [upgrade guide](https://forgejo.org/docs/latest/admin/upgrade/)).
- Semantic versioning since 7.0: breaking changes only arrive with a new major version ([upgrade guide](https://forgejo.org/docs/latest/admin/upgrade/)).
- Push mirrors with sync on push, using a GitHub token or a generated SSH deploy key ([repo mirrors](https://forgejo.org/docs/latest/user/repo-mirror/)).
- Webhooks for repository, organization and whole-instance scope, a commit status API, and an Actions runner API ([webhooks](https://forgejo.org/docs/latest/user/webhooks/), [API spec](https://codeberg.org/swagger.v1.json)).
- Governed by a non-profit; Codeberg runs on it.

Cons:

- It has been a hard fork of Gitea since early 2024, so Gitea plugins and docs drift over time ([comparison](https://forgejo.org/compare-to-gitea/)). In-place upgrades from Gitea are only supported up to Gitea v1.22, and they go through Forgejo v10 first ([upgrade guide](https://forgejo.org/docs/latest/admin/upgrade/)).
- Smaller third-party ecosystem than Gitea.
- Push mirrors force-push over the remote, and LFS objects are not mirrored over SSH ([repo mirrors](https://forgejo.org/docs/latest/user/repo-mirror/)).

Best fit: a solo or small-group forge on modest hardware with GitHub as the copy. This lab's case.

### 4.3 Gitea

Gitea is the project Forgejo forked from, and the two still look alike.

Pros: the same light footprint and the largest third-party ecosystem. The 28.0.0 release (30 September 2026) added audit logging, bot accounts, HTTPS deploy tokens and code-owner approval rules ([Gitea 28.0.0](https://blog.gitea.com/release-of-28.0.0/)). Webhooks can carry an optional authorization header ([Gitea webhooks](https://docs.gitea.com/usage/webhooks)).

Cons: it is steered by Gitea Ltd, which also sells Enterprise and Cloud editions; the domain and trademarks moved to that company without a community vote ([LWN](https://lwn.net/SubscriberLink/963095/85db4f864c060d22/)). Minor versions get about six months of support ([endoflife.ai](https://endoflife.ai/gitea/1.25)), so upgrades come often.

A naming trap: Gitea dropped the "1." prefix from its version numbers, so the release after 1.27 is 28.0.0, not 1.28.0 ([Gitea 28.0.0](https://blog.gitea.com/release-of-28.0.0/)).

Best fit: you want the biggest plugin and tooling ecosystem and do not mind company governance.

### 4.4 GitLab CE

Pros: the most complete platform (CI, registry, deep API, project management) and industry-standard knowledge. Push mirroring is available in the Free tier; pull mirroring needs Premium or Ultimate ([repository mirroring](https://docs.gitlab.com/user/project/repository/mirror/)).

Cons: it is heavy. The requirements page gives 8 vCPU and 16 GB as the single-node baseline and says memory-constrained installs can run "with at least 8 GB" ([requirements](https://docs.gitlab.com/install/requirements/)). GitLab's separate constrained-environment guide goes lower, to a minimum of 2 GB of RAM plus 1 GB of swap for up to 5 developers with repositories no larger than 100 MB, and warns that swapping will happen ([memory-constrained environments](https://docs.gitlab.com/omnibus/settings/memory_constrained_envs/)). The two pages do not agree; treat 2 to 3 GB as the tuned floor and 8 GB as the comfortable one.

Best fit: a team server with spare RAM, or learning GitLab for work. Since RAM is not a hard limit here it is not ruled out, but it costs the most for features this lab does not plan to use.

### 4.5 OneDev

Pros: all in one (CI/CD with a GUI pipeline builder, kanban, packages, code navigation), with a Helm install for Kubernetes ([README](https://github.com/ezc/onedev)).

Cons: a JVM application, so expect about 2 GB of RAM. Its CI is the main draw, and the plan here is a self-built CI. Mirroring to GitHub was not verified.

Best fit: you want batteries-included CI without writing one.

### 4.6 Gogs

Pros: the smallest full web forge. The README says a Raspberry Pi is enough to start and that 2 cores and 512 MB is the baseline for a team; it lists mirrors, webhooks and server-side git hooks ([README](https://github.com/gogs/gogs)).

Cons: far fewer features than its descendants (Gitea and then Forgejo forked from it), and no built-in CI. Security flaws were fixed in 0.14.1 and 0.14.3 during 2026 ([vulners](https://vulners.com/search/tags/RequireSigninView%20disabled)).

Best fit: tiny hardware where Forgejo will not fit.

### 4.7 Gerrit

Gerrit is a code-review server, not a GitHub look-alike. It becomes the central repository and adds a store of pending changes: every change is pushed for review, and only approved changes are submitted to the code base ([how Gerrit works](https://gerrit-review.googlesource.com/Documentation/intro-how-gerrit-works.html)). It runs as a Java application ([installation](https://gerrit-review.googlesource.com/Documentation/install.html)). Its replication plugin pushes every change to other git servers, "to provide mirroring of changes, for warm-standby backups, or a load-balanced public mirror farm" ([replication plugin](https://gerrit.googlesource.com/plugins/replication/+/refs/heads/master/src/main/resources/Documentation/about.md)).

Pros: the strictest review workflow available; jj's documentation includes a "Working with Gerrit" page ([jj docs](https://docs.jj-vcs.dev/latest/)), so the two can be explored together.

Cons: no issues, wiki or casual browsing experience; a JVM service; overkill for one person.

Best fit: learning review-first workflows as used by large projects.

### 4.8 gitolite plus cgit or gitweb (no web application)

This is the "git server without a forge" route.

- **gitolite** is "an access control layer on top of git". It uses a single Unix user on the server and gives many gitolite users access without shell accounts ([overview](https://gitolite.com/gitolite/overview.html)). It can mirror to other gitolite servers in a master and copies arrangement ([mirroring](https://gitolite.com/gitolite/mirroring.html)).
- **cgit** is a web interface for git repositories written in C, with HTML caching and cloneable URLs ([cgit](https://git.zx2c4.com/cgit/about/)). **gitweb** is the simpler viewer that ships with git itself ([gitweb](https://git-scm.com/docs/gitweb)).

Pros: almost no resource use, nothing to upgrade but distribution packages, and a read-only public viewer by design, which matches "public read, controlled write" well.

Cons: no pull requests, issues, API or webhooks. Pushing to GitHub and triggering CI are `post-receive` hook scripts you write and maintain yourself.

Best fit: a minimal, read-only public code browser where all collaboration happens elsewhere.

### 4.9 GitBucket, Kallithea, Heptapod

- **GitBucket** is a git platform written in Scala offering easy installation, plugins, issues, pull requests and wiki; it needs Java 17 ([README](https://github.com/gitbucket/gitbucket)).
- **Kallithea** is a GPLv3 server under the Software Freedom Conservancy that hosts both Mercurial and git ([Kallithea](https://kallithea-scm.org/)).
- **Heptapod** is GitLab with Mercurial support ([Heptapod](https://heptapod.net/)).

Best fit: GitBucket if a JVM stack is already in use; the other two only if Mercurial is the goal.

### 4.10 Soft Serve

It was an SSH-only server with a terminal UI. Charm has sunset it: the repository is archived (last push 26 October 2026) and the README says "No further security updates will be applied" ([repository](https://github.com/charmbracelet/soft-serve)). Community forks exist ([Codeberg fork](https://codeberg.org/stepbrobd/soft-serve)), but that means betting on one.

Best fit: none for a primary forge now.

### 4.11 SourceHut

Pros: a minimal UI without JavaScript, an email-patch workflow, VM-based CI, and Mercurial hosting.

Cons: it is many services (meta, git, builds, each with an API daemon) backed by PostgreSQL and Redis ([install docs](https://man.sr.ht/builds.sr.ht/installation.md)). Heavy to operate on one node.

Best fit: using the hosted sr.ht, or running a community server.

### 4.12 Radicle and Tangled (decentralized)

- **Radicle** is peer-to-peer. Issues and patches live inside the git repository as collaborative objects, repositories are replicated between nodes by a gossip protocol, and each has a repository identifier ([Radicle 1.0](https://radicle.xyz/2024/09/10/radicle-1.0.0), [protocol guide](https://radicle.xyz/guides/protocol)). It works as an extra replica, not as a source for a GitHub mirror.
- **Tangled** lets you self-host a lightweight "knot" (git storage) and optionally a "spindle" (CI), with the social layer on the AT Protocol. It is still in alpha, with a frontend that is hard to self-host ([HN](https://news.ycombinator.com/item?id=50305573)).

Best fit: experiments alongside the primary forge.

## 5. Public read-only hosting with tight write control

The target is: anyone can browse and clone public repositories without an account, nobody can sign up, and only named people can push. In Forgejo this is a combination of a few settings and per-repository choices. The exact policy is still to be designed; this section lists the knobs.

**Who can see what**

- `REQUIRE_SIGNIN_VIEW` defaults to `false`. Leaving it off is what lets anonymous visitors view pages and use the API; turning it on forces login for everything ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)).
- Each repository is public or private. `DEFAULT_PRIVATE` controls the default for new repositories (`last`, `private` or `public`) ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)). Setting it to `private` makes publishing a deliberate act.
- Profile visibility also matters: if a user's profile is set to "Limited", their non-private repositories are visible only to logged-in users, and anonymous visitors get a 404 ([repository permissions](https://forgejo.org/docs/latest/user/repo-permissions/)).

**Who can write**

- `DISABLE_REGISTRATION = true` means only an admin can create accounts ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)).
- Collaborators get one of four levels: Read, Write, Administrator, Owner. Read can view, clone and contribute pull requests; pushing directly and merging need Write ([repository permissions](https://forgejo.org/docs/latest/user/repo-permissions/)).
- Branch protection rules add limits on top, such as blocking force pushes or requiring approvals, and can target a branch name or a glob like `release/**`. Tag protection controls who may create or update tags ([branch and tag protection](https://forgejo.org/docs/latest/user/protection/)).
- `ENABLE_PUSH_CREATE_USER` and `ENABLE_PUSH_CREATE_ORG` (create a repository by pushing to a new path) are off by default ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)).
- Custom server-side git hooks are disabled by default (`DISABLE_GIT_HOOKS = true`) because they allow arbitrary code execution on the host ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)).

**Crawlers**

A public forge is expensive to crawl: every commit, diff and blame view is a dynamic page. This is a live problem for small hosts. While researching this guide, two project sites (code.forgejo.org and we.phorge.it) answered automated fetches with an Anubis "making sure you're not a bot" challenge. Anubis is a proof-of-work gate placed in front of a site "to protect upstream resources from scraper bots"; its README warns that it is "a bit of a nuclear response" that can also block useful bots such as the Internet Archive unless they are allow-listed ([Anubis README](https://github.com/TecharoHQ/anubis)). Whether this lab needs something like it, or Cloudflare's own bot controls in front of the tunnel are enough, is an open design question.

The gitolite plus cgit route in section 4.8 gets the same outcome a different way: the web viewer is read-only by construction and pushes go over SSH keys only.

## 6. Syncing to GitHub

### 6.1 What a push mirror is

A push mirror is the forge running `git push` to another server on your behalf. With no branch filter, Forgejo uses `git push --mirror` ([repo mirrors](https://forgejo.org/docs/latest/user/repo-mirror/)), which makes the remote's refs match the source: new refs are created, changed refs are force-updated, deleted refs are removed ([git-push](https://git-scm.com/docs/git-push)). GitHub therefore ends up as an exact copy of the refs, including mistakes.

### 6.2 Setting one up in Forgejo

From the [Forgejo docs](https://forgejo.org/docs/latest/user/repo-mirror/):

1. Create the repository on GitHub first. GitHub does not create repositories on push.
2. Choose how Forgejo authenticates:
   - **Token:** a fine-grained personal access token limited to that one repository with the Contents permission, plus Workflows if the repository has `.github/workflows`.
   - **SSH:** tick "Use SSH authentication" when adding the mirror. Forgejo generates an Ed25519 key pair; add the public key as a deploy key with write access on the GitHub repository. This can only be chosen when the mirror is created, and LFS objects are not mirrored this way.
3. In the repository's Settings, under Mirror Settings, add the GitHub URL and credentials.
4. Tick "Sync when new commits are pushed". The periodic sync can be turned off.
5. Optionally set a branch filter (comma-separated names, globs allowed, for example `main, release/*`) to push only some branches.

Instance-wide defaults: the periodic interval defaults to 8 hours and cannot go below 10 minutes unless `MIN_INTERVAL` is changed ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)).

For many repositories, the API has `POST /repos/{owner}/{repo}/push_mirrors` with the fields `remote_address`, `remote_username`, `remote_password`, `use_ssh`, `sync_on_commit`, `interval` and `branch_filter`, and `POST /repos/{owner}/{repo}/push_mirrors-sync` to trigger a sync ([API spec](https://codeberg.org/swagger.v1.json)). [gitmeout](https://github.com/guilycst/gitmeout) is a tool for bulk setup.

### 6.3 The GitHub side

- **Deploy keys** grant access to a single repository, are read-only unless write access is ticked, and are usually stored without a passphrase, so a compromised forge exposes them ([GitHub: deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)). The blast radius is one repository per key.
- **Personal access tokens** can be created with or without an expiry, and GitHub removes tokens that have not been used for a year ([GitHub: personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)). A token with an expiry silently stops the mirror when it lapses.
- **Rulesets and branch protection.** GitHub rulesets can block force pushes and deletions ([GitHub: rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)). Since a mirror push force-updates refs, a rule like that on the GitHub copy would reject rewritten branches. That is an inference from the two documented behaviours, not something tested here; it could be used on purpose to protect `main` on GitHub from a bad force push at home.

### 6.4 What a mirror does not cover

- **Mistakes.** A branch deleted or rewritten at home is deleted or rewritten on GitHub. The docs say so directly: "This will force push to the remote repository. This will overwrite any changes in the remote repository!" ([repo mirrors](https://forgejo.org/docs/latest/user/repo-mirror/)).
- **Forge data.** Issues, pull requests, webhooks, users and settings live in the forge's database. GitHub only receives git refs.
- **LFS over SSH.** Not mirrored ([repo mirrors](https://forgejo.org/docs/latest/user/repo-mirror/)).
- **The reverse direction.** A pull mirror (Forgejo copying from GitHub on a schedule) can only be set up when the repository is first created through a migration; an existing repository cannot be converted into one ([repo mirrors](https://forgejo.org/docs/latest/user/repo-mirror/)).

### 6.5 Other ways to get the same copy

| Method | How it works | Trade-off |
|---|---|---|
| Forge push mirror | The forge pushes after each push it receives | Simplest; credentials live in the forge |
| Second push URL on the client | `git remote set-url --add --push origin <github-url>` ([git-remote](https://git-scm.com/docs/git-remote)) so one `git push` goes to both | No server involvement, but every clone on every machine must be configured, and a push from an unconfigured clone skips GitHub |
| `post-receive` hook | A script on the server pushes to GitHub after refs update ([githooks](https://git-scm.com/docs/githooks)) | Works with bare git or gitolite; you own the script and its credentials |
| Scheduled job | A CronJob runs `git push --mirror` or pulls on a timer | Decoupled from the forge; copy lags by the interval |
| Other forges | GitLab push mirroring (Free tier), Gitea push mirrors, Gerrit's replication plugin, `fossil git export --autopush` | Same idea, different engine |

## 7. Backing up the forge

A GitHub mirror is an offsite copy of git refs. It is not a backup of the forge, and it faithfully copies deletions. A real backup covers everything the forge keeps.

**What Forgejo stores** ([backup docs](https://forgejo.org/docs/latest/admin/setup/backup/)):

- **Database:** users, issues, pull requests, settings. For SQLite it is the file at `[database].PATH`.
- **Repositories:** on disk, by default under the `data` directory.
- **Storage:** attachments, LFS objects, packages, avatars; local files or S3-compatible storage.
- **Queues:** pending background work.
- **`app.ini`,** including three things that cannot be regenerated:
  - `SECRET_KEY`: without it Forgejo cannot read encrypted values in its database, which breaks "webhook credentials, Forgejo Actions secrets, repository mirroring credentials, two-factor authentication configurations".
  - `JWT_SECRET`: losing it forces integrations to re-authenticate.
  - The built-in SSH server's host keys: losing them makes every client and CI system see a host key mismatch.
- **Indexers:** can be rebuilt; optional.

The key simplification: "With a SQLite database and a default configuration, backing up the data folder covers the requirements described in the Database, Repositories, Storage, Queues, and Indexer sections" ([backup docs](https://forgejo.org/docs/latest/admin/setup/backup/)). On Kubernetes that is the persistent volume plus the secret that holds the config.

**Consistency.** "It is strongly recommended to shut down Forgejo during a backup", because the database and the files on disk are separate systems and a copy taken while running can be inconsistent ([backup docs](https://forgejo.org/docs/latest/admin/setup/backup/)). For a single-user forge, a nightly job that scales the deployment to zero, snapshots or copies the volume and scales back up costs seconds of downtime.

**`forgejo dump`.** The CLI has a `dump` command that "compresses all related files and database into zip file" and supports other formats such as `tar.zst` ([command line](https://forgejo.org/docs/latest/admin/command-line/)). The current backup guide does not mention it and says Forgejo "doesn't provide or recommend any specific backup tool". Treat it as a convenience, and treat the volume copy with Forgejo stopped as the documented method.

**Restore** ([backup docs](https://forgejo.org/docs/latest/admin/setup/backup/)): restore the database, restore the data files, restore `app.ini`, start Forgejo. Then, from the admin cron page, regenerate the SSH `authorized_keys` file if SSH is used and rebuild the issue indexer if it was not backed up. A backup that has never been restored is unproven, so a test restore belongs in the plan.

**A second, independent copy of the code.** `git bundle` creates bundle files, which are used for "the offline transfer of Git objects without an active server" ([git-bundle](https://git-scm.com/docs/git-bundle)); a bundle of all refs is a single-file copy of a repository. A periodic bundle per repository protects against a bad force push in a way the mirror cannot, because old bundles keep old history.

## 8. Running Forgejo on the lab

### 8.1 The Helm chart

The chart is published as an OCI artifact:

```sh
helm install forgejo -f values.yaml oci://code.forgejo.org/forgejo-helm/forgejo
```

Facts from the [chart README](https://artifacthub.io/packages/helm/forgejo-helm/forgejo) (chart 17.3.4):

- **Chart versions are not Forgejo versions.** Chart v17 ships Forgejo v15 by default (`appVersion` 15.0.13). To run a different Forgejo version, set `image.tag`.
- **SQLite is the default database.** The upgrade notes warn that earlier chart majors changed the default database backend and that blindly upgrading could delete a Postgres instance, so read the Upgrading section before any chart major bump.
- **Single pod.** The README's single-pod configuration without external dependencies is just persistence enabled plus `REPO_INDEXER_ENABLED: true`.
- **Deployment strategy is `Recreate`.** The README says not to use `RollingUpdate`. Every upgrade is therefore a brief outage, which is fine for one node.
- **Persistence:** one `ReadWriteOnce` claim, 10Gi by default.
- **Rootless image by default,** which turns on Forgejo's built-in SSH server on port 2222.
- **Gateway API support:** `httpRoute.*` values create an HTTPRoute for the web UI, and `tcpRoute.*` values create a TCPRoute for SSH. This matters for Envoy Gateway. The README notes that a classic Ingress cannot forward SSH.
- **Session, cache and queue** fall back to in-memory session and cache and an on-disk queue. The README calls these "not recommended for production use" because one pod does all the work in its own memory, while also offering the single-pod configuration above. For a personal instance this is the expected trade.
- `INSTALL_LOCK` is always true, so there is no web installer; the admin user comes from chart values.

### 8.2 Database, cache and memory

- **SQLite or PostgreSQL.** Forgejo's own advice: for "low to moderate activity" use SQLite, which "doesn't require maintenance and exists as just one to three files on disk"; for high activity use MySQL or PostgreSQL. Moving an existing instance to another database later "is not a trivial task" ([recommendations](https://forgejo.org/docs/latest/admin/setup/recommendations/)). SQLite runs in WAL mode by default, which allows reads during writes ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)). Supported servers are PostgreSQL 14 or newer and MySQL 8.4 or newer ([database preparation](https://forgejo.org/docs/latest/admin/installation/database-preparation/)).
- **Cache.** For a quiet instance the docs recommend `[cache].ADAPTER = twoqueue` with `HOST = {"size":100, "recent_ratio":0.25, "ghost_ratio":0.5}`, because the default keeps up to 50,000 items for 16 hours, which "is not memory efficient" for a small instance ([recommendations](https://forgejo.org/docs/latest/admin/setup/recommendations/)). This is the one documented memory-tuning knob that fits the "keep it light" preference.

### 8.3 Reaching it: HTTPS and SSH

- **HTTPS** goes through Envoy Gateway and the Cloudflare tunnel like any other web service. Cloning over HTTPS with a Forgejo access token needs nothing special on the client.
- **SSH** is the awkward one. A tunnel hostname carries HTTP; for SSH each client either joins the WARP private network or uses `cloudflared` as a proxy with an SSH config entry like `ProxyCommand /usr/local/bin/cloudflared access ssh --hostname %h` ([Cloudflare docs](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/)).
- For public read-only access, anonymous HTTPS clone is all that is needed. SSH only matters for the people who push.

### 8.4 Upgrades

From the [upgrade guide](https://forgejo.org/docs/latest/admin/upgrade/):

- Staying on the LTS means patch releases only until July 2027, then one jump to v19. Staying on stable means a major upgrade every quarter, each supported for three months plus two weeks of overlap.
- A full backup is "a requirement" before moving to a new major and a good precaution for patch releases. A restore is easy right after an upgrade and stops being an option once new data has been written.
- Before upgrading, run `forgejo manager flush-queues`, because queued data is not guaranteed to be compatible between versions.
- Upgrade straight to the latest release by replacing the image; migrations run automatically. Check the version-specific notes first.
- Afterwards run `forgejo doctor check --all` and walk through a checklist in the web UI.
- Security releases are announced ahead of time in the [security-announcements repository](https://forgejo.org/releases/), which can be watched or followed by RSS.

## 9. Wiring a self-built CI

A CI needs two things from a forge: a way to learn that something changed, and a way to report the result. The second is nearly the same everywhere. The first has several options, and which one this lab uses is not decided.

### 9.1 Ways to trigger the CI

| Option | How it works | Pros | Cons |
|---|---|---|---|
| Webhook | The forge sends an HTTP POST with a JSON payload on each event | Immediate; rich payload; standard everywhere | Needs a reachable, always-on receiver; needs signature checking; a missed delivery is a missed build unless you reconcile |
| Polling | The CI asks on a timer (`git ls-remote`, or the forge API) what the latest commits are | No inbound connection to the CI; survives receiver downtime; trivially simple | Delay up to the poll interval; wasted requests; no pull-request context unless the API is polled too |
| Server-side git hook | A `post-receive` script on the forge host starts the build | No network hop; works with bare git or gitolite | In Forgejo custom git hooks are off by default because they run arbitrary code on the host; ties the CI to the forge's filesystem |
| Actions runner protocol | The CI registers as a runner and fetches jobs from the forge | Reuses the forge's UI for logs, reruns and secrets | You implement a protocol that can change between Forgejo releases, and jobs must be described as Actions workflows |
| Queue in between | A tiny receiver accepts the webhook and drops it on a queue | Decouples receiving from building; replayable | One more moving part |
| Off-the-shelf CI | For example Woodpecker, which has built-in Forgejo support ([Woodpecker docs](https://woodpecker-ci.org/docs/administration/configuration/forges/forgejo)) | Nothing to build | Not the goal here; listed for comparison |

A common robust shape is webhook for speed plus a slow poll as a safety net, so a lost delivery only delays a build.

### 9.2 Webhooks in Forgejo

From the [webhook docs](https://forgejo.org/docs/latest/user/webhooks/) and the [config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/):

- **Scope:** per repository, per organization, or instance-wide (including default webhooks added to every new repository).
- **Types:** raw JSON or form payloads in Forgejo, Gitea or Gogs format, plus ready-made integrations (Matrix, Slack, Discord, Telegram and others, and SourceHut Builds).
- **Headers:** each delivery carries an event name and a unique delivery id, repeated under four prefixes: `X-Forgejo-Event`, `X-GitHub-Event`, `X-Gitea-Event`, `X-Gogs-Event` (and the matching `-Delivery` headers). A receiver written for GitHub's header names can read the event type unchanged.
- **Signature:** when a secret is set, the docs' example verifies `X-Forgejo-Signature` against an HMAC-SHA256 of the raw request body, hex-encoded. Verify against the raw bytes before parsing JSON.
- **Authorization header:** a webhook can also send a fixed `Authorization` header, stored encrypted in the database.
- **Push payload:** `ref`, `before`, `after`, a `commits` array, `repository`, `pusher` and `sender`. Only the most recent 15 commits are included by default (`PAYLOAD_COMMIT_LIMIT`), so use `before` and `after` to work out the full range.
- **Timeout:** deliveries time out after 5 seconds by default (`DELIVER_TIMEOUT`). A receiver should acknowledge immediately and build asynchronously.
- **Allowed targets:** `[webhook].ALLOWED_HOST_LIST` defaults to `external`, meaning only public addresses. A CI receiver inside the cluster or on a private address is blocked until this is changed, for example to `private` (which covers RFC 1918 ranges and 100.64.0.0/10) or to a specific host or CIDR. This is the gotcha most likely to bite an in-cluster receiver.
- **Debugging:** the webhook settings page has a Test Delivery button and a list of recent deliveries.
- **Forgejo 17:** action run webhook events are deprecated in favour of workflow run events ([v17 announcement](https://forgejo.org/2026-10-release-v17-0/)), which only matters if Forgejo Actions is in use.

### 9.3 Reporting results: the commit status API

A commit status is a small record attached to a commit: a state, a name (the *context*), a description and a link. Forges show it as a tick or cross next to the commit and on pull requests.

| Forge | Endpoint | States |
|---|---|---|
| Forgejo | `POST /api/v1/repos/{owner}/{repo}/statuses/{sha}` with `state`, `context`, `description`, `target_url` | `pending`, `success`, `error`, `failure`, `warning`, `skipped` ([API spec](https://codeberg.org/swagger.v1.json)) |
| GitHub | Commit statuses REST API | `error`, `failure`, `pending`, `success`; at most 1000 statuses per commit and context ([GitHub docs](https://docs.github.com/en/rest/commits/statuses)) |
| GitLab | Commits API, pipeline status | `pending`, `running`, `success`, `failed`, `canceled`, `skipped` ([GitLab docs](https://docs.gitlab.com/api/commits/)) |

A CI that sticks to `pending`, `success`, `error` and `failure` can report to Forgejo and GitHub with the same vocabulary, which is useful if the GitHub copy should show results too.

**Making it a gate.** Forgejo's branch protection API has `enable_status_check` and `status_check_contexts` ([API spec](https://codeberg.org/swagger.v1.json)): a protected branch can require named contexts to pass before a pull request merges. The CI's context name becomes part of the repository's merge policy.

### 9.4 The Actions runner route

Forgejo Actions is optional. The Forgejo Runner is "a program that fetches workflows to run from a Forgejo instance and executes them" and "is installed and configured separately from Forgejo" ([Actions admin guide](https://forgejo.org/docs/latest/admin/actions/)). The API exposes runner registration tokens, runner lists and pending jobs at instance, organization, user and repository level ([API spec](https://codeberg.org/swagger.v1.json)). Forgejo v15 added OpenID Connect tokens for workflows and ephemeral runners that take one job and exit ([v15 announcement](https://forgejo.org/2026-04-release-v15-0)).

A self-built CI could present itself as a runner. It gets Forgejo's UI for logs and reruns for free, at the price of building against a protocol that moves with Forgejo releases instead of a stable REST API.

### 9.5 If the forge were not Forgejo

- **Gitea:** the same model (webhooks, commit statuses, Actions runners), since Forgejo forked from it ([Gitea webhooks](https://docs.gitea.com/usage/webhooks)).
- **GitLab:** webhooks historically sent a shared secret in a header; since GitLab 19.0 new webhooks use a signing token that computes an HMAC-SHA256 signature over the payload ([GitLab webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)).
- **gitolite or bare git:** only the `post-receive` hook and polling are available.
- **Fossil, Pijul:** no forge-style API; triggering is whatever script you attach.

## 10. Decision guide and recommendation

### 10.1 Options against this lab's needs

| Option | Resource use | GitHub copy | Public read, controlled write | Ways to trigger CI | Longevity and governance | Fit |
|---|---|---|---|---|---|---|
| Forgejo (LTS) | Light | Built-in push mirror | Anonymous view, closed registration, per-repo visibility, branch protection | Webhooks, API polling, runner protocol | Non-profit, GPL, yearly LTS | Strongest overall |
| Gitea | Light | Built-in push mirror | Same model | Same model | Company-led, frequent upgrades | Strong runner-up |
| gitolite + cgit | Minimal | Your own hook | Read-only viewer by design, SSH keys for writes | Git hooks, polling | Mature, little to break | Good if no pull requests or issues are wanted |
| GitLab CE | Heavy (2 to 3 GB tuned floor, 8 GB comfortable, 16 GB baseline) | Built-in push mirror | Yes | Webhooks, API, its own CI | Strong | Works, but costs the most for unused features |
| OneDev | Medium (JVM, about 2 GB) | Not verified | Yes | Webhooks, its own CI | Small team | Only if the self-built CI plan is dropped |
| Gerrit | Medium (JVM) | Replication plugin | Yes | Events and plugins | Mature | For learning review-first workflows |
| Gogs | Light | Mirrors listed | Yes | Webhooks, git hooks | Slow release pace | Only for very small hardware |
| Soft Serve | Light | Pull only | SSH only | Push webhooks | Sunset | No |
| Fossil (instead of git) | Minimal | One-way export, code only | Built-in roles | Scripts | Mature | Side projects |
| Pijul or Darcs | Minimal | None | DIY | DIY | Beta or niche | Learning only |
| jj on top of any git forge | Client only | Unaffected | Unaffected | Unaffected | Pre-1.0 | The low-risk way to explore beyond git |

Rules of thumb:

- If the GitHub copy must keep working, stay git-compatible on disk (git, jj, Sapling).
- If you want a whole project in one file with its docs and tickets, try Fossil on a side project.
- If you want to understand merging at a deeper level, play with Pijul in a scratch repository.
- If you want the smallest possible public code browser and no collaboration features, gitolite plus cgit does that with almost nothing running.

### 10.2 Recommendation (a proposal, not yet a decision)

**Run Forgejo on the v15 LTS line on `msi` as the primary forge, push-mirror every repository to GitHub, and use Jujutsu on the laptop as the "beyond git" experiment.**

Why this combination:

- Forgejo covers every need in section 1 with one small service: public read with closed registration, a built-in push mirror, and more than one clean way to drive a self-built CI, so the trigger decision can stay open.
- The LTS line gives security fixes until 15 July 2027 without quarterly major upgrades, and the Helm chart already defaults to it.
- jj changes the daily workflow without touching the server or the GitHub copy, so it can be tried and dropped at no cost.
- Fossil and Pijul are worth exploring on side projects; neither can keep a proper GitHub copy.

What would change the recommendation:

- If pull requests, issues and an API turn out not to matter, gitolite plus cgit is simpler and lighter.
- If the self-built CI is abandoned, OneDev or GitLab become more attractive because their CI is the reason to run them.
- If Gitea's ecosystem (plugins, editor extensions) matters more than governance, Gitea is nearly interchangeable today but drifts further from Forgejo every release.

### 10.3 Rollout sketch if the proposal is accepted

1. Deploy Forgejo with the Helm chart on `msi`, SQLite, persistence on, image pinned to the LTS tag so upgrades are a choice.
2. Expose the web UI through Envoy Gateway (`httpRoute`) at a hostname such as `git.lab.sanskararora.in`. Decide separately how pushers reach SSH (WARP, or `cloudflared` as a proxy, or HTTPS tokens only).
3. Lock it down: `DISABLE_REGISTRATION = true`, `DEFAULT_PRIVATE = private`, create the admin user and an organization, add collaborators by hand.
4. Decide the public-read policy: which repositories are public, and what stands in front of them against crawlers.
5. Bring repositories home with the GitHub migration (not a pull mirror) for repositories you own, then add a push mirror back to the same GitHub repository. The histories match, so the first sync is a no-op.
6. Keep the `lab` repository GitHub-first as the bootstrap source, pull-mirrored into Forgejo for browsing.
7. Back up: a scheduled stop, volume copy and restart, with the copy stored off `msi`, plus a test restore.
8. Build the CI trigger once that design is settled (section 9.1), and report results through commit statuses.
9. Try jj colocated on one repository for a couple of weeks, then decide whether to keep it.

## 11. Risks and gotchas

- **One node, one disk.** With `dell` leaving, the forge is down whenever `msi` is down. The GitHub copy keeps code readable and cloneable meanwhile; issues and pull requests are not copied.
- **Remote reach depends on the Pi gateway.** If `gw` loses Wi-Fi, the tunnel and WARP routes drop, as in the 9 December outage. LAN access still works.
- **The mirror copies mistakes.** Push mirrors force-push, so a bad force push at home rewrites GitHub too ([repo mirrors](https://forgejo.org/docs/latest/user/repo-mirror/)). Only backups, bundles or a protective rule on the GitHub side guard against that.
- **Credentials age.** A GitHub token with an expiry stops the mirror when it lapses, and unused tokens are removed after a year ([GitHub docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)). Deploy keys do not expire but sit unencrypted on the forge.
- **`SECRET_KEY` loss.** Restoring the database without the original `SECRET_KEY` breaks mirror credentials, webhook secrets and two-factor settings ([backup docs](https://forgejo.org/docs/latest/admin/setup/backup/)). Back up the config with the data.
- **Webhooks to private addresses are blocked by default.** `ALLOWED_HOST_LIST = external` rejects in-cluster and LAN targets until changed ([config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)).
- **Chart majors can change defaults.** The Helm chart's upgrade notes warn about a past change of the default database backend that could delete a Postgres instance on a blind upgrade ([chart README](https://artifacthub.io/packages/helm/forgejo-helm/forgejo)).
- **Public means crawled.** An open forge attracts scrapers; plan for it before publishing (section 5).
- **SSH through Cloudflare.** Git over SSH needs WARP or `cloudflared` on every client. HTTPS with a token is the low-friction default.
- **jj and LFS.** jj does not support Git LFS, hooks or submodules yet ([Git compatibility](https://docs.jj-vcs.dev/latest/git-compatibility/)).
- **Project risk is real.** Soft Serve went from a common homelab pick to archived in 2026. A forge with a non-profit steward and import and export paths limits the damage if a project stalls.
- **Every server is something to patch.** Mercurial's 7.2.6 release fixed a critical flaw ([downloads](https://www.mercurial-scm.org/downloads)); Gogs had two security fixes in 2026. A side-project server still needs updates.

## 12. Open questions

These are undecided and belong to the forge design phase:

- Which repositories are public, and is anonymous access limited to browsing and cloning, or does it include the API?
- What stands in front of the public instance against crawlers: Cloudflare controls only, or a proof-of-work gate such as Anubis?
- How do people with write access authenticate and reach the forge: HTTPS tokens only, or SSH over WARP or `cloudflared`?
- How is the CI triggered: webhook, polling, both, or the runner protocol?
- Should results also be reported to the GitHub copy as commit statuses?
- Should the GitHub copies carry a rule that blocks force pushes on `main`, accepting that a deliberate rewrite at home then needs manual action on GitHub?
- LTS or stable line for Forgejo?
- Where do the backups go, how often, and how is a restore tested?
- Does the `lab` repository stay GitHub-first, or mirror both ways?

## 13. Sources

Forgejo

- [Releases](https://forgejo.org/releases/), [release schedule](https://forgejo.org/docs/latest/admin/release-schedule/), [v15.0 announcement](https://forgejo.org/2026-04-release-v15-0), [v17.0 announcement](https://forgejo.org/2026-10-release-v17-0/)
- [Repository mirrors](https://forgejo.org/docs/latest/user/repo-mirror/), [webhooks](https://forgejo.org/docs/latest/user/webhooks/), [branch and tag protection](https://forgejo.org/docs/latest/user/protection/), [repository permissions](https://forgejo.org/docs/latest/user/repo-permissions/)
- [Config cheat sheet](https://forgejo.org/docs/latest/admin/config-cheat-sheet/), [recommended settings](https://forgejo.org/docs/latest/admin/setup/recommendations/), [database preparation](https://forgejo.org/docs/latest/admin/installation/database-preparation/)
- [Backups and restoration](https://forgejo.org/docs/latest/admin/setup/backup/), [upgrade guide](https://forgejo.org/docs/latest/admin/upgrade/), [command-line interface](https://forgejo.org/docs/latest/admin/command-line/)
- [Forgejo Actions administrator guide](https://forgejo.org/docs/latest/admin/actions/)
- [API specification as served by Codeberg](https://codeberg.org/swagger.v1.json)
- [Helm chart on Artifact Hub](https://artifacthub.io/packages/helm/forgejo-helm/forgejo)
- [Comparison with Gitea](https://forgejo.org/compare-to-gitea/), [hard fork announcement](https://forgejo.org/2024-02-forking-forward/), [LWN on v15 LTS](https://lwn.net/Articles/1068001/), [LWN: Forgejo becomes a hard fork](https://lwn.net/SubscriberLink/963095/85db4f864c060d22/)
- [Forgejo 17.0 summary, AlternativeTo](https://alternativeto.net/news/2026/10/forgejo-17-0-adds-workflow-webhooks-and-job-summaries/), [Forgejo 15, Linux Today](https://www.linuxtoday.com/blog/forgejo-15-0-dev-platform-released-with-oidc-and-ephemeral-runners/), [commit status source mirror](https://git.fb1.uni-bremen.de/davrot/forgejo_backup/commits/branch/forgejo/services/actions/commit_status.go)

Other forges

- Gitea: [28.0.0 release post](https://blog.gitea.com/release-of-28.0.0/), [releases](https://github.com/go-gitea/gitea/releases), [webhooks](https://docs.gitea.com/usage/webhooks), [Gitea 1.27, Linuxiac](https://linuxiac.com/gitea-1-27-released-with-actions-improvements-and-45-cve-fixes/), [Gitea 1.25 end of life](https://endoflife.ai/gitea/1.25), [resource estimates, DEV](https://dev.to/royce_fabbd83cb268312e928/gitea-vs-forgejo-vs-gitlab-self-hosted-2026-2pc9)
- GitLab: [installation requirements](https://docs.gitlab.com/install/requirements/), [memory-constrained environments](https://docs.gitlab.com/omnibus/settings/memory_constrained_envs/), [repository mirroring](https://docs.gitlab.com/user/project/repository/mirror/), [webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/), [commits API](https://docs.gitlab.com/api/commits/)
- Gogs: [repository and README](https://github.com/gogs/gogs), [releases](https://github.com/gogs/gogs/releases), [Gogs on Cloudron](https://www.cloudron.io/store/gogs.html), [2026 advisories](https://vulners.com/search/tags/RequireSigninView%20disabled)
- Gerrit: [how Gerrit works](https://gerrit-review.googlesource.com/Documentation/intro-how-gerrit-works.html), [installation](https://gerrit-review.googlesource.com/Documentation/install.html), [releases](https://www.gerritcodereview.com/releases-readme.html), [replication plugin](https://gerrit.googlesource.com/plugins/replication/+/refs/heads/master/src/main/resources/Documentation/about.md)
- gitolite: [overview](https://gitolite.com/gitolite/overview.html), [mirroring](https://gitolite.com/gitolite/mirroring.html); [cgit](https://git.zx2c4.com/cgit/about/); [gitweb](https://git-scm.com/docs/gitweb)
- [GitBucket](https://github.com/gitbucket/gitbucket), [Kallithea](https://kallithea-scm.org/), [Heptapod](https://heptapod.net/)
- [Soft Serve repository (sunset notice)](https://github.com/charmbracelet/soft-serve), [Codeberg fork](https://codeberg.org/stepbrobd/soft-serve)
- OneDev ([1](https://github.com/QcoderWho/onedev), [2](https://github.com/ezc/onedev)), SourceHut ([git.sr.ht](https://man.sr.ht/git.sr.ht/installation.md), [builds.sr.ht](https://man.sr.ht/builds.sr.ht/installation.md)), [Radicle 1.0.0](https://radicle.xyz/2024/09/10/radicle-1.0.0), [Tangled docs](https://tangled.org/tjh.dev/test/blob/HEAD/docs/DOCS.md), [Tangled on HN](https://news.ycombinator.com/item?id=50305573)
- [Radicle protocol guide](https://radicle.xyz/guides/protocol)

Version control systems

- Git: Pro Git on [objects](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects), [references](https://git-scm.com/book/en/v2/Git-Internals-Git-References), [packfiles](https://git-scm.com/book/en/v2/Git-Internals-Packfiles); [githooks](https://git-scm.com/docs/githooks), [git-push](https://git-scm.com/docs/git-push), [git-remote](https://git-scm.com/docs/git-remote), [git-bundle](https://git-scm.com/docs/git-bundle)
- Jujutsu: [README](https://github.com/jj-vcs/jj), [releases](https://github.com/jj-vcs/jj/releases), [working copy](https://docs.jj-vcs.dev/latest/working-copy/), [operation log](https://docs.jj-vcs.dev/latest/operation-log/), [conflicts](https://docs.jj-vcs.dev/latest/conflicts/), [Git compatibility](https://docs.jj-vcs.dev/latest/git-compatibility/), [Git comparison](https://docs.jj-vcs.dev/latest/git-comparison/), [tutorial](https://docs.jj-vcs.dev/latest/tutorial/)
- Sapling: [introduction](https://sapling-scm.com/docs/introduction/), [README](https://raw.githubusercontent.com/facebook/sapling/main/README.md)
- Fossil: [Fossil vs Git](https://fossil-scm.org/home/doc/trunk/www/fossil-v-git.wiki), [technical overview](https://fossil-scm.org/home/doc/trunk/www/tech_overview.wiki), [server docs](https://fossil-scm.org/home/doc/trunk/www/server/), [mirroring to GitHub](https://fossil-scm.org/home/doc/trunk/www/mirrortogithub.md), [mirror limitations](https://fossil-scm.org/home/doc/trunk/www/mirrorlimitations.md), [change log](https://fossil-scm.org/home/doc/trunk/www/changes.wiki)
- Mercurial: [downloads](https://www.mercurial-scm.org/downloads), [Revlog](https://wiki.mercurial-scm.org/Revlog), [Phases](https://wiki.mercurial-scm.org/Phases), [7.2 release notes](https://mercurial-scm.org/relnotes/7.2.html), [7.2.6 advisory](https://www.openwall.com/lists/oss-security/2026/12/03/15)
- Pijul: [pijul.org](https://pijul.org/), [Why Pijul](https://pijul.org/manual/why_pijul), [theory](https://pijul.org/manual/theory.html), [crates.io](https://crates.io/crates/pijul), [Pijul Nest on Cloudron](https://forum.cloudron.io/topic/15785/pijul-nest-community-package-now-available)
- Darcs: [darcs.net](https://darcs.net/), [Hackage](https://hackage.haskell.org/package/darcs)
- Subversion: [home](https://subversion.apache.org/), [features](https://subversion.apache.org/features.html)
- Game of Trees: [home](https://gameoftrees.org/), [goals](https://gameoftrees.org/goals.html); [Breezy](https://www.breezy-vcs.org/)
- Large files: [Git LFS](https://git-lfs.com/), [git-annex](https://git-annex.branchable.com/)

GitHub, Cloudflare and others

- GitHub: [deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys), [personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), [commit statuses API](https://docs.github.com/en/rest/commits/statuses), [rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)
- [Cloudflare: SSH through cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/)
- [Anubis README](https://github.com/TecharoHQ/anubis)
- [Woodpecker: Forgejo forge](https://woodpecker-ci.org/docs/administration/configuration/forges/forgejo)
- [gitmeout](https://github.com/guilycst/gitmeout)
