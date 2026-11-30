#argocd #app-controller #sync #scaling

# The application controller

> [!abstract] What you will learn
> - What `argocd-application-controller` owns: comparing desired and live state, writing `status`, and executing sync and deletion operations.
> - The work queues inside it (refresh, operation, comparison-type, project, and the two hydration queues), what feeds each one and how many workers drain it by default.
> - What triggers a refresh, how the controller chooses a comparison level (`CompareWith`), and which cache-bypass flags each trigger sends to the repo server.
> - How one reconciliation pass runs, from `needRefreshAppStatus` through `CompareAppState` to the status patch, including the repo-error grace period and the diff cache.
> - How an operation runs: the fresh read, phases, retries, the sync timeout, the 30-second requeue, and the forced refresh afterwards.
> - Why the real Git polling cadence is "every two to four minutes or so" with default settings, not exactly every three.
> - Which logs, metrics and settings to use when the controller is slow or stuck.

## The problem

An `Application` says "this source, rendered, should be running on that cluster". Something must repeatedly answer three questions for thousands of applications: what should be there (ask the repo server), what is there (ask the cluster), and do they match. When asked to, it must also change the cluster until they do, without stepping on a sync that is already running, and without hammering Git, the repo server or the Kubernetes API.

`argocd-application-controller` is that something. It is a Kubernetes controller in the usual sense, a set of informers feeding work queues drained by worker goroutines, but with two twists. First, it does not watch the clusters it manages through ordinary informers; it keeps its own cache of every resource in every managed cluster (the subject of [[06 - The Cluster Cache]]). Second, it separates *looking* (refresh) from *acting* (operation) into different queues with different workers, so that a slow sync never blocks status updates for other applications.

This chapter traces the controller's own code: `controller/appcontroller.go` (queues, triggers, operations), `controller/state.go` (comparison) and the entry points of `controller/sync.go`. What the `Application` fields mean is in [[02 - The Application Resource End to End]]; how diffs, sync phases and health work in detail is in [[02 Argo CD/03 Sync, Diff and Health/_landing]].

## What the controller owns

| Concern | Where | Notes |
|---|---|---|
| Watching `Application` and `AppProject` objects | `newApplicationInformerAndLister`, `NewAppProjectInformer` | Watches the control-plane namespace, or all namespaces filtered by `--application-namespaces` |
| Deciding whether an application needs a refresh | `needRefreshAppStatus` | Cheap checks on the informer's copy; most queue items stop here |
| Comparing desired and live state | `appStateManager.CompareAppState` in `controller/state.go` | Calls the repo server for desired state and the cluster cache for live state |
| Writing `status` (sync, health, resources, conditions, summary) | `persistAppStatus` | JSON merge patch on the `Application`; skipped when nothing changed |
| Storing the resource tree and managed-resource diffs for the UI | `setAppManagedResources` | Written to Redis, not to the `Application` |
| Executing sync operations | `processRequestedAppOperation`, `appStateManager.SyncAppState` | Drives the gitops-engine sync state machine |
| Starting automated syncs | `autoSync` | Writes an `operation` onto the `Application`, which the operation queue then executes |
| Deleting application resources and finalizers | `finalizeApplicationDeletion` | Runs on the operation queue |
| Watching managed clusters | `statecache.LiveStateCache` | See [[06 - The Cluster Cache]] |
| Cluster info (version, resource counts, connection state) | `clusterInfoUpdater`, `controller/clusterinfoupdater.go` | Every 10 s by default (`ARGO_CD_UPDATE_CLUSTER_INFO_TIMEOUT`), written to Redis for the API server |

The controller runs as a StatefulSet. There is no leader election in `controller/` or in its command: every replica is active, and work is divided by sharding clusters across replicas (`canProcessAppWithDestination` asks `clusterSharding.IsManagedCluster`). An application whose destination cluster belongs to another shard is ignored by this replica's event handlers. Sharding algorithms and their maturity labels are in [[04 - Controller Sharding and Dynamic Cluster Distribution]].

## The queues

`NewApplicationController` creates six client-go rate-limited work queues (a work queue deduplicates keys: a key added ten times before a worker picks it up is processed once):

| Queue (`name` given in code) | Key | Fed by | Workers |
|---|---|---|---|
| `app_reconciliation_queue` (`appRefreshQueue`) | `namespace/name` | Application informer add/update/delete, `requestAppRefresh` | `--status-processors`, default 20 |
| `app_operation_processing_queue` (`appOperationQueue`) | `namespace/name` | Application updates that carry an `operation` or a deletion timestamp; managed resource changes during a sync; the operation's own requeue | `--operation-processors`, default 10 |
| unnamed (`appComparisonTypeRefreshQueue`) | `namespace/name/level` | `requestAppRefresh` with both a level and a delay (self-heal back-off) | 1 |
| `project_reconciliation_queue` (`projectRefreshQueue`) | project key | AppProject informer | 1 |
| `app_hydration_queue` (`appHydrateQueue`) | application | Application updates, only when the source hydrator is enabled | 1 |
| `manifest_hydration_queue` (`hydrationQueue`) | source repo, revision, destination branch | The hydrate queue | `--hydration-processors`, default 5 |

