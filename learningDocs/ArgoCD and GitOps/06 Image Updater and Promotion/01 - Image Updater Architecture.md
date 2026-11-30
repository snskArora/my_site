#argocd #image-updater #promotion #manifests

# Image Updater architecture

> [!abstract] What you will learn
> - What Argo CD Image Updater (v1.5.1, an `argoproj-labs` project) does and, just as important, what it deliberately does not do.
> - How v1.x is configured through the `ImageUpdater` custom resource, and exactly what changed from the annotation-based v0.x releases, release by release.
> - The parts of a running installation: the controller, its namespace scope, its Kubernetes identity, and the registries, Git servers and SCM APIs it talks to.
> - How one update cycle runs, from selecting Applications to writing the new version back, traced through the source.
> - Why Image Updater only updates images it can see running, and where Argo CD gets that list.
> - How changes reach the cluster afterwards, and which parts are Image Updater's job and which are Argo CD's.
> - How to read its status conditions, events, logs and metrics, and the trust boundaries an operator has to design for.

## The problem

Asha's CI pipeline builds `registry.example.com/guestbook:1.4.3` and pushes it. In a GitOps setup nothing happens next, because Argo CD deploys what Git says and Git still says `1.4.2` ([[04 - Git as the Source of Truth]]). Someone, or something, has to change the desired state. Doing it by hand for every patch release of every service does not scale. Letting CI run `kubectl set image` breaks GitOps entirely ([[03 - Push vs Pull Delivery]]). The usual fix is a CI step that edits the version in the configuration repository, which works but puts registry knowledge, Git credentials and version policy into every pipeline.

Argo CD Image Updater moves that job into one controller next to Argo CD. It watches registries for new tags of the images an Application runs, picks the newest one that a version policy allows, and changes the Application's desired state: either directly on the Application object or, preferably, with a Git commit. Argo CD then deploys the change like any other. This chapter explains how that controller is built. [[02 - Update Strategies and Write-Back Methods]] covers how it chooses versions and writes them, [[03 - Registries and Authentication]] covers how it talks to registries, and [[04 - Promotion Pipelines]] compares it with the other ways to promote images.

## What Image Updater is, and what it is not

Image Updater is an Argo project in the `argoproj-labs` organisation, not the core `argoproj` organisation, with its own release line. This book pins v1.5.1, released on 2026-11-24 and built against Argo CD v3.6.2 libraries (the v1.5.1 release notes: "bump argocd from 3.6.1 to 3.6.2"). Its own documentation still calls it a project "under active development" and asks users to test it "on non-critical environments" (`docs/index.md` at v1.5.1). Treat it as a tool you operate and understand, not as a part of Argo CD.

Its job is narrow and the docs are explicit about the limits:

- **It only works for Applications managed by Argo CD.** "There is no support for workloads not managed using Argo CD."
- **It only works for Helm, Kustomize and Config Management Plugin sources.** Plain directories of YAML are not supported. For Helm, "the templates need to support specifying the image's tag (and possibly name) using a parameter".
- **It never edits your manifests.** "Argo CD Image Updater will never update your manifests, instead it re-configures your Application sources to use the new image tag, and control is handed over to Argo CD" (`docs/basics/update.md`). With Helm that means Helm parameters or a values file; with Kustomize the `images` override; with a plugin the plugin's environment variables.
- **It does not deploy.** Argo CD's automated sync, or a person pressing Sync, does that. "Argo CD Image Updater will work best with automatic syncing enabled" ([[07 - Automated Sync, Self-Heal and Prune]]).
- **It does not honour rollbacks.** "Argo CD Image Updater does not honor the rollback status of an Argo CD application, and keeps updating to new images also for Applications that are being rolled back" (`docs/basics/update.md`, "Rollback and image updates").

So Image Updater is a promotion tool for one kind of artifact, image versions, in the sense of [[06 - Environments and Promotion Models]]: the *unit* is an image tag or digest, the *mechanism* is the controller, and the *gate* is whatever you put between its write and the deploy.

## From annotations to the ImageUpdater resource

Everything before v1.0.0 was configured with annotations on each Argo CD Application, such as `argocd-image-updater.argoproj.io/image-list: nginx=nginx:1.20` and per-alias keys like `argocd-image-updater.argoproj.io/nginx.update-strategy`. Since v1.0.0 (released 2025-11-11) the configuration lives in a separate custom resource. A custom resource definition (CRD) adds a new resource type to the Kubernetes API, and this one is `ImageUpdater` in the API group `argocd-image-updater.argoproj.io`, version `v1alpha1`, namespaced. The docs put it plainly: "There has been a major transition from an annotation-based configuration to a CRD-based configuration with the v1.0.0 release" (`docs/index.md`).

The table compares the last v0.x release, v0.19.0 (read from its `cmd/run.go`), with v1.5.1.

| Aspect | v0.x (v0.19.0) | v1.5.1 |
|---|---|---|
| Where configuration lives | Annotations on each Application | `ImageUpdater` resources. Legacy annotations are still readable when an `applicationRef` sets `useAnnotations: true` |
| Which Applications are considered | Every Application carrying the `image-list` annotation, optionally narrowed by the `--match-application-name` and `--match-application-label` flags | Applications in the CR's own namespace that match an `applicationRefs[]` entry by glob `namePattern` and optional `labelSelectors` |
| Namespaces | `--application-namespace`, default all namespaces | The controller watches `--watch-namespaces`, default only its own namespace (since v1.2.0); each CR only sees Applications in its own `metadata.namespace` |
| How it talks to Argo CD | Kubernetes API by default; `--applications-api argocd` with an API token was still available but marked deprecated | Kubernetes API only, through a controller-runtime client; the Argo CD API server flags are gone |
| Processing model | One loop over all annotated Applications every `--interval` | A controller-runtime reconciler per `ImageUpdater`, re-queued after `--interval`, with a status subresource, conditions and a finalizer |
| High availability | No leader election | Leader election on by default (`--leader-election`), one active replica |
| Concurrency flags | `--max-concurrency` (10) | `--max-concurrent-apps` (10) and `--max-concurrent-reconciles` (1) |
| Health and metrics | Health on port 8080, metrics on 8081 | Probes on `:8081` (`/healthz`, `/readyz`); metrics off unless `--metrics-bind-address` is set, which the shipped `install.yaml` sets to `:8443` (HTTPS, with authentication and authorization by default) |

