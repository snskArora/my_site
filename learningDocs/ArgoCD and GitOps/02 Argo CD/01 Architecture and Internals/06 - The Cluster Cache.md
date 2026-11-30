#argocd #app-controller #scaling #multi-cluster #troubleshooting

# The cluster cache

> [!abstract] What you will learn
> - Why the application controller keeps its own in-memory copy of every watched resource in every managed cluster, and what it stores for each object.
> - How a cluster cache is built: lazy creation, discovery, paged lists under a semaphore, one watch per resource type, and when it is thrown away and rebuilt.
> - The timing defaults from code: 10-minute watch relists, 12-hour full resyncs, 10-second retry after a failed sync, 100 ms event batches.
> - How a watch event becomes an application refresh: owner-reference walking, root versus child resources, and the `ignoreResourceUpdates` hash that suppresses noise.
> - How the resource tree in the UI is assembled from the cache, including inferred parents and cross-namespace children.
> - How to shrink the cache: resource exclusions, inclusions and label selectors, namespaced clusters, `respectRBAC`, and manifest compression.
> - How to tell, from metrics and logs, whether a cluster cache is healthy.

## The problem

To compute sync status, the controller needs the live version of every resource an application manages; to draw the resource tree, it also needs every child those resources created (ReplicaSets, Pods, Endpoints, Jobs). For one application that is a handful of API calls. For two thousand applications across thirty clusters refreshed every few minutes, plus every cluster event, querying the Kubernetes API on demand would flood every API server and make each reconciliation as slow as its slowest cluster.

The application controller avoids this by watching each managed cluster and keeping a local, continuously updated copy of the resources it cares about. Reconciliation then reads memory, not the API server. The same watches tell the controller when something changed, so it can refresh exactly the applications affected. The cost moves elsewhere: controller memory grows with the number of objects in all managed clusters, and the initial list of a large cluster is a burst of API load.

This cache is not a client-go informer. It is gitops-engine's `clusterCache` (`gitops-engine/pkg/cache/cluster.go`, in the argo-cd repository at v3.6.3), wrapped by Argo CD's `liveStateCache` (`controller/cache/cache.go`). How the controller uses it during comparison is in [[05 - The Application Controller]]; how clusters and their credentials are registered is in [[01 - Cluster Management and Credentials]].

## Two layers

```mermaid
flowchart LR
    subgraph AC["argocd-application-controller"]
        LSC["liveStateCache (controller/cache)"]
        CC1["clusterCache: in-cluster"]
        CC2["clusterCache: staging"]
        CC3["clusterCache: prod"]
        LSC --> CC1
        LSC --> CC2
        LSC --> CC3
        CTRL["ApplicationController"]
        CTRL -->|"GetManagedLiveObjs, IterateHierarchyV2"| LSC
        LSC -.->|"handleObjectUpdated(apps, ref)"| CTRL
    end
    CC1 -->|"list and watch"| K1["kube-apiserver in-cluster"]
    CC2 -->|"list and watch"| K2["kube-apiserver staging"]
    CC3 -->|"list and watch"| K3["kube-apiserver prod"]
```

- **`liveStateCache`** (Argo CD) owns a map from cluster server URL to a gitops-engine `ClusterCache`. It decides which clusters this controller replica handles (sharding), builds each cache with Argo CD's settings, translates cached resources into Argo CD types (`ResourceNode`, application names, health), and forwards change notifications to the controller.
- **`clusterCache`** (gitops-engine) does the Kubernetes work for one cluster: discovery, lists, watches, the resource maps and the parent-child index.

## What is stored for each object

`clusterCache.resources` maps a `ResourceKey` (group, kind, namespace, name) to a `Resource` (`gitops-engine/pkg/cache/resource.go`):

| Field | Content |
|---|---|
| `Ref` | API version, kind, namespace, name, UID |
| `ResourceVersion`, `CreationTimestamp` | From metadata |
| `OwnerRefs` | Owner references, plus inferred ones (see "The resource tree") |
| `Info` | Whatever Argo CD's populate handler returned: health, the owning application name (roots only), images, networking info, node info, a manifest hash |
| `Resource` | The full object, **only** if the populate handler asked for it |

The populate handler, set in `liveStateCache.getCluster` (`SetPopulateResourceInfoHandler`), returns `shouldCacheManifest = res.AppName != "" || kind == CustomResourceDefinition`. `AppName` is set only for root objects (no owner references) whose tracking label or annotation names an application. So the cache keeps full manifests only for tracked top-level resources and for CRDs (which Argo CD does not label but needs for diffing). Pods, ReplicaSets, Events-like churn and untracked objects are kept as metadata and summary information only. This one rule is the biggest reason the cache fits in memory at all.

