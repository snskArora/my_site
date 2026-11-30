#argocd #operations #scaling #troubleshooting

# Performance tuning

> [!abstract] What you will learn
> - A method for tuning Argo CD: measure, find which of five resources is the bottleneck, change one lever, and measure again.
> - The full set of performance settings at v3.6.3 per component, with defaults taken from code and the configuration key, flag and environment variable that carry each one.
> - How the controller's worker pools, its kubectl semaphore and its Kubernetes client limits (QPS, burst, connection pool, timeouts) interact, and why raising one moves the bottleneck to the next.
> - How reconciliation timing, jitter, webhooks and the work-queue rate limiter shape load over time.
> - Which settings protect memory (`GOMEMLIMIT`, compression, tree sharding, cache filters) and which trade memory for speed.
> - Which docs defaults disagree with the code, and the tuning mistakes that make an instance slower.

## The problem

An Argo CD instance that worked for 50 applications starts to lag at 1,000: the UI shows stale status, syncs wait to start, the repo server is OOM-killed after a merge to the monorepo, and somebody proposes "double every number". Argo CD has dozens of knobs spread across flags, environment variables and two ConfigMaps, and most of them only move load from one place to another. Raising the controller's status workers sends more concurrent requests to a repo server that was already the bottleneck; raising the Kubernetes client QPS makes a slow API server slower.

The deep explanation of each mechanism lives in the component chapters: [[05 - The Application Controller]] (queues and workers), [[06 - The Cluster Cache]] (watches and memory), [[04 - The Repo Server]] and [[05 - Manifest Generation at Scale]] (rendering), [[07 - Redis and the Caching Layers]], [[04 - Controller Sharding and Dynamic Cluster Distribution]] and [[06 - Argo CD High Availability]]. This chapter is the map across them: how to find the bottleneck, and the complete table of levers with code defaults.

## The five bottlenecks

```mermaid
flowchart LR
    G["Git server and registries"] -->|"ls-remote, fetch"| R["Repo server: renders"]
    R -->|"manifests"| C["Controller: workers, diff, cache"]
    K["Kubernetes API servers"] -->|"watch, list"| C
    C -->|"apply, patch status"| K
    C <-->|"trees, diffs, manifests"| X["Redis"]
    R <--> X
    S["API server"] --> X
    S --> K
```

Every reconciliation touches the same five resources: the Git server, the repo server's CPU and memory, the controller's CPU, memory and worker pools, the Kubernetes API servers (the control-plane cluster for Applications and each managed cluster), and Redis. Tuning starts by deciding which one is saturated.

| Symptom | Likely bottleneck | Confirm with | First levers |
|---|---|---|---|
| Status lags for all apps, `argocd_app_reconcile` long tail, `compare_app_state_ms` dominates `Reconciliation completed` | Repo server | `argocd_repo_pending_request_total`, `argocd_repo_parallelism_wait_duration_seconds`, `Trace` lines for `exec helm` | [[05 - Manifest Generation at Scale]]; repo-server replicas; parallelism limit |
| Status lags but repo server is idle | Controller status workers | Queue depth (see the warning in [[05 - The Application Controller]]), CPU, `time_ms` spread | `controller.status.processors`; sharding |
| Syncs wait to start, sync phases slow | Operation workers or kubectl semaphore | `argocd_kubectl_exec_pending`, `controller.Operation` spans | `controller.operation.processors`, `controller.kubectl.parallelism.limit` |
| Slow applies and lists on one busy cluster | Kubernetes client QPS and burst | klog output with `--gloglevel` raised, `argocd_app_k8s_request_total` | `controller.k8s.client.qps` and `burst` |
| Many fallback `GET`s per reconcile | Non-preferred API versions in Git | `argocd_app_k8s_request_total` by app | Preferred versions in Git |
| Controller OOM-killed, high memory | Cluster cache size or cold start | `argocd_cluster_api_resource_objects`, heap profile | Cache filters, compression, `GOMEMLIMIT`, sharding |
| Git rate limiting, `failed to list refs` | Git server | `argocd_git_request_total`, `argocd_git_lsremote_fail_total` | Webhooks, longer `timeout.reconciliation`, `ARGOCD_GIT_ATTEMPTS_COUNT` |
| Slow UI trees, high Redis traffic | Redis and tree size | `argocd_redis_request_duration` | `ARGOCD_APPLICATION_TREE_SHARD_SIZE`, Redis sizing |

