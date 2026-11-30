#argocd #argocd-core #sync #diff #health

# The Application resource end to end

> [!abstract] What you will learn
> - Every field of the `Application` custom resource at v3.6.3 (`pkg/apis/application/v1alpha1/types.go`): what it means, its default, and who writes it.
> - The three parts of an Application, `spec`, `status` and `operation`, and why `operation` is a top-level field and not part of `spec`.
> - How `source`, `sources` and `sourceHydrator` interact, and which one wins.
> - The full life of an Application: creation, validation, refresh, comparison, status, sync, history, and deletion, step by step through the code.
> - The annotations that steer it: refresh, hydrate, skip-reconcile, manifest-generate-paths.
> - Why the CRD has no status subresource and what that means for permissions.
> - How to read an Application's YAML to know exactly what Argo CD is doing.

## The problem

Everything in Argo CD revolves around one Kubernetes object. You write its `spec`; Argo CD's API server and controller communicate through its annotations, `operation` field and `status`; the UI and CLI are views of it. In [[01 - Argo CD Architecture Overview]] you saw that the API server and the controller never call each other. This chapter shows what they say to each other instead, and in which fields. If you can read an Application's full YAML and say "a hard refresh was requested, the last sync to revision X failed on the second retry, and auto-sync is waiting for self-heal backoff", you can debug most of Argo CD without opening the UI.

## The shape of the resource

The type is declared in `pkg/apis/application/v1alpha1/types.go`:

```go
type Application struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata"`
	Spec              ApplicationSpec    `json:"spec"`
	Status            ApplicationStatus  `json:"status,omitempty"`
	Operation         *Operation         `json:"operation,omitempty"`
}
```

The CRD (`manifests/crds/application-crd.yaml`) registers `applications.argoproj.io`, version `v1alpha1` only, namespaced, short names `app` and `apps`. It requires `metadata` and `spec`, and inside `spec` it requires `destination` and `project`. Its printer columns are `Sync Status`, `Health Status`, and, with `-o wide` (priority 10), `Revision` and `Project`.

> [!warning] There is no status subresource
> The type is marked `+genclient:noStatus` and the CRD declares `subresources: {}`. `status` is an ordinary part of the object: the controller writes it with plain merge patches on the main resource, and anyone with Kubernetes `update` or `patch` on `applications` can write `status` and `operation` too. Kubernetes RBAC on Application objects is therefore admin-level for Argo CD, and it bypasses Argo CD's own RBAC and the API server's validation. Grant it as you would grant `argocd` admin.

```mermaid
flowchart TB
    APP["Application"] --> META["metadata: name, namespace, labels, annotations, finalizers"]
    APP --> SPEC["spec: desired state, written by people or GitOps"]
    APP --> OP["operation: a requested action, written by the API server or the controller"]
    APP --> STATUS["status: observed state, written by the controller"]
    SPEC --> SRC["source or sources or sourceHydrator"]
    SPEC --> DEST["destination"]
    SPEC --> POL["project, syncPolicy, ignoreDifferences, info, revisionHistoryLimit"]
    STATUS --> SYNC["sync, health, resources, conditions"]
    STATUS --> OPS["operationState, history"]
```

## `spec`: the desired state

| Field | Type | Meaning | Default and notes |
|---|---|---|---|
| `source` | `ApplicationSource` | One source of manifests | Ignored if `sources` or `sourceHydrator` is set |
| `sources` | list of `ApplicationSource` | Several sources combined into one Application | Used when non-empty and `sourceHydrator` is unset. See [[06 - Multiple Sources]] |
| `sourceHydrator` | `SourceHydrator` | A dry source to render, a branch to commit rendered manifests to, and an optional staging branch. **Beta** | Wins over both `source` and `sources`. See [[09 - The Source Hydrator]] |
| `destination` | `ApplicationDestination` | Target cluster and namespace | Required |
| `project` | string | The AppProject this app belongs to | Required by the CRD, but `""` is treated as `default` (`ApplicationSpec.GetProject`) |
| `syncPolicy` | `SyncPolicy` | Automated sync, sync options, retry, managed namespace metadata | No automation by default |
| `ignoreDifferences` | list | Fields to ignore when diffing | See [[03 - Diff Customization and ignoreDifferences]] |
| `info` | list of `{name, value}` | Free-form information shown in the UI | None |
| `revisionHistoryLimit` | int64 | How many successful syncs to keep in `status.history` | 10 (`RevisionHistoryLimit` in `application_defaults.go`). `0` keeps none |

### Which source wins

The precedence is coded in `ApplicationSpec.GetSource`, `GetSources` and `HasMultipleSources`:

```go
func (spec *ApplicationSpec) HasMultipleSources() bool {
	return spec.SourceHydrator == nil && len(spec.Sources) > 0
}
```

1. `sourceHydrator` set: the app syncs from `sourceHydrator.syncSource` (repo defaults to the dry source's repo, revision is `syncSource.targetBranch`), and `source` and `sources` are ignored.
2. Otherwise, `sources` non-empty: all sources are used, in order, and `source` is ignored.
3. Otherwise `source`.

### `ApplicationSource`

| Field | Meaning |
|---|---|
| `repoURL` | Git URL, Helm repository URL, or OCI reference. The only required field in the CRD |
| `path` | Directory within a Git or OCI source |
| `targetRevision` | Git branch, tag, commit or semver constraint; Helm chart version. Empty means `HEAD` for Git |
| `chart` | Helm chart name, for Helm repository sources |
| `ref` | A name other sources in `sources` use to reference this one's files (for example `$values/...`) |
| `name` | Display name, used in multi-source apps |
| `tagPrefix` | Filters Git tags by prefix before evaluating a semver `targetRevision` |
| `helm` | `valueFiles`, `values`, `valuesObject`, `parameters`, `fileParameters`, `releaseName`, `version`, `passCredentials`, `ignoreMissingValueFiles`, `skipCrds`, `skipTests`, `skipSchemaValidation`, `namespace`, `kubeVersion`, `apiVersions` |
| `kustomize` | `namePrefix`, `nameSuffix`, `images`, `replicas`, `patches`, `components`, `ignoreMissingComponents`, `commonLabels`, `commonAnnotations`, `commonAnnotationsEnvsubst`, `forceCommonLabels`, `forceCommonAnnotations`, `labelWithoutSelector`, `labelIncludeTemplates`, `namespace`, `version`, `kubeVersion`, `apiVersions` |
| `directory` | `recurse`, `include`, `exclude`, `jsonnet`, `disableExtensionFilter` |
| `plugin` | `name`, `env`, `parameters` |

Tool-specific fields are covered in [[02 Argo CD/02 Sources and Manifest Generation/_landing]]. How the repo server decides which tool to use when you set none of them is in [[01 - Application Sources and Tool Detection]].

### `destination`

| Field | Meaning |
|---|---|
| `server` | URL of the target cluster's API server, for example `https://kubernetes.default.svc` (`KubernetesInternalAPIServerAddr`) |
| `name` | The cluster's name as registered in Argo CD, for example `in-cluster` |
| `namespace` | Namespace applied to namespaced resources that do not set `metadata.namespace` |

