#argocd #reference #progressive-delivery #observability

# Rollouts, Workflows and Events quick reference

> [!abstract] What you will learn
> - The resource kinds of Argo Rollouts v1.10.2, Argo Workflows v4.1.7 and Argo Events v1.9.11, with short names and who writes them.
> - The spec fields and defaults you look up most often: Rollout strategies, canary steps, analysis metrics, Workflow templates, retries, garbage collection, EventBus, Sensor and trigger options.
> - The everyday commands of `kubectl argo rollouts` and `argo`, and what each one patches.
> - Controller flags, ports and the metrics each project exports.
> - The traps the chapters found where the docs and the code disagree, in one place.

Every row comes from the chapter it links to, which cites the source at the pinned tag; a few defaults were re-checked in the code for this page and are cited directly. A **CRD** (custom resource definition) is the schema that adds a new kind to the Kubernetes API. Annotations and labels of all three projects are in [[04 - Annotations and Labels Reference]].

## Argo Rollouts v1.10.2

### Kinds

All are `argoproj.io/v1alpha1` (short names from `manifests/crds/*.yaml`).

| Kind | Short name | Scope | Written by | Chapter |
|---|---|---|---|---|
| `Rollout` | `ro` | Namespace | You | [[02 - Rollouts Architecture and the Rollout Resource]] |
| `AnalysisTemplate` | `at` | Namespace | You | [[06 - Analysis and Metric Providers]] |
| `ClusterAnalysisTemplate` | `cat` | Cluster | Platform team; referenced with `clusterScope: true` | [[06 - Analysis and Metric Providers]] |
| `AnalysisRun` | `ar` | Namespace | The controller (or you) | [[06 - Analysis and Metric Providers]] |
| `Experiment` | `exp` | Namespace | The controller from a canary step (or you) | [[07 - Experiments]] |

Configuration: the `argo-rollouts-config` ConfigMap (`trafficRouterPlugins`, `metricProviderPlugins`, `stepPlugins`) and `argo-rollouts-notification-configmap` plus `-secret` in the controller namespace.

### Rollout spec

Defaults from `utils/defaults/defaults.go` ([[02 - Rollouts Architecture and the Rollout Resource]]).

| Field | Default | Note |
|---|---|---|
| `replicas` | 1 | Written back into the object when unset, for the HPA |
| `selector` | required (unless `workloadRef`) | Immutable (CEL rule in the CRD) |
| `template` or `workloadRef` | one required | `workloadRef` points at a Deployment, ReplicaSet or PodTemplate ([[10 - Migrating Deployments to Rollouts]]) |
| `minReadySeconds` | 0 | |
| `revisionHistoryLimit` | 10 | Old ReplicaSets kept; also the cost driver for controller memory |
| `progressDeadlineSeconds` | 600 | Must be greater than `minReadySeconds`; paused time does not count |
| `progressDeadlineAbort` | `false` | Abort when the deadline passes |
| `paused` | `false` | Manual pause; controller pauses live in `status.pauseConditions` |
| `restartAt` | none | Restart pods created before this time |
| `rollbackWindow.revisions` | none | Rolling back to one of the last N revisions skips steps and analysis |
| `analysis.successfulRunHistoryLimit`, `unsuccessfulRunHistoryLimit` | 5, 5 | AnalysisRuns and Experiments kept |
| `strategy.blueGreen` or `strategy.canary` | exactly one | No `strategy.type`, no `Recreate` |

Status phases: `Healthy`, `Progressing`, `Paused`, `Degraded` (`CalculateRolloutPhase`, `utils/rollout/rolloututil.go`). Pause reasons: `BlueGreenPause`, `CanaryPauseStep`, `InconclusiveAnalysisRun`, `InconclusiveExperiment`. `status.observedGeneration` is a string.

### Blue-green fields

From [[03 - Blue-Green Deployments]].

