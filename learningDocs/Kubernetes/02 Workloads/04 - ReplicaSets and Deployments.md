#kubernetes #workloads

# ReplicaSets and Deployments

> [!abstract] What you will learn
> - How a ReplicaSet counts, creates, adopts and deletes Pods, and which Pod it removes first when you scale down.
> - How a Deployment turns every version of your Pod template into its own ReplicaSet, and why the `pod-template-hash` label exists.
> - How `maxSurge` and `maxUnavailable` control a rolling update, with the arithmetic for 3, 4 and 10 replicas.
> - What `minReadySeconds`, `progressDeadlineSeconds`, pause, resume and rollback really do, and what they do not do.
> - How to read the conditions `Available`, `Progressing` and `ReplicaFailure`.
> - How a rollout interacts with probes, autoscaling and PodDisruptionBudgets.
> - The common ways a rollout gets stuck, and how to tell them apart.

## Summary

A **ReplicaSet** keeps a fixed number of identical Pods. It knows a selector, a number and a Pod template, and it creates or deletes Pods until the number is right. It has no idea what a "new version" is.

A **Deployment** adds versions. For every distinct Pod template it creates one ReplicaSet, and an update is nothing more than moving replicas from the old ReplicaSet to the new one, in steps. A rollback is the same movement in the other direction. The Deployment never touches Pods itself.

Two numbers govern the steps of a rolling update. `maxSurge` says how many Pods may exist above the desired count. `maxUnavailable` says how many may be missing below it. Both default to 25%. The controller creates new Pods up to the first limit, and removes old ones only as far as the second limit allows. A new Pod counts as *available* only when its readiness probe has succeeded and it has stayed ready for `minReadySeconds`.

This design gives a useful safety property: a new version that never becomes ready stops the rollout by itself, while most or all of the old Pods keep serving. It also has a clear limit: **Kubernetes stops a bad rollout, but does not undo it.** After `progressDeadlineSeconds` it reports the failure in a condition, and the rest is up to you or your tooling.

This file describes Kubernetes v1.38.0. It uses the Deployment `web` from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]].

## Three layers and why they exist

```mermaid
flowchart TB
  D["Deployment web (desired: 3 replicas, template v2)"]
  R1["ReplicaSet web-HASH1 (template v1, replicas 0)"]
  R2["ReplicaSet web-HASH2 (template v2, replicas 3)"]
  P1["Pod"]
  P2["Pod"]
  P3["Pod"]
  D -- "owns, kept for rollback" --> R1
  D -- "owns" --> R2
  R2 -- "owns" --> P1
  R2 -- "owns" --> P2
  R2 -- "owns" --> P3
```

Each layer solves one problem and leaves the rest to its neighbour:

| Layer | Problem it solves | What it does not know |
|---|---|---|
| Pod | Run these containers together on one node ([[01 - Pods]]) | What to do when the node dies |
| ReplicaSet | Keep N of them, replace the ones that disappear | Versions, updates, history |
| Deployment | Move from one version to the next at a controlled rate, and back | How Pods are created or which one is deleted |

The documentation recommends using Deployments instead of ReplicaSets directly, unless you need custom update orchestration or no updates at all. You still need to understand ReplicaSets, because during a rollout they hold the facts: how many Pods each version has, and why Pod creation fails.

> [!info] ReplicationController is the predecessor
> A ReplicationController does the same job as a ReplicaSet, but does not support set-based selectors. The documentation prefers ReplicaSets. You may still meet one in old manifests.

## ReplicaSet mechanics

### The loop

```yaml
apiVersion: apps/v1
kind: ReplicaSet
metadata:
  name: standalone
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: standalone
  template:
    metadata:
      labels:
        app: standalone
    spec:
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
```

On every pass, the ReplicaSet controller does this:

1. It collects the Pods it owns, plus Pods without an owner. It ignores Pods that have finished (`Succeeded` or `Failed`) and Pods that already have a `deletionTimestamp`. What remains are the *active* Pods.
2. It adopts or releases Pods, as described below.
3. It compares the number of active Pods with `spec.replicas`, and creates or deletes the difference.
4. It writes the counts to `status`.

Some consequences follow directly from step 1:

- **A Pod being deleted is replaced at once.** The controller does not wait until the old Pod is gone. For a while, both exist.
- **A `Failed` Pod, for example an evicted one, is replaced and left behind.** It no longer counts, and the object stays until something removes it ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]).
- **A crashing container is not the ReplicaSet's business.** The Pod still exists, so the count is right. The kubelet restarts the container ([[02 - Pod Lifecycle, Probes and Termination]]).
- **An unready Pod also counts.** The controller keeps the number of Pods right, not the number of healthy ones.

Creation runs in growing batches of 1, 2, 4, 8 and so on. If any creation in a batch fails, the remaining batches are skipped. A namespace with an exhausted quota therefore gets a few failed requests and not hundreds. One pass creates or deletes at most 500 Pods (`BurstReplicas` in the source).

### Selector, ownership and adoption

The selector finds *candidates*. The owner reference decides *ownership*. Each Pod that a ReplicaSet manages carries an entry in `metadata.ownerReferences` with `controller: true` and the UID of the ReplicaSet. A Pod can have only one such controller.

| The Pod | The ReplicaSet does |
|---|---|
| Has no controller, and its labels match the selector | **Adopts** it: adds the owner reference |
| Is owned by this ReplicaSet, and its labels match | Counts it |
| Is owned by this ReplicaSet, but its labels no longer match | **Releases** it: removes the owner reference, and creates a replacement |
| Is owned by another controller | Ignores it, even if the labels match |

Adoption does not look at the Pod's content. A bare Pod with matching labels is adopted even if it runs a completely different image. If the ReplicaSet already has enough Pods, one Pod is then surplus and is deleted. This is why the documentation strongly recommends that bare Pods never carry labels that match a ReplicaSet's selector.

Why adopt at all? It makes the relationship repairable. You can delete a ReplicaSet with `kubectl delete rs <name> --cascade=orphan`, which leaves its Pods running, and create a new one with the same selector. It takes over the running Pods without a restart. It does not change them to match a different template.

