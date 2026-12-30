#kubernetes #scheduling #internals

# Node Resource Managers - CPU, Memory and Topology

> [!abstract] What you will learn
> - Why two pods with the same requests can run at very different speeds on the same server, and what NUMA has to do with it.
> - How the CPU Manager gives a container CPUs of its own, which pods qualify, and what each policy option changes.
> - How the Memory Manager pins memory to NUMA nodes, and why the reservation arithmetic must be exact.
> - How the Topology Manager merges hints from the other managers, worked through for every policy.
> - How huge pages are reserved, requested, limited and mounted.
> - How swap is switched on, and how much of it each container may use.
> - What the scheduler does not know about all this, and the failures that follow.

## Summary

The scheduler treats a node as a few totals: so many CPUs, so much memory. A real server has a layout. Some CPUs share a core, some share a cache, and each group of CPUs has its own nearby memory and its own nearby devices. For most programs the layout does not matter. For packet processing, large databases, real-time work and some machine learning, it does.

Three parts of the kubelet (the node agent) deal with the layout:

| Manager | Decides | Default policy | Acts on |
|---|---|---|---|
| CPU Manager | Which CPUs a container may run on | `none` | `Guaranteed` pods, containers with a whole number of CPUs |
| Memory Manager | Which NUMA nodes a container's memory comes from | `None` | `Guaranteed` pods |
| Topology Manager | Whether CPUs, memory and devices line up, and whether the pod may start | `none` | All pods, as far as the others give it hints |

All three are off by default, and are set per node in the kubelet configuration. A user cannot ask for them in a Pod. A user can only write a Pod that qualifies, and make sure that it lands on a node where they are on.

Four facts carry most of this file:

1. Exclusive CPUs need the QoS (quality of service) class `Guaranteed`, a whole number of CPUs, and the `static` CPU Manager policy. If one is missing, nothing fails. The container simply runs in the shared pool.
2. The decision is made once, by the kubelet, when it admits the pod. A rejected pod is `Failed`. It is not sent back to the scheduler.
3. The default scheduler does not know about NUMA. It can send a pod to a node that will certainly reject it, and do so again for the replacement.
4. The managers keep state in files. If the configuration or the hardware changes, the kubelet refuses to start until you drain the node and delete the file.

This file describes Kubernetes v1.38.0. Requests, limits and QoS classes are explained in [[08 - Resource Requests, Limits and Quality of Service]], and cgroups in [[02 - Containers from First Principles]].

## The hardware the scheduler cannot see

| Term | Meaning |
|---|---|
| Socket | A processor package on the mainboard. |
| Physical core | A unit that executes instructions. |
| Hardware thread, logical CPU | With SMT (simultaneous multithreading), one physical core shows up as two or more CPUs in Linux. They are called siblings, and they compete for the same core. |
| Uncore cache | The last-level cache (L3), shared by a group of cores. Some processors have one per socket, others have several. |
| NUMA node | A group of CPUs with its own local memory. NUMA means non-uniform memory access: a CPU can use all memory in the machine, but memory of another NUMA node is slower to reach. PCI devices, such as network cards and GPUs, are attached to one NUMA node as well. |

In Kubernetes, one "CPU" is one logical CPU. A NUMA node is not a Kubernetes Node. This file always writes "NUMA node" for the hardware group.

A two-socket server usually has two NUMA nodes, but a socket can also be split into several.

Without the managers, the Linux scheduler may move a container's threads to any CPU of the node. A CPU limit is a time quota ([[08 - Resource Requests, Limits and Quality of Service]]), not a place. Three costs follow:

- **Lost caches.** A thread that moves to another core starts with cold caches.
- **Throttling.** A container with a limit of 4 CPUs can spread over 32 CPUs, use up its quota early in the period, and then wait.
- **Remote memory and devices.** A thread on socket 0 with memory or a network card on socket 1 pays for the distance on every access.

## Where the managers act in a pod's life

The managers work inside pod admission, which is the kubelet's own check before it starts a pod.

```mermaid
sequenceDiagram
  participant K as kubelet admission
  participant T as Topology Manager
  participant P as Hint providers
  participant R as Container runtime
  K->>T: "Admit(pod)"
  T->>P: "Get hints (devices, CPU, memory)"
  P-->>T: "Sets of NUMA nodes that could work"
  T->>T: "Merge hints, apply policy"
  T->>P: "Allocate, using the merged hint"
  P->>P: "Write state file"
  T-->>K: "Admit or reject"
  K->>R: "CreateContainer with cpuset.cpus and cpuset.mems"
```

1. The pod is bound to the node, and the kubelet sees it.
2. The kubelet runs its admission handlers. One of them is the Topology Manager. It is called even when its policy is `none`: then it skips the hints and only asks each provider to allocate.
3. Each provider reserves concrete resources: device IDs, CPU numbers, amounts of memory per NUMA node. The order is device manager, CPU Manager, Memory Manager (`pkg/kubelet/cm/container_manager_linux.go`).
4. If any step fails, the kubelet sets the Pod's phase to `Failed`, with a reason such as `TopologyAffinityError` and a message that begins with `Pod was rejected: `.
5. When a container is created, the kubelet puts the result into the request to the runtime: `cpuset.cpus` (allowed CPUs) and `cpuset.mems` (allowed NUMA nodes). These are the two settings of the `cpuset` cgroup controller (`pkg/kubelet/cm/internal_container_lifecycle_linux.go`).

**Why at admission?** Concrete CPUs and devices exist only on the node, and two pods must not get the same ones. The kubelet admits pods one at a time, so it can decide without a lock across the cluster. The price is that the decision comes after the scheduler has committed.

**Why reject, rather than wait?** A Pod that is bound never moves. If the kubelet kept it waiting, it could wait forever on a node that never suits it.

## CPU Manager

### Policy `none`

This is the default. No container gets an affinity. CPU limits are enforced with a quota. The `none` policy accepts no options: with any option set, the kubelet does not start.

### Policy `static`: four sets of CPUs

| Set | Contents |
|---|---|
| Shared pool | Starts as all CPUs of the node. Every container without exclusive CPUs runs here. The state file calls it `defaultCpuSet`. |
| Reserved | CPUs that are never given out exclusively. By default they remain *part of the shared pool*. |
| Assignable | Shared pool minus reserved. |
| Exclusive | CPUs taken out of the shared pool for one container. |

A container gets exclusive CPUs if:

- the Pod's QoS class is `Guaranteed`, and
- the container's CPU request is a whole number, at least 1. `2` and `2000m` qualify, `1500m` does not.

