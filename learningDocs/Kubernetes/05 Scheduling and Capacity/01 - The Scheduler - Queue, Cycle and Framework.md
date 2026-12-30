#kubernetes #scheduling #internals

# The Scheduler - Queue, Cycle and Framework

> [!abstract] What you will learn
> - The one loop inside `kube-scheduler`, and why it places pods one at a time but binds many at once.
> - The three waiting places of the scheduling queue, what moves a pod between them, and how long a pod waits in each.
> - How queueing hints decide which cluster changes are worth another attempt, and what happens to a change that arrives while the pod is being evaluated.
> - What the scheduler cache and snapshot are for, and why the scheduler "assumes" a pod before the API server knows.
> - Every extension point of the scheduling framework in the order it runs, with the default plugins that run there.
> - What happens on failure at each stage: which queue, which backoff, and what wakes the pod again.
> - The `percentageOfNodesToScore` formula with worked numbers, and why its result shrinks between about 3,250 and 5,625 nodes.
> - How to configure profiles, run more than one scheduler, read a `FailedScheduling` event, and tell from metrics where time is lost.

## Summary

`kube-scheduler` (the scheduler) has one job: for each pod with an empty `spec.nodeName`, choose a node and record the choice through the API server. That record is a **binding**. The scheduler never talks to a node. The kubelet on the chosen node sees the assignment and does the rest ([[01 - How Kubernetes Works - From kubectl apply to a Running Container]]).

One attempt to place one pod has two halves:

1. The **scheduling cycle** decides. It takes the pod from the queue, removes the nodes that cannot run it (**filtering**), ranks the rest (**scoring**), and reserves room on the winner in the scheduler's own memory. Scheduling cycles run strictly one after another.
2. The **binding cycle** carries the decision out. It does slow preparation such as binding volumes, and then writes the binding. It runs in the background, and many binding cycles can run at the same time.

If the attempt fails, the pod goes back to the **scheduling queue**. Where it lands there decides how soon it is tried again.

Almost all the rules live in **plugins**. The core of the scheduler is a frame that calls plugins at fixed moments, called **extension points**. This frame is the **scheduling framework**, stable since v1.19.

Seven facts explain most of what you will see:

- **A rejected pod does not poll.** It waits until something changes that could help, and each plugin defines which changes count for it. A timer of 5 minutes is only the safety net.
- **An error is different from a rejection.** "No node fits" waits for a change in the cluster. "The API call failed" is retried after a short backoff, whatever happens in the cluster.
- **The backoff is 1, 2, 4, 8 and then 10 seconds.** It limits how soon a pod may be tried again. It does not make the scheduler try.
- **The scheduler works on a copy of the cluster.** It compares requests with allocatable capacity in that copy. It never measures real usage.
- **The room is taken before the binding is written.** The next pod already sees it as used.
- **In clusters of more than 100 nodes the scheduler may not look at every node.** It stops when it has found enough nodes that fit.
- **A pod whose `schedulerName` nobody serves stays `Pending` with no event at all.**

This text describes Kubernetes v1.38.0. Where it says "derived", I read the behaviour in the source code of that version, and the file is named. The logic of each plugin is in [[02 - Scheduler Plugins One by One]], the fields that users set are in [[03 - Placement - Affinity, Taints and Topology Spread]], and preemption is in [[04 - Priority and Preemption]].

## The shape of the scheduler

```mermaid
flowchart LR
  API["API server"] -->|"watch: pods, nodes, volumes and more"| EH["Event handlers"]
  EH --> C["Cache: nodes and the pods on them"]
  EH --> Q["Scheduling queue"]
  Q -->|"pop one"| SC["Scheduling cycle, one at a time"]
  C -->|"snapshot"| SC
  SC -->|"assume the pod"| C
  SC -->|"start in the background"| BC["Binding cycle, many at once"]
  BC -->|"POST binding"| API
  SC -->|"rejected or error"| Q
  BC -->|"rejected or error"| Q
```

Five parts work together (`pkg/scheduler/scheduler.go`):

| Part | What it holds or does | Where in the source |
|---|---|---|
| Event handlers | Turn watch events into changes of the cache and the queue | `pkg/scheduler/eventhandlers.go` |
| Scheduling queue | All pods that wait for a node | `pkg/scheduler/backend/queue/` |
| Cache | All nodes, with the pods that are bound or assumed on each | `pkg/scheduler/backend/cache/` |
| Framework | The enabled plugins, called at each extension point | `pkg/scheduler/framework/runtime/` |
| The loop | Pops, decides, starts the binding cycle | `pkg/scheduler/schedule_one.go` |

The scheduler reads the API only through **informers**: a client library component that lists objects once, then watches for changes, and keeps a local copy ([[01 - Controllers, Informers and the Reconciliation Loop]]). Its pod informer leaves out pods in phase `Succeeded` or `Failed`, because those no longer use a node. Scheduling starts only after the informers and their handlers have delivered the first full list. Otherwise the first pods would be placed on nodes that only look empty.

### Why one at a time, and why only half of it

If two pods were decided in parallel, both could take the last free CPU of the same node. Deciding one after another removes this race without locks between pods.

Writing the result is slow: it needs API calls, and with volumes it can take minutes. If the loop waited for that, one slow volume would stop the whole cluster. So the framework splits the attempt at the point where the decision is safe in memory (KEP-624). A KEP is a Kubernetes Enhancement Proposal, the design document of a feature.

Within one scheduling cycle there is parallel work: filtering and scoring spread the nodes over up to `parallelism` workers, 16 by default.

## The scheduling queue

A pod that waits for a node is always in exactly one of these places, or it is in the middle of an attempt:

| Place | Which pods | Order | How they leave |
|---|---|---|---|
| `activeQ` | Ready to be tried now | Highest priority first, then the oldest queue timestamp | The scheduler pops them |
| `backoffQ` | Worth another try, but the backoff is not over | Earliest end of backoff first | The backoff ends, or `activeQ` is empty |
| Unschedulable pool | Rejected, and nothing relevant has changed since | None, it is a map | A relevant event, or the 5-minute timer |

The unschedulable pool also holds **gated** pods. These have never been tried, because a check before the queue holds them back. Metrics count them separately, under the label `gated`.

```mermaid
flowchart TD
  N["New pod without a node"] --> PE{"PreEnqueue plugins"}
  PE -->|"all pass"| A["activeQ"]
  PE -->|"one says no"| G["Unschedulable pool, gated"]
  G -->|"event for the gating plugin"| PE
  A -->|"pop"| T["Attempt"]
  T -->|"success"| B["Bound"]
  T -->|"rejected"| U["Unschedulable pool"]
  T -->|"error, or rejected with a helpful event in flight"| K["backoffQ"]
  U -->|"helpful event, backoff still running"| K
  U -->|"helpful event, backoff over"| A
  U -->|"more than 5 minutes"| A
  K -->|"backoff over"| A
  K -->|"activeQ empty, not after an error"| T
```

