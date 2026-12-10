#kafka #hardware

# Hardware and Sizing on AWS

> [!abstract] What you will learn
> - The five budgets that size a Kafka broker (network in, network out, disk throughput, disk capacity, memory) and the formulas that fill each one from your traffic.
> - How EC2 network bandwidth really works: baseline versus burst, network I/O credits, the per-flow limit, and why you size for the baseline.
> - EBS volume limits (gp3, gp3a, io2, st1) and the separate per-instance EBS limits that often cap a broker first.
> - What instance store gives you, what happens to it when an instance stops or is replaced, and what that means for a broker on EKS.
> - How replication and consumers create cross-AZ traffic, the cost formula, and how rack awareness and follower fetching shrink it.
> - How to size controllers, how to think about partitions per broker, and how to compare Graviton and x86 instances fairly.
> - Seven worked sizing examples with all arithmetic shown, plus starting points, failure modes and the metrics that prove a limit is being hit.

## Summary

Kafka is usually limited by network and disk throughput, not by CPU. On AWS, every one of those limits is a published number per instance type and per volume type, and several of them have two values: a baseline you can hold forever and a burst you can hold for minutes. Sizing a Kafka cluster on AWS is mostly arithmetic: work out the bytes per second each broker must receive, send, write and keep, then pick instances and volumes whose baseline numbers cover that with headroom for a broker being down.

The traffic model from [[01 - How Kafka Works]] drives everything. With producer ingress W, replication factor RF, N brokers and F consumer groups that each read everything, each broker receives about W × RF / N and sends about W × (RF − 1 + F) / N. Each broker writes W × RF / N to disk and stores W × retention × RF / N bytes.

The AWS facts that matter most, all from AWS pages read on 2026-12-10:

- Instances of 16 vCPUs or fewer usually have a baseline network bandwidth and can burst above it with network I/O credits, "typically from 5 to 60 minutes". Burst is best effort. A broker sized on the burst number will fail in production after it passes a short load test.
- Each instance also has an EBS bandwidth limit, separate from its network limit. Many sizes can run at their EBS maximum "for 30 minutes at least once every 24 hours" and then fall back to a baseline. A fast gp3 volume on a small instance is capped by the instance.
- gp3 volumes give 3,000 IOPS and 125 MiB/s included, can be provisioned up to 80,000 IOPS and 2,000 MiB/s, and do not burst.
- Instance store data survives a reboot but not a stop, hibernation, termination or instance retirement. On EKS, a node group upgrade terminates nodes, so a broker on instance store comes back empty and must copy all its data again.
- Cross-AZ traffic between EC2 instances and network interfaces is charged per GB in each direction; traffic inside one AZ is free. Replication with rack awareness crosses AZs by design; consumer traffic does not have to.

Strimzi on EKS turns these into a few settings: the rack label (`spec.kafka.rack`), the storage class and size per node pool, container memory that leaves room for the page cache, and Cruise Control's broker capacity. [[06 - Kafka on Kubernetes with Strimzi]] covers those resources in depth; this file gives the numbers to put in them.

## Words used in this file

The terms from the glossary in [[01 - How Kafka Works]] keep their meaning here (broker, controller, replica, RF, ISR, leader, follower, rack, page cache, and so on). This file adds these:

| Term | Meaning in this file |
|---|---|
| AWS, EC2, EKS | Amazon Web Services; Elastic Compute Cloud, its virtual machine service (an "instance" is one virtual machine); Elastic Kubernetes Service, its managed Kubernetes. |
| AZ (availability zone) | One isolated location inside an AWS Region. On EKS, a broker's rack is its AZ. |
| EBS (Elastic Block Store) | Network-attached block volumes. A volume lives in one AZ and survives the instance. |
| Instance store | Disks physically attached to the host. Free with the instance, fast, and erased when the instance stops or is terminated. |
| IOPS | Input/output operations per second: how many separate reads or writes a disk serves per second. |
| Throughput | Bytes per second. AWS gives volume throughput in MiB/s and instance EBS throughput in MB/s. |
| vCPU | A virtual CPU as EC2 counts it. On the Intel instances below, one vCPU is one hardware thread (2 per core); on the Graviton instances below, one vCPU is one core. |
| Graviton | AWS's own Arm-based processors (arm64), used in instance types with a `g` after the generation number, such as `m8g`. |
| Baseline bandwidth | The network or EBS rate an instance can sustain indefinitely. |
| Burst bandwidth | A higher rate an instance can reach for a limited time while it has credits, on a best-effort basis. |
| Network I/O credits | The allowance that funds network burst. Earned while traffic is below baseline; separate buckets for inbound and outbound. |
| ENA (Elastic Network Adapter) | The network device of current EC2 instances. Its driver counts packets that were queued or dropped because an instance limit was exceeded. |
| Cross-AZ traffic | Bytes sent between instances in different AZs of the same Region. Billed. |
| Follower fetching | A consumer reading from a replica in its own AZ instead of from the leader (`replica.selector.class` on brokers plus `client.rack` on clients). |
| JBOD | "Just a bunch of disks": several separate data volumes per broker instead of one. Strimzi's `jbod` storage type. |

Units matter in every calculation below. 1 Gbps = 1,000,000,000 bits per second = 125 MB/s (megabytes of 1,000,000 bytes). 1 MiB/s = 1,048,576 bytes per second = 1.048576 MB/s. A TB is 10¹² bytes and a TiB is 2⁴⁰ bytes. AWS uses Gbps for network, MB/s for instance EBS throughput, and MiB/s for volume throughput, so convert before comparing.

## The sizing model

### Five budgets per broker

A broker spends five resources that you can compute in advance, plus CPU, which you measure.

| Budget | What uses it | Formula per broker (even spread) |
|---|---|---|
| Network in | Producer writes to leaders, plus replication into followers | W × RF / N |
| Network out | Replication out of leaders, plus consumer reads | W × (RF − 1 + F) / N |
| Disk write | Every replica is written locally | W × RF / N |
| Disk capacity | Every replica is kept until retention removes it | W × retention seconds × RF / N, divided by the target fill (for example 0.7) |
| Memory for page cache | Recent data that consumers and followers read without touching disk | At least W × RF / N × 30 s (documented floor), more for slow consumers |

Symbols: W is producer ingress in MB/s across the cluster, measured as bytes on the wire. With the default topic setting `compression.type=producer`, Kafka stores batches as the producer compressed them, so W after compression is also what lands on disk ([[02 - Producers]]). RF is the replication factor. F is the number of consumer groups that each read the full stream; a group reading half the topics counts as 0.5. N is the number of brokers.

These formulas assume leaders and replicas are spread evenly. They are the same as the "pattern to remember" in [[01 - How Kafka Works]]. The memory floor comes from the docs: "You can do a back-of-the-envelope estimate of memory needs by assuming you want to be able to buffer for 30 seconds and compute your memory need as write_throughput*30" (**Documented**: `docs/operations/hardware-and-os.md`).

Disk reads are not in the table. When consumers and followers keep up, they read recent data from the page cache, and the design doc says you then see "no read activity on the disks whatsoever" (`docs/design/design.md`, "Efficiency"). Disk reads appear when a consumer is far behind, when a new or empty replica copies history, and when you replay from the beginning. Leave disk headroom for them.

### Plan for a broker being down

A broker is down during every rolling restart, node drain and upgrade ([[07 - Operations and Upgrades]]). While it is down, the others carry its work. With N_alive = N − 1 brokers, use RF_eff = min(RF, N_alive) in the formulas, because a partition cannot have more live replicas than live brokers:

- Network in per broker = W × RF_eff / N_alive
- Network out per broker = W × (RF_eff − 1 + F) / N_alive
- Disk write per broker = W × RF_eff / N_alive

**Rule of thumb:** keep each budget at or below about 70% of the instance's baseline with one broker down. The remaining 30% absorbs uneven partition sizes, consumers catching up, replicas catching up after the restart, and Cruise Control moving data. Test it by running the planned load with one broker stopped and watching the AWS limit counters in [Debugging](#debugging).

### Where TLS and compression fit

TLS (Transport Layer Security) does not change the byte counts much, but it costs CPU and stops zero-copy transfers from the page cache ([[01 - How Kafka Works]]). Compression lowers W for every budget at once, at a CPU cost on producers and a smaller one on brokers. Measure W after compression from the broker metric `BytesInPerSec` rather than estimating it from record sizes.

## Network on EC2

### Baseline and burst

The EC2 documentation sets out the rules (read 2026-12-10, "Amazon EC2 instance network bandwidth"):

