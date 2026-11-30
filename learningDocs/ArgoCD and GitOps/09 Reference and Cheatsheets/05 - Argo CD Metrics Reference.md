#argocd #reference #observability

# Argo CD metrics reference

> [!abstract] What you will learn
> - Which Argo CD v3.6.3 component serves metrics on which port, and which registries each endpoint combines.
> - Every metric the application controller, API server, repo server, commit server, ApplicationSet controller and notifications controller register: name, type, labels and meaning.
> - The shared metric families: the `argocd_kubectl_*` client-go metrics, the `grpc_server_*` metrics and the controller-runtime `workqueue_*` metrics.
> - Which flags add or remove series, and which metrics only exist when a feature is turned on.
> - Where the code differs from `docs/operator-manual/metrics.md` at the tag.

Prometheus is the pull-based monitoring system that scrapes `/metrics` endpoints in its text format. A **counter** only goes up (and restarts at zero with the process), a **gauge** goes up and down, and a **histogram** counts observations into buckets and exposes `_bucket`, `_sum` and `_count` series. Every row below is taken from the registration code at v3.6.3; how to scrape, aggregate and alert on these metrics is in [[03 - Argo CD Metrics and Alerting]].

## Endpoints and ports

| Component | Port and path | Flag (default) | Registries served | Source |
|---|---|---|---|---|
| Application controller | `8082` `/metrics` (plus `/healthz`, and `/debug/pprof/` when profiling is on) | `--metrics-port` (`common.DefaultPortArgoCDMetrics`) | Its own registry plus controller-runtime's global registry (workqueue metrics and, per the code comment, process and Go metrics) | `controller/metrics/metrics.go`, `NewMetricsServer` |
| API server | `8083` `/metrics` | `--metrics-port` (`common.DefaultPortArgoCDAPIServerMetrics`) | Its own registry plus `prometheus.DefaultGatherer` (Go, process and webhook metrics) | `server/metrics/metrics.go`, `NewMetricsServer` |
| Repo server | `8084` `/metrics` | `--metrics-port`, `--metrics-address` (`common.DefaultPortRepoServerMetrics`) | Its own registry with explicit process and Go collectors, plus gRPC server metrics | `reposerver/metrics/metrics.go`, `NewMetricsServer`; `reposerver/server.go` |
| Commit server (Source Hydrator, Beta) | `8087` `/metrics` | `--metrics-port`, `--metrics-address` (`common.DefaultPortCommitServerMetrics`) | Its own registry with explicit process and Go collectors | `commitserver/metrics/metrics.go`, `NewMetricsServer` |
| ApplicationSet controller | `:8080` | `--metrics-addr` (`:8080`) | controller-runtime's registry (its own metrics, workqueue, kubectl) | `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`; `applicationset/metrics/metrics.go` |
| Notifications controller | `9001` `/metrics` on `0.0.0.0` | `--metrics-port` (`defaultMetricsPort = 9001`) | notifications-engine registry plus `prometheus.DefaultGatherer` | `cmd/argocd-notification/commands/argocd_notification.go` |
| Config management plugin sidecar | none | | Creates gRPC server metrics on a private registry that nothing serves | `cmpserver/server.go`, `NewServer` |

The API server's metrics listen address does not follow `server.metrics.listen.address` at v3.6.3; see the warning in [[03 - Argo CD Metrics and Alerting]] and [[03 - The API Server]].

## Application controller

Explained in [[03 - Argo CD Metrics and Alerting]]; reconciliation timing in [[05 - The Application Controller]].

### State metrics (built at scrape time from the informer cache)

