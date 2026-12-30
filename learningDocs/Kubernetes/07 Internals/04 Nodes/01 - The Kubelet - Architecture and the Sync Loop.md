#kubernetes #internals

# The Kubelet - Architecture and the Sync Loop

> [!abstract] What you will learn
> - How the kubelet starts, and in which order flags, the configuration file and the drop-in directory are merged.
> - Which subsystems one kubelet process contains, and which file of this book covers each of them.
> - What the sync loop listens to, and what each kind of event makes it do.
> - Why each pod has its own worker, which three states the worker has, and when a pod is synced again.
> - How the kubelet notices that a container died (the PLEG), and what `EventedPLEG` still does in v1.38.
> - Who writes pod status, Node status and the node Lease, how often, and why they are separate loops.
> - What the kubelet's own HTTP API serves, and which permission each path needs.
> - What the kubelet keeps on disk, and what it forgets when it restarts.

## Summary

The kubelet is a controller for one node. Desired state is a list of pods, observed state is what the container runtime reports, and the kubelet drives the second towards the first. [[03 - Cluster Architecture]] introduces it from the outside. This file opens the code of v1.38.0.

Five ideas explain most of it:

1. **One dispatcher.** `syncLoop` is a single goroutine (a lightweight Go thread) that reads events from several channels and decides *which pods need attention*. It does no slow work itself.
2. **One worker per pod.** `podWorkers` runs one goroutine for each pod UID. The slow work, such as mounting volumes or pulling images, happens there. A stuck pod blocks only itself.
3. **Observation is separate from action.** The pod lifecycle event generator (PLEG) lists containers every second and fills a cache. Workers decide from the cache and not from their memory of what they did.
4. **Reporting is separate again.** The status manager writes pod status, one loop writes Node status, and another renews the Lease. A slow API server does not stop containers from being restarted.
5. **Level-triggered throughout.** Every fast path has a slow periodic one behind it. A lost event costs time, not correctness.

```mermaid
flowchart LR
    API["API server: pods with spec.nodeName = this node"] --> CFG["PodConfig: merge and classify"]
    FILE["Static pod files"] --> CFG
    URL["Static pod URL"] --> CFG
    CFG -->|"ADD, UPDATE, DELETE, REMOVE, RECONCILE"| LOOP["syncLoop"]
    PLEG["PLEG: relist every 1 s"] -->|"events"| LOOP
    PROBE["Probe results"] --> LOOP
    TICK["1 s and 2 s tickers"] --> LOOP
    LOOP -->|"UpdatePod"| W["podWorkers: one goroutine per pod"]
    W -->|"SyncPod"| CRI["Container runtime"]
    CRI --> PLEG
    PLEG -->|"fills"| CACHE["pod cache"]
    CACHE -->|"GetNewerThan"| W
    W -->|"SetPodStatus"| SM["status manager"]
    SM -->|"GET, then PATCH status"| API2["API server"]
```

What `SyncPod` does inside a worker is the subject of [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]]. This file stops at the call.

> [!info] How to read the source references
> Paths are relative to the root of `kubernetes/kubernetes` at tag v1.38.0. "Derived" marks a conclusion that I drew from reading the code and that no documentation page states. The documentation warns that local files and paths of the kubelet are implementation details which can change in any release.

## Starting: from command line to running loops

### Flags, the configuration file and drop-ins

The kubelet has two kinds of settings (`cmd/kubelet/app/options/options.go`):

- **`KubeletFlags`** belong to one node or cannot be shared: `--kubeconfig`, `--hostname-override`, `--node-ip`, `--node-labels`, `--root-dir`, `--config` and others. They exist only as flags.
- **`KubeletConfiguration`** (`kubelet.config.k8s.io/v1beta1`) can be shared between nodes and is meant to come from a file. Almost every field also has a flag, and nearly all of those flags are deprecated.

`NewKubeletCommand` in `cmd/kubelet/app/server.go` turns off the flag parsing of its command library and does the work itself, because the command line has to be read twice:

1. Build a configuration from the defaults and parse the flags into it.
2. If `--config` is set, `loadConfigFile` **replaces** that configuration with the file plus the defaults of the file format.
3. If `--config-dir` is set, `mergeKubeletConfigurations` applies every file ending in `.conf` on top, in lexical order.
4. If either was used, `kubeletConfigFlagPrecedence` parses the command line **again**, over the result. Without this step a flag would silently lose against a file. The code comments give the reason: compatibility across binary upgrades.
5. Set the feature gates, log the effective configuration, and validate it. Only the final result is validated.

So the order from weakest to strongest is: defaults, `--config`, drop-ins, flags. The documentation describes feature gates as an exception ("Set Kubelet Parameters Via A Configuration File"). The code does not make that exception; see the differences table under Debugging.

**How a drop-in is merged.** The base is turned into JSON and each drop-in is applied as a JSON merge patch:

| Field type | Result |
|---|---|
| Single value | Replaced |
| Structure, such as `authentication` | Merged field by field |
| Map, such as `featureGates` or `evictionHard` | Merged key by key |
| List, such as `clusterDNS` | Replaced as a whole |

Each drop-in must carry `apiVersion` and `kind`. The walk includes subdirectories. A file with another ending is skipped, and the kubelet mentions it only at log verbosity 4. The directory is read once at start: a change needs a restart. KEP-3983 gives the motivation, which is ownership: several tools can each own one file and do not have to edit a shared one.

Three details that are easy to miss (derived from `server.go` and `pkg/kubelet/kubeletconfig`):

- **`evictionHard` behaves differently in the two places.** In the main file, setting one threshold switches the others off, unless `mergeDefaultEvictionSettings` is true. In a drop-in on top of a main file, setting one threshold keeps the others, because the defaults were already filled in before the merge.
- **A misspelt field** in the main file produces the log line `Using lenient decoding as strict decoding failed`. In a drop-in, an unknown field is dropped without a message.
- **Relative paths** in the main file are resolved against the directory of that file. Paths in a drop-in are not rewritten.

### Two sets of defaults

The same binary has two sets of defaults, and the presence of `--config` selects between them:

| Setting | No `--config` | With `--config` |
|---|---|---|
| `authentication.anonymous.enabled` | `true` | `false` |
| `authentication.webhook.enabled` | `false` | `true` |
| `authorization.mode` | `AlwaysAllow` | `Webhook` |
| `readOnlyPort` | 10255 | 0 (off) |
| `evictionHard` | Not set: no hard thresholds | The built-in thresholds |

The first four come from `applyLegacyDefaults`, which keeps the old command-line behaviour. The last one is a side effect: only `loadConfigFile` fills in `DefaultEvictionHard`. [[12 - Cluster Hardening and Benchmarks]] discusses the security side, and [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] the eviction side.

> [!warning] `--config-dir` without `--config` keeps the open defaults
> Drop-ins are then merged over the command-line defaults, so anonymous access and `AlwaysAllow` stay in force unless a drop-in changes them (derived from `NewKubeletCommand`). Always give the kubelet a main file, and write the four security values into it.

To see what a running kubelet uses, read `/configz`. Since the effective configuration is also logged at start (`Effective KubeletConfiguration`), the journal has it even when the API is not reachable.

### From `run` to `RunKubelet`

`run` in `cmd/kubelet/app/server.go` prepares everything the kubelet object needs. These things are collected in a struct called `Dependencies`:

1. **Watchdog.** If systemd started the unit with `WatchdogSec`, the kubelet will feed it.
2. **Lock file**, if `--lock-file` is set.
3. **API clients**, or none. Without `--kubeconfig` the kubelet runs in **standalone mode**: all clients are nil, and only static pods run. Otherwise it builds three clients:

| Client | Rate limit | Used for |
|---|---|---|
| Main | 50 per second, burst 100 (`kubeAPIQPS`, `kubeAPIBurst`) | Pods, status, volumes, everything else |
| Events | 50 per second, burst 100 (`eventRecordQPS`, `eventBurst`) | Events only |
| Heartbeat | None | Node status and Lease. Its timeout is the smaller of `nodeStatusUpdateFrequency` and the lease duration, so 10 s |

The separation is deliberate: a burst of events or status writes must not delay a heartbeat.

