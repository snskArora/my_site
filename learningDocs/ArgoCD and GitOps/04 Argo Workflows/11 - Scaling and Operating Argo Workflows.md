#argocd #workflows #scaling #observability #troubleshooting

# Scaling and operating Argo Workflows

> [!abstract] What you will learn
> - Why the workflow controller scales only vertically, how leader election works at v4.1.7, and why the docs recommend a single replica without leader election for most installations.
> - What fills the controller's memory, and why workflow TTLs, retention, pod GC and the archive are capacity planning, not housekeeping.
> - The throughput controls: worker counts, Kubernetes client QPS and burst, the pod-creation rate limiter, the requeue delay, parallelism, and sharding with instance IDs or namespaced installs.
> - The workflow archive and node-status offloading: what each stores, how the controller writes them, how they are garbage-collected, and how compression changed in v4.1.
> - Controller metrics, custom workflow and template metrics, OpenTelemetry, tracing (Beta) and logs, with the names verified in source.
> - How to upgrade within v4 and from v3, and what a disaster-recovery plan has to cover.

## The problem

Ravi's Argo Workflows installation from [[01 - Workflow Concepts and Architecture]] has been in production for three months. Asha's CI runs a few hundred Workflows a day, the data team runs a nightly fan-out of two thousand pods, and the UI from [[10 - The Argo Server]] is popular. Then the symptoms begin. The controller pod is OOM-killed (killed by the kernel for exceeding its memory limit) every few days. Short steps take tens of seconds to follow each other. A large nightly run fails with "workflow is longer than maximum allowed size". Nobody can find last month's failed run, because it was deleted. And when Ravi asks what the plan is if the cluster is lost, nobody knows what state would need restoring.

All of these come from the same fact: the controller is one process that keeps every Workflow it can see in memory, reconciles them through a handful of queues, and writes their whole execution record into a single Kubernetes object. This chapter is the operator's view of that process: how to keep it available, how to size it, how to keep the data it holds small, where history goes, how to watch it, and how to upgrade and recover it.

## One active controller: HA and leader election

The scaling page is blunt: "You cannot horizontally scale the controller." Only one controller process works on a given set of Workflows at a time. You can scale it vertically (CPU, memory, more worker goroutines), split the cluster between several controllers (sharding, below), or run a hot standby.

**Leader election.** Unless `LEADER_ELECTION_DISABLE=true`, `cmd/workflow-controller/main.go` requires `LEADER_ELECTION_IDENTITY` (the shipped Deployment sets it to the pod name) and runs client-go leader election on a Lease named `workflow-controller`, or `workflow-controller-<instanceID>` with an instance ID, in the controller's namespace. The lease duration is 15 s, the renew deadline 10 s and the retry period 5 s (`LEADER_ELECTION_LEASE_DURATION`, `LEADER_ELECTION_RENEW_DEADLINE`, `LEADER_ELECTION_RETRY_PERIOD`). `ReleaseOnCancel` is false, so a leader that shuts down does not hand the lease over; a standby takes it when it expires. A standby serves a dummy metrics endpoint that answers 200 with no data. When a replica becomes leader it stops the dummy server, calls `wfController.Run` and serves real metrics. When it loses the lease, `OnStoppedLeading` cancels the process context, the process exits, and Kubernetes restarts it as a standby.

```mermaid
flowchart LR
    S["Process starts"] --> D{"LEADER_ELECTION_DISABLE=true?"}
    D -->|"yes"| R["Run immediately, real metrics, is_leader=1"]
    D -->|"no"| W["Standby: dummy metrics, try Lease every 5s"]
    W -->|"acquires Lease"| L["Leader: Run, real metrics"]
    L -->|"cannot renew within 10s"| X["OnStoppedLeading: cancel context, process exits"]
    X --> S
```

`Run` reloads the ConfigMap first, because a standby's copy may be stale, then runs database migrations "after leader election", then starts the informers. Nothing is lost on failover: all execution state is in the Workflow objects and their pods, and the new leader rebuilds its caches from the API server before its workers start.

**One replica or two?** `docs/high-availability.md` recommends "a single replica of the Workflow Controller ... for most use cases", because re-creating a pod is often faster than a standby winning an election under load, and a standby reserves resources that do nothing. Leader election also needs frequent API calls, and if the API server is too slow to answer within the 10 s renew deadline at scale, the leader steps down and the controller is disrupted. With a single replica the page says to set `LEADER_ELECTION_DISABLE=true`, use the shipped `workflow-controller` PriorityClass (value 1000000 in `manifests/base/workflow-controller/workflow-controller-priorityclass.yaml`), and set the Deployment strategy to `Recreate`.

> [!danger] No leader election means no surge
> The default `RollingUpdate` strategy with `maxSurge: 25%` rounds up to one extra pod, so during every rollout two controllers without leader election reconcile the same Workflows. The HA page lists the result: duplicated pod creation, clobbered status updates, and diverging caches. `Recreate` costs a few seconds of controller downtime per rollout; running Workflows keep executing meanwhile. With leader election on, `RollingUpdate` is safe because the surging pod waits for the lease.

**Liveness.** The controller serves `/healthz` on port 6060, and the shipped Deployment probes it every 60 s with three failures allowed (`manifests/base/workflow-controller/workflow-controller-deployment.yaml`). `Healthz` (`workflow/controller/healthz.go`) only checks on the leader: it fails if Workflows without a phase label are older than `HEALTHZ_AGE` (5 min) and none made progress since the previous check. A standby always reports healthy.

**The Argo Server is different.** It is stateless and horizontally scalable; run at least two replicas, typically three, to avoid dropping API and webhook requests ([[10 - The Argo Server]]).

## What fills the controller's memory

`docs/cost-optimisation.md` states the rule: "The workflow controller's memory and CPU needs increase linearly with the number of workflows in your cluster, including completed ones, and the number of pods that haven't completed."

The code shows why. The Workflow informer lists and watches every Workflow with the controller's instance ID label in its scope, completed or not (`tweakListRequestListOptions` filters only on instance ID), and keeps them in memory. The work queue skips completed ones, but the cache still holds them, and the TTL and retention collectors watch them there. The pod informer only watches pods labelled `workflows.argoproj.io/completed=false`, so a pod drops out of memory once it is labelled completed or deleted. Since v4.1, `managedFields` are stripped from cached objects, which the upgrade note estimates at about 20% of an object's memory (`docs/upgrading.md`).

So the levers on controller memory are:

| Lever | Effect | Where |
|---|---|---|
| `ttlStrategy` | Deletes completed Workflows after a delay | Per Workflow, template, or `workflowDefaults` |
| `retentionPolicy` | Keeps at most N Succeeded, Failed and Error Workflows | Controller ConfigMap |
| CronWorkflow history limits | Keep N successful and failed runs per CronWorkflow | [[06 - WorkflowTemplates and CronWorkflows]] |
| `podGC` | Deletes or labels completed pods | Per Workflow or `workflowDefaults` |
| `activeDeadlineSeconds` | Ends Workflows that would otherwise run forever | Per Workflow or `workflowDefaults` |
| Workflow archive | Keeps history in a database so you can delete Workflows from the cluster | `persistence.archive` |

## Garbage collection

### Workflow TTL

`ttlStrategy` has three fields, all in seconds after `status.finishedAt`. The TTL controller (`workflow/gccontroller/gc_controller.go`, function `ttl`) picks the first that applies:

1. `secondsAfterFailure`, if the phase is `Failed`;
2. `secondsAfterSuccess`, if the phase is `Succeeded`;
3. `secondsAfterCompletion`, for any completed phase.

`WorkflowStatus.Failed()` is true only for `Failed`, not for `Error` (`workflow_types.go`). A Workflow that ends in `Error` with only `secondsAfterSuccess` and `secondsAfterFailure` set therefore has no TTL and is never deleted. Always set `secondsAfterCompletion` as the catch-all.

