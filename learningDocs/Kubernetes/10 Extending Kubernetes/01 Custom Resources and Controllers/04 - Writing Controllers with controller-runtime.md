#kubernetes #extending

# Writing Controllers with controller-runtime

> [!abstract] What you will learn
> - What a manager owns, in which order it starts and stops its parts, and why that order matters.
> - Why `Get` and `List` read from a local cache while writes go to the API server, what this cache holds, and what to do when it is behind.
> - How an event becomes a call of your `Reconcile` function: sources, predicates, handlers and the priority queue that is now the default.
> - What each return value of `Reconcile` does, exactly as the source defines it, and how long the retry delays are.
> - The design rules of a reconciler, each with its reason and with what breaks if you ignore it.
> - How to use finalizers, owner references, conditions, events and server-side apply from a controller.
> - What kubebuilder generates for you, and what envtest can and cannot test.
> - How the common bugs look in metrics and logs.

## Summary

A controller compares desired state with observed state and acts on the difference. [[01 - Controllers, Informers and the Reconciliation Loop]] explains the parts that client-go offers for this: informers, caches and workqueues. **controller-runtime** is a Go library that connects those parts for you. You write one function, `Reconcile`, that receives the name of an object. The library does the rest: watching, caching, queueing, retrying, leader election, metrics and webhooks. **kubebuilder** is a command-line tool that generates a project around the library.

```mermaid
flowchart LR
    API["API server"] -->|"list and watch"| C["Cache (one informer per type)"]
    C -->|"event"| P["Predicates (filter)"]
    P --> H["Handler (event to request)"]
    H -->|"namespace and name"| Q["Priority queue"]
    Q --> W["Worker: Reconcile"]
    C -->|"Get, List"| W
    W -->|"Create, Update, Patch, Apply, Status"| API
    W -->|"error or RequeueAfter"| Q
```

Six facts carry most of this file:

1. **The request holds a name, not an event.** `reconcile.Request` contains a namespace and a name. Nothing says what happened.
2. **Reads are cached, writes are not.** A read can be older than your own last write.
3. **The first read of a type starts an informer for the whole type.** Reading one Secret can load every Secret of the cluster into memory.
4. **One key is never reconciled twice at the same time.** Different keys may run in parallel, one at a time by default.
5. **A returned error means a retry with growing delay.** `RequeueAfter` means a retry at a time you choose. A nil error and an empty result mean "wait for the next event".
6. **Since controller-runtime v0.23 the default queue is a priority queue.** It has no shared rate limit, unlike the client-go default.

### Versions

| Project | Tag read | Built against |
|---|---|---|
| `kubernetes-sigs/controller-runtime` | v0.25.3 (2026-11-16) | `k8s.io/*` v0.37.0, so client-go for Kubernetes 1.37. Go 1.26. |
| `kubernetes-sigs/kubebuilder`, with its book | v4.16.0 | Generates projects with controller-runtime v0.25.0, controller-tools v0.22.0 and `k8s.io/*` v0.37.0 |
| `kubernetes-sigs/controller-tools` (`controller-gen`) | v0.23.0 | `k8s.io/*` v0.37.0 |

The project makes one minor release for each Kubernetes minor release. On 2026-12-28 there was no release for Kubernetes 1.38 yet. This does not stop you from running a controller on a 1.38 cluster. `VERSIONING.md` promises compatibility with the REST API of supported clusters, but *not* with other versions of the Go libraries. So do not raise `k8s.io/client-go` alone in your `go.mod`. Minor releases may contain breaking changes.

Unless a path starts elsewhere, paths in this file are relative to `pkg/` in controller-runtime v0.25.3. In the code, `ctrl` is the usual import name of the root package, which mostly holds aliases (`alias.go`).

## The manager

`manager.New` (alias `ctrl.NewManager`) builds the object that holds everything a process needs. `manager.Manager` embeds `cluster.Cluster`, which is the part that talks to one API server.

