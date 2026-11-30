#argocd #app-controller #sync #multi-tenancy

# Orphaned resources, finalizers and application deletion

> [!abstract] What you will learn
> - What Argo CD means by an orphaned resource, how it differs from the Kubernetes meaning, and how the AppProject's `orphanedResources` setting finds them.
> - Why orphaned-resource monitoring costs controller work, and the built-in and configurable exceptions.
> - What Kubernetes finalizers are, and the five Argo CD finalizers on an Application: the resources finalizer with its foreground and background variants, and the PreDelete and PostDelete hook finalizers.
> - Exactly what happens when an Application is deleted, with and without cascade: hooks, deletion by sync wave, waiting, confirmation, and which resources are never deleted.
> - Why `kubectl delete application` and `argocd app delete` behave differently by default.
> - How to diagnose an Application stuck in deletion, and how to get out safely.
> - How AppProject deletion is protected by its own finalizer.

## The problem

Ravi's team deletes the `checkout` Application in `staging` to rebuild it. One engineer runs `kubectl delete application checkout -n argocd`; the Application disappears in a second, and every Deployment, Service and ConfigMap is still running. Another engineer runs `argocd app delete checkout` on the `prod` copy by mistake; the CLI asks for confirmation, then deletes the database StatefulSet together with the app. A third Application, `payments`, has been "Deleting" for two days.

Meanwhile, someone created a ConfigMap by hand in the `shop` namespace months ago. No Application owns it, so no diff ever shows it and nobody notices it is still read by a sidecar.

These are the two sides of the same question: what is the relationship between an Application and the objects in its destination namespace when that relationship breaks? Objects without an Application are *orphaned resources*. An Application without its objects, or objects that outlive their Application, are the result of *deletion*, which Argo CD controls through Kubernetes *finalizers*. This chapter covers both, from the controller's source.

## Orphaned resources

### What counts as orphaned

The Kubernetes docs use "orphaned" for dependents whose owner was deleted. Argo CD uses the word differently. In `docs/user-guide/orphaned-resources.md` at v3.6.3: "a top-level namespaced resource that does not belong to any Argo CD Application". In the code (`getResourceTree` in `controller/appcontroller.go`), a resource is reported as orphaned for an Application when all of these hold:

1. It lives in the Application's `spec.destination.namespace` on the destination cluster.
2. It is top-level: it has no `ownerReferences` (`TopLevelResource` in `gitops-engine/pkg/cache/predicates.go`). Pods owned by a ReplicaSet are never orphaned in their own right; they appear as children of an orphaned parent.
3. It is not one of this Application's managed resources.
4. It is not tracked by another Application that still exists in the controller's informer. An object whose tracking label or annotation names a deleted Application is orphaned again. Tracking is explained in [[04 - Resource Tracking]].
5. Its group and kind are permitted by the project for namespaced resources (`IsGroupKindNamePermitted`), and the resource passes `IsResourcePermitted` for the destination. The docs phrase this as "Namespaced resources denied in the project" are never orphaned.
6. It is not a known exclusion: the `kubernetes` Service in `default`, any ServiceAccount named `default`, any ConfigMap named `kube-root-ca.crt` (`isKnownOrphanedResourceExclusion`), or a match for one of the project's `ignore` rules.

> [!warning] Only the destination namespace is inspected
> The lookup uses `a.Spec.Destination.Namespace` only. An Application that deploys into several namespaces (each manifest sets its own `metadata.namespace`) gets orphan reports for its destination namespace alone. Derived from the code: when `spec.destination.namespace` is empty, `FindResources` in the cluster cache is called with an empty namespace and returns resources from every namespace, so every unmanaged, permitted, top-level namespaced object in the cluster can be listed as orphaned for that app. Set a destination namespace on any Application in a project that monitors orphans.

### Turning it on

Monitoring is a property of the AppProject, not of an Application or a global setting. Adding `spec.orphanedResources` (even empty) enables it for every Application in the project:

| Field | Type | Effect |
|---|---|---|
| `orphanedResources` present | object | The controller looks for orphans and the UI's "Show Orphaned" filter lists them |
| `warn` | bool, optional | `true` adds an `OrphanedResourceWarning` condition with the message `Application has N orphaned resources`. Omitted means false: `IsWarn()` returns `s.Warn != nil && *s.Warn` |
| `ignore` | list of `{group, kind, name}` | Each field is a glob pattern ([gobwas/glob](https://github.com/gobwas/glob) syntax). An empty `kind` or `name` matches anything, but `group` is always matched as a glob, so an empty `group` matches only the core group. To ignore a Deployment, write `group: apps` |

The last point is derived from `isKnownOrphanedResourceExclusion`: `item.Kind == "" || glob.Match(item.Kind, key.Kind)`, then `glob.Match(item.Group, key.Group)` with no empty check.

### Why it costs something

Monitoring is not just a filter on the UI. Two code paths change:

- **Every refresh** of a monitored Application calls `GetNamespaceTopLevelResources` on the cluster cache and walks the hierarchy of every candidate orphan (`IterateHierarchyV2`), so a busy namespace means more work per refresh.
- **Every change** to an unmanaged namespaced object triggers refreshes. In `handleObjectUpdated`, when a changed object belongs to no Application, the controller looks up the informer index `orphaned`, which maps each namespace to the Applications whose project monitors orphans, and enqueues a refresh for each. A namespace full of churn from other controllers (for example `kube-system`, or a namespace where cert-manager rotates Secrets) causes a stream of refreshes. The docs warn about exactly this: "If an AppProject monitors a namespace containing many resources not managed by Argo CD (e.g. `kube-system`), it can significantly impact your Argo CD instance."

### What users can do with orphans

Orphans appear in the resource tree's `orphanedNodes`. `ApplicationTree.FindNode` searches both managed and orphaned nodes, so every API that operates on "a resource of this application" also works on orphans: viewing the live manifest, viewing events and logs, running resource actions ([[10 - Resource Actions]]), and deleting the resource (`DeleteResource`, which needs the `delete` permission on the Application or a fine-grained `delete/<group>/<kind>/<namespace>/<name>` grant).

> [!danger] Monitoring widens what app-level permissions reach
> Turning on `orphanedResources` lets anyone with `delete` on an Application in the project delete unmanaged objects of permitted kinds in its destination namespace through Argo CD, with Argo CD's credentials. That is the documented purpose ("inspecting/removing resources using the Argo CD UI"), but in a shared namespace it means one team's app permission reaches another team's hand-made objects. Keep monitored projects on namespaces they own ([[01 - AppProjects]]).

## Finalizers in one paragraph

A finalizer is a string in `metadata.finalizers`. When you delete an object that has finalizers, Kubernetes does not remove it. It sets `metadata.deletionTimestamp` and waits; the object stays readable and updatable. Some controller watches for that timestamp, does its cleanup, and removes its own finalizer with an update. When the list is empty, Kubernetes removes the object. Two rules matter here: anyone with update rights can remove a finalizer (skipping the cleanup), and Kubernetes refuses to *add* a finalizer to an object that already has a deletion timestamp.

### Argo CD's finalizers

All defined in `pkg/apis/application/v1alpha1/application_defaults.go`:

| Finalizer | On | Who adds it | Meaning |
|---|---|---|---|
| `resources-finalizer.argocd.argoproj.io` | Application | You, declaratively; `argocd app create --set-finalizer`; `argocd app delete` with cascade; the ApplicationSet controller by default | Cascade: delete managed resources before the Application, each with foreground propagation |
| `resources-finalizer.argocd.argoproj.io/foreground` | Application | Same; `argocd app delete -p foreground` | Same as above, explicit |
| `resources-finalizer.argocd.argoproj.io/background` | Application | Same; `argocd app delete -p background` | Cascade with background propagation for each resource |
| `pre-delete-finalizer.argocd.argoproj.io` (and `/cleanup`) | Application | The controller, when the app's manifests contain PreDelete hooks | Run PreDelete hooks before anything is deleted, then clean them up |
| `post-delete-finalizer.argocd.argoproj.io` (and `/cleanup`) | Application | The controller, when manifests contain PostDelete hooks | Run PostDelete hooks after resources are gone, then clean them up |
| `resources-finalizer.argocd.argoproj.io` | AppProject | You (the declarative-setup example has it) | Block project deletion while any Application references the project |

The controller keeps the hook finalizers in step with the manifests during every refresh, before persisting status, so an app cannot appear `Synced` without the finalizer that guarantees its delete hooks run ([[05 - The Application Controller]]). Hooks in general are in [[06 - Sync Phases, Waves and Hooks]].

## Cascade or not: who decides

Whether resources are deleted depends only on whether a *propagation-policy finalizer* (any of the three `resources-finalizer...` values) is on the Application when the controller handles the deletion (`CascadedDeletion()` in `types.go`). How you start the deletion decides whether that finalizer is there:

| How you delete | Finalizer present beforehand? | What happens |
|---|---|---|
| `kubectl delete application checkout` | Yes (declared in Git, or ApplicationSet-generated) | Cascade |
| `kubectl delete application checkout` | No (created with `kubectl apply` or the API, no finalizer) | The Application vanishes; resources keep running |
| `argocd app delete checkout` (cascade defaults to `true`) | Either | The API server first patches the finalizer on (`getPropagationPolicyFinalizer`: no policy means the plain finalizer, `foreground` and `background` the suffixed ones), then deletes: cascade |
| `argocd app delete checkout --cascade=false` | Either | The API server removes all propagation-policy finalizers, then deletes: no cascade. Passing `--propagation-policy` with `--cascade=false` is rejected: "cannot set propagation policy when cascading is disabled" |
| UI delete, "Foreground" or "Background" | Either | Same as the CLI cascade path |
| UI delete, "Non-Cascading" | Either | Same as `--cascade=false` |
| Parent app (app of apps) cascades and deletes a child Application | Depends on the child | The child is deleted like `kubectl delete`: its own resources cascade only if the child carries the finalizer ([[02 - App of Apps and Cluster Bootstrapping]]) |

> [!warning] Once deletion has started, you cannot switch to cascade
> If an Application without the finalizer is already being deleted (or is stuck on another finalizer), the API server skips adding the cascade finalizer, because Kubernetes forbids adding finalizers to an object with a deletion timestamp (comment in `Delete`, `server/application/application.go`). Decide before you delete.

> [!info] ApplicationSets add the finalizer by default
> The ApplicationSet controller puts `resources-finalizer.argocd.argoproj.io` on every generated Application whose template has no finalizers, unless `syncPolicy.preserveResourcesOnDeletion` is true (`applicationset/utils/utils.go`). See [[06 - Controlling Resource Modification and Deletion]].

### Foreground and background, precisely

The propagation policy names the Kubernetes `DeleteOptions.propagationPolicy` that the controller passes when it deletes *each managed resource*: with foreground, Kubernetes keeps a Deployment (with a deletion timestamp) until its ReplicaSets and Pods are gone; with background, the Deployment disappears at once and the garbage collector removes its dependents afterwards. In both cases the controller waits until every managed resource it deleted has disappeared before it removes the Application's finalizer. The UI docs' "the Application is removed immediately" for background is therefore an approximation: the Application goes away as soon as the managed objects themselves are gone, which with background is usually almost immediate, while their Pods may still be terminating.

Derived from the code: `GetPropagationPolicy` returns the *first* propagation-policy finalizer in the list, and `Delete` adds the requested one without removing others. An Application declared with the plain `resources-finalizer.argocd.argoproj.io` and deleted with `argocd app delete -p background` ends up with both, and the plain one (foreground) wins.

## The deletion sequence

When the Application has a deletion timestamp and no pending operation, the operation queue calls `finalizeApplicationDeletion`. It is idempotent: it does one step, returns, and is called again on the next event for the application until the finalizers are gone.

```mermaid
flowchart TD
    Start["deletionTimestamp set, no operation"] --> Fresh["Re-read the app from the API server"]
    Fresh --> Dest{"Destination cluster resolvable?"}
    Dest -->|"no"| Drop["Remove cascade and hook finalizers, keep resources"]
    Dest -->|"yes"| Pre{"pre-delete finalizer?"}
    Pre -->|"yes"| RunPre["Create PreDelete hooks from Git, wait until healthy"]
    RunPre --> Casc
    Pre -->|"no"| Casc{"cascade finalizer?"}
    Casc -->|"yes"| Wait{"any managed object already terminating?"}
    Wait -->|"yes"| Later["Return, wait for next event"]
    Wait -->|"no"| Conf{"needs confirmation and not approved?"}
    Conf -->|"yes"| Later
    Conf -->|"no"| Wave["Delete the highest sync wave of deletable objects"]
    Wave --> Left{"objects left?"}
    Left -->|"yes"| Later
    Left -->|"no"| RmC["Remove cascade finalizer"]
    Casc -->|"no"| Post{"post-delete finalizer?"}
    RmC --> Post
    Post -->|"yes"| RunPost["Create PostDelete hooks from Git, wait until healthy"]
    RunPost --> Clean["Clean up hooks, remove cleanup finalizers"]
    Post -->|"no"| Clean
    Clean --> Gone["No finalizers left: Kubernetes removes the Application"]
```

Step by step, following the code:

1. **Fresh read.** The informer copy might be stale, so the controller GETs the Application. If it is already gone, it evicts it from the informer store.
2. **Destination check.** If `GetDestinationCluster` fails (for example the cluster Secret was removed), the controller logs "Unable to get destination cluster", removes the cascade and all hook finalizers, and logs "Resource entries removed from undefined cluster". The Application is then deleted and whatever was running on that cluster is left alone.
3. **Impersonation.** When sync impersonation is enabled, all deletion calls use the project's destination service account (`applyImpersonationConfig`); see [[06 - Sync Impersonation and Multi-Tenant Designs]].
4. **PreDelete hooks.** With the pre-delete finalizer, `executeHooks` fetches the manifests from Git at the Application's `targetRevision` (through the repo server), creates the PreDelete hooks that do not exist yet, and waits until they are healthy. Only then is the pre-delete finalizer removed. A failing hook blocks deletion (a `DeletionError` condition), as `docs/user-guide/sync-waves.md` describes.
5. **Cascade.** With a propagation-policy finalizer:
   - The live objects are those the cluster cache attributes to this Application by tracking (`GetManagedLiveObjs` with an empty target list), minus any the AppProject does not permit (`getPermittedAppLiveObjects`, `IsLiveResourcePermitted`). This is the live, tracked set, not the set in Git, so tracked objects that were removed from Git without pruning are deleted too.
   - If *any* of them already has a deletion timestamp, the controller logs "N objects remaining for deletion" and returns.
   - `shouldBeDeleted` filters out objects that are never deleted: CustomResourceDefinitions (`kube.IsCRD`), the Application's own object if it manages itself, objects with `argocd.argoproj.io/sync-options: Delete=false` (or the app-level `Delete=false` sync option, which a resource annotation overrides), and objects annotated `helm.sh/resource-policy: keep`.
   - If an object to delete has `RequiresDeletionConfirmation` in `status.resources` (set for `Delete=confirm` or `Prune=confirm`) and the Application's `argocd.argoproj.io/deletion-approved` annotation is missing or holds a timestamp earlier than the deletion timestamp, it logs "Resource ... requires manual confirmation to delete" and waits.
   - `FilterObjectsForDeletion` (`controller/sort_delete.go`) sorts by sync wave, descending, and keeps only the highest wave. Those are deleted in parallel (`kube.RunAllAsync`) with the chosen propagation policy.
   - It re-lists. If any deletable object is left, it returns ("N objects remaining for deletion") and resumes on the next event, which will find the terminating objects and wait, then move to the next lower wave. When none is left, it logs "Successfully deleted N resources" and removes the propagation-policy finalizer.
6. **PostDelete hooks.** With the post-delete finalizer, the same `executeHooks` flow creates PostDelete hooks from Git and waits for them; then the finalizer is removed.
7. **Cleanup.** The `/cleanup` variants of the hook finalizers make the controller delete the hook objects it created (`cleanupHooks`) before removing those finalizers.
8. **Last pass.** When no cascade or hook finalizer remains, the controller clears the app's managed-resource and resource-tree entries from Redis and enqueues a refresh of the project (for the project finalizer, below). Kubernetes removes the Application once its finalizer list is empty.

Any error from these steps is written as a `DeletionError` condition with the error text, and a Warning event "Unable to delete application resources: ..." is emitted. The condition is cleared again once a pass succeeds.

### AppProject deletion

With `resources-finalizer.argocd.argoproj.io` on an AppProject, deleting the project only sets its deletion timestamp. The project queue's `finalizeProjectDeletion` lists Applications that reference the project; if there are none, or if none of the cached ones still exist on the API server (it double-checks live because the informer can lag), it removes the finalizer. Otherwise it logs "Cannot remove project '...' finalizer as it is still referenced by application ..." and the project stays. If the live check itself fails, it fails closed and retries every 10 seconds (`projectFinalizeRetryDelay`). An Application whose project does not exist cannot be deleted cleanly either: `finalizeApplicationDeletion` needs the project and records a `DeletionError`.

## Example

Ravi standardises how `shop` apps are deleted and how orphans are watched. The `shop` project monitors orphans with warnings, but ignores the Secrets that cert-manager creates and a ConfigMap a sidecar injector writes. The `checkout` Application cascades with background propagation so Pods do not slow the deletion down. The database's PersistentVolumeClaim is in Git with `Delete=false`, and the namespace object needs confirmation.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: shop
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  description: Shop team applications
  sourceRepos:
    - https://git.example.com/shop/deploy.git
  destinations:
    - server: https://prod.example.com
      namespace: shop
  clusterResourceWhitelist:
    - group: ""
      kind: Namespace
  orphanedResources:
    warn: true
    ignore:
      - group: ""
        kind: Secret
        name: "*-tls"
      - group: ""
        kind: ConfigMap
        name: sidecar-injector-*
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: checkout
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io/background
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: checkout/prod
  destination:
    server: https://prod.example.com
    namespace: shop
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: checkout-db
  namespace: shop
  annotations:
    argocd.argoproj.io/sync-options: Delete=false
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 20Gi
---
apiVersion: v1
kind: Namespace
metadata:
  name: shop
  annotations:
    argocd.argoproj.io/sync-options: Delete=confirm
```

What happens when Asha runs `argocd app delete checkout`:

1. The CLI prompts because cascade is on. The API server sees the `/background` finalizer already present (the request names no policy, so it computes the plain finalizer, which is not present, and adds it as well; derived from the code above, the existing `/background` stays first in the list and still wins).
2. The controller finds the tracked live objects. It skips `checkout-db` (`Delete=false`). The `shop` Namespace requires confirmation, so it logs "requires manual confirmation to delete" and waits. The UI shows the pending confirmation.
3. Ravi runs `argocd app confirm-deletion checkout`, which sets `argocd.argoproj.io/deletion-approved` to the current time, later than the deletion timestamp.
4. The controller deletes the highest wave, waits for those objects to disappear, then the next wave, using background propagation for each. Deleting the Namespace object makes Kubernetes delete everything left in it, including the PVC, so `Delete=false` on a resource inside a namespace that Argo CD itself deletes does not protect it. Ravi removes the Namespace from the app and manages it elsewhere.
5. The finalizer is removed and the Application disappears.

Separately, the `shop` project now reports orphans: the hand-made ConfigMap shows up under "Show Orphaned", and `checkout` carries `OrphanedResourceWarning` with `Application has 1 orphaned resources` until someone adopts it into Git or deletes it.

> [!info] Built from `docs/user-guide/orphaned-resources.md`, `docs/user-guide/app_deletion.md`, `docs/user-guide/sync-options.md` ("No Resource Deletion", "Resource Deletion With Confirmation"), `docs/operator-manual/declarative-setup.md` and `controller/appcontroller.go` at v3.6.3. The AppProject and Application were validated against the CRDs at v3.6.3 by this book's checker; the scenario is illustrative and was not executed.

## Under the hood

Orphan detection, in the order the code runs on a refresh:

1. **`controller/appcontroller.go`, the Application informer's `orphanedIndex`.** For each Application in an allowed namespace whose project has `OrphanedResources != nil`, it indexes the Application under its `spec.destination.namespace`. It returns nothing until the project informer has synced.
2. **`handleObjectUpdated`.** When a namespaced object that no Application manages changes, it adds every Application from `ByIndex(orphanedIndex, namespace)` to the set to refresh.
3. **`getResourceTree`.** If the project monitors orphans, `GetNamespaceTopLevelResources` (`controller/cache/cache.go`) returns top-level resources of the destination namespace from the cluster cache, and `warnOrphaned` becomes `IsWarn()`. Managed resources are removed from the map. Candidates are filtered by `k.Namespace != ""`, `IsGroupKindNamePermitted` and `isKnownOrphanedResourceExclusion`. `IterateHierarchyV2` walks each candidate and its children, dropping any whose tracked app name resolves to an existing Application, and any the project does not permit.
4. **Condition and metric.** If there are orphans and warnings are on, it sets the `OrphanedResourceWarning` condition (replacing any previous one); otherwise it clears it. `SetOrphanedResourcesMetric` sets `argocd_app_orphaned_resources_count` with labels `namespace`, `name` and `project`. The orphans are sorted and returned as `OrphanedNodes`.

Deletion:

1. **`server/application/application.go`, `Delete`.** RBAC `get` then `delete` on the Application. Validates the cascade and policy combination, adds or removes propagation-policy finalizers with a merge patch, calls the Kubernetes delete, and emits a `ResourceDeleted` event, "deleted application".
2. **`processAppOperationQueueItem`.** When `app.Operation` is nil and `DeletionTimestamp` is set, calls `finalizeApplicationDeletion`, turns errors into the `DeletionError` condition and a Warning event, and clears the condition on success. A running operation takes precedence: a sync in progress finishes (or is terminated) before deletion proceeds.
3. **`finalizeApplicationDeletion`.** The sequence above. Helpers: `getPermittedAppLiveObjects`, `shouldBeDeleted`, `FilterObjectsForDeletion`, `executePreDeleteHooks`/`executePostDeleteHooks` and `cleanup*` in `controller/hook.go`, `updateFinalizers` (a merge patch of `metadata.finalizers`).
4. **`processProjectQueueItem` and `finalizeProjectDeletion`.** The project finalizer logic.

Deleting a single resource from the UI is a different path: `DeleteResource` deletes one node of the tree (managed, child or orphaned) with foreground propagation by default, `Orphan` propagation with `--orphan`, or background propagation with a zero grace period with `--force` (`argocd app delete-resource`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `kubectl delete application` removed the app but all resources keep running | No propagation-policy finalizer on the Application | Add the finalizer declaratively, or delete with `argocd app delete` (which adds it). To clean up now, recreate the app with the same name so it re-adopts the tracked objects, then cascade-delete |
| App deleted with resources by accident | `argocd app delete` cascades by default; ApplicationSets add the finalizer by default | Use `--cascade=false` deliberately, protect critical objects with `Delete=false` or `Delete=confirm`, restrict `delete` in RBAC |
| App stuck "Deleting", log "N objects remaining for deletion" | A managed object is terminating and blocked by its own finalizer (PVC protection, a namespace waiting for its contents, a custom controller that is down) | Find the object with a deletion timestamp, fix what blocks it. Do not remove Argo CD's finalizer unless you accept leaving resources behind |
| App stuck "Deleting", log "requires manual confirmation to delete" | An object has `Delete=confirm` or `Prune=confirm` | `argocd app confirm-deletion APP`, or the UI button |
| App stuck with `DeletionError` mentioning hooks or manifest generation | PreDelete or PostDelete hook failing, or Git or the repo server unreachable (hooks are rendered from Git at deletion time) | Fix the hook in Git or delete the failing hook object; restore repo access |
| App stuck with `DeletionError` about the project | The AppProject was deleted or is missing | Recreate the project (or fix `spec.project`), then let deletion continue |
| App deleted instantly, resources remain on a cluster | The destination cluster could not be resolved, so the controller dropped the finalizers | Restore the cluster Secret before deleting apps; clean up the cluster by hand otherwise |
| Some resources survive a cascade delete | They are CRDs, carry `Delete=false` or `helm.sh/resource-policy: keep`, are no longer tracked as this app's, or are not permitted by the project | Intended; delete by hand if needed |
| AppProject stuck terminating | Applications still reference it | Delete or move those Applications |
| Constant refreshes and high controller CPU after enabling orphan monitoring | The monitored namespace has many unmanaged, frequently changing objects, or `spec.destination.namespace` is empty | Restrict monitoring to well-scoped namespaces; set the destination namespace; add `ignore` rules |
| Orphan warning never appears even though "Show Orphaned" lists objects | `warn` omitted, which means false | Set `warn: true` |
| An `ignore` rule for a Deployment has no effect | Empty `group` only matches the core group | Set `group: apps` (or `"*"`) |

## Debugging

- **Orphans:** `argocd app resources checkout --orphaned` lists only orphaned resources. The UI's "Show Orphaned" filter shows them in the tree. The metric `argocd_app_orphaned_resources_count{namespace,name,project}` tracks counts over time.
- **Conditions:** `argocd app get checkout` shows `OrphanedResourceWarning` and `DeletionError` conditions with their messages. `kubectl -n argocd get application checkout -o jsonpath='{.metadata.deletionTimestamp}{"\n"}{.metadata.finalizers}'` shows whether deletion has started and what is holding it.
- **Controller log lines** (all from `finalizeApplicationDeletion`): "Deleting resources", "Deleting application's resources with Foreground propagation policy" (or Background), "N objects remaining for deletion", "Resource ... requires manual confirmation to delete", "Successfully deleted N resources", "Unable to get destination cluster", "Resource entries removed from undefined cluster". Project: "Cannot remove project '...' finalizer as it is still referenced by application ...".
- **Events:** a `ResourceDeleted` event "deleted application" from the API server; on failures, a Warning "Unable to delete application resources: ...".
- **Find what blocks a cascade:** list the app's managed resources (`argocd app resources checkout`) and look for objects with a deletion timestamp and their own finalizers, for example `kubectl -n shop get pvc checkout-db -o jsonpath='{.metadata.finalizers}'`.
- **Wait for completion in scripts:** `argocd app wait checkout --delete`.

## When to use each deletion mode

| Goal | Use | Avoid |
|---|---|---|
| Remove an app and everything it deployed | Cascade (`argocd app delete`, or the finalizer declared in Git) | Removing the finalizer to "speed things up" |
| Stop managing resources with Argo CD but keep them running | `argocd app delete --cascade=false` or UI "Non-Cascading" | `kubectl delete` on an app that has the finalizer |
| Faster teardown when Pods take long to stop | `/background` finalizer or `-p background` | Expecting background to skip waiting for the managed objects themselves |
| Keep data volumes across app re-creation | `Delete=false` on the PVC, and do not let the same app delete the namespace | Relying on `Delete=false` inside a namespace the app deletes |
| Require a human for critical objects | `Delete=confirm` on Namespaces or databases | Ad-hoc runbooks |
| Run cleanup outside the cluster on teardown | PostDelete hook | A CI job that races the deletion |
| Find stray objects in tenant namespaces | `orphanedResources` with `warn: true` on projects with dedicated namespaces | Monitoring `kube-system` or shared namespaces |
| Protect projects from deletion while in use | The AppProject finalizer | Hoping nobody deletes the project |

## Sources

- `argo-cd` `docs/user-guide/orphaned-resources.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/user-guide/orphaned-resources.md
- `argo-cd` `docs/user-guide/app_deletion.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/user-guide/app_deletion.md
- `argo-cd` `docs/user-guide/sync-options.md` at v3.6.3, "No Resource Deletion" and "Resource Deletion With Confirmation"
- `argo-cd` `docs/user-guide/sync-waves.md` at v3.6.3, "PreDelete and PostDelete Hooks"
- `argo-cd` `docs/user-guide/helm.md` at v3.6.3 (`helm.sh/resource-policy: keep`)
- `argo-cd` `docs/operator-manual/declarative-setup.md` and `docs/operator-manual/cluster-bootstrapping.md` at v3.6.3
- `argo-cd` `controller/appcontroller.go` at v3.6.3: `handleObjectUpdated`, `isKnownOrphanedResourceExclusion`, `getResourceTree`, `processAppOperationQueueItem`, `processProjectQueueItem`, `finalizeProjectDeletion`, `removeProjectFinalizer`, `shouldBeDeleted`, `getPermittedAppLiveObjects`, `finalizeApplicationDeletion`, `updateFinalizers`, the `orphanedIndex` indexer, `projectFinalizeRetryDelay`
- `argo-cd` `controller/sort_delete.go` at v3.6.3: `FilterObjectsForDeletion`
- `argo-cd` `controller/hook.go` at v3.6.3: `executeHooks`, `cleanupHooks`
- `argo-cd` `controller/state.go` at v3.6.3: `isObjRequiresDeletionConfirmation`
- `argo-cd` `controller/cache/cache.go` at v3.6.3: `GetNamespaceTopLevelResources`, `GetManagedLiveObjs`
- `argo-cd` `controller/metrics/metrics.go` at v3.6.3: `argocd_app_orphaned_resources_count`
- `argo-cd` `gitops-engine/pkg/cache/predicates.go` and `gitops-engine/pkg/cache/cluster.go` (`FindResources`) at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/application_defaults.go`, `types.go` (`CascadedDeletion`, `GetPropagationPolicy`, `IsDeletionConfirmed`, `OrphanedResourcesMonitorSettings`, `ApplicationTree.FindNode`) and `app_project_types.go` at v3.6.3
- `argo-cd` `server/application/application.go` at v3.6.3: `Delete`, `getPropagationPolicyFinalizer`, `DeleteResource`
- `argo-cd` `cmd/argocd/commands/app.go` (`delete`, `confirm-deletion`, `--set-finalizer`) and `app_resources.go` (`--orphaned`) at v3.6.3
- `argo-cd` `applicationset/utils/utils.go` at v3.6.3: default finalizer on generated Applications
- Kubernetes documentation, "Finalizers" and "Garbage Collection" (foreground, background and orphan propagation): https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/ and https://kubernetes.io/docs/concepts/architecture/garbage-collection/ (read 2026-11-30)

## Key takeaways

- Argo CD's "orphaned resource" is a top-level, namespaced, permitted object in an app's destination namespace that no existing Application tracks. Monitoring is per AppProject, costs refreshes, and widens what app permissions can touch.
- `warn` defaults to false; `ignore` rules are globs, and an empty `group` means the core group only.
- Cascade happens if and only if a `resources-finalizer.argocd.argoproj.io` variant is on the Application when the controller handles the deletion. `argocd app delete` adds it by default; `kubectl delete` does not.
- The controller deletes the live, tracked, project-permitted objects wave by wave from the highest wave, waits for each to disappear, and stops at anything terminating or awaiting confirmation.
- CRDs, `Delete=false`, `helm.sh/resource-policy: keep` and unpermitted objects survive a cascade. Deleting a Namespace takes its contents with it regardless.
- PreDelete and PostDelete hooks are rendered from Git at deletion time and block deletion when they fail.
- A missing destination cluster makes the controller drop finalizers and leave resources; a missing project makes deletion fail.

## Common misconceptions

- **"Deleting an Application always deletes its resources."** Only with a propagation-policy finalizer present.
- **"Background propagation means Argo CD does not wait."** It still waits for the managed objects to disappear; only their dependents are left to the garbage collector.
- **"Orphaned means the owner was deleted, like in Kubernetes."** In Argo CD it means "not tracked by any Application" in the destination namespace, top-level only.
- **"Removing the finalizer is the fix for a stuck deletion."** It ends the deletion by skipping cleanup, leaving resources behind. Fix the object that blocks it.
- **"`Delete=false` keeps my PVC no matter what."** Not if the same deletion removes the namespace it lives in.
- **"Enabling orphan monitoring is just a UI filter."** It changes refresh triggers and lets app-level `delete` reach unmanaged objects.

## Self-check questions

1. List the conditions under which a ConfigMap in `shop` is reported as orphaned for `checkout`.
2. An engineer runs `kubectl delete application checkout` on an Application created with `kubectl apply` from a manifest without finalizers. What happens to the resources, and can the engineer still turn this into a cascade delete with `argocd app delete`?
3. Why does a cascade delete with `background` still wait, and for what?
4. An application has been deleting for an hour. The controller log repeats "3 objects remaining for deletion". What do you check first?
5. Which managed objects survive a cascade delete, and why are CRDs among them?
6. Why can a PreDelete hook failure be caused by a Git outage?
7. With `orphanedResources: {}` on a project, does the UI show orphans? Does the app get a warning condition?

> [!success]- Answers
> 1. It is in `checkout`'s destination namespace, has no owner references, is not a managed resource of `checkout`, is not tracked by any other existing Application, its kind is permitted for namespaced resources by the project and passes the destination check, it is not `kube-root-ca.crt`, and no `ignore` rule matches it. And the project has `orphanedResources` set.
> 2. The Application object disappears immediately (no finalizer), and all resources keep running with tracking metadata pointing to a non-existent app. No: once the object is gone there is nothing to delete with the CLI. If it were still terminating for another reason, the API server could not add a finalizer either. Recreating the Application with the same name re-adopts the tracked objects, after which a cascade delete works.
> 3. Background only changes the propagation policy passed when deleting each managed object, so their dependents are garbage-collected later. The controller still re-lists the managed objects and keeps its finalizer until none of the deletable ones remains.
> 4. Find the managed objects with a deletion timestamp and look at their own finalizers or the controller responsible for them (PVC protection, namespace contents, a custom controller that is down). The Application waits as long as any managed object is terminating.
> 5. CRDs (`kube.IsCRD`: deleting one would delete every custom resource of that type cluster-wide), objects with `Delete=false` (resource annotation or app-level option), objects with `helm.sh/resource-policy: keep`, the Application's own object when it manages itself, and objects the project does not permit.
> 6. `executeHooks` calls `GetRepoObjs` to render the manifests at `targetRevision`, so the hooks to create are taken from Git at deletion time. If the repo server cannot reach Git, the step errors and deletion records a `DeletionError`.
> 7. Yes, orphans are computed and shown because the field is present. No warning: `IsWarn()` is false when `warn` is omitted.

## Exercises

1. Read `finalizeApplicationDeletion` and `FilterObjectsForDeletion`. For an app with objects in waves -1, 0 and 5, write down the sequence of controller passes and what each deletes or waits for.
2. Read `isKnownOrphanedResourceExclusion` and write `ignore` rules that hide all Secrets of type TLS created by cert-manager (named `*-tls`), all `apps` Deployments named `debug-*`, and nothing else. Check each rule against the matching logic.
3. Design a deletion policy for a platform with ApplicationSet-generated apps per team: which apps cascade, which use `preserveResourcesOnDeletion`, which objects get `Delete=confirm`, and who has `delete` in RBAC.
4. Predict what happens if you delete the cluster Secret for `staging` while ten Applications targeting it are being cascade-deleted. Then design a safe decommissioning procedure for a cluster.
5. Explain in writing why Argo CD's orphan detection is limited to top-level resources, and what would go wrong if it reported ReplicaSets and Pods too.

## What changed in your mental model?

Before: deleting an Application deletes what it deployed, and "orphaned" is a Kubernetes garbage-collection term. After: deletion is a finalizer-driven, step-by-step controller process whose outcome is decided by which finalizers are present, how you issued the delete, sync waves, per-object annotations, confirmations, hooks rendered from Git and the AppProject. Orphan detection is an opt-in project feature that inspects one namespace, changes refresh behaviour, and extends what Argo CD users can touch.

## Can you explain this to a teammate?

A teammate asks why deleting the same app with `kubectl` and with the Argo CD CLI gave different results, and whether they should just remove the finalizer from a stuck app. In two minutes, explain the propagation-policy finalizer, the default difference between the two commands, and what removing the finalizer leaves behind.

## Red-team this design

> The platform team enables `orphanedResources: {warn: true}` on the shared `default` project, which targets every namespace (`namespace: "*"`) on all clusters, so that "nothing escapes GitOps". Apps are created by developers with `kubectl apply` and have no finalizers. To make deletes "safe", the team tells developers to always use `kubectl delete application`. Stuck deletions are resolved by a cron job that removes all finalizers from any Application that has been terminating for more than five minutes. Cluster decommissioning is done by deleting the cluster Secret first and the Applications afterwards.

What can go wrong?

> [!success]- Discussion
> - **Orphan monitoring on a project spanning every namespace** makes each app inspect its destination namespace, and any change to an unmanaged object in those namespaces refreshes every monitoring app there. Shared namespaces cause refresh storms. And with `delete` on any app, users can delete other teams' unmanaged objects in that namespace through Argo CD. Any app with an empty destination namespace sees the whole cluster as orphans.
> - **`kubectl delete` on apps without finalizers** never cascades, so resources pile up as untracked objects that only orphan monitoring will show. It is "safe" only in the sense of never deleting anything.
> - **The finalizer-removal cron** turns every slow or blocked cascade (a PVC finalizer, a namespace still emptying, a PreDelete hook that takes six minutes) into a half-deleted application, and skips PostDelete cleanup. It also races legitimate confirmations (`Delete=confirm`).
> - **Deleting the cluster Secret first** makes the controller drop finalizers on all apps for that cluster and leave every resource running, which matters if the cluster is reused rather than destroyed.
> - **Better design:** dedicated projects per team with dedicated namespaces and orphan monitoring there; finalizers declared in Git (or ApplicationSets with deliberate `preserveResourcesOnDeletion`); `Delete=confirm` on critical objects; alerts on `DeletionError` and long-terminating apps instead of automatic finalizer removal; decommission by deleting apps first, then the cluster Secret.

## Common interview and system-design question

*"How do you make application deletion safe in a GitOps platform?"* A strong answer explains that Argo CD cascades only through the `resources-finalizer.argocd.argoproj.io` finalizer (and its foreground and background variants), that the CLI adds it by default while `kubectl delete` does not, and that ApplicationSets add it unless told to preserve resources. It covers protections: `Delete=false` and `helm.sh/resource-policy: keep` for data, `Delete=confirm` for namespaces and databases, CRDs never being deleted, the wave-by-wave deletion order, PreDelete and PostDelete hooks rendered from Git, RBAC on `delete`, and the AppProject finalizer. Strong candidates mention the stuck-deletion diagnosis (a terminating managed object or a pending confirmation), the danger of removing finalizers, the destination-cluster edge case, and that orphan monitoring finds strays but expands the blast radius of app permissions.

## What to build next

Audit your Applications: list which have a propagation-policy finalizer and which do not, and decide per app whether that is what you want. Then read [[12 - Reconciliation Timing and Webhooks]] to see when the controller notices changes at all, which also decides how quickly a deletion progresses from one wave to the next.

**Next:** [[12 - Reconciliation Timing and Webhooks]]