| Field | Default |
|---|---|
| `activeService` | none; required in practice (an empty value is reported as "same service for the active and preview services") |
| `previewService` | none |
| `autoPromotionEnabled` | `true` |
| `autoPromotionSeconds` | 0 (no pause); the countdown starts only after pre-promotion analysis completes |
| `previewReplicaCount` | unset, full size |
| `prePromotionAnalysis`, `postPromotionAnalysis` | none |
| `scaleDownDelaySeconds` | 30 |
| `scaleDownDelayRevisionLimit` | unlimited |
| `abortScaleDownDelaySeconds` | 30; `0` keeps the new stack indefinitely |
| `activeMetadata`, `previewMetadata` | none |
| `maxUnavailable` | 25% in code (the docs say 0); used only by `restartAt` |

### Canary fields and steps

From [[04 - Canary Deployments]] and [[05 - Traffic Management and Plugins]].

| Field | Default | Note |
|---|---|---|
| `maxSurge` | 25% (rounded up) | A quoted number is a percentage: `"2"` means 2% |
| `maxUnavailable` | 25% (rounded down) | Same rule |
| `canaryService`, `stableService` | none | Required for most traffic routers |
| `trafficRouting` | none | Without it, weight is approximated by replica counts |
| `trafficRouting.maxTrafficWeight` | 100 | Only with NGINX and plugins |
| `analysis` (background), `analysis.startingStep` | none, 0 | Runs alongside the steps |
| `canaryMetadata`, `stableMetadata` | none | Ephemeral pod labels and annotations |
| `pingPong` | none | Alternating `pingService`/`pongService` instead of stable/canary |

| Step | Finished when |
|---|---|
| `setWeight: N` | Replica counts match and, with routing, the weight is verified |
| `pause: {}` | Someone promotes |
| `pause: {duration: ...}` | Duration passed (integer seconds or Go duration string) or someone promotes |
| `setCanaryScale` | Replica counts match (traffic routing only) |
| `analysis` | The AnalysisRun is `Successful` |
| `experiment` | The Experiment is `Successful` |
| `setHeaderRoute`, `setMirrorRoute` | Immediately |
| `plugin` | The plugin reports completion (step plugins are Alpha) |

Built-in routers (`trafficRouting.<field>`): `alb`, `ambassador`, `apisix`, `istio`, `nginx`, `smi`, `traefik`, `appMesh` (implemented, no longer in the providers list); everything else, including the Gateway API, through `plugins` (traffic router plugins are Alpha). Gateway API plugin: `argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi` v0.18.0.

### Analysis

From [[06 - Analysis and Metric Providers]].

| Metric field | Default | Note |
|---|---|---|
| `interval` | none | Go duration |
| `count` | none | Neither set: 1 measurement; only `interval`: runs until terminated; `count > 1` needs `interval` |
| `initialDelay` | none | |
| `successCondition`, `failureCondition` | none | expr language over `result`; neither set means every measurement is `Successful` (the docs say Inconclusive) |
| `failureLimit` | 0 | Fails when failures are **greater than** the limit; `-1` disables |
| `inconclusiveLimit` | 0 | |
| `consecutiveErrorLimit` | 4 | The fifth consecutive error gives `Error` |
| `consecutiveSuccessLimit` | 0, disabled | |
| errored measurement retry | 10 s | `DefaultErrorRetryInterval` |
| measurements kept per metric | 10 | Change with `measurementRetention` |

Run phases: `Successful`, `Failed`, `Error`, `Inconclusive` (plus `Pending`, `Running`). `Failed`/`Error` aborts the Rollout; `Inconclusive` pauses it. No analysis runs on the first deployment. Providers: `prometheus`, `datadog`, `newRelic`, `wavefront`, `influxdb`, `cloudWatch`, `graphite`, `skywalking`, `kayenta`, `web`, `job`, `plugin` (metric plugins are Alpha). `dryRun[].metricName` and `measurementRetention[].metricName` are unanchored regular expressions.

### Experiments

From [[07 - Experiments]].

