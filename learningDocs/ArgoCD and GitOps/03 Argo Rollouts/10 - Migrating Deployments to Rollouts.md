#argocd #rollouts #progressive-delivery #manifests

# Migrating Deployments to Rollouts

> [!abstract] What you will learn
> - The two migration paths the Argo Rollouts docs describe: converting a Deployment manifest into a Rollout, or keeping the Deployment and referencing it with `workloadRef`.
> - How `workloadRef` works in the controller at v1.10.2: which kinds it accepts, how the pod template and selector are resolved, and how the `rollout.argoproj.io/workload-generation` annotation tracks changes.
> - What `scaleDown: never`, `onsuccess` and `progressively` do to the Deployment, the exact formula for progressive scaling, and why all of them act only on the first revision.
> - How to migrate without downtime when Argo CD manages both objects: sync order, pruning, `replicas` drift, HPAs and Services.
> - How to go back from a Rollout to a Deployment.
> - The failure modes of a migration and how to see them.

## The problem

Asha's `guestbook` runs as a Deployment with ten replicas, behind a Service, autoscaled by an HPA, synced by Argo CD. The team wants canaries. The obvious change, replacing `kind: Deployment` with `kind: Rollout`, is not a change to one object: to Kubernetes it is a new object of a new kind. The Deployment's pods are not handed over. If the Deployment disappears before the Rollout's pods are ready, users see errors.

The migration page warns about exactly this: "When migrating a Deployment which is already serving live production traffic, a Rollout should run next to the Deployment before deleting the Deployment or scaling down the Deployment. **Not following this approach might result in downtime**." (`docs/migrating.md` at v1.10.2). This chapter turns that warning into a procedure, with the controller code behind each step and the Argo CD details that the page does not cover.

## Two paths

```mermaid
flowchart TD
    D["Deployment serving traffic"] --> Q{"Keep the Deployment as the source of the pod template?"}
    Q -->|"no"| C["Path A: convert, new Rollout manifest with the same template"]
    Q -->|"yes"| W["Path B: Rollout with workloadRef to the Deployment"]
    C --> S1["Run Rollout and Deployment side by side"]
    S1 --> S2["Delete the Deployment once the Rollout is Healthy"]
    W --> S3["Controller scales the Deployment down: never, onsuccess or progressively"]
    S3 --> S4["Future template changes are made in the Deployment"]
```

| | Path A: convert | Path B: `workloadRef` |
|---|---|---|
| Where the pod template lives afterwards | In the Rollout | In the Deployment (scaled to 0) |
| Manifest change | `apiVersion`, `kind`, and `strategy` | A new, small Rollout; the Deployment stays |
| Who removes the old pods | You (delete or scale the Deployment) | The controller, if `scaleDown` says so |
| Tooling that edits Deployments (Helm charts, image updaters, policies) | Must learn the Rollout kind | Keeps working on the Deployment |
| Reverting to a Deployment later | Convert back | Scale the Deployment up, the Rollout down |
| Extra moving parts | None | A reference the controller must resolve, a scaled-to-zero Deployment, a generation annotation |

### Path A: convert the manifest

The docs list three edits: `apiVersion: apps/v1` becomes `argoproj.io/v1alpha1`, `kind: Deployment` becomes `kind: Rollout`, and `strategy.rollingUpdate` or `recreate` is replaced with `strategy.canary` or `strategy.blueGreen`. Everything else in a Deployment spec has a Rollout equivalent with the same name: `replicas` (default 1), `selector`, `template`, `minReadySeconds`, `revisionHistoryLimit` (default 10), `progressDeadlineSeconds` (default 600) and `paused`.

| Deployment | Rollout |
|---|---|
| `strategy.type: RollingUpdate` with `maxSurge`/`maxUnavailable` | `strategy.canary` with no `steps` and the same `maxSurge`/`maxUnavailable` (defaults 25%), which behaves as a rolling update ([[04 - Canary Deployments]]) |
| `strategy.type: Recreate` | No equivalent; a Rollout always runs old and new pods side by side at some point |
| `kubectl rollout restart` | `kubectl argo rollouts restart`, which evicts pods instead of creating a new ReplicaSet ([[09 - Operating Rollouts]]) |
| `kubectl rollout undo` | `kubectl argo rollouts undo`, or a Git revert ([[09 - Operating Rollouts]]) |
| HPA `scaleTargetRef` to the Deployment | HPA `scaleTargetRef` to the Rollout (`apiVersion: argoproj.io/v1alpha1`, `kind: Rollout`) |