| Part | Get it with | Default |
|---|---|---|
| Scheme: the map between Go types and kinds ([[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]) | `GetScheme()` | client-go's scheme, without your own types |
| Cache | `GetCache()` | All namespaces, filled on demand |
| Client: cached reads, direct writes | `GetClient()` | |
| API reader: no cache at all | `GetAPIReader()` | |
| Field indexer | `GetFieldIndexer()` | |
| RESTMapper: from kind to resource path | `GetRESTMapper()` | Discovers groups on demand |
| Event recorder | `GetEventRecorder(name)` | |
| Leader election | `Options.LeaderElection` | **Off** |
| Metrics server | `Options.Metrics` | On, port 8080, plain HTTP, no authentication. `"0"` turns it off. |
| Health server | `Options.HealthProbeBindAddress` | **Off** unless an address is set. Paths `/healthz` and `/readyz`. |
| Profiling server | `Options.PprofBindAddress` | Off |
| Webhook server | `GetWebhookServer()` | Port 9443. Runs only if something calls this method. |

Two more defaults are worth knowing. `ctrl.GetConfig` sets `QPS` to -1, which switches off client-side rate limiting. The comment gives the reason: the server protects itself with [[04 - API Priority and Fairness]]. And a health endpoint exists only if you add at least one check to it with `AddHealthzCheck` or `AddReadyzCheck`.

### Runnables and the start order

Everything the manager runs is a **runnable**: an object with a method `Start(ctx)` that blocks until it is done. `runnables.Add` (`manager/runnable_group.go`) sorts each one into a group. `controllerManager.Start` (`manager/internal.go`) starts the groups in a fixed order.

| Step | Group | Contents | Why here |
|---|---|---|---|
| 1 | HTTP servers | Metrics, health, profiling | Probes must answer while caches still load |
| 2 | Webhooks | The webhook server | A conversion webhook may be needed to *list* your own type. If the cache came first, both would wait for each other. |
| 3 | Caches | The cluster with its cache | Waits until all known informers have synced |
| 4 | Others | Runnables that say they need no leader election | They may read the cache |
| 5 | Warmup | Controllers with `EnableWarmup` | See below |
| 6 | Leader election | Controllers, and every runnable that does not say otherwise | Only after this process has become leader. Without leader election, at once. |

Three consequences:

- **Standby replicas serve webhooks and metrics.** Only step 6 waits for leadership.
- **Your own runnable runs only on the leader** unless it has a method `NeedLeaderElection() bool` that returns false.
- **A standby has mostly empty caches.** A controller requests its informers when it starts, which is after the election. On a large cluster, the new leader first has to load everything. `EnableWarmup` (off by default, called beta in the source) starts the sources while the process is still on standby. The price is one more set of watches and one more full cache for each standby.

### The stop order

When the context ends, usually on SIGTERM through `ctrl.SetupSignalHandler`, `engageStopProcedure` stops the groups:

1. Warmup runnables, in parallel with everything below.
2. "Others", which includes controllers without leader election.
3. The leader election group. Each controller shuts its queue, cancels the context of running reconciles, and waits for its workers.
4. Caches.
5. Webhooks, then the HTTP servers. They come late, since they may still be answering requests.
6. Leader election itself. If `LeaderElectionReleaseOnCancel` is set, the Lease is released now, when all reconciles have ended *or* the shutdown timeout has passed. In the second case one may still be running, so the process has to exit at once.
7. The event recorder, so that the last events are still sent.

All of this must fit into `GracefulShutdownTimeout`, which is 30 seconds by default. "Graceful" does not mean that a reconcile may finish at leisure. Its context is cancelled in step 3, so its next API call fails with `context canceled`. A reconcile that ignores its context delays the shutdown.

> [!warning] The pod's grace period must be longer than the manager's
> The project that kubebuilder v4.16.0 generates sets `terminationGracePeriodSeconds: 10`, while the manager allows itself 30 seconds. If a reconcile does not react to cancellation, the kubelet kills the process after 10 seconds. The Lease is then not released, even with `LeaderElectionReleaseOnCancel`, and the next leader has to wait for it to expire. Set the pod's value above `GracefulShutdownTimeout`, or lower the latter.

### Leader election

The options map directly to client-go. The algorithm is explained in [[02 - Leader Election and Leases]].

| Option | Default |
|---|---|
| `LeaderElectionID` | None. The manager returns the error `LeaderElectionID must be configured`. |
| `LeaderElectionNamespace` | The pod's own namespace, from the mounted service account files |
| `LeaseDuration`, `RenewDeadline`, `RetryPeriod` | 15 s, 10 s, 2 s |
| `LeaderElectionReleaseOnCancel` | false |

**Losing the Lease is not a graceful stop.** `OnStoppedLeading` sets the shutdown timeout to zero and makes `Start` return the error `leader election lost`. Workers are not waited for. They may still be in the middle of a write. The interface comment is strict about it: the binary "must be exited immediately after this returns". So the usual `os.Exit(1)` after `mgr.Start` is part of the safety design. Do not add cleanup work after it, and never combine such work with `LeaderElectionReleaseOnCancel`.

Leader election reduces overlap but does not exclude it. The rules for reconcilers below have to hold with two active leaders.

## The cache

`cache.New` builds a cache that creates **one informer per kind, on demand**. A read of a type that has no informer yet creates one, starts it and waits until it has synced (`Informers.Get` in `cache/internal/informers.go`). `For`, `Owns` and `Watches` request their informers in the same way.

### What it holds

| Question | Answer at v0.25.3 |
|---|---|
| Which namespaces? | All, unless `DefaultNamespaces` or `ByObject` say otherwise |
| Which objects of a type? | All of them, whatever name you asked for |
| Which fields? | All, *including* `metadata.managedFields`. Set `DefaultTransform: cache.TransformStripManagedFields()` to drop them. |
| Typed, unstructured and metadata-only reads | **Three separate informers.** Reading a Pod as `corev1.Pod` and as `metav1.PartialObjectMetadata` keeps two caches of Pods, which can be at different versions. |
| Do you get the cached object itself? | No, a deep copy. `UnsafeDisableDeepCopy` turns the copy off, and then you must not change the object. |
| Resync | Every 10 hours, plus or minus 10%. It repeats update events from memory. It does not contact the server. |

`cache.Options.ByObject` sets a label selector, a field selector, namespaces, a transform function and other options for one type. This is the main tool against high memory use, because the selector goes into the list and watch requests. The server then sends less.

```go
// Illustrative, not run. Checked against controller-runtime v0.25.3.
mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
	Scheme: scheme,
	Cache: cache.Options{
		DefaultTransform: cache.TransformStripManagedFields(),
		ByObject: map[client.Object]cache.ByObject{
			&corev1.Secret{}: {
				Label: labels.SelectorFromSet(labels.Set{"web.example.com/managed": "true"}),
			},
		},
	},
	Client: client.Options{
		Cache: &client.CacheOptions{DisableFor: []client.Object{&corev1.ConfigMap{}}},
	},
})
```

> [!warning] A filtered cache answers "not found" for objects that exist
> The cache cannot tell "does not exist" from "excluded by the selector". With the options above, `Get` on a Secret without the label returns a NotFound error. Code that then creates the Secret gets `AlreadyExists` from the server, at every retry. Label everything you create, and read other objects with `GetAPIReader()`.

A namespace outside `DefaultNamespaces` is reported more clearly: `unable to get: shop/web because of unknown namespace for the cache`.

### The delegating client

`client.New` with a cache gives a client that decides for each call (`shouldBypassCache` in `client/client.go`):

| Call | Goes to |
|---|---|
| `Get`, `List` of a typed object or of `PartialObjectMetadata` | Cache |
| `Get`, `List` of `unstructured.Unstructured` | **API server**, unless `CacheOptions.Unstructured` is true |
| `Get`, `List` of a type in `CacheOptions.DisableFor` | API server |
| `SubResource(...).Get` | API server |
| Every write | API server |
| Anything through `GetAPIReader()` | API server |

Cached lists have limits that the API server does not have:

- **Field selectors need an index.** Register it with `IndexField` before the start. Otherwise the error is `Index with name field:<name> does not exist`. Only exact matches work. In return, you may index any value that you can compute, including one that the API server cannot select by.
- **There is no paging.** `Continue` is rejected. `Limit` cuts the result.
- **Label selectors scan.** The list visits every object of the namespace, or of the cluster.

> [!warning] A cached read needs `list` and `watch` on the whole type
> The permission `get` is not enough. If the `list` permission is missing, the informer never syncs, and `Get` waits until its context ends. A reconcile has no time limit by default (`ReconciliationTimeout` is 0), so the worker hangs. The only trace is the reflector's log line `Failed to watch`. Grant all three verbs, or read the type without the cache.

### Staleness

A write goes to the server. The event for it has to travel back before the cache shows it. A reconcile that runs in between sees the old state. This is normal, and there are five ways to live with it.

| Approach | How | Good for |
|---|---|---|
| Let the server refuse | `Update` sends `resourceVersion`. A stale one gives 409 `Conflict`. Return the error. | Changes to existing objects |
| Use deterministic names | A second create gives `AlreadyExists` | Objects you create |
| Use server-side apply | It needs no earlier read | Child objects with a known name |
| Read live | `GetAPIReader().Get` just before a dangerous step | Rare steps that cannot be undone |
| Wait for your own writes | `EnableReadYourWritesConsistency` | Counting objects with random names |

The last one is new in v0.25.0, off by default, and called **experimental** in the source. It is a field of `client.CacheOptions`. The client remembers the `resourceVersion` of each of its writes, and a later cached read waits until the informer has seen it (`client/consistency.go`). Its limits:

- It covers only writes made through this client, in the same representation (typed, unstructured or metadata).
- The source says that it "does not work correctly when a resource has more than one Namespace configured".
- `DeleteAllOf` returns an error.
- If the cache's selector excludes the object that you wrote, its event never arrives. The read then waits until a later event of that type comes in or the context ends (derived from `waitForRV`). Combine the option with a reconcile timeout.
- It says nothing about changes made by others.

The Kubernetes controllers solve the same problem with expectations and a consistency store, described in [[01 - Controllers, Informers and the Reconciliation Loop]].

## The client: which write to use

| Method | Request | Sends `resourceVersion`? | Use it for |
|---|---|---|---|
| `Create` | POST | No | New objects |
| `Update` | PUT of the whole object | Yes, the one you read | Finalizers. Small objects that you own alone. |
| `Patch` with `client.MergeFrom(old)` | JSON merge patch of the difference | **No** | One or two scalar fields |
| `Patch` with `client.MergeFromWithOptions(old, client.MergeFromWithOptimisticLock{})` | The same, plus the version | Yes | Any patch that touches a list |
| `Patch` with `client.StrategicMergeFrom(old)` | Strategic merge patch | No | Built-in types only. Custom resources do not support it. |
| `Apply` | Server-side apply | Only if you set it | Child objects, and fields shared with other writers |
| `Status().Update`, `.Patch`, `.Apply` | The same, to the path `/status` | As above | Status |
| `SubResource("scale")`, `("eviction")`, `("token")` and others | The named subresource | | See the examples in `client/interfaces.go` |

> [!warning] A plain merge patch can delete another controller's finalizer
> A JSON merge patch replaces lists as a whole. Suppose your cached copy shows the finalizers `[a]`, and another controller has just added `b`. You add `c` and call `Patch` with `MergeFrom`. The patch says `finalizers: [a, c]`, and `b` is gone. No conflict is reported, because no version was sent. The same happens to `status.conditions` of a custom resource. Use `Update`, or add the optimistic lock.

After `Create`, `Update` and `Patch` the client copies the server's answer into the object you passed. Keep this in mind for status. If you change `app.Status` in memory and then call `r.Update(ctx, &app)` for the metadata, the answer can overwrite your unsaved status with the stored one. Do metadata writes first and compute the status after them.

**Field owners.** Each write is recorded under a manager name in `managedFields`. `client.FieldOwner("webapp-controller")` sets it for one call. `client.Options.FieldOwner` sets it for the whole client. Server-side apply requires it. [[06 - Declarative Management and Server-Side Apply]] explains ownership and conflicts.

**Server-side apply.** `Client.Apply` takes a `runtime.ApplyConfiguration`: a generated type in which every field is a pointer, so that "not set" and "set to zero" differ. The older form, `Patch(ctx, obj, client.Apply)`, is deprecated. For ordinary Go structs it was also risky, since zero values without `omitempty` were sent as wishes. The Kubernetes documentation strongly recommends that controllers *always force conflicts* on objects that they own and manage, because they cannot resolve a conflict themselves. That is `client.ForceOwnership`.

**Helpers that read first.** `controllerutil.CreateOrUpdate` reads the object, calls your function to change it, and writes only if something differs. It costs no request when nothing changed, because the read is cached. `Apply` sends a request at every reconcile, although the server stores nothing if the result is equal. In return, `Apply` never removes fields of other writers, and it has no trouble with defaults. The comment of `CreateOrUpdate` warns about those: if your function resets a field that the server fills with a default, *every* call performs an update.

## The controller

### The builder

`ctrl.NewControllerManagedBy(mgr)` returns a builder. It creates the controller, registers it with the manager and connects its watches.

| Method | Watches | Enqueues |
|---|---|---|
| `For(&T{})` | T, once per controller | The object itself |
| `Owns(&C{})` | C | The owner of kind T that is marked `controller: true`. `builder.MatchEveryOwner` takes all owners of kind T. |
| `Watches(&X{}, handler)` | X | Whatever the handler returns |
| `WatchesMetadata(&X{}, handler)` | X, metadata only | The same, with a much smaller cache |
| `WatchesRawSource(src)` | Any source, for example `source.Channel` for events from outside the cluster | Defined by the source |

Without `Named(...)` the controller takes the kind in lower case as its name. The name must be unique in the process, because it is a label in metrics and logs.

```go
// Illustrative, not run. Checked against controller-runtime v0.25.3.
func (r *WebAppReconciler) SetupWithManager(ctx context.Context, mgr ctrl.Manager) error {
	err := mgr.GetFieldIndexer().IndexField(ctx, &webv1.WebApp{}, "spec.configMapName",
		func(o client.Object) []string {
			return []string{o.(*webv1.WebApp).Spec.ConfigMapName}
		})
	if err != nil {
		return err
	}
	return ctrl.NewControllerManagedBy(mgr).
		Named("webapp").
		For(&webv1.WebApp{}, builder.WithPredicates(predicate.GenerationChangedPredicate{})).
		Owns(&appsv1.Deployment{}).
		Watches(&corev1.ConfigMap{},
			handler.EnqueueRequestsFromMapFunc(r.appsUsingConfigMap),
			builder.OnlyMetadata).
		WithOptions(controller.Options{
			MaxConcurrentReconciles: 5,
			ReconciliationTimeout:   time.Minute,
		}).
		Complete(r)
}

func (r *WebAppReconciler) appsUsingConfigMap(ctx context.Context, cm client.Object) []reconcile.Request {
	var apps webv1.WebAppList
	if err := r.List(ctx, &apps,
		client.InNamespace(cm.GetNamespace()),
		client.MatchingFields{"spec.configMapName": cm.GetName()},
	); err != nil {
		logf.FromContext(ctx).Error(err, "Could not list WebApps for ConfigMap")
		return nil
	}
	reqs := make([]reconcile.Request, 0, len(apps.Items))
	for i := range apps.Items {
		reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(&apps.Items[i])})
	}
	return reqs
}
```

Note the asymmetry. An error in `Reconcile` is retried. An error in a map function has nowhere to go, so the event is lost. Keep map functions small and let them read only from the cache.

With `builder.OnlyMetadata`, the reconciler must also read ConfigMaps as `metav1.PartialObjectMetadata`, or live. A cached `Get` with `corev1.ConfigMap` would start a second, full informer.

### Handlers

A handler turns an event into requests.

| Handler | Detail |
|---|---|
| `EnqueueRequestForObject` | Used by `For` |
| `EnqueueRequestForOwner` | Used by `Owns`. Compares group and kind of the owner reference, not its version or UID. For an update it looks at the old *and* the new object, so both owners learn about a change of ownership. |
| `EnqueueRequestsFromMapFunc` | Runs your function, on the old and the new object for updates |

### Predicates

A predicate can drop an event before the handler sees it. It does not change what is cached. Predicates on one watch are combined with AND. `WithEventFilter` adds a predicate to *every* watch of the builder except raw sources.

**`GenerationChangedPredicate`** drops update events in which `metadata.generation` is equal in the old and the new object. Creates and deletes always pass. For a custom resource with a status subresource, this means:

| Change | `generation` | Event |
|---|---|---|
| `spec` | +1 | Passes |
| Start of a deletion that waits for a finalizer | +1 (`markAsDeleting` in `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`) | Passes |
| `status` | Same | Dropped |
| Labels, annotations, finalizers, owner references | Same | Dropped |
| Resync | Same | Dropped |

It is useful on `For`, because your own status write no longer triggers you. It has four traps:

1. **On `Owns` it hides what you need.** A Deployment that becomes ready changes only its status. With the predicate, the owner never hears about it. Putting it into `WithEventFilter` has this effect by accident.
2. **Some kinds have no generation.** The API server does not set one for ConfigMaps and Secrets (there is no such code in their strategies in v1.38.0). Both sides are 0, so *every* update is dropped.
3. **Code that waits for its own finalizer write waits forever.** If a reconcile adds the finalizer, returns and expects the update event to wake it, nothing comes. Continue in the same pass.
4. **It gives up self-repair of status.** If somebody else overwrites your status, you do not notice. The source comment says so.

To react to annotations as well, combine: `predicate.Or(predicate.GenerationChangedPredicate{}, predicate.AnnotationChangedPredicate{})`. `ResourceVersionChangedPredicate` drops only resyncs.

### The queue

At v0.25.3 the default queue is controller-runtime's own `priorityqueue` (`controller/priorityqueue`). It became the default in v0.23.0. `UsePriorityQueue: new(false)` returns to the client-go workqueue.

It keeps the guarantees of a workqueue. Equal keys are merged, and a key that a worker holds is not given to another worker. It adds an order: higher priority first, and first-in-first-out within one priority.

| Origin of the request | Priority |
|---|---|
| Normal create, update and delete events | 0 |
| Objects of the initial list, after a start | -100 (`handler.LowPriority`) |
| Resync, where old and new `resourceVersion` are equal | -100 |
| Retry or `RequeueAfter` | Same as before, unless `Result.Priority` is set |

This solves an old problem. After a restart, every object has to be reconciled once. With a plain queue, a change made by a user waits behind all of them. Now it overtakes them. There is no ageing in the code, so a low-priority key can wait as long as normal ones keep the workers busy.

**The rate limiter differs too.** This is easy to miss, because the field comment still describes the old default.

| | Priority queue (default) | client-go queue |
|---|---|---|
| Per key | 5 ms × 2^(failures so far), at most 1,000 s | The same |
| Shared by all keys | **Nothing** | 10 per second, with a burst of 100 |

When a thousand keys fail together, nothing in the queue slows the group down. The limits that remain are `MaxConcurrentReconciles` and the server's own fairness system. Set `controller.Options.RateLimiter` to `workqueue.DefaultTypedControllerRateLimiter[reconcile.Request]()` if you want the shared bucket back.

**An event cancels a wait.** If a key is waiting for its delay and an event for it arrives, the queue uses the *earlier* time, which is now. The waiting entry is consumed (`lockedAddWithOpts`). Two effects follow:

- A backoff protects only quiet objects. An object that keeps producing events is retried at once each time.
- A `RequeueAfter` timer does not survive an earlier event. Return it again from *every* reconcile that needs it, and not only from the one that started the wait.

### Concurrency

`MaxConcurrentReconciles` is the number of worker goroutines, 1 by default. It can also be set for the whole manager, or per kind with `GroupKindConcurrency`. The setting closest to the controller wins.

Because a key is never processed twice at the same time, raising the number needs no locks for work on *one* object. You do need care for anything shared: a map in the reconciler struct, a rate limit of an outside service, or two objects that write to the same third object.

### What your return values do

This is `reconcileHandler` in `internal/controller/controller.go`, as a table. The rows are checked from top to bottom.

| Returned | Queue | Failure count | `controller_runtime_reconcile_total` label |
|---|---|---|---|
| Error made with `reconcile.TerminalError` | Not added again | Not reset | `error` |
| Any other error | Added with the rate limiter's delay | +1 | `error` |
| nil, `RequeueAfter > 0` | Reset, then added with this delay | 0 | `requeue_after` |
| nil, `Requeue: true` (deprecated) | Added with the rate limiter's delay | +1 | `requeue` |
| nil, empty result | Not added | 0 | `success` |

- **With an error, the rest of the result is ignored**, except `Priority`. If you return both, the log says `Warning: Reconciler returned both a result with either RequeueAfter or Requeue set and a non-nil error`.
- **`Requeue` has been deprecated since v0.21.** Its comment explains that a rate limiter made for errors is the wrong clock for waiting. Use `RequeueAfter`.
- **A terminal error is for input that cannot work until somebody changes it.** It is logged and counted, but not retried. An event or a restart brings the key back.
- **One terminal error makes a joined error terminal.** The check is `errors.Is(err, reconcile.TerminalError(nil))`, which searches the whole tree. If you return `errors.Join(terminalErr, conflictErr)`, the conflict is not retried either (derived from `terminalError.Is`).
- **A panic is recovered by default** and becomes a normal error `panic: ... [recovered]`. It is retried like any other error, and counted in `controller_runtime_reconcile_panics_total`.
- **`ReconciliationTimeout`** puts a deadline on the context. It does not stop code that ignores the context.

Every reconcile gets a random **reconcile ID**. The logger from `log.FromContext(ctx)` carries it as `reconcileID`, together with `controller`, `controllerGroup`, `controllerKind`, `namespace` and `name`. Always use this logger. `controller.ReconcileIDFromContext` returns the ID, for example to pass it on to an outside service.

## Designing the reconcile function

The FAQ of the project states the main rule: do not write different logic for create, update and delete events. Read all the state you need, then enforce the whole desired state. The rules below follow from that and from the mechanics above.

| Rule | Reason | What happens otherwise |
|---|---|---|
| **Be idempotent and level-based.** Compute the difference from the full state. | Events are merged, repeated and replayed after each restart | Duplicate objects, or a missed step that is never repaired |
| **Never rely on the event that woke you.** | The request holds only a name. Ten events become one call. | Logic such as "a Pod was deleted, so create one" acts on something that is no longer true |
| **Handle deletion first.** | An object that is being deleted still has a full `spec` | The controller re-creates children while the garbage collector deletes them. New finalizers are rejected. |
| **Read, then decide, then write.** | All decisions rest on one view of the world, and nothing is half done when a read fails | A failure in the middle leaves a mixture. The code cannot be tested without a server. |
| **Write status last.** | Status describes the result. It is also the write that is safest to lose. | Status claims something that then failed, or an earlier status write makes a later `Update` fail with 409 |
| **One writer per field.** | There is no lock between controllers | Two controllers overwrite each other without end |
| **Requeue, do not sleep.** | A sleeping reconcile holds a worker. With the default of 1, everything stops. | High queue time while the CPU is idle |
| **Write only when something differs.** | A write that changes the object produces an event, which wakes you again | A hot loop |
| **Tolerate stale reads.** | The cache lags behind your own writes | Too many objects, or repeated outside calls |
| **Pass `ctx` on, and set timeouts for outside calls.** | Shutdown and `ReconciliationTimeout` work only through the context | Hanging workers and a slow failover |

**Why a no-op update is harmless but not free.** If the bytes to be stored are equal to the stored ones, the API server skips the write, and no event follows (`staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go`). So an `Update` without a change does not loop. It still costs a request, with admission and webhooks. What loops is a value that is new each time: a "last checked" timestamp with fractions of a second in `status`, a list in the random order of a Go map, or an error text with a request ID in it.

That last case is the nastiest. The reconcile fails and writes a condition with a new message. The write produces an event, and the event cancels the backoff. The result is a hot loop on an object that should be waiting for minutes. Keep condition messages stable. `GenerationChangedPredicate` on `For` also breaks this circle.

## Building blocks

### Finalizers

A finalizer keeps a deleted object in the API until you have cleaned up. [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]] has the mechanics. You need one only for things that the garbage collector cannot see: objects outside the cluster, or in another namespace.

