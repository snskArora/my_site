#kafka #streams

# Stream Processing

> [!abstract] What you will learn
> - What a Kafka Streams application is, seen from the platform side: a set of ordinary client pods that read, write and keep state, with no server of its own.
> - Exactly which topics, consumer groups, transactional IDs and local files a Streams application creates, how they are named, and how they are configured.
> - What Streams needs from brokers and disks: replication, ACLs, the transaction state topic, feature flags, and fast local storage for RocksDB.
> - How state is restored after a crash or a move, what standby and warmup replicas buy, and why exactly-once plus an unclean shutdown means a full restore.
> - The classic rebalance protocol and the broker-driven streams rebalance protocol (KIP-1071), and what each changes for an operator.
> - How to size internal topics, broker traffic, local disk and off-heap memory, with worked arithmetic.
> - What ksqlDB and Apache Flink are, their current release, status and licence, read from their own pages on 2026-12-10.
> - The metrics, logs and commands to use first when a Streams application misbehaves, and where the 4.3 docs and code disagree.

## Summary

Kafka Streams is a Java library that ships with Apache Kafka. An application team embeds it in its own program and runs that program as one or more instances, for example as pods on EKS. There is no Streams server, no job manager and nothing to install on the brokers. Every instance is a normal Kafka client: it consumes, produces and uses the admin API, under one consumer group (or, newer, one "streams group") named after the application's `application.id`.

That is why Streams matters to the people who run the platform even if they never write a line of it. A Streams application:

- creates its own topics on your cluster: compacted changelog topics that back its state, and repartition topics it writes to and reads back from;
- multiplies broker traffic: a single re-key or aggregation can double or triple the bytes written for the same input;
- keeps local state in RocksDB (an embedded key-value database) on the pod's disk, which can be large, uses off-heap memory the JVM heap setting does not limit, and must be rebuilt from Kafka whenever it is lost;
- uses transactions when it runs exactly-once, so it depends on `__transaction_state` and on the broker's transaction settings ([[02 - Producers]]);
- rebalances like a consumer group, but a rebalance can also mean restoring gigabytes of state before work resumes ([[03 - Consumers and Groups]]).

Most Streams incidents an operator sees are one of: an internal topic missing, mis-sized or not allowed by ACLs; a pod that lost its local disk and spends a long time restoring; memory growth outside the heap; rebalances that never settle; or an application that stopped in the `ERROR` state on a bad record.

ksqlDB and Apache Flink are covered briefly at the end. ksqlDB is a SQL server from Confluent built on Kafka Streams. Flink is a separate Apache stream processing engine with its own cluster.

## Vocabulary for this file

This file reuses the glossary in [[01 - How Kafka Works]] (topic, partition, offset, consumer group, group coordinator, ISR, last stable offset and the rest). The terms below are added here.

| Term | Meaning in this series | Source |
|---|---|---|
| Streams application | All instances that share one `application.id`. The ID is the group ID, the prefix of internal topic names, and the name of the local state subdirectory. | `config-streams.md`, "application.id" |
| Instance | One running `KafkaStreams` client, usually one JVM, usually one pod. | `architecture.md` |
| Stream thread | A processing thread inside an instance (`num.stream.threads`). Each thread has its own consumer and, normally, its own producer. | `architecture.md`, "Threading Model" |
| Topology | The graph of processing steps (processors) the application defines. | `core-concepts.md` |
| Sub-topology | A part of the topology connected by in-memory calls only. Sub-topologies are joined to each other through repartition topics. | `Topology#describe()` output; streams-rebalance-protocol page |
| Task | The unit of parallelism: one copy of a sub-topology for one input partition number. Task `1_3` is sub-topology 1, partition 3. | `architecture.md`, "Stream Partitions and Tasks" |
| Active task | The copy of a task that is processing records. | `architecture.md` |
| Standby task (standby replica) | A copy of a stateful task on another instance that only replays the changelog to keep a warm copy of the state. | `num.standby.replicas` docs |
| Warmup replica | A temporary standby the assignor creates to fill state on an instance before moving an active task there. | `max.warmup.replicas` docs |
| State store | Local storage a task uses for joins, aggregations and windows: RocksDB on disk by default, or in memory. | `architecture.md`, "Local State Stores" |
| Changelog topic | A compacted internal topic holding every update to one state store, used to rebuild it. | `manage-topics.md` |
| Repartition topic | An internal topic Streams writes to and reads from to re-key data so that records with the same key meet in the same task. | `manage-topics.md` |
| Restoration | Rebuilding a state store by reading its changelog before the task processes records. | `running-app.md` |
| Streams group | The broker-side group type of the streams rebalance protocol (KIP-1071, a Kafka Improvement Proposal), in place of a consumer group. | `streams-rebalance-protocol.md` |
| EOS | Exactly-once semantics: `processing.guarantee=exactly_once_v2`. | `core-concepts.md`, "Processing Guarantees" |

## Kafka Streams in one picture

```mermaid
flowchart LR
  subgraph cluster["Kafka cluster (brokers)"]
    IN["Input topic orders (12 partitions)"]
    RP["app-by-customer-repartition (internal)"]
    CL["app-counts-changelog (internal, compacted)"]
    OUT["Output topic"]
    CO["__consumer_offsets: group app"]
    TS["__transaction_state (EOS only)"]
  end
  subgraph pod1["Pod 1: one Streams instance"]
    T1["Stream thread: tasks 0_x and 1_x"]
    R1["RocksDB in state.dir"]
  end
  subgraph pod2["Pod 2: another instance"]
    T2["Stream thread"]
    S2["Standby copy of state"]
  end
  IN --> T1
  T1 -- "re-keyed records" --> RP
  RP --> T1
  T1 -- "state updates" --> CL
  T1 --> R1
  T1 --> OUT
  T1 -. "offset commits" .-> CO
  T1 -. "transactions" .-> TS
  CL -- "replay" --> S2
  IN --> T2
```

Every arrow is ordinary produce or fetch traffic to the brokers. The only thing that is not in Kafka is the local RocksDB copy, and that copy can always be rebuilt from the changelog.

## Topology, sub-topologies and tasks

A Streams program describes a topology: sources (input topics), processors (map, filter, join, aggregate) and sinks (output topics). Two APIs build it: the high-level DSL (domain-specific language: `stream()`, `groupByKey()`, `count()`, `join()` and so on) and the lower-level Processor API (`core-concepts.md`).

Kafka Streams cuts the topology into sub-topologies wherever data must be re-keyed. Inside a sub-topology, a record moves from step to step as a method call in one thread. Between sub-topologies, it goes through a repartition topic on the brokers.

Each sub-topology runs as a fixed number of tasks, one per partition of its input topics. The docs: "Kafka Streams creates a fixed number of tasks based on the input stream partitions for the application ... The assignment of partitions to tasks never changes so that each task is a fixed unit of parallelism" (`architecture.md`). If a sub-topology reads two topics, for example for a join, task `0_3` reads partition 3 of both, so those topics must have the same number of partitions (they must be co-partitioned).

Three consequences for operators:

1. **Parallelism is capped by partitions.** "If your input topic has 5 partitions, then you can run up to 5 applications instances ... the 'excess' app instances will launch but remain idle" (`architecture.md`). More precisely, the cap is the number of tasks, and threads, not instances, are what run tasks.
2. **Adding partitions to an input topic of a running Streams application changes the task layout.** Keys move to other partitions and therefore to other tasks with other state. Treat it as an application change, not a broker change.
3. **Join inputs must be co-partitioned.** A topic created with the wrong partition count breaks the application, not the cluster.

## Threads, instances and parallelism

Each instance runs `num.stream.threads` threads (default 1). Each thread owns one main consumer, one restore consumer, and a producer. Threads share nothing: "there is no shared state amongst the threads, so no inter-thread coordination is necessary" (`architecture.md`). Since 2.8 threads can be added and removed at runtime.

The client IDs Kafka Streams gives its internal clients are useful for finding them in broker logs and quotas. If `client.id` is not set, it becomes `<application.id>-<random-UUID>` (`config-streams.md`, "client.id"):

| Internal client | `client.id` |
|---|---|
| Main consumer | `<client.id>-StreamThread-<n>-consumer` |
| Restore consumer | `<client.id>-StreamThread-<n>-restore-consumer` |
| Global consumer | `<client.id>-global-consumer` |
| Producer (at-least-once and EOS v2) | `<client.id>-StreamThread-<n>-producer` |
| Admin | `<client.id>-admin` |

**Rule of thumb:** set `client.id` to something stable, such as the pod name, so broker-side quotas, logs and the client metrics you push or scrape name the pod rather than a UUID. Test it by checking connection logs or the `client-id` tag on the Streams metrics after a restart.

## What Kafka Streams creates on the cluster

### Internal topics

The docs split topics into user topics (input and output, which you create) and internal topics (which the application creates and uses alone) (`manage-topics.md`). User topics "must be created and manually managed ahead of time", and the docs advise against broker auto-creation for them. Streams' own consumers never trigger auto-creation: Kafka Streams forces `allow.auto.create.topics=false` on them (`config-streams.md`, "Parameters controlled by Kafka Streams").

Internal topics, as documented (`manage-topics.md`) and as set in code (`streams/src/main/java/org/apache/kafka/streams/processor/internals/*TopicConfig.java`):

