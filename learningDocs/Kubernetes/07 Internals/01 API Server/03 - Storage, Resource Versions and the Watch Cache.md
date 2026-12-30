#kubernetes #internals

# Storage, Resource Versions and the Watch Cache

> [!abstract] What you will learn
> - The layers between a REST handler and etcd, and the Go types that implement them: `storage.Interface`, `CacheDelegator`, `Cacher`, `watchCache` and the etcd3 `store`.
> - How a key is built, what a value contains, and the exact transactions behind create, update and delete.
> - What `resourceVersion` and `resourceVersionMatch` mean for get, list and watch, and which code path answers each combination.
> - How the watch cache keeps the current state, a window of events and B-tree snapshots, and how it answers a consistent read without reading the objects from etcd.
> - How a watch starts, falls behind, catches up, expires with 410, or is cut off, and what a client must do in each case.
> - How continue tokens survive or fail when etcd is compacted.
> - How to estimate the memory of the watch cache for a large resource.
> - How storage versions and StorageVersionMigration rewrite old objects, and which metrics expose each mechanism.

## Summary

The registry layer of the API server ([[01 - The API Server Request Path]]) does not talk to etcd. It talks to a Go interface, `storage.Interface`. For almost every resource, two implementations are stacked behind that interface. The lower one, the etcd3 `store`, turns objects into bytes and etcd transactions. The upper one, the watch cache, holds every object of the resource decoded in memory, together with recent events.

Five ideas explain most behaviour:

1. **A resourceVersion is an etcd revision.** The revision is one counter for the whole etcd cluster, so it orders all writes, not only writes to one object.
2. **Every write is one compare-and-swap.** The transaction says "write this if the key was last modified at revision N". If that fails, the server reads the newer object and runs the update function again.
3. **A cache can give a consistent answer if it can prove how fresh it is.** The server asks etcd only for the current revision, waits until the cache has reached it, and answers from memory.
4. **Old states are cheap to keep.** The cache stores objects in a B-tree and clones the tree after each event. Clones share almost everything, so the server can answer a list "as of revision N" from memory.
5. **History is finite.** The cache keeps a window of events, and etcd is compacted every five minutes. A client that asks for something older gets 410 and must start again from the current state.

In v1.38, consistent lists, consistent gets, most historical lists, conflict retries and all watches of cached resources are answered from the watch cache. etcd handles writes, freshness checks and fallbacks.

Everything here was read from the v1.38.0 source. Unless a path starts elsewhere, file names are relative to `staging/src/k8s.io/apiserver/pkg/storage`. etcd itself is covered in [[01 - etcd Internals - Raft, MVCC and bbolt]] and [[02 - etcd for Kubernetes - Data, Sizing and Operations]]. The user's view of `resourceVersion` is in [[04 - The Kubernetes API - Objects, Groups and Versions]].

## The layers

```mermaid
flowchart TD
    R["registry Store (pkg/registry/generic/registry/store.go)"] --> D["CacheDelegator (cacher/delegator.go)"]
    D -->|"reads and watches it can serve"| C["Cacher (cacher/cacher.go)"]
    D -->|"writes and fallbacks"| S["etcd3 store (etcd3/store.go)"]
    C --> W["watchCache: B-tree, indexes, snapshots, event history"]
    C -->|"one list and one watch per resource"| S
    S --> E["etcd"]
```

| Layer | Type | Job |
|---|---|---|
| Contract | `storage.Interface` (`interfaces.go`) | `Create`, `Get`, `GetList`, `GuaranteedUpdate`, `Delete`, `Watch`, single-attempt forms `UpdateOnce` and `DeleteOnce`, and helpers such as `GetCurrentResourceVersion`, `RequestWatchProgress` and `CompactRevision` |
| Router | `CacheDelegator` | Decides per request: cache or etcd. Handles fallback. |
| Cache | `Cacher` | Runs the reflector that fills the cache, and dispatches events to watchers |
| Data | `watchCache` | Current state, indexes, snapshots, event history, freshness |
| etcd client | etcd3 `store` and `watcher` | Encoding, transformation, transactions, etcd watches |

`StorageWithCacher` in `pkg/registry/generic/registry/storage_factory.go` builds the stack. With `--watch-cache=false`, or a size of 0 for the resource in `--watch-cache-sizes`, `UndecoratedStorage` is used and requests go straight to the etcd3 store. Events are uncached by default (`DefaultWatchCacheSizes` in `pkg/kubeapiserver/default_storage_factory_builder.go`). They are written often, expire, and have few readers. Any other number in `--watch-cache-sizes` only means "on", because sizing is automatic.

A built-in resource has one cache per API server. A custom resource has one per version that is served or stored, because the handler builds a separate storage for each version (`getOrCreateServingInfoFor` in `staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/customresource_handler.go`). A CustomResourceDefinition (CRD) with three served versions therefore keeps three decoded copies of its objects.

## What is stored in etcd

### Keys

A key is the backend prefix, then the resource prefix, then the namespace if there is one, then the name:

```text
/registry/pods/shop/web-7c9d8-x2k4p
/registry/namespaces/shop
/registry/services/specs/shop/web
/registry/services/endpoints/shop/web
/registry/minions/node-1
```

- **`/registry`** is the default of `--etcd-prefix` (`DefaultEtcdPathPrefix` in `pkg/kubeapiserver/options/options.go`).
- **The resource prefix** is normally the lower-case plural resource name. `SpecialDefaultResourcePrefixes` keeps some historical names: Nodes are under `minions`, Services under `services/specs`, Endpoints under `services/endpoints`, ReplicationControllers under `controllers`, Ingresses under `ingress`.
- **Namespace and name** come from `NamespaceKeyFunc` or `NoNamespaceKeyFunc` in the registry. They reject names that are not valid path segments. `storage.PrepareKey` additionally rejects `.` and `..` segments.

The API version is not in the key. Reading `apps/v1` or an older version of a Deployment reads the same key. The version is inside the value.

A list is a range read over a prefix. `PrepareKey` appends `/` for recursive requests, so that listing namespace `shop` does not also return keys of `shop-test`. Because etcd sorts keys as bytes, lists come back ordered by namespace and then name.

The two layers use different key forms. The cache works with resource-relative keys (`/pods/shop/web-...`), and only the etcd3 store adds `/registry`. This is why a continue token made by one layer can be read by the other.

### Values

A write passes these stages in `store.Create` and `store.updateOnce`:

1. `PrepareObjectForStorage` clears `metadata.resourceVersion` and `selfLink`. The version is never stored in the value. It *is* the etcd modification revision of the key, and `UpdateObject` puts it back on read (`api_object_versioner.go`).
2. `runtime.Encode` converts the object to its **storage version** and serializes it. Built-in types use Protocol Buffers (protobuf, a compact binary format) in kube-apiserver by default (`--storage-media-type`). Custom resources use JSON. Codecs are covered in [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]].
3. `TransformToStorage` applies the value transformer.

A **value transformer** (`value/transformer.go`) is a pair of functions over bytes, called on every value written or read. It is the only hook for encryption at rest. Three details matter here:

- The etcd key is passed as authenticated data (`authenticatedDataString`). Providers that use it reject a ciphertext that was copied to another key.
- `TransformFromStorage` returns a `stale` flag. It is true when the value was not written the way the current configuration would write it, for example with an older encryption key. The flag forces a rewrite, as shown below.
- Compression of stored values (alpha in v1.38, `--storage-compression-config`) wraps the encryption transformer, so a value is compressed first and then encrypted (`storagebackend/factory/etcd3.go`).

The providers and key rotation are in [[08 - Secrets Management and Encryption at Rest]]. Transformation happens below the cache, so the watch cache holds decrypted objects.

### Objects that expire

