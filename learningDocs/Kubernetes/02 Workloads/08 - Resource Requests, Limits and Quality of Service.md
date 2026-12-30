#kubernetes #workloads #scheduling

# Resource Requests, Limits and Quality of Service

> [!abstract] What you will learn
> - What a request and a limit each promise, and which component acts on each one.
> - How to write CPU, memory, ephemeral storage, huge pages and extended resources, and the unit mistakes that cost the most.
> - Which control group files the numbers end up in, with the arithmetic from `250m` to `cpu.weight` and `cpu.max`.
> - Why a container can be slow at 18% average CPU, and why it can be killed on a node with free memory.
> - How the QoS class is computed, and what it does and does not decide.
> - How much of a node is really available to pods.
> - How to change resources in a running pod.
> - How LimitRange and ResourceQuota work together, and how to choose values.

## Summary

A pod shares its node with other pods. Two numbers per resource settle how they share:

- A **request** is what you reserve. The scheduler uses it to find a node with enough unreserved capacity. Whether the pod then uses it does not matter to the scheduler.
- A **limit** is a ceiling. The kubelet (the agent on each node) and the container runtime configure it, and the Linux kernel enforces it.

What happens above the ceiling depends on the resource. CPU time can be withheld for a moment, so a container that wants too much CPU is slowed down. Memory that is in use cannot be withheld, so a container that wants too much memory is killed.

| | CPU | Memory |
|---|---|---|
| Request, before the start | Reserves room on a node | Reserves room on a node |
| Request, at run time | Share of CPU time when the node is busy | Affects who is killed or evicted first |
| Limit | Throttling: the container waits | The kernel kills the container's processes |
| No limit | May use all idle CPU | May use memory until the node runs out |

From the CPU and memory values, Kubernetes derives a **QoS class** (quality of service) for each pod: `Guaranteed`, `Burstable` or `BestEffort`. The class shapes how the kernel treats the pod when memory runs out.

Two namespace-level objects keep teams from forgetting or abusing these values. A **LimitRange** sets defaults and bounds for single containers, pods and volume claims. A **ResourceQuota** caps the sum for a whole namespace.

Everything here describes Kubernetes v1.38.0 on Linux nodes with cgroup version 2. The kernel side, control groups (cgroups), is introduced in [[02 - Containers from First Principles]]. How the values of several containers combine into one pod value is in [[03 - Init Containers, Sidecars and Multi-Container Patterns]].

> [!info] Two meanings of "resource"
> In this file, "resource" means something a pod consumes, such as CPU or memory. It does not mean an API endpoint type.

## The parts of a resource specification

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      resources:
        requests:
          cpu: 250m
          memory: 256Mi
        limits:
          cpu: "1"
          memory: 512Mi
```

This container reserves a quarter of a CPU and 256 MiB. It may use up to one CPU and 512 MiB if the node has them to spare.

In real clusters you write this in the pod template of a Deployment or another workload object. Both fields are optional, with these rules:

- A request may not be higher than its limit. The API server rejects the pod.
- If you set a limit and no request, and nothing else supplies a default, the request becomes equal to the limit.
- If you set a request and no limit, there is no ceiling for that container, unless the pod has a pod-level limit.
- A CPU or memory limit of `0` means the same as no limit.

### Why two numbers and not one

Load varies. If only a ceiling existed, every pod would have to reserve its peak, and most of the node would sit idle. If only a reservation existed, one faulty pod could take everything that is idle and more. With two numbers you can reserve the normal need and still allow a peak.

The price is **overcommitment**: the sum of the limits on a node can be higher than the node's capacity. The sum of the requests cannot. As long as not everybody peaks at the same time, this works. When they do, CPU overcommitment makes pods slower, and memory overcommitment gets pods killed.

### Who uses which number

| Component | Uses requests | Uses limits |
|---|---|---|
| Scheduler | Yes, to filter nodes ([[01 - The Scheduler - Queue, Cycle and Framework]]) | No |
| Kubelet | To check the pod again on arrival, set the CPU weight and rank evictions | To set the kernel's ceilings |
| Kernel | Sees them only as weights and protections | Enforces them |
| Horizontal Pod Autoscaler | As the base for a target in percent ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]) | No |
| Cluster Autoscaler, Karpenter | To decide how many nodes are needed ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]) | No |
| ResourceQuota | Sum per namespace | Sum per namespace |

The first row explains a common surprise. A node with 5% CPU usage can be full, because its capacity is reserved. The documentation gives the reason: the check protects against a shortage later, when usage rises, for example during a daily peak.

## Resource types and units

| Resource | Unit | Above the limit | Overcommit |
|---|---|---|---|
| `cpu` | CPUs, usually as `m` (thousandths) | Throttled | Yes |
| `memory` | Bytes | Killed by the kernel | Yes |
| `ephemeral-storage` | Bytes | Pod evicted by the kubelet | Yes |
| `hugepages-<size>` | Bytes, in multiples of the page size | The allocation fails | No |
| `example.com/foo` (extended) | Whole numbers | Not applicable: you get what you asked for | No |

### CPU

One CPU is one physical core or one virtual core, whichever the node has. It is an absolute amount: `500m` is about the same amount of computing on a 2-core and on a 48-core node. The suffix `m` means milli, so `250m`, read "250 millicores" or "250 millicpu", is 0.25 CPU. The finest precision is `1m`.

### Memory

Memory is in bytes, with two families of suffixes:

| Suffix | Factor | Example |
|---|---|---|
| `k`, `M`, `G`, `T` | Powers of 1000 | `512M` = 512,000,000 bytes |
| `Ki`, `Mi`, `Gi`, `Ti` | Powers of 1024 | `512Mi` = 536,870,912 bytes |

The gap grows with the size: 4.9% between `M` and `Mi`, 7.4% between `G` and `Gi`. Rule of thumb: use `Mi` and `Gi` everywhere, because most tools and runtime flags count in powers of two. To test an existing repository, search its manifests for memory values that end in `M` or `G`.

> [!warning] A lowercase `m` on memory means thousandths of a byte
> `memory: 400m` asks for 0.4 bytes, not 400 megabytes. The API accepts the suffix.

### Ephemeral storage

This is the node's local disk space that a pod uses without a persistent volume: the containers' writable layers, their logs, and `emptyDir` volumes on disk. Memory-backed `emptyDir` volumes count as memory instead.

The kernel does not enforce this limit. The kubelet measures usage periodically and evicts the pod if it is too high, so a fast writer can overshoot. There are two checks:

- A container's writable layer plus its logs, against that container's limit.
- The usage of the whole pod, including disk-backed `emptyDir` volumes, against the **sum** of its containers' limits.

> [!warning] Set the ephemeral storage limit on all containers or on none
> The sum counts only the containers that have a limit. If one sidecar has a limit of 1 GiB and the application has none, the pod's total is 1 GiB. The pod is evicted when the application and the sidecar together use more. This differs from CPU and memory, where one missing limit removes the pod's total. (Derived from `PodLimits` and `podEphemeralStorageLimitEviction` in v1.38.0.)

Volumes and accounting details are in [[01 - Volumes and Ephemeral Storage]].

### Huge pages

Normal memory pages are 4 KiB on most machines. Huge pages, for example 2 MiB, reduce the kernel's bookkeeping for programs with large memory areas, such as some databases. An administrator reserves them on the node in advance, and that memory is then no longer available as normal `memory`. A container asks for them with `hugepages-2Mi: 80Mi`. Request and limit must be equal, and the pod must also request CPU or memory.

### Extended resources

An extended resource is a countable thing with a name outside the `kubernetes.io` domain. GPUs are the usual example. A device plugin or an administrator advertises the quantity on the node, and the scheduler counts it down. Only whole numbers are allowed. You set the limit, and a request, if present, must be equal. See [[07 - Node Resource Managers - CPU, Memory and Topology]].

### Swap

By default the kubelet refuses to start on a Linux node that has swap. If an administrator allows it, pods still get no swap unless a swap behaviour is configured. v1.38 adds an alpha field, `resources.limits.swap`, off by default (feature gate `WorkloadControlledSwap`). It exists only as a limit. LimitRange and ResourceQuota do not support it, and it does not change the QoS class. See [[07 - Node Resource Managers - CPU, Memory and Topology]].

## From the manifest to the kernel

```mermaid
flowchart TD
    M["Manifest: requests and limits"] --> A["API server: defaults, LimitRange, validation, ResourceQuota"]
    A --> S["Scheduler: sum of requests must fit the node"]
    S --> K["Kubelet: checks again, creates the pod cgroup"]
    K --> P["Pod cgroup: weight and ceilings for the whole pod"]
    K --> R["Container runtime: creates one cgroup per container"]
    R --> C["Container cgroup: cpu.weight, cpu.max, memory.max"]
    P --> L["Linux kernel enforces both levels"]
    C --> L
