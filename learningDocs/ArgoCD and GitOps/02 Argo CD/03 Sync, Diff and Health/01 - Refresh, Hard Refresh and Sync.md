#argocd #app-controller #sync #troubleshooting

# Refresh, hard refresh and sync

> [!abstract] What you will learn
> - The three verbs Argo CD offers on an Application (refresh, hard refresh, sync), what each one reads, what each one writes, and which caches each one bypasses.
> - How a refresh request travels: from the UI button or `argocd app get --refresh` through an annotation on the Application to the controller and back.
> - Why a normal refresh cannot see a Helm chart that was re-published under the same version, and why a sync alone cannot either.
> - What a sync operation is as data (`operation.sync`), who may write it, and how it differs from sync status and operation state.
> - The traps: refresh during a repository outage, sync options that silently replace the Application's own, a hard refresh that does not touch the cluster cache, a refresh that never returns.
> - Which verb to reach for in each situation, and how to confirm from logs and status that it did what you expected.

## The problem

Asha merged a change to `guestbook` and the UI still shows the old commit. She clicks **Refresh**. Nothing changes. She clicks **Sync**. The sync succeeds, but the pods still run the old chart, because the platform team re-published `guestbook-chart` version `1.4.0` with a fix instead of bumping the version. Ravi tells her to "hard refresh first", and then everything works.

Each of those buttons did exactly what it is built to do. The confusion comes from treating them as three strengths of the same action. They are not. A **refresh** recomputes the comparison between Git and the cluster and writes status; it never changes the cluster. A **hard refresh** is a refresh that also tells the repo server to throw away its cached manifests for this request. A **sync** is a separate operation that applies manifests to the cluster; it re-resolves the branch, but it happily reuses cached manifests. Knowing which cache each verb skips is the whole skill.

Foundations covered the loops these verbs feed ([[02 - Desired State and Reconciliation Loops]]), and the architecture sub-module covered the controller's queues and comparison levels ([[05 - The Application Controller]]) and the repo server's caches ([[04 - The Repo Server]]). This chapter looks at the same machinery from the operator's seat: what you ask for, what actually happens, and how to tell.

## Three verbs, three different jobs

The Argo CD core concepts page defines the two main verbs in one line each: a **Refresh** is "Compare the latest code in Git with the live state. Figure out what is different", and a **Sync** is "The process of making an application move to its target state. E.g. by applying changes to a Kubernetes cluster" (`docs/core_concepts.md` at v3.6.3).

| | Refresh (normal) | Hard refresh | Sync |
|---|---|---|---|
| What you ask for | "Look again now" | "Look again now, and re-render from scratch" | "Make the cluster match" |
| How it is requested | Annotation `argocd.argoproj.io/refresh: normal` | Annotation `argocd.argoproj.io/refresh: hard` | `operation.sync` field on the Application |
| Which queue runs it | Refresh queue (`app_reconciliation_queue`) | Refresh queue | Operation queue (`app_operation_processing_queue`) |
| Comparison level | 3, `CompareWithLatestForceResolve` | 3, `CompareWithLatestForceResolve` | Fresh compare inside `SyncAppState` |
| Branch and tag resolution | Fresh (refs cache skipped) | Fresh (refs cache skipped) | Fresh (refs cache skipped) |
| Manifest cache in the repo server | Used | Skipped and rewritten | Used |
| Local Helm chart or OCI artifact cache | Used | Cleaned for this chart or digest | Used |
| Diff cache in Redis | Skipped | Skipped | May be used, under the same conditions as any unrequested comparison |
| Changes the cluster | No | No | Yes |
| What it writes | `status.sync`, `status.health`, `status.resources`, `status.reconciledAt`, conditions; then removes the annotation | Same | `status.operationState`, then `status.history`; afterwards the controller requests a refresh |
| RBAC needed through the API | `applications, get` | `applications, get` | `applications, get` and `applications, sync` (plus `override` in some cases) |

Two rows deserve emphasis because they produce most surprises.

**Only a hard refresh skips the manifest cache.** The repo server caches rendered manifests for 24 hours by default, keyed by the resolved commit SHA and the source spec ([[04 - The Repo Server]]). A new commit is a new key, so a normal refresh after a real Git change always renders fresh. But when the content changed *outside* the commit (a chart re-published under the same version, a Kustomize remote base on a branch, a plugin that calls an external API), the key is unchanged and the cache answers with the old manifests. Only `NoCache` makes the repo server ignore that entry.

**A sync does not imply a hard refresh.** The sync path resolves the revision freshly, but it asks the repo server with `noCache=false`. If the cached manifests are stale, the sync applies stale manifests and reports success. The order that works is: hard refresh (which re-renders and *writes the fresh result back into the cache*), then sync (which now reads the fresh entry).

