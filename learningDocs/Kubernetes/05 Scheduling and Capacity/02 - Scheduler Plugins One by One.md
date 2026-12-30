#kubernetes #scheduling #internals

# Scheduler Plugins One by One

> [!abstract] What you will learn
> - The exact list of plugins compiled into kube-scheduler v1.38.0, which of them run by default, in which order and with which weight.
> - For each plugin: the extension points it implements, what it checks or scores, its arguments, and the text it leaves in a `FailedScheduling` event.
> - Which rejections preemption can cure, and which it cannot.
> - The formulas of `NodeResourcesFit`, `NodeResourcesBalancedAllocation`, `ImageLocality`, `PodTopologySpread` and the others, with worked numbers.
> - How raw scores become 0 to 100, how weights are applied, and why a preference is always relative to the other nodes.
> - One pod scored across three nodes with the default profile, every number shown.
> - How to enable, disable, reorder and configure plugins without losing a default by accident.

## Summary

The scheduler itself knows very little about pods and nodes. It runs a fixed series of steps, called extension points, and plugins do the work at each step. [[01 - The Scheduler - Queue, Cycle and Framework]] explains the steps. This file explains the plugins.

Almost every rule you know as "the scheduler does X" is one plugin:

- A **Filter** plugin answers yes or no for one node. The first "no" ends the check of that node, and its text appears in the event.
- A **Score** plugin gives each remaining node a number. The numbers are brought into the range 0 to 100, multiplied by the weight of the plugin and added up. The node with the highest sum wins.
- A few plugins do something else: order the queue (`PrioritySort`), hold a pod back (`SchedulingGates`), make room (`DefaultPreemption`), bind volumes and devices (`VolumeBinding`, `DynamicResources`), or write the binding (`DefaultBinder`).

Four facts explain most surprises:

1. **Requests count, usage does not.** No default plugin reads CPU or memory metrics.
2. **Scores are relative.** Several plugins stretch their result so that the best node gets 100. A single preference with weight 1 is then worth as much as one with weight 100.
3. **A plugin with nothing to say steps aside.** It returns `Skip` and costs almost nothing, or it gives every node the same number.
4. **Changing one setting can reset another.** If you list a default plugin again without a weight, its weight becomes 1, not its default.

This text describes Kubernetes v1.38.0. Formulas, order and message texts were read in the source of that version. Where I combined several places in the code to reach a conclusion, it says "derived".

## The registry: 24 plugins

`pkg/scheduler/framework/plugins/registry.go` lists the plugins that are compiled in ("in-tree"). There are 24. Being in the registry does not mean being active: the default profile in `pkg/scheduler/apis/config/v1/default_plugins.go` enables 21 of them with the default feature gates. A feature gate is a named switch for a feature that is not yet, or only recently, final.

The table is in the order of the default profile. This is also the order in which Filter plugins look at a node.

| # | Plugin | Weight | Extension points it implements |
|---|---|---|---|
| 1 | `SchedulingGates` | | PreEnqueue |
| 2 | `PrioritySort` | | QueueSort |
| 3 | `NodeName` | | PreFilter, Filter |
| 4 | `NodeUnschedulable` | | Filter |
| 5 | `TaintToleration` | 3 | Filter, PreScore, Score, NormalizeScore |
| 6 | `NodeAffinity` | 2 | PreFilter, Filter, PreScore, Score, NormalizeScore |
| 7 | `NodePorts` | | PreFilter, Filter |
| 8 | `DeferredPodScheduling` | | PreFilter, Filter, Bind |
| 9 | `NodeResourcesFit` | 1 | PreFilter, Filter, PreScore, Score, PlacementScore |
| 10 | `VolumeRestrictions` | | PreFilter, Filter |
| 11 | `NodeVolumeLimits` | | PreFilter, Filter |
| 12 | `VolumeBinding` | 1 | PreFilter, Filter, PreScore, Score, Reserve, PreBind |
| 13 | `VolumeZone` | | PreFilter, Filter |
| 14 | `PodTopologySpread` | 2 | PreFilter, Filter, PreScore, Score, NormalizeScore |
| 15 | `InterPodAffinity` | 2 | PreFilter, Filter, PreScore, Score, NormalizeScore |
| 16 | `DynamicResources` | 2 | PreEnqueue, PreFilter, Filter, PostFilter, PodGroupPostFilter, Score, NormalizeScore, Reserve, PreBind |
| 17 | `DefaultPreemption` | | PreEnqueue, PostFilter, PodGroupPostFilter, Reserve (disabled by default, see its section) |
| 18 | `NodeResourcesBalancedAllocation` | 1 | PreScore, Score |
| 19 | `ImageLocality` | 1 | Score |
| 20 | `DefaultBinder` | | Bind |
| 21 | `NodeDeclaredFeatures` | | PreFilter, Filter |
| - | `GangScheduling` | | PreEnqueue, PlacementFeasible. Only with the gate `GenericWorkload` |
| - | `TopologyPlacementGenerator` | | PlacementGenerate. Only with the gate `TopologyAwareWorkloadScheduling` |
| - | `PodGroupPodsCount` | 1 | PlacementScore. Only with the gate `TopologyAwareWorkloadScheduling` |

`VolumeBinding` has no weight in the default list. The framework turns a missing weight into 1 (`getValidScoreWeights` in `pkg/scheduler/framework/runtime/framework.go`). The sum of the default weights of all nine Score plugins is 15, so no node can score more than 1,500.

The order is a design decision in some places, and the source says why:

- `DynamicResources` stands before `DefaultPreemption`. If a pod does not fit, it is better to release an idle device claim than to evict a pod that is working.
- `DeferredPodScheduling` stands before `NodeResourcesFit`, so that it is recorded as the plugin that rejected the pod, and its own wake-up events apply. It also stands before `DefaultBinder`, so it answers first at Bind (derived).

### Names you may still meet

`EBSLimits`, `GCEPDLimits`, `AzureDiskLimits` and `CinderLimits` are gone. `NodeVolumeLimits` counts volumes for all CSI drivers (Container Storage Interface, the standard for storage plugins). A `v1` configuration that enables one of the four old names is rejected, and the scheduler does not start (`pkg/scheduler/apis/config/validation/validation.go`). `SelectorSpread` is gone too: `PodTopologySpread` does its work.

### The feature gates that change the list

| Gate | Stage in v1.38 | Default | Effect on the plugins |
|---|---|---|---|
| `NodeDeclaredFeatures` | Stable since 1.37, locked | On | Adds `NodeDeclaredFeatures` |
| `InPlacePodVerticalScalingSchedulerPreemption` | Beta since 1.38 | On | Adds `DeferredPodScheduling` |
| `StorageCapacityScoring` | Beta since 1.37 | On | `VolumeBinding` scores nodes |
| `VolumeLimitScaling` | Beta since 1.37 | On | `NodeVolumeLimits` can reject nodes without the CSI driver |
| `GenericWorkload` | Beta since 1.37 | Off | Adds `GangScheduling`, enables Reserve of `DefaultPreemption` |
| `TopologyAwareWorkloadScheduling` | Beta since 1.38 | Off | Adds `TopologyPlacementGenerator` and `PodGroupPodsCount` |
| `TaintTolerationComparisonOperators` | Alpha since 1.35 | Off | Tolerations with numeric operators |
| `InterPodAffinityHostnameFastPath` | Alpha since 1.37 | Off | Cheaper checks for affinity terms per host |

## How to read a plugin

### Two kinds of "no"

A Filter or PreFilter plugin rejects with one of two codes. The difference decides what happens next.

| Code | Meaning | What preemption does with this node |
|---|---|---|
| `Unschedulable` | Not now. Removing pods from the node could help | Looks at it |
| `UnschedulableAndUnresolvable` | Removing pods cannot help | Leaves it out |