| Metric | Type | Labels | Value and meaning | Source |
|---|---|---|---|---|
| `argocd_app_info` | gauge | `namespace`, `name`, `project`, `autosync_enabled`, `repo`, `dest_server`, `dest_namespace`, `sync_status`, `health_status`, `hydrator_status`, `operation`, `phase` | Always `1`; the state is in the labels. Empty sync or health status becomes `Unknown`; `operation` is `delete`, `sync` or empty; `phase` is the last operation's phase; `repo` is the first source's normalised URL; `hydrator_status` is empty without `spec.sourceHydrator`. Only Applications that pass `canProcessAppWithDestination` (watched namespace, not `skip-reconcile`, this shard) | `controller/metrics/metrics.go`, `appCollector.collectApps` |
| `argocd_app_labels` | gauge | `namespace`, `name`, `project`, `label_<name>` per configured label | `1`; only with `--metrics-application-labels` | `NewMetricsServer`, `collectApps` |
| `argocd_app_condition` | gauge | `namespace`, `name`, `project`, `condition` | Count of conditions of that type; only with `--metrics-application-conditions` | `collectApps` |
| `argocd_cluster_info` | gauge | `server`, `k8s_version`, `name` | `1` per cluster this shard caches | `controller/metrics/clustercollector.go`, `clusterCollector.Collect` |
| `argocd_cluster_connection_status` | gauge | `server`, `k8s_version` | `1` if the cluster cache has no sync error, else `0` | `clusterCollector.Collect` |
| `argocd_cluster_cache_age_seconds` | gauge | `server` | Seconds since the last cache sync; `-1` if it never synced | `clusterCollector.Collect` |
| `argocd_cluster_api_resources` | gauge | `server` | Number of API resource kinds monitored | `clusterCollector.Collect` |
| `argocd_cluster_api_resource_objects` | gauge | `server` | Number of objects in the cluster cache | `clusterCollector.Collect` |
| `argocd_cluster_labels` | gauge | `server`, `name`, `label_<name>` | `1`; only with `--metrics-cluster-labels` | `NewClusterCollector` |

The cluster data is refreshed every 30 seconds (`metricsCollectionInterval`).

### Event metrics

| Metric | Type | Labels | Meaning | Source |
|---|---|---|---|---|
| `argocd_app_sync_total` | counter | `namespace`, `name`, `project`, `dest_server`, `phase`, `dry_run` | Completed operations; `phase` is `Succeeded`, `Failed` or `Error` (running operations are not counted) | `MetricsServer.IncSync` |
| `argocd_app_sync_duration_seconds_total` | counter | `namespace`, `name`, `project`, `dest_server` | Adds `finishedAt - startedAt` in whole seconds per finished operation | `IncAppSyncDuration` |
| `argocd_app_reconcile` | histogram, buckets 0.25, 0.5, 1, 2, 4, 8, 16 s | `namespace`, `dest_server` | Duration of each reconciliation (no application name) | `IncReconcile`, called from `processAppRefreshQueueItem` |
| `argocd_app_k8s_request_total` | counter | `namespace`, `name`, `project`, `server`, `response_code`, `verb`, `resource_kind`, `resource_namespace`, `dry_run` | Kubernetes requests made during reconciliation, per Application | `IncKubernetesRequest` |
| `argocd_app_orphaned_resources_count` | gauge | `namespace`, `name`, `project` | Orphaned resources found when building the resource tree; `0` unless the project enables `orphanedResources` | `SetOrphanedResourcesMetric`, called from `getResourceTree` |
| `argocd_cluster_events_total` | counter | `server`, `group`, `kind` | Watch events processed by the cluster cache | `IncClusterEventsCount` |
| `argocd_resource_events_processing` | histogram, 0.25 to 16 s | `server` | Time to process a batch of resource events | `ObserveResourceEventsProcessingDuration` |
| `argocd_resource_events_processed_in_batch` | gauge | `server` | Size of the last processed batch | same |
| `argocd_kubectl_exec_total` | counter | `hostname`, `command` | kubectl operations run by the controller | `IncKubectlExec` |
| `argocd_kubectl_exec_pending` | gauge | `hostname`, `command` | kubectl operations in progress | `IncKubectlExecPending`, `DecKubectlExecPending` |
| `argocd_redis_request_total` | counter | `hostname`, `initiator`, `command`, `failed` | Redis calls; `initiator` is `argocd-application-controller` | `IncRedisRequest` |
| `argocd_redis_request_duration` | histogram, 0.01, 0.05, 0.1, 0.25, 0.5, 1 s | `hostname`, `initiator` | Redis latency | `ObserveRedisRequestDuration` |
| `argocd_info` | gauge | `version` | `1` | `NewMetricsServer` |

### Cardinality flags

