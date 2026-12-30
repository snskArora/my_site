#kubernetes #internals #extending

# Controllers, Informers and the Reconciliation Loop

> [!abstract] What you will learn
> - What "level-triggered" means in code, and why it forces every controller to be idempotent.
> - How a reflector fills a cache in v1.38: the streaming list, bookmarks, reconnects, relists and backoff.
> - Which queue sits between the reflector and the cache today (`RealFIFO`, not `DeltaFIFO`), and what changed with it.
> - What a shared informer guarantees about ordering and about `HasSynced`, and what it does not guarantee.
> - Why a workqueue never hands the same key to two workers, and how long a failing key waits before each retry.
> - How controllers live with stale caches: optimistic concurrency, expectations, and the `StaleControllerConsistency*` feature gates.
> - How to read a built-in controller, with a small one as the example.
> - What informers cost in memory and API load, and which metrics exist (and which do not).

## Summary

A **controller** is a loop that compares desired state with observed state and acts on the difference ([[01 - How Kubernetes Works - From kubectl apply to a Running Container]]). Almost every Kubernetes controller written in Go is built from the same parts, which live in the library `client-go`:

```mermaid
flowchart LR
    API["API server"] -->|"list and watch"| R["Reflector"]
    R --> Q["RealFIFO (queue of deltas)"]
    Q --> P["process loop"]
    P -->|"1. update"| S["Indexer (local cache)"]
    P -->|"2. notify"| L["processorListener, one per handler"]
    L --> H["event handler"]
    H -->|"key only"| W["workqueue"]
    W --> C["worker: sync(key)"]
    S -->|"read through a lister"| C
    C -->|"write"| API
```

Five ideas explain the design:

1. **The event is only a hint.** A handler reduces every event to a key such as `shop/web`. The worker then reads the current state. It does not know what changed.
2. **Reads come from memory, writes go to the API server.** So a read can be older than the controller's own last write.
3. **One informer per type and process.** Its cache and its watch are shared by all controllers in that process.
4. **The workqueue merges and serializes.** A hundred events for one key become one or two syncs, and one key is never processed by two workers at once.
5. **Failure is a delayed retry.** The key goes back into the queue with a growing delay.

Everything here was read from the v1.38.0 source. Unless a path starts elsewhere, file names are relative to `staging/src/k8s.io/client-go`. The server side of list and watch is in [[03 - Storage, Resource Versions and the Watch Cache]]. The user's view of `resourceVersion` is in [[04 - The Kubernetes API - Objects, Groups and Versions]].

## Level-triggered, not edge-triggered

The words come from electronics. An **edge-triggered** input reacts to a change of the signal. A **level-triggered** input reacts to its current value.

| | Edge-triggered design | Level-triggered design |
|---|---|---|
| Question | What just happened? | How do things stand now? |
| Input | "Pod deleted, so create one" | "3 wanted, 2 exist, so create one" |
| Missed event | Permanent error | Repaired by the next sync |
| Duplicate event | Acts twice | Second sync finds nothing to do |
| Needs | Complete, ordered history | Current state only |

The Kubernetes API conventions state the rule. If a value goes from 2 to 5 and then to 3, the system does not have to pass through 5. Its behaviour is "level-based rather than edge-based", which is robust when intermediate changes are missed. The project's controller guide says the same from the other side: the loop is "get desired, get current, make changes", and watches "are all merely optimizations of this logic".

Kubernetes controllers are therefore **edge-prompted but level-driven** (my wording). An event decides *when* to look. The state decides *what* to do.

### Why a controller must be idempotent

An operation is **idempotent** if doing it twice has the same result as doing it once. A sync function has to have this property, because it runs again in all of these cases:

| Case | What happens | What a non-idempotent controller does wrong |
|---|---|---|
| Missed events | A watch was down, and the relist shows only the final state. Intermediate states are gone. | Waits for a transition that it will never see |
| Relist | Known objects are delivered again as updates | Repeats an action for each object |
| Resync | Handlers get an update for every cached object, with nothing changed | The same, on a timer |
| Restart | The cache is empty, so every object arrives as an "add" | Treats old objects as new and creates everything again |
| Crash between two writes | Step 1 was done, step 2 was not, and no memory of it remains | Repeats step 1 |
| Duplicate work | A write succeeded, but the response was lost, so the key is retried | Creates a second object |
| Own writes | The controller's own update comes back as an event | Loops if each sync writes something new |
| Two active leaders | Leader election does not exclude a short overlap ([[02 - Leader Election and Leases]]) | Both act |

The usual techniques are:

- **Compute the difference from the full state**, never from the event.
- **Use deterministic names** for created objects. A second create then fails with `AlreadyExists`, which is harmless. The Deployment controller names a ReplicaSet after a hash of its template for this reason.
- **Write only if something differs.** Otherwise your own event triggers the next sync, forever.
- **Record progress in the API** (in `status`, or as a finalizer), not in memory.

Memory may still be used as an optimization. Expectations, described below, are lost at a restart, and the controller is still correct.

## The reflector: list and watch

`Reflector` (`tools/cache/reflector.go`) keeps a store equal to a collection on the server. `RunWithContext` calls `ListAndWatchWithContext` again and again until its context ends. Each call has two phases: get the full state, then follow changes.

### Phase 1: the full state

Two implementations exist. `WatchListClient` (stable and locked on since v1.38) makes the first one the normal path.

**Streaming list, `watchList`.** The reflector opens a watch with these options:

| Option | Value |
|---|---|
| `sendInitialEvents` | `true` |
| `resourceVersionMatch` | `NotOlderThan` |
| `allowWatchBookmarks` | `true` |
| `resourceVersion` | The last known version, or empty on the first start |
| `timeoutSeconds` | Random, 300 to 600 |

1. The server sends every object as an `ADDED` event. The reflector collects them in a **temporary store**, not in the real one.
2. The server sends a bookmark with the annotation `k8s.io/initial-events-end: "true"`. If it does not come, the reflector logs a warning every 10 seconds.
3. The reflector calls `Replace` on the real store with the complete set and the bookmark's version.
4. The *same* connection continues as the watch of phase 2.

If the stream breaks before the bookmark, the partial result is thrown away. The consumer never sees half a list. Objects in the initial stream are decoded by up to 10 goroutines with their order preserved (`WatchListClientConcurrentDecoding`, beta, on since v1.38, `rest/watch/concurrent_decoder.go`).

**Classic list, `list`.** The reflector falls back to this if the streaming attempt returns an error that is neither retriable nor an expiry. Some clients, such as many fake clients in tests, declare that they do not support streaming, and then the reflector starts here. On the first start it asks for `resourceVersion=0`. Later it asks for its last version.

The first start differs in an important way between the two:

| | First request | Meaning |
|---|---|---|
| Streaming | `resourceVersion` empty | Most recent state, as consistent as a read from etcd |
| Classic | `resourceVersion=0` | Any state that the server has cached, possibly old |

With the classic list, a restarted controller could connect to a lagging API server and see a state *older* than what it saw before the restart. It then acted on the past. The streaming path closes this gap for the first load (derived from `rewatchResourceVersion` and `relistResourceVersion`).

### Phase 2: following changes

`watch` runs in a loop. `handleAnyWatch` receives the events and calls the store: `ADDED` becomes `Add`, `MODIFIED` becomes `Update`, `DELETED` becomes `Delete`, and `BOOKMARK` becomes `Bookmark` if the store supports it. After each event the reflector remembers the event's `resourceVersion`. This is its resume point.

