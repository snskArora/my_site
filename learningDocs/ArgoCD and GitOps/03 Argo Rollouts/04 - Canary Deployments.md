#argocd #rollouts #progressive-delivery

# Canary deployments

> [!abstract] What you will learn
> - How a canary Rollout moves from the stable ReplicaSet to the new one through an ordered list of steps, and the exact rule the controller uses to decide that each step type is finished.
> - How the basic (replica-weighted) canary turns a `setWeight` into pod counts, why `setWeight: 5` on ten replicas really means 1 canary pod next to 10 stable pods, and how `maxSurge` and `maxUnavailable` (both 25% by default) throttle every move.
> - How a canary with traffic routing differs: the stable ReplicaSet stays at full size, the canary is sized from the weight, and `setCanaryScale`, `dynamicStableScale`, `minPodsPerReplicaSet`, `scaleDownDelaySeconds` and `abortScaleDownDelaySeconds` change that.
> - What pause, promote, promote `--full`, abort and retry write into the Rollout, and what the controller does with each.
> - What happens when Git changes in the middle of a rollout: a new image, changed steps, or a revert to the stable version.
> - How to debug a stuck canary from `status.currentStepIndex`, `status.pauseConditions`, events, controller log lines and the `rollout_info` metric.

## The problem

Asha ships a new `guestbook` image. With a Kubernetes Deployment, a rolling update replaces pods until every pod runs the new version, and the only thing that stops it is a pod that fails its readiness probe. A version that starts, passes readiness and then returns wrong answers or slow responses reaches 100% of users before anyone looks at a graph. [[01 - Why Progressive Delivery]] explains why that is the gap progressive delivery closes.

A canary release closes it by exposing the new version to a small share of users first, holding it there while people or metrics judge it, and only then widening the exposure. Argo Rollouts implements this as the `canary` strategy of the Rollout resource, introduced in [[02 - Rollouts Architecture and the Rollout Resource]]. This chapter covers what the canary strategy does with ReplicaSets, Services and steps. How the controller programs an ingress controller or service mesh is [[05 - Traffic Management and Plugins]], and how it judges the canary automatically is [[06 - Analysis and Metric Providers]].

## The canary model

A canary Rollout always has at most two ReplicaSets that matter (a ReplicaSet is the Kubernetes object that keeps a given number of identical pods running):

- The **stable** ReplicaSet runs the version that last finished a rollout. Its pod-template hash is stored in `status.stableRS`.
- The **canary** (new) ReplicaSet runs the version currently in `spec.template`. Its hash is in `status.currentPodHash`.

Any other ReplicaSet is an "other" ReplicaSet and is scaled down. When `spec.template` changes, the controller creates the canary ReplicaSet and walks `spec.strategy.canary.steps` from index 0. `status.currentStepIndex` records where it is. When the index reaches the number of steps, the canary becomes the new stable, and the old stable is scaled down.

```mermaid
flowchart LR
    T["spec.template changes"] --> N["Create canary ReplicaSet, currentStepIndex = 0"]
    N --> S["Run step at currentStepIndex"]
    S --> D{"Step finished?"}
    D -->|"no"| S
    D -->|"yes"| I["currentStepIndex + 1, event RolloutStepCompleted"]
    I --> E{"Index = number of steps?"}
    E -->|"no"| S
    E -->|"yes"| P["status.stableRS = canary hash, old stable scaled down"]
    S -.->|"analysis or experiment fails, or abort"| A["Abort: traffic and replicas back to stable"]
```

If `steps` is empty or missing, the canary strategy behaves like a rolling update: with no current step, the desired weight is 100% (`GetCurrentSetWeight` in `utils/replicaset/canary.go`), so the controller moves all replicas to the new version, limited only by `maxSurge` and `maxUnavailable`.

### Step types

Each step sets one field. Validation rejects a step with none ("Step must have one of the following set: experiment, setWeight, setCanaryScale, plugin or pause"), and `hasMultipleStepsType` rejects a step that combines two of `setWeight`, `pause`, `experiment` and `analysis`. The "finished when" column is `completedCurrentCanaryStep` in `rollout/canary.go`, which is the only place the controller decides to advance.

| Step | What it does | Finished when |
|---|---|---|
| `setWeight: N` | Sets the canary weight to N% (of `maxTrafficWeight`, 100 by default) | Replica counts match the weight (`AtDesiredReplicaCountsForCanary`) and, with traffic routing, the router has confirmed the weight (`status.canary.weights.verified` is not `false`) |
| `pause: {}` | Pauses until a human promotes | The `CanaryPauseStep` pause condition has been removed by someone, while `status.controllerPause` is still `true` |
| `pause: {duration: 10m}` | Pauses for a time | The duration has passed since the pause condition's `startTime`, or someone promoted |
| `setCanaryScale` | Sizes the canary independently of the weight (traffic routing only) | Replica counts match |
| `analysis` | Starts an AnalysisRun for this step ([[06 - Analysis and Metric Providers]]) | The AnalysisRun is `Successful` |
| `experiment` | Runs an Experiment ([[07 - Experiments]]) | The Experiment is `Successful` |
| `setHeaderRoute` | Adds a header-matched route to the canary ([[05 - Traffic Management and Plugins]]) | Immediately |
| `setMirrorRoute` | Mirrors matching traffic to the canary ([[05 - Traffic Management and Plugins]]) | Immediately |
| `plugin` | Runs a step plugin | The plugin reports completion |

