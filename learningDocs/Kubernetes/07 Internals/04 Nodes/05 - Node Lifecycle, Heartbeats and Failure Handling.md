#kubernetes #internals #operations

# Node Lifecycle, Heartbeats and Failure Handling

> [!abstract] What you will learn
> - How a Node object comes into being, who writes each of its fields and conditions, and what the kubelet may not change.
> - What the two heartbeats are, which one keeps a node alive in the eyes of the control plane, and why the controller trusts only its own clock.
> - What `monitorNodeHealth` does every 5 seconds, and how a silent node ends up with changed conditions, two taints and pods that are not ready.
> - How eviction timers start, stop and survive, and how the zone states slow down or stop evictions when many nodes fail together.
> - What removes the pods of a dead node: the kubelet, the pod garbage collector, the cloud controller or you.
> - Five failures worked out second by second: power loss, a stopped kubelet, a partitioned node, a failed zone, and a control plane outage.
> - Which timers you can change, what each change costs, and when to replace a node and not repair it.

## Summary

The control plane never looks at a node. It only sees what the kubelet writes to the API: a small Lease every 10 seconds, and a Node status when something has changed. Everything in this file follows from that. When the writing stops, the control plane knows one thing, that it has heard nothing. It does not know whether the machine is dead, the kubelet has crashed, or a cable is broken.

Several controllers then act one after the other, each on its own evidence and with its own timer:

| Step | Component | Evidence | What it writes | Default time after a power loss |
|---|---|---|---|---|
| 1 | Node lifecycle controller | No heartbeat seen for 50 s | Conditions `Unknown`, pods `Ready: False`, taints `unreachable` with `NoSchedule` and `NoExecute` | 40 to 60 s |
| 2 | Taint eviction controller | The `NoExecute` taint, and the pod's toleration of 300 s | DELETE of each pod | 340 to 360 s |
| 3 | The pod's owner | Pod is terminating or gone | A replacement pod | Deployment: at once. StatefulSet: only when the old Pod object is gone |
| 4 | Pod garbage collector | The Node object is gone, or you set the out-of-service taint | Force delete of the pods | Never by itself |
| 5 | Attach-detach controller | No pod wants the volume on that node | Detach | Never by itself, if the pod was running |

Steps 1 to 3 are automatic. Steps 4 and 5 need somebody who *knows* that the machine is off. This can be a person, or a cloud API that says that the machine no longer exists. This boundary is deliberate. Marking a node and starting another copy of a stateless pod is safe even if the guess is wrong. Freeing a name or a disk is not.

> [!info] What this file follows
> It describes Kubernetes v1.38.0. Unless a claim names a documentation page or an enhancement proposal (KEP), it is derived from the source paths given beside it. Times and ranges are my calculations from the defaults. Where the documentation says something different, the table near the end lists it.

The kubelet's own side (how it computes its status, how it stops pods) is in [[01 - The Kubelet - Architecture and the Sync Loop]] and [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

### Terms used here

| Term | Meaning |
|---|---|
| Lease | A small API object with a `renewTime`. Each node has one in the namespace `kube-node-lease` |
| Heartbeat | Any write by the kubelet that shows it is alive: a Lease renewal or a Node status update |
| Taint, toleration | A mark on a node that repels pods, and a pod's permission to ignore it ([[03 - Placement - Affinity, Taints and Topology Spread]]) |
| Zone | Nodes with the same region and zone labels (`topology.kubernetes.io/region` and `/zone`). Nodes without these labels form one zone together (`GetZoneKey`) |
| Fencing | Making sure by force that a machine cannot act any more, for example by switching off its power |
| CCM | Cloud controller manager, the component that talks to a cloud provider's API |

## Joining: how a Node object is created

### The kubelet registers itself

With `registerNode: true` (the default), the kubelet creates its own Node object. `registerWithAPIServer` in `pkg/kubelet/kubelet_node_status.go` builds the object with `initialNode` and sends a CREATE. If this fails, it tries again after 200 ms, then doubles the wait up to 7 s, and never gives up.

`initialNode` fills in:

| Part | Content | Later changes |
|---|---|---|
| Labels | `kubernetes.io/hostname`, `kubernetes.io/os`, `kubernetes.io/arch`, the two old `beta.kubernetes.io` names of the last two, and `--node-labels` | On a restart only a fixed list of default labels is reconciled (`updateDefaultLabels`) |
| `spec.taints` | `registerWithTaints`, and `node.cloudprovider.kubernetes.io/uninitialized:NoSchedule` with `--cloud-provider=external` | Not touched again by the kubelet |
| `spec.providerID` | If configured | Cannot be changed once it is set (validation) |
| Annotation | `volumes.kubernetes.io/controller-managed-attach-detach: "true"` | Reconciled on a restart |
| `status` | Everything that the periodic status update writes, including the conditions | Every update |

If the object exists already, the kubelet reads it and reconciles only the parts named above. So registering is also what happens after every reboot, and a node that comes back under its old name gets its old object, with the labels and taints it had.

> [!warning] A running kubelet does not register twice
> `registrationCompleted` is set after the first success and never reset. If someone deletes the Node object while the kubelet runs, the kubelet logs errors and does not create it again. Its Lease does not come back either, because each new Lease needs the UID of the Node as its owner (`SetNodeOwnerFunc`). The node returns only after a restart of the kubelet. Meanwhile the pods are force deleted, as described below.

### What the API server adds

On the CREATE, the admission plugin `TaintNodesByCondition` (on by default) adds `node.kubernetes.io/not-ready:NoSchedule`. Its source comment gives the reason: the node lifecycle controller would add this taint a little later, and in between the scheduler could place pods on a node that is not ready. The controller removes the taint when the node becomes ready.

### What the kubelet may not do

A stolen kubelet credential should not be able to attract other people's pods. The admission plugin `NodeRestriction` therefore checks every write that comes from a node identity (`admitNode` in `plugin/pkg/admission/noderestriction/admission.go`):

- only its own Node object;
- no change of taints on an existing object, and no change of owner references;
- no labels under `node-restriction.kubernetes.io/`, and in the `kubernetes.io` and `k8s.io` domains only a known list plus the prefixes for `kubelet` and `node`.

It is not in the API server's default set of plugins (kubeadm turns it on). [[03 - Authorization and RBAC]] and [[01 - The Kubernetes Threat Model and Attack Paths]] discuss it further.

This has a consequence for operations. A kubelet can declare a taint only at birth. All later taints come from the control plane or from you.

### Until the node is usable

| Taint at birth | Removed by | When |
|---|---|---|
| `node.kubernetes.io/not-ready:NoSchedule` | Node lifecycle controller | Condition `Ready` is `True`, which needs a working runtime and pod network |
| `node.cloudprovider.kubernetes.io/uninitialized:NoSchedule` | Cloud node controller (`syncNode`) | It has written provider ID, addresses, zone, region and instance type |
| `node.kubernetes.io/network-unavailable:NoSchedule`, if it appears | Node lifecycle controller | The route controller has set the condition `NetworkUnavailable` to `False` |

A new node that waits longer for its network plugin also gets `not-ready:NoExecute`, like any other node that is not ready. A network plugin's DaemonSet needs a toleration for the `NoSchedule` taint, as [[06 - DaemonSets]] explains.

A Node object can also be created by hand, with `--register-node=false` on the kubelet. If no status ever arrives, there is no `Ready` condition. For this case the controller uses the **startup grace period**: `--node-startup-grace-period`, 60 s from the object's creation. Then it writes all conditions as `Unknown` with the reason `NodeStatusNeverUpdated`. For a node that registers itself this rarely matters, because the kubelet sends its conditions with the CREATE.

## The Node object: who writes what

| Field | Writer | Remark |
|---|---|---|
| `metadata.labels` | Kubelet at registration, cloud node controller, you | |
| `spec.podCIDRs` | Node IPAM controller, if it is used | Cannot be changed once set |
| `spec.unschedulable` | You, `kubectl cordon`, autoscalers | |
| `spec.taints` | Node lifecycle controller, cloud controllers, you | One list with several writers. The controllers send a patch with the `resourceVersion` they read, so a conflict is noticed and retried (`PatchNodeTaints`) |
| `status.conditions` | See the next table | |
| `status.capacity`, `allocatable`, `nodeInfo`, `images` | Kubelet | |
| `status.addresses` | Kubelet, or the cloud node controller with an external provider | |
| `status.volumesInUse` | Kubelet | "Do not detach these" |
| `status.volumesAttached` | Attach-detach controller | "These are attached" |