- "Instance bandwidth specifications apply to both inbound and outbound traffic for the instance." An instance listed at 10 Gbps can receive 10 Gbps and send 10 Gbps at the same time. So compare the larger of your in and out rates with the limit, not their sum.
- "Typically, instances with 16 vCPUs or fewer (size 4xlarge and smaller) are documented as having 'up to' a specified bandwidth ... These instances have a baseline bandwidth. To meet additional demand, they can use a network I/O credit mechanism to burst beyond their baseline bandwidth. Instances can use burst bandwidth for a limited time, typically from 5 to 60 minutes, depending on the instance size."
- "Instance burst is on a best effort basis, even when the instance has credits available, as burst bandwidth is a shared resource." An instance gets the maximum credits at launch, earns credits only while it runs below baseline, earns none while stopped, and keeps "separate network I/O credit buckets for inbound and outbound traffic".
- Instances can miss their bandwidth "if they exceed network allowances at the instance level, such as packet per second or number of tracked connections."

A broker's traffic is steady, not spiky. A burst credit balance therefore lasts only as long as the first busy period, and a cluster sized on burst numbers runs fine for minutes and then slows. **Rule of thumb:** size every broker on the baseline number and treat burst as a bonus for catch-up.

### Per-flow limits

The same page limits single flows: "When instances are not in the same cluster placement group, bandwidth for single-flow traffic is limited to 5 Gbps." A flow is one TCP or UDP connection (one "5-tuple"). Traffic through an internet gateway is limited to 5 Gbps for instances with fewer than 32 vCPUs.

This matters for replication. Each replica fetcher thread opens its own connection to each source broker (`core/src/main/scala/kafka/server/BrokerBlockingSender.scala` creates one `NetworkClient` per source broker and fetcher id), and `num.replica.fetchers` defaults to 1 per source broker (`ReplicationConfigs.java`). So by default all replication from broker A to broker B is one TCP flow, capped at 5 Gbps (625 MB/s) between brokers in different AZs. **Rule of thumb:** this only bites on large instances or when an empty broker copies its whole history; if `ReplicationBytesInPerSec` on a rebuilding broker flattens near 625 MB/s per source broker, raising `num.replica.fetchers` adds flows. The docs warn that more fetchers cost "higher CPU and memory utilization".

### Bandwidth weighting on newer families

Some newer families (M8a, M8g, M8gd, M8i, M8id, M8i-flex, M9g, M9gd and the matching C and R families) let you move baseline bandwidth between networking and EBS. The page says "the baseline bandwidth available for the selected option increases, and the baseline bandwidth for the remaining option is reduced by the same absolute amount", and PPS (packets per second) and IOPS limits do not change (read 2026-12-10, "EC2 instance bandwidth weighting configuration"). For m8g.2xlarge the table lists:

| Weighting | Network baseline / burst (Gbps) | EBS baseline / burst (Gbps) |
|---|---|---|
| `default` | 3.75 / 15.0 | 2.5 / 10.0 |
| `vpc-1` (favour network) | 4.688 / 15.0 | 1.562 / 6.25 |
| `ebs-1` (favour EBS) | 3.125 / 12.5 | 3.125 / 10.0 |

A broker needs both, so the default is the usual choice. **Rule of thumb:** only change it after the arithmetic shows one budget near its limit while the other has room.

## Storage on AWS: EBS and instance store

### EBS volume types for Kafka

From "Amazon EBS volume types" and "General Purpose SSD volumes" (read 2026-12-10). SSD means solid-state drive and HDD hard disk drive.

| Type | Size | Performance | Burst? | Fit for Kafka data |
|---|---|---|---|---|
| gp3 | 1 GiB to 64 TiB | 3,000 IOPS and 125 MiB/s included; up to 80,000 IOPS (500 IOPS per GiB) and 2,000 MiB/s (0.25 MiB/s per provisioned IOPS) for extra cost | No: "They can indefinitely sustain their full provisioned IOPS and throughput performance." | **Rule of thumb:** the default choice. Throughput is set independently of size. |
| gp3a | Same as gp3 | Same limits; minimum 1,000 IOPS and 125 MiB/s, provisioned and billed separately | No | Billed for used storage, not provisioned size, when the operating system issues TRIM (a command that tells the disk which blocks are free). Worth evaluating for large broker volumes kept part-empty for headroom; see the warning below. |
| gp2 | 1 GiB to 16 TiB | 3 IOPS per GiB, 100 to 16,000; 128 to 250 MiB/s depending on size | Yes, small volumes burst to 3,000 IOPS on credits | Older. gp3 replaces it. |
| io2 / io2a | 4 GiB to 64 TiB | Up to 256,000 IOPS and 4,000 MiB/s on Nitro-based instances | No | For very latency-sensitive brokers. Kafka's large sequential writes rarely need its IOPS. |
| st1 (Throughput Optimized HDD) | 125 GiB to 16 TiB | Baseline 40 MiB/s per TiB, burst 250 MiB/s per TiB, both capped at 500 MiB/s | Yes, a throughput credit bucket | Cheap per GiB. Baseline is low on small volumes, and it is designed for "large, sequential I/O". **Rule of thumb:** only for large volumes with modest write rates, after a test with many partitions writing at once. |

Two details from "Amazon EBS I/O characteristics and monitoring" (read 2026-12-10) affect how Kafka's writes count:

- "I/O size is capped at 256 KiB for SSD volumes and 1,024 KiB for HDD volumes." Sequential small writes are merged up to that size; random ones are counted separately.
- "For maximum consistency, a volume must maintain an average queue depth (rounded to the nearest whole number) of one for every 1,000 provisioned IOPS in a minute."

Kafka appends to many segment files at once (one per partition replica), so its writes are sequential per file but interleaved across files. **Rule of thumb:** on gp3 the throughput limit (MiB/s), not IOPS, is usually the one Kafka reaches first. Check by dividing `VolumeWriteBytes` by `VolumeWriteOps` in CloudWatch to get the average write size, which the same AWS page suggests for HDD volumes.

> [!warning] gp3a bills by used blocks only after TRIM
> AWS says gp3a stops billing for deleted data "When you delete data and your operating system issues TRIM". Kafka deletes whole segment files at retention time ([[04 - Storage and Retention]]), but whether the node issues TRIM depends on the filesystem mount options or a periodic `fstrim`, which this file has not verified for EKS node images. Check the CloudWatch metric `VolumeConsumedBytes` that AWS names for gp3a before relying on the saving.

### Per-instance EBS limits

Every EBS-optimized instance has its own EBS bandwidth, separate from network bandwidth: "An instance's EBS performance is bounded by the instance type's performance limits, or the aggregated performance of its attached volumes, whichever is smaller" (read 2026-12-10, "Amazon EBS-optimized instance types"). Many smaller sizes carry a footnote: they "can support maximum performance for 30 minutes at least once every 24 hours, after which they revert to their baseline performance."

So two numbers cap a broker's disk: the sum of its volumes' provisioned throughput, and the instance's EBS baseline. Provisioning gp3 above the instance baseline only helps in 30-minute bursts. AWS's own advice: "choose an instance type that provides more dedicated Amazon EBS throughput than your application needs".

Each EBS volume "and instance must be in the same Availability Zone" (read 2026-12-10, "Amazon EBS volumes"). On EKS this pins a broker pod with an EBS-backed claim to one AZ for its whole life. AWS also offers Multi-AZ gp3 and io2 volumes that copy every write to a second AZ, with write latency of "approximately the write latency of an equivalent single-AZ volume plus the network round trip". Kafka already replicates across AZs, so **Rule of thumb:** do not use Multi-AZ volumes for broker data; they add cost and write latency for protection Kafka gives you.

### Instance store

From "Instance store temporary block storage" and "Data persistence for Amazon EC2 instance store volumes" (read 2026-12-10):

- Instance store disks are "physically attached to the host computer" and "There is no additional charge to use the instance store volumes".
- "The data on an instance store volume persists even if the instance is rebooted. However, the data does not persist if the instance is stopped, hibernated, or terminated. When the instance is stopped, hibernated, or terminated, every block of the instance store volume is cryptographically erased."
- The page's event table also lists "The data does not persist" for an instance type change, a scheduled instance stop, instance retirement, simplified automatic recovery and CloudWatch action based recovery. It persists through a reboot, a system reboot and a power failure.

On EKS, nodes get replaced often. The managed node group update process "sends a termination request to the Auto Scaling Group" for each old node after draining it (read 2026-12-10, "Understand each phase of node updates"). A broker on instance store therefore comes back after every node group upgrade with an empty disk, on a new node, and must copy every partition replica it hosts from the leaders. While it copies, each of those partitions has one fewer in-sync replica, and RF 3 with `min.insync.replicas=2` has no spare.

Strimzi supports this pattern with `ephemeral` storage (an `emptyDir` volume) or with local persistent volumes; its docs warn that "Ephemeral storage is not suitable for Kafka topics with a replication factor of 1" (`documentation/modules/configuring/con-config-storage-kraft.adoc`). Strimzi says it was "tested with block storage as the primary storage type for Kafka brokers, and block storage is strongly recommended" (`documentation/modules/configuring/con-considerations-for-data-storage.adoc`).

