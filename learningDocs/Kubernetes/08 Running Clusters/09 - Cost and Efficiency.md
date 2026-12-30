#kubernetes #operations

# Cost and Efficiency

> [!abstract] What you will learn
> - What you pay for in a cluster, and why a pod has no price of its own.
> - How to split a node into reserved, requested, used and idle capacity, and which mechanism controls each part.
> - Every cost driver, from requests that are too large to disks that nobody mounts, with the place where its mechanism is explained.
> - How OpenCost divides the cost of a node among namespaces, including idle and shared cost, calculated by hand.
> - Which arithmetic the Vertical Pod Autoscaler uses for rightsizing, and which peaks it forgets.
> - How the interruption of a spot machine reaches your pods, and why two minutes can be too short.
> - How to decide between density and availability, and between many small clusters and few large ones.

## Summary

A cluster is billed for **machines and attached resources**: nodes, disks, load balancers, network traffic, control planes and stored logs. It is not billed for pods. A pod costs money only because it keeps a node in the cluster.

Three amounts must be kept apart for every node:

- **Provisioned**: what you pay for.
- **Requested**: what the pods have reserved. The scheduler and the node autoscalers look only at this.
- **Used**: what the processes consume.

The distance between provisioned and requested is **idle** capacity. The distance between requested and used is reserved but **unused** capacity. Different people can close these two gaps: the platform team closes the first with packing and node autoscaling, the application team closes the second by correcting requests.

The facts that explain most surprises:

- **Lower requests save nothing until a node disappears.** Rightsizing without consolidation only makes the idle part larger.
- **Low usage does not remove a node.** A node with 90% requested and 5% used is full.
- **Part of the idle capacity is deliberate.** It is the reserve for a failed zone, a rollout or a load peak. Decide its size instead of discovering it.
- **Allocation is a convention.** OpenCost charges the larger of request and usage. It then needs a rule for idle and shared cost, and you choose the rule.
- **Things outside the nodes outlive the pods.** Disks and load balancers can cost money long after the application is gone.

Kubernetes behaviour here is that of v1.38.0. Vendor pages were read on 2026-12-28, unless another date is given. I mostly say *what* is charged and not *how much*, because prices change. The few prices are dated.

> [!info] How the vendor facts were read
> The statements about Amazon EKS (user guide and best practices guide), the GKE fee and Spot VMs on GKE, and the AKS tiers and spot node pools were compared with the text of the pages or with Microsoft's price list. The other vendor statements rest on a summary that a fetch tool made of the page: the prices of EKS control planes, the rules for traffic between zones, NAT gateways and load balancers at all three providers, and the Spot pages of Amazon EC2 and Compute Engine. The same is true of the FinOps Foundation's pages. Check those on the provider's page before you calculate with them.

> [!info] Two meanings of "resource"
> In this file, "resource" means something that is consumed or paid for, such as CPU, memory or a disk. It does not mean an API endpoint type.

## The cost model

### What the bill contains

| You pay for | Billed by | Exists because of |
|---|---|---|
| Nodes | Time that the machine exists | A node group, or a machine that an autoscaler ordered |
| Node disks and persistent volumes | Provisioned size and time | The machine image, a PersistentVolumeClaim |
| Control plane | Usually time per cluster, or your own machines | The cluster |
| Load balancers | Time or number of rules, plus processed traffic | A Service of type `LoadBalancer`, an Ingress, a Gateway |
| Traffic between zones and to the internet | Bytes, depending on the provider | Placement of clients and servers |
| NAT gateways | Time and processed bytes | Private nodes that call the outside |
| Logs, metrics, traces | Bytes taken in, and storage time | What the applications write, and how long you keep it |

NAT is network address translation: many private addresses share a public one ([[15 - NAT, Firewalls and Middleboxes]]).

There are products that turn this around. GKE Autopilot in its pod-based billing model charges for the requests of running pods and not for unallocated space or system overhead (GKE pricing page). Then the idle capacity is the provider's problem, and your requests are directly your bill. The rest of this file assumes the normal case, where you pay for nodes. On your own hardware the price is the purchase, power and rent, spread over time. The mechanisms are the same.

### One node, taken apart

The kubelet subtracts reservations from the machine's capacity. The rest is **allocatable** ([[04 - Node Operating System, Kernel and Runtime Setup]]). The scheduler hands out allocatable capacity by requests ([[08 - Resource Requests, Limits and Quality of Service]]).

```mermaid
flowchart TD
  C["Capacity: what you pay for"] --> R["Reserved: kubelet, runtime, system, eviction threshold"]
  C --> A["Allocatable"]
  A --> D["Requested by DaemonSet pods"]
  A --> W["Requested by workload pods"]
  A --> I["Not requested: idle"]
  W --> U["Used"]
  W --> N["Requested, but not used"]
```

The usage of the whole node is a product of three ratios. Each has its own owner:

```text
used / capacity = (allocatable / capacity) x (requested / allocatable) x (used / requested)
                    reservations               packing                    request quality
```

This is my way of writing it. Its value is that it shows where work pays off. If packing is at 90% and request quality at 30%, a better packing cannot help much.

The decomposition is a model with one blur. A pod may use more CPU or memory than it requested. Usage then falls into the "idle" part of the drawing. That is why idle capacity is not always free to give away: a pod without requests may live from it.

### What a node decision costs

Money is spent in steps of whole nodes. Between two steps nothing changes on the bill. This has three consequences:

1. A saving is real only when a node is removed, replaced by a cheaper one, or not added.
2. The last pod that no longer fits costs a whole node.
3. Large nodes make large steps, small nodes make small steps.

## The cost drivers

### Requests that are too large

**Mechanism.** The scheduler adds up requests, never usage. Node autoscalers do the same, in both directions. The Node Autoscaling page of the documentation says that correct requests are as important for the cost-effectiveness of a cluster as node utilization.

**Why people request too much.** The one who sets the request carries the risk of a value that is too low, and usually does not see the cost of one that is too high. The number is often copied from another service. This is why showback, described below, belongs to the technical measures.

**A built-in part.** A HorizontalPodAutoscaler (HPA) with a CPU target of 60% keeps average usage near 60% of the requests. About 40% of the requests is then unused by design, as headroom until new pods are ready. A higher target is cheaper and leaves less time to react ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]).

The opposite error is not free either. A pod with requests that are too low is packed onto a node that cannot serve it at its peak. The result is slow responses, evictions or killed containers.

### Fragmentation

**Fragmentation** is free capacity that no waiting pod can use. There are two forms:

- **The rest is too small.** A node with 3.6 CPUs for workloads holds one pod of 2 CPUs. 1.6 CPUs are left.
- **The shape is wrong.** CPU is fully requested and half of the memory is free, or the other way round. The free memory is stranded.

What helps:

- **Machine types that match the ratio of CPU to memory of your pods.** Karpenter chooses from many types. Cluster Autoscaler chooses among your node groups ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).
- **Pod sizes that divide the node well.** 1.8 CPUs instead of 2 can double the number of pods on a node. Example 2 calculates it.
- **Bin packing in the scheduler.** By default `NodeResourcesFit` scores with `LeastAllocated` and prefers the emptiest node. The strategy `MostAllocated` prefers the fullest one that still has room ([[02 - Scheduler Plugins One by One]]). It saves nothing by itself. It empties other nodes, so that an autoscaler can remove them.
- **Consolidation.** Cluster Autoscaler removes nodes whose requests are at or below 50% by default, if their pods fit elsewhere. Karpenter also replaces a node by a cheaper one.