The setters behind the kubelet's fields are listed in [[01 - The Kubelet - Architecture and the Sync Loop]].

| Condition | Normal value | Written by | If the node goes silent |
|---|---|---|---|
| `Ready` | `True` | Kubelet: `KubeletReady` or `KubeletNotReady` | The node lifecycle controller sets `Unknown` |
| `MemoryPressure`, `DiskPressure`, `PIDPressure` | `False` | Kubelet, from its eviction manager | The node lifecycle controller sets `Unknown` |
| `NetworkUnavailable` | `False` or absent | Route controller of a cloud provider, or a network plugin | **Not changed**: it belongs to the control plane side (source comment) |
| Lifecycle conditions such as `Drained` or `MaintenancePlanned` | Absent | Administrators and tools (`NodeLifecycleConditions`, alpha since v1.37, off) | Not changed. Core controllers do not act on them (documented) |
| Any other type | | For example the node problem detector | Not changed |

Each condition has two times. `lastTransitionTime` moves when the status changes. `lastHeartbeatTime` moves with every status write, so for a healthy, quiet node it can be 5 minutes old. **An old `lastHeartbeatTime` is not a sign of a problem.** Look at the Lease for freshness.

## Heartbeats

| | Lease renewal | Node status update |
|---|---|---|
| Object | Lease in `kube-node-lease`, named like the node | The Node itself, subresource `status` |
| Period | 10 s, plus up to 4% jitter. It is a quarter of `nodeLeaseDurationSeconds` (40) | Computed every 10 s. Written on a change, or after 5 minutes without one |
| On failure | 5 attempts at once, then a retry loop with waits from 200 ms, doubling up to 7 s | 5 attempts, then the next period |
| Says | "The kubelet runs and reaches the API server" | "This is what I see on my node" |

**Why two?** Before KEP-589, the only heartbeat was the Node status, every 10 seconds. Each write stored the whole object again in etcd, often more than 15 kB, and clusters above 2,000 nodes ran into etcd's size limit. The KEP moved the frequent signal to a tiny object and left the news in the large one. It considered Events as a heartbeat, and rejected them, among other reasons because events are best effort and may be dropped.

**Which one does the controller use?** Both, and the newer one counts. `tryUpdateNodeHealth` keeps an entry in memory for each node with a `probeTimestamp`. It sets this to its own current time when it sees either

- a changed `lastHeartbeatTime` in the `Ready` condition, or
- a Lease whose `renewTime` is later than the one it remembered.

It never compares `renewTime` with its own clock. A node with a wrong clock is therefore harmless, as long as the clock moves forward. `leaseDurationSeconds` plays no role in the decision at all.

> [!warning] The Lease alone keeps a node "healthy"
> A source comment says it directly: if a kubelet never posts a status but keeps renewing its Lease, the controller assumes that the node is healthy and takes no action. The Lease proves that the kubelet lives. Whether the node can run pods is only in the condition `Ready`.

## The node lifecycle controller

It runs in kube-controller-manager (`node-lifecycle-controller`, `pkg/controller/nodelifecycle/node_lifecycle_controller.go`). `Run` starts four kinds of loops:

| Loop | Triggered by | Workers | Work |
|---|---|---|---|
| `monitorNodeHealth` | Every 5 s (`--node-monitor-period`) | 8 nodes in parallel | Decides who is silent, sets conditions, marks pods, fills the taint queue, computes zone states |
| `doNoExecuteTaintingPass` | Every 100 ms | 1 | Takes nodes from a rate-limited queue per zone and adds the `NoExecute` taint |
| `doNodeProcessingPassWorker` | Each change of a Node | 8 | Keeps the `NoSchedule` taints equal to the conditions, and repairs the old `beta` labels for operating system and architecture |
| `doPodProcessingWorker` | A pod appears on a node | 4 | Marks the pod not ready if its node is not ready |

It taints and marks. It deletes no pods. Until v1.29 the eviction was part of it. KEP-3902 split it off into the taint eviction controller, so that each can be changed or replaced alone.

### One pass of `monitorNodeHealth`

1. List all nodes from the local cache. For a node it has not seen before, record the event `RegisteredNode` and **remove** any `not-ready:NoExecute` and `unreachable:NoExecute` taint. For a node that is gone, record `RemovingNode` and forget its data.
2. For each node, call `tryUpdateNodeHealth`, with up to 5 attempts 20 ms apart.
   - Update `probeTimestamp`, as described above.
   - If more than the grace period (50 s) has passed since then, set four conditions to `Unknown` and write the status.
3. Act on the result (`processTaintBaseEviction`): put the node into the taint queue, or take it out and remove its `NoExecute` taints if it is ready.
4. If the controller *itself* has just changed `Ready` from `True` to `Unknown`, record the event `NodeNotReady` for the node and set the condition `Ready` of all its pods to `False` (`MarkPodsNotReady`). Failures are remembered and repeated in the next pass.
5. Count healthy and unhealthy nodes per zone and set the eviction rate of each zone (`handleDisruption`).

Step 4 is what protects users. The EndpointSlice controller sees pods that are not ready, and Services stop sending traffic to them. This happens at 40 to 60 s, long before any pod is deleted. Only the condition `Ready` changes. The phase stays `Running` and the container statuses stay as the kubelet left them, which will matter for volumes.

> [!warning] Pods are marked only on the step from `True` to `Unknown`
> The code compares the `Ready` condition before and after its own change. If the kubelet reports `Ready: False` itself, the pods are not marked. That is reasonable: the kubelet lives, and its probes decide. But if such a node dies *afterwards*, the step is from `False` to `Unknown`, and the pods are not marked either. They can stay in the endpoints of a Service until they are deleted. (Derived from the `switch` in `monitorNodeHealth`.)

### How a silent node becomes `Unknown`

| Condition | New reason | New message |
|---|---|---|
| `Ready`, `MemoryPressure`, `DiskPressure`, `PIDPressure`, if present | `NodeStatusUnknown` | `Kubelet stopped posting node status.` |
| The same, if the kubelet never wrote it | `NodeStatusNeverUpdated` | `Kubelet never posted node status.` |

The time between the failure and this write is a range, because three clocks are not synchronised:

```text
earliest = grace period - Lease period             = 50 - 10     = 40 s
latest   = grace period + 2 x node monitor period  = 50 + 5 + 5  = 60 s
```

The earliest case: the node dies just before it would have renewed, so 10 s of the silence are already over. The latest case: the node dies just after a renewal, and the controller sees this renewal up to 5 s later. The pass that finds more than 50 s of silence is then the tenth pass after that one, because the timestamp is set inside a pass and each pass starts 5 s after the previous one has ended. With passes that take milliseconds, this is about 55 s after the failure. Every pass that takes longer adds its own duration, so the second 5 s in the formula is a margin and 60 s is a safe upper figure for a healthy controller, not an exact one (derived from `monitorNodeHealth` and `tryUpdateNodeHealth`). The jitter of the Lease can move the lower end by another 0.4 s.

### Why 50 seconds

The default was 40 s in older versions, and the documentation still has one sentence with that number. The comments beside the default explain the new value: it must be larger than the time in which a client finds out that its HTTP/2 connection is dead. This takes 30 s of silence plus 15 s without an answer to a ping, together 45 s ([[36 - HTTP 2 and HTTP 3]]). Consider a load balancer that fails without closing its connections. Each kubelet needs up to 45 s to notice and to reconnect. With 40 s, healthy nodes would have been marked first.

### The Lease circuit breaker

The controller decides from a cache that a watch keeps up to date. What if the watch is stuck? Then no Lease seems to move, and *all* nodes seem to die together. The gate `NodeControllerLeaseCircuitBreaker` (beta, on since v1.37) covers this case:

1. Before it marks a node, the controller reads the Lease **directly** from the API server.
2. If its `resourceVersion` differs from the one in the controller's memory, the cache is behind. The controller notes the newer version, and skips the health check of *every* node until the cache has caught up.
3. If this read fails for any reason except "not found", it skips this one node in this pass.
4. If the Lease is the same, or does not exist, the node is really silent, and the marking goes on.

The invariant: a node is called dead because of missing heartbeats, never because of a slow controller. The price is one extra GET per silent node in every pass, also after the node has been marked. See the zone example for what this costs in requests.

## From conditions to taints

The scheduler looks at taints, not at conditions. The controller translates (`nodeConditionToTaintKeyStatusMap`):

