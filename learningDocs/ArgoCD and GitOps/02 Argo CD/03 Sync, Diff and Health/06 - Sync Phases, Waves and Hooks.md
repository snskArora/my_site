#argocd #app-controller #sync #health

# Sync phases, waves and hooks

> [!abstract] What you will learn
> - How gitops-engine turns one sync into an ordered list of tasks: by phase (`PreSync`, `Sync`, `PostSync`, `SyncFail`), then wave, then kind, then name, and how Namespaces and CRDs are pulled forward.
> - How a sync advances one wave at a time across many controller passes, what "wait for healthy" really means, and why the last wave is not waited on.
> - What a hook is (`argocd.argoproj.io/hook`), how hook objects are named, created, tracked with a finalizer and judged by their health, and when hooks do not run at all.
> - The three delete policies and the trap that they follow the result of the whole operation, not of the individual hook.
> - How pruning is ordered (reversed waves, `PruneLast`) and how `SyncFail` hooks and termination behave.
> - How Helm hook annotations map onto Argo CD phases, and where `PreDelete` and `PostDelete` hooks fit.
> - Where all of this lives in `gitops-engine/pkg/sync` and `controller/sync.go` at v3.6.3.

## The problem

`kubectl apply -f dir/` sends everything at once and leaves ordering to Kubernetes' eventual consistency. That works until it does not. A database schema must be migrated before the new pods start. A custom resource cannot be created before its CRD (CustomResourceDefinition, the object that registers a new resource type with the API server) exists. An operator must be running and healthy before you create the resources it manages. A smoke test should run only after the new version is up, and a failure should notify someone and clean up.

Argo CD answers with three tools that work together. **Phases** split a sync into before, during, after and on-failure stages. **Waves** order objects within a phase and make Argo CD wait for each group to be healthy before starting the next. **Hooks** are objects, usually Jobs, that are not part of the application's steady state but run at a chosen phase and wave, and whose success or failure decides whether the sync goes on.

This chapter explains the scheduling algorithm exactly as gitops-engine implements it. Options that change how each object is written (replace, server-side apply, prune confirmation) are in [[05 - Sync Options]]. Health rules, which decide when a wave is "done", are in [[09 - Health Assessment and Lua Health Checks]]. How the controller schedules operation passes is in [[05 - The Application Controller]].

## Ordering: phase, wave, kind, name

When an operation starts or resumes, gitops-engine's `getSyncTasks` builds one **task** per object and phase: every non-hook manifest in the `Sync` phase, each hook in each phase it names, and a prune task (target missing, live present) for every extraneous tracked object. `syncTasks.Less` then sorts them:

1. **Phase**: `PreSync` (-1), `Sync` (0), `PostSync` (1), `SyncFail` (2), from `syncPhaseOrder`.
2. **Wave**: the integer in `argocd.argoproj.io/sync-wave`. If it is missing or not an integer, `syncwaves.Wave` falls back to `helm.sh/hook-weight`, then to 0. Negative waves are allowed.
3. **Kind**: a fixed list copied from Helm's kind sorter, starting `Namespace`, `NetworkPolicy`, `ResourceQuota`, `LimitRange`, `PodSecurityPolicy`, `PodDisruptionBudget`, `ServiceAccount`, `Secret`, `ConfigMap`, ..., `CustomResourceDefinition`, RBAC kinds, `Service`, workloads, `Job`, `CronJob`, `IngressClass`, `Ingress`, `APIService`. Kinds not in the list, meaning all custom resources, sort after every listed kind.
4. **Name**, alphabetically.

Two dependency fixes run after sorting (`syncTasks.Sort` calling `adjustDeps`):

- A `Namespace` task is moved in front of the first task whose object lives in that namespace, and **takes that task's phase and wave**.
- A CRD task is moved in front of the first custom resource of its group and kind, again taking that task's phase and wave.

So a Namespace you put in wave 5 is created in wave 0 if a wave-0 object needs it. Waves cannot accidentally order a namespace or CRD after its users.

```mermaid
flowchart LR
    subgraph PRE["PreSync phase"]
        P1["wave -1: Secret hook"] --> P2["wave 0: migration Job hook"]
    end
    subgraph SYNC["Sync phase"]
        S0["wave 0: ConfigMap, Service, Deployment"] --> S1["wave 1: Ingress"]
        S1 --> SL["PruneLast wave: deletions"]
    end
    subgraph POST["PostSync phase"]
        Q1["wave 0: smoke-test Job hook"]
    end
    PRE --> SYNC --> POST
    SYNC -.->|"any task fails"| FAIL["SyncFail phase hooks"]
    PRE -.->|"any task fails"| FAIL
    POST -.->|"any task fails"| FAIL
```

### Pruning order

Deleting in creation order would remove a CRD before its custom resources, or a namespace before the objects in it. So `getSyncTasks` **reverses the waves of prune tasks**: it collects the distinct waves that contain prune tasks, sorts them, and swaps them symmetrically (lowest with highest, and so on inward). Prune tasks in wave 5 run in wave -1, and the other way round. The swap only touches prune tasks, so they run alongside whatever creates are in their new wave. Within a wave, `runTasks` deletes before it creates.

`PruneLast=true` (application-wide, or on the live object) overrides that: the prune task's wave becomes one more than the highest `Sync`-phase wave, so it runs after everything else in the `Sync` phase is applied and healthy. The docs add that if pruning in a wave fails, the operation fails and later waves are not processed.

## How a sync advances

