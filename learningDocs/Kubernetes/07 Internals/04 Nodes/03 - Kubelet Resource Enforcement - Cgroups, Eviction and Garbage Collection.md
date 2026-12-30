#kubernetes #internals #operations

# Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection

> [!abstract] What you will learn
> - Which cgroups the kubelet creates, which the container runtime creates, and which number goes into which file.
> - How the cgroup driver is chosen in v1.38, and why the kubelet's own setting is normally ignored.
> - How allocatable is computed, and why the scheduler's number and the kernel's ceiling are different on purpose.
> - What one pass of the eviction manager does, step by step, with the exact ranking rules for memory, disk, inodes and process IDs.
> - How the kernel's OOM killer picks a victim, and which kills leave no event behind.
> - When images, dead containers and logs are removed, in which order, and what is never removed.
> - What the kubelet does between a systemd shutdown signal and the power-off.
> - Which metric, event or file proves that each mechanism acted.

## Summary

The kubelet has two ways to protect a node, and they work at different speeds.

**The kernel enforces limits at once.** The kubelet and the runtime write numbers into control groups (cgroups), and the kernel acts on them in the moment a process asks for CPU, memory or a new process ID. The kubelet is not involved when a container is throttled or killed at its limit.

**The kubelet repairs shortages in loops.** For memory of the whole node, disk space and inodes, it measures, compares and then removes something: an image, a dead container or a pod. This takes seconds. If a shortage grows faster than the loop, the kernel's OOM (out of memory) killer decides first.

| Mechanism | Code | Runs | Acts on |
|---|---|---|---|
| Node, QoS and pod cgroups | `pkg/kubelet/cm` | At start, at each pod start and stop, and every minute | cgroup files |
| Eviction manager | `pkg/kubelet/eviction` | Every 10 s | Dead containers, unused images, then pods |
| OOM scores and OOM watcher | `pkg/kubelet/qos`, `pkg/kubelet/oom` | At container start; on each kernel message | `oom_score_adj`, events |
| Container garbage collection | `pkg/kubelet/kuberuntime/kuberuntime_gc.go` | Every minute | Dead containers, sandboxes, log directories |
| Image garbage collection | `pkg/kubelet/images` | Every 5 minutes | Unused images |
| Log rotation | `pkg/kubelet/logs` | Every 10 s | Log files of running containers |
| Graceful node shutdown | `pkg/kubelet/nodeshutdown` | On a signal from systemd | All pods |

The user's side of the same topics is in [[08 - Resource Requests, Limits and Quality of Service]] and [[10 - Disruptions, Eviction and Graceful Shutdown]]. The kernel basics are in [[02 - Containers from First Principles]], and the kubelet's main loop is in [[01 - The Kubelet - Architecture and the Sync Loop]]. This file opens the code of v1.38.0 on Linux with cgroup version 2.

> [!info] How to read the source references
> Paths are relative to the root of `kubernetes/kubernetes` at tag v1.38.0. "Derived" marks a conclusion that I drew from the code and that no documentation page states. Such details can change in any release.

## The cgroup hierarchy

### Who writes what

Two programs share the work. The kubelet creates everything down to the pod. The runtime creates one cgroup per container inside the pod's cgroup, from the values that the kubelet sends through the Container Runtime Interface (CRI, the gRPC API between them).

```text
/sys/fs/cgroup
├── system.slice                                   systemd: sshd, kubelet, containerd ...
├── user.slice                                     systemd: login sessions
└── kubepods.slice                                 kubelet: all pods (node allocatable)
    ├── kubepods-pod<uid>.slice                    kubelet: a Guaranteed pod
    │   └── cri-containerd-<id>.scope              runtime: a container
    ├── kubepods-burstable.slice                   kubelet: QoS class
    │   └── kubepods-burstable-pod<uid>.slice      kubelet: a Burstable pod
    │       ├── cri-containerd-<id>.scope          runtime: the sandbox (pause) container
    │       └── cri-containerd-<id>.scope          runtime: a container
    └── kubepods-besteffort.slice                  kubelet: QoS class
        └── kubepods-besteffort-pod<uid>.slice     kubelet: a BestEffort pod
```

(The systemd driver, with containerd v2.4.4 and runc. The container scope's prefix belongs to the runtime.)

There is no `guaranteed` directory. `initQOSCgroups` in `pkg/kubelet/cm/qos_container_manager_linux.go` creates cgroups for two classes only, and stores the root itself under the name `Guaranteed`. So a `Guaranteed` pod competes for CPU directly with the whole Burstable group, not from inside a third group.

Internally a cgroup is a list of names, the type `CgroupName`, for example `{"kubepods", "burstable", "pod<uid>"}`. Two functions translate it:

| Driver | Function | Result for the example |
|---|---|---|
| `cgroupfs` | `ToCgroupfs` | `/kubepods/burstable/pod<uid>` |
| `systemd` | `ToSystemd` | `/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod<uid>.slice` |

In systemd a dash in a slice name means "child of". The dashes in a pod UID would therefore create a false hierarchy, so the kubelet replaces them with underscores: `pod1234-abcd` becomes `pod1234_abcd`. Search for the underscore form when you look for a pod by UID.

### The cgroup driver

A driver is the way in which a cgroup is created. The `cgroupfs` driver makes directories and writes files. The `systemd` driver asks systemd over D-Bus (the system message bus) to create a slice with properties such as `MemoryMax` and `CPUWeight`, and then also writes the files. On a systemd machine two independent managers of one tree can disagree, and the documentation reports nodes that became unstable under pressure. It recommends the systemd driver on systemd hosts and with cgroup v2.

The kubelet and the runtime must use the same driver. If they do not, the kubelet hands over a parent path that the runtime understands differently. KEP-4033 calls the two separate settings a common cause of user errors, and makes the runtime the single source of truth. At start, `getCgroupDriverFromCRI` in `cmd/kubelet/app/server.go` asks the runtime:

1. Call `RuntimeConfig` over CRI, up to three times with a pause of 2 seconds.
2. If the runtime answers with a driver, **overwrite** `cgroupDriver` with it.
3. If the runtime answers "unimplemented", keep the configured value, log it, and set the metric `kubelet_cri_losing_support{version="1.39.0"}`.
4. On any other error, the kubelet exits.

The feature is stable and always on since v1.34. In practice you configure the driver in the runtime, and the `cgroupDriver` field, with its default `cgroupfs`, matters only for old runtimes.

> [!warning] Do not change the driver of a node with running pods
> The existing pod cgroups have names of the old form. The documentation calls the change a sensitive operation, warns that a kubelet restart may not cure the errors, and advises replacing the node.

### How the tree is built at start

`setupNode` in `pkg/kubelet/cm/container_manager_linux.go` runs once, when the runtime is up:

1. **Check or set kernel settings** (`setupKernelTunables`): among others `vm.overcommit_memory=1`, `vm.panic_on_oom=0`, `kernel.panic=10` and `kernel.panic_on_oops=1`. With `protectKernelDefaults: true` the kubelet does not change them and fails if they differ.
2. **Create `kubepods`** with its limits, if it is missing.
3. **Create the two QoS cgroups** and start their one-minute update.
4. **Enforce**: write the limits of `kubepods` again, and those of the reserved cgroups if you asked for it.

A cgroup "exists" for the kubelet only if every controller it needs is enabled there: `cpu`, `cpuset`, `memory`, `hugetlb` and `pids`, as far as the kernel offers them (`Validate` in `cgroup_v2_manager_linux.go`). A directory with a missing controller counts as absent. This explains the error `cgroup ... has some missing controllers`.

On a cgroup v1 host the kubelet does not start by default. `failCgroupV1` is `true`.

### The QoS level: a sum that follows the pods

`UpdateCgroups` recalculates the QoS cgroups before a new pod cgroup is created, after a pod was killed, and once per minute (`periodicQOSCgroupUpdateInterval`).

| cgroup | `cpu.weight` from | `memory.max` |
|---|---|---|
| `kubepods` | Node CPU minus reservations. Set at start. | Node memory minus reservations. Set at start. |
| `burstable` | The sum of the CPU requests of all active Burstable pods | Not set |
| `besteffort` | Always 2 shares, which is weight 1 | Not set |

The class level has no memory limit by default. An old alpha feature, `QOSReserved`, can set one, so that requests of the higher classes cannot be used by the lower ones. It has been alpha since v1.11 and is off.

The periodic run makes this level-triggered. If one update is lost, or somebody else changes the slice, the next minute repairs it.

### The pod level

`EnsureExists` in `pod_container_manager_linux.go` creates the pod's cgroup before the sandbox, with values from `ResourceConfigForPod`:

| File | Value | Condition |
|---|---|---|
| `cpu.weight` | Shares of the pod's effective CPU request, converted | Always. 1 for BestEffort. |
| `cpu.max` | CPU limit as quota and period | Only if every container has a CPU limit, or the pod has its own |
| `memory.max` | Memory limit | The same condition, for memory |
| `pids.max` | `podPidsLimit` | Only if it is above 0. The default is -1, which means no limit per pod. |
| `hugetlb.<size>.max` | The pod's huge pages. **0** for each size it did not ask for. | If the kernel has the controller |
| `memory.min`, `memory.low`, `memory.high` | See Memory QoS below | Only when configured |

If the cgroup already exists, `EnsureExists` does nothing. A changed `podPidsLimit` therefore reaches only pods that start after the change (derived). In-place resize has its own path, described in [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]].