The diagram simplifies one detail: every way into `activeQ` or `backoffQ` passes the PreEnqueue check. The exception is the step from `backoffQ` to `activeQ`, where the check was already made.

### Order in activeQ

The default plugin `PrioritySort` compares `spec.priority`. If the priorities are equal, the pod with the older timestamp wins. The timestamp is refreshed each time the pod returns from an attempt (`backend/queue/scheduling_queue.go`). A rejected pod therefore goes behind pods of the same priority that were already waiting. It cannot block them by always being first.

### Backoff

The backoff after the n-th rejection is `podInitialBackoffSeconds` × 2^(n-1), at most `podMaxBackoffSeconds`. The defaults are 1 and 10 seconds:

| Rejections so far | 1 | 2 | 3 | 4 | 5 and more |
|---|---|---|---|---|---|
| Backoff | 1 s | 2 s | 4 s | 8 s | 10 s |

The clock starts when the pod returns to the queue, not when a helpful event arrives. So after an event at second 45 there is nothing left to wait, and the pod goes straight to `activeQ`.

Two details, both derived from `backend/queue/backoff_queue.go`:

- **The end is rounded to whole seconds.** The end of the backoff is cut down to the full second, and the pod is released when that second has passed. The real wait is between the nominal backoff and one second more. Within one such second, pods are released in `activeQ` order, so a high-priority pod is not overtaken by a low-priority one that failed a few milliseconds earlier (KEP-5142).
- **Rejections and errors are counted separately.** An error uses the number of *consecutive* errors, and a rejection resets that number. The number of rejections is never reset while the pod is pending.

**Popping early.** If `activeQ` is empty, the scheduler takes the first pod from `backoffQ` instead of idling (feature gate `SchedulerPopFromBackoffQ`, beta, on by default). The backoff is a penalty for wasting scheduling cycles, and an idle scheduler wastes nothing. Pods that failed with an *error* are kept in a separate part of `backoffQ` and are never popped early, because their backoff protects the API server.

### Queueing hints: which events count

Clusters change all the time. Retrying every waiting pod after each change would waste almost every cycle. So the scheduler remembers **which plugins rejected the pod**, and asks only those plugins about each event.

A plugin registers the events that could undo its rejection, for example "a node was added". For each event it can also supply a function, the **queueing hint**, that looks at the pod and the changed object and answers `Queue` or `QueueSkip`. Queueing hints are stable since v1.34, and their feature gate no longer exists in the code (KEP-4247).

What follows from the answers (derived from `isPodWorthRequeuing`):

- One `Queue` from any rejecting plugin is enough. The pod then goes to `backoffQ`, or to `activeQ` if its backoff is over.
- If a hint function returns an error, it counts as `Queue`. A wasted attempt is better than a stuck pod.
- An event registered without a hint function always means `Queue`. A plugin that does not implement the registration at all is treated as interested in almost every kind of event.
- If the plugin rejected the pod with the special status `Pending`, `Queue` skips the backoff. This is meant for plugins that need several cycles by design. No in-tree plugin of v1.38.0 returns this status.

Events come from pods, nodes, PersistentVolumes, PersistentVolumeClaims, StorageClasses, the objects of storage drivers (CSINode, CSIDriver, CSIStorageCapacity, VolumeAttachment) and the objects of device allocation (ResourceClaim, ResourceSlice, DeviceClass), as far as an enabled plugin has registered for them. Node updates are split by what changed: allocatable resources, labels, taints, conditions, annotations and a few more. A node heartbeat that changes none of these wakes nobody.

**PreQueueingHint** makes this cheaper still (gate `SchedulerPreQueueingHints`, new in v1.37, beta and on by default since v1.38, KEP-6132). It runs once per event and can name the few pods worth asking about. Without it, N events and N waiting pods cost N² hint calls. For now only the `DynamicResources` plugin uses it, for ResourceClaim events.

### The safety net

Every 30 seconds the queue looks for pods that have been in the unschedulable pool for more than 5 minutes, and sends them back for another try. A pod therefore waits a little over 5 minutes at most, up to about 5 minutes 30 seconds. The purpose is to rescue pods from a missing or wrong hint. The metric `scheduler_pod_scheduled_after_flush_total` counts pods that were placed only thanks to this timer. If it grows, a plugin probably misses an event.

The period can be changed only with the deprecated flag `--pod-max-in-unschedulable-pods-duration`. There is no field for it in the configuration file.

### Events that arrive during an attempt

Suppose a node becomes free one millisecond after the scheduler has checked it. The pod is not in the unschedulable pool yet, so the event would find nobody to wake, and the pod would then be parked for minutes. The queue prevents this lost wake-up:

1. When a pod is popped, it is noted as **in flight**.
2. Every event that arrives while any pod is in flight, and that some enabled plugin cares about, is stored in a list, in order.
3. When the pod comes back rejected, the queue replays the events that came after its pop through the queueing hints of the rejecting plugins.
4. If one says `Queue`, the pod goes to `backoffQ` and not to the unschedulable pool.

The list is trimmed as soon as no pod in flight needs its oldest entries. A pod stops being in flight just before the PreBind stage, because failures after that point do not use the events.

### Scheduling gates

`spec.schedulingGates` is a list of names that holds a pod back before the queue. It is stable since v1.30 (KEP-3521). A controller, for example a quota system, removes its gate when the pod may be scheduled.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web-gated
  namespace: shop
  labels:
    app: web
spec:
  schedulingGates:
    - name: example.com/quota-approved
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      resources:
        requests:
          cpu: 100m
          memory: 128Mi
