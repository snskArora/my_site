#argocd #app-controller #sync

# Automated sync, self-heal and prune

> [!abstract] What you will learn
> - Exactly when the application controller starts an automated sync, and the seven checks in `autoSync` that can stop it.
> - Why automated sync runs once per commit and source, and what "already attempted" means in code.
> - How self-heal differs from a plain automated sync: it re-applies only the out-of-sync resources, skips hooks and writes no history entry.
> - The self-heal back-off at v3.6.3 (immediately, then 2 s, 6 s, 18 s, 54 s, 162 s, then every 300 s), why the docs' "5 seconds" is out of date, and why the cooldown flag does nothing.
> - What automated prune deletes, the `allowEmpty` guard that refuses to wipe an application, and how retries interact with all of it.
> - Which log lines, conditions and events tell you why an application did or did not sync on its own.

## The problem

Asha merges a change to `git.example.com/shop/deploy.git`. Without automation, someone still has to press "Sync" in the Argo CD user interface (UI) or run `argocd app sync`. That human step is the reason many teams keep a continuous integration (CI) pipeline with Argo CD credentials, which undermines the pull model described in [[03 - Push vs Pull Delivery]].

Two more problems follow. Ravi runs `kubectl scale deployment checkout --replicas=1` during an incident and forgets about it, so the cluster quietly drifts from Git ([[07 - Drift and Self-Healing]]). And when Asha deletes a manifest from Git, the Deployment it described keeps running, because nothing deletes resources that are simply no longer mentioned.

Argo CD answers each problem with one switch under `spec.syncPolicy.automated`: automated sync (apply new commits), `selfHeal` (re-apply when the cluster drifts) and `prune` (delete what Git no longer describes). Each switch is safe in some situations and dangerous in others, and the rules that decide when the controller acts are stricter than most people assume. This chapter is about those rules, read from `controller/appcontroller.go` at v3.6.3.

What happens inside the sync itself (phases, waves, hooks) is in [[06 - Sync Phases, Waves and Hooks]]. Per-resource and per-application sync options such as `Prune=false` and `ApplyOutOfSyncOnly=true` are in [[05 - Sync Options]]. How often the controller looks at Git at all is in [[12 - Reconciliation Timing and Webhooks]].

## The three switches

```yaml
# not-validated: fragment of an Application spec
spec:
  syncPolicy:
    automated:
      enabled: true      # optional; absent or true means on
      prune: true        # default false
      selfHeal: true     # default false
      allowEmpty: false  # default false
```

| Field | Default | What it changes |
|---|---|---|
| `automated` present | off when absent | The controller may write a sync `operation` itself when the application is `OutOfSync` |
| `automated.enabled` | treated as `true` when unset | `false` switches automation off while keeping the other fields; `SyncPolicy.IsAutomatedSyncEnabled` returns `Automated != nil && (Enabled == nil \|\| *Enabled)` |
| `automated.prune` | `false` | Automated syncs delete resources that are tracked as belonging to the application but are no longer in the desired manifests |
| `automated.selfHeal` | `false` | The controller syncs again at the same revision when live state drifts after a successful sync |
| `automated.allowEmpty` | `false` | With `prune: true`, allows a sync that would delete every resource of the application |

The `enabled` field exists so that tooling can turn automation off and on without losing the `prune` and `selfHeal` choices. The docs say it directly: "When the `enabled` field is set to false, fields like `prune`, `selfHeal` and `allowEmpty` can be set without enabling them" (`docs/user-guide/auto_sync.md`).

> [!warning] `argocd app set --self-heal` does not turn automation on
> In `cmd/util/app.go` (`SetAppSpecOptions`), passing `--auto-prune`, `--self-heal` or `--allow-empty` to an application that has no `automated` block creates one with `enabled: false`. The flags are recorded, but nothing syncs until someone also passes `--sync-policy automated`. The reverse trap exists too: `--sync-policy automated` replaces the block with an empty one, so on its own it clears any `prune` and `selfHeal` values you had set.

## When the controller decides to sync

Automated sync is not a separate loop. It is one step of an ordinary refresh ([[01 - Refresh, Hard Refresh and Sync]]). Every time the controller finishes comparing an application in `processAppRefreshQueueItem`, it checks the project's sync windows and, if they allow automated syncs, calls `autoSync`. Sync windows are covered in [[08 - Selective Sync, Sync Windows and Skip Reconcile]].

```mermaid
flowchart TD
    R["Refresh finished: CompareAppState"] --> W{"Sync windows allow automated sync?"}
    W -->|"no"| Log["log: Sync prevented by sync window"]
    W -->|"yes"| A{"automated enabled?"}
    A -->|"no"| Stop["no operation"]
    A -->|"yes"| Op{"operation already set or app deleting?"}
    Op -->|"yes"| Stop
    Op -->|"no"| OOS{"sync status OutOfSync?"}
    OOS -->|"no"| Stop
    OOS -->|"yes"| PO{"only prunable resources differ and prune is off?"}
    PO -->|"yes"| Stop
    PO -->|"no"| AA{"already attempted this revision and source?"}
    AA -->|"no"| Empty
    AA -->|"yes, last attempt failed"| Err["SyncError condition, no new sync"]
    AA -->|"yes, succeeded, selfHeal off"| Stop
    AA -->|"yes, succeeded, selfHeal on"| BO{"self-heal back-off elapsed?"}
    BO -->|"no"| Requeue["requeue refresh after remaining time"]
    BO -->|"yes"| SH["limit operation to non-Synced resources"]
    SH --> Empty{"prune on, allowEmpty off, and every resource needs pruning?"}
    Empty -->|"yes"| Err2["SyncError: auto-sync will wipe out all resources"]
    Empty -->|"no"| Write["SetAppOperation writes the operation"]
    Write --> Q["operation queue runs the sync"]
```