Placement rules cause fragmentation too. Required anti-affinity between replicas means one node per replica. A separate node pool with a taint for each team means a half-empty last node for each team ([[03 - Placement - Affinity, Taints and Topology Spread]]).

### Overhead on every node

Each node pays an entry fee before the first workload pod runs:

- The **reservations**. Published formulas take a larger share of small machines. The formulas are compared in [[04 - Node Operating System, Kernel and Runtime Setup]].
- The **DaemonSet pods** ([[06 - DaemonSets]]): network plugin, storage driver, log and metric agents, security agents. Their requests are the same on each node, whatever its size.

A DaemonSet with 500m costs 5 CPUs on 10 nodes and 20 CPUs on 40 nodes. With equal total capacity, 160 CPUs, that is 3.1% on 10 nodes of 16 CPUs and 12.5% on 40 nodes of 4 CPUs.

This speaks for large nodes. Four things speak against them: one failure takes more with it, the steps are larger, the number of pods per node is limited, and removing one moves more pods. A middle size is usual. **Rule of thumb:** choose the size at which overhead is below about 10% and one lost node is below about 10% of the capacity. These limits are mine. Test them with your own DaemonSet requests and your number of nodes.

### Capacity that is idle on purpose

| Reserve for | Size | Mechanism |
|---|---|---|
| Loss of one of N equal failure domains | 1/N of the total, so requests may fill at most (N - 1)/N | Topology spread, spare nodes |
| Rollouts | `maxSurge` pods for each Deployment that rolls at the same time | [[04 - ReplicaSets and Deployments]] |
| Node upgrades | One or more extra nodes while nodes are drained | [[06 - Upgrades, Version Skew and API Deprecations]] |
| Load that rises faster than nodes boot | The rise during the boot time | Placeholder pods of low priority |

With three zones, requests may use at most two thirds if the rest must carry everything after the loss of one. With two zones it is only half. A third zone is therefore cheaper for the same promise, not only safer (my derivation, for equal zones and without a node autoscaler that can order replacements in time).

**The reserve does not have to stand empty.** Work with low priority can run in it. When the reserve is needed, the scheduler preempts these pods ([[04 - Priority and Preemption]]). Batch jobs that can restart are the usual candidates.

Placeholder pods make the reserve visible and measurable. The documented method, and the priority value that works with Cluster Autoscaler, are in [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].

### Control planes

| Service | Charge for the control plane (pages read 2026-12-28) |
|---|---|
| Amazon EKS | 0.10 USD per cluster and hour in standard support, 0.60 USD in extended support. Larger provisioned control planes cost extra |
| Google GKE | 0.10 USD per cluster and hour in every mode, plus 0.50 USD in the extended period. A monthly credit covers about one zonal or Autopilot cluster |
| Azure AKS | Nothing in the Free tier according to the pricing pages, but see the note below. That tier has no financially backed availability agreement. Standard and Premium are charged. Microsoft's retail price list for East US (read 2026-12-29) has these meters, in USD per hour: 0.10 for "Uptime SLA" in the Standard tier, 0.60 for "Long Term Support", which needs the Premium tier, and 0.16 for the hosted control plane of AKS Automatic |

> [!question] Check the AKS Free tier in your own cost report
> Two Microsoft sources differ (both read 2026-12-29). The AKS pricing page says "Free (only pay for underlying resources)". Microsoft's retail price list, however, has a meter named `FreeTierInfrastructureCost Uptime SLA` at 0.05 USD per hour, effective since 2026-10-01. No announcement that explains it was found. [[03 - GKE and AKS - What Differs]] has the details.

Two consequences. An **old version** can cost six times as much per cluster at EKS and GKE, so a late upgrade has a price. And a fee per cluster matters for many small clusters, not for one large one.

If you run the control plane yourself, you pay for its machines. Three of them for high availability are a fixed cost before the first application ([[05 - High Availability Control Planes]]).

### Traffic between zones

By default, a Service sends each connection to any ready endpoint. With clients and servers spread evenly over three zones, two of three connections leave the zone. Whether that costs money depends on the provider:

| Provider | Between zones of one region |
|---|---|
| AWS | Charged for each resource in both directions, outbound and inbound. In the usage report it is `DataTransfer-Regional-Bytes` |
| Google Cloud | Charged per GiB of data transferred to a different zone. Free within a zone over internal addresses |
| Azure | Not charged, says the page about availability zones |

The Kubernetes answer is `trafficDistribution: PreferSameZone` on the Service. It keeps traffic in the zone while a ready endpoint exists there. The documentation names cost as one of its purposes. It also warns: endpoints in a busy zone can become overloaded, because the load is no longer spread over all. Combine it with topology spread. The older annotation for topology-aware routing decides by itself when to set hints, and often does not. Both are explained in [[04 - Services and EndpointSlices]].

Not all cross-zone traffic goes through a Service:

- **Load balancers** that send to a node port on any node, from where kube-proxy forwards to a pod in another zone. Sending directly to pod addresses avoids this second hop ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]).
- **Replication** of databases and message brokers. It crosses zones because that is its purpose.
- **Metrics and logs** that agents send to a central store.
- **NAT gateways.** Nodes without one in their own zone send their traffic across a zone border first. AWS recommends one gateway per zone for heavy traffic. That adds an hourly charge for each.

NAT gateways deserve a look of their own. AWS and Google Cloud charge for the time *and* for each processed byte. Image pulls and calls to the provider's own storage can pass through them without need. AWS recommends private endpoints for its services. A gateway endpoint for S3 has no hourly and no transfer charge (EKS Best Practices Guide).

### Load balancers for each Service

Each Service of type `LoadBalancer` normally creates its own load balancer or forwarding rule. AWS charges for each hour that one runs, plus a capacity unit for its load, plus public IPv4 addresses. Google Cloud charges for forwarding rules and processed data. Azure charges for rules and processed data.

One entry point for many HTTP services replaces many load balancers: an ingress controller ([[08 - Ingress]]) or a Gateway ([[09 - The Gateway API]]). The price is a shared component that all of them depend on. A quota on `services.loadbalancers` keeps the number small.

> [!warning] Delete Services before you delete a cluster
> The load balancer is removed by a controller that reacts to the deletion of the Service. If the cluster goes first, nobody is left to do it. The EKS documentation tells you to delete Services with an external address and all Ingresses before the cluster, because the load balancer otherwise remains.

### Storage that outlives its claim

You pay for the provisioned size of a volume, not for the bytes in it. It exists until it is deleted at the storage system. These are the ways to forget one ([[02 - Persistent Volumes, Claims and Storage Classes]]):

| What is left | Why |
|---|---|
| A PersistentVolumeClaim without a pod | Deleting a Deployment or a pod does not delete its claims. Generic ephemeral volumes are the exception |
| Claims of a StatefulSet after a scale-down or deletion | `persistentVolumeClaimRetentionPolicy` is `Retain` for both cases by default ([[05 - StatefulSets]]) |
| A PersistentVolume in phase `Released` | Its reclaim policy is `Retain`. The disk waits for a person |
| A disk without any object | The cluster was deleted, or somebody removed a finalizer |
| Snapshots | They have their own life and policy ([[04 - Volume Snapshots, Clones and Data Sources]]) |

Volumes can grow but not shrink. A claim of 1 TiB with 50 GiB of data stays at 1 TiB until the data is moved.