> [!warning] Integer versus string surge values
> Kubernetes accepts only percentages as string values for a Deployment's `maxSurge` and `maxUnavailable`. Argo Rollouts accepts any string and reads it as a percentage, with or without `%` ([[04 - Canary Deployments]]). When copying a strategy, write pod counts as integers.

A converted Rollout is created as a new object. On its very first reconcile there is no stable ReplicaSet, so `shouldFullPromote` in `rollout/sync.go` returns "Initial deploy": steps are skipped and the Rollout scales straight to `replicas`. Its pods carry the same labels as the Deployment's, so a Service selecting those labels sends traffic to both sets as soon as the Rollout's pods are ready. The Deployment's ReplicaSet controller does not touch them: its selector includes the Deployment's `pod-template-hash`, and the Rollout's ReplicaSets have a controller owner reference to the Rollout, so neither controller adopts the other's objects.

### Path B: reference the Deployment with `workloadRef`

The Rollout leaves `template` empty and points at the Deployment:

```yaml
# not-validated: fragment of a Rollout spec
spec:
  workloadRef:
    apiVersion: apps/v1
    kind: Deployment
    name: guestbook
    scaleDown: onsuccess
```

The docs describe the three `scaleDown` options as "`never`: the Deployment is not scaled down", "`onsuccess`: the Deployment is scaled down after the Rollout becomes healthy", and "`progressively`: as the Rollout is scaled up the Deployment is scaled down". To change the application later, "the change should be made to the Pod template field of the Deployment".

## How `workloadRef` works

### Resolution

On every reconcile, `newRolloutContext` in `rollout/controller.go` calls the template resolver (`informerBasedTemplateResolver.Resolve` in `rollout/templateref.go`):

1. If `workloadRef` is unset, it removes any stale workload-generation annotation and returns.
2. The Rollout's own `template` must be empty, otherwise: "template must be empty for workload reference rollout".
3. The referenced kind must be one of three (`infoByGroupKind`): `apps/Deployment` and `apps/ReplicaSet` (template at `spec.template`, selector at `spec.selector`) or core `PodTemplate` (template at `template`, no selector). Anything else: "workload of type %s/%s is not supported".
4. The object is read from a dynamic informer started on first use for that kind (resync 5 minutes, one minute to sync).
5. The pod template is copied into the in-memory Rollout (`SetResolvedTemplate`). If the Rollout has no `selector`, the workload's selector is used too (`SetResolvedSelector`). Both copies are marked as resolved and are stripped again when the Rollout is serialized (`RolloutSpec.MarshalJSON`), so they are never written back to the API server.
6. The workload's `metadata.generation` is written into the Rollout annotation `rollout.argoproj.io/workload-generation`.

If resolution fails, for example because the Deployment does not exist, the controller sets the `InvalidSpec` condition with the error on `spec.workloadRef` (`validation.InvalidWorkloadRef`), and the Rollout becomes `Degraded`.

### Change detection

The informer for the referenced kind has handlers for add, update and delete (`updateRolloutsReferenceAnnotation`). When the Deployment changes, the handler finds every Rollout that references it through an index keyed by `apiVersion/kind/namespace/name`, and merge-patches the Rollout's `rollout.argoproj.io/workload-generation` annotation to the Deployment's new generation. That patch triggers a Rollout reconcile, which resolves the new template and, if it differs, starts a canary or blue-green update exactly as if the Rollout's own template had changed.

When the controller persists status (`persistRolloutStatus` in `rollout/sync.go`), it copies the annotation's value into `status.workloadObservedGeneration`. Argo CD's Rollout health check compares the two and reports `Progressing`, "Waiting for rollout spec update to be observed", until they match ([[08 - Rollouts with Argo CD]]). The docs phrase it as the controller patching "the spec of rollout object with an annotation"; the annotation is in `metadata`, not `spec`.