**Why a pod cgroup at all?** The containers of a pod come and go, but some costs belong to the pod: the pause process, the RuntimeClass overhead, and memory-backed volumes. A page of a memory-backed `emptyDir` stays charged after the container that wrote it has died. With a pod cgroup the charge stays inside the pod.

The cleanup respects the same fact. `cleanupOrphanedPodCgroups` does not delete the cgroup of a dead pod while its volumes still exist, because the charges would move to the parent. It only lowers the CPU weight to the minimum and waits. When the volumes are gone, `Destroy` kills any process that is left, in up to five rounds, and removes the directory.

### The container level

`generateLinuxContainerResources` in `pkg/kubelet/kuberuntime/kuberuntime_container_linux.go` fills the message that goes to the runtime:

| CRI field | Becomes on cgroup v2 | Note |
|---|---|---|
| `CpuShares` | `cpu.weight` | Converted by runc, with a newer formula than the kubelet's |
| `CpuQuota`, `CpuPeriod` | `cpu.max` | Period 100 ms by default |
| `MemoryLimitInBytes` | `memory.max` | The pod's limit, if the container has none |
| `OomScoreAdj` | `oom_score_adj` of the processes | Not a cgroup file |
| `HugepageLimits` | `hugetlb.<size>.max` | |
| `Unified["memory.oom.group"] = 1` | `memory.oom.group` | Unless `singleProcessOOMKill: true` |

The two weight formulas are compared in [[08 - Resource Requests, Limits and Quality of Service]]. Exclusive CPUs, NUMA placement and swap limits also end up in container cgroups. They belong to [[07 - Node Resource Managers - CPU, Memory and Topology]]. The numbers inside a pod and between pods come from different scales, but this does no harm, because a weight is only compared with its siblings.

## Node allocatable

### Two numbers with two purposes

The documentation defines allocatable as what is available for pods. The code computes two versions:

| Value | Formula | Used for | Function |
|---|---|---|---|
| `status.allocatable` | capacity - `kubeReserved` - `systemReserved` - hard eviction threshold (- huge pages, for memory) | The scheduler and the kubelet's own admission check | `GetNodeAllocatableReservation`, then `MachineInfo` in `pkg/kubelet/nodestatus/setters.go` |
| Limit of `kubepods` | capacity - `kubeReserved` - `systemReserved` | The kernel | `getNodeAllocatableInternalAbsolute` |

The difference is the eviction threshold, and it is deliberate. If the kernel's ceiling were equal to the scheduler's number, pods that use everything they were promised would hit an OOM kill before the kubelet could react. The gap is the space in which the kubelet can evict in an orderly way.

Four inputs are easy to get wrong:

- **Capacity** for memory is `MemTotal` of the running kernel, not the installed memory. It can change with a kernel update.
- **Only `memory.available` and `nodefs.available`** reduce allocatable (`hardEvictionReservation`). Soft thresholds and the image filesystem do not.
- **`reservedSystemCPUs`** replaces the CPU part of both reservations with the number of listed CPUs.
- **Reservations above capacity** stop the kubelet with `invalid Node Allocatable configuration`.

### What `enforceNodeAllocatable` does

| Entry | Effect |
|---|---|
| `pods` (default) | `kubepods` gets the limits from the second row above. It also creates the eviction signal `allocatableMemory.available`. |
| `kube-reserved`, `system-reserved` | The kubelet writes the reserved amounts as limits on the cgroup that you name: CPU weight, `memory.max`, `pids.max`, huge pages |
| `kube-reserved-compressible`, `system-reserved-compressible` | CPU weight only |
| `none` | No enforcement |

`kubepods` always gets values, even without `pods`. Then they are the full capacity. The comment in `enforceNodeAllocatableCgroups` gives the reason: the default CPU weight of a new cgroup is low and would starve the pods.

If the memory limit cannot be written because the pods already use more, the kubelet records `FailedNodeAllocatableEnforcement` and tries again every minute. It counts on evictions to bring usage down. The reserved cgroups get no such patience: if one does not exist or lacks a controller, the kubelet fails to start. It never creates them.

> [!warning] An enforced reservation is also a hard memory protection
> The gate `MemoryQoS` is on by default since v1.37. With it, `enforceExistingCgroup` writes `memory.min` equal to the reserved memory into the enforced cgroup, in addition to `memory.max`. This happens even with `memoryReservationPolicy: None` (derived; KEP-2570 describes the intent). The daemons get memory that the kernel never reclaims, and a ceiling at the same value. A reservation that is too small now kills the daemon at that value.

### CPU: the reservation is weaker than it looks

For CPU, nothing holds back a fixed amount. `kubepods` gets a weight, and a weight only matters relative to its siblings at the root of the tree. On cgroup v2 this has a surprising result. An 8-CPU node reserves 400m, so `kubepods` stands for 7600m:

- shares = 7600 x 1024 / 1000 = 7782, and weight = 1 + (7782 - 2) x 9999 / 262142 = **297**
- `system.slice` has the kernel's default weight of **100**, unless somebody changed it

If the system daemons and the pods both want all CPUs, and `user.slice` is idle, the pods get 297 / 397 x 8 = **6.0 CPUs** and not 7.6. If you enforce `system-reserved-compressible` with a reservation of 200m, the kubelet sets the weight of that cgroup to 8. The split is then 297 to 8, and the pods get 7.8 CPUs. (Derived arithmetic, for busy sibling groups with enough threads.)

So enforcement of the compressible part does not only limit the daemons. It is what makes the promised pod share true under contention. The other side is that a daemon outside the pods, such as the kubelet itself, can then get very little CPU on a full node, so reserve honestly.

### Process IDs

Every thread uses a process ID, and the supply is limited per node. There are three separate controls:

| Control | Set by | Enforced by |
|---|---|---|
| Per pod | `podPidsLimit` (default -1) | Kernel, `pids.max` of the pod: `fork` fails |
| All pods together | `pid` in `kubeReserved` or `systemReserved` | Kernel, `pids.max` of `kubepods` |
| Shortage on the node | `pid.available` in `evictionHard` or `evictionSoft` | Kubelet, by eviction |

The capacity is the smaller of `kernel.pid_max` and `kernel.threads-max` (`pkg/kubelet/stats/pidlimit`). Since v1.38 a pod can set its own lower limit with `spec.resources.limits.pids`. This is alpha and off (`PerPodPIDLimit`). A value above the node's limit is capped, with the event `PIDLimitCapped`.

There is no default threshold for `pid.available`. Without your own, the condition `PIDPressure` can never become true (derived).

## Memory QoS

`MemoryQoS` is beta and on by default since v1.37, but two unset fields keep it quiet for pods: `memoryThrottlingFactor` and `memoryReservationPolicy`. The meaning of the settings is in [[08 - Resource Requests, Limits and Quality of Service]]. This section covers where the values are written.

cgroup v2 protection is hierarchical: a child is protected only as far as its ancestors are. If the kubelet wrote `memory.low` only on a container, it would have no effect, because the parents have 0. So `setMemoryQoS` also writes sums on the way up. With `TieredReservation`, where G and B are the memory requests of all Guaranteed and Burstable pods:

| cgroup | `memory.min` | `memory.low` |
|---|---|---|
| `kubepods` | G + B | B |
| `burstable` | 0 | B |
| Guaranteed pod and its containers | request | - |
| Burstable pod and its containers | - | request |

`memory.high`, the throttling threshold, is written per container. The pod cgroup gets one only if the pod uses pod-level resources.

> [!warning] Protection can leak to BestEffort pods
> Most systemd hosts mount cgroup v2 with `memory_recursiveprot`. The kernel then shares protection that no child claims among all children. Under `TieredReservation`, Burstable pods claim `memory.low` and not `memory.min`, so the `memory.min` of `kubepods` can end up protecting `BestEffort` memory. The documentation describes this in "Pod Quality of Service Classes".

Changes need new pods. The kubelet resets the QoS level at start, but does not rewrite existing pods. The policies `Soft` and `Hard` are new in v1.38, alpha and off (`NodeMemoryReservationPolicy`). Kernels before 5.9 can livelock at `memory.high`, and the kubelet logs a warning on them.

## The eviction manager

### Where each number comes from

A signal is an observed amount with a capacity and a time. `makeSignalObservations` in `pkg/kubelet/eviction/helpers.go` builds all of them from one summary, the same data that the kubelet serves at `/stats/summary`.

| Signal | Available | Capacity | Source |
|---|---|---|---|
| `memory.available` | capacity - working set - huge pages | `MemTotal` | Root cgroup, through cAdvisor |
| `allocatableMemory.available` | limit of `kubepods` - working set of `kubepods` | Limit of `kubepods` | The `kubepods` cgroup |
| `nodefs.available`, `.inodesFree` | Free bytes, free inodes | Size, inodes | Filesystem of the kubelet's root directory |
| `imagefs.available`, `.inodesFree` | The same | The same | Filesystem that the runtime names in `ImageFsInfo` |
| `containerfs.available`, `.inodesFree` | The same | The same | Filesystem of the writable layers |
| `pid.available` | capacity - tasks in `/proc/loadavg` | Smaller of `pid_max` and `threads-max` | `/proc` |

**Working set** means usage minus `inactive_file`, the file cache that has not been used recently. On cgroup v2 the root cgroup has no `memory.current`, so its usage is taken as `anon` + `file` from `memory.stat`. Recently used file cache (`active_file`) counts as used. This is why a node with much disk traffic can report memory pressure while `free` shows plenty.

