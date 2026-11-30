#trino #hardware #performance

# Hardware and Sizing on AWS

> [!abstract] What you will learn
> - How to find the resource that limits a workload before you buy more of it.
> - What CPU, memory, network, S3 and disk each do for Trino, with the AWS limits that matter.
> - Why a network or EBS figure labelled "up to" is not a safe sizing number.
> - Which x86 types have two threads per core, which have one, and how that changes Trino's defaults.
> - How to compare Graviton and x86 fairly, including a vector-width difference between Graviton3 and Graviton4.
> - How to choose between NVMe instance store and EBS, and between a few large workers and many small ones.
> - How to go from an instance type to a pod size, a heap size and a memory pool.
> - How to size workers and the coordinator, and compare cost per unit of work.

This file covers open-source Trino 484 on Amazon EKS (Elastic Kubernetes Service, AWS's managed Kubernetes). It uses the terms from [[01 - How Trino Works]]. AWS specifications were read on **2026-12-01** from the pages in [Sources](#sources). They can change, and not every type is offered in every Region, so check them again before you buy.

## Summary

- **Find the bottleneck first.** A query's time can't be shorter than the time its slowest resource needs. Adding any other resource doesn't help.
- **Size with sustained limits.** At 16 vCPUs, an r8g.4xlarge has a network baseline of 7.5 Gbps and a burst of 15 Gbps. Bursts are limited in time and best effort. Its EBS (Elastic Block Store, AWS network disks) limit also has a baseline and a maximum.
- **The network is shared.** S3 reads and incoming exchange data use the same inbound limit. Outgoing exchange data uses the outbound limit. EBS normally has its own bandwidth.
- **A vCPU is not a fixed amount of CPU.** On Intel 7th and 8th generation types in this file, two vCPUs share a core. On the 7a and 8a AMD types and on Graviton, each vCPU is a core. Trino's documented default `task.concurrency` follows the physical CPU count, so **"x86 versus Arm" is the wrong way to predict it.**
- **Don't assume a newer chip uses the same code.** Trino's vectorized Parquet decoding needs vectors of at least 256 bits. AWS lists 256-bit vectors for Graviton3 and 128-bit vectors for Graviton4. This does not tell you which is faster. Measure it.
- **Memory has four layers:** the instance, what Kubernetes can allocate, the pod, and the heap. Only part of the heap is Trino's memory pool.
- **Larger hardware does nothing if the limits stay small.** Helm chart 1.45.0 defaults to an 8 GB heap, 1 GB per query on each worker, and 4 GB per query across the cluster.
- **Compare the cost of finished work,** not the hourly price of an instance.

## Units used here

AWS and Trino use different units, and mixing them up causes sizing mistakes.

| Unit | Meaning | Where you see it |
|---|---|---|
| **Gbps** | Gigabits per second. Divide by 8 for GB/s. `7.5 Gbps = 0.9375 GB/s` | AWS network limits |
| **Mbps** | Megabits per second. `5,000 Mbps = 625 MB/s` | AWS EBS limits |
| **GB** (AWS, networks and disks) | 1,000,000,000 bytes | Instance store size and throughput |
| **GiB** | 1,073,741,824 bytes | AWS memory, Kubernetes `Gi` |
| **GB** (Trino properties) and **G** (`-Xmx`) | 1,073,741,824 bytes, the same as 1 GiB | Trino settings and JVM heap. The JVM (Java Virtual Machine) runs Trino. |

## Find the bottleneck first

A useful lower bound on a query's time is the slowest of these:

```text
T_cpu     = CPU seconds used / (workers × vCPUs per worker × CPU use you can sustain)
T_in      = (bytes read from remote sources + exchange bytes received) / total inbound bytes per second
T_out     = (exchange bytes sent + remote bytes written) / total outbound bytes per second
T_source  = bytes or requests needed / what the source can deliver
T_minimum = max(T_cpu, T_in, T_out, T_source)
```

This is an estimate, not a forecast. It assumes even work and overlapping resource use. Stages that must wait for each other, skew (uneven work), queueing, small splits and coordinator delays all make the query slower. Memory isn't in the formula because it usually decides **whether** a query can run, or whether it has to wait or spill. Spill means writing intermediate data to disk.

Use **physical** bytes: the compressed bytes that Trino reads from S3, after it skips data. A table's full size can be much larger. CPU seconds come from a run on one type of machine. They can't be carried over to another type, because the same work can need a different number of CPU seconds there.

| Evidence | Likely limit | What to try first | Hardware that may help |
|---|---|---|---|
| Worker CPU stays high, and drivers are ready to run but wait for slots | CPU | Read less data and improve the plan ([[06 - Query Optimization]]) | More cores, or a type that measured better |
| CPU has room, and inbound traffic stays at the **baseline** after a burst | Inbound network | Skip more data, use better file layouts or a cache ([[08 - Object Storage, File Formats and Caching]]) | Higher sustained bandwidth or more workers |
| Outbound traffic is at its limit in exchange-heavy stages | Exchange network | Improve the join distribution and filter earlier | Higher sustained bandwidth |
| CPU and network both have room, and S3 returns 503 responses | S3 request rate | Spread out the requests and merge small files | Usually none. More workers can make it worse. |
| Queries wait for memory or fail at a memory limit | Memory, or a limit that is too low | Check the limit that was reached, then skew and the plan ([[02 - Memory, the JVM and Spill]]) | More memory per worker, or more workers |
| Long pauses from GC (garbage collection, where the JVM frees unused memory) | Heap pressure | Check headroom, concurrency and the largest queries | More heap, after checking the cause |
| Cache or spill disk is at its limit | Disk | Check the pod's volume and the disk's own limits | Local NVMe or a faster EBS volume |
| Workers are idle and planning is slow | Coordinator or metadata service | Check the coordinator's CPU and GC, and metadata response times | A larger coordinator, only if it is the limit |
| One task is much slower than the others | Skew or an unhealthy worker | Compare bytes per task, then check that worker | Extra workers usually don't fix skew |

## CPU

Trino uses CPU to decompress and decode files, run filters and expressions, build and probe joins, aggregate data, encode exchange pages and encrypt traffic. CPU is often the limit when data is already filtered well and the network is fast. Measure it rather than assuming it.

### vCPUs, cores and threads

A **vCPU** (virtual CPU) is a processor as the operating system sees it. **SMT** (simultaneous multithreading, which Intel calls Hyper-Threading) lets one core run two threads. With SMT, AWS counts each thread as one vCPU. The two threads share the core's resources, so two vCPUs on one core are not the same as two cores.

This table covers types with **16 vCPUs and 128 GiB of memory**. It shows the defaults from Trino's task properties page, with each type's physical cores from the AWS pages:

| Type | Processor (as AWS lists it) | Architecture | Cores | Threads per core | Default `task.concurrency` | Default `task.max-writer-count` | Default `task.max-worker-threads` |
|---|---|---|---:|---:|---:|---:|---:|
| r7i.4xlarge | Intel Xeon Sapphire Rapids | x86 | 8 | 2 | 8 | 8 | 32 |
| r8i.4xlarge | Intel Xeon Granite Rapids | x86 | 8 | 2 | 8 | 8 | 32 |
| r7a.4xlarge | AMD EPYC 9R14 | x86 | 16 | 1 | **16** | 16 | 32 |
| r8a.4xlarge | AMD EPYC 9R45 | x86 | 16 | 1 | **16** | 16 | 32 |
| r7g.4xlarge | Graviton3 | Arm | 16 | 1 | 16 | 16 | 32 |
| r8g.4xlarge | Graviton4 | Arm | 16 | 1 | 16 | 16 | 32 |

Types in the matching M family have the same core layout and half the memory. These values were worked out from the documentation. They were not read from running servers, and the code's `task.max-writer-count` defaults are twice as high for these types. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

The task properties page gives these defaults:

1. `task.concurrency` is the node's number of physical CPUs, with a minimum of 2 and a maximum of 32.
2. `task.max-writer-count` is the node's number of physical CPUs, with a minimum of 2 and a maximum of 64.
3. `task.max-worker-threads` is twice the node's CPUs. With 16 vCPUs, it's 32 on every type above.

Values that you set for the first two must be powers of two. The page doesn't say what happens when the default isn't one.

> [!warning] The code calculates some defaults differently
> The code rounds `task.concurrency` up to a power of two. For `task.max-writer-count`, it **doubles** the core count first, then rounds up to a power of two. Extra writers can use more memory, so size for the value on your servers or set it explicitly. It also counts processors differently on Arm, and a container CPU limit can lower all three defaults. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

| Size | Intel 7i and 8i: cores → `task.concurrency` | AMD 7a and 8a, and Graviton: cores → `task.concurrency` |
|---|---|---|
| 4xlarge, 16 vCPUs | 8 → 8 | 16 → 16 |
| 8xlarge, 32 vCPUs | 16 → 16 | 32 → 32 |
| 12xlarge, 48 vCPUs | 24 → **24** (the code uses 32) | 48 → **32** (the maximum) |
| 16xlarge, 64 vCPUs | 32 → 32 | 64 → **32** (the maximum) |

The core counts in all four rows were checked against the AWS pages for R7i, R8i, R7a, R8a, R7g and R8g. So the Intel and one-thread types have different documented defaults at 4xlarge, 8xlarge and 12xlarge, and the same default at 16xlarge. 24 isn't a power of two, so you can't set it yourself. Choose 16 or 32 on 12xlarge Intel types.

### CPU requests and CPU limits

A Kubernetes **CPU request** reserves space for scheduling and gives the pod a share of the CPU when it's busy. A **CPU limit** caps how much CPU time the container can use.

- Since JDK 19, the JVM doesn't use CPU shares, which Kubernetes sets from the request, when it counts processors. Trino 484 needs Java 25, so a request alone doesn't lower the processor count.
- **Code behaviour:** a CPU limit can lower the JVM's processor count, and with it all three defaults above. The documentation doesn't mention this: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). A limit can also throttle the process (make it wait) when it uses up its allowance, even if the instance has idle CPUs.
- `/proc/cpuinfo` can show all the instance's cores inside the container, so the code uses the smaller of the core count and the processors available to the JVM. **As an example of the code's behaviour,** take a container limit of 8 CPUs. An r8i.4xlarge gives `min(8 cores, 8 CPUs) = 8`. An r8g.4xlarge also gives 8. The defaults now match, but the hardware behind them does not.