> [!warning] Step plugins are Alpha
> `docs/features/canary/plugins.md` at v1.10.2 marks canary step plugins "Alpha Feature (Since 1.8.0)", "an experimental, alpha-quality feature". Alpha features carry no compatibility guarantee.

A pause `duration` is an integer (seconds) or a string. A string with no unit is read as seconds, and a string with a unit is parsed by Go's `time.ParseDuration` (`RolloutPause.DurationSeconds` in `pkg/apis/rollouts/v1alpha1/types.go`), so `10`, `"10"` and `10s` are the same. A string that parses as neither returns `-1`, and validation then reports "Duration needs to be greater than 0".

## The basic canary: weight by replica count

Without `trafficRouting`, Argo Rollouts has no way to tell a load balancer what share of requests to send where. It approximates the weight by the ratio of pods: a Service that selects both ReplicaSets sends traffic roughly in proportion to ready pods. This is the **basic canary**.

### From weight to pod counts

`CalculateReplicaCountsForBasicCanary` in `utils/replicaset/canary.go` first asks `approximateWeightedCanaryStableReplicaCounts` for the ideal split. That function tries the floor and the ceiling of `replicas × weight / 100` as the canary count, both with a total of `spec.replicas` and, if surge is allowed, with a total of `spec.replicas + 1`, and keeps the option whose real percentage is closest to the requested weight. Ties go to the larger canary count. A weight between 1 and 99 never produces zero canary or zero stable pods when two or more pods are possible. The unit test `TestApproximateWeightedNewStableReplicaCounts` in `utils/replicaset/canary_test.go` pins the results:

| `spec.replicas` | `setWeight` | maxSurge resolves to | Canary pods | Stable pods | Real canary share |
|---|---|---|---|---|---|
| 10 | 41 | ≥ 1 | 4 | 6 | 40% (the docs' example) |
| 10 | 1 | 1 | 1 | 10 | 9.1% |
| 10 | 24 | 1 | 3 | 8 | 27.2% |
| 3 | 50 | 1 | 2 | 2 | 50% |
| 1 | 1 to 99 | 1 | 1 | 1 | 50% |
| 1 | 1 to 49 | 0 | 0 | 1 | 0% |

The last two rows are the lesson: with few replicas a basic canary cannot express small weights. With one replica every intermediate step is a 50/50 split (or 0% without surge). If you need 5% with ten pods, you need traffic routing.

### maxSurge and maxUnavailable

The ideal split is a target. Every move towards it is limited by two numbers, exactly as in a Deployment:

| Field | Default | Rounding | Meaning for the basic canary |
|---|---|---|---|
| `maxSurge` | 25% | Percent rounded **up** | At most `spec.replicas + maxSurge` pods across all ReplicaSets |
| `maxUnavailable` | 25% | Percent rounded **down** | At least `spec.replicas − maxUnavailable` pods available |

The defaults are `DefaultMaxSurge = "25"` and `DefaultMaxUnavailable = "25"` in `utils/defaults/defaults.go`. `resolveFenceposts` in `utils/replicaset/replicaset.go` resolves them with Kubernetes' deprecated `intstr.GetValueFromIntOrPercent`, which treats *every* string as a percentage, with or without `%`. If both resolve to zero (for example 25% of 3 replicas rounds down to 0 for `maxUnavailable` while `maxSurge` was set to 0), `maxUnavailable` becomes 1. Setting both to zero explicitly is rejected with "MaxSurge and MaxUnavailable both can not be zero".

> [!warning] `maxSurge: "2"` means 2%, not 2 pods
> A quoted number without `%` is a string, and the Rollouts code reads strings as percentages. On ten replicas `maxSurge: "2"` is 2% rounded up, which is 1 pod. Write `maxSurge: 2` (an integer) for a pod count.

Inside those limits the function scales up the stable first (if it is below its target), then the canary, and only then scales down. Older ReplicaSets are scaled down before the stable or canary ones. A step is not finished until older ReplicaSets have zero available pods, because in a basic canary any running pod receives traffic (`AtDesiredReplicaCountsForCanary`).

### Which Service sees what

A basic canary works with one Service that selects the app label of both ReplicaSets. Optionally you can add two more:

- `canaryService`: the controller sets its selector to the canary ReplicaSet's `rollouts-pod-template-hash`, so it reaches only canary pods. Testers and analysis jobs can call the new version directly.
- `stableService`: its selector is set to the stable ReplicaSet's hash, so it reaches only stable pods.

`reconcileStableAndCanaryService` in `rollout/service.go` maintains the selectors. On abort, a basic canary points `canaryService` at the **stable** ReplicaSet too. Before switching a Service the controller has not managed yet (no `argo-rollouts.argoproj.io/managed-by-rollouts` annotation), `ensureSVCTargets` waits until the target ReplicaSet is fully available, so adopting an existing Service does not send traffic to an empty or half-ready ReplicaSet. Using the same name for both Services is rejected with "This rollout uses the same service for the stable and canary services, but two different services are required."

## The canary with traffic routing

With `trafficRouting` set, a router (Istio, NGINX Ingress, AWS ALB, a Gateway API plugin and others, see [[05 - Traffic Management and Plugins]]) splits requests by weight, so the pod counts no longer have to carry the split. The sizing rules change completely (`CalculateReplicaCountsForTrafficRoutedCanary` in `utils/replicaset/canary.go`):

- The canary gets `ceil(spec.replicas × weight / maxTrafficWeight)` pods (`trafficWeightToReplicas`). `setWeight: 5` on ten replicas gives one canary pod receiving exactly 5% of requests.
- The stable ReplicaSet stays at `spec.replicas` for the whole update. An abort can shift all traffic back instantly, because the stable pods never went away. The price is up to twice the pods during the update.
- `maxSurge` and `maxUnavailable` no longer size the canary or the stable. The docs note that `maxUnavailable` may still throttle the scale-down of old ReplicaSets, and validation still rejects both being zero.
- Traffic routing requires both `canaryService` and `stableService` for most routers (`requireCanaryStableServices` in `pkg/apis/rollouts/validation/validation.go`), because the router sends weighted traffic to those two Services.

The fields that only make sense with traffic routing:

| Field | Default | Effect |
|---|---|---|
| `setCanaryScale` step | none | Sets the canary to `replicas: N`, `weight: N` (percent of `spec.replicas`) or back to `matchTrafficWeight: true`, without changing traffic. Validation: "SetCanaryScale requires TrafficRouting to be set" |
| `dynamicStableScale` | `false` | Scales the stable down as the canary weight goes up, so the total stays near `spec.replicas`. Not allowed together with `scaleDownDelaySeconds` |
| `minPodsPerReplicaSet` | none | Any non-zero stable or canary count is raised to at least this (capped at `spec.replicas`), so a 5% canary on 10 replicas can still run 2 pods |
| `scaleDownDelaySeconds` | 30 | After promotion, the old stable is kept for this long (annotation `scale-down-deadline`) so routers can re-target. Rejected without traffic routing: "Canary scaleDownDelaySeconds can only be used with traffic routing" |
| `scaleDownDelayRevisionLimit` | unlimited | How many old ReplicaSets may wait on a scale-down deadline at once |
| `abortScaleDownDelaySeconds` | 30 | After an abort, how long the canary pods stay before scaling to zero. `0` means never scale them down |

> [!danger] `setCanaryScale` keeps applying until reset
> `UseSetCanaryScale` walks back from the current step to the most recent `setCanaryScale`. A `setCanaryScale: {weight: 10}` followed by `setWeight: 90` sends 90% of traffic to 10% of the pods. Put `setCanaryScale: {matchTrafficWeight: true}` before the next `setWeight` that must size the canary again.

With `dynamicStableScale`, the stable count is the higher of the count for the desired stable weight and the count for the weight the router currently reports, so the stable never shrinks before traffic has left it. On abort the canary is likewise kept at least as large as its current traffic share until the router has moved traffic back. With `dynamicStableScale` and no explicit `abortScaleDownDelaySeconds`, the abort delay does not apply at all and the canary shrinks as traffic moves back (`shouldDelayScaleDownOnAbort` in `rollout/replicaset.go`).

## Pause, promote, abort and retry

Everything a human does to a canary is a small patch to the Rollout. The `kubectl argo rollouts` plugin (`pkg/kubectl-argo-rollouts/cmd/` at v1.10.2) sends these, and you can send the same patches from any client, including an Argo CD resource action ([[10 - Resource Actions]]).

| Command | Patch | Controller reaction |
|---|---|---|
| `pause NAME` | `{"spec":{"paused":true}}` | Stops scaling (`haltProgress` returns "user paused"); phase `Paused`, message "manually paused" |
| `promote NAME` | Unpauses `spec.paused` and clears `status.pauseConditions`. If there are no pause conditions, it sets `status.currentStepIndex` to the next step | The current pause step completes. With no pause in effect, the current step is **skipped**, whatever it was |
| `promote NAME --full` | `{"status":{"promoteFull":true}}` (plus unpause if needed) | Skips all remaining steps, analysis and pauses; promotes once the canary has all its replicas available |
| `abort NAME` | `{"status":{"abort":true}}` | Weight to 0, canary scaled down, phase `Degraded` with reason `RolloutAborted` |
| `retry rollout NAME` | `{"status":{"abort":false}}` | Restarts the steps from index 0 |

The promote command patches the `status` subresource and falls back to a normal patch if that fails with "not found", which is what happens on clusters without the status subresource.

> [!warning] `promote` during an analysis step skips the analysis
> When nothing is paused, `promote` advances `currentStepIndex` by one. If the current step is an `analysis` or `experiment`, the controller then cancels that run because it belongs to a previous step (`reconcileStepBasedAnalysisRun` in `rollout/analysis.go`). That is a deliberate escape hatch, but it means the RBAC permission to patch a Rollout's status is the permission to bypass its quality gates.

### What causes an abort

`pauseContext.AddAbort` is called from these places only:

- A step `analysis` run that ends `Failed` or `Error` ("Step-based analysis phase error/failed").
- A background `analysis` run that ends `Failed` or `Error` ("Background analysis phase error/failed").
- An `experiment` step that fails (`rollout/experiment.go`).
- A step plugin that reports failure (`rollout/stepplugin.go`).
- `spec.progressDeadlineAbort: true` and the update made no progress for `progressDeadlineSeconds` (600 by default), outside pause, analysis and experiment steps (`evaluateProgressDeadlineAbort` in `rollout/sync.go`).
- A human, through `status.abort`.

An `Inconclusive` analysis does not abort. It adds the pause condition `InconclusiveAnalysisRun`, which halts scaling until a human promotes or aborts.

On abort, `GetCurrentSetWeight` returns 0. A basic canary scales the canary ReplicaSet down and the stable back up within the surge limits. A traffic-routed canary sets the router weight to 0 first, then scales the canary to zero after `abortScaleDownDelaySeconds`, and only once the stable has `spec.replicas` available pods. `status.currentStepIndex` is set to 0, so a retry starts the steps again. The Rollout stays aborted, at the old version, while `spec.template` still holds the new one: Git and the cluster now disagree on purpose. [[08 - Rollouts with Argo CD]] covers how Argo CD shows that.

### Changes during a rollout

The canary steps are tied to a hash of the steps (`status.currentStepHash`) and to the pod template. `PodTemplateOrStepsChanged` checks both on every reconcile:

- **A new template mid-update (V1 to V2, then V3 arrives).** A new canary ReplicaSet is created for V3, the steps restart from 0, and the V2 ReplicaSet becomes an "other" ReplicaSet. With traffic routing the controller logs "scaling down intermediate RS" and scales it down, since no traffic reaches it.
- **Edited steps.** The controller logs "Canary steps change detected", resets the status (pause conditions, abort, analysis status) and starts again at step 0.
- **A revert to the stable template.** The controller emits a `SkipSteps` event "Rollback to stable ReplicaSets" and jumps to the last step, so the revert is immediate. A revert to an older ReplicaSet inside `spec.rollbackWindow` is also fast-tracked ("Rollback to active ReplicaSets within RollbackWindow"). [[02 - Rollouts Architecture and the Rollout Resource]] covers `rollbackWindow`.

### Promotion and the progress threshold

The canary becomes stable when `shouldFullPromote` in `rollout/sync.go` returns a reason. For a canary it returns nothing while aborted, and nothing while the canary ReplicaSet has fewer available pods than `spec.replicas` (unless `replicaProgressThreshold` is met). Otherwise it returns "Full promotion requested", "Fast rollback", "Rollback within window" or "Completed all N canary steps". `promoteStable` then writes `status.stableRS`, clears pause conditions and abort, and emits the `RolloutCompleted` event "Rollout completed update to revision …".

`replicaProgressThreshold` (`type: Percent` or `Pod`, plus `value`) relaxes "all desired canary pods available" to a threshold, both for finishing `setWeight` steps and for the final promotion. It helps when a few pods may sit in `Pending` for a long time, at the cost of promoting with fewer serving pods than planned.

### Canary and stable pod metadata

`canaryMetadata` and `stableMetadata` add labels and annotations to the canary and stable pods only while they hold that role. The controller records what it injected in the ReplicaSet annotation `rollout.argoproj.io/ephemeral-metadata` and removes it when the role ends (`SyncReplicaSetEphemeralPodMetadata` in `utils/replicaset/canary.go`). A label such as `role: canary` lets dashboards and metric queries split by role without depending on the pod-template hash.

## Example

A basic canary for `guestbook` with ten replicas, separate stable and canary Services for testing, a manual gate and a step analysis. The `http-success-rate` AnalysisTemplate is defined in [[06 - Analysis and Metric Providers]].

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
  revisionHistoryLimit: 3
  progressDeadlineSeconds: 600
  progressDeadlineAbort: true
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
          image: registry.example.com/guestbook:1.4.0
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /healthz
              port: 8080
  strategy:
    canary:
      canaryService: guestbook-canary
      stableService: guestbook-stable
      maxSurge: 1
      maxUnavailable: 0
      canaryMetadata:
        labels:
          role: canary
      stableMetadata:
        labels:
          role: stable
      steps:
        - setWeight: 10
        - pause: {}
        - setWeight: 30
        - analysis:
            templates:
              - templateName: http-success-rate
            args:
              - name: service-name
                value: guestbook-canary
        - setWeight: 60
        - pause:
            duration: 10m
---
apiVersion: v1
kind: Service
metadata:
  name: guestbook
  namespace: guestbook
spec:
  selector:
    app: guestbook
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: guestbook-canary
  namespace: guestbook
spec:
  selector:
    app: guestbook
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: guestbook-stable
  namespace: guestbook
spec:
  selector:
    app: guestbook
  ports:
    - port: 80
      targetPort: 8080
```

What happens when Asha changes the image to `1.5.0`:

1. Step 0, `setWeight: 10`: ideal split 1 canary and 9 stable. With `maxSurge: 1` and `maxUnavailable: 0`, the controller first adds 1 canary pod (11 pods). Once it is available, it scales the stable to 9. Users of `guestbook` see about 10% canary responses. `guestbook-canary` reaches only the new pod.
2. Step 1, `pause: {}`: phase `Paused`, reason `CanaryPauseStep`. Ravi runs `kubectl argo rollouts promote guestbook` after checking the canary by hand.
3. Steps 2 and 3: 3 canary and 7 stable, then an AnalysisRun against `guestbook-canary`. If it fails, the Rollout aborts: the canary goes to 0, the stable back to 10.
4. Steps 4 and 5: 6 and 4, then a ten-minute wait.
5. After the last step there is no current step, so the desired weight is 100%: the canary is scaled to 10 and the old stable to 0 within the surge limits. Once all 10 canary pods are available, `shouldFullPromote` returns "Completed all 6 canary steps" and `status.stableRS` becomes the new hash.

> [!info] Built from
> `docs/features/canary/index.md`, `docs/features/specification.md` and `docs/features/ephemeral-metadata.md` in `argo-rollouts` at v1.10.2, with the sizing checked against `CalculateReplicaCountsForBasicCanary`. The Rollout was validated against the v1.10.2 CRD.

## Under the hood

The Rollout controller's reconcile calls `rolloutCanary` in `rollout/canary.go` for every canary Rollout. In order:

1. `PodTemplateOrStepsChanged` (`utils/replicaset/replicaset.go`). If the steps hash or the template changed, it finds or creates the new ReplicaSet (`getAllReplicaSetsAndSyncRevision`) and goes straight to `syncRolloutStatusCanary`, which resets the status. Nothing scales in this pass.
2. `getAllReplicaSetsAndSyncRevision` creates the canary ReplicaSet if missing.
3. `podRestarter.Reconcile` handles `spec.restartAt`. If it restarted pods it returns, because availability counts are now stale.
4. `reconcileEphemeralMetadata`, `reconcileRevisionHistoryLimit`.
5. `reconcilePingAndPongService` and `reconcileStableAndCanaryService` set Service selectors.
6. `reconcileTrafficRouting` (`rollout/trafficrouting.go`) sets router weights and routes ([[05 - Traffic Management and Plugins]]).
7. `reconcileExperiments`, then `reconcileAnalysisRuns`. An inconclusive run adds a pause and ends the pass.
8. `reconcileCanaryReplicaSets`: returns early if `haltProgress` reports "user paused" or "inconclusive analysis". Otherwise it removes stale scale-down deadlines, then scales the stable (`reconcileCanaryStableReplicaSet`), then the canary (`reconcileNewReplicaSet`), then older ReplicaSets (`reconcileOtherReplicaSets`, which calls `scaleDownOldReplicaSetsForCanary`). It stops after the first ReplicaSet it scaled, so one pass changes one ReplicaSet.
9. `reconcileCanaryPause` adds the `CanaryPauseStep` condition when the current step is a pause, and requeues the Rollout for the moment a timed pause expires (`checkEnqueueRolloutDuringWait`).
10. `stepPluginContext.reconcile` runs step plugins.
11. `syncRolloutStatusCanary` decides the new status: reset on change (with `SkipSteps` for reverts), clear pauses on `promoteFull`, promote if `shouldFullPromote` says so, set the step index on abort (0, or the end if the canary is already the stable), or advance one step if `completedCurrentCanaryStep` is true.

For the stable count, `reconcileCanaryStableReplicaSet` deliberately uses the weights from the *previous* status (`c.rollout.Status.Canary.Weights`) rather than the ones just set, so that at the end of the steps the stable is not briefly scaled back up to 100% before being scaled to zero. The comment in the code explains this as avoiding a flap.

Validation (`ValidateRolloutStrategyCanary` in `pkg/apis/rollouts/validation/validation.go`) runs in the controller, not in an admission webhook. A Rollout that breaks a rule is accepted by the API server and then shows an `InvalidSpec` condition and phase `Degraded` with message `InvalidSpec: …`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `setWeight: 5` shows 1 canary pod next to 10 stable pods (about 9%) | Basic canary approximates with pod counts and surge | Accept the granularity, raise `replicas`, or use traffic routing |
| Every intermediate step is 50/50 | `replicas: 1` with surge allowed | More replicas or traffic routing |
| Canary stuck at a step with phase `Progressing`, no pause | New pods not available (image pull, readiness probe, quota); `maxUnavailable: 0` and no room to surge | `kubectl argo rollouts get rollout`; fix the pods; with quota limits allow `maxUnavailable` |
| Rollout `Degraded` with `InvalidSpec` right after apply | A validation rule, for example `scaleDownDelaySeconds` without traffic routing, `setCanaryScale` without traffic routing, same name for both Services | Read the condition message; it quotes the rule |
| 90% of traffic on very few pods | A `setCanaryScale` with explicit `replicas` or `weight` still in effect | Insert `setCanaryScale: {matchTrafficWeight: true}` |
| `promote` skipped the analysis | No pause was in effect, so promote advanced the step index | Use promote only at pauses; restrict who may patch Rollout status |
| Rollout `Degraded`, reason `RolloutAborted`, Argo CD shows the app degraded | Analysis or experiment failed, or `progressDeadlineAbort` | Fix the version and push a new template, or `retry rollout` to try again from step 0 |
| Twice the pods during a traffic-routed update, nodes full | Stable stays at 100% by default | `dynamicStableScale: true`, accepting slower aborts |
| Canary pods stay up after an abort | `abortScaleDownDelaySeconds: 0`, or the stable is not yet fully available | Set a delay; check stable pods |
| `maxSurge: "2"` surges by 1 pod on 10 replicas | String values are percentages | Use an integer |
| Rollout reaches the last step but never becomes stable | Canary has fewer available pods than `spec.replicas`, so `shouldFullPromote` refuses | Check canary pod availability; consider `replicaProgressThreshold` |

## Debugging

- `kubectl argo rollouts get rollout guestbook --watch` shows `Step:` (as current index / number of steps, for example `3/6`), `SetWeight:` and `ActualWeight:`, and a tree of ReplicaSets and pods with `stable` and `canary` markers.
- `kubectl argo rollouts status guestbook --timeout 60s` waits for the Rollout to become healthy or degraded; useful in CI ([[08 - CI Integration and the argocd CLI]]).
- Status fields: `status.currentStepIndex`, `status.currentStepHash`, `status.stableRS`, `status.currentPodHash`, `status.pauseConditions[].reason` (`CanaryPauseStep`, `InconclusiveAnalysisRun`, `InconclusiveExperiment`), `status.controllerPause`, `status.abort`, `status.promoteFull`, `status.canary.weights`, `status.phase` and `status.message`.
- Events (`kubectl describe rollout guestbook`), reasons from `utils/conditions/conditions.go`: `RolloutStepCompleted` ("Rollout step %d/%d completed (%s)"), `ScalingReplicaSet` ("Scaled %s ReplicaSet %s (revision %d) from %d to %d"), `TrafficWeightUpdated`, `RolloutAborted` ("Rollout aborted update to revision %d"), `RolloutCompleted`, `SkipSteps`.
- Controller log lines from `rollout/canary.go`: "Reconciling canary pause step (stepIndex: %d/%d)", "Not finished reconciling stableRS", "Not finished reconciling new ReplicaSet '%s'", "Not finished reconciling old ReplicaSets", "Skipping canary/stable ReplicaSet reconciliation: %s", "Found %d available pods, scaling down old RSes (minAvailable: %d, maxScaleDown: %d)", "Detected pause due to inconclusive AnalysisRun".
- Metrics from `controller/metrics/prommetrics.go`: `rollout_info{strategy="canary",phase=...}` (an info metric with labels `namespace`, `name`, `strategy`, `traffic_router`, `phase`), `rollout_info_replicas_available`, `rollout_info_replicas_desired`, `rollout_events_total{reason=...}` and `rollout_reconcile_error`. Alert on `rollout_info{phase="Abort"}` (the metric's phase label comes from the Progressing condition reason and never takes the value `Degraded`; `calculatePhase` in `controller/metrics/rollouts.go`) and on `rollout_events_total{reason="RolloutAborted"}` increasing. [[09 - Operating Rollouts]] covers the controller's metrics in full.

## When to use a canary

| Situation | Use | Why |
|---|---|---|
| Real users should judge a new version gradually | Canary | Exposure grows step by step, with gates in between |
| Pre-release testing on a full-size copy, then an instant switch | Blue-green ([[03 - Blue-Green Deployments]]) | Two full environments, one cut-over |
| Few replicas, need small percentages | Canary with traffic routing ([[05 - Traffic Management and Plugins]]) | Pod counts cannot express 5% of 2 pods |
| Many replicas, no ingress or mesh integration | Basic canary | Pod ratio is close enough at scale |
| The version cannot run beside the old one (schema change, singleton) | Neither; a Deployment with `Recreate`, or a migration plan | Canary assumes both versions serve at once |
| Ordering whole Applications across clusters | ApplicationSet progressive syncs ([[07 - Progressive Syncs]]) | Canary works inside one Rollout in one cluster |
| Decisions should be made by metrics, not people | Canary plus analysis ([[06 - Analysis and Metric Providers]]) | `analysis` steps and background analysis replace manual pauses |

## Sources

- `argo-rollouts` `rollout/canary.go` at v1.10.2: `rolloutCanary`, `reconcileCanaryStableReplicaSet`, `reconcileCanaryPause`, `scaleDownOldReplicaSetsForCanary`, `completedCurrentCanaryStep`, `syncRolloutStatusCanary`, `reconcileCanaryReplicaSets`
- `argo-rollouts` `utils/replicaset/canary.go` at v1.10.2: `CalculateReplicaCountsForBasicCanary`, `approximateWeightedCanaryStableReplicaCounts`, `CalculateReplicaCountsForTrafficRoutedCanary`, `trafficWeightToReplicas`, `AtDesiredReplicaCountsForCanary`, `ReplicaProgressThresholdMet`, `GetCurrentSetWeight`, `GetDesiredCanaryWeight`, `UseSetCanaryScale`, `CheckMinPodsPerReplicaSet`, `SyncReplicaSetEphemeralPodMetadata`
- `argo-rollouts` `utils/replicaset/canary_test.go` at v1.10.2: `TestApproximateWeightedNewStableReplicaCounts`
- `argo-rollouts` `utils/replicaset/replicaset.go` at v1.10.2: `resolveFenceposts`, `MaxSurge`, `MaxUnavailable`, `PodTemplateOrStepsChanged`, `checkStepHashChange`
- `argo-rollouts` `utils/defaults/defaults.go` at v1.10.2: `DefaultMaxSurge`, `DefaultMaxUnavailable`, `DefaultScaleDownDelaySeconds`, `DefaultAbortScaleDownDelaySeconds`, `DefaultProgressDeadlineSeconds`, `GetScaleDownDelaySecondsOrDefault`, `GetAbortScaleDownDelaySecondsOrDefault`
- `argo-rollouts` `rollout/sync.go` at v1.10.2: `shouldFullPromote`, `promoteStable`, `resetRolloutStatus`, `isRollbackWithinWindow`, `evaluateProgressDeadlineAbort`, `isIndefiniteStep`
- `argo-rollouts` `rollout/replicaset.go` at v1.10.2: `reconcileNewReplicaSet`, `shouldDelayScaleDownOnAbort`, `scaleDownDelayHelper`
- `argo-rollouts` `rollout/bluegreen.go` at v1.10.2: `GetScaleDownRevisionLimit`
- `argo-rollouts` `rollout/service.go` at v1.10.2: `reconcileStableAndCanaryService`, `ensureSVCTargets`
- `argo-rollouts` `rollout/analysis.go` at v1.10.2: `reconcileStepBasedAnalysisRun`, background analysis abort
- `argo-rollouts` `rollout/pause.go` at v1.10.2: `CompletedCanaryPauseStep`, `CalculatePauseConditions`, `CalculateAbortStatus`
- `argo-rollouts` `rollout/context.go` at v1.10.2: `haltProgress`
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/types.go` at v1.10.2: `CanaryStrategy`, `CanaryStep`, `SetCanaryScale`, `RolloutPause.DurationSeconds`, `ReplicaProgressThreshold`, `PauseReason` constants
- `argo-rollouts` `pkg/apis/rollouts/validation/validation.go` at v1.10.2: `ValidateRolloutStrategyCanary`, `requireCanaryStableServices`, message constants
- `argo-rollouts` `pkg/kubectl-argo-rollouts/cmd/promote/promote.go`, `abort/abort.go`, `retry/retry.go`, `pause/pause.go` at v1.10.2
- `argo-rollouts` `utils/rollout/rolloututil.go` at v1.10.2: `CalculateRolloutPhase`, `IsDynamicallyRollingBackToStable`
- `argo-rollouts` `utils/conditions/conditions.go` and `controller/metrics/prommetrics.go` at v1.10.2
- `argo-rollouts` `docs/features/canary/index.md`, `docs/features/canary/plugins.md`, `docs/features/ephemeral-metadata.md` at v1.10.2
- Kubernetes apimachinery v0.34.5 `pkg/util/intstr/intstr.go`: `GetValueFromIntOrPercent`, `getIntOrPercentValue` (https://raw.githubusercontent.com/kubernetes/apimachinery/v0.34.5/pkg/util/intstr/intstr.go, read 2026-11-30)

## Key takeaways

- A canary Rollout has a stable and a canary ReplicaSet and walks `steps` one index at a time; `completedCurrentCanaryStep` is the single rule for advancing.
- The basic canary expresses weight as pod counts, chosen as the closest achievable ratio with ties rounded up, inside `maxSurge` (25%, rounded up) and `maxUnavailable` (25%, rounded down). Small weights on few replicas are impossible.
- With traffic routing, the stable stays at full size by default, the canary is `ceil(replicas × weight / 100)`, and `dynamicStableScale`, `setCanaryScale` and `minPodsPerReplicaSet` change the sizing.
- Pause, promote, abort and retry are small patches to `spec.paused` and `status`. `promote` with no pause in effect skips the current step, including an analysis.
- Failed analysis, failed experiments, failed step plugins and `progressDeadlineAbort` abort the rollout; inconclusive analysis only pauses it.
- A revert to the stable template skips all steps; a new template or edited steps restart from step 0.
- Validation happens in the controller and surfaces as `InvalidSpec`, not as an API rejection.

## Common misconceptions

- **"`setWeight: 10` sends exactly 10% of traffic."** Only with traffic routing. A basic canary sends whatever share of pods it managed to create, which can be very different.
- **"A canary halves my pod count compared to blue-green."** With traffic routing the stable stays fully scaled unless you enable `dynamicStableScale`; the peak is close to double, as in blue-green.
- **"Abort rolls Git back."** Abort returns the cluster to the stable version and leaves `spec.template` as it is. Git still says the new version until someone changes it.
- **"`maxSurge` limits a traffic-routed canary."** It does not size the stable or canary with traffic routing; use `dynamicStableScale` and `setCanaryScale`.
- **"An inconclusive analysis fails the rollout."** It pauses with `InconclusiveAnalysisRun` and waits for a human.
- **"`kubectl apply` would reject an invalid canary."** The CRD schema accepts it; the controller then marks it `InvalidSpec`.

## Self-check questions

1. A basic canary has `replicas: 3`, default `maxSurge`, and a step `setWeight: 50`. How many canary and stable pods run when the step is finished, and why not 2 and 1?
2. Why can `promote` bypass an analysis step, and what does that imply for RBAC?
3. A traffic-routed canary with `replicas: 10` reaches `setWeight: 20`. How many canary and stable pods exist without and with `dynamicStableScale`?
4. During V1 to V2, Asha pushes V3. What happens to the V2 ReplicaSet and to `currentStepIndex`?
5. Which events lead to an abort, and which only to a pause?
6. Why does `reconcileCanaryStableReplicaSet` use the weights from the previous status rather than the newly computed ones?

> [!success]- Answers
> 1. 2 canary and 2 stable. 50% of 3 is 1.5, a tie, so the candidates are 2 of 3 (66.7%) and, because default `maxSurge` resolves to 1, 2 of 4 (50%) or 1 of 4 (25%). The closest to 50% is 2 of 4. The unit test row `replicas: 3, weight: 50, maxSurge: 1` expects exactly that.
> 2. With no pause condition, `promote` sets `currentStepIndex` to the next step. The analysis run then belongs to a previous step, and `reconcileStepBasedAnalysisRun` cancels it. Anyone allowed to patch the Rollout (status) can therefore skip quality gates, so that permission should be as narrow as the permission to deploy.
> 3. Canary `ceil(10 × 20 / 100) = 2`. Without `dynamicStableScale` the stable stays at 10 (12 pods). With it, the stable is the higher of `ceil(10 × 80 / 100) = 8` and the count for the stable weight the router currently reports, so 8 once traffic has shifted.
> 4. A new canary ReplicaSet for V3 is created, the step hash or template change resets the status, and `currentStepIndex` goes to 0. V2 becomes an "other" ReplicaSet and is scaled down: with traffic routing the controller logs "scaling down intermediate RS"; with a basic canary all other ReplicaSets are scaled down because their pods would receive traffic.
> 5. Abort: failed or errored step analysis, failed or errored background analysis, failed experiment, failed step plugin, `progressDeadlineAbort` with an exceeded deadline, and a manual abort. Pause: an inconclusive analysis (`InconclusiveAnalysisRun`) or inconclusive experiment, a `pause` step and `spec.paused`.
> 6. At the end of the steps, the new status sets the stable weight to 100 as the Service switches. Using that value would scale the old stable back up for one pass before it is scaled down. Using the previous status makes stable scaling lag one reconcile behind the weight change, which avoids the flap.

## Exercises

1. Read `approximateWeightedCanaryStableReplicaCounts` and predict the split for `replicas: 4` with weights 10, 25, 33 and 50, first with `maxSurge: 0` and then with `maxSurge: 1`. Check your answers against the reasoning, not a cluster.
2. Rewrite the example as a traffic-routed canary for a router of your choice, using `dynamicStableScale` and `minPodsPerReplicaSet: 2`. List which fields from the basic version become irrelevant and which validation rules you now have to satisfy.
3. Design an RBAC split for the `guestbook` namespace where developers may `pause` and `abort` but not `promote`. Which verbs on which subresources does each command need, given the patches in `pkg/kubectl-argo-rollouts/cmd/`?
4. Write an alert rule set from `rollout_info` and `rollout_events_total` that pages on aborted rollouts and warns on rollouts paused for more than an hour. Which label tells you a pause is a canary pause step rather than a manual pause, and where would you have to look instead?

## What changed in your mental model?

Before: a canary is "send 10% of traffic to the new version, then more". After: a canary is a step machine over two ReplicaSets, and what "10%" means depends on whether a router exists. Without one, it is a ratio of pods bounded by surge and availability; with one, it is a router weight with its own pod sizing rules. Humans and metrics influence it only through a few status fields, and the controller's single "is this step done" function decides everything else.

## Can you explain this to a teammate?

A teammate set `setWeight: 5` on a three-replica service and is surprised the canary takes a third of requests. Explain in two minutes why, what the controller computed, and the two ways to get a real 5%.

## Red-team this design

> The platform team standardises on basic canaries for every service, most with 2 replicas, with steps `setWeight: 5`, `pause: {duration: 5m}`, `setWeight: 50`, `pause: {duration: 5m}`. `maxSurge: "1"` and `maxUnavailable: "0"` are set as strings in a shared Helm chart. All developers have `patch` on `rollouts` and `rollouts/status` so they can promote. There is no analysis; on-call watches dashboards during the pauses. `progressDeadlineAbort` is off.

What can go wrong?

> [!success]- Discussion
> - **5% on 2 replicas is not 5%.** With surge allowed the first step runs 1 canary next to 2 stable pods, a third of traffic. The "small" exposure is large.
> - **String surge values.** `"1"` is 1% (rounded up to 1 pod) and `"0"` is 0%, so the behaviour happens to work at 2 replicas but changes meaning when a service scales up; a team copying `"25"` expecting pods gets percent.
> - **Timed pauses with nobody watching.** Ten minutes of dashboards at 3 a.m. is no gate. Add analysis steps or background analysis so failure aborts automatically.
> - **Everyone can promote and abort.** Patching `rollouts/status` lets any developer skip any step for any service. Separate the roles.
> - **No progress deadline abort.** A canary whose pods never become ready sits at step 0 forever, and with a basic canary its unavailable pods are not serving, but the update never resolves and the next push stacks on top.
> - **Basic canary across the board.** For services with real traffic, a router gives precise weights, header-based testing and instant aborts. Reserve the basic canary for many-replica services without a router.

## Common interview and system-design question

*"Design a canary release process for a service on Kubernetes."* A strong answer separates the mechanism that splits traffic (pod ratio, ingress weights, mesh weights) from the mechanism that decides (manual gates, metric analysis), and explains the trade-offs: pod-ratio canaries are coarse and couple capacity to exposure; router-based canaries are precise but keep the stable fully scaled unless told otherwise. It defines steps with automated analysis, automatic abort on failure, a progress deadline, and who may promote. It mentions what abort does not do (revert Git), how the system behaves when a new version arrives mid-rollout, and how to observe it (step index, pause reasons, abort events, metrics). Strong candidates mention version skew: both versions serve at once, so APIs and schemas must be compatible.

## What to build next

Read [[05 - Traffic Management and Plugins]] to see what the controller does with a weight once a router is involved, then [[06 - Analysis and Metric Providers]] to replace the manual pause in the example with an automated gate.

**Next:** [[05 - Traffic Management and Plugins]]