**Huge pages** are subtracted since v1.37 (`HugepageAwareEviction`, beta, on). The memory controller does not count them, so before that change a node with a huge page pool looked emptier than it was.

**The second memory signal is internal.** The documentation's table of signals does not list `allocatableMemory.available`. `addAllocatableThresholds` copies your hard `memory.available` threshold to it, if `pods` is enforced. It catches a case that the node-wide signal misses: the pods together approach the ceiling of `kubepods`, while the node as a whole still has free memory because the daemons use less than reserved. Without it the kernel would kill at that ceiling with no eviction before. There is no such copy for soft thresholds.

### Thresholds and defaults

A threshold has a signal, a value (a quantity or a percentage of capacity), a grace period and an optional minimum reclaim. The type is `Threshold` in `pkg/kubelet/eviction/api/types.go`. **Hard** means nothing more than "grace period 0" (`isHardEvictionThreshold`).

The defaults for Linux (`defaults_linux.go`) are `memory.available: 100Mi`, `nodefs.available: 10%`, `nodefs.inodesFree: 5%`, `imagefs.available: 15%` and `imagefs.inodesFree: 5%`.

**When the defaults apply.** `loadConfigFile` in `cmd/kubelet/app/server.go` decides, after it has read the main file:

| `evictionHard` in the file | `mergeDefaultEvictionSettings` | Result |
|---|---|---|
| Absent | any | All defaults |
| Set | `false` (default) | Exactly what you wrote. The other signals have **no** threshold. |
| Set | `true` | Your values, and defaults for the signals you did not name |

To switch one signal off on purpose, write `0%` or `100%`. Both are parsed as "no threshold". A soft threshold without a grace period stops the kubelet at start. The special behaviour of drop-in files is in [[01 - The Kubelet - Architecture and the Sync Loop]].

> [!warning] One value can switch off disk protection
> `evictionHard: {memory.available: "500Mi"}` removes all disk thresholds. It also raises the allocatable `ephemeral-storage`, because the `nodefs` reservation is gone. Set `mergeDefaultEvictionSettings: true`, or write the complete list.

**`containerfs` cannot be configured.** `UpdateContainerFsThresholds` overwrites it with the thresholds of the filesystem that it really is: `nodefs` or `imagefs`.

> [!info] With one disk, the image threshold decides
> On a node with a single filesystem, `nodefs` and `imagefs` measure the same disk. Both default thresholds stay active. The stricter one is `imagefs.available: 15%`, so `DiskPressure` begins at 15% free space and not at 10% (derived from `makeSignalObservations` and the defaults).

### One pass, step by step

`synchronize` in `eviction_manager.go` is the whole mechanism. It is called in a loop: after a pass without eviction the loop waits 10 seconds (`evictionMonitoringPeriod`, a constant). After an eviction it waits for the pod's cleanup and then starts the next pass **at once**.

```mermaid
flowchart TD
  A["Read fresh stats, build observations"] --> B["Thresholds crossed now, or still inside minimum reclaim"]
  B --> C["Update first-seen times and node conditions"]
  C --> D["Keep those whose grace period is over and whose stats are new"]
  D --> E{"Pod above its own storage limits?"}
  E -- "yes" --> F["Evict all such pods, end of pass"]
  E -- "no" --> G{"Any threshold left?"}
  G -- "no" --> Z["Wait 10 s"]
  G -- "yes" --> H["Take one: memory before everything else"]
  H --> I["Event EvictionThresholdMet, then node-level reclaim"]
  I --> J{"All thresholds satisfied, including minimum reclaim?"}
  J -- "yes" --> Z
  J -- "no" --> K["Rank the pods, evict the first possible one"]
  K --> L["Wait for cleanup, up to 30 s, then next pass"]
```

Details that decide real cases:

1. **Stats are fresh for the node, not for each pod.** The kubelet forces a new measurement of the root and the `kubepods` cgroup. The usage of single pods comes from cAdvisor's cache, which is refreshed every 10 to 15 seconds.
2. **A threshold is ignored if its measurement is not newer than in the last pass** (`thresholdsUpdatedStats`). So one stale number cannot cause two evictions.
3. **Grace periods use the first-seen time.** If the value recovers for one pass, the timer starts again from zero.
4. **One resource per pass.** If memory and disk are both short, memory is handled and disk waits.
5. **One pod per pass** for shortages. Killing is slow and expensive, and each kill may already solve the problem.

### Minimum reclaim

Without a minimum, the kubelet stops as soon as the value is one byte above the threshold, and the next allocation starts it again. `evictionMinimumReclaim` adds hysteresis. A threshold that has fired stays active until available is at least *threshold + minimum*. It does not start eviction earlier: a value that lies between the two and has not crossed the threshold does nothing.

### Node-level reclaim before pods

For disk signals the kubelet first removes things that nobody uses. What it can do depends on the disk layout, which it detects in its first pass and then keeps until it restarts:

| Layout | Signal | Reclaimed first (`buildSignalToNodeReclaimFuncs`) | Pod usage that is ranked (`buildSignalToRankFunc`) |
|---|---|---|---|
| One disk | All | Dead containers, then unused images | Writable layers + logs + local volumes |
| Separate disk for the runtime | `nodefs` | **Nothing** | Logs + local volumes |
| | `imagefs`, `containerfs` | Dead containers, then unused images | Writable layers |
| Only images on a separate disk ("split image") | `nodefs`, `containerfs` | Dead containers | Writable layers + logs + local volumes |
| | `imagefs` | Unused images | Nothing measurable: priority decides |

The split image layout needs `KubeletSeparateDiskGC` (beta, on) and a runtime that supports it. The documentation names only CRI-O.

The order in the first row is not accidental. A dead container still counts as a user of its image. Only after it is gone can the image be removed.

This is a different action from the periodic garbage collection. `DeleteUnusedImages` removes **every** unused image that is older than the minimum age, not just enough to reach a target.

After the reclaim the kubelet measures again. It skips the pod eviction only if **no** configured threshold is crossed any more, including minimum reclaim (`reclaimNodeLevelResources`). Two consequences (derived):

- A **soft** threshold counts here even if its grace period is not over. With hard `nodefs.available: 10%` and soft `15%`, a cleanup that brings the disk from 9% to 13% free does not prevent an eviction.
- A shortage of a *different* resource counts too.

There is no node-level reclaim for memory and process IDs.

### Ranking the pods

The candidates are all active pods, with the resources that the node has allocated to them. `multiSorter` compares two pods with a list of functions. The first function that sees a difference decides.

| Signal | 1st | 2nd | 3rd |
|---|---|---|---|
| Memory (both signals) | Usage above request first | Lower priority first | Larger (usage - request) first |
| Disk space | Usage above request first | Lower priority first | Larger (usage - request) first |
| Inodes | Uses any inode first | Lower priority first | Larger (inodes - `ephemeral-storage` request) first |
| Process IDs | - | Lower priority first | More processes first |

Reading notes:

- **"Request" is the effective pod request**, with init containers, sidecars, pod-level values and overhead.
- **A pod without statistics goes first** in every function that needs them.
- **The class is not used.** `BestEffort` pods come early only because any usage is above a request of 0.
- **The third rule also orders the pods below their request.** The one that is closest to its request goes first.
- **The inode row mixes units.** The code subtracts a request in bytes from a number of inodes. In practice, among pods of equal priority, those without an `ephemeral-storage` request go first, sorted by inodes, and those with one come after (derived from `disk` in `helpers.go`).

### What is never evicted

`evictPod` refuses pods for which `IsCriticalPod` is true: static pods, mirror pods, and pods with a priority of 2,000,000,000 or more. It logs `cannot evict a critical pod`, and the loop goes on to the next pod in the ranking. If nobody is left, it logs `unable to evict any pods from the node` and tries again in the next pass.

So a critical pod with a memory leak is not a candidate, and its neighbours pay for it one by one. This is a strong reason for memory limits on node agents.

### The eviction itself

1. Event `Evicted` on the pod, with the resource, the threshold, the available amount and the containers above their request.
2. The pod worker gets an update of type `kill` with the eviction flag. The status becomes `Failed`, reason `Evicted`, and condition `DisruptionTarget` with reason `TerminationByKubelet`.
3. The containers are stopped. The grace period is **1 second** for a hard threshold. For a soft one it is the smaller of `evictionMaxPodGracePeriod` and the pod's own value. The kubelet waits at least 2 seconds before it sends SIGKILL in any case.
4. The call blocks until the containers are stopped, or for 1.5 times the grace period, at least 10 seconds. After that the event `ExceededGracePeriod` appears.
5. The manager polls once per second, for at most 30 seconds, until the pod worker has finished: volumes unmounted, cgroup removed.
6. The counter `kubelet_evictions` rises for the signal.

Because the pod is marked as evicted, all of its dead containers may be removed immediately, together with their logs. `kubectl logs` often finds nothing after an eviction. Ship the logs off the node ([[01 - Logging]]).

A failed kill still counts as an eviction for the loop: `evictPod` returns true. The manager then waits and measures again, and does not take a second pod blindly.

### Local storage limits

Before it looks at the node, each pass checks the pods against their own limits (`localStorageEviction`), in this order: `sizeLimit` of each `emptyDir`, the pod's total against the sum of the limits, and each container's logs plus writable layer against its limit. The differences to a pressure eviction are:

| | Node pressure | Own limit |
|---|---|---|
| Pods per pass | One | All that are over a limit |
| Priority, ranking | Yes | No |
| Grace period | 1 s, or soft settings | 1 s |
| `DisruptionTarget` | Yes | No |
| `eviction_signal` in the metric | Name of the signal | `emptydirfs.limit`, `ephemeralpodfs.limit`, `ephemeralcontainerfs.limit` |

Critical pods are exempt here as well. Memory-backed `emptyDir` volumes are skipped since v1.38, because the kernel enforces their size. On a node with a separate image filesystem, the per-container check covers only the logs (derived). What counts as usage is explained in [[01 - Volumes and Ephemeral Storage]].

### Conditions, taints and admission

```mermaid
sequenceDiagram
  participant E as eviction manager
  participant K as kubelet node status loop
  participant A as API server
  participant N as node lifecycle controller
  participant S as scheduler
  E->>E: "threshold crossed: condition true in memory"
  Note over E: "new pods are rejected on the node from now on"
  K->>A: "next status update, up to 10 s: MemoryPressure True"
  A-->>N: "watch"
  N->>A: "taint memory-pressure:NoSchedule"
  A-->>S: "watch: no new pods"
```

- The condition becomes true on the **first** crossing, even while a soft grace period is running.
- It becomes false only when the threshold, including minimum reclaim, has not been seen for `evictionPressureTransitionPeriod` (5 minutes).
- In between, the kubelet's own admission check (`Admit`) closes the gap until the scheduler knows. With memory pressure alone it admits pods that are not `BestEffort`, and `BestEffort` pods that tolerate the taint. With any other condition it admits only critical pods. A rejected pod becomes `Failed` with reason `Evicted` and the message `The node had condition: [DiskPressure]. `

These taints have the effect `NoSchedule` only. They never remove a running pod. How the control plane handles nodes that stop reporting is in [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

**All of this lives in the kubelet's memory.** After a restart the conditions, the first-seen times and the transition timer are gone. A node under a soft shortage starts its grace period again, and the condition can drop at once (derived).

### Why the loop cannot be faster for memory

The kubelet once had a remedy for the 10-second gap. With `kernelMemcgNotification: true`, the kernel wakes the eviction manager when a cgroup crosses a memory value (`threshold_notifier_linux.go`). This uses an interface that exists only in cgroup v1. On cgroup v2, `NewCgroupNotifier` returns `disabledThresholdNotifier`, which does nothing. The comment names `memory.events` and pressure data as a future replacement.

> [!warning] `kernelMemcgNotification` has no effect on cgroup v2
> The documentation still offers it as a way to be notified immediately. On a current node only a larger threshold and honest reservations help.

You can estimate the threshold that you need. The time from crossing to relief is up to 10 s for the pass, plus about 3 s to stop and clean up a pod. A process that allocates 100 MiB per second needs about 1300 MiB of threshold. The default of 100 MiB covers growth of about 8 MiB per second. This is my estimate. To test it, run a memory hog on a spare node and see who acts first.

## Out of memory: the kernel's side

### The score

The kernel gives each process *badness points*: its resident memory, swap and page tables in pages, plus `oom_score_adj` x (total pages / 1000). The highest number dies. An adjustment of -1000 means never.

`GetContainerOOMScoreAdjust` in `pkg/kubelet/qos/policy.go`:

| Process | `oom_score_adj` |
|---|---|
| Kubelet (`oomScoreAdj`) | -999 |
| Containers of pods with the class `system-node-critical`, any QoS | -997 |
| `Guaranteed` | -997 |
| `Burstable` | 1000 - 1000 x memory request / node memory, kept between 3 and 999 |
| `BestEffort` | 1000 |

Division is by the node's *capacity*, in whole numbers. Two refinements for Burstable pods:

- **Pod-level resources:** the part of the pod's request that no container claims is divided equally among all containers.
- **Native sidecars:** a sidecar gets an adjustment that is at most that of the regular container with the smallest request. A sidecar with a tiny request would otherwise be the first to die, and the application would lose its proxy.

The heuristic assumes one big process per container. The comment in the code says that it fails for a container with many small processes, because the kernel scores each process alone.

### Three kinds of OOM kill

| | Container limit | `kubepods` limit | Whole node |
|---|---|---|---|
| Trigger | `memory.max` of the container or pod | `memory.max` of `kubepods` | No free memory at all |
| Candidates | Processes in that cgroup | Processes of all pods | All processes |
| Kernel log | `oom_memcg=/kubepods.slice/...` | `oom_memcg=/kubepods.slice` | `global_oom` |
| Event `SystemOOM` on the node | No | **No** | Yes |

With `memory.oom.group` set, the kernel kills all processes of the victim's container together, in all three cases. It looks for the highest cgroup with this flag between the victim and the cgroup that ran out. The kubelet sets it only on containers, so a kill never takes a whole pod.

### What you see afterwards

The kernel does not tell the kubelet. Two paths carry the news:

1. **The container status.** The runtime sees exit code 137 and checks the `oom_kill` counter in the cgroup's `memory.events`. If it is above 0, containerd v2.4.4 sets the reason `OOMKilled`. This counter includes kills of every kind, so a node-wide kill shows up the same way. With the systemd driver there is a race: systemd may delete the cgroup before containerd has read it, and then the reason is only `Error` (described in a comment in containerd's `internal/cri/server/events.go`). **Exit code 137 without `OOMKilled` does not rule out an OOM kill.**
2. **The kernel log.** `pkg/kubelet/oom` reads `/dev/kmsg` and parses the OOM messages. It feeds the metric `container_oom_events_total`, and for a node-wide OOM it records the event `SystemOOM`: `System OOM encountered, victim process: ..., pid: ...`.

There is no event for a kill at a container's own limit. The pod's status and the metric are the evidence.

> [!warning] A node-wide kill is not counted on the container
> In a node-wide OOM the kernel prints `global_oom` where the parser expects `oom_memcg=`. The container's name is then not recognised, and the kill is counted for the root cgroup `/` (derived from `oomparser_linux.go` and the kernel's `mem_cgroup_print_oom_context`, v7.4). An alert on `container_oom_events_total` per container misses it. Alert on `SystemOOM` as well.

The kernel also limits how often it prints these reports, so in a storm of kills the metric can be too low.

An OOM kill and an eviction differ in what happens next. After an OOM kill the container restarts in the same pod, on the same node. After an eviction the pod is over.

## Pressure stall information

Free memory tells you how much is left. It does not tell you whether anybody suffers. **Pressure stall information** (PSI) measures the share of time in which tasks wait for CPU, memory or I/O. `some` means at least one task was waiting. `full` means that all non-idle tasks were.

The kubelet has exposed it since v1.33, and the feature `KubeletPSI` is stable and always on since v1.36. It needs cgroup v2 and a kernel with PSI enabled. The kubelet checks once whether `cpu.pressure` can be opened, and logs `PSI support not available` if not.

| Where | Names |
|---|---|
| `/metrics/cadvisor` | `container_pressure_{cpu,memory,io}_{waiting,stalled}_seconds_total`. `waiting` is `some`, `stalled` is `full`. |
| `/stats/summary` | `psi` under `cpu`, `memory` and `io`, for node, pod and container, with averages over 10, 60 and 300 s |

**In v1.38 the kubelet only reports PSI. It does not act on it.** No eviction signal, node condition or taint uses it. KEP-5394 plans node conditions, but v1.38.0 contains no gate for them.

## Garbage collection

### Images

The image manager (`pkg/kubelet/images/image_gc_manager.go`) keeps a record per image: when it was first seen, when it was last in use, its size, and whether the runtime has pinned it. A loop refreshes the records every 5 minutes. An image is *in use* if any container on the node refers to it, running or dead, or mounts it as an image volume.

`GarbageCollect` runs every 5 minutes, in two steps:

1. **By age**, if `imageMaximumGCAge` is set: remove images that have not been used for longer than this.
2. **By space**: if the image filesystem is at or above `imageGCHighThresholdPercent` (85), free enough to get down to `imageGCLowThresholdPercent` (80).

The order of removal is *last used, oldest first*. Equal times are broken by the time of first detection. These images are skipped:

| Skipped | Reason |
|---|---|
| In use, also by a dead container | Removing the container comes first |
| Pinned by the runtime | Typically the sandbox image |
| First seen less than `imageMinimumGCAge` ago (2 minutes), in step 2 only | It may have just been pulled for a container that is about to start |

```text
usage         = 100 - (available x 100 / capacity)      (the quotient is rounded down)
amount to free = capacity x (100 - low) / 100 - available
```

If not enough can be freed, the event `FreeDiskSpaceFailed` on the node says so, and after a second failure in a row also `ImageGCFailed`. The usual cause is that something other than unused images fills the disk.

Three limits of this design (derived):

- **Sizes are added per image.** Images that share layers free less than the sum, so the disk can stay above the low mark until the next round.
- **An image that was never used counts as infinitely old.** Its last-used time is empty. With `imageMaximumGCAge` set, and once the kubelet has run longer than that age, step 1 removes such an image at the next pass, even one that was pulled a minute ago. If you pre-pull images, run a container that keeps them in use, or leave this setting off.
- **Ages live in memory.** A kubelet restart resets them. The age rule then waits for its full period again, which the documentation also says.

**Image garbage collection and eviction look at the same disk.** With the defaults both begin at about 85% usage. The eviction manager checks every 10 seconds and the image collector every 5 minutes, so on a disk that fills quickly the eviction manager is normally first. It removes *all* unused images and not only 5% of the disk. If you want the gentle mechanism to win, keep a distance between the two, for example collection at 75% and eviction at 90%.