Set exactly one of `server` and `name`. With both, `argo.GetDestinationServer` (`util/argo/argo.go`) fails with "application destination can't have both name and server defined"; with a `name` that matches no cluster it fails with "there are no clusters with this name". See [[01 - Cluster Management and Credentials]].

### `syncPolicy`

| Field | Meaning | Default |
|---|---|---|
| `automated` | Presence turns on auto-sync | Off |
| `automated.enabled` | Explicit switch; `false` keeps the block but disables auto-sync | `nil` counts as enabled (`SyncPolicy.IsAutomatedSyncEnabled`) |
| `automated.prune` | Auto-sync may delete resources no longer in Git | `false` |
| `automated.selfHeal` | Auto-sync also reverts live drift when Git has not changed | `false` |
| `automated.allowEmpty` | Allow auto-sync with prune to delete everything | `false` |
| `syncOptions` | List of `Key=Value` options such as `CreateNamespace=true`, `ServerSideApply=true` | None. See [[05 - Sync Options]] |
| `retry.limit` | Retries for a failed sync | `0` means no retries; a negative value means unlimited (`processRequestedAppOperation` retries while `RetryCount < Limit` or `Limit < 0`) |
| `retry.backoff.duration`, `factor`, `maxDuration` | Backoff between retries | 5s, factor 2, max 3m (`DefaultSyncRetryDuration`, `DefaultSyncRetryFactor`, `DefaultSyncRetryMaxDuration`). Wait is `duration * factor^retryCount`, capped at `maxDuration` (`RetryStrategy.NextRetryAt`) |
| `retry.refresh` | On retry, resolve the latest revision instead of the original one | `false` |
| `managedNamespaceMetadata` | Labels and annotations for a namespace created with `CreateNamespace=true` | None |

Auto-sync behaviour in detail is in [[07 - Automated Sync, Self-Heal and Prune]].

## `operation`: a request, not a state

`operation` is how anything asks the controller to act. It is a top-level field so that `spec` stays purely declarative and `status` stays purely observed.

| Field | Meaning |
|---|---|
| `sync.revision` / `sync.revisions` | Revision to sync to (per source for multi-source). Empty means use the spec |
| `sync.prune`, `sync.dryRun` | Delete extra resources; only simulate |
| `sync.syncStrategy` | `apply` (plain apply, optional `force`) or `hook` (the default, runs hooks) |
| `sync.resources` | Subset of resources for a selective sync |
| `sync.source` / `sync.sources` | Override sources, set by rollback |
| `sync.manifests` | Local manifests (`argocd app sync --local`), requires the `override` permission |
| `sync.syncOptions` | Per-operation sync options |
| `sync.autoHealAttemptsCount` | How many self-heal attempts led here |
| `initiatedBy.username` / `initiatedBy.automated` | Who asked: a user, or the controller's auto-sync |
| `info` | Free-form `{name, value}` items attached by the requester |
| `retry` | Retry strategy copied from `syncPolicy.retry` or the request |

Rules enforced in code:

- **One at a time.** `argo.SetAppOperation` refuses to set an operation while one exists, with "another operation is already in progress", and clears `status.operationState` when it sets a new one.
- **Not on create.** The API server's `Create` drops an `operation` included in a new Application, logging that it "could have allowed them to bypass branch protection rules by setting manifests directly" (`server/application/application.go`, `Create`). Through the Kubernetes API there is no such check, which is one more reason Kubernetes write access to Applications is admin-level.
- **Cleared on completion.** When the operation reaches `Succeeded`, `Failed` or `Error`, the controller's JSON patch replaces `status.operationState` and sets `/operation` to `null` in one request (`controller/appcontroller.go`, `operationStatePatch`).

