#argocd #applicationset #sync #diff

# Controlling resource modification and deletion

> [!abstract] What you will learn
> - Exactly which parts of a generated Application the ApplicationSet controller owns, and why manual edits are reverted within seconds.
> - The four `applicationsSync` policies, how the controller-wide `--policy` and `--enable-policy-override` decide which one applies, and a configuration trap the sample ConfigMap does not mention.
> - How `ignoreApplicationDifferences` and `preservedFields` let people or other tools change generated Applications, and where the merge patch limits them.
> - The three deletion paths: an Application dropping out of the generated set, the ApplicationSet being deleted, and a non-cascading delete, with what `preserveResourcesOnDeletion`, finalizers and ownerReferences do in each.
> - Why `create-only` and `create-update` do not protect Applications when the ApplicationSet itself is deleted, and the finalizer that does.
> - How the controller adopts an existing Application with the same name, and what dry-run mode really does.
> - How to see what the controller changed and why.

## The problem

Ravi's `platform-addons` ApplicationSet from [[04 - Matrix, Merge and Post Selectors]] manages 27 Applications. Three things happen in one week.

On Monday, an on-call engineer disables auto-sync on `cert-manager-prod` from the UI to stop a bad rollout. Ten seconds later auto-sync is back on and the rollout continues. On Wednesday, someone renames the `addons/external-dns` directory to `addons/dns`. The Git generator stops producing `external-dns`, the controller deletes the three `external-dns-*` Applications, and their finalizer deletes the running external-dns Deployments in every cluster before the new `dns-*` Applications have synced. On Friday, Ravi deletes the ApplicationSet to recreate it with a new name, after setting `applicationsSync: create-update` "to be safe". All 27 Applications and every add-on in every cluster are deleted.

Each surprise is the controller doing exactly what it is designed to do. This chapter explains what the controller owns, what it may write, how to carve out exceptions, and how deletion cascades from an ApplicationSet to Applications to cluster resources, all from `applicationset/controllers/applicationset_controller.go` and its helpers at v3.6.3. [[01 - ApplicationSet Controller Architecture]] describes the reconcile loop around these steps.

## What the controller owns

The controller treats generated Applications as fully derived objects. On every reconcile, `createOrUpdateInCluster` builds each desired Application and writes these fields over the live one:

| Field | What the controller does | Exceptions |
|---|---|---|
| `spec` | Replaced with the rendered spec (`found.Spec = generatedApp.Spec`), after both sides are normalized with `NormalizeApplicationSpec` to avoid fighting the application controller over defaults | `ignoreApplicationDifferences` |
| `metadata.annotations` | Replaced with the template's annotations | Keys in `spec.preservedFields.annotations`, the controller-wide preserved list, and three built-in keys (`defaultPreservedAnnotations`): `notified.notifications.argoproj.io`, `argocd.argoproj.io/refresh`, `argocd.argoproj.io/hydrate` |
| `metadata.labels` | Replaced with the template's labels | Keys in `spec.preservedFields.labels` and the controller-wide preserved list |
| `metadata.finalizers` | Replaced with the rendered finalizers (including the default resources finalizer from [[05 - ApplicationSet Templates and Go Templates]]) | Any live finalizer starting with `pre-delete-finalizer.argocd.argoproj.io` or `post-delete-finalizer.argocd.argoproj.io` is kept (`defaultPreservedFinalizers`), so PreDelete and PostDelete hooks keep working |
| `metadata.ownerReferences` | A controller ownerReference to the ApplicationSet is set (`controllerutil.SetControllerReference`) | None |
| `operation` | Copied only if the desired Application has one; progressive syncs use this to trigger syncs ([[07 - Progressive Syncs]]) | Otherwise left alone |

`status` is never written by this path. Other metadata (for example `metadata.namespace`, `uid`) is not touched.

The controller also *watches* these fields. `shouldRequeueForApplication` requeues the owning ApplicationSet whenever an owned Application's spec, annotations, labels or finalizers change. A manual edit is therefore not reverted "at the next poll"; it triggers a reconcile immediately, and the edit is overwritten as soon as that reconcile runs. That is Monday's surprise: the UI toggle changed `spec.syncPolicy`, the change triggered a reconcile, and the controller restored the template's `automated` block.

### How an update is computed

`utils.CreateOrUpdate` in `applicationset/utils/createOrUpdate.go` replaces controller-runtime's function of the same name:

1. Get the live Application. If it does not exist, run the mutate function and create it (event `created Application "<name>"`).
2. Keep a copy of the live object, run the mutate function (the field table above) on the live object, and normalize the live copy's spec.
3. If `ignoreApplicationDifferences` is set, run both through Argo CD's diff normalizer (`argodiff.Normalize`), which *removes* the ignored fields from both sides. The jq timeout is the normalizer default of 1 second (`DefaultJQExecutionTimeout`), because the controller passes empty `IgnoreNormalizerOpts`.
4. If the two are equal (`appEquality.DeepEqual`, which compares quantities, times and destinations semantically), do nothing.
5. Otherwise send a JSON merge patch from the normalized live copy to the desired object (`client.MergeFrom`). At debug level the patch is logged as `patching application` with a `patch` field. Event `updated Application "<name>"`.

Because the ignored fields were removed from both sides before the patch was computed, the patch does not mention them and the live values survive.

## Policies: which writes are allowed

`spec.syncPolicy.applicationsSync` names one of four policies (`ApplicationsSyncPolicy` in `pkg/apis/application/v1alpha1/applicationset_types.go`):