A **bookmark** contains nothing but a version. It says "you have seen everything up to here". It moves the resume point forward when nothing changes, so that a later reconnect is not too old.

### How a watch ends, and what follows

This table is the most useful part of the file for debugging. It is derived from `watch`, `watchList` and `isWatchErrorRetriable`.

| What happens | What the reflector does | Full state fetched again? |
|---|---|---|
| Normal end after 5 to 10 minutes (the requested timeout) | Opens a new watch from the last version, at once | No |
| Connection reset or closed, after some events or more than one second | The same | No |
| Opening the watch fails with "connection refused" or 429 | Waits for the backoff, then retries from the last version | No |
| 429 as an event on the stream | The same | No |
| `ERROR` event with code 410 (version too old) | Leaves `watch`, waits for the backoff, starts phase 1 | Yes |
| The stream closes within one second without an event (`VeryShortWatchError`) | The same | Yes |
| Any other error: an internal error, a decoding error, or a transport error that client-go does not recognize as a closed connection | The same | Yes |

`MaxInternalErrorRetryDuration` can make the reflector retry internal errors without a relist. It is zero by default, so it is off.

After a 410, phase 1 asks for a state *not older than* the last known version. If the server answers that this version is expired or in the future ("Too large resource version"), `isLastSyncResourceVersionUnavailable` is set, and the next attempt asks for the most recent state with an empty version. The reflector thus never knowingly goes back in time, and it cannot get stuck on a version that no longer exists.

### Backoff

The same delay function serves all these waits:

| Parameter | Value |
|---|---|
| First delay | 0.8 s |
| Factor | 2 |
| Cap | 30 s |
| Jitter | Each delay is multiplied by a random number from 1 to 2 |
| Reset | 2 minutes after the previous reset |

The delays are 0.8, 1.6, 3.2, 6.4, 12.8, 25.6, 30, 30 seconds and so on, before jitter.

The reset needs a second look. `backoffManager.Step` compares the clock with the time of the last *reset*, not with the last failure. During a long outage the sequence therefore starts again at 0.8 s about every 2 to 3 minutes (derived from `staging/src/k8s.io/apimachinery/pkg/util/wait/backoff.go`). It does not stay at 30 s. The jitter keeps thousands of clients from returning at the same moment.

### Resync is not relist

These two words are often confused, even in some old comments in the code.

| | Relist | Resync |
|---|---|---|
| Trigger | The watch cannot be resumed | A timer (`resyncPeriod`) |
| Contacts the API server | Yes | **No** |
| Source of data | The server | The local cache |
| Repairs a wrong cache | Yes | No |
| Purpose | Correct the cache | Give handlers another chance to act |

A resync delivers an update event for every cached object, with the same object as old and new. It exists for controllers whose work depends on something that sends no events, such as a cloud API. It also rescues keys that were dropped after an error. In kube-controller-manager the default period is random between `--min-resync-period` (12 hours) and twice that. A controller may choose its own.

## The queue between reflector and cache

### DeltaFIFO is history

Older texts describe a `DeltaFIFO` here. In v1.38 every informer uses **`RealFIFO`** (`tools/cache/the_real_fifo.go`). `newQueueFIFO` in `tools/cache/controller.go` makes the choice by the gate `InOrderInformers`, which is stable and locked on since v1.36. The `DeltaFIFO` type and its branch still exist, and many comments still use the name.

| | `DeltaFIFO` | `RealFIFO` |
|---|---|---|
| Structure | A map from key to a list of deltas, plus a queue of keys | One slice of deltas |
| Unit of work | All pending changes of *one object* | The next change of *any object* |
| Order across objects | Lost: a second change of A is handled together with the first, before an earlier change of B | The order of the watch |
| Can the cache represent one point in time? | No | Yes, if replacements are also atomic |

A **delta** is a pair of a type and an object. With the default gates the types in use are `Added`, `Updated`, `Deleted`, and three that concern the whole collection:

| Delta | Produced by | Effect |
|---|---|---|
| `ReplacedAll` | `Replace`, after phase 1 | The cache is swapped in one step |
| `SyncAll` | `Resync`, by the timer | An update notification for every cached object |
| `Bookmark` | A bookmark event | Only the cache's version moves. No handler is called. |

### Four gates, one goal

| Gate (client-go) | Stage in v1.38 | Default | Effect |
|---|---|---|---|
| `InOrderInformers` | Stable, locked, since v1.36 | on | `RealFIFO` instead of `DeltaFIFO` |
| `AtomicFIFO` | Beta since v1.36 | on | A replacement or a resync is *one* delta, and bookmarks reach the cache |
| `UnlockWhileProcessingFIFO` | Beta since v1.36 | on | The reflector may add to the queue while a delta is processed |
| `InOrderInformersBatchProcess` | Beta since v1.35 | on | Up to 1,000 deltas are applied under one lock of the cache |

The goal is that the cache has **one version**. Before `AtomicFIFO`, a relist of 10,000 objects was 10,000 separate deltas. While they were applied, the cache was a mixture of old and new, and no single `resourceVersion` described it. Now each step moves the cache from one valid state to the next. `Store.LastStoreSyncResourceVersion()` returns the version of that state. If `AtomicFIFO` is off, it returns an empty string. The staleness checks described later depend on it.

In Kubernetes components these gates are set with `--feature-gates`, because the components connect client-go to their own gate registry (`pkg/features/client_adapter.go`). A program of your own reads environment variables of the form `KUBE_FEATURE_AtomicFIFO=false`, unless it connects a registry too.

### Processing

`controller.processLoop` is a single goroutine that calls `PopBatch`:

1. It takes deltas from the front, up to 1,000, and stops at a delta that cannot be batched (`ReplacedAll`, `SyncAll`, `Bookmark`). Such a delta is processed alone.
2. It releases the queue's lock during processing, but only if fewer than 2,000 deltas are waiting. Above that, the lock is kept, and the reflector has to wait. This limits the length of the queue. The pressure then moves back to the API server, which sees a slow watcher.
3. It applies the deltas to the cache, and only then notifies the handlers.

For a `ReplacedAll`, `processReplacedAllInfo` compares the new set with the cache, replaces the cache, and then sends the notifications: first deletions, then updates and additions.

### Objects that vanished during a gap

If an object was deleted while the watch was down, no `DELETED` event will ever arrive. The comparison finds the object in the cache but not in the new list. The handler receives a **tombstone**, a value of type `DeletedFinalStateUnknown`. It holds the key and the last state that the cache knew, which may be old. Every delete handler must accept this type. A handler that asserts `obj.(*v1.Pod)` without a check works for months and then panics after a network problem. The newer typed handlers (`TypedResourceEventHandler`) make the case explicit with `DeletedObject[T]`.

A related trap is an object that was deleted and created again with the same name during the gap. The cache is keyed by name, so the handler sees **one update** from the old object to the new one. Only the `UID` differs. The ReplicaSet controller checks this in `updateRS` and handles it as a deletion followed by an update.

### The transform hook

A `TransformFunc`, set with `SetTransform` or `WithTransform`, can change each object before it is stored. Its main use is to drop large fields that nobody reads. kube-controller-manager removes `metadata.managedFields` from everything it caches (`CreateControllerContext` in `cmd/kube-controller-manager/app/controllermanager.go`).

