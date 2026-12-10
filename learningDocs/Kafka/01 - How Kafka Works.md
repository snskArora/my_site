#kafka #architecture

# How Kafka Works

> [!abstract] What you will learn
> - The two server roles in Kafka 4.x, brokers and controllers, and how KRaft (Kafka's built-in Raft consensus) replaced ZooKeeper.
> - What topics, partitions, offsets, records, record batches and the log are, and how they sit on disk.
> - How replication works: leaders, followers, the in-sync replica set (ISR), the high watermark and what "committed" means.
> - The exact path of a produce request and a fetch request through a broker, and which metric measures each step.
> - What brokers and controllers need from CPU, memory, disk and network, with the documented numbers.
> - The vocabulary every other file in this series reuses, each term defined once.
> - The first evidence to collect when a cluster misbehaves, and where the 4.3 docs and code disagree.

## Summary

Apache Kafka is a distributed, replicated, append-only log. Client programs called producers append records to named streams called topics. Other client programs called consumers read those records back, at their own pace, by position. Kafka does not delete a record when someone reads it. It keeps records until a retention rule removes them.

A Kafka cluster is a set of server processes called nodes. In Kafka 4.x each node plays one or both of two roles. Brokers store the data and serve clients. Controllers store the cluster's metadata (which topics exist, which broker leads which partition, who is alive) and make decisions about it. The controllers agree on metadata using KRaft, Kafka's own implementation of the Raft consensus protocol. Kafka 4.0 and later have no ZooKeeper.

Each topic is split into partitions. A partition is the unit of ordering, of parallelism and of replication. Each partition has one leader replica and zero or more follower replicas on other brokers. Producers write only to the leader. Followers copy the leader by fetching from it, much like consumers do. The leader tracks which followers are caught up; that set is the in-sync replica set (ISR). A record is committed once every ISR member has it, and consumers only ever see committed records. The boundary between committed and not-yet-committed records is the high watermark.

Kafka is fast because it batches everything, writes sequentially to files, leaves caching to the operating system's page cache, and can send file data straight to the network socket without copying it through the Java process. Those design choices explain most of its hardware needs: lots of RAM left free for the page cache, disks with good sequential throughput, plenty of network bandwidth, and moderate CPU unless you add TLS or heavy compression.

The rest of the series builds on this file: producers in [[02 - Producers]], consumers in [[03 - Consumers and Groups]], disks and retention in [[04 - Storage and Retention]], AWS sizing in [[05 - Hardware and Sizing on AWS]], and Strimzi on EKS in [[06 - Kafka on Kubernetes with Strimzi]].

## The vocabulary at a glance

This table is the shared glossary for the series. Later files use these words with exactly these meanings. The section after the table explains each in context.

| Term | Meaning in this series | Deeper in |
|---|---|---|
| Cluster | All the nodes that share one cluster ID and one metadata log. | this file |
| Node | One Kafka server process, identified by `node.id`. Plays the broker role, the controller role, or both. | this file |
| Broker | A node with the broker role. Stores partition replicas and serves produce, fetch and admin requests from clients. | this file |
| Controller | A node with the controller role. Votes in the KRaft quorum and manages cluster metadata. | this file |
| Active controller | The one controller currently elected leader of the metadata quorum. Only it writes metadata changes. | this file |
| KRaft | Kafka's built-in Raft consensus protocol. The controllers use it to agree on the metadata log. | this file |
| Metadata log | The internal single-partition topic `__cluster_metadata`, replicated by KRaft, that records every metadata change. | this file |
| Voter / observer | Voters are the controllers that take part in elections and commits. Observers (the brokers) only replicate the metadata log. | this file |
| Combined mode | One node with both roles (`process.roles=broker,controller`). For development only. | this file |
| Fenced broker | A broker the controller has marked as not alive, usually because its heartbeats stopped. It leads nothing and is removed from every ISR. | this file |
| Topic | A named stream of records, for example `orders`. | this file |
| Partition | One ordered, append-only log that makes up part of a topic. Numbered 0 to N-1. | this file, [[04 - Storage and Retention]] |
| Offset | A record's position inside one partition: a 64-bit number that increases by one per record and never changes. | this file |
| Record | One event: optional key, value, timestamp and optional headers. The docs also say message or event. | this file |
| Record batch | A group of records sent, stored and fetched as one unit, with one header and one checksum. | this file, [[02 - Producers]] |
| Log | The ordered sequence of record batches for one partition replica on one broker, stored as segment files. | this file, [[04 - Storage and Retention]] |
| Segment | One file of a partition's log. Only the newest (active) segment is written to. | [[04 - Storage and Retention]] |
| Replica | One copy of a partition on one broker. | this file |
| Replication factor (RF) | How many replicas each partition of a topic has, leader included. | this file |
| Leader | The replica that accepts writes for a partition and, by default, serves reads. | this file |
| Follower | A replica that copies the leader by fetching from it. | this file |
| Preferred leader | The first replica in the partition's assigned replica list. Kafka moves leadership back to it when it can. | this file, [[07 - Operations and Upgrades]] |
| ISR (in-sync replicas) | The leader plus every follower that is caught up with it. Only ISR members count for commits. | this file |
| ELR (eligible leader replicas) | Replicas that left the ISR but are still known to hold all committed data, so they may become leader. New in 4.x. | this file, [[04 - Storage and Retention]] |
| Log end offset (LEO) | The offset the next record appended to a replica's log will get. Each replica has its own. | this file |
| High watermark (HW) | The offset below which every record is on all ISR members. Records below it are committed and readable by consumers. | this file |
| Last stable offset (LSO) | For transactional data, the offset below which every transaction is decided. `read_committed` consumers read up to here. | [[02 - Producers]], [[03 - Consumers and Groups]] |
| Log start offset | The oldest offset still present in a partition after retention or deletion. | [[04 - Storage and Retention]] |
| Committed (record) | A record that has reached every ISR member, with the ISR at or above `min.insync.replicas`. Not the same as a consumer "committing" its offset. | this file |
| Under-replicated partition | A partition whose ISR is smaller than its replica list. | this file |
| Offline partition | A partition with no leader. Nobody can read or write it. | this file |
| Leader epoch | A counter that increases each time a partition gets a new leader. Stored in each batch so replicas can find where their logs diverge. | this file |
| Producer / consumer | Client applications that write and read records. | [[02 - Producers]], [[03 - Consumers and Groups]] |
| Consumer group | Consumers sharing a group ID that split a topic's partitions between them and share committed offsets. | [[03 - Consumers and Groups]] |
| Group coordinator | The broker that manages one consumer group and stores its offsets in the internal topic `__consumer_offsets`. | [[03 - Consumers and Groups]] |
| Listener / advertised listener | A listener is a network endpoint a node binds. The advertised listener is the address the node tells clients to use. | this file, [[06 - Kafka on Kubernetes with Strimzi]] |
| Bootstrap servers | The few addresses a client is given to make its first connection and download cluster metadata. | this file |
| Rack | A label (`broker.rack`) for a failure domain. On EKS it is the availability zone. | [[05 - Hardware and Sizing on AWS]], [[06 - Kafka on Kubernetes with Strimzi]] |
| Page cache | Memory the Linux kernel uses to cache file data. Kafka relies on it instead of its own cache. | this file |
| Purgatory | The broker's holding area for requests that must wait (an `acks=all` produce, a long-poll fetch). | this file |

## Kafka in one picture

```mermaid
flowchart LR
  subgraph clients["Clients"]
    P["Producer"]
    C["Consumer group"]
  end
  subgraph ctrl["Controllers: KRaft quorum"]
    C1["Controller 1 (active)"]
    C2["Controller 2 (standby voter)"]
    C3["Controller 3 (standby voter)"]
  end
  subgraph brokers["Brokers"]
    B1["Broker 1: orders-0 leader"]
    B2["Broker 2: orders-0 follower"]
    B3["Broker 3: orders-0 follower"]
  end
  P -- "Produce to leader" --> B1
  B2 -- "Fetch (replication)" --> B1
  B3 -- "Fetch (replication)" --> B1
  C -- "Fetch up to high watermark" --> B1
  C1 -- "metadata log replication" --> C2
  C1 -- "metadata log replication" --> C3
  B1 -. "heartbeats, metadata fetch" .-> C1
  B2 -. "heartbeats, metadata fetch" .-> C1
  B3 -. "heartbeats, metadata fetch" .-> C1
```

Data flows between clients and brokers only. Controllers never touch record data. They tell brokers who leads what, and brokers tell controllers they are alive.

## Roles: brokers and controllers

### Process roles

Every node sets `process.roles` to `broker`, `controller`, or `broker,controller`. A node with both is a "combined" server. The docs say combined mode is simpler for development but "is not recommended in critical deployment environments", because you cannot roll or scale controllers separately from brokers and the controller is less isolated. Every node also has a unique `node.id`. (**Documented**: `docs/operations/kraft.md`, "Process Roles" and "Deploying Considerations".)

Strimzi 1.3.1 expresses roles through the `KafkaNodePool` resource: its `spec.roles` field accepts `controller` and `broker` (`src/strimzi/packaging/install/cluster-operator/045-Crd-kafkanodepool.yaml`). A production layout is one node pool of controllers and one or more pools of brokers. [[06 - Kafka on Kubernetes with Strimzi]] covers this.

### Brokers

A broker does all the data work:

- It stores replicas of partitions in its log directories (`log.dirs`).
- It accepts produce requests for partitions it leads, and fetch requests from consumers and from follower replicas on other brokers.
- It runs fetcher threads that copy data for the partitions it follows.
- It hosts coordinators: some brokers act as group coordinator for consumer groups and transaction coordinator for transactional producers. These coordinators store their state in internal topics, `__consumer_offsets` and `__transaction_state`, each 50 partitions with RF 3 by default (`GroupCoordinatorConfig.java`, `TransactionLogConfig.java`).
- It answers metadata requests from clients out of its own copy of the cluster metadata.

A broker does not decide leadership. When a client sends an admin request that changes metadata, such as CreateTopics, DeleteTopics, CreatePartitions or ElectLeaders, the broker forwards it to the active controller (`core/src/main/scala/kafka/server/KafkaApis.scala`, `forwardToController`).

### Controllers and KRaft

The controllers form the metadata quorum. All cluster metadata lives in one replicated log, the internal topic `__cluster_metadata` (a single partition). Each change, such as "topic created", "partition 3 has a new leader" or "broker 5 is fenced", is a record in that log.

- One controller is the active controller, the Raft leader. It alone appends metadata records.
- The other controllers are hot standbys. They are voters: they replicate the log and vote in elections. A record is committed when a majority of voters have it.
- Brokers are observers. They fetch the metadata log from the active controller and apply it to an in-memory picture of the cluster. They do not vote.

You can see this split in the docs' example output of `kafka-metadata-quorum.sh describe --status`, which lists `CurrentVoters` (controllers) and `CurrentObservers` (brokers).

Because commits need a majority, the controller quorum tolerates N failed controllers only if it has 2N + 1 controllers. The docs: "A Kafka admin will typically select 3 or 5 servers for this role ... With 3 controllers, the cluster can tolerate 1 controller failure; with 5 controllers, the cluster can tolerate 2 controller failures." (**Documented**: `docs/operations/kraft.md`.) Four controllers tolerate only one failure, the same as three, so even numbers buy nothing.

How the quorum keeps itself healthy (defaults from `raft/src/main/java/org/apache/kafka/raft/QuorumConfig.java`):

| Setting | Default | What it does |
|---|---|---|
| `controller.quorum.fetch.timeout.ms` | 2000 | A voter that has not fetched from the leader for this long starts an election. A leader that has not heard from a majority for this long resigns. |
| `controller.quorum.election.timeout.ms` | 1000 | How long a candidate waits before starting a new election. |
| `controller.quorum.bootstrap.servers` | none | The controller addresses every node uses to find the quorum. Replaces the older `controller.quorum.voters`. |

### Broker liveness: registration, heartbeats and fencing

When a broker starts, it registers with the active controller and then sends a heartbeat every `broker.heartbeat.interval.ms` (default 2000 ms). If the controller gets no heartbeat for `broker.session.timeout.ms` (default 9000 ms), it fences the broker (`raft/src/main/java/org/apache/kafka/raft/KRaftConfigs.java`; design doc, "Replication").

Fencing has teeth. The controller removes the fenced broker from every ISR, elects new leaders for the partitions it led, and records all of this in the metadata log (`ReplicationControlManager.handleBrokerFenced`, `metadata/src/main/java/org/apache/kafka/controller/ReplicationControlManager.java` lines 1420-1440). A broker that shuts down cleanly asks the controller to move its leaderships away first; this is a controlled shutdown, and it is what makes rolling restarts cheap ([[07 - Operations and Upgrades]]).

### What the controller decides

- Which replicas each new partition gets, spread across brokers and racks.
- Which replica leads each partition, and when to elect a new one.
- ISR changes. A partition leader that wants to shrink or grow its ISR sends an AlterPartition request to the controller. The change only takes effect when the controller commits it to the metadata log.
- Topic configuration, client quotas, ACLs (access control lists) and feature versions such as `metadata.version` and `kraft.version`.

### Static and dynamic quorums

KRaft has two ways to define the controller set. A static quorum lists every controller in `controller.quorum.voters` and cannot change membership online. A dynamic quorum (KIP-853, `kraft.version=1`) sets only `controller.quorum.bootstrap.servers` and lets you add and remove controllers with `kafka-metadata-quorum.sh add-controller` and `remove-controller`. Which one you have is fixed when the storage is formatted, and Kafka 4.1 added a way to upgrade a static quorum to a dynamic one. (**Documented**: `docs/operations/kraft.md`, "Static versus Dynamic KRaft Quorums".) Upgrading the feature version is a task for [[07 - Operations and Upgrades]]; Strimzi's handling of it is in [[06 - Kafka on Kubernetes with Strimzi]].

### Where ZooKeeper went (history only)

Before KRaft, Kafka stored its metadata in a separate Apache ZooKeeper ensemble, and one broker acted as controller. KRaft was declared production-ready in 3.3. Kafka 4.0 removed ZooKeeper mode entirely; 3.9 is the last "bridge" release that can migrate a ZooKeeper cluster to KRaft (**Documented**: `docs/getting-started/upgrade.md`, `docs/operations/kraft.md`). Old blog posts, Stack Overflow answers and Helm charts that mention `zookeeper.connect` describe a Kafka that no longer exists. Strimzi 1.3.1 deploys Kafka 4.3.2 by default (`src/strimzi/kafka-versions.yaml`), so everything in this series is KRaft.

## Topics, partitions and offsets

A topic is a named stream of records, such as `orders`. Kafka does not care what is inside the records; keys and values are opaque bytes to the broker. Turning objects into bytes is the client's job (serializers, and in Connect, converters: [[09 - Connect Data Handling]], [[16 - Schemas and Schema Registry]]).

Each topic has a fixed number of partitions, numbered from 0. Each partition is an independent, ordered, append-only log. Three consequences follow:

1. **Ordering is per partition only.** Kafka guarantees that consumers read a partition's records in the order they were written. There is no order across partitions.
2. **Keys choose partitions.** The producer picks the partition. With a key, the default partitioner hashes the key, so all records with the same key land in the same partition and stay in order. Details are in [[02 - Producers]].
3. **Partitions are the unit of parallelism.** Within one consumer group, one partition is read by at most one consumer at a time, so a topic with 12 partitions supports at most 12 active consumers in a group. (Share groups relax this; see [[03 - Consumers and Groups]].)

Inside a partition each record gets an offset: 0, 1, 2 and so on. The offset is the record's permanent address. Compaction and retention can remove records, but they never renumber the rest (design doc, "What guarantees does log compaction provide?"). A consumer's progress in a partition is just one number, the offset of the next record it wants. That is why consumers can rewind and re-read, and why "acknowledging" in Kafka is cheap (design doc, "Consumer Position").

Records are not deleted when read. Every topic has a retention policy, by time, by size, or by key (compaction), set per topic ([[04 - Storage and Retention]]).

## Records, batches and the log

### The record

A record has (introduction doc and `docs/implementation/message-format.md`):

| Field | Notes |
|---|---|
| Key | Optional bytes. Drives partitioning and compaction. |
| Value | Optional bytes. A record with a key and a null value is a tombstone, which means "delete this key" in a compacted topic. |
| Timestamp | Set by the producer (`CreateTime`) or by the broker on append (`LogAppendTime`), per the topic's `message.timestamp.type`. |
| Headers | Optional ordered list of string key and byte-array value pairs. Connect and tracing tools use them. |
| Offset | Assigned by the broker when the record is appended. |

### The record batch

Producers always send records inside record batches, even when a batch holds a single record, and the broker stores and serves the same batches. The batch header carries, among other fields (`message-format.md`):

- `baseOffset` and `lastOffsetDelta`: the offsets the batch covers.
- `partitionLeaderEpoch`: the leader epoch when the batch was written.
- `attributes`: the compression codec (none, gzip, snappy, lz4, zstd), whether the batch is transactional, and whether it is a control batch.
- `producerId`, `producerEpoch`, `baseSequence`: used for idempotent and transactional producers to drop duplicates ([[02 - Producers]]).
- `crc`: a CRC-32C (Castagnoli) checksum over the batch. A CRC (cyclic redundancy check) is a checksum that detects corrupted bytes.

Control batches hold markers, not data. Types 0 and 1 are the ABORT and COMMIT markers that end a transaction; types 2 to 6 are used internally by KRaft (`message-format.md`; `clients/src/main/java/org/apache/kafka/common/record/internal/ControlRecordType.java`). Consumers never see control records directly, but they occupy offsets, which is why a transactional topic can show offset gaps.

Compression is end to end. The producer compresses a whole batch. The broker decompresses it to validate it (for example, that the record count matches the header), then writes it to disk still compressed, and consumers receive it compressed (design doc, "End-to-end Batch Compression"). The topic setting `compression.type` defaults to `producer`, which keeps the producer's codec. Setting a different codec on the topic makes the broker recompress, which costs CPU.

The largest batch a broker accepts is set by `message.max.bytes` on the broker or `max.message.bytes` on the topic. The default is 1 MiB plus the 12-byte log overhead, measured after compression (`ServerLogConfigs.MAX_MESSAGE_BYTES_DEFAULT`; `TopicConfig.MAX_MESSAGE_BYTES_DOC`).

### The log on disk

Each partition replica is a directory named `<topic>-<partition>` under one of the broker's `log.dirs`. Inside, the log is split into segment files named after the first offset they contain, such as `00000000000000000000.log`, each with an offset index (`.index`) and a time index (`.timeindex`) (`docs/implementation/log.md`; `hardware-and-os.md`). New data is only ever appended to the newest segment, the active segment. When it reaches `log.segment.bytes` (default 1 GiB) or `log.roll.hours` (default 7 days), Kafka closes it and starts a new one (`LogConfig.java` lines 126-129). Retention deletes whole closed segments, never single records. Segments, indexes, retention and compaction are covered in [[04 - Storage and Retention]].

### Why this is fast: page cache and zero copy

The design doc explains two choices that shape all of Kafka's hardware needs:

- **Page cache, not heap.** Kafka writes every record to the filesystem immediately, which in practice means into the Linux page cache, and lets the kernel flush to disk in the background. It keeps no large cache of its own on the Java heap. The doc's reasoning: Java objects are memory-hungry and garbage collection gets slow with large heaps, while the page cache uses all free RAM, survives a broker restart, and makes reads of recent data come from memory (design doc, "Don't fear the filesystem!").
- **Zero copy.** Because the on-disk format is the same as the network format, a broker can hand file data straight from page cache to the socket with the `sendfile` system call, with no copy into the Java process. With consumers caught up, the doc says "you will see no read activity on the disks whatsoever". The exception: "`sendfile` is not used when SSL is enabled", because TLS (Transport Layer Security, the protocol behind SSL listeners) encryption happens in user space (design doc, "Efficiency").

By default Kafka does not fsync (force data to physical disk) on each write. Durability comes from replication, not from local flushes: "durability in Kafka does not require syncing data to disk, as a failed node will always recover from its replicas" (`hardware-and-os.md`, "Application vs. OS Flush Management"). The flush settings and their trade-offs are in [[04 - Storage and Retention]].

## Replication: leaders, followers, ISR and the high watermark

### Leaders and followers

Each partition has a replication factor, set per topic. The intro doc calls RF 3 "a common production setting". One replica is the leader and the rest are followers. All writes go to the leader. Followers fetch from the leader the same way a consumer does and append what they get to their own logs, so all replicas hold the same records at the same offsets, apart from a few not-yet-replicated records at the end of the leader's log (design doc, "Replication").

Leadership is spread across brokers so that each broker leads its fair share of partitions. The first replica in a partition's assigned list is its preferred leader. With `auto.leader.rebalance.enable=true` (the default), the controller checks every `leader.imbalance.check.interval.seconds` (default 300) and moves leadership back to preferred leaders (`ReplicationConfigs.java`). That is why leadership drifts after a broker restart and then returns.

By default consumers also read from the leader. Kafka can let consumers read from a nearby follower instead, which saves cross-zone traffic on AWS. This needs `replica.selector.class` set on brokers (the default returns the leader) and `client.rack` on consumers. The rack-aware implementation is `org.apache.kafka.common.replica.RackAwareReplicaSelector`. The cost trade-off is in [[05 - Hardware and Sizing on AWS]].

### Three offsets per replica

| Offset | Defined per | Meaning |
|---|---|---|
| Log end offset (LEO) | each replica | The offset the next appended record will get. On the leader it moves on every produce. |
| High watermark (HW) | the partition, kept by the leader | The smallest LEO among ISR members (the leader also counts caught-up replicas that are about to join the ISR). Every record below it is on all ISR members. |
| Last stable offset (LSO) | the partition | The first offset that belongs to a still-open transaction, or the HW if none is open. |

The leader computes the HW in `Partition.maybeIncrementLeaderHW` (`core/src/main/scala/kafka/cluster/Partition.scala` lines 1010-1053). Followers learn the HW from the leader's fetch responses.

What each reader can see (`server-common/src/main/java/org/apache/kafka/server/storage/log/FetchIsolation.java`):

| Reader | Reads up to |
|---|---|
| Follower replica | LEO of the leader (it must copy everything) |
| Consumer with `isolation.level=read_uncommitted` (default) | HW |
| Consumer with `isolation.level=read_committed` | LSO |

### The ISR and what "committed" means

The leader keeps a list of replicas that are "in sync". A follower stays in the ISR while two things hold: its broker keeps its session with the controller, and it keeps up with the leader. The docs: "If a follower hasn't sent any fetch requests or hasn't consumed up to the leader's log end offset for at least this time, the leader will remove the follower from ISR", where "this time" is `replica.lag.time.max.ms`, default 30000 ms (`ReplicationConfigs.java`). A follower that dies is removed sooner, when the controller fences its broker after `broker.session.timeout.ms`.

A record is committed when every ISR member has it, which is when the HW passes it. The docs promise: "a committed message will not be lost, as long as there is at least one in sync replica alive, at all times" (design doc, "Replication").

Kafka's ISR approach differs from majority voting. With an ISR of f + 1 replicas, Kafka tolerates f failures without losing committed data. A majority quorum would need 2f + 1 copies. The price is that a write waits for every ISR member, including the slowest, until that member is dropped from the ISR (design doc, "Replicated Logs: Quorums, ISRs, and State Machines").

### acks and min.insync.replicas

Two settings decide when a write is "done". They are introduced here and tuned in [[02 - Producers]] and [[04 - Storage and Retention]].

- The producer's `acks` (default `all`; `ProducerConfig.java`) says what the producer waits for: `0` nothing, `1` the leader's own write, `all` (same as `-1`) every current ISR member.
- The topic's `min.insync.replicas` (default 1) is the smallest ISR size at which an `acks=all` write is accepted. Below it, `acks=all` producers get `NotEnoughReplicas` or `NotEnoughReplicasAfterAppend` errors (`TopicConfig.MIN_IN_SYNC_REPLICAS_DOC`).

The same doc adds: "Regardless of the `acks` setting, the messages will not be visible to the consumers until they are replicated to all in-sync replicas and the `min.insync.replicas` condition is met." In the code, the leader refuses to advance the HW at all while the partition is under min ISR (`Partition.scala` lines 1011-1014). So with too few in-sync replicas, even `acks=1` writes are stored on the leader but stay invisible to consumers.

The documented typical setup is RF 3, `min.insync.replicas=2`, `acks=all`: a majority of replicas must have a write before the producer is told it succeeded and before consumers can see it (`TopicConfig.MIN_IN_SYNC_REPLICAS_DOC`).

> [!warning] The code caps `min.insync.replicas` at the replication factor
> If a topic's `min.insync.replicas` is larger than its replication factor (for example RF 1 with `min.insync.replicas=2`), the broker uses min(RF, `min.insync.replicas`) and keeps accepting writes. The docs do not say this. Such a topic has the durability of its RF, not of its `min.insync.replicas`. See [Where documentation and code differ](#where-documentation-and-code-differ).

### Leader election, ELR and unclean election

When a leader fails, the controller picks a new leader. Historically only ISR members were eligible. Kafka 4.0 added Eligible Leader Replicas (ELR, KIP-966 part 1), enabled by default on new clusters from 4.1. Because the HW never advances while the ISR is below `min.insync.replicas`, some replicas that dropped out of the ISR can be proven to hold every committed record. The controller stores them as the ELR. The documented election order is: an ISR member if the ISR is not empty; otherwise an unfenced ELR member; otherwise the last known leader if it is unfenced (`docs/operations/eligible-leader-replicas.md`). The code follows the same order (`metadata/src/main/java/org/apache/kafka/controller/PartitionChangeBuilder.java` lines 256-321). Enabling ELR also changes where `min.insync.replicas` may be set: it becomes a cluster-level setting and broker-level values are removed. [[04 - Storage and Retention]] covers this and [[07 - Operations and Upgrades]] covers the feature flag.

If no ISR or ELR member is available, the partition goes offline and waits. The alternative, unclean leader election, lets an out-of-sync replica lead and accepts that committed records can be lost. It is off by default: `unclean.leader.election.enable=false` (`LogConfig.DEFAULT_UNCLEAN_LEADER_ELECTION_ENABLE`). The design doc frames this as a choice between availability and consistency (design doc, "Unclean leader election: What if they all die?").

### Leader epochs and truncation

Each leader change increases the partition's leader epoch, and every batch records the epoch it was written in. When a former leader comes back, or a follower restarts, it asks the current leader where their logs diverge (the OffsetsForLeaderEpoch request) and truncates any records the new leader never had (`core/src/main/scala/kafka/server/AbstractFetcherThread.scala` around line 201). Those truncated records were never committed, so no consumer ever saw them. This is also why a crashed broker does not need all its data intact: it re-syncs before rejoining the ISR (design doc, "Replicated Logs").

## How a produce request flows

```mermaid
sequenceDiagram
  participant P as Producer
  participant N as "Leader: network thread"
  participant Q as "Request queue"
  participant H as "Leader: I/O thread"
  participant G as "Produce purgatory"
  participant F as "Follower brokers"
  P->>N: "ProduceRequest (batches for partitions this broker leads)"
  N->>Q: "enqueue (RequestQueueTimeMs starts)"
  Q->>H: "dequeue"
  H->>H: "validate, assign offsets, append to active segment (LocalTimeMs)"
  alt acks=0
    H-->>P: no response
  else acks=1
    H->>N: response
  else acks=all
    H->>G: "park until HW passes the batch (RemoteTimeMs)"
    F->>H: "Fetch from offset X (shows follower LEO)"
    H->>G: "HW advances, complete request"
    G->>N: response
  end
  N-->>P: "ProduceResponse (ResponseQueueTimeMs, ResponseSendTimeMs)"
```

Step by step:

1. **Client side.** The producer serializes key and value, picks a partition, and adds the record to an in-memory batch for that partition. A sender thread groups ready batches by leader broker and sends one ProduceRequest per broker ([[02 - Producers]]). The client found the leaders from cluster metadata, described below.
2. **Network thread.** Each broker listener has its own pool of `num.network.threads` (default 3) network threads that read requests off sockets and write responses back. A finished request goes onto the shared request queue. If `queued.max.requests` (default 500) requests are already queued, network threads stop reading more (`SocketServerConfigs.java`). The broker handles one request at a time per connection, so responses come back in request order (`docs/design/protocol.md`, "Network").
3. **I/O thread.** One of `num.io.threads` (default 8) request handler threads takes the request (`ServerConfigs.java`). It checks authorization and quotas, validates each batch (CRC, record count, sequence numbers, size against `max.message.bytes`), assigns offsets, and appends the batch to the partition's active segment in the page cache. A request sent to a broker that is not the leader fails with `NOT_LEADER_OR_FOLLOWER`, and the client refreshes its metadata and retries.
4. **Waiting for replication.** With `acks=0` the broker sends no response at all; if something fails it closes the connection so the producer refreshes its metadata (`KafkaApis.scala` lines 506-515). With `acks=1` it responds now. With `acks=all` it parks the request in the produce purgatory until the HW passes the last offset of the batch, or until the producer's request timeout (the producer's `request.timeout.ms`, default 30000) expires.
5. **Followers fetch.** Follower brokers' fetcher threads (`num.replica.fetchers`, default 1 per source broker) send Fetch requests to the leader. Each fetch carries the follower's next offset, which tells the leader the follower's LEO. When the slowest ISR member has the batch, the leader advances the HW, which completes the waiting produce request.
6. **Response.** The response goes back through the response queue and a network thread to the producer.

