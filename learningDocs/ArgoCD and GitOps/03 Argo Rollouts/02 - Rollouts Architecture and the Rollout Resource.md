#argocd #rollouts #progressive-delivery #health

# Rollouts architecture and the Rollout resource

> [!abstract] What you will learn
> - The pieces of Argo Rollouts (controller, five CRDs, kubectl plugin, dashboard, configuration ConfigMap) and which of them you actually need.
> - How the controller process is built: its sub-controllers, informers, work queues, leader election, instance IDs and namespaced mode, with defaults from the source.
> - Every field of the Rollout spec, how it differs from a Deployment, and which labels and annotations the controller writes onto ReplicaSets, pods and Services.
> - How to read Rollout status: phase and message, conditions and their reasons, pause conditions, stable and current hashes.
> - The reconcile loop end to end, from an informer event to the status patch, traced through `rollout/controller.go`, `rollout/context.go` and `rollout/sync.go` at v1.10.2.
> - How the Rollout works with the Horizontal Pod Autoscaler and with Argo CD, and what the default RBAC lets the controller and your users do.

## The problem

Ravi has installed Argo Rollouts and converted `guestbook` from a Deployment to a Rollout. Within a week he has four questions he cannot answer from the getting-started guide. Asha edited a ReplicaSet's replica count by hand and it snapped back; who did that? Argo CD shows the Rollout `Suspended`, but `kubectl get rollout` shows nothing paused. A teammate's Rollout sits at "waiting for rollout spec update to be observed" forever. And the security team wants to know why the Rollouts controller can read every Secret in the cluster.

All four answers sit in the architecture: what the controller watches and owns, which fields it writes, how it computes status, and what its default permissions are. This chapter builds that picture so the strategy chapters can concentrate on behaviour.

## The pieces

```mermaid
flowchart LR
    subgraph NS["argo-rollouts namespace"]
        C["argo-rollouts controller<br/>Deployment, 1 replica by default"]
        CM["argo-rollouts-config<br/>plugin configuration"]
        NC["argo-rollouts-notification-configmap<br/>and -secret"]
    end
    subgraph APP["application namespace"]
        RO["Rollout"] --> RS1["ReplicaSet (stable)"]
        RO --> RS2["ReplicaSet (new)"]
        RS1 --> P1["Pods"]
        RS2 --> P2["Pods"]
        RO --> AR["AnalysisRun"]
        RO --> EX["Experiment"]
        SVC["Services, Ingresses,<br/>mesh routes"]
        AT["AnalysisTemplate"]
    end
    CAT["ClusterAnalysisTemplate<br/>cluster-scoped"]
    C -->|"watches, creates, scales"| RO
    C -.->|"patches selectors, weights"| SVC
    C -.->|"reads"| AT
    C -.->|"reads"| CAT
    CLI["kubectl argo rollouts<br/>plugin and dashboard"] -.->|"patches spec and status<br/>through the Kubernetes API"| RO
```

| Piece | What it is | Needed? |
|---|---|---|
| Controller | One Go binary (`cmd/rollouts-controller`) that reconciles Rollouts, AnalysisRuns, Experiments, Services and Ingresses and sends notifications | Yes, in every cluster that runs Rollouts |
| `Rollout` CRD | The workload: a Deployment-like spec plus a `blueGreen` or `canary` strategy. Short name `ro` | Yes |
| `AnalysisTemplate`, `ClusterAnalysisTemplate` | Reusable metric checks, namespaced or cluster-wide | Only for analysis ([[06 - Analysis and Metric Providers]]) |
| `AnalysisRun` | One execution of a template for one update, owned by the Rollout | Created by the controller |
| `Experiment` | Short-lived side-by-side ReplicaSets with analysis | Only for experiments ([[07 - Experiments]]) |
| `argo-rollouts-config` ConfigMap | Lists traffic-router, metric-provider and step plugins (`trafficRouterPlugins`, `metricProviderPlugins`, `stepPlugins` keys, read by `InitializeConfig` in `utils/config/config.go`). If it is missing, the controller runs with an empty plugin list | Only for plugins ([[05 - Traffic Management and Plugins]]) |
| Notification ConfigMap and Secret | `argo-rollouts-notification-configmap` and `argo-rollouts-notification-secret` (`utils/record/record.go`) | Only for notifications ([[09 - Operating Rollouts]]) |
| kubectl plugin | `kubectl argo rollouts ...`: get, promote, abort, retry, undo, pause, restart, set image, lint, status | Optional but very useful |
| Dashboard | `kubectl argo rollouts dashboard`, a local UI on port 3100 bound to 127.0.0.1 by default; also shipped as `manifests/dashboard-install.yaml` | Optional |

Two facts about the plugin shape how you operate Rollouts. First, the best-practices page says "There isn't any separate Argo Rollouts API": the plugin, the dashboard and Argo CD's resource actions all just patch the Rollout through the Kubernetes API. Second, most of those patches go to `status`, not `spec`. For example `promote` clears `status.pauseConditions` and `abort` sets `status.abort: true` (`pkg/kubectl-argo-rollouts/cmd/promote/promote.go`, `cmd/abort/abort.go`). That is why permission on the `rollouts/status` subresource matters, as [[10 - Resource Actions]] already showed for Argo CD.

## Inside the controller process

`NewManager` in `controller/controller.go` wires several controllers that share informer caches (in-memory copies of Kubernetes objects kept current by watches) and run their own work queues:

| Sub-controller | Package | Reconciles | Default worker threads (flag) |
|---|---|---|---|
| Rollout | `rollout/` | Rollouts: ReplicaSets, Services, traffic routing, analysis, status | 10 (`--rollout-threads`) |
| Experiment | `experiments/` | Experiments | 10 (`--experiment-threads`) |
| Analysis | `analysis/` | AnalysisRuns: takes measurements | 30 (`--analysis-threads`) |
| Service | `service/` | Services that carry the `rollouts-pod-template-hash` selector: re-enqueues the owning Rollout, or cleans the Service when no Rollout references it | 10 (`--service-threads`) |
| Ingress | `ingress/` | Ingresses used by traffic routing | 10 (`--ingress-threads`) |
| Notifications | notifications engine | Sends notifications on Rollout events | uses the rollout thread count |

Process-level defaults, from `controller/controller.go`, `cmd/rollouts-controller/main.go` and `utils/defaults/defaults.go` at v1.10.2:

| Setting | Default | Flag |
|---|---|---|
| Informer resync period | 15 minutes (`DefaultRolloutResyncPeriod = 15 * 60` seconds) | `--rollout-resync` |
| Leader election | on (`DefaultLeaderElect = true`), Lease `argo-rollouts-controller-lock` in the controller namespace (suffixed with the instance ID when one is set) | `--leader-elect` |
| Lease duration, renew deadline, retry period | 15s, 10s, 2s | `--leader-election-lease-duration`, `--leader-election-renew-deadline`, `--leader-election-retry-period` |
| Metrics port | 8090 | `--metricsPort` |
| Health port | 8080, path `/healthz` | `--healthzPort` |
| Kubernetes client QPS and burst | 40 and 80 | `--qps`, `--burst` |
| Scope | all namespaces; `--namespaced` limits it to the controller's own namespace and needs no cluster RBAC | `--namespaced` |
| Instance ID | empty | `--instance-id` |
| Controllers run | all; `--controllers=analysis` runs only the analysis controller | `--controllers` |

Leader election means you can run more than one replica for availability: only the leader runs workers (`startLeading` is called from `OnStartedLeading`), the others wait. The shipped `manifests/base/argo-rollouts-deployment.yaml` has `replicas: 1`.

**Instance IDs** let several controllers share a cluster. The Rollouts, AnalysisRuns, AnalysisTemplates and Experiments informers are filtered by the label `argo-rollouts.argoproj.io/controller-instance-id` (`InstanceIDRequirement` in `utils/controller/controller.go`). With `--instance-id=team-a`, the controller sees only objects with that label set to `team-a`. With no instance ID, the requirement is "label does not exist", so a default controller ignores every object that carries the label. A Rollout with a typo in the label is invisible to every controller.

**ReplicaSet cache.** The ReplicaSet informer is filtered with the label selector `rollouts-pod-template-hash` (the label key alone, meaning "has this label"), so ReplicaSets created by Deployments, which use `pod-template-hash`, are never cached. The comment in `main.go` says this "reduces memory usage significantly".

