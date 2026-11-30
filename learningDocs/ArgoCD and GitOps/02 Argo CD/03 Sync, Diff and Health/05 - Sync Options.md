#argocd #app-controller #sync

# Sync options

> [!abstract] What you will learn
> - Where sync options come from (the `Application` spec, the sync request, and the `argocd.argoproj.io/sync-options` annotation on a resource) and how they combine, including the trap that a manual sync request replaces the application's option list.
> - Every sync option gitops-engine and the controller understand at v3.6.3, which ones work per resource, which only work per application, and what each one changes in the apply.
> - How `Replace`, `Force` and `ServerSideApply` choose between `kubectl apply`, `replace`, `create` and server-side apply, and which one wins when several are set.
> - How pruning is controlled: `Prune=false`, `Prune=confirm`, `PruneLast`, `PrunePropagationPolicy`, and the related `Delete` options used when an application is deleted.
> - How `ApplyOutOfSyncOnly`, `RespectIgnoreDifferences`, `FailOnSharedResource`, `CreateNamespace` and `SkipDryRunOnMissingResource` change which objects are applied and when.
> - Where each option is read in `controller/sync.go` and `gitops-engine/pkg/sync`, and how to debug one that seems to be ignored.

## The problem

A sync in Argo CD is, at its simplest, a `kubectl apply` of every rendered manifest followed by deletion of extraneous objects if pruning is enabled. That default is right for most objects and wrong for some. A huge ConfigMap does not fit in the `last-applied-configuration` annotation that client-side apply writes. A Job's pod template is immutable, so a change can only be applied by deleting and re-creating the Job. A PersistentVolumeClaim should survive pruning. A namespace may not exist yet. A field owned by an autoscaler should not be reset on every sync. A custom resource may arrive before the cluster knows its type.

Sync options are the switches for these cases. They are short `Key=Value` strings, set either for the whole application or on individual resources. This chapter is the reference for all of them: what each does, where it may be set, and where the code reads it. Ordering (phases, waves, hooks) is in [[06 - Sync Phases, Waves and Hooks]]; automated sync, self-heal and the `prune` flag itself are in [[07 - Automated Sync, Self-Heal and Prune]]; diff-only settings such as `ignoreDifferences` and compare options are in [[03 - Diff Customization and ignoreDifferences]].

## Where options come from

There are three places an option can be written, and they are read differently.

```mermaid
flowchart TB
    SPEC["Application spec.syncPolicy.syncOptions"] --> AUTO["Automated sync copies the spec list"]
    SPEC --> MAN{"Manual sync request has its own list?"}
    MAN -->|"no"| OPLIST["operation.sync.syncOptions"]
    MAN -->|"yes: --replace, --server-side, --apply-out-of-sync-only, UI checkboxes"| REPL["Request list replaces the spec list"]
    REPL --> OPLIST
    AUTO --> OPLIST
    OPLIST --> CTRL["SyncAppState reads app-wide options"]
    ANN["Resource annotation argocd.argoproj.io/sync-options"] --> ENG["gitops-engine reads per-resource options"]
    CTRL --> ENG
```

1. **`spec.syncPolicy.syncOptions` on the `Application`.** A list of strings. Automated syncs copy it into the operation unchanged (`autoSync` in `controller/appcontroller.go`).
2. **`operation.sync.syncOptions` on the sync request.** The API server's `Sync` handler starts from the spec list, but if the request carries its own list, the request list **replaces** it (`syncOptions = syncReq.SyncOptions.Items`). The CLI sends a list only when you pass `--replace`, `--server-side` or `--apply-out-of-sync-only`, and that list contains only those flags. So `argocd app sync web --server-side` on an application whose spec says `CreateNamespace=true` and `PruneLast=true` runs that one operation without either.
3. **The `argocd.argoproj.io/sync-options` annotation on a resource in Git.** A comma-separated list, with whitespace trimmed and duplicates removed (`GetAnnotationCSVs` in `gitops-engine/pkg/sync/resource/annotations.go`).

The application-level list is matched by exact string (`SyncOptions.HasOption` is `slices.Contains`). `CreateNamespace=true` works; `CreateNamespace = true` or `createNamespace=true` is silently ignored. The annotation is trimmed but still case-sensitive.

> [!warning] Manual syncs with flags drop your spec options
> A manual sync that sends its own option list does not merge it with `spec.syncPolicy.syncOptions`. If a sync from the CLI with `--server-side` suddenly fails because a namespace is missing, or prunes in the wrong order, this is why. The UI's sync panel pre-fills its options from `spec.syncPolicy.syncOptions` and sends that list (`application-sync-panel-body.tsx`), so it keeps them unless you untick one. From the CLI, sync without those flags to inherit the spec list.

### How application and resource values combine

The combination rule differs by option, because each one is read by its own line of code:

| Rule | Options |
|---|---|
| Resource annotation overrides the application value | `Prune` (`false`, `confirm`), `Delete` (`false`, `confirm`) |
| Either level turns it on | `Replace=true`, `Force=true`, `PruneLast=true`, `SkipDryRunOnMissingResource=true`, `Validate=false` |
| Either level turns it on, and a resource can turn it off | `ServerSideApply` (`ServerSideApply=false` on a resource beats `ServerSideApply=true` on the application) |
| Application level only | `ApplyOutOfSyncOnly`, `CreateNamespace`, `PrunePropagationPolicy`, `RespectIgnoreDifferences`, `FailOnSharedResource`, `ClientSideApplyMigration=false` |