| Condition and status | Taint key | `NoSchedule` | `NoExecute` |
|---|---|---|---|
| `Ready: False` | `node.kubernetes.io/not-ready` | At once | Rate-limited |
| `Ready: Unknown` | `node.kubernetes.io/unreachable` | At once | Rate-limited |
| `MemoryPressure: True` | `node.kubernetes.io/memory-pressure` | At once | Never |
| `DiskPressure: True` | `node.kubernetes.io/disk-pressure` | At once | Never |
| `PIDPressure: True` | `node.kubernetes.io/pid-pressure` | At once | Never |
| `NetworkUnavailable: True` | `node.kubernetes.io/network-unavailable` | At once | Never |
| `spec.unschedulable: true` (not a condition) | `node.kubernetes.io/unschedulable` | At once | Never |

**`NoSchedule`** taints are a pure function of the object: `doNoScheduleTaintingPass` computes what should be there, compares, and patches the difference. Only the keys in this table are managed. A `NoSchedule` taint with one of these keys that you add by hand is removed again if the condition does not match. Because the pressure conditions become `Unknown` and not `True`, a dead node *loses* its pressure taints and has only `unreachable`.

**`NoExecute`** taints delete pods, so they are slower and more careful. A node in trouble goes into the queue of its zone. `doNoExecuteTaintingPass` takes nodes out at the zone's rate, looks at the condition once more, and adds the taint only if the node is still not ready. The two taints exclude each other. A change from `not-ready` to `unreachable` or back is not rate-limited, because the pods are already counting: the new taint is added first and the old one removed afterwards.

> [!info] Two ways to be not ready
> `Ready: False` is a message *from* the kubelet, for example "the runtime is down". It needs no grace period: the kubelet writes it with its next status, within about 10 s, and the taints follow within 5 s more. `Ready: Unknown` is a conclusion *about* a silent kubelet, and takes 40 to 60 s. From there on the taints and timers are the same. The pods are marked as not ready only in the second case.

### Cordon

`kubectl cordon` patches `spec.unschedulable: true`. The scheduler checks this field directly (plugin `NodeUnschedulable`), so cordon works even before the controller adds the matching taint. Existing pods are not touched. `kubectl drain` is a cordon followed by evictions through the Eviction API, which respects PodDisruptionBudgets ([[10 - Disruptions, Eviction and Graceful Shutdown]]). Taint eviction does not.

## Zones: slowing down when many nodes fail

If one node is silent, the node is probably broken. If most nodes are silent at the same moment, the network or the control plane is probably broken, and moving all pods would turn a fault of the observer into a fault of the applications. The controller therefore looks at each zone as a whole at the end of every pass (`ComputeZoneState`, `handleDisruption`).

| State of a zone | Test | Rate for `NoExecute` taints |
|---|---|---|
| Normal | Neither of the two below | `--node-eviction-rate`: 0.1 per second, one node every 10 s |
| Partial disruption | At least 3 nodes are not ready, **and** they are at least 55% of the zone (`--unhealthy-zone-threshold`) | More than 50 nodes in the zone (`--large-cluster-size-threshold`): `--secondary-node-eviction-rate`, 0.01 per second, one node every 100 s. **50 nodes or fewer: 0, no new evictions** |
| Full disruption | Not one node in the zone is ready | 0.1 per second, the normal rate |
| *All* zones in full disruption | | 0. All `NoExecute` taints of the two kinds are removed again |

```mermaid
flowchart TD
  A["End of a monitoring pass"] --> B{"Is any node ready, in any zone?"}
  B -- "No" --> C["Remove the NoExecute taints, stop all evictions"]
  B -- "Yes" --> D{"For each zone: any node ready?"}
  D -- "No" --> E["Full disruption: 1 node per 10 s"]
  D -- "Yes" --> F{"3 or more not ready, and at least 55%?"}
  F -- "No" --> G["Normal: 1 node per 10 s"]
  F -- "Yes" --> H{"More than 50 nodes in the zone?"}
  H -- "Yes" --> I["Partial, large: 1 node per 100 s"]
  H -- "No" --> J["Partial, small: no new evictions"]
```

**Why does a zone that failed completely get the normal rate, and a zone that failed partly a lower one?** The documentation gives the reason for the first: spreading over zones is meant to let work move when an entire zone goes down. In the partial case, the zone still works in part, so the cause is less clear and more pods could be moved for nothing (my reading).

The details that matter in practice:

- **The rate counts nodes, not pods.** One token taints one node, and all its pods start their timers together. The bucket holds one token, so the first node is tainted at once and the next one 10 s later.
- **"Not ready" includes `Ready: False`**, not only `Unknown`.
- **A lower rate does not stop timers that are running.** A node that already has its taint keeps it, and its pods are deleted after their toleration. Only the state "all zones fully disrupted" takes taints back.
- **`NoSchedule` taints are not limited.** All silent nodes are closed for new pods at once, in every state.
- **After a total outage** the first ready node ends the special state. The controller gives every node a fresh `probeTimestamp`, sets the rate that fits the new state, and puts the nodes that are still not ready into the queue again.
- **The label `node.kubernetes.io/exclude-disruption`** (any value) takes a node out of these counts. It still gets taints. I found it described only in KEP-1143, which recommends it for control plane nodes, and in the entry of a removed feature gate. kubeadm does not set it (`markcontrolplane.go`). The last worked example shows why it can matter.

> [!warning] In a small cluster, evictions may stop when you need them
> Take 5 nodes in one zone. If 2 die, evictions run at the normal rate. If 3 die, that is 60% and at least 3, so the zone is partially disrupted, and with no more than 50 nodes the rate is 0. The pods of the dead nodes are marked as not ready, but they are **not deleted and not replaced**, until nodes return or you remove the Node objects. Only a node that got its taint before the state changed, usually the first one, still loses its pods. The documentation page "Nodes" speaks of a small *cluster*. The code and the description of the flag count the nodes of each zone.

The number of nodes that must be down for partial disruption, for some sizes:

| Nodes in the zone | 3 | 4 | 5 | 6 | 10 | 20 | 50 | 100 |
|---|---|---|---|---|---|---|---|---|
| Not ready for "partial" | not possible | 3 | 3 | 4 | 6 | 11 | 28 | 55 |

With 3 nodes the third failure is already full disruption.

## Taint eviction: the timers

The taint eviction controller (`pkg/controller/tainteviction/taint_eviction.go`) watches nodes and pods. It does not care who added a `NoExecute` taint.

> [!warning] Switching it off: keep the `*`
> The page "Taints and Tolerations" says that `--controllers=-taint-eviction-controller` switches this controller off. In v1.38.0 a list without `*` also switches off every controller that is not named. Use `--controllers=*,-taint-eviction-controller` ([[04 - The Built-in Controllers and the Cloud Controller Manager]]).

When a node gets or changes `NoExecute` taints, `processPodOnNode` decides for each of its pods:

| Tolerations against these taints | Action |
|---|---|
| At least one taint is not tolerated | Delete now |
| All tolerated, and none of the matching tolerations has `tolerationSeconds` | Cancel a running timer. The pod stays |
| All tolerated, some with `tolerationSeconds` | Start a timer with the smallest value among the matching tolerations (one per taint), unless one is running |

**The timer lives in memory only.** It is a Go timer in the leading kube-controller-manager, keyed by namespace and name of the pod. Nothing in the API shows when it will fire. The field `timeAdded` in the taint helps you to estimate it.

What happens to a timer that is running:

| Event | Timer |
|---|---|
| All `NoExecute` taints disappear from the node | Cancelled, event `Cancelling deletion of Pod ...` |
| `not-ready` becomes `unreachable` | Keeps running. The start time and the end time do not change, even if the pod tolerates the new taint for a shorter time |
| You add a toleration without a time limit to the pod | Cancelled only if it stands in the list *before* the one with the time. For each taint, the first matching toleration counts |
| A taint is added that the pod does not tolerate | Replaced by an immediate deletion |
| The Pod object disappears | Cancelled |
| Another kube-controller-manager becomes leader | Lost. The new leader starts from zero |

**The deletion** (`addConditionAndDeletePod`) is a GET, a patch of the status that adds the condition `DisruptionTarget` with reason `DeletionByTaintManager`, and a normal DELETE with the pod's own grace period. It is not a call of the Eviction API, so no PodDisruptionBudget is asked. The event has the reason `TaintManagerEviction` and the text `Marking for deletion Pod <namespace>/<name>`. It is recorded *before* the attempt.

