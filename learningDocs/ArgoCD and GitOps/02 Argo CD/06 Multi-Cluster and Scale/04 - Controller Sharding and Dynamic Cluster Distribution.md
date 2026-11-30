#argocd #app-controller #scaling #multi-cluster

# Controller sharding and dynamic cluster distribution

> [!abstract] What you will learn
> - Why the application controller is scaled by sharding clusters across replicas, and why the unit of sharding is a whole cluster, never an application.
> - How a replica learns its shard number, from its StatefulSet hostname or from the `argocd-app-controller-shard-cm` ConfigMap.
> - Exactly how each algorithm assigns clusters: `legacy` (the default), `round-robin` (Alpha) and `consistent-hashing` (Alpha), including manual `shard` pins, the in-cluster destination and unresolvable destinations.
> - How dynamic cluster distribution (Alpha) runs the controller as a Deployment and claims shards with heartbeats, and the gaps in it that the code shows at v3.6.3.
> - What happens to caches and applications when a cluster changes shard, and why a dead replica means a pause, not a failover.
> - How to size, inspect and debug a sharded controller with `argocd admin cluster shards`, logs and metrics.

## The problem

One `argocd-application-controller` process holds a live cache of every watched object in every cluster it manages ([[06 - The Cluster Cache]]) and runs every refresh and sync for every application ([[05 - The Application Controller]]). Memory grows with the number of objects across all clusters, CPU grows with the event rate and the number of applications, and a cold start has to list every cluster before anything is accurate. At some point one process is not enough.

The controller has no leader election and no shared work queue between replicas. It scales the other way: each replica takes a disjoint subset of the managed clusters, called a **shard**, and ignores everything else. Every application belongs to the shard of its destination cluster. That design is simple and needs no coordination for the work itself, but it moves the hard questions to the assignment: who decides which replica owns which cluster, what happens when replicas or clusters are added or removed, and what happens when a replica dies. This chapter answers those questions from `controller/sharding/` and the controller's command at v3.6.3.

Which topology to choose in the first place (one Argo CD managing many clusters, or one per cluster) is the subject of [[03 - Hub-and-Spoke vs Instance per Cluster]]. How clusters are registered, including the cluster Secret format, is in [[01 - Cluster Management and Credentials]].

## Shards, replicas and clusters

```mermaid
flowchart LR
    subgraph CTRL["argocd-application-controller, 3 replicas"]
        R0["replica 0 = shard 0"]
        R1["replica 1 = shard 1"]
        R2["replica 2 = shard 2"]
    end
    S["cluster Secrets (all replicas watch all of them)"] --> R0
    S --> R1
    S --> R2
    R0 -->|"watches, caches, syncs"| C1["in-cluster"]
    R0 --> C2["staging"]
    R1 --> C3["prod"]
    R2 --> C4["prod-eu"]
    R2 --> C5["prod-us"]
```

Four rules hold whatever algorithm you pick:

1. **One replica, one shard.** A replica's shard number is an integer from 0 to replicas − 1. There is no notion of one replica holding two shards.
2. **The unit is a cluster.** `ClusterSharding.IsManagedCluster` answers "does this replica own this cluster". The informer handlers drop events for applications whose destination is owned elsewhere (`canProcessAppWithDestination`), and the live state cache refuses to build a cache for a cluster it does not own (`getCluster` returns `controller is configured to ignore cluster ...`). A cluster with 2,000 applications is handled by one replica, always.
3. **Every replica sees every cluster Secret and computes the distribution itself.** `liveStateCache.handleAddEvent`, `handleModEvent` and `handleDeleteEvent` feed every cluster event into the replica's own `ClusterSharding` cache before deciding whether to act on it. Replicas do not talk to each other; they agree only because they run the same function on the same inputs.
4. **Two special cases go to shard 0.** The in-cluster destination when it has no Secret (it has no Secret UID, so every algorithm returns 0), and any application whose destination cannot be resolved to a cluster (`IsManagedCluster(nil)` is true only on shard 0), so that exactly one replica reports the error condition on it.

The rest of the controller is unchanged by sharding. Queues, processors and timeouts from [[05 - The Application Controller]] apply per replica: three replicas with the default 20 status processors give 60 status workers in total, each replica working only on its own applications.

## How a replica learns its shard number

`sharding.GetClusterSharding`, called once from `NewCommand` in `cmd/argocd-application-controller/commands/argocd_application_controller.go`, decides the replica count and the shard number at process start:

| Mode | Replica count from | Shard number from |
|---|---|---|
| Default (StatefulSet) | `ARGOCD_CONTROLLER_REPLICAS` (default 0) | `ARGOCD_CONTROLLER_SHARD` if set and non-negative; otherwise `InferShard`, which takes the part of the hostname after the last `-` (pod `argocd-application-controller-2` is shard 2) |
| Dynamic cluster distribution (Alpha) | `spec.replicas` of the Deployment named by `ARGOCD_APPLICATION_CONTROLLER_NAME` (default `argocd-application-controller`) | A free or expired slot in the `argocd-app-controller-shard-cm` ConfigMap (see below) |

Three edge cases in that code matter in practice:

- **A replica count of 0 or 1 disables sharding.** The replica logs `Processing all cluster shards`, takes shard 0, and `NewClusterSharding` installs `NoShardingDistributionFunction`, which maps every cluster to shard 0. So a StatefulSet scaled to 3 while `ARGOCD_CONTROLLER_REPLICAS` still says `1` runs three replicas that each manage every cluster.
- **A hostname that does not end in a number gives shard 0.** `InferShard` logs `hostname should end with shard number separated by '-' but got: ...` and returns 0. A plain Deployment with several replicas, without dynamic distribution, therefore makes every pod shard 0.
- **A shard number above the replica count falls back to 0.** The check is `shardNumber > replicasCount`, so pod `-3` with `ARGOCD_CONTROLLER_REPLICAS=2` duplicates shard 0. Pod `-2` with the same setting passes the check and owns shard 2, which no cluster maps to, so it sits idle.

