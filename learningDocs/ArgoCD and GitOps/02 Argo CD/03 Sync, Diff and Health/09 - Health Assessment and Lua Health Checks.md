#argocd #app-controller #health

# Health assessment and Lua health checks

> [!abstract] What you will learn
> - The six health statuses, their order from best to worst, and how one application's health is aggregated from its resources' health.
> - Which resources are skipped during aggregation (hooks, missing resources, child Applications in some states, annotated resources), and why an application can be `Healthy` while a resource is `Missing`.
> - What the built-in Go health checks test for Deployments, StatefulSets, Pods, Jobs, Services and the rest, and where the docs disagree with the code.
> - How Argo CD picks a health script: `argocd-cm` exact key, `argocd-cm` wildcard, built-in `resource_customizations`, built-in wildcard, then Go.
> - How to write a Lua health check that is correct and safe: the `obj` global, the sandbox, the 1-second limit, `observedGeneration`, `deletionMessage`, and the return values.
> - Where health also matters outside the status: sync waves, hooks, `persist-resource-health`, events and metrics.

## The problem

Asha's sync finishes and the application shows `Synced`. That only says the live manifests match Git. It says nothing about whether the new pods started, whether the load balancer got an address, or whether the database operator managed to provision the database that the new `Database` custom resource asked for.

Argo CD needs a second, independent signal: is each resource actually working? It needs it for the UI, for alerts, for sync waves (a later wave should wait until an earlier one is up), and for hooks (a `PreSync` Job must finish before the main sync). Kubernetes has no common health field: a Deployment, a PersistentVolumeClaim and a custom resource from some operator each report progress in their own way. So Argo CD carries a health check per kind, some written in Go, about three hundred written in Lua (a small embeddable scripting language), and it lets you add your own.

This chapter covers how those checks work, how the results combine into one application health, and how to write a check for a custom resource. How health gates sync waves and hooks is in [[06 - Sync Phases, Waves and Hooks]]. Lua resource actions (buttons such as "restart") use the same Lua machinery and are in [[10 - Resource Actions]].

## The six statuses

`gitops-engine/pkg/health/health.go` defines the statuses and their order in `healthOrder`, from most to least healthy:

| Status | Meaning (from the code comments and docs) |
|---|---|
| `Healthy` | The resource is fully healthy |
| `Suspended` | Paused or waiting for an external event, for example a paused Deployment or a suspended Job |
| `Progressing` | Not healthy yet, but still has a chance to become healthy |
| `Missing` | The resource does not exist in the cluster |
| `Degraded` | Failed, or could not become healthy within some timeout |
| `Unknown` | Health assessment failed, so the real health is unknown |

`IsWorse(current, new)` compares positions in that list. The application's health is the worst status among the resources that count. An application with no resources that count is `Healthy`, because aggregation starts from `Healthy`.

Health and sync status are independent. `Synced` plus `Degraded` means Git was applied and the result is broken. `OutOfSync` plus `Healthy` means the cluster works but differs from Git.

## How application health is aggregated

`setApplicationHealth` in `controller/health.go` walks the application's managed resources once per refresh, inside `CompareAppState` ([[05 - The Application Controller]]):

```mermaid
flowchart TD
    R["Each managed resource"] --> H{"hook, or annotated hook-type Skip?"}
    H -->|"yes"| Skip["not counted"]
    H -->|"no"| Ign{"argocd.argoproj.io/ignore-healthcheck: true?"}
    Ign -->|"yes"| Skip
    Ign -->|"no"| L{"live object exists?"}
    L -->|"no"| M["Missing: recorded per resource, not counted"]
    L -->|"yes"| Self{"is it this Application itself?"}
    Self -->|"yes"| Skip
    Self -->|"no"| G["GetResourceHealth: Lua override, else Go check"]
    G --> N{"result nil, no check for this kind?"}
    N -->|"yes"| Skip
    N -->|"no"| CA{"child Application that is Missing or Unknown?"}
    CA -->|"yes"| Skip
    CA -->|"no"| W["counted: app health = worst so far"]
    W --> End["after loop: no live resources at all means Missing"]
```

The rules, all in `setApplicationHealth`:

- **Hooks are not counted.** A live object that is a hook, and a target annotated with the hook type `Skip` only, are skipped. Hooks have their own lifecycle ([[06 - Sync Phases, Waves and Hooks]]).
- **`argocd.argoproj.io/ignore-healthcheck: "true"`** on the live object removes it from the aggregation.
- **A missing resource does not make the application `Missing`.** The resource itself is marked `Missing`, but the comment in the code says why it is not counted: "Missing resources should not affect parent app health - the OutOfSync status already indicates resources are missing". The application becomes `Missing` only when it should have resources and none of them exist.
- **Resources without a health check do not count.** A ConfigMap, Secret or ServiceAccount has no check, `GetResourceHealth` returns nil, and the resource is skipped.
- **Child Applications** (app of apps) that are `Missing` or `Unknown` do not affect the parent. More importantly, `argoproj.io/Application` has no health check at all at v3.6.3: the built-in check was removed in Argo CD 1.8, and `resource_customizations/argoproj.io/Application/` contains only actions. So child Applications do not affect the parent's health unless you add the Lua check shown in `docs/operator-manual/health.md` ("Argocd App"). [[02 - App of Apps and Cluster Bootstrapping]] explains when you want it.
- **Health is not inherited.** A Deployment's health comes from the Deployment's own status, not from its Pods. The docs make the point with a tree in which a failing ReplicaSet sits under a healthy Deployment. If a custom resource's status does not reflect its children, its health check cannot either.

