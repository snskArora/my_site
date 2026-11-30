#argocd #app-controller #sync #diff

# Resource tracking

> [!abstract] What you will learn
> - How Argo CD decides which live objects in a cluster belong to which `Application`, and why that decision drives sync status, pruning and the resource tree.
> - The three tracking methods (`annotation`, the default since v3.0, `annotation+label` and `label`), the exact metadata each one writes and reads, and the format of the `argocd.argoproj.io/tracking-id` value.
> - Why the annotation method checks that a tracking ID refers to the object it sits on, and what that means for copied resources.
> - How the installation ID separates several Argo CD instances that manage one cluster, and why it only works with the annotation methods.
> - What happens when two applications claim the same object (`SharedResourceWarning`, `FailOnSharedResource`), and why CRDs are a special case.
> - How to migrate between methods without orphaning resources, traced through `util/argo/resource_tracking.go` and `controller/state.go` at v3.6.3.

## The problem

Argo CD compares what Git says with what the cluster has. "What Git says" is easy: the rendered manifests of one application. "What the cluster has" is harder. A cluster holds thousands of objects created by many people, controllers and tools, and Argo CD has to pick out the ones that belong to this application. Without that, it cannot answer two of its core questions: "is anything here that Git no longer contains?" (an extraneous object that should be pruned) and "which objects should the UI draw under this application?".

Matching live objects to Git manifests by name alone answers neither question: an object that was deleted from Git has no manifest left to match. So Argo CD stamps every object it applies with a marker naming the owning application, and later reads that marker back from the live object. The marker is the **resource tracking** metadata. Getting it wrong has real consequences. A marker copied onto an object Argo CD did not create can get that object pruned. A missing marker can leave an object behind forever. Two applications writing different markers onto one object fight over it on every sync.

This chapter covers how the marker is written, read and checked. How the diff itself is computed is in [[02 - How Diffing Works]]; what pruning does with an extraneous object is in [[07 - Automated Sync, Self-Heal and Prune]]; objects in a namespace that no application tracks are orphaned resources, covered in [[11 - Orphaned Resources, Finalizers and Application Deletion]].

## Where tracking is written and read

Tracking metadata is written into the desired manifests before they are compared or applied, so it reaches the cluster as part of an ordinary apply. It is read back from the live objects by the controller's cluster cache.

```mermaid
flowchart TB
    subgraph Write["Writing the marker"]
        RS["Repo server renders manifests"] --> SET["SetAppInstance on every object except CRDs"]
        SET --> NORM["Controller NormalizeTargetObjects fixes namespaces and re-stamps"]
        NORM --> APPLY["Sync applies the manifest, marker included"]
    end
    subgraph Read["Reading the marker"]
        WATCH["Cluster cache watch event"] --> GET["GetAppName on the live object"]
        GET --> ROOT{"Owner references?"}
        ROOT -->|"none"| TAG["AppName recorded, full manifest cached"]
        ROOT -->|"some"| CHILD["Child: shown under its owner, never pruned on its own"]
        TAG --> MANAGED["GetManagedLiveObjs for this app"]
        MANAGED --> SELF{"Tracking ID refers to this object?"}
        SELF -->|"yes"| STATUS["Counts for sync status, can be pruned"]
        SELF -->|"no"| SKIP["Shown, but no sync status and never pruned"]
    end
    APPLY -.->|"live object now carries the marker"| WATCH
```

Two details in the diagram matter more than they look:

