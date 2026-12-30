#kubernetes #scheduling #ecosystem

# Autoscaling Nodes - Cluster Autoscaler and Karpenter

> [!abstract] What you will learn
> - Which signal makes a node autoscaler add a node, and why CPU usage is not that signal.
> - How Cluster Autoscaler simulates the scheduler, counts the nodes it needs, and picks a node group.
> - Which nodes Cluster Autoscaler removes, which pods hold a node, and all the timers in between.
> - How Karpenter works without node groups: NodePool, NodeClass and NodeClaim.
> - How Karpenter replaces nodes: consolidation, drift, expiration, interruption, and the budgets that limit them.
> - How to calculate a scale-up and a scale-down for both tools by hand.
> - How to find out why a pod got no node, or why an empty-looking node stays.

## Summary

The scheduler places pods on nodes that exist. It never creates a node. A **node autoscaler** closes this gap. It adds nodes when pods cannot be placed, and removes nodes when their pods fit elsewhere. The documentation calls the two halves **provisioning** and **consolidation**. Cluster Autoscaler uses the older names scale-up and scale-down.

Two node autoscalers are sponsored by SIG Autoscaling, the special interest group of the Kubernetes project for this topic:

- **Cluster Autoscaler** changes the size of **node groups** that you defined beforehand. A node group is a set of equal machines, for example an Auto Scaling group on AWS.
- **Karpenter** has no groups. You describe which machines are allowed, and it creates single machines that suit the waiting pods.

The facts that explain most surprises:

- **The trigger is a pod that the scheduler has marked `Unschedulable`.** Load on the nodes plays no role.
- **Only requests count, in both directions.** A node whose pods request 90% but use 5% is full. A node whose pods request 5% but use 90% is a candidate for removal.
- **Every decision is a simulation.** The autoscaler predicts what the scheduler will do. It does not place the pod.
- **Cluster Autoscaler moves slowly by default.** It waits 10 minutes before it removes an unneeded node. **Karpenter does not wait by default:** `consolidateAfter` is `0s`.
- **Both evict through the eviction API**, so a PodDisruptionBudget holds them back, with exceptions that this text names.
- **A disk-backed `emptyDir` still blocks Cluster Autoscaler by default.** Karpenter does not look at it.

## Versions

Neither tool is part of the Kubernetes release. All statements below come from these versions, read on 2026-12-28:

| Project | Version | Matching Kubernetes |
|---|---|---|
| Cluster Autoscaler | 1.37.0 (tag `cluster-autoscaler-1.37.0` in `kubernetes/autoscaler`) | 1.37. It is built with the v1.37.1 libraries. There was no 1.38 tag yet. |
| Its core logic | `kubernetes-sigs/cluster-autoscaler` at tag `v0.0.0-k8s.v1.37.1`, the version that 1.37.0 imports | 1.37 |
| Karpenter core | `kubernetes-sigs/karpenter` v1.16.0 | Set by the provider |
| Karpenter for AWS | `aws/karpenter-provider-aws` v1.16.0 | 1.32 and later, says the upgrade guide. The compatibility table in the same tag ends at Kubernetes 1.37. |

Two consequences. **For Kubernetes v1.38, neither project stated support when I checked.** The Cluster Autoscaler project expects a new minor version up to one month after the Kubernetes release. And the version matters for Cluster Autoscaler in particular: it compiles the scheduler's filter code into itself, so the project recommends the version that matches the minor version of the cluster.

The core of Cluster Autoscaler moved to its own repository in 2026. The parts for each cloud stayed in `kubernetes/autoscaler`. Older links to the source therefore often lead nowhere.

"Derived" below means that I read the behaviour in the source code of these versions.

## What both autoscalers have in common

### The signal

When the scheduler finds no node, it sets the condition `PodScheduled: False` with the reason `Unschedulable` on the pod ([[01 - The Scheduler - Queue, Cycle and Framework]]). Both autoscalers watch for this condition. The flow is always the same:

```mermaid
sequenceDiagram
  participant S as Scheduler
  participant API as API server
  participant A as Node autoscaler
  participant C as Cloud API
  participant K as kubelet on the new node
  S->>API: "PodScheduled False, reason Unschedulable"
  A->>API: "watch: sees the pod"
  A->>A: "simulate: which new node would fit?"
  A->>C: "create machine(s)"
  C-->>K: "machine boots"
  K->>API: "register Node, become Ready"
  S->>API: "binding: pod to node"
```

**Why a pending pod and not high CPU usage?** The Cluster Autoscaler FAQ gives the reason. A tool that looks at CPU does not care about pods. It may add a node that no pod can use, or remove one that runs something important. A pending pod is exact: it says that a node is missing, and its spec says which kind.

It follows that some pods never lead to a node:

| Pod | Why no node is added |
|---|---|
| Held by a scheduling gate | The reason is `SchedulingGated`, not `Unschedulable` |
| Waiting for victims of a preemption, with `status.nominatedNodeName` set | Room is already being made ([[04 - Priority and Preemption]]). Both tools skip or place such pods first. |
| Of a DaemonSet | It belongs to one particular node. Another node does not help. |
| Larger than every allowed machine | No new node would fit |
| Priority below -10, Cluster Autoscaler only | It counts as expendable, explained below |

### Requests, not usage

The documentation says it for both halves: autoscalers consider only pod resource requests, not real usage. Node autoscaling is therefore as good as your requests ([[08 - Resource Requests, Limits and Quality of Service]]). To follow real load, combine it with pod autoscaling ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]). The load raises the number of pods, the new pods do not fit, and the pending pods raise the number of nodes.

### DaemonSet pods are a fixed cost per node

Every new node will run its DaemonSet pods. Both tools subtract their requests from the size of the simulated node. The documentation warns against vertical autoscaling of DaemonSets for this reason: it makes the size of a future node hard to predict.

## Cluster Autoscaler

### Node groups and templates

You give Cluster Autoscaler a list of node groups, each with a minimum and a maximum size. It changes the target size of the group. The cloud creates the machines.

The central assumption is that **all nodes of a group are equal**: same capacity, same labels, same taints. Only then can one model stand for the next node. This model is the **template node**. It is found in this order (derived from `processors/nodeinfosprovider/mixed_nodeinfos_processor.go`):

1. A real, ready and schedulable node of the group. Its own pods are removed, DaemonSet pods stay.
2. A cached copy of an earlier one.
3. A template that the cloud integration builds from the machine type. This is needed for a group with 0 nodes.

Step 3 is where labels get lost. With no node to look at, Cluster Autoscaler cannot know which labels and taints the kubelet will set. On AWS you declare them as tags on the Auto Scaling group:

| Tag on the group | Tells Cluster Autoscaler |
|---|---|
| `k8s.io/cluster-autoscaler/node-template/label/<name>` | A label of the future node |
| `k8s.io/cluster-autoscaler/node-template/taint/<name>` | A taint, as `<value>:<effect>` |
| `k8s.io/cluster-autoscaler/node-template/resources/<name>` | A resource, for example `ephemeral-storage` |
| `k8s.io/cluster-autoscaler/node-template/csi-driver` | Which storage drivers will run there |

The tags describe the node. They do not configure it. If they disagree with the real node, the simulation is wrong, and nodes appear that the pod cannot use.

**A group should cover one zone if pods use zonal volumes.** A group that spans zones lets the cloud choose the zone. Cluster Autoscaler then cannot promise a node in the zone of the volume. The FAQ recommends one group per zone, together with `--balance-similar-node-groups`, which spreads a scale-up over similar groups. It is off by default.

### The main loop