**Work queue behaviour.** Each Rollout is a `namespace/name` key. Errors requeue the key with exponential backoff from 1 ms up to 10 seconds (`DefaultArgoRolloutsRateLimiter` in `utils/queue/queue.go`, deliberately lower than client-go's 16-minute cap). A `NotFound` error drops the key. Timed waits (pause durations, scale-down delays, progress deadlines) use `enqueueRolloutAfter`, so the controller wakes up exactly when a timer expires instead of waiting for the 15-minute resync.

## Ownership and what the controller touches

```mermaid
flowchart TB
    RO["Rollout guestbook"] -->|"ownerReference, controller"| RSa["ReplicaSet guestbook-6d4b8c9f7<br/>rollouts-pod-template-hash: 6d4b8c9f7"]
    RO -->|"ownerReference, controller"| RSb["ReplicaSet guestbook-5f8d7b6c4"]
    RO -->|"ownerReference, controller"| AR["AnalysisRun, Experiment"]
    RSa --> PA["Pods with the same hash label"]
    SVC["Service guestbook-active<br/>not owned"] -.->|"selector gets rollouts-pod-template-hash<br/>annotation managed-by-rollouts"| RSa
```

- **ReplicaSets** are created by the Rollout controller with a controller owner reference to the Rollout (`createDesiredReplicaSet` in `rollout/sync.go`). The architecture page warns that they "are fully managed by the controller in an automatic way. You should not tamper with them". Scale one by hand and the next reconcile sets it back.
- **AnalysisRuns and Experiments** also get a controller owner reference to the Rollout (`newAnalysisRunFromRollout` in `rollout/analysis.go`, `rollout/experiment.go`), so deleting the Rollout garbage-collects them.
- **Services and Ingresses** are not owned. The controller patches them and marks them with the annotation `argo-rollouts.argoproj.io/managed-by-rollouts: <rollout name>` (`generatePatch` in `rollout/service.go`). Validation refuses a Service already managed by a different Rollout: "Service %q is managed by another Rollout" (`ValidateService` in `pkg/apis/rollouts/validation/validation_references.go`).
- **Pods** are created by the ReplicaSets, not by the Rollouts controller. The controller only evicts them for restarts and updates their labels for ephemeral metadata.

The controller writes these labels and annotations; knowing them makes `kubectl describe` output readable:

| Key | On | Meaning | Source |
|---|---|---|---|
| `rollouts-pod-template-hash` (label) | ReplicaSet, its selector and pod template; Service selectors | Which revision. Added to the Rollout's selector so ReplicaSets never select each other's pods | `DefaultRolloutUniqueLabelKey`, `types.go` |
| `rollout.argoproj.io/revision` (annotation) | Rollout and ReplicaSets | Revision number; a new ReplicaSet gets the highest existing revision plus one | `RevisionAnnotation`, `utils/annotations/annotations.go` |
| `rollout.argoproj.io/desired-replicas` (annotation) | ReplicaSets | The Rollout's `spec.replicas` when the ReplicaSet was last scaled; used to detect scaling events and saturation | `DesiredReplicasAnnotation` |
| `scale-down-deadline` (annotation) | Old ReplicaSets | RFC 3339 time after which the ReplicaSet may be scaled to zero | `DefaultReplicaSetScaleDownDeadlineAnnotationKey` |
| `argo-rollouts.argoproj.io/managed-by-rollouts` (annotation) | Services, Ingresses | Which Rollout manages the object | `ManagedByRolloutsKey` |
| `argo-rollouts.argoproj.io/controller-instance-id` (label) | Rollouts (set by you); copied by the controller onto the AnalysisRuns and Experiments it creates | Which controller instance owns it | `LabelKeyControllerInstanceID`; copied in `utils/analysis/factory.go` and `rollout/experiment.go` |
| `rollout.argoproj.io/workload-generation` (annotation) | Rollout using `workloadRef` | Generation of the referenced Deployment the controller has resolved | `WorkloadGenerationAnnotation` |

> [!warning] The scale-down annotation has no prefix
> The Rollouts FAQ (`docs/FAQ.md` at v1.10.2) calls the annotation `argo-rollouts.argoproj.io/scale-down-deadline`. The code uses the constant `DefaultReplicaSetScaleDownDeadlineAnnotationKey = "scale-down-deadline"` directly as the annotation key (`HasScaleDownDeadline` in `utils/replicaset/replicaset.go`, `addScaleDownDelay` in `rollout/replicaset.go`). Query for `scale-down-deadline`; the code is authoritative.

The hash itself is computed by `ComputePodTemplateHash` in `utils/hash/hash.go`: an FNV-32a hash (a fast, non-cryptographic hash function) of the JSON-encoded pod template, plus `status.collisionCount` if set, safe-encoded into a short string. The ReplicaSet name is the Rollout name, a dash and the hash. If a ReplicaSet with that name already exists with a different template, the controller increments `status.collisionCount` and retries ("Found a hash collision - bumped collisionCount", `createDesiredReplicaSet`).

## The Rollout spec

A Rollout is "mostly compatible with the native Kubernetes Deployment resource but with extra fields" (`docs/architecture.md`). The fields, with defaults taken from `utils/defaults/defaults.go` and the types in `pkg/apis/rollouts/v1alpha1/types.go`:

| Field | Meaning | Default | Differs from Deployment? |
|---|---|---|---|
| `replicas` | Desired pods | 1. If unset, the controller *writes* `spec.replicas: 1` into the object ("Defaulting .spec.replica to 1", `syncHandler`) because the HPA needs the field | The write-back is Rollouts-specific |
| `selector` | Label selector; must match the template labels | Required unless `workloadRef` is used | Immutable, enforced by a CEL rule in the CRD (`.spec.selector is immutable`) |
| `template` | Pod template | Required unless `workloadRef` is used | Same |
| `workloadRef` | `apiVersion`, `kind`, `name`, `scaleDown` of a Deployment, ReplicaSet or PodTemplate whose pod template the Rollout uses instead of its own | none | Rollouts-only ([[10 - Migrating Deployments to Rollouts]]) |
| `minReadySeconds` | Seconds a pod must be ready to count as available | 0 | Same |
| `revisionHistoryLimit` | Old ReplicaSets kept | 10 | Same default |
| `progressDeadlineSeconds` | Seconds without progress before `ProgressDeadlineExceeded` | 600; must be greater than `minReadySeconds` | Same default; time paused does not count |
| `progressDeadlineAbort` | Abort the update when the deadline passes | false | Rollouts-only |
| `paused` | Manual pause | false | Similar to `spec.paused` on a Deployment |
| `restartAt` | Restart all pods created before this time, without a new revision | none | Rollouts-only (`kubectl argo rollouts restart`) |
| `rollbackWindow.revisions` | Rolling back to one of the last N revisions skips steps and analysis | none | Rollouts-only |
| `analysis.successfulRunHistoryLimit`, `unsuccessfulRunHistoryLimit` | AnalysisRuns and Experiments kept | 5 and 5 | Rollouts-only |
| `strategy.blueGreen` or `strategy.canary` | Exactly one | none: one is required | Replaces `strategy.type` |

There is no `strategy.type` field and no `Recreate` strategy. The strategy sections are covered in [[03 - Blue-Green Deployments]] and [[04 - Canary Deployments]].

Validation runs inside the controller on every reconcile, not in an admission webhook. `ValidateRolloutSpec` in `pkg/apis/rollouts/validation/validation.go` checks the selector, runs the upstream Kubernetes pod template validation, checks `minReadySeconds`, `revisionHistoryLimit` and `progressDeadlineSeconds`, and then the strategy. `ValidateRolloutReferencedResources` then checks the objects the strategy names (Services, AnalysisTemplates, Ingresses, mesh resources). The CRD schema catches type errors at apply time; everything else surfaces later as an `InvalidSpec` condition. `kubectl argo rollouts lint -f rollout.yaml` runs the spec checks locally before you commit.

## Reading Rollout status

`status` is where the controller says what it is doing. The fields that matter most:

| Field | Meaning |
|---|---|
| `phase`, `message` | One-word summary and reason: `Healthy`, `Progressing`, `Paused` or `Degraded` (`RolloutPhase` constants in `types.go`) |
| `observedGeneration` | The `metadata.generation` the controller last processed. It is a **string**, unlike almost every other Kubernetes resource |
| `currentPodHash` | Hash of the pod template the controller is moving to |
| `stableRS` | Hash of the ReplicaSet that last completed an update. `currentPodHash == stableRS` means fully promoted (`IsFullyPromoted` in `utils/rollout/rolloututil.go`) |
| `pauseConditions` | Why the controller paused: `BlueGreenPause`, `CanaryPauseStep`, `InconclusiveAnalysisRun`, `InconclusiveExperiment` (`PauseReason` constants) |
| `controllerPause` | True once the controller added a pause condition. True with an empty `pauseConditions` means a human resumed |
| `abort`, `abortedAt` | The update is aborted; traffic goes back to `stableRS` |
| `promoteFull` | Skip remaining steps, pauses and analysis |
| `blueGreen.activeSelector`, `blueGreen.previewSelector` | Hash each blue-green Service currently selects |
| `canary.*` | Current step analysis, weights, experiment ([[04 - Canary Deployments]]) |
| `currentStepIndex`, `currentStepHash` | Canary step position, and a hash of the step list to detect edits |
| `replicas`, `updatedReplicas`, `readyReplicas`, `availableReplicas` | Pod counts across ReplicaSets |
| `HPAReplicas`, `selector` | What the scale subresource reports to the HPA (below) |
| `restartedAt` | Last completed `restartAt` |
| `conditions` | Typed conditions, below |

> [!warning] The pause the spec does not show
> `kubectl get rollout guestbook -o yaml` can show `spec.paused: false` while the Rollout is paused, because the controller's own pauses live in `status.pauseConditions`. Argo CD's health check looks at the phase, which reports `Paused` (mapped to `Suspended` in Argo CD) for either kind. This answers Ravi's second question.

### Phase and message

The controller computes `phase` and `message` itself, in `CalculateRolloutPhase` in `utils/rollout/rolloututil.go`, every time it writes status. The checks run in this order and the first match wins:

1. An `InvalidSpec` condition: `Degraded`, message `InvalidSpec: ...`.
2. A condition with reason `RolloutAborted` or `ProgressDeadlineExceeded`: `Degraded`, message `<reason>: <condition message>`.
3. `spec.paused`: `Paused`, "manually paused".
4. Any pause condition: `Paused`, message is the first pause reason, for example `BlueGreenPause`.
5. `spec.restartAt` newer than `status.restartedAt`: `Progressing`, "rollout is restarting".
6. `updatedReplicas` below `spec.replicas`: `Progressing`, "more replicas need to be updated".
7. `availableReplicas` below `updatedReplicas`: `Progressing`, "updated replicas are still becoming available".
8. Blue-green: active selector not on the current hash gives "active service cutover pending"; switched but not yet stable gives "waiting for analysis to complete" or "waiting for post-promotion verification to complete".
9. Canary: basic canary with old replicas left gives "old replicas are pending termination"; not yet stable gives "waiting for all steps to complete".
10. Otherwise `Healthy`, empty message.

Clients are meant to call `GetRolloutPhase` instead, which first returns `Progressing` with "waiting for rollout spec update to be observed" when `observedGeneration` does not match `metadata.generation`, and "waiting for rollout to unpause" when `controllerPause` is true but the pause conditions are already cleared. Argo CD's Rollout health check does the same generation check before reading the phase (`resource_customizations/argoproj.io/Rollout/health.lua` in `argo-cd` at v3.6.3; see [[09 - Health Assessment and Lua Health Checks]]). A Rollout stuck on "waiting for rollout spec update to be observed" means no controller processed the latest generation: the controller is down, not the leader anywhere, or filtering the Rollout out by instance ID. That answers the third question.

### Conditions

| Type | Status and reasons you will see | Set by |
|---|---|---|
| `Progressing` | `True` with `NewReplicaSetCreated`, `FoundNewReplicaSet`, `ReplicaSetUpdated`, `NewReplicaSetAvailable`; `Unknown` with `RolloutPaused`, `RolloutResumed`, `RolloutRetry`; `False` with `RolloutAborted`, `ProgressDeadlineExceeded`, `ReplicaSetCreateError` | `createDesiredReplicaSet`, `checkPausedConditions`, `calculateRolloutConditions` |
| `Available` | `True` with message "Rollout has minimum availability" when the active ReplicaSet (blue-green) is saturated or all available pods (canary) reach `spec.replicas`; otherwise `False` | `calculateRolloutConditions` |
| `Paused` | `True` or `False`, reason `RolloutPaused` | `checkPausedConditions` |
| `Healthy` | `True` "Rollout is healthy" or `False` "Rollout is not healthy", reason `RolloutHealthy` | `calculateRolloutConditions` |
| `Completed` | `True` or `False`, reason `RolloutCompleted` | `calculateRolloutConditions` |
| `InvalidSpec` | `True` with a message starting `The Rollout "<name>" is invalid:` | `createInvalidRolloutCondition` in `rollout/controller.go` |
| `ReplicaFailure` | Copied from a ReplicaSet's `ReplicaFailure` condition (for example a quota rejection) | `getReplicaFailures` |

The reason and message strings are constants in `utils/conditions/conditions.go`.

## Example

A complete `guestbook` Rollout with the common fields set explicitly, followed by an illustrative status as the controller would write it in the middle of a blue-green update (version 2 is up behind the preview Service and waiting for promotion).

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
  labels:
    app.kubernetes.io/name: guestbook
spec:
  replicas: 4
  revisionHistoryLimit: 3
  minReadySeconds: 10
  progressDeadlineSeconds: 600
  progressDeadlineAbort: true
  rollbackWindow:
    revisions: 2
  analysis:
    successfulRunHistoryLimit: 3
    unsuccessfulRunHistoryLimit: 5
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
          image: registry.example.com/guestbook:2.0.0
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /healthz
              port: http
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
  strategy:
    blueGreen:
      activeService: guestbook-active
      previewService: guestbook-preview
      autoPromotionEnabled: false
status:
  phase: Paused
  message: BlueGreenPause
  observedGeneration: "7"
  currentPodHash: 6d4b8c9f7
  stableRS: 5f8d7b6c4
  controllerPause: true
  pauseConditions:
    - reason: BlueGreenPause
      startTime: "2026-11-30T10:04:12Z"
  blueGreen:
    activeSelector: 5f8d7b6c4
    previewSelector: 6d4b8c9f7
  replicas: 8
  updatedReplicas: 4
  readyReplicas: 4
  availableReplicas: 4
  HPAReplicas: 4
  selector: app=guestbook,rollouts-pod-template-hash=5f8d7b6c4
  conditions:
    - type: Progressing
      status: Unknown
      reason: RolloutPaused
      message: Rollout is paused
      lastUpdateTime: "2026-11-30T10:04:12Z"
      lastTransitionTime: "2026-11-30T10:04:12Z"
    - type: Paused
      status: "True"
      reason: RolloutPaused
      message: Rollout is paused
      lastUpdateTime: "2026-11-30T10:04:12Z"
      lastTransitionTime: "2026-11-30T10:04:12Z"
    - type: Available
      status: "True"
      reason: AvailableReason
      message: Rollout has minimum availability
      lastUpdateTime: "2026-11-30T09:12:40Z"
      lastTransitionTime: "2026-11-30T09:12:40Z"
    - type: Completed
      status: "False"
      reason: RolloutCompleted
      message: RolloutCompleted
      lastUpdateTime: "2026-11-30T10:03:30Z"
      lastTransitionTime: "2026-11-30T10:03:30Z"
```

Read it the way the controller does. `currentPodHash` differs from `stableRS`, so an update is in flight. The active Service still selects the stable hash and the preview Service the new one. `availableReplicas` and `readyReplicas` are 4 because for blue-green they are taken from the *active* ReplicaSet, while `replicas: 8` counts both stacks. `selector` and `HPAReplicas` also describe the active ReplicaSet, so an HPA scales on production pods only. `phase: Paused` with `BlueGreenPause` means it waits for `kubectl argo rollouts promote guestbook`.

And the new ReplicaSet the controller created for it (abridged):

```yaml
# not-validated: abridged live ReplicaSet, shown for its labels, annotations and owner reference
apiVersion: apps/v1
kind: ReplicaSet
metadata:
  name: guestbook-6d4b8c9f7
  namespace: guestbook
  labels:
    app: guestbook
    rollouts-pod-template-hash: 6d4b8c9f7
  annotations:
    rollout.argoproj.io/revision: "7"
    rollout.argoproj.io/desired-replicas: "4"
  ownerReferences:
    - apiVersion: argoproj.io/v1alpha1
      kind: Rollout
      name: guestbook
      controller: true
      blockOwnerDeletion: true
spec:
  replicas: 4
  minReadySeconds: 10
  selector:
    matchLabels:
      app: guestbook
      rollouts-pod-template-hash: 6d4b8c9f7
```

> [!info] Built from
> Field names and defaults from `pkg/apis/rollouts/v1alpha1/types.go` and `utils/defaults/defaults.go`; the status shape from `syncRolloutStatusBlueGreen` in `rollout/bluegreen.go`, `CalculateRolloutPhase` in `utils/rollout/rolloututil.go` and the condition constants in `utils/conditions/conditions.go`; the ReplicaSet from `createDesiredReplicaSet` in `rollout/sync.go`, all at v1.10.2. Hashes, times and the generation are invented. The Rollout (including its status) is validated against the v1.10.2 Rollout CRD.

## Under the hood

The path of one reconcile, in the order the code runs.

```mermaid
sequenceDiagram
    participant API as Kubernetes API
    participant INF as Informers
    participant Q as Rollout work queue
    participant W as syncHandler
    participant RC as rolloutContext
    INF->>Q: Rollout, owned ReplicaSet or AnalysisRun changed
    Q->>W: namespace/name key
    W->>W: stale cache check, remarshal, skip if deleting
    W->>RC: newRolloutContext: resolve workloadRef, claim ReplicaSets, find new, stable, other
    RC->>RC: validate spec and referenced objects
    RC->>API: create new ReplicaSet if the template is new
    W->>RC: reconcile()
    RC->>RC: checkPausedConditions, isScalingEvent
    RC->>API: rolloutBlueGreen or rolloutCanary: scale, switch Services, analysis
    RC->>API: persistRolloutStatus: patch status subresource
```

**1. Events become keys.** `NewController` in `rollout/controller.go` registers handlers on the Rollout informer and on the ReplicaSet and AnalysisRun informers. For the latter two, `EnqueueParentObject` follows the owner reference to the Rollout and enqueues it. A change to any child therefore reconciles the parent.

**2. `syncHandler` prepares.** It reads the Rollout from the lister. `rolloutVersionTracker.IsCacheStale` compares the cached `resourceVersion` with the one the controller last wrote; if the informer has not caught up, it returns `StaleCacheError` and the key is retried after 100 ms (`StaleCacheRequeueDelay` in `utils/controller/controller.go`) instead of reconciling against stale data. `remarshalRollout` round-trips the object through JSON "to normalize all fields so that when we calculate hashes against the rollout spec and pod template spec, the hash will be consistent". Rollouts with a deletion timestamp are skipped ("No reconciliation as rollout marked for deletion"). A deferred function records the duration in the `rollout_reconcile` histogram and logs "Reconciliation completed" with `time_ms`.

**3. `newRolloutContext` gathers the world.** In order:
- `refResolver.Resolve` fills `spec.template` and `spec.selector` from `workloadRef` if one is set (`rollout/templateref.go`; only `PodTemplate`, `apps/Deployment` and `apps/ReplicaSet` are supported, others fail with "workload of type %s/%s is not supported").
- `getReplicaSetsForRollouts` lists ReplicaSets in the namespace and claims those matching the selector through the standard controller-ref manager (adoption and orphaning, as for Deployments).
- `FindNewReplicaSet` looks for the ReplicaSet whose hash matches the current template; `GetStableRS` finds the one whose hash equals `status.stableRS`; everything else is an "other" ReplicaSet. Experiments and AnalysisRuns are split into current and old the same way.
- `getRolloutValidationErrors` runs `ValidateRollout` and then fetches every referenced object and runs `ValidateRolloutReferencedResources`. A missing Service becomes a field error, so the condition reads like `The Rollout "guestbook" is invalid: spec.strategy.blueGreen.activeService: Invalid value: ...`. `createInvalidRolloutCondition` writes it, `syncHandler` returns the error, and the key is retried with backoff until the spec or the cluster is fixed.
- If no ReplicaSet matches the template, `createDesiredReplicaSet` creates one at **zero replicas** with the hash label, the revision annotation (highest revision plus one), the owner reference and, if configured, the preview or canary ephemeral metadata. It sets `Progressing=True` with `NewReplicaSetCreated`.

**4. Replicas default.** If `spec.replicas` is nil, `syncHandler` writes `spec.replicas: 1` back to the API and returns; the next event reconciles the updated object.

**5. `reconcile()` decides the path** (`rollout/context.go`):
- `checkPausedConditions` (`rollout/sync.go`) keeps the `Progressing` and `Paused` conditions in line with `spec.paused` and `status.pauseConditions`, so that a long pause is never counted as lack of progress. If it patched anything, the reconcile ends and the next event continues.
- `isScalingEvent` compares `spec.replicas` with the `desired-replicas` annotation on the new and stable ReplicaSets. If they differ (an HPA or a human changed `spec.replicas`), `syncReplicasOnly` rescales without advancing the update.
- Otherwise `rolloutBlueGreen` or `rolloutCanary` runs the strategy. Both end in `persistRolloutStatus`.

**6. `persistRolloutStatus` writes the result** (`rollout/sync.go`):
- sets `observedGeneration` (and `workloadObservedGeneration` for `workloadRef`),
- runs `evaluateProgressDeadlineAbort`, which adds an abort only if `progressDeadlineAbort` is set, the update is not complete, no progress was made, the Rollout is not at a pause, analysis or experiment step, and the `Progressing` condition has timed out,
- `CalculatePauseStatus` turns the pause context into `pauseConditions`, `controllerPause`, `abort` and `abortedAt`,
- `calculateRolloutConditions` computes the conditions in the table above,
- `CalculateRolloutPhase` computes phase and message,
- builds a two-way merge patch between old and new status and, if anything changed, sends it to the `status` subresource. Paused, resumed and aborted transitions emit events (`sendStateChangeEvents`).
- If nothing changed, `requeueStuckRollout` schedules a wake-up at `Progressing.lastUpdateTime + progressDeadlineSeconds`, so a stalled update is marked `ProgressDeadlineExceeded` on time even with no events.

**7. The Service controller cleans up after deleted Rollouts.** `syncService` in `service/service.go` handles every Service that carries a `rollouts-pod-template-hash` selector. If the Rollout named in its `managed-by-rollouts` annotation still references it, the Rollout is enqueued. Otherwise the controller patches the Service to remove the annotation and the hash selector, so that deleting a Rollout does not leave a Service pointing at a hash that no longer exists.

### The scale subresource and the HPA

The Rollout CRD declares a scale subresource with `specReplicasPath: .spec.replicas`, `statusReplicasPath: .status.HPAReplicas` and `labelSelectorPath: .status.selector` (`manifests/crds/rollout-crd.yaml`). A HorizontalPodAutoscaler (HPA, the Kubernetes controller that changes replica counts based on metrics) targets the Rollout with `scaleTargetRef` `apiVersion: argoproj.io/v1alpha1`, `kind: Rollout`. The HPA support page says the HPA reads `status.replicas`; the CRD at the tag points it at `status.HPAReplicas`, which for blue-green is the active ReplicaSet's pod count (`syncRolloutStatusBlueGreen`), so the HPA reasons about production pods, not production plus preview. When the HPA writes `spec.replicas`, `isScalingEvent` catches it and both stacks are rescaled, except that a blue-green preview held at `previewReplicaCount` stays pinned ([[03 - Blue-Green Deployments]]).

### Default RBAC

The cluster-wide install binds the controller's service account to the ClusterRole in `manifests/role/argo-rollouts-clusterrole.yaml`. Notable grants, all intended and commented in the manifest:

- `secrets` and `configmaps`: get, list, watch in all namespaces, commented "secret read access to run analysis templates which reference secrets". This answers the security team's question. If that is too broad, `manifests/namespace-install/` runs the controller with `--namespaced` and a Role instead.
- `services`: get, list, watch, patch; `ingresses`: create, get, list, watch and more (the comment says create is "needed for nginx canary").
- `pods`: list, update, watch; `pods/eviction`: create, "needed for restart".
- `replicasets`: create and the usual verbs; `jobs` for Job-based analysis; mesh and load-balancer resources for traffic routing.

For users, `manifests/base/argo-rollouts-aggregate-roles.yaml` aggregates Rollouts permissions into the built-in `view`, `edit` and `admin` ClusterRoles. `edit` and `admin` include `patch` on `rollouts/status`. Anyone who can edit a namespace can therefore promote, abort, retry and fully promote Rollouts in it, which is usually what you want and occasionally a surprise.

### Working with Argo CD

Three interactions follow from this architecture; [[08 - Rollouts with Argo CD]] covers them in depth.

- **Health.** Argo CD's built-in Lua health check for `argoproj.io/Rollout` returns `Progressing` until the generation and any workload generation are observed, then passes `status.phase` through, mapping `Paused` to `Suspended` ([[09 - Health Assessment and Lua Health Checks]]). A paused Rollout in an early sync wave therefore holds later waves, like a paused Deployment ([[06 - Sync Phases, Waves and Hooks]]).
- **Diff.** The controller writes fields Git does not contain: `spec.replicas` when unset, the hash label in Service selectors, the `managed-by-rollouts` annotation, and everything in `status`. With Argo CD's default three-way diff, live-only fields that are absent from Git and from the last-applied configuration are not drift ([[02 - How Diffing Works]]). If Git *does* set a Service selector, keep the hash label out of it and let the controller add it.
- **Actions.** Argo CD's Rollout resource actions (`resume`, `abort`, `retry`, `pause`, `promote-full`, `skip-current-step`, `restart`) are the same patches the plugin makes ([[10 - Resource Actions]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Phase `Degraded`, message `InvalidSpec: The Rollout "guestbook" is invalid: spec.strategy.blueGreen.activeService: Invalid value: ...` | A referenced Service (or AnalysisTemplate, Ingress) does not exist yet, or its selector has a label the pod template lacks ("Service %q has unmatch label %q in rollout") | Create the object or fix the labels; the controller retries with backoff and clears the condition on the next good reconcile |
| `kubectl apply` fails with `.spec.selector is immutable` | Changing the selector of an existing Rollout | Create a new Rollout under a new name, or delete and recreate (with an outage unless you plan it) |
| Status stuck at "waiting for rollout spec update to be observed" | No controller processed the new generation: controller down, crash-looping, lost its Lease, or the Rollout's `controller-instance-id` label does not match any controller | Check the controller pod and logs; check the label against `--instance-id` |
| A hand-scaled ReplicaSet snaps back | The Rollout controller owns ReplicaSet sizes | Scale the Rollout (`spec.replicas`, or the HPA), never its ReplicaSets |
| `spec.replicas: 1` appears in the live object, Git has no `replicas` | `syncHandler` defaults the field for HPA compatibility | Expected; set `replicas` in Git, or leave it to an HPA |
| Rollout is `Paused` but `spec.paused` is false | Controller pause in `status.pauseConditions` | Promote (clears the conditions) or read the reason in `status.message` |
| `InvalidSpec` "template must be empty for workload reference rollout" | Both `template` and `workloadRef` set | Use one or the other |
| High controller memory on a large cluster | Many old ReplicaSets per Rollout | Lower `revisionHistoryLimit`; the best-practices page reports a 27% memory reduction for 1290 Rollouts going from 10 to 0 |
| Two controllers act on the same Rollouts | Leader election disabled with more than one replica, or two installs with the same (empty) instance ID | Keep `--leader-elect` on; give separate installs distinct instance IDs and label Rollouts accordingly |

## Debugging

- **What the controller sees.** `kubectl argo rollouts get rollout guestbook -n guestbook` shows status, strategy, step or pause, images, revisions and the tree of ReplicaSets, pods, AnalysisRuns and Experiments. `-w` watches.
- **Status at a glance.** `kubectl -n guestbook get rollout guestbook -o jsonpath='{.status.phase}{" "}{.status.message}{" gen "}{.metadata.generation}{"/"}{.status.observedGeneration}{"\n"}'`.
- **Conditions and pauses.** `kubectl -n guestbook get rollout guestbook -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}: {.message}{"\n"}{end}'` and `-o jsonpath='{.status.pauseConditions}'`.
- **Revisions and hashes.** `kubectl -n guestbook get rs -l app=guestbook -L rollouts-pod-template-hash -o custom-columns=NAME:.metadata.name,REV:.metadata.annotations.rollout\.argoproj\.io/revision,DESIRED:.spec.replicas,READY:.status.readyReplicas,DEADLINE:.metadata.annotations.scale-down-deadline`.
- **Controller logs.** Each reconcile logs "Started syncing rollout" and "Reconciliation completed" with `time_ms`; status writes log "Patched: <patch>" or "No status changes. Skipping patch"; a stuck update logs "Queueing up rollout for a progress after %ds". `kubectl -n argo-rollouts logs deploy/argo-rollouts | grep 'rollout=guestbook'` narrows to one Rollout (the log field is `rollout`).
- **Lint before commit.** `kubectl argo rollouts lint -f rollout.yaml` runs the spec validation offline.
- **Metrics** (port 8090, `controller/metrics/prommetrics.go`): `rollout_info{namespace,name,strategy,traffic_router,phase}`, where `phase` is the metrics package's own value (`Completed`, `Progressing`, `Paused`, `Timeout`, `Error`, `Abort`, `InvalidSpec`) computed from the `Progressing` condition by `calculatePhase` in `controller/metrics/rollouts.go`, not `status.phase`; `rollout_info_replicas_available`, `_unavailable`, `_desired`, `_updated`; `rollout_reconcile` (histogram), `rollout_reconcile_error`, `rollout_events_total{type,reason}`; `rollout_phase` is deprecated in favour of `rollout_info`. An alert on `rollout_info{phase=~"Abort|Timeout|InvalidSpec"} == 1` catches the bad states.
- **Liveness.** `GET :8080/healthz` on the controller pod.