Two rules follow from the code:

- **It must be idempotent.** On the streaming path it runs twice on the same object: once in the reflector's temporary store and once in `RealFIFO.Replace` (derived from `watchList` and `addReplaceToItemsLocked`). The code comment recommends idempotence in general.
- **It must be fast.** It runs in the path of every event.

All consumers of the informer see the stripped object. Never send such an object back with a full update. The missing fields could be read as a wish to remove them.

## The store, indexes and listers

The cache is a `threadSafeMap` (`tools/cache/thread_safe_store.go`): a Go map from key to object, protected by one read-write lock. The key is `namespace/name`, or `name` for cluster-scoped types (`MetaNamespaceKeyFunc`).

**An index** is a second map, from a computed value to a set of keys. An `IndexFunc` computes the values from an object. The cache updates its indexes in the same locked step as the object.

| Index | Value | Used for |
|---|---|---|
| `namespace` | `metadata.namespace` | Listing one namespace. The generated informers have it by default. |
| `podController` | Namespace plus kind, name and UID of the controlling owner, or the namespace alone for orphans | Finding the Pods of one ReplicaSet without a scan (`AddPodControllerIndexer` in `pkg/controller/controller_utils.go`) |

**A lister** is a typed, read-only view of the cache. The generated listers are thin wrappers around `ResourceIndexer[T]` (`listers/generic_helpers.go`). Their cost is easy to overlook:

| Call | Cost |
|---|---|
| `Pods("shop").Get("web-x")` | One map lookup |
| `Pods("shop").List(selector)` | All Pods in the namespace |
| `List(selector)` for all namespaces | **Every** cached Pod, whatever the selector |

A label selector is always a scan, because labels are not indexed.

> [!warning] Cached objects are shared and read-only
> A lister returns the pointer that is stored in the cache, not a copy. Changing the object is a data race with every other controller in the process, and it does not update the indexes. Call `DeepCopy` before you change anything. Setting the environment variable `KUBE_CACHE_MUTATION_DETECTOR=true` makes client-go compare cached objects with copies every second and panic on a difference. It is meant for tests, because it uses a lot of memory.

## The shared informer

`sharedIndexInformer` (`tools/cache/shared_informer.go`) puts the parts together: one reflector, one queue, one indexer, and any number of event handlers.

### From one change to many handlers

Each handler gets its own `processorListener` with two main goroutines and a buffer:

- `pop` receives notifications and passes them on. If the handler is busy, it stores them in a ring buffer that **grows without limit**.
- `run` calls the handler, one notification at a time.

This isolates handlers from each other. A slow handler delays neither the cache nor its neighbours. The price is memory: a handler that blocks collects notifications until the process runs out of memory. The code comments say so openly. That is why a handler should only compute a key and add it to a workqueue.

### What is guaranteed

| Guaranteed | Not guaranteed |
|---|---|
| The cache is updated *before* the handler is called | That the cache still holds that version. It may already be newer. |
| One handler is called sequentially | Any coordination between two handlers |
| Notifications for one object arrive in order | That you see every intermediate state |
| The states of one object never go backwards within one informer | Any order between two *informers* |

The last line on the right matters most. A controller that watches ReplicaSets and Pods has two watches. It can see a Pod before the ReplicaSet that owns it. For different objects of the same type, the interface comment still promises no order, although `RealFIFO` now keeps the order of the watch. After a streaming relist the objects come out of a Go map, so their order is random. Do not build on it.

### Which updates reach which handler

`OnUpdate` compares the `resourceVersion` of the old and the new object. If they are equal, the notification counts as a **sync** and goes only to handlers that are currently marked as syncing. The resync timer decides who is marked.

A handler starts out marked, and only the timer clears the mark. So if an informer has no resync period at all, unchanged objects are delivered to *every* handler after each relist (derived from `addListener`, `distribute` and `shouldResync`). A handler that wants to skip them compares the two versions, as `updatePod` in the ReplicaSet controller does.

> [!warning] Skipping unchanged objects also skips the safety net
> Only do this if every failure in your sync function leads to a requeue. Otherwise a key that was dropped stays dropped, because the resync event that would have revived it is ignored.

### HasSynced has two meanings

| Call | True when |
|---|---|
| `informer.HasSynced()` | The first full list is in the **cache** |
| `registration.HasSynced()`, on the value returned by `AddEventHandler` | In addition, *this handler* has finished all notifications from that list |

A controller must wait for the first before it reads a lister. Otherwise it sees an empty world and may conclude that everything has to be created. It needs the second if its handlers fill a data structure that the sync function relies on.

`WaitForCacheSync` polls every 100 ms. The newer `WaitFor` waits on channels (`HasSyncedChecker`) and reacts at once.

A handler that is added to a running informer first receives an `OnAdd` for every cached object. `blockDeltas` stops the processing of changes for that moment, so nothing is missed and nothing is delivered twice.

### The factory

`SharedInformerFactory` (`informers/factory.go`) keeps one informer per Go type in a map. `InformerFor` returns the existing informer or creates one. Consequences:

- Ten controllers that watch Pods share one watch and one cache.
- `v1` and `v1beta1` of the same resource are different Go types, and so two informers.
- `Start` starts only the informers that have been requested so far. If you request another one later, call `Start` again. Otherwise it never syncs.
- Options such as `WithNamespace`, `WithTweakListOptions` and `WithTransform` apply to *all* informers of the factory. Two different filters need two factories.
- `WithShardSelector` restricts all informers to a shard of the objects. If the server does not support sharding, the client filters for itself ([[03 - Storage, Resource Versions and the Watch Cache]]).

There are separate factories for custom resources without Go types (`dynamicinformer`) and for metadata only (`metadatainformer`). They do not share caches with the typed factory. How to use them is covered in [[02 - Programming Against the API - client-go and Friends]].

## The workqueue

`util/workqueue` has three layers, each wrapping the one below. A rate-limiting queue decides how long to wait. A delaying queue waits. The base queue deduplicates and serializes.

### The base queue: dirty and processing

`Typed[T]` (`queue.go`) has three fields that matter:

| Field | Type | Meaning |
|---|---|---|
| `queue` | Ordered list | What a worker may take next |
| `dirty` | Set | Keys that need processing |
| `processing` | Set | Keys that a worker holds right now |

The rules are short:

- **`Add(k)`**: if `k` is in `dirty`, return. Else put it into `dirty`. If `k` is *not* in `processing`, also append it to `queue`.
- **`Get()`**: take the head of `queue`, put it into `processing`, remove it from `dirty`.
- **`Done(k)`**: remove `k` from `processing`. If it is in `dirty`, append it to `queue`.

This gives three properties:

1. **Merging.** Any number of `Add` calls before a `Get` result in one item.
2. **No parallel work on one key.** A key in `processing` is never in `queue`, so no other worker can get it.
3. **No lost wake-up.** `Get` clears the dirty mark *before* the work starts. A change that arrives during the work sets it again, and `Done` puts the key back. The sync after that sees the change.

If a worker forgets `Done`, the key stays in `processing` forever, and later events for it have no effect. This is why each worker function starts with `defer queue.Done(key)`.

> [!info] The queue gives exclusion per key, not per object
> A sync of `shop/web` and a sync of `shop/api` run in parallel. If both touch the same third object, only the `resourceVersion` check of the API protects it.