The rules, in the order `autoSync` checks them:

1. **Automation must be enabled.** `app.Spec.SyncPolicy.IsAutomatedSyncEnabled()`.
2. **No operation may be in progress, and the application must not be deleting.** An `operation` field that is already set (a manual sync, or an earlier automated one) wins.
3. **The application must be `OutOfSync`.** `Synced` and `Unknown` both stop it. `Unknown` usually means the comparison failed (for example the repo server could not render the manifests), and the controller deliberately does not guess.
4. **Pruning-only drift needs `prune: true`.** If every resource that is not `Synced` is merely waiting to be pruned, and automated prune is off, there is nothing useful to do.
5. **One attempt per revision and source.** `alreadyAttemptedSync` compares the desired revision(s) with `status.operationState.syncResult` and the application's source(s) with the source recorded in that result. If both match, this commit was already tried.
6. **Self-heal and its back-off,** described below.
7. **The empty-application guard.** With `prune: true` and `allowEmpty: false`, if every resource requires pruning, the controller refuses and sets a `SyncError` condition.

If all checks pass, `argo.SetAppOperation` writes an `operation` to the `Application`. The operation queue picks it up exactly as it would a manual sync ([[05 - The Application Controller]]).

### What "already attempted" really compares

`alreadyAttemptedSync` takes a flag, `newRevisionHasChanges`, which comes from the comparison's `revisionsMayHaveChanges`. When an application sets the `argocd.argoproj.io/manifest-generate-paths` annotation and the new commit touched none of those paths, the flag is false and only the sources are compared, not the revision. So a commit that does not touch the application's paths never triggers an automated sync for it, even though the resolved commit hash changed. [[05 - Manifest Generation at Scale]] covers that annotation.

Three outcomes matter:

| Last attempt at this revision and source | `selfHeal` | Result |
|---|---|---|
| Not attempted (new commit, or source changed in the `Application`) | either | New automated sync |
| Attempted and failed | either | No sync. `SyncError` condition "Failed last sync attempt to … : …" |
| Attempted and succeeded | off | No sync. Log "most recent sync already to …" |
| Attempted and succeeded | on | Self-heal sync, subject to the back-off |

The "failed" row is the one that surprises people. Automated sync does not retry a failed revision forever. It retries within the operation according to the retry policy (below), and once that is exhausted it waits for a new commit, a change to the source, or a human. The docs state this as "Automatic sync will not reattempt a sync if the previous sync attempt against the same commit-SHA and parameters had failed" (`docs/user-guide/auto_sync.md`). A commit SHA is the hash that names a Git commit.

There is one more edge in `alreadyAttemptedSync`: if the last operation finished with no `syncResult` at all, the function treats the sync as attempted whenever the phase is completed, and logs `Already attempted sync: sync does not have any results`. The comment in the code explains why: such a sync almost certainly errored, and a manual action is expected.

## Self-heal

Without `selfHeal`, a successful automated sync is the end of the story for that commit. If Ravi scales the Deployment by hand, the application becomes `OutOfSync`, the controller sees that the commit was already synced successfully, and it does nothing.

With `selfHeal: true`, the same situation produces a new sync at the same revision. Three things make a self-heal sync different from a sync for a new commit:

- **It only touches resources that are not `Synced`.** `autoSync` appends every resource whose status is not `Synced` to `op.Sync.Resources`, using group, kind and name only (no namespace).
- **That makes it a selective sync.** In `controller/sync.go`, `SyncAppState` passes `len(syncOp.Resources) > 0` as the `skipHooks` argument of `sync.WithOperationSettings`, so hooks do not run, and it only records revision history when `len(syncOp.Resources) == 0`. A self-heal sync therefore runs no `PreSync` or `PostSync` hooks and adds no entry to `status.history`. Selective sync is described in [[08 - Selective Sync, Sync Windows and Skip Reconcile]].
- **It increments a counter,** `operation.sync.autoHealAttemptsCount` (Go field `SelfHealAttemptsCount`), carried from the previous operation, which drives the back-off.

How does the controller even notice the drift? The cluster cache ([[06 - The Cluster Cache]]) watches every managed resource. When a managed resource changes, `handleObjectUpdated` requests a refresh at `CompareWithRecent`, which compares the live state against the revision that was last synced without asking Git for a new one. That refresh reaches `autoSync`, which takes the self-heal path. Fields excluded from the diff by `ignoreDifferences` never make the application `OutOfSync`, so self-heal never fights over them ([[03 - Diff Customization and ignoreDifferences]]).