4. **Authentication and authorization** for the kubelet's own API (`BuildAuth`).
5. **The runtime connection.** `PreInitRuntimeService` opens the Container Runtime Interface (CRI, the gRPC API to the runtime) and calls `Version`. Then `getCgroupDriverFromCRI` asks for the cgroup driver. **If the runtime does not answer here, the kubelet exits.** Later in its life it survives a runtime that goes away. The systemd unit is expected to start it again.
6. **cAdvisor** (the library that reads machine and container statistics) and the **container manager**.
7. **`RunKubelet`**, which calls `NewMainKubelet`, records the event `Starting kubelet.`, starts garbage collection, and then starts the loops as goroutines: `Run`, the HTTPS server, the read-only server if it is enabled, and two local gRPC services.

After that, `run` starts the small health server on port 10248 and tells systemd `READY=1`. That signal means "the process has started". It does not mean that the node is `Ready`.

## The subsystems in one map

`NewMainKubelet` in `pkg/kubelet/kubelet.go` constructs all parts and starts almost none of them. This is the map to keep open while reading:

| Part (package under `pkg/kubelet`) | Job | Covered in |
|---|---|---|
| `config` | Pod sources, merged into one stream of changes | This file |
| `pod` (`podManager`) | Desired state: the pods and mirror pods this kubelet knows | This file |
| `podWorkers` (`pod_workers.go`) | One state machine and goroutine per pod | This file |
| `pleg`, `container` (cache) | Observed state from the runtime | This file |
| `status` | Pod status towards the API server | This file |
| `nodestatus`, node lease controller | Node status and heartbeat | This file |
| `server` | The kubelet's HTTP API | This file |
| `checkpointmanager` | Files with checksums for state that must survive a restart | This file |
| `allocation` | Pod admission on the node, allocated resources, resize retries | [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] |
| `kuberuntime`, `images` | Translate a pod into CRI calls, pull images | [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] |
| `volumemanager` | Attach, mount and unmount volumes in its own loop | [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]], [[03 - CSI and How Storage Drivers Work]] |
| `prober` | Run probes, keep the results | [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]], [[02 - Pod Lifecycle, Probes and Termination]] |
| `secret`, `configmap`, `token`, `clustertrustbundle`, `podcertificate` | Fetch and refresh what volumes and variables need | [[09 - ConfigMaps, Secrets and the Downward API]], [[04 - Service Accounts and Workload Identity]] |
| `cm` (container manager) | Cgroups, CPU, memory, device and DRA managers | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]], [[07 - Node Resource Managers - CPU, Memory and Topology]] |
| `eviction`, `preemption`, `oom` | React to a lack of resources | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] |
| `images` and container garbage collection, `logs` | Remove images and dead containers, rotate logs | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] |
| `nodeshutdown` | Graceful node shutdown | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]], [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |
| `pluginmanager` | Find CSI, DRA and device plugins by their sockets | [[03 - CSI and How Storage Drivers Work]], [[08 - Devices, GPUs and Dynamic Resource Allocation]] |
| `runtimeclass`, `userns`, `certificate` | RuntimeClass lookup, user namespace ID ranges, certificates | [[04 - Container Runtimes - CRI, containerd and runc]], [[07 - Sandboxing and Runtime Security]], [[03 - Cluster PKI and Certificates]] |

### `Run`: the order of the loops

`Kubelet.Run` starts them in this order: metrics, directories and image manager (`initializeModules`), allocation manager, volume manager, the node status loop, the fast status loop, the Lease loop, the registration of mirror pods, a check of the runtime every 5 seconds, the status manager, the PLEG, and last `syncLoop`, which never returns.

Some modules need a working runtime: cAdvisor, the container manager, the eviction manager, log rotation, the plugin manager and the shutdown manager. They start in `initializeRuntimeDependentModules`, once, the first time `updateRuntimeUp` finds the runtime ready. If cAdvisor or the container manager fails there, the process exits and relies on systemd to start it again.

## Where pods come from

### Three sources

| Source | Set by | How it is read | Name in the code |
|---|---|---|---|
| API server | `--kubeconfig` | List and watch of pods with the field selector `spec.nodeName=<node>` | `api` |
| Files | `staticPodPath` | inotify events, plus a full scan every `fileCheckFrequency` (20 s) | `file` |
| HTTP | `staticPodURL` | GET every `httpCheckFrequency` (20 s) | `http` |

**The API source** (`pkg/kubelet/config/apiserver.go`) is a client-go reflector, as described in [[01 - Controllers, Informers and the Reconciliation Loop]], but with an unusual store behind it. An `UndeltaStore` turns every single change into a push of the *complete* list. All three sources therefore speak the same language: "this is everything I have".

The reflector starts only after the kubelet has seen its own Node object, which it checks once per second. A kubelet with `registerNode: false` and no Node object never receives API pods (derived). Static pods do not wait for this.

**The file source** (`file.go`, `file_linux.go`) gives each static pod a name with the node name as a suffix, a toleration for all `NoExecute` taints, and, unless the manifest sets one, a UID that is a hash of its content and path. The pod then passes the same validation as an API create.

> [!warning] A broken edit stops a running static pod
> When a manifest no longer parses or validates, the inotify event only logs an error. The next full scan, at most 20 seconds later, skips the bad file and reports a list *without* that pod. The kubelet treats this as a removal and stops the pod (derived from `extractFromDir` and `podStorage.merge`). On a control plane node that can be the API server. Validate a manifest elsewhere, then move it into the directory.

Because the UID is a content hash, a *valid* edit is also a removal plus an addition: a new pod with a new UID.

### Merging and classifying

`podStorage.Merge` in `pkg/kubelet/config/config.go` keeps one map of pods per source. It compares each new full list with that map and sends up to five kinds of message:

| Operation | Condition | Handler |
|---|---|---|
| `REMOVE` | The UID is no longer in the list | `HandlePodRemoves` |
| `ADD` | The UID is new | `HandlePodAdditions` |
| `UPDATE` | Spec, labels, annotations, `deletionTimestamp` or `deletionGracePeriodSeconds` changed, and `deletionTimestamp` is not set | `HandlePodUpdates` |
| `DELETE` | The same kind of change, and `deletionTimestamp` is set | `HandlePodUpdates` |
| `RECONCILE` | Only the status changed | `HandlePodReconcile` |

They are sent in that order (REMOVE, ADD, UPDATE, DELETE, RECONCILE), so an old static pod is stopped before its successor is announced.

Three consequences:

- **`DELETE` is an update.** Graceful deletion only sets a timestamp on the object. The pod leaves the list, and `REMOVE` follows, when the object is really gone from the API ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]).
- **`RECONCILE` keeps the kubelet's own writes from causing work.** Each status write comes back through the watch. It is classified as `RECONCILE`, updates the pod manager and normally wakes no worker.
- **Duplicate names in one list** are dropped, with the event `FailedValidation`. Two *files* that define the same pod name collide even earlier, in the store of the file source, without an event. The documentation calls the result undefined.

### "All sources ready"

After a restart, an empty list can mean "no pods" or "I have not asked yet". Deleting containers on the second meaning would be a disaster. So each source must deliver at least once, and an empty source sends an empty `ADD` just for this. Until `sourcesReady.AllReady()` is true, the kubelet runs no housekeeping, deletes no pods, and does not retry pending resizes.

## The sync loop

### What it selects on

`syncLoop` first asks `runtimeState.runtimeErrors()` whether the runtime is healthy. If not, it logs `Skipping pod synchronization` and sleeps: 100 ms, doubling up to 5 s. If yes, it calls `syncLoopIteration`, a Go `select` over these channels:

| Channel | Event | Action |
|---|---|---|
| `configCh` | A message from the pod sources | Call the handler in the table above, then mark the source as seen |
| `plegCh` | A container started, died or changed | `HandlePodSyncs` for that pod. After `ContainerDied`, also remove old dead containers. `ContainerRemoved` alone does nothing |
| `syncCh` | Ticks every 1 s | `HandlePodSyncs` for all pods whose time in the work queue has come, and for those past `activeDeadlineSeconds` |
| `livenessManager` | A liveness result | Only a failure leads to `HandlePodSyncs` |
| `readinessManager` | A readiness result | Update readiness in the status manager at once, then `HandlePodSyncs` |
| `startupManager` | A startup result | The same for the `started` field |
| `containerManager` | A device or DRA resource changed its health | `HandlePodSyncs` for the pods that use it |
| `volumeSyncCh` | A volume change | `HandlePodSyncs`. Only with the alpha gate `DynamicNodeLocalEphemeralVolumes`, which is off |
| `housekeepingCh` | Ticks every 2 s | `HandlePodCleanups`, if all sources are ready |

When several channels are ready, Go picks one **at random**. There is no priority, so no code may assume that a configuration change is handled before a PLEG event.