```

### The cgroup tree

The kubelet arranges its cgroups by QoS class. With the default `cgroupsPerQOS: true`, the shape is:

```text
kubepods                       all pods together
├── pod<uid>                   each Guaranteed pod, directly here
│   └── <container>
├── burstable
│   └── pod<uid>
│       └── <container>
└── besteffort
    └── pod<uid>
        └── <container>
```

With the `systemd` cgroup driver the names look different, for example `kubepods.slice`, but the tree is the same. Limits hold at every level. A container can hit its own limit or the pod's.

### Which value goes where

| Specification | Container cgroup | Pod cgroup |
|---|---|---|
| CPU request | `cpu.weight` | `cpu.weight`, from the pod's effective request |
| CPU limit | `cpu.max` | `cpu.max`, if every container has a CPU limit or the pod has its own |
| Memory limit | `memory.max` | `memory.max`, under the same condition |
| Memory request | Nothing by default | Nothing by default |
| Huge page limit | `hugetlb.<size>.max` | `hugetlb.<size>.max` |

The fourth row is important. By default the memory request is a promise that the scheduler keeps by arithmetic. The kernel is not told about it. It influences only the kill score and the eviction order, both described below. The optional Memory QoS settings can change that.

### CPU request: a weight

`cpu.weight` counts only when the CPU is contended. Idle CPU goes to anyone who wants it, whatever the weights. When several groups compete, each gets time in proportion to its weight **among its siblings**.

The kubelet still calculates in the unit of cgroup version 1, called shares:

```text
shares = milliCPU x 1024 / 1000        (rounded down, minimum 2)
```

The shares are then converted to a weight, and in v1.38 the conversion depends on the level:

| Who writes it | Formula | 100m | 250m | 500m | 1000m | 2000m |
|---|---|---|---|---|---|---|
| Kubelet, for the pod and QoS cgroups | `1 + (shares - 2) x 9999 / 262142` | 4 | 10 | 20 | 39 | 79 |
| runc since 1.3.2 and crun since 1.23, for the container cgroup | `ceil(10^((L^2 + 125L) / 612 - 7/34))` with `L = log2(shares)` | 17 | 35 | 59 | 100 | 174 |

The first formula is linear. The second bends so that 1 CPU lands near the kernel's default weight of 100. It was introduced because a container with 1 CPU had a weight of 39, less than half the kernel's default for any other group.

You rarely need these numbers, but they explain two observations. A tool that converts `cpu.weight` back into a CPU request must know the formula. And inside one pod, containers do not compete exactly in proportion to their requests: 100m against 1000m is 17 to 100, not 10 to 100. Between pods, the proportion holds well, apart from rounding.

### CPU limit: a quota per period

`cpu.max` holds a quota and a period in microseconds. The period is 100 ms by default (`cpuCFSQuotaPeriod` in the kubelet configuration):

```text
quota = milliCPU x 100000 / 1000        (minimum 1000, which is 1 ms)
```

A limit of `500m` becomes `50000 100000`: 50 ms of CPU time in every 100 ms. All threads of the container draw from the same quota. When it is used up, every thread waits for the next period. This is **throttling**. The kernel calls the mechanism CFS bandwidth control, after its Completely Fair Scheduler.

The important consequence is that the limit does not mean "run at half speed". It means "run at full speed, then stop". A container with many threads burns its quota quickly:

| Limit | Quota per period | 1 busy thread | 4 busy threads | 16 busy threads |
|---|---|---|---|---|
| `500m` | 50 ms | runs 50 ms, waits 50 | runs 12.5 ms, waits 87.5 | runs 3.1 ms, waits 96.9 |
| `2` | 200 ms | never throttled | runs 50 ms, waits 50 | runs 12.5 ms, waits 87.5 |
| `4` | 400 ms | never throttled | never throttled | runs 25 ms, waits 75 |

(Idealised: enough free CPUs, and all threads busy from the start of the period.)

This is why average CPU usage hides throttling. A web server that is idle most of the time but serves each request with many threads can be throttled during exactly those requests. Example 2 has the numbers.

### Memory limit: the OOM killer

`memory.max` is the limit in bytes. When a container's memory reaches it, the kernel first tries to reclaim memory, for example by dropping cached file contents. If that is not enough, the **OOM killer** (out of memory) ends processes in that cgroup.

Enforcement is reactive. The documentation says that a container that goes over its limit *may* be killed, not that it will be killed at once. Do not treat this as slack: plan as if reaching the limit is fatal.

On cgroup version 2 the kubelet sets `memory.oom.group` for each container by default. The kernel then kills all processes of the container together, so you do not get a half-dead container in which only a worker process is missing. An administrator can restore the old behaviour with `singleProcessOOMKill: true` in the kubelet configuration.

You see the result as `reason: OOMKilled` and exit code 137, which is 128 plus signal number 9, SIGKILL. The process cannot catch this signal, and no `preStop` hook runs. The kubelet restarts the container according to the pod's restart policy, with the backoff from [[02 - Pod Lifecycle, Probes and Termination]]. The pod stays on its node, and other containers in it keep running.

What counts as the container's memory:

- The heap and stacks of its processes.
- Files it writes to a memory-backed `emptyDir`. They are not freed until they are deleted.
- The **page cache**, which holds the contents of files it has read or written. The kernel can normally take this back, so high usage near the limit is not automatically a problem.

### When the whole node runs out

A container without a limit, or many containers above their requests, can exhaust the node. Two mechanisms react:

1. **Node-pressure eviction.** The kubelet watches available memory and evicts pods before the node runs dry. This is orderly but not instant. See [[10 - Disruptions, Eviction and Graceful Shutdown]].
2. **The kernel's OOM killer, for the whole node.** If memory disappears faster than the kubelet reacts, the kernel picks a victim itself.

For its choice, the kernel gives each process a score based on the share of memory it uses, and then adds `oom_score_adj`, a value from -1000 to 1000. The highest total is killed first. The kubelet sets the adjustment per container:

| QoS class | `oom_score_adj` |
|---|---|
| `Guaranteed` | -997 |
| `Burstable` | `1000 - (1000 x memory request / node memory)`, kept between 2 and 999 |
| `BestEffort` | 1000 |

Pods with the priority class `system-node-critical` also get -997, whatever their class.

The Burstable formula is a neat piece of design. A container that requests 10% of the node's memory gets 900. While it uses less than its 10%, its total stays below 1000. Once it uses more, the total passes 1000. So a container that stays within its request is safer than one that does not, whatever their sizes.

### Memory QoS: optional protection for requests

The feature `MemoryQoS` uses more of cgroup version 2. It is beta and on by default since v1.37, but it changes nothing until an administrator sets one of two fields in the kubelet configuration:

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
memoryThrottlingFactor: 0.9
memoryReservationPolicy: TieredReservation
```