```mermaid
sequenceDiagram
    participant Ravi
    participant K8s as "Kubernetes API"
    participant Cache as "Cluster cache"
    participant Ctrl as "Refresh worker"
    participant Op as "Operation worker"
    Ravi->>K8s: "kubectl scale deployment checkout --replicas=1"
    K8s-->>Cache: "watch event: Deployment changed"
    Cache->>Ctrl: "handleObjectUpdated: refresh at CompareWithRecent"
    Ctrl->>Ctrl: "CompareAppState: OutOfSync"
    Ctrl->>Ctrl: "autoSync: already synced, selfHeal on, back-off elapsed"
    Ctrl->>K8s: "SetAppOperation: sync only Deployment checkout"
    K8s-->>Op: "informer update: operation set"
    Op->>K8s: "apply Deployment checkout (no hooks)"
    Op->>Ctrl: "request refresh at CompareWithLatest"
```

### The self-heal back-off at v3.6.3

The controller has two mechanisms for spacing self-heal attempts, chosen at start-up in `cmd/argocd-application-controller/commands/argocd_application_controller.go`:

| Flag | `argocd-cmd-params-cm` key | Default | Effect |
|---|---|---|---|
| `--self-heal-backoff-timeout-seconds` | `controller.self.heal.backoff.timeout.seconds` | `2` | Initial back-off. When non-zero, an exponential back-off (`wait.Backoff`) is built and used |
| `--self-heal-backoff-factor` | `controller.self.heal.backoff.factor` | `3` | Multiplier per attempt |
| `--self-heal-backoff-cap-seconds` | `controller.self.heal.backoff.cap.seconds` | `300` | Largest delay |
| `--self-heal-timeout-seconds` | `controller.self.heal.timeout.seconds` | `0` | Fixed delay, used only when the back-off is disabled by setting the initial back-off to `0` |
| `--self-heal-backoff-cooldown-seconds` | `controller.self.heal.backoff.cooldown.seconds` | `330` | Parsed but never used. Deprecated since v3.3 |

`selfHealRemainingBackoff` steps a copy of the back-off once per previous self-heal attempt and subtracts the time since the last operation finished. Using the `delay` function of `k8s.io/apimachinery` v0.37.0 (`pkg/util/wait/backoff.go`), the delays before each self-heal attempt are:

| Attempt (counter before the attempt) | Delay after the previous operation finished |
|---|---|
| 1st (0) | none |
| 2nd (1) | 2 s |
| 3rd (2) | 6 s |
| 4th (3) | 18 s |
| 5th (4) | 54 s |
| 6th (5) | 162 s |
| 7th and later | 300 s |

When the delay has not elapsed, `autoSync` logs `Skipping auto-sync: already attempted sync to … with timeout … (retrying in …)` and puts the application back on the refresh queue for exactly the remaining time, so the next attempt does not wait for the next poll.

The counter resets whenever a sync that is not a self-heal runs. It is copied only from the previous operation and only on the self-heal path. A new commit, a source change or a manual sync creates an operation whose counter starts at zero. Nothing resets it just because the application stayed healthy for a while, which is what the cooldown flag once did.

> [!warning] The docs say 5 seconds; the code says otherwise
> `docs/user-guide/auto_sync.md` at v3.6.3 still says the sync "will be attempted again after self-heal timeout (5 seconds by default)". The flag default in code is `0`, and that fixed timeout is not even used while the exponential back-off is on, which it is by default. The code wins: the first self-heal is immediate and later ones follow the table above. `docs/operator-manual/argocd-cmd-params-cm.yaml` and `docs/operator-manual/server-commands/argocd-application-controller.md` agree with the code. The cooldown key is documented there as "Deprecated and has no effect", and `docs/operator-manual/upgrading/3.2-3.3.md` records the deprecation.

### The fight with another controller

Self-heal assumes Git is the only writer for the fields it manages. When something else keeps writing those fields, the two loop. Examples are a HorizontalPodAutoscaler (the Kubernetes controller that changes `replicas` based on load) when `replicas` is also in Git, a mutating admission webhook (a hook that rewrites objects as the API server accepts them), or an operator that owns a field. The back-off turns that loop from "constant" into "every five minutes", but it does not end it. The fix is to stop managing the contested field: remove it from Git, or ignore it with `ignoreDifferences` (and `RespectIgnoreDifferences=true` so that the sync does not overwrite it either; see [[05 - Sync Options]]).

## Automated prune

A resource "requires pruning" when it is tracked as belonging to the application ([[04 - Resource Tracking]]) but is no longer in the desired manifests. Manual syncs prune only when the user ticks "Prune". Automated syncs prune only when `automated.prune` is true, because `autoSync` copies that flag into `op.Sync.Prune`.

| Situation | `prune: false` | `prune: true` |
|---|---|---|
| A manifest is removed from Git | Resource keeps running. App stays `OutOfSync`. If that is the only drift, `autoSync` skips with "need to prune extra resources only but automated prune is disabled" | Resource is deleted during the next automated sync |
| The whole source renders zero resources (wrong path, broken generator) | Nothing deleted | Refused with `SyncError` "Skipping sync attempt to …: auto-sync will wipe out all resources" unless `allowEmpty: true` |
| A resource carries `argocd.argoproj.io/sync-options: Prune=false` | Not pruned | Still not pruned. The resource-level option overrides the policy ([[05 - Sync Options]]) |

> [!danger] `allowEmpty: true` removes the last guard
> The empty-application check is the only thing between a mistaken commit that empties a directory and the deletion of every resource the application owns, which can include `PersistentVolumeClaims` and namespaces. Enable `allowEmpty` only for applications that are genuinely allowed to be empty, such as a placeholder environment. For important data, also set `Prune=false` or `Delete=false` on the resources themselves.