A sync is not one function call. Each time the controller processes the operation (see [[05 - The Application Controller]]), `SyncAppState` re-compares the application at the pinned revision, rebuilds the task list, restores each task's result from `status.operationState.syncResult`, and calls `syncCtx.Sync` once. That call does at most one step and returns. The controller writes the state back and requeues: at most 30 seconds later, or 5 seconds after a managed resource changes.

```mermaid
sequenceDiagram
    participant C as Controller pass
    participant E as gitops-engine Sync
    participant K as Cluster
    C->>E: "pass 1"
    E->>K: "create namespace if CreateNamespace"
    E->>K: "dry run every task, client-side"
    E->>K: "apply PreSync wave -1"
    E-->>C: "Running: waiting for completion of hook ..."
    C->>E: "pass 2, after requeue"
    E->>K: "read hook health"
    E->>K: "apply PreSync wave 0"
    E-->>C: "Running"
    C->>E: "pass n"
    E->>K: "apply Sync wave 0, then 2 s delay"
    E-->>C: "Running: waiting for healthy state of ..."
    C->>E: "pass n+1"
    E->>K: "all wave 0 healthy, apply next wave"
    E-->>C: "Succeeded or Failed"
```

On each call, `syncContext.Sync` does this, in order:

1. **Build tasks** (`getSyncTasks`). If any task is invalid (unknown type without a dry-run exemption, or refused by the project's permission validator), the operation fails with `one or more synchronization tasks are not valid: ...`.
2. **First pass only: namespace and dry run.** If no task has a result yet (`started()` is false), it creates the destination namespace task first when `CreateNamespace` needs it, then runs every task through a client-side dry run. Any failure ends the operation with `one or more objects failed to apply (dry run)`, before anything has been changed.
3. **Refresh running tasks.** For every task that is `Running` and has a live object: a hook's state comes from its health (`getOperationPhase`: `Healthy` means `Succeeded`, `Degraded` or `Unknown` means `Failed`, `Progressing` or `Suspended` means `Running`, and no health check at all means `Succeeded`). A normal resource becomes `Succeeded` when `Healthy` (or when it has no health check, like a Secret) and `Failed` when `Degraded`.
4. **Wait if needed.** If the sync is **multi-step** (its full task list, completed tasks and `SyncFail` hooks included, spans more than one phase or wave) and any task is still running, or if any hook is running, it returns with a message such as `waiting for healthy state of apps/Deployment/web and 2 more resources` or `waiting for completion of hook batch/Job/db-migrate`. A running task whose live object has disappeared is marked as an error with `Resource ... is missing, it might have been deleted`, so the sync does not wait forever.
5. **Wait for foreground deletions.** Pruned objects that still have a deletion timestamp produce `waiting for deletion of ...`.
6. **Clean up completed hooks.** The hook finalizer is removed from every completed hook.
7. **Fail if anything failed.** If any completed task (other than `SyncFail` hooks) is unsuccessful, hooks with `HookFailed` are deleted and the `SyncFail` phase starts.
8. **Pick the next wave.** Completed tasks are dropped. If nothing is pending, the operation succeeds with `successfully synced (no more tasks)`. Otherwise it takes the phase and wave of the first pending task, splits off exactly those tasks and runs them (`runTasks`): unconfirmed `Prune=confirm` stops here; then prunes; then deletion of hooks with `BeforeHookCreation`; then applies, in groups of consecutive tasks of the same kind (each group in parallel, the groups in order).
9. **Delay between waves.** If that was not the final wave and nothing failed, the wave hook `delayBetweenSyncWaves` (`controller/sync.go`) sleeps for 2 seconds, or `ARGOCD_SYNC_WAVE_DELAY` seconds if that environment variable is set on the controller. The comment explains why: other controllers need a moment to react, or health would be read from a stale object and hooks would fire too early.
10. **Decide.** If the wave just applied was the last one and contained no hooks, the operation **succeeds immediately**, `successfully synced (all tasks run)`. Otherwise it stays `Running` and the next pass checks health.

### What "waits for healthy" really means

Step 4 and step 10 together have three consequences that the docs only hint at:

- **A sync with one phase and one wave never waits for health.** All objects are applied in one step and the operation succeeds at once. The application can still be `Progressing` or `Degraded` afterwards; that is reported by health assessment, not by the sync result.
- **The last wave is never waited on** unless it contains hooks. A sync with waves 0 and 1 waits for wave 0 to become healthy before applying wave 1, then succeeds as soon as wave 1 is applied. The code comment says so: "we are successful EVEN if those objects subsequently degrades".
- **To make a sync wait for the final state, add a `PostSync` hook.** The `PostSync` phase starts only after every `Sync` task has completed successfully, which for normal resources means healthy.

The docs describe the next wave as "the first number where any resource is out-of-sync or unhealthy". The code is simpler: every task that has no result yet in this operation is pending, whether or not its object was already in sync, so every wave is applied in turn (unless `ApplyOutOfSyncOnly` filters unmodified objects; see [[05 - Sync Options]]). Waiting is based on the health of tasks applied in this operation.

> [!warning] Health checks drive waves
> A wave is done when its objects are healthy by Argo CD's rules. A kind without a health check counts as done the moment it is applied. That includes `argoproj.io/Application`: its built-in health check was removed in v1.8, so in an app-of-apps setup, waves on child Applications do not wait for the children unless you restore the health check documented in `docs/operator-manual/health.md` ([[02 - App of Apps and Cluster Bootstrapping]]). A resource that stays `Progressing` forever keeps the sync `Running` forever unless a sync timeout is set.

## Hooks

A **hook** is an object in your manifests annotated with `argocd.argoproj.io/hook`. `controller/state.go` and gitops-engine treat it differently from normal resources:

| Aspect | Normal resource | Hook |
|---|---|---|
| When it is applied | `Sync` phase, its wave | Each phase listed in the annotation, its wave |
| Affects application sync status | Yes | No (no sync status, `hook: true` in `status.resources`) |
| Pruned when gone from Git | Yes, if tracked | No: live hooks are skipped when building tasks |
| How success is judged | Health after apply (not waited on in the last wave) | Health, always waited on |
| Lifetime | Steady state | Deleted by its delete policy |

### Hook types

| Value | Phase | Notes |
|---|---|---|
| `PreSync` | Before any `Sync`-phase object | Schema migrations, pre-flight checks |
| `Sync` | With the `Sync`-phase objects of the same wave | Rarely needed; waves usually suffice |
| `PostSync` | After every `Sync` task succeeded | Smoke tests, notifications, final health gate |
| `SyncFail` | Only when the operation fails | Cleanup, alerting |
| `Skip` | Never applied | Lets you keep an object in a chart without Argo CD applying it |
| `PreDelete`, `PostDelete` | Around application deletion, not during syncs | Run by the controller, not gitops-engine; see below |

Several types can be combined with commas (`PreSync,PostSync` runs the hook in both phases). `Skip` only skips when it is the only value. An annotation whose values are all unrecognised (a typo such as `Presync`) makes the object a hook with no phases, and `ignore.Ignore` drops it entirely: it is neither applied nor shown as out of sync.

### Naming, creation and the hook finalizer

For each hook and phase, `getSyncTasks` makes a copy:

- If the hook has `metadata.name`, that name is used. A named hook that still exists from a previous sync is applied over (`kubectl apply`, not `create`), so it is re-run only if it is first deleted, which is what `BeforeHookCreation` does.
- If it has only `metadata.generateName`, gitops-engine sets a deterministic name: `generateName` plus the first 7 characters of the revision, the phase and the operation's start time in Unix seconds, lowercased, for example `smoke-test-1a2b3c4-postsync-1764500000`. Deterministic names let later passes find the same object; a new operation gets a new start time and therefore a new object.
- gitops-engine adds the finalizer `argocd.argoproj.io/hook-finalizer`, described in code as ensuring hooks "are deleted only after the sync phase is completed". It is removed once the hook completes (and at the start of a new run of an existing hook, so that operations are idempotent). Health assessment also treats a terminating object that still holds this finalizer as not yet terminating ([[09 - Health Assessment and Lua Health Checks]]).

The tracking annotation is already on the hook from manifest generation ([[04 - Resource Tracking]]), so the controller can find it again.

### Delete policies

`argocd.argoproj.io/hook-delete-policy` takes a comma-separated list. Helm's `helm.sh/hook-delete-policy` values are mapped and added. With no policy at all, `DeletePolicies` returns `BeforeHookCreation`.

| Policy | When the hook is deleted, per the code |
|---|---|
| `BeforeHookCreation` | When its wave runs again in a new operation and the old object still exists. It is deleted first, then created on the next pass |
| `HookSucceeded` | When the whole operation succeeds. Hooks with this policy are collected and deleted only at the moment the operation is marked `Succeeded` |
| `HookFailed` | When the whole operation fails, including hooks that themselves succeeded |

> [!warning] Delete policies follow the operation, not the hook
> A `PreSync` Job with `HookSucceeded` stays in the cluster until the entire sync, including `PostSync`, has succeeded. If a later wave fails, the successful Job stays, and with `HookFailed` it would be deleted even though it succeeded. The resource-hooks docs say the same in other words: delete-policy evaluation "follows Argo CD sync phases and sync result semantics". Design hooks to be idempotent and keep `BeforeHookCreation` in the list for named hooks.

The docs advise against `ttlSecondsAfterFinished` on hook Jobs: Argo CD needs to read the Job to learn the result, and a Job deleted by Kubernetes first can leave the sync waiting.

### When hooks do not run

`SyncAppState` sets `skipHooks` (`WithOperationSettings`) when the operation uses the **apply strategy** or is a **selective sync**:

- `syncStrategy.apply` (`argocd app sync --strategy apply`) means a plain apply without hooks. **Rollbacks** use it: the API server's `Rollback` handler builds its operation with `SyncStrategy{Apply: ...}`, so rolling back never runs `PreSync` migrations or `PostSync` tests.
- Selective sync (`argocd app sync --resource ...`, or `operation.sync.resources`) skips hooks, as the docs state ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]).
- **Self-heal** syncs are selective: when `autoSync` repairs drift at an already-synced revision, it fills `operation.sync.resources` with every resource that is not `Synced` (`controller/appcontroller.go`), so self-heal never runs hooks ([[07 - Automated Sync, Self-Heal and Prune]]).