| Flag (env) | Default | Effect | Source |
|---|---|---|---|
| `--metrics-cache-expiration` (`ARGOCD_APPLICATION_CONTROLLER_METRICS_CACHE_EXPIRATION`) | `0`, disabled | A cron resets the event metrics and the kubectl adapter metrics at that interval, so series of deleted Applications disappear | `cmd/argocd-application-controller/commands/argocd_application_controller.go`; `MetricsServer.SetExpiration` |
| `--metrics-application-labels` (`ARGOCD_APPLICATION_CONTROLLER_METRICS_APPLICATION_LABELS`) | empty | Adds `argocd_app_labels` | same |
| `--metrics-application-conditions` (`ARGOCD_APPLICATION_CONTROLLER_METRICS_APPLICATION_CONDITIONS`) | empty | Adds `argocd_app_condition` | same |
| `--metrics-cluster-labels` (`ARGOCD_APPLICATION_CONTROLLER_METRICS_CLUSTER_LABELS`) | empty | Adds `argocd_cluster_labels` | same |

## Kubernetes client metrics (`argocd_kubectl_*`)

Registered by the application controller, the API server and the ApplicationSet controller (`RegisterWithClientGo`, `RegisterWithPrometheus` in `util/metrics/kubectl/kubectl_metrics.go`). They replace client-go's metric hooks, so every request any client-go client in the process makes is counted. Names mirror Kubernetes' `rest_client_*` metrics with the prefix changed. Explained in [[03 - Argo CD Metrics and Alerting]].

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `argocd_kubectl_request_duration_seconds` | histogram, 0.005, 0.1, 0.5, 2, 8, 30 s | `host`, `verb` | Request latency |
| `argocd_kubectl_requests_total` | counter | `host`, `method`, `code` | Request results |
| `argocd_kubectl_request_retries_total` | counter | `host`, `method`, `code` | Retries |
| `argocd_kubectl_rate_limiter_duration_seconds` | histogram, 0.005 to 30 s | `host`, `verb` | Time spent in the client-side rate limiter |
| `argocd_kubectl_dns_resolution_duration_seconds` | histogram, 0.005 to 30 s | `host` | DNS resolution latency |
| `argocd_kubectl_request_size_bytes` | histogram, 64 B to 16 MiB | `host`, `method` | Request body size |
| `argocd_kubectl_response_size_bytes` | histogram, 64 B to 16 MiB | `host`, `method` | Response body size |
| `argocd_kubectl_client_cert_rotation_age_seconds` | gauge | none | Age of a client certificate that was just rotated |
| `argocd_kubectl_exec_plugin_call_total` | counter | `code`, `call_status` (`no_error`, `plugin_execution_error`, `plugin_not_found_error`, `client_internal_error`) | Credential exec plugin calls (for example cloud IAM plugins) |
| `argocd_kubectl_transport_cache_entries` | gauge | none | client-go transport cache size |
| `argocd_kubectl_transport_create_calls_total` | counter | `result` (`hit`, `miss`, `unreachable`) | Transport cache lookups |

## API server

Explained in [[03 - Argo CD Metrics and Alerting]] and [[03 - The API Server]].

| Metric | Type | Labels | Meaning | Source |
|---|---|---|---|---|
| `argocd_login_request_total` | counter | `status` | Login requests, `success` or `failure` | `server/metrics/metrics.go`, `IncLoginRequestCounter`; `server/session/session.go` |
| `argocd_redis_request_total` | counter | `initiator`, `command`, `failed` | Redis calls; `initiator` is `argocd-server` (no `hostname` label) | `IncRedisRequest` |
| `argocd_redis_request_duration` | histogram, 0.1, 0.25, 0.5, 1, 2 s | `initiator` | Redis latency | `ObserveRedisRequestDuration` |
| `argocd_proxy_extension_request_total` | counter | `extension`, `status` | Requests to proxy extensions (Beta) | `IncExtensionRequestCounter` |
| `argocd_proxy_extension_request_duration_seconds` | histogram, 0.1 to 10 s | `extension` | Proxy extension latency | `ObserveExtensionRequestDuration` |
| `argocd_info` | gauge | `version` | `1` | `NewMetricsServer` |
| `argocd_webhook_requests_total` | counter | `repo` | Git webhook requests received | `util/webhook/webhook.go` (default registry) |
| `argocd_webhook_store_cache_attempts_total` | counter | `repo`, `successful` | Attempts to reuse cached manifests for the new revision after a webhook | same |
| `argocd_webhook_handlers_in_flight` | gauge | none | Webhook `HandleEvent` calls in progress | same |
| `grpc_server_*` | see below | | gRPC API metrics | `server/server.go`, `newGRPCServer` |