The broker's request metrics measure exactly these phases. `TotalTimeMs` for `request=Produce` is split into `RequestQueueTimeMs` (step 2 to 3), `LocalTimeMs` (step 3), `RemoteTimeMs` ("non-zero for produce requests when ack=-1", step 4 and 5), `ResponseQueueTimeMs` and `ResponseSendTimeMs` (step 6) (`docs/operations/monitoring.md`). When produce latency goes up, the largest of these tells you whether the broker is CPU-starved (queue time), disk-slow (local time) or waiting on a slow follower (remote time).

The producer's `request.timeout.ms` docs add: "This should be larger than `replica.lag.time.max.ms` (a broker configuration) to reduce the possibility of message duplication due to unnecessary producer retries." Both default to 30000 ms.

## How a fetch request flows

```mermaid
sequenceDiagram
  participant C as Consumer
  participant L as "Leader broker"
  participant PC as "Page cache / disk"
  C->>L: "Fetch: partition p from offset X, min bytes, max wait"
  L->>PC: "read from offset X up to HW (or LSO)"
  alt enough bytes available
    L-->>C: "records (zero copy unless TLS)"
  else not enough bytes yet
    L->>L: "park in fetch purgatory up to max wait"
    L-->>C: "records, or empty response at timeout"
  end
  C->>C: "deserialize, process"
  C->>L: "OffsetCommit to group coordinator (separate request)"
```