> [!warning] A failed deletion is not queued again
> The controller tries 5 times, 10 ms apart. After that it logs `TaintEvictionController: timed worker failed` and removes the timer. Nothing starts a new one until the node's `NoExecute` taints change, the pod's tolerations change, or a new leader starts. An admission webhook that rejects pod deletions or status patches for a moment can therefore leave a pod on a dead node for good. (Derived from `deletePodHandler` and `getWrappedWorkerFunc`.)

### What a new leader does

A change of leader during a node failure delays recovery in two ways:

- **A node that has just died, still marked `Ready`:** the new leader sees it for the first time and gives it a full 50 s.
- **A node that is `Unknown` already:** in its first pass the new leader removes the `NoExecute` taint of *every* node, because all nodes are new to it (step 1 above). It then puts the silent nodes into the queue again. Each zone gets one node back at once, and one more every 10 s. The toleration starts again from this moment.

So with the default toleration, a kube-controller-manager that changes its leader more often than every 5 minutes never evicts anybody. [[02 - Leader Election and Leases]] explains why leaders change.

### Where the 300 seconds come from

The admission plugin `DefaultTolerationSeconds` (on by default) adds two tolerations to each pod that has none for these keys: `not-ready:NoExecute` and `unreachable:NoExecute`, with 300 s each. The API server flags `--default-not-ready-toleration-seconds` and `--default-unreachable-toleration-seconds` change the value. They act when a pod is created or updated. They are not a property of the controller, so existing pods keep their value.

Pods that are not evicted:

- **DaemonSet pods** tolerate both taints without a time limit. The DaemonSet controller adds this to the template (`AddOrUpdateDaemonPodTolerations`). They stay bound to the dead node, not ready, as long as the Node object exists. Moving them would be pointless.
- **Static pods** tolerate every `NoExecute` taint (`applyDefaults` in `pkg/kubelet/config/common.go`).
- **Pods that you gave a toleration for all taints.** A bare `operator: Exists` also covers a dead node, for ever. This is a common mistake in copied manifests.

### Deleted is not stopped

The DELETE sets `deletionTimestamp`. After that, only the kubelet can finish the job: it stops the containers and then removes the object. If the kubelet is dead, the pod stays `Terminating`.

- A **ReplicaSet** does not count terminating pods, so it creates a replacement in the same moment.
- A **StatefulSet** needs the name, and the name is taken as long as the object exists. This is the promise of at most one pod per identity ([[05 - StatefulSets]]).
- A **Job** depends on its `podReplacementPolicy` ([[07 - Jobs and CronJobs]]).

## The pod garbage collector: deletion without a kubelet

`pkg/controller/podgc/gc_controller.go` runs every 20 s and makes four passes. Two of them concern dead nodes:

| Pass | Acts on | Waiting time |
|---|---|---|
| `gcTerminating` | Pods with a `deletionTimestamp` on a node that is not ready **and** has a taint with the key `node.kubernetes.io/out-of-service`, whatever its effect | 0 to 20 s |
| `gcOrphaned` | Pods bound to a node that does not exist | 40 to 80 s |

Both end in the same action: set the phase to `Failed`, then DELETE with a grace period of 0. The object is gone without the kubelet. The other two passes clean up finished pods above a threshold and terminating pods that never had a node ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]).

The orphan pass is careful, because a missing node may only be missing in the cache. The name goes into quarantine for 40 s, and then a direct GET must confirm that the node does not exist. With rounds every 20 s, the result is 40 s at best and 80 s at worst. Orphans get the condition `DisruptionTarget` with reason `DeletionByPodGC`.

**This pass has no idea whether the machine is off.** Deleting a Node object is a statement by you or by the cloud controller: "this machine is gone, its pods no longer exist".

## Volumes: the last to be released

A volume that only one node can use must be detached from the dead node first. The attach-detach controller detaches only when no pod on that node wants the volume. A pod counts as wanting it until the object is gone, its phase is `Failed` or `Succeeded`, or it is terminating and no container status says "running" (`IsPodTerminated` in `pkg/volume/util/util.go`).

A pod that was running when its node died fulfils none of these. Marking it as not ready changes a condition and not its container statuses, and the DELETE changes neither. So its volume is not detached, and **the known 6-minute timer does not even start**.

| Event | Detach |
|---|---|
| Nothing | Never |
| The pod is force deleted | 6 minutes later, if the node is still not ready (`ReconcilerMaxWaitForUnmountDuration`) |
| The node has the out-of-service taint and the pod is gone | At once |
| The Node object is deleted | At once when the collector has removed the pod, so after 40 to 80 s. `nodeDelete` clears the "mounted" mark |

> [!warning] Do not count on an automatic detach after 6 minutes
> The page "Node Shutdowns" says that Kubernetes force detaches volumes if a pod deletion has not succeeded for 6 minutes and the node is unhealthy. In v1.38.0 this does not happen for a pod whose last known state is running.

The details, and the arithmetic for storage, are in [[03 - CSI and How Storage Drivers Work]] and [[06 - Running Stateful Workloads]].

## When the cloud knows more

With a cloud provider, a second controller looks at the same nodes: `cloud-node-lifecycle-controller` in the CCM (`staging/src/k8s.io/cloud-provider/controllers/nodelifecycle`). It runs every 5 s and asks the provider only about nodes that are **not ready**:

| Answer of the provider | Action | Effect on pods |
|---|---|---|
| The machine does not exist | Event `DeletingNode`, then DELETE of the Node object | Force deleted 40 to 80 s later. Names and volumes become free |
| It exists and is shut down | Taint `node.cloudprovider.kubernetes.io/shutdown:NoSchedule` | None. The normal 300 s apply |
| It exists and runs | Nothing | None |
| The request fails | Nothing, next try in 5 s | None |

When the node is ready again, the shutdown taint is removed.

The difference between the first two rows decides about recovery. **Terminating** a broken cloud machine frees everything within about two minutes. **Stopping** it frees nothing. The cloud API is a trustworthy witness for "this machine is gone". For "stopped" the machine might start again at any moment, with its containers' disks attached.

## The out-of-service taint: when you know more

For a machine that is off and still exists, nobody but you can give the proof. The documented procedure is called non-graceful node shutdown handling (KEP-2268, stable since v1.28, no feature gate any more):

1. **Verify that the machine is off.** Not unreachable, not restarting: off. The documentation demands this.
2. Add the taint:

```text
kubectl taint nodes node-1 node.kubernetes.io/out-of-service=nodeshutdown:NoExecute
```

3. Wait until the pods run elsewhere.
4. Repair the machine, start it, check it, and **remove the taint yourself**. No controller does it.

Three controllers react, each to its own part:

| Controller | Reads | Does |
|---|---|---|
| Taint eviction | Any `NoExecute` taint | Deletes at once all pods without a matching toleration. They are now terminating |
| Pod garbage collector | Taint key, node not ready, pod terminating | Force deletes within 20 s |
| Attach-detach | Taint key only | Detaches without waiting for an unmount |

With the effect `NoSchedule`, which the documentation also allows, the first row drops out. Then only pods that are terminating already are removed.

> [!danger] The taint on a running node can corrupt data
> The attach-detach controller does not check that the node is not ready. It trusts the taint. If the machine still runs behind a broken network, its containers keep writing to a volume that is being attached to another node. KEP-2268 excludes network partitions explicitly, because there is no way to know whether a detach is safe there.

**Why must a human do it?** The KEP says that there is no good way of detecting whether a node is in the middle of restarting. It discusses automatic fencing as an alternative and leaves it for later.

## An announced shutdown

If the kubelet learns about the shutdown first, the whole chain above is unnecessary. With graceful node shutdown (gate `GracefulNodeShutdown`, beta and on, but **inactive until you set the periods in the kubelet configuration**), the control plane sees this:

| Moment | Written by | In the API |
|---|---|---|
| The system announces the shutdown | Kubelet | `Ready: False`, message `node is shutting down`. The Lease continues |
| Right after | Node lifecycle controller | `not-ready:NoSchedule` at once, `not-ready:NoExecute` within about 5 s |
| Each pod has stopped | Kubelet | Phase `Failed`, reason `Terminated`, `DisruptionTarget` with `TerminationByKubelet` |
| At the same time | Owners | Deployment: a replacement. StatefulSet: DELETE of the failed pod, which is immediate for a finished pod, then a new one |
| Power off | | The Lease stops |
| 40 to 60 s later | Node lifecycle controller | `Ready: Unknown`. The taint changes to `unreachable`, timers keep running |

