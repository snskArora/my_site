#argocd #rollouts #progressive-delivery

# Blue-green deployments

> [!abstract] What you will learn
> - How the Argo Rollouts blue-green strategy works: an active Service for production, a preview Service for the new version, and one selector switch at promotion.
> - Every `blueGreen` field with its real default from the source, including the ones the documentation gets wrong.
> - How promotion is decided: manual promotion, `autoPromotionSeconds`, pre-promotion analysis, `previewReplicaCount`, and what `kubectl argo rollouts promote` actually patches.
> - What happens after the switch: post-promotion analysis, `scaleDownDelaySeconds`, the `scale-down-deadline` annotation, and how many old stacks stay up.
> - How abort, retry, fast rollback and rollback windows work, and what Argo CD shows during each.
> - The exact order of work in `rolloutBlueGreen` at v1.10.2, and how to debug a blue-green update that will not switch.

## The problem

Asha's `guestbook` team wants three things from releases. QA must be able to click through the new version at full size before any customer sees it. The switch to the new version must be instant, not a gradual mix of versions, because the front end and back end of a release must not be mixed. And if the new version misbehaves after the switch, going back must take seconds, not a Git revert and a redeploy.

A canary does not fit: it mixes versions on purpose. A plain Deployment does not fit: it has no preview and no instant switch. Blue-green does: run the new version beside the old one, test it, switch all production traffic in one move, keep the old version warm for a while in case you need to switch back.

## How blue-green works in Argo Rollouts

Two Kubernetes Services sit in front of the Rollout's pods. The controller never changes their ports or names, only their selectors: it adds the label `rollouts-pod-template-hash` with the hash of one ReplicaSet, so each Service sends traffic to exactly one revision ([[02 - Rollouts Architecture and the Rollout Resource]]).

- The **active Service** (`activeService`, required) carries production traffic. It points at the stable revision until promotion, then at the new one.
- The **preview Service** (`previewService`, optional) always points at the newest revision, so testers, CI and analysis can reach it without affecting production. In a steady state both Services point at the same revision.

```mermaid
flowchart LR
    subgraph Before["Before promotion"]
        direction TB
        UA["Users"] --> A1["guestbook-active<br/>hash 5f8d7b6c4"]
        QA["QA, CI, analysis"] --> P1["guestbook-preview<br/>hash 6d4b8c9f7"]
        A1 --> R1["ReplicaSet rev 6<br/>stable, 4 pods"]
        P1 --> R2["ReplicaSet rev 7<br/>new, 4 pods"]
    end
    subgraph After["After promotion"]
        direction TB
        UB["Users"] --> A2["guestbook-active<br/>hash 6d4b8c9f7"]
        QB["QA, CI, analysis"] --> P2["guestbook-preview<br/>hash 6d4b8c9f7"]
        A2 --> R4["ReplicaSet rev 7<br/>stable, 4 pods"]
        P2 --> R4
        R3["ReplicaSet rev 6<br/>scale-down-deadline in 30s"]
    end
```

### The sequence of an update

The documentation lists the sequence in `docs/features/bluegreen.md`; this is the same sequence, checked against `rolloutBlueGreen` in `rollout/bluegreen.go`.

```mermaid
sequenceDiagram
    participant U as Git or user
    participant C as Rollouts controller
    participant N as New ReplicaSet (rev 7)
    participant P as preview Service
    participant A as active Service
    participant S as Stable ReplicaSet (rev 6)
    U->>C: pod template changes
    C->>N: create at 0 replicas
    C->>P: selector to rev 7 hash
    C->>N: scale to replicas (or previewReplicaCount)
    N-->>C: all pods available
    C->>C: pre-promotion analysis, if configured
    C->>C: pause (BlueGreenPause) if autoPromotionEnabled false or autoPromotionSeconds set
    U->>C: promote, or autoPromotionSeconds elapse
    C->>N: scale to replicas if previewReplicaCount was used
    C->>A: selector to rev 7 hash
    C->>C: post-promotion analysis, if configured
    C->>C: mark rev 7 stable (status.stableRS)
    C->>S: annotate scale-down-deadline, scale to 0 after scaleDownDelaySeconds
```

Three gates guard the switch of the active Service. `reconcileActiveService` in `rollout/service.go` moves the selector only when all hold:

1. The new ReplicaSet is **saturated**: its `spec.replicas`, its `desired-replicas` annotation and its available pods all equal the Rollout's `spec.replicas` (`IsSaturated` in `utils/annotations/annotations.go`). A preview held at `previewReplicaCount` is therefore never switched to; it is scaled up first.
2. The **pause is complete**: no pause was needed, a human resumed, or `autoPromotionSeconds` elapsed (`CompletedBlueGreenPause` in `rollout/pause.go`).
3. **Pre-promotion analysis succeeded**, if configured (`completedPrePromotionAnalysis`).

The first gate is also why blue-green needs room for two full stacks: until the switch, the old stack serves production at full size and the new stack must reach full size too.

## The blueGreen fields

Defaults come from `utils/defaults/defaults.go` and the `BlueGreenStrategy` type in `pkg/apis/rollouts/v1alpha1/types.go` at v1.10.2.

| Field | Meaning | Default |
|---|---|---|
| `activeService` | Service whose selector the controller moves at promotion | none; required in practice (see below) |
| `previewService` | Service that always selects the newest revision | none (no preview Service) |
| `autoPromotionEnabled` | `false` pauses before the switch until promoted | `true` (`DefaultAutoPromotionEnabled`) |
| `autoPromotionSeconds` | With auto-promotion on, pause this long after the preview is ready, then promote | 0: no pause |
| `previewReplicaCount` | Run the new version at this size while previewing; scale to `replicas` only after promotion is decided | unset: full size |
| `prePromotionAnalysis` | AnalysisRun that must succeed before the switch | none |
| `postPromotionAnalysis` | AnalysisRun after the switch; failure switches traffic back | none |
| `scaleDownDelaySeconds` | Keep the previous stack up this long after it stops being active | 30 (`DefaultScaleDownDelaySeconds`) |
| `scaleDownDelayRevisionLimit` | How many old stacks may wait for their delay at once; extras go to zero now | unlimited (`math.MaxInt32` in `GetScaleDownRevisionLimit`) |
| `abortScaleDownDelaySeconds` | After an abort, keep the new stack up this long; `0` means keep it indefinitely | 30 (`DefaultAbortScaleDownDelaySeconds`) |
| `activeMetadata`, `previewMetadata` | Labels and annotations added to pods only while they are active or preview | none |
| `antiAffinity` | Inject pod anti-affinity so new pods avoid nodes running the previous version | none |
| `maxUnavailable` | Pods restarted at once by `restartAt` (it does not affect updates) | see the warning below |