**Release is a debugging tool.** If you change a label of a misbehaving Pod so that it no longer matches, the ReplicaSet replaces it, and you keep the original for inspection. If the changed label is also in the Service's selector, the Pod stops receiving traffic too. You then have to delete the Pod yourself, because nothing owns it.

### Validation rules worth knowing

- `spec.selector` is required, must not be empty, and must match the labels in the template. Otherwise the API server answers `` `selector` does not match template `labels` ``.
- `spec.selector` is immutable in `apps/v1`, for ReplicaSets and Deployments.
- `restartPolicy` in the template must be `Always`, the default. Work that should end belongs in a Job ([[07 - Jobs and CronJobs]]).
- `spec.replicas` defaults to 1.

### Which Pod is deleted on scale-down

The documentation gives this general algorithm:

1. Pending and unschedulable Pods go first.
2. If the annotation `controller.kubernetes.io/pod-deletion-cost` is set, the lower value goes first.
3. Pods on nodes with more replicas go before Pods on nodes with fewer replicas.
4. Newer Pods go before older ones. Ages are compared in buckets on a logarithmic scale.
5. If everything ties, the choice is random.

The source is more detailed. Each rule applies only if all earlier ones tie:

| Order | Deleted first | Reason (my summary) |
|---|---|---|
| 1 | Not assigned to a node | Nothing is lost |
| 2 | Phase `Pending`, then `Unknown`, then `Running` | Same |
| 3 | Not ready | It serves no traffic |
| 4 | Lower deletion cost (default 0) | You asked for it |
| 5 | On a node with more active Pods of the same owner | Keeps the rest spread out |
| 6 | Became ready more recently (logarithmic buckets) | Less warmed-up state and fewer long connections |
| 7 | More container restarts | Probably less healthy |
| 8 | Created more recently (logarithmic buckets) | As rule 6 |

Two details matter in practice. In rule 5, "the same owner" covers all ReplicaSets of the same Deployment, so spreading is also considered during a rollout. The buckets exist because a strict "newest first" rule can undo a good spread: after a scale-up into a new zone, all the Pods there would be the newest, and would all be deleted first (KEP-2185).

What the list does *not* contain is just as important. The controller does not look at current load, open connections, zones or topology spread constraints. After a scale-down, the Pods can be unevenly spread, and nothing moves them back.

**Pod deletion cost** is beta and on by default in v1.38 (feature gate `PodDeletionCost`). The value is a 32-bit integer, negative values are allowed, and an invalid value is rejected. It is best effort and gives no guarantee. The documentation warns against updating it often, for example from a metric, because every change is a write to the API server. Set it once, just before a scale-down.

## How a Deployment uses ReplicaSets

### The manifest

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  revisionHistoryLimit: 10
  progressDeadlineSeconds: 600
  minReadySeconds: 10
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 25%
      maxUnavailable: 25%
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /ready
              port: http
            periodSeconds: 5
```

| Field | Default | Meaning |
|---|---|---|
| `replicas` | 1 | Desired number of Pods |
| `strategy.type` | `RollingUpdate` | Or `Recreate` |
| `rollingUpdate.maxSurge` | `25%`, rounded **up** | Pods allowed above `replicas` |
| `rollingUpdate.maxUnavailable` | `25%`, rounded **down** | Pods allowed to be unavailable |
| `minReadySeconds` | 0 | How long a Pod must stay ready to count as available |
| `progressDeadlineSeconds` | 600 | How long without progress before the rollout is reported as failed. Must be greater than `minReadySeconds` |
| `revisionHistoryLimit` | 10 | How many old ReplicaSets to keep |
| `paused` | false | Stops rollouts, not scaling |

Only `selector` and `template` are required.

### What triggers a rollout

A rollout starts if and only if `spec.template` changes. Changing `replicas`, the strategy or a deadline does not start one. The comparison is on the content of the template. Every field in it counts, including labels and annotations.

This explains two common surprises:

- **A changed ConfigMap does not restart Pods**, because the template only holds its name. Patterns for this are in [[09 - ConfigMaps, Secrets and the Downward API]].
- **Pushing a new image under the same tag does nothing**, because the string in the template is the same.

`kubectl rollout restart deployment/web` uses the rule on purpose. It writes the current time into the template annotation `kubectl.kubernetes.io/restartedAt`. The template is now different, so a normal rolling update follows, with all its safety limits.

### pod-template-hash

When the template is new, the controller creates a ReplicaSet for it:

1. It computes a hash of the template.
2. It names the ReplicaSet `<deployment>-<hash>`.
3. It adds the label `pod-template-hash: <hash>` in three places: the labels of the ReplicaSet, its **selector**, and its Pod template.

The label solves a real problem. All versions of `web` have the label `app: web`. If the ReplicaSets selected only on that label, each version would match the Pods of every other. The hash makes the selectors disjoint. Never change or remove this label.

The name follows from the content, so creation is safe to repeat. If the controller crashes after creating the ReplicaSet, the next attempt gets "already exists", finds the same template and the right owner, and carries on. If two different templates ever produce the same hash, the controller increases `status.collisionCount`, which feeds into the hash, and tries again with a new name.

To find the ReplicaSet for a template, the controller compares the templates themselves, not the hashes. If you go back to an earlier template, it finds the old ReplicaSet and reuses it.

> [!warning] Do not edit a ReplicaSet that a Deployment owns
> The documentation says not to manage such ReplicaSets. If you scale one by hand, the Deployment controller scales it back. If you scale the *Deployment*, the change lasts.

### Revisions

Each ReplicaSet carries its number in the annotation `deployment.kubernetes.io/revision`. The current revision is copied to the Deployment. The history is not stored anywhere else: **the old ReplicaSets, scaled to 0, are the history.** `kubectl rollout history` only reads them.

The column `CHANGE-CAUSE` shows the annotation `kubernetes.io/change-cause`. The controller copies annotations from the Deployment to its current ReplicaSet, so you have to set the annotation together with each change. It is not filled in automatically. The old `--record` flag that did this is deprecated.

Old ReplicaSets beyond `revisionHistoryLimit` are deleted, oldest revision first, once the rollout is complete. A ReplicaSet that still has Pods is never removed this way. Two consequences:

- With `revisionHistoryLimit: 0`, nothing is left to roll back to.
- If rollouts never complete, for example because every version crashes, the cleanup never runs, and the number of ReplicaSets can grow past the limit.

## Rolling update

### The two limits

With `replicas: N`, the controller works between two lines:

- **Ceiling:** the replicas of all ReplicaSets together never exceed `N + maxSurge`.
- **Floor:** it removes old Pods only while at least `N - maxUnavailable` Pods are available.

Percentages are taken of `replicas`. `maxSurge` rounds up and `maxUnavailable` rounds down, so rounding always favours availability. The two may not both be 0, because then no step would be possible.

| `replicas` | `maxSurge` 25% | `maxUnavailable` 25% | Most Pods | Fewest available |
|---|---|---|---|---|
| 1 | 1 (0.25 up) | 0 (0.25 down) | 2 | 1 |
| 2 | 1 (0.5 up) | 0 (0.5 down) | 3 | 2 |
| 3 | 1 (0.75 up) | 0 (0.75 down) | 4 | 3 |
| 4 | 1 | 1 | 5 | 3 |
| 5 | 2 (1.25 up) | 1 (1.25 down) | 7 | 4 |
| 10 | 3 (2.5 up) | 2 (2.5 down) | 13 | 8 |
| 20 | 5 | 5 | 25 | 15 |

(My arithmetic, from the documented rounding rules.) With the defaults, a Deployment of up to three replicas never goes below its full size during a rollout, but it needs room for one extra Pod.

One corner case is only in the source. If both values are allowed but *round* to 0, for example `maxSurge: 0` and `maxUnavailable: 5%` with 10 replicas, the controller uses `maxUnavailable` = 1. Otherwise the rollout could never move.

### The decision on each pass

The controller takes one kind of step per pass, and always prefers to scale up:

```mermaid
flowchart TB
  A["Something changed: a ReplicaSet or the Deployment"] --> B{"New ReplicaSet below N, and total below N + maxSurge?"}
  B -- "yes" --> C["Scale up the new ReplicaSet"]
  B -- "no" --> D{"Can old Pods go without crossing the floor?"}
  D -- "yes" --> E["Scale down old ReplicaSets, unhealthy Pods first"]
  D -- "no" --> F{"All N updated and available, no old Pods?"}
  F -- "yes" --> G["Complete: clean up history"]
  F -- "no" --> H["Update status and wait"]