The rule is per container. A `Guaranteed` pod with one container of `4` and one of `500m` gets four exclusive CPUs for the first, and the second runs in the shared pool.

> [!warning] Pod-level resources do not get exclusive CPUs by default
> A pod that sets `spec.resources` (stable in v1.38) is admitted, but the CPU Manager and Memory Manager skip it, even if a container inside asks for whole CPUs. The only trace is a kubelet log line. Exclusive resources for such pods need the feature gate `PodLevelResourceManagers`, which is beta and off. See "Pod-level resource managers" below.

What the container then has:

- **`cpuset.cpus`** lists exactly its CPUs. No other container on the node is given them.
- **No CPU quota.** The cpuset already limits it, and a quota would only add throttling. The pod's cgroup gets no quota either, as soon as one of its containers has exclusive CPUs. A fractional container in the same pod keeps its own quota. This can no longer be turned off: the gate `DisableCPUQuotaWithExclusiveCPUs` is deprecated and locked on since v1.37.
- **The same CPUs for life.** A restart of the container, or of the kubelet, does not change them.

> [!warning] Exclusive means "no other pod", not "nothing else"
> The kubelet, the container runtime, other host processes and interrupts can still run on these CPUs (Resource managers page). To keep them away, configure the operating system so that system services and interrupts stay on the reserved CPUs. Kubernetes does not do this for you.

Exclusivity also has a short delay. When CPUs leave the shared pool, containers that already run there must be told. A loop does this every `cpuManagerReconcilePeriod`, 10 seconds by default. The source comment says it plainly: an application with exclusive CPUs must tolerate sharing them for up to one such period (`pkg/kubelet/cm/cpumanager/policy_static.go`).

### Reserving CPUs

The static policy needs a CPU reservation above zero. Otherwise the shared pool could become empty, and pods without exclusive CPUs would have nowhere to run. There are two ways:

| Setting | Which CPUs are reserved |
|---|---|
| `kubeReserved` and `systemReserved` | The kubelet adds both `cpu` values, rounds up to a whole number, and picks CPUs from the lowest-numbered physical cores. |
| `reservedSystemCPUs`, for example `"0,1,16,17"` | Exactly these. Their count replaces the `cpu` values of the other two settings. |

`reservedSystemCPUs` cannot be combined with `kubeReservedCgroup` or `systemReservedCgroup`. Prefer it when you also pin system services and interrupts, because then you know the numbers.

"Reserved" does not mean "free of pods". `Burstable` and `BestEffort` containers may use the reserved CPUs, unless you set `strict-cpu-reservation`.

### How CPUs are picked

This is the default "packed" algorithm, from `cpu_assignment.go`. For a request of N CPUs, it takes in this order:

1. whole NUMA nodes or whole sockets, if completely free and not larger than what is still needed;
2. whole physical cores;
3. single hardware threads.

At each step it prefers the place with the *fewest* free CPUs, and then the lowest number. This is best-fit packing. It fills places that are already in use, and keeps large free areas for large requests.

If the Topology Manager supplies a set of NUMA nodes, the CPUs in that set are used first, and only the rest comes from elsewhere. Without it, packing can split a container over two sockets although one socket has room. The first worked example shows this.

CPUs of an init container can be reused by the containers that start after it. Those of a sidecar (a restartable init container) cannot, because it keeps running.

### Policy options

Options are set in `cpuManagerPolicyOptions`. **No option is on by default.** A stage only decides whether you *may* set it. Alpha options need the gate `CPUManagerPolicyAlphaOptions` (off by default), beta options need `CPUManagerPolicyBetaOptions` (on by default), and stable options need nothing. Stages are from `pkg/kubelet/cm/cpumanager/policy_options.go` at v1.38.0.

| Option | Stage in v1.38 | Can be set by default | Effect |
|---|---|---|---|
| `full-pcpus-only` | Stable | Yes | Give out whole physical cores only. Otherwise reject the pod. |
| `strict-cpu-reservation` | Stable | Yes | Take the reserved CPUs out of the shared pool, so that no pod uses them. |
| `prefer-align-cpus-by-uncorecache` | Stable | Yes | Try to keep a container within one uncore cache, or within as few as possible. Never rejects. |
| `distribute-cpus-across-numa` | Beta | Yes | If more than one NUMA node is needed, take an equal share from each. |
| `align-by-socket` | Alpha | No | Treat a socket, not a NUMA node, as the unit of alignment. |
| `distribute-cpus-across-cores` | Alpha | No | Spread a container's CPUs over different physical cores. |

**Why have `full-pcpus-only`?** Without it, two containers can own the two siblings of one core. Each has "exclusive" CPUs, but they share the execution units and the inner caches. With the option, a container never shares a core. The request must be a multiple of the threads per core. Otherwise the pod is rejected with the reason `SMTAlignmentError`.

**Why have `distribute-cpus-across-numa`?** Many parallel programs wait at a barrier for the slowest worker. With 16 CPUs on one NUMA node and 4 on the other, the workers get unequal conditions. With 10 and 10, they are equal.

Some combinations make the kubelet fail at start:

| Option | Not together with |
|---|---|
| `distribute-cpus-across-cores` | `full-pcpus-only`, `distribute-cpus-across-numa`, `prefer-align-cpus-by-uncorecache` |
| `prefer-align-cpus-by-uncorecache` | `distribute-cpus-across-numa` |
| `align-by-socket` | Topology Manager policy `single-numa-node`, and machines with more sockets than NUMA nodes |

> [!question] Verify before you rely on strict reservation with a full node
> With `strict-cpu-reservation`, exclusive containers can take every CPU that is not reserved, and then the shared pool is empty. The design (KEP-4540) says that best-effort pods starve in this case. Test how your version behaves before you depend on it, and size nodes so that `kubelet_cpu_manager_shared_pool_size_millicores` never reaches 0.

### The state file

The assignments are in `cpu_manager_state` in the kubelet's root directory, by default `/var/lib/kubelet`. It holds the policy name, the shared pool and one CPU list per container. The kubelet reads it at start, and compares it with the configuration and the machine. It refuses to start if:

- the policy name differs;
- the reserved CPUs no longer fit the recorded shared pool, for example after you enlarged the reservation or switched `strict-cpu-reservation`;
- the set of online CPUs has changed.

This protects one invariant: a CPU belongs to at most one owner. The kubelet cannot repair the state safely, because containers may be running on the old CPUs.

To change the policy: drain the node, stop the kubelet, delete the file, change the configuration, start the kubelet. The options are not recorded. A kubelet with a newly added `full-pcpus-only` keeps old assignments that violate it, and applies the option to new pods only.