| Field | Default |
|---|---|
| `templates[].replicas` | 1 |
| `duration` | none: runs until terminated or analyses decide; an unparseable value (for example `1d`) means forever |
| `progressDeadlineSeconds` | 600 |
| `scaleDownDelaySeconds` | 30 |
| `terminate` | `false` |

### Controller

From [[09 - Operating Rollouts]]; defaults in `controller/controller.go` and `cmd/rollouts-controller/main.go`.

| Flag | Default |
|---|---|
| `--metricsPort`, `--healthzPort` | 8090, 8080 (`DefaultMetricsPort`, `DefaultHealthzPort`) |
| `--leader-elect` | `true`; lease 15 s, renew 10 s, retry 2 s |
| `--rollout-threads`, `--experiment-threads`, `--analysis-threads` | 10, 10, 30 |
| `--service-threads`, `--ingress-threads` | 10, 10 |
| `--qps`, `--burst` | 40, 80 |
| `--rollout-resync` | 900 s (`DefaultRolloutResyncPeriod`) |
| `--instance-id` | empty |
| `--namespaced` | `false` |
| `--nginx-ingress-classes`, `--alb-ingress-classes` | `nginx`, `alb` |

### `kubectl argo rollouts`

From [[09 - Operating Rollouts]] and [[04 - Canary Deployments]]. There is no Rollouts API server: every command patches the resource with your kubeconfig.

