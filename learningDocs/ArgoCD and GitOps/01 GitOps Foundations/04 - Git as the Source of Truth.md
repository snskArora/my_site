#argocd #gitops #supply-chain #repo-layout

# Git as the source of truth

> [!abstract] What you will learn
> - What "source of truth" has to mean for GitOps to work, and which of the OpenGitOps state-store requirements Git meets on its own and which you must configure.
> - Git's data model in the amount you need: immutable objects named by hash, and movable references (branches, lightweight and annotated tags, `HEAD`).
> - Every form `targetRevision` can take in Argo CD (branch, tag, semver constraint with optional `tagPrefix`, commit SHA, `HEAD`, fully qualified ref) and how mutable each one is.
> - How branch protection, review and limited write access turn "who can push" into your real deployment control, and what force-pushes and moved tags do to Argo CD's history and rollback.
> - How Argo CD's source integrity policies verify GnuPG signatures on commits and tags (`head`, `strict` and seal commits), and what a signature does and does not prove.
> - Where immutability leaks out of Git (remote bases, chart dependencies, mutable image tags), what does not belong in Git, and what happens when Git is unreachable.
> - Where all of this lives in the Argo CD source at v3.6.3: revision resolution in `util/git`, the repo-server's checkout path, and `util/sourceintegrity`.

## The problem

Asha's team tracks `main` of `platform/guestbook-config` with automated sync. One Friday a teammate rebases `main` locally to tidy the history and runs `git push --force`. Nothing looks wrong: the files are the same. On Monday `argocd app history guestbook-prod` lists SHAs that no longer exist on any branch, and a rollback to "last Thursday" fails because the repo-server cannot find that commit in a fresh clone. Two weeks later a contractor whose laptop was compromised pushes a one-line change to `main` that adds a sidecar to the Deployment. It is a normal commit by a normal account, Argo CD deploys it within three minutes, and nobody reviewed it because the branch had no review rule.

Both incidents come from the same assumption: that putting manifests in Git makes Git the source of truth. Git provides the raw materials (content-addressed history, cheap branching, a log of who changed what), but the guarantees GitOps needs come from how the repository is configured and how the agent reads it. [[01 - What GitOps Is]] stated the principle; this chapter makes it concrete: what Argo CD actually reads from Git, which parts of that are immutable, and which controls turn "it is in Git" into "it is the reviewed, attributable truth".

## What "source of truth" has to mean

The OpenGitOps glossary (v1.0.0) defines the state store as "A system for storing immutable versions of desired state declarations. This state store should provide access control and auditing on the changes to the Desired State." It names Git as "the canonical example" and adds that "these state stores must be properly configured and precautions must be taken to comply with requirements set out in the GitOps Principles."

Split that into the properties a reader of the store relies on:

| Property | Git gives it by itself? | What you add |
|---|---|---|
| Immutable versions | Yes, for objects: a commit ID names one exact tree and its whole ancestry | Nothing for SHAs; protection for the refs that point at them |
| Complete version history | Only as long as nobody rewrites the branch | Block force-pushes and deletion on tracked branches and tags |
| Access control | No: plain Git has no permission model; the server adds it | Server-side permissions, branch protection, required reviews |
| Auditing | Partly: commits record an author and committer, but those are free-text fields anyone can set | Server audit logs, pull-request records, commit signatures |
| A single answer to "what should be running" | No: a branch name is a pointer that moves | The agent resolves the pointer to a SHA and records it |

The last row is the one Argo CD handles for you. The other rows are your job, and Argo CD will faithfully deploy whatever your configuration lets through.

## Git's data model in five minutes

Git "is a content-addressable filesystem" ([Pro Git, Git Objects](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects)): every object is stored under a SHA-1 hash of its content. There are four object types. A *blob* holds file content, a *tree* lists the blobs and sub-trees of a directory, a *commit* points to one tree plus its parent commits, author, committer and message, and a *tag object* points (usually) to a commit with a tagger, date and message. Because a commit names its tree and parents by hash, a commit ID pins the entire snapshot and the entire history behind it. Change one byte anywhere and every hash above it changes.