### Resizing

In-place resize ([[08 - Resource Requests, Limits and Quality of Service]]) has a restriction here. On a node with the `static` CPU policy, every CPU resize of a `Guaranteed` pod is infeasible, *even if the pod has fractional CPUs*. The message is `Resize is infeasible for Guaranteed Pods when CPU allocation mode is exclusive`. The same holds for memory with the `Static` memory policy.

The alpha gate `InPlacePodVerticalScalingExclusiveCPUs` (off) allows CPU resizes in v1.38. The container keeps the CPUs that it started with, its baseline. It can grow by whole CPUs and shrink back, but never below the baseline, and never between shared and exclusive. The matching gate for memory, `InPlacePodVerticalScalingExclusiveMemory`, is also alpha and off.

## Memory Manager

### What it does

With the policy `Static` (Linux only), the Memory Manager keeps an account of memory and huge pages for each NUMA node. For each container of a `Guaranteed` pod it chooses the smallest possible set of NUMA nodes, subtracts the request from their free amount, and sets `cpuset.mems`. The kernel then takes the container's memory only from those NUMA nodes. The Memory Manager is stable since v1.32.

On Windows, the policy is called `BestEffort`, and it cannot guarantee where memory comes from. Windows support for CPU, memory and topology alignment is beta and on since v1.38 (`WindowsCPUAndMemoryAffinity`), but the policies still default to none.

Note what "guaranteed memory" means here. The account covers *requests of `Guaranteed` pods*. `Burstable` and `BestEffort` pods are not in it and are not pinned, so they can use up memory on a NUMA node that the account shows as free.

### The reservation must add up exactly

You must say how the node's reserved memory is divided over the NUMA nodes, in `reservedMemory`. For ordinary memory:

```text
sum of reservedMemory = kubeReserved + systemReserved + evictionHard[memory.available]
```

For huge pages, the sum per page size equals `kubeReserved` plus `systemReserved`. If a sum is off by one byte, the kubelet does not start. The error contains `is not equal to the value ... determined by Node Allocatable feature`.

**Why so strict?** Two components count the same memory. The scheduler uses the node's `allocatable` value, and the Memory Manager uses the sum over the NUMA nodes. If they differed, one would promise memory that the other does not have. The usual mistake is to forget the eviction threshold. Its default is 100Mi, not zero.

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
memoryManagerPolicy: Static
kubeReserved:
  cpu: "2"
  memory: 2Gi
systemReserved:
  cpu: "2"
  memory: 1Gi
evictionHard:
  memory.available: 100Mi
  nodefs.available: 10%
  nodefs.inodesFree: 5%
  imagefs.available: 15%
  imagefs.inodesFree: 5%
reservedMemory:
  - numaNode: 0
    limits:
      memory: 2148Mi
  - numaNode: 1
    limits:
      memory: 1Gi