The metrics are listed in [[03 - Argo CD Metrics and Alerting]]; the per-app timing fields and traces in [[04 - Logs, Tracing and Observability]].

## Controller levers

### Worker pools and the kubectl semaphore

| Setting | `argocd-cmd-params-cm` key / env | Default (code) | Effect |
|---|---|---|---|
| `--status-processors` | `controller.status.processors` / `ARGOCD_APPLICATION_CONTROLLER_STATUS_PROCESSORS` | 20 | Concurrent refresh passes (repo-server calls, diffs, status patches) |
| `--operation-processors` | `controller.operation.processors` / `..._OPERATION_PROCESSORS` | 10 | Concurrent sync and deletion operations |
| `--hydration-processors` | `controller.hydration.processors` | 5 (minimum 1) | Source hydrator workers; only with the hydrator (Beta) on |
| `--kubectl-parallelism-limit` | `controller.kubectl.parallelism.limit` / `..._KUBECTL_PARALLELISM_LIMIT` | 20; below 1 means unlimited | Weighted semaphore taken in `onKubectlRun` for every apply, delete or server-side diff dry run, across all workers |
| `--repo-server-timeout-seconds` | `controller.repo.server.timeout.seconds` | 60 | Deadline for each repo-server call; a slow render holds a status worker this long |
| `--sync-timeout` | `controller.sync.timeout.seconds` | 0, no timeout | Terminates runaway operations, freeing operation workers |
| `ARGOCD_SYNC_WAVE_DELAY` | `controller.sync.wave.delay.seconds` | 2 s | Pause between waves; multiplied by the number of waves in every sync |

The HA guide's data point is the only official sizing figure: "For 1000 applications, we use 50 for `--status-processors` and 25 for `--operation-processors`". Treat it as a starting point, not a rule. Raising status processors only helps while the repo server and the Kubernetes API keep up; raising operation processors without raising the kubectl limit just makes more workers wait on the semaphore (`argocd_kubectl_exec_pending` rises).

### Reconciliation timing and rate limiting

| Setting | Where | Default (code) | Effect |
|---|---|---|---|
| `timeout.reconciliation` | `argocd-cm` (`ARGOCD_RECONCILIATION_TIMEOUT`) | 120 s; 0 disables periodic refresh | Informer resync period and comparison expiry; also the repo server's refs-cache TTL |
| `timeout.reconciliation.jitter` | `argocd-cm` (`ARGOCD_RECONCILIATION_JITTER`) | 60 s | Random delay spreading the resync burst |
| `timeout.hard.reconciliation` | `argocd-cm` | 0, off | Periodic cache-bypassing renders; expensive |
| `controller.repo.error.grace.period.seconds` | `argocd-cmd-params-cm` | 180 s | Hides transient repo errors |
| Self-heal back-off | `controller.self.heal.backoff.timeout.seconds`, `.factor`, `.cap.seconds` | 2 s, 3, 300 s | Limits how hard self-heal hammers a resource that keeps drifting |
| `WORKQUEUE_BUCKET_SIZE`, `WORKQUEUE_BUCKET_QPS` | Env (flags `--wq-bucket-size`, `--wq-bucket-qps`) | 500, `MaxFloat64` (off) | Global token bucket for all controller queues |
| `WORKQUEUE_BASE_DELAY_NS`, `WORKQUEUE_MAX_DELAY_NS`, `WORKQUEUE_BACKOFF_FACTOR`, `WORKQUEUE_FAILURE_COOLDOWN_NS` | Env | 1 ms, 1 s, 1.5, 0 (per-item back-off off) | Per-item exponential back-off for apps that requeue constantly |

How resync, jitter and expiry combine into a real cadence of 120 to 300 s per app is derived in [[05 - The Application Controller]]; webhooks and their own jitter (`webhook.refresh.jitter`, `webhook.refresh.jitter.threshold`, `server.webhook.refresh.workers` default 20, `server.webhook.parallelism.limit` default 50) are in [[12 - Reconciliation Timing and Webhooks]].

> [!warning] The HA guide's work-queue defaults are out of date
> `docs/operator-manual/high_availability.md` ("Per item rate limits") gives `WORKQUEUE_BASE_DELAY_NS` "Defaults to 1000 (=1μs)" and `WORKQUEUE_MAX_DELAY_NS` "Defaults to 3 * 10^9 (=3s)". The flags in `cmd/argocd-application-controller/commands/argocd_application_controller.go` default to `time.Millisecond` (1 ms) and `time.Second` (1 s), and their help text says so. The code wins.

