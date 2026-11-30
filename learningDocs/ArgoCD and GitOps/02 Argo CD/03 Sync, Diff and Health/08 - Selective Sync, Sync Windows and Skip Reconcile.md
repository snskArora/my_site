#argocd #app-controller #sync

# Selective sync, sync windows and skip reconcile

> [!abstract] What you will learn
> - What a selective sync is, how the UI and CLI build one, and the two things it gives up: hooks and revision history.
> - Why every self-heal is a selective sync, and how a manual selective sync can quietly stop automated sync for a commit.
> - How sync windows decide whether a sync may start or continue: matching, allow and deny rules, `manualSync`, `syncOverrun`, time zones, and the AND operator.
> - Where windows are enforced (API server, refresh loop, operation worker) and why a running sync can stall mid-way.
> - What the Alpha `argocd.argoproj.io/skip-reconcile` annotation does to an Application or a whole cluster, and what it silently stops (status, operations, deletion, metrics).
> - How to debug each of the three with the CLI, controller logs and operation messages.

## The problem

Three requests arrive at Ravi's desk in the same week.

Asha wants to push one fixed ConfigMap to production without touching the half-finished Deployment change sitting in the same commit. A full sync would apply both.

The change board wants production syncs frozen over the weekend and during the nightly backup, while still letting the on-call engineer push an emergency fix. Automated sync ([[07 - Automated Sync, Self-Heal and Prune]]) would otherwise deploy whatever lands in Git, whenever it lands.

And an external multi-cluster tool wants to write an `Application`'s `status` itself, so the Argo CD controller must stop touching that Application completely.

Argo CD has one feature for each. A **selective sync** applies only chosen resources. **Sync windows** in the `AppProject` allow or deny syncs on a cron schedule. The **skip-reconcile annotation** (Alpha) takes an Application, or every Application on a cluster, out of the controller's hands. All three change *whether* and *what* the controller syncs, not *how* it applies resources, which is the subject of [[05 - Sync Options]] and [[06 - Sync Phases, Waves and Hooks]].

## Selective sync

A selective sync is a sync operation whose `operation.sync.resources` list is not empty. Only resources in the list are applied (or pruned). The docs warn about the consequences in two lines: "Your sync is **not** recorded in the history, and so rollback is not possible" and "[Hooks] are **not** run" (`docs/user-guide/selective_sync.md`).

Both come from one place in `controller/sync.go`, `SyncAppState`:

- `sync.WithOperationSettings(dryRun, prune, force, syncOp.IsApplyStrategy() || len(syncOp.Resources) > 0)`. The last argument is gitops-engine's `skipHooks`. A non-empty resource list turns hooks off, exactly like the `apply` sync strategy does.
- `persistRevisionHistory` runs only `if !syncOp.DryRun && len(syncOp.Resources) == 0 && state.Phase.Successful()`. A selective sync never adds to `status.history`.

The resource filter passed to gitops-engine (`sync.WithResourcesFilter`) keeps a resource when the list is empty, when it is a `PreDelete` or `PostDelete` hook, or when `argo.ContainsSyncResource` matches it. `SyncOperationResource.HasIdentity` matches on group, kind and name, and on namespace only if the entry has one. Pruning works inside the selection: a selected resource that requires pruning is deleted if the sync has `prune` set, and unselected ones are left alone.

### Building one from the CLI

```bash
# One ConfigMap, by group:kind:name (core group is empty)
argocd app sync checkout --resource :ConfigMap:checkout-config

# Namespaced form, wildcards and exclusions
argocd app sync checkout --resource 'apps:Deployment:checkout/*'
argocd app sync checkout --resource '*:*:*' --resource '!apps:Deployment:checkout'

# Everything carrying a label in the desired manifests
argocd app sync checkout --label tier=config
```

The CLI does the matching itself before calling the API (`cmd/argocd/commands/app.go`, sync command):

1. For `--label`, it fetches the desired manifests (`GetManifests`) and turns every manifest with a matching label into a `group:kind:name` entry. If nothing matches, it exits with `No matching resources found for labels`.
2. `parseSelectedResources` splits each `--resource` into group, kind and name (optionally `namespace/name`). A leading `!` marks an exclusion.
3. `filterAppResources` runs `argo.IncludeResource` against every entry in `status.resources`. Include rules are checked first (if there are none, everything is included), then exclusions win. `*` matches any value in a field. The result is an explicit list of concrete resources sent in the sync request.
4. If you passed `--resource` and nothing matched, it exits with `No matching app resources found for resource filter`.

The UI does the same from the checkboxes in its sync panel. Either way the API server records the event as `initiated partial sync to <revision>` (`server/application/application.go`, `Sync`).

### Selective sync versus `ApplyOutOfSyncOnly`

They are easy to confuse:

| | Selective sync | `ApplyOutOfSyncOnly=true` sync option |
|---|---|---|
| Who chooses the resources | The user (or self-heal) | The controller: everything not `Synced` |
| Hooks | Skipped | Run |
| Revision history | Not recorded | Recorded |
| Where it is set | Per operation | `spec.syncPolicy.syncOptions` or per sync |

`ApplyOutOfSyncOnly` is covered in [[05 - Sync Options]].

### Self-heal is a selective sync

On the self-heal path, `autoSync` fills `op.Sync.Resources` with every resource that is not `Synced` (group, kind and name, no namespace). So everything above applies to self-heal: no hooks, no history. [[07 - Automated Sync, Self-Heal and Prune]] has the details.

> [!warning] A manual selective sync can mark a commit as "done"
> Automated sync runs once per revision and source (`alreadyAttemptedSync` compares the desired revision with `status.operationState.syncResult.revision`). A selective sync records the revision it synced in that same `syncResult`. So if Asha selectively syncs one ConfigMap at the new commit before the controller's own automated sync fires, and the selective sync succeeds, the controller now sees that revision as already attempted successfully. With `selfHeal` off, it logs `Skipping auto-sync: most recent sync already to …` and the rest of the commit stays `OutOfSync` until a full sync or a new commit. With `selfHeal` on, the next pass self-heals the remaining resources (again selectively, without hooks). This follows from `autoSync` and `alreadyAttemptedSync` in `controller/appcontroller.go`. After a selective sync on an automated application, check that the application ends `Synced`.

## Sync windows

A sync window is an entry in `AppProject.spec.syncWindows` (Go type `InlineSyncWindow` in `pkg/apis/application/v1alpha1/types.go`). Its fields are:

| Field | Meaning |
|---|---|
| `kind` | `allow` or `deny`. Anything else fails `Validate` |
| `schedule` | When the window opens, as a five-field cron expression: minute, hour, day of month, month, day of week |
| `duration` | How long it stays open, as a Go duration (`1h`, `30m`, `63h`) |
| `applications`, `namespaces`, `clusters` | Which Applications it applies to, by Application name, destination namespace, or destination cluster name or server URL. Glob wildcards allowed |
| `andOperator` | Require all of the set selectors to match instead of any of them. Default `false` (OR) |
| `manualSync` | Let manual syncs through when this window would block them |
| `syncOverrun` | Let a sync that was allowed when it started keep running across the window boundary |
| `timeZone` | IANA time zone name (the standard `Region/City` names such as `Europe/Berlin`) for the schedule. Default and fallback `UTC` |
| `description` | Free text, at most 255 characters (for example a change ticket) |

The cron parser is `robfig/cron/v3` built with exactly five fields (`cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow`), so descriptors like `@daily` and a seconds field are rejected.

### Which windows apply to an Application

`SyncWindows.Matches(app)` collects the windows that select the Application:

- With the default OR behaviour, a window matches if any selector it sets matches: the Application's name against `applications`, `spec.destination.name` or `spec.destination.server` against `clusters`, or `spec.destination.namespace` against `namespaces`.
- With `andOperator: true`, every selector the window sets must match. Selectors the window leaves empty are not checked.
- A window that sets no selectors matches nothing.

The relationship is many-to-many: one Application can be under several windows, and one window can cover many Applications (`docs/user-guide/sync_windows.md`). Matching uses the Application's name only, not its namespace, which matters with Applications in any namespace ([[05 - Applications in Any Namespace]]).

### Is a window active?

A window is active at time *t* when its most recent scheduled start lies within `duration` before *t*. In code (`InlineSyncWindow.active` and `SyncWindows.active`): shift *t* by the window's time zone offset, take `schedule.Next(t - duration)`, and the window is active if that start is before *t*. The offset used is the zone's offset at the moment of evaluation (`scheduleOffsetByTimeZone` calls `time.Now()`), so a window that spans a daylight-saving change can end an hour early or late.

An unknown `timeZone` is logged (`Invalid time zone … specified. Using UTC as default time zone`) and treated as UTC.

### The decision: `CanSync`

`SyncWindows.CanSync(isManual, operationStartTime)` turns the matching windows into one answer:

```mermaid
flowchart TD
    S["Matching windows for the app"] --> N{"any windows?"}
    N -->|"no"| Y["allowed"]
    N -->|"yes"| D{"an active deny window?"}
    D -->|"yes"| DM{"manual sync and every active deny has manualSync?"}
    DM -->|"yes"| Y
    DM -->|"no"| DO{"operation running, every active deny has syncOverrun, and it was allowed when it started?"}
    DO -->|"yes"| Y
    DO -->|"no"| X["denied"]
    D -->|"no"| A{"an active allow window?"}
    A -->|"yes"| Y
    A -->|"no"| IA{"any inactive allow windows?"}
    IA -->|"no"| Y
    IA -->|"yes"| AM{"manual sync and every inactive allow has manualSync?"}
    AM -->|"yes"| Y
    AM -->|"no"| AO{"operation running, every allow has syncOverrun, and it was allowed when it started?"}
    AO -->|"yes"| Y
    AO -->|"no"| X
```