- **Only root objects are tracked.** The cluster cache records an application name only for objects with no owner references (`isRoot` is `len(ownerRefs) == 0` in gitops-engine's cluster cache). A ReplicaSet created by a tracked Deployment is shown in the tree because its owner chain leads to a tracked object, but it is never compared against Git and never pruned by Argo CD. This also means a tracking marker copied onto an owned object is harmless.
- **The marker is not the only way in.** `GetManagedLiveObjs` also adds any live object whose group, kind, namespace and name match a desired manifest, even with no marker or someone else's marker. That is how Argo CD adopts an object that already exists when an application first syncs, and how it notices that another application owns an object this one also wants.

## The three tracking methods

The method is set cluster-wide in `argocd-cm` with `application.resourceTrackingMethod`. `SettingsManager.GetTrackingMethod` returns `annotation` when the key is empty or missing. There is no per-application setting.

| Method | Writes | Reads to identify the owner | Installation ID | Notes |
|---|---|---|---|---|
| `annotation` (default since v3.0) | `argocd.argoproj.io/tracking-id`, plus `argocd.argoproj.io/installation-id` when an installation ID is set | The tracking-id annotation | Written and checked | Leaves every label alone |
| `annotation+label` | Everything `annotation` writes, plus the instance label | The tracking-id annotation only; the label is informational | Written and checked | Label value truncated to 63 characters |
| `label` | The instance label only | The instance label | Ignored | No truncation: names over 63 characters fail at the Kubernetes API |

The instance label key is `app.kubernetes.io/instance` unless `application.instanceLabelKey` in `argocd-cm` sets another one (`SettingsManager.GetAppInstanceLabelKey`). The docs recommend `argocd.argoproj.io/instance` to avoid clashes with charts that set `app.kubernetes.io/instance` themselves.

The application name written into the marker is `Application.InstanceName`: the plain application name for applications in the control-plane namespace, and `<namespace>_<name>` for applications in other namespaces (see [[05 - Applications in Any Namespace]]). An underscore is used because it is legal in a label value and cannot appear in a Kubernetes object name, so the two parts can be split unambiguously.

### The tracking ID format

The annotation value is built by `resourceTracking.BuildAppInstanceValue`:

```text
<application instance name>:<group>/<kind>:<namespace>/<name>
```

For a Deployment `web` in namespace `web`, owned by the application `web` in namespace `team-a`, the value is `team-a_web:apps/Deployment:web/web`. The group of a core resource is empty, so a ConfigMap looks like `web:/ConfigMap:web/settings`. For a cluster-scoped object the namespace part is the application's `spec.destination.namespace` (`UnstructuredToAppInstanceValue` falls back to it when the object has no namespace), which the 3.0 upgrade notes also state.

`ParseAppInstanceValue` splits on the first two colons and expects exactly one slash in each of the last two parts. A value that does not parse is treated as "no marker" (`getAppInstanceValue` returns nil), so a hand-written, malformed tracking ID silently makes an object untracked.

### Why the annotation names the object itself

A label can only say "this belongs to `web`". The annotation says "this object, `apps/Deployment` `web/web`, belongs to `web`". The controller uses the extra information in `appStateManager.isSelfReferencedObj`: an object whose tracking ID names a different group, kind, namespace or name is treated as not really managed. It is still listed under the application, but it gets no sync status, does not affect the application's sync status, is never marked `requiresPruning`, and is filtered out of sync operations.

This exists because tools copy metadata. A controller that copies a Secret into other namespaces, a backup tool that restores an object under a new name, or the Hierarchical Namespace Controller (HNC, a Kubernetes SIG project that propagates objects from a parent namespace into child namespaces) all produce objects carrying the original's tracking annotation. Under the label method those copies look exactly like managed objects that are missing from Git, so an application with pruning enabled deletes them. Under the annotation methods the namespace or name in the ID does not match, and the copies are left alone.

> [!warning] The label method cannot detect copies
> With `label` tracking, `isSelfReferencedObj` returns true for every object because a label carries no group, kind, namespace or name to compare. Any root object that carries your instance label with your application's name is yours as far as Argo CD is concerned, including objects a Helm chart, a Kustomize `commonLabels` entry or an operator labelled for its own reasons. With auto-prune on, those objects can be deleted.

### What changed in v3.0

Before v3.0 the default was `label`. The 2.14 to 3.0 upgrade notes make `annotation` the default, give the detection command (an empty or `label` value of `application.resourceTrackingMethod` means you were on label tracking) and describe two traps, both of which follow directly from the code:

1. **Annotations appear only on the next apply.** Nothing rewrites live objects when the setting changes. An object gets the annotation the next time a sync applies it. Until then, its only marker is the old label, which the annotation method does not read.
2. **The first sync after the switch can orphan a deletion.** If that sync removes an object from Git, the controller no longer recognises the object as managed (it has no annotation, and there is no manifest to match it by name), so it is not pruned. The notes recommend syncing every application once after the switch, even if it shows `Synced`.

Applications with `ApplyOutOfSyncOnly=true` are hit hardest, because a sync only applies resources that are out of sync and the diff normaliser (below) hides the missing annotation, so the annotation is never written. The notes ask for one full sync of those applications without that option.

## Several Argo CD instances on one cluster

When two Argo CD instances manage the same cluster, an application called `web` in each would claim the same objects. Setting a distinct `installationID` in each instance's `argocd-cm` separates them:

- When an installation ID is set, `SetAppInstance` writes `argocd.argoproj.io/installation-id: <id>` next to the tracking ID. When none is set, it removes any installation-id annotation from the manifest.
- When reading, `getAppInstanceValue` ignores the tracking ID of an object whose installation-id annotation is missing or different from this instance's ID.

Two consequences come straight from that code. First, the check is one-sided: an instance **without** an installation ID does not check the annotation at all, so it still sees objects that another instance stamped. Every instance sharing a cluster needs its own ID. Second, the `label` path neither writes nor checks the installation ID, so it gives no separation at all.

The installation ID is also part of the repo server's manifest cache key ([[04 - The Repo Server]]), and changing tracking settings invalidates the controller's cluster caches ([[06 - The Cluster Cache]]). Topologies where several instances share clusters are compared in [[03 - Hub-and-Spoke vs Instance per Cluster]].

## Shared resources

If application `a` and application `b` both render a ConfigMap `shared/settings`, both find the live object by name. On each refresh, the controller compares the live object's owner (`GetAppName`) with its own instance name. When they differ it adds a `SharedResourceWarning` condition: `ConfigMap/settings is part of applications <this app> and <other app>`.

By default nothing else stops the fight. Each sync of `a` writes `a`'s tracking ID onto the object, after which `b` sees a diff in the annotation and goes `OutOfSync`. With automated sync and self-heal on both, they overwrite each other indefinitely. The `FailOnSharedResource=true` sync option turns the warning into a hard stop: `SyncAppState` fails the operation with `Shared resource found: <condition message>` if the application has a `SharedResourceWarning` condition. The check is fresh: `SyncAppState` first calls `CompareAppState`, which sets the shared-resource condition on the in-memory application, and only then looks for it. Details of the option are in [[05 - Sync Options]].

A separate condition, `RepeatedResourceWarning`, is raised when one application's own manifests contain the same object more than once (`NormalizeTargetObjects` keeps the last copy).

## CRDs are not tracked

The repo server skips CustomResourceDefinitions (CRDs, the objects that add new resource types to the Kubernetes API) when it stamps tracking metadata: `GenerateManifests` calls `SetAppInstance` only when `!kube.IsCRD(target)`. The cluster cache compensates by keeping the full manifest of every CRD, so CRDs that are still in Git are found by name and diffed normally.

Follow the code one step further and a consequence appears that the docs do not spell out. `GetManagedLiveObjs` collects marked objects first and then objects matching a desired manifest. A CRD you delete from Git is in neither list: it has no marker and no manifest. So the controller does not list it as requiring pruning and does not prune it. Given that deleting a CRD deletes every custom resource of that type, this is a safe default, but it means CRD removal is a manual step.

> [!question] Verify against current documentation
> The CRD pruning behaviour above is derived from reading `reposerver/repository/repository.go` (`GenerateManifests`) and gitops-engine `pkg/cache/cluster.go` (`GetManagedLiveObjs`) at v3.6.3, not from a documented statement. A CRD that still carries a tracking label from older tooling, under `label` tracking, would be recognised as managed.

## Example

Ravi runs two Argo CD instances against the shared `prod` cluster: the platform instance and a separate one for a regulated team. Some monitoring tools still select Services by `app.kubernetes.io/instance`, and Asha's team runs applications in their own `team-a` namespace. He chooses `annotation+label` with a custom label key, so that the tracking label never collides with chart-rendered `app.kubernetes.io/instance` labels, and gives the platform instance its own installation ID.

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
  # Default is "annotation". "annotation+label" also writes an informational label.
  application.resourceTrackingMethod: annotation+label
  # Keep Argo CD's label away from the Helm-standard app.kubernetes.io/instance.
  application.instanceLabelKey: argocd.argoproj.io/instance
  # Must differ from the other Argo CD instance managing the same cluster.
  installationID: platform-prod
```

Asha's application lives in the `team-a` namespace and asks for shared objects to fail the sync instead of being silently taken over:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
  namespace: team-a
spec:
  project: team-a
  source:
    repoURL: https://git.example.com/team-a/web.git
    targetRevision: main
    path: deploy/prod
  destination:
    name: prod
    namespace: web
  syncPolicy:
    syncOptions:
      - FailOnSharedResource=true
```

After a sync, the Deployment from `deploy/prod` carries this metadata in the cluster (other fields omitted):

```yaml
# not-validated: fragment of a live object showing only tracking metadata
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: web
  annotations:
    argocd.argoproj.io/tracking-id: team-a_web:apps/Deployment:web/web
    argocd.argoproj.io/installation-id: platform-prod
  labels:
    argocd.argoproj.io/instance: team-a_web
    app.kubernetes.io/instance: web-prod   # rendered by the chart, untouched by Argo CD
```

If a backup tool later restores a copy of this Deployment as `web-restored`, the copy carries `...:web/web` in its tracking ID, so `isSelfReferencedObj` sees that the name does not match. The copy shows up in the tree without a sync status and is never pruned.

> [!info] Built from
> `docs/user-guide/resource_tracking.md`, `docs/operator-manual/argocd-cm.yaml` and `docs/user-guide/sync-options.md` at v3.6.3, and the tracking-ID format in `util/argo/resource_tracking.go` (`BuildAppInstanceValue`) and `Application.InstanceName` in `pkg/apis/application/v1alpha1/types.go`.

## Under the hood

The code runs in this order for one application.

1. **Settings.** `util/settings/settings.go`: `GetTrackingMethod` reads `application.resourceTrackingMethod` and defaults to `annotation`; `GetAppInstanceLabelKey` reads `application.instanceLabelKey` and defaults to `common.LabelKeyAppInstance` (`app.kubernetes.io/instance`); `GetInstallationID` reads `installationID` with no default. The annotation keys are constants in `common/common.go`: `AnnotationKeyAppInstance = "argocd.argoproj.io/tracking-id"` and `AnnotationInstallationID = "argocd.argoproj.io/installation-id"`.

2. **Stamping in the repo server.** At the end of `GenerateManifests` (`reposerver/repository/repository.go`) every rendered object, list items included, goes through `resourceTracking.SetAppInstance(target, q.AppLabelKey, q.AppName, q.Namespace, trackingMethod, q.InstallationID)`, unless it is a CRD or the request carries no label key or app name. `q.AppName` is the application's `InstanceName` and `q.Namespace` its destination namespace.

3. **`SetAppInstance`** (`util/argo/resource_tracking.go`) switches on the method. `label` calls `kube.SetAppInstanceLabel` with the full name; the code comment explains that truncating would break matching because `GetAppName` uses the label value as the app name, so Kubernetes rejects over-long values instead. `annotation` and the default branch build the value with `UnstructuredToAppInstanceValue` and `BuildAppInstanceValue`, and write or remove the installation-id annotation. `annotation+label` does the annotation, then writes the label through `TruncateLabel`, which cuts the value to 63 characters and strips trailing characters until it ends in a letter or digit. `kube.SetAppInstanceLabel` (`util/kube/kube.go`) writes only `metadata.labels`; it no longer touches pod templates unless the key is the pre-v0.11 legacy label `applications.argoproj.io/app-name`.

4. **Re-stamping in the controller.** `CompareAppState` (`controller/state.go`) calls `NormalizeTargetObjects`, which clears the namespace of cluster-scoped objects, fills in the destination namespace for namespaced objects that have none, and calls `SetAppInstance` again for any object whose namespace it changed, so the namespace in the tracking ID matches. It then de-duplicates by resource key, raising `RepeatedResourceWarning`.

5. **Reading in the cluster cache.** The populate handler set in `liveStateCache` (`controller/cache/cache.go`) calls `GetAppName(un, appInstanceLabelKey, trackingMethod, installationID)` on every object the watch delivers and stores the result as `ResourceInfo.AppName` only if the object is a root. It caches the full manifest only for objects with an `AppName` and for CRDs. `GetAppName` reads the label for `label` and the parsed annotation for every other method:

   ```go
   func (rt *resourceTracking) getAppInstanceValue(un *unstructured.Unstructured, installationID string) *AppInstanceValue {
   	if installationID != "" && (un.GetAnnotations() == nil || un.GetAnnotations()[common.AnnotationInstallationID] != installationID) {
   		return nil
   	}
   ```

6. **Collecting live objects.** `liveStateCache.GetManagedLiveObjs` asks gitops-engine's `clusterCache.GetManagedLiveObjs` for objects where `resInfo(r).AppName == a.InstanceName(...)`. The engine returns every root object with a matching `AppName` and a cached manifest, then adds, for each desired manifest not yet found, the live object with the same key (from the cache, or with a direct `GET` if the cache has no manifest or the kind is not watched), converted to the desired API version.

7. **Project filter and shared-resource check.** Back in `CompareAppState`, live objects the project does not permit are dropped (`IsLiveResourcePermitted`). For each remaining object, an owner name that is non-empty and different from this application's instance name adds `SharedResourceWarning`; the message turns the `_` back into `/` for readability.

8. **Diff normalisation for migrations.** `preDiffNormalize` (`util/argo/diff/diff.go`) calls `resourceTracking.Normalize(target, live, labelKey, trackingMethod)` before diffing. Under the annotation methods, if the live object has the instance label but no tracking annotation (last synced under `label`), it copies the desired annotation onto the live copy, and if the desired object has no instance label it removes the label from the live copy. The comment points out that the backfill only happens when the annotation is absent: a live annotation naming another application is a real difference and must show up (issue #17965). CRDs are skipped.

9. **Sync status and pruning.** In the per-resource loop of `CompareAppState`, `isSelfReferencedObj(liveObj, targetObj, ...)` decides whether a resource counts. With a desired manifest present it builds the expected ID from the manifest (so an API group change, such as `extensions` to `networking.k8s.io` for Ingress, does not misfire); without one it parses the live annotation. Under `label` it always returns true. The comparison itself:

   ```go
   func isSelfReferencedObj(obj *unstructured.Unstructured, aiv argo.AppInstanceValue) bool {
   	return (obj.GetNamespace() == aiv.Namespace || obj.GetNamespace() == "") &&
   		obj.GetName() == aiv.Name &&
   		obj.GetObjectKind().GroupVersionKind().Group == aiv.Group &&
   		obj.GetObjectKind().GroupVersionKind().Kind == aiv.Kind
   }
   ```

   `RequiresPruning` is `targetObj == nil && liveObj != nil && isSelfReferencedObj`, and a non-self-referencing object hits the same `switch` branch as hooks and ignored resources: no status, no effect on the application's status.

10. **Sync.** `SyncAppState` (`controller/sync.go`) fails early on `FailOnSharedResource=true` with a shared-resource condition (`hasSharedResourceCondition`), and passes gitops-engine a resource filter that requires `isSelfReferencedObj` for every resource, so a copied object can never be applied over or pruned by a sync.

11. **Deletion hooks.** `executeHooks` (`controller/hook.go`) stamps PreDelete and PostDelete hook objects with `SetAppInstance` before creating them, and `isAppHook` uses `GetAppName` to find them again for cleanup.

12. **Hydrated manifests.** When the Source Hydrator renders dry manifests, `controller/hydrator_dependencies.go` calls `RemoveAppInstance` on them, so the tracking metadata the repo server added is not committed to the hydrated branch ([[09 - The Source Hydrator]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A resource you never put in Git is pruned | `label` tracking and the object carries your instance label, set by a chart, Kustomize `commonLabels`, an operator or a copy | Move to `annotation`; or change `application.instanceLabelKey` to a key no other tool writes |
| Copies of a resource show in the tree with no sync status | Annotation tracking working as intended: the tracking ID names a different object | Nothing to fix; add `IgnoreExtraneous` only if they still bother you ([[03 - Diff Customization and ignoreDifferences]]) |
| An object deleted from Git stays in the cluster after switching to `annotation` | First sync after the switch; the object only had the old label | Sync every application once after the switch; delete leftovers by hand |
| Sync fails with a Kubernetes label validation error after renaming an app | `label` tracking with an instance name over 63 characters (namespace prefix included); label tracking does not truncate | Shorter names, or an annotation method |
| Monitoring or Service selectors break after enabling `annotation+label` or `label` | Argo CD overwrites the instance label with the application name; with the default key that replaces the chart's `app.kubernetes.io/instance`, which differs when `releaseName` is overridden | Set `application.instanceLabelKey` to `argocd.argoproj.io/instance`, or use `annotation` |
| `SharedResourceWarning`, and two applications flip between `Synced` and `OutOfSync` | Both render the same object and overwrite each other's tracking ID | Give the object one owner; add `FailOnSharedResource=true` to catch it in future |
| Two Argo CD instances prune or adopt each other's objects | Same application names and no, or only one, installation ID; or `label` tracking | Distinct `installationID` in every instance, with an annotation method |
| A CRD removed from Git is still in the cluster | CRDs carry no tracking metadata, so a removed CRD is not seen as extraneous | Delete it deliberately, after checking for remaining custom resources |
| A hand-annotated object is ignored | Malformed tracking ID (wrong separators, missing group slash) parses as no marker | Use `<app>:<group>/<kind>:<namespace>/<name>`, empty group for core types |
| Everything goes `OutOfSync` after changing `application.instanceLabelKey` under label tracking | Every live object has the old key | Expected; sync all applications. The FAQ notes the re-sync |

## Debugging

- **Which method is active.** `kubectl -n argocd get cm argocd-cm -o jsonpath='{.data.application\.resourceTrackingMethod}'` (empty means `annotation` at v3.6.3). Check `application.instanceLabelKey` and `installationID` the same way.
- **What an object says.** `kubectl -n web get deploy web -o jsonpath='{.metadata.annotations.argocd\.argoproj\.io/tracking-id}'` and the installation-id annotation. Compare the value field by field with the object's own group, kind, namespace and name.
- **What Argo CD thinks.** `argocd app resources team-a/web` lists managed resources; `argocd app resources team-a/web --orphaned` lists orphaned ones (if the project enables orphaned-resource monitoring). `argocd app get team-a/web` shows conditions.
- **Conditions.** `SharedResourceWarning` (message `<Kind>/<name> is part of applications <a> and <b>`), `RepeatedResourceWarning` (`Resource <key> appeared <n> times among application resources.`), and on sync `Shared resource found: ...` in `status.operationState.message`.
- **Per-resource status.** In `status.resources`, a resource with an empty `status` and `hook: false` that you expected to be managed usually fails the self-reference check. `requiresPruning: true` marks what the next pruning sync will delete.
- **Before switching methods.** List applications with `ApplyOutOfSyncOnly=true` (the 3.0 upgrade notes give a `kubectl ... | jq` query) and plan a full sync for them.

## When to use each tracking method

| Situation | Method | Why |
|---|---|---|
| New installation, nothing depends on the instance label | `annotation` | Default; copy-safe; supports installation IDs; touches no labels |
| Other tools must see an Argo CD instance label | `annotation+label` with `application.instanceLabelKey: argocd.argoproj.io/instance` | Tracking stays copy-safe; the label is informational and truncated |
| Several Argo CD instances share a cluster | `annotation` or `annotation+label`, distinct `installationID` everywhere | The label method ignores installation IDs |
| Legacy setup that relies on label-based adoption of objects Argo CD did not create | `label`, as a temporary opt-out | Supported with no removal planned, but you inherit the copy and clash problems |
| Deliberately ignoring or protecting an object Argo CD did not create | A hand-written tracking annotation plus compare or sync options | The 3.0 notes describe it but call it not officially supported |

## Sources

- `argo-cd` `util/argo/resource_tracking.go`, `GetAppName`, `getAppInstanceValue`, `GetAppInstance`, `SetAppInstance`, `TruncateLabel`, `UnstructuredToAppInstanceValue`, `BuildAppInstanceValue`, `ParseAppInstanceValue`, `Normalize`, `RemoveAppInstance`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `GetTrackingMethod`, `GetAppInstanceLabelKey`, `GetInstallationID`, at v3.6.3
- `argo-cd` `common/common.go`, `LabelKeyAppInstance`, `LabelKeyLegacyApplicationName`, `AnnotationKeyAppInstance`, `AnnotationInstallationID`, at v3.6.3
- `argo-cd` `util/kube/kube.go`, `SetAppInstanceLabel`, at v3.6.3
- `argo-cd` `reposerver/repository/repository.go`, `GenerateManifests`, at v3.6.3
- `argo-cd` `controller/state.go`, `CompareAppState`, `NormalizeTargetObjects`, `isSelfReferencedObj`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, `hasSharedResourceCondition`, at v3.6.3
- `argo-cd` `controller/cache/cache.go`, populate handler in `getCluster`, `GetManagedLiveObjs`, `isRootAppNode`, `getAppRecursive`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/cache/cluster.go`, `GetManagedLiveObjs`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/reconcile.go`, `Reconcile`, at v3.6.3
- `argo-cd` `util/argo/diff/diff.go`, `preDiffNormalize`, at v3.6.3
- `argo-cd` `controller/hook.go`, `executeHooks`, `isAppHook`, at v3.6.3
- `argo-cd` `controller/hydrator_dependencies.go` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `TrackingMethod`, `Application.InstanceName`, `ApplicationConditionSharedResourceWarning`, at v3.6.3
- `argo-cd` `docs/user-guide/resource_tracking.md` at v3.6.3
- `argo-cd` `docs/operator-manual/upgrading/2.14-3.0.md`, "Use Annotation-Based Tracking by Default", at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cm.yaml` at v3.6.3
- `argo-cd` `docs/user-guide/annotations-and-labels.md` at v3.6.3
- `argo-cd` `docs/user-guide/sync-options.md`, "Fail the sync if a shared resource is found", at v3.6.3
- `argo-cd` `docs/user-guide/helm.md`, "Helm Release Name", at v3.6.3
- `argo-cd` `docs/faq.md`, "Why Is My App Out Of Sync Even After Syncing?", at v3.6.3

## Key takeaways

- Tracking metadata is how Argo CD finds live objects that are no longer in Git. Without it there is no pruning and no reliable resource tree.
- The default since v3.0 is `annotation`: `argocd.argoproj.io/tracking-id: <app>:<group>/<kind>:<namespace>/<name>`. `annotation+label` adds an informational, truncated label. `label` uses the instance label alone.
- The annotation names the object it sits on. An object whose ID names something else is shown but never counts toward sync status and is never pruned, which makes copies safe. The label method cannot do this.
- Only root objects (no owner references) are tracked. Children appear through their owners.
- Objects are also matched by name against desired manifests, which is how adoption and shared-resource detection work.
- `installationID` separates instances only with the annotation methods, and only if every instance sets one.
- CRDs get no tracking metadata. A CRD removed from Git is not pruned.
- Switching to annotation tracking writes nothing until the next apply. Sync everything once after switching.

## Common misconceptions

- **"Argo CD owns everything with `app.kubernetes.io/instance: <app>`."** Only under `label` tracking with the default key. Under the default `annotation` method that label is ignored for ownership.
- **"Changing the tracking method relabels my resources."** It changes how Argo CD reads and writes markers. Live objects change only when they are next applied.
- **"`annotation+label` tracks by both."** The label is informational. Ownership comes from the annotation alone.
- **"Owner references and tracking are the same thing."** Owner references are Kubernetes garbage collection links between objects. Tracking links a root object to an Argo CD application. Argo CD uses owner references only to draw children under tracked parents.
- **"The installation ID protects me as soon as one instance sets it."** The instance without an ID still reads everything.
- **"Label tracking truncates long names."** The docs say labels are truncated, but at v3.6.3 the code truncates only for `annotation+label`. Under `label` the full value is written and Kubernetes rejects values over 63 characters. The code wins.

## Self-check questions

1. Write the tracking ID for a ClusterRole `web-reader`, owned by application `web` in the control-plane namespace, whose destination namespace is `web`.
2. Under annotation tracking, a Secret `db` in namespace `web` is copied by a tool into namespace `jobs` with its annotations intact. What does Argo CD show for the copy, and will auto-prune delete it? What changes under label tracking?
3. Why does a ReplicaSet carrying a copied tracking annotation never get pruned, whatever the method?
4. Two Argo CD instances share a cluster. Instance A sets `installationID: a`, instance B sets none. Both have an application called `web`. What happens?
5. You switch from `label` to `annotation` and in the same commit delete a ConfigMap from Git. Why does the ConfigMap survive the sync?
6. An application has `FailOnSharedResource=true`. Which data does the controller check to decide the sync must fail, and when was that data computed?
7. Why does `isSelfReferencedObj` build the expected ID from the desired manifest when one exists, instead of reading the live annotation?

> [!success]- Answers
> 1. `web:rbac.authorization.k8s.io/ClusterRole:web/web-reader`. The object is cluster-scoped, so `UnstructuredToAppInstanceValue` uses the destination namespace `web` for the namespace part.
> 2. The copy is a root object whose annotation names application `web`, so it is listed under `web`. But its tracking ID says namespace `web` while the object is in `jobs`, so `isSelfReferencedObj` returns false. It gets no sync status, does not make the application `OutOfSync`, is not marked `requiresPruning` and is filtered out of syncs. Under label tracking there is nothing to compare, so the copy looks like a managed object missing from Git. The application goes `OutOfSync`, and auto-prune deletes it.
> 3. The cluster cache records an application name only for objects with no owner references. A ReplicaSet owned by a Deployment is never a managed root, so it is never in the live set compared with Git.
> 4. Instance A stamps its objects with `installation-id: a` and ignores objects without that annotation, so it does not see B's objects. Instance B checks no installation ID, so it reads A's tracking IDs too. A's `web` objects look like B's `web` objects, and B may diff, adopt or prune them. Both instances need distinct IDs.
> 5. Live objects only carried the instance label. The annotation method reads only the annotation, so the ConfigMap has no marker it recognises, and with no manifest left in Git it cannot be matched by name either. It is not in the live set, so it is not pruned. Syncing once before deleting avoids this.
> 6. It checks whether `app.Status.Conditions` contains `SharedResourceWarning` (`hasSharedResourceCondition`). The condition comes from the `CompareAppState` call at the start of the same sync, which resolves the revision afresh and sets `SharedResourceWarning` on the in-memory application through `app.Status.SetConditions`. So it reflects the state at sync time, not only the last background refresh.
> 7. Because the desired manifest describes what the ID should be now. If the API group changed (for example Ingress moving from `extensions` to `networking.k8s.io`), the live annotation still has the old group, and comparing against it would wrongly mark the object as not self-referencing.

## Exercises

1. Read `util/argo/resource_tracking.go` at v3.6.3 end to end. For each of the three methods, write a table of what `SetAppInstance`, `GetAppName` and `RemoveAppInstance` touch. Note any asymmetry you find, such as the label key `RemoveAppInstance` removes compared with the configured `application.instanceLabelKey`.
2. Predict the `status.resources` entries for an application under annotation tracking that has one Deployment in Git and two live objects carrying its annotation: the Deployment itself and a copy named `web-old`. Then predict the entries under label tracking.
3. Design a migration runbook from `label` to `annotation` for 300 applications, 40 of which use `ApplyOutOfSyncOnly=true` and 10 of which have auto-prune. Include how you would detect leftover label-only objects afterwards.
4. Read `GetManagedLiveObjs` in `gitops-engine/pkg/cache/cluster.go` and explain in your own words why a desired object of a kind the cache does not watch still gets a live state.
5. On your own cluster, if you have one, find an object managed by Argo CD and compare its tracking ID with its own metadata.

## What changed in your mental model?

Before: Argo CD knows its resources because it created them, or because they have the right label. After: Argo CD knows nothing about past applies. On every refresh it rediscovers ownership from a marker on each root object, plus name matches against what Git currently says. The annotation method makes that marker self-describing, so copies cannot impersonate the original. The label method trusts any object wearing the label. Everything that depends on ownership (sync status, pruning, shared-resource warnings, multi-instance separation) depends on that marker being written, readable and unique.

## Can you explain this to a teammate?

A teammate asks why upgrading to Argo CD 3.x needs a "sync everything once" step when the upgrade notes say applications will not go out of sync. Explain in two minutes: what the annotation method reads, why the diff normaliser hides the missing annotation, and which deletion the extra sync protects.

## Red-team this design

> A platform team runs two Argo CD instances against one shared cluster to separate regulated and unregulated workloads. Both use `label` tracking with the default `app.kubernetes.io/instance` key, because "the dashboards need it". Application names are short team names, so `payments` exists in both instances. Every application has automated sync with prune and self-heal. Teams deploy upstream Helm charts with `releaseName` set to `<team>-<env>`. A Secret-replication operator copies TLS Secrets from `payments` into every namespace that asks for them.

What can go wrong?

> [!success]- Discussion
> - **Cross-instance pruning:** with label tracking, installation IDs are neither written nor checked. Each `payments` application sees the other's objects as its own, out of Git, and prunes them, then re-creates its own. That is a continuous fight on a production cluster.
> - **Chart labels collide:** charts render `app.kubernetes.io/instance: <release name>`, and Argo CD overwrites it with the application name. Anything selecting by the chart's instance label (ServiceMonitors, NetworkPolicies, dashboards) silently stops matching.
> - **Copied Secrets get pruned:** the replicated TLS Secrets carry `app.kubernetes.io/instance: payments` and have no owner references. Under label tracking they look like managed objects missing from Git, so auto-prune deletes them, the operator copies them again, and the loop repeats.
> - **Fix:** `annotation+label` with `application.instanceLabelKey: argocd.argoproj.io/instance` (dashboards get a label, ownership is copy-safe), a distinct `installationID` per instance, a one-time full sync during migration, and `FailOnSharedResource=true` on applications that must never share objects.

## Common interview and system-design question

*"How does a GitOps controller know which cluster objects to delete when a manifest is removed from Git?"* A strong answer explains that the controller cannot rely on Git, because the manifest is gone, so it marks objects at apply time and reads the marks back from a watch cache. It names the trade-off between a simple label (readable by other tools, but copyable and clashing) and a self-describing annotation that encodes group, kind, namespace and name, so copies are recognised. It explains why only root objects are tracked, why name matching is also needed for adoption and conflict detection, and how instance IDs separate several controllers. Strong candidates mention the migration trap (marks only change on apply) and that some kinds, such as CRDs, are deliberately left untracked because deleting them is destructive.

## What to build next

Read [[05 - Sync Options]] next: `FailOnSharedResource`, `Prune=false`, `Delete=false` and `ApplyOutOfSyncOnly` all build on the ownership decisions in this chapter. Then write a short script for your own clusters that lists every root object whose tracking ID does not refer to itself. Those are the copies the annotation method is protecting you from.

**Next:** [[05 - Sync Options]]