**`memoryThrottlingFactor`** (default: unset) makes the kubelet write `memory.high`, a soft ceiling below the limit. Above it, the kernel slows the container down and reclaims hard, but does not kill:

```text
memory.high = request + factor x (limit - request)      (rounded down to a full page)
```

With request 256 MiB, limit 512 MiB and factor 0.9, that is 256 + 0.9 x 256 = 486.4 MiB. Without a limit, the node's allocatable memory takes its place. `Guaranteed` containers get no `memory.high`.

**`memoryReservationPolicy`** (default: `None`) makes the kernel protect requested memory from reclaim:

| Policy | `Guaranteed` pods | `Burstable` pods | Availability |
|---|---|---|---|
| `None` | No protection | No protection | Default |
| `TieredReservation` | `memory.min`, never reclaimed | `memory.low`, reclaimed only as a last resort | With `MemoryQoS` |
| `Soft` | `memory.low` | `memory.low` | Alpha in v1.38, off: gate `NodeMemoryReservationPolicy` |
| `Hard` | `memory.min` | `memory.min` | Alpha in v1.38, off: same gate |

> [!warning] Hard protection can cause the kills it should prevent
> With `TieredReservation`, a `Guaranteed` pod has `memory.min` equal to `memory.max`. The documentation warns that a workload with a large page cache can then be OOM-killed, because the kernel may be unable to reclaim enough of that cache. Leave headroom in the limit. With `Hard`, nearly all memory of a full node can become unreclaimable, which can lead to a node-wide OOM kill.

## Quality of service classes

### How the class is computed

You do not set the class. The API server derives it when the pod is created and stores it in `status.qosClass`. It never changes for the life of the pod. Only CPU and memory count.

```mermaid
flowchart TD
    Q0{"Does spec.resources set CPU or memory?"}
    Q0 -->|"yes: look only at the pod-level values"| Q1
    Q0 -->|"no: look at every init, sidecar and app container"| Q1
    Q1{"Any CPU or memory request or limit at all?"}
    Q1 -->|no| BE["BestEffort"]
    Q1 -->|yes| Q2{"CPU and memory both set everywhere, with request equal to limit?"}
    Q2 -->|yes| G["Guaranteed"]
    Q2 -->|no| B["Burstable"]
```

Some cases that surprise people:

| Containers in the pod | Class | Why |
|---|---|---|
| One, with only limits for CPU and memory | `Guaranteed` | The requests are filled in from the limits |
| One, with memory request equal to limit, and no CPU values | `Burstable` | CPU is missing |
| One `Guaranteed`-like app, one sidecar without values | `Burstable` | Every container must qualify |
| One, with only a GPU or `ephemeral-storage` | `BestEffort` | Neither CPU nor memory is set |

### What the class decides

- The place in the cgroup tree and the `oom_score_adj`.
- The kind of memory protection under `TieredReservation`.
- Whether the pod *can* get exclusive CPUs. This needs the `Guaranteed` class, a whole number of CPUs and the static CPU manager policy ([[07 - Node Resource Managers - CPU, Memory and Topology]]).
- The order in which delayed resizes are retried, among pods of equal priority.

### What it does not decide

- **Scheduling and preemption.** The scheduler uses requests and priority, not the class.
- **The eviction order, directly.** The kubelet first asks whether usage exceeds the request, then compares pod priority, and then how far usage is above the request. The class is a good *estimate* of this order: a `BestEffort` pod always exceeds its request of zero, and a `Guaranteed` pod cannot exceed its memory request without also reaching its limit.
- **Throttling.** A `Guaranteed` pod has a CPU limit like any other, and it is throttled like any other.

> [!warning] `Guaranteed` does not mean immortal
> A `Guaranteed` container is still OOM-killed at its own limit. The class protects it from its neighbours, not from itself.

## Pod-level resources

Since v1.34 as beta and since v1.38 as a stable feature (`PodLevelResources`), `spec.resources` sets requests and limits for the pod as a whole. It supports `cpu`, `memory` and `hugepages-<size>`. The rules, an example and the arithmetic are in [[03 - Init Containers, Sidecars and Multi-Container Patterns]]. In terms of this file:

- For the resources it sets, the pod-level value decides scheduling, the QoS class and the pod's cgroup.
- A container without its own limit gets the pod's limit.
- For a `Burstable` pod, the part of the pod's memory request that no container claims is divided equally among the containers when `oom_score_adj` is calculated. Containers without own requests are therefore not treated as `BestEffort`.
- When only the pod has a memory limit, the OOM kill happens at the pod's total, and the victim can be any container in it.

A related amount is **pod overhead**. A RuntimeClass (an object that selects a different container runtime, for example one based on virtual machines) can declare a fixed cost per pod. It is added to the pod's request, to its limits if there are any, and to its quota use.

## How much of a node pods can use

The operating system, the kubelet and the container runtime need CPU and memory too. The scheduler therefore does not work with the node's capacity but with its **allocatable** amount:

```text
allocatable = capacity - kubeReserved - systemReserved - hard eviction threshold
```

For memory, pre-allocated huge pages are subtracted as well. Both numbers are in the Node object, as `status.capacity` and `status.allocatable`.

| Term | Kubelet configuration field | Default |
|---|---|---|
| For Kubernetes daemons (kubelet, container runtime) | `kubeReserved` | Nothing |
| For system daemons (`sshd`, `udev`) and the kernel | `systemReserved` | Nothing |
| Free space the kubelet defends by eviction | `evictionHard` | `memory.available: 100Mi`, `nodefs.available: 10%`, and others |

> [!warning] By default almost nothing is reserved
> With no reservation configured, pods can request the whole node except 100 MiB of memory. The system daemons then compete with the pods. The documentation recommends configuring reservations according to the workload density of the node. Many installers and managed platforms do it for you, so check the difference between capacity and allocatable on your nodes.