The strategy comes from the Workflow's spec if set, else from the stored WorkflowTemplate spec (`Workflow.GetTTLStrategy`), and `workflowDefaults` in the ConfigMap fill it for Workflows that set nothing ([[06 - WorkflowTemplates and CronWorkflows]] covers the merge). The collector queues each eligible Workflow with `AddAfter(remaining + 1s)`, logs "Queueing workflow for delete due to TTL", and `--workflow-ttl-workers` (default 4) delete them. Before deleting it re-checks the Workflow in the cache and skips it with "Workflow is not completed due to a retry operation, ignore deletion" if `argo retry` has made it run again.

Both the TTL and retention handlers only consider Workflows that `common.IsDone` accepts: completed, not being deleted, and with an archiving status other than `Pending`. **With the archive on, a Workflow is not TTL-deleted until it has been archived.** If the database is down, completed Workflows accumulate in the cluster instead of being lost.

### Retention by count

`retentionPolicy` in the controller ConfigMap keeps at most `completed` Succeeded, `failed` Failed and `errored` Error Workflows (`config/retention_policy.go`). The collector keeps a heap per phase ordered by age and queues the oldest beyond the limit for deletion, logging "Queueing workflow for delete due to max retention", at most one every 50 ms. It is read when the collector starts, so changing it needs a controller restart.

### Pod GC

Pods are not deleted by default ("By default, Argo doesn't delete pods", `docs/cost-optimisation.md`). `podGC.strategy` chooses when (`determinePodCleanupAction` in `workflow/controller/pod/cleanup.go`):

| Strategy | Deletes a pod when |
|---|---|
| unset | Never; pods are labelled completed so they leave the informer |
| `OnPodCompletion` | The pod's node finishes, whatever the result |
| `OnPodSuccess` | The pod succeeded; failed pods are kept |
| `OnWorkflowCompletion` | The Workflow completes |
| `OnWorkflowSuccess` | The Workflow succeeds; all pods of a failed Workflow are kept |

`podGC.labelSelector` limits deletion to matching pods; non-matching pods are labelled completed and kept. `podGC.deleteDelayDuration` delays deletion; when unset, the ConfigMap's `podGCDeleteDelayDuration` applies, default 5 s (`GetPodGCDeleteDelayDuration`). `podGCGracePeriodSeconds` in the ConfigMap sets the deletion grace period. Deletions are done by `--pod-cleanup-workers` (default 4) from the `pod_cleanup_queue`. Pods are only considered once their node has finished and its task result is synced (`NodePhase.Fulfilled` with `TaskResultSynced`), so pod GC does not race output collection.

Deleting pods deletes their logs. Keep logs by archiving them to the artifact repository (`archiveLogs`, [[05 - Artifacts and Artifact Repositories]]); the UI then reads them from there.

### Offload and archive collectors

Two more periodic collectors start with the controller (`workflowGarbageCollector` and `archivedWorkflowGarbageCollector` in `workflow/controller/controller.go`):

- Every `WORKFLOW_GC_PERIOD` (default 5 min), if offloading is enabled, it deletes offloaded node-status records older than `OFFLOAD_NODE_STATUS_TTL` (default 5 min) that are not the live version of a current Workflow.
- Every `ARCHIVED_WORKFLOW_GC_PERIOD` (default 24 h), if the archive is enabled and `archiveTTL` is set, it deletes archived Workflows whose `finishedat` is older than the TTL. The first run happens only after one full period. It decides at start-up whether to run and logs "you must restart the controller if you enable this" otherwise.

## Throughput: workers, rate limits and the requeue delay

The controller's pace is set by a handful of controls, mostly covered in [[01 - Workflow Concepts and Architecture]] (the reconcile loop) and [[08 - Synchronization, Parallelism and Workflow Restrictions]] (parallelism). In one place:

| Control | Default | What it limits | When to change |
|---|---|---|---|
| `--workflow-workers` | 32 | Workflows reconciled concurrently (one worker per Workflow at a time) | Many Workflows, `workflow_queue` depth growing, CPU available |
| `--workflow-ttl-workers` | 4 | TTL and retention deletions | `workflow_ttl_queue` growing |
| `--pod-cleanup-workers` | 4 | Pod GC | `pod_cleanup_queue` growing |
| `--cron-workflow-workers` | 8 | CronWorkflow processing | Crons firing late |
| `--workflow-archive-workers` | 8 | Archive writes | `workflow_archive_queue` growing |
| `--qps` / `--burst` | 20 / 30 | All Kubernetes API calls from the controller (client-go rate limiter) | Logs show "Waited for ... due to client-side throttling" and the API server has headroom |
| `resourceRateLimit` (`limit`, `burst`) | Unlimited (`GetResourceRateLimit`) | Pod creations only, not ConfigMaps or PVCs | Big fan-outs flood the API server |
| `DEFAULT_REQUEUE_TIME` | 10 s | Delay between reconciles of the same Workflow | Lower for short steps; `docs/running-at-massive-scale.md` suggests `1m` to relieve the API server and database for long steps |
| `MAX_OPERATION_TIME` | 30 s | Time budget of one reconcile | Rarely |
| `parallelism`, `namespaceParallelism` | Unlimited | Running Workflows cluster-wide and per namespace; both hot-reload since v4.1 | Protect the cluster from bursts |

Every flag can also be set as an `ARGO_`-prefixed environment variable (`ARGO_QPS`, `ARGO_WORKFLOW_WORKERS`).

A pod creation over `resourceRateLimit` is not an error: `reserveRateLimiter` refuses it, the node is marked `Pending` with "resource creation rate-limit reached", and the Workflow is requeued (`requeueIfTransientErr`). The v4.1 histograms `client_rate_limiter_latency` and `resource_rate_limiter_latency` show how long each limiter is holding work back.

**Sharding.** When one controller is not enough, split the work (`docs/scaling.md`): run one namespaced install per namespace (`--namespaced`), or several controllers with different `instanceID` values, each processing only objects labelled `workflows.argoproj.io/controller-instanceid: <id>`. Both divide Workflows between controllers; neither lets two controllers share one Workflow.

## The workflow archive

The archive (v2.5 and later) keeps completed Workflows in PostgreSQL (9.4 or later), MySQL (5.7.8 or later) or MariaDB (10.2 or later) so they can be deleted from the cluster and still be browsed in the UI and with `argo archive`. It stores the whole Workflow object, including status and node tree, but not pod logs (`docs/workflow-archive.md`).

**Configuration.** Set `persistence` in the controller ConfigMap with the database connection, and `archive: true`. The database credentials Secret must be in the controller's namespace. Since v4.1 PostgreSQL can authenticate with short-lived cloud tokens instead of a password (`azureToken` for Microsoft Entra ID, `awsRDSToken` for AWS RDS IAM, which requires `ssl: true`), for the archive, offload and synchronization databases alike. Other options:

| Field | Meaning |
|---|---|
| `archiveLabelSelector` | Archive only Workflows whose labels match; default everything (`GetArchiveLabelSelector`) |
| `archiveTTL` | Delete archived Workflows older than this; default never. Parsed by `config.TTL`, which accepts a single integer with one unit: `180d`, `12h`, `30m`, `10s`. A compound value such as `1d12h` fails to parse |
| `clusterName` | Written into every row; default `default`. Use a unique value per cluster sharing a database |
| `skipMigration` | Do not run schema migrations at start-up |
| `connectionPool` | `maxIdleConns`, `maxOpenConns`, `connMaxLifetime` |
| `reconnectionConfig` | Retries when a query fails with a network error (v4.1 "Reconnect and retry queries") |
| `connectionTimeoutSeconds` | Connection timeout, default 5 s |
| `postgresql.tableName` / `mysql.tableName` | Required; names the node-status offload table (`GetTableName` errors with "TableName is empty"). The archive tables have fixed names |