No step waits for a grace period or a toleration. Pods that did not finish in time are in the same position as after a power loss. The configuration is in [[10 - Disruptions, Eviction and Graceful Shutdown]], the implementation in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

## Leaving: removing a node

In the planned case: cordon, drain, wait until the VolumeAttachments of the node are gone, stop the machine, delete the Node object. With a cloud provider, terminating the machine leads to the deletion by itself.

What a DELETE of the Node object sets in motion:

- The Lease and the CSINode object go with it. They have the Node as owner, and the garbage collector removes them.
- The node lifecycle controller forgets the node and records `RemovingNode`.
- The pod garbage collector force deletes the remaining pods after 40 to 80 s.
- If the kubelet still runs, it sees its pods vanish and kills their containers. It does not register again before a restart.

So deleting the Node object of a *healthy* node is a disruption of all its pods without PodDisruptionBudgets. Drain first.

## Problems that `Ready` does not show

`Ready` covers the kubelet, the runtime, the pod network and the storage initialisation. A read-only filesystem, a hung kernel task or failing memory can leave a node `Ready` and useless.

The **node problem detector** (v1.37.0) fills this gap. It is a daemon, usually run as a DaemonSet, that watches a node and reports to the API:

| Part | What it does |
|---|---|
| System log monitor | Matches patterns in the kernel log and other logs, for example `KernelDeadlock` or `ReadonlyFilesystem` |
| Custom plugin monitor | Runs your check scripts |
| Health checker | Checks the kubelet and the runtime. The example configuration sets `--enable-repair=true`, which kills an unhealthy service so that systemd restarts it |
| System stats monitor | Exports metrics |

Temporary problems become Events, permanent ones become Node conditions.

**A new condition alone changes nothing.** The node lifecycle controller translates only the conditions in its own table. `KernelDeadlock: True` gives no taint, so the scheduler continues to use the node. Something else must act on it. The project's documentation calls this a remedy system and names the descheduler, Medik8s and the MachineHealthCheck of Cluster API. The Kubernetes blog introduced the Node Readiness Controller on 2026-02-03, which turns conditions into taints by rules that you write. The project was at version v0.1.1 then.

## Worked examples

> [!info] These examples are illustrative
> They are calculated from the defaults and the source of v1.38.0, plus the assumptions stated in each example. Nothing was run on a cluster. A range shows the earliest and the latest case. Request latencies are left out unless they are the point.

### Example 1: a node loses power

`node-1` runs one pod of the Deployment `web` and the pod `db-0` of a StatefulSet with a volume that only one node can use. The power fails at 0 s. The node is alone in its trouble, so its zone is "normal".

```mermaid
sequenceDiagram
  participant K as "kubelet on node-1"
  participant N as "node lifecycle controller"
  participant T as "taint eviction controller"
  participant O as "ReplicaSet and StatefulSet controllers"
  participant G as "pod garbage collector"
  participant A as "attach-detach controller"
  K->>N: "last Lease renewal"
  Note over K: "0 s: power fails"
  N->>N: "40 to 60 s: conditions Unknown, pods Ready False"
  N->>T: "taint unreachable:NoExecute"
  Note over T: "300 s toleration"
  T->>O: "340 to 360 s: DELETE pods, both Terminating"
  O->>O: "web: new pod at once. db-0: the name is taken"
  Note over O,A: "nothing more happens until someone gives proof"
  G->>O: "after the taint or the Node deletion: force delete"
  O->>O: "new db-0"
  G->>A: "no pod wants the volume: detach"
```

| Event | Calculation | Time | `web` pod | `db-0` pod |
|---|---|---|---|---|
| Last sign of life | | -10 to 0 s | | |
| Conditions `Unknown` | 50 - 10 to 50 + 5 + 5 | 40 to 60 s | `Ready: False`, removed from ready endpoints | The same |
| `unreachable:NoSchedule` | Next change event | The same second | | |
| `unreachable:NoExecute` | + 0 to 0.1 s, the queue is empty | The same second | Timer starts | Timer starts |
| Timer fires | + 300 s | 340 to 360 s | `Terminating` | `Terminating` |
| Replacement created | | 340 to 360 s | **Yes** | **No** |
| Object of the old pod removed | Needs the kubelet or a proof | Never | Harmless | Blocks the name |
| Volume detached | Needs the pod to be gone or finished | Never | | Blocks the replacement |

Between 0 and 40 to 60 s the cluster still believes in the node. Services send it traffic, and the scheduler may even bind new pods to it.

Now the ways out for `db-0`. Someone acts at the time *A*, after checking that the machine is off:

| Action at *A* | Pod object gone | Detach starts |
|---|---|---|
| Out-of-service taint with `NoExecute` | *A* + 0 to 20 s | Right after |
| DELETE of the Node object | *A* + 40 to 80 s | Right after |
| Force delete of the pod only | *A* | *A* + 360 s |
| A CCM finds the machine deleted | (40 to 60) + (0 to 5) + (40 to 80) = 80 to 145 s after the failure | Right after |

*A* can be long before 340 s. With the taint and *A* = 120 s, `db-0` is free at 120 to 140 s, because `NoExecute` without a toleration deletes at once and does not wait for the 300 s. The taint works only when the node is not ready, so *A* must be after the marking at 40 to 60 s.

If the `web` pod had a volume of this kind, its replacement would be created at 340 to 360 s and would then wait for the volume, like `db-0`. The advantage of a Deployment is only the free name.

### Example 2: the kubelet stops, the containers do not

An update breaks the kubelet's configuration at 0 s. The runtime, the containers and kube-proxy continue. For the control plane, this looks exactly like example 1.

| Time | Seen in the API | True on the node |
|---|---|---|
| 40 to 60 s | Node `Unknown`, its pods not ready. New connections go elsewhere | The pods work perfectly |
| **Kubelet repaired at 200 s** | Lease and status arrive within seconds. `Ready: True`. The `NoExecute` taint disappears within 5 s, and the timers are cancelled | No container was restarted |
| 340 to 360 s, **if not repaired** | Pods deleted, `Terminating`. `web` has a replacement | The old containers still run |
| **Kubelet repaired at 3600 s** | The Pod objects disappear after the containers have stopped. Then the StatefulSet creates `db-0` | The kubelet sees `deletionTimestamp`, and stops the pods with their normal grace period |

With the early repair, no pod moved, but the node's pods got no new traffic for about 140 to 160 s, although they were healthy. With the late repair, one more copy of `web` than wanted ran for about 3600 - 350 = 3250 s. It got no traffic through Services, but a queue consumer would have kept consuming. `db-0` never had two copies.

The out-of-service taint would be **wrong** here. The containers are alive and write to the volume.

### Example 3: one node is cut off

A switch port fails at 0 s. Everything on the node runs, but the node reaches nothing outside.

The API shows the same times as in example 1. The differences are on the node:

- The kubelet keeps restarting crashed containers and keeps probing. It does not stop its pods because it is alone. **There is no self-fencing in Kubernetes.** The documentation says that pods scheduled for deletion may continue to run on a partitioned node.
- Local pods still reach each other and the endpoints that kube-proxy knew last.
- If only the way to the control plane is broken, and not the way to the clients or to the storage, the old copies keep serving and writing.

| The port is repaired at | Result |
|---|---|
| 30 s | Normally nothing. The kubelet retries at most every 7 s or so, and its next renewal arrives before 50 s of silence have passed |
| 120 s | Marked for about a minute. Pods become ready again when the kubelet has corrected their status (its status loop runs every 10 s) |
| 1000 s | The kubelet learns that its pods are deleted, and stops them. `web` has moved, `db-0` starts again, perhaps on the same node |
| Never | As in example 1. First cut the machine off for good (power, switch, storage), then use the taint |

If the application may never have two active copies, it needs a mechanism of its own, for example a lease or a fencing token that the storage checks ([[11 - Designing Applications for Kubernetes]]).

### Example 4: a whole zone fails

Three zones, 20 nodes each, 30 pods on each node. Zone C fails at 0 s.

**Marking.** The nodes renewed their Leases at different moments, so they become `Unknown` spread over 40 to 60 s. During this time the state of zone C can change from pass to pass: normal, then partial from the 11th node on (rate 0, because 20 is not more than 50), then full with the 20th (0.1 per second).

**Taints.** Let *D* be the time of the first taint, 40 to 60 s. After that one node follows every 10 s:

```text
node 1:   D
node 2:   D + 10 s
node 20:  D + 19 x 10 s = D + 190 s
```

The short partial state can add roughly 10 to 25 s, because it stops the queue for some passes and the new rate starts with an empty bucket.

**Deletion.** Each node's pods have their own 300 s:

| | First node | Last node |
|---|---|---|
| Tainted | 40 to 60 s | 230 to 250 s |
| Pods deleted, replacements created | 340 to 360 s | **530 to 550 s** |

So the last 30 of the 600 pods are replaced after about 9 minutes, if zones A and B have room. Pods with volumes in zone C cannot move at all.

**The number of requests.** This is the part that is easy to miss. The controller has one client with 20 requests per second and a burst of 30 (`--kube-api-qps`, `--kube-api-burst`). For each silent node it needs at least:

| Request | Number per node |
|---|---|
| GET the Lease (circuit breaker) | 1 |
| Write the Node status | 1 |
| GET and PATCH for the `NoSchedule` taint | 2 |
| Write the status of each pod | 30 |
| **Total** | **34** |

For 20 nodes this makes 680 requests, and (680 - 30) / 20 = **32.5 s**. Each pod also gets an event over the same client, which can double the load. So the last pods of the zone are marked as not ready about half a minute or more after the first ones, and Services send traffic to dead pods in the meantime. Clients with timeouts and retries matter more here than any timer in this file.

**Other outcomes with the same formula** (*n* nodes silent, first taint at *D*):

| Situation | State | Last node tainted at |
|---|---|---|
| 60 nodes in one zone, 20 fail | 33%, normal | *D* + 190 s |
| 20 nodes in the zone, 12 fail | 60%, partial, small | Never |
| 100 nodes in the zone, 60 fail | 60%, partial, large | *D* + 59 x 100 s = about 98 minutes |
| 100 nodes in the zone, all fail, other zones live | Full | *D* + 99 x 10 s = 16.5 minutes |
| One zone, all nodes fail | All zones full | Never |

### Example 5: the control plane is away, the nodes are healthy

All API servers are down from 0 to 600 s.

| Time | What happens |
|---|---|
| 0 s | Lease renewals fail. The kubelets retry, with waits of up to 7 s. Containers run, crashed ones are restarted, traffic flows with the last known endpoints |
| About 12 s | kube-controller-manager cannot renew its own Lease and exits ([[02 - Leader Election and Leases]]) |
| Until 600 s | **Nobody judges the nodes.** No condition changes and no timer runs, because all of this needs the API |
| 600 s | The API is back. The kubelets renew their Leases within about 7 s |
| From about 615 s | A new kube-controller-manager process must see the old leader Lease unchanged for 15 s before it takes over. Then it fills its caches. If the process was crash-looping, its restart delay comes on top |
| First pass | Every node is new. Each gets a fresh 50 s |
| After it | All Leases have moved. No node is marked, **no pod is moved** |

This is the reason for counting from the controller's own observation. A controller that compared `renewTime` with the clock would find every Lease 10 minutes old, and would mark all nodes.

A node that really died at 100 s stays undiscovered until the leader works. With a first pass at 615 s, it is marked at 665 to 670 s, and its pods are deleted at 965 to 970 s.

**The more dangerous variant: the control plane works, but the nodes cannot reach it,** for example because a load balancer failed. Now the controller sees a mass failure. Whether evictions stop depends on who is still ready. Take 3 control plane nodes whose kubelets still reach an API server, and *W* workers that do not, all in one zone:

| Workers cut off | Not ready | State | Evictions |
|---|---|---|---|
| 3 | 3 of 6, 50% | **Normal** | One node per 10 s. All worker pods are deleted after about 6 minutes |
| 10 | 10 of 13, 77% | Partial, small | Stopped, except for a node tainted before the change |
| 100 | 100 of 103, 97% | Partial, large | One node per 100 s |
| Any number, control plane nodes labelled `exclude-disruption` or not registered | 100% | All zones full | Stopped, taints removed |

Three healthy control plane nodes are enough to prevent the special protection for a total outage. The first row is the worst: the workers are healthy, and their pods are deleted although no other node may run them. When the connection returns, the kubelets stop the deleted pods, and the applications start again everywhere at once.

## Tuning the timers

The general form of the numbers above, with grace period *G*, Lease period *L*, monitor period *M*, toleration *S*:

```text
pods not ready:   G - L        to  G + 2M
pods deleted:     G - L + S    to  G + 2M + S      (first node of a zone)
```

| Setting | Where | Default | Lower or shorter means | Cost |
|---|---|---|---|---|
| `tolerationSeconds` for `unreachable` and `not-ready` | Pod | 300 | Faster replacement for this workload. 30 gives 70 to 90 s | Moves pods for short faults. No help for StatefulSets |
| `--default-unreachable-toleration-seconds`, `--default-not-ready-toleration-seconds` | kube-apiserver | 300 | The same for all new pods | A reboot of 2 minutes moves everything |
| `--node-monitor-grace-period` | kube-controller-manager | 50s | Earlier marking, which also takes dead pods out of Services | Below 45 s, a broken HTTP/2 connection marks healthy nodes |
| `--node-monitor-period` | kube-controller-manager | 5s | At most 2 x the difference | More work per second in large clusters |
| `nodeLeaseDurationSeconds` | Kubelet | 40 | Renewals more often (a quarter of it) | More writes: *nodes* / *L* per second |
| `nodeStatusUpdateFrequency` | Kubelet | 10s | `Ready: False` is reported earlier | More CPU on the node. Also set `nodeStatusReportFrequency` |
| `--node-eviction-rate` | kube-controller-manager | 0.1 | *Higher* value: a failed zone moves faster | A larger wave of new pods and image pulls |
| `--unhealthy-zone-threshold`, `--large-cluster-size-threshold`, `--secondary-node-eviction-rate` | kube-controller-manager | 0.55, 50, 0.01 | Decide when evictions slow down or stop | A fault of the observer can move healthy pods |
| `--kube-api-qps`, `--kube-api-burst` | kube-controller-manager | 20, 30 | *Higher* values: mass failures are marked faster | More load on the API server, for all controllers |
| Cycle of the pod garbage collector, quarantine, forced detach | Source code | 20 s, 40 s, 6 min | Cannot be set | `--disable-force-detach-on-timeout` can only switch the last one off |

**Documented** limits for the grace period, from the description of the flag: it must be several times the kubelet's update period, and larger than the sum of the two HTTP/2 timeouts.