Since v1.37, each bound claim has a condition `Unused` that says since when no unfinished pod refers to it (gate `PersistentVolumeClaimUnusedSinceTime`, beta, on by default). It is the best starting point for a clean-up.

### Logs, metrics and traces

The volume of telemetry depends on what applications write, not on how much work they do. It is often charged three times: for transfer, for taking it in, and for storage.

- **Logs:** a debug level left on, one line per health check, full request bodies. The kubelet keeps up to 5 files of 10 MiB per container by default. That limits the node, not the central store.
- **Metrics:** each combination of label values is its own time series. A label with a pod name or user ID multiplies them. Short scrape intervals multiply the samples.
- **Retention:** CloudWatch Logs at AWS keeps logs forever unless you set a limit (EKS Best Practices Guide).

Details are in [[01 - Logging]] and [[02 - Metrics and Monitoring]].

### Discounts are not efficiency

Discounts for commitments, such as reserved capacity, change the price of a node and not the amount of waste. The order matters. **Rule of thumb:** reduce first, then commit to what is left. A commitment for nodes that you no longer need cannot be consolidated away. Test it by comparing the commitment with the lowest number of nodes of the last month.

## Measuring and allocating cost

### Why it needs a model

A bill says "this machine, 24 hours". It does not know namespaces. To get from machines to teams you need three inputs: prices, the size and life of each node, and the requests and usage of each container. And you need rules for what nobody ordered.

The FinOps Foundation, an organisation for the financial management of cloud use, compares the two simple bases in "Calculating Container Costs" (page last updated 2026-03-16):

| Basis | For it | Against it |
|---|---|---|
| Requests | All costs can be allocated, and teams have a reason to request less | Teams may request too little. Pods without requests are free |
| Usage | Each team pays only what it consumes | Nobody pays for the rest. A target of 100% use is unrealistic |

### OpenCost

**OpenCost** is a vendor-neutral specification and an implementation of it, an incubating project of the Cloud Native Computing Foundation. It was originally developed and open sourced by Kubecost. This section describes v1.122.0 (released 2026-12-17), its specification (v0.1 by file name) and the documentation of the same month.

The specification starts from the top:

```text
total cluster cost = asset costs + overhead costs
asset costs        = workload costs + idle costs
```

- **Assets** are nodes, volumes, attached disks, load balancers and network traffic. **Overhead** is, for example, the management fee of the cluster.
- Assets have two kinds of cost. **Allocation costs** grow with time whether you use the asset or not, such as a CPU hour. **Usage costs** grow with units, such as a byte sent. Only allocation costs can be idle.
- **Workload cost** of a container is `max(request, usage)` for CPU, memory and GPU. A volume counts with its requested capacity.
- **Idle cost** is asset cost minus workload cost.
- **Shared costs** benefit everybody, such as `kube-system`. The specification lists three ways to divide them: evenly, in proportion to consumption, or by another metric such as traffic.

**Why the larger of the two?** A request blocks capacity even if it is not used. Usage above the request takes capacity that somebody must provide. Both cause cost. With `max`, neither a large unused request nor a missing request is free.

**Prices per CPU and GiB.** Providers often price only the whole machine. The specification then takes base prices for CPU, memory and GPU, keeps their ratio, and scales them until their sum equals the price of the node. The split between CPU and memory is thus an assumption. The sum is not.

### What the numbers do and do not contain

- **It needs a metrics store.** OpenCost reads from Prometheus: node size, requests and limits, and claims, as published by exporters such as kube-state-metrics, and the usage of containers from the kubelet.
- **Prices are list prices.** The documentation says that there is currently no reconciliation between the on-demand prices and the real bill. Cloud Costs, a separate view, reads the bill, with a delay of up to about a day. It needs access to the provider's billing data. Discounts have to be entered as custom prices.
- **On your own hardware** it uses default prices, which are derived from a cloud region. Replace them.
- **"Idle" includes the reservations.** The cost of a node comes from its capacity, not from its allocatable amount (derived from `pkg/costmodel/costmodel.go` and the capacity queries). A perfectly packed node still shows some idle cost.
- **The maximum is taken before the average.** The larger of request and usage is exported as a metric and then averaged over the window (derived from `getContainerAllocation` in `pkg/costmodel/costmodel.go`). A container with a request of 1 CPU that uses 0 CPUs half of the time and 2 CPUs in the other half is charged for (1 + 2) / 2 = 1.5 CPUs, although request and average usage are both 1.
- **Costs without a pod** appear as `__unmounted__`, for example a claim that no pod mounts. Idle cost appears as `__idle__`. Both are worth reading first.

The query decides about idle cost:

| Parameter of `/allocation` | Effect |
|---|---|
| `aggregate=namespace` | Group by namespace. Labels, controllers and others are possible |
| `includeIdle=true` | Show idle cost as its own row |
| `shareIdle=true` | Divide it in proportion to each workload's cost, for CPU and memory separately |
| `idleByNode=true` | Calculate it per node and not per cluster |

`idleByNode` matters if node pools belong to teams. Without it, a team with well-filled nodes also pays for the half-empty nodes of another team.

OpenCost is not the only source. AWS, for example, can write the cost of single EKS pods into its usage report as *split cost allocation data*. Compare methods before you compare numbers.

### Who pays for idle and shared cost?

There is no correct answer, only incentives:

| Rule | Incentive | Risk |
|---|---|---|
| Idle as a cost of the platform team | The team that can consolidate sees the waste | Applications do not see the full cost |
| Idle divided by consumption | The sum equals the bill | A team pays more because another one left, without having changed anything |
| Shared cost divided evenly | Simple | Small teams pay too much |
| Shared cost by consumption | Seems fair | The cost of one log-heavy team may be hidden in it |

**Rule of thumb:** show three columns, own cost, share of idle, share of the platform. A single sum hides who can act. Test it: ask a team what it would change after reading its report.

## Rightsizing

**Rightsizing** means setting requests from measured usage. The general rules, and why memory needs more care than CPU, are in [[08 - Resource Requests, Limits and Quality of Service]]. Here is the arithmetic of one public implementation, the recommender of the Vertical Pod Autoscaler (VPA), version 1.8.1. In mode `Off` it only advises.

```text
target      = 90th percentile x 1.15
lower bound = 50th percentile x 1.15 x (1 + 0.001 / days)^-2
upper bound = 95th percentile x 1.15 x (1 + 1 / days)
```

The factor 1.15 is the safety margin (`--recommendation-margin-fraction`, 0.15). `days` is the length of the history, or less if samples are missing. CPU uses all samples. Memory uses the peak of each 24 hours. A minimum of 25m and 250Mi per pod applies.

### What the recommender forgets

Samples lose half of their weight every 24 hours. That makes it follow a new version quickly. It also has consequences that I derived from the histogram code (`pkg/recommender/model/aggregations_config.go` and `util/histogram.go`):

- **Short CPU peaks are above the target.** The 90th percentile ignores what happens in less than about 10% of the weighted time. A peak of one hour a day is 4% of the day. The pod gets less than it needs in this hour, unless idle CPU is there.
- **Weekly and monthly peaks disappear.** A CPU sample that is seven days old has 1/128 of its first weight.
- **One high memory peak counts for about three days.** With one replica and eight daily peaks, a single high value determines the 90th percentile while it is the newest, one or two days old. When it is three days old, its share is 6.3%, below 10%, and the target falls back to the normal days.