**Rule of thumb:** with one worker on each dedicated Kubernetes node, request most of the CPU and don't set a CPU limit. Nothing else important needs the idle cores, and a limit only throttles the worker. To test this, run your normal concurrent load with and without the limit. Compare query times, throttling, kubelet health (the Kubernetes agent on each node) and the DaemonSets (pods that run on every node). If other important workloads share the node, or your platform requires limits, use one and set `task.concurrency` explicitly.

### CPU-related settings

Set these in `config.properties`. Compare one change at a time with the same queries and the same number running at once.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `task.concurrency` | The node's physical CPU count, from 2 to 32. `8` in fault-tolerant execution mode. | **Documented:** use lower values for many queries at once and higher values for only a few. **Rule of thumb:** set the same value everywhere if your servers differ, or when comparing types. Compare query times and memory use to test it. | Higher values can add context switching and memory use. Lower values can leave cores idle. It must be a power of two. |
| `task.max-worker-threads` | 2 × the node's CPUs | **Documented:** a higher value can help if all the threads are in use but CPU use is low. First check whether they are waiting on the source. | More heap use and context switching. It doesn't add CPU. |
| `task.max-writer-count` | The node's physical CPU count, from 2 to 64 | **Rule of thumb:** set it explicitly, as a power of two, when you compare writes on different types. The defaults can differ between types, and the code's default can be higher than the documented one. Compare write time, memory and file sizes to test it. | Too high can use more memory and create more small files. Too low can limit writes. |

### Instance CPU options

AWS lets you turn SMT off on many types by asking for one thread per core. It isn't configurable on C7a, M7a, R7a or Graviton, which already have one. There is no extra charge, but **you pay the same price** as for the default options. On an r8i.4xlarge, one thread per core would leave 8 vCPUs on 8 cores. The default `task.concurrency` would still be 8, but `task.max-worker-threads` would fall from 32 to 16.

**Rule of thumb:** keep AWS's default CPU options. Turning SMT off gives up vCPUs without lowering the price. Change it only if your own test shows more finished work per hour.

Avoid burstable types, such as the T family, for production coordinators and workers. AWS describes them as having a baseline CPU level, with credits to go above it. **Rule of thumb:** steady Trino work can outlast the credits and become unpredictable. If you want to use one for a small test cluster, watch its credits during a long run.

## Graviton versus x86

**Graviton** is AWS's family of Arm processors. Trino 484 supports both 64-bit x86 (`amd64`) and 64-bit Arm (`aarch64`) on Linux, and its Docker build defaults to both. **This file does not say that one is faster,** because it doesn't use a published benchmark of Trino 484 on these types.

### What differs besides the chip

| Difference | Why it affects a comparison |
|---|---|
| **Threads per core** | Intel 7i and 8i types have two, while the AMD types above and Graviton have one. Compare individual types, not "x86" and "Arm" as groups. |
| **Default task settings** | They can differ between types, as shown above. |
| **Vector width** | It controls whether Trino uses some optimized code paths. See below. |
| **Network and EBS limits** | They differ between generations. For example, r7i.4xlarge has a 6.25 Gbps network baseline and r8i.4xlarge has 7.5 Gbps. |
| **Memory left for pods** | The EKS node setup reserves memory based on the pod limit. Types with the same memory can have different pod limits. |
| **CPU use near saturation** | AWS's Graviton guide says that performance on x86 with Hyper-Threading often levels off at lower CPU use than on Graviton. The same CPU percentage doesn't mean the same spare capacity. |
| **Native libraries** | Custom plugins, sidecars, DaemonSets and agents also need an Arm version. |

### Vector instructions: check them on each type

**SIMD** (single instruction, multiple data) lets one CPU instruction work on several values. Each chip has vector registers of a certain width. Trino checks what it can use in two places:

| Trino feature | Check in 484 |
|---|---|
| Vectorized Parquet decoding | The JVM's preferred vector width must be **at least 256 bits**. The option is on by default, but it has no effect if this check fails. |
| Vectorized encoding of some exchange data | x86 needs a width of at least 256 bits, plus AVX-512F (an x86 instruction set) for some value types and AVX-512 VBMI2 (an extension) for others. Arm needs SVE (Scalable Vector Extension, Arm's vector instructions). Some uses also need SVE2 (its successor) or vectors wider than 128 bits. |

The comment in Trino's Parquet code says that Graviton2 fails the 256-bit check, while x86 and Graviton3 pass. It doesn't mention Graviton4. AWS's Graviton guide lists these vectors:

| Processor | Vectors listed by AWS | What this suggests for Parquet decoding in 484 |
|---|---|---|
| Graviton2 | 128-bit Neon (Arm's older vector instructions) | Off. Trino's comment agrees. |
| Graviton3 | 128-bit Neon and 256-bit SVE | On. Trino's comment agrees. |
| Graviton4 | 128-bit Neon and SVE | **Off.** This is inferred from AWS's width and Trino's check. |
| Graviton5 | 128-bit Neon and SVE | **Off.** This is inferred in the same way. |

> [!question] Verify against current documentation
> The results for Graviton4 and Graviton5 are inferred, not observed. At startup, Trino logs a line that starts with `Detected SIMD Support for architecture=` and includes `vectorBitWidth=`. This line reports support for exchange data, but Trino's Parquet check uses the same JVM preferred width. If it is below 256, vectorized Parquet decoding is off. Check it on every type you test.

**This is not a performance ranking.** Graviton4 also differs from Graviton3 in its cores, clock speed and memory system. Its ordinary decoding could still be faster than Graviton3's vectorized decoding, or slower. Only a test with your data can tell you.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `parquet.experimental.vectorized-decoding.enabled` (catalog) | `true`, but the width check still applies | **Rule of thumb:** keep the default. For a diagnosis, turn it off on a type that supports it and run the same queries, to see how much it helps. | It is experimental. `true` can't turn it on for a CPU that fails the check. |
| `exchange.experimental.vectorized-serde.enabled` | `true`, but the CPU checks still apply | **Rule of thumb:** keep the default. Turn it off only for a controlled comparison or to diagnose a suspected fault. | It is experimental. Turning it off may use more CPU. |

### A fair comparison

**Documented:** AWS's Graviton performance guide recommends testing your production application. It also warns that tests at low load can be misleading. The rest of this method is a **Rule of thumb** for keeping other differences out of the result. To check the method itself, run the same type twice, as if it were two. If the results differ much, your test isn't repeatable enough yet.

1. **Choose the question.** "Which type costs less for our nightly batch?" is a better question than "Which chip is faster?"
2. **Choose exact types.** For 16 vCPUs, for example, compare r8i, r8a and r8g. Including AMD separates the effect of x86 from the effect of having two threads per core. It doesn't isolate them completely, because the chips also differ in other ways.
3. **Keep the rest the same:** Trino version, data, file layout, statistics, catalogs, worker count, heap and limits, purchasing option, Availability Zone (AZ, a separate location in an AWS Region) and coordinator. Use a heap that fits on all of them. Choose types with the same baseline network speed, or report the difference.
4. **Use real queries.** Include scans, large joins, aggregations and writes in the same mix as production. Replay them with the same number running at once.
5. **Run two sets of settings:** first each type's defaults, then the same explicit `task.concurrency` and `task.max-writer-count`. With defaults you compare what you'd get out of the box. With fixed settings you remove that difference. If one type might need different values, tune each one separately and give each the same number of tests.
6. **Control caching and warm-up.** Run a few warm-up rounds, so the JVM compiles the busy code. Test cold and warm caches separately. Change the order in which you test the types, because S3 and shared services can change over time.
7. **Test beyond the burst period.** AWS says network bursts typically last 5 to 60 minutes. Also test at a load near the limit, not only with one query.
8. **Record the results.** Include completed queries per hour, median and p95 time (the time that 95% of queries stay below), errors, CPU time, peak memory, GC, network traffic, network limits and the vector width. Repeat the runs and report how much they vary.
9. **Compare the cost of completed work** that also meets your time and error targets. Don't compare the CPU seconds or percentages of two types as if they were the same unit.

## Memory and the memory-to-CPU ratio

Trino needs memory for join tables, aggregations, sorts, windows, buffers, readers and writers. The details are in [[02 - Memory, the JVM and Spill]].

| Family | GiB per vCPU | When it fits |
|---|---:|---|
| **C** (compute optimized) | 2 | Mostly CPU-heavy queries with small joins and low concurrency. It needs careful memory testing. |
| **M** (general purpose) | 4 | Mixed work, when memory peaks are known to fit. |
| **R** (memory optimized) | 8 | Large joins and aggregations, or many queries at once. |
| **I** (storage optimized; the i7i, i8g, i7ie and i8ge sizes checked) | 8 | Work that needs a lot of fast local disk. |

These ratios come from the AWS tables. The "when it fits" column is a **Rule of thumb**, because the right ratio depends on peak memory and CPU at the same moment. **Rule of thumb:** if you have no measurements, start with R for a mixed production workload. Running out of memory can fail queries, while a CPU shortage usually makes them slower. Then compare it with M. If R's memory stays mostly unused at peak while CPU is busy, M may cost less for the same work.

More memory **per worker** helps when a single worker's share of a query is too big, such as with skew or a broadcast join. More memory **across the cluster** can help with large joins that are spread evenly. They are different problems.

### From instance memory to query memory

```mermaid
flowchart TD
  a["Instance memory, for example 128 GiB"] --> b["Node Capacity: memory Linux can see"]
  b --> c["Node Allocatable: minus Kubernetes reservations and the eviction threshold"]
  c --> d["Trino pod memory: minus DaemonSets and spare space"]
  d --> e["JVM heap, plus memory outside the heap"]
  e --> f["Trino memory pool: heap minus headroom"]
  f --> g["Shared by the queries on this worker"]
```

1. **Capacity** is lower than the advertised memory, because not all of it is visible to Linux as usable memory. Read it from a real Kubernetes node.
2. **Allocatable** is what pods can request. Kubernetes starts with Capacity and subtracts `kubeReserved`, `systemReserved`, the memory **eviction threshold** and any pre-allocated huge pages. Below the eviction threshold, Kubernetes starts removing pods.
3. **Pod memory** must leave room for DaemonSets and some spare space. Every container in the Trino pod counts, including sidecars.
4. **Heap** (`-Xmx`) is the JVM's main memory area. The rest of the container is needed for threads, code, buffers, native libraries and other memory outside the heap.
5. **Headroom** is heap for memory that Trino doesn't track. `memory.heap-headroom-per-node` defaults to 30% of the heap. The **memory pool** is the heap minus this headroom.
6. **The limit for one query on a worker** is `query.max-memory-per-node`, which also defaults to 30% of the heap. Headroom plus this limit must be **less than** the heap. See [[02 - Memory, the JVM and Spill]].

**Documented:** Trino suggests a heap of 70–85% of available memory, possibly less on larger nodes, and recommends more than 32 GB for production. The Docker image's own JVM file uses 80%. **In Kubernetes, calculate that percentage from the Trino container's memory limit, not from the instance's memory.**

### What EKS reserves

For the nodes it configures, the EKS setup tool `nodeadm` (used on Amazon Linux 2023) uses these formulas. They were read from its source code on 2026-12-01, at the `main` branch. A different image or custom settings can change the results:

```text
default max pods       = network interfaces × (IPv4 addresses per interface - 1) + 2
reserved memory in MiB = 11 × max pods + 255
reserved CPU           = 6% of the first CPU + 1% of the second
                         + 0.5% of the next two + 0.25% of the rest
memory eviction threshold = 100 MiB
```

| 16-vCPU type | Network interfaces × addresses | Max pods in the formula | Reserved memory |
|---|---|---:|---:|
| r8g.4xlarge | 8 × 30 | 234 | 2,829 MiB |
| r8a.4xlarge | 8 × 40 | 314 | 3,709 MiB |
| r8i.4xlarge | 8 × 50 | 394 | 4,589 MiB |

All three have 128 GiB of memory, but this formula reserves **1,760 MiB more on r8i.4xlarge than on r8g.4xlarge.** It reserves 110m of CPU on each. `110m` means 0.11 of a CPU.

> [!warning] The final pod limit may not match the reservation
> EKS managed node groups without a custom image cap pods at 110 on instances with fewer than 30 vCPUs, and at 250 above 30 vCPUs. In the source code that was read, the reservation is calculated from the pod count in the formula above. A pod limit that is set separately may not reduce it. Prefix delegation, a custom `maxPodsExpression`, EKS Auto Mode, Bottlerocket (another EKS operating system) or a custom image can also give different results. **Use the real node's Allocatable memory for the final size.**

[[04 - Deploying Trino on EKS]] shows how to run one worker on each Kubernetes node.

## Network and S3 throughput

### Baseline, burst and other limits

AWS lists the same bandwidth for each direction. A 7.5 Gbps baseline allows 7.5 Gbps in and 7.5 Gbps out at the same time.

- **Baseline** is what you can plan on if traffic stays high. It's still subject to the other limits below.
- **Burst** uses network credits that build up while traffic is below the baseline. Inbound and outbound traffic have separate credits. AWS says a burst typically lasts **5 to 60 minutes**, depending on the size. It is **best effort**, even when there are credits left.
- Smaller sizes, usually up to 16 vCPUs, are often listed as "up to" a certain speed. Check the **Baseline / Burst** column. AWS notes that instances without that footnote can sustain their maximum.
- **One flow** (a single network connection) is limited to 5 Gbps outside a cluster placement group (a setting that places instances close together). S3 reads need several connections to use a faster link. ENA Express can raise this for supported instances in the same AZ. It doesn't speed up S3 connections.
- Instances can also reach packet, connection-tracking or local service limits before they reach their bandwidth limit.
- **Traffic through an internet gateway has lower limits.** AWS lists 5 Gbps for multi-flow traffic on types with fewer than 32 vCPUs. Larger types usually get half their bandwidth. Some newer network families are an exception.

### Instance limits

These are default settings. All of these types have 8 GiB of memory per vCPU. The EBS column shows the limit for the whole instance, not for one volume:

| Type | vCPUs | Network, baseline / burst | EBS, baseline / maximum |
|---|---:|---:|---:|
| r7i.4xlarge, r7a.4xlarge | 16 | 6.25 / 12.5 Gbps | 5 / 10 Gbps |
| r7g.4xlarge | 16 | 7.5 / 15 Gbps | 5 / 10 Gbps |
| r8g.2xlarge, r8i.2xlarge, r8a.2xlarge | 8 | 3.75 / 15 Gbps | 2.5 / 10 Gbps |
| r8g.4xlarge, r8i.4xlarge, r8a.4xlarge | 16 | 7.5 / 15 Gbps | 5 / 10 Gbps |
| r8g.8xlarge, r8i.8xlarge, r8a.8xlarge | 32 | 15 Gbps, with no burst listed | 10 Gbps |
| r8g.12xlarge, r8i.12xlarge, r8a.12xlarge | 48 | 22.5 Gbps, with no burst listed | 15 Gbps |
| r8g.16xlarge, r8i.16xlarge, r8a.16xlarge | 64 | 30 Gbps, with no burst listed | 20 Gbps |
| r8gn.4xlarge | 16 | 50 Gbps, with no burst listed | 10 Gbps |
| r8gn.8xlarge | 32 | 100 Gbps, with no burst listed | 20 Gbps |

From 2xlarge to 16xlarge, the standard r8g types have the same **baseline network bandwidth per vCPU**: about 0.47 Gbps. An 8xlarge doesn't have more of it per vCPU than a 4xlarge. But a short test on a 2xlarge or 4xlarge can look better than its sustained speed, because those sizes can burst. A 2xlarge bursts to four times its baseline.

**Network-optimized types** such as r8gn have much more bandwidth per vCPU. **Rule of thumb:** consider them only if the network is at its sustained limit while CPUs wait for data. If CPU is the limit, the extra bandwidth goes unused. Test a small worker group and compare the cost of completed work.

### Bandwidth weighting

Some types let you move bandwidth between the network and EBS at no extra charge. The supported families include R8g, R8gd, R8i, R8id, R8a, M8g and M8i. For r8g.4xlarge and r8i.4xlarge, AWS lists:

| Setting | Network baseline / burst | EBS baseline / maximum |
|---|---:|---:|
| `default` | 7.5 / 15 Gbps | 5 / 10 Gbps |
| `vpc-1` (more network) | **9.375** / 15 Gbps | **3.125** / 6.25 Gbps |
| `ebs-1` (more EBS) | 6.25 / 12.5 Gbps | 6.25 / 10 Gbps |

`vpc-1` raises the network baseline by 25%, but the **burst stays at 15 Gbps**. Packet-rate and EBS IOPS limits (input/output operations per second) don't change. However, a lower EBS bandwidth limit can reduce the IOPS you can achieve, especially with larger reads and writes. Local NVMe doesn't use EBS bandwidth.

**Rule of thumb:** test `vpc-1` if the network stays at its baseline and EBS has plenty of room, for example when the cache is on local NVMe. Run the test for longer than the burst period. Before you choose it, check that your node provisioning tool can set this option.

### S3

S3's limits depend on requests, how object names are spread out, the connections you use and your instance's bandwidth.

- **Documented:** S3 supports at least **3,500 PUT/COPY/POST/DELETE requests or 11,000 GET/HEAD requests per second for each partitioned prefix**. A prefix is the start of an object's name. A **partitioned** prefix is one that S3 has given its own capacity as its traffic grew. Partitioning is gradual, so S3 can return `503 Slow Down` while it scales. Slashes in names have no special meaning here, so adding folders does not by itself add request capacity.
- **Documented:** AWS recommends using parallel connections and byte ranges, and keeping compute and buckets in the same Region. S3 has no limit on the number of connections to a bucket.
- **Request rate and bandwidth are different limits.** `11,000 requests/s × 1 MiB ≈ 11.5 GB/s`. With 64 KiB requests, the same rate moves only about `0.72 GB/s`. These are calculations, not S3 speed promises. They show why small requests can run into request limits first.
- **Documented:** an S3 **gateway endpoint** lets traffic reach S3 from a VPC (Virtual Private Cloud, your private AWS network) without an internet gateway or a NAT (network address translation) device. AWS doesn't charge extra for gateway endpoints. They work only from inside that VPC, in the same Region as the endpoint. Check that the route tables for Trino's subnets use it.
- If objects use SSE-KMS (server-side encryption with AWS Key Management Service), also check the KMS request limits.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `s3.max-connections` (catalog) | `500` | **Rule of thumb:** raise it only if requests are waiting for a free S3 connection while the CPU, network and S3 all have room. Test one catalog at a time, and compare S3 wait time and 503 responses. | More open connections and memory use. It can make throttling worse. Each catalog that has its own S3 client can use its own pool. |

S3 tuning, file sizes and caching are covered in [[08 - Object Storage, File Formats and Caching]]. Traffic between AZs also affects the choice of hardware, and [[04 - Deploying Trino on EKS]] covers where to place workers.

## NVMe instance store versus EBS

A worker that only streams data from S3 and keeps its work in memory needs little disk. Local disk matters most for the file system cache, spill if you use it, and any other local data. **NVMe** (Non-Volatile Memory Express) is a fast way to connect SSDs (solid-state drives). **Instance store** is storage attached to the physical host. On the types below, it uses NVMe SSDs.

| | NVMe instance store | EBS |
|---|---|---|
| **Bandwidth** | Separate from the instance's EBS bandwidth | Limited by both the volume and the instance |
| **If the instance stops or is terminated** | **The data is lost.** It survives a reboot. | The volume can persist, depending on how it is created and deleted |
| **Size** | Fixed by the instance type, and attached at launch | You choose it |
| **Encryption** | Always on for NVMe. You can't use your own key. | Depends on the volume settings and key |
| **Cost** | Comes with the instance | The volume and extra gp3 performance are billed separately |
| **Good uses** | Cache and other data you can recreate | Root disk, logs and simple setups |

**EBS volumes** have their own limits. gp3 (a general-purpose SSD volume type) includes **3,000 IOPS and 125 MiB/s**. You can pay for more, up to 80,000 IOPS and 2,000 MiB/s, if the volume's size and IOPS allow it. Its performance doesn't come from burst credits, **but the instance's might**. On sizes with that EBS footnote, AWS supports the maximum for 30 minutes at least once every 24 hours. After that, the instance goes back to its baseline.

```text
EBS throughput you can sustain = min(total throughput of the volumes, instance EBS baseline)
```

For r8g.4xlarge, the instance baseline is `5,000 Mbps / 8 = 625 MB/s`. A default gp3 volume can deliver only `125 × 1.048576 ≈ 131 MB/s`. A larger instance doesn't speed up a volume that's already at its own limit.

These are some of the NVMe instance store options. The IOPS are AWS's totals for random 4,096-byte operations at full load:

| Type | vCPUs / memory | Instance store | Read / write IOPS | Network, baseline / burst |
|---|---|---|---:|---:|
| r8gd.4xlarge | 16 / 128 GiB | 1 × 950 GB | 268,333 / 134,167 | 7.5 / 15 Gbps |
| r8id.4xlarge | 16 / 128 GiB | 1 × 950 GB | 268,333 / 134,167 | 7.5 / 15 Gbps |
| r8gd.8xlarge | 32 / 256 GiB | 1 × 1,900 GB | 536,666 / 268,334 | 15 Gbps |
| i8g.4xlarge | 16 / 128 GiB | 1 × 3,750 GB | 600,000 / 330,000 | 9.375 / 25 Gbps |
| i7i.4xlarge | 16 / 128 GiB | 1 × 3,750 GB | 600,000 / 330,000 | 9.375 / 25 Gbps |

**Don't turn these IOPS into a promised throughput figure.** `268,333 × 4,096 bytes ≈ 1.10 GB/s` is only the data rate for that random-read test. Cache reads usually use other sizes and patterns, so measure them.

**Documented:** as these drives fill up, they can handle fewer write operations. AWS recommends leaving 10% of the volume unpartitioned, so the drive can manage its space more efficiently. Drives that support TRIM (a command that tells the drive which data is no longer needed) are trimmed before AWS gives them to you. They aren't formatted, so something must format and mount them. A drive on the Kubernetes node isn't automatically available inside the Trino pod. [[04 - Deploying Trino on EKS]] covers that setup.

### When local NVMe is worth it

- **File system cache: often worth testing** if queries read the same data repeatedly. **Documented:** Trino says that the benefit can be very small if remote storage is already fast and the local cache is the same speed or slower. Compare the cache disk's speed with each worker's S3 speed, as Example 6 does. The cache uses network and CPU when it's cold, and each new node starts with an empty one.
- **Spill: test it only if you have decided to use spill.** It is off by default, and Trino's documentation calls it legacy. It advises against using the system drive, and recommends several paths on separate local devices. Trino treats them as independent disks, so it says you don't need RAID (combining drives into one volume). A spilling query can be much slower. See [[02 - Memory, the JVM and Spill]].
- **Fault-tolerant exchange: local disk isn't a substitute for the shared exchange storage in this design.** If a node fails, its local data is lost. [[05 - Scaling, Upgrades and Fault Tolerance]] covers exchange storage on S3.
- **Coordinator: usually not needed.** Use local NVMe only if you measure a specific need for it.

Keep the cache, spill, logs and node storage from filling each other's space. If they share a filesystem, one can use all the space and trigger node disk pressure, which can remove pods. Kubernetes also removes pods when disk space runs low. On nodes configured by `nodeadm`, the threshold read was 10% free space on the kubelet's filesystem (`nodefs`).

## Choosing an instance family

Start with the measured bottleneck:

| Workload | Types to test first | What to check |
|---|---|---|
| No measurements yet, mixed SQL | R family at 4xlarge or 8xlarge | CPU and memory at the same peak |
| CPU-heavy, with known low memory peaks | M, then C | Memory failures and GC under concurrent load |
| Large joins, aggregations or high concurrency | R | Peak use on the busiest worker, and skew |
| Repeated reads of the same data | `d` types such as R8gd and R8id | Cache hit rate and warm-cache speed |
| A very large cache on each worker | I family such as I8g and I7i | The useful cache size, and the cost of cold caches |
| Limited by sustained network, with CPU to spare | Network types such as R8gn | CPU after the network limit is removed |
| A short, interrupted batch | The same choices, possibly on Spot | Interruption cost. See [[05 - Scaling, Upgrades and Fault Tolerance]]. |

**Rule of thumb:** this table is only a list of candidates to test, because a workload's bottleneck matters more than its name. Test them using the fair comparison above.

In these examples, `i` means Intel, `a` means AMD, `g` means Graviton, `d` means local instance store and `n` means more network bandwidth. The number is the generation. **Always check the exact type,** because the name doesn't tell you every limit. A newer generation isn't automatically cheaper or faster for your workload.

For worker groups that scale together, use types with the same usable memory, core count and architecture. Trino's default split placement balances work, but it doesn't measure each worker's CPU speed or free memory. A different-sized worker can become the slowest one in a stage. **Rule of thumb:** if you must mix types, for example to find Spot capacity, choose similar ones. Size the heap for the one with the least Allocatable memory, and set task settings explicitly. To test this, compare task times and memory on each type.

## A few large workers or many small ones

| | Fewer, larger workers | More, smaller workers |
|---|---|---|
| **Memory per worker** | Higher, so skew and large broadcast tables fit more easily | Lower, so one worker can run out of memory while others have room |
| **Broadcast joins** | Fewer copies of the build side | More copies of the build side |
| **Partitioned exchanges** | Somewhat less data crosses the network. The average remote share is `1 - 1/N`. | Somewhat more data crosses it, and there are more tasks and connections |
| **Coordinator load** | Fewer nodes and tasks to manage | More nodes and tasks to manage |
| **Losing one worker** | Takes away more capacity | Takes away less capacity |
| **Scaling** | Adds capacity in larger steps | Adds capacity in smaller steps |
| **Kubernetes overhead** | DaemonSets use a smaller share of the total | DaemonSets use a larger share of the total |
| **Network** | Larger standard types sustain their listed speed | Small types may burst, but not reliably |
| **Task concurrency** | The default stops rising at 32. Other parallel work, such as scans, isn't limited to 32. | Often below the maximum |
| **GC** | A larger heap needs checking, because pauses depend on what it holds and on JVM behaviour | Each heap is smaller, but there are more of them |

**In the default mode, losing a worker usually fails the queries that were using it, whatever its size.** Smaller workers lose less cluster capacity, but a query that uses every worker depends on all of them. With more nodes, there are also more that can fail or be interrupted. Fault-tolerant execution changes this trade-off. See [[05 - Scaling, Upgrades and Fault Tolerance]].

**Rule of thumb:** start with one 4xlarge or 8xlarge worker on each Kubernetes node. These sizes balance memory per worker against losing too much capacity with one node, and they let you scale in small steps. Compare them at the same **total** vCPUs, memory and baseline network bandwidth. Use 8xlarge if the 4xlarge workers hit memory limits from skew or broadcast joins, or if having more nodes overloads the coordinator. Try larger types if you have a measured reason, such as a single worker that needs more memory. **Use at least three workers in production,** so that losing one doesn't remove half or all of the cluster. Test that the remaining workers can handle the load you must keep running.

Trino recommends one Trino process per machine. Splitting a node into several worker pods makes them share its network, disk and possible failure.

## Coordinator sizing

There is no reliable way to calculate coordinator size from the number of workers alone. Its load also depends on how many queries run at once, how complex their plans are, the number of stages, tasks and splits, metadata, the size of direct results, encryption and query history.

| What you see on the coordinator | Change to test |
|---|---|
| Sustained high CPU while planning or scheduling is slow, and workers are idle | More or faster cores, or less scheduling work |
| High heap use and long GC pauses as query complexity or history grows | More memory, after checking the query history and metadata caches |
| Direct result traffic near the baseline network limit | The spooling protocol, or more bandwidth |
| Slow metadata calls, but the coordinator has CPU and memory to spare | Fix the metadata service or its cache, not the coordinator |

**Rule of thumb:** start with an 8-vCPU, 64 GiB R-family coordinator for a modest cluster. Choose a 16-vCPU, 128 GiB one if you expect many complex or concurrent queries. Planning needs responsive CPU, and plans and metadata need heap, so this leaves room for both. These are starting points, not Trino limits. To test the size, replay your busiest concurrent mix and check planning time, CPU, GC, heap use and network use. Then try the next size up. If results don't improve, the coordinator wasn't the bottleneck.

- **Documented:** on larger clusters, keep query work off the coordinator with `node-scheduler.include-coordinator=false`. The chart already does this.
- Put the coordinator on an On-Demand node, not a Spot one. It is a single point of failure ([[05 - Scaling, Upgrades and Fault Tolerance]]). **Rule of thumb:** use a dedicated node, so other pods can't compete with it. To test a shared node, check coordinator delays while those pods are busy.
- The coordinator can be a different size from the workers. Calculate its heap separately, and set `task.concurrency` explicitly on all servers.
- Don't add a second active coordinator to one cluster to share its load. If one cluster can't handle the load, consider separate clusters ([[07 - Workload Management and Multiple Clusters]]).

## Cost reasoning

The cheapest instance per hour isn't always the cheapest for your workload. Compare the cost of the **same completed work** at the **same time and reliability targets**:

```text
cluster cost per hour = workers × worker price + coordinator price
                        + EBS + EKS + other hourly costs
batch cost            = cluster cost per hour × hours the cluster is running
                        + S3 requests + data transfer + other usage costs
cost per good query   = cost during the test window / queries that succeeded and met the time target
```

- **Count all the time you pay for:** startup, warm-up, idle time, scaling down, failed queries and retries. For an always-on cluster, finishing sooner saves money only if it lets you run fewer or smaller nodes, or fit in more work.
- **Faster can be cheaper.** A cluster with twice the hourly cost breaks even if it finishes in half the time **and can then be released**. If the runtime falls by less than half, it costs more.
- **Use the same purchase model when comparing types.** On-Demand, Savings Plans and Spot have different prices. Then compare the purchase options separately. With Spot, include the cost of interruptions and retries.
- **Buy the limiting resource.** If a cluster is limited by CPU, extra memory, NVMe or network bandwidth only adds cost. The reverse is also true.
- **Include data paths.** Check data transfer between AZs, NAT processing, S3 requests and KMS requests. Use the AWS pricing pages for your Region. This file has no real prices, because they change by Region and over time.
- **Keep a reserve on purpose.** Capacity kept for failures, peaks or maintenance is part of the service's cost, not waste. Include it for every type you compare.

## Worked examples

### Example 1: from an instance to a heap

> [!info] Illustrative calculation
> This was built from the AWS instance tables and the `nodeadm` source code read on 2026-12-01, and the memory defaults in Trino 484. Two inputs are placeholders: 2% of the advertised memory isn't visible to Linux, and 4 GiB of Allocatable memory is kept for DaemonSets and spare space. Pod memory and heap are rounded down to whole GiB. Replace them with figures from your own nodes.

For an r8g.4xlarge:

```text
Advertised memory:     128 × 1,024                 = 131,072 MiB
Assumed Capacity:      131,072 × 0.98              ≈ 128,451 MiB
Kubernetes reserve:    11 × 234 + 255              =   2,829 MiB
Eviction threshold:                                     100 MiB
Allocatable:           128,451 - 2,829 - 100       = 125,522 MiB ≈ 122.6 GiB
Trino pod:             122.6 - 4 = 118.6           → 118 GiB
Heap at 80% of pod:    118 × 0.80 = 94.4           → 94 GiB (-Xmx94G)
Outside the heap:      118 - 94                    = 24 GiB
Default headroom:      94 × 0.30                   = 28.2 GiB
Trino memory pool:     94 - 28.2                   = 65.8 GiB
```

**Only 65.8 of the 128 GiB, or about 51%, is Trino's memory pool.** That's why dividing your query memory by the advertised instance memory gives too few workers. The rest isn't all wasted, because it covers headroom, memory outside the heap, Kubernetes and spare space.

The same method gives:

| Worker | Reserved by Kubernetes | Pod | Heap at 80% | Default headroom | Memory pool |
|---|---:|---:|---:|---:|---:|
| r8g.4xlarge | 2,829 MiB | 118 GiB | 94 GiB | 28.2 GiB | 65.8 GiB |
| r8a.4xlarge | 3,709 MiB | 117 GiB | 93 GiB | 27.9 GiB | 65.1 GiB |
| r8i.4xlarge | 4,589 MiB | 116 GiB | 92 GiB | 27.6 GiB | 64.4 GiB |
| r8g.8xlarge | 2,829 MiB | 244 GiB | 195 GiB | 58.5 GiB | 136.5 GiB |
| r8g.16xlarge | 8,362 MiB | 489 GiB | 391 GiB | 117.3 GiB | 273.7 GiB |

80% is the top part of the documented range, and Trino says that larger nodes can use a lower value. Test a lower value if the container runs out of memory while the heap still fits. The right amount depends on your memory use outside the heap. See [[02 - Memory, the JVM and Spill]].

For a fair comparison of these three 4xlarge types, use the **same** pod and heap for all of them: 116 GiB and 92 GiB. Then compare again with each type's own maximum.

### Example 2: how many workers for memory

> [!info] Illustrative calculation
> This uses the r8g.4xlarge memory pool from Example 1. The query sizes, skew and reserve are placeholders, not recommended values or benchmark results. Measure your own **simultaneous** peaks.

Suppose the busiest period has 6 queries running at once. Each has a peak of 90 GiB of memory across the cluster. This peak is the total that counts towards the memory pool. Assume that the busiest worker has 1.25 times the average, and keep another 20% in reserve:

```text
Combined peak:        6 × 90                   = 540 GiB
Skew allowance:       540 × 1.25               = 675 GiB
Reserve:              675 × 1.20               = 810 GiB
Workers for memory:   810 / 65.8 = 12.3        → 13 workers
One extra for a lost worker: 13 + 1            = 14 workers
```

In this model, the extra worker lets the remaining 13 handle the planned load. It doesn't save queries that were using the lost worker.

**Check the limit for one query on one worker too.** With 13 workers, a 90 GiB query needs about `90 / 13 × 1.25 = 8.7 GiB` on the busiest one. For this check, assume that all 90 GiB is user memory. That's well below the default limit, 30% of a 94 GiB heap, or 28.2 GiB.

Now consider one 500 GiB query, also assumed to be all user memory:

| Workers | Busiest worker | Default limit per worker | Fits under the default? |
|---|---:|---:|---|
| 14 × r8g.4xlarge | `500 / 14 × 1.25 ≈ 44.6 GiB` | 28.2 GiB | No |
| 7 × r8g.8xlarge | `500 / 7 × 1.25 ≈ 89.3 GiB` | 58.5 GiB | No |
| 23 × r8g.4xlarge | `500 / 23 × 1.25 ≈ 27.2 GiB` | 28.2 GiB | Yes, but only just |
| 11 × r8g.8xlarge | `500 / 11 × 1.25 ≈ 56.8 GiB` | 58.5 GiB | Yes, but only just |

With the same total size and even use, switching to larger workers doesn't fix this. Raising the limit to 50 GiB on the 14-worker cluster could make the query fit, because that's below the 65.8 GiB pool. But the query could then use most of each pool, and other queries might wait or be killed. First try improving the query, limiting it to run alone, or using fault-tolerant execution where it fits. Even a query that fits the per-worker limit can be stopped by the cluster limit, `query.max-memory`. It defaults to 20 GB in Trino and 4 GB in the chart. All these limits are covered in [[02 - Memory, the JVM and Spill]].

### Example 3: is it CPU or network?

> [!info] Illustrative calculation
> The network limits were read from the AWS tables and the bandwidth-weighting page on 2026-12-01. The CPU seconds, bytes and 70% CPU use are placeholders. Assume that the CPU seconds were measured on r8g.4xlarge and that r8gn.4xlarge needs the same. Even that needs to be tested. This also assumes that the work is spread evenly, S3 isn't the limit, and different kinds of work overlap perfectly.

A query reads 1,000 GB of compressed data from S3. Another 400 GB of data goes through hash exchanges. If each worker keeps its own share, the fraction that crosses the network is `1 - 1/N`.

**Case A: 24,000 CPU seconds, 10 × r8g.4xlarge**

```text
CPU:       24,000 / (10 × 16 × 0.70)          ≈ 214 s
Remote exchange: 400 × (1 - 1/10)             = 360 GB
Inbound:   (1,000 + 360) / (10 × 0.9375 GB/s) ≈ 145 s
Outbound:  360 / (10 × 0.9375 GB/s)           ≈  38 s
Estimated lower bound:                         ≈ 214 s, limited by CPU
```

For a **120-second** target, you need at least `24,000 / (120 × 16 × 0.70) = 17.9`, so 18 workers. Check the network with 18:

```text
Remote exchange: 400 × (1 - 1/18)              ≈ 377.8 GB
Inbound: (1,000 + 377.8) / (18 × 0.9375 GB/s)  ≈  81.6 s
CPU:     24,000 / (18 × 16 × 0.70)             ≈ 119 s
```

Eighteen is the **fewest possible in this model**. It isn't a safe production size, because one second leaves almost no room for anything else. Moving 10 workers to r8gn.4xlarge would cut the inbound time to about 22 seconds. The estimated bound would stay at **214 seconds**, because CPU is the limit.

**Case B: the same bytes, but only 6,000 CPU seconds**

| 10 workers | CPU | Inbound | Estimated lower bound | Limit |
|---|---:|---:|---:|---|
| r8g.4xlarge at its baseline | 54 s | 145 s | 145 s | Network |
| r8g.4xlarge at its burst speed, with credits | 54 s | 73 s | 73 s | Network. **Don't rely on this.** |
| r8g.4xlarge with `vpc-1`, at its baseline | 54 s | 116 s | 116 s | Network |
| r8gn.4xlarge | 54 s | 22 s | 54 s | CPU |

A short test could take about 73 seconds, then take about 145 seconds when the cluster is busy. Nothing about the query would have changed. The credits would just have run out. With r8gn, the network is no longer the limit, so its extra bandwidth beyond that point doesn't help. Reading less data may cost less than changing types.

### Example 4: the same total, three worker sizes

> [!info] Illustrative calculation
> This uses the AWS specifications read on 2026-12-01 and the pod sizes, heaps and pools from Example 1. The 4 GiB build-side size and 40 GiB skewed task are placeholders. It leaves out extra memory for join structures. It doesn't include prices or predict query times.

Each option has 256 vCPUs, 2,048 GiB of advertised memory and 120 Gbps of baseline network bandwidth:

| | 16 × r8g.4xlarge | 8 × r8g.8xlarge | 4 × r8g.16xlarge |
|---|---:|---:|---:|
| Total heap | 1,504 GiB | 1,560 GiB | 1,564 GiB |
| Total Trino memory pool | 1,052.8 GiB | 1,092 GiB | 1,094.8 GiB |
| Total memory reserved by the formula | 44.2 GiB | 22.1 GiB | 32.7 GiB |
| Default limit for a query on one worker | 28.2 GiB | 58.5 GiB | 117.3 GiB |
| Default `task.concurrency` | 16 | 32 | 32 |
| Capacity lost with one worker | 6.25% | 12.5% | 25% |
| Average remote share of a hash exchange | 93.75% | 87.5% | 75% |
| Total memory for a 4 GiB broadcast build side | 64 GiB | 32 GiB | 16 GiB |
| Share of each worker's pool used by one copy | 6.1% | 2.9% | 1.5% |
| A 40 GiB task (all user memory) under the default limit | Doesn't fit | Fits | Fits |

- **The pools are similar in total,** so switching to larger workers doesn't add much cluster-wide memory. It mainly gives each worker more.
- **The 16xlarge has a higher Kubernetes reserve** than the 8xlarge because its formula allows 737 pods. The fixed 4 GiB placeholder per node also affects the totals, so larger nodes look better here than they might with your own DaemonSets.
- **8xlarge is a sensible middle option to test** if skewed tasks need more than 28.2 GiB. Four 16xlarge workers have the most room per worker, but losing one removes a quarter of the cluster.
- **Network behaviour differs.** The two larger types sustain their listed speed. The 4xlarge can burst to twice its baseline. Test for longer than the burst period.
- **Find out why the task is skewed.** Larger workers can hide the problem until the data grows.

### Example 5: Helm values for the memory example

> [!info] Illustrative configuration
> This was built from the keys in Helm chart `trino-1.45.0` and the r8g sizes in Example 1. It covers hardware sizing only. It leaves out security, catalogs, probes, placement and availability. Replace the memory values with ones based on the Allocatable memory of your own nodes. Don't deploy this as it is.

The worker is an r8g.4xlarge. The coordinator is an r8g.2xlarge with 8 vCPUs and 64 GiB. The method in Example 1 gives the coordinator a 57 GiB pod and a 45 GiB heap:

```yaml
# helm-values
server:
  workers: 14
  config:
    query:
      maxMemory: "120GB"
additionalConfigProperties:
  - task.concurrency=16
coordinator:
  jvm:
    maxHeapSize: "45G"
  config:
    query:
      maxMemoryPerNode: "13GB"
  resources:
    requests:
      cpu: "7"
      memory: 57Gi
    limits:
      memory: 57Gi
worker:
  jvm:
    maxHeapSize: "94G"
  config:
    memory:
      heapHeadroomPerNode: "28GB"
    query:
      maxMemoryPerNode: "28GB"
  resources:
    requests:
      cpu: "14"
      memory: 118Gi
    limits:
      memory: 118Gi
```

- **These values replace the chart's small defaults.** Without them, each server would have an 8 GB heap, however large its instance is.
- **The memory request and limit match.** Kubernetes reserves the same amount of memory that the container is allowed to use. The heap is smaller than that, so there's room for memory outside it.
- **Worker heap check:** `28 GB headroom + 28 GB query limit = 56 GB`, which is below 94 GB. The memory pool is `94 - 28 = 66 GB`. Trino's `GB` here means the same as GiB.
- **Coordinator heap check:** the default headroom is `45 × 0.30 = 13.5 GB`. Adding the 13 GB query limit gives 26.5 GB, which is below 45 GB.
- **`maxMemory: 120GB` is a limit per query,** not a limit for all queries together. It leaves some room above the 90 GiB query in Example 2. Control the number of queries separately with [[07 - Workload Management and Multiple Clusters]].
- **There is a CPU request but no CPU limit.** The formula leaves about 15.89 CPUs on the worker's node and 7.91 on the coordinator's. The requests leave some for other pods, so check that they're enough for your DaemonSets.
- **`task.concurrency=16` applies to both roles.** Otherwise, the 8-vCPU r8g coordinator would default to 8 and the workers to 16.

The equivalent settings on a worker look like this:

```properties
query.max-memory=120GB
query.max-memory-per-node=28GB
memory.heap-headroom-per-node=28GB
task.concurrency=16
```

| Setting | Default | When to change it | Risk |
|---|---|---|---|
| `worker.jvm.maxHeapSize` and `coordinator.jvm.maxHeapSize` | `8G` in the chart | **Documented:** the heap must be adjusted for the available memory. Calculate it from the container, as in Example 1. | Too high can make the container run out of memory. Too low wastes memory and limits queries. |
| `query.max-memory-per-node` | 30% of the heap in Trino, `1GB` in the chart | **Rule of thumb:** raise it if important queries need more and the pools have room. Test it with your busiest mix of queries. | One query can use more of a worker's pool. This limit plus headroom must be less than the heap. If it's larger, Trino won't start. |
| `query.max-memory` | `20GB` in Trino, `4GB` in the chart | **Rule of thumb:** set it using measured query peaks and the number of queries at once. Test it under that load. | Too low stops valid queries. Too high lets one query use more of the cluster. |
| `memory.heap-headroom-per-node` | 30% of the heap. The chart leaves this unset. | **Rule of thumb:** keep the default until tests with your real queries show how much memory Trino doesn't track. Check heap use after GC. | Too low risks running out of heap. Too high makes the memory pool smaller. |
| Container memory request and limit | Not set in the chart | **Rule of thumb:** make them equal for a dedicated worker so its memory is reserved. Check the real Allocatable memory and peak container use. | Too high stops the pod from being scheduled. Too low can get the container killed. |

With `TASK` retries, some limits, including `query.max-memory-per-node`, work differently or don't apply. Use [[05 - Scaling, Upgrades and Fault Tolerance]] for that mode.

### Example 6: is local cache storage worth it?

> [!info] Illustrative calculation
> This uses the AWS limits read on 2026-12-01 and the cache size property from Trino 484. Choosing 700 GB for the cache and ignoring filesystem overhead are assumptions. Its disk speeds are either limits or random-read calculations, not cache benchmarks. A complete setup also needs a mounted volume, a cache manager and catalog settings. See [[08 - Object Storage, File Formats and Caching]].

Compare the disk with one worker's share of S3 bandwidth:

| Source | Upper limit or comparison figure | What it tells you |
|---|---:|---|
| S3 through an r8g.4xlarge at its network baseline | `7.5 / 8 = 0.94 GB/s` | An upper limit for incoming network data, shared with exchanges |
| Default gp3 volume | about 0.13 GB/s | About one seventh of that network limit. A cache here could be **slower than S3**. |
| gp3 set to 1,000 MiB/s on an r8g.4xlarge | `min(1.05, 0.625) = 0.625 GB/s` | The volume costs more, but the instance still limits sustained throughput |
| r8gd.4xlarge instance store | about 1.10 GB/s **at 4 KiB random reads** | Not a cache speed. Test real cache reads. |
| i8g.4xlarge instance store | about 2.46 GB/s **at 4 KiB random reads** | Also not a cache speed. Its S3 baseline is `9.375 / 8 = 1.17 GB/s`. |

A slower cache disk might still help by reducing S3 requests or network use. Compare the whole query, not just disk speed. Cached data also leaves more network bandwidth for exchanges.

Now choose a cache size for an r8gd.4xlarge:

```text
Instance store:                                      950 GB
Leave 10% unpartitioned:    950 × 0.90             = 855 GB
Trino's 800GB means:        800 × 1.073741824      ≈ 859 GB, which is too large
Trino's 700GB means:        700 × 1.073741824      ≈ 752 GB
Space left in partition:    855 - 752              ≈ 103 GB
```

```properties
cache-manager.name=alluxio
fs.cache.directories=/cache/trino
fs.cache.max-sizes=700GB
```

These lines go in the cache manager's properties file, not in `config.properties`. The path must be a mounted directory that exists on every server, including the coordinator, and Trino must be able to write to it. The coordinator doesn't need NVMe for this.

Ten workers have about `10 × 752 GB = 7.5 TB` of raw cache space. That's not the same as 7.5 TB of unique data. Trino prefers 2 workers for each file by default (`node-scheduler.cache-preferred-hosts-count`). **Documented:** if they're too busy, the split and its caching move to a less busy worker. Files can therefore be cached on more than 2 workers. The scheduler code waits instead: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). If all the data were cached twice, there would be room for about 3.8 TB of unique data. The real figure depends on which parts of files are read, how many copies there are and how evenly the data is spread.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `fs.cache.max-sizes` | None. You must set this property or `fs.cache.max-disk-usage-percentages`. | **Rule of thumb:** set it from the mounted filesystem's usable size and the space other data needs. Test it with your working set, and watch free space and cache evictions. | Too large can fill the disk. Too small removes useful data too soon. Remember that Trino's `GB` is GiB. |

### Example 7: coordinator network and direct results

> [!info] Illustrative calculation
> This uses AWS network baselines read on 2026-12-01. The 50 GB of encoded results is a placeholder. It ignores other traffic, encoding, client limits and burst.

With the direct protocol, result data comes into the coordinator from workers and goes out to the client. The two directions have separate bandwidth limits:

```text
r8g.2xlarge: 50 / (3.75 / 8) ≈ 107 s in each direction, if they overlap
r8g.4xlarge: 50 / (7.5 / 8)  ≈  53 s in each direction, if they overlap
```

The larger coordinator could help if its baseline network is the limit. It won't help a slow client. If many clients download large results, test the spooling protocol too. It can send result data through object storage instead of all of it through the coordinator, if your clients support it. [[01 - How Trino Works]] explains both protocols.

### Example 8: the cheapest hourly rate may cost more

> [!info] Illustrative calculation with placeholder prices
> **These are not AWS prices or measured runtimes.** All prices use the same made-up unit. Each option has 10 workers and a coordinator that costs 0.50 units per hour. All options run the same batch successfully. Other costs are assumed to be the same and left out. The cluster is shut down after the batch, and startup and shutdown time are ignored.

| Option | Price per worker-hour | Cluster cost per hour | Runtime | Batch cost |
|---|---:|---:|---:|---:|
| A | 1.00 | `10 × 1.00 + 0.50 = 10.50` | 2.0 h | **21.00** |
| B | 0.90 | `10 × 0.90 + 0.50 = 9.50` | 2.4 h | **22.80** |
| C | 1.30 | `10 × 1.30 + 0.50 = 13.50` | 1.4 h | **18.90** |

B has the lowest hourly price but the highest batch cost. C has the highest hourly price but the lowest batch cost. Each extra worker-hour paid for during startup or after the batch can change the result.

If the cluster always runs for 24 hours, A costs `10.50 × 24 = 252` a day and C costs `13.50 × 24 = 324`. C's faster queries don't make that cluster cheaper. Suppose tests show that **7 C workers** meet all the same targets. The cost would then be `(7 × 1.30 + 0.50) × 24 = 230.40`. Check memory and how it copes with losing a worker before reducing the number, not just query time.

## Recommended starting points

Use these to choose what to test. Change them when your own results say otherwise.

| Area | Starting point | Basis and how to test it |
|---|---|---|
| Find the limit | Record CPU, memory, network, S3 and disk for the same peak period | **Rule of thumb:** averages hide short peaks and don't show which limits occur together. Compare the estimate in this file with a controlled run. |
| Unknown mixed workload | R family, 4xlarge or 8xlarge workers | **Rule of thumb:** memory shortages can fail queries. Compare with M under your busiest concurrent load. |
| CPU type | Compare an Intel, an AMD and a Graviton type of similar size | **Rule of thumb:** these types have different core layouts. Use the fair comparison method, and don't choose from the name alone. |
| Task settings | Run one test with each type's defaults, then another with the same explicit values | **Rule of thumb:** defaults can differ between types. Check the values on each server. |
| Network | Plan for the baseline, not the burst | **Documented:** bursting is limited and best effort. Test the load for longer than the burst period. |
| EBS | Use the lower of the volume and instance limits | **Documented:** both have limits, and some instance limits fall back to a baseline. Check both during a long test. |
| Cache | Test local NVMe if queries repeat reads | **Documented:** a cache may help little if its disk isn't faster than storage. Measure cold and warm runs, including requests and network use. |
| Worker heap | Start near 80% of the Trino container's memory, or lower on large workers | **Documented:** the recommended range is 70–85%, and larger nodes can use less. 80% is the Docker image's setting. Test peak container memory and GC. |
| Pod CPU | Request most of a dedicated node's CPU, with no CPU limit | **Rule of thumb:** this avoids throttling when nothing else needs the CPU. Compare with a limit and check that kubelet and the DaemonSets stay healthy. |
| Worker placement | One worker per Kubernetes node | **Documented:** Trino recommends one process per machine. |
| Production worker count | At least 3, and enough to handle the load you must keep running after losing one | **Rule of thumb:** with fewer workers, losing one takes away half or all of the capacity. Test it with one fewer worker. |
| Coordinator | A dedicated On-Demand 8-vCPU, 64 GiB node for a modest cluster | **Rule of thumb:** this gives planning and scheduling room to start with. Compare it with the next size up at peak concurrency. |
| S3 path | Same-Region bucket, with a gateway endpoint for traffic from the VPC | **Documented:** AWS recommends the same Region, and gateway endpoints have no extra charge. Check the route tables. |
| Cost | Compare the total cost of work that meets your targets | **Rule of thumb:** the hourly price leaves out speed, idle time and failed work. Repeat the same test on each option. |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Queries still fail at small memory limits after moving to larger instances | The chart's 8 GB heap, 1 GB per-worker query limit or 4 GB query limit is still in use | Calculate and set the heap and query limits together. |
| Trino fails at startup with `Invalid memory configuration` | Headroom plus the per-worker query limit is larger than the heap | Make the sum less than the heap. Lower one of them, or raise the heap if the container has room. |
| A worker container is killed, but there's no Java heap error | Memory outside the heap pushed the container over its limit, or the node ran short of memory | Check the termination reason, container peak and node events. Leave more memory outside the heap. See [[02 - Memory, the JVM and Spill]]. |
| A worker pod is stuck in `Pending` after you change type | Its memory or CPU request is larger than Allocatable after DaemonSets. The new type may reserve more memory. | Compare the request with a real node's Allocatable resources and its DaemonSets. Don't use the advertised memory. |
| A worker pod crashes on Arm with an `exec format error` | An image or binary for another architecture | Check that the main container, init containers and sidecars all have Arm versions. |
| Short tests are fast, but long runs are slow | Network or instance EBS burst ended, or the warm cache changed | Compare traffic and disk use with the baseline. Repeat the test for longer, with the same cache conditions. |
| A larger gp3 limit doesn't help | The instance EBS limit is lower, or EBS wasn't the bottleneck | Check the instance limit metrics and real disk waits. |
| Adding workers causes more S3 503 responses | More requests are going to the same partitioned prefixes | Reduce small requests, spread out the object names and let S3 scale. Don't just keep adding workers. |
| CPU is low but scans are slow | Network, source, S3 or split limits, or a blocked stage | Check the baseline network speed, request errors, splits and blocked time before choosing hardware. |
| CPU stays high after moving to network-optimized workers | CPU was already the limit, or it's the next limit | Compare CPU and network separately. Improve the query or test more cores. |
| Only one worker runs out of memory | Skew, a broadcast copy, uneven work or a smaller worker | Compare tasks and worker sizes. Fix the skew before buying more total memory. |
| Two supposedly similar types perform differently | Different defaults, vector width, network, cores, cache state or allocatable memory | Check each one, then repeat with controlled settings. |
| Cache hits don't speed up queries | The disk is as slow as S3, the cache is cold, or CPU is the limit | Compare disk and S3 speed, warm it up, and find the real bottleneck. |
| Pods are evicted because of disk pressure | Cache, logs or other local files filled the filesystem | Reduce the cache or separate these uses. Remember that Trino's `GB` is larger than a decimal GB. |
| Spot or instance replacement makes queries slow again | The cache on instance store was lost | Allow for a cold cache. Test recovery speed, not just warm speed. |
| Workers are idle while the coordinator is busy | The coordinator or a metadata service is limiting the queries | Check planning, scheduling and metadata before adding workers. |

## Debugging

### A safe order for finding the limit

1. **Choose one slow period and one query.** Record the time, instance types, worker count, concurrent queries and whether caches were warm. Compare with a good run if you have one.
2. **Check the query's state and stages.** Queueing, planning or a blocked stage may point to something other than worker hardware. Use the steps in [[01 - How Trino Works]].
3. **Compare tasks and workers.** If one worker differs, check for skew, a different instance type, or a problem on that worker.
4. **Look at all resources over the same time.** Check CPU and throttling, the memory pool, heap after GC, container memory, inbound and outbound traffic, network limits, S3 request errors and disk waits.
5. **Check the limits that apply.** For burst types, compare **sustained** traffic with the baseline. For EBS, check the volume and the instance.
6. **Estimate the lower bound** using physical bytes and CPU seconds measured on the same instance type. If it is much lower than the real time, look for stages that wait on each other, skew, queueing or source delays.
7. **Change one thing and repeat.** The bottleneck can move after you fix the first one.

### Signals on AWS

| Signal | What it can tell you | Limits |
|---|---|---|
| EC2 `NetworkIn` and `NetworkOut` (CloudWatch, the AWS monitoring service) | Traffic per instance. For a `Sum` in bytes over a period, Gbps = `Sum × 8 / seconds / 1,000,000,000` | Five-minute data can hide short peaks. Compare each direction with the baseline separately. |
| `bw_in_allowance_exceeded` and `bw_out_allowance_exceeded` (from ENA, the Elastic Network Adapter) | Packets queued or dropped because traffic exceeded the instance's bandwidth limit in that direction | They're running totals, so look at how much they increase. A rise can come from a short peak. |
| `pps_allowance_exceeded` (ENA) | The instance exceeded its packets-per-second limit | You can hit this before the bandwidth limit. |
| `conntrack_allowance_exceeded` (ENA) | The instance exceeded its tracked-connection limit | Check many short connections and how connections are tracked. |
| `linklocal_allowance_exceeded` (ENA) | Too much traffic to local AWS services, such as DNS or instance metadata | Find which local requests are causing it. |
| `InstanceEBSThroughputExceededCheck` and `InstanceEBSIOPSExceededCheck` | A `1` means that an application tried to go over the **instance's** EBS limit within the last minute | `0` doesn't rule out a **volume** limit. These metrics are for attached volumes on Nitro instances that aren't bare metal. |
| `EBSByteBalance%` and `EBSIOBalance%` | EBS burst credits that are left | Only for some instance sizes up to 4xlarge, with basic monitoring. They don't show network credits. |
| S3 5xx metrics and 503 errors | Possible S3 throttling | Other server errors are 5xx too. Check the error code and which names the requests use. |

To read the ENA counters on a Kubernetes node, find its real network interface first. This is an example command, and the interface name can be different:

```text
ethtool -S eth0 | grep allowance_exceeded
```

Use the node's own interface, not the pod's `eth0`. It can have several network interfaces, so check them all. Compare the counters before and after the slow period. A nonzero total may have come from an earlier event.

### Check what Trino sees

1. Find the startup line that begins with `Detected SIMD Support for architecture=` on each type. Record `vectorBitWidth`. A value below 256 means that vectorized Parquet decoding is off. The list at the end of this line describes support for exchange data. It doesn't tell you whether Parquet vectorized decoding is on.
2. Check the startup configuration on every server for `task.concurrency`, `task.max-writer-count`, `task.max-worker-threads` and the memory limits. Don't guess them from the instance name.
3. Compare the running container's CPU and memory limits with its JVM settings. Check which CPU and memory values the JVM is using.
4. Compare real Kubernetes Capacity, Allocatable and DaemonSet requests. Don't compare a pod request with the advertised instance memory.
5. Check that the cache or spill path in the pod is on the disk you meant to use, and not on the container's root filesystem.

Trino metrics, alerts and more troubleshooting steps are covered in [[14 - Monitoring and Troubleshooting]].

### Where documentation and code differ in 484

The rest of this file follows the documentation. Documentation paths are under `docs/src/main/sphinx/`, and code paths are under `core/trino-main/src/main/java/io/trino/`. [[02 - Memory, the JVM and Spill]] covers more differences in the memory settings.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| `task.concurrency` default | The node's physical CPU count, from 2 to 32. The value must be a power of two. (`admin/properties-task.md`) | It rounds up to a power of two. On 64-bit x86 Linux, it counts unique `physical id` and `core id` pairs in `/proc/cpuinfo`. If there are none, it uses the JVM's available processors. It always uses the JVM's count on other platforms, including Arm. It never uses more processors than the JVM sees. (`util/MachineInfo.java`, `execution/TaskManagerConfig.java`) | Without a CPU limit, the two agree for every size in this file except 12xlarge Intel types, where the docs give 24 and the code uses 32. A CPU limit can lower the code's value. Set a power of two explicitly. |
| `task.max-writer-count` default | The node's physical CPU count, from 2 to 64 (`admin/properties-task.md`) | It doubles the same processor count, rounds up to a power of two and keeps the result between 2 and 64. (`execution/TaskManagerConfig.java`) | Without a CPU limit, the 4xlarge types with 8 cores get 16 instead of 8. Those with 16 cores get 32 instead of 16. Writes can use more memory and create more files than you planned for. |
| `task.max-worker-threads` default | 2 × node CPUs (`admin/properties-task.md`) | 2 × the processors available to the JVM (`execution/TaskManagerConfig.java`) | They match without a CPU limit. With one, the code can use fewer threads. |
| `task.concurrency` with fault-tolerant execution | `8` in fault-tolerant execution mode, without naming a retry policy (`admin/properties-task.md`) | `8` only with `retry-policy=TASK` (`server/ServerMainModule.java`) | With `QUERY` retries, the code keeps the normal default. Set it explicitly. |
| Busy preferred workers for cached files | The split and its caching move to a less busy worker (`object-storage/file-system-cache.md`). | With the default `uniform` scheduler, splits **wait** if their preferred workers are active but full. They use other workers only when none of the preferred ones can be selected, for example after they leave. (`execution/scheduler/UniformNodeSelector.java`) | A few busy workers can slow a scan while others have room. There may also be fewer cached copies than the docs suggest. Check the queue on each worker before adding more workers. |
| Per-node query limit plus headroom | The sum must be **less than** the heap (`admin/properties-resource-management.md`). | Startup fails only if the sum is larger, so it also accepts a sum equal to the heap (`memory/LocalMemoryManager.java`). | Keep the sum below the heap, even if Trino starts. |

## Checklist

- [ ] I identified the bottleneck at a real peak before choosing hardware.
- [ ] I used compressed physical bytes, and CPU seconds measured on this exact type.
- [ ] I counted S3 reads and incoming exchange data together, and checked each direction.
- [ ] I planned around baseline network and EBS limits, not burst speeds.
- [ ] I checked both the EBS volume and instance limits.
- [ ] I checked the number of threads per core for the exact instance type.
- [ ] I know the real task settings on the coordinator and every type of worker, including `task.max-writer-count`.
- [ ] I compared CPU types with repeatable tests, not CPU percentages or instance names.
- [ ] I checked the vector width in the startup log, and didn't treat it as a speed ranking.
- [ ] Every image, plugin, sidecar and DaemonSet supports the architecture I chose.
- [ ] I used real Allocatable memory, then left room for DaemonSets and spare space.
- [ ] I left container memory outside the heap, and checked headroom and both query limits.
- [ ] I checked skew and per-worker memory, not just the cluster total.
- [ ] I tested the load that must keep running after losing a worker.
- [ ] Data on instance store can be lost, and its size limits use the correct units.
- [ ] The coordinator is dedicated, on an On-Demand node, and tested at peak concurrency.
- [ ] S3 traffic uses the planned route and buckets are in the same Region.
- [ ] I compared the cost of finished work, including idle time and failures.

## Sources

All online sources were read on **2026-12-01**. AWS pages and repository `main` branches can change later.

**Trino 484** (paths are in the Trino repository at tag `484`):

- Task defaults: `docs/src/main/sphinx/admin/properties-task.md`. How the code calculates them: `core/trino-main/src/main/java/io/trino/execution/TaskManagerConfig.java`, `core/trino-main/src/main/java/io/trino/util/MachineInfo.java` and `core/trino-main/src/main/java/io/trino/server/ServerMainModule.java`.
- Vector support: `core/trino-main/src/main/java/io/trino/simd/BlockEncodingSimdSupport.java`, `lib/trino-parquet/src/main/java/io/trino/parquet/reader/ColumnReaderFactory.java`, `lib/trino-parquet/src/main/java/io/trino/parquet/ParquetReaderOptions.java`, `plugin/trino-hive/src/main/java/io/trino/plugin/hive/parquet/ParquetReaderConfig.java` and `core/trino-main/src/main/java/io/trino/FeaturesConfig.java`.
- Memory: `core/trino-main/src/main/java/io/trino/memory/NodeMemoryConfig.java`, `MemoryManagerConfig.java` and `LocalMemoryManager.java` in the same folder.
- Supported architectures and Docker: `core/trino-main/src/main/java/io/trino/server/TrinoSystemRequirements.java`, `core/docker/build.sh` and `core/docker/default/etc/jvm.config`.
- Cache-preferred split placement: `core/trino-main/src/main/java/io/trino/execution/scheduler/UniformNodeSelector.java`.
- S3: `S3FileSystemConfig.java` and `S3FileSystemLoader.java` in `lib/trino-filesystem-s3/src/main/java/io/trino/filesystem/s3/`.
- Documentation, under `docs/src/main/sphinx/`: `installation/deployment.md`, `admin/properties-task.md`, `admin/properties-resource-management.md`, `admin/spill.md`, `admin/properties-spilling.md`, `object-storage/file-system-cache.md` and `object-storage/file-system-s3.md`.
- Facts about placement, exchanges, client protocols and dedicated coordinators come from [[01 - How Trino Works]], which lists its own sources.
- Units: the Airlift units library's `DataSize.java` on its `master` branch, not pinned to Trino's version: [source](https://raw.githubusercontent.com/airlift/units/master/src/main/java/io/airlift/units/DataSize.java).

**Helm chart `trino-1.45.0`:** `charts/trino/values.yaml`, `templates/configmap-worker.yaml` and `templates/configmap-coordinator.yaml`, with the template files under `charts/trino/`.

**AWS specifications and limits:**

- Cores, threads, network, EBS and instance store, by family: [general purpose](https://docs.aws.amazon.com/ec2/latest/instancetypes/gp.html), [compute optimized](https://docs.aws.amazon.com/ec2/latest/instancetypes/co.html), [memory optimized](https://docs.aws.amazon.com/ec2/latest/instancetypes/mo.html) and [storage optimized](https://docs.aws.amazon.com/ec2/latest/instancetypes/so.html).
- [EC2 network bandwidth](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-network-bandwidth.html), [bandwidth weighting](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configure-bandwidth-weighting.html) and [ENA metrics](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/monitoring-network-performance-ena.html).
- [CPU options](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-optimize-cpu.html) and [EC2 CloudWatch metrics](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/viewing_metrics_with_cloudwatch.html).
- [EBS optimization](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-optimization.html) and [gp3 volumes](https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html).
- [Instance store data persistence](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-store-lifetime.html), [SSD instance store](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ssd-instance-store.html) and [instance store volumes](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-store-volumes.html).
- S3: [performance overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html), [guidelines](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance-guidelines.html), [design patterns](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance-design-patterns.html) and [gateway endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html).

**EKS, Kubernetes, Java and Graviton:**

- [Choosing an EKS instance type](https://docs.aws.amazon.com/eks/latest/userguide/choosing-instance-type.html) and [Kubernetes resource reservations](https://kubernetes.io/docs/tasks/administer-cluster/reserve-compute-resources/).
- `nodeadm` source on the `main` branch: [kubelet reservations](https://raw.githubusercontent.com/awslabs/amazon-eks-ami/main/nodeadm/internal/kubelet/config.go) and [max pods](https://raw.githubusercontent.com/awslabs/amazon-eks-ami/main/nodeadm/internal/kubelet/eni_max_pods.go). The latest commit on `main` when checked was `2ddf2e035b386872c935d3af3f02615f00842339`.
- [JDK-8281181](https://bugs.openjdk.org/browse/JDK-8281181): the JVM no longer uses CPU shares when it counts processors (fix version 19, with later backports).
- AWS Graviton guide on its `main` branch: [processor features and vector widths](https://raw.githubusercontent.com/aws/aws-graviton-getting-started/main/README.md), [Java](https://raw.githubusercontent.com/aws/aws-graviton-getting-started/main/java.md), [performance runbook](https://raw.githubusercontent.com/aws/aws-graviton-getting-started/main/perfrunbook/README.md) and [defining a benchmark](https://raw.githubusercontent.com/aws/aws-graviton-getting-started/main/perfrunbook/defining_your_benchmark.md).

Calculations labelled illustrative are not AWS or Trino benchmarks. Their inputs are listed with each example.

## Self-check questions

1. A 10-worker r8g.4xlarge cluster does a short scan at almost 15 Gbps per worker. Why shouldn't you use that speed for sizing?
2. With no CPU limit, what is the documented default `task.concurrency` on r8i.4xlarge, r8a.4xlarge and r8g.4xlarge? Why is "x86 is 8 and Arm is 16" wrong?
3. Graviton4 is newer than Graviton3. What does Trino's Parquet check suggest about vectorized decoding on each? Does this tell you which one is faster?
4. In Example 1, why is the memory pool only 65.8 GiB on a 128 GiB instance?
5. A gp3 volume is set to 1,000 MiB/s on an r8g.4xlarge. Why might it not sustain that speed?
6. In Example 3, why doesn't moving to r8gn help Case A, when it helps Case B so much?
7. Why does Example 6 use `700GB` for the cache instead of `800GB`, when 855 GB of space is available?
8. In Example 8, why can the option with the highest hourly price be the cheapest for a batch, but not for an always-on cluster?

> [!success]- Answers
> 1. 15 Gbps is the burst limit. Bursting is best effort, and it is limited by credits. The sustained baseline is 7.5 Gbps per worker, shared by S3 reads and incoming exchange data.
> 2. The defaults are 8, 16 and 16. r8i and r8a are both x86, but r8i has two threads per core and r8a has one. The documented default is the number of physical CPUs, from 2 to 32. r8g also has one thread per core, so its 16 vCPUs are 16 cores.
> 3. Trino's comment says that Graviton3 passes the 256-bit check. AWS lists 128-bit vectors for Graviton4, so vectorized Parquet decoding should be off there. That's an inference, so check `vectorBitWidth` in the startup log. It doesn't tell you which is faster, because the chips differ in other ways. Test your workload.
> 4. Some memory isn't visible to Linux. Kubernetes, DaemonSets, spare space, memory outside the heap and heap headroom also need some. The remaining heap is the memory pool.
> 5. The instance has its own EBS limit. Its sustained limit is 625 MB/s, which is lower than the volume's speed of about 1,049 MB/s. It can go above that only while it has EBS burst available.
> 6. In Case A, CPU sets the 214-second estimate, so faster networking doesn't change it. In Case B, the network is the limit until r8gn makes CPU the limit.
> 7. Trino's GB means GiB. `800GB` is about 859 decimal GB, which is more than the 855 GB available. `700GB` is about 752 decimal GB and leaves some free space.
> 8. It can finish the batch fast enough to cost less in total if it then shuts down. An always-on cluster costs the same each hour even when it is idle, so faster queries save money only if you can use fewer or cheaper nodes, or fit in more useful work.

**Next:** [[04 - Deploying Trino on EKS]]