```

- Gates can be set only at creation. Afterwards they can only be removed, in any order.
- The API server itself sets the condition `PodScheduled: False` with reason `SchedulingGated` when it creates the pod. `kubectl get pod` shows `SchedulingGated` in the STATUS column.
- The plugin `SchedulingGates` rejects the pod at PreEnqueue. There is no attempt and no `FailedScheduling` event.
- Only the removal of the **last** gate wakes the pod. The 5-minute timer also runs the check again, but as long as a gate is present the result is the same.
- The API server refuses a binding for a pod that still has gates, so no other scheduler can bypass them.

Why a gate and not simply an unschedulable pod? A pod with reason `Unschedulable` tells a node autoscaler "add a node for me". A gated pod must not say that. It also costs no scheduling cycles.

## The cache and the snapshot

The **cache** holds one entry (`NodeInfo`) per node: the Node object, the pods on it, the sum of their requests, the host ports in use, and the images present. Event handlers keep it up to date. Without the sums, each cycle would have to add up all pods of all nodes.

At the start of each scheduling cycle the scheduler refreshes a **snapshot** of the cache. The whole cycle reads only the snapshot. Events that arrive in the meantime change the cache, not the snapshot, so all plugins judge the same picture.

Copying thousands of nodes per pod would be slow. Each `NodeInfo` therefore carries a generation number, and changed entries move to the front of a list. The refresh walks this list from the front and stops at the first entry that it already has. Its cost depends on what changed since the last cycle, not on the size of the cluster.

### Assuming a pod

When a node is chosen, the scheduler adds the pod to the cache as if it were already bound. The pod is now **assumed**. Three things can happen next (`backend/cache/interface.go`):

| Event | Result |
|---|---|
| The binding succeeds, and the watch delivers the pod with `spec.nodeName` | The assumed entry is confirmed and becomes a normal one |
| The attempt fails later | The pod is **forgotten**: the entry is removed and the room is free again |
| The pod is deleted meanwhile | It is taken out of the waiting list or the cache, and other pods get a chance |

An assumption has no expiry in v1.38.0. It ends only in one of these ways. It exists only in the memory of this process: no other scheduler, autoscaler or user can see it. The field `status.nominatedNodeName`, described below, closes part of this gap.

## One attempt, stage by stage

The following is the order for an ordinary pod with the default configuration, from `schedule_one.go`, `algorithm.go` and `framework/runtime/framework.go`.

```mermaid
sequenceDiagram
  participant API as API server
  participant Q as Queue
  participant S as Scheduling cycle
  participant C as Cache
  participant B as Binding cycle
  API->>Q: "pod added, spec.nodeName empty"
  Note over Q: "PreEnqueue"
  Q->>S: "pop, ordered by QueueSort"
  S->>C: "refresh the snapshot"
  Note over S: "PreFilter, Filter"
  Note over S: "PostFilter only if no node fits"
  Note over S: "PreScore, Score, NormalizeScore"
  S->>C: "assume the pod"
  Note over S: "Reserve, Permit"
  S->>B: "start in the background"
  Note over S: "continues with the next pod"
  Note over B: "wait for Permit, then PreBind"
  B->>API: "Bind: POST pods/web-abc/binding"
  Note over B: "PostBind"
  API->>C: "watch: pod now has a node"