The migration creates `argo_workflows` (the offload table, by the documented name), `argo_archived_workflows`, `argo_archived_workflows_labels` and `schema_history`. Every controller start with persistence runs the migrations; a failed migration stops the controller from starting. The exact SQL of every step is in `docs/database-migrations.md`.

**How a Workflow gets archived.** When `markWorkflowPhase` sets a terminal phase and the archive is enabled, the Workflow is labelled `workflows.argoproj.io/workflow-archiving-status: Pending` if it matches the selector; otherwise the controller logs "Doesn't match with archive label selector. Skipping Archive". An informer handler queues Workflows with both `completed=true` and `Pending` onto `workflow_archive_queue`. An archive worker (`processNextArchiveItem`) takes the key lock, rejects stale cache copies and Workflows that `argo retry` reset, hydrates offloaded nodes, and calls `ArchiveWorkflow`, which deletes any existing row for the UID and inserts the Workflow JSON and its labels in one transaction. It then patches the label to `Archived`. A failure logs "failed to archive workflow, requeuing" and retries with backoff, and as above, TTL deletion waits.

```mermaid
sequenceDiagram
    participant OP as operate / markWorkflowPhase
    participant K as Kubernetes API
    participant AQ as workflow_archive_queue
    participant AW as archive worker
    participant DB as Database
    participant GC as TTL collector
    OP->>K: "phase Succeeded, completed=true, archiving-status=Pending"
    K->>AQ: "informer event, both labels set"
    AQ->>AW: "namespace/name"
    AW->>AW: "key lock, stale check, hydrate nodes"
    AW->>DB: "delete row by uid, insert workflow JSON and labels"
    AW->>K: "patch archiving-status=Archived"
    K->>GC: "IsDone now true, queue after TTL"
    GC->>K: "delete Workflow"
```

**Reading the archive.** Only the Argo Server reads it for users. The server always opens the archive and offload repositories when `persistence` is configured, even if the controller's `archive` is false, "so you can disable the archiving - and still read old records" (`server/apiserver/argoserver.go`). `GET /api/v1/workflows/{namespace}` merges live and archived Workflows, and the UI and `argo archive list|get|delete|resubmit|retry` use the archive endpoints. Since v4.1 the archive CLI commands accept a name as well as a UID. Because the archive is a database the server reads with its own credentials, authorization is the server's `SelfSubjectAccessReview` checks, and bugs there have been advisories: GHSA-q65w-j2vp-47c4 (cross-namespace archive listing with a `metadata.namespace!=` field selector, v4.1.0 to before v4.1.4) and GHSA-m3m4-54f5-4wj2 (archived Workflow names enumerable through 404 versus 403 responses, fixed in v4.1.4 and v4.0.12). Run v4.1.4 or later.

The archive is also used to estimate durations of new Workflows from earlier runs (`SKIP_WORKFLOW_DURATION_ESTIMATION`, `WORKFLOW_ESTIMATION_DB_QUERY_TIMEOUT_SECONDS`, default 5 s). Do not confuse it with `archiveLogs`, which stores pod logs as artifacts.

## Large Workflows: compression and offloading

A Workflow is one Kubernetes object, and etcd rejects objects over about 1 MB. Every node adds to `status.nodes`. `persistUpdates` calls `hydrator.Dehydrate`, which handles growth in two stages (`workflow/hydrator/hydrator.go`, `workflow/packer/packer.go`):

1. **Compression.** If the serialised Workflow exceeds `MAX_WORKFLOW_SIZE` (default 1 MiB), the nodes are compressed into `status.compressedNodes`. If it is still too large, packer returns "workflow is longer than maximum allowed size. compressed size ... > maxSize ...".
2. **Offloading.** If `persistence.nodeStatusOffLoad: true`, the nodes are written to the offload table instead, and the Workflow keeps only `status.offloadNodeStatusVersion`, an FNV hash of the node JSON. Each changed node tree is a new row; old versions are removed by the 5-minute collector above. Without offloading the write fails with "offload node status is not supported" (`ErrOffloadNotSupported`).

`ALWAYS_OFFLOAD_NODE_STATUS=true` skips compression and always offloads, mostly for testing. Every reconcile of an offloaded Workflow reads the nodes from the database and writes a new version when they change, which is why the massive-scale page warns of an "Overwhelmed Database" and suggests a longer `DEFAULT_REQUEUE_TIME` for long steps.

**v4.1 compression algorithms.** `WORKFLOW_COMPRESSION_ALGORITHM` selects `gzip` (default), `zstd` or `brotli`, and `WORKFLOW_COMPRESSION_LEVEL` the level. Decompression auto-detects the algorithm. `docs/offloading-large-workflows.md` measured `zstd` level 3 and `brotli` level 9 as raising "the effective node-count ceiling before offloading is required by roughly 20% and 50%", on synthetic data, and warns against `brotli` 11, which is about 80 times slower than level 9 while the controller recompresses on every update.

> [!warning] Compression and downgrades
> Argo versions without the new algorithms, and any tooling that gunzips `status.compressedNodes` itself, cannot read Workflows written with `zstd` or `brotli`. Switch only after every component (controller, server, CLI) runs v4.1 or later, and know that a downgrade leaves in-flight large Workflows unreadable.

What clients can read: the CLI in its default Kubernetes API mode cannot hydrate offloaded nodes ("Large workflows and the workflow archive are not supported", `docs/cli/argo.md`); use the Argo Server. The FAQ entry "Failed to submit workflow: etcdserver: request is too large" means the submitted manifest itself is too big, and its fix is the same: submit through the Argo Server. Before reaching for offloading, shrink the Workflow: loops over a parameter list instead of many near-identical templates, `templateDefaults`, WorkflowTemplates, or a workflow of workflows. Since v3.7 container arguments over 128 KB are moved to a ConfigMap automatically, and a single argument over 128 KB becomes `@/tmp/argo_arg_N.txt`, which the program must know how to read.

## Observability

### Controller metrics

The leader serves Prometheus metrics on port 9090 at `/metrics`, names prefixed `argo_workflows_`, with no `_total` or unit suffixes added (the exporter uses `UnderscoreEscapingWithoutSuffixes`, `util/telemetry/exporter_prometheus.go`). Three details trip people up:

- **TLS by default.** `metricsConfig.secure` defaults to true (`GetSecure(true)` in `getMetricsServerConfig`), so the endpoint serves HTTPS with a self-signed certificate generated at start-up. Scrape with `scheme: https` and skip verification, or set `secure: false`.
- **No Service is installed.** `docs/telemetry-configuration.md`: "A metrics service is not installed as part of the installation of Argo". Create one, headless if you run a standby, so every pod is scraped and the leader is never missed.
- **Standbys return nothing.** A standby's dummy server answers 200 with no data.

`metricsConfig` also sets `enabled`, `path`, `port`, `ignoreErrors`, `metricsTTL` (how long unchanged custom metrics are kept; default never, and histograms are never cleared), `temporality` for OpenTelemetry, and `modifiers`, which can disable a metric, drop attributes to reduce cardinality, or change histogram buckets.

The metrics that matter most for operating the controller (`docs/metrics.md`):