Every other sync runs every hook again, `ApplyOutOfSyncOnly=true` included: a manual full sync, or an automated sync triggered by a commit that changed some other resource in the same application. That is why the docs insist hooks be safe to run twice. The docs' "Things to keep in mind" section also lists a self-heal among the syncs that re-run hooks; at v3.6.3 the code does not do that, and the code wins.

### `SyncFail` and termination

`SyncFail` tasks are split off from the normal flow and run only through `executeSyncFailPhase`. If there are none, the operation fails at once. If there are, they are started and the operation stays `Running` until they complete; then it fails, with `one or more SyncFail hooks failed` appended if any of them failed. If a wave fails while other hooks in it are still running, `SyncFail` hooks start but the operation waits for the running hooks too.

Terminating an operation (`argocd app terminate-op`) calls `syncCtx.Terminate`: running hooks get their finalizer removed and are deleted, completed ones keep their real result, and the operation ends `Failed` with `Operation terminated` (or `Error` with `Operation termination had errors`). The docs point out that terminating does not undo what a hook already started outside the cluster.

### Helm hooks

When a manifest has no `argocd.argoproj.io/hook` values, `hook.Types` falls back to `helm.sh/hook` (`gitops-engine/pkg/sync/hook/helm`). The precedence is per object: an Argo CD hook annotation on an object hides that object's Helm hook annotations.