`Create` accepts a time to live. In kube-apiserver this is used for Events (`--event-ttl`, default 1 hour). etcd implements expiry with leases, and granting a lease is expensive, so `leaseManager` reuses one for many keys. It adds 5% to the requested time, at most 60 seconds, and attaches at most 1,000 objects per lease (`etcd3/lease_manager.go`). An Event may therefore live slightly longer than its limit.

## Writing: the transactions

### Create

`store.Create` first refuses an object that carries a `resourceVersion` (`resourceVersion should not be set on objects to be created`). It then calls `OptimisticPut` with expected revision 0. The etcd client library turns that into one transaction:

```text
IF   mod_revision(key) == 0
THEN put key = value [lease]
```

A key that does not exist has modification revision 0. If the comparison fails, the key exists and the API returns 409 `AlreadyExists`. The response carries the revision of the transaction, which becomes the object's first `resourceVersion`.

### GuaranteedUpdate

Every update, patch and status write goes through `GuaranteedUpdate`. The caller passes a function, `tryUpdate`, that computes the new object from the current one. The loop is shared code in `txn.go`:

1. Start from an initial state.
2. Check preconditions (UID and `resourceVersion`).
3. Call `tryUpdate`. In the registry this is where the user's change is applied and where admission and validation run.
4. Try to write once, on condition that the key is still at the state's revision.
5. If another writer was faster, load the newer state and go back to step 2.

```text
IF   mod_revision(key) == origState.Rev
THEN put key = newValue
```

Nobody holds a lock while admission webhooks run. The price is that `tryUpdate` can run several times, so it must be free of side effects that cannot be repeated.

**Where the first state comes from.** Reading from etcd before each write would double the round trips. The cached object is used instead, and it may be stale. This is safe because the transaction compares revisions: a stale start can only cause a retry, never a lost update. There is one trap. An update computed from stale data may fail with an error that the fresh object would not cause. So `refreshOnError` treats an error from a non-current state as provisional. It reads the current state and returns the original error only if the revision has not moved.

**Where the retry state comes from** depends on the feature gate `ConsistentGetFromCache` (beta in v1.38, on by default, KEP-6404):

| | Gate active | Otherwise |
|---|---|---|
| Function | `updateUsingCache` with `txnDelegator` | `updateUsingStore` with `storeTxnDelegator` |
| Failed transaction | Returns only the revision | Has an `ELSE get(key)` branch that returns the newer value |
| Retry state | Waits until the cache reaches that revision and takes the decoded object from memory | Decodes the bytes from etcd |

The reason is memory. The KEP describes conflict retries that fetched and decoded large objects again under load, which made an overloaded server slower still. Waiting for the cache also paces the retries to the speed at which the cache can follow.

**Writes that change nothing.** If the new bytes equal the old ones, `updateOnce` writes nothing and the `resourceVersion` stays the same. This protects etcd and all watchers from controllers that repeat identical updates. If the old bytes came from a cached object rather than from etcd, the function first reads the key from etcd to be sure. If the transformer marked the value as stale, the write happens although the object is equal. Storage migration relies on both rules.

### Delete

`Delete` uses the same pattern (`ConditionalDelete`): check preconditions, run the deletion validation, then:

```text
IF   mod_revision(key) == origState.Rev
THEN delete key
```

The returned object, and the object in the `DELETED` watch event, carry the revision of the deletion, not of the last modification. Without this, a client could not resume a watch after the deletion. Finalizers and grace periods are handled above this layer.

`AllowUnsafeMalformedObjectDeletion` (beta, on by default since 1.37) adds a special delete for objects that can no longer be decrypted or decoded. It refuses if the object is in fact readable.

## resourceVersion semantics

`ParseResourceVersion` accepts an empty string or `"0"` (both give 0) or an unsigned decimal number. What the number means depends on the verb. `ValidateListOptions` in `interfaces.go`, `ShouldDelegateList` in `cacher/delegator/interface.go` and `listRecursiveConsistency` in `cacher/watch_cache.go` implement the documented table.

### Get and list

| Request | Documented meaning | Path in v1.38.0 for a cached resource |
|---|---|---|
| get, unset | Most Recent | Cache after a freshness check (`ConsistentGetFromCache`), else etcd |
| get, `"0"` | Any | Cache, no waiting |
| get, `N` | Not older than | Cache, waits up to 3 s for N |
| list, unset | Most Recent | Cache after a freshness check |
| list, `"0"` | Any | Cache, no waiting |
| list, `N`, no `limit`, no match | Not older than | Cache, waits for N |
| list, `N`, `limit`, no match | Exact | Snapshot at N, else etcd |
| list, `N`, `NotOlderThan` | Not older than | Cache, waits for N |
| list, `N`, `Exact` | Exact | Snapshot at N, else etcd |
| list, `continue` | Continuation | Snapshot at the token's revision, else etcd |

Points that surprise people:

- **The same `N` means two things.** Without `resourceVersionMatch`, adding `limit` turns "at least N" into "exactly N". Always set `resourceVersionMatch` (Documented).
- **`limit` is ignored with `resourceVersion="0"`** when the cache answers (`computeListLimit`). The client receives the whole collection in one response.
- **A future version is not an error at once.** The cache waits up to 3 seconds (`blockTimeout`) and then answers 504 with `Too large resource version: N, current: M`. etcd answers the same without waiting.
- **"Any" can go back in time.** Two API servers have two caches. A client that moves to a lagging one can see an older state than before.
- **The version of a list is not the version of its items.** It says which state the list shows.

### Watch

| Request | Documented meaning | What the server does |
|---|---|---|
| unset | Get State and Start at Most Recent | Sends the state as `ADDED` events at a revision that is at least as new as etcd at the start of the request, then changes |
| `"0"` | Get State and Start at Any | The same from whatever the cache holds now |
| `N` | Start at Exact | Only events after N, or 410 |
| `sendInitialEvents=true` | Streaming list | State, then a marked bookmark, then changes |

The first two are special cases of the last. `SetListOptionsDefaults` in `staging/src/k8s.io/apimachinery/pkg/apis/meta/internalversion/defaults.go` sets `sendInitialEvents=true` and `resourceVersionMatch=NotOlderThan` on every watch with an unset or `"0"` version. The marked bookmark is sent only if the client also set `allowWatchBookmarks=true`.

`resourceVersionMatch` is otherwise forbidden on a watch, and `sendInitialEvents` requires `NotOlderThan`. If N lies in the future, the watch simply stays silent until events newer than N arrive.

## Inside the watch cache

### How it is filled

The `Cacher` runs a client-go `Reflector`, the component that informers use ([[01 - Controllers, Informers and the Reconciliation Loop]]). Its source is the etcd3 store and its sink is the `watchCache`. Every API server runs one list and one watch per resource against etcd, however many clients it has. That fan-out is why the cache exists.

- **Initial load.** The reflector requests a streaming list from the etcd3 `watcher`. `watchChan.sync` reads all keys, through etcd's `RangeStream` call if available (gate `EtcdRangeStream`, beta, on since 1.37, needs etcd 3.7 or later), else in pages of 10,000. If etcd answers "unimplemented", the server uses pages and tries again after 10 minutes.
- **Following.** The etcd watch starts at the revision after the list. `watchChan` has a goroutine that receives events and others that transform and decode them. With `ConcurrentWatchObjectDecode` (beta, on since 1.37) up to 10 are decoded in parallel, and the results are delivered in their original order. This stops a slow CRD conversion webhook from starving the cache.
- **No previous values.** With `WatchFromStorageWithoutPrevKV` (beta, on since 1.38) the cache does not ask etcd for the previous value of each key. A delete event then carries only identity and revision, and the cache supplies the old object from its own state.

### What happens to one event

`watchCache.processEvent` does the following under its lock:

1. Computes the key, labels and selectable fields once, and stores them with the object in a `store.Element`. Lists and watches filter on these without touching the object again.
2. Updates the B-tree and the indexes, and receives the previous element.
3. Clones the tree, publishes the clone as the latest snapshot and adds it to the snapshot collection.
4. Appends a `watchCacheEvent` with the new and the previous object to the history.
5. Advances the cache's `resourceVersion` and wakes readers that were waiting for it.

Then, outside the lock, it hands the event to the dispatcher through a channel of 100 entries.

The previous object is needed because selectors apply to changes. If a Pod's label stops matching a watcher's selector, that watcher must get `DELETED` although the Pod still exists. If it starts to match, the watcher gets `ADDED`. `convertToWatchEvent` in `cacher/cache_watcher.go` compares both versions.

### Four data structures

| Structure | Code | Content | Used for |
|---|---|---|---|
| B-tree | `cacher/store/btree.go`, degree 16 | Pointers to all current elements, sorted by key | Gets, lists, prefix and page scans |
| Indexes | `cacher/store/indexer.go` | Map from index value to elements | Lists with a matching field selector |
| Snapshots | `cacher/store/snapshotter.go` | One tree clone per event, keyed by revision | Exact lists and continuations |
| History | `cacher/watch_cache_history.go` | Cyclic buffer of events | Starting and resuming watches |

**B-tree and snapshots.** Cloning a tree copies nothing at first. Both trees share all nodes, and a later write copies only the nodes on the path from the root to the changed leaf. Readers take a pointer to the newest immutable clone and need no lock while they iterate. The former gate `BtreeWatchCache` is gone, because the tree is now the only implementation. `ListFromCacheSnapshot` (beta, on since 1.34, KEP-4988) controls whether *old* clones are kept.

**Indexes** exist for only two built-in resources: Pods by `spec.nodeName`, and ResourceSlices. This lets each kubelet list its own Pods without a scan. A list with any other selector walks all elements under the prefix, even if it returns three. An index is also used only for "latest" reads, not for exact ones.

**The history** starts at 100 entries and adjusts itself (`resizeCacheLocked`):

- Full, and the oldest event is younger than 75 seconds: double the capacity.
- Full, and the newest quarter of the events alone reaches back more than 75 seconds: halve it.
- Upper limit: 102,400 entries, or `--watch-cache-max-events` if set (minimum 100).

The window of 75 seconds is the bookmark interval of one minute plus 15 seconds. A client that received a bookmark a minute ago can therefore still resume. It is a target, not a promise in both directions. A quiet resource can keep hours of history in 100 entries. A resource with more than 102,400 / 75 = 1,365 events per second keeps less than 75 seconds.

### Consistency check

A wrong cache would now mislead every client, so the server checks itself. With `DetectCacheInconsistency` (beta, on since 1.34) each cache compares itself with etcd every 5 to 7.5 minutes. It hashes namespace, name and `resourceVersion` of every object in both places at the same revision (`cacher/consistency/checker.go`). On a mismatch it increments `apiserver_storage_consistency_checks_total{status="failure"}` and drops all snapshots. Exact lists and continuations then go to etcd until a later check succeeds. Other reads still use the cache.

## Consistent reads from the cache

A cache for Pods sees only Pod events. Suppose its newest event has revision 119,950 and etcd is at 120,000. The 50 writes between may all concern other resources, or the cache may be behind. It cannot tell from its own stream.

etcd closes the gap with **progress notifications**. A watch client can ask "how far has this watch got?" The answer carries a revision and guarantees that all events up to it have been delivered. The algorithm (KEP-2340) is:

1. `GetCurrentResourceVersion` reads one key that does not exist, such as `/registry/pods`, with a linearizable read. It returns no data but gives the current revision R of etcd.
2. If the cache is already at R or later, answer from it.
3. Otherwise register a waiter for R (`cacher/watch_cache_freshness.go`). While anyone waits, `ConditionalProgressRequester` asks etcd for progress every 100 ms. One request is not enough, because etcd may be in the middle of a batch.
4. A notification or a real event moves the cache to R. The waiter wakes, and the latest snapshot is returned.
5. After 3 seconds the wait ends, and the request is sent to etcd instead.

The cost at etcd falls from "read, send and decode all Pods" to "read one missing key". The result is as strong as a read from etcd, since it contains every write that had completed when the request began.

**Conditions and fallbacks**

- etcd must be 3.4.31 or later, or 3.5.13 or later. Earlier versions could send a progress notification *before* an event of the same revision, which would silently lose data. The server checks the version of each endpoint (`feature/feature_support_checker.go`). Until a check has succeeded, support counts as absent and consistent lists go to etcd.
- For lists the mechanism is stable since 1.34, and its gate `ConsistentListFromCache` no longer exists in the code.
- For gets, and for update and delete retries, it is `ConsistentGetFromCache`, beta and on in v1.38. It is not used for a resource with a storage value transformer, such as encryption at rest (Documented).
- `ConsistentListFromCacheSkipTimeoutFallback` (alpha, off) returns 429 after a timeout instead of falling back. The idea is that many expensive fallbacks at once can hurt etcd more than a short refusal.

Cost control for these requests is in [[04 - API Priority and Fairness]].

## Listing from the cache, snapshots and etcd

`CacheDelegator.GetList` picks the source:

```mermaid
flowchart TD
    A["GetList"] --> B{"exact revision or continue token?"}
    B -->|"no"| C{"cache ready?"}
    C -->|"yes"| D["latest snapshot, after waiting if needed"]
    C -->|"no: limit set, no selector"| E["etcd"]
    C -->|"no: any other list"| F["429 with Retry-After"]
    B -->|"yes"| G{"snapshot for that revision?"}
    G -->|"yes"| H["snapshot"]
    G -->|"no"| E
    E --> I{"revision compacted?"}
    I -->|"yes"| J["410 Expired"]
    I -->|"no"| K["read at that revision"]
```

**Finding a snapshot.** The snapshotter takes the newest clone with a revision not above N. That clone *is* the state at N, because no event of this resource lies between. The response still reports N.

**Dropping snapshots.** Two processes set a lower bound:

- When the history is full, snapshots older than its oldest event are dropped. This bounds memory.
- When etcd is compacted, the cache follows. The etcd3 compactor watches the key `compact_rev_key`, and each cache polls the result every 15 seconds (`cacher/compactor.go`). Without this, a quiet resource would serve revisions that etcd no longer has, and results would depend on whether the cache is enabled.

**When etcd answers.** `store.GetList` reads pages with the requested `limit`. If a selector drops items, the page is not full, so the store reads more and doubles the page size each time, up to 10,000 (`pagedChunks`). A selective list with `limit=5` can therefore read the whole collection. Except for pages with a selector, lists use `RangeStream` where available, which avoids holding the whole response in memory at once.

### Continue tokens

A token is base64url-encoded JSON (`continue.go`):

```json
{"v": "meta.k8s.io/v1", "rv": 902400, "start": "shop/web-7c9d8-x2k4p\u0000"}
```

`start` is the last returned key plus a zero byte, which is the smallest possible key after it. `rv` pins all pages to one revision, so the pages together form one consistent list. A client must treat the token as opaque. `remainingItemCount` is omitted when a selector is used, because the server does not know how many of the remaining keys match.

If the revision has been compacted, the etcd3 store builds a **new token with `rv: -1`** and returns it inside the 410 error (`handleCompactedErrorForPaging`). It means "continue after the same key, at the current revision". The client chooses: start again for a consistent list, or go on and accept a mixture. client-go's pager starts again with one full list.

## Watching from the cache

### Starting

`Cacher.Watch` does the following:

1. If the cache is not ready, return 429 with a `Retry-After` that grows with the downtime from 1 to 30 seconds.
2. Choose the watcher's **scope**: a namespace and name, or an index value such as `spec.nodeName=node-1`. The dispatcher later looks up only the scopes that match an event, so 5,000 kubelet watches do not cost 5,000 comparisons per Pod event.
3. Create a `cacheWatcher` with an input and a result channel of 10 to 1,000 entries, sized for about one second of events. Watchers selected by index value get 10.
4. Compute the first events. `getAllEventsSinceLocked` returns either the current state (from a snapshot) or the part of the history after N. If N is too old, the result is an error.
5. Register the watcher. Live events now follow the initial ones without a gap, because both steps happen under the cache's lock.

With `WatchCacheStallResume` on, steps 4 and 5 run in a background pass that runs every 100 ms or when woken. Opening a watch can take up to about that long (derived from `startBackgroundResync` in `cacher/cacher.go`).

**A watch never falls back to etcd.** `CacheDelegator.Watch` always calls the cacher. The usable history of a watch is therefore the window of the cache, not the five minutes that etcd keeps.

The test for "too old" is `checkResourceVersionLocked`: N must be at least the revision of the oldest available event minus one. If nothing has been dropped since the last full load, the lower limit is the revision of that load.

### Dispatching

One goroutine per cache takes events in order and offers each to the matching watchers without blocking. The event object is wrapped in a `cachingObject`, so each encoding (for example `v1` as JSON) is computed once and shared by all watchers of that event. Events replayed from history at the *start* of a watch are not shared in this way. This makes a mass reconnect expensive.

### When a client is too slow

The channels fill, and the next event does not fit. What happens now is new in v1.38. `WatchCacheStallResume` (KEP-6268) is beta and on by default.

```mermaid
stateDiagram-v2
    [*] --> Synced: registered
    Synced --> Stalled: input channel full
    Stalled --> Stalled: replays history as space appears
    Stalled --> Synced: caught up with the cache
    Stalled --> Expired: next event left the history
    Expired --> [*]: ERROR event with code 410
    Synced --> [*]: client closes, timeout or cache reload
    Stalled --> [*]: client closes, timeout or cache reload
```

- **Gate on.** The dispatcher moves the watcher to `unsyncedWatchers`, notes its position and continues. `resyncWatchers` later feeds it from the history, at most 1,000 events per pass, sharing one serialization among watchers at the same position. The connection stays open. Only if the needed events have left the history does the watcher get a 410.
- **Gate off.** The dispatcher waits for slow watchers from a shared budget of at most 100 ms, refilled by 50 ms per second, and then closes those that are still blocked. During the wait *all* watchers of the resource are delayed. The closed client reconnects with a larger gap and often fails again.

A client that reads nothing at all is not expired, since expiry is checked only once its input channel has space. It ends with the request timeout. Without `timeoutSeconds` the server picks a time between one and two times `--min-request-timeout` (default 1,800 s). client-go asks for 5 to 10 minutes.

### Bookmarks

A bookmark carries only a `resourceVersion` and says "you have seen everything up to here". It helps a watcher with a narrow selector: without it, the last version it knows may be hours old, and a reconnect would fail with 410 although it missed nothing.

There are two kinds, and they are not connected:

| | From etcd to the cache | From the cache to clients |
|---|---|---|
| Trigger | Interval set by etcd's `--watch-progress-notify-interval` (10 minutes by default, 5 s in kubeadm), and on request during consistent reads | About once a minute per watcher, and about 2 s before the watch times out |
| Purpose | Moves the cache's own version forward when the resource is quiet | Moves the client's position forward |
| Condition | Always requested | `allowWatchBookmarks=true` |

The first kind is not forwarded, because it can be very frequent. A stalled watcher gets no bookmark until it has caught up, since the bookmark would claim events it has not received. A client must not rely on any bookmark arriving (Documented).

### Streaming lists

With `sendInitialEvents=true` the watch replaces the list. The cache waits until it is fresh enough, sends each object as `ADDED`, and then sends a bookmark with the annotation `k8s.io/initial-events-end: "true"`. After that the watch continues as usual.

The reason is memory (KEP-3157). A list response had to be built as a whole. The KEP measured about five times the size of the data as temporary memory per request. A stream holds only a few objects at a time.

The server gate `WatchList` and the client gate `WatchListClient` are stable and locked on in v1.38. `WatchListCompression` (beta, on since 1.37) compresses such responses with gzip. An informer that gets an error falls back to a normal list. The request also needs the etcd versions named above.

### Sharded list and watch

`ShardedListAndWatch` (beta, on since 1.38, KEP-5866) lets a client ask for part of a collection:

```text
GET /api/v1/pods?watch=1&shardSelector=shardRange(object.metadata.uid, '0x0000000000000000', '0x8000000000000000')
```

The server hashes the UID or the namespace with 64-bit FNV-1a and delivers only objects in the range. The filter runs per watcher and per list item (`SelectionPredicate.MatchesSharding`). It saves network traffic and client work. The server still scans the whole collection for a list and evaluates each event for each shard. A list response confirms the filter in `metadata.shardInfo`. If that field is absent, the server ignored the selector, and the client must filter for itself.

### 410 Gone and what a client must do

| Situation | What the client sees |
|---|---|
| List or continue at a compacted revision | HTTP status 410, reason `Expired` |
| Watch from a version older than the history | HTTP 200, then one event of type `ERROR` whose object is a `Status` with code 410 |
| Stalled watch whose events left the history | The same `ERROR` event on the running connection |
| Initial replay overtaken by new events | The connection closes without an error. The next attempt gets the 410. |

`Cacher.Watch` turns all errors after the readiness check into an `ERROR` event, to match an uncached watch. A client that looks only at the HTTP status misses the expiry.

After a 410, a client must discard its assumption that it has seen every change. It gets the current state again, replaces its store, and treats objects that are now missing as deleted. client-go's reflector does this. It starts a new streaming list that is not older than its last version, and only if that fails does it ask for the most recent state. Retrying the same old version never succeeds.

### When all watchers are cut off

`terminateAllWatchers` ends every watch of one resource on one API server. It runs in two cases:

- **The cache reloads.** The reflector's etcd watch ended with an error it could not resume from. Errors such as "no leader" are retried for 30 seconds from the last revision without a reload. An etcd compaction past the cache's position forces a reload.
- **The cache stops.** The API server shuts down, or a CRD's `spec` or accepted names changed. In the second case the handler destroys the old storage and builds a new one on demand.

The connections close without a 410. After a reload to revision L the history is empty, so a client that returns with an older version gets a 410 and has to fetch the full state. If thousands of clients do so together, the server is busy. This is why the cache tries hard not to reload.

### While the cache is not ready

| Request | Behaviour (KEP-4568, stable since 1.34, gate gone) |
|---|---|
| Watch | 429 with `Retry-After` |
| List with `limit` and without selector | Goes to etcd |
| Any other list | 429 with `Retry-After` |
| Get | Goes to etcd |

Without a limit, or with a selector, a fallback would make etcd read everything for each request. Refusing is safer than overload. At start-up, the hook `storage-readiness` holds back `/readyz` until the caches are loaded (`WatchCacheInitializationPostStartHook`, stable and locked on since 1.37).

## Compaction by the API server

etcd keeps old versions of every key until told to drop them. kube-apiserver does the telling, every `--etcd-compaction-interval` (default 5 minutes). The algorithm in `etcd3/compact.go` needs no leader:

1. Each server remembers the version counter of the key `compact_rev_key` and the etcd revision that it saw at its last tick.
2. At each tick it runs: IF the counter is still what I remember, THEN write my remembered revision to the key.
3. The server that succeeds calls `Compact` with that revision, which is one interval old. The others fail the comparison, remember the new counter, and try again next time.

So a revision stays readable for **5 to 10 minutes**: it is created between two ticks, is recorded at the second tick, and is removed one interval later. If the active server dies, another takes over, and the gap between two compactions grows to between 5 and 10 minutes.