```mermaid
flowchart TD
    U["User, CLI, webhook or timer"] --> Q{"What was asked?"}
    Q -->|"refresh: normal"| N["Level 3 compare<br/>noRevisionCache=true<br/>noCache=false"]
    Q -->|"refresh: hard"| H["Level 3 compare<br/>noRevisionCache=true<br/>noCache=true"]
    Q -->|"operation.sync"| S["SyncAppState<br/>compare with noRevisionCache=true, noCache=false<br/>then apply"]
    N --> RS["Repo server"]
    H --> RS
    S --> RS
    RS -->|"cache hit unless noCache"| MC[("Manifest cache, 24h")]
    RS -->|"resolve unless cached"| G[("Git, Helm or OCI registry")]
    N --> ST["Write status, remove annotation"]
    H --> ST
    S --> K["Apply to cluster, write operationState"]
    K -.->|"on completion"| R2["Controller requests a refresh"]
```

### What the periodic refresh does differently

Most refreshes are not requested by anyone. The informer resync fires every `timeout.reconciliation` (default 120 seconds), and each application's enqueue is delayed by a random 0 to 60 seconds of jitter. When the last comparison has expired the controller runs a level 2 comparison, `CompareWithLatest`, which may be answered by the repo server's refs cache (3 minutes by default, or `timeout.reconciliation` when that key is set in `argocd-cm`) ([[05 - The Application Controller]] has the full trigger table; [[12 - Reconciliation Timing and Webhooks]] covers tuning). That is the difference between waiting and clicking **Refresh**: a user refresh is level 3 and asks `git ls-remote` (the Git command that lists a remote's branches and tags) again, while a timer refresh may see branch heads as old as the refs-cache TTL.

There is also an optional *periodic hard refresh*: `timeout.hard.reconciliation` in `argocd-cm` (flag `--app-hard-resync`, default 0, disabled). When set, an expired hard timeout makes the periodic comparison a hard one (`refreshType = RefreshTypeHard`, reason `comparison expired, requesting hard refresh`). It is the blunt instrument for repositories whose rendering depends on things outside Git. It costs a full render of every application at that interval.

### Refresh during a repository outage

A transient repository error is normally hidden. `CompareAppState` records the first failure and ignores further failures for `--repo-error-grace-period-seconds` (default 180), so applications do not flap to `Unknown` on a one-minute Git blip. The grace period applies only when the comparison allowed the revision cache. A user refresh is level 3, `noRevisionCache` is true, and the code comment says it plainly: "if first seen is less than grace period and it's not a Level 3 comparison, ignore error and short circuit". So clicking **Refresh** during an outage turns the application `Unknown` with a `ComparisonError` condition immediately, while its neighbours that nobody touched keep their last known status. That is intended: the user asked for the truth now.

### A hard refresh does not reset the cluster cache

The annotation's own documentation says: "Value 'hard' means manifest cache and target cluster state cache should be invalidated before refresh" (comment on `AnnotationKeyRefresh` in `pkg/apis/application/v1alpha1/application_annotations.go`, repeated in `docs/user-guide/annotations-and-labels.md` at v3.6.3). At v3.6.3 the code does not do the second half. In the controller, the hard refresh type is used in exactly one place: it becomes the `noCache` argument to `CompareAppState`, which passes it to the repo server and to `useDiffCache`. Nothing in the refresh path invalidates the controller's cluster cache ([[06 - The Cluster Cache]]). The code wins.

If you suspect the controller's view of the *cluster* is stale (a watch that silently stopped, for example), the tool is the cluster-level **Invalidate Cache** action on the cluster details page in the UI, which calls `InvalidateCache` in `server/cluster/cluster.go`. It requires `update` on the cluster, writes a `RefreshRequestedAt` timestamp onto the cluster Secret, and the controller's `handleModEvent` in `controller/cache/cache.go` invalidates and re-lists that cluster. It affects every application on that cluster, not one.

### What a sync operation is

A sync is not a function call. It is data written onto the Application: the `operation` field, which the controller's operation queue notices and executes. Whoever can write that field can start a sync, which is why the docs show how to sync with `kubectl` alone (`docs/user-guide/sync-kubectl.md` at v3.6.3).

| Field | Meaning |
|---|---|
| `operation.sync.revision` (or `revisions` for multiple sources) | The revision to sync to. The API server resolves it to a SHA before writing |
| `operation.sync.prune` | Allow deleting live resources that are no longer in Git ([[07 - Automated Sync, Self-Heal and Prune]]) |
| `operation.sync.dryRun` | Run the sync's dry-run steps without changing the cluster |
| `operation.sync.syncStrategy` | `hook` (the default: hooks run) or `apply` (plain apply, hooks skipped); either may set `force` |
| `operation.sync.resources` | A subset of resources to sync ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]) |
| `operation.sync.syncOptions` | Options for this operation only ([[05 - Sync Options]]) |
| `operation.sync.manifests` | Local manifests instead of Git (`argocd app sync --local`) |
| `operation.retry` | Retry limit and backoff for this operation |
| `operation.initiatedBy` | `username` for a person, `automated: true` for auto-sync |

Three status fields describe three different things, and confusing them is a classic mistake:

- **Sync status** (`status.sync.status`: `Synced`, `OutOfSync` or `Unknown`) is the result of the last *comparison*. A refresh writes it.
- **Operation state** (`status.operationState.phase`: `Running`, `Terminating`, `Succeeded`, `Failed` or `Error`, from `OperationPhase` in `gitops-engine/pkg/sync/common/types.go`) is the result of the last *operation*. A sync writes it.
- **Health** (`status.health.status`) is the assessment of the live resources ([[09 - Health Assessment and Lua Health Checks]]).

A sync can end `Succeeded` while sync status reads `OutOfSync` (a mutating webhook changed a field right after the apply, or the sync used stale cached manifests and Git has since moved). An application can be `Synced` with no operation ever having run (someone applied the same manifests by hand). Read both.

### Who may sync, and the checks on the way in

When a person syncs through the UI, CLI or API, `Sync` in `server/application/application.go` runs these checks in order before writing anything:

1. `applications, get` on the application.
2. Sync windows: `CanSync(true, nil)`, where `true` means "this is a manual sync", so windows that allow manual syncs let it through. A blocked sync fails with `cannot sync: blocked by sync window`.
3. `applications, sync`.
4. For local manifests (`--local`): `applications, override`, and refusal if automated sync is enabled (unless dry run).
5. Refusal if the application is being deleted.
6. Revision resolution (`resolveSourceRevisions`). Syncing to a revision other than `targetRevision` requires `override` only when `application.sync.requireOverridePrivilegeForRevisionSync: "true"` is set in `argocd-cm` (default false, "in order to not breaking existing usage"), and is refused outright when automated sync is enabled. The revision is resolved with `NoRevisionCache: true` ("Do not use cache for revision resolution since this is a user triggered operation"); a full commit SHA in a Git source is used as is.
7. `Replace=true` is refused if the server disables it.
8. `argo.SetAppOperation` writes the operation. If an operation already exists it fails with `another operation is already in progress`.

> [!warning] Sync options in the request replace the Application's own
> `Sync` takes `syncOptions` from `spec.syncPolicy.syncOptions`, but if the request carries any sync options it uses those *instead* (`syncOptions = syncReq.SyncOptions.Items`). The CLI sends options only when you pass `--server-side`, `--replace` or `--apply-out-of-sync-only`. So `argocd app sync guestbook --server-side` on an Application whose spec says `CreateNamespace=true` runs a sync without `CreateNamespace=true`. The kubectl path is stricter still: "Argo CD does not copy the sync options from the Application's `spec.syncPolicy.syncOptions` into an operation that you create with kubectl" (`docs/user-guide/sync-kubectl.md`). Per-resource `argocd.argoproj.io/sync-options` annotations still apply either way. Automated syncs copy the spec's options.

The automated path skips the API server entirely: the controller's `autoSync` writes the operation itself after a refresh finds the app `OutOfSync` ([[07 - Automated Sync, Self-Heal and Prune]]).

### After the sync: the refresh you did not ask for

When an operation completes, the controller requests a refresh for the application. For a manual sync it uses level 3, `CompareWithLatestForceResolve`, "so UI won't show a just synced application being out of sync if it was synced after commit but before app. refresh". For an automated sync it uses level 2, `CompareWithLatest`, to avoid "excessive Ls-Remote requests on monorepo commits" (`processRequestedAppOperation` in `controller/appcontroller.go`). That is why the sync status settles a moment after the operation finishes.

## Example

Asha's `guestbook` Application renders a Helm chart from `registry.example.com`. The platform team re-published `guestbook-chart` `1.4.0` with a fixed probe. The steps below show what she should do, written as the objects that the UI or CLI would produce, so the effect of each step is visible.

**Step 1: hard refresh.** `argocd app get guestbook --hard-refresh` (or **Refresh → Hard Refresh** in the UI) results in this patch on the Application. Doing it with `kubectl annotate` has the same effect, without the API server's extra `GetAppDetails` call and without the wait:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
  annotations:
    argocd.argoproj.io/refresh: hard
    argocd.argoproj.io/refresh-timestamp: "2026-11-30T09:12:44.501928334Z"
spec:
  project: default
  source:
    repoURL: https://registry.example.com/charts
    chart: guestbook-chart
    targetRevision: 1.4.0
    helm:
      releaseName: guestbook
  destination:
    name: staging
    namespace: guestbook
```

The controller runs a level 3, hard comparison: the repo server skips the manifest cache, cleans its local copy of the chart, pulls `1.4.0` again, renders, and writes the new manifests back into the cache under the same key. The status now shows the probe change as `OutOfSync`, and the controller removes both annotations.

**Step 2: sync.** `argocd app sync guestbook` writes an operation. The same operation written by hand (for example by a CI job that has Kubernetes access but no Argo CD token) looks like this:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://registry.example.com/charts
    chart: guestbook-chart
    targetRevision: 1.4.0
    helm:
      releaseName: guestbook
  destination:
    name: staging
    namespace: guestbook
  syncPolicy:
    syncOptions:
      - CreateNamespace=true
operation:
  initiatedBy:
    username: asha
  sync:
    revision: 1.4.0
    syncStrategy:
      hook: {}
    syncOptions:
      - CreateNamespace=true
```