| Metric | Type | Watch for |
|---|---|---|
| `is_leader` | Gauge | No pod reporting 1: no active controller |
| `queue_depth_gauge{queue_name}` | Gauge | Growth on any queue: "the workflow controller is not keeping up" |
| `queue_latency`, `queue_duration` | Histograms | Time waiting in, and being processed from, each queue |
| `workers_busy_count{worker_type}` | Gauge | Workers saturated |
| `operation_duration_seconds` | Histogram | Reconciles approaching `MAX_OPERATION_TIME` |
| `gauge{phase}` | Gauge | Workflows per phase; a large `Succeeded` plus `Failed` count means GC is not keeping up |
| `pods_gauge{phase}`, `pod_pending_count{reason,namespace}` | Gauge, counter | Pods stuck pending and why |
| `workflow_condition{type="PodRunning"}` | Gauge | Workflows with running pods |
| `error_count{cause}` | Counter | `OperationPanic`, `CronWorkflowSubmissionError`, `CronWorkflowSpecError` |
| `pod_missing` | Counter | Pods deleted behind the controller's back, usually under heavy load |
| `k8s_request_duration{kind,verb,status_code}` | Histogram | API latency and 429s or 5xx from the API server |
| `client_rate_limiter_latency`, `resource_rate_limiter_latency` | Histograms (v4.1) | Time held back by `--qps`/`--burst` and by `resourceRateLimit` |
| `locks_held`, `locks_pending`, `locks_taken_total` | Gauges, counter (v4.1) | Unreleased mutexes or semaphores ([[08 - Synchronization, Parallelism and Workflow Restrictions]]) |
| `deprecated_feature{feature}` | Counter | Use of features removed or due for removal; check before upgrading |
| `log_messages{level}` | Counter | Rising `error` rate |
| `total_count{phase,namespace}`, `workflowtemplate_triggered_total`, `workflowtemplate_runtime`, `cronworkflows_triggered_total` | Counters, histogram | Throughput by namespace and template |
| `version` | Gauge | Which build is running |

The metrics page maps them to the four golden signals: latency `queue_latency`, traffic `gauge` and `queue_depth_gauge`, errors `error_count`, saturation `workers_busy_count` and `workflow_condition`.

### Custom metrics in Workflows and templates

Workflow authors can emit their own metrics, defined under `metrics.prometheus` ("for legacy reasons"; they are emitted over every active protocol) at the Workflow level or on a template (`docs/workflow-telemetry.md`). Each has a `name` (alphanumerics and `_` only, prefixed `argo_workflows_` on output), a required `help` that must be identical for every use of the name, optional `labels`, an optional `when`, and one of `gauge` (with `operation` `Set`, `Add` or `Sub`), `counter` or `histogram` (with `buckets`). Values and labels may use variables: `{{workflow.duration}}`, `{{workflow.status}}` at the Workflow level, and `{{status}}`, `{{duration}}`, `{{exitCode}}`, `{{resourcesDuration.cpu}}` and output parameters at the template level ([[04 - Parameters, Variables and Expressions]]). Metrics are emitted after the Workflow or template completes, except gauges with `realtime: true`, which update while the step runs and accept only a few variables such as `{{duration}}`.

> [!warning] `gauge.realtime` is required by the v4 full CRDs
> `Gauge.Realtime` is declared as `json:"realtime"` without `omitempty` (`workflow_types.go`), so the generated full CRD lists `realtime` and `value` as required for every gauge. The examples in `docs/workflow-telemetry.md` omit `realtime`; applied as-is against the full CRDs they are rejected at admission. Write `realtime: false` explicitly. The schema also rejects `resourcesDuration.*` variables in real-time gauges ("'resourcesDuration.*' metrics cannot be used in real-time gauges").

The page's warning is about cardinality: the name and label values form the series, so a label such as the Workflow name creates a new series per run, which Prometheus keeps until `metricsTTL` (if set) clears it from the controller. Use labels with a small, fixed set of values.

### OpenTelemetry, tracing and logs

Metrics can also be pushed with OTLP (the OpenTelemetry protocol): set `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`) on the controller; gRPC is the default and `http/protobuf` is selectable. The telemetry page calls OpenTelemetry "the recommended way of collecting metrics".

Workflow tracing is new in v4.1 and labelled Beta in `docs/tracing.md`: "it is likely to change in incompatible ways in future minor releases". It is enabled with `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, ideally set on the workflow pods too, so spans cover controller reconciliation (`reconcile_workflow`, `persist_updates`, `create_workflow_pod`, `try_acquire_lock`) and the executor (`load_artifacts`, `run_main_container`, `save_artifacts`, `save_logs`). The v4.1 feature list says to "configure the tracing section in your workflow-controller-configmap"; at v4.1.7 the controller's `Config` type has no tracing field, the tracer is built from the OTLP environment variables (`NewTracing` in `util/telemetry/tracing.go`), and the tracing page configures it only that way, so use the environment variables. Spans that cross a controller restart are incomplete.

All components log to stderr. Use `--log-format json` and `--loglevel` (`debug`, `info`, `warn`, `error`; v4 removed the other levels); the controller passes these to `argoexec` containers. `--gloglevel` raises client-go's own logging when debugging API interactions. Workflow and node phase changes are also Kubernetes events ([[01 - Workflow Concepts and Architecture]]).

## Upgrades

**Policy.** `docs/releases.md`: Argo Workflows "does not use Semantic Versioning. Minor versions may contain breaking changes", patch versions contain fixes and minor features, release branches are maintained for "the most recent two minor releases", new minors arrive roughly every six months, and "Both the `argo-server` and `argocli` should be the same version as the controller." Read `docs/upgrading.md` for every minor you cross.

**From v3 to v4** (summarised from [[01 - Workflow Concepts and Architecture]], which has the full table):

1. Fix removed fields first. v4.0 removed `schedule` in CronWorkflows, `mutex`, `semaphore` and `podPriority`. The `deprecated_feature` metric counts their use on v3.6 and v3.7, and `argo convert` rewrites old manifests.
2. Apply the full CRDs with server-side apply (`kubectl apply --server-side`); they now carry CEL validation and item limits that the API server enforces.
3. Upgrade the controller, the server and the CLI together.
4. Expect behaviour changes: v4.0.7 changed how outputs of skipped and omitted steps resolve and made `nil` output expressions fail; only four log levels remain; the Python SDK is gone in favour of Hera.

**Within v4.1.** v4.1 strips `managedFields` from caches, removes `INFORMER_WRITE_BACK`, and makes `argo archive` accept names. v4.1.2 logs every SSO user out once ([[10 - The Argo Server]]). Do not switch the compression algorithm until no component older than v4.1 remains.

**Database.** Migrations run at controller start, after leader election, and are recorded in `schema_history` (and `sync_schema_history` for the synchronization database). A failed migration keeps the controller down; the archive page's escape hatch of deleting the tables loses the archive, so back it up first. With `skipMigration: true` you must apply the steps from `docs/database-migrations.md` yourself and keep the version table accurate.

**Stay patched.** Many recent advisories were fixed only in patch releases, for example GHSA-5jv8-h7qh-rf5p / CVE-2026-40886, where a malformed `workflows.argoproj.io/pod-gc-strategy` annotation on one pod crashed the controller in a loop (fixed in v4.0.5 and v3.7.14), and GHSA-hhfc-p593-43hf, GHSA-q65w-j2vp-47c4 and GHSA-m3m4-54f5-4wj2 in v4.1.4. The massive-scale page agrees: "Upgrade to the very latest patch".

## Disaster recovery

`docs/disaster-recovery.md` is short: "We only store data in your Kubernetes cluster", back it up, for example with `kubectl get wf,cwf,cwft,wftmpl -A -o yaml > backup.yaml`, and back up any SQL persistence with the database's own tools. In practice, list the state by where it lives:

| State | Where | Back up how | Restore notes |
|---|---|---|---|
| WorkflowTemplates, ClusterWorkflowTemplates, CronWorkflows, WorkflowEventBindings | Cluster | Keep in Git and sync with Argo CD ([[01 - Declarative Setup and Self-Management]] for the pattern) | Re-sync. CronWorkflows resume their schedules |
| Controller ConfigMap, Deployments, RBAC | Cluster | Git | Re-apply before anything else |
| Database credentials, artifact repository Secrets, SSO client Secret | Cluster | Your secrets manager | Recreate before starting the controller and server |
| `sso` Secret (SSO session key) | Server namespace | Optional | If lost, the server creates a new key and every user logs in again |
| Workflow archive, offload table, synchronization tables | Database | Database backups | Restore before the controller starts so migrations see the right version |
| Artifacts and archived logs | Object storage | Bucket versioning or replication | Keys are referenced from archived Workflows |
| Live Workflows and their pods | Cluster | Not meaningfully | Treat in-flight runs as lost; resubmit from templates or with `argo archive resubmit` |

A controller restart or failover is not a disaster: running Workflows continue, because their state is in the Workflow objects. Losing the cluster loses in-flight runs and any history that was not archived, which is the strongest argument for running the archive.

## Example

Ravi's production settings: one controller replica without leader election, a PostgreSQL archive with offloading and a 90-day TTL, defaults that bound every Workflow's lifetime and pod count, a pod-creation rate limit, scraping and alerts, and a template that reports its own duration and failures.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: workflow-controller-configmap
  namespace: argo
data:
  parallelism: "200"
  namespaceParallelism: "50"
  resourceRateLimit: |
    limit: 10
    burst: 25
  podGCDeleteDelayDuration: 30s
  workflowDefaults: |
    spec:
      activeDeadlineSeconds: 28800
      ttlStrategy:
        secondsAfterSuccess: 3600
        secondsAfterFailure: 259200
        secondsAfterCompletion: 259200
      podGC:
        strategy: OnPodSuccess
      archiveLogs: true
  retentionPolicy: |
    completed: 2000
    failed: 500
    errored: 500
  persistence: |
    archive: true
    nodeStatusOffLoad: true
    archiveTTL: 90d
    clusterName: prod-eu-1
    connectionPool:
      maxIdleConns: 20
      maxOpenConns: 50
    postgresql:
      host: argo-db.example.com
      port: 5432
      database: argo
      tableName: argo_workflows
      ssl: true
      sslMode: verify-full
      userNameSecret:
        name: argo-postgres-config
        key: username
      passwordSecret:
        name: argo-postgres-config
        key: password
  metricsConfig: |
    metricsTTL: 24h
    modifiers:
      k8s_request_duration:
        histogramBuckets: [0.1, 0.5, 1.0, 5.0, 30.0]
```

