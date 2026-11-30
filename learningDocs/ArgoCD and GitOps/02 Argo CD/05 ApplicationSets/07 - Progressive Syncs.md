#argocd #applicationset #sync #promotion #progressive-delivery

# Progressive syncs

> [!abstract] What you will learn
> - What ApplicationSet progressive syncs (Beta at v3.6.3) do, and the one thing they stage: the *sync* of generated Applications, never the change to their spec in the cluster or in Git.
> - How the `RollingSync` strategy groups Applications into steps with label `matchExpressions`, how `maxUpdate` limits each step, and how `deletionOrder: Reverse` tears them down in reverse step order.
> - The per-Application state machine the controller keeps in `status.applicationStatus` (`Waiting`, `Pending`, `Progressing`, `Healthy`) and the exact rule for moving to the next step.
> - What RollingSync does to the generated Applications: automated sync switched off, a sync `operation` written by `applicationset-controller` with a retry limit of 5, the revision pinned to the one recorded for the step.
> - Where the docs and the code disagree at v3.6.3: sync windows with `manualSync`, the "warnings in the logs" for automated sync policies, what "reverse deletion" covers, and how many Applications get refreshed.
> - How to debug a stuck rollout with the ApplicationSet conditions, `status.applicationStatus`, controller log lines and the `argocd_appset_progressive_sync_*` metrics.

## The problem

Ravi runs one ApplicationSet that puts the `guestbook` add-on on three clusters: `in-cluster` (where the team tests), `staging` and `prod`. Asha merges a change to the shared base in `git.example.com/platform/addons.git`. With the default behaviour every generated Application sees the new commit at the same moment, and if they all have automated sync ([[07 - Automated Sync, Self-Heal and Prune]]), the change lands on `prod` at the same time as on `in-cluster`. A broken change breaks every cluster at once.

Separate ApplicationSets per environment, or per-environment version pins, avoid this, and [[06 - Environments and Promotion Models]] compares those designs. Progressive syncs are the in-controller answer for one specific shape of change: one commit that should reach every environment, but in order, with each group healthy before the next one starts. The ApplicationSet controller, which normally only creates, updates and deletes Applications ([[01 - ApplicationSet Controller Architecture]]), takes over the job of *syncing* them, one step at a time.

> [!warning] Beta feature, off by default
> `docs/operator-manual/feature-maturity.md` at v3.6.3 lists "AppSet Progressive Syncs" as **Beta**, introduced in v2.6.0, covering `spec.strategy.*`, `status.applicationStatus.*` and the enabling flag. Beta features carry no backward-compatibility guarantee ([[09 - Release Cadence, Support and Feature Maturity]]). The feature page itself (`docs/operator-manual/applicationset/Progressive-Syncs.md`) carries the banner "Beta Feature (Since v3.3.0)" and still calls it "an experimental feature" that "must be explicitly enabled".

## Turning it on

The controller ignores `spec.strategy` unless progressive syncs are enabled for the whole ApplicationSet controller. The three switches all feed one flag, read in `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`:

| Where | Key | Default |
|---|---|---|
| Controller argument | `--enable-progressive-syncs` | `false` |
| Environment variable | `ARGOCD_APPLICATIONSET_CONTROLLER_ENABLE_PROGRESSIVE_SYNCS` | `false` |
| `argocd-cmd-params-cm` ConfigMap | `applicationsetcontroller.enable.progressive.syncs` | `"false"` |
| Controller argument | `--refresh-grace-period-seconds` (env `ARGOCD_APPLICATIONSET_CONTROLLER_REFRESH_GRACE_PERIOD_SECONDS`) | `30` |

The fourth row is the minimum time the controller waits before it starts asking the application controller to refresh Applications it considers stale (see "Making sure the data is fresh" below). Its help text is "The minimum grace period before a progressive sync may start refreshing outdated applications".

> [!danger] A `RollingSync` strategy without the flag does nothing
> When the flag is off, `Reconcile` clears any `status.applicationStatus` entries and never calls the progressive sync code. Every generated Application is updated at once, and automated sync is **not** switched off, so an ApplicationSet that says `type: RollingSync` behaves exactly like `AllAtOnce`. Nothing on the ApplicationSet tells you the strategy was ignored.

## Strategies

`spec.strategy` (type `ApplicationSetStrategy` in `pkg/apis/application/v1alpha1/applicationset_types.go`) has three fields:

| Field | Values | Meaning |
|---|---|---|
| `type` | `AllAtOnce` (default), `RollingSync` | How changes to generated Applications are rolled out |
| `rollingSync.steps[]` | list of `matchExpressions` plus optional `maxUpdate` | The ordered groups, used only with `RollingSync` |
| `deletionOrder` | `AllAtOnce` (default), `Reverse` | The order in which Applications are deleted when the ApplicationSet is deleted |

`RollingSync` counts as enabled only when `type` is exactly `RollingSync`, `rollingSync` is set, and it has at least one step (`RollingSyncStrategyEnabled` in `applicationset/progressivesync/progressive_sync.go`). With `type: RollingSync` and an empty step list, `Reconcile` sets an `ErrorOccurred` condition with the message "No steps defined for rollout" and requeues after three minutes **before** creating or updating any Application, so the ApplicationSet stops generating anything until you fix it.

### What RollingSync stages and what it does not

This is the single most important fact in the chapter, and it is easy to miss because the feature page says the strategy controls "the order in which the ApplicationSet controller will create or update the Applications". In the code, it controls the order of **syncs**:

- Every generated Application is created and every spec change is written to every Application in the same reconcile. `SyncDesiredApplications` returns all desired Applications, and `Reconcile` passes all of them to `createOrUpdateInCluster`. Only the Applications whose step is allowed to go get a sync `operation` attached.
- The Applications in later steps therefore show `OutOfSync` until their step comes, which is the visible symptom of "staged sync, not staged desired state". Git also shows `prod`'s new desired state the moment the commit lands, as [[06 - Environments and Promotion Models]] points out.

