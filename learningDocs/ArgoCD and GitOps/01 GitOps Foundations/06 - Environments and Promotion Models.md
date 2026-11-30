#argocd #gitops #promotion #repo-layout

# Environments and promotion models

> [!abstract] What you will learn
> - What an "environment" is in a GitOps system: a desired-state location, a destination and the Application that joins them, and why environments should differ only in deliberate ways.
> - What promotion means precisely (changing the next environment's desired state to match what was validated in the previous one) and how it differs from deployment.
> - The promotion models in use with Argo CD, compared: editing per-environment directories, moving a version pin, pinning `targetRevision` per environment, environment branches, rendered manifests with the source hydrator, staged rollout of one commit with ApplicationSet progressive syncs, and dedicated promotion tools.
> - What to promote (immutable artifacts such as image digests, not mutable tags) and how to gate a promotion with review, checks, health in the previous environment and sync windows.
> - How rollback works in each model, and why `argocd app rollback` is refused when automated sync is on.
> - Where the moving parts live in the Argo CD source at v3.6.3: the source hydrator and commit server, and the ApplicationSet RollingSync strategy.

## The problem

Asha's change to the guestbook service has been running in `staging` for a day and looks good. Now it should go to `prod`. In her team's repository the two environments are directories ([[05 - Repository Layouts]]), and "promoting" has so far meant copying files from `envs/staging` to `envs/prod` by hand. Last month that copied a debug log level into production. The month before, someone hot-fixed `prod` directly and the next copy from staging silently reverted the fix. Nobody can answer "what exactly is different between staging and prod right now?" without a long diff full of noise.

GitOps tells you that every environment has a declared desired state in Git. It does not tell you how a change should move from one environment's desired state to the next. The Kargo documentation puts it bluntly: "GitOps provides no specific guidance, however, on how desirable changes can be propagated from the desired state of one stage in an application's lifecycle to the desired state of the next." This chapter fills that gap: what to promote, the models for doing it, how to gate it, and what Argo CD offers for each.

## What an environment is

In an Argo CD setup an environment is three things joined together:

| Part | Example for `guestbook` in `prod` |
|---|---|
| A desired-state location | `platform/guestbook-config`, path `apps/guestbook/envs/prod`, revision `refs/heads/main` |
| A destination | Cluster `prod`, namespace `guestbook` |
| The Application that joins them, with its policy | `guestbook-prod`: project `guestbook`, sync policy, sync windows |

Environments should differ in two kinds of things only:

- **Intended configuration differences**: replica counts, resource limits, hostnames, external endpoints, feature flags that are deliberately different.
- **Versions in flight**: the artifact versions and configuration changes that have reached one environment but not yet the next.

Everything else should be identical, ideally by construction: shared through a base, a chart or a component rather than copied. Then the diff between two environment directories reads as "these are the intended differences, plus what is being promoted", and a reviewer can see both.

## What promotion is

Promotion is a change to the desired state of the next environment that makes it match, in some respect, what was validated in the previous one. In a GitOps system that change is a Git commit (or an edit to an Application that is itself in Git), and Argo CD then deploys it like any other change ([[04 - Git as the Source of Truth]]). Kargo's docs draw the same line: "Promotions focus on propagating changes to the _desired state_ of each stage in your application's lifecycle. The job of _deploying_ ... is left to a GitOps agent like Argo CD."

Three questions define a promotion model:

1. **Unit.** What moves: an image, a chart version, a configuration change, a whole Git commit, a bundle of several of these?
2. **Mechanism.** Who or what writes the change into the next environment's desired state: a person, CI, a controller?
3. **Gate.** What must be true before it moves: a review, passing checks, healthy in the previous environment, inside a change window?

```mermaid
flowchart LR
    B["CI builds image<br/>registry.example.com/guestbook@sha256:..."] --> S["Commit to envs/staging"]
    S --> AS["Argo CD syncs staging"]
    AS --> V{"Gate: healthy in staging,<br/>checks pass, review"}
    V -->|"promote: commit to envs/prod"| P["envs/prod updated"]
    P --> AP["Argo CD syncs prod"]
    V -->|"fail"| X["Stop; fix forward or revert staging"]
```

## Promote immutable things

The unit you promote must mean the same thing in every environment. A mutable image tag (`:1.4`, `:latest`, `:staging`) does not: the registry can re-point it between the staging test and the prod rollout, and Argo CD sees no diff when that happens ([[04 - Git as the Source of Truth]], "Where immutability leaks out of Git"). Promote:

- **Images by digest** (`@sha256:...`), or by a tag your registry enforces as immutable.
- **Charts by exact version**, with dependencies locked.
- **Configuration by commit**: the same base at the same revision, with only the environment overlay differing.

"Rebuild for prod" breaks the chain entirely: the artifact running in prod was never tested. Build once, promote the same digest.

## The promotion models

### 1. Edit the next environment's directory

Environments are directories on one branch. A promotion is a pull request that changes `envs/prod` to carry what `envs/staging` already has: usually one line (an image digest or chart version), sometimes a configuration change.

- **Unit:** whatever the pull request changes. **Mechanism:** a person or a CI job opening the pull request. **Gate:** review and status checks on the pull request, plus whatever the CI job checked before opening it.
- **Strengths:** explicit, reviewable, revertible; nothing beyond Git and Argo CD. Hotfixes go into `envs/prod` directly and are visible in the tree.
- **Weaknesses:** someone must keep the environments from drifting (a change made to staging must eventually be made to prod, or deliberately not); manual copying is error-prone.

This is the default model for most teams, and the rest of this list are variations on what writes the change and how much moves at once.

### 2. Move only a version pin

A refinement of model 1: each environment's overlay or values file holds a small, well-known version field, and promotion changes only that field. Kustomize's `images` entry (`newTag` or `digest`) or a Helm values key such as `image.tag` are the usual places.

- **Mechanism options:** CI (`kustomize edit set image` in the target directory, then a pull request, as in [[03 - Push vs Pull Delivery]]); or Argo CD Image Updater, which watches a registry and writes new versions back ([[01 - Image Updater Architecture]]).
- **Image Updater write-back:** its `git` method "will create a Git commit in your Application's Git repository", optionally as a pull request; its `argocd` method "directly modifies the Argo CD *Application* resource" and the docs call it "pseudo-persistent": changes vanish if the Application is re-created or re-synced from Git (`docs/basics/update-methods.md` in argocd-image-updater v1.5.1). For promotion, use the `git` method, so the promotion is a commit ([[02 - Update Strategies and Write-Back Methods]]).
- **Strengths:** small diffs, easy automation, configuration and version changes kept apart. **Weakness:** configuration changes still need model 1.

### 3. Pin `targetRevision` per environment

Instead of separate directories holding separate versions, every environment reads the same path at a different Git revision: staging tracks `refs/heads/main`, prod tracks a tag or a commit SHA. Promotion changes prod's `targetRevision` (or creates the tag a semver range matches).

- **Unit:** the whole repository snapshot at that revision. **Mechanism:** an edit to the prod Application (kept in a separate, more tightly controlled repository) or creating a tag.
- **Strengths:** everything that reaches prod was exactly what staging ran; no copying.
- **Weaknesses:** environment-specific differences still need directories or values files at that revision; a hotfix for prod must go through `main` and then be tagged, carrying everything else on `main` with it; and Applications on different revisions of one repository serialise on the repo-server's lock ([[05 - Repository Layouts]], Under the hood).

### 4. Environment branches (avoid)

One long-lived branch per environment, promoted by merging. A merge carries every commit not yet on the target, environment-specific commits must never be merged back, and branches drift. [[05 - Repository Layouts]] compares this with directories in detail. It survives in practice because "promotion is a merge" sounds simple; the operational reality is not.

### 5. Rendered manifests with the source hydrator (Beta)

The *rendered manifest pattern* separates the *dry* configuration humans write (Helm, Kustomize, plain YAML) from the *hydrated* output that is actually applied. The source hydrator, Beta at v3.6.3 (`docs/operator-manual/feature-maturity.md`), lets Argo CD itself render the dry source and "push the hydrated manifests to git before syncing them to the cluster" (`docs/user-guide/source-hydrator.md`). Each environment's Application names a dry source and a `syncSource` branch and path, such as `environments/prod`; Argo CD writes rendered manifests there and syncs from it.

Promotion gating comes from `hydrateTo`: with it set, Argo CD pushes the rendered manifests to a *staging* branch (for example `environments/prod-next`) and "will not sync the changes until something moves them to the `environments/prod` branch". The docs suggest a pull request from the `hydrateTo` branch to the sync branch as the gate, and are explicit that Argo CD "will not create a PR or otherwise facilitate moving those changes".

- **Unit:** the fully rendered manifests for one dry commit. **Mechanism:** Argo CD renders and commits; your tooling moves the commit to the sync branch. **Gate:** the pull request, which shows the exact rendered diff.
- **Strengths:** reviewers see the real YAML that will be applied, not a values change whose effect they must imagine; rendering happens once per dry commit; hydrated history is an audit log of applied manifests.
- **Weaknesses:** Beta; needs the commit server and a `repository-write` credential; rendering must be deterministic (the docs list unpinned chart dependencies, `randAlphaNum`, `lookup`, plugins that read external state and unpinned remote bases as non-deterministic); verification of the dry commit's signatures by the hydrator and signing of hydrated commits are each Alpha at v3.6.3 ("Alpha (Since v3.5)" and "Alpha (Since v3.6)" in the same doc).

Note that these per-environment branches are *output*, written only by Argo CD and protected so nobody else pushes to them, which is what makes them unlike model 4. [[09 - The Source Hydrator]] covers the hydrator in depth.

### 6. One commit, staged rollout (ApplicationSet progressive syncs, Beta)

Sometimes the right unit is "this change, everywhere, but in order": a shared base or an add-on that should reach `dev` clusters first, then `staging`, then `prod`. ApplicationSet progressive syncs, Beta at v3.6.3, do this with the `RollingSync` strategy: Applications generated by one ApplicationSet are grouped into steps by label `matchExpressions`, and "All Applications in each group must become Healthy before the ApplicationSet controller will proceed to update the next group" (`docs/operator-manual/applicationset/Progressive-Syncs.md`). A step can limit how many Applications update at once with `maxUpdate`.

- **Unit:** one Git commit that changes several environments. **Mechanism:** the ApplicationSet controller syncs each step. **Gate:** health of the previous step, and sync windows. The docs say "a RollingSync will respect sync windows just as if a user had clicked the "Sync" button", but in code RollingSync operations are marked automated (`applicationset/progressivesync/progressive_sync.go` `syncApplication`), so a deny window with `manualSync: true` still blocks them (`controller/sync.go` `syncWindowPreventsSync`); see [[07 - Progressive Syncs]].
- **Strengths:** no copying at all; fleets of clusters roll in waves.
- **Weaknesses:** the desired state of `prod` changes in Git at the same moment as `dev`'s; only the *sync* is staged. A reader of Git sees prod's new desired state before prod runs it, and `prod` shows `OutOfSync` until its step arrives. RollingSync also "will force all generated Applications to have autosync disabled", so self-heal is off for those Applications, and the gate is health only, with no human approval. [[07 - Progressive Syncs]] covers the details.

### 7. Dedicated promotion tools

When promotions involve many services, several artifacts that must move together, and approval workflows, teams add a tool whose job is promotion. Argo CD Image Updater (model 2) is the Argo project's tool for image versions. Kargo, from Akuity, is not an Argo project; at v1.11.12 it describes itself as "a Kubernetes-native continuous promotion platform that orchestrates the movement of artifacts through environments in GitOps workflows". Its *warehouses* watch repositories and package new revisions of images, charts and Git commits into *freight* ("boxes containing multiple artifacts"), which moves through linked *stages*, while Argo CD remains the agent that deploys each stage's desired state. Module 06 compares these designs in [[04 - Promotion Pipelines]] and [[02 - Environment Promotion Patterns]].

### The models side by side

| Model | Unit | What writes the change | Natural gate | Rollback | Main risk |
|---|---|---|---|---|---|
| 1. Edit directories | Any change | Person or CI pull request | Review, checks | Revert the commit | Drift between environments, copy mistakes |
| 2. Version pin | Image or chart version | CI or Image Updater (`git` write-back) | Review or policy | Revert the pin | Config changes need another path |
| 3. `targetRevision` per env | Whole repo snapshot | Edit to prod Application, or a tag | Review of the Application repo, tag protection | Point back to the previous revision | Hotfix path; repo-server serialisation |
| 4. Env branches | Merge of many commits | Person merging | Review of a big merge | Revert the merge | Unintended changes ride along |
| 5. Hydrator with `hydrateTo` (Beta) | Rendered manifests of a dry commit | Argo CD renders, your tooling moves | Pull request with the rendered diff | Revert on the sync branch | Beta; determinism required |
| 6. RollingSync (Beta) | One commit for all envs | ApplicationSet controller | Health of previous step | Revert the commit (all envs) | Git shows prod's state before prod runs it; no human gate |
| 7. Promotion tool | Bundle of artifacts | The tool | Tool's verification and approval | Promote previous freight or version | Another system to secure and run |

## Gating a promotion

Gates layer. Use the cheapest ones that give you confidence, at the points where a mistake is expensive.

- **Review and status checks on the pull request** that changes the next environment. With automated sync, the merge is the deployment, so this is the main human gate. Required checks can include a render of the target directory and a diff against what is live (`argocd app diff --revision` or `argocd app manifests --revision`).
- **Health in the previous environment.** Argo CD's health status ([[09 - Health Assessment and Lua Health Checks]]) is a signal a promotion job or RollingSync can wait on; `argocd app wait guestbook-staging --health` is the CLI form.
- **Progressive delivery inside an environment.** A canary with automated analysis ([[03 Argo Rollouts/_landing|Argo Rollouts]]) catches what staging could not, with production traffic.
- **Sync windows** on the AppProject. They affect "both manual and automated syncs but allow an override for manual syncs", and a matching active `deny` window overrides any `allow` (`docs/user-guide/sync_windows.md`; [[08 - Selective Sync, Sync Windows and Skip Reconcile]]). Remember a window blocks the *sync*, not the merge: a change merged during a deny window deploys when the window ends.
- **Manual sync in production** is a valid gate when you want a person to press the button after merge. It costs principle 4's automatic reconciliation for that environment ([[01 - What GitOps Is]]), so many teams prefer automated sync behind review instead.

## Rollback

| Model | GitOps rollback | What to avoid |
|---|---|---|
| Directories, version pins | `git revert` of the promotion commit; Argo CD syncs the previous state | Editing live objects; they are self-healed back |
| `targetRevision` per env | Point prod back at the previous tag or SHA, in Git | Moving a tag backwards silently |
| Hydrator | Revert the hydrated commit on the sync branch, or revert the dry commit and let it re-render | Hand-editing hydrated files outside the flow |
| RollingSync | Revert the commit; the ApplicationSet rolls the revert through the steps in order | Expecting only prod to roll back |
| Any, in an emergency | `argocd app rollback` to an entry in `status.history`, with automated sync turned off | Leaving automated sync off afterwards; forgetting to fix Git |

`argocd app rollback` deserves a note: the API server refuses it on an Application with automated sync ("rollback cannot be initiated when auto-sync is enabled", `server/application/application.go`, `(*Server).Rollback`), because automated sync would immediately re-apply whatever Git says. Rollback by history is a break-glass tool; the durable rollback is a commit.

## Example

The guestbook team uses model 2 for images and model 1 for configuration, with Ravi's rules: build once, promote by digest, prod changes by pull request only, no prod syncs on weekends.

Each environment overlay pins the image by digest (`apps/guestbook/envs/<env>/kustomization.yaml`, shown here for prod):

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base
patches:
  - path: replicas.yaml
images:
  - name: registry.example.com/guestbook
    digest: sha256:4f1c0d8e2b7a9c3d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5
```

CI commits the new digest straight to `envs/staging` (allowed for the CI account by path rules). A promotion job copies the digest from staging to prod after staging is healthy, and opens a pull request:

```bash
#!/usr/bin/env bash
# Illustrative promotion job: staging -> prod by image digest. Not executed for this book.
set -euo pipefail
argocd app wait guestbook-staging --health --timeout 900
git clone "git@git.example.com:platform/guestbook-config.git" && cd guestbook-config
DIGEST=$(yq '.images[] | select(.name == "registry.example.com/guestbook") | .digest' \
  apps/guestbook/envs/staging/kustomization.yaml)
git switch -c "promote/guestbook-prod-${DIGEST:7:12}"
(cd apps/guestbook/envs/prod && kustomize edit set image "registry.example.com/guestbook@${DIGEST}")
git commit -am "guestbook prod: promote ${DIGEST}"
git push origin HEAD
# Open a pull request with your Git server's CLI or API; a prod owner must approve it.
```

The AppProject blocks prod syncs at weekends but lets the on-call engineer override for a manual sync:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: guestbook
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/platform/guestbook-config.git
  destinations:
    - name: staging
      namespace: guestbook
    - name: prod
      namespace: guestbook
  syncWindows:
    - kind: deny
      schedule: "0 0 * * 6"
      duration: 48h
      clusters:
        - prod
      manualSync: true
      timeZone: Europe/Berlin
```

Later the team trials the source hydrator (Beta) for prod, so that the prod pull request shows rendered YAML instead of a digest change. The prod Application renders from the same dry path, writes to `environments/prod-next`, and syncs from `environments/prod`; a promotion is merging `environments/prod-next` into `environments/prod`:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-prod
  namespace: argocd
spec:
  project: guestbook
  destination:
    name: prod
    namespace: guestbook
  sourceHydrator:
    drySource:
      repoURL: https://git.example.com/platform/guestbook-config.git
      targetRevision: refs/heads/main
      path: apps/guestbook/envs/prod
    syncSource:
      targetBranch: environments/prod
      path: guestbook
    hydrateTo:
      targetBranch: environments/prod-next
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

Branch protection on `environments/*` allows pushes only from the hydrator's credential and merges into `environments/prod` only through approved pull requests, following the hydrator docs' advice that "Argo CD should be the only thing pushing hydrated manifests to the hydrated branches".

> [!info] Built from `docs/user-guide/source-hydrator.md`, `docs/user-guide/sync_windows.md`, `docs/operator-manual/applicationset/Progressive-Syncs.md` and `docs/operator-manual/feature-maturity.md` at v3.6.3, argocd-image-updater `docs/basics/update-methods.md` at v1.5.1, and the Application and AppProject CRD schemas at v3.6.3 (validated by this book's checker). The digest is a placeholder, the script assumes `yq` v4 and `kustomize` are installed, and nothing was executed. The hydrator also needs `hydrator.enabled`, the commit server and a `repository-write` Secret, not shown ([[09 - The Source Hydrator]]).

## Under the hood

Most promotion models need no special code in Argo CD: a promotion is a commit, and the controller picks up the new SHA exactly as described in [[04 - Git as the Source of Truth]]. Two features do implement promotion mechanics: the source hydrator and the ApplicationSet RollingSync strategy. Paths are in the argo-cd source at v3.6.3.

**1. Which apps hydrate together.** `controller/hydrator/hydrator.go`, `ProcessAppHydrateQueueItem` calls `appNeedsHydration`, which returns a reason such as "no previous hydrate operation", "spec.sourceHydrator differs", "hard hydrate requested", "new revision may have changes" or, after a failure, "previous hydrate operation failed more than 2 minutes ago". If hydration is needed it queues a `HydrationQueueKey` from `getHydrationQueueKey`: the dry repository URL and target revision plus the destination repository and branch (`GetHydrateToSource`, which uses `hydrateTo.targetBranch` when set and otherwise `syncSource.targetBranch`). All Applications with the same key are hydrated together, into one commit.

**2. Validate the group.** `ProcessHydrationQueueItem` marks every Application `Hydrating`, then `validateApplications` checks that each Application's project permits both the dry and the destination repository, that the destination path is not the repository root ("which is not allowed"), and that no two Applications write the same repository and path. Any error fails the whole group: "the hydration cannot be partial".

**3. Render once, at one SHA.** `hydrate` calls `getManifests` for the first Application with the dry `targetRevision`, which resolves it to a SHA and renders through the repo-server. If the project has a source integrity policy for the dry source, a missing or failed `SourceIntegrityResult` aborts hydration. The other Applications render at that same SHA in parallel, so all of them reflect one dry commit. If that SHA equals the last successful hydration's dry SHA, it skips the rest ("Skipping hydration since the DRY commit was already hydrated").

**4. Commit through the commit server.** `hydrate` fetches the dry commit's metadata, the write credentials (`repository-write` Secrets; project-scoped only if all Applications share one project), the commit message template and author settings, and calls the commit server's `CommitHydratedManifests`. In `commitserver/commit/commit.go`, `handleCommitRequest` takes a per-replica lock on repository and target branch, checks out the sync branch (`CheckoutOrOrphan`) and then the target branch, creating it from the sync branch if needed (`CheckoutOrNew`). It reads a git note in the `source-hydrator` namespace (`IsHydrated`) and returns early if this dry SHA was already processed. `WriteForPaths` writes each path's `manifest.yaml`, `hydrator.metadata` and `README.md`. If nothing changed, it only adds the note; otherwise it commits, optionally signs and then verifies the signature locally ("we must never push an unsigned (or wrongly-signed) hydrated commit"), pushes, and adds the note.

**5. Hand back to the normal loop.** On success, `ProcessHydrationQueueItem` records `DrySHA` and `HydratedSHA` in `status.sourceHydrator`, and calls `RequestAppRefresh` for each Application. Because a hydrator Application's sources are its sync source (`ApplicationSpec.GetSources` returns `SourceHydrator.GetSyncSource()`), the controller then compares and syncs from `syncSource.targetBranch`. With `hydrateTo`, the new commit sits on the `hydrateTo` branch and the controller sees nothing new until your tooling moves it to the sync branch: the gate is entirely outside Argo CD.

**6. RollingSync steps.** In the ApplicationSet controller, `applicationset/progressivesync/progressive_sync.go`, `PerformProgressiveSyncs` builds the step list with `buildAppDependencyList`, matching each generated Application's labels against each step's `matchExpressions`. `getAppsToSync` enables the Applications of step 1, and moves to the next step only when every Application of the current step exists and has progressive-sync status `Healthy`:

```go
if appStatus.Status != argov1alpha1.ProgressiveSyncHealthy {
	// At least one application in this wave is not yet healthy. We cannot proceed to the next wave
	syncNextWave = false
	break
}
```

**7. RollingSync writes ordinary sync operations.** Generated Applications get automated sync disabled (`disableAutomatedSync`). For each Application allowed to sync, `syncApplication` writes an `Operation` initiated by `applicationset-controller` with the reason "ApplicationSet RollingSync triggered a sync of this Application resource", a retry limit of 5 unless the Application's `syncPolicy.retry` overrides it, and the Application's sync options. From there the application controller's operation loop runs it like a manual sync, which is why sync windows apply ([[02 - Desired State and Reconciliation Loops]]).

**8. Rollback is a sync to an old revision.** `server/application/application.go`, `(*Server).Rollback` refuses when the Application is being deleted or has automated sync enabled, finds the `status.history` entry by ID, and creates a sync operation to that entry's revision and source; the code comment says "Rollback is just a convenience around Sync".

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Prod got a change nobody meant to promote | Whole-directory copy or environment-branch merge carried extra changes | Promote by version pin or a targeted pull request; keep environment differences small and shared config in a base |
| A prod hotfix disappeared after the next promotion | Promotion copied staging over prod, and the hotfix was never made in staging | Make hotfixes in both, or promote only pins; review the prod diff |
| Prod runs a different image than staging tested, with the "same" tag | Mutable tag re-pointed in the registry | Promote digests |
| Image Updater changes vanish after an app-of-apps sync | `argocd` write-back method edits the Application, and Git overwrites it | Use the `git` write-back method |
| Hydrator never updates `environments/prod` | `hydrateTo` set: Argo CD pushes only to the staging branch by design | Merge `hydrateTo` into the sync branch with your own tooling or pull request |
| Hydration fails for every app sharing a branch | One Application in the group failed validation (project, root path, duplicate destination) | Read each app's hydrator error; the group cannot be partially hydrated |
| New ApplicationSet-generated apps are not hydrated | Hydration runs only for a new dry commit | Push an empty commit to the dry source, as the docs suggest |
| Prod `OutOfSync` for hours after a commit, self-heal not working | RollingSync: prod's step waits for earlier steps to be `Healthy`, and RollingSync disables automated sync | Check the ApplicationSet's `status.applicationStatus`; fix the unhealthy earlier step |
| `argocd app rollback` fails with "rollback cannot be initiated when auto-sync is enabled" | Automated sync would undo it | Revert in Git; or disable automated sync deliberately, roll back, then fix Git and re-enable |
| A change merged on Saturday deploys on Monday morning | Deny sync window delays the sync, not the merge | Gate the merge too, or accept and announce the delay |

## Debugging

- **What is different between environments?** `diff -r apps/guestbook/envs/staging apps/guestbook/envs/prod`, and better, `diff <(kustomize build apps/guestbook/envs/staging) <(kustomize build apps/guestbook/envs/prod)` for the rendered difference.
- **What will a promotion change in prod?** `argocd app diff guestbook-prod --revision <sha>` before merging, or `argocd app manifests guestbook-prod --revision <sha>`.
- **What is running where?** `argocd app get guestbook-staging` and `argocd app get guestbook-prod` show the synced revision; compare image references with `kubectl get deploy guestbook -n guestbook -o jsonpath='{.spec.template.spec.containers[*].image}'` on each cluster.
- **Hydrator state:** `kubectl get application guestbook-prod -n argocd -o jsonpath='{.status.sourceHydrator}'` shows the current operation phase, message, `drySHA` and `hydratedSHA`. Controller logs carry "Hydrating app" with a `reason` field, and "failed to hydrate app" or "failed to validate hydration app" on errors. In the destination repository, `git notes --ref=source-hydrator show <hydrated-sha>` shows which dry SHA a hydrated commit corresponds to (namespace from the docs' "Git Note-based Hydration State Tracking").
- **RollingSync progress:** `kubectl get applicationset <name> -n argocd -o jsonpath='{.status.applicationStatus}'` lists each Application's step and status; the ApplicationSet conditions report the rollout state.
- **Is a window blocking?** `argocd proj windows list guestbook` lists windows and whether each is active ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]).

## When to use each model

| Situation | Model |
|---|---|
| A few services, a few environments, a team that reviews every change | 1, editing directories, with 2 for images |
| Frequent image releases, configuration changes rarer | 2, version pins written by CI or Image Updater (`git` write-back) |
| Release trains where prod must equal a tested snapshot of everything | 3, prod pinned to a tag or SHA from a controlled Application repo |
| Reviewers must see the exact YAML applied, or charts are complex | 5, source hydrator with `hydrateTo` and a pull-request gate (Beta) |
| One change to many clusters, rolled in waves by health | 6, ApplicationSet RollingSync (Beta), with care about self-heal and human approval |
| Many services, multi-artifact bundles, approval workflows across stages | 7, a promotion tool on top of Argo CD |
| Anything | Never 4 for hand-maintained configuration |

## Sources

- `argo-cd` `docs/user-guide/source-hydrator.md` at v3.6.3 (Pushing to a "Staging" Branch, Git Note-based Hydration State Tracking, Signature Verification, Signing Hydrated Commits, Best Practices): https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/user-guide/source-hydrator.md
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Progressive-Syncs.md` at v3.6.3
- `argo-cd` `docs/user-guide/sync_windows.md` at v3.6.3
- `argo-cd` `controller/hydrator/hydrator.go` at v3.6.3: `ProcessAppHydrateQueueItem`, `appNeedsHydration`, `getHydrationQueueKey`, `ProcessHydrationQueueItem`, `validateApplications`, `hydrate`, `getManifests`: https://github.com/argoproj/argo-cd/blob/v3.6.3/controller/hydrator/hydrator.go
- `argo-cd` `commitserver/commit/commit.go` at v3.6.3: `handleCommitRequest`; `commitserver/commit/hydratorhelper.go`: `WriteForPaths`, `IsHydrated`, `AddNote`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `GetHydrateToSource`, `GetSources`, `SourceHydrator.GetSyncSource`
- `argo-cd` `applicationset/progressivesync/progressive_sync.go` at v3.6.3: `PerformProgressiveSyncs`, `buildAppDependencyList`, `getAppsToSync`, `disableAutomatedSync`, `syncApplication`
- `argo-cd` `server/application/application.go` at v3.6.3: `(*Server).Rollback`
- argocd-image-updater `docs/basics/update-methods.md` at v1.5.1: https://github.com/argoproj-labs/argocd-image-updater/blob/v1.5.1/docs/basics/update-methods.md
- Kargo v1.11.12, `docs/docs/10-home.mdx` (description) and `docs/docs/50-user-guide/10-core-concepts/index.md`: https://github.com/akuity/kargo/tree/v1.11.12/docs/docs (read 2026-11-30)

## Key takeaways

- An environment is a desired-state location, a destination and the Application joining them. Environments should differ only in intended configuration and in versions in flight.
- Promotion changes the next environment's desired state in Git; deployment is Argo CD's job afterwards.
- Promote immutable units: image digests, exact chart versions, commits. Build once.
- Directory edits and version pins cover most teams; `targetRevision` pinning gives exact snapshots; environment branches are a trap for hand-maintained config.
- The source hydrator (Beta) makes the rendered YAML the reviewed artifact, and `hydrateTo` gives a pull-request gate that Argo CD deliberately does not automate.
- ApplicationSet RollingSync (Beta) stages the *sync* of one commit by health, disables automated sync on generated Applications, and has no human gate.
- Gates layer: review, checks, health in the previous environment, progressive delivery, sync windows. A sync window delays the sync, not the merge.
- Roll back with a commit. `argocd app rollback` is refused while automated sync is on and is a break-glass tool.

## Common misconceptions

- **"GitOps defines how to promote."** The principles define how desired state is stored and reconciled, not how it moves between environments.
- **"Promote the tag."** A mutable tag can mean different images in staging and prod. Promote digests.
- **"Branches per environment are the natural GitOps promotion model."** Merges carry unintended changes; directories plus pull requests are safer. Hydrator output branches are a different thing.
- **"`hydrateTo` makes Argo CD manage promotion pull requests."** It only pushes to the staging branch; moving the change is your tooling's job.
- **"Progressive syncs gate promotion like an approval."** They gate on health only, and the Git desired state of every environment changes at once.
- **"A sync window stops changes reaching prod."** It stops syncs while active; merged changes deploy when it ends, and manual syncs can override if `manualSync` is true.

## Self-check questions

1. State the three questions that define a promotion model, and answer them for "CI opens a pull request that changes the prod image digest".
2. Why is promoting by mutable image tag unsafe even if Argo CD shows prod `Synced`?
3. In model 3 (pinning `targetRevision` per environment), how does an urgent prod-only hotfix reach prod, and what comes with it?
4. With `hydrateTo: {targetBranch: environments/prod-next}`, what does Argo CD do after a new dry commit, and what must happen for prod to change?
5. Three Applications share a hydration destination branch, and one has a project that does not permit the destination repository. What happens to all three?
6. A RollingSync ApplicationSet has steps `dev`, `staging`, `prod`. A `staging` Application stays `Degraded`. What happens to `prod`, and what does Git say prod's desired state is?
7. Why does `argocd app rollback` refuse to run on an Application with automated sync, and what should you do instead?

> [!success]- Answers
> 1. Unit, mechanism, gate. Unit: the image digest. Mechanism: CI writing a commit and opening a pull request. Gate: the pull request review and required checks (plus whatever CI checked before opening it, such as staging health).
> 2. The registry can re-point the tag between the staging test and the prod rollout, or between pod restarts. The manifest does not change, so Argo CD sees no diff and reports `Synced`, while prod pulls a different image than staging tested.
> 3. The fix must be committed to the line prod tracks: usually `main`, then tagged or pinned. Everything else merged to `main` since prod's current revision comes with it, unless you tag a commit on a separate hotfix branch, which then needs to be merged back.
> 4. It renders the dry commit and pushes the hydrated manifests to `environments/prod-next`, then requests a refresh. The Application syncs from `environments/prod`, which has not changed, so nothing deploys until someone (or some tooling) merges or moves the commit from `environments/prod-next` to `environments/prod`.
> 5. `validateApplications` records an error for that Application and the whole group fails: the others get a generic error, because hydration into one commit cannot be partial.
> 6. `getAppsToSync` stops at the `staging` step because not all its Applications are `Healthy`, so `prod` Applications are not synced and show `OutOfSync`. Git already contains the new desired state for prod; only the sync is held back.
> 7. Automated sync would immediately re-sync to what Git says, undoing the rollback, so the API server returns "rollback cannot be initiated when auto-sync is enabled". Revert the change in Git; use history rollback only as a deliberate break-glass step with automated sync turned off, and fix Git afterwards.

## Exercises

1. For one of your services, list every difference between its staging and prod configuration. Mark each as intended configuration, version in flight, or accident. Design the base and overlays that would leave only the first two.
2. Read `appNeedsHydration` and `getHydrationQueueKey` in `controller/hydrator/hydrator.go` at v3.6.3. Predict what happens when two Applications with different dry paths but the same dry repository, dry revision and destination branch receive a new dry commit.
3. Design a promotion flow for 15 services across `dev`, `staging` and three regional `prod` clusters. Choose models for images and for configuration, define the gates, and state how a single-region hotfix works.
4. Read `getAppsToSync` in `applicationset/progressivesync/progressive_sync.go`. What happens if a step's `matchExpressions` match no Applications at all? Check your answer against `buildAppDependencyList`.
5. Write the branch protection rules for `environments/*` hydrated branches and for `envs/prod` paths in a dry repository, and justify each against a failure mode from this chapter.

## What changed in your mental model?

Before: promotion is "deploy to the next environment", and GitOps handles it. After: promotion is a change to the next environment's desired state in Git, with a unit, a mechanism and a gate that you choose; Argo CD deploys whatever you promote. The safest designs promote immutable artifacts by small, reviewable commits and keep environments different only where intended. Argo CD offers two promotion mechanics of its own, the source hydrator for rendered, reviewable output and RollingSync for health-ordered waves, and each has sharp edges worth knowing.

## Can you explain this to a teammate?

A teammate proposes: "Let's give staging and prod their own branches and promote with merges; it's the simplest thing." In two minutes, explain what a merge carries, how hotfixes go wrong, what you would use instead (directories plus digest pins, or the hydrator with a pull-request gate), and how rollback works in your alternative.

## Red-team this design

> The team promotes by tag: CI pushes `registry.example.com/guestbook:prod` after staging tests pass, and the prod overlay references that tag. Image Updater uses the `argocd` write-back method for staging so that "Git doesn't get noisy". For a big refactor, they enable RollingSync over `staging` and `prod` and remove the prod pull-request review, "because progressive syncs gate on health". Prod has a weekend deny sync window with `manualSync: true`, and three people have sync rights. Rollbacks are done with `argocd app rollback` after turning automated sync off.

What can go wrong?

> [!success]- Discussion
> - **Mutable `:prod` tag:** prod's manifests never change, so Argo CD never syncs a promotion; pods pick up the new image only on restart, and different pods can run different images. There is no record in Git of what prod runs. Promote digests with a commit.
> - **`argocd` write-back for staging:** staging's real desired state lives only in the Application object; an app-of-apps sync from Git wipes it, and the audit trail is gone. Use `git` write-back.
> - **RollingSync instead of review:** health is not correctness; a change that is healthy but wrong (bad config value, data-corrupting migration) sails through. Git also shows prod's new desired state immediately. RollingSync disables automated sync, so self-heal is gone for those apps. Keep a human gate for prod.
> - **Deny window with manual override for three people:** the window stops automation but not a determined person; make sure overrides are audited and alerting on manual syncs during deny windows exists.
> - **Rollback by history:** each rollback leaves automated sync off until someone remembers, Git still contains the bad change, and the next re-enable re-deploys it. Roll back with a revert commit.

## Common interview and system-design question

*"How would you promote a release from staging to production in a GitOps setup with Argo CD?"* A strong answer starts with environments as directories (overlays or values files) in a configuration repository, and defines promotion as a commit that changes prod's desired state. It promotes immutable artifacts (image digests, exact chart versions), built once. It picks a mechanism (CI or Image Updater with `git` write-back opening a pull request) and gates (review and checks on the pull request, health in staging, progressive delivery in prod, sync windows). Strong candidates explain why environment branches are a poor choice, describe the rendered-manifest alternative (the source hydrator with `hydrateTo`, Beta) and when RollingSync (Beta) fits fleet rollouts, discuss rollback by revert versus `argocd app rollback` (refused with automated sync), and mention where a dedicated promotion tool such as Kargo or Image Updater would help as the number of services and artifacts grows.

## What to build next

Read [[07 - Drift and Self-Healing]]: promotion changes desired state on purpose. The next chapter is about the other way actual and desired state diverge, by accident or by hand, and what Argo CD can and should do about it.

**Next:** [[07 - Drift and Self-Healing]]