1. **The consumer asks.** It sends a Fetch request to the leader of each partition it owns, naming the offset to start from in each. A single request can cover many partitions on the same broker.
2. **The broker reads.** An I/O thread finds the segment containing the offset with the segment's index, and reads forward up to the HW, or the LSO for `read_committed` consumers. Size limits apply per partition (`max.partition.fetch.bytes`, default 1 MiB) and per response (`fetch.max.bytes`, default 50 MiB), but the broker always returns at least one whole batch so the consumer cannot get stuck behind a large one (`ConsumerConfig.java`).
3. **Long poll.** If less than `fetch.min.bytes` (default 1 byte) is available, the request waits in the fetch purgatory for up to `fetch.max.wait.ms` (default 500 ms). This avoids busy-polling an idle topic (design doc, "Push vs. pull").
4. **The data goes out.** For recent data the bytes come from page cache. On a plaintext listener they go to the socket with `sendfile`. On a TLS listener they are copied through the JVM (Java virtual machine) and encrypted, which costs CPU and heap.
5. **The consumer tracks its position.** It processes records and later commits its position to the group coordinator, which writes it to `__consumer_offsets`. That commit is a separate request and has nothing to do with the record being "committed" in the replication sense ([[03 - Consumers and Groups]]).

Follower replication uses the same Fetch request. In the request metrics it appears as `request=FetchFollower`, while consumer fetches appear as `request=FetchConsumer`. A follower fetch differs in three ways: it reads up to the leader's LEO rather than the HW, it uses `replica.fetch.max.bytes` (default 1 MiB per partition) and `replica.fetch.wait.max.ms` (default 500 ms), and the offset it asks for is how the leader learns the follower's progress.