All queues share one rate limiter configuration from `pkg/ratelimiter/ratelimiter.go`: a token bucket (`WORKQUEUE_BUCKET_SIZE` 500, `WORKQUEUE_BUCKET_QPS` set to the maximum float, which disables it) combined with a per-item exponential limiter (`WORKQUEUE_BASE_DELAY_NS` 1 ms, `WORKQUEUE_MAX_DELAY_NS` 1 s, `WORKQUEUE_BACKOFF_FACTOR` 1.5, `WORKQUEUE_FAILURE_COOLDOWN_NS` 0). With a cooldown of 0 the per-item limiter resets on every call, so by default `AddRateLimited` means "add after 1 ms". The knobs and when to turn them on are described in `docs/operator-manual/high_availability.md`, "Rate Limiting Application Reconciliations".

The two queues that matter day to day are the refresh queue and the operation queue. A refresh is meant to take milliseconds to seconds; an operation can take minutes (waiting for hooks, waves and health). Keeping them apart, with separate worker pools, is why one slow sync does not delay status for everything else.

## What triggers a refresh

Every path into the refresh queue ends up in `processAppRefreshQueueItem`, which first calls `needRefreshAppStatus`. That function decides whether anything needs doing and at which **comparison level** (`CompareWith` in `controller/appcontroller.go`):

| Level | Value | Meaning |
|---|---|---|
| `CompareWithLatestForceResolve` | 3 | Compare against the latest revision; resolve branch and tag names without the revision cache |
| `CompareWithLatest` | 2 | Compare against the latest revision; the revision cache may answer |
| `CompareWithRecent` | 1 | Compare against the revision already in `status.sync.revision` (no new resolution) |
| `ComparisonWithNothing` | 0 | Do not compare; only rebuild the resource tree from cached managed resources |

The level determines what the controller asks of the repo server. In the refresh pass, `noCache` is `refreshType == hard` and `noRevisionCache` is `level == CompareWithLatestForceResolve`; [[04 - The Repo Server]] explains what each flag bypasses.

| Trigger | How it arrives | Level | Bypasses manifest cache? | Bypasses revision cache? |
|---|---|---|---|---|
| `argocd.argoproj.io/refresh: normal` annotation (UI "Refresh", `argocd app get --refresh`) | Informer update | 3 | No | Yes |
| `argocd.argoproj.io/refresh: hard` annotation (`--hard-refresh`) | Informer update | 3 | Yes | Yes |
| `spec.source` or `spec.sources` differs from `status.sync.comparedTo` | Informer update | 3 | No | Yes |
| Comparison expired (`timeout.reconciliation`) | Informer resync with jitter | 2 | No | No |
| Hard comparison expired (`timeout.hard.reconciliation`, off by default) | Informer resync | 2, hard | Yes | No |
| `spec.destination`, `spec.ignoreDifferences` or `managedNamespaceMetadata` differs | Informer update | 2 | No | No |
| Automated sync or self-heal switched on | Informer update | 2 | No | No |
| A managed (top-level, tracked) resource changed in the cluster | Cluster cache handler `handleObjectUpdated` | 1 | No | No |
| A child of a managed resource, or a resource in a namespace with orphaned-resource monitoring, changed | `handleObjectUpdated` | 0 | n/a | n/a |
| A manual sync finished | `processRequestedAppOperation` | 3 | No | Yes |
| An automated sync finished | `processRequestedAppOperation` | 2 | No | No |

The annotation checks come first in `needRefreshAppStatus`; then source differences; then expiry; then destination, managed namespace metadata and ignore rules; and last, levels requested internally through `requestAppRefresh`, which stores the highest level requested per application in `refreshRequestedApps` until a worker consumes it.

### Why the polling cadence is not exactly three minutes

The upstream HA guide says "The controller polls Git every 3m by default". In the code there is no timer per application. The cadence comes from three defaults in `cmd/argocd-application-controller/commands/argocd_application_controller.go`:

- `--app-resync` (`ARGOCD_RECONCILIATION_TIMEOUT`, from `timeout.reconciliation` in `argocd-cm`): 120 s.
- `--app-resync-jitter` (`ARGOCD_RECONCILIATION_JITTER`, from `timeout.reconciliation.jitter`): 60 s.
- `--app-hard-resync` (`ARGOCD_HARD_RECONCILIATION_TIMEOUT`, from `timeout.hard.reconciliation`): 0, disabled.

The Application informer is created with a resync period equal to the reconciliation timeout. Every 120 s the informer replays every Application to `UpdateFunc` with an unchanged `resourceVersion`; the handler then enqueues each one after a random delay between 0 and the jitter. When the worker picks it up, `comparisonExpiry` checks whether `status.reconciledAt` plus 120 s is in the past. If the previous comparison happened slightly later in its own jitter window, the check fails and the application waits for the next resync 120 s later. The result, derived from the code rather than stated in the docs, is that with defaults (timeout T = 120 s, jitter J = 60 s) consecutive periodic Git comparisons of one application are 120 to 300 s apart: T to T+J when the expiry check passes, 2T−J to 2T+J when it just misses. The docs' "3m" is a rounded description, not a bound. Webhooks are the way to make Git changes visible within seconds; see [[12 - Reconciliation Timing and Webhooks]].

`status.reconciledAt` is only updated when the level is at least `CompareWithLatest` (or was never set). Refreshes caused by cluster changes (level 1) do not push the next Git check further away.