## `status`: what the controller observed

| Field | Meaning | Written by |
|---|---|---|
| `sync.status` | `Synced`, `OutOfSync` or `Unknown` (`SyncStatusCode`) | Controller, every reconciliation |
| `sync.revision` / `sync.revisions` | The resolved revision(s) the comparison used | Controller |
| `sync.comparedTo` | The `source`/`sources`, `destination` and `ignoreDifferences` used for that comparison | Controller |
| `health.status`, `health.message` | Aggregated health: `Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`, `Unknown` | Controller |
| `health.lastTransitionTime` | When health last changed | Controller, only in `persistAppStatus` |
| `resources` | One entry per managed resource: group, version, kind, namespace, name, sync status, health, hook flag, `requiresPruning`, `syncWave`, `requiresDeletionConfirmation` | Controller |
| `conditions` | Errors and warnings: `InvalidSpecError`, `ComparisonError`, `SyncError`, `DeletionError`, `UnknownError`, `SharedResourceWarning`, `RepeatedResourceWarning`, `ExcludedResourceWarning`, `OrphanedResourceWarning` | Controller |
| `reconciledAt` | When the app was last compared against the latest Git state | Controller |
| `operationState` | The current or last operation: `operation`, `phase`, `message`, `syncResult`, `startedAt`, `finishedAt`, `retryCount` | Controller |
| `history` | Past successful full syncs: `id`, `revision`/`revisions`, `source`/`sources`, `deployStartedAt`, `deployedAt`, `initiatedBy` | Controller |
| `sourceType` / `sourceTypes` | Detected tool: `Helm`, `Kustomize`, `Directory`, `Plugin` | Controller |
| `summary` | External URLs, images, and whether this is an app of apps | Controller |
| `resourceHealthSource` | Empty (health inline in `resources`) or `appTree` (health kept in Redis) | Controller |
| `controllerNamespace` | Namespace of the controller that reconciled it | Controller |
| `sourceHydrator` | Last and current hydration operations, last compared dry revision | Controller |
| `observedAt` | Deprecated: "controller no longer updates ObservedAt field" | Nobody |

Operation phases come from gitops-engine (`gitops-engine/pkg/sync/common/types.go`): `Running`, `Terminating`, `Failed`, `Error`, `Succeeded`. The last three are "completed".

## `metadata`: annotations and finalizers that drive behaviour

| Key | Set by | Effect |
|---|---|---|
| `argocd.argoproj.io/refresh: normal` or `hard` | API server (`argo.RefreshApp`), webhook handler, users | Asks the controller to refresh now. `hard` also bypasses the manifest cache. Removed by the controller after the refresh |
| `argocd.argoproj.io/refresh-timestamp` | Set with the refresh annotation | Identifies one refresh request, so a newer request is not removed by mistake |
| `argocd.argoproj.io/hydrate`, `hydrate-timestamp` | API server on refresh, webhook handler | Same mechanism for the Source Hydrator |
| `argocd.argoproj.io/skip-reconcile: "true"` | Users, external controllers. **Alpha** | The controller ignores the app entirely (`canProcessAppWithDestination`) |
| `argocd.argoproj.io/manifest-generate-paths` | Users | Paths that affect this app, used to skip work on unrelated commits. See [[05 - Manifest Generation at Scale]] |
| `argocd.argoproj.io/managed-by-url` | Users | URL of the Argo CD instance managing this app, validated by the API server |
| `notified.notifications.argoproj.io` | Notifications controller | Records which notifications were already sent |
| Finalizer `resources-finalizer.argocd.argoproj.io` | Users, the API server on cascading delete | Delete the app's resources before the app (foreground by default) |
| Finalizers `resources-finalizer.argocd.argoproj.io/foreground` and `/background` | Same | Choose the propagation policy for that deletion |
| Finalizers `pre-delete-finalizer.argocd.argoproj.io`, `post-delete-finalizer.argocd.argoproj.io` (and their `/cleanup` variants) | Controller, when manifests contain PreDelete or PostDelete hooks | Run those hooks around deletion |

Resources the app deploys are linked back to it by resource tracking: by default the `argocd.argoproj.io/tracking-id` annotation (`TrackingMethodAnnotation` is the default in `SettingsManager.GetTrackingMethod`), which embeds `InstanceName`, `<namespace>_<name>` when the Application is not in the control-plane namespace and just `<name>` when it is. See [[04 - Resource Tracking]].

## The life of an Application

```mermaid
flowchart TB
    A["Created: kubectl apply, API server Create, ApplicationSet, app of apps"] --> B["Controller informer AddFunc: queue on app refresh queue"]
    B --> C{"needRefreshAppStatus"}
    C -->|"no reason"| Z["Nothing to do"]
    C -->|"refresh requested, spec changed, or expired"| D["refreshAppConditions: project and permission checks"]
    D -->|"errors"| E["status: Unknown, InvalidSpecError"]
    D --> F["CompareAppState: repo server manifests, cluster cache, diff, health"]
    F --> G["persistAppStatus: merge patch status, remove refresh annotation"]
    F --> H{"auto-sync and OutOfSync?"}
    H -->|"yes"| I["SetAppOperation, initiatedBy automated"]
    J["User clicks Sync: API server Sync"] --> I2["SetAppOperation, initiatedBy username"]
    I --> K["Operation queue: processRequestedAppOperation"]
    I2 --> K
    K --> L["SyncAppState: phases, waves, hooks via gitops-engine"]
    L --> M["operationState phase, history on success, operation cleared"]
    M --> B
```