If a consumer asks for an offset that no longer exists, for example because retention deleted it, the broker returns an offset-out-of-range error and the consumer's `auto.offset.reset` policy decides where to restart ([[03 - Consumers and Groups]]).

## How clients find the cluster

A client is configured with `bootstrap.servers`, a short list of broker addresses. It connects to any one of them and sends a Metadata request. Any broker can answer, from its copy of the metadata, with every broker's advertised address and the leader of every partition the client asked about. The client caches this and refreshes it when a request fails with a "not leader" error or a connection fails (`docs/design/protocol.md`, "Partitioning and bootstrapping").

Two consequences matter on Kubernetes:

- **Advertised listeners must be reachable by the client.** A broker tells clients to connect to its `advertised.listeners` address. If that is a pod IP or an internal DNS name that the client cannot reach, the bootstrap connection succeeds but every produce or fetch fails. This is the most common cause of "can connect but cannot produce". Strimzi generates listener settings per listener type ([[06 - Kafka on Kubernetes with Strimzi]]).
- **Clients talk to every broker that leads a partition they use.** There is no proxy tier; the producer "sends data directly to the broker that is the leader for the partition without any intervening routing tier" (design doc, "Load balancing"). A load balancer can serve as the bootstrap address, but each broker still needs its own reachable address.