The controller Deployment changes (merged onto the release manifest), the metrics Service, and the scrape and alert configuration for the Prometheus Operator:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: workflow-controller
  namespace: argo
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: workflow-controller
  template:
    metadata:
      labels:
        app: workflow-controller
    spec:
      priorityClassName: workflow-controller
      serviceAccountName: argo
      containers:
        - name: workflow-controller
          image: quay.io/argoproj/workflow-controller:v4.1.7
          command: [workflow-controller]
          args:
            - --qps=50
            - --burst=75
            - --log-format=json
          env:
            - name: LEADER_ELECTION_DISABLE
              value: "true"
            - name: WORKFLOW_COMPRESSION_ALGORITHM
              value: zstd
            - name: WORKFLOW_COMPRESSION_LEVEL
              value: "3"
          resources:
            requests:
              cpu: "2"
              memory: 4Gi
            limits:
              memory: 6Gi
---
apiVersion: v1
kind: Service
metadata:
  name: workflow-controller-metrics
  namespace: argo
  labels:
    app: workflow-controller
spec:
  clusterIP: None
  selector:
    app: workflow-controller
  ports:
    - name: metrics
      port: 9090
      targetPort: 9090
---
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: argo-workflows-controller
  namespace: argo
spec:
  selector:
    matchLabels:
      app: workflow-controller
  endpoints:
    - port: metrics
      scheme: https
      tlsConfig:
        insecureSkipVerify: true
---
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: argo-workflows-controller
  namespace: argo
spec:
  groups:
    - name: argo-workflows
      rules:
        - alert: ArgoWorkflowsNoLeader
          expr: max(argo_workflows_is_leader) < 1 or absent(argo_workflows_is_leader)
          for: 5m
        - alert: ArgoWorkflowsQueueBacklog
          expr: argo_workflows_queue_depth_gauge{queue_name="workflow_queue"} > 500
          for: 15m
        - alert: ArgoWorkflowsArchiveBacklog
          expr: argo_workflows_queue_depth_gauge{queue_name="workflow_archive_queue"} > 100
          for: 15m
        - alert: ArgoWorkflowsControllerPanics
          expr: increase(argo_workflows_error_count{cause="OperationPanic"}[15m]) > 0
        - alert: ArgoWorkflowsCompletedPilingUp
          expr: sum(argo_workflows_gauge{phase=~"Succeeded|Failed|Error"}) > 5000
          for: 1h
```

A WorkflowTemplate that emits a duration gauge per template and a failure counter per step, with labels whose values are fixed:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: nightly-etl
  namespace: data
spec:
  entrypoint: main
  metrics:
    prometheus:
      - name: nightly_etl_duration_seconds
        help: "Duration of the nightly ETL workflow"
        labels:
          - key: pipeline
            value: nightly_etl
          - key: status
            value: "{{workflow.status}}"
        gauge:
          realtime: false
          value: "{{workflow.duration}}"
  templates:
    - name: main
      steps:
        - - name: extract
            template: extract
    - name: extract
      metrics:
        prometheus:
          - name: nightly_etl_step_failures
            help: "Failed ETL steps"
            labels:
              - key: step
                value: extract
            when: "{{status}} == Failed"
            counter:
              value: "1"
      container:
        image: registry.example.com/data/etl:2.4.0
        command: [etl, extract]
```

What this achieves:

- Every Workflow ends within 8 hours, is deleted an hour after success or three days after failure or error, and loses its succeeded pods 30 s after they finish. Failed pods stay for debugging until the Workflow is deleted, and logs survive pod deletion in the artifact repository.
- No more than 2,000 succeeded Workflows exist at once, whatever their TTL. History lives in the archive for 90 days, and the TTL collector waits until each Workflow is archived.
- Node trees beyond 1 MiB are compressed with `zstd` 3, and those still too large are offloaded. All components must already be on v4.1 or later for `zstd`.
- Pod creation is capped at 10 per second with bursts of 25, and the controller may make 50 API requests per second.
- Alerts fire when nothing is leading, the queues back up, the controller panics, or completed Workflows pile up (usually a broken archive or missing TTL).

> [!info] Built from `docs/high-availability.md`, `docs/scaling.md`, `docs/running-at-massive-scale.md`, `docs/cost-optimisation.md`, `docs/default-workflow-specs.md`, `docs/workflow-archive.md`, `docs/offloading-large-workflows.md`, `docs/telemetry-configuration.md`, `docs/metrics.md`, `docs/workflow-telemetry.md` and `docs/workflow-controller-configmap.yaml` at v4.1.7. The WorkflowTemplate was validated against the v4.1.7 full CRD. The PromQL uses the exported names (`argo_workflows_` prefix, no suffixes) from `util/telemetry/exporter_prometheus.go`; thresholds are illustrative.

## Under the hood

The operational machinery in the order it runs at v4.1.7.

**1. Start-up and leadership** (`cmd/workflow-controller/main.go`, `NewRootCommand`). Flags set worker counts and client QPS and burst, also readable from `ARGO_*` variables. `/healthz` is registered on port 6060. With leader election, a dummy metrics server runs until `OnStartedLeading` cancels it, starts `wfController.Run` and the real metrics server. `OnStoppedLeading` cancels the root context and the process exits.

**2. `Run`** (`workflow/controller/controller.go`). It reloads the ConfigMap through an informer (unless `WATCH_CONTROLLER_SEMAPHORE_CONFIGMAPS=false`), runs `initDB` (migrations unless `skipMigration`), logs "Starting Workflow Controller" and "Current Worker Numbers", creates the Workflow informer (instance-ID filtered, all phases, 20-minute resync), the template, task set, artifact GC task, task result and pod informers, waits for all caches, and then starts, in this order: `workflowGarbageCollector` (offload records), `archivedWorkflowGarbageCollector`, the TTL and retention controller with `--workflow-ttl-workers`, the cron controller, the synchronization existence check, the workflow workers and the archive workers.