Validation in `ValidateRolloutStrategyBlueGreen` (`pkg/apis/rollouts/validation/validation.go`) rejects `activeService` equal to `previewService` with "This rollout uses the same service for the active and preview services, but two different services are required." Because the comparison is on strings, leaving *both* empty produces that same message, which is a confusing way to learn that `activeService` is missing. It also rejects a `scaleDownDelayRevisionLimit` larger than `revisionHistoryLimit` ("This rollout's revision history limit can not be smaller than the rollout's scale down limit") and anti-affinity with both rules or a weight outside 1 to 100.

`ValidateService` then checks each Service: every selector label except `rollouts-pod-template-hash` must also be a label of the pod template ("Service %q has unmatch label %q in rollout"), and the Service must not be managed by another Rollout.

> [!warning] Two places where the documentation and the code disagree
> - **`maxUnavailable` default.** `docs/features/bluegreen.md` says "Defaults to 0" and describes it as unavailability "during the update". In the code it is used only by restarts (`MaxUnavailable` in `utils/replicaset/replicaset.go`, called from `rollout/restart.go`), and the type comment says "Defaults to 25% of total replicas". When unset, `GetMaxUnavailableOrDefault` returns the string `"25"`, which `intstr.GetValueFromIntOrPercent` (Kubernetes apimachinery v0.34.5, the version in `go.mod`) parses as 25% and rounds down. With 4 replicas a restart evicts 1 pod at a time; with 3 or fewer, the result is 0 and the restarter still goes one pod at a time. The code wins.
> - **`autoPromotionSeconds` with pre-promotion analysis.** `docs/features/analysis.md` says that if `autoPromotionSeconds` passes, "the Rollout marks the AnalysisRun successful and switches the traffic". In `reconcileBlueGreenPause` the controller does not even add the pause, and so does not start the countdown, until `completedPrePromotionAnalysis()` is true ("not ready for pause: prePromotionAnalysis incomplete"), and `reconcileActiveService` requires both gates. The countdown starts after the analysis succeeds; a running analysis is never cut short by it. The sequence in `bluegreen.md` (analysis first, then pause) matches the code.

## Deciding when to promote

`needsBlueGreenControllerPause` decides whether the controller pauses at all: only if `autoPromotionEnabled` is `false` or `autoPromotionSeconds` is above zero. The combinations:

| `autoPromotionEnabled` | `autoPromotionSeconds` | Behaviour once the preview is ready and pre-promotion analysis passed |
|---|---|---|
| unset or `true` | 0 or unset | Switch immediately; no pause |
| unset or `true` | N > 0 | Pause with reason `BlueGreenPause`, switch N seconds after the pause started, or earlier if promoted |
| `false` | anything | Pause with reason `BlueGreenPause` until promoted; `autoPromotionSeconds` is ignored |

How promotion is recorded matters when you automate it. `CompletedBlueGreenPause` treats "the controller paused (`status.controllerPause: true`) and the `BlueGreenPause` condition is gone" as "a human resumed". Promotion therefore means "remove the pause condition".

- `kubectl argo rollouts promote guestbook` sends `{"status":{"pauseConditions":null}}` to the status subresource when pause conditions exist, and `{"spec":{"paused":false}}` if `spec.paused` was set (`getPatches` in `pkg/kubectl-argo-rollouts/cmd/promote/promote.go`). It prints "rollout 'guestbook' promoted".
- If there are *no* pause conditions and the Rollout is not manually paused (for example while pre-promotion analysis is still running), a blue-green `promote` sends no patch at all, yet still prints "promoted". Use `promote --full` to skip analysis.
- `kubectl argo rollouts promote guestbook --full` sends `{"status":{"promoteFull":true}}`. The controller then treats the update as fast-tracked: it cancels analysis, removes pauses, ignores `previewReplicaCount`, and switches as soon as the new stack is saturated (`isBlueGreenFastTracked`, `NewRSNewReplicas`, `shouldFullPromote` "Full promotion requested"). The flags `--skip-current-step` and `--skip-all-steps` are refused for blue-green: "Cannot skip steps of a bluegreen rollout. Run without a flags".
- In Argo CD the same two operations are the `resume` and `promote-full` resource actions ([[10 - Resource Actions]]). `resume` is offered only while the Rollout is paused.

### Pre-promotion analysis

`prePromotionAnalysis` names AnalysisTemplates and arguments; [[06 - Analysis and Metric Providers]] covers templates and providers. For blue-green, what matters is when the run happens and what its result does.

- **When it starts.** `reconcilePrePromotionAnalysisRun` creates the run, labelled with the new ReplicaSet's hash, once the new stack is saturated, or, with `previewReplicaCount`, once exactly that many preview pods are available (`skipPrePromotionAnalysisRun`). It is skipped on the initial deploy, when the active Service already points at the new revision, and when the new revision is already stable.
- **What the result does** (`setPauseOrAbortForBlueGreen` in `rollout/analysis.go`): `Successful` opens the gate; `Inconclusive` adds the pause condition `InconclusiveAnalysisRun`, which a human resolves by promoting; `Failed` or `Error` aborts the update with the message "Blue/green pre-promotion analysis phase error/failed".
- **What it tests.** The preview Service, at full size or at `previewReplicaCount`. A smoke test or synthetic traffic is the typical input, since no real users reach the preview.

### Testing at reduced size with previewReplicaCount

`previewReplicaCount` saves capacity during testing. `NewRSNewReplicas` in `utils/replicaset/replicaset.go` sizes the new ReplicaSet at `previewReplicaCount` until the pause is complete and pre-promotion analysis has passed and the preview pods are available. At that point `calculateScaleUpPreviewCheckPoint` in `rollout/bluegreen.go` sets `status.blueGreen.scaleUpPreviewCheckPoint: true`, a one-way trip-wire. The new ReplicaSet is then scaled to `spec.replicas`, and only when it is saturated does the active Service switch. The trip-wire resets on the next template change or after promotion.

Two consequences: promotion takes longer (the scale-up happens after the decision, so pods must start and pass readiness before the switch), and pre-promotion analysis has measured a smaller stack than the one that will take production load.

### Post-promotion analysis

`postPromotionAnalysis` runs after the active Service has switched (`skipPostPromotionAnalysisRun` requires `activeSelector` to equal the new hash), and, if the controller is verifying AWS target groups, after that verification (`areTargetsVerified`). Until it succeeds, `shouldFullPromote` does not mark the new revision stable, and the phase reads `Progressing`, "waiting for analysis to complete".

The previous revision is still the *stable* ReplicaSet during that time, and `reconcileBlueGreenStableReplicaSet` keeps the stable ReplicaSet at `spec.replicas` on every reconcile. So the old stack stays fully scaled for the whole of post-promotion analysis, and its scale-down delay starts only after the new revision is marked stable. If the analysis fails or errors, the update aborts and `reconcileActiveService` points the active Service back at `status.stableRS`: users are back on the old version in one selector change.

