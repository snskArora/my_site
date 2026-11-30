#argocd #operations #observability #troubleshooting

# Logs, tracing and observability

> [!abstract] What you will learn
> - Which signals Argo CD v3.6.3 produces besides metrics: structured logs, OpenTelemetry traces, log-based timing lines, Kubernetes events, runtime statistics and Go profiles, and which question each one answers.
> - How log format, level and timestamps are configured per component, the keys and environment variables that carry them, and the naming and wiring quirks that catch people out.
> - What the important log lines look like: reconciliation timings, repo-server command lines, API server call logs and payload logs, and which of them may contain sensitive data.
> - How OpenTelemetry tracing is wired: the four components that export, the `otlp.*` keys, parent-based sampling, collector TLS and authentication, and how one reconciliation becomes one trace across the controller, repo server and plugins.
> - Which spans and span attributes exist at v3.6.3, and which components and hops are not traced at all.
> - How to get goroutine dumps, heap profiles and pprof profiles out of a running component.
> - Which Kubernetes events Argo CD writes, what they carry, and why they are not an audit log on their own.

## The problem

Metrics tell you that something is wrong: reconciliations are slow, syncs fail, a cluster is disconnected. They rarely tell you why. When Asha asks "why did my sync take nine minutes" or Ravi sees `argocd_app_reconcile` grow a long tail, the answer is in a specific request: which application, which source, which repository, which step. That needs signals with per-request detail: logs that name the application and carry timings, traces that show where the time went across processes, and profiles that show where memory and CPU go inside one process.

Argo CD has all of these, but they are spread across components, configured through three different surfaces, and partly off by default. This chapter collects them. Metrics and alerting have their own chapter, [[03 - Argo CD Metrics and Alerting]]; what each component does internally is in the architecture chapters ([[05 - The Application Controller]], [[04 - The Repo Server]], [[03 - The API Server]]), which this chapter links to rather than repeats. How to combine the signals during an incident is in [[07 - The Troubleshooting Playbook]].

## The signals at a glance

| Signal | Produced by | Default | Answers |
|---|---|---|---|
| Prometheus metrics | Every component, on its metrics port | On | Is something wrong, and where? See [[03 - Argo CD Metrics and Alerting]] |
| Structured logs (logrus, JSON) | Every component, on stdout | On, level `info` | What happened to this application or request, and how long each step took |
| OpenTelemetry traces | API server, application controller, repo server, CMP sidecar | Off (`otlp.address` empty) | Where did the time go across processes for one reconciliation or request? |
| Log-based "Trace" lines | Every process that runs commands through `util/exec`; the controller's kubectl layer when `ARGOCD_TRACING_ENABLED=1` | Exec lines on; kubectl lines off | How long did one `helm`, `kustomize` or `git` invocation, or one apply, take? |
| Kubernetes events | API server and application controller | On (`--enable-k8s-event` defaults to `all`) | When did sync or health status change, who started an operation? |
| Runtime statistics | Controller, API server, repo server, CMP server, ApplicationSet controller | Every 10 minutes | Is memory or the goroutine count growing? |
| Goroutine dump, heap dump on signal | Controller, API server, repo server, CMP server | On | Where is a stuck process stuck? |
| pprof endpoints | Controller, API server, repo server, ApplicationSet controller | Off (`<component>.profile.enabled`) | Where do CPU and memory go? |
| Application status and conditions | Application controller, on the `Application` | On | What is the current state and the last error? See [[02 - The Application Resource End to End]] |

OpenTelemetry (OTel) is a vendor-neutral standard and SDK for traces, metrics and logs; OTLP is its wire protocol, and Argo CD exports traces over OTLP on gRPC. pprof is Go's built-in profiler, served over HTTP.

## Logs

### Format, level and timestamp

Every Argo CD binary uses logrus (a structured logging library for Go). `cli.SetLogFormat` and `cli.SetLogLevel` in `util/cli/cli.go` apply the `--logformat` and `--loglevel` flags at startup; the flag defaults come from environment variables, which the stock manifests fill from `argocd-cmd-params-cm`.

| Component | `argocd-cmd-params-cm` keys | Environment variables | Notes |
|---|---|---|---|
| Application controller | `controller.log.format`, `controller.log.level` | `ARGOCD_APPLICATION_CONTROLLER_LOGFORMAT`, `ARGOCD_APPLICATION_CONTROLLER_LOGLEVEL` | Also `--gloglevel` for client-go's klog output |
| API server | `server.log.format`, `server.log.level` | `ARGOCD_SERVER_LOGFORMAT`, `ARGOCD_SERVER_LOG_LEVEL` | Note `LOG_LEVEL`, not `LOGLEVEL`; also `--gloglevel` |
| Repo server | `reposerver.log.format`, `reposerver.log.level` | `ARGOCD_REPO_SERVER_LOGFORMAT`, `ARGOCD_REPO_SERVER_LOGLEVEL` | |
| Commit server | `commitserver.log.format`, `commitserver.log.level` | `ARGOCD_COMMIT_SERVER_LOGFORMAT`, `ARGOCD_COMMIT_SERVER_LOGLEVEL` | |
| ApplicationSet controller | `applicationsetcontroller.log.format`, `applicationsetcontroller.log.level`, `applicationsetcontroller.debug` | `ARGOCD_APPLICATIONSET_CONTROLLER_LOGFORMAT`, `..._LOGLEVEL`, `..._DEBUG` | `--debug` forces level `debug` and takes precedence |
| Notifications controller | `notificationscontroller.log.format`, `notificationscontroller.log.level` | `ARGOCD_NOTIFICATIONS_CONTROLLER_LOGFORMAT`, `..._LOGLEVEL` | |
| Dex wrapper | `dexserver.log.format`, `dexserver.log.level` | `ARGOCD_DEX_SERVER_LOGFORMAT`, `ARGOCD_DEX_SERVER_LOGLEVEL` | |
| CMP sidecar | none (sidecars do not read the ConfigMap) | `ARGOCD_CMP_SERVER_LOGFORMAT`, `ARGOCD_CMP_SERVER_LOGLEVEL` | Its help text also lists level `trace` |