An `nsIndex` groups resources by namespace, and a `parentUIDToChildren` index maps an owner's UID to its children for fast tree walks.

Since v3.5, the stored manifests can be serialised and compressed in memory (`resource.manifest.compression.enabled: "true"` in `argocd-cm`, default off), with `resource.manifest.storage` (`json` default, or `msgpack`) and `resource.manifest.compression` (`gzip-bestspeed` default, or `gzip-default`, `s2-encode`, `s2-encodebetter`, `zlib`, `none`). Changing these invalidates and rebuilds every cluster cache (`docs/operator-manual/manifest-compression.md`). The trade is controller CPU for memory.

## Building a cluster cache

### Lazily, per cluster

`liveStateCache.Run` watches cluster Secrets through `db.WatchClusters`. For each added cluster, `handleAddEvent` records it in the sharding cache and, if this replica owns it and at least one Application targets it, warms the cache in the background. Otherwise nothing is built until the first call that needs it: every accessor (`GetManagedLiveObjs`, `IterateHierarchyV2`, `GetVersionsInfo`, `IsNamespaced` and others) goes through `getSyncedCluster`, which creates the cache on first use (`getCluster`) and then calls `EnsureSynced`.

`EnsureSynced` (`cluster.go`) returns immediately if the cache is synced, which means: a sync time exists, and either the last sync failed less than `clusterSyncRetryTimeout` ago (the error is returned again without retrying), or it succeeded less than the resync timeout ago. Otherwise it takes the cache lock and runs `sync()`.

### What sync() does

1. Cancels all running watches and clears the maps.
2. Reads the server version, all API resources (for the Kubernetes version and API list the repo server needs for Helm and Kustomize), and the OpenAPI schema with its GVK parser (GVK, group-version-kind; used for server-side diff and field management).
3. Lists the **preferred version** of every API resource that supports both `list` and `watch`, filtered by Argo CD's resource filter (exclusions, inclusions, label selectors).
4. For every such resource type, concurrently: acquires the list semaphore, pages through a list with `EachListItemWithAlloc` (each page holding up to `ARGOCD_CLUSTER_CACHE_LIST_PAGE_SIZE` objects), creates a `Resource` for each item, and starts a watch from the list's resource version. For a namespaced cluster, it does this per configured namespace.
5. If a list is forbidden or unauthorized and `resource.respectRBAC` is set, the resource type is dropped from the cache (with `strict`, only after a `SelfSubjectAccessReview` also says `list` is denied). If `respectRBAC` is not set, a forbidden list fails the whole sync.

A failed sync is remembered with its time; for the next `ARGOCD_CLUSTER_SYNC_RETRY_TIMEOUT_DURATION` (10 s) every caller gets the same error immediately, then the next caller retries. This is what you see when a cluster is unreachable: applications on it show a comparison error naming the cluster cache, and the error repeats until a retry succeeds.

### Keeping it current

Each watch (`watchEvents`) runs inside `RetryUntilSucceed` with a 1-second retry. It uses client-go's `RetryWatcher`, which resumes from the last resource version after a dropped connection. The watch is deliberately restarted:

- after `ARGOCD_CLUSTER_CACHE_WATCH_RESYNC_DURATION` (10 minutes), returning an error that clears the resource version so the next attempt **re-lists** that resource type and replaces its slice of the cache;
- when the `RetryWatcher` gives up (for example, the resource version is too old), which also leads to a re-list.

On top of that, the whole cache is considered stale after `ARGOCD_CLUSTER_CACHE_RESYNC_DURATION`, which Argo CD sets to **12 hours** (gitops-engine's own default is 24 hours; the code comments the difference). The next access after that runs a full `sync()`.

Watches also keep the API list current. A `CustomResourceDefinition` event adds or removes the corresponding API resources, starts missing watches and reloads the OpenAPI schema. An `APIService` event that becomes `Available` (or is deleted) re-runs discovery with a bounded exponential back-off (9 attempts starting at 500 ms, factor 1.5) so aggregated APIs that came up after the controller started get watched.

### Whole-cache invalidation

`Invalidate` cancels all watches and marks the cache unsynced; the next access rebuilds it. It happens when:

- relevant settings in `argocd-cm` change (`watchSettings` compares the new `cacheSettings`: tracking method and label key, installation ID, resource overrides used for health and `ignoreResourceUpdates`, resource filters, manifest storage settings), which invalidates **every** cluster;
- a cluster Secret's connection config, namespace list or `clusterResources` flag changes (`handleModEvent`);
- someone requests a cache refresh for the cluster: the API server's `InvalidateCache` call (`POST /api/v1/clusters/{server}/invalidate-cache`, used by the UI's cluster details page, requiring `update` on the cluster) writes the `argocd.argoproj.io/refresh` annotation with a timestamp on the cluster Secret, and `handleModEvent` invalidates if that time is after the last sync;
- the cluster moves to another shard (the cache is invalidated and dropped) or is deleted.