The 1.x line kept moving after v1.0.0. The changes that matter for architecture, from the GitHub release notes (read 2026-11-30):

- **v1.2.0 (2026-05-04):** "default Image Updater to namespace scope", "remove .spec.namespace from the API", and pull request and merge request creation for Git write-back.
- **v1.3.0 (2026-08-13):** image signature verification with cosign, support for Applications that use the source hydrator, "enforce mandatory webhook secret configuration", and rejection of cross-namespace secret references for both Git write-back credentials and `pullSecret`.
- **v1.4.0 (2026-10-22):** the `calver` strategy, Gitea and Azure DevOps pull requests, a fix for registry requests that were sent without the configured credentials, and removal of CRD-level defaults for `commonUpdateSettings` (see the warning below).
- **v1.5.0 (2026-11-12):** "prevent command injection via SSH proxy handling in GIT_SSH_COMMAND" (also backported to v1.1.4, v1.2.3, v1.3.3 and v1.4.1), and Argo CD libraries v3.6.1.

> [!warning] Resources created with v1.0.0 to v1.3.x CRDs may carry stored defaults
> "In v1.0.0 through v1.3.x, the ImageUpdater CRD defaulted and stored `updateStrategy: semver` and `forceUpdate: false` when these fields were omitted from any existing `commonUpdateSettings`." Those stored values block inheritance from a higher level. "Because these values are persisted, upgrading to v1.4.0 CRDs alone does not fix existing resources." Remove the unintended values or re-create the resources (`docs/index.md` at v1.5.1).

> [!info] One documentation inconsistency
> The field appendix in `docs/configuration/images.md` still lists `spec.namespace` as "Deprecated ... ignored". The CRD schema at v1.5.1 has no such field (its `spec` properties are `applicationRefs`, `commonUpdateSettings`, `imagesVerification` and `writeBackConfig`), and `docs/index.md` says CRs with it "will fail validation". The schema is what counts.

## The parts of an installation

```mermaid
flowchart LR
    subgraph CP["Cluster running Argo CD"]
        IU["argocd-image-updater-controller"]
        CR["ImageUpdater resources"]
        APP["Argo CD Applications"]
        SEC["Secrets: repo creds, pull secrets, cosign keys"]
        AC["Argo CD application controller"]
    end
    REG["Container registries"]
    GIT["Git server"]
    SCM["SCM API for pull requests"]
    HOOK["Registry webhooks"]
    IU -->|"watch, status"| CR
    IU -->|"list, update"| APP
    IU -->|"read"| SEC
    IU -->|"list tags, read manifests"| REG
    IU -->|"clone, commit, push"| GIT
    IU -->|"open PR or MR"| SCM
    HOOK -.->|"optional push trigger"| IU
    AC -->|"reconciles"| APP
    AC -->|"fetches desired state"| GIT
```

**Where it runs.** "The Argo CD Image Updater controller must be run in the same Kubernetes cluster where your Argo CD Application resources are managed." In a hub-and-spoke setup it runs on the hub with Argo CD, and the `ImageUpdater` resources live there too, never on the workload clusters (`docs/install/installation.md`, "Multi-Cluster Environments"; see [[03 - Hub-and-Spoke vs Instance per Cluster]]). It is a single Deployment, `argocd-image-updater-controller`, with `replicas: 1` in `config/manager/manager.yaml`. More replicas only add standbys, because leader election (lease ID `c21b75f2.argoproj.io`) keeps one active, and the cache warmer and webhook server run only on the leader (`NeedLeaderElection` returns true for both in `cmd/run.go`).

**What it talks to.** It talks to the Kubernetes API, not to the Argo CD API server or repo server: it lists and updates `Application` objects directly and reads Secrets for credentials. It talks to registries over the OCI Distribution API (the HTTP API container registries implement) to list tags and read manifests. With Git write-back it clones, commits and pushes with its own Git client, and with pull request mode it calls the GitHub, GitLab, Azure DevOps or Gitea API. With webhooks enabled it also listens for registry notifications.

**Namespace scope.** The `--watch-namespaces` flag (or `IMAGE_UPDATER_WATCH_NAMESPACES`, or the `watch.namespaces` key in `argocd-image-updater-config`) decides which namespaces the controller caches and watches. Empty means only the controller's own namespace, a comma-separated list means those namespaces, and `*` means the whole cluster (`getCacheOptions` in `cmd/run.go`). The recommended install puts the controller in the `argocd` namespace, where the default scope covers both the CRs and the Applications. Within that scope, each `ImageUpdater` only ever considers Applications in its own namespace: "Applications to update are considered only in the namespace that matches the ImageUpdater CR's `metadata.namespace` field" (`docs/index.md`). With Argo CD's Applications in any namespace ([[05 - Applications in Any Namespace]]) you therefore create one `ImageUpdater` per Application namespace and add those namespaces to the watch list.

**Its Kubernetes identity.** The shipped `config/install.yaml` gives the `argocd-image-updater-controller` ServiceAccount a `Role` named `argocd-image-updater-manager-role` (create events; full access to `imageupdaters`, their status and finalizers; `get`, `list`, `patch`, `update` and `watch` on `applications.argoproj.io`) and a second `Role` named `argocd-image-updater` with `get`, `list` and `watch` on all `secrets` and `configmaps` in its namespace. In the `argocd` namespace those Secrets include every Argo CD repository credential and cluster credential.

