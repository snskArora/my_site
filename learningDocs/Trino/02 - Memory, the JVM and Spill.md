#trino #performance #hardware

# Memory, the JVM and Spill

> [!abstract] What you will learn
> - How a container's memory is divided between the Java heap, Trino's memory pool, headroom and memory outside the heap.
> - What user, revocable and total memory mean in Trino 484, and which limit counts which kind.
> - What happens when a worker's pool fills up, and how the low-memory killer chooses what to stop.
> - Enough about garbage collection to read the JVM settings and choose a safe heap size.
> - Which JVM flags the documentation, the Docker image, Helm chart 1.45.0 and the launcher set.
> - How to tell a query memory failure from a JVM failure or a container kill.
> - How spill works, which operations support it, where its limits are, and why Trino calls it legacy.

This file uses the terms from [[01 - How Trino Works]]. It covers Trino 484. Unless a section says otherwise, it describes the default mode, where `retry-policy` is `NONE`. Choosing machines is covered in [[03 - Hardware and Sizing on AWS]], and the full pod setup in [[04 - Deploying Trino on EKS]].

## Summary

- A Trino server is one JVM (Java Virtual Machine) process. Its **heap** holds Java objects. The process also uses memory **outside the heap**, so the container must be larger than the heap.
- Each server has one **memory pool** for tracked query memory: `pool = maximum heap - headroom`. Headroom defaults to 30% of the heap, which leaves 70% for the pool. This is an accounting limit. It doesn't divide the heap physically.
- **User memory** counts towards the per-node and cluster-wide user limits. **Revocable memory** can be given back by spilling. **Total memory** is user plus revocable. There is no separate system memory limit in 484.
- The default `query.max-memory` is `20GB` **for the whole cluster**, however large the workers are. Chart 1.45.0 lowers it to `4GB`, with `1GB` per node.
- A full pool makes queries wait. If a node is still full without counting its revocable memory, the coordinator can kill a query to free memory.
- `jvm.config` is not the full command line. The launcher, the program that starts Java, adds more flags on Java 25, including the required Vector API module.
- A query memory error, a Java `OutOfMemoryError` and a container `OOMKilled` are different failures. Find out which one happened before changing a setting.
- **Spill** writes some intermediate data to local disk. It is off by default, slower and covers only some operations. Trino calls it legacy and suggests considering fault-tolerant execution with `TASK` retries instead.

## The memory layers

```mermaid
flowchart TD
  node["Kubernetes node memory"] --> pod["Trino container memory limit"]
  node --> other["Operating system, Kubernetes and other pods"]
  pod --> heap["Maximum JVM heap"]
  pod --> off["Memory outside the heap"]
  heap --> pool["Trino memory pool: tracked query memory"]
  heap --> room["Headroom: space for untracked allocations"]
  pool --> user["User memory"]
  pool --> rev["Revocable memory"]
```

| Layer | What it holds | What limits it | What happens when it runs out |
|---|---|---|---|
| **Trino memory pool** | Memory that Trino tracks for queries, such as hash tables, sorts and exchange buffers | Maximum heap minus headroom | Work waits. The coordinator may kill a query or task. |
| **Heap** | All Java objects, tracked or not | `-Xmx` or `-XX:MaxRAMPercentage` | Frequent or long garbage collection, then possibly `OutOfMemoryError` |
| **Container** | The heap plus everything outside it that counts towards the container | The Kubernetes memory limit | The Linux kernel can kill a process (`OOMKilled`). |
| **Kubernetes node** | All pods, Kubernetes and the operating system | The machine's memory | Pods can be evicted, or the kernel can kill processes. |

OOM means **out of memory**. Always say which layer ran out.

**The heap size is a maximum, not the container size.** Trino's tracking is also not a measurement of all live Java objects. The heap can be under pressure while the pool still has room. The headroom exists for the allocations that Trino doesn't track, but it can't guarantee that they will fit.

### Memory outside the heap

This is also called **off-heap** or **native** memory.

| Use | What it is |
|---|---|
| **Direct buffers** | Memory outside the heap that Java code uses for input and output. Unless `-XX:MaxDirectMemorySize` is set, JDK 25 allows these buffers to grow to about the **maximum heap size**. That is a cap, not a reservation or a prediction. |
| **Thread stacks** | Working memory for each thread. |
| **Code cache** | Machine code that the JVM compiles while it runs. |
| **Metaspace** | Information about loaded Java classes. |
| **GC data** | Information the garbage collector needs to manage the heap. |
| **Native libraries** | Memory used by non-Java code, such as compression libraries. |

Files in a memory-backed `emptyDir` (a temporary Kubernetes volume stored in memory) also count as container memory, although they are not JVM memory. Do not spill to one: you would be moving data from memory back into memory.

> [!warning] A heap that fits can still get the container killed
> With an 80% heap, 20% of the container is left for everything else. The default direct-buffer cap is close to the whole heap. Trino's pool and headroom don't limit memory outside the heap. Measure the container's memory use as well as its heap use.

### Units

| Where | Example | Meaning |
|---|---|---|
| JVM | `-Xmx100G` | 100 × 1,024³ bytes, or 100 GiB |
| Trino sizes | `100GB` | Also 100 GiB, because Trino's size type uses powers of 1,024 |
| Kubernetes | `100Gi` | 100 GiB |
| Kubernetes | `100G` | 100 × 1,000³ bytes, or about 93.1 GiB |

Use `Gi` in Kubernetes. A pod limit of `100G` can't hold a full `-Xmx100G` heap.

## How Trino tracks memory

| Kind | Meaning | Which query limits count it |
|---|---|---|
| **User** | Memory that Trino tracks for the query and that isn't revocable. Examples are join tables, sorts and some buffers. | `query.max-memory-per-node`, `query.max-memory` and `query.max-total-memory` |
| **Revocable** | Memory that a spill-capable operator can release by writing its data to disk. | `query.max-total-memory` only |
| **Total** | User plus revocable memory. | `query.max-total-memory` |

Both kinds use the same pool. "User" does not mean the person who ran the query. An operator's revocable memory can become user memory later, for example when it reads spilled data back.

> [!info] Older advice about system memory
> Older guides may describe a separate **system memory** category or a reserved pool. The 484 task code tracks user and revocable memory, and each server has one pool. `resources.reserved-system-memory` is a removed setting. Don't copy sizing formulas that use it. An example in the JMX connector documentation still shows the older pools: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### Query and node limits

| Property | Default in 484 | When to change it | Risk |
|---|---|---|---|
| `query.max-memory-per-node` | 30% of that server's maximum heap | **Rule of thumb:** raise it when important queries fail on this limit, the data is spread evenly and the pool has room. Test with your normal number of concurrent queries, since they share the pool. | Fewer large queries fit at once. If one task has much more data than the others (skew), a higher limit may only hide it. |
| `query.max-memory` | `20GB` across the cluster | **Rule of thumb:** set it deliberately on clusters with large workers. Otherwise it can stop a query long before the cluster is full. Test representative queries together. | A few queries can fill the cluster. |
| `query.max-total-memory` | 2 × `query.max-memory`. It must be greater than `query.max-memory`. | **Rule of thumb:** review it when you enable spill, because it also counts revocable memory. Compare peak total memory with the limit. | Too low stops queries before they can use enough revocable memory. Too high lets one query take more of the pool. |
| `memory.heap-headroom-per-node` | 30% of that server's maximum heap | **Rule of thumb:** raise it if heap pressure or Java heap errors occur while the pool has space. Lower it only after load tests show that heap use stays healthy after GC. Change it in small steps, because untracked memory depends on the workload. | Too low leaves too little room for untracked objects. Too high makes the pool smaller. |

The first and last settings can also be percentages, such as `35%`. A percentage is calculated from the maximum heap of the server that reads it. The two cluster-wide limits must be sizes.

**How the limits are enforced:**

- **Per node:** a worker adds up the user memory of all of a query's tasks on that worker. It fails the query as soon as a new reservation would go over the limit. The error is `EXCEEDED_LOCAL_MEMORY_LIMIT`.
- **Cluster-wide:** the coordinator checks running queries in a loop, with a one-second wait between checks. Both cluster-wide limits use `EXCEEDED_GLOBAL_MEMORY_LIMIT`. The message says `user` or `total`. Because the check is periodic, a query can briefly go over the limit.
- **Session values can lower these limits but not raise them.** Trino uses the smaller of the session value and the server's limit. The session properties are `query_max_memory_per_node`, `query_max_memory` and `query_max_total_memory`.
- **The limits are not reservations.** Three queries with a 30 GiB per-node limit don't reserve 90 GiB. They can still try to use more than the pool holds.

The session property `resource_overcommit` is `false` by default. When it's `true`, it removes both cluster-wide limits and raises the per-node user limit to the whole pool. The coordinator fails these queries if the cluster runs out of memory. **Rule of thumb:** keep it off, because one query can crowd out the others. Only test it on an isolated cluster. Session controls are covered in [[07 - Workload Management and Multiple Clusters]].

**Requirement:** on each server, the sum must be **less than** the heap:

```text
query.max-memory-per-node + memory.heap-headroom-per-node < maximum heap
```