`controllerutil.AddFinalizer`, `RemoveFinalizer` and `ContainsFinalizer` change or check the object **in memory only**. The first two return whether something changed. You still have to call `Update`. Three rules:

- **Add the finalizer before you create the outside resource.** In the other order, a deletion between the two steps leaves the resource behind.
- **The cleanup must succeed if there is nothing to clean.** After you remove the finalizer, a stale cache can show you the object once more.
- **Name outside resources by UID, not by name.** An object can be deleted and created again with the same name.

The package `finalizer` offers a small registry (`finalizer.NewFinalizers`) for several finalizers on one object.

### Owner references

`controllerutil.SetControllerReference(owner, child, scheme)` adds a reference with `controller: true` and `blockOwnerDeletion: true`. It does two jobs: garbage collection deletes the child after the owner, and `Owns` finds the way from the child back to the owner.

- It returns an `AlreadyOwnedError` if another object already controls the child.
- It refuses an owner in another namespace, and a namespaced owner for a cluster-scoped child.
- With the admission plugin `OwnerReferencesPermissionEnforcement`, setting `blockOwnerDeletion` requires `update` on the owner's `finalizers` subresource. That is why kubebuilder generates a permission for `webapps/finalizers`. The plugin is not on by default.

`SetOwnerReference` adds a plain reference without these two flags. `Owns` ignores it unless you add `MatchEveryOwner`.