> [!warning] A settings change is a fleet-wide re-list
> Editing `resource.exclusions`, `resource.customizations` or the tracking method in `argocd-cm` invalidates the cache of every cluster this replica manages. Each one is re-listed on next access. On a large fleet, make such changes in a quiet period and expect a burst of list traffic and memory churn.

## From watch event to application refresh

```mermaid
sequenceDiagram
    participant API as "kube-apiserver"
    participant W as "watchEvents"
    participant CC as "clusterCache"
    participant L as "liveStateCache"
    participant C as "ApplicationController"
    API-->>W: "MODIFIED Pod web-7d9f-abc"
    W->>CC: "recordEvent"
    Note over CC: "batched every 100 ms (default on)"
    CC->>CC: "newResource (populate handler), setNode"
    CC->>L: "OnResourceUpdated(new, old, namespace resources)"
    L->>L: "skip if health and manifest hash unchanged"
    L->>L: "appsToNotify: walk owners Pod to ReplicaSet to Deployment"
    L->>C: "handleObjectUpdated({web: false}, ref)"
    Note over C: "child resource: level 0 (tree only)"
```

1. **Record.** `recordEvent` calls event handlers (Argo CD counts events per group and kind for `argocd_cluster_events_total`). `MODIFIED` events for core `Endpoints` are dropped here entirely, because they churn constantly.
2. **Batch.** With `ARGOCD_CLUSTER_CACHE_BATCH_EVENTS_PROCESSING` (effective default `true`; the variable's in-code initial value is `false`, but `init()` reads the environment with a default of `true`, and the HA guide documents `true`), events go onto a channel and `processEvents` applies them every `ARGOCD_CLUSTER_CACHE_EVENTS_PROCESSING_INTERVAL` (100 ms) under one write lock. Without batching, each event takes the lock on its own. Batch duration and size are reported as `argocd_resource_events_processing` and `argocd_resource_events_processed_in_batch`.
3. **Update.** `processEventWithResource` builds a new `Resource` (running the populate handler: health, tracking, hash), replaces the old one (`setNode`, which also maintains the parent index), and calls the resource-updated handlers with the new and old versions.
4. **Filter noise.** `liveStateCache.handleResourceUpdated` skips notification if `resource.ignoreResourceUpdatesEnabled` is on (the default; an empty value means `true`) and both the health status and the manifest hash are unchanged. The hash (`generateManifestHash`) is computed only for tracked resources, Applications, and untracked objects annotated `argocd.argoproj.io/ignore-resource-updates: "true"`, after removing `metadata.resourceVersion`, `metadata.generation`, `metadata.managedFields` and every path configured under `resource.customizations.ignoreResourceUpdates.*`. The stock `argocd-cm` ignores `/status` for all kinds, plus a list of noisy annotations; a status change still triggers a refresh if it changes health. The cache itself is always updated; only the notification is suppressed (`docs/operator-manual/reconcile.md`).
5. **Find the applications.** `appsToNotify` walks owner references upward inside the namespace (`getAppRecursive`, with cycle detection) until it finds a resource whose `Info.AppName` is set. It returns a map of application name to "is this the root object". If nothing claims a changed CRD, the `managedCRD` index on Applications is consulted.
6. **Refresh.** `ApplicationController.handleObjectUpdated` requests `CompareWithRecent` for a root (managed) object and `ComparisonWithNothing` (tree only) for a child, and refreshes applications that monitor orphaned resources in that namespace when nothing owns the object. See [[05 - The Application Controller]] for what those levels do.

## Serving reads

### Managed live objects

`clusterCache.GetManagedLiveObjs` is what `CompareAppState` calls. Under a read lock it snapshots the resource map, then:

- returns every top-level cached resource whose `AppName` is this application (via the predicate from `liveStateCache`) and which has a stored manifest;
- for each target object not found that way, looks it up by key: if it is cached with a manifest, uses it; if it is cached without one (an untracked object that a target now wants to adopt), fetches it with a `GET`; if its type is not watched at all, also fetches it with a `GET`;
- converts each object to the API version used in Git (`ConvertToVersion`); if conversion fails, falls back to a `GET` at that version.

Those fallback `GET`s are counted in `argocd_app_k8s_request_total`. The HA guide's advice follows directly: store resources in Git at the cluster's preferred version, because the cache only holds preferred versions.

In namespaced mode it also refuses targets outside the configured namespaces (`namespace "<ns>" for <Kind> "<name>" is not managed`) and cluster-scoped targets unless `clusterResources` is enabled.

### The resource tree

The controller's `getResourceTree` (in `controller/appcontroller.go`) builds the tree the UI shows by calling `IterateHierarchyV2` with the keys of the application's live managed resources. For each namespace involved, gitops-engine builds a graph of that namespace's resources from owner references and walks it from the given keys; for cluster-scoped keys it also follows the `parentUIDToChildren` index to namespaced children in any namespace (for example a Crossplane composite owning resources across namespaces). Each node is converted to a `ResourceNode` by `asResourceNode`, which resolves each parent's namespace and copies health, images and networking info from `Info`. Nodes the project does not permit are skipped. The finished tree goes to Redis for the API server; see [[07 - Redis and the Caching Layers]].

Owner references are not the only edges. `resolveResourceReferences` in `gitops-engine/pkg/cache/references.go` infers some:

| Child | Inferred parent | Rule |
|---|---|---|
| Core `Endpoints` with no owner | `Service` of the same name | Workaround noted in the code for an upstream Kubernetes issue |
| `Secret` of type `kubernetes.io/service-account-token` | Its `ServiceAccount` | From the `kubernetes.io/service-account.name` and `.uid` annotations |
| `PersistentVolumeClaim` | `StatefulSet` | Name matches `<template>-<statefulset>-<n>` for one of its `volumeClaimTemplates` |
| OLM `ClusterServiceVersion` | `OperatorGroup` | From the `olm.operatorGroup` annotation |

This is why PVCs show under their StatefulSet in the UI even though Kubernetes does not set owner references on them by default.

## Shrinking the cache

| Lever | Where | Effect |
|---|---|---|
| `resource.exclusions` | `argocd-cm` | Resource types never discovered or watched. Built-in exclusions in code: `events.k8s.io`, `metrics.k8s.io`, core `Event`, `coordination.k8s.io` `Lease`. The stock `argocd-cm` adds more (endpoints and other control-plane objects) |
| `resource.inclusions` | `argocd-cm` | If any inclusion rule matches a cluster, only included types are watched there |
| `resource.selectors` | `argocd-cm` | A label selector sent with the list and watch calls for matching types and clusters, so filtered objects never reach the controller (`docs/operator-manual/declarative-setup.md`, "Filtering resources with a label selector"). A tracked object that does not match is reported with an `ExcludedResourceWarning` and shows `OutOfSync` because it has no live state |
| Namespaced cluster | Cluster Secret `namespaces` (and `clusterResources`) | Lists and watches only those namespaces; one watch per type per namespace |
| `resource.respectRBAC: normal` or `strict` | `argocd-cm` | Types the controller may not list are dropped instead of failing the sync, so a least-privilege service account limits the cache |
| Manifest compression | `argocd-cm` | Less memory per stored manifest, more CPU |
| Sharding | Controller replicas | Each replica caches only its clusters ([[04 - Controller Sharding and Dynamic Cluster Distribution]]) |

## Example

Ravi's controller uses 14 GiB of memory and the `prod` cluster runs a CI system that creates thousands of short-lived Pods and Jobs in `ci-*` namespaces, none managed by Argo CD. He wants to stop watching those objects, let the service account's RBAC (role-based access control) limit discovery, and try manifest compression.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
data:
  # Only Pods and Jobs that are not labelled as CI workloads are watched on prod.
  resource.selectors: |
    - apiGroups:
      - ""
      - batch
      kinds:
      - Pod
      - Job
      clusters:
      - https://prod.k8s.example.com
      selector: "!ci.example.com/run-id"
  # Drop resource types the controller is not allowed to list instead of failing the cluster sync.
  resource.respectRBAC: normal
  # Compress tracked manifests held in memory (since v3.5).
  resource.manifest.compression.enabled: "true"
```

He also raises the list page buffer for `prod`, where listing ConfigMaps takes long enough that the API server's continue token expires:

```yaml
# not-validated: strategic merge patch fragment for the controller StatefulSet
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: argocd-application-controller
spec:
  template:
    spec:
      containers:
        - name: argocd-application-controller
          env:
            - name: ARGOCD_CLUSTER_CACHE_LIST_PAGE_BUFFER_SIZE
              value: "4"
```

> [!info] Built from
> `docs/operator-manual/declarative-setup.md` ("Filtering resources with a label selector", "Auto respect RBAC for controller"), `docs/operator-manual/manifest-compression.md`, `docs/operator-manual/high_availability.md` (`ARGOCD_CLUSTER_CACHE_LIST_PAGE_BUFFER_SIZE`), and `controller/cache/cache.go` at v3.6.3. The `argocd-cm` change invalidates every cluster cache on this replica when the controller picks it up; the environment change needs a rolling restart.

After the change, CI Pods and Jobs on `prod` never reach the controller, so they no longer cost memory, events or tree walks. Pods owned by Argo CD-managed Deployments still appear in the tree, because they lack the CI label.

## Under the hood

The order in which the code runs, from controller start to a served read (all in `argo-cd` at v3.6.3):

1. **`controller/cache/cache.go`, `init`.** Reads the tuning environment variables over the in-code defaults: resync 12 h, watch resync 10 min, sync retry 10 s, list semaphore 50, page size 500, page buffer 1, attempt limit 1 (no retries), retry back-off off, batch processing `true` (from the env default), processing interval 100 ms.
2. **`NewLiveStateCache`** (called from `NewApplicationController`) and **`Init`**, which loads `cacheSettings` from `argocd-cm`: tracking method and label key, installation ID, `ignoreResourceUpdates` overrides and the enable flag, manifest compression settings, the resource filter, and resource overrides for health.
3. **`Run`.** Starts `watchSettings` (invalidate on settings change) and `db.WatchClusters` with `handleAddEvent`, `handleModEvent` and `handleDeleteEvent`.
4. **`getCluster`.** On first use of a cluster: checks sharding (`canHandleCluster`), reads custom resource labels and `respectRBAC`, builds the REST config (suppressing API deprecation warnings below debug log level), and calls `clustercache.NewClusterCache` with the list semaphore, page settings, timeouts, namespaces, `clusterResources`, the populate handler, retry options, batching and compression. Registers `OnResourceUpdated` (→ `handleResourceUpdated`), `OnEvent` (→ `argocd_cluster_events_total`) and `OnProcessEventsHandler` (→ batch metrics).
5. **`getSyncedCluster` → `clusterCache.EnsureSynced` → `sync`.** Discovery, OpenAPI, `kube.RunAllAsync` over preferred APIs → `processApi` (per namespace in namespaced mode) → `listResources` (semaphore, pager, retry) → `newResource` → `setNode` → `go watchEvents`.
6. **`watchEvents`.** `RetryWatcher` loop; on each event `recordEvent`; CRD and APIService handling; exits on the watch resync timer to force a re-list.
7. **`processEvents` / `processEventsBatch` → `processEventWithResource` → `onNodeUpdated` or `onNodeRemoved`** → resource-updated handlers → **`handleResourceUpdated` → `appsToNotify` → `ApplicationController.handleObjectUpdated`.**
8. **Reads:** `GetManagedLiveObjs` (snapshot, managed predicate, fallback `GET`, `ConvertToVersion`), `IterateHierarchyV2` (`buildGraph`, `processNamespaceHierarchy`, `processCrossNamespaceChildren`), `FindResources`, `GetServerVersion`, `GetAPIResources`, `GetClusterInfo`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| All apps on one cluster show `ComparisonError` mentioning the cluster cache, `argocd_cluster_connection_status` is 0 | Sync failed: API server unreachable, credentials expired, or a forbidden list with `respectRBAC` unset | Fix connectivity or credentials; set `resource.respectRBAC` if the service account is intentionally limited |
| `continue parameter is too old to display a consistent list result` during sync | Paging through a huge resource type took longer than etcd's compaction window | Raise `ARGOCD_CLUSTER_CACHE_LIST_PAGE_BUFFER_SIZE` (and possibly page size), per the HA guide |
| Controller OOM-killed after adding a large cluster or changing `argocd-cm` | Initial list of everything at once; invalidation re-lists all clusters | More memory; exclusions and selectors; manifest compression; sharding; lower `ARGOCD_CLUSTER_CACHE_LIST_SEMAPHORE` to reduce concurrent lists |
| Controller CPU high, reconciliations constant | High-churn objects triggering refreshes | Check `argocd_cluster_events_total` by kind; add `ignoreResourceUpdates` rules or exclusions; keep batching on |
| Apps reconcile constantly although nothing meaningful changed | A controller writes non-status fields on tracked resources | Add the paths to `resource.customizations.ignoreResourceUpdates.<group_kind>` |
| A CRD's custom resources do not appear until restart | CRD installed while watches were broken, or an aggregated API came up late beyond the retry budget | Invalidate the cluster cache (UI cluster details, or the `invalidate-cache` API) |
| Slow reconciliations with many `argocd_app_k8s_request_total` | Resources in Git use a non-preferred API version; conversion fails and falls back to `GET` | Use the preferred version in Git |
| Tracked resource shows `OutOfSync` with an `ExcludedResourceWarning` about a selector | `resource.selectors` filters it out, so there is no live state | Adjust the selector or the resource's labels |
| `namespace "<ns>" for <Kind> "<name>" is not managed` | Cluster is in namespaced mode and the target is outside its namespaces | Add the namespace to the cluster Secret, or change the destination |

## Debugging

- **Per-cluster health metrics** (`controller/metrics/clustercollector.go`): `argocd_cluster_connection_status{server,k8s_version}` (1 if the last sync had no error), `argocd_cluster_cache_age_seconds` (time since the last full sync; it climbs to about 12 h and drops on resync; -1 if never synced), `argocd_cluster_api_resource_objects` (objects in the cache), `argocd_cluster_api_resources` (watched types), `argocd_cluster_info`.
- **Event load:** `argocd_cluster_events_total{server,group,kind}` shows which kinds churn; `argocd_resource_events_processing` and `argocd_resource_events_processed_in_batch` show how long each batch held the cache lock and how big it was.
- **Logs** (gitops-engine messages carry `server=<url>`): `Start syncing cluster`, `Cluster successfully synced` or `Failed to sync cluster` with `total_ms`, `discovery_ms` and `list_ms`; `Invalidated cluster`; `invalidating live state cache` on settings changes; `Stop watching: <group/kind> not found`; `Updating Kubernetes APIs, watches, and Open API schemas due to CRD event`; and at debug level `Ignoring change of object because none of the watched resource fields have changed`.
- **From the CLI:** `argocd admin cluster stats` prints a table of server, shard, connection status, namespace count, application count and cached resource count per cluster, and `argocd admin cluster shards` shows shard assignment. Both talk to the cluster and Redis directly, so they run with admin kube access.
- **Force a rebuild** of one cluster's cache from the UI's cluster details page, or `POST /api/v1/clusters/{server}/invalidate-cache`.

## When to use which cache lever

| Situation | Lever | Trade-off |
|---|---|---|
| Whole resource types Argo CD never manages or shows | `resource.exclusions` | Excluded types cannot be managed and vanish from trees |
| Only a few types matter on a cluster | `resource.inclusions` | Easy to forget a type and lose it from trees |
| High-volume objects of a type you do need (Pods, Jobs) | `resource.selectors` | Filtered objects are invisible, including as children |
| Tenant-limited clusters | Namespaced cluster Secret | No cluster-scoped resources unless `clusterResources` is set; more watches per type |
| Service account intentionally least-privilege | `resource.respectRBAC` | `strict` adds `SelfSubjectAccessReview` calls |
| Memory-bound controller | Manifest compression | CPU per read and write |
| Many clusters | Sharding | More replicas; some algorithms are Alpha |
| Huge lists failing on compaction | `ARGOCD_CLUSTER_CACHE_LIST_PAGE_BUFFER_SIZE` | More memory during lists |
| Event storms | Keep batching on; `ignoreResourceUpdates` rules | Slightly delayed event application (100 ms) |

## Sources

- `argo-cd` `controller/cache/cache.go`, `init`, `loadCacheSettings`, `getCluster`, `getSyncedCluster`, `invalidate`, `handleResourceUpdated`, `appsToNotify`, `getAppRecursive`, `skipResourceUpdate`, `shouldHashManifest`, `watchSettings`, `Run`, `handleAddEvent`, `handleModEvent`, `handleDeleteEvent`, `GetManagedLiveObjs`, `IterateHierarchyV2`, `asResourceNode`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/cache/cluster.go`, `NewClusterCache`, `sync`, `EnsureSynced`, `synced`, `Invalidate`, `startMissingWatches`, `listResources`, `loadInitialState`, `watchEvents`, `reconcileAPIServiceWatches`, `processApi`, `checkPermission`, `recordEvent`, `processEvents`, `processEventsBatch`, `onNodeUpdated`, `onNodeRemoved`, `GetManagedLiveObjs`, `IterateHierarchyV2`, `GetClusterInfo`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/cache/resource.go`, `gitops-engine/pkg/cache/references.go`, `gitops-engine/pkg/cache/manifest_codec.go`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/utils/kube/ctl.go`, `GetAPIResources`, at v3.6.3
- `argo-cd` `util/settings/resources_filter.go` and `util/settings/settings.go` (`resource.selectors`, `resource.respectRBAC`, `resource.ignoreResourceUpdatesEnabled`, `resource.manifest.*`, `GetIgnoreResourceUpdatesOverrides`), at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `handleObjectUpdated`, `getResourceTree`, at v3.6.3
- `argo-cd` `controller/metrics/clustercollector.go` and `controller/metrics/metrics.go`, at v3.6.3
- `argo-cd` `server/cluster/cluster.go` `InvalidateCache` and `server/cluster/cluster.proto`, at v3.6.3; `util/db/cluster.go` (cluster Secret fields and refresh annotation)
- `argo-cd` `manifests/base/config/argocd-cm.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md`, `docs/operator-manual/reconcile.md`, `docs/operator-manual/manifest-compression.md`, `docs/operator-manual/declarative-setup.md`, at v3.6.3

## Key takeaways

- The controller keeps a watch-driven, in-memory copy of each managed cluster so reconciliation reads memory, not API servers. Memory and initial list load are the price.
- Full manifests are stored only for tracked top-level resources and CRDs; everything else is metadata plus health and display info.
- A cache is built lazily per cluster with paged, semaphore-limited lists of preferred versions, then kept current by one watch per type that re-lists every 10 minutes; the whole cache resyncs every 12 hours; failed syncs retry after 10 seconds.
- Watch events are batched every 100 ms, filtered by health plus an `ignoreResourceUpdates` hash, mapped to applications by walking owner references, and turned into level 1 (root) or level 0 (child) refreshes.
- The resource tree comes from owner references plus a few inferred edges (Endpoints, service account tokens, StatefulSet PVCs, OLM CSVs) and cross-namespace children of cluster-scoped owners.
- `argocd-cm` changes to tracking, filters or overrides invalidate every cluster cache at once.
- Exclusions, inclusions, label selectors, namespaced clusters, `respectRBAC`, compression and sharding are the levers for size.

## Common misconceptions

- **"Argo CD queries the cluster every time it compares."** It reads the cache. It only calls the API server for objects it does not hold (untracked adoptees, unwatched types, failed conversions).
- **"The cache holds every object in full."** Only tracked roots and CRDs keep full manifests.
- **"Ignoring resource updates hides changes from the diff."** It only suppresses the *refresh trigger*. The cache still stores the new object, and the next comparison sees it.
- **"A watch runs forever once started."** Each one is restarted with a fresh list every 10 minutes by default, and the whole cache is rebuilt every 12 hours.
- **"Excluding a resource type just hides it in the UI."** Excluded types are never watched, cannot be compared and are dropped from targets with a warning.

## Self-check questions

1. Which objects does the cache store with full manifests, and why that rule?
2. A cluster's API server is unreachable for 30 seconds. Describe what callers of the cache see during and after the outage.
3. With default settings, how often is a given resource type re-listed, and how often is the whole cache rebuilt?
4. A Pod owned by a Deployment that an application manages changes phase. Which comparison level does the application get, and why?
5. Why might editing `resource.customizations` in `argocd-cm` cause a spike in API traffic on every managed cluster?
6. A `PersistentVolumeClaim` appears under its StatefulSet in the UI. Which code makes that happen, given that Kubernetes did not set an owner reference?
7. What does `resource.respectRBAC` change about a forbidden list, and what is the difference between `normal` and `strict`?

> [!success]- Answers
> 1. Root objects (no owner references) whose tracking metadata names an application, and all CRDs. Those are the only objects the controller diffs; storing children and untracked objects in full would multiply memory for no comparison benefit. Children keep metadata and summary info for the tree.
> 2. Existing watches fail and retry every second; cached data is still served to readers while the cache is considered synced. If a full sync is attempted and fails, `EnsureSynced` records the error and returns it to every caller for 10 s, then retries. Applications on that cluster show comparison errors and `argocd_cluster_connection_status` drops to 0 until a sync succeeds.
> 3. Each type's watch is restarted with a re-list every 10 minutes (`ARGOCD_CLUSTER_CACHE_WATCH_RESYNC_DURATION`) or when the watch breaks irrecoverably; the whole cache is rebuilt after 12 hours (`ARGOCD_CLUSTER_CACHE_RESYNC_DURATION`) on next access.
> 4. Level 0 (`ComparisonWithNothing`): `appsToNotify` walks Pod to ReplicaSet to Deployment, finds the application, and marks it as not root because the changed object is a child. The controller rebuilds the tree from cached diffs without comparing. (If health and the manifest hash were unchanged, there is no refresh at all.)
> 5. `watchSettings` detects that resource overrides changed `cacheSettings` and calls `invalidate`, which cancels watches on every cluster this replica manages; each is fully re-listed on next access.
> 6. `resolveResourceReferences` in `gitops-engine/pkg/cache/references.go` gives each StatefulSet an `isInferredParentOf` function that matches PVC names of the form `<template>-<statefulset>-<n>`; `setNode` and the tree walk use it to link PVCs to the StatefulSet.
> 7. Without it, a forbidden or unauthorized list fails the whole cluster sync. With `normal`, that resource type is dropped from the cache. With `strict`, the controller first runs a `SelfSubjectAccessReview` for `list`; only if that also denies is the type dropped, otherwise the error stands.

## Exercises

1. Read `shouldCacheManifest` in `getCluster` and estimate how much memory the cache would need for a cluster with 200 tracked Deployments, 2,000 ReplicaSets and 6,000 Pods, assuming full manifests average 10 KB and summaries 1 KB.
2. Write `resource.customizations.ignoreResourceUpdates` rules for a hypothetical operator that updates `metadata.annotations["example.com/last-seen"]` on every object it manages every 30 seconds. Explain why the stock `/status` rule does not cover it.
3. Draw the tree `IterateHierarchyV2` would produce for a Service, its Endpoints, a StatefulSet with two replicas and one volume claim template, and the resulting Pods and PVCs.
4. Design the cluster Secret and `argocd-cm` settings for a tenant cluster where Argo CD may only see namespaces `team-a` and `team-b`, plus `Namespace` objects.
5. Using `sync()` as a guide, list every API call a controller makes against a new cluster before its first application can be compared.

## What changed in your mental model?

Before: Argo CD asks Kubernetes for the live state when it compares. After: each controller replica holds a partial mirror of every cluster it owns, built by paged lists and kept current by watches that are deliberately restarted. Comparison reads that mirror; refreshes are triggered by it; the UI tree is drawn from it. Its size is set by what you let it watch, and its consistency by relists, resyncs and invalidations, each of which you can predict from a handful of defaults.

## Can you explain this to a teammate?

A teammate says "Argo CD's controller uses 20 GiB, it must be leaking". In two minutes, explain what the cluster cache stores, which objects are kept in full, how CI-heavy clusters inflate it, and which three settings you would try first.

## Red-team this design

> To cut load, an operator excludes `Pod` and `ReplicaSet` in `resource.exclusions` for all clusters, disables `resource.ignoreResourceUpdatesEnabled` "so nothing is missed", sets `ARGOCD_CLUSTER_CACHE_WATCH_RESYNC_DURATION=0` to stop relists, and gives the controller a cluster-admin token on every cluster "so permissions never break the cache". Resources in Git are written at old API versions because "Kubernetes converts them anyway".

What can go wrong?

> [!success]- Discussion
> - **Excluding Pods and ReplicaSets:** they vanish from every resource tree, health assessment of Deployments loses context in the UI, and any application that manages a Pod or ReplicaSet directly gets an `ExcludedResourceWarning` and cannot compare it.
> - **Disabling ignoreResourceUpdates:** every status write by every controller on tracked objects triggers a refresh, so CPU and reconciliation churn go up, the opposite of the goal.
> - **Watch resync 0:** with the timer disabled, watches are not periodically re-listed, so missed events (a gap the `RetryWatcher` could not resume) persist until the 12-hour full resync. Correctness gets worse to save a little load.
> - **Cluster-admin everywhere:** the cache can now list Secrets and everything else on every cluster, so a compromised controller or a leak of its memory exposes far more; least privilege plus `respectRBAC` would cap both the cache and the blast radius.
> - **Old API versions in Git:** the cache holds preferred versions, so every comparison converts or falls back to `GET`, counted in `argocd_app_k8s_request_total` and slowing reconciliation.
> - **Better design:** label selectors for high-volume objects you do not manage, keep `ignoreResourceUpdates` with targeted rules, default watch resync, least-privilege credentials with `resource.respectRBAC: normal`, and preferred API versions in Git.

## Common interview and system-design question

*"How does a GitOps controller know the live state of thousands of resources across many clusters without overloading the API servers?"* A strong answer describes a per-cluster watch cache: discovery, paged and concurrency-limited lists of preferred versions, one watch per type with periodic relists and full resyncs, storing full objects only where diffs need them, and event batching. It explains how events map to applications through owner references and tracking labels, and how noise is filtered by hashing objects after removing volatile fields. Strong candidates discuss memory sizing, the cost of invalidations, version conversion fallbacks, RBAC-aware discovery, and sharding clusters across replicas.

## What to build next

Do exercise 2: writing an `ignoreResourceUpdates` rule for a real noisy operator in your environment is the fastest way to see the cache's refresh path at work. Then read [[07 - Redis and the Caching Layers]], which covers where the resource trees, managed-resource diffs and repo-server manifests built in these three chapters are stored.

**Next:** [[07 - Redis and the Caching Layers]]