```

### Before the cycle

1. **The event.** The pod informer reports a new pod. If `spec.nodeName` is set, the pod goes to the cache. If it is empty and `spec.schedulerName` matches a profile of this scheduler, it goes to the queue. Otherwise it is ignored.
2. **PreEnqueue.** Each plugin can hold the pod back.
3. **Pop.** The loop takes the first pod and counts an attempt.
4. **Two shortcuts.** A pod that is being deleted is dropped with the event `skip schedule deleting pod: <namespace>/<name>`. A pod that is already assumed is skipped.

### The scheduling cycle

5. **Snapshot.** If there are no nodes at all, the attempt ends here with `no nodes available to schedule pods`.
6. **PreFilter.** Runs once per pod. A plugin can compute things that Filter needs for every node, or reject the pod outright. It can also return a **set of node names**, and then only these nodes are looked at. It can return `Skip` if the pod does not use its feature, and then its Filter is left out for this cycle.
7. **Nominated node first.** If `status.nominatedNodeName` is set, that node is tested alone. If it passes, it is taken, and no other node is looked at.
8. **Filter.** Runs once per node, for many nodes in parallel. For one node the plugins run in order and stop at the first rejection. So a node reports the reasons of only one plugin.
9. **PostFilter.** Runs only if no node passed. Here `DefaultPreemption` looks for pods with a lower priority to evict. Success does not place the pod: it names a node, and the pod goes back to the queue. See [[04 - Priority and Preemption]].
10. **PreScore, Score, NormalizeScore.** Left out if only one node passed. Each Score plugin gives each node a number. NormalizeScore brings the numbers of one plugin into the range 0 to 100. The scheduler then multiplies by the weight of the plugin and adds up. A result outside 0 to 100 is an error.
11. **Selection.** The node with the highest sum wins. The documentation says that ties are broken at random. The table of differences in the Debugging section shows what this version does.
12. **Assume and Reserve.** The pod is assumed in the cache. Then Reserve tells plugins with their own state to set something aside, for example `VolumeBinding` a PersistentVolume. If one fails, `Unreserve` of **all** Reserve plugins runs in reverse order, so `Unreserve` must work even if its `Reserve` was never called.
13. **Permit.** A plugin can approve, deny, or say "wait" with a timeout of at most 15 minutes. If it says "wait", the loop still goes on. The waiting happens in the binding cycle.

### The binding cycle

14. **Announce.** If a PreBind plugin has work to do, or the pod must wait for Permit, the scheduler writes the chosen node into `status.nominatedNodeName`. Pods without such work skip this extra API call.
15. **Wait for Permit**, if necessary.
16. **PreBind.** Slow work that must be finished before the pod may start. `VolumeBinding` writes the volume choice and waits for the provisioner, at most 600 seconds by default ([[02 - Persistent Volumes, Claims and Storage Classes]]). `DynamicResources` writes device allocations. Plugins that allow it run in parallel.
17. **Bind.** `DefaultBinder` sends a Binding to `pods/<name>/binding`. In one transaction the API server checks that the pod has the expected UID, is not being deleted, has no node and has no scheduling gates. Then it sets `spec.nodeName` and `PodScheduled: True`, and clears `status.nominatedNodeName`.
18. **PostBind.** Information only. Nothing can fail here.

The scheduler then records the event `Successfully assigned <namespace>/<name> to <node>` with reason `Scheduled`.

### The extension points and their default plugins

The table is my summary, taken from `pkg/scheduler/apis/config/v1/default_plugins.go` and the interfaces that each plugin implements, with the default feature gates of v1.38.

| Extension point | Runs | Can stop the pod | Default plugins, in order |
|---|---|---|---|
| PreEnqueue | Before `activeQ` or `backoffQ` | Yes, gated | `SchedulingGates`, `DynamicResources`, `DefaultPreemption` (no fixed order) |
| QueueSort | When the queue is sorted | No | `PrioritySort` |
| PreFilter | Once per pod | Yes | `NodeName`, `NodeAffinity`, `NodePorts`, `DeferredPodScheduling`, `NodeResourcesFit`, `VolumeRestrictions`, `NodeVolumeLimits`, `VolumeBinding`, `VolumeZone`, `PodTopologySpread`, `InterPodAffinity`, `DynamicResources`, `NodeDeclaredFeatures` |
| Filter | Once per node, parallel | Yes, for this node | As PreFilter, plus `NodeUnschedulable` and `TaintToleration` after `NodeName` |
| PostFilter | Only if no node passed | It can name a node for later | `DynamicResources`, `DefaultPreemption` |
| PreScore | Once per pod | Only by an error | `TaintToleration`, `NodeAffinity`, `NodeResourcesFit`, `VolumeBinding`, `PodTopologySpread`, `InterPodAffinity`, `NodeResourcesBalancedAllocation` |
| Score, NormalizeScore | Once per node, once per plugin | Only by an error | The PreScore plugins, plus `DynamicResources` and `ImageLocality` |
| Reserve, Unreserve | After the pod is assumed | Yes | `VolumeBinding`, `DynamicResources` |
| Permit | End of the scheduling cycle | Yes, or wait | None |
| PreBind | Binding cycle | Yes | `VolumeBinding`, `DynamicResources` |
| Bind | Binding cycle | Yes | `DeferredPodScheduling` (skips ordinary pods), `DefaultBinder` |
| PostBind | After the binding | No | None |

> [!info] Two kinds of work that are not ordinary pods
> **Deferred resizes.** The queue can also hold a pod that is already running, if the kubelet had to defer an in-place resize (gate `InPlacePodVerticalScalingSchedulerPreemption`, beta, on since v1.38). The scheduler evaluates it only against its own node, may preempt for it, and never binds it again. `DeferredPodScheduling` handles this case.
>
> **Pod groups.** With the gate `GenericWorkload` (beta, off by default) one queue entry can be a whole group of pods that is placed together. This adds extension points such as PlacementGenerate and PodGroupPostFilter. See [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]].

## What happens on failure

A plugin returns a status. Two groups matter:

- **Rejected**: `Unschedulable`, `UnschedulableAndUnresolvable` or `Pending`. The pod does not fit now. `UnschedulableAndUnresolvable` adds that evicting other pods from this node would not help either.
- **Error**: something went wrong that should not. No plugin is recorded as the rejector.

The table is derived from `schedule_one.go` and `backend/queue/`. "Pool" is the unschedulable pool. "Pool*" means: the pool, or `backoffQ` if a helpful event arrived during the attempt.

| Stage and outcome | Goes to | Backoff counter | Woken by |
|---|---|---|---|
| PreEnqueue: not successful | Pool, gated | None | Events of the gating plugin, the 5-minute timer |
| No nodes in the cluster | `backoffQ`, error part | Consecutive errors | The end of the backoff |
| PreFilter: rejected | Pool*, after PostFilter has run | Rejections | Events of the rejecting plugins, the timer |
| Filter: every node rejected | Pool*, after PostFilter has run | Rejections | Events of **all** plugins that rejected at least one node, the timer |
| No node left after an extender removed some | Pool*, after PostFilter has run | Rejections | Almost any kind of event, the timer |
| PreFilter, Filter, PreScore or Score: error | `backoffQ`, error part | Consecutive errors | The end of the backoff |
| Reserve or Permit: rejected | Pool*, PostFilter does not run | Rejections | Events of that plugin, the timer |
| Wait for Permit: timed out or denied | Pool* | Rejections | Events of that plugin, the timer |
| PreBind: any failure | `backoffQ`, error part | Consecutive errors | The end of the backoff |
| Bind: any failure | `backoffQ`, error part | Consecutive errors | The end of the backoff |

Reading the table:

- **One Filter error ends the whole cycle**, even if other nodes would have passed. A plugin that cannot decide must not be ignored.
- **From Reserve on, a failure also runs Unreserve and forgets the pod.** If this happens in the binding cycle, the scheduler treats it like the deletion of a pod and wakes other pods that could use the room.
- **Binding is retried inside the attempt first.** `DefaultBinder` tries up to 4 times, about 10, 50 and 250 milliseconds apart, when the API server answers with an internal error or "service unavailable", or refuses the connection.
- **A binding whose answer got lost is not repeated.** Before the pod returns to the queue, the scheduler looks at its informer copy. If the pod already has a node, it stays out of the queue. If the copy is still old, the pod is removed from the queue when the watch catches up. An attempt before that can at worst receive a refusal, because the API server never binds a pod twice.

After a failure the scheduler also does two visible things. It records the event `FailedScheduling`, and it sets the condition `PodScheduled: False` with reason `Unschedulable` for a rejection or `SchedulerError` for an error. Node autoscalers look for reason `Unschedulable` ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

### Why a wake-up is not a promise

An event moves the pod to a queue. The attempt then starts from the beginning with a new snapshot. If another pod was faster, the pod is rejected again and its rejection count goes up. This is correct behaviour: the queue decides *when* to look, only the cycle decides *whether* it fits.

## Nominated nodes

`status.nominatedNodeName` means "the scheduler currently expects this pod on that node". The scheduler sets it in two cases:

1. **After preemption.** Victims need time to terminate, and the pod waits for them.
2. **At the start of a long binding cycle** (gate `NominatedNodeNameForExpectation`, beta, on since v1.35, KEP-5278). Here it does two things. An autoscaler can see that a node which looks empty is about to be used. And after a restart or a change of leader, the new scheduler tries the same node first, so a half-finished volume binding is not wasted.

It is not a guarantee. If the nominated node fails the filters, all nodes are evaluated as usual. After an error, or if preemption cannot help either, the scheduler clears the field.

**Other pods respect the nomination by priority.** When the scheduler checks a node, it adds the pods that are nominated to it and have an *equal or higher* priority than the current pod, and runs the filters. If that passes, it runs them again without the nominated pods. Both runs must pass. The first protects the space of the waiting pod. The second is needed because a rule such as pod affinity might be satisfied only by a pod that is not there yet. A pod with a higher priority than the nominated one ignores the nomination and can take the space.

**Documented:** other components may read the field but should not set it (feature gate page of `NominatedNodeNameForExpectation`).

## How many nodes are looked at

Scoring 5,000 nodes for each pod costs more than it gains. So filtering stops when enough nodes have passed. "Enough" is derived from `numFeasibleNodesToFind` in `pkg/scheduler/algorithm.go`. For n nodes, with whole-number division:

```text
if n < 100:            enough = n
percentage P:          the profile's percentageOfNodesToScore,
                       else the global one
if P is 0 (default):   P = max(50 - n/125, 5)
                       enough = max(n * P / 100, 100)
```

| Nodes | P | n × P / 100 | Stops after |
|---|---|---|---|
| 50 | - | - | 50 (all) |
| 100 | 50 | 50 | 100 (all) |
| 250 | 48 | 120 | 120 |
| 500 | 46 | 230 | 230 |
| 1,000 | 42 | 420 | 420 |
| 3,000 | 26 | 780 | 780 |
| 5,000 | 10 | 500 | 500 |
| 5,625 | 5 | 281 | 281 |
| 6,000 | 5 | 300 | 300 |
| 15,000 | 5 | 750 | 750 |

The source has unit tests for 1,000 nodes (420) and 6,000 nodes (300). I calculated the other rows with the same formula.

Three points are easy to miss:

- **The number counts nodes that *pass*, not nodes that are looked at.** If few nodes fit, the scheduler looks at all of them. The setting saves time only when many nodes fit.
- **The default is not monotonic.** The number peaks at 812 a little below 3,250 nodes, falls to 281 at 5,625, and then rises again. A cluster that grows from 3,000 to 5,600 nodes compares *fewer* candidates per pod.
- **A small percentage has a floor.** With 5% of 1,000 nodes the result would be 50, but the scheduler still looks for 100.

### Which nodes come first

If every search began at the first node, the last nodes would never be used. The scheduler therefore remembers where it stopped, and the next pod starts there. The node list itself alternates between zones: with nodes 1 to 4 in zone 1 and nodes 5 and 6 in zone 2, the order is 1, 5, 2, 6, 3, 4.

### Trading quality for speed

A low value finds a node faster, but the best node may not be among those looked at. **Documented:** do not go below 10% unless throughput is critical and the score does not matter, and leave the default in clusters of several hundred nodes or fewer. If preferences such as spreading or packing matter more than speed, set it to 100, for all pods or in one profile.

> [!warning] Keep the value between 0 and 100
> The documentation says that a value above 100 behaves like 100. The v1.38.0 code rejects it when it validates the configuration, with `not in valid range [0-100]`, and the scheduler does not start. While it is down, no pod is scheduled.

### Reusing results

**Opportunistic batching** (gate `OpportunisticBatching`, beta, on since v1.35, KEP-5598) lets the scheduler reuse the ranking of the previous pod if the next one has the same requirements. The ranking expires after 500 ms. With the default configuration it has no effect: pods that are subject to topology spread constraints do not qualify, and the built-in default constraints apply to all pods. The documentation (Scheduler Performance Tuning) lists what to change, and which pods still do not qualify.

## Configuration and profiles

The scheduler reads a file given with `--config`, kind `KubeSchedulerConfiguration` in `kubescheduler.config.k8s.io/v1`. It is read once, at startup. It is not an object in the API server.

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
clientConnection:
  kubeconfig: /etc/kubernetes/scheduler.conf
leaderElection:
  leaderElect: true
profiles:
  - schedulerName: default-scheduler
  - schedulerName: thorough-scheduler
    percentageOfNodesToScore: 100
```

