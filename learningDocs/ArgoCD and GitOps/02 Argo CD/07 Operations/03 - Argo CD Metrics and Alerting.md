#argocd #operations #observability #troubleshooting

# Argo CD metrics and alerting

> [!abstract] What you will learn
> - Which Argo CD component exposes which Prometheus metrics at v3.6.3, on which port and Service, taken from the source rather than the docs table.
> - How the application controller builds `argocd_app_info` at scrape time, what each label means, and which Applications are deliberately missing from it.
> - The difference between state metrics (gauges built from the informer cache) and event metrics (counters and histograms), and why that matters for alerts and restarts.
> - How to scrape a sharded, highly available installation correctly and control cardinality.
> - A set of alerts for application health, sync failures, cluster connectivity, controller backlog, repo server and notification delivery, with the exact metric and label names.
> - Where the metrics documentation and the code differ at v3.6.3.

## The problem

Ravi's dashboard shows a green "Applications healthy" tile, built on a query someone copied from a blog. It never turns red: the metric it uses (`argocd_app_health_status`) was removed in 3.0, so the query returns nothing and the tile treats "nothing" as fine. Meanwhile one controller shard has been unable to reach the `prod` cluster for an hour, and a repository's credentials expired so every manifest generation for it fails. Argo CD exposes all of this as metrics, but only if you scrape every component, know which labels carry the state, and alert on the right expressions. This chapter maps the metrics from the source at v3.6.3 and builds alerts from them. Logs, traces and Kubernetes events are in [[04 - Logs, Tracing and Observability]]; a flat lookup table of every metric is in [[05 - Argo CD Metrics Reference]].

## Who exposes what

Prometheus is the pull-based monitoring system that scrapes `/metrics` endpoints in its text format; every Argo CD component that has metrics serves them in that format. The ports are constants or flag defaults in the source.

| Component | Port and path | Service in `manifests/base` | Defined in |
|---|---|---|---|
| Application controller | `8082` `/metrics` (also `/healthz`, `/debug/pprof/` when enabled) | `argocd-metrics` | `common.DefaultPortArgoCDMetrics`; `controller/metrics/metrics.go`, `NewMetricsServer`, listens on `0.0.0.0:<port>` |
| API server | `8083` `/metrics` | `argocd-server-metrics` | `common.DefaultPortArgoCDAPIServerMetrics`; `server/metrics/metrics.go` |
| Repo server | `8084` `/metrics` | `argocd-repo-server`, port `metrics` | `common.DefaultPortRepoServerMetrics`; `reposerver/metrics/metrics.go` |
| Commit server (Source Hydrator, Beta) | `8087` `/metrics` | `argocd-commit-server`, port `metrics` | `common.DefaultPortCommitServerMetrics`; `commitserver/metrics/metrics.go` |
| ApplicationSet controller | `:8080` (`--metrics-addr`) | `argocd-applicationset-controller`, port `metrics` | controller-runtime metrics server; `applicationset/metrics/metrics.go` |
| Notifications controller | `9001` (`--metrics-port`) | `argocd-notifications-controller-metrics` | `cmd/argocd-notification/commands/argocd_notification.go`; metrics from notifications-engine |
| Dex | `5558` | `argocd-dex-server`, port `metrics` | Dex's own metrics, not Argo CD's |

> [!warning] The API server metrics port ignores `server.metrics.listen.address`
> As shown in [[03 - The API Server]], at v3.6.3 the API server's metrics listener binds to the main listen address whatever `server.metrics.listen.address` says. The controller binds to `0.0.0.0` with no address option at all; the notifications controller binds to `0.0.0.0:9001`. Protect metrics ports with a NetworkPolicy, not with address settings. Metrics carry repository URLs, cluster URLs, application and project names.

```mermaid
flowchart LR
    subgraph ARGO["argocd namespace"]
        C["application-controller pods :8082"]
        S["argocd-server pods :8083"]
        R["repo-server pods :8084"]
        A["applicationset-controller :8080"]
        N["notifications-controller :9001"]
        CS["commit-server :8087"]
    end
    P["Prometheus"] -->|"scrape every pod via endpoints"| C
    P --> S
    P --> R
    P --> A
    P --> N
    P --> CS
    P --> AM["Alertmanager"]
    AM -->|"route by project or team label"| T["on-call"]
```

## Application controller metrics

The controller's `/metrics` combines two registries (`controller/metrics/metrics.go`): its own registry and controller-runtime's global registry, which the code comment describes as containing "workqueue metrics, process and golang metrics".

### State metrics: built at scrape time

These are not updated by events. On every scrape, `appCollector.Collect` lists all Applications from the informer cache and emits one series per Application; `clusterCollector.Collect` emits the cluster data it refreshes every 30 seconds (`metricsCollectionInterval`).