> [!danger] Image Updater bypasses Argo CD RBAC
> Because it writes `Application` objects through the Kubernetes API, Argo CD's own RBAC and the AppProject checks of the API server ([[02 - The RBAC Model and Policy Language]]) never see its changes. Its only limits are Kubernetes RBAC on `applications` and whatever its code chooses to change. The docs' claim that "RBAC authorization on Application resources etc. are fully supported" (`docs/index.md`) does not hold for these writes: at v1.5.1 the code has no path through the Argo CD API server. Sync windows still apply, because Argo CD performs the sync ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]).

## The ImageUpdater resource

An `ImageUpdater` says three things: which Applications, which images in them, and how to write a new version back.

- **`spec.applicationRefs[]`** (at least one, keyed by `namePattern`). Each entry selects Applications by a glob `namePattern` matched with Go's `filepath.Match` (so `*`, `?` and `[...]` work) and optional `labelSelectors` (standard `matchLabels` and `matchExpressions`). Each entry lists `images[]`, keyed by `alias`.
- **`images[]`.** `alias` (pattern `^[a-zA-Z0-9][a-zA-Z0-9-._]*$`) and `imageName`, the full image reference plus, optionally, a version constraint in the tag position, such as `registry.example.com/guestbook:~1.4`. Optional `manifestTargets` say where the image lives in the source (Helm parameter names, the Kustomize image name, or plugin environment variable names).
- **`commonUpdateSettings`** (strategy, `forceUpdate`, `allowTags`, `ignoreTags`, `pullSecret`, `platforms`), **`writeBackConfig`** (`method` and `gitConfig`) and **`imagesVerification`** (cosign key) can be set at the top of `spec`, on an `applicationRef`, and (except `writeBackConfig`) on an image. The more specific level wins, field by field. The write-back method is chosen "per Application, but not per image" (`docs/configuration/applications.md`).

**Choosing the rule for an Application.** When several `applicationRefs` in one CR could match, the controller sorts them by a specificity score and uses only the first match. `calculateSpecificity` in `pkg/argocd/argocd.go` gives 1,000,000 points to a pattern without wildcards (an exact name), one point per literal character after removing `[...]` sets, `*` and `?`, 10,000 points for having a label selector, and 100 more per `matchLabels` entry or `matchExpressions` entry. Each Application gets at most one rule from each CR.

> [!danger] Two CRs on one Application fight
> Specificity only works inside one CR. "If multiple CRs have `namePattern` rules that match the same application, they will continuously overwrite each other's changes, causing the application to "thrash" between different image versions." The documented workaround is to make sure "each application is only targeted by one `ImageUpdater` CR" (`docs/configuration/applications.md`).

**`useAnnotations`.** For fleets generated by ApplicationSets that already template the old annotations, an `applicationRef` can set `useAnnotations: true`. Then "all CR-based configuration is ignored (`images` including `manifestTargets` within each image, `commonUpdateSettings`, `writeBackConfig`)" and the controller reads `argocd-image-updater.argoproj.io/*` annotations from each matched Application; only `namePattern`, `labelSelectors` and `imagesVerification` still come from the CR. The CRD enforces that an entry without `useAnnotations: true` lists at least one image.

## One update cycle

```mermaid
sequenceDiagram
    participant Q as "Work queue"
    participant R as "ImageUpdaterReconciler"
    participant K as "Kubernetes API"
    participant Reg as "Registry"
    participant W as "Write-back target"
    Q->>R: "ImageUpdater key (new generation, requeue, or webhook)"
    R->>K: "set Reconciling=True"
    R->>K: "list Applications in the CR namespace"
    R->>R: "pick best applicationRef per Application, merge settings"
    loop "each Application, up to max-concurrent-apps in parallel"
        R->>R: "live images from status.summary.images"
        R->>Reg: "list tags, fetch metadata if the strategy needs it"
        R->>R: "choose newest allowed version, verify signature if configured"
        R->>W: "argocd: update Application spec, or git: commit and push (or open a PR)"
        R->>K: "Event ImagesUpdated on the Application"
    end
    R->>K: "status: counts, recentUpdates, Ready, Error, Reconciling=False"
    R->>Q: "requeue after --interval (default 2m)"
```

**What starts a cycle.** The reconciler is registered for `ImageUpdater` objects with `GenerationChangedPredicate`, so creating a CR or changing its `spec` starts a cycle at once, while status updates do not. After each cycle the reconciler returns `RequeueAfter: --interval`, so each CR is checked again two minutes (the default) after the previous check finished. The interval comes from `--interval`, `IMAGE_UPDATER_INTERVAL` or the `interval` key in the ConfigMap; below one minute the controller logs a warning that it "is not recommended to run below 1m0s". With webhooks enabled, a valid registry notification runs every CR at once, filtered to the images that match the pushed repository ([[03 - Registries and Authentication]]). `run --once` sets the interval to zero, processes each CR once and exits.

**Warm-up.** On start, the leader runs every CR once in dry-run mode with a concurrency of 1 to fill the registry metadata cache (`CacheWarmer.Start` in `cmd/run.go`). Until that finishes, reconciles are re-queued every 5 seconds and the leader's `/readyz` check fails with "cache is not yet warmed".

**Selecting Applications.** `FilterApplicationsForUpdate` lists all Applications in the CR's namespace, skips any whose source type is not Helm, Kustomize or Plugin (logging "skipping app ... because it's not of supported source type"), merges the three levels of settings, builds the write-back configuration, and parses the image list. Images whose strategy cannot work with their configured tag are dropped here, before any registry call.