Setting `timeout.reconciliation` to `0` disables time-based expiry: `--app-resync 0` becomes a 100-year resync period in the command, and `comparisonExpiry` treats a timeout of 0 or less as "never expires". The controller then relies entirely on webhooks, manual refreshes and cluster events.

## One reconciliation pass

```mermaid
flowchart TD
    Q["appRefreshQueue item"] --> N{"needRefreshAppStatus"}
    N -->|"no"| Done["return (most items)"]
    N -->|"level 0"| Tree["rebuild tree from cached managed resources"]
    Tree --> P1["persist summary and status"]
    N -->|"level 1 to 3"| Cond["refreshAppConditions: project and spec checks"]
    Cond -->|"errors"| Unknown["sync Unknown, health Unknown, persist"]
    Cond --> Cmp["CompareAppState"]
    Cmp -->|"ErrCompareStateRepo"| Skip["skip this pass (repo error grace)"]
    Cmp --> Norm["normalizeApplication"]
    Norm --> Store["setAppManagedResources: diffs and tree to Redis"]
    Store --> SW{"sync window allows?"}
    SW -->|"yes"| Auto["autoSync"]
    SW -->|"no"| Stat["build new status"]
    Auto --> Stat
    Stat --> Fin["pre-delete and post-delete finalizers"]
    Fin --> P2["persistReconciliationStatus"]
```

Step by step, `processAppRefreshQueueItem`:

1. Reads the application from the informer cache and calls `needRefreshAppStatus` on that shared copy. Only if a refresh is needed does it deep-copy the object.
2. For level 0, resolves the destination, reads the cached managed-resource diffs from Redis, rebuilds the resource tree from the cluster cache (`getResourceTree`), updates `status.summary` and persists. If the cached diffs are missing it falls through to a full comparison.
3. `refreshAppConditions` loads the project and validates the spec against it (`argo.ValidatePermissions`). Errors set sync and health to `Unknown`, clear the cached tree and stop.
4. Chooses the revisions to compare: `spec.source.targetRevision` (or each of `spec.sources`), except at level 1 where it uses `status.sync.revision(s)`. If the application's last operation carried local manifests (`argocd app sync --local`), those are passed through.
5. Calls `CompareAppState` (next section).
6. `normalizeApplication` patches the spec if normalisation changed it.
7. `setAppManagedResources` masks Secret data (`hideSecretData`), builds the tree including orphaned resources when the project monitors them, and writes both to Redis under the application's instance name.
8. If the project's sync windows allow syncing, calls `autoSync`, which may write an `operation` to the Application. Otherwise logs `Sync prevented by sync window`.
9. Fills `status.sync`, `status.health`, `status.resources` (sorted), source types, `controllerNamespace`, and `reconciledAt` (level 2 or 3 only).
10. Adds or removes the pre-delete and post-delete hook finalizers before persisting, so an application cannot appear `Synced` without the finalizer that guarantees its delete hooks run.
11. `persistReconciliationStatus`: patches the status, then removes the refresh annotation.

Every pass ends with a `Reconciliation completed` log line carrying `time_ms`, `patch_ms`, `setop_ms` and per-step checkpoints such as `compare_app_state_ms`, and observes `argocd_app_reconcile`.

### CompareAppState

`CompareAppState` in `controller/state.go` is the heart of "is it in sync":

1. **Desired state.** `GetRepoObjs` lists Helm and OCI repositories and credentials permitted by the project, reads settings (Kustomize, Helm, tracking method, installation ID, enabled source types), gets the destination cluster's Kubernetes version and API resources from the cluster cache, and for each source calls `evaluateRevisionChanges` and then `GenerateManifest` on the repo server. `evaluateRevisionChanges` short-circuits when the target revision equals the synced revision, and calls `UpdateRevisionForPaths` when the `manifest-generate-paths` annotation is set; its result becomes `revisionsMayHaveChanges`, which later tells auto-sync whether a new commit actually touched the application.
2. **Repo error grace period.** If manifest generation fails and the call allowed the revision cache, the first failure only records a timestamp and returns `ErrCompareStateRepo`; the refresh pass logs `Ignoring temporary failed attempt to compare app state against repo` and stops without touching status. Further failures within `--repo-error-grace-period-seconds` (default 180, the resync plus jitter defaults) are ignored the same way. After the grace period, or immediately for a force-resolve comparison, the failure becomes a `ComparisonError` condition and sync status `Unknown`. A transient repo-server or Git blip therefore does not flap every application to `Unknown`.
3. **Normalise targets.** `NormalizeTargetObjects` deduplicates targets (raising a `RepeatedResourceWarning` condition) and applies tracking metadata; resources excluded in `resource.exclusions` are dropped with an `ExcludedResourceWarning`.
4. **Live state.** `liveStateCache.GetManagedLiveObjs` returns, from the cluster cache, every top-level object whose tracking metadata names this application, plus any object matching a target by key. Live objects the project does not permit are dropped.
5. **Reconcile.** gitops-engine's `sync.Reconcile` pairs targets with live objects by resource key, producing aligned `Target` and `Live` slices (a missing side is `nil`).
6. **Diff.** `argodiff.StateDiffs` computes per-resource diffs using `ignoreDifferences`, resource overrides, the tracking method, and either client-side or server-side diff. The **diff cache** (`useDiffCache`) reuses the previous diffs stored in Redis when nothing that could change them has changed: no hard refresh, sync status not `Unknown`, no refresh annotation, comparison not expired (server-side diff may still use it), same revisions (or unchanged `manifest-generate-paths` with matching targets under server-side diff), and the spec equal to `comparedTo`.
7. **Per-resource status.** Hooks, ignored resources and objects not owned by this application do not affect sync status. A resource is `OutOfSync` if its diff is modified, it is missing live, or it exists live but not in Git (unless annotated `IgnoreExtraneous`). Resources the project does not permit get `Unknown`. If anything failed to load, every resource and the application are `Unknown`.
8. **Health.** `setApplicationHealth` aggregates resource health; see [[09 - Health Assessment and Lua Health Checks]].
9. **Conditions.** Source integrity failures, shared-resource warnings and comparison errors are set on the application.