In all three cases the replicas start without complaint. Duplicate ownership means two replicas refresh and sync the same applications, writing the same status fields; an idle replica means some work you thought was spread is not.

The stock StatefulSet (`manifests/base/application-controller/argocd-application-controller-statefulset.yaml`) sets `ARGOCD_CONTROLLER_REPLICAS` to `"1"` and reads the algorithm from `controller.sharding.algorithm` in `argocd-cmd-params-cm` into `ARGOCD_CONTROLLER_SHARDING_ALGORITHM`. The HA install does not change the controller's replica count: `manifests/ha/install.yaml` renders the StatefulSet with `replicas: 1`. Sharding is always something you turn on.

## How clusters are assigned

The algorithm is chosen with `--sharding-method`, `ARGOCD_CONTROLLER_SHARDING_ALGORITHM` or, preferably, `controller.sharding.algorithm` in `argocd-cmd-params-cm`. An unknown value logs `distribution type ... is not supported, defaulting to legacy`.

| Algorithm | Maturity at v3.6.3 | Input | Balance | Movement when clusters or replicas change |
|---|---|---|---|---|
| `legacy` (default) | Stable | Cluster Secret UID | Statistical only; shards can be uneven | Only when the replica count changes (then most clusters move) |
| `round-robin` | Alpha (since v2.8.0) | Rank of the cluster in the list sorted by Secret UID | Equal counts, ±1 cluster | Adding or removing a cluster shifts every cluster ranked after it |
| `consistent-hashing` | Alpha (since v2.12.0) | Secret UID on a hash ring, plus application counts | Bounded by about 1.25 × the average application load | Designed to move few clusters; see the caveats below |

Maturity labels come from `docs/operator-manual/feature-maturity.md`. Alpha means no backward-compatibility guarantee: the algorithm, its name or its behaviour may change in a minor release.

### Manual pins come first

Every algorithm first honours a `shard` key in the cluster Secret (set with `argocd cluster add --shard N`, or written into the Secret directly). `secretToCluster` in `util/db/cluster.go` parses it into `Cluster.Shard`. In `ClusterSharding.updateDistribution` (`controller/sharding/cache.go`) a pin lower than the replica count is used as is; a pin equal to or above it logs `Specified cluster shard (N) for cluster: ... is greater than the number of available shard (M). Using shard 0.` and the cluster goes to shard 0.

A pin is the only way to place a cluster deliberately: to give a very large cluster a replica of its own, or to keep a noisy cluster away from the in-cluster destination. Pinned clusters still count when the algorithms compute the others' positions (round-robin ranks include them, and consistent hashing places them on the ring first and then overrides), so pinning does not make the other assignments balance around it.

### legacy: a hash of the Secret UID

`LegacyDistributionFunction` computes FNV-1a (Fowler–Noll–Vo, a fast non-cryptographic hash) over the cluster's ID and takes it modulo the replica count. The cluster ID is the Kubernetes UID of its Secret (`ID: string(s.UID)` in `secretToCluster`), a random identifier Kubernetes assigns when the object is created. An empty ID (the in-cluster destination without a Secret) maps to 0.

Two consequences follow. With few clusters, the result can be very uneven: nothing stops five of six clusters hashing to the same shard. And because the UID is the input, deleting and re-creating a cluster Secret (for example when a tool re-registers clusters) can move the cluster to a different shard, even though nothing else changed.

### round-robin (Alpha): rank modulo replicas

`RoundRobinDistributionFunction` sorts all known clusters by ID (`getSortedClustersList`), builds an index map (`createClusterIndexByClusterIdMap`), and assigns `index % replicas`. Counts are equal to within one cluster, which is what people usually want from sharding.

The price is in the word *index*. Adding a cluster whose UID sorts early, or removing one, shifts the index of every cluster after it, and with it most of their shards. The upstream warning in `docs/operator-manual/high_availability.md` names the worst case: removing the cluster at rank 0 reshuffles all clusters. Each reshuffle means caches torn down on one replica and rebuilt on another (next section). Round-robin balances cluster *counts*, not load: a cluster with 2,000 applications counts the same as an empty one.

### consistent-hashing (Alpha): a ring with bounded loads

`ConsistentHashingWithBoundedLoadsDistributionFunction` builds a fresh ring each time it is asked (`createConsistentHashingWithBoundLoads`):

1. A ring from `controller/sharding/consistent/consistent.go` gets one host per shard (`"0"`, `"1"`, ...). Each host is placed at 1,000 points on the ring (`replicationFactor` 1000), each point a BLAKE2b hash (a cryptographic hash function; the first 8 bytes of its 512-bit output are used) of the host name plus a counter.
2. The application count per destination is computed by `getAppDistribution`, which counts applications by `spec.destination.server`.
3. Clusters are visited in UID order. For each one, `GetLeast(cluster ID)` hashes the ID onto the ring and walks clockwise to the first shard whose current load passes `loadOK`: load strictly below `ceil(floor((totalLoad + 1) / shards) × 1.25)`, with the inner value raised to 1 if it is 0. The cluster's application count is then added to that shard's load (`UpdateLoad`).

The bound is the "bounded loads" part, from the consistent-hashing-with-bounded-loads algorithm the package comments cite: a shard may exceed the average by at most 25 % (`OptimalExtraCapacityFactor = 1.25`), and a cluster that would land on a full shard spills to the next one on the ring. Without load, the ring alone would give the classic consistent-hashing property: adding a shard moves only the clusters on the arcs the new shard takes over.

Several properties of this implementation are visible only in the code:

- **Load is applications, counted by `destination.server` only.** An application that names its destination with `spec.destination.name` has an empty `server` field in the spec (the controller does not write the resolved URL back), so it adds nothing to any cluster's load. In a fleet that uses names, consistent hashing degenerates to plain consistent hashing over cluster IDs.
- **The application map is keyed by application name, not namespace and name** (`ClusterSharding.Apps`). With applications in several namespaces ([[05 - Applications in Any Namespace]]), two applications with the same name count once.
- **Each replica's view of applications drifts after startup.** `ClusterSharding.Init` is called once in `Run` with every application in the watched namespaces. After that, `AddApp`, `UpdateApp` and `DeleteApp` are called from the Application informer handlers only for applications this replica can process, so each replica adds and removes only its own shard's applications. Because the algorithm's output depends on application counts, two long-running replicas can in principle compute different assignments for the same cluster. This is inferred from reading the code at v3.6.3, not documented upstream and not tested for this book. A rolling restart re-initialises every replica from the full list.

The upstream docs describe consistent hashing as tending to equal distribution while reducing reshuffling, and point to a CNOE benchmark blog post for results. Treat it as the algorithm to evaluate if round-robin's reshuffles hurt you, not as a proven default.

### Clusters that no shard owns

`isManagedShard` returns false on every replica for a cluster whose Secret carries the annotation `argocd.argoproj.io/skip-reconcile: "true"` (the same key as the Alpha application-level skip-reconcile annotation, read here from the cluster's annotations). No replica builds a cache for it or reconciles its applications. This is a quick way to freeze all work against a cluster during maintenance, and an easy way to forget a cluster exists.

## When a cluster changes shard

Distribution is recomputed (`updateDistribution`) when the cluster set changes, when a cluster's ID, server URL or `shard` key changes (`hasShardingUpdates`), and when an application new to the replica's map is added or one is deleted. Each move is logged at Info level as `Cluster <server> has changed shard from N to M`; a first assignment logs `Cluster <server> has been assigned to shard N`.

What a replica does about a move depends on how it learns of it:

| Event | Losing replica | Gaining replica |
|---|---|---|
| That cluster's Secret was modified (for example its `shard` key) | `handleModEvent` sees it no longer owns the cluster, calls `Invalidate` on the cache and deletes it | The next application refresh for that cluster calls `getSyncedCluster`, which builds and lists the cache from scratch |
| Another cluster was added or removed, reshuffling this one | Nothing removes the old cache: `handleAddEvent` and `handleDeleteEvent` act only on the cluster in the event | Builds the cache on first use, as above |

The second row is derived from the code at v3.6.3: after a round-robin reshuffle, a replica can keep watching and caching clusters it no longer owns until that cluster's Secret next changes or the replica restarts. Its applications are not reconciled there (the informer handlers check ownership on every event), but the memory and the watch connections remain, and the per-cluster metrics of that replica still list the cluster.

Applications do not move by themselves either. The application informer is not resynced on a shard move; ownership is checked when an application event next arrives, which for every application happens at the latest on the next informer resync (every `timeout.reconciliation`, 120 s by default; the ownership check runs before the jitter delay is applied). Under dynamic distribution, a replica whose own shard number changes calls `resyncAppsAfterShardChange`, which re-queues every application it can now process and drops its local copy of their cached state.

> [!danger] A dead replica is a pause, not a failover
> There is no takeover of a shard by a surviving replica in the default StatefulSet mode. When pod `argocd-application-controller-1` is killed, every application on shard 1's clusters stops being refreshed, auto-synced and self-healed until Kubernetes recreates the pod with the same name and it re-lists its clusters. Running operations resume from `status.operationState` when the pod returns ([[05 - The Application Controller]]). Plan pod disruption budgets, node drains and upgrades with that in mind, and alert on controller pods not being ready.

## Dynamic cluster distribution (Alpha)

Without dynamic distribution, the shard count is an environment variable on the StatefulSet's pod template, so changing it restarts every controller pod, and a replica's shard is fixed by its pod name. Dynamic cluster distribution (Alpha since v2.9.0, `docs/operator-manual/dynamic-cluster-distribution.md`) runs the controller as a Deployment and lets pods claim shards at runtime.

### Turning it on

1. Apply `manifests/ha/base/controller-deployment/` (or `manifests/base/application-controller-deployment/`) as a Kustomize overlay. It scales the StatefulSet to 0 replicas, sets its `ARGOCD_CONTROLLER_REPLICAS` to `"0"`, and adds a Deployment named `argocd-application-controller` with `replicas: 1`.
2. Set `ARGOCD_ENABLE_DYNAMIC_CLUSTER_DISTRIBUTION=true` on the Deployment's container (flag `--dynamic-cluster-distribution-enabled`, default false). The overlay does not set it for you.
3. Optionally set `ARGOCD_CONTROLLER_HEARTBEAT_TIME` (seconds). `HeartbeatDuration` is read with `env.ParseNumFromEnv(..., 10, 10, 60)`: default 10, and any value below 10 or above 60 is ignored with a warning and replaced by 10. `HeartbeatTimeout` is three times the duration.

The upstream page warns that the Deployment is an implementation detail and the overlay directory may be renamed in a future release.

> [!warning] Namespace-scoped installs lack the RBAC for the mapping ConfigMap
> The controller must create and update `argocd-app-controller-shard-cm`. In a cluster-scoped install, its ClusterRole (`manifests/cluster-rbac/application-controller/argocd-application-controller-clusterrole.yaml`) allows every verb on every resource, so this works. In `namespace-install.yaml`, the controller only has its namespaced Role, which grants `get`, `list` and `watch` on ConfigMaps and nothing more. Startup in dynamic mode with more than one replica then fails on the ConfigMap create or update. Add `create` and `update` on that ConfigMap to the Role if you use dynamic distribution in a namespace-scoped install. (Derived from the manifests at v3.6.3; the upstream page does not mention it.)

### The shard mapping ConfigMap

`argocd-app-controller-shard-cm` holds one key, `shardControllerMapping`, whose value is a JSON array with one entry per shard. The Go struct has no JSON tags, so the field names are capitalised:

```json
[
  {"ShardNumber": 0, "ControllerName": "argocd-application-controller-6d9c7b5f8-x2kqp", "HeartbeatTime": "2026-11-30T10:15:00Z"},
  {"ShardNumber": 1, "ControllerName": "argocd-application-controller-6d9c7b5f8-m7tzr", "HeartbeatTime": "2026-11-30T10:15:02Z"}
]
```

`ControllerName` is the pod's hostname. The upstream page shows the same three fields in a YAML-like layout; the stored form is the JSON above.

### Claiming and keeping a shard

```mermaid
sequenceDiagram
    participant K as "kubelet"
    participant P as "controller pod"
    participant D as "Deployment informer"
    participant CM as "argocd-app-controller-shard-cm"
    K->>P: "readiness probe GET /healthz :8082 every 10 s"
    P->>D: "read spec.replicas"
    P->>CM: "GET mapping"
    alt "ConfigMap missing"
        P->>CM: "create with N empty slots, take slot 0 (or ARGOCD_CONTROLLER_SHARD)"
    else "ConfigMap exists"
        Note over P: "resize slots to replicas, keep own slot or take empty or expired one"
        P->>CM: "UPDATE with new HeartbeatTime"
    end
    Note over P: "if shard number changed, UpdateShard and resync all apps"
    P-->>K: "200 OK, or error if the update failed"
```

The heartbeat runs inside the readiness probe (`readinessHealthCheck` in `NewApplicationController`): the stock probe calls `/healthz` on port 8082 every 10 seconds, and each call runs `GetOrUpdateShardFromConfigMap`. `getOrUpdateShardNumberForController` then:

1. Appends empty slots if the array is shorter than the Deployment's replica count.
2. If the array is longer (the Deployment was scaled down), replaces it with a fresh array of empty slots, so every pod must claim again.
3. Keeps the slot whose `ControllerName` equals this pod's hostname and refreshes its heartbeat (or, if `ARGOCD_CONTROLLER_SHARD` is set, writes this pod into that slot).
4. Otherwise takes the first slot that is empty or whose `HeartbeatTime` is older than `HeartbeatTimeout` (30 seconds by default).

The update is an ordinary `Update` with the object's `resourceVersion`, so two pods racing for a slot conflict, and the loser retries. At startup (`GetClusterSharding`) a conflict is retried up to three times (`AppControllerHeartbeatUpdateRetryCount`, logging `conflict when getting shard from shard mapping configMap. Retrying (n/3)`) and any other error is fatal. In the readiness probe, an error makes the probe fail, so the pod is marked not ready.

The upstream page says that a pod whose heartbeat is older than three heartbeats has its readiness probe marked unhealthy. In the code, the probe fails only when reading the Deployment or updating the ConfigMap fails; an expired heartbeat instead makes the slot available to another pod. Where docs and code disagree, this book follows the code.

> [!warning] Scaling without a restart: what the code does at v3.6.3
> The upstream page says the shard count now comes from the Deployment's `replicas`, so scaling needs no restart. Reading the code shows two limits. First, the replica count used for cluster assignment is captured once, when `GetClusterSharding` builds the `ClusterSharding` and its distribution function at process start; the readiness hook updates only the pod's own shard number (`UpdateShard`), never `Replicas` or the distribution function. After scaling from 2 to 3, the two old pods still compute assignments modulo 2 while the new pod computes modulo 3, so some clusters can be owned twice and others not at all. Second, a pod started while the Deployment had one replica runs with `NoShardingDistributionFunction` and owns every cluster. This was not tested for this book. Until it is fixed upstream, restart every controller pod after changing the replica count (`kubectl rollout restart deployment argocd-application-controller`), which also makes every pod re-read the full application list.

## Sizing a sharded controller

Sharding divides clusters, so it helps exactly as much as your load is spread across clusters.

| Your fleet | What sharding gives you |
|---|---|
| Many clusters of similar size | Near-linear reduction in per-replica memory and work; round-robin gives even counts |
| A few huge clusters and many small ones | Pin each huge cluster to its own shard; let the algorithm spread the rest |
| One very large cluster | Nothing: the cluster is the unit. Shrink the cache instead ([[06 - The Cluster Cache]]: resource exclusions, namespaced clusters, `resource.respectRBAC`) and tune processors ([[06 - Performance Tuning]]) |
| Applications concentrated on the in-cluster destination | The in-cluster destination (without a Secret) is always shard 0, so shard 0 carries it plus whatever else lands there; consider pinning other large clusters away from 0 |

The controller exposes no metric of its own for shard membership. Each replica's cluster metrics (`argocd_cluster_info`, `argocd_cluster_api_resource_objects`, `argocd_cluster_cache_age_seconds` and the rest, from `controller/metrics/clustercollector.go`) are emitted only for the clusters that replica holds a cache for. Scraped per pod, they show who caches what and how many objects each replica holds, which is the number to balance.

## Example

Ravi's hub manages the in-cluster destination plus 40 workload clusters. One controller replica uses 14 GiB and takes minutes to become accurate after a restart. `prod` alone holds a third of all objects. He moves to three shards, keeps the stable `legacy` algorithm, and pins `prod` to a shard of its own.

```yaml
# not-validated: Kustomize strategic-merge patch fragment for the stock StatefulSet
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: argocd-application-controller
  namespace: argocd
spec:
  replicas: 3
  template:
    spec:
      containers:
        - name: argocd-application-controller
          env:
            # Must equal spec.replicas, or replicas duplicate or idle.
            - name: ARGOCD_CONTROLLER_REPLICAS
              value: "3"
```

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  # The default, written explicitly so a future change is a visible diff.
  controller.sharding.algorithm: legacy
```

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: cluster-prod
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: cluster
type: Opaque
stringData:
  name: prod
  server: https://prod.k8s.example.com
  # Pinned: shard 2 serves prod only if no other cluster hashes there.
  shard: "2"
  config: |
    {
      "tlsClientConfig": {
        "caData": "<base64 CA bundle>"
      },
      "execProviderConfig": {
        "command": "argocd-k8s-auth",
        "args": ["aws", "--cluster-name", "prod"],
        "apiVersion": "client.authentication.k8s.io/v1beta1"
      }
    }
```

> [!info] Built from
> `docs/operator-manual/high_availability.md` ("argocd-application-controller", the StatefulSet patch and the cluster Secret with `shard`), `docs/operator-manual/argocd-cmd-params-cm.yaml` (`controller.sharding.algorithm`) and `docs/operator-manual/declarative-setup.md` (cluster Secret `config` with `execProviderConfig`) at v3.6.3. The server URL and cluster name are illustrative. The ConfigMap key is read at startup through an environment variable; the StatefulSet change itself rolls every controller pod.

Before applying, Ravi runs `argocd admin cluster shards --replicas 3` and `argocd admin cluster stats --replicas 3` from his workstation (they read the cluster Secrets and the Redis cluster info and compute the assignment offline, port-forwarding to Redis by default). The pin guarantees `prod` is on shard 2 but not that shard 2 holds nothing else, because `legacy` may still hash other clusters to 2. If `stats` shows that, he pins those to 0 or 1 as well. After the rollout, he checks each pod's `argocd_cluster_api_resource_objects` series to confirm memory follows the plan.

## Under the hood

The code path, in the order it runs (all in `argo-cd` at v3.6.3):

1. **`cmd/argocd-application-controller/commands/argocd_application_controller.go`, `NewCommand`.** Registers `--sharding-method` (env `ARGOCD_CONTROLLER_SHARDING_ALGORITHM`, default `legacy` from `common.DefaultShardingAlgorithm`) and `--dynamic-cluster-distribution-enabled` (env `ARGOCD_ENABLE_DYNAMIC_CLUSTER_DISTRIBUTION`, default false), then calls `sharding.GetClusterSharding` before building the controller. Any error there is fatal.
2. **`controller/sharding/sharding.go`, `GetClusterSharding`.** Reads the replica count (Deployment `spec.replicas` in dynamic mode, else `ARGOCD_CONTROLLER_REPLICAS`) and `ARGOCD_CONTROLLER_SHARD` (default −1). With more than one replica, gets the shard from `GetOrUpdateShardFromConfigMap` (dynamic) or `InferShard` (hostname); otherwise uses shard 0. Calls `NewClusterSharding(db, shard, replicas, algorithm)`.
3. **`controller/sharding/cache.go`, `NewClusterSharding`.** With more than one replica, `GetDistributionFunction` returns `LegacyDistributionFunction`, `RoundRobinDistributionFunction` or `ConsistentHashingWithBoundedLoadsDistributionFunction`, each a closure over the replica count; with one, `NoShardingDistributionFunction`.
4. **`controller/appcontroller.go`, `NewApplicationController`.** In dynamic mode, creates a Deployment informer for the controller's own namespace and installs `readinessHealthCheck`, which re-reads `spec.replicas`, calls `GetOrUpdateShardFromConfigMap`, and on a changed shard calls `clusterSharding.UpdateShard`, `stateCache.UpdateShard` and `resyncAppsAfterShardChange`. Passes the check to `metrics.NewMetricsServer`, which serves it on `/healthz`.
5. **`Run`.** Lists clusters (`db.ListClusters`, which adds the synthetic in-cluster entry when no Secret exists for it) and applications (`getAppList`), and calls `clusterSharding.Init`, which stores both and runs `updateDistribution`.
6. **`controller/cache/cache.go`, `liveStateCache.Run` → `db.WatchClusters`.** `handleAddEvent` calls `clusterSharding.Add` then, if `IsManagedCluster`, warms the cache when an application targets the cluster, else logs `Ignoring cluster <server>`. `handleModEvent` calls `clusterSharding.Update` and drops the cache if ownership moved away. `handleDeleteEvent` calls `clusterSharding.Delete` and drops the cache.
7. **`cache.go`, `upsertCluster` and `updateDistribution`.** Recomputes the shard of every known cluster: a valid `shard` pin, else the distribution function; logs moves.
8. **`appcontroller.go`, `canProcessAppWithDestination`.** For each application event: namespace allowed, no skip-reconcile annotation, destination resolved by `argo.GetDestinationServer`, then `IsManagedClusterByServer` (with a full lookup fallback). An unresolvable destination returns `IsManagedCluster(nil)`, true only on shard 0.
9. **`applicationEventHandlerFuncs`.** For processable applications only: `AddFunc` calls `clusterSharding.AddApp`, `UpdateFunc` calls `UpdateApp`, `DeleteFunc` calls `DeleteApp`; the first and last recompute the distribution if the map changed.
10. **`controller/sharding/consistent/consistent.go`.** `New` (1,000 points per host), `Add`, `GetLeast` with `loadOK`, and `UpdateLoad`; the hash is BLAKE2b-512 truncated to 64 bits.

The offline tools reuse the same code: `cmd/argocd/commands/admin/cluster.go`, `loadClusters`, builds a `NewClusterSharding` with the algorithm from `argocd-cmd-params-cm` (or `--sharding-method`) and the replica count from `--replicas` or the number of pods labelled `app.kubernetes.io/name=argocd-application-controller`, calls `Init` with all clusters and applications, and prints `GetDistribution`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Two controller pods log refreshes for the same application; status flaps | `ARGOCD_CONTROLLER_REPLICAS` lower than the StatefulSet's replicas (1 means "process all"), a hostname without a numeric suffix, or a pod ordinal above the count | Keep the env equal to `spec.replicas`; never run the StatefulSet image as a plain multi-replica Deployment without dynamic distribution |
| Some clusters' applications never refresh after scaling | `ARGOCD_CONTROLLER_REPLICAS` higher than the running replicas, so the missing shard numbers have no pod | Make the two numbers match |
| One replica uses far more memory than the others | `legacy` hashed several large clusters to one shard, or a huge cluster shares a shard | `argocd admin cluster stats`; pin large clusters with the Secret's `shard` key; consider `round-robin` (Alpha) |
| Burst of cluster re-lists and memory churn after adding one cluster | `round-robin` (Alpha) reshuffled every cluster ranked after the new one | Expect it, add clusters in quiet periods, or evaluate `consistent-hashing` (Alpha); restart replicas to free stale caches |
| A cluster's applications freeze while others continue | Its controller pod is down or restarting; no other replica takes over in StatefulSet mode | Alert on controller readiness; PodDisruptionBudget; faster node recovery |
| All applications on one cluster are silently skipped | Cluster Secret annotated `argocd.argoproj.io/skip-reconcile: "true"` | Remove the annotation |
| `Specified cluster shard (N) ... Using shard 0.` in logs | `shard` pin not lower than the replica count | Fix the pin or the replica count |
| Dynamic mode: controller exits at startup with a ConfigMap error | Namespace-scoped install: the Role cannot create or update `argocd-app-controller-shard-cm` | Add `create` and `update` on that ConfigMap to the controller's Role |
| Dynamic mode: pods not ready, probe errors mention the shard mapping | ConfigMap update failing (RBAC, API errors), or Deployment `replicas` is 0 | Read the probe error; fix RBAC; check the Deployment |
| Dynamic mode: duplicate or orphaned clusters after scaling | Replica count captured at start (see the warning above) | Rolling restart of the controller Deployment after every scale change |
| `consistent-hashing` balance ignores most applications | Applications use `destination.name`; load is counted by `destination.server` only | Accept it, or use `destination.server`; check the result with `argocd admin cluster stats` |

## Debugging

- **Which shard is this pod?** At startup, `Processing all cluster shards` means sharding is off for this replica. In dynamic mode, read `argocd-app-controller-shard-cm` (`kubectl -n argocd get cm argocd-app-controller-shard-cm -o jsonpath='{.data.shardControllerMapping}'`) and match `ControllerName` to pod names.
- **Which clusters does it own?** Search the pod's log for `has been assigned to shard`, `has changed shard from` and `Ignoring cluster`. Clusters with no computed shard log `The cluster <server> has no assigned shard.` at Warning level.
- **What should the assignment be?** `argocd admin cluster stats [--shard N] [--replicas N] [--sharding-method ...]` prints server, shard, connection state, namespace count, application count and resource count per cluster; `argocd admin cluster shards` prints resources per shard against the average. Both compute the assignment offline from all clusters and applications; they do not ask the running replicas, so a difference between their output and the pods' logs is itself a finding (stale caches, drift in consistent hashing, wrong env).
- **What does each replica actually cache?** Scrape port 8082 of every pod: `argocd_cluster_info{server,name,k8s_version}`, `argocd_cluster_api_resource_objects{server}` and `argocd_cluster_cache_age_seconds{server}` are emitted only for clusters in that replica's live state cache.
- **Why is an application not reconciled?** Check its destination resolves (`argocd app get` shows an `InvalidSpecError` condition otherwise, reported by shard 0), then which shard owns the destination, then that pod's readiness, then any skip-reconcile annotation on the application or the cluster Secret.
- **Algorithm settings.** `controller.sharding.algorithm` and the replica variables are read at startup; `kubectl -n argocd get pod <pod> -o yaml` shows the effective environment.

## When to use which sharding setup

| Situation | Choice | Trade-off |
|---|---|---|
| One replica copes (memory and refresh latency fine) | No sharding | Simplest; one pod restart pauses everything briefly |
| Many similar clusters, rarely added or removed | `legacy` with N replicas | Stable and not Alpha; balance is statistical, fix outliers with pins |
| Need even cluster counts | `round-robin` (Alpha) | Reshuffles on cluster add or remove; balances counts, not load |
| Frequent cluster churn, want few moves and load awareness | `consistent-hashing` (Alpha) | Alpha; load counts only `destination.server` applications; per-replica views can drift |
| One or two clusters dominate | Any algorithm plus `shard` pins | Manual bookkeeping when replicas change |
| Want to scale replicas without editing env vars | Dynamic cluster distribution (Alpha) | Alpha, Deployment overlay may move; restart after scaling at v3.6.3; extra RBAC in namespace installs |
| One huge cluster | Shrink the cluster cache, tune processors, or split into several Argo CD instances | Sharding cannot split a cluster |
| Hundreds of clusters across network boundaries | Consider the agent model ([[07 - The Argo CD Agent]]) | Pre-1.0 project, different architecture |

## Sources

- `argo-cd` `controller/sharding/sharding.go` at v3.6.3: `GetDistributionFunction`, `LegacyDistributionFunction`, `RoundRobinDistributionFunction`, `ConsistentHashingWithBoundedLoadsDistributionFunction`, `createConsistentHashingWithBoundLoads`, `getAppDistribution`, `NoShardingDistributionFunction`, `InferShard`, `getSortedClustersList`, `createClusterIndexByClusterIdMap`, `GetOrUpdateShardFromConfigMap`, `getOrUpdateShardNumberForController`, `generateDefaultShardMappingCM`, `GetClusterSharding`, `HeartbeatDuration`, `HeartbeatTimeout`
- `argo-cd` `controller/sharding/cache.go` at v3.6.3: `ClusterSharding`, `NewClusterSharding`, `IsManagedCluster`, `IsManagedClusterByServer`, `isManagedShard`, `Init`, `upsertCluster`, `updateDistribution`, `hasShardingUpdates`, `AddApp`, `UpdateApp`, `DeleteApp`, `UpdateShard`
- `argo-cd` `controller/sharding/consistent/consistent.go` at v3.6.3: `New`, `Add`, `GetLeast`, `UpdateLoad`, `loadOK`, `hash`, `OptimalExtraCapacityFactor`
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `NewApplicationController` (`readinessHealthCheck`), `Run`, `canProcessAppWithDestination`, `resyncAppsAfterShardChange`, `applicationEventHandlerFuncs`, `getAppList`
- `argo-cd` `controller/cache/cache.go` at v3.6.3: `getCluster`, `canHandleCluster`, `handleAddEvent`, `handleModEvent`, `handleDeleteEvent`, `UpdateShard`
- `argo-cd` `controller/metrics/clustercollector.go` at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `NewCommand`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/admin/cluster.go`, `loadClusters`, `getControllerReplicas`, `NewClusterShardsCommand`, `NewClusterStatsCommand`, at v3.6.3
- `argo-cd` `util/db/cluster.go`, `ListClusters`, `secretToCluster`, at v3.6.3
- `argo-cd` `util/env/env.go`, `ParseNumFromEnv`, at v3.6.3
- `argo-cd` `common/common.go` (sharding constants and environment variable names) at v3.6.3
- `argo-cd` `manifests/base/application-controller/argocd-application-controller-statefulset.yaml`, `manifests/base/application-controller-deployment/`, `manifests/ha/base/controller-deployment/`, `manifests/base/application-controller-roles/argocd-application-controller-role.yaml`, `manifests/cluster-rbac/application-controller/argocd-application-controller-clusterrole.yaml`, `manifests/ha/install.yaml`, `manifests/namespace-install.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md`, `docs/operator-manual/dynamic-cluster-distribution.md`, `docs/operator-manual/feature-maturity.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/declarative-setup.md` at v3.6.3
- `argo-cd` `docs/user-guide/commands/argocd_admin_cluster_shards.md` and `argocd_admin_cluster_stats.md` at v3.6.3

## Key takeaways

- The controller scales by sharding clusters across replicas. One replica owns one shard, a cluster belongs to exactly one shard, and an application follows its destination cluster. There is no leader election and no failover.
- Every replica computes the assignment itself from the cluster Secrets it watches. `ARGOCD_CONTROLLER_REPLICAS` must match the real replica count, and the shard number comes from the pod's hostname suffix.
- `legacy` (default, stable) hashes the Secret UID with FNV-1a: stable but possibly uneven. `round-robin` (Alpha) gives even counts but reshuffles on cluster changes. `consistent-hashing` (Alpha) uses a ring with a 1.25 load bound counted in applications by `destination.server`.
- A `shard` key in the cluster Secret overrides any algorithm if it is below the replica count; otherwise the cluster goes to shard 0.
- Dynamic cluster distribution (Alpha) claims shards through heartbeats in `argocd-app-controller-shard-cm`, written from the readiness probe. At v3.6.3 the code captures the replica count at startup, so restart pods after scaling, and namespace-scoped installs need extra RBAC.
- A shard move drops the cache only when that cluster's own Secret changed. Reshuffles can leave stale caches until a restart.
- Sharding cannot split one big cluster. For that, shrink the cache or split the instance.

## Common misconceptions

- **"More controller replicas give high availability."** Each cluster has exactly one owner. Losing a pod pauses its shard until the pod returns.
- **"Sharding spreads applications evenly."** It spreads clusters. Only `consistent-hashing` looks at applications at all, and only those addressed by `destination.server`.
- **"The HA manifests shard the controller."** `manifests/ha/install.yaml` runs one controller replica. Sharding is opt-in.
- **"Pinning a cluster to shard 2 gives it shard 2 to itself."** Other clusters can still be assigned to shard 2 by the algorithm. Pin those elsewhere if you need isolation.
- **"Dynamic distribution rebalances live, with no restarts."** At v3.6.3 the replica count used for assignment is fixed at process start. Restart after scaling.
- **"A Deployment with three replicas is the same as a StatefulSet with three."** Without dynamic distribution, Deployment pod names have no numeric suffix, so every pod becomes shard 0.

## Self-check questions

1. A StatefulSet has `replicas: 4` and `ARGOCD_CONTROLLER_REPLICAS=1`. What does each pod do?
2. Why does deleting and re-creating a cluster Secret possibly move that cluster under `legacy`?
3. Under `round-robin`, which clusters move when a cluster whose Secret UID sorts first is removed, and why?
4. In the consistent-hashing implementation, what is "load", and which applications are not counted?
5. Pod `argocd-application-controller-1` is evicted. What happens to applications on shard 1's clusters, and when do they resume?
6. In dynamic mode, where is the heartbeat written, by which code path, and how long until a dead pod's slot can be claimed by default?
7. An application's `destination.name` names a cluster that does not exist. Which replica reports the error, and why only one?
8. You scale the dynamic-mode Deployment from 2 to 3. What does the code at v3.6.3 suggest you do next, and why?

> [!success]- Answers
> 1. With a replica count of 1, `GetClusterSharding` logs `Processing all cluster shards`, sets shard 0, and installs `NoShardingDistributionFunction`. All four pods manage every cluster, so every application is processed four times.
> 2. The cluster ID is the Secret's Kubernetes UID. A re-created Secret has a new UID, so FNV-1a(UID) mod replicas can give a different shard.
> 3. Shards are `index % replicas` over the list sorted by UID. Removing the first entry decrements every other cluster's index, so almost every cluster changes shard. That is the "rank 0" warning in the upstream docs.
> 4. The number of Applications whose `spec.destination.server` equals the cluster's server URL. Applications that use `spec.destination.name` have an empty `server` in the spec and are not counted. Also, the map is keyed by application name only, so same-named applications in different namespaces count once.
> 5. Nothing reconciles them: no refresh, auto-sync or self-heal. No other replica takes over in StatefulSet mode. They resume when the pod is recreated with the same name (same shard), rebuilds its cluster caches and processes its queues. In-progress operations resume from `status.operationState`.
> 6. In the `shardControllerMapping` key of `argocd-app-controller-shard-cm`, by `GetOrUpdateShardFromConfigMap` called from the readiness check on every `/healthz` probe (every 10 s with the stock probe). A slot whose heartbeat is older than `3 × ARGOCD_CONTROLLER_HEARTBEAT_TIME` (30 s by default) can be taken by another pod.
> 7. Shard 0. `canProcessAppWithDestination` returns `IsManagedCluster(nil)` when the destination cannot be resolved, and that is true only on shard 0. So exactly one replica sets the condition instead of all of them.
> 8. Restart all controller pods. The replica count and the distribution function are captured when `GetClusterSharding` runs at start, and the readiness hook updates only the shard number. Old pods would still assign modulo 2 while the new pod assigns modulo 3, so ownership could overlap or leave gaps.

## Exercises

1. Read `getOrUpdateShardNumberForController` and draw the mapping array before and after each of these events: first pod starts with 3 replicas, second and third pods start, the second pod is killed and replaced, the Deployment is scaled to 2.
2. Take six made-up UIDs and two replicas. Assign them with round-robin, then remove the first and recompute. Count how many clusters moved. Repeat for adding a UID that sorts last.
3. Read `createConsistentHashingWithBoundLoads` and `loadOK`. For three shards and clusters with application counts 50, 10, 10, 10, 5 visited in that order, compute the load bound before each placement and say when a spill to the next shard becomes possible.
4. Design a shard plan for a hub with the in-cluster destination (300 applications), `prod` (900), `prod-eu` (600) and 30 small clusters (20 each) on 4 replicas. Say which clusters you pin and why.
5. Write the alert rules you would add for a sharded controller: pod readiness per ordinal, and a check that the set of `server` labels on `argocd_cluster_info` across pods has no duplicates and covers every cluster Secret.

## What changed in your mental model?

Before: "add controller replicas to scale and get redundancy". After: replicas partition clusters. Each one is the only owner of its clusters, chosen by a function every replica runs independently on the cluster Secrets, keyed by Secret UIDs and the hostname suffix. Balance, stability under change and failover are separate properties. `legacy` gives stability, `round-robin` gives even counts, `consistent-hashing` tries both, and none gives failover. Dynamic distribution moves the shard number into a heartbeat ConfigMap, but at this tag it does not re-read the replica count.

## Can you explain this to a teammate?

A teammate wants to "scale the controller to 3 for HA before the holiday freeze". In two minutes, explain why that does not add redundancy, what it does add, which two settings must change together, which algorithm you would pick and why, and what an evicted pod means for the clusters on its shard.

## Red-team this design

> To cope with growth, the platform team converts the application controller StatefulSet into a Deployment with 4 replicas and a HorizontalPodAutoscaler between 2 and 8 replicas on CPU, keeping `ARGOCD_CONTROLLER_REPLICAS=4`. They switch `controller.sharding.algorithm` to `round-robin` "for even balance". Clusters are registered and deregistered automatically by a cluster-API pipeline several times a day. The install is namespace-scoped. Nobody alerts on controller pod readiness because "there are four of them".

What can go wrong?

> [!success]- Discussion
> - **Deployment without dynamic distribution:** pod hostnames end in a random suffix, `InferShard` returns 0 for every pod, and all replicas process shard 0's clusters while shards 1 to 3 have no owner. That means duplicate work on some clusters and none at all on others.
> - **HPA with a fixed env var:** the replica count used for assignment is the env value (4), whatever the HPA does. Scaling to 2 leaves half the shards without a pod; scaling to 8 adds pods whose shard number cannot be derived. Even with dynamic distribution, the code at v3.6.3 captures the replica count at start, so autoscaling is unsafe.
> - **round-robin (Alpha) with constant cluster churn:** every registration or deregistration of a cluster whose UID sorts early reshuffles most clusters. Each reshuffle means cache rebuilds and re-lists, and stale caches stay behind on the old owners, all several times a day.
> - **Namespace-scoped install:** if they later turn on dynamic distribution, the controller's Role cannot create or update the mapping ConfigMap, and startup fails.
> - **No readiness alerting:** a dead or unready pod silently pauses reconciliation, auto-sync and self-heal for its clusters. "Four of them" provides no failover.
> - **Better design:** keep the StatefulSet with a fixed replica count matching `ARGOCD_CONTROLLER_REPLICAS`, use `legacy` with pins for the large clusters (or evaluate `consistent-hashing` in staging), no HPA, readiness alerts per ordinal, and a PodDisruptionBudget. If the fleet is huge and churning, consider several Argo CD instances or the agent model.

## Common interview and system-design question

*"How would you scale Argo CD's application controller to manage 300 clusters, and what are the failure modes?"* A strong answer explains that the controller is sharded by cluster, with no leader election and every replica computing the assignment from cluster Secrets. It names the three algorithms and their trade-offs, Alpha status included. It covers pinning large clusters with the Secret's `shard` key, keeping `ARGOCD_CONTROLLER_REPLICAS` in step with the StatefulSet, and the fact that a dead replica pauses its shard. Strong candidates also mention that sharding cannot split a large cluster (so cache shrinking and processor tuning still matter), that the repo server and Redis must scale alongside ([[05 - Manifest Generation at Scale]], [[06 - Argo CD High Availability]]), and when to switch to several instances or the agent model instead.

## What to build next

Do exercise 4 for your own fleet, then run `argocd admin cluster stats` against it with two or three candidate replica counts and compare the results with your plan. Next, read [[05 - Manifest Generation at Scale]]: once the controller is sharded, the repo server is usually the next bottleneck.

**Next:** [[05 - Manifest Generation at Scale]]