| Metric | Labels | Value |
|---|---|---|
| `argocd_app_info` | `namespace`, `name`, `project`, `autosync_enabled`, `repo`, `dest_server`, `dest_namespace`, `sync_status`, `health_status`, `hydrator_status`, `operation`, `phase` | Always `1`; the state is in the labels |
| `argocd_app_labels` | `namespace`, `name`, `project`, plus `label_<name>` per configured label | `1`. Only with `--metrics-application-labels` (`controller.metrics.application.labels`) |
| `argocd_app_condition` | `namespace`, `name`, `project`, `condition` | Number of conditions of that type. Only with `--metrics-application-conditions` (`controller.metrics.application.conditions`) |
| `argocd_cluster_info` | `server`, `k8s_version`, `name` | `1` |
| `argocd_cluster_connection_status` | `server`, `k8s_version` | `1` if the cluster cache has no sync error, else `0` |
| `argocd_cluster_cache_age_seconds` | `server` | Seconds since the last full cache sync, `-1` if it never synced |
| `argocd_cluster_api_resources` | `server` | Number of API resource kinds watched |
| `argocd_cluster_api_resource_objects` | `server` | Number of objects in the cluster cache |
| `argocd_cluster_labels` | `server`, `name`, plus `label_<name>` | `1`. Only with `--metrics-cluster-labels` (`controller.metrics.cluster.labels`) |

How `argocd_app_info`'s labels are filled (`collectApps`):

- `sync_status` is `Synced`, `OutOfSync` or `Unknown` (empty status becomes `Unknown`); `health_status` is the aggregated health (`Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`, `Unknown`; empty becomes `Unknown`).
- `operation` is `delete` when the Application has a deletion timestamp, `sync` when an operation is pending or running, otherwise empty. `phase` is `status.operationState.phase` of the last or current operation (`Running`, `Succeeded`, `Failed`, `Error`, `Terminating`).
- `autosync_enabled` is `true` when `syncPolicy.automated` is enabled. `repo` is the normalised URL of the first source. `hydrator_status` is empty without `spec.sourceHydrator`, otherwise the current hydration phase or `Unknown`.
- `dest_server` comes from the controller's own resolution of the destination. If it does not resolve, the Application is still exported with an empty `dest_server`, and the controller logs `Failed to get destination cluster for application <name>: ...` on every scrape.

> [!info] Applications that are not in `argocd_app_info`
> The collector exports only Applications for which the controller's filter, `canProcessAppWithDestination` (`controller/appcontroller.go`), says "keep". That excludes Applications in namespaces the controller does not watch, Applications annotated `argocd.argoproj.io/skip-reconcile: "true"` (Alpha), and Applications whose destination cluster belongs to another shard. Two consequences: with several controller shards you must scrape every shard and aggregate, and an alert that compares the number of Applications in Kubernetes with the number in `argocd_app_info` catches skipped ones ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]).

The cluster gauges have a similar scope: `getClusterData` starts from `GetClustersInfo`, "because it only contains the clusters managed by this controller instance", that is, clusters for which this shard has a cluster cache ([[06 - The Cluster Cache]]).

### Event metrics: counters and histograms

| Metric | Type | Labels | When it changes |
|---|---|---|---|
| `argocd_app_sync_total` | counter | `namespace`, `name`, `project`, `dest_server`, `phase`, `dry_run` | When an operation completes. `IncSync` returns early unless the phase is completed, so `phase` is only `Succeeded`, `Failed` or `Error` |
| `argocd_app_sync_duration_seconds_total` | counter | `namespace`, `name`, `project`, `dest_server` | Adds `finishedAt - startedAt` in whole seconds when an operation finishes |
| `argocd_app_reconcile` | histogram, buckets 0.25 to 16 s | `namespace`, `dest_server` | Every reconciliation (`processAppRefreshQueueItem`). No application name, by design |
| `argocd_app_k8s_request_total` | counter | `namespace`, `name`, `project`, `server`, `response_code`, `verb`, `resource_kind`, `resource_namespace`, `dry_run` | Every Kubernetes request made on behalf of an Application |
| `argocd_app_orphaned_resources_count` | gauge | `namespace`, `name`, `project` | Set each time the controller builds the resource tree (`getResourceTree`); stays `0` unless the project sets `spec.orphanedResources` |
| `argocd_cluster_events_total` | counter | `server`, `group`, `kind` | Every watch event the cluster cache processes |
| `argocd_resource_events_processing` | histogram | `server` | Time to process a batch of resource events |
| `argocd_resource_events_processed_in_batch` | gauge | `server` | Size of the last batch |
| `argocd_kubectl_exec_total`, `argocd_kubectl_exec_pending` | counter, gauge | `hostname`, `command` | Every kubectl operation (apply, auth, create, replace) the controller runs |
| `argocd_redis_request_total` | counter | `hostname`, `initiator`, `command`, `failed` | Every Redis call; `initiator` is `argocd-application-controller` |
| `argocd_redis_request_duration` | histogram, 0.01 to 1 s | `hostname`, `initiator` | Every Redis call |
| `argocd_info` | gauge | `version` | `1` |

The controller also registers the client-go adapters in `util/metrics/kubectl` (`RegisterWithClientGo`, `RegisterWithPrometheus`), which export `argocd_kubectl_request_duration_seconds`, `argocd_kubectl_requests_total`, `argocd_kubectl_rate_limiter_duration_seconds`, `argocd_kubectl_request_retries_total`, `argocd_kubectl_request_size_bytes`, `argocd_kubectl_response_size_bytes`, `argocd_kubectl_dns_resolution_duration_seconds`, `argocd_kubectl_client_cert_rotation_age_seconds`, `argocd_kubectl_exec_plugin_call_total`, `argocd_kubectl_transport_cache_entries` and `argocd_kubectl_transport_create_calls_total`. They describe every request client-go makes to any cluster, labelled by `host`. The API server and ApplicationSet controller register the same set.

### Workqueue metrics