**3. Configuration changes** (`updateConfig` in `workflow/controller/config.go`). Each ConfigMap update rebuilds the artifact repositories, updates the throttler's parallelism and namespace parallelism, re-creates the offload repository and the archive (the database session is created once and reused, so connection changes need a restart), recomputes the archive label selector, and rebuilds the pod-creation rate limiter from `resourceRateLimit`. `retentionPolicy` and the archive collector's settings are read only when they start.

**4. Pod creation** (`workflowpod_deps.go`, `reserveRateLimiter`). Before creating a pod the operator reserves a slot from the rate limiter, records `resource_rate_limiter_latency`, and returns `ErrResourceRateLimitReached` if the slot is not immediately available, which `requeueIfTransientErr` turns into a `Pending` node and a requeue.

**5. Persisting status** (`persistUpdates`, `hydrator.Dehydrate`). If the Workflow is larger than `MAX_WORKFLOW_SIZE`, packer compresses the nodes with the configured algorithm. If still too large and offloading is on, the nodes go to the offload table with retries (up to five attempts, 1 s base, factor 2), and the Workflow keeps the version hash. Reading reverses this in `Hydrate`.

**6. Completion** (`markWorkflowPhase` in `operator.go`). A terminal phase sets `completed=true`, deletes the PDB, and, if the archive is on and the selector matches, sets `workflow-archiving-status: Pending`. Independently of completion, every successful status write ends with `queuePodsForCleanup` ("It is important that we *never* label pods as completed until we successfully updated the workflow"), which passes each pod whose node has finished to `determinePodCleanupAction`; that either queues a delayed delete or labels the pod completed.

**7. Archiving** (`processNextArchiveItem`, `archiveWorkflowAux`; `persist/sqldb/workflow_archive.go`, `ArchiveWorkflow`). As described above: key lock, stale check, label re-check, hydrate, transactional delete-and-insert by UID with label rows, then the `Archived` label patch.

**8. Deletion** (`workflow/gccontroller/gc_controller.go`). Once `common.IsDone` holds, the TTL handler queues the Workflow after its remaining TTL plus one second and the retention handler pushes it onto its phase heap. `deleteWorkflow` re-checks completion in the cache and deletes with the propagation policy from `WF_DEL_PROPAGATION_POLICY`, default `Background` (`GetDeletePropagation` in `util/util.go`). Deleting the Workflow lets Kubernetes garbage-collect the pods it owns.

**9. Periodic database clean-up.** `workflowGarbageCollector` lists old offload versions per UID, takes the Workflow's key lock, and deletes every version except the live one. `archivedWorkflowGarbageCollector` runs `DeleteExpiredWorkflows`, a single `DELETE` on rows with `finishedat` older than the TTL for this cluster name, managed namespace and instance ID, and logs "Deleted archived workflows" with `rowsAffected`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Controller OOM-killed repeatedly | Completed Workflows and their pods accumulate in the informer caches | Set `ttlStrategy` (with `secondsAfterCompletion`), `retentionPolicy` and `podGC`; delete old runs with `argo delete --completed --older 7d`; raise memory |
| Workflows in `Error` are never deleted | Only `secondsAfterSuccess` and `secondsAfterFailure` set; `Failed()` excludes `Error` | Add `secondsAfterCompletion` |
| Completed Workflows pile up although TTLs are set | Archive enabled but writes fail, so the archiving status stays `Pending` and TTL waits; logs "failed to archive workflow, requeuing" | Fix the database or its credentials; watch `workflow_archive_queue` depth |
| Controller does not start after an upgrade | Database migration failed | Restore or fix the schema; check `schema_history`; as a last resort, after a backup, follow the archive page's table-reset advice |
| Two controllers fight; duplicate pods, status conflicts | `LEADER_ELECTION_DISABLE=true` with a surging `RollingUpdate`, or more than one replica | `strategy: Recreate` and one replica, or enable leader election |
| Leader keeps changing under load | Lease renewals miss the 10 s deadline on a slow API server | One replica without leader election, or a less loaded API server; check `k8s_request_duration` |
| "Waited for ... due to client-side throttling" in logs, slow progress | `--qps`/`--burst` too low for the load | Raise them if the API server has headroom; watch `client_rate_limiter_latency` |
| Many nodes `Pending` with "resource creation rate-limit reached" | `resourceRateLimit` doing its job during a fan-out | Expected; raise `limit` and `burst` if the API server copes |
| "workflow is longer than maximum allowed size" or "offload node status is not supported" | Node status over 1 MiB even after compression, offloading off | Enable `nodeStatusOffLoad`, try `zstd` or `brotli`, or split the Workflow |
| Database CPU high, offload table growing | Every update of a large offloaded Workflow writes a new version | Longer `DEFAULT_REQUEUE_TIME` for long steps; fewer, larger nodes |
| UI cannot show an old run | Deleted by TTL or retention and not archived (archive off, or label selector excluded it) | Enable the archive; check "Doesn't match with archive label selector" in logs |
| `archiveTTL` ignored | Value such as `1d12h` that `config.TTL` cannot parse, or the controller not restarted after enabling it | Use one unit (`36h`); restart the controller |
| Prometheus shows no Argo metrics | No Service installed, HTTP scrape of the default HTTPS endpoint, or only the standby scraped | Create a headless Service; scrape with `scheme: https`; scrape all pods |
| A Workflow with a custom gauge is rejected at admission: `realtime` is required | v4 full CRDs require `gauge.realtime`; the docs examples omit it | Add `realtime: false` |
| Prometheus memory grows with each run | Custom metric labels with per-run values | Fixed label values; `metricsTTL`; modifiers to drop attributes |
| Old large Workflows unreadable after a rollback | Written with `zstd` or `brotli` by v4.1, read by an older component | Upgrade the reader, or never switch algorithms before all components are on v4.1 |
| Controller crash loop caused by one pod | GHSA-5jv8-h7qh-rf5p (malformed pod-gc annotation), on versions before v4.0.5 and v3.7.14 | Upgrade; delete the offending pod |
| Pod logs gone from the UI | Pod GC deleted the pods and logs were not archived | `archiveLogs` with an artifact repository |

## Debugging

- **Who is leading.** `kubectl -n argo get lease workflow-controller -o jsonpath='{.spec.holderIdentity}'`; controller logs show "new leader", and "Leader election is turned off. Running in single-instance mode" when disabled. The metric `argo_workflows_is_leader` is 1 on the leader.
- **Is it keeping up.** Scrape `/metrics` from the leader: `kubectl -n argo port-forward deploy/workflow-controller 9090:9090`, then `curl -sk https://localhost:9090/metrics | grep -E 'queue_depth_gauge|workers_busy_count|operation_duration_seconds_bucket'`.
- **Configuration in effect.** At start-up and on every change the controller logs "Configuration updated", then "Persistence configuration enabled", "Node status offloading is enabled" and "Workflow archiving is enabled" (or their disabled forms), and a line with `executorImage`, `managedNamespace` and `initlessPod`.
- **GC activity.** `kubectl -n argo logs deploy/workflow-controller | grep -E 'Queueing workflow for delete|Deleting garbage collected workflow|max retention'`; the archive collector logs "Performing archived workflow GC" and "Deleted archived workflows"; the offload collector logs "Deleting old offloads that are not live".
- **Archive status of a Workflow.** `kubectl -n data get wf -L workflows.argoproj.io/workflow-archiving-status`; anything stuck at `Pending` points at the database. `argo archive list -n data` lists archived runs (through the Argo Server).
- **Is a Workflow compressed or offloaded.** `kubectl -n data get wf nightly-etl-abc12 -o jsonpath='{.status.offloadNodeStatusVersion}{" "}{.status.compressedNodes}' | cut -c1-80`; a version hash means offloaded, a long string means compressed. `argo get` through the Argo Server shows the hydrated tree either way.
- **What still exists.** `argo list -A --completed --older 7d` (or `kubectl get wf -A -l workflows.argoproj.io/completed=true`) shows what TTL and retention have not removed.
- **API pressure.** `k8s_request_duration` by `kind` and `verb` shows which calls are slow or failing; client-side throttling appears in the logs as "Waited for ...".
- **Profiling.** `ARGO_PPROF=true` enables Go `pprof` endpoints on the controller and server (`docs/environment-variables.md`), for heap profiles when memory grows.