> [!question] Verify against current documentation
> `docs/features/bluegreen.md` says that with `scaleDownDelaySeconds` set "the controller will cancel any AnalysisRuns at time of `scaleDownDelay` to scale down the ReplicaSet", and that without it the old ReplicaSet is scaled down "only after the AnalysisRun completes (with a minimum of 30 seconds)". Reading `scaleDownOldReplicaSetsForBlueGreen`, `reconcileBlueGreenStableReplicaSet` and `shouldFullPromote` at v1.10.2, the previous stable stack is never scaled down before post-promotion analysis succeeds, and no code path was found that cancels the post-promotion run because a scale-down delay expired. Older non-stable stacks are held only when `scaleDownDelaySeconds` is unset ("Cannot scale down old ReplicaSets while Analysis is running and no ScaleDownDelaySeconds"). Treat the documented behaviour as unconfirmed for v1.10.2.

## After the switch: scaling down the old stack

When the active Service moves, nodes do not all update their forwarding rules at the same instant. The documentation explains: "there is a propagation delay before all the nodes update their IP tables to send traffic to the new pods instead of the old", and `scaleDownDelaySeconds` exists "to give nodes enough time to broadcast the IP table changes". The type comment recommends at least 30 seconds.

The mechanics, from `scaleDownOldReplicaSetsForBlueGreen` and `scaleDownDelayHelper` in `rollout/bluegreen.go` and `rollout/replicaset.go`:

1. Once a ReplicaSet is neither new nor stable (an "other" ReplicaSet) and still has pods, the controller adds the annotation `scale-down-deadline` with the current time plus `scaleDownDelaySeconds`, in RFC 3339 format ("Set 'scale-down-deadline' annotation on ..."), and requeues the Rollout for that moment.
2. Until the deadline, the ReplicaSet is kept at `spec.replicas`, so it can take traffic back instantly.
3. After the deadline, it is scaled to zero. It stays in the revision history (up to `revisionHistoryLimit`) for later rollbacks, at zero pods.
4. ReplicaSets are processed newest first. Only the newest `scaleDownDelayRevisionLimit` ones keep their delay; older ones are scaled down immediately ("At ScaleDownDelayRevisionLimit (%d) and scaling down the rest").
5. A ReplicaSet still referenced by `status.stableRS`, `status.currentPodHash`, either blue-green selector in status, or the live selector of either Service is never scaled down (`isReplicaSetReferenced`).
6. While the Rollout is paused with an inconclusive analysis, no old ReplicaSet is scaled down at all.

Setting `scaleDownDelaySeconds: 0` removes the delay entirely (`addScaleDownDelay` deletes any existing annotation). Do that only if your network data path updates instantly, which is rare.

> [!danger] AWS ALB in front of blue-green
> The documentation warns that "ALB Ingress with Rollouts blue-green strategy is not supported without a chance of downtime", because the AWS Load Balancer Controller "removes all current pods from the target group before registering pods from the desired ReplicaSet". The controller's optional target-group verification (`--aws-verify-target-group`, `awsVerifyTargetGroups` in `rollout/service.go`) delays marking the new revision stable until the target group lists the new endpoints, but it cannot make the registration atomic.

## When things go wrong: abort, retry and rollback

### Abort