On top of the objects sit *references*. Pro Git ([Git References](https://git-scm.com/book/en/v2/Git-Internals-Git-References)) describes a branch as "a simple pointer or reference to the head of a line of work": a file under `refs/heads/` containing a SHA. Tags live under `refs/tags/`. A lightweight tag is just such a pointer; an annotated tag is a pointer to a tag object, which in turn points to the commit, and that tag object can carry its own signature. `HEAD` is usually "a symbolic reference to the branch you're currently on": a pointer to another pointer.

```mermaid
flowchart LR
    HEAD["HEAD<br/>symbolic ref"] --> MAIN["refs/heads/main"]
    MAIN --> C3["commit c3"]
    TAGL["refs/tags/v1.4.2<br/>lightweight"] --> C2["commit c2"]
    TAGA["refs/tags/v1.4.3<br/>annotated"] --> TO["tag object<br/>tagger, message, signature"]
    TO --> C3
    C3 --> C2 --> C1["commit c1"]
    C3 --> T3["tree"]
    T3 --> B1["blob deployment.yaml"]
```

The split is the whole story for GitOps. Objects are immutable: nothing can change what `c3` contains. References are mutable: `main` moves on every merge, can be moved backwards with a force-push, and even a tag (which Pro Git calls "a reference that never moves") can be deleted and recreated on another commit with `git tag -f` and a forced push. The Argo CD docs rely on exactly that: to redeploy a tag-tracking app, "the user uses Git to change the meaning of a tag by retagging it to a different commit SHA" (`docs/user-guide/tracking_strategies.md` at v3.6.3).

Two more details matter later. Git signs commits and annotated tags with GnuPG (GNU Privacy Guard, an OpenPGP implementation) or other signing formats; the signature covers the object, so a valid signature on `c3` vouches for its tree and its parent IDs. And Argo CD treats a string as a full commit SHA only if it is exactly 40 hexadecimal characters (`commitSHARegex` in `util/git/git.go`), the length of a SHA-1 object name.

## What Argo CD tracks: the forms of targetRevision

An Application's `spec.source.targetRevision` names what to deploy. For Git sources, the docs list the strategies in `tracking_strategies.md`; the code that interprets them is `lsRemote` in `util/git/client.go`.

| `targetRevision` | Example | Resolves to | Who can change what is deployed |
|---|---|---|---|
| Branch | `main` | The commit at the tip of the branch, re-resolved on refresh | Anyone who can push or merge to the branch |
| Fully qualified branch | `refs/heads/main` | Same, without ambiguity | Same |
| `HEAD` or empty | `HEAD` | The commit the remote's `HEAD` points to (usually the default branch) | Anyone who can push to the default branch, or change which branch is default |
| Tag | `v1.4.3` | The commit the tag points to (annotated tags are peeled to their commit) | Anyone who can create, delete or force-move tags |
| Semver constraint | `1.4.*`, `>=1.4.0 <2.0.0` | The highest tag that satisfies the constraint | Anyone who can create a tag that matches |
| Semver constraint with `tagPrefix` | `targetRevision: v1.*`, `tagPrefix: guestbook/prod/` | The highest matching tag among tags starting with the prefix | Anyone who can create a tag under that prefix |
| Full commit SHA | `3f9c...` (40 hex) | Itself, without contacting the server | Only someone who can edit the Application |
| Truncated SHA | `3f9c2ab` (7 or more hex) | Itself, if no ref of that name exists | Same, but see the warning below |
| Other refs | `refs/pull/123/head` | Whatever the server advertises under that name | Whoever can update that ref (for pull requests, the PR author) |

Read the right-hand column as a security table: it says who, in practice, can deploy. Pinning a SHA moves the deploy decision from the Git repository to whoever controls the Application object, which is why pinned production apps are usually managed from a separate, more tightly controlled repository ([[06 - Environments and Promotion Models]]).

Semver constraints are matched only against tags: "Semver constraints ... are **only matched against tags**, never branches" (`tracking_strategies.md`). Pre-release tags are ignored unless the constraint itself has a `-0` suffix, a rule inherited from the Masterminds semver library Argo CD uses. `tagPrefix` (a field on `ApplicationSource`) filters tags by prefix, strips the prefix before semver comparison and adds it back to the result, so one repository can carry independent version streams such as `guestbook/v1.4.3` and `billing/v2.0.1`. With a `tagPrefix`, `targetRevision` must be a semver constraint or an exact version; anything else is an error (`MaxVersion` in `util/versions/tags.go`).

> [!warning] Ambiguous names resolve unpredictably
> If a branch and a tag share a name, the docs warn that Argo CD "may resolve it to either commit A or commit B", which can cause "constant reconciliation". `lsRemote` returns the first ref whose short name matches while it walks the advertised refs, so the result depends on that order. Use `refs/heads/<name>` or `refs/tags/<name>`, and do not reuse names across branches and tags. The high-availability guide also recommends fully qualified refs for large monorepos; at v3.6.3 `lsRemote` still walks the full ref list either way, so the clear gain is correctness.

> [!warning] Truncated SHAs are a fallback, not a feature to lean on
> `lsRemote` treats a 7-or-more-character hex string as a commit SHA only after no ref of that name matched (`IsTruncatedCommitSHA`). A branch named `deadbeef` would win. Use full 40-character SHAs when you pin.

## Immutability in practice: protecting the refs

Argo CD resolves the ref to a SHA on every refresh and then works only with the SHA: it keys its manifest cache by it, checks it out, records it in `status.sync.revision`, writes it into the sync operation and appends it to `status.history` after a successful full sync ([[01 - What GitOps Is]], Under the hood). So what Argo CD *deployed* is always tied to an immutable object. What is not immutable is the answer to "what *should* be deployed next", because that is a ref, and the history that gives a SHA meaning, because that is reachable only through refs.

That is why the state store must be "properly configured". On a hosted Git server the configuration is branch protection. GitHub's documentation describes the defaults: "each branch protection rule disables force pushes to the matching branches and prevents the matching branches from being deleted", with optional settings such as "Require pull request reviews before merging", "Require status checks before merging", "Require signed commits" and "Require linear history". It also spells out what a force-push can do: it "can also be used to delete branches or point a branch to commits that were not approved in a pull request" ([About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches), source read 2026-11-30). GitLab, Gitea, Bitbucket and other servers have equivalents with different names.

Three details are easy to miss:

- **Admins often bypass by default.** The same GitHub page says "By default, the restrictions of a branch protection rule don't apply to people with admin permissions to the repository" unless you opt in. A rule that admins can bypass is a rule the most powerful accounts can bypass.
- **Tags need their own protection.** Branch rules do not cover `refs/tags/`. If production tracks a tag or a semver range, whoever can push tags can deploy to production. Use the server's tag protection or rulesets.
- **Every tracked ref counts.** If a preview Application tracks `refs/pull/*/head` or a feature branch, the protection on `main` is irrelevant to what that Application deploys.

> [!question] Verify against current documentation
> Branch and tag protection features differ between Git servers and change between versions (GitHub rulesets, GitLab protected tags, Gitea branch protection). Check your server's documentation for whether tag protection, signature requirements and admin enforcement are available on your plan.

What a force-push does to Argo CD, concretely:

| Event | Effect in Argo CD |
|---|---|
| `main` is force-pushed to a rewritten history | Next refresh resolves `main` to the new SHA. If the rendered manifests differ, the app goes `OutOfSync` and automated sync applies them. Old SHAs in `status.history` are no longer reachable from any branch |
| Rollback to a history entry whose SHA is unreachable | Works only if the repo-server's clone still has the object or the server still serves the commit by SHA; a fresh repo-server fails to check it out |
| A tag is deleted and recreated on another commit | A tag-tracking app silently moves to the new commit at the next resolution; nothing in Git's history records the move |
| A tracked branch is deleted | Revision resolution fails ("unable to resolve ... to a commit SHA"), the app gets a `ComparisonError` condition and keeps running what it last deployed |

## Who can change the desired state

In a pull-based setup, write access to a tracked ref *is* deploy access ([[03 - Push vs Pull Delivery]]). Treat it accordingly:

- **Separate config from code.** The Argo CD best-practices page recommends a separate configuration repository, among other reasons for "Separation of access. The developers who are developing the application, may not necessarily be the same people who can/should push to production environments" (`docs/user-guide/best_practices.md`). [[05 - Repository Layouts]] covers the layouts.
- **Review before merge, not after deploy.** With automated sync, the merge is the deploy. Required reviews and status checks on the tracked branch are the approval gate.
- **Give automation narrow write access.** CI or an image updater that bumps tags needs a credential that can push to one repository, ideally only to a branch that then goes through review.
- **Keep Applications and projects in Git too.** Whoever can edit an Application can change its `repoURL`, `path` or `targetRevision` and deploy something else entirely. Applications created by hand bypass every Git control ([[02 - App of Apps and Cluster Bootstrapping]]).

## Proving who wrote it: signatures and source integrity

Author and committer fields in a commit are just text. A signature binds a commit or annotated tag to a key. Argo CD can refuse to sync anything that is not signed by a trusted key.

At v3.6.3 this is configured per AppProject in `spec.sourceIntegrity`. The docs: "Argo CD permits declaring criteria for application sources integrity that, when not met, will prevent an application from syncing" (`docs/user-guide/source-integrity.md`). The only supported method is "Git GnuPG verification", which "verifies that Git commits are GnuPG Signed" (`source-integrity-git-gpg.md`). It replaces the older project field `signatureKeys`, which is deprecated but still honoured: when only `signatureKeys` is set, Argo CD converts it to a `head` policy for all repositories (`EffectiveSourceIntegrity` in `pkg/apis/application/v1alpha1/types.go`).

A policy matches repositories by URL globs, with `!` for exclusions, and sets a mode and the trusted key IDs:

| Mode | What is verified |
|---|---|
| `none` | Nothing; the docs note this "accepts unsigned commits as well as commits with a signature that is invalid" |
| `head` | Only the commit (or annotated tag) the target revision points to. For an annotated tag, "it is the tag's signature that is verified, not the commit's signature" |
| `strict` | The target revision "and all its ancestors", back to the most recent correctly signed *seal* commit on each ancestral line |

A seal commit is a signed commit whose message carries an `Argocd-gpg-seal:` trailer. It records that someone reviewed everything before it, so `strict` mode does not have to walk back into history from before signing was introduced, or through commits signed with a retired key. The docs give the command: `git commit --signoff --gpg-sign --trailer="Argocd-gpg-seal: <justification>"`.

Rules that follow from the code:

- Only one policy may match a repository. If two match, the check fails for every source in that repository: "a mistake in argo cd configuration does not disable verification until fixed" (`lookupGit` in `util/sourceintegrity/source_integrity.go`). A source that matches no policy is not verified at all.
- Verification is Git-only. `HasCriteria` skips Helm and OCI sources, and the docs say it is "not possible when using Helm or OCI application sources".
- When source integrity applies, local sync is refused, both by the API server ("Cannot use local manifests when source integrity is enforced") and by the controller as "a last resort".
- Trusted public keys live in the `argocd-gpg-keys-cm` ConfigMap, which is synchronised into the repo-server's keyring. The trust model is deliberately simple: "Once the key is imported, ArgoCD will trust it."
- The docs describe `ARGOCD_GPG_ENABLED=false` (on the server, repo-server, controller and ApplicationSet controller) as disabling the GnuPG feature. With a policy still declared, `lookupGit` logs "SourceIntegrity criteria for git+gpg declared, but it is turned off by ARGOCD_GPG_ENABLED" and skips the check, but at v3.6.3 it skips only on the call that logs the warning (guarded by the package variable `_gpgDisabledLoggedAlready`); later calls in the same process return the verifying check again. Remove or set `mode: none` on policies rather than relying on the switch.

> [!warning] A signature proves possession of a key, not review
> A valid signature says "the holder of key X created this object". It does not say anyone reviewed it, and a compromised laptop with an unlocked key signs malicious commits perfectly. `head` mode also says nothing about the commits behind the tip: an unsigned commit merged earlier is still in the tree you deploy. Use signatures together with branch protection and review, and prefer `strict` for repositories where history matters. [[02 - Supply Chain and Source Integrity]] covers the threat model.

> [!question] Verify against current documentation
> How `strict` mode behaves on a repository configured for shallow clones (`depth` on the repository) is not described in the docs at v3.6.3. Git's `rev-list` cannot walk past a shallow boundary, so verify the behaviour before combining the two.

## Where immutability leaks out of Git

A commit SHA pins the files in your repository. It does not pin anything those files merely *refer to*. The best-practices page warns that "When using templating tools like `helm` or `kustomize`, it is possible for manifests to change their meaning from one day to the next", with the example of a Kustomize remote base at a moving `HEAD`, and recommends a tag or commit SHA in the `?ref=` instead (`docs/user-guide/best_practices.md`, "Ensuring Manifests At Git Revisions Are Truly Immutable").

| Leak | Why the same SHA can render differently | Fix |
|---|---|---|
| Kustomize remote base without a pinned `ref` | The remote branch moves | Pin `?ref=` to a tag or SHA, or vendor the base |
| Helm chart dependency with a version range | A new chart version satisfies the range | Pin exact versions; commit `Chart.lock` |
| Helm or OCI source with `targetRevision: 1.*` | A new chart is published | Pin an exact version in production |
| Image tag such as `:latest` or `:1.4` | The registry tag is re-pointed | Pin image digests (`@sha256:...`) or immutable tags |
| Config Management Plugin that fetches data at render time | External input changes | Make plugins deterministic, or render ahead of time ([[09 - The Source Hydrator]]) |

The image row matters most at runtime: Argo CD compares manifests, so a re-pushed `:1.4` tag produces no diff and no sync, yet new pods pull a different image.

## What does not belong in Git

- **Plaintext secrets.** Git history is forever and widely replicated. Store encrypted secrets (SOPS, Sealed Secrets) or references to an external secret store (External Secrets Operator) instead ([[05 - Secrets in GitOps]]).
- **Persistent data.** Desired state excludes "persistent application data, eg. database contents" (OpenGitOps glossary, Desired State).
- **Fields another controller owns.** `replicas` under an autoscaler is the classic example; the best-practices page says "you would not want to track `replicas` in Git" in that case.
- **Generated noise you never review.** If a CI job commits rendered output nobody reads, review loses its meaning. Either review the rendered output (the point of the rendered-manifests pattern) or keep only inputs in Git.

## When Git is unavailable

Git is a dependency of every refresh, so its outages are worth understanding precisely:

- Running workloads are unaffected: Argo CD does not delete anything because it cannot reach Git.
- The repo-server caches the resolved refs of a repository in Redis for `--revision-cache-expiration` (default 3 minutes, env `ARGOCD_RECONCILIATION_TIMEOUT`) and generated manifests per SHA for `--repo-cache-expiration` (default 24 hours). A normal refresh within those windows may not contact Git at all; a forced refresh (level 3) bypasses the ref cache.
- `LsRemote` makes one attempt by default (`ARGOCD_GIT_ATTEMPTS_COUNT`), with backoff settings `ARGOCD_GIT_RETRY_DURATION` (250 ms), `ARGOCD_GIT_RETRY_FACTOR` (2) and `ARGOCD_GIT_RETRY_MAX_DURATION` (5 s) used only when more attempts are configured.
- The controller ignores repository errors for `--repo-error-grace-period-seconds` (default 180) on non-forced refreshes; after that, apps show a `ComparisonError` condition and sync status `Unknown` ([[02 - Desired State and Reconciliation Loops]]).
- Sync operations refuse to run while a `ComparisonError` condition is present, so nothing new is deployed until Git is back.

## Example

Ravi hardens `guestbook-prod`. The configuration repository `platform/guestbook-config` has branch protection on `main` (no force-push, no deletion, one approving review, enforced for admins) and tag protection on `guestbook/*`. Every merge commit is signed by the server's merge key or a maintainer's key. Production deploys tagged releases; staging tracks the branch.

The AppProject declares the source integrity policy:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: guestbook
  namespace: argocd
spec:
  description: Guestbook service, staging and prod
  sourceRepos:
    - https://git.example.com/platform/guestbook-config.git
  destinations:
    - name: staging
      namespace: guestbook
    - name: prod
      namespace: guestbook
  sourceIntegrity:
    git:
      policies:
        - repos:
            - url: "https://git.example.com/platform/*"
            - url: "!https://git.example.com/platform/sandbox.git"
          gpg:
            mode: strict
            keys:
              - "4AEE18F83AFDEB23"
              - "D56C4FCA57A46444"
```

Staging tracks the branch by its fully qualified name, so a tag called `main` can never shadow it:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-staging
  namespace: argocd
spec:
  project: guestbook
  source:
    repoURL: https://git.example.com/platform/guestbook-config.git
    targetRevision: refs/heads/main
    path: envs/staging
  destination:
    name: staging
    namespace: guestbook
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

Production follows the highest `guestbook/prod/v1.x` tag. Releasing is creating a signed, annotated tag:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-prod
  namespace: argocd
spec:
  project: guestbook
  source:
    repoURL: https://git.example.com/platform/guestbook-config.git
    targetRevision: v1.*
    tagPrefix: guestbook/prod/
    path: envs/prod
  destination:
    name: prod
    namespace: guestbook
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

The release and the one-off seal commit made when signing was introduced:

```bash
#!/usr/bin/env bash
# Illustrative only: release guestbook to prod by tagging, and seal pre-signing history.
set -euo pipefail
cd guestbook-config
git switch main && git pull --ff-only

# Once, when GPG verification is introduced: attest that earlier history was reviewed.
git commit --allow-empty --signoff --gpg-sign \
  --trailer="Argocd-gpg-seal: history before 2026-11-30 reviewed by ravi"
git push origin main

# Each release: a signed, annotated tag under the prod prefix.
git tag -s guestbook/prod/v1.5.0 -m "guestbook prod 1.5.0"
git push origin guestbook/prod/v1.5.0
```

What happens: at the next refresh of `guestbook-prod`, the repo-server lists the remote's refs, keeps tags starting with `guestbook/prod/`, strips the prefix, picks the highest `v1.*` version (`v1.5.0`), re-adds the prefix and resolves `guestbook/prod/v1.5.0` to its commit. It checks that commit out and, because the policy is `strict` and the revision is an annotated tag, verifies the tag's signature and every commit back to the seal. If Mallory pushes an unsigned commit through a misconfigured bot account and tags it, the tag fails verification, the app gets a `ComparisonError` condition naming the revision and the problem, and the sync does not run.

> [!info] Built from `docs/user-guide/tracking_strategies.md`, `docs/user-guide/source-integrity.md` and `docs/user-guide/source-integrity-git-gpg.md` at v3.6.3, and the Application and AppProject CRD schemas at v3.6.3 (validated by this book's checker). The key IDs are the examples used in the Argo CD docs, not real trust anchors. The cluster names assume registered clusters ([[01 - Cluster Management and Credentials]]). The script was not executed.

## Under the hood

One manifest request for `guestbook-prod`, through the argo-cd source at v3.6.3, in the order the code runs.

**1. The controller sends the policy with the request.** `controller/state.go`, `CompareAppState` calls `GetRepoObjs(..., project.EffectiveSourceIntegrity(), project, true)`. `EffectiveSourceIntegrity` merges a legacy `signatureKeys` list into a `head` policy for `*` when needed, logging a migration warning. A level 3 refresh passes `noRevisionCache = true`.

**2. Resolve the revision.** `reposerver/repository/repository.go`, `runRepoOperation` takes `revision` from the request or `source.TargetRevision`, remembers it as `unresolvedRevision`, and for Git sources calls `newClientResolveRevision(repo, revision, gitClientOpts, git.WithTagPrefix(source.TagPrefix))`. That builds a client whose working directory is one clone per normalised repository URL (`gitRepoPaths.GetPath(git.NormalizeGitURL(repo.Repo))`) and calls `LsRemote`. A failure increments `argocd_git_lsremote_fail_total`.

**3. `LsRemote` and `lsRemote`.** `util/git/client.go`. `LsRemote` retries only on transient errors and only if `ARGOCD_GIT_ATTEMPTS_COUNT` is above 1. `lsRemote` then:

- returns a 40-character hex string unchanged (`IsCommitSHA`): pinned SHAs never touch the network here;
- gets the remote's refs from `getRefs`, which first tries the Redis ref cache (`GetOrLockGitReferences`, with a lock so concurrent requests for the same repository wait for one listing) and otherwise runs an in-memory go-git `ls-remote` through `listRemote` (`util/git/workaround.go`). `listRemote` replaces each annotated tag's hash with its peeled commit hash, so tags always resolve to commits;
- treats an empty revision as `HEAD`;
- calls `versions.MaxVersion(revision, getGitTags(refs), m.tagPrefix)`; if the revision is a semver constraint, it is replaced by the highest matching tag;
- walks the refs and returns the hash of the first one whose full name or short name equals the revision, following a symbolic ref such as `HEAD` to its target;
- falls back to treating a 7-or-more hex string as a truncated SHA, and otherwise fails with "unable to resolve '%s' to a commit SHA".

The ref listing is stored in Redis for `--revision-cache-expiration` (default 3 minutes, `reposerver/cache/cache.go`, `SetGitReferences`).

**4. Cache before clone.** Back in `runRepoOperation`, `cacheFn(revision, repoRefs, true)` looks up the manifest cache (`getManifestCacheEntry`). The key (`cache.NewManifestKey` in `reposerver/cache/cache.go`) contains the resolved SHA, the source, the app name and namespace, and the source integrity policy (`SourceIntegrity.CacheKey()`), so a cached response carries the integrity result computed for that exact policy, and changing the policy misses the cache. A hit returns immediately: no fetch, no checkout.

**5. Fetch and checkout under the repository lock.** `s.repoLock.Lock(gitClient.Root(), revision, settings.allowConcurrent, ...)` serialises work on the shared clone and calls `checkoutRevision`. That runs `git init` if needed, skips fetching when `git cat-file -t <sha>` already reports a `commit` (`IsRevisionPresent`), otherwise runs `git fetch origin --tags --force --prune` (or `--depth N` with the revision when the repository has a `depth`), then `git checkout --force <sha>`. If the checkout fails because the commit was not in the default refspec, it fetches the revision explicitly and checks out `FETCH_HEAD`. Fetch failures increment `argocd_git_fetch_fail_total`. After the checkout, a scan rejects symlinks that point outside the repository unless explicitly allowed.

**6. Source integrity runs inside the operation context.** The `operation` callback calls `sourceintegrity.VerifyGit(ctx, sourceIntegrity, gitClient, rev)` with the *unresolved* revision, so that an annotated tag name can be recognised as a tag. `lookupGit` (`util/sourceintegrity/source_integrity.go`) finds matching policies with `findMatchingGitPolicies`: a negative glob match excludes the policy, a positive one includes it. Zero matches means no check; more than one returns a check that always errors; mode `none` means no check.

**7. Collect signatures.** `verify` calls `gitClient.LsSignatures(ctx, revision, deep)`, with `deep` true for `strict`. `LsSignatures` resolves a semver constraint to a tag again, and if the revision is an annotated tag (`git cat-file -t` returns `tag`), verifies the tag with `git verify-tag --raw` and maps the GnuPG status code (`GOODSIG`, `BADSIG`, `EXPSIG`, `EXPKEYSIG`, `REVKEYSIG`, `ERRSIG`) to a result. For `head` on a tag it stops there. Otherwise `listRawSignatures` takes the checked-out commit (`git rev-parse HEAD`) and runs `git rev-list` with the format `%H,%G?,%GK,...`: one commit for `head`, and for `strict` the ancestry down to seal commits. Seal commits are first found with `git rev-list --grep=Argocd-gpg-seal:` and kept only if their `%G?` status is `G` (good), so an unsigned commit with a seal trailer does not stop the walk.

**8. Judge the signatures.** `describeProblems` turns each non-`signed` result, or each signature by a key not in the policy, into a problem message such as "Failed verifying revision %s by '%s': signed with unallowed key (key_id=%s)". A signature made by a subkey is accepted when its primary key is listed (`lookupPrimaryKeyID`). It reports at most 10 problems. The result goes back in the manifest response as `SourceIntegrityResult`.

**9. The controller blocks the sync.** In `CompareAppState`, `manifestInfo.SourceIntegrityResult.AsError()` turns problems into a `ComparisonError` condition, which `app.Status.SetConditions` stores. `SyncAppState` (`controller/sync.go`) checks for `ComparisonError` or `InvalidSpecError` conditions and, if any are present, sets the operation phase to `Error` with the condition messages instead of applying anything.

**10. Local manifests are refused.** `server/application/application.go`, `(*Server).Sync` returns `FailedPrecondition` "Cannot use local manifests when source integrity is enforced" when `HasCriteria` is true; `CompareAppState` repeats the check for local manifests.

**11. The UI's view of a revision.** `GetRevisionMetadata` in the repo-server accepts only resolved SHAs ("revision %s must be resolved"), runs `VerifyGit` and `RevisionMetadata` (`git show -s --format=%an <%ae>%n%at%n%B`, `git tag --points-at`), and caches the result. This is where the author, message, tags and signature status shown for a sync come from.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| App flips between two revisions and syncs repeatedly | A branch and a tag share the name in `targetRevision` | Use `refs/heads/...` or `refs/tags/...`; rename one of them |
| `ComparisonError`: "unable to resolve '...' to a commit SHA" | Branch or tag deleted, typo, or a semver constraint with no matching tag | Restore the ref or fix `targetRevision`; for constraints, check the tag names and `tagPrefix` |
| Rollback or history entry fails with a checkout error | The SHA was orphaned by a force-push and is no longer fetchable | Block force-pushes; recover the commit from a clone and push it to a ref |
| A tag-tracking app moved to a commit nobody released | Someone deleted and recreated the tag | Protect tags; use signed annotated tags with source integrity |
| `ComparisonError` with "GIT/GPG: Failed verifying revision ... signed with key not in keyring" | The key is not in `argocd-gpg-keys-cm`, or the repo-server keyring has not synced yet | Add the key; restart the repo-server if the keyring stays out of sync |
| `ComparisonError`: "multiple (2) git source integrity policies found for repo URL" | Overlapping globs in two policies | Make the globs disjoint, using `!` exclusions |
| Signature policy declared but nothing is verified | Source is Helm or OCI, no policy matches the URL, or mode is `none` | Check URL globs against the exact `repoURL`; look for "No git source integrity policies found for repo URL" in the repo-server log |
| Verification results flip after setting `ARGOCD_GPG_ENABLED=false` with policies still declared | `lookupGit` skips only the first check after start-up (see above) | Remove the policies or set `mode: none` when disabling GnuPG |
| `strict` mode fails on old unsigned history | Signing was introduced after the repository existed | Create a signed seal commit with an `Argocd-gpg-seal:` trailer |
| New pods run a different image although Argo CD is `Synced` | Mutable image tag re-pointed in the registry | Pin digests or use immutable tags |
| Same SHA renders differently on different days | Remote Kustomize base or chart dependency not pinned | Pin `?ref=` and chart versions; commit lock files |

## Debugging

- **What did it resolve to?** `kubectl get application guestbook-prod -n argocd -o jsonpath='{.spec.source.targetRevision}{" -> "}{.status.sync.revision}{"\n"}'`. Compare with `git ls-remote https://git.example.com/platform/guestbook-config.git` from a workstation.
- **What would a given revision render?** `argocd app manifests guestbook-prod --revision <sha>` ("Show manifests at a specific revision"); `--source live` shows the live objects instead.
- **Force resolution now.** `argocd app get guestbook-prod --refresh` (bypasses the 3-minute ref cache); `--hard-refresh` also discards cached manifests.
- **Integrity failures.** `kubectl get application guestbook-prod -n argocd -o jsonpath='{.status.conditions}'` shows the `ComparisonError` with each `GIT/GPG:` problem. `argocd gpg list` lists imported keys. Inside a repo-server pod, `GNUPGHOME=/app/config/gpg/keys gpg --list-keys` shows the live keyring (from the docs' troubleshooting section).
- **Repo-server logs** (mostly debug level): "Attempting to resolve revision '...' (is short ref: ...)", "revision '...' resolved to '...'", "Semver constraint '...' resolved to version '...'"; at info level, "No git source integrity policies found for repo URL: ..." and "manifest cache hit" or "manifest cache miss".
- **Metrics on the repo-server:** `argocd_git_lsremote_fail_total` and `argocd_git_fetch_fail_total` (labels `repo`, `revision`), `argocd_git_request_total` and `argocd_git_request_duration_seconds` (labels `repo`, `request_type`), `argocd_repo_pending_request_total` (requests waiting for the repository lock).
- **Is the history intact?** `argocd app history guestbook-prod`, then for each SHA `git branch -r --contains <sha>` and `git tag --contains <sha>` in a fresh clone. A SHA contained in nothing was orphaned.

## When to use each tracking strategy

| Situation | Track | Why |
|---|---|---|
| Development and staging environments that should follow every merge | Fully qualified branch (`refs/heads/main`) | Fast feedback; branch protection is the gate |
| Production with releases decided in Git | Semver constraint on signed annotated tags, with `tagPrefix` in a monorepo | Releasing is a deliberate, signed act; patch ranges allow controlled roll-forward |
| Production where the release decision lives outside the config repo | Full commit SHA, set by a promotion process | Nothing in the source repo can change prod without an Application change |
| Previews of pull requests | `refs/pull/<n>/head` via an ApplicationSet pull-request generator | Ephemeral, but treat its destination as untrusted ([[03 - SCM Provider, Pull Request and Other Generators]]) |
| Third-party Helm charts | Exact chart version | Ranges let the publisher change what you deploy |
| Repositories where tampering is a realistic threat | Any of the above plus `sourceIntegrity` in `strict` mode | Detects unsigned or wrongly signed commits anywhere since the last seal |

## Sources

- OpenGitOps, GitOps Glossary v1.0.0 (State Store, Desired State): https://github.com/open-gitops/documents/blob/v1.0.0/GLOSSARY.md (read 2026-11-30)
- Pro Git, 10.2 Git Internals - Git Objects: https://git-scm.com/book/en/v2/Git-Internals-Git-Objects (source read 2026-11-30)
- Pro Git, 10.3 Git Internals - Git References: https://git-scm.com/book/en/v2/Git-Internals-Git-References (source `book/10-git-internals/sections/refs.asc` read 2026-11-30)
- GitHub Docs, About protected branches: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches (source from github/docs `main` read 2026-11-30)
- `argo-cd` `docs/user-guide/tracking_strategies.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/user-guide/tracking_strategies.md
- `argo-cd` `docs/user-guide/source-integrity.md` and `docs/user-guide/source-integrity-git-gpg.md` at v3.6.3
- `argo-cd` `docs/user-guide/best_practices.md` at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md` at v3.6.3 (Use Fully Qualified Git References, Shallow Clone)
- `argo-cd` `util/git/client.go` at v3.6.3: `LsRemote`, `lsRemote`, `getRefs`, `fetch`, `Checkout`, `IsRevisionPresent`, `RevisionMetadata`, `LsSignatures`, `tagSignature`, `listRawSignatures`, `getSealRevListFilter`, `IsAnnotatedTag`: https://github.com/argoproj/argo-cd/blob/v3.6.3/util/git/client.go
- `argo-cd` `util/git/git.go` at v3.6.3: `IsCommitSHA`, `IsTruncatedCommitSHA`, `IsShortRef`
- `argo-cd` `util/git/workaround.go` at v3.6.3: `listRemote`
- `argo-cd` `util/versions/tags.go` at v3.6.3: `MaxVersion`, `IsConstraint`
- `argo-cd` `util/sourceintegrity/source_integrity.go` at v3.6.3: `HasCriteria`, `VerifyGit`, `lookupGit`, `findMatchingGitPolicies`, `verify`, `describeProblems`, `gpgProblemMessage`, `IsGPGEnabled`
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `runRepoOperation`, `newClientResolveRevision`, `checkoutRevision`, `GetRevisionMetadata`
- `argo-cd` `reposerver/cache/cache.go` at v3.6.3: `--revision-cache-expiration`, `--repo-cache-expiration`, `SetGitReferences`, `GetOrLockGitReferences`
- `argo-cd` `reposerver/metrics/metrics.go` at v3.6.3: git and repo metrics
- `argo-cd` `common/common.go` at v3.6.3: `ARGOCD_GIT_ATTEMPTS_COUNT` and retry defaults
- `argo-cd` `controller/state.go` at v3.6.3: `CompareAppState`; `controller/sync.go`: `SyncAppState`
- `argo-cd` `server/application/application.go` at v3.6.3: `(*Server).Sync`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationSource.TagPrefix`, `AppProjectSpec.SourceIntegrity`, `EffectiveSourceIntegrity`; `source_integrity.go`: `AsError`
- `argo-cd` `cmd/argocd/commands/app.go` at v3.6.3: `argocd app manifests` flags

## Key takeaways

- Git objects are immutable and named by hash; refs (branches, tags, `HEAD`) are mutable pointers. GitOps relies on both, and only the objects are safe by default.
- Argo CD resolves every `targetRevision` to a 40-character commit SHA before it renders anything, and records that SHA. What was deployed is always pinned; what will be deployed next is whatever the ref points to.
- The forms of `targetRevision` differ in who can change the deployment: branch pushers, tag creators, or only editors of the Application.
- Protect every tracked ref: no force-push, no deletion, required review, enforced for admins, and tag protection when you track tags.
- Use fully qualified refs to avoid branch/tag ambiguity and full SHAs when pinning.
- Source integrity (`sourceIntegrity` in the AppProject) blocks syncs of unsigned or wrongly signed Git revisions; `strict` mode with seal commits covers history, `head` only the tip. A signature proves key possession, not review.
- A SHA does not pin what files refer to: remote bases, chart ranges and mutable image tags leak mutability back in.
- Git outages stop new deploys, not running workloads; caches and a 180-second grace period hide brief blips.

## Common misconceptions

- **"Git is immutable, so our deployments are immutable."** Objects are; branches and tags are not. Force-pushes and moved tags change what Argo CD deploys next and can orphan what it deployed before.
- **"Tags never move."** They can be deleted and recreated. The Argo CD docs even describe retagging as the way to redeploy a tag-tracking app.
- **"Signed commits mean reviewed commits."** A signature proves who held the key. Review is a separate control.
- **"`head` mode verifies the whole branch."** It verifies only the commit or annotated tag at the target revision.
- **"Pinning a SHA makes prod fully reproducible."** Only if everything the manifests reference (bases, charts, images) is pinned too.
- **"If Git goes down, Argo CD will tear things down."** It keeps the live state, reports errors after the grace period, and refuses to sync until Git is back.
- **"Commit author shows who made the change."** Author fields are free text. Server audit logs and signatures show who really did it.

## Self-check questions

1. Which state-store properties from the OpenGitOps glossary does Git give you by itself, and which must you configure?
2. `targetRevision: release-1.0` exists as both a branch and a tag pointing at different commits. What does Argo CD do, and how do you fix it?
3. Production tracks `targetRevision: v1.*` with `tagPrefix: guestbook/prod/`. List the steps `lsRemote` takes to produce a commit SHA.
4. Who can change what `guestbook-prod` deploys if it tracks (a) `main`, (b) a semver range on tags, (c) a full SHA?
5. An AppProject has a `head` policy. A developer merged an unsigned commit last month; today's tip is a signed merge commit. Does the sync proceed? What would `strict` do?
6. Two policies in the same AppProject both match `https://git.example.com/platform/guestbook-config.git`. What happens and why was it designed that way?
7. Why can an application be `Synced` while its pods run code nobody committed to Git?

> [!success]- Answers
> 1. Git gives immutable, hash-named versions and a history (while refs are not rewritten). Access control, protection of the history against force-pushes and deletion, and trustworthy auditing come from the Git server's configuration (permissions, branch and tag protection, reviews, audit logs) and from signatures.
> 2. `lsRemote` returns the first matching ref it encounters while walking the advertised refs, so it may pick either commit; the docs warn this can cause constant reconciliation. Use `refs/heads/release-1.0` or `refs/tags/release-1.0`, and avoid sharing names between branches and tags.
> 3. It is not a 40-hex SHA, so it lists the remote refs (from the Redis cache or an in-memory ls-remote, with annotated tags peeled to commits). `MaxVersion` keeps tags starting with `guestbook/prod/`, strips the prefix, picks the highest version satisfying `v1.*`, and re-adds the prefix. The loop then finds the ref with that short name and returns its commit hash.
> 4. (a) Anyone who can push or merge to `main`. (b) Anyone who can create (or move) a matching tag. (c) Only whoever can edit the Application object, which should itself be in a tightly controlled repository.
> 5. Yes with `head`: only the tip commit's signature is checked, and it is signed by a trusted key. With `strict`, `listRawSignatures` walks the ancestry back to the most recent good seal commit, finds the unsigned commit, reports a problem, and the resulting `ComparisonError` makes `SyncAppState` refuse to sync.
> 6. `lookupGit` returns a check that always errors ("multiple (2) git source integrity policies found ..."), so sources in that repository fail verification. A configuration mistake must not silently disable verification.
> 7. Because Argo CD compares manifests. If a mutable image tag is re-pointed in the registry, or a remote base or chart range changes upstream without a new render, the manifests may be unchanged while new pods pull different content.

## Exercises

1. Read `lsRemote` in `util/git/client.go` at v3.6.3. For each of these inputs predict the result and the code path: `""`, `HEAD`, `refs/heads/main`, `v1.4.3` when only `v1.4.3` exists as a lightweight tag, `>=1.0.0` when the only tags are `1.0.0-rc.1` and `0.9.0`, `abc1234` when no ref has that name.
2. Write the branch- and tag-protection policy for a config repository that serves staging (branch) and prod (signed tags). For each rule, name the incident from this chapter it prevents.
3. Design a migration from `signatureKeys` to `sourceIntegrity` for a project with three repositories, one of which has years of unsigned history. Where do you place seal commits, and which mode does each repository get?
4. Audit one of your rendered applications for mutability leaks: list every reference to something outside the repository (bases, charts, images, plugin inputs) and whether it is pinned.
5. Read `getSealRevListFilter` and explain what happens when the current commit is itself a seal commit, and why unsigned commits carrying a seal trailer are ignored.

## What changed in your mental model?

Before: Git is the source of truth because the YAML lives there. After: Git provides immutable objects and mutable pointers. Argo CD turns each pointer into an immutable SHA every time it looks, so the real questions are who can move the pointers, whether history can be rewritten, whether anyone reviewed the change, and whether the content can be attributed to a trusted key. The repository's protection settings and the AppProject's source integrity policy are deployment controls, not hygiene.

## Can you explain this to a teammate?

A teammate says: "We sign all our commits now, so we don't need branch protection on the config repo." In two minutes, explain what a signature proves, what `head` mode leaves unchecked, why a force-push is still dangerous with signing, and what branch protection and review add.

## Red-team this design

> The platform team tracks production with `targetRevision: prod`, a branch that release managers update by force-pushing whichever commit they want deployed. Tags are used for "documentation" only and are unprotected. To save time, `sourceIntegrity` uses `mode: head` with a policy glob of `https://git.example.com/*`, and a second policy for `https://git.example.com/platform/*` with `mode: none` "for the noisy repos". Base manifests come from `github.com/example/bases//web?ref=main`, and images are referenced as `registry.example.com/web:stable`. Repository admins are exempt from protection rules.

What can go wrong?

> [!success]- Discussion
> - **Force-pushed `prod` branch:** history is rewritten on every release, so `status.history` fills with orphaned SHAs, rollback breaks, and anyone with force-push rights deploys unreviewed commits. Use a protected branch with merges, or signed tags, or SHA pinning from a controlled repo.
> - **Unprotected tags:** harmless only while nothing tracks tags. The moment someone switches an app to a tag or semver range, every tag pusher can deploy.
> - **Overlapping policies:** both globs match `platform/*` repositories, so `lookupGit` finds two policies and verification fails for all of them. The team will likely "fix" it by deleting the strict policy. Make globs disjoint with `!` exclusions, and do not use `none` to silence noise.
> - **`head` mode:** only the tip is verified; unsigned commits merged earlier ride along. Use `strict` with seal commits for production repositories.
> - **Remote base at `ref=main` and `:stable` images:** the same commit renders different manifests over time, and the image can change without any diff at all. Pin the base to a tag or SHA and images to digests.
> - **Admin exemption:** the accounts most worth stealing bypass every rule. Enforce protection for admins and use a separate break-glass procedure.

## Common interview and system-design question

*"How do you make sure that what Argo CD deploys to production was reviewed and really came from your team?"* A strong answer separates the layers. Git objects are immutable and Argo CD always resolves the ref to a SHA and records it, so deployments are attributable to commits. Refs are mutable, so branch and tag protection (no force-push, no deletion, required reviews and status checks, enforced for admins) controls what the tracked ref can point to. Write access to tracked refs is deploy access, so it is narrow and automation goes through pull requests. Signatures, enforced by an AppProject `sourceIntegrity` policy in `strict` mode with seal commits, bind content to trusted keys and block syncs otherwise. Strong candidates add that signatures are not review, that Applications and projects must themselves live in Git, that references outside the repository (bases, charts, image tags) must be pinned, and that local sync must be disabled. They can explain the failure mode of each control alone.

## What to build next

Read [[05 - Repository Layouts]]: once Git is the trusted source, the next decision is how to arrange it, into which repositories and directories, so that access control, review and Argo CD's caching all line up with how your teams work.

**Next:** [[05 - Repository Layouts]]
