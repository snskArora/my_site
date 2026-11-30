#argocd #gitops #repo-layout #manifests #scaling

# Repository layouts

> [!abstract] What you will learn
> - The four decisions every GitOps repository layout encodes: who may change what, what changes together, how the agent finds things, and what one commit invalidates.
> - Why Argo CD recommends separating application source code from deployment configuration, and the five reasons its docs give.
> - How to choose between one configuration monorepo, a repository per team, a repository per application and a separate production repository.
> - Why environments should be directories (Kustomize overlays, Helm values files) rather than long-lived branches, and what branches cost inside the repo-server.
> - Common directory layouts (by application, by cluster, the application-by-environment matrix) and how ApplicationSet Git generators turn a layout into Applications.
> - How the repo-server's per-repository clone, lock and commit-keyed cache react to your layout, and how `argocd.argoproj.io/manifest-generate-paths` keeps a monorepo fast.
> - Where these behaviours live in the Argo CD source at v3.6.3.

## The problem

Ravi's platform team starts with one repository per microservice, with a `k8s/` folder next to the code. It works for three services. At thirty, a change to a shared NetworkPolicy needs thirty pull requests, CI rebuilds every image when someone only bumps a replica count, and the bot that commits new image tags to `k8s/` triggers CI again, which commits again. Developers can merge to `main` in their service repository, which means they can also deploy to production. When Ravi moves everything into one big configuration repository, the opposite problems appear: every commit, even a README fix, makes Argo CD regenerate manifests for 400 Applications, and anyone with write access to the repository can change any team's production.

A repository layout is not a filing preference. It decides who can deploy what ([[04 - Git as the Source of Truth]]), how changes are reviewed and promoted ([[06 - Environments and Promotion Models]]), and how much work Argo CD does for each commit. This chapter gives the decisions, the standard answers, and the mechanics inside Argo CD that make some layouts fast and others slow.

## Four decisions a layout encodes

| Decision | Question | Mechanism that enforces it |
|---|---|---|
| Access | Who can change the desired state of which application in which environment? | Repository permissions, branch protection, path-based review rules, AppProject `sourceRepos` |
| Coupling | Which files change together and should be reviewed and released together? | Repository and directory boundaries |
| Discovery | How does Argo CD find what to deploy, and how are new applications added? | Application `path`, ApplicationSet generators, app of apps |
| Blast radius | What does one commit invalidate or redeploy? | Argo CD's commit-keyed manifest cache, refresh paths, webhooks |

Every layout below is a different trade-off between these four.

## Decision 1: separate configuration from source code

The Argo CD best-practices page "highly recommend[s]" keeping Kubernetes manifests in a separate repository from application source code (`docs/user-guide/best_practices.md` at v3.6.3), for five reasons:

1. "There will be times when you wish to modify just the manifests without triggering an entire CI build", such as bumping replicas.
2. "Cleaner audit log": a configuration-only history without development noise.
3. An application may be built from several source repositories but "deployed as a single unit".
4. "Separation of access. The developers who are developing the application, may not necessarily be the same people who can/should push to production environments".
5. "If you are automating your CI pipeline, pushing manifest changes to the same Git repository can trigger an infinite loop of build jobs and Git commit triggers."

```mermaid
flowchart LR
    subgraph Code["Source repositories"]
        A["guestbook (Go)"]
        B["billing (Java)"]
    end
    CI["CI: build, test, push image"]
    REG["registry.example.com"]
    subgraph Config["Configuration repository"]
        CFG["apps/guestbook/envs/...<br/>apps/billing/envs/..."]
    end
    ARGO["Argo CD"]
    A --> CI
    B --> CI
    CI --> REG
    CI -->|"commit new image tag (pull request)"| CFG
    ARGO -->|"pull"| CFG
    ARGO -.->|"pods pull images"| REG
```

Reason 5 deserves a precise statement: the loop happens when the commit that records a new image tag lands in a repository whose commits trigger the build that produces image tags. Path filters in CI can break it, but a separate repository breaks it structurally. Keeping manifests next to code is still reasonable for a single small team; the cost is that write access to the code is write access to the deployment.

## Decision 2: how many configuration repositories