There is no `Replace=false` that a resource can use to opt out of an application-wide `Replace=true`. gitops-engine defines the constant `SyncOptionDisableReplace`, but nothing reads it at v3.6.3. The same is true of `ApplyOutOfSyncOnly=false`.

## The option reference

| Option | Where | What it does |
|---|---|---|
| `Prune=false` | Both | Never delete this object when it becomes extraneous. The result is `PruneSkipped`, `ignored (no prune)`, and the application stays `OutOfSync` |
| `Prune=confirm` | Both | Pause the sync before deleting this object until someone confirms |
| `PruneLast=true` | Both | Delete extraneous objects in an extra wave after the last `Sync`-phase wave |
| `PrunePropagationPolicy=foreground\|background\|orphan` | App | Kubernetes deletion propagation used for pruning. Default `foreground` |
| `Delete=false` | Both | Keep this object when the `Application` is deleted with cascade |
| `Delete=confirm` | Both | Wait for confirmation before deleting this object during application deletion |
| `Replace=true` | Both | Use `kubectl replace` (or `create` when the object is absent) instead of `apply` |
| `Force=true` | Both | Add `--force` (delete and re-create on conflict) to a client-side apply or a replace |
| `ServerSideApply=true` | Both | Use server-side apply with field manager `argocd-controller` and `--force-conflicts` |
| `ServerSideApply=false` | Resource | Opt this object out of application-wide server-side apply |
| `ClientSideApplyMigration=false` | App | Do not move field ownership from the client-side apply manager to `argocd-controller` before server-side apply |
| `Validate=false` | Both | Apply with field validation `Ignore` instead of `Strict` (`kubectl --validate=false`) |
| `SkipDryRunOnMissingResource=true` | Both | Skip the dry run for an object whose type the cluster does not know yet |
| `ApplyOutOfSyncOnly=true` | App | Apply only objects whose diff says they are modified; hooks still run |
| `RespectIgnoreDifferences=true` | App | Copy the live values of ignored fields into the manifest before applying |
| `FailOnSharedResource=true` | App | Fail the sync if any object is also tracked by another application |
| `CreateNamespace=true` | App | Create `spec.destination.namespace` if missing, and apply `managedNamespaceMetadata` |

The sections below explain each group.

## How an object is written: apply, replace, create or server-side apply

For every object it applies, gitops-engine's `syncContext.applyObject` picks one write method:

```mermaid
flowchart TB
    START["applyObject"] --> REP{"Replace=true on app, target or live?"}
    REP -->|"yes"| LIVE{"Live object exists?"}
    LIVE -->|"no"| CREATE["kubectl create"]
    LIVE -->|"yes"| CRD{"CRD or Namespace?"}
    CRD -->|"yes"| UPDATE["Update with live resourceVersion, never replace"]
    CRD -->|"no"| REPLACE["kubectl replace, plus --force if Force=true"]
    REP -->|"no"| SSA{"Server-side apply chosen and not a dry run?"}
    SSA -->|"yes"| SSAAPPLY["apply --server-side --force-conflicts, manager argocd-controller"]
    SSA -->|"no"| CSA["client-side kubectl apply, plus --force if Force=true"]
```

- **`Replace` wins over `ServerSideApply`.** `shouldReplace` is checked first, as the docs also say.
- **CRDs and Namespaces are never replaced.** Replacing them could delete every custom resource of that type or everything in the namespace, so `applyObject` sends an update carrying the live `resourceVersion` instead.
- **`Force` means different things.** With client-side apply or replace it sets kubectl's force-deletion option, which deletes and re-creates the object when a patch or replace cannot succeed. Under server-side apply `newApplyOptions` sets `ForceDeletion = force && !serverSideApply` and `ForceConflicts = serverSideApply`, so `Force=true` has no effect and conflicts with other field managers are always overridden. `Force=true` is also set for a whole operation by `syncStrategy.apply.force` or `syncStrategy.hook.force` (`argocd app sync --force`).
- **The dry run is always client-side.** `applyObject` uses `DryRunClient` for the validation pass and `shouldUseServerSideApply` returns false for any dry run, so server-side apply is never used during validation (the code links issue 13874 about namespace auto-creation).
- **RBAC objects under client-side apply** (`rbac.authorization.k8s.io/v1`) are first run through `kubectl auth reconcile` (`kubectlResourceOperations.ApplyResource`). Server-side apply skips that step.
- **`Validate=false`** turns kubectl's field validation from `Strict` into `Ignore`. It is needed for types with free-form `RawExtension` fields and for partial manifests used with server-side apply.

> [!danger] `Replace` and `Force` can cause outages
> `kubectl replace` writes the whole object, dropping any field that is not in Git, and `Force` deletes and re-creates an object it cannot patch. For a Deployment that means new pods and possibly a new ReplicaSet history; for a Service it can mean a new cluster IP. The docs warn about both. Prefer server-side apply for large objects, and limit `Force=true,Replace=true` to objects that are meant to be recreated, such as Jobs.