| Field | Default | Meaning |
|---|---|---|
| `parallelism` | 16 | Workers for filtering and scoring |
| `percentageOfNodesToScore` | 0, the adaptive formula | See above. A profile can override it |
| `podInitialBackoffSeconds` | 1 | First backoff |
| `podMaxBackoffSeconds` | 10 | Longest backoff |
| `clientConnection.qps`, `.burst` | 50, 100 | Client-side limit for requests to the API server |
| `delayCacheUntilActive` | false | If true, standby copies load no data. Saves memory, makes failover slower |
| `extenders` | None | Webhooks, see below |
| `profiles` | One, `default-scheduler` | See below |

A **profile** is a named set of plugins with their arguments. A pod selects one through `spec.schedulerName`. The API server fills in `default-scheduler` if the field is empty, so a profile of that name should always exist. All profiles share one process, one queue and one cache, so they never disagree about free room. That is also why they must all use the same QueueSort plugin.

For each extension point a profile can disable default plugins (`"*"` means all) and enable others. The field `multiPoint` enables or disables a plugin at every point it implements, and all default plugins are enabled in this way. A setting at a specific point wins over `multiPoint`. The rules for ordering, weights and arguments are in [[02 - Scheduler Plugins One by One]].

### More than one scheduler

| Approach | Share queue and cache | Use it for |
|---|---|---|
| Several copies with leader election | Only one is active | Availability |
| Several profiles in one scheduler | Yes | Different rules for different pods |
| Several separate schedulers | No | A scheduler with other code |

Separate schedulers do not see each other's assumed pods. Both can give the last free CPU of a node to different pods, and the API server accepts both bindings, because it checks only the pod and not the node. The kubelet then refuses one of the pods, which ends in phase `Failed` with a reason such as `OutOfcpu`. **Documented:** give each separate scheduler its own set of nodes.

### Plugins or extenders

An **extender** is an HTTP service that the scheduler calls after its own filtering and scoring, and optionally for preemption and binding. It is older than the framework. KEP-624 names its limits: few points where it can act, JSON encoding for every call, no way to learn that a pod was abandoned, and no access to the scheduler's cache. An extender also has no queueing hints, so a pod that it rejects is retried after almost any event. If its filter or bind call fails or times out (5 seconds by default), the attempt fails, unless the extender is marked `ignorable`. A failed scoring call is ignored.

A **plugin** has none of these limits, but it must be compiled into the scheduler. You then build and run your own scheduler image. [[01 - API Aggregation and Other Extension Points]] compares the choices.

## Asynchronous API calls

Binding is in the background, but one API call is still in the foreground: after a failed attempt the scheduling cycle itself writes the pod's status, if the message or the nominated node has changed. While that call runs, no other pod is placed. In a cluster with many unschedulable pods and a slow API server, this limits throughput.

Two gates address this:

| Gate | State in v1.38.0 | Effect |
|---|---|---|
| `SchedulerAsyncPreemption` | Beta, on | The evictions of a preemption run in the background |
| `SchedulerAsyncAPICalls` | Beta, **off** | All status updates and bindings go through an internal call queue that merges or drops outdated calls for the same pod (KEP-5229) |

## Worked examples

> [!info] How these examples were built
> All five are illustrative. Nothing was run on a cluster. The steps, texts and numbers follow from the v1.38.0 source files named above, and the times are invented.

### Example 1: one replica of `web`, from creation to bound

The Deployment `web` in namespace `shop` creates the pod `web-abc` with requests of 100m CPU and 128Mi memory. There are three nodes. Two pass, and one has a taint that the pod does not tolerate.

| Step | Who | What changes |
|---|---|---|
| 1 | ReplicaSet controller | Creates the pod. `spec.nodeName` is empty, `schedulerName` is `default-scheduler` |
| 2 | Event handler | Adds the pod to the queue. The PreEnqueue plugins pass. It is in `activeQ` |
| 3 | Loop | Pops it. Attempt 1. Refreshes the snapshot |
| 4 | PreFilter | `NodeResourcesFit` adds up the requests. Plugins whose feature the pod does not use, such as the volume plugins, return `Skip` |
| 5 | Filter | n is 3 and below 100, so all nodes are checked. `node-c` fails at `TaintToleration`, and no later plugin looks at it |
| 6 | Score | `node-a` and `node-b` are scored. `node-b` has more free room and gets the higher sum |
| 7 | Assume, Reserve | The cache now counts 100m and 128Mi more on `node-b`. No volumes, so nothing to reserve |
| 8 | Permit | No plugin. The binding cycle starts in the background, and the loop takes the next pod |
| 9 | Binding cycle | PreBind has no work, so `nominatedNodeName` is not written |
| 10 | `DefaultBinder` | POST to `/api/v1/namespaces/shop/pods/web-abc/binding` with target `node-b` |
| 11 | API server | Sets `spec.nodeName: node-b` and `PodScheduled: True` |
| 12 | Watch | The scheduler sees the pod with a node and confirms the assumed entry. The kubelet on `node-b` sees it too |

The scheduler made two writes: the binding and the event. If the pod had an unbound claim of a `WaitForFirstConsumer` class, step 9 would add a status patch and the volume writes, and step 10 would wait for the provisioner.

### Example 2: how long does a rejected pod wait?

The pod `big` asks for 4 CPUs. No node has them free. Its first attempt fails at 10:00:00.3.

- Rejection count 1, backoff 1 s, nominal end 10:00:01.3. Cut to the full second: 10:00:01. Released when that second has passed, at **10:00:02**.
- It is in the unschedulable pool. The backoff alone does not start an attempt.