If the interval is 0, the API server does not compact, and the caches learn nothing about compactions done by others. Then etcd must compact by itself, or its database grows until it reaches its size quota.

## Storage versions and migration

A resource can be served in several versions but is written in one. This **storage version** is chosen per resource when the storage is created (`staging/src/k8s.io/apiserver/pkg/server/storage/resource_encoding_config.go`). It is normally the most preferred non-alpha version that was already introduced in the release named by the minimum compatibility version. A few resources have an explicit override. A control plane that is rolled back by one release can then still read everything. For a custom resource it is the version with `storage: true`.

Changing the storage version rewrites nothing. An old object keeps its old encoding until its next write, and every read converts it. This matters in three cases: a version is to be removed, an encryption key is to be retired, or compression was switched on.

**StorageVersionMigration** (`storagemigration.k8s.io/v1`, gate `StorageVersionMigrator`, stable and on since 1.37) rewrites all objects of one resource:

```yaml
apiVersion: storagemigration.k8s.io/v1
kind: StorageVersionMigration
metadata:
  name: selfierequests-to-v2
spec:
  resource:
    group: example.com
    resource: selfierequests
```

Three control loops in kube-controller-manager process it (`pkg/controller/storageversionmigrator`):

1. `MigrationRunnerController` lets one migration per resource run at a time, oldest first, and sets the condition `Running`. For a custom resource it also sets the condition `StorageMigrating` on the CRD.
2. `ResourceVersionController` lists the resource in a namespace that does not exist, takes the list's `resourceVersion` and stores it in `status.resourceVersion`. Everything written later already has the new form.
3. `SVMController` takes the objects from the garbage collector's cache once that cache has reached this version. It sends each object with an equal or older version a merge patch that contains only `apiVersion`, `kind` and `metadata.resourceVersion`.

The patch changes nothing, and yet it causes a write. `updateOnce` compares the *encoded bytes* with the bytes in etcd. A different storage version gives different bytes. A different encryption key gives the `stale` flag. An object that is already in the new form is skipped by the same rule.

A 409 or 404 counts as success, since someone else has rewritten or deleted the object. Temporary errors are retried. Any other error, for example a rejection by an admission webhook, ends the migration with the condition `Failed`. After success, the runner reduces the CRD's `status.storedVersions` to the storage version, but only if the CRD's `generation` did not change meanwhile. Only then may the old version be removed from the CRD.

A finished object is not run again. Create a new one for the next migration. The controller needs the garbage collector, which is on by default. When to migrate during an upgrade is covered in [[06 - Upgrades, Version Skew and API Deprecations]], and CRD versions in [[01 - Custom Resources and CRDs]].

Two related gates: `StorageVersionHash` (beta, on since 1.15) publishes a hash of the storage version in discovery. `StorageVersionAPI` (alpha since 1.20, off) records what each API server in a cluster encodes and can decode.

## Feature gates in one place

Checked in `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` and `staging/src/k8s.io/client-go/features/known_features.go` at v1.38.0.

| Gate | Stage in v1.38 | Default | Effect |
|---|---|---|---|
| `WatchList`, `WatchListClient` (client-go) | Stable, locked, 1.38 | on | Streaming lists |
| `WatchListCompression` | Beta since 1.37 | on | gzip for streaming lists |
| `WatchListClientConcurrentDecoding` (client-go) | Beta since 1.38 | on | Parallel decoding in clients |
| `ConsistentGetFromCache` | Beta since 1.38 | on | Consistent gets and conflict retries from cache |
| `ConsistentListFromCacheSkipTimeoutFallback` | Alpha since 1.37 | off | 429 instead of fallback after a freshness timeout |
| `ListFromCacheSnapshot` | Beta since 1.34 | on | Exact lists and pages from snapshots |
| `DetectCacheInconsistency` | Beta since 1.34 | on | Periodic comparison with etcd |
| `WatchCacheStallResume` | Beta since 1.38 | on | Slow watchers pause and resume |
| `ShardedListAndWatch` | Beta since 1.38 | on | `shardSelector` |
| `WatchFromStorageWithoutPrevKV` | Beta since 1.38 | on | Cheaper etcd watch for the cache |
| `EtcdRangeStream` | Beta since 1.37 | on | Streamed range reads |
| `ConcurrentWatchObjectDecode` | Beta | on since 1.37 | Parallel decoding of etcd events |
| `SizeBasedListCostEstimate` | Beta since 1.34 | on | Tracks object sizes for request cost |
| `WatchCacheInitializationPostStartHook` | Stable, locked, 1.37 | on | Readiness waits for caches |
| `AllowUnsafeMalformedObjectDeletion` | Beta | on since 1.37 | Delete unreadable objects |
| `StorageVersionMigrator` | Stable since 1.37 | on | Migration API and controller |
| `SeparateCacheWatchRPC` | Deprecated, locked | off | Former separate etcd stream for the cache |
| `StorageNamespaceIndex` | Deprecated since 1.33 | on | Declared, but no code reads it |

These names appear in the documentation but no longer in the server's gate list: `ConsistentListFromCache`, `BtreeWatchCache`, `ResilientWatchCacheInitialization`, `WatchBookmark`, `APIListChunking`, `EfficientWatchResumption`, `WatchFromStorageWithoutResourceVersion`. Their behaviour is fixed. Setting one of them stops the API server at start-up.

## Worked examples

> [!info] How these were built
> All five examples are illustrative. The numbers are invented, and the steps are derived from the v1.38.0 source with default settings and etcd 3.7. Nothing was run on a cluster.

### Example 1: a consistent list answered from the cache

A client sends `GET /api/v1/namespaces/shop/pods` without parameters. etcd is at revision 120,000. The Pod cache is at 119,950, and no Pod has changed since.

| Step | Code | What happens |
|---|---|---|
| 1 | `Store.ListPredicate` (registry) | Builds options with an empty version and `Recursive: true`, for key `/pods/shop` |
| 2 | `CacheDelegator.GetList`, `ShouldDelegateList` | No match, no token, empty version: a consistent read. `ConsistentReadSupported()` is true, so it is not delegated. |
| 3 | `Cacher.GetList` | The key becomes `/pods/shop/`. The cache is ready. |
| 4 | `waitAndGetConsistentSnapshot` | Calls `GetCurrentResourceVersion`, a linearizable read of the missing key `/registry/pods`. Result: 120,000. |
| 5 | `freshnessWaiter.waitUntilFreshLockedWithLocker` | 119,950 is less than 120,000, so the request registers a waiter and releases the lock. |
| 6 | `ConditionalProgressRequester.Run` | Asks etcd for progress, now and every 100 ms. |
| 7 | `watchChan.startWatching`, reflector, `watchCache.UpdateResourceVersion` | The notification with revision 120,000 arrives as a bookmark. The cache moves to 120,000, and `broadcast` wakes the waiter. |
| 8 | `getLatestSnapshot`, `RangePrefix` | Reads the immutable tree without a lock, from `/pods/shop/` on. |
| 9 | `Cacher.GetList` | Copies the items and sets the list's `resourceVersion` to 120,000. |

etcd did one tiny read and sent one notification. Had step 7 not happened within 3 seconds, step 5 would have returned `Too large resource version`, and `CacheDelegator` would have repeated the list on etcd. The metric `apiserver_watch_cache_consistent_read_total` would then have counted `fallback="true"`.

### Example 2: resuming a watch, in time and too late

The history of the Pod cache is full. Its oldest event has revision 8,124, and the newest has 9,300.

**Client A** asks for `watch=1&resourceVersion=8900`.