A node with too little free CPU gets the first code. A node with a wrong label gets the second: evicting every pod would not change the label. The tables below write **U** and **UU**.

A third possible result is an error. It is not a rejection. It ends the whole attempt, for all nodes, and the pod is retried after its backoff.

### `Skip`

PreFilter runs once per attempt. If it finds that the pod does not use the feature, it returns `Skip`, and the framework leaves out the Filter of that plugin for all nodes. PreScore does the same for Score. In a cluster with thousands of nodes this is what keeps a simple pod cheap: most of the 15 Filter plugins never run for it.

### First failure wins

For one node, the framework stops at the first Filter plugin that says no (`RunFilterPlugins`). A node that is cordoned and also full reports only `node(s) were unschedulable`, because `NodeUnschedulable` stands before `NodeResourcesFit`. Repair that, and the next message appears.

One plugin can still report several reasons for the same node. `NodeResourcesFit` lists every resource that is missing. The counts in an event can therefore add up to more than the number of nodes.

## Plugins that act before and after the node choice

### SchedulingGates

- **Runs at:** PreEnqueue.
- **Does:** keeps the pod out of the active queue while `spec.schedulingGates` is not empty ([[01 - The Scheduler - Queue, Cycle and Framework]]).
- **Message:** `waiting for scheduling gates: [<names>]` (UU).
- **Arguments:** none.

### PrioritySort

- **Runs at:** QueueSort. A profile has exactly one plugin here, and all profiles must use the same one, because there is one queue.
- **Does:** the pod with the higher priority comes first. With equal priority, the one with the older queue timestamp comes first.
- **Message:** none. It cannot reject.
- **Arguments:** none.

### DefaultPreemption

- **Runs at:** PostFilter, when no node passed. Also at PreEnqueue: while the evictions for this pod are still being carried out in the background, the pod is held back.
- **Does:** looks for a node on which removing pods of lower priority would make room. The algorithm is in [[04 - Priority and Preemption]].
- **Messages:** `waiting for the preemption for this pod to be finished` (PreEnqueue, UU). At PostFilter it adds text that begins with `preemption: ` to the end of the `FailedScheduling` event.
- **Arguments:** `minCandidateNodesPercentage` (default 10) and `minCandidateNodesAbsolute` (default 100). They limit how many candidate nodes are simulated.
- **Note:** the Reserve point serves only the preemption of whole pod groups. The default configuration disables it while `GenericWorkload` is off.

### DefaultBinder

- **Runs at:** Bind.
- **Does:** creates a `Binding` with the pod's name, namespace and UID (the unique ID of the object) and the target node. The UID makes sure that a pod which was deleted and created again under the same name is not bound by mistake.
- **Message:** none for a rejection. An API error fails the binding.
- **Arguments:** none. At least one Bind plugin must be enabled.

### DeferredPodScheduling

- **Runs at:** PreFilter, Filter, Bind.
- **Does:** handles pods that already have a node. If the kubelet cannot grant an in-place resize for lack of room, it marks the resize as `Deferred`. The scheduler then evaluates the pod again, on its own node only, and may preempt other pods there. For every other pod this plugin returns `Skip`.
- **At Bind** it does not bind. It sets the pod condition `SchedulerEvaluationCompleted` to `True`, so that the pod is not evaluated again and again.
- **Messages:** `node had resize preemption disabled` (UU), if the node has at least one entry in `spec.podPreemptionPolicy.disableResizePreemption`.
- **Arguments:** none. The documentation says that disabling it at `filter` or `bind` takes the profile out of this function.

For a deferred resize the framework runs only four plugins: `NodeName`, `DeferredPodScheduling`, `NodeResourcesFit` and `DefaultPreemption`. Each of them declares itself relevant for resizes in code. Affinity, taints and spreading are not checked again, because the pod is not moving. See [[08 - Resource Requests, Limits and Quality of Service]] for the resize itself.

## Plugins that only filter

### NodeName

- **Runs at:** PreFilter, Filter.
- **Does:** if `spec.nodeName` is set, only that node passes.
- **Message:** `node(s) didn't match the requested node name` (UU).
- **Arguments:** none.

You will rarely see the message. A pod that is created with `nodeName` normally bypasses the scheduler completely. In v1.38 the plugin matters for deferred resizes.

### NodeUnschedulable

- **Runs at:** Filter.
- **Does:** rejects nodes with `spec.unschedulable: true`, which is what `kubectl cordon` sets. A pod passes if it tolerates the taint `node.kubernetes.io/unschedulable` with effect `NoSchedule`. DaemonSet pods do ([[06 - DaemonSets]]).
- **Message:** `node(s) were unschedulable` (UU).
- **Arguments:** none.

A cordoned node also gets that taint. This plugin runs before `TaintToleration`, so the event shows this message and not the one about taints.

### NodePorts

- **Runs at:** PreFilter, Filter.
- **Does:** checks `hostPort` values against those of the pods on the node. Containers and sidecars (init containers with `restartPolicy: Always`) are counted. Two ports conflict if port number and protocol are equal and the host addresses overlap. An empty address or `0.0.0.0` overlaps with every address.
- **Message:** `node(s) didn't have free ports for the requested pod ports` (U).
- **Arguments:** none.

Despite its name it has nothing to do with Services of type `NodePort`. It knows only what pods declare. A process of the host that occupies the port is invisible to it.

### VolumeRestrictions

- **Runs at:** PreFilter, Filter.
- **Does two things:**
  1. A claim with the access mode `ReadWriteOncePod` may be used by one pod in the whole cluster. If another pod uses it, every node is rejected.
  2. For the old volume types written directly into the pod (`gcePersistentDisk`, `awsElasticBlockStore`, `iscsi`, `rbd`), it prevents two pods on one node from using the same disk. Except for `awsElasticBlockStore`, it is allowed if both mount it read-only.
- **Messages:** `node(s) unavailable due to PersistentVolumeClaim with ReadWriteOncePod access mode already in-use by another pod` (U) and `node(s) had no available disk` (U).
- **Arguments:** none.

The first message is resolvable, because preempting the pod that holds the claim would free it.

### NodeVolumeLimits

- **Runs at:** PreFilter, Filter.
- **Does:** compares the number of attached volumes with the limit that the CSI driver reported in the CSINode object, in `spec.drivers[].allocatable.count`:

```text
volumes of pods on the node + other VolumeAttachments of the node + new volumes of this pod <= limit
```

- Volumes are counted per driver. A volume that several pods share counts once. If the driver reports no limit, there is no limit.
- With `VolumeLimitScaling` it also rejects a node on which the driver is missing, but only if the CSIDriver object sets `spec.preventPodSchedulingIfMissing: true`. The default is false.
- **Messages:** `node(s) exceed max volume count` (U) and `<driver name> CSI driver is not installed on the node` (U).
- **Arguments:** none.

The configuration name is `NodeVolumeLimits`. The Go type is called `CSILimits`. See [[03 - CSI and How Storage Drivers Work]] for where the limit comes from.

### VolumeZone

- **Runs at:** PreFilter, Filter.
- **Does:** compares the zone and region **labels** of the PersistentVolume with those of the node. It looks at `topology.kubernetes.io/zone`, `topology.kubernetes.io/region` and their older `failure-domain.beta.kubernetes.io` names. One label value may hold several zones, separated by `__`.
- **Messages:** `node(s) had no available volume zone` (UU). Problems with the claim itself are found at PreFilter, for example `PersistentVolume had no name` (UU).
- **Arguments:** none.

A node without any of these labels passes. The comment in the source gives the reason: a cluster with a single zone may not label its nodes. Modern volumes state their location in `spec.nodeAffinity` of the PersistentVolume, and `VolumeBinding` checks that.