| A pod on a node is deleted at | Where `big` goes | Next attempt |
|---|---|---|
| 10:00:00.9, other pods are waiting in `activeQ` | `backoffQ` | At 10:00:02 it enters `activeQ`, then its turn |
| 10:00:00.9, `activeQ` is empty | `backoffQ` | At once |
| 10:00:45 | `activeQ` | Its turn |
| Never, and nothing else changes | Stays | Checked every 30 s, so between 10:05:00 and about 10:05:30 |

If it is rejected five times, the backoff is 10 s. The formula gives 1 × 2^4 = 16 s, and the maximum is 10 s.

### Example 3: the event in the middle

1. At t = 0 ms, `big` is popped and the snapshot is taken. `node-b` has 3 CPUs free.
2. At t = 2 ms, a pod with 2 CPUs on `node-b` is deleted. The cache now shows 5 free CPUs. The event finds nothing to wake, but `big` is in flight, so the event is stored.
3. At t = 4 ms, filtering ends with no node. It used the snapshot, in which `node-b` had 3.
4. PostFilter runs and finds no pod with a lower priority.
5. The queue replays the stored event. `NodeResourcesFit` rejected `big`, and its hint for "assigned pod deleted" says `Queue`.
6. `big` goes to `backoffQ`, not to the pool. If `activeQ` is empty, the second attempt starts at once and succeeds on `node-b`.

Without step 5, `big` would sit in the pool with a free node available, until the next relevant event or the timer.

### Example 4: reading a FailedScheduling event

This text follows from the format strings in `pkg/scheduler/framework/types.go` and the plugins, for five nodes and a pod with the lowest priority in the cluster:

```text
0/5 nodes are available: 1 node(s) had untolerated taint(s), 4 Insufficient cpu. preemption: 0/5 nodes are available: 1 Preemption is not helpful for scheduling, 4 No preemption victims found for incoming pod.
```

- `0/5`: no node passed, and the cluster has 5 nodes.
- `1 node(s) had untolerated taint(s)`: one node was rejected by `TaintToleration`. It may also lack CPU. You do not see that, because the filters stop at the first rejection. Fixing the taint can reveal the next reason.
- `4 Insufficient cpu`: `NodeResourcesFit` compared requests with allocatable. A plugin can report several reasons for one node, for example CPU and memory, so the numbers can add up to more than 5.
- `preemption:` is the message of PostFilter. The tainted node was `UnschedulableAndUnresolvable`, so evicting pods there cannot help. On the four others there was no pod with a lower priority.

Two other forms:

- **A PreFilter plugin rejected the pod**: its message appears once and without a node count, because it holds for all nodes.
- **`0/1 nodes are available`** in a large cluster: a node *was* chosen, and a Reserve or Permit plugin then refused it. The 1 is that node.

The event text is cut at 1,024 characters. The condition `PodScheduled` has the full message.

### Example 5: what limits a burst of 10,000 pods?

The project's own benchmark fails if the scheduler places fewer than 680 pods per second on average, with 5,000 nodes and 10,000 simple pods (`test/integration/scheduler_perf/misc/performance-config.yaml`). But the benchmark sets the client limit to 5,000 requests per second. The default is 50, with a burst of 100.

Each pod needs one binding request. With the default limit, 10,000 bindings need at least (10,000 - 100) / 50 = **198 seconds**, however fast the algorithm is. Status updates for rejected pods and volume writes use the same limit, so the real time is longer. Events have their own client. This limit is my calculation from the client settings, not a measurement.

The sign for it: `scheduler_scheduling_algorithm_duration_seconds` is low, while `scheduler_goroutines{operation="binding"}` is high.

## Good practice

- **Set requests on every container.** Rule of thumb: the scheduler sees nothing else. Without requests, any node looks big enough. Test: compare the sum of requests on a node with its real usage.
- **Prefer a profile to a second scheduler.** Documented: profiles share the queue and the cache and do not make conflicting decisions.
- **Give separate schedulers separate nodes.** Documented, for the reason shown above.
- **Always keep a profile named `default-scheduler`.** Documented: pods without a `schedulerName` get this name.
- **Leave `percentageOfNodesToScore` alone in clusters of up to several hundred nodes.** Documented: a change is unlikely to make the scheduler noticeably faster.
- **Raise the client limits before you tune the algorithm.** Rule of thumb for clusters that create pods in large bursts: the default of 50 requests per second is often reached first. Raise `qps` and `burst` in steps, and watch the latency of the API server and rejected requests ([[04 - API Priority and Fairness]]).
- **Use a scheduling gate for "not yet".** Rule of thumb: a pod that waits for quota or approval should be gated, not unschedulable. Otherwise an autoscaler may add nodes for it.
- **If you write a plugin, register the right events and test the hints.** Documented: plugins that reject pods should implement `EnqueueExtensions`. An overlooked event shows only as pods that wait 5 minutes.
- **Never do slow work in PreEnqueue, Filter or Score.** Documented for PreEnqueue in the interface comments. For the others it follows from the serial cycle: every millisecond delays all waiting pods. Slow work belongs in PreBind.
- **Alert on symptoms.** Rule of thumb: pending pods in `unschedulable` for longer than your autoscaler needs, a rising number of attempts with result `error`, and no active leader.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Pod `Pending`, no events, no `PodScheduled` condition | No scheduler is leading, or no profile has the pod's `schedulerName` | Check the `kube-scheduler` Lease, then `spec.schedulerName` |
| STATUS `SchedulingGated` | A gate is still present | Find the controller that owns the gate |
| `FailedScheduling`, and the reasons change after each fix | Each node reports only its first failing plugin | Work through the reasons one by one |
| Pod fits now but starts only after about 5 minutes | A plugin missed the event | Check `scheduler_pod_scheduled_after_flush_total` and the hints of custom plugins |
| Condition reason `SchedulerError`, retries every few seconds | An error in a plugin, an extender or an API call | Read the scheduler log. Changes in the cluster will not help |
| `0/1 nodes are available` in a large cluster | A Reserve or Permit plugin refused the chosen node | Read the reason that follows |
| Pods end as `Failed` with `OutOfcpu` or similar | Two schedulers on the same nodes, or pods with a preset `nodeName` | Separate the nodes, or use one scheduler with profiles |
| Bursts are slow, the scheduler's CPU is idle | Client limit, or a slow API server | See example 5 |
| All pods are slow, one plugin takes most of the time | An expensive plugin or a slow extender | `scheduler_plugin_execution_duration_seconds` |
| The scheduler does not start after a configuration change | Validation failed | Read the first log lines. They name the field |
| Pods land on unexpected nodes in a large cluster | Not all nodes were compared | Raise `percentageOfNodesToScore` in a profile and compare |
| A pod is stuck between "node chosen" and "bound" | PreBind waits, usually for a volume | `status.nominatedNodeName` is set. Look at the claim |

### Restart, failover and upgrade

The queue and the cache exist only in memory. When the scheduler loses its Lease, the process exits. The new leader builds everything again from the API server (derived from `cmd/kube-scheduler/app/server.go` and `scheduler.go`):