### Kubernetes client

Every REST config Argo CD builds for the control-plane cluster and for each managed cluster goes through `SetK8SConfigDefaults` in `pkg/apis/application/v1alpha1/types.go`, with values from `cluster_constants.go`, read once at process start:

| Env variable | `argocd-cmd-params-cm` key (controller) | Default (code) | Effect |
|---|---|---|---|
| `ARGOCD_K8S_CLIENT_QPS` | `controller.k8s.client.qps` | 50 | client-go's client-side rate limit per REST config |
| `ARGOCD_K8S_CLIENT_BURST` | `controller.k8s.client.burst` | twice the QPS (100) | Short bursts above the QPS |
| `ARGOCD_K8S_CLIENT_MAX_IDLE_CONNECTIONS` | `controller.k8s.client.max.idle.connections` | 500 | Used for `MaxIdleConns`, `MaxIdleConnsPerHost` **and** `MaxConnsPerHost` of the transport |
| `ARGOCD_K8S_TCP_TIMEOUT` | `controller.k8s.tcp.timeout` | 30 s | Dial timeout |
| `ARGOCD_K8S_TCP_KEEPALIVE` | `controller.k8s.tcp.keepalive` | 30 s | TCP keep-alive interval |
| `ARGOCD_K8S_TLS_HANDSHAKE_TIMEOUT` | `controller.k8s.tls.handshake.timeout` | 10 s | TLS handshake timeout |
| `ARGOCD_K8S_TCP_IDLE_TIMEOUT` | `controller.k8s.tcp.idle.timeout` | 5 min | Idle connection lifetime |
| `ARGOCD_K8S_SERVER_SIDE_TIMEOUT` | none in the stock ConfigMap | 0, none | Adds a server-side `timeout` to each request |
| `ARGOCD_K8SCLIENT_RETRY_MAX`, `ARGOCD_K8SCLIENT_RETRY_BASE_BACKOFF` | `controller.k8sclient.retry.max`, `.base.backoff` | 0 (no retries), 100 ms | Retries with exponential back-off, capped at 10 s per the HA guide |

The same keys exist with the `server.` and `applicationsetcontroller.` prefixes for those components. QPS applies per REST config, so a controller managing 30 clusters may send up to 30 × 50 requests per second in total, but only 50 per second (bursting to 100) to any one cluster. Raise it for a busy single cluster whose API server has headroom; raising it to cure slowness caused by an overloaded API server makes that server slower.

### Cluster cache and memory

The cluster cache's own environment variables (`ARGOCD_CLUSTER_CACHE_LIST_SEMAPHORE` 50, `..._LIST_PAGE_SIZE` 500, `..._LIST_PAGE_BUFFER_SIZE` 1, `..._WATCH_RESYNC_DURATION` 10 min, `..._RESYNC_DURATION` 12 h, batch processing on with a 100 ms interval) and its filters (`resource.exclusions`, `resource.inclusions`, `resource.selectors`, `resource.respectRBAC`, manifest compression) are covered with their trade-offs in [[06 - The Cluster Cache]]. For memory in general:

- **`GOMEMLIMIT`** at 80 to 90 % of the container memory limit, as the HA guide recommends ("Mitigating OOMKilled Events from Memory Spikes"), makes the Go garbage collector work harder before the kernel kills the pod. It mitigates spikes (controller cold start, expensive API server requests); it does not shrink the working set.
- **Fewer objects** beat more memory: exclusions and selectors for high-churn objects you do not manage.
- **`controller.resource.health.persist`** (default `false`) keeps per-resource health out of the `Application` object, saving status patches; turning it on increases writes.
- **`ARGOCD_APPLICATION_TREE_SHARD_SIZE`** (default 0, maximum 1000, `util/cache/appstate/cache.go`) splits large resource trees across Redis keys; the HA guide calls 100 "reasonable". It reduces controller-to-Redis traffic for apps with very large trees.
- **`ARGO_CD_UPDATE_CLUSTER_INFO_TIMEOUT`** (default and minimum 10 s, maximum 1 min) sets how often cluster info is refreshed and how long each refresh may take.
- **Sharding** spreads clusters, and therefore cache memory, across replicas; it does not help a single huge cluster ([[04 - Controller Sharding and Dynamic Cluster Distribution]]).
- **Diff cost:** server-side diff (`controller.diff.server.side` or the per-app `ServerSideDiff=true` compare option) runs a server-side apply dry run per resource when the diff cache cannot answer, which costs API calls and kubectl-semaphore slots ([[02 - How Diffing Works]]).