### Scaling the Deployment down

`scaleDown` is a plain string with no schema enum, compared with the constants `never`, `onsuccess` and `progressively` (`pkg/apis/rollouts/v1alpha1/types.go`). The scaling itself is `scaleDeployment` in `rollout/scale_utils.go`, which reads and updates a **Deployment** by name.

| `scaleDown` | Code | Behaviour |
|---|---|---|
| `never` or unset | No branch | The Deployment keeps its replicas; you scale it yourself |
| `onsuccess` | `promoteStable` in `rollout/sync.go` | When the Rollout's ReplicaSet is revision 1 and the Rollout phase is `Healthy`, the Deployment is scaled to 0 |
| `progressively` | `reconcileNewReplicaSet` in `rollout/replicaset.go` | While revision 1 is not yet `Healthy`, the Deployment is scaled to `spec.replicas − status.readyReplicas` of the Rollout (never below 0); once `Healthy`, to 0 |

The progressive formula moves capacity one ready pod at a time: the unit test `TestScaleDownProgressively` in `rollout/replicaset_test.go` expects a Deployment at 5 to go to 2 when a 5-replica Rollout has 3 ready pods, and a Deployment at 0 to go back up to 4 when only 1 Rollout pod is ready. That second case is the safety net: if the Rollout's pods stop being ready during the migration, the Deployment is scaled back up.

> [!warning] Scale-down happens only on revision 1
> Both branches check that the Rollout's new ReplicaSet is revision 1. The code comment in `reconcileNewReplicaSet` says progressive scaling "is designed for one-time migration" and that if the initial rollout "fails and users fix the issue causing a new revision (revision 2+), the deployment will never be scaled down", adding that this "matches the behavior of scaleDown: onSuccess". If the first Rollout revision does not become healthy, scale the Deployment down by hand after fixing it.

> [!warning] Use the exact lowercase values
> `scaleDown: onSuccess` (camel case, as the same code comment spells it) matches no constant and behaves like `never`; nothing reports the mistake. Write `onsuccess` or `progressively`.

`scaleDown` only works with `kind: Deployment`, because `scaleDeployment` always calls the Deployments API. For a `ReplicaSet` or `PodTemplate` reference, leave `scaleDown` unset and manage the referenced object's replicas yourself. The controller's ClusterRole grants `get`, `list`, `watch` and `update` on `deployments` and `podtemplates` for this purpose (`manifests/role/argo-rollouts-clusterrole.yaml`, "deployments and podtemplates read access needed for workload reference support").

## Migrating under Argo CD

When Argo CD manages both objects, three of its behaviours shape the procedure: it prunes resources removed from Git, it reverts drift with self-heal, and it applies all changes of one commit in one sync ([[07 - Automated Sync, Self-Heal and Prune]]).

### Path B with Argo CD, step by step

1. **Retarget autoscaling first.** Point the HPA's `scaleTargetRef` at the Rollout (the Rollout's `/scale` subresource works like a Deployment's, [[09 - Operating Rollouts]]). An HPA left on the Deployment would fight the controller's scale-down; the code comment in `reconcileNewReplicaSet` mentions scaling the Deployment to 0 "to prevent external controllers (HPA/KEDA) from interfering".
2. **Tell Argo CD to ignore the Deployment's replicas.** Add `ignoreDifferences` on `apps/Deployment` `/spec/replicas` with `RespectIgnoreDifferences=true`. Otherwise, when the Rollouts controller scales the Deployment to 0, Argo CD sees drift and self-heal scales it back up. Because the controller scales the Deployment only during revision 1, the Deployment would then stay at full size for good, doubling the pods.
3. **Add the Rollout** with `workloadRef`, `scaleDown: onsuccess` or `progressively`, its Services if it needs `canaryService`/`stableService`, and leave the Deployment's `replicas` as it is in this commit. Do not set the Deployment to `replicas: 0` in the same commit: the docs' example does that, which removes the Deployment's pods immediately while the Rollout's pods are still starting.
4. **Watch the first revision.** The Rollout scales to `replicas` at once ("Initial deploy"); with `progressively` the Deployment shrinks as Rollout pods become ready, with `onsuccess` it drops to 0 once the Rollout is `Healthy`.
5. **Make Git match.** Set the Deployment's `replicas: 0` in Git (or remove it, keeping the ignore rule) so a later removal of the ignore rule does not scale it back up.
6. **From now on,** change the image and pod spec in the Deployment's template. The Rollout runs its steps for each change.