```

Check: 2Gi + 1Gi + 100Mi = 2048 + 1024 + 100 = 3172Mi, and 2148 + 1024 = 3172Mi.

### Groups of NUMA nodes

If a request does not fit on one NUMA node, the Memory Manager forms a group, such as {0, 1}, and pins the container to the group. One rule applies: **a NUMA node is used either for single-node allocations or in one group, never both.**

The reason is that `cpuset.mems` can say "from 0 or 1", but not "5 GiB from 0 and 3 GiB from 1". Inside a group, nobody knows how much comes from which NUMA node. If a single-node container shared NUMA node 0 with such a group, the group could consume the memory that was promised to it.

The consequence surprises people. On a machine with two NUMA nodes, one large pod that spans both forms the group {0, 1}. While it runs, small `Guaranteed` pods cannot be pinned to a single NUMA node. With the Topology Manager policy `restricted` or `single-numa-node` they are rejected, however much memory is free. The opposite also holds: while any small pod is pinned to one NUMA node, no pod can use the group.

### The state file

`memory_manager_state` is in the same directory. At start, the recorded total, reserved and allocatable memory of every NUMA node must match the machine exactly. KEP-6232 describes a known problem: the memory size that Linux reports per NUMA node can change slightly across reboots, because the kernel image is loaded at a random address. The kubelet then fails with `the expected machine state is different from the real one`, until somebody deletes the file. The KEP plans a tolerance for this. The v1.38.0 code does not contain it.

## Topology Manager

### Why it exists

Each manager alone can make a good choice that is bad in combination: CPUs on socket 0, the network card on socket 1. The Topology Manager does not allocate anything. It asks each *hint provider* which sets of NUMA nodes would work, finds a common answer, and tells them to allocate accordingly.

The hint providers are the device manager, the CPU Manager and the Memory Manager. Each takes part only if it has something to say:

- the CPU Manager only with the `static` policy, for exclusive CPUs;
- the Memory Manager only with the `Static` policy, for `Guaranteed` pods;
- the device manager for devices whose plugin reports a NUMA node, for pods of *any* QoS class.

Dynamic Resource Allocation is not a hint provider in v1.38.0. Devices are covered in [[08 - Devices, GPUs and Dynamic Resource Allocation]].

### What a hint is

A hint is a set of NUMA nodes plus a flag, `preferred`. A provider returns one hint for every set that has enough *free* resources. It marks as preferred the hints that use the smallest number of NUMA nodes that could satisfy the request on this machine **if the machine were empty**.

That last condition matters. Suppose 4 CPUs would fit on one NUMA node, but each NUMA node has only 2 CPUs free. The only hint is {0, 1}, and it is *not* preferred, because an empty machine could do better.

A provider can also say nothing ("no preference", which fits everything), or return an empty list ("impossible").

### How hints are merged

1. Take every combination of one hint per resource.
2. Intersect the sets. Drop the combination if the intersection is empty.
3. The merged hint is preferred only if **all** hints in the combination are preferred **and all name the same set**. "No preference" is ignored in the comparison.
4. A preferred result beats one that is not preferred. Among preferred results, the one with fewer NUMA nodes wins, then the one with the lower numbers.

The policy then decides (`pkg/kubelet/cm/topologymanager/policy_*.go`):

| Policy | Merging | Admits the pod if |
|---|---|---|
| `none` (default) | No hints | Allocation succeeds |
| `best-effort` | As above | Allocation succeeds. The best hint is used, preferred or not |
| `restricted` | As above | The best hint is preferred |
| `single-numa-node` | Only preferred hints with exactly one NUMA node count | Such a hint exists |

> [!info] What `restricted` really tests
> Rule 3 has a consequence that is easy to miss (my derivation from `policy.go`). `restricted` does not mean "use as few NUMA nodes as possible". It means that every resource, on its own, is best served by the same set. A pod with 20 CPUs on a machine with 16 per NUMA node, plus one network card, gets {0, 1} for the CPUs and {1} for the card. The sets differ, so the pod is rejected on this hardware, even on an empty node. The same happens with 20 CPUs and little memory if both managers are active. Use `best-effort` for such pods.

### Scope

`topologyManagerScope` decides what one alignment covers:

| Scope | Behaviour | Use |
|---|---|---|
| `container` (default) | Each container is aligned separately, one after the other. Two containers may land on different NUMA nodes. | Independent containers |
| `pod` | One hint for the whole pod, from its effective request. All containers share it. | Containers that exchange data. With `single-numa-node`, the whole pod is on one NUMA node |

The `pod` scope is stricter. Two containers of 8 CPUs fit separately on two NUMA nodes with 12 and 16 free CPUs, but a pod of 16 needs the second one alone.

### Policy options

They are set in `topologyManagerPolicyOptions`. Again, none is active by default. Stages are from `pkg/kubelet/cm/topologymanager/policy_options.go`.

| Option | Stage in v1.38 | Can be set by default | Effect |
|---|---|---|---|
| `prefer-closest-numa-nodes` | Stable | Yes | Between sets of equal size, prefer the one with the shorter average NUMA distance. For `best-effort` and `restricted`. |
| `max-allowable-numa-nodes` | Stable | Yes | Allow machines with more than 8 NUMA nodes. The documentation does not recommend it. |
| `numa-allocation-strategy` | Alpha, new in v1.38 | No, needs `TopologyManagerPolicyAlphaOptions` | `most-allocated` packs, `least-allocated` spreads over NUMA nodes. Default value `none`. |
| `numa-score-weights` | Alpha, new in v1.38 | No, needs the same gate | Weights per resource for that strategy. Default `cpu=1,memory=1`. |

The limit of 8 exists because the number of sets doubles with every NUMA node: 8 give 255 sets, 16 give 65,535, for each resource, and the resources are combined. With more than 8 and any policy other than `none`, the kubelet does not start.

`numa-allocation-strategy` answers a common complaint. Without it, equal candidates are decided by the lowest number, so pods pile up on NUMA node 0. The strategy only breaks ties. It never changes which pods are admitted.

## Pod-level resource managers

A pod with one demanding container and two small helpers has a problem: for exclusive CPUs, *all* containers must have equal requests and limits, so helpers need generous fixed values. Pod-level resources let you give one budget to the pod. The gate `PodLevelResourceManagers` (alpha in v1.36, beta and **off** since v1.37) teaches the three managers to use that budget:

| Topology Manager scope | Behaviour with the gate on |
|---|---|
| `pod` | The whole budget is allocated as one aligned block. Containers with their own whole-CPU, `Guaranteed`-style values get exclusive slices of it. The others share the rest, isolated from the node's shared pool. |
| `container` | Such containers get exclusive CPUs from the node. The others run in the node's shared pool. The pod's cgroup limits the total. |

With a budget of 4 CPUs and a main container of 2, the `pod` scope leaves 2 CPUs for the helpers. If the exclusive slices use up the budget and another container needs a share, the pod is rejected.

## Huge pages

### What and why

Memory is managed in pages, usually 4 KiB. The CPU caches address translations in a small table, the TLB (translation lookaside buffer). A program that uses 64 GiB in 4 KiB pages has over 16 million of them. With 2 MiB pages there are 32,768, so far more accesses find their translation in the table.

Linux reserves such pages in a pool. The kernel documentation says that pages in the pool cannot be used for other purposes and cannot be swapped out, and that reserving them on the boot command line is the most reliable way, because memory is not yet fragmented.

This file is about these pre-allocated pages. Transparent huge pages, which the kernel forms by itself, are something else and do not appear in Kubernetes.

### From pool to pod

1. **Reserve on the node**, for example with the kernel parameters `hugepagesz=2M hugepages=1024`. The kernel tries to spread them evenly over the NUMA nodes.
2. **The kubelet reports them** as `hugepages-2Mi` in the Node's `capacity` and `allocatable`, and subtracts the whole pool from allocatable `memory`. After a change at runtime, restart the kubelet.
3. **The scheduler** treats them as an ordinary resource. There is no overcommit.
4. **The pod requests them.** Requests must equal limits, the amount must be a multiple of the page size, and the pod must also request CPU or memory. Otherwise the API server answers `HugePages require cpu or memory`.
5. **The kubelet sets the limit** for each page size in the `hugetlb` cgroup. A container that requests none gets a limit of 0, unless the pod sets one at pod level.
6. **The program uses them** through an `emptyDir` volume with `medium: HugePages-2Mi`, or directly with system calls. `medium: HugePages` works only if the pod uses a single page size.

They are counted apart from ordinary memory: `hugepages-2Mi: 512Mi` is not part of the `memory` limit. Huge pages do not affect the QoS class. If the Memory Manager is active and the pod is `Guaranteed`, they are pinned to NUMA nodes together with its memory.

The gate `HugepageAwareEviction` (beta, on since v1.37) corrects an old error: the pool was counted as available memory, so eviction started too late.

## Swap

Swap is disk space to which the kernel moves memory pages that are not in use. Node swap support is stable since v1.34, and its gate `NodeSwap` no longer exists. It is still off until you configure it.

### Two switches

| Setting | Default | Meaning |
|---|---|---|
| `failSwapOn` | `true` | The kubelet refuses to start if the node has active swap. |
| `memorySwap.swapBehavior` | empty, treated as `NoSwap` | Whether containers may use swap. |

| `swapBehavior` | Containers | Host processes |
|---|---|---|
| `NoSwap` | No swap | May swap |
| `LimitedSwap` | An automatic amount, for some `Burstable` containers | May swap |
| `WorkloadControlledSwap` | Only what `resources.limits.swap` allows. Alpha in v1.38, needs the gate of the same name (off) | May swap |

Swap for containers needs cgroup v2. On cgroup v1, the kubelet does not start with the last two values.

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
failSwapOn: false
memorySwap:
  swapBehavior: LimitedSwap
```

### Who gets how much with `LimitedSwap`

```text
swap limit = (container memory request / node memory) x node swap
```

The result is written to `memory.swap.max`. The following get 0:

- pods that are `Guaranteed` or `BestEffort`;
- critical pods: static pods, and pods with a priority of 2000000000 or more;
- containers without a memory request, unless the pod has a pod-level one;
- containers whose memory request equals their limit. This is the way to opt out.