| Internal topic | Name | `cleanup.policy` | Other settings | Partitions |
|---|---|---|---|---|
| Repartition | `<application.id>-<name>-repartition` | `delete` | `retention.ms=-1` (forever); the code also sets `segment.bytes=52428800` (50 MB) | The largest partition count among the upstream source topics |
| Changelog of a key-value store | `<application.id>-<store>-changelog` | `compact` | none | Same as the task count of the store's sub-topology |
| Changelog of a window or session store | `<application.id>-<store>-changelog` | `compact,delete` | `retention.ms` = store retention + `windowstore.changelog.additional.retention.ms` (default 86400000, one day) | As above |
| Changelog of a versioned store | `<application.id>-<store>-changelog` | `compact` | `min.compaction.lag.ms` = 24 hours + the store's history retention | As above |
| All internal topics | | | `message.timestamp.type=CreateTime` | |

Replication factor comes from the Streams setting `replication.factor`, default `-1`, which means "use broker default replication factor" (`config-streams.md`). So the broker's `default.replication.factor` decides how durable your Streams state is unless the application overrides it. Any topic setting can be added to all internal topics with the `topic.` prefix, for example `topic.min.insync.replicas=2`; the docs' resiliency section shows exactly that (`config-streams.md`, "Recommended configuration parameters for resiliency").

Repartition topics keep data forever by configuration, but they do not grow forever: Kafka Streams deletes records it has fully processed with the admin DeleteRecords API every `repartition.purge.interval.ms` (default 30000) (`config-streams.md`; `TaskManager.maybePurgeCommittedRecords`). That call needs the `Delete` operation on the topic (`docs/security/authorization-and-acls.md`, DELETE_RECORDS). If the ACL is missing, repartition topics stop shrinking.

Two internal topic names are not guaranteed: "The internal topics follow the naming convention `<application.id>-<operatorName>-<suffix>`, but this convention is not guaranteed for future releases" (`manage-topics.md`). When the developer does not name an operator, the DSL generates a name with a counter, such as `KSTREAM-AGGREGATE-STATE-STORE-0000000003`. Adding a step earlier in the topology shifts the counters, so the next version of the application uses new topic names, starts with empty state, and leaves the old topics behind. Since 4.1 `ensure.explicit.internal.resource.naming=true` makes the application refuse to start if any internal topic or store has a generated name (`config-streams.md`; `upgrade-guide.md`, 4.1.0). **Rule of thumb:** ask application teams to turn it on; it turns a silent state loss on upgrade into a startup error. Test it by deploying a topology with one unnamed `groupBy` in a test cluster: the instance should fail at startup.

### Who creates the internal topics

| Group protocol | Who creates internal topics | What it needs |
|---|---|---|
| `classic` (default) | The instance that leads the group, through its admin client, during each rebalance (`StreamsPartitionAssignor` calling `RepartitionTopics.setup()` and `ChangelogTopics.setup()`). | `Create` on the topics (or the cluster), plus `Describe` and `DescribeConfigs` to validate them. |
| `streams` (KIP-1071) | The broker. The group coordinator works out the required topics from the topology each member sends, and the broker creates missing ones on the member's behalf (`KafkaApis.handleStreamsGroupHeartbeat`). | `Create` on the cluster or on all changelog and repartition topics, checked against the member's principal; "Not required if internal topics are pre-created" (`security.md`). |

With the streams protocol, a group whose topics are missing or wrong goes to the `NOT_READY` state: heartbeats keep working, every member gets an empty assignment, and the heartbeat response says why (`streams-rebalance-protocol.md`, "Topology Validation and NOT_READY State"). A missing `Create` permission shows up there as "Unauthorized to CREATE on topics ..." (`KafkaApis.scala`).

### Pre-creating internal topics

If the security policy does not let applications create topics, the docs allow creating internal topics by hand: "If the internal topics exist, Kafka Streams will not try to recreate them" (`security.md`). The rules from the same page:

- Repartition and changelog topics must have the right partition count, "otherwise, Kafka Streams will fail on startup": the same as the input topic, or the largest partition count across the input topics.
- Changelog topics "must be created with log compaction enabled--otherwise, your application might lose data". Windowed changelogs use `delete,compact` and a retention of the store retention plus a margin (Streams adds 24 hours by default).
- The exact names come from `Topology#describe()`.

On Strimzi you can pre-create them as `KafkaTopic` resources. Otherwise they are unmanaged topics, which the Topic Operator neither manages nor deletes ([[06 - Kafka on Kubernetes with Strimzi]], "KafkaTopic").

### Groups, offsets and transactional IDs

| Thing on the broker | Value | Notes |
|---|---|---|
| Group ID | `application.id` | Forced by Streams; you cannot set `group.id` (`config-streams.md`). |
| Committed offsets | In `__consumer_offsets` under that group | Committed every `commit.interval.ms`: 30000 ms at-least-once, 100 ms with EOS. |
| Assignor (classic) | `StreamsPartitionAssignor` | Forced; any other assignor is ignored (`architecture.md`). |
| Transactional ID (EOS only) | `<application.id>-<processId>-<thread index>` | Built in `ActiveTaskCreator.producer()`. `processId` is a UUID stored in `state.dir/kafka-streams-process-metadata` when the topology has persistent stores, so it survives restarts only if the state directory does (`StateDirectory.initializeProcessId`). |
| Streams group metadata (streams protocol) | In `__consumer_offsets` | "These records are persisted in the `__consumer_offsets` topic" (`streams-rebalance-protocol.md`). |

## State stores on local disk

### What lives in `state.dir`

Every instance keeps its stores under `state.dir`, in a subdirectory named after the `application.id`, with one directory per task (`config-streams.md`, "state.dir"). The default is `${java.io.tmpdir}/kafka-streams`, which on a typical container image is `/tmp/kafka-streams` inside the container's writable layer (`StreamsConfig.java` line 908). The generated config reference warns that the default "will be different in each environment".

Two rules from the docs:

- `state.dir` "must be unique for each such instance" on a shared filesystem. Since 2.8 Streams enforces this with a lock file and fails at startup with "Unable to initialize state, this can happen if multiple instances of Kafka Streams are running in the same state directory" if another process holds the lock (`upgrade-guide.md`; `StateDirectory.java` lines 350-354).
- Deleting `state.dir` is always safe for correctness, because every persistent store is backed by a changelog. It only costs a restore.

When a task moves away, its local directory stays for `state.cleanup.delay.ms` (default 600000, 10 minutes) so it can be reused if the task comes back. Since 4.3, `state.cleanup.dir.max.age.ms` (default `-1`, off) can delete directories that have not been modified for that long at startup (`upgrade-guide.md`, 4.3.0, KIP-1259).

> [!danger] The default state directory is ephemeral on Kubernetes
> With the default `state.dir` and no volume, the state lives in the container's writable layer and is gone when the pod is replaced. Every pod replacement then restores all of that pod's state from changelogs, and with EOS the process ID, and therefore the transactional IDs, change too. Give stateful Streams pods a persistent volume mounted at an explicit `state.dir` (Worked example 5).

### RocksDB: memory outside the heap

Persistent stores use RocksDB by default (`dsl.store.suppliers.class`, `BuiltInDslStoreSuppliers.RocksDBDslStoreSuppliers`). The docs: "Each instance of RocksDB allocates off-heap memory for a block cache, index and filter blocks, and memtable (write buffer)" (`memory-mgmt.md`). Off-heap memory is outside the JVM heap, so `-Xmx` does not cap it, but the container memory limit does, and exceeding it gets the pod OOM-killed (OOM: out of memory).

The defaults per RocksDB instance are in the code, not the docs (`streams/src/main/java/org/apache/kafka/streams/state/internals/RocksDBStore.java` lines 104-110 and 195-230):

| Setting | Default in `RocksDBStore` |
|---|---|
| Block cache | 50 MB, a new cache per instance |
| Memtable (write buffer) size | 16 MB |
| Memtables per instance | up to 3 |
| Block size | 4 KB |
| Compression | none |
| Compaction style | universal |
| Write-ahead log | disabled (the changelog is the durable log) |

How many RocksDB instances an application has:

- one per key-value store per task (active and standby);
- for window and session stores, one per time segment. The default segment interval is half the retention, at least one minute (`Stores.java` line 381), so about three segments are live at once (`AbstractSegments.java`, `minLiveSegment`). The docs confirm "a state store consists of multiple RocksDB instances, as is the case for WindowStores and SessionStores" (monitoring docs, RocksDB properties-based metrics).

**Rule of thumb** that follows from the code constants: budget up to 50 + 3 × 16 = 98 MB of off-heap memory per RocksDB instance, because the defaults put no shared limit on it. Worked example 3 shows how fast that adds up. The documented fix is to bound memory across all stores with one shared block cache and a `WriteBufferManager` set through `rocksdb.config.setter` (`memory-mgmt.md`, "RocksDB"); that is a code change the application team makes. Test by watching the RocksDB metrics `block-cache-usage` and `size-all-mem-tables` and the pod's resident memory under load.

The docs also recommend replacing the default memory allocator with jemalloc via `LD_PRELOAD`, "because the default allocator may lead to increased memory consumption" (`memory-mgmt.md`). On Kubernetes that means the image must include the library and the pod must set the environment variable.

### The record cache

`statestore.cache.max.bytes` (default 10485760, 10 MB, on the heap) is a cache per instance, split evenly between threads, that collapses repeated updates to the same key before they reach the store, the changelog and downstream (`memory-mgmt.md`). Data is flushed "whenever the earliest of `commit.interval.ms` or `cache.max.bytes.buffering` (cache pressure) hits". A bigger cache means fewer changelog writes, less broker traffic and fewer output updates, at the cost of heap and of results arriving later. `cache.max.bytes.buffering` is the deprecated older name.

### Changelog offsets in 4.3

Kafka Streams 4.3 stores each persistent store's changelog offset inside the store (a RocksDB column family called `offsets`) instead of a per-task `.checkpoint` file (KIP-1035, `upgrade-guide.md`, 4.3.0). Two operational effects are documented:

- **Downgrade.** Going back to 4.2 or older in place is not supported: older versions cannot open the store and "the application will crash on startup". Stop every instance, delete `state.dir`, then start the older version, which restores from changelogs.
- **Unclean exit of low-traffic stores.** RocksDB now flushes only when a memtable fills (16 MB) or on a clean close, not on every commit. If a pod is killed (SIGKILL, OOM kill, or a close that overruns the pod's grace period) and the changelog has been compacted past the last flushed offset, restoration hits `OffsetOutOfRangeException` / `TaskCorruptedException` and the task is rebuilt from scratch: "no data loss, but a full re-restore" (`memory-mgmt.md`, "Changelog offset durability and flush frequency").

The docs' advice for Kubernetes is explicit: register a shutdown hook that calls `KafkaStreams#close`, and "set the close timeout comfortably below the pod termination grace period (default 30s) so the process is not `SIGKILL`ed mid-close" (`memory-mgmt.md`).

> [!warning] Versions to avoid
> The Streams upgrade guide flags two client releases: 4.1.0 has a memory leak for range scans and several DSL operators (KAFKA-19748, fixed in 4.1.1), and 4.3.0 has "a critical native memory leak in the RocksDB state store layer" (KAFKA-20616, fixed in 4.3.1) (`upgrade-guide.md`). It also advises against migrating classic groups to streams groups on 4.2.0 brokers (KAFKA-20254, fixed in 4.2.1). Check the Kafka client version in every Streams image.

## Restoration, standby replicas and warmups

When a stateful task starts on an instance, it restores its stores before it processes anything (`running-app.md`, "State restoration during workload rebalance"):

- With no local state, it replays the changelog "from the earliest to the current offset".
- With local state, it replays from the last checkpointed offset, which is much faster.

Restoration uses a separate restore consumer (configurable with the `restore.consumer.` prefix) and, in 4.x, a separate state updater thread whose metrics are listed under Debugging.

Two features keep restores off the critical path:

| Feature | Setting | What it does | Cost |
|---|---|---|---|
| Standby replicas | `num.standby.replicas` (default 0; docs recommend 1) | Keeps N extra copies of each stateful task's state on other instances by replaying the changelog continuously. On failover, the task goes to an instance with a standby. | N extra copies of local disk ("with 1 standby, 2x space is required"), extra changelog reads from brokers, and you "need to provision n+1 `KafkaStreams` instances" (`config-streams.md`). |
| Warmup replicas | `max.warmup.replicas` (default 2), `acceptable.recovery.lag` (default 10000 records), `probing.rebalance.interval.ms` (default 600000) | When the assignor wants to move a task, it keeps the task active where its state is caught up and builds a warmup copy on the new instance first. Every probing rebalance, caught-up warmups become active. | Temporary extra restore traffic. Moves are slow by design: at most `max.warmup.replicas` per probing interval (`config-streams.md`). |

The docs promise: "a task is only ever assigned to an instance with a fully caught-up local copy of the state, if such an instance exists" (`architecture.md`). If none exists, the task is assigned anyway and "will have to block further processing on restoration" (`running-app.md`).

Standbys can be spread across zones in two ways: `rack.aware.assignment.tags` with `client.tag.<key>` values per instance, or `client.rack` (with `broker.rack` on brokers) plus `rack.aware.assignment.strategy`. If both are set, the tags win for standby placement (`architecture.md`, "Fault Tolerance"). On EKS the natural tag is the availability zone.

## Rebalancing: two protocols

### Classic protocol (default)

By default Streams uses the classic consumer group protocol: `group.protocol` defaults to `classic` and Streams forces its consumers' own `group.protocol` to `classic` (`StreamsConfig.java` lines 1322-1328). The group leader runs `StreamsPartitionAssignor`, which supports only cooperative (incremental) rebalancing (`supportedProtocols()` returns `COOPERATIVE`), and the default task assignor is the high-availability assignor described above (`task.assignor.class`). The KIP-848 consumer protocol described in [[03 - Consumers and Groups]] is not used for Streams.

Operator-visible behaviour:

- A rebalance runs whenever an instance or thread joins or leaves, and also periodically while warmups exist (probing rebalances every `probing.rebalance.interval.ms`).
- By default `KafkaStreams#close()` does not send a leave-group request; the default close option is "REMAIN_IN_GROUP ... which follows the KafkaStreams default behavior" (javadoc, `org.apache.kafka.streams.CloseOptions`). A rolling restart therefore does not move tasks at once; a pod that never comes back is removed after the consumer's session timeout ([[03 - Consumers and Groups]]).
- If a thread misses a rebalance it is fenced and logs "Detected that the thread is being fenced. This implies that this thread missed a rebalance and dropped out of the consumer group. Will close out all assigned tasks and rejoin the consumer group." (`StreamThread.java` line 1131). The usual cause is a poll loop slower than the consumer's `max.poll.interval.ms`.
- The docs do not describe static membership for classic Streams groups. In the code, a `group.instance.id` given to Streams is passed to each thread's consumer with `-<thread index>` appended (`StreamsConfig.java` line 1873). Static membership itself is explained in [[03 - Consumers and Groups]].

### Streams rebalance protocol (KIP-1071)

Kafka 4.1 shipped an early-access "streams" group type, and 4.2 made a core feature set generally available (`upgrade-guide.md`, 4.1.0 and 4.2.0). Assignments are computed by the group coordinator on the broker, continuously, instead of by a client leader in a stop-the-world round.

| Aspect | Status in 4.3.2 |
|---|---|
| Enable on brokers | Feature `streams.version=1`. "Enabled by default on new clusters starting with Apache Kafka 4.2"; on upgraded clusters run `kafka-features.sh ... upgrade --feature streams.version=1` (`streams-rebalance-protocol.md`). The broker also checks `group.coordinator.rebalance.protocols`, whose default includes `streams` and which is deprecated in 4.3 (`GroupCoordinatorConfig.java` lines 78-85; `KafkaApis.isStreamsGroupProtocolEnabled`). |
| Enable on the application | `group.protocol=streams`; brokers and clients must both be 4.2+. |
| Assignor | Sticky only. "This implies that 'warmup tasks' and rack aware assignment are not supported yet." |
| Not supported | Static membership, regular-expression subscriptions, online migration, significant topology changes without a new group, custom main consumer. |
| Migration | Offline only: stop all instances, wait for the session timeout (or force a leave), switch `group.protocol`, start. Committed offsets survive; internal topics stay. |
| Settings that move to the broker | `streams.session.timeout.ms`, `streams.heartbeat.interval.ms`, `streams.num.standby.replicas`, `streams.initial.rebalance.delay.ms` are group-level configs set with `kafka-configs.sh --entity-type groups`; the client-side equivalents are ignored. |
| Client settings ignored | `acceptable.recovery.lag`, `max.warmup.replicas`, `num.standby.replicas`, `probing.rebalance.interval.ms`, all `rack.aware.assignment.*`, `task.assignor.class`, `session.timeout.ms`, `heartbeat.interval.ms`. |
| Tooling | `kafka-streams-groups.sh` (list, describe, reset offsets, delete offsets, delete group with internal topics) replaces `kafka-streams-application-reset.sh` for streams groups. |

Source for the table: `streams-rebalance-protocol.md` unless noted. Broker defaults for streams groups from `GroupCoordinatorConfig.java` lines 325-361:

| Broker setting | Default |
|---|---|
| `group.streams.session.timeout.ms` | 45000 |
| `group.streams.min.session.timeout.ms` / `group.streams.max.session.timeout.ms` | 45000 / 60000 |
| `group.streams.heartbeat.interval.ms` | 5000 |
| `group.streams.min.heartbeat.interval.ms` / `group.streams.max.heartbeat.interval.ms` | 5000 / 15000 |
| `group.streams.max.size` | 2147483647 (no limit) |
| `group.streams.num.standby.replicas` / `group.streams.max.standby.replicas` | 0 / 2 |
| `group.streams.initial.rebalance.delay.ms` | 3000 |

**Rule of thumb:** with the streams protocol in 4.3, there are no warmup replicas, so a stateful task that moves to an instance without its state blocks while it restores. Set `streams.num.standby.replicas=1` on the group if the application cannot tolerate that pause. Test by killing one pod in a staging environment and watching `active-restoring-tasks` and output lag.

## Exactly-once

With `processing.guarantee=exactly_once_v2`, Streams commits input offsets, state store changelog writes and output records in one Kafka transaction per thread per commit. The docs: "for any record read from the source Kafka topics, its processing results will be reflected exactly once in the output Kafka topic as well as in the state stores" (`core-concepts.md`). Transactions themselves are explained in [[02 - Producers]]; here is what EOS changes for the platform.

| Effect | Detail | Source |
|---|---|---|
| Transactions per thread | One transactional producer per stream thread, ID `<application.id>-<processId>-<n>`. | `ActiveTaskCreator.java` |
| Commit interval | `commit.interval.ms` drops to 100 ms, so a transaction commits about ten times a second per thread. More commit markers in every partition the thread writes. | `config-streams.md` |
| Forced client settings | Consumers `isolation.level=read_committed`; producers `enable.idempotence=true`. `max.in.flight.requests.per.connection` and `transactional.id` cannot be overridden. | `config-streams.md`; `StreamsConfig.java` lines 861-869 |
| Changed producer defaults | `transaction.timeout.ms=10000` (10 s) and `delivery.timeout.ms=Integer.MAX_VALUE`. | `config-streams.md`, "Default Values"; `StreamsConfig.java` lines 1310-1318 |
| Broker requirements | Brokers 2.5+. "By default exactly-once processing requires a cluster of at least three brokers", because `__transaction_state` uses RF 3 and min ISR 2. | `config-streams.md`, "processing.guarantee" |
| Durability | "Using a replication factor lower than 3 effectively voids EOS ... This recommendation applies to all topics (i.e. `__transaction_state`, `__consumer_offsets`, Kafka Streams internal topics, and user topics)", with `min.insync.replicas=2`. | same |
| Downstream consumers | Must read with `read_committed` to see only committed output ([[03 - Consumers and Groups]]). | [[02 - Producers]] |
| Unclean shutdown | "With EOS, wipe out the whole state store for unclean close"; on restart a store without checkpointed offsets is treated as corrupted and rebuilt from the changelog. "EOS crash behavior is unchanged in 4.3: state stores are still wiped and fully restored from the changelog." | `StateManagerUtil.closeStateManager`; `ProcessorStateManager.java` lines 340-347; `upgrade-guide.md` 4.3.0 |

The last row is the one operators feel. Under at-least-once, a crashed pod with a persistent volume resumes from its checkpoint and replays a little. Under EOS, the same crash means the tasks on that pod restore their whole state, which can take minutes to hours for large stores. Standby replicas on other pods are the documented way to avoid waiting for it.

The EOS commit interval also shapes broker load. A transaction commit writes a marker into every partition the transaction touched, including changelog and repartition partitions ([[02 - Producers]]). **Rule of thumb:** with EOS, expect commit markers per second ≈ threads × 10 × partitions written per thread per commit, and expect consumer lag on EOS outputs to count markers. Test by comparing produce request rates on the brokers before and after enabling EOS in staging.

## Errors and the client state machine

The `KafkaStreams` client has these states (`KafkaStreams.java`, `enum State`): `CREATED`, `REBALANCING`, `RUNNING`, `PENDING_SHUTDOWN`, `NOT_RUNNING`, `PENDING_ERROR`, `ERROR`. The docs: an application that fails "will first enter the `PENDING_ERROR` state ... and then transition into the `ERROR` state ... only a restart will get the application back to the RUNNING state, thus monitoring for this state in addition to the `ERROR` state is important" (`running-app.md`).

The default uncaught exception handler "will close the Kafka Streams client and the client will transit to state ERROR" (`upgrade-guide.md`, 2.8.0; `KafkaStreams.java` line 1015 uses `SHUTDOWN_CLIENT`). The JVM does not necessarily exit. **Rule of thumb:** the Kubernetes liveness probe of a Streams pod must fail when the client state is `ERROR` or `PENDING_ERROR`, otherwise a dead application keeps a healthy-looking pod. Ask the application team how the probe reads `KafkaStreams#state()`, and test it by injecting a poison record in staging.

Handlers that decide whether a bad record stops the application:

| Setting | Default | When it fires |
|---|---|---|
| `deserialization.exception.handler` | `LogAndFailExceptionHandler` (stop) | A record cannot be deserialized. |
| `processing.exception.handler` | `LogAndFailProcessingExceptionHandler` (stop) | Application code throws while processing a record. |
| `production.exception.handler` | `DefaultProductionExceptionHandler` (fail; `RETRY` on retriable errors since 4.0) | Writing to Kafka fails, for example `RecordTooLargeException`. |
| `default.timestamp.extractor` | `FailOnInvalidTimestamp` | A record has a negative timestamp. |
| `errors.dead.letter.queue.topic.name` | null | Since 4.2, when set and a built-in handler is used, failing records go to this topic (KIP-1034). |
| `task.timeout.ms` | 300000 (5 min) | How long a task may keep hitting timeouts (for example a broker outage) before an error is raised. |

Defaults are from the generated configuration reference and `StreamsConfig.java`; the developer guide's table shows a different default for the deserialization handler, logged under Debugging. The dead letter queue behaviour is from `upgrade-guide.md`, 4.2.0, and the `errors.dead.letter.queue.topic.name` doc in `StreamsConfig.java` (it does not apply to global stores). If the application uses a dead letter queue topic, that topic is a user topic: create it and grant `Write` on it.

## What Streams needs from the brokers

### Replication and topic settings

The docs' resiliency table (`config-streams.md`, "Recommended configuration parameters for resiliency"):

| Setting | Default | Recommended |
|---|---|---|
| Internal topics RF (`replication.factor`, or broker `default.replication.factor`) | `-1` (broker default) | 3 |
| `min.insync.replicas` (broker or `topic.` prefix) | 1 | 2 |
| `acks` (producer) | `all` since 3.0 | `all` |
| `num.standby.replicas` | 0 | 1 |

Remember that Strimzi forces `min.insync.replicas` back to 1 if it is not set in `spec.kafka.config` ([[06 - Kafka on Kubernetes with Strimzi]], "Values Strimzi applies even when you do not"). Set both `default.replication.factor: 3` and `min.insync.replicas: 2` on the cluster so that Streams' defaults inherit them.

### ACLs

The Streams security page asks for permissions "to create, read and write internal topics" and recommends prefixed ACLs on the `application.id`: "use ACLs on prefixed resource pattern ... to allow client to manage all topics and consumer groups started with this prefix" (`security.md`). The table below collects what each feature needs. It is assembled from `security.md`, the operations in `docs/security/authorization-and-acls.md`, and the code paths above; check it against your authorizer in staging.

| Resource | Pattern | Operations | Why |
|---|---|---|---|
| Input topics | literal | `Read`, `Describe` | Consume. |
| Output topics, DLQ topic | literal | `Write`, `Describe` | Produce. |
| Internal topics | prefix `<application.id>-` | `Create`, `Read`, `Write`, `Describe`, `DescribeConfigs`, `Delete` | Create and validate, use, purge repartition topics (`Delete` covers DeleteRecords). |
| Group | literal `<application.id>` | `Read`, `Describe` | Group membership and offset commits; `Read` on the group is checked for `StreamsGroupHeartbeat` too. |
| Transactional ID (EOS) | prefix `<application.id>-` | `Write`, `Describe` | Transactional producers. |
| Cluster | | `Create` (only if not granted per topic, streams protocol) | Broker-side internal topic creation. |

Idempotent producers and `IdempotentWrite` are covered in [[02 - Producers]]. ACL design in general is in [[19 - Security, Monitoring and the Wider Family]].

### Feature flags and versions

- Kafka Streams 4.x talks to brokers 2.1 or newer, and EOS needs brokers 2.5 or newer (`upgrade-guide.md`, "Notable compatibility changes"). Any 4.x broker, including the 4.3.2 default of Strimzi 1.3.1, is fine.
- The streams protocol needs `streams.version=1`. How Strimzi finalises feature versions during upgrades is in [[07 - Operations and Upgrades]].

## Running Streams on EKS

Strimzi has no custom resource for Kafka Streams applications: they are ordinary workloads that you deploy with a Deployment or StatefulSet, and they connect to the cluster through a listener like any other client ([[06 - Kafka on Kubernetes with Strimzi]]). Strimzi does help with credentials (`KafkaUser`) and with pre-created internal topics (`KafkaTopic`).

| Decision | Recommendation | Basis |
|---|---|---|
| Workload type | StatefulSet with one PersistentVolumeClaim per pod for stateful applications; a Deployment is enough for stateless ones. | **Rule of thumb**: a stable volume per pod keeps local state and the EOS process ID across restarts. Test by restarting one pod and checking that `restore-total` stays small. |
| `state.dir` | Explicit path on that volume. | Docs: state.dir must be unique per instance and the default is a temp directory. |
| Volume type | EBS block storage, sized for active plus standby state with headroom. EBS volumes and their pods are bound to one zone ([[06 - Kafka on Kubernetes with Strimzi]], "What EKS must provide"). | **Rule of thumb** for sizing; see Worked example 3. |
| Termination | `terminationGracePeriodSeconds` longer than the application's close timeout, and a shutdown hook calling `KafkaStreams#close`. | **Documented**: `memory-mgmt.md`. |
| Memory | Container limit = heap + RocksDB off-heap + other JVM memory, with headroom. Ask for bounded RocksDB memory. | **Documented** RocksDB behaviour; numbers are a **Rule of thumb** (Worked example 3). |
| Zones | Spread pods across zones and give each a zone tag (`client.tag.zone`, `rack.aware.assignment.tags=zone`) so standbys land in other zones. | **Documented**: `config-streams.md`, "rack.aware.assignment.tags". |
| Interactive queries | If the application serves queries from its stores, `application.server` must be a different reachable `host:port` per instance, for example the pod's stable DNS name behind a headless Service. | **Documented**: `config-streams.md` table, "application.server". |
| Replicas versus partitions | No more pods × threads than tasks; extra pods sit idle (useful only as hot spares). | **Documented**: `architecture.md`. |

A note on the restore consumer: restoring reads changelogs from the beginning, which on a cold start can pull gigabytes from brokers at full speed. That is consumer traffic like any other, and broker quotas on the application's principal also throttle restores ([[19 - Security, Monitoring and the Wider Family]]).

## Upgrades

- **Rolling upgrades** of the Streams library are possible from any version; from 3.4 or older you need two rolling bounces with `upgrade.from` set in the first (`upgrade-guide.md`).
- **Downgrades** across some versions need `state.dir` wiped first: below 4.0 (RocksDB file format change) and below 4.3 (changelog offsets inside the store) (`upgrade-guide.md`, "Notable compatibility changes").
- **Topology changes** can change task IDs and internal topic names. The 4.3.0 notes give an example where "task IDs change and state is restored from the changelog on first startup after upgrading" (KAFKA-20464). The docs' tip for incompatible changes is a new `application.id`, which means new internal topics and a new group; the old ones remain until someone deletes them (`config-streams.md`, "application.id").
- **Resetting** an application to reprocess input: stop all instances, then run `kafka-streams-application-reset.sh` (classic) or `kafka-streams-groups.sh --reset-offsets` (streams groups), always with `--dry-run` first, and delete local state on every pod (`app-reset-tool.md`). The tool resets input offsets and deletes internal topics; it does not touch output topics.
- **Orphaned topics.** Every abandoned `application.id` leaves changelog and repartition topics on the cluster. **Rule of thumb:** keep an inventory of application IDs per team and delete internal topics with the reset or groups tool when an application is retired. Test by listing topics by prefix and comparing with the active groups from `kafka-consumer-groups.sh --list` and `kafka-streams-groups.sh --list`.

## Configuration reference for operators

Defaults from `StreamsConfig.java` (4.3.2), which the generated configuration reference is built from, and descriptions from `config-streams.md`.

| Setting | Default | Change it when | Risk |
|---|---|---|---|
| `application.id` | none (required) | New application, or an incompatible topology change | A new ID starts with empty state and new topics; old topics are orphaned. |
| `num.stream.threads` | 1 | The pod has spare CPU and there are more tasks than threads | More threads per pod means more tasks, state and RocksDB memory per pod. |
| `state.dir` | `${java.io.tmpdir}/kafka-streams` | Always, for stateful apps on Kubernetes | Wrong path or shared path: full restores or lock errors. |
| `replication.factor` | -1 (broker default) | Broker default is not 3 | RF 1 or 2 changelogs lose state with broker failures. |
| `num.standby.replicas` | 0 | Restore time after a failure is too long | Doubles local disk per standby and adds changelog reads. |
| `processing.guarantee` | `at_least_once` | Duplicates in output or state are not acceptable | Transactions, 100 ms commits, `read_committed` downstream, full restore after unclean exits. |
| `commit.interval.ms` | 30000 (100 with EOS) | Lower for fresher output and less replay; higher for fewer commits | Lower means more commit and changelog traffic. |
| `statestore.cache.max.bytes` | 10485760 | More dedup of updates (bigger), or more immediate output (0) | Heap use; output arrives later with bigger caches. |
| `acceptable.recovery.lag` | 10000 | Restores of that many records take well over a minute | Too low: more warmups and probing rebalances. Too high: tasks move before they are warm. |
| `max.warmup.replicas` | 2 | Scaling out should settle faster | More restore traffic at once. |
| `probing.rebalance.interval.ms` | 600000 (minimum 60000) | Faster task migration after scale-out | More rebalances. |
| `topology.optimization` | `none` | Application team wants fewer repartition topics; must also pass the config to `StreamsBuilder.build(props)` | Changing it on a running application changes the topology and its internal topics. |
| `task.timeout.ms` | 300000 | Broker maintenance windows are longer than 5 minutes | Higher hides real failures longer. |
| `state.cleanup.delay.ms` | 600000 | Disk is tight and tasks rarely return | Lower means more full restores after brief moves. |
| `group.protocol` | `classic` | Brokers and clients are 4.2+ and you want broker-driven rebalances | No warmups, no static membership, offline migration only (see above). |
| `ensure.explicit.internal.resource.naming` | false | Always for new applications | Startup fails until every operator is named (that is the point). |

## ksqlDB

ksqlDB is a server that runs SQL statements as continuous queries over Kafka topics. Its own docs: "ksqlDB is built on Kafka Streams" and "The ksqlDB engine translates the DML statement into a Kafka Streams application" (DML: data manipulation language, statements such as `CREATE STREAM AS SELECT`) ([ksqlDB: How it works](https://docs.ksqldb.io/en/latest/operate-and-deploy/how-it-works/), read 2026-12-10). Everything above about internal topics, state and restoration therefore applies to each persistent query. On top, a ksqlDB cluster keeps its statements in a command topic named `_confluent-ksql-<service id>command_topic` (or a config topic in headless mode), where `<service id>` is `ksql.service.id` (same page).

Status, read 2026-12-10:

| Item | What the official sources say |
|---|---|
| Standalone releases | The ksqlDB changelog's newest entry is "Version 0.29.0", dated 2023-06-22 ([ksqlDB changelog](https://docs.ksqldb.io/en/latest/operate-and-deploy/changelog/)). |
| Repository | The GitHub README says "We are no longer accepting contributions from the community." The repository keeps receiving tags numbered by Confluent Platform version, for example `v8.5.0-704` and `v8.4.2-199`, dated 2026-12-10 ([github.com/confluentinc/ksql](https://github.com/confluentinc/ksql), tags page). |
| Licence | "The project is licensed under the Confluent Community License" (README). That is not the Apache licence, so check its terms before offering ksqlDB as a service to others. |
| In Confluent Platform 8.4 | "a commercial component of Confluent Platform" that "remains fully supported for existing applications"; for new stream processing workloads, Confluent Platform for Apache Flink "is the recommended stream processing engine" ([Confluent docs: ksqlDB overview](https://docs.confluent.io/platform/current/ksqldb/overview.html)). |

What it means for this platform: ksqlDB is a reasonable way to read about SQL on streams, but on open-source Kafka with Strimzi it would be a separately licensed server with no new standalone release since mid-2023. Treat it as legacy unless you already run Confluent Platform. Confluent Platform is compared in [[19 - Security, Monitoring and the Wider Family]].

## Apache Flink

Apache Flink describes itself as a "framework and distributed processing engine for stateful computations over unbounded and bounded data streams" ([flink.apache.org](https://flink.apache.org/), read 2026-12-10). Unlike Kafka Streams, it is not a library inside your application: it runs its own cluster (a job manager that coordinates and task managers that do the work), takes periodic checkpoints of its state to external storage such as S3, and reads and writes Kafka through a connector. It also reads and writes many systems other than Kafka.

Status, read 2026-12-10:

| Item | What the official sources say |
|---|---|
| Latest release | "Apache Flink® 2.3.1 is the latest stable release", listed with date 2026-12-05 ([Flink downloads](https://flink.apache.org/downloads/)). |
| Kafka connector | A separate artifact with its own versions: Kafka connector 5.1.0 supports Flink 2.2.x and 2.3.x; 5.0.0 supports 2.1.x and 2.2.x; 3.4.0 supports 1.20.x (downloads page). The Flink 2.3 docs show the dependency `flink-connector-kafka` `5.1.0-2.3` and note that "Flink's streaming connectors are not part of the binary distribution" ([Flink 2.3 Kafka connector](https://nightlies.apache.org/flink/flink-docs-stable/docs/connectors/datastream/kafka/)). |
| Licence | Apache-2.0 ([github.com/apache/flink](https://github.com/apache/flink)). |

What Flink needs from a Kafka platform, from the connector page: with `DeliveryGuarantee.EXACTLY_ONCE` the Kafka sink "will write all messages in a Kafka transaction that will be committed to Kafka on a checkpoint", needs a transactional ID prefix that is unique "across your applications running on the same Kafka cluster", and should set the producer's `transaction.timeout.ms` above the maximum checkpoint duration plus restart time, or "data loss may happen when Kafka expires an uncommitted transaction". That timeout must not exceed the broker's `transaction.max.timeout.ms` (default 900000, 15 minutes), or the producer gets `InvalidTxnTimeoutException` ([[02 - Producers]]). Output becomes visible to `read_committed` consumers only at each checkpoint, so open transactions hold back the last stable offset for up to one checkpoint interval.

### Choosing between them

| Question | Kafka Streams | ksqlDB | Apache Flink |
|---|---|---|---|
| What you deploy | The application's own pods | ksqlDB server cluster | Flink cluster (job manager and task managers), often through its Kubernetes operator |
| Where state lives | Local RocksDB, backed by Kafka changelog topics | Same as Streams | Flink's state backend, checkpointed to external storage |
| Inputs and outputs | Kafka only | Kafka only | Kafka and many other systems |
| Exactly-once | Kafka transactions, commit every 100 ms | Built on Streams | Kafka transactions committed per checkpoint |
| Load on the Kafka cluster | Internal topics, changelogs, repartitions, transactions | Same, plus the command topic | Source and sink traffic and transactions only; state traffic goes to the checkpoint store |
| Licence | Apache 2.0 (part of Kafka) | Confluent Community License | Apache 2.0 |

**Rule of thumb:** for Kafka-to-Kafka processing owned by one application team, Streams is the lightest option because there is no extra cluster. For large state, many sources and sinks, or SQL users, Flink is usually the better fit at the cost of running another platform. Test the choice by prototyping one real job on each and measuring broker traffic, restore or recovery time, and operating effort.

## Worked examples

### 1. Which internal topics an application creates

> [!info] Illustrative. Built from the internal topic rules in `manage-topics.md` and `security.md` and the topic config classes in `streams/.../processor/internals/`. Names assume the developer named every operator, as `ensure.explicit.internal.resource.naming` requires.

Application `orders-enricher-v1` reads `orders` (12 partitions, keyed by order ID). It re-keys by customer (`by-customer`), counts orders per customer (`customer-counts`, key-value store) and counts orders per customer per hour with 7 days of retention (`hourly-counts`, window store).

| Internal topic | Partitions | Cleanup policy | Retention |
|---|---|---|---|
| `orders-enricher-v1-by-customer-repartition` | 12 (largest upstream source) | `delete` | `retention.ms=-1`, purged after commit |
| `orders-enricher-v1-customer-counts-changelog` | 12 | `compact` | none |
| `orders-enricher-v1-hourly-counts-changelog` | 12 | `compact,delete` | 7 days + 1 day = 8 × 86,400,000 = 691,200,000 ms |

Totals: 3 × 12 = 36 partitions; at RF 3 that is 36 × 3 = 108 partition replicas, versus 12 × 3 = 36 for the input topic itself. One small application has tripled the replica count it puts on brokers. Partition limits per broker are discussed in [[05 - Hardware and Sizing on AWS]].

Tasks: sub-topology 0 (read `orders`, re-key, write repartition) has 12 stateless tasks; sub-topology 1 (read repartition, both counts) has 12 stateful tasks with 2 stores each.

### 2. Broker traffic for the same application

> [!info] Illustrative. Built from the topology in example 1 and the record cache rules in `memory-mgmt.md`. Rates and sizes are placeholders; measure with `bytes-produced-total` and `bytes-consumed-total` per topic.

Assumptions: `orders` receives 4 MB/s of 200-byte records, so 4,000,000 / 200 = 20,000 records/s. Changelog records are about 50 bytes. Worst case for changelogs: no cache benefit, one changelog record per input record per store. Output topic gets 1 MB/s. RF 3, `acks=all`.

| Flow | Produced to brokers | Consumed from brokers |
|---|---|---|
| Input `orders` | (by upstream producers) | 4 MB/s |
| Repartition write and read | 4 MB/s | 4 MB/s |
| Two changelogs, worst case | 2 × 20,000 × 50 B = 2 MB/s | 0 in steady state; 2 MB/s with one standby |
| Output | 1 MB/s | (by downstream consumers) |
| **Total from Streams** | 4 + 2 + 1 = 7 MB/s | 4 + 4 + 2 = 10 MB/s with a standby |

Replication of what Streams produces: 7 × (3 − 1) = 14 MB/s of follower traffic. Disk writes across the cluster for Streams' own writes: 7 × 3 = 21 MB/s, compared with 4 × 3 = 12 MB/s for the input topic. Streams adds more broker write load than the data it processes. A larger record cache shrinks the changelog row: with many updates per key per commit interval it can fall far below the worst case.

### 3. Local disk and off-heap memory per pod

> [!info] Illustrative. Built from the RocksDB defaults in `RocksDBStore.java`, the segment interval in `Stores.java`, and the standby guidance in `config-streams.md`. State sizes are placeholders; measure with `total-sst-files-size`.

Deployment: 3 pods, 2 threads each, `num.standby.replicas=1`. The 12 stateful tasks of example 1 spread to 4 active stateful tasks per pod, plus 4 standby tasks per pod.

RocksDB instances per stateful task: 1 for `customer-counts`, plus about 3 live segments for `hourly-counts` (segment interval = 7 days / 2 = 3.5 days, so a 7-day window spans up to 3 segments) = 4.

Per pod: (4 active + 4 standby) × 4 = 32 RocksDB instances. Worst-case off-heap memory with defaults: 32 × (50 MB + 3 × 16 MB) = 32 × 98 MB = 3,136 MB, before heap, record cache (10 MB), consumer and producer buffers. That is often more than the heap. With one shared bounded cache, as in `memory-mgmt.md`, the team chooses the total instead, for example 1 GB.

Local disk: suppose the total logical state is 30 GB (2 GB of counts, 28 GB of hourly windows), spread evenly. Each pod holds 30 / 3 = 10 GB active and 10 GB standby = 20 GB. **Rule of thumb:** provision about twice the live state, so 40 GB per pod, to leave room for RocksDB compaction and growth. Test by watching `total-sst-files-size` and filesystem use during a load test that includes a restart.

Without standbys the disk halves to 20 GB per pod, but a lost pod means restoring 10 GB before its tasks process again.

### 4. How long a restore takes

> [!info] Illustrative. A formula, not a benchmark. Measure `restore-rate` (records per second) and bytes consumed in your own environment.

Restore time ≈ changelog bytes to read / restore throughput.

- Changelog bytes for one pod's active tasks: the compacted size of its changelog partitions. For example 10 GB of state, with a changelog size factor `c` for not-yet-compacted duplicates (c ≥ 1): 10 GB × c.
- Restore throughput `R` in MB/s, limited by broker fetch rate, network, the pod's CPU and the disk's write speed.

With placeholder values c = 1.5 and R = 50 MB/s: 10,000 MB × 1.5 / 50 MB/s = 300 s = 5 minutes of no processing for those tasks after an unclean exit under EOS, or after losing the volume. With a standby, the same failure costs one rebalance instead.

### 5. A Streams application on Strimzi and EKS

> [!info] Illustrative. Built from `security.md` (prefixed ACLs), the KafkaUser CRD `packaging/install/cluster-operator/044-Crd-kafkauser.yaml` in Strimzi 1.3.1, and `memory-mgmt.md` (grace period). The StatefulSet uses standard Kubernetes fields; image, names and sizes are placeholders.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: orders-enricher
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  authentication:
    type: scram-sha-512
  authorization:
    type: simple
    acls:
      - resource:
          type: topic
          name: orders
          patternType: literal
        operations:
          - Read
          - Describe
      - resource:
          type: topic
          name: customer-order-stats
          patternType: literal
        operations:
          - Write
          - Describe
      - resource:
          type: topic
          name: orders-enricher-v1-
          patternType: prefix
        operations:
          - Create
          - Read
          - Write
          - Describe
          - DescribeConfigs
          - Delete
      - resource:
          type: group
          name: orders-enricher-v1
          patternType: literal
        operations:
          - Read
          - Describe
      - resource:
          type: transactionalId
          name: orders-enricher-v1-
          patternType: prefix
        operations:
          - Write
          - Describe
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: orders-enricher
  namespace: apps
spec:
  serviceName: orders-enricher
  replicas: 3
  selector:
    matchLabels:
      app: orders-enricher
  template:
    metadata:
      labels:
        app: orders-enricher
    spec:
      terminationGracePeriodSeconds: 120
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              app: orders-enricher
      containers:
        - name: app
          image: registry.example.com/orders-enricher:1.0.0
          env:
            - name: STATE_DIR
              value: /var/lib/kafka-streams
          resources:
            requests:
              cpu: "2"
              memory: 6Gi
            limits:
              memory: 6Gi
          volumeMounts:
            - name: state
              mountPath: /var/lib/kafka-streams
  volumeClaimTemplates:
    - metadata:
        name: state
      spec:
        accessModes:
          - ReadWriteOnce
        storageClassName: gp3
        resources:
          requests:
            storage: 40Gi
```

The KafkaUser Secret must be mounted in the `apps` namespace by whatever copies secrets there; Strimzi creates it in `kafka`. The 6 GiB memory figure follows from example 3: about 2 GiB heap, 3 GiB worst-case RocksDB, and headroom. The 40 GiB volume follows from example 3 as well. The 120-second grace period must be longer than the close timeout the application passes to `KafkaStreams#close`.

### 6. The matching Streams settings

> [!info] Illustrative. Built from `config-streams.md` (resiliency section, rack-aware tags, `state.dir`) and `upgrade-guide.md` 4.1.0 (explicit naming). The application reads these from its own config; the pod name and zone would be injected per pod.

```properties
application.id=orders-enricher-v1
bootstrap.servers=events-kafka-bootstrap.kafka.svc:9093
client.id=orders-enricher-0
state.dir=/var/lib/kafka-streams
num.stream.threads=2
processing.guarantee=exactly_once_v2
replication.factor=3
topic.min.insync.replicas=2
num.standby.replicas=1
rack.aware.assignment.tags=zone
client.tag.zone=eu-west-1a
ensure.explicit.internal.resource.naming=true
statestore.cache.max.bytes=67108864
```

`67108864` is 64 × 1024 × 1024 = 64 MiB of record cache across the two threads, 32 MiB each. Security settings (SASL with SCRAM-SHA-512, a salted challenge-response password mechanism, over TLS) come from the KafkaUser Secret and the listener and are left out here; see [[19 - Security, Monitoring and the Wider Family]].

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Internal topic RF | -1 (broker default) | 3, via broker `default.replication.factor` or `replication.factor` | **Documented**: resiliency table | Never lower in production | RF below 3 voids EOS and risks state |
| `min.insync.replicas` | 1 | 2 (cluster-wide and `topic.` prefix) | **Documented**: resiliency table | — | Writes stop when 2 of 3 replicas are down (intended) |
| `num.standby.replicas` | 0 | 1 for stateful apps | **Documented**: "Increase the number of standbys to 1 to get instant fail-over" | 0 if state is tiny and restores take seconds | 2× local disk, extra changelog reads |
| `state.dir` on a persistent volume | temp dir | explicit path on a per-pod EBS volume | **Documented** uniqueness; volume is a **Rule of thumb** (test: restart a pod, `restore-total` stays near zero) | Stateless apps need none | Without it, every pod replacement is a full restore |
| `processing.guarantee` | `at_least_once` | `at_least_once` unless the team needs exactly-once | **Rule of thumb**: EOS costs commits, markers and full restores on crash; test by comparing broker load and restart time in staging | Duplicates are unacceptable | See EOS table |
| `ensure.explicit.internal.resource.naming` | false | true | **Documented** purpose (KIP-1111) | — | None in production; startup fails until names exist |
| RocksDB memory | unbounded per store | Bounded shared cache via `rocksdb.config.setter`, plus jemalloc | **Documented**: `memory-mgmt.md` | — | Unbounded: OOM kills, which under EOS trigger full restores |
| Grace period | 30 s (Kubernetes) | Longer than the app's close timeout | **Documented**: `memory-mgmt.md` | — | SIGKILL mid-close: re-restores |
| `group.protocol` | `classic` | `classic` until the team has tested `streams` | **Rule of thumb**: the streams protocol in 4.3 lacks warmups and static membership; test failover time under both in staging | Brokers and clients 4.2.1+ and frequent rebalances hurt | Offline migration needed both ways |
| Client version | — | 4.3.1 or newer (not 4.3.0, not 4.1.0) | **Documented**: upgrade guide notes | — | Known memory leaks |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Application fails at startup with a topic or authorization error, or a streams group stays `NOT_READY` | Internal topics missing and no `Create` permission, or pre-created with the wrong partition count or policy | Grant prefixed `Create` (or the cluster `Create` the streams protocol checks), or fix the pre-created topics to the rules in "Pre-creating internal topics". |
| Repartition topics keep growing | DeleteRecords failing: no `Delete` ACL on internal topics | Add `Delete` on the `<application.id>-` prefix. |
| Pod `OOMKilled` while heap looks fine | RocksDB off-heap memory: many stores, segments and standbys with default per-store caches | Bound RocksDB memory with a shared cache; raise the limit; use jemalloc. |
| Long pause after every pod restart | State lost (no volume) or EOS wipe after unclean exit; no standbys | Persistent `state.dir`, clean shutdown within the grace period, `num.standby.replicas=1`. |
| `OffsetOutOfRangeException` / `TaskCorruptedException` in logs, then a full restore | 4.3 changelog offsets stale after an unclean exit, changelog compacted past them | Clean shutdowns; smaller write buffers for low-traffic stores (`memory-mgmt.md`). Self-heals. |
| Rebalances every 10 minutes for a long time after scaling | Probing rebalances while warmups catch up | Expected. Raise `max.warmup.replicas` or check that warmups are actually restoring. |
| "Detected that the thread is being fenced" | A thread missed a rebalance, usually processing slower than `max.poll.interval.ms` | Find slow processing or long GC; reduce `max.poll.records` or raise the poll interval ([[03 - Consumers and Groups]]). |
| Client in `ERROR`, pod still `Running` | Uncaught exception, default handler shut the client down | Liveness probe on client state; fix the cause; consider handlers or a DLQ for bad records. |
| `ProducerFencedException` or `InvalidProducerEpochException` in an EOS app | Two instances with the same transactional ID, or a zombie after a long pause | Check for duplicate pods sharing a `state.dir`/process ID; Streams normally recovers by rejoining. |
| `read_committed` consumers of Streams output lag in bursts | EOS transactions and markers; open transactions hold the LSO | Expected up to the commit interval; check for stuck transactions with `kafka-transactions.sh` ([[02 - Producers]]). |
| "Unable to initialize state, this can happen if multiple instances of Kafka Streams are running in the same state directory" at startup | Two instances share one `state.dir`, or a previous process still holds it | One volume per pod; never share `state.dir`. |
| Application restarts with empty state after an upgrade | Topology change renamed internal topics or task IDs | Name every operator; plan a reset or migration; delete orphaned topics. |
| Join returns nothing or wrong matches | Input topics not co-partitioned (different partition counts or partitioners) | Repartition one side or fix the topic. |

## Debugging

### Evidence to collect first

1. Client state per pod (`state` metric or application logs with "State transition from ... to ..."), and whether any pod is in `PENDING_ERROR` or `ERROR`.
2. The topology: `Topology#describe()` output from the application team, to know sub-topologies, stores and internal topic names.
3. The group: `kafka-consumer-groups.sh --describe --group <application.id>` (classic) or `kafka-streams-groups.sh --describe --group <application.id> --members --offsets --state` (streams protocol).
4. Internal topics: `kafka-topics.sh --describe` for each `<application.id>-` topic: partition counts, cleanup policy, RF, min ISR.
5. Pod events and resources: OOM kills, restarts, volume attachment, termination reason.
6. Restore activity: `restore-remaining-records-total` per task and `active-restoring-tasks` per thread.

All commands are examples to read, not to run against a live cluster from this page.

### Metrics that matter

Streams metrics are JMX MBeans in the `kafka.streams` domain with recording levels `info`, `debug` and `trace` (`metrics.recording.level`, default `INFO`) (`docs/operations/monitoring.md`, "Streams Monitoring"). The names below were checked in the 4.3.2 code.

| What to watch | Metric | Level | Healthy |
|---|---|---|---|
| Client state | `kafka.streams:type=stream-metrics,client-id=*` attribute `state` (string) or `client-state` (number) | info | `RUNNING` |
| Dead threads | `stream-metrics` `alive-stream-threads`, `failed-stream-threads` | info | alive = configured; failed = 0 |
| Thread time split | `stream-thread-metrics` `process-ratio`, `poll-ratio`, `commit-ratio`, `punctuate-ratio` | info | High `commit-ratio` means commits dominate |
| Throughput | `stream-thread-metrics` `process-rate`, `poll-records-avg` | info | Stable |
| Dropped records | `stream-task-metrics` `dropped-records-total` | info | 0, or explained |
| Lateness | `stream-task-metrics` `record-lateness-max` | debug | Below the window grace period |
| Restore progress | `stream-task-metrics` `restore-remaining-records-total` | info | Falling to 0 |
| Restore threads | `stream-state-updater-metrics` `active-restoring-tasks`, `standby-updating-tasks`, `active-restore-ratio`, `standby-update-ratio`, `idle-ratio` | info | 0 restoring in steady state |
| End-to-end latency | `stream-processor-node-metrics` `record-e2e-latency-avg/max` | info | Within the service level |
| RocksDB memory | `stream-state-metrics` `block-cache-usage`, `size-all-mem-tables`, `estimate-table-readers-mem` | info | Within the memory budget |
| RocksDB disk | `stream-state-metrics` `total-sst-files-size`, `live-sst-files-size` | info | Within the volume |
| RocksDB stalls | `stream-state-metrics` `write-stall-duration-total`, `compaction-pending` | debug / info | Near 0 |
| Open iterators | `stream-state-metrics` `num-open-iterators`, `oldest-iterator-open-since-ms` | info | Low; an old open iterator is a leak |
| Input lag | Consumer `records-lag-max`, or group lag from the tools ([[03 - Consumers and Groups]]) | — | Bounded |
| Streams groups on brokers | `kafka.server:type=group-coordinator-metrics,name=streams-group-count,state=*`, `streams-group-rebalance-rate` | — | No groups stuck in `not_ready` |

### Log lines worth knowing

All verified in the 4.3.2 code:

| Log text | Meaning | Where |
|---|---|---|
| `State transition from RUNNING to REBALANCING` (and other pairs) | Client or thread state change | `KafkaStreams.java` line 371, `StreamThread.java` line 276 |
| `Detected that the thread is being fenced. This implies that this thread missed a rebalance and dropped out of the consumer group.` | Thread kicked out of the group | `StreamThread.java` line 1131 |
| `Encountered the following exception during processing and the registered exception handler opted to SHUTDOWN_CLIENT. The streams client is going to shut down now.` | Fatal error; client heads to `ERROR` | `KafkaStreams.java` line 529 |
| `State store ... did not find checkpoint offsets while stores are not empty, since under EOS it has the risk of getting uncommitted data in stores we have to treat it as a task corruption error and wipe out the local state` | EOS full restore after an unclean exit | `ProcessorStateManager.java` line 341 |
| `Unable to obtain lock as state directory is already locked by another process`, then `Unable to initialize state, this can happen if multiple instances of Kafka Streams are running in the same state directory` | Shared or still-locked `state.dir` | `StateDirectory.java` lines 350-354 |

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Default deserialization handler | The optional-parameters table lists `deserialization.exception.handler` with default `LogAndContinueExceptionHandler` and its deprecated alias with `LogAndFailExceptionHandler` (`docs/streams/developer-guide/config-streams.md`). The generated configuration reference (`docs/configuration/kafka-streams-configs.md`, built from `StreamsConfig`) gives `LogAndFailExceptionHandler`. This file follows the reference page. | Both settings default to `LogAndFailExceptionHandler` (`streams/src/main/java/org/apache/kafka/streams/StreamsConfig.java` lines 944-948 and 989-993). | A record that cannot be deserialized stops the application by default; it is not skipped. Plan for that in alerting. |
| `rack.aware.assignment.strategy` values | The parameter table lists `"balance_suttopology"`; the section below it lists `balance_subtopology` (`config-streams.md`). | Only `none`, `min_traffic` and `balance_subtopology` pass validation (`StreamsConfig.java`, `RACK_AWARE_ASSIGNMENT_STRATEGY_CONFIG` definition). | Copying the table value makes the application fail at startup with a config error. Use `balance_subtopology`. |
| Rack-aware cost settings | The parameter table has two rows named `rack.aware.assignment.non_overlap_cost`; the second describes cross-rack traffic cost (`config-streams.md`). | The second setting is `rack.aware.assignment.traffic_cost` (`StreamsConfig.java`, `RACK_AWARE_ASSIGNMENT_TRAFFIC_COST_CONFIG`). | Use `traffic_cost` for traffic cost. |
| MBean of thread ratio metrics | `commit-ratio` and `poll-ratio` are listed under `kafka.consumer:type=consumer-coordinator-metrics,client-id=...`, and `process-ratio` under `kafka.streams:type=type=stream-thread-metrics,client-id=...` (`docs/operations/monitoring.md`, "Thread Metrics"). | All three are registered in group `stream-thread-metrics` with the thread tags, like the other thread metrics (`streams/.../processor/internals/metrics/ThreadMetrics.java`, `processRatioSensor`, `pollRatioSensor`, `commitRatioSensor`). | Scrape them from `kafka.streams:type=stream-thread-metrics,thread-id=...`; dashboards built from the doc's names stay empty. |
| Task restore metrics | Lists `record-rate` and `record-total` ("records restored") and `update-rate`/`update-total` at task level, all with recording level `debug`, and no remaining-records metric (`monitoring.md`, "Task Metrics"). | Registers `restore-rate`, `restore-total`, `update-rate`, `update-total` at `debug`, plus `restore-remaining-records-total` at `info` (`TaskMetrics.java`, `restoreSensor`, `restoreRemainingRecordsSensor`). | Alert on `restore-remaining-records-total`, which the metrics table does not mention. |
| State updater metrics | The 4.3.0 upgrade notes name `active-restore-ratio`, `standby-restore-ratio`, `idle-ratio` and `checkpoint-ratio` as "streams state updater metrics" (`docs/streams/upgrade-guide.md`); the metrics table does not list them. | Group `stream-state-updater-metrics` registers `active-restoring-tasks`, `standby-updating-tasks`, `active-paused-tasks`, `standby-paused-tasks`, `idle-ratio`, `active-restore-ratio`, `standby-update-ratio` and `checkpoint-ratio` (`DefaultStateUpdater.java` lines 1182-1250). There is no `standby-restore-ratio`. | Use `standby-update-ratio`. The restoring-task counts are the simplest restore alert. |

## Checklist

- [ ] Every Streams application has a unique `application.id`, and the team keeps an inventory of IDs and their internal topics.
- [ ] Brokers set `default.replication.factor: 3` and `min.insync.replicas: 2`, or applications set `replication.factor=3` and `topic.min.insync.replicas=2`.
- [ ] Each application's principal has prefixed ACLs on `<application.id>-` topics (including `Delete`), its group, and, for EOS, its transactional IDs.
- [ ] Internal topics are either created by the application or pre-created with the documented partition counts and cleanup policies.
- [ ] `ensure.explicit.internal.resource.naming=true` is set, so upgrades cannot silently rename state.
- [ ] Stateful applications run as StatefulSets with one persistent volume per pod and an explicit `state.dir`.
- [ ] Pod memory limits include RocksDB off-heap memory, and RocksDB memory is bounded.
- [ ] The grace period is longer than the application's close timeout, and the app closes `KafkaStreams` on SIGTERM.
- [ ] Liveness probes fail on `ERROR` and `PENDING_ERROR` client states.
- [ ] `num.standby.replicas` (or `streams.num.standby.replicas` on streams groups) is 1 for applications that cannot wait for a restore, and standbys are spread across zones.
- [ ] No client runs Kafka Streams 4.1.0 or 4.3.0.
- [ ] Alerts exist for client state, `failed-stream-threads`, `restore-remaining-records-total`, `dropped-records-total`, input lag and pod OOM kills.
- [ ] EOS applications run on a cluster with at least 3 brokers and healthy `__transaction_state`, and their downstream consumers use `read_committed`.
- [ ] Retired applications' internal topics and groups are deleted.

## Sources

All Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at 1.3.1.

Kafka Streams documentation (`docs/streams/`):

- `architecture.md`: partitions and tasks, threading, local state, fault tolerance, standbys and rack awareness.
- `core-concepts.md`: topology, time, state, processing guarantees.
- `developer-guide/manage-topics.md`: user and internal topics and their settings.
- `developer-guide/running-app.md`: scaling, restoration, warmups, `PENDING_ERROR` and `ERROR`.
- `developer-guide/config-streams.md`: every setting, resiliency recommendations, client defaults and overrides, client IDs.
- `developer-guide/memory-mgmt.md`: record cache, RocksDB memory, changelog offset durability, jemalloc.
- `developer-guide/security.md`: ACLs, streams protocol ACLs, pre-creating internal topics.
- `developer-guide/streams-rebalance-protocol.md`: KIP-1071 status, configuration, migration, metrics.
- `developer-guide/kafka-streams-group-sh.md`, `developer-guide/app-reset-tool.md`: tools.
- `upgrade-guide.md`: compatibility, downgrades, 4.0 to 4.3 changes and known bad versions.

Other Kafka documentation: `docs/configuration/kafka-streams-configs.md`, `docs/operations/monitoring.md` ("Streams Monitoring", "Group Coordinator Monitoring"), `docs/security/authorization-and-acls.md`.

Kafka code:

- `streams/src/main/java/org/apache/kafka/streams/StreamsConfig.java`: defaults, client overrides, non-configurable settings.
- `streams/src/main/java/org/apache/kafka/streams/KafkaStreams.java`: client states, default uncaught exception handling.
- `streams/src/main/java/org/apache/kafka/streams/CloseOptions.java`: default group membership on close.
- `streams/src/main/java/org/apache/kafka/streams/state/internals/RocksDBStore.java`, `AbstractSegments.java`; `streams/src/main/java/org/apache/kafka/streams/state/Stores.java`.
- `streams/src/main/java/org/apache/kafka/streams/processor/internals/`: `InternalTopicConfig.java`, `RepartitionTopicConfig.java`, `UnwindowedUnversionedChangelogTopicConfig.java`, `WindowedChangelogTopicConfig.java`, `VersionedChangelogTopicConfig.java`, `ActiveTaskCreator.java`, `StateDirectory.java`, `StateManagerUtil.java`, `ProcessorStateManager.java`, `StreamThread.java`, `StreamsPartitionAssignor.java`, `TaskManager.java`, `DefaultStateUpdater.java`, `metrics/ThreadMetrics.java`, `metrics/TaskMetrics.java`.
- `core/src/main/scala/kafka/server/KafkaApis.scala`: `handleStreamsGroupHeartbeat`, `isStreamsGroupProtocolEnabled`.
- `group-coordinator/src/main/java/org/apache/kafka/coordinator/group/GroupCoordinatorConfig.java`: streams group defaults.
- `server-common/src/main/java/org/apache/kafka/server/common/StreamsVersion.java`: `streams.version` feature.

Strimzi: `packaging/install/cluster-operator/044-Crd-kafkauser.yaml` (ACL resource types and pattern types).

Web pages, all read 2026-12-10:

- ksqlDB: [How it works](https://docs.ksqldb.io/en/latest/operate-and-deploy/how-it-works/), [Changelog](https://docs.ksqldb.io/en/latest/operate-and-deploy/changelog/), [GitHub repository and tags](https://github.com/confluentinc/ksql), [Confluent Platform 8.4 ksqlDB overview](https://docs.confluent.io/platform/current/ksqldb/overview.html).
- Apache Flink: [home page](https://flink.apache.org/), [downloads](https://flink.apache.org/downloads/), [GitHub repository](https://github.com/apache/flink), [Kafka connector docs for Flink 2.3](https://nightlies.apache.org/flink/flink-docs-stable/docs/connectors/datastream/kafka/).

## Self-check questions

1. A Streams application with `application.id=billing-v3` re-keys its input and counts per key. Which internal topics does it create, with which cleanup policies, and how many partitions does each get if the input has 24 partitions?
2. Why can a Streams pod be OOM-killed while its JVM heap is only half used?
3. A stateful Streams application runs with `exactly_once_v2` and no standbys. One pod is OOM-killed. What happens to that pod's tasks when it restarts, and why is it slower than under at-least-once?
4. What permission does a Streams application need so that its repartition topics do not keep growing, and why?
5. An operator moves an application to `group.protocol=streams`. Name two client settings that stop having any effect, and where standby replicas are configured instead.
6. The application team changed the topology and the new version started with empty state. What likely happened, and which setting would have caught it?
7. Your cluster has two brokers. Why does a Streams application with `exactly_once_v2` fail to work by default?
8. For Flink's exactly-once Kafka sink, which producer setting must be larger than the longest checkpoint plus restart time, and what broker setting caps it?

> [!success]- Answers
> 1. `billing-v3-<name>-repartition` with `cleanup.policy=delete` and `retention.ms=-1` (purged by Streams after commit), and `billing-v3-<store>-changelog` with `cleanup.policy=compact`. Both get 24 partitions: the repartition topic takes the largest upstream partition count, and the changelog matches the task count of its sub-topology.
> 2. RocksDB allocates block cache and memtables off the heap, per store instance: by default 50 MB plus up to 3 × 16 MB each, and window stores use several instances. The heap limit does not cap that, but the container limit does.
> 3. Under EOS an unclean close wipes the task's local state, and on restart a non-empty store without checkpointed offsets is treated as corrupted. The tasks restore their whole state from the changelog before processing. Under at-least-once they would resume from the last checkpoint and replay only a little.
> 4. `Delete` on the internal topics (prefix `<application.id>-`). Repartition topics have infinite retention; Streams removes consumed records with DeleteRecords, which requires `Delete` on the topic.
> 5. Any two of `num.standby.replicas`, `acceptable.recovery.lag`, `max.warmup.replicas`, `probing.rebalance.interval.ms`, the `rack.aware.assignment.*` settings, `task.assignor.class`, `session.timeout.ms`, `heartbeat.interval.ms`. Standbys are set on the group with `streams.num.standby.replicas` (`kafka-configs.sh --entity-type groups`), defaulting to the broker's `group.streams.num.standby.replicas`.
> 6. An operator without an explicit name got a generated name with a counter; the change shifted the counters, so stores and internal topics got new names and the old state was left behind. `ensure.explicit.internal.resource.naming=true` makes the application refuse to start while any internal resource has a generated name.
> 7. EOS uses transactions, and `__transaction_state` defaults to replication factor 3 with min ISR 2, so the docs say EOS by default "requires a cluster of at least three brokers". On a test cluster you would lower `transaction.state.log.replication.factor` and `transaction.state.log.min.isr`.
> 8. The producer's `transaction.timeout.ms`. The broker's `transaction.max.timeout.ms` (default 900000, 15 minutes) is the largest value a producer may request.

**Next:** [[19 - Security, Monitoring and the Wider Family]]