The protocol is versioned per request type. Clients and brokers negotiate the highest version both support, which is why new clients can usually talk to older brokers and the other way round. Kafka 4.0 removed very old protocol versions: clients, including Connect and Streams, must be 2.1 or newer to talk to 4.x brokers (`docs/getting-started/upgrade.md`, "Upgrading to 4.0").

## Groups, coordinators and other internal topics

These terms are defined here and explained in their own files:

| Thing | What it is | File |
|---|---|---|
| Consumer group | Consumers with the same `group.id` that divide partitions between themselves. | [[03 - Consumers and Groups]] |
| Group coordinator | The broker that leads the `__consumer_offsets` partition that a group's ID maps to. It manages membership and stores offsets. | [[03 - Consumers and Groups]] |
| Share group | A newer group type in which several consumers may read the same partition and records are acknowledged one by one. | [[03 - Consumers and Groups]] |
| Transaction coordinator | The broker that manages a transactional producer's state in `__transaction_state`. | [[02 - Producers]] |
| Connect internal topics | Topics a Connect cluster uses for its configs, offsets and status. | [[08 - Connect Architecture]] |
| `__cluster_metadata` | The KRaft metadata log. It lives on controllers and brokers, but you never produce to it or consume it yourself. | this file |

## What each role needs: CPU, memory, disk and network

This section gives the reasoning and the documented numbers. AWS instance and volume choices, with fetched specifications, are in [[05 - Hardware and Sizing on AWS]].

| Resource | Broker | Controller |
|---|---|---|
| CPU | Request handling, CRC checks, decompression to validate batches, recompression if the topic codec differs, and TLS encryption (TLS also disables zero copy). Thread pools: network threads per listener, I/O threads, replica fetchers, log cleaner. | Light in normal running. It processes heartbeats and metadata changes, and the work grows with the number of partitions and brokers. |
| Memory | A modest JVM heap plus as much free RAM as possible for the page cache. The docs' estimate of the memory needed to buffer active readers and writers is `write_throughput * 30` (30 seconds of writes). | The docs: "5GB of main memory ... is sufficient" for a typical cluster. Controllers keep all metadata in memory. |
| Disk | Sequential appends and reads. "In general disk throughput is the performance bottleneck". Keep Kafka data on its own drives, away from OS and application logs. Capacity is ingress × retention × RF. | The docs: "5GB of disk space on the metadata log directory is sufficient" for a typical cluster. |
| Network | In: producer traffic plus replication traffic from leaders. Out: consumer traffic plus replication traffic to followers. Usually the first limit on cloud instances. | Small: metadata replication and heartbeats. |

The sources are `docs/operations/hardware-and-os.md` ("Hardware and OS", "Disks and Filesystem"), `docs/operations/kraft.md` ("Deploying Considerations") and the design doc.

More documented operating-system guidance from `hardware-and-os.md`:

- **File descriptors.** "We recommend at least 100000 allowed file descriptors for the broker processes as a starting point." Every segment file and every connection uses one.
- **Memory maps.** Each log segment uses two memory-map areas for its index files. The docs warn that 50,000 partitions on one broker need at least 100,000 map areas and "likely cause broker crash with OutOfMemoryError (Map failed)" on systems where `vm.max_map_count` is around 65535.
- **Filesystem.** XFS showed better latency than ext4 in the docs' tests (160 ms against 250 ms+ "Request Local Time"). Mount data directories with `noatime`.
- **JVM.** Java 17, 21 and 25 are fully supported for the broker. The docs show a G1 garbage collector example with a 6 GB heap from a large LinkedIn cluster (`docs/operations/java-version.md`). The plain `kafka-server-start.sh` script defaults to a 1 GB heap (`bin/kafka-server-start.sh`). The heap matters less than the page cache, because Kafka keeps data in the page cache, not on the heap. A garbage collector (GC) is the part of the JVM that frees unused memory. JVM tuning is not needed for a first deployment.

One documented security point affects disks: in KRaft mode "Kafka stores sensitive data in records, and the data is not encrypted in Kafka" (`docs/getting-started/zk2kraft.md`, "Configurations"). The metadata log on controllers and brokers therefore holds dynamic configuration values in plain form. **Rule of thumb:** encrypt the controller and broker volumes at the storage layer and restrict who can read them ([[19 - Security, Monitoring and the Wider Family]]).

## Worked examples

### 1. The high watermark, offset by offset

> [!info] Illustrative. Built from the replication rules in the design doc and `Partition.maybeIncrementLeaderHW`. It is a simplified model: it ignores timing and fetch sizes.

Topic `orders`, partition 0, RF 3, `min.insync.replicas=2`. Broker 1 leads, brokers 2 and 3 follow. ISR = {1, 2, 3}. All replicas have offsets 0 to 6, so every LEO is 7 and HW = 7.

| Step | Event | LEO 1 / 2 / 3 | HW | Who sees what |
|---|---|---|---|---|
| 1 | Producer (`acks=all`) sends one batch of 3 records. The leader appends them as offsets 7, 8, 9. | 10 / 7 / 7 | 7 | Consumers read up to offset 6. The producer waits. |
| 2 | Broker 2 fetches from offset 7, gets 7 to 9, appends them. | 10 / 10 / 7 | 7 | The leader only learns broker 2's LEO from its next fetch. |
| 3 | Broker 2 fetches from offset 10. The leader now knows LEO 2 = 10. | 10 / 10 / 7 | 7 | HW is the minimum LEO over the ISR, which is still 7 (broker 3). |
| 4 | Broker 3 fetches from 7 and then from 10. | 10 / 10 / 10 | 10 | Offsets 7 to 9 are committed. The producer gets its response. Consumers can read 7 to 9. |

Now suppose broker 3 hangs but keeps its controller session. The leader waits for it on every `acks=all` write until `replica.lag.time.max.ms` (30 s) passes, then removes it from the ISR. ISR = {1, 2}, which is still at least 2, so writes continue. **Rule of thumb** that follows from this: a sick but alive follower can add up to about 30 seconds of produce latency before Kafka routes around it. Watch `RemoteTimeMs` and `IsrShrinksPerSec` to spot it.

### 2. How many failures can I survive?

> [!info] Illustrative. Arithmetic from `kraft.md` (2N + 1 controllers) and the `min.insync.replicas` docs.

Cluster: 3 controllers, 6 brokers, topics with RF 3 and `min.insync.replicas=2`, producers with `acks=all`.