**Why proportional?** Swap is shared, and a container that fills it harms all others. The memory request is the only fair measure the kubelet already has. `Guaranteed` pods are left out because they paid for memory that is always in RAM (random access memory). `BestEffort` pods are left out because nothing says how much they need.

### Risks

- **The scheduler ignores swap.** Taint the nodes that have it, and let only suitable pods tolerate the taint.
- **Secrets can reach the disk.** Memory-backed volumes are protected by the mount option `noswap`, if the kernel has it. Otherwise the kubelet records a `PossibleMemoryBackedVolumesOnDisk` warning on the node. The memory of processes has no such protection. The project recommends encrypted swap.
- **Slowness replaces death.** A pod that would have been killed for lack of memory now swaps, and can slow the whole node through disk traffic. The project recommends fast, dedicated swap storage, and no swap on control plane nodes.
- **Resize is limited.** Without the alpha gate, the memory request of a container that uses swap cannot be resized in place.

Eviction with swap is covered in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]], and node preparation in [[04 - Node Operating System, Kernel and Runtime Setup]].

## What the scheduler does not know

The Node object contains totals. It does not contain the number of NUMA nodes, free CPUs per NUMA node, the location of devices from device plugins, or the policies of the managers. The documentation states the limit directly: the scheduler is not topology-aware, so a pod can be scheduled to a node and then fail there.

```mermaid
flowchart LR
  A["Controller creates pod"] --> B["Scheduler: totals fit, bind"]
  B --> C["Kubelet: no NUMA node fits"]
  C --> D["Pod is Failed, TopologyAffinityError"]
  D --> A
```

What follows (the loop is my derivation from the parts):

- **The same node can win again.** The failed pod no longer counts against the node, so the node looks as free as before. A ReplicaSet replaces failed pods, and nothing tells the scheduler to avoid this node. Many `Failed` pods pile up.
- **A bare Pod is lost.** Nothing recreates it. For a Job, each rejection is a failed pod and counts against its limits ([[07 - Jobs and CronJobs]]).
- **Autoscaling does not help.** A node autoscaler reacts to pods that cannot be scheduled. These pods *were* scheduled ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).
- **Free capacity is partly fictional.** Eight free CPUs can mean four on each NUMA node.

What you can do:

| Approach | Effect | Limits |
|---|---|---|
| Dedicated, tainted node pool with identical hardware and policies | Fewer surprises | Uses more hardware |
| Pod sizes that divide a NUMA node evenly | Prevents most fragmentation | Needs discipline |
| `best-effort` instead of a rejecting policy | No rejections for alignment | No guarantee |
| The out-of-tree plugin `NodeResourceTopology` from `kubernetes-sigs/scheduler-plugins` | The scheduler filters and scores by data per NUMA node, which an agent on each node publishes in a custom resource | A second component to run. The project calls it beta. Its data can be stale, and it cannot check that nodes are configured alike (README read 2026-12-28) |
| Dynamic Resource Allocation for devices | The scheduler chooses the concrete device | Not coordinated with the Topology Manager ([[08 - Devices, GPUs and Dynamic Resource Allocation]]) |

## Worked examples

> [!info] How these examples were built
> The machine is invented. The CPU numbers and merged hints come from a small re-implementation that I wrote after reading the v1.38.0 algorithms in `cpu_assignment.go`, `policy_static.go` and `topologymanager/policy.go`. Nothing was run on a cluster.

The machine has 2 sockets with 8 cores each and 2 threads per core, so 32 CPUs. Each socket is one NUMA node. CPU `n` and CPU `n+16` are siblings.

| NUMA node | Cores | CPUs | Memory |
|---|---|---|---|
| 0 | 0-7 | 0-7, 16-23 | 64Gi |
| 1 | 8-15 | 8-15, 24-31 | 64Gi |

The kubelet configuration is the one in the Memory Manager section, with `cpuManagerPolicy: static` added. The CPU reservation is 2 + 2 = 4. The kubelet takes the two lowest cores, so the reserved CPUs are 0, 1, 16, 17. Then:

- allocatable for the scheduler: 32 - 4 = 28 CPUs;
- assignable on NUMA node 0: 16 - 4 = 12 CPUs (2-7, 18-23);
- assignable on NUMA node 1: 16 CPUs (8-15, 24-31).

### Example 1: which CPUs does a pod get?

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: packet-a
  namespace: shop
spec:
  containers:
    - name: app
      image: registry.example.com/packet:1.0.0
      resources:
        requests:
          cpu: "4"
          memory: 4Gi
        limits:
          cpu: "4"
          memory: 4Gi