### NodeDeclaredFeatures

- **Runs at:** PreFilter, Filter.
- **Does:** some fields of a pod work only if the kubelet supports a new feature. The kubelet lists such features in `status.declaredFeatures` of the Node. PreFilter derives from the pod spec which features it needs, and Filter lets only nodes pass that declare all of them. The documented example is a container restart rule with the action `RestartAllContainers`.
- **Message:** `node(s) didn't match Pod's required features` (UU).
- **Arguments:** none.

The purpose is safety during an upgrade. Without it, a pod could land on an older kubelet that ignores the field. When a feature is available everywhere, nodes stop declaring it and the plugin stops asking for it.

## Plugins that filter and score

### TaintToleration (weight 3)

- **Runs at:** Filter, PreScore, Score, NormalizeScore.
- **Filter:** rejects the node if the pod does not tolerate one of its taints with effect `NoSchedule` or `NoExecute`.
- **Message:** `node(s) had untolerated taint(s)` (UU). The text does not name the taint. The log does, at level 4.
- **Score:** the raw value is the number of `PreferNoSchedule` taints that the pod does not tolerate. The result is reversed:

```text
score = 100 - (100 × count / highest count among the nodes)
```

If no node has such a taint, every node gets 100. That adds 300 to every sum and changes nothing.

- **Arguments:** none.

It has the highest default weight. A single `PreferNoSchedule` taint that no other candidate has costs a node 300 points.

### NodeAffinity (weight 2)

- **Runs at:** PreFilter, Filter, PreScore, Score, NormalizeScore.
- **Filter:** the node must match `spec.nodeSelector` and the required terms of `spec.affinity.nodeAffinity`. If the scheduler has an `addedAffinity`, the node must match that as well.
- **PreFilter** has an optimisation. If every required term names nodes through `matchFields` on `metadata.name`, only those nodes are looked at. DaemonSet pods are built this way, so a DaemonSet in a large cluster does not filter every node for every pod.
- **Score:** the raw value is the sum of the `weight` of all preferred terms that match. Then:

```text
score = 100 × sum / highest sum among the nodes
```

- **Messages:**

| Text | Code | Cause |
|---|---|---|
| `node(s) didn't match Pod's node affinity/selector` | UU | The pod's own rules |
| `node(s) didn't match scheduler-enforced node affinity` | UU | `addedAffinity` of the profile |
| `pod affinity terms conflict` | UU | The terms name nodes in a way that no node can satisfy |

- **Argument:** `addedAffinity`, a node affinity that is added to every pod of the profile. Default: none. The configuration reference warns that pods which must run on one particular node, such as DaemonSet pods, can stay unschedulable because of it.

### NodeResourcesFit (weight 1)

- **Runs at:** PreFilter, Filter, PreScore, Score, and PlacementScore for pod groups.
- **Filter:** for each resource, the request of the pod must fit into what is left:

```text
pod request <= node allocatable - sum of the requests of the pods on the node
```

The pod's request is the effective one: the sum of the containers, or the largest init phase if that is higher, or the pod-level request, plus overhead ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]). The number of pods is checked against `allocatable.pods` as well.

- **Messages:**

| Text | Code |
|---|---|
| `Too many pods` | U |
| `Insufficient cpu`, `Insufficient memory`, `Insufficient ephemeral-storage` | U, or UU if the pod asks for more than the node's whole allocatable amount |
| `Insufficient <resource name>`, for example `Insufficient example.com/gpu` | The same rule |

The switch to UU is useful: a pod that asks for 16 CPUs can never fit a node with 8, so preemption does not waste time on it, and no pod is evicted for nothing.

- **Arguments:**

| Field | Default | Meaning |
|---|---|---|
| `ignoredResources` | None | Names of extended resources that Filter does not check |
| `ignoredResourceGroups` | None | The same for everything before the `/`, for example `example.com` |
| `scoringStrategy.type` | `LeastAllocated` | Or `MostAllocated`, `RequestedToCapacityRatio` |
| `scoringStrategy.resources` | `cpu` weight 1, `memory` weight 1 | What to score. Weights from 1 to 100 |
| `scoringStrategy.requestedToCapacityRatio.shape` | None | Needed for the third type only |

If an extended resource is backed by a DeviceClass and the node has no device plugin for it, this plugin leaves the check to `DynamicResources` ([[08 - Devices, GPUs and Dynamic Resource Allocation]]).

#### What goes into the score

Three details matter before any formula:

- `requested` includes the new pod. The question is "how full would the node be afterwards?"
- A container without a CPU request counts as 100m, and one without a memory request as 200Mi. This applies to scoring only, not to Filter. The source gives the reason: otherwise all pods without requests would run to the same node, because they would never make it look fuller. An explicit request of `0` stays 0.
- A resource that the node does not have is left out of the average. An extended resource that the pod does not ask for is left out too.

All divisions are integer divisions. The fraction is cut off.

#### LeastAllocated, the default

```text
per resource:  s = (allocatable - requested) × 100 / allocatable
node:          score = sum(s × weight) / sum(weight)
```

It prefers the emptiest node and so spreads load. If `requested` is larger than `allocatable`, s is 0.

#### MostAllocated

```text
per resource:  s = requested × 100 / allocatable
node:          score = sum(s × weight) / sum(weight)
```

It prefers the fullest node on which the pod still fits. This is bin packing: work is concentrated, and empty nodes can be removed by an autoscaler ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

#### RequestedToCapacityRatio

You draw the curve yourself. `shape` is a list of points, each with a `utilization` from 0 to 100 and a `score` from 0 to 10. The points must be in increasing order of utilization. The scheduler multiplies the scores by 10 and connects the points with straight lines.

```text
per resource:  u = requested × 100 / allocatable        s = shape(u)
node:          score = round( sum(s × weight) / sum(weight) )
```

There is one difference that is easy to miss: a resource with s = 0 is dropped from **both** sums (`requested_to_capacity_ratio.go`). It does not pull the average down. With a curve that ends at 0, a completely full resource is ignored instead of punished. Example 3 below shows how that turns the order around.

#### The three strategies on one node

A node has 4000m CPU and 16Gi of memory allocatable. With the new pod, 3000m and 8Gi are requested. So CPU is at 75% and memory at 50%. The weights are cpu 3, memory 1.

| Strategy | CPU | Memory | Node score |
|---|---|---|---|
| `LeastAllocated` | 25 | 50 | (25×3 + 50×1) / 4 = 31.25, cut to **31** |
| `MostAllocated` | 75 | 50 | (75×3 + 50×1) / 4 = 68.75, cut to **68** |
| `RequestedToCapacityRatio`, points (0, 0) and (100, 10) | 75 | 50 | 68.75, rounded to **69** |
| `RequestedToCapacityRatio`, points (0, 0), (70, 10), (100, 0) | 84 | 71 | (84×3 + 71×1) / 4 = 80.75, rounded to **81** |

The last row describes "fill up to 70%, then stop". For CPU: 100 + (0 - 100) × (75 - 70) / (100 - 70) = 100 - 16 = 84. For memory: 0 + 100 × 50 / 70 = 71.

### PodTopologySpread (weight 2)

- **Runs at:** PreFilter, Filter, PreScore, Score, NormalizeScore.
- **Filter** handles constraints with `whenUnsatisfiable: DoNotSchedule`:

```text
matching pods in the node's domain + 1 (if the pod matches its own selector) - lowest count of any domain <= maxSkew
```

- **Score** handles constraints with `ScheduleAnyway`.
- **Messages:** `node(s) didn't match pod topology spread constraints` (U) and `node(s) didn't match pod topology spread constraints (missing required label)` (UU).
- **Arguments:** `defaultingType` (`System` or `List`, default `System`) and `defaultConstraints` (only with `List`, without a `labelSelector`).

