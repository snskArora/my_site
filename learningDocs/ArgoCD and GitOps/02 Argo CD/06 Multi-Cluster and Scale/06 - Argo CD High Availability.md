#argocd #operations #scaling

# Argo CD high availability

> [!abstract] What you will learn
> - What "highly available" can and cannot mean for Argo CD: which capabilities stop when each component is down, and why running workloads are never affected.
> - Where Argo CD's state lives (etcd, a disposable Redis, process memory), and what that means for failover.
> - Exactly what the upstream HA manifests change at v3.6.3: replica counts, anti-affinity, Redis HA, and what they leave at one replica.
> - Component by component: which ones scale horizontally, which use leader election, which must stay single, and which settings must track the replica count.
> - How to survive node drains, zone failures, controller restarts and upgrades: disruption budgets, memory headroom, manifest compression and cold-start tuning.
> - How to judge an HA design with a failure-impact table, and when a second instance or a different topology is the better answer.

## The problem

Ravi's platform runs 2,000 applications through one Argo CD instance. A node drain takes down the only application controller pod; for four minutes nothing syncs and self-heal stops. Another time, Redis restarts during a deploy and the UI shows empty resource trees. Each incident leaves the same questions: which Argo CD failures actually matter, what does "HA" buy, and what is the right number of replicas for each component?

The first answer is reassuring. Argo CD is a control plane. When it is down, the workloads it deployed keep running: Kubernetes, not Argo CD, keeps Pods alive. What stops is *change*: syncs, self-heal, drift detection, status, the UI and API, webhooks and notifications. HA for Argo CD is therefore about how long change is unavailable, and how much load a restart creates, not about application uptime.

The second answer is that the components are not alike. Some are stateless and scale freely. The application controller divides work by shard with no failover ([[04 - Controller Sharding and Dynamic Cluster Distribution]]). Some controllers must run once. Redis is a disposable cache with its own HA story ([[07 - Redis and the Caching Layers]]). This chapter puts them together, from `docs/operator-manual/high_availability.md` and the manifests at v3.6.3.

## Where the state lives

`docs/operator-manual/high_availability.md` opens with the key fact: "Argo CD is largely stateless. All data is persisted as Kubernetes objects, which in turn is stored in Kubernetes' etcd. Redis is only used as a disposable cache and can be safely rebuilt without service disruption."

| State | Lives in | Survives a pod restart | Notes |
|---|---|---|---|
| Applications, AppProjects, ApplicationSets (spec, status, operation) | etcd, as custom resources | Yes | Operations resume from `status.operationState` |
| Settings, RBAC, repository and cluster credentials | etcd (ConfigMaps and Secrets) | Yes | Every replica reads them through informers |
| Local user tokens and session signing key | `argocd-secret` (`server.secretkey`) | Yes | Any API server replica can validate any token |
| Manifests, refs, resource trees, cluster info, revoked token IDs | Redis | Not across a Redis restart (no persistence) | Rebuilt by regeneration; see [[07 - Redis and the Caching Layers]] |
| Live cluster state | Controller memory (cluster cache) | No | Re-listed from each cluster on start ([[06 - The Cluster Cache]]) |
| Repository clones | Repo server `/tmp` `emptyDir` | No | Re-cloned on first use |
| Dex's own data | Dex memory | No | In-memory storage (see below) |
| Shard mapping (dynamic distribution, Alpha) | `argocd-app-controller-shard-cm` | Yes | Heartbeats only |

Two consequences follow. Backing up etcd objects (Applications, projects, settings, Secrets) is enough to rebuild Argo CD; nothing in Redis needs a backup ([[05 - Argo CD Disaster Recovery and Backups]]). And the cost of a restart is not lost data but rebuild work: re-listing clusters, re-cloning repositories, re-rendering manifests.

## What the HA manifests change

`manifests/ha/install.yaml` (and `ha/namespace-install.yaml`) render the same components as the default install, with these differences at v3.6.3:

| Component | Default install | HA install | Scheduling in HA |
|---|---|---|---|
| `argocd-server` | 1 | 2, with `ARGOCD_API_SERVER_REPLICAS: '2'` | Required anti-affinity on hostname, preferred across zones |
| `argocd-repo-server` | 1 | 2 | Required anti-affinity on hostname, preferred across zones |
| `argocd-application-controller` (StatefulSet) | 1 | 1 | Preferred anti-affinity only |
| Redis | 1 `argocd-redis` Deployment | `argocd-redis-ha-server` StatefulSet of 3 (Redis plus Sentinel) behind `argocd-redis-ha-haproxy`, 3 replicas | Required anti-affinity on hostname |
| `argocd-applicationset-controller` | 1 | 1 | |
| `argocd-notifications-controller` | 1 (strategy `Recreate`) | 1 (strategy `Recreate`) | |
| `argocd-dex-server` | 1 | 1 | |
| `argocd-commit-server` (hydrator variants) | 1 | 1 | |