Argo CD ships as one multi-call binary (`cmd/main.go` picks the component from the binary name). Because the ApplicationSet controller code links controller-runtime, controller-runtime's `pkg/internal/metrics` package runs its `init`, which registers the workqueue metrics on controller-runtime's registry and installs them as the client-go workqueue metrics provider. Every named client-go workqueue in any component then reports, with labels `name` and `controller` both set to the queue name (`workqueue_depth` also carries a `priority` label in controller-runtime v0.24.1, `pkg/internal/metrics/workqueue.go`). The application controller's named queues (`controller/appcontroller.go`) are `app_reconciliation_queue`, `app_operation_processing_queue`, `project_reconciliation_queue`, `app_hydration_queue` and `manifest_hydration_queue`.

| Metric | Use |
|---|---|
| `workqueue_depth` | Backlog of items waiting |
| `workqueue_adds_total` | Arrival rate |
| `workqueue_queue_duration_seconds` | How long an item waited before processing |
| `workqueue_work_duration_seconds` | How long processing took |
| `workqueue_unfinished_work_seconds`, `workqueue_longest_running_processor_seconds` | Stuck processors |
| `workqueue_retries_total` | Rate-limited re-queues |

The shipped example dashboard (`examples/dashboard.json`) plots `workqueue_depth{name=~"app_.*"}`. [[06 - Performance Tuning]] explains what to change when these grow.

### Cardinality controls

| Control | Effect |
|---|---|
| `--metrics-cache-expiration` (`ARGOCD_APPLICATION_CONTROLLER_METRICS_CACHE_EXPIRATION`, default `0`, disabled) | `SetExpiration` schedules a cron that calls `Reset()` on every event metric (sync, duration, kubectl, orphaned, k8s request, cluster events, Redis, reconcile, resource-event metrics and the kubectl adapter metrics). Series of deleted Applications disappear; counters restart from zero, which PromQL's `rate` and `increase` treat as a counter reset |
| `--metrics-application-labels`, `--metrics-cluster-labels` | Every distinct label value is a new series of `argocd_app_labels` or `argocd_cluster_labels`; keep to low-cardinality labels such as team |
| `--metrics-application-conditions` | One `argocd_app_condition` series per Application and condition type present |

The two biggest series producers are `argocd_app_k8s_request_total` (per Application, kind, namespace, verb, response code) and the per-Application counters. With thousands of Applications, drop or aggregate them at scrape time if you do not use them.

## API server metrics

`server/metrics/metrics.go`, `NewMetricsServer`, serves its own registry plus `prometheus.DefaultGatherer`.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `argocd_login_request_total` | counter | `status` | Login attempts through the session service (`server/session/session.go`), `success` or `failure` |
| `argocd_redis_request_total` | counter | `initiator`, `command`, `failed` | Redis calls (no `hostname` label here) |
| `argocd_redis_request_duration` | histogram, 0.1 to 2 s | `initiator` | Redis latency |
| `argocd_proxy_extension_request_total` | counter | `extension`, `status` | Calls to proxy extensions (Beta) |
| `argocd_proxy_extension_request_duration_seconds` | histogram | `extension` | Proxy extension latency |
| `argocd_info` | gauge | `version` | `1` |
| `grpc_server_started_total`, `grpc_server_handled_total`, `grpc_server_msg_received_total`, `grpc_server_msg_sent_total` | counters | `grpc_service`, `grpc_method`, `grpc_type`, `grpc_code` (handled) | Standard go-grpc-middleware server metrics, always registered and pre-initialised for every method (`InitializeMetrics`) |
| `grpc_server_handling_seconds` | histogram | as above | Only when `ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM=true` (`enableGRPCTimeHistogram` in `server/server.go`) |
| `argocd_webhook_requests_total` | counter | `repo` | Git webhook requests received (`util/webhook/webhook.go`, registered on the default registry) |
| `argocd_webhook_store_cache_attempts_total` | counter | `repo`, `successful` | Attempts to reuse cached manifests after a webhook |
| `argocd_webhook_handlers_in_flight` | gauge | none | Webhook handlers running |

Plus the `argocd_kubectl_*` client-go metrics and the Go and process metrics of the default registry.

> [!info] Docs versus code
> `docs/operator-manual/metrics.md` says "For GRPC metrics to show up environment variable ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM must be set to true." In code the gRPC counters are always registered; the variable only adds the handling-time histogram. The docs table also omits the three `argocd_webhook_*` metrics, `argocd_git_lsremote_fail_total` on the repo server and `argocd_commitserver_signing_failure_total` on the commit server, all of which are registered at v3.6.3.

## Repo server metrics