**Enforcement.** The default `enforceNodeAllocatable: ["pods"]` puts limits on the `kubepods` cgroup, which holds all pods. For memory this is a real ceiling at capacity minus the two reservations. The eviction threshold is not part of the ceiling, so the kubelet can evict before the kernel kills. For CPU it is only a weight, so pods can still use CPU that the system leaves idle.

The reserved amounts themselves are not enforced on the daemons unless you add `kube-reserved` or `system-reserved` and name their cgroups. The documentation advises care: a system daemon that hits an enforced memory limit is killed. The variants `kube-reserved-compressible` and `system-reserved-compressible` enforce only CPU and are safer.

`cgroupDriver`, eviction signals and the kubelet's other duties are covered in [[01 - The Kubelet - Architecture and the Sync Loop]].

## Changing resources in a running pod

### Two ways

**Replace the pod.** Change the pod template in the Deployment. It creates new pods with new values. This works for every field and keeps the template as the single source of truth. For most stateless applications it is the right way.

**Resize in place.** Change CPU and memory of an existing pod without recreating it. This is stable and always on since v1.35 for containers, and since v1.38 for pod-level values. It helps where a restart is expensive: large caches, long computations, databases. The Vertical Pod Autoscaler can use it too ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]).

> [!warning] A manual resize does not survive the pod
> It changes the Pod object, not the Deployment's template. The next pod starts with the old values. Update the template too.

### How a resize works

You update the pod through its `resize` subresource, a separate endpoint of the pod:

```bash
kubectl patch pod web -n shop --subresource resize --patch \
  '{"spec":{"containers":[{"name":"web","resources":{"requests":{"cpu":"500m"}}}]}}'
```

Three places show the progress:

| Field | Meaning |
|---|---|
| `spec.containers[*].resources` | Desired: what you asked for |
| `status.containerStatuses[*].allocatedResources` | Allocated: the requests that the kubelet has accepted |
| `status.containerStatuses[*].resources` | What is configured on the running container |

While they differ, the scheduler counts the highest of the three requests. The node is therefore never promised twice.

| Outcome | Where you see it |
|---|---|
| More than the node's allocatable amount, or not a Linux node | The API server rejects the request |
| Fits the node, but not right now | Condition `PodResizePending`, reason `Deferred`. The kubelet retries |
| Impossible on this node | Condition `PodResizePending`, reason `Infeasible` |
| Accepted, being applied | Condition `PodResizeInProgress`. Errors appear in its `message` |
| Done | No resize condition remains, and `status` shows the new values |

Since v1.38, the scheduler can also evict pods of lower priority on the same node to make room for a deferred resize. The feature gate `InPlacePodVerticalScalingSchedulerPreemption` is beta and on by default. An administrator can switch this off for a node with `spec.podPreemptionPolicy` on the Node.

### Restart or not

Each container can say how it wants to receive a change:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: cache
  namespace: shop
spec:
  containers:
    - name: cache
      image: registry.example.com/cache:2.0.0
      resizePolicy:
        - resourceName: cpu
          restartPolicy: NotRequired
        - resourceName: memory
          restartPolicy: RestartContainer
      resources:
        requests:
          cpu: 500m
          memory: 1Gi
        limits:
          memory: 1Gi
```

The default is `NotRequired`. Use `RestartContainer` for memory when the program reads its limit only at the start, as many language runtimes do. Otherwise the limit grows and the heap does not.

### Limits of in-place resize

- Only CPU and memory. For memory-backed `emptyDir` volumes, `sizeLimit` can also be changed (gate `InPlacePodVerticalScalingMemoryBackedVolumes`, beta, on since v1.38).
- The QoS class must stay the same. In a `Guaranteed` pod you must change request and limit together.
- Values can be changed but not removed.
- Lowering a memory limit below current usage is not applied. The resize stays in progress with an error until usage drops. This check is best effort, because usage can rise just after it.
- Ephemeral containers and Windows pods cannot be resized. Pods with exclusively assigned CPUs or memory, and pods that use swap, have extra restrictions.
- `pods/resize` is a separate permission. The default roles `admin` and `edit` do not contain it in v1.38.0. Admission policies that match only `pods` do not see resizes either.

## LimitRange: defaults and bounds for one object

A LimitRange applies to one namespace. It acts at admission, the step in which the API server can change or reject a request before storing it.

```yaml
apiVersion: v1
kind: LimitRange
metadata:
  name: shop-defaults
  namespace: shop
spec:
  limits:
    - type: Container
      defaultRequest:
        cpu: 100m
        memory: 128Mi
      default:
        memory: 256Mi
      min:
        memory: 64Mi
      max:
        memory: 4Gi
    - type: PersistentVolumeClaim
      max:
        storage: 100Gi
```

| Field | Effect | `Container` | `Pod` | `PersistentVolumeClaim` |
|---|---|---|---|---|
| `defaultRequest` | Request for containers that set none | Yes | No | No effect |
| `default` | **Limit** for containers that set none | Yes | No | No effect |
| `min`, `max` | Reject values outside the range | Yes | Yes | Yes, storage requests |
| `maxLimitRequestRatio` | Reject if limit divided by request is higher | Yes | Yes | Not checked |

For the type `Pod`, the check uses the pod's effective values.

### What a container ends up with

The API server fills in "request = limit" *before* the LimitRange runs. With the example above, for memory:

| The container sets | Request | Limit |
|---|---|---|
| Nothing | 128Mi (`defaultRequest`) | 256Mi (`default`) |
| Limit 512Mi | 512Mi (copied from its own limit) | 512Mi |
| Request 200Mi | 200Mi | 256Mi (`default`) |
| Request 300Mi | Rejected: request 300Mi is above the default limit of 256Mi | |

The last row is the classic trap. The LimitRange does not check that its defaults fit your values. The message complains about a limit that you never wrote.

### Details worth knowing

- The LimitRange fills in its own gaps. If you set `max` without `default`, the maximum becomes the default limit. If you set `default` without `defaultRequest`, the default limit becomes the default request. A LimitRange with only `max: {cpu: "4"}` therefore makes every silent container request 4 CPUs.
- It acts only on new pods and on resizes. Existing pods stay as they are.
- With two LimitRanges in a namespace, it is not defined which default wins. Use one.
- What it filled in is recorded in the pod annotation `kubernetes.io/limit-ranger`.
- Container defaults are applied even if the pod uses pod-level resources. If the default limit is higher than the pod's limit, the pod is rejected.

> [!tip] Think twice before you set a default CPU limit
> A default CPU limit silently throttles every container whose author did not think about CPU. The example above sets a CPU request but no CPU limit. This is a rule of thumb. To test it in your cluster, compare throttling metrics of the namespace before and after.

## ResourceQuota: a budget for a namespace

A ResourceQuota limits the sum over all objects in a namespace.

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: shop-compute
  namespace: shop
spec:
  hard:
    requests.cpu: "10"
    requests.memory: 20Gi
    limits.memory: 40Gi
    pods: "50"
    requests.storage: 500Gi
    count/jobs.batch: "100"
```

### What can be counted