An abort happens when pre- or post-promotion analysis fails or errors, when `progressDeadlineAbort: true` and the update makes no progress for `progressDeadlineSeconds`, or when someone sets `status.abort: true` (`kubectl argo rollouts abort guestbook`, or Argo CD's `abort` action). Then:

- `reconcileActiveService` points the active Service at `status.stableRS`. Before promotion it was already there; after promotion this is the rollback.
- Analysis runs are cancelled (`reconcileAnalysisRuns`), and pauses are skipped (`reconcileBlueGreenPause` returns early on abort).
- The `Progressing` condition becomes `False` with reason `RolloutAborted` and the message "Rollout aborted update to revision N", plus the analysis message if there is one. The phase is `Degraded`. Argo CD shows the Rollout, and the Application, `Degraded`.
- The new ReplicaSet is scaled down after `abortScaleDownDelaySeconds` (default 30). `shouldDelayScaleDownOnAbort` and `reconcileNewReplicaSet` add a `scale-down-deadline` to it once the stable ReplicaSet has all its pods available, then scale it to zero when the deadline passes. With `abortScaleDownDelaySeconds: 0` it stays up indefinitely, which is useful for debugging the failed version through the preview Service (which keeps pointing at it).

The abort is sticky: the Rollout stays aborted, on the old version, while its spec still names the new one. Two ways out:

- **Retry** the same version: `kubectl argo rollouts retry rollout guestbook` sends `{"status":{"abort":false}}`; the condition becomes `RolloutRetry` and the update starts again, with new analysis runs.
- **Change the template** (a fixed version, or a revert): a new pod template resets the status (`resetRolloutStatus` clears abort, pauses and analysis state) and starts a fresh update.

Under Argo CD, the Application stays `Synced` (the spec in Git equals the live spec) and `Degraded` until one of these happens ([[01 - Why Progressive Delivery]] explains why nothing writes to Git).

### Fast rollback

If you move the template back to a revision whose ReplicaSet is still scaled up inside its scale-down delay, the controller does a **fast rollback**. The FAQ describes it: the controller "immediately switches the active service's selector back to the old ReplicaSet's rollout-pod-template-hash and removes the scaled down annotation from that ReplicaSet", without "any of the normal operations". In code, `newRolloutContext` records `newRSWithinDelay` before the annotation is removed; `isFastRollback` in `rollout/sync.go` returns true for a blue-green rollback within the delay; `isBlueGreenFastTracked` then skips the pause, `reconcileAnalysisRuns` skips analysis, and `shouldFullPromote` returns "Fast rollback".

After the delay has passed and the old ReplicaSet is at zero, going back to it is an ordinary update: scale up, preview, analysis, pause.

### Rollback windows

`spec.rollbackWindow.revisions` extends fast-tracking to recent revisions that have already been scaled down (`docs/features/rollback.md`; available since v1.4). `isRollbackWithinWindow` counts the ReplicaSets created *between* the target and the current stable one, ignoring Experiment ReplicaSets, and fast-tracks the rollback if that count is below `revisions`. With history 1 to 5 and 5 stable, `revisions: 3` fast-tracks a return to 4 (zero in between), 3 (one) or 2 (two), but not to 1. The documentation's example names 4 and 3. A fast-tracked rollback still scales the target up and waits for it to be saturated before switching, because the saturation gate in `reconcileActiveService` always applies.

### A new version during preview

The best-practices page describes the case: 1.3 is stable, 1.4 is in preview, someone deploys 1.5. Argo Rollouts keeps 1.3 as stable and makes 1.5 the preview, "under the assumption that something was really wrong with 1.4 and 1.5 is the hotfix". In code, the preview Service switches to the 1.5 ReplicaSet right after it is created (`reconcilePreviewService` runs immediately after the new ReplicaSet is found), and 1.4 becomes an "other" ReplicaSet that gets a scale-down deadline. The active Service never left 1.3.

## Other blue-green features

**Ephemeral metadata.** `previewMetadata` labels and annotations are added to the new ReplicaSet's pod template at creation; on promotion, `activeMetadata` replaces them and the controller updates the running pods' labels in place, without restarting them (`reconcileEphemeralMetadata` in `rollout/ephemeralmetadata.go`; `docs/features/ephemeral-metadata.md`). Read a `role` label through the Downward API (the Kubernetes mechanism that exposes a pod's own labels as a file), and preview workers can stay away from the production queue. The docs warn that tools must notice label changes "after the Pod has already started".

**Anti-affinity.** With `antiAffinity`, `GenerateReplicaSetAffinity` in `utils/replicaset/replicaset.go` adds a pod anti-affinity term against the stable revision's pods to the new ReplicaSet, only while an update is in progress. `docs/features/anti-affinity/anti-affinity.md` explains the motive (avoid the cluster autoscaler removing a node full of new pods after the old stack scales down) and the cost: "deployments can take longer because new nodes are more likely to be created". That page's YAML spells the strategy key `bluegreen`; the field is `blueGreen`.

**HPA.** An HPA targets the Rollout; for blue-green it sees only the active ReplicaSet's pods through the scale subresource ([[02 - Rollouts Architecture and the Rollout Resource]]). When it changes `spec.replicas`, both stacks follow, except that a preview held at `previewReplicaCount` stays at that size, as `docs/features/hpa-support.md` describes.

**Restarts.** `kubectl argo rollouts restart guestbook` sets `spec.restartAt`; pods older than that time are evicted (respecting PodDisruptionBudgets), up to `maxUnavailable` at a time, stable ReplicaSet first (`docs/features/restart.md`, `rollout/restart.go`). It does not create a revision and does not touch Services.

## Example

The full set of objects for `guestbook` with a manual promotion gate, a Job-based smoke test against the preview Service before promotion, a 2-minute scale-down delay, and preview labels. An Ingress exposes the preview Service on its own host for QA, the pattern described in `docs/best-practices.md`.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: guestbook-active
  namespace: guestbook
spec:
  selector:
    app: guestbook
  ports:
    - name: http
      port: 80
      targetPort: http
---
apiVersion: v1
kind: Service
metadata:
  name: guestbook-preview
  namespace: guestbook
spec:
  selector:
    app: guestbook
  ports:
    - name: http
      port: 80
      targetPort: http
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: guestbook
  namespace: guestbook
spec:
  rules:
    - host: guestbook.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: guestbook-active
                port:
                  name: http
    - host: guestbook-preview.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: guestbook-preview
                port:
                  name: http
```

The Services select only `app: guestbook`, which every pod of every revision carries; the controller adds the `rollouts-pod-template-hash` selector itself. Do not put the hash in Git.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: guestbook-smoke
  namespace: guestbook
spec:
  args:
    - name: base-url
  metrics:
    - name: smoke
      provider:
        job:
          spec:
            backoffLimit: 0
            template:
              spec:
                restartPolicy: Never
                containers:
                  - name: smoke
                    image: registry.example.com/guestbook-smoke:1.4.0
                    args:
                      - --base-url={{args.base-url}}
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 4
  revisionHistoryLimit: 5
  rollbackWindow:
    revisions: 2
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
          image: registry.example.com/guestbook:2.1.0
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /healthz
              port: http
  strategy:
    blueGreen:
      activeService: guestbook-active
      previewService: guestbook-preview
      autoPromotionEnabled: false
      prePromotionAnalysis:
        templates:
          - templateName: guestbook-smoke
        args:
          - name: base-url
            value: http://guestbook-preview.guestbook.svc.cluster.local
      scaleDownDelaySeconds: 120
      scaleDownDelayRevisionLimit: 1
      abortScaleDownDelaySeconds: 600
      previewMetadata:
        labels:
          role: preview
      activeMetadata:
        labels:
          role: active
```

What happens when Asha changes the image to `2.1.0` in Git and Argo CD syncs:

1. The controller creates `guestbook-<hash>` at 0 replicas and points `guestbook-preview` at it. QA can reach it at `guestbook-preview.example.com` as soon as pods are ready.
2. It scales the new ReplicaSet to 4. When all 4 are available, it creates the pre-promotion AnalysisRun, which runs the smoke-test Job against the preview Service.
3. If the Job succeeds, the Rollout pauses with `BlueGreenPause`; Argo CD shows `Suspended`. If it fails, the update aborts, users never saw 2.1.0, and the failed pods stay up for 10 minutes for inspection.
4. QA signs off; Ravi runs `kubectl argo rollouts promote guestbook -n guestbook` (or the `resume` action in Argo CD). The active Service switches; the new revision becomes stable at once, since there is no post-promotion analysis.
5. The previous revision keeps its 4 pods for 120 seconds, then scales to zero. With `scaleDownDelayRevisionLimit: 1`, only one previous stack is ever kept warm.
6. If users report a problem within those 120 seconds, reverting the image in Git is a fast rollback. After that, the `rollbackWindow` still skips analysis and the pause for the previous two revisions, but the old pods must start again first.

> [!info] Built from
> `docs/features/bluegreen.md`, `docs/features/analysis.md` (BlueGreen pre-promotion analysis), `docs/features/ephemeral-metadata.md`, `docs/features/rollback.md` and `docs/best-practices.md` (Ingress host routes) at v1.10.2; defaults and behaviour from `rollout/bluegreen.go`, `rollout/service.go`, `rollout/pause.go`, `rollout/analysis.go`, `rollout/replicaset.go` and `utils/defaults/defaults.go` at v1.10.2. The Rollout and AnalysisTemplate are validated against the v1.10.2 CRDs; the Services and Ingress are standard Kubernetes objects.

## Under the hood

`reconcile()` in `rollout/context.go` calls `rolloutBlueGreen` (`rollout/bluegreen.go`) when the strategy is blue-green and the change is not a pure scaling event. The function in order:

**1. `getPreviewAndActiveServices`** reads both Services from the informer cache. Validation in `newRolloutContext` already turned a missing Service into an `InvalidSpec` condition, so here they exist.

**2. `getAllReplicaSetsAndSyncRevision`** makes sure the new ReplicaSet carries the next revision number and the Rollout's current `minReadySeconds` and anti-affinity (`syncReplicaSetRevision` in `rollout/sync.go`). The ReplicaSet itself was created, at zero replicas, in `newRolloutContext`.

**3. `reconcilePreviewService`**, "right after the new replicaset is created", calls `switchServiceSelector` to point the preview Service at the new hash. It is skipped while `haltProgress()` returns a reason (`spec.paused`, "user paused", or an `InconclusiveAnalysisRun` pause). `switchServiceSelector` sends a strategic merge patch with the selector and, on first use, the `managed-by-rollouts` annotation, and records a `SwitchService` event: "Switched selector for service '%s' from '%s' to '%s'".

**4. Template change short-circuit.** If `CheckPodSpecChange` sees that the template hash differs from `status.currentPodHash`, the function jumps to `syncRolloutStatusBlueGreen`, which calls `resetRolloutStatus` (clear pauses, abort, analysis status and the preview checkpoint) and records the new hash. Scaling starts on the next reconcile, against a clean status.

**5. `podRestarter.Reconcile`** handles `spec.restartAt` (`rollout/restart.go`).

**6. `reconcileBlueGreenReplicaSets`:**
- `removeScaleDownDeadlines` removes `scale-down-deadline` from the new and stable ReplicaSets (unless the new one is waiting out an abort delay). This is what un-schedules the scale-down during a fast rollback.
- `reconcileBlueGreenStableReplicaSet` scales the stable ReplicaSet to `spec.replicas`. The stable stack is always full size.
- `reconcileNewReplicaSet` scales the new ReplicaSet to `NewRSNewReplicas` (full size, or `previewReplicaCount` before the checkpoint), or handles the abort scale-down delay.
- `reconcileOtherReplicaSets` runs `scaleDownOldReplicaSetsForBlueGreen` on every other ReplicaSet (deadline, delay, revision limit, referenced check).
- `reconcileRevisionHistoryLimit` deletes ReplicaSets beyond `revisionHistoryLimit`.

**7. `reconcileBlueGreenPause`** decides whether to add, keep or remove the `BlueGreenPause` condition. It returns early when aborted, when the new ReplicaSet is not ready (`ReadyForPause`: replicas and available pods equal the target size), or when progress is halted. It removes the pause when the update is fast-tracked, the active Service already selects the new hash, the preview checkpoint has passed, or no controller pause is needed. Otherwise it waits for pre-promotion analysis, then adds the pause (unless `controllerPause` shows a human already resumed), and with `autoPromotionSeconds` requeues the Rollout for the moment the pause expires (`checkEnqueueRolloutDuringWait`).

`isBlueGreenFastTracked` is the switch for skipping the pause:

```go
if c.isFastRollback() {
    c.log.Infof("Fast rollback detected for ReplicaSet '%s' and will skip pause", c.newRS.Name)
    return true
}
if c.rollout.Status.PromoteFull {
    return true
}
if _, ok := activeSvc.Spec.Selector[v1alpha1.DefaultRolloutUniqueLabelKey]; !ok {
    return true
}
```

The third check is the initial deploy: an active Service without a hash selector has never been switched, so there is nothing to protect.

**8. `reconcileActiveService`** applies the three gates and picks the hash:

```go
newPodHash := activeSvc.Spec.Selector[v1alpha1.DefaultRolloutUniqueLabelKey]
if c.isBlueGreenFastTracked(activeSvc) {
    newPodHash = c.newRS.Labels[v1alpha1.DefaultRolloutUniqueLabelKey]
}
if c.pauseContext.CompletedBlueGreenPause() && c.completedPrePromotionAnalysis() {
    newPodHash = c.newRS.Labels[v1alpha1.DefaultRolloutUniqueLabelKey]
}

if c.rollout.Status.Abort {
    newPodHash = c.rollout.Status.StableRS
}
```

Before this block it returns early when progress is halted or when the new ReplicaSet is not ready and saturated ("skipping active service switch: New RS '%s' is not fully saturated"). An abort always wins and points production at the stable hash.

**9. `awsVerifyTargetGroups`** runs only with `--aws-verify-target-group`, right after the switch and before post-promotion analysis; if not all endpoints are registered it requeues after the retry interval (10 seconds, `GetRolloutVerifyRetryInterval` in `utils/defaults/defaults.go`) and holds promotion.

**10. `reconcileAnalysisRuns`** cancels all current runs if the Rollout is fully promoted, aborted, fully promoted by request, fast-rolling back, or on its initial deploy. Otherwise it reconciles the pre- and post-promotion runs and turns their results into pauses or aborts (`setPauseOrAbortForBlueGreen`). It then cancels runs that belong to older revisions and garbage-collects them beyond the history limits.

**11. `reconcileEphemeralMetadata`** applies `previewMetadata` or `activeMetadata` to the new ReplicaSet and its pods.

**12. `syncRolloutStatusBlueGreen`** computes the base status, records both Services' current hashes in `status.blueGreen.previewSelector` and `activeSelector`, and asks `shouldFullPromote` whether the new revision can become stable. For blue-green it returns, in order: "Initial deploy" when there is no stable ReplicaSet or no active selector yet; nothing while the active selector is not on the new hash or target groups are unverified; "Full promotion requested"; "Fast rollback" or "Rollback within window"; nothing while aborted; nothing while post-promotion analysis has not succeeded; otherwise "Completed blue-green update". On a reason, `promoteStable` writes `status.stableRS`, clears pauses and abort, and emits `RolloutCompleted` ("Rollout completed update to revision %d (%s): %s"). Finally it fills `HPAReplicas`, `selector`, `availableReplicas` and `readyReplicas` from the active ReplicaSet and calls `persistRolloutStatus` ([[02 - Rollouts Architecture and the Rollout Resource]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `InvalidSpec` "This rollout uses the same service for the active and preview services" | Same name in both fields, or both empty | Two distinct Services; `activeService` is required |
| `InvalidSpec` "Service %q has unmatch label %q in rollout" | The Service selects a label the pod template lacks | Make Service selectors a subset of the template labels |
| Phase `Progressing`, "active service cutover pending", never switches | New stack not saturated: pods pending (no room for a second full stack, quota), failing readiness, or `previewReplicaCount` scale-up not yet done | Check pods of the new ReplicaSet; budget capacity for two full stacks; look for `ReplicaFailure` |
| `kubectl argo rollouts promote` prints "promoted" but nothing happens | No pause conditions yet: pre-promotion analysis is still running | Wait for the analysis, or `promote --full` to skip it |
| `autoPromotionSeconds` never counts down | Pre-promotion analysis has not succeeded (running, or inconclusive with an `InconclusiveAnalysisRun` pause) | Fix or promote the analysis; the countdown starts after it succeeds |
| Phase `Degraded`, `RolloutAborted: ... Blue/green pre-promotion analysis phase error/failed` | Smoke test or metric failed | Inspect the AnalysisRun; fix and push a new version, or `retry` |
| Users briefly get errors right after promotion | `scaleDownDelaySeconds` shorter than the data-path propagation time, or an AWS ALB re-registering targets | Keep at least 30 seconds; for ALB see the documentation's warning and target-group verification |
| Phase `Progressing`, "waiting for analysis to complete" for a long time | Post-promotion analysis still running; production is already on the new version | Expected until it finishes; the old stack stays up meanwhile |
| Three or four old stacks running after rapid releases | Each previous revision waits out its own scale-down delay; no revision limit | Set `scaleDownDelayRevisionLimit` (it must not exceed `revisionHistoryLimit`) |
| Later sync waves in Argo CD never start | Rollout paused at `BlueGreenPause` shows `Suspended`, which waves treat as still running ([[06 - Sync Phases, Waves and Hooks]]) | Put the Rollout in the last wave, or promote |
| `kubectl argo rollouts status` never returns | It waits for `Healthy` or `Degraded`; `Paused` is neither | Use `--timeout`, or check for `Paused` explicitly |
| Preview workers process production jobs | Preview pods are fully running consumers | Use `previewMetadata` with the Downward API, or keep consumers disabled until active |
| `kubectl argo rollouts undo` or `set image` is reverted after a few minutes | Argo CD self-heal restores the Git template ([[07 - Automated Sync, Self-Heal and Prune]]) | Under GitOps, change Git; use `abort` for an emergency rollback |

## Debugging

- **Where is it?** `kubectl argo rollouts get rollout guestbook -n guestbook` shows `Strategy: BlueGreen`, the status and message, and the ReplicaSets labelled `stable`, `active` and `preview`.
- **What do the Services select?** `kubectl -n guestbook get svc guestbook-active guestbook-preview -o custom-columns=NAME:.metadata.name,HASH:.spec.selector.rollouts-pod-template-hash,ROLLOUT:.metadata.annotations.argo-rollouts\.argoproj\.io/managed-by-rollouts`. Compare with `status.blueGreen.activeSelector`, `status.blueGreen.previewSelector`, `status.currentPodHash` and `status.stableRS`.
- **Why no switch?** Controller log lines for the Rollout (`kubectl -n argo-rollouts logs deploy/argo-rollouts | grep 'rollout=guestbook'`): "skipping active service switch: New RS '...' is not fully saturated", "New RS '...' is not ready to pause", "not ready for pause: prePromotionAnalysis incomplete", "pause incomplete", "skipping pause reconciliation: user paused", "Skipping active service reconciliation: inconclusive analysis".
- **Pause and promotion state.** `kubectl -n guestbook get rollout guestbook -o jsonpath='{.status.pauseConditions}{" controllerPause="}{.status.controllerPause}{" abort="}{.status.abort}{" checkpoint="}{.status.blueGreen.scaleUpPreviewCheckPoint}{"\n"}'`.
- **Analysis.** `kubectl -n guestbook get analysisrun -l rollout-type=PrePromotion` (or `PostPromotion`); the label key and values are `RolloutTypeLabel`, `RolloutTypePrePromotionLabel` and `RolloutTypePostPromotionLabel` in `types.go`. The Rollout records each run's name and phase in `status.blueGreen.prePromotionAnalysisRunStatus` and `postPromotionAnalysisRunStatus`.
- **Scale-down timers.** `kubectl -n guestbook get rs -l app=guestbook -o custom-columns=NAME:.metadata.name,REPLICAS:.spec.replicas,DEADLINE:.metadata.annotations.scale-down-deadline`. Log lines: "Set 'scale-down-deadline' annotation on ...", "RS '...' has not reached the scaleDownTime", "Removed 'scale-down-deadline' annotation from RS ...".
- **Events.** `SwitchService`, `RolloutPaused` ("Rollout is paused (BlueGreenPause)"), `RolloutResumed`, `RolloutAborted`, `RolloutCompleted`, `ScalingReplicaSet` and `AnalysisRun<Phase>` events on the Rollout.
- **Fast rollback.** "Fast rollback detected for ReplicaSet '...' and will skip pause", "Rollback within the window: %d (%v)" or "Rollback outside the window".

## When to use blue-green

| Situation | Choose | Why |
|---|---|---|
| Versions must not be mixed for users (paired front end and back end, protocol changes) | Blue-green | All production traffic switches at once |
| QA or CI must test the full-size new version before release | Blue-green with `autoPromotionEnabled: false` | Preview Service at full size, manual gate |
| Automated smoke tests should gate the release | Blue-green with `prePromotionAnalysis` | Fails before any user sees it |
| Watch production metrics after the switch with instant fallback | Add `postPromotionAnalysis` | Old stack stays at full size until it passes |
| Capacity for two full stacks is not available | Blue-green with `previewReplicaCount`, or a canary | Smaller preview; scale-up after the decision |
| Want to limit the users affected by a bad release | Canary ([[04 - Canary Deployments]]) | Blue-green exposes everyone at the switch |
| Queue workers | Blue-green with preview-aware workers | Canary cannot control job share |
| AWS ALB as the only entry point | Canary with ALB traffic routing, or accept the documented risk | Blue-green with ALB has a documented downtime risk |
| No preview needed, just a safe instant switch | Blue-green without `previewService`, `autoPromotionEnabled` default | Switches as soon as the new stack is ready, keeps the old one warm |

## Sources

- `argo-rollouts` `docs/features/bluegreen.md` at v1.10.2 (overview, sequence of events, field descriptions, ALB warning)
- `argo-rollouts` `docs/features/analysis.md` at v1.10.2 (BlueGreen pre- and post-promotion analysis)
- `argo-rollouts` `docs/features/rollback.md`, `docs/features/scaledown-aborted-rs.md`, `docs/features/ephemeral-metadata.md`, `docs/features/anti-affinity/anti-affinity.md`, `docs/features/hpa-support.md`, `docs/features/restart.md`, `docs/features/specification.md` at v1.10.2
- `argo-rollouts` `docs/FAQ.md` (BlueGreen rollback) and `docs/best-practices.md` (Ingress host routes, versions during preview) at v1.10.2
- `argo-rollouts` `rollout/bluegreen.go` at v1.10.2: `rolloutBlueGreen`, `reconcileBlueGreenReplicaSets`, `reconcileBlueGreenStableReplicaSet`, `isBlueGreenFastTracked`, `reconcileBlueGreenPause`, `needsBlueGreenControllerPause`, `scaleDownOldReplicaSetsForBlueGreen`, `GetScaleDownRevisionLimit`, `syncRolloutStatusBlueGreen`, `calculateScaleUpPreviewCheckPoint`
- `argo-rollouts` `rollout/service.go` at v1.10.2: `switchServiceSelector`, `generatePatch`, `reconcilePreviewService`, `reconcileActiveService`, `awsVerifyTargetGroups`, `shouldVerifyTargetGroup`, `getPreviewAndActiveServices`
- `argo-rollouts` `rollout/pause.go` at v1.10.2: `completedPrePromotionAnalysis`, `CompletedBlueGreenPause`, `checkEnqueueRolloutDuringWait`
- `argo-rollouts` `rollout/analysis.go` at v1.10.2: `reconcileAnalysisRuns`, `setPauseOrAbortForBlueGreen`, `reconcilePrePromotionAnalysisRun`, `skipPrePromotionAnalysisRun`, `skipPostPromotionAnalysisRun`, `reconcilePostPromotionAnalysisRun`
- `argo-rollouts` `rollout/replicaset.go` at v1.10.2: `addScaleDownDelay`, `removeScaleDownDeadlines`, `reconcileNewReplicaSet`, `shouldDelayScaleDownOnAbort`, `reconcileOtherReplicaSets`, `scaleDownDelayHelper`, `isReplicaSetReferenced`
- `argo-rollouts` `rollout/sync.go` at v1.10.2: `resetRolloutStatus`, `isRollback`, `isFastRollback`, `isRollbackWithinWindow`, `shouldFullPromote`, `promoteStable`
- `argo-rollouts` `rollout/context.go`, `rollout/controller.go`, `rollout/ephemeralmetadata.go`, `rollout/restart.go` at v1.10.2
- `argo-rollouts` `utils/replicaset/replicaset.go` and `utils/replicaset/bluegreen.go` at v1.10.2: `NewRSNewReplicas`, `ReadyForPause`, `MaxUnavailable`, `GenerateReplicaSetAffinity`
- `argo-rollouts` `utils/defaults/defaults.go`, `utils/annotations/annotations.go` (`IsSaturated`), `utils/rollout/rolloututil.go`, `utils/conditions/conditions.go` at v1.10.2
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/types.go` (`BlueGreenStrategy`, `BlueGreenStatus`, `PauseReason`) and `pkg/apis/rollouts/validation/validation.go`, `validation_references.go` at v1.10.2
- `argo-rollouts` `pkg/kubectl-argo-rollouts/cmd/promote/promote.go`, `cmd/abort/abort.go`, `cmd/retry/retry.go`, `cmd/undo/undo.go`, `cmd/status/status.go` at v1.10.2
- Kubernetes apimachinery `pkg/util/intstr/intstr.go` at v0.34.5: `GetValueFromIntOrPercent`, `getIntOrPercentValue` (fetched from https://raw.githubusercontent.com/kubernetes/apimachinery/v0.34.5/pkg/util/intstr/intstr.go, read 2026-11-30)
- `argo-cd` `resource_customizations/argoproj.io/Rollout/health.lua` and `actions/discovery.lua` at v3.6.3

## Key takeaways

- Blue-green uses two Services and moves only their `rollouts-pod-template-hash` selector: preview always on the newest revision, active on the stable one until promotion.
- The active switch needs three things: a saturated new stack, a completed pause, and successful pre-promotion analysis. Budget for two full stacks.
- `autoPromotionEnabled` defaults to `true` and `autoPromotionSeconds` to 0, so without configuration blue-green switches as soon as the new stack is ready. The countdown starts only after pre-promotion analysis succeeds.
- Promotion means clearing the pause condition. `promote` does nothing while analysis is still running; `promote --full` skips analysis and pauses.
- The old stack stays at full size through post-promotion analysis, then for `scaleDownDelaySeconds` (default 30) via the `scale-down-deadline` annotation. Limit warm stacks with `scaleDownDelayRevisionLimit`.
- Abort points production back at `status.stableRS`, scales the failed stack down after `abortScaleDownDelaySeconds` (default 30, `0` keeps it), and leaves the Rollout `Degraded` until retry or a new template.
- Going back to a revision still inside its scale-down delay is a fast rollback; `rollbackWindow` extends fast-tracking (no pause, no analysis) to recent revisions.

## Common misconceptions

- **"Blue-green waits for a human by default."** It switches automatically once the new stack is ready unless `autoPromotionEnabled: false` or `autoPromotionSeconds` is set.
- **"`autoPromotionSeconds` will promote even if analysis is still running."** The countdown begins only after pre-promotion analysis succeeds.
- **"Post-promotion failure is too late; users are already on the new version for good."** The old stack is still stable and fully scaled; the abort switches the active Service back immediately.
- **"`scaleDownDelaySeconds` is how long I have to test."** It starts after the new revision becomes stable. Testing happens before the switch, on the preview.
- **"`maxUnavailable` controls blue-green updates."** It only affects restarts. Updates are governed by saturation, not by surge or unavailability.
- **"Rolling back always skips analysis."** Only fast rollbacks (still within the delay) and rollbacks within `rollbackWindow`. Others are ordinary updates.
- **"I can put the hash label in my Service selector in Git."** The controller owns that label. Hard-coding it makes Argo CD fight the controller's selector switches; leave it out.

## Self-check questions

1. Name the three conditions `reconcileActiveService` requires before moving the active Service to the new revision, and the one condition that overrides them.
2. A Rollout has `autoPromotionSeconds: 300`, auto-promotion left at default, and a pre-promotion analysis that takes 10 minutes. When does the switch happen?
3. Why does `kubectl argo rollouts promote` sometimes report success without changing anything for a blue-green Rollout?
4. With `previewReplicaCount: 1` and `replicas: 6`, describe what happens between promotion and the active switch, and one risk this introduces.
5. Post-promotion analysis fails 4 minutes after the switch, with `scaleDownDelaySeconds: 30`. Where is the old stack, and where does production traffic end up?
6. Releases 7, 8 and 9 land within a minute of each other, each promoting immediately, with `scaleDownDelaySeconds: 600` and no revision limit. How many stacks run, and how do you bound it?
7. An update aborts. What do `status.abort`, the phase, the preview Service and the new ReplicaSet look like 10 seconds later and 60 seconds later with default settings?

> [!success]- Answers
> 1. The new ReplicaSet is ready and saturated (replicas, desired-replicas annotation and available pods all equal `spec.replicas`); the blue-green pause is complete; pre-promotion analysis succeeded (or none is configured). Abort overrides all of them by pointing the active Service at `status.stableRS`. (Fast-tracking replaces the pause and analysis gates but not saturation.)
> 2. About 15 minutes after the preview became ready: the analysis runs first (10 minutes), then the controller adds the `BlueGreenPause` condition and the 300-second countdown starts.
> 3. Promote clears `status.pauseConditions` and unsets `spec.paused`. If neither is set, for example while pre-promotion analysis is still running, there is nothing to patch. The command still prints "promoted".
> 4. Promotion (or the countdown) completes the pause; the controller sets `scaleUpPreviewCheckPoint`, scales the new ReplicaSet from 1 to 6, waits until all 6 are available (saturated), then switches the active Service. Risks: promotion is slower and can stall if the extra pods cannot schedule; and analysis measured one pod, not the six that take production load.
> 5. The old revision is still `status.stableRS`, so it was kept at full size throughout; the 30-second delay has not started. The abort points the active Service back at it, so production returns to the old version immediately.
> 6. Up to four: revision 9 active plus 7 and 8 each waiting out their own 600-second delay (and 6 if it had not yet expired). Set `scaleDownDelayRevisionLimit: 1` so only the newest previous stack keeps its delay and older ones scale to zero at once.
> 7. After 10 seconds: `status.abort: true`, phase `Degraded` with `RolloutAborted`, the active Service on the stable hash, the preview Service still on the new hash, and the new ReplicaSet still at full size with a `scale-down-deadline` annotation (added once the stable stack is fully available). After 60 seconds: the deadline (30 seconds) has passed, so the new ReplicaSet is at zero and the preview Service has no endpoints; the Rollout is still aborted and `Degraded`.

## Exercises

1. Read `CompletedBlueGreenPause` in `rollout/pause.go` and write a truth table over `autoPromotionEnabled`, `autoPromotionSeconds`, the presence of the `BlueGreenPause` condition and `controllerPause`. Check each row against the promotion table in this chapter.
2. Read `scaleDownDelayHelper` and `scaleDownOldReplicaSetsForBlueGreen`. Predict which ReplicaSets are scaled down, and when, for four revisions released two minutes apart with `scaleDownDelaySeconds: 300` and `scaleDownDelayRevisionLimit: 2`.
3. Design the blue-green configuration for a payments API that must be tested by a human at full size, must fall back automatically if the error rate rises within 15 minutes of release, and must never keep more than one previous version warm. Name every field and its value, and say which AnalysisTemplate each analysis uses.
4. Read `isRollbackWithinWindow` in `rollout/sync.go` and decide whether a rollback to a revision that was previewed but never promoted (its ReplicaSet created between the target and the stable one) counts toward the window.
5. On your own test cluster (optional), run the Example with `abortScaleDownDelaySeconds: 0`, make the smoke test fail, and confirm that the preview Service still reaches the failed pods for debugging.

## What changed in your mental model?

Before: blue-green is "deploy the new version next to the old one and flip a switch". After: it is a set of gates on one selector patch. The preview Service tracks the newest revision, the active Service moves only when the new stack is saturated, the pause is complete and pre-promotion analysis has passed, and the stable stack is held at full size until the new revision is proven, then kept warm for a delay. Promotion is clearing a pause condition, rollback is either a fast switch back or an ordinary update, and an abort leaves production safe and the Rollout `Degraded` until someone moves forward.

## Can you explain this to a teammate?

A teammate set `autoPromotionSeconds: 600` "so QA has ten minutes", added a 15-minute pre-promotion smoke test, and is confused that releases take 25 minutes and that `promote` "does nothing" during the first 15. In two minutes, explain the order of analysis and pause, what `promote` patches, and two configurations that give QA a real window.

## Red-team this design

> The `checkout` service uses blue-green with `previewService` omitted "because nobody tests the preview", `autoPromotionEnabled` left at default, `scaleDownDelaySeconds: 5` "to free capacity quickly", and `postPromotionAnalysis` measuring the error rate over 30 minutes. The cluster has headroom for only half of a second stack, so `previewReplicaCount: 2` with `replicas: 10`. The Services in Git include `rollouts-pod-template-hash` in their selectors "so Argo CD shows the exact pods". Ingress is an AWS ALB. When an alert fires, on-call runs `kubectl argo rollouts undo checkout`.

What can go wrong?

> [!success]- Discussion
> - **No preview and default auto-promotion:** the switch happens as soon as the new stack is ready, with nothing tested; it is a fast rolling update with an expensive second stack. Add a preview and a pre-promotion gate, or use a canary.
> - **5-second scale-down delay:** shorter than typical data-path propagation; requests in flight to old pods fail after promotion. Use at least 30 seconds.
> - **`previewReplicaCount: 2` without capacity for 10:** after promotion the controller must scale the new stack to 10 while the old one is still fully scaled (it is the stable ReplicaSet until post-promotion analysis passes). Pods stay pending, the switch never happens, and after `progressDeadlineSeconds` the Rollout reports `ProgressDeadlineExceeded`.
> - **Hash in Service selectors in Git:** Argo CD will try to restore the committed hash, fighting the controller's selector switches (with self-heal, possibly undoing a promotion or rollback). Leave the hash out of Git.
> - **AWS ALB:** the documentation warns of possible downtime with blue-green behind an ALB. Enable target-group verification at least, or prefer canary with ALB traffic routing.
> - **`undo` as the incident response:** it edits the live template, which Argo CD self-heal reverts to Git; meanwhile it triggers a new update rather than an immediate switch if the old stack is gone. Use `abort` to switch traffic back now, then fix Git.
> - **30-minute post-promotion window:** fine for catching regressions, but the old stack must stay fully scaled for those 30 minutes, which the capacity plan does not allow.

## Common interview and system-design question

*"Design a zero-downtime release process with instant rollback for a stateless service on Kubernetes."* A strong answer proposes blue-green: two Services, a preview for testing at full size, a single selector switch for the cutover, the previous stack kept warm for a scale-down delay so rollback is one selector change, and post-promotion monitoring with automatic fallback while the old stack is still the stable one. It names the prerequisites (capacity for two stacks or a reduced preview with its trade-offs, schema and API compatibility between versions, a delay longer than data-path propagation) and the gates (saturation, pre-promotion smoke tests or metrics, a manual or timed pause). It covers abort versus retry versus rolling forward, explains that under GitOps the rollback is in the cluster and Git is fixed afterwards, and contrasts blue-green's all-at-once exposure with a canary's limited blast radius. Strong candidates mention load-balancer quirks (target registration delays), sync-wave ordering in Argo CD for paused Rollouts, and bounding warm stacks with a revision limit.

## What to build next

Read [[04 - Canary Deployments]] for the strategy that limits how many users a bad release reaches, then [[06 - Analysis and Metric Providers]] to replace the smoke-test Job in this chapter's Example with metric-based gates. For promoting and aborting from the Argo CD UI with Argo CD's RBAC, see [[08 - Rollouts with Argo CD]].

**Next:** [[04 - Canary Deployments]]