**Live images only.** For each configured image, `UpdateApplication` first asks whether that image is running in the Application at all, comparing the full name including the registry ("`docker.io/some/image` and `quay.io/some/image` ... are not considered equal", `docs/basics/update.md`). The list of running images is `status.summary.images` on the Application. Argo CD fills it in `ApplicationTree.GetSummary` (`pkg/apis/application/v1alpha1/types.go` in argo-cd v3.6.3) from the `Images` of every node in the resource tree, and for Pods `populatePodInfo` (`controller/cache/info.go`) collects the `image` of every container and init container. So an image only counts as live if a Pod managed by the Application uses it right now. A Deployment scaled to zero, a CronJob between runs, or an image referenced only in a custom resource is invisible, and the image is skipped with "seems not to be live in this application". `forceUpdate: true` adds the configured image to the live list anyway; the docs give custom resources and PodTemplates as the reason to use it.

**Choosing and checking the new version.** The controller resolves the registry endpoint, applies credentials, lists the tags, filters them with `allowTags` and `ignoreTags`, and asks the update strategy for the newest allowed tag. If it differs from what runs, and the Application spec does not already contain it, an optional cosign signature check runs, and only then is the new image set on the in-memory copy of the Application. [[02 - Update Strategies and Write-Back Methods]] covers the strategies and [[03 - Registries and Authentication]] the registry side.

**Writing back.** After all images of one Application are processed, the changes are committed once, through one of two write-back methods. The `argocd` method, the default, "directly modifies the Argo CD Application resource" and is "pseudo-persistent": the change disappears if the Application is re-created or re-synced from Git. The `git` method "will create a Git commit in your Application's Git repository", either pushed to a branch or, with `gitConfig.pullRequest`, as a pull request (`docs/basics/update-methods.md`). Git write-back takes a per-repository mutex that lives for one CR's cycle, so two Applications of the same CR that share a repository never push at the same time. On success the controller records a Kubernetes Event with reason `ImagesUpdated` on the Application, with annotations naming each image and its old and new tag.

**Status.** At the start of a cycle the CR gets `Reconciling=True`. At the end, `updateStatusAfterReconcile` writes `observedGeneration`, `lastCheckedAt`, `applicationsMatched`, `imagesManaged`, and, if anything was updated, `lastUpdatedAt` and `recentUpdates` (one entry per alias and new version, with an `applicationsUpdated` count). `setCompletionConditions` then sets `Reconciling=False` (reason `Idle`) and one of three outcomes: `Ready=True`/`Error=False` (`ReconcileSucceeded`/`NoErrors`); `Ready=True` with `ReconcileCompletedWithErrors` plus `Error=True` with `PartialErrors` when some images or Applications failed; or `Ready=False` (`ReconcileFailed`) plus `Error=True` (`ReconcileError`) when the whole reconcile failed.

## How the change reaches the cluster

Image Updater's work ends at the write. What happens next is ordinary Argo CD.

- **`argocd` method.** The Application's `spec.source` changes (new Helm parameter, Kustomize image or plugin variable). Any update to an Application queues a refresh in the application controller, and `needRefreshAppStatus` sees "spec.source differs" and compares against freshly generated manifests ([[01 - Refresh, Hard Refresh and Sync]]). The app turns `OutOfSync`, and automated sync or a person deploys it.
- **`git` method.** A new commit lands on the branch the Application tracks. Argo CD notices it on the next poll or through a Git webhook ([[12 - Reconciliation Timing and Webhooks]]), regenerates manifests, and the default `.argocd-source-<appName>.yaml` override file (or the updated values file or `kustomization.yaml`) produces the new image ([[01 - Application Sources and Tool Detection]]). With pull request mode nothing deploys until someone merges.

That split is why the docs recommend the Git method whenever Applications are themselves in Git: "if you are managing Application in Git (i.e. in an app-of-apps setup), you most likely want to choose the Git write-back method" ([[02 - App of Apps and Cluster Bootstrapping]]). With the `argocd` method in an app-of-apps, the parent's sync, or self-heal on the parent, overwrites the child's spec and silently reverts every update.

## Trust boundaries

Image Updater sits between three groups of systems and holds credentials for all of them, so design its boundaries on purpose.