Proxy extensions: [[03 - UI Extensions and Proxy Extensions]]. Webhooks: [[12 - Reconciliation Timing and Webhooks]].

## Repo server

Explained in [[03 - Argo CD Metrics and Alerting]], [[04 - The Repo Server]] and [[05 - Manifest Generation at Scale]].

| Metric | Type | Labels | Meaning | Source |
|---|---|---|---|---|
| `argocd_git_request_total` | counter | `repo`, `request_type` (`fetch`, `ls-remote`) | Git operations | `reposerver/metrics/metrics.go`, `IncGitRequest` |
| `argocd_git_request_duration_seconds` | histogram, 0.1 to 20 s | `repo`, `request_type` | Git latency | `ObserveGitRequestDuration` |
| `argocd_git_fetch_fail_total` | counter | `repo`, `revision` | Failed fetches | `IncGitFetchFail` |
| `argocd_git_lsremote_fail_total` | counter | `repo`, `revision` | Failed `ls-remote` (revision resolution) | `IncGitLsRemoteFail` |
| `argocd_repo_pending_request_total` | gauge | `repo` | Requests waiting for a repository lock | `IncPendingRepoRequest`, `DecPendingRepoRequest` |
| `argocd_repo_parallelism_wait_duration_seconds` | histogram, 0.1 to 120 s | none | Time waiting for the `--parallelismlimit` semaphore, including failed waits | `ObserveParallelismWaitDuration` |
| `argocd_oci_request_total` | counter | `repo`, `request_type` (`extract`, `resolve-revision`, `digest-metadata`, `get-tags`, `test-repo`) | OCI operations | `IncOCIRequest`; `reposerver/metrics/ocihandlers.go` |
| `argocd_oci_request_duration_seconds` | histogram, 0.1 to 20 s | `repo`, `request_type` | OCI latency | same |
| `argocd_oci_extract_fail_total`, `argocd_oci_resolve_revision_fail_total`, `argocd_oci_digest_metadata_fail_total` | counter | `repo`, `revision` | OCI failures | `NewMetricsServer` |
| `argocd_oci_get_tags_fail_total`, `argocd_oci_test_repo_fail_total` | counter | `repo` | OCI failures | same |
| `argocd_redis_request_total` | counter | `initiator`, `command`, `failed` | Redis calls | `IncRedisRequest` |
| `argocd_redis_request_duration_seconds` | histogram, 0.1 to 2 s | `initiator` | Redis latency (note `_seconds`; the controller and API server omit it) | `ObserveRedisRequestDuration` |
| `grpc_server_*` | see below | | gRPC metrics for manifest generation calls | `reposerver/server.go`, `NewServer` |

OCI sources: [[05 - OCI Sources]].

## Commit server

Source Hydrator (Beta). Explained in [[08 - The Commit Server]].

| Metric | Type | Labels | Meaning | Source |
|---|---|---|---|---|
| `argocd_commitserver_commit_pending_request_total` | gauge | `repo` | Commit requests in progress | `commitserver/metrics/metrics.go` |
| `argocd_commitserver_commit_request_total` | counter | `repo`, `response_type` (`success`, `failure`) | Commit requests handled | same |
| `argocd_commitserver_commit_request_duration_seconds` | histogram, 0.1 to 20 s | `repo`, `response_type` | Commit request latency | same |
| `argocd_commitserver_git_request_total` | counter | `repo`, `request_type` (`ls-remote`, `fetch`, `push`) | Git operations | same |
| `argocd_commitserver_git_request_duration_seconds` | histogram, 0.1 to 20 s | `repo`, `request_type` | Git latency | same |
| `argocd_commitserver_userinfo_request_duration_seconds` | histogram, 0.1 to 20 s | `repo`, `credential_type` | Time to look up the commit author identity | same |
| `argocd_commitserver_signing_failure_total` | counter | `repo`, `reason` (`commit`, `verify`, `bad_status`, `wrong_key`) | Hydrated-commit signing failures; the help text says a non-zero rate means signing is on but commits are not pushed | same |

## ApplicationSet controller

Explained in [[03 - Argo CD Metrics and Alerting]] and [[01 - ApplicationSet Controller Architecture]].