| | EBS (gp3) | Instance store (NVMe SSD) |
|---|---|---|
| Survives pod restart on the same node | Yes | Yes |
| Survives node replacement or instance stop | Yes; the volume reattaches in the same AZ | No; the broker restarts empty |
| Pod can move to another node | Only within the volume's AZ | Yes, but it starts empty |
| Throughput cap | Volume provisioning and the instance EBS limit | The device; for example i8g.2xlarge lists 300,000 random read and 165,000 write IOPS at 4 KiB |
| Cost | Pay per GiB-month plus extra IOPS and throughput | Included in the instance price |
| Recovery after loss | Only the writes missed while down | A full copy of the broker's data over the network |

NVMe (Non-Volatile Memory Express) is the interface these local SSDs use. **Rule of thumb:** use gp3 on EKS unless you have measured that EBS cannot meet your disk budget and you have worked out the rebuild time per node replacement (Worked example 4) and accepted it.

### Filesystem and the EBS CSI driver

The Kafka docs found XFS gave better "Request Local Time" than ext4 and recommend `noatime` (`hardware-and-os.md`, "Filesystem Selection"). The EBS CSI (Container Storage Interface) driver formats new volumes as `ext4` unless the StorageClass sets `csi.storage.k8s.io/fstype: xfs`; its `type` defaults to `gp3`, and gp3 `throughput` defaults to 125 MiB/s (aws-ebs-csi-driver `docs/parameters.md` at tag v1.69.0, read 2026-12-10). The same document recommends the `WaitForFirstConsumer` binding mode so that each volume is created in the AZ where its pod is scheduled.

### Tiered storage

Tiered storage moves older segments to object storage such as Amazon S3 and keeps only recent data on broker disks, which shrinks the disk capacity budget but not the throughput budgets. It is covered in [[04 - Storage and Retention]]. For cost, the EC2 pricing page says "Data transferred directly ... between Amazon S3 ... and Amazon EC2 instances in the same AWS Region is free", and adds that services in the path, such as a NAT gateway, charge their own processing fees (read 2026-12-10, "Amazon EC2 On-Demand Pricing", "Data Transfer within the same AWS Region").

## Candidate instances (fetched specifications)

> [!info] Figures copied from the "Amazon EC2 Instance Types Guide" pages for general purpose (`gp.html`), memory optimized (`mo.html`) and storage optimized (`so.html`) instances, read 2026-12-10. They are examples, not recommendations; check the current page before buying.

| Instance | vCPU (cores × threads per core) | Memory (GiB) | Network baseline / burst (Gbps) | EBS baseline / max throughput (MB/s, 128 KiB I/O) | EBS baseline / max IOPS (16 KiB I/O) | Instance store |
|---|---|---|---|---|---|---|
| m8g.large | 2 (2 × 1) | 8 | 0.937 / 12.5 | 78.75 / 1,250 | 3,600 / 40,000 | none |
| m8g.xlarge | 4 (4 × 1) | 16 | 1.875 / 12.5 | 156.25 / 1,250 | 6,000 / 40,000 | none |
| m8g.2xlarge | 8 (8 × 1) | 32 | 3.75 / 15.0 | 312.50 / 1,250 | 12,000 / 40,000 | none |
| m8g.4xlarge | 16 (16 × 1) | 64 | 7.5 / 15.0 | 625 / 1,250 | 20,000 / 40,000 | none |
| m8g.8xlarge | 32 (32 × 1) | 128 | 15 (no burst) | 1,250 (no burst) | 40,000 | none |
| m7i.2xlarge | 8 (4 × 2) | 32 | 3.125 / 12.5 | 312.50 / 1,250 | 12,000 / 40,000 | none |
| m7i.4xlarge | 16 (8 × 2) | 64 | 6.25 / 12.5 | 625 / 1,250 | 20,000 / 40,000 | none |
| m8i.2xlarge | 8 (4 × 2) | 32 | 3.75 / 15.0 | 312.50 / 1,250 | 12,000 / 40,000 | none |
| r8g.2xlarge | 8 (8 × 1) | 64 | 3.75 / 15.0 | 312.50 / 1,250 | 12,000 / 40,000 | none |
| r8g.4xlarge | 16 (16 × 1) | 128 | 7.5 / 15.0 | 625 / 1,250 | 20,000 / 40,000 | none |
| i8g.2xlarge | 8 (8 × 1) | 64 | 4.688 / 12.0 | 312.50 / 1,250 | 10,000 / 40,000 | 1 × 1,875 GB NVMe SSD |
| i4i.2xlarge | 8 (4 × 2) | 64 | 4.687 / 12.0 | 312.50 / 1,250 | 10,000 / 40,000 | 1 × 1,875 GB NVMe SSD |
| i7ie.2xlarge | 8 (4 × 2) | 64 | 8.333 / 25.0 | 312.50 / 1,250 | 10,000 / 40,000 | 2 × 2,500 GB NVMe SSD |

Processors as listed: m8g, r8g and i8g use AWS Graviton4; m7i uses Intel Xeon Sapphire Rapids; m8i Intel Xeon Granite Rapids; i4i Intel Xeon Ice Lake; i7ie Intel Emerald Rapids. Where two numbers appear, the instance has a baseline and can burst: network on a best-effort credit basis, EBS for 30 minutes at least once every 24 hours.

Three things stand out. First, at the same size, network baselines differ between families (3.125 Gbps for m7i.2xlarge, 3.75 Gbps for m8g.2xlarge and m8i.2xlarge). Second, "8 vCPU" means 8 cores on Graviton and 4 cores with 2 threads each on these Intel types. Third, the EBS baseline (312.5 MB/s at 2xlarge) is lower than the network baseline (468.75 MB/s for 3.75 Gbps), so for write-heavy brokers on EBS the instance's EBS limit often binds first.

You can also read baseline bandwidth with `aws ec2 describe-instance-types` and the field `NetworkInfo.NetworkCards[0].BaselineBandwidthInGbps`, as the AWS page shows; it notes "The Amazon EC2 console does not display the baseline network bandwidth of an instance type."

## CPU, Graviton and how to compare fairly

### What uses CPU in a broker

From [[01 - How Kafka Works]]: request handling, CRC checks, decompressing batches to validate them, recompressing when the topic codec differs from the producer's, TLS encryption, and the log cleaner for compacted topics. Without TLS and with `compression.type=producer` on topics, brokers often have spare CPU while network or disk is the limit. With TLS on every listener, CPU rises. Watch `RequestHandlerAvgIdlePercent` and `NetworkProcessorAvgIdlePercent` ("ideally > 0.3", `docs/operations/monitoring.md`).

Avoid burstable T instances for brokers and controllers. The instance types guide describes them as types "that provide a baseline CPU performance with the ability to burst beyond their baseline at any time using CPU credits". **Rule of thumb:** a broker or controller that runs out of CPU credits can miss its 2-second heartbeat often enough to hit the 9-second session timeout and be fenced ([[01 - How Kafka Works]]); steady-state services should not depend on credits.

### Graviton versus x86: no general answer

This file makes no claim that one processor runs Kafka faster. AWS says Graviton is "designed to deliver the best price performance for your cloud workloads" (read 2026-12-10, aws.amazon.com/ec2/graviton); that is a vendor claim about workloads in general, not a Kafka benchmark. The fetched tables show only that the families differ in core counts, threads per core and network baselines at the same size, which is why naive "same size" comparisons mislead.

How to compare two instance types fairly for your workload:

1. **Fix the software.** Same Kafka version (4.3.2 here), same JDK (Java Development Kit) build for each architecture, same JVM flags, same Strimzi version, same broker and topic settings.
2. **Fix the workload.** Same record sizes, producer batching and `linger.ms`, compression codec, `acks`, TLS on or off, partition count, RF and consumer fan-out ([[02 - Producers]]).
3. **Fix the storage and network.** Same EBS type and provisioned throughput, and either the same network baseline or results normalised by it. Otherwise you compare network limits, not CPUs.
4. **Run past every burst.** Run each test for longer than 60 minutes of steady load, or on sizes without burst, so network credits (5 to 60 minutes) and EBS burst (30 minutes) are spent.
5. **Measure at a latency target.** Find the highest steady MB/s each type sustains while produce p99 latency stays under your target, and record CPU use at that rate. `bin/kafka-producer-perf-test.sh` and `bin/kafka-consumer-perf-test.sh` ship with Kafka 4.3.2.
6. **Divide by price.** Cost per sustained MB/s = hourly price ÷ sustained MB/s, using the current On-Demand or Savings Plan price for each type.
7. **Repeat.** Run each test at least three times on fresh instances, report the spread, and treat differences smaller than the spread as no difference.
8. **Check the whole stack runs on arm64.** Strimzi's changelog added multi-arch images for AMD64 and ARM64 in 0.27.0 and called AArch64 support "experimental" at that time (`src/strimzi/CHANGELOG.md`, 0.27.0). Every Connect plugin you add to an image ([[11 - Running Connect]]) must also work on arm64, especially plugins that bundle native libraries.