| Failed at the same time | Controllers (need a majority of 3, which is 2) | A partition whose 3 replicas include the failed brokers |
|---|---|---|
| 1 controller | 2 of 3 left: quorum works | not affected |
| 2 controllers | 1 of 3 left: no majority, so no metadata changes can be committed | see the question callout below |
| 1 broker holding a replica | not affected | ISR 2 ≥ 2: reads and writes continue |
| 2 brokers holding replicas of the same partition | not affected | ISR 1 < 2: `acks=all` writes fail with NotEnoughReplicas, and the HW stops, so new data is invisible. Already committed data is still readable. |
| 3 brokers holding all its replicas | not affected | Offline: no leader. It waits for an ISR or ELR replica to return, unless unclean election is enabled. |

With the replicas of each partition spread across three availability zones (rack awareness, [[06 - Kafka on Kubernetes with Strimzi]]), losing one whole zone costs one replica per partition, and the "1 broker" row applies to every partition.

> [!question] Verify against current documentation
> The 4.3 docs do not describe in detail how brokers behave while the controller quorum has no majority, for example whether existing leaders keep serving and for how long. What is clear is that leader elections, ISR changes and topic changes need the controller. Treat losing a controller majority as an outage to fix at once, not a state to run in.

### 3. Back-of-envelope traffic for a small cluster

> [!info] Illustrative. Built from the replication model in the design doc and the `write_throughput * 30` memory rule in `hardware-and-os.md`. The numbers are placeholders; real sizing is in [[05 - Hardware and Sizing on AWS]].

Assumptions: 3 brokers, producers write 10 MB/s in total, RF 3, two consumer groups each read everything, retention 3 days, leaders evenly spread, consumers read from leaders.

- Producer traffic into the cluster: 10 MB/s.
- Replication: each byte goes to 2 followers, so 2 × 10 = 20 MB/s leaves leaders and enters followers.
- Consumer traffic out: 2 groups × 10 = 20 MB/s.
- Network in per broker: (10 + 20) / 3 = 10 MB/s.
- Network out per broker: (20 replication + 20 consumers) / 3 ≈ 13.3 MB/s.
- Disk writes per broker: every broker stores a third of 3 copies, so 10 MB/s.
- Data stored per copy: 10 MB/s × 259,200 s (3 days) = 2,592,000 MB ≈ 2.6 TB. Three copies give ≈ 7.8 TB across the cluster, ≈ 2.6 TB per broker before headroom.
- Page cache, by the docs' 30-second rule: 10 MB/s written per broker × 30 s = 300 MB per broker. This is a floor, not a target. Consumers that read data a few minutes old also need it in cache to avoid disk reads.

The pattern to remember: network in ≈ ingress × RF / brokers, and network out ≈ (ingress × (RF − 1) + ingress × consumer groups) / brokers. Add TLS overhead, compression ratio and headroom on top.

### 4. Reading the quorum status

> [!info] Illustrative. The output is the docs' own example from `kraft.md`, "Metadata Quorum Tool". The command is shown as an example only.

```bash
bin/kafka-metadata-quorum.sh --bootstrap-server kafka.example.com:9092 describe --status
```

```text
ClusterId:              fMCL8kv1SWm87L_Md-I2hg
LeaderId:               3002
LeaderEpoch:            2
HighWatermark:          10
MaxFollowerLag:         0
MaxFollowerLagTimeMs:   -1
CurrentVoters:          [{"id": 3000, ...}, {"id": 3001, ...}, {"id": 3002, ...}]
CurrentObservers:       [{"id": 0, ...}, {"id": 1, ...}, {"id": 2, ...}]
```

How to read it: node 3002 is the active controller (`LeaderId`). `LeaderEpoch` is 2; it rises with every controller election, so a fast-rising value means the controllers keep re-electing. The metadata log is committed up to offset 10 (`HighWatermark`, the same concept as for data partitions). The three voters are the controllers and the three observers are the brokers. If `CurrentVoters` has fewer entries than you deployed, or `MaxFollowerLag` keeps growing, the quorum needs attention.

### 5. What a minimal KRaft configuration contains

> [!info] Illustrative. Built from the controller example in `kraft.md` and the "essential configurations" list in `docs/configuration/broker-configs.md`. Strimzi generates these files for you; this shows what the generated settings mean.

A dedicated controller:

```properties
process.roles=controller
node.id=1
listeners=CONTROLLER://controller1.example.com:9093
controller.listener.names=CONTROLLER
controller.quorum.bootstrap.servers=controller1.example.com:9093,controller2.example.com:9093,controller3.example.com:9093
metadata.log.dir=/var/lib/kafka/metadata
```

A dedicated broker:

```properties
process.roles=broker
node.id=4
log.dirs=/var/lib/kafka/data-0
listeners=PLAINTEXT://:9092
advertised.listeners=PLAINTEXT://broker4.example.com:9092
controller.listener.names=CONTROLLER
controller.quorum.bootstrap.servers=controller1.example.com:9093,controller2.example.com:9093,controller3.example.com:9093
broker.rack=us-east-1a
```

Each line maps to a concept above: the role, the node's identity, where data lives, how clients reach it (listener and advertised listener), how it finds the quorum, and its failure domain. Before first start, each node's storage is formatted with the cluster ID by `kafka-storage.sh format`. Kafka no longer formats empty directories automatically, so that an empty disk cannot silently join the quorum (`kraft.md`, "Provisioning Nodes").

## Recommended starting points

These are starting points for a production cluster on Strimzi, not final tuning. Each has its default, when to change it and the risk.

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Node roles | none | Dedicated controllers and dedicated brokers, no combined nodes | **Documented**: `kraft.md`, "Deploying Considerations" | Development or test clusters may use combined mode | Combined nodes cannot be rolled or scaled separately; a broker problem can take a controller with it |
| Number of controllers | none | 3 (or 5 to survive 2 failures) | **Documented**: `kraft.md` | Go to 5 if two controllers can fail together, for example in a 2-zone layout | Even numbers add cost without adding tolerance |
| Topic replication factor | `default.replication.factor=1` | 3 | **Documented**: intro doc, "a common production setting" | Lower only for throwaway data | RF 1 loses data when one broker's disk is lost |
| `min.insync.replicas` | 1 | 2 with RF 3 | **Documented**: `TopicConfig.MIN_IN_SYNC_REPLICAS_DOC` typical scenario | Use 1 only if availability matters more than durability | Too high blocks writes when one replica is down; values above RF are silently capped (see warning above) |
| Producer `acks` | `all` | Keep `all` for data you cannot lose | **Documented**: `ProducerConfig` acks doc | `1` or `0` only for lossy, latency-critical data | Lower acks can lose acknowledged writes on leader failure |
| `unclean.leader.election.enable` | false | Keep false | **Documented**: design doc | Only per topic, only where availability beats correctness | Silently drops committed records |
| `replica.lag.time.max.ms` | 30000 | Keep the default | **Documented** default; change is a **Rule of thumb** | Lower to drop slow followers sooner (lower produce tail latency); raise if healthy followers keep flapping out of the ISR | Too low causes ISR flapping and more under-min-ISR events; too high lets a sick follower stall `acks=all` writes longer |
| `broker.session.timeout.ms` / `broker.heartbeat.interval.ms` | 9000 / 2000 | Keep the defaults | **Documented** defaults (`KRaftConfigs.java`) | Raise the timeout only if brokers are fenced by short pauses such as long GC or node pressure | Higher means slower failover after a real crash |
| `num.network.threads` / `num.io.threads` | 3 / 8 | Keep, then watch idle metrics | **Documented**: monitoring docs say idle ratios "ideally > 0.3" | Raise when `NetworkProcessorAvgIdlePercent` or `RequestHandlerAvgIdlePercent` stays below 0.3 and the CPU has room | More threads on too few cores only adds contention |
| File descriptor limit | OS default | ≥ 100000 | **Documented**: `hardware-and-os.md` | Raise with partition and connection count | Broker fails with too many open files |
| Data filesystem | n/a | XFS, mounted `noatime` | **Documented**: `hardware-and-os.md` | — | ext4 tuning options in the docs trade crash safety for speed |
| Rack labels | none | `broker.rack` = availability zone, so replicas span zones | **Rule of thumb**: one replica per zone survives a zone loss; test by comparing each partition's replica broker IDs from `kafka-topics.sh --describe` with each broker's zone | — | Without rack labels, all copies of a partition can sit in one zone |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `UnderReplicatedPartitions` > 0 on some brokers | A broker is down, or a follower cannot keep up (disk, network or CPU limits, too few replica fetchers) | Find which broker is missing from the ISRs (`kafka-topics.sh --describe --under-replicated-partitions`). Restore it or remove the bottleneck. |
| Producers get `NotEnoughReplicas` / `NotEnoughReplicasAfterAppend` | ISR below `min.insync.replicas` | Bring replicas back. Do not lower `min.insync.replicas` as a first reflex; it trades durability away. |
| Consumers stop seeing new data, but producers with `acks=1` succeed | Partition under min ISR: the HW does not advance | Same as above. Check `UnderMinIsrPartitionCount`. |
| `OfflinePartitionsCount` > 0 | No ISR or ELR replica is alive for those partitions | Recover the brokers that held them. Unclean election is a last resort that loses data ([[04 - Storage and Retention]]). |
| Producers see `NOT_LEADER_OR_FOLLOWER` and retries for a few seconds | Leadership moved (restart, fencing, preferred-leader rebalance) | Normal and short-lived. Make sure client retries and timeouts cover it ([[02 - Producers]]). If constant, look for flapping brokers. |
| Clients bootstrap fine but every produce or fetch times out | `advertised.listeners` not reachable from the client | Fix the listener or external access configuration ([[06 - Kafka on Kubernetes with Strimzi]]). |
| Broker repeatedly fenced and unfenced | Heartbeats missing the 9 s session: long pauses, CPU throttling of the pod, network trouble to controllers | Check pod CPU limits and throttling, GC logs, and node health. Check `FencedBrokerCount` on controllers. |
| `ActiveControllerCount` is 0 on every controller | Controller quorum has no majority | Restore controllers. Do not format a controller's metadata disk until a majority has the committed data (`hardware-and-os.md`, "Replace KRaft Controller Disk"). |
| Broker crashes with `OutOfMemoryError (Map failed)` | Too many segments for `vm.max_map_count` | Raise `vm.max_map_count`, reduce partitions per broker, or use larger segments ([[04 - Storage and Retention]]). |
| Produce `RemoteTimeMs` high, `LocalTimeMs` normal | `acks=all` waiting on a slow follower | Find the lagging follower (`MaxLag`, `IsrShrinksPerSec`) and fix its broker. |
| Produce `RequestQueueTimeMs` high and handler idle near 0 | I/O threads saturated (CPU, or slow disk appends) | Add CPU or brokers, check disk latency, then consider `num.io.threads`. |
| `RecordTooLargeException` on the producer | Batch larger than `max.message.bytes` / `message.max.bytes` | Raise the limit on the topic or shrink batches. Consumers and replica fetchers already accept at least one oversized batch. |