The application's `status.health.message` names the resources that caused the status. `formatHealthCauses` lists up to three as `Caused by group/Kind:namespace/name, …` and appends `and N more`.

## The built-in Go checks

`GetHealthCheckFunc` in `gitops-engine/pkg/health/health.go` maps group and kind to a Go function. These are the checks you get without any configuration (and the list in `docs/operator-manual/health.md`, "Overriding Go-Based Health Checks"):

| Kind | File | What it checks |
|---|---|---|
| `apps/Deployment` | `health_deployment.go` | `spec.paused` → `Suspended`. If `generation > status.observedGeneration` → `Progressing`. Condition `Progressing` with reason `ProgressDeadlineExceeded` → `Degraded`. Then updated, old and available replica counts → `Progressing` until all match. Otherwise `Healthy` |
| `apps/StatefulSet` | `health_statefulset.go` | Generation observed, `readyReplicas` equals `spec.replicas`, partitioned rollouts, `OnDelete` strategy (healthy once ready), and `updateRevision == currentRevision` for rolling updates |
| `apps/DaemonSet` | `health_daemonset.go` | Generation observed, `OnDelete` strategy, `updatedNumberScheduled` and `numberAvailable` against `desiredNumberScheduled` |
| `apps/ReplicaSet` | `health_replicaset.go` | Generation observed, `ReplicaFailure` condition → `Degraded`, available replicas |
| `Pod` | `health_pod.go` | See below |
| `Service` | `health_service.go` | `Healthy`, except type `LoadBalancer` without `status.loadBalancer.ingress` → `Progressing` |
| `extensions/Ingress`, `networking.k8s.io/Ingress` | `health_ingress.go` | `Healthy` once `status.loadBalancer.ingress` is non-empty, otherwise `Progressing` |
| `PersistentVolumeClaim` | `health_pvc.go` | `Bound` → `Healthy`, `Pending` → `Progressing`, `Lost` → `Degraded`, anything else → `Unknown` |
| `batch/Job` | `health_job.go` | `Failed` condition → `Degraded`, `Complete` → `Healthy`, `Suspended` condition true → `Suspended`, otherwise `Progressing` |
| `autoscaling/HorizontalPodAutoscaler` | `health_hpa.go` | Failure reasons on `AbleToScale` or `ScalingActive` (for example `FailedGetResourceMetric`) → `Degraded`. `AbleToScale` or `ScalingLimited` true → `Healthy`. No conditions → `Progressing` "Waiting to Autoscale" |
| `apiregistration.k8s.io/APIService` | `health_apiservice.go` | `Available` condition true → `Healthy`, otherwise `Progressing` |
| `argoproj.io/Workflow` | `health_argo.go` | Workflow phase: pending or running → `Progressing`, `Succeeded` → `Healthy`, `Failed` or `Error` → `Degraded` |

The Pod check deserves attention because Pods are also used as hooks:

- With `restartPolicy: Always`, any container waiting with a reason that starts with `Err` or ends with `Error` or `BackOff` (for example `CrashLoopBackOff`, `ImagePullBackOff`, `ErrImagePull`) makes the Pod `Degraded`. A running Pod is `Healthy` when ready, `Degraded` if not ready and a container has terminated before, otherwise `Progressing`.
- With `restartPolicy: Never` or `OnFailure`, a running Pod is `Progressing` until it succeeds. That is right for hook Pods and wrong for long-running Pods created that way by an operator. The annotation `argocd.argoproj.io/ignore-restart-policy: "true"` makes such a Pod be assessed like a long-running one, but it is ignored on hooks.
- `Pending` → `Progressing`, `Succeeded` → `Healthy`, `Failed` → `Degraded` with the termination message, `OOMKilled`, or the exit code.

### Terminating resources

When a resource has `metadata.deletionTimestamp` and is not held by Argo CD's own hook finalizer, `pendingDeletionHealth` replaces the result with `Progressing` and the message `Pending deletion`, or `Pending deletion; blocked by finalizers: …` when finalizers remain. A Lua check can take over this message by returning `deletionMessage` (below).

### Where docs and code disagree

Two entries in `docs/operator-manual/health.md` at v3.6.3 describe behaviour the code does not have. The code wins:

| Docs say | Code at v3.6.3 does |
|---|---|
| CronJob: "If the last scheduled job for this CronJob is running, the CronJob will be marked as Progressing" | `resource_customizations/batch/CronJob/health.lua` returns `Healthy` with "The job is running. Its last execution may not have been successful". A suspended CronJob is also `Healthy` ("CronJob is Suspended"), with a comment pointing at upstream issue 24428. A CronJob whose last run failed and has no active job is `Degraded` |
| Job: "If job `.spec.suspended` is set to 'true'" | The Go check reads the Job's `Suspended` condition (`batchv1.JobSuspended` with status `True`), set by the Job controller when `spec.suspend` is true. The field is `spec.suspend` |