> [!warning] A long Lease period makes nodes flap
> The controller does not know `nodeLeaseDurationSeconds`. If you raise it to 240 to save writes, the kubelet renews every 60 s, and the controller marks a healthy node after 50 s of silence, again and again. Keep *L* at a fifth of *G* or less, as in the defaults (**Rule of thumb**: this leaves room for three lost renewals in a row. Test it by blocking a node's API traffic for less than *G*).

The most effective change is usually the first row, for selected stateless workloads:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      tolerations:
        - key: node.kubernetes.io/unreachable
          operator: Exists
          effect: NoExecute
          tolerationSeconds: 60
        - key: node.kubernetes.io/not-ready
          operator: Exists
          effect: NoExecute
          tolerationSeconds: 60
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
```

A replacement now comes after 100 to 120 s. For comparison: three replicas on three nodes lose a third of their capacity for the first 40 to 60 s in every configuration. No timer removes this part. Only spare replicas and clients that retry do.

And a value can be *longer* than 300 s. The documentation suggests it for applications with much local state, which prefer to wait for the node.

## Repair or replace?

The first question is not technical: **can a new node do everything the old one did?** If nodes are built from an image and hold no unique data, replacing is the default. If a node has local volumes, special hardware or a hand-made configuration, repair comes first.

| Situation | Choose | Why |
|---|---|---|
| Cloud machine, network volumes, machine group | Replace: terminate it | The CCM deletes the Node, and all pods and volumes are free after 80 to 145 s |
| Kubelet or runtime crashed, machine reachable | Repair: restart the service | Before about 340 s no pod moves at all |
| Machine off, will return after a repair | Out-of-service taint, then repair, then remove the taint | Workloads recover now. The Node keeps its labels and name |
| Machine lost for good, no CCM | Make sure that it is off, delete the Node object | The declaration "gone" is true |
| Local volumes with the only copy of data | Repair | Replacing loses the data |
| Machine unreachable, state unknown | Neither, until it is fenced | Every shortcut risks two writers |
| The same node fails again and again | Replace, and examine the old one outside the cluster | A flapping node moves pods with every failure |
| Many nodes at once | Neither. Look at the control plane and the network | The nodes are probably innocent |

These are **rules of thumb**, derived from the mechanisms above. Test the path you choose with a planned failure, including the person who must decide.

A replaced node should get a new name. The page "Nodes" explains why: Kubernetes assumes that a node with the same name has the same state. If the name must stay, delete the Node object first and let the new kubelet register.

**Automatic repair** (cloud node pools, Cluster API, node health operators) does the same with timers. Before you switch it on, check three things: how it proves that the machine is off, how many nodes it may touch at once, and what it does when most nodes look broken. An automatic repair without a limit turns a failed load balancer into a cluster without nodes.

## Good practice

- **Spread replicas over nodes and zones, and keep spare capacity.** The first minute after a failure cannot be tuned away. (Rule of thumb. Test it by counting errors while a node is switched off.)
- **Set `tolerationSeconds` per workload,** not for the whole cluster. Stateless pods gain from 30 to 60 s. Stateful ones gain nothing.
- **Configure graceful node shutdown.** **Documented** on the page "Node Shutdowns", which also says that it is inactive until both periods are set. It turns every announced shutdown into a fast, clean move.
- **Write the procedure for a dead node before you need it:** who checks the power, how, and who may set the out-of-service taint. (**Documented** for the check: the page "Node Shutdowns" requires verifying that the node is shut down or powered off before the taint is added.)
- **Set the zone labels.** Without them, the controller treats the whole cluster as one zone. A CCM sets them. On your own hardware, you do.
- **Calculate the partial state for your zones.** In a small cluster, plan for the case that evictions stop.
- **Drain before you delete a Node.** The deletion ignores PodDisruptionBudgets.
- **Alert on the Lease or on `Ready`,** not on `lastHeartbeatTime`.
- **Do not let one component both detect and repair without a limit** on the number of nodes.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Node `NotReady`, condition `Unknown`, message `Kubelet stopped posting node status.` | No heartbeat: machine, kubelet or network | Look at the machine. The API cannot tell you which it is |
| Node `NotReady`, condition `False`, reason `KubeletNotReady` | The kubelet lives and reports a problem | Read the message of the condition |
| Pods `Terminating` for hours on a dead node | Only the kubelet can confirm the stop | Return the node, or prove that it is off and use the taint or delete the Node |
| StatefulSet pod not replaced after 6 minutes | The same. The forced detach timer has not started | The same |
| Pods on a dead node still `Running` and never deleted | The zone is partially disrupted and small, or a toleration without a time, or the deletion failed five times | Compare the zone's nodes with the table above, read the pod's tolerations, read the controller's log |
| Services still send traffic to pods of a dead node | Less than 60 s have passed, or no kube-controller-manager leads, or the node was `Ready: False` before it died | Wait, repair the control plane, or delete the pods |
| Many healthy nodes go `Unknown` and return, all together | Load balancer, API server overload, or a grace period below 45 s | Look for the common path of the kubelets |
| One node flaps | Lease period too long, an overloaded node, a bad cable | Compare `renewTime` with the period of 10 s |
| Node missing, although the kubelet runs | Someone deleted the Node object | Restart the kubelet |
| Node returned, but no pod is scheduled there | Your out-of-service taint or a cordon is still set | Remove it |
| New node keeps `uninitialized` | The CCM does not run or does not find the machine | Look at the CCM's log |
| Dead node still `Ready` after minutes | No leading kube-controller-manager, or the Lease cache is stale and the circuit breaker holds | Look at the leader Lease and the log |
| Volume attached to a node that is off | A pod still wants it | See the table of ways out in example 1 |

## Debugging

Ask in this order: is the *judge* working, what is the *evidence*, what has been *decided*, and what is *waiting*?

```text
# 1. The judge: does a controller manager lead, and is its renewTime fresh?
kubectl -n kube-system get lease kube-controller-manager -o yaml

# 2. The evidence: when did the kubelet speak last?
kubectl -n kube-node-lease get lease node-1 -o jsonpath='{.spec.renewTime}{"\n"}'

# 3. The decision: conditions and taints, with the time each taint was added
kubectl get node node-1 -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason} {.lastTransitionTime}{"\n"}{end}'
kubectl get node node-1 -o jsonpath='{range .spec.taints[*]}{.key}:{.effect} {.timeAdded}{"\n"}{end}'

# 4. What is waiting: pods on the node, and volumes attached to it
kubectl get pods -A --field-selector spec.nodeName=node-1 -o wide
kubectl get volumeattachments -o custom-columns=NAME:.metadata.name,NODE:.spec.nodeName,PV:.spec.source.persistentVolumeName
```

How to read the result:

| Lease | `Ready` | Meaning |
|---|---|---|
| Fresh | `True` | Healthy, as far as the control plane can know |
| Fresh | `False` | The kubelet reports a problem on its node |
| Fresh | `Unknown` | Just recovering, or the kubelet can write Leases but not its status |
| Old | `True` | Less than a minute dead, or nobody is judging |
| Old | `Unknown` | Silent |

If the `NoExecute` taint is missing on an `Unknown` node, the rate limit is at work. If it is present, the pods with the default toleration are deleted about 300 s after `timeAdded`, unless the leader has changed since then.

**Events**

| Object | Reason | Source |
|---|---|---|
| Node | `RegisteredNode`, `RemovingNode`, `NodeNotReady` | `node-controller` |
| Node | `NodeReady`, `NodeNotReady`, `Rebooted`, `Shutdown` | Kubelet |
| Node | `DeletingNode`, `DeletingNodeFailed` | `cloud-node-lifecycle-controller` |
| Pod | `NodeNotReady`, text `Node is not ready` | `node-controller` |
| Pod | `TaintManagerEviction` | `taint-eviction-controller` |

`RegisteredNode` for all nodes at the same time means that a new leader has started. The source of `NodeNotReady` tells you whether the kubelet reported a problem or the controller heard nothing.

**Metrics** of kube-controller-manager:

| Metric | Use |
|---|---|
| `node_collector_unhealthy_nodes_in_zone`, `node_collector_zone_size`, `node_collector_zone_health` (alpha) | The input for the zone state. The state itself is not exported, only logged: `Controller detected that zone is now in new state` |
| `node_collector_evictions_total` (stable) | Nodes that were tainted with `NoExecute`, per zone |
| `node_collector_update_all_nodes_health_duration_seconds` (alpha) | Duration of a pass. If it is above the 5 s period, marking is late |
| `taint_eviction_controller_pod_deletions_total` (alpha) | Pods deleted because of taints |
| `pod_gc_collector_force_delete_pods_total` (alpha), label `reason` | `orphaned` or `out-of-service`: pods removed without their kubelet |

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Forced detach | "Node Shutdowns": after 6 minutes without a successful pod deletion, volumes are force detached if the node is unhealthy | The timer starts only when no pod wants the volume. A terminating pod whose last status is running still wants it (`IsPodTerminated`, `reconciler.go`) | No automatic failover after a power loss |
| Switching off taint eviction | "Taints and Tolerations": set `--controllers=-taint-eviction-controller` | Without `*` in the list, every controller that is not named is off (`IsControllerEnabled`) | Use `*,-taint-eviction-controller`. The documented value stops nearly everything |
| Small clusters | "Nodes": evictions stop if the *cluster* has at most 50 nodes and the fraction is reached | The nodes of the *zone* are counted, and at least 3 must be not ready (`ReducedQPSFunc`, `ComputeZoneState`). The flag descriptions say this too | In a cluster of 120 nodes in 3 zones, each zone is "small" |
| How pods are removed | "Nodes": the node controller triggers API-initiated eviction | The taint eviction controller sends a plain DELETE (`addConditionAndDeletePod`) | PodDisruptionBudgets do not hold it back |
| When taints appear | "Node Status": when `Ready` stays `Unknown` or `False` for longer than the grace period of 50 s | `False` leads to the taints at once. The grace period is only for silence (`processTaintBaseEviction`) | A crashed runtime starts the 300 s earlier than you expect |
| Timeout for a silent node | "Node Status": 50 s in one section, 40 s in the section on heartbeats | 50 s (`config/v1alpha1/defaults.go`) | Calculate with 50 |
| What a Lease proves | "Leases": the control plane uses the timestamp in `renewTime` | It uses its own time at which it saw `renewTime` grow (`tryUpdateNodeHealth`) | Clock differences do no harm |
| Tolerating the out-of-service taint | "Node Shutdowns": pods are force deleted if they have no matching toleration | `gcTerminating` does not look at tolerations. The toleration only prevents the DELETE. A pod that is terminating for another reason is force deleted | A toleration does not protect a pod that is already terminating |
| Shutdown condition | "Node Shutdowns": `reason` is `"node is shutting down"` | The reason is `KubeletNotReady`, and this text is in the message (`ReadyCondition`) | Search in the message |
| Who removes `uninitialized` | "Taints and Tolerations": the kubelet, after a cloud controller has initialised the node | The cloud node controller itself (`syncNode`) | Look into the CCM's log and not the kubelet's |

## Checklist

- [ ] I know from which signal the control plane decides, and that it cannot see the difference between dead, crashed and cut off.
- [ ] Zone labels are set, and I have calculated when my zones count as partially disrupted.
- [ ] Control plane nodes are considered in this calculation.
- [ ] Stateless workloads have a chosen `tolerationSeconds`, not an accidental one.
- [ ] No workload has a toleration for all taints without a reason.
- [ ] Graceful node shutdown is configured and tested.
- [ ] There is a written procedure for "node is gone": verify, fence, taint or delete, remove the taint.
- [ ] The grace period is above 45 s, and the Lease period is at most a fifth of it.
- [ ] Alerts exist for `Ready` not `True`, for pods `Terminating` longer than their grace period, and for a missing kube-controller-manager leader.
- [ ] Automatic repair has an upper limit of nodes.
- [ ] A failure of one node and of one zone has been rehearsed, with measured times.

## Try it yourself

You need a throwaway cluster with at least three worker nodes that you can afford to break.

1. **Measure the range.** Goal: confirm 40 to 60 s. Stop the kubelet on a worker several times, at different moments of its Lease period. Record the last `renewTime` and the `lastTransitionTime` of `Ready`. Compare the distribution with the formula.
2. **Follow a timer.** Goal: see that eviction timers live in memory. Give a pod a toleration of 120 s and stop its node's kubelet. In one run do nothing. In a second run restart kube-controller-manager after 60 s. Observe the taints, their `timeAdded`, and the moment of deletion.
3. **Stop the evictions.** Goal: reach the partial state. Find out how many workers must stop in your cluster, stop them, and observe which nodes have which taints after 10 minutes, and which pods were never deleted.
4. **Two proofs.** Goal: compare the ways out. Switch off the machine of a StatefulSet pod. In one run use the out-of-service taint, in another delete the Node object. Measure the time until the new pod is created, and note what you must do so that the node can return.

## Sources

**Documentation (kubernetes.io, as of 2026-12-27)**

- Nodes: `/docs/concepts/architecture/nodes/`
- Node Status: `/docs/reference/node/node-status/`
- Node lifecycle conditions: `/docs/reference/node/node-lifecycle-conditions/`
- Leases: `/docs/concepts/architecture/leases/`
- Node Shutdowns: `/docs/concepts/cluster-administration/node-shutdown/`
- Taints and Tolerations: `/docs/concepts/scheduling-eviction/taint-and-toleration/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Cloud Controller Manager: `/docs/concepts/architecture/cloud-controller/`
- kube-controller-manager: `/docs/reference/command-line-tools-reference/kube-controller-manager/`
- Monitor Node Health: `/docs/tasks/debug/debug-cluster/monitor-node-health/`
- What Happens After A Node Restart: `/docs/reference/node/what-happens-on-restart/`
- Blog, "Introducing Node Readiness Controller", 2026-02-03