## Debugging

### Evidence to collect first

1. Which partitions are affected, and are they under-replicated, under min ISR or offline? `kafka-topics.sh --bootstrap-server <host:9092> --describe --under-replicated-partitions` (also `--under-min-isr-partitions`, `--unavailable-partitions`; flags from `tools/src/main/java/org/apache/kafka/tools/TopicCommand.java`).
2. Is the controller quorum healthy? `kafka-metadata-quorum.sh --bootstrap-server <host:9092> describe --status` and `describe --replication` (`kraft.md`).
3. Which brokers are fenced? `FencedBrokerCount` and `ActiveBrokerCount` on the controllers.
4. Where does request time go? The `RequestMetrics` breakdown for `Produce`, `FetchConsumer` and `FetchFollower`.
5. Broker and controller logs around the time the problem started, plus Kubernetes events for the pods (restarts, evictions, OOM kills).

All commands here are examples to read, not to run against a live cluster from this page. On Strimzi they run inside a broker pod.

### Metrics that map to this file's concepts

All names come from `docs/operations/monitoring.md` and are registered in the 4.3.2 code.

| Concept | Metric (MBean) | Healthy value |
|---|---|---|
| Controller leadership | `kafka.controller:type=KafkaController,name=ActiveControllerCount` | 1 on exactly one controller, 0 on the rest |
| Fenced brokers | `kafka.controller:type=KafkaController,name=FencedBrokerCount` | 0 |
| Offline partitions | `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` | 0 |
| ELR elections | `kafka.controller:type=ControllerStats,name=ElectionFromEligibleLeaderReplicasPerSec` | 0 normally |
| Unclean elections | `kafka.controller:type=ControllerStats,name=UncleanLeaderElectionsPerSec` | 0 |
| Leader imbalance | `kafka.controller:type=KafkaController,name=PreferredReplicaImbalanceCount` | near 0 after rebalance |
| Broker metadata freshness | `kafka.server:type=broker-metadata-metrics` attribute `last-applied-record-lag-ms` | small and stable |
| Under-replication | `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` | 0 |
| Min ISR | `kafka.server:type=ReplicaManager,name=UnderMinIsrPartitionCount` | 0 |
| ISR churn | `kafka.server:type=ReplicaManager,name=IsrShrinksPerSec`, `IsrExpandsPerSec` | 0 outside restarts |
| Follower lag | `kafka.server:type=ReplicaFetcherManager,name=MaxLag,clientId=Replica` | about one batch |
| Request phases | `kafka.network:type=RequestMetrics,name={TotalTimeMs,RequestQueueTimeMs,LocalTimeMs,RemoteTimeMs,ResponseQueueTimeMs,ResponseSendTimeMs},request={Produce,FetchConsumer,FetchFollower}` | stable; compare phases |
| Thread saturation | `kafka.network:type=SocketServer,name=NetworkProcessorAvgIdlePercent`, `kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent` | "ideally > 0.3". On Strimzi, the example metrics rules may not export these as you expect: see [[19 - Security, Monitoring and the Wider Family]]. |
| Request backlog | `kafka.network:type=RequestChannel,name=RequestQueueSize` | low |
| Waiting requests | `kafka.server:type=DelayedOperationPurgatory,name=PurgatorySize,delayedOperation={Produce,Fetch}` | stable |

The docs table calls `last-applied-record-lag-ms` "Last Applied Record Lag Ms"; the attribute name is from `server/src/main/java/org/apache/kafka/server/metrics/BrokerServerMetrics.java`. How Strimzi exposes these to Prometheus is covered in [[19 - Security, Monitoring and the Wider Family]].

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| `min.insync.replicas` larger than RF | The partition "will only accept writes if the size of the ISR is above a certain minimum" (design doc, "Availability and Durability Guarantees"), and messages are not visible until "the `min.insync.replicas` condition is met" (`TopicConfig.MIN_IN_SYNC_REPLICAS_DOC`). Neither mentions a cap. | Uses `min(min.insync.replicas, replication factor)` as the effective minimum for the HW check and for rejecting `acks=all` writes (`core/src/main/scala/kafka/cluster/Partition.scala` lines 241-247, used at 238, 968, 1230). | A topic with RF 1 and `min.insync.replicas=2` accepts writes and gives RF-1 durability. Check that every topic's RF is at least its `min.insync.replicas`. |
| Controller metrics from the ZooKeeper era | The general broker metrics table lists `kafka.controller:type=ControllerChannelManager,name=RequestRateAndQueueTimeMs`, `kafka.controller:type=ControllerEventManager,name=EventQueueSize`, and `KafkaController` `TopicsToDeleteCount`, `ReplicasToDeleteCount`, `TopicsIneligibleToDeleteCount`, `ReplicasIneligibleToDeleteCount`, plus `kafka.controller:type=ControllerStats,name=LeaderElectionRateAndTimeMs` (`docs/operations/monitoring.md`, around lines 95-490). | No main (non-test) code in 4.3.2 registers these names. `EventQueueTimeMs` and `EventQueueProcessingTimeMs` do exist (`metadata/src/main/java/org/apache/kafka/controller/metrics/QuorumControllerMetrics.java`). | Alerts or dashboards built on those names will stay empty. Use the "KRaft Controller Monitoring Metrics" table instead. |
| Who can become leader | "Only members of this set [the ISR] are eligible for election as leader" (design doc, "Replicated Logs"). The more specific ELR page adds ELR members and the last known leader when the ISR is empty (`eligible-leader-replicas.md`). | Matches the ELR page: ISR first, then ELR when the ISR is empty, then the last known leader (`metadata/src/main/java/org/apache/kafka/controller/PartitionChangeBuilder.java` lines 256-321, `isValidNewLeader` at 318-321). | On 4.1+ clusters with ELR on, a replica outside the ISR can become leader without an unclean election. This file follows the ELR page. |
| What an offset is | "Each message is uniquely identified by a 64-bit integer offset giving the byte position of the start of this message" (`docs/implementation/log.md`, first paragraph; the same page later says it moved to a per-partition counter). The design doc and `message-format.md` describe logical offsets (`baseOffset`, `offsetDelta`). | Offsets are a per-partition counter assigned on append (`storage/src/main/java/org/apache/kafka/storage/internals/log/LogValidator.java`, `validateMessagesAndAssignOffsets`). | Offsets count records, not bytes. Offset 1,000,000 is the millionth record, whatever the record sizes. |
| Checksum | Recovery checks "the CRC32 of the message payload" per message (`docs/implementation/log.md`, "Guarantees"). | One CRC-32C per record batch, as `message-format.md` says (`clients/src/main/java/org/apache/kafka/common/record/internal/DefaultRecordBatch.java`). | Corruption is detected per batch, not per record. |
| Oversized reads | A read of an abnormally large message "can be retried multiple times, each time doubling the buffer size" (`docs/implementation/log.md`, "Reads"). | The fetch configuration docs and the code return at least the first whole batch even when it exceeds the limit (`ReplicationConfigs.REPLICA_FETCH_MAX_BYTES_DOC`; consumer `fetch.max.bytes` and `max.partition.fetch.bytes` docs in `ConsumerConfig.java`). | A large batch does not stall consumers or followers. Batch size is still capped by `max.message.bytes`. |