### Conditions and observedGeneration

A condition is a named entry in `status.conditions` with the value `True`, `False` or `Unknown`. `meta.SetStatusCondition` (`staging/src/k8s.io/apimachinery/pkg/api/meta/conditions.go`) adds or updates one. It returns whether anything changed, and it sets `lastTransitionTime` **only when the status value changes**. So calling it at every reconcile is safe. If you build the list by hand with the current time, you change the status in almost every reconcile, and the time no longer says when the state changed.

Set `observedGeneration` to the generation of the object that you *read*. If you take it from a later response, you claim to have processed a spec that you never saw.

With server-side apply on `status`, there is no helper that remembers the old time. Your code has to send `lastTransitionTime` itself, and must send the *old* value as long as the status has not changed.

### Events

An Event object tells people what happened. `mgr.GetEventRecorder("webapp-controller")` returns a recorder for the newer API group `events.k8s.io`:

```go
r.Recorder.Eventf(&app, nil, corev1.EventTypeWarning, "DNSFailed", "EnsureDNS", "Could not create DNS record: %v", err)
```

The older `GetEventRecorderFor` writes core `v1` events and is deprecated. The two need **different permissions**. A role that allows `create` and `patch` on `events` in the core group does nothing for `events.k8s.io`. The events are then missing, and only the log shows why. The project that kubebuilder generates contains only the core rule, in the role for leader election. Add the marker shown below when you start to record events. Do not make logic depend on events ([[03 - Events, Audit Logs and Tracing]]).

### Webhooks in the same process

`ctrl.NewWebhookManagedBy(mgr, &webv1.WebApp{})` registers admission webhooks for one type. The interfaces have changed often, so older examples do not compile:

| Release | Change |
|---|---|
| v0.20 | The old interfaces `webhook.Defaulter` and `webhook.Validator`, which were methods on the API type, are removed. `CustomDefaulter` no longer deletes fields that the Go type does not know. |
| v0.23 | Generic interfaces: `admission.Defaulter[T]` and `admission.Validator[T]`. The type is passed to `NewWebhookManagedBy`, and `.For(...)` is gone. `CustomDefaulter` and `CustomValidator` are deprecated aliases. |
| v0.25 | Port -1 turns the webhook server off |

```go
// Illustrative, not run. Checked against controller-runtime v0.25.3.
type WebAppValidator struct{} // validate(obj) is your own function

func (v *WebAppValidator) ValidateCreate(ctx context.Context, obj *webv1.WebApp) (admission.Warnings, error) {
	return nil, validate(obj)
}

func (v *WebAppValidator) ValidateUpdate(ctx context.Context, oldObj, newObj *webv1.WebApp) (admission.Warnings, error) {
	if !newObj.DeletionTimestamp.IsZero() {
		return nil, nil // never block the removal of a finalizer
	}
	return nil, validate(newObj)
}

func (v *WebAppValidator) ValidateDelete(ctx context.Context, obj *webv1.WebApp) (admission.Warnings, error) {
	return nil, nil
}
```

`Defaulter[T]` has one method, `Default(ctx, obj) error`. A plain error from any of them becomes a denial. An API status error keeps its code.