## Repo server levers

The repo server's levers, with the load model behind them, are in [[05 - Manifest Generation at Scale]]. The defaults from code, for lookup:

| Setting | Key / env | Default (code) |
|---|---|---|
| `--parallelismlimit` | `reposerver.parallelism.limit` / `ARGOCD_REPO_SERVER_PARALLELISM_LIMIT` | 0, unlimited (the example value `"1"` in `argocd-cmd-params-cm.yaml` is not the default) |
| `--repo-cache-expiration` | `reposerver.repo.cache.expiration` | 24 h |
| Exec timeout and kill grace | `ARGOCD_EXEC_TIMEOUT`, `ARGOCD_EXEC_FATAL_TIMEOUT` (`util/exec/exec.go`) | 90 s, 10 s |
| Git request timeout | `reposerver.git.request.timeout` / `ARGOCD_GIT_REQUEST_TIMEOUT` | 15 s |
| Git attempts | `ARGOCD_GIT_ATTEMPTS_COUNT` (`util/git/client.go`) | 1, no retry; an unparsable value panics at startup |
| `ls-remote` parallelism | `reposerver.git.lsremote.parallelism.limit` / `ARGOCD_GIT_LS_REMOTE_PARALLELISM_LIMIT` | 0, unlimited |
| gRPC message size | `reposerver.grpc.max.size` / `ARGOCD_GRPC_MAX_SIZE_MB` | 100 MB for the repo server and its clients |
| Directory manifest size | `reposerver.max.combined.directory.manifests.size` | Example `10M` in the stock ConfigMap; the docs warn in-memory size can reach 300 times the file size |

Lock contention from Kustomize overrides, `manifest-generate-paths`, fully qualified `targetRevision` values and CMP discovery copies are the structural fixes; see [[04 - The Repo Server]].

## API server, ApplicationSet and notifications levers

| Component | Setting | Default (code) | Notes |
|---|---|---|---|
| API server | Replicas plus `ARGOCD_API_SERVER_REPLICAS` | 1 | The variable divides the login concurrency limit across replicas ([[06 - Argo CD High Availability]]) |
| API server | `ARGOCD_GRPC_MAX_SIZE_MB` | 200 MB (`pkg/apiclient/apiclient.go`) | Large app lists for 3,000+ applications may need more; note the repo-server client default is 100 MB |
| API server | `server.glob.cache.size` / `--glob-cache-size` | 10,000 | Compiled RBAC glob patterns cached |
| API server | `server.webhook.parallelism.limit`, `server.webhook.refresh.workers` | 50, 20 | Webhook intake and refresh fan-out |
| API server | `ARGOCD_WEBHOOK_MANIFEST_CACHE_WARM_DISABLED`, or `webhookManifestCacheWarmDisabled` per repository | off | Skip cache warming for unaffected apps on every webhook (large plain-YAML monorepos) |
| ApplicationSet | `applicationsetcontroller.concurrent.reconciliations.max` | 10 | ApplicationSets reconciled in parallel |
| ApplicationSet | `--concurrent-application-updates` / `ARGOCD_APPLICATIONSET_CONTROLLER_CONCURRENT_APPLICATION_UPDATES` | 1 (maximum 200) | Application writes per ApplicationSet reconcile |
| ApplicationSet | `applicationsetcontroller.requeue.after` | 3 min (per the stock ConfigMap docs) | Polling cadence of generators |
| ApplicationSet | `applicationsetcontroller.wq.*` | Bucket off; per-item max delay 16m40s when enabled | Back-pressure on failing SCM generators |
| Notifications | `notificationscontroller.processors.count` | 1 | Parallel notification processing |

## Example

Ravi's instance: 1,400 Applications in two monorepos, 25 clusters, one of them (`prod`) with 60,000 objects. Symptoms: status lags 5 to 10 minutes after merges, syncs on `prod` show client-side throttling, the controller was OOM-killed twice after restarts. The measurements: repo-server pending requests spike after every merge, `argocd_kubectl_exec_pending` is often above zero, `compare_app_state_ms` dominates.