To switch the periodic collection off, set the high threshold to 100 and the maximum age to 0. The eviction manager still removes images.

### Dead containers

Dead containers are kept on purpose. They hold the last logs, for `kubectl logs --previous`, and they are the evidence by which the kubelet knows that a container has run. Three code paths remove them:

| When | What | Function |
|---|---|---|
| After each container death | All but the newest dead one with the same name in that pod | `podContainerDeletor` |
| Every minute | The full policy below | `containerGC.GarbageCollect` |
| Under disk pressure | The same, and also all containers of pods that have finished but still exist in the API | `DeleteAllUnusedContainers` |

The policy, in order:

1. Skip running containers and those younger than the minimum age (0).
2. Remove all containers of pods that are deleted or evicted.
3. For each pair of pod and container name, keep at most **1** dead instance.
4. Apply a node-wide maximum, if one is set. The default of -1 means none.
5. Remove sandboxes that are not ready, contain no containers, and are not the newest of an existing pod.
6. Remove log directories under `/var/log/pods` whose pod is gone.

Steps 2 and 6 wait until every pod source has delivered at least once. After a restart, "I do not know this pod" must not be read as "this pod is deleted".

The three numbers are command-line flags only (`--minimum-container-ttl-duration`, `--maximum-dead-containers-per-container`, `--maximum-dead-containers`). They are deprecated in favour of eviction thresholds.

> [!tip] Finished Jobs lose their logs first
> Under disk pressure the kubelet removes the containers of completed pods, together with their logs, before it evicts anything. The Pod object stays, but `kubectl logs` fails.

### Container logs

The runtime writes each container's output to `/var/log/pods/<namespace>_<pod>_<uid>/<container>/<restart count>.log`. The kubelet rotates these files (`pkg/kubelet/logs/container_log_manager.go`).

| Setting | Default | Meaning |
|---|---|---|
| `containerLogMaxSize` | `10Mi` | Rotate at or above this size. A negative value switches rotation off. |
| `containerLogMaxFiles` | 5 | Files per container instance, with the active one. At least 2. |
| `containerLogMonitorInterval` | `10s` | How often the sizes are checked. At least 3 s. |
| `containerLogMaxWorkers` | 1 | Rotations in parallel |

Every interval, all running containers go into a queue, and the workers take them out. For a file that is too large, a worker does this:

1. Delete temporary leftovers of an earlier failure.
2. Delete the oldest rotated files until at most `containerLogMaxFiles - 2` are left.
3. Compress the rotated files that are not compressed yet.
4. Rename the active file to `<name>.<timestamp>`.
5. Call `ReopenContainerLog`, so that the runtime opens a new file. If this fails, rename the file back.

The newest rotated file stays uncompressed until the next round. A log agent that still reads it can finish.

The size is a trigger and not a limit. A container that writes 50 MiB per second reaches 500 MiB between two checks, and with one worker a long compression delays all other containers. For very chatty nodes, raise the number of workers and shorten the interval. `kubectl logs` reads only the active file, so directly after a rotation it shows little.

Rotation protects against a single endless log. The eviction manager is the second line: logs count against `nodefs` and against the container's `ephemeral-storage` limit.

## Graceful node shutdown

### How the kubelet gets time

systemd's login manager, `logind`, lets programs hold *inhibitor locks*. A lock of the type `delay` holds back a shutdown until it is released, but at most for `InhibitDelayMaxSec`. systemd's default for this is 5 seconds.

`managerImpl.start` in `pkg/kubelet/nodeshutdown/nodeshutdown_manager_linux.go` prepares this when the kubelet starts:

1. Connect to D-Bus and read the present maximum delay.
2. If it is shorter than the configured total, write `/etc/systemd/logind.conf.d/99-kubelet.conf` and make logind reload. Then check up to 5 times, with growing pauses, whether the new value is active. If not, the kubelet logs `Failed to start node shutdown manager` and runs on **without** the feature until its next restart. It retries every second only if a connection that once worked is lost.
3. Take the lock: `what=shutdown`, `who=kubelet`, `mode=delay`.
4. Listen for the signal `PrepareForShutdown`.

The gate `GracefulNodeShutdown` is beta and on, but with no configured period `NewManager` returns a stub that does nothing.

**Why systemd?** KEP-2000 discusses the alternatives. Stopping containers through the `TimeoutStopSec` of their systemd scopes would ignore `preStop` hooks. Listening to power events directly would conflict with systemd. And asking people to drain first does not help when the shutdown is not theirs, as with preemptible machines.

### Groups and periods

The code knows only one form of configuration, a list of priorities with periods. The two simple fields are converted into it by `migrateConfig`:

| You set | Becomes |
|---|---|
| `shutdownGracePeriod: 120s`, `shutdownGracePeriodCriticalPods: 20s` | priority 0: 100 s, priority 2000000000: 20 s |
| `shutdownGracePeriodByPodPriority` | Used as it is, sorted from low to high |

You cannot set both forms. A pod belongs to the entry with the highest priority value that is not above its own. Pods below the lowest entry join the lowest one.

`killPods` works through the groups one after another:

- All pods of a group are stopped in parallel, each with the smaller of its own grace period and the group's period.
- The group ends when all its pods are dead **and** their volumes are unmounted, or when its period is over. The volume wait is there for the storage drivers. They usually run with a critical priority and are still needed.
- Empty groups take no time.

The longest possible delay is the **sum** of all periods. This is also the value that the kubelet requests from logind.

### What the pods look like afterwards

Each pod gets the phase `Failed`, the reason `Terminated`, the message `Pod was terminated in response to imminent node shutdown.` and the condition `DisruptionTarget` with the reason `TerminationByKubelet`. A pod that had already succeeded keeps `Succeeded`.

The status manager writes this to the API server while the machine is still up. If the API server cannot be reached in that moment, for example because the control plane shuts down at the same time, the API keeps the old status until the kubelet returns. On the next start a `Failed` pod is not restarted. Its controller has to replace it. Static pods start again, because their desired state is a file (derived).

Static pods and critical pods are **not** exempt here, unlike in eviction. They are only last.

### State and cancellation

The times go to the file `graceful_node_shutdown_state` in the kubelet's root directory, so that the metrics survive the reboot. `kubelet_graceful_shutdown_start_time_seconds` is set and the end time is 0 if the last shutdown did not finish. That is the test for "my periods are too short, or systemd did not wait".

If the shutdown is cancelled, systemd sends the signal with the value false. The kubelet reports the node as ready, accepts pods and takes a new lock. The pods that were stopped stay stopped.

## Worked examples

> [!info] These examples are illustrative
> They are calculated by hand from the v1.38.0 source and the documentation. Nothing was captured from a cluster. Node sizes, usages and stop times are assumptions, stated in each example.

### Example 1: every number for one node

8 CPUs, `MemTotal` 32 GiB, 1 GiB of it reserved as 2 MiB huge pages, a 200 GiB disk, `threads-max` 255,000.

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
kubeReserved: {cpu: 200m, memory: 1Gi, ephemeral-storage: 2Gi, pid: "1000"}
systemReserved: {cpu: 200m, memory: 512Mi, ephemeral-storage: 1Gi, pid: "1000"}
mergeDefaultEvictionSettings: true
evictionHard:
  memory.available: 500Mi