- **Who can create `ImageUpdater` resources** can change which image runs in any Application in that namespace, and, with the `git` method and the default `repocreds` credential source, can make the controller push with Argo CD's repository credentials to the repository named in `gitConfig.repository`. `getCredsFromArgoCD` in `pkg/argocd/gitcreds.go` looks the credentials up with `ArgocdDB.GetRepository(ctx, wbc.GitRepo, project)`, the same lookup Argo CD uses, which falls back to credential templates that match the URL ([[08 - Private Repositories and Credential Templates]]). Treat write access to `imageupdaters` like write access to Applications.
- **Secret references are pinned to the CR's namespace.** Since v1.3.0, `git:secret:<namespace>/<name>` and `pullSecret` references whose namespace differs from the CR's (Application's) namespace are rejected (`getCredsFromSecret` in `pkg/argocd/gitcreds.go`; the `pullSecret` check in `UpdateApplication`), and cosign keys are always read from that namespace.
- **The registry is an input you trust.** Whoever can push a tag that matches the policy decides what deploys next, unless signature verification is on ([[02 - Supply Chain and Source Integrity]]).
- **Multiple instances.** The docs allow several controllers in one cluster for separate teams, each in its own namespace with RBAC "set-up so that instances cannot interfere with each others managed resources", but they "should not operate on the same set of applications" (`docs/install/installation.md`).

## Example

A team runs the guestbook in `staging` as a Kustomize Application in the `argocd` namespace and wants every new `1.4.x` patch release written to the overlay's `kustomization.yaml` in Git, using a dedicated write credential.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-staging
  namespace: argocd
  labels:
    example.com/image-updates: "enabled"
spec:
  project: guestbook
  source:
    repoURL: https://git.example.com/platform/guestbook-config.git
    targetRevision: main
    path: envs/staging
  destination:
    name: staging
    namespace: guestbook
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
---
apiVersion: argocd-image-updater.argoproj.io/v1alpha1
kind: ImageUpdater
metadata:
  name: guestbook-staging
  namespace: argocd
spec:
  writeBackConfig:
    method: "git:secret:guestbook-git-writer"
    gitConfig:
      branch: main
      writeBackTarget: "kustomization"
  applicationRefs:
    - namePattern: "guestbook-staging"
      labelSelectors:
        matchLabels:
          example.com/image-updates: "enabled"
      images:
        - alias: guestbook
          imageName: "registry.example.com/guestbook:~1.4"
          commonUpdateSettings:
            updateStrategy: semver
            pullSecret: "pullsecret:argocd/registry-example-pull"
```

The controller's global settings live in its ConfigMap. Keys map to flags through environment variables in `config/manager/manager.yaml` (for example `interval` to `IMAGE_UPDATER_INTERVAL`, `git.user` to `GIT_COMMIT_USER`).

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-image-updater-config
  namespace: argocd
data:
  interval: "5m"
  log.level: "info"
  max_concurrent_apps: "10"
  git.user: "image-updater"
  git.email: "image-updater@example.com"
```

What happens: every five minutes the controller lists Applications in `argocd`, matches `guestbook-staging`, and checks that `registry.example.com/guestbook` is running in it. It lists tags with the `registry-example-pull` pull secret, picks the highest `1.4.x`, clones `guestbook-config` with the `guestbook-git-writer` Secret, runs the equivalent of `kustomize edit set image` in `envs/staging`, commits as `image-updater <image-updater@example.com>` and pushes to `main`. Argo CD sees the commit and syncs `staging`.

> [!info] Built from
> `docs/configuration/applications.md`, `docs/basics/update-methods.md` ("Git Write-Back Target", "Specifying Git credentials"), `docs/configuration/images.md` ("Specifying pull secrets"), `config/manager/manager.yaml` and `api/v1alpha1/imageupdater_types.go` in argocd-image-updater v1.5.1. Not executed for this book.

## Under the hood

In the order the code runs, all in argocd-image-updater at v1.5.1:

1. **`cmd/run.go`, `newRunCommand`.** Parses flags (defaults: `--interval` 2m, `--max-concurrent-apps` 10, `--max-concurrent-reconciles` 1, `--health-probe-bind-address` `:8081`, `--metrics-bind-address` `0`, `--leader-election` true, `--warmup-cache` true, `--git-commit-user` `argocd-image-updater`, `--git-commit-email` `noreply@argoproj.io`). Calls `SetupCommon` (`cmd/common.go`), which parses the commit message template, loads `registries.conf` from `/app/config/registries.conf`, builds a Kubernetes client, and creates one shared Argo CD `SettingsManager` and `ArgoDB` (`util/db` from argo-cd) for repository credential lookups. It then builds the controller-runtime manager with `getCacheOptions`, adds the `CacheWarmer` and, if enabled, the `WebhookServerRunnable`, and calls `SetupWithManager`.
2. **`internal/controller/imageupdater_controller.go`, `Reconcile`.** Waits for the warm-up (re-queue after 5 seconds), fetches the CR, adds or handles the finalizer `resources-finalizer.argocd-image-updater.argoproj.io` (on deletion it removes the CR's metrics series), calls `setReconcilingStatus`, `RunImageUpdater` and `updateStatusAfterReconcile`, and returns `RequeueAfter: CheckInterval`.
3. **`internal/controller/reconcile.go`, `RunImageUpdater`.** Calls `FilterApplicationsForUpdate`, then runs `UpdateApplication` for each Application in a goroutine bounded by a semaphore of `MaxConcurrentApps` (1 and dry-run during warm-up). Totals and change lists are aggregated and the `Processing results: applications=... images_considered=... images_skipped=... images_updated=... errors=...` line is logged.
4. **`pkg/argocd/argocd.go`, `FilterApplicationsForUpdate`.** Pre-validates every `namePattern` with `filepath.Match`, lists Applications with `ctrlclient.InNamespace(cr.Namespace)`, sorts `applicationRefs` with `sortApplicationRefs`, and for each Application takes the first rule whose pattern and labels match. It merges settings (`mergeCommonUpdateSettings`, `mergeImagesVerification`, `mergeWBCSettings`), builds the write-back configuration (`newWBCFromSettings`) and calls `processApplicationForUpdate`, which checks `IsValidApplicationType` and runs `parseImageList`.
5. **`pkg/argocd/update.go`, `UpdateApplication`.** Builds the live list with `GetImagesFromApplication` (from `Status.Summary.Images`, plus `forceUpdate` images). For each configured image: `ContainsImage`, `registry.GetRegistryEndpoint`, the cross-namespace `pullSecret` check, `SetEndpointCredentials`, `GetTags` (retried once on a 401 or 403), `GetNewestVersionFromTags`, `needsUpdate`, `getAppImage` (skip if already set), `image.VerifyWithPublicKey` if verification is on, then `setAppImage`. Images already at the newest version are also re-set, "so that we correctly marshal out the parameter overrides to include all images".
6. **`commitChangesLocked` and `commitChanges`.** Take the repository mutex for Git, reserve the pull request target key so that Applications sharing one write-back target open one pull request per cycle, and dispatch: `ArgoCDK8sClient.UpdateSpec` for the `argocd` method, or `commitChangesGit` or `commitChangesPR` with `writeOverrides` or `writeKustomization` for Git.
7. **Event and status.** `KubeClient.CreateApplicationEvent` with reason `ImagesUpdated` (source component `ArgocdImageUpdater`) unless `--disable-kube-events`; then `buildRecentUpdates` and `setCompletionConditions` in `internal/controller/status.go`.

`ArgoCDK8sClient.UpdateSpec` deserves a closer look. Inside `retry.RetryOnConflict` it re-reads the Application, assigns `app.Spec = *spec.Spec` (the whole spec as the controller computed it from the copy it listed at the start of the cycle), and calls `Update`. A conflict therefore makes it retry with the latest `resourceVersion`, but it still writes its own copy of the entire spec, so an unrelated spec change made between the list and the write is overwritten. Keep other writers away from Applications that use the `argocd` method, or use the `git` method.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Nothing is ever updated; log says the image "seems not to be live in this application" | The image is not in `status.summary.images`: no running Pod uses it, the registry part of the name differs, or it is only referenced by a custom resource | Match `imageName` exactly, including the registry; set `forceUpdate: true` for images without running Pods |
| `applicationsMatched: 0` | The CR is in a different namespace from the Applications, or the namespace is outside `--watch-namespaces` | Put the CR in the Applications' namespace and add it to the watch list with the matching Role |
| An Application flips between two versions every cycle | Two `ImageUpdater` CRs match it | Ensure exactly one CR targets each Application |
| Updates vanish minutes after being applied | `argocd` write-back on an Application that is itself managed from Git (app-of-apps, ApplicationSet) | Use the `git` write-back method |
| `skipping app ... because it's not of supported source type` | Directory or Jsonnet source | Use Kustomize, Helm or a plugin; plain YAML is not supported |
| Rolled-back release is re-deployed | Image Updater "does not honor the rollback status" | Pin the version with `ignoreTags` or a tighter constraint, or pause the CR, before rolling back |
| An unrelated edit to an Application spec is lost | `UpdateSpec` writes the whole spec from the cycle's earlier copy | Do not mix `argocd` write-back with other spec writers; prefer `git` write-back |
| No conditions appear on any CR after a restart, and the readiness probe fails | Cache warm-up still running or failing on the leader | Check `warmup-cache` logs; registry credentials errors make warm-up slow |
| Fields you never set block inheritance from the CR's top level | Resource created with v1.0.0 to v1.3.x CRDs, which stored `updateStrategy: semver` and `forceUpdate: false` | Remove the stored fields or re-create the CR after upgrading CRDs |
| CR with `spec.namespace` rejected | Field removed in v1.2.0 | Delete the field and place the CR in the Applications' namespace |

## Debugging

- **CR status.** `kubectl -n argocd get imageupdater` prints `APPS`, `IMAGES`, `LAST CHECKED` and `READY` (printer columns from the CRD). `kubectl -n argocd get imageupdater guestbook-staging -o yaml` shows `conditions` (`Ready`, `Reconciling`, `Error` with the reasons above) and `recentUpdates`.
- **Events on the Application.** `kubectl -n argocd get events --field-selector involvedObject.name=guestbook-staging` shows `ImagesUpdated` events with message "Successfully updated application 'guestbook-staging'".
- **Controller logs.** `kubectl -n argocd logs deploy/argocd-image-updater-controller`. Per cycle: `Starting image update cycle, considering N application(s) for update` and `Processing results: ...`. Per image (with `log.level: debug`): `Considering this image for update`, `Image '...' seems not to be live in this application, skipping`, `No suitable image tag for upgrade found in list of available tags.`. On a change: `Setting new image to ...`, `Committing N parameter update(s) for application ...`, `Successfully updated the live application spec`. Selection problems: `skipping app ... because it's not of supported source type`, `invalid application name pattern`. `log.level: trace` adds `Resulted Image Updater object: ...` with the merged configuration for each Application.
- **Dry run.** `--dry-run` computes everything without writing; `run --once` processes each CR once and exits, useful against a test cluster.
- **Registry query without the controller.** `argocd-image-updater test registry.example.com/guestbook --semver-constraint '~1.4' --update-strategy semver` shows which tag a policy would pick ([[03 - Registries and Authentication]]).
- **Metrics** (when enabled; the shipped install serves them on `:8443` over HTTPS): `argocd_image_updater_applications_watched_total` and `argocd_image_updater_images_watched_total` (gauges), `argocd_image_updater_images_updated_total` and `argocd_image_updater_images_errors_total` (counters), each labelled `image_updater_cr_name` and `image_updater_cr_namespace`. The docs note that `argocd_image_updater_k8s_api_requests_total`, `argocd_image_updater_k8s_api_errors_total`, `argocd_image_updater_registry_requests_total` and `argocd_image_updater_registry_requests_failed_total` are defined but "either not populated with data or have been temporarily disabled" (`docs/install/installation.md`). Alert on `increase(argocd_image_updater_images_errors_total[30m]) > 0`.

## When to use Image Updater

| Situation | Use | Why |
|---|---|---|
| Many services, frequent image releases, version policy (semver ranges, digests) applies uniformly | Image Updater with `git` write-back | One controller owns registry polling, policy and Git writes |
| Image versions must change only after review | Image Updater with `gitConfig.pullRequest`, or CI opening pull requests | The pull request is the gate |
| CI already knows the exact digest it built and tested | CI writes the digest to Git ([[04 - Promotion Pipelines]]) | No polling, the commit links build and deploy directly |
| Applications are plain YAML directories | CI edits, or move to Kustomize | Image Updater supports only Helm, Kustomize and plugins |
| Several artifacts (image, chart, config) must move together through stages | A promotion tool or a CI pipeline | Image Updater moves one image version per Application, not bundles |
| Applications created imperatively in the UI or CLI, nothing in Git | `argocd` write-back | The docs call it "most suitable for Applications also created imperatively" |
| You cannot accept a controller that holds repository write credentials and bypasses Argo CD RBAC | CI-driven commits with scoped tokens | Keeps write power in pipelines you already govern |

## Sources

- argocd-image-updater v1.5.1 docs: `docs/index.md` (overview, limitations, namespace field removal, CRD defaults warning), `docs/basics/update.md`, `docs/basics/update-methods.md`, `docs/configuration/applications.md`, `docs/configuration/images.md`, `docs/configuration/migration.md`, `docs/install/installation.md`: https://github.com/argoproj-labs/argocd-image-updater/tree/v1.5.1/docs
- argocd-image-updater `api/v1alpha1/imageupdater_types.go` at v1.5.1 (`ImageUpdaterSpec`, `ApplicationRef`, `ImageConfig`, `CommonUpdateSettings`, `WriteBackConfig`, `ImageUpdaterStatus`) and `config/crd/bases/argocd-image-updater.argoproj.io_imageupdaters.yaml`
- argocd-image-updater `cmd/run.go` at v1.5.1: `newRunCommand`, `getCacheOptions`, `controllerNamespace`, `CacheWarmer.Start`, `WebhookServerRunnable`; `cmd/common.go`: `SetupCommon`
- argocd-image-updater `internal/controller/imageupdater_controller.go` (`Reconcile`, `SetupWithManager`), `internal/controller/reconcile.go` (`RunImageUpdater`, `ProcessImageUpdaterCRs`), `internal/controller/status.go` (`setReconcilingStatus`, `updateStatusAfterReconcile`, `buildRecentUpdates`, `setCompletionConditions`) at v1.5.1
- argocd-image-updater `pkg/argocd/argocd.go` at v1.5.1: `ArgoCDK8sClient.UpdateSpec`, `calculateSpecificity`, `sortApplicationRefs`, `FilterApplicationsForUpdate`, `mergeWBCSettings`, `newWBCFromSettings`, `parseImageList`, `GetImagesFromApplication`, `getApplicationSourceType`
- argocd-image-updater `pkg/argocd/update.go` (`UpdateApplication`, `needsUpdate`, `commitChangesLocked`, `commitChanges`), `pkg/argocd/gitcreds.go` (`getGitCredsSource`, `getCredsFromArgoCD`, `getCredsFromSecret`), `pkg/argocd/types.go` (`SyncIterationState`), `pkg/kube/kubernetes.go` (`CreateApplicationEvent`), `pkg/metrics/metrics.go` at v1.5.1
- argocd-image-updater `config/install.yaml`, `config/manager/manager.yaml`, `config/rbac/role.yaml`, `config/default/manager_metrics_patch.yaml` at v1.5.1
- argocd-image-updater v0.19.0 `cmd/run.go` (flags of the annotation-based release): https://github.com/argoproj-labs/argocd-image-updater/blob/v0.19.0/cmd/run.go
- argocd-image-updater GitHub release notes v1.0.0 to v1.5.1: https://github.com/argoproj-labs/argocd-image-updater/releases (read 2026-11-30)
- argocd-image-updater GitHub security advisories: `https://api.github.com/repos/argoproj-labs/argocd-image-updater/security-advisories` returned no published advisories (read 2026-11-30)
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationTree.GetSummary`; `controller/cache/info.go`: `populatePodInfo`; `controller/appcontroller.go`: application informer `UpdateFunc`, `needRefreshAppStatus`
- `argo-cd` `docs/user-guide/parameters.md` at v3.6.3 ("Store Overrides In Git")

## Key takeaways

- Image Updater changes an Application's desired state when a registry has a newer allowed image; Argo CD does the deploying.
- v1.x is configured with `ImageUpdater` resources. Each one selects Applications in its own namespace by glob and labels, with settings merged from CR, `applicationRef` and image level.
- It talks to the Kubernetes API, registries, Git and SCM APIs, never to the Argo CD API server, so Argo CD RBAC does not govern its writes.
- An image is only considered if a running Pod of the Application uses it (`status.summary.images`), unless `forceUpdate` is set.
- Each CR is re-checked `--interval` (default 2 minutes) after its last cycle, or at once on a spec change or a matching registry webhook.
- Use the `git` write-back method whenever Applications are themselves managed from Git; the `argocd` method is pseudo-persistent.
- Its Kubernetes identity can read every Secret in its namespace and update every Application in scope; whoever can write `ImageUpdater` resources borrows that power.

## Common misconceptions

- **"Image Updater edits my Deployment manifests."** It changes source parameters, an override file, a values file or a `kustomization.yaml`; the manifests are rendered by Argo CD.
- **"It goes through Argo CD, so Argo CD RBAC applies."** At v1.5.1 it writes Applications through the Kubernetes API only.
- **"It updates any image I list."** Only images it can see running in the Application, unless `forceUpdate` is set.
- **"Specificity rules resolve overlaps between CRs."** They only order rules inside one CR. Two CRs matching one Application thrash.
- **"v1.x still reads the old annotations."** Only for `applicationRefs` that set `useAnnotations: true`, and then all CR-side image and write-back settings are ignored.
- **"Running two replicas doubles throughput."** Leader election keeps one active controller.

## Self-check questions

1. Name three things Image Updater deliberately does not do.
2. An `ImageUpdater` lives in `team-a` and has `namePattern: "*"`. The controller runs in `argocd` with default flags. Which Applications does it update?
3. One CR has `applicationRefs` with `namePattern: "guestbook-*"` plus a one-label selector, and `namePattern: "guestbook-staging"`. Which rule applies to `guestbook-staging`, and why?
4. A Deployment is scaled to zero during a maintenance window. A new allowed tag is pushed. What does Image Updater do, and how would you change that?
5. Why can an update made with the `argocd` method disappear without anyone touching the Application?
6. Which conditions and reasons does the CR show when one of five Applications fails registry authentication?
7. Why does a write by Image Updater not appear in Argo CD's audit of API calls, and what does govern it?

> [!success]- Answers
> 1. It does not edit manifests (it changes source parameters or override files), does not deploy (Argo CD syncs), does not support Applications outside Argo CD or plain directory sources, and does not honour rollbacks.
> 2. None. The controller watches only its own namespace by default, so it never sees the CR in `team-a`. With `team-a` added to `--watch-namespaces` (and a Role there), the CR would consider only Applications in `team-a`, never in `argocd`.
> 3. `guestbook-staging`: an exact name scores 1,000,000 plus its literal characters, while the glob with one label scores 10,000 + 100 + 10 literal characters. The exact match sorts first and is the only rule applied.
> 4. No Pods use the image, so it is missing from `status.summary.images` and the image is skipped as "not live". Setting `forceUpdate: true` adds it to the live list so the update happens anyway.
> 5. The method writes only to the live Application object. If the Application is managed from Git (app-of-apps or an ApplicationSet), the next sync or self-heal of the parent restores the spec from Git, and a re-created Application loses it too.
> 6. `Ready=True` with reason `ReconcileCompletedWithErrors`, `Error=True` with reason `PartialErrors`, and `Reconciling=False` with reason `Idle`.
> 7. It uses the Kubernetes API with its ServiceAccount, not the Argo CD API server, so Argo CD's RBAC and API audit never see it. Kubernetes RBAC on `applications.argoproj.io` (and the Kubernetes audit log) governs and records it.

## Exercises

1. Read `calculateSpecificity` and `sortApplicationRefs` in `pkg/argocd/argocd.go` at v1.5.1. Predict the order of `app-*`, `app-prod-*` with two `matchLabels`, `app-[0-9]` and `app-1`, then check your answer against the scoring rules.
2. Read `GetSummary` in argo-cd's `types.go` and `populatePodInfo` in `controller/cache/info.go` at v3.6.3. List three workload shapes whose images never reach `status.summary.images` and decide, for each, whether `forceUpdate` is a safe answer.
3. Design the namespaces, `--watch-namespaces` value, Roles and `ImageUpdater` placement for three teams that each own an Application namespace under Applications in any namespace. Say who may create `ImageUpdater` resources and why.
4. Read `ArgoCDK8sClient.UpdateSpec`. Write the sequence of events in which a person changes `spec.syncPolicy` on an Application while a cycle with the `argocd` method is running, and say what ends up stored.
5. Using the v0.19.0 and v1.5.1 `cmd/run.go`, write the upgrade checklist for a team moving from annotations to `ImageUpdater` resources, including flags that no longer exist.

## What changed in your mental model?

Before: Image Updater is a plugin inside Argo CD that bumps image tags. After: it is a separate controller with its own CRD, its own Kubernetes identity and its own Git and registry credentials, that changes desired state and then steps back. It sees only running images, acts per namespace, writes either to the live Application or to Git, and is governed by Kubernetes RBAC rather than Argo CD RBAC. Its configuration moved from annotations to `ImageUpdater` resources in v1.0.0, and its defaults kept tightening through v1.4.0.

## Can you explain this to a teammate?

A teammate says: "Let's install Image Updater, point one `ImageUpdater` with `namePattern: "*"` at the `argocd` namespace and leave the defaults." In two minutes, explain what the defaults mean (which namespace, which write-back method, which credentials), what goes wrong with app-of-apps, and what you would change before turning it on.

## Red-team this design

> The platform team installs Image Updater with `--watch-namespaces="*"` and a ClusterRole so every team can create `ImageUpdater` resources in their own namespace. They keep the shipped Role that reads all Secrets in `argocd`. Teams use the default `repocreds` credential source with `gitConfig.repository` pointing at their own repositories. One central CR in `argocd` with `namePattern: "*"` and `forceUpdate: true` keeps shared add-ons current, using the `argocd` method because "the add-on Applications are generated by an ApplicationSet anyway".

What can go wrong?

> [!success]- Discussion
> - **Borrowed credentials:** with `repocreds`, a team's CR makes the controller push with Argo CD's credentials for whatever URL it names in `gitConfig.repository`, including other teams' repositories covered by an unscoped credential template. Use `git:secret:<name>` per team with a token scoped to that team's repository, and keep Argo CD's own repository credentials read-only.
> - **Cluster-wide reach:** the controller can update every Application in the cluster. A bug or a hostile CR in any namespace has that blast radius. Prefer an explicit namespace list and per-namespace Roles.
> - **`namePattern: "*"` overlaps:** the central CR matches the teams' Applications in `argocd` too if any exist there, so two CRs can thrash on one Application.
> - **`forceUpdate: true` everywhere:** images that are not running are updated anyway, including ones that were removed from an Application on purpose, so stale entries can be written into sources that no longer use them.
> - **`argocd` method on ApplicationSet-generated Applications:** the ApplicationSet controller rewrites the Application spec from its template, so updates are reverted, and the `UpdateSpec` whole-spec write can also clobber the generator's changes. Use `git` write-back to the source the template points at.

## Common interview and system-design question

*"How would you automate image updates in an Argo CD setup without breaking GitOps?"* A strong answer keeps Git as the source of truth: Image Updater (or CI) writes the new version to Git, and Argo CD deploys it. It describes the `ImageUpdater` resource (namespace-scoped selection, version constraints, strategies), picks `git` write-back, optionally with pull requests as a gate, and explains why the `argocd` method is unsafe with app-of-apps. Strong candidates mention that only running images are considered, that the controller bypasses Argo CD RBAC and holds repository write credentials, how they would scope those credentials, how they would verify image signatures, and that Image Updater ignores rollbacks, so rollback needs a version pin.

## What to build next

Read [[02 - Update Strategies and Write-Back Methods]] to see how the controller picks a version (`semver`, `newest-build`, `alphabetical`, `digest`, `calver`) and exactly what each write-back method writes, file by file.

**Next:** [[02 - Update Strategies and Write-Back Methods]]