What happens to resources that Argo CD does not track at all (orphans), and how application deletion cascades, is in [[11 - Orphaned Resources, Finalizers and Application Deletion]].

## Retries

An automated operation always has a retry strategy. `autoSync` creates the operation with `Retry: {Limit: 5}` and replaces it with `spec.syncPolicy.retry` when that is set. Manual syncs get only what the user asks for. The retry happens inside the same operation: `processRequestedAppOperation` turns a `Failed` or `Error` phase into `Running` with `retryCount` incremented and waits for `RetryStrategy.NextRetryAt`.

| Field | Default (`pkg/apis/application/v1alpha1/application_defaults.go`) | Notes |
|---|---|---|
| `retry.limit` | 5 for automated operations when `retry` is absent | `-1` means unlimited. `0` means no retries |
| `retry.backoff.duration` | `5s` | A bare number is read as seconds (`parseStringToDuration`) |
| `retry.backoff.factor` | `2` | Wait is `duration * factor^retryCount`, capped by `maxDuration` |
| `retry.backoff.maxDuration` | `3m` | |
| `retry.refresh` | `false` | When true, each retry drops the pinned revision and syncs the latest one: "Retrying operation with latest revisions" |

With the defaults, the retries of one failing automated sync start 5 s, 10 s, 20 s, 40 s and 80 s after each failure. After the fifth retry fails, the operation completes as failed, and the "already attempted and failed" rule stops further automated syncs for that revision.

> [!tip] `retry.refresh` for fast-moving branches
> Without `refresh`, a sync that failed because of a bad commit keeps retrying that bad commit even after the fix is pushed, until the retries run out. With `refresh: true`, the next retry picks up the fix.

## What automation locks out

Automation and some manual actions cannot coexist. The API server enforces this in `server/application/application.go`:

| Action | With automated sync enabled |
|---|---|
| Rollback (`argocd app rollback`) | Refused: "rollback cannot be initiated when auto-sync is enabled" |
| Manual sync to a revision other than `targetRevision` | Refused: "Cannot sync to …: auto-sync currently set to …" (dry runs allowed) |
| Sync with local manifests (`argocd app sync --local`) | Refused: "cannot use local sync when Automatic Sync Policy is enabled unless for dry run" |
| Ordinary manual sync | Allowed |

The logic is sound. The controller would revert any of those actions on its next refresh, so the API server refuses them up front. To roll back an automated application, revert the commit in Git, or disable automation first.

For Applications generated by an ApplicationSet, editing `spec.syncPolicy.automated` on the Application has no lasting effect, because the ApplicationSet controller rewrites it. How to toggle automation for one generated Application is in [[06 - Controlling Resource Modification and Deletion]].

## Example

Asha's `checkout` application in project `shop` should follow `main`, delete what is removed from Git, and undo manual drift. The `replicas` field is owned by a HorizontalPodAutoscaler, so it must not be fought over. Retries should pick up a fix pushed while a sync is failing.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: checkout
  namespace: argocd
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: checkout/overlays/prod
  destination:
    name: prod
    namespace: checkout
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
      allowEmpty: false
    syncOptions:
      - RespectIgnoreDifferences=true
    retry:
      limit: 5
      backoff:
        duration: 10s
        factor: 2
        maxDuration: 5m
      refresh: true
  ignoreDifferences:
    - group: apps
      kind: Deployment
      name: checkout
      jsonPointers:
        - /spec/replicas
```

Ravi keeps the controller's self-heal settings at their defaults, but writes them down explicitly so that nobody trusts the outdated "5 seconds" in the docs:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  controller.self.heal.backoff.timeout.seconds: "2"
  controller.self.heal.backoff.factor: "3"
  controller.self.heal.backoff.cap.seconds: "300"
```

> [!info] Built from
> `docs/user-guide/auto_sync.md`, `docs/user-guide/sync-options.md` (`RespectIgnoreDifferences`), `docs/operator-manual/argocd-cmd-params-cm.yaml` and the flag definitions in `cmd/argocd-application-controller/commands/argocd_application_controller.go` at v3.6.3. The Application was validated against the v3.6.3 CRD (custom resource definition). The ConfigMap is read at controller start-up, so the controller needs a restart after changing it.

What happens next:

- **A new commit on `main`** that touches `checkout/overlays/prod` makes the app `OutOfSync`. `autoSync` finds no attempt for the new revision and writes a full sync with `prune: true`. Hooks run, and the sync is recorded in history.
- **Ravi runs `kubectl edit` and changes the container image.** The cluster cache sees the change, the refresh compares against the synced revision, and `autoSync` takes the self-heal path. The first self-heal runs immediately and syncs only `Deployment checkout`, with no hooks and no history entry.
- **The HPA scales to 7 replicas.** `/spec/replicas` is ignored, so the app stays `Synced` and nothing happens.
- **A broken commit fails to apply.** The operation retries at 10 s, 20 s, 40 s, 80 s and 160 s, each time with the latest revision because of `refresh: true`. If Asha pushes a fix in that time, the next retry uses it.
- **Someone empties `checkout/overlays/prod`.** Every resource now requires pruning, so `autoSync` refuses and sets the `SyncError` condition instead of deleting the namespace's workloads.

## Under the hood

All paths are in `argo-cd` at v3.6.3.