Keep the sum below the heap. If the two settings use the whole heap, one query's user limit can be as large as the whole pool. The code's startup check is less strict: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### `TASK` retries use different limits

With `retry-policy=TASK`, Trino doesn't apply the three query limits above. The pool still limits memory use, and a separate killer can stop individual tasks. The scheduler also uses task memory estimates to place work. See [[05 - Scaling, Upgrades and Fault Tolerance]]. `QUERY` retries still use the normal query limits.

## When a worker's pool fills up

1. An operator asks for memory. For user memory, the worker first checks the per-node limit.
2. Trino normally **records the reservation even if it takes the pool below zero free bytes**, and asks the caller to wait before it reserves more. Some callers use a different request, which is refused if there isn't enough space.
3. If spill is enabled, the worker can ask operators with revocable memory to spill.
4. Waiting work can continue when memory is freed.
5. The coordinator gets pool information from the servers. It treats a node as blocked when `free bytes + revocable bytes <= 0`. In other words, **user memory alone fills the pool**.
6. If any node is blocked, the coordinator can call the low-memory killer.

This is why a query can be blocked on memory without failing. It's also why one full worker can get a query killed while the cluster as a whole has plenty of free memory. Check each worker as well as the cluster total.

### The low-memory killer

Each time, Trino tries the **task** killer first. If that finds nothing to kill, it tries the **query** killer. It doesn't choose another target until the memory records show the last one is gone, or until the last killed query is marked as a possible leak. It also skips this step if another memory rule killed a query during the same check. The old delay setting, `query.low-memory-killer.delay`, has been removed.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `query.low-memory-killer.policy` | `total-reservation-on-blocked-nodes` | **Rule of thumb:** keep the default, because it targets queries using memory on full nodes. Compare killed queries and recovery time before choosing another policy. | `total-reservation` can kill a query that isn't using memory on the full node. `none` can leave queries waiting. |
| `task.low-memory-killer.policy` | `total-reservation-on-blocked-nodes` | **Rule of thumb:** with `TASK` retries, test `least-waste` if long-running tasks are often killed and repeated. Compare repeated work and total run time. | A different choice can free less memory. `none` disables this killer. |

| Policy | How it chooses |
|---|---|
| `total-reservation` (queries) | It kills the query with the most user plus revocable memory in the cluster. |
| `total-reservation-on-blocked-nodes` (queries) | It kills the query using the most memory on nodes that are out of memory. It skips queries that use `TASK` retries. The code compares **user** memory only: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |
| `total-reservation-on-blocked-nodes` (tasks) | On each blocked node, it picks the task with the most user memory. It only considers queries that use `TASK` retries. It tries speculative tasks (started early, before all their input is ready) first. |
| `least-waste` (tasks) | It works in a similar way, but ranks tasks by user memory divided by their scheduled plus blocked time. It counts at least 30 seconds, so very short tasks are mainly compared by memory. |

Both query policies use `CLUSTER_OUT_OF_MEMORY`. The coordinator also logs `Query Kill Decision` at the `INFO` level, along with pool details for each node. **There are two `FreeBytes` values.** The pool's JMX metric is the pool size **minus** user and revocable memory. The value in this log adds revocable memory back, so it can be higher. Trino may be able to free some of that memory.

Preventing overload is better than relying on the killer. [[07 - Workload Management and Multiple Clusters]] explains concurrency limits, and [[06 - Query Optimization]] explains how to reduce memory use and skew.

## The JVM from zero

The **JVM** runs Trino's compiled Java code. It handles much of the memory management for that code. Trino 484 needs a 64-bit Java 25. The minimum version is 25.0.1, and Trino recommends the latest patch version. Newer versions such as Java 26 may work, but they aren't tested or supported. The startup check in the code is less strict: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). The 484 build uses Eclipse Temurin (a Java distribution) `25.0.4+7` for its Docker image.

### What garbage collection does

Java code creates objects on the heap. **Garbage collection (GC)** frees the memory of objects that the program can no longer reach. Some GC work runs alongside Trino (**concurrent** work). Other work has to stop Trino's Java threads for a short time. That stop is a **pause**.

GC can't free an object that is still in use. If a large join needs its table, running GC more often won't remove it. GC that takes a lot of CPU but frees little memory usually means one of these:

- too much live data for the heap
- new objects are created faster than GC can keep up
- objects that are too large or hard to move

### G1 in five ideas

**G1 (Garbage-First)** is the JVM's default collector. Trino recommends it. With another collector, Trino prints a warning but still starts.

1. **Regions:** G1 divides the heap into blocks of equal size.
2. **Young collections:** most new objects go into **young** regions. G1 pauses the application and moves the objects that are still needed. Objects that stay in use can move to **old** regions.
3. **Concurrent marking and mixed collections:** G1 finds live objects while the application runs. Later pauses can clean up some old regions along with the young ones.
4. **Full GC:** if normal collections can't free enough space, G1 can pause the application and compact the whole heap. This can be very slow. **Rule of thumb:** investigate any repeated Full GCs in production. Check their times against query delays and heap use.
5. **Humongous objects:** an object at least half the size of a region is called **humongous**. It gets its own group of regions, and any unused space at the end is wasted until the object is freed. With 32 MiB regions, this starts at 16 MiB. With 16 MiB regions, it would start at 8 MiB.

The default target for G1 pauses is 200 milliseconds (ms). This is a goal, not a guarantee. **Rule of thumb:** don't start by changing `MaxGCPauseMillis`. A lower target can mean more GC work, and it can't fix too much live data. If you do test it, compare query throughput, GC CPU use and pause times.

### Choosing the heap size

| Setting | What it does |
|---|---|
| `-Xmx` | Sets the **maximum** heap size. |
| `-Xms` | Sets the **initial and minimum** heap size. |
| `-XX:MaxRAMPercentage` | Sets the maximum heap as a percentage of the memory the JVM sees. In a container, the JVM can use the container's limit. **If there's no limit, this can be a percentage of the node's memory.** |
| `-XX:InitialRAMPercentage` | Sets the initial heap in the same way. It isn't the same as the minimum size. |

**`-Xmx` takes priority over `MaxRAMPercentage`.** The example in Trino's documentation has both `-Xmx16G` and `MaxRAMPercentage=80`, so its maximum heap is 16 GiB, not 80% of memory. Copying that example to a larger machine without changing `-Xmx` leaves most of the memory unused by the heap. Its `InitialRAMPercentage=80` still affects the initial heap, up to that maximum.

**Documented:** Trino recommends a maximum heap of 70-85% of available memory, with a lower percentage possible on larger nodes. It also recommends large memory allocations, above 32 GB, in production. Don't give all the memory to the JVM. Trino doesn't support using swap (disk space used as extra memory).

**Rule of thumb:** start at 75-80% of the **container limit**, and keep the container's memory request and limit equal. This leaves 20-25% for memory outside the heap, whose size depends on your connectors, network traffic and thread count. To test it, run your busiest realistic workload and record peak container memory, heap use after GC, direct buffers and restarts. Lower the percentage if the container gets close to its limit. Don't raise it just because an idle pod has free memory.

A percentage isn't always enough. Small containers have less room for fixed costs such as the code cache. Other processes in the same container also need memory. Sidecars (extra containers in the pod) need their own memory as part of the pod's total.

**Compressed references** let the JVM store object references in 32 bits instead of 64. By default, they work up to a heap of about 32 GiB. Above that, object references take more space. **Rule of thumb:** don't assume a heap slightly above 32 GiB holds more data than one slightly below it. Compare live heap after GC and query throughput at both sizes. This is different from **compact object headers**, which the launcher also enables and which shrink each object's header.

### Matching the initial and maximum heap

A smaller initial heap lets the JVM request heap memory as it needs it. If the initial and maximum sizes match, the heap doesn't need to grow to reach its maximum. That doesn't always mean all its memory is in RAM at startup. `-XX:+AlwaysPreTouch` makes the JVM touch each heap page as it's committed (made available for use). It is off by default and not set by any of the four sources below.

**Rule of thumb:** on dedicated workers, set `-Xms` equal to `-Xmx` to avoid changes in heap size. Use `AlwaysPreTouch` only if you want to find missing memory at startup and can accept a slower start. Compare startup time and container memory use with and without it. Neither setting makes a heap safe if it's too large for its container.

## Which JVM flags are actually set

**`jvm.config` is only part of the command line.** The official image starts Java through Airlift's launcher. Its order is:

1. flags from `jvm.config`
2. flags that the launcher adds for the Java version it detects
3. flags passed to the launcher with `-J`

When the same simple JVM flag appears more than once, the later value normally wins. A flag in `jvm.config` can therefore be overridden by one that the launcher adds.

Trino 484 gets launcher version **321** from Airbase 418 (its parent build configuration). The Airlift library version, 451, is separate. The launcher's source at tag 321 lists its flags, and the same flag names appear in its published amd64 and arm64 programs.

### Comparison

"-" means that the source doesn't set the flag. The launcher column shows Java 25 and applies to **all three setups when they start through the launcher**. If a custom image runs `java` directly, it doesn't get those flags.