The API server can refuse manual syncs that use `Replace`: with `server.sync.replace.allowed: "false"` in `argocd-cmd-params-cm` (flag `--sync-with-replace-allowed`, env `ARGOCD_SYNC_WITH_REPLACE_ALLOWED`, default true), the `Sync` handler fails any request whose effective option list contains `Replace=true`, including a spec list it inherited. It does not look at resource annotations or at automated syncs, as the parameter's own description says.

### Server-side apply and client-side apply migration

Server-side apply (SSA, Kubernetes' apply mode in which the API server merges fields and records which field manager owns each one) avoids the 262,144-byte annotation limit and lets several managers own different fields of one object. With `ServerSideApply=true` Argo CD applies as field manager `argocd-controller` (`common.ArgoCDSSAManager`). Setting it at application level also switches the application's diff to server-side diff (`shouldUseServerSideDiff` in `controller/state.go` checks the spec list for `ServerSideApply=true`), covered in [[02 - How Diffing Works]].

An object that was previously written with client-side apply has its fields owned by the manager `kubectl-client-side-apply` with operation `Update`. If Argo CD simply switched to SSA, those stale ownership entries would keep fields alive that you later remove from Git. So before each real SSA write, `applyObject` checks `needsClientSideApplyMigration` and, if that manager is present with operation `Update`, `performCSAUpgradeMigration` re-reads the object and sends a JSON patch built with the upstream `csaupgrade.UpgradeManagedFieldsPatch`, moving those fields to `argocd-controller`. This is on by default. `ClientSideApplyMigration=false` turns it off, and the `Application` annotation `argocd.argoproj.io/client-side-apply-migration-manager` names a different manager to migrate from.

## Pruning and deletion options

Pruning (deleting live objects that are tracked by the application but no longer in Git; see [[04 - Resource Tracking]]) happens only when the operation has `prune: true`. The options below refine it.

- **`Prune=false`.** `isPruningDisabled` checks the live object's annotation, then falls back to the application-level value (`WithDefaultPruneOption`). A resource-level value always wins, in either direction. The object stays, its result is `PruneSkipped` with message `ignored (no prune)`, and because it is still extraneous the application stays `OutOfSync`. Combine it with the compare option `IgnoreExtraneous` if that is not wanted.
- **`Prune=confirm`.** Unless the operation is already confirmed, `runTasks` returns `pending` before pruning anything if any prune task needs confirmation, and `setRunningPhase` sets the message `waiting for pruning confirmation of <group>/<kind>/<name>`. The operation stays `Running`. Confirmation is the `Application` annotation `argocd.argoproj.io/deletion-approved` holding an RFC 3339 timestamp at or after the operation's start time (`Application.IsDeletionConfirmed`), set by the UI's "Confirm Pruning" button or `argocd app confirm-deletion <app>` (which sends an ordinary application update through the API). So anyone allowed to update the `Application`, through Argo CD RBAC or directly with Kubernetes access, can confirm.
- **`PruneLast=true`.** In `getSyncTasks`, prune tasks normally run in reverse wave order (see [[06 - Sync Phases, Waves and Hooks]]). With `PruneLast`, at application level or on the live object, a prune task's wave is overridden to one more than the highest `Sync`-phase wave, so deletions happen only after everything else has been applied and is healthy.
- **`PrunePropagationPolicy`.** `SyncAppState` maps `background`, `foreground` or `orphan` to the Kubernetes `DeletionPropagation` (default `foreground`), and gitops-engine uses it for prune deletions and hook deletions (`getDeleteOptions`). With `foreground`, the API server deletes dependents first and the owner keeps a deletion timestamp until they are gone; the sync waits on such objects with the message `waiting for deletion of ...`.
- **`Delete=false` and `Delete=confirm`.** These act when the `Application` itself is deleted with cascade, not during a sync. `shouldBeDeleted` keeps objects with `Delete=false` (and CRDs, and objects with Helm's `helm.sh/resource-policy: keep`); objects with `Delete=confirm` wait for the same `deletion-approved` annotation, here with a timestamp at or after the application's deletion timestamp. The full deletion flow is in [[11 - Orphaned Resources, Finalizers and Application Deletion]].

## Options that change which objects are applied

### `ApplyOutOfSyncOnly=true`

Before the dry run and before each wave, `filterOutOfSyncTasks` drops any non-hook task whose object exists both in Git and live and whose diff says `Modified: false` (from the comparison done at the start of the sync, `WithResourceModificationChecker`). Hooks always run and the sync is recorded in history, unlike selective sync ([[08 - Selective Sync, Sync Windows and Skip Reconcile]]). The win is fewer API calls and a smaller `status.operationState.syncResult.resources` on applications with thousands of objects.

The cost is that anything the diff hides is never re-applied. That includes fields covered by `ignoreDifferences` and, as the 3.0 upgrade notes warn, tracking annotations hidden by the migration normaliser ([[04 - Resource Tracking]]).

### `RespectIgnoreDifferences=true`

By default `ignoreDifferences` affects only the diff; the sync still applies the manifest as written, so an ignored field like `spec.replicas` is reset to the Git value on every sync. With this option, `SyncAppState` calls `normalizeTargetResources` before building the sync context. For each object that exists live, it normalises live and target with the same ignore rules, computes the patch that normalisation made to the live object, and applies that patch to the target. That copies the live values of ignored fields into what will be applied. Two details from the code:

- `status` is stripped from the live copy before patching, so the sync never becomes a co-owner of `status` under SSA. The comment explains that otherwise a resource without a status subresource, such as an `Application`, would get a frozen `status.operationState.phase`.
- `restoreNonIgnoredFields` undoes collateral damage from strategic-merge `replace` fields, where copying one ignored sub-field would otherwise pull a whole parent object from live.

Objects that do not exist yet are applied as written, as the docs note. The resource annotation `argocd.argoproj.io/ignore-differences` (JSON pointers only) adds rules for one object.

### `FailOnSharedResource=true`

After the comparison at the start of the sync, `SyncAppState` fails the operation with `Shared resource found: <message>` if the application has a `SharedResourceWarning` condition, meaning some object it renders is tracked by another application. See [[04 - Resource Tracking]] for when that condition is raised.

### `CreateNamespace=true`

With this option `SyncAppState` passes `WithNamespaceModifier(syncNamespace(...))`. In `getSyncTasks`, `autoCreateNamespace` checks whether any manifest is the destination namespace itself. If not, it fetches the namespace and adds a `PreSync`-phase task to create it when it is missing, or to update it when `managedNamespaceMetadata` is set. The namespace creation task runs before the dry run (`getNamespaceCreationTask` in `Sync`), because validating namespaced objects against a missing namespace would fail.

`managedNamespaceMetadata` labels and annotations are applied with server-side apply (`appendSSAAnnotation` adds `ServerSideApply=true` to the generated namespace), so they merge with metadata others set. Two documented caveats: a `Namespace` manifest for the same name in Git overrides `managedNamespaceMetadata`, and a namespace created this way is not tracked, so Argo CD never prunes or deletes it. The docs describe adding a tracking annotation through `managedNamespaceMetadata` to make Argo CD own it, at your own risk. A commented-out `SetAppInstance` call in `controller/sync_namespace.go` (linked to issue 11196) shows that tracking the namespace is not done automatically.

### `SkipDryRunOnMissingResource=true`

`getSyncTasks` looks up the API resource for each object. If the lookup returns "not found" and either the option is set (application-wide or on the object) or the same sync contains the CRD that defines that group and kind (`hasCRDOfGroupKind`), the task is marked `skipDryRun` and left out of the dry run. Otherwise the sync fails before applying anything. The option is for custom resources whose CRD is created by something outside the sync, such as Gatekeeper creating CRDs from `ConstraintTemplates`. When the CRD does exist, the dry run still runs.

## Example

Asha's `web` application deploys to `prod`. She wants server-side apply for everything, the namespace created with a label for her network policies, deletions to happen only after the new version is healthy, and the autoscaler to own `spec.replicas`:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
  namespace: argocd
spec:
  project: team-a
  source:
    repoURL: https://git.example.com/team-a/web.git
    targetRevision: main
    path: deploy/prod
  destination:
    name: prod
    namespace: web
  ignoreDifferences:
    - group: apps
      kind: Deployment
      jsonPointers:
        - /spec/replicas
  syncPolicy:
    managedNamespaceMetadata:
      labels:
        team: team-a
    syncOptions:
      - CreateNamespace=true
      - ServerSideApply=true
      - PruneLast=true
      - RespectIgnoreDifferences=true
      - FailOnSharedResource=true
```

Individual resources in `deploy/prod` add their own options:

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: uploads
  annotations:
    # Survive pruning and application deletion; ask before either.
    argocd.argoproj.io/sync-options: Prune=confirm,Delete=false
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 20Gi
---
apiVersion: batch/v1
kind: Job
metadata:
  name: seed-cache
  annotations:
    # The pod template is immutable: delete and re-create on change.
    # Replace is checked before server-side apply, so app-wide SSA does not apply here.
    argocd.argoproj.io/sync-options: Replace=true,Force=true
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: seed
          image: registry.example.com/team-a/seed:1.4.0
```

What happens on a sync with `prune: true` after Asha removes an old `ConfigMap` and changes the Job image:

1. `CreateNamespace` adds a `PreSync` task for namespace `web` (created if missing, labelled `team: team-a` with SSA either way).
2. `RespectIgnoreDifferences` copies the live `spec.replicas` into the Deployment manifest, so the autoscaler's value survives.
3. The Deployment and PVC are applied with SSA. The Job is replaced with `--force` because `Replace=true` comes before the SSA decision.
4. The removed ConfigMap is pruned in an extra wave after all `Sync` waves (`PruneLast`).
5. If the PVC ever leaves Git, the sync stops at `waiting for pruning confirmation of /PersistentVolumeClaim/uploads` until someone runs `argocd app confirm-deletion web`.

If Ravi later runs `argocd app sync web --apply-out-of-sync-only`, that operation carries only `ApplyOutOfSyncOnly=true`: no SSA, no namespace creation, no `PruneLast`, no `RespectIgnoreDifferences` (so `spec.replicas` is reset to Git), no shared-resource check.

> [!info] Built from
> `docs/user-guide/sync-options.md` at v3.6.3, the option constants in `gitops-engine/pkg/sync/common/types.go`, and the option handling in `controller/sync.go` (`SyncAppState`) and `gitops-engine/pkg/sync/sync_context.go` (`applyObject`, `getSyncTasks`, `runTasks`, `pruneObject`).

## Under the hood

The order in which the code reads options during one sync:

1. **Building the operation.** `autoSync` (`controller/appcontroller.go`) copies `app.Spec.SyncPolicy.SyncOptions`. The API server's `Sync` handler (`server/application/application.go`) copies the spec list, replaces it if `syncReq.SyncOptions != nil`, and refuses `Replace=true` when `syncWithReplaceAllowed` is false. The CLI's `syncOptionsFactory` (`cmd/argocd/commands/app.go`) sends a list only for `--replace`, `--server-side` and `--apply-out-of-sync-only`.

2. **`SyncAppState`** (`controller/sync.go`) reads the app-wide options from `syncOp.SyncOptions`, in this order: `FailOnSharedResource=true` (fail early), `PrunePropagationPolicy=...` (default foreground), the `client-side-apply-migration-manager` annotation on the `Application`, `RespectIgnoreDifferences=true` (calls `normalizeTargetResources`), then the gitops-engine options:

   ```go
   sync.WithManifestValidation(!syncOp.SyncOptions.HasOption(common.SyncOptionsDisableValidation)),
   sync.WithPruneLast(syncOp.SyncOptions.HasOption(common.SyncOptionPruneLast)),
   sync.WithResourceModificationChecker(syncOp.SyncOptions.HasOption("ApplyOutOfSyncOnly=true"), compareResult.diffResultList),
   sync.WithReplace(syncOp.SyncOptions.HasOption(common.SyncOptionReplace)),
   sync.WithServerSideApply(syncOp.SyncOptions.HasOption(common.SyncOptionServerSideApply)),
   ```

   plus `WithClientSideApplyMigration`, `WithPruneConfirmed(app.IsDeletionConfirmed(state.StartedAt.Time))`, `WithDefaultPruneOption(syncOp.SyncOptions.GetOptionValue("Prune"))`, `WithSkipDryRunOnMissingResource`, and `WithNamespaceModifier` when `CreateNamespace=true`. `WithOperationSettings` passes `dryRun`, `prune`, `force` (from the sync strategy) and `skipHooks` (true for the apply strategy and for selective syncs).

3. **`getSyncTasks`** (`gitops-engine/pkg/sync/sync_context.go`) adds the namespace task (`autoCreateNamespace`), decides `skipDryRun` per task (`SkipDryRunOnMissingResource` or a CRD in the same sync), runs the permission validator, reverses prune waves, and applies `PruneLast` wave overrides.

4. **`Sync`** creates the namespace first if needed, filters with `filterOutOfSyncTasks` when `ApplyOutOfSyncOnly`, runs the dry run (`runTasks(..., true)`), then the current wave.

5. **`runTasks`** stops with `pending` on an unconfirmed `Prune=confirm` task, prunes through `pruneObject` (which checks the `prune` flag, then `isPruningDisabled`), deletes hooks marked `BeforeHookCreation`, and applies the rest through `processCreateTasks`. That computes `validate := sc.validate && !HasAnnotationOption(target, ..., "Validate=false")` and calls `applyObject`.

6. **`applyObject`** computes `shouldReplace` and `force` from the context or from the target or live annotation, `shouldUseServerSideApply` (a resource `ServerSideApply=false` returns false first; dry runs return false), runs the CSA migration if needed, then calls `UpdateResource`, `ReplaceResource`, `CreateResource` or `ApplyResource` on `kubectlResourceOperations` (`gitops-engine/pkg/utils/kube/resource_ops.go`). After applying a CRD it waits up to 3 seconds (`crdReadinessTimeout`) for the `Established` condition, logging an error rather than failing if the CRD does not become ready in time.

7. **`newApplyOptions`** maps the result onto kubectl's apply options: `ServerSideApply`, `FieldManager`, `ForceConflicts = serverSideApply`, `ForceDeletion = force && !serverSideApply`, and field validation `Strict` or `Ignore`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A manual CLI sync ignores `CreateNamespace`, `PruneLast` or `ServerSideApply` from the spec | `--replace`, `--server-side` or `--apply-out-of-sync-only` sends a list that replaces the spec list | Sync without those flags, or use the UI with all wanted options ticked |
| An option in the spec has no effect | Typo, spaces or wrong case; spec options are matched as exact strings | Write it exactly as `Key=Value` from the reference table |
| Resource `Replace=false` does not stop replacement | No such opt-out exists; `Replace` is enabled if either level sets it | Do not set `Replace=true` application-wide; set it per resource |
| `Force=true` seems ignored | Server-side apply is active; force is dropped and conflicts are forced anyway | Add `Replace=true` or `ServerSideApply=false` on that resource |
| Sync fails with `the server could not find the requested resource` for a custom resource | Its CRD is not in the cluster and not in this sync | `SkipDryRunOnMissingResource=true`, or ship the CRD in an earlier wave or app |
| A Deployment's `spec.replicas` jumps back to the Git value on every sync | `ignoreDifferences` only affects the diff | Add `RespectIgnoreDifferences=true`, or remove the field from Git |
| Application permanently `OutOfSync` after adding `Prune=false` | The object is still extraneous | Add `argocd.argoproj.io/compare-options: IgnoreExtraneous`, or delete it by hand |
| Sync stuck `Running` with `waiting for pruning confirmation of ...` | `Prune=confirm` on an object being pruned | `argocd app confirm-deletion <app>` or the UI button |
| Sync stuck with `waiting for deletion of ...` | Foreground propagation and a dependent that cannot be deleted (often a finalizer) | Fix the finalizer; consider `PrunePropagationPolicy=background` |
| Manual sync rejected: `sync with replace was disabled on the API Server level via the server configuration` | `server.sync.replace.allowed: "false"` and the effective option list contains `Replace=true` | Remove `Replace=true` from the spec; use the resource annotation if replacement is really needed |
| Fields removed from Git stay on the object after switching to SSA | Ownership still held by another manager | Keep client-side apply migration on; if a custom tool wrote the fields, set `argocd.argoproj.io/client-side-apply-migration-manager` |
| Labels on an adopted namespace vanish after enabling `managedNamespaceMetadata` | The namespace was managed with client-side apply before | Upgrade it to SSA first, as the docs instruct |
| A Service gets a new cluster IP, or pods restart unexpectedly | `Replace=true` or `Force=true` on an object that should be patched | Remove them; use SSA for large objects |

## Debugging

- **What the operation actually used.** `kubectl -n argocd get app web -o jsonpath='{.status.operationState.operation.sync.syncOptions}'` shows the list the last operation ran with, which may differ from `spec.syncPolicy.syncOptions`.
- **Per-resource results.** `status.operationState.syncResult.resources[]` has `status` (`Synced`, `SyncFailed`, `Pruned`, `PruneSkipped`) and `message`. `ignored (no prune)` means `Prune=false`; `ignored (requires pruning)` means the operation had `prune: false`; `pruned (dry run)` appears in dry runs.
- **Operation messages.** `waiting for pruning confirmation of ...`, `waiting for deletion of ...`, `one or more objects failed to apply (dry run)`, `one or more synchronization tasks are not valid: ...`, `Shared resource found: ...`.
- **Controller logs.** gitops-engine logs `Applying resource <kind>/<name> in cluster: <host>, namespace: <ns>` with `serverSideApply` and `manager` fields for each write, `Skip dry-run for custom resource`, `Prune requires confirmation`, `Skipping as resource was not modified` (at debug level, for `ApplyOutOfSyncOnly`), and `Namespace already exists` for `CreateNamespace`.
- **Field ownership.** `kubectl get <obj> --show-managed-fields -o yaml` shows whether `argocd-controller` (operation `Apply`) or `kubectl-client-side-apply` (operation `Update`) owns which fields.
- **Server settings.** `kubectl -n argocd get cm argocd-cmd-params-cm -o jsonpath='{.data.server\.sync\.replace\.allowed}'`.

## When to use each option

| Need | Use | Instead of |
|---|---|---|
| Objects too big for `last-applied-configuration`, or shared field ownership | `ServerSideApply=true` | `Replace=true`, which drops unspecified fields |
| Re-run a Job whose template changed | `Replace=true,Force=true` on the Job (replace is chosen before SSA, so app-wide SSA does not interfere), or a hook with `BeforeHookCreation` ([[06 - Sync Phases, Waves and Hooks]]) | `Force` on the whole application |
| Keep data volumes across prunes and deletions | `Prune=false` or `Prune=confirm`, plus `Delete=false` | Turning off pruning for the whole app |
| Protect critical objects from accidental pruning | `Prune=confirm` | Hoping nobody deletes the manifest |
| Delete old objects only after the new version works | `PruneLast=true` | Separate cleanup commits |
| Let a controller own a field | `ignoreDifferences` plus `RespectIgnoreDifferences=true`, or SSA without that field in Git | Fighting the controller on every sync |
| Thousands of objects, slow syncs | `ApplyOutOfSyncOnly=true` | Selective sync, which skips hooks and history |
| Namespace per application | `CreateNamespace=true`, `managedNamespaceMetadata` for labels | A `Namespace` manifest, if Argo CD should also prune it |
| CRD created by another controller | `SkipDryRunOnMissingResource=true` on the custom resource | `Validate=false`, which disables a different check |
| Guard against two apps owning one object | `FailOnSharedResource=true` | Relying on the warning |

## Sources

- `argo-cd` `gitops-engine/pkg/sync/common/types.go`, sync option constants, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/sync_context.go`, `WithOperationSettings`, `objRequiresPruneConfirmation`, `isPruningDisabled`, `setRunningPhase`, `Sync`, `filterOutOfSyncTasks`, `getNamespaceCreationTask`, `getSyncTasks`, `autoCreateNamespace`, `shouldUseServerSideApply`, `needsClientSideApplyMigration`, `performCSAUpgradeMigration`, `applyObject`, `pruneObject`, `getDeleteOptions`, `hasCRDOfGroupKind`, `runTasks`, `processCreateTasks`, `ensureCRDReady`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/resource/annotations.go`, `GetAnnotationCSVs`, `HasAnnotationOption`, `GetAnnotationOptionValue`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/utils/kube/resource_ops.go`, `ApplyResource`, `newApplyOptions`, `ReplaceResource`, `CreateResource`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, `normalizeTargetResources`, `restoreNonIgnoredFields`, `hasSharedResourceCondition`, at v3.6.3
- `argo-cd` `controller/sync_namespace.go`, `syncNamespace`, `appendSSAAnnotation`, at v3.6.3
- `argo-cd` `controller/state.go`, `shouldUseServerSideDiff`, `isObjRequiresDeletionConfirmation`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `autoSync`, `shouldBeDeleted`, at v3.6.3
- `argo-cd` `server/application/application.go`, `Sync`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/app.go`, `NewApplicationSyncCommand` (`syncOptionsFactory`), at v3.6.3
- `argo-cd` `ui/src/app/applications/components/application-sync-panel/application-sync-panel-body.tsx` at v3.6.3
- `argo-cd` `cmd/argocd-server/commands/argocd_server.go`, `--sync-with-replace-allowed`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `SyncOptions.HasOption`, `SyncOptions.GetOptionValue`, `SyncStrategy.Force`, `Application.IsDeletionConfirmed`, at v3.6.3
- `argo-cd` `common/common.go`, `ArgoCDSSAManager`, `AnnotationClientSideApplyMigrationManager`, at v3.6.3
- `argo-cd` `docs/user-guide/sync-options.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml`, `server.sync.replace.allowed`, at v3.6.3
- `argo-cd` `docs/user-guide/commands/argocd_app_sync.md` and `argocd_app_confirm-deletion.md` at v3.6.3
- `argo-cd` `docs/operator-manual/upgrading/2.14-3.0.md` at v3.6.3
- Kubernetes documentation, Server-Side Apply, https://kubernetes.io/docs/reference/using-api/server-side-apply/ (referenced by the Argo CD docs at v3.6.3)

## Key takeaways

- Options live in three places: the application spec, the sync request and the resource annotation. A manual sync request with its own list replaces the spec list. It does not merge with it.
- Spec options are matched as exact strings. Annotation options are comma-separated and trimmed.
- `Prune` and `Delete` on a resource override the application. `Replace`, `Force`, `PruneLast`, `Validate=false` and `SkipDryRunOnMissingResource` turn on if either level sets them. Only `ServerSideApply` can be switched off per resource.
- Write method order: `Replace` (never for CRDs or Namespaces) beats SSA, which beats client-side apply. `Force` only matters without SSA.
- `Prune=confirm` pauses the operation until the `deletion-approved` annotation is newer than its start. `PruneLast` moves deletions after the last `Sync` wave.
- `RespectIgnoreDifferences` makes ignore rules apply to the sync as well as the diff, for objects that already exist.
- `ApplyOutOfSyncOnly` skips anything the diff calls unmodified, including fields the diff hides.
- `CreateNamespace` creates the namespace in `PreSync` before the dry run, but never tracks it.

## Common misconceptions

- **"`argocd app sync --server-side` adds SSA to my existing options."** It replaces them for that operation.
- **"`Force=true` with server-side apply forces the write."** Under SSA, force is dropped and conflicts are always forced. `Force` matters for client-side apply and replace.
- **"`Prune=false` makes the app look `Synced`."** The object is still extraneous, so the app stays `OutOfSync` unless you also set `IgnoreExtraneous`.
- **"`ignoreDifferences` protects a field from being overwritten."** Only from showing up in the diff. Without `RespectIgnoreDifferences=true`, the sync still applies the Git value.
- **"`Replace=true` on the app is safe for CRDs."** Argo CD protects CRDs and Namespaces by updating them instead, but every other object is fully replaced.
- **"`CreateNamespace=true` means Argo CD owns the namespace."** It creates it, but does not track it, prune it or delete it with the app.
- **"`server.sync.replace.allowed: false` blocks all replacement."** It only blocks manual syncs whose option list asks for it. Resource annotations and automated syncs are not checked.

## Self-check questions

1. An application's spec has `CreateNamespace=true` and `PruneLast=true`. Ravi runs `argocd app sync web --server-side`. Which options does the operation use, and why?
2. A resource has `argocd.argoproj.io/sync-options: Prune=true` and the application spec has `Prune=false`. Is the resource pruned in a sync with `prune: true`?
3. Server-side apply is on for the application, and a Job has `Force=true`. What write does gitops-engine perform for the Job, and how do you get a delete-and-recreate?
4. Why does `applyObject` never call `kubectl replace` on a Namespace, even with `Replace=true`?
5. A sync is stuck in `Running` with `waiting for pruning confirmation of /ConfigMap/legacy`. What exactly must change for it to continue?
6. With `ApplyOutOfSyncOnly=true` and an `ignoreDifferences` rule on a field, someone edits that field by hand in the cluster. What does the next sync do to it?
7. Where in the sync is the namespace created with `CreateNamespace=true`, and why there?

> [!success]- Answers
> 1. Only `ServerSideApply=true`. The CLI sends a request option list when `--server-side` is set, and the API server's `Sync` handler replaces the spec list with the request list instead of merging. `CreateNamespace` and `PruneLast` are not in that list.
> 2. Yes. `isPruningDisabled` reads the resource's `Prune` value first and only falls back to the application default when the resource has none. Here the resource value is `true`, which is not `false`, so pruning is not disabled.
> 3. With SSA chosen and no `Replace`, it calls `ApplyResource` with server-side apply. `newApplyOptions` sets `ForceDeletion = force && !serverSideApply`, so force is dropped, and `ForceConflicts` is true. To delete and re-create, add `Replace=true` to the Job (replace is checked before SSA, and replace honours force), or add `ServerSideApply=false` so it uses client-side apply with force.
> 4. Replacing a Namespace (or a CRD) could delete it and everything in it. `applyObject` special-cases both kinds and sends an update carrying the live `resourceVersion` instead.
> 5. The `Application` needs the annotation `argocd.argoproj.io/deletion-approved` with an RFC 3339 timestamp equal to or later than `status.operationState.startedAt`. `IsDeletionConfirmed` then returns true, the controller passes `WithPruneConfirmed(true)` on the next pass, and `runTasks` no longer stops before pruning. `argocd app confirm-deletion` or the UI button sets it.
> 6. Nothing. The diff ignores the field, so the object is `Modified: false`, and `filterOutOfSyncTasks` drops the task. The hand edit stays until some other field changes. Then the full manifest is applied, and the edit is overwritten unless `RespectIgnoreDifferences` is also set.
> 7. `autoCreateNamespace` adds it as a `PreSync`-phase task, and `Sync` runs it before the dry run (`getNamespaceCreationTask`). Validating namespaced objects against a namespace that does not exist would fail the dry run.

## Exercises

1. Read `applyObject` and `newApplyOptions` at v3.6.3 and draw a truth table of `Replace`, `Force` and `ServerSideApply` (application or resource level) against the kubectl operation and flags actually used. Include the CRD and Namespace special case.
2. Read the API server's `Sync` handler and the CLI's `syncOptionsFactory`. Propose a change that merges request options with spec options, and list which existing behaviours it would break.
3. Design the sync options for an application that runs a database: a StatefulSet, its PVCs, a migration Job, a ConfigMap generated per release, and a namespace with Pod Security labels. Justify each option against the alternatives in this chapter.
4. Predict the `syncResult.resources` entries, with status and message, for a sync with `prune: false` of an application where one object was removed from Git and has `Prune=confirm`.
5. On your own cluster, if you have one, compare `--show-managed-fields` output for an object before and after switching its application to `ServerSideApply=true`.

## What changed in your mental model?

Before: sync options are flags on the application that turn features on. After: each option is read by a specific line of code at a specific moment, with its own rule for combining application and resource values. Some act before the dry run (namespace creation, dry-run skipping), some at task planning (wave overrides for pruning), some at the moment of each write (replace, force, SSA, validation), and some before the sync starts (shared resources, ignored fields). A manual sync can silently swap out the whole application-level list.

## Can you explain this to a teammate?

A teammate added `Force=true` to a Job and switched the application to server-side apply in the same change, and now the Job never gets re-created. Explain in two minutes how `applyObject` chooses between replace, server-side apply and client-side apply, why force disappears under SSA, and the one-line fix.

## Red-team this design

> A platform team sets these options on every application through an ApplicationSet template: `Replace=true` (to avoid annotation size errors), `PrunePropagationPolicy=orphan` (so pods keep running if something is pruned by mistake), `ApplyOutOfSyncOnly=true` (for speed) and `Validate=false` (to stop CRD validation errors). Developers run `argocd app sync --server-side` when they need SSA. Namespaces are created with `CreateNamespace=true` and labelled with Pod Security admission levels through `managedNamespaceMetadata`.

What can go wrong?

> [!success]- Discussion
> - **`Replace=true` everywhere:** every write is a full replace. Fields set by admission webhooks, controllers or humans are dropped, Services can lose their cluster IP, and resources cannot opt out because `Replace=false` is not implemented. SSA solves the size problem without these costs.
> - **`orphan` propagation:** pruning a Deployment leaves its ReplicaSets and pods running with no owner and no Argo CD tracking. The "safety" creates invisible, unmanaged workloads that keep serving old code.
> - **`ApplyOutOfSyncOnly` plus ignored fields and migrations:** anything the diff hides is never re-applied. Combined with label-to-annotation tracking migrations, it is the case the 3.0 upgrade notes warn about.
> - **`Validate=false` globally:** typos in field names are silently dropped instead of failing the sync. That hides real mistakes. The CRD problem is solved by ordering the CRD first or by `SkipDryRunOnMissingResource`.
> - **`--server-side` from the CLI:** that request replaces all four template options and `CreateNamespace`, so behaviour changes depending on who synced and how. A sync into a new environment fails on the missing namespace.
> - **Namespace labels:** the namespace is untracked, so it is never cleaned up. A `Namespace` manifest anywhere in the app silently overrides the Pod Security labels.

## Common interview and system-design question

*"A GitOps tool applies manifests with `kubectl apply`. What knobs would you give users to deal with objects that cannot simply be applied, and how would you keep those knobs safe?"* A strong answer names the real cases: oversized objects (server-side apply), immutable fields (replace or delete-and-recreate, scoped to one object), objects that must survive deletion (no-prune and confirm options), ordering of deletions (prune last), fields owned by controllers (ignore rules honoured at sync time, or SSA field ownership), and types not yet registered (skipping the dry run). It explains the precedence between global and per-object settings, guards for destructive options (an API-level switch, never replacing namespaces or CRDs), and the risk of per-request overrides that silently replace configured behaviour. Strong candidates mention migrating field ownership when switching from client-side to server-side apply.

## What to build next

Read [[06 - Sync Phases, Waves and Hooks]] next: `PruneLast`, prune-wave reversal and the namespace's `PreSync` task only make sense once you know how phases and waves are scheduled. Then audit your own applications: compare each one's `spec.syncPolicy.syncOptions` with `status.operationState.operation.sync.syncOptions` to find syncs that ran with a different option list than you expected.

**Next:** [[06 - Sync Phases, Waves and Hooks]]