| Policy | Create | Update | Delete Applications no longer generated | Reconcile code path |
|---|---|---|---|---|
| `sync` (default) | Yes | Yes | Yes | `createOrUpdateInCluster`, then `deleteInCluster` |
| `create-update` | Yes | Yes | No | `createOrUpdateInCluster` only |
| `create-delete` | Yes | No | Yes | `createInCluster`, then `deleteInCluster` |
| `create-only` | Yes | No | No | `createInCluster` only |

`AllowUpdate()` is true for `create-update` and `sync`; `AllowDelete()` for `sync` and `create-delete`. `createInCluster` filters the desired list down to names that the ApplicationSet does not already own and passes only those to the create-or-update path, so existing Applications are never patched. A template change under `create-only` or `create-delete` therefore never reaches existing Applications; only new ones get the new template.

### Who chooses the policy

`utils.DefaultPolicy` in `applicationset/utils/policy.go` decides:

```go
func DefaultPolicy(appSetSyncPolicy *argov1alpha1.ApplicationSetSyncPolicy, controllerPolicy argov1alpha1.ApplicationsSyncPolicy, enablePolicyOverride bool) argov1alpha1.ApplicationsSyncPolicy {
	if appSetSyncPolicy == nil || appSetSyncPolicy.ApplicationsSync == nil || !enablePolicyOverride {
		return controllerPolicy
	}
	return *appSetSyncPolicy.ApplicationsSync
}
```

The two inputs come from the controller's flags in `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`:

| Flag | Environment variable, `argocd-cmd-params-cm` key | Default |
|---|---|---|
| `--policy` | `ARGOCD_APPLICATIONSET_CONTROLLER_POLICY`, `applicationsetcontroller.policy` | Empty, which maps to `sync` (`utils.Policies[""]`). Any value outside the four names stops the controller at start-up with `Policy value can be: sync, create-only, create-update, create-delete, default value: sync` |
| `--enable-policy-override` | `ARGOCD_APPLICATIONSET_CONTROLLER_ENABLE_POLICY_OVERRIDE`, `applicationsetcontroller.enable.policy.override` | `policy == ""`: true when no controller policy is set, false as soon as one is |

So there are three regimes:

- **No controller policy (default):** every ApplicationSet uses its own `applicationsSync`, or `sync` if unset.
- **Controller policy set, override not enabled:** every ApplicationSet uses the controller policy. Its own `applicationsSync` is silently ignored. This is the setting [[08 - ApplicationSet Security]] recommends for multi-tenant controllers, because tenants cannot weaken it.
- **Controller policy set, override enabled:** ApplicationSets that set `applicationsSync` use theirs, the rest use the controller's. A tenant can loosen the policy, so this is a convenience, not a control.

> [!warning] An explicit `false` with no policy disables every per-ApplicationSet policy
> The comment in `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 says that if `applicationsetcontroller.policy` is empty, the override flag "has no effect". The code disagrees: `ParseBoolFromEnv` returns `false` for the string `false`, `DefaultPolicy` then returns the controller policy, and an empty controller policy is `sync`. Derived from the code: `policy: ""` with `enable.policy.override: "false"` makes every ApplicationSet use `sync`, ignoring any `applicationsSync: create-update` it declares. Leave the override key empty unless you also set a policy.

### Policies do not protect what the template does

A policy limits what the ApplicationSet controller writes to *Application* objects. It says nothing about what those Applications then do in clusters. An Application created under `create-only` still syncs, self-heals and prunes according to its own `syncPolicy` ([[07 - Automated Sync, Self-Heal and Prune]]). The docs make the same point under "Prevent an Application's child resources from being modified": to pause changes to cluster resources, remove `automated` from the template, and keep `prune` off for extra safety.

## Carving out exceptions

### ignoreApplicationDifferences

`spec.ignoreApplicationDifferences` is a list of rules. Each rule has an optional `name` (one Application; omitted means all) and `jsonPointers` (RFC 6901 paths such as `/spec/syncPolicy`, a JSON Pointer being a slash-separated path into a JSON document) or `jqPathExpressions` (jq path expressions, jq being a JSON query language). `ToApplicationIgnoreDifferences` turns each rule into an Application-level `ResourceIgnoreDifferences` for group `argoproj.io`, kind `Application`, and `BuildIgnoreDiffConfig` feeds them to the same normalizer that Application diffs use ([[03 - Diff Customization and ignoreDifferences]]).

The documented use case is letting people pause auto-sync on one Application: ignore `/spec/syncPolicy` and the controller no longer restores it. Ignoring `/spec/source/targetRevision` for one Application lets someone pin a hotfix branch without editing the ApplicationSet.

> [!warning] Lists are replaced whole
> The update is a JSON merge patch, and in a merge patch a changed list is replaced entirely. `Controlling-Resource-Modification.md` gives the example: with `sources` holding two entries and the first entry's `targetRevision` ignored, a change to the second entry's `targetRevision` in the ApplicationSet replaces the whole `sources` list and resets the ignored field. Ignore rules inside lists only hold while nothing else in that list changes. The docs link issue #15975 for a possible fix.

Ignoring a field also means the ApplicationSet can no longer change it. If you ignore `/spec/syncPolicy` and later edit the template's sync policy, existing Applications keep whatever they have. A field ignored for every Application is effectively `create-only` for that field.

### preservedFields and global preserved keys

`spec.preservedFields.annotations` and `.labels` list keys whose live values are copied into the desired Application before it is written. The controller-wide equivalents are `--preserved-annotations` and `--preserved-labels` (`ARGOCD_APPLICATIONSET_CONTROLLER_GLOBAL_PRESERVED_ANNOTATIONS` and `..._LABELS`, keys `applicationsetcontroller.global.preserved.annotations` and `.labels`), comma-separated. Preservation applies only to keys that exist on the live Application: if the template also sets the key, the live value wins, because the copy runs after rendering (`createOrUpdateInCluster`).

Use preserved fields for annotations that other tools write as state: for example a notifications subscription added by a team, or an annotation a cost tool sets. The docs note that `ignoreApplicationDifferences` can do the same per Application, but only preserved fields can be set controller-wide.

## Deletion

Three different events delete things, and they are controlled by different settings.

```mermaid
flowchart TB
  A["Application dropped from the generated set"] -->|"policy allows delete"| D1["controller deletes the Application"]
  B["ApplicationSet deleted"] -->|"Kubernetes garbage collection via ownerReference"| D2["Applications deleted"]
  C["ApplicationSet deleted with --cascade=orphan"] --> D3["ownerReferences removed, Applications kept"]
  D1 --> F{"Application has resources finalizer?"}
  D2 --> F
  F -->|"yes"| R1["application controller deletes cluster resources"]
  F -->|"no, preserveResourcesOnDeletion"| R2["cluster resources kept, no longer managed"]
