#kubernetes #internals

# Object Lifecycle - Finalizers, Owner References and Garbage Collection

> [!abstract] What you will learn
> - What a DELETE request really does: when the API server removes an object, when it only marks it, and which fields tell you which case you have.
> - How finalizers work, which rules the API server enforces for them, and who removes the well-known ones.
> - How the garbage collector builds a graph of owners and dependents, and how it carries out background, foreground and orphan deletion.
> - What happens to owner references that are wrong: another namespace, a stale UID, a kind that no longer exists.
> - How the namespace controller empties a namespace, what each of its conditions means, and why namespaces hang.
> - What the pod garbage collector, the TTL controller and the volume protection controllers do, with their timers.
> - How to handle a stuck object safely, and exactly what you skip when you remove a finalizer by hand.

## Summary

Deleting an object in Kubernetes is not one action. It is a request that starts a process, and several components take part in it.

1. The **API server** receives the DELETE. If nothing holds the object back, it removes the object from storage at once. Otherwise it sets `metadata.deletionTimestamp` and keeps the object.
2. Two things can hold an object back. A **grace period** gives the kubelet time to stop a pod. A **finalizer** is a key in `metadata.finalizers` that means "do not remove this yet, somebody still has work to do".
3. Whoever is responsible for a finalizer does the work and removes the key. When the last key is gone, the API server removes the object *during that update*. No background job is needed.
4. The **garbage collector**, a controller in `kube-controller-manager`, follows `metadata.ownerReferences`. When an owner is gone, it deletes the dependents. It also carries out the two deletion policies that need finalizers: foreground and orphan.
5. The **namespace controller** deletes everything in a namespace that is being deleted, Pods first, and then releases the namespace.

One rule explains most stuck objects: **`deletionTimestamp` is a one-way street, and every object that has one and still exists is waiting for a specific party.** Debugging means finding out which one. The fields tell you.

This file describes Kubernetes v1.38.0. It follows the source code, because the documentation covers this area only in outline. Differences are listed near the end. How a request reaches the storage layer is in [[01 - The API Server Request Path]]. How controllers watch and queue is in [[01 - Controllers, Informers and the Reconciliation Loop]].

## The fields that describe a deletion

| Field in `metadata` | Written by | Meaning |
|---|---|---|
| `deletionTimestamp` | API server only | Deletion was requested. For a Pod it is the request time *plus* the grace period, so it can lie in the future. For other types it is the request time. |
| `deletionGracePeriodSeconds` | API server only | The seconds granted. Above 0: a kubelet still has to confirm. 0: only finalizers hold the object. |
| `finalizers` | Anyone who may update the object | The list of keys that block removal. |
| `ownerReferences` | Normally the controller that created the object | The objects this one depends on, each with `apiVersion`, `kind`, `name` and `uid`. |
| `generation` | API server only | Number of the desired state. It also rises when deletion starts, if the type uses it. |

A client cannot set or clear the first two. On an update, `rest.BeforeUpdate` copies the old `deletionTimestamp` into the new object, so a deletion can never be undone. The word `Terminating` that `kubectl get` shows for Pods, claims and volumes is not a field and not a phase. It is how an object with a `deletionTimestamp` is displayed. Namespaces are the exception: they really have `status.phase: Terminating`.

## What a DELETE does

### The handler

`DeleteResource` in `endpoints/handlers/delete.go` reads a `DeleteOptions` object from the request body, or from the query string if the body is empty, and validates it with `ValidateDeleteOptions`.

| Field of `DeleteOptions` | Effect |
|---|---|
| `gracePeriodSeconds` | Seconds of grace. Only Pods react to it. A negative value counts as 1. |
| `preconditions.uid`, `preconditions.resourceVersion` | Delete only if they match. Otherwise 409 `Conflict`. |
| `propagationPolicy` | `Background`, `Foreground` or `Orphan`: what happens to the dependents. |
| `orphanDependents` | The deprecated older form. Setting both gives `orphanDependents and deletionPropagation cannot be both set`. |
| `dryRun` | `All` runs every check and stores nothing. |
| `ignoreStoreReadErrorWithClusterBreakingPotential` | The unsafe delete, described below. |

`preconditions.uid` matters more than it looks. Names are reused, UIDs are not. A careful client sends the UID, so that it cannot delete a new object that happens to have the old name.

The answer is normally 200, both when the object was removed and when it was only marked. The handler returns 202 in one case only: the object was not removed at once *and* the client set the deprecated `orphanDependents: false`. Do not read "deleted" from the status code. Look for `deletionTimestamp` in the returned object, or wait until a GET returns 404. `kubectl delete` does the waiting for you (`--wait`, on by default).

### Store.Delete: remove, mark or do nothing

For most types the work is done by `Store.Delete` in `registry/generic/registry/store.go`.

```mermaid
flowchart TD
  A["DELETE arrives at Store.Delete"] --> B["rest.BeforeDelete: check preconditions, compute grace period"]
  B --> C{"Graceful deletion already pending, and not shortened?"}
  C -- "yes" --> Z["Return, nothing changes"]
  C -- "no" --> D["deletionFinalizersForGarbageCollection: turn the policy into a finalizer"]
  D --> E{"Grace period above 0, or any finalizer left?"}
  E -- "yes" --> F["Update: set deletionTimestamp and deletionGracePeriodSeconds, keep the object"]
  E -- "no" --> G["Storage.Delete: remove from etcd"]
```

**Grace.** `rest.BeforeDelete` asks the type's strategy for `CheckGracefulDelete`. Only the Pod strategy has this method. It takes the requested value, or else `spec.terminationGracePeriodSeconds`. It uses 0 if the Pod has no node yet, or if its phase is already `Succeeded` or `Failed`, because then no kubelet has anything to stop.

A second DELETE on a terminating Pod can only *shorten* the period. The new `deletionTimestamp` is counted from the time of the first request. If that moment is already past, the timestamp becomes "now", and a non-zero period becomes 1 second, so that the kubelet still gets to confirm.

**Marking.** `updateForGracefulDeletionAndFinalizers` makes an atomic update (`GuaranteedUpdate`). It repeats all checks on the latest stored object, runs delete admission, sets the finalizers and the timestamps, and stores the result. For a type without grace, `markAsDeleting` sets `deletionTimestamp` to now, `deletionGracePeriodSeconds` to 0, and raises `generation` by one if it was above 0.

**Removal.** `Storage.Delete` checks preconditions and admission again in the same transaction. This closes the gap in which another client could change the object.

### The moment an object really disappears

An object with a `deletionTimestamp` leaves storage in one of two ways:

- **A DELETE finds nothing that holds it.** This is the normal end of a Pod: the kubelet sends a second DELETE with `gracePeriodSeconds: 0`.
- **An update removes the last finalizer.** `Store.Update` calls `ShouldDeleteDuringUpdate`. It is true if the new object has no finalizers, the old one has a `deletionTimestamp`, and the old `deletionGracePeriodSeconds` is unset or 0. The store then deletes the object instead of updating it (`deleteWithoutFinalizers`). The client still gets a normal 200 with the object.

The third condition has a consequence. If you remove the last finalizer of a Pod whose `deletionGracePeriodSeconds` is still 30, the Pod does *not* disappear. It waits for the kubelet. Finalizers and grace are two separate locks.

### Propagation policy becomes a finalizer

The API server does not delete dependents. It only writes a note for the garbage collector, in the form of a finalizer (`deletionFinalizersForGarbageCollection`):

| `propagationPolicy` | Finalizer on the owner | Effect on the owner |
|---|---|---|
| `Background` | Both of the following are removed | Removed at once, unless other finalizers remain |
| `Foreground` | `foregroundDeletion` | Stays until its blocking dependents are gone |
| `Orphan` | `orphan` | Stays until its dependents have been released |

If the request names no policy, `shouldOrphanDependents` and `shouldDeleteDependentsInForeground` decide in this order: an `orphan` or `foregroundDeletion` finalizer already on the object, then the default of the type.