```

The scale-down step has a refinement. Old Pods that are *not* available can be removed without lowering availability, so they go first. Without this rule, a broken old version could block its own repair. The controller first computes an upper bound:

`old Pods that may go = total replicas - (N - maxUnavailable) - new Pods that are not yet available`

New Pods that are not available are subtracted, because they do not serve anyone yet. If the result is 0 or less, nothing is removed in this pass.

### Limits of the limits

The ceiling and the floor hold for what the Deployment controller does. They do not cover everything:

- **Terminating Pods are not counted.** The documentation states it plainly: during a rollout there can be more Pods, and more resources in use, than `replicas + maxSurge`, until the grace period of the terminating Pods is over. With long grace periods this can be many.
- **Other causes come on top.** A node failure during a rollout can push availability below the floor. The controller then stops removing healthy old Pods, but it cannot prevent the loss.
- **`available` is only as good as your readiness probe.** Without a probe, a container is ready as soon as it runs. The rollout then races through, whatever the application does.

`status.terminatingReplicas`, on Deployments and ReplicaSets, shows how many Pods are still terminating. It is beta since v1.35 and on by default (gate `DeploymentReplicaSetTerminatingReplicas`). It is information only, and does not change how rollouts behave. A field that would make a Deployment wait for terminating Pods, `podReplacementPolicy`, is proposed in KEP-5882, but does not exist in the v1.38.0 API.

### Choosing values

| Setting | Behaviour | Fits |
|---|---|---|
| `maxSurge: 25%`, `maxUnavailable: 25%` (default) | Fast, some loss of capacity from 4 replicas up | General use with spare capacity |
| `maxSurge: 1`, `maxUnavailable: 0` | Never below N, one at a time | Few replicas, or no spare capacity in the application |
| `maxSurge: 0`, `maxUnavailable: 1` | Never above N, one Pod short | A full cluster, tight quota, or a scarce device such as a GPU |
| `maxSurge: 100%`, `maxUnavailable: 0` | The whole new version starts beside the old one | Fast change without loss, needs double capacity |

A percentage in `maxUnavailable` may not exceed 100%. In `maxSurge` it may (`validation.go`).

> [!warning] `maxUnavailable: 0` needs a place for the extra Pod
> If the extra Pod cannot be scheduled, the rollout waits forever. Common reasons are a required anti-affinity rule with as many replicas as nodes, a `hostPort`, a full cluster or a quota without headroom. Allow `maxUnavailable: 1` in these cases.

### Rollover: a new update during a rollout

If you change the template while a rollout is running, the controller does not finish the first one. The half-finished ReplicaSet becomes an old one and is scaled down together with the other. Three or more versions can therefore run at the same time. Your application has to tolerate that, not only the pair "previous and next".

## Recreate

With `strategy.type: Recreate`, the controller scales the old ReplicaSets to 0, waits until their Pods are gone, and only then creates the new ones. There is downtime by design. Use it when two versions must not run together, for example because of an incompatible schema, or when both would need the same exclusive volume.

```yaml
spec:
  strategy:
    type: Recreate