So a job at the end of the month is unknown to the VPA. Set `minAllowed` to the value you know, or choose the request by hand from a longer history.

> [!warning] A recommendation is not a memory limit
> The target may lie below a peak that was seen last week. If you also use it as the limit, the next such peak is an out-of-memory kill. The VPA then raises the value after the damage.

### From smaller requests to a smaller bill

1. The new requests are active in the pods. For a Deployment that means a rollout, an eviction or an in-place resize.
2. The sum of the requests on the nodes falls.
3. The node autoscaler sees that pods of one node fit elsewhere, or that a cheaper machine would do.
4. It drains and removes the node, unless something blocks it.

Steps 3 and 4 fail quietly. Typical blockers are a PodDisruptionBudget of zero, local storage, minimum group sizes and spread rules. They are listed in [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].

## Spot and preemptible capacity

Cloud providers sell spare machines at a discount and take them back when they need them. The names are Spot Instances (AWS), Spot VMs (Google Cloud, Azure).

| | Notice before the end | Notes (pages read 2026-12-28) |
|---|---|---|
| AWS | 2 minutes before stop or terminate. None if you chose hibernation | In the instance metadata and as an event, on a best-effort basis. AWS recommends checking every 5 seconds |
| Google Cloud | Up to 30 seconds of shutdown, best effort | An additional notice of 120 seconds can be configured. No service level agreement |
| Azure | 30 seconds | Events inside the machine are opt-in and best effort. No service level agreement |

The machine can also be unavailable when you ask for it. A design must survive both: a short goodbye, and no replacement of the same kind.

### How the interruption reaches Kubernetes

Kubernetes has no object for "this machine will be taken away". The message must be translated. There are three paths:

```mermaid
flowchart TD
  I["Provider announces the interruption"] --> H{"Is there a handler?"}
  H -->|"yes: Karpenter, node termination handler, managed node group"| T["Taint or cordon the node, evict pods through the API"]
  H -->|"no, but the system shuts down in an orderly way"| G["Kubelet: graceful node shutdown, if periods are set"]
  H -->|"no, and the machine just ends"| L["Containers die without a signal"]
  T --> E["Machine ends"]
  G --> E
  L --> E
  E --> D["Heartbeats stop. If the machine is deleted, the cloud controller removes the Node object"]
  D --> P["Pod garbage collection removes what is left"]
```

**Path 1: a handler that drains.** On AWS there are several. Karpenter reads a message queue, if one is configured. EKS managed node groups react by themselves. For other groups, the AWS Node Termination Handler watches the instance metadata or a queue. All evict through the API. A replacement pod is created as soon as the old one has its `deletionTimestamp`.

**Path 2: graceful node shutdown.** The kubelet notices the shutdown of the operating system and stops the pods itself ([[10 - Disruptions, Eviction and Graceful Shutdown]]). GKE uses this. Of its default 30 seconds, ordinary pods get 15 and critical system pods the other 15. A larger `terminationGracePeriodSeconds` does not extend this.

**Path 3: nothing.** The containers die without a signal. If the machine is deleted, the cloud controller removes the Node, and replacements come after about 80 to 145 seconds. If the machine still exists but is stopped, it takes about 340 to 360 seconds with default tolerations ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). AKS deletes interrupted machines by default, and also offers to keep them deallocated.

### What the earlier mechanisms do here

| Mechanism | With an interruption |
|---|---|
| PodDisruptionBudget | A handler that evicts through the API must respect it. The provider does not. A tight budget can therefore use up the notice, and the pod is killed anyway |
| `terminationGracePeriodSeconds` | Useful only up to what is left of the notice. EKS recommends 30 seconds or less on Spot |
| Topology spread | Limits how many replicas one interruption takes. It does not help if a whole type of machine is taken in one zone |
| Taints and tolerations | Keep pods away that must not run there. AKS taints spot node pools by itself. EKS managed node groups only label them |
| Many machine types | More pools of spare capacity. AWS and Karpenter recommend it |
| Fallback to normal machines | Needs a rule: the `priority` expander, or both capacity types in a Karpenter NodePool |
| Job failure policy | `DisruptionTarget` lets a Job not count an interruption as a failure ([[07 - Jobs and CronJobs]]) |

Kubernetes does not know that a node is cheap. You say it with labels and taints. In this example the label and the taint are invented names that you would set on the node pool:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: thumbnailer
  namespace: shop
spec:
  replicas: 6
  selector:
    matchLabels:
      app: thumbnailer
  template:
    metadata:
      labels:
        app: thumbnailer
    spec:
      terminationGracePeriodSeconds: 25
      tolerations:
        - key: example.com/capacity
          operator: Equal
          value: spot
          effect: NoSchedule
      affinity:
        nodeAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              preference:
                matchExpressions:
                  - key: example.com/capacity
                    operator: In
                    values: ["spot"]
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app: thumbnailer
      containers:
        - name: thumbnailer
          image: registry.example.com/thumbnailer:2.1.0
          resources:
            requests:
              cpu: 500m
              memory: 512Mi
            limits:
              memory: 512Mi
```

The toleration *allows* the spot nodes. The affinity *prefers* them. If there are none, the pods run elsewhere. After spot capacity returns, they stay where they are, because the scheduler never moves a running pod.

**What does not belong there.** Single replicas that must stay up, databases without a tested failover, and the components that handle the interruption or order new nodes. The EKS documentation recommends normal machines for cluster tools and stateful applications.

## Density versus availability

Every rule that makes an application safer keeps capacity free or prevents packing. This is not a mistake. It is a price, and it should be a decision.

| Choice | For density | For availability | What it costs |
|---|---|---|---|
| Scheduler score | `MostAllocated` | `LeastAllocated` (default) | Spread load keeps nodes half full |
| Spread over nodes | None | Required anti-affinity | At least as many nodes as replicas |
| Spread over zones | One zone | Three zones | Reserve for a zone, traffic between zones |
| Requests | Near the average | Near the peak | The difference, all the time |
| `maxSurge` | 0, with one pod missing | 25% or more | Room for the extra pods |
| Disruption budget | Generous | Tight | Nodes that cannot be consolidated |
| Node size | Large | Medium | More DaemonSet overhead |
| Reserve for nodes | None, wait for the autoscaler | Placeholder pods | The size of the placeholders |

The table is my summary. A way to use it:

1. **Sort applications into two or three classes** by the damage of an outage. Most clusters have a few critical applications and many that may restart.
2. **Give each class its own rules.** Zone spread and a reserve for the first. Packing, spot capacity and low priority for the last.
3. **Let the last class run in the reserve of the first.** Priority decides who yields.
4. **Prefer soft spread rules** where a violation is acceptable. `ScheduleAnyway` does not hold a node open by itself. Karpenter, however, first treats preferences as required.

Consolidation is itself a source of disruption. Each removed node restarts pods. A saving of one small node is not worth ten restarts of a slow application. Karpenter's budgets and its `Balanced` policy exist for this.

## Quotas, showback and chargeback

**Showback** means that teams see their cost. **Chargeback** means that the cost is booked to their budget. The FinOps Foundation describes the difference as one of formality, and says that showback is always needed, while chargeback is not needed in every organisation.

A **ResourceQuota** is something else. It limits what a namespace may *reserve*, before the money is spent. It is not a report and not a reservation ([[11 - Multi-Tenancy]]).

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: budget
  namespace: shop
spec:
  hard:
    requests.cpu: "20"
    requests.memory: 64Gi
    requests.storage: 500Gi
    fast.storageclass.storage.k8s.io/requests.storage: 100Gi
    services.loadbalancers: "1"
```