### 1. Creation and validation

There are two doors, and they validate differently.

- **Through the API server** (`argocd app create`, the UI, the REST API). `server/application/application.go`, `Create`, checks Argo CD RBAC (`applications, create, <project>/<name>`), loads the project, and runs `validateAndNormalizeApp`: name not empty, unique source names, project-change permissions, a destination that resolves (`argo.GetDestinationCluster`), optionally a repository check through the repo server (`argo.ValidateRepo`, skipped with `--validate=false`), project permission checks (`argo.ValidatePermissions`), and the managed-by-url annotation. It drops any `operation`, creates the object, and, if an identical app already exists, returns it (different spec without `upsert` is an error).
- **Through the Kubernetes API** (`kubectl apply`, GitOps of Applications, the ApplicationSet controller). Only the CRD's OpenAPI schema runs. Problems surface later, as conditions written by the controller.

### 2. The controller notices

The controller's Application informer (`applicationEventHandlerFuncs`) calls `canProcessApp` first: the app must be in the controller's namespace or match `application.namespaces`, must not carry `skip-reconcile: "true"`, and its destination cluster must belong to this controller shard. Adds go to `appRefreshQueue`. Updates call `requestAppRefresh` and, if `operation` is set or the app is being deleted, also go to `appOperationQueue`. Deletes are queued immediately.

### 3. Does it need a refresh?

`processAppRefreshQueueItem` asks `needRefreshAppStatus` (`controller/appcontroller.go`) for a reason. In order:

1. The `argocd.argoproj.io/refresh` annotation is present: refresh with the requested type and force revision resolution.
2. The current source differs from the one last synced (`spec.source differs`, or for multi-source `at least one of the spec.sources differs`).
3. The last comparison is older than the reconciliation timeout (`comparison expired, requesting refresh`), or the hard timeout (`requesting hard refresh`). A never-reconciled app always counts as expired.
4. `spec.destination`, `syncPolicy.managedNamespaceMetadata` or `spec.ignoreDifferences` differ from what `status.sync.comparedTo` (or the last sync result) recorded.
5. Something inside the controller requested a refresh, such as a watched resource changing in the cluster.

With no reason it returns immediately. That is why touching an unrelated label on an Application costs almost nothing. The log line is `Refreshing app status (<reason>), level (<n>)`.

### 4. Conditions, then comparison

`refreshAppConditions` loads the AppProject and runs `argo.ValidatePermissions`: source repositories and destination allowed by the project. Errors set `status.sync.status` and `status.health.status` to `Unknown` with an `InvalidSpecError` condition, clear the cached tree, and stop. Otherwise `CompareAppState` (`controller/state.go`):

- calls the repo server's `GenerateManifest` for each source (`GetRepoObjs`), or uses `operationState.operation.sync.manifests` for a local sync;
- reads live objects from the cluster cache (`liveStateCache.GetManagedLiveObjs`);
- reconciles target and live sets (`sync.Reconcile` from gitops-engine) and diffs them (`argodiff.StateDiffs`), applying `ignoreDifferences` and normalisation;
- assesses health for each resource and the app.

A repository error is first tolerated for a grace period (`--repo-error-grace-period-seconds`, default 180 seconds, `defaultRepoErrorGracePeriod`), so a brief Git outage does not flap status. After that it becomes a `ComparisonError` condition with "Failed to load target state: ...". The diff and health chapters are [[02 - How Diffing Works]] and [[09 - Health Assessment and Lua Health Checks]].

### 5. Status is written

Back in `processAppRefreshQueueItem`: the controller normalises the spec, stores the resource tree and managed-resource diffs in Redis (`setAppManagedResources`), runs auto-sync if no sync window blocks it, fills `status.sync`, `status.health`, `status.resources`, `sourceType(s)`, `controllerNamespace`, updates pre-delete and post-delete finalizers if hooks appeared or disappeared, and finally calls `persistReconciliationStatus`. That builds a merge patch of the status only, skips it if nothing changed ("No status changes. Skipping patch"), emits a Kubernetes event when sync or health changed ("Updated sync status: ..."), and removes the refresh annotation with a JSON patch that first tests the timestamp. If the status is too large for the object size limit, it writes only an `UnknownError` condition telling you to reduce resources, lower `revisionHistoryLimit` or split the app.

### 6. An operation is requested

From a user, `Sync` in the API server checks `applications, get`, sync windows, `applications, sync`, `override` for local manifests or (if configured) for syncing a revision other than `targetRevision`, rejects `Replace=true` if disabled server-wide, resolves revisions, then `argo.SetAppOperation` writes `operation.sync` with `initiatedBy.username`. From auto-sync, `autoSync` in the controller does the same with `initiatedBy.automated: true`, but only when the app is `OutOfSync`, no operation is running, the app is not being deleted, and it has not already attempted this revision (unless self-heal applies). Details in [[01 - Refresh, Hard Refresh and Sync]] and [[07 - Automated Sync, Self-Heal and Prune]].