### Path A with Argo CD

1. Add the Rollout next to the Deployment in Git, with the same template and labels, a strategy, and the HPA retargeted. Sync. Both run; the Service balances across both.
2. When the Rollout is `Healthy`, remove the Deployment from Git. With `prune: true` Argo CD deletes it in the next sync. With pruning off, the Application shows the Deployment as requiring pruning until you prune it.
3. If you must change kind and remove the Deployment in a single commit, put `argocd.argoproj.io/sync-options: Prune=false` on the Deployment in the commit before, then delete it by hand once the Rollout is healthy ([[05 - Sync Options]]).

> [!danger] One commit that swaps the kind causes an outage window
> Renaming `kind: Deployment` to `kind: Rollout` in Git and syncing with `prune: true` deletes the Deployment and creates the Rollout in the same operation. The Deployment's pods terminate while the Rollout's pods are still pulling images and passing readiness probes. Use two commits, or `Prune=false`.

### Services during migration

The migration page notes that strategies which manage Service selectors switch production traffic to the Rollout's pods "only when the required number of Pod is running and healthy". In the code, a Service that the controller has not managed before (no `argo-rollouts.argoproj.io/managed-by-rollouts` annotation) is only switched once the target ReplicaSet is fully available (`ensureSVCTargets` in `rollout/service.go`, [[04 - Canary Deployments]]). The page also suggests a temporary Service or Ingress to test the Rollout before pointing it at production Services.

If the Rollout's `stableService` (or blue-green `activeService`) is the production Service, the controller adds `rollouts-pod-template-hash` to its selector, and from that moment the Deployment's pods no longer receive traffic through it. With `scaleDown: never`, they keep running unused until you scale them down.

## Going back to a Deployment

`docs/migrating.md` describes the reverse in two forms:

- **Converted Rollout:** change `apiVersion` and `kind` back, remove `strategy.canary` or `strategy.blueGreen` (and add a Deployment `strategy` if you want non-default rolling-update settings), and run the Deployment next to the Rollout before removing the Rollout. The same downtime warning applies.
- **`workloadRef` Rollout:** scale the Deployment up to the desired replicas, wait for its pods to be ready, then scale the Rollout to zero. Remove the Rollout once traffic is confirmed.

The Rollout's ReplicaSets are owned by the Rollout and are deleted with it; the Deployment's ReplicaSets are owned by the Deployment. Services that the controller modified keep the `rollouts-pod-template-hash` selector key it added until something resets them; with Argo CD, a sync re-applies the Service from Git, but with the default three-way diff an added key is not drift, so check the live selector and replace it explicitly if needed ([[08 - Rollouts with Argo CD]]).

## Example