Cluster Autoscaler runs one loop. Only one replica is active, chosen by leader election. A loop starts every 10 seconds (`--scan-interval`), at once when a pod becomes unschedulable, and at once after a loop that added or removed nodes (`--frequent-loops-enabled`, on by default).

Each run does the following, in this order (derived from `core/static_autoscaler.go`):

1. Read all nodes and pods, and ask the cloud for the state of the groups.
2. Clean up machines that never registered.
3. **Check health.** If more than 3 nodes *and* more than 45% of all nodes are unready, stop here. The thinking: if nodes do not become ready, more nodes do not help.
4. **Add upcoming nodes to the picture.** Machines that were ordered but are not ready yet are inserted as if they were there. Without this step, each loop would order the same node again.
5. Remove from the list all pending pods that fit on real or upcoming nodes.
6. **Scale up** for the rest.
7. **Scale down**, or at least update the list of unneeded nodes.

### Scale-up

The steps are derived from `core/scaleup/orchestrator/orchestrator.go` and `estimator/binpacking_estimator.go`.

1. **Wait briefly.** If even the oldest pending pod was created less than 2 seconds ago, skip this loop. More pods of the same rollout are probably on their way.
2. **Group equal pods.** Pods with the same requirements are checked once.
3. **Drop groups that cannot grow:** at the maximum, in backoff after a failure, unhealthy, or over a limit such as `--cores-total`.
4. **Simulate each remaining group.** Put one template node into a copy of the cluster and run the scheduler's filter plugins for each kind of pod ([[02 - Scheduler Plugins One by One]]). Only filters count. Scores and soft rules such as `preferredDuringScheduling...` are ignored.
5. **Count the nodes.** Pack the pods on copies of the template with *first-fit decreasing*: the largest pods first, each onto a node that still has room, and a new node only if none has. The size of a pod is its CPU share of the node plus its memory share.
6. **Choose one group** with the expander, described next.
7. **Order the nodes.** Cap the number by `--max-nodes-total` and the group's maximum, then raise the target size.

One loop grows one group, or several similar ones if balancing is on. Pods that did not fit there are handled in the next loop, which starts immediately.

**Why bin packing and not a loop "add one node, look again"?** Each round would cost the minutes that a machine needs to boot. The estimate orders all nodes at once.

### Expanders

An **expander** picks between groups that could all help. Set it with `--expander`. Several names, separated by commas, form a chain: each one narrows the list, and a remaining tie is broken at random.

| Expander | Chooses the group that |
|---|---|
| `least-waste` (default) | Leaves the smallest share of CPU and memory idle |
| `most-pods` | Can take the most of the pending pods |
| `least-nodes` | Needs the fewest nodes |
| `priority` | Matches the highest priority in your ConfigMap `cluster-autoscaler-priority-expander` |
| `price` | Costs least. Only some clouds provide prices, and AWS is not in the FAQ's list. |
| `random` | Is drawn at random |
| `grpc` | Is chosen by your own external service |

`least-waste` knows nothing about money. It adds the idle share of CPU and the idle share of memory, measured against the full capacity of the machines. If you want Spot capacity first and on-demand as a fallback, use `priority`:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: cluster-autoscaler-priority-expander
  namespace: kube-system
data:
  priorities: |-
    50:
      - .*spot.*
    10:
      - .*on-demand.*
```

The patterns are regular expressions for the group name. A group that matches nothing is not used as long as another group matches. If the ConfigMap is missing or broken, this expander is skipped.

### When the nodes do not come

A machine that has not registered after 15 minutes (`--max-node-provision-time`) counts as failed. Cluster Autoscaler records the event `ScaleUpTimedOut`, lowers the target size again, and puts the group into **backoff**: 5 minutes at first, doubled after each further failure, 30 minutes at most, and forgotten 3 hours after the last failure. An error from the cloud API, for example an exhausted quota, starts the backoff at once.

Backoff is what makes a fallback work. While the first choice is in backoff, the next loop considers only the others.

### Scale-down: is this node unneeded?

Nodes are checked in every loop. A node is **unneeded** if all of the following hold (derived from `core/scaledown/eligibility/eligibility.go` and `simulator/cluster.go`):

1. It belongs to a group that is larger than its minimum.
2. It does not have the annotation `cluster-autoscaler.kubernetes.io/scale-down-disabled: "true"`.
3. Its **utilization** is at most 0.5 (`--scale-down-utilization-threshold`). Utilization is the *larger* of two shares: sum of CPU requests divided by allocatable CPU, and the same for memory. DaemonSet pods and static pods count, unless you exclude them with flags. For a GPU node, only the GPU share counts.
4. No pod on it blocks the removal. See the next section.
5. Every pod that has to move fits on another existing node, according to the same filters. Upcoming nodes do not count as a destination.

The checks are remembered. A node that fails step 4 or 5 is not checked again for 5 minutes (`--unremovable-node-recheck-timeout`). A successful simulation is kept while the next node is checked, so two nodes cannot both count on the same free space.

Unneeded nodes get a soft taint, `DeletionCandidateOfClusterAutoscaler` with the effect `PreferNoSchedule`. The scheduler then prefers other nodes, and the node has a better chance to stay empty.

### Which pods hold a node

The rules run in a fixed order, and the first clear answer wins (derived from `simulator/drainability/rules/rules.go`).

| Pod | Holds the node? |
|---|---|
| Static pod or DaemonSet pod | No |
| With `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` | No. The later rules are not checked. |
| Finished, with a restart policy that does not start it again | No |
| With `safe-to-evict: "on-completion"` | The node waits until the pod has finished by itself |
| Without a controller, or owned by a kind other than ReplicaSet, ReplicationController, StatefulSet and Job | Yes |
| In `kube-system` without a PodDisruptionBudget | Yes, until the pod is older than 1 hour (`--blocking-system-pod-distruption-timeout`, spelled like this) |
| With `safe-to-evict: "false"` | Yes |
| With local storage | Yes |
| Covered by a PodDisruptionBudget with no disruption left | Yes |
| Priority below -10 | No. The pod is ignored completely. |

The fifth row surprises people who use operators. Many of them create pods directly, with their own custom resource as the owner. Such a pod blocks its node because of `--skip-nodes-with-custom-controller-pods`, which is `true` by default.

`safe-to-evict: "true"` skips the *check* of the PodDisruptionBudget, not the budget. The API server still refuses the eviction. The node is then tainted, the drain fails after two minutes, and everything starts again (derived).

### Local storage still blocks

> [!warning] An `emptyDir` keeps a node alive
> `--skip-nodes-with-local-storage` is `true` by default in 1.37.0. One pod with a disk-backed `emptyDir` or a `hostPath` volume is enough to keep a node forever. Sidecars of a service mesh often bring such a volume without your knowledge ([[11 - Service Mesh]]).

What counts as local storage: `hostPath`, and `emptyDir` unless it has `medium: Memory`. ConfigMaps, Secrets and projected volumes do not count, and neither do persistent volumes.

There are three ways out, from narrow to wide:

| Setting | Effect |
|---|---|
| Pod annotation `cluster-autoscaler.kubernetes.io/safe-to-evict-local-volumes: "cache,tmp"` | These volumes no longer block. All other rules still apply. |
| Pod annotation `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` | Nothing about this pod blocks any more |
| Flag `--skip-nodes-with-local-storage=false` | Local storage never blocks, in the whole cluster |

The first one is the most precise. List *every* local volume of the pod by name, separated by commas and without spaces, because the names are compared literally (derived from `utils/drain/drain.go`). Put it into the pod template:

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
      annotations:
        cluster-autoscaler.kubernetes.io/safe-to-evict-local-volumes: "cache"
    spec:
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
          resources:
            requests:
              cpu: "1"
              memory: 2Gi
          volumeMounts:
            - name: cache
              mountPath: /var/cache/web
      volumes:
        - name: cache
          emptyDir: {}
```