> [!warning] A raw DELETE of a Job orphans its Pods
> The default of the type is background deletion, with two exceptions. For `batch/v1` Jobs and `v1` ReplicationControllers it is `Orphan`, "for back compatibility" (`DefaultGarbageCollectionPolicy` in their strategies). A Job deleted through the API without a policy leaves its Pods behind, still running. The API server answers with the warning `child pods are preserved by default when jobs are deleted; set propagationPolicy=Background to remove them or set propagationPolicy=Orphan to suppress this warning`. The documentation page on cascading deletion says that background is the default even without `propagationPolicy`. `kubectl` is not affected, because it always sends a policy, `Background` by default. In your own code, always set it.

Events are special in the other direction. Their policy is `Unsupported`, so they never get these finalizers, and the garbage collector does not watch them.

**Changing your mind.** For a type without grace, a second DELETE runs through the same code again. So a Deployment that waits in foreground deletion can be released by a second DELETE with `Background`: the store drops `foregroundDeletion`, finds nothing else, and removes the object. Its dependents are then collected in the background. A plain `kubectl delete` does this, because it sends `Background`. This is my reading of `Store.Delete`. For a Pod with a running grace period it does not work, because the store returns earlier.

### Unsafe deletion of a corrupt object

An object that cannot be decrypted or decoded cannot be deleted normally, because `Store.Delete` must read it first. Since v1.32 there is a way out, behind the feature gate `AllowUnsafeMalformedObjectDeletion` (beta, on by default since v1.37). The client sets `ignoreStoreReadErrorWithClusterBreakingPotential: true`.

- The user needs the verb `unsafe-delete-ignore-read-errors` on the resource, in addition to `delete` (`authorizeUnsafeDelete`).
- The option cannot be combined with a grace period, preconditions or a propagation policy, and it is refused for a deletion of a whole collection.
- It works only if the object really is unreadable. If it can be decoded, the request fails.
- `corruptObjectDeleter` skips finalizers, preconditions, delete admission and the registry's clean-up hooks (`AfterDelete`).
- The audit event gets the annotation `apiserver.k8s.io/unsafe-delete-ignore-read-error`.

> [!danger] Rule out a key problem first
> An object is also "unreadable" if the API server has lost access to an encryption key. The data is then fine, and the correct repair is to restore the key or the key service. An unsafe delete would destroy it. See [[08 - Secrets Management and Encryption at Rest]].

## Finalizers

### The contract

A finalizer is only a string. It contains no code, and the API server does not know what it stands for. The contract is between the string and one controller:

1. The controller adds its key **before** it creates anything outside the object, such as a disk or a load balancer.
2. When it sees a `deletionTimestamp`, it cleans up. The clean-up must be idempotent, which means that running it twice does no harm, because it may be interrupted and repeated.
3. Only after success does it remove its own key, and only its own.

**Why this design?** A controller can be down when an object is deleted. If the object simply vanished, the controller would never learn that something was left to clean up. The finalizer keeps the *record of work to do* in the API until the work is done. This is level-triggered: the controller does not need to see the delete event, only the object that still has its key.

**Order is not defined.** Finalizers may be processed and removed in any order. The API type explains why: the list is shared and anyone with permission can reorder it. If the order counted, the first controller could wait for a signal from a later one, which would be a deadlock.

### What the API server validates

| Rule | Where | Message |
|---|---|---|
| On create, a name must be a qualified name: a name part with an optional DNS prefix and `/` | `ValidateFinalizerName` | The reason from `IsQualifiedName` |
| For built-in types, a name without `/` must be `kubernetes`, `orphan` or `foregroundDeletion` | `validateKubeFinalizerName` | `name is neither a standard finalizer name nor is it fully qualified` |
| For custom resources, such a name is accepted, with a warning | `customresource/validator.go` | `prefer a domain-qualified finalizer name to avoid accidental conflicts with other finalizer writers` |
| On create, `orphan` and `foregroundDeletion` exclude each other | `ValidateFinalizers` | `finalizer orphan and foregroundDeletion cannot be both set` |
| After deletion has started, keys can only be removed | `ValidateNoNewFinalizers` | `no new finalizers can be added if the object is being deleted, found new finalizers ...` |

The last rule is what makes the process finite: once a deletion has begun, the set of blockers can only shrink. It also creates a race for controllers. If an object is deleted before the controller has added its key, the controller can no longer add it. That is why the key must be stored *before* the external resource is created.

Removing a finalizer is an ordinary update or patch. It passes authorization, admission and validation like any other write. So a broken admission webhook, or an object that fails its own validation, can also block a deletion.

### Well-known finalizers

| Finalizer | On | Added by | Removed when |
|---|---|---|---|
| `foregroundDeletion`, `orphan` | Any owner | API server, from the policy | The garbage collector has finished |
| `kubernetes.io/pvc-protection` | PersistentVolumeClaim | Admission plugin `StorageObjectInUseProtection` | No scheduled Pod uses the claim |
| `kubernetes.io/pv-protection` | PersistentVolume | Same plugin | The volume's phase is not `Bound` |
| `batch.kubernetes.io/job-tracking` | Pods of a Job | Job controller | The Pod is counted in the Job's status, or it no longer belongs to an unfinished Job |
| `service.kubernetes.io/load-balancer-cleanup` | Service | Service controller of the cloud | The load balancer has been deleted |
| `resource.kubernetes.io/delete-protection` | ResourceClaim | Scheduler, on allocation | Nothing uses the claim and its allocation is cleared |
| `networking.k8s.io/service-cidr-finalizer` | ServiceCIDR | ServiceCIDR controller | No allocated Service address depends on this range alone |
| `customresourcecleanup.apiextensions.k8s.io` | CustomResourceDefinition | API server | All instances are gone |
| `kubernetes`, in **`spec.finalizers`** | Namespace | API server | The namespace is empty |

The last row is the only one that is not in `metadata.finalizers`.

### The volume protection finalizers

Both work the same way and show the pattern in its smallest form. Admission adds the key when the object is created. The controllers `persistentvolumeclaim-protection-controller` and `persistentvolume-protection-controller` act only on objects that have a `deletionTimestamp` and the key.

- **Claim:** `isBeingUsedWith` looks for a Pod with a node that names the claim, first in the informer cache and then with a **live list** from the API server. The cache alone could miss a Pod that was created a moment ago, and the step cannot be undone. A finished Pod (`Succeeded` or `Failed`) still counts as a user until its object is deleted.
- **Volume:** the controller only checks `status.phase`. While it is `Bound`, the key stays.

For claims that belong to one Pod (generic ephemeral volumes) there is an exception. The Pod no longer counts once its `deletionGracePeriodSeconds` is 0. The comment in `podIsShutDown` gives the reason: in a foreground deletion the Pod would wait for the claim while the claim waits for the Pod. The exception breaks that cycle. The whole storage side is in [[02 - Persistent Volumes, Claims and Storage Classes]].

### Deleting a CustomResourceDefinition

A CustomResourceDefinition (CRD) defines a custom type. Its finalizer is handled inside the API server, by `CRDFinalizer`. On deletion it sets the CRD condition `Terminating` with reason `InstanceDeletionInProgress` and deletes all instances in all namespaces. It then polls every 5 seconds for up to 1 minute until none is left. If some remain, the condition shows `InstanceDeletionCheck` with `could not confirm zero CustomResources remaining`, and it tries again later. New instances are refused meanwhile: `create not allowed while custom resource definition is terminating`.

So one instance with a finalizer that nobody handles blocks the CRD. This is the usual result of uninstalling an operator in the wrong order.

## Owner references

### What a valid reference is

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: web-settings
  namespace: shop
  ownerReferences:
    - apiVersion: apps/v1
      kind: Deployment
      name: web
      uid: 6f577034-42a0-479d-be21-78018c466f1f
      controller: false
      blockOwnerDeletion: false