```

The Topology Manager policy is `none`.

1. The pod is `Guaranteed` and asks for 4 whole CPUs. It qualifies.
2. No whole NUMA node is needed. The algorithm looks for whole cores, first on the NUMA node with the fewest free CPUs: node 0 with 12.
3. It takes cores 2 and 3, so CPUs **2, 3, 18, 19**.
4. The shared pool becomes 0-1, 4-17, 20-31. Within 10 seconds, all running shared containers are updated.
5. `cpuset.cpus` is `2-3,18-19`, and there is no quota.

Now a second pod asks for 10 CPUs. NUMA node 0 has 8 left, and node 1 has 16.

| Topology Manager policy | CPUs | NUMA node 0 / 1 |
|---|---|---|
| `none` | 4-8, 20-24 | 8 / 2 |
| `best-effort`, `restricted` or `single-numa-node` | 8-12, 24-28 | 0 / 10 |

With `none`, packing fills node 0 and spills over, although node 1 had room for all ten. **The static CPU policy alone does not keep a pod on one NUMA node.** Use it together with the Topology Manager.

### Example 2: the same machine with options

Each row starts from the empty node, with the Topology Manager policy `none`. For the cache rows, assume that each group of 4 cores shares an uncore cache.

| Request | Options | CPUs | What happened |
|---|---|---|---|
| 3 | none | 2, 3, 18 | One full core and one thread. CPU 19 is left, and the next pod with 1 CPU gets it. Two pods share core 3. |
| 3 | `full-pcpus-only` | Rejected | `SMT Alignment Error: requested 3 cpus not multiple cpus per core = 2` |
| 4 | `distribute-cpus-across-cores` | 2, 3, 4, 5 | Four cores, one thread each |
| 20 | none | 2, 3, 8-15, 18, 19, 24-31 | All of NUMA node 1 (16), then 4 from node 0 |
| 20 | `distribute-cpus-across-numa` | 2-6, 8-12, 18-22, 24-28 | 10 and 10 |
| 8 | none | 2-5, 18-21 | Cores 2-5, across two caches |
| 8 | `prefer-align-cpus-by-uncorecache` | 4-7, 20-23 | Cores 4-7, exactly one cache |

With `strict-cpu-reservation`, exclusive assignments stay the same. The shared pool of the empty node is 2-15, 18-31 instead of 0-31.

### Example 3: a hint merge with a device

A pod asks for some CPUs and one `example.com/nic`. The node has one such card, on NUMA node 1. The Memory Manager is off. T means preferred, F means not preferred.

**Case A: empty node, 4 CPUs.** The CPU hints are {0} T, {1} T, {0,1} F. The device hint is {1} T. The combinations:

| CPU hint | Device hint | Intersection | Result |
|---|---|---|---|
| {0} T | {1} T | empty | dropped |
| {1} T | {1} T | {1} | **preferred** |
| {0,1} F | {1} T | {1} | not preferred |

**Case B: 4 CPUs, but only CPUs 15 and 31 are free on NUMA node 1.** The CPU hints are {0} T and {0,1} F. The first gives an empty intersection. The second gives {1}, not preferred.

**Case C: empty node, 20 CPUs.** The only CPU hint is {0,1} T. The intersection with {1} is {1}, but the sets differ, so it is not preferred.

| Policy | Case A | Case B | Case C |
|---|---|---|---|
| `none` | Admitted. CPUs 2, 3, 18, 19 on node 0, card on node 1 | Admitted, CPUs on node 0 | Admitted |
| `best-effort` | Admitted, all on node 1 | Admitted. Hint {1}: CPUs 15 and 31, then 2 and 18 from node 0 | Admitted. 16 CPUs from node 1, 4 from node 0 |
| `restricted` | Admitted, all on node 1 | Rejected | Rejected, always |
| `single-numa-node` | Admitted, all on node 1 | Rejected | Rejected, always |

Without the card, `restricted` admits the 20-CPU pod, because {0,1} is the best possible answer for it. `single-numa-node` still rejects it.

### Example 4: 8 CPUs free, and no room

The policy is `single-numa-node`, and no devices are involved.

1. A pod with 8 CPUs arrives. Both NUMA nodes fit, and the lower number wins. Node 0: 12 - 8 = 4 left.
2. A pod with 12 CPUs arrives. Only node 1 fits. Node 1: 16 - 12 = 4 left.
3. The scheduler sees 28 - 20 = 8 free CPUs. A third pod asks for 8. `NodeResourcesFit` passes, because 8 ≤ 8, and the pod is bound.
4. The kubelet has 4 + 4. The only possible set is {0,1}, which this policy does not accept. The pod is `Failed` with `TopologyAffinityError` and the message `Resources cannot be allocated with Topology locality`.
5. The ReplicaSet creates a new pod. If this node still scores best, the story repeats.

### Example 5: memory fragments too

Each NUMA node also has 512 huge pages of 2 MiB, which is 1Gi. Free ordinary memory in the Memory Manager's account:

```text
NUMA node 0: 65536 - 2148 - 1024 = 62364Mi
NUMA node 1: 65536 - 1024 - 1024 = 63488Mi
sum                              = 125852Mi
Node allocatable: 131072 - 3172 - 2048 = 125852Mi
```

The two views agree, as the reservation rule intends. (A real machine reports slightly less than 64Gi per NUMA node.)

Two `Guaranteed` pods of 40Gi (40960Mi) arrive. One goes to each NUMA node, leaving 21404Mi and 22528Mi, together 43932Mi. A third pod asks for 30Gi (30720Mi):

- The scheduler: 30720 ≤ 43932, so it fits.
- The Memory Manager: no single NUMA node has enough. The group {0,1} is not allowed, because both NUMA nodes already serve single-node allocations.
- The pod is rejected with the reason `OutOfmemory`. This happens under *every* Topology Manager policy, including `none` and `best-effort`, because the allocation itself fails.

### Example 6: a pod with huge pages

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: db
  namespace: shop
spec:
  containers:
    - name: db
      image: registry.example.com/db:1.0.0
      resources:
        requests:
          cpu: "2"
          memory: 1Gi
          hugepages-2Mi: 512Mi
        limits:
          cpu: "2"
          memory: 1Gi
          hugepages-2Mi: 512Mi
      volumeMounts:
        - name: huge
          mountPath: /hugepages
  volumes:
    - name: huge
      emptyDir:
        medium: HugePages-2Mi
```

- 512Mi / 2Mi = 256 pages.
- The `hugetlb` limit for 2 MiB pages is 512 x 1,048,576 = 536,870,912 bytes. `memory.max` stays at 1Gi.
- The node has 2 x 512 = 1024 pages, or 2Gi. Four such pods fit, two on each NUMA node.
- A pod that asks for 1536Mi of huge pages needs both NUMA nodes. With `single-numa-node` it is rejected even on an empty node.

### Example 7: how much swap?

A node has 128Gi of memory and 32Gi of swap, with `LimitedSwap`.

| Container | Request / limit | Pod class | Swap |
|---|---|---|---|
| `cache` | 4Gi / 8Gi | `Burstable` | 4 / 128 x 32Gi = 1Gi |
| `proxy` | 1Gi / 1Gi, same pod | `Burstable` | 0, request equals limit |
| `api` | 4Gi / 4Gi, CPU equal too | `Guaranteed` | 0 |
| `batch` | none | `BestEffort` | 0 |

`cache` can hold up to 8Gi in memory plus 1Gi in swap.

## Good practice