| Command | Effect |
|---|---|
| `get rollout NAME [--watch]` | Revision tree with steps, weights, AnalysisRuns and Experiments |
| `status NAME [--timeout 60s]` | Waits for `Healthy`; non-zero exit on `Degraded` or timeout (default timeout 0, forever) |
| `promote NAME` | Clears pauses; with nothing paused, skips the current step (an analysis step's run is cancelled) |
| `promote NAME --full` | `status.promoteFull: true`: skip all remaining steps, pauses and analysis |
| `pause NAME` | `spec.paused: true` |
| `abort NAME` | `status.abort: true`: traffic back to stable, phase `Degraded` |
| `retry rollout NAME` | Clears `status.abort`; steps restart from 0 |
| `restart NAME` | Sets `spec.restartAt` |
| `undo NAME [--to-revision N]` | Copies an older pod template back |
| `set image NAME CONTAINER=IMAGE` | Changes an image |
| `terminate analysisrun NAME`, `terminate experiment NAME` | `spec.terminate: true` |
| `create analysisrun --from TEMPLATE` | Ad-hoc AnalysisRun |
| `lint -f FILE` | Runs the controller's validation on a manifest |
| `dashboard` | Local UI on port 3100, bound to `127.0.0.1` (the in-cluster `dashboard-install.yaml` has no login) |

Argo CD maps Rollout `Paused` to `Suspended` and ships seven Rollout actions: `resume`, `promote-full`, `abort`, `retry`, `restart`, `pause`, `skip-current-step` ([[08 - Rollouts with Argo CD]]).

### Metrics (port 8090)

From [[09 - Operating Rollouts]]; `controller/metrics/prommetrics.go`.

| Metric | Type | Labels |
|---|---|---|
| `rollout_info` | gauge | `namespace`, `name`, `strategy`, `traffic_router`, `phase` (its own values: `Completed`, `Paused`, `Error`, `Timeout`, `Abort`, `InvalidSpec`, `Progressing`; never `Healthy` or `Degraded`) |
| `rollout_info_replicas_available`, `_unavailable`, `_desired`, `_updated` | gauge | `namespace`, `name` |
| `rollout_events_total` | counter | `namespace`, `name`, `type`, `reason` |
| `rollout_reconcile`, `rollout_reconcile_error` | histogram, counter | `namespace`, `name` |
| `experiment_info`, `experiment_reconcile`, `experiment_reconcile_error` | gauge, histogram, counter | `namespace`, `name` (+`phase`) |
| `analysis_run_info`, `analysis_run_metric_type`, `analysis_run_metric_phase`, `analysis_run_reconcile`, `analysis_run_reconcile_error` | various | see source |
| `analysis_template_info`, `analysis_template_metric_info` | gauge | `namespace`, `name` (+`type`, `metric`) |
| `notification_send_success`, `notification_send_error`, `notification_send` | counter, counter, histogram | `namespace`, `name` (+`type`, `reason`) |
| `controller_clientset_k8s_request_total` | counter | `kind`, `namespace`, `name`, `verb`, `status_code` |
| `argo_rollouts_controller_info`, `build_info` | gauge | `version` (+`goversion`, `goarch`, `commit`) |
| `rollout_phase`, `experiment_phase`, `analysis_run_phase` | gauge | Deprecated |
| `workqueue_*` | various | `name` |

## Argo Workflows v4.1.7

### Kinds

All `argoproj.io/v1alpha1` ([[01 - Workflow Concepts and Architecture]]).

| Kind | Short name | Written by | Chapter |
|---|---|---|---|
| `Workflow` | `wf` | Users, CronWorkflows, Argo Events, the Argo Server | [[01 - Workflow Concepts and Architecture]] |
| `WorkflowTemplate` | `wftmpl` | Users | [[06 - WorkflowTemplates and CronWorkflows]] |
| `ClusterWorkflowTemplate` | `clusterwftmpl`, `cwft` | Platform admins | [[06 - WorkflowTemplates and CronWorkflows]] |
| `CronWorkflow` | `cronwf`, `cwf` | Users | [[06 - WorkflowTemplates and CronWorkflows]] |
| `WorkflowEventBinding` | `wfeb` | Users | [[10 - The Argo Server]] |
| `WorkflowTaskSet` | `wfts` | Controller and agent | [[02 - Template Types]] |
| `WorkflowTaskResult` | none | The `wait` container | [[09 - Executors, the Pod Model and Security Context]] |
| `WorkflowArtifactGCTask` | `wfat` | Controller and GC pods | [[05 - Artifacts and Artifact Repositories]] |

Configuration: `workflow-controller-configmap` (parallelism, artifact repository, executor, `workflowDefaults`, persistence, `instanceID`, `sso`, `metricsConfig`).

### Template types

A template has exactly one type (`validateTemplateType`; the CRD's CEL rule also rejects two). The docs say nine; the code has ten ([[01 - Workflow Concepts and Architecture]], [[02 - Template Types]], [[03 - Steps and DAGs]]).

| Field | Runs as | Does |
|---|---|---|
| `container` | Pod | One container |
| `script` | Pod | Container plus inline `source` |
| `resource` | Pod | get, create, apply, delete, replace or patch a Kubernetes object |
| `containerSet` | Pod | Several containers in one pod with dependencies |
| `data` | Pod | Lists and transforms artifact keys |
| `http` | Agent pod | HTTP request |
| `plugin` | Agent pod | Executor plugin call |
| `suspend` | No pod | Waits for a duration or a resume |
| `steps` | No pod | List of parallel groups run in order |
| `dag` | No pod | Tasks with `dependencies` or `depends` |

Nesting is capped at 100 levels (`maxAllowedStackDepth`). `timeout`, `pendingTimeout` (v4.1) and `activeDeadlineSeconds` are for leaf templates only; `parallelism` and `failFast` for steps and DAG only.

### Phases and lifecycle commands

| Workflow phase | Node phase |
|---|---|
| `""`, `Pending`, `Running`, `Succeeded`, `Failed`, `Error` | `Pending`, `Running`, `Succeeded`, `Skipped`, `Failed`, `Error`, `Omitted` |

| Command | Patch | Exit handlers |
|---|---|---|
| `argo suspend` | `spec.suspend: true` | Running pods keep running; no new nodes |
| `argo resume` | Clears `spec.suspend` or resumes suspend nodes | |
| `argo stop` | `spec.shutdown: Stop` | Still run |
| `argo terminate` | `spec.shutdown: Terminate` | Do not run |

### Retries, TTL and pod GC

From [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]] and [[11 - Scaling and Operating Argo Workflows]].

| Field | Values and default |
|---|---|
| `retryStrategy.limit` | Retries after the first attempt (total `limit + 1`); unset means unlimited |
| `retryStrategy.retryPolicy` | `Always`, `OnFailure`, `OnError`, `OnTransientError` |
| `retryStrategy.expression`, `backoff` (`duration`, `factor`, `cap`, `maxDuration`), `affinity.nodeAntiAffinity` | Extra condition, delays and budget, avoid failed hosts |
| `ttlStrategy` | `secondsAfterFailure` (phase `Failed` only), `secondsAfterSuccess`, `secondsAfterCompletion` (any end, including `Error`); with the archive on, deletion waits for archiving |
| `podGC.strategy` | unset (never delete), `OnPodCompletion`, `OnPodSuccess`, `OnWorkflowCompletion`, `OnWorkflowSuccess`; `deleteDelayDuration` default 5 s from `podGCDeleteDelayDuration` |
| `retentionPolicy` (ConfigMap) | `completed`, `failed`, `errored` counts |

### Controller and Argo Server

From [[11 - Scaling and Operating Argo Workflows]], [[08 - Synchronization, Parallelism and Workflow Restrictions]] and [[10 - The Argo Server]]; flag defaults in `cmd/workflow-controller/main.go` and `cmd/argo/commands/server.go`.

| Setting | Default |
|---|---|
| `--workflow-workers` | 32 |
| `--workflow-ttl-workers`, `--pod-cleanup-workers` | 4, 4 |
| `--cron-workflow-workers`, `--workflow-archive-workers` | 8, 8 |
| `--qps`, `--burst` | 20, 30 |
| `DEFAULT_REQUEUE_TIME` | 10 s |
| `MAX_OPERATION_TIME` | 30 s |
| `parallelism`, `namespaceParallelism`, `resourceRateLimit` | unlimited |
| Leader election | Lease `workflow-controller` (or `workflow-controller-<instanceID>`); one active controller, no horizontal scaling |
| `/healthz` | port 6060 |
| Metrics | port 9090 `/metrics`, HTTPS with a self-signed certificate by default (`metricsConfig.secure`), no Service installed, standbys return nothing |
| Argo Server port | 2746 |
| Argo Server `--auth-mode` | `client` (repeatable; also `server`, `sso`; `hybrid` = `client` + `server`) |

### `argo` CLI

Talks to the Kubernetes API by default, or to the Argo Server when `ARGO_SERVER` is set ([[01 - Workflow Concepts and Architecture]]).

| Command | Use |
|---|---|
| `argo submit FILE [-p k=v]`, `argo submit --from workflowtemplate/NAME` | Run a Workflow, or one from a template |
| `argo list [-l selector]`, `argo get NAME`, `argo watch NAME`, `argo logs NAME` | Inspect runs |
| `argo lint FILE`, `argo template lint` | Validate before applying |
| `argo suspend`, `argo resume`, `argo stop`, `argo terminate` | Lifecycle (table above) |
| `argo retry NAME`, `argo resubmit NAME [--memoized]` | `retry` re-runs failed steps in the same Workflow object; `resubmit` submits a completed Workflow again as a new one |
| `argo delete NAME [--force]` | Delete; `--force` removes finalizers (for example a stuck `artifact-gc` finalizer) |
| `argo node set NAME --node-field-selector ...` | Set a node's output parameters, phase or message (typically a suspend node) |
| `argo cron get`, `argo cron resume`, `argo cron backfill` | CronWorkflows |
| `argo template create`, `argo template get` | WorkflowTemplates |
| `argo archive list` | Archived Workflows (needs the Argo Server) |
| `argo auth token` | Print the auth token |
| `argo convert` | Rewrite manifests that use fields removed in v4 |
| `argo server` | Run the Argo Server |

### Metrics (port 9090, prefix `argo_workflows_`)

From [[11 - Scaling and Operating Argo Workflows]]. No `_total` or unit suffixes are added by the exporter.

| Metric | Watch for |
|---|---|
| `is_leader` | No pod reporting 1 |
| `queue_depth_gauge{queue_name}`, `queue_latency`, `queue_duration` | Controller not keeping up |
| `workers_busy_count{worker_type}` | Saturated workers |
| `operation_duration_seconds` | Reconciles near `MAX_OPERATION_TIME` |
| `gauge{phase}`, `total_count{phase,namespace}` | Workflows per phase, throughput |
| `pods_gauge{phase}`, `pod_pending_count{reason,namespace}`, `pod_missing` | Pod problems |
| `error_count{cause}` | Panics and CronWorkflow errors |
| `k8s_request_duration{kind,verb,status_code}`, `client_rate_limiter_latency`, `resource_rate_limiter_latency` | API latency and throttling |
| `locks_held`, `locks_pending`, `locks_taken_total` | Stuck mutexes and semaphores (v4.1) |
| `workflowtemplate_triggered_total`, `workflowtemplate_runtime`, `cronworkflows_triggered_total` | Template and cron throughput |
| `deprecated_feature{feature}`, `log_messages{level}`, `version` | Upgrade readiness, error logs, build |

## Argo Events v1.9.11

### Kinds

All `argoproj.io/v1alpha1`, namespaced (short names from `manifests/base/crds`).

| Kind | Short name | Controller creates | Chapter |
|---|---|---|---|
| `EventBus` | `eb` | JetStream or NATS Streaming StatefulSet (native), nothing for exotic and Kafka | [[02 - The EventBus]] |
| `EventSource` | `es` | Deployment `<name>-eventsource-*`, Service `<name>-eventsource-svc` only if `spec.service` is set | [[03 - EventSources and Webhook Authentication]] |
| `Sensor` | `sn` | Deployment `<name>-sensor-*` | [[04 - Sensors, Dependencies and Filters]] |

Triggers are part of a Sensor, not a kind ([[05 - Triggers and Trigger Conditions]]). The controller-manager reads `argo-events-controller-config` (allowed NATS and JetStream versions).

### EventBus

From [[02 - The EventBus]].

| Spec field | Who runs the broker | Notes |
|---|---|---|
| `jetstream` | The controller | `replicas` default 3 (`JetStreamBus.GetReplicas`); 1 or at least 3 allowed, 2 rejected; a one-replica bus needs `streamConfig: "replicas: 1"` |
| `jetstreamExotic` | You | Connection settings only |
| `kafka` | You | Leader election always uses a Kubernetes Lease |
| `nats.native`, `nats.exotic` | Controller or you | NATS Streaming, legacy |

An EventSource or Sensor uses the bus named by `eventBusName` (default `default`) in its own namespace. JetStream subject: `default.<eventSourceName>.<eventName>`.

### EventSource and Sensor fields

| Field | Default | Note |
|---|---|---|
| `EventSource.spec.replicas` | 1 | Active-active for HTTP receivers (and SQS, Azure Queue Storage, MNS); active-passive with leader election for the rest. Mixing the two kinds in one EventSource is rejected |
| `EventSource.spec.service` | none | The docs call the generated Service "ONLY for testing" |
| `EventSource.spec.<type>[name].filter.expression` | none | expr filter before publishing |
| `Sensor.spec.dependencies[]` | at least one | `name`, `eventSourceName`, `eventName`, optional `transform`, `filters`, `filtersLogicalOperator` (`and` default) |
| `Sensor.spec.triggers[]` | at least one | Unique names |
| `Sensor.spec.replicas` | 1 | Extra replicas are hot standbys (except on Kafka) |
| `Sensor.spec.loggingFields`, `errorOnFailedRound` | | Accepted but unused at v1.9.11 |
| `events.argoproj.io/leader-election: k8s` | bus election (Raft) | Lease election; Lease duration 5 s, renew 2 s, retry 1 s |

### Triggers

From [[05 - Triggers and Trigger Conditions]].

| Template field | Does | Service account needed |
|---|---|---|
| `k8s` | Create, update, patch or delete any object | Yes |
| `argoWorkflow` | `argo` CLI operation: submit, submit-from, resubmit, resume, retry, suspend, terminate, stop | Yes |
| `http`, `awsLambda`, `azureEventHubs`, `azureServiceBus`, `kafka`, `pulsar`, `nats`, `slack`, `email`, `openWhisk`, `custom`, `log` | External actions | No |

| Option | Default | Trap |
|---|---|---|
| `conditions` | all dependencies | Boolean expression over dependency names |
| `atLeastOnce` | `false` | Without it, `retryStrategy` and `dlqTrigger` do nothing (fire-and-forget) |
| `retryStrategy` | one attempt; `steps` 5 when present but 0, `factor` 1.0, `jitter` 1 | An integer `duration` is nanoseconds; use `"2s"` |
| `policy.k8s.labels` | none | Wait for `workflows.argoproj.io/phase: Succeeded`, not `completed: "true"` |
| `policy.status.allow` | none | An HTTP trigger without it always succeeds |
| `rateLimit` | unlimited; `unit` default `Second` | |
| `dlqTrigger` | none | Needs `atLeastOnce: true` on both triggers |

### Ports and metrics

From [[07 - Argo Events HA, DR and Operations]]. Every EventSource and Sensor pod serves metrics on port 7777 `/metrics` (constants in `pkg/apis/events/v1alpha1/const.go`); the controller-manager serves controller-runtime metrics on `--metrics-port` 7777 and health on 8081. The metrics doc labels the feature Alpha. All series carry `namespace`.

| Metric | Type | Labels | From |
|---|---|---|---|
| `argo_events_event_service_running_total` | gauge | `eventsource_name` | EventSource |
| `argo_events_events_sent_total`, `argo_events_events_sent_failed_total`, `argo_events_events_processing_failed_total` | counter | `eventsource_name`, `event_name` | EventSource |
| `argo_events_event_processing_duration_milliseconds` | summary (only `_sum`, `_count`) | `eventsource_name`, `event_name` | EventSource |
| `argo_events_action_triggered_total`, `argo_events_action_failed_total`, `argo_events_action_retries_failed_total` | counter | `sensor_name`, `trigger_name` | Sensor |
| `argo_events_action_duration_milliseconds` | summary | `sensor_name`, `trigger_name` | Sensor |
| `build_info` | gauge | `version`, `goversion`, `goarch`, `commit` | Both |

## Sources

- `argo-rollouts` v1.10.2: `manifests/crds/*.yaml`, `utils/defaults/defaults.go`, `controller/controller.go`, `cmd/rollouts-controller/main.go`, `controller/metrics/prommetrics.go`, `pkg/kubectl-argo-rollouts/cmd/dashboard/dashboard.go`; the rest through the linked chapters
- `argo-workflows` v4.1.7: `cmd/workflow-controller/main.go`, `cmd/argo/commands/server.go`, `cmd/argo/commands/node.go`, `retry.go`, `resubmit.go`, `delete.go`, `util/telemetry/exporter_prometheus.go` (`DefaultPrometheusServerPort`), `workflow/common/common.go`; the rest through the linked chapters
- `argo-events` v1.9.11: `manifests/base/crds/*.yaml`, `pkg/apis/events/v1alpha1/const.go`, `pkg/apis/events/v1alpha1/jetstream_eventbus.go` (`GetReplicas`), `pkg/reconciler/eventbus/validate.go`, `pkg/metrics/metrics.go`, `cmd/commands/controller.go`; the rest through the linked chapters
- `rollouts-plugin-trafficrouter-gatewayapi` v0.18.0 (as cited in [[05 - Traffic Management and Plugins]])
- `argo-cd` v3.6.3: `resource_customizations/argoproj.io/Rollout/` (health check and actions, as cited in [[08 - Rollouts with Argo CD]])

**Next:** [[ArgoCD and GitOps/_landing]]