data:
  mode: standard
```

There is no namespace field, by design. The owner must be in the same namespace as the dependent, or be cluster-scoped. The four fields `apiVersion`, `kind`, `name` and `uid` are required. An Event cannot be an owner. At most one reference may have `controller: true`; two give `Only one reference can have Controller set to true`.

| Dependent | Owner | Result |
|---|---|---|
| Namespaced | Same namespace | Valid |
| Namespaced | Cluster-scoped | Valid |
| Cluster-scoped | Cluster-scoped | Valid |
| Namespaced | **Another namespace** | The owner is looked up in the dependent's own namespace, not found there, and treated as absent. **The dependent is deleted** if it has no other living owner. |
| Cluster-scoped | Namespaced | Cannot be resolved. The dependent is never collected (`namespacedOwnerOfClusterScopedObjectErr`). |

> [!danger] A wrong owner reference deletes healthy objects
> The API server checks only the *form* of a reference, not whether the owner exists. The garbage collector then does its job. Three common ways to lose objects: a reference across namespaces; a manifest that was exported with its `ownerReferences` and applied to another cluster; and an owner that was deleted and created again with the same name. In the last two cases the UID does not match, so the owner counts as absent. Strip `ownerReferences` when you copy or restore objects, unless your tool rewrites the UIDs.

For a namespace mismatch the garbage collector records a warning event on the dependent, with reason `OwnerRefInvalidNamespace` and a message that ends in `does not exist in namespace "..."`. It is the only event that this controller sends. It appears only if the UID belongs to an object that the garbage collector has seen. A reference with an invented UID gives no event.

### Who may set blockOwnerDeletion

`blockOwnerDeletion: true` lets a dependent delay a foreground deletion of its owner. The admission plugin `OwnerReferencesPermissionEnforcement` guards this. For changes to existing objects it requires the permission to delete the *dependent*. For every new blocking reference it requires `update` on the `finalizers` subresource of the *owner*. The reason is in the code: the power to delete one object "does not imply the power to prevent deletion on other resources".

Two practical points. The plugin is not among those that are enabled by default. And `deployments/finalizers` is not an endpoint you can call. It exists only as a name in RBAC (role-based access control) rules, for this check. If the plugin is on, an operator without that rule fails with `cannot set blockOwnerDeletion if an ownerReference refers to a resource you can't set finalizers on`.

### Controller references, adoption and release

A reference with `controller: true` is called a **controllerRef**. It says which controller manages the object. The helper `metav1.NewControllerRef` always sets `blockOwnerDeletion: true` too.

Workload controllers find their objects by label selector, but ownership decides. On every sync, a ReplicaSet passes the matching Pods to `ClaimPods`, and a Deployment passes ReplicaSets to `ClaimReplicaSets`. Both use `ClaimObject` in `pkg/controller/controller_ref_manager.go`:

| Object has a controllerRef | Selector matches | Action |
|---|---|---|
| To another UID | Either | Ignore it |
| To me | Yes | Mine, nothing to do |
| To me | No | **Release**: patch my reference away, unless I am being deleted |
| None | Yes | **Adopt**: patch my reference in, unless I or the object is being deleted |
| None | No | Ignore it |

Two controllers with overlapping selectors therefore cannot fight over an object. If both try to adopt it, validation refuses the second controllerRef.

Adoption has one more safety check. The cache may not show yet that the owner is being deleted. So before the first adoption in a sync, `RecheckDeletionTimestamp` reads the owner live from the API server. Without this, a Deployment under orphan deletion could take back the ReplicaSet that the garbage collector has just released, and the ReplicaSet would then be deleted with it.

Release is useful for debugging: change a Pod's label, and the ReplicaSet lets it go and creates a replacement. Adoption is why orphan deletion can be reversed: create the owner again with the same selector, and it takes over the running objects.

## The garbage collector

### Structure

The controller is `garbage-collector-controller` in `kube-controller-manager`, with its code in `pkg/controller/garbagecollector`. It has two halves: the `GraphBuilder` maintains a picture of all objects, and the `GarbageCollector` acts on it.

```mermaid
flowchart LR
  M["Monitors: one metadata informer per resource"] --> Q1["graphChanges queue"]
  Q1 --> P["processGraphChanges, single-threaded"]
  P --> G[("uidToNode graph")]
  P --> Q2["attemptToDelete queue"]
  P --> Q3["attemptToOrphan queue"]
  Q2 --> W1["20 delete workers"]
  Q3 --> W2["20 orphan workers"]
  W1 --> API["API server: GET, DELETE, PATCH"]
  W2 --> API
  W1 -- "virtual delete event" --> Q1
```

- **Monitors.** Discovery is the API that lists which types exist. For each resource that supports `delete`, `list` and `watch`, the builder starts one informer. Only Events are ignored.
- **Graph.** Each object is a `node`, stored by UID. A node knows its identity, its `owners` and its `dependents`, and has flags such as `beingDeleted` and `deletingDependents`. Only one goroutine changes the graph, which keeps it consistent without complicated locking.
- **Two queues.** `attemptToDelete` holds nodes that may have to go. `attemptToOrphan` holds owners whose dependents must be released. `--concurrent-gc-syncs` (default 20) sets the number of workers for each.

**Virtual nodes.** Informers of different types are not synchronised, so a Pod can arrive before its ReplicaSet. The builder then creates a *virtual* node for the owner and queues it for a check. If the API server confirms that the owner exists, the node is checked again with backoff until an informer delivers the real object. If the answer is 404, or another UID, the worker sends a *virtual delete event* to the builder, and the dependents are queued.

**Absent owners.** A cache of up to 500 entries remembers owners that are known to be gone. If a ReplicaSet with 500 Pods disappears, its absence is established once and not 500 times. This is safe because a UID is never used again.

### Deciding about one object

`attemptToDeleteItem` is the core. For a node from the queue it does this:

1. If the object is already being deleted, and not in foreground mode, stop. The final removal will bring its own event.
2. GET the object live. If it is gone or has another UID, send a virtual delete event.
3. If it is in foreground mode itself, go to `processDeletingDependentsItem` (below).
4. If it has no owner references, stop. **Objects without owners are never collected.**
5. Classify each reference (`classifyReferences`), with a live GET of the owner unless the absent-owner cache knows the answer:

| Class | Meaning |
|---|---|
| **solid** | The owner exists, and does not wait for its dependents |
| **dangling** | The owner does not exist, or has another UID |
| **waiting** | The owner exists, has a `deletionTimestamp` and the `foregroundDeletion` finalizer |

6. Act:

| Situation | Action |
|---|---|
| At least one solid owner | Keep the object. Patch dangling and waiting references away. |
| No solid owner, one is waiting, and the object has dependents | DELETE with `Foreground` |
| No solid owner, otherwise | DELETE with `Background`, or with the policy of an `orphan` or `foregroundDeletion` finalizer that is already present |

So an object with several owners lives until the *last* one is gone.

**Why so many live reads?** The graph is a cache and may be behind. Deleting is irreversible, so each decision is confirmed with the API server. The DELETE itself carries the UID and the `resourceVersion` from step 2 as preconditions. If somebody changed the owner references in between, for example by adoption, the request fails with 409 and the object is examined again.

**An error is not an absence.** Only "not found" or a different UID makes an owner dangling. A timeout, a 503, or a kind that cannot be resolved puts the item back into the queue with backoff. An outage therefore delays garbage collection, but does not cause deletions.

### The three policies as executed

- **Background.** The owner is already gone. Its delete event queues all dependents, they turn out to be dangling, and they are deleted. This repeats one level further down for each generation of dependents.
- **Foreground.** The owner stays, with `foregroundDeletion`. `processTransitions` marks its node and queues the owner and its dependents. `processDeletingDependentsItem` looks for dependents with `blockOwnerDeletion: true`. While there is one, the owner waits. Each time a dependent disappears, the owner is queued again. When none is left, the collector removes the finalizer, and the API server removes the owner. Dependents *without* `blockOwnerDeletion: true` do not delay the owner. They are still deleted.
- **Orphan.** `attemptToOrphanWorker` patches the owner's reference out of every dependent in the graph, and then removes the `orphan` finalizer. If one patch fails, the item is retried, and the owner stays.