**Why block at all?** An `emptyDir` is deleted with its pod. Cluster Autoscaler cannot know whether it holds a cache or the only copy of something. The default protects the data and costs money. Only you can tell the two apart.

### From unneeded to deleted

A node must stay unneeded without a break for 10 minutes (`--scale-down-unneeded-time`), or 20 minutes if it is unready. If one loop finds it needed, the clock starts again at zero.

On top of that there are pauses for the whole cluster: 10 minutes after a scale-up (`--scale-down-delay-after-add`) and 3 minutes after a failed scale-down. During a pause nothing is deleted, but the clocks of the unneeded nodes keep running.

Then (derived from `core/scaledown/actuation`):

1. **Taint.** The node gets `ToBeDeletedByClusterAutoscaler:NoSchedule` and is cordoned. Load balancers react to this taint as well ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]).
2. **Wait 5 seconds** (`--node-delete-delay-after-taint`). A scheduler that has not seen the taint yet may still place a pod.
3. **Check again.** If a node that was empty now has a pod, the removal stops.
4. **Evict** all pods at the same time through the eviction API. A refused eviction is repeated every 10 seconds for up to 2 minutes (`--max-pod-eviction-time`). DaemonSet pods are evicted too, but nobody waits for them.
5. **Wait** for the pods to go. The grace period of a pod is capped at 10 minutes (`--max-graceful-termination-sec`).
6. **Delete the machine** in the cloud. Cluster Autoscaler does not delete the Node object. The cloud controller does that later.

If a step fails, the taint is removed and the node stays.

At most 10 nodes are deleted in parallel (`--max-scale-down-parallelism`), but only **one** of them may be a node that has to be drained (`--max-drain-parallelism`). A large, half-empty cluster therefore shrinks slowly.

**What a restart costs.** The clocks live in memory. A new leader starts all of them at zero, unless you set `--node-deletion-candidate-ttl`, which lets it read them back from the soft taints. A leftover `ToBeDeleted` taint is removed at start-up, so an interrupted removal does not leave a node locked (derived).

### Volume limits

A node can attach only a limited number of volumes ([[03 - CSI and How Storage Drivers Work]]). The limit is stored in the CSINode object, which appears only after the driver has started on the node. Cluster Autoscaler therefore needs a model of it for future nodes. The flag for this is `--enable-csi-node-aware-scheduling`.

> [!warning] Check this flag before you set `preventPodSchedulingIfMissing`
> The documentation says to set `spec.preventPodSchedulingIfMissing: true` on a CSIDriver only if Cluster Autoscaler runs with `--enable-csi-node-aware-scheduling=true`. Otherwise its simulated nodes have no driver, and it may not scale up for pods with such volumes.

The default changed: it is `false` in version 1.36.2 and `true` in 1.37.0. The flag does not depend on the gate `VolumeLimitScaling` of Kubernetes. That gate (beta, on since v1.37) belongs to the scheduler side.

On AWS there is one more condition. For a group with 0 nodes, Cluster Autoscaler assumes *no* storage driver unless the group has the tag `k8s.io/cluster-autoscaler/node-template/csi-driver`, for example with the value `ebs.csi.aws.com`.

## Karpenter

### Three objects instead of a group

Karpenter's kinds are custom resources. All three are cluster-wide and served as `v1`.

| Kind | API group | Who writes it | Meaning |
|---|---|---|---|
| NodePool | `karpenter.sh` | You | Which nodes are allowed, how long they live, how fast they may be replaced |
| EC2NodeClass on AWS. Other clouds have their own kind. | `karpenter.k8s.aws` | You | Cloud details: machine image, subnets, security groups, disks, role |
| NodeClaim | `karpenter.sh` | Karpenter | One machine, from the order to the end |

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: default
      requirements:
        - key: kubernetes.io/arch
          operator: In
          values: ["amd64"]
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand"]
        - key: karpenter.k8s.aws/instance-category
          operator: In
          values: ["c", "m", "r"]
        - key: karpenter.k8s.aws/instance-cpu
          operator: Lt
          values: ["17"]
      expireAfter: 720h
      terminationGracePeriod: 24h
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 5m
    budgets:
      - nodes: "10%"
  limits:
    cpu: "200"
---
apiVersion: karpenter.k8s.aws/v1
kind: EC2NodeClass
metadata:
  name: default
spec:
  role: KarpenterNodeRole-example
  amiSelectorTerms:
    - alias: al2023@v20240807
  subnetSelectorTerms:
    - tags:
        karpenter.sh/discovery: example
  securityGroupSelectorTerms:
    - tags:
        karpenter.sh/discovery: example