Note that the operation repeats `CreateNamespace=true`: a kubectl-written operation does not inherit `spec.syncPolicy.syncOptions`. The sync re-reads the cache entry that step 1 refreshed, so it applies the fixed chart.

**Step 3: read the result.** After the operation, the status separates the two answers:

```yaml
# not-validated: status excerpt only, written by the controller
status:
  sync:
    status: Synced
    revision: 1.4.0
  health:
    status: Healthy
  operationState:
    phase: Succeeded
    message: successfully synced (all tasks run)
    startedAt: "2026-11-30T09:13:02Z"
    finishedAt: "2026-11-30T09:13:20Z"
    operation:
      initiatedBy:
        username: asha
      sync:
        revision: 1.4.0
```

Had Asha skipped step 1, step 2 would have ended `Succeeded` with the old probe, and sync status would have read `Synced`, because the comparison used the same stale manifests the sync applied. Nothing in the status would have told her.

> [!info] Built from
> `docs/user-guide/sync-kubectl.md`, `docs/user-guide/annotations-and-labels.md`, `docs/user-guide/commands/argocd_app_get.md`, `docs/faq.md` and `docs/core_concepts.md` at v3.6.3; `util/argo/argo.go` `RefreshApp` (the annotation patch and RFC 3339 nanosecond timestamp), `server/application/application.go` `Get` and `Sync`, `controller/sync.go` `SyncAppState`, and `reposerver/repository/repository.go` `runRepoOperation` (`CleanChartCache` under `noCache`). The two Applications were validated against the v3.6.3 CRD; the timestamp and times are illustrative, and the success message is the one shown in `sync-kubectl.md`.

## Under the hood

All paths are in `argo-cd` at v3.6.3.

### A refresh request

1. **CLI.** `argocd app get --refresh` and `--hard-refresh` are defined in `cmd/argocd/commands/app.go` ("Refresh application data when retrieving", "Refresh application data as well as target manifests cache"). `getRefreshType` turns them into the string `normal` or `hard` (hard wins if both are set) on `ApplicationQuery.Refresh`. `argocd app diff` has the same two flags and calls the same `Get` before diffing (`cmd/argocd/commands/app_diff.go`).
2. **API server.** `(*Server).Get` in `server/application/application.go` loads the application with an RBAC check for `get` only. With `Refresh` set, it subscribes to application watch events first ("subscribe early with buffered channel to ensure we don't miss events"), then calls `argo.RefreshApp` with the refresh type and a matching hydrate type. For a hard refresh it also calls the repo server's `GetAppDetails` with `NoCache: true` ("force refresh cached application details"), which refreshes the parameter details the UI shows; a failure there is only logged as `Failed to force refresh application details`. It then loops until it sees an event for this application with a newer `resourceVersion` and no `argocd.argoproj.io/refresh` annotation, and returns that object. If the request context ends first, it returns `application refresh deadline exceeded`.
3. **The annotation patch.** `RefreshApp` in `util/argo/argo.go` sends a JSON merge patch setting `argocd.argoproj.io/refresh` and `argocd.argoproj.io/refresh-timestamp` (a fresh `time.RFC3339Nano` timestamp on each attempt), plus `argocd.argoproj.io/hydrate` and `hydrate-timestamp` when a hydrate type is given. It retries up to five times, 100 ms apart, on conflicts, and logs `Requested app '<name>' refresh`. The hydrate annotations matter only to applications with `spec.sourceHydrator` (the Source Hydrator, Beta; [[09 - The Source Hydrator]]); `appNeedsHydration` in `controller/hydrator/hydrator.go` returns "source hydrator not configured" for everything else.
4. **Controller picks it up.** The informer update enqueues the application. `processAppRefreshQueueItem` calls `needRefreshAppStatus`, whose first check is `app.IsRefreshRequested()` (`pkg/apis/application/v1alpha1/types.go`): any value of the annotation counts as a request, and only the exact value `hard` makes it a hard one. The function sets `compareWith = CompareWithLatestForceResolve`, `refreshType` to the requested type, and logs `Refreshing app status (normal refresh requested), level (3)` or `(hard refresh requested)`.
5. **Compare.** `processAppRefreshQueueItem` calls `CompareAppState(..., refreshType == appv1.RefreshTypeHard, comparisonLevel == CompareWithLatestForceResolve, ...)`: the first boolean is `noCache`, the second `noRevisionCache`. In `controller/state.go`, `GetRepoObjs` copies both into the `ManifestRequest`, and `useDiffCache` returns false when `noCache` is set ("noCache is true") or when any refresh annotation is present ("refresh type %s requested").
6. **Repo server.** In `reposerver/repository/repository.go`, `runRepoOperation` builds the Git client with `git.WithCache(s.cache, !settings.noRevisionCache && !settings.noCache)`, so either flag skips the refs cache. Only `noCache` skips the first manifest cache check (`if !settings.noCache { cacheFn(...) }`), cleans the local OCI artifact (`ociClient.CleanCache`) or Helm chart (`helmClient.CleanChartCache`), and skips the second check after the repository lock. `runManifestGenAsync` writes the successful result back with `SetManifests` regardless of `noCache`, which is what makes a following sync see the fresh render.
7. **Persist and release.** `persistReconciliationStatus` patches the status, then `handleRefreshAnnotation` removes both annotations with a JSON Patch that first `test`s the timestamp. If a new request changed the timestamp meanwhile, the test fails, the controller logs `New request arrived while processing: ...`, and leaves the annotations so another refresh runs.