What matters for operation:

- **Every replica serves webhooks**, leader or not.
- **The certificate** is read from `CertDir` (`tls.crt` and `tls.key`), and a changed file is loaded without a restart. If the files are missing at the start, the manager exits.
- **Readiness.** The generated project uses `healthz.Ping`, which says yes before the webhook server listens. Add `mgr.AddReadyzCheck("webhook", mgr.GetWebhookServer().StartedChecker())`, so that the Service sends no requests too early.
- **The builder does not create the webhook configuration object.** That comes from the marker and `controller-gen`.
- **A webhook on Pods or Deployments can block its own controller.** The kubebuilder book calls it the webhook bootstrap problem and recommends excluding the controller's namespace with a `namespaceSelector`.

For simple rules, schema validation in the CRD ([[01 - Custom Resources and CRDs]]) or a policy in CEL avoids the server altogether. See [[05 - Admission Control, Webhooks and CEL Policies]].

## A complete reconciler

The kind is `WebApp` in the group `web.example.com`. It creates one Deployment and one DNS record in an outside system.

```go
// Illustrative, not compiled or run. Checked by reading against controller-runtime v0.25.3.
const dnsFinalizer = "web.example.com/dns-record"

type WebAppReconciler struct {
	client.Client
	DNS DNSClient // your own interface to the outside system
}

func (r *WebAppReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	log := logf.FromContext(ctx)

	var app webv1.WebApp
	if err := r.Get(ctx, req.NamespacedName, &app); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	// 1. Deletion first.
	if !app.DeletionTimestamp.IsZero() {
		if !controllerutil.ContainsFinalizer(&app, dnsFinalizer) {
			return ctrl.Result{}, nil
		}
		if err := r.DNS.Delete(ctx, app.UID); err != nil { // succeeds if absent
			return ctrl.Result{}, err
		}
		controllerutil.RemoveFinalizer(&app, dnsFinalizer)
		return ctrl.Result{}, client.IgnoreNotFound(r.Update(ctx, &app))
	}

	// 2. Finalizer before any outside resource. Then continue, do not return.
	if controllerutil.AddFinalizer(&app, dnsFinalizer) {
		if err := r.Update(ctx, &app); err != nil {
			return ctrl.Result{}, err
		}
	}

	// 3. Enforce the desired state.
	before := app.Status.DeepCopy()
	dep, workErr := r.applyDeployment(ctx, &app)
	if workErr == nil {
		workErr = r.DNS.Ensure(ctx, app.UID, app.Spec.Host)
	}

	// 4. Status last, and only if it differs.
	cond := metav1.Condition{
		Type:               "Ready",
		ObservedGeneration: app.Generation,
		Status:             metav1.ConditionFalse,
		Reason:             "Progressing",
		Message:            "Waiting for the Deployment",
	}
	switch {
	case workErr != nil:
		cond.Reason, cond.Message = "ReconcileFailed", "See the controller log"
	case rolledOut(dep, app.Spec.Replicas):
		cond.Status, cond.Reason, cond.Message = metav1.ConditionTrue, "Available", "All replicas are available"
	}
	meta.SetStatusCondition(&app.Status.Conditions, cond)
	app.Status.ObservedGeneration = app.Generation

	if !equality.Semantic.DeepEqual(before, &app.Status) {
		if err := r.Status().Update(ctx, &app); err != nil {
			if workErr != nil {
				log.Error(workErr, "Could not reconcile WebApp")
			}
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, workErr
}
```

Three details are deliberate. There is no `RequeueAfter` for the rollout, because `Owns` delivers the Deployment's status changes. The condition message is constant, so that a repeated failure does not change the status. And if both the work and the status write fail, only the status error is returned. A joined error would not be retried if `workErr` were terminal.

The Deployment is written with server-side apply, without reading it first:

```go
// Illustrative, not compiled or run. Checked by reading against controller-runtime v0.25.3.
func (r *WebAppReconciler) applyDeployment(ctx context.Context, app *webv1.WebApp) (*appsv1ac.DeploymentApplyConfiguration, error) {
	gvk, err := r.GroupVersionKindFor(app)
	if err != nil {
		return nil, err
	}
	labels := map[string]string{"app": app.Name}
	dep := appsv1ac.Deployment(app.Name, app.Namespace).
		WithLabels(labels).
		WithOwnerReferences(metav1ac.OwnerReference().
			WithAPIVersion(gvk.GroupVersion().String()).
			WithKind(gvk.Kind).
			WithName(app.Name).
			WithUID(app.UID).
			WithController(true).
			WithBlockOwnerDeletion(true)).
		WithSpec(appsv1ac.DeploymentSpec().
			WithReplicas(app.Spec.Replicas).
			WithSelector(metav1ac.LabelSelector().WithMatchLabels(labels)).
			WithTemplate(corev1ac.PodTemplateSpec().
				WithLabels(labels).
				WithSpec(corev1ac.PodSpec().
					WithContainers(corev1ac.Container().
						WithName("web").
						WithImage(app.Spec.Image)))))

	err = r.Apply(ctx, dep, client.FieldOwner("webapp-controller"), client.ForceOwnership)
	return dep, err
}

func rolledOut(d *appsv1ac.DeploymentApplyConfiguration, want int32) bool {
	return d.Status != nil &&
		ptr.Deref(d.Status.ObservedGeneration, 0) >= ptr.Deref(d.Generation, 0) &&
		ptr.Deref(d.Status.UpdatedReplicas, 0) == want &&
		ptr.Deref(d.Status.AvailableReplicas, 0) == want
}
```

- **Send every field you care about, every time.** A field that you leave out is given up, and removed if nobody else owns it.
- **Leave out what others own.** If a HorizontalPodAutoscaler sets `replicas`, do not send it. Otherwise you create a fight.
- **The answer is written back into `dep`.** `rolledOut` therefore uses the state right after the write, not the cache. It checks `observedGeneration`, because directly after a change the Deployment's status still describes the old version.
- `SetControllerReference` works on normal objects, so the reference is written out here.

## kubebuilder in outline

```bash
kubebuilder init --domain example.com --repo example.com/webapp-operator
kubebuilder create api --group web --version v1 --kind WebApp
kubebuilder create webhook --group web --version v1 --kind WebApp --defaulting --programmatic-validation
make manifests generate
```

| Path | Content | Who writes it |
|---|---|---|
| `api/v1/webapp_types.go` | The Go types, with markers | You |
| `api/v1/zz_generated.deepcopy.go` | Copy functions | `make generate` |
| `internal/controller/` | Reconcilers and an envtest suite | You |
| `internal/webhook/v1/` | Defaulter and validator | You |
| `cmd/main.go` | Flags, scheme, manager | Generated, then yours |
| `config/crd/bases`, `config/rbac/role.yaml`, `config/webhook/manifests.yaml` | CRDs, permissions, webhook configuration | `make manifests`. Do not edit. |
| `config/default`, `config/manager`, `config/prometheus`, `config/network-policy` | Kustomize files for the installation | Generated, then yours |
| `PROJECT` | Record of what was generated | kubebuilder |

**Markers** are comments that start with `// +`. `controller-gen` reads them and writes YAML or Go code. They keep permissions and schemas next to the code that needs them.

| Marker | Effect |
|---|---|
| `+kubebuilder:rbac:groups=apps,resources=deployments,verbs=get;list;watch;create;patch` | A rule in the generated ClusterRole. With `namespace=`, a rule in a Role. |
| `+kubebuilder:rbac:groups=events.k8s.io,resources=events,verbs=create;patch` | Permission for `GetEventRecorder` |
| `+kubebuilder:subresource:status` | Turns on the `status` subresource. Without it, `Status().Update` fails, and each status change raises `generation`. |
| `+kubebuilder:object:root=true` | Marks a kind, for the generated copy functions |
| `+kubebuilder:validation:...` | Schema rules, including CEL with `XValidation` |
| `+kubebuilder:printcolumn:...`, `+kubebuilder:resource:...` | Columns, short names, scope |
| `+kubebuilder:webhook:...` | An entry in the webhook configuration |