```

`rollingUpdate` must not be set in this case. If you switch an existing manifest, remove that block as well.

Know its limits:

- **The waiting applies to updates only.** The documentation says so explicitly. If you delete a Pod by hand, the ReplicaSet replaces it immediately, even while the old one is still terminating. For an at-most-one guarantee it points to StatefulSets ([[05 - StatefulSets]]).
- **A Pod that cannot finish terminating blocks the update.** The controller waits for every old Pod that is not in a terminal phase. If a node is unreachable, its Pods can stay in that state for a long time ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). (My reading of `recreate.go`.)
- **There is no protection from a bad version.** The old Pods are already gone when the new ones fail.

## Timers: minReadySeconds and progressDeadlineSeconds

**`minReadySeconds`** delays the moment at which a ready Pod counts as available. It catches a version that starts well and crashes ten seconds later. With the default of 0, such a version can replace all healthy Pods before the first crash. The value only slows down the *rollout*. The Pod receives Service traffic as soon as it is ready.

**`progressDeadlineSeconds`** limits the time *without progress*, not the total time. Each of these events restarts the clock:

- a new ReplicaSet is created;
- the new ReplicaSet gets more Pods, or the old ones get fewer;
- more Pods become ready or available.

A rollout of 200 Pods can therefore take an hour with a deadline of 600 seconds, as long as something moves every ten minutes.

When the deadline passes, the condition `Progressing` becomes `False` with the reason `ProgressDeadlineExceeded`. That is all. The controller keeps trying, and if the cause goes away, the rollout continues and can still complete. The deadline is not checked while the Deployment is paused, and no longer applies once the rollout has completed.

The deadline has to be longer than the slowest single step: scheduling, a possible new node, image pull, start-up until ready, and then `minReadySeconds`.

## Pause and resume

`kubectl rollout pause deployment/web` sets `spec.paused: true`. While it is set:

| Still works | Does not happen |
|---|---|
| Replacing lost Pods (the ReplicaSets keep working) | Starting or continuing a rollout |
| Scaling, by you or an autoscaler | Checking the progress deadline |
| Editing the template, any number of times | `kubectl rollout undo` and `kubectl rollout restart`: both refuse |

There are two uses. You can collect several changes and roll them out once. Or you can pause in the middle of a rollout and look at a mixed state. The second is a poor canary: the ratio is whatever the rollout had reached, and nothing evaluates it. Use two Deployments, or a tool from [[03 - GitOps and Progressive Delivery]].

A forgotten pause is a classic trap: every later `kubectl apply` succeeds, and no Pod changes. The condition `Progressing` then normally has the status `Unknown` and the reason `DeploymentPaused`. If the deadline had already passed before the pause, `ProgressDeadlineExceeded` stays.

## Rollback

`kubectl rollout undo deployment/web` goes back to the previous revision, and `--to-revision=N` to a specific one. It does not use a special API. kubectl reads the old ReplicaSet and patches its template into the Deployment. From there on it is an ordinary rolling update to a template that already has a ReplicaSet. It obeys the same limits, so a rollback is not instant.

The numbers move forward. Suppose revisions 1, 2 and 3 exist and 3 is broken. After `undo`, the ReplicaSet of revision 2 is reused and becomes revision **4**. The history then shows 1, 3 and 4. The old number is kept in the annotation `deployment.kubernetes.io/revision-history`.

What a rollback does not cover:

- **Only the template returns.** `replicas`, the strategy and other fields of `spec` stay as they are.
- **Anything outside the Deployment stays changed:** ConfigMaps, Secrets, Services, database schemas. If the new version changed a ConfigMap in place, the old Pods start with the new content.
- **Your files still contain the bad version.** The next `kubectl apply` or GitOps sync brings it back. With declarative management, the lasting rollback is a revert in Git, followed by an apply. `undo` is for the emergency ([[06 - Declarative Management and Server-Side Apply]]).

## Scaling, and scaling during a rollout

If only one ReplicaSet has Pods, scaling the Deployment simply sets its size. If a rollout is in progress or paused, and several ReplicaSets have Pods, the controller scales **proportionally**: it gives each ReplicaSet a share that matches its size.

The reason is risk. Suppose that a rollout is stuck because the new version is broken, and an autoscaler asks for more Pods. If all the new Pods went to the new ReplicaSet, you would add only broken ones. With proportional scaling, most go to the larger, usually healthy, old ReplicaSet. Leftovers from rounding go to the largest ReplicaSet, and one with 0 replicas is not scaled up.

The controller recognises a scaling event by an annotation on each ReplicaSet, `deployment.kubernetes.io/desired-replicas`. If it differs from `spec.replicas`, somebody has scaled. Scaling is handled *before* the rollout. So if one `kubectl apply` changes both the image and the replicas from 3 to 6, the old ReplicaSet is first scaled to 6 with the old image, and then the rollout starts. (My reading of `syncDeployment` and `scale`.)

## Status and conditions

### The counters

| Field | Counts |
|---|---|
| `replicas` | All Pods of all ReplicaSets that are not terminating |
| `updatedReplicas` | Those with the current template |
| `readyReplicas` | Those whose `Ready` condition is true |
| `availableReplicas` | Those ready for at least `minReadySeconds` |
| `unavailableReplicas` | Those still missing for full availability |
| `terminatingReplicas` | Pods being deleted, not in the numbers above |
| `observedGeneration` | The version of the `spec` that the controller has processed |

Always compare `observedGeneration` with `metadata.generation` first. If it is lower, the rest of the status describes an older `spec`. `kubectl rollout status` does this check for you.

`kubectl get deployment` shows `READY` as `readyReplicas/spec.replicas`, `UP-TO-DATE` as `updatedReplicas` and `AVAILABLE` as `availableReplicas`. `READY 3/3` with `UP-TO-DATE 1` is a typical picture of a stuck rollout: three Pods are ready, but at most one of them can be new.

### The conditions

| Type | Status | Reason | Meaning |
|---|---|---|---|
| `Available` | True | `MinimumReplicasAvailable` | At least `replicas - maxUnavailable` Pods are available |
| `Available` | False | `MinimumReplicasUnavailable` | Fewer than that |
| `Progressing` | True | `NewReplicaSetCreated`, `FoundNewReplicaSet`, `ReplicaSetUpdated` | A rollout is running and something moved recently |
| `Progressing` | True | `NewReplicaSetAvailable` | The rollout is **complete** |
| `Progressing` | False | `ProgressDeadlineExceeded` | No progress for `progressDeadlineSeconds` |
| `Progressing` | False | `ReplicaSetCreateError` | The new ReplicaSet could not be created |
| `Progressing` | Unknown | `DeploymentPaused`, `DeploymentResumed` | Paused, or just resumed |
| `ReplicaFailure` | True | `FailedCreate`, `FailedDelete` | A ReplicaSet cannot create or delete Pods. The message holds the API error |

Three traps:

1. **`Available: True` does not mean that the new version works.** During a stuck rollout the old Pods keep it true.
2. **`Progressing: True` does not mean "in progress".** You have to read the reason.
3. **`Progressing` does not go back when Pods fail later.** After completion it keeps `NewReplicaSetAvailable`, even if every Pod dies. Watch `Available` for that.

`Available` uses the same rounding as the rollout. With 3 replicas and the defaults, `maxUnavailable` is 0, so a single unready Pod makes it `False`. With 4 replicas, it takes two. With `Recreate`, all replicas are required.

## Rollouts and their neighbours

### Probes

The readiness probe is the steering signal of a rollout. It should succeed only when the Pod can do real work, and should not depend on things that a new version cannot influence. The liveness probe plays no direct part, but a wrong one restarts new Pods before they are ready, and the rollout stalls. Slow starters need a startup probe. See [[02 - Pod Lifecycle, Probes and Termination]].

A smooth rollout also needs a clean *end* of the old Pods, because removal from the Service and the stop signal happen in parallel. That is covered in [[10 - Disruptions, Eviction and Graceful Shutdown]].

### PodDisruptionBudgets

A PodDisruptionBudget (PDB) limits how many Pods the Eviction API may take away at a time. **It does not limit rollouts.** The documentation says that workload resources are not limited by PDBs when doing rolling upgrades. The strategy fields do that job.

The influence goes the other way. Pods that are unavailable because of a rollout count against the budget. Take 10 replicas, a PDB with `maxUnavailable: 1` and a rollout stuck at 8 available Pods. The budget needs 9 healthy Pods and only 8 exist, so no eviction is allowed, and `kubectl drain` waits. A forgotten broken rollout can block node maintenance.

### HorizontalPodAutoscaler

A HorizontalPodAutoscaler (HPA) changes `spec.replicas` of the Deployment, never of a ReplicaSet below it. The Deployment controller distributes the result, proportionally if a rollout is running. See [[05 - Autoscaling Pods - HPA, VPA and KEDA]].

- **Do not set `spec.replicas` in the manifest** when an HPA manages the Deployment. Otherwise each apply resets the count. When you remove the field from an existing manifest, follow the documented migration, because a plain removal can scale the Deployment to the default of 1.
- **The surge comes on top of the HPA's maximum.** The HPA limits `spec.replicas`. With `maxReplicas: 20` and 25% surge, 25 Pods can exist during a rollout. (My derivation.)
- **The HPA reads metrics by selector, over all versions.** If another workload in the namespace has Pods with the same labels, its metrics are mixed in.

### Storage

A rolling update starts the new Pod before the old one is gone. If both use the same `ReadWriteOnce` volume, the new Pod can only start on the same node. On another node it waits, and with `maxUnavailable: 0` the old Pod is never removed. Use `Recreate` for a single replica with such a volume, or a StatefulSet. See [[02 - Persistent Volumes, Claims and Storage Classes]].

### Gang scheduling (alpha)

New in v1.38, a Deployment has the field `spec.scheduling`. It lets the scheduler treat the Pods of a ReplicaSet as a group, for example "start all or none". It is alpha and off by default. It needs the feature gates `WorkloadWithDeployment` and `GenericWorkload` and the API `scheduling.k8s.io/v1beta1`, and gang scheduling requires the `Recreate` strategy. See [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]].

## A canary with plain Deployments

A canary is a small share of the new version that receives real traffic before the full rollout. The documented pattern uses two Deployments. Both Pod templates share the label that the Service selects, and a `track` label tells them apart:

| | Deployment `web-stable` | Deployment `web-canary` |
|---|---|---|
| Selector and Pod labels | `app: web`, `track: stable` | `app: web`, `track: canary` |
| Replicas | 9 | 1 |
| Image | `web:1.4.2` | `web:1.5.0` |

The Service selects only `app: web`, so about 1 of 10 connections reaches the canary. The share follows from the Pod count, which is the weakness: 1% needs 100 Pods. Splitting by weight or header needs a layer 7 proxy ([[08 - Ingress]]), and automatic analysis needs a tool ([[03 - GitOps and Progressive Delivery]]).

An existing Deployment `web` that selects only `app: web` cannot simply be given the extra label, because its selector is immutable. Plan the labels early, or create the two Deployments beside the old one.

## Worked examples

> [!info] How these examples were built
> All are illustrative. I derived them from the formulas in `rolling.go`, `sync.go` and `deployment_util.go` at tag v1.38.0. Nothing was run on a cluster. They assume that all new Pods of a step become available together. In reality they do so one by one, and the controller takes smaller steps in between.

### Example 1: 3 replicas with the defaults

`maxSurge` = 1, `maxUnavailable` = 0, so at most 4 Pods and at least 3 available. You change the image to `web:1.5.0`.

| Step | What happens | Old | New | New available | Total | Available |
|---|---|---|---|---|---|---|
| 0 | Before | 3 | - | - | 3 | 3 |
| 1 | New ReplicaSet created with 4 - 3 = 1 | 3 | 1 | 0 | 4 | 3 |
| 2 | New Pod available | 3 | 1 | 1 | 4 | 4 |
| 3 | Old scaled down by 4 - 3 = 1 | 2 | 1 | 1 | 3 | 3 |
| 4 | New scaled up to the ceiling | 2 | 2 | 1 | 4 | 3 |
| 5 | New Pod available | 2 | 2 | 2 | 4 | 4 |
| 6 | Old scaled down | 1 | 2 | 2 | 3 | 3 |
| 7 | New scaled up to N | 1 | 3 | 2 | 4 | 3 |
| 8 | New Pod available | 1 | 3 | 3 | 4 | 4 |
| 9 | Old scaled down to 0, complete | 0 | 3 | 3 | 3 | 3 |

Three waves of new Pods are needed. If a Pod needs 20 seconds to become ready and `minReadySeconds` is 10, the rollout takes at least about 3 x 30 = 90 seconds.

The events on the Deployment follow the pattern of the source, `Scaled up replica set web-<hash> from 0 to 1`, then `Scaled down replica set web-<hash> from 3 to 2`, and so on.

### Example 2: 10 replicas with the defaults

`maxSurge` = 3, `maxUnavailable` = 2, so at most 13 Pods and at least 8 available.

| Step | What happens | Old | New | New available | Total | Available |
|---|---|---|---|---|---|---|
| 1 | New ReplicaSet created with 13 - 10 = 3 | 10 | 3 | 0 | 13 | 10 |
| 2 | Bound: 13 - 8 - 3 = 2, so old down by 2 | 8 | 3 | 0 | 11 | 8 |
| 3 | New up by 13 - 11 = 2 | 8 | 5 | 0 | 13 | 8 |
| 4 | The 5 new Pods become available | 8 | 5 | 5 | 13 | 13 |
| 5 | Old down by 13 - 8 = 5 | 3 | 5 | 5 | 8 | 8 |
| 6 | New up by 13 - 8 = 5, to N | 3 | 10 | 5 | 13 | 8 |
| 7 | The other 5 become available | 3 | 10 | 10 | 13 | 13 |
| 8 | Old down to 0, complete | 0 | 10 | 10 | 10 | 10 |

Steps 1 to 3 happen without waiting for any new Pod. Two old Pods are given up before the new version has proved anything. Only two waves are needed, so more replicas do not mean a longer rollout when the limits are percentages.

### Example 3: the new version never becomes ready

The same 10 replicas, but the image crashes at start. Steps 1 to 3 happen as before. Then:

`old Pods that may go = 13 - 8 - 5 = 0`

and the ceiling is reached, so nothing can grow either. The rollout stops at 8 old and 5 new Pods. The Service still has 8 of 10 Pods, which is 80% of the capacity. With 3 replicas, all three old Pods would remain.

The last progress was the creation of the new Pods. If that was at 12:00:00, the condition becomes `ProgressDeadlineExceeded` shortly after 12:10:00.

```mermaid
sequenceDiagram
  participant U as You or a pipeline
  participant A as API server
  participant D as Deployment controller
  participant R as ReplicaSet controller
  U->>A: "PATCH Deployment (bad image)"
  D->>A: "POST new ReplicaSet, replicas 3"
  R->>A: "POST 3 Pods"
  D->>A: "PUT old ReplicaSet 10 to 8, then new 3 to 5"
  Note over D: "Bound is 0 and ceiling is reached: wait"
  D->>A: "PUT status: Progressing False, ProgressDeadlineExceeded"
  U->>A: "PATCH Deployment (template of the previous revision)"
  D->>A: "PUT ReplicaSets: remove bad Pods, scale the good one to 10"