### 7. The controller executes it

`processAppOperationQueueItem` re-reads the app from the API server (the informer copy might be stale), then `processRequestedAppOperation`: a new operation becomes a fresh `operationState` with phase `Running`; an in-progress one resumes; a timed-out one becomes `Terminating` if `--sync-timeout` is set. `SyncAppState` (`controller/sync.go`) runs the gitops-engine sync context, which applies resources by phase and wave, runs hooks and prunes. On `Failed` or `Error` with retries left, the phase goes back to `Running` with `finishedAt` set, which is the marker for "waiting to retry", and the message says `Retrying attempt #N at <time>`. On completion the controller patches `operationState`, clears `operation`, emits an event "Sync operation to <revision> succeeded" (or "failed: ..."), and requests a fresh comparison.

### 8. History

Only a successful, non-dry-run sync of the whole app appends to `status.history` (`controller/sync.go`, end of `SyncAppState`, calling `persistRevisionHistory` when `len(syncOp.Resources) == 0`). The list is truncated to `revisionHistoryLimit`. Rollback (`argocd app rollback`) picks an entry by `id` and syncs its source and revision, which is why selective syncs cannot be rolled back to.

### 9. Termination and deletion

`argocd app terminate-op` calls `TerminateOperation`, which sets `status.operationState.phase` to `Terminating` with an update. The controller, on its next pass over the operation, stops the sync and cleans up running hooks. Deleting an Application with a `resources-finalizer.argocd.argoproj.io` finalizer makes the controller delete the managed resources first (`finalizeApplicationDeletion`), running PreDelete and PostDelete hooks if present, then remove the finalizer. The API server's `Delete` adds the right finalizer for cascading deletes (`""` maps to `resources-finalizer.argocd.argoproj.io`, `foreground` and `background` to the suffixed ones) and removes it for non-cascading deletes. See [[11 - Orphaned Resources, Finalizers and Application Deletion]].

## Example

A complete Application for Asha's `guestbook` in the `staging` cluster, with automated sync, retries and a hard refresh requested, followed by what its status might look like after a successful automated sync. Both are illustrative; the second shows only status fields the controller writes.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-staging
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io
  annotations:
    # Ask the controller for a refresh that bypasses the manifest cache; it removes both annotations afterwards
    argocd.argoproj.io/refresh: hard
    argocd.argoproj.io/refresh-timestamp: "2026-11-30T10:15:00Z"
    # Only commits touching this path should trigger work for this app
    argocd.argoproj.io/manifest-generate-paths: .
spec:
  project: team-asha
  source:
    repoURL: https://git.example.com/asha/guestbook.git
    targetRevision: main
    path: deploy/overlays/staging
    kustomize:
      images:
        - registry.example.com/asha/guestbook:1.4.2
  destination:
    name: staging
    namespace: guestbook
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=true
    retry:
      limit: 3
      backoff:
        duration: 10s
        factor: 2
        maxDuration: 2m
  ignoreDifferences:
    - group: apps
      kind: Deployment
      jsonPointers:
        - /spec/replicas
  info:
    - name: Owner
      value: asha@example.com
  revisionHistoryLimit: 5
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-staging
  namespace: argocd
spec:
  project: team-asha
  destination:
    name: staging
    namespace: guestbook
  source:
    repoURL: https://git.example.com/asha/guestbook.git
    targetRevision: main
    path: deploy/overlays/staging
status:
  sync:
    status: Synced
    revision: 3f2a9c1e5b7d4a6f8e0c2b4d6f8a0c2e4b6d8f0a
    comparedTo:
      source:
        repoURL: https://git.example.com/asha/guestbook.git
        targetRevision: main
        path: deploy/overlays/staging
      destination:
        name: staging
        namespace: guestbook
  health:
    status: Healthy
    lastTransitionTime: "2026-11-30T10:16:41Z"
  reconciledAt: "2026-11-30T10:16:45Z"
  sourceType: Kustomize
  controllerNamespace: argocd
  summary:
    images:
      - registry.example.com/asha/guestbook:1.4.2
  resources:
    - version: v1
      kind: Service
      namespace: guestbook
      name: guestbook
      status: Synced
      health:
        status: Healthy
    - group: apps
      version: v1
      kind: Deployment
      namespace: guestbook
      name: guestbook
      status: Synced
      health:
        status: Healthy
  operationState:
    operation:
      sync:
        revision: 3f2a9c1e5b7d4a6f8e0c2b4d6f8a0c2e4b6d8f0a
        prune: true
      initiatedBy:
        automated: true
      retry:
        limit: 3
    phase: Succeeded
    message: successfully synced (all tasks run)
    startedAt: "2026-11-30T10:16:30Z"
    finishedAt: "2026-11-30T10:16:38Z"
    syncResult:
      revision: 3f2a9c1e5b7d4a6f8e0c2b4d6f8a0c2e4b6d8f0a
      source:
        repoURL: https://git.example.com/asha/guestbook.git
        targetRevision: main
        path: deploy/overlays/staging
      resources:
        - group: apps
          version: v1
          kind: Deployment
          namespace: guestbook
          name: guestbook
          status: Synced
          message: deployment.apps/guestbook configured
          syncPhase: Sync
  history:
    - id: 7
      revision: 3f2a9c1e5b7d4a6f8e0c2b4d6f8a0c2e4b6d8f0a
      deployStartedAt: "2026-11-30T10:16:30Z"
      deployedAt: "2026-11-30T10:16:38Z"
      source:
        repoURL: https://git.example.com/asha/guestbook.git
        targetRevision: main
        path: deploy/overlays/staging
      initiatedBy:
        automated: true