The note at the top of the HA guide adds two constraints: "The HA installation will require at least three different nodes due to pod anti-affinity rule in the specs. Additionally, IPv6 only clusters are not supported." The three-node requirement comes from Redis HA, whose three servers must land on different nodes. No PodDisruptionBudget (PDB, a Kubernetes object that limits how many pods of a set voluntary evictions may take down at once) is shipped in either install.

So the HA install makes the API server, the repo server and Redis redundant. It does not make the application controller, the ApplicationSet controller, notifications or Dex redundant, and it does not protect against voluntary evictions.

## Component by component

### API server

Stateless: every replica serves the same API from informers and Redis, and every replica can validate every token because they share the signing key. Scale it to three or more for upgrades without downtime, as the HA guide suggests, and keep `ARGOCD_API_SERVER_REPLICAS` equal to the replica count. In `server/server.go`, `init` divides `ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT` (default 50) by `ARGOCD_API_SERVER_REPLICAS`, so the instance-wide cap on concurrent logins stays the same as replicas are added. Token revocation reaches all replicas through Redis publish and subscribe plus a periodic resync ([[07 - Redis and the Caching Layers]]).

What stops when every API server replica is down: the UI, the CLI and API, SSO callbacks, and the Git webhook endpoint (`/api/webhook`). A webhook delivered during the outage is lost to Argo CD unless the Git provider redelivers it; the next periodic refresh picks up the change ([[12 - Reconciliation Timing and Webhooks]]). Reconciliation, auto-sync and self-heal continue, because they run in the application controller.

Other settings that scale with load rather than with replicas: `ARGOCD_GRPC_MAX_SIZE_MB` (the HA guide says the server default is 200 and may need raising beyond 3,000 applications) and `server.glob.cache.size` (default 10000 compiled RBAC glob patterns).

### Repo server

Stateless apart from its clones, and requests are balanced per call ([[05 - Manifest Generation at Scale]]), so replicas add both capacity and redundancy. With two replicas, losing one halves capacity but nothing fails: callers retry failed calls up to three times. If every replica is down, the controller's comparisons fail; the repo error grace period (`controller.repo.error.grace.period.seconds`, 180 s) hides the first three minutes from application status, but syncs fail at once because they bypass the revision cache ([[05 - The Application Controller]]). The API server's manifest and app-details views fail too.

### Application controller

The controller is the component HA plans most often get wrong. It has no leader election and no standby. With one replica, a pod restart pauses all reconciliation until the new pod has started, listed its clusters and drained its queues. With several shards, a pod restart pauses its shard's clusters only. Either way there is no takeover ([[04 - Controller Sharding and Dynamic Cluster Distribution]]).

What stops while the controller (or a shard) is down: status refresh, drift detection, auto-sync, self-heal, sync operations (a sync requested in the UI is written to the Application and waits), application deletion with finalizers, and source hydration. Running workloads are unaffected. When the pod returns, in-flight operations resume from `status.operationState`.

The real HA levers for the controller are therefore:

- **Shorten the gap.** Fast scheduling (resources requested so a pod fits anywhere), small images already pulled on the nodes, and a cluster cache that rebuilds quickly (below).
- **Shrink the blast radius.** Sharding, so a restart pauses a fraction of the fleet.
- **Avoid unnecessary restarts.** Memory headroom so the controller is not OOM-killed during cold start, and planned upgrades.

#### Cold start and memory