Phase 1 of migrating `guestbook` with `workloadRef` under Argo CD: the existing Deployment stays as it is in Git, the HPA now targets the Rollout, the Rollout references the Deployment with progressive scale-down, and the Application ignores the Deployment's replicas.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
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
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
  revisionHistoryLimit: 5
  selector:
    matchLabels:
      app: guestbook
  workloadRef:
    apiVersion: apps/v1
    kind: Deployment
    name: guestbook
    scaleDown: progressively
  strategy:
    canary:
      maxSurge: 1
      maxUnavailable: 0
      steps:
        - setWeight: 10
        - pause:
            duration: 10m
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
  minReplicas: 10
  maxReplicas: 30
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
spec:
  project: guestbook
  source:
    repoURL: https://git.example.com/guestbook/deploy.git
    targetRevision: main
    path: prod
  destination:
    server: https://prod.example.com
    namespace: guestbook
  ignoreDifferences:
    - group: apps
      kind: Deployment
      name: guestbook
      jsonPointers:
        - /spec/replicas
    - group: argoproj.io
      kind: Rollout
      name: guestbook
      jsonPointers:
        - /spec/replicas
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - RespectIgnoreDifferences=true
```

What happens after the sync:

1. The Rollout resolves the Deployment's template and selector, annotates itself with the Deployment's generation, and creates its first ReplicaSet (revision 1). With no stable ReplicaSet yet, it targets all 10 replicas at once ("Initial deploy"). The Deployment's pods do not count against the Rollout's `maxSurge`, because that limit covers only the Rollout's own ReplicaSets (`CalculateReplicaCountsForBasicCanary` in `utils/replicaset/canary.go`), so expect up to 20 pods while the hand-over runs.
2. Each time Rollout pods become ready, `reconcileNewReplicaSet` sets the Deployment to `10 − readyReplicas`. Total capacity stays near 10 ready pods behind the `guestbook` Service, which selects `app: guestbook` on both.
3. When the Rollout is `Healthy`, the Deployment goes to 0. Argo CD ignores the replica difference, so self-heal leaves it alone. The Application is `Synced` and `Healthy`.
4. In phase 2, Ravi changes the Deployment's `replicas` in Git to 0. Later, Asha bumps the image in the Deployment's template; the Deployment's generation changes, the controller patches the Rollout's annotation, and a canary runs through the four steps.

Ignoring the Rollout's `/spec/replicas` keeps Argo CD from fighting the HPA ([[09 - Operating Rollouts]]).

> [!info] Built from
> `docs/migrating.md`, `docs/features/hpa-support.md` and `docs/features/specification.md` in `argo-rollouts` at v1.10.2, with behaviour checked against `rollout/templateref.go`, `rollout/replicaset.go`, `rollout/sync.go` and `rollout/scale_utils.go`; the Argo CD parts from `docs/user-guide/diffing.md` and `docs/user-guide/sync-options.md` in `argo-cd` at v3.6.3. The Rollout and Application were validated against the v1.10.2 and v3.6.3 CRDs.

## Under the hood

In the order the code runs for a `workloadRef` Rollout:

1. **Controller start.** `NewInformerBasedWorkloadRefResolver` (`rollout/templateref.go`) adds the `byTemplateRef` index to the Rollouts informer, keyed by `refKey` (`<apiVersion>/<kind>/<namespace>/<name>`).
2. **Reconcile.** `newRolloutContext` (`rollout/controller.go`) calls `c.refResolver.Resolve(rollout)`. `getInformer` lazily creates a dynamic informer for the workload's GroupVersionKind (`newInformerForGVK`, which looks up the resource name through discovery) and waits up to a minute for it to sync. `Resolve` copies template and selector, sets the generation annotation, and on error `createInvalidRolloutCondition` records `InvalidSpec`.
3. **Validation.** `ValidateRolloutSpec` (`pkg/apis/rollouts/validation/validation.go`) skips the selector requirement when `workloadRef` is set and validates the resolved pod template like any other.
4. **ReplicaSet management** proceeds as for a normal Rollout; the strategy never sees the difference.
5. **Scale-down.** `reconcileNewReplicaSet` applies `progressively` for revision 1; `promoteStable` applies `onsuccess` for revision 1 when `Healthy`. Both call `scaleDeployment`, which logs "Scaling deployment %s to %d replicas".
6. **Status.** `persistRolloutStatus` writes `status.workloadObservedGeneration` from the annotation (or clears it when the template is not resolved from a reference).
7. **Workload changes.** The dynamic informer's handlers call `updateRolloutsReferenceAnnotation`, which looks up referencing Rollouts through the index and patches the annotation if the generation changed, logging "Cannot update the workload-ref/annotation for %s/%s: %v" on failure.

The plugin follows the reference too: `kubectl argo rollouts undo` patches the referenced Deployment, ReplicaSet or PodTemplate instead of the Rollout (`undoWorkloadRef` in `pkg/kubectl-argo-rollouts/cmd/undo/undo.go`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Errors for a minute or two during migration | The Deployment was removed or scaled to 0 before the Rollout's pods were ready (kind swap in one commit, or `replicas: 0` in the same commit) | Two-phase migration; `Prune=false` on the Deployment; `scaleDown: progressively` |
| Rollout `Degraded`, `InvalidSpec` on `spec.workloadRef` | Deployment missing or misnamed, unsupported kind, or a `template` set alongside `workloadRef` | Fix the reference; remove the Rollout's template |
| Deployment never scales down | `scaleDown` unset, `never`, or misspelled (`onSuccess`); first revision never became healthy; reference is not a Deployment | Use the exact value; scale it down by hand after fixing revision 1 |
| Deployment scales back up after the controller set it to 0 | Argo CD self-heal restoring `replicas` from Git, or an HPA still targeting the Deployment | `ignoreDifferences` on `/spec/replicas` with `RespectIgnoreDifferences=true`; retarget the HPA |
| Twice the pods forever | Deployment back at full size after revision 1, which the controller never revisits | Set Deployment `replicas: 0` in Git |
| Image change in the Rollout manifest has no effect | With `workloadRef`, the template comes from the Deployment | Change the Deployment's template |
| Argo CD shows the Rollout `Progressing` with "Waiting for rollout spec update to be observed" | `status.workloadObservedGeneration` behind the annotation: controller down or still reconciling | Check the controller; wait for the next reconcile |
| Basic canary weights look wrong during migration | The Service also selects the Deployment's pods, so traffic is shared with them | Expect it until the Deployment is at 0, or use `stableService`/`canaryService` |
| Converting back leaves a Service selecting a hash that no longer exists | The controller added `rollouts-pod-template-hash` to the selector | Replace the Service's selector explicitly |

## Debugging

- `kubectl get rollout guestbook -o jsonpath='{.metadata.annotations.rollout\.argoproj\.io/workload-generation} {.status.workloadObservedGeneration}'` should print the same number twice, equal to the Deployment's `metadata.generation`.
- `kubectl get rollout guestbook -o jsonpath='{.status.conditions}'` shows `InvalidSpec` with the resolver's message ("template must be empty for workload reference rollout", "workload of type … is not supported", or the not-found error).
- Controller log lines: "Scaling deployment %s to %d replicas", "Failed to scale deployment to 0 during progressive migration: %v", "Failed to scale deployment during progressive migration: %v", "Failed to fetch deployment %s: %s", "Cannot update the workload-ref/annotation for %s/%s: %v".
- `kubectl argo rollouts get rollout guestbook` shows revision 1 and its pods; `kubectl get deploy guestbook` shows the Deployment's replicas falling.
- In Argo CD, `argocd app diff guestbook` should show no difference on the Deployment's `spec.replicas` once the ignore rule is in place.

## When to use each path

| Situation | Use | Why |
|---|---|---|
| Plain manifests you control, one team | Path A, two commits | Simplest end state: one object, no reference |
| Helm charts, policies or image updaters that only understand Deployments | Path B | The Deployment stays the source of the template |
| Need to test a Rollout on real traffic before committing | Path B with `scaleDown: never`, then switch | Both run; nothing scales down until you decide |
| Large replica counts, no room for double capacity | Path B with `progressively` | Moves capacity pod by pod |
| `ReplicaSet` or `PodTemplate` as the template source | Path B without `scaleDown` | `scaleDown` only acts on Deployments |
| The workload cannot run two versions at once (singleton, exclusive lock) | Stay on a Deployment with `Recreate` | Rollouts always overlap versions |

## Sources

- `argo-rollouts` `docs/migrating.md`, `docs/features/hpa-support.md`, `docs/features/specification.md` at v1.10.2
- `argo-rollouts` `rollout/templateref.go` at v1.10.2: `infoByGroupKind`, `NewInformerBasedWorkloadRefResolver`, `refKey`, `Resolve`, `newInformerForGVK`, `updateRolloutsReferenceAnnotation`, `getInformer`
- `argo-rollouts` `rollout/controller.go` at v1.10.2: `newRolloutContext`
- `argo-rollouts` `rollout/replicaset.go` at v1.10.2: `reconcileNewReplicaSet`; `rollout/replicaset_test.go`: `TestScaleDownProgressively`
- `argo-rollouts` `rollout/sync.go` at v1.10.2: `promoteStable`, `persistRolloutStatus`, `shouldFullPromote`; `rollout/sync_test.go`: `TestScaleDownDeploymentOnSuccess`, `TestPersistWorkloadRefGeneration`
- `argo-rollouts` `rollout/scale_utils.go` at v1.10.2: `scaleDeployment`
- `argo-rollouts` `rollout/service.go` at v1.10.2: `ensureSVCTargets`
- `argo-rollouts` `utils/replicaset/canary.go` at v1.10.2: `CalculateReplicaCountsForBasicCanary`
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/types.go` at v1.10.2: `ObjectRef`, `ScaleDownNever`, `ScaleDownOnSuccess`, `ScaleDownProgressively`, `RolloutSpec.SetResolvedTemplate`, `RolloutSpec.MarshalJSON`
- `argo-rollouts` `pkg/apis/rollouts/validation/validation.go` at v1.10.2: `ValidateRolloutSpec`, `InvalidWorkloadRef`
- `argo-rollouts` `utils/annotations/annotations.go` at v1.10.2: `WorkloadGenerationAnnotation`
- `argo-rollouts` `pkg/kubectl-argo-rollouts/cmd/undo/undo.go` at v1.10.2: `undoWorkloadRef`
- `argo-rollouts` `manifests/role/argo-rollouts-clusterrole.yaml` and `manifests/crds/rollout-crd.yaml` at v1.10.2
- `argo-cd` `resource_customizations/argoproj.io/Rollout/health.lua` at v3.6.3: `isWorkloadGenerationObserved`
- `argo-cd` `docs/user-guide/diffing.md` and `docs/user-guide/sync-options.md` at v3.6.3

