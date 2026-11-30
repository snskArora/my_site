#argocd #rollouts #scaling #observability #troubleshooting

# Operating Rollouts

> [!abstract] What you will learn
> - How to run the Argo Rollouts controller in production: replicas and leader election, worker threads, API rate limits, resync, instance IDs, namespaced mode, upgrades and memory.
> - How the HorizontalPodAutoscaler and the VerticalPodAutoscaler work with a Rollout through its `/scale` subresource, how each strategy splits an autoscaled replica count, and what to tell Argo CD about `spec.replicas`.
> - How `restartAt` restarts pods without a new rollout, the exact concurrency rule the controller uses, and why a one-replica Rollout goes down during a restart.
> - How fast rollbacks and `rollbackWindow` skip steps, how many revisions a window really covers, and why `kubectl argo rollouts undo` fights GitOps.
> - What happens to the new ReplicaSet after an abort (`abortScaleDownDelaySeconds`), and how injected anti-affinity keeps new pods off old nodes.
> - The kubectl plugin and dashboard for day-two work, including the security posture of the in-cluster dashboard.
> - Every controller metric at v1.10.2, what the `phase` label of `rollout_info` really contains, and which alerts to write.

## The problem

The earlier chapters explain how a single update moves through steps. Operating Rollouts is everything around that: the controller itself has to stay up and keep pace with hundreds of Rollouts; autoscalers change replica counts in the middle of a canary; someone needs to restart pods to pick up a rotated Secret without triggering a new release; a bad version needs to go away now, not after ten minutes of steps; cluster autoscaling should not reshuffle pods that just started; and on-call needs tools and alerts that tell them what is stuck and why.

Ravi runs Argo Rollouts for a dozen teams. This chapter is his runbook: what each knob does in the code at v1.10.2, what the documentation says, and where the two differ.

## The controller in production

The controller is one Deployment, `argo-rollouts`, in the `argo-rollouts` namespace for the standard `install.yaml` ([[02 - Rollouts Architecture and the Rollout Resource]] describes the controllers inside it). The base manifest (`manifests/base/argo-rollouts-deployment.yaml` at v1.10.2) runs one replica with ports `8090` (metrics) and `8080` (healthz, used by the liveness probe).

The flags that matter for operations are defined in `cmd/rollouts-controller/main.go`, with defaults in `controller/controller.go` and `utils/defaults/defaults.go`:

| Flag | Default | Meaning |
|---|---|---|
| `--leader-elect` | `true` | Run leader election, so extra replicas stand by instead of acting at once |
| `--leader-election-lease-duration`, `--leader-election-renew-deadline`, `--leader-election-retry-period` | 15s, 10s, 2s | Lease timing for failover |
| `--rollout-threads` | 10 | Rollout workers |
| `--experiment-threads` | 10 | Experiment workers ([[07 - Experiments]]) |
| `--analysis-threads` | 30 | AnalysisRun workers (the flag's help text wrongly says "Experiment controller") |
| `--service-threads`, `--ingress-threads` | 10, 10 | Service and Ingress workers |
| `--qps`, `--burst` | 40, 80 | Client-side rate limit towards the Kubernetes API |
| `--rollout-resync` | 900 (seconds) | Full resync period, 15 minutes |
| `--instance-id` | empty | Only reconcile objects whose label `argo-rollouts.argoproj.io/controller-instance-id` matches |
| `--namespaced` | `false` | Watch one namespace only, without cluster-wide RBAC (the `namespace-install.yaml` flavour, which does not include the CRDs) |
| `--metricsPort`, `--healthzPort` | 8090, 8080 | Metrics and health endpoints |
| `--loglevel`, `--logformat` | `info`, text | Logging |
| `--controllers` | all | Run only some controllers; at v1.10.2 only `analysis` is supported |

> [!tip] More replicas give failover, not throughput
> With leader election on, only the leader reconciles. Running two replicas shortens the outage when a node dies (one lease duration, 15 seconds by default) but does not spread the load. For load, raise the worker threads and `--qps`/`--burst` together.

**Upgrades.** The installation page says the controller "doesn't hold any external state" and that in-flight rollouts pause while the controller is replaced and resume when the new one becomes active (`docs/installation.md` at v1.10.2). Upgrade the CRDs with the controller; the namespaced flavour needs them applied separately.

**Memory.** Every Rollout keeps up to `revisionHistoryLimit` old ReplicaSets (default 10, `DefaultRevisionHistoryLimit`), and the controller caches them all. The best-practices page reports a user who cut controller memory by 27% across 1290 Rollouts by lowering `revisionHistoryLimit` from 10 to 0 (`docs/best-practices.md`). The trade-off: a ReplicaSet that no longer exists cannot be the target of a fast rollback or a rollback window.

**Several controllers in one cluster.** Use `--instance-id` and label each Rollout with the matching `argo-rollouts.argoproj.io/controller-instance-id`, or run namespaced controllers. A Rollout that no controller selects simply never progresses; Argo CD then shows it `Progressing` with "Waiting for rollout spec update to be observed" ([[08 - Rollouts with Argo CD]]).

## Autoscaling

### The HorizontalPodAutoscaler

The HorizontalPodAutoscaler (HPA, the Kubernetes controller that changes a workload's replica count from metrics) scales a Rollout the same way it scales a Deployment, through the `/scale` subresource. The Rollout CRD declares it in `manifests/crds/rollout-crd.yaml`:

```yaml
# not-validated: excerpt of the CRD's subresources block
subresources:
  scale:
    labelSelectorPath: .status.selector
    specReplicasPath: .spec.replicas
    statusReplicasPath: .status.HPAReplicas
  status: {}
```

The HPA reads the current count from `status.HPAReplicas`, finds pods through `status.selector`, and writes its decision into `spec.replicas`. The Rollouts controller then distributes that total according to the strategy (`docs/features/hpa-support.md` at v1.10.2):

| Strategy | What an HPA change does |
|---|---|
| Blue-green | Both active and preview ReplicaSets follow `spec.replicas`, so they scale together; after promotion only the active one remains |
| Blue-green with `previewReplicaCount` | The preview stays pinned at `previewReplicaCount`; only the active ReplicaSet follows the HPA. The docs warn that the pin "always takes precedence regardless of the current load" |
| Basic canary | The new total is split by the current weight. The docs give `ceil(total × weight / 100)` canary pods; the real split is the closest achievable ratio inside the surge limits ([[04 - Canary Deployments]]) |
| Canary with traffic routing | The canary is sized from the weight and the stable follows the total; traffic is split by the router regardless of pod counts |
| Canary with traffic routing and `setCanaryScale` | The canary is pinned; the HPA total drives only the stable |

Two warnings from the HPA page are worth keeping. One HPA covers both versions, because both share the selector's labels: if the canary has a CPU or memory problem, the HPA "will see a high average metric across all pods and scale up the entire application", stable included. And for a basic canary that aborts, the page notes the stable pods "will need to be scaled back up manually" in some cases; test aborts with your HPA settings before relying on them.

The controller also accommodates the HPA at promotion time: `shouldFullPromote` in `rollout/sync.go` blocks promotion only when the canary has *fewer* available pods than `spec.replicas`, so an HPA that scaled the Rollout down mid-update does not stop it from finishing.

> [!warning] Argo CD and `spec.replicas`
> If Git sets `spec.replicas` and an HPA changes it, Argo CD reports drift and self-heal writes the Git value back, fighting the HPA. Either leave `replicas` out of the manifest (with the default client-side three-way diff, a field absent from Git and from the last-applied configuration is not drift), or add `ignoreDifferences` for `/spec/replicas` with `RespectIgnoreDifferences=true` ([[03 - Diff Customization and ignoreDifferences]], [[05 - Sync Options]]). Removing `replicas` from a manifest that used to set it deletes the field on the next apply, which falls back to the default of 1 until the HPA reacts; set `spec.replicas` to the HPA's current value first, or remove it while the HPA's `minReplicas` covers the gap.

### The VerticalPodAutoscaler

The VerticalPodAutoscaler (VPA, a separate Kubernetes add-on that sets container resource requests from observed usage) can target a Rollout: `docs/features/vpa-support.md` shows a `VerticalPodAutoscaler` with `targetRef` `kind: Rollout`. In the modes that change running pods (`Auto` and `Recreate` as described on that page), the VPA evicts pods to apply new requests, and the ReplicaSet recreates them. During a canary those evictions hit both versions and can reduce availability; a PodDisruptionBudget limits how many go at once. The `Initial` mode only sets requests at pod creation, which pairs naturally with progressive delivery because new versions start with fresh recommendations.

> [!question] Verify VPA modes against your VPA version
> The Rollouts page describes VPA modes as they were when it was written, including notes that some are experimental. VPA is versioned separately from Argo Rollouts; check its own documentation for current mode names and behaviour.

## Restarting pods

Sometimes pods must restart without a new version: a mounted Secret was rotated, a cache needs clearing, a node-local issue. Changing the pod template would start a full canary. Instead, set `spec.restartAt` to a time; `kubectl argo rollouts restart NAME` and the Argo CD `restart` action both set it to now ([[08 - Rollouts with Argo CD]]). A future time schedules the restart.

`RolloutPodRestarter.Reconcile` in `rollout/restart.go` runs early in every reconcile, before scaling, even while the Rollout is paused mid-update:

1. `NeedsRestart`: `restartAt` is set, differs from `status.restartedAt`, and is in the past. A future `restartAt` only requeues the Rollout for that moment ("Enqueueing Rollout in %s seconds for restart").
2. List the Rollout's pods (selector plus ownership by one of its ReplicaSets), count available pods, and compute the budget: `concurrentRestart = max(maxUnavailable, 1)`, `effectiveMinAvailable = max(spec.replicas, total replicas across ReplicaSets) − concurrentRestart`, `canRestart = available − effectiveMinAvailable`. The log line "Reconcile pod restart (replicas:…, canRestart:…)" prints all of them.
3. For each pod created before `restartAt`, while `canRestart > 0`: **evict** it (the Eviction API, so PodDisruptionBudgets are honoured), logging "restarting Pod that's older than restartAt Time". An eviction refused with HTTP 429 (a budget would be violated) is skipped for now.
4. If pods remain, requeue after 30 seconds ("%d/%d pods require restart. restarted %d. retrying in %v"). When none remain, set `status.restartedAt = spec.restartAt` ("all %d pods are current. setting restartedAt"). Until then, unless it is degraded or paused, the Rollout phase is `Progressing` with "rollout is restarting".

Consequences, all stated in `docs/features/restart.md`: a one-replica Rollout has downtime (the pod must go before its replacement starts, and `maxSurge` is not used); restarts are slower than a Deployment's rolling restart; with `maxUnavailable: 0` the controller still restarts one pod at a time. The docs also list a restart order (stable, then current, then older ReplicaSets). The code sorts the ReplicaSets that way but then iterates pods in the order the API returned them, so do not rely on the order.

## Rolling back

There are three ways a Rollout goes back to an older version quickly, all decided in `shouldFullPromote` (`rollout/sync.go`):

| Situation | Reason logged | Effect |
|---|---|---|
| The template is changed back to the **stable** ReplicaSet's while an update is in progress | "Fast rollback" (and the `SkipSteps` event "Rollback to stable ReplicaSets") | Steps and analysis skipped; the stable simply stays stable |
| Blue-green: back to a ReplicaSet that is still scaled up within its `scaleDownDelaySeconds` | "Fast rollback" | Immediate switch |
| Back to an older ReplicaSet inside `spec.rollbackWindow` | "Rollback within window" | Promoted without steps or analysis |

Any other return to an old template is treated as a new update and runs every step, which is safe but slow.

### `rollbackWindow`

```yaml
# not-validated: fragment of a Rollout spec
spec:
  rollbackWindow:
    revisions: 3
  revisionHistoryLimit: 5
```

`isRollbackWithinWindow` applies when the desired ReplicaSet is *older* (by creation time) than the stable one. It counts the ReplicaSets created strictly between the two, ignoring ReplicaSets created by Experiments, and the rollback is within the window if that count is less than `revisions`. In plain terms, `revisions: N` fast-tracks a return to any of the N most recent older revisions. The unit test `TestRollbackWindow` in `rollout/sync_test.go` pins this: with `revisions: 2`, going two revisions back is within the window and three back is not.

> [!warning] The docs example understates the window by one
> `docs/features/rollback.md` at v1.10.2 says that with `revisions: 3` and history 1 to 5, a rollback from 5 "back to 4 or 3" is fast-tracked. By the code and test, 2 is too (two ReplicaSets lie between 2 and 5, and 2 < 3). The code wins.

The target ReplicaSet must still exist, so `revisionHistoryLimit` must be at least as large as the window. With Argo CD, a rollback is a Git revert; the controller sees the old template and fast-tracks it ([[08 - Rollouts with Argo CD]]).

### `kubectl argo rollouts undo`

`undo` (`pkg/kubectl-argo-rollouts/cmd/undo/undo.go`) finds the ReplicaSet for `--to-revision` (default: the previous revision), strips its pod-template-hash label, and replaces `spec.template` with a JSON patch (on the referenced workload for a `workloadRef` Rollout). Under Argo CD with self-heal, that change is drift on a field Git owns, and Argo CD reverts it within seconds. The same applies to `kubectl argo rollouts set image`. In a GitOps setup, roll back in Git.

## Scaling down after an abort

When an update aborts, the stable takes traffic back and the new ReplicaSet is scaled down after a delay (`docs/features/scaledown-aborted-rs.md`, `GetAbortScaleDownDelaySecondsOrDefault` in `utils/defaults/defaults.go`):

| Strategy | `abortScaleDownDelaySeconds` unset | `0` | `N` |
|---|---|---|---|
| Blue-green | Preview scaled down after 30 seconds | Never scaled down | After N seconds |
| Basic canary | Not applicable: a rolling update back to stable | Not applicable | Not applicable |
| Canary with traffic routing | Canary scaled down after 30 seconds | Never scaled down | After N seconds |

For a traffic-routed canary, `reconcileNewReplicaSet` in `rollout/replicaset.go` adds the `scale-down-deadline` annotation only once the stable has all `spec.replicas` available, so the deadline cannot remove the canary before the stable can serve all traffic ("Scale down new rs '%s' on abort (%v)"). With `dynamicStableScale` the delay does not apply unless set explicitly ([[04 - Canary Deployments]]). Keeping aborted pods (`0`) is useful for debugging a failed version in place, at the cost of their capacity.

## Anti-affinity

A blue-green Rollout, or a traffic-routed canary, briefly runs close to double capacity. The cluster autoscaler adds nodes, and after the update removes the now-underused ones, evicting pods that just started on them. `docs/features/anti-affinity/anti-affinity.md` describes this and the fix: keep new pods off nodes that run the old version, so the nodes that are later removed hold only old pods.

```yaml
# not-validated: fragment of a canary strategy
strategy:
  canary:
    antiAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        weight: 1
```

When the controller creates a new ReplicaSet while a different stable exists, `GenerateReplicaSetAffinity` in `utils/replicaset/replicaset.go` adds one pod anti-affinity term to the new ReplicaSet's pod template, on top of any affinity already in the template:

- label selector `rollouts-pod-template-hash In [<status.stableRS>]`,
- `namespaces: [<rollout namespace>]`,
- `topologyKey: kubernetes.io/hostname`,
- as `preferredDuringScheduling…` with the given `weight`, or as `requiredDuringScheduling…`.

If the stable changes during an update, `IfInjectedAntiAffinityRuleNeedsUpdate` updates the term on the new ReplicaSet. Validation requires exactly one of the two forms ("AntiAffinity must have exactly one strategy listed") and a weight between 1 and 100. The `required` form can leave new pods `Pending` if no other node fits, which then stalls the rollout until its progress deadline; prefer `preferred` unless you size node pools for it. The docs warn that rollouts "can take longer because new nodes are more likely to be created".

## The kubectl plugin

`kubectl argo rollouts` (`pkg/kubectl-argo-rollouts/cmd/` at v1.10.2) is a client that reads and patches resources with your kubeconfig; there is no separate Rollouts API server (`docs/best-practices.md`, "There is no Argo Rollouts API").

| Command | What it does |
|---|---|
| `get rollout NAME [--watch]` | Tree of revisions, ReplicaSets, pods, AnalysisRuns and Experiments, with step and weights |
| `get experiment NAME` | The same for an Experiment |
| `list rollouts`, `list experiments` | Overview |
| `status NAME [--timeout 60s] [--watch=false]` | Waits until `Healthy` or `Degraded`. Exits non-zero for `Degraded` ("The rollout is in a degraded state with message: …") and when the timeout passes without `Healthy`. Default timeout 0, forever |
| `promote NAME [--full]`, `pause`, `abort`, `retry rollout` | The patches described in [[04 - Canary Deployments]] |
| `restart NAME` | Sets `spec.restartAt` |
| `undo NAME [--to-revision N]` | Replaces the pod template with an older one (see above) |
| `set image NAME CONTAINER=IMAGE` | Changes an image in `spec.template` |
| `terminate analysisrun NAME`, `terminate experiment NAME` | Sets `spec.terminate` |
| `create -f FILE`, `create analysisrun --from TEMPLATE` | Creates resources, including ad-hoc AnalysisRuns from templates |
| `lint -f FILE` | Validates a Rollout manifest from a file with the controller's `ValidateRollout` |
| `dashboard` | Starts the UI (below) |
| `notifications` | Tooling for Rollouts notification templates and triggers |

The FAQ notes that old plugin versions keep working with newer controllers for existing fields, because the plugin only patches the Rollout.

## The dashboard

`kubectl argo rollouts dashboard` serves a web UI on port 3100 (`--port`, default 3100; `--root-path`, default `rollouts`). It lists Rollouts in a namespace and offers restart, promote, abort, retry, set image and undo (the HTTP routes in `pkg/apiclient/rollout/rollout.proto`). It uses the credentials of whoever runs it.

Since v1.8.5, v1.9.2 and v1.10.1 the dashboard listens on `127.0.0.1` by default; `--address 0.0.0.0` exposes it on all interfaces (`docs/dashboard.md`).

> [!danger] The in-cluster dashboard has no login and cluster-wide write access
> `manifests/dashboard-install.yaml` at v1.10.2 runs the dashboard as a Deployment with `--address=0.0.0.0`, a Service on port 3100, and a ClusterRole with `update` and `patch` on `rollouts` and `rollouts/status` and `update`/`patch` on `deployments` in every namespace. The server code (`server/server.go`) has no authentication. Anyone who can reach that Service can promote, abort or change the image of any Rollout in the cluster. If you deploy it, put it behind an authenticating proxy, restrict it with a NetworkPolicy, and narrow its RBAC to the namespaces it should see; or run it locally with `kubectl argo rollouts dashboard` and your own credentials. Note also that the manifest references the `:latest` image tag; pin a version.

## Controller metrics

The controller serves Prometheus metrics on `:8090/metrics` (`controller/metrics/metrics.go`, `MetricsPath`). Names and labels from `controller/metrics/prommetrics.go`:

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `rollout_info` | gauge (1) | `namespace`, `name`, `strategy`, `traffic_router`, `phase` | One series per Rollout |
| `rollout_info_replicas_available`, `_unavailable`, `_desired`, `_updated` | gauge | `namespace`, `name` | Replica counts from status and spec |
| `rollout_events_total` | counter | `namespace`, `name`, `type`, `reason` | Every Kubernetes event the controller emits for a Rollout (incremented in `defaultEventf`, `utils/record/record.go`) |
| `rollout_reconcile` | histogram | `namespace`, `name` | Reconcile duration, buckets 0.01, 0.15, 0.25, 0.5, 1 seconds |
| `rollout_reconcile_error` | counter | `namespace`, `name` | Reconcile errors |
| `rollout_phase` | gauge | `namespace`, `name`, `strategy`, `phase` | Deprecated, use `rollout_info` |
| `experiment_info`, `experiment_reconcile`, `experiment_reconcile_error`, `experiment_phase` (deprecated) | as above | `namespace`, `name` (+`phase`) | Experiments ([[07 - Experiments]]) |
| `analysis_run_info`, `analysis_run_metric_type`, `analysis_run_metric_phase`, `analysis_run_reconcile`, `analysis_run_reconcile_error`, `analysis_run_phase` (deprecated) | as above | see source | AnalysisRuns ([[06 - Analysis and Metric Providers]]) |
| `analysis_template_info`, `analysis_template_metric_info` | gauge | `namespace`, `name` (+`type`, `metric`) | Templates |
| `notification_send_success`, `notification_send_error`, `notification_send` | counter, counter, histogram | `namespace`, `name` (+`type`, `reason`) | Rollouts notifications |
| `controller_clientset_k8s_request_total` | counter | `kind`, `namespace`, `name`, `verb`, `status_code` | Kubernetes API calls |
| `argo_rollouts_controller_info` | gauge | constant `version` | Running version |
| `build_info` | gauge | `version`, `goversion`, `goarch`, `commit` | Build details |
| `workqueue_*` | various | `name` | Standard client-go workqueue metrics (depth, adds, latency, retries, unfinished work) |

`docs/features/controller-metrics.md` at v1.10.2 lists most of these but not `rollout_events_total`, the notification metrics, `analysis_template_*`, `argo_rollouts_controller_info` or `build_info`; the source above is complete.

> [!danger] `rollout_info{phase=...}` is not the Rollout's `status.phase`
> `calculatePhase` in `controller/metrics/rollouts.go` derives the label from the reason of the `Progressing` condition, with its own values: `Completed` (reason `NewReplicaSetAvailable`), `Paused` (`RolloutPaused`), `Error` (`ReplicaSetCreateError`), `Timeout` (`ProgressDeadlineExceeded`), `Abort` (`RolloutAborted`), `InvalidSpec` (an `InvalidSpec` condition), and `Progressing` otherwise. There is no `Healthy` or `Degraded` value. An alert on `rollout_info{phase="Degraded"}` never fires. Alert on `phase=~"Abort|Timeout|Error|InvalidSpec"` instead.

`traffic_router` is one of `ALB`, `Ambassador`, `Istio`, `Nginx`, `SMI`, `AppMesh`, or empty (`getStrategyAndTrafficRouter`); plugin routers, Traefik, APISIX and others show as empty. `strategy` is `canary`, `blueGreen` or `none`.

## Example

Ravi's operational baseline for `guestbook`: an HPA owns the replica count (no `replicas` in Git), preferred anti-affinity, a rollback window of 3 revisions with 5 kept, canary pods kept for 10 minutes after an abort for debugging, and alert rules on the metrics above.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  revisionHistoryLimit: 5
  rollbackWindow:
    revisions: 3
  selector:
    matchLabels:
      app: guestbook
  template:
    metadata:
      labels:
        app: guestbook
    spec:
      containers:
        - name: guestbook
          image: registry.example.com/guestbook:1.6.0
          ports:
            - containerPort: 8080
          resources:
            requests:
              cpu: 200m
              memory: 256Mi
  strategy:
    canary:
      canaryService: guestbook-canary
      stableService: guestbook-stable
      abortScaleDownDelaySeconds: 600
      antiAffinity:
        preferredDuringSchedulingIgnoredDuringExecution:
          weight: 50
      trafficRouting:
        istio:
          virtualService:
            name: guestbook
      steps:
        - setWeight: 10
        - pause:
            duration: 5m
        - setWeight: 50
        - pause:
            duration: 10m
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: guestbook
  namespace: guestbook
spec:
  scaleTargetRef:
    apiVersion: argoproj.io/v1alpha1
    kind: Rollout
    name: guestbook
  minReplicas: 4
  maxReplicas: 20
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: guestbook
  namespace: guestbook
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      app: guestbook
---
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: argo-rollouts
  namespace: argo-rollouts
spec:
  groups:
    - name: argo-rollouts
      rules:
        - alert: RolloutAborted
          expr: max by (namespace, name) (rollout_info{phase=~"Abort|Timeout|Error|InvalidSpec"}) == 1
          for: 1m
        - alert: RolloutPausedTooLong
          expr: max by (namespace, name) (rollout_info{phase="Paused"}) == 1
          for: 2h
        - alert: RolloutsControllerReconcileErrors
          expr: sum(rate(rollout_reconcile_error[10m])) > 0
          for: 15m
        - alert: RolloutsControllerDown
          expr: absent(argo_rollouts_controller_info)
          for: 5m
```

Without `spec.replicas` in Git, the Rollout starts at 1 replica on first creation until the HPA raises it to `minReplicas`. The PodDisruptionBudget limits both restart evictions and VPA or node-drain evictions to one pod at a time.

> [!info] Built from
> `docs/features/hpa-support.md`, `restart.md`, `rollback.md`, `scaledown-aborted-rs.md`, `anti-affinity/anti-affinity.md`, `controller-metrics.md` and `docs/best-practices.md` in `argo-rollouts` at v1.10.2, with behaviour checked against `rollout/restart.go`, `rollout/sync.go`, `utils/replicaset/replicaset.go` and `controller/metrics/`. The Rollout was validated against the v1.10.2 CRD; the HPA, PodDisruptionBudget and PrometheusRule are standard Kubernetes and Prometheus Operator resources.

## Under the hood

**Where operations hook into a reconcile.** For a canary, `rolloutCanary` (`rollout/canary.go`) runs, in order: template and steps change detection; `getAllReplicaSetsAndSyncRevision` (which creates a new ReplicaSet through `createDesiredReplicaSet` with `GenerateReplicaSetAffinity`, or refreshes the anti-affinity term in `syncReplicaSetRevision`); `podRestarter.Reconcile` (returns early if it restarted pods); `reconcileRevisionHistoryLimit` (deletes ReplicaSets beyond the limit that have zero replicas, along with their AnalysisRuns and Experiments); Services; traffic routing; experiments and analysis; ReplicaSet scaling (`reconcileNewReplicaSet` handles the abort delay); pause; and finally `syncRolloutStatusCanary`, where `shouldFullPromote` decides fast rollbacks and rollback windows. Blue-green follows the same pattern in `rollout/bluegreen.go`.

**Metrics.** `NewMetricsServer` in `controller/metrics/metrics.go` registers collectors that walk the listers on every scrape: `NewRolloutCollector` (`rollouts.go`, `collectRollouts`), `NewExperimentCollector` and `NewAnalysisRunCollector`. Counters and histograms (`rollout_events_total`, `*_reconcile`, `*_reconcile_error`) are updated as work happens; `rollout_events_total` is incremented by the event recorder for every event, which is why it is the best signal for aborts (`reason="RolloutAborted"`). The workqueue metrics come from importing `k8s.io/component-base/metrics/prometheus/workqueue`.

**The dashboard server.** `server/server.go` (`NewServer`, `Run`) serves the UI and a gRPC gateway API on one port, logging "Argo Rollouts api-server serving on port …". Each request builds informers and view controllers for the namespace with the server's own Kubernetes clients; the actions call the same functions as the CLI commands (`PromoteRollout`, `RunUndoRollout` and so on).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Replica count flaps between Git and HPA values | Git sets `spec.replicas`, self-heal is on | Remove `replicas` from Git or `ignoreDifferences` on `/spec/replicas` |
| Canary problem makes the whole service scale up | One HPA averages canary and stable pods | Pin the canary with `setCanaryScale`; fix the canary; analysis on resource metrics |
| `restart` takes a long time or never finishes | PodDisruptionBudget refuses evictions (429), or `canRestart` is 0 because pods are not all available | Check PDB and pod availability; the log line prints the budget |
| Downtime during `restart` | One replica | Run at least two replicas |
| A Git revert to an old version runs all steps again | Target is outside `rollbackWindow`, or its ReplicaSet was deleted by `revisionHistoryLimit` | Size the window and history limit together |
| `kubectl argo rollouts undo` is reverted within seconds | Argo CD self-heal restores `spec.template` from Git | Roll back in Git |
| Aborted canary pods stay forever | `abortScaleDownDelaySeconds: 0`, or the stable is not fully available yet | Set a delay; check the stable |
| New pods `Pending` with anti-affinity | `requiredDuringScheduling…` and no other node available | Use `preferred…`, or add capacity |
| Alert on `rollout_info{phase="Degraded"}` never fires | That label value does not exist | Use `Abort`, `Timeout`, `Error`, `InvalidSpec` |
| `traffic_router` label empty for Gateway API Rollouts | Only six built-in routers are mapped | Use `strategy` and your own labels |
| All Rollouts stop progressing at once | Controller down, lost its lease, or throttled (`--qps`) | Check pods, leader-election logs, `workqueue_depth`, `controller_clientset_k8s_request_total{status_code="429"}` |
| Rollouts in one namespace never reconcile | `--instance-id` or `--namespaced` controller does not select them | Fix the label or the controller's scope |
| Anyone can promote any Rollout through the dashboard | In-cluster dashboard without authentication, cluster-wide RBAC | Authenticating proxy, NetworkPolicy, narrower RBAC, or local use only |

## Debugging

- **Controller health:** `kubectl -n argo-rollouts logs deploy/argo-rollouts` (use `--loglevel debug` temporarily for patch bodies); `/healthz` on 8080; `argo_rollouts_controller_info` present.
- **One Rollout:** `kubectl argo rollouts get rollout guestbook --watch`; `kubectl argo rollouts status guestbook --timeout 10m` in scripts; events with `kubectl describe rollout guestbook`.
- **Restart progress:** `status.restartedAt` versus `spec.restartAt`; log lines "Reconcile pod restart (…)", "restarting Pod that's older than restartAt Time", "… pods require restart. restarted … retrying in 30s", "all … pods are current. setting restartedAt".
- **Rollback decisions:** log lines "Rollback within the window: %d (%v)" and "Rollback outside the window: %d (%v)"; the `SkipSteps` event.
- **Abort scale-down:** "Scale down new rs '%s' on abort (%v)", "RS '%s' has not reached the scaleDownTime", "New rs '%s' has scaledown deadline annotation: %s"; the ReplicaSet annotation `scale-down-deadline`.
- **HPA:** `kubectl describe hpa guestbook` shows the target's current replicas (from `status.HPAReplicas`) and the selector; `kubectl get rollout guestbook -o jsonpath='{.status.selector}'`.
- **Throughput:** `workqueue_depth{name="Rollouts"}`, `workqueue_longest_running_processor_seconds`, `rollout_reconcile` histogram, `controller_clientset_k8s_request_total` by `status_code`.

## When to use each operational feature

| Need | Use | Not |
|---|---|---|
| Replica count follows load | HPA targeting the Rollout, `replicas` out of Git | Fixed `replicas` in Git with self-heal |
| Keep canary cost and blast radius small under autoscaling | `setCanaryScale` with traffic routing | Basic canary with HPA |
| Pick up a rotated Secret | `restart` (action or plugin), at least two replicas | Editing the template, which runs a full canary |
| Undo the last few releases instantly | Git revert plus `rollbackWindow` | `undo` under Argo CD |
| Inspect a failed version after abort | `abortScaleDownDelaySeconds: 0` or a long delay | Default 30 seconds |
| Avoid reshuffling pods when the cluster autoscaler shrinks | `antiAffinity.preferred…` | `required…` on tight node pools |
| Shared UI for many people | Argo CD (SSO, RBAC, audit) with Rollout actions ([[08 - Rollouts with Argo CD]]) | The unauthenticated in-cluster dashboard |
| Paging on failed releases | `rollout_events_total{reason="RolloutAborted"}` or `rollout_info{phase="Abort"}` | `rollout_info{phase="Degraded"}` |

## Sources

- `argo-rollouts` `cmd/rollouts-controller/main.go`, `controller/controller.go`, `utils/defaults/defaults.go` at v1.10.2 (flags and defaults)
- `argo-rollouts` `manifests/base/argo-rollouts-deployment.yaml`, `manifests/crds/rollout-crd.yaml`, `manifests/dashboard-install.yaml` at v1.10.2
- `argo-rollouts` `docs/installation.md`, `docs/best-practices.md`, `docs/FAQ.md`, `docs/dashboard.md` at v1.10.2
- `argo-rollouts` `docs/features/hpa-support.md`, `vpa-support.md`, `restart.md`, `rollback.md`, `scaledown-aborted-rs.md`, `anti-affinity/anti-affinity.md`, `controller-metrics.md` at v1.10.2
- `argo-rollouts` `rollout/restart.go` at v1.10.2: `RolloutPodRestarter.Reconcile`, `checkEnqueueRollout`, `getRolloutPods`, `SortReplicaSetsByPriority`
- `argo-rollouts` `rollout/sync.go` at v1.10.2: `shouldFullPromote`, `isRollbackWithinWindow`, `reconcileRevisionHistoryLimit`, `syncReplicaSetRevision`, `createDesiredReplicaSet`; `rollout/sync_test.go`: `TestRollbackWindow`
- `argo-rollouts` `rollout/replicaset.go` at v1.10.2: `reconcileNewReplicaSet`, `shouldDelayScaleDownOnAbort`
- `argo-rollouts` `utils/replicaset/replicaset.go` at v1.10.2: `GenerateReplicaSetAffinity`, `CreateInjectedAntiAffinityRule`, `IfInjectedAntiAffinityRuleNeedsUpdate`, `NeedsRestart`
- `argo-rollouts` `pkg/apis/rollouts/validation/validation.go` at v1.10.2: `ValidateRolloutStrategyAntiAffinity`
- `argo-rollouts` `pkg/kubectl-argo-rollouts/cmd/cmd.go`, `status/status.go`, `undo/undo.go`, `dashboard/dashboard.go` at v1.10.2
- `argo-rollouts` `server/server.go` and `pkg/apiclient/rollout/rollout.proto` at v1.10.2
- `argo-rollouts` `controller/metrics/prommetrics.go`, `metrics.go`, `rollouts.go`, `experiments.go`, `client.go` at v1.10.2: `calculatePhase`, `getStrategyAndTrafficRouter`, `collectRollouts`

## Key takeaways

- One controller replica reconciles at a time; extra replicas are for failover. Scale with threads and API rate limits.
- HPAs and VPAs target a Rollout through its `/scale` subresource; each strategy distributes the HPA's total differently, and Argo CD must not own `spec.replicas`.
- `restartAt` evicts old pods in batches of `max(maxUnavailable, 1)` while keeping availability, honours PodDisruptionBudgets, and causes downtime with one replica.
- Reverting to the stable template, or to a revision inside `rollbackWindow` (N most recent older revisions), skips all steps; `undo` and `set image` fight Argo CD.
- Aborted canaries and previews scale down after 30 seconds by default, only once the stable is fully available; `0` keeps them.
- Injected anti-affinity targets the stable ReplicaSet's hash per hostname; prefer the `preferred` form.
- The in-cluster dashboard has no authentication and broad RBAC.
- `rollout_info`'s `phase` label uses its own values (`Completed`, `Paused`, `Abort`, `Timeout`, `Error`, `InvalidSpec`, `Progressing`); alert on those or on `rollout_events_total`.

## Common misconceptions

- **"Two controller replicas double throughput."** Leader election means one works at a time.
- **"A restart is a mini rollout."** It evicts pods in place and never touches the template or steps.
- **"`rollbackWindow: {revisions: 1}` means 'no rollback window'."** It fast-tracks a return to the previous revision.
- **"`kubectl argo rollouts undo` is the GitOps rollback."** Under Argo CD it is reverted by self-heal; revert Git.
- **"`rollout_info{phase="Degraded"}` catches aborts."** That value is never emitted.
- **"The dashboard is read-only."** It can promote, abort, retry, restart, undo and set images.

## Self-check questions

1. A Rollout with `replicas: 6`, `maxUnavailable: 25%` and six available pods is restarted. How many pods are evicted in the first pass, and why?
2. History is revisions 1 to 6, current 6, `rollbackWindow.revisions: 2`. Which reverts are fast-tracked?
3. Why must `revisionHistoryLimit` be considered together with `rollbackWindow`?
4. An HPA targets a Rollout whose Git manifest sets `replicas: 4`. What does Argo CD with self-heal do, and what are the two fixes?
5. What does the controller add to a new ReplicaSet when `antiAffinity.preferredDuringSchedulingIgnoredDuringExecution.weight: 50` is set?
6. Write a PromQL expression that is 1 for every aborted Rollout.

> [!success]- Answers
> 1. One. `maxUnavailable` 25% of 6 rounds down to 1, so `concurrentRestart = max(1, 1) = 1`, `effectiveMinAvailable = max(6, 6) − 1 = 5`, and `canRestart = 6 − 5 = 1`. After 30 seconds the controller checks again.
> 2. Reverts to 5 and 4. Going to 5 has zero ReplicaSets in between, going to 4 has one, both less than 2. Going to 3 has two in between, which is not less than 2.
> 3. The window only helps if the target ReplicaSet still exists. `reconcileRevisionHistoryLimit` deletes old ReplicaSets beyond the limit, so a window larger than the history limit promises rollbacks it cannot fast-track.
> 4. It reports `spec.replicas` as drift whenever the HPA changes it, and self-heal writes 4 back, fighting the HPA. Remove `replicas` from Git (an absent field is not drift with the default diff), or add `ignoreDifferences` on `/spec/replicas` with `RespectIgnoreDifferences=true`.
> 5. A `preferredDuringSchedulingIgnoredDuringExecution` pod anti-affinity term with weight 50, label selector `rollouts-pod-template-hash In [<stable hash>]`, the Rollout's namespace, and `topologyKey: kubernetes.io/hostname`, added to whatever affinity the template already has. Only when a different stable ReplicaSet exists.
> 6. `rollout_info{phase="Abort"}` (1 per aborted Rollout), or for a rate of new aborts `increase(rollout_events_total{reason="RolloutAborted"}[15m]) > 0`.

## Exercises

1. Read `RolloutPodRestarter.Reconcile` and predict the number of evictions per pass for a traffic-routed canary mid-update with `spec.replicas: 10`, a stable at 10, a canary at 3, all available, and `maxUnavailable: 2`.
2. Design the Argo CD and Rollouts configuration for a service with an HPA (4 to 40 replicas), Istio traffic routing and a canary pinned to 2 pods until 50% traffic. List every field Argo CD must ignore.
3. Write a full alert set for a platform with 300 Rollouts: aborted releases, long pauses, controller down, controller throttled, and reconcile latency. Justify each threshold.
4. Threat-model the in-cluster dashboard: who can reach it, what they can do, and what minimal RBAC and network controls make it acceptable for a read-mostly use.

## What changed in your mental model?

Before: operating Rollouts sounds like "install the controller and watch the canaries". After: the controller is a single active reconciler with tunable throughput, and most operational features are small, precise mechanisms layered on the same reconcile loop: an eviction loop for restarts, a creation-time comparison for rollback windows, a deadline annotation for abort scale-down, one injected affinity term. Each has a documented intent and an exact implementation, and where they differ (restart order, window size, metric phases) the implementation is what you operate.

## Can you explain this to a teammate?

A teammate wants to page on `rollout_info{phase="Degraded"}` and use the in-cluster dashboard for promotions. Explain in two minutes why the alert never fires, what to alert on instead, and why the dashboard should not be exposed as installed.

## Red-team this design

> Ravi's team runs the Rollouts controller with three replicas "for scale", deploys `dashboard-install.yaml` behind an internal LoadBalancer so on-call can promote, sets `revisionHistoryLimit: 0` everywhere to save memory and `rollbackWindow: {revisions: 5}` for instant rollbacks, keeps `replicas` in Git next to an HPA, uses `antiAffinity.requiredDuringScheduling…` on a fixed-size node pool, and alerts on `rollout_info{phase="Degraded"}`.

What can go wrong?

> [!success]- Discussion
> - **Three replicas do not scale.** Only the leader reconciles; throughput is set by threads and `--qps`.
> - **Dashboard behind a LoadBalancer.** No authentication and cluster-wide `patch` on Rollouts: anyone on the internal network can promote, abort or change images anywhere.
> - **History 0 with a window of 5.** Old ReplicaSets are deleted, so there is nothing to roll back to quickly; every revert runs all steps.
> - **Replicas in Git with an HPA.** Self-heal and the HPA fight over `spec.replicas`.
> - **Required anti-affinity on a fixed pool.** New pods cannot schedule on nodes running stable pods; with no spare nodes they stay `Pending` and every rollout stalls until its progress deadline.
> - **A dead alert.** `phase="Degraded"` is never emitted by `rollout_info`; aborts go unnoticed. Use `phase="Abort"` and `rollout_events_total{reason="RolloutAborted"}`.

## Common interview and system-design question

*"How do you operate a progressive delivery controller across many teams?"* A strong answer covers the controller's availability (leader election, failover time), capacity (threads, API rate limits, memory from revision history), and observability (metrics with correct label semantics, events as counters, alerts on aborts and long pauses rather than on normal pauses). It explains how autoscaling interacts with canaries (one HPA across versions, pinning the canary), how restarts and rollbacks avoid running a full release, and how the GitOps tool and the controller avoid fighting over replicas, templates and route weights. Strong candidates address access: who may promote, through which tool, with what audit trail, and why an unauthenticated dashboard is a liability.

## What to build next

Read [[10 - Migrating Deployments to Rollouts]] to move existing Deployments onto Rollouts without downtime, including the `workloadRef` approach that keeps the Deployment as the source of the pod template.

**Next:** [[10 - Migrating Deployments to Rollouts]]