`fast` stands for the name of an expensive StorageClass. With this quota, every new pod must state CPU and memory requests. Give defaults with a LimitRange, or pods without them are refused.

Three properties matter for cost:

- **A quota caps the driver, not the bill.** 20 CPUs of requests can live on 3 nodes or on 10.
- **A quota on limits does not save money.** Limits reserve nothing. It does limit overcommitment.
- **A generous quota is quickly read as a target.** Set it from the measured requests plus planned growth, and review it.

Attribution needs a key. **Rule of thumb:** put the owner on the namespace as a label, and do not allow namespaces without it (an admission policy can check this, see [[05 - Admission Control, Webhooks and CEL Policies]]). Labels on single pods are forgotten more often. To test it, look at the share of the cost that has no owner.

## Many small clusters or few large ones

This section is only about cost. The limits of size are in [[08 - Scale Limits and Performance]], isolation in [[11 - Multi-Tenancy]], operation in [[05 - Multi-Cluster Kubernetes]].

| Cost | Many small clusters | Few large clusters |
|---|---|---|
| Control plane | One each | Shared |
| Add-ons (DNS, ingress, monitoring, policy engines) | One set each, often with 2 or 3 replicas | One set, somewhat larger |
| DaemonSets | The same per node | The same per node |
| Reserve for a failed node or zone | In each cluster | Shared. One spare node protects all |
| Rest on the last node | In each cluster | Once |
| Load peaks | Each cluster is sized for its own peak | Peaks at different times balance each other |
| Attribution | Easy: the cluster is the unit | Needs a model such as OpenCost |
| Work for upgrades | Once per cluster | Fewer, but each affects more |
| Special machines | Only where they are needed | Only where they are needed |

Large clusters win or draw in every row about machines. They lose in attribution and in the damage of one mistake. Virtual clusters and hosted control planes lie between the two: they share nodes, and give each tenant an API of its own ([[11 - Multi-Tenancy]]).

A second cluster is justified by isolation, by region or by a different upgrade rhythm. "It is easier to bill" is a weak reason, because a report is cheaper than a control plane, add-ons and spare nodes.

## Common wastes and how to find them