The format is `json` (the default in every flag) or `text`. Levels are logrus levels: `debug`, `info` (default), `warn`, `error`. Three more environment variables shape the output, read in `util/log/logrus.go`:

- `ARGOCD_LOG_FORMAT_TIMESTAMP`: a Go time layout for the timestamp; empty means RFC 3339. The stock manifests fill it from `log.format.timestamp`, a key the ConfigMap documentation describes as "used for all components". At v3.6.3 the base manifests wire it into the controller, repo server, commit server, Dex, ApplicationSet and notifications Deployments, but not into `argocd-server`; set the variable on the API server yourself if you need the same layout there.
- `ARGOCD_LOG_FORMAT_ENABLE_FULL_TIMESTAMP=1`: full timestamps in `text` format.
- `FORCE_LOG_COLORS=1`: coloured `text` output.

All of these are environment variables, so a change in `argocd-cmd-params-cm` needs a rollout of the component ([[09 - Configuration Surfaces]] explains the timing rules).

### Fields you can filter on

Logs are only useful if you can select the lines for one application. The controller and the API server's audit helper attach the same three fields through `GetAppLogFields` in `util/app/log/log.go`: `application`, `app-namespace` and `project`. The controller's refresh pass adds `comparison-level`, `dest-server`, `dest-name` and `dest-namespace`; ApplicationSet logs use `applicationSet`, `appSet-namespace` and `project`.

The single most useful line is the controller's `Reconciliation completed`, written by a deferred function in `processAppRefreshQueueItem` after every refresh pass. It carries `time_ms` for the whole pass, `patch_ms` and `setop_ms`, plus one field per checkpoint the pass reached (`refresh_app_conditions_ms`, `compare_app_state_ms`, `set_app_managed_resources_ms`, `auto_sync_ms`, `persist_app_status_ms` and others). `util/stats/stats.go` `TimingStats.Timings` computes each checkpoint as the time since the previous one, so the fields add up to the total. Operations end with `Finished processing requested app operation` at `info` (at `debug` while waiting for a retry), carrying `phase`, `retryCount`, `revisions`, `time_ms` and checkpoints such as `initial_operation_stage_ms` and `sync_app_state_ms`; the queue wrapper adds a `debug` line `Finished processing app operation queue item` with `get_fresh_app_ms`. What each step does is in [[05 - The Application Controller]].

### Command lines and log-based traces

Every external command the repo server, CMP sidecar or controller runs through `util/exec` (`git`, `helm`, `kustomize`, plugin commands) is logged by `RunCommandExt`:

1. At `info`, the full command line with an `execID` (a random hex string) and the working directory `dir`, passed through a redactor when the caller supplied one.
2. At `debug`, the command's output with its `duration`.
3. At `error`, the error if the command failed.

`RunWithExecRunOpts` also wraps each command in a gitops-engine `LoggingTracer` span. This is not OpenTelemetry: when the span finishes, it writes an `info` line with the message `Trace`, `operation_name` set to `exec <binary>`, `time_ms`, and the `dir` and `args` baggage. Grepping for `"msg":"Trace"` with `operation_name":"exec helm"` is the quickest way to find slow chart renders without any tracing backend.

The controller's kubectl layer (`util/kube/kubectl.go`) uses the same `LoggingTracer` only when the environment variable `ARGOCD_TRACING_ENABLED` is `1`, which only the developer guide mentions (`docs/developer-guide/debugging-locally.md`). With it, gitops-engine writes `Trace` lines for `ApplyResource`, `CreateResource`, `UpdateResource`, `ReplaceResource`, `PatchResource`, `DeleteResource`, `GetResource`, `GetAPIResources`, `ConvertToVersion`, `GetServerVersion` and `AuthReconcile`. Without it a `NopTracer` discards them.

> [!warning] The kubectl logger ignores your level and format
> `util/kube/kubectl.go` creates its logger in a package-level variable with `log.NewWithCurrentConfig()`, which reads `ARGOCD_LOG_FORMAT` and `ARGOCD_LOG_LEVEL`. Those variables are only set by `cli.SetLogFormat` and `cli.SetLogLevel` when the command starts, after package initialisation, and the stock manifests do not set them. Derived from the code: that logger therefore writes JSON at `info` level even when the controller runs with `--logformat text` or `--loglevel debug`. Expect mixed formats in text mode, and do not expect debug output from that layer.

### API server call logs

Each gRPC call to the API server passes two logging interceptors ([[03 - The API Server]] gives the full chain):