### The delaying queue

`AddAfter(k, d)` (`delaying_queue.go`) puts the key into a heap ordered by due time. One goroutine moves due keys to the base queue. If a key is already waiting, the *earlier* time wins. An `Add` by an event does not remove the waiting entry, so the key is processed now and once more later. That is harmless for an idempotent sync. The heap lives in memory, and keys in it are lost when the process stops. After the restart, the initial list brings all objects back.

### The rate limiter

`AddRateLimited(k)` asks the rate limiter for a delay and calls `AddAfter`. `DefaultTypedControllerRateLimiter` combines two limiters and takes the **larger** delay:

| Limiter | Scope | Parameters |
|---|---|---|
| `TypedItemExponentialFailureRateLimiter` | Per key | 5 ms × 2^(failures so far), at most 1,000 s |
| `TypedBucketRateLimiter` | The whole queue | 10 per second, burst of 100 |

The first slows down a key that keeps failing. The second protects the API server when very many keys fail together. The numbers for ten failures are worked out in the examples.

Three details are often missed:

- **The bucket applies only to `AddRateLimited`.** Keys added by events use `Add` and are not limited.
- **`Forget(k)` resets the failure count.** Call it on success. Without it, the next failure, perhaps weeks later, continues at the old delay, and the map of counts grows.
- **`Forget` is not `Done`.** The first concerns the limiter, the second the queue. A worker needs both.

Some controllers give up. The Deployment controller stops after 15 retries (`maxRetries`), forgets the key and waits for the next event or resync. The ReplicaSet controller retries without limit.

## Acting on a cache that is behind

Each read comes from the cache, and each write goes to the server. The event for a write needs time to come back. In between, the controller does not see its own work. Four mechanisms deal with this, and they solve different problems.

| Mechanism | Protects against | Does not protect against |
|---|---|---|
| Optimistic concurrency (`resourceVersion`) | Overwriting a newer version of *an existing object* | Creating too many objects |
| Deterministic names | Creating the same object twice | Cases where names are random, such as Pods of a ReplicaSet |
| Expectations | Creating or deleting too many Pods | Stale reads of anything else |
| Consistency store | Any sync before the own writes are visible | Changes made by others that have not arrived |

### Conflicts

An update carries the `resourceVersion` it was based on. If the object has changed since, the server answers 409 `Conflict`. There are two correct reactions:

- **Return the error.** The key is requeued, and the next sync uses the newer cache. This is the default choice.
- **Read the object from the API server and try again.** `retry.RetryOnConflict` (`util/retry/util.go`) does this, with 5 attempts about 10 ms apart in `DefaultRetry`. The function you pass must *fetch the object again*. If it reads from the lister, it gets the same stale object and fails again.

A 409 is not an error condition to alert on. It is the mechanism at work.

### Expectations

The ReplicaSet controller creates Pods with random names. Suppose it needs 3, creates 3, and is woken again before the cache shows them. It would count 0 and create 3 more. **Expectations** (`ControllerExpectations` in `pkg/controller/controller_utils.go`) prevent this:

1. Before creating, the sync stores "I expect 3 additions" under its key (`ExpectCreations`).
2. The Pod informer's add handler lowers the number (`CreationObserved`). A failed create lowers it too, since no event will come.
3. While the number is above zero, `SatisfiedExpectations` returns false. The sync then updates `status` but does not create or delete Pods.
4. If the number does not reach zero within 5 minutes (`ExpectationsTimeout`), the expectation expires and the controller acts again. This covers a lost event.

Deletions need more care. A graceful deletion first shows as an update that sets `deletionTimestamp`, and later as a delete event. Counting both would be wrong. `UIDTrackingControllerExpectations` therefore remembers *which* Pods it is waiting for and counts each only once. Despite the name, the tracked values are `namespace/name` keys (`PodKey`).

Expectations are counters, so they only cover actions that were counted. They say nothing about a status write or a patched label.

### The consistency store

A more general answer arrived in v1.36 (KEP-5647, Stale Controller Detection and Mitigation). Versions of the same resource can be compared, and the cache now has one version. So a controller can ask directly: *does my cache include my last write?*

`ConsistencyStore` (`util/consistency/consistency.go`) has three methods:

| Method | Called | Effect |
|---|---|---|
| `WroteAt(owner, ownerUID, resource, rv)` | After a successful write | Remembers the highest version written for this owner and resource |
| `EnsureReady(owner)` | At the start of a sync | Compares with `LastStoreSyncResourceVersion()` of the cache. Returns a `ConsistencyError` if the cache is behind. |
| `Clear(owner, uid)` | When the owner is gone | Frees the record |

If `EnsureReady` fails, the sync returns the error, and the key is retried with the usual backoff. Only this one key waits. Other keys go on.

| Gate | Stage | Writes tracked (from the code) |
|---|---|---|
| `StaleControllerConsistencyReplicaSet` | Beta, on since v1.36 | Pods, ReplicaSet status |
| `StaleControllerConsistencyDaemonSet` | Beta, on since v1.36 | Pods, DaemonSet status |
| `StaleControllerConsistencyStatefulSet` | Beta, on since v1.36 | Pods, claims, StatefulSet status |
| `StaleControllerConsistencyJob` | Beta, on since v1.36 | Pods, Job status, and PodGroup deletions when `WorkloadWithJob` is on |
| `StaleControllerConsistencyHPA` | Beta, on since v1.37 | The HorizontalPodAutoscaler itself |

Each gate declares a dependency on `AtomicFIFO`, because without it the cache has no version to compare (`pkg/features/kube_features.go`). The HPA in the last row is the HorizontalPodAutoscaler.

What the mechanism does not do:

- **It does not make the cache current.** Changes by other clients can still be missing. It guarantees only that a controller reads its own recorded writes.
- **It does not cover Pod deletions** in these controllers. `DeletePod` records no version. Expectations still do that job in the ReplicaSet and DaemonSet controllers.
- **It has no timeout.** If the cache never catches up, the owner is never synced. Expectations, in contrast, expire. A dead watch is the reflector's problem to repair.
- **It is lost at a restart.** The consistent first load by the streaming list makes up for that.

The node lifecycle controller uses the same store for a *circuit breaker* (`NodeControllerLeaseCircuitBreaker`, beta, on since v1.37). Before it declares a node dead, it reads the node's Lease from the API server. If that is newer than its cache, it stops judging any node until the cache has caught up. See [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

The most direct tool remains a live read before a dangerous step. The ReplicaSet controller reads its ReplicaSet from the API server before it adopts a Pod (`claimPods`, `RecheckDeletionTimestamp`), so that it does not adopt for an owner that is being deleted.

## Reporting: status, conditions and events

### Status

A controller writes what it observed to `status`, through the `status` subresource. Three habits are visible in `updateReplicaSetStatus` (`pkg/controller/replicaset/replica_set_utils.go`):

- **Compare first.** If nothing changed, nothing is written.
- **Set `observedGeneration`** to the `generation` that the calculation was based on. The value is taken *before* any retry. Otherwise a retry could claim to have seen a newer spec.
- **Retry once on failure**, with a fresh read, and otherwise return the error.

A **condition** is a named statement in `status` with the value `True`, `False` or `Unknown`. It describes a state, not a transition, so it fits a level-triggered system. The rules are in the API conventions. See [[04 - The Kubernetes API - Objects, Groups and Versions]].

### Events