```

| | CPU | Memory | Ephemeral storage | PIDs |
|---|---|---|---|---|
| Capacity | 8000m | 32768Mi | 200Gi | 255000 |
| Both reservations | -400m | -1536Mi | -3Gi | -2000 |
| **Limit of `kubepods`** | **7600m**, weight 297 | **31232Mi**, `memory.max` 32749125632 | not a cgroup value | **253000**, `pids.max` |
| Hard eviction | - | -500Mi | -20Gi (10%) | - |
| Huge pages | - | -1024Mi | - | - |
| **Allocatable** | **7600m** | **29708Mi** | **177Gi** | not reported |

The kernel stops the pods at 31232Mi, and the scheduler promises 29708Mi. The difference of 1524Mi is the eviction threshold plus the huge pages. `imagefs.available: 15%` comes from the merged defaults. It has no influence on allocatable, but on this single disk it starts evictions at 30 GiB free, while the scheduler has kept back only 23 GiB.

### Example 2: the cgroup values of one Burstable pod

A node with 16 GiB, systemd driver, `podPidsLimit: 4096`, runc 1.6.1. The pod has two containers:

| Container | CPU request, limit | Memory request, limit |
|---|---|---|
| `web` | 500m, none | 512Mi, 1Gi |
| `proxy` | 100m, 500m | 128Mi, 256Mi |

**The kubelet writes the pod cgroup** (`kubepods-burstable-pod<uid>.slice`):

| File | Calculation | Value |
|---|---|---|
| `cpu.weight` | 600 x 1024 / 1000 = 614 shares. 1 + 612 x 9999 / 262142 = 24.3 | `24` |
| `cpu.max` | `web` has no CPU limit, so the pod has none | `max 100000` |
| `memory.max` | 1024Mi + 256Mi = 1280Mi | `1342177280` |
| `pids.max` | | `4096` |
| `hugetlb.2MB.max` | None requested | `0` |

**The runtime writes the container cgroups:**

| File | `web` | `proxy` |
|---|---|---|
| `cpu.weight` (runc's formula) | 512 shares: `59` | 102 shares: `17` |
| `cpu.max` | `max 100000` | 500 x 100000 / 1000: `50000 100000` |
| `memory.max` | `1073741824` | `268435456` |
| `memory.oom.group` | `1` | `1` |
| `oom_score_adj` of the processes | 1000 - 1000 x 512 / 16384 = 1000 - 31 = `969` | 1000 - 7 = `993` |

**The kubelet also updates the class.** If all Burstable pods on the node now request 2600m, `kubepods-burstable.slice` gets 2662 shares, which is weight 102.

**With Memory QoS configured** (`memoryThrottlingFactor: 0.9`, `memoryReservationPolicy: TieredReservation`):

| File | `web` | `proxy` | Pod |
|---|---|---|---|
| `memory.low` | `536870912` | `134217728` | `671088640` |
| `memory.high` | 512 + 0.9 x 512 = 972.8Mi, rounded down to a page: `1020051456` | 128 + 0.9 x 128 = 243.2Mi: `255012864` | Not set, no pod-level resources |

`web` can fill its 1 GiB alone and is then killed alone. The pod limit equals the sum of the container limits, so it only becomes important through what belongs to no container.

### Example 3: memory pressure with five pods

A node with 16384Mi. `kubeReserved` and `systemReserved` are 512Mi each, and `evictionHard` has `memory.available: 500Mi` with a minimum reclaim of 200Mi. The limit of `kubepods` is 15360Mi. The daemons use only 400Mi.

| Pod | Class | Priority | Request | Working set | Above request |
|---|---|---|---|---|---|
| `batch` | BestEffort | 0 | 0 | 900Mi | +900Mi |
| `cache` | Burstable | 0 | 2048Mi | 2600Mi | +552Mi |
| `web` | Burstable | 1000 | 4096Mi | 5000Mi | +904Mi |
| `agent` | Burstable | 2000001000 | 256Mi | 2500Mi | +2244Mi |
| `db` | Guaranteed | 1000 | 4096Mi | 3900Mi | -196Mi |

**Which signal fires?** The pods use 14900Mi together.

- `memory.available` = 16384 - (14900 + 400) = 1084Mi. Above 500Mi, no problem.
- `allocatableMemory.available` = 15360 - 14900 = **460Mi**. Below 500Mi.

The node has more than 1 GiB free, and still a pod must go, because the pods are close to the ceiling of `kubepods`.

**Ranking.** Above the request: `batch`, `cache`, `web`, `agent`. By priority: `batch` and `cache` (0), `web` (1000), `agent`. Between the first two, 900 is more than 552. The order is `batch`, `cache`, `web`, `agent`, `db`.

**First pass.** `batch` gets 1 second and is `Failed`. The message begins with `The node was low on resource: memory. Threshold quantity: 500Mi, available: 460Mi. Container batch was using 900Mi, request is 0, has larger consumption of memory. ` (assembled from the format strings, for a container named `batch`).

**Second pass**, directly after the cleanup: available is 15360 - 14000 = 1360Mi. The target is 500 + 200 = 700Mi. Done. `MemoryPressure` stays `True` for 5 more minutes, and no `BestEffort` pod is accepted without a toleration.

**The real culprit is `agent`.** It uses almost ten times its request, but its priority makes it exempt. If its leak continues, the next victims are `cache`, then `web`, then `db`, a `Guaranteed` pod that did nothing wrong. A memory limit of 512Mi on `agent` would have restarted one container and spared the others.

### Example 4: a full image disk

A node with a separate 100 GiB disk for the runtime. `imagefs.available: 15%` is 15 GiB, and the minimum reclaim is 5 GiB. Available: 14 GiB.

| Image | Size | State |
|---|---|---|
| `app:1` | 3 GiB | Unused for days |
| `tool:2` | 1 GiB | Pulled 1 minute ago, not used yet |
| `pause` | small | Pinned |

| Pod | Priority | Request (`ephemeral-storage`) | Writable layer |
|---|---|---|---|
| `report` | 0 | none | 6 GiB |
| `web` | 0 | 2 GiB | 1 GiB |
| `build` | 100 | 4 GiB | 12 GiB |

1. **Dead containers** are removed. Assume that they held nothing.
2. **Unused images:** `app:1` goes. `tool:2` is younger than 2 minutes and stays. Available: 17 GiB.
3. **Is that enough?** The target is 15 + 5 = 20 GiB. No. Without a minimum reclaim, the pass would end here without an eviction.
4. **Ranking** by the writable layer only, since logs and volumes are on the other disk. Above the request: `report` and `build`. `report` has the lower priority and goes, although `build` uses twice as much.
5. After its containers are removed, 23 GiB are available.

The metric rises for `imagefs.available` or for `containerfs.available`. On this layout both signals have the same value and threshold, and the code does not define which one is taken (derived). Sum over both in a dashboard.

### Example 5: the timeline of a shutdown

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
shutdownGracePeriodByPodPriority:
  - {priority: 0, shutdownGracePeriodSeconds: 60}
  - {priority: 10000, shutdownGracePeriodSeconds: 30}
  - {priority: 2000000000, shutdownGracePeriodSeconds: 15}
```

The kubelet requests 60 + 30 + 15 = 105 seconds from logind.

| Pod | Priority | Own grace period | Gets | Behaviour (assumed) |
|---|---|---|---|---|
| `web` | 0 | 30 s | 30 s | Exits after 5 s |
| `worker` | 0 | 300 s | 60 s | Does not stop by itself |
| `db` | 10000 | 120 s | 30 s | Exits after 12 s, its volume needs 3 s to unmount |
| Network and storage agents | 2000001000 | 30 s | 15 s | Exit after 4 s |

| Time | Event |
|---|---|
| 0 s | Someone types `reboot`. logind sends `PrepareForShutdown(true)`. Event `Shutdown` on the node. Status is sent at once: `Ready` is `False`, with "node is shutting down" in the message. New pods are rejected with the reason `NodeShutdown`. |
| 0 s | `web` and `worker` get SIGTERM |
| 5 s | `web` is gone |
| 60 s | `worker` is killed, and the period of the first group is over |
| 60 s | `db` gets SIGTERM |
| 75 s | `db` has stopped and its volume is unmounted. The group ends 15 s early. |
| 75 s | The agents get SIGTERM |
| 79 s | All pods are gone. The kubelet writes the end time and releases the lock. systemd stops the services, the kubelet among them. |

`worker` used up its whole period and `db` could not have it: the periods are not shared between groups. If logind's maximum had stayed at the default 5 seconds, the machine would have continued its shutdown at 5 s, in the middle of the first group.

## Good practice

- **Let the runtime decide the cgroup driver.** Documented: use `systemd` on a systemd host. Set it in the runtime, and check the kubelet's log line `Using cgroup driver setting received from the CRI runtime`.
- **Reserve resources on every node.** Documented: configure `kubeReserved` and `systemReserved` according to the density of the node. Rule of thumb: take the highest working set of `system.slice` over a busy week and add a margin. To test it, fill the node with pods that use their full requests and watch the daemons.
- **Enforce `pods` first, then only the compressible part of the reservations.** Documented order. Enforce memory on daemons only if you know their peak, because they are killed at the limit.
- **Write all eviction thresholds, or merge the defaults.** Then read the effective configuration from the kubelet's log, not from your file.
- **Raise the memory threshold above 100Mi.** Rule of thumb: growth rate of your fastest application x 13 seconds. To test it, let a program allocate at that rate and check that you see `Evicted` and not `SystemOOM`.
- **Set a minimum reclaim for disks.** Rule of thumb: 5 to 10% of the disk. Without it a full disk can cost one pod per pass. To test it, compare `kubelet_evictions` before and after.
- **Keep image collection well below the disk threshold.** For example high 75, low 70, and eviction at 10 to 15% free.
- **Give node agents memory limits.** Critical pods are never evicted, so a limit is the only brake.
- **Set `podPidsLimit`.** Documented as protection against fork bombs. Without it one pod can use up the process IDs of all.
- **Configure graceful shutdown with a sum that you have checked** in `logind`, not only in the kubelet configuration. Drain anyway before planned work.
- **Alert on causes, not only on evictions:** memory PSI `full`, free disk space, and `SystemOOM`.

One configuration with these ideas. The values are examples and not a recommendation for your nodes:

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
kubeReserved: {cpu: 200m, memory: 1Gi, ephemeral-storage: 2Gi, pid: "2000"}
systemReserved: {cpu: 200m, memory: 512Mi, ephemeral-storage: 2Gi, pid: "2000"}
enforceNodeAllocatable: ["pods"]
podPidsLimit: 4096
mergeDefaultEvictionSettings: true
evictionHard:
  memory.available: 750Mi
  pid.available: 5%
evictionMinimumReclaim:
  memory.available: 250Mi
  nodefs.available: 5%
  imagefs.available: 5%