1. `Cacher.Watch` parses 8900 and creates a `cacheWatcher`.
2. The next resync pass calls `initWatcherIntervalLocked`, which leads to `getAllEventsSinceLocked` and `GetIntervalLocked`.
3. `checkResourceVersionLocked`: 8,900 is not less than 8,124 - 1. Accepted.
4. `firstIndexAfterLocked` finds the first event above 8,900 by binary search.
5. `registerWatcherLocked` adds the watcher to the dispatch maps with position 9,300.
6. `processInitialEvents` sends the events in 8,901 to 9,300 that match the selector, copying 100 at a time from the buffer. Then live events follow.

**Client B** asks for `resourceVersion=8122`.

1. The steps are the same up to the check. 8,122 is less than 8,123, so an event at 8,123 could have been lost.
2. The check returns `too old resource version: 8122 (8123)`. The number in brackets is the oldest version that would have worked.
3. The response has HTTP status 200 and contains one event:

```json
{"type": "ERROR", "object": {"kind": "Status", "apiVersion": "v1", "metadata": {}, "status": "Failure", "message": "too old resource version: 8122 (8123)", "reason": "Expired", "code": 410}}
```

A reflector then calls `watchList` with `sendInitialEvents=true`, `resourceVersionMatch=NotOlderThan` and `resourceVersion=8122`. This succeeds, because the request now means "the current state, at least as new as 8122".

### Example 3: a paginated list across a compaction

A namespace has 1,900 Pods, and a script reads them with `limit=500`, pausing between pages. Assume one API server, 20 Pod writes per second and no other writes in the cluster.

The size of the history: at 800 entries the buffer covers 40 s, which is less than 75 s, so it doubles. At 1,600 entries it covers 80 s, so it stays there. Snapshots older than 80 seconds are dropped.

The API server's compaction ticks are at 10:00, 10:05 and 10:10, with etcd at 900,000, 906,000 and 912,000.

| Time | Request | Path | Result |
|---|---|---|---|
| 10:02 | Page 1 | Consistent read, latest snapshot | Pods 1-500, `resourceVersion` 902,400, `remainingItemCount` 1,400 |
| 10:03 | Page 2, `rv` 902,400 | `ShouldDelegateContinue`: snapshot is 60 s old and available | Pods 501-1,000 from the cache |
| 10:05 | | Compaction to 900,000 (recorded at 10:00) | 902,400 is still readable in etcd |
| 10:06 | Page 3 | Snapshot is gone, so delegated to `store.GetList` at revision 902,400 | Pods 1,001-1,500 from etcd |
| 10:10 | | Compaction to 906,000 (recorded at 10:05) | 902,400 is lost |
| 10:11 | Page 4 | No snapshot. etcd returns `ErrCompacted`, `handleCompactedErrorForPaging` builds a new token. | 410 `Expired`, with a new token in `metadata.continue` |
| 10:11 | Page 4 with the new token (`rv` -1) | Consistent read from the same start key | The remaining Pods as they are *now*, with a new `resourceVersion` |

The token was usable for 8 minutes. The last page may contain Pods that did not exist at 10:02. A Pod created since then whose name sorts into pages 1 to 3 is missing. For a backup or a comparison, start again. For a rough report, go on.

### Example 4: a slow client

A watcher of all ConfigMaps is on a slow link. A batch job changes 3,000 ConfigMaps in 10 seconds. The history doubles as needed, to 3,200 entries if it started at 100, so all 3,000 events stay available. The watcher was opened while the history was small, so its input and result channels hold 10 events each.

1. Once both channels and the network buffers behind them are full, `nonblockingAdd` fails. The watcher becomes stalled, `apiserver_watch_cache_watcher_stalls_total` rises, and all other watchers continue at full speed.
2. Whenever the client has emptied the input channel, a pass refills it from the history.
3. After the burst, the client drains the rest and is moved back to the live set. It received every event once and in order, on one connection.

Before v1.38, the server would have closed this connection within about 100 ms of blocking. The client would have reconnected and replayed its backlog without shared encodings.

### Example 5: memory for a large resource

**Inputs.** 150,000 Pods, the documented maximum for a cluster. 200 Pod writes per second.

**Assumptions, to be replaced by your own measurements:**

- One Pod takes 10 KB in etcd, the size used in KEP-6404's benchmark.
- A decoded Pod takes three times its stored size, so 30 KB. This factor is a guess, not a measurement, and it depends on the shape of the object.
- Labels and selectable fields kept per element take 1 KB.

**History capacity.** It doubles from 100 while it covers less than 75 s. The need is 75 × 200 = 15,000 events. At 12,800 it covers 64 s and doubles to 25,600, which covers 128 s.

| Part | Calculation | Size |
|---|---|---|
| Current objects | 150,000 × 30 KB | 4,500 MB |
| Older versions held by the history (upper bound) | 25,600 × 30 KB | 768 MB |
| Labels and fields | (150,000 + 25,600) × 1 KB | 176 MB |
| Event records | 25,600 × (320 + 8) bytes | 8 MB |
| Snapshots | 25,600 × 2 KB | 51 MB |
| **Total per API server** | | **about 5.5 GB** |

How the small numbers were derived:

- `watchCacheEvent` has 296 bytes of fields on a 64-bit machine, which Go rounds to its 320-byte size class. The buffer slot is an 8-byte pointer.
- A B-tree of degree 16 has up to 31 items per node. With about 24 on average, 150,000 items need four levels. One write copies four nodes: three inner ones of about 570 bytes and a leaf of about 320 bytes. That is about 2 KB per snapshot. KEP-4988 measured 300 MB of B-tree memory in a 5,000-node test, 1.3% of the total.
- Snapshots add no object copies, because the history already references the same objects.

**What follows:**

- Object size and count dominate. Halving the size of the Pods saves more than any setting.
- Each API server has its own copy. Three servers need three times this amount in total.
- During a reload the new objects are collected in a temporary store before the old ones are released. For a time, the 4.5 GB exist twice.
- At more than 1,365 writes per second the history reaches its limit of 102,400 events. In this example that is up to 3 GB of older versions. `--watch-cache-max-events` lowers the bound at the price of more 410 errors.
- Request handling, garbage collection overhead and other resources come on top.

To calibrate, compare `apiserver_resource_size_estimate_bytes` (stored bytes per resource) with a heap profile of the process.

## Good practice

- **Use an informer, not your own watch loop.** Rule of thumb: resuming, 410, bookmarks and streaming lists are easy to get subtly wrong. Test by disconnecting your client for longer than the history window.
- **Handle 410 both as an HTTP status and as an `ERROR` event.** Derived from the code paths above. The documentation requires clients to handle 410 and to list again.
- **Respect `Retry-After` on 429.** Documented. During a cache reload it is the server's only protection against a stampede.
- **Set `allowWatchBookmarks=true`** on every watch, above all with a narrow selector. Rule of thumb: without bookmarks your last version ages although you missed nothing.
- **Set `resourceVersionMatch` whenever you set `resourceVersion` on a list.** Documented.
- **Do not add `limit` to reduce server load if your list has a selector that matches little.** Rule of thumb: the scan is the same, and you pay for more requests. Compare `apiserver_storage_list_fetched_objects_total` with `..._returned_objects_total`.
- **Fetch all pages quickly.** The pages of one list should be read within a few minutes, and best within the history window, where the cache serves them.
- **Do not write unchanged objects, and do not put fast-changing data into large objects.** Each write adds a full decoded copy to every API server's history and goes to every watcher.
- **Run etcd 3.5.13 or later** (or a later minor version). Documented minimum for consistent reads from the cache. etcd 3.7 adds streamed range reads.
- **Keep `--etcd-compaction-interval` at its default.** Rule of thumb: a longer interval keeps continue tokens valid for longer but grows the database. It does not lengthen the history of watches.
- **Budget memory per served CRD version**, since each has its own cache. Stop serving old versions when nobody uses them.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `too old resource version: N (M)` on watch | N is older than the cache's history. Common after a long disconnect or a cache reload. | Fetch the state again. If frequent, enable bookmarks and look for reloads. |
| 410 `The provided continue parameter is too old...` | Pages were read over more than 5 to 10 minutes | Read faster, or use a streaming list. Use the new token only if a mixture is acceptable. |
| 504 `Too large resource version: N, current: M` | This server's cache is behind N, or N comes from another cluster or from before an etcd restore | Retry after a second. After a restore, restart clients that hold old versions ([[07 - Backup, Restore and Disaster Recovery]]). |
| 429 `storage is (re)initializing` | The cache of this resource is loading | Wait as told by `Retry-After`. Check `initialization_errors_total` and etcd. |
| Consistent lists slow, about 3 s, then answered | The freshness wait times out and falls back to etcd | Check the etcd watch latency, and a slow CRD conversion webhook |
| All consistent lists go to etcd | An etcd endpoint is too old, or its version check has not succeeded | Upgrade etcd. Look for `RequestWatchProgress feature is not supported` in the log. |
| Many watches of one resource end together | Cache reload, or a CRD change | Look for `Terminating all watchers from cacher` in the log |
| A stalled watcher never recovers | Client reads more slowly than events arrive | Narrow the selector, shard, or speed up the client |
| One list fails with a decryption or decoding error | One unreadable object aborts the whole list | See [[08 - Secrets Management and Encryption at Rest]] |
| API server memory grows with writes, not with objects | The history is full of large old versions | Reduce write rate and object size, or set `--watch-cache-max-events` |
| A migration stays without `Running` | Another migration of the same resource is active | Wait, or inspect the older one |