The rules in words, matching the docs:

- No matching windows: all syncs allowed.
- Any matching `allow` window: syncs only while at least one `allow` window is active.
- Any active matching `deny` window: syncs denied. Deny beats allow.
- `manualSync` lets manual syncs through. It has to be set on **every** active deny window (`hasDeny` returns `manualEnabled` only when all of them have it), or, when the block comes from inactive allow windows, on every inactive allow window (`manualEnabled`).
- `syncOverrun` lets a sync that has already started continue. For deny windows, every active deny window must have it. For allow windows, every matching allow window must have it (`inactiveAllowsAllowOverrun` runs on the inactive allow windows, and at that point no allow window is active, so that is all of them). In both cases `canSyncAtTime` must confirm the sync was allowed at its start time. The docs list nine transition scenarios that follow from these two rules.

If any matching window has an unparsable schedule or duration, `CanSync` returns an error, and every caller treats the error as "denied".

### Where windows are enforced

| Where | Call | What happens when denied |
|---|---|---|
| API server, manual sync request (`server/application/application.go`, `Sync`) | `CanSync(true, nil)` | `PermissionDenied`: `cannot sync: blocked by sync window` (or `cannot sync: invalid sync window: …`) |
| Controller refresh, before automated sync (`processAppRefreshQueueItem`) | `CanSync(false, nil)` | `autoSync` is not called. Log: `Sync prevented by sync window` |
| Controller operation worker, every pass of a running sync (`controller/sync.go`, `SyncAppState` → `syncWindowPreventsSync`) | `CanSync(isManual, operationState.startedAt)` | The sync pauses. A `Running` operation gets the message `Sync operation blocked by sync window` and is retried on later passes |

The third row is the subtle one. Windows are checked again each time the operation worker resumes a running sync, for example between waves or while waiting for health. A long sync that started inside an allow window, or before a deny window, will stop mid-way when the window changes, unless `syncOverrun` covers it. It does not fail; it stays `Running` and resumes when the window allows it again. The `operation` field stays set the whole time, so automated syncs skip with `another operation is in progress`. Terminating the operation is never blocked by a window: the code checks `state.Phase != common.OperationTerminating` for exactly this reason.

`isManual` in the worker comes from `operationState.operation.initiatedBy.automated`. A self-heal or automated sync is never "manual", so `manualSync` never helps it. The same holds for ApplicationSet RollingSync operations, which are written with `initiatedBy.automated: true`: a deny window with `manualSync: true` still blocks them ([[07 - Progressive Syncs]]).

```mermaid
sequenceDiagram
    participant Asha
    participant API as "API server"
    participant Ctrl as "Controller refresh"
    participant Op as "Operation worker"
    Note over API,Op: "Deny window active, manualSync true"
    Ctrl->>Ctrl: "CanSync(false): denied, skip autoSync"
    Asha->>API: "argocd app sync checkout"
    API->>API: "CanSync(true): allowed by manualSync"
    API->>Op: "operation written, initiatedBy username"
    Op->>Op: "syncWindowPreventsSync: isManual true, allowed"
    Op->>Op: "apply wave 0, wave 1 ..."
```

### Managing windows

```bash
argocd proj windows list shop
argocd proj windows add shop --kind deny --schedule "0 18 * * 5" --duration 63h \
  --applications '*' --time-zone Europe/Berlin --description "CHG-1234 weekend freeze"
argocd proj windows enable-manual-sync shop 0
argocd proj windows enable-sync-overrun shop 0
argocd app get checkout          # shows SyncWindow: and Assigned Windows:
```

`argocd app get` prints `SyncWindow:` as `Sync Allowed`, `Sync Denied` or `Manual Allowed` (`printAppSummaryTable` in `cmd/argocd/commands/app.go`), and the API exposes the assigned and active windows through `GetApplicationSyncWindows`. The CLI validates windows (`AppProjectSpec.AddWindow` calls `Validate`). A window written straight into the `AppProject` YAML is not validated by the custom resource definition (CRD, the schema Kubernetes applies to the resource), so a typo in `schedule` only surfaces when it blocks syncs.

> [!danger] Windows are project-wide controls owned by whoever can edit the project
> Anyone who can update the `AppProject` can add a deny window that freezes every application in it, or remove the freeze the change board relies on. Treat `syncWindows` as change-management configuration: keep the AppProject in Git, and restrict `projects, update` in RBAC ([[02 - The RBAC Model and Policy Language]], [[01 - AppProjects]]).

## Skip reconcile (Alpha)

> [!warning] Alpha
> Skip Application Reconcile is Alpha since v2.7.0 (`docs/operator-manual/feature-maturity.md`). Alpha features carry no backward-compatibility guarantee and may be removed.