How users write and debug constraints is in [[03 - Placement - Affinity, Taints and Topology Spread]]. Here are the parts that you see only from the scheduler's side.

**Default constraints.** If a pod has no constraints of its own, and a Service, ReplicaSet, StatefulSet or ReplicationController selects it, the plugin acts as if the pod had these two:

| Topology key | `maxSkew` | `whenUnsatisfiable` |
|---|---|---|
| `kubernetes.io/hostname` | 3 | `ScheduleAnyway` |
| `topology.kubernetes.io/zone` | 5 | `ScheduleAnyway` |

The selector is built from those owners. This is why the replicas of an ordinary Deployment tend to spread over nodes and zones although nobody asked for it. It is only a preference. To switch it off, set `defaultingType: List` with an empty list.

The documentation recommends that every node has both labels. Otherwise you should define your own constraints.

**The raw score.** For each constraint:

```text
raw = sum over constraints of ( count × ln(size + 2) + (maxSkew - 1) ),  rounded to a whole number
```

`count` is the number of matching pods in the domain of this node. `size` is the number of domains among the nodes that passed the filters. For the host name, that is the number of those nodes. `ln` is the natural logarithm.

Each part has a purpose, explained in the comments of `scoring.go`. The logarithm gives a topology with many domains (hosts) more weight, because the counts per domain are small there and would disappear beside the zone counts. The term `maxSkew - 1` is equal for all nodes. It makes the relative differences smaller, so a larger `maxSkew` means more tolerance.

**Normalisation.** Fewer pods are better, so the result is turned around:

```text
score = 100 × (highest raw + lowest raw - raw) / highest raw
```

The best node always gets 100. The worst does not get 0, but 100 × lowest / highest. Among all plugins this one is the most moderate.

### InterPodAffinity (weight 2)

- **Runs at:** PreFilter, Filter, PreScore, Score, NormalizeScore.
- **Filter** makes three checks, in this order:

| Check | Message | Code |
|---|---|---|
| Required affinity of the new pod | `node(s) didn't match pod affinity rules` | UU |
| Required anti-affinity of the new pod | `node(s) didn't match pod anti-affinity rules` | U |
| Required anti-affinity of the pods that are already running | `node(s) didn't satisfy existing pods anti-affinity rules` | U |

The third check is why a pod without any rule can be rejected: another pod may refuse its company.

All required affinity terms must be met by one and the same existing pod. If no pod in the cluster matches and the new pod matches its own terms, it may go first. Without this exception, a group that wants to be together could never start.

- **Score:** the raw value of a node is a sum over existing pods. A term counts for every node in the same topology domain as the existing pod.

| Source of the term | Adds |
|---|---|
| Preferred affinity of the new pod, matched by an existing pod | + weight |
| Preferred anti-affinity of the new pod, matched by an existing pod | - weight |
| Required affinity of an existing pod, matched by the new pod | + `hardPodAffinityWeight` |
| Preferred affinity of an existing pod, matched by the new pod | + weight |
| Preferred anti-affinity of an existing pod, matched by the new pod | - weight |

```text
score = 100 × (raw - lowest raw) / (highest raw - lowest raw)
```

If all nodes have the same raw value, all get 0.

- **Arguments:** `hardPodAffinityWeight` (0 to 100, default 1) and `ignorePreferredTermsOfExistingPods` (default false). If the second is true and the new pod has no preferred pod affinity or anti-affinity, scoring is skipped.

This is the most expensive default plugin for pods that use it, because it compares pods with pods. The documentation does not recommend it in clusters larger than several hundred nodes.

### VolumeBinding (weight 1)

- **Runs at:** PreFilter, Filter, PreScore, Score, Reserve, PreBind.
- **PreFilter:** all claims must exist, and claims of classes with immediate binding must be bound.
- **Filter:** for bound claims, the node must match the volume's node affinity. For unbound claims with `WaitForFirstConsumer`, there must be a free matching volume, or the driver must be able to create one that this node can reach. If the driver publishes its capacity in CSIStorageCapacity objects, there must be enough.
- **Reserve and PreBind:** Reserve remembers the choice in memory. PreBind writes it to the API and waits until the volumes are really bound ([[02 - Persistent Volumes, Claims and Storage Classes]]).
- **Messages, all UU:**

| Text | Point |
|---|---|
| `persistentvolumeclaim "<name>" not found` | PreFilter. `VolumeRestrictions` runs first and can report the same text |
| `pod has unbound immediate PersistentVolumeClaims` | PreFilter |
| `waiting for ephemeral volume controller to create the persistentvolumeclaim "<name>"` | PreFilter, normally only for a moment |
| `persistentvolumeclaim "<name>" bound to non-existent persistentvolume "<name>"` | PreFilter |
| `persistentvolumeclaim "<name>" is being deleted` | PreFilter |
| `node(s) didn't match PersistentVolume's node affinity` | Filter |
| `node(s) didn't find available persistent volumes to bind` | Filter |
| `node(s) did not have enough free storage` | Filter |
| `node(s) unavailable due to one or more pvc(s) bound to non-existent pv(s)` | Filter |

- **Arguments:** `bindTimeoutSeconds` (default 600) limits the wait in PreBind. `shape` is the curve for scoring, in the same form as for `RequestedToCapacityRatio`. Its default is score 10 at utilization 0 and score 0 at utilization 100.
- **Score:** utilization is the requested size divided by the capacity, per StorageClass. The results of the classes are averaged and rounded. For volumes that already exist, the capacity is that of the chosen volumes. For volumes to be created, it is the capacity in the CSIStorageCapacity object.

With the default curve, a request of 40Gi against 100Gi of capacity has a utilization of 40 and scores 60. Against 400Gi it has 10 and scores 90. The default therefore prefers the node with more room, which leaves space for a later expansion. That is the first user story of KEP-4049. (A KEP is a Kubernetes Enhancement Proposal, the design document of a feature.) To pack volumes tightly instead, reverse the curve.

A pod without unbound claims gets 0 on every node. The same is true for a driver that does not publish its capacity.

### DynamicResources (weight 2)

- **Runs at:** PreEnqueue, PreFilter, Filter, PostFilter, PodGroupPostFilter, Score, NormalizeScore, Reserve, PreBind.
- **Does:** Dynamic Resource Allocation (DRA), the API for devices such as GPUs (graphics processors). Filter tries to find devices on the node for each ResourceClaim. PreBind writes the allocation into the claim. PostFilter releases a claim that is allocated but idle, if this could make the pod schedulable.
- **Score:** a request may list alternatives in `firstAvailable`, best first. A node where the first alternative was found gets 8 points for that request, the second 7, and so on. The sum is then scaled like that of `NodeAffinity`. Without such lists the score is 0 everywhere.
- **Messages, all UU by default:**

| Text | Meaning |
|---|---|
| `resourceclaim in use` | The claim cannot take another pod |
| `resource claim <name> is in the process of being allocated` | Another pod is just being bound with it |
| `request <name>: device class <name> does not exist` | A typing error, or the driver is not installed |
| `cannot allocate all claims` | No suitable free devices on this node |
| `resourceclaim not available on the node` | The claim is already allocated somewhere else |

- **Arguments:** `filterTimeout` (default 10 s, 0 switches it off) limits the search per node. `bindingTimeout` (default 600 s, at least 1 s) limits the wait in PreBind for devices that must first be made ready.

Everything else about DRA is in [[08 - Devices, GPUs and Dynamic Resource Allocation]].

## Plugins that only score

### NodeResourcesBalancedAllocation (weight 1)