He changes one group at a time, measuring between steps: webhooks plus `manifest-generate-paths` first (fewer renders), then repo-server replicas and a parallelism limit, then controller workers, then the `prod` client limits, then memory.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cmd-params-cm
    app.kubernetes.io/part-of: argocd
data:
  reposerver.parallelism.limit: "8"
  controller.status.processors: "50"
  controller.operation.processors: "25"
  controller.kubectl.parallelism.limit: "40"
  controller.repo.server.timeout.seconds: "120"
  controller.k8s.client.qps: "100"
  controller.k8s.client.burst: "200"
  controller.sync.timeout.seconds: "1800"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  timeout.reconciliation: 600s
  timeout.reconciliation.jitter: 120s
  webhook.refresh.jitter: 30s
  resource.manifest.compression.enabled: "true"
```

```yaml
# not-validated: strategic merge patch fragment for the stock controller StatefulSet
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
            limits:
              memory: 12Gi
          env:
            - name: GOMEMLIMIT
              value: "10800MiB"
            - name: ARGOCD_APPLICATION_TREE_SHARD_SIZE
              value: "100"
```

> [!info] Built from
> `docs/operator-manual/high_availability.md` (processor sizing, `GOMEMLIMIT`, tree shard size, webhook jitter), `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/manifest-compression.md`, and the flag and environment defaults in `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `pkg/apis/application/v1alpha1/cluster_constants.go` and `util/cache/appstate/cache.go` at v3.6.3. The numbers are illustrative for this scenario. `argocd-cmd-params-cm` changes need a rollout of the controller and repo server; the `argocd-cm` reconciliation timeouts are read at controller startup, and the compression setting invalidates every cluster cache when picked up, so it goes in during a quiet window.

The QPS raise applies to every cluster's client, not only `prod`; Ravi accepts that because the other clusters' API servers have headroom. The 120 s repo-server timeout is paired with more repo-server capacity, otherwise slow renders would simply hold status workers for longer.

## Under the hood

Where each lever is read, in the order a controller starts, all in `argo-cd` at v3.6.3:

1. **Package initialisation.** `pkg/apis/application/v1alpha1/cluster_constants.go` reads the `ARGOCD_K8S_*` variables into package variables; `controller/cache/cache.go` `init` reads the cluster cache variables; `util/exec/exec.go` `initTimeout` reads the exec timeouts; `util/git/client.go` `init` reads `ARGOCD_GIT_ATTEMPTS_COUNT`; `util/cache/appstate/cache.go` reads the tree shard size. None of these change without a restart.
2. **`NewCommand`** in `cmd/argocd-application-controller/commands/argocd_application_controller.go`: worker counts, timeouts, kubectl limit, self-heal back-off and the `ratelimiter.AppControllerRateLimiterConfig` from `WORKQUEUE_*`; `v1alpha1.SetK8SConfigDefaults(config)` on the control-plane client; `apiclient.NewRepoServerClientset` with the repo-server timeout; the Redis cache wrapped in a two-level client with a 10-minute in-memory layer.
3. **`NewApplicationController`** (`controller/appcontroller.go`): creates the queues with `ratelimiter.NewCustomAppControllerRateLimiter`, `kubectlSemaphore = semaphore.NewWeighted(kubectlParallelismLimit)` when the limit is above zero, and registers `onKubectlRun` with the kubectl wrapper and the app state manager (also used by the server-side diff dry-run applier in `controller/sync.go`).
4. **`Run`** starts `statusProcessors` refresh workers, `operationProcessors` operation workers and the hydration workers.
5. **Per managed cluster**, the cluster cache and the sync path build REST configs from cluster Secrets through the same `SetK8SConfigDefaults` path (`Cluster.RESTConfig`), so each cluster gets its own QPS bucket and connection pool.
6. **Per sync wave**, `controller/sync.go` reads `ARGOCD_SYNC_WAVE_DELAY` (default 2 s) before moving to the next wave.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Raised status processors, status lag got worse | Repo server was the bottleneck; more concurrent renders made each slower or OOM-killed it | Fix rendering first (cache hits, replicas, parallelism limit), then add workers |
| Many workers busy, `argocd_kubectl_exec_pending` high | kubectl semaphore smaller than the work offered | Raise `controller.kubectl.parallelism.limit` if clusters can take it |
| `Context deadline exceeded` comparison errors | Render slower than the 60 s repo-server timeout | Speed up renders; raise the timeout together with repo-server capacity |
| Throttling on one big cluster | 50 QPS per REST config | Raise `controller.k8s.client.qps` and `burst` within the API server's capacity |
| Load spikes every two minutes | Resync with short timeout and small jitter | Longer `timeout.reconciliation`, larger jitter, webhooks |
| Repo server pegged after setting `timeout.hard.reconciliation` | Every expiry bypasses the manifest cache | Turn it off; pin remote bases and chart versions |
| Controller OOM-killed after restarts | Cold-start listing of all clusters | Memory headroom, `GOMEMLIMIT`, filters, compression, sharding |
| Garbage-collection CPU spikes after setting `GOMEMLIMIT` | Limit at or below the real working set | Raise the memory limit; keep `GOMEMLIMIT` at 80 to 90 % of it |
| Repo server crash-loops with a panic about `ARGOCD_GIT_ATTEMPTS_COUNT` | Non-numeric value | Use an integer |
| Every sync takes much longer than its applies | Many waves times the 2 s wave delay, plus health waits | Fewer waves; lower `controller.sync.wave.delay.seconds` if other controllers do not need the pause |
| Tuning seems to have no effect | `argocd-cmd-params-cm` or `argocd-cm` timeouts changed without a restart | Roll out the component ([[09 - Configuration Surfaces]]) |
| Per-item rate limiter "does nothing" | `WORKQUEUE_FAILURE_COOLDOWN_NS` is 0, which disables exponential back-off | Set a cooldown, for example 10 s, if you want back-off |