**Enhancement proposals**

- KEP-589 Efficient Node Heartbeat
- KEP-2268 Non graceful shutdown
- KEP-3902 Decouple TaintManager from NodeLifeCycleController
- KEP-2000 Graceful Node Shutdown
- KEP-1143 Appropriate use of node-role labels (the label `exclude-disruption`)
- KEP-5683 Node Lifecycle Conditions

**Source code: the GitHub repository `kubernetes/kubernetes` at tag v1.38.0**

- `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `scheduler/rate_limited_queue.go`, `metrics.go`, `config/v1alpha1/defaults.go`
- `cmd/kube-controller-manager/app/options/nodelifecyclecontroller.go`, `cmd/kube-controller-manager/app/core.go`, `pkg/controller/apis/config/v1alpha1/defaults.go`
- `pkg/controller/util/node/controller_utils.go`, `pkg/controller/controller_utils.go` (taint patches)
- `pkg/controller/tainteviction/taint_eviction.go`, `timed_workers.go`
- `pkg/controller/podgc/gc_controller.go`
- `pkg/controller/volume/attachdetach/reconciler/reconciler.go`, `attach_detach_controller.go`, `pkg/volume/util/util.go`
- `pkg/kubelet/kubelet_node_status.go`, `pkg/kubelet/nodestatus/setters.go`, `pkg/kubelet/util/nodelease.go`, `pkg/kubelet/nodeshutdown/`
- `staging/src/k8s.io/component-helpers/apimachinery/lease/controller.go`, `staging/src/k8s.io/component-helpers/node/topology/helpers.go`
- `staging/src/k8s.io/cloud-provider/controllers/nodelifecycle/node_lifecycle_controller.go`, `controllers/node/node_controller.go`
- `plugin/pkg/admission/defaulttolerationseconds/`, `nodetaint/`, `noderestriction/`
- `pkg/features/kube_features.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

**Other projects**

- The GitHub repository `kubernetes/node-problem-detector` at tag v1.37.0: `README.md`, `config/`, `deployment/`

## Self-check questions

1. A kubelet renews its Lease on time, but its container runtime has crashed. What does the node look like in the API, and which timers run?
2. Why is the time until a dead node is marked a range of 40 to 60 s and not a fixed number?
3. A node is `Unknown` and has `unreachable:NoSchedule`, but not `unreachable:NoExecute`. Name two possible reasons.
4. In a zone with 30 nodes, 20 lose power. After an hour, the pods of 19 of them still exist and are not terminating. Why? What would have happened if all 30 had failed?
5. A node dies, and 4 minutes later kube-controller-manager gets a new leader. When are the node's pods deleted?
6. Why does a Deployment recover from a dead node without help, and a StatefulSet does not? Which invariant is protected?
7. Compare terminating and stopping a broken cloud machine. What does each lead to?
8. A colleague wants to set the out-of-service taint on a node that is unreachable but may still be running. What can go wrong, and what should happen first?

> [!success]- Answers
> 1. `Ready` is `False` with the reason `KubeletNotReady`, not `Unknown`. The grace period plays no role. `not-ready:NoSchedule` follows at once, `not-ready:NoExecute` within about 5 s, and the pods' toleration of 300 s starts. The pods are not marked as not ready by the controller.
> 2. Two periods are not synchronised: the renewal every 10 s and the controller's pass every 5 s. At best 10 s of silence have passed already (50 - 10). At worst the controller sees the last renewal 5 s late, and its check of the 50 s then falls on a later pass: about 55 s with fast passes, with 60 s (2 x 5 s added) as a safe upper figure.
> 3. The zone's rate limit: the node waits in the queue, or the zone is partially disrupted with 50 nodes or fewer and the rate is 0, or all zones are fully disrupted. A second reason is a leader change, after which the taints are removed and added again one by one.
> 4. 20 of 30 are 67% and at least 3, so the zone is partially disrupted. It has no more than 50 nodes, so the rate is 0. One node got its taint before the state changed. If all 30 had failed while another zone was alive, the zone would be fully disrupted and would be evicted at one node per 10 s, in about 5 minutes plus the toleration.
> 5. About 300 s after the new leader has tainted the node again, so roughly 9 minutes after the failure. The old timers are lost. The new leader first removes the `NoExecute` taint and adds it back through the queue.
> 6. The replacement of a Deployment has a new name, and a second copy is acceptable. A StatefulSet promises at most one pod per identity. The name is free only when the old object is gone, and that needs the kubelet's confirmation or a proof that the machine is off.
> 7. Terminated: the provider says that it does not exist, the CCM deletes the Node, and pods and volumes are free after 80 to 145 s. Stopped: the node gets a `NoSchedule` taint, the normal 300 s apply, and StatefulSet pods and volumes stay blocked.
> 8. The attach-detach controller trusts the taint and detaches at once. If the machine runs, two nodes can write to one volume, and two pods with the same identity can be active. First fence the machine: cut its power or its access to storage, and verify it.

**Next:** [[Kubernetes/08 Running Clusters/_landing]]