An **Event** is an object that tells people what a controller did. No controller should depend on one, because events may be dropped, merged and expired. client-go has two libraries for them:

| | `tools/record` | `tools/events` |
|---|---|---|
| Writes to | core `v1` Events | `events.k8s.io/v1` |
| Used by (v1.38.0) | The controllers in kube-controller-manager, the kubelet, kube-apiserver's loop for the default ServiceCIDR | kube-scheduler, kube-proxy, kube-apiserver's loops that repair Service IP and node port allocation |
| Two events are the same if | Source, object, type, reason and *message* match | Type, action, reason, reporter, object and related object match. **The note is not compared.** |
| Repeats | Patch the count each time | Second time: one patch. After that, counted in memory only. |
| Protection | Aggregation and a token bucket | The series mechanism only |

Both share the front part. The recorder puts the event into a **broadcaster** with a queue of 1,000 entries and returns at once. If the queue is full, the event is dropped, with the log line `Unable to record event: too many queued events, dropped event`. One goroutine sends events one after another. If the API server cannot be reached, it tries each event up to 12 times, about 10 seconds apart, and the others wait behind it.

**The older library** passes each event through the `EventCorrelator` (`tools/record/events_cache.go`):

1. **Aggregation.** Events that differ only in the message are counted. When the tenth different message arrives, and no gap was longer than 10 minutes, they are merged into one event whose message starts with `(combined from similar events): `.
2. **Counting.** A repeated event becomes a patch of `count` and `lastTimestamp`.
3. **Spam filter.** Each combination of source, object and type (`Normal` or `Warning`) has a token bucket: 25 at once, then one every 5 minutes. Everything above that is dropped silently.

**The newer library** thinks in **series**. The first event is created. The second identical one adds `series.count: 2`. Later ones change only the memory of the process. Every 30 minutes the current count is written, which also keeps the event from expiring. When a series has been quiet for 6 minutes, the final count is written. So `series.count` in the API can lag far behind the truth, and it shows only the note of the first event. This holds only while the object's `resourceVersion` is unchanged: the compared object reference includes it, so an event about a changed object is a new Event (derived from `getKey` in `tools/events/event_broadcaster.go`).

What an Event object looks like, and how long it lives, is in [[03 - Events, Audit Logs and Tracing]].

## Reading a built-in controller

Most controllers in `pkg/controller` have the same shape. The ServiceAccount controller is a good first one: 242 lines in `pkg/controller/serviceaccount/serviceaccounts_controller.go`. Its job is that every active namespace has a ServiceAccount named `default`.

### The five parts

| Part | Here | What to look for |
|---|---|---|
| Wiring | `newServiceAccountController` in `cmd/kube-controller-manager/app/core.go` | Which informers it gets, and how many workers run (one here) |
| Constructor | `NewServiceAccountsController` | Event handlers, queue and rate limiter |
| Handlers | `serviceAccountDeleted`, `namespaceAdded`, `namespaceUpdated` | How an event becomes a key |
| Run and worker | `Run`, `runWorker`, `processNextWorkItem` | Start-up order, retry policy |
| Sync | `syncNamespace` | The actual logic |

### Handlers: everything becomes one key

The key is the *namespace name*, for both types. A deleted ServiceAccount leads to `queue.Add(sa.Namespace)`. The handler does not say "recreate it". It says "look at this namespace". It also accepts a tombstone.

There is no handler for a *created* or *updated* ServiceAccount. Neither can make the desired state untrue.

### Run: wait, then work

`Run` waits for the caches, starts the workers and blocks until its context ends. At the end it shuts the queue down and waits for running syncs. The controller waits for its *handlers* to be synced (`saHandler.HasSynced`), not only for the caches.

The worker is the same in nearly every controller. The original, shortened by the logging:

```go
func (c *ServiceAccountsController) processNextWorkItem(ctx context.Context) bool {
	key, quit := c.queue.Get()
	if quit {
		return false
	}
	defer c.queue.Done(key)

	err := c.syncHandler(ctx, key)
	if err == nil {
		c.queue.Forget(key)
		return true
	}
	c.queue.AddRateLimited(key)
	return true
}
```

`AddRateLimited` runs before the deferred `Done`. That is safe: the key goes into the delaying queue, and even a direct `Add` would only mark it dirty.

### Sync: a level-triggered function

`syncNamespace` does this:

1. Get the namespace from the lister. Not found means nothing to do.
2. If its phase is not `Active`, stop. Nothing should be created in a namespace that is going away.
3. For each wanted ServiceAccount, look in the lister. If it is there, go on.
4. If not, create it. **`AlreadyExists` is treated as success.** An error caused by a terminating namespace is ignored too.
5. Return the remaining errors together. The worker then retries the key.

Step 4 is where the design pays off. If the cache is behind and does not show the account yet, the create fails harmlessly. The name is deterministic, so this controller needs neither expectations nor a consistency store.

### A method for larger controllers

1. Start with `AddEventHandler` calls. They show what it watches.
2. For each handler, find the key that it adds. This tells you which object it "is about".
3. Read the sync function from the top. Note every early return.
4. Mark each read: lister or live client? Then mark each write.
5. For each write ask: what if this runs twice, or if the process dies right after it?

[[05 - Reading the Source - The Deployment Controller Line by Line]] applies this in full, and [[04 - The Built-in Controllers and the Cloud Controller Manager]] tours the others. To write your own, see [[04 - Writing Controllers with controller-runtime]].

## Scale: memory and API load

**Memory.** An informer holds every object of its type, decoded. What matters is count times decoded size. Extra memory comes from:

- **Relists.** The temporary store holds a complete second set while the old cache is still in place. For a moment, the objects exist twice.
- **Slow handlers.** Each waiting notification keeps its old and new object alive.
- **Indexes.** Each adds a set entry per object. That is small next to the objects.

**API load.** After the start, an informer costs one open watch, plus the events. Reads by controllers cost nothing. The expensive moments are the start and the relist, when the whole collection is sent. The number of *processes* counts, not the number of controllers. In kube-controller-manager only the leader builds its shared informers (`CreateControllerContext` is called after the election), so standby instances do not load the API server with them.

**Ways to reduce both:**

| Measure | Saves | Limits |
|---|---|---|
| Field or label selector on the informer | Network, memory | One filter per informer. Objects that stop matching appear as deleted. |
| One namespace only | The same | One informer per namespace |
| Metadata-only informer | Most of the object | No `spec` or `status` |
| Transform | Memory only | The full object is still sent and decoded |
| Shard selector (`ShardedListAndWatch`, beta, on since v1.38) | Network, CPU, memory per replica | The controller must be able to run as several active replicas |
| Not caching a type, with live reads instead | Memory | Each read is a request |

## Worked examples

> [!info] How these were built
> All examples are illustrative. The steps and formulas are derived from the v1.38.0 source with default settings. Object names, versions and rates are invented. Nothing was run on a cluster.

### Example 1: from etcd to a sync call

The Pod `web-7c9d8-x2k4p` in namespace `shop` has become ready. Its ReplicaSet is `web-7c9d8`. The kubelet's status patch arrives at the API server.