```

After `undo`, the good ReplicaSet with 8 Pods is the *new* one again. The bound is now 13 - 8 - 0 = 5, so all five crashing Pods can go at once as unhealthy replicas. The good one then grows from 8 to 10.

### Example 4: scaling during a stuck rollout

This is the example from the Deployment documentation: 10 replicas, `maxSurge: 3`, `maxUnavailable: 2`, stuck at 8 old and 5 new. An autoscaler raises `replicas` to 15.

1. The new ceiling is 15 + 3 = 18. There are 13 Pods, so 5 are to be added.
2. The old ReplicaSet, being larger, comes first: 8 x 18 / 13 = 11.08, rounded to 11, so +3.
3. The new one: 5 x 18 / 13 = 6.92, rounded to 7, so +2.
4. 3 + 2 = 5, so no leftover.

The result is 11 old and 7 new Pods. Three of the five additions are healthy. Without proportional scaling, all five would run the broken version.

### Example 5: the quota is full

The namespace has a quota of 3 Pods, and `web` has 3 replicas with the defaults.

1. The Deployment controller creates the new ReplicaSet with 1 replica. This works, because a ReplicaSet is not a Pod.
2. The ReplicaSet controller tries to create the Pod. Admission rejects it with HTTP 403.
3. The ReplicaSet gets a `FailedCreate` event, which begins with `Error creating: pods "web-<hash>-..." is forbidden: exceeded quota`, and the condition `ReplicaFailure`. The Deployment copies the condition.
4. The old Pods stay, because `maxUnavailable` is 0. Nothing can move.

The retries of the ReplicaSet controller start at 5 milliseconds and double after each failure, up to 1000 seconds. If the quota was blocked for a long time, raising it does not help at once: the next try can be almost 17 minutes away. Any change to the ReplicaSet or its Pods triggers a new attempt immediately. A changed annotation on the Deployment is enough, because it is copied to the ReplicaSet. (My derivation from the workqueue's default rate limiter and `sync.go`.)

## Good practice

**Documented:**

- Use a Deployment, not a bare ReplicaSet or bare Pods, for stateless services (ReplicaSet page).
- Do not let the selectors of two controllers overlap (Deployment page).
- Leave `spec.replicas` out of the manifest when an HPA manages it (Deployment and HPA pages).
- Keep the Deployment's name a valid DNS label, because it becomes part of Pod names and hostnames. The API server warns if it is not.

**Rules of thumb**, with the reason and a way to test:

- **Always define a readiness probe.** Without one, the safety stop does not exist. Test: roll out a version whose `/ready` always fails. The rollout must stop.
- **Set `minReadySeconds` to 10-30 for services.** It catches early crashes at the price of a slower rollout. Test: deploy a version that exits after five seconds, with and without the setting.
- **Set `progressDeadlineSeconds` to about twice the slowest normal step.** The default of ten minutes is long for a pipeline that waits. Measure the time from Pod creation to availability, including a cold image pull.
- **Let the pipeline wait** with `kubectl rollout status --timeout=...` and act on the exit code. `kubectl apply` reports success before anything has started.
- **Use at least two replicas** for anything that must stay up. One replica survives a rollout through the surge, but not a node failure.
- **Use unique image tags or digests**, so that every version is a real template change and a rollback brings back the same bits ([[09 - Image and Supply Chain Security]]).
- **Make neighbouring versions compatible.** Old and new run side by side in every rolling update. Split a breaking schema change into several releases ([[11 - Designing Applications for Kubernetes]]).
- **Leave headroom for the surge** in quotas and node capacity.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Rollout stops, new Pods in `ImagePullBackOff` | Wrong tag, or no access to the registry | Correct the image, or `undo` |
| Rollout stops, new Pods in `CrashLoopBackOff` | The new version or its configuration is broken | `kubectl logs --previous`, then fix or `undo` |
| Rollout stops, new Pods run but are not ready | The readiness probe fails: wrong path or port, or a missing dependency | Read the Pod's events, fix the probe or the application |
| New Pods `Pending`, `maxUnavailable` is 0 | No room for the surge Pod: capacity, anti-affinity or `hostPort` | Allow `maxUnavailable: 1`, or add capacity |
| New ReplicaSet has fewer Pods than desired, and none is visible as failing | Creation rejected: quota, Pod Security, LimitRange or a webhook | Read `ReplicaFailure` and the events of the ReplicaSet |
| New Pod `ContainerCreating`, volume in use elsewhere | `ReadWriteOnce` volume with a rolling update | `Recreate`, or a StatefulSet |
| `kubectl apply` works, but no Pod changes | Deployment is paused, or the template did not change | Check `spec.paused`. Use a new tag, or `rollout restart` |
| All Pods replaced by a version that crashes a little later | No meaningful readiness probe, `minReadySeconds: 0` | Add both |
| Rolled back, but the bad version returned | The manifest in Git still has it | Revert in Git |
| Replica count jumps at every deployment | `spec.replicas` in the manifest fights the HPA | Remove it, using the documented migration |
| `Recreate` rollout hangs with no new Pods | An old Pod is still terminating, often on an unreachable node | Find that Pod, then resolve the node or finalizer |
| `spec.selector` update rejected as immutable | Selectors cannot change in `apps/v1` | Create a new Deployment beside the old one, then switch |
| More Pods than `replicas + maxSurge` | Terminating Pods are not counted | Expected. Shorten the shutdown, or plan capacity for it |

## Debugging

### A fixed order

Go down the layers, and stop at the first one that shows an error:

```text
kubectl -n shop rollout status deployment/web --timeout=60s
kubectl -n shop describe deployment web
kubectl -n shop get rs -l app=web
kubectl -n shop describe rs <new ReplicaSet>
kubectl -n shop get pods -l app=web -L pod-template-hash
kubectl -n shop describe pod <new Pod>
```

1. **Deployment:** is it paused? What do the *reasons* of the conditions say? `describe` names the old and new ReplicaSets.
2. **ReplicaSets:** compare `DESIRED`, `CURRENT` and `READY`. This table tells you where to go next:

| New ReplicaSet | The problem is |
|---|---|
| Does not exist | In the Deployment: paused, template unchanged, `ReplicaSetCreateError`, or the controller manager is down |
| `CURRENT` lower than `DESIRED` | In Pod creation: read the events of the ReplicaSet |
| `READY` lower than `CURRENT` | In the Pods: scheduling, image, start or probe |
| All ready, but old Pods remain | In availability: `minReadySeconds` is still running |

3. **Pods:** the hash column shows which version each belongs to. From here, continue with [[04 - Troubleshooting Workloads]].

### Reading `kubectl rollout status`

The messages come from kubectl and are derived from the counters:

| Message | Meaning |
|---|---|
| `Waiting for deployment spec update to be observed...` | The controller has not processed the change yet. If this lasts, check the controller manager |
| `... 1 out of 3 new replicas have been updated...` | `updatedReplicas` is below `replicas` |
| `... 1 old replicas are pending termination...` | Old replicas are not scaled down yet, usually because new ones are not available |
| `... 2 of 3 updated replicas are available...` | Waiting for readiness or `minReadySeconds` |
| `error: deployment "web" exceeded its progress deadline` | The exit code is not 0 |
| `deployment "web" successfully rolled out` | Complete. Old Pods may still be *terminating* |

For a paused Deployment with a changed template, the command keeps waiting without a hint. Press Ctrl-C and look at the `Progressing` condition.

### Events and where they are

| Object | Reason | Message pattern |
|---|---|---|
| Deployment | `ScalingReplicaSet` | `Scaled up replica set X from 0 to 1` |
| Deployment | `ReplicaSetCreateError` | `Failed to create new replica set "X": ...` |
| ReplicaSet | `SuccessfulCreate`, `SuccessfulDelete` | `Created pod: X`, `Deleted pod: X` |
| ReplicaSet | `FailedCreate`, `FailedDelete` | `Error creating: ...`, `Error deleting: ...` |

Events expire ([[03 - Events, Audit Logs and Tracing]]). For an old problem, use the conditions, which stay.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Scale-down order | The ReplicaSet page lists four rules, uses the creation time, and calls the last choice random | There are more rules. Not-ready Pods go before the deletion cost is considered, ready time comes before creation time, restarts count, and the last tie is broken by UID (`pkg/controller/controller_utils.go`, `ActivePodsWithRanks`) | A high deletion cost does not protect a Pod that is not ready |
| Overlapping selectors | The Deployment page says that a Deployment thinks it created other matching Pods, and that controllers fight | ReplicaSets of a Deployment also select on `pod-template-hash`, and objects with another controller are ignored (`sync.go`, `controller_ref_manager.go`) | Two such Deployments do not usually delete each other's Pods. Follow the docs anyway: Services, PDBs and HPAs still mix the Pods up |
| `pod-template-hash` on adopted ReplicaSets | The label is added to every ReplicaSet that a Deployment creates or adopts | It is added only on creation (`sync.go`, `getNewReplicaSet`) | An adopted ReplicaSet can lack the label. Do not rely on it there |
| Cleanup of old ReplicaSets | It starts only after the Deployment is complete | It also runs while the Deployment is paused (`sync.go`, `sync`) | Pausing does not protect old revisions beyond the limit |
| Rollback event | A `DeploymentRollback` event is generated by the controller | `kubectl rollout undo` patches the template itself (`kubectl/pkg/polymorphichelpers/rollback.go`). The controller only emits this event for a deprecated annotation (`rollback.go`) | Do not alert on this event. Look at the revision annotation or the audit log |
| Scaling events | Examples show `Scaled up replica set X to 3` | The text is `Scaled up replica set X from 0 to 3` (`sync.go`) | Adjust any log or event matching |
| `READY` column | The number of replicas *available* to your users | It prints `readyReplicas` (`pkg/printers/internalversion/printers.go`) | With `minReadySeconds`, `READY` and `AVAILABLE` differ |

## Checklist

- [ ] The readiness probe fails when the application cannot serve.
- [ ] `minReadySeconds` is set, and `progressDeadlineSeconds` is longer than the slowest step.
- [ ] `maxSurge` and `maxUnavailable` were computed for the *real* replica count, including rounding.
- [ ] Quota and nodes have room for the surge and for terminating Pods.
- [ ] No other workload in the namespace has Pods that match the selector.
- [ ] Every release has its own image tag or digest.
- [ ] `spec.replicas` is absent from the manifest if an HPA is used.
- [ ] The pipeline waits for `kubectl rollout status` and handles a failure.
- [ ] Somebody or something is alerted on `ProgressDeadlineExceeded`.
- [ ] Old and new versions can run side by side, or the strategy is `Recreate`.
- [ ] The rollback path covers configuration and Git, not only `rollout undo`.

## Try it yourself

All of these need a throwaway cluster that you can afford to break.

1. **Watch the arithmetic.** Goal: predict each step of a rollout before you see it. Take 4 replicas with the defaults, write down the expected sizes of both ReplicaSets, then update the image while you watch the ReplicaSets. Observe where reality takes smaller steps than your table, and why.
2. **Break a rollout safely.** Goal: see the safety stop. Roll out an image tag that does not exist, with a short `progressDeadlineSeconds`. Observe the counters, how the conditions change over time, and what the exit code of `kubectl rollout status` is. Then scale the Deployment up during the stuck state and explain the distribution.
3. **Release and adopt.** Goal: understand ownership. Change a label of one Pod of a Deployment so that it leaves its ReplicaSet. Observe its `ownerReferences`, the replacement, and the Service's endpoints. Then restore the label and predict which Pod disappears before you look.
4. **Follow the revisions.** Goal: see that history is made of ReplicaSets. Make three releases, roll back to the first, and compare the revision annotations before and after.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Deployments: `/docs/concepts/workloads/controllers/deployment/`
- ReplicaSet: `/docs/concepts/workloads/controllers/replicaset/`
- Update a Deployment Without Downtime: `/docs/tasks/run-application/update-deployment-rolling/`
- Managing Workloads: `/docs/concepts/workloads/management/`
- Deploy a Release Using a Canary Deployment: `/docs/tutorials/stateless-application/canary-deployment/`
- Disruptions: `/docs/concepts/workloads/pods/disruptions/`
- Horizontal Pod Autoscaling: `/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-2185: Random Pod Selection on ReplicaSet Downscale
- KEP-2255: ReplicaSet Pod Deletion Cost
- KEP-3973: Consider Terminating Pods in Deployments
- KEP-5882: Deployment Pod Replacement Policy (a proposal, not in v1.38.0)

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/controller/deployment/`: `deployment_controller.go`, `sync.go`, `rolling.go`, `recreate.go`, `progress.go`, `rollback.go`, `util/deployment_util.go`
- `pkg/controller/replicaset/replica_set.go` and `replica_set_utils.go`
- `pkg/controller/controller_utils.go` (deletion order, hash, events) and `pkg/controller/controller_ref_manager.go` (adoption and release)
- `pkg/apis/apps/v1/defaults.go`, `pkg/apis/apps/validation/validation.go`, `pkg/registry/apps/deployment/strategy.go`
- `staging/src/k8s.io/api/apps/v1/types.go`
- `staging/src/k8s.io/kubectl/pkg/polymorphichelpers/`: `rollback.go`, `rollout_status.go`, `objectrestarter.go`
- `staging/src/k8s.io/client-go/util/workqueue/default_rate_limiters.go` (retry delays)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. Why does a Deployment add `pod-template-hash` to the *selector* of each ReplicaSet, and not only to the labels?
2. A Deployment has 8 replicas and default settings. How many Pods may exist at most, and how many must stay available?
3. A rollout is stuck, yet `Available` is `True`. How is that possible, and which condition should you alert on?
4. What does Kubernetes do when `progressDeadlineSeconds` is exceeded?
5. You run `kubectl rollout undo`, and an hour later the bad version is back. What happened?
6. A PDB says `minAvailable: 100%`. Can a rolling update with `maxUnavailable: 1` still remove a Pod?
7. Why does the controller spread new replicas over old and new ReplicaSets when you scale during a rollout?
8. A single-replica Deployment with a `ReadWriteOnce` volume hangs on every update. Why, and what would you change?

> [!success]- Answers
> 1. All versions share the labels of the Deployment. Without the hash in the selector, the ReplicaSet of one version would match the Pods of the others.
> 2. `maxSurge` is 25% of 8 = 2, and `maxUnavailable` is 2. So at most 10 Pods (plus terminating ones), and at least 6 available.
> 3. The old Pods still meet the minimum availability. Alert on `Progressing` with the status `False` and the reason `ProgressDeadlineExceeded`.
> 4. It sets the condition, and nothing else. It does not roll back, and it keeps trying.
> 5. `undo` changed only the live object. The manifest still contained the bad version, and the next apply or GitOps sync restored it.
> 6. Yes. A PDB limits the Eviction API. The ReplicaSet controller deletes Pods directly, without that API.
> 7. To limit the risk. If the new version is broken, putting all additional Pods there would add no working capacity.
> 8. The defaults give `maxSurge` = 1 and `maxUnavailable` = 0. The new Pod waits for the volume, which the old Pod holds on another node, and the old Pod waits for the new one. Use `Recreate`, or a StatefulSet.

**Next:** [[05 - StatefulSets]]