## When to use which approach

| Situation | Choose | Why |
|---|---|---|
| Most installations | One controller replica, `LEADER_ELECTION_DISABLE=true`, `Recreate`, PriorityClass | The documented recommendation; fast restarts, no idle standby |
| Very fast failover needed and the API server is healthy | Two replicas with leader election | Standby takes over after lease expiry (15 s) |
| One controller saturated | More workers and QPS first; then shard by namespace or instance ID | The controller cannot scale horizontally |
| History needed beyond days, or audit of runs | Workflow archive with `archiveTTL` | Keeps the cluster small and history queryable |
| Workflows with thousands of nodes | Compression algorithm first, then node-status offloading | Offloading costs database load on every update |
| Only some Workflows matter for history | `archiveLabelSelector` | Archive selectively |
| Bounding cluster size | `ttlStrategy` with `secondsAfterCompletion`, `retentionPolicy`, `podGC`, in `workflowDefaults` | Applies to everything, including Workflows authors forget to configure |
| Platform metrics | Controller metrics via a headless Service, or OTLP | Built-in, no workflow changes |
| Business metrics per pipeline | Custom metrics with fixed labels | Defined by authors where the work happens |
| Following one slow run across controller and pods | Tracing (Beta) | Spans for reconcile, pod creation and executor phases |

## Sources