| # | Where | Function | What happens |
|---|---|---|---|
| 1 | API server | `GuaranteedUpdate` | The Pod is written to etcd. The new revision is 120345. |
| 2 | API server | `watchCache.processEvent`, then the dispatcher of the `Cacher` | The event enters the watch cache and goes to every matching watcher |
| 3 | kube-controller-manager | `StreamWatcher.receive` (`staging/src/k8s.io/apimachinery/pkg/watch/streamwatcher.go`) | Decodes the `MODIFIED` event from the open connection |
| 4 | Reflector | `handleAnyWatch` | Checks the type, calls `store.Update`, and records 120345 as the resume point |
| 5 | Queue | `RealFIFO.Update`, `addToItems_locked` | Runs the transform (drops `managedFields`) and appends an `Updated` delta |
| 6 | Process loop | `processLoop`, `PopBatch` | Takes the delta, alone or in a batch |
| 7 | Cache | `processDeltas`, `threadSafeMap.Update` | Fetches the old object, stores the new one, updates the indexes, sets the cache's version to 120345 |
| 8 | Informer | `sharedIndexInformer.OnUpdate`, `distribute` | The versions differ, so every handler gets a notification |
| 9 | Listener | `processorListener.pop`, `run` | Calls the handler of the ReplicaSet controller |
| 10 | Handler | `updatePod`, `resolveControllerRef` | Finds the owner by name in the ReplicaSet lister and checks that the UID matches |
| 11 | Handler | `enqueueRS`, `Typed.Add` | Adds the key `shop/web-7c9d8` |
| 12 | Worker | `processNextWorkItem`, `Get` | Takes the key |
| 13 | Sync | `syncReplicaSet` | `EnsureReady` passes. The ReplicaSet comes from the lister, and its Pods from the index `podController`. 3 wanted, 3 exist. |
| 14 | Sync | `calculateStatus`, `updateReplicaSetStatus` | `readyReplicas` changes from 2 to 3. One request to the API server. |
| 15 | Sync | `WroteAt` | Remembers the version of this write, say 120351 |
| 16 | Worker | `Forget`, `Done` | The failure count is cleared, and the key is released |

If `minReadySeconds` were set, step 10 would also call `enqueueRSAfter`, since no event marks the moment at which a Pod becomes *available*.

The story continues. The status write is a change of the ReplicaSet. The Deployment controller gets it and updates the Deployment. The ReplicaSet controller also gets its own write back and syncs the key again. If that sync starts before the ReplicaSet cache has reached 120351, `EnsureReady` fails, and the key is retried after 5 ms. When it runs, the status is equal, nothing is written, and the chain ends. That final sync without a write is what stops the loop.

### Example 2: one key fails ten times

A key fails at every attempt. The queue is otherwise quiet, so the bucket has tokens and the per-key limiter decides. The delay after failure *n* is 5 ms × 2^(*n*-1).

| Failure | Delay before the next attempt | Total waiting time |
|---|---|---|
| 1 | 5 ms | 5 ms |
| 2 | 10 ms | 15 ms |
| 3 | 20 ms | 35 ms |
| 4 | 40 ms | 75 ms |
| 5 | 80 ms | 155 ms |
| 6 | 160 ms | 315 ms |
| 7 | 320 ms | 635 ms |
| 8 | 640 ms | 1.275 s |
| 9 | 1.28 s | 2.555 s |
| 10 | 2.56 s | 5.115 s |

So the first ten retries take just over **5 seconds**, plus the time of the attempts. This is fast on purpose. Conflicts and stale caches disappear within milliseconds.

Further on:

- The 15th delay is 81.92 s, with a total of 163.8 s. The Deployment controller gives up when the attempt after it fails too.
- The 18th delay is 655.36 s. The 19th would be 1,310.72 s, which is above the limit, so it is **1,000 s**, and so are all later ones. A ReplicaSet that has been failing for hours is retried about every 17 minutes.

After you fix the cause, for example a quota, the key may still wait up to 1,000 s. Any event for the object uses `Add` and starts a sync at once. That is why a small edit, such as an annotation, seems to "unstick" an object.

### Example 3: a thousand keys fail at once

An admission webhook goes down, and 1,000 keys of one queue fail in the same second. The per-key delay is 5 ms for each. The bucket has 100 tokens and refills at 10 per second.

- Keys 1 to 100 find a token and retry after 5 ms.
- Key *k* above 100 waits (*k* - 100) / 10 seconds. Key 1,000 waits **90 s**.
- When the first 100 fail again a few milliseconds later, they reserve new tokens *behind* the other 900. Their second wait is about 90 to 100 s, although their own limiter says 10 ms.

After the webhook recovers, the retries still arrive at 10 per second. The backlog needs about 100 s. A failing group can thus delay the *retries* of a healthy key in the same queue. New events are not affected.

### Example 4: expectations during a scale-up

A ReplicaSet is scaled from 2 to 5. Assume that the Pod cache is slow.

| Step | Expected additions | Pods in the cache | What the sync does |
|---|---|---|---|
| Sync 1 | Set to 3 | 2 | Creates Pods in batches of 1 and 2 |
| An unrelated Pod update wakes the key | 3 | 2 | Without protection: 5 - 2 = 3 more Pods |
| Sync 2 | 3 | 2 | `EnsureReady` fails, since the cache has not reached the version of the last created Pod. Retried with backoff. |
| Two creations arrive | 1 | 4 | Still behind |
| The third arrives | 0 | 5 | Both checks pass. 5 wanted, 5 exist. |

In v1.38 the consistency store catches sync 2 first. With its gate off, sync 2 would run, find the expectation unmet, and only update the status. If one creation event were lost, the expectation would expire after 5 minutes. A relist after a broken watch would deliver the Pod as an addition and lower the count.

### Example 5: events of a scale-up

A new ReplicaSet creates 100 Pods within a few seconds. Each creation records a `Normal` event `SuccessfulCreate` with a different message.

- Events 1 to 9 are created one by one.
- From event 10 on they are combined: event 10 creates the combined event, and later ones patch its count.
- All of them take tokens from the same bucket of 25. So events 10 to 25 reach the API server, and events 26 to 100 are dropped.

`kubectl describe` shows 9 single events and one combined event with a count of 16, not 91. **Counting events is not a way to count what happened.**

### Example 6: memory and traffic of a Pod informer

Assume 150,000 Pods, 200 Pod changes per second, 10 KB per stored Pod and 30 KB per decoded Pod. The last figure is a guess, to be replaced by a heap profile.

| Question | Calculation | Result |
|---|---|---|
| Cache in one process | 150,000 × 30 KB | 4.5 GB |
| Peak during a relist | 2 × 4.5 GB | 9 GB |
| Data for one initial load, uncompressed | 150,000 × 10 KB | 1.5 GB |
| Steady traffic | 200 × 10 KB | 2 MB/s |

**The slow handler.** A handler makes an API call that takes 10 ms, so it handles 100 notifications per second. 200 arrive. The buffer grows by 100 per second. After 10 minutes, 60,000 notifications wait and keep about 60,000 object versions alive: 60,000 × 30 KB = **1.8 GB**. The handler is also 10 minutes behind.

**The agent mistake.** An agent on each of 5,000 nodes watches *all* Pods. The API server then sends 5,000 × 200 = **1,000,000 events per second**. With the field selector `spec.nodeName=<own node>`, it sends each event about once: 200 per second in total.

## Good practice