## Key takeaways

- Migration means running a Rollout next to the Deployment until the Rollout is healthy; replacing one with the other in a single step risks downtime.
- Converting is three edits plus a strategy choice; a canary without steps is the Rollout's rolling update.
- `workloadRef` resolves the template (and, if absent, the selector) from a Deployment, ReplicaSet or PodTemplate on every reconcile, and tracks changes through the `rollout.argoproj.io/workload-generation` annotation and `status.workloadObservedGeneration`.
- `scaleDown` acts only on Deployments, only for the Rollout's first revision, and only with the exact values `onsuccess` or `progressively`; `progressively` sets the Deployment to `replicas − readyReplicas`.
- Under Argo CD: retarget the HPA, ignore the Deployment's `replicas`, never zero the Deployment in the same commit, and set Git to match afterwards.

## Common misconceptions

- **"Changing `kind` migrates the pods."** The Rollout is a new object with new ReplicaSets and new pods.
- **"`workloadRef` makes the Rollout manage the Deployment's pods."** The Rollout creates its own pods from the Deployment's template; the docs say it "won't try to manage existing Deployment Pods".
- **"`scaleDown: onsuccess` keeps the Deployment at zero forever."** It acts once, on revision 1. Self-heal or an HPA can bring the Deployment back.
- **"With `workloadRef` I update the Rollout's image."** The template lives in the Deployment.
- **"The docs example is safe to apply to a live Deployment."** It sets the Deployment to `replicas: 0` immediately; apply that only after the Rollout is healthy.