### A sync request

1. **CLI.** `NewApplicationSyncCommand` in `cmd/argocd/commands/app.go` builds an `ApplicationSyncRequest`. It does not refresh first. With `--preview-changes` it fetches managed resources and prints a diff before asking for confirmation. `syncOptionsFactory` returns `nil` unless `--replace`, `--server-side` or `--apply-out-of-sync-only` is given. An empty `--strategy` becomes `hook`. Unless `--async`, it waits on the operation and exits with `Operation has completed with phase: <phase>` when the phase is not successful.
2. **API server.** `(*Server).Sync` runs the checks listed earlier, builds `v1alpha1.Operation{Sync: &v1alpha1.SyncOperation{...}, InitiatedBy: {Username: ...}}`, calls `argo.SetAppOperation` (which refuses if `a.Operation != nil` with `ErrAnotherOperationInProgress`, and clears the previous `status.operationState`), and logs an `OperationStarted` event with `initiated sync to <revision>` (or `initiated partial sync`, or `initiated sync locally`).
3. **Controller.** The operation queue's `processRequestedAppOperation` calls `SyncAppState` in `controller/sync.go`, which calls `CompareAppState(ctx, app, project, revisions, sources, false, true, syncOp.Manifests, isMultiSourceSync)`: `noCache=false`, `noRevisionCache=true`. The rest of the sync (dry run, phases, waves, hooks, pruning) is gitops-engine's sync context, covered in [[06 - Sync Phases, Waves and Hooks]].
4. **Completion.** When the operation completes, `processRequestedAppOperation` calls `requestAppRefresh` with `CompareWithLatestForceResolve` for a manual operation and `CompareWithLatest` for an automated one.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Refresh shows no change after a chart or remote base was re-published | Same commit or chart version, so the manifest cache key is unchanged and a normal refresh reuses it | Hard refresh; then pin versions so content never changes under a fixed name |
| Sync succeeds, status `Synced`, but the cluster runs old content | Sync used stale cached manifests (sync never sets `noCache`), and the comparison used the same stale manifests | Hard refresh, then sync again |
| `Manifest generation error (cached)` persists after the cause was fixed | Repo server paused generation after repeated failures | Hard refresh, which bypasses the error cache ([[04 - The Repo Server]]) |
| Clicking Refresh turns an app `Unknown` while others stay `Synced` | Repository outage; a user refresh is level 3 and skips the repo-error grace period | Expected. Fix the repository; the app recovers on the next successful comparison |
| `argocd app get --refresh` hangs, then fails with `application refresh deadline exceeded` | No controller removed the annotation: controller down, app outside this controller's shard or namespaces, or `argocd.argoproj.io/skip-reconcile: "true"` (Alpha) set | Check the annotation is still present, controller health and logs, sharding, and the skip-reconcile annotation |
| Hard refresh did not fix a resource the UI shows wrongly | Hard refresh does not invalidate the cluster cache, whatever the annotation docs say | Invalidate the cluster's cache from the cluster details page (needs `update` on the cluster) |
| `another operation is already in progress` | `operation` is already set on the Application (a running or stuck sync) | Wait, or `argocd app terminate-op` |
| `cannot sync: blocked by sync window` | A deny window is active, or an allow window does not cover now, and manual sync is not allowed | Wait, or change the window ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]) |
| `Cannot sync to <rev>: auto-sync currently set to <targetRevision>` | Syncing a different revision with automated sync enabled | Change `targetRevision` in Git, or disable automation first |
| `argocd app sync --server-side` sync ignored `CreateNamespace=true` (or other spec options) | Request sync options replace the spec's options for that operation | Pass every needed option, or set `ServerSideApply=true` in the spec instead of on the command line |
| kubectl-written operation ignored `ServerSideApply=true` from the spec | kubectl operations do not inherit `spec.syncPolicy.syncOptions` | List the options under `operation.sync.syncOptions` |
| Operation `Succeeded`, sync status `OutOfSync` right after | A controller or admission webhook mutates a field after apply, or Git moved during the sync | Diff the resource ([[02 - How Diffing Works]]); ignore the mutated field ([[03 - Diff Customization and ignoreDifferences]]) |
| Repo server and Git server CPU spike every few minutes | `timeout.hard.reconciliation` set low, forcing full renders of every app | Remove it or raise it to hours; hard refresh individual apps instead |

## Debugging