Everything here runs in one goroutine. That gives a useful guarantee: while housekeeping runs, no pod can be added or removed. The price is that housekeeping must be fast. If it takes more than one second, the kubelet logs `Housekeeping took longer than expected`.

### What the handlers do

| Handler | Main steps |
|---|---|
| `HandlePodAdditions` | Sort the pods: those already admitted before a restart first, then by creation time. Add each to the pod manager. Run node admission (`allocationManager.AddPod`). If rejected, set phase `Failed` and stop. Otherwise call `UpdatePod` with type `create` |
| `HandlePodUpdates` | Update the pod manager. Skip pods that were never admitted. Evaluate a requested resize. Call `UpdatePod` with type `update` |
| `HandlePodRemoves` | Remove the pod from the pod manager and from the allocation state. Call `UpdatePod` with type `kill`. Retry pending resizes, since capacity is free now |
| `HandlePodReconcile` | Update the pod manager. Wake the worker only if the `Ready` condition does not match the readiness gates |
| `HandlePodSyncs` | Call `UpdatePod` with type `sync` |

The **pod manager** is a set of maps and nothing more. It is the kubelet's copy of desired state: "if a pod does not exist in the pod manager, it means that it has been deleted in the apiserver", as a comment in `HandlePodAdditions` says. It also translates between a static pod's UID and the UID of its mirror pod.

A pod that is rejected on the node was already bound there. It is not rescheduled: it becomes `Failed`, and its controller has to create another one.

### Housekeeping

`HandlePodCleanups` in `pkg/kubelet/kubelet_pods.go` is the level-triggered safety net behind all events. Every 2 seconds it compares four views: the pod manager, the pod workers, the runtime and the cgroup tree. Then it repairs the differences:

- Workers of pods that are gone from the configuration are driven to termination, and finished ones are forgotten (`SyncKnownPods`).
- Containers of pods that nobody knows are killed with a grace period of **1 second**. This happens when a pod was force-deleted while the kubelet was down.
- Pods that should run but have no worker get one. The usual case is a static pod with a fixed UID that was removed and added again.
- Leftover probe workers, statuses, volume directories, mirror pods, user namespace ranges and pod cgroups are removed.

### Health of the loop

Before and after each iteration the loop stores the time. `SyncLoopHealthCheck` fails if that time is older than twice the `syncFrequency`, but at least 5 minutes. This check is called `syncloop`, and it is part of `/healthz` on port 10250.

**The health server on port 10248 does not contain it.** `run` installs `/healthz` there without any checks, so it answers `ok` as long as the process can serve HTTP (derived from `run` and `InstallPathHandlerWithHealthyFunc`). A monitor that polls port 10248 does not notice a stuck sync loop.

The systemd watchdog does use the full set of checks. With `WatchdogSec=30s` the kubelet runs them every 15 s and notifies systemd only if all pass. If a check keeps failing, systemd kills the kubelet and the unit's `Restart=` setting decides what follows ("Kubelet Systemd Watchdog"). The integration needs no feature gate in v1.38.

## Pod workers

### Three states

Each pod UID moves in one direction through three states (`pkg/kubelet/pod_workers.go`):

```mermaid
stateDiagram-v2
    [*] --> SyncPod: UpdatePod(create)
    SyncPod --> SyncPod: update, sync, retry
    SyncPod --> TerminatingPod: deleted, evicted, removed, or phase is terminal
    TerminatingPod --> TerminatingPod: error, or shorter grace period
    TerminatingPod --> TerminatedPod: SyncTerminatingPod returned no error
    TerminatedPod --> [*]: SyncTerminatedPod returned no error
```

| State | Method called | Meaning for the rest of the kubelet |
|---|---|---|
| `SyncPod` | `Kubelet.SyncPod` | Containers may be started |
| `TerminatingPod` | `Kubelet.SyncTerminatingPod` | No new container will start. Some may still run |
| `TerminatedPod` | `Kubelet.SyncTerminatedPod` | No container runs. Volumes, cgroups and devices can be released |

A pod enters the second state for one of these reasons, all decided in `UpdatePod`: `deletionTimestamp` is set, the phase in the API is `Succeeded` or `Failed`, the update type is `kill` (eviction, removal from the source), or the pod exists only in the runtime. A fifth way is natural completion: `SyncPod` returns `isTerminal`.

**There is no way back.** Once a UID is terminating, updates can only shorten the grace period. This invariant is why other subsystems ask the pod workers, and not the pod manager, whether a pod can still have containers. The volume manager must not unmount a disk while a container could write to it.

### Coalescing: the newest update wins

`UpdatePod` never waits for the worker. It takes the lock, stores the update in `pendingUpdate`, and puts a signal into a channel with room for exactly one. If an update was already pending, the new one **overwrites** it. The worker takes whatever is there when it is free.

So a worker does not see each intermediate version of a pod. It sees the newest one. That is correct because `SyncPod` compares the full desired state with the full observed state. It also bounds the memory: a pod changed a hundred times during a slow image pull causes one more sync, not a hundred.

What the worker receives is the **allocated** pod: resources as admitted on this node, without a resize that is still pending. Changes that need no admission, such as a new image, pass through.

When an update starts termination or shortens the grace period, `UpdatePod` also cancels the context of the running sync. An image pull in progress is interrupted and does not delay the deletion.

### Why one worker per pod

- **Serial within a pod.** Two syncs of the same pod at once could create two sandboxes or start a container that the other is stopping. One goroutine makes this impossible without locks around runtime calls.
- **Parallel between pods.** A pod that waits for a volume, up to about 2 minutes per attempt, must not hold up others. There is no limit on the number of concurrent workers. Image pulls have their own limits.

There is one extra rule for static pods. Two static pods with the same full name (name and namespace) never run at the same time, because the second could need the same host port or files. The later one waits in `waitingToStartStaticPodsByFullname`. While it waits, it tries again every 10 to 15 seconds.

### Waiting for a fresh observation

Before each sync the worker calls `podCache.GetNewerThan(uid, lastSyncTime)`. It blocks until the cache holds an observation made *after* the previous sync ended. Without this wait the worker could decide from a picture taken before its own last action, and start a container a second time.

The PLEG can also relist a single pod on demand (`PLEGOnDemandRelist`, stable and always on since v1.37). `SyncPod` returns a function that requests such a relist after it changed something, so the next observation does not have to wait for the next full second. During `SyncPod` itself, relists of that pod are suspended. The PLEG then sees one finished change and not each half-finished step.

### When a pod is synced again

At the end, `completeWork` puts the pod into a small work queue with a delay. The queue holds one time per UID, and a new entry replaces the old one. The 1-second ticker picks up what is due.

| Outcome | Next sync after | Reason |
|---|---|---|
| Success | 60 to 90 s | `syncFrequency` plus up to 50% random delay |
| State change (to terminating or terminated) | At once | The worker also queues the next step for itself |
| Error: network not ready | 1 to 1.5 s | Expected to pass soon |
| Error with a known backoff (crash loop, image pull) | When the backoff ends, plus up to 50%. The base is at most `syncFrequency` | No sense in trying earlier |
| Any other error | 10 to 15 s | `backOffPeriod` |

An event from the sources, the PLEG or a probe overrides all of this and wakes the worker immediately.

The random part has a purpose: without it, all pods of a node would be synced in the same second after a kubelet restart. Several things hang on the periodic sync, for example the refresh of mounted ConfigMaps ([[09 - ConfigMaps, Secrets and the Downward API]]).

## The PLEG: noticing what happened

### The generic PLEG

`GenericPLEG` in `pkg/kubelet/pleg/generic.go` runs one goroutine:

1. List all pods and containers of the runtime, including dead ones (`GetPods`).
2. Compare each container's state with the record from the previous list.
3. For each pod with a difference, ask the runtime for its details (`GetPodStatus`) and store them in the pod cache.
4. Send an event for each difference to the sync loop.
5. Move the cache's global timestamp forward. This releases workers that wait for a fresh observation of a pod in which nothing changed.
6. Wait 1 second, then start again.

| Old state to new state | Event |
|---|---|
| any to running | `ContainerStarted` |
| any to exited | `ContainerDied` |
| exited to gone | `ContainerRemoved` |
| running to gone | `ContainerDied` and `ContainerRemoved` |
| any to unknown | `ContainerChanged`, which is filtered out |
| no difference, but a re-inspection was requested | `PodSync` |

Details that matter in practice:

- **The second starts after the relist ends.** If a relist takes 3 seconds, the interval is 4.
- **If the details of a pod cannot be read**, its record is not updated. The same difference is found again in the next round, so nothing is lost.
- **The event channel has 1000 places.** If it is full, the event is dropped and `kubelet_pleg_discard_events` counts it. The cache is already correct by then, and the periodic sync catches up.
- **A container that is created, dies and is removed between two relists is never seen.** This is why the kubelet keeps dead containers for a while: they are the evidence.

The PLEG also reports its health. If no successful list started within the last **3 minutes**, `Healthy()` returns `pleg was last seen active ... ago; threshold is 3m0s`. This error stops the sync loop *and* turns the node `NotReady`. The threshold is far above the period because a relist on a busy node can be slow, and a node must not flap.

> [!info] "PLEG is not healthy" is usually a runtime problem
> The PLEG only calls the runtime and compares lists. If it is late, the calls are slow or hang. Look at the runtime, the disk and the number of containers first.

### `EventedPLEG` in v1.38

The runtime can also stream container events to the kubelet (`GetContainerEvents` in the CRI). The gate `EventedPLEG` is **alpha and off by default** in v1.38, and its meaning has changed.

Up to v1.36 it was meant to replace polling: it wrote to the cache itself and made the generic PLEG poll less often. The current KEP-3386 dropped that design, because kubelet state then depended on a stream that can lose, repeat or reorder events. Since v1.37, `pkg/kubelet/pleg/evented.go` does one thing: when a *container stopped* event arrives, it asks the generic PLEG to relist that one pod now. The generic PLEG continues to poll every second.

So it lowers the delay before an unexpected exit is noticed, from up to about a second to much less. It does not reduce polling, although the task page still says so. In v1.38.0 the watcher gives up after 5 failed or closed streams in total, and the counter is not reset by a success (derived from `watchEventsChannel`; the KEP plans endless retries). After that only the normal polling remains until the kubelet restarts.

### The pod cache

`pkg/kubelet/container/cache.go` is a map from pod UID to the last `PodStatus` read from the runtime, with a time for each entry and one global time. Three rules make it safe:

- A missing entry after a complete list means "the runtime has nothing for this pod", not "unknown".
- Errors are cached too. A worker that reads an error does not sync. It records `FailedSync` with `error determining status` and tries again later.
- Do not confuse this `PodStatus` with the one in the API. This is the runtime's view: sandboxes, containers, exit codes, IP addresses.

## The status manager

### Computing

`generateAPIPodStatus` in `kubelet_pods.go` builds the API status inside the worker. It takes the runtime's view from the cache, the previous status, the probe results and the reasons of failed steps, and derives container statuses, phase and conditions. Two rules protect consistency:

- A terminal phase is never left again.
- Conditions of other owners are preserved. The kubelet owns `PodScheduled`, `Initialized`, `ContainersReady`, `Ready`, `PodReadyToStartContainers`, `AllContainersRestarting` and the two resize conditions, and it shares `DisruptionTarget`.

[[02 - Pod Lifecycle, Probes and Termination]] explains what the values mean.

### Versioning and writing

`SetPodStatus` stores the result in a map in memory (`pkg/kubelet/status/status_manager.go`). If something changed, it increases a **version number** for this pod and wakes the write loop. It returns at once, so a worker never waits for the API server.

One goroutine writes, in two modes:

| Trigger | What is written |
|---|---|
| A change | Every pod whose version is newer than the last one written |
| Every 10 s | The same, plus pods whose status in the API differs from the kubelet's (somebody else changed it), plus pods ready to be deleted |

For each pod, `syncPod` does the following:

1. **GET** the pod. If it does not exist, stop. If the UID differs, a new pod has taken the name: forget the old status.
2. **Merge.** Keep conditions and fields that others own. Hold back a terminal phase as long as containers could still be running.
3. **PATCH** the `status` subresource. The patch contains the UID, so it cannot hit a successor with the same name.
4. Remember the version as written.
5. If the pod is being deleted, its phase is terminal and the worker has finished it: **DELETE** with grace period 0 and the UID as a precondition. This is the moment when the object disappears from the API.

Three consequences follow:

- **Statuses are coalesced like updates.** If a pod goes through three states during one slow write, the API sees the last one. Watchers of the API cannot expect to see each transition.
- **The kubelet is the source of truth for the status it owns.** If somebody changes one of its conditions by hand, it is written back within about 10 seconds. A *terminal phase* is the exception: if another client sets `Failed` or `Succeeded`, the kubelet accepts it and stops the pod.
- **Writes are serial and need two requests each.** With 50 requests per second, shared with the rest of the kubelet, the ceiling is about 25 status updates per second (derived). The metric `kubelet_pod_status_sync_duration_seconds` shows the delay.

Step 2 protects something larger. Controllers and the scheduler treat a terminal pod as gone and reuse its resources. If the kubelet reported `Failed` too early, a second pod could get the same exclusive device or CPU while the first still runs.

For a static pod, the status goes to the mirror pod. If there is no mirror pod yet, the write is skipped, and the static pod runs without being visible.

## The node: registration, status and Lease

### Registration

`registerWithAPIServer` (`pkg/kubelet/kubelet_node_status.go`) runs at the start of the node status loop, if `registerNode` is true (the default). It tries until it succeeds, waiting 100 ms before the first attempt, then 200 ms, 400 ms and so on up to 7 s.

`initialNode` builds the object:

- labels for hostname, operating system and architecture, plus `--node-labels`,
- taints from `registerWithTaints`, plus `node.cloudprovider.kubernetes.io/uninitialized:NoSchedule` with an external cloud provider,
- an annotation that lets the control plane attach volumes,
- the provider ID and a complete first status.

If the node exists already, the kubelet reconciles only the annotation, a fixed list of default labels, extended resources and huge pages. **Taints and other `--node-labels` are applied only when the object is created.** The documentation says the same for labels and advises registering the node again after such a change.

### Which setter fills which field

Every 10 seconds, `setNodeStatus` runs a fixed list of functions over a copy of the Node (`defaultNodeStatusFuncs`; the functions are in `pkg/kubelet/nodestatus/setters.go`):

| Setter | Fields in `status` |
|---|---|
| `NodeAddress` | `addresses`. With an external cloud provider, existing addresses are left alone |
| `MachineInfo` | `capacity`, `allocatable`, and in `nodeInfo`: machine ID, system UUID, boot ID, swap. A changed boot ID causes the event `Rebooted` |
| `VersionInfo` | `nodeInfo`: kernel, OS image, runtime and kubelet versions |
| `DaemonEndpoints` | `daemonEndpoints`: the kubelet's port |
| `Images` | `images`: the largest `nodeStatusMaxImages` (50), at most 5 names each |
| `GoRuntime` | `nodeInfo`: operating system, architecture |
| `RuntimeHandlers`, `NodeFeatures` | `runtimeHandlers`, `features` |
| `MemoryPressureCondition`, `DiskPressureCondition`, `PIDPressureCondition` | The three pressure conditions, asked from the eviction manager |
| `ReadyCondition` | The `Ready` condition |
| `VolumesInUse` | `volumesInUse`, which tells the control plane not to detach these |
| `recordNodeSchedulableEvent` | Nothing. It only records an event when the node is cordoned or uncordoned |

`setNodeStatus` adds `declaredFeatures` after the list. A setter that fails is logged, and the others still run.

The order is not free: `ReadyCondition` comes after `MachineInfo` because it checks that the capacity has been filled in.

### When is a node `Ready`?

`ReadyCondition` sets `False` with reason `KubeletNotReady` if any of these is wrong, and joins the messages:

| Check | Typical message |
|---|---|
| No successful runtime check yet | `container runtime status check may not have completed yet` |
| No successful runtime check for 30 s | `container runtime is down` |
| The runtime says it is not ready | `container runtime not ready: ...` |
| PLEG older than 3 minutes | `PLEG is not healthy: pleg was last seen active ... ago; threshold is 3m0s` |
| No pod network | `container runtime network not ready: ...` |
| Storage initialisation failed | The error of the storage plugin |
| Graceful shutdown is running | `node is shutting down` |
| CPU, memory, pods or ephemeral storage missing | `missing node capacity for resources: ...` |

The first four checks also stop the sync loop. The others do not. For the network this is necessary: the agent of the network plugin is itself a pod. It uses the host network, starts on a node that is not ready, and then makes it ready.

`Ready` says nothing about free resources, and nothing about whether the API server can reach the kubelet.

### How often it is written

Computing and writing are separate:

- **Compute** every `nodeStatusUpdateFrequency`: 10 s, plus up to 4% random delay.
- **Write** if something other than a heartbeat time changed, or if the last write is older than `nodeStatusReportFrequency`: 5 minutes.

After a change or a restart, the next *unchanged* report is moved by a random amount between minus and plus half of the period, so it comes after 2.5 to 7.5 minutes. From then on it is every 5 minutes. This spreads the load when many nodes changed at the same moment.

> [!warning] Setting one frequency changes the other
> If you set `nodeStatusUpdateFrequency` explicitly and leave `nodeStatusReportFrequency` out, the second takes the value of the first (documented). Writing `nodeStatusUpdateFrequency: 10s`, the default value, into the file therefore makes each node write its full status every 10 seconds, 30 times as often as before. Set both.

The first attempt reads the Node from the local informer cache, which saves a request. If the write fails, up to 4 more attempts follow at once, and these read from the API server. From the second failure on, the kubelet also closes idle connections, because a dead HTTP/2 connection is a common cause ([[36 - HTTP 2 and HTTP 3]]).

### The Lease, and why there are two heartbeats

A separate loop renews the Lease named after the node in `kube-node-lease`: every 10 s (a quarter of `nodeLeaseDurationSeconds`, 40), plus up to 4%. [[02 - Leader Election and Leases]] describes the object.

The Node object is large, because it includes the image list. Before KEP-589 each kubelet wrote all of it every 10 seconds just to say "I am alive". For a cluster of 5,000 nodes and objects of about 30 kB, the KEP calculates that moving the periodic write from one minute to five reduces etcd writes from 150 MB to 30 MB per minute. The Lease carries the frequent signal, and the Node object only news.

**Is there an order between the two?** No. They are independent goroutines, and neither waits for the other (derived from `Kubelet.Run`), with one exception at the start: the Lease gets the Node as its owner, so it cannot be created before the Node exists. If the first attempt comes too early, the next one is a full interval later.

They also mean different things:

| Signal | Proves |
|---|---|
| Lease is fresh | The kubelet process runs and can write to the API server |
| `Ready` is `True` | The kubelet also considers runtime, network and storage healthy |