## Self-check questions

1. A Rollout with `replicas: 8` and `scaleDown: progressively` has 5 ready pods on revision 1. What replica count does the controller set on the Deployment?
2. Why does Argo CD need an `ignoreDifferences` rule on the Deployment's `/spec/replicas` during a `workloadRef` migration, and what happens without it?
3. What three kinds can `workloadRef` reference, and which of them can `scaleDown` act on?
4. How does the Rollouts controller learn that the Deployment's template changed?
5. Why is the very first Rollout revision not subject to the canary steps?
6. You swap `kind: Deployment` for `kind: Rollout` in Git with automated prune on. What happens to traffic?

> [!success]- Answers
> 1. `8 − 5 = 3`. While revision 1 is not `Healthy`, `reconcileNewReplicaSet` sets the Deployment to `spec.replicas − status.readyReplicas`, never below zero.
> 2. The Rollouts controller scales the Deployment down; Git still says the original replica count, so Argo CD reports drift and self-heal scales it back up. The controller only scales the Deployment during revision 1, so after that the Deployment stays at full size, doubling the pods. With the ignore rule and `RespectIgnoreDifferences=true`, Argo CD neither reports nor reverts the change.
> 3. `apps/Deployment`, `apps/ReplicaSet` and core `PodTemplate`. `scaleDown` only works for Deployments, because `scaleDeployment` always calls the Deployments API.
> 4. A dynamic informer on the referenced kind calls `updateRolloutsReferenceAnnotation` on every change; it patches the Rollout's `rollout.argoproj.io/workload-generation` annotation to the new generation, which triggers a reconcile that resolves the new template.
> 5. There is no stable ReplicaSet yet, so `shouldFullPromote` returns "Initial deploy" and the Rollout scales straight to `replicas`. Steps apply to updates from a stable version.
> 6. Argo CD deletes the Deployment (prune) and creates the Rollout in the same sync. The Deployment's pods terminate while the Rollout's pods start, so the Service has fewer or no ready endpoints for that window: an outage.