## Checklist

- [ ] The cluster runs KRaft with dedicated controller and broker node pools; no combined nodes in production.
- [ ] There are 3 or 5 controllers, never an even number.
- [ ] `kafka-metadata-quorum.sh describe --status` shows every controller in `CurrentVoters` and every broker in `CurrentObservers`.
- [ ] Production topics use RF 3 with `min.insync.replicas=2`, and no topic has `min.insync.replicas` above its RF.
- [ ] Producers of important data use `acks=all` (the default).
- [ ] `unclean.leader.election.enable` is false cluster-wide.
- [ ] `broker.rack` is set to the availability zone, and each partition's replicas sit in different zones.
- [ ] Each broker's advertised listeners are reachable from every client network that uses them.
- [ ] Brokers have free RAM for the page cache well beyond their JVM heap.
- [ ] File descriptor limit ≥ 100000; `vm.max_map_count` is checked against the planned partitions per broker.
- [ ] Data volumes use XFS with `noatime` and hold nothing but Kafka data, and volumes are encrypted.
- [ ] Alerts exist for `UnderReplicatedPartitions`, `UnderMinIsrPartitionCount`, `OfflinePartitionsCount`, `ActiveControllerCount` (sum across controllers ≠ 1) and `FencedBrokerCount`.
- [ ] Dashboards break produce and fetch latency into queue, local, remote and response time.

## Sources

All Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at 1.3.1.

Kafka documentation:

- `docs/getting-started/introduction.md`: events, topics, partitions, replication factor 3.
- `docs/design/design.md`: persistence, page cache, zero copy, compression, producer load balancing, pull model, consumer position, delivery semantics, replication, ISR, unclean election, availability and durability.
- `docs/design/protocol.md`: Network, Partitioning and bootstrapping, Compatibility.
- `docs/implementation/log.md`, `message-format.md`, `network-layer.md`, `distribution.md`: log layout, record batch and record format, control records, threading, offset storage.
- `docs/operations/kraft.md`: process roles, controllers, quorum sizing, static and dynamic quorums, provisioning, quorum tools, deploying considerations, ZooKeeper migration.
- `docs/operations/eligible-leader-replicas.md`: ELR.
- `docs/operations/hardware-and-os.md`: memory, disks, OS limits, flush behaviour, filesystems, controller disk replacement.
- `docs/operations/java-version.md`: Java versions and example JVM settings.
- `docs/operations/monitoring.md`: broker, request, replica manager and KRaft metrics.
- `docs/getting-started/upgrade.md`: ZooKeeper removal, 2.1 minimum client version, ELR default.
- `docs/getting-started/zk2kraft.md`: sensitive data in metadata records.
- `docs/configuration/broker-configs.md`: essential broker configurations.

Kafka code, used for defaults (the generated configuration docs come from these classes) and for checking behaviour:

- `server/src/main/java/org/apache/kafka/server/config/ReplicationConfigs.java`
- `raft/src/main/java/org/apache/kafka/raft/KRaftConfigs.java`, `QuorumConfig.java`, `MetadataLogConfig.java`
- `server/src/main/java/org/apache/kafka/network/SocketServerConfigs.java`
- `server-common/src/main/java/org/apache/kafka/server/config/ServerConfigs.java`, `ServerLogConfigs.java`
- `storage/src/main/java/org/apache/kafka/storage/internals/log/LogConfig.java`
- `clients/src/main/java/org/apache/kafka/common/config/TopicConfig.java`
- `clients/src/main/java/org/apache/kafka/clients/producer/ProducerConfig.java`, `clients/consumer/ConsumerConfig.java`
- `core/src/main/scala/kafka/cluster/Partition.scala`, `core/src/main/scala/kafka/server/KafkaApis.scala`
- `metadata/src/main/java/org/apache/kafka/controller/PartitionChangeBuilder.java`, `ReplicationControlManager.java`
- `server-common/src/main/java/org/apache/kafka/server/storage/log/FetchIsolation.java`
- `server-common/src/main/java/org/apache/kafka/server/common/EligibleLeaderReplicasVersion.java`
- `clients/src/main/java/org/apache/kafka/common/record/internal/ControlRecordType.java`

Strimzi:

- `packaging/install/cluster-operator/045-Crd-kafkanodepool.yaml`: `spec.roles`.
- `kafka-versions.yaml`: default Kafka version 4.3.2.

## Self-check questions

1. What are the two node roles in Kafka 4.x, and which one stores record data?
2. A cluster has 4 controllers. How many controller failures can it survive, and why is that the same as with 3?
3. Define the high watermark. Up to which offset can a `read_uncommitted` consumer read, and up to which can a follower replica read?
4. A topic has RF 3 and `min.insync.replicas=2`. Two of its three replicas are down. What happens to an `acks=all` producer, to an `acks=1` producer, and to consumers?
5. A follower broker is alive and heartbeating but its disk is very slow. How does this affect `acks=all` produce latency, and for how long by default?
6. Which produce request metric phase would rise in that situation, and which one would rise if the leader's own I/O threads were saturated?
7. Why does enabling TLS on a listener raise broker CPU use for consumer traffic?
8. A client connects to the bootstrap address but every produce times out. What is the most likely configuration problem?

> [!success]- Answers
> 1. Brokers and controllers. Brokers store record data and serve clients. Controllers hold only cluster metadata in the KRaft metadata log.
> 2. One. A commit needs a majority: 3 of 4 when there are 4, so only one may fail. With 3 controllers a majority is 2, so one may fail as well. The docs say N failures need 2N + 1 controllers.
> 3. The HW is the offset below which every record is on all ISR members, so it is committed. A `read_uncommitted` consumer reads up to the HW. A follower reads up to the leader's log end offset.
> 4. The ISR is 1, below 2. The `acks=all` producer gets NotEnoughReplicas errors. The `acks=1` producer's writes land on the leader, but the HW does not advance, so consumers do not see them. Consumers can still read everything committed before.
> 5. The leader waits for every ISR member on `acks=all` writes, so latency rises until the leader drops the follower from the ISR after `replica.lag.time.max.ms`, 30 seconds by default.
> 6. `RemoteTimeMs` (waiting for followers). Saturated I/O threads show up as high `RequestQueueTimeMs`, with `RequestHandlerAvgIdlePercent` near 0.
> 7. With TLS the broker cannot use `sendfile` zero copy. It must read the data into the JVM and encrypt it in user space.
> 8. `advertised.listeners`: the broker hands out addresses the client cannot reach, so the bootstrap connection works but the connections to partition leaders fail.

**Next:** [[02 - Producers]]