What the v4.16.0 project sets up around your code: one replica with `--leader-elect`, metrics over HTTPS with authentication and authorization through the API server, HTTP/2 switched off, and a pod that meets the Restricted level. The memory limit is **128 MiB**. That is enough for an empty project, but a cache of all Pods or Secrets in a real cluster can exceed it. See [[06 - Pod Security - Security Contexts and Pod Security Standards]] and [[02 - Metrics and Monitoring]].

## Testing with envtest

`envtest` starts two real programs on your machine, **etcd and kube-apiserver**, installs your CRDs and webhook configurations, and gives you a client configuration. The `kubectl` binary is expected beside them. The binaries come from an index in the controller-tools repository. At tag v0.23.0 the index ended at 1.37.0. On 2026-12-28 the main branch also listed 1.38.0.

| Real in envtest | Missing |
|---|---|
| Schema validation, defaults, pruning, CEL rules | Every built-in controller. A Deployment creates no Pods and never becomes ready. |
| `resourceVersion` conflicts, `generation`, finalizers, subresources | The garbage collector. Children stay after their owner is gone. |
| Server-side apply and field ownership | The namespace controller. A deleted namespace stays in `Terminating` for good. |
| Watches, and so real cache delay | Scheduler, kubelet, network, DNS |
| Admission webhooks, called on a local address | The `ServiceAccount` admission plugin, which is switched off |
| RBAC, if you create a user with `AddUser` | Your generated role. The default user is in `system:masters` and may do everything. |

Practical consequences:

- **Test the owner reference, not the deletion.** The kubebuilder book gives the same advice.
- **Play the missing controllers yourself.** Write the Deployment's status in the test, and check that your condition changes.
- **Use a new namespace for each test**, since deleted ones never go away.
- **Start the manager in at least one test.** The generated test calls `Reconcile` directly with a client that has no cache. It covers the logic, but no watch, predicate, handler or stale read. Use `Eventually` for checks, because everything is asynchronous. The package `envtest/komega` has helpers.
- **Permissions need their own test**, or a run in a real cluster with the generated role.

> [!danger] `USE_EXISTING_CLUSTER=true` points the tests at a real cluster
> With this variable, envtest loads the normal kubeconfig and runs the tests against whatever cluster the current context names. Check that it is not set in your shell or in your build system.

The package `client/fake` is an in-memory imitation. Its own documentation advises to prefer envtest, and lists what is missing: there is no schema validation, and `generation` and `resourceVersion` do not behave correctly. In tests with v0.25.3 an update with an old version did fail with `Conflict`; the difference was that an update without any change still raised the version ([[06 - Testing and Debugging Controllers]]). It is fine for small functions that take a `client.Reader`.

## Worked examples

> [!info] How these were built
> All examples are illustrative. The steps come from reading controller-runtime v0.25.3, and the arithmetic uses its default settings. Names, rates and durations are invented. Nothing was compiled or run.

### Example 1: one change, from the watch event to the status write

A user changes `spec.image` of the WebApp `web` in the namespace `shop`. The controller is the one above.

| # | Type or function | What happens |
|---|---|---|
| 1 | API server | Stores the object. `generation` goes from 3 to 4. |
| 2 | client-go reflector and informer | Receives `MODIFIED`, updates the cache, calls the registered handlers |
| 3 | `EventHandler.OnUpdate` (`internal/source/event_handler.go`) | Builds an `UpdateEvent` with the old and the new object and asks the predicates |
| 4 | `GenerationChangedPredicate.Update` | 4 is not 3, so it passes |
| 5 | `EnqueueRequestForObject.Update` | Makes `Request{shop/web}`. The versions differ, so the priority is 0. |
| 6 | `priorityqueue.AddWithOpts`, `lockedAddWithOpts` | The key is new, so it goes to the ready items |
| 7 | `handleReadyItems` | Marks the key as locked and hands it to a free worker |
| 8 | `Controller.processNextWorkItem`, `reconcileHandler` | Raises `active_workers`, creates the logger and the reconcile ID |
| 9 | `Controller.Reconcile` | Sets up panic recovery and the one-minute deadline, then calls your code |
| 10 | `client.Get`, `informerCache.Get`, `CacheReader.Get` | Returns a deep copy from the cache, with generation 4 |
| 11 | `client.Apply` | PATCH of the Deployment, with `fieldManager=webapp-controller` and `force=true`. Its `generation` rises. The answer shows an older `observedGeneration`. |
| 12 | `DNS.Ensure` | Finds the record as wanted |
| 13 | `meta.SetStatusCondition` | `Ready` goes from `True` to `False`, reason `Progressing`, `observedGeneration: 4` |
| 14 | `Status().Update`, `typedClient.UpdateSubResource` | PUT to `.../webapps/web/status`, with the `resourceVersion` from step 10 |
| 15 | `reconcileHandler` | nil and an empty result: `Forget`, counter `success`, duration recorded, then `Done` |

Then the echoes arrive:

- **The status write of step 14** comes back as an update of the WebApp. The generation is still 4, so the predicate drops it.
- **The Deployment change of step 11** comes back through `Owns`. The key `shop/web` is reconciled again. `Apply` changes nothing, the status is equal, and nothing is written.
- **During the rollout** the Deployment's status changes many times. Each change adds the key, and changes that arrive during a reconcile are merged into one more run. When the last replica is available, `rolledOut` is true, and `Ready` becomes `True`.

A reconcile can also see old data. In this trace it cannot, because the cache is updated before the handler runs. But suppose that a Deployment event had woken the key a moment *before* step 2. That reconcile reads generation 3 and applies the old image, which changes nothing. If it had a status to write, the write would fail with a 409, since the version is old. Then the event for generation 4 arrives and leads to the right result. This is why the rule says "tolerate", not "avoid".

### Example 2: retry delays

A key fails every time, and no event arrives for it. The delay after failure *n* is 5 ms × 2^(*n*-1), at most 1,000 s.

| Failure | Next delay | Total waiting time |
|---|---|---|
| 1 | 5 ms | 5 ms |
| 5 | 80 ms | 155 ms |
| 10 | 2.56 s | 5.115 s |
| 15 | 81.92 s | 163.8 s |
| 18 | 655.36 s | 1,310.7 s, about 22 minutes |
| 19 and later | 1,000 s | 1,000 s more each time |

So a problem that lasted an hour can take up to 16 minutes and 40 seconds to be noticed as fixed. A reconcile that returns `RequeueAfter: 30 * time.Second` for an expected wait has no such growth, and does not count as an error.

**Now 1,000 keys have failed once and are waiting for their retry.** With the client-go limiter, 100 of them retry after 5 ms, and the others are spread out at 10 per second. The last one waits 90 s. With the default priority queue, all 1,000 are due again after 5 ms. With one worker and 50 ms for a failing attempt, a pass takes 50 s, so the worker is the brake. With 50 workers it takes 1 s: 1,000 failing requests per second, until the delays have grown.

### Example 3: what more workers change

There are 1,200 WebApps. One reconcile takes 250 ms, nearly all of it waiting for the network, and sends 2 requests. The controller restarts.

| Workers | Time for all: 1,200 × 0.25 s / workers | Requests per second: workers × 2 / 0.25 s |
|---|---|---|
| 1 | 300 s | 8 |
| 5 | 60 s | 40 |
| 20 | 15 s | 160 |

A user edits one WebApp during this time. Its event has priority 0, and the rest have -100. It is next in line as soon as a worker is free, which is after at most 250 ms, even with one worker. With a first-in-first-out queue it would wait for up to 300 s.

**In normal operation** the number of busy workers is the arrival rate times the duration. For 8 reconciles per second at 0.25 s, this is 2. With 1 worker, the queue grows without end. With 5, there is room to spare.

**One slow key.** An outside call hangs for 60 s. With 1 worker, nothing else is reconciled for a minute. With 5 workers, one fifth of the capacity is gone. More workers hide such a problem. A timeout solves it.

### Example 4: a hot loop

A developer adds `status.lastChecked: <now>` with microseconds and has no predicate on `For`. Each reconcile changes the status, each change is an event, and each event is a new reconcile. If one reconcile takes 40 ms and the event 10 ms, a single object runs 1 / 0.05 s = **20 times per second**, which is 1.7 million status writes per day. With 100 objects and one worker, the worker is always busy, at 25 reconciles per second. The controller reports only successes.