## Exercises

1. Read `Resolve` in `rollout/templateref.go` and list every error it can return. For each, write the `kubectl` command that shows it on a Rollout.
2. Plan a Path A migration for ten services managed by one ApplicationSet. Which commits, sync options and checks would you use so no service ever has zero ready endpoints?
3. Design an Argo CD Application for a `workloadRef` Rollout whose Deployment is rendered by a Helm chart you cannot change. Which fields need `ignoreDifferences`, and what is the end state of the chart's values?
4. Write a pre-merge check (pseudocode) that rejects a pull request which removes a Deployment and adds a Rollout with the same name in the same commit.

## What changed in your mental model?

Before: migrating to Rollouts is a search-and-replace on `kind`. After: it is a capacity hand-over between two independent controllers, where the old pods must keep serving until the new ones are ready. `workloadRef` makes the hand-over gradual and keeps the Deployment as the template source, but its automation is deliberately narrow: one revision, one kind, exact values. Argo CD's pruning and self-heal are the main risks, and they are controlled with commit ordering and diff rules.

## Can you explain this to a teammate?

A teammate plans to "just change the kind to Rollout" in Git on Friday afternoon. Explain in two minutes what will happen to traffic, and describe the two-commit alternative with `workloadRef`.

## Red-team this design

> The platform team migrates 40 services in one pull request: each Deployment gets a Rollout with `workloadRef` and `scaleDown: onSuccess`, the Deployments are set to `replicas: 0` "as in the docs example", HPAs still target the Deployments, and Argo CD auto-syncs with prune and self-heal and no `ignoreDifferences`.

What can go wrong?

> [!success]- Discussion
> - **`replicas: 0` in the same commit.** All 40 Deployments drop their pods at once while the Rollouts' pods are starting: a fleet-wide outage window.
> - **`onSuccess` is not a valid value.** It matches no constant, so the controller never scales anything; nothing reports it.
> - **HPAs on the Deployments.** They try to scale the Deployments back up, and the Rollouts get no autoscaling at all.
> - **No ignore rule.** Any replica change the controller or an HPA makes on a Deployment is reverted by self-heal, and the two controllers fight.
> - **One big pull request.** A single mistake hits every service. Migrate a few services first, verify, then batch.

## Common interview and system-design question

*"How would you migrate a fleet of production Deployments to a progressive delivery controller without downtime?"* A strong answer starts from capacity: the new controller creates new pods, so old and new must overlap until the new ones are ready. It compares converting manifests with referencing the existing Deployment, explains how the new controller learns about template changes, and how the old workload is scaled down (gradually, on success, or by hand). It addresses the GitOps tool: commit ordering, pruning, drift on replica counts, and autoscaler targets. Strong candidates plan a pilot, define rollback (scale the old workload up again), and note the cost of running double capacity during the hand-over.

## What to build next

You have finished the Argo Rollouts part. Continue with [[04 Argo Workflows/_landing]] for container-native pipelines, or revisit [[08 - Rollouts with Argo CD]] with your migration plan in mind.

**Next:** [[04 Argo Workflows/_landing]]