| Layout | Strengths | Weaknesses | Fits |
|---|---|---|---|
| One configuration monorepo for the organisation | One place to search, cross-cutting changes in one pull request, one set of conventions | Write access and review must be scoped by path; every commit touches every Application's cache unless refresh paths are set; one clone per repo-server holds everything | Platform teams that own most config, up to a few hundred Applications with refresh paths |
| One configuration repository per team | Access matches team boundaries; AppProject `sourceRepos` maps cleanly to teams | Shared components need a separate repository or duplication | Most multi-team organisations |
| One configuration repository per application | Smallest blast radius; simplest permissions | Many repositories to manage; cross-cutting changes are many pull requests | Independent products with separate owners |
| Separate repository for production | Strongest separation of who can change prod; prod history is only prod changes | Promotion becomes a cross-repository copy; drift between repos needs tooling | Regulated environments, strict change control |

Two Argo CD features make the access column enforceable rather than conventional. An AppProject's `sourceRepos` limits which repositories its Applications may use ([[01 - AppProjects]]). And repository credentials can be project-scoped: a repository Secret with a `project` field is usable only by "applications or applicationsets with a matching project" (`docs/user-guide/projects.md`, "Project scoped Repositories and Clusters").

## Decision 3: environments are directories, not branches

There are two ways to keep `staging` and `prod` apart in one repository: one directory per environment on a single branch, or one long-lived branch per environment.

**Directories.** Kustomize's own README describes the pattern: manage "traditional variants of a configuration - like development, staging and production - using overlays that modify a common base", where "An overlay is just another kustomization, referring to the base, and referring to patches to apply to that base" ([kustomize README](https://github.com/kubernetes-sigs/kustomize/blob/master/README.md), read 2026-11-30). The Helm equivalent is one chart plus a values file per environment. Each environment's Application points at its own directory or values file on the same branch.

**Branches.** `staging` and `prod` branches hold the same tree with different values, and promotion is a merge from one branch to the other.

| Concern | Directory per environment | Branch per environment |
|---|---|---|
| See all environments at once | One checkout, `diff -r envs/staging envs/prod` | Compare branches; differences hide in history |
| Promote one change | Edit the target environment's files | Merge, which carries *every* commit not yet on the target, including ones not meant for it |
| Environment-specific changes | Live in that environment's directory | Must never be merged back, so merges need constant care; branches drift |
| Shared change to all environments | One commit to the base | One commit per branch, or cherry-picks |
| Review | Normal pull requests against `main` | Pull requests between long-lived branches, often large |
| Argo CD repo-server | Every Application uses the same commit, so they share one checkout and run concurrently | Applications pin different commits of the same repository, so their checkouts are serialised (see Under the hood) |

The last row is a property of Argo CD at v3.6.3 and is easy to miss: the repo-server keeps one working tree per repository and checks out only one revision at a time in it. Applications that all read `main` share that checkout; Applications that read different branches of one repository take turns.

Branches do have a legitimate GitOps use: as *output*. The source hydrator writes rendered manifests to per-environment branches such as `environments/prod` that only Argo CD pushes to and that nobody merges between ([[09 - The Source Hydrator]], Beta at v3.6.3). That is a different thing from hand-maintained environment branches.

## Decision 4: directory layouts inside a configuration repository

Three shapes cover most repositories.

**By application, then environment.** Each application owns a subtree; environments are overlays inside it. Ownership by path is obvious, and a team's pull requests stay inside its subtree.

```text
apps/
  guestbook/
    base/                 deployment.yaml, service.yaml, kustomization.yaml
    envs/
      staging/            kustomization.yaml, replicas.yaml
      prod/               kustomization.yaml, replicas.yaml
  billing/
    base/
    envs/
      staging/
      prod/
components/
  monitoring-sidecar/     Kustomize component shared by many apps
argocd/
  projects/               AppProjects
  applicationsets/        one ApplicationSet per team
```

**By cluster, then application.** Each cluster has a directory listing what runs on it. Natural for platform add-ons (ingress controller, cert-manager, monitoring) whose versions differ per cluster, and the shape the Argo CD docs use for cluster add-ons and for "the entire state of a single Kubernetes cluster from a single Git repository" (`docs/operator-manual/applicationset/Use-Cases.md`).

```text
clusters/
  staging/
    cert-manager/
    ingress-nginx/
  prod/
    cert-manager/
    ingress-nginx/
```