## How Argo CD picks a health check

`health.GetResourceHealth` (gitops-engine) first asks the override, which is `lua.ResourceHealthOverrides` built from the `argocd-cm` resource customizations. If the override returns nil, it falls back to the Go check. Inside the override, `VM.GetHealthScript` in `util/lua/lua.go` searches in this order:

```mermaid
flowchart TD
    O["resource group/kind"] --> A{"argocd-cm exact key with health.lua?"}
    A -->|"yes"| UseA["run it, open libs only if useOpenLibs"]
    A -->|"no"| B{"argocd-cm wildcard key matches?"}
    B -->|"yes"| UseB["run first match found, open libs only if useOpenLibs"]
    B -->|"no"| C{"resource_customizations/group/Kind/health.lua?"}
    C -->|"yes"| UseC["run built-in, open libs on"]
    C -->|"no"| D{"built-in wildcard directory matches?"}
    D -->|"yes"| UseD["run built-in, open libs on"]
    D -->|"no"| Go["no script: Go check if any, else no health"]
    UseA --> Nil{"script returned nil?"}
    UseB --> Nil
    UseC --> Nil
    UseD --> Nil
    Nil -->|"yes"| Go
    Nil -->|"no"| Done["use the Lua result"]
```

Consequences:

- **Your `argocd-cm` script beats the built-in one, Lua or Go.** That is how you fix a check that is wrong for your controller version. It is also how you can accidentally hide a working built-in check.
- **Built-in wildcard directories** use `_` as `*` in directory names: `resource_customizations/_.crossplane.io/_/health.lua` covers every kind in every group ending in `.crossplane.io`. At v3.6.3 there are such directories for Crossplane, Upbound, AWS Controllers for Kubernetes (`_.services.k8s.aws`), Google Config Connector (`_.cnrm.cloud.google.com`), and per-kind wildcards for a few groups. A specific directory always wins over a wildcard, and wildcard directories are tried in sorted order.
- **Wildcards in `argocd-cm`** work only in the `resource.customizations` YAML key, because ConfigMap keys cannot contain `*`. If several wildcard keys match, the code says it outright: having several is "non-deterministic", because Go map iteration order is random.
- **Returning nil from Lua means "no opinion".** The Go check (if any) runs instead.

### Configuring a script

Two equivalent forms in `argocd-cm` (parsed by `GetResourceOverrides` and `appendResourceOverridesFromSplitKeys` in `util/settings/settings.go`):

| Form | Key | Notes |
|---|---|---|
| Split key | `resource.customizations.health.<group>_<kind>` | Core kinds have no group: `resource.customizations.health.PersistentVolumeClaim`. `resource.customizations.useOpenLibs.<group>_<kind>: "true"` enables the standard library |
| YAML block | `resource.customizations` with `<group>/<kind>:` entries holding `health.lua:` and `health.lua.useOpenLibs:` | Required for wildcards such as `"*.aws.crossplane.io/*"` (quote keys that start with `*`) |

Because the split key replaces the `/` with `_`, a group or kind that itself contains `_` cannot be expressed in the split form. `convertToOverrideKey` rejects anything that does not split into exactly one or two parts.

## Writing a Lua health check

A health script is a Lua chunk. The resource is in the global `obj`, a Lua table built from the live object's JSON. The script returns a table:

| Field | Required | Values |
|---|---|---|
| `status` | yes | `Healthy`, `Progressing`, `Degraded`, `Suspended`, and also `Missing` or `Unknown` (accepted by `isValidHealthStatusCode`) |
| `message` | no | Free text shown in the UI and in `Caused by` summaries |
| `deletionMessage` | no | When set and the resource is terminating, used instead of `message`, and the returned status replaces the default `Progressing` |

What `ExecuteHealthLua` does with the result:

| Script returns | Outcome |
|---|---|
| A table with a valid `status` | That status and message |
| A table with an unknown `status` (for example `"UnHealthy"`) | `Unknown`, message `Lua returned an invalid health status` |
| An empty table | An empty health status, which never makes the app worse |
| `nil` (or nothing) | No opinion: fall back to the Go check |
| Anything else (a number, a string) | Error `expect table output from Lua script, not …` → resource `Unknown`, app condition `ComparisonError` |
| A runtime error or a run longer than 1 second | Same: `Unknown` plus `ComparisonError` "error setting app health: failed to get resource health for …" |

### The sandbox

`runLuaWithResourceActionParameters` creates a fresh `gopher-lua` state per run, with a 1-second context timeout:

- **Default (`useOpenLibs` false, all scripts from `argocd-cm`):** the standard libraries are skipped. The script gets the base functions (`pairs`, `ipairs`, `tostring`, `tonumber`, `type` and so on), the `table` library, `package` (for `require`), and a restricted `os` module with only `time` and `date`, loaded with `local os = require("os")`. There is no `string`, `math` or `io`. A call such as `string.find(...)` fails with `attempt to index a non-table object(nil) with key 'find'` (the expected error in `util/lua/lua_test.go`, `TestGetResourceHealth`).
- **`useOpenLibs` true, and every built-in script:** the full `gopher-lua` standard library is opened, including `string`, `math`, `io` and `os`.

> [!danger] `useOpenLibs` runs with the controller's privileges
> With `useOpenLibs`, a health script runs inside the application controller with the standard library available, which includes file and operating-system functions. The docs call disabling it "a security measure". Only people who can edit `argocd-cm` can enable it, and they already control Argo CD, but review such scripts like code that runs in the controller, because that is what they are. Prefer writing checks that need only the base functions and `table`.

Compiled scripts are cached process-wide by their source text (`compiledScripts`, an LRU of 1024 entries), so an edited script simply becomes a new cache entry.

### Guidelines that prevent wrong answers

From `docs/operator-manual/health.md` and the built-in scripts:

- **Check `observedGeneration` first.** If the controller has not yet observed the latest `metadata.generation`, the conditions describe the old spec, and a check that trusts them reports `Healthy` immediately after a change. That makes a sync wave move on too early. `resource_customizations/argoproj.io/Rollout/health.lua` is the reference example.
- **Default to `Progressing`, not `Healthy`.** A resource whose controller has not written status yet is not healthy.
- **Guard every nested field.** `obj.status` may be nil on a new object, and indexing nil is a runtime error, which turns into `Unknown`.
- **Say in a comment if the CRD follows kstatus** (the Kubernetes `cli-utils` convention for standard status conditions), as the docs request.
- **Keep scripts small and per kind.** The docs warn against massive scripts that try to handle many resources.

## Health outside the status field

Health is computed in three more places, all calling the same `health.GetResourceHealth` with the same overrides:

| Where | Code | What health decides |
|---|---|---|
| Resource tree (UI, all resources including Pods and ReplicaSets) | `controller/cache/cache.go`, populate-resource-info handler | The health badge on every node, cached in the cluster cache ([[06 - The Cluster Cache]]) |
| Sync waves, non-hook resources | `gitops-engine/pkg/sync/sync_context.go` | In a multi-step sync, `Healthy` → task succeeded, `Degraded` → task failed. Any other status keeps the task running, so the next wave waits. No health check → succeeded immediately |
| Hooks | `sync_context.go`, `getOperationPhase`, and `controller/hook.go` | `Healthy` → hook succeeded. `Progressing` or `Suspended` → running. `Degraded` or `Unknown` → failed |

> [!warning] `ignore-healthcheck` does not affect sync waves
> `argocd.argoproj.io/ignore-healthcheck` is read only in `setApplicationHealth`. The sync engine does not consult it. A resource that never becomes `Healthy` still holds up the waves after it, even if it is excluded from the application's health. To stop waiting on it, fix its health check (for example with a Lua override that returns `Healthy`), or move it to the last wave.

Two more details from the controller:

- **Where per-resource health is stored.** By default (`controller.resource.health.persist`, flag `--persist-resource-health`, default `false`), resource health is not written into `status.resources[].health`. `status.resourceHealthSource` is set to `appTree` and the API server fills the health in from the cached resource tree (`inferResourcesStatusHealth`). Setting it to `true` writes health inline, which makes the `Application` object larger and changes more often.
- **Events and `lastTransitionTime`.** `persistAppStatus` is the only place that sets `status.health.lastTransitionTime`, and it emits a Kubernetes event `Updated health status: <old> -> <new> (<message>)` with reason `ResourceUpdated`. When health is not persisted inline and the status did not change, the previous message is kept, so the message describes the last transition rather than the current moment.

## Example

Ravi's platform runs a database operator with the custom resource `databases.db.example.com`. Its status follows the usual pattern: `observedGeneration`, a `Ready` condition, and a `ProvisioningFailed` reason on failure. Without a health check, `Database` resources count for nothing, so an application whose database never provisions shows `Healthy`, and the wave that runs the schema migration starts before the database exists.

He adds a check that uses no standard library, a finalizer explanation for deletions, and restores Application health for the app-of-apps root:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  resource.customizations.health.db.example.com_Database: |
    -- Status follows kstatus-style conditions (Ready), with observedGeneration.
    local hs = { status = "Progressing", message = "Waiting for the database operator" }

    if obj.metadata.deletionTimestamp ~= nil then
      hs.deletionMessage = "Database is being deleted. The db.example.com/backup finalizer waits for the final backup."
      return hs
    end

    if obj.status == nil then
      return hs
    end

    if obj.status.observedGeneration == nil or obj.status.observedGeneration < obj.metadata.generation then
      hs.message = "Waiting for the operator to observe the latest spec"
      return hs
    end

    if obj.spec ~= nil and obj.spec.paused == true then
      hs.status = "Suspended"
      hs.message = "Database is paused"
      return hs
    end

    if obj.status.conditions ~= nil then
      for _, c in ipairs(obj.status.conditions) do
        if c.type == "Ready" and c.status == "True" then
          hs.status = "Healthy"
          hs.message = c.message
          return hs
        end
        if c.type == "Ready" and c.status == "False" and c.reason == "ProvisioningFailed" then
          hs.status = "Degraded"
          hs.message = c.message
          return hs
        end
      end
    end

    return hs
  resource.customizations.health.argoproj.io_Application: |
    hs = {}
    hs.status = "Progressing"
    hs.message = ""
    if obj.status ~= nil then
      if obj.status.health ~= nil then
        hs.status = obj.status.health.status
        if obj.status.health.message ~= nil then
          hs.message = obj.status.health.message
        end
      end
    end
    return hs