- `argo-workflows` `docs/high-availability.md`, `docs/scaling.md`, `docs/running-at-massive-scale.md`, `docs/cost-optimisation.md` at v4.1.7
- `argo-workflows` `docs/workflow-archive.md`, `docs/offloading-large-workflows.md`, `docs/database-migrations.md`, `docs/disaster-recovery.md` at v4.1.7
- `argo-workflows` `docs/metrics.md`, `docs/telemetry.md`, `docs/telemetry-configuration.md`, `docs/workflow-telemetry.md`, `docs/tracing.md` at v4.1.7
- `argo-workflows` `docs/default-workflow-specs.md`, `docs/environment-variables.md`, `docs/workflow-controller-configmap.yaml`, `docs/fields.md` (`TTLStrategy`, `PodGC`) at v4.1.7
- `argo-workflows` `docs/releases.md`, `docs/upgrading.md`, `docs/new-features.md`, `docs/deprecations.md` at v4.1.7
- `argo-workflows` `docs/cli/argo.md`, `docs/cli/argo_archive_list.md`, `docs/cli/argo_list.md`, `docs/cli/argo_delete.md` at v4.1.7
- `argo-workflows` `cmd/workflow-controller/main.go` at v4.1.7: `NewRootCommand`, leader election callbacks, flags
- `argo-workflows` `workflow/controller/controller.go` at v4.1.7: `NewWorkflowController`, `Run`, `workflowGarbageCollector`, `deleteOffloadedNodesForWorkflow`, `archivedWorkflowGarbageCollector`, `processNextArchiveItem`, `archiveWorkflowAux`, `addWorkflowInformerHandlers`, `tweakListRequestListOptions`, `isArchivable`, `getMetricsServerConfig`, `runGCcontroller`
- `argo-workflows` `workflow/controller/config.go` (`updateConfig`, `initDB`, `newRateLimiter`), `workflow/controller/healthz.go`, `workflow/controller/pod_cleanup.go`, `workflow/controller/workflowpod_deps.go` (`reserveRateLimiter`), `workflow/controller/operator.go` (`markWorkflowPhase`, `requeueIfTransientErr`, `ErrResourceRateLimitReached`) at v4.1.7
- `argo-workflows` `workflow/controller/pod/cleanup.go` (`EnactAnyPodCleanup`, `determinePodCleanupAction`) at v4.1.7
- `argo-workflows` `workflow/gccontroller/gc_controller.go` (`NewController`, `retentionEnqueue`, `runGC`, `enqueueWF`, `deleteWorkflow`, `ttl`) at v4.1.7
- `argo-workflows` `workflow/common/util.go` (`IsDone`), `workflow/common/common.go` (`LabelKeyWorkflowArchivingStatus`) at v4.1.7
- `argo-workflows` `workflow/hydrator/hydrator.go`, `workflow/packer/packer.go` at v4.1.7
- `argo-workflows` `persist/sqldb/workflow_archive.go` (`ArchiveWorkflow`, `DeleteExpiredWorkflows`), `persist/sqldb/offload_node_status_repo.go`, `persist/sqldb/explosive_offload_node_status_repo.go`, `persist/sqldb/sqldb.go` (`GetTableName`) at v4.1.7
- `argo-workflows` `config/config.go` (`Config`, `PersistConfig`, `MetricsConfig`, `GetResourceRateLimit`, `GetPodGCDeleteDelayDuration`), `config/retention_policy.go`, `config/ttl.go` at v4.1.7
- `argo-workflows` `pkg/apis/workflow/v1alpha1/workflow_types.go` (`TTLStrategy`, `PodGC`, `PodGCStrategy`, `GetTTLStrategy`, `WorkflowStatus.Failed`) at v4.1.7
- `argo-workflows` `util/telemetry/exporter_prometheus.go` at v4.1.7
- `argo-workflows` `server/apiserver/argoserver.go` (`Run`, archive and offload always readable) at v4.1.7
- `argo-workflows` `manifests/base/workflow-controller/workflow-controller-deployment.yaml`, `manifests/base/workflow-controller/workflow-controller-priorityclass.yaml` at v4.1.7
- GitHub security advisories for argoproj/argo-workflows (https://api.github.com/repos/argoproj/argo-workflows/security-advisories, read 2026-11-30): GHSA-5jv8-h7qh-rf5p (CVE-2026-40886), GHSA-q65w-j2vp-47c4, GHSA-m3m4-54f5-4wj2, GHSA-hhfc-p593-43hf

## Key takeaways

- One controller process does the work. Scale it vertically, shard it by namespace or instance ID, and prefer one replica with leader election disabled and a `Recreate` strategy, as the HA page recommends.
- Controller memory is proportional to all Workflows in scope, completed ones included, plus incomplete pods. TTLs, retention and pod GC are how you size the controller.
- Always set `ttlStrategy.secondsAfterCompletion`: `secondsAfterFailure` does not cover the `Error` phase.
- With the archive on, a Workflow is TTL-deleted only after it has been archived, so a broken database shows up as Workflows piling up.
- Node trees over 1 MiB are compressed, then offloaded if enabled; v4.1 adds `zstd` and `brotli`, which older readers cannot decode.
- Controller metrics come from the leader only, over self-signed HTTPS by default, and no Service is shipped. Custom metrics need fixed label values.
- Tracing is Beta and configured with OpenTelemetry environment variables. Minor releases can break things, so read the upgrade guide and stay on the latest patch.

## Common misconceptions

- **"Add replicas to scale the controller."** Only one replica works at a time; others are standbys.
- **"`secondsAfterFailure` cleans up every unsuccessful run."** It applies only to `Failed`, not `Error`.
- **"Pod GC is on by default."** Pods are kept unless `podGC` is set.
- **"The archive stores logs."** It stores the Workflow object; logs need `archiveLogs` and an artifact repository.
- **"Completed Workflows cost nothing."** They stay in the controller's informer cache until deleted.
- **"Metrics are on port 9090 over HTTP."** They are on 9090 over HTTPS with a self-signed certificate unless `secure: false`, and only the leader serves data.
- **"Offloading makes large Workflows free."** Every update writes a new version row to the database.

## Self-check questions

1. Why does the HA page recommend one controller replica, and what two settings must accompany it?
2. A Workflow has `ttlStrategy: {secondsAfterSuccess: 60, secondsAfterFailure: 600}` and ends in `Error`. When is it deleted?
3. The archive database has been unreachable for a day. What happens to completed Workflows in the cluster, and why?
4. Which two stages does the controller apply when a Workflow's node status grows beyond 1 MiB, and what error do you see if neither succeeds?
5. Prometheus scrapes `http://workflow-controller-metrics:9090/metrics` and gets nothing. List three possible reasons.
6. Why is a per-run label value on a custom metric a problem, and what can the controller do about it?
7. Ravi wants to switch to `brotli` compression during a v4.0 to v4.1 upgrade. What could go wrong?

> [!success]- Answers
> 1. Recreating a pod is usually faster than a standby winning an election under load, a standby wastes reserved resources, and leader election itself can fail when the API server is slow. Set `LEADER_ELECTION_DISABLE=true` and the Deployment strategy to `Recreate` (and use the PriorityClass), so two controllers never run at once.
> 2. Never, by TTL. `Failed()` is true only for `Failed` and `Successful()` only for `Succeeded`, and there is no `secondsAfterCompletion`, so `ttl` returns no TTL. Only `retentionPolicy` or a manual delete removes it.
> 3. They stay in the cluster. Archive writes fail and the archiving status remains `Pending`, so `common.IsDone` is false and neither the TTL nor the retention collector considers them. The archive queue retries with backoff.
> 4. Compression into `status.compressedNodes`, then, if still too large and `nodeStatusOffLoad` is on, offloading to the database. Without offloading: "workflow is longer than maximum allowed size" from packer, or "offload node status is not supported".
> 5. No such Service exists unless you created one; the endpoint serves HTTPS by default, not HTTP; the Service routed to a standby, which serves an empty dummy response. (Also: metrics disabled, or a different port or path in `metricsConfig`.)
> 6. The name and label values define the series, so each run creates a new series that Prometheus must store. The controller can clear unchanged custom metrics after `metricsTTL` (not histograms), and modifiers can drop attributes.
> 7. Workflows written with `brotli` by the new controller cannot be read by components still on v4.0 (the server, the CLI) or by tools that gunzip `compressedNodes`, and a rollback leaves in-flight large Workflows unreadable. Switch only after every component runs v4.1.

## Exercises

1. Read `ttl`, `enqueueWF` and `deleteWorkflow` in `workflow/gccontroller/gc_controller.go`, and `IsDone` in `workflow/common/util.go`. Draw the state machine of a Workflow from completion to deletion with the archive on and off.
2. Read `Dehydrate` and `compressWorkflow`. Predict, for a Workflow whose JSON is 3 MiB uncompressed and 1.4 MiB compressed, what happens with and without `nodeStatusOffLoad`, and what you would see in `status`.
3. Design `workflowDefaults`, `retentionPolicy` and `podGC` settings for a cluster that runs 50,000 short Workflows a day with a controller memory limit of 8 GiB. Justify each value, and say which metrics would tell you it works.
4. Write the PrometheusRule you would add for the archive: a backlog alert, an alert for Workflows stuck with archiving status `Pending`, and one for archive GC not running. Say which you can express with built-in metrics and which need logs.
5. Write a disaster-recovery runbook for losing the cluster that hosts Argo Workflows, in the order you would restore things, including the database and the `sso` Secret.
6. Optional, on your own test cluster: run a Workflow with a template-level `realtime: true` gauge on `{{duration}}` and watch the metric while the step runs.

## What changed in your mental model?

Before: operating Argo Workflows means keeping a controller pod running and adding replicas when busy. After: the controller is a single active process whose cost is set by how much it can see, so lifecycle settings (TTLs with a completion catch-all, retention, pod GC) are the primary scaling tool. History belongs in the archive, written by a separate queue that TTL deletion waits for. Large Workflows move from the object to compression to the database, each with its own cost. The metrics endpoint is leader-only, HTTPS and unscraped until you add a Service. Upgrades cross minor versions that may break, and recovery is about Git, Secrets and the database, not about live Workflow objects.

## Can you explain this to a teammate?

A teammate says "the controller keeps getting OOM-killed, let's run three replicas". In two minutes, explain why replicas do not share work, what actually fills the controller's memory, and which three settings you would change first.

## Red-team this design

> Ravi runs three controller replicas with `LEADER_ELECTION_DISABLE=true` "for capacity". Workflows set `ttlStrategy.secondsAfterFailure: 3600` only, because successful runs are "cheap". There is no `podGC`, so logs stay available. The archive is enabled on a single small PostgreSQL instance with `nodeStatusOffLoad: true`, `DEFAULT_REQUEUE_TIME=2s` to make short steps snappy, and `archiveTTL: 1y`. Metrics are scraped over HTTP from the regular `ClusterIP` Service. During the v4.1 upgrade window Ravi also sets `WORKFLOW_COMPRESSION_ALGORITHM=brotli` and `WORKFLOW_COMPRESSION_LEVEL=11` to delay offloading.

What can go wrong?

> [!success]- Discussion
> - **Three replicas without leader election:** all three reconcile every Workflow, duplicating pods and overwriting each other's status. Use one replica with `Recreate`, or enable leader election.
> - **TTL only on failure:** successful and errored Workflows are never deleted by TTL, so the informer cache and etcd grow without bound until the controller is OOM-killed. Add `secondsAfterSuccess` and `secondsAfterCompletion`, plus `retentionPolicy`.
> - **No pod GC:** every pod stays in etcd; logs should be kept with `archiveLogs` instead.
> - **2 s requeue with offloading on a small database:** every reconcile of a large Workflow reads and may write a new node-status version; the offload table and database CPU explode. The massive-scale page recommends the opposite for long steps.
> - **`archiveTTL: 1y`:** `config.TTL` does not understand a `y` suffix, so the value is rejected. Use `365d`.
> - **HTTP scrape of the default HTTPS endpoint through a ClusterIP Service:** scrapes fail, and with several pods behind one Service they would hit random replicas anyway. Use `scheme: https` and a headless Service.
> - **`brotli` 11 during the upgrade window:** components still on v4.0 cannot read the new statuses, a rollback strands large in-flight Workflows, and level 11 is about 80 times slower than level 9 on every update of a large Workflow. Switch after the upgrade, at `zstd` 3 or `brotli` 9.

## Common interview and system-design question

*"Your workflow engine's controller is a single process. How do you make it reliable and keep it fast as usage grows?"* A strong answer starts with what the process holds: an in-memory cache of every object in scope, so cost grows with retained runs, and the main lever is aggressive lifecycle management (time- and count-based deletion, deleting finished pods) backed by an external archive for history. It then covers availability: a fast-restarting single instance with a high scheduling priority versus a leader-elected standby, the lease timings, and the danger of two active instances during rollouts. For throughput it names client-side API rate limits, a separate limiter for pod creation, worker pools per queue, requeue delays, and sharding by namespace or label when one instance is not enough. For large runs it describes compressing the execution record and offloading it to a database, with the cost per update. It finishes with observability (queue depths, latencies, saturation, a leader gauge, controlled-cardinality custom metrics) and an upgrade and recovery story built on Git, Secrets and database backups. Argo Workflows at v4.1.7 is a worked example of each choice.

## What to build next

Read [[07 - Threat Model - Argo Workflows]] to see the controller, server and database from an attacker's side. Then continue with [[05 Argo Events/_landing]], which adds event-driven triggering to the pipelines you can now run and operate.

**Next:** [[05 Argo Events/_landing]]