| Flag or option | 484 docs example | 484 Docker image | Chart 1.45.0 | Added by launcher 321 |
|---|---|---|---|---|
| `-server` | Yes | Yes | Yes | - |
| `-agentpath:/usr/lib/trino/bin/libjvmkill.so` | - | Yes | Yes | - |
| Maximum heap | `-Xmx16G` **and** 80% (`-Xmx` wins) | `MaxRAMPercentage=80` | `-Xmx8G` by default. An optional percentage only works if `maxHeapSize` is empty. | - |
| Initial heap | `InitialRAMPercentage=80` | `InitialRAMPercentage=80` | Not set by default. `minHeapSize` adds `-Xms`, and `initialHeapPercent` adds a percentage. | - |
| `-XX:+UseG1GC` | - (the JVM normally chooses G1) | - (the JVM normally chooses G1) | Yes, through `gcMethod.type` | - |
| `-XX:G1HeapRegionSize` | `32M` | `32M` | `32M` by default | - |
| `-XX:+ExplicitGCInvokesConcurrent` | Yes | Yes | Yes | - |
| `-XX:+ExitOnOutOfMemoryError` | Yes | Yes | Yes | - |
| `-XX:+HeapDumpOnOutOfMemoryError` | Yes | Yes | Yes | - |
| `-XX:-OmitStackTraceInFastThrow` | Yes | Yes | Yes | - |
| `-XX:ReservedCodeCacheSize` | **`512M`** | **`256M`** | **`512M`** | - |
| `-XX:PerMethodRecompilationCutoff` | `10000` | `10000` | `10000` | - |
| `-XX:PerBytecodeRecompilationCutoff` | `10000` | `10000` | `10000` | - |
| `-Djdk.attach.allowAttachSelf=true` | Yes | Yes | Yes | - |
| `-Djdk.nio.maxCachedBufferSize` | `2000000` | `2000000` | `2000000` | - |
| `--add-modules=jdk.incubator.vector` | Yes | - | - | **Yes** |
| `-XX:+EnableDynamicAgentLoading` | - | - | Yes | Yes |
| `-XX:+UnlockDiagnosticVMOptions` and `-XX:G1NumCollectionsKeepPinned=10000000` | - | - | **Only under the image conditions below** | - |
| `--sun-misc-unsafe-memory-access=allow` | - | - | - | Yes |
| `--enable-native-access=ALL-UNNAMED` | - | - | - | Yes |
| `-XX:+UseCompactObjectHeaders` | - | - | - | Yes |
| `-XX:-RewriteBytecodes` | - | - | - | **Arm only** |