`reposerver/metrics/metrics.go` registers the process and Go collectors explicitly, then:

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `argocd_git_request_total` | counter | `repo`, `request_type` (`fetch`, `ls-remote`) | Git operations |
| `argocd_git_request_duration_seconds` | histogram, 0.1 to 20 s | `repo`, `request_type` | Git latency |
| `argocd_git_fetch_fail_total` | counter | `repo`, `revision` | Failed fetches (`reposerver/repository/repository.go`) |
| `argocd_git_lsremote_fail_total` | counter | `repo`, `revision` | Failed revision resolution |
| `argocd_repo_pending_request_total` | gauge | `repo` | Requests waiting for a repository lock |
| `argocd_repo_parallelism_wait_duration_seconds` | histogram, 0.1 to 120 s | none | Time waiting for the `--parallelismlimit` semaphore |
| `argocd_oci_request_total`, `argocd_oci_request_duration_seconds` | counter, histogram | `repo`, `request_type` (`extract`, `resolve-revision`, `digest-metadata`, `get-tags`, `test-repo`) | OCI operations ([[05 - OCI Sources]]) |
| `argocd_oci_extract_fail_total`, `argocd_oci_resolve_revision_fail_total`, `argocd_oci_digest_metadata_fail_total` | counters | `repo`, `revision` | OCI failures |
| `argocd_oci_get_tags_fail_total`, `argocd_oci_test_repo_fail_total` | counters | `repo` | OCI failures |
| `argocd_redis_request_total` | counter | `initiator`, `command`, `failed` | Redis calls |
| `argocd_redis_request_duration_seconds` | histogram | `initiator` | Redis latency. Note the `_seconds` suffix: the controller and API server call theirs `argocd_redis_request_duration` |
| `grpc_server_*` | counters, optional histogram | as on the API server | `ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM=true` adds the histogram (`reposerver/server.go`) |

The `revision` label on the failure counters can be a commit SHA or a branch, so a repository with many failing revisions creates many series. [[05 - Manifest Generation at Scale]] uses `argocd_repo_pending_request_total` and the parallelism histogram for tuning.

## ApplicationSet, commit server and notifications