- All pods without a node enter the queue as new. Their attempts and backoffs start at zero, so expect a wave of attempts and `FailedScheduling` events.
- Assumed pods whose binding was not written are simply unassigned pods again. If `nominatedNodeName` was written, that node is tried first.
- Running pods are not affected.

The time without a scheduler is worked out in [[03 - Cluster Architecture]].

Before you upgrade a scheduler that has custom settings, compare its feature gates and plugin names with the new version. An unknown gate or an invalid configuration stops the start. The file format `v1beta3` was removed in v1.29.

## Debugging

### Is it the queue, the decision or the binding?

```mermaid
flowchart TD
  P["Pod is Pending, spec.nodeName empty"] --> E{"PodScheduled condition?"}
  E -->|"none"| N{"nominatedNodeName set?"}
  E -->|"SchedulingGated"| G["Remove the gate"]
  E -->|"Unschedulable"| F["Read the message: which plugins, how many nodes"]
  E -->|"SchedulerError"| S["Read the scheduler log"]
  N -->|"yes"| B["Binding cycle is waiting: volumes, devices"]
  N -->|"no"| L["No scheduler took it: Lease, schedulerName"]
```

```text
kubectl -n shop describe pod web-abc
kubectl -n shop get pod web-abc -o jsonpath='{.spec.schedulerName}{"\n"}{.status.nominatedNodeName}{"\n"}{.status.conditions}'
kubectl -n shop get events --field-selector involvedObject.name=web-abc
kubectl -n kube-system get lease kube-scheduler -o yaml
kubectl -n kube-system logs -l component=kube-scheduler --tail=200
```

The label in the last line is the one that kubeadm sets. Events disappear after a while ([[03 - Events, Audit Logs and Tracing]]), the condition does not.

### Metrics

The scheduler serves `/metrics` on port 10259 over HTTPS. The caller must be authenticated and authorized. All names start with `scheduler_`.

| Metric | Stability | Question it answers |
|---|---|---|
| `pending_pods{queue}` | Stable | How many pods wait, and where: `active`, `backoff`, `unschedulable`, `gated` |
| `schedule_attempts_total{result}` | Stable | Rejections (`unschedulable`) or errors (`error`)? |
| `scheduling_attempt_duration_seconds` | Stable | How long does one attempt take, with binding? |
| `scheduling_algorithm_duration_seconds` | Beta | How long does only the decision take? |
| `pod_scheduling_sli_duration_seconds` | Beta | How long from the first time in `activeQ` to bound, over all attempts? Time behind a gate is not counted |
| `pod_scheduling_attempts` | Stable | How many attempts did a successful pod need? |
| `queue_incoming_pods_total{queue,event}` | Stable | Which events wake pods? |
| `unschedulable_pods{plugin}` | Beta | Which plugin holds pods back? One pod can count for several |
| `framework_extension_point_duration_seconds` | Stable | Which stage is slow? |
| `plugin_execution_duration_seconds` | Beta | Which plugin is slow? Measured in about 10% of the cycles |
| `goroutines{operation="binding"}` | Beta | How many binding cycles are running? |
| `pod_scheduled_after_flush_total` | Alpha | Are hints missing events? |

How to combine them:

- `active` grows: the scheduler is too slow for the arrival rate. Compare the two duration metrics to see whether deciding or binding is the bottleneck.
- `unschedulable` grows: the scheduler is fine, and the cluster is full or the constraints are too strict. Look at `unschedulable_pods`.
- `backoff` stays high together with `error` attempts: calls fail.

An example for the 99th percentile of the total waiting time:

```text
histogram_quantile(0.99, sum by (le) (rate(scheduler_pod_scheduling_sli_duration_seconds_bucket[5m])))
```

### Logs and dumps

| Verbosity | What it adds |
|---|---|
| `-v=2` | `Successfully bound pod to node` with `evaluatedNodes` and `feasibleNodes`. `Unable to schedule pod; no fit; waiting` |
| `-v=3` | `Pod moved to an internal scheduling queue`, with the queue, the hint and the rejecting plugins |
| `-v=5` | Every decision about an event, such as `Event is not making entity schedulable` |
| `-v=10` | The score of each plugin for each node. Far too much for a busy cluster |

The signal `SIGUSR2` makes the scheduler write its cache and queue to its log, and compare them with the informer data (`pkg/scheduler/backend/cache/debugger/`). Use it when the scheduler seems to believe something wrong about a node. The path `/configz` shows the configuration in effect, with all defaults filled in.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Ties between nodes | One of the best nodes is chosen at random (Kubernetes Scheduler) | A random number decides only between nodes that were scored by an extender (`pkg/scheduler/schedule_one.go`, `prioritizeNodes`). Otherwise the place in the sorted structure decides, and that depends on the order in which the nodes passed the filters (`pkg/scheduler/framework/sorted_nodes.go`). Derived | The result is still hard to predict, because the starting node moves and the filters run in parallel. Do not rely on either for spreading |
| `percentageOfNodesToScore` above 100 | Behaves like 100 (Scheduler Performance Tuning) | Rejected, the scheduler does not start (`pkg/scheduler/apis/config/validation/validation.go`) | Use 0 to 100 |
| What the percentage refers to | All nodes in the cluster (Scheduler Performance Tuning) | The nodes that are left after PreFilter has narrowed the list (`pkg/scheduler/algorithm.go`) | Matters only for pods that are tied to a set of node names |
| Example configuration | `kubescheduler.config.k8s.io/v1alpha1` with `algorithmSource` (Scheduler Performance Tuning) | Only `v1` is accepted, without that field | Do not copy the example |
| Scheduling Policies | A supported way to configure filtering and scoring (Kubernetes Scheduler) | Removed. The page Scheduling Policies itself says so, since v1.23 | Use profiles |
| `SchedulerAsyncAPICalls` | Beta, default true (feature gate page) | Beta, default **false** (`pkg/features/kube_features.go`) | Status updates still block the cycle by default |
| `SchedulerQueueingHints` | Listed as a feature gate (Scheduling Framework) | The gate no longer exists | Always on. Remove the gate from your flags |
| `status.nominatedNodeName` | "Can be used for external components" (Assigning Pods to Nodes), but "should not set it" (feature gate page) | Honours the value whoever wrote it, by trying that node first | Treat it as read-only. KEP-5278 excludes external use from its goals |
| Volume limit plugins | `EBSLimits`, `GCEPDLimits`, `AzureDiskLimits` are on by default, `CinderLimits` can be enabled (Scheduler Configuration) | These names are invalid in a `v1` configuration (`validation.go`) | Enabling one stops the scheduler. `NodeVolumeLimits` does the work |

## Checklist