```

He tests the script offline against a captured object before rolling it out:

```bash
kubectl get database orders -n orders -o yaml > orders-db.yaml
argocd admin settings resource-overrides health ./orders-db.yaml --argocd-cm-path ./argocd-cm.yaml
```

The command prints `STATUS:` and `MESSAGE:`, or `Health script is not configured for …` when no script matches (`NewResourceHealthCommand` in `cmd/argocd/commands/admin/settings.go`).

> [!info] Built from
> `docs/operator-manual/health.md` (the custom health check guidance, "Terminating resources", and the "Argocd App" script, copied verbatim), `util/lua/lua.go`, `util/settings/settings.go` and `cmd/argocd/commands/admin/settings.go` at v3.6.3. The `Database` resource and its condition reasons are illustrative. The ConfigMap is not an Argo CD resource and was not schema-validated.

What changes:

- A `Database` whose operator has not caught up with a spec change is `Progressing`, so the migration hook in the next wave waits ([[06 - Sync Phases, Waves and Hooks]]).
- A failed provisioning makes the resource, and so the application, `Degraded`, with `Caused by db.example.com/Database:orders/orders` in the health message.
- Deleting a `Database` shows the finalizer explanation instead of the generic `Pending deletion; blocked by finalizers: …`.
- The root application of the app of apps now becomes `Progressing` or `Degraded` when a child Application is. Child Applications that are `Missing` or `Unknown` are still ignored by the aggregation.

## Under the hood

All paths are in `argo-cd` at v3.6.3, in execution order for one refresh.

1. **`controller/state.go`, `CompareAppState`.** After the diff, it calls `setApplicationHealth(managedResources, resourceSummaries, resourceOverrides, app, m.persistResourceHealth)`. An error becomes a `ComparisonError` condition `error setting app health: …`.
2. **`controller/health.go`, `setApplicationHealth`.** Applies the skip rules above, builds `lua.ResourceHealthOverrides(resourceOverrides)`, calls `health.GetResourceHealth` per live object, writes per-resource health into `status.resources` only if persisting is on, and folds statuses with `health.IsWorse`. It collects causes, applies the "no live resources → `Missing`" rule, sets `status.resourceHealthSource`, and wraps multiple errors into "see application-controller logs for N other errors".
3. **`gitops-engine/pkg/health/health.go`, `GetResourceHealth`.** Override first: an error becomes `Unknown` with the error message. A non-nil result goes through `pendingDeletionHealth`. Then `GetHealthCheckFunc` for the Go check, then the terminating-resource fallback.
4. **`util/lua/lua.go`, `ResourceHealthOverrides.GetResourceHealth` → `VM.GetHealthScript`.** Exact `argocd-cm` key (`GetConfigMapKey`: `group/Kind` or `Kind`), then `getWildcardHealthOverrideLua` (`argoglob.Match` over the overrides map), then `getPredefinedLuaScripts` from the embedded `resource_customizations` file system, then `getWildcardBuiltInHealthOverrideLua` (sorted directories containing `_`). Built-in scripts return `useOpenLibs = true`.
5. **`VM.ExecuteHealthLua` → `runLuaWithResourceActionParameters`.** New `LState` with `SkipOpenLibs: !UseOpenLibs`, opens base, table, package and the safe os loader, sets a 1-second context, sets globals `obj` and `actionParams`, loads the compiled chunk from the cache (`loadCompiledFunction`), and calls it with `PCall`. The result is JSON-encoded and decoded into `health.HealthStatus`, then validated with `isValidHealthStatusCode`.
6. **`util/settings/settings.go`, `GetResourceOverrides`.** Merges the `resource.customizations` YAML with split keys (`health`, `useOpenLibs`, `actions`, `ignoreDifferences`, `ignoreResourceUpdates`, `knownTypeFields`). Split key `all` maps to `*/*`.
7. **`controller/appcontroller.go`, `persistAppStatus`.** On a health change, sets `lastTransitionTime` and emits the `Updated health status` event. Otherwise it keeps the previous transition time, and the previous message when health is not inline.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| App `Healthy` although a custom resource is clearly failing | No health check for that kind, so it is not counted | Add a Lua check in `argocd-cm`, or contribute one upstream |
| App stuck `Progressing` after a sync | A resource never reaches `Healthy`: LoadBalancer Service or Ingress without an address, PVC `Pending`, HPA without metrics, `restartPolicy: Never` Pod run by an operator | Fix the resource, add `ignore-restart-policy` for such Pods, or override the check |
| Resource `Unknown`, app condition `ComparisonError` "error setting app health" | Lua runtime error (nil index, `string` used without `useOpenLibs`), timeout, or non-table return | Guard nil fields. Avoid the standard library or enable `useOpenLibs` deliberately. Test with `argocd admin settings resource-overrides health` |
| Resource `Unknown` with "Lua returned an invalid health status" | Script returned a status outside the six valid values | Return one of the six exact strings (case-sensitive) |
| App `Healthy` immediately after a change, next wave starts too early | Health check ignores `observedGeneration` | Check `status.observedGeneration` against `metadata.generation` first |
| App-of-apps root is `Healthy` while children are `Degraded` | No health check for `argoproj.io/Application` since 1.8 | Add the "Argocd App" Lua check from the docs |
| Sync waits forever on a resource marked `ignore-healthcheck` | The annotation only affects aggregation, not sync waves | Override its health check or move it to a later wave |
| A Deployment shows `Suspended` and later waves never start | `spec.paused: true` maps to `Suspended`, which the wave logic treats as still running | Unpause, or do not pause resources in non-final waves |
| A wildcard check sometimes applies and sometimes another one does | Several `argocd-cm` wildcard keys match the same kind | Make wildcards disjoint, or use exact keys |
| Built-in check stopped working after adding customizations | An `argocd-cm` exact or wildcard script now matches the kind first | Narrow the key, or return nil from your script to fall back to Go |
| Health message in the UI looks stale | Resource health not persisted inline: the app keeps the message from the last transition | Expected. Look at the resource tree for current details |

## Debugging

```bash
argocd app get checkout                       # HEALTH column per resource, app health and message
argocd app get checkout -o json | jq '.status.health'
kubectl -n argocd get events --field-selector involvedObject.name=checkout,reason=ResourceUpdated
kubectl -n argocd get application checkout -o jsonpath='{.status.conditions}'
argocd admin settings resource-overrides health ./resource.yaml --argocd-cm-path ./argocd-cm.yaml
```

| Signal | Where | Meaning |
|---|---|---|
| `Updated health status: Healthy -> Degraded (Caused by …)` | Kubernetes event, reason `ResourceUpdated` | Application health transition and its causes |
| `failed to get resource health for "<Kind>" with name "<name>" in namespace "<ns>": …` | Controller log (warning) and `ComparisonError` condition | Health check failed for that resource |
| `Lua returned an invalid health status` | Resource health message | Bad `status` value from a script |
| `attempt to index a non-table object(nil) with key '…'` | Resource health message | Nil field access, or a standard library used without `useOpenLibs` |
| `Pending deletion; blocked by finalizers: …` | Resource health message | Terminating resource held by finalizers |
| `argocd_app_info{health_status="Degraded"}` | Metrics on port 8082 | Alert on application health ([[03 - Argo CD Metrics and Alerting]]) |
| `status.health.lastTransitionTime` | Application | When the health last changed, for "degraded for more than N minutes" alerts |

## When to use which health mechanism

| Need | Use | Avoid |
|---|---|---|
| Health for a CRD with no built-in check | `resource.customizations.health.<group>_<kind>` in `argocd-cm` | Leaving it unchecked: it then never affects health or waves |
| One check for a whole API family | `resource.customizations` YAML with a wildcard key | Several overlapping wildcards |
| A built-in check is wrong for your controller version | `argocd-cm` override of that exact kind | Forking Argo CD |
| A resource should not affect app health at all | `argocd.argoproj.io/ignore-healthcheck: "true"` | Expecting it to unblock sync waves |
| Long-running Pod created with `restartPolicy: Never` | `argocd.argoproj.io/ignore-restart-policy: "true"` | `ignore-healthcheck`, which also hides real failures |
| Parent app should reflect children in app of apps | The "Argocd App" Lua check | Assuming it works by default |
| A check that helps people decide whether removing a finalizer is safe | `deletionMessage` in the Lua check | Generic `Pending deletion` messages |
| A check that needs string parsing | `useOpenLibs` for that one kind, reviewed like controller code | Enabling it on wildcard keys |

## Sources

- `argo-cd` `gitops-engine/pkg/health/health.go`, `HealthStatusCode`, `healthOrder`, `IsWorse`, `pendingDeletionHealth`, `GetResourceHealth`, `GetHealthCheckFunc`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/health/health_deployment.go`, `health_statefulset.go`, `health_daemonset.go`, `health_replicaset.go`, `health_pod.go`, `health_service.go`, `health_ingress.go`, `health_pvc.go`, `health_job.go`, `health_hpa.go`, `health_apiservice.go`, `health_argo.go`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/sync_context.go`, `getOperationPhase` and the running-task health update, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/sync_tasks.go`, `multiStep`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/common/types.go`, `AnnotationIgnoreRestartPolicy`, at v3.6.3
- `argo-cd` `controller/health.go`, `setApplicationHealth`, `formatHealthCauses`, at v3.6.3
- `argo-cd` `controller/state.go`, `CompareAppState`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `persistAppStatus`, at v3.6.3
- `argo-cd` `controller/cache/cache.go`, populate-resource-info handler, at v3.6.3
- `argo-cd` `util/lua/lua.go`, `ResourceHealthOverrides.GetResourceHealth`, `VM.GetHealthScript`, `ExecuteHealthLua`, `runLuaWithResourceActionParameters`, `loadCompiledFunction`, `getWildcardHealthOverrideLua`, `getWildcardBuiltInHealthOverrideLua`, `isValidHealthStatusCode`, at v3.6.3
- `argo-cd` `util/lua/oslib_safe.go` at v3.6.3
- `argo-cd` `util/lua/lua_test.go`, `TestGetResourceHealth`, `TestFailExternalLibCall`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `GetResourceOverrides`, `appendResourceOverridesFromSplitKeys`, `convertToOverrideKey`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `ResourceOverride`, `rawResourceOverride`, `ResourceHealthLocation`, at v3.6.3
- `argo-cd` `common/common.go`, `AnnotationIgnoreHealthCheck`, at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go` (`--persist-resource-health`) and `manifests/base/application-controller/argocd-application-controller-statefulset.yaml` (`controller.resource.health.persist`), at v3.6.3
- `argo-cd` `cmd/argocd/commands/admin/settings.go`, `NewResourceHealthCommand`, at v3.6.3
- `argo-cd` `resource_customizations/batch/CronJob/health.lua`, `resource_customizations/argoproj.io/Rollout/health.lua`, `resource_customizations/_.crossplane.io/_/health.lua`, at v3.6.3
- `argo-cd` `docs/operator-manual/health.md` at v3.6.3

## Key takeaways

- Six statuses, ordered Healthy, Suspended, Progressing, Missing, Degraded, Unknown. Application health is the worst counted resource health.
- Hooks, `ignore-healthcheck` resources, resources without a check, missing resources and some child-Application states are not counted. An app is `Missing` only when none of its resources exist.
- Go checks cover core workload kinds. Around three hundred Lua checks in `resource_customizations` cover CRDs. `argocd-cm` scripts override both.
- Lookup order: `argocd-cm` exact, `argocd-cm` wildcard, built-in exact, built-in wildcard, then Go. A script that returns nil defers to Go.
- Custom scripts run without the standard library unless `useOpenLibs` is set. They must finish within 1 second and return one of the six statuses.
- Good checks test `observedGeneration`, default to `Progressing` and guard nil fields.
- Health also drives sync waves and hooks, where `ignore-healthcheck` does not apply.
- At v3.6.3 the docs' CronJob and Job descriptions differ from the code. The code wins.

## Common misconceptions

- **"`Synced` means it works."** Sync status compares manifests. Health is a separate assessment.
- **"A missing resource makes the app `Missing`."** It makes the app `OutOfSync`. Health becomes `Missing` only if no resource exists at all.
- **"Every resource has a health."** ConfigMaps, Secrets and many CRDs have none, and they do not count.
- **"Child Applications roll up into the parent's health."** Not since Argo CD 1.8, unless you add the Lua check.
- **"`ignore-healthcheck` makes a sync stop waiting for a resource."** It only affects the application's aggregated health.
- **"A Lua health check can use `string.find`."** Only with `useOpenLibs`. Built-in scripts have it, custom scripts do not by default.
- **"A deployment's health reflects its pods."** Health is not inherited. The Deployment check reads the Deployment's own status.

## Self-check questions

1. Put the six health statuses in order and state which one an application gets if it has one `Suspended`, one `Missing` (live object absent) and one `Progressing` resource.
2. Why does a CR without a health check never block a sync wave, and why is that dangerous?
3. In what order does Argo CD look for a health script for `ec2.aws.crossplane.io/Instance`, and what happens if your `argocd-cm` script returns nil?
4. A custom script uses `string.match` and works in a colleague's unit test but fails in the cluster. Why, and what are the two fixes?
5. What does the controller do with a script that returns `{ status = "Ready" }`?
6. Why should a health check compare `status.observedGeneration` with `metadata.generation`?
7. A Deployment carries `ignore-healthcheck: "true"` and sits in wave 0 with a pod that never becomes ready. What happens to wave 1, and to the app health?

> [!success]- Answers
> 1. Healthy, Suspended, Progressing, Missing, Degraded, Unknown. The missing resource is not counted, so the worst counted status is `Progressing`.
> 2. With no check, `GetResourceHealth` returns nil, and the sync engine treats a resource without health as succeeded at once. If the CR actually takes minutes to provision, the next wave (for example a migration that needs the database) starts too early.
> 3. Exact key `ec2.aws.crossplane.io/Instance` in `argocd-cm`, then wildcard keys in the `resource.customizations` YAML, then `resource_customizations/ec2.aws.crossplane.io/Instance/health.lua`, then built-in wildcard directories such as `_.crossplane.io/_`, then the Go checks (none for this kind). If your script returns nil, the override returns nil and gitops-engine falls back to the Go check. There is none here, so the resource has no health. Built-in Lua scripts are not tried again once an `argocd-cm` script matched.
> 4. Unit tests (and built-in scripts) run with the standard library open. Custom `argocd-cm` scripts run without it unless `useOpenLibs` is set, so `string` is nil and indexing it errors. Rewrite the check without `string`, or set `resource.customizations.useOpenLibs.<group>_<kind>: "true"` after reviewing it.
> 5. `isValidHealthStatusCode` rejects `Ready`, so the resource gets `Unknown` with the message `Lua returned an invalid health status`, which makes the application `Unknown` too, since `Unknown` is the worst status.
> 6. Until the resource's controller has processed the latest spec, its status describes the previous generation. A check that trusts it reports the old health, typically `Healthy`, right after a change, which misleads both the UI and the sync waves.
> 7. Wave 1 waits: the sync engine still sees the Deployment as `Progressing`, because `ignore-healthcheck` is not consulted there. The app's aggregated health ignores the Deployment, so it may look `Healthy` while the sync is stuck. The operation message shows what it is waiting for.

## Exercises

1. Read `resource_customizations/argoproj.io/Rollout/health.lua` and list every state it can return. For each, say which Rollout status fields it reads, and why it checks `observedGeneration` before anything else.
2. Write a Lua health check for a CRD of your choice that uses only base functions and `table`. Capture a real object with `kubectl get -o yaml` and test it with `argocd admin settings resource-overrides health` and a local `argocd-cm.yaml`.
3. Predict the application health and the sync behaviour for an application containing: a Deployment with `spec.paused: true` in wave 0, a Job in wave 1, and a ConfigMap in wave 2. Then predict it again with `ignore-healthcheck` on the Deployment.
4. Compare the docs' CronJob section with `resource_customizations/batch/CronJob/health.lua`. Write a short note for your team on what a `Healthy` CronJob does and does not tell them.
5. Design the health checks and alerting for an app-of-apps fleet where the root must turn `Degraded` if any child is `Degraded` for more than ten minutes.

## What changed in your mental model?

Before: Argo CD knows whether my application works, and health rolls up from pods to the application. After: health is a per-resource opinion computed by a Go function or a Lua script chosen in a fixed order. Many resources have no opinion at all, opinions are not inherited from children, and the application takes the worst opinion among the resources that count. The same opinions gate sync waves and hooks, which is why a wrong or missing health check is a sync-ordering bug, not just a cosmetic one.

## Can you explain this to a teammate?

A teammate says, "Argo CD shows our app as Healthy, but the database operator failed to create the database." In two minutes, explain why a custom resource without a health check counts for nothing, where to add a check, the lookup order that decides which check runs, and why the check must compare `observedGeneration` before trusting the `Ready` condition.

## Red-team this design

> To silence noisy alerts, the platform team adds `resource.customizations` with a single wildcard entry `"*/*"` whose `health.lua` returns `Healthy` for everything that has a `status` field and nil otherwise, and enables `health.lua.useOpenLibs` "in case scripts need it". Teams are told to put `ignore-healthcheck: "true"` on anything that blocks a sync. App-of-apps roots are used to monitor fleet health. Custom scripts are pasted into `argocd-cm` by any team member with access to the `argocd` namespace.