### Persisting status

`persistAppStatus` emits Kubernetes events when sync or health status changes (and is the only place that sets `status.health.lastTransitionTime`), builds a JSON merge patch between the old and new status, and skips the API call entirely when the patch is empty (`No status changes. Skipping patch`). If the API server rejects the patch as too large, it falls back to writing only an `UnknownError` condition explaining that the status exceeds the Kubernetes size limit, and suggests `ApplyOutOfSyncOnly=true`, a lower `revisionHistoryLimit` or splitting the application.

The controller's own status patch triggers another informer update. That event goes through `requestAppRefresh` like any other, and `needRefreshAppStatus` normally returns "no refresh needed" on it, which is why most queue items cost almost nothing.

The refresh annotation is removed afterwards by `handleRefreshAnnotation` with a JSON Patch that first `test`s the `argocd.argoproj.io/refresh-timestamp` value. If someone requested another refresh while this pass ran, the timestamp differs, the test fails, and the annotations stay so that another refresh happens.

## Operations

A sync, whether manual or automated, starts as an `operation` field written onto the `Application` (by the API server for manual syncs, by `autoSync` for automated ones). The informer update handler sees `shouldProcessOperation` (an operation is set, or a deletion timestamp is) and adds the key to the operation queue.

```mermaid
sequenceDiagram
    participant API as "API server or autoSync"
    participant K as "Kubernetes API"
    participant OQ as "Operation worker"
    participant SM as "appStateManager"
    participant GE as "gitops-engine sync context"
    API->>K: "patch Application: set operation"
    K-->>OQ: "informer update, key added to operation queue"
    OQ->>K: "GET Application (fresh, not from informer)"
    OQ->>K: "status.operationState = Running"
    OQ->>SM: "SyncAppState"
    SM->>SM: "CompareAppState(noCache=false, noRevisionCache=true)"
    SM->>GE: "NewSyncContext, Sync()"
    GE-->>SM: "phase, message, resource results"
    SM-->>OQ: "updated operationState"
    OQ->>K: "JSON patch with test on phase"
    Note over OQ: "requeue after 30 s, or 5 s after a managed resource changes"
    OQ->>OQ: "on completion request refresh"
```

`processAppOperationQueueItem` and `processRequestedAppOperation`, in order:

1. **Fresh read.** Because both the API server and the controller write `Application` objects, the informer copy may be stale, so the worker `GET`s the object from the API server before acting. If it has gone, the app is evicted from caches.
2. **Deletion branch.** If there is no operation but a deletion timestamp, `finalizeApplicationDeletion` runs (cascade delete, delete hooks, finalizer removal; see [[11 - Orphaned Resources, Finalizers and Application Deletion]]). Failures become a `DeletionError` condition.
3. **Start or resume.** A new operation gets a fresh `OperationState` in phase `Running`, written with a JSON Patch that `test`s the expected previous phase. An in-progress one resumes; if `--sync-timeout` (default 0, no timeout) has elapsed, the state moves to `Terminating`.
4. **Retry wait.** A failed attempt with a retry strategy is kept in `Running` with `finishedAt` set; the worker computes the next retry time from the back-off and requeues until then. With `retry.refresh: true`, the retry drops the pinned revision and syncs the latest.
5. **Sync.** `SyncAppState` (`controller/sync.go`) generates a sync ID, refuses to run if a sync window blocks it (unless terminating), calls `CompareAppState` with `noRevisionCache=true` so the target revision is freshly resolved, pins the resolved SHA in `syncResult.revision`, refuses on `FailOnSharedResource=true` with shared resources or on comparison and spec errors, builds the REST config (impersonating the project's destination service account when sync impersonation, a Beta feature, is enabled; see [[06 - Sync Impersonation and Multi-Tenant Designs]]), and hands everything to gitops-engine's `sync.NewSyncContext`. Each call to `Sync()` advances the state machine as far as it can without blocking: phases, waves, hooks and health waits are covered in [[06 - Sync Phases, Waves and Hooks]]. On success, revision history is recorded.
6. **Failure handling.** A `Failed` or `Error` phase with retries left becomes `Running` with `retryCount` incremented and a message naming the next attempt. Automated syncs default to `retry.limit: 5` when the Application has no retry policy (`autoSync`).
7. **Write back.** The new state is patched with a `test` on `Running`, so a `Terminating` request written by a user meanwhile is not clobbered; the conflict makes the next pass run in terminating mode.
8. **Requeue.** A deferred function always re-adds the key after `appOperationMaxRequeueInterval` (30 s), shortened to the remaining sync timeout if one is set. Separately, `handleObjectUpdated` adds the key after `appOperationRequeueDelay` (5 s) whenever a managed resource changes, which batches the burst of resource events during a sync into one pass. When the operation is finished, the next pass finds no `operation` and exits immediately.
9. **Completion.** When a non-dry-run sync completes, the worker requests a refresh: level 3 for manual syncs (so the UI does not show a just-synced app as `OutOfSync`) and level 2 for automated ones (to avoid an `ls-remote` storm on monorepo commits).

Concurrent cluster writes from all syncs share one semaphore, `--kubectl-parallelism-limit` (default 20), acquired in `onKubectlRun`; waiting work shows up in `argocd_kubectl_exec_pending`.

`autoSync` itself (when it fires, prune and self-heal rules, the "already attempted" check, and the self-heal back-off of 2 s initial, factor 3, cap 300 s by default) is the subject of [[07 - Automated Sync, Self-Heal and Prune]].

## Example

Ravi's instance manages 1,200 applications. Status updates lag minutes behind, and syncs queue up behind each other. The HA guide suggests 50 status and 25 operation processors for 1,000 applications. He also wants Git changes to show up only through webhooks and a slower safety-net poll.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  controller.status.processors: "50"
  controller.operation.processors: "25"
  # Large Helm charts sometimes take longer than the 60 s default to render.
  controller.repo.server.timeout.seconds: "120"
```

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
data:
  # Safety-net poll; webhooks deliver changes in seconds.
  timeout.reconciliation: 600s
  timeout.reconciliation.jitter: 120s
```

To check one application immediately, Asha requests a refresh. The CLI and UI do this by setting two annotations, which the controller consumes and removes:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: checkout
  namespace: argocd
  annotations:
    argocd.argoproj.io/refresh: normal
    argocd.argoproj.io/refresh-timestamp: "2026-11-30T10:15:00.123456789Z"
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: checkout
  destination:
    name: staging
    namespace: checkout
```

> [!info] Built from
> `docs/operator-manual/high_availability.md` ("argocd-application-controller"), the env-to-key wiring in `manifests/base/application-controller/argocd-application-controller-statefulset.yaml`, `docs/operator-manual/argocd-cm.yaml`, and `util/argo/argo.go` `RefreshApp` (which writes the two annotations) at v3.6.3. The Application was validated against the v3.6.3 CRD; `RefreshApp` writes the timestamp in Go's RFC 3339 format with nanoseconds; the value shown is illustrative. Both ConfigMaps are read at startup, so the controller StatefulSet needs a restart.

With the new timeouts, the informer resyncs every 600 s and spreads each application over a 120 s window, so the repo server sees roughly a fifth of the periodic load. The refresh annotation on `checkout` takes the level-3 path: the repo server re-resolves `main` without its revision cache, and the controller removes both annotations after persisting status.

## Under the hood

The code path of a refresh and an operation, in the order it runs (all in `argo-cd` at v3.6.3):

1. **`cmd/argocd-application-controller/commands/argocd_application_controller.go`, `NewCommand`.** Reads defaults (`defaultAppResyncPeriod = 120`, `defaultAppResyncPeriodJitter = 60`, `defaultAppHardResyncPeriod = 0`, `defaultRepoErrorGracePeriod = 180`), turns a resync of 0 into a 100-year period, builds the repo-server client set with `--repo-server-timeout-seconds` (default 60), wraps the Redis cache in a two-level client with a 10-minute in-memory layer, builds the cluster sharding cache and the self-heal back-off, and calls `controller.NewApplicationController`, then `Run`.
2. **`controller/appcontroller.go`, `NewApplicationController`.** Creates the queues with `ratelimiter.NewCustomAppControllerRateLimiter`, the Application and AppProject informers, the metrics server (with the dynamic-distribution readiness check), the live state cache (`statecache.NewLiveStateCache`, with `handleObjectUpdated` as its callback) and the `appStateManager`.
3. **`Run`.** Registers the cluster info updater, initialises sharding from the cluster and app lists, starts the informers, `stateCache.Init()`, waits for informer sync, starts `stateCache.Run` and the metrics server, then starts `statusProcessors` refresh workers, `operationProcessors` operation workers, one comparison-type worker, one project worker and, if the hydrator is enabled, the hydration workers.
4. **`applicationEventHandlerFuncs`.** `AddFunc` invalidates the app's local cached state and enqueues it; `UpdateFunc` adds jitter on resync events, raises the level to `CompareWithLatest` when automation was just enabled, enqueues refresh, hydration and (if needed) operation work, and updates sharding; `DeleteFunc` enqueues immediately.
5. **`handleObjectUpdated`.** Called by the cluster cache with the set of applications a changed object belongs to. Skips the application object itself, applications on other shards and apps whose project cannot be resolved; requests level 1 for managed top-level objects and level 0 otherwise; for managed objects of an application with an operation, also enqueues the operation after 5 s.
6. **`processAppRefreshQueueItem` → `needRefreshAppStatus` → `refreshAppConditions` → `appStateManager.CompareAppState` (`controller/state.go`) → `GetRepoObjs` → `evaluateRevisionChanges` → repo server → `liveStateCache.GetManagedLiveObjs` → `sync.Reconcile` → `argodiff.StateDiffs` → `setApplicationHealth` → `setAppManagedResources` → `autoSync` → `persistReconciliationStatus` → `persistAppStatus` and `handleRefreshAnnotation`.**
7. **`processAppOperationQueueItem` → `processRequestedAppOperation` → `appStateManager.SyncAppState` (`controller/sync.go`) → `CompareAppState` → `sync.NewSyncContext` and `syncCtx.Sync` (gitops-engine `pkg/sync`) → `setOperationStateIfPhase` (JSON Patch with `test`) → deferred `appOperationQueue.AddAfter`.**

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Git changes appear only after several minutes | Normal polling cadence (resync plus jitter, plus the repo server's refs cache) | Configure webhooks; use refresh for urgent checks |
| `Context deadline exceeded` in `ComparisonError` | Manifest generation slower than `controller.repo.server.timeout.seconds` (default 60) | Raise the timeout; find the slow app in repo-server logs; scale repo servers |
| Status updates lag across all apps, `argocd_app_reconcile` long tail | Too few status processors for the number of apps, or slow repo server | Raise `controller.status.processors`; fix repo-server latency first |
| Syncs wait a long time to start | All operation workers busy with long syncs (hooks, health waits) | Raise `controller.operation.processors` |
| Application stuck `Unknown` after a repo outage ends | Error cached in the repo server (see [[04 - The Repo Server]]) or grace period not yet expired | Hard refresh |
| Brief Git outage, no status change | Expected: repo error grace period (default 180 s) suppresses the first failures | Nothing; lower `controller.repo.error.grace.period.seconds` if you want faster alerts |
| `Application status exceeds the Kubernetes resource size limit` condition | Status (resources, history) too big for etcd's object size limit | `ApplyOutOfSyncOnly=true`, lower `revisionHistoryLimit`, split the app |
| An application is never reconciled | Its destination belongs to another shard, it carries `argocd.argoproj.io/skip-reconcile: "true"` (Alpha), or its namespace is not in `application.namespaces` | Check sharding, the annotation, and the namespace list |
| Operation shows `Running` and never finishes | Waiting on hook or resource health, sync window blocking, or retry back-off | Read `status.operationState.message`; terminate if needed; set `controller.sync.timeout.seconds` |
| Sync loops: OutOfSync right after a successful sync | A field the cluster mutates is not ignored | `ignoreDifferences` or server-side diff ([[03 - Diff Customization and ignoreDifferences]]) |

## Debugging

- **Why did it refresh?** Look for `Refreshing app status (<reason>), level (<n>)`. Reasons include `normal refresh requested`, `hard refresh requested`, `spec.source differs`, `comparison expired, requesting refresh`, `spec.destination differs`, `spec.ignoreDifferences differs` and `controller refresh requested`. Cluster-triggered refreshes log `Requesting app refresh caused by object update` (Info for managed resources, Debug otherwise) with the object's kind, namespace and name.
- **Where did the time go?** `Reconciliation completed` carries `time_ms`, `patch_ms`, `setop_ms` and checkpoints (`comparison_with_nothing_ms`, `refresh_app_conditions_ms`, `compare_app_state_ms`, `set_app_managed_resources_ms`, `auto_sync_ms`, `persist_app_status_ms`). `GetRepoObjs stats` breaks down the repo-server part (`manifests_ms` and friends).
- **Operations.** `Initialized new operation`, `Resuming in-progress operation`, `Retrying operation ... Attempt #n`, `Terminating in-progress operation due to timeout`, `Finished processing requested app operation` (with `phase`, `retryCount`, `revisions`), and from `SyncAppState`, `sync/terminate complete` with the `syncId`.
- **Status writes.** `No status changes. Skipping patch` versus `Update successful`. Kubernetes events with reason `ResourceUpdated` record sync and health transitions; `OperationStarted` records automated syncs.
- **Metrics on port 8082** (`controller/metrics/metrics.go`): `argocd_app_reconcile{namespace,dest_server}` (histogram of reconcile duration), `argocd_app_info` (sync and health status, operation and phase per app), `argocd_app_sync_total{phase}`, `argocd_app_k8s_request_total` (API calls per app, including fallbacks when a cached version cannot be converted), `argocd_kubectl_exec_total` and `argocd_kubectl_exec_pending`, `argocd_redis_request_total`. Full list in [[03 - Argo CD Metrics and Alerting]].
- **Tracing.** Spans `controller.Refresh`, `controller.CompareAppState`, `controller.GetRepoObjs` (with a child per source), `controller.diff`, `controller.autoSync`, `controller.persistAppStatus`, `controller.Operation` and `controller.SyncAppState`; see [[04 - Logs, Tracing and Observability]].

> [!question] Verify against current documentation
> The queues are built with client-go names (`app_reconciliation_queue`, `app_operation_processing_queue`), and the controller's metrics endpoint also serves the controller-runtime registry. Whether client-go `workqueue_*` metrics labelled with these names are actually exported at v3.6.3 was not confirmed from source; check your `/metrics` output before building alerts on them.

## When to use which controller lever

| Situation | Lever | Trade-off |
|---|---|---|
| Many applications, status lags | `controller.status.processors` | More concurrent repo-server and Redis load |
| Syncs wait to start | `controller.operation.processors` | More concurrent writes to clusters (still capped by `controller.kubectl.parallelism.limit`) |
| Too much Git and repo-server traffic | Longer `timeout.reconciliation` plus webhooks | Slower detection without webhooks |
| Load spikes every resync | Larger `timeout.reconciliation.jitter` | Less predictable per-app timing |
| Need periodic full re-render (charts changing under the same version) | `timeout.hard.reconciliation` | Every hard expiry bypasses the manifest cache |
| Slow renders time out | `controller.repo.server.timeout.seconds` | Slow apps hold a status worker longer |
| Runaway syncs | `controller.sync.timeout.seconds` | Long legitimate syncs get terminated |
| Too many clusters for one replica | Sharding ([[04 - Controller Sharding and Dynamic Cluster Distribution]]) | Operational complexity; some algorithms are Alpha |

## Sources

- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `NewCommand` and flag defaults, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `NewApplicationController`, `Run`, `requestAppRefresh`, `handleObjectUpdated`, `processAppRefreshQueueItem`, `needRefreshAppStatus`, `comparisonExpiry`, `persistAppStatus`, `handleRefreshAnnotation`, `processAppOperationQueueItem`, `processRequestedAppOperation`, `setOperationStateIfPhase`, `autoSync`, `selfHealRemainingBackoff`, `newApplicationInformerAndLister`, `applicationEventHandlerFuncs`, `canProcessAppWithDestination`, `getResourceTree`, at v3.6.3
- `argo-cd` `controller/state.go`, `CompareAppState`, `GetRepoObjs`, `evaluateRevisionChanges`, `useDiffCache`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, at v3.6.3
- `argo-cd` `controller/clusterinfoupdater.go` at v3.6.3
- `argo-cd` `controller/metrics/metrics.go` at v3.6.3
- `argo-cd` `pkg/ratelimiter/ratelimiter.go`, `GetDefaultAppRateLimiterConfig`, `ItemExponentialRateLimiterWithAutoReset.When`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `IsRefreshRequested`, `ApplicationStatus.Expired`, at v3.6.3; `pkg/apis/application/v1alpha1/application_annotations.go`
- `argo-cd` `util/argo/argo.go`, `RefreshApp`, at v3.6.3
- `argo-cd` `manifests/base/application-controller/argocd-application-controller-statefulset.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md` and `docs/operator-manual/argocd-cm.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (Skip Application Reconcile: Alpha)
- `kubernetes-sigs/controller-runtime` `pkg/internal/metrics/workqueue.go` at v0.24.1 (read 2026-11-30)

## Key takeaways

- The controller separates looking (refresh queue, 20 workers by default) from acting (operation queue, 10 workers by default), so slow syncs do not stall status.
- Most queue items stop at `needRefreshAppStatus`; real work happens only when an annotation, a spec change, expiry or a cluster event asks for it.
- The comparison level decides cache use: user refreshes and spec changes force fresh revision resolution; periodic refreshes may use the 3-minute revision cache; cluster events compare against the already-synced revision.
- Default timing from code: 120 s reconciliation timeout plus up to 60 s jitter, driven by informer resyncs, giving consecutive periodic Git checks 120 to 300 s apart per application; hard reconciliation is off.
- `CompareAppState` combines repo-server output with cluster-cache objects, reconciles them by key, diffs (with a diff cache) and computes per-resource and app-level status; transient repo errors are hidden for 180 s by default.
- Operations always re-read the application, use optimistic `test` patches on the phase, requeue every 30 s (5 s after resource changes), and trigger a refresh when done.
- There is no leader election: replicas divide work by cluster shard.

## Common misconceptions

- **"The controller polls each app every 3 minutes."** It replays all apps from its informer every `timeout.reconciliation`, delays each by jitter, and only compares those whose `reconciledAt` has expired.
- **"A refresh syncs the application."** A refresh only compares and updates status. It can lead to a sync only through `autoSync`, which writes an operation for the operation queue.
- **"Every cluster event causes a Git fetch."** Cluster events request level 1 (compare against the synced revision) or level 0 (tree only); they do not resolve new revisions.
- **"Status is stored in Redis."** `status` lives on the `Application` object. Redis holds the resource tree, managed-resource diffs and cluster info for the UI and API server.
- **"Two controller replicas give high availability for the same apps."** Each cluster is handled by exactly one shard at a time; extra replicas spread clusters, they do not duplicate work.

## Self-check questions

1. Name the queue and the default number of workers that handle (a) a status refresh and (b) a sync.
2. An application's Deployment is scaled by an HPA. Which comparison level does the controller request, and does it contact Git?
3. Which triggers make the controller pass `noRevisionCache=true` to the repo server?
4. Explain why, with default settings, an application might go almost four minutes between two Git comparisons.
5. The Git server is down for 90 seconds. What do users see in the UI, and why?
6. Why does `processRequestedAppOperation` `GET` the Application from the API server instead of using the informer copy?
7. What stops a user's terminate request from being overwritten by a worker that is mid-sync?

> [!success]- Answers
> 1. (a) `app_reconciliation_queue`, `--status-processors` default 20. (b) `app_operation_processing_queue`, `--operation-processors` default 10.
> 2. The Deployment is a managed top-level object, so `handleObjectUpdated` requests `CompareWithRecent` (level 1). The comparison uses `status.sync.revision`, a SHA, which the repo server uses without `ls-remote`, and the manifest cache will normally answer. If an operation is running, the operation queue is also nudged after 5 s.
> 3. Level 3 (`CompareWithLatestForceResolve`): a refresh annotation (normal or hard), a changed `spec.source`/`spec.sources`, and the refresh after a manual sync. `SyncAppState` also calls `CompareAppState` with `noRevisionCache=true`.
> 4. Resyncs replay every app every 120 s, each delayed by a random 0 to 60 s. If the last comparison happened late in its jitter window and the next resync's delay is shorter, `reconciledAt + 120 s` is still in the future, so that pass is skipped and the app waits for the following resync, up to about 240 s plus jitter.
> 5. Probably nothing changes. The first repo error only records a timestamp and returns `ErrCompareStateRepo`, and further errors within the 180 s grace period are ignored, so status is not updated. Only after the grace period, or on a user-forced refresh, do `ComparisonError` and `Unknown` appear.
> 6. The informer copy may be stale because the API server and the controller both write Applications; acting on a stale copy could re-run a finished operation or miss a terminate request.
> 7. The worker writes `operationState` with a JSON Patch that first `test`s that the stored phase is still `Running`. If the user set `Terminating`, the test fails, and the next pass runs `SyncAppState` in terminating mode.

## Exercises

1. Read `needRefreshAppStatus` and write a table of its checks in evaluation order. For each, give an example Application change that would hit it.
2. With `timeout.reconciliation: 300s` and `timeout.reconciliation.jitter: 0s`, predict the cadence of Git comparisons for one app. Then add 120 s of jitter and predict again.
3. Trace `argocd app sync checkout` from the API server's patch to the final refresh, naming each function and each write to the Kubernetes API.
4. In your own instance (or a mental model of one), list which applications would be affected if one controller replica were killed, and for how long.
5. Read `useDiffCache` and list three situations where it returns `false` that a user would think of as "nothing changed".

## What changed in your mental model?

Before: the controller is a loop that periodically compares Git with the cluster and syncs. After: it is a set of queues with different jobs. A cheap gate (`needRefreshAppStatus`) discards most work; a comparison level picks how fresh the desired state must be; comparison combines two caches (repo-server manifests and the cluster cache); and syncing is a separate, resumable state machine that advances in short passes, re-reading the application each time and writing with optimistic checks.

## Can you explain this to a teammate?

A teammate asks: "I pushed a commit two minutes ago and Argo CD still shows the old revision. Is it broken?" In two minutes, explain the resync, jitter and expiry mechanism, the repo server's refs cache (3 minutes by default, or `timeout.reconciliation` when that key is set), what the Refresh button changes, and why webhooks are the real fix.

## Red-team this design

> To get "instant" GitOps without webhooks, an operator sets `timeout.reconciliation: 5s` and `timeout.reconciliation.jitter: 0s` on an instance with 2,000 applications in three monorepos. To be safe they also set `timeout.hard.reconciliation: 60s`. `controller.status.processors` is left at 20, and `controller.repo.server.timeout.seconds` is raised to 600 so that nothing ever times out.

What can go wrong?

> [!success]- Discussion
> - **5 s resync with no jitter:** every 5 s all 2,000 applications are enqueued at once. With 20 workers, the queue never drains, and each expired app calls the repo server; setting `timeout.reconciliation` also shortens the repo server's refs-cache TTL to 5 s (the repo server reads the same `ARGOCD_RECONCILIATION_TIMEOUT`, `reposerver/cache/cache.go`), so every expired app triggers a fresh `git ls-remote`: far more load on the Git server for no real gain over webhooks.
> - **Hard reconciliation every 60 s:** every application bypasses the manifest cache once a minute, so every Helm and Kustomize render runs constantly. The repo server saturates, and monorepo lock contention makes it worse.
> - **20 status workers:** far below what 2,000 apps need under this load; status for everything lags, the opposite of the goal.
> - **600 s repo-server timeout:** a stuck render holds a status worker for ten minutes, so a handful of slow apps can occupy most of the 20 workers.
> - **Better design:** webhooks for change detection (with `manifest-generate-paths`), `timeout.reconciliation` of several minutes with generous jitter as a safety net, hard reconciliation off or very rare, processors sized to the app count, and a repo-server timeout that fails fast enough to free workers.

## Common interview and system-design question

*"Walk me through what happens inside Argo CD between a commit landing in Git and the application showing OutOfSync, and then being synced."* A strong answer covers detection (webhook or resync plus jitter and expiry), the refresh queue and comparison level, `CompareAppState` calling the repo server and reading the cluster cache, the diff and status patch, then `autoSync` writing an operation, the operation queue's fresh read, `SyncAppState` and gitops-engine, the requeue loop and the final refresh. Strong candidates mention the cache-bypass flags, the repo error grace period, optimistic phase patches, and that replicas shard by cluster rather than electing a leader.

## What to build next

Do exercise 3 with `controller/appcontroller.go` open; tracing one sync end to end makes the two-queue design concrete. Then read [[06 - The Cluster Cache]], which explains where `GetManagedLiveObjs` and `handleObjectUpdated` get their data.

**Next:** [[06 - The Cluster Cache]]