| Metric | Type | Labels | Meaning | Source |
|---|---|---|---|---|
| `argocd_appset_info` | gauge | `namespace`, `name`, `resource_update_status` | `1`; the status is the `reason` of the `ResourcesUpToDate` condition, or `Unknown` | `applicationset/metrics/metrics.go`, `collectAppset` |
| `argocd_appset_owned_applications` | gauge | `namespace`, `name` | `len(status.resources)` | `collectAppset` |
| `argocd_appset_labels` | gauge | `namespace`, `name`, `label_<name>` | `1`; only with `--metrics-applicationset-labels` | `newAppsetCollector` |
| `argocd_appset_reconcile` | histogram, Prometheus default buckets | `namespace`, `name` | Reconcile duration | `NewApplicationsetMetrics` |
| `argocd_appset_progressive_sync_app_status` | gauge | `namespace`, `name`, `step`, `progressiveStatus` | Applications per step and status (Beta) | same |
| `argocd_appset_progressive_sync_syncs_triggered_total` | counter | `namespace`, `name`, `step` | Syncs triggered by progressive sync | same |
| `argocd_appset_progressive_sync_detection_to_trigger_seconds` | histogram, 0.05, 0.1, 0.15, 0.5, 1, 5 s | `namespace`, `name` | Time from detecting Applications to sync to triggering the sync | same |
| `argocd_appset_app_refresh_total` | counter | `namespace`, `name` | Application refreshes triggered for progressive sync | same |

Progressive syncs: [[07 - Progressive Syncs]].

### GitHub API metrics (only with `--enable-github-api-metrics`)

Env `ARGOCD_APPLICATIONSET_CONTROLLER_ENABLE_GITHUB_API_METRICS`, default `false`. Used by the GitHub SCM provider and pull request generators ([[03 - SCM Provider, Pull Request and Other Generators]]). Source: `applicationset/services/github_metrics.go`.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `argocd_github_api_requests_total` | counter | `method`, `endpoint`, `status`, `appset_namespace`, `appset_name` | GitHub API requests |
| `argocd_github_api_request_duration_seconds` | histogram, default buckets | `method`, `endpoint`, `appset_namespace`, `appset_name` | GitHub API latency |
| `argocd_github_api_rate_limit_remaining` | gauge | `endpoint`, `appset_namespace`, `appset_name`, `resource` | Requests left in the window |
| `argocd_github_api_rate_limit_limit` | gauge | same | Requests allowed per hour |
| `argocd_github_api_rate_limit_used` | gauge | same | Requests used in the window |
| `argocd_github_api_rate_limit_reset_seconds` | gauge | same | Seconds until the window resets |

## Notifications controller