**ApplicationSet controller** (`applicationset/metrics/metrics.go`, on controller-runtime's registry):

| Metric | Labels | Meaning |
|---|---|---|
| `argocd_appset_info` | `namespace`, `name`, `resource_update_status` | `1`; `resource_update_status` is the `reason` of the `ResourcesUpToDate` condition (for example `ApplicationSetUpToDate`, `ErrorOccurred`, `RenderTemplateParamsError`), or `Unknown` |
| `argocd_appset_owned_applications` | `namespace`, `name` | `len(status.resources)`, which is capped at 5000 by default (`--max-resources-status-count`) |
| `argocd_appset_labels` | `namespace`, `name`, `label_<name>` | Only with `--metrics-applicationset-labels` |
| `argocd_appset_reconcile` | `namespace`, `name` | Reconcile duration histogram (default buckets) |
| `argocd_appset_progressive_sync_app_status` | `namespace`, `name`, `step`, `progressiveStatus` | Applications per step and status (Beta, [[07 - Progressive Syncs]]) |
| `argocd_appset_progressive_sync_syncs_triggered_total` | `namespace`, `name`, `step` | Syncs triggered by progressive sync |
| `argocd_appset_progressive_sync_detection_to_trigger_seconds` | `namespace`, `name` | Time from detection to triggering |
| `argocd_appset_app_refresh_total` | `namespace`, `name` | Refreshes triggered for progressive sync |
| `argocd_github_api_*` | `appset_namespace`, `appset_name`, plus `method`, `endpoint`, `status` or `resource` | GitHub API calls and rate limits of SCM and pull request generators; only with `--enable-github-api-metrics` (`applicationsetcontroller.enable.github.api.metrics`) ([[03 - SCM Provider, Pull Request and Other Generators]]) |

Controller-runtime's own metrics (including the workqueue metrics for the ApplicationSet reconciler) are on the same endpoint.

**Commit server** (`commitserver/metrics/metrics.go`): `argocd_commitserver_commit_pending_request_total{repo}`, `argocd_commitserver_git_request_total{repo,request_type}`, `argocd_commitserver_git_request_duration_seconds`, `argocd_commitserver_commit_request_duration_seconds{repo,response_type}`, `argocd_commitserver_commit_request_total{repo,response_type}`, `argocd_commitserver_userinfo_request_duration_seconds{repo,credential_type}` and `argocd_commitserver_signing_failure_total{repo,reason}` ([[08 - The Commit Server]]).

**Notifications controller**: `NewMetricsRegistry("argocd")` from notifications-engine (`pkg/controller/metrics.go` at the commit pinned in `go.mod`) creates `argocd_notifications_deliveries_total{trigger,service,succeeded}` and `argocd_notifications_trigger_eval_total{name,triggered}`. The endpoint also serves the default registry ([[02 - Notifications Internals and Troubleshooting]]).

## Scraping correctly

- **Scrape every pod, not the Service IP.** The controller is sharded and each shard exports only its own Applications and clusters; repo servers and API servers each count their own requests. `metrics.md` notes that a `ServiceMonitor` "works as expected because endpoint discovery scrapes every controller pod", while scrapers that hit the ClusterIP collect "metrics from only one replica per request". Aggregate with `sum` or `max` across pods in queries.
- **Keep the pod label.** During a controller shard change or restart, an Application can briefly appear in two shards or none. Use `max by (namespace, name)` for state queries and a `for:` duration on alerts.
- **State metrics survive restarts; event counters do not.** `argocd_app_info` is rebuilt from the informer cache on the next scrape after a restart. Counters start at zero in the new process; use `increase` and `rate`, never raw values.
- **Watch the scrape itself.** Alert on `up == 0` for each Argo CD job; a metric that is absent is not a metric that is zero.

## Example

A Prometheus Operator setup for the cluster-wide install: `ServiceMonitor`s for every component and a `PrometheusRule` with alerts. Neither is an Argo resource. Thresholds are illustrative starting points.

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: argocd-application-controller
  namespace: argocd
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-metrics
  endpoints:
    - port: metrics
---
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: argocd-server
  namespace: argocd
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-server-metrics
  endpoints:
    - port: metrics
---
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: argocd-repo-server
  namespace: argocd
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-repo-server
  endpoints:
    - port: metrics
---
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: argocd-applicationset-controller
  namespace: argocd
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-applicationset-controller
  endpoints:
    - port: metrics
---
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: argocd-notifications-controller
  namespace: argocd
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: argocd-notifications-controller-metrics
  endpoints:
    - port: metrics
```

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: argocd
  namespace: argocd
spec:
  groups:
    - name: argocd-applications
      rules:
        - alert: ArgoCDAppDegraded
          expr: max by (namespace, name, project) (argocd_app_info{health_status="Degraded"}) == 1
          for: 15m
          labels: {severity: warning}
          annotations:
            summary: "Application {{ $labels.name }} in project {{ $labels.project }} is Degraded"
        - alert: ArgoCDAppOutOfSyncWithAutosync
          # Automated sync is on but the app has stayed OutOfSync: syncs are failing or skipped.
          expr: max by (namespace, name, project) (argocd_app_info{sync_status="OutOfSync", autosync_enabled="true"}) == 1
          for: 30m
          labels: {severity: warning}
        - alert: ArgoCDSyncFailed
          expr: sum by (namespace, name, project) (increase(argocd_app_sync_total{phase=~"Error|Failed", dry_run="false"}[15m])) > 0
          labels: {severity: warning}
        - alert: ArgoCDSyncChurn
          # Many successful syncs without new commits usually means a self-heal fight.
          expr: sum by (namespace, name) (increase(argocd_app_sync_total{phase="Succeeded"}[1h])) > 10
          labels: {severity: info}
        - alert: ArgoCDAppSyncErrorCondition
          # Needs controller.metrics.application.conditions: "SyncError,ComparisonError"
          expr: max by (namespace, name, project, condition) (argocd_app_condition{condition=~"SyncError|ComparisonError"}) > 0
          for: 10m
          labels: {severity: warning}
    - name: argocd-platform
      rules:
        - alert: ArgoCDClusterUnreachable
          expr: max by (server) (argocd_cluster_connection_status) == 0
          for: 5m
          labels: {severity: critical}
        - alert: ArgoCDReconcileBacklog
          expr: max by (pod) (workqueue_depth{name="app_reconciliation_queue"}) > 100
          for: 15m
          labels: {severity: warning}
        - alert: ArgoCDReconcileSlow
          expr: histogram_quantile(0.95, sum by (le) (rate(argocd_app_reconcile_bucket[10m]))) > 8
          for: 15m
          labels: {severity: warning}
        - alert: ArgoCDGitFetchFailing
          expr: sum by (repo) (increase(argocd_git_fetch_fail_total[15m]) + increase(argocd_git_lsremote_fail_total[15m])) > 0
          labels: {severity: warning}
        - alert: ArgoCDRepoServerQueueing
          expr: sum by (repo) (argocd_repo_pending_request_total) > 20
          for: 10m
          labels: {severity: warning}
        - alert: ArgoCDNotificationDeliveryFailing
          expr: sum by (trigger, service) (increase(argocd_notifications_deliveries_total{succeeded="false"}[15m])) > 0
          labels: {severity: warning}
        - alert: ArgoCDLoginFailuresSpike
          expr: sum(increase(argocd_login_request_total{status="failure"}[10m])) > 20
          labels: {severity: info}
        - alert: ArgoCDComponentDown
          # Adjust the job selector to your scrape configuration.
          expr: up{namespace="argocd"} == 0
          for: 5m
          labels: {severity: critical}
```

> [!info] Built from
> Metric and label names from `controller/metrics/metrics.go`, `controller/metrics/clustercollector.go`, `server/metrics/metrics.go`, `reposerver/metrics/metrics.go`, `applicationset/metrics/metrics.go`, `util/webhook/webhook.go` and notifications-engine `pkg/controller/metrics.go`; Service names and ports from `manifests/base` at v3.6.3; the `ServiceMonitor` shape from `docs/operator-manual/metrics.md`. The `argocd_app_condition` alert only works with the condition flag set; the label `namespace` on `up` assumes your Prometheus adds the target namespace, as the Prometheus Operator does.

## Under the hood

What happens on one scrape of `argocd-metrics:8082/metrics`, in the order the code runs:

1. **Handler.** `NewMetricsServer` mounted `promhttp.HandlerFor(prometheus.Gatherers{registry, ctrlmetrics.Registry})` on `/metrics`, so both registries are gathered in one response.
2. **Application collector.** `appCollector.Collect` calls `c.store.List(labels.NewSelector())` on the Application lister: an in-memory read, no API call. If the list fails it logs `Failed to collect applications` and emits nothing, which is one reason to alert on missing series rather than on zeros.
3. **Filter.** For each Application, `appFilter` (the controller's `canProcessAppWithDestination`) checks the namespace, the skip-reconcile annotation and the shard of the destination cluster, and returns the resolved destination server so the collector does not resolve it twice.
4. **Labels.** `collectApps` normalises empty sync and health statuses to `Unknown`, derives `operation` from the deletion timestamp and `app.Operation`, reads `status.operationState.phase`, and emits `argocd_app_info` with `prometheus.MustNewConstMetric`. Const metrics are created per scrape, so a deleted Application disappears from the next scrape with no expiry needed.
5. **Optional series.** If configured, `argocd_app_labels` copies the chosen Application labels (names normalised by `metricsutil.NormalizeLabels` with prefix `label`), and `argocd_app_condition` counts conditions of the chosen types.
6. **Cluster collector.** `clusterCollector.Collect` emits the snapshot that `setClusterData` built at most 30 seconds earlier from `GetClustersInfo` joined with the cluster list (10-second timeout). A cluster without a matching cluster Secret is skipped with `could find cluster for metrics collection`.
7. **Event metrics.** Counters and histograms (`syncCounter`, `reconcileHistogram`, ...) are read as they are. They were updated earlier by the code paths: `IncReconcile` in the deferred block of `processAppRefreshQueueItem`, `IncSync` and `IncAppSyncDuration` after an operation completes, `IncClusterEventsCount` in the cluster cache's event handler.
8. **Controller-runtime registry.** The workqueue gauges and histograms, updated by client-go's workqueues through the provider installed at program start.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Health dashboard shows nothing and never alerts | Uses `argocd_app_health_status` or `argocd_app_sync_status`, removed in 3.0 | Use `argocd_app_info` labels ([[02 - Upgrades and Breaking Changes]]) |
| Only part of the Applications appear in metrics | Scraping the Service ClusterIP of a sharded controller | Scrape every pod (endpoint discovery) |
| An Application is missing from `argocd_app_info` though it exists | It has `skip-reconcile`, is in an unwatched namespace, or its cluster is on an unscraped shard | Check the annotation, `application.namespaces`, sharding |
| `argocd_app_sync_total` never shows `Running` | Only completed phases are counted | Use `argocd_app_info{operation="sync"}` or `phase="Running"` for in-progress syncs |
| Counters drop to zero every 24 hours | `--metrics-cache-expiration` set; or pod restarts | Expected; use `increase`/`rate` |
| Prometheus memory grows with Applications | Per-Application counters, `argocd_app_k8s_request_total`, high-cardinality `--metrics-application-labels` | Drop unused series at scrape time, enable cache expiration, pick low-cardinality labels |
| No `grpc_server_handling_seconds` | Histogram disabled by default | `ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM=true` on API server and repo server |
| Redis latency query works for the controller but not the repo server | The repo server's histogram is `argocd_redis_request_duration_seconds` | Query both names |
| `argocd_app_info` has `dest_server=""` and the controller logs a warning every scrape | The destination does not resolve (unknown name, both name and server set) | Fix the destination; `InvalidSpecError` condition says why |
| `argocd_appset_owned_applications` stuck at 5000 | It counts `status.resources`, capped by `--max-resources-status-count` | Raise the cap or count Applications by owner instead |
| Metrics port reachable from tenant namespaces | Address settings do not restrict the listener | NetworkPolicy |

## Debugging

- **Read the raw endpoint.** `kubectl -n argocd port-forward svc/argocd-metrics 8082:8082` and `curl -s localhost:8082/metrics | grep argocd_app_info` shows what one controller pod exports (port-forward to a Service picks one pod; use a pod name for a specific shard).
- **Count Applications per shard.** `count by (pod) (argocd_app_info)` should add up to the number of reconciled Applications; compare with `kubectl get applications.argoproj.io -A --no-headers | wc -l`.
- **Find stuck operations.** `argocd_app_info{operation="sync", phase="Running"}` lists Applications with a running operation; join with time via `for:` in an alert or check `argocd app get <app> --show-operation`.
- **Which cluster is slow?** `topk(5, sum by (server) (rate(argocd_cluster_events_total[5m])))` shows event volume per cluster; `histogram_quantile(0.95, sum by (le, dest_server) (rate(argocd_app_reconcile_bucket[10m])))` shows reconcile latency per destination.
- **Is the Kubernetes API throttling the controller?** `argocd_kubectl_rate_limiter_duration_seconds` by `host` measures client-side rate-limiter waits ([[06 - Performance Tuning]]).
- **Log lines tied to metrics.** `Failed to collect applications`, `Failed to get destination cluster for application`, `error collecting cluster metrics`, `could find cluster for metrics collection`, and `Reset Prometheus metrics based on existing expiration` (controller).
- **Health endpoint.** The controller's readiness check is served on the same port at `/healthz` (`util/healthz`).

## When to use which alert signal

| Question | Signal | Not |
|---|---|---|
| Is an application broken? | `argocd_app_info{health_status="Degraded"}` for some minutes, routed by `project` or a team label from `--metrics-application-labels` | `Progressing` (normal during rollouts) |
| Is GitOps failing to converge? | `argocd_app_info{sync_status="OutOfSync", autosync_enabled="true"}` for a long time; `increase(argocd_app_sync_total{phase=~"Error|Failed"})` | `OutOfSync` on manual-sync Applications (often intentional) |
| Is something fighting Argo CD? | Many `Succeeded` syncs per hour without commits | A single failed sync |
| Is Argo CD itself healthy? | `up`, `argocd_cluster_connection_status`, `workqueue_depth`, reconcile latency, repo server pending requests | Pod restarts alone |
| Are sources reachable? | `argocd_git_fetch_fail_total`, `argocd_git_lsremote_fail_total`, OCI failure counters | Per-revision alerts (too noisy) |
| Are humans being told? | `argocd_notifications_deliveries_total{succeeded="false"}` | Assuming notifications work |
| Is someone guessing passwords? | `argocd_login_request_total{status="failure"}` rate | Raw counter values |
| Need per-event detail | Kubernetes events and logs ([[04 - Logs, Tracing and Observability]]) or notifications ([[01 - Notifications]]) | Encoding events into metric labels |

## Sources

- `argo-cd` `controller/metrics/metrics.go`: `NewMetricsServer`, metric definitions, `IncSync`, `IncAppSyncDuration`, `SetExpiration`, `appCollector.Collect`, `collectApps`, at v3.6.3
- `argo-cd` `controller/metrics/clustercollector.go`: descriptors, `metricsCollectionInterval`, `getClusterData`, `Collect`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`: `canProcessAppWithDestination`, metrics server construction, queue names, `IncReconcile` and `IncSync` call sites, at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`: `--metrics-port`, `--metrics-cache-expiration`, `--metrics-application-labels`, `--metrics-application-conditions`, `--metrics-cluster-labels`, at v3.6.3
- `argo-cd` `server/metrics/metrics.go`, `server/server.go` (`enableGRPCTimeHistogram`, `newGRPCServer`, `InitializeMetrics`), `server/session/session.go`, `util/webhook/webhook.go`, at v3.6.3
- `argo-cd` `reposerver/metrics/metrics.go`, `githandlers.go`, `ocihandlers.go`; `reposerver/server.go`; `reposerver/repository/repository.go`, at v3.6.3
- `argo-cd` `applicationset/metrics/metrics.go`, `applicationset/services/github_metrics.go`, `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, at v3.6.3
- `argo-cd` `commitserver/metrics/metrics.go`; `cmd/argocd-notification/commands/argocd_notification.go`, at v3.6.3
- `argo-cd` `util/metrics/kubectl/kubectl_metrics.go`, `util/healthz/healthz.go`, `util/profile/profile.go`, `common/common.go` (ports), `cmd/main.go`, at v3.6.3
- `argo-cd` `manifests/base/*` (metrics Services and ports), `examples/dashboard.json`, `docs/operator-manual/metrics.md`, at v3.6.3
- notifications-engine `pkg/controller/metrics.go` at commit `0cff13b8a717` (the version pinned in `argo-cd` `go.mod`), fetched 2026-11-30
- controller-runtime v0.24.1 `pkg/internal/metrics/workqueue.go`, `pkg/metrics/workqueue.go`, `pkg/controller/priorityqueue/priorityqueue.go`, fetched 2026-11-30

## Key takeaways

- Six Argo CD components expose metrics: controller 8082, API server 8083, repo server 8084, commit server 8087, ApplicationSet controller 8080, notifications 9001. Scrape every pod.
- Application state is in the labels of `argocd_app_info`, rebuilt from the informer cache on every scrape; the 2.x per-state metrics are gone.
- `argocd_app_info` deliberately omits skip-reconcile Applications, unwatched namespaces and other shards' Applications.
- `argocd_app_sync_total` counts only completed operations (`Succeeded`, `Failed`, `Error`); use it for failure and churn alerts.
- Cluster health is `argocd_cluster_connection_status`; controller backlog is `workqueue_depth{name="app_reconciliation_queue"}`; source failures are the repo server's failure counters.
- Cardinality comes from per-Application counters and opt-in label metrics; `--metrics-cache-expiration` resets event metrics.
- The docs table lags the code: gRPC counters are always on, and several webhook, ls-remote and signing metrics are undocumented.

## Common misconceptions

- **"`argocd_app_health_status` tells me application health."** Removed in 3.0; use `argocd_app_info{health_status=...}`.
- **"Scraping the `argocd-metrics` Service is enough."** It reaches one pod per scrape; shards each export only their own Applications.
- **"Every Application appears in `argocd_app_info`."** Skip-reconcile and out-of-scope Applications do not.
- **"`argocd_app_reconcile` tells me which Application is slow."** It has only `namespace` and `dest_server` labels.
- **"gRPC metrics need `ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM`."** Only the latency histogram does.
- **"Setting `server.metrics.listen.address` keeps metrics internal."** Not at v3.6.3; use a NetworkPolicy.

## Self-check questions

1. Write a PromQL query that lists every automated Application that has been `OutOfSync` for 30 minutes, and explain why `max by` is used.
2. A controller has three shards. `count(argocd_app_info)` returns about a third of your Applications. What is wrong, and what else would be affected?
3. Why can an alert on `increase(argocd_app_sync_total{phase="Running"}[10m]) > 0` never fire?
4. You want alerts routed by team. Which flag do you set, what metric appears, and how do you join it to `argocd_app_info`?
5. After enabling `--metrics-cache-expiration=24h`, a dashboard showing "total syncs ever" drops to zero daily. Why, and how should it be written?
6. Which metric would first show that a repository's credentials expired, and with which labels?

> [!success]- Answers
> 1. `max by (namespace, name, project) (argocd_app_info{sync_status="OutOfSync", autosync_enabled="true"}) == 1` with `for: 30m` in the rule. `max by` collapses duplicates (the same Application briefly exported by two pods during a shard change or restart, or extra target labels) into one series per Application.
> 2. Prometheus is scraping the Service IP, so each scrape reaches one controller pod and each pod exports only Applications whose destination clusters it owns (`canProcessAppWithDestination`). Cluster gauges, sync counters, reconcile histograms and workqueue metrics are equally partial. Scrape every pod with endpoint discovery.
> 3. `IncSync` returns early unless `state.Phase.Completed()`, so only `Succeeded`, `Failed` and `Error` are ever counted.
> 4. `--metrics-application-labels team` (or `controller.metrics.application.labels: "team"`). `argocd_app_labels{namespace, name, project, label_team}` appears with value 1. Join: `argocd_app_info{health_status="Degraded"} * on (namespace, name) group_left(label_team) argocd_app_labels`.
> 5. The expiration cron calls `Reset()` on the sync counter (and the other event metrics), removing every series; a raw counter value restarts at zero. Use `sum(increase(argocd_app_sync_total[$__range]))`, which handles counter resets.
> 6. On the repo server, `argocd_git_lsremote_fail_total{repo, revision}` (resolving the revision fails first) and `argocd_git_fetch_fail_total{repo, revision}`. On the controller side the Applications show `ComparisonError`, visible as `argocd_app_condition{condition="ComparisonError"}` if conditions are exported.

## Exercises

1. Read `collectApps` in `controller/metrics/metrics.go` and write down the exact `argocd_app_info` series for an Application that is being deleted while a sync is running. Then check your answer against the code paths that set `operation` and `phase`.
2. Design a Grafana dashboard for platform on-call with no more than eight panels, using only metrics from this chapter. For each panel, give the query and the decision it supports.
3. Estimate the number of series `argocd_app_k8s_request_total` produces for 2000 Applications averaging 30 resources across 5 kinds and 2 namespaces. Propose a relabelling rule that keeps what you need.
4. Write a unit-test-style table for `canProcessAppWithDestination`: inputs (namespace, annotation, destination, shard) and whether the Application appears in `argocd_app_info`.

## What changed in your mental model?

Before: Argo CD has "a metrics endpoint", and application health is a metric you graph. After: six components export different metric sets on different ports; application state is a set of labels on `argocd_app_info` that the controller rebuilds from its cache on each scrape, scoped by shard and filtered by skip-reconcile and namespaces; event metrics are counters that reset; and good alerts combine state labels with `for:` durations, failure counters with `increase`, and platform signals such as cluster connection status and queue depth.

## Can you explain this to a teammate?

A teammate built an "all apps healthy" alert as `sum(argocd_app_info{health_status!="Healthy"}) == 0` evaluated against the `argocd-metrics` Service. In two minutes, explain everything this alert gets wrong and what you would write instead.

## Red-team this design

> Monitoring for a multi-tenant Argo CD: Prometheus scrapes `argocd-metrics.argocd.svc:8082` and `argocd-server-metrics.argocd.svc:8083` every 5 minutes. Alerts: `argocd_app_health_status{health_status="Degraded"} == 1`, and `argocd_app_sync_total{phase="Failed"} > 0`. To route alerts to tenants, every Application label is exported with `--metrics-application-labels` including `commit-sha` and `owner-email`. Tenants get read access to Prometheus. The metrics ports are protected by setting `server.metrics.listen.address: 127.0.0.1`.

What can go wrong?

> [!success]- Discussion
> - **Service scraping**: one controller shard per scrape, partial and flapping data; the repo server, ApplicationSet and notifications controllers are not scraped at all, so source and notification failures are invisible.
> - **`argocd_app_health_status`**: removed in 3.0; the alert can never fire.
> - **`argocd_app_sync_total{phase="Failed"} > 0`**: a raw counter alert fires forever after the first failure (until a restart or cache expiration resets it) and misses `Error`. Use `increase(...[15m]) > 0` over `Failed|Error`.
> - **`commit-sha` and `owner-email` as metric labels**: unbounded cardinality (a new series per commit) and personal data copied into the monitoring system.
> - **Tenant read access to Prometheus**: every tenant sees every other tenant's application names, repositories, clusters and labels; metrics are not RBAC-filtered the way the Argo CD API is.
> - **`server.metrics.listen.address`**: has no effect at v3.6.3, and the controller binds `0.0.0.0` regardless; the ports stay reachable. Use a NetworkPolicy.
> - **5-minute scrape interval** makes short `for:` windows meaningless and hides transient failures.
> - **Better**: endpoint-based scraping of all six components, alerts built on `argocd_app_info` labels and `increase` of counters, a low-cardinality `team` label for routing, per-tenant alert routing through Alertmanager rather than raw Prometheus access, and NetworkPolicies on metrics ports.

## Common interview and system-design question

*"How would you monitor and alert on a production Argo CD serving many teams?"* A strong answer lists the components and ports, scrapes every pod because the controller is sharded, and explains `argocd_app_info` as a scrape-time gauge with state in labels (and which Applications it omits). It proposes alerts on degraded health with a duration, automated Applications stuck `OutOfSync`, `increase` of failed and errored syncs, sync churn as a self-heal-fight signal, cluster connection status, reconciliation queue depth and latency, repo server Git and OCI failures and pending requests, notification delivery failures and component `up`. It addresses routing by a low-cardinality team label, cardinality controls (`--metrics-cache-expiration`, relabelling), the fact that metrics bypass Argo CD RBAC, and protecting metrics ports with NetworkPolicies.

## What to build next

Deploy the `ServiceMonitor`s and the `PrometheusRule` from the example on a non-production cluster, then break things on purpose (revoke a repository credential, block a cluster with a NetworkPolicy, add a resource that another tool keeps changing) and confirm each alert fires. Then read [[04 - Logs, Tracing and Observability]] to connect each alert to the log lines and traces that explain it.

**Next:** [[04 - Logs, Tracing and Observability]]