A starting controller lists every watched resource type in every cluster it owns, in parallel (up to 50 concurrent lists, `ARGOCD_CLUSTER_CACHE_LIST_SEMAPHORE`, pages of 500, `ARGOCD_CLUSTER_CACHE_LIST_PAGE_SIZE`), while every application is refreshed. The HA guide lists "Application controller cold-start memory spike" as a known reason for `OOMKilled`. Its suggested mitigation is `GOMEMLIMIT` (the Go runtime's soft memory limit, which makes garbage collection work harder before the hard limit is reached) at 80 to 90 % of the container's memory limit, with a warning that a value too close to the real working set causes garbage-collection thrashing.

Manifest compression, added in v3.5 (`docs/operator-manual/manifest-compression.md`), reduces the steady-state size of the cluster cache. With `resource.manifest.compression.enabled: "true"` in `argocd-cm`, each cached resource manifest is serialised and compressed (`Resource.SetManifestWithCodec` in `gitops-engine/pkg/cache/resource.go`) and decompressed on read (`GetManifest`), trading CPU for memory. `resource.manifest.storage` chooses `json` (default) or `msgpack`; `resource.manifest.compression` chooses `gzip-bestspeed` (default), `gzip-default`, `s2-encode`, `s2-encodebetter`, `zlib` or `none`. The settings are part of the cluster cache settings, so changing any of them invalidates and re-lists every cluster cache of every replica: hot-reloaded, but a cold start in disguise ([[06 - The Cluster Cache]]).

For very large clusters whose initial list takes longer than etcd's compaction interval, the HA guide documents `ARGOCD_CLUSTER_CACHE_LIST_PAGE_BUFFER_SIZE` (default 1 page) to pre-fetch pages and avoid `continue parameter is too old to display a consistent list result`. Batch processing of watch events (`ARGOCD_CLUSTER_CACHE_BATCH_EVENTS_PROCESSING`, on by default, every 100 ms) keeps event storms from overwhelming the controller. The full cache-tuning catalogue belongs in [[06 - Performance Tuning]].

### Redis

Disposable by design: the HA install replaces it with three Redis servers plus Sentinel behind three HAProxy pods, so a Redis pod or node failure fails over without clients noticing more than a reconnect. Even a complete Redis loss costs regeneration, not application data: manifests are rendered again, resource trees are rewritten, and SSO users must log in again. The topology, configuration and failure modes are covered in [[07 - Redis and the Caching Layers]]. Two HA-specific settings belong here:

- `ARGOCD_APPLICATION_TREE_SHARD_SIZE` (default 0, maximum 1000, read in `util/cache/appstate/cache.go`): splits each application's resource tree across several Redis keys of at most that many resources, which the HA guide says reduces traffic between the controller and Redis for large applications; it suggests 100.
- The Redis HA StatefulSet must stay at three; the HA guide says it "is pre-configured with the understanding of only three total redis servers/sentinels".

### ApplicationSet controller

Built on controller-runtime, with leader election available but off: `--enable-leader-election` (`ARGOCD_APPLICATIONSET_CONTROLLER_ENABLE_LEADER_ELECTION`, `applicationsetcontroller.enable.leader.election`, default false) with lease ID `58ac56fa.applicationsets.argoproj.io`. Its Role already grants access to `coordination.k8s.io` leases. To run two replicas for faster failover, turn leader election on first, so that only one replica reconciles at a time; without it, every replica would reconcile every ApplicationSet. When it is down, ApplicationSets stop generating, updating and deleting Applications; existing Applications are unaffected.

### Notifications controller

No leader election exists in its code at v3.6.3, and the stock Deployment uses the `Recreate` strategy, which stops the old pod before starting the new one. Keep it at one replica; two would be two independent controllers acting on the same Applications. While it is down, notifications are not sent; how it tracks what it has already sent, and what that means after a gap, is covered in [[02 - Notifications Internals and Troubleshooting]].

### Dex

The HA guide is explicit: "The `argocd-dex-server` uses an in-memory database, and two or more instances may have inconsistent data." Keep one replica. While it is down, new SSO logins through Dex fail; local accounts, and OIDC configured directly against an external provider without Dex, are not involved. For SSO that must survive a Dex restart, configure Argo CD's built-in OIDC client against your identity provider directly ([[04 - SSO in Argo CD]]).

## Failure-impact table

Use it to decide what is worth paying for. "Change" means syncs, self-heal, drift detection and status.

| Lost | Workloads | Change | UI and API | Webhooks | Recovery cost |
|---|---|---|---|---|---|
| One API server replica of 2+ | Unaffected | Unaffected | Unaffected | Unaffected | None |
| All API server replicas | Unaffected | Unaffected (controller keeps running) | Down | Lost until redelivered; polling catches up | None |
| One repo server of 2+ | Unaffected | Slower | Slower | Unaffected | Re-clones on the replacement |
| All repo servers | Unaffected | Status hidden for 180 s then `ComparisonError`; syncs fail | Manifest views fail | Unaffected | Re-clones, renders |
| Controller pod (unsharded) | Unaffected | Stopped for the whole instance | Stale status | Accepted, refresh waits | Full cluster re-list, refresh of every app |
| One controller shard | Unaffected | Stopped for that shard's clusters | Stale for those apps | Accepted | Re-list of that shard |
| One Redis HA pod | Unaffected | Unaffected after failover | Brief errors | Unaffected | None |
| All Redis | Unaffected | Continues; regeneration load | Trees empty until rewritten; SSO users log in again | Cache warming fails | Re-render everything |
| ApplicationSet controller | Unaffected | Existing apps unaffected; no generation | ApplicationSet views stale | ApplicationSet webhooks lost | None |
| Notifications controller | Unaffected | Unaffected | Unaffected | n/a | Notifications for the gap may be missed |
| Dex | Unaffected | Unaffected | New Dex SSO logins fail | Unaffected | None |

## Zones, drains and upgrades

- **Zones.** In the HA manifests the API server and repo server prefer spreading across `topology.kubernetes.io/zone`, but only require spreading across hosts. Redis requires three hosts, not three zones. If zone loss is in scope, add zone spreading for Redis and make sure two Redis pods cannot share a zone, or Sentinel can lose its majority with one zone.
- **Drains.** Without PDBs, a drain can evict both API server replicas or both repo servers at once, or two Redis servers. Add PDBs with `maxUnavailable: 1` for the multi-replica components. For the single-replica controller, a PDB with `minAvailable: 1` would block every drain of its node, so most teams accept the pause and schedule drains. With sharding, a PDB with `maxUnavailable: 1` across the controller pods limits a drain to one shard at a time.
- **Upgrades.** Deployments roll one pod at a time by default; the controller StatefulSet restarts its pod (or pods, highest ordinal first), and each restart is a cold start for its shard. Upgrades can also change the Redis cache version, making every key cold, so plan for a render wave ([[02 - Upgrades and Breaking Changes]]).
- **Kubernetes API retries.** `ARGOCD_K8SCLIENT_RETRY_MAX` (default 0, no retries) and `ARGOCD_K8SCLIENT_RETRY_BASE_BACKOFF` (default 100 ms) add retries with exponential back-off, capped at 10 s, for requests to the Kubernetes API that fail with 429 or 5xx other than 501 (`docs/operator-manual/high_availability.md`, "HTTP Request Retry Strategy"). They help across managed-cluster API server failovers.

## Beyond one instance

Some availability goals cannot be met inside one instance:

- **Control-plane cluster loss.** If the cluster that runs Argo CD is lost, every component is lost with it. Recovery is a reinstall plus restore of the Kubernetes objects ([[05 - Argo CD Disaster Recovery and Backups]]), or a pre-built standby instance.
- **Standby instances.** Two active Argo CD instances managing the same Applications on the same clusters would both apply and both prune. A warm standby therefore keeps its application controller (and ApplicationSet controller) scaled to zero until failover. If two instances really must manage different applications on the same cluster, `installationID` in `argocd-cm` adds an `argocd.argoproj.io/installation-id` annotation to every managed resource so that their tracking does not collide (`docs/user-guide/resource_tracking.md`).
- **Blast radius.** One instance for everything means one controller restart touches everything. Splitting by environment or team, or keeping a hub per region, trades more control planes for smaller failures ([[03 - Hub-and-Spoke vs Instance per Cluster]]). The agent model moves reconciliation into each managed cluster ([[07 - The Argo CD Agent]]).

## Example

Ravi builds his HA overlay on top of the upstream HA install: three API servers, three repo servers, a second ApplicationSet controller with leader election, PDBs, memory headroom for the controller, and manifest compression.

```yaml
# not-validated: Kustomize kustomization (kustomize.config.k8s.io), not an Argo resource
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: argocd
resources:
  - https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.3/manifests/ha/install.yaml
  - pdbs.yaml
patches:
  - path: server.yaml
  - path: repo-server.yaml
  - path: applicationset-controller.yaml
  - path: application-controller.yaml
  - path: argocd-cmd-params-cm.yaml
  - path: argocd-cm.yaml
```

```yaml
# not-validated: server.yaml, strategic-merge patch fragment
apiVersion: apps/v1
kind: Deployment
metadata:
  name: argocd-server
spec:
  replicas: 3
  template:
    spec:
      containers:
        - name: argocd-server
          env:
            # Keeps the instance-wide concurrent-login cap at its configured value.
            - name: ARGOCD_API_SERVER_REPLICAS
              value: "3"
```

```yaml
# not-validated: repo-server.yaml, strategic-merge patch fragment
apiVersion: apps/v1
kind: Deployment
metadata:
  name: argocd-repo-server
spec:
  replicas: 3
```

```yaml
# not-validated: applicationset-controller.yaml, strategic-merge patch fragment
apiVersion: apps/v1
kind: Deployment
metadata:
  name: argocd-applicationset-controller
spec:
  replicas: 2
```

```yaml
# not-validated: application-controller.yaml, strategic-merge patch fragment
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: argocd-application-controller
spec:
  template:
    spec:
      containers:
        - name: argocd-application-controller
          resources:
            requests:
              cpu: "2"
              memory: 8Gi
            limits:
              memory: 12Gi
          env:
            # About 90 % of the limit, as the upstream HA guide suggests.
            - name: GOMEMLIMIT
              value: 11000MiB
```

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
data:
  redis.server: argocd-redis-ha-haproxy:6379
  # Required before running more than one ApplicationSet controller replica.
  applicationsetcontroller.enable.leader.election: "true"
```

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
data:
  # Hot-reloaded, but invalidates and re-lists every cluster cache: apply in a quiet period.
  resource.manifest.compression.enabled: "true"
```

```yaml
# not-validated: pdbs.yaml, several policy/v1 PodDisruptionBudgets in one file
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: argocd-server
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-server
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: argocd-repo-server
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-repo-server
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: argocd-redis-ha-server
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-redis-ha
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: argocd-redis-ha-haproxy
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-redis-ha-haproxy
```

> [!info] Built from
> `docs/operator-manual/high_availability.md` (the `argocd-server` patch with `ARGOCD_API_SERVER_REPLICAS`, "Mitigating OOMKilled Events from Memory Spikes"), `docs/operator-manual/manifest-compression.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml` (`applicationsetcontroller.enable.leader.election`), and the labels in `manifests/ha/install.yaml` at v3.6.3. The `redis.server` value repeats what the HA install already sets, because a strategic-merge patch on a ConfigMap's `data` merges keys and keeping it visible avoids surprises. Resource sizes are illustrative. The PDBs and the remote base URL are this book's additions, not upstream manifests; pinning the base to the tag avoids following `stable`.

What Ravi gets: node drains take out at most one API server, one repo server, one Redis server and one HAProxy at a time. An ApplicationSet controller failure fails over to the second replica once the lease expires. The controller still has one replica, so he schedules drains of its node and alerts on its readiness. His next step is three controller shards ([[04 - Controller Sharding and Dynamic Cluster Distribution]]).

## Under the hood

Where each HA behaviour lives (all in `argo-cd` at v3.6.3):

1. **`manifests/ha/base/kustomization.yaml`.** Builds the HA install from the base components plus `ha/base/redis-ha` and the patches in `ha/base/overlays/` (API server and repo server replicas and anti-affinity, `ARGOCD_API_SERVER_REPLICAS`, `redis.server` pointing to HAProxy). `ha/base/controller-deployment/` is the alternative overlay for dynamic cluster distribution (Alpha).
2. **`server/server.go`, `init`.** Reads `ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT` (default 50) and `ARGOCD_API_SERVER_REPLICAS` (default 1) and divides the first by the second.
3. **`util/session/state.go`, `userStateStorage`.** Revoked tokens are written to Redis and published to other replicas; the set is resynced from Redis periodically.
4. **`cmd/argocd-application-controller/commands/argocd_application_controller.go` and `controller/sharding/`.** No leader election; replicas divide clusters ([[04 - Controller Sharding and Dynamic Cluster Distribution]]).
5. **`controller/cache/cache.go`.** Cluster cache settings from the environment (`ARGOCD_CLUSTER_CACHE_LIST_SEMAPHORE` 50, `ARGOCD_CLUSTER_CACHE_LIST_PAGE_SIZE` 500, `ARGOCD_CLUSTER_CACHE_LIST_PAGE_BUFFER_SIZE` 1, batch event processing on, 100 ms interval) and from `argocd-cm` (`cacheSettings`, including the three manifest compression keys read by `GetIsManifestCompressionEnabled`, `GetManifestStorage` and `GetManifestCompression` in `util/settings/settings.go`). A change to `cacheSettings` invalidates every cluster cache.
6. **`gitops-engine/pkg/cache/resource.go`.** `SetManifestWithCodec` and `GetManifest` store and restore compressed manifests.
7. **`util/cache/appstate/cache.go`.** `treeShardSize` from `ARGOCD_APPLICATION_TREE_SHARD_SIZE`, bounded 0 to 1000.
8. **`cmd/argocd-applicationset-controller/commands/applicationset_controller.go`.** `--enable-leader-election` passed to the controller-runtime manager with `LeaderElectionID: "58ac56fa.applicationsets.argoproj.io"`.
9. **`util/http/http.go`.** `ARGOCD_K8SCLIENT_RETRY_MAX` and the retry transport for Kubernetes clients.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| HA install pods `Pending` | Fewer than three schedulable nodes for the required anti-affinity | Provide three nodes, or use the non-HA install |
| Node drain pauses all syncs and self-heal for minutes | Single controller replica, no failover | Schedule drains; shard the controller; alert on controller readiness |
| Controller `OOMKilled` right after a restart, then again | Cold-start memory spike while listing all clusters | Raise the memory limit; set `GOMEMLIMIT` to 80 to 90 % of it; enable manifest compression; shard |
| Burst of cluster re-lists after an `argocd-cm` edit | Manifest compression, resource exclusions or tracking settings changed `cacheSettings` | Make such edits in quiet periods |
| Both API server pods evicted together | No PDB | PDB with `maxUnavailable: 1` |
| Duplicate ApplicationSet work or conflicting updates | Several ApplicationSet controller replicas without leader election | `applicationsetcontroller.enable.leader.election: "true"` |
| Duplicate or racing notifications | Notifications controller scaled above one | Keep one replica |
| SSO logins fail intermittently with several Dex pods | Dex in-memory storage diverges between replicas | One Dex replica, or OIDC directly to the provider |
| Login throttling feels stricter or looser after scaling the API server | `ARGOCD_API_SERVER_REPLICAS` not updated with the replica count | Keep them equal |
| `continue parameter is too old to display a consistent list result` on cold start | Initial list slower than etcd compaction | `ARGOCD_CLUSTER_CACHE_LIST_PAGE_BUFFER_SIZE` |
| Webhook-triggered syncs missing after an API server outage | Deliveries during the outage were lost | Redeliver from the Git provider, or wait for the periodic refresh |

## Debugging

- **Which components are single points?** `kubectl -n argocd get deploy,sts -o custom-columns=NAME:.metadata.name,REPLICAS:.spec.replicas` against the table in "What the HA manifests change".
- **Is the controller cold-starting?** `argocd_cluster_cache_age_seconds` resets per cluster; `argocd_app_reconcile` latency spikes; memory climbs toward the limit. In logs, cluster cache sync messages per cluster and `Reconciliation completed` with large `time_ms` values.
- **Who holds the ApplicationSet lease?** `kubectl -n argocd get lease 58ac56fa.applicationsets.argoproj.io -o yaml` shows `holderIdentity`.
- **Redis failover.** HAProxy metrics on port 9101 and Sentinel logs; client-side `argocd_redis_request_total{failed="true"}` ([[07 - Redis and the Caching Layers]]).
- **Profiles.** `controller.profile.enabled`, `server.profile.enabled`, `reposerver.profile.enabled` and `applicationsetcontroller.profile.enabled` in `argocd-cmd-params-cm` expose `/debug/pprof` on each metrics port; the HA guide shows `go tool pprof http://localhost:8082/debug/pprof/heap` through a port-forward. Disabled by default for security reasons.
- **Readiness.** The controller's readiness probe is `GET /healthz` on 8082 every 10 seconds; under dynamic distribution it also writes the shard heartbeat, so probe failures there can mean ConfigMap problems.

## When to use which HA measure

| Goal | Measure | Trade-off |
|---|---|---|
| UI, API and webhooks survive a node loss | HA install (2+ API servers) or more replicas, plus PDBs | Three nodes minimum |
| Manifest generation survives a node loss | 2+ repo servers, PDB | Clones and Git traffic per replica |
| Cache survives a node loss | Redis HA (3 servers, Sentinel, HAProxy) | More pods; Redis loss still only costs regeneration |
| Smaller reconciliation pause on controller loss | Sharding | No failover; operational care with replica counts |
| Fewer controller restarts | Memory headroom, `GOMEMLIMIT`, manifest compression | CPU for compression and garbage collection |
| ApplicationSet controller failover | Leader election plus a second replica | Lease timing on failover |
| Survive loss of the control-plane cluster | Backups and a standby instance with controllers at zero | A second environment to keep current |
| Smaller failure domains | Several instances, or the agent model | More control planes to operate |

## Sources

- `argo-cd` `docs/operator-manual/high_availability.md` at v3.6.3 (introduction, "Scaling Up", "argocd-server", "argocd-dex-server, argocd-redis", "HTTP Request Retry Strategy", "CPU/Memory Profiling", "Mitigating OOMKilled Events from Memory Spikes")
- `argo-cd` `docs/operator-manual/manifest-compression.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3
- `argo-cd` `docs/user-guide/resource_tracking.md` ("Installation ID") at v3.6.3
- `argo-cd` `manifests/ha/install.yaml`, `manifests/ha/base/kustomization.yaml`, `manifests/ha/base/overlays/`, `manifests/ha/base/controller-deployment/`, `manifests/install.yaml`, `manifests/ha/install-with-hydrator.yaml`, `manifests/base/applicationset-controller/argocd-applicationset-controller-role.yaml` at v3.6.3
- `argo-cd` `server/server.go`, `init`, at v3.6.3
- `argo-cd` `util/session/state.go`, `userStateStorage`, at v3.6.3
- `argo-cd` `controller/cache/cache.go` (cluster cache environment settings, `cacheSettings`) at v3.6.3
- `argo-cd` `util/settings/settings.go`, `GetIsManifestCompressionEnabled`, `GetManifestStorage`, `GetManifestCompression`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/cache/resource.go`, `SetManifestWithCodec`, `GetManifest`, at v3.6.3
- `argo-cd` `util/cache/appstate/cache.go`, `treeShardSize`, at v3.6.3
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, `--enable-leader-election`, at v3.6.3
- `argo-cd` `util/http/http.go`, `EnvRetryMax`, at v3.6.3

## Key takeaways

- Argo CD being down never stops running workloads. It stops change: syncs, self-heal, drift detection, status, UI, API and webhooks.
- All durable state is in etcd. Redis, the cluster cache and clones are rebuilt on restart, so the cost of a failure is rebuild work, not data loss.
- The HA install makes the API server (2), the repo server (2) and Redis (3 plus Sentinel and HAProxy) redundant. It leaves the application controller, ApplicationSet controller, notifications and Dex at one replica, and ships no PDBs.
- The application controller has no failover. Sharding shrinks the pause, and memory headroom, `GOMEMLIMIT` and manifest compression reduce restarts.
- Keep `ARGOCD_API_SERVER_REPLICAS` equal to the API server replicas. Enable ApplicationSet leader election before adding a replica. Keep notifications and Dex single.
- Changing manifest compression or other cluster-cache settings re-lists every cluster: treat it as a planned cold start.
- Control-plane cluster loss and blast radius need answers beyond one instance: backups, standby instances with controllers at zero, several instances or the agent model.

## Common misconceptions

- **"If Argo CD goes down, my applications go down."** Workloads run on Kubernetes. Argo CD's absence only stops changes and drift correction.
- **"The HA install makes every component redundant."** It leaves the application controller, ApplicationSet controller, notifications and Dex at one replica.
- **"Two controller replicas mean failover."** Replicas shard clusters. A dead shard waits for its pod.
- **"Redis HA protects important data."** Redis holds only caches. Its HA avoids regeneration storms and brief errors, not data loss.
- **"Scale everything to three."** Dex and the notifications controller must stay at one, and the ApplicationSet controller needs leader election first.
- **"Manifest compression is a free memory win."** It costs CPU on every read, and turning it on or off re-lists every cluster.

## Self-check questions

1. Which state would you lose if every Argo CD pod and Redis were deleted at once, and what would it cost to rebuild?
2. The HA install is applied to a two-node cluster. What happens and why?
3. What exactly stops, and what keeps working, while the only application controller pod restarts?
4. Why must `ARGOCD_API_SERVER_REPLICAS` match the API server replica count?
5. What must you do before running two ApplicationSet controller replicas, and why?
6. Why is a PDB with `minAvailable: 1` on a single-replica controller usually a bad idea?
7. You enable `resource.manifest.compression.enabled`. What happens immediately, and what changes in steady state?
8. Why should a standby Argo CD instance keep its application controller scaled to zero?

> [!success]- Answers
> 1. Nothing that defines what should be deployed: Applications, projects, settings and credentials are in etcd. Lost are Redis caches (manifests, refs, trees, cluster info, OIDC tokens and the other keys listed in [[07 - Redis and the Caching Layers]]), the controller's cluster caches and the repo servers' clones. Rebuilding means re-listing every cluster, re-cloning repositories and re-rendering manifests; SSO users log in again.
> 2. The three Redis HA servers have a required anti-affinity on hostname, so only two can be scheduled and the third stays `Pending`. The API server and repo server pairs fit on two nodes. The guide states that at least three nodes are required.
> 3. Stopped: status refresh, drift detection, auto-sync, self-heal, sync and delete operations, hydration. Working: the workloads themselves, the UI and API (showing stale status), webhooks (refresh requests wait), manifest generation on request from the API server. When the pod is back, it re-lists clusters and resumes operations from `status.operationState`.
> 4. `init` in `server/server.go` divides `ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT` (default 50) by it, so the per-replica cap times the replicas equals the configured instance-wide cap. A stale value makes the effective cap too high or too low.
> 5. Enable leader election (`applicationsetcontroller.enable.leader.election: "true"`). Without it, every replica reconciles every ApplicationSet and they compete over the same Applications. With it, one replica holds the lease and the other waits.
> 6. With one replica, the PDB allows zero voluntary evictions, so every drain of that node blocks until someone intervenes. Accept the pause and schedule drains, or shard and use `maxUnavailable: 1`.
> 7. Immediately: the setting is part of the cluster cache settings, so every replica invalidates and re-lists every cluster cache (a cold start without a restart). In steady state, cached manifests are stored compressed (json or msgpack, `gzip-bestspeed` by default), which lowers memory and adds CPU on each read.
> 8. Two active controllers for the same Applications on the same clusters would both apply and prune and keep overwriting each other's status. A standby must only take over after the primary is stopped.

## Exercises

1. Fill in the failure-impact table for your own installation, including which components you run with more than one replica. Mark every cell where your current setup differs from the HA install.
2. Read `manifests/ha/install.yaml` and list every `affinity` block with its type (required or preferred) and topology key. Decide which ones you would change for a three-zone cluster and why.
3. Design the PDBs and drain procedure for an instance with three controller shards, three API servers, three repo servers and Redis HA, such that a node drain never pauses more than one shard.
4. Read `Resource.SetManifestWithCodec` and `GetManifest` in `gitops-engine/pkg/cache/resource.go`. Estimate when compression costs more CPU than it saves memory in your fleet: think about how often manifests are read during diffing.
5. Write a runbook for "control-plane cluster lost": what to restore, in what order, what to scale, and how you avoid two instances acting on the same Applications.

## What changed in your mental model?

Before: HA means running several replicas of everything. After: Argo CD's availability is about how long change is unavailable and how expensive a restart is. Durable state is all in etcd. The stateless parts (API server, repo server) scale and fail over freely. Redis is a cache whose HA only prevents regeneration storms. Some controllers must be single or leader-elected. The application controller has no failover at all, so the levers are a smaller blast radius through sharding, fewer restarts through memory headroom, and faster cold starts.

## Can you explain this to a teammate?

A teammate says "we installed the HA manifests, so Argo CD is fully redundant now". In two minutes, explain which components the HA install leaves at one replica, what a drain of the controller's node does to the fleet, and the two changes you would make next.

## Red-team this design

> For "maximum availability", a team deploys the HA install on a three-node, single-zone cluster, then scales every Deployment to 3 replicas: API server (keeping `ARGOCD_API_SERVER_REPLICAS: '2'`), repo server, Dex, notifications controller and ApplicationSet controller (leader election not enabled). The controller StatefulSet stays at 1 with no memory limit. They add PDBs with `minAvailable: 3` for every component "so nothing is ever evicted". They enable manifest compression during peak hours to save memory. A second Argo CD instance in another region runs fully active against the same clusters as a hot standby.

What can go wrong?

> [!success]- Discussion
> - **Three Dex replicas:** in-memory storage diverges between them, so SSO logins fail intermittently.
> - **Three notifications controllers:** no leader election, so three controllers act on the same Applications, with duplicate or racing notifications.
> - **Three ApplicationSet controllers without leader election:** all reconcile every ApplicationSet and fight over the generated Applications.
> - **Stale `ARGOCD_API_SERVER_REPLICAS`:** the per-replica login cap is computed for two replicas, so the instance-wide cap is 50 % higher than intended.
> - **PDBs with `minAvailable: 3`:** with exactly three replicas, no voluntary eviction is ever allowed, so node drains and cluster upgrades block on every node.
> - **Controller still single, no memory limit:** the biggest pause risk is untouched, and a cold-start spike can push the node into memory pressure and evict other pods.
> - **Manifest compression at peak:** turning it on invalidates and re-lists every cluster cache at the busiest time, a self-inflicted cold start.
> - **Active-active instances on the same clusters:** both apply and prune the same Applications and overwrite each other's work. A standby must keep its controllers at zero.
> - **Single zone:** zone loss takes everything regardless of replica counts.
> - **Better design:** Dex and notifications at one; ApplicationSet controller at two only with leader election; API server replicas matching the env var; PDBs with `maxUnavailable: 1`; controller memory limit plus `GOMEMLIMIT`, sharding, readiness alerts; compression enabled in a quiet window; zone spreading; a standby instance with controllers at zero and a tested failover runbook.

## Common interview and system-design question

*"Design a highly available Argo CD for a company with 50 clusters and 3,000 applications."* A strong answer starts with what fails when Argo CD fails (change, not workloads) and where state lives (etcd; Redis is disposable). It then goes component by component: API and repo servers scaled with PDBs and zone spreading; Redis HA; ApplicationSet controller with leader election; notifications and Dex single; the application controller sharded, with memory headroom and readiness alerts, because it has no failover. Strong candidates quantify the pause on controller loss, mention cold-start memory and manifest compression, plan backups and a standby instance with controllers at zero, and discuss when to split into several instances or use the agent model to shrink the blast radius.

## What to build next

Do exercise 1 for your installation and turn the gaps into tickets: PDBs, controller memory limits and `GOMEMLIMIT`, readiness alerts, and a controller sharding plan. Then read [[07 - The Argo CD Agent]], which takes a different route to availability and scale by moving reconciliation into each managed cluster.

**Next:** [[07 - The Argo CD Agent]]