- **Documented:** drain the node and delete the state file when you change a CPU or memory policy.
- **Documented:** reserve CPUs, and move system services and interrupts to them with operating system tools.
- **Documented:** use a ReplicaSet or Deployment for pods on nodes with a rejecting policy, because a rejected pod is not rescheduled.
- **Documented:** encrypt swap, and run control plane nodes without it.
- **Rule of thumb:** leave everything off until you have measured a problem. Pinning lowers utilization, because idle exclusive CPUs help nobody. Test: compare latency at a high percentile with and without the policy, under real load.
- **Rule of thumb:** put all special nodes in one tainted pool, with a label for the policy, and select it in the pod. Otherwise a pod may silently land where it gets no exclusive CPUs. See [[03 - Placement - Affinity, Taints and Topology Spread]].
- **Rule of thumb:** start with `static`, `full-pcpus-only`, `best-effort`. Move to `single-numa-node` only if misalignment is worse than not running. Test: count rejections on a copy of the real workload.
- **Rule of thumb:** drain the node before you make the Topology Manager stricter. It has no state file to stop you. After a restart, running pods pass admission again, and one that spans two NUMA nodes without need is then rejected by `restricted` (derived from `policy_static.go` and `HandlePodAdditions` in `pkg/kubelet/kubelet.go`). Test it on one node.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Container runs on all CPUs despite `static` | Not `Guaranteed`, fractional CPU, or pod-level resources | Correct the values, check `status.qosClass` |
| Pod `Failed`, `TopologyAffinityError` | No allowed set of NUMA nodes | Smaller pod, other node, or a milder policy |
| Many `Failed` pods from one ReplicaSet | The scheduler keeps choosing a node that rejects | Cordon the node, then fix sizes or policy |
| Pod `Failed`, `SMTAlignmentError` | `full-pcpus-only`, and an odd request or no free whole cores | Request a multiple of the threads per core |
| Pod `Failed`, `OutOfmemory`, although the node has room | Memory is split over NUMA nodes, or a group blocks them | Equal pod sizes, separate nodes for very large pods |
| Kubelet fails: `configured policy "static" differs from state checkpoint policy "none"` | Policy changed without a reset | Drain, delete `cpu_manager_state`, restart |
| Kubelet fails: `current set of available CPUs ... doesn't match with CPUs in state` | CPUs were added, removed or taken offline | The same reset |
| Kubelet fails: `the expected machine state is different from the real one` | Memory size or reservation changed, sometimes after a plain reboot | Drain, delete `memory_manager_state`, restart |
| Kubelet fails: `the static policy requires systemreserved.cpu + kubereserved.cpu to be greater than zero` | No CPU reservation | Set one |
| Kubelet fails: `running with swap on is not supported` | Swap is active, `failSwapOn` is `true` | Turn swap off, or configure it on purpose |
| Resize is `Infeasible` | `Guaranteed` pod on a node with a static policy | Replace the pod |
| Program cannot allocate huge pages | No request, so the limit is 0, or the pool is empty | Add the request, check the Node's `allocatable` |

## Debugging

Work from the pod to the node.

1. **Why was it rejected?** `kubectl get pod <name> -o yaml` shows `status.reason` and `status.message`. The event has the same reason.
2. **Does it qualify?** Check `status.qosClass`, and that each CPU value is whole.
3. **Which CPUs does it have?** Inside the container, `grep Cpus_allowed_list /proc/1/status` and `grep Mems_allowed_list /proc/1/status`.
4. **What does the kubelet think?** Read `cpu_manager_state` and `memory_manager_state` on the node. In the second, `nodes` with two entries shows a group.
5. **Which hints were made?** The kubelet log contains `TopologyHints` and `Best TopologyHint` for each container.
6. **What does the machine look like?** `lscpu -e` lists CPU, core, socket and NUMA node. `numactl --hardware` shows memory and distances.
7. **For programs:** the PodResources API, a local gRPC (remote procedure call) service of the kubelet, reports CPUs, memory and devices per container.

These kubelet metrics are all alpha:

| Metric | Use |
|---|---|
| `kubelet_topology_manager_admission_errors_total` | Rejections by the Topology Manager. Alert if it rises |
| `kubelet_cpu_manager_shared_pool_size_millicores` | What is left for shared pods, without reserved CPUs |
| `kubelet_cpu_manager_exclusive_cpu_allocation_count` | CPUs in exclusive use |
| `kubelet_cpu_manager_allocation_per_numa` | Imbalance between NUMA nodes |
| `kubelet_memory_manager_pinning_errors_total` | Failed memory allocations |
| `kubelet_container_aligned_compute_resources_failure_count` | Failed alignments, by scope and boundary |

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| State of a rejected pod | "Control Topology Management Policies on a node" says it enters a `Terminated` state. | The phase is `Failed` (`rejectPod` in `pkg/kubelet/kubelet.go`). No phase is called `Terminated`. | Search for `Failed`. |
| `best-effort` always admits | The same page says that the pod is admitted "anyway". | True for alignment only. If the Memory Manager or CPU Manager cannot allocate, the pod is rejected (`memorymanager/policy_static.go`, `Allocate`). | Expect `OutOfmemory` with `best-effort` too. |
| `max-allowable-numa-nodes` | The value must be greater than 8. A later paragraph calls the option beta, while its own section says GA. | 8 is accepted, less is an error, and the option is stable (`topologymanager/policy_options.go`). | No practical effect. |
| Default of `cpuManagerReconcilePeriod` | "Control CPU Management Policies on the Node" says it equals the node status update frequency. | It is fixed at 10s, which is only the default of the other setting (`pkg/kubelet/apis/config/v1beta1/defaults.go`). | If you change one, the other does not follow. |
| Spelling of the policies | The kubelet configuration reference gives the defaults `"None"` for the CPU Manager and `"none"` for the Memory Manager. | It is the reverse: `none` and `static` for CPU, `None` and `Static` for memory. An unknown value stops the kubelet. | Copy the spelling from this file or the task pages. |
| Example comment for `reservedMemory` | "Control Memory Management Policies on a Node" explains `2148Mi` as "3GiB minus 100MiB". | The number is right, the comment is not: 2148Mi is 2GiB plus 100MiB. | Do your own sum. |
| Metric for assignments | "Pod-level resource managers" calls it `resource_manager_container_assignments`. | The name ends in `_total` (`pkg/kubelet/metrics/metrics.go`), and has the prefix `kubelet_`. | Use the full name in queries. |
| Swap in the `LimitedSwap` formula | "Swap memory management" says that some swap may be reserved for the system. | The full swap capacity is used (`kuberuntime_container_linux.go`). | You cannot reserve swap with this formula. |
| Kernel for tmpfs `noswap` | Linux 6.3. | Assumed from 6.4. Older kernels are tested with a trial mount (`pkg/kubelet/util/swap/swap_util.go`). | Same result. |

## Checklist

- [ ] A measurement shows that CPU placement or NUMA is the problem.
- [ ] The special nodes have identical hardware, a taint, and a label.
- [ ] CPUs are reserved, and system services and interrupts are kept on them.
- [ ] The pods are `Guaranteed`, use whole CPUs, and do not use pod-level resources unless the gate is on.
- [ ] CPU requests are multiples of the threads per core, and divide a NUMA node evenly.
- [ ] `reservedMemory` equals `kubeReserved` + `systemReserved` + the hard eviction threshold.
- [ ] The CPU Manager is combined with a Topology Manager policy.
- [ ] Rejections are alerted on, and somebody knows the reset procedure.
- [ ] Huge pages are reserved at boot, on the NUMA nodes where they are needed.
- [ ] Swap is either off, or on by choice: cgroup v2, encrypted, tainted nodes.