Owner references can form a circle. In foreground mode that would be a deadlock, so if both the owner and a dependent of an object are waiting, the collector first sets `blockOwnerDeletion` to `false` on the object's references. The code calls this detection approximate.

> [!warning] Orphan and foreground cover only what the collector has seen
> Both work on the graph. The documentation says for foreground deletion that objects may be missing if their type cannot be listed or watched, or if they are created while the owner is being deleted. For orphan deletion the same gap is more serious (derived from `attemptToOrphanWorker` and `addDependentToOwners`): a dependent that is not in the graph keeps its reference, and is **deleted** later, when the collector finds it with an absent owner. Before you orphan something valuable, make sure that all API groups are healthy, and check afterwards that the `ownerReferences` are gone.

### New types, broken types

`GarbageCollector.Sync` runs discovery every 30 seconds and starts or stops monitors when the list of resources has changed. A new CRD is therefore covered within about half a minute.

An **aggregated API** is an API group that the API server forwards to another server, for example a metrics server. If that server does not answer, discovery is incomplete. The garbage collector handles this well:

- All other groups continue to work.
- Existing monitors of the failed group are kept, if they were synchronised.
- If `kube-controller-manager` restarts during the outage, there is no monitor for that group, and its objects are invisible until the server returns.
- An object whose *owner* belongs to the failed group is not deleted, because the check of the owner ends in an error.

At start-up, the collector waits for all monitors for at most 30 seconds. Then it works with what it has (`not all resource monitors could be synced, proceeding anyways`). The namespace controller is much stricter, as you will see.

A restart loses nothing. All state is in the API. The graph is rebuilt from the informers, and objects that are waiting with a `foregroundDeletion` or `orphan` finalizer are recognised from their first event.

### How fast is it?

Each object costs at least two requests, a GET and a DELETE. For this reason the collector gets twice the request rate of other controllers. With the default `--kube-api-qps=20` that is 40 requests per second, with a burst of 30.

> [!info] Illustrative arithmetic, from the client settings in `newGarbageCollectorController`
> 40 requests per second / 2 requests per object = about 20 objects per second. Deleting the owners of 6,000 objects leaves 6,000 / 20 = 300 seconds of work. During that time the leftovers still use quota and names.

## Deleting a namespace

The outline is in [[07 - Namespaces, Labels, Annotations and Selectors]]. Here is the code.

### In the API server

Namespaces have their own `REST.Delete` (`pkg/registry/core/namespace/storage/storage.go`). The first DELETE sets `deletionTimestamp` and `status.phase: Terminating` in one update. While `spec.finalizers` is not empty, further DELETE requests change nothing. The namespace is removed only when **both** lists are empty: `spec.finalizers`, and `metadata.finalizers` like on any other object (`ShouldDeleteNamespaceDuringUpdate`).

The admission plugin `NamespaceLifecycle` does two things:

- It refuses to delete `default`, `kube-system` and `kube-public`: `this namespace may not be deleted`. The namespace `kube-node-lease` is not on that list.
- It refuses to create objects in a terminating namespace: `unable to create new content in namespace shop because it is being terminated`. Updates and deletes stay possible, because clean-up needs them.

### In the namespace controller

`namespace-controller` waits 5 seconds after each event for a terminating namespace (`namespaceDeletionGracePeriod`), so that every API server has noticed the deletion and no new object slips in. Then `namespacedResourcesDeleter.Delete` runs one round:

1. Read the namespace live. Stop if it is gone or already finalized.
2. Run discovery for all namespaced resources. On an error, remember it and continue with the types that are known.
3. **Pods first.** Delete all Pods with a `deletecollection` request and list them again. If any are left, update the conditions, end the round, and leave all other types alone.
4. For every other type, in no defined order: `deletecollection` with `Background`, then list what is left and count the finalizers.
5. Write the conditions.
6. If nothing is left **and there was no error**, call the `finalize` subresource, which removes `kubernetes` from `spec.finalizers`. The API server then deletes the namespace.

When does the next round come?

| Result of the round | Wait |
|---|---|
| Pods still have grace time, counted from the start of the deletion | Longest grace period of the running Pods / 2 + 1 seconds |
| Only objects with finalizers are left | 15 / 2 + 1 = 8 seconds, in whole numbers |
| Any error | Backoff from 5 ms, doubling, at most 60 seconds |

A change of the conditions is itself an update of the namespace, so it also triggers a round 5 seconds later.

**Why Pods first?** Before this order existed, a NetworkPolicy could be deleted while the Pods it protected were still running. KEP-5080 (Kubernetes Enhancement Proposal) introduced the fixed order. It is stable since v1.34 and can no longer be switched off. The price is a new way to hang: if a Pod has a finalizer that waits for another object in the namespace to be deleted, neither ever goes. The KEP accepts this, with manual removal of the finalizer as the way out.

The namespace controller never force-deletes a Pod. Its DELETE has no grace period, so for a Pod that is already terminating it does nothing.

### The conditions

All five are of the "problem" kind: `True` means trouble.

| Type | `True` means | Reason when `True` | Message when `False` |
|---|---|---|---|
| `NamespaceDeletionDiscoveryFailure` | The list of types is incomplete | `DiscoveryFailed` | `All resources successfully discovered` |
| `NamespaceDeletionGroupVersionParsingFailure` | A group or version could not be parsed | `GroupVersionParsingFailed` | `All legacy kube types successfully parsed` |
| `NamespaceDeletionContentFailure` | A delete or list failed, or objects without finalizers are still there | `ContentDeletionFailed` | `All content successfully deleted, may be waiting on finalization` |
| `NamespaceContentRemaining` | Objects are left | `SomeResourcesRemain` | `All content successfully removed` |
| `NamespaceFinalizersRemaining` | Objects are left that have finalizers | `SomeFinalizersRemain` | `All content-preserving finalizers finished` |

> [!warning] "All content successfully removed" can be wrong while Pods remain
> The last two conditions are calculated by `ProcessContentTotals`. The code calls it only after the step for all other types. If Pods are left, the round ends before that point, and both conditions get their "good" value. So a namespace can say `All content successfully removed` while a Pod with a finalizer blocks it. If all five conditions are `False` and the namespace is still there, list the Pods.

### Why namespaces hang

| Cause | How it shows | Mechanism |
|---|---|---|
| An object with a finalizer nobody handles | `NamespaceContentRemaining` and `NamespaceFinalizersRemaining` are `True`, with type and finalizer in the message | The list in step 4 never becomes empty |
| A Pod with such a finalizer | All conditions `False` | Step 3 ends every round |
| A Pod on a dead node | `NamespaceDeletionContentFailure`: `unexpected items still remain in namespace: shop for gvr: /v1, Resource=pods` | No kubelet confirms. After the grace time the controller reports an error. |
| **An aggregated API that does not answer** | `NamespaceDeletionDiscoveryFailure` | Discovery fails for *every* namespace, even if the group has no objects there. The content is deleted, but the error prevents step 6. |
| An admission webhook refuses or fails on DELETE | `NamespaceDeletionContentFailure` | The delete request returns an error |
| A key in the namespace's own `metadata.finalizers` | `spec.finalizers` is empty, the conditions look fine | The namespace controller has finished. Somebody else has not. |

**Why does one broken API block every deletion?** Because the controller cannot know what it cannot see (my reasoning; the code only says that discovery errors must not stop the clean-up of the known types). If it released the namespace, objects of the unreachable group could stay in storage without a namespace. If somebody created the namespace again, they would show up in it. Blocking is the safe choice, and it makes the health of aggregated APIs important for the whole cluster ([[01 - API Aggregation and Other Extension Points]]).