1. **`cmd/argocd-application-controller/commands/argocd_application_controller.go`, `NewCommand`.** Defines the five self-heal flags with their environment variables `ARGOCD_APPLICATION_CONTROLLER_SELF_HEAL_*`. If `selfHealBackoffTimeoutSeconds != 0`, builds `&wait.Backoff{Duration: 2s, Factor: 3, Cap: 300s}` (with defaults) and passes it, together with `selfHealTimeoutSeconds`, to `controller.NewApplicationController`. `selfHealBackoffCooldownSeconds` is declared and bound to a flag but never read again.
2. **`controller/appcontroller.go`, `applicationEventHandlerFuncs` → `automatedSyncEnabled`.** When an update switches automation or self-heal from off to on, the handler logs `Enabled automated sync` and requests a refresh at `CompareWithLatest`, so the new policy acts within seconds.
3. **`handleObjectUpdated`.** A change to a managed resource in the cluster cache requests a refresh at `CompareWithRecent`. A change to an unmanaged resource only refreshes the tree (`ComparisonWithNothing`).
4. **`processAppRefreshQueueItem`.** After `CompareAppState` and `setAppManagedResources`, it evaluates `project.Spec.SyncWindows.Matches(app).CanSync(false, nil)`. If allowed, it calls `autoSync`, and sets or clears the `SyncError` condition from the result. Otherwise it logs `Sync prevented by sync window`.
5. **`autoSync`.** Runs the checks in the order described above, each with its own `Skipping auto-sync: …` log line. It builds the `Operation` with `InitiatedBy: {Automated: true}`, `Prune` from the policy, `SyncOptions` from `spec.syncPolicy.syncOptions`, and `Retry: {Limit: 5}` unless the spec sets one. On the self-heal path it copies `SelfHealAttemptsCount` from `status.operationState.operation.sync`, calls `selfHealRemainingBackoff`, increments the counter, and appends non-`Synced` resources to `op.Sync.Resources`. Then it applies the `allowEmpty` guard.
6. **`alreadyAttemptedSync`.** Returns false when there is no `operationState`. Treats a missing `syncResult` as attempted if the phase completed. When `newRevisionHasChanges`, compares revisions (`syncResult.Revision` or `syncResult.Revisions` for multi-source apps), then compares `spec.source` or `spec.sources` with `syncResult.Source` or `syncResult.Sources` using `reflect.DeepEqual`.
7. **`selfHealRemainingBackoff`.** Without a back-off: `selfHealTimeout - timeSinceOperation`. With one: copies it, sets `Steps` to the attempt count, calls `Step()` that many times and subtracts the time since `operationState.finishedAt`. A result of zero or less means "go now".
8. **`util/argo/argo.go`, `SetAppOperation`.** Gets the Application. If an `operation` is already set, returns `ErrAnotherOperationInProgress`, which `autoSync` treats as harmless (the informer copy was stale). Otherwise it sets `operation`, clears `status.operationState` and updates, retrying on conflicts. `autoSync` then writes the result back to the informer, emits a Kubernetes event with reason `OperationStarted` and message `Initiated automated sync to '<revisions>'`, and logs the same text.
9. **`processRequestedAppOperation`.** Runs the operation. On `Failed` or `Error` with retries left, sets phase `Running`, `finishedAt` to now, increments `retryCount`, and appends `Retrying attempt #N at <time>` to the message. On the next pass it waits for `NextRetryAt`, then clears the result (and the pinned revision if `retry.refresh` is set) and retries. When an automated operation completes, it requests a refresh at `CompareWithLatest`, not `CompareWithLatestForceResolve`, "because this would cause excessive Ls-Remote requests on monorepo commits".
10. **`controller/sync.go`, `SyncAppState`.** Refuses to run while a sync window blocks it. Passes `skipHooks = IsApplyStrategy() || len(syncOp.Resources) > 0` to gitops-engine, filters resources with `argo.ContainsSyncResource`, and calls `persistRevisionHistory` only when `len(syncOp.Resources) == 0`, the sync was not a dry run, and it succeeded.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| App is `OutOfSync` and never syncs on its own, no error | `automated.enabled: false`, or `--self-heal` set without `--sync-policy automated` | Check `spec.syncPolicy.automated`. Set `enabled: true` or remove the field |
| App is `OutOfSync` after a manual change and stays that way | `selfHeal` is off; the commit was already synced successfully | Enable `selfHeal`, or sync manually |
| `SyncError`: "Failed last sync attempt to …" and no new attempts | Retries exhausted for this revision | Fix and push a new commit, or sync manually after fixing the cause |
| `SyncError`: "auto-sync will wipe out all resources" | `prune: true`, `allowEmpty: false`, and the source rendered nothing that matches live resources (wrong path, broken generator, wrong tracking) | Fix the source. Set `allowEmpty: true` only if empty is legitimate |
| Resources removed from Git keep running | `prune` is off, or the resources carry `Prune=false` | Enable `prune`, or sync manually with prune |
| A sync every few minutes, forever, for the same resource | Self-heal fighting another writer (HPA, webhook, operator, defaulted field), now at the 300 s cap | Stop managing the field: remove it from Git, or `ignoreDifferences` plus `RespectIgnoreDifferences=true` |
| `PostSync` hook (for example a smoke test) did not run after a drift repair | Self-heal syncs are selective and skip hooks | Expected. Run checks out of band, or trigger a full sync |
| A commit to the monorepo does not sync this app | `manifest-generate-paths` says the commit did not touch it | Expected. Check the annotation's paths |
| Rollback button refused | Automated sync is on | Revert in Git, or disable automation first |
| Automated sync does not start in the evening | A sync window denies it ("Sync prevented by sync window" in logs) | See [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| Changes to `syncPolicy.automated` on a generated Application are undone | The ApplicationSet controller owns the field | Use `ignoreApplicationDifferences` on the ApplicationSet ([[06 - Controlling Resource Modification and Deletion]]) |

## Debugging

Start with the application's status and conditions:

```bash
argocd app get checkout
kubectl -n argocd get application checkout -o jsonpath='{.status.conditions}'
kubectl -n argocd get application checkout -o jsonpath='{.status.operationState.operation.initiatedBy}{"\n"}{.status.operationState.operation.sync.autoHealAttemptsCount}{"\n"}{.status.operationState.phase}{"\n"}{.status.operationState.message}'
```

`initiatedBy.automated: true` marks an automated operation. A non-empty `sync.resources` list on an automated operation together with `autoHealAttemptsCount` marks a self-heal.

Kubernetes events on the Application show automated syncs starting:

```bash
kubectl -n argocd get events --field-selector involvedObject.name=checkout,reason=OperationStarted
```

Controller log lines from `autoSync`, all at info level unless noted (filter the controller log by `application=checkout`):

| Log line | Meaning |
|---|---|
| `Skipping auto-sync: another operation is in progress` | An operation is already set |
| `Skipping auto-sync: deletion in progress` | The Application is being deleted |
| `Skipping auto-sync: application status is Synced` (or `Unknown`) | Nothing to do, or comparison failed |
| `Skipping auto-sync: need to prune extra resources only but automated prune is disabled` | Only prunable drift, `prune` off |
| `Skipping auto-sync: failed previous sync attempt to … and will not retry for …` (warning) | Same revision failed before |
| `Skipping auto-sync: most recent sync already to …` | Already synced, `selfHeal` off |
| `Skipping auto-sync: already attempted sync to … with timeout … (retrying in …)` | Self-heal back-off pending |
| `Skipping sync attempt to …: auto-sync will wipe out all resources` (warning) | `allowEmpty` guard |
| `Initiated automated sync to '…'` | Operation written |
| `Sync prevented by sync window` | Window denies automated sync |
| `Enabled automated sync` | Policy switched on; immediate refresh requested |

Metrics: `argocd_app_info` carries an `autosync_enabled` label and the current `sync_status` and `health_status`. `argocd_app_sync_total{phase}` counts completed operations, and a steadily rising count for one application with no new commits is the signature of a self-heal fight. `argocd_app_condition{condition="SyncError"}` is exported only if `SyncError` is listed in `controller.metrics.application.conditions`. See [[03 - Argo CD Metrics and Alerting]].

The tracing span `controller.autoSync` wraps the whole function ([[04 - Logs, Tracing and Observability]]).

## When to use automated sync, self-heal and prune

| Situation | Automated | `selfHeal` | `prune` | Why |
|---|---|---|---|---|
| Development and preview environments | yes | yes | yes | Fast feedback, drift is noise, deletions are cheap |
| Production with Git as the only change path | yes | yes | yes, plus `Prune=false` or `Delete=false` on stateful resources | Git is the truth, and drift is a defect to undo |
| Production where operators sometimes hot-fix live | yes | no | yes | New commits deploy; humans can still act during incidents, but must reconcile Git afterwards |
| Change-controlled releases that need a human approval step | no, or yes with deny sync windows | n/a | n/a | A person or a window decides when ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]) |
| Applications whose fields are also written by other controllers | yes | only after every contested field is ignored | as usual | Otherwise self-heal loops at the back-off cap |
| Bootstrapping an app-of-apps root | yes | yes | carefully | With prune on, removing a child Application's manifest from Git deletes that child Application, and with its finalizer its resources too ([[02 - App of Apps and Cluster Bootstrapping]]) |
| Anything you need to roll back with the Argo CD rollback button | no | n/a | n/a | Rollback is refused while automation is on |