```

### 1. An Application drops out of the generated set

`deleteInCluster` lists the Applications this ApplicationSet owns (a field index on the controller ownerReference, `.metadata.controller`), and deletes every one whose name is not in the generated list. It compares against *all* generated Applications, including ones that failed validation, so an Application that becomes invalid is not deleted (the comment: "we want to be able to delete applications in error/invalid state"). Each deletion emits the event `Deleted Application "<name>"` and the log line `Deleted application`. Deletions run with `--concurrent-application-updates` parallelism (default 1, range 1 to 200), as do creates and updates.

What happens to the cluster resources is decided by the Application's finalizers, not by the ApplicationSet. With the default `resources-finalizer.argocd.argoproj.io`, the application controller deletes every resource the Application manages, wave by wave ([[11 - Orphaned Resources, Finalizers and Application Deletion]]). That is Wednesday's surprise: a directory rename is "remove one Application, add another", and the removal cascades.

Before deleting, `removeFinalizerOnInvalidDestination` checks the Application's destination. If the cluster cannot be resolved, or matches no registered cluster by server or name, it removes the exact finalizer `resources-finalizer.argocd.argoproj.io` with a merge patch, logs `Updating application finalizer before deletion, because application has an invalid destination` and emits an `Updated` event, so the Application does not hang in deletion forever waiting for a cluster that no longer exists. Resources on that cluster, if it still exists somewhere, are left behind.

Guards against unwanted deletion of this kind:

- A policy without delete (`create-update` or `create-only`).
- `preserveResourcesOnDeletion: true`, so a deleted Application leaves its resources running.
- `Delete=false` or `Delete=confirm` on critical resources in Git ([[11 - Orphaned Resources, Finalizers and Application Deletion]]).
- Progressive syncs with `deletionOrder: Reverse`, which deletes in reverse step order when the ApplicationSet itself is deleted ([[07 - Progressive Syncs]]).

### preserveResourcesOnDeletion

`spec.syncPolicy.preserveResourcesOnDeletion` has one effect: when it is true, `RenderTemplateParams` does not add `resources-finalizer.argocd.argoproj.io` to Applications whose template has no finalizers. Two consequences follow from the field table above:

- **It is applied through updates.** Turning it on removes the finalizer from existing Applications only if the policy allows updates. Under `create-only` or `create-delete`, existing Applications keep the finalizer and still cascade.
- **Template finalizers win.** If the template lists finalizers (for example the `/background` variant), the default is not added and `preserveResourcesOnDeletion` changes nothing; the template's finalizers are what the Applications get.

The field name is easy to misread: it preserves the Applications' *cluster resources* when an Application is deleted. It does not prevent Applications from being deleted.

### 2. The ApplicationSet is deleted

Generated Applications carry a controller ownerReference to the ApplicationSet, with `blockOwnerDeletion: true`. When the ApplicationSet is deleted, the Kubernetes garbage collector deletes them, and their finalizers then delete cluster resources. `docs/operator-manual/applicationset/Application-Deletion.md` sums it up: "the lifecycle of the `ApplicationSet`, the `Application`, and the `Application`'s resources, are equivalent". `argocd appset delete` sends a plain delete (`Server.Delete` with empty `DeleteOptions`), so it always cascades to the Applications; the CLI prompts before doing so unless `--yes` is given.

The controller only gets involved if the ApplicationSet has a finalizer, because otherwise it is gone before the controller sees a `deletionTimestamp`. In the deletion branch of `Reconcile`:

1. If the effective policy does not allow delete, `removeOwnerReferencesOnDeleteAppSet` clears the ownerReferences of every owned Application, so the garbage collector has nothing to cascade to.
2. If progressive syncs are enabled with `deletionOrder: Reverse`, it deletes the Applications step by step in reverse ([[07 - Progressive Syncs]]).
3. It removes `resources-finalizer.argocd.argoproj.io` from the ApplicationSet.

That is Friday's surprise. `create-update` stops the *controller* from deleting Applications, but the *garbage collector* deletes them through ownerReferences when the ApplicationSet goes away. The docs warn about this under both policies ("It doesn't prevent Application controller from deleting Applications according to ownerReferences when deleting ApplicationSet") and give the fix: put the finalizer on the ApplicationSet and delete with background cascading.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: platform-addons
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  goTemplate: true
  syncPolicy:
    applicationsSync: create-update
  generators:
    - list:
        elements:
          - cluster: in-cluster
  template:
    metadata:
      name: 'addons-{{.cluster}}'
    spec:
      project: platform
      source:
        repoURL: https://git.example.com/platform/addons.git
        targetRevision: main
        path: addons
      destination:
        name: '{{.cluster}}'
        namespace: addons
```