## Try it yourself

You need a throwaway cluster that you can break, with access to a node's kubelet configuration.

1. **Watch the shared pool shrink.** Goal: see exclusivity from the other side. Run a `BestEffort` pod on a node with the `static` policy and note its allowed CPUs. Add a `Guaranteed` pod with whole CPUs, and observe how the first list changes, and after how long.
2. **Lose exclusivity in three ways.** Goal: learn the silent cases. Change one value at a time in a qualifying pod. Predict the result, then check the allowed CPUs.
3. **Predict a merge.** Goal: understand hints without a machine. Draw a server with two NUMA nodes and invent free amounts. Work out the hints and the decision of each policy for a pod with CPUs and memory.

## Sources

Official documentation (kubernetes.io, source at main, 2026-12-27):

- Resource managers: `/docs/concepts/resource-management/resource-managers/`
- Pod-level resource managers: `/docs/concepts/resource-management/pod-level-resource-managers/`, and the reference page `/docs/reference/node/pod-level-resource-managers/`
- Control CPU Management Policies on the Node: `/docs/tasks/administer-cluster/cpu-management-policies/`
- Control Memory Management Policies on a Node: `/docs/tasks/administer-cluster/memory-manager/`
- Control Topology Management Policies on a node: `/docs/tasks/administer-cluster/topology-manager/`
- Troubleshooting Topology Management: `/docs/tasks/debug/debug-cluster/topology/`
- Resize CPU Resources of Pods with Exclusive CPUs: `/docs/tasks/configure-pod-container/resize-exclusive-cpus/`
- Reserve Compute Resources for System Daemons: `/docs/tasks/administer-cluster/reserve-compute-resources/`
- Manage HugePages: `/docs/tasks/manage-hugepages/scheduling-hugepages/`
- Swap memory management: `/docs/concepts/cluster-administration/swap-memory-management/`, and Linux Node Swap Behaviors: `/docs/reference/node/swap-behavior/`
- Device Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- Blog: "Kubernetes Memory Manager moves to beta", 2021-08-11 (reason for the group rule)

Kubernetes Enhancement Proposals:

- KEP-3570 CPU Manager, KEP-1769 Memory Manager, KEP-693 Node Topology Manager
- KEP-2625 SMT aware cpumanager policy, KEP-2902 distribute CPUs across NUMA nodes, KEP-3327 align CPUs by socket, KEP-4176 spread hyperthreads across physical CPUs, KEP-4540 strict CPU reservation, KEP-4800 split uncore cache
- KEP-3545 improved multi-NUMA alignment, KEP-4622 maximum allowable NUMA nodes, KEP-6007 NUMA utilization-aware options
- KEP-5526 pod-level resource managers, KEP-5554 in-place update alongside the static CPU policy, KEP-6232 memory drift tolerance
- KEP-1539 HugePages, KEP-2400 Node system swap support, KEP-5359 Swap Awareness API

Source code: the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubelet/cm/cpumanager/` (`cpu_manager.go`, `policy_static.go`, `policy_options.go`, `cpu_assignment.go`, `state/`)
- `pkg/kubelet/cm/memorymanager/` (`memory_manager.go`, `policy_static.go`)
- `pkg/kubelet/cm/topologymanager/` (`policy.go`, `policy_*.go`, `policy_options.go`, `scope_*.go`, `numa_info.go`)
- `pkg/kubelet/cm/devicemanager/topology_hints.go`, `pkg/kubelet/cm/container_manager_linux.go`, `pkg/kubelet/cm/admission/errors.go`, `pkg/kubelet/cm/helpers.go`
- `pkg/kubelet/kuberuntime/kuberuntime_container_linux.go`, `pkg/kubelet/allocation/handlers.go`, `pkg/kubelet/nodestatus/setters.go`, `pkg/volume/emptydir/empty_dir.go`
- `cmd/kubelet/app/server.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`
- `pkg/features/kube_features.go` and `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects:

- Linux kernel documentation, "Control Group v2" and "HugeTLB Pages", read 2026-12-28
- The GitHub repository `kubernetes-sigs/scheduler-plugins`, `pkg/noderesourcetopology/README.md` at master, read 2026-12-28

## Self-check questions

1. A node has the `static` CPU policy. A `Guaranteed` pod requests `2500m`. Which CPUs may it use, and does it have a quota?
2. Why does the static policy refuse to start without a CPU reservation?
3. You enable only the `static` CPU policy, and a 10-CPU container ends up on two sockets, although one had 16 free CPUs. Why?
4. Each of two NUMA nodes has 16 CPUs, 3 of them free. A pod asks for 4. What do `best-effort`, `restricted` and `single-numa-node` do?
5. A node has 20Gi free on each of two NUMA nodes, and each already serves small pinned pods. A `Guaranteed` pod asks for 30Gi, with the memory policy `Static` and the topology policy `none`. What happens?
6. `kubeReserved` memory is 1Gi, `systemReserved` is 500Mi, and `evictionHard` has its default. What must `reservedMemory` add up to?
7. A Deployment produces dozens of `Failed` pods with `TopologyAffinityError`, all on one node. Explain the loop.
8. On a node with 64Gi of memory and 16Gi of swap, a `Burstable` container requests 2Gi and has a limit of 4Gi. How much swap may it use with `LimitedSwap`? What if the limit were 2Gi?

> [!success]- Answers
> 1. The shared pool, because the value is not whole. It keeps its quota of 2.5 CPUs.
> 2. Exclusive containers could take every CPU, and the shared pool would be empty.
> 3. Without the Topology Manager, packing starts on the NUMA node with the fewest free CPUs and spills over. It does not search for one that fits everything.
> 4. The only hint is {0,1}, not preferred, because 4 CPUs could fit on one NUMA node of an empty machine. `best-effort` admits, the other two reject.
> 5. It is rejected with `OutOfmemory`. No single NUMA node has 30Gi, and the group is not allowed while single-node allocations exist. The topology policy does not matter.
> 6. 1024 + 500 + 100 = 1624Mi.
> 7. The scheduler compares totals, which fit. The kubelet rejects the pod for its NUMA layout. The failed pod frees its share, the ReplicaSet creates a new one, and the node looks just as good as before.
> 8. 2 / 64 x 16Gi = 512Mi. With a limit equal to the request, 0.

**Next:** [[08 - Devices, GPUs and Dynamic Resource Allocation]]