- `logging.UnaryServerInterceptor` (go-grpc-middleware v2.3.4) logs `started call` and `finished call` with `protocol`, `grpc.component`, `grpc.service`, `grpc.method`, `grpc.method_type`, `peer.address`, `grpc.start_time`, `grpc.code` and `grpc.time_ms`. The level depends on the gRPC status code (`DefaultServerCodeToLevel`): `info` for `OK`, `NotFound`, `Canceled`, `AlreadyExists`, `InvalidArgument` and `Unauthenticated`; `warn` for `DeadlineExceeded`, `PermissionDenied`, `ResourceExhausted`, `FailedPrecondition`, `Aborted`, `OutOfRange` and `Unavailable`; `error` otherwise. A burst of `warn` lines with `grpc.code: PermissionDenied` is an RBAC problem; with `Unavailable`, a backend problem.
- `PayloadUnaryServerInterceptor` (`util/grpc/logging.go`) runs after authentication and logs `received unary call <method>` at `info` with `grpc.request.content` (the request body) and `grpc.request.claims` (the caller's token claims, with `groups` only at `debug`). A fixed list in `server/server.go`, `sensitiveMethods`, is excluded.

The repo server and CMP sidecar use the same started and finished interceptors without the payload logger.

> [!danger] Logs are sensitive data
> API server payload logs contain full request bodies for every method not in `sensitiveMethods`, including `ApplicationService.Create` and `Update`, so inline Helm values with a password land in the log. Claims identify users. Repo-server command lines are redacted only when the calling code supplies a redactor. Ship Argo CD logs to a store with access control and retention suited to secrets and personal data, and keep secrets out of Application specs.

### Runtime statistics and dumps on signal

The controller, API server, repo server and CMP server call three helpers from `github.com/argoproj/pkg/v2/stats` (v2.0.1) at startup; the ApplicationSet controller calls only the first:

- `StartStatsTicker(10 * time.Minute)`: every 10 minutes an `info` line `Alloc=<KiB> TotalAlloc=<KiB> Sys=<KiB> NumGC=<n> Goroutines=<n>`. A goroutine count that only grows is a leak or a stuck dependency.
- `RegisterStackDumper()`: on `SIGUSR1`, logs the statistics and a full goroutine dump between `*** goroutine dump...` and `*** end`.
- `RegisterHeapDumper("memprofile")`: on `SIGUSR2`, runs a garbage collection and writes a heap profile to `memprofile` in the working directory, logging `dumped heap profile to memprofile`.

The image's entrypoint is `tini`, which forwards signals to its child, so a signal sent to PID 1 in the container reaches the Argo CD process. The controller and API server manifests mount a writable volume at `/home/argocd`, their working directory. The repo server runs with a read-only root filesystem and has no writable mount there, so derived from the manifests a heap dump in the repo server fails with `could not create heap profile file`; use pprof there instead.

### pprof

The metrics servers of the controller (8082), API server (8083), repo server (8084) and ApplicationSet controller (its metrics address, `:8080` by default) register `/debug/pprof/` through `util/profile/profile.go`, `RegisterProfiler`. Every request reads the file `/home/argocd/params/profiler.enabled`, which the manifests project from `<component>.profile.enabled` in `argocd-cmd-params-cm`; anything other than exactly `true` returns HTTP 401 with `Profiler endpoint is not enabled in 'argocd-cmd-params-cm' ConfigMap`. Because the key is a projected file rather than an environment variable, it takes effect without a restart once the kubelet refreshes the ConfigMap volume. The endpoint has no authentication of its own, so restrict who can reach the metrics ports while it is on.

## Tracing

### What is traced

```mermaid
flowchart LR
    UI["UI or CLI"] -->|"gRPC or REST"| S["argocd-server (traced)"]
    S -->|"gRPC, traceparent"| R["argocd-repo-server (traced)"]
    C["argocd-application-controller (traced)"] -->|"gRPC, traceparent"| R
    R -->|"gRPC, traceparent"| P["CMP sidecar (traced)"]
    C -.->|"not traced"| K["Kubernetes API"]
    C -.->|"not traced"| X["Redis"]
    C -.->|"not traced"| CS["argocd-commit-server"]
    AS["ApplicationSet controller (no exporter)"] -->|"gRPC"| R
    S --> O["OTLP collector"]
    C --> O
    R --> O
    P --> O
```

Four binaries call `traceutil.InitTracer` when an OTLP address is set, each with a fixed `service.name`: `argocd-server`, `argocd-controller` (not `argocd-application-controller`), `argocd-repo-server` and `argocd-cmp-server`. The commit server, ApplicationSet controller, notifications controller and Dex do not initialise tracing at v3.6.3. Calls to the Kubernetes API, Redis and Git are not instrumented, so their time shows up only inside the enclosing Argo CD span.

Context crosses process boundaries in gRPC metadata as a W3C `traceparent` header (W3C Trace Context is the standard header format for trace IDs): the repo-server client (`reposerver/apiclient/clientset.go`), the CMP client (`cmpserver/apiclient/clientset.go`) and the API server's loopback gateway client install `otelgrpc` client handlers, and the API server, repo server and CMP server install `otelgrpc` server handlers. `InitTracer` sets the global propagator to `propagation.TraceContext{}`; a process that never called it propagates nothing, so if the controller does not trace, repo-server spans start new traces.

### Configuration

| Setting | `argocd-cmd-params-cm` key | Flag | Default | Meaning |
|---|---|---|---|---|
| Collector address | `otlp.address` | `--otlp-address` | empty, tracing off | `host:port` of an OTLP gRPC receiver |
| Plaintext | `otlp.insecure` | `--otlp-insecure` | `true` | `true` sends spans unencrypted; set `false` for TLS |
| Headers | `otlp.headers` | `--otlp-headers` | empty | `key=value` pairs separated by commas, split on the first `=` |
| Resource attributes | `otlp.attrs` | `--otlp-attrs` | empty | `key:value` pairs separated by commas |
| Sampling ratio | `otlp.sample.ratio` | `--otlp-sample-ratio` | `1.0` | Fraction of new traces recorded, 0.0 to 1.0 |

The stock manifests map each key to `ARGOCD_<COMPONENT>_OTLP_<SETTING>` for `SERVER`, `APPLICATION_CONTROLLER` and `REPO_SERVER`, so one ConfigMap entry configures all three. The CMP sidecar reads only its own `ARGOCD_CMP_SERVER_OTLP_*` variables, which you set on the sidecar container ([[07 - Config Management Plugins]]). Every change needs a restart.

Details from `util/trace/trace.go` worth knowing:

- **Sampling is parent-based.** The provider uses `ParentBased(TraceIDRatioBased(ratio))`. The controller's `controller.Refresh` and `controller.Operation` spans are roots (they start from `context.Background()`), so the controller's ratio decides; the repo server and plugins honour the decision carried in `traceparent`. A reconciliation is recorded whole or not at all. An incoming `traceparent` marked "not sampled" wins even with a ratio of 1.0.
- **TLS when `otlp.insecure` is `false`.** The collector CA comes from `OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE`, then `OTEL_EXPORTER_OTLP_CERTIFICATE`, then the entry for the collector host in `argocd-tls-certs-cm`, then the system roots. A client certificate for mutual TLS comes from the `..._CLIENT_CERTIFICATE` and `..._CLIENT_KEY` pair (signal-specific pair first). Unlike the upstream SDK, Argo CD refuses to start if the CA file is unreadable or empty, or if only half of a client pair is set.
- **Plaintext really means plaintext.** With `otlp.insecure` at its default `true`, the exporter is given insecure credentials explicitly, so the `OTEL_EXPORTER_OTLP_*CERTIFICATE` variables are ignored.
- **Header precedence.** `otlp.headers` replaces `OTEL_EXPORTER_OTLP_HEADERS` when set. Because `argocd-cmd-params-cm` is a ConfigMap, put tokens in a Secret and override the component's `ARGOCD_<COMPONENT>_OTLP_HEADERS` variable from it, as `docs/operator-manual/observability.md` shows.
- **Malformed attributes are dropped.** An attribute that does not split into exactly two parts on `:` is skipped with the warning `OTLP attr '<attr>' split with ':' length not 2`, so a value containing a colon (a URL, for example) is lost.
- **Out-of-range ratios fall back to 1.0.** The flag is range-checked, but the environment default is parsed by `env.ParseFloat64FromEnv`, which logs a warning and returns the default `1.0` for an unparsable or out-of-range value. `otlp.sample.ratio: "10%"` therefore samples everything.
- **Batching.** Spans go through the SDK's batch span processor; on shutdown the exporter is closed.

For collectors that need signed or refreshed credentials (AWS SigV4, OAuth), the upstream guidance is to send to an in-cluster OpenTelemetry Collector and authenticate from there.

### Span inventory

| Component | Span names | Attributes |
|---|---|---|
| Controller, refresh | `controller.Refresh`, `controller.CompareAppState`, `controller.GetRepoObjs`, `controller.GetRepoObjs.source` (one per source), `controller.diff`, `controller.autoSync`, `controller.persistAppStatus`, `controller.handleRefreshAnnotations` | `argocd.app.name`, `argocd.app.namespace`, `argocd.app.project`; per source `argocd.source.index`, `argocd.source.name`, `argocd.source.repo_url` (credentials stripped by `SanitizeRepoURL`), `argocd.revision`, `argocd.resolved_revision` |
| Controller, operation | `controller.Operation`, `controller.SyncAppState`, `controller.executeHooks`, `controller.cleanupHooks`, `controller.finalizeApplicationDeletion` | app attributes; `argocd.hook.type` |
| gitops-engine sync | `sync.Sync`, `sync.getSyncTasks`, `sync.runTasks`, `sync.apply`, `sync.prune`, `sync.Terminate` | `argocd.sync.started`, `argocd.sync.dry_run`, `argocd.sync.num_tasks`, `argocd.resource.group`, `kind`, `namespace`, `name` |
| Repo server | gRPC server span, `reposerver.GenerateManifest`, `reposerver.GenerateManifests`, `reposerver.checkoutRevision`, `repository.runConfigManagementPluginSidecars`, `repository.generateManifestsCMP` | `argocd.app.name`, `argocd.revision`, `argocd.repo.url`, `argocd.app.source_type` |
| Repo server to plugin stream | `cmp.SendRepoStream`, `cmp.CompressFiles`, `cmp.sendFile`; on the sidecar `cmp.ReceiveRepoStream`, `cmp.receiveFile`, `cmp.Untgz` | |
| CMP sidecar | gRPC server span, `plugin.generateManifestGeneric`, `plugin.runCommand` | `command` |
| API server | gRPC server spans, `otelhttp` spans for `/api/badge`, logout, extensions, the Dex proxy, `/auth/login` and `/auth/callback`; `server.ArgoCDServer.Authenticate`, `server.ArgoCDServer.getClaims`, `session.SessionManager.VerifyToken`, `oidc.*` spans | |

Spans that end with an error carry the error status and an error event (`traceutil.EndSpan`).

```mermaid
sequenceDiagram
    participant C as "controller.Refresh"
    participant R as "repo server"
    participant P as "CMP sidecar"
    C->>C: "controller.CompareAppState"
    C->>C: "controller.GetRepoObjs.source (index 0)"
    C->>R: "GenerateManifest RPC, traceparent"
    R->>R: "reposerver.GenerateManifest"
    R->>R: "reposerver.checkoutRevision"
    R->>R: "reposerver.GenerateManifests"
    R->>P: "cmp.SendRepoStream, traceparent"
    P->>P: "plugin.runCommand"
    P-->>R: "manifests"
    R-->>C: "ManifestResponse"
    C->>C: "controller.diff, controller.autoSync, controller.persistAppStatus"
```

## Kubernetes events

`util/argo/audit_logger.go`, `AuditLogger`, writes a Kubernetes `Event` and an `info` log line together. Reasons at v3.6.3:

| Reason | Written by | When |
|---|---|---|
| `ResourceUpdated` | Controller (`persistAppStatus`); API server | Sync status or health status changed (`Updated sync status: OutOfSync -> Synced`, `Updated health status: ...`); Application, ApplicationSet or project updated through the API |
| `OperationStarted` | Controller (`autoSync`); API server (sync, rollback) | An automated or manual operation was initiated |
| `OperationCompleted` | Controller | An operation reached a completed phase |
| `StatusRefreshed` | Controller | Used as a `Warning` when deleting application resources fails |
| `ResourceCreated`, `ResourceDeleted` | API server | Application, ApplicationSet or project created or deleted through the API |
| `ResourceActionRan` | API server | A resource action ran ([[10 - Resource Actions]]) |

Events about Applications, ApplicationSets and projects are created in the object's namespace; events about other resources go to the Argo CD namespace with the original namespace in a `resource-namespace` annotation. The annotations carry `dest-server`, `dest-namespace` and, for API-initiated events, `user`. `resource.includeEventLabelKeys` and `resource.excludeEventLabelKeys` in `argocd-cm` copy chosen Application and project labels onto the events, so you can route them by team.

`--enable-k8s-event` (`ARGOCD_ENABLE_K8S_EVENT`) on the controller and API server takes `all` (default), `none`, or a list of reasons. A disabled reason writes neither the event nor the log line.

> [!warning] Events are not an audit log
> Kubernetes deletes events after the API server's `--event-ttl`, one hour by default. `LogAppProjEvent` drops its fields, so project events do not record the user. Treat events as a short-lived activity feed; for an audit trail, ship the API server logs (with payload and claims) and the events to durable storage, or use Kubernetes API audit logging.

## Example

Ravi runs Argo CD for 900 applications. He wants traces for 10% of reconciliations in a Tempo-compatible backend behind an in-cluster OpenTelemetry Collector that requires TLS and a bearer token, JSON logs with millisecond timestamps everywhere, temporary debug logs on the repo server while he chases a slow chart, the profiler on the controller for an hour, and traces from the CMP sidecar too.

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
  otlp.address: "otel-collector.observability.svc:4317"
  otlp.insecure: "false"
  otlp.attrs: "deployment.environment:prod,k8s.cluster.name:in-cluster"
  otlp.sample.ratio: "0.1"
  log.format.timestamp: "2006-01-02T15:04:05.000Z07:00"
  reposerver.log.level: "debug"
  controller.profile.enabled: "true"
---
apiVersion: v1
kind: Secret
metadata:
  name: argocd-otlp-auth
  namespace: argocd
stringData:
  headers: "authorization=Bearer REPLACE_ME"
```

```yaml
# not-validated: strategic merge patch fragments for the stock Deployments and StatefulSet
apiVersion: apps/v1
kind: Deployment
metadata:
  name: argocd-server
spec:
  template:
    spec:
      containers:
        - name: argocd-server
          env:
            - name: ARGOCD_SERVER_OTLP_HEADERS
              valueFrom:
                secretKeyRef:
                  name: argocd-otlp-auth
                  key: headers
            # Not wired from log.format.timestamp in the base manifests
            - name: ARGOCD_LOG_FORMAT_TIMESTAMP
              value: "2006-01-02T15:04:05.000Z07:00"
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: argocd-repo-server
spec:
  template:
    spec:
      containers:
        - name: argocd-repo-server
          env:
            - name: ARGOCD_REPO_SERVER_OTLP_HEADERS
              valueFrom:
                secretKeyRef:
                  name: argocd-otlp-auth
                  key: headers
        - name: my-plugin
          env:
            - name: ARGOCD_CMP_SERVER_OTLP_ADDRESS
              value: "otel-collector.observability.svc:4317"
            - name: ARGOCD_CMP_SERVER_OTLP_INSECURE
              value: "false"
            - name: ARGOCD_CMP_SERVER_OTLP_SAMPLE_RATIO
              value: "0.1"
            - name: ARGOCD_CMP_SERVER_OTLP_HEADERS
              valueFrom:
                secretKeyRef:
                  name: argocd-otlp-auth
                  key: headers
          volumeMounts:
            # Sidecars do not mount argocd-tls-certs-cm by default
            - name: tls-certs
              mountPath: /app/config/tls
---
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
            - name: ARGOCD_APPLICATION_CONTROLLER_OTLP_HEADERS
              valueFrom:
                secretKeyRef:
                  name: argocd-otlp-auth
                  key: headers
```

The collector's private CA goes into `argocd-tls-certs-cm` under the host name `otel-collector.observability.svc` (`argocd cert add-tls otel-collector.observability.svc --from ca.crt`), which the controller, API server and repo server already mount at `/app/config/tls`.

> [!info] Built from
> `docs/operator-manual/observability.md` ("Enabling tracing", "Collector TLS and authentication"), `docs/operator-manual/argocd-cmd-params-cm.yaml`, the base manifests in `manifests/base/` (environment wiring, `tls-certs` volume name, profiler projection) and `util/trace/trace.go` at v3.6.3. The repo-server `volumes` entry `tls-certs` exists in the stock repo-server Deployment; `my-plugin` stands for your sidecar's container name. The ConfigMap needs a rollout of all three components; the profiler key takes effect without one.

After the rollout, one in ten controller refresh passes produces a trace whose root is `controller.Refresh` with `argocd.app.name`; the matching `reposerver.GenerateManifest` and `plugin.runCommand` spans hang under `controller.GetRepoObjs.source`. Repo-server logs include each `helm template` command line and, at debug, its output; Ravi sets the level back to `info` afterwards, because debug output includes rendered manifests. He reads a heap profile with `go tool pprof http://localhost:8082/debug/pprof/heap` through a port-forward, then sets `controller.profile.enabled` back to `false`.

## Under the hood

The order in which the code runs, all in `argo-cd` at v3.6.3 unless named otherwise:

1. **Flag parsing** in each `cmd/<component>/commands/*.go`. Log and OTLP flags take their defaults from `env.StringFromEnv`, `env.ParseBoolFromEnv`, `env.ParseStringToStringFromEnv`, `env.StringsFromEnv` and `env.ParseFloat64FromEnv` (`util/env/env.go`); the sample ratio flag is registered with `cli.BoundedFloat64Var`, which rejects explicit flag values outside 0.0 to 1.0.
2. **`cli.SetLogFormat` and `cli.SetLogLevel`** (`util/cli/cli.go`) set the global logrus formatter and level and export `ARGOCD_LOG_FORMAT` and `ARGOCD_LOG_LEVEL` so loggers created later with `log.NewWithCurrentConfig` (`util/log/logrus.go`) match. An unknown format is fatal; an empty format means text. `cli.SetGLogLevel` (controller and API server) sets klog's `-v`.
3. **`stats.RegisterStackDumper`, `StartStatsTicker`, `RegisterHeapDumper`** (`argoproj/pkg/v2` `stats/stats_linux.go`, v2.0.1) start their goroutines.
4. **`traceutil.InitTracer`** (`util/trace/trace.go`), only when `otlpAddress` is not empty: builds the resource (`service.name` plus `otlp.attrs`), the gRPC exporter options (plaintext credentials or `collectorTLSCredentials`), headers, the exporter, a batch span processor, a `ParentBased(TraceIDRatioBased)` sampler, and sets the global tracer provider and the `TraceContext` propagator. A failure is fatal (`failed to initialize tracing`).
5. **gRPC servers and clients** register `otelgrpc.NewServerHandler()` (`server/server.go`, `reposerver/server.go`, `cmpserver/server.go`) and `otelgrpc.NewClientHandler()` (`reposerver/apiclient/clientset.go`, `cmpserver/apiclient/clientset.go`, the API server's gateway dial options, `pkg/apiclient/apiclient.go`), and logging interceptors (`logging.UnaryServerInterceptor` with `grpc_util.InterceptorLogger`, plus `PayloadUnaryServerInterceptor` on the API server).
6. **Per request or reconciliation**, package-level tracers (`otel.Tracer("github.com/argoproj/argo-cd/v3/controller")` in `controller/state.go`, likewise in `reposerver/repository/repository.go`, `gitops-engine/pkg/sync/sync_context.go`, `cmpserver/plugin/plugin.go`, `util/cmp/stream.go`, `server/server.go`, `util/session`, `util/oidc`) start spans; `setAppTraceAttrs` adds the app attributes only when the span is recording; `traceutil.EndSpan` records errors.
7. **Command execution**: `util/exec/exec.go` `RunWithExecRunOpts` opens a `LoggingTracer` span, `RunCommandExt` logs the command line and output, and the span's `Finish` logs `Trace` (`gitops-engine/pkg/utils/tracing/logging.go`).
8. **Events**: `AuditLogger.logEvent` logs the message with its fields, then creates the `Event` through the Kubernetes client; a failure logs `Unable to create audit event`.
9. **Profiling**: `profile.RegisterProfiler` (`util/profile/profile.go`) wraps every pprof handler in a check of `ARGOCD_ENABLE_PROFILER_FILE_PATH` (default `/home/argocd/params/profiler.enabled`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| No traces at all | `otlp.address` empty, components not restarted, or the collector expects OTLP over HTTP (port 4318) | Set the key, roll out, point at the collector's OTLP gRPC receiver |
| Component crash-loops after enabling TLS to the collector | CA file unreadable or empty, or only one of client certificate and key set | Fix the paths; set both halves of the client pair |
| Spans never arrive although the address is right, TLS handshake errors | `otlp.insecure: "false"` against a plaintext receiver (or the reverse), or the collector CA not trusted | Match the receiver's TLS mode; add the CA to `argocd-tls-certs-cm` and restart |
| Repo-server spans appear as separate traces | The controller is not tracing, so it sends no `traceparent` | Enable tracing on the controller and API server too |
| Sampling seems ignored, everything is traced | `otlp.sample.ratio` unparsable or out of range in the ConfigMap, silently replaced by 1.0 | Use a plain decimal such as `0.1`; check the startup warning |
| Plugin spans missing | CMP sidecars do not read `argocd-cmd-params-cm` | Set `ARGOCD_CMP_SERVER_OTLP_*` on the sidecar |
| A resource attribute never appears | Its value contained `:` and was dropped | Avoid colons in `otlp.attrs` values; add the attribute in the collector instead |
| API server timestamps differ from other components | `log.format.timestamp` not wired into `argocd-server` | Set `ARGOCD_LOG_FORMAT_TIMESTAMP` on the API server |
| `--loglevel debug` on the controller still shows no kubectl debug detail; JSON lines in text mode | The `util/kube` logger is fixed at package initialisation | Use `ARGOCD_TRACING_ENABLED=1` for apply timings |
| Secrets or personal data in the log store | API server payload logs, debug output with rendered manifests | Restrict log access and retention; keep secrets out of specs; avoid long-lived debug |
| `/debug/pprof/` returns 401 | `<component>.profile.enabled` is not exactly `true`, or the projected file is not refreshed yet | Set the key; wait for the kubelet sync |
| Heap dump via `SIGUSR2` fails in the repo server | Read-only root filesystem, no writable working directory | Use pprof on port 8084 |
| Events for last night's failed sync are gone | Kubernetes event TTL (1 hour by default) | Export events to durable storage |
| Log volume explodes | API server logs every call and payload at `info`; debug left on | Raise the API server level to `warn` if you do not need call logs; filter at the collector |

## Debugging

- **Follow one application:** filter logs on `application=<name>` and `app-namespace`. In the controller, read `Refreshing app status (<reason>), level (<n>)` then `Reconciliation completed` with its `*_ms` fields. In the repo server, read the `GenerateManifest` cache lines ([[04 - The Repo Server]]) and the `Trace` lines with `operation_name: exec helm` or `exec kustomize`.
- **Find slow commands without a tracing backend:** search for `"msg":"Trace"` and sort by `time_ms`. Each line's `args` shows the command; `execID` links it to the command-line log and to any error.
- **Check tracing started:** a fatal `failed to initialize tracing: ...` at startup means a configuration error (for example an unreadable CA file). Argo CD writes no log line for successful exports, so verify in the backend that `service.name` values `argocd-controller`, `argocd-repo-server`, `argocd-server` and `argocd-cmp-server` appear.
- **API errors by method:** filter API server `finished call` lines on `grpc.code` other than `OK`, group by `grpc.method`.
- **Who did what:** `kubectl get events -n argocd --field-selector involvedObject.kind=Application` within the TTL; the `user` annotation and the API server's `received unary call` line with `grpc.request.claims` identify the caller.
- **Stuck process:** send `SIGUSR1` to get a goroutine dump in the log; with the profiler on, `go tool pprof http://<pod>:8082/debug/pprof/goroutine` gives the same as a profile.
- **Memory growth:** watch the 10-minute `Alloc=... Goroutines=...` lines, then `go tool pprof .../debug/pprof/heap`. `GOMEMLIMIT` and sizing are in [[06 - Performance Tuning]].

## When to use which signal

| Question | Signal | Why |
|---|---|---|
| Is the fleet healthy, should someone be paged? | Metrics and alerts | Cheap, aggregated, alertable |
| Why is this one application slow? | Controller `Reconciliation completed` fields, then a trace | Per-app timings without a backend; traces add the repo-server side |
| Which chart or plugin is slow? | `Trace` exec lines, or `reposerver.GenerateManifests` spans | Command-level timing |
| Where does a sync spend its time? | `controller.Operation` trace with `sync.*` spans; `ARGOCD_TRACING_ENABLED=1` for per-apply lines | Waves, hooks and applies laid out in time |
| Who synced, rolled back or ran an action? | API server payload logs and events, shipped to durable storage | Claims and `user` field; events alone expire |
| Memory or CPU growth in one component | Runtime statistics lines, pprof | In-process view |
| A process seems hung | `SIGUSR1` goroutine dump | Works without any setup |

## Sources

- `argo-cd` `util/log/logrus.go`, `NewWithCurrentConfig`, `CreateFormatter`, at v3.6.3
- `argo-cd` `util/cli/cli.go`, `SetLogFormat`, `SetLogLevel`, `SetGLogLevel`, at v3.6.3
- `argo-cd` `common/common.go`, `EnvLogFormat`, `EnvLogLevel`, `EnvLogFormatTimestamp`, `EnvLogFormatEnableFullTimestamp`, metrics port constants, at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `cmd/argocd-server/commands/argocd_server.go`, `cmd/argocd-repo-server/commands/argocd_repo_server.go`, `cmd/argocd-cmp-server/commands/argocd_cmp_server.go`, `cmd/argocd-commit-server/commands/argocd_commit_server.go`, `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`, `cmd/argocd-notification/commands/argocd_notification.go`, `cmd/argocd-dex/commands/argocd_dex.go`, flag definitions, at v3.6.3
- `argo-cd` `util/trace/trace.go`, `InitTracer`, `collectorTLSCredentials`, `EndSpan`, at v3.6.3
- `argo-cd` `util/env/env.go`, `StringFromEnv`, `ParseFloat64FromEnv`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `processAppRefreshQueueItem`, `persistAppStatus`, `setOperationState`; `controller/state.go`, `setAppTraceAttrs`, `GetRepoObjs`, `CompareAppState`; `controller/hook.go`; `controller/sync.go`, at v3.6.3
- `argo-cd` `reposerver/server.go`, `reposerver/repository/repository.go`, `reposerver/apiclient/clientset.go`, `cmpserver/server.go`, `cmpserver/plugin/plugin.go`, `cmpserver/apiclient/clientset.go`, `util/cmp/stream.go`, at v3.6.3
- `argo-cd` `server/server.go`, `sensitiveMethods`, interceptor chain, `otelhttp` handlers, at v3.6.3
- `argo-cd` `util/grpc/logging.go`, `PayloadUnaryServerInterceptor`, `logRequest`, `InterceptorLogger`, at v3.6.3
- `argo-cd` `util/app/log/log.go`, `GetAppLogFields`; `util/stats/stats.go`, `TimingStats`, at v3.6.3
- `argo-cd` `util/exec/exec.go`, `RunWithExecRunOpts`, `RunCommandExt`; `util/kube/kubectl.go`; `gitops-engine/pkg/utils/tracing/logging.go`; `gitops-engine/pkg/utils/kube/ctl.go`, `resource_ops.go`; `gitops-engine/pkg/sync/sync_context.go`, at v3.6.3
- `argo-cd` `util/argo/audit_logger.go`, `AuditLogger`, `setK8sEventList`, `DefaultEnableEventList`, at v3.6.3
- `argo-cd` `util/profile/profile.go`, `RegisterProfiler`, at v3.6.3
- `argo-cd` `manifests/base/` (server, repo-server, application-controller, commit-server, dex, applicationset-controller, notification manifests) and `Dockerfile` (`ENTRYPOINT ["/usr/bin/tini", "--"]`, `WORKDIR /home/argocd`), at v3.6.3
- `argo-cd` `docs/operator-manual/observability.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/argocd-cm.yaml`, `docs/operator-manual/high_availability.md` ("CPU/Memory Profiling"), `docs/developer-guide/debugging-locally.md`, at v3.6.3
- `argoproj/pkg` `stats/stats_linux.go` at v2.0.1 (fetched 2026-11-30)
- `grpc-ecosystem/go-grpc-middleware` `interceptors/logging/options.go`, `interceptors.go`, `logging.go` at v2.3.4 (fetched 2026-11-30)
- tini README, "Understanding Tini": https://github.com/krallin/tini (read 2026-11-30)
- W3C Trace Context recommendation: https://www.w3.org/TR/trace-context/
- OpenTelemetry Protocol specification, default ports 4317 (gRPC) and 4318 (HTTP): https://opentelemetry.io/docs/specs/otlp/ (read 2026-11-30)
- Kubernetes `kube-apiserver` reference, `--event-ttl` (default 1h0m0s): https://kubernetes.io/docs/reference/command-line-tools-reference/kube-apiserver/ (read 2026-11-30)

## Key takeaways

- Metrics say that something is wrong; logs, traces and profiles say why. Argo CD produces all of them, but tracing and profiling are off by default.
- Logs are JSON at `info` by default, configured per component through `argocd-cmd-params-cm` keys that become environment variables, so changes need a rollout. Filter on `application`, `app-namespace` and `project`.
- `Reconciliation completed` with its `*_ms` fields and the `Trace` lines for every external command are a usable timing tool without any tracing backend.
- Tracing covers the API server, controller (`service.name` `argocd-controller`), repo server and CMP sidecars; context travels in W3C `traceparent`; sampling is parent-based, so the controller's ratio decides for a whole reconciliation.
- Collector TLS is opt-in (`otlp.insecure` defaults to `true`), strict about certificate files, and headers with tokens belong in a Secret-backed environment variable.
- The commit server, ApplicationSet controller, notifications controller, Kubernetes API calls, Redis and Git are not traced.
- API server logs contain request bodies and claims: treat them as sensitive. Kubernetes events expire after an hour by default and are no audit log on their own.

## Common misconceptions

- **"Setting `otlp.address` is enough for everything."** CMP sidecars ignore `argocd-cmd-params-cm`, and the commit server and ApplicationSet controller have no exporter at all.
- **"A sample ratio of 0.1 on the repo server means 10% of its spans."** The sampler is parent-based; for controller-initiated calls the controller's decision applies.
- **"`otlp.insecure: false` plus `OTEL_EXPORTER_OTLP_INSECURE=true` gives plaintext."** Argo CD passes explicit TLS credentials; the variable does not override `false`. And with `true`, the certificate variables are ignored.
- **"Debug logs are harmless."** Debug output includes command output (rendered manifests) and full group claims; leaving it on fills storage and leaks data.
- **"Kubernetes events are the audit trail."** They expire, and project events do not record the user.
- **"pprof is protected by Argo CD auth."** It sits on the metrics port with no authentication; only the enable flag guards it.

## Self-check questions

1. Which environment variable sets the API server's log level, and why might a copy-paste from the repo-server manifest not work?
2. Which four `service.name` values can appear in your tracing backend, and which Argo CD components never appear?
3. The controller samples at 0.1 and the repo server at 1.0. What fraction of repo-server `GenerateManifest` calls made by the controller are recorded, and why?
4. A team sets `otlp.sample.ratio: "5%"`. What happens?
5. Where do you find, without any tracing backend, how long each `helm template` took?
6. Why can `controller.profile.enabled` be switched without restarting the controller, while `controller.log.level` cannot?
7. Name two reasons Kubernetes events are not enough as an audit trail for Argo CD.

> [!success]- Answers
> 1. `ARGOCD_SERVER_LOG_LEVEL` (the other components use `..._LOGLEVEL`, for example `ARGOCD_REPO_SERVER_LOGLEVEL`). A copied name with the wrong spelling is simply ignored and the default `info` applies.
> 2. `argocd-server`, `argocd-controller`, `argocd-repo-server`, `argocd-cmp-server`. The commit server, ApplicationSet controller, notifications controller and Dex never initialise tracing.
> 3. About 10%. The controller's root span is sampled at 0.1 and the decision travels in `traceparent`; the repo server's `ParentBased` sampler follows the parent. Calls from the API server follow the API server's decision instead.
> 4. `ParseFloat64FromEnv` cannot parse `5%`, logs a warning and returns the default 1.0, so every trace is recorded.
> 5. In the repo-server log: each command produces an `info` line with the command and `execID`, and a `Trace` line with `operation_name: exec helm` and `time_ms`.
> 6. The profiler key is projected as a file that `RegisterProfiler` re-reads on every request; the log level is an environment variable read once at startup.
> 7. Events expire after the kube-apiserver's `--event-ttl` (1 hour by default); `LogAppProjEvent` drops the `user` field; events can be disabled per reason with `--enable-k8s-event`; and they do not capture request bodies.

## Exercises

1. Read `util/trace/trace.go` and write down, for each combination of `otlp.insecure` and the `OTEL_EXPORTER_OTLP_CERTIFICATE`, `..._CLIENT_CERTIFICATE` and `..._CLIENT_KEY` variables, whether the component starts and how it connects.
2. Predict the span tree for a two-source Application (a Helm chart plus a `ref` source for values) during one refresh, naming each span and its attributes. Check your answer against `GetRepoObjs` in `controller/state.go`.
3. Design a log pipeline for Argo CD that keeps API server payload logs for 90 days with restricted access, drops `started call` lines, keeps controller `Reconciliation completed` lines for 14 days, and exports events. Write down which fields you index.
4. Read `sensitiveMethods` in `server/server.go` and list three API methods whose request bodies are logged and could contain sensitive values.
5. On your own cluster (optional), enable `ARGOCD_TRACING_ENABLED=1` on a test controller and compare the `Trace` lines of one sync with the `sync.apply` spans of the same sync.

## What changed in your mental model?

Before: Argo CD observability means its Prometheus metrics and `kubectl logs`. After: there are layers with different costs and audiences. Structured logs with per-app fields and timing checkpoints answer most "why is this app slow" questions without extra infrastructure; `Trace` lines time every external command; OpenTelemetry traces join the controller, repo server and plugins into one picture, governed by the controller's sampling decision; events are a short-lived feed; and profiles and dumps are the last resort inside a process. Each layer has its own configuration surface, defaults and data-protection consequences.

## Can you explain this to a teammate?

A teammate says: "Tracing is on, we set `otlp.address`, but plugin renders never show up and the repo-server spans are all separate traces." In two minutes, explain which components read the ConfigMap, how the sidecar is configured, why the controller must trace for `traceparent` to flow, and what the parent-based sampler does with the ratios.

## Red-team this design

> To debug a slow fleet, an operator sets `server.log.level: debug`, `reposerver.log.level: debug` and `controller.log.level: debug` permanently, ships all logs to a shared log index readable by every developer, enables `controller.profile.enabled`, `server.profile.enabled` and `reposerver.profile.enabled` with the metrics Service exposed through an Ingress so dashboards can scrape it, sets `otlp.address` to a SaaS endpoint with `otlp.headers: "x-api-key=..."` in `argocd-cmd-params-cm`, leaves `otlp.insecure` at its default, and relies on Kubernetes events for the sync audit trail.

What can go wrong?

> [!success]- Discussion
> - **Permanent debug:** repo-server debug logs contain rendered manifests, API server debug logs include full group claims, and volume multiplies storage costs. Use debug briefly, per component.
> - **Shared log index:** payload logs with request bodies and claims, and command lines, become readable by every developer. Logs need access control matching the secrets that can appear in them.
> - **pprof behind an Ingress:** the profiler has no authentication; anyone who can reach the Ingress can read `/debug/pprof/cmdline` (the process command line and its flags), goroutine stacks and allocation profiles, and start CPU profiles and execution traces that cost CPU on the controller. Keep metrics ports internal and the profiler off except during investigations.
> - **API key in the ConfigMap:** `argocd-cmd-params-cm` is readable by anyone with ConfigMap read access in the namespace, and it often lives in Git. Put the header in a Secret and inject it into `ARGOCD_<COMPONENT>_OTLP_HEADERS`.
> - **`otlp.insecure` default:** spans and the API key travel in plaintext to a SaaS endpoint across the internet, if the endpoint accepts it at all. Set `false` and trust the right CA; better, send to an in-cluster collector that authenticates to the vendor.
> - **Events as audit trail:** they expire after an hour by default and project events lack the user. Ship API server logs and events to durable, access-controlled storage.
> - **Better design:** `info` level by default with short debug windows, a restricted log store with retention rules, profiler off and metrics internal, OTLP to an in-cluster collector over TLS with credentials from Secrets, a sampling ratio such as 0.05 to 0.1 set the same on all components, and a durable audit pipeline.

## Common interview and system-design question

*"Argo CD reconciliations got slow last week. How would you find out why, and what observability would you have set up in advance?"* A strong answer starts from metrics (`argocd_app_reconcile`, repo-server pending requests, Git request rates; see [[03 - Argo CD Metrics and Alerting]]), narrows to applications using the controller's `Reconciliation completed` fields, then to commands with repo-server `Trace` lines or to spans in a trace. It describes tracing with a parent-based sampler set on the controller, propagation to the repo server and plugins, and what is not traced (Kubernetes API, Redis, Git, commit server). Strong candidates mention log data sensitivity, event TTLs, and using pprof or goroutine dumps for in-process problems.

## What to build next

Do exercise 2 with `controller/state.go` open, then read [[05 - Argo CD Disaster Recovery and Backups]]: knowing what Argo CD logs and stores tells you what you lose when it goes away.

**Next:** [[05 - Argo CD Disaster Recovery and Backups]]