> [!danger] Foreground deletion races the controller
> With foreground cascading (`kubectl delete --cascade=foreground`), the garbage collector deletes dependents while the owner still exists, so it may delete the Applications before the controller has removed their ownerReferences. The docs: "If you use foreground cascading deletion, there's no guarantee to preserve applications." Use the default background cascading.

### 3. Non-cascading delete

`kubectl delete applicationset platform-addons --cascade=orphan` deletes only the ApplicationSet. Kubernetes removes the ownerReference from the Applications and leaves them in place. They still carry `resources-finalizer.argocd.argoproj.io`, so deleting any of them later still deletes its resources; the docs warn about exactly this. `argocd appset delete` has no orphan option.

### Re-creating an ApplicationSet adopts Applications

`CreateOrUpdate` first *gets* an Application by name and patches it if it exists. The mutate function then calls `controllerutil.SetControllerReference`, which (controller-runtime v0.24.1, the version in `go.mod`) fails with an "already owned" error only if the object already has a controller reference to a *different* object, compared by API group, kind and name, not by UID. Derived from those two facts:

- An Application with no controller owner (orphaned by `--cascade=orphan`, or created by hand) and the same name as a generated one is **adopted**: the ApplicationSet sets itself as controller and overwrites its spec and metadata. This even happens under `create-only`, because `createInCluster` only skips names the ApplicationSet already owns.
- A new ApplicationSet with the *same name* as the deleted one also adopts Applications that still reference the old one, because the reference is compared by name.
- An Application controlled by a *different* ApplicationSet fails with an error, the reconcile stops with `UpdateApplicationError` (or `CreateApplicationError` under the create-only policies), and nothing after it, including deletes, runs in that reconcile.

This is the supported way to rename or rebuild an ApplicationSet without touching workloads: delete with `--cascade=orphan`, then apply the new ApplicationSet with templates that produce the same Application names. It is also why two ApplicationSets in one namespace must never generate the same names.

## Dry-run mode

The controller has a `--dry-run` flag (`ARGOCD_APPLICATIONSET_CONTROLLER_DRY_RUN`, key `applicationsetcontroller.dryrun`, default false). The docs at v3.6.3 spell it `--dryrun true`; the flag defined in the code is `--dry-run`. It sets `DryRun` on the controller-runtime client options, so every create, patch, update and delete the controller sends is a Kubernetes server-side dry run: validated by the API server, never persisted. The docs call it a "read only" mode. Status updates go through the same client, so do not trust the ApplicationSet's conditions in this mode; read the controller logs to see what it would have done.

For previews of a single ApplicationSet, `argocd appset create --dry-run ./appset.yaml -o json | jq -r '.status.resources[].name'` (from `Controlling-Resource-Modification.md`) and `argocd appset generate` ([[04 - Matrix, Merge and Post Selectors]]) are lighter than switching the whole controller.

## Example

Ravi rebuilds the add-on setup so the three surprises cannot happen again. Controller-wide, he sets `create-update` without override and preserves a team annotation:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  applicationsetcontroller.policy: create-update
  applicationsetcontroller.global.preserved.annotations: "example.com/oncall-note"
```

The ApplicationSet keeps cluster resources when an Application is removed, lets on-call engineers pause auto-sync on any Application and pin a hotfix revision on one, and carries the finalizer so deleting it does not cascade:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: platform-addons
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  syncPolicy:
    preserveResourcesOnDeletion: true
  ignoreApplicationDifferences:
    - jsonPointers:
        - /spec/syncPolicy
    - name: cert-manager-prod
      jsonPointers:
        - /spec/source/targetRevision
  preservedFields:
    labels:
      - example.com/maintenance
  generators:
    - matrix:
        generators:
          - git:
              repoURL: https://git.example.com/platform/addons.git
              revision: main
              directories:
                - path: addons/*
          - clusters:
              selector:
                matchLabels:
                  addons.example.com/enabled: "true"
  template:
    metadata:
      name: '{{.path.basename}}-{{.name}}'
    spec:
      project: platform
      source:
        repoURL: https://git.example.com/platform/addons.git
        targetRevision: main
        path: '{{.path.path}}'
      destination:
        server: '{{.server}}'
        namespace: '{{.path.basename}}'
      syncPolicy:
        automated:
          prune: true
          selfHeal: true
        syncOptions:
          - CreateNamespace=true
```

Replaying the week:

1. **Monday.** The engineer disables auto-sync on `cert-manager-prod`. The change triggers a reconcile, but `/spec/syncPolicy` is removed from both sides before comparison, so the controller sees no difference and the toggle stays. The `example.com/oncall-note` annotation the engineer adds is preserved by the global setting.
2. **Wednesday.** The rename drops `external-dns-*` from the generated set. The controller policy is `create-update`, so `deleteInCluster` is never called; the old Applications stay, no longer updated, and the new `dns-*` Applications are created next to them. Both sets now manage the same resources, so the team must delete the old Applications on purpose, and even then `preserveResourcesOnDeletion` means no finalizer, so the running Deployments survive and the new Applications take them over.
3. **Friday.** Deleting the ApplicationSet sets its `deletionTimestamp`. The effective policy forbids delete, so the controller strips the ownerReferences, removes the finalizer, and the ApplicationSet disappears. The 27 Applications keep running. The recreated ApplicationSet with templates producing the same names adopts them.

The trade-offs are real: stale Applications accumulate under `create-update` and need a cleanup process, and ignoring `/spec/syncPolicy` means template changes to the sync policy no longer reach existing Applications.