With `metav1.Time` the bug is harder to find. This type is stored with a resolution of one second. A second reconcile within the same second writes equal bytes, no event follows, and the loop stops by itself. It goes on only if a reconcile takes longer than a second, so it can stay hidden in tests and appear under load.

## Good practice

- **Keep one controller per kind**, and map all other objects to it. Documented in the FAQ and the kubebuilder book.
- **Force conflicts when you apply to objects you own.** Documented on the Server-Side Apply page.
- **Give every object you create a deterministic name.** Documented in the FAQ, as the first answer to a stale cache.
- **Return errors, and let the library log them.** Rule of thumb: the library already logs `Reconciler error` with the same fields. A second log line from you doubles the volume. Test: cause one failure and count the lines.
- **Set `ReconciliationTimeout`.** Rule of thumb: the default is no limit, and one missing permission can hang a worker. Choose several times the normal maximum of `controller_runtime_reconcile_time_seconds`. Test: remove a `list` permission in a test cluster and check that `controller_runtime_reconcile_timeouts_total` rises.
- **Decide for every type whether it needs the cache.** Rule of thumb: large types that you read rarely, such as Secrets and ConfigMaps, belong in `DisableFor` or behind a selector. Test: compare the process memory before and after.
- **Strip `managedFields` in the cache**, unless your code reads them. Documented in the comment of `TransformStripManagedFields`.
- **Start with one worker and raise the number when the queue time grows.** Rule of thumb: 1 hides races, so also run your tests with more.
- **Return `RequeueAfter` for anything that sends no events**, such as a cloud service. Documented in the comment of `SyncPeriod`, which advises against lowering the resync period instead.
- **Let an idle controller be idle.** Rule of thumb: with no changes in the cluster, `controller_runtime_reconcile_total` should stand still, apart from your timers. This simple test finds most hot loops.
- **Read the release notes at every minor upgrade.** Documented in `VERSIONING.md`: minor versions may break the API.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Endless reconciles, all successful | A status field changes each time, or a field is reset against a default | Write only stable values. Compare first. Use `Apply` or set defaulted fields explicitly. |
| Endless updates of one object by two managers | Two writers for one field | Find both in `managedFields`. Give the field one owner. |
| Object fails again and again with no growing delay | A changing condition message cancels the backoff | Constant messages, or `GenerationChangedPredicate` on `For` |
| The controller does not react to a child | `GenerationChangedPredicate` on `Owns` or in `WithEventFilter`, a missing controller reference, or `SetOwnerReference` instead of `SetControllerReference` | Remove the predicate. Check `ownerReferences`. |
| Changes of a ConfigMap are ignored | It has no `generation` | `ResourceVersionChangedPredicate`, or none |
| Duplicate children | Random names and a stale cache | Deterministic names |
| `AlreadyExists` at each retry | The cache's selector hides the object | Label it, or read live |
| Memory grows until the container is killed | A cached read of a large type | `DisableFor`, `ByObject`, metadata only |
| One worker hangs forever | Missing `list` or `watch` permission, or an outside call without a timeout | Permission, `ReconciliationTimeout` |
| The process exits two minutes after the start | A watched type cannot be synced: the CRD is missing, or the permission is | Install the CRD first. Check the role. |
| Objects stay in `Terminating` | The controller is not running, its cleanup fails, or a webhook rejects the update | Repair the controller. Remove a finalizer by hand only if you accept what is left behind. |
| Invalid objects cannot be deleted | `ValidateUpdate` checks objects that are being deleted | Skip validation when `deletionTimestamp` is set |
| The timer stops after some time | `RequeueAfter` was returned only once, and an event consumed it | Return it from every pass |
| Failover takes long on a clean restart | The Lease was not released, or the cache loads slowly | `LeaderElectionReleaseOnCancel` with a sufficient grace period, `EnableWarmup` |

A grace period that fits the default shutdown timeout:

```yaml
spec:
  template:
    spec:
      terminationGracePeriodSeconds: 45
```

## Debugging

### Metrics

All of these are on by default at `/metrics`. The label `controller` is the controller's name.

| Metric | Reading it |
|---|---|
| `controller_runtime_reconcile_total{result}` | The rate per result. A high rate of `success` on a quiet cluster is a hot loop. |
| `controller_runtime_reconcile_errors_total` | Includes terminal errors and conflicts |
| `controller_runtime_terminal_reconcile_errors_total` | Objects that need a person |
| `controller_runtime_reconcile_panics_total`, `controller_runtime_reconcile_timeouts_total` | Should stay at 0 |
| `controller_runtime_reconcile_time_seconds` | Duration of a reconcile |
| `controller_runtime_active_workers`, `controller_runtime_max_concurrent_reconciles` | If they are equal for a long time, the workers are busy or stuck |
| `workqueue_depth{priority}` | Keys that are ready. Keys in backoff are not counted. After a restart, look at the priority 0 alone. |
| `workqueue_queue_duration_seconds` | How long a ready key waits for a worker |
| `workqueue_longest_running_processor_seconds` | A line that rises steadily is a stuck worker |
| `workqueue_retries_total` | Every add with a delay, including a normal `RequeueAfter` |
| `rest_client_requests_total{code,method}` | `409` means conflicts, `403` missing permissions, `429` throttling by the server |
| `leader_election_master_status` | 1 on the leader |
| `controller_runtime_webhook_requests_total{webhook,code}`, `controller_runtime_webhook_latency_seconds` | Webhooks. The label `webhook` is the path. |
| `controller_runtime_client_consistency_wait_duration_seconds` | Waiting time of the read-your-writes option |

Request latency (`rest_client_request_duration_seconds`) is *not* collected by default. Turn it on with `metrics.RegisterRESTClientMetrics`.

### How a bug looks

| Bug | Reconcile rate | Errors | Queue | Other signs |
|---|---|---|---|---|
| Hot loop | High, `success` | None | Short, `workqueue_adds_total` high | Many `PUT` or `PATCH` with code 200 |
| Fight between controllers | High in both | Some 409 | Short | `managedFields` shows two managers with recent times |
| Too few workers | Flat at a maximum | Few | Depth and queue time grow | Active workers equal the maximum |
| Stuck worker | Drops | None | Grows | Longest running processor rises |
| Missing permission for a cached read | Drops to zero | None, or timeouts | Grows | `Failed to watch` in the log, `403` in `rest_client_requests_total` |
| Not the leader | Zero | None | Empty | `leader_election_master_status` is 0. This is normal for a standby. |

### Log lines worth knowing

| Text | Meaning |
|---|---|
| `Reconciler error` | `Reconcile` returned an error. The fields hold the object and the reconcile ID. |
| `the object has been modified; please apply your changes to the latest version and try again` | A 409. Normal now and then. If it appears at every reconcile, you have two writers, or two writes with one stale object. |
| `failed to wait for webapp caches to sync` | A source did not sync within `CacheSyncTimeout`, which is 2 minutes. The manager then exits. |
| `if kind is a CRD, it should be installed before calling Start` | The CRD is missing. It is tried again every 10 seconds until the timeout. |
| `the cache is not started, can not read objects` | The cached client was used before `mgr.Start`. Use `GetAPIReader()` there. |
| `leader election lost` | The Lease could not be renewed in time. During a clean shutdown the same text can appear after `error received after stop sequence was engaged`, and is then harmless. |
| `log.SetLogger(...) was never called; logs will not be displayed` | `ctrl.SetLogger` is missing in `main` |

Set the log level to 5 to see `Reconciling`, `Reconcile successful` and, every 10 seconds, the content of the priority queue (`workqueue_items`).

### Where the docs and the code differ