- **Runs at:** PreScore, Score.
- **Does:** prefers the node on which the pod improves the balance between CPU and memory. A node with 95% of its CPU and 20% of its memory reserved has a lot of memory that nobody can use.

```text
b(x)  = (1 - standard deviation of the used fractions) × 100, cut to a whole number
score = 50 + (50 + b(with the pod) - b(without the pod)) / 2
```

For two resources the standard deviation is half of the difference between the two fractions. Every fraction is limited to 1.

- The result lies between 50 and 100. About 75 means that the pod changes nothing. More means that it helps.
- It uses the real requests, not the assumed 100m and 200Mi.
- A pod without CPU and memory requests is skipped. The source refers to issue 129138: such pods do not change the balance and used to collect on one node.
- **Argument:** `resources`, default `cpu` and `memory`. The only valid weight is 1.
- **Message:** none.

### ImageLocality (weight 1)

- **Runs at:** Score.
- **Does:** prefers nodes that already have the images of the pod: init containers, containers and image volumes.

```text
sum   = for each image on this node: size × (nodes that have the image / all nodes)
sum   is limited to the range from 23Mi to 1000Mi × number of images
score = 100 × (sum - 23Mi) / (1000Mi × number of images - 23Mi)
```

The factor for the share of nodes looks strange, because it reduces the value of an image that only one node has. The comment in the source calls the reason the "node heating problem": otherwise all pods of an application would follow the image to the first node. Two consequences, derived from the formula:

- In a cluster of 100 nodes, an image of 2000Mi that is on one node counts as 20Mi. That is below 23Mi, so the score is 0.
- If the image is on every node, all nodes get the same score. The plugin has an effect only in between.

- It compares names as text. A name without a tag gets `:latest`. The source notes that `docker.io/library/test:tag` and `test:tag` are not recognised as the same image.
- It can see only the images in `status.images` of the Node. By default the kubelet reports at most 50 (`nodeStatusMaxImages`).
- **Arguments and messages:** none.

## Plugins for pod groups

These three plugins are off by default. They belong to the scheduling of whole groups of pods, described in [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]].

- **`GangScheduling`** holds a pod back at PreEnqueue until its PodGroup exists and has enough pods (`waiting for <group> to meet its quorum`, UU). At PlacementFeasible it tells the scheduler whether the minimum number can still be reached.
- **`TopologyPlacementGenerator`** divides the nodes into candidate sets, one for each value of the topology key of the group, for example one per rack.
- **`PodGroupPodsCount`** scores such a set by the number of pods of the group that it can hold: 100 × count / highest count. `NodeResourcesFit` scores the same sets, always with `MostAllocated`, but with the resource weights of your configuration.

## From raw scores to a decision

```mermaid
flowchart LR
  A["Score: raw value per plugin and node"] --> B["NormalizeScore: one plugin, all nodes"]
  B --> C{"0 to 100?"}
  C -- "no" --> E["Error, the attempt fails"]
  C -- "yes" --> D["Multiply by the plugin's weight"]
  D --> F["Add up per node"]
  F --> G["Highest sum wins"]
```

Scoring happens only if at least two nodes passed the filters. Each plugin sees all of these nodes when it normalises.

### Five ways to reach 0 to 100

| Method | Plugins | Best node | Worst node | All nodes equal |
|---|---|---|---|---|
| None, the formula already fits | `NodeResourcesFit`, `NodeResourcesBalancedAllocation`, `ImageLocality`, `VolumeBinding` | Its own value | Its own value | Same value |
| Share of the highest | `NodeAffinity`, `DynamicResources` | 100, if any value is above 0 | 100 × raw / highest | 100, or 0 if all are 0 |
| Reversed share of the highest | `TaintToleration` | 100 minus its share | 0 | 0, or 100 if all are 0 |
| Stretched from lowest to highest | `InterPodAffinity` | 100 | 0 | 0 |
| Reversed, softened | `PodTopologySpread` | 100 | 100 × lowest / highest | 100 |

### What follows from this

**A preference has no absolute strength.** If a pod has one preferred node affinity term, the matching nodes have the highest sum by definition. They get 100, times weight 2, so 200 points. It does not matter whether the term has weight 1 or 100. The number only sets the ratio between several terms of the same pod. `InterPodAffinity` behaves in the same way.

**The other candidates change your score.** If a node joins or leaves the set of feasible nodes, the highest and lowest values move, and nodes that did not change get new scores. Example 2 shows it.

**Preferences do not add up to a guarantee.** With the default weights, a matching node affinity (200) loses against one untolerated `PreferNoSchedule` taint (300). If a rule must hold, make it a required rule.

**Resources have a small voice.** `NodeResourcesFit` can contribute at most 100 of 1,500 points. For a pod with preferences, a much emptier node often loses.

**Extenders join at the end.** An extender is an external web service that can also score nodes. Its scores from 0 to 10 are multiplied by its weight and by 10, and added to the sum.

## Configuring plugins

The configuration is a file for the option `--config`. The scheduler reads it at startup ([[01 - The Scheduler - Queue, Cycle and Framework]]). There are two independent places:

- `plugins` decides **where** a plugin runs, in which order and with which weight.
- `pluginConfig` holds its **arguments**. They apply at all points of that plugin.

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: default-scheduler
  - schedulerName: bin-packing
    plugins:
      multiPoint:
        disabled:
          - name: NodeResourcesBalancedAllocation
      score:
        enabled:
          - name: NodeResourcesFit
            weight: 5
    pluginConfig:
      - name: NodeResourcesFit
        args:
          scoringStrategy:
            type: MostAllocated
            resources:
              - name: cpu
                weight: 1
              - name: memory
                weight: 1
```

Pods choose the second profile with `spec.schedulerName: bin-packing`. All others are not affected.

### The rules

All default plugins are enabled through `multiPoint`, which means "at every point that the plugin implements". Your settings are merged with that list (`mergePluginSet` in `default_plugins.go`, `expandMultiPointPlugins` in `framework.go`):

| You write | Result |
|---|---|
| A new plugin in `enabled` | It is added after the defaults |
| A default plugin in `multiPoint.enabled` | It keeps its position, your entry replaces the default one completely, weight included |
| A default plugin in `score.enabled` or another specific point | Your weight counts, and the plugin moves to the front of that point |
| A name in `disabled` of one point | It is off at that point only |
| A name in `multiPoint.disabled` | It is off everywhere, except at points where you enable it explicitly |
| `"*"` in `disabled` of one point | All defaults are off at that point. List the ones you want, in your order |
| Arguments for a plugin | Fields that you leave out get their defaults |

> [!warning] A missing weight is 1
> `TaintToleration` has weight 3 by default. If you list it under `score.enabled` only to change its position and give no weight, it runs with weight 1. Always write the weight.

The order matters for Filter plugins, because the first rejection is the one that is reported. It has no influence on the sum of the scores.

### Disable pairs together

A plugin often prepares data at one point and reads it at the next. If you switch off only the first, the second finds nothing. Derived from the plugin code:

| You disable only | What happens at the next point |
|---|---|
| `preScore` of `TaintToleration`, `PodTopologySpread` or `InterPodAffinity` | Score returns an error. Every pod with two or more feasible nodes fails |
| `preFilter` of `NodePorts`, `NodeResourcesFit`, `VolumeRestrictions`, `VolumeBinding`, `PodTopologySpread`, `InterPodAffinity`, `DynamicResources` or `NodeDeclaredFeatures` | Filter returns an error. Every attempt that reaches it fails |
| `preScore` of `NodeAffinity`, `NodeResourcesFit` or `NodeResourcesBalancedAllocation` | Works, but the data is calculated again for each node |
| `score` of any plugin, but not `preScore` | Works, but the preparation is wasted |

Use `multiPoint.disabled`, or disable both.

### Some useful settings

Prefer an even spread over zones for all pods that define no constraints themselves:

```yaml
pluginConfig:
  - name: PodTopologySpread
    args:
      defaultingType: List
      defaultConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: ScheduleAnyway