| Helm value | Argo CD behaviour |
|---|---|
| `pre-install`, `pre-upgrade` | `PreSync` |
| `post-install`, `post-upgrade` | `PostSync` |
| `crd-install` | Not a hook: applied as a normal resource |
| `pre-delete`, `post-delete` | `PreDelete`, `PostDelete`, handled by the controller |
| `pre-rollback`, `post-rollback`, `test-success`, `test-failure` and other values | No phase: the object is ignored |
| `helm.sh/hook-weight` | Wave, if `argocd.argoproj.io/sync-wave` is absent (applies to any object) |
| `helm.sh/hook-delete-policy` | `before-hook-creation`, `hook-succeeded`, `hook-failed` mapped to the Argo CD policies |

Because Argo CD cannot tell an install from an upgrade, `pre-install` and `pre-upgrade` hooks both run on every sync. The full Helm mapping, including `helm.sh/resource-policy: keep`, is in [[04 - Helm in Argo CD]].

### PreDelete and PostDelete

These two types are not sync phases. `partitionTargetObjsForSync` (`controller/state.go`) removes objects that are only delete hooks from the manifests passed to gitops-engine and records that the application has them, so the controller adds the pre-delete and post-delete finalizers to the `Application`. When the application is deleted, `executeHooks` (`controller/hook.go`) creates them before or after the resources are deleted and waits for them to be healthy; a failing one blocks deletion with a `DeletionError` condition. Details are in [[11 - Orphaned Resources, Finalizers and Application Deletion]].

## Example

Asha's `orders` service needs a schema migration before new pods start, a smoke test after, and an alert if anything fails. The migration reads a password from a Secret that rotates.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: orders-migrate-db
  annotations:
    # A hook too, one wave earlier, so a rotated password reaches the migration (docs advice).
    argocd.argoproj.io/hook: PreSync
    argocd.argoproj.io/sync-wave: "-1"
    argocd.argoproj.io/hook-delete-policy: BeforeHookCreation
type: Opaque
stringData:
  password: from-your-secret-tooling
---
apiVersion: batch/v1
kind: Job
metadata:
  name: orders-migrate
  annotations:
    argocd.argoproj.io/hook: PreSync
    # Re-create on every sync; also remove after a fully successful sync.
    argocd.argoproj.io/hook-delete-policy: BeforeHookCreation,HookSucceeded
spec:
  backoffLimit: 1
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: registry.example.com/orders/migrate:2.7.0
          env:
            - name: PGPASSWORD
              valueFrom:
                secretKeyRef:
                  name: orders-migrate-db
                  key: password
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders
spec:
  replicas: 3
  selector:
    matchLabels: {app: orders}
  template:
    metadata:
      labels: {app: orders}
    spec:
      containers:
        - name: orders
          image: registry.example.com/orders/api:2.7.0
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: orders
  annotations:
    # Expose only after the Deployment (wave 0) is healthy.
    argocd.argoproj.io/sync-wave: "1"
spec:
  rules:
    - host: orders.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: {name: orders, port: {number: 80}}
---
apiVersion: batch/v1
kind: Job
metadata:
  generateName: orders-smoke-
  annotations:
    # Makes the sync wait until the Ingress wave is healthy, then tests it.
    argocd.argoproj.io/hook: PostSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: smoke
          image: registry.example.com/tools/curl:8.11.0
          args: ["-fsS", "https://orders.example.com/healthz"]
---
apiVersion: batch/v1
kind: Job
metadata:
  generateName: orders-sync-failed-
  annotations:
    argocd.argoproj.io/hook: SyncFail
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: notify
          image: registry.example.com/tools/notify:1.3.0
          args: ["--channel", "orders-oncall", "--text", "orders sync failed"]