## Sources

- `argo-cd` `controller/appcontroller.go`, `autoSync`, `alreadyAttemptedSync`, `selfHealRemainingBackoff`, `processAppRefreshQueueItem`, `processRequestedAppOperation`, `handleObjectUpdated`, `automatedSyncEnabled`, `applicationEventHandlerFuncs`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, `syncWindowPreventsSync`, at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `NewCommand` (self-heal flags), at v3.6.3
- `argo-cd` `cmd/util/app.go`, `SetAppSpecOptions` and `AddAppFlags`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `SyncPolicy`, `SyncPolicyAutomated`, `IsAutomatedSyncEnabled`, `RetryStrategy`, `NextRetryAt`, `Backoff`, `SyncOperation.SelfHealAttemptsCount`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/application_defaults.go`, retry defaults, at v3.6.3
- `argo-cd` `util/argo/argo.go`, `SetAppOperation`, `ContainsSyncResource`, at v3.6.3
- `argo-cd` `server/application/application.go`, `Sync`, `resolveSourceRevisions`, `Rollback`, at v3.6.3
- `argo-cd` `controller/metrics/metrics.go`, `argocd_app_info`, `argocd_app_sync_total`, `argocd_app_condition`, at v3.6.3
- `argo-cd` `docs/user-guide/auto_sync.md` at v3.6.3
- `argo-cd` `docs/user-guide/sync-options.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/server-commands/argocd-application-controller.md` at v3.6.3
- `argo-cd` `docs/operator-manual/upgrading/3.2-3.3.md` ("Deprecated --self-heal-backoff-cooldown-seconds flag") at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Controlling-Resource-Modification.md` at v3.6.3
- `k8s.io/apimachinery` `pkg/util/wait/backoff.go`, `Backoff.Step` and `delay`, at v0.37.0 (the version pinned in argo-cd `go.mod` at v3.6.3)