```

Reading the second document: the last comparison used commit `3f2a9c1` of `main` and found everything in sync and healthy; there is no top-level `operation`, so nothing is running; the last operation was an automated sync that succeeded on the first attempt (`retryCount` absent means 0); and it is the eighth successful full sync recorded (`id` starts at 0).

> [!info] Built from
> Field names and defaults from `pkg/apis/application/v1alpha1/types.go`, `application_defaults.go` and `application_annotations.go` at v3.6.3, checked against `manifests/crds/application-crd.yaml`. The status message `successfully synced (all tasks run)` is illustrative, and the commit SHA is made up.

## Under the hood

The functions in the order they run for one change, with their files at v3.6.3:

1. `server/application/application.go`, `Create` → `validateAndNormalizeApp` → `appclientset...Create`. Or `kubectl apply`, which reaches the controller directly.
2. `controller/appcontroller.go`, `applicationEventHandlerFuncs` → `canProcessApp` → `appRefreshQueue.AddRateLimited`.
3. `processAppRefreshQueueItem` → `needRefreshAppStatus` (reason and comparison level) → `refreshAppConditions` → `appStateManager.CompareAppState` (`controller/state.go`: `GetRepoObjs` → repo server `GenerateManifest`; `liveStateCache.GetManagedLiveObjs`; `sync.Reconcile`; `argodiff.StateDiffs`; health).
4. `normalizeApplication` (persists a normalised spec if it changed) → `setAppManagedResources` (Redis) → `autoSync` (may call `argo.SetAppOperation`) → `persistReconciliationStatus` → `persistAppStatus` (merge patch) and `handleRefreshAnnotation` (JSON patch with a `test` on the timestamp).
5. For an operation: `applicationEventHandlerFuncs.UpdateFunc` → `appOperationQueue` → `processAppOperationQueueItem` (fresh `Get`) → `processRequestedAppOperation` → `appStateManager.SyncAppState` (`controller/sync.go`) → `setOperationStateIfPhase` → `operationStatePatch` (clears `operation` on completion) → `persistRevisionHistory` on full success → `requestAppRefresh`.

The `operationStatePatch` function shows the protocol in a few lines:

```go
if expectedPhase != "" {
	patchOps = append(patchOps, map[string]any{"op": "test", "path": "/status/operationState/phase", "value": expectedPhase})
}
patchOps = append(patchOps, map[string]any{"op": "add", "path": "/status/operationState", "value": state})
if state.Phase.Completed() {
	patchOps = append(patchOps, map[string]any{"op": "add", "path": "/operation", "value": nil})
}
```

The `test` operation is how the controller avoids overwriting a `Terminating` phase that the API server wrote while a sync was running: the patch only applies if the stored phase is still the one the controller expects.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Status `Unknown` with `InvalidSpecError` | Project missing, repository or destination not permitted by the project, or destination unresolvable | Read the condition message; fix the AppProject or `destination` |
| `ComparisonError: Failed to load target state: ...` | Repo server could not generate manifests (bad path, bad revision, credentials, render error) | Read the full message; reproduce with `argocd app manifests` |
| App created with `kubectl apply` stays without status | Not in an allowed namespace, `skip-reconcile` set, or belongs to another controller shard | Check `application.namespaces`, annotations, sharding |
| "another operation is already in progress" | `operation` is still set from a running or stuck sync | `argocd app terminate-op`, then look at `status.operationState.message` |
| Auto-sync does not retry a failed revision | Each automated operation already retries up to 5 times by default (`autoSync` sets `Retry{Limit: 5}` unless `spec.syncPolicy.retry` overrides it); once that operation has failed, auto-sync never starts a new one for the same revision and reports a `SyncError` "Failed last sync attempt to ..." | Push a new commit, sync manually, or tune `spec.syncPolicy.retry` (limit and backoff) |
| History empty after selective syncs | History records only full, successful, non-dry-run syncs | Expected; use full syncs for rollback points |
| Refresh annotation never disappears | The controller is not processing the app (see above) or keeps failing to patch | Check controller logs for the app |
| Status stops updating and an `UnknownError` mentions the size limit | Status exceeds the Kubernetes object size limit | Reduce managed resources, lower `revisionHistoryLimit`, split the app |
| Both `destination.server` and `destination.name` set | Not allowed | Keep one |

## Debugging

- `kubectl -n argocd get app <name> -o yaml` is the ground truth. Look at, in order: `operation` (is something requested?), `status.operationState.phase` and `message`, `status.conditions`, `status.sync.comparedTo` versus `spec` (has the controller compared the current spec yet?), `status.reconciledAt`, and the annotations.
- `kubectl -n argocd get app -o wide` shows the `Revision` and `Project` columns.
- `kubectl -n argocd get events --field-selector involvedObject.name=<app>` shows the controller's and API server's event messages such as `Updated sync status: OutOfSync -> Synced`, `initiated sync to <rev>`, and `Sync operation to <rev> succeeded`.
- Controller log lines for one app: `Refreshing app status (<reason>), level (<n>)`, `Comparing app state (cluster: ..., namespace: ...)`, `Reconciliation completed`, `Initialized new operation: ...`, `updated '<ns>/<app>' operation (phase: <phase>)`, `No status changes. Skipping patch`.
- `argocd app get <name> --refresh` or `--hard-refresh` sets the refresh annotation through the API server and waits for the controller to remove it.

## When to use which field

| Goal | Use | Not |
|---|---|---|
| One repository path or chart | `spec.source` | `sources` with one entry (works, but adds multi-source semantics) |
| Helm chart plus values from another repo | `spec.sources` with `ref` | Copying values into the chart repo |
| Commit rendered manifests to Git before syncing | `spec.sourceHydrator` (Beta) | A CI job that pushes rendered output, unless you need that control |
| Keep live state matching Git continuously | `syncPolicy.automated` with `selfHeal` | Manual syncs plus alerts |
| Ask Argo CD to look now | `argocd.argoproj.io/refresh` (via `argocd app get --refresh` or a webhook) | Restarting the controller |
| Pause reconciliation of one app | `argocd.argoproj.io/skip-reconcile` (Alpha) | Deleting the app |
| Delete resources with the app | `resources-finalizer.argocd.argoproj.io` | Deleting resources by hand |

## Sources

- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `Application`, `ApplicationSpec`, `ApplicationSource`, `ApplicationDestination`, `SyncPolicy`, `SyncPolicyAutomated`, `RetryStrategy`, `Backoff`, `Operation`, `SyncOperation`, `OperationState`, `ApplicationStatus`, `SyncStatus`, `ComparedTo`, `RevisionHistory`, `ResourceStatus`, `ApplicationCondition` constants, `GetSource`, `GetSources`, `HasMultipleSources`, `GetProject`, `GetRevisionHistoryLimit`, `InstanceName`, `RBACName`, `IsRefreshRequested`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/application_defaults.go` and `application_annotations.go` at v3.6.3
- `argo-cd` `manifests/crds/application-crd.yaml` at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `applicationEventHandlerFuncs`, `canProcessAppWithDestination`, `processAppRefreshQueueItem`, `needRefreshAppStatus`, `comparisonExpiry`, `refreshAppConditions`, `normalizeApplication`, `persistReconciliationStatus`, `persistAppStatus`, `handleRefreshAnnotation`, `autoSync`, `processAppOperationQueueItem`, `processRequestedAppOperation`, `operationStatePatch`, `setOperationStateIfPhase`, `finalizeApplicationDeletion`, at v3.6.3
- `argo-cd` `controller/state.go`, `CompareAppState`, `GetRepoObjs`, `persistRevisionHistory`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, at v3.6.3
- `argo-cd` `server/application/application.go`, `Create`, `validateAndNormalizeApp`, `Get`, `Sync`, `resolveSourceRevisions`, `TerminateOperation`, `Delete`, `getPropagationPolicyFinalizer`, at v3.6.3
- `argo-cd` `util/argo/argo.go`, `RefreshApp`, `SetAppOperation`, `ErrAnotherOperationInProgress`, `GetDestinationServer`, `ValidatePermissions`, at v3.6.3
- `argo-cd` `util/security/rbac.go`, `RBACName`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `GetTrackingMethod`, at v3.6.3
- `argo-cd` `common/common.go`, `AnnotationKeyAppSkipReconcile`, `AnnotationKeyAppInstance`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/common/types.go`, `OperationPhase`, at v3.6.3
- `argo-cd` `applicationset/controllers/applicationset_controller.go`, `NotifiedAnnotationKey`, at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `defaultRepoErrorGracePeriod`, at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3

## Key takeaways

- An Application has three writable parts with clear owners: `spec` (people and GitOps), `operation` (a request from the API server or auto-sync), `status` (the controller). Annotations carry refresh and hydrate requests.
- `sourceHydrator` wins over `sources`, which wins over `source`. `project: ""` means `default`. `revisionHistoryLimit` defaults to 10.
- The CRD has no status subresource; Kubernetes write access to Applications bypasses Argo CD RBAC and validation and is admin-level.
- The controller refreshes only when it has a reason: refresh annotation, changed source, expired comparison, changed destination or ignore rules, or an internal request. Otherwise it does nothing.
- Only one operation at a time. Completion clears `operation` and replaces `operationState` in one JSON patch; history records only full successful syncs.
- Creating through the API server validates more than `kubectl apply`; problems with Kubernetes-applied apps appear as conditions.

## Common misconceptions

- **"`status.sync.status: Synced` means the last sync succeeded."** It means the last comparison found no differences. The last sync result is in `status.operationState`.
- **"Setting `syncPolicy.automated: {}` is not enough, you need `enabled: true`."** An `automated` block with `enabled` unset is enabled.
- **"`retry.limit: 0` retries forever."** Zero means no retries. Negative means unlimited.
- **"Every sync is in the history."** Only successful, non-dry-run syncs of the whole app.
- **"A refresh is a sync."** A refresh recomputes status. A sync changes the cluster.
- **"Only the controller can write `status`."** Without a status subresource, anyone with update rights on the object can.

## Self-check questions

1. Why is `operation` a top-level field instead of part of `spec` or `status`?
2. An Application has both `source` and `sources` set. Which is used, and what changes if `sourceHydrator` is added?
3. List the reasons `needRefreshAppStatus` returns true, in order.
4. A sync is running and a user terminates it. How does the controller avoid overwriting the `Terminating` phase with its own `Running` update?
5. Why does the API server drop `operation` on create, and why does that not fully protect you?
6. What does `status.operationState.phase: Running` with a non-empty `finishedAt` mean?
7. After three selective syncs and one full sync, how many history entries were added?

> [!success]- Answers
> 1. `spec` should be pure desired state that GitOps can own without fighting the controller, and `status` should be purely observed. An operation is a one-off request with its own lifecycle, set by the API server or auto-sync and cleared by the controller on completion.
> 2. `sources` is used (`HasMultipleSources` is true when `sources` is non-empty and there is no hydrator). With `sourceHydrator` set, both are ignored and the app syncs from the hydrator's sync source.
> 3. Refresh annotation present; current source differs from the last synced source; comparison expired (soft or hard timeout, or never reconciled); destination, managed namespace metadata or `ignoreDifferences` differ from what was compared; an internal controller refresh request.
> 4. When the phase is `Running`, its operation-state patch begins with a JSON patch `test` that `/status/operationState/phase` is still `Running`. If the API server changed it to `Terminating`, the test fails, the controller re-reads the app and keeps `Terminating`.
> 5. Because a user with only `create` permission could otherwise smuggle in a sync with local `manifests`, bypassing review of Git. It does not fully protect you because anyone with Kubernetes write access to Application objects can set `operation` directly, without the API server.
> 6. The operation failed and is waiting for its next retry; `processRequestedAppOperation` uses `finishedAt` with `Retry.NextRetryAt` to decide when.
> 7. One. Selective syncs (non-empty `sync.resources`) are not recorded.

## Exercises

1. Read `needRefreshAppStatus` and `comparisonExpiry` in `controller/appcontroller.go`. Predict what happens with `timeout.reconciliation: 0s` for an app that was never reconciled, then check your prediction against the comments in `comparisonExpiry`.
2. Take the example Application and write the JSON merge patch the API server's `RefreshApp` sends for a normal refresh. Then write the JSON patch the controller sends to remove it.
3. Design an AppProject plus Kubernetes RBAC that lets a team create Applications through `kubectl` in their own namespace without being able to set `operation`. Decide whether that is possible with Kubernetes RBAC alone, and what you would use instead (consider [[05 - Applications in Any Namespace]] and admission policies).
4. Read `SetAppOperation` in `util/argo/argo.go` and explain why it uses `Update` (with optimistic concurrency) rather than a patch.

## What changed in your mental model?

Before: an Application is a config file that says "deploy this repo there". After: it is a message bus. `spec` is the contract, annotations are doorbells, `operation` is a work order with exactly one slot, and `status` is the controller's report, rewritten on each reconciliation, with `history` the only part that accumulates. Reading the object tells you what each component last said.

## Can you explain this to a teammate?

Your teammate sees an app that shows `Synced` and `Healthy` but the last deploy "failed". Using the fields in this chapter, explain in two minutes how both can be true and where to look.

## Red-team this design

> To let developers self-serve, a platform team grants every developer Kubernetes `create`, `update` and `patch` on `applications.argoproj.io` in the `argocd` namespace, and uses Argo CD RBAC only for the UI. A small CI job also patches `status.health` to `Healthy` on apps whose health checks are "noisy", so dashboards stay green.

What can go wrong?

> [!success]- Discussion
> - **Kubernetes write access to Applications in the control-plane namespace:** developers can set any `project`, any `destination`, and an `operation.sync.manifests` that deploys arbitrary YAML. AppProject restrictions still apply at reconcile and sync time, but a developer can move an app into a more permissive project, such as `default`, which allows everything unless locked down. Argo CD RBAC never runs. Use the API server or [[05 - Applications in Any Namespace]] with tightly scoped projects.
> - **Patching `status` from CI:** there is no status subresource, so this works, but the controller overwrites it on the next reconciliation, and anyone reading status in between sees a lie. Fix health assessment with a Lua health check instead ([[09 - Health Assessment and Lua Health Checks]]).
> - **`default` project left permissive:** the API server creates it with `sourceRepos: ["*"]`, any destination and any cluster-scoped resource (`initializeDefaultProject`). Restrict or empty it.

## Common interview and system-design question

*"How does Argo CD decide that an application is out of sync, and how does a sync actually get executed?"* A strong answer: the controller watches Application objects, refreshes when there is a reason (refresh annotation from a webhook or user, changed spec, or the 120-second reconciliation timeout), gets desired manifests from the repo server for the resolved revision, compares them with live objects from its watch-based cluster cache after normalisation and ignore rules, and writes `status.sync` and `status.health`. A sync is a request written to the Application's `operation` field, either by the API server for a user or by the controller's auto-sync, and the controller executes it through gitops-engine in phases and waves, records `operationState`, clears `operation`, and appends history on success. Strong candidates mention the single-operation rule, the lack of a status subresource and its RBAC implication, and that retries and self-heal have backoff.

## What to build next

Continue with [[03 - The API Server]] to see how a user's click becomes the `operation` write you just studied, including authentication and RBAC. Then [[05 - The Application Controller]] goes deep on the queues and processors behind steps 2 to 8.

**Next:** [[03 - The API Server]]