Chart 1.45.0 uses the same JVM template for the coordinator and workers, but each has its own values. JMX (Java Management Extensions, Java's monitoring interface) can add another option if it's enabled. The chart **replaces the image's `jvm.config`** by mounting its own configuration directory. It doesn't combine the two files. With the default chart, the image's 80% heap setting and 256M code cache aren't used.

### What each flag is for

| Flag | Meaning | Advice and risk |
|---|---|---|
| `-server` | Asks for the server version of the JVM. | Keep it as supplied. Don't use it as a tuning option. |
| `libjvmkill.so` | Kills the JVM when **it can't create a thread**. It doesn't handle normal heap exhaustion. The documentation's example doesn't include it. | **Rule of thumb:** keep it when the image provides it, because a server that can't create threads may no longer work properly. Check startup for agent errors. A wrong path can stop Java from starting. |
| `UseG1GC` | Selects G1. | **Rule of thumb:** keep G1, because Trino recommends it. Test another collector only against your full workload. Don't leave two collectors enabled. |
| `G1HeapRegionSize=32M` | Sets the G1 region size. It also sets the 16 MiB humongous-object threshold. | **Rule of thumb:** keep the supplied value. Only test another one when GC logs show that humongous objects are a problem. Larger regions mean fewer objects are humongous, but they also make each region less precise to manage. |
| `ExplicitGCInvokesConcurrent` | Lets a `System.gc()` request use a concurrent collection instead of always causing a Full GC. | Keep it. It doesn't prevent all Full GCs or remove all pauses. |
| `ExitOnOutOfMemoryError` | Makes Java exit when **the JVM itself** reports an `OutOfMemoryError`. | Keep it, because Trino's documentation says the JVM may no longer be in a consistent state. Kubernetes can restart the container, but its running work is lost. |
| `HeapDumpOnOutOfMemoryError` | Writes the heap to a file when the JVM reports this kind of error because the heap is full. | Plan for a large file. It can contain query data and secrets, so protect it. |
| `-OmitStackTraceInFastThrow` | The minus sign turns the optimization off. This keeps stack traces (the list of calls that led to an error) for common exceptions in compiled code. | Keep it for troubleshooting. |
| `ReservedCodeCacheSize` | Sets the maximum space for code compiled by the JVM. This memory is outside the heap. | **Rule of thumb:** keep your deployment's value unless logs or monitoring show the code cache is full. Test the new value with many different queries. A higher value can use more memory outside the heap. |
| `PerMethodRecompilationCutoff` and `PerBytecodeRecompilationCutoff` | Raise the limits on recompiling the same code. JDK 25's defaults are 400 and 200. | Keep the supplied values. They don't change memory limits. |
| `jdk.attach.allowAttachSelf` | Allows a JVM to attach to itself, which some diagnostic libraries need. | Keep it as supplied. It isn't a performance setting. |
| `jdk.nio.maxCachedBufferSize` | Sets the largest temporary direct buffer that Java keeps for reuse. Here it is 2,000,000 bytes. | Keep it. It does **not** limit all direct memory. That limit is `MaxDirectMemorySize`. |
| `jdk.incubator.vector` | Adds Java's Vector API, which lets suitable code process several values at once. **Trino 484 checks for this module and won't start without it.** | If you run `java` directly, you must add it yourself. |
| `EnableDynamicAgentLoading` | Allows agents to be loaded while Java is running. The launcher says the object-size library JOL needs it. | The chart and launcher both set it, which does no harm. |
| `G1NumCollectionsKeepPinned` | Changes how many collections can find a region **pinned** (it can't be moved for now) before G1 stops trying to reclaim it. The JDK default is 8. | Don't copy it without a reason. It's a diagnostic option, so it needs the unlock flag first. The chart links it to `JDK-8329528`, but that page couldn't be read, so this file makes no claim about which versions need it. |
| `--sun-misc-unsafe-memory-access=allow` | Allows older low-level memory methods that some libraries still use. | The Trino 476 release notes require it for the **BigQuery and Snowflake connectors**. The launcher adds it for every Java 25 server. If you bypass the launcher, add it yourself for those connectors, and test any other plugins you use. **The launcher doesn't add everything:** Snowflake, and BigQuery with Arrow on (the default), also need `--add-opens=java.base/java.nio=ALL-UNNAMED` on every server. Neither the Docker image nor the chart adds it by default. A missing flag can stop Trino from starting. See [[10 - Relational and Warehouse Connectors]]. |
| `--enable-native-access=ALL-UNNAMED` | Allows code outside named Java modules to use native access. | The launcher adds it. If you bypass the launcher, compare your full command with the launcher's. |
| `UseCompactObjectHeaders` | Uses 64-bit object headers instead of the larger standard headers. It's off by default in JDK 25, but the launcher turns it on. | **Rule of thumb:** leave it on, because it's part of the standard launcher setup. Adding the disabled form to `jvm.config` won't work, since the launcher adds the enabled form later. If you need to compare them, use a controlled `-J` override. |
| `-RewriteBytecodes` | Turns off one JVM interpreter optimization on Arm. The launcher links it to a JDK bug. | Don't turn it back on as an optimization. |

### Differences that matter in Kubernetes

1. **Using the plain image and using the chart give different heaps.** The image uses 80% of the memory it sees. The chart uses 8 GiB, whatever the pod size.
2. **`maxHeapPercent` doesn't work on its own.** The chart sets `maxHeapSize` to `8G` by default, and that wins. Set `maxHeapSize: ""` when you use a percentage.
3. **Percentages need a memory limit.** The chart's coordinator and worker `resources` are empty by default. Without any limit, a percentage can use the Kubernetes node's memory and make the heap too large.
4. **Using an image from another registry can remove a flag.** The chart only adds its pinned-region setting when all of these are true: the repository is exactly `trinodb/trino`, no registry or digest is set, the single-reference option is off, and the number at the start of the tag is above 447. For example, a copy in Amazon ECR (Elastic Container Registry, a container image store) usually doesn't meet these conditions. **The same Trino version can therefore start with different JVM flags.** Compare the final configuration before and after changing the image source. Don't add the flag only because it's missing: decide whether you need it for your exact JDK build, then test.
5. **The launcher's flags aren't in the ConfigMap.** A ConfigMap is a Kubernetes object that holds configuration. Looking at `jvm.config` inside the pod also leaves them out. Look at the Java process instead, as shown in [Debugging](#debugging).
6. **One chart comment needs care.** It suggests `-XX:MaxHeapFreeRatio=100` or `-XX:-UseAdaptiveSizePolicy` to stop the heap changing size. Don't treat them as equal ways to fix the size of a G1 heap. Use matching `-Xms` and `-Xmx` values if that's what you want.

Java's command page gives 32 MB as the largest G1 region size. The JDK 25 source and G1 guide allow up to 512 MB when you set it yourself. The automatic choice stops at 32 MB. Trino's 32M is valid under either.

## Three kinds of out-of-memory failure

| Kind | What ran out | How you can tell | What stops |
|---|---|---|---|
| **Query** | A Trino limit, or the memory pool | `EXCEEDED_LOCAL_MEMORY_LIMIT`, `EXCEEDED_GLOBAL_MEMORY_LIMIT` or `CLUSTER_OUT_OF_MEMORY` | Usually one query. With `TASK` retries, it may be only some tasks. The server normally keeps running. |
| **JVM** | The heap or another JVM resource | `java.lang.OutOfMemoryError` in the server output | This depends on the error. With the supplied flags, the process exits if **the JVM itself** reports it. |
| **Container** | The container's memory limit | Kubernetes shows `OOMKilled`, often with exit code 137 | The killed process. If that's Trino, its work is lost and the container may restart. |

In the default mode, losing a worker fails queries that still need its tasks. Losing the coordinator affects the whole cluster.

### Java OOM details

When the JVM reports an OOM error with the supplied flags, the order is:

1. It tries to write a heap dump. Oracle's documentation says this option applies when the **Java heap** is full.
2. It prints `Terminating due to java.lang.OutOfMemoryError`.
3. It exits with code **3**, without running cleanup hooks.

**Not every `OutOfMemoryError` triggers those flags.** Java library code, rather than the JVM, throws the error for running out of direct buffers. Its message starts with `Cannot reserve` and mentions `direct buffer memory`. Don't rely on either flag to handle that error. Failing to create a thread is different again: the image's agent prints `ResourceExhausted` and tries to kill the process. Use that message to identify it, not just the exit code.

By default, a heap dump goes to the process's working directory. The launcher switches to Trino's data directory, which is `/data/trino` in the image and chart by default. If no volume is mounted there, the dump goes into the container's writable layer:

- it counts towards the pod's temporary (ephemeral) storage
- a large dump can use too much of it and lead to eviction
- the file can be lost when the container is replaced

**Rule of thumb:** either use a protected volume large enough for a dump, set with `-XX:HeapDumpPath`, or deliberately turn heap dumps off. A dump can be close to the size of the live heap. Check the space you need and who can read the files before a failure happens. Don't send dumps to outsiders, as they can contain data and passwords.

### Container OOM details

Linux can kill a container's process when it goes over its memory limit. Kubernetes says this happens **when the kernel detects memory pressure**, so it may not be immediate. Java doesn't get a chance to write a heap dump. **A missing heap dump doesn't mean the heap was fine.** Compare container memory, heap use and off-heap use before the kill.

Exit code 137 means the process ended with signal 9 (`SIGKILL`), but the kernel's memory killer isn't the only thing that can send it. Look for Kubernetes' `OOMKilled` reason too. If the whole pod is evicted, check the pod's events and the node's memory and disk status.

## Spill to disk

**Spill** writes some of an operator's intermediate data to local files, then reads it back later. It can help a query fit in memory, but the query runs more slowly. It isn't a general replacement for memory.

> [!warning] Spill is legacy
> **Documented:** Trino calls spill to disk legacy functionality. It suggests considering fault-tolerant execution with `TASK` retries and an exchange manager instead. That moves exchange data through external storage and can retry tasks. It is **not the same as spilling**, and it doesn't make every large operation fit. [[05 - Scaling, Upgrades and Fault Tolerance]] covers the requirements and trade-offs.

### How memory becomes a spill file

1. A supported operator records some of its memory as revocable.
2. The worker checks for spill when memory is reserved, and also about once a second.
3. It starts when **there is some revocable memory and the pool is at least 90% full**. Both user and revocable memory count towards that 90%.
4. It asks operators to release enough to bring the pool down to about **50%** full. It starts with the oldest running tasks. There may not be enough revocable memory to reach that target.
5. Operators compact their data or write it to local spill files. Compacting can sometimes free enough memory without writing a file.
6. Later, operators read the data back and finish their work. This can use user memory again.

**Spill responds to a full worker pool, not to the query's user limit.** Revocable memory doesn't count towards that limit, which gives a query more room. Memory that can't be revoked, and memory needed to read data back, can still exceed it.

The resource management reference says `query.max-total-memory` includes revocable memory, so it still applies to a query that can spill. By default, it's twice `query.max-memory`. The spill page says a query may use all the memory in an idle cluster. Don't expect that unless the limits allow it. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### What can spill

| Operation | Can it spill? | Limits |
|---|---|---|
| **Inner and outer joins** | Yes | The build side is partitioned when `task.concurrency` is greater than 1, and some of those partitions can spill. Other join types don't use less memory with spill. See the warning below for the code's limits. |
| **`GROUP BY` aggregation** | Yes | **Code details** (see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484)): partial aggregations use the in-memory path. A final or single-step aggregation also does if **any** of its functions is planned with `DISTINCT` or `ORDER BY` inside the function. The optimizer can rewrite some `DISTINCT` aggregates, so check the plan. |
| **Aggregation without `GROUP BY`** | The documentation lists aggregations as supported, without treating this one separately | **In the code, no.** It uses a separate global-aggregation path that doesn't use the spill setting. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |
| **`ORDER BY` sort** | Yes, if it uses the full sort operator | This doesn't mean every top-N operation can spill. |
| **Window functions** | Sometimes | Spill doesn't work in every case, especially with one very large window. |
| **Other memory use** | Don't assume so | Exchange buffers, for example, don't become revocable just because spill is on. |

> [!warning] The code can't spill every documented operation
> The 484 code turns spill off for **right and full outer joins**, so they can still run out of memory. For the other joins, the plan must also mark the join as spillable. The code also can't spill some aggregations. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Join types are explained in [[06 - Query Optimization]]. In the plan, a swapped join may have a different type from the one you wrote. For example, swapping the sides changes a left join into a right join. Check the plan instead of relying only on the SQL.

A spilling join handles its build partitions one at a time after spilling. With no skew, the largest partition is about `build size / task.concurrency`. One very common key can make a partition too large to fit. More disk doesn't fix that.

### Spill settings

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `spill-enabled` | `false` | **Rule of thumb:** use it only for tested, slower workloads that can't yet move to another approach. Compare memory, disk traffic, run time and failures. | Queries can become much slower, and not all of them will fit. |
| `spiller-spill-path` | None. You must set it when spill is enabled. | **Documented:** use separate local drives, not the system or JVM log drive. Separate several paths with commas. | Full or slow disks can fail queries. A path that can't be created or accessed stops the server from starting. |
| `spiller-max-used-space-threshold` | `0.9` | **Rule of thumb:** lower it when you need to leave more space for other disk users. Test with the most spill you expect. | Too low reduces usable spill space. Too high leaves little free disk space. |
| `spiller-threads` | The larger of 4 and 2 × the number of paths | **Documented:** raise it if the disks can do more work with the default. Check disk use first. | More disk contention and CPU use. |
| `max-spill-per-node` | `100GB` for all queries | Set it to fit the space set aside for spill. | If it's larger than the disk, disk checks or write errors can happen first. If it's too small, queries fail. |
| `query-max-spill-per-node` | `100GB` per query | **Rule of thumb:** set it below the node limit, because otherwise one query can use the whole allowance. Test large queries together. | Too low fails large queries. |
| `aggregation-operator-unspill-memory-limit` | `4MB` per operator | **Rule of thumb:** keep it unless measurements show that reading spilled aggregation data back is the problem. Test several at once, because it applies to each operator. | Higher values can add up across many operators. |
| `spill-compression-codec` | `NONE` | Test `LZ4` or `ZSTD` (two compression methods) when disk traffic is the limit and there's CPU to spare. **Documented:** compression trades CPU for less disk traffic. | It can be slower when CPU is the limit. |
| `spill-encryption-enabled` | `false` | Turn it on if temporary files need this protection. **Documented:** each spill file gets its own random key. | **Documented:** uses more CPU and makes spilling slower. It doesn't replace access controls or protect heap dumps. |
| `memory-revoking-threshold` | `0.9` in the code | **Documented:** consider lowering it when spill encryption is on, so that spilling starts earlier. | Too low causes spilling that wasn't needed. |
| `memory-revoking-target` | `0.5` in the code | **Rule of thumb:** change it only after measuring repeated spilling. A lower value asks for more memory back each time. It can't be higher than the threshold. | Lower can write much more to disk. Higher may cause spilling to start again sooner. |
| `force-spilling-join-operator` | `false` | **Rule of thumb:** leave it off. It selects the spill-capable join operator even when spill is off. It doesn't turn spill on. | Can change performance without letting data spill. |

Despite their names, the two spill-size limits cover data on **one node**. The documentation describes both as the most space that spill can use. The code rejects a reservation when the node's total would **reach** its limit, so it must stay slightly below (see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484)). The per-query limit is only exceeded when usage goes **over** it. Both errors use `EXCEEDED_SPILL_LIMIT`, but their messages differ. Running out of usable spill paths gives `OUT_OF_SPILL_SPACE`.

At startup, Trino deletes old files that match `spill*.bin` in each spill path. **Rule of thumb:** give each server its own spill directories. Shared directories could let one server's cleanup delete files that another server still needs. Check each pod's mounted path.

Always set a path when you turn spill on, as the documentation requires. The code doesn't check this at startup (see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484)), so a server can start without one. A query that tries to spill there then fails with `No spill paths configured`. Set the same `spill-enabled` value on all servers. Add paths on every server that might run spilling operators. This can include the coordinator if it runs normal query work. Testing an actual spill is safer than only checking that the server starts.

## Worked examples

### Example 1: what the chart's default limits allow

> [!info] Illustrative calculation
> This was built from `values.yaml` in chart 1.45.0, and from `NodeMemoryConfig.java` and `LocalMemoryManager.java` in Trino 484. The cluster uses the chart's default of two workers. It assumes the heap size reported by Java is exactly 8 GiB.

| Step | Calculation | Result |
|---|---|---|
| Maximum heap on each worker | `-Xmx8G` | 8 GiB |
| Headroom | `8 × 30%` | 2.4 GiB |
| Pool on each worker | `8 - 2.4` | 5.6 GiB |
| Total worker pool | `2 × 5.6` | 11.2 GiB |
| User memory limit per query on each worker | Chart setting | 1 GiB |
| Most user memory one query can use across both workers | `min(4, 2 × 1)` | **2 GiB** |

The chart sets a cluster-wide limit of 4 GiB, but a query running evenly on these two workers reaches its per-node limits at about 2 GiB in total. A skewed query can fail at 1 GiB on one worker while using almost nothing on the other. Raising `query.max-memory` alone won't help either query.

The coordinator also has a pool. It isn't included here because the chart keeps normal query work off it. Cluster metrics may still count it. The chart doesn't set container memory limits, so **an 8 GiB heap does not mean an 8 GiB pod**.

### Example 2: eight larger workers

> [!info] Illustrative sizing, not a benchmark
> This was built from the 484 formulas and the 70-85% heap guidance in its deployment documentation. The container size, worker count, workload and chosen limits are examples. [[03 - Hardware and Sizing on AWS]] explains how to find the memory available to a pod on an EC2 (Elastic Compute Cloud, AWS virtual machine) node.

Start with eight workers, each with a 128 GiB container limit:

| Step | Calculation | Result |
|---|---|---|
| Heap | Chosen size | 100 GiB |
| Heap as a share of the container | `100 ÷ 128` | 78.125% |
| Space outside the maximum heap | `128 - 100` | 28 GiB |
| Default headroom | `100 × 30%` | 30 GiB |
| Pool on each worker | `100 - 30` | 70 GiB |
| Total worker pool | `8 × 70` | 560 GiB |
| Default per-node limit for one query | `100 × 30%` | 30 GiB |
| Sum of those limits across all workers | `8 × 30` | 240 GiB |
| Default cluster-wide user limit | Trino default | **20 GiB** |
| Average share at that limit | `20 ÷ 8` | 2.5 GiB per worker |

By default, one evenly spread query reaches its 20 GiB cluster-wide limit using about 2.5 GiB on each worker. Most of the pool stays free. Setting `query.max-memory=200GB` allows an average of `200 ÷ 8 = 25 GiB` on each worker, which is below the 30 GiB per-node limit. A worker with over 30 GiB of that query's data can still fail it.

Now look at several queries together. Two queries can each reach 25 GiB per worker within the 70 GiB pool: `2 × 25 = 50 GiB`. Three would need `3 × 25 = 75 GiB` and don't fit. If three large queries need to run together, options include:

- Set the limit below `70 ÷ 3 = 23.33 GiB` per worker, with room for smaller queries.
- Run only two large queries at once.
- Add more workers or memory.

`23.33 GiB` isn't a target. It leaves nothing for other queries, uneven data or later growth. Resource groups are covered in [[07 - Workload Management and Multiple Clusters]].

### Example 3: Helm values for that cluster

> [!info] Illustrative Helm values
> These were built from the value names and templates in chart 1.45.0 and the sizing in Example 2. They only show memory settings and are not a complete production configuration. The coordinator size is an example too. Test both sizes before you use them.

```yaml
# helm-values
server:
  workers: 8
  config:
    query:
      maxMemory: "200GB"
coordinator:
  jvm:
    maxHeapSize: "48G"
    minHeapSize: "48G"
  config:
    memory:
      heapHeadroomPerNode: "30%"
    query:
      maxMemoryPerNode: "30%"
  resources:
    requests:
      memory: "64Gi"
    limits:
      memory: "64Gi"
worker:
  jvm:
    maxHeapSize: "100G"
    minHeapSize: "100G"
  config:
    memory:
      heapHeadroomPerNode: "30%"
    query:
      maxMemoryPerNode: "30%"
  additionalJVMConfig:
    - "-Xlog:gc*,safepoint::time,level,tags,tid"
  resources:
    requests:
      memory: "128Gi"
    limits:
      memory: "128Gi"
```

The worker's `jvm.config` contains `-Xmx100G` and `-Xms100G`. Its `config.properties` includes:

```properties
query.max-memory=200GB
query.max-memory-per-node=30%
memory.heap-headroom-per-node=30%
```

The two per-node settings add up to 60% of the heap, which is less than the heap as required. Since `query.max-total-memory` isn't set, its default becomes `2 × 200GB = 400GB`. That's also an upper limit, not reserved memory. The example sets fixed heap sizes, so a change to the container limit won't change the heap.

**To use percentages instead**, the worker's heap settings could be:

```yaml
# helm-values
worker:
  jvm:
    maxHeapSize: ""
    maxHeapPercent: 78
    initialHeapPercent: 78
  resources:
    requests:
      memory: "128Gi"
    limits:
      memory: "128Gi"
```

This gives a heap of about `128 × 78% = 99.84 GiB`. The JVM may adjust it slightly for its memory alignment rules. Any setting that lowers the container limit also makes the heap and percentage-based Trino limits smaller. Leave `minHeapSize` empty here, as it is by default. `initialHeapPercent` sets the starting size, not the minimum size.

### Example 4: one full worker

> [!info] Illustrative failure
> This was built from the checks in `MemoryPool.java`, `ClusterMemoryPool.java` and the default query killer in Trino 484. The queries and numbers are invented. No query uses `TASK` retries, and there is no revocable memory.

Each of the eight workers has a 70 GiB pool. On worker 1, the per-node limit is 30 GiB:

| Query | User memory on worker 1 | Total user memory in the cluster |
|---|---:|---:|
| A | 28 GiB | 35 GiB |
| B | 25 GiB | 160 GiB |
| C | 17 GiB | 40 GiB |
| **Total** | **70 GiB** | **235 GiB** |

Only `235 ÷ 560 = 42%` of the cluster's worker pool is in use, but worker 1 has no free memory: `70 - 28 - 25 - 17 = 0`. No query is over its 30 GiB per-node limit. If memory stays full, the coordinator can call its killer.

- The default policy picks **A**, which uses the most user memory **on the blocked worker** (28 GiB).
- `total-reservation` picks **B**, which uses the most memory in the **whole cluster** (160 GiB).

Killing A makes the most room on worker 1. Before adding memory, check whether A's data is skewed. Seven workers with free memory can't take over work that's already been assigned to worker 1.

### Example 5: spilling for a specific workload

> [!info] Illustrative configuration
> This was built from the 484 spill settings and chart 1.45.0's `workerExtraConfig`, `additionalConfigProperties`, `additionalVolumes` and `additionalVolumeMounts`. It assumes the coordinator doesn't run normal query work, as in the chart's default. The disk size is an example. An `emptyDir` is not automatically on fast local storage. It depends on how the Kubernetes node is set up. See [[04 - Deploying Trino on EKS]].

```yaml
# helm-values
additionalConfigProperties:
  - spill-enabled=true
server:
  workerExtraConfig: |
    spiller-spill-path=/spill/trino
    spiller-max-used-space-threshold=0.8
    max-spill-per-node=150GB
    query-max-spill-per-node=75GB
    spill-encryption-enabled=true
    memory-revoking-threshold=0.8
worker:
  additionalVolumes:
    - name: spill
      emptyDir:
        sizeLimit: 220Gi
  additionalVolumeMounts:
    - name: spill
      mountPath: /spill
```

If the **filesystem behind this path** is 220 GiB, the 80% threshold is at `220 × 0.8 = 176 GiB` of use. The 150 GiB limit leaves `176 - 150 = 26 GiB` before that point if nothing else uses the filesystem. The 220 GiB limit on the volume doesn't change the size of its filesystem. Trino checks the **whole filesystem**, so other pods, logs and images can use that space. These Trino settings don't reserve disk space.

The threshold is checked when a spill path is chosen. It doesn't limit how much is then written, so it can't replace space limits and monitoring. Each query can use up to 75 GiB per worker, so two queries could together reach the 150 GiB node limit. Because a reservation that reaches this limit fails, they can't both use exactly 75 GiB.

With a 70 GiB memory pool, spilling starts when the pool reaches `70 × 0.8 = 56 GiB`. The target is still 50%, or 35 GiB. At exactly 56 GiB, Trino tries to free `56 - 35 = 21 GiB`, but only revocable memory can be freed.

Session values can also turn spilling on or off, using `spill_enabled`. [[07 - Workload Management and Multiple Clusters]] explains how to apply session settings to selected queries. First make sure every worker has a working spill path.

## Recommended starting points

These are **rules of thumb**, not universal defaults. They start with the documented heap range and leave room for what the query limits don't control. Test them under your busiest realistic load, then change **one layer at a time**.

| Decision | Starting point | Why, and how to check |
|---|---|---|
| Heap | 75-80% of the container limit | It's within Trino's 70-85% range and leaves room outside the heap. Check peak **container** memory and restarts. |
| Pod memory | Equal request and limit, using `Gi` | Kubernetes uses the request to choose a node, and the limit can cap the process. Check that the pod fits on its node. |
| Initial heap | Equal `-Xms` and `-Xmx` on dedicated nodes | It avoids heap size changes. Compare startup and memory use. |
| Garbage collector | G1 with the supplied region size | Trino recommends G1, and changing flags makes problems harder to compare. Check pauses, GC CPU and Full GCs. |
| Headroom | 30% | This is Trino's default. Check heap use after GC and any heap errors, not just free pool memory. |
| Per-node query limit | 30% of the heap | This is Trino's default. Check peak use on **each worker**, skew and concurrency. |
| Cluster query limit | Work it out from the planned per-worker use and the number of workers | The 20GB default doesn't grow with the cluster. Test realistic queries together. |
| Concurrent large queries | Keep their planned total below each worker's pool, with spare room | The limits aren't reservations. Test uneven data too. |
| Low-memory killers | Keep both defaults | The query policy targets full workers. Review which queries and tasks are killed. |
| Spill | Off | It's legacy and slower. Compare other ways to handle the workload first. |
| Heap dumps | Set aside protected space, or turn dumps off on purpose | A full disk adds another failure. Check the space and access in a safe test. |
| JVM flags | Record the full command for each image and chart version | `jvm.config` doesn't show the launcher's flags. Compare commands before an upgrade. |

When queries fail because of memory, work in this order:

1. Identify which layer failed.
2. Check skew, join choices, statistics and how many queries run at once. See [[06 - Query Optimization]].
3. Check whether a small Trino limit stopped the query while the pool had room.
4. Change limits only if the pool has enough room on the busiest worker.
5. If the pool itself is too small, reduce concurrency, add workers or use larger workers.
6. Consider fault-tolerant execution for suitable batch workloads.

**More workers help only if the memory use can spread across them.** They may not help with one skewed key. Each worker also needs its own copy of a broadcast join's build side, so adding workers increases the total memory used by those copies.

## Failure modes

| Symptom | Likely cause | What to do |
|---|---|---|
| `EXCEEDED_LOCAL_MEMORY_LIMIT` | A query went over its user memory limit on one worker. Data skew is a common cause. | Read `Top Consumers` in the error and compare tasks. Reduce skew or memory use. Raise the per-node limit only if every worker's pool has room. |
| `EXCEEDED_GLOBAL_MEMORY_LIMIT`, with `user memory` in the message | The query reached its cluster-wide user memory limit. That may be the 20GB Trino default or the chart's 4GB. | Compare peak user memory with the server and session limits. Check pool space before raising the limit. |
| `EXCEEDED_GLOBAL_MEMORY_LIMIT`, with `total memory` in the message | User plus revocable memory reached the total limit. | Review `query.max-total-memory` and spill use. Raising only the user limit may not help. If you haven't set the total limit, it changes with the user limit. |
| `CLUSTER_OUT_OF_MEMORY` | A node was blocked, so Trino killed a query or task. The message says if it was because of `resource_overcommit`. | Find the full node in the kill log, if there is one. Reduce skew or concurrency, or add memory. |
| Queries stay blocked on memory | A pool is full and memory isn't being freed, or the killer is waiting for its last target to go. | Check every pool, the last kill message and any progress in freeing memory. |
| The heap is nearly full, but the pool isn't | Too many untracked objects, a leak, or garbage that hasn't been collected yet | Check heap use **after GC**. If it stays high, get a class histogram or a protected heap dump when it's safe. Review headroom, plugins and workload. |
| Frequent or repeated Full GCs | Too much live data, a high allocation rate, or problems moving or allocating objects | Check GC logs and concurrency. Fix the cause before changing G1 settings. |
| `Java heap space`, then exit code 3 | The JVM couldn't allocate heap memory and exited. | Check the heap dump, headroom, heap size and workload. A larger heap also needs enough container space. |
| `Cannot reserve ... direct buffer memory` | Direct buffers reached their cap. | Find what is using them. Check the container's space before raising `MaxDirectMemorySize`. Don't assume the JVM will exit. |
| `ResourceExhausted` about threads | The JVM couldn't create a thread. | Check the thread count, process limits, container limits and native memory. A bigger heap won't raise a thread limit and can leave less room for stacks. |
| `OOMKilled` | The container's memory limit, or its node's memory, was exhausted. | Compare container and JVM memory. Use a smaller heap, reduce off-heap use or increase the limit. Make sure the pod still fits on its node. |
| An 8 GiB heap in a large pod | The chart still sets `-Xmx8G`. | Change `maxHeapSize`. If you use a percentage, set `maxHeapSize` to an empty string. |
| The heap is too large for the pod | A percentage was used without a memory limit, a fixed heap is too large, or the units are wrong. | Set a limit in `Gi` and check `VM.flags`. |
| Startup fails with `Invalid memory configuration` | The per-node query limit plus headroom is too large for the heap. | Make the sum less than the heap. Compare both settings with **that server's** maximum heap. The coordinator and workers may have different heaps. |
| Startup fails because it needs the Vector API | A custom command doesn't use the launcher or add the module. | Use the image's launcher, or add its required flags and test the full command. |
| JVM flags change after moving the image to another registry | The chart no longer adds its pinned-region flags. | Compare the process arguments. Check what your exact JDK build needs before adding them yourself. |
| Startup fails because a spill path isn't accessible | Trino couldn't create the path, or doesn't have read, write and execute access to it. | Fix the mount, ownership and permissions. |
| `No spill paths configured` | Spill started on a server without a path. | Set a path on every server that can run spilling operators. |
| `No free or healthy space available for spill` | All paths are too full, can't be accessed or failed their health check. | Check the whole filesystem's use, the path's permissions and the volume's health. |
| `EXCEEDED_SPILL_LIMIT` | Spill reached the node limit or went over the per-query limit. | Read the message to see which limit it was. Check disk space and other queries before raising it. |
| The query still runs out of memory with spill on | The operation can't spill (in the code, this includes right and full outer joins), one part is too large, or it needs memory to read data back. | Check the operator and join type. Reduce skew or state size, or use another approach. |
| The pod is evicted during a heap dump or spill | It used too much temporary storage, or the node ran low on disk. | Check pod events. Use a volume of the right size, and include logs and dumps when you plan space. |

## Debugging

### 1. Find which layer failed

```mermaid
flowchart TD
  start["Memory failure"] --> code{"Is there a Trino memory error code?"}
  code -->|"Yes"| query["Check query limits and each worker's pool"]
  code -->|"No"| pod{"Does Kubernetes show OOMKilled?"}
  pod -->|"Yes"| container["Compare container, heap and off-heap memory"]
  pod -->|"No"| java{"Is there a Java OOM or thread error?"}
  java -->|"Yes"| jvm["Use its message to find the JVM resource"]
  java -->|"No"| other["Check evictions, node events and other exit reasons"]
```

Memory failures can cause other errors. For example, if a worker is killed, a query may fail with a communication error. Check every worker that restarted at the time of the failure, not just the final query error.

### 2. Check the query

Query history can show recent errors:

```sql
SELECT query_id, state, error_type, error_code, created, "end"
FROM system.runtime.queries
WHERE error_code IN (
    'EXCEEDED_LOCAL_MEMORY_LIMIT',
    'EXCEEDED_GLOBAL_MEMORY_LIMIT',
    'CLUSTER_OUT_OF_MEMORY',
    'EXCEEDED_SPILL_LIMIT',
    'OUT_OF_SPILL_SPACE'
)
ORDER BY created DESC;
```

> [!info] Illustrative query
> This was built from the columns in `QuerySystemTable.java` and the names in `StandardErrorCode.java` in Trino 484. It can only show queries that the coordinator still remembers and that you're allowed to see. A restart clears the coordinator's in-memory history.

In the query's details, compare:

- peak user, revocable and total memory with their limits
- tasks on the failed worker with tasks on the other workers
- operator memory and spilled data
- session settings with the server's limits

A peak for the whole cluster can't tell you how much memory was used on one worker. Long-term query history and dashboards are covered in [[14 - Monitoring and Troubleshooting]].

### 3. Check the pool and the killer

JMX names for useful memory information include:

| What to check | Object or attribute | What it tells you |
|---|---|---|
| Free memory in the cluster | `trino.memory:type=ClusterMemoryPool:name=general:FreeDistributedBytes` | The sum for all reporting nodes. It can hide one full node. This is the documentation's shortened notation. |
| Full nodes | `BlockedNodes` on the same cluster pool object | Nodes where free plus revocable memory is zero or less |
| Queries killed because of memory | `trino.memory:name=ClusterMemoryManager:QueriesKilledDueToOutOfMemory` | **Documented:** the number of queries since startup that ran out of memory and were killed. The code counts fewer failures: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |
| Tasks killed because of memory | `TasksKilledDueToOutOfMemory` on the same manager object | A count since startup |
| Pool on one server | The `general` `MemoryPool` object, with `FreeBytes`, `MaxBytes`, `ReservedBytes` and `ReservedRevocableBytes` | This pool's use. `FreeBytes` is `MaxBytes` **minus** `ReservedBytes` and `ReservedRevocableBytes`. Trino may still be able to free some revocable memory. Check this on every worker. |
| JVM heap | `java.lang:type=Memory:HeapMemoryUsage.used` | Heap in use, including garbage that hasn't been collected yet |

Names can look different in your metrics system. See [[14 - Monitoring and Troubleshooting]].

On the coordinator, search the logs for `Query Kill Decision`. Find the node with little or no `FreeBytes`, then look at its queries. **In this log only**, revocable memory is added back to `FreeBytes`. The pool's JMX metric has it subtracted. Don't compare the two values directly.

### 4. Check the pod and process

> [!warning] Examples only
> Check which cluster you're connected to and whether your policies allow these steps before running them. Process arguments, JVM flags, logs and dumps can contain secrets. Don't paste them into public places.

```bash
kubectl -n trino describe pod <pod>
kubectl -n trino logs <pod> -c <trino-container> --previous
kubectl -n trino exec <pod> -c <trino-container> -- jcmd
kubectl -n trino exec <pod> -c <trino-container> -- jcmd <java-pid> VM.flags
kubectl -n trino exec <pod> -c <trino-container> -- jcmd <java-pid> VM.command_line
kubectl -n trino exec <pod> -c <trino-container> -- jcmd <java-pid> GC.heap_info
```

Use the first `jcmd` command to find Java's process ID. Depending on your setup, it may not be 1. Then:

- Check the previous container's reason, exit code and end time.
- Use `VM.command_line` to see the full set of arguments, **including the ones added by the launcher**.
- Use `VM.flags` to see JVM flag values, including the calculated heap sizes. Launch options such as `--add-modules` are not normal JVM flags, so check the command line for those.
- Compare the heap with the container limit.

Commands that create dumps or collect object histograms can pause a busy JVM. Don't use them as routine checks in production.

### 5. Check GC

Trino's tuning documentation suggests this flag for investigating GC:

```text
-Xlog:gc*,safepoint::time,level,tags,tid
```

It logs GC and **safepoints** (points where the JVM can safely stop its Java threads). In the chart, add it to `worker.additionalJVMConfig` or `coordinator.additionalJVMConfig`. This needs a restart. Make sure your log system can handle the extra output.

| What you see | What to check next |
|---|---|
| The heap fills and then falls a lot after GC | This can be normal. Compare pause times with query delays. |
| The heap stays high after GC | Live data, headroom, concurrency and possible leaks |
| `Pause Full` | What happened just before it, and whether it keeps happening |
| `Evacuation Failure: Allocation` | G1 couldn't find enough space to move an object. Check heap use and allocation rate. |
| `Evacuation Failure: Pinned` | An object couldn't be moved because it was pinned. Check the JDK build and native access. |
| Many humongous collections | Large objects. Check what creates them before changing the region size. |
| Long safepoints with little GC work | Other causes of JVM pauses, the CPU and the host |

### 6. Check memory outside the heap

If container memory grows but the heap doesn't, compare direct buffers, threads and native memory with container metrics. **Native Memory Tracking (NMT)** records many of the JVM's own native allocations. It doesn't cover every allocation made by outside native libraries.

It must be enabled when the JVM starts:

```text
-XX:NativeMemoryTracking=summary
```

Then use:

```bash
jcmd <java-pid> VM.native_memory baseline
jcmd <java-pid> VM.native_memory summary.diff
```

The first command records a starting point. Run the second one later to see what has changed.

**Documented:** Oracle says NMT causes a 5-10% drop in JVM performance, plus extra memory use. Turn it on only while you investigate, not permanently without testing. **Don't add the NMT total to the container's reported memory.** They are two overlapping views of the same process. NMT includes the Java heap, and reserved memory isn't the same as memory in use.

### 7. Check spill

1. Check that `spill-enabled` is the same on every server, and look for a session value.
2. Check that the operator and join type can spill.
3. Check for revocable memory, then spilled data in the operator details.
4. Check each spill path's free space, permissions, disk delay and throughput.
5. Look for spill errors in the worker logs.

If there's no spilled data, the pool may not have reached its threshold, or there may have been no revocable memory. This doesn't always mean that spill is set up incorrectly.

### Where documentation and code differ in 484

The rest of this file follows the documentation. Documentation paths are under `docs/src/main/sphinx/`. Code paths are under `core/trino-main/src/main/java/io/trino/` unless they start with `core/`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Per-node query limit plus headroom | The sum must be **less than** the maximum heap (`admin/properties-resource-management.md`). | The startup check fails only if the sum is **larger**, so it also accepts a sum equal to the heap (`memory/LocalMemoryManager.java`). Release 484 fixed startup when percentages added up to 100%. | Keep the sum below the heap. Starting successfully doesn't prove that you meet the documented rule. |
| `query.max-total-memory` | It must be greater than `query.max-memory` (`admin/properties-resource-management.md`). | It can also be equal (`memory/ClusterMemoryManager.java`). | If they're equal, the total limit leaves no extra room for revocable memory. Keep it greater. |
| Memory for one query in an idle cluster | `admin/spill.md` says one query may use all the cluster's memory and that revocable memory doesn't count towards the limits. The more specific `admin/properties-resource-management.md` says `query.max-total-memory` includes revocable memory. | It applies `query.max-total-memory` to user plus revocable memory, unless `resource_overcommit` is on or the query uses `TASK` retries (`memory/ClusterMemoryManager.java`). | A query can fail at this limit while the cluster has free memory. Size it for spill. |
| Joins that can spill | Inner and outer joins (`admin/properties-spilling.md`). With a task concurrency above 1, the build side is partitioned and can spill (`admin/spill.md`). | Right and full outer joins can't spill their build side. For other joins, the probe side needs a fixed distribution inside the task, and the build side needs more than one local partition. (`sql/planner/LocalExecutionPlanner.java`, `sql/planner/optimizations/AddLocalExchanges.java`) | Right and full outer joins can fail even with spill on. Check the join type in the plan. |
| Aggregations that can spill | Aggregations are supported, with no exceptions listed (`admin/properties-spilling.md`, `admin/spill.md`). | Global and partial aggregations can't spill. Nor can final or single-step aggregations if any function is planned with `DISTINCT` or `ORDER BY`. (`sql/planner/LocalExecutionPlanner.java`, `operator/HashAggregationOperator.java`) | Spill may not help these aggregations. Check the plan. |
| Spill path | It must be set when spill is enabled (`admin/properties-spilling.md`). | Startup doesn't check for it. A query that tries to spill without a path fails. (`FeaturesConfig.java`, `spiller/FileSingleStreamSpillerFactory.java`) | A successful start doesn't prove that spill works. Test an actual spill. |
| `memory-revoking-threshold` and `memory-revoking-target` | `admin/spill.md` suggests lowering the threshold with encryption, but gives no default. `admin/properties-spilling.md` doesn't list either property. | The defaults are `0.9` and `0.5` (`FeaturesConfig.java`). | These defaults come from the code. Check them again after each upgrade. |
| `max-spill-per-node` | The most space that all queries can use on a node (`admin/properties-spilling.md`) | A reservation that would **reach** the limit fails (`spiller/SpillSpaceTracker.java`). | Spill can't use the last byte. Leave a little spare room. |
| Memory pools on each server | An example lists `general`, `reserved` and `system` pools (`connector/jmx.md`). The more specific `admin/properties-resource-management.md` doesn't describe `reserved` or `system` pools. | Each server has one memory pool (`memory/LocalMemoryManager.java`). | Don't build sizing formulas or alerts on the `reserved` or `system` pools. |
| Default low-memory killer | It kills the query using the most memory on nodes that are out of memory (`admin/properties-query-management.md`). | It compares **user** memory on those nodes and doesn't count revocable memory (`memory/TotalReservationOnBlockedNodesQueryLowMemoryKiller.java`, `memory/MemoryPool.java`). | With spill on, it may not kill the query with the most total memory on those nodes. |
| `QueriesKilledDueToOutOfMemory` | The number of queries that ran out of memory and were killed (`admin/jmx.md`) | Only whole queries killed by the **low-memory killer**. It leaves out queries that go over a query limit. (`memory/ClusterMemoryManager.java`) | Don't use it alone to count memory failures. Check the error codes too. |
| Java version | At least 25.0.1. Java 26 isn't supported or tested. (`installation/deployment.md`) | The startup check accepts any version from 25 upwards (`server/TrinoSystemRequirements.java`). | Use a supported Java 25 version, 25.0.1 or later. A successful start doesn't make another version supported. |
| Vector module in `jvm.config` | The example includes `--add-modules=jdk.incubator.vector` (`installation/deployment.md`). | The image's file doesn't include it (`core/docker/default/etc/jvm.config`). Launcher 321 adds it. Trino won't start without the module. (`server/TrinoSystemRequirements.java`) | Keep the option if you run `java` directly. With the launcher, check the running process, not just the file. |

## Checklist

**Sizing**

- [ ] The container has a memory limit in `Gi`, and its request and limit are set on purpose.
- [ ] The heap leaves measured room for memory outside the heap.
- [ ] The actual heap has been checked on both the coordinator and a worker.
- [ ] If the chart uses a heap percentage, `maxHeapSize` is empty.
- [ ] Each pool is calculated as maximum heap minus headroom.
- [ ] The per-node limit plus headroom is less than the heap on every server.
- [ ] `query.max-memory` is set on purpose and isn't left at 20GB or the chart's 4GB by accident.
- [ ] `query.max-total-memory` has been reviewed, especially if spill is on.
- [ ] Planned concurrent queries fit in the busiest worker's pool, with spare room.

**JVM and failures**

- [ ] The Java process arguments have been recorded, including the launcher's flags.
- [ ] They've been compared after any change to the image source, image, chart or launch command.
- [ ] G1 is in use, and Full GCs and long pauses are monitored.
- [ ] Alerts separate query OOMs, JVM OOMs and container OOMs.
- [ ] Heap dumps have protected space, or are turned off on purpose.
- [ ] Each worker's pool is monitored, as well as the cluster total.

**Spill, if it's used**

- [ ] Its legacy status and alternatives have been reviewed.
- [ ] The operations that need it can spill, including any limits in the code.
- [ ] Every server that might spill has its own working path on a suitable disk.
- [ ] Spill limits fit the disk space, with room for other uses.
- [ ] Encryption has been considered, and spilling has been tested under load.

## Sources

Some of the web pages listed below were read as extracts, not in full. Check the linked page before relying on a detail this file doesn't mention.

Trino 484 documentation, under `docs/src/main/sphinx/`:

- `installation/deployment.md`: Java version, example JVM flags, heap range and startup files
- `admin/properties-resource-management.md`, `admin/properties-query-management.md`: query limits, headroom and low-memory killers
- `admin/spill.md`, `admin/properties-spilling.md`: spill and its legacy status
- `admin/tuning.md`, `admin/jmx.md`, `admin/properties-task.md`: GC logging, JMX names and `task.concurrency`
- `connector/snowflake.md`, `connector/bigquery.md`: the extra JVM options that these connectors need
- `connector/jmx.md`: an example that lists older memory pools
- `release/release-476.md`, `release/release-479.md`, `release/release-484.md`: percentage limits, the BigQuery and Snowflake flag, the Java 25 requirement and the 100% startup fix

Trino 484 source:

- Under `core/trino-main/src/main/java/io/trino/memory/`: `NodeMemoryConfig.java`, `MemoryManagerConfig.java`, `LocalMemoryManager.java`, `MemoryPool.java`, `QueryContext.java`, `ClusterMemoryManager.java`, `ClusterMemoryPool.java` and the low-memory killer classes
- Under `core/trino-main/src/main/java/io/trino/`: `execution/QueryManager.java`, `execution/SqlTaskManager.java`, `execution/MemoryTrackingRemoteTaskFactory.java`, `execution/MemoryRevokingScheduler.java`, `FeaturesConfig.java`, `SystemSessionProperties.java`, `server/TrinoSystemRequirements.java` and `connector/system/QuerySystemTable.java`
- Spill: the classes in `spiller/`, `operator/HashAggregationOperator.java`, `operator/join/spilling/HashBuilderOperator.java`, `sql/planner/LocalExecutionPlanner.java` and `sql/planner/optimizations/AddLocalExchanges.java`, all under the same `io/trino/` folder
- `core/trino-spi/src/main/java/io/trino/spi/StandardErrorCode.java` and `lib/trino-plugin-toolkit/src/main/java/io/trino/plugin/base/configuration/HeapSizeParser.java`
- `core/docker/Dockerfile`, `core/docker/default/etc/jvm.config`, `core/docker/default/etc/node.properties` and the `temurin.release` value in `pom.xml`

Helm chart 1.45.0, under `charts/trino/`: `values.yaml`, `templates/configmap-coordinator.yaml`, `templates/configmap-worker.yaml` and `templates/deployment-worker.yaml`.

Other sources, all read 2026-12-01:

- [Airbase 418 build file](https://repo1.maven.org/maven2/io/airlift/airbase/418/airbase-418.pom), for the launcher version
- [Launcher 321 Java flags](https://github.com/airlift/launcher/blob/321/src/main/go/args/java_static_config.go), [command order](https://github.com/airlift/launcher/blob/321/src/main/go/args/java_execution.go) and [published programs](https://repo1.maven.org/maven2/io/airlift/launcher/321/launcher-321-bin.tar.gz). The programs' text was checked, but they were not run.
- [jvmkill source](https://github.com/airlift/jvmkill/blob/HEAD/jvmkill.c), current version. The Trino Dockerfile uses its `latest` image, so the exact version in your image may differ.
- [Airlift `DataSize`](https://github.com/airlift/units/blob/master/src/main/java/io/airlift/units/DataSize.java), current version, for size units
- OpenJDK 25 updates source: [JVM flags](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/globals.hpp), [heap sizing](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/arguments.cpp), [OOM handling](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/utilities/debug.cpp), [G1 flags](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/gc/g1/g1_globals.hpp), [direct memory limit](https://github.com/openjdk/jdk25u/blob/master/src/java.base/share/classes/jdk/internal/misc/VM.java), [direct buffer errors](https://github.com/openjdk/jdk25u/blob/master/src/java.base/share/classes/java/nio/Bits.java) and [buffer cache](https://github.com/openjdk/jdk25u/blob/master/src/java.base/share/classes/sun/nio/ch/Util.java). These came from the `master` branch, not the exact `25.0.4+7` tag.
- Oracle Java 25: [`java` command](https://docs.oracle.com/en/java/javase/25/docs/specs/man/java.html), [G1 guide](https://docs.oracle.com/en/java/javase/25/gctuning/garbage-first-g1-garbage-collector1.html) and [diagnostic tools](https://docs.oracle.com/en/java/javase/25/troubleshoot/diagnostic-tools.html)
- Kubernetes: [container resources](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/) (last changed 2026-10-21), [ephemeral storage](https://kubernetes.io/docs/concepts/storage/ephemeral-storage/) and [resource quantities](https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/quantity/)

> [!question] Verify against current documentation
> The OpenJDK pages for compact object headers (JEP 519) and `JDK-8329528` refused automated access, so neither was read. This file uses the JDK 25 source and launcher for the header setting. It makes no claim about measured savings. Before adding or removing the chart's pinned-region setting, read the bug page and check the exact JDK build in your image.

## Self-check questions

1. A worker has a 100 GiB heap and default headroom. How large is its Trino pool, and why isn't the rest of the heap free for queries?
2. Eight workers each have a 70 GiB pool. Why can a query still fail at 20 GiB with the defaults?
3. You set the chart's `maxHeapPercent` to 78, but Java still has an 8 GiB heap. What should you check first?
4. Why might a pod be `OOMKilled` when its heap isn't full?
5. One worker's pool is full, but the cluster has plenty of free memory. Which query does the default killer choose?
6. The Vector API module isn't in the image's `jvm.config`. Why can Trino still start?
7. Why might the same Trino version start with different JVM flags after its image is copied to another registry?
8. The documentation says spill supports inner and outer joins. Why might adding spill disk still not help a full outer join that runs out of memory?

> [!success]- Answers
> 1. `100 - 30 = 70 GiB`. The other 30 GiB is headroom for memory that Trino doesn't track. This is an accounting rule, not a separate part of the heap.
> 2. `query.max-memory` is 20GB for the whole cluster by default. It doesn't grow when you add workers or memory. A per-node limit or a session value can stop the query even earlier.
> 3. Check whether `maxHeapSize` is still `8G`. It sets `-Xmx`, which takes priority over the percentage. Set it to an empty string, and make sure the container has a memory limit. Then check the running process.
> 4. The container also holds direct buffers, stacks, compiled code, GC data and other native memory. Together with the heap, these can go over the container limit. Memory-backed volumes can add more.
> 5. The one using the most memory on the **blocked** nodes, not counting queries that use `TASK` retries. It may not be the largest query in the cluster. If tasks can be killed, Trino tries that first.
> 6. Launcher 321 adds the module on Java 25. A custom image that runs `java` directly must add it, along with any other launcher flags it needs.
> 7. The chart only adds its pinned-region flags when the image settings meet its conditions, including the exact repository `trinodb/trino` and no registry or digest. A copied image can fail those checks. Compare the running processes' arguments.
> 8. Even a supported operation can run out of memory, for example when one part is too large. There is also a difference in the 484 code: it turns spill off for right and full outer joins, so extra disk doesn't make their memory revocable. Check the plan, data sizes, skew, limits and other approaches.

**Next:** [[03 - Hardware and Sizing on AWS]]