## Other collectors

### Pod garbage collector

The ordinary garbage collector handles ownership. The `pod-garbage-collector-controller` (`pkg/controller/podgc`) handles Pods for which no kubelet will ever finish the job. Every **20 seconds** it makes four passes:

| Pass | Which Pods | Threshold or timer |
|---|---|---|
| `gcTerminated` | Finished Pods (`Succeeded`, `Failed`), evicted ones first, then the oldest | Only those above `--terminated-pod-gc-threshold`, default 12,500 in the whole cluster. 0 or less switches off this pass only. |
| `gcTerminating` | Terminating Pods on a node that is not ready **and** has the taint `node.kubernetes.io/out-of-service` | None |
| `gcOrphaned` | Pods whose node no longer exists | The node must be missing for 40 seconds, then a live GET confirms it |
| `gcUnscheduledTerminating` | Terminating Pods without a node | None |

All passes end in `markFailedAndDeletePod`: if the Pod is not finished, set its phase to `Failed`, then DELETE with a grace period of 0. The phase comes first because no kubelet will ever change it, and controllers such as the Job controller must see that the Pod has ended. For orphaned Pods it also adds the condition `DisruptionTarget` with reason `DeletionByPodGC`.

A deletion with grace 0 does not override finalizers. And the second pass trusts you: the taint is your statement that the node is really off. If it is not, two copies of a StatefulSet Pod can run ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

### TTL after finished

`ttl-after-finished-controller` deletes finished Jobs. TTL means time to live. It watches Jobs that have `spec.ttlSecondsAfterFinished` and a `Complete` or `Failed` condition. The expiry time is the condition's `lastTransitionTime` plus the TTL. The controller queues the Job for that moment, reads it live, checks again, and sends a DELETE with a UID precondition and **`Foreground`**. So the Job stays visible until its Pods are gone. Extending the TTL after it has expired may come too late. The controller compares a stored time with its own clock, so clock skew matters.

## Generation and observed generation

`metadata.generation` numbers the desired state. The API server sets it to 1 on create and raises it when the desired state changes. A controller writes the generation it has processed into `status.observedGeneration`. This answers a question that would otherwise be impossible: *does this status describe what I just asked for, or the state before?*

| Relation | Meaning |
|---|---|
| `observedGeneration` < `generation` | The controller has not processed the latest change. The rest of the status is old. |
| Equal | The status belongs to this spec. It does not mean that the work is *finished*. |

What counts as a change is defined per type, in `PrepareForUpdate` of its strategy:

- Usually it is any change of `spec`. Labels and status do not count.
- For Deployments, annotations count too, because they are copied to the ReplicaSets.
- For custom resources, everything outside `metadata` counts. If the CRD has no `status` subresource, this includes `status`, so a controller that writes its status raises the generation every time.
- The start of a deletion raises it once. A controller that skips unchanged generations therefore still notices the deletion.
- Some types, such as ConfigMap, Secret and Namespace, have a strategy that never sets it.

Pods have both fields. `status.observedGeneration` for Pods is stable since v1.35 (`PodObservedGenerationTracking`).

## Worked examples

> [!info] All examples are illustrative
> They are derived from the v1.38.0 source, not captured from a cluster. The objects are the Deployment `web` in namespace `shop` with one ReplicaSet and 3 running Pods. The Pods have the default grace period of 30 seconds and use the whole of it.

### Example 1: background deletion of a Deployment

`kubectl delete deployment web -n shop`, which sends `propagationPolicy: Background`.

1. **API server.** `Store.Delete`: no grace, no finalizers. `Storage.Delete` removes the Deployment. The answer is 200 with a `Status` object. **The Deployment is gone, and all 3 Pods still serve traffic.**
2. **Graph builder.** The informer delivers a delete event. `processGraphChanges` removes the node, stores the Deployment in the absent-owner cache, and queues its dependent, the ReplicaSet.
3. **Delete worker.** `attemptToDeleteItem(ReplicaSet)`: a live GET, then the only reference is dangling (answered from the cache). DELETE with `Background`, with UID and `resourceVersion` as preconditions. The ReplicaSet is gone.
4. **Graph builder.** The next delete event queues the 3 Pods.
5. **Delete workers.** For each Pod a GET and a DELETE. Now grace applies: the API server sets `deletionTimestamp` to now + 30 s and keeps the Pods.
6. **kubelet.** It stops the containers, reports the final phase, and sends the second DELETE with grace 0. The Pods are gone.

Nobody replaces the Pods in step 5, because the ReplicaSet no longer exists. The garbage collector made 2 requests for the ReplicaSet and 2 x 3 for the Pods, 8 in total.

### Example 2: foreground deletion of the same Deployment

`kubectl delete deployment web -n shop --cascade=foreground`

```mermaid
sequenceDiagram
  participant U as kubectl
  participant A as API server
  participant G as Garbage collector
  participant K as kubelet
  U->>A: "DELETE Deployment, policy Foreground"
  A->>A: "deletionTimestamp, finalizer foregroundDeletion"
  A-->>G: "watch: Deployment is waiting"
  G->>A: "DELETE ReplicaSet, policy Foreground"
  A->>A: "deletionTimestamp, finalizer foregroundDeletion"
  A-->>G: "watch: ReplicaSet is waiting"
  G->>A: "DELETE 3 Pods, policy Background"
  A-->>K: "watch: Pods are terminating"
  K->>A: "DELETE each Pod, grace 0"
  A-->>G: "watch: last Pod is gone"
  G->>A: "PATCH ReplicaSet: remove foregroundDeletion"
  A-->>G: "watch: ReplicaSet is gone"
  G->>A: "PATCH Deployment: remove foregroundDeletion"
```

1. **API server.** `markAsDeleting` sets `deletionTimestamp` and grace 0. The finalizer is stored. `generation` rises by one. The Deployment is still there.
2. **Deployment controller.** `syncDeployment` sees the timestamp and only updates the status (`syncStatusOnly`). It makes no more rollouts.
3. **Garbage collector.** `processTransitions` marks the node with `markDeletingDependents` and queues the Deployment and the ReplicaSet. `processDeletingDependentsItem(Deployment)` finds one blocking dependent, so it waits.
4. **ReplicaSet.** Its owner is *waiting*, and it has dependents itself. So it is deleted with `Foreground` and gets the same finalizer.
5. **ReplicaSet controller.** It calls `manageReplicas` only if `deletionTimestamp` is nil. Deleted Pods will not be replaced.
6. **Pods.** Their owner is *waiting*, and they have no dependents. They are deleted with `Background` and take their 30 seconds.
7. **The way back up.** Each Pod removal queues the ReplicaSet. After the third, no blocking dependent is left. `removeFinalizer` patches the ReplicaSet, and the API server deletes it during that patch. Then the same happens to the Deployment.

The order is the reverse of background deletion: Pods first, Deployment last. That is the reason to choose it. When the Deployment is gone, you know that its Pods are gone. The price: one Pod that cannot stop keeps the whole tree visible.

If a Pod has a generic ephemeral volume, it owns the claim and therefore *has* a dependent. The Pod is then deleted with `Foreground` too. It waits for the claim, and the claim is released by the exception in `podIsShutDown`.

### Example 3: orphan deletion

`kubectl delete deployment web -n shop --cascade=orphan`

1. **API server.** The Deployment gets a `deletionTimestamp` and the finalizer `orphan`.
2. **Garbage collector.** `processTransitions` puts it into `attemptToOrphan`. The worker patches the ReplicaSet. The patch names the owner's UID with `$patch: delete`, and the ReplicaSet's own UID, so that it cannot hit a new object with the same name.
3. **Deployment controller.** It might want to adopt the ReplicaSet again. `ClaimObject` refuses, because the Deployment is being deleted. If its cache is old, the live check in `RecheckDeletionTimestamp` refuses.
4. **Garbage collector.** It removes `orphan`. The Deployment is gone.
5. **Result.** The ReplicaSet has no owner and runs on. It still replaces failed Pods, because the Pods still belong to it. Only the top of the tree is missing.
6. **Return.** Create a Deployment `web` with the same selector and the same template. Its controller adopts the ReplicaSet and recognises the template, so no Pod restarts.