```

The tasks, in the order `getSyncTasks` sorts them (the `Service` named `orders` is omitted for brevity and would sit in `Sync` wave 0 before the Deployment by kind order):

| Order | Phase | Wave | Task | What ends it |
|---|---|---|---|---|
| 1 | PreSync | -1 | Secret `orders-migrate-db` (hook) | No health check: done when created |
| 2 | PreSync | 0 | Job `orders-migrate` (hook, old one deleted first) | Job complete or failed |
| 3 | Sync | 0 | Deployment `orders` | Healthy (multi-step sync, so it is waited on) |
| 4 | Sync | 1 | Ingress `orders` | Last `Sync` wave, but `PostSync` follows, so it must be healthy |
| 5 | PostSync | 0 | Job `orders-smoke-<rev7>-postsync-<unix>` | Job complete or failed |
| on failure | SyncFail | 0 | Job `orders-sync-failed-<rev7>-syncfail-<unix>` | Runs, then the operation is `Failed` |

If the migration fails, step 3 never happens. `SyncFail` runs, the operation ends `Failed`, and the failed migration Job stays for inspection because `HookSucceeded` only acts on a successful operation (and the default would be `BeforeHookCreation` on the next run anyway). If everything succeeds, the migration Job and the smoke-test Job are deleted at the moment the operation is marked `Succeeded`.

> [!info] Built from
> `docs/user-guide/sync-waves.md` (including its "Initialize or migrate a database" example and "Things to keep in mind") at v3.6.3, and the ordering, naming and delete-policy logic in `gitops-engine/pkg/sync/sync_context.go`, `sync_tasks.go`, `sync_task.go` and `hook/` at v3.6.3.

## Under the hood

1. **Splitting hooks from resources.** `CompareAppState` partitions out delete-only hooks (`partitionTargetObjsForSync`) and calls gitops-engine's `sync.Reconcile`, whose `splitHooks` drops ignored objects (`ignore.Ignore`: a hook annotation with no valid type) and separates hooks from normal targets. Hooks are not matched against live objects there; live hook objects end up as live-only entries.

2. **Classifying an object** (`gitops-engine/pkg/sync/hook/hook.go`). `IsHook` is true if `argocd.argoproj.io/hook` is present and the object is not `Skip`-only, or if `helm.sh/hook` is present with any value except `crd-install`. `Types` parses the Argo CD annotation with `GetAnnotationCSVs` and `NewHookType`, and only falls back to `helmhook.Types` when that yields nothing. `syncPhases` (`sync_phase.go`) maps types to phases, or returns `Sync` for a normal object and nothing for `Skip`.

3. **Building tasks** (`syncContext.getSyncTasks`). It skips any resource for which the resource filter returns false (selective sync, self-referencing tracking check) and any live or target object that is a hook. It creates one task per phase for normal objects, then, unless `skipHooks`, one task per hook and phase with a generated name and the hook finalizer. It sets missing namespaces, adds the namespace task, attaches live objects, validates each task's API resource and permissions, swaps prune waves symmetrically, applies `PruneLast` overrides, sorts, and copies results from earlier passes into each task:

   ```go
   postfix := strings.ToLower(fmt.Sprintf("%s-%s-%d", syncRevision, phase, sc.startedAt.UTC().Unix()))
   generateName := obj.GetGenerateName()
   targetObj.SetName(fmt.Sprintf("%s%s", generateName, postfix))
   ```

4. **Sorting** (`sync_tasks.go`). `Less` compares `syncPhaseOrder`, `wave()`, `kindOrder` (listed kinds get negative numbers so unknown kinds, at 0, sort last), then name. `Sort` runs `adjustDeps` twice, for Namespaces and for CRDs, setting `waveOverride` and `phase` on the moved dependency.

5. **One step** (`syncContext.Sync`): the sequence in "How a sync advances" above. `multiStep()` compares the first and last pending task's phase and wave. The success branch:

   ```go
   if remainingTasks.Len() == 0 && !tasks.Any(func(task *syncTask) bool { return task.isHook() }) {
   	// if it is the last phase/wave and the only running tasks are non-hooks, then we are successful
   	// EVEN if those objects subsequently degrades
   ```

6. **Running a wave** (`runTasks`). Removes stale hook finalizers from existing pending hooks; checks `Prune=confirm`; prunes in parallel (`pruneObject`); deletes `BeforeHookCreation` hooks (`deleteBeforeCreation` is live object present, task pending, policy set) and returns `pending` so the creation happens on the next pass; then applies with `processCreateTasks` in same-kind groups. Each result goes through `setResourceResult`, which assigns the `Order` you see in the sync result.

7. **Hook results** (`getOperationPhase`) map health to `Succeeded`, `Running` or `Failed`, with the health message as the hook message.

8. **Delete policies** (`sync_task.go`, `hook/delete_policy.go`). `deleteOnPhaseSuccessful` and `deleteOnPhaseFailed` select hooks with a live object and `HookSucceeded` or `HookFailed`; `Sync` calls `deleteHooks` on them only where it sets the operation to `Succeeded`, or when the operation fails.

9. **Between waves.** `SyncAppState` registers `sync.WithSyncWaveHook(delayBetweenSyncWaves)`. gitops-engine calls it after a wave is applied without failure, with `finalWave` computed as "this phase and wave equal the last pending task's". An error from it would end the operation with `SyncWaveHook failed: ...`.

10. **Status.** `CompareAppState` fills `status.resources[].syncWave` from `syncwaves.Wave` (for live-only hooks it looks up the matching hook manifest) and sets `hook: true` via `isHook`, which also recognises `PreDelete` and `PostDelete`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Sync stuck `Running`: `waiting for healthy state of ...` | An object in a non-final wave stays `Progressing` (missing image, pending PVC, custom resource whose health never reports) | Fix the object; add a Lua health check for custom resources; set `controller.sync.timeout.seconds` |
| Sync stuck `Running`: `waiting for completion of hook ...` | Hook Job never finishes, or its pods cannot schedule | Inspect the Job; add `activeDeadlineSeconds`; terminate the operation |
| Ingress or dependent object applied before the backend is ready | Both in the same wave, or the dependency is in the last wave with nothing after it | Put dependents in a later wave; add a `PostSync` hook if the final state must be verified |
| Sync `Succeeded` but the app is `Degraded` minutes later | Single-wave sync, or a problem in the last wave: neither is waited on | Add a `PostSync` hook or a later wave; alert on health, not only on sync result |
| Migration Job did not run on this sync, or failed with `field is immutable` | Named hook still existed and has no `BeforeHookCreation`, so the old completed Job was re-applied: counted as done if unchanged, rejected if its pod template changed | Add `BeforeHookCreation`, or use `generateName` |
| Hooks did not run at all | Rollback, `--strategy apply`, selective sync, or a self-heal (which is selective) | Use a normal sync to the target revision; run migrations outside hooks if rollbacks must migrate |
| Object with a hook annotation is silently ignored | Misspelled hook type, or an unsupported Helm hook such as `test-success` | Use exact values (`PreSync`, `PostSync` and so on) |
| Helm `pre-install` hook runs on every sync | Argo CD treats every operation as a sync | Make it idempotent, or guard it inside the Job |
| Successful hook Job deleted after the sync failed | `HookFailed` follows the operation result | Use `BeforeHookCreation` only; keep `HookFailed` for hooks you never need to inspect |
| Hook Job deleted before Argo CD read it | `ttlSecondsAfterFinished` on the Job | Remove it; use delete policies |
| Waves on child Applications in app-of-apps do not wait | No built-in health for `argoproj.io/Application` | Restore the health check from `docs/operator-manual/health.md` |
| CRD or Namespace runs in an unexpected wave | `adjustDeps` pulled it to the wave of its first user | Expected; place the CRD and its users deliberately, or split into separate applications |
| Waves take longer than expected | 2 s sleep per wave plus requeue pacing; the sleep blocks an operation worker | Fewer waves; tune `ARGOCD_SYNC_WAVE_DELAY` if your controllers react quickly |
| Hook reads a stale Secret from the same app | `PreSync` runs before `Sync`-phase Secrets are applied | Make the Secret a hook in an earlier wave, or keep it outside the app (docs advice) |

## Debugging

- **Where the sync is.** `argocd app get orders` shows the operation phase and message. `status.operationState.message` holds `waiting for ...`, `one or more synchronization tasks are not valid: ...`, `one or more objects failed to apply (dry run)`, `one or more synchronization tasks completed unsuccessfully`, `successfully synced (all tasks run)` or `successfully synced (no more tasks)`.
- **Per-task results.** `status.operationState.syncResult.resources[]` lists each task with `syncPhase`, `hookType`, `hookPhase` (`Running`, `Succeeded`, `Failed`), `status` and `message`, in execution order.
- **Planned waves.** `status.resources[].syncWave` and `hook` show the wave of every object and which are hooks, before you sync.
- **Controller logs** (filter by application): `Syncing` with `skipHooks` and `started`; `Tasks (dry-run)`; `Updating operation state. phase: ... -> ..., message: ...`; `Adding resource result, status: ..., phase: ..., message: ...`; at debug level, `Filtering tasks in correct phase and wave` and `Wet-run`.
- **Hook objects.** Hooks carry no dedicated label. Find them by the `argocd.argoproj.io/hook` annotation and the `argocd.argoproj.io/hook-finalizer` finalizer. A hook stuck terminating with that finalizer means the controller has not yet recorded its result.
- **Stop a stuck sync.** `argocd app terminate-op orders` deletes running hooks and fails the operation.

## When to use phases, waves and hooks

| Need | Use | Why not the alternative |
|---|---|---|
| Order resources within one application | Waves | Phases only offer before, during and after |
| Run a one-off task before the rollout | `PreSync` hook Job, idempotent, `BeforeHookCreation` | An init container runs on every pod start, not once per sync |
| Verify the final state, or force waiting on the last wave | `PostSync` hook | Without it the last wave is not waited on |
| Notify or clean up on failure | `SyncFail` hook, or Argo CD Notifications | A hook runs inside the cluster; notifications are simpler for messages |
| Ensure CRDs before custom resources | Nothing; dependency adjustment does it. Use `SkipDryRunOnMissingResource` if the CRD comes from elsewhere | Extra waves add a 2-second delay each |
| Order whole applications | Separate applications with waves in an app-of-apps (with the Application health check restored), or ApplicationSet progressive syncs (Beta) | Waves only order objects inside one sync |
| Long or multi-step jobs | A workflow engine ([[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]) or a controller with a health check | A hook holds the sync open and cannot report progress |
| Progressive traffic shifting | Argo Rollouts ([[08 - Rollouts with Argo CD]]) | Waves cannot pause on metrics or shift traffic |

## Sources

- `argo-cd` `gitops-engine/pkg/sync/sync_context.go`, `Sync`, `getSyncTasks`, `runTasks`, `processCreateTasks`, `getOperationPhase`, `setRunningPhase`, `executeSyncFailPhase`, `Terminate`, `terminateHooksPreemptively`, `removeHookFinalizer`, `deleteHooks`, `filterOutOfSyncTasks`, `autoCreateNamespace`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/sync_tasks.go`, `syncPhaseOrder`, `kindOrder`, `Less`, `Sort`, `adjustDeps`, `multiStep`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/sync_task.go`, `wave`, `isHook`, `deleteBeforeCreation`, `deleteOnPhaseSuccessful`, `deleteOnPhaseFailed`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/sync_phase.go`, `syncPhases`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/syncwaves/waves.go`, `Wave`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/hook/hook.go` (`HookFinalizer`, `IsHook`, `Skip`, `Types`) and `hook/delete_policy.go` (`DeletePolicies`), at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/hook/helm/type.go`, `weight.go`, `delete_policy.go`, `hook.go`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/ignore/ignore.go`, `Ignore`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/reconcile.go`, `splitHooks`, `Reconcile`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/common/types.go`, phases, hook types, delete policies, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/doc.go` at v3.6.3
- `argo-cd` `gitops-engine/pkg/health/health.go`, `GetResourceHealth`, `pendingDeletionHealth`, `GetHealthCheckFunc`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, `delayBetweenSyncWaves`, `EnvVarSyncWaveDelay`, at v3.6.3
- `argo-cd` `controller/state.go`, `partitionTargetObjsForSync`, `CompareAppState`, at v3.6.3
- `argo-cd` `controller/hook.go`, `hookTypeAnnotations`, `isHook`, `hasGitOpsEngineSyncPhaseHook`, `executeHooks`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `appOperationMaxRequeueInterval`, `appOperationRequeueDelay`, `autoSync` (self-heal resource list), at v3.6.3
- `argo-cd` `server/application/application.go`, `Rollback`, at v3.6.3
- `argo-cd` `docs/user-guide/sync-waves.md` at v3.6.3
- `argo-cd` `docs/user-guide/helm.md`, "Helm Hooks", at v3.6.3
- `argo-cd` `docs/operator-manual/health.md`, "Argocd App" and "Terminating resources", at v3.6.3
- `argo-cd` `docs/user-guide/commands/argocd_app_sync.md` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (AppSet Progressive Syncs: Beta)

## Key takeaways

- Tasks are ordered by phase, wave, kind (Helm's list, custom resources last) and name. Namespaces and CRDs are pulled forward to the phase and wave of their first user.
- A sync advances one wave per controller pass. Each non-final wave must become healthy (by Argo CD's health rules) before the next starts, with a 2-second delay in between by default.
- Single-wave syncs and the last wave are not waited on. A `PostSync` hook is how you make a sync wait for the final state.
- Hooks are judged by health and always waited on. They do not affect sync status and are never pruned. They do not run on rollbacks, apply-strategy syncs or selective syncs (self-heal included), but they do run on every other sync.
- `generateName` hooks get `<generateName><rev7>-<phase>-<unix start time>`. Named hooks re-run only if deleted first, which is why `BeforeHookCreation` is the default.
- `HookSucceeded` and `HookFailed` act on the result of the whole operation, not of the hook.
- Prune waves are reversed, and `PruneLast` moves deletions after the last `Sync` wave.
- Helm hooks map to `PreSync` and `PostSync`, and an object's Argo CD hook annotation hides its Helm hook annotations. `PreDelete` and `PostDelete` belong to application deletion.

## Common misconceptions

- **"Argo CD waits for every resource to be healthy before declaring a sync successful."** Only for non-final waves and hooks. The last wave is applied and the sync succeeds.
- **"Waves apply only out-of-sync resources."** Every pending task in the wave is applied, unless `ApplyOutOfSyncOnly` is set.
- **"`HookSucceeded` deletes the hook as soon as it succeeds."** It deletes it when the whole operation succeeds.
- **"Rolling back runs my migration hooks in reverse."** Rollbacks use the apply strategy and run no hooks at all.
- **"A Namespace in wave 10 is created in wave 10."** It is moved to the wave of the first object that lives in it.
- **"Waves across child Applications wait for each child to be healthy."** Only if you restore the `argoproj.io/Application` health check.
- **"If I put both Argo CD and Helm hook annotations in a chart, both apply."** On a given object, the Argo CD annotation wins and the Helm hook annotations are ignored.

## Self-check questions

1. An application has a Deployment in wave 0 and an Ingress in wave 1, no hooks. The Deployment becomes healthy, the Ingress is applied, and its controller never assigns an address. What is the sync result, and why?
2. List the four sort keys gitops-engine uses, and explain what happens to a Namespace whose manifest has `sync-wave: "3"` when a ConfigMap in that namespace is in wave 0.
3. A `PreSync` Job named `migrate` has only `hook-delete-policy: HookSucceeded`. The last sync failed in the `PostSync` phase. What happens to `migrate` on the next sync?
4. Extraneous objects exist in waves -2, 0 and 4. In which waves are they pruned? What changes with `PruneLast=true`?
5. Why does gitops-engine give `generateName` hooks a deterministic name instead of letting the API server generate one?
6. An engineer rolls back with `argocd app rollback` to a revision whose schema is older. Which hooks run?
7. Where does the 2-second delay between waves come from, and why does it exist?

> [!success]- Answers
> 1. `Succeeded`. Wave 1 is the last wave and contains no hooks, so after applying it the success branch fires immediately ("successful EVEN if those objects subsequently degrades"). Wave 0 was waited on because the sync was multi-step. The Ingress problem shows up only in application health. A `PostSync` hook would have made the sync wait for the Ingress.
> 2. Phase, wave, kind (by the fixed kind order, custom resources last), name. `adjustDeps` moves the Namespace task in front of the first task in that namespace, the wave-0 ConfigMap, and overrides the Namespace's wave and phase to match. So the Namespace is created in wave 0.
> 3. The previous sync failed, so `HookSucceeded` never deleted the Job. It still exists, and without `BeforeHookCreation` the new sync re-applies it with `kubectl apply`. If the Job spec is unchanged, the completed Job does not run again and is immediately read as `Succeeded` (or `Failed`, if it had failed), so the migration does not re-run. If the pod template changed (a new image), the apply fails instead, because a Job's pod template is immutable. Adding `BeforeHookCreation` fixes both.
> 4. The distinct prune waves {-2, 0, 4} are swapped symmetrically: wave -2 prunes run in wave 4, wave 4 prunes in wave -2, and wave 0 stays. With `PruneLast=true`, all prune tasks get the wave one higher than the highest `Sync`-phase wave, so they run after everything else in the `Sync` phase.
> 5. Each controller pass rebuilds the task list from manifests. A deterministic name (generateName, revision prefix, phase, operation start time) lets later passes find the hook created earlier and read its health, while a new operation, with a new start time, still creates a fresh object.
> 6. None. The API server's `Rollback` builds an operation with the apply strategy, and `SyncAppState` sets `skipHooks` for apply-strategy operations.
> 7. From `delayBetweenSyncWaves` in `controller/sync.go`, registered as gitops-engine's sync wave hook. It sleeps 2 seconds after each non-final wave, or `ARGOCD_SYNC_WAVE_DELAY` seconds if set. It gives other controllers time to update status, so Argo CD does not read health from a stale object and move on, or fire hooks, too early.

## Exercises

1. Read `syncContext.Sync` at v3.6.3 and write pseudocode for one call, marking every `return`. For each return, note the operation phase and the message it leaves.
2. Given an application with a CRD and two custom resources (wave 0), a Namespace (wave 2), a `PreSync` hook (wave 1) and a Deployment (wave -1), write the sorted task list after `adjustDeps`.
3. Design hooks for an application whose migration must never run twice concurrently and must not run during rollbacks. Explain how you would make it safe given that hooks run on every sync and not at all on rollback.
4. Read `hook.Types` and `helmhook.Types`, then predict which phases a Job annotated `helm.sh/hook: pre-install,post-upgrade` and `argocd.argoproj.io/hook-delete-policy: HookSucceeded` runs in, and when it is deleted.
5. On your own cluster, if you have one, add a `PostSync` hook to an application whose last wave sometimes degrades, and compare sync results before and after.

## What changed in your mental model?

Before: Argo CD applies resources in waves and waits for each to be healthy, and hooks are like Helm hooks. After: a sync is a state machine advanced one step per controller pass. Tasks are sorted by phase, wave, kind and name, with namespaces and CRDs pulled forward. Each non-final step waits for health by Argo CD's rules, but the final step does not. Hooks are ordinary objects judged by health, named deterministically, guarded by a finalizer, and cleaned up according to the operation's result. Rollbacks, selective syncs and self-heal bypass them entirely.

## Can you explain this to a teammate?

A teammate says "our sync went green but the new pods were crash-looping, so Argo CD's waves are broken". Explain in two minutes why the last wave is not waited on, how to make the sync wait for the final state, and why that is a deliberate choice.

## Red-team this design

> A team puts their database migration in a named `PreSync` Job with `hook-delete-policy: HookSucceeded`, reading credentials from a Secret in the same application. Rollbacks are done with `argocd app rollback`. The migration takes up to 40 minutes on large tables, and `ttlSecondsAfterFinished: 300` keeps the namespace tidy. Their API Deployment is the only `Sync`-phase object, and the sync result gates a downstream release pipeline. An app-of-apps root orders the database, then the API, then the frontend Applications with waves.

What can go wrong?

> [!success]- Discussion
> - **Stale or missing credentials:** `PreSync` runs before the `Sync`-phase Secret is applied, so a rotated password is not visible. On first install the Secret does not exist at all. Make the Secret a hook in an earlier wave, or keep it outside the application.
> - **Migration silently skipped:** after any failed sync the named Job remains (HookSucceeded only deletes on overall success), and the next sync re-applies the completed Job, which is read as done without running. Add `BeforeHookCreation`.
> - **TTL deletes the evidence:** `ttlSecondsAfterFinished` can remove the Job before Argo CD reads it, which the docs warn against.
> - **Rollbacks skip the migration entirely:** rolling back the code does not roll back the schema. The older code may not run against the newer schema. Use expand-and-contract migrations.
> - **Long hook holds the operation:** 40 minutes inside a hook keeps the sync `Running`, can hit a sync timeout, and terminating does not stop work already started in the database.
> - **The pipeline gate is weak:** one wave and no `PostSync` means the sync succeeds as soon as the Deployment is applied, even if it crash-loops. Add a `PostSync` check.
> - **App-of-apps waves do not wait:** without the restored `argoproj.io/Application` health check, the API and frontend Applications are created right after the database Application, not after it is healthy.

## Common interview and system-design question

*"How would you order a deployment that needs a database migration, a CRD, an operator and a smoke test, using GitOps?"* A strong answer separates concerns. CRDs and namespaces are handled by dependency ordering, or by a separate application for platform components. The operator goes in an earlier wave with a real health check. The migration is an idempotent `PreSync` hook that is re-created each time and uses expand-and-contract schemas, because rollbacks do not run hooks. The smoke test is a `PostSync` hook, which is also what makes the sync wait for the final state. Strong candidates explain that health checks gate waves, that the final wave is not waited on, that delete policies follow the operation result, and when to move long or multi-step work to a workflow engine or to progressive delivery instead of hooks.

## What to build next

Read [[07 - Automated Sync, Self-Heal and Prune]] next: every automated sync for a new revision re-runs the hooks described here, while self-heal skips them, so the two features must be designed together. Then take one of your applications, list its `status.resources[].syncWave` values and hooks, and write down the exact task order and which steps are waited on. If the last step matters, add a `PostSync` check.

**Next:** [[07 - Automated Sync, Self-Heal and Prune]]