## Debugging

### Metrics by mechanism

Stability is alpha unless noted, so names can change between releases. All are exposed by kube-apiserver.

| Mechanism | Metric | Read it as |
|---|---|---|
| etcd calls | `etcd_requests_total`, `etcd_request_duration_seconds`, `etcd_request_errors_total` | Label `operation`: `get`, `list`, `listStream`, `create`, `update`, `delete`, `updateGet`, `deleteGet`, `getCurrentResourceVersion` and others |
| Write conflicts | `etcd_request_errors_total{operation="update",reason="Conflict"}` | Failed transactions that led to a retry |
| Source of lists | `apiserver_storage_list_total{storage="watchcache"}` or `"etcd"` | Which layer answers. `index` names the index used. |
| Cost of lists | `apiserver_storage_list_fetched_objects_total`, `..._returned_objects_total` | A large ratio means scans with selective filters |
| etcd list time | `apiserver_storage_list_duration_seconds` | `streamed="true"` shows use of `RangeStream` |
| Consistent reads | `apiserver_watch_cache_consistent_read_total{success,fallback}` | `fallback="true"` should be rare |
| Freshness wait | `apiserver_watch_cache_read_wait_seconds` | Near 3 s: the cache cannot follow |
| Cache position | `apiserver_watch_cache_resource_version` | Compare between API servers |
| History | `watch_cache_capacity`, `watch_cache_capacity_increase_total`, `watch_cache_capacity_decrease_total` | 102,400 means the time window may be shorter than 75 s |
| Reloads | `apiserver_watch_cache_initializations_total`, `..._initialization_errors_total`, `..._initialization_duration_seconds` | Should be flat after start-up |
| Event flow | `apiserver_storage_events_received_total` (beta), `apiserver_watch_cache_events_received_total`, `..._events_dispatched_total` | A gap between them is a backlog |
| Dispatch latency | `apiserver_watch_events_dispatch_duration_seconds` | Label `stage` shows where time is lost |
| Slow watchers | `apiserver_watch_cache_stalled_watchers`, `..._watcher_stalls_total`, `apiserver_terminated_watchers_total` | The last one counts watchers that expired or were closed as slow |
| Watch load | `apiserver_longrunning_requests` (stable), `apiserver_watch_events_total` and `apiserver_watch_events_sizes` (beta) | Open watches and volume sent |
| Streaming lists | `apiserver_watch_list_duration_seconds` (beta), `apiserver_init_events_total` | Time until the initial events were sent |
| Shards | `apiserver_watch_shards_total`, `apiserver_watch_filtered_events_total` | Active sharded watches, events filtered out |
| Consistency check | `apiserver_storage_consistency_checks_total{status}` | Any `failure` is a bug worth reporting |
| Data volume | `apiserver_resource_objects`, `apiserver_resource_size_estimate_bytes` (beta) | Input for the memory estimate |
| etcd progress | `etcd_bookmark_total` | Progress notifications received |
| Unreadable data | `apiserver_storage_decode_errors_total` | Objects that failed to decode |

`apiserver_cache_list_total` and its two sister metrics are deprecated since 1.37 in favour of the `apiserver_storage_list_*` family. `etcd_bookmark_counts` is replaced by `etcd_bookmark_total`.

### Questions to ask, in order

1. **Which layer answered?** Raise the log level or enable tracing. Spans are named `cacher.GetList`, `cacher.Get`, `cacher.Watch`, and `List(recursive=true) etcd3` or `Get etcd3`.
2. **Is the cache fresh?** Compare `apiserver_watch_cache_resource_version` across servers, and look at the read wait.
3. **Is it one resource or all?** One resource points to its size, its write rate or its conversion webhook. All resources point to etcd or to CPU and memory of the API server.
4. **Is the data really what you think?** `GET ...?resourceVersion=0` shows the cache of the server you reached. Reading the key with `etcdctl` shows the stored bytes ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]).

### Where to start reading the code

1. `interfaces.go`: the contract and its comments.
2. `cacher/delegator.go`: every routing decision, in about 360 lines.
3. `txn.go`: the update and delete loops.
4. `cacher/watch_cache.go`: `processEvent` and `waitUntilFreshAndListRecursive`.
5. `cacher/watch_cache_history.go`: the window and the "too old" test.
6. `cacher/cacher.go`: `watch`, `dispatchEvent`, `resyncWatchers`.
7. `etcd3/store.go`, `etcd3/watcher.go`, `etcd3/compact.go`.

`testing/store_tests.go` and `testing/watcher_tests.go` run the same scenarios against both layers and are the best description of intended behaviour.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| History for watches | Clusters with etcd 3 keep changes for 5 minutes by default (API Concepts, Efficient detection of changes) | A watch is served only from the cache's history: a target of 75 s, shorter at very high write rates, longer for quiet resources (`cacher/watch_cache_history.go`) | Do not plan for a 5-minute disconnect without 410 |
| How an expired watch is reported | Clients recognize the status code 410 Gone (same page) | HTTP 200 with an `ERROR` event that contains code 410 (`cacher/cacher.go`, `newErrWatcher`) | Check events, not only the HTTP status |
| Expiry of continue tokens | After 5 minutes by default (API Concepts, Retrieving large results sets in chunks) | Compaction removes a revision when it is 5 to 10 minutes old (`etcd3/compact.go`) | Treat 5 minutes as the safe limit |
| Watch with unset version | Served from etcd via a quorum read (API Concepts, Semantics for watch) | The revision comes from etcd, the objects from the cache once it is that fresh (`getWatchCacheResourceVersion`) | The same guarantee, with less load on etcd |
| Encryption and `ConsistentGetFromCache` | Cached consistent gets are skipped if *the resource* uses a storage value transformer (API Concepts) | As soon as `--encryption-provider-config` is set, every resource gets a transformer object, so the feature is off for all of them (`transformerFromOverrides` and `TransformerForResource` in `pkg/server/options/encryptionconfig/config.go`, `pkg/registry/generic/registry/storage_factory.go`) | With encryption configured, expect gets and conflict retries on etcd. Lists still use the cache. |
| Conflict retries while the cache loads | The server skips the cache and goes to etcd (API Concepts) | The update path has no readiness check. It waits up to 3 s for freshness and then uses etcd (`updateUsingCache`, `cacher/txn_delegator.go`) | Some writes can take about 3 s longer during a reload |
| Readiness at start-up | `/readyz` waits until every registered watch cache is loaded (API Concepts, Watch cache initialization) | It waits at most `--storage-initialization-timeout` (1 minute) and then reports ready. Caches of custom resources are not registered. (`pkg/server/storage_readiness_hook.go`) | With very large data, a server can be ready before its caches. Watch for 429. |
| Sharded lists | Enable the feature gate to use them (API Concepts) | On by default since 1.38 (feature list) | Nothing to enable |
| `StorageVersionMigrator` stage | Beta, off since 1.35 (feature gate page). The task page says enabled by default. | Stable and on since 1.37 (feature list) | Follow the task page |
| Keys in etcd | `/kubernetes.io/...` in the migration task page | Default prefix `/registry` | Adjust the `etcdctl` examples |