What can go wrong?

> [!success]- Discussion
> - **`*/*` wildcard:** it matches every kind before built-in Lua scripts and before the Go checks, so failing Deployments, crash-looping Pods and failed Jobs are all reported `Healthy`. Sync waves stop waiting for anything with a status, so migrations run before databases exist, and hooks are marked done while still running. Real outages become invisible.
> - **`useOpenLibs` on a wildcard:** every resource's health is computed by a script with the full standard library inside the controller. A later edit to that script can read files or call operating-system functions with the controller's identity.
> - **`ignore-healthcheck` to unblock syncs:** it does not unblock sync waves, so it fixes nothing there, while hiding the resource from application health.
> - **App-of-apps for fleet health:** without the "Argocd App" check, child Applications do not affect the root at all, and with it, `Missing` or `Unknown` children are still ignored. The root is the wrong signal. Use `argocd_app_info` per application.
> - **Who edits `argocd-cm`:** write access to `argocd-cm` is administrator access to Argo CD. Health scripts must go through review, ideally from Git ([[01 - Declarative Setup and Self-Management]]).

## Common interview and system-design question

*"How does Argo CD decide that an application is healthy, and how would you make it understand a custom resource?"* A strong answer describes per-resource health from Go checks or Lua scripts, the six statuses and worst-wins aggregation, the resources that do not count (hooks, unchecked kinds, missing resources, annotated ones), and that health is not inherited. It then describes adding a Lua check in `argocd-cm` (exact key or wildcard), the lookup order, the sandbox without the standard library, and the 1-second limit. Strong candidates mention checking `observedGeneration`, defaulting to `Progressing`, testing with `argocd admin settings resource-overrides health`, and that health also gates sync waves and hooks, so a missing check is an ordering bug.

## What to build next

Write and test a health check for one CRD your platform depends on, then look at the same resource kind's built-in actions in [[10 - Resource Actions]], which use the same Lua machinery to change resources rather than assess them.

**Next:** [[10 - Resource Actions]]