```

The defaults that matter (from the NodePool definition of v1.16.0):

| Field | Default |
|---|---|
| `spec.disruption.consolidationPolicy` | `WhenEmptyOrUnderutilized` |
| `spec.disruption.consolidateAfter` | `0s` |
| `spec.disruption.budgets` | One budget with `nodes: "10%"` |
| `spec.template.spec.expireAfter` | `720h`, which is 30 days |
| `spec.template.spec.terminationGracePeriod` | Not set: a drain may take forever |
| `spec.limits` | Not set: no upper limit |
| `spec.weight` | Not set, counts as 0. Allowed values are 1 to 100. |

`requirements` is where Karpenter gets its freedom. Everything that you do not restrict is open. A pod can narrow the choice further with its own `nodeSelector` or affinity, but never widen it. If several NodePools fit, the one with the highest `weight` is used.

A NodePool can also hold a fixed number of nodes, with `spec.replicas`. This is alpha (gate `StaticCapacity`, off) and is not consolidated.

**Why no groups?** The Karpenter documentation names two reasons. The large number of machine types, zones and purchase options would need hundreds of groups. And a direct order can be repeated with another type within milliseconds when a type is sold out.

### From pending pod to NodeClaim

The steps are derived from `controllers/provisioning` in the core repository.

1. **Batch.** The first pending pod opens a window. It closes when no new pod has arrived for 1 second (`--batch-idle-duration`), and after 10 seconds at the latest (`--batch-max-duration`).
2. **Sort** the pods, largest CPU request first, then largest memory request.
3. **Place each pod in a simulation.** First try the existing nodes and those on their way. Then try the new NodeClaims planned in this round. Only then plan another one.
4. **Keep the machine type open.** A planned NodeClaim is not one type but a *list* of types. Each pod that is added removes the types that have become too small or do not match. The pod is accepted as long as one type is left.
5. **Create the NodeClaims.** The provider then launches a machine. On AWS, up to 60 types go into one request. EC2 picks the cheapest one for on-demand capacity, and balances price and availability for Spot.

Karpenter does not bind the pods. It records the event `Nominated` on them, and protects the chosen nodes from its own disruption for a while: twice the maximum batch window, so 20 seconds by default, renewed as long as pods wait.

**Karpenter fills nodes, it does not compare prices of combinations.** Step 4 adds pods to the same NodeClaim as long as any type can hold them. The result is few, large nodes. Two small nodes may be cheaper, but this is not examined (derived, and calculated in the third worked example). The limit is yours to set, for example with `karpenter.k8s.aws/instance-cpu`.

**Preferences are treated as rules first.** Karpenter first tries to satisfy preferred affinity and `ScheduleAnyway` spread as if they were required. It drops them one by one only if there is no other way. A mere preference can therefore create a node. The flag `--preference-policy=Ignore` turns this off.

Karpenter also knows the zones of volumes. A pod whose volume is in zone B gets a node in zone B, without any group per zone.

### The life of a NodeClaim

A NodeClaim passes through three conditions:

| Condition | Meaning | If it does not come |
|---|---|---|
| `Launched` | The cloud has created the machine | The NodeClaim is deleted after 5 minutes |
| `Registered` | The Node object exists and was matched | The NodeClaim is deleted after 15 minutes |
| `Initialized` | The node is Ready, all startup taints are gone, and the expected resources are reported | No time limit |

After a deletion, the pods are still pending and a new round begins. If a machine type is sold out, Karpenter avoids this combination of type, zone and purchase option for 3 minutes.

The last row deserves attention. A `startupTaint` that nobody removes keeps the node uninitialized for good. Such a node is excluded from consolidation.

### How Karpenter ends a node

Karpenter manages the whole life of a node, not only its number. There are two classes of reasons:

| Reason | Class | Replacement first? | NodePool budget? |
|---|---|---|---|
| Consolidation, `Empty` or `Underutilized` | Graceful | Yes, if one is needed | Yes |
| Drift, `Drifted` | Graceful | Yes | Yes |
| Node repair, `Unhealthy` (alpha, off) | Graceful | Yes | Only a budget that lists `Unhealthy` |
| Expiration | Forceful | No, both start together | No |
| Interruption | Forceful | No, both start together | No |
| You delete the Node or NodeClaim | Forceful | No, both start together | No |

**One controller handles the graceful reasons**, one method after the other. It looks every 10 seconds, or at once after an action. The documentation gives the order repair, drift, consolidation. An action follows this path (derived from `controllers/disruption`):

1. Collect candidates. A node is excluded if it is not initialized, is nominated for a pending pod, or holds a pod that must not be disrupted.
2. Subtract what the budgets do not allow.
3. Simulate where the pods would go.
4. For consolidation: **wait 15 seconds and repeat the check.** If anything has changed, drop the plan.
5. Taint the node with `karpenter.sh/disrupted:NoSchedule`.
6. Create the replacement and wait until it is `Initialized`. If this fails or takes longer than 10 minutes (more with a very long queue), remove the taint and give up.
7. Delete the NodeClaim. This starts the termination.

**Termination** is held open by a finalizer on the Node, so that `kubectl delete node` is safe here. Karpenter taints the node, adds the label that removes it from external load balancers, and evicts the pods through the eviction API in four waves: ordinary pods, ordinary DaemonSet pods, critical pods, critical DaemonSet pods. Then it waits until the volumes are detached, terminates the machine, and removes the finalizer. Pods that tolerate the taint are not evicted. They end with the machine.

Without `terminationGracePeriod`, a single pod with a budget of zero stops the drain forever. With it, pods are deleted early enough that their own grace period still fits before the deadline. **After that, neither a PodDisruptionBudget nor an annotation protects them.**

**What a restart costs.** Almost nothing is lost, because the state is in the NodeClaims. Only a graceful action in progress is forgotten. On its next pass, the new process removes leftover `karpenter.sh/disrupted` taints from nodes that are not being deleted, and plans again (derived).

### Consolidation

Consolidation lowers the cost. A node becomes a candidate when no pod has been added or removed for `consolidateAfter`. DaemonSet pods do not count. The NodeClaim then has the condition `Consolidatable`. The policy decides what may follow:

| `consolidationPolicy` | Acts on |
|---|---|
| `WhenEmpty` | Only nodes without workload pods |
| `WhenEmptyOrUnderutilized` | Every node, whenever the price goes down |
| `Balanced` | Like the previous one, but only if the saving is worth the disturbance |

There are three attempts, and the first that finds something wins:

1. **Empty nodes.** Delete them all, as far as the budget allows.
2. **Several nodes at once.** Delete two or more, and replace them by at most one cheaper node. Karpenter sorts the candidates and uses a binary search for the longest prefix that works. It looks at 100 nodes and one minute at most.
3. **One node.** Go through the nodes one by one. Delete it if its pods fit elsewhere. Otherwise replace it by *one* cheaper node.

The order of the candidates is by **disruption cost**: roughly the number of pods, raised by priority and by the annotation `karpenter.sh/disruption-cost`, and multiplied by the share of the lifetime that is left. The node that disturbs least comes first, not the one that saves most.

Three limits explain most cases of "why does it not consolidate?":

- **One node is never replaced by two**, even if two were cheaper.
- **Spot nodes are deleted, but not replaced by other Spot nodes**, unless you enable `SpotToSpotConsolidation` (alpha, off). With one node, it also needs 15 cheaper types to choose from. This prevents a slide towards the cheapest type, which is interrupted most often.
- **The default budget blocks step 2 in small pools.** 10% of 10 nodes or fewer, rounded up, is one node. Step 2 needs two. With a single NodePool of that size, it never runs (derived from `multinodeconsolidation.go`).

> [!warning] `consolidateAfter: 0s` is the default
> A node may be removed seconds after a pod has left it. In clusters with many short jobs this leads to constant movement. Set a few minutes, and use `Never` to switch consolidation off.

#### The `Balanced` policy

This policy compares two shares of the NodePool (derived from `controllers/disruption/balanced.go`):

```text
score = (saving / cost of the whole pool) / (disruption of this action / disruption of the whole pool)
approved if score >= 0.5
```

The disruption of a node is 1 plus the eviction costs of its pods. An ordinary pod with priority 0 costs 1. An action that saves 10% of the money may therefore disturb at most 20% of the pool.

### Drift

A node has **drifted** when it no longer matches its NodePool or NodeClass. It is the counterpart of a rolling update for nodes. Karpenter stores a hash of the template on each NodeClaim and compares it. It also checks values that change without your action, above all the machine image. Each NodeClaim is checked at least every 5 minutes.

| Change | Drift? |
|---|---|
| Labels, taints, `expireAfter` or `terminationGracePeriod` in the template | Yes |
| `requirements` | Only if the existing node no longer satisfies them |
| A new image that the NodeClass selects | Yes |
| `weight`, `limits`, `disruption` | No |

> [!warning] `@latest` updates your nodes on its own schedule
> With an alias such as `al2023@latest`, all nodes drift when AWS publishes a new image. Karpenter then replaces them within the budget, without anybody having changed a file. The documentation supports pinned versions, as in the manifest above.

A drifted node is replaced even if it holds a pod with a blocking budget or `do-not-disrupt`, *if* its NodeClaim has a `terminationGracePeriod`. This is intended: a security update must not depend on one misconfigured application.

### Expiration

A node is deleted when it is older than `expireAfter`, counted from the creation of the NodeClaim. No budget applies, and nobody waits for a replacement. All nodes that were created together also expire together. A PodDisruptionBudget is then the only brake.

The longest possible life of a node is `expireAfter` plus `terminationGracePeriod`.

### Interruption

On AWS, Karpenter reads events from a message queue if you set `--interruption-queue`. Without the flag, it does not hear of a Spot interruption.

| Event | What Karpenter does |
|---|---|
| Spot interruption, 2 minutes before the end | Drain, and order a new node in parallel. The type is avoided for 3 minutes. |
| Planned maintenance | Drain |
| Machine is stopping or terminating | Drain |
| Failed status check of the machine for 2 minutes (checked through the EC2 API, no queue needed) | Delete at once, without a graceful drain. With node repair switched on, node repair handles it instead. |
| Rebalance recommendation | Only an event |

Two minutes is a hard limit. A pod with a longer grace period, or a budget that delays the eviction, loses the race.

### Budgets of a NodePool

A NodePool budget limits **nodes**. A PodDisruptionBudget limits the **pods** of one application. You need both.

```text
allowed = roundup(nodes x percentage) - nodes being deleted - nodes that are NotReady
```

A plain number takes the place of the first term. If several budgets apply, the smallest result counts. A budget can be restricted to reasons, and to a time window:

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: business-hours
spec:
  template:
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: default
      requirements:
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand"]
  disruption:
    consolidateAfter: 5m
    budgets:
      - nodes: "20%"
      - nodes: "0"
        reasons: ["Drifted", "Underutilized"]
        schedule: "0 8 * * mon-fri"
        duration: 10h
```