The annotation `argocd.argoproj.io/skip-reconcile: "true"` on an `Application` tells the controller to ignore it. The docs say "all processing is stopped for the Application", the `status` field is no longer updated, and a newly created Application with the annotation has no `status` at all (`docs/user-guide/skip_reconcile.md`). The intended use is integration with third-party controllers that write the Application's `status` themselves. The docs name the Open Cluster Management pull-integration controller as the example.

The same annotation on a **cluster secret** makes the controller treat that cluster as unmanaged, which skips reconciliation for every Application targeting it (`docs/operator-manual/declarative-setup.md`, "Skipping Cluster Reconciliation"). The cluster still shows in `argocd cluster list`.

### How it works

There is no dedicated code path. The annotation makes one function, `canProcessAppWithDestination` in `controller/appcontroller.go`, return false:

- It parses the value with `strconv.ParseBool`, so `"true"`, `"1"` and `"T"` all skip. An unparsable value is logged at debug level and ignored.
- For cluster secrets, `ClusterSharding.isManagedShard` (`controller/sharding/cache.go`) returns false when the cluster's annotation parses as true, so no shard claims the cluster.

Everything that consults `canProcessApp` then drops the Application:

| What | Effect of skip-reconcile |
|---|---|
| Informer add, update and delete handlers (`applicationEventHandlerFuncs`) | Return early. No refresh and no operation is queued |
| Refresh triggered by a managed resource change (`handleObjectUpdated`) | Skipped |
| Status (`status.sync`, `status.health`, `status.resources`) | Frozen at the last value, or absent for a new Application |
| Manual sync | The API server still writes the `operation` (it has no skip-reconcile check), but no worker runs it |
| Deletion with the `resources-finalizer.argocd.argoproj.io` finalizer | Deletion is finalized from the operation queue, which update events feed. With the annotation set, those events are dropped, so the Application stays in `Terminating` until the annotation is removed |
| `argocd_app_info` and other per-application metrics | The metrics collector uses the same filter, so the Application disappears from the metrics |

The deletion and metrics rows are derived from the code paths above, not stated in the docs.

To resume, remove the annotation or set it to `"false"`. The update handler notices that the annotation changed, invalidates the controller's local cache for the Application (it may have been written by someone else meanwhile) and queues a refresh.

> [!danger] Skip-reconcile hides an application from every safety net
> No status, no self-heal, no metrics, and no `OutOfSync` or `Degraded` alert. An Application with the annotation looks frozen in the UI, not missing. Use it only for its intended integration purpose, or for short, deliberate pauses, and alert on its presence.

## Example