imageGCHighThresholdPercent: 75
imageGCLowThresholdPercent: 70
shutdownGracePeriod: 90s
shutdownGracePeriodCriticalPods: 20s
```

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Sandboxes or containers fail to start after a runtime change | The cgroup driver of the node changed under existing pods | Replace the node, or drain it before the change |
| Kubelet exits with `Failed to enforce System Reserved Cgroup Limits on ...` | The named cgroup does not exist or lacks a controller | Create the slice first, or remove the entry from `enforceNodeAllocatable` |
| Event `FailedNodeAllocatableEnforcement`, repeated each minute | Pods use more than the new, lower limit of `kubepods` | Drain the node, then change reservations |
| `sshd` or the runtime is killed regularly after you enforced a reservation | `memory.max` of the reserved cgroup is too low | Raise the reservation, or use the compressible variant |
| Pods are evicted while `free` shows free memory | `active_file` cache, huge pages, or the allocatable signal | Compute both signals by hand, see Debugging |
| Eviction of a pod within its request | Daemons or critical pods use more than planned | Correct reservations, limit the agents |
| Pods are evicted one after another | The pressure source is exempt or outside the pods, or there is no minimum reclaim | Look at critical pods and `system.slice` |
| `DiskPressure` at 15% free, although `nodefs` is set to 10% | `imagefs.available: 15%` applies to the same disk | Set both values |
| `DiskPressure` with a separate image disk, and nothing is cleaned | There is no node-level reclaim for `nodefs` in this layout | Find large logs and `emptyDir` volumes, set limits |
| `SystemOOM`, but no eviction | Growth faster than the loop | Larger threshold and reservation, limits on pods |
| Exit code 137, reason `Error` | SIGKILL after the grace period, or an OOM kill whose cgroup disappeared too early | Check the kernel log of the node |
| Pre-pulled images vanish | They were never used, and `imageMaximumGCAge` is set, or disk pressure removed them | Keep them in use with a DaemonSet |
| `FreeDiskSpaceFailed` every 5 minutes | Something other than unused images fills the disk | Look at logs, volumes and in-use images |
| One log file is far larger than `containerLogMaxSize` | The container writes faster than the check, or the worker is busy | Shorter interval, more workers, less logging |
| Pods die at once at shutdown, although periods are set | logind kept its short delay | Check `InhibitDelayMaxUSec` and the kubelet log for `Failed to start node shutdown manager` |

## Debugging

### Compute the signals yourself

On the node, for cgroup v2 with the systemd driver:

```bash
# memory.available: MemTotal - (anon + file - inactive_file) - huge pages
grep -E 'MemTotal|Hugetlb' /proc/meminfo
grep -E '^(anon|file|inactive_file) ' /sys/fs/cgroup/memory.stat

# allocatableMemory.available: memory.max - (memory.current - inactive_file)
cat /sys/fs/cgroup/kubepods.slice/memory.max /sys/fs/cgroup/kubepods.slice/memory.current
grep '^inactive_file ' /sys/fs/cgroup/kubepods.slice/memory.stat
```

The kubelet's own view is in `/stats/summary`. The API path needs access to the node's `stats` or `proxy` subresource ([[01 - The Kubelet - Architecture and the Sync Loop]]).

```bash
kubectl get --raw /api/v1/nodes/node-1/proxy/stats/summary
kubectl get --raw /api/v1/nodes/node-1/proxy/configz
kubectl describe node node-1
```

At log verbosity 3 the kubelet prints every observation and every threshold of each pass.

### Inspect one pod's cgroup

```bash
P=/sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod<uid with underscores>.slice
cat $P/cpu.weight $P/cpu.max $P/memory.max $P/pids.max
cat $P/memory.events $P/memory.pressure
systemd-cgls -u kubepods.slice
```

| File | Tells you |
|---|---|
| `memory.events`: `max` | How often the limit was hit |
| `memory.events`: `oom_kill` | Processes killed, by any kind of OOM |
| `memory.events`: `high` | Throttled at `memory.high` |
| `cpu.stat`: `nr_throttled` | Periods in which the quota ran out |
| `pids.events`: `max` | Refused forks |

### Who killed it?

```mermaid
flowchart TD
  A{"Pod phase Failed?"} -- "reason Evicted" --> B{"DisruptionTarget set?"}
  B -- "yes" --> C["Node pressure. Read the message."]
  B -- "no" --> D["Own storage limit, or rejected at admission"]
  A -- "reason Terminated" --> E["Graceful node shutdown"]
  A -- "no, container restarted" --> F{"Exit code 137?"}
  F -- "OOMKilled" --> G{"SystemOOM event on the node?"}
  G -- "yes" --> H["The whole node ran out"]
  G -- "no" --> I["Limit of the container, the pod or kubepods"]
  F -- "Error" --> J["Grace period exceeded, or lost OOM reason. Read the kernel log."]