### Example 4: a namespace with one stuck custom resource

`shop` contains no Pods, some ConfigMaps, and one custom resource `nightly` of type `backups.example.com` with the finalizer `example.com/cleanup`. The operator that handles it was uninstalled last week.

| Time | What happens |
|---|---|
| 0 s | DELETE. The API server sets `deletionTimestamp` and `phase: Terminating`. New objects are refused. |
| 5 s | Round 1. No Pods. Every type gets a `deletecollection`. The ConfigMaps go at once. `nightly` gets a `deletionTimestamp` and stays. Conditions are written. The result is "come back in 8 s". |
| 10 s | Round 2, triggered by the update of the conditions. The same result. No condition changes, so no update. |
| 18 s, 26 s, 34 s ... | One round every 8 seconds, without end. |

The conditions after round 1, assembled from the format strings in `status_condition_utils.go`:

```yaml
status:
  phase: Terminating
  conditions:
    - type: NamespaceDeletionDiscoveryFailure
      status: "False"
      reason: ResourcesDiscovered
      message: All resources successfully discovered
    - type: NamespaceDeletionGroupVersionParsingFailure
      status: "False"
      reason: ParsedGroupVersions
      message: All legacy kube types successfully parsed
    - type: NamespaceDeletionContentFailure
      status: "False"
      reason: ContentDeleted
      message: All content successfully deleted, may be waiting on finalization
    - type: NamespaceContentRemaining
      status: "True"
      reason: SomeResourcesRemain
      message: "Some resources are remaining: backups.example.com has 1 resource instances"
    - type: NamespaceFinalizersRemaining
      status: "True"
      reason: SomeFinalizersRemain
      message: "Some content in the namespace has finalizers remaining: example.com/cleanup in 1 resource instances"
```

**Who waits for whom?** The Namespace waits for `kubernetes` in `spec.finalizers`. That waits for the namespace controller. The namespace controller waits for an empty list of `backups`. That waits for `example.com/cleanup`. And that waits for a program that no longer runs. The chain has exactly one broken link.

**The repair.** Install the operator again. It sees `nightly` with a `deletionTimestamp`, removes the real backup, and removes its key. The API server deletes `nightly` during that update. At most 8 seconds later the controller finds nothing left and calls `finalize`, and the namespace is gone.

If the operator were installed *in this namespace*, this would fail: new Pods are refused. It must run somewhere else.

### Example 5: a Pod stuck in Terminating

The normal end of a Pod, as a chain in which each step waits for the one before:

1. **API server:** first DELETE. `deletionTimestamp` = now + 30 s, `deletionGracePeriodSeconds: 30`.
2. **kubelet:** sees the change on its watch, runs `preStop` hooks, sends the stop signal, and kills what is left after the grace period.
3. **kubelet:** all containers have stopped. It patches the phase to `Succeeded` or `Failed`.
4. **kubelet:** `SyncTerminatedPod` waits until all volumes are unmounted and the volume directories are gone, and then removes the pod's cgroup.
5. **kubelet:** `canBeDeleted` is true if the phase in the API is final *and* step 4 is finished. It sends DELETE with grace 0 and the UID.
6. **API server:** sets grace 0. If there are no finalizers, it removes the Pod. If there are, it keeps the Pod.
7. **Finalizer owners:** remove their keys. With the last one the Pod disappears.

Three observations are enough to find the step:

| `deletionGracePeriodSeconds` | `status.phase` | Node | Waiting for | Who can help |
|---|---|---|---|---|
| Above 0 | `Pending` or `Running` | Ready | Step 2: the containers are still stopping, or the container runtime does not answer | Wait for `deletionTimestamp` to pass, then read the kubelet log |
| Above 0 | `Pending` or `Running` | Not ready | Steps 2 to 5: the kubelet cannot be reached. **Nobody knows whether the containers still run.** | Repair the node, remove the Node object, or set the out-of-service taint |
| Above 0 | `Succeeded` or `Failed` | Ready | Step 4: a volume that cannot be unmounted | The kubelet log and the storage driver ([[03 - CSI and How Storage Drivers Work]]) |
| 0 | Any | Any | Step 7: a finalizer. The kubelet has finished, or somebody forced the deletion. | The controller that owns the finalizer |

**A dead node, with numbers.** An administrator removes the Node object at time 0. The next pass of the pod garbage collector comes within 20 s. It puts the node name into quarantine for 40 s. The passes run every 20 s, so the first one after the quarantine comes at about 40 to 80 s. A live GET confirms that the node is missing. The Pod is set to `Failed` and deleted with grace 0. The kubelet had no part in it.

**What `--force` does.** `kubectl delete pod web-0 --force` sends grace 0. The API server removes the object without waiting for the kubelet. Steps 2 to 5 are not made faster. They are ignored. If the node is alive, the kubelet stops the containers after the object is gone. If it is only disconnected, they may run on. And if a finalizer is the cause, `--force` changes nothing.

## Good practice

### Handling a stuck finalizer safely

1. **Confirm the diagnosis.** The object has a `deletionTimestamp`, its grace is 0, and `finalizers` is not empty. Note every key.
2. **Find the responsible controller.** The part before the `/` usually names the project. `metadata.managedFields` shows which client wrote the field.
3. **Find out why it does not act.** It is not running, it lacks permission, its external system refuses, or it waits for another object. Its log normally says so. **Fix that, and let it finish.** This is the only repair without loss.
4. **If the controller will never come back**, write down what it would have done, and do that by hand: delete the disk, the load balancer, the DNS record, the account.
5. **Only then remove the key, and only that one.** Do not replace the list with an empty one. Other controllers may still be working.
6. **Check for leftovers** in the external system.

A JSON patch with a `test` step removes one key safely. If somebody changed the list in the meantime, the test fails and nothing happens:

```text
kubectl patch backups.example.com nightly -n shop --type=json -p '[
  {"op":"test","path":"/metadata/finalizers/0","value":"example.com/cleanup"},
  {"op":"remove","path":"/metadata/finalizers/0"}]'
```

What you skip when you remove a key by hand:

| Finalizer | Skipped work | Possible damage |
|---|---|---|
| `kubernetes.io/pvc-protection` | The check that no Pod uses the claim | A running Pod loses its claim. With reclaim policy `Delete`, the data can be deleted too. |
| `kubernetes.io/pv-protection` | The check that the volume is not bound | The volume object can vanish under its claim, which then becomes `Lost`. |
| `external-provisioner.volume.kubernetes.io/finalizer` | Deleting the disk | A disk without a record in the cluster, which costs money |
| `service.kubernetes.io/load-balancer-cleanup` | Deleting the cloud load balancer | A paid and possibly public load balancer remains |
| `batch.kubernetes.io/job-tracking` | Counting the Pod | The Job may run the work again |
| `foregroundDeletion` | Waiting for the dependents | Little: they are collected in the background |
| `orphan` | Releasing the dependents | **They are deleted**, because they still refer to an owner that is now gone |
| `customresourcecleanup.apiextensions.k8s.io` | Deleting the instances | They stay in etcd without an API to reach them, and can reappear when the CRD is created again |
| `kubernetes` on a Namespace | Deleting the content | Objects stay in etcd, and can reappear when a namespace with this name is created again |
| Any other | Whatever its controller does outside the cluster | Unknown until you have read its documentation |

The table is my own summary, derived from the controllers described in this chapter; the external-provisioner row comes from [[02 - Persistent Volumes, Claims and Storage Classes]]. The two rows about objects that stay in etcd are derived from the code (`crd_finalizer.go` and `pkg/controller/namespace/deletion/`), not taken from a documentation page.