## Key takeaways

- Automated sync is a step at the end of every refresh, not a separate loop. It only fires when the app is `OutOfSync`, no operation is running, the app is not deleting and sync windows allow it.
- It fires once per revision and source. A failed revision is not retried automatically beyond the operation's retry policy (5 retries by default for automated operations).
- `selfHeal` re-syncs at the same revision after drift. Self-heal syncs touch only non-`Synced` resources, skip hooks and write no history.
- The self-heal back-off at v3.6.3 is: immediately, then 2 s, 6 s, 18 s, 54 s, 162 s, then every 300 s. The counter resets on any sync that is not a self-heal. The cooldown flag does nothing, and the docs' "5 seconds" is stale.
- `prune` lets automated syncs delete what Git no longer describes. `allowEmpty: false` refuses a sync that would delete everything.
- Automation locks out rollback, syncing to another revision, and local syncs. Roll back by reverting Git.
- Self-heal plus another writer equals a perpetual loop. Ignore the contested field instead of relying on the back-off.

## Common misconceptions

- **"Automated sync retries a broken commit until it works."** It retries within one operation (5 times by default) and then stops for that revision until something changes.
- **"Self-heal is a full re-sync."** It is a selective sync of the drifted resources, without hooks and without a history entry.
- **"Self-heal waits 5 seconds between attempts."** At v3.6.3 the first attempt is immediate and later ones back off exponentially from 2 s to a 300 s cap.
- **"The cooldown setting resets the self-heal back-off after 330 seconds."** The flag is parsed and ignored. Only a non-self-heal sync resets the counter.
- **"`--self-heal` on the CLI turns on automation."** On an app without `automated`, it creates the block with `enabled: false`.
- **"Prune deletes anything in the namespace that is not in Git."** Prune only deletes resources tracked as belonging to the application. Untracked resources are orphans ([[11 - Orphaned Resources, Finalizers and Application Deletion]]).
- **"Turning on self-heal makes Argo CD watch the cluster."** The cluster cache watches managed resources anyway. Self-heal only changes what `autoSync` does with the resulting `OutOfSync`.

## Self-check questions

1. List, in order, the conditions under which `autoSync` returns without writing an operation.
2. A commit fails to apply and all retries fail. Ten minutes later nothing has changed. Why does the controller not try again, and name three things that would make it try?
3. Ravi deletes a ConfigMap by hand from an app with `selfHeal: true`. Describe the sync that follows: which resources, whether hooks run, and whether `status.history` grows.
4. An HPA and Git disagree about `replicas` on an app with self-heal. At what times relative to the first drift do the first seven self-heal syncs start, assuming each sync takes negligible time?
5. Why does `autoSync` refuse to sync when `prune: true` and every resource requires pruning, and which field changes that?
6. Why does the API server refuse a rollback for an automated application, rather than letting it happen?
7. A team set `controller.self.heal.timeout.seconds: "30"` to slow down self-heal. Why did nothing change, and what should they set instead?

> [!success]- Answers
> 1. Automation disabled; an operation already set; deletion in progress; sync status not `OutOfSync`; only prunable drift with `prune` off; already attempted and failed (returns a `SyncError` condition); already attempted and succeeded with `selfHeal` off; self-heal back-off not yet elapsed (requeues a refresh); `prune` on, `allowEmpty` off and every resource requires pruning (`SyncError`). Separately, the caller skips `autoSync` entirely when a sync window denies automated syncs.
> 2. `alreadyAttemptedSync` finds that this revision and source were already attempted and the last phase was not successful, so `autoSync` returns the "Failed last sync attempt" condition. A new commit that changes the app's manifests, a change to the app's source fields (for example `targetRevision` or Helm parameters), or a manual sync would all lead to a new attempt. With `retry.refresh: true`, a fix pushed during the retries would also be picked up.
> 3. The ConfigMap becomes `Missing`, so the app is `OutOfSync`. The commit was already synced successfully, `selfHeal` is on and the counter is 0, so the first self-heal runs immediately. The operation's `resources` list contains only the non-`Synced` resources (the ConfigMap). Because the list is non-empty, hooks are skipped and no history entry is recorded.
> 4. Immediately (0 s), then each one after the previous finished: +2 s, +6 s, +18 s, +54 s, +162 s, +300 s. Cumulatively about 0, 2, 8, 26, 80, 242 and 542 seconds.
> 5. A source that suddenly renders nothing is far more likely to be a mistake (wrong path, broken generator, tracking change) than an intended "delete everything". `allowEmpty: true` permits it.
> 6. The controller would immediately sync the app back to `targetRevision` on its next refresh, undoing the rollback. Refusing it makes the conflict visible and forces the team to either revert in Git or disable automation.
> 7. The fixed timeout is only used when the exponential back-off is disabled, and the back-off is on by default (initial 2 s). They should tune `controller.self.heal.backoff.timeout.seconds`, `controller.self.heal.backoff.factor` and `controller.self.heal.backoff.cap.seconds`, or set the back-off timeout to `0` to switch to the fixed timeout.