## Debugging

- **Where the time goes per app:** controller `Reconciliation completed` fields (`compare_app_state_ms` versus `persist_app_status_ms` and others), and `GetRepoObjs stats` for the repo-server share ([[05 - The Application Controller]]).
- **Where the time goes per render:** repo-server `Trace` lines for `exec helm`, `exec kustomize`, `exec git`, and `argocd_repo_parallelism_wait_duration_seconds` for time queued behind the limit.
- **Kubernetes client:** `argocd_app_k8s_request_total` per app; client-go's own throttling messages go through klog, whose verbosity the controller's `--gloglevel` sets (default 0), so raise it while investigating ([[04 - Logs, Tracing and Observability]]).
- **Sync throughput:** `argocd_kubectl_exec_total`, `argocd_kubectl_exec_pending`, and `controller.Operation` traces with `sync.apply` spans.
- **Memory:** `argocd_cluster_api_resource_objects` per cluster, the 10-minute `Alloc=` log lines, and `go tool pprof` on `/debug/pprof/heap` with the profiler enabled.
- **Before and after:** keep a dashboard of `argocd_app_reconcile` percentiles, repo-server pending requests, Git request rate and controller memory, and change one lever group at a time.

## When to use which lever

| Bottleneck | Lever | Trade-off |
|---|---|---|
| Too many renders | Webhooks plus longer polling, `manifest-generate-paths` | Stale state if webhooks fail; wrong paths mean stale manifests |
| Renders too slow or OOM | Repo-server replicas, parallelism limit, memory | More pods and clones; requests queue under the limit |
| Status workers saturated | `controller.status.processors` | More load on repo server, Redis, API |
| Syncs waiting | `controller.operation.processors` with `controller.kubectl.parallelism.limit` | More concurrent writes to clusters |
| One busy cluster throttled | `controller.k8s.client.qps`, `burst` | Applies to every cluster's client |
| Controller memory | Filters, compression, `GOMEMLIMIT`, sharding | Invisible objects, CPU, replicas |
| Load bursts | Jitter (resync and webhook), work-queue bucket | Less predictable latency |
| Runaway or looping apps | Self-heal back-off, per-item work-queue back-off, `controller.sync.timeout.seconds` | Slower recovery for legitimate retries |
| Large trees and UI traffic | `ARGOCD_APPLICATION_TREE_SHARD_SIZE`, Redis sizing | More keys |
| Beyond one instance | Sharding, several instances, the agent | Operational complexity ([[03 - Hub-and-Spoke vs Instance per Cluster]]) |

## Sources

- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `NewCommand`, flag defaults (processors, timeouts, kubectl limit, self-heal back-off, `wq-*`), at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `NewApplicationController`, `onKubectlRun`, `Run`; `controller/sync.go` (`ARGOCD_SYNC_WAVE_DELAY`, server-side diff applier); `controller/clusterinfoupdater.go`; `controller/cache/cache.go`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/cluster_constants.go` and `types.go`, `SetK8SConfigDefaults`, at v3.6.3
- `argo-cd` `util/http/http.go` (`ARGOCD_K8SCLIENT_RETRY_MAX`), `util/cache/appstate/cache.go` (`ARGOCD_APPLICATION_TREE_SHARD_SIZE`), `util/cache/cache.go` (Redis compression), at v3.6.3
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go` (`--parallelismlimit`), `util/exec/exec.go`, `util/git/client.go`, `reposerver/metrics/githandlers.go`, `reposerver/apiclient/clientset.go`, at v3.6.3
- `argo-cd` `cmd/argocd-server/commands/argocd_server.go`, `pkg/apiclient/apiclient.go`, `util/glob/glob.go`, at v3.6.3
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, `cmd/argocd-notification/commands/argocd_notification.go`, at v3.6.3
- `argo-cd` `controller/metrics/metrics.go`, `reposerver/metrics/metrics.go`, at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/manifest-compression.md`, at v3.6.3
- Go runtime documentation, `GOMEMLIMIT`: https://pkg.go.dev/runtime#hdr-Environment_Variables (read 2026-11-30)

## Key takeaways

- Tune by measurement: find which of Git, repo server, controller, Kubernetes API or Redis is saturated, change one lever group, measure again.
- Controller defaults: 20 status workers, 10 operation workers, a kubectl semaphore of 20, a 60 s repo-server timeout, 50 QPS and burst 100 per REST config, 500 connections per host.
- Workers, the kubectl semaphore and client QPS are a chain; raising one moves the queue to the next.
- Timing levers (resync, jitter, webhooks, rate limiters) shape load over time; capacity levers (replicas, workers) only help if the next resource has headroom.
- Memory is protected by fewer cached objects first, then compression, `GOMEMLIMIT` and sharding.
- Where the HA guide and the code disagree (work-queue delays, the repo-server parallelism example), the code's defaults apply.

## Common misconceptions

- **"More processors always means faster."** They add concurrent load downstream; if the repo server or an API server is saturated, they make things slower.
- **"QPS 50 is the controller's total budget."** It is per REST config, so per cluster client.
- **"`reposerver.parallelism.limit` defaults to 1."** That is the example value in the documented ConfigMap; the code default is 0, unlimited.
- **"`GOMEMLIMIT` reduces memory use."** It changes when garbage collection runs; the working set stays the same.
- **"Hard reconciliation keeps things fresh cheaply."** Every hard expiry bypasses the manifest cache for every app.
- **"ConfigMap tuning applies live."** Almost all performance settings are read at startup.

## Self-check questions

1. Which three settings form the chain from "a sync wants to apply" to "the request reaches the cluster"?
2. A controller manages 40 clusters with default client settings. What is the maximum steady request rate to any single cluster, and to all clusters together?
3. What does the HA guide say about work-queue base and maximum delay, and what does the code say?
4. Why can raising `controller.status.processors` increase reconciliation latency?
5. Which setting splits resource trees across Redis keys, what is its default, and what value does the HA guide suggest?
6. Why is changing `resource.manifest.compression.enabled` best done in a quiet period?

> [!success]- Answers
> 1. `controller.operation.processors` (workers running syncs), `controller.kubectl.parallelism.limit` (the shared semaphore in `onKubectlRun`), and the Kubernetes client QPS and burst of that cluster's REST config.
> 2. 50 requests per second with bursts to 100 per cluster, because each REST config gets its own limiter; up to 40 × 50 = 2,000 per second across all clusters in total.
> 3. The guide says 1,000 ns (1 µs) and 3 s; the flags default to 1 ms and 1 s, and the code wins.
> 4. More concurrent refreshes send more concurrent render requests to the repo server and more status patches; if the repo server is saturated or hits its parallelism limit, each render waits longer, so every pass takes longer.
> 5. `ARGOCD_APPLICATION_TREE_SHARD_SIZE`, default 0 (one key per tree), with 100 suggested as reasonable.
> 6. It is part of the cluster cache settings; a change invalidates every cluster cache on the replica, causing a fleet-wide re-list and memory churn ([[06 - The Cluster Cache]]).

## Exercises

1. For your own instance (or a sketch of one), fill in the five-bottleneck table with the metric you would look at for each and its current value.
2. Read `SetK8SConfigDefaults` and `cluster_constants.go` and explain what `ARGOCD_K8S_CLIENT_MAX_IDLE_CONNECTIONS` limits besides idle connections, and what that means for a controller with many concurrent watches on one cluster.
3. Design a load test plan for a change from 20 to 50 status processors: which metrics, which baseline, which stop conditions.
4. Predict the effect on Git request rate of changing `timeout.reconciliation` from 120 s to 600 s with webhooks configured, for 1,000 apps in one repository. Use the refs-cache link described in [[04 - The Repo Server]].
5. Read `ratelimiter.NewCustomAppControllerRateLimiter` in `pkg/ratelimiter/ratelimiter.go` and describe a misbehaving app scenario where turning on the per-item cooldown helps.

## What changed in your mental model?

Before: performance tuning means raising the numbers in `argocd-cmd-params-cm` until things feel faster. After: Argo CD is a pipeline of five resources, each lever moves load along it, and most defaults are deliberately conservative points on a chain (workers, semaphore, client limits, timeouts). The right change comes from measuring which link is saturated, and the cheapest wins usually reduce work (webhooks, path annotations, cache filters) rather than add capacity.

## Can you explain this to a teammate?

A teammate says: "The UI is slow, let's set every processor and QPS value to ten times the default." In two minutes, explain the five bottlenecks, how to tell which one is saturated, why the chain of workers, semaphore and client limits means multiplying all of them can overload the repo server and cluster API servers, and what you would try first.

## Red-team this design

> To fix lagging status on 3,000 applications, an operator sets `controller.status.processors: "500"`, `controller.operation.processors: "200"`, `controller.kubectl.parallelism.limit: "0"`, `controller.k8s.client.qps: "1000"`, `controller.repo.server.timeout.seconds: "900"`, `timeout.reconciliation: 30s` with no jitter, and `GOMEMLIMIT` equal to the container memory limit. The repo server keeps its defaults.

What can go wrong?

> [!success]- Discussion
> - **500 status workers against default repo servers:** hundreds of concurrent renders with no parallelism limit fork tools until the repo server is OOM-killed, losing in-flight work; status gets worse.
> - **Unlimited kubectl and 200 operation workers:** mass syncs hit cluster API servers with unbounded concurrent applies.
> - **QPS 1000 per cluster:** each managed cluster's API server can receive 1,000 requests per second from one controller; a struggling control plane gets pushed over.
> - **900 s repo-server timeout:** stuck renders hold workers for fifteen minutes.
> - **30 s resync, no jitter:** all 3,000 apps enqueue every 30 s, and the refs cache TTL drops to 30 s, multiplying `ls-remote` traffic to Git.
> - **`GOMEMLIMIT` equal to the limit:** no headroom; garbage collection kicks in only at the point where the kernel kills the pod.
> - **Better design:** measure first; webhooks with a several-minute poll and jitter; `manifest-generate-paths`; repo-server replicas with a parallelism limit and memory limits; processors raised stepwise (for example 50 and 25 as in the HA guide) while watching repo-server pending requests; kubectl limit and QPS raised only where cluster API servers have headroom; `GOMEMLIMIT` at 80 to 90 % of a sized limit; sharding if one controller cannot hold the clusters.

## Common interview and system-design question

*"Argo CD handles 300 applications fine. The company wants 5,000. What do you change, and how do you know it worked?"* A strong answer starts with the load model (resyncs, webhooks, renders, cluster events), names the five bottlenecks and the metrics for each, reduces work first (webhooks, path annotations, preferred API versions, cache filters), then adds capacity in the right order (repo servers with limits, controller workers with the kubectl semaphore and client limits, sharding by cluster), protects memory (`GOMEMLIMIT`, compression), and validates each step against reconcile-latency percentiles. Strong candidates mention per-cluster QPS, the doc-versus-code default discrepancies, and when to move to several instances or the agent.

## What to build next

Do exercise 1 for your installation, then read [[07 - The Troubleshooting Playbook]], which turns these signals into an incident procedure.

**Next:** [[07 - The Troubleshooting Playbook]]