| Group | Keys | Notes |
|---|---|---|
| Compute | `requests.cpu`, `requests.memory`, `limits.cpu`, `limits.memory` | `cpu` and `memory` are short for the requests |
| Local disk | `requests.ephemeral-storage`, `limits.ephemeral-storage` | |
| Huge pages | `hugepages-<size>` | |
| Extended resources | `requests.nvidia.com/gpu` | Only with the prefix `requests.` |
| Devices from Dynamic Resource Allocation | `<class>.deviceclass.resource.k8s.io/devices` | |
| Persistent storage | `requests.storage`, `persistentvolumeclaims` | Also per class: `<class>.storageclass.storage.k8s.io/requests.storage` |
| Number of objects | `count/<resource>.<group>`, for example `count/deployments.apps` | Works for custom resources too |
| Special counts | `pods`, `services.loadbalancers`, `services.nodeports` and a few more | |

`pods` counts only pods that have not finished. `count/pods` counts all stored Pod objects. Object counts protect the control plane: a faulty CronJob that creates thousands of Jobs fills the API server's database, not a node.

### How it is enforced

When a request would create or grow an object, the API server adds the difference to `status.used` of every matching quota. If the result is above `hard` in any of them, the request fails with HTTP status 403:

```text
exceeded quota: shop-compute, requested: requests.cpu=500m, used: requests.cpu=10, limited: requests.cpu=10
```

The check and the update of `status.used` are safe against simultaneous requests: two pods cannot both take the last free CPU. Usage goes down again when pods finish or are deleted. A controller in the control plane recalculates it, on changes and in a full pass (every 5 minutes by default).

Four consequences:

1. **A compute quota makes the value mandatory.** If the quota covers `requests.cpu`, every container must have a CPU request, or the pod must have a pod-level one. If it covers `limits.cpu`, the same holds for the limit. Otherwise the error says `must specify requests.cpu for: web`. This is the reason to combine a quota with a LimitRange. Other resources, such as ephemeral storage, are not mandatory.
2. **The Deployment is accepted, its pods are not.** The quota acts on pods, so `kubectl apply` succeeds. The error appears later as a `FailedCreate` event on the ReplicaSet.
3. **Rollouts need room.** During a rolling update, old and new pods count together. See example 6.
4. **Lowering a quota kills nothing.** Existing pods stay, and new ones are refused until usage is below the new value.

A quota is an upper bound, not a reservation. If the quotas of all namespaces add up to more than the cluster has, the capacity goes to whoever asks first.

### Scopes

A scope restricts a quota to some of the objects:

| Scope | Matches |
|---|---|
| `BestEffort`, `NotBestEffort` | Pods by QoS class |
| `Terminating`, `NotTerminating` | Pods with, or without, `activeDeadlineSeconds`. It has nothing to do with pods that are being deleted |
| `PriorityClass` | Pods with certain priority classes |
| `CrossNamespacePodAffinity` | Pods whose affinity rules refer to other namespaces |
| `VolumeAttributesClass` | Volume claims with certain attribute classes |

A useful pattern is to allow a high priority class only in small numbers, so that nobody can push out the other pods of the cluster at will:

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: high-priority
  namespace: shop
spec:
  hard:
    pods: "5"
  scopeSelector:
    matchExpressions:
      - scopeName: PriorityClass
        operator: In
        values: ["high"]
```

This limits the class only in namespaces that have such a quota. To forbid it everywhere else, an administrator lists the class under `limitedResources` in the admission configuration of the API server. Quotas as one layer of tenant separation are discussed in [[11 - Multi-Tenancy]].

## Worked examples

> [!info] These examples are illustrative
> They are calculated by hand from the formulas in the documentation and in the v1.38.0 source code. Nothing was captured from a cluster. Real kernels deviate slightly, because they hand out CPU quota in small slices.

### Example 1: one pod, all values

The pod `web` from the start (250m and 256Mi requested, limits 1 CPU and 512Mi) runs on a node with 16 GiB of memory. The runtime uses runc 1.6.1.

| Setting | Calculation | Result |
|---|---|---|
| QoS class | Requests and limits differ | `Burstable` |
| Shares | 250 x 1024 / 1000 | 256 |
| Pod `cpu.weight` (kubelet) | 1 + (256 - 2) x 9999 / 262142 = 10.7 | 10 |
| Container `cpu.weight` (runc) | L = 8, 10^((64 + 1000) / 612 - 7/34) = 34.1 | 35 |
| `cpu.max` | 1000 x 100000 / 1000 | `100000 100000` |
| `memory.max` | 512 x 1024 x 1024 | 536870912 |
| `oom_score_adj` | 1000 - (1000 x 256 / 16384) = 1000 - 15 | 985 |

`cpu.max` and `memory.max` are the same on the container and on the pod, because there is only one container.

### Example 2: slow at 18% CPU

A service has a CPU limit of 1. Once per second a request arrives that needs 180 ms of CPU time, spread evenly over 8 threads. The node has 8 free CPUs.

- **Without a limit:** 180 / 8 = 22.5 ms.
- **With the limit:** the quota is 100 ms per period. Eight threads use it in 100 / 8 = 12.5 ms and then wait until the period ends at 100 ms. The remaining 80 ms of work take 80 / 8 = 10 ms. The request is done after 110 ms, almost five times later.

The average is 180 ms per second, which is 0.18 CPU or 18% of the limit. A dashboard shows a nearly idle service. The evidence is in `nr_throttled`, which rises by one with every request.

Two repairs work. With a limit of 2 CPUs the quota is 200 ms, and the request finishes in 22.5 ms. With no CPU limit the result is the same. Fewer threads, the usual advice, do not help here, because the work is larger than one quota: 2 threads run for 50 ms, wait 50 ms and then need 40 ms, 140 ms in total. Fewer threads help when many small requests run at once and exhaust the quota together.

### Example 3: who gets the CPU?

A 4-CPU node runs three pods without CPU limits. All of them want as much CPU as they can get. The kernel shares per level of the tree. For simplicity, the system daemons are idle.

| Pod | CPU request | Class |
|---|---|---|
| A | 500m | `Burstable` |
| B | 1500m | `Burstable` |
| C | none | `BestEffort` |

1. **Under `kubepods`:** the `burstable` group has the summed request of 2000m, weight 79. `besteffort` always has the minimum, weight 1. So `burstable` gets 79 / 80 x 4 = 3.95 CPUs, and C gets 0.05.
2. **Under `burstable`:** A has weight 20, B has 59. A gets 20 / 79 x 3.95 = 1.0 CPU, and B gets 2.95.

A and B both get more than they requested, in the ratio of their requests. C almost stops, but not completely. If A and B go idle, C may use all 4 CPUs.

### Example 4: what fits on a node?

A node has 8 CPUs, 32 GiB of memory and a 200 GiB disk. The kubelet reserves 200m CPU, 1 GiB of memory and 2 GiB of disk in `kubeReserved`, and the same again in `systemReserved`. The eviction thresholds are the defaults: 100 MiB of memory and 10% of the disk.

| | CPU | Memory | Ephemeral storage |
|---|---|---|---|
| Capacity | 8000m | 32768Mi | 200Gi |
| `kubeReserved` | -200m | -1024Mi | -2Gi |
| `systemReserved` | -200m | -1024Mi | -2Gi |
| Eviction threshold | none | -100Mi | -20Gi |
| **Allocatable** | **7600m** | **30620Mi** | **176Gi** |

How many pods with requests of 500m and 2Gi fit? By CPU: 7600 / 500 = 15. By memory: 30620 / 2048 = 14.95, so 14. The answer is 14, and memory decides. The 15th pod stays `Pending` for the lack of 100 MiB, because 15 x 2048 = 30720. With a request of 2000Mi, 15 pods would fit. DaemonSet pods, which run on every node, reduce the number further.

### Example 5: who is killed first?

The node has 16 GiB of memory and runs out suddenly. The usage share is given in thousandths of the node's memory, which approximates how the kernel scores.

| Container | Request | Uses | Usage part | `oom_score_adj` | Total |
|---|---|---|---|---|---|
| `Guaranteed` database | 8Gi | 7.5Gi | 468 | -997 | below 0 |
| `Burstable`, within its request | 4Gi | 3Gi | 187 | 750 | 937 |
| `Burstable`, above its request | 512Mi | 2Gi | 125 | 969 | 1094 |
| `BestEffort` | none | 1Gi | 62 | 1000 | 1062 |

The container that uses four times its request goes first, even before the `BestEffort` one. The database uses the most memory and is the safest. The scheme punishes deviation from the request, not size.

### Example 6: a quota blocks a rollout

The namespace has a quota of `requests.cpu: "2"`. A Deployment runs 4 replicas at 500m each, so 2000m is in use, exactly the quota. Its strategy is `maxSurge: 1` and `maxUnavailable: 0`: create one extra pod first, and remove an old one only when the new one is ready.

1. You apply a new image. The API server accepts the Deployment.
2. The new ReplicaSet tries to create its first pod. That would need 2500m.
3. The request is refused with `exceeded quota: ... requested: requests.cpu=500m, used: requests.cpu=2, limited: requests.cpu=2`.
4. No old pod may be removed, because `maxUnavailable` is 0. The rollout stands still, while the old version keeps serving.

The quota has to be at least (replicas + surge) x request = 5 x 500m = 2500m. With `maxUnavailable: 1` the rollout would continue without extra room: it would remove an old pod first. See [[04 - ReplicaSets and Deployments]].

### Example 7: a resize that has to wait

A node has 4000m allocatable, and its pods request 3500m. One of them, `web`, has 500m, and you ask for 1500m.

```mermaid
sequenceDiagram
    participant U as User
    participant A as API server
    participant K as Kubelet
    participant S as Scheduler
    U->>A: PATCH pods/web/resize, cpu 1500m
    A->>A: 1500m is below the node's 4000m, accept
    A-->>K: watch: the pod changed
    K->>K: 3000m by others + 1500m = 4500m, too much
    K->>A: condition PodResizePending, reason Deferred
    A-->>S: watch: a deferred resize
    S->>A: evict a lower-priority pod, if that helps
    Note over K: another pod ends and frees 1000m
    K->>K: 2000m + 1500m = 3500m, fits
    K->>A: condition PodResizeInProgress
    K->>K: update the pod and container cgroups
    K->>A: status shows 1500m, conditions removed