**Documented:** avoid removing finalizers by hand. Do it only if you understand the purpose and have achieved it in another way (Finalizers page).

### In operation

- **Rule of thumb:** when you uninstall an operator, delete its custom resources first and wait until they are gone. Then remove the operator, and its CRDs last. In any other order the finalizers have nobody to serve them. To test it, do the uninstall once on a throwaway cluster and watch for CRDs with the condition `Terminating`.
- **Rule of thumb:** alert on APIServices that are not available, on namespaces that are `Terminating` for more than an hour, and on Pods whose `deletionTimestamp` is more than some minutes old. All three are silent otherwise.
- **Rule of thumb:** use foreground deletion if a script must know that the Pods are gone. Use orphan deletion only for a planned handover, and check the references afterwards.
- Always send `propagationPolicy` and `preconditions.uid` from your own code.
- Before you delete an owner, know what depends on it. Custom resources often own databases and claims.

### When you write a controller

- Add the finalizer first and create the external resource second. In the other order, a crash between the two leaves an orphan.
- Make the clean-up idempotent, and treat "already gone" as success.
- Remove only your own key, with a patch that carries the `resourceVersion` or a `test`.
- Use a name with your own domain, such as `example.com/cleanup`.
- Do not use a finalizer for objects inside the cluster if an owner reference does the job.
- Do not start new work for an object that has a `deletionTimestamp`.
- Set `observedGeneration` to the generation that you have read, not to the latest one.

More on this is in [[04 - Writing Controllers with controller-runtime]] and [[08 - Operators - Patterns, Pitfalls and Lifecycle]].

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Object stays with a `deletionTimestamp`, grace 0 | A finalizer whose controller does not act | Repair the controller. Follow the steps above. |
| Finalizer removed, but the Pod is still there | Grace is above 0: the kubelet has not confirmed | Look at the node, not at the finalizers |
| Removing a finalizer fails with an admission or validation error | The patch is a normal write. A webhook is down, or the object is no longer valid. | Repair or remove the webhook configuration, or make the object valid in the same patch |
| **All** namespaces hang, with `NamespaceDeletionDiscoveryFailure` | An aggregated API does not answer | Repair the server behind the APIService. If it is no longer used, delete the APIService. |
| Namespace hangs, all conditions `False` | A Pod is left | List the Pods, then use the table in example 5 |
| Owners stay with `foregroundDeletion` or `orphan`, and dependents of deleted owners stay | The garbage collector does not run: `kube-controller-manager` is down, has no leader, or was started with `--enable-garbage-collector=false` (with the v1.38 defaults that value also makes `kube-controller-manager` exit at start, unless the storage version migrator controller is disabled too: `cmd/kube-controller-manager/app/storageversionmigrator.go`) | Restore it. The flag must have the same value on the API server, or finalizers are set that nobody removes. |
| A healthy object disappears again and again | Its owner reference points to another namespace or to an old UID | Look for `OwnerRefInvalidNamespace` events and compare the UIDs. Correct or remove the reference. |
| A dependent is never collected | Its owner's kind cannot be resolved, or a cluster-scoped object names a namespaced owner | Remove the reference and delete the object by hand |
| Pods keep running after a Job was deleted | Raw DELETE without a policy | Delete the Pods. Set the policy in the client. |
| CRD stays with the condition `Terminating` | An instance has a finalizer | Find the instance, as for a namespace |
| Finished Pods and their logs vanish | More than 12,500 finished Pods in the cluster, or a Job TTL | Set history limits and TTLs on purpose, and ship the logs elsewhere |
| 409 `object is being deleted: ...` on create | The old object with this name still waits for its finalizers | Finish the old deletion first |

## Debugging

### Questions in order

1. **Is it being deleted at all?** Without a `deletionTimestamp` nobody has asked for it, or the DELETE was refused.
2. **Which lock holds it?** Read grace and finalizers together:

```text
kubectl get pod web-0 -n shop -o jsonpath='{.metadata.deletionTimestamp} {.metadata.deletionGracePeriodSeconds} {.metadata.finalizers}'
```

3. **For a namespace: what do the conditions say?** Read them with `kubectl get namespace shop -o yaml`. If they say nothing useful, list everything that is left:

```text
kubectl get apiservices
kubectl api-resources --verbs=list --namespaced -o name | xargs -n 1 kubectl get -n shop --ignore-not-found --show-kind
```

4. **For a dependent: is the owner reference right?** Compare its `uid` with the `metadata.uid` of the owner, not only the names.
5. **Are there complaints?** `kubectl get events -A --field-selector=reason=OwnerRefInvalidNamespace`
6. **Who sent the DELETE?** Only the audit log knows. Look for the user `system:serviceaccount:kube-system:generic-garbage-collector`, `namespace-controller`, `pod-garbage-collector` or `ttl-after-finished-controller` ([[03 - Events, Audit Logs and Tracing]]).

### Inside the garbage collector

The leading `kube-controller-manager` serves the graph in DOT, a text format for graphs, at `/debug/controllers/garbage-collector-controller/graph`. With `?uid=<uid>` it shows only the part around one object. The path is behind the component's authentication and authorization.

Log lines at level 2 explain each decision: `Processing item`, `item has at least one existing owner, will not garbage collect`, `Deleting item` with the policy used, and `remove DeleteDependents finalizer for item`.

| Metric (`workqueue_depth` is beta, the others are alpha) | Use |
|---|---|
| `workqueue_depth` with `name` = `garbage_collector_attempt_to_delete`, `garbage_collector_attempt_to_orphan` or `garbage_collector_graph_changes` | Backlog. A growing `graph_changes` means the graph is behind. |
| `workqueue_depth` with `name="namespace"` | Namespaces waiting for a round |
| `garbagecollector_controller_resources_sync_error_total` | Failed or timed-out synchronisation of the monitors |
| `pod_gc_collector_force_delete_pods_total`, with the label `reason`: `terminated`, `out-of-service`, `orphaned`, `unscheduled` | Which pass removes Pods, and how many |
| `pod_gc_collector_force_delete_pod_errors_total` | Failed removals |
| `ttl_after_finished_controller_job_deletion_duration_seconds` | Delay between expiry and deletion of a Job |

### Where the docs and the code differ

| Topic | Documentation | v1.38.0 | What it means for you |
|---|---|---|---|
| Default propagation policy | Background, even without `propagationPolicy` (Use Cascading Deletion in a Cluster). The Jobs page describes the orphaning default. | `Orphan` for `batch/v1` Jobs and `v1` ReplicationControllers (`pkg/registry/batch/job/strategy.go`, `pkg/registry/core/replicationcontroller/strategy.go`) | Always send a policy, or Pods keep running |
| Status code of a DELETE that only marks | 202 (Finalizers) | 200, except with `orphanDependents: false` (`endpoints/handlers/delete.go`) | Check `deletionTimestamp`, not the code |
| Name of the foreground finalizer | `foreground` in one sentence (Owners and Dependents), `foregroundDeletion` elsewhere | `foregroundDeletion` (`apimachinery/pkg/apis/meta/v1/types.go`) | Search for the long name |
| `kubernetes.io/pv-protection` | Added while a Pod uses the volume, cleared when the Pod stops using it (Finalizers) | Added when the volume is created, removed when a deleted volume is not `Bound` (`plugin/pkg/admission/storage/storageobjectinuseprotection`, `pkg/controller/volume/pvprotection`) | The claim holds the volume, not the Pod |
| Unqualified finalizer names | Rejected (Finalizers) | Rejected for built-in types. Accepted with a warning for custom resources (`customresource/validator.go`). | Use a qualified name anyway |
| `OwnerRefInvalidNamespace` | Reported for an invalid cross-namespace or cross-scope reference (Garbage Collection, Owners and Dependents) | Only if an object with that UID has been observed (`addDependentToOwners`, `processGraphChanges`) | No event does not prove that the reference is right |
| Control of `blockOwnerDeletion` | "A Kubernetes admission controller controls user access" (Owners and Dependents) | The plugin is not enabled by default (`pkg/kubeapiserver/options/plugins.go`). The list of default plugins in the documentation agrees with this. | Enable `OwnerReferencesPermissionEnforcement` if you rely on it |
| Dry run of an unsafe delete | `dryRun` must be left unset (API Concepts) | Accepted: the server reports whether the delete would go through (`corrupt_obj_deleter.go`, `ValidateIgnoreStoreReadError`) | Follow the documentation. Do not depend on the extra. |