**The matrix.** Applications times environments, with per-environment directories generated from a list of applications and a list of clusters. ApplicationSets with a matrix of a Git generator and a cluster generator express this directly ([[04 - Matrix, Merge and Post Selectors]]).

Whichever shape you pick, keep these properties:

- **Environment differences live in files, not in Application parameters.** Overrides set in an Application (`spec.source.kustomize.images`, `spec.source.helm.parameters`) are invisible in the repository's tree and, for Kustomize, force serialised manifest generation (see Under the hood). Put them in the overlay or values file.
- **The Applications themselves are in Git.** Either an app-of-apps directory of Application manifests, or ApplicationSets whose generators read the layout ([[02 - App of Apps and Cluster Bootstrapping]], [[01 - App of Apps vs ApplicationSets]]). The Argo CD docs list ApplicationSets with cluster labels as the recommended way to bootstrap clusters and app of apps as the alternative (`docs/operator-manual/cluster-bootstrapping.md`).
- **The directory structure is an API.** A Git directory generator with `path: apps/*/envs/*` turns every new directory into an Application. Renaming a directory deletes one Application and creates another. Treat moves as deliberate changes.
- **Shared configuration has one home.** Kustomize components or a common chart, referenced by path or by pinned version. Multiple sources (`spec.sources`, for example a chart from one repository with values from another via a `ref`) exist but the docs warn: "If you find yourself using more than 2-3 items in the `sources` array then you are almost certainly abusing this feature" (`docs/user-guide/multiple_sources.md`; [[06 - Multiple Sources]]).

## How Argo CD sees your layout

Four mechanisms in Argo CD react to layout. Know them before you choose.

**One clone per repository per repo-server.** The repo-server keys its working directory by the normalised repository URL. Every Application in a repository shares that clone on each repo-server replica. A huge repository with long history is cloned and fetched as a whole; the repository `depth` option ("Shallow Clone" in `docs/operator-manual/high_availability.md`) limits history, not breadth.

**One revision at a time per clone.** The high-availability guide warns: "If the manifest generation requires to change a file in the local repository clone then only one concurrent manifest generation per server instance is allowed. This limitation might significantly slow down Argo CD if you have a monorepo with multiple applications (50+)." In the code, the lock admits concurrent requests only if they want the same revision and all of them allow concurrency; anything else waits. Requests for different branches of one repository therefore always serialise on that replica.

**The manifest cache is keyed by commit.** "Argo CD aggressively caches generated manifests and uses the repository commit SHA as a cache key. A new commit to the Git repository invalidates the cache for all applications configured in the repository" (same guide, "Manifest Paths Annotation"). In a monorepo, every commit makes every Application regenerate, unless you tell Argo CD which paths matter.

**Refresh paths.** The `argocd.argoproj.io/manifest-generate-paths` annotation on an Application lists the paths its manifests depend on, separated by `;`: relative to the source `path`, or absolute from the repository root with a leading `/`, with glob patterns allowed. When a new commit arrives, Argo CD compares the changed files with those paths, and "If no modified files match ... then it will not trigger application reconciliation and the existing cache will be considered valid for the new commit." Since v2.11 this works without webhooks; with webhooks, the changed files come from the payload instead, for GitHub, GitLab and Gogs. The same guide adds that it also works with shallow clones if the Git server allows fetching commits by SHA, and otherwise Argo CD "treats the application as changed and regenerates manifests". Repositories with one application each gain nothing from it.

> [!warning] Refresh paths must include everything the render reads
> If `envs/prod` uses `../../base` and `/components/monitoring-sidecar`, the annotation must cover all three. A path you forget is a change Argo CD will not regenerate for: the cached manifests are carried forward to the new commit, and the Application stays `Synced` against stale output until something else changes. Prefer a slightly wider path list to a precise but incomplete one.

## Example

Ravi settles on one configuration repository per team, laid out by application then environment, with one ApplicationSet per team. The guestbook team's repository is `platform/guestbook-config` and uses the `apps/` tree shown above. The production overlay:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base
components:
  - ../../../../components/monitoring-sidecar
patches:
  - path: replicas.yaml
images:
  - name: registry.example.com/guestbook
    newTag: 1.4.3