A node with a broken runtime keeps a fresh Lease and reports `Ready=False`. A node without power has neither, and the control plane sets `Ready=Unknown`. How it decides that is in [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

The Lease loop deliberately does not stop when the kubelet is told to shut down, so that a graceful node shutdown does not look like a failure.

## The kubelet's HTTP API

### Ports

| Port | Setting | Content | Protection |
|---|---|---|---|
| 10250 | `port` | Everything below | TLS, authentication, authorization |
| 10255 | `readOnlyPort` | The read-only part | **None**. Off when a configuration file is used |
| 10248 | `healthzPort` | A plain ping | None. Listens on 127.0.0.1 |

Two gRPC services listen on Unix sockets, protected by file permissions: the pod resources API (which devices belong to which container, in `pod-resources` under the kubelet's root directory) and the pods API (`pods-api/pods-api.sock`, gate `PodsAPI`, beta and on since v1.37). The second lets a node agent ask for the pods of its node without the API server.

### Endpoints and permissions

Each request is first authenticated by client certificate, by bearer token through a `TokenReview`, or as anonymous if that is allowed. Then `GetRequestAttributes` in `pkg/kubelet/server/auth.go` translates it: the HTTP method becomes a verb, and the path becomes a subresource of `nodes`. With `Webhook` authorization, the API server answers whether that is allowed. Answers are cached for 5 minutes (yes) or 30 seconds (no), and token checks for 2 minutes.

| Path | Content | Subresource of `nodes` | On the read-only port |
|---|---|---|---|
| `/healthz` | `ping`, `log`, `syncloop`, `device-plugin` | `healthz`, else `proxy` | Yes |
| `/pods` | Pods this kubelet knows | `pods`, else `proxy` | Yes |
| `/runningpods/` | Pods seen in the runtime, for tests | `pods`, else `proxy` | No |
| `/metrics`, `/metrics/cadvisor`, `/metrics/resource`, `/metrics/probes`, `/metrics/slis` | Prometheus metrics | `metrics` | Yes |
| `/stats/summary` | CPU, memory, disk per pod as JSON | `stats` | Yes |
| `/configz` | Effective configuration | `configz`, else `proxy` | No |
| `/flagz` | Flags | `configz` | No |
| `/statusz` | Version, uptime, paths | `statusz` | No |
| `/logs/` | Files under `/var/log`, and the journal with `enableSystemLogQuery` | `log` | No |
| `/checkpoint/...` | Write a container checkpoint | `checkpoint` | No |
| `/containerLogs/...` | Container logs | `proxy` | No |
| `/exec`, `/attach`, `/run`, `/portForward` | Commands and streams | `proxy` | No |
| `/debug/pprof/`, `/debug/flags/v` | Profiling, log level | `proxy` | No |

"X, else `proxy`" is the fine-grained authorization of KEP-2862 (`KubeletFineGrainedAuthz`, stable and always on since v1.36). The kubelet asks for the narrow permission first and falls back to the broad one, so old roles still work. The reason was that reading `/healthz` needed the same permission as running a command in a container. Give monitoring agents only the narrow ones. The documentation warns that even `get` on `nodes/proxy` allows running commands, because some of these endpoints accept a WebSocket that starts with an HTTP GET.

With `enableDebuggingHandlers: false`, logs, exec, attach, port forwarding, `/configz` and the debug paths are gone. Most of them then answer `Debug endpoints are disabled.`

For exec, attach and port forwarding the kubelet is a proxy. It asks the runtime for a streaming URL and connects the two sides.

## What survives a restart

The documentation calls the kubelet "mostly stateless". The exceptions are small files. Those marked "yes" go through `pkg/kubelet/checkpointmanager`, which stores a checksum and verifies it when the file is read. Paths are relative to `--root-dir`, by default `/var/lib/kubelet`. The device plugin directory is the exception: it is always `/var/lib/kubelet/device-plugins`.

| File | Content | Checksum |
|---|---|---|
| `allocated_pods_state` | For each admitted pod: UID, name, namespace, generation and the spec as admitted | Yes |
| `actuated_pods_state` | The resources that were last applied to the running containers | Yes |
| `cpu_manager_state`, `memory_manager_state` | Exclusive CPUs and NUMA memory of each container, if the managers are used | Yes |
| `dra_manager_state` | Prepared resource claims | Yes |
| `device-plugins/kubelet_internal_checkpoint` | Devices given to containers | Yes |
| `pods/<uid>/userns` | User namespace ID range of the pod | No |
| `graceful_node_shutdown_state` | Times of the last graceful shutdown | No |
| `image_manager/pulling`, `image_manager/pulled` | Which image was pulled with which credentials | No |

**Not stored:** the list of pods to run, pod status, probe results, restart backoff timers, the work queue and PLEG records. They are rebuilt from the API server, the static files and the runtime.

`allocated_pods_state` contains pod specs, but **the kubelet never starts a pod from it**. It is used only when the same pod arrives again from its source, to admit it with the resources it already had.

If the API server is unreachable when the kubelet *restarts*, the consequences are (derived):

- Static pods start and are managed normally.
- Containers of API pods that were running keep running.
- They are not *managed*. The kubelet does not know these pods, so it does not probe them, and it does not restart them if they crash. PLEG events for them are ignored.
- Nothing is cleaned up either, because not all sources are ready.

A kubelet that was already running when the API server went away still knows its pods and restarts them. During an API outage, do not restart kubelets.

> [!warning] A damaged allocation file stops the kubelet
> If a state file for allocated or actuated resources fails its checksum, the kubelet refuses to start and tells you to drain the node and delete the file. Deleting `allocated_pods_state` on a node with running pods removes the record of what they were given.

### The kubelet restarts: what happens to running pods

1. The API source delivers all pods as one `ADD`. They "go through the admission process and *may* be rejected", as a comment in `syncLoopIteration` says.
2. Pods with an entry in `allocated_pods_state` are sorted first, so a new pod cannot take the place of a running one.
3. Admission can still fail, for example if the node's labels no longer match the pod's node affinity. The running pod then becomes `Failed`. The documentation page "What Happens After A Node Restart" describes this and calls it debated.
4. Each accepted pod gets a worker. The first `SyncPod` finds the containers running and changes nothing.
5. Containers keep their readiness (KEP-4781), so a kubelet restart does not remove healthy pods from Services.

## Timers in one table

Fixed values are constants in the code and cannot be configured.

| Timer | Default | Setting | Source |
|---|---|---|---|
| Sync loop ticker | 1 s | Fixed | `kubelet.go` |
| Housekeeping | 2 s, warning above 1 s | Fixed | `kubelet.go` |
| Pause when the runtime is unhealthy | 100 ms to 5 s | Fixed | `kubelet.go` |
| Sync loop considered stuck | 5 min, or 2 x `syncFrequency` if larger | `syncFrequency` | `kubelet.go` |
| Resync after success | 60 to 90 s | `syncFrequency` (1 min) | `pod_workers.go` |
| Retry after an error | 10 to 15 s | Fixed | `pod_workers.go` |
| Retry when the network is not ready | 1 to 1.5 s | Fixed | `pod_workers.go` |
| PLEG relist | 1 s after the previous one | Fixed | `kubelet.go` |
| PLEG unhealthy | 3 min | Fixed | `kubelet.go` |
| Runtime check | 5 s | Fixed | `kubelet.go` |
| Runtime considered down | 30 s | Fixed | `kubelet.go` |
| Static file scan, URL check | 20 s | `fileCheckFrequency`, `httpCheckFrequency` | `v1beta1/defaults.go` |
| Pod status reconciliation | 10 s | Fixed | `status_manager.go` |
| Node status computed | 10 s, plus up to 4% | `nodeStatusUpdateFrequency` | `v1beta1/defaults.go` |
| Node status written without a change | 5 min | `nodeStatusReportFrequency` | `v1beta1/defaults.go` |
| Fast node status after start | Every 100 ms, for up to 2 min | Fixed | `kubelet.go` |
| Lease renewal | 10 s, plus up to 4% | A quarter of `nodeLeaseDurationSeconds` (40) | `kubelet.go` |
| Node registration retry | 100 ms doubling to 7 s | Fixed | `kubelet_node_status.go` |
| Deferred resize retry | 3 min | Fixed | `allocation_manager.go` |
| Eviction check | 10 s | Fixed | `kubelet.go` |
| Container and image garbage collection | 1 min and 5 min | Fixed | `kubelet.go` |

## Worked examples

> [!info] How these examples were built
> They are illustrative. The steps and times are derived from the v1.38.0 source with default settings. Nothing was run on a cluster.

### Example 1: from kubelet start to a `Ready` node

A new machine `node-a` joins. It has a client certificate and a running containerd. The network plugin runs as a DaemonSet.

1. `NewKubeletCommand` parses the flags, loads the file, merges the drop-ins, parses the flags again and validates.
2. `run` builds the clients. `PreInitRuntimeService` calls `Version`, and `getCgroupDriverFromCRI` calls `RuntimeConfig`. Both succeed.
3. `RunKubelet` calls `NewMainKubelet`, records `Starting kubelet.` and starts `Kubelet.Run` and the HTTPS server.
4. In `Run`, the status goroutine calls `updateRuntimeUp`. The CRI `Status` call reports `RuntimeReady=true` and `NetworkReady=false`, since there is no network configuration on disk yet. `initializeRuntimeDependentModules` starts the container manager, the eviction manager and the rest.
5. `syncNodeStatus` calls `registerWithAPIServer`. After 100 ms it sends `POST /api/v1/nodes`. The object already has a status with `Ready=False` and a message about the network.
6. At the same time the PLEG makes its first relist and `syncLoop` begins to work. The network error does not hold it back.
7. The kubelet's Node informer receives the new object. Within a second, the API pod source starts and lists the pods for `node-a`. The Lease is created at the first attempt after the Node exists.
8. The DaemonSet controller has created a pod for `node-a`. It uses the host network and is started. Its agent writes the network configuration.
9. `fastStatusUpdateOnce` has been checking every 100 ms: it calls `updateRuntimeUp`, computes the status and looks for a change to ready. Now the runtime reports `NetworkReady=true`.
10. The kubelet sends `PATCH /api/v1/nodes/node-a/status` with `Ready=True`, reason `KubeletReady`, and records `NodeReady`. The fast loop ends.
11. The control plane removes the `not-ready` taint, and the scheduler can use the node.

If step 8 takes longer than 2 minutes, for example because of a slow image pull, the fast loop gives up with the log line `Node not becoming ready in time after startup`. The regular loops continue. The delay between "network works" and "`Ready` is written" is then up to about 15 seconds (5 s runtime check plus 10.4 s status period) and no longer about 100 ms.

### Example 2: from the watch event to `SyncPod`

The scheduler binds a pod of the Deployment `web` in namespace `shop` to `node-a`.

```mermaid
sequenceDiagram
    participant A as API server
    participant S as podStorage.Merge
    participant L as syncLoop
    participant W as pod worker
    participant R as Runtime and PLEG
    A->>S: "watch: ADDED (nodeName now matches)"
    S->>L: "PodUpdate ADD, source api"
    L->>L: "HandlePodAdditions: admission"
    L->>W: "UpdatePod(create)"
    W->>W: "startPodSync, GetNewerThan"
    W->>R: "SyncPod: CRI calls"
    W->>R: "RequestPodRelist"
    R->>L: "ContainerStarted"
    L->>W: "UpdatePod(sync)"
```

1. The binding sets `spec.nodeName`. For the kubelet's filtered watch, the pod appears for the first time, so the event is `ADDED`.
2. The reflector calls `UndeltaStore.Add`, which pushes the complete list of the node's pods into the channel of the source `api`.
3. `podStorage.merge` finds one unknown UID. It adds the annotations `kubernetes.io/config.source: api` and `kubernetes.io/config.seen` to its local copy, and sends `ADD` with this one pod.
4. `syncLoopIteration` reads the message, logs `SyncLoop ADD` and calls `HandlePodAdditions`.
5. The pod goes into the pod manager. `allocationManager.AddPod` runs the admission checks. On success the spec is saved in `allocated_pods_state`.
6. `podWorkers.UpdatePod` creates a `podSyncStatus`, starts the goroutine `podWorkerLoop`, stores the pod as `pendingUpdate` and sends the signal. `syncLoop` is free again.
7. In the worker, `startPodSync` takes the update and sets `startedAt`. The pod is now visible as started to all other subsystems.
8. `GetNewerThan(uid, zero time)` returns at once with an empty status: the runtime has never seen this pod.
9. The worker suspends relists for this pod and calls **`Kubelet.SyncPod`** with type `create`. [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] continues from here.
10. When `SyncPod` returns, the worker requests a relist. The PLEG finds the sandbox and the container, updates the cache and sends `ContainerStarted`. The sync loop wakes the worker again, and this second `SyncPod` computes the status `Running` that the status manager writes.

Step 10 shows a general pattern. The kubelet does not report what it *did*. It reports what it *saw* afterwards.

### Example 3: containerd stops

At t = 0 containerd on `node-a` crashes and does not come back. Its calls fail immediately. Containers keep running, because they do not depend on the daemon.

| Time | What happens |
|---|---|
| 0 to 5 s | The next `updateRuntimeUp` fails. The last success was at most 5 s before the crash |
| From about 1 s | Each PLEG relist fails with `GenericPLEG: Unable to retrieve pods` |
| 25 to 30 s | The last success is 30 s old. `runtimeErrors` reports `container runtime is down`, and the sync loop pauses |
| 25 to 40 s | The next status computation finds the error. The kubelet writes `Ready=False` |
| About 3 min | The PLEG check fails as well and its message is added |
| About 5.5 min | The sync loop has not run for 5 minutes, so the check `syncloop` fails on port 10250 |

The arithmetic for "25 to 40 s": the last success lies between -5 and 0 s, so the threshold is reached between 25 and 30 s. The status loop runs every 10 to 10.4 s, so its next run is at most 10.4 s later.

During all of this the Lease stays fresh, so the node becomes `NotReady` with `Ready=False` and not `Unknown`.

With `WatchdogSec` set, systemd now kills the kubelet. When it starts again, `PreInitRuntimeService` fails at once and it exits. This repeats until containerd is back. The kubelet's restarts are then a symptom and not the cause.

### Example 4: a static pod is edited

You change the image in `/etc/kubernetes/manifests/kube-scheduler.yaml` with a correct manifest.

1. inotify reports the write. The file is parsed. Its content hash, and so the UID, is new.
2. `merge` sends `REMOVE` for the old UID and `ADD` for the new one.
3. The old worker goes to `TerminatingPod`. The new pod has the same full name, so `allowStaticPodStart` says no. It is queued again in 10 to 15 s.
4. The old containers stop, and `SyncTerminatedPod` completes. The name is free.
5. At its next turn, the new pod starts.

So a change costs the shutdown time plus up to 15 s before the new sandbox is even created. This is worth knowing when you edit the API server's manifest and wait for it to return.

### Example 5: the heartbeat load of an idle cluster

With 5,000 nodes and no changes:

- Leases: 5,000 / 10 s = **500 small writes per second**. The random delay lowers it by about 2%.
- Node status: 5,000 / 300 s = about **17 large writes per second**.

If every node sets `nodeStatusUpdateFrequency: 10s` and leaves the report frequency out, the second number becomes 500 large writes per second.

## Good practice

- **Documented:** use a configuration file. The flags for its fields are deprecated.
- **Documented:** put node-specific changes into drop-ins with numbered names, such as `10-common.conf` and `90-node.conf`. Remember that lists are replaced.
- **Documented:** keep backups outside the static pod directory. The kubelet reads every file whose name does not start with a dot.
- **Rule of thumb:** set `nodeStatusUpdateFrequency` and `nodeStatusReportFrequency` together or not at all. Test: read both in `/configz`.
- **Rule of thumb:** monitor `/healthz` on port 10250 with a credential that has only `nodes/healthz`, or use the systemd watchdog. Port 10248 proves only that the process answers. Test: compare `/healthz?verbose` on both ports.
- **Rule of thumb:** alert on `time() - kubelet_pleg_last_seen_seconds`. It rises minutes before the node becomes `NotReady`. A value above 60 is a possible start, since a healthy PLEG stays at a few seconds. Test: look at the highest value of your busiest node over a week and stay clearly above it.
- **Rule of thumb:** do not restart kubelets while the API server is down. The reason is in the section on restarts.
- **Rule of thumb:** move static manifests into place with a rename from the same filesystem, so that the kubelet never reads half a file. Write the temporary file with a leading dot or in another directory.
- **Documented:** give agents `nodes/metrics`, `nodes/stats` or `nodes/pods`, not `nodes/proxy`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Kubelet exits at start with `validate CRI v1 runtime API for endpoint` | The runtime is not running, or the endpoint is wrong | Start the runtime. Check `containerRuntimeEndpoint` |
| Kubelet exits with `failed to validate kubelet configuration` | A bad value in the file, a drop-in or a flag | Read the error, then correct the merged result |
| Kubelet stops after an upgrade, with an unknown feature gate | The gate was removed when the feature became permanent | Remove it from the file, the drop-ins and the flags |
| A setting in the file has no effect | A drop-in or a flag overrides it, or the field is misspelt | Compare with `/configz`. Look for `Using lenient decoding` |
| Drop-in ignored | It does not end in `.conf`, or `--config-dir` is not set | Rename it, set the flag, restart |
| `NotReady`: `container runtime network not ready` | No network plugin, or its agent failed | See [[01 - The Network Model and CNI]] |
| `NotReady`: `PLEG is not healthy` | The runtime is slow or hangs, the disk is overloaded, or there are very many containers | Check the runtime and disk latency |
| `NotReady`: `container runtime is down` | No good answer for 30 s | Restart the runtime |
| The process runs, but the node is never registered | Certificate or RBAC problem, or `registerNode: false` | Look for `Unable to register node with API server` |
| Pods stay `Pending` with a node name, only static pods run | The kubelet has not seen its Node object, so the API source has not started | In the log, `Waiting for node sync before watching apiserver pods` is not followed by `Watching apiserver`. Register or create the Node |
| A static pod disappeared after an edit | The manifest is invalid | Look for `Could not process manifest file` |
| Status in the API is minutes old, containers are fine | The status writer is throttled or gets errors | Look at `kubelet_pod_status_sync_duration_seconds` |
| `Housekeeping took longer than expected` | Slow runtime listing or slow disk | The same checks as for the PLEG |
| Containers run that no pod explains | The kubelet has not seen all sources yet | Look for `sources aren't ready yet` |

## Debugging

### Which loop is stuck?

```mermaid
flowchart TD
    A["Node or pod does not behave"] --> B{"Is the Lease fresh?"}
    B -->|"no"| C["Process, network or credentials: read the journal"]
    B -->|"yes"| D{"Ready condition?"}
    D -->|"False"| E["Its message names the failed check"]
    D -->|"True"| F{"Does the pod show an event?"}
    F -->|"yes"| G["Follow the event: volume, image, sandbox"]
    F -->|"no"| H["Journal: search for the pod UID"]
```

```bash
# Heartbeat and status: two different signals
kubectl get lease -n kube-node-lease node-a -o jsonpath='{.spec.renewTime}{"\n"}'
kubectl get node node-a -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.message}{"\n"}{end}'

# Effective configuration and detailed health, through the API server (needs nodes/proxy)
kubectl get --raw "/api/v1/nodes/node-a/proxy/configz"
kubectl get --raw "/api/v1/nodes/node-a/proxy/healthz?verbose"

# What the kubelet thinks it should run
kubectl get --raw "/api/v1/nodes/node-a/proxy/pods"
```

On the node, the journal follows one pod through the machine if you filter by UID:

```bash
journalctl -u kubelet | grep <pod-uid>
```

| Log text | Verbosity | Tells you |
|---|---|---|
| `SyncLoop ADD`, `UPDATE`, `DELETE`, `REMOVE` | 2 | What the sources sent, and which source |
| `SyncLoop (PLEG): event for pod` | 2 | A container changed |
| `SyncLoop (probe)` | 1 | A probe result caused a sync |
| `Processing pod event` | 4 | The worker started, with its state |
| `Error syncing pod, skipping` | Always | The sync failed and will be repeated |
| `Skipping pod synchronization` | Always | The runtime or the PLEG is unhealthy |
| `Patch status for pod` | 3 | The exact patch sent to the API |

If you do not see `SyncLoop ADD` for a pod that has your node's name, the problem is before the loop: watch, permissions or Node object. If you see it but no `Processing pod event`, look for a rejection. If the worker runs, continue with [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] and [[06 - Troubleshooting Clusters and Nodes]].

### Key metrics

All of them are alpha, so names can change.

| Metric | Use |
|---|---|
| `kubelet_pleg_relist_duration_seconds` | How fast the runtime answers. The best early sign of trouble |
| `kubelet_pleg_relist_interval_seconds`, `kubelet_pleg_last_seen_seconds` | Is the PLEG keeping up? |
| `kubelet_pleg_discard_events` | Should be 0 |
| `kubelet_pod_worker_duration_seconds` | Time per sync, by operation: `create`, `update`, `sync`, `terminating`, `terminated` |
| `kubelet_pod_worker_start_duration_seconds` | From first seen to the worker's start. A high value means that the loop itself is slow |
| `kubelet_pod_worker_errors_total` | Failed syncs. Expected backoffs are not counted |
| `kubelet_pod_status_sync_duration_seconds` | From a change to the successful write |
| `kubelet_desired_pods`, `kubelet_active_pods`, `kubelet_working_pods` | Desired state against workers, by state |
| `kubelet_orphaned_runtime_pods_total` | Containers found without a pod |
| `kubelet_runtime_operations_duration_seconds`, `kubelet_runtime_operations_errors_total` | CRI calls by type |
| `kubelet_admission_rejections_total` | Pods rejected on the node, by reason |
| `kubelet_node_startup_duration_seconds` and its parts | From boot to `Ready`, for a newly registered node |

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Precedence of `--feature-gates` | "Set Kubelet Parameters Via A Configuration File": feature gates on the command line have the lowest precedence | The flags win. Gates from file and drop-ins are added only if the flag does not name them (`kubeletConfigFlagPrecedence` in `cmd/kubelet/app/server.go`) | Set each gate in one place only. Check `/configz` |
| Order of drop-ins | The same page: sorted by the entire file name. The note below it speaks of suffixes | `filepath.WalkDir`: lexical by path, including subdirectories. The flag reference describes this correctly | Use one flat directory with numbered names |
| `EventedPLEG` | "Switching from Polling to CRI Event-based Updates to Container Status": beta text for v1.27, replaces polling, falls back to the generic PLEG | Alpha, off. It only requests a relist of one pod. Polling never stops (`pkg/kubelet/pleg/evented.go`). The quoted log lines no longer exist | Do not expect less load from it |
| How the PLEG works | "Kubelet Sync Loop": periodic polling | Also relists single pods on demand (`PLEGOnDemandRelist`, always on) | Changes made by the kubelet appear faster than the page suggests |
| Kubelet API permissions | "Kubelet authentication/authorization": lists `/spec/*`. HEAD maps to `get`. `/statusz` and `/flagz` are not listed | There is no `/spec` endpoint. HEAD gives an empty verb, so narrow roles do not match it. `/statusz` uses `nodes/statusz`, `/flagz` uses `nodes/configz` (`pkg/kubelet/server/auth.go`) | Use GET. Do not grant `nodes/spec` |
| Default anonymous access and authorization mode | The same page: anonymous on, `AlwaysAllow` | Only without `--config` | See the table of defaults |
| Timeout for unreachable nodes | "Node Status": 40 s in the section on heartbeats, 50 s in the table of conditions | 50 s, the kube-controller-manager default | Calculate with 50 s |
| Lease retries | "Node Status": exponential backoff from 200 ms to 7 s | That backoff applies to reading and creating the Lease. A failed update is first repeated up to 5 times without a pause (`component-helpers/apimachinery/lease/controller.go`) | No action needed |
| Pod resource checkpoints | "Local Files And Paths Used By The Kubelet": depend on the gate `InPlacePodVerticalScaling`, contain resources | The gate no longer exists, the files are always written, and `allocated_pods_state` holds the whole admitted spec (`pkg/kubelet/allocation/state`) | Treat the file as confidential as the pod specs |

## Checklist

- [ ] Every kubelet has a `--config` file, even if drop-ins are used.
- [ ] `/configz` of one node of each type was compared with what you intended.
- [ ] No feature gate is set both on the command line and in a file.
- [ ] `nodeStatusUpdateFrequency` and `nodeStatusReportFrequency` are both set, or neither is.
- [ ] The systemd unit has `Restart=always` or similar, and `WatchdogSec` was considered.
- [ ] Monitoring reads PLEG age and relist duration, not only `Ready`.
- [ ] Agents use narrow `nodes/...` permissions and not `nodes/proxy`.
- [ ] Static manifests are validated before they are moved into the directory.
- [ ] The runbook for API server outages says: do not restart kubelets.
- [ ] You can name the loop behind each symptom: sources, sync loop, worker, PLEG, status writer, node status or Lease.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Follow one pod.** Goal: find each step of example 2 in the journal of one node at verbosity 4. Observe how many times the worker processes the pod before its status is `Running`, and what caused each round.
2. **Two heartbeats.** Goal: stop the container runtime on one worker node and watch the Lease and the Node conditions side by side. Observe which one changes, after how many seconds, and with which message. Compare with example 3.
3. **A broken manifest.** Goal: run a harmless static pod, then make its file invalid. Observe the time until the pod stops, and the log lines before that.
4. **Merge order.** Goal: set the same field in the main file, in two drop-ins and as a flag. Predict the result, then read `/configz`. Repeat it with a list and with a map.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Set Kubelet Parameters Via A Configuration File: `/docs/tasks/administer-cluster/kubelet-config-file/`
- Kubelet Configuration Directory Merging: `/docs/reference/node/kubelet-config-directory-merging/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- kubelet command line reference: `/docs/reference/command-line-tools-reference/kubelet/`
- Kubelet Sync Loop: `/docs/reference/node/kubelet-sync-loop/`
- What Happens After A Node Restart: `/docs/reference/node/what-happens-on-restart/`
- Local Files And Paths Used By The Kubelet: `/docs/reference/node/kubelet-files/`
- Kubelet Systemd Watchdog: `/docs/reference/node/systemd-watchdog/`
- Kubelet Pods API: `/docs/reference/node/kubelet-pods-api/`
- Node Status: `/docs/reference/node/node-status/`
- Nodes: `/docs/concepts/architecture/nodes/`
- Create static Pods: `/docs/tasks/configure-pod-container/static-pod/`
- Kubelet authentication/authorization: `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- Switching from Polling to CRI Event-based Updates to Container Status: `/docs/tasks/administer-cluster/switch-to-evented-pleg/`
- Kubernetes Metrics Reference: `/docs/reference/instrumentation/metrics/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-589 Efficient Node Heartbeat, KEP-2862 Fine grained Kubelet API authorization, KEP-3386 Kubelet Evented PLEG for Better Performance, KEP-3983 Add support for a kubelet drop-in configuration directory, KEP-4781 Restarting kubelet does not change pod status

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `cmd/kubelet/app/server.go`, `cmd/kubelet/app/auth.go`, `cmd/kubelet/app/options/options.go`
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/pod_workers.go`, `pkg/kubelet/kubelet_pods.go`, `pkg/kubelet/kubelet_node_status.go`, `pkg/kubelet/kubelet_getters.go`, `pkg/kubelet/runtime.go`
- `pkg/kubelet/config/`: `apiserver.go`, `file.go`, `file_linux.go`, `http.go`, `common.go`, `config.go`, `mux.go`, `sources.go`
- `pkg/kubelet/pleg/generic.go`, `pkg/kubelet/pleg/evented.go`, `pkg/kubelet/container/cache.go`, `pkg/kubelet/util/queue/work_queue.go`
- `pkg/kubelet/status/status_manager.go`, `pkg/kubelet/types/pod_status.go`, `pkg/kubelet/nodestatus/setters.go`, `pkg/util/pod/pod.go`
- `pkg/kubelet/server/server.go`, `pkg/kubelet/server/auth.go`, `pkg/kubelet/watchdog/watchdog_linux.go`, `staging/src/k8s.io/apiserver/pkg/server/healthz/healthz.go`
- `pkg/kubelet/checkpointmanager/checkpoint_manager.go`, `pkg/kubelet/allocation/allocation_manager.go`, `pkg/kubelet/allocation/state/`
- `pkg/kubelet/apis/config/v1beta1/defaults.go`, `pkg/kubelet/kubeletconfig/`, `pkg/kubelet/metrics/metrics.go`
- `staging/src/k8s.io/component-helpers/apimachinery/lease/controller.go`, `pkg/kubelet/util/nodelease.go`, `staging/src/k8s.io/client-go/tools/cache/undelta_store.go`, `staging/src/k8s.io/cri-client/pkg/remote_runtime.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`, `CHANGELOG/CHANGELOG-1.37.md` (scope of `EventedPLEG`)

## Self-check questions

1. The main file sets `maxPods: 110`, a drop-in sets 150, and the command line says `--max-pods=200`. Which value is used, and which step of the start-up makes that so?
2. A pod gets 20 updates while its worker is pulling an image. How many syncs do these updates cause afterwards, and why is that correct?
3. Why does a worker call `GetNewerThan` and not simply read the cache?
4. The kubelet writes a pod's status. The change comes back through its own watch. Why does this not cause an endless loop?
5. The Lease of a node is 5 seconds old, but `Ready` is `False`. What do you know about the kubelet, and where do you look next?
6. `curl http://127.0.0.1:10248/healthz` answers `ok`, but no pod on the node has changed for 10 minutes. How is that possible?
7. The API server is down. Kubelet A keeps running, kubelet B is restarted. An application container crashes on both nodes. What happens on each?
8. A node is `NotReady` because the network is missing. Why can the kubelet still start the network plugin's pod?

> [!success]- Answers
> 1. 200. The command line is parsed a second time over the merged configuration (`kubeletConfigFlagPrecedence`). Drop-ins only win against the main file.
> 2. One. Each update overwrites `pendingUpdate`, so the worker finds only the newest. `SyncPod` compares full desired state with observed state, so intermediate versions carry no needed information.
> 3. The cached picture could be older than the worker's own last action. The worker could then repeat it, for example start a container twice.
> 4. Only the status differs, so `checkAndUpdatePod` classifies the event as `RECONCILE`. This handler updates the pod manager and does not wake the worker, except when the `Ready` condition does not match the readiness gates. The status manager also ignores a status that is equal to the cached one.
> 5. The process runs and reaches the API server. One of the checks for `Ready` fails. The message of the condition names it: runtime, PLEG, network, storage, shutdown or missing capacity.
> 6. The server on port 10248 has no `syncloop` check. It only proves that the process answers. The check is in `/healthz` on port 10250 and in the systemd watchdog.
> 7. Kubelet A knows the pod and restarts the container, if the image is on the node. Kubelet B has no pod list, because the API source has not delivered. It ignores the event, and the container stays dead until the API server returns. Static pods work on both.
> 8. A missing network makes the node `NotReady`, but it is not part of `runtimeErrors`, so the sync loop runs. The plugin's pod uses the host network and does not need the pod network.

**Next:** [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]]