> [!info] Built from `docs/operator-manual/applicationset/Controlling-Resource-Modification.md`, `Application-Deletion.md` and `docs/operator-manual/argocd-cmd-params-cm.yaml`, and from `applicationset/controllers/applicationset_controller.go`, `applicationset/utils/createOrUpdate.go` and `policy.go` at v3.6.3. The ApplicationSets were validated against the CRD at v3.6.3 by this book's checker; the week was derived from the code and not executed.

## Under the hood

The write and delete path, in the order `Reconcile` runs it after generation and validation:

1. **Deletion branch first.** If `DeletionTimestamp` is set: `DefaultPolicy(...).AllowDelete()`; if false, `removeOwnerReferencesOnDeleteAppSet` (sets `ownerReferences` to an empty list and calls `Update` on each owned Application). Then `PerformReverseDeletion` for `deletionOrder: Reverse`, then `controllerutil.RemoveFinalizer` for `ResourcesFinalizerName` and `Update`. Return.
2. **Generation and validation** ([[04 - Matrix, Merge and Post Selectors]], [[05 - ApplicationSet Templates and Go Templates]]). Any generation error returns before step 3 with `RequeueAfter` of 3 minutes, so no writes happen. Validation errors only drop the invalid Applications from `validApps`.
3. **Sort.** `validApps` is sorted by name "so they are updated/created in the same order, and condition errors are the same".
4. **Write.** If `AllowUpdate()`: `createOrUpdateInCluster(validApps)`; else `createInCluster(validApps)`, which lists owned Applications with `getCurrentApplications` and keeps only new names. Both run an `errgroup` limited by `concurrency()`. Per Application: normalize the spec, `utils.CreateOrUpdate` with the mutate function (spec, operation, preserved annotations and labels, preserved hook finalizers, `SetControllerReference`), events and logs per action. Errors are collected and the one for the lexicographically first name is returned (`firstAppError`), setting `ErrorOccurred` with `UpdateApplicationError` or `CreateApplicationError`; `Reconcile` returns the error, so deletes are skipped.
5. **`utils.CreateOrUpdate`.** Get, create if missing, else mutate, normalize live, `applyIgnoreDifferences` (stamps the Application GVK on both copies so the rules match, converts to unstructured, `argodiff.Normalize`, re-normalizes both specs), `appEquality.DeepEqual`, `client.MergeFrom` patch.
6. **Delete.** If `AllowDelete()`: `deleteInCluster(generatedApplications)`: `utils.ListClusters` from the cluster informer, owned Applications, and for each one not generated, `removeFinalizerOnInvalidDestination` then `r.Delete`. Errors set `DeleteApplicationError`.
7. **Status.** `getCurrentApplications` again and `updateResourcesStatus` write `status.resources`, so the status reflects what now exists.