Ravi configures project `shop` for the change board. Production apps (`*-prod`) may sync automatically only during working hours in Berlin. The weekend is frozen, but on-call can sync manually. The nightly backup at 01:00 UTC blocks even manual syncs for 30 minutes. Long syncs that started in working hours may finish after 18:00.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: shop
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/shop/*
  destinations:
    - name: prod
      namespace: '*'
    - name: staging
      namespace: '*'
  syncWindows:
    - kind: allow
      schedule: '0 8 * * 1-5'
      duration: 10h
      timeZone: Europe/Berlin
      applications:
        - '*-prod'
      manualSync: true
      syncOverrun: true
      description: Working hours, Mon-Fri
    - kind: deny
      schedule: '0 18 * * 5'
      duration: 62h
      timeZone: Europe/Berlin
      applications:
        - '*-prod'
      manualSync: true
      description: CHG-1234 weekend freeze
    - kind: deny
      schedule: '0 1 * * *'
      duration: 30m
      clusters:
        - prod
      namespaces:
        - payments
      andOperator: true
      description: Nightly backup of payments on prod
```

An external controller manages the status of one Application, so Asha marks it:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: edge-gateway-prod
  namespace: argocd
  annotations:
    argocd.argoproj.io/skip-reconcile: "true"
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: edge-gateway/overlays/prod
  destination:
    name: prod
    namespace: edge
```

> [!info] Built from
> `docs/user-guide/sync_windows.md`, `docs/user-guide/skip_reconcile.md`, `docs/user-guide/selective_sync.md`, and the `InlineSyncWindow` type and `CanSync` logic in `pkg/apis/application/v1alpha1/types.go` at v3.6.3. Both resources were validated against the v3.6.3 CRDs.

How the windows play out for `checkout-prod` (destination `prod`, namespace `checkout`):

| Time (Berlin) | Active windows | Automated sync | Manual sync |
|---|---|---|---|
| Tue 10:00 | allow (working hours) | allowed | allowed |
| Tue 20:00 | none; the allow window is inactive | denied | allowed: the only inactive allow window has `manualSync` |
| Tue 19:30, sync started at 17:55 still running | none | continues: allow window has `syncOverrun` and the sync was allowed at 17:55 | continues |
| Sat 12:00 | deny (weekend) | denied | allowed: the only active deny window has `manualSync` |
| Any day 02:15 Berlin in winter (01:15 UTC) | allow inactive; backup deny does not match (`checkout` is not `payments`) | denied (outside working hours) | allowed |

For `payments-prod` (namespace `payments` on `prod`) at 01:15 UTC, the backup window is also active. It has no `manualSync`, so `hasDeny` reports manual sync disabled and even the on-call engineer gets `cannot sync: blocked by sync window`. Because of `andOperator: true`, the backup window does not match a `payments` namespace on `staging`.

Asha's selective fix during the weekend freeze:

```bash
argocd app sync checkout-prod --resource :ConfigMap:checkout-config
```

The API server allows it because it is manual and the active deny window has `manualSync`. Only the ConfigMap is applied, no hooks run, and no history entry is written.

## Under the hood

All paths are in `argo-cd` at v3.6.3.

**Selective sync**

1. `cmd/argocd/commands/app.go`, sync command: label expansion via `GetManifests`, `parseSelectedResources` (delimiters `:` and `/`, exclusion prefix `!`), `filterAppResources` → `argo.IncludeResource` against `status.resources`.
2. `server/application/application.go`, `Sync`: checks windows (`CanSync(true, nil)`), RBAC `applications, sync`, copies `syncReq.Resources` into `op.Sync.Resources`, calls `argo.SetAppOperation`, and logs the event `initiated partial sync to …`.
3. `controller/sync.go`, `SyncAppState`: `skipHooks = IsApplyStrategy() || len(syncOp.Resources) > 0`. The resource filter keeps listed resources plus pre-delete and post-delete hooks, and only for objects that belong to this application (`isSelfReferencedObj`). Revision history is recorded only for full, successful, non-dry-run syncs.
4. `pkg/apis/application/v1alpha1/types.go`, `SyncOperationResource.HasIdentity` (exact match, namespace optional) and `Compare` (wildcards, used by the CLI filter).

**Sync windows**

1. `pkg/apis/application/v1alpha1/types.go`: `InlineSyncWindow`, `SyncWindows.Matches`, `Active`, `InactiveAllows`, `CanSync`, `hasDeny`, `hasAllow`, `manualEnabled`, `denyAllowsOverrun`, `inactiveAllowsAllowOverrun`, `canSyncAtTime`, `scheduleOffsetByTimeZone`, `Validate`. `globMatch` in `app_project_types.go` provides the wildcard matching.
2. `controller/appcontroller.go`, `processAppRefreshQueueItem`: `project.Spec.SyncWindows.Matches(app).CanSync(false, nil)` gates `autoSync`. The error is discarded, so an invalid window simply blocks.
3. `controller/sync.go`, `syncWindowPreventsSync`: `isManual` from `operationState.operation.initiatedBy.automated`, start time from `operationState.startedAt`. A block returns early, and a `Running` operation gets `Sync operation blocked by sync window`. The operation worker requeues the operation, so the check repeats.
4. `server/application/application.go`, `GetApplicationSyncWindows`: returns assigned windows, active windows and `canSync` (computed as manual) for the UI and CLI.
5. `cmd/argocd/commands/projectwindows.go`: `argocd proj windows add`, `delete`, `update`, `list`, `enable-manual-sync`, `disable-manual-sync`, `enable-sync-overrun`, `disable-sync-overrun`.

**Skip reconcile**

1. `common/common.go`: `AnnotationKeyAppSkipReconcile = "argocd.argoproj.io/skip-reconcile"`.
2. `controller/appcontroller.go`, `canProcessAppWithDestination`: namespace check, then the annotation (`strconv.ParseBool`), then the destination's shard.
3. `controller/sharding/cache.go`, `isManagedShard`: the cluster-level annotation.
4. `controller/appcontroller.go`, `applicationEventHandlerFuncs`: every handler starts with `canProcessApp`. The update handler re-checks the old object when the destination or the annotation changed, and invalidates the local cache.
5. `controller/metrics/metrics.go`, `appCollector.Collect`: uses the same filter (`ctrl.canProcessAppWithDestination` is passed to `NewMetricsServer`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| After a selective sync, the rest of the commit never syncs automatically | The selective sync recorded the revision as attempted and successful; `selfHeal` is off | Run a full sync, or enable `selfHeal` |
| A `PostSync` smoke test did not run | The sync was selective (manual or self-heal) | Run a full sync when hooks matter |
| Rollback list lacks a recent deployment | Selective syncs are not recorded in history | Expected. Use Git history |
| `No matching app resources found for resource filter` | Wrong group (core resources need an empty group: `:ConfigMap:name`), or the resource is not in `status.resources` | Check `argocd app resources` for exact group, kind and name |
| Automated syncs stopped. Logs say `Sync prevented by sync window` | An allow window is inactive or a deny window is active | `argocd app get` shows the window state. Wait, sync manually if `manualSync` permits, or adjust the window |
| Manual sync fails with `cannot sync: blocked by sync window` although one window has `manualSync` | Another active deny window, or another inactive allow window, lacks `manualSync`. It must be set on all of them | Set `manualSync` on all relevant windows, or narrow their selectors |
| Every sync for a project is blocked; error mentions `invalid sync window` | A window applied directly in YAML has a bad `schedule` or `duration` | Fix the AppProject. Use `argocd proj windows add` (validated) |
| Operation stuck `Running` with `Sync operation blocked by sync window` | Window changed during a sync without `syncOverrun` | Wait for the window, terminate the operation (`argocd app terminate-op`), or add `syncOverrun` |
| Window opens an hour off for part of the year | `timeZone` missing (UTC default), or a daylight-saving change during the window | Set `timeZone`. Expect boundary shifts on daylight-saving change days |
| Window on `applications: ['checkout']` also hits an app with the same name in another namespace | Matching uses the Application name only | Use more specific names or add `namespaces`/`clusters` with `andOperator` |
| Application status frozen, no metrics, sync button does nothing | `argocd.argoproj.io/skip-reconcile` on the Application or on its cluster secret | Remove the annotation (Alpha feature) |
| Deleting an Application hangs in `Terminating` | Skip-reconcile set, so the deletion is never processed | Remove the annotation |

## Debugging

```bash
argocd app get checkout-prod                 # SyncWindow: and Assigned Windows:
argocd proj windows list shop                # STATUS column shows Active or Inactive
kubectl -n argocd get application checkout-prod \
  -o jsonpath='{.status.operationState.operation.sync.resources}{"\n"}{.status.operationState.message}{"\n"}'
kubectl -n argocd get application -A \
  -o jsonpath='{range .items[?(@.metadata.annotations.argocd\.argoproj\.io/skip-reconcile)]}{.metadata.namespace}/{.metadata.name}{"\n"}{end}'
kubectl -n argocd get secret -l argocd.argoproj.io/secret-type=cluster \
  -o jsonpath='{range .items[?(@.metadata.annotations.argocd\.argoproj\.io/skip-reconcile)]}{.metadata.name}{"\n"}{end}'
```

Messages and log lines to look for, all verified in source:

| Where | Text | Meaning |
|---|---|---|
| Controller log | `Sync prevented by sync window` | Automated sync gated by windows on this refresh |
| `status.operationState.message` | `Sync operation blocked by sync window` | Running sync paused by a window |
| API or CLI error | `cannot sync: blocked by sync window` | Manual sync refused |
| API or CLI error | `cannot sync: invalid sync window: …` | A matching window does not parse |
| Controller log (warning) | `Invalid time zone … specified. Using UTC as default time zone` | Bad `timeZone` |
| Kubernetes event, reason `OperationStarted` | `initiated partial sync to …` | A manual selective sync |
| CLI | `No matching resources found for labels: …` / `No matching app resources found for resource filter: …` | Selective sync selected nothing |
| Controller log (debug) | `Skipping Application reconcile based on annotation argocd.argoproj.io/skip-reconcile` | Application skipped |
| Controller log (debug) | `Cluster … has argocd.argoproj.io/skip-reconcile annotation set, skipping` | Cluster skipped |

The skip-reconcile log lines are debug level, so they appear only with `--loglevel debug` on the controller. For alerting, compare the list of Applications in the cluster with the applications present in `argocd_app_info`: a skipped application is missing from the metric ([[03 - Argo CD Metrics and Alerting]]).

## When to use selective sync, sync windows or skip reconcile

| Need | Use | Not |
|---|---|---|
| Push one urgent resource without the rest of a commit | Selective sync, then a full sync soon after | Repeated selective syncs as a workflow: no hooks, no history |
| Apply only drifted resources but keep hooks and history | `ApplyOutOfSyncOnly=true` ([[05 - Sync Options]]) | Selective sync |
| Change freezes, maintenance windows, business-hours deploys | Deny or allow sync windows, `manualSync` for break-glass | Turning automation off by hand: easy to forget to turn back on |
| Let long syncs finish across a window edge | `syncOverrun` on every relevant window | Very long windows |
| A third-party controller owns the Application's status | `skip-reconcile` (Alpha) | Anything else; it is the intended use |
| Temporarily stop Argo CD acting on one app during an incident | Disable automation, or a deny window scoped to the app | `skip-reconcile`, which also hides status and metrics |
| Stop reconciling a cluster that is being decommissioned or is unreachable | `skip-reconcile` on the cluster secret (Alpha) | Deleting the cluster secret while Applications still target it |

## Sources

- `argo-cd` `docs/user-guide/selective_sync.md` at v3.6.3
- `argo-cd` `docs/user-guide/sync_windows.md` at v3.6.3
- `argo-cd` `docs/user-guide/skip_reconcile.md` at v3.6.3
- `argo-cd` `docs/user-guide/annotations-and-labels.md` (`skip-reconcile`) at v3.6.3
- `argo-cd` `docs/operator-manual/declarative-setup.md` ("Skipping Cluster Reconciliation") at v3.6.3
- `argo-cd` `docs/operator-manual/cluster-management.md` ("Skipping cluster reconciliation") at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `InlineSyncWindow`, `SyncWindows` methods, `AppProjectSpec.AddWindow`, `SyncOperationResource.HasIdentity` and `Compare`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go`, `globMatch`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, `syncWindowPreventsSync`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `processAppRefreshQueueItem`, `autoSync`, `alreadyAttemptedSync`, `canProcessAppWithDestination`, `applicationEventHandlerFuncs`, at v3.6.3
- `argo-cd` `controller/sharding/cache.go`, `isManagedShard`, at v3.6.3
- `argo-cd` `controller/metrics/metrics.go`, `appCollector.Collect`, at v3.6.3
- `argo-cd` `server/application/application.go`, `Sync`, `GetApplicationSyncWindows`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/app.go`, sync command, `parseSelectedResources`, `filterAppResources`, `printAppSummaryTable`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/projectwindows.go` at v3.6.3
- `argo-cd` `util/argo/argo.go`, `ContainsSyncResource`, `IncludeResource`, at v3.6.3
- `argo-cd` `common/common.go`, `AnnotationKeyAppSkipReconcile`, at v3.6.3

## Key takeaways

- A selective sync is any sync with a non-empty resource list. It skips hooks and writes no revision history. Self-heal syncs are selective too.
- A successful selective sync at a new commit counts as "already attempted" for automated sync. Without self-heal, the rest of the commit waits for a full sync.
- Sync windows live in the AppProject. Deny beats allow. Any matching allow window means "only while an allow window is active". No matching windows means always allowed.
- `manualSync` and `syncOverrun` must be set on every relevant window to take effect.
- Windows are enforced three times: at the API server for manual syncs, before automated sync in the refresh loop, and on every pass of a running operation. That last check can pause a sync mid-way.
- Invalid windows block syncs rather than being ignored.
- `skip-reconcile` (Alpha) removes an Application, or every Application on a cluster, from the controller: no status, no operations, no deletion processing, no metrics.

## Common misconceptions

- **"Selective sync is just a smaller normal sync."** It runs no hooks and leaves no history entry, so it cannot be rolled back to.
- **"Sync windows only affect automated syncs."** They affect manual syncs too, unless `manualSync` lets them through.
- **"One window with `manualSync` is enough for break-glass."** Every active deny window (or every inactive allow window) must have it.
- **"A deny window stops a sync that is already running."** Not if every active deny window has `syncOverrun` and the sync was allowed when it started. Without overrun, it pauses rather than fails.
- **"Window schedules are in the cluster's local time."** They are in UTC unless `timeZone` is set.
- **"Skip-reconcile pauses syncing but keeps showing status."** Status freezes, metrics disappear and deletion stalls.
- **"A bad window is ignored."** A schedule or duration that does not parse makes `CanSync` return an error, and every caller treats that as denied.

## Self-check questions

1. Which two lines in `controller/sync.go` make a selective sync skip hooks and history?
2. Asha selectively syncs a ConfigMap at a new commit on an automated app without self-heal. What happens to the Deployment change in the same commit, and why?
3. An app matches an inactive allow window with `manualSync: true` and another inactive allow window without it. Can Asha sync manually? Can the controller sync automatically?
4. A sync starts at 17:55 inside an allow window ending at 18:00. Waves continue past 18:00. What happens with and without `syncOverrun`, and what does the operation's message say?
5. A window with `clusters: [prod]`, `namespaces: [payments]` and no `andOperator`: which Applications does it match? What changes with `andOperator: true`?
6. Why does a skip-reconciled Application with the resources finalizer hang when deleted?
7. Where would you look to prove that an Application is being skipped, given that the controller logs it only at debug level?

> [!success]- Answers
> 1. `sync.WithOperationSettings(..., syncOp.IsApplyStrategy() || len(syncOp.Resources) > 0)`, whose last argument is `skipHooks`, and the condition `if !syncOp.DryRun && len(syncOp.Resources) == 0 && state.Phase.Successful()` around `persistRevisionHistory`.
> 2. The selective sync records the new revision in `operationState.syncResult`. On the next refresh the app is still `OutOfSync`, but `alreadyAttemptedSync` finds the revision already attempted with a successful phase. With `selfHeal` off, `autoSync` logs `most recent sync already to …` and does nothing, so the Deployment waits for a full sync or a new commit.
> 3. Manual: no. `manualEnabled` requires every inactive allow window to have `manualSync`. Automated: no, because no allow window is active.
> 4. With `syncOverrun` on every allow window: `canSyncAtTime(17:55)` confirms the sync was allowed at the start, so it continues. Without it: the next pass of `SyncAppState` returns early, the operation stays `Running` with message `Sync operation blocked by sync window`, and it resumes when an allow window is active again (or someone terminates it).
> 5. With OR: any Application whose destination cluster name or server matches `prod`, plus any Application whose destination namespace is `payments` on any cluster. With AND: only Applications that target `payments` on `prod`.
> 6. Deletion is finalized from the operation queue, which the informer update handler feeds. That handler returns early when `canProcessApp` is false, so the deletion is never processed and the finalizer is never removed.
> 7. The annotation itself on the Application or its cluster secret (kubectl JSONPath queries), a frozen `status.reconciledAt`, and the Application's absence from `argocd_app_info`, since the metrics collector applies the same filter.

## Exercises

1. Read `SyncWindows.CanSync` and `canSyncAtTime` in `pkg/apis/application/v1alpha1/types.go`. For each of the nine transition scenarios in `docs/user-guide/sync_windows.md`, trace the code path and confirm the documented outcome.
2. Design sync windows for an organisation with three regions (Europe, US East, India). Each region freezes its own production clusters on its local Friday evening through Monday morning, and global security fixes must still go out with approval. Decide which windows need `manualSync`, `syncOverrun`, `timeZone` and `andOperator`.
3. Predict the events and `status` changes when Asha runs `argocd app sync checkout --resource 'apps:Deployment:*' --resource '!apps:Deployment:checkout-canary'` on an application with three Deployments and a `PreSync` hook.
4. Write a short runbook entry: "An Application looks frozen". Include the checks that distinguish skip-reconcile, a sharding problem, a stuck operation and a sync window.
5. If you have a test cluster, add a deny window covering the current minute to a test project, then try a manual sync with and without `manualSync`, and read the API error each time.

## What changed in your mental model?

Before: selective sync is a convenience, sync windows are a scheduler for automated sync, and skip-reconcile is a pause button. After: selective sync is a reduced operation without hooks or history, and it interacts with automated sync's once-per-revision rule. Sync windows are an authorisation check on every sync, evaluated at three points including mid-operation, with all-or-nothing rules for `manualSync` and `syncOverrun`. Skip-reconcile makes the controller treat the Application as if it were not there at all, which is why it hides status, metrics and deletion along with syncing.

## Can you explain this to a teammate?

A teammate added a weekend deny window with `manualSync: true` and is surprised that the on-call engineer still cannot sync `payments-prod` on Saturday at 01:10 UTC. In two minutes, explain how `CanSync` combines several active deny windows, why the backup window without `manualSync` wins, and two ways to fix it.

## Red-team this design

> To "simplify change control", the platform team gives every developer `projects, update` on their team's AppProject so they can manage their own sync windows. Emergency fixes are done with selective syncs of the changed resources, and since that is fast, it becomes the normal deploy path. To pause a misbehaving app during incidents, on-call adds `argocd.argoproj.io/skip-reconcile: "true"`. A single global deny window for the weekend is written directly in YAML with `schedule: "0 18 * * FRI"` and `duration: 2d14h`.

What can go wrong?

> [!success]- Discussion
> - **Developers own the windows:** anyone can delete the freeze window or widen an allow window, so the change board's control is advisory. `projects, update` also covers far more than windows (destinations, source repos, cluster resource allow lists), which breaks tenant isolation. Keep AppProjects in Git under platform review ([[01 - AppProjects]]).
> - **Selective sync as the normal path:** hooks never run (migrations, smoke tests), history is empty (no rollback targets), and on automated apps a successful selective sync marks the commit as done, so the rest of each commit silently stays `OutOfSync`.
> - **Skip-reconcile as an incident pause:** the app's status freezes in its last state, it vanishes from metrics and alerts, and if someone deletes it, the deletion hangs. People forget to remove the annotation because nothing reminds them. Use a scoped deny window or disable automation instead.
> - **The YAML window:** `2d14h` is not a valid Go duration (Go durations have no day unit), and the window was not validated because it bypassed the CLI. `CanSync` returns an error for every matching app, and every caller treats it as denied, so the "weekend freeze" freezes everything permanently. The schedule itself is fine: robfig/cron accepts day names case-insensitively (`spec.go`, `dow` bounds). Use `62h` and add windows with `argocd proj windows add`.
> - **No `timeZone`:** the freeze starts at 18:00 UTC, not local time.

## Common interview and system-design question

*"How would you implement a change freeze and emergency override for a GitOps platform with automated sync?"* A strong answer uses deny sync windows in the AppProject, scoped with selectors (and `andOperator` where needed), with `timeZone` set. Break-glass is `manualSync`, restricted by RBAC so that only on-call can sync, remembering that `manualSync` must be on every overlapping deny window. `syncOverrun` is a deliberate choice for long syncs. Strong candidates mention that windows are checked again mid-operation, that invalid windows block everything, that AppProjects should be managed in Git, and that skip-reconcile is not a freeze mechanism because it hides status and metrics.

## What to build next

Write the AppProject for your own organisation's freeze calendar and validate every window with `argocd proj windows add` against a scratch project before committing it. Then read [[09 - Health Assessment and Lua Health Checks]], because health is what a sync waits for between waves, and what decides whether the windows you just wrote ever let a long sync finish.

**Next:** [[09 - Health Assessment and Lua Health Checks]]