- **Did the request land?** `kubectl get application guestbook -n argocd -o jsonpath='{.metadata.annotations}'` shows `argocd.argoproj.io/refresh` while a refresh is pending. If it stays, no controller consumed it.
- **Did the controller run it, and at which level?** Controller log `Refreshing app status (hard refresh requested), level (3)` or `(normal refresh requested)`, followed by `Reconciliation completed` with `time_ms`, `compare_app_state_ms` and the other checkpoints. A periodic hard refresh logs `comparison expired, requesting hard refresh. reconciledAt: ...`.
- **Did the repo server skip the cache?** Repo server logs for the application: a normal refresh of an unchanged commit shows `manifest cache hit`; a hard refresh shows no cache-hit line, then `setting manifests cache` after generation. Turn the controller to debug to see `useDiffCache` decisions (`noCache is true`, `refresh type normal requested`, `using diff cache`).
- **API server side.** `Requested app '<name>' refresh` from `RefreshApp`; `Failed to force refresh application details` if the hard refresh's `GetAppDetails` failed (the refresh itself still happens).
- **Sync.** Kubernetes events on the Application with reason `OperationStarted` (`initiated sync to <sha>`) and `OperationCompleted`. `argocd app get guestbook` shows `Sync Status` (comparison) and the last operation's phase and message separately. `status.operationState.operation.initiatedBy` tells you whether a person or auto-sync started it.
- **Metrics.** `argocd_app_reconcile` (histogram of refresh durations, controller), `argocd_app_sync_total{phase,dry_run}` (completed operations), `argocd_app_info{sync_status,health_status,operation,phase}`, and on the repo server `argocd_git_request_total{request_type="ls-remote"}`, which rises with user refreshes because they skip the refs cache. Names are from `controller/metrics/metrics.go` and `reposerver/metrics/metrics.go`; see [[03 - Argo CD Metrics and Alerting]].
- **Tracing.** The refresh runs under the span `controller.Refresh`; the annotation removal under `controller.handleRefreshAnnotations` ([[04 - Logs, Tracing and Observability]]).

## When to use each verb

| Situation | Use | Why |
|---|---|---|
| You pushed to Git and do not want to wait for the poll | Refresh (or a webhook, permanently) | Level 3 re-resolves the branch; the new SHA is a cache miss anyway |
| A chart, remote base or plugin output changed without a new commit or version | Hard refresh, then sync | Only `noCache` re-renders; the sync then reads the rewritten cache |
| `Manifest generation error (cached)` after you fixed the cause | Hard refresh | Bypasses the error cache and the pause |
| The UI shows a resource that no longer exists, or misses one that does | Cluster cache invalidation, not hard refresh | The cluster cache is a different cache |
| You want the cluster to match Git | Sync (or automated sync) | Refresh never changes the cluster |
| CI must deploy and has only Kubernetes credentials | Write `operation.sync` with kubectl | Same operation as the CLI; repeat any sync options you need |
| You need to know whether a sync will change anything | `argocd app diff`, or `argocd app sync --preview-changes` | Shows the comparison without applying ([[02 - How Diffing Works]]) |
| Rendering routinely depends on things outside Git | Fix the inputs (pin versions); as a last resort `timeout.hard.reconciliation` | Periodic hard refresh is expensive for every app |

## Sources

- `argo-cd` `docs/core_concepts.md` at v3.6.3
- `argo-cd` `docs/user-guide/sync-kubectl.md` at v3.6.3
- `argo-cd` `docs/user-guide/annotations-and-labels.md` at v3.6.3 (`refresh`, `refresh-timestamp`)
- `argo-cd` `docs/user-guide/commands/argocd_app_get.md` and `argocd_app_sync.md` at v3.6.3
- `argo-cd` `docs/faq.md` at v3.6.3 ("Manifest generation error (cached)", `timeout.reconciliation`)
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (Source Hydrator Beta, Skip Application Reconcile Alpha)
- `argo-cd` `cmd/argocd/commands/app.go` at v3.6.3: `getRefreshType`, `NewApplicationGetCommand` flags, `NewApplicationSyncCommand`
- `argo-cd` `cmd/argocd/commands/app_diff.go` at v3.6.3: `NewApplicationDiffCommand`
- `argo-cd` `server/application/application.go` at v3.6.3: `Get`, `Sync`, `resolveSourceRevisions`, `resolveRevision`
- `argo-cd` `server/cluster/cluster.go` at v3.6.3: `InvalidateCache`
- `argo-cd` `util/argo/argo.go` at v3.6.3: `RefreshApp`, `SetAppOperation`, `ErrAnotherOperationInProgress`
- `argo-cd` `util/settings/settings.go` at v3.6.3: `RequireOverridePrivilegeForRevisionSync`
- `argo-cd` `pkg/apis/application/v1alpha1/application_annotations.go` and `types.go` at v3.6.3: `AnnotationKeyRefresh`, `RefreshType`, `IsRefreshRequested`, `SyncOperation`, `OperationState`, `SyncStatusCode`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `CompareWith`, `processAppRefreshQueueItem`, `needRefreshAppStatus`, `comparisonExpiry`, `persistReconciliationStatus`, `handleRefreshAnnotation`, `processRequestedAppOperation`
- `argo-cd` `controller/state.go` at v3.6.3: `CompareAppState`, `GetRepoObjs`, `useDiffCache`
- `argo-cd` `controller/sync.go` at v3.6.3: `SyncAppState`
- `argo-cd` `controller/cache/cache.go` at v3.6.3: `handleModEvent`
- `argo-cd` `controller/hydrator/hydrator.go` at v3.6.3: `appNeedsHydration`
- `argo-cd` `controller/metrics/metrics.go` and `reposerver/metrics/metrics.go` at v3.6.3
- `argo-cd` `reposerver/repository/repository.go` at v3.6.3: `runRepoOperation`, `runManifestGenAsync`
- `argo-cd` `gitops-engine/pkg/sync/common/types.go` at v3.6.3: `OperationPhase`