- **Put only a key into the queue, and do nothing else in the handler.** Documented in the interface comment: long processing belongs elsewhere, "for example through a `client-go/util/workqueue`".
- **Wait for all caches before the first sync.** Documented in the project's controller guide.
- **Never change a cached object. Copy it first.** Documented. Run your tests with `KUBE_CACHE_MUTATION_DETECTOR=true`.
- **Return errors from the sync function and let the queue retry.** Documented. Do not sleep in a worker, because it blocks one of a few workers.
- **Compare before you write.** Rule of thumb: an unconditional status write produces an event, and the event a new sync. To test it, let your controller idle and check that its write requests stop.
- **Use deterministic names for what you create, or use expectations or the consistency store.** Rule of thumb: ask what happens if the last write is not visible yet. To test it, delay the watch in an integration test.
- **Return an error on 409, do not hide it.** Rule of thumb: the next sync has better data. Do not log it as a failure.
- **Share informers through one factory per process.** Documented in the comments of the generated informers: it reduces memory and connections.
- **Do not rely on resync for correctness.** Rule of thumb: it is a safety net with holes of 12 to 24 hours. If an outside system sends no events, use `AddAfter` with a period that you choose. To test it, set the resync period to 0.
- **Name your queues.** Without a name, a workqueue has no metrics.
- **Use an index for every lookup that a sync repeats.** Rule of thumb: a cluster-wide `List` in each sync makes the cost quadratic. Compare `workqueue_work_duration_seconds` as the number of objects grows.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Duplicate objects after a burst of events | The sync counted objects in a stale cache | Deterministic names, expectations or a consistency store |
| Everything is created again after a restart | The first sync ran before the caches were filled | `WaitForCacheSync` before starting workers |
| A controller writes the same object without end | Each sync changes something, such as a timestamp or the order of a list, or two controllers disagree on a field | Compare semantically before writing. Find the other writer in `managedFields`. |
| Panic in a delete handler after a network problem | The handler did not expect `DeletedFinalStateUnknown` | Handle the tombstone, or use typed handlers |
| Memory grows steadily, and reactions are late | A slow or blocked event handler | Move the work behind a workqueue |
| Memory doubles for a short time | A relist holds two sets of objects | Plan for it. Reduce objects with a selector. |
| One object is never processed again | A worker did not call `Done`, or the sync hangs | `defer queue.Done(key)`, timeouts on outside calls |
| Fixed the cause, but nothing happens for minutes | The key waits in backoff, up to 1,000 s | Wait, or change the object slightly |
| A new informer never syncs | `Start` was not called after it was requested, or permission to list or watch is missing | Call `Start` again. Check RBAC and the log. |
| Frequent relists of one type | Expired versions, a watch cut off by a proxy, or very short watches | Check the reflector's log lines and the API server's watch cache |
| A component exits at start after `InOrderInformers=false` was set | The gate is locked | Remove the setting |

## Debugging

### Metrics

Workqueue metrics are beta. All have the label `name`, the name of the queue. The Deployment controller's queue is `deployment`, and the ServiceAccount controller's is `serviceaccount`.

| Metric | Meaning | Reading it |
|---|---|---|
| `workqueue_depth` | Keys waiting | Includes keys that became dirty while in process. Lasting growth means too few workers or slow syncs. |
| `workqueue_adds_total` | Accepted `Add` calls | Merged duplicates are not counted |
| `workqueue_queue_duration_seconds` | Time from `Add` to `Get` | The user-visible delay. Backoff time is *not* included. |
| `workqueue_work_duration_seconds` | Time from `Get` to `Done` | The cost of a sync |
| `workqueue_unfinished_work_seconds` | Sum of the ages of running syncs, updated every 0.5 s | Steady growth means stuck workers. The slope is their number. |
| `workqueue_longest_running_processor_seconds` | Age of the oldest running sync | Finds one hanging sync |
| `workqueue_retries_total` | Calls of `AddAfter` and `AddRateLimited` | Also counts planned delays, so it is not a pure error count |

Informer metrics are alpha. Their labels are `name`, `group`, `version` and `resource`.

| Metric | Meaning |
|---|---|
| `informer_queued_items` | Deltas waiting in `RealFIFO`. A `ReplacedAll` with 10,000 objects counts as 1. |
| `informer_processing_latency_seconds` | Time to apply a delta or a batch to the cache and hand it to the listeners. It does *not* include the handlers. |
| `informer_store_resource_version` | The last 15 digits of the cache's version |
| `<controller>_stale_sync_skips_total` | Syncs that were postponed because the own write was not visible, for example `replicaset_controller_stale_sync_skips_total`. Its labels are only `group` and `resource`. |

`informer_store_resource_version` is the best sign of a lagging cache. Compare it with `apiserver_watch_cache_resource_version` of the same resource. For a quiet resource the value moves only with bookmarks, about once a minute, so a gap of that size is normal there.

> [!warning] There are no reflector metrics
> `tools/cache/reflector_metrics.go` still declares metrics for lists and watches, but nothing in the v1.38.0 code reports them. A dashboard with `reflector_*` series stays empty. KEP-4346 proposed to bring them back, and its status names no release after v1.30. There is also no metric for the buffer of a slow handler. Watch the memory of the process and the log line below.

### Log lines worth knowing

| Text | Meaning |
|---|---|
| `Caches populated` (level 2) | A full state was loaded. Repeated for one type, it means relists. |
| `Watch closed` with an expiry error (level 4) | The version was too old, and a relist follows |
| `Failed to watch` | `ListAndWatch` failed. The text contains the cause, often a missing permission. |
| `Warning: watch ended with error` | An error on the stream, and a relist follows |
| `Data couldn't be fetched in watchlist mode. Falling back to regular list.` (level 4) | The server or a proxy does not support the streaming list |
| `awaiting required bookmark event for initial events stream, no events received for ...` | The server has not started to send the initial state |
| A trace with `slow event handlers blocking the queue` | Applying deltas is slow while more than 10 wait. Despite the text, look for lock contention and expensive indexes first (my reading, since handlers run in other goroutines). |
| A trace `processorListener handler` with `pendingNotifications` | More than 1,024 notifications wait, and one call took over 100 ms. The field `handler` names the culprit. |
| `sync "shop/web-7c9d8" failed with read version: ... is not as new as written version: ...` | The consistency store postponed a sync. Harmless if rare. |

### Questions in order

1. **Did the event arrive?** Compare the versions as above. If the cache is behind, the problem is the watch or the process loop.
2. **Was the key added?** `workqueue_adds_total` should rise. If it does not, look at the handler and its filter.
3. **Is the key waiting?** High depth: too few workers or slow syncs. Low depth and no action: the key is probably in backoff. Look for its errors.
4. **Did the sync decide to do nothing?** Raise the log level to 4. Compare `status.observedGeneration` with `metadata.generation`.
5. **Did the write fail?** Look at the controller's events and at the audit log.