Here "docs" means the comments, release notes and book of the projects themselves. "Code" is controller-runtime v0.25.3 unless noted.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Default rate limiter | Comment of `controller.TypedOptions.RateLimiter`: the default has "both overall and per-item rate limiting" | `NewTypedUnmanaged` uses only the per-key limiter with the priority queue | No shared limit by default |
| Default queue | Comment of `NewQueue`: defaults to `NewRateLimitingQueueWithConfig` | Defaults to `priorityqueue.New` | Priorities apply unless you turn them off |
| Read-your-writes option | Release notes of v0.25.0: `Client.EnableReadYourWritesConsistency` | The field is in `client.CacheOptions`, so `Client.Cache.EnableReadYourWritesConsistency` | The short form does not compile |
| Order of shutdown | Comment in `engageStopProcedure`: stop the caches before the leader election runnables | Caches are stopped after them | Reconcilers keep their cache while they finish |
| Compatibility table | `README.md` ends at v0.24 | `go.mod` of v0.25.3 requires `k8s.io/*` v0.37.0 | Read `go.mod` |
| Metrics list | The kubebuilder book (v4.16.0) links v0.16.3 and describes `workqueue_retries_total` as retries | Newer metrics are missing in the list. The counter includes every delayed add. | A periodic `RequeueAfter` raises it without any failure |
| Status with server-side apply | The book's example sends a condition with only type, status and reason | The CRD schema generated for `metav1.Condition` also requires `message` and `lastTransitionTime` | The example is rejected with such a CRD. Send all five fields. |
| API server flags in envtest | The book sets `Environment.KubeAPIServerFlags` | The field does not exist | Use `ControlPlane.GetAPIServer().Configure()` |
| Leader election flag | Generated `cmd/main.go`: "will ensure there is only one active controller manager" | client-go does not promise this ([[02 - Leader Election and Leases]]) | Design for a short overlap |

## Checklist

- [ ] `Reconcile` gives the same result when it is called twice, and after a restart.
- [ ] Deletion is handled before anything else, and cleanup succeeds if nothing is left.
- [ ] The finalizer is stored before the first outside resource is created.
- [ ] Every child has a deterministic name and a controller reference.
- [ ] Every field has one writer. Applies use a fixed field owner and force.
- [ ] Merge patches that touch lists carry the optimistic lock.
- [ ] Status is written last, only if it differs, with `observedGeneration` and stable messages.
- [ ] Predicates on `Owns` do not hide status changes.
- [ ] Every cached type is a deliberate choice, with `get`, `list` and `watch` permission.
- [ ] `ReconciliationTimeout` is set, and outside calls use `ctx`.
- [ ] The pod's grace period is longer than the manager's shutdown timeout.
- [ ] The process exits right after `mgr.Start` returns.
- [ ] Readiness includes the webhook server, if there is one.
- [ ] At least one envtest runs the whole manager. Permissions are tested separately.
- [ ] Alerts exist for the error rate, the queue time and stuck workers.
- [ ] With no changes in the cluster, the controller sends no writes.

## Try it yourself

These need a throwaway cluster that you can afford to break, and a small generated project.

1. **Make a hot loop and stop it.** Write the current time with fractions of a second into `status` at each reconcile. Observe the reconcile rate, the queue depth and the API requests. Then stop the loop in two different ways, and compare what each gives up.
2. **Hide a child's status.** Add `GenerationChangedPredicate` to `Owns` for a Deployment. Observe what happens to your `Ready` condition during a rollout, and what brings it up to date in the end.
3. **Remove one permission.** Take `list` on a type that you read only with `Get` out of the role. Observe which metrics change, and what the log says. Repeat with a `ReconciliationTimeout`.
4. **Edit during a backlog.** Create several hundred objects, slow the reconcile down, restart the controller and change one object. Measure how long the change takes. Then turn the priority queue off and repeat.

## Sources

Official Kubernetes documentation (kubernetes.io):

- Controllers: /docs/concepts/architecture/controller/
- Server-Side Apply, section "Using Server-Side Apply in a controller": /docs/reference/using-api/server-side-apply/
- Finalizers: /docs/concepts/overview/working-with-objects/finalizers/
- Owners and Dependents: /docs/concepts/overview/working-with-objects/owners-dependents/
- Operator pattern: /docs/concepts/extend-kubernetes/operator/
- Admission Control in Kubernetes: /docs/reference/access-authn-authz/admission-controllers/
- Kubernetes API conventions: the GitHub repository `kubernetes/community`, `contributors/devel/sig-architecture/api-conventions.md`

The GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3:

- `README.md`, `VERSIONING.md`, `FAQ.md`, `go.mod`, `alias.go`
- `designs/priorityqueue.md`, `designs/warmreplicas.md`
- `pkg/manager/manager.go`, `internal.go`, `runnable_group.go`; `pkg/cluster/cluster.go`; `pkg/leaderelection/leader_election.go`; `pkg/config/controller.go`
- `pkg/cache/cache.go`, `informer_cache.go`, `delegating_by_gvk_cache.go`, `multi_namespace_cache.go`, `internal/informers.go`, `internal/cache_reader.go`
- `pkg/client/client.go`, `interfaces.go`, `patch.go`, `options.go`, `typed_client.go`, `fieldowner.go`, `consistency.go`, `config/config.go`, `fake/doc.go`
- `pkg/builder/controller.go`, `options.go`, `webhook.go`
- `pkg/controller/controller.go`, `pkg/internal/controller/controller.go`, `pkg/controller/priorityqueue/`, `pkg/controller/controllerutil/controllerutil.go`, `pkg/reconcile/reconcile.go`
- `pkg/predicate/predicate.go`, `pkg/handler/`, `pkg/internal/source/`
- `pkg/webhook/server.go`, `pkg/webhook/admission/defaulter_custom.go`, `validator_custom.go`; `pkg/recorder/recorder.go`; `pkg/finalizer/finalizer.go`
- `pkg/metrics/`, `pkg/internal/controller/metrics/metrics.go`, `pkg/envtest/server.go`, `pkg/internal/testing/controlplane/`
- Release notes of v0.20.0 to v0.25.3, read 2026-12-28

Other repositories:

- The GitHub repository `kubernetes-sigs/kubebuilder` at tag v4.16.0: `docs/book/src/reference/` (good practices, finalizers, watching resources, envtest, server-side apply, raising events, metrics reference, webhook bootstrap problem), and the generated project in `testdata/project-v4`
- The GitHub repository `kubernetes-sigs/controller-tools` at tag v0.23.0: `pkg/rbac/parser.go`, `pkg/crd/markers/`, `envtest-releases.yaml` (also at the main branch, read 2026-12-28)
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`, `staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go`, `staging/src/k8s.io/apiextensions-apiserver/pkg/registry/customresource/strategy.go`, `staging/src/k8s.io/apimachinery/pkg/api/meta/conditions.go`, `staging/src/k8s.io/client-go/util/workqueue/default_rate_limiters.go`, `plugin/pkg/admission/gc/gc_admission.go`

## Self-check questions

1. A reconcile calls `r.Get` for a single Secret. What does this load into memory, and which permissions does it need?
2. Why does the manager start the webhook server before the caches?
3. A controller uses `GenerationChangedPredicate` on `For`. It adds a finalizer, calls `Update` and returns an empty result. What happens next?
4. Two controllers each add a finalizer with `Patch` and `client.MergeFrom`. How can one of them be lost, and what prevents it?
5. A reconcile returned `RequeueAfter: 1h`. Ten minutes later an event arrives, and that reconcile returns an empty result. When does the next one run?
6. A reconcile returns `errors.Join(reconcile.TerminalError(a), b)`, where `b` is a conflict. Is it retried?
7. Your envtest deletes an owner and waits until its child is gone. Why does the test never pass, and what should it check?
8. A controller shows a high rate of successful reconciles while nothing changes in the cluster. Name two likely causes.

> [!success]- Answers
> 1. Every Secret that the cache's configuration allows, by default all Secrets of the cluster. The first read starts an informer for the whole type. It needs `list` and `watch` as well as `get`.
> 2. The API server may have to call the conversion webhook to list the custom resources. If the cache started first, it would wait for a webhook that starts only after the cache.
> 3. Nothing. Adding a finalizer does not change `generation`, so the predicate drops the event. The object waits until its spec changes or the controller restarts. The reconcile should continue in the same pass.
> 4. A merge patch replaces the whole list and sends no version. The second patch, made from a stale copy, contains only its own finalizer. `MergeFromWithOptimisticLock` or `Update` turns this into a 409.
> 5. Not until another event or the resync arrives. The event moved the waiting key to the front, so the timer is gone, and the empty result does not set a new one.
> 6. No. The check finds the terminal error anywhere in the tree, so the key is not added again.
> 7. No garbage collector runs in envtest. Check that the child has the right owner reference.
> 8. A status field that differs each time, such as a precise timestamp or an unsorted list, and a fight with another controller or with a server-side default. In both cases each reconcile writes something, and each write is a new event.

**Next:** [[05 - Advanced Controller Design]]