```

This **replaces** the two built-in constraints. Spreading over host names ends unless you list it as well.

Keep one profile on a group of nodes, without touching the pods:

```yaml
pluginConfig:
  - name: NodeAffinity
    args:
      addedAffinity:
        requiredDuringSchedulingIgnoredDuringExecution:
          nodeSelectorTerms:
            - matchExpressions:
                - key: pool
                  operator: In
                  values: ["batch"]
```

Anyone who may create pods can choose another `schedulerName`. This is a convenience, not a security boundary.

## Worked examples

> [!info] How these examples were built
> They are illustrative. Nothing was run on a cluster. I chose the nodes and pods, and calculated all scores with the formulas of the v1.38.0 source, including its integer divisions.

### Example 1: one pod, three nodes, the default profile

The Deployment `web` in namespace `shop` has two running replicas. A third pod is scheduled. A Service `web` selects `app: web`. The pod has these rules:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web-c
  namespace: shop
  labels:
    app: web
spec:
  affinity:
    nodeAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 80
          preference:
            matchExpressions:
              - key: disktype
                operator: In
                values: ["ssd"]
        - weight: 20
          preference:
            matchExpressions:
              - key: topology.kubernetes.io/zone
                operator: In
                values: ["zone-2"]
    podAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 50
          podAffinityTerm:
            topologyKey: topology.kubernetes.io/zone
            labelSelector:
              matchLabels:
                app: cache
    podAntiAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 30
          podAffinityTerm:
            topologyKey: kubernetes.io/hostname
            labelSelector:
              matchLabels:
                app: noisy
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      resources:
        requests:
          cpu: 500m
          memory: 1Gi
```

The nodes:

| | `node-a` | `node-b` | `node-c` |
|---|---|---|---|
| Zone | zone-1 | zone-1 | zone-2 |
| Label `disktype` | | `ssd` | |
| Allocatable CPU, memory | 4000m, 16Gi | 4000m, 16Gi | 8000m, 32Gi |
| Requested by its pods | 2000m, 4Gi | 1000m, 8Gi | 4000m, 16Gi |
| Taint | | | `example.com/batch:PreferNoSchedule` |
| `web` pods | 1 | 1 | 0 |
| Other pods in `shop` | `cache` | `noisy` | |
| Has the image (600Mi) | yes | no | no |

All existing pods have CPU and memory requests, and none of them has a rule that matches `app: web`.

**PreFilter and Filter.** The pod has no host port, no claim, no required affinity, no `DoNotSchedule` constraint and no field that needs a declared feature. It is not a resize. All plugins for these return `Skip`. Four Filter plugins really run on each node: `NodeName`, `NodeUnschedulable`, `TaintToleration` (the taint is only `PreferNoSchedule`) and `NodeResourcesFit` (500m and 1Gi fit everywhere). All three nodes pass.

**TaintToleration.** Raw counts 0, 0, 1. The highest is 1. Reversed: 100, 100, 0.

**NodeAffinity.** Raw sums 0, 80, 20. The highest is 80. Scores: 0, 100, 100 × 20 / 80 = 25.

**NodeResourcesFit, LeastAllocated.**

| | `node-a` | `node-b` | `node-c` |
|---|---|---|---|
| CPU with the pod | 2500 of 4000 | 1500 of 4000 | 4500 of 8000 |
| CPU score | 1500 × 100 / 4000 = 37 | 2500 × 100 / 4000 = 62 | 3500 × 100 / 8000 = 43 |
| Memory with the pod | 5 of 16 | 9 of 16 | 17 of 32 |
| Memory score | 1100 / 16 = 68 | 700 / 16 = 43 | 1500 / 32 = 46 |
| Average, cut | 105 / 2 = **52** | 105 / 2 = **52** | 89 / 2 = **44** |

**NodeResourcesBalancedAllocation.**

| | `node-a` | `node-b` | `node-c` |
|---|---|---|---|
| Fractions with the pod | 0.625 and 0.3125 | 0.375 and 0.5625 | 0.5625 and 0.53125 |
| b(with) | 1 - 0.15625, so 84 | 1 - 0.09375, so 90 | 1 - 0.015625, so 98 |
| Fractions without | 0.5 and 0.25 | 0.25 and 0.5 | 0.5 and 0.5 |
| b(without) | 87 | 87 | 100 |
| Score | 50 + 47 / 2 = **73** | 50 + 53 / 2 = **76** | 50 + 48 / 2 = **74** |

`node-c` is the best balanced node, but the pod makes it slightly worse. The plugin rewards the improvement, not the state.

**PodTopologySpread.** The pod has no constraints, but a Service and a ReplicaSet select it, so the default constraints apply. Three nodes passed, so the factor for the host name is ln(5) = 1.609. There are two zones, so the factor for the zone is ln(4) = 1.386.

| | `node-a` | `node-b` | `node-c` |
|---|---|---|---|
| Host: count × 1.609 + 2 | 3.609 | 3.609 | 2 |
| Zone: count × 1.386 + 4 | 2 pods: 6.773 | 2 pods: 6.773 | 0 pods: 4 |
| Raw, rounded | 10.38, so 10 | 10 | 6 |
| 100 × (10 + 6 - raw) / 10 | **60** | **60** | **100** |

**InterPodAffinity.** The `cache` pod runs in zone-1, so both nodes there get +50. The `noisy` pod is on `node-b`, which gets -30. Raw: 50, 20, 0. Stretched from 0 to 50: 100, 40, 0.

**ImageLocality.** On `node-a`: 600Mi × 1/3 = 200Mi. Then 100 × (200 - 23) / (1000 - 23) = 18. On the other nodes the sum is 0, raised to 23Mi, which gives 0.

**VolumeBinding and DynamicResources.** No claims, so 0 on every node.

**The sum:**

| Plugin | Weight | `node-a` | `node-b` | `node-c` |
|---|---|---|---|---|
| `TaintToleration` | 3 | 100 → 300 | 100 → 300 | 0 → 0 |
| `NodeAffinity` | 2 | 0 → 0 | 100 → 200 | 25 → 50 |
| `NodeResourcesFit` | 1 | 52 | 52 | 44 |
| `VolumeBinding` | 1 | 0 | 0 | 0 |
| `PodTopologySpread` | 2 | 60 → 120 | 60 → 120 | 100 → 200 |
| `InterPodAffinity` | 2 | 100 → 200 | 40 → 80 | 0 → 0 |
| `DynamicResources` | 2 | 0 | 0 | 0 |
| `NodeResourcesBalancedAllocation` | 1 | 73 | 76 | 74 |
| `ImageLocality` | 1 | 18 | 0 | 0 |
| **Total** | | **763** | **828** | **368** |

The pod goes to `node-b`. It lands beside the noisy neighbour that it wanted to avoid, in the zone that already has both replicas. Each of these was a preference, and the SSD label together with the taint on `node-c` was worth more.

### Example 2: small changes to the same scene

| Change | `node-a` | `node-b` | `node-c` | Why |
|---|---|---|---|---|
| None | 763 | **828** | 368 | |
| The pod has no node affinity | **763** | 628 | 318 | `NodeAffinity` returns `Skip` and adds nothing |
| Only the `ssd` term is left, with weight 1 | 763 | **828** | 318 | Raw 0, 1, 0 becomes 0, 100, 0. Weight 1 is as strong as 80 |
| `node-c` has no taint | 763 | **828** | 668 | All nodes get 300 |
| `node-b` is cordoned | **763** | - | 518 | `node-c` is now the best for node affinity: 20 of 20 is 100, so 200 instead of 50 |
| `NodeResourcesFit` uses `MostAllocated` | 757 | **822** | 378 | 46, 46, 54 instead of 52, 52, 44 |