```

The image tag lives in the overlay, so a promotion is a one-line diff in `apps/guestbook/envs/prod/kustomization.yaml`, reviewable and revertible. The ApplicationSet turns every `apps/<app>/envs/<env>` directory into an Application named `<app>-<env>` and deploys it to the cluster of the same name as the environment directory:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: guestbook-team
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - git:
        repoURL: https://git.example.com/platform/guestbook-config.git
        revision: refs/heads/main
        directories:
          - path: apps/*/envs/*
  template:
    metadata:
      name: '{{index .path.segments 1}}-{{.path.basename}}'
      annotations:
        argocd.argoproj.io/manifest-generate-paths: '/apps/{{index .path.segments 1}};/components'
    spec:
      project: guestbook
      source:
        repoURL: https://git.example.com/platform/guestbook-config.git
        targetRevision: refs/heads/main
        path: '{{.path.path}}'
      destination:
        name: '{{.path.basename}}'
        namespace: '{{index .path.segments 1}}'
      syncPolicy:
        automated:
          prune: true
          selfHeal: true
        syncOptions:
          - CreateNamespace=true
```

The AppProject is fixed, not templated: the Git generator docs warn that with a templated `project` field "developers may be able to create Applications under Projects with excessive permissions" (`docs/operator-manual/applicationset/Generators-Git.md`). The AppProject `guestbook` allows only this repository in `sourceRepos` and only the `guestbook` namespace on `staging` and `prod` as destinations, so even a mistaken directory cannot deploy elsewhere ([[01 - AppProjects]]).

What a commit does in this layout:

| Commit touches | Applications that regenerate manifests |
|---|---|
| `apps/guestbook/envs/prod/kustomization.yaml` | `guestbook-staging` and `guestbook-prod` (both cover `/apps/guestbook`); staging's render is unchanged, so it stays `Synced` |
| `apps/guestbook/base/deployment.yaml` | Both guestbook Applications |
| `components/monitoring-sidecar/...` | Every Application in the repository |
| `README.md` | None; cached manifests move to the new commit |
| New directory `apps/notes/envs/staging` | None regenerate; the ApplicationSet creates `notes-staging` within its polling interval (default 3 minutes) |