From 08:00 to 18:00 on working days, only empty nodes are removed here. The schedule is always in UTC.

Since v1.16, a budget without `reasons` means `Empty`, `Drifted` and `Underutilized`. In v1.15 it also covered `Unhealthy`. If you use node repair, list that reason yourself.

### Protecting pods

| Means | Stops Karpenter from choosing the node for | Does not stop it for |
|---|---|---|
| Pod annotation `karpenter.sh/do-not-disrupt: "true"` | Consolidation, and drift without a `terminationGracePeriod` | Expiration, interruption, manual deletion, repair |
| The same with a duration, such as `"30m"` | The same, for this time after the pod has started | The same |
| PodDisruptionBudget with no disruption left | The same | The same |
| Node annotation `karpenter.sh/do-not-disrupt: "true"` | Consolidation and drift | The same |

The first three also work *during* a drain. The pod stays while the other pods leave, and the node hangs half empty until the pod ends, the protection ends, or the `terminationGracePeriod` runs out. This is why the documentation advises against `do-not-disrupt` together with `expireAfter` if no `terminationGracePeriod` is set.

Two differences from Cluster Autoscaler are easy to miss. **Karpenter does not ask about local storage**, and it does not ask whether a pod has a controller. A pod that somebody created by hand is evicted and does not come back (derived from `ValidatePodsDisruptable` in `controllers/state/statenode.go`, which checks only the annotation and the budgets).

## The two compared

| | Cluster Autoscaler 1.37 | Karpenter 1.16 |
|---|---|---|
| Unit | Node group with equal machines | Single machine from a set of allowed types |
| Choice of machine | Expander picks a group | Types that fit, then the price at the cloud |
| Mixed types in one unit | Only if CPU and memory are the same | Normal |
| Start of a scale-up | At once or within 10 s, but pods must be 2 s old | After 1 to 10 s of batching |
| Soft rules of a pod | Ignored | Treated as hard first |
| Reason to remove a node | At most 50% requested, and pods fit elsewhere | A cheaper arrangement exists |
| Default waiting time | 10 minutes | None, plus a 15 s check |
| Replaces a node by a cheaper one | No | Yes |
| Renews old or outdated nodes | No | Yes: expiration and drift |
| Blocked by local storage | Yes, by default | No |
| Limit on speed | Parallelism flags | Budgets with reasons and times |
| Clouds | Many, in the project itself | Fewer, each as its own project |
| Version | Must match the cluster | One version for several Kubernetes versions |