## Exercises

1. Read `autoSync` and `alreadyAttemptedSync` in `controller/appcontroller.go` at v3.6.3. For a multi-source application, write down which status fields are compared with which spec fields, and predict what happens when only the second source's `targetRevision` changes.
2. Using the `delay` function in `k8s.io/apimachinery/pkg/util/wait/backoff.go`, compute the self-heal delays for `backoff.timeout.seconds=5`, `factor=2`, `cap=120`. At which attempt does the cap first apply?
3. Design the sync policy, sync options and annotations for an application that contains a StatefulSet with `PersistentVolumeClaims`, a Deployment scaled by an HPA, and a database-migration `PreSync` hook. Justify each choice, including what happens to the hook during self-heal.
4. A colleague proposes running `argocd app set --sync-policy automated` in a pipeline to "make sure automation is on". Read `SetAppSpecOptions` in `cmd/util/app.go` and explain what this does to an app that already has `prune: true` and `selfHeal: true`. Propose a safer command.
5. If you have a test cluster, enable self-heal on a throwaway application, run `kubectl scale` on one of its Deployments three times in a row, and compare the controller's `retrying in …` log lines with the table in this chapter.

## What changed in your mental model?

Before: automated sync is a background loop that keeps the cluster equal to Git, and self-heal is the same loop applied more aggressively. After: automated sync is a decision made at the end of each refresh, guarded by a sequence of checks, and it acts once per revision. Self-heal is a separate path for "same revision, drifted cluster" that repairs only the drifted resources, skips hooks, and backs off exponentially when it keeps losing. Prune is a separate permission, guarded against the one mistake that deletes everything.

## Can you explain this to a teammate?

A teammate says: "Our app failed to sync last night and Argo CD just gave up. Automated sync is broken." In two minutes, explain the "one attempt per revision" rule, the default of five retries for automated operations, the `SyncError` condition they should have alerted on, and the two ways (`retry.refresh`, or a new commit) to get it moving again.

## Red-team this design

> The platform team enables `automated: {prune: true, selfHeal: true, allowEmpty: true}` on every Application through an ApplicationSet template, "so that nothing ever drifts". Replicas are set in Git and every Deployment also has an HPA. The cluster runs a policy engine with a mutating webhook that injects sidecar resource limits. Database StatefulSets live in the same applications as the stateless services. To slow down noisy self-healing they set `controller.self.heal.timeout.seconds: "600"`. Rollbacks are done with the Argo CD rollback button.

What can go wrong?

> [!success]- Discussion
> - **HPA and replicas in Git:** every scale event makes the app `OutOfSync`, and self-heal scales it back. With the back-off this becomes a sync every 300 s per application, fighting the autoscaler during exactly the load spikes it exists for. Remove `replicas` from Git or ignore it with `RespectIgnoreDifferences=true`.
> - **Mutating webhook:** if the injected fields show up in the diff, every application is permanently `OutOfSync` and self-healing at the cap. Use server-side diff or `ignoreDifferences` for the injected fields ([[02 - How Diffing Works]], [[03 - Diff Customization and ignoreDifferences]]).
> - **`allowEmpty: true` everywhere:** a bad generator, a renamed directory or a broken Kustomize overlay renders nothing, and automated prune deletes every resource, including the StatefulSets. Their `PersistentVolumeClaims` may be deleted with them, depending on the StatefulSet's PVC retention policy. Keep `allowEmpty: false` and protect stateful resources with `Prune=false` or `Delete=false`.
> - **`controller.self.heal.timeout.seconds`:** has no effect while the exponential back-off is on (the default), so nothing slowed down. The back-off keys are the right lever.
> - **Rollback button:** refused for every automated application. The team discovers this during an incident. Plan for rollback by Git revert.
> - **Editing automation per app:** the ApplicationSet rewrites `syncPolicy`, so an on-call engineer cannot pause one app by editing it. Plan an `ignoreApplicationDifferences` rule or a sync window as the pause mechanism.
> - **Hooks:** if any application relies on `PostSync` hooks for verification, self-heal repairs will never run them.

## Common interview and system-design question

*"How would you configure Argo CD so production stays equal to Git, without causing outages?"* A strong answer turns on automated sync with `selfHeal` and `prune`, then explains the guards. Automated sync acts once per revision, so failures need alerting on the `SyncError` condition rather than hoping for retries. Self-heal back-off is no substitute for removing fields that other controllers own (HPA replicas, webhook-injected fields). `allowEmpty` stays false, and stateful resources get `Prune=false` or `Delete=false`. Sync windows provide the change-freeze mechanism. Rollback is done by reverting Git, because the rollback API is disabled under automation. Strong candidates add that self-heal syncs skip hooks, and that `retry.refresh` lets a fix pushed during retries take effect.

## What to build next

Write the alert rules that would have caught each failure in the red-team scenario. Start with a `SyncError` condition alert and a "syncs per hour without new commits" alert built on `argocd_app_sync_total`, using [[03 - Argo CD Metrics and Alerting]]. Then read [[08 - Selective Sync, Sync Windows and Skip Reconcile]] to add a change freeze on top of automation.

**Next:** [[08 - Selective Sync, Sync Windows and Skip Reconcile]]