```

While the resize is pending, the scheduler counts 1500m for `web`. The node's sum is then 4500m of 4000m, so no new pod with a CPU request is placed there.

## Good practice

### Choosing values

1. **Measure first.** Run the application under realistic load, including its start and its busiest hour. Use a monitoring system that keeps history ([[02 - Metrics and Monitoring]]). `kubectl top` shows only the present moment.
2. **Memory request: the high end of normal use.** Rule of thumb: take the highest working set over one or two weeks and add 10 to 20%. Too low, and your pods are the first candidates in every shortage. To test it, compare the peak with the request each month.
3. **Memory limit: equal to the request, or a little above.** **Documented:** the application security checklist asks for a memory limit equal to or greater than the request. The security checklist warns that a limit above the request can expose the node to memory shortage. Rule of thumb: use equal values for important services, because memory that you have not reserved may be missing exactly when you need it. To test it, load the service to its peak and watch for restarts.
4. **CPU request: what the pod needs when the node is busy.** Rule of thumb: start near the 90th or 95th percentile of usage under normal load. This is your guaranteed share, and it also drives the autoscaler. To test it, run the load test on a node that is otherwise saturated.
5. **CPU limit: a decision, not a reflex.** See below.
6. **Tell the runtime.** Set the heap size or worker count to fit the limits, or use a language version that reads cgroup v2 limits. The heap must be smaller than the memory limit, because threads, buffers and libraries need memory too.
7. **Repeat.** Every larger release can change the profile. The Vertical Pod Autoscaler can produce recommendations without applying them.

### CPU limit: yes or no?

| For a limit | Against a limit |
|---|---|
| Behaviour does not depend on the neighbours, so tests are repeatable | Idle CPU stays unused while the pod waits |
| Protects others from a runaway process beyond what weights do | Throttling adds latency, often invisible in averages |
| Needed for the `Guaranteed` class and exclusive CPUs | CPU requests already give a fair share under contention |
| Fair and predictable for tenants who pay for a share | Many-threaded programs suffer most |

**Documented:** the application security checklist says only that a CPU limit *might* be set on sensitive workloads, while a memory limit should be set. Rule of thumb: in a cluster you trust, set accurate CPU requests everywhere and leave out CPU limits for latency-sensitive services. Set them for tenants you do not trust and for batch work without natural bounds. To test it, compare the 99th percentile latency with and without the limit under the same load.

### For administrators

- Give every shared namespace one LimitRange and one ResourceQuota.
- Reserve resources for the system on every node, and check allocatable after each change.
- Leave the quota room for the surge of a rollout.
- Restrict who may change ResourceQuota and LimitRange objects. Someone with full write access to a namespace can delete its quota.
- Avoid `BestEffort` in production. Rule of thumb: a request that is roughly right is better than none. To find such pods, list `status.qosClass` across the cluster.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Pod `Pending`, event `Insufficient cpu` or `Insufficient memory` | No node has enough unreserved capacity | Lower the request, add nodes, or remove unused pods. Compare the request with the *allocatable* amount of the largest node |
| Pods `Pending` while the nodes look idle | Requests are much higher than usage | Correct the requests ([[08 - Scale Limits and Performance]]) |
| Pod fails with `OutOfcpu` or `OutOfmemory` | The kubelet found no room on arrival, for example because `nodeName` bypassed the scheduler | Let the scheduler place the pod |
| `OOMKilled`, exit code 137, always at a similar size | The container's own limit is too low, or there is a leak | Compare usage over time. A plateau needs a higher limit, a steady rise needs a code fix |
| `OOMKilled` far below the container's limit | The pod-level limit or the whole node ran out | Check the other containers and the node's memory |
| Killed soon after start | Heap size taken from the host's memory | Set the heap explicitly or update the runtime |
| Pod `Evicted`, message `The node was low on resource: memory` | Usage above the request on a node under pressure | Raise the memory request ([[10 - Disruptions, Eviction and Graceful Shutdown]]) |
| Pod `Evicted`, message contains `local ephemeral storage` | Logs, writable layer or `emptyDir` above the limit | Raise the limit, or write less to local disk |
| High latency, low average CPU | CPU throttling | Raise or remove the limit, or use fewer threads |
| Liveness probe fails only under load | The process is throttled and answers too late | Fix the CPU values first, then the probe |
| Request is `must be less than or equal to memory limit of 256Mi`, but you set no limit | A LimitRange added a default limit | Set your own limit |
| `must specify requests.cpu for: ...` | A quota covers a value that the container lacks | Set it, or add a LimitRange with a default |
| Deployment has too few pods and no pod to look at | A quota or LimitRange refuses them | Read the events of the ReplicaSet |
| `status unknown for quota` directly after creating a quota | The controller has not calculated the usage yet | Try again after a moment. If it stays, check the controller manager |
| Resize stays `PodResizeInProgress` after lowering memory | Usage is above the new limit | Reduce usage, choose a higher limit, or restart the container |
| Resize disappeared after a rollout | Only the pod was changed, not the template | Change the template |

## Debugging

### Find the values that apply

| Question | Command |
|---|---|
| What does the pod really have, after all defaults? | `kubectl get pod web -n shop -o yaml` |
| Which class is it? | `kubectl get pod web -n shop -o jsonpath='{.status.qosClass}'` |
| Did a LimitRange change it? | Look for the annotation `kubernetes.io/limit-ranger` |
| How full is the node? | `kubectl describe node <name>`, sections `Allocatable` and `Allocated resources` |
| How full is the quota? | `kubectl describe quota -n shop` |
| Which defaults and bounds apply? | `kubectl describe limitrange -n shop` |
| Why was the container killed last time? | `kubectl describe pod web -n shop`, field `Last State` |

Always read the stored pod and not your manifest. Defaults, a LimitRange, webhooks and autoscalers can all have changed the values.

### Prove throttling

In the container's cgroup on the node, `cpu.stat` has three counters:

- `nr_periods`: periods in which the group was active.
- `nr_throttled`: periods in which it ran out of quota.
- `throttled_usec`: total waiting time.

The kubelet exposes the same as the metrics `container_cpu_cfs_periods_total` and `container_cpu_cfs_throttled_periods_total`. The ratio of their growth is the share of throttled periods:

```text
rate(container_cpu_cfs_throttled_periods_total[5m]) / rate(container_cpu_cfs_periods_total[5m])
```

There is no universal threshold. A batch job may be throttled all the time without harm. For a service, compare the ratio with its latency.

### Tell the memory deaths apart

| | Container limit | Node out of memory | Eviction |
|---|---|---|---|
| Who acts | Kernel | Kernel | Kubelet |
| What ends | The container | The container with the highest score | The whole pod |
| What you see | `OOMKilled`, 137 | Exit code 137, possibly with `OOMKilled` | Phase `Failed`, reason `Evicted` |
| Then | Restart in the same pod | Restart in the same pod | The controller creates a new pod, usually on another node |
| Check | Usage against the limit | Kernel log of the node, `MemoryPressure` | Event message, usage against the request |

In the cgroup, the field `oom_kill` in `memory.events` counts kills. The metric `container_oom_events_total` does the same per container, but only for kills at a cgroup limit. A node-wide kill is counted for the root cgroup `/` and not for the victim's container, so watch the Node event `SystemOOM` as well (derived from `pkg/kubelet/oom/oom_watcher_linux.go` and `third_party/forked/cadvisor/oomparser/oomparser_linux.go`). A wider method is in [[04 - Troubleshooting Workloads]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Default CPU request | "Admission Control" says that the default LimitRanger applies 0.1 CPU to all pods in the namespace `default`. | The plugin only applies LimitRange objects that exist (`plugin/pkg/admission/limitranger/admission.go`). It contains no built-in value. | Do not count on a default. Create a LimitRange. |
| CPU finer than `1m` | "Resource Management for Pods and Containers" calls `0.5m` an invalid value. | It is accepted and rounded up to `1m` (`pkg/apis/core/v1/defaults.go`, `SetDefaults_ResourceList`). | A typo such as `0.5m` for `500m` is not reported. |
| What a compute quota requires | "Resource Quotas" says in one place that every pod must set a limit, and in another a request or a limit. | Exactly the tracked keys are required (`pkg/quota/v1/evaluator/core/pods.go`, `Constraints`). A limit satisfies `requests.cpu` because it is copied to the request. | With `limits.cpu` in the quota, a request alone is not enough. |
| Exceeding a limit | "Pod Quality of Service Classes" says that any container that exceeds a limit is killed and restarted. | For CPU, only a quota is set (`pkg/kubelet/kuberuntime/kuberuntime_container_linux.go`). "Resource Management" also says that CPU use never leads to termination. | Too much CPU slows, too much memory kills. |
| Which processes die | "Resource Management" describes that one process is stopped, and that the container restarts if it was PID 1. | On cgroup v2 `memory.oom.group` is set, so all processes of the container die. The kubelet configuration reference documents this default. | Expect a container restart, not a lost worker. |
| Order of eviction | "Pod Quality of Service Classes" says that `BestEffort` pods go first, then `Burstable`, then `Guaranteed`. | The order is usage above request, then priority, then the amount above (`pkg/kubelet/eviction/helpers.go`, `rankMemoryPressure`). "Node-pressure Eviction" agrees with the code. | A `BestEffort` pod with high priority can outlive a `Burstable` pod that exceeds its request. |
| Conflict with a default limit | "Limit Ranges" says that the pod will not be scheduled. | The API server rejects it, so no pod exists. The error text on the same page shows this. | Look at the `apply` error or the ReplicaSet, not for a `Pending` pod. |
| Pod request | "Pod Quality of Service Classes" says that the pod's request is the sum of its containers' requests. | Init containers, sidecars, pod-level values and overhead are included (`staging/src/k8s.io/component-helpers/resource/helpers.go`). "Effective Pod requests and limits" describes it correctly. | Use the effective value. |
| Memory limit and request | "Security Checklist" asks for a limit "equal or inferior to the request". | A limit below the request is rejected (`pkg/apis/core/validation/validation.go`). | Read it as "do not set the limit above the request". |
| Lower bound of `oom_score_adj` for `Burstable` | "Node-pressure Eviction" gives 2. | The minimum is 1000 - 997 = 3 (`pkg/kubelet/qos/policy.go`). | No practical effect. |

## Checklist

- [ ] Every container has a CPU and a memory request that come from measurements.
- [ ] Every container has a memory limit, not lower than its request.
- [ ] CPU limits exist only where I decided for them, and I watch throttling there.
- [ ] Memory values use `Mi` or `Gi`, and no memory value ends in a lowercase `m`.
- [ ] The heap or worker settings of the program fit its limits.
- [ ] `status.qosClass` is what I expect, with all sidecars injected.
- [ ] Ephemeral storage limits are on all containers of a pod or on none.
- [ ] Shared namespaces have one LimitRange and one ResourceQuota, with room for a rollout.
- [ ] The nodes reserve resources for the system.
- [ ] After a manual resize, the template has the new values too.
- [ ] Alerts exist for OOM kills, throttling and quota usage.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Meet both ceilings.** Goal: see that CPU and memory limits act differently. Run one container that uses more CPU than its limit and another that allocates more memory than its limit. Observe restarts, exit codes and the throttling counters. Which of the two would an alert on restarts miss?
2. **Predict the class.** Goal: compute QoS classes without help. Write six pods with different combinations of requests, limits, sidecars and pod-level resources. Note the class you expect for each, then compare with `status.qosClass`.
3. **Fall into the LimitRange trap.** Goal: recognise defaults you did not write. Create a LimitRange that sets only `max`, then create a pod without any resources and read back what it received. Then add a quota and find out how many such pods fit.
4. **Resize under pressure.** Goal: see all states of a resize. Ask a running pod for more CPU than the node has free, but less than its allocatable amount. Observe the conditions, then free capacity and watch what happens. Afterwards, lower the memory limit below the current usage.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Resource Management for Pods and Containers: `/docs/concepts/configuration/manage-resources-containers/`
- Pod Quality of Service Classes: `/docs/concepts/workloads/pods/pod-qos/`
- Effective Pod requests and limits: `/docs/concepts/resource-management/effective-pod-requests-limits/`
- Limit Ranges: `/docs/concepts/policy/limit-range/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Local ephemeral storage: `/docs/concepts/storage/ephemeral-storage/`
- Pod Overhead: `/docs/concepts/scheduling-eviction/pod-overhead/`
- Node-pressure Eviction: `/docs/concepts/scheduling-eviction/node-pressure-eviction/`
- Pod Priority and Preemption: `/docs/concepts/scheduling-eviction/pod-priority-preemption/`
- Swap memory management: `/docs/concepts/cluster-administration/swap-memory-management/`
- Pod Lifecycle, section on resizing: `/docs/concepts/workloads/pods/pod-lifecycle/`
- Resize CPU and Memory Resources assigned to Containers: `/docs/tasks/configure-pod-container/resize-container-resources/`
- Resize CPU and Memory Resources assigned to Pods: `/docs/tasks/configure-pod-container/resize-pod-resources/`
- Configure Default Memory Requests and Limits for a Namespace: `/docs/tasks/administer-cluster/manage-resources/memory-default-namespace/`
- Reserve Compute Resources for System Daemons: `/docs/tasks/administer-cluster/reserve-compute-resources/`
- Manage HugePages: `/docs/tasks/manage-hugepages/scheduling-hugepages/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- Admission Control in Kubernetes: `/docs/reference/access-authn-authz/admission-controllers/`
- Application Security Checklist: `/docs/concepts/security/application-security-checklist/`, and Security Checklist: `/docs/concepts/security/security-checklist/`

Kubernetes blog, for history:

- Itamar Holder, "New Conversion from cgroup v1 CPU Shares to v2 CPU Weight", 2026-01-30 (the formula, and the runc and crun versions)
- Qi Wang and Sohan Kunkerkar, "Kubernetes v1.37: Memory QoS Graduates to Beta", 2026-09-14

Kubernetes Enhancement Proposals:

- KEP-1287 In-place Update of Pod Resources, KEP-2254 cgroups v2, KEP-2570 Memory QoS, KEP-2837 Pod Level Resource Specifications, KEP-5359 Swap Awareness API, KEP-5419 In-Place Pod-Level Resources Resize, KEP-688 Pod Overhead

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubelet/cm/helpers_linux.go` (shares, quota, pod cgroup), `pkg/kubelet/cm/cgroup_manager_linux.go` (`getCPUWeight`), `pkg/kubelet/cm/qos_container_manager_linux.go` (QoS cgroups), `pkg/kubelet/cm/node_container_manager_linux.go` (allocatable)
- `pkg/kubelet/kuberuntime/kuberuntime_container_linux.go` (container values), `pkg/kubelet/kuberuntime/kuberuntime_manager.go` (`validateMemoryResizeAction`), `pkg/kubelet/qos/policy.go` (`oom_score_adj`)
- `pkg/kubelet/allocation/allocation_manager.go` and `handlers.go` (resize decisions), `plugin/pkg/admission/podresize/admission.go`
- `pkg/apis/core/v1/helper/qos/qos.go` (QoS class), `pkg/apis/core/v1/defaults.go` (pod and LimitRange defaults), `pkg/apis/core/validation/validation.go`
- `plugin/pkg/admission/limitranger/admission.go`, `pkg/quota/v1/evaluator/core/pods.go`, `staging/src/k8s.io/apiserver/pkg/admission/plugin/resourcequota/controller.go`, `pkg/controller/resourcequota/config/v1alpha1/defaults.go`
- `staging/src/k8s.io/component-helpers/resource/helpers.go` (`PodRequests`, `PodLimits`), `pkg/kubelet/eviction/eviction_manager.go`, `pkg/kubelet/eviction/helpers.go`, `pkg/kubelet/eviction/defaults_linux.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go` (default roles), `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects:

- The GitHub repository `opencontainers/runc` at tag v1.6.1, `vendor/github.com/opencontainers/cgroups/utils.go` (`ConvertCPUSharesToCgroupV2Value`)
- Linux kernel documentation at v7.4: `Documentation/admin-guide/cgroup-v2.rst`, `Documentation/scheduler/sched-bwc.rst`

## Self-check questions

1. A node shows 10% CPU usage, but a new pod that requests 500m stays `Pending` with `Insufficient cpu`. Explain.
2. A container has a CPU limit of 2 and runs 20 busy threads. How long can it run in each period, and how long does it wait?
3. A pod has one container with request and limit of 1Gi memory, and a CPU request of 500m without a CPU limit. Which QoS class does it have, and what is the smallest change to make it `Guaranteed`?
4. A `Guaranteed` pod is `OOMKilled` on a node with 20 GiB of free memory. How is this possible?
5. A LimitRange contains only `max: {memory: 2Gi}` for containers. What does a container without any values get?
6. A quota sets `limits.memory`. A pod has memory requests on all containers but no limits, and there is no LimitRange. What happens?
7. You resize a pod of a Deployment to 2 GiB, and it works. A week later the node is replaced. What does the new pod have?
8. On a 32 GiB node, a `Burstable` container requests 8 GiB. What is its `oom_score_adj`?

> [!success]- Answers
> 1. The scheduler compares requests with allocatable capacity, not usage. Other pods have reserved nearly all CPUs and do not use them.
> 2. The quota is 200 ms per 100 ms period. Twenty threads use it in 10 ms, if 20 CPUs are free. Then all wait 90 ms.
> 3. `Burstable`, because CPU has no limit. Add a CPU limit of 500m.
> 4. It reached its own memory limit. The limit is enforced per container and does not depend on the node's free memory.
> 5. A limit of 2Gi and a request of 2Gi. A missing default limit is taken from the maximum, and a missing default request from the default limit.
> 6. The pod is rejected with `must specify limits.memory for: ...`. The quota requires exactly the value it tracks.
> 7. The values of the Deployment's template, because the resize changed only the old Pod object.
> 8. 1000 - (1000 x 8 / 32) = 750.

**Next:** [[09 - ConfigMaps, Secrets and the Downward API]]