Both can run in the same cluster if they manage different nodes. They must never share a node. Both also react to the same pending pod if both could help. Separate them with taints and labels, so that each pod fits only one side (rule of thumb, because neither tool knows about the other's plans).

## Spare capacity

A new node takes minutes. If that is too long, keep empty room ready. The documented method is **overprovisioning**: a Deployment of placeholder pods that do nothing, with a very low priority. A real pod preempts a placeholder and starts at once. The placeholder becomes pending and orders the next node.

> [!warning] The priority in the documentation's example is too low for Cluster Autoscaler
> The example on kubernetes.io uses the priority -1000. Cluster Autoscaler ignores pods below -10 by default (`--expendable-pods-priority-cutoff`): they neither add a node nor keep one. The placeholders are then useless. The FAQ of Cluster Autoscaler uses exactly -10. Karpenter has no such limit.

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: placeholder
value: -10
globalDefault: false
description: "Placeholder pods that reserve room for real ones."
```

A newer way needs no real pods. A **CapacityBuffer** (`autoscaling.x-k8s.io`) describes the room, and the autoscaler counts imaginary pods in its simulation. Both tools have it, and both have it off by default. Karpenter's gate `CapacityBuffer` is alpha.

For batch jobs that need all their nodes or none, Cluster Autoscaler has the **ProvisioningRequest** (off by default). It is used by queueing systems such as Kueue ([[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]).

## Worked examples

> [!info] These examples are illustrative
> I calculated them by hand from the source code of the versions named above and checked the packing with a small script. Nothing was run on a cluster. The machine sizes, prices and boot times are invented. Messages are put together from the strings in the source.

All examples use these machines. Every node also runs DaemonSet pods that request 200m CPU and 400Mi memory together.

| Type | Capacity | Allocatable | Price per hour |
|---|---|---|---|
| `small` | 4 CPU, 16 Gi | 3.9 CPU, 15 Gi | 0.20 |
| `medium` | 8 CPU, 32 Gi | 7.9 CPU, 30 Gi | 0.40 |
| `mem` | 4 CPU, 32 Gi | 3.9 CPU, 30 Gi | 0.26 |
| `compute` | 8 CPU, 16 Gi | 7.9 CPU, 14 Gi | 0.34 |
| `big` | 16 CPU, 32 Gi | 15.9 CPU, 29 Gi | 0.68 |

### Example 1: Cluster Autoscaler scales up

Nine pods are pending: 7 `api` pods (1 CPU, 2 Gi) and 2 `cache` pods (500m, 6 Gi). Together they request 8 CPU and 26 Gi. There are three node groups, of the types `small`, `medium` and `mem`. The expander is `least-waste`.

**Order.** The size of a pod is its CPU share plus its memory share. On `small`, a `cache` pod has 0.5/3.9 + 6/15 = 0.53, and an `api` pod has 1/3.9 + 2/15 = 0.39. The `cache` pods go first. The order is the same for the other two groups.

**Packing on `small`.** After the DaemonSets, 3.7 CPU and 14.6 Gi are free.

| Node | Pods | Free afterwards |
|---|---|---|
| 1 | 2 `cache`, 1 `api` | 1.7 CPU, 0.6 Gi. Memory is the limit. |
| 2 | 3 `api` | 0.7 CPU, 8.6 Gi. CPU is the limit. |
| 3 | 3 `api` | 0.7 CPU, 8.6 Gi |

**All three options:**

| Group | Nodes | Idle CPU | Idle memory | Sum |
|---|---|---|---|---|
| `small` | 3 | (12 - 8) / 12 = 33.3% | (48 - 26) / 48 = 45.8% | **0.79** |
| `medium` | 2 (8 pods and 1 pod) | (16 - 8) / 16 = 50.0% | (64 - 26) / 64 = 59.4% | 1.09 |
| `mem` | 3 | (12 - 8) / 12 = 33.3% | (96 - 26) / 96 = 72.9% | 1.06 |

`small` wins. The group has 2 nodes and a maximum of 10, so its target becomes 5. Each of the 9 pods gets the event:

```text
pod triggered scale-up: [{small 2->5 (max: 10)}]
```

**The timeline**, with an assumed boot time of 100 seconds:

| Time | What happens |
|---|---|
| 12:00:00 | The pods are created. The scheduler marks them `Unschedulable`. This wakes Cluster Autoscaler at once. |
| 12:00:00 | The oldest pod is less than 2 s old. The loop skips the scale-up, and nothing is deleted in this loop either. |
| 12:00:10 at the latest | Next loop. The calculation above. The target size goes from 2 to 5. |
| 12:00:10 | The next loop starts at once. Three upcoming nodes are in the picture, all pods fit, and nothing is ordered twice. |
| 12:01:50 | The nodes are Ready. The scheduler binds the pods. |
| 12:10:10 | The pause after a scale-up ends. Deletions are possible again. |
| 12:15:10 | If the nodes had not come: `ScaleUpTimedOut`, target back to 2, and backoff for this group until 12:20:10. |

### Example 2: Cluster Autoscaler scales down

The group `small` has 4 nodes and a minimum of 2. The last scale-up was at 10:00:00.

| Node | Pods besides DaemonSets | CPU share | Memory share | Verdict |
|---|---|---|---|---|
| node-a | `web` (1 CPU, 2 Gi), `report` (300m, 1 Gi) with an `emptyDir` | 1.5/3.9 = 38% | 23% | Blocked: `LocalStorageRequested` |
| node-b | `search` (1.7 CPU, 5 Gi), budget with 0 disruptions left | 1.9/3.9 = 49% | 36% | Blocked: `NotEnoughPdb` |
| node-c | `db` (3 CPU, 6 Gi) | 3.2/3.9 = 82% | 43% | `NotUnderutilized` |
| node-d | `mail` (500m, 1 Gi) | 0.7/3.9 = 18% | 9% | Unneeded, if `mail` fits elsewhere |

Does `mail` fit? node-a has 3.9 - 1.5 = 2.4 CPU free, and enough memory. Yes. The group has 4 nodes, more than its minimum of 2. So only node-d goes, although three of the four nodes are below 50%.

| Time | What happens |
|---|---|
| 10:04:00 | Two large pods on node-d end. In this loop it is unneeded for the first time. It gets the soft taint. |
| 10:10:00 | The pause after the scale-up is over. Its clock has been running since 10:04:00. |
| 10:14:10 | First loop in which *more* than 10 minutes have passed. node-d is tainted and cordoned. |
| 10:14:15 | After 5 s: check again, then evict `mail`. Its ReplicaSet creates a new pod, which goes to node-a or node-b. |
| 10:14:27 | `mail` has stopped, after 12 s. |
| 10:14:30 | Cluster Autoscaler looks every 5 s and notices it now. It tells the cloud to delete the machine. |

**The worst case** for one node: an eviction is refused for 2 minutes. Then the attempt is given up, the taint is removed, and the event is `ScaleDownFailed`. If all evictions succeed but a pod does not stop, the limit is 600 + 30 seconds.

With `safe-to-evict-local-volumes` on `report`, node-a would be a second candidate. One loop still drains only one node.

### Example 3: Karpenter scales up

The same nine pods, and one NodePool that allows all types except `mem`.

**Batch.** All pods arrive within half a second. The window closes one second after the last one, at about 12:00:01.5.

**Packing.** The order is by CPU: first the 7 `api` pods, then the 2 `cache` pods. The planned NodeClaim starts with the DaemonSets. Its list of types shrinks as pods are added:

| After adding | Sum of requests | Types left |
|---|---|---|
| 3 `api` | 3.2 CPU, 6.4 Gi | `small`, `medium`, `compute`, `big` |
| 4 `api` | 4.2 CPU, 8.4 Gi | `medium`, `compute`, `big` |
| 7 `api` | 7.2 CPU, 14.4 Gi | `medium`, `big` (`compute` has only 14 Gi) |
| 7 `api`, 1 `cache` | 7.7 CPU, 20.4 Gi | `medium`, `big` |
| 7 `api`, 2 `cache` | 8.2 CPU, 26.4 Gi | `big` |

The last pod fits on `big` and is therefore accepted. The result is **one node `big` for 0.68**.

**Is that the cheapest?** No. One `medium` and one `small` would cost 0.60. Karpenter did not compare. Consolidation will not correct it either, because it never replaces one node by two.

Now add the requirement `karpenter.k8s.aws/instance-cpu` `Lt` `"9"`. `big` is out. The second `cache` pod no longer fits, and a second NodeClaim is planned: 0.7 CPU and 6.4 Gi, for which `small`, `medium` and `compute` are possible, and `small` is the cheapest. The result is `medium` + `small` for 0.60. A limit on the size made it cheaper here. It also halves the damage when a node dies.

Cluster Autoscaler ordered 3 x `small` for the same pods, also 0.60. Its rule never looked at the price either.

### Example 4: Karpenter consolidates

A NodePool with `consolidateAfter: 5m`, the default budget, and the policy `WhenEmptyOrUnderutilized`. It allows all types except `mem`.

| Node | Type | Workload pods | Price |
|---|---|---|---|
| n1 | `medium` | 3 pods: 2.8 CPU, 6 Gi together | 0.40 |
| n2 | `small` | 1 pod: 0.6 CPU, 2 Gi | 0.20 |
| n3, n4, n5 | `small` | 3 batch pods each, with `do-not-disrupt`. The nodes are full. | 3 x 0.20 |

The pool costs 1.20 per hour. **Budget:** roundup(5 x 10%) = 1 node at a time.

**First action.** n3 to n5 are no candidates because of the annotation. No node is empty. For the attempt with several nodes, the budget leaves only one candidate, and two are needed. So Karpenter looks at single nodes, the least disturbing first. That is n2 with one pod. Its pod needs 0.6 CPU. n1 has 7.9 - 0.2 - 2.8 = 4.9 CPU free. n2 can be deleted without a replacement.

**Second action.** n1 now has 4 pods with 3.4 CPU and 8 Gi. With the DaemonSets that is 3.6 CPU and 8.4 Gi. No other node has room, so a new one is needed. Cheaper than 0.40 and large enough are `small` (0.20) and `compute` (0.34). The cheapest is launched.

| Time | What happens |
|---|---|
| 10:00:00 | Last change of pods on n1 and n2 |
| 10:05:00 | Both are `Consolidatable` |
| 10:05:05 | The controller looks (every 10 s) and plans to delete n2 |
| 10:05:20 | The check after 15 s succeeds. n2 is tainted and its NodeClaim deleted. The eviction starts. |
| 10:05:21 | The pod's replacement is bound to n1. **This restarts the 5 minutes of n1.** |
| 10:05:33 | The old pod has stopped. The volumes are detached, and the machine is terminated. |
| 10:10:21 | n1 is `Consolidatable` again |
| 10:10:30 | Plan: replace n1 by one cheaper node |
| 10:10:45 | Check passed. n1 is tainted, and the replacement is ordered. |
| 10:12:25 | The replacement is `Initialized` after an assumed 100 s. Only now is n1 deleted, and its 4 pods move. |

The result is 4 x 0.20 = 0.80 instead of 1.20 per hour. The pod from n2 was moved twice in seven minutes. This is the price of small steps.

**What if the budget were 2 nodes?** Then the attempt with several nodes would see n2 and n1 together. Their 4 pods fit on one `small`. But n2 *is* already a `small`. Karpenter recognises that it would only be exchanging a node for an equal one, and rejects the plan. The two single steps follow as above.

**What would `Balanced` say?** The disruption of a node is 1 plus its number of pods, so the pool has 4 + 2 + 3 x 4 = 18.

| Action | Share of the cost | Share of the disruption | Score | Result |
|---|---|---|---|---|
| Delete n2 | 0.20 / 1.20 = 16.7% | 2 / 18 = 11.1% | 1.50 | Yes |
| Replace n1, 4 pods | 0.20 / 1.00 = 20.0% | 5 / 17 = 29.4% | 0.68 | Yes |
| Replace n1, if it had 8 small pods | 0.20 / 1.00 = 20.0% | 9 / 21 = 42.9% | 0.47 | No |

## Good practice

- **Give every pod honest requests.** **Documented** as just as important for the cost as good node utilization. Pods without requests are invisible to the calculation.
- **Give every application with more than one replica a PodDisruptionBudget that allows at least one disruption.** **Rule of thumb.** Without a budget, all replicas on a node are evicted together. A budget of zero blocks the savings. Test: ALLOWED DISRUPTIONS is at least 1 in quiet times ([[10 - Disruptions, Eviction and Graceful Shutdown]]).
- **Do not run a second tool that changes the same groups.** **Documented** for Cluster Autoscaler, for example a CPU-based scaling policy of the cloud.
- **Do not run Karpenter on nodes that Karpenter manages.** **Rule of thumb**, and the default of its Helm chart, which sets a node affinity for this (`charts/karpenter/values.yaml`). Otherwise it could remove its own node. Test: the controller pods run on nodes without the label `karpenter.sh/nodepool`.
- **Match the version of Cluster Autoscaler to the minor version of the cluster.** **Documented.** Update it together with the control plane.
- **Decide about local storage once.** **Rule of thumb:** use the annotation with the volume names in shared templates. Use the cluster-wide flag only if no `emptyDir` holds valuable data.
- **Always set `limits` on a NodePool.** **Rule of thumb.** A faulty Job can otherwise order machines until the quota of the account is reached.
- **Set `consolidateAfter` to a few minutes.** **Rule of thumb**, against constant movement. Test: compare the number of disrupted nodes per hour with the saving.
- **Combine `expireAfter` with `terminationGracePeriod`.** **Documented** if pods use `do-not-disrupt`. Otherwise half-drained nodes remain.
- **Pin the machine image, and test a new one in a separate NodePool.** **Rule of thumb.** The documentation offers pinned versions for this purpose.
- **Allow many machine types, above all with Spot.** **Documented.** Fewer types mean more shortages and interruptions.
- **Check preferences.** **Rule of thumb**, because Karpenter treats preferences as rules first (documented). A preferred anti-affinity is often the reason for many small nodes. Test: compare the planned nodes with `--preference-policy=Ignore` on a test cluster.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pod pending, event `NotTriggerScaleUp` | No group could hold it, or all suitable groups are full or in backoff | Read the reasons in the event. Compare requests, labels and taints with the template. |
| Pod pending, no event from Cluster Autoscaler at all | It is not running, or the pod is gated, expendable or from a DaemonSet | Check the status ConfigMap and the priority |
| A group at 0 nodes is never used | Labels, taints or the storage driver are missing in the template | Add the `node-template` tags |
| New nodes come, but the pod stays pending, and more nodes come | The real node differs from the template, for example an unknown taint | Make both equal |
| A group is ignored for up to 30 minutes | Backoff after failed scale-ups | Fix the quota or the start-up of the nodes |
| `Cluster is unhealthy`, nothing happens any more | More than 45% and more than 3 nodes are unready | Repair the nodes first |
| Nodes with little load stay (Cluster Autoscaler) | High *requests*, local storage, a budget of zero, a pod without a known controller, or the minimum size | See the table in "Which pods hold a node" |
| Nodes with little load stay (Karpenter) | `Unconsolidatable` or `DisruptionBlocked` | Read the event on the node |
| Nodes come and go all the time | `consolidateAfter` too short, or jobs that start in waves | A longer time, or `Balanced` |
| Node hangs in deletion for hours | Drain blocked by a budget or `do-not-disrupt`, and no `terminationGracePeriod` | Remove the blocker, set the field |
| All nodes are replaced overnight | A new image with `@latest`, or a changed template | Pin the image, set a budget with a time window |
| Many nodes end at the same hour | They were created together and reach `expireAfter` together | PodDisruptionBudgets, and a drift budget that spreads replacements earlier |
| Placeholder pods do not add nodes | Priority below -10 with Cluster Autoscaler | Use -10 |

## Debugging

**Start with the pod.** Both tools write there.

```bash
kubectl -n shop describe pod web-7c9f6d5b8-x2x7k
kubectl get events -A --field-selector reason=NotTriggerScaleUp
```

| Event on the pod | From | Meaning |
|---|---|---|
| `TriggeredScaleUp` | Cluster Autoscaler | Nodes are ordered. Shows the group and the old and new size. |
| `NotTriggerScaleUp`: `pod didn't trigger scale-up: 2 Insufficient cpu, 1 max node group size reached` | Cluster Autoscaler | Reasons, with the number of groups for each |
| `Nominated`: `Pod should schedule on: ...` | Karpenter | A node is planned or on its way |
| `FailedScheduling`: `Failed to schedule pod, ...` | Karpenter | No NodePool fits. The scheduler uses the same event reason, so look at the source of the event. |
| `NoCompatibleInstanceTypes`, on the NodePool | Karpenter | The requirements leave no machine type |

**Cluster Autoscaler, the state:**

```bash
kubectl -n kube-system get configmap cluster-autoscaler-status -o yaml
kubectl -n kube-system get events --field-selector involvedObject.name=cluster-autoscaler-status
kubectl get nodes -o custom-columns=NAME:.metadata.name,TAINTS:.spec.taints[*].key
```

The ConfigMap shows the health and the target of each group, and the time of the last update. If this time is older than a few minutes, the program does not work. For the reason why a certain node stays, you need the logs with `--v=4`.

**Karpenter, the state:**

```bash
kubectl get nodepools,nodeclaims
kubectl describe nodeclaim general-abcde
kubectl get events -A --field-selector reason=Unconsolidatable
kubectl get events -A --field-selector reason=DisruptionBlocked
```

| Message | Meaning |
|---|---|
| `Can't replace with a cheaper node` | The node is already the cheapest that fits |
| `Can't remove without creating 2 candidates` | Its pods would need two new nodes |
| `SpotToSpotConsolidation is disabled, can't replace a spot node with a spot node` | See the gate above |
| `No allowed disruptions for disruption reason Underutilized due to blocking budget`, on the NodePool | The NodePool budget is used up or 0 |

**Metrics:**

| Metric | Use |
|---|---|
| `cluster_autoscaler_unschedulable_pods_count` | Rising for minutes: nodes do not come |
| `cluster_autoscaler_failed_scale_ups_total` | Quota, shortage, or nodes that do not register |
| `cluster_autoscaler_unneeded_nodes_count`, `cluster_autoscaler_unremovable_nodes_count` | How much could be saved, and what is blocked |
| `cluster_autoscaler_cluster_safe_to_autoscale` | 0: it has stopped because of unready nodes |
| `karpenter_scheduler_unschedulable_pods_count` | Pods for which no NodePool fits |
| `karpenter_nodeclaims_disrupted_total` | Ended nodes by reason. The best measure of unrest. |
| `karpenter_nodepools_allowed_disruptions` | What the budgets allow |
| `karpenter_nodepools_usage`, `karpenter_nodepools_limit` | How close a pool is to its limit |

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Priority of placeholder pods | -1000 in the example (kubernetes.io, Overprovision Node Capacity For A Cluster) | Cluster Autoscaler 1.37.0 ignores pods below -10 (`config/flags/flags.go`, `core/utils/expendable.go`) | Use -10, or change the flag |
| Volume limits in Cluster Autoscaler | Needs `--enable-csi-node-aware-scheduling=true` (kubernetes.io, Node-specific Volume Limits) | In 1.37.0 this is the default. In 1.36.2 it was `false`. | Set it explicitly. It does no harm. |
| `least-waste` | Least idle CPU, memory only decides a tie (Cluster Autoscaler FAQ) | The sum of both idle shares (`expander/waste/waste.go`) | A group with much idle memory can lose although its CPU fits best |
| Pod does not stop within the limit | The node is terminated anyway (FAQ) | The removal is given up and the node stays, if the pod still exists after the limit plus 30 s (`core/scaledown/actuation/drain.go`) | A stuck pod can hold a node |
| Bulk deletion of empty nodes | Flag `--max-empty-bulk-delete` (FAQ, text) | The flag does not exist any more. `--max-scale-down-parallelism` took its place. | An old manifest with this flag must be changed |
| Pods in `kube-system` without a budget | They block the node (FAQ, text) | Only until they are 1 hour old, as the FAQ's own flag table says (`rules/system/rule.go`) | Give important add-ons a budget. Do not rely on the namespace. |
| Order of Karpenter's methods | Repair, drift, consolidation (Karpenter, Disruption) | Empty nodes are removed before drift (`controllers/disruption/controller.go`) | Empty drifted nodes go with the reason `Empty` and use that budget |
| Pods with a very low `disruption-cost` | A node with only such pods counts as empty and may be removed without a check of whether its pods fit elsewhere (Karpenter, Disruption) | In v1.16.0 a node is empty only if it has no pods to reschedule (`IsEmpty` in `controllers/disruption/types.go`) | Follow the warning in the documentation. Other versions may behave as described. |

## Checklist

- [ ] I know which autoscaler manages which nodes, and no node belongs to two.
- [ ] The version of the autoscaler supports my Kubernetes version.
- [ ] All pods have requests that come from measurements.
- [ ] Each group at 0 nodes declares its labels, taints and storage drivers.
- [ ] I have decided how pods with an `emptyDir` are treated.
- [ ] No PodDisruptionBudget has 0 allowed disruptions permanently.
- [ ] Each NodePool has `limits`, a `consolidateAfter` and a `terminationGracePeriod` that I chose myself.
- [ ] The machine image is pinned, or I accept automatic replacement.
- [ ] Interruption handling is on if I use Spot.
- [ ] I can say how long a pod waits in the worst case until a new node is ready.
- [ ] Alerts exist for pods that stay unschedulable and for failed scale-ups.

## Try it yourself

These need a throwaway cluster with one of the two autoscalers, and a cloud account in which you can afford the machines.

1. **Predict the order.** Create a set of pending pods with two different sizes. Calculate the number and type of the new nodes first. Then compare with the event on the pods, and explain any difference.
2. **Hold a node.** Bring a node below the threshold, and place one pod with an `emptyDir` on it. Observe how long the node stays. Then allow the removal in the narrowest way you can.
3. **Watch the clock restart.** With Karpenter, set `consolidateAfter` to a few minutes and start a short-lived pod on the same node again and again. Observe the condition `Consolidatable`.
4. **Block a drain.** Protect a pod so that its node cannot be emptied, and delete the node. Observe which objects stay, and what `terminationGracePeriod` changes.

## Sources

Kubernetes documentation, kubernetes.io, source of 2026-12-27:

- Node Autoscaling: `/docs/concepts/cluster-administration/node-autoscaling/`
- Overprovision Node Capacity For A Cluster: `/docs/tasks/administer-cluster/node-overprovisioning/`
- Node-specific Volume Limits: `/docs/concepts/storage/storage-limits/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Feature gate `VolumeLimitScaling`: `/docs/reference/command-line-tools-reference/feature-gates/`
- Kubernetes v1.37 release announcement, section on CSI volume attach limits (blog, 2026)

Cluster Autoscaler, read on 2026-12-28:

- The GitHub repository `kubernetes/autoscaler` at tag `cluster-autoscaler-1.37.0`: `cluster-autoscaler/README.md`, `FAQ.md`, `go.mod`, `main.go`, `cloudprovider/aws/README.md`, `apis/config/crd/`
- The same repository at tag `cluster-autoscaler-1.36.2`: `cluster-autoscaler/config/flags/flags.go`, for the older default only
- The GitHub repository `kubernetes-sigs/cluster-autoscaler` at tag `v0.0.0-k8s.v1.37.1`, under `pkg/`: `FAQ.md`, `config/flags/flags.go`, `loop/trigger.go`, `core/static_autoscaler.go`, `core/podlistprocessor/`, `core/scaleup/orchestrator/`, `estimator/`, `expander/`, `clusterstate/clusterstate.go`, `utils/backoff/`, `processors/nodeinfosprovider/`, `core/scaledown/`, `simulator/cluster.go`, `simulator/utilization/info.go`, `simulator/drainability/rules/`, `utils/drain/drain.go`, `utils/taints/taints.go`, `metrics/metrics.go`

Karpenter, read on 2026-12-28:

- The GitHub repository `aws/karpenter-provider-aws` at tag v1.16.0. The documentation for this version is under `website/content/en/preview/`: `concepts/disruption.md`, `concepts/nodepools.md`, `concepts/nodeclasses.md`, `concepts/scheduling.md`, `concepts/capacitybuffers.md`, `reference/settings.md`, `reference/metrics.md`, `upgrading/upgrade-guide.md`, `upgrading/compatibility.md`. Also `pkg/apis/crds/`, `pkg/controllers/interruption/`, `pkg/providers/instance/`, `pkg/cache/cache.go`, `charts/karpenter/values.yaml`
- The GitHub repository `kubernetes-sigs/karpenter` at tag v1.16.0, under `pkg/`: `apis/v1/nodepool.go`, `controllers/provisioning/`, `controllers/disruption/`, `controllers/nodeclaim/`, `controllers/node/termination/`, `controllers/state/statenode.go`, `utils/disruption/disruption.go`, `utils/pdb/pdb.go`, `utils/pod/scheduling.go`

## Self-check questions

1. The CPUs of all nodes are at 95%. No pod is pending. What does a node autoscaler do?
2. A pod is pending with a scheduling gate. Why does no node appear, and why is that right?
3. Cluster Autoscaler ordered three nodes a minute ago. The pods are still pending. Why does the next loop not order three more?
4. A node has been below 50% for hours. It runs one pod of a Deployment with an `emptyDir` named `tmp`. Why does it stay, and what is the smallest change?
5. The last scale-up was at 09:00, and a node has been unneeded since 09:06. What is the earliest time at which Cluster Autoscaler deletes it, with default settings?
6. A NodePool has 8 nodes, of which one is NotReady, and the default budget. How many nodes may Karpenter consolidate now?
7. Why can Karpenter keep one large node although two small ones would be cheaper?
8. A node reaches `expireAfter`. It holds a pod with `do-not-disrupt`, and no `terminationGracePeriod` is set. What happens?

> [!success]- Answers
> 1. Nothing. The signal is an unschedulable pod, not the load. Pod autoscaling has to create more pods first.
> 2. The reason in the condition is `SchedulingGated`, not `Unschedulable`. The gate says "not yet". A node would be idle until the gate is removed.
> 3. Ordered nodes that are not ready yet are added to the simulation as upcoming nodes. The pods fit on them, so they are not counted as unschedulable any more.
> 4. A disk-backed `emptyDir` counts as local storage and blocks the removal by default. The smallest change is the pod annotation `cluster-autoscaler.kubernetes.io/safe-to-evict-local-volumes: "tmp"`.
> 5. Shortly after 09:16. The pause after the scale-up ends at 09:10, and the node must be unneeded for more than 10 minutes. Both clocks run at the same time, and the later end counts.
> 6. None. roundup(8 x 10%) = 1, minus 1 node that is NotReady, is 0.
> 7. When it adds pods, it only asks whether any type can hold them all, not whether a split would be cheaper. And consolidation never replaces one node by more than one.
> 8. The drain starts, because expiration is forceful. The other pods leave, and this pod is not evicted. The node stays half empty until the pod ends or somebody acts. With a `terminationGracePeriod`, the pod would be deleted before the deadline.

**Next:** [[07 - Node Resource Managers - CPU, Memory and Topology]]