- [ ] I can name the three waiting places of the queue and say what moves a pod out of each.
- [ ] I know whether a pod was rejected or hit an error, and what that means for its next attempt.
- [ ] I can list the extension points in order and say which half of the attempt each belongs to.
- [ ] I know why a pod is assumed before it is bound, and who cannot see it.
- [ ] I can calculate how many nodes my cluster compares per pod.
- [ ] I can read each part of a `FailedScheduling` message.
- [ ] Every pod in my cluster uses a `schedulerName` that is served, and a profile `default-scheduler` exists.
- [ ] Separate schedulers, if I have any, work on separate nodes.
- [ ] I watch pending pods by queue, attempts by result, and the scheduler's Lease.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Find the wake-up.** Create a pod that asks for more CPU than any node has free. Observe its events for a while. Then free enough room, and measure how long the pod needs to get a node. Explain the time with the backoff table.
2. **Compare three kinds of waiting.** Create one pod that is unschedulable, one with a scheduling gate, and one with a `schedulerName` that nobody serves. Compare their STATUS, conditions, events, and the metric for pending pods.
3. **Reveal hidden reasons.** Create a pod that violates two constraints on the same node, for example a taint and a CPU request. Observe which reason you see, fix it, and observe what comes next.
4. **Lose the scheduler.** Stop the scheduler, create a few pods, and start it again. Observe the attempts and the order in which the pods are placed.

## Sources

Kubernetes documentation, kubernetes.io, source of 2026-12-27:

- Kubernetes Scheduler: `/docs/concepts/scheduling-eviction/kube-scheduler/`
- Scheduling Framework: `/docs/concepts/scheduling-eviction/scheduling-framework/`
- Scheduler Performance Tuning: `/docs/concepts/scheduling-eviction/scheduler-perf-tuning/`
- Scheduler Configuration: `/docs/reference/scheduling/config/`
- kube-scheduler Configuration (v1): `/docs/reference/config-api/kube-scheduler-config.v1/`
- Scheduling Policies: `/docs/reference/scheduling/policies/`
- Pod Scheduling Readiness: `/docs/concepts/scheduling-eviction/pod-scheduling-readiness/`
- Running multiple schedulers: `/docs/concepts/scheduling-eviction/running-multiple-schedulers/`
- Configure Multiple Schedulers: `/docs/tasks/extend-kubernetes/configure-multiple-schedulers/`
- Assigning Pods to Nodes: `/docs/concepts/scheduling-eviction/assign-pod-node/`
- Pod Priority and Preemption: `/docs/concepts/scheduling-eviction/pod-priority-preemption/`
- PodGroup Scheduling: `/docs/concepts/scheduling-eviction/podgroup-scheduling/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`
- Kubernetes Metrics Reference: `/docs/reference/instrumentation/metrics/`

Kubernetes Enhancement Proposals:

- KEP-624: Scheduling Framework
- KEP-3521: Pod Scheduling Readiness
- KEP-4247: Per-plugin callback functions for efficient requeueing in the scheduling queue
- KEP-4832: Asynchronous Preemption
- KEP-5142: Pop pod from backoffQ when activeQ is empty
- KEP-5229: Asynchronous API calls during scheduling
- KEP-5278: Nominated node name for an expected pod placement
- KEP-5598: Opportunistic batching
- KEP-6132: PreQueueingHint Extension Point for Scheduler Event Processing

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/scheduler/schedule_one.go`, `algorithm.go`, `scheduler.go`, `eventhandlers.go`, `extender.go`
- `pkg/scheduler/backend/queue/scheduling_queue.go`, `active_queue.go`, `backoff_queue.go`, `unschedulable_entities.go`, `nominator.go`
- `pkg/scheduler/backend/cache/cache.go`, `interface.go`, `node_tree.go`, `debugger/`
- `pkg/scheduler/framework/runtime/framework.go`, `waiting_pods_map.go`, `batch.go`
- `pkg/scheduler/framework/types.go`, `events.go`, `sorted_nodes.go`, `preemption/preemption.go`, `plugins/`
- `pkg/scheduler/apis/config/v1/defaults.go`, `default_plugins.go`, `pkg/scheduler/apis/config/validation/validation.go`
- `pkg/scheduler/metrics/metrics.go`, `pkg/scheduler/util/utils.go`
- `staging/src/k8s.io/kube-scheduler/framework/interface.go`, `types.go`, `staging/src/k8s.io/kube-scheduler/config/v1/types.go`
- `cmd/kube-scheduler/app/server.go`, `cmd/kube-scheduler/app/options/`
- `pkg/registry/core/pod/storage/storage.go` (binding), `pkg/registry/core/pod/strategy.go` (the `SchedulingGated` condition), `pkg/kubelet/lifecycle/predicate.go` (rejection by the kubelet)
- `pkg/features/kube_features.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`
- `test/integration/scheduler_perf/` (benchmark)

## Self-check questions

1. Why may binding cycles run in parallel while scheduling cycles may not?
2. A pod was rejected 40 seconds ago for the first time. Now a node is added that fits. How long is its remaining backoff, and which queue does it enter?
3. Two pods fail. One gets `Unschedulable` from a Filter plugin, the other fails in PreBind. What will cause the next attempt of each?
4. A cluster has 2,000 nodes and default settings. How many nodes that pass does the scheduler look for? What if only 50 nodes pass?
5. The event says `0/20 nodes are available: 20 node(s) didn't match Pod's node affinity/selector`. You correct the node labels, and the next event says `20 Insufficient memory`. Why was that not reported at first?
6. An autoscaler removes a node although the scheduler has just chosen it for a pod that is waiting for its volume. Which mechanism is meant to prevent this, and for which pods is it not used?
7. You run a second scheduler with its own name on the same nodes. What can go wrong, and who notices?
8. A pod has two scheduling gates, and a controller removes one. Does the scheduler try the pod?

> [!success]- Answers
> 1. The decision must be serial, so that two pods cannot take the same room. After the decision the room is reserved in the cache, so the slow writing no longer conflicts with other decisions.
> 2. None. The first backoff is 1 second and started when the pod returned to the queue. The pod goes directly to `activeQ`, if a rejecting plugin's hint says `Queue`.
> 3. The first waits for an event that its rejecting plugins care about, or for the 5-minute timer. The second is retried when its backoff ends, whatever happens in the cluster.
> 4. P = 50 - 2000/125 = 34, so 2000 × 34 / 100 = 680. If only 50 pass, the scheduler checks all 2,000 nodes and scores the 50.
> 5. The filters stop at the first plugin that rejects a node, and `NodeAffinity` runs before `NodeResourcesFit`. The memory problem existed all the time, but no plugin had looked at it.
> 6. The scheduler writes `status.nominatedNodeName` at the start of the binding cycle, and the autoscaler can read it. It is not written for pods without PreBind work and without a wait at Permit, because they are bound almost at once.
> 7. Neither sees what the other has assumed, so both can fill the same room. The API server accepts both bindings. The kubelet notices and rejects a pod, which ends as `Failed`, for example with `OutOfcpu`.
> 8. No. Only the removal of the last gate counts as a relevant event, and PreEnqueue would reject the pod anyway.

**Next:** [[02 - Scheduler Plugins One by One]]