In paths in this table, `pkg/server` and `pkg/registry` are under `staging/src/k8s.io/apiserver`.

## Checklist

- [ ] Every etcd endpoint runs 3.5.13 or later.
- [ ] Our clients use informers, or handle 410 in both forms and 429 with `Retry-After`.
- [ ] Our own watches request bookmarks.
- [ ] Lists that set `resourceVersion` also set `resourceVersionMatch`.
- [ ] We alert on cache reloads, consistent-read fallbacks and consistency failures.
- [ ] We know our largest resources by count and by bytes, and have estimated the memory per API server.
- [ ] No controller rewrites large objects at a high rate.
- [ ] Old CRD versions that nobody uses are no longer served.
- [ ] We run a storage migration before we remove an old CRD version or an old encryption key, and wait for `Succeeded`.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **See the freshness check.** Goal: send consistent lists of a quiet resource and watch `etcd_requests_total` for the operations `getCurrentResourceVersion` and `list`. Observe which of them rises. Repeat with `resourceVersion=0`.
2. **Expire a watch and a token.** Goal: note a `resourceVersion` and a continue token of a busy resource. Use both after 2 minutes and after 12 minutes. Observe which of the four requests fail, and in which form the error arrives.
3. **Watch the history adapt.** Goal: update ConfigMaps in a loop at different rates. Observe `watch_cache_capacity`, and predict each value before you look.
4. **Rewrite without a change.** Goal: migrate a custom resource to a new storage version. Observe `resourceVersion` of an object before and after, and `status.storedVersions` of the CRD. Create a second migration afterwards and observe what changes this time.

## Sources

Documentation (kubernetes.io, source of 2026-12-27):

- Kubernetes API Concepts, `/docs/reference/using-api/api-concepts/`: efficient detection of changes, watch bookmarks, streaming lists, sharded list and watch, retrieving large results sets in chunks, resource versions, watch cache initialization, consistent reads from watch cache
- Migrate Kubernetes Objects Using Storage Version Migration, `/docs/tasks/manage-kubernetes-objects/storage-version-migration/`
- Feature Gates, `/docs/reference/command-line-tools-reference/feature-gates/`, and kube-apiserver, `/docs/reference/command-line-tools-reference/kube-apiserver/`
- Compress data at rest, `/docs/tasks/administer-cluster/compress-data/`
- Considerations for large clusters, `/docs/setup/best-practices/cluster-large/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`, `keps/sig-api-machinery`):

- KEP-956 Watch bookmarks, KEP-1904 Efficient watch resumption, KEP-2340 Consistent Reads from Cache, KEP-3157 Watch list, KEP-4192 Move Storage Version Migrator in-tree
- KEP-4568 Resilient watch cache initialization, KEP-4988 Snapshottable API server cache, KEP-5866 Server-side Sharded List and Watch
- KEP-6268 Stall and resume slow watch streams, KEP-6404 API Server Write Throughput. KEP-6268 describes limits and metrics that differ from v1.38.0. This file follows the code.

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/apiserver/pkg/storage/`: `interfaces.go`, `txn.go`, `continue.go`, `errors.go`, `api_object_versioner.go`, `selection_predicate.go`, `feature/feature_support_checker.go`, `value/transformer.go`, `storagebackend/factory/etcd3.go`
- `.../storage/etcd3/`: `store.go`, `watcher.go`, `event.go`, `errors.go`, `compact.go`, `lease_manager.go`, `metrics/metrics.go`
- `.../storage/cacher/`: `cacher.go`, `delegator.go`, `delegator/interface.go`, `txn_delegator.go`, `watch_cache.go`, `watch_cache_history.go`, `watch_cache_freshness.go`, `watch_cache_interval.go`, `cache_watcher.go`, `caching_object.go`, `compactor.go`, `lister_watcher.go`, `ready.go`, `util.go`, `time_budget.go`, `progress/watch_progress.go`, `consistency/checker.go`, `store/`, `metrics/metrics.go`
- `staging/src/k8s.io/apiserver/pkg/`: `registry/generic/registry/store.go`, `registry/generic/registry/storage_factory.go`, `endpoints/handlers/get.go`, `endpoints/handlers/watch.go`, `server/options/etcd.go`, `server/storage_readiness_hook.go`, `server/storage/resource_encoding_config.go`, `features/kube_features.go`
- `staging/src/k8s.io/client-go/tools/cache/reflector.go`, `tools/pager/pager.go`, `features/known_features.go`, `staging/src/k8s.io/apimachinery/pkg/sharding/selector.go`
- `staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/customresource_handler.go`, `pkg/kubeapiserver/default_storage_factory_builder.go`, `pkg/controller/storageversionmigrator/`, `cmd/kubeadm/app/phases/etcd/local.go`
- `vendor/go.etcd.io/etcd/client/v3/kubernetes/client.go` (etcd client v3.7.3), `vendor/k8s.io/utils/third_party/forked/golang/btree/btree.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A list without parameters is answered from the cache. What does the API server read from etcd, and why is the answer still consistent?
2. `GuaranteedUpdate` starts from a possibly stale cached object. Why can this not lose another writer's update, and what does `refreshOnError` prevent?
3. A quiet resource had its last change three hours ago. Why can its cache still answer a consistent list, and why can a client with bookmarks still resume its watch?
4. A client watches with a version that is 3 minutes old. etcd has not been compacted since. Can the watch still fail with 410?
5. Page 5 of a list fails with 410, and the error contains a continue token. What is special about that token, and when should you not use it?
6. Why does a storage migration write an object although its patch changes nothing?
7. What does the cache do in v1.38 when one watcher cannot keep up, and what was worse about the old behaviour for the other watchers?
8. You double the write rate of a resource with large objects, but not the number of objects. Which parts of the memory estimate change?

> [!success]- Answers
> 1. Only the current revision, through a linearizable read of a key that does not exist. The cache then waits until it has processed everything up to that revision, so its state contains all writes that were complete when the request began.
> 2. The transaction writes only if the key is still at the revision of the object that was used. Otherwise it fails and the update is recomputed. `refreshOnError` prevents an error that was caused only by stale data from reaching the user.
> 3. Progress notifications from etcd move the cache's version forward without any event. Bookmarks do the same for the client, so its last version is about a minute old and inside the history.
> 4. Yes. Watches are served only from the cache's history. If the resource changes quickly, or the cache was reloaded, 3 minutes can be too old.
> 5. Its revision is -1, which means "continue after the same key with current data". Do not use it when all pages must show one consistent state.
> 6. The comparison is between encoded bytes. Another storage version gives other bytes, and an outdated encryption key marks the value as stale. Both force the write.
> 7. It pauses the watcher and feeds it from the history later. Before, the dispatcher waited for it for up to 100 ms, which delayed every watcher of the resource, and then closed its connection.
> 8. The history, and with it the older versions, event records and snapshots, up to the limit of 102,400 events. The current objects stay the same.

**Next:** [[04 - API Priority and Fairness]]