| Waste | How to detect it | Fix |
|---|---|---|
| Requests far above usage | Requests minus usage, per namespace (queries under Debugging) | Rightsizing, then consolidation |
| Pods without requests | Pods whose QoS class is `BestEffort` | LimitRange, quota |
| Half-empty nodes that stay | "Allocated resources" in `kubectl describe node`, events of the autoscaler | Remove the blocker |
| Stranded memory or CPU | Requested share of CPU and of memory differ widely on the same nodes | Other machine types |
| Small nodes full of agents | Sum of DaemonSet requests divided by allocatable | Larger nodes, fewer agents |
| Development environments at night | Usage near zero outside working hours | Scale to 0 on a schedule |
| Forgotten Deployments | No traffic and hardly any CPU for weeks | Ask the owner, scale to 0, delete later |
| Claims without a pod | Condition `Unused` with status `True` | Check the data, then delete |
| `Released` volumes | `kubectl get pv`, column STATUS | Save or delete, including the disk |
| Disks and load balancers without a cluster | Compare the provider's list with the objects of all clusters | Delete, and tag resources with the cluster name |
| One load balancer per Service | Services of type `LoadBalancer` | Ingress or Gateway, quota |
| Traffic between zones | `DataTransfer-Regional-Bytes` at AWS, or flow logs | `trafficDistribution`, spread |
| Image pulls through NAT | Processed bytes of the gateway | Registry in the region, private endpoints |
| Old Kubernetes version | Extended support on the bill | Upgrade |
| Debug logs and unlimited retention | Bytes per namespace in the log store | Log level, filters, retention |
| Idle GPUs | Requested devices compared with their utilisation | Sharing, queues ([[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]) |

## Worked examples

> [!info] These examples are illustrative
> I calculated them from the formulas and versions named in this file and checked the sums with a small script. Nothing was run on a cluster. Machine sizes, prices, boot times and loads are invented. The invented currency is "credits". Real prices are marked as such.

### Example 1: decomposition of one node

The node is the one from [[04 - Node Operating System, Kernel and Runtime Setup]]: 16 CPUs, 64,512 MiB, of which 15,600m and 60,940 MiB are allocatable. DaemonSet pods request 600m and 2,048 MiB. Workloads request 10,800m and 38,912 MiB. The workloads use 3,600m and 24,000 MiB, and no pod uses more than its request.

| Part | CPU | Share | Memory | Share |
|---|---|---|---|---|
| Reserved | 400m | 2.5% | 3,572 MiB | 5.5% |
| DaemonSet requests | 600m | 3.75% | 2,048 MiB | 3.2% |
| Workloads, used | 3,600m | 22.5% | 24,000 MiB | 37.2% |
| Workloads, requested but not used | 7,200m | 45% | 14,912 MiB | 23.1% |
| Not requested | 4,200m | 26.25% | 19,980 MiB | 31.0% |
| **Sum** | **16,000m** | **100%** | **64,512 MiB** | **100%** |

Now the product for CPU. Assume that the DaemonSet pods use 200m, so 3,800m of the 11,400m requested are used.

```text
15,600 / 16,000  x  11,400 / 15,600  x  3,800 / 11,400  =  0.975 x 0.731 x 0.333  =  23.75%
```

The weakest factor is the last one. The largest single block is CPU that is requested and not used, 45% of the machine. Better packing could gain at most the 26.25%.

### Example 2: fragmentation

Ten pods request 2 CPUs each. Memory is not the limit. Each node loses 400m to reservations and DaemonSets on the small type, and 500m on the large one.

| Node type | Free for workloads | Pods per node | Nodes | CPUs paid | Of which requested by the pods |
|---|---|---|---|---|---|
| 4 CPUs | 3.6 | 1 | 10 | 40 | 20, or 50% |
| 16 CPUs | 15.5 | 7 | 2 | 32 | 20, or 63% |

Now measure the pods and find that 1.8 CPUs are enough:

| Node type | Pods per node | Nodes | CPUs paid | Of which requested |
|---|---|---|---|---|
| 4 CPUs | 2 | 5 | 20 | 18, or 90% |
| 16 CPUs | 8 | 2 | 32 | 18, or 56% |

10% less request halved the bill on small nodes and changed nothing on large ones. The result depends on where the step lies, not on the percentage.

### Example 3: one node, four namespaces

A node has 8 CPUs and 32 GiB and costs 0.36 credits per hour. The base prices are 0.04 per CPU hour and 0.005 per GiB hour.

**Prices.** 8 x 0.04 + 32 x 0.005 = 0.48. The node costs 0.36, so both are scaled by 0.36 / 0.48 = 0.75. One CPU costs 0.03 per hour or 0.72 per day. One GiB costs 0.00375 per hour or 0.09 per day. The node costs 5.76 + 2.88 = 8.64 per day.

**Workload cost.** The load is constant all day. The larger value counts.

| Namespace | CPU request / used | Counts | Memory request / used | Counts | CPU cost | Memory cost | Sum |
|---|---|---|---|---|---|---|---|
| `shop` | 2 / 1 | 2 | 6 / 4 GiB | 6 | 1.44 | 0.54 | **1.98** |
| `data` | 1 / 1.5 | 1.5 | 8 / 8 GiB | 8 | 1.08 | 0.72 | **1.80** |
| `batch` | none / 0.5 | 0.5 | none / 1 GiB | 1 | 0.36 | 0.09 | **0.45** |
| `kube-system` | 0.5 / 0.2 | 0.5 | 1 / 1 GiB | 1 | 0.36 | 0.09 | **0.45** |
| Sum | | 4.5 | | 16 | 3.24 | 1.44 | **4.68** |

**Idle cost.** CPU: 5.76 - 3.24 = 2.52. Memory: 2.88 - 1.44 = 1.44. Together 3.96, or 46% of the node.

**Sharing idle cost** in proportion, separately for each resource. `shop` has 2 of 4.5 CPUs and 6 of 16 GiB, so it gets 2.52 x 2/4.5 = 1.12 and 1.44 x 6/16 = 0.54.

**Sharing `kube-system`** in proportion to what the other three have to carry, 3.64 + 3.36 + 0.82 = 7.82. OpenCost's documented query does not do this step. I added it as a report could.

| Namespace | Own | Idle share | Subtotal | Share of `kube-system` | Total |
|---|---|---|---|---|---|
| `shop` | 1.98 | 1.66 | 3.64 | 0.38 | **4.02** |
| `data` | 1.80 | 1.56 | 3.36 | 0.35 | **3.71** |
| `batch` | 0.45 | 0.37 | 0.82 | 0.09 | **0.91** |
| `kube-system` | 0.45 | 0.37 | 0.82 | | |
| Sum | 4.68 | 3.96 | 8.64 | 0.82 | **8.64** |

What the numbers teach:

- `batch` has no requests. Billed by requests it would be free. Here it pays.
- `shop` pays 4.02, about twice its own cost. If the platform team halves the idle part, `shop` pays less without doing anything.
- `shop` uses half of its CPU and two thirds of its memory request. Weighted by cost: (0.5 x 1.44 + 0.667 x 0.54) / 1.98 = 55% efficiency. OpenCost calculates it in this way (`TotalEfficiency` in `core/pkg/opencost/allocation.go`).

### Example 4: rightsizing that saves nothing, and then half

A Deployment has 20 replicas with requests of 1 CPU and 2 GiB. The VPA has 14 days of history. For CPU, the percentiles are 150m (50th), 280m (90th) and 400m (95th). For the daily memory peaks, the 90th is 900 MiB.

```text
target CPU     = 280m x 1.15                          = 322m
lowerBound CPU = 150m x 1.15 x (1 + 0.001 / 14)^-2    = about 172m
upperBound CPU = 400m x 1.15 x (1 + 1 / 14)           = about 493m
target memory  = 900 MiB x 1.15                       = 1,035 MiB
```

The request of 1,000m is above the upper bound, so the updater would act if the mode allowed it. The sum of requests falls from 20 to 6.44 CPUs. Real values are slightly higher, because a percentile is rounded up to the end of its histogram bucket.

The nodes have 7.4 CPUs and 28 GiB free for workloads. There is one in each of three zones.

| | Pods per node possible | Nodes needed | Nodes with one per zone |
|---|---|---|---|
| Before | 7 (CPU) | 3 | 3 |
| After | 22 (CPU) | 1 | **3** |

If the minimum is one node per zone, the 68% lower request saves **nothing**. The nodes are only emptier.

The next step brings the money: replace the type. Each node now has to hold 7 pods, with 2.25 CPUs and 7.1 GiB. A machine of half the size, with 3.6 CPUs and 13 GiB free, is enough. If it costs half as much, the bill is halved. Karpenter can do this by itself. With Cluster Autoscaler you create the smaller node group.

**The check for a zone failure:** 20 pods on two nodes are 10 each, 3.22 CPUs and 10.1 GiB. This still fits.

### Example 5: traffic between zones

Service A calls Service B. Both are spread evenly over three zones. In a month, 10,000 GB flow between them, requests and responses together.

- **Default:** the server is chosen at random. The chance of another zone is 2/3, so 6,667 GB cross a zone border.
- **AWS** counts at both ends: 6,667 GB sent and 6,667 GB received, so 13,333 GB are charged.
- **Google Cloud** charges the transfer to the other zone: 6,667 GB. At 0.01 USD per GiB (page read 2026-12-28; 6,667 GB are 6,209 GiB) that is about 62 USD.
- **Azure:** 0.

With `PreferSameZone` and a healthy endpoint in each zone, nearly nothing crosses.

**And if zone c loses its endpoint of B?** All calls from there go to a and b. A third of the traffic crosses, 3,333 GB if it lasted the whole month, and a and b carry half as much again. The saving in normal times is paid with uneven load during the failure.

### Example 6: a spot node with 120 seconds

Three replicas of `api` have a PodDisruptionBudget with `maxUnavailable: 1`. By bad luck, two run on the same spot node. The grace period is 30 seconds. A handler evicts through the API. No other node has room, and a new one takes 100 seconds. A new pod needs 10 seconds to be ready.

| Second | What happens |
|---|---|
| 0 | The provider announces the interruption |
| 5 | The handler has noticed it, taints the node and evicts. Pod 1 is accepted. Pod 2 is refused with 429: only two of three pods are available, and the budget allows one missing |
| 5 | The ReplicaSet creates a replacement for pod 1. It is pending, and a node is ordered |
| 35 | Pod 1 has ended in an orderly way |
| 105 | The new node is ready |
| 115 | The replacement is ready. The budget allows one more disruption |
| about 115 | Pod 2 is evicted on the next attempt of the handler |
| 120 | The machine ends. Pod 2 had 5 of its 30 seconds |

The budget protected the number of replicas and cost pod 2 its orderly end. Better: spread the replicas over nodes, so that one interruption takes one pod. Or keep room for one pod, so that the replacement is ready at second 15.

**The same with GKE's default:** 30 seconds, 15 of them for ordinary pods. There, the kubelet ends the pods, and no budget is asked. Both pods get 15 seconds, not 30. The replacements are created when the old pods have ended.

### Example 7: ten clusters or one

Ten teams need 5 CPUs of requests each. A node has 7.4 CPUs after reservations and DaemonSets. The add-ons request 1.5 CPUs in a small cluster and 3 in the large one. Each cluster must survive the loss of one node.

| | Ten clusters | One cluster |
|---|---|---|
| Requests per cluster | 5 + 1.5 = 6.5 | 50 + 3 = 53 |
| Nodes for that | 1 | 53 / 7.4 = 7.2, so 8 |
| With one spare node | 2 | 9 |
| **Nodes in total** | **20** | **9** |
| Requested share | 6.5 / 14.8 = 44% | 53 / 66.6 = 80% |
| Control plane fee, 730 hours at 0.10 USD (EKS or GKE, 2026-12-28) | 730 USD | 73 USD |

Eleven nodes and nine fees are the price of the separation. Ten of the spare nodes protect one team each. In the shared cluster, one protects all. With a spare zone instead of a spare node, the distance would be larger still.

## Good practice

- **Set requests on every container.** **Documented** as important for the cost-effectiveness of a cluster. Autoscalers calculate only with requests.
- **Consolidate after rightsizing.** **Documented** in the sense that consolidation raises utilization. That one without the other saves little is my derivation in example 4.
- **Look at the three ratios before you act.** **Rule of thumb.** Start with the smallest. Test: calculate them for one node pool.
- **Decide the size of the reserve and write it down.** **Rule of thumb.** An undocumented reserve looks like waste and is removed by the next clean-up. Test: does everything fit when you subtract one zone from the requests table?
- **Leave memory limits above the recommended request, or prove that the peak is lower.** **Rule of thumb**, from the way the VPA forgets. Test with the highest memory use of the last month.
- **Combine `trafficDistribution` with topology spread.** **Documented** as a mitigation for overloaded endpoints.
- **Use taints on spot nodes.** **Documented** by AKS and GKE. Only pods that can be interrupted get the toleration.
- **Do not keep only one machine type for spot.** **Documented** by AWS.
- **Keep grace periods on spot nodes short.** **Documented** by EKS: 30 seconds or less. On GKE with the default period, ordinary pods get 15 seconds, whatever they ask for.
- **Set a quota for load balancers and expensive storage.** **Rule of thumb.** These two costs do not appear in any CPU dashboard. Test: `kubectl describe quota` shows both.
- **Set the reclaim policy of a StorageClass on purpose.** **Rule of thumb.** `Delete` for data that can be rebuilt, `Retain` with a regular search for `Released` volumes for the rest. A lost disk is worse than a forgotten one.
- **Show teams their cost before you charge it.** The FinOps Foundation calls showback always required and chargeback optional. Doing it in this order is a **rule of thumb**: errors in the model are found while no money depends on it.
- **Compare the allocation with the bill once a month.** **Rule of thumb.** The sum of OpenCost and the bill for the same machines differ by discounts. An unexplained change of this difference is the signal.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Requests were lowered, the bill is the same | No node was removed: minimum size, spread rule, blocked drain | Find the blocker, change the machine type |
| Nodes are nearly idle, pods are pending with `Insufficient cpu` | Requests are high and usage is low | Rightsizing |
| Bill rises after the switch to `MostAllocated` or strong packing | Slow pods on busy nodes, so the HPA adds replicas | Requests nearer to the real need, then packing |
| Out-of-memory kills some days after a VPA was enabled | A rare peak was forgotten, and the limit followed the request | `minAllowed`, or `controlledValues: RequestsOnly` |
| OpenCost total is higher than the bill | List prices without your discounts | Custom prices |
| OpenCost shows large idle cost on full nodes | Reservations and unrequested memory count as idle | Compare with allocatable, look at CPU and memory separately |
| Network cost in OpenCost is 0 | The metric for pod traffic is missing in Prometheus | See the table of differences |
| Pods on spot nodes end without `SIGTERM` | No handler, no shutdown periods, or the notice was used up | Install a handler, set the periods, spread replicas |
| All spot nodes of one type disappear together | One pool of capacity | More types and zones, a fallback |
| After a spot shortage everything stays on expensive nodes | The scheduler does not move running pods | Consolidation, a rollout, or the descheduler |
| One zone is overloaded after `PreferSameZone` | Clients are not spread evenly | Zone spread, one Deployment per zone |
| Cost of disks grows although pods do not | StatefulSet claims, `Released` volumes, snapshots | Search as in the table of wastes |
| Pods are refused after a quota was added | The quota demands requests that the pods do not have | LimitRange with defaults |

## Debugging

### From the bill to the cause

1. **Which line grew?** Machines, disks, traffic, load balancers or logs. This decides everything else.
2. **Machines: more nodes, or more expensive ones?** Look at the number of nodes and their types over time.
3. **More nodes: did requests grow, or did packing get worse?** Compare the sum of requests with the sum of allocatable.
4. **Requests grew: more pods, or larger ones?** Group by namespace.
5. **Packing got worse:** look at the events of the autoscaler and at new placement rules.

### Commands

The commands only read.

```bash
kubectl describe node <node>
kubectl top node
kubectl get pods -A --field-selector spec.nodeName=<node>
kubectl get svc -A --field-selector spec.type=LoadBalancer
kubectl get pv
kubectl describe quota -n shop
```

`kubectl describe node` shows capacity, allocatable and, under "Allocated resources", the requests. `kubectl top` shows usage and needs a metrics server.

Pods without CPU and memory values, and claims that nobody uses:

```bash
kubectl get pods -A -o jsonpath='{range .items[?(@.status.qosClass=="BestEffort")]}{.metadata.namespace}/{.metadata.name}{"\n"}{end}'
kubectl get pvc -A -o json | jq -r '.items[] | . as $c | .status.conditions[]? | select(.type=="Unused" and .status=="True") | "\($c.metadata.namespace)/\($c.metadata.name) \(.lastTransitionTime)"'
```

### Queries

For Prometheus. The leading kube-scheduler publishes `kube_pod_resource_request` (stable) at `/metrics/resources`. It is calculated like the scheduler does it, with init containers and pod overhead, and leaves out finished pods. On managed platforms you may not reach this endpoint. Use the metrics of kube-state-metrics then.

Packing, requested share of allocatable CPU:

```promql
sum(kube_pod_resource_request{resource="cpu", node!=""})
/ sum(kube_node_status_allocatable{resource="cpu"})
```

CPUs that are requested and not used, by namespace, averaged over a week:

```promql
sum by (namespace) (max by (namespace, pod) (avg_over_time(kube_pod_resource_request{resource="cpu", node!=""}[7d])))
- sum by (namespace) (rate(container_cpu_usage_seconds_total{container!=""}[7d]))
```

The inner `max` avoids counting a pod twice after another scheduler has become the leader. The query is an approximation. Pods that lived only a part of the week count too much, because `avg_over_time` ignores the time in which they did not exist. Use a shorter window for namespaces with many short pods. If Prometheus collects the same usage metric from two endpoints of the kubelet, select one job, or usage is counted twice.

### Reading an autoscaler that saves nothing

Ask for one node: why is it still here? Karpenter writes the reason as an event on the node. Cluster Autoscaler shows it in its status ConfigMap, its log and its metrics. The procedure is in [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Retention policy for StatefulSet claims | You must enable the feature gate `StatefulSetAutoDeletePVC` (StatefulSets page) | The gate does not exist in v1.38.0. The feature is always on (`pkg/features/kube_features.go`) | Use the field. Do not set the gate, an unknown gate stops the component |
| OpenCost: shared cost | A full implementation should support several ways to share cost (specification), and the implementation meets all requirements (FAQ) | The library has sharing functions, but the `/allocation` handler passes only the idle option (`pkg/costmodel/costmodel.go`, v1.122.0) | Divide `kube-system` and similar costs in your own report |
| OpenCost: larger of request and usage | `max(request, usage)`, without a time scale (specification) | The maximum of each sample is averaged (`getContainerAllocation`) | A container with peaks costs more than the maximum of the two averages |
| OpenCost: network cost | The metrics page lists the required inputs from outside. No traffic metric is among them | Network cost is read from `kubecost_pod_network_egress_bytes_total` (`modules/prometheus-source/pkg/prom/metricsquerier.go`) | Check that this metric exists before you trust a 0 |
| OpenCost: management fee at EKS | A fee per cluster is part of the overhead (specification) | A fixed 0.10 per hour if a node has the managed node group label (`pkg/cloud/aws/provider.go`) | Extended support, and clusters without such nodes, are not shown correctly |

## Checklist

- [ ] I know the three ratios (allocatable, requested, used) for each node pool.
- [ ] Every container has CPU and memory requests, and somebody compares them with usage.
- [ ] The reserve for a zone, a node and a rollout is a written decision with a number.
- [ ] A node autoscaler consolidates, and I know what blocks it.
- [ ] DaemonSet requests are counted when a node size is chosen.
- [ ] Traffic between zones and through NAT is measured.
- [ ] Load balancers and expensive storage are under a quota.
- [ ] Somebody looks for `Unused` claims, `Released` volumes and leftovers of deleted clusters.
- [ ] Log retention is set. No debug level runs in production by accident.
- [ ] Spot nodes have a taint, several machine types, a handler and a fallback.
- [ ] Each namespace has an owner, and the owner sees the cost.
- [ ] The rule for idle and shared cost is written down.
- [ ] No cluster is in extended support without a reason.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Take a node apart.** Fill in the table of example 1 for one node. Observe which of the three ratios is the smallest, separately for CPU and memory.
2. **Find the step.** Create a Deployment and raise its replicas one by one until a pod is pending. Then lower the request slightly. Observe how many more pods fit, and what is left on each node.
3. **Leave a disk behind.** Scale a StatefulSet with a claim template down and up again. Observe the claims and their `Unused` condition in between.
4. **Block a saving.** Give a small Deployment a disruption budget that allows nothing, and drain its node. Observe what the drain reports.

## Sources

Kubernetes documentation (kubernetes.io), source of 2026-12-27:

- Node Autoscaling: /docs/concepts/cluster-administration/node-autoscaling/
- Resource Management for Pods and Containers: /docs/concepts/configuration/manage-resources-containers/
- Reserve Compute Resources for System Daemons: /docs/tasks/administer-cluster/reserve-compute-resources/
- Resource Bin Packing: /docs/concepts/scheduling-eviction/resource-bin-packing/
- Pod Topology Spread Constraints: /docs/concepts/scheduling-eviction/topology-spread-constraints/
- Overprovision Node Capacity For A Cluster: /docs/tasks/administer-cluster/node-overprovisioning/
- Resource Quotas: /docs/concepts/policy/resource-quotas/
- Service (traffic distribution): /docs/concepts/services-networking/service/
- Virtual IPs and Service Proxies: /docs/reference/networking/virtual-ips/
- Persistent Volumes (unused claims, reclaiming): /docs/concepts/storage/persistent-volumes/
- StatefulSets (claim retention): /docs/concepts/workloads/controllers/statefulset/
- Node Shutdowns: /docs/concepts/cluster-administration/node-shutdown/
- Disruptions: /docs/concepts/workloads/pods/disruptions/
- Logging Architecture: /docs/concepts/cluster-administration/logging/
- Metrics for Kubernetes System Components: /docs/concepts/cluster-administration/system-metrics/

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/scheduler/metrics/resources/resources.go`, `pkg/apis/apps/v1/defaults.go`, `pkg/apis/core/v1/conversion.go`, `pkg/features/kube_features.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`.

Other projects:

- OpenCost: the GitHub repository `opencost/opencost` at tag v1.122.0, `spec/opencost-specv01.md`, `README.md`, `pkg/costmodel`, `core/pkg/opencost`, `pkg/cloud`, `modules/prometheus-source`. The GitHub repository `opencost/opencost-website` at commit 85a9c1d2cdf7 (2026-12-10), `docs` (FAQ, API, metrics, configuration)
- Vertical Pod Autoscaler: the GitHub repository `kubernetes/autoscaler` at tag vertical-pod-autoscaler-1.8.1, `vertical-pod-autoscaler/pkg/recommender` (`logic/recommender.go`, `logic/estimator.go`, `model/aggregations_config.go`, `model/aggregate_container_state.go`, `util/histogram.go`, `util/decaying_histogram.go`, `config/config.go`)
- AWS Node Termination Handler: the GitHub repository `aws/aws-node-termination-handler`, `README.md` on the main branch, read 2026-12-28
- FinOps Foundation (finops.org), read 2026-12-28: "Calculating Container Costs" (last updated 2026-03-16), and the framework pages "Allocation" and "Invoicing & Chargeback" (no date shown)

Vendor pages, read 2026-12-28 unless noted:

- AWS: Amazon EKS pricing; Elastic Load Balancing pricing; Amazon EC2 User Guide, "Spot Instance interruption notices"; Amazon VPC User Guide, "Pricing for NAT gateways"; Cost and Usage Report User Guide, "Understanding data transfer charges" and "Understanding split cost allocation data"; Amazon EKS User Guide, "Simplify node lifecycle with managed node groups" and "Delete a cluster"; EKS Best Practices Guide, "Cost optimization - networking" and "Observability"
- Google Cloud: GKE pricing; VPC network pricing; Cloud NAT pricing; Cloud Load Balancing pricing; Compute Engine, "Spot VMs"; GKE, "Spot VMs"
- Microsoft Azure: AKS pricing and "Free, Standard, and Premium pricing tiers"; the Azure retail prices API (`https://prices.azure.com/api/retail/prices`), service "Azure Kubernetes Service", region `eastus`, read 2026-12-29; "About Azure Spot Virtual Machines"; "Add an Azure Spot node pool to an AKS cluster"; "What are Azure availability zones?"; Load Balancer pricing

## Self-check questions

1. A team lowers its CPU requests by 40%, and the next bill is unchanged. Name three possible reasons.
2. A node has 80% of its CPU requested and 20% used. Which of the three ratios would you work on, and who has to do it?
3. Why does OpenCost charge the larger of request and usage? What would go wrong with each of the two alone?
4. A perfectly packed node still shows idle cost in OpenCost. Where does it come from?
5. A nightly batch job uses 4 CPUs for one hour and almost nothing otherwise. Its pod runs all day. What will the VPA recommend, roughly, and is it enough?
6. A pod on a spot node has a grace period of 90 seconds and a PodDisruptionBudget that allows no disruption at the moment. The provider gives two minutes. What happens?
7. You need the same protection against the loss of a zone. Why are three zones cheaper than two?
8. A cluster was deleted last month, and its load balancer is still on the bill. How did that happen?

> [!success]- Answers
> 1. No node was removed because of a minimum size, a spread rule or a blocked drain. Or memory is the limit on these nodes, not CPU. Or the change is in the template, but the pods have not been replaced yet.
> 2. Used divided by requested, which is 25%. The owners of the applications set the requests. Packing is already good.
> 3. A request blocks capacity, and usage consumes it. By requests alone, pods without requests are free. By usage alone, large unused requests are free, and nobody pays for the rest.
> 4. From the reservations for the system and from the eviction threshold. OpenCost starts from the capacity of the node, not from the allocatable amount. Memory or CPU that is stranded adds to it.
> 5. One hour is about 4% of the day, below the 10% that the 90th percentile ignores. The target follows the quiet time, possibly the floor of 25m. The job is then slow unless the node has idle CPU. A separate CronJob with its own request is the better design.
> 6. A handler that uses the eviction API is refused until the budget allows a disruption. The provider does not wait. If the budget opens after more than 30 seconds, the pod no longer gets its 90 seconds. If it never opens, the pod is killed without an orderly end.
> 7. With three zones, the reserve is a third of the capacity. With two, it is half. For the same load you pay for 1.5 times the need instead of 2 times.
> 8. A controller in the cluster deletes the load balancer when the Service is deleted. The cluster was removed before the Service, so nobody did it.

**Next:** [[10 - Cluster Lifecycle Tools and Distributions]]