## Key takeaways

- Refresh and hard refresh compare and write status; sync applies. They run on different queues and write different status fields.
- Every user-triggered verb (refresh, hard refresh, sync) re-resolves branches and tags without the refs cache. Only the timer-driven refresh may use it.
- Only a hard refresh skips the manifest cache, cleans the local chart or OCI copy, and rewrites the cache. A sync never does. When content changed outside Git: hard refresh, then sync.
- A refresh request is an annotation; the controller removes it after persisting status, guarded by a timestamp `test` so concurrent requests are not lost.
- A sync is the `operation` field. Anyone who can write it can sync. Request-level sync options replace the spec's; kubectl-written operations inherit none.
- A user refresh skips the repository error grace period, so it surfaces outages immediately.
- Despite its documentation, a hard refresh does not invalidate the cluster cache; that is a separate, cluster-wide action.

## Common misconceptions

- **"Refresh syncs the app."** It only compares. Changes reach the cluster through a sync, manual or automated.
- **"Sync always fetches the latest manifests."** It fetches the latest *revision*. For that revision it reuses cached manifests unless a hard refresh rewrote them.
- **"Hard refresh is just a stronger refresh, so always use it."** It forces a full render, chart pull and diff for that app. Done routinely across many apps it loads the repo server and registries for no benefit when the commit changed anyway.
- **"Hard refresh resets everything Argo CD knows."** It resets the repo server's view for that app. The controller's cluster cache and other apps are untouched.
- **"`Synced` means my last sync succeeded."** `Synced` is the comparison result. The sync's result is `operationState.phase`.
- **"Refreshing requires sync permission."** Through the API, refresh needs only `applications, get`.

## Self-check questions

1. Which cache does a normal user refresh skip, which does it use, and what does a hard refresh skip in addition?
2. Asha's sync ended `Succeeded`, status `Synced`, yet the pods run an old image tag that was overwritten in the registry under the same chart version. Explain exactly why, and the fix.
3. Why does clicking Refresh during a ten-second Git outage turn one application `Unknown` while the others stay `Synced`?
4. What does `handleRefreshAnnotation` protect against with its JSON Patch `test`, and what happens when the test fails?
5. A CI job syncs with `argocd app sync shop --server-side`. The Application spec has `CreateNamespace=true` and the namespace does not exist. What happens and why?
6. Name two ways to start a sync that do not go through the Argo CD API server, and one consequence for access control.
7. Where does the annotation documentation and the code disagree about hard refresh, and what do you do instead?

> [!success]- Answers
> 1. A normal user refresh is level 3, so `noRevisionCache` is true: it skips the repo server's refs cache (branch and tag resolution) and the controller's diff cache, but uses the manifest cache. A hard refresh also sets `noCache`, which skips the manifest cache (and the error cache), cleans the local Helm chart or OCI artifact copy, and then writes the fresh result back.
> 2. The chart version did not change, so the manifest cache key did not change. The sync's comparison used `noCache=false` and got the cached, old manifests; the sync applied them and the post-sync comparison compared the live state with the same old manifests, so everything agreed. Hard refresh first (re-render and rewrite the cache), then sync. Long term, never re-publish under the same version.
> 3. `CompareAppState` ignores repository errors within `--repo-error-grace-period-seconds` (default 180) only when the comparison allowed the revision cache. A user refresh is level 3 (`noRevisionCache` true), so the first error becomes a `ComparisonError` condition and sync status `Unknown` immediately. The other apps, refreshed by the timer at level 2, are inside the grace period and keep their status.
> 4. A second refresh request arriving while the first is being processed. The patch removes the annotations only if the timestamp is still the one the controller started with. If the test fails because the timestamp changed, the controller logs `New request arrived while processing` and leaves the annotations, so another refresh runs.
> 5. The CLI sends `syncOptions: [ServerSideApply=true]`, and `Sync` in the API server uses request options instead of the spec's. The operation lacks `CreateNamespace=true`, so the namespace is not created and namespaced resources fail to apply. Fix: pass every option you need, or put `ServerSideApply=true` in the spec.
> 6. Writing `operation.sync` with kubectl (apply or patch), and automated sync, where the controller's `autoSync` writes the operation. Consequence: Kubernetes RBAC to update `applications.argoproj.io` is equivalent to sync permission. It bypasses Argo CD's RBAC and the API server's own checks (`override` rules, the server-wide `Replace` switch, revision resolution), so restrict who can write Application objects. The controller still enforces the project's rules and sync windows (`syncWindowPreventsSync` in `controller/sync.go`).
> 7. The docs say `hard` invalidates the "target cluster state cache"; the code only passes `noCache` to the repo server and the diff-cache decision. To refresh the controller's view of a cluster, use the cluster-level Invalidate Cache action (API `InvalidateCache`, needs `update` on the cluster).