```

For the last two, the kernel log on the node is the final evidence: `journalctl -k | grep -A1 'oom-kill:'`. The field `oom_memcg` names the cgroup that ran out, and `task_memcg` the one that lost a process.

### Metrics

All of the kubelet's own metrics here are alpha, so their names can change.

| Mechanism | Metric |
|---|---|
| cgroup operations | `kubelet_cgroup_manager_duration_seconds{operation_type}`: `create`, `update`, `destroy` |
| Old runtime without driver discovery | `kubelet_cri_losing_support{version}` |
| Memory QoS | `kubelet_memory_qos_node_memory_min_bytes`, `kubelet_memory_qos_node_memory_low_bytes` |
| Eviction | `kubelet_evictions{eviction_signal}`, `kubelet_eviction_stats_age_seconds{eviction_signal}` |
| OOM | `container_oom_events_total` on `/metrics/cadvisor`, plus the event `SystemOOM` |
| Pressure | `container_pressure_*_seconds_total` on `/metrics/cadvisor` |
| Image collection | `kubelet_image_garbage_collected_total{reason}`: `age` or `space` |
| Logs | `kubelet_container_log_filesystem_used_bytes{uid,namespace,pod,container}` |
| Shutdown | `kubelet_graceful_shutdown_start_time_seconds`, `kubelet_graceful_shutdown_end_time_seconds` |

Dead container collection has no metric of its own. Failures appear as the event `ContainerGCFailed`. `reason="space"` also includes the images that the eviction manager removed.

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| Default hard thresholds | The list has no `imagefs.inodesFree` ("Kubelet Configuration (v1beta1)", "Reserve Compute Resources for System Daemons") | `imagefs.inodesFree: 5%` is a default (`pkg/kubelet/eviction/defaults_linux.go`). "Node-pressure Eviction" lists it. | Expect inode evictions on the image filesystem |
| Which shortages evict | "Evictions are supported for `memory` and `ephemeral-storage` only" ("Reserve Compute Resources ...") | Inodes and process IDs as well (`pkg/kubelet/eviction/helpers.go`) | Set thresholds for them too |
| Ephemeral storage of all pods together | Pods are evicted when their total exceeds allocatable (same page) | Only memory has an allocatable signal. For disks the kubelet looks at the free space of the filesystem (`addAllocatableThresholds`). | Pods can use more disk than allocatable while the disk still has room |
| Memory notification | `kernelMemcgNotification` notifies immediately ("Node-pressure Eviction") | No effect on cgroup v2 (`pkg/kubelet/eviction/threshold_notifier_linux.go`) | Use a larger threshold |
| Script for cgroup v2 | The example script subtracts the working set of `kubepods` from `MemTotal` and calls the result `memory.available` (linked from "Node-pressure Eviction") | The kubelet uses the root cgroup for `memory.available`, and the limit of `kubepods` for the allocatable signal (`makeSignalObservations`) | The script leaves out the daemons and shows too much free memory |
| Interval of the checks | Follows `housekeeping-interval` ("Node-pressure Eviction") | A constant 10 s, and no wait after an eviction (`pkg/kubelet/kubelet.go`, `eviction_manager.go`) | The flag does not make eviction faster |
| Static pods | May be evicted ("Node-pressure Eviction") | Never (`evictPod`, `IsCriticalPod` in `pkg/kubelet/types/pod_update.go`) | Limit their memory |
| Grace period of hard eviction | 0 seconds ("Node-pressure Eviction") | 1 second, at least 2 before SIGKILL (`eviction_manager.go`, `kuberuntime_container.go`) | Do not build on it |
| Full `nodefs` with a separate image disk | Dead pods and containers are collected first ("Node-pressure Eviction") | No such step (`buildSignalToNodeReclaimFuncs`) | Pods are evicted directly |
| Ranking for `imagefs` in the split image layout | By the "storage of images" ("Node-pressure Eviction") | Image size is not measured per pod (`containerUsage` ignores `fsStatsImages`). Priority decides, then the smaller storage request. | Give important pods a priority |
| Minimum reclaim out of reach | The kubelet does not reclaim anything ("Node-pressure Eviction") | It frees what it can, then evicts (`reclaimNodeLevelResources`) | A large minimum means more evictions |
| Lower bound of the Burstable `oom_score_adj` | 2 ("Node-pressure Eviction") | 3 (`pkg/kubelet/qos/policy.go`) | None in practice |
| Monitoring node-wide kills | Watch `container_oom_events_total` ("Pod Quality of Service Classes", for the policy `Hard`) | Node-wide kills are counted for the root cgroup (`third_party/forked/cadvisor/oomparser/oomparser_linux.go`) | Alert on the event `SystemOOM` as well |
| Memory protection by default | The default configuration enables none ("Pod Quality of Service Classes") | True for pods. Enforced `kube-reserved` and `system-reserved` cgroups get `memory.min` (`enforceExistingCgroup`). | Check these cgroups after an upgrade to v1.37 or later |
| Resources that can be reserved | "Currently only cpu and memory" for `systemReserved` ("Kubelet Configuration (v1beta1)") | Also `ephemeral-storage`, `pid` and huge pages (`parseResourceList` in `cmd/kubelet/app/server.go`). "Reserve Compute Resources ..." agrees. | Use them |
| Dead container limits | Per pod, and for the cluster ("Garbage Collection") | Per container name in a pod, and for the node (`kuberuntime_gc.go`) | A pod with three containers keeps up to three dead ones |
| Image collection trigger | Usage above the high threshold ("Garbage Collection") | At or above, with the free share rounded down (`image_gc_manager.go`) | 85 fires as soon as less than 16% is free |
| Unit of the PSI total in the summary API | Microseconds ("Understand Pressure Stall Information (PSI) Metrics") | The comment on the field says nanoseconds (`staging/src/k8s.io/kubelet/pkg/apis/stats/v1alpha1/types.go`), but the kernel's microseconds are passed through | Read it as microseconds |
| Longest wait with priority-based shutdown | At most the maximum of the periods ("Kubelet Configuration (v1beta1)") | The groups run one after another, and the sum is requested from logind (`periodRequested`, `killPods`) | Plan with the sum |
| Both simple shutdown fields | Both must be non-zero ("Node Shutdowns") | `shutdownGracePeriod` alone is enough. Critical pods then get 0 seconds (`migrateConfig`). | Always set both |

## Checklist

- [ ] The runtime reports the `systemd` driver, and the kubelet's log confirms it.
- [ ] `kubeReserved` and `systemReserved` are set on all nodes, and I know the difference between allocatable and the limit of `kubepods`.
- [ ] The effective `evictionHard` contains memory, `nodefs` and `imagefs`, for space and inodes.
- [ ] The memory threshold is larger than what my fastest application allocates in about 13 seconds.
- [ ] Disk signals have a minimum reclaim.
- [ ] Image collection starts well before `DiskPressure`.
- [ ] Every critical pod and every node agent has a memory limit.
- [ ] `podPidsLimit` is set.
- [ ] The sum of the shutdown periods equals the delay that logind reports.
- [ ] Alerts exist for `SystemOOM`, `kubelet_evictions` and memory pressure.
- [ ] Logs leave the node before an eviction can delete them.

## Try it yourself

These need a throwaway cluster whose nodes you can afford to break, and shell access to a node.

1. **Find your pod in the tree.** Goal: connect a manifest with cgroup files. Start a Burstable pod with two containers, predict `cpu.weight`, `cpu.max` and `memory.max` for the pod and both containers, then read the files. Which value differs from your prediction, and which of the two weight formulas explains it?
2. **Race the loop.** Goal: see where eviction ends and the OOM killer begins. Run a pod without a memory limit that allocates slowly, then one that allocates quickly. Observe pod status, node events and `kubelet_evictions`. At which rate does the winner change?
3. **Fill the disk.** Goal: watch node-level reclaim. Pull some large images without using them, then write a large file on the node until `DiskPressure` appears. Observe which images disappear, whether a pod is evicted, and how long the condition stays.
4. **Read a shutdown.** Goal: verify your periods. Configure them, check the delay that logind reports, then reboot a node that runs a pod which ignores SIGTERM. Afterwards compare the two shutdown metrics with your calculation.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Node-pressure Eviction: `/docs/concepts/scheduling-eviction/node-pressure-eviction/`
- Reserve Compute Resources for System Daemons: `/docs/tasks/administer-cluster/reserve-compute-resources/`
- Garbage Collection: `/docs/concepts/architecture/garbage-collection/`
- Node Shutdowns: `/docs/concepts/cluster-administration/node-shutdown/`
- Process ID Limits And Reservations: `/docs/concepts/policy/pid-limiting/`
- Pod Quality of Service Classes: `/docs/concepts/workloads/pods/pod-qos/`
- Container Runtimes, section on cgroup drivers: `/docs/setup/production-environment/container-runtimes/`
- Understand Pressure Stall Information (PSI) Metrics: `/docs/reference/instrumentation/understand-psi-metrics/`
- Logging Architecture, section on log rotation: `/docs/concepts/cluster-administration/logging/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-2000 Graceful Node Shutdown, KEP-2254 cgroup v2, KEP-2570 Memory QoS, KEP-2712 Pod Priority Based Graceful Node Shutdown, KEP-4033 Discover cgroup driver from CRI, KEP-4191 Split Image Filesystem, KEP-4205 Expose PSI Metrics, KEP-4210 ImageMaximumGCAge in Kubelet, KEP-5394 PSI based Node Conditions, KEP-6063 Per-Pod PID Limit

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `cmd/kubelet/app/server.go` (`loadConfigFile`, `getCgroupDriverFromCRI`, `parseResourceList`), `cmd/kubelet/app/options/options.go`
- `pkg/kubelet/cm/`: `container_manager_linux.go`, `node_container_manager_linux.go`, `qos_container_manager_linux.go`, `pod_container_manager_linux.go`, `cgroup_manager_linux.go`, `cgroup_v2_manager_linux.go`, `helpers_linux.go`, `helpers.go`
- `pkg/kubelet/eviction/`: `eviction_manager.go`, `helpers.go`, `types.go`, `api/types.go`, `defaults_linux.go`, `memory_threshold_notifier_others.go`, `threshold_notifier_linux.go`
- `pkg/kubelet/server/stats/summary.go`, `pkg/kubelet/server/stats/summary_sys_containers.go`, `pkg/kubelet/stats/`, `pkg/kubelet/cadvisor/cadvisor_linux.go`
- `pkg/kubelet/qos/policy.go`, `pkg/kubelet/oom/oom_watcher_linux.go`, `third_party/forked/cadvisor/oomparser/oomparser_linux.go`
- `pkg/kubelet/images/image_gc_manager.go`, `pkg/kubelet/container/container_gc.go`, `pkg/kubelet/kuberuntime/kuberuntime_gc.go`, `pkg/kubelet/pod_container_deletor.go`, `pkg/kubelet/logs/container_log_manager.go`
- `pkg/kubelet/nodeshutdown/nodeshutdown_manager.go`, `pkg/kubelet/nodeshutdown/nodeshutdown_manager_linux.go`, `pkg/kubelet/nodeshutdown/systemd/inhibit_linux.go`, `pkg/kubelet/nodeshutdown/storage.go`
- `pkg/kubelet/kuberuntime/kuberuntime_container_linux.go`, `pkg/kubelet/pod_workers.go` (`killPodNow`), `pkg/kubelet/kubelet.go`, `pkg/kubelet/kubelet_pods.go`, `pkg/kubelet/nodestatus/setters.go`, `pkg/kubelet/metrics/metrics.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`
- `pkg/controller/nodelifecycle/node_lifecycle_controller.go` (taints from conditions), `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)
- `vendor/github.com/opencontainers/cgroups/` at v0.1.0 (`fs2/memory.go`, `systemd/v2.go`)

Other projects:

- The GitHub repository `containerd/containerd` at tag v2.4.4, `internal/cri/server/events.go` and `internal/cri/server/helpers.go`
- The GitHub repository `opencontainers/runc` at tag v1.6.1, `vendor/github.com/opencontainers/cgroups/utils.go`
- Linux kernel v7.4: `mm/memcontrol.c`, `mm/oom_kill.c`, `Documentation/admin-guide/cgroup-v2.rst`
- systemd v258: `man/logind.conf.xml` (`InhibitDelayMaxSec`)

## Self-check questions

1. Your kubelet configuration says `cgroupDriver: cgroupfs`, and containerd is configured for `systemd`. Which driver does a v1.38 kubelet use, and why?
2. Why is the limit of `kubepods` higher than the node's `status.allocatable`?
3. A node reports `MemoryPressure`, but `MemTotal` minus the node's working set is 1.5 GiB and the threshold is 500Mi. Name a reason.
4. Three pods have the same priority and are all above their memory request: +200Mi, +900Mi and +500Mi. A fourth has a higher priority and is +4Gi above. In which order are they evicted?
5. A disk drops to 9% free. Image removal brings it to 13%. The hard threshold is 10%. A pod is evicted anyway. Give two possible configurations that explain it.
6. A container has exit code 137 and the reason `Error`. Why can you not exclude an OOM kill?
7. You pre-pull an image on all nodes and set `imageMaximumGCAge: 168h`. A week later new nodes keep the image and old ones lose it. Why?
8. `shutdownGracePeriodByPodPriority` has periods of 60, 30 and 15 seconds. How long can the kubelet delay the shutdown, and what else must be true for that?

> [!success]- Answers
> 1. `systemd`. The kubelet asks the runtime through `RuntimeConfig` at start and overwrites its own setting. The configured value counts only if the runtime does not support the call.
> 2. The kernel's limit leaves out the hard eviction threshold (and huge pages). The gap gives the kubelet room to evict before the kernel kills.
> 3. The allocatable signal: the pods together are within 500Mi of the limit of `kubepods`. Or the shortage is over and the condition is kept for 5 minutes. Or the node has huge pages, which the kubelet subtracts as well.
> 4. +900Mi, +500Mi, +200Mi, and then the pod with the higher priority. All exceed their request, so priority decides next, and the amount only within equal priority.
> 5. A minimum reclaim of more than 3% for that signal. Or a soft threshold above 13%, which counts in the check after the cleanup even while its grace period runs. A default `imagefs.available: 15%` on the same disk has the same effect.
> 6. The runtime needs the cgroup's `memory.events` to set `OOMKilled`. With the systemd driver the cgroup can be gone before it is read. The kernel log decides.
> 7. The image was never used, so it counts as infinitely old. The kubelet only waits until it has itself been running for 168 hours. On a new node that time is not over yet.
> 8. 105 seconds, the sum. logind must allow it: `InhibitDelayMaxSec` has to be at least 105 seconds, which the kubelet tries to arrange with its own configuration file.

**Next:** [[04 - Container Runtimes - CRI, containerd and runc]]
