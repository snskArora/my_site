#argocd #api-server #sync #rbac

# Resource actions

> [!abstract] What you will learn
> - What a resource action is: a Lua script, run by the API server, that changes one live object or creates new ones, outside of Git.
> - The built-in actions that ship with Argo CD v3.6.3 (restart, scale, pause, resume, Rollout promote and abort, CronJob create-job and many more) and where their scripts live.
> - How discovery scripts decide which actions the UI shows, and why a disabled or hidden action is not a security control.
> - The two output styles (return the modified object, or return a list of `create` and `patch` operations) and how parameters reach a script.
> - How to define custom actions in `argocd-cm`, merge them with built-ins, and grant them with the `action/<group>/<kind>/<name>` RBAC permission.
> - The exact code path: RBAC, Lua sandbox, project checks, dry-run creates, JSON merge patches and the status subresource split.
> - How actions interact with drift detection, self-heal and auto-prune, and how to debug a failing action.

## The problem

Asha's `checkout` Deployment in `prod` has a memory leak. The fix is in review, but right now she needs the pods restarted. In a pure GitOps world she would change something in Git, wait for a sync and change it back. That is slow, noisy in history, and a misuse of the desired state: "restart the pods" is an operation, not a state. Giving Asha `kubectl` access to `prod` instead defeats the point of having Argo CD as the single, audited door into the cluster.

Other day-two operations have the same shape: promote or abort an Argo Rollout, run a CronJob once now, suspend a Flux `HelmRelease`, refresh an `ExternalSecret`, scale a StatefulSet for an incident. Each is a small, well-understood change to one live object (or the creation of one new object), it should be available to people who must not hold cluster credentials, and it should be logged.

Resource actions are Argo CD's answer. An action is a named Lua script attached to a resource kind. The API server runs it against the live object and applies the result with Argo CD's own credentials, after checking the user's RBAC permission and the application's project. Lua is a small embeddable scripting language; Argo CD uses the pure-Go interpreter `gopher-lua`, the same one it uses for health checks ([[09 - Health Assessment and Lua Health Checks]]).

## Where actions sit in Argo CD

Actions are an API server feature. The application controller does not run them, the repo server does not see them, and Git is not touched. The only link back to the GitOps loop is that the controller later notices the changed live object, like any other change made in the cluster.

```mermaid
flowchart LR
    U["Asha in UI or CLI"] -->|"list actions (get permission)"| API["argocd-server"]
    U -->|"run action (action permission)"| API
    API -->|"discovery.lua and action.lua"| LUA["gopher-lua sandbox, 1 s timeout"]
    API -->|"GET, PATCH, CREATE with Argo CD credentials"| K8S["Destination cluster API"]
    K8S -.->|"watch event"| CTRL["application controller"]
    CTRL -.->|"diff against Git, maybe self-heal"| K8S
```

Three consequences follow from this placement and run through the rest of the chapter:

- An action is an imperative change. If it touches a field that Git also sets, the application drifts, and self-heal undoes it.
- The API server applies the change with the destination cluster's credentials (or the impersonated service account when sync impersonation is enabled, see below), not with the user's own Kubernetes identity. Argo CD's RBAC and the AppProject are the only gates.
- Actions are configuration owned by whoever can edit `argocd-cm`. Users can run them; only admins can define them.

## Built-in actions

Argo CD v3.6.3 embeds Lua scripts from the repository's `resource_customizations/` directory into its binary (`resource_customizations.Embedded`). The path encodes the target: `resource_customizations/<group>/<Kind>/actions/discovery.lua` lists the actions, and `resource_customizations/<group>/<Kind>/actions/<action>/action.lua` implements each one. The tag ships action folders for 39 kinds. The full list is generated into `docs/operator-manual/resource_actions_builtin.md`; the ones you meet most often:

| Kind | Actions | What the script does |
|---|---|---|
| `apps/Deployment` | `restart`, `pause`, `resume`, `scale` | `restart` sets the pod-template annotation `kubectl.kubernetes.io/restartedAt` to the current UTC time, like `kubectl rollout restart`. `pause`/`resume` set `spec.paused`. `scale` sets `spec.replicas` from the `replicas` parameter |
| `apps/StatefulSet` | `restart`, `scale` | Same annotation and replica logic |
| `apps/DaemonSet` | `restart` | Same annotation |
| `batch/CronJob` | `create-job`, `suspend`, `resume` | `create-job` builds a Job from `spec.jobTemplate`, named `<cronjob>-<yyMMddHHmm>`, annotated `cronjob.kubernetes.io/instantiate: manual`, with a controller `ownerReference` to the CronJob, like `kubectl create job --from=cronjob/...` |
| `batch/Job` | `suspend`, `resume`, `terminate` | `suspend`/`resume` change the Job spec. `terminate` appends a `FailureTarget` condition with reason `ManuallyTerminated` to `status.conditions` of an unfinished Job, so it goes through the status subresource |
| `argoproj.io/Rollout` | `restart`, `resume`, `abort`, `retry`, `pause`, `promote-full`, `skip-current-step` | `abort` sets `status.abort: true`, `retry` removes it, `promote-full` sets `status.promoteFull: true` on Rollouts v0.10 and later, `resume` clears `status.pauseConditions` and `spec.paused`, `restart` sets `spec.restartAt` |
| `argoproj.io/AnalysisRun` | `terminate` | Stops the analysis |
| `argoproj.io/Application` | `toggle-auto-sync` | Flips `spec.syncPolicy.automated.enabled`, useful on child Applications in an app of apps ([[02 - App of Apps and Cluster Bootstrapping]]) |
| `argoproj.io/CronWorkflow`, `argoproj.io/WorkflowTemplate` | `create-workflow` | Creates a Workflow from the template |
| Flux kinds (`HelmRelease`, `Kustomization`, `ImageRepository` and others) | `reconcile`, `suspend`, `resume` | `reconcile` sets the annotation `reconcile.fluxcd.io/requestedAt`; `suspend` and `resume` change the spec |
| `external-secrets.io/ExternalSecret`, `PushSecret` | `refresh`, `push` | `refresh` sets the annotation `force-sync` to the current time |
| KEDA, CloudNativePG, Strimzi, Numaflow, Capsule, MariaDB kinds | Various | See the generated list |