## Exercises

1. Read `needRefreshAppStatus` and `comparisonExpiry` in `controller/appcontroller.go` at v3.6.3. For each of these, write the reason string, level and refresh type: a user hard refresh; an expired `timeout.hard.reconciliation`; a change to `spec.ignoreDifferences`; a Deployment edited in the cluster.
2. Read `runRepoOperation` in `reposerver/repository/repository.go`. List every place `noCache` changes behaviour, and predict what a hard refresh costs for a Git source, a Helm repository source and an OCI source.
3. Design a CI step that deploys with kubectl only (no Argo CD token). Write the operation YAML, including the sync options your Application needs, and the Kubernetes RBAC the CI identity must have. Then list what Argo CD checks you lose compared with `argocd app sync`.
4. Your platform team insists on mutable chart versions for "hotfixes". Compare three answers: training everyone to hard refresh, setting `timeout.hard.reconciliation: 1h`, and enforcing immutable versions in the registry. Estimate the load of the second option for 800 applications.
5. If you have a test cluster: annotate an Application with `argocd.argoproj.io/refresh: normal` using kubectl, and watch the controller log and the annotation disappear. Then set the skip-reconcile annotation and repeat.

## What changed in your mental model?

Before: refresh, hard refresh and sync are three intensities of "update my app". After: they are two different kinds of action (look versus act) and one modifier (re-render). Every user action re-resolves branches; only the hard refresh re-renders; only the sync touches the cluster. Each one is just a field on the Application (an annotation or `operation`) that a controller consumes, which explains both who may trigger it and why a stuck controller makes the CLI hang.

## Can you explain this to a teammate?

A teammate says "I always click Sync, it fetches everything fresh anyway". Explain in two minutes, using the re-published chart example, which part of that is true (fresh revision resolution), which part is false (manifest cache), and the two-step habit you would teach instead.

## Red-team this design

> Ravi's platform publishes internal Helm charts and re-publishes the same version for hotfixes. To make sure fixes roll out, a CronJob runs every five minutes, lists all 600 Applications, and sets `argocd.argoproj.io/refresh: hard` on each with kubectl, then writes `operation.sync` with `syncStrategy.hook: {}` on any that are `OutOfSync`. The CronJob's ServiceAccount has `update` and `patch` on `applications.argoproj.io` in all namespaces. `timeout.reconciliation` is left at the default.

What can go wrong?

> [!success]- Discussion
> - **Load:** 600 hard refreshes every five minutes means 600 forced renders, chart pulls and diffs per cycle, on top of the normal poll. Repo server CPU, registry rate limits and Git `ls-remote` traffic all spike; real changes queue behind the noise.
> - **Lost sync options:** kubectl-written operations do not inherit `spec.syncPolicy.syncOptions`, so apps that rely on `CreateNamespace=true`, `ServerSideApply=true` or `RespectIgnoreDifferences=true` sync differently from their spec.
> - **Bypassed controls:** writing `operation` directly skips Argo CD RBAC, `override` checks and the `OperationStarted` event that the API server's `Sync` records (only the controller's `OperationCompleted` event remains). The controller still enforces project rules and sync windows, but the CronJob is a privileged actor with write access to every Application in every namespace, so a compromised CronJob image can sync, retarget (edit `spec.source`) or delete apps.
> - **Races:** writing `operation` while one exists fails or, with `kubectl apply`, can clobber fields. Syncing on `OutOfSync` read before the hard refresh finished acts on stale status.
> - **Root cause untouched:** mutable versions mean any two renders can differ, so rollbacks and audits are unreliable.
> - **Better:** make chart versions immutable (registry policy, CI check), use automated sync for apps that should follow Git, use webhooks for speed, and keep hard refresh as a manual, per-app tool.

## Common interview and system-design question

*"In Argo CD, what is the difference between refresh, hard refresh and sync, and when would you use each?"* A strong answer separates comparing from applying (different queues, different status fields: sync status versus operation state), explains the annotation mechanism for refresh and the `operation` field for sync, and names the caches: user actions skip the refs cache, only hard refresh skips the manifest cache, and sync never does, so content changed outside Git needs a hard refresh before a sync. Strong candidates mention that periodic refreshes may use the 3-minute refs cache, that a user refresh bypasses the repository-error grace period, that writing `operation` is equivalent to sync permission, and that hard refresh does not reset the cluster cache.

## What to build next

Read [[02 - How Diffing Works]] to see what the comparison that every refresh runs actually computes, then [[12 - Reconciliation Timing and Webhooks]] to tune how often refreshes happen without anyone clicking.

**Next:** [[02 - How Diffing Works]]