> [!info] Built from `docs/user-guide/best_practices.md`, `docs/operator-manual/high_availability.md` (Monorepo Scaling Considerations, Manifest Paths Annotation), `docs/operator-manual/applicationset/Generators-Git.md` and `docs/user-guide/projects.md` at v3.6.3, the ApplicationSet CRD schema at v3.6.3 (validated by this book's checker), and the overlay layout in the kustomize README. Narrowing `guestbook-staging`'s paths to `/apps/guestbook/base;/apps/guestbook/envs/staging;/components` would avoid its regeneration on prod-only commits, at the cost of a longer annotation.

## Under the hood

How the repo-server and controller react to layout, in the argo-cd source at v3.6.3.

**1. One working tree per repository.** `reposerver/repository/repository.go`, `newClient`: `repoPath, err := s.gitRepoPaths.GetPath(git.NormalizeGitURL(repo.Repo))`. Every Git client for the same normalised URL on one repo-server process uses the same directory, whatever the Application, path or branch.

**2. The repository lock.** `runRepoOperation` wraps checkout and manifest generation in `s.repoLock.Lock(gitClient.Root(), revision, settings.allowConcurrent, ...)`. `reposerver/repository/lock.go`, `(*repositoryLock).Lock`, keeps per-path state. If no operation is in progress it runs the checkout and records the revision. If one is in progress, it lets the caller in only when:

```go
} else if state.revision == revision && state.allowConcurrent && allowConcurrent {
	// same revision already processing and concurrent processing allowed. Increment process count and go ahead.
	state.processCount++
```

Otherwise the caller waits on a condition variable until all in-flight operations finish. When the next operation wants a different revision, or the previous one was not concurrent, the checkout runs with `clean` set, which removes untracked files (`git clean -ffdx`).

**3. Who may run concurrently.** `GenerateManifest` sets `allowConcurrent: q.ApplicationSource.AllowsConcurrentProcessing()`. `ApplicationSource.AllowsConcurrentProcessing` (`pkg/apis/application/v1alpha1/types.go`) returns true unless the source is Kustomize with any Application-level override: `ApplicationSourceKustomize.AllowsConcurrentProcessing` requires no `Images`, `CommonLabels`, `CommonAnnotations`, `NamePrefix`, `Namespace`, `NameSuffix`, `Patches` or `Components`, because applying those edits `kustomization.yaml` in the shared clone (the comment says "Kustomize with parameters requires changing kustomization.yaml file"). The high-availability guide also mentions an `.argocd-allow-concurrency` file for Config Management Plugins, but no code reads that file at v3.6.3 (see [[05 - Manifest Generation at Scale]]). A global cap on concurrent generation is `--parallelismlimit` (`ARGOCD_REPO_SERVER_PARALLELISM_LIMIT`, default 0, meaning no limit).

**4. Commit-keyed cache.** Before taking the lock, `runRepoOperation` calls `cacheFn`, which looks up the manifest cache with a key that includes the resolved commit (`cache.NewManifestKey` in `reposerver/cache/cache.go`). A new commit is a new key, so without refresh paths every Application in the repository misses.

**5. Refresh paths in the controller.** `controller/state.go`, `evaluateRevisionChanges`: if the synced revision equals the new one, there is nothing to do. Otherwise, if the Application has the `manifest-generate-paths` annotation and a synced revision, it calls the repo-server's `UpdateRevisionForPaths` with `path.GetSourceRefreshPaths(app, source)` (`util/app/path/path.go`), which splits the annotation on `;`, trims spaces, keeps absolute paths (minus the leading `/`) and joins relative ones to the source path.

**6. Refresh paths in the repo-server.** `UpdateRevisionForPaths` returns `Changes: true` immediately when no paths are given. For Git sources it calls `gitSourceHasChanges`, which resolves both revisions with `LsRemote`, checks the cache of changed-file lists (`GetGitFilesChanges`), and on a miss takes the repository lock (concurrent mode), fetches the synced revision if it is missing, and runs `ChangedFiles`, which is `git diff --name-only <synced>..<new>`. If the synced commit cannot be fetched or compared, it logs "treating source as changed". `AppFilesHaveChanged` then reports a change if any changed file equals a refresh path, lies under it, or matches it as a `filepath.Match` glob. With no relevant change, `updateCachedRevision` copies the cached manifests from the old revision key to the new one, so the next manifest request is a cache hit; even if that copy fails, the response stays `Changes: false` because otherwise automated sync would treat the revision advance as a change and "sync unrelated sibling apps in a mono-repo" (code comment, citing issue #29430).

**7. Webhooks use the same paths.** The webhook handler checks `path.AppFilesHaveChanged` against the same refresh paths using the changed files listed in the payload ([[03 - Push vs Pull Delivery]], Under the hood).

**8. The Git generator reads the layout through the repo-server.** `applicationset/generators/git.go`, `GitGenerator.GenerateParams` calls the repo service's `GetDirectories` or `GetFiles` (`applicationset/services/repo_service.go`), which call the repo-server's `GetGitDirectories` or `GetGitFiles`. These resolve the revision, return a cached listing for that repository and commit if one exists, and otherwise take the repository lock in concurrent mode and walk the checkout. The ApplicationSet controller requeues Git-generator ApplicationSets every 3 minutes by default (`DefaultRequeueAfter` in `applicationset/generators/interface.go`, overridable with `ARGOCD_APPLICATIONSET_CONTROLLER_REQUEUE_AFTER`, or with `requeueAfterSeconds` on the Git generator, read by `GitGenerator.GetRequeueAfter`). The docs note that because listings go through the repo-server, new directories may not appear until the revision cache entry expires; setting the `argocd.argoproj.io/application-set-refresh` annotation bypasses the revision cache.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Every commit to the config monorepo makes hundreds of apps regenerate; repo-server CPU spikes | Commit-keyed cache, no refresh paths | Add `manifest-generate-paths` to each Application (template it in the ApplicationSet) |
| An app stays `Synced` but does not reflect a change to a shared base | The base path is missing from `manifest-generate-paths`, so cached manifests were carried forward | Include every path the render reads; hard-refresh to recover |
| Manifest generation queues up; `argocd_repo_pending_request_total` stays high for one repository | Many apps on different branches of one repository, or Kustomize Application overrides forcing serial generation | Move environments to directories on one branch; move overrides into overlays; split the repository; add repo-server replicas |
| A promotion merge from `staging` to `prod` branch deploys unrelated, untested changes | Branch per environment: a merge carries every pending commit | Switch to directory per environment and promote by editing the target directory |
| CI rebuilds in a loop after the image-bump bot commits | Config lives in the code repository and the bot's commit triggers CI | Separate config repository, or path filters in CI |
| Renaming a directory deletes and recreates an Application | Git directory generator derives Application names from paths | Treat directory moves as deliberate; use the ApplicationSet deletion policy controls ([[06 - Controlling Resource Modification and Deletion]]) |
| A team can deploy into another team's namespace | Shared repository or project without restrictions | One AppProject per team with `sourceRepos` and `destinations`; never template `project` from repository content |
| New directories take minutes to become Applications | Git generator polling (3 minutes) plus revision cache | Configure the ApplicationSet webhook or the refresh annotation |

## Debugging

- **Is the repo-server waiting on the repository lock?** Metric `argocd_repo_pending_request_total` (label `repo`) counts requests waiting for the lock; `argocd_repo_parallelism_wait_duration_seconds` shows time waiting for the parallelism semaphore.
- **Are refresh paths working?** Repo-server logs at info level show "manifest cache hit" or "manifest cache miss" per request; at debug level `UpdateRevisionForPaths` logs "changes found for application ... from revision ... to revision ...". "Unable to fetch synced revision ... treating source as changed" means shallow clone plus a server that refuses fetch by SHA.
- **Which paths does an app depend on?** `kubectl get application guestbook-prod -n argocd -o jsonpath='{.metadata.annotations.argocd\.argoproj\.io/manifest-generate-paths}'`.
- **What does the Git generator see?** `kubectl get applicationset guestbook-team -n argocd -o yaml` and its status conditions; force a fresh listing with `kubectl annotate applicationset guestbook-team -n argocd argocd.argoproj.io/application-set-refresh=true`.
- **How busy is Git?** `argocd_git_request_total` and `argocd_git_request_duration_seconds` by `request_type`; a monorepo with many branches shows many `ls-remote` and `fetch` requests.
- **Is a layout change safe?** Render both layouts locally (`kustomize build apps/guestbook/envs/prod`) before and after, and diff the output; the rendered YAML should be identical for a pure reorganisation.

## When to use each layout

| Situation | Layout |
|---|---|
| One small team, one or two services | Manifests next to code, or one config repo; directories per environment |
| Several teams, each owning services end to end | One config repository per team, by application then environment, one AppProject and ApplicationSet per team |
| A platform team managing cluster add-ons across many clusters | By cluster then add-on, driven by ApplicationSets with cluster labels |
| Hundreds of applications in one repository | Config monorepo only with `manifest-generate-paths` everywhere, environments as directories, enough repo-server replicas |
| Production changes need separate approvers | Separate production repository, or protected paths with required reviewers; prod Applications in a separately controlled repository |
| Rendered output must be reviewed or audited | Dry config in directories, rendered output written by the source hydrator to per-environment branches ([[09 - The Source Hydrator]], Beta) |

## Sources

- `argo-cd` `docs/user-guide/best_practices.md` at v3.6.3 (Separating Config Vs. Source Code Repositories): https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/user-guide/best_practices.md
- `argo-cd` `docs/operator-manual/high_availability.md` at v3.6.3 (Monorepo Scaling Considerations, Enable Concurrent Processing, Manifest Paths Annotation, Shallow Clone)
- `argo-cd` `docs/operator-manual/applicationset/Generators-Git.md` and `docs/operator-manual/applicationset/Use-Cases.md` at v3.6.3
- `argo-cd` `docs/operator-manual/cluster-bootstrapping.md` at v3.6.3
- `argo-cd` `docs/user-guide/projects.md` at v3.6.3 (Project scoped Repositories and Clusters)
- `argo-cd` `docs/user-guide/multiple_sources.md` at v3.6.3
- `argo-cd` `docs/user-guide/source-hydrator.md` at v3.6.3 (Best Practices)
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `newClient`, `runRepoOperation`, `GenerateManifest`, `UpdateRevisionForPaths`, `gitSourceHasChanges`, `GetGitDirectories`, `GetGitFiles`: https://github.com/argoproj/argo-cd/blob/v3.6.3/reposerver/repository/repository.go
- `argo-cd` `reposerver/repository/lock.go` at v3.6.3: `(*repositoryLock).Lock`
- `argo-cd` `reposerver/cache/cache.go` at v3.6.3: `NewManifestKey`
- `argo-cd` `reposerver/metrics/metrics.go` at v3.6.3: `argocd_repo_pending_request_total`, `argocd_repo_parallelism_wait_duration_seconds`
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go` at v3.6.3: `--parallelismlimit`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationSource.AllowsConcurrentProcessing`, `ApplicationSourceKustomize.AllowsConcurrentProcessing`
- `argo-cd` `controller/state.go` at v3.6.3: `evaluateRevisionChanges`
- `argo-cd` `util/app/path/path.go` at v3.6.3: `GetSourceRefreshPaths`, `AppFilesHaveChanged`
- `argo-cd` `util/git/client.go` at v3.6.3: `ChangedFiles`
- `argo-cd` `applicationset/generators/git.go` and `applicationset/services/repo_service.go` at v3.6.3
- kubernetes-sigs/kustomize README (Create variants using overlays), `master` branch: https://github.com/kubernetes-sigs/kustomize/blob/master/README.md (read 2026-11-30)

## Key takeaways

- A layout decides access, coupling, discovery and blast radius. Choose it for those, not for tidiness.
- Keep deployment configuration out of application source repositories: separate access, clean audit, no CI loops.
- Map repositories to ownership (often one per team) and enforce it with AppProject `sourceRepos` and project-scoped repository credentials.
- Represent environments as directories (overlays or values files) on one branch. Environment branches make promotion by merge unsafe and serialise Argo CD's checkouts.
- Put environment differences in files, not Application parameters; Kustomize overrides in an Application force serial manifest generation.
- The repo-server has one clone per repository and one checked-out revision at a time; its manifest cache is keyed by commit.
- In any repository with many applications, set `argocd.argoproj.io/manifest-generate-paths`, and make it cover every path the render reads.
- With Git generators, the directory structure is an API: new directories become Applications, renamed ones are replaced.

## Common misconceptions

- **"A monorepo is slow in Argo CD."** It is slow without refresh paths. With `manifest-generate-paths`, unrelated commits reuse cached manifests.
- **"Environment branches are the GitOps way to separate environments."** Hand-maintained environment branches drift and make merges carry unintended changes. Branches as hydrator *output* are a different, legitimate pattern.
- **"Repository layout is a style choice."** It is the access-control model and the promotion model, and it changes repo-server behaviour.
- **"Separate repositories are always more secure."** Only if permissions differ. Thirty repositories with the same write group are one repository with more overhead.
- **"Application parameters are a convenient place for per-environment values."** They hide config from the repository tree and, for Kustomize, serialise generation.
- **"`manifest-generate-paths` is only for webhooks."** Since v2.11 it works without webhooks.

## Self-check questions

1. List the five reasons the Argo CD docs give for separating config from source code. Which one is about security?
2. Why does a merge from a `staging` branch to a `prod` branch risk deploying untested changes, while editing `envs/prod` does not?
3. Two Applications read `main` and `release` of the same repository. What does the repo-server's lock do when both request manifests at once? What if both read `main`?
4. Which Application-level Kustomize settings make Argo CD serialise manifest generation, and why?
5. An Application has `manifest-generate-paths: .` and its overlay uses `../../base`. A commit changes only the base. What happens, and how do you fix it?
6. Why should an ApplicationSet's `project` not be templated from Git generator parameters?
7. A README commit lands in a monorepo with refresh paths on every Application. Walk through what the controller and repo-server do.

> [!success]- Answers
> 1. Modify manifests without a CI build; cleaner audit log; one deployable unit from several source repositories; separation of access (security); avoiding CI commit loops.
> 2. A merge brings every commit on `staging` that is not yet on `prod`, including ones not meant for prod or not yet tested. Editing `envs/prod` changes only what the pull request shows.
> 3. Different revisions: the second request waits until the first finishes, because the shared clone can have only one revision checked out. Same revision: both run concurrently if both sources allow concurrent processing.
> 4. Any of `images`, `commonLabels`, `commonAnnotations`, `namePrefix`, `nameSuffix`, `namespace`, `patches` or `components` in `spec.source.kustomize`. Applying them edits `kustomization.yaml` in the shared clone, so concurrent requests would interfere.
> 5. The changed file is not under the app's path, so `AppFilesHaveChanged` reports no change, the cached manifests move to the new commit, and the app keeps comparing against the old render. Add `../base` (or the absolute `/apps/<app>`) to the annotation, then hard-refresh.
> 6. Developers who can add directories or files to the repository could create Applications in projects with more permissions. The docs require the source of truth to be admin-controlled when `project` is templated; a fixed `project` keeps generated Applications inside one project's limits.
> 7. On refresh, `evaluateRevisionChanges` sees a new revision and calls `UpdateRevisionForPaths` with each app's paths. The repo-server resolves both SHAs, diffs them with `git diff --name-only`, finds only `README.md`, which matches no refresh path, copies cached manifests to the new SHA key, and returns `Changes: false`. No manifests are regenerated.

## Exercises

1. Draw your current repositories and mark, for each, who has write access and which environments it can change. Compare with who *should* be able to change each environment.
2. Read `(*repositoryLock).Lock` in `reposerver/repository/lock.go` at v3.6.3. Construct a sequence of four requests (revisions and concurrency flags) in which one request waits behind two others, and explain each step.
3. Design the layout and ApplicationSets for 12 teams, 3 environments and 2 regions per environment. Decide repository boundaries, directory structure, project boundaries and refresh paths.
4. Take an Application that uses `spec.source.kustomize.images`. Rewrite it so the image lives in an overlay, and list what changes in review, audit and repo-server concurrency.
5. For a monorepo you know, list the shared directories each application depends on and write the `manifest-generate-paths` value for three of them.

## What changed in your mental model?

Before: repository layout is about where files go. After: layout is the access-control model, the promotion model and a performance model at once. Directories per environment keep promotion explicit and let Argo CD share one checkout; branches per environment make merges dangerous and serialise the repo-server. A monorepo is fine when every Application declares the paths it depends on, so that one commit does not invalidate everything.

## Can you explain this to a teammate?

A teammate wants to use `staging` and `prod` branches "because then promotion is just a merge". In two minutes, explain what a merge carries, how environment-specific changes complicate it, what directories plus pull requests give instead, and what branches cost inside Argo CD's repo-server.

## Red-team this design

> The company keeps all deployment config in one repository, `platform/deploy`, writable by all 300 engineers. Each environment is a branch (`dev`, `staging`, `prod`), promoted by merging. Applications are generated by one ApplicationSet whose `project` is `{{index .path.segments 0}}`, taken from the top-level directory name. Per-environment image tags are set with `spec.source.kustomize.images` in the generated Applications. Nobody sets `manifest-generate-paths` "because we use webhooks".

What can go wrong?

> [!success]- Discussion
> - **Write access for 300 engineers to all environments:** anyone can change production. Split by team or protect paths with required reviewers, and map projects to teams.
> - **Branch per environment:** merges carry untested commits; hotfixes on `prod` must be merged back; branches drift. Applications on three branches of one repository serialise on the repo-server's lock.
> - **Templated project from directory names:** any engineer can create a top-level directory named after a privileged project (for example `platform`) and get Applications in it. Fix the project per ApplicationSet.
> - **Image tags in Application parameters:** the deployed tag is not in the tree, promotion is not a reviewable file change, and Kustomize overrides force serial generation for every app.
> - **No refresh paths:** webhooks only decide which apps to *refresh*; without the annotation, a commit still produces a new cache key and every refreshed app regenerates. Set `manifest-generate-paths` from the ApplicationSet template.

## Common interview and system-design question

*"Design the Git repository structure for GitOps in a company with 20 teams, 3 environments and 50 clusters."* A strong answer separates source code from deployment config, chooses repository boundaries by ownership (often one config repository per team plus a platform repository for cluster add-ons), and represents environments as directories with Kustomize overlays or Helm values files. Applications are generated by ApplicationSets from the directory layout and cluster labels, with a fixed AppProject per team restricting repositories and destinations. Production protection comes from branch protection, required reviewers and possibly a separate production repository. Strong candidates mention Argo CD specifics: the commit-keyed manifest cache and `manifest-generate-paths` for shared repositories, the per-repository lock that makes environment branches and Kustomize overrides expensive, and the polling and caching behaviour of Git generators. They explain how a change is promoted in their layout ([[06 - Environments and Promotion Models]]).

## What to build next

Read [[06 - Environments and Promotion Models]]: with environments as directories, a promotion is a change to the next environment's files. That chapter compares the ways to make that change (by hand, by CI, by an image updater, by rendered-manifest branches) and how to gate it.

**Next:** [[06 - Environments and Promotion Models]]