Policy and flags: `utils.Policies` and `DefaultPolicy` in `applicationset/utils/policy.go`; flag definitions for `--policy`, `--enable-policy-override`, `--dry-run`, `--preserved-annotations`, `--preserved-labels` and `--concurrent-application-updates` in `cmd/argocd-applicationset-controller/commands/applicationset_controller.go`; `AllowUpdate` and `AllowDelete` on `ApplicationsSyncPolicy`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Manual change to a generated Application reverted within seconds | The controller owns spec, labels, annotations and finalizers, and an edit triggers a reconcile | `ignoreApplicationDifferences` for that field, `preservedFields` for labels and annotations, or change the ApplicationSet |
| Ignored field inside `sources` reset anyway | Another change in the same list; merge patches replace lists whole | Avoid relying on ignore rules inside lists that change |
| `applicationsSync: create-update` has no effect, Applications deleted | A controller `--policy` is set and override is not enabled, or override was set to `false` with an empty policy | Check `argocd-cmd-params-cm`; set the controller policy you want, or enable override deliberately |
| Template change never reaches existing Applications | Policy `create-only` or `create-delete`, or the field is ignored | Switch policy, or remove the ignore rule |
| Renamed directory or removed list entry deleted workloads | Policy allows delete and the Application had the resources finalizer | `create-update`, `preserveResourcesOnDeletion`, `Delete=false` on critical resources, review generator inputs |
| Deleting the ApplicationSet deleted every Application despite `create-update` | No finalizer on the ApplicationSet, so the garbage collector cascaded through ownerReferences | Add `resources-finalizer.argocd.argoproj.io` to the ApplicationSet and use background cascade, or `--cascade=orphan` |
| Applications deleted despite the finalizer and policy | Foreground cascading raced the controller | Use background cascading |
| Orphaned Applications later deleted their resources | They still carry the resources finalizer after `--cascade=orphan` | Remove the finalizer first if the resources must survive, or set `preserveResourcesOnDeletion` before orphaning |
| `preserveResourcesOnDeletion: true` but resources still deleted | Policy has no update so existing Applications kept the finalizer, or the template sets its own finalizers | Allow updates once, or remove finalizers from the template |
| A hand-made Application was overwritten | Same name as a generated Application, so it was adopted | Rename one of them; never hand-create names an ApplicationSet generates |
| `UpdateApplicationError` mentioning an existing controller owner, deletes no longer happen | Two ApplicationSets generate the same name in one namespace | Make names unique per ApplicationSet |
| Application stuck "Deleting" after removal from the set | Its own finalizer waits for resources, for example a blocked PVC | See [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| Controller makes no changes, logs look normal, conditions stale | `applicationsetcontroller.dryrun: "true"` | Turn dry-run off |
| Controller exits at start-up with `Policy value can be: ...` | Misspelt `--policy` value | Use one of the four names |
| Applications updated on every reconcile | A normalized difference the controller cannot settle (for example a non-deterministic template value) | Read the debug patch log; fix the template ([[05 - ApplicationSet Templates and Go Templates]]) |

## Debugging

- **See every patch.** Set `applicationsetcontroller.log.level: debug` in `argocd-cmd-params-cm` (the docs' "Debugging unexpected changes to Applications"). The controller logs `patching application` with the merge patch as a `patch` field, and a `received update event from owning an application` line with a `requeue` field for each Application change it notices.
- **Events on the ApplicationSet.** `kubectl -n argocd get events --field-selector involvedObject.kind=ApplicationSet,involvedObject.name=platform-addons` shows `created`, `updated` and `Deleted` events per Application, and `Updated` with "finalizer before deletion, because application has an invalid destination". Unchanged Applications emit no event.
- **Log lines** (in `argocd-applicationset-controller`): `created Application`, `updated Application` (info), `unchanged Application` (debug), `failed to <action> Application`, `Deleted application`, `failed to delete Application`, `Updating application finalizer before deletion, because application has an invalid destination`, and in the deletion branch at debug level `ApplicationSet policy does not allow to delete` and `ownerReferences referring <name> is deleted from generated applications`.
- **Conditions.** `argocd appset get platform-addons`: `ErrorOccurred` with `UpdateApplicationError`, `CreateApplicationError` or `DeleteApplicationError` names the first failing Application's error.
- **Ownership and finalizers.** `kubectl -n argocd get applications -o custom-columns=NAME:.metadata.name,OWNER:.metadata.ownerReferences[0].name,FINALIZERS:.metadata.finalizers` shows which Applications an ApplicationSet owns and which will cascade.
- **Effective policy.** Read `applicationsetcontroller.policy` and `applicationsetcontroller.enable.policy.override` in `argocd-cmd-params-cm`, or the environment of the `argocd-applicationset-controller` Deployment, and apply the `DefaultPolicy` rule above.
- **What the ApplicationSet owns now.** `kubectl -n argocd get applicationset platform-addons -o jsonpath='{.status.resources[*].name}'`.

## When to use each control

| Goal | Use | Avoid |
|---|---|---|
| Let a tool or person change one field of generated Applications | `ignoreApplicationDifferences` on that field | Relying on it inside lists that change |
| Keep annotations or labels other tools write | `preservedFields`, or the controller-wide preserved lists | Ignore rules on all of `/metadata` |
| Never delete Applications because of generator output | `create-update` (controller-wide in multi-tenant setups) | Per-ApplicationSet policy when tenants could override it |
| Freeze existing Applications completely | `create-only` | Expecting it to stop syncs; it only stops writes to Applications |
| Keep workloads when an Application is deleted | `preserveResourcesOnDeletion: true`, applied while updates are allowed | Expecting it to keep Applications |
| Delete an ApplicationSet but keep its Applications | Finalizer on the ApplicationSet plus a non-delete policy and background cascade, or `--cascade=orphan` | `create-update` alone; foreground cascade |
| Rename or rebuild an ApplicationSet | `--cascade=orphan`, then an ApplicationSet that produces the same names | Delete and recreate with cascade |
| Staged deletion across a fleet | `deletionOrder: Reverse` with progressive syncs ([[07 - Progressive Syncs]]) | Deleting by hand cluster by cluster |
| Test a controller configuration without writes | `--dry-run` | Leaving it on in production |

## Sources

- `argo-cd` `docs/operator-manual/applicationset/Controlling-Resource-Modification.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/applicationset/Controlling-Resource-Modification.md
- `argo-cd` `docs/operator-manual/applicationset/Application-Deletion.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/applicationset/Application-Deletion.md
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 (`applicationsetcontroller.*` keys)
- `argo-cd` `applicationset/controllers/applicationset_controller.go` at v3.6.3: `Reconcile`, `createOrUpdateInCluster`, `createInCluster`, `getCurrentApplications`, `deleteInCluster`, `concurrency`, `firstAppError`, `removeFinalizerOnInvalidDestination`, `removeOwnerReferencesOnDeleteAppSet`, `appControllerIndexer`, `SetupWithManager`, `getApplicationOwnsHandler`, `shouldRequeueForApplication`, `defaultPreservedAnnotations`, `defaultPreservedFinalizers`
- `argo-cd` `applicationset/utils/createOrUpdate.go` at v3.6.3: `CreateOrUpdate`, `BuildIgnoreDiffConfig`, `applyIgnoreDifferences`, `appEquality`, `LogPatch`
- `argo-cd` `applicationset/utils/policy.go` at v3.6.3: `Policies`, `DefaultPolicy`
- `argo-cd` `applicationset/utils/utils.go` at v3.6.3: `RenderTemplateParams` (default finalizer)
- `argo-cd` `pkg/apis/application/v1alpha1/applicationset_types.go` at v3.6.3: `ApplicationsSyncPolicy`, `AllowUpdate`, `AllowDelete`, `ApplicationSetSyncPolicy`, `ApplicationPreservedFields`, `ApplicationSetIgnoreDifferences`, `ToApplicationResourceIgnoreDifferences`
- `argo-cd` `pkg/apis/application/v1alpha1/application_defaults.go` and `application_annotations.go` at v3.6.3: finalizer and annotation names
- `argo-cd` `util/argo/normalizers/diff_normalizer.go` at v3.6.3: `IgnoreNormalizerOpts`, `DefaultJQExecutionTimeout`
- `argo-cd` `util/env/env.go` at v3.6.3: `ParseBoolFromEnv`
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` at v3.6.3: `--policy`, `--enable-policy-override`, `--dry-run`, `--preserved-annotations`, `--preserved-labels`, `--concurrent-application-updates`
- `argo-cd` `manifests/base/applicationset-controller/argocd-applicationset-controller-deployment.yaml` at v3.6.3: environment variables and ConfigMap keys
- `argo-cd` `cmd/argocd/commands/applicationset.go` (`delete`, `create --dry-run`) and `server/applicationset/applicationset.go` (`Delete`) at v3.6.3
- controller-runtime v0.24.1, `pkg/controller/controllerutil/controllerutil.go`: `SetControllerReference`, `referSameObject`: https://github.com/kubernetes-sigs/controller-runtime/blob/v0.24.1/pkg/controller/controllerutil/controllerutil.go
- Kubernetes documentation, "Owners and Dependents" and "Garbage Collection" (cascading deletion, foreground, background, orphan): https://kubernetes.io/docs/concepts/overview/working-with-objects/owners-dependents/ and https://kubernetes.io/docs/concepts/architecture/garbage-collection/ (read 2026-11-30)
- RFC 7386, JSON Merge Patch (lists are replaced): https://www.rfc-editor.org/rfc/rfc7386 and RFC 6901, JSON Pointer: https://www.rfc-editor.org/rfc/rfc6901

## Key takeaways

- The controller owns generated Applications' spec, annotations, labels, finalizers and controller ownerReference, and an edit to any of them triggers an immediate reconcile that reverts it.
- Exceptions: `ignoreApplicationDifferences` (fields removed from both sides before a merge patch, which replaces lists whole), `preservedFields` and the global preserved keys, and three built-in annotations plus the hook finalizers.
- Policies limit writes to Applications: `sync`, `create-update`, `create-delete`, `create-only`. A controller `--policy` overrides the ApplicationSet's unless `--enable-policy-override` is true, which is the default only when no controller policy is set.
- An Application dropping out of the set is deleted by the controller (if the policy allows), and its finalizer decides whether cluster resources go too. `preserveResourcesOnDeletion` just omits that finalizer, and only reaches existing Applications through updates.
- Deleting an ApplicationSet cascades through Kubernetes garbage collection regardless of policy, unless the ApplicationSet has a finalizer and the policy forbids delete (background cascade), or you delete with `--cascade=orphan`.
- The controller adopts unowned Applications with matching names, which is how you rebuild an ApplicationSet safely and why names must not collide.
- Debug with debug-level patch logs, ApplicationSet events and the effective policy.

## Common misconceptions

- **"`create-update` means my Applications can never be deleted."** Only the controller's own deletes are blocked. The garbage collector still deletes them when the ApplicationSet is deleted, unless the ApplicationSet has a finalizer.
- **"`preserveResourcesOnDeletion` keeps Applications."** It keeps the Applications' cluster resources by omitting the resources finalizer.
- **"The ApplicationSet's `applicationsSync` always applies."** It is ignored whenever a controller policy is set without override, and when override is explicitly `false`.
- **"`create-only` stops changes to my clusters."** It stops writes to Application objects. The Applications still sync on their own.
- **"Edits are reverted at the next 3-minute poll."** An edit to an owned field triggers a reconcile at once.
- **"`--cascade=orphan` makes everything safe."** The orphaned Applications keep their resources finalizer and will cascade if deleted later.
- **"The controller never touches Applications it did not create."** It adopts any unowned Application whose name it generates.

## Self-check questions

1. An engineer adds a label `example.com/maintenance=true` to a generated Application. Under what configurations does the label survive?
2. The controller runs with `applicationsetcontroller.policy: create-update` and nothing else. An ApplicationSet sets `applicationsSync: sync` and removes an element. What happens?
3. Why does ignoring `/spec/sources/0/targetRevision` not always protect a pinned revision?
4. Ravi turns on `preserveResourcesOnDeletion` for an ApplicationSet with policy `create-only`, then removes a cluster. Are the resources on that cluster kept?
5. Describe step by step what happens when an ApplicationSet with no finalizer is deleted with `kubectl delete`, and how the outcome changes with the finalizer and `create-update`.
6. What is the safe procedure to rename an ApplicationSet without disturbing workloads, and which code behaviour makes it work?
7. A generated Application's cluster was removed from Argo CD, and the Application drops out of the set. Why does its deletion not hang?
8. Two ApplicationSets in `argocd` both generate `metrics-server-prod`. What does each controller reconcile do?

> [!success]- Answers
> 1. With `spec.preservedFields.labels: [example.com/maintenance]` or the key in `applicationsetcontroller.global.preserved.labels`; with an ignore rule that covers it; or under `create-only` or `create-delete`, where existing Applications are never updated. Otherwise the next reconcile, triggered by the label change itself, replaces the labels with the template's.
> 2. The controller policy is set and override defaults to false, so `DefaultPolicy` returns `create-update` and the ApplicationSet's `sync` is ignored. The removed Application is not deleted; it stays, no longer updated.
> 3. The update is a JSON merge patch. If anything else in `sources` differs between the ApplicationSet and the live Application, the patch replaces the whole list, including the ignored field, with the ApplicationSet's version.
> 4. No, assuming the Applications were created before the change. Under `create-only` existing Applications are never updated, so they keep `resources-finalizer.argocd.argoproj.io`. Also the policy forbids controller deletes, so removing the cluster does not delete the Application at all; it stays. If someone deletes it by hand, the finalizer cascades.
> 5. Without a finalizer the ApplicationSet object is removed immediately. The garbage collector finds Applications whose ownerReference points to it and deletes them (background cascade); each Application's resources finalizer makes the application controller delete its cluster resources. The ApplicationSet controller sees only "not found". With the finalizer, the ApplicationSet gets a `deletionTimestamp` and stays; the controller computes the effective policy, and under `create-update` clears the Applications' ownerReferences, then removes the finalizer. The garbage collector then has no dependents to delete, and the Applications remain.
> 6. `kubectl delete applicationset old --cascade=orphan`, then apply the new ApplicationSet whose templates generate the same Application names. `CreateOrUpdate` finds each Application by name, and `SetControllerReference` adds a controller reference because none exists, so the new ApplicationSet adopts them and patches them to its template.
> 7. `removeFinalizerOnInvalidDestination` runs before the delete. It cannot resolve the destination, so it removes `resources-finalizer.argocd.argoproj.io` with a merge patch, and the Application is deleted without waiting for resources on a cluster Argo CD can no longer reach.
> 8. Whichever creates it first becomes its controller. The other one's `CreateOrUpdate` gets the existing Application and `SetControllerReference` fails because a different ApplicationSet already controls it. That reconcile returns an error with `UpdateApplicationError` (or `CreateApplicationError`), so its deletes do not run until the names are made unique.

## Exercises

1. Read `createOrUpdateInCluster` and list, for a live Application with five annotations and one extra finalizer, which survive an update when the ApplicationSet has no `preservedFields`.
2. Read `DefaultPolicy` and the flag definitions, and write a table of the effective policy for every combination of controller policy (empty or `create-update`), override (unset, `true`, `false`) and ApplicationSet `applicationsSync` (unset or `sync`).
3. Design a cleanup process for stale Applications under a controller-wide `create-update` policy: how to find Applications that the ApplicationSet no longer generates, and how to delete them safely.
4. Read `applyIgnoreDifferences` and explain why it stamps the Application group, version and kind on both copies before normalizing.
5. Plan the migration of 200 generated Applications from one ApplicationSet to two smaller ones without any workload being deleted or restarted.

## What changed in your mental model?

Before: an ApplicationSet creates Applications, and policies decide what it may do to them. After: the controller owns the Applications' spec and metadata completely and re-asserts them on every change, with narrow, explicit exceptions. Policies only limit the controller's own writes. Deletion has three separate paths: the controller's delete when output shrinks, Kubernetes garbage collection when the ApplicationSet goes, and finalizers that decide whether cluster resources follow. Protecting workloads means configuring each path, not just one setting.

## Can you explain this to a teammate?

A teammate set `applicationsSync: create-update` and lost every Application when they deleted the ApplicationSet. In two minutes, explain the difference between the controller deleting Applications and the garbage collector deleting them, what the ApplicationSet finalizer changes, and what `preserveResourcesOnDeletion` would and would not have saved.

## Red-team this design

> A platform team runs one ApplicationSet controller for 15 tenants with apps in any namespace. They leave `applicationsetcontroller.policy` empty and set `applicationsetcontroller.enable.policy.override: "false"` "to stop tenants overriding". Tenants write their own ApplicationSets with `applicationsSync: create-update` and `preserveResourcesOnDeletion: true` for safety. A nightly job deletes and recreates every tenant ApplicationSet with `kubectl delete` and `kubectl apply` to "clean up drift". On-call engineers fix incidents by editing generated Applications directly. Two tenants share the namespace `shared-cd` and both generate Applications named `redis-<cluster>`.

What can go wrong?

> [!success]- Discussion
> - **Every ApplicationSet runs as `sync`:** with an empty policy, override `false` disables `applicationsSync`, and the default controller policy is `sync`. Tenants' `create-update` is ignored, so shrinking generator output deletes Applications. Set `applicationsetcontroller.policy: create-update` and leave override unset.
> - **Nightly delete and recreate:** without a finalizer on each ApplicationSet, every delete cascades through garbage collection to every tenant Application every night. `preserveResourcesOnDeletion` keeps workloads running, but Applications, their sync history and status vanish and are recreated every night. Remove the job, or use `--cascade=orphan` and rely on adoption.
> - **Direct edits during incidents:** the controller reverts them immediately. Provide `ignoreApplicationDifferences` for `/spec/syncPolicy` and a documented way to pin revisions.
> - **Name collision in `shared-cd`:** the second tenant's ApplicationSet fails with an ownership error on every reconcile, and none of its deletes run. After a nightly recreate, the first ApplicationSet to reconcile adopts the shared names, so ownership can flip between tenants. Give each tenant its own namespace and name prefix ([[08 - ApplicationSet Security]]).
> - **Preserve flag reach:** tenants who add `preserveResourcesOnDeletion` to existing ApplicationSets get it only through updates, which the effective policy allows here, but not if the platform later moves to `create-only`.

## Common interview and system-design question

*"How do you stop an ApplicationSet from deleting production workloads by accident?"* A strong answer separates the paths. For shrinking generator output: a controller-wide `create-update` policy without override, review on the generator inputs, and a cleanup process for stale Applications. For Application deletion: `preserveResourcesOnDeletion` or `Delete=false` on stateful resources, with the caveat that it takes effect through updates. For ApplicationSet deletion: the ApplicationSet finalizer plus a non-delete policy and background cascade, or `--cascade=orphan`, and RBAC on who can delete ApplicationSets. It adds controlled exceptions for operators (`ignoreApplicationDifferences`, `preservedFields`), names that cannot collide, and monitoring of `Deleted` events on ApplicationSets. Strong candidates explain why policies do not affect garbage collection and how adoption allows safe rebuilds.

## What to build next

Read [[07 - Progressive Syncs]] next: it controls *when* the Applications this chapter creates and updates are synced, and it adds ordered deletion. Then check your own controller's `argocd-cmd-params-cm` for `applicationsetcontroller.policy` and `enable.policy.override`, work out the effective policy of every ApplicationSet, and add the finalizer to any ApplicationSet whose deletion must not cascade.

**Next:** [[07 - Progressive Syncs]]