```mermaid
flowchart LR
    G["Generators produce desired Applications"] --> W["All Application specs written now"]
    W --> S1["Step 1 Applications get a sync operation"]
    S1 --> H1{"Every step 1 app Healthy?"}
    H1 -->|"yes"| S2["Step 2 Applications get a sync operation"]
    H1 -->|"no"| Wait["Wait, no timeout"]
    S2 --> H2{"Every step 2 app Healthy?"}
    H2 -->|"yes"| S3["Next step"]
```

### Selecting Applications into steps

Each step selects generated Applications by their **labels**, so the template must put a label on every Application (`metadata.labels` in the template, [[05 - ApplicationSet Templates and Go Templates]]). The matching rules, from `buildAppDependencyList` and `labelMatchedExpression`:

| Rule | Behaviour in code |
|---|---|
| Operators | Only `In` and `NotIn`. Any other operator (for example `Exists`) is an invalid expression: the Application is not selected by that step, and the step is reported in the `InvalidRolloutConfig` condition |
| Several expressions in one step | All must match (AND) |
| Several values in one expression | `In` matches if the label value is any of them; `NotIn` fails if it is any of them |
| Label key missing | `In` does not match. `NotIn` **does** match: an Application without the label is selected by a `NotIn` step |
| Application matched by two steps | It is listed in both steps (so both steps wait for it), its recorded step is the first, and a warning is logged and reported in `InvalidRolloutConfig` |
| Application matched by no step | It gets step `-1`, is never synced by RollingSync, and "needs to be manually synced through the CLI or UI" (feature page) |
| Step that matches nothing | Reported in `InvalidRolloutConfig` as "Steps [...] have no applications matching their criteria"; it does not block the rollout |

The selection uses only labels on the generated Application objects. It is not the Kubernetes label selector library, so the `Exists` and `DoesNotExist` operators you may know from Deployments are not available.

### `maxUpdate`

`maxUpdate` limits how many Applications in one step may be in `Pending` or `Progressing` at once. It is an integer or a percentage string (`intstr.IntOrString`).

| Value | Effect (from `UpdateApplicationSetApplicationStatusProgress`) |
|---|---|
| unset | No limit: all selected Applications in the step start together (the docs call it "default is 100%") |
| `0` or `"0%"` | No Application in the step is ever started by RollingSync: the step must be synced by hand. The feature page's example uses this as a manual gate for a QA step |
| integer `n` | At most `n` at once |
| percentage | Scaled against the number of Applications counted in that step, **rounded down** (`GetScaledValueFromIntOrPercent(..., false)`), but never below 1 for any value other than `"0%"` |
| invalid string (for example `"two"`) | Logged as "AppSet has a invalid maxUpdate value ..., ignoring maxUpdate logic for this step" and reported in `InvalidRolloutConfig`. Despite "ignoring", the limit is not removed: `GetScaledValueFromIntOrPercent` returns 0 with the error, and the floor for string values raises it to 1, so the step runs one Application at a time |

> [!warning] Unselected Applications inflate step 1's percentage base
> In `UpdateApplicationSetApplicationStatusProgress`, the step of each status entry is looked up with `appStepMap[appStatus.Application]`. An Application matched by no step has no entry in that map, and a Go map lookup of a missing key returns `0`, which is the index of the **first** step. So at v3.6.3 Applications that no step selects are counted in step 1's total when a percentage `maxUpdate` is scaled. They are never started (they are not in the sync set), but a `maxUpdate: 50%` on step 1 can let more step-1 Applications run at once than you expect. This is a reading of the code, not documented behaviour; select every Application into some step to avoid it.

### `deletionOrder: Reverse`

With `deletionOrder: Reverse` (case-insensitive) on a working `RollingSync` strategy, deleting the **ApplicationSet** deletes its Applications in reverse step order: the last step first. The code path is `PerformReverseDeletion`, called from `Reconcile` only when the ApplicationSet has a `deletionTimestamp`. It deletes the Applications of the current reverse step, requeues every 10 seconds until they are gone, then moves on, and only then removes the ApplicationSet's `resources-finalizer.argocd.argoproj.io` finalizer. When progressive syncs are enabled and `deletionOrder` is `Reverse`, the controller adds that finalizer to the ApplicationSet itself if it is missing, so Kubernetes cannot remove the ApplicationSet before the ordered teardown finishes.

> [!info] Docs versus code
> The feature page says `deletionOrder` "controls the order in which applications are deleted when they are removed from the ApplicationSet". In the code at v3.6.3 the reverse order applies only when the ApplicationSet itself is being deleted. Applications that drop out of the generator output are deleted by `deleteInCluster` in the normal way, all at once, subject to the ApplicationSet's sync policy ([[06 - Controlling Resource Modification and Deletion]]).

An Application that stays in deletion for more than two minutes (`staleCacheThreshold`) is re-read straight from the API server, bypassing the controller's cache. If the API server says it is gone, the stale cache entry is evicted and the teardown continues; if it is really still there, the reconcile returns the error "application has not been deleted in over 2 minutes" and controller-runtime retries with back-off. A child stuck on its own finalizer ([[11 - Orphaned Resources, Finalizers and Application Deletion]]) therefore keeps the ApplicationSet in `Terminating`.

## The per-Application state machine

For every Application it owns, the controller keeps one entry in `status.applicationStatus` (`ApplicationSetApplicationStatus`): the Application name, `status`, `step` (1-based, or `-1`), `targetRevisions`, `message` and `lastTransitionTime`. The four status values are defined as `ProgressiveSyncStatusCode` constants:

```mermaid
flowchart LR
    Wt["Waiting"] -->|"step allowed and maxUpdate has room"| P["Pending"]
    P -->|"a sync operation started after the Pending transition"| Pr["Progressing"]
    P -->|"InvalidSpecError or UnknownError condition"| Pr
    Pr -->|"Application Healthy and Synced"| H["Healthy"]
    Wt -->|"already Synced and Healthy"| H
    H -->|"new revision or spec change"| Wt
    Pr -->|"new revision or spec change"| Wt
```

The transitions, from `UpdateApplicationSetApplicationStatus` and `UpdateApplicationSetApplicationStatusProgress`:

1. **New entry.** An Application with no entry starts as `Waiting` with the message "No Application status found, defaulting status to Waiting".
2. **Back to `Waiting`.** If the Application's resolved revisions (`status.sync.revision` or `status.sync.revisions`, read with `ApplicationStatus.GetRevisions`) differ from the recorded `targetRevisions`, or the desired spec differs from the live spec, the entry goes back to `Waiting`, whatever its state was, with one of three messages: "Application has pending changes, setting status to Waiting", "... (spec differs) ..." or "... (revision and spec differ) ...". The spec comparison applies the ApplicationSet's `ignoreApplicationDifferences` and first switches automated sync off on the desired copy, so the controller's own change does not count as a difference.
3. **`Waiting` to `Healthy` with no sync.** A `Waiting` Application that is already `Synced` and `Healthy` goes straight to `Healthy` ("Application resource has synced, updating status to Healthy"); one that is `Synced` but not healthy goes to `Progressing`. A change that does not affect an Application therefore never blocks its step, and **a manual sync by a person counts**: if Asha syncs a later-step Application by hand and it becomes healthy, RollingSync accepts it.
4. **`Waiting` to `Pending`.** When the Application's step is in the set returned by `getAppsToSync` and the step's `maxUpdate` has room, the entry becomes `Pending` ("Application moved to Pending status, watching for the Application resource to start Progressing"). On a reconcile where the entry is `Pending`, `SyncDesiredApplications` attaches the sync operation.
5. **`Pending` to `Progressing`.** Once the Application has been reconciled after the `Pending` transition and its `operationState.startedAt` is later than that transition, the entry becomes `Progressing`, whether the operation succeeded, completed with errors or is still running. If the Application instead carries an `InvalidSpecError` or `UnknownError` condition it also becomes `Progressing` ("Application resource has error and cannot sync"), so that it is visible as stuck rather than silently `Pending`.
6. **`Progressing` to `Healthy`.** Only when the Application's health is `Healthy` **and** its sync status is `Synced`.

The code comment in step 5 states the design choice directly: "If a sync fails or has errors, the Application should be configured with retry. It is not the appset's job to retry failed syncs". RollingSync never re-triggers a failed sync; the operation's own retry policy is all you get.

### The rule for moving to the next step

`getAppsToSync` walks the steps in order. It adds every Application of the current step to the sync set, then checks whether the step is complete. The step is complete only if every Application in it exists, has a status entry, and that entry is `Healthy`:

```go
appStatus := applicationSet.Status.ApplicationStatus[idx]
if appStatus.Status != argov1alpha1.ProgressiveSyncHealthy {
	// At least one application in this wave is not yet healthy. We cannot proceed to the next wave
	syncNextWave = false
	break
}
```

If any Application is not `Healthy`, the walk stops and later steps stay out of the sync set. There is no timeout, no failure threshold and no automatic rollback: a single `Degraded` or `Suspended` Application in step 2 holds step 3 forever. That matches what [[06 - Environments and Promotion Models]] says: a step advances only when every Application in the current step is `ProgressiveSyncHealthy`. Health here is Argo CD's application health ([[09 - Health Assessment and Lua Health Checks]]), so the gate is only as good as your health checks; the feature page notes that Deployments, StatefulSets, DaemonSets and Argo Rollouts work because "the Application enters a "Progressing" state while pods are being rolled out".

### What the controller writes into each Application

`SyncDesiredApplications` changes every desired Application before it is written:

- **Automated sync off.** `disableAutomatedSync` sets `spec.syncPolicy.automated.enabled: false` on every generated Application that has an `automated` block. It does not delete the block, so `prune` and `selfHeal` stay in the spec but do nothing. Self-heal is therefore gone for every Application under RollingSync.
- **Prune carried into the operation.** If the template had automated sync enabled, its `automated.prune` value becomes the sync operation's `prune`. A template without automated sync gets `prune: false`.
- **A sync operation, only for `Pending` Applications in an allowed step.** `syncApplication` builds an `Operation` with `initiatedBy.username: applicationset-controller`, `initiatedBy.automated: true`, the info entry "Reason: ApplicationSet RollingSync triggered a sync of this Application resource", `retry.limit: 5` (the comment says it aligns with the application controller's auto-sync default), the Application's `syncPolicy.retry` instead when one is set, and the Application's `syncPolicy.syncOptions`.
- **The revision pinned.** The operation syncs to the `targetRevisions` recorded in the Application's status entry, not to "whatever HEAD is now". The code comment gives the reason: "so a commit that lands mid-rollout cannot hijack a step that is already in flight". With multiple sources all revisions are pinned (`operation.sync.revisions`).

The operation is written as part of the normal update in `createOrUpdateInCluster` ("allow setting the Operation field to trigger a sync operation on an Application"). From there the application controller runs it like any other operation ([[01 - Refresh, Hard Refresh and Sync]]).

> [!warning] `create-only` and `create-delete` policies silently stop RollingSync
> The operation reaches the Application only through `createOrUpdateInCluster`, which `Reconcile` calls only when the ApplicationSet's effective policy allows updates (`sync` or `create-update`). Under `create-only` or `create-delete` the controller calls `createInCluster` instead, which never touches existing Applications, so no RollingSync operation is ever written to them. The `status.applicationStatus` entries still move to `Pending` and stay there. Policies are covered in [[06 - Controlling Resource Modification and Deletion]].

### Sync windows: automated, not manual

The feature page says that "a RollingSync will respect sync windows just as if a user had clicked the "Sync" button in the Argo UI". That is true in that the operation is subject to the project's sync windows ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]). But the operation is marked `initiatedBy.automated: true`, and `syncWindowPreventsSync` in `controller/sync.go` computes `isManual = !app.Status.OperationState.Operation.InitiatedBy.Automated`. So for sync windows a RollingSync operation counts as an **automated** sync: a deny window with `manualSync: true` lets a person's click through but blocks RollingSync. A blocked operation stays running with the message "Sync operation blocked by sync window", and the step waits.

### Making sure the data is fresh

The step decision is only as good as the Applications' `status.sync` and `status.health`. Since v3.6 (`docs/operator-manual/upgrading/3.5-3.6.md`, "Progressing through steps now relies on annotation in Progressive Sync"), the controller will not progress while Applications might be stale. `ensureApplicationsReconciled` runs before `getAppsToSync`:

1. It finds the latest `lastTransitionTime` among entries that went to `Waiting` because of a change (new Applications are ignored).
2. If there is none, it proceeds.
3. If the refresh grace period (default 30 seconds) has not passed since that time, it returns "not ready" and the rollout waits ("Within grace period, waiting for reconciliation").
4. Otherwise, every Application whose `status.reconciledAt` is older than that time, and that has no refresh already requested, gets the `argocd.argoproj.io/refresh: normal` annotation (`argoutil.RefreshApp`), and the rollout waits until all Applications have reconciled after that time.

The upgrade note says the controller "adds refresh annotation to all owned applications". The code is narrower: only Applications that have not reconciled since the change and have no pending refresh request are annotated. On a large ApplicationSet this still produces a burst of refreshes, which the note warns can delay progress. Every annotation increments `argocd_appset_app_refresh_total`.

## Example

Ravi's ApplicationSet rolls the `guestbook` add-on through three steps. `in-cluster` (labelled `env: dev`) goes first, `staging` second, and `prod` last, with `maxUpdate: 1` so that when more production clusters are added to the list they go one at a time. Deleting the ApplicationSet removes `prod` first.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: guestbook
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - list:
        elements:
          - cluster: in-cluster
            url: https://kubernetes.default.svc
            env: dev
          - cluster: staging
            url: https://staging.example.com:6443
            env: staging
          - cluster: prod
            url: https://prod.example.com:6443
            env: prod
  strategy:
    type: RollingSync
    deletionOrder: Reverse
    rollingSync:
      steps:
        - matchExpressions:
            - key: env
              operator: In
              values:
                - dev
        - matchExpressions:
            - key: env
              operator: In
              values:
                - staging
        - matchExpressions:
            - key: env
              operator: In
              values:
                - prod
          maxUpdate: 1
  template:
    metadata:
      name: 'guestbook-{{.cluster}}'
      labels:
        env: '{{.env}}'
    spec:
      project: platform
      source:
        repoURL: https://git.example.com/platform/addons.git
        targetRevision: main
        path: 'guestbook/overlays/{{.env}}'
      destination:
        server: '{{.url}}'
        namespace: guestbook
      syncPolicy:
        automated:
          prune: true
        retry:
          limit: 3
          backoff:
            duration: 10s
            factor: 2
            maxDuration: 3m
        syncOptions:
          - CreateNamespace=true
```

What the controller does with it, assuming progressive syncs are enabled:

- All three Applications are created with `spec.syncPolicy.automated.enabled: false`. `prune: true` stays in the spec but only matters because RollingSync copies it into each operation.
- On a new commit to `main`, all three Applications show `OutOfSync`. After the refresh grace period and any needed refreshes, `guestbook-in-cluster` goes `Pending` and gets an operation with `prune: true`, `syncOptions: [CreateNamespace=true]` and the template's `retry` (limit 3), pinned to the commit SHA recorded in its status entry.
- When `guestbook-in-cluster` is `Synced` and `Healthy`, `guestbook-staging` goes next, then `guestbook-prod`.
- A mid-rollout commit sends every affected entry back to `Waiting`, and the rollout starts again from step 1, because step 1 is no longer complete.

The status after step 1 finished and step 2 started might read like this (illustrative values):

```yaml
# not-validated: illustrative excerpt of ApplicationSet status, not a complete resource
status:
  applicationStatus:
    - application: guestbook-in-cluster
      status: Healthy
      step: "1"
      message: Application resource became Healthy, updating status from Progressing to Healthy
      targetRevisions: ["4f1c2a9e0d7b6c5a3e2f1d0c9b8a7f6e5d4c3b2a"]
    - application: guestbook-staging
      status: Progressing
      step: "2"
      message: Application resource completed a sync successfully, updating status from Pending to Progressing
      targetRevisions: ["4f1c2a9e0d7b6c5a3e2f1d0c9b8a7f6e5d4c3b2a"]
    - application: guestbook-prod
      status: Waiting
      step: "3"
      message: Application has pending changes, setting status to Waiting
      targetRevisions: ["4f1c2a9e0d7b6c5a3e2f1d0c9b8a7f6e5d4c3b2a"]
  conditions:
    - type: RolloutProgressing
      status: "True"
      reason: ApplicationSetModified
      message: ApplicationSet is performing rollout of step 2
```

> [!info] Built from
> `docs/operator-manual/applicationset/Progressive-Syncs.md` (its example uses `envLabel` and a `maxUpdate: 0` QA step) and `applicationset/progressivesync/progressive_sync.go` at v3.6.3. Status messages and condition texts are copied from the code; the SHA is made up.

## Under the hood

The path through the code at v3.6.3, in the order it runs for one reconcile of an ApplicationSet with `RollingSync`:

1. **Deletion first.** `Reconcile` in `applicationset/controllers/applicationset_controller.go` checks `deletionTimestamp`. If set and `IsDeletionOrderReversed` is true, it calls `PerformReverseDeletion` and requeues until every Application is gone, then removes the finalizer. Otherwise, with the flag on and `deletionOrder: Reverse`, it makes sure the finalizer is present, patching with an optimistic lock.
2. **Generate.** `template.GenerateApplications` produces the desired Applications, and `validateGeneratedApplications` checks them ([[01 - ApplicationSet Controller Architecture]]). `getCurrentApplications` lists the Applications this ApplicationSet owns, through an index on the owner reference name.
3. **Strategy switch.** With `EnableProgressiveSyncs`: if the strategy is not `RollingSync` but old entries exist, they are cleared ("Removing %v unnecessary AppStatus entries"); if it is `RollingSync` with no steps, the "No steps defined for rollout" condition is set and the reconcile ends; otherwise `PerformProgressiveSyncs` runs. Without the flag, existing entries are cleared ("Progressive Sync disabled, removing %v AppStatus entries").
4. **`PerformProgressiveSyncs`** (`applicationset/progressivesync/progressive_sync.go`):
   - `buildAppDependencyList` maps desired Applications to steps and collects validation issues (invalid operators, duplicate selection, empty steps).
   - `GetLatestWaitingTransitionTimeOfAppset` captures the latest change time **before** the status is updated, so the freshness check cannot compare against a time it just set.
   - `UpdateApplicationSetApplicationStatus` computes each entry's new state (transitions 1 to 3, 5 and 6 above) and persists it through the `Dependencies` interface (`SetAppSetApplicationStatus`).
   - `ensureApplicationsReconciled` may stop here and return an empty sync set ("Progressive sync blocked until all applications are reconciled", at debug level).
   - It logs the step list ("ApplicationSet %v step list:" and one "step %v: %+v" line per step), calls `getAppsToSync`, and logs "Application allowed to sync before maxUpdate?: %+v".
   - `UpdateApplicationSetApplicationStatusProgress` counts `Pending` and `Progressing` entries per step, applies `maxUpdate`, and moves allowed `Waiting` entries to `Pending`.
   - `getProgressingCondition` and `getInvalidRolloutConfig` build the two conditions, and `updateApplicationSetApplicationStatusConditions` persists them.
5. **Attach operations.** Back in `Reconcile`, if `RollingSyncStrategyEnabled`, it records `argocd_appset_progressive_sync_detection_to_trigger_seconds` (when the sync set is non-empty) and calls `SyncDesiredApplications`, which disables automated sync on every desired Application and calls `syncApplication` for `Pending` Applications in the sync set ("triggering sync for application: %v, prune enabled: %v"), incrementing `argocd_appset_progressive_sync_syncs_triggered_total` with the step label.
6. **Write.** `createOrUpdateInCluster` (policy `sync` or `create-update`) copies the generated spec and, if set, the `Operation` onto each existing Application. `deleteInCluster` removes Applications that are no longer generated, if the policy allows deletion.
7. **Requeue.** `getMinRequeueAfter` adds the remaining refresh grace period to the requeue interval. The watch predicates do the rest: with progressive syncs enabled, `shouldRequeueForApplication` requeues the owning ApplicationSet when an Application's health, sync status, or operation phase or start time changes, and `shouldRequeueForApplicationSet` requeues when `status.applicationStatus` changes. Each step therefore advances a reconcile or two after the last Application of the previous step turns healthy.

The `Dependencies` interface in `progressive_sync.go` exists, in its own words, so that progressive sync does not have "direct access to the ApplicationSet controller" and so that it is easy to mock; the controller implements it in `applicationset/controllers/progressive_sync_dependencies.go`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| All clusters update at once despite `type: RollingSync` | Progressive syncs not enabled on the controller | Set `applicationsetcontroller.enable.progressive.syncs: "true"` and restart the ApplicationSet controller |
| ApplicationSet stops creating or updating anything; condition "No steps defined for rollout" | `type: RollingSync` with an empty `steps` list | Add steps or switch to `AllAtOnce` |
| Rollout stuck on step N forever | One Application in step N is not `Healthy` and `Synced` (degraded, suspended, missing health check, sync failed after retries) | Fix that Application; RollingSync never retries a failed sync or times out. Look at its `status.applicationStatus` message |
| An Application never syncs on its own | It matches no step (step `-1`), or its step has `maxUpdate: 0` | Add a step that selects it, or sync it by hand |
| `InvalidRolloutConfig` is `True` | Invalid operator (only `In` and `NotIn`), an Application selected twice, an invalid `maxUpdate`, or a step that matches nothing | Read the condition message; it reports one issue at a time, highest priority first |
| Entries stuck in `Pending`, no operation on the Applications | ApplicationSet policy is `create-only` or `create-delete`, so the controller never updates existing Applications | Use `sync` or `create-update` with RollingSync |
| Step waits although the operation was written | A deny sync window is active; RollingSync operations count as automated, so `manualSync: true` does not help | Wait for the window, add an allow window, or sync by hand |
| Self-heal stopped working after switching to RollingSync | `disableAutomatedSync` sets `automated.enabled: false` on every generated Application | Expected behaviour; monitor drift, or keep drift-sensitive apps out of RollingSync ApplicationSets |
| Rollout restarts from step 1 | A new commit (or spec change) arrived mid-rollout; affected entries went back to `Waiting` | Expected; batch changes, or freeze merges during a rollout |
| Long pauses between steps on large ApplicationSets, many refreshes | The v3.6 freshness check: refresh grace period plus refresh annotations on stale Applications | Tune `--refresh-grace-period-seconds`; watch `argocd_appset_app_refresh_total` |
| ApplicationSet stuck in `Terminating` with `deletionOrder: Reverse` | A child Application cannot finish deleting (its own finalizer) | Fix the child's deletion; the log says "application has not been deleted in over 2 minutes" |
| More step-1 Applications sync at once than the percentage suggests | Applications matched by no step are counted in step 1's percentage base | Select every Application into a step, or use an integer `maxUpdate` |

## Debugging

**Read the per-Application state.** It is in the ApplicationSet status, not on the Applications:

```bash
kubectl get applicationset guestbook -n argocd -o jsonpath='{range .status.applicationStatus[*]}{.step}{"\t"}{.application}{"\t"}{.status}{"\t"}{.message}{"\n"}{end}'
```

**Read the conditions.** `argocd appset get guestbook` prints the ApplicationSet's conditions. The two RollingSync condition types are:

| Type | Status `True` | Status `False` |
|---|---|---|
| `RolloutProgressing` | reason `ApplicationSetModified`, message "ApplicationSet is performing rollout of step N" | reason `ApplicationSetRolloutComplete`, message "ApplicationSet Rollout has completed" |
| `InvalidRolloutConfig` | reason `ApplicationSetInvalidRolloutConfig`, message naming the first issue | reason `ApplicationSetValidRolloutConfig`, message "Rolling Sync Configured correctly" |

`ErrorOccurred` with reason `ApplicationSetRolloutError` and the message "No steps defined for rollout" means an empty step list.

**Read the Application side.** On a synced Application, `argocd app get guestbook-staging` shows the operation. `kubectl get application guestbook-staging -n argocd -o jsonpath='{.status.operationState.operation.initiatedBy}'` shows `{"automated":true,"username":"applicationset-controller"}` for a RollingSync operation, and `{.spec.syncPolicy.automated.enabled}` shows `false`.

**Controller log lines** (`argocd-applicationset-controller`, all verified in `progressive_sync.go` or `applicationset_controller.go`):

| Line | Meaning |
|---|---|
| `ApplicationSet guestbook step list:` then `step 1: [...]` | The step assignment for this reconcile |
| `Application allowed to sync before maxUpdate?: map[...]` | The output of `getAppsToSync` |
| `Progressive sync application changed status` (with `new_status.*` fields) | A state transition |
| `Application is not allowed to update yet, 1/1 Applications already updating in step 3` | `maxUpdate` is holding an Application back |
| `triggering sync for application: guestbook-staging, prune enabled: true` | An operation was attached |
| `Within grace period, waiting for reconciliation` | The freshness check is waiting for the grace period |
| `Finished adding refresh annotations to [...], waiting for application controller to reconcile them` | Refreshes were requested |
| `AppSet 'guestbook' has a invalid matchExpression that selects Application '...' label twice, in steps 1 and 2` | Duplicate selection |

**Metrics** (`applicationset/metrics/metrics.go`, listed in `docs/operator-manual/metrics.md`):

| Metric | Type | Labels |
|---|---|---|
| `argocd_appset_progressive_sync_app_status` | gauge, Applications per step and status | `namespace`, `name`, `step`, `progressiveStatus` |
| `argocd_appset_progressive_sync_syncs_triggered_total` | counter | `namespace`, `name`, `step` |
| `argocd_appset_progressive_sync_detection_to_trigger_seconds` | histogram, buckets 0.05 to 5 s | `namespace`, `name` |
| `argocd_appset_app_refresh_total` | counter, refreshes requested by the freshness check | `namespace`, `name` |

An alert on `argocd_appset_progressive_sync_app_status{progressiveStatus="Progressing"} > 0` that lasts longer than your slowest healthy rollout catches stuck steps, because RollingSync itself never gives up. [[03 - Argo CD Metrics and Alerting]] covers alerting on Argo CD metrics.

## When to use progressive syncs

| Situation | Use | Why |
|---|---|---|
| One change to a shared add-on, many clusters, roll in waves by health | RollingSync | Exactly the shape it was built for |
| Promotion with review per environment | Per-environment pins or directories ([[06 - Environments and Promotion Models]]) | RollingSync's gate is health only; Git shows prod's new state at once |
| Order resources inside one application | Sync waves ([[06 - Sync Phases, Waves and Hooks]]) | Waves order objects within one sync, RollingSync orders whole Applications |
| Canary traffic shifting, metric analysis inside one cluster | Argo Rollouts ([[08 - Rollouts with Argo CD]]) | RollingSync does no traffic management or analysis; the docs say it is "not intended to support direct integrations with other Rollout controllers" |
| Applications that must self-heal drift | `AllAtOnce` with automated sync | RollingSync switches automated sync off |
| ApplicationSet with `create-only` or `create-delete` policy | Not RollingSync | The operations are never written |
| A manual approval gate between environments | `maxUpdate: 0` on the gated step, then a human sync | The only built-in gate; a person syncs the step and RollingSync accepts the result |

## Sources

- `argo-cd` `docs/operator-manual/applicationset/Progressive-Syncs.md` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3 (AppSet Progressive Syncs: Beta, v2.6.0)
- `argo-cd` `docs/operator-manual/upgrading/3.5-3.6.md` at v3.6.3 ("Progressing through steps now relies on annotation in Progressive Sync")
- `argo-cd` `docs/operator-manual/metrics.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 (`applicationsetcontroller.enable.progressive.syncs`)
- `argo-cd` `docs/operator-manual/server-commands/argocd-applicationset-controller.md` at v3.6.3 (`--refresh-grace-period-seconds`)
- `argo-cd` `applicationset/progressivesync/progressive_sync.go` at v3.6.3: `PerformProgressiveSyncs`, `PerformReverseDeletion`, `buildAppDependencyList`, `labelMatchedExpression`, `UpdateApplicationSetApplicationStatus`, `getAppsToSync`, `ensureApplicationsReconciled`, `UpdateApplicationSetApplicationStatusProgress`, `getProgressingCondition`, `getInvalidRolloutConfig`, `disableAutomatedSync`, `SyncDesiredApplications`, `syncApplication`
- `argo-cd` `applicationset/progressivesync/validation_issues.go` at v3.6.3: `ValidationIssues`, `getConditionMessage`
- `argo-cd` `applicationset/controllers/applicationset_controller.go` at v3.6.3: `Reconcile`, `createOrUpdateInCluster`, `getMinRequeueAfter`, `shouldRequeueForApplication`, `shouldRequeueForApplicationSet`
- `argo-cd` `applicationset/controllers/progressive_sync_dependencies.go` at v3.6.3
- `argo-cd` `applicationset/metrics/metrics.go` at v3.6.3
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` at v3.6.3 (flags)
- `argo-cd` `pkg/apis/application/v1alpha1/applicationset_types.go` at v3.6.3: `ApplicationSetStrategy`, `ApplicationSetRolloutStep`, `ProgressiveSyncStatusCode`, `ApplicationSetApplicationStatus`
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ApplicationStatus.GetRevisions`, `SyncWindows.CanSync`
- `argo-cd` `controller/sync.go` at v3.6.3: `syncWindowPreventsSync`

## Key takeaways

- Progressive syncs are Beta at v3.6.3 and off by default; without the controller flag a `RollingSync` strategy is silently ignored.
- RollingSync stages **syncs**, not spec changes: every Application's spec is updated at once, and later steps sit `OutOfSync` until their turn.
- Steps select Applications by label with `In` and `NotIn` only. Unselected Applications are never synced by RollingSync; a missing label matches `NotIn`.
- A step advances only when every Application in it is `Healthy` and `Synced`. There is no timeout, no retry by the ApplicationSet controller and no rollback.
- Generated Applications get `automated.enabled: false`, so self-heal is lost; each RollingSync operation carries the template's prune flag, retry policy (default limit 5) and sync options, pinned to the recorded revision.
- RollingSync operations count as automated for sync windows, and they are written only under policies that allow updates.
- `deletionOrder: Reverse` orders deletion only when the ApplicationSet itself is deleted.
- Debug with `status.applicationStatus`, the `RolloutProgressing` and `InvalidRolloutConfig` conditions, the controller's step-list log lines and the `argocd_appset_progressive_sync_*` metrics.

## Common misconceptions

- **"RollingSync updates prod's Application only when its step comes."** The Application spec is updated immediately; only the sync operation waits.
- **"If step 2 fails, RollingSync retries or rolls back."** It does neither. The operation's retry policy runs, then the rollout waits for a human.
- **"Applications that match no step are synced at the end."** They are never synced by RollingSync at all.
- **"`manualSync: true` on a deny window lets RollingSync through, since it behaves like clicking Sync."** RollingSync operations are marked automated.
- **"Automated sync keeps working under RollingSync."** The controller switches it off on every generated Application.
- **"`deletionOrder: Reverse` controls deletion when a cluster leaves the generator."** Only deletion of the whole ApplicationSet is ordered.
- **"Progressive syncs are a progressive delivery tool like Argo Rollouts."** They order whole Applications by health. They do no traffic splitting or metric analysis.

## Self-check questions

1. An ApplicationSet has `type: RollingSync` and three steps, but the commit lands on all three clusters at once. Name two different causes.
2. Asha's change only touches the `prod` overlay. Which steps does RollingSync wait for, and why does step 1 not block?
3. Step 2 has one Application whose sync failed after all retries. What does RollingSync do next, and what must happen for step 3 to start?
4. A template sets `automated: {prune: true, selfHeal: true}`. What ends up in the live Application spec, and what in the sync operation RollingSync writes?
5. The project has a deny window with `manualSync: true` during business hours. Ravi clicks Sync on `guestbook-prod` and it runs. Why would the same sync triggered by RollingSync not run?
6. A commit lands while step 2 is `Progressing`. Which revision does step 2's running operation sync to, and what happens to step 1?
7. Why does a `NotIn` step sometimes select Applications nobody expected?

> [!success]- Answers
> 1. Progressive syncs are not enabled on the ApplicationSet controller (the strategy is ignored and automated sync stays on), or every Application was already selected by step 1 (for example a `NotIn` expression that matches Applications without the label, or a label that is the same on every Application). A third possibility: the Applications were synced by hand or by something else outside RollingSync.
> 2. Steps 1 and 2 see no difference: their Applications go `Waiting` only if their resolved revision or spec changed. With a monorepo commit their revision does change, but `UpdateApplicationSetApplicationStatus` moves a `Waiting` Application that is already `Synced` and `Healthy` straight to `Healthy`, so steps 1 and 2 complete without a sync, and `prod` in step 3 proceeds.
> 3. Nothing. RollingSync never retries; the comment says "It is not the appset's job to retry failed syncs". The entry stays `Progressing` until the Application is `Healthy` and `Synced`, which requires someone to fix it (a fix commit, or a manual sync). Only then does step 3 start.
> 4. The live spec has `automated: {enabled: false, prune: true, selfHeal: true}`: the block stays but is switched off. The operation has `prune: true` (copied because automated sync was enabled in the template), the template's `syncOptions`, `retry` (limit 5 unless `syncPolicy.retry` is set) and the pinned revision. `selfHeal` has no effect.
> 5. RollingSync operations have `initiatedBy.automated: true`, and `syncWindowPreventsSync` treats such operations as not manual, so `manualSync` does not apply. The operation stays running with "Sync operation blocked by sync window".
> 6. The running operation was pinned to the revision recorded in the step's `targetRevisions`, so it syncs to the old commit. When the application controller resolves the new commit, the entries whose revision changed go back to `Waiting`, step 1 is no longer complete, and the rollout of the new commit starts again from step 1.
> 7. In `buildAppDependencyList` a missing label key fails only for `In`; for `NotIn` the Application stays selected. Every Application without the label is selected by a `NotIn` step.

## Exercises

1. Read `getAppsToSync` and `buildAppDependencyList` in `applicationset/progressivesync/progressive_sync.go` at v3.6.3. Predict the sync set for an ApplicationSet whose step 2 matches nothing and whose step 3 matches two Applications, when step 1 is complete. Then check against the `EmptySteps` handling.
2. Design the steps for a fleet of 40 clusters labelled `env` (`dev`, `staging`, `prod`) and `region` (`eu`, `us`), where production rolls one region at a time and at most four clusters at once. Write the `matchExpressions` and `maxUpdate` values, then check every cluster is selected exactly once.
3. Read `UpdateApplicationSetApplicationStatusProgress` and work out how many step-1 Applications can be `Pending` at once with `maxUpdate: 25%`, six step-1 Applications and four Applications that no step selects.
4. Compare the RollingSync operation built by `syncApplication` with what `argocd app sync` sends. Which fields differ, and which of those differences matter for sync windows and for `status.history`?
5. On your own test cluster (optional), enable progressive syncs, deploy the Example with a deliberately broken `staging` overlay, and watch `status.applicationStatus` and the controller log while the rollout stops.

## What changed in your mental model?

Before: progressive syncs are a staged rollout that updates environments one after another, like a promotion pipeline built into Argo CD. After: they are a sync scheduler. The ApplicationSet controller writes every Application's new desired state at once, turns off automated sync, and then writes sync operations step by step, pinned to a revision, gated only on `Healthy` and `Synced`. Anything outside that rule, such as failed syncs, timeouts, approvals, drift and deletion when a cluster leaves, is either your job or a separate mechanism.

## Can you explain this to a teammate?

A teammate wants to enable RollingSync on the ApplicationSet that deploys the ingress controller to every cluster "so prod is protected". In two minutes, explain what RollingSync will and will not do: the immediate spec update, the health-only gate with no timeout, the loss of self-heal, the sync window behaviour, and what they need to monitor.

## Red-team this design

> The platform team enables progressive syncs and converts the ApplicationSet that manages the cluster add-ons for 60 clusters to RollingSync. Steps: `env In [dev]`, then `env NotIn [dev]` with `maxUpdate: 20%`. The ApplicationSet uses `applicationsSync: create-only` "so nobody's manual tweaks get overwritten". The template keeps `automated: {prune: true, selfHeal: true}` because "RollingSync respects the Application's sync policy". Production clusters have a business-hours deny window with `manualSync: true`, so the on-call engineer can still sync. Nobody monitors the rollout; "it will stop by itself if something is unhealthy".

What can go wrong?

> [!success]- Discussion
> - **`create-only` policy:** existing Applications are never updated, so RollingSync never writes its operations. Entries pile up in `Pending`, and nothing rolls out at all. Spec changes from the template never reach existing Applications either.
> - **`NotIn [dev]` step:** every Application without an `env` label, including new clusters someone forgot to label, lands in the production step. Unselected Applications would be worse: never synced.
> - **`maxUpdate: 20%`:** rounded down and floored at 1, so 20% of 59 production clusters is 11 at once, which is a large blast radius for "progressive". Use small integer batches or more steps (rings).
> - **Self-heal assumption:** RollingSync sets `automated.enabled: false`. Drift on 60 clusters is no longer corrected. `prune` survives only as the operation's prune flag.
> - **Deny window with `manualSync`:** RollingSync operations are automated, so during business hours they block with "Sync operation blocked by sync window", and the rollout stalls until evening. Fine if intended, surprising if not.
> - **No monitoring:** a stuck step waits forever, with no timeout. Production clusters run the old version indefinitely while Git says otherwise. Alert on `argocd_appset_progressive_sync_app_status{progressiveStatus="Progressing"}` and on `RolloutProgressing` staying `True`.
> - **Health as the only gate:** a change that is healthy but wrong (a bad config value) reaches every cluster. Keep a human gate (`maxUpdate: 0` step or separate pins) for production.

## Common interview and system-design question

*"How would you roll out a change to a shared add-on across 200 clusters with Argo CD without risking all of them at once?"* A strong answer labels clusters by environment and ring, generates one Application per cluster with an ApplicationSet, and compares two designs: per-ring version pins promoted by commits (reviewable, Git shows true desired state per ring), and ApplicationSet RollingSync (Beta: one commit, steps by label, `maxUpdate` per step, health-gated). For RollingSync, strong candidates state its limits: spec updates land everywhere at once, automated sync and self-heal are off, the gate is health only with no timeout or rollback, operations count as automated for sync windows, and every Application must be selected by exactly one step. They add alerting on stuck steps, a manual gate (`maxUpdate: 0`) or pins for production, and good health checks so `Healthy` means something.

## What to build next

Read [[08 - ApplicationSet Security]] next: RollingSync gives the ApplicationSet controller the power to sync, which matters when you decide who may write ApplicationSets. Then compare RollingSync with the promotion designs in [[02 - Environment Promotion Patterns]] and the fleet designs in [[04 - Fleet Management Across Many Clusters]].

**Next:** [[08 - ApplicationSet Security]]