> [!info] Status-changing actions
> Several Rollout actions change `status`, not `spec`. `status` is normally written only by the owning controller through the status subresource (a separate API endpoint, `/status`, that accepts changes to `status` only). The API server handles this by splitting the patch, as described in [Under the hood](#under-the-hood). It means that running `abort` needs patch permission on `rollouts/status`, which matters when impersonation is on.

## Discovery: which actions a resource offers

When you open a resource in the UI (or run `argocd app actions list`), the API server calls `ListResourceActions`. It needs only the `get` permission on the application. It reads the live object and runs every discovery script for its kind. A discovery script receives the live object in the global `obj` and returns a Lua table keyed by action name. Each value may set:

| Key | Type | Effect |
|---|---|---|
| `disabled` | boolean | Greys the action out in the UI. Missing means enabled (`isActionDisabled`) |
| `iconClass` | string | A FontAwesome class such as `fa fa-fw fa-redo` |
| `displayName` | string | The label shown instead of the key |
| `params` | list of `{name = "..."}` | The UI asks the user for these values before running |

The built-in Deployment script shows all four: `restart` always, `pause` disabled when `spec.paused` is true, `resume` disabled otherwise, and `scale` with one parameter called `replicas`.

> [!danger] "Disabled" and "hidden" are UI concepts only
> `RunResourceActionV2` never runs the discovery script. It looks up the action script by name and runs it. A user with the `action` permission can call the API (or `curl` the REST endpoint) and run an action that discovery marked `disabled`. In the same way, overriding a kind's actions without `mergeBuiltinActions` hides the built-ins from discovery, but `GetResourceAction` in `util/lua/lua.go` falls back to the embedded built-in script when the name is not among your custom definitions, so the hidden built-in still runs when called by name. Control who may run what with RBAC, never with discovery.

## Running an action

Running an action calls `RunResourceActionV2` (REST: `POST /api/v1/applications/{name}/resource/actions/v2`). The older `RunResourceAction` (`POST .../resource/actions`) is deprecated since v3.1 (`docs/operator-manual/upgrading/3.0-3.1.md`), logs a warning on every call, and cannot pass parameters; it simply forwards to V2.

```mermaid
sequenceDiagram
    participant User as Asha
    participant API as argocd-server
    participant Lua as gopher-lua
    participant K as Destination cluster
    User->>API: RunResourceActionV2(app, group, kind, name, action, params)
    API->>API: RBAC applications, action/group/kind/action, project/app
    API->>API: Find resource in cached app tree (managed, child or orphaned)
    API->>K: GET live object
    API->>Lua: action.lua with obj and actionParams
    Lua-->>API: modified obj, or list of create and patch operations
    API->>API: AppProject check for every returned object
    API->>K: dry-run CREATE for each create operation
    API->>K: merge PATCH (status subresource first if status changed) or CREATE
    API->>API: Kubernetes event ResourceActionRan on the Application
    API-->>User: OK
```

### Two output styles

An action script returns one of two shapes (`ExecuteResourceAction` in `util/lua/lua.go` tells them apart by whether the encoded JSON is an array):

1. **The modified object.** The original style: change `obj` and `return obj`. Argo CD wraps it as a single `patch` operation.
2. **A list of impacted resources.** Each element is a table with `operation` (`"create"` or `"patch"`, nothing else; `K8SOperation.UnmarshalJSON` rejects other values with "unsupported operation") and `resource` (the full object). The docs call this style an alpha feature introduced in 2.8 (`docs/operator-manual/resource_actions.md`). It is not listed in `docs/operator-manual/feature-maturity.md` at v3.6.3, so treat it as Alpha in the sense of the docs page: usable, with no compatibility promise.

`patch` is only meaningful for the source resource: the patch is computed as the difference between the live source object and the returned object, so returning some other object with `patch` produces a nonsense patch against the wrong target. The built-in `batch/CronJob/create-job` and the `create-workflow` actions use the list style with one `create` element.

> [!warning] Creating resources is a deliberate step away from GitOps
> The docs say it plainly: creating resources via the UI "is an intentional, strategic departure from GitOps principles". A created object that carries the application's tracking label becomes part of the application but is not in Git, so it shows up as extra (and is deleted by auto-prune unless annotated `argocd.argoproj.io/sync-options: Prune=false`). Without the tracking label or an `ownerReference` to a tracked object, the application does not see it at all. Use creation for genuinely ephemeral objects like one-off Jobs, and give them an owner reference so they show up under their parent. Tracking is explained in [[04 - Resource Tracking]].

### Parameters

Parameters arrive in the global table `actionParams`, keyed by name. The API carries them as `ResourceActionParameters{name, value}` with both fields typed `string` (`server/application/application.proto`), so the script always receives strings and must convert and validate them. The built-in `scale` action does `tonumber(actionParams["replicas"])` and raises `error("invalid number: ...")` if that fails. The type `ResourceActionParam` has only a `name` field at v3.6.3: there are no declared types, defaults or validation rules, whatever the code comment above the struct suggests.

Parameters can only be sent through the UI or the REST/gRPC API. `argocd app actions run` builds the V2 request without them (the source has `// TODO: add support for parameters`), so parameterised actions such as `scale` fail from the CLI.

### The Lua environment

The API server builds a fresh Lua state for every discovery or action run (`runLuaWithResourceActionParameters`):

- The state is created with `SkipOpenLibs` because the API server never sets `UseOpenLibs` for actions. It then opens only the package, base and table libraries, plus a reduced `os` library that exposes just `os.time` and `os.date` (`util/lua/oslib_safe.go`, "we do not expose the entirety of lua OS library ... such as ones which can exit, read files"). The `string` and `math` libraries are not loaded, so `string.format` or `math.floor` raise errors in an action. (Health scripts are different: built-in health scripts always get the standard libraries, and custom ones can opt in with `useOpenLibs`; see [[09 - Health Assessment and Lua Health Checks]].)
- A context with a 1-second timeout bounds each run.
- Globals: `obj` (the live object, converted from JSON), `actionParams`.
- Compiled scripts are cached by their source text in a process-wide LRU cache of 1,024 entries, so editing a script in `argocd-cm` simply produces a new cache key.

One Lua quirk matters for actions: an empty Lua table encodes as a JSON array `[]`. For `patch` results, `cleanReturnedObj` walks the returned object next to the original and turns `[]` back into `{}` wherever the original had a map, so an untouched empty `metadata.annotations: {}` does not become `[]`. A newly created map you leave empty has no original to compare with; the built-in `create-job` script deliberately drops empty tables when it copies the job template for this reason.

## Custom actions

Admins define actions in `argocd-cm` under `resource.customizations.actions.<group>_<Kind>` (for core kinds without a group, just the kind, for example `resource.customizations.actions.ConfigMap`). The value is YAML with three keys, the type `ResourceActions` in `pkg/apis/application/v1alpha1/types.go`:

| Key | Meaning |
|---|---|
| `discovery.lua` | One discovery script for the kind |
| `definitions` | A list of `{name, action.lua}` |
| `mergeBuiltinActions` | `false` by default: your discovery script replaces the built-in one. `true`: both run, and your entries win on a name clash because your script runs first and the first definition of a key is kept (added in 2.13) |

The older single-key form, `resource.customizations` holding a map of `group/Kind` to overrides with an `actions` field, still works; the split keys are merged into it by `appendResourceOverridesFromSplitKeys` in `util/settings/settings.go`.

Every action you add needs a matching RBAC grant. The policy action is `action/<group>/<kind>/<action-name>`, on the `applications` resource, with the usual `<project>/<application>` object. For kinds without a group, the group segment is empty: `action//Pod/<name>`. The built-in `role:admin` has `action/*`; `role:readonly` has no action permission (`assets/builtin-policy.csv`). Policy syntax is covered in [[02 - The RBAC Model and Policy Language]].

## Guard rails the API server applies

| Check | Where | What it stops |
|---|---|---|
| RBAC `action/<group>/<kind>/<action>` on `<project>/<app>` | `getUnstructuredLiveResourceOrApp` | Users without the grant |
| The resource must be a node of the application's resource tree, with a UID | `getAppLiveResource`, `ApplicationTree.FindNode` | Running actions on arbitrary cluster objects. Note that the tree includes child resources (Pods, ReplicaSets) and, when orphaned-resource monitoring is on, orphaned resources ([[11 - Orphaned Resources, Finalizers and Application Deletion]]) |
| Every returned object must be permitted by the AppProject (kind allow and deny lists, destination) | `verifyResourcePermitted`, `AppProject.IsResourcePermitted` | Creating a `ClusterRole` or writing to a namespace the project cannot target. The error reads "application is not permitted to manage group/kind/name in namespace" |
| All `create` operations are dry-run first (`DryRun: ["All"]`) | `RunResourceActionV2` | Half-applied multi-object actions caused by an invalid object. The real calls are still not transactional |
| Impersonation | `getApplicationClusterConfig` | When sync impersonation is enabled, actions run as the project's destination service account (since v3.5, `docs/operator-manual/upgrading/3.4-3.5.md`), so Kubernetes RBAC applies as well |
| Audit | `logAppEvent`, `logResourceEvent` | A Kubernetes event with reason `ResourceActionRan` and a message such as `asha ran action restart on resource apps/Deployment/checkout` |

Impersonation is Beta at v3.6.3 (`docs/operator-manual/feature-maturity.md`, "Service Account Impersonation"); see [[06 - Sync Impersonation and Multi-Tenant Designs]].

## Actions and the GitOps loop

After an action, the controller sees a changed object through its watch and refreshes the application. What happens next depends on whether Git sets the field the action changed:

- **Git sets the field** (for example `spec.replicas`, or `spec.paused` if your manifest contains it). The application becomes `OutOfSync`. With automated sync and `selfHeal: true`, the controller reverts the change ([[07 - Automated Sync, Self-Heal and Prune]]). The `scale` docs warn about exactly this: with an HPA or auto-sync, "changing the replica count in scale actions would be overwritten" (`docs/user-guide/scale_application_resources.md`).
- **Git does not set the field** (the `restartedAt` annotation, `status.abort` on a Rollout). With the default client-side, three-way diff, a field present only in the live object and absent from both Git and the last-applied configuration is not drift, so the application stays `Synced` ([[02 - How Diffing Works]]). With server-side diff the outcome depends on field ownership; check the diff before relying on it.

> [!tip] Pause before you scale
> To scale `checkout` during an incident in an app with self-heal, first run the `toggle-auto-sync` action on the child Application (or disable auto-sync), then `scale`, and record the change in Git afterwards. Otherwise self-heal will restore the Git replica count within seconds.

## Example

Ravi wants Asha's team to put `checkout` into maintenance mode from the UI. The app reads the annotation `example.com/maintenance-message` through the downward API and shows it on every page. He adds two custom actions on Deployments, keeps the built-in ones, and grants them to Asha's group in the `shop` project.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  resource.customizations.actions.apps_Deployment: |
    mergeBuiltinActions: true
    discovery.lua: |
      local actions = {}
      local inMaintenance = false
      if obj.spec.template.metadata ~= nil
        and obj.spec.template.metadata.annotations ~= nil
        and obj.spec.template.metadata.annotations["example.com/maintenance-message"] ~= nil then
        inMaintenance = true
      end
      actions["maintenance-on"] = {
        ["displayName"] = "Enter maintenance",
        ["iconClass"] = "fa fa-fw fa-wrench",
        ["disabled"] = inMaintenance,
        ["params"] = { { ["name"] = "message" } }
      }
      actions["maintenance-off"] = {
        ["displayName"] = "Leave maintenance",
        ["disabled"] = not inMaintenance
      }
      return actions
    definitions:
    - name: maintenance-on
      action.lua: |
        local msg = actionParams["message"]
        if msg == nil or msg == "" then
          error("parameter 'message' is required", 0)
        end
        if obj.spec.template.metadata == nil then
          obj.spec.template.metadata = {}
        end
        if obj.spec.template.metadata.annotations == nil then
          obj.spec.template.metadata.annotations = {}
        end
        obj.spec.template.metadata.annotations["example.com/maintenance-message"] = msg
        return obj
    - name: maintenance-off
      action.lua: |
        if obj.spec.template.metadata ~= nil and obj.spec.template.metadata.annotations ~= nil then
          obj.spec.template.metadata.annotations["example.com/maintenance-message"] = nil
        end
        return obj
```

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  policy.csv: |
    p, role:shop-operator, applications, get, shop/*, allow
    p, role:shop-operator, applications, action/apps/Deployment/restart, shop/*, allow
    p, role:shop-operator, applications, action/apps/Deployment/maintenance-*, shop/*, allow
    g, example.com:shop-team, role:shop-operator
```

What happens when Asha runs "Enter maintenance" with the message "Back at 14:00":

1. The UI calls `GET .../resource/actions`, gets the merged list (Ravi's two actions plus the built-in `restart`, `pause`, `resume`, `scale`), and shows a parameter dialog for `maintenance-on`.
2. It calls `POST .../resource/actions/v2` with `resourceActionParameters: [{name: message, value: "Back at 14:00"}]`. RBAC matches `action/apps/Deployment/maintenance-*`.
3. The script adds the pod-template annotation. The API server computes a JSON merge patch (RFC 7386, a patch format where the patch document mirrors the object and `null` deletes a key) containing just that annotation and sends it. Setting the Lua value to `nil` in `maintenance-off` removes the key from the returned object, so the merge patch carries `null` and Kubernetes deletes the annotation.
4. Because the pod template changed, the Deployment rolls out new pods with the message. Git does not set this annotation, so with the default diff the app stays `Synced`.
5. The Application gets an event: `asha ran action maintenance-on on resource apps/Deployment/checkout`.

Asha cannot run `scale` or `pause`: the built-ins are visible in the merged discovery list, but RBAC denies them.

> [!info] Built from `docs/operator-manual/resource_actions.md`, `docs/operator-manual/rbac.md` ("The `action` action"), `resource_customizations/apps/Deployment/actions/` and `server/application/application.go` at v3.6.3. The ConfigMaps and Lua scripts are illustrative and were not executed.

## Under the hood

In the order the code runs for `argocd app actions run` or the UI's action menu:

1. **`server/application/application.go`, `ListResourceActions`.** Calls `getUnstructuredLiveResourceOrApp` with `rbac.ActionGet`, loads overrides with `settingsMgr.GetResourceOverrides()`, then `getAvailableActions`, which asks `lua.VM.GetResourceActionDiscovery` for the scripts and `ExecuteResourceActionDiscovery` for the merged list.
2. **`util/lua/lua.go`, `GetResourceActionDiscovery`.** Looks up the override key from `GetConfigMapKey` (`<group>/<Kind>`, or `<Kind>` for the core group). If an override with actions exists and `MergeBuiltinActions` is false, it returns only the custom script. Otherwise it appends the embedded `<key>/actions/discovery.lua` if present.
3. **`ExecuteResourceActionDiscovery`.** Runs each script, skips a script that returns an empty table (JSON `[]`), and keeps the first definition of each action name, so custom scripts (listed first) win.
4. **`RunResourceActionV2`.** Builds the RBAC action string `fmt.Sprintf("%s/%s/%s/%s", rbac.ActionAction, group, kind, action)` and calls `getUnstructuredLiveResourceOrApp`. If the target is the Application itself (kind `Application`, group `argoproj.io`, resource name equal to the app name), it enforces on the app object directly. Otherwise `getAppLiveResource` enforces RBAC, loads the cached resource tree, requires `FindNode` to return a node with a UID ("... not found as part of application ..."), builds the cluster REST config with `getApplicationClusterConfig` (which applies impersonation when enabled), and fetches the live object with `kubectl.GetResource`, a fresh read rather than the controller's cache.
5. **`GetResourceAction`.** Returns the custom definition with that name if there is one, else the embedded `<key>/actions/<name>/action.lua`.
6. **`ExecuteResourceAction`.** Runs the script with `actionParams`, encodes the returned table to JSON, and branches on `[`...`]` (list of `ImpactedResource`, `util/lua/impacted_resource.go`) versus an object (wrapped as one `PatchOperation`). Patch results go through `cleanReturnedObj` to repair empty-map-to-array conversions.
7. **Project checks and dry runs.** For each impacted resource, `verifyResourcePermitted` calls `proj.IsResourcePermitted` with the destination cluster. Each `create` is first sent with `metav1.CreateOptions{DryRun: []string{"All"}}`.
8. **Apply.** For `patch`, `patchResource` computes `jsonpatch.CreateMergePatch(liveObjBytes, newObjBytes)` and returns early if it is `{}`. `splitStatusPatch` separates a `status` part; if present, the whole patch is first sent to the `status` subresource. A `NotFound` there means the kind has no status subresource, so the whole patch is then sent normally; success means the remaining non-status part is sent as a second, normal patch. For `create`, `createResource` calls `kubectl.CreateResource`. Both use `types.MergePatchType` or a plain create; there is no resourceVersion precondition, so a concurrent change between the read and the patch is not detected.
9. **Audit.** `logAppEvent` and, for non-app targets, `logResourceEvent` emit `ResourceActionRan` events (`util/argo/audit_logger.go`).

The CLI side is `cmd/argocd/commands/app_actions.go`: `list` reads the managed resources and calls `ListResourceActions` for each match; `run` filters managed resources by `--kind` (required), `--group`, `--namespace` and `--resource-name`, refuses ambiguous groups, needs `--all` to act on several matches, and falls back to the deprecated RPC only when the server answers `Unimplemented`. Because it filters `ManagedResources`, the CLI cannot target child resources; its help text says so ("Actions may only be run on resources that are represented in git and cannot be run on child resources"). The UI and the API can.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `permission denied` when running an action that is visible in the UI | Listing needs `get`, running needs `action/<group>/<kind>/<name>` | Add the action grant; remember the empty group for core kinds (`action//Pod/...`) |
| A built-in action disappeared after adding a custom one | Custom discovery replaces built-ins unless `mergeBuiltinActions: true` | Set `mergeBuiltinActions: true` |
| "error executing Lua resource action: ... attempt to index a non-table object(nil)" style errors | The script dereferences a field that the live object lacks (`obj.spec.template.metadata` is often missing) | Guard every nested access with `~= nil` checks, as the built-ins do |
| Error calling `string.format`, `math.floor` or `os.getenv` | The action sandbox loads only base, table, package and `os.time`/`os.date` | Rewrite with base functions such as `tostring` and `tonumber` |
| `scale` from the CLI fails with an error about an invalid number or a nil value | The CLI does not send parameters | Use the UI or the REST API with `resourceActionParameters` |
| Scaled replicas snap back within seconds | Git sets `spec.replicas` and self-heal is on, or an HPA owns the field | Disable auto-sync first, or change Git; do not fight an HPA |
| "application is not permitted to manage ..." | A returned object's kind or namespace is not allowed by the AppProject | Allow it in the project, or change the action |
| A created resource vanishes on the next sync | It carries the tracking label, is not in Git, and auto-prune is on | Add `Prune=false`, or better, use an `ownerReference` to a tracked parent |
| A created resource does not appear in the app tree | No tracking label and no owner reference | Set an `ownerReference` to the source object |
| Status-changing Rollout action fails only with impersonation on | The impersonated service account lacks `patch` on `rollouts/status` | Grant it, per `docs/operator-manual/upgrading/3.4-3.5.md` |
| An empty map in a created object turns into `[]` and the API rejects it | Lua cannot tell empty arrays from empty maps, and `cleanReturnedObj` only repairs `patch` results | Do not emit empty tables in created objects |

## Debugging

- **What does Argo CD offer for this resource?** `argocd app actions list checkout --kind Deployment` prints `GROUP`, `KIND`, `NAME`, `ACTION` and `DISABLED` columns (`-o yaml` or `-o json` print the same five fields; parameters and display names are only visible through the API or UI). `--group`, `--namespace` and `--resource-name` narrow it.
- **Run one:** `argocd app actions run checkout restart --kind Deployment --resource-name checkout`.
- **Audit trail:** `kubectl -n argocd get events --field-selector involvedObject.name=checkout,reason=ResourceActionRan` shows who ran what; the message format is `<user> ran action <name> on resource <group>/<kind>/<name>`.
- **API server log:** a call to the deprecated RPC logs the warning "RunResourceAction was called. RunResourceAction is deprecated and will be removed in a future release. Use RunResourceActionV2 instead." with the user and application. Errors are returned to the caller wrapped as "error getting Lua resource action", "error executing Lua resource action", "error patching resource" or "error creating resource".
- **Test a script offline:** the action test harness (`util/lua/custom_actions_test.go`) reads each kind's `actions/action_test.yaml`, with `discoveryTests` and `actionTests` that compare outputs to files in `testdata/`. Reading that harness shows exactly how inputs and outputs are compared.
- **Is it RBAC or the project?** RBAC errors come before the script runs; project errors ("not permitted to manage") come after it.

## When to use resource actions

| Situation | Use | Instead of |
|---|---|---|
| Restart, pause, resume or promote a workload | A built-in action | Committing and reverting a dummy change in Git |
| Run a CronJob or WorkflowTemplate once now | `create-job` or `create-workflow` | Giving users `kubectl create` rights |
| Change a value that Git owns, permanently | A Git commit | An action, which self-heal will revert or which will drift silently |
| Temporary incident change to a Git-owned field | Disable auto-sync, run the action, follow up in Git | Running the action while self-heal is on |
| A recurring operator task on a custom resource | A custom action plus a narrow RBAC grant | A wiki page of `kubectl patch` commands |
| Anything that needs many objects created transactionally | A Job, Workflow or operator | A list-style action, which is not transactional |
| Restricting who may run an action | RBAC on `action/<group>/<kind>/<name>` | Marking it `disabled` or hiding it from discovery |

## Sources

- `argo-cd` `docs/operator-manual/resource_actions.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/resource_actions.md
- `argo-cd` `docs/operator-manual/resource_actions_builtin.md` at v3.6.3
- `argo-cd` `docs/operator-manual/rbac.md` at v3.6.3, section "The `action` action"
- `argo-cd` `docs/user-guide/scale_application_resources.md` at v3.6.3
- `argo-cd` `docs/operator-manual/upgrading/3.0-3.1.md` (V2 endpoint) and `3.4-3.5.md` (impersonation for API operations) at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `util/lua/lua.go` at v3.6.3: `runLuaWithResourceActionParameters`, `loadCompiledFunction`, `ExecuteResourceAction`, `cleanReturnedObj`, `ExecuteResourceActionDiscovery`, `GetResourceActionDiscovery`, `GetResourceAction`, `GetConfigMapKey`
- `argo-cd` `util/lua/impacted_resource.go` and `util/lua/oslib_safe.go` at v3.6.3
- `argo-cd` `server/application/application.go` at v3.6.3: `ListResourceActions`, `getUnstructuredLiveResourceOrApp`, `getAppLiveResource`, `getApplicationClusterConfig`, `RunResourceAction`, `RunResourceActionV2`, `patchResource`, `verifyResourcePermitted`, `createResource`, `splitStatusPatch`
- `argo-cd` `server/application/application.proto` at v3.6.3: `ResourceActionParameters`, HTTP routes
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` at v3.6.3: `ResourceActions`, `ResourceActionDefinition`, `ResourceAction`, `ResourceActionParam`, `ApplicationTree.FindNode`
- `argo-cd` `util/settings/settings.go` at v3.6.3: `GetResourceOverrides`, `appendResourceOverridesFromSplitKeys`
- `argo-cd` `util/argo/audit_logger.go` at v3.6.3: `EventReasonResourceActionRan`
- `argo-cd` `cmd/argocd/commands/app_actions.go` at v3.6.3
- `argo-cd` `assets/builtin-policy.csv` at v3.6.3
- `argo-cd` `resource_customizations/apps/Deployment/actions/`, `batch/CronJob/actions/`, `argoproj.io/Rollout/actions/`, `argoproj.io/Application/actions/` at v3.6.3
- RFC 7386, JSON Merge Patch: https://www.rfc-editor.org/rfc/rfc7386

## Key takeaways

- A resource action is a Lua script, run by `argocd-server`, that patches one live object or creates new ones. Git is not involved.
- Built-in actions live in `resource_customizations/<group>/<Kind>/actions/` and are embedded in the binary; custom ones go in `argocd-cm` under `resource.customizations.actions.<group>_<Kind>`.
- Discovery decides what the UI shows. It is not enforcement: disabled and hidden actions still run when called by name. RBAC `action/<group>/<kind>/<name>` is the control.
- Results are applied as JSON merge patches (status subresource first when `status` changes) or creates, after AppProject checks and dry-run creates, with Argo CD's credentials or the impersonated service account.
- The Lua sandbox has base, table, package and a two-function `os`, a 1-second timeout, and `obj` plus string-valued `actionParams` as globals.
- Changing a field that Git sets causes drift that self-heal reverts; changing a field Git does not set usually leaves the app `Synced`.
- The CLI cannot pass parameters or target child resources; the UI and API can.

## Common misconceptions

- **"If discovery marks an action disabled, nobody can run it."** The run path never calls discovery.
- **"Overriding a kind's actions removes the built-ins."** It removes them from the list; a call by name still finds the embedded script.
- **"Actions run with my Kubernetes permissions."** They run with Argo CD's cluster credentials, or the project's impersonated service account when impersonation is on. Your Argo CD RBAC is what is checked.
- **"An action is recorded in Git."** It is recorded only as a Kubernetes event on the Application and in the API server's behaviour; Git never sees it.
- **"Actions can run on any object in the cluster."** Only on nodes of the application's resource tree, and every created object must pass the AppProject.
- **"Multi-resource actions are atomic."** Creates are dry-run first to reduce partial failure, but the real calls are separate and not transactional.

## Self-check questions

1. Which two RBAC permissions are involved in seeing and running the built-in `restart` action on a Deployment, and what is the exact policy action string for running it?
2. You add `resource.customizations.actions.apps_Deployment` with one custom action and no `mergeBuiltinActions`. What does the UI show, and can a user still run `restart`?
3. A custom action calls `string.upper(actionParams["env"])` and fails. Why?
4. The Rollout `abort` action sets `status.abort`. Describe the exact sequence of API calls the server makes.
5. Asha scales `checkout` to 10 with the `scale` action. Five seconds later it is back at 3. Give two possible causes.
6. Why does a list-style action that creates a `ClusterRole` fail in a typical tenant project, and at which step?
7. Why does `argocd app actions run checkout scale --kind Deployment` fail?

> [!success]- Answers
> 1. `get` on `applications` for `<project>/<app>` to list actions (discovery runs under `ListResourceActions`), and `action/apps/Deployment/restart` on the same object to run it.
> 2. The UI shows only the custom action, because discovery returns only the custom script. A user with `action/apps/Deployment/restart` can still run `restart` through the API: `GetResourceAction` falls back to the embedded script when the name is not among the custom definitions.
> 3. Action scripts run with `SkipOpenLibs`; only the base, table and package libraries and a reduced `os` are opened, so `string` is nil. Use base functions or restructure the logic.
> 4. GET the live Rollout; run the script; compute a JSON merge patch between live and returned object (`{"status":{"abort":true}}`); `splitStatusPatch` finds a status part, so the server PATCHes the `status` subresource with the whole patch. Rollouts have a status subresource, so it succeeds and the remaining non-status part (empty here) is not sent. If the subresource returned NotFound, the full patch would go to the main resource.
> 5. Git sets `spec.replicas: 3` and the app has automated sync with self-heal, so the controller reverted the drift; or an HPA owns the replica count and scaled it back. The scale docs warn about both.
> 6. `verifyResourcePermitted` checks every returned object against the AppProject's cluster resource allow list and destinations before anything is sent; tenant projects usually do not allow cluster-scoped kinds, so it fails with "application is not permitted to manage rbac.authorization.k8s.io/ClusterRole/...".
> 7. The CLI does not send `resourceActionParameters`, so `actionParams["replicas"]` is nil and the script's `tonumber` check fails. Use the UI or the REST API.

## Exercises

1. Read `resource_customizations/argoproj.io/Rollout/actions/discovery.lua` and predict the enabled and disabled flags for a canary Rollout paused at step 2 of 4 with no abort. Then check your prediction against `action_test.yaml` in the same folder.
2. Read `cleanReturnedObj` in `util/lua/lua.go`. Construct a case where an action returns an object with an empty table that the function does not repair, and say what the API server would send.
3. Design the RBAC for three groups: on-call engineers who may restart and scale anything in `shop`, developers who may only run `create-job` on CronJobs, and auditors who may see but run nothing. Write the `policy.csv` lines.
4. Write (on paper) a custom action for a `ConfigMap` that creates a timestamped backup copy of itself, using the list output style. Decide whether it should carry the tracking label, an owner reference or neither, and justify the choice against prune behaviour.
5. Trace what happens, step by step in `RunResourceActionV2`, if a list-style action returns one valid `create` and one `create` for a kind the project forbids. Which objects end up in the cluster?

## What changed in your mental model?

Before: actions are UI buttons that do something to a resource. After: an action is an admin-authored Lua program that the API server runs with cluster credentials on a user's behalf, gated only by Argo CD RBAC, the application's resource tree and the AppProject. The UI's list of actions is advisory. The change lands in the cluster, not in Git, so the controller treats it as drift exactly when Git owns the field.

## Can you explain this to a teammate?

A teammate wants to hide the built-in `scale` action from developers by overriding Deployment actions without merging. In two minutes, explain why that does not stop anyone, what the correct control is, and how `scale` interacts with self-heal.

## Red-team this design

> To let developers "fix things in prod" without kubectl, Ravi adds a custom action on `ConfigMap` called `patch-anything` that takes a parameter `json`, decodes it in Lua and merges it into the object. He grants `action/*` on `*/*` to all developers, reasoning that each action only touches one object. He also adds a list-style action on `Namespace` that creates a `RoleBinding` for the caller, to speed up onboarding. Impersonation is off, and the in-cluster destination is allowed in the developers' project with `clusterResourceWhitelist: [{group: "*", kind: "*"}]`.

What can go wrong?

> [!success]- Discussion
> - **`action/*` on `*/*`** grants every built-in and custom action on every application, including `toggle-auto-sync` on Applications, Rollout `promote-full` and `abort`, and CronJob `create-job`. Grant per kind and per project.
> - **`patch-anything`** turns a scoped operation into a generic write primitive; and since the patch is a merge patch computed from whatever the script returns, the "one object" limit only protects which object, not which fields. There is no JSON decoder in the sandbox, so the script would have to hand-parse untrusted input in Lua, which is error-prone. Make actions narrow and parameter values validated.
> - **The `RoleBinding` creator** lets any developer create RBAC objects with Argo CD's in-cluster credentials, which are usually cluster-admin-like. Combined with a project allowing every cluster-scoped kind, this is privilege escalation by design.
> - **No impersonation** means Kubernetes RBAC never gets a say. With impersonation (Beta), the project's destination service account would bound what actions can do.
> - **Audit** exists only as `ResourceActionRan` events, which expire with the cluster's event TTL. Ship events or API server logs somewhere durable if actions are part of your change process.
> - **Better design:** a small set of narrow actions per kind, RBAC by role and project, a project that denies RBAC kinds and cluster-scoped resources for tenants, impersonation where available, and Git for anything that is meant to persist.

## Common interview and system-design question

*"How do you let developers perform day-two operations such as restarts and promotions in a GitOps platform without giving them cluster access?"* A strong answer separates state from operations: desired state goes through Git, while operations go through Argo CD resource actions (built-in `restart`, Rollout `promote-full` and `abort`, CronJob `create-job`), authorised per action with `action/<group>/<kind>/<name>` in Argo CD RBAC and bounded by AppProjects and, ideally, impersonation. Strong candidates point out that actions run with Argo CD's credentials, that discovery is not enforcement, that changes to Git-owned fields are reverted by self-heal, that creating resources from actions departs from GitOps and should be limited to ephemeral objects with owner references, and that the audit trail is Kubernetes events plus API logs.

## What to build next

Write down which built-in actions your teams actually need, per role, and turn that into RBAC lines. Then read [[11 - Orphaned Resources, Finalizers and Application Deletion]] to see what happens to objects that exist in the cluster but not in Git, including the ones actions create.

**Next:** [[11 - Orphaned Resources, Finalizers and Application Deletion]]