Created by `NewMetricsRegistry("argocd")` in notifications-engine `pkg/controller/metrics.go` (commit `0cff13b8a717`, pinned in `argo-cd`'s `go.mod`). Explained in [[02 - Notifications Internals and Troubleshooting]].

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `argocd_notifications_deliveries_total` | counter | `trigger`, `service`, `succeeded` | Notifications sent, by success |
| `argocd_notifications_trigger_eval_total` | counter | `name`, `triggered` | Trigger evaluations, by result |

## Shared families

### gRPC server metrics (API server, repo server)

From go-grpc-middleware `providers/prometheus` v1.1.0 (`server_metrics.go`, `NewServerMetrics`). The API server pre-creates series for every method (`InitializeMetrics` in `server/server.go`); the repo server does not, so its series appear after the first call.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `grpc_server_started_total` | counter | `grpc_type`, `grpc_service`, `grpc_method` | RPCs started |
| `grpc_server_handled_total` | counter | `grpc_type`, `grpc_service`, `grpc_method`, `grpc_code` | RPCs completed, by status code |
| `grpc_server_msg_received_total` | counter | `grpc_type`, `grpc_service`, `grpc_method` | Stream messages received |
| `grpc_server_msg_sent_total` | counter | same | Stream messages sent |
| `grpc_server_handling_seconds` | histogram, default buckets | same | Only when `ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM=true` (`common.EnvEnableGRPCTimeHistogramEnv`; default `false`) |

### Workqueue metrics (controller-runtime v0.24.1)

controller-runtime's `pkg/internal/metrics` registers these in its `init` and becomes client-go's workqueue metrics provider. They are served by the application controller and the ApplicationSet controller. Labels `name` and `controller` both carry the queue name. The application controller's queues are `app_reconciliation_queue`, `app_operation_processing_queue`, `project_reconciliation_queue`, `app_hydration_queue` and `manifest_hydration_queue` (`controller/appcontroller.go`). Tuning: [[06 - Performance Tuning]].

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `workqueue_depth` | gauge | `name`, `controller`, `priority` | Items waiting |
| `workqueue_adds_total` | counter | `name`, `controller` | Items added |
| `workqueue_queue_duration_seconds` | histogram | `name`, `controller` | Time an item waited |
| `workqueue_work_duration_seconds` | histogram | `name`, `controller` | Time processing took |
| `workqueue_unfinished_work_seconds` | gauge | `name`, `controller` | Work in progress not yet observed by `work_duration` |
| `workqueue_longest_running_processor_seconds` | gauge | `name`, `controller` | Longest running processor |
| `workqueue_retries_total` | counter | `name`, `controller` | Rate-limited re-queues |

controller-runtime also registers `rest_client_requests_total`, but Argo CD's `RegisterWithClientGo` replaces client-go's request-result hook with `argocd_kubectl_requests_total`, so that controller-runtime counter receives no observations in these processes.

## Where the code differs from `metrics.md`

| `docs/operator-manual/metrics.md` at v3.6.3 | Code at v3.6.3 |
|---|---|
| Does not list `argocd_info`, `argocd_cluster_labels`, `argocd_git_lsremote_fail_total`, `argocd_commitserver_signing_failure_total` or the three `argocd_webhook_*` metrics | All are registered (sources above) |
| Says the gRPC metrics need `ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM=true` | The gRPC counters are always registered; the variable adds only `grpc_server_handling_seconds` |
| | The `--metrics-applicationset-labels` help text names `argocd_applicationset_labels`; the metric is `argocd_appset_labels` |
| | The Redis duration histogram is `argocd_redis_request_duration` on the controller and API server but `argocd_redis_request_duration_seconds` on the repo server |

## Sources

- `argo-cd` v3.6.3: `controller/metrics/metrics.go`, `controller/metrics/clustercollector.go`, `controller/appcontroller.go` (`processAppRefreshQueueItem`, `getResourceTree`, queue names, `canProcessAppWithDestination`)
- `argo-cd` v3.6.3: `server/metrics/metrics.go`, `server/server.go` (`newGRPCServer`, `enableGRPCTimeHistogram`), `server/session/session.go`, `util/webhook/webhook.go`
- `argo-cd` v3.6.3: `reposerver/metrics/metrics.go`, `reposerver/metrics/ocihandlers.go`, `reposerver/server.go`
- `argo-cd` v3.6.3: `commitserver/metrics/metrics.go`
- `argo-cd` v3.6.3: `applicationset/metrics/metrics.go`, `applicationset/services/github_metrics.go`
- `argo-cd` v3.6.3: `util/metrics/kubectl/kubectl_metrics.go`, `cmpserver/server.go`, `common/common.go` (`DefaultPort*`, `EnvEnableGRPCTimeHistogramEnv`)
- `argo-cd` v3.6.3: `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `cmd/argocd-server/commands/argocd_server.go`, `cmd/argocd-repo-server/commands/argocd_repo_server.go`, `cmd/argocd-commit-server/commands/argocd_commit_server.go`, `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, `cmd/argocd-notification/commands/argocd_notification.go`
- `argo-cd` v3.6.3 docs: `docs/operator-manual/metrics.md`, `docs/operator-manual/feature-maturity.md`
- notifications-engine at commit `0cff13b8a717`: `pkg/controller/metrics.go`
- go-grpc-middleware `providers/prometheus` v1.1.0: `providers/prometheus/server_metrics.go` (https://github.com/grpc-ecosystem/go-grpc-middleware/tree/providers/prometheus/v1.1.0, read 2026-11-30)
- controller-runtime v0.24.1 (version from `argo-cd` `go.mod`): `pkg/internal/metrics/workqueue.go`, `pkg/metrics/workqueue.go`, `pkg/metrics/client_go_adapter.go`, `pkg/metrics/registry.go` (fetched copies, read 2026-11-30)

**Next:** [[06 - Rollouts, Workflows and Events Quick Reference]]