> [!question] Verify against current documentation
> The pinned Strimzi 1.3.1 sources do not state whether arm64 images are still considered experimental. Check the current Strimzi release notes before running production brokers on Graviton.

## Memory

A broker's memory has two parts: the JVM heap and the page cache. The heap stays modest; the page cache should be as large as you can afford ([[01 - How Kafka Works]]).

Strimzi sets the heap for you when you set container memory and no `-Xmx`: for Kafka nodes, 50% of the available memory up to a maximum of 5 GB; for Kafka Connect, 75% with no maximum (`documentation/modules/con-common-configuration-properties.adoc`, "Default heap settings for components"; the code uses 5 GiB, see [Where documentation and code differ](#where-documentation-and-code-differ)). The same page warns: "Containers performing lots of disk I/O, such as Kafka broker containers, require available memory for use as an operating system page cache. For such containers, the requested memory should be significantly higher than the memory used by the JVM."

How much page cache? The documented floor is 30 seconds of writes. **Rule of thumb:** size for the longest consumer delay you want served from memory. Page cache seconds ≈ cache bytes ÷ disk write rate per broker. A consumer that falls further behind than that reads from disk, which uses the disk throughput budget and can slow writes.

## Controllers

The Kafka docs: "The Kafka controllers store all the metadata for the cluster in memory and on disk. We believe that for a typical Kafka cluster 5GB of main memory and 5GB of disk space on the metadata log director is sufficient" (**Documented**: `docs/operations/kraft.md`, "Deploying Considerations"). The same section says to use dedicated controllers and "3 or more controllers", with 2N + 1 controllers to survive N failures.

On EKS with three AZs, run three controllers, one per AZ, in their own `KafkaNodePool` with `roles: [controller]` and a topology spread constraint on the zone. Controllers move little data: heartbeats and metadata. **Rule of thumb:** give them guaranteed CPU (requests equal to limits) on non-burstable nodes, because a starved controller delays heartbeats for every broker; keep them off the same nodes as busy brokers. Their storage can be a small gp3 volume: the docs' 5 GB plus headroom; gp3's included 3,000 IOPS and 125 MiB/s are far above what the metadata log needs.

## Partitions per broker

The Kafka 4.3 docs give no maximum number of partitions per broker. They do name the costs that grow with partition count:

- **File descriptors:** the broker "needs at least (number_of_partitions)*(partition_size/segment_size) to track all log segments in addition to the number of connections", and the docs recommend "at least 100000 allowed file descriptors" (`hardware-and-os.md`).
- **Memory map areas:** "each log segment uses 2 map areas", and 50,000 partitions on a broker with `vm.max_map_count` around 65535 will "likely cause broker crash with OutOfMemoryError (Map failed)" (`hardware-and-os.md`).
- **Controller metadata:** controllers keep all metadata in memory (`kraft.md`), and every partition is metadata.
- **Leader elections:** when a broker fails, every partition it led needs a new leader; the controller batches them, but more partitions still mean more work ([[01 - How Kafka Works]]).

One pinned tool does set a number: Cruise Control's `max.replicas.per.broker` defaults to 10,000 and is enforced as a hard goal ("The analyzer will enforce a hard goal that the number of replica on a broker cannot be higher than this config", `src/cruise-control/docs/wiki/User Guide/Configurations.md`; default in `AnalyzerConfig.java` line 225). It is a planning limit in a rebalancing tool, not a Kafka limit.

How many partitions a topic needs is a separate question. Within a consumer group, one partition is read by at most one consumer, and a Connect sink can run at most one task per partition ([[03 - Consumers and Groups]], [[08 - Connect Architecture]]). **Rule of thumb:** partitions per topic ≥ target MB/s ÷ the per-partition MB/s you measured for your slowest consumer; then check the per-broker totals against the costs above.

## Cross-AZ traffic and rack awareness

### Rack awareness on EKS

Set `broker.rack` to the AZ and Kafka spreads each partition's replicas across racks: "a partition will span min(#racks, replication-factor) different racks". The docs add: "it is sensible to configure an equal number of brokers per rack" (**Documented**: `docs/operations/basic-kafka-operations.md`, "Balancing replicas across racks"). In KRaft the controller places replicas with `StripedReplicaPlacer`, whose highest-priority goal is to "spread the replicas as evenly as we can across racks" (`metadata/src/main/java/org/apache/kafka/metadata/placement/StripedReplicaPlacer.java`).

Strimzi sets `broker.rack` from a node label when you configure `spec.kafka.rack` with `type: topology-label` and `topologyKey: topology.kubernetes.io/zone`. It "does not configure additional rules to distribute nodes across racks or zones", so add `topologySpreadConstraints` to each node pool (`documentation/api/io.strimzi.api.kafka.model.common.TopologyLabelRack.adoc`, `documentation/modules/configuring/proc-distributing-brokers-across-zones.adoc`). Use broker counts that are a multiple of the number of AZs.

With RF 3 across three AZs and `min.insync.replicas=2`, losing one AZ leaves two replicas of every partition, so writes continue ([[01 - How Kafka Works]], Worked example 2). With only two AZs, one AZ holds two of the three replicas of some partitions, and losing it drops those partitions below `min.insync.replicas`.

Because an EBS volume stays in its AZ, a broker pod with EBS storage can only be rescheduled to a node in the same AZ. **Rule of thumb:** keep spare node capacity, or an autoscaler that can add nodes, in every AZ; otherwise a drained broker stays Pending.

### Where cross-AZ bytes come from

Assume A AZs with clients and leaders spread evenly, and RF = A with rack awareness (one replica per AZ):

| Flow | Cross-AZ MB/s | Can you avoid it? |
|---|---|---|
| Producers to leaders | W × (A − 1) / A | Not with Kafka 4.3's producer: the producer writes to the leader, wherever it is. |
| Replication | W × (RF − 1) | No. Putting replicas in other AZs is the point. |
| Consumers reading from leaders | F × W × (A − 1) / A | Yes, with follower fetching. |
| Consumers with follower fetching | about 0 | Needs a replica in the consumer's AZ (true when RF = A). |

Follower fetching needs `replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector` on the brokers and `client.rack` on each consumer. The broker default "returns the leader" (`ReplicationConfigs.REPLICA_SELECTOR_CLASS_DOC`). The selector picks the leader if it is in the client's rack, otherwise "the most caught-up replica" in that rack, and falls back to the leader if no replica is there (`clients/src/main/java/org/apache/kafka/common/replica/RackAwareReplicaSelector.java`). Strimzi documents the same setup and warns that it "can reduce costs when running Kafka in public clouds. However, it can lead to increased latency" (`documentation/api/io.strimzi.api.kafka.model.kafka.KafkaClusterSpec.adoc`, "Consuming messages from the closest replicas"). The latency comes from followers: a follower's high watermark trails the leader's slightly, and consumers only read below it.

```properties
replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector
```

```properties
client.rack=us-east-1a
```

On Strimzi, the `rack` section of a `KafkaConnect` or `KafkaMirrorMaker2` resource sets `client.rack` for you. Other consumers must set it themselves, for example from the node's zone label.

### The cost formula

The EC2 pricing page (read 2026-12-10, "Amazon EC2 On-Demand Pricing", section "Data Transfer within the same AWS Region") says data transferred "in" to and "out" from EC2 instances and Elastic Network Interfaces "across Availability Zones in the same AWS Region is charged" per GB "in each direction", and that data "in the same Availability Zone is free". Look up the current per-GB rate in that section; this file uses a placeholder.

- Cross-AZ MB/s = W × (A − 1) / A + W × (RF − 1) + F × W × (A − 1) / A × (0 with follower fetching, 1 without)
- GB per month = cross-AZ MB/s × 2,592,000 s (30 days) ÷ 1,000
- Monthly cost = GB per month × (P_out + P_in), where P_out and P_in are the per-GB prices for the sending and receiving side. If both are the same price P_az, cost = GB per month × 2 × P_az.

These are Kafka payload bytes. TLS records, TCP/IP headers and Kafka protocol overhead add to them. **Rule of thumb:** treat the formula as a lower bound and compare it with the cost explorer line for regional data transfer after the first month.

## Connect workers, briefly

Connect workers are Kafka clients, so their traffic appears in the broker formulas: a sink connector is one more consumer group (part of F), and a source connector adds to W. Worker sizing (tasks per worker, heap, CPU) belongs to [[11 - Running Connect]]. Three AWS points apply here:

- Give the `KafkaConnect` resource a `rack` section so sink tasks fetch from their own AZ (Strimzi `KafkaClusterSpec.adoc`, as above).
- An S3 sink ([[13 - The S3 Sink in Depth]]) sends data to S3. Direct EC2-to-S3 transfer in the same Region is free, but a NAT gateway in the path adds its processing charge (pricing page, as above).
- Strimzi's default Connect heap is 75% of container memory with no cap, unlike the broker's 50% capped at 5 GB. Connectors that buffer data in memory, such as the S3 sink, use that heap.

## Cost reasoning

Monthly cluster cost has four main terms:

- Instances: N × hourly price × 730 hours, plus controllers and Connect nodes.
- EBS: GiB-month price × provisioned GiB (or used GiB for gp3a), plus IOPS above 3,000 and throughput above 125 MiB/s per gp3 volume at their own prices ([aws.amazon.com/ebs/pricing](https://aws.amazon.com/ebs/pricing/)).
- Cross-AZ transfer: the formula above.
- S3 for tiered storage or for sink connectors, if used.

Trade-offs the arithmetic exposes:

- **Fewer, larger brokers** have fewer pods and less per-broker overhead, and in the fetched tables the 8xlarge and larger sizes have sustained (non-burst) network and EBS limits. But each broker holds more data, so losing one means a longer rebuild and a bigger share of load moving when it is down (Worked example 2).
- **More, smaller brokers** spread failure impact but are more likely to sit on burst limits and need more Kafka connections and replica fetcher threads.
- **Instance store** removes EBS cost and EBS limits but adds a full data copy on every node replacement, which costs time, cross-AZ traffic and redundancy (Worked example 4).
- **Follower fetching** removes most consumer cross-AZ bytes for one broker setting and one client setting (Worked example 5).
- **Shorter retention** (or tiered storage) shrinks disks but not network or disk throughput.

## Worked examples

All arithmetic below was rechecked with a script. Throughout, 1 Gbps = 125 MB/s.

### 1. A small cluster for a data platform

> [!info] Illustrative. Built from the traffic formulas above, the `write_throughput*30` rule in `hardware-and-os.md`, Strimzi's default heap rule, and the m8g.2xlarge and gp3 figures read 2026-12-10.

Inputs: W = 20 MB/s after compression, RF = 3, `min.insync.replicas=2`, F = 3 (an S3 sink, an analytics consumer and one service each read everything), retention 3 days, N = 3 brokers in 3 AZs.

Traffic per broker, all brokers up:

- Network in = 20 × 3 / 3 = 20 MB/s
- Network out = 20 × (3 − 1 + 3) / 3 = 20 × 5 / 3 = 33.33 MB/s
- Disk write = 20 × 3 / 3 = 20 MB/s

One broker down: N_alive = 2, RF_eff = min(3, 2) = 2.

- Network in = 20 × 2 / 2 = 20 MB/s
- Network out = 20 × (2 − 1 + 3) / 2 = 20 × 4 / 2 = 40 MB/s
- Disk write = 20 × 2 / 2 = 20 MB/s

Storage per broker:

- Retention = 3 × 86,400 = 259,200 s
- Data per broker = 20 × 259,200 × 3 / 3 = 5,184,000 MB = 5.18 TB
- At 70% fill: 5,184,000 / 0.7 = 7,405,714 MB ≈ 7.41 TB ≈ 6,897 GiB

Check against m8g.2xlarge (network baseline 3.75 Gbps = 468.75 MB/s; EBS baseline 312.5 MB/s):

- Network out one-down: 40 / 468.75 = 8.5% of baseline
- Disk write: 20 / 312.5 = 6.4% of the instance EBS baseline, and 20 / 131.07 = 15.3% of gp3's included 125 MiB/s (125 × 1.048576 = 131.07 MB/s)

Memory: with a container memory limit of 26 GiB, Strimzi's default heap is min(50% × 26, 5) = 5 GiB, leaving about 21 GiB for page cache and other memory. The documented floor is 20 MB/s × 30 s = 600 MB. Ten minutes of writes would be 20 × 600 = 12,000 MB = 12 GB, which also fits.

Result: three m8g.2xlarge brokers with one gp3 volume of about 6,900 GiB each, at the included 3,000 IOPS and 125 MiB/s, are far from every limit. A smaller instance would pass the network and disk checks too; the 32 GiB is chosen for page cache. This cluster is sized by disk capacity and memory, not throughput.

### 2. A busier cluster: three large or six medium brokers

> [!info] Illustrative. Built from the traffic formulas, the 70% one-broker-down rule of thumb, and the m8g.2xlarge and m8g.4xlarge figures read 2026-12-10.

Inputs: W = 300 MB/s, RF = 3, F = 2, retention 24 hours (86,400 s), 3 AZs.

Cluster totals: network in = 300 × 3 = 900 MB/s; network out = 300 × (2 + 2) = 1,200 MB/s; disk write = 900 MB/s.

Option A, 6 × m8g.2xlarge (network baseline 468.75 MB/s, EBS baseline 312.5 MB/s; 70% of those is 328.1 and 218.75):

| | All up (N = 6) | One down (N_alive = 5, RF_eff = 3) |
|---|---|---|
| Network in | 300 × 3 / 6 = 150 MB/s | 300 × 3 / 5 = 180 MB/s |
| Network out | 300 × 4 / 6 = 200 MB/s (42.7%) | 300 × 4 / 5 = 240 MB/s (51.2%) |
| Disk write | 150 MB/s (48.0% of EBS baseline) | 180 MB/s (57.6%) |

With 3, 4 or 5 brokers of this size the one-down disk write (300, 300 and 225 MB/s) is above 218.75 MB/s, so 6 is the smallest count that passes, and it is a multiple of 3.

Option B, 3 × m8g.4xlarge (network baseline 937.5 MB/s, EBS baseline 625 MB/s):

| | All up (N = 3) | One down (N_alive = 2, RF_eff = 2) |
|---|---|---|
| Network in | 300 × 3 / 3 = 300 MB/s | 300 × 2 / 2 = 300 MB/s |
| Network out | 300 × 4 / 3 = 400 MB/s (42.7%) | 300 × (2 − 1 + 2) / 2 = 450 MB/s (48.0%) |
| Disk write | 300 MB/s (48.0%) | 300 MB/s (48.0%) |

Both pass. Now storage and recovery:

| | Option A (6 × 2xlarge) | Option B (3 × 4xlarge) |
|---|---|---|
| Data per broker | 300 × 86,400 × 3 / 6 = 12,960,000 MB = 12.96 TB | 300 × 86,400 × 3 / 3 = 25.92 TB |
| Disk at 70% fill | 18.51 TB = 16.84 TiB | 37.03 TB = 33.68 TiB |
| Time to re-copy one broker at 300 MB/s | 12.96 × 10¹² / (300 × 10⁶) = 43,200 s = 12 h | 86,400 s = 24 h |
| Page cache (container limit 26 GiB or 56 GiB, minus 5 GiB heap) | 21 GiB ≈ 22,549 MB ÷ 150 MB/s ≈ 150 s of writes | 51 GiB ≈ 54,761 MB ÷ 300 MB/s ≈ 183 s of writes |
| vCPU and memory in total | 48 vCPU, 192 GiB | 48 vCPU, 192 GiB |

Disk provisioning for option A: the one-down write rate is 180 MB/s = 171.7 MiB/s. Two gp3 volumes per broker (JBOD) of about 8.42 TiB each at 150 MiB/s give 2 × 150 × 1.048576 = 314.57 MB/s, just above the instance's 312.5 MB/s baseline. Provisioning more volume throughput than that only helps in 30-minute bursts. That leaves 312.5 − 180 = 132.5 MB/s of EBS headroom with a broker down for consumers reading old data and for catch-up.

Cost compares as 6 × P(m8g.2xlarge) against 3 × P(m8g.4xlarge) per hour, plus the same total EBS. Look up both prices; do not assume the larger size is exactly twice the smaller. The re-copy row matters only if a volume is lost: an EBS-backed broker that restarts or moves within its AZ keeps its data and only catches up on missed writes.

### 3. The burst trap

> [!info] Illustrative. Built from the m8g.large figures read 2026-12-10 and the EC2 burst description (5 to 60 minutes, best effort; EBS maximum for 30 minutes once per 24 hours).

A broker on m8g.large (network 0.937 / 12.5 Gbps, EBS 78.75 / 1,250 MB/s) must send 150 MB/s and write 100 MB/s.

- Network baseline = 0.937 × 125 = 117.125 MB/s. A 20-minute load test passes on burst.
- Once credits run out, outbound is held to 117.125 MB/s. The shortfall is 150 − 117.125 = 32.875 MB/s, which is 32.875 × 3,600 = 118,350 MB ≈ 118 GB of unsent data per hour. Followers fall behind, leave the ISR after `replica.lag.time.max.ms`, and consumers lag.
- Disk: 100 MB/s is above the 78.75 MB/s EBS baseline. After 30 minutes at maximum, writes are held to the baseline; the shortfall is 21.25 MB/s, or 76,500 MB per hour, which shows up as rising produce `LocalTimeMs`.

The fix is to size on baseline: the shortfall disappears with an instance whose baselines exceed 150 MB/s network and 100 MB/s EBS, such as m8g.2xlarge (468.75 and 312.5).

### 4. How long an instance-store broker takes to rebuild

> [!info] Illustrative. Built from the i8g.2xlarge figures and the instance store persistence and EKS node update pages read 2026-12-10, and Kafka's replication throttle docs.

A broker on i8g.2xlarge holds 1,200 GB on its 1,875 GB instance store disk (1,200 / 1,875 = 64% full). A node group upgrade terminates the node. The broker restarts on a new node with an empty disk and must fetch 1,200 GB = 1.2 × 10¹² bytes.

| Copy rate | Time |
|---|---|
| Full network baseline, 4.688 Gbps = 586 MB/s (starves all other traffic) | 1.2 × 10¹² / 586 × 10⁶ = 2,048 s ≈ 34 min |
| Throttled to 300 MB/s | 4,000 s ≈ 1.1 h |
| Throttled to 100 MB/s | 12,000 s ≈ 3.3 h |

During the copy, every partition with a replica on this broker has ISR 2 out of 3 and no margin. Rolling six brokers one at a time at 100 MB/s takes 6 × 3.33 h = 20 h, during which one broker's partitions are always exposed. The rebuild also counts as cross-AZ replication traffic for those bytes.

Kafka can throttle this copy with the dynamic broker settings `leader.replication.throttled.rate` and `follower.replication.throttled.rate`, which apply to the replicas listed in each topic's `leader.replication.throttled.replicas` and `follower.replication.throttled.replicas`; the wildcard `*` throttles all replicas of a topic (`QuotaConfig.java`; `basic-kafka-operations.md`, "Limiting bandwidth usage during data migration"). The docs warn that replication cannot make progress if `max(BytesInPerSec) > throttle`.

```properties
leader.replication.throttled.rate=100000000
follower.replication.throttled.rate=100000000
leader.replication.throttled.replicas=*
follower.replication.throttled.replicas=*
```

The first two are broker settings and the last two are topic settings. Remove them when the copy is done; the docs stress timely throttle removal.

### 5. Cross-AZ traffic with and without follower fetching

> [!info] Illustrative. Built from the cluster in example 1 and the cost formula above. The price is a placeholder, P_az per GB per direction; find the current rate on the EC2 On-Demand pricing page under "Data Transfer within the same AWS Region".

W = 20 MB/s, RF = 3, F = 3, A = 3.

- Producers to leaders: 20 × 2 / 3 = 13.33 MB/s
- Replication: 20 × (3 − 1) = 40 MB/s
- Consumers from leaders: 3 × 20 × 2 / 3 = 40 MB/s
- Total without follower fetching: 13.33 + 40 + 40 = 93.33 MB/s
- Total with follower fetching: 13.33 + 40 = 53.33 MB/s

Per 30-day month (2,592,000 s):

- Without: 93.33 × 2,592,000 / 1,000 = 241,920 GB; cost = 241,920 × 2 × P_az = 483,840 × P_az
- With: 53.33 × 2,592,000 / 1,000 = 138,240 GB; cost = 276,480 × P_az
- Saving: 103,680 GB per month, 42.9% of the cross-AZ bytes

Replication is now the largest term and cannot be removed while replicas sit in other AZs. More consumer groups make follower fetching worth more.

### 6. A partition budget

> [!info] Illustrative. Built from the file descriptor and memory map rules in `hardware-and-os.md` and the Cruise Control default in `AnalyzerConfig.java`.

A broker hosts 2,000 partition replicas with about 3 segments each (for example 1 GiB segments and up to 3 GiB per replica).

- Memory map areas = 2 × 2,000 × 3 = 12,000, well below a `vm.max_map_count` around 65,535 (which allows about 65,535 / 2 = 32,767 segments).
- File descriptors for segments, by the docs' formula = 2,000 × 3 = 6,000, plus one per client and broker connection, against the recommended limit of at least 100,000.
- Replicas per broker = 2,000, below Cruise Control's default `max.replicas.per.broker` of 10,000.

Now 4,000 replicas whose low-traffic topics roll many small segments, 10 each: 2 × 4,000 × 10 = 80,000 map areas, above the 65,535 default. Raise `vm.max_map_count` or change segment rolling ([[04 - Storage and Retention]]) before you get there.

### 7. Strimzi resources for example 1

> [!info] Illustrative. Built from example 1, Strimzi 1.3.1's `KafkaNodePool` and `Kafka` CRDs (`packaging/install/cluster-operator/040-Crd-kafka.yaml`, `045-Crd-kafkanodepool.yaml`), the Strimzi rack and storage docs, and aws-ebs-csi-driver v1.69.0 `docs/parameters.md`. Field names were checked against the CRDs; values are starting points. The Strimzi resources are explained in [[06 - Kafka on Kubernetes with Strimzi]].

A gp3 StorageClass formatted as XFS, created in the pod's AZ:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: kafka-gp3-xfs
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
reclaimPolicy: Retain
parameters:
  type: gp3
  csi.storage.k8s.io/fstype: xfs
  iops: "3000"
  throughput: "125"
  encrypted: "true"
```

The controller and broker node pools, spread over three AZs:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: controllers
  labels:
    strimzi.io/cluster: my-cluster
spec:
  replicas: 3
  roles:
    - controller
  resources:
    requests:
      cpu: "1"
      memory: 6Gi
    limits:
      cpu: "1"
      memory: 6Gi
  storage:
    type: persistent-claim
    size: 20Gi
    class: kafka-gp3-xfs
    deleteClaim: false
  template:
    pod:
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              strimzi.io/cluster: my-cluster
              strimzi.io/controller-role: "true"
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: brokers
  labels:
    strimzi.io/cluster: my-cluster
spec:
  replicas: 3
  roles:
    - broker
  resources:
    requests:
      cpu: "6"
      memory: 26Gi
    limits:
      cpu: "6"
      memory: 26Gi
  storage:
    type: jbod
    volumes:
      - id: 0
        type: persistent-claim
        size: 6900Gi
        class: kafka-gp3-xfs
        deleteClaim: false
  template:
    pod:
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              strimzi.io/cluster: my-cluster
              strimzi.io/broker-role: "true"
```

The `Kafka` resource with rack awareness, follower fetching and Cruise Control told the real network capacity (468.75 MB/s baseline for m8g.2xlarge, rounded down to an integer):

```yaml
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: my-cluster
spec:
  kafka:
    listeners:
      - name: tls
        port: 9093
        type: internal
        tls: true
    rack:
      type: topology-label
      topologyKey: topology.kubernetes.io/zone
    config:
      default.replication.factor: 3
      min.insync.replicas: 2
      replica.selector.class: org.apache.kafka.common.replica.RackAwareReplicaSelector
  cruiseControl:
    brokerCapacity:
      inboundNetwork: 468MB/s
      outboundNetwork: 468MB/s
```

Notes on the numbers:

- Requests equal limits so the pod gets guaranteed CPU and memory; Strimzi's Cruise Control docs also suggest "CPU requests equal to CPU limits" for accurate CPU goals (`CruiseControlSpec.adoc`). An m8g.2xlarge node has 8 vCPU and 32 GiB; the rest is left for the kubelet, system daemons and other agents. Check your node's allocatable memory.
- With 26 GiB and no `-Xmx`, Strimzi sets a 5 GiB heap (50% capped at 5 GiB), leaving the rest for page cache.
- Strimzi's default Cruise Control network capacity is `10000KiB/s` (about 10 MB/s) per direction (`CruiseControlSpec.adoc`; `cluster-operator/.../cruisecontrol/NetworkCapacity.java`). Left at that default, network goals see every broker as nearly full. Set it to the instance baseline. Rebalancing itself is in [[07 - Operations and Upgrades]].
- `size: 6900Gi` is from example 1 (≈ 6,897 GiB at 70% fill). Strimzi can grow persistent volumes but Kubernetes cannot shrink them (`con-config-storage-kraft.adoc`).

## Recommended starting points

| Choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Sizing target | none | Every budget ≤ ~70% of baseline with one broker down | **Rule of thumb**: leaves room for catch-up, skew and rebalancing; test with one broker stopped under load | Raise toward 80% only after weeks of measured headroom | Sized on burst or too tight: lag and ISR shrinks after credits run out |
| Instance family | none | General purpose (m) 2xlarge or larger; memory optimized (r) when page cache seconds are short | **Documented** specs (read 2026-12-10) plus the formulas above | Larger sizes when network or EBS baseline binds; storage optimized only with a rebuild plan | Small sizes rely on burst; T instances rely on CPU credits |
| Broker storage | Strimzi: none | gp3 via EBS CSI, XFS, `WaitForFirstConsumer` | **Documented**: Strimzi recommends block storage; Kafka docs favour XFS; CSI docs recommend `WaitForFirstConsumer` | io2 for latency-critical brokers; instance store only after Worked example 4 | ext4 is the CSI default if `fstype` is not set |
| gp3 throughput | 125 MiB/s (CSI default) | Disk write per broker with one down, plus headroom, but not above the instance EBS baseline | **Documented** limits (gp3 and instance tables) | When `VolumeThroughputExceededCheck` reports 1 | Paying for throughput the instance cannot use |
| Data volume fill | n/a | Plan for ≤ 70% full at full retention | **Rule of thumb**: room for growth, skew and reassignment; watch disk use per broker | Larger margin for spiky topics | A full disk makes writes fail on that broker; what Kafka then does is in [[04 - Storage and Retention]] |
| Brokers per AZ | none | Equal numbers in 3 AZs | **Documented**: `basic-kafka-operations.md` | — | Uneven racks overload the smaller rack |
| `broker.rack` (via Strimzi `rack`) | unset | `topology.kubernetes.io/zone` | **Documented**: Strimzi rack docs | — | Without it, replicas of a partition can share an AZ |
| `replica.selector.class` | leader only | `RackAwareReplicaSelector` when F ≥ 1 and consumers set `client.rack` | **Documented**: Kafka and Strimzi docs | Leave unset if consumer latency matters more than transfer cost | Slightly higher end-to-end latency |
| Controllers | none | 3, one per AZ, dedicated pool, guaranteed CPU, ~5 GB memory and disk plus headroom | **Documented**: `kraft.md`; headroom is a **Rule of thumb** | 5 controllers to survive 2 failures | Burstable or starved controllers fence brokers |
| Broker memory | Strimzi heap 50%, max 5 GB | Container memory well above heap; page cache ≥ 30 s of writes, ideally minutes | **Documented** floor (`hardware-and-os.md`) and Strimzi heap rule | More memory when lagging consumers read from disk | Too little: disk reads compete with writes |
| Cruise Control `brokerCapacity` | `10000KiB/s` in and out | Instance network baseline | **Documented** default; value is a **Rule of thumb** | When instance type changes | Wrong capacity gives wrong rebalance proposals |
| `num.replica.fetchers` | 1 | 1 | **Documented** default (`ReplicationConfigs.java`) | Raise if followers lag while CPU and network have room, or a rebuild is capped near 5 Gbps per source | More CPU and memory per broker |

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Load test passed; production lags after 5 to 60 minutes of peak | Sized on network burst; credits exhausted | Check `bw_out_allowance_exceeded`; resize to baseline or add brokers |
| Produce `LocalTimeMs` jumps after about 30 minutes of heavy writes | Instance EBS burst ended; held at EBS baseline | Compare disk write with the instance EBS baseline; larger instance or more brokers |
| Disk write flat at the gp3 provisioned MiB/s; `VolumeThroughputExceededCheck` = 1 | Volume throughput limit | Raise gp3 throughput (up to the instance EBS baseline) or add JBOD volumes |
| Disk write flat below the volumes' total; volume checks all 0 | Instance EBS limit is lower than the volumes' total | Larger instance, or accept the instance limit |
| Followers drop out of the ISR on the same broker at busy times | That broker's network out (replication plus consumers) is at its limit | Follower fetching, more brokers, or a larger instance; check leader balance |
| Broker pod stays Pending after a drain | Its EBS volume is in an AZ with no schedulable node | Keep capacity per AZ; check the autoscaler covers every AZ |
| Broker on instance store restarts with no data after a node group upgrade | Instance store is erased when the instance is terminated | Expected; throttle the rebuild, roll one node at a time and wait for zero under-replicated partitions |
| Broker crashes with `OutOfMemoryError (Map failed)` | Too many segments for `vm.max_map_count` | Raise the limit or reduce segments per broker ([[04 - Storage and Retention]]) |
| Brokers or controllers fenced during load | CPU starvation or throttling: burstable instance, low CPU limits | Non-burstable nodes, requests equal to limits, more CPU |
| Cross-AZ transfer bill much higher than expected | Consumers read from leaders; extra consumer groups; replication rebuilds | Follower fetching with `client.rack`; recompute with the formula; check for repeated rebuilds |
| Cruise Control proposals ignore network or report every broker as overloaded | `brokerCapacity` network left at `10000KiB/s` | Set it to the instance baseline |
| Graviton nodes: pod in `CrashLoopBackOff` with an exec format error, or a connector fails to load a native library | An image or plugin without an arm64 build | Use multi-arch images and arm64 builds of every plugin ([[11 - Running Connect]]) |

## Debugging

### Evidence to collect first

1. Broker traffic per broker: `BytesInPerSec`, `BytesOutPerSec`, `ReplicationBytesInPerSec`, `ReplicationBytesOutPerSec` (all `kafka.server:type=BrokerTopicMetrics`, `docs/operations/monitoring.md`). Compare the busiest broker's in and out with its instance baseline.
2. Produce request phases (`LocalTimeMs` for disk, `RemoteTimeMs` for followers, `RequestQueueTimeMs` for CPU) as in [[01 - How Kafka Works]].
3. The ENA counters on the node, for network limits.
4. CloudWatch EBS metrics for each data volume, for disk limits.
5. Node and pod CPU throttling and memory, from Kubernetes metrics.
6. Partition and leader counts per broker: a broker with more leaders carries more traffic than the formulas assume.

### AWS signals that a limit is being hit

| Limit | Signal | Source (read 2026-12-10) |
|---|---|---|
| Instance network bandwidth in or out | ENA `bw_in_allowance_exceeded`, `bw_out_allowance_exceeded`: "packets queued or dropped because the inbound [outbound] aggregate bandwidth exceeded the maximum for the instance" | "Monitor network performance for ENA settings on your EC2 instance" |
| Packets per second | `pps_allowance_exceeded` | same page |
| Tracked connections | `conntrack_allowance_exceeded` | same page |
| Volume IOPS or throughput | `VolumeIOPSExceededCheck`, `VolumeThroughputExceededCheck` (1 when driven load exceeds provisioned in a minute) | "Amazon EBS I/O characteristics and monitoring" |
| Volume latency | `VolumeAvgReadLatency`, `VolumeAvgWriteLatency` | same page |
| Burst bucket (gp2, st1, sc1) | `BurstBalance` | same page |
| Stalled volume | `VolumeStalledIOCheck` | same page |

The ENA counters are cumulative since the last driver reset and need ENA driver 2.2.10 or later on Linux; you read them with `ethtool -S eth0` on the node or publish them with the CloudWatch agent. AWS notes that short microbursts can show up in these counters but not in one-minute CloudWatch instance metrics. All commands here are examples to read, not to run from this page.

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Strimzi default Kafka heap cap | Kafka: "50%" of available memory, "Maximum limit" "5 GB" (`documentation/modules/con-common-configuration-properties.adoc`, "Default heap settings for components") | Passes `5L * 1024L * 1024L * 1024L` bytes, 5 GiB (`cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaCluster.java` line 1643) | The cap is 5,368,709,120 bytes, about 7% more than 5 GB. Harmless, but use GiB in your own arithmetic. |
| What memory the default heap is a percentage of | "a percentage of the memory resource configuration", applied when "you configure a memory resource limit (and request)" (same page) | The operator turns on the dynamic heap if either a request or a limit is set (`JvmOptionUtils.heapOptions`, lines 211-239), but the size is computed inside the container by the JVM from "100% of the CGroup-aware memory" (`docker-images/kafka-based/kafka/scripts/dynamic_resources.sh`, lines 22-29), which is the container's memory limit, not its request | Set the memory request equal to the limit. With a request and no limit, the heap is a percentage of whatever memory the JVM detects in the container, which this file has not tested on EKS. |

## Checklist

- [ ] W after compression, RF, F, retention and AZ count are written down and measured where possible.
- [ ] Every budget is computed per broker for all-up and one-broker-down, and each is ≤ about 70% of the instance's baseline (network) and EBS baseline (disk).
- [ ] No sizing decision relies on network burst, EBS burst or CPU credits.
- [ ] Network in and out are compared separately with the bandwidth limit.
- [ ] gp3 throughput per broker covers disk write with one broker down, and the volumes' total is not far above the instance EBS baseline.
- [ ] Data volumes are XFS (`csi.storage.k8s.io/fstype: xfs`), gp3, encrypted, `WaitForFirstConsumer`, sized for ≤ 70% fill at full retention.
- [ ] If instance store is used, the rebuild time per node replacement is computed and accepted, and node upgrades roll one node at a time.
- [ ] Brokers and controllers are spread evenly over three AZs with `rack` and `topologySpreadConstraints`; each AZ has spare node capacity.
- [ ] Controllers: three, dedicated pool, guaranteed CPU, not on burstable instances.
- [ ] Broker container memory is well above the heap, and page cache covers at least 30 seconds of writes.
- [ ] Partition replicas per broker are checked against file descriptors, `vm.max_map_count` and planning limits.
- [ ] Cross-AZ bytes are estimated with the formula; follower fetching is enabled where consumers can set `client.rack`.
- [ ] Cruise Control `brokerCapacity` network values match the instance baseline.
- [ ] ENA allowance counters and EBS exceeded-check metrics are collected and alerted on.
- [ ] Any Graviton plan includes a fair benchmark and an arm64 check of every image and plugin.

## Sources

Kafka (the GitHub repository `apache/kafka`, tag 4.3.2):

- `docs/operations/hardware-and-os.md`: memory rule, disks, file descriptors, memory maps, XFS, `noatime`.
- `docs/operations/kraft.md`: "Deploying Considerations" (controller memory and disk, controller count).
- `docs/operations/basic-kafka-operations.md`: "Balancing replicas across racks", "Limiting bandwidth usage during data migration".
- `docs/operations/monitoring.md`: `BytesInPerSec`, `BytesOutPerSec`, `ReplicationBytesInPerSec`, `ReplicationBytesOutPerSec`, idle ratios.
- `docs/design/design.md`: "Efficiency" (page cache reads).
- `server/src/main/java/org/apache/kafka/server/config/ReplicationConfigs.java`: `num.replica.fetchers`, `replica.selector.class`.
- `server-common/src/main/java/org/apache/kafka/server/config/QuotaConfig.java`: replication throttle settings.
- `clients/src/main/java/org/apache/kafka/clients/CommonClientConfigs.java`: `client.rack`.
- `clients/src/main/java/org/apache/kafka/common/replica/RackAwareReplicaSelector.java`.
- `metadata/src/main/java/org/apache/kafka/metadata/placement/StripedReplicaPlacer.java`.
- `core/src/main/scala/kafka/server/BrokerBlockingSender.scala`: one connection per fetcher thread and source broker.
- `bin/kafka-producer-perf-test.sh`, `bin/kafka-consumer-perf-test.sh`.

Strimzi (the GitHub repository `strimzi/strimzi-kafka-operator`, 1.3.1):

- `documentation/api/io.strimzi.api.kafka.model.kafka.KafkaClusterSpec.adoc`: rack awareness, closest-replica consumption, Connect and MirrorMaker 2 `rack`.
- `documentation/api/io.strimzi.api.kafka.model.common.TopologyLabelRack.adoc`; `documentation/modules/configuring/proc-distributing-brokers-across-zones.adoc`.
- `documentation/modules/configuring/con-config-storage-kraft.adoc`; `con-considerations-for-data-storage.adoc`.
- `documentation/modules/con-common-configuration-properties.adoc`: default heap settings.
- `documentation/api/io.strimzi.api.kafka.model.kafka.cruisecontrol.CruiseControlSpec.adoc`: `brokerCapacity` defaults.
- `packaging/install/cluster-operator/040-Crd-kafka.yaml`, `045-Crd-kafkanodepool.yaml`: field names.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaCluster.java`, `JvmOptionUtils.java`, `cruisecontrol/NetworkCapacity.java`; `docker-images/kafka-based/kafka/scripts/dynamic_resources.sh`.
- `CHANGELOG.md`: 0.27.0 multi-arch images.

Cruise Control (pinned clone, 3.1.0): `docs/wiki/User Guide/Configurations.md` and `cruise-control/src/main/java/com/linkedin/kafka/cruisecontrol/config/constants/AnalyzerConfig.java` (`max.replicas.per.broker`).

AWS pages, all read 2026-12-10:

- Amazon EC2 instance network bandwidth: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-network-bandwidth.html
- EC2 instance bandwidth weighting configuration: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configure-bandwidth-weighting.html
- Instance type specifications: https://docs.aws.amazon.com/ec2/latest/instancetypes/gp.html, https://docs.aws.amazon.com/ec2/latest/instancetypes/mo.html, https://docs.aws.amazon.com/ec2/latest/instancetypes/so.html
- Amazon EBS-optimized instance types: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ebs-optimized.html
- Amazon EBS volume types: https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volume-types.html
- General Purpose SSD volumes: https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html
- Throughput Optimized HDD and Cold HDD volumes: https://docs.aws.amazon.com/ebs/latest/userguide/hdd-vols.html
- Amazon EBS volumes: https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volumes.html
- Amazon EBS I/O characteristics and monitoring: https://docs.aws.amazon.com/ebs/latest/userguide/ebs-io-characteristics.html
- Instance store: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/InstanceStorage.html and https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-store-lifetime.html
- Monitor network performance for ENA settings: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/monitoring-network-performance-ena.html
- Amazon EKS, "Understand each phase of node updates": https://docs.aws.amazon.com/eks/latest/userguide/managed-node-update-behavior.html
- Amazon EC2 On-Demand Pricing, "Data Transfer within the same AWS Region": https://aws.amazon.com/ec2/pricing/on-demand/
- AWS Graviton: https://aws.amazon.com/ec2/graviton/
- aws-ebs-csi-driver `docs/parameters.md` at tag v1.69.0: https://github.com/kubernetes-sigs/aws-ebs-csi-driver/blob/v1.69.0/docs/parameters.md

## Self-check questions

1. A broker on an instance listed as "3.75 / 15.0 Gbps" sends 600 MB/s for an hour. What happens, and why did a 10-minute test not show it?
2. Write the per-broker network in, network out and disk write formulas, and redo them for one broker down in a 3-broker cluster with RF 3.
3. Each broker has two gp3 volumes provisioned at 500 MiB/s, on an instance with an EBS baseline of 312.5 MB/s. What sustained disk throughput can the broker get?
4. What happens to a broker's data on instance store when an EKS managed node group upgrade replaces its node, and what does that cost the cluster?
5. With W = 50 MB/s, RF 3, three AZs and two consumer groups, how many MB/s cross AZs with and without follower fetching?
6. Name the two settings follower fetching needs, and the trade-off Strimzi's docs mention.
7. Why is comparing an m8g.2xlarge and an m7i.2xlarge by "both have 8 vCPUs" misleading, and what would a fair comparison fix?
8. Why should Cruise Control's `brokerCapacity` network values be set on Strimzi, and to what?

> [!success]- Answers
> 1. 600 MB/s is 4.8 Gbps, above the 3.75 Gbps (468.75 MB/s) baseline. The instance can burst on network I/O credits, typically for 5 to 60 minutes and on a best-effort basis, so a 10-minute test passes. When the credits run out, outbound is held near baseline, `bw_out_allowance_exceeded` rises, followers fall behind and consumers lag.
> 2. In = W × RF / N, out = W × (RF − 1 + F) / N, disk write = W × RF / N. With one of three brokers down, N_alive = 2 and RF_eff = min(3, 2) = 2, so in = W × 2 / 2 = W, out = W × (1 + F) / 2, disk write = W.
> 3. About 312.5 MB/s sustained. The volumes total 2 × 500 MiB/s ≈ 1,048.6 MB/s, but instance EBS performance is the smaller of the instance limit and the volumes' total. The broker can reach the instance's maximum only in bursts of 30 minutes once per 24 hours.
> 4. The node is terminated, and instance store data does not persist through termination; every block is erased. The broker starts on a new node with an empty disk and copies every replica it hosts from the leaders. That takes hours for terabytes, adds replication and cross-AZ traffic, and leaves those partitions one replica short until it finishes.
> 5. Producers 50 × 2 / 3 = 33.33 MB/s, replication 50 × 2 = 100 MB/s, consumers 2 × 50 × 2 / 3 = 66.67 MB/s. Without follower fetching 200 MB/s; with it about 133.33 MB/s.
> 6. `replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector` on the brokers and `client.rack` on the consumers. Strimzi says it can reduce cost but "can lead to increased latency".
> 7. The fetched tables show m8g.2xlarge has 8 cores with 1 thread each and a 3.75 Gbps baseline, while m7i.2xlarge has 4 cores with 2 threads each and a 3.125 Gbps baseline. A fair test fixes software, workload, storage and network (or normalises by baseline), runs past every burst, measures the highest throughput at a latency target, divides by current price and repeats.
> 8. Strimzi's default is `10000KiB/s` per direction, about 10 MB/s, far below any real broker, so network goals would treat brokers as nearly full. Set `inboundNetwork` and `outboundNetwork` to the instance's baseline bandwidth.

**Next:** [[06 - Kafka on Kubernetes with Strimzi]]