## Checklist

- [ ] For a stuck object, I can say which party it is waiting for, from its fields alone.
- [ ] I know that `deletionGracePeriodSeconds: 0` on a Pod means: the kubelet is finished or was bypassed, look at the finalizers.
- [ ] My own clients send `propagationPolicy` and a UID precondition.
- [ ] No manifest or backup in use carries `ownerReferences` from another cluster.
- [ ] Unavailable APIServices raise an alert, because they block every namespace deletion.
- [ ] Operators are uninstalled in the order: custom resources, operator, CRDs.
- [ ] Before removing a finalizer by hand, its work has been done in another way, and only that one key is removed.
- [ ] I do not use `--force` on a Pod while its node may still be running.
- [ ] The value of `--enable-garbage-collector` is the same on the API server and on `kube-controller-manager`.
- [ ] Finished Jobs have a TTL or an owner with history limits.

## Try it yourself

Use a throwaway cluster that you can afford to break.

1. **Compare the three policies.** Goal: see the order of events. Watch Deployments, ReplicaSets and Pods at the same time, and delete the same Deployment once with each policy. Observe which object disappears first, and which finalizers appear.
2. **Two locks on one Pod.** Goal: separate grace from finalizers. Give a Pod a finalizer with an invented name and a long grace period. Delete it. In one run remove the finalizer early, in another run late. Observe `deletionGracePeriodSeconds` and the moment of removal.
3. **A misleading namespace.** Goal: read the conditions critically. Put the same invented finalizer once on a ConfigMap and once on a Pod, in two namespaces, and delete both namespaces. Compare the five conditions.
4. **Take back an orphan.** Goal: understand adoption. Orphan a ReplicaSet, look at its `ownerReferences`, and create the Deployment again. Observe whether any Pod restarts.

## Sources

Kubernetes documentation (kubernetes.io), as of 2026-12-27:

- Finalizers: `/docs/concepts/overview/working-with-objects/finalizers/`
- Owners and Dependents: `/docs/concepts/overview/working-with-objects/owners-dependents/`
- Garbage Collection: `/docs/concepts/architecture/garbage-collection/`
- Use Cascading Deletion in a Cluster: `/docs/tasks/administer-cluster/use-cascading-deletion/`
- Kubernetes API Concepts (resource deletion, force deletion): `/docs/reference/using-api/api-concepts/`
- Pod Termination (including garbage collection of Pods): `/docs/concepts/workloads/pods/pod-termination/`
- Automatic Cleanup for Finished Jobs: `/docs/concepts/workloads/controllers/ttlafterfinished/`
- Jobs: `/docs/concepts/workloads/controllers/job/`
- Pods (Pod generation): `/docs/concepts/workloads/pods/`
- Admission Control in Kubernetes: `/docs/reference/access-authn-authz/admission-controllers/`
- kube-controller-manager: `/docs/reference/command-line-tools-reference/kube-controller-manager/`

KEPs:

- KEP-5080: Ordered Namespace Deletion
- KEP-592: TTL After Finish

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/delete.go`
- `staging/src/k8s.io/apiserver/pkg/registry/rest/delete.go`, `update.go`
- `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`, `corrupt_obj_deleter.go`
- `staging/src/k8s.io/apimachinery/pkg/apis/meta/v1/types.go`, `controller_ref.go`, `validation/validation.go`
- `staging/src/k8s.io/apimachinery/pkg/api/validation/objectmeta.go`, `pkg/apis/core/validation/validation.go`
- `staging/src/k8s.io/apiextensions-apiserver/pkg/registry/customresource/`, `pkg/controller/finalizer/crd_finalizer.go`, `pkg/apiserver/customresource_handler.go`
- `pkg/registry/core/pod/strategy.go`, `pkg/registry/core/namespace/storage/storage.go`, `pkg/registry/apps/deployment/strategy.go`, `pkg/registry/batch/job/`
- `pkg/controller/garbagecollector/` (`garbagecollector.go`, `graph_builder.go`, `graph.go`, `operations.go`, `patch.go`, `uid_cache.go`, `dump.go`)
- `plugin/pkg/admission/gc/gc_admission.go`, `staging/src/k8s.io/apiserver/pkg/admission/plugin/namespace/lifecycle/admission.go`
- `pkg/controller/namespace/namespace_controller.go`, `pkg/controller/namespace/deletion/`
- `pkg/controller/podgc/gc_controller.go`, `pkg/controller/ttlafterfinished/ttlafterfinished_controller.go`
- `pkg/controller/volume/pvcprotection/`, `pkg/controller/volume/pvprotection/`
- `pkg/controller/controller_ref_manager.go`, `pkg/controller/deployment/deployment_controller.go`, `pkg/controller/replicaset/replica_set.go`, `pkg/controller/job/job_controller.go`
- `pkg/kubelet/status/status_manager.go`, `pkg/kubelet/kubelet.go` (`SyncTerminatedPod`)
- `cmd/kube-controller-manager/app/core.go`, `controllermanager.go`
- `staging/src/k8s.io/kubectl/pkg/cmd/delete/`

## Self-check questions

1. You remove the last finalizer of a terminating Pod, and the Pod stays. Which field do you look at, and what is it waiting for?
2. A Deployment is deleted with `Foreground`. In which order do the Deployment, the ReplicaSet and the Pods disappear, and which component removes each finalizer?
3. An object in namespace `a` names an owner in namespace `b`. The owner is healthy. What happens to the object, and why?
4. All namespace deletions hang since the metrics server failed. Why does an API without any objects in these namespaces matter?
5. A namespace reports `All content successfully removed` and does not go away. What do you check first?
6. An aggregated API server is down. Its objects own some ConfigMaps. Does the garbage collector delete them?
7. Why does a controller read its own object live before it adopts another one?
8. Why is removing the `orphan` finalizer by hand more dangerous than removing `foregroundDeletion`?

> [!success]- Answers
> 1. `metadata.deletionGracePeriodSeconds`. It is above 0, so `ShouldDeleteDuringUpdate` was false. The Pod waits for the kubelet's final DELETE with grace 0.
> 2. Pods, then the ReplicaSet, then the Deployment. The garbage collector removes `foregroundDeletion` from both owners when no blocking dependent is left. The API server removes each object during that patch.
> 3. It is deleted. A reference has no namespace, so the owner is looked up in namespace `a`, is not found, and counts as absent. If there is no other living owner, the object is garbage. A warning event `OwnerRefInvalidNamespace` is recorded.
> 4. Discovery returns an error for the whole round. The controller deletes what it knows, but does not finalize a namespace while there was an error, because it cannot know whether the group still has objects there.
> 5. The Pods. If Pods are left, the round ends before the two "remaining" conditions are calculated, and they show their good values.
> 6. No. The check of the owner ends in an error, not in "not found". The item is retried with backoff.
> 7. Its cache may not show yet that it is being deleted. Without the live read it could take back an object that was just orphaned, and the object would be deleted with it.
> 8. Without `foregroundDeletion`, the dependents are deleted a little later in the background, which was the intention anyway. Without `orphan`, the owner disappears before its references were removed from the dependents, so the collector deletes the objects that you wanted to keep.

**Next:** [[04 - The Built-in Controllers and the Cloud Controller Manager]]