More methods are in [[06 - Troubleshooting Clusters and Nodes]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Stage of `InOrderInformers` | Alpha in 1.33, beta since 1.34 (Feature Gates page) | Beta in 1.33, stable and locked on since 1.36 (`features/known_features.go`) | You cannot turn it off |
| Who exposes `informer_*` metrics | Also kubelet, kube-proxy and cloud-controller-manager (Kubernetes Metrics Reference) | Only informers with a registered name report. Only kube-apiserver, kube-controller-manager and kube-scheduler create such a name (`tools/cache/identity.go` and the `cmd/` directories). | Do not expect these series from node components |
| How controllers tell their Pods apart | By labels (Controllers page) | By the owner reference with `controller: true` and its UID. Labels only decide about adoption and release (`FilterPodsByOwner`, `ClaimPods`). | Two controllers with overlapping selectors do not take each other's owned Pods |
| Handling an expired watch | Clear the local cache, then get or list, then watch (API Concepts) | The reflector keeps serving the old cache and replaces it in one step after a new streaming list | Listers never become empty during a relist. They return older data. |
| The `ConsistencyStore` interface | `EnsureReady` returns a boolean, and `WroteAt` takes an object (project blog, 2026-04-28) | `EnsureReady` returns an error, and `WroteAt` takes a namespaced name (`util/consistency/consistency.go`) | Follow the code |

KEP-5647 also describes a `BookmarkFunc` for event handlers. v1.38.0 does not have it. Bookmarks move the version of the cache, and no handler is told.

## Checklist

- [ ] I can explain what my controller does if an event is lost, duplicated or late.
- [ ] Every handler only computes a key, and delete handlers accept tombstones.
- [ ] Workers start after all caches are synced.
- [ ] Every `Get` has a `Done`, and every success a `Forget`.
- [ ] No code changes an object from a lister without a deep copy.
- [ ] Every create is safe when the cache does not show the last create.
- [ ] An idle controller sends no writes.
- [ ] All queues have names, and we alert on depth, queue duration and unfinished work.
- [ ] Per-node agents use a field selector.
- [ ] Memory limits leave room for a relist.

## Try it yourself

These need a throwaway cluster that you can afford to break, and a small controller that you can change. The `sample-controller` repository is enough.

1. **Lose events on purpose.** Goal: see level-triggering work. Stop the controller, change and delete several of its objects, and start it again. Observe which events the handlers receive, and whether the final state is right.
2. **Watch the merging.** Goal: let the sync function sleep for a few seconds, and update one object many times during that time. Observe the number of handler calls and of syncs.
3. **Measure the backoff.** Goal: make the sync fail for one key and log the times. Observe the delays, and compare them with example 2. Then edit the object during a long delay.
4. **Read stale data.** Goal: create an object in a sync and look it up in the lister right away. Observe how often it is missing. Decide which of the four mechanisms you would use.

## Sources

Documentation (kubernetes.io, source of 2026-12-27):

- Controllers: `/docs/concepts/architecture/controller/`
- Kubernetes API Concepts: `/docs/reference/using-api/api-concepts/` (efficient detection of changes, watch bookmarks, streaming lists, sharded list and watch)
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`
- kube-controller-manager: `/docs/reference/command-line-tools-reference/kube-controller-manager/`
- Kubernetes Metrics Reference: `/docs/reference/instrumentation/metrics/`
- Kubernetes v1.36: Staleness Mitigation and Observability for Controllers (blog, 2026-04-28): `/blog/2026/04/28/kubernetes-v1-36-staleness-mitigation-for-controllers/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-5647 Stale Controller Detection and Mitigation, KEP-3157 Allow informers for getting a stream of data instead of chunking, KEP-4346 Add Informer Metrics, KEP-383 New Event API GA Graduation

Project guidelines (the GitHub repository `kubernetes/community` at commit fe52063599dd):

- `contributors/devel/sig-api-machinery/controllers.md` (Writing Controllers) and `contributors/devel/sig-architecture/api-conventions.md` (API Conventions)

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/client-go/tools/cache/`: `reflector.go`, `reflector_metrics.go`, `the_real_fifo.go`, `delta_fifo.go`, `controller.go`, `shared_informer.go`, `store.go`, `thread_safe_store.go`, `index.go`, `listers.go`, `identity.go`, `informer_metrics.go`, `mutation_detector.go`, `synctrack/synctrack.go`
- `staging/src/k8s.io/client-go/util/workqueue/`: `queue.go`, `delaying_queue.go`, `rate_limiting_queue.go`, `default_rate_limiters.go`, `metrics.go`
- `staging/src/k8s.io/client-go/`: `util/consistency/consistency.go`, `util/retry/util.go`, `features/known_features.go`, `features/envvar.go`, `informers/factory.go`, `informers/core/v1/pod.go`, `listers/generic_helpers.go`, `rest/request.go`, `rest/watch/concurrent_decoder.go`
- `staging/src/k8s.io/client-go/tools/record/event.go` and `events_cache.go`, `staging/src/k8s.io/client-go/tools/events/event_broadcaster.go` and `event_recorder.go`
- `staging/src/k8s.io/apimachinery/pkg/`: `util/wait/backoff.go`, `watch/streamwatcher.go`, `watch/mux.go`, `util/resourceversion/resourceversion.go`
- `staging/src/k8s.io/component-base/metrics/prometheus/`: `workqueue/metrics.go`, `clientgo/fifo/metrics.go`
- `pkg/controller/controller_utils.go`, `pkg/controller/controller_ref_manager.go`, `pkg/controller/serviceaccount/serviceaccounts_controller.go`, `pkg/controller/replicaset/replica_set.go` and `replica_set_utils.go`, `pkg/controller/deployment/deployment_controller.go`, `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, and the daemon, statefulset, job and podautoscaler controllers
- `cmd/kube-controller-manager/app/controllermanager.go` and `core.go`, `pkg/features/kube_features.go` and `client_adapter.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A handler receives "Pod deleted". Why does it add the key of the ReplicaSet and not create a new Pod?
2. A watch ends after seven minutes. Another ends with code 410. What does the reflector do in each case, and what does each cost the API server?
3. What is the difference between a relist and a resync? Which one can repair a wrong cache?
4. A key is being processed when three more events for it arrive. How many further syncs follow, and which data structure ensures it?
5. A key has failed ten times in an otherwise quiet queue. How long has it waited in total? Why can the same key wait 90 seconds after its *second* failure in another situation?
6. A ReplicaSet controller has just created 3 Pods, and the cache does not show them. Name the two checks that stop it from creating 3 more, and say how they differ if an event is lost.
7. Why can `LastStoreSyncResourceVersion` only work with `AtomicFIFO`?
8. A process uses more and more memory, and its cache is up to date. Which part of the informer do you suspect?

> [!success]- Answers
> 1. The event is only a hint. The ReplicaSet may have been scaled down or deleted, or another Pod may exist already. The sync reads the current state and decides. It also gives the right result if the event comes twice.
> 2. After the normal end it opens a new watch from the last version, which costs one request. After the 410 it waits for the backoff and loads the full state again, so the server sends the whole collection.
> 3. A relist fetches the full state from the API server and replaces the cache. A resync only delivers the cached objects to the handlers again. Only the relist can repair the cache.
> 4. One. The first event puts the key into the dirty set, and the others find it there. `Done` sees the dirty mark and queues the key once.
> 5. About 5.1 seconds. In a queue where hundreds of keys fail together, the shared bucket of 10 per second decides, and the key has to wait behind the others.
> 6. The consistency store compares the version of the cache with the version of the last write. Expectations count the additions still to come. A lost event leaves the count too high until it expires after 5 minutes. The consistency check passes as soon as the cache has moved beyond the written version by any later event or bookmark.
> 7. Without it, a relist is applied one object at a time. In between, the cache mixes old and new objects, and no single version describes it.
> 8. The ring buffer of a `processorListener`. A slow or blocked handler collects notifications without limit, while the cache goes on normally.

**Next:** [[02 - Leader Election and Leases]]