Look at the fifth row. Nothing about `node-c` changed, but its score rose by 150, because the node that set the scale is gone. In the calculation, the raw spreading values are now 10 and 6 with two candidates (ln(4) for both keys), so those scores stay at 60 and 100.

The last row shows how little a scoring strategy does by itself. It moves the result by 10 points at most here. If bin packing is the goal, the weight has to rise too.

### Example 3: a curve that rewards a full node

A profile uses `RequestedToCapacityRatio` with the points (0, 0), (70, 10), (100, 0) and the weights cpu 3, memory 1. The intention is "about 70% is ideal, 100% is bad". After placing the pod, memory is at 50% on both nodes.

| | CPU 95% | CPU 100% |
|---|---|---|
| CPU score | 100 - 100 × 25 / 30 = 100 - 83 = 17 | 0, so the CPU is left out |
| Memory score | 71 | 71 |
| Node score | (17×3 + 71×1) / 4 = 30.5, so **31** | 71 / 1 = **71** |

The completely full node wins clearly. If the last point is (100, 1) instead, the CPU at 100% scores 10, and the node gets (30 + 71) / 4 = 25. For GPUs, which are often used up exactly, this is not a rare case.

## Good practice

- **Use required rules for what must be true, and preferences for what would be nice.** Rule of thumb, from the arithmetic above: no preference can be sure to win against the others. To test it, calculate the sum for a bad case as in example 1.
- **Set the weights inside one pod relative to each other.** Rule of thumb, from the normalisation shown above. One single preferred term needs no thought about its weight.
- **Add a profile instead of changing `default-scheduler`.** Rule of thumb: a mistake then affects only the pods that ask for the profile. A mistake in the file itself still stops the whole scheduler.
- **Write the weight whenever you list a Score plugin.** Rule of thumb, derived from `getValidScoreWeights`: otherwise it becomes 1.
- **Do not disable `NodeResourcesFit` at Filter.** Rule of thumb: the scheduler would place pods on full nodes, and the kubelet would then reject them, for example with `OutOfcpu`.
- **Label every node with its host name and zone.** Documented for the default spreading constraints. On clouds, zone labels normally exist. On your own hardware, you have to add them.
- **Give containers requests.** Rule of thumb: without them Filter counts nothing, and scoring works with the invented 100m and 200Mi.
- **End a custom curve with a score of at least 1.** Rule of thumb, from example 3.
- **Combine bin packing with a node autoscaler.** Rule of thumb: `MostAllocated` saves nothing by itself. The gain comes when somebody removes the empty nodes. See [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Scheduler does not start after a change, the error says `was invalid in version` | The file enables a removed plugin such as `EBSLimits` | Remove the entry. `NodeVolumeLimits` covers it |
| Scheduler does not start, `only one queue sort plugin required` or `at least one bind plugin is needed` | `"*"` under `multiPoint.disabled` without listing replacements | Enable `PrioritySort` and `DefaultBinder` again |
| Pods fail with `running Score plugins: plugin "..." failed with` | `preScore` of that plugin is disabled, but `score` is not | Disable both, or neither |
| Nodes with a `PreferNoSchedule` taint suddenly receive more pods | `TaintToleration` was listed without a weight and runs with 1 | Write `weight: 3` |
| `node(s) didn't satisfy existing pods anti-affinity rules`, but the pod has no rules | A running pod has required anti-affinity that matches the new pod's labels | Look for that pod. Change its selector or the labels |
| `Too many pods` on nodes with free CPU | The limit in `allocatable.pods` is reached | More nodes, or a higher `maxPods` on the kubelet |
| `Insufficient cpu`, but the node is idle | Requests are counted, not usage | Correct the requests ([[08 - Resource Requests, Limits and Quality of Service]]) |
| `node(s) had no available volume zone` | The volume has a zone label that differs from the node's | Create a node in that zone, or move the data |
| All replicas run on one node | Nothing selects the pods, so there are no default constraints. Or other preferences were stronger | Add explicit constraints to the pod |
| Pods do not go to the only node that already has their large image | `ImageLocality` reduces the value of an image that few nodes have | Expected. Pull images in advance on all nodes if startup time matters |
| DaemonSet pods stay `Pending` after a change of the profile | `addedAffinity` excludes their nodes | Use another profile for them, or none |
| DRA pods fail again and again with `timed out trying to allocate devices` | The search on a node takes longer than `filterTimeout` | Simplify the claim or the selectors. Watch the plugin's duration metric before raising the limit |

## Debugging

### From the message to the plugin

The text in the event identifies the plugin. The sections above list all texts. The event and the condition `PodScheduled` with reason `Unschedulable` carry the same message:

```bash
kubectl -n shop get events --field-selector reason=FailedScheduling
kubectl -n shop get pod web-c -o jsonpath='{.status.conditions[?(@.type=="PodScheduled")].message}'
```

Read it in three steps:

1. Do the counts cover all nodes? If one reason covers all of them, start there.
2. Is it a U or a UU reason? With UU, preemption and priority will not help. Something about the pod or the nodes has to change.
3. Which Filter plugins come later? They have not been asked yet for these nodes.

### Why this node and not the other one?

The API has no answer. Scores are not stored in the pod or in an event. There are two ways:

- **Calculate.** Take the requests from the section "Allocated resources" of `kubectl describe node`, the labels and the taints, and fill in the table of example 1. Usually two or three plugins decide the result.
- **Read the log at level 10.** For every pod and node there is a line `Plugin scored node for pod` with the plugin and the weighted score, and a line `Calculated node's final score for pod` with the sum. This level writes a great deal. Use it for a short time, not in a busy cluster.

### What is really configured?

- At startup, at log level 2, the scheduler writes `the scheduler starts to work with those plugins` with the final list for each point.
- `kube-scheduler --config=<file> --write-config-to=<file>` writes the complete configuration with all defaults to a file and exits.

### Metrics

| Metric | Labels | Use |
|---|---|---|
| `scheduler_unschedulable_pods` | `plugin`, `profile` | Which plugin holds pods back right now. A pod counts for every plugin that rejected it |
| `scheduler_plugin_execution_duration_seconds` | `plugin`, `extension_point`, `status` | Which plugin is slow. Measured in about 10% of the attempts |
| `scheduler_plugin_evaluation_total` | `plugin`, `extension_point`, `profile` | How often a plugin really ran |

All three are beta in v1.38.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| List of default plugins | The page Scheduler Configuration does not list `SchedulingGates`, `DynamicResources` and `NodeDeclaredFeatures`. It lists `EBSLimits`, `GCEPDLimits`, `AzureDiskLimits` and `CinderLimits`. Another page calls `SelectorSpread` disabled by default | The first three are on by default (`default_plugins.go`). The next four are rejected (`validation.go`). `SelectorSpread` does not exist | Use the table in this file |
| Extension points per plugin | The same page leaves out several points, for example PreFilter of `NodeName`, `NodeAffinity`, `VolumeRestrictions`, `VolumeZone` and `NodeVolumeLimits`, and PreEnqueue of `DefaultPreemption` | The plugins implement them | Matters if you disable a plugin point by point |
| Score of `VolumeBinding` | "Prioritizes the smallest PVs that can fit" (Scheduler Configuration). The configuration reference gives the default curve as 10 at 0% and 0 at 100% | As in the reference (`defaults.go`), so the larger capacity wins | Set `shape` if you want the smallest that fits |
| Preferred affinity of existing pods | "Not considered" for a new pod (Assigning Pods to Nodes). The configuration reference has an option to ignore them, default false | They are scored unless `ignorePreferredTermsOfExistingPods` is true and the new pod has no preferences of its own (`interpodaffinity/scoring.go`) | An existing pod can attract or repel new ones |
| Default spreading without a zone label | Nodes without the topology keys are not scored (Pod Topology Spread Constraints) | With the built-in constraints, such a node is still scored with the keys that it has (`podtopologyspread/scoring.go`, `requireAllTopologies`). With your own constraints the docs are right | Label the nodes, as the docs advise |
| Order of your own `multiPoint` plugins | They "run first for all of their extension points" (Scheduler Configuration, example) | They are added after the defaults (`mergePluginSet`). The configuration reference says the same | To run before a default, disable the defaults at that point and list all in your order |
| Example for `RequestedToCapacityRatio` | Values from 0 to 10, always rounded down, results 5 and 7 (Resource Bin Packing) | Values from 0 to 100 with one rounding at the end. The same nodes get 60 and 69 | The order is the same. Calculate with the larger scale |
| `filterTimeout` of `DynamicResources` | The pod is unschedulable for that node, and other nodes can still be chosen (configuration reference) | A timeout is returned as an error, which ends the attempt for all nodes. The pod is retried after its backoff (`dynamicresources.go`, `algorithm.go`) | One slow node can delay the pod. Look for the node name in the error |

## Checklist

- [ ] I can name the Filter plugins in their order and say which one hides the message of another.
- [ ] I know for each common message whether preemption could help.
- [ ] I can calculate `LeastAllocated` and `MostAllocated` for a node by hand.
- [ ] I can explain why a preferred term with weight 1 can be as strong as one with weight 100.
- [ ] I know which plugins contribute the same number to every node for my typical pods.
- [ ] Every Score plugin in my configuration has an explicit weight.
- [ ] I disable `preScore` and `score`, or `preFilter` and `filter`, together.
- [ ] No removed plugin name is in my configuration.
- [ ] My nodes have host name and zone labels.

## Try it yourself

These need a throwaway cluster that you can afford to break, with at least two nodes. The last two need access to the configuration of the scheduler.

1. Make one node fail two filters at once, for example by cordoning it while it is also too small for a pod. Observe which message appears, and what appears after you repair the first problem.
2. Give a pod a single preferred node affinity term. Predict the effect of weight 1 and of weight 100 before you try both.
3. Add a second profile with `MostAllocated`. Create ten equal pods with each profile and compare how they are distributed. Then raise the weight of the plugin and repeat.
4. Raise the log level of the scheduler for a moment and compare the logged scores of one pod with your own calculation.

## Sources

Official documentation (kubernetes.io), as of 2026-12-27:

- Scheduler Configuration: /docs/reference/scheduling/config/
- kube-scheduler Configuration (v1), the configuration reference: /docs/reference/config-api/kube-scheduler-config.v1/
- Scheduling Framework: /docs/concepts/scheduling-eviction/scheduling-framework/
- Kubernetes Scheduler: /docs/concepts/scheduling-eviction/kube-scheduler/
- Resource Bin Packing: /docs/concepts/scheduling-eviction/resource-bin-packing/
- Assigning Pods to Nodes: /docs/concepts/scheduling-eviction/assign-pod-node/
- Taints and Tolerations: /docs/concepts/scheduling-eviction/taint-and-toleration/
- Pod Topology Spread Constraints: /docs/concepts/scheduling-eviction/topology-spread-constraints/
- Pod Priority and Preemption: /docs/concepts/scheduling-eviction/pod-priority-preemption/
- Node Declared Features: /docs/concepts/scheduling-eviction/node-declared-features/
- Topology-Aware Workload Scheduling: /docs/concepts/scheduling-eviction/topology-aware-scheduling/
- PodGroup scheduling: /docs/concepts/scheduling-eviction/podgroup-scheduling/
- Node-specific Volume Limits: /docs/concepts/storage/storage-limits/
- CSIDriver API reference: /docs/reference/kubernetes-api/storage/csi-driver-v1/

KEPs, the GitHub repository `kubernetes/enhancements`:

- KEP-624: Scheduling Framework
- KEP-4049: Storage Capacity Scoring of Nodes for Dynamic Provisioning

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/scheduler/framework/plugins/registry.go`, `names/names.go`, `feature/feature.go`, and the directory of each plugin under `pkg/scheduler/framework/plugins/`
- `pkg/scheduler/framework/plugins/helper/normalize_score.go`, `shape_score.go`, `resource_fit.go`, `spread.go`
- `pkg/scheduler/apis/config/v1/default_plugins.go`, `default_plugins_test.go`, `defaults.go`
- `pkg/scheduler/apis/config/types_pluginargs.go`, `pkg/scheduler/apis/config/validation/`
- `pkg/scheduler/framework/runtime/framework.go`, `pkg/scheduler/framework/types.go`
- `pkg/scheduler/schedule_one.go`, `algorithm.go`, `pkg/scheduler/util/pod_resources.go`, `util/utils.go`, `metrics/metrics.go`
- `staging/src/k8s.io/kube-scheduler/framework/interface.go`, `types.go`, `staging/src/k8s.io/kube-scheduler/config/v1/types_pluginargs.go`
- `staging/src/k8s.io/component-helpers/nodedeclaredfeatures/`, `staging/src/k8s.io/component-helpers/scheduling/corev1/nodeaffinity/`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

## Self-check questions

1. A node is cordoned, has an untolerated `NoSchedule` taint of your own, and is full. Which message does the event show for it?
2. A pod asks for 6 CPUs. Node X has 8 allocatable and 4 free. Node Y has 4 allocatable and 4 free. Which code does each node get, and why does it matter?
3. A pod has one preferred node affinity term with weight 10. Two of five feasible nodes match. How many points do they get from `NodeAffinity` with the default weight?
4. A node has 2000m CPU and 8Gi allocatable. With the new pod, 1500m and 2Gi are requested. Calculate `LeastAllocated` and `MostAllocated` with the default resources.
5. You list `PodTopologySpread` under `score.enabled` without a weight. What changes?
6. Your cluster has 200 nodes. An image of 3000Mi is on one node. What does `ImageLocality` give that node for a pod with this single image?
7. Why does a cluster in which no node has a `PreferNoSchedule` taint give every node 300 points, and does that matter?
8. A pod without any affinity rule prefers one zone again and again. Name two default plugins that could cause this.

> [!success]- Answers
> 1. `node(s) were unschedulable`. `NodeUnschedulable` runs before `TaintToleration` and `NodeResourcesFit`, and the first rejection ends the check of the node.
> 2. Node X gets `Unschedulable`: the pod would fit if other pods left. Node Y gets `UnschedulableAndUnresolvable`, because 6 is more than its whole allocatable amount. Preemption considers only node X.
> 3. 200. Both have the highest raw sum (10), so both get 100, times weight 2. The weight 10 in the pod has no influence.
> 4. CPU is at 75%, memory at 25%. `LeastAllocated`: (25 + 75) / 2 = 50. `MostAllocated`: (75 + 25) / 2 = 50. An unbalanced node can look average to both.
> 5. Its weight falls from 2 to 1, and it moves to the front of the Score plugins. The position does not change the sum. The weight does.
> 6. 3000Mi × 1/200 = 15Mi. This is below 23Mi, so the score is 0.
> 7. The reversed normalisation gives 100 when all counts are 0, and the weight is 3. It does not matter, because all nodes get the same amount.
> 8. `PodTopologySpread` with its default constraints, if the other zones have more replicas. `InterPodAffinity`, because existing pods with affinity terms that match the new pod attract it. `VolumeBinding` could also do it through storage capacity.

**Next:** [[03 - Placement - Affinity, Taints and Topology Spread]]