## When to use which install and option

| Need | Choose | Why |
|---|---|---|
| One controller for the whole cluster | Cluster install (`manifests/install.yaml`), default flags | Simplest; one Lease, one controller |
| Tenants must not grant the controller cluster-wide Secret read | Namespace install with `--namespaced` | Role instead of ClusterRole; CRDs installed separately |
| Several independent controllers in one cluster | `--instance-id` per controller, matching label on each tenant's objects | Informers filter by the label; separate Leases |
| Controller availability during node loss | 2 replicas with leader election (default on) | Standby takes over after the lease expires |
| Rollout pod template defined by an existing Deployment | `workloadRef` | Migration without duplicating the template ([[10 - Migrating Deployments to Rollouts]]) |
| Autoscaling | HPA targeting the Rollout | Scale subresource reports the active (production) pods |
| Manage promotions from Argo CD | Argo CD resource actions on the Rollout | Same patches as the plugin, with Argo CD RBAC |

## Sources

- `argo-rollouts` `docs/architecture.md`, `docs/concepts.md`, `docs/FAQ.md`, `docs/best-practices.md`, `docs/installation.md` at v1.10.2
- `argo-rollouts` `docs/features/specification.md`, `docs/features/hpa-support.md`, `docs/features/restart.md`, `docs/features/rollback.md` at v1.10.2
- `argo-rollouts` `docs/generated/kubectl-argo-rollouts/` (get rollout, lint, dashboard, status) at v1.10.2
- `argo-rollouts` `cmd/rollouts-controller/main.go` at v1.10.2: flags, informer factories, ReplicaSet label filter
- `argo-rollouts` `controller/controller.go` at v1.10.2: `NewManager`, `Run`, `startLeading`, `leaseLockName`, defaults
- `argo-rollouts` `controller/metrics/prommetrics.go`, `controller/metrics/rollouts.go`, `controller/healthz.go` at v1.10.2
- `argo-rollouts` `rollout/controller.go` at v1.10.2: `NewController`, `syncHandler`, `newRolloutContext`, `getRolloutValidationErrors`, `createInvalidRolloutCondition`, `getReferencedService`
- `argo-rollouts` `rollout/context.go` at v1.10.2: `rolloutContext`, `reconcile`
- `argo-rollouts` `rollout/sync.go` at v1.10.2: `createDesiredReplicaSet`, `isScalingEvent`, `syncReplicasOnly`, `checkPausedConditions`, `calculateRolloutConditions`, `evaluateProgressDeadlineAbort`, `persistRolloutStatus`, `requeueStuckRollout`
- `argo-rollouts` `rollout/replicaset.go`, `rollout/service.go`, `rollout/analysis.go`, `rollout/experiment.go`, `rollout/templateref.go`, `rollout/bluegreen.go` at v1.10.2
- `argo-rollouts` `service/service.go` at v1.10.2: `syncService`, `generateRemovePatch`
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/types.go` at v1.10.2: `RolloutSpec`, `RolloutStatus`, `RolloutCondition` types, `PauseReason`, `RolloutPhase`, label and annotation constants
- `argo-rollouts` `pkg/apis/rollouts/validation/validation.go` and `validation_references.go` at v1.10.2
- `argo-rollouts` `utils/defaults/defaults.go`, `utils/conditions/conditions.go`, `utils/annotations/annotations.go`, `utils/hash/hash.go`, `utils/replicaset/replicaset.go`, `utils/rollout/rolloututil.go`, `utils/controller/controller.go`, `utils/queue/queue.go`, `utils/config/config.go`, `utils/record/record.go` at v1.10.2
- `argo-rollouts` `pkg/kubectl-argo-rollouts/cmd/promote/promote.go`, `cmd/abort/abort.go` at v1.10.2
- `argo-rollouts` `manifests/crds/rollout-crd.yaml`, `manifests/role/argo-rollouts-clusterrole.yaml`, `manifests/base/argo-rollouts-aggregate-roles.yaml`, `manifests/base/argo-rollouts-deployment.yaml` at v1.10.2
- `argo-cd` `resource_customizations/argoproj.io/Rollout/health.lua` and `resource_customizations/argoproj.io/Rollout/actions/` at v3.6.3

## Key takeaways

- Argo Rollouts is one controller binary with several sub-controllers sharing informers; only the leader works, and leader election is on by default with one replica shipped.
- The Rollout owns its ReplicaSets, AnalysisRuns and Experiments. It patches but does not own Services and Ingresses, marking them `managed-by-rollouts`. Never scale its ReplicaSets by hand.
- The `rollouts-pod-template-hash` label (FNV hash of the pod template) ties ReplicaSets, pods and Service selectors together. Revisions are annotations; old ReplicaSets carry a `scale-down-deadline` annotation with no prefix.
- The Rollout spec is a Deployment spec without `strategy.type`, with exactly one of `blueGreen` or `canary`, an immutable selector, and Rollouts-only fields such as `workloadRef`, `restartAt`, `rollbackWindow` and `progressDeadlineAbort`.
- Validation happens in the controller and shows up as `InvalidSpec` and phase `Degraded`. Lint locally.
- `status.phase` and `status.message` summarise everything; controller pauses live in `status.pauseConditions`, not `spec.paused`; `observedGeneration` is a string; `currentPodHash == stableRS` means fully promoted.
- The HPA scales the Rollout through the scale subresource and sees the active pods only. Edit and admin users can patch `rollouts/status` and therefore promote and abort.

## Common misconceptions

- **"Argo Rollouts creates Deployments under the hood."** It creates ReplicaSets directly. It ignores Deployments entirely, except as a `workloadRef` template source.
- **"Validation errors are rejected at `kubectl apply`."** Only schema errors are. Everything else is accepted and reported later as `InvalidSpec`.
- **"If `spec.paused` is false, the Rollout is running."** Controller pauses live in `status.pauseConditions`.
- **"The controller polls every 15 minutes."** That is the informer resync. Real work is event-driven, and timers requeue Rollouts exactly when a pause, delay or deadline expires.
- **"Deleting a Rollout leaves Services pointing at dead pods."** The Service controller removes the hash selector and the managed-by annotation from Services no Rollout references.
- **"`rollout_info{phase="Paused"}` and `status.phase: Paused` are the same thing."** The metric's phase comes from the `Progressing` condition and has its own vocabulary (`Completed`, `Timeout`, `Abort` and others).
- **"Only cluster admins can promote."** The aggregated `edit` role includes `rollouts/status` patch.

## Self-check questions

1. Which objects does the Rollout controller own through owner references, and which does it only patch? How does it mark the latter?
2. What two things make up the input to the pod template hash, and what happens if a ReplicaSet with the computed name already exists with a different template?
3. A Rollout shows phase `Paused`, `spec.paused: false`. Where does the pause come from, and how do you read its reason?
4. You apply a Rollout before its active Service exists. What happens, and what happens when you create the Service a minute later?
5. Why does a blue-green Rollout report `availableReplicas: 4` while `replicas: 8`, and why does that matter for an HPA?
6. A controller is installed with `--instance-id=payments`. Your Rollout has no labels. What happens to it, and what would a default controller do with a Rollout labelled `argo-rollouts.argoproj.io/controller-instance-id: payments`?
7. List the order of work in `persistRolloutStatus` and explain why `evaluateProgressDeadlineAbort` runs before the conditions are calculated.

> [!success]- Answers
> 1. It owns ReplicaSets, AnalysisRuns and Experiments (controller owner reference to the Rollout). It patches Services and Ingresses (and mesh resources) without owning them, and marks Services and Ingresses with the annotation `argo-rollouts.argoproj.io/managed-by-rollouts: <rollout name>`.
> 2. The JSON-encoded pod template and, if set, `status.collisionCount`. If a ReplicaSet with that name exists and is owned by this Rollout with an equal template (ignoring the hash), it is reused; otherwise the controller increments `collisionCount`, logs "Found a hash collision", and retries with a new hash.
> 3. From `status.pauseConditions`, added by the controller (for example `BlueGreenPause` before promotion). `status.message` shows the first reason; `kubectl argo rollouts get rollout` shows it too.
> 4. Reconcile fails validation because the referenced Service is not found; the controller writes an `InvalidSpec` condition (phase `Degraded`, message starting `InvalidSpec: The Rollout "..." is invalid: spec.strategy.blueGreen.activeService ...`) and the key is retried with exponential backoff capped at 10 seconds. After the Service appears, the next retry passes validation, the condition is removed in `calculateBaseStatus`, and the Rollout proceeds.
> 5. For blue-green, `availableReplicas`, `readyReplicas`, `HPAReplicas` and `selector` come from the active ReplicaSet, while `replicas` counts pods across all ReplicaSets. The scale subresource reports `HPAReplicas` and `selector`, so the HPA measures and scales on production pods, not on the preview stack.
> 6. The `payments` controller filters its informers to objects with the label equal to `payments`, so it never sees the unlabelled Rollout. A default controller requires the label to be absent, so it ignores the labelled Rollout. Each object is visible to exactly one instance.
> 7. Set `observedGeneration` (and workload generation); evaluate the progress-deadline abort; compute pause and abort fields; compute conditions; compute phase and message; patch status if changed, otherwise schedule the stuck-rollout check. The abort must be decided first so that the `abort` field and the `RolloutAborted` condition and `Degraded` phase are all written in the same patch.

## Exercises

1. Read `newRolloutContext` in `rollout/controller.go` at v1.10.2 and draw which ReplicaSet lands in `newRS`, `stableRS`, `olderRSs` and `otherRSs` for a Rollout with three revisions where revision 2 is stable and revision 3 is being rolled out.
2. Read `CalculateRolloutPhase` and write down, for each of these states, the exact phase and message: a canary at a `pause: {}` step; a blue-green Rollout whose post-promotion analysis is running; a Rollout with `restartAt` set to a time in the past that has not been processed yet.
3. Using `manifests/role/argo-rollouts-clusterrole.yaml`, list the verbs the controller has on Secrets, Services and pods, and write a one-paragraph argument for or against the namespaced install in a multi-tenant cluster you know.
4. Design a Prometheus alert set for Rollouts using only the metrics in this chapter: one for aborted updates, one for stalled updates, one for invalid specs, one for a controller that has stopped reconciling. Say which labels you would route on.
5. On your own test cluster (optional), create a Rollout before its Service exists and watch the `InvalidSpec` condition appear and clear. Note how long the clearing took after you created the Service and relate it to the rate limiter.

## What changed in your mental model?

Before: a Rollout is a Deployment with extra steps, and the controller is a black box that "does progressive delivery". After: the controller is an ordinary Kubernetes controller with filtered informers, a rate-limited work queue and leader election. It owns ReplicaSets keyed by a template hash, borrows Services by patching their selectors, validates specs at reconcile time, and summarises everything into a computed phase and message. Its pauses live in status, its validation errors live in conditions, and its permissions are broad by default.

## Can you explain this to a teammate?

Your teammate asks why their Rollout shows `Degraded` in Argo CD even though "it applied fine". In two minutes, explain the difference between schema validation at apply time and the controller's reconcile-time validation, where the `InvalidSpec` condition comes from, how the phase is computed from it, and how they can catch the problem before committing.

## Red-team this design

> To save cost, the platform team runs one Argo Rollouts controller, cluster-wide, with `--leader-elect=false` and two replicas "for availability". Tenants write their own Rollouts. A cron job scales every ReplicaSet with the label `app` to zero at night in non-production namespaces. The security team removed `secrets` from the controller's ClusterRole without telling anyone. Developers have the namespace `edit` role in production "for debugging". Alerts are based on `status.phase` scraped from `kubectl` every hour.

What can go wrong?

> [!success]- Discussion
> - **Two replicas without leader election:** both controllers reconcile the same Rollouts, racing on ReplicaSet scaling, Service switching and status patches. Keep leader election on.
> - **Nightly ReplicaSet scaling:** the Rollout controller owns ReplicaSet sizes and scales them straight back; worse, during an update it may misread the state. Scale the Rollout (`spec.replicas`) instead, or use an HPA or a different mechanism.
> - **Removed Secret access:** analysis templates that reference Secrets (for metric provider credentials) fail at runtime. If Secret access is the concern, use the namespaced install or narrow the design deliberately, and test analysis.
> - **`edit` in production:** includes `patch` on `rollouts/status`, so any developer can promote, abort or fully promote production Rollouts, bypassing analysis. Decide whether that is intended, and route promotions through an audited path (Argo CD actions with Argo CD RBAC).
> - **Hourly phase scraping:** misses short aborts and gives no history. Use `rollout_info` and `rollout_events_total` from the controller's metrics endpoint with real alert rules.
> - **Tenants write their own Rollouts:** fine, but a tenant can label objects with another instance ID or point at another team's Service; validation refuses a Service managed by another Rollout, but nothing stops a tenant from claiming an unmanaged Service in their own namespace first.

## Common interview and system-design question

*"Explain how a Kubernetes controller like Argo Rollouts reconciles a custom resource, and how you would operate it safely."* A strong answer walks the standard loop: informers and listers for cached reads, event handlers that enqueue owner keys, a rate-limited work queue, workers calling a sync handler, idempotent reconciliation, and a status patch through the status subresource, with requeues for timers. It then makes it specific: the Rollout owns ReplicaSets keyed by a template hash, borrows Services by patching selectors, validates at reconcile time into an `InvalidSpec` condition, and computes a phase and message that Argo CD's health check consumes. For operations it covers leader election and instance IDs, the stale-cache guard, the broad default RBAC (Secret read for analysis, `rollouts/status` patch via aggregated `edit`), the HPA's use of the scale subresource, and metrics such as `rollout_info` and `rollout_reconcile`. Strong candidates point out that controller pauses live in status, that `observedGeneration` must match before trusting a phase, and that ReplicaSets must never be changed by hand.

## What to build next

Read [[03 - Blue-Green Deployments]], which uses everything here to follow a blue-green update step by step through `rollout/bluegreen.go`. Then, for the operational side of the controller (HA, metrics, notifications, upgrades), [[09 - Operating Rollouts]].

**Next:** [[03 - Blue-Green Deployments]]
