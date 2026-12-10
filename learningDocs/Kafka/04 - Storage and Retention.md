#kafka #operations #architecture

# Storage and Retention

> [!abstract] What you will learn
> - What a partition looks like on a broker's disk: segments, the files beside them, and when a new segment starts.
> - How Kafka uses the page cache, when data actually reaches the disk, and what a crash can and cannot lose.
> - How retention by time and by size really works, and how to work out the age and size of what stays on disk.
> - How compaction and tombstones work, what they guarantee, and why Kafka Connect's internal topics depend on them.
> - What tiered storage is in Kafka 4.3.2, its limits, its settings, and how Strimzi 1.3.1 supports it.
> - How `acks`, `min.insync.replicas`, Eligible Leader Replicas and unclean leader election trade durability for availability.
> - How Kafka handles several disks per broker (JBOD) and a failed or full disk, and how that looks on Strimzi.
> - Where the 4.3 docs disagree with the code on storage, and what that means for you.

## Summary

Every partition replica is a directory of files on one broker disk. The data lives in segment files that are only ever appended to. Only the newest segment, the active segment, takes writes. Kafka closes it and starts a new one when it reaches `segment.bytes` (1 GiB) or `segment.ms` (7 days). Each segment has a sparse offset index and a time index so a read can jump close to any offset or timestamp.

Kafka writes into the Linux page cache and, by default, never forces data to disk on the write path. The docs say durability comes from replication, not from fsync: a broker that crashes rebuilds what it lost from the other replicas. This is safe as long as at least one in-sync replica survives. It is not safe if every in-sync copy loses its unflushed data at the same moment, which is why replicas belong in different availability zones.

Retention removes whole segments, never single records, and never the active segment until it rolls. Time retention looks at the newest timestamp in each closed segment. So the oldest data on disk is older than `retention.ms` by up to one segment's lifetime, and on quiet partitions that can be days.

Compaction is the other cleanup policy. It keeps at least the latest record for every key and removes older ones in the background. A record with a key and a null value, a tombstone, deletes the key and is itself removed after `delete.retention.ms`. Kafka's own `__consumer_offsets` and Kafka Connect's config, offset and status topics rely on compaction.

Tiered storage moves closed segments to a remote store such as Amazon S3 and keeps only recent data on broker disks. It is production-ready, but Kafka ships no remote storage implementation, it does not work with compacted topics, and on Strimzi you build your own broker image with a plugin.

Durability is a set of choices: replication factor (RF), `min.insync.replicas`, producer `acks`, whether unclean leader election is allowed, and where replicas sit. The settings in [[01 - How Kafka Works]] (RF 3, `min.insync.replicas=2`, `acks=all`, unclean election off, one replica per zone) are the documented baseline. This file explains what each one protects against and what it costs.

## New terms in this file

The shared glossary is in [[01 - How Kafka Works]]. This file adds:

| Term | Meaning in this series |
|---|---|
| Log directory (log dir) | One entry of the broker's `log.dirs` setting, usually one mounted volume. Each partition replica lives entirely inside one log directory. |
| Active segment | The newest segment of a partition's log, the only one that takes writes. |
| Roll | Closing the active segment and starting a new one. |
| Recovery point | The offset up to which Kafka knows a partition's log was flushed to disk. Kept per log directory in a checkpoint file. |
| Clean shutdown / unclean shutdown | A clean shutdown flushes everything and writes a marker file. Anything else (crash, kill, power loss) is unclean and triggers log recovery at the next start. |
| Cleanup policy | `cleanup.policy`: `delete` (retention by time and size), `compact`, both, or empty (keep forever). |
| Log cleaner | The pool of broker background threads that compacts logs. |
| Head / tail (of a compacted log) | The tail is the part already compacted. The head is the newer part not yet compacted. |
| Dirty ratio | The share of a compacted log's bytes that are in the not-yet-compacted head. |
| Tombstone | A record with a key and a null value. In a compacted topic it means "delete this key". |
| Tiered storage | Keeping closed segments in a remote store (the remote tier) and only recent segments on broker disks (the local tier). |
| RSM / RLMM | Remote Storage Manager: the plugin that copies segments to and from the remote store. Remote Log Metadata Manager: the component that tracks which segments are remote. |
| JBOD | "Just a bunch of disks": several independent volumes per broker instead of one large or RAID volume. |
| Cordoned log directory | A log directory that receives no new partitions (4.3 feature). |

## The log on disk

### Files in a partition directory

A topic named `orders` with two partitions has directories `orders-0` and `orders-1` on the brokers that host their replicas (`docs/implementation/log.md`). On Strimzi the directories sit under `/var/lib/kafka/data-<volume_id>/kafka-log<pod_id>` for JBOD storage, or `/var/lib/kafka/data/kafka-log<pod_id>` for a single persistent volume (Strimzi `documentation/modules/configuring/con-config-storage-kraft.adoc`).

Inside a partition directory, every segment is a group of files named after the segment's base offset, the first offset it contains, padded to 20 digits:

| File | What it holds | Source |
|---|---|---|
| `00000000000000368769.log` | The record batches themselves, in the same format the producer sent and the consumer receives. | `log.md`; `message-format.md` |
| `.index` | Offset index: maps offsets to byte positions in the `.log` file. Sparse. | `TopicConfig.SEGMENT_INDEX_BYTES_DOC`; `hardware-and-os.md` |
| `.timeindex` | Time index: maps timestamps to offsets, for lookups by time. | `hardware-and-os.md` |
| `.txnindex` | Aborted transactions in this segment, used by `read_committed` consumers. Only present when needed. | code: `LogFileUtils.java` |
| `.snapshot` | Producer state (producer IDs and sequence numbers for idempotent producers) at a segment boundary. | code: `LogFileUtils.java`, `UnifiedLog.roll` |
| `leader-epoch-checkpoint` | Which leader epoch started at which offset. Used to find where logs diverge after a leader change ([[01 - How Kafka Works]]). | code: `LeaderEpochCheckpointFile.java` |
| `partition.metadata` | The topic ID, so a recreated topic with the same name is not confused with the old one. | code: `PartitionMetadataFile.java` |

Files with the suffixes `.deleted`, `.cleaned` and `.swap` are temporary states during deletion and compaction. A partition directory ending in `-delete` is waiting to be removed, `-future` is a copy being moved to another log directory, and `-stray` is a replica the broker found but should not host (`LogFileUtils.java`). Do not edit or delete any of these by hand while the broker runs.

At the top of each log directory the broker keeps a few checkpoint files: `meta.properties` (cluster ID, node ID and directory ID written by `kafka-storage.sh format`), `recovery-point-offset-checkpoint`, `replication-offset-checkpoint` (high watermarks), `log-start-offset-checkpoint` and `cleaner-offset-checkpoint` (code: `LogManager.java`, `ReplicaManager.scala`, `LogCleanerManager.java`, `MetaPropertiesEnsemble.java`).

```mermaid
flowchart LR
  subgraph dir["/var/lib/kafka/data-0/kafka-log3/orders-0"]
    S1["Segment 0<br/>.log .index .timeindex<br/>(closed)"]
    S2["Segment 368769<br/>.log .index .timeindex<br/>(closed)"]
    S3["Segment 737337<br/>.log .index .timeindex<br/>(active: appends go here)"]
  end
  S1 --> S2 --> S3
  R["Retention and compaction<br/>work on closed segments"] -.-> S1
  R -.-> S2
  P["Producer appends"] --> S3
```

### Segments and when they roll

New data is only appended to the active segment. Kafka rolls it when any one of these is true (code: `LogSegment.shouldRoll`):

| Trigger | Setting (topic / broker) | Default |
|---|---|---|
| The segment would exceed its size limit with the next batch | `segment.bytes` / `log.segment.bytes` | 1073741824 (1 GiB), minimum 1 MiB |
| The segment's records span more than the time limit (minus jitter) | `segment.ms` / `log.roll.ms`, `log.roll.hours` | 604800000 ms (7 days) |
| Random jitter subtracted from the time limit | `segment.jitter.ms` / `log.roll.jitter.ms` | 0 |
| The offset index or time index is full | `segment.index.bytes` / `log.index.size.max.bytes` | 10485760 (10 MiB) |

Defaults are from `LogConfig.java` and `ServerLogConfigs.java`. The minimum segment size rose from 14 bytes to 1 MB in 4.0 (`docs/getting-started/upgrade.md`).

Two details matter in practice:

- **The time limit is measured with record timestamps, not the wall clock.** The code compares the timestamp of the incoming batch with the first timestamp in the segment (`LogSegment.timeWaitedForRoll`). Roll checks happen when a batch is appended, so a partition that receives nothing does not roll by time. The exception: when time retention says the active segment has expired, Kafka rolls it so it can be deleted (`TopicConfig.RETENTION_MS_DOC`).
- **Retention and compaction only touch closed segments.** The docs: "Retention and cleaning is always done a file at a time so a larger segment size means fewer files but less granular control over retention" (`TopicConfig.SEGMENT_BYTES_DOC`), and `segment.ms` exists "to ensure that retention can delete or compact old data" (`TopicConfig.SEGMENT_MS_DOC`).

### Indexes and how a read finds an offset

A fetch names an offset. The broker finds the segment whose base offset is the largest one not above the requested offset, then looks in that segment's offset index for the nearest indexed offset below the target, and scans the `.log` file forward from that byte position (`log.md`, "Reads").

The index is sparse. The broker adds an index entry roughly every `index.interval.bytes` (default 4096) bytes of log: "More frequent indexing allows reads to jump closer to the exact position in the log but results in larger index files. You probably don't need to change this" (`TopicConfig.INDEX_INTERVAL_BYTES_DOC`). The offset index file is preallocated to `segment.index.bytes` and shrunk when the segment rolls (`TopicConfig.SEGMENT_INDEX_BYTES_DOC`). In the code an offset index entry is 8 bytes and a time index entry 12 bytes (`OffsetIndex.java`, `TimeIndex.java`).

The index files are memory-mapped (mmap: the kernel maps the file into the process's memory so it can be read like an array). Each segment uses two memory-map areas, which is why many partitions or small segments can exhaust the kernel's `vm.max_map_count` (`hardware-and-os.md`; see [[01 - How Kafka Works]]). Every segment file also costs file descriptors: the docs say a broker "needs at least (number_of_partitions)*(partition_size/segment_size) to track all log segments in addition to the number of connections" and recommend at least 100000 file descriptors as a start (`hardware-and-os.md`).

## Page cache, flushing and crash recovery

### What Kafka writes and when it reaches the disk

The design doc's rule: "All data is immediately written to a persistent log on the filesystem without necessarily flushing to disk. In effect this just means that it is transferred into the kernel's pagecache" (`docs/design/design.md`, "Don't fear the filesystem!"). The Linux kernel's flusher threads write dirty pages to disk in the background according to the kernel's own dirty-page policy (`hardware-and-os.md`, "Understanding Linux OS Flush Behavior").

Kafka itself calls fsync (the system call that forces a file's data onto the physical device) in a few places only:

| When | What is forced to disk | Source |
|---|---|---|
| After a segment rolls | The previous segments, up to the new segment's base offset, in a background task | code: `UnifiedLog.roll` schedules `flushUptoOffsetExclusive` |
| On clean shutdown | All segments, including the active one | code: `UnifiedLog.flush` |
| Every `flush.messages` records or `flush.ms` milliseconds | The active segment | `TopicConfig.FLUSH_MESSAGES_INTERVAL_DOC`, `FLUSH_MS_DOC` |

The last row is off by default: both `flush.messages` and `flush.ms` default to `Long.MAX_VALUE` (9223372036854775807), and so does `log.flush.scheduler.interval.ms`, the broker task that checks `flush.ms` (`ServerLogConfigs.java`, `LogConfig.java`). The docs recommend keeping it that way: "We recommend using the default flush settings which disable application fsync entirely ... We generally feel that the guarantees provided by replication are stronger than sync to local disk, however the paranoid still may prefer having both" (`hardware-and-os.md`, "Application vs. OS Flush Management"). The cost of forcing flushes is latency and less efficient disk use, because "fsync in most Linux filesystems blocks writes to the file" (same section).

Every `log.flush.offset.checkpoint.interval.ms` (default 60000) the broker records the recovery point, the offset up to which it knows the log is on disk (`ServerLogConfigs.LOG_FLUSH_OFFSET_CHECKPOINT_INTERVAL_MS_DOC`).

### What survives which failure

The docs promise: "a committed message will not be lost, as long as there is at least one in sync replica alive, at all times" (`design.md`, "Replication"), and "durability in Kafka does not require syncing data to disk, as a failed node will always recover from its replicas" (`hardware-and-os.md`). The table below spells out what that means for each kind of failure on EKS (Amazon Elastic Kubernetes Service).

| Failure | Unflushed data on that broker | Why | Effect on committed data |
|---|---|---|---|
| Kafka process killed (an OOM kill, meaning killed for using too much memory; `SIGKILL`; a failed liveness probe) | Survives in the node's page cache | The page cache belongs to the kernel, not to the process. The design doc notes the cache "will stay warm even if the service is restarted". | None. The broker still runs log recovery at start, because it did not shut down cleanly. |
| Node or kernel crash, instance stop, power loss | Can be lost | Dirty pages not yet written by the kernel vanish with the node. | None while another in-sync replica survives: the restarted broker truncates and re-fetches. |
| Volume lost (deleted or corrupted) | All data on it is lost | Nothing on the volume survives. | None while another in-sync replica survives: the replica is rebuilt from the leader. |
| Every in-sync replica of a partition crashes at the same moment (for example all in one zone during a power event) | Lost on all of them | No surviving copy holds the unflushed tail. | Recently committed records can be lost. This is outside the documented guarantee. |

The first row is a **Rule of thumb** that follows from how Linux page caching works and from the design doc's remark; test it by killing a broker process in a test cluster and comparing log end offsets before and after with `kafka-get-offsets.sh`. The last row is why the documented guarantee says "at least one in sync replica alive". Spreading each partition's replicas across availability zones makes it very unlikely that all copies lose power together ([[05 - Hardware and Sizing on AWS]], [[06 - Kafka on Kubernetes with Strimzi]]).

### Recovery after an unclean shutdown

At start, a broker that did not shut down cleanly recovers each partition's log from its recovery point. For each segment above the recovery point it reads every batch, checks each batch's CRC (cyclic redundancy check, a checksum that detects corrupted bytes), rebuilds the offset and time indexes, and truncates the log at the first invalid batch (`hardware-and-os.md`: "When recovering from a crash for any log segment not known to be fsync'd Kafka will check the integrity of each message by checking its CRC and also rebuild the accompanying offset index file"). The truncated records were not on disk, so the broker re-fetches them from the leader before it rejoins the ISR, the in-sync replica set.

Recovery reads data, so it takes time proportional to the unflushed data. `num.recovery.threads.per.data.dir` (default 2 since 4.0) sets the parallelism per log directory; the docs say the higher default gives "faster recovery post unclean shutdown at the expense of extra IO cycles" (`upgrade.md`, 4.0 notes). Progress shows in `kafka.log:type=LogManager,name=remainingLogsToRecover` and `remainingSegmentsToRecover` (`monitoring.md`).

On Strimzi, a pod gets `terminationGracePeriodSeconds` (default 30) between the stop signal and a forced kill (the KafkaNodePool CRD, the CustomResourceDefinition that defines the resource's fields: `spec.template.pod.terminationGracePeriodSeconds`). A broker that cannot finish its controlled shutdown in that time is killed and starts with log recovery. The CRD description itself says you "might need to increase the grace period for very large Kafka clusters". Rolling restarts are covered in [[07 - Operations and Upgrades]].

### Flush settings

| Setting | Default | When to change | Risk |
|---|---|---|---|
| `flush.messages` (topic), `log.flush.interval.messages` (broker) | `Long.MAX_VALUE` (off) | **Documented**: the docs recommend not setting it. Consider it only for a topic that cannot be replicated (RF 1) and must survive a node crash. | Every flush blocks writes to the file; throughput drops and latency rises. |
| `flush.ms` (topic), `log.flush.interval.ms` (broker) | `Long.MAX_VALUE` (off) | As above. A time-based flush also needs `log.flush.scheduler.interval.ms` lowered, because that task checks `flush.ms`. | Same as above. |
| `log.flush.offset.checkpoint.interval.ms` | 60000 | Rarely. | Longer intervals mean more data to recover after a crash. |
| `num.recovery.threads.per.data.dir` | 2 | **Rule of thumb**: raise when restart after a crash takes too long and disks are not saturated during recovery; test by timing a forced restart in a test cluster. | More recovery I/O competes with replication catch-up at start. |

## Retention by time and size

### How deletion works

The default cleanup policy is `delete` (`log.cleanup.policy=delete`). Every `log.retention.check.interval.ms` (default 300000, five minutes) the broker checks each partition and deletes closed segments that break a limit (`ServerLogConfigs.java`, `log.md` "Deletes"):

| Setting (topic / broker) | Default | Rule |
|---|---|---|
| `retention.ms` / `log.retention.ms`, `log.retention.minutes`, `log.retention.hours` | 7 days (`log.retention.hours=168`) | A segment is deleted when its largest record timestamp is older than this. `-1` means no time limit. |
| `retention.bytes` / `log.retention.bytes` | -1 (no limit) | Per partition, not per topic: "multiply it by the number of partitions to compute the topic retention in bytes" (`TopicConfig.RETENTION_BYTES_DOC`). |
| `file.delete.delay.ms` / `log.segment.delete.delay.ms` | 60000 | A deleted segment is first renamed with `.deleted` and removed from disk after this delay. |

Facts from the docs and code that shape real behaviour:

- **Whole segments only.** "Data is deleted one log segment at a time" (`log.md`).
- **Time retention uses the newest timestamp in the segment.** "The largest timestamp in a segment file (order of records is not relevant) defining the retention time for the entire segment" (`log.md`). With the default `message.timestamp.type=CreateTime`, that is the producer's clock.
- **A record stamped in the future pins its segment.** The code skips a segment whose largest timestamp is in the future and logs `contains future timestamp(s), making it ineligible to be deleted` (`UnifiedLog.deleteRetentionMsBreachedSegments`). Deletion stops at the first segment it may not delete, so everything after it stays too. The broker rejects records more than `message.timestamp.after.max.ms` (default 3600000, one hour) ahead of its clock, which limits the damage (`ServerLogConfigs.java`).
- **Never beyond the high watermark.** The code does not delete segments at or past the high watermark, so retention never removes uncommitted data (`UnifiedLog.deletableSegments`).
- **Either limit is enough.** "If both policies are enabled at the same time, a segment that is eligible for deletion due to either policy will be deleted" (`log.md`).
- **Millisecond settings win.** `log.retention.ms` takes priority over `log.retention.minutes`, which takes priority over `log.retention.hours` (`ServerLogConfigs` docs).

> [!warning] Strimzi's docs describe time retention by append time
> Strimzi's tuning guide says "The retention period is based on the time messages were appended to the segment". Kafka's own docs and code use the largest record timestamp, which is the producer's timestamp unless the topic uses `LogAppendTime`. Producers with wrong clocks can therefore make data stay longer or go sooner than you expect. See [Where documentation and code differ](#where-documentation-and-code-differ).

### How old can the oldest record be?

Retention never deletes the active segment while it is still open, and only checks every five minutes. So the oldest data on disk can be older than `retention.ms` by up to:

`extra age ≈ time to fill or time-roll one segment + log.retention.check.interval.ms + file.delete.delay.ms`

For a busy partition the first term is minutes. For a quiet partition the segment fills slowly and rolls only after `segment.ms` (7 days), so a topic with 1-day retention can keep 8 days of data on a quiet partition. Worked example 1 shows the arithmetic. If you promise anyone that data is gone after N days, lower `segment.ms` on that topic.

### Size-based retention

`retention.bytes` is the size a partition may reach "before we will discard old log segments" (`TopicConfig.RETENTION_BYTES_DOC`). The code deletes the oldest segments only while the remaining size stays at or above the limit (`UnifiedLog.deleteRetentionSizeBreachedSegments`). So right after a check the partition holds between `retention.bytes` and `retention.bytes` plus one segment, and it grows by whatever arrives until the next check. Size it as:

`max partition size ≈ retention.bytes + segment.bytes + (partition write rate × log.retention.check.interval.ms)`

Size retention ignores age, and time retention ignores size. Use time retention for the promise you make to consumers ("you can replay 3 days") and size retention as a guard against one topic filling a disk. **Rule of thumb**, because the docs give no recommendation; test it by checking `kafka.log:type=Log,name=RetentionSizeInPercent` per partition under peak load.

### Infinite retention and deleting records on demand

- `retention.ms=-1` with `retention.bytes=-1` keeps data forever. Since 4.2 an empty `cleanup.policy` also "means infinite retention" (`upgrade.md`, 4.2 notes; `TopicConfig.CLEANUP_POLICY_DOC`).
- Records can be removed up to an offset with the DeleteRecords API (`kafka-delete-records.sh`), which moves the log start offset forward. Segments wholly below it are deleted at the next check (`upgrade.md`; code: `UnifiedLog.deleteLogStartOffsetBreachedSegments`).
- When retention removes data a consumer group has not read yet, the group's next fetch gets an offset-out-of-range error and `auto.offset.reset` decides what happens ([[03 - Consumers and Groups]]). Retention does not wait for consumers.

## Compaction and tombstones

### What compaction guarantees

Compaction is a per-topic cleanup policy (`cleanup.policy=compact`) that "ensures that Kafka will always retain at least the last known value for each message key within the log of data for a single topic partition" (`design.md`, "Log Compaction"). It turns a topic into a changelog that a new reader can replay from the start to rebuild the latest state of every key: a cache, a search index, a database table, a stream processor's state ([[18 - Stream Processing]]) or a Connect worker's view of its configs and offsets.

The documented guarantees (`design.md`, "What guarantees does log compaction provide?"):

1. A consumer that stays within the head of the log sees every record, with sequential offsets. `min.compaction.lag.ms` sets how long a record stays uncompacted at least; `max.compaction.lag.ms` sets how long it may stay uncompacted at most.
2. Order is never changed. Compaction only removes records.
3. Offsets never change. A read from a removed offset starts at the next offset that still exists.
4. A consumer reading from the start sees at least the final value of every key, in write order, and sees delete markers if it reaches the head within `delete.retention.ms` (default 24 hours).

What compaction does **not** guarantee: that only one record per key exists at any moment. The head is never compacted, and the cleaner runs only when a log is dirty enough, so consumers must expect duplicates of a key.

```mermaid
flowchart TB
  subgraph before["Before cleaning (offset: key=value)"]
    direction LR
    b0["0: K1=a"] --> b1["1: K2=b"] --> b2["2: K1=c"] --> b3["3: K3=d"] --> b4["4: K2=null (tombstone)"] --> b5["5: K1=e (active segment)"]
  end
  subgraph after["After cleaning the closed segments"]
    direction LR
    a2["2: K1=c"] --> a3["3: K3=d"] --> a4["4: K2=null (kept until delete.retention.ms passes)"] --> a5["5: K1=e (active segment)"]
  end
  before --> after
```

Offset 2 survives because the active segment is never cleaned, even though offset 5 has a newer value for K1. Offsets 0, 1 and 2 stay valid positions: a read from offset 0 returns offset 2 first.

### How the log cleaner works

The log cleaner is a pool of `log.cleaner.threads` (default 1) background threads (`CleanerConfig.java`). Each thread (`design.md`, "Log Compaction Details"; `LogCleaner.java`):

1. Picks the log with the highest dirty ratio among those eligible.
2. Reads the dirty part and builds an in-memory map of key to latest offset. The map stores a hash of the key, not the key, using 24 bytes per entry (`design.md`).
3. Recopies the closed segments, dropping records whose key has a later offset in the map, and swaps the cleaned segments in. "The additional disk space required is just one additional log segment (not a full copy of the log)" (`design.md`).
4. Merges small adjacent segments so they do not shrink forever (`LogCleaner.java` class comment).

The map lives in `log.cleaner.dedupe.buffer.size` (default 134217728, 128 MiB, shared by all cleaner threads), filled up to `log.cleaner.io.buffer.load.factor` (default 0.9) (`CleanerConfig.java`). If the dirty part has more keys than fit, one pass cleans only part of it and the rest waits for the next pass. Worked example 4 shows the arithmetic. Cleaning I/O is unthrottled by default; `log.cleaner.io.max.bytes.per.second` caps "the sum of its read and write i/o" (`CleanerConfig.java`).

`log.cleaner.enable` is deprecated since 4.1 and will be removed in 5.0; do not set it to `false` (`upgrade.md`, 4.1 notes). Without the cleaner, compacted topics including `__consumer_offsets` "will not be compacted and continually grow in size" (`CleanerConfig.LOG_CLEANER_ENABLE_DOC`).

Two rules the code enforces that the docs do not mention:

- **Every record in a compacted topic needs a key.** The broker rejects a batch containing a record without a key with `INVALID_RECORD` and the message "Compacted topic cannot accept message without key" (`LogValidator.validateKey`). The documented metric `kafka.server:type=BrokerTopicMetrics,name=NoKeyCompactedTopicRecordsPerSec` counts these (`monitoring.md`).
- **The cleaner stops at the last stable offset (LSO).** Records of aborted transactions are removed regardless of key, transaction markers are kept until the transaction's data is gone and the tombstone delay has passed, and the last batch of each active idempotent producer is kept so its sequence numbers stay continuous (`LogCleaner.java` class comment).

> [!warning] `log.cleanup.policy` is cluster-wide
> The design doc says "To enable log cleaning on a particular topic, add the log-specific property `log.cleanup.policy=compact`", then explains it is a broker setting that "affects all of the topics in the cluster that do not have a configuration override". Set compaction per topic with `cleanup.policy=compact`. Setting the broker default to `compact` makes every topic without an override reject producers that send records without keys. See [Where documentation and code differ](#where-documentation-and-code-differ).

### When a log is compacted

A log becomes eligible for cleaning when either is true (`TopicConfig.MIN_CLEANABLE_DIRTY_RATIO_DOC`, `CleanerConfig.LOG_CLEANER_MIN_CLEAN_RATIO_DOC`):

- the dirty ratio is above `min.cleanable.dirty.ratio` (default 0.5) and the dirty records are at least `min.compaction.lag.ms` (default 0) old, or
- dirty records have waited `max.compaction.lag.ms` (default `Long.MAX_VALUE`, which means never) or longer.

The dirty ratio is the cleanable dirty bytes divided by the clean plus cleanable bytes (code: `LogToClean.java`). The docs warn that the maximum lag "is not a hard guarantee since it is still subjected to the availability of log cleaner threads and the actual compaction time" (`design.md`).

Because the active segment is never cleaned, a compacted topic with a low write rate keeps everything since its last roll uncompacted, up to `segment.ms` (7 days) or `segment.bytes` (1 GiB). For small compacted topics this is usually harmless. If a key must be gone within a deadline, set `max.compaction.lag.ms` and a `segment.ms` below that deadline. **Rule of thumb**, derived from the roll and eligibility rules above; test by writing a tombstone in a test topic and checking with `kafka-dump-log.sh` when the old values disappear.

### Tombstones and delete.retention.ms

A record "with a key and a null payload will be treated as a delete from the log" (`design.md`). The cleaner removes all earlier records with that key. The tombstone itself is kept for `delete.retention.ms` (default 86400000, 24 hours) so that consumers can see the delete, then removed. In the code, that time starts when the tombstone's segment is first cleaned, not when it was written (`LogCleaner.java` class comment).

The risk is a slow reader. "It is possible for a consumer to miss delete markers if it lags by more than `delete.retention.ms`" (`design.md`). A consumer that rebuilds state from a compacted topic and falls further behind than that can keep a key that was deleted. **Rule of thumb**: set `delete.retention.ms` longer than the longest outage you expect for any consumer that rebuilds state from the topic.

### compact,delete

`cleanup.policy=compact,delete` applies both: "old segments will be discarded per the retention time and size configuration, while retained segments will be compacted" (`TopicConfig.CLEANUP_POLICY_DOC`). Use it for keyed data where only recent keys matter. Do not use it for a topic that must hold the latest value of every key forever, because time retention deletes old keys whatever their value. Kafka Connect refuses it for its internal topics (next section).

### Compaction and Kafka Connect's internal topics

A distributed Kafka Connect cluster stores its state in three Kafka topics, covered in [[08 - Connect Architecture]]. The Connect docs say each one should "be replicated, and be configured for compaction": the config topic with a single partition, the offset topic with many partitions, the status topic with several (`docs/kafka-connect/user-guide.md`). Compaction is what makes these topics work as small, durable key-value stores:

| Topic (worker setting) | Key | Value | What compaction gives Connect |
|---|---|---|---|
| Config (`config.storage.topic`) | Connector, task or target-state identifier | The configuration | A starting worker reads the topic from the beginning and gets the latest config of every connector. Deleting a connector writes tombstones for its connector and target-state keys (code: `KafkaConfigBackingStore.removeConnectorConfig`), so the topic does not grow with every connector ever created. |
| Offset (`offset.storage.topic`) | Connector name plus source partition | The source offset | The latest offset per source partition survives forever, while old offsets are removed. Resetting a source connector's offsets writes a tombstone for each of its source partitions (code: `Worker.java`, offset reset; `ConnectorOffsetBackingStore.java`). Time retention here would make source connectors forget their position and re-read or skip data ([[10 - Connect Delivery Guarantees]]). |
| Status (`status.storage.topic`) | Connector or task identifier | Its current state | The latest state per connector and task. |

What this means for operators:

- **Use `cleanup.policy=compact`, nothing else.** When the topic already exists, the worker checks it and refuses to start if the policy is anything other than exactly `compact`, with an error that "Continuing would likely result in eventually losing" the data (code: `TopicAdmin.verifyTopicCleanupPolicyOnlyCompact`). Strimzi users create these topics through the Connect worker or `KafkaTopic` resources ([[11 - Running Connect]]).
- **Startup time depends on compaction.** Every worker reads the config and offset topics from the beginning when it starts. If the log cleaner is dead or the topics have a very low dirty ratio, they hold many stale versions and startup gets slower. Watch the cleaner metrics in the Debugging section.
- **Keys are always set.** Connect writes every record with a key, so the "no key" rejection does not apply, but tools writing to these topics by hand must set keys.
- **Tiered storage cannot be enabled on them**, because it does not support compacted topics (next section).

> [!warning] Connect needs exactly `cleanup.policy=compact`
> The Connect docs only say the internal topics should be "configured for compaction". A topic created as `compact,delete` is configured for compaction, but the worker refuses to start with it. See [Where documentation and code differ](#where-documentation-and-code-differ).

## Tiered storage

### How it works

"Kafka cluster is configured with two tiers of storage - local and remote. The local tier is the same as the current Kafka that uses the local disks on the Kafka brokers ... The new remote tier uses external storage systems, such as HDFS (the Hadoop Distributed File System) or S3, to store the completed log segments" (`docs/operations/tiered-storage.md`). The design goal: most reads are tail reads served from the page cache, so old data can live on cheaper storage and be fetched remotely when someone replays it.

```mermaid
flowchart LR
  P["Producers"] --> L["Leader broker<br/>local segments"]
  L -- "closed segments below the LSO<br/>(copy task on the leader)" --> RSM["RSM plugin"]
  RSM --> S3["Remote store<br/>e.g. Amazon S3"]
  L -- "segment metadata" --> MT["__remote_log_metadata topic (RLMM)"]
  C["Consumer reading old offsets"] --> L
  L -- "remote fetch" --> RSM
  L -. "local.retention.* deletes local copies<br/>only after upload" .-> X["Local disk freed"]
```

- Only the partition leader uploads, and only closed segments below the last stable offset (code: `RemoteLogManager.RLMCopyTask`, `candidateLogSegments`). Followers do not upload, so the remote store holds one copy of each segment; its durability is the remote store's.
- "A local log segment is eligible for deletion only after it gets uploaded to remote" (`tiered-storage.md`, quick start).
- Two retention pairs apply. `local.retention.ms` and `local.retention.bytes` limit the local copy; `retention.ms` and `retention.bytes` limit the total, local plus remote. The local values default to -2, which means "use the total value", and must not exceed it (`TopicConfig.LOCAL_LOG_RETENTION_MS_DOC`, `LOCAL_LOG_RETENTION_BYTES_DOC`).
- Consumers fetch remote data through the broker. Remote reads use `remote.log.reader.threads` (default 10) and wait at most `remote.fetch.max.wait.ms` (default 500) (`RemoteLogManagerConfig.java`). Expect higher latency for old data than for tail reads.
- Since 4.3, `follower.fetch.last.tiered.offset.enable` (default `false`) lets a new follower skip data already in remote storage instead of copying the whole local log from the leader (`upgrade.md`, 4.3.0 notes).

### Status in 4.3.2 and limits

Tiered storage arrived with KIP-405 (KIP: Kafka Improvement Proposal, the design document behind a feature). Strimzi's docs state: "Tiered storage is a production-ready feature in Kafka since version 3.9.0" (`ref-storage-tiered.adoc`). Kafka 4.3.2 itself "includes a fix for a critical tiered storage bug in which size-based retention could delete data that was still within retention from both local and remote tiers after a leader election" (KAFKA-20732, `upgrade.md`, 4.3.2 notes). If you run tiered storage, run 4.3.2 or later.

The documented limitations (`tiered-storage.md`, "Limitations"):

- No support for compacted topics. The code rejects `remote.storage.enable=true` unless `cleanup.policy` is `delete` or empty (`LogConfig.validateRemoteStorageRequiresDeleteCleanupPolicy`), and the copy task skips compacted and internal topics (`RemoteLogManager.onLeadershipChange`).
- You must disable tiered storage on every topic before you disable it on the brokers. A broker that finds a tiered topic with the feature off fails at startup with "You have to delete all topics with the property remote.storage.enable=true before disabling tiered storage cluster-wide" (`LogConfig.validateRemoteStorageOnlyIfSystemEnabled`).
- Admin actions for tiered storage need clients from version 3.0.
- No support for segments without a producer snapshot file, which can happen for topics created before 2.8.0.

Apache Kafka ships no production remote storage implementation: "Kafka server doesn't provide out-of-the-box implementation of RemoteStorageManager" (`tiered-storage.md`). You need a third-party plugin. One example is Aiven's `tiered-storage-for-apache-kafka`, Apache-2.0 licensed, latest release v1.2.1 (GitHub release and licence API, read 2026-12-10). Its README says "AWS S3, Google Cloud Storage, and Azure Blob Storage are supported" (README at v1.2.1, read 2026-12-10).

> [!question] Verify against current documentation
> How the plugin authenticates to S3 on EKS (IAM, AWS Identity and Access Management: IAM Roles for Service Accounts or EKS Pod Identity through the AWS default credential chain) is not stated in the parts of the plugin's README and configuration reference read for this file. Its configuration reference lists static keys and a credentials file. Check the plugin's documentation for your release before choosing.

### Turning it on and off

| Level | Setting | Default | Notes |
|---|---|---|---|
| Broker | `remote.log.storage.system.enable` | false | Turns the feature on for the broker. |
| Broker | `remote.log.storage.manager.class.name`, `remote.log.storage.manager.class.path` | none | The RSM plugin. Mandatory. |
| Broker | `remote.log.metadata.manager.listener.name` | none | Mandatory with the default topic-based RLMM: the listener its internal clients use. |
| Broker | `rlmm.config.remote.log.metadata.topic.replication.factor`, `...topic.min.isr`, `...topic.num.partitions` | 3, 2, 50 | Settings of the `__remote_log_metadata` topic, passed with the `rlmm.config.` prefix (`TopicBasedRemoteLogMetadataManagerConfig.java`). `min.isr` is new in 4.3. |
| Broker | `remote.log.manager.task.interval.ms` | 30000 | How often copy and expiration tasks run. |
| Broker | `remote.log.manager.copy.max.bytes.per.second`, `remote.log.manager.fetch.max.bytes.per.second` | unlimited | Upload and remote-read bandwidth caps, each a "global limit for all the partitions" on the broker (`RemoteLogManagerConfig` docs). |
| Topic | `remote.storage.enable` | false | Turns tiering on for the topic. |
| Topic | `local.retention.ms`, `local.retention.bytes` | -2 (use `retention.*`) | How much stays on broker disks. |
| Topic | `remote.log.copy.disable` | false | Stops uploads and makes remote data read-only. Then `local.retention.*` must equal `retention.*` or be -2; the code rejects anything else (`LogConfig.validateRetentionConfigsWhenRemoteCopyDisabled`). |
| Topic | `remote.log.delete.on.disable` | false | Must be `true` when setting `remote.storage.enable` from true to false; this deletes all remote data for the topic (`TopicConfig` docs). |

Defaults are from `RemoteLogManagerConfig.java`, `LogConfig.java` and the generated config docs (`docs/configuration/tiered-storage-configs.md`).

> [!danger] Turning tiering off deletes remote data
> The only way to set `remote.storage.enable=false` on a topic is together with `remote.log.delete.on.disable=true`, which deletes everything in the remote tier for that topic. To stop uploads but keep the data readable, use `remote.storage.enable=true,remote.log.copy.disable=true` instead (`tiered-storage.md`).

### Tiered storage with Strimzi 1.3.1

Strimzi supports tiered storage through `spec.kafka.tieredStorage` in the `Kafka` resource, with `type: custom` as the only type (CRD `040-Crd-kafka.yaml`). To use it (`ref-storage-tiered.adoc`):

1. Build a custom broker image that contains the RSM plugin, and set it in `spec.kafka.image` ([[06 - Kafka on Kubernetes with Strimzi]]).
2. Set `tieredStorage.remoteStorageManager.className`, `classPath` and `config`. Strimzi prefixes each `config` key with `rsm.config.`.
3. Put RLMM settings in `spec.kafka.config` with the `rlmm.config.` prefix.
4. Enable it per topic with `remote.storage.enable` in each `KafkaTopic`.

Strimzi generates the rest of the broker configuration (code: `KafkaBrokerConfigurationBuilder.withTieredStorage`). For a cluster named `my-cluster` and the plugin in worked example 6, the generated broker settings start like this, followed by TLS (Transport Layer Security) or authentication settings for the RLMM clients and one `rsm.config.<key>=<value>` line per entry of `remoteStorageManager.config`:

```properties
remote.log.storage.system.enable=true
remote.log.metadata.manager.impl.prefix=rlmm.config.
remote.log.metadata.manager.class.name=org.apache.kafka.server.log.remote.metadata.storage.TopicBasedRemoteLogMetadataManager
remote.log.metadata.manager.listener.name=REPLICATION-9091
rlmm.config.remote.log.metadata.common.client.bootstrap.servers=my-cluster-kafka-brokers:9091
remote.log.storage.manager.class.name=io.aiven.kafka.tieredstorage.RemoteStorageManager
remote.log.storage.manager.class.path=/opt/kafka/plugins/tiered-storage/core/*:/opt/kafka/plugins/tiered-storage/s3/*
remote.log.storage.manager.impl.prefix=rsm.config.
```

The RLMM uses Strimzi's internal replication listener on port 9091, so it needs no listener of its own. Worked example 6 shows the resources.

## Durability: replication, min.insync.replicas and unclean election

[[01 - How Kafka Works]] defines the ISR, the high watermark (HW), Eligible Leader Replicas (ELR) and the leader election order. This section is about the trade-offs.

### What can lose acknowledged data

A write is acknowledged when the producer gets a success response. "Lost" below means acknowledged and later gone.

| Configuration | What can lose acknowledged writes | Availability cost |
|---|---|---|
| `acks=0` | Anything: the producer never learns whether the write landed. | None. |
| `acks=1` | The leader fails after acknowledging but before any follower copied the batch. The new leader never had it, and the old leader truncates it when it returns ([[01 - How Kafka Works]], leader epochs). | Writes continue with only the leader alive. |
| `acks=all`, `min.insync.replicas=1` | The ISR can shrink to the leader alone, and writes are then acknowledged by one copy. Losing that broker's disk, or an unclean election, loses them. | Writes continue with only the leader alive. |
| `acks=all`, `min.insync.replicas=2`, RF 3 | Two copies hold every acknowledged write. Loss needs both to fail before a third catches up, or all ISR members to crash together and lose unflushed data, or an unclean election. | Writes stop (`NotEnoughReplicas`) when two of three replicas are out. |
| `acks=all`, `min.insync.replicas=2`, RF 2 | As above. | Writes stop whenever either broker is down, including during every rolling restart. |
| Any of the above with `unclean.leader.election.enable=true` | Additionally, everything the elected out-of-sync replica lacked. | The partition comes back faster after losing all in-sync replicas. |

The design doc states the core trade-off: a higher minimum ISR "guarantees better consistency since the message is guaranteed to be written to more replicas which reduces the probability that it will be lost. However, it reduces availability since the partition will be unavailable for writes if the number of in-sync replicas drops below the minimum threshold" (`design.md`, "Availability and Durability Guarantees"). RF 3 with `min.insync.replicas=2` is the documented typical setup because it survives one broker down for both reads and writes (`TopicConfig.MIN_IN_SYNC_REPLICAS_DOC`). Remember from [[01 - How Kafka Works]] that a `min.insync.replicas` above the RF is silently capped by the code.

On Strimzi, set `min.insync.replicas` in `spec.kafka.config`. Strimzi's docs warn: "If you remove the `min.insync.replicas` property from `spec.kafka.config`, the Cluster Operator forces Kafka to fall back to the default value of `1`" (`con-config-kafka-kraft.adoc`). Strimzi passes this setting to controller nodes too (code: `KafkaConfigurationDiff`, controller-relevant properties), which matters for ELR below.

### ELR and unclean shutdowns

ELR (on by default for clusters created on 4.1 or later) lets the controller elect a replica that left the ISR but provably holds all committed data (`docs/operations/eligible-leader-replicas.md`). It improves availability without the data loss of an unclean election. Two durability details:

- **ELR makes `min.insync.replicas` a cluster-level setting.** When ELR is on, broker-level values are removed and cannot be set, the cluster-level value is created from the active controller's static configuration if missing, and changing the cluster-level or a topic's value clears the ELR state (`eligible-leader-replicas.md`). Topic-level overrides still work.
- **A replica that shut down uncleanly is dropped from the ELR.** It may have lost unflushed data, so it can no longer prove it holds every committed record. The controller removes it from both ISR and ELR when it re-registers after an unclean shutdown (code: `ReplicationControlManager.handleBrokerShutdown`, `PartitionChangeBuilder.maybePopulateTargetElr`). The ELR page does not mention this. It is the point where the no-fsync design and leader election meet: a node crash takes a replica out of the candidate list until it has re-synced.

Whether your cluster has ELR on is a feature flag, `eligible.leader.replicas.version`; check it with `kafka-features.sh describe` ([[07 - Operations and Upgrades]]).

### Unclean leader election

If no ISR or ELR member is available, the partition stays offline, waiting for one to return. Unclean leader election instead lets an out-of-sync replica lead. "Its log becomes the source of truth even though it is not guaranteed to have every committed message" (`design.md`, "Unclean leader election"). The other replicas then truncate to match it, so the lost records are gone everywhere.

- `unclean.leader.election.enable` defaults to `false` and can be set per topic (`LogConfig.java`).
- In KRaft, enabling it dynamically takes effect when the controller's periodic unclean election check runs, "default is 5 minutes". To trigger it at once, run `kafka-leader-election.sh --election-type unclean` (`TopicConfig.UNCLEAN_LEADER_ELECTION_ENABLE_DOC`).
- The tool only acts on partitions without a leader (`LeaderElectionCommand.java` option help).

**Rule of thumb**: keep it off everywhere. Use it only as a deliberate, recorded incident decision for a named partition whose lost tail you can accept or rebuild, after confirming that no in-sync replica's disk can be recovered. Count the damage afterwards by comparing the new log end offset with what downstream systems last saw.

## Disks, JBOD and disk failure

### Several log directories per broker

`log.dirs` lists one or more directories, each usually its own volume. The docs' trade-off between several directories and RAID: "If you configure multiple data directories partitions will be assigned round-robin to data directories. Each partition will be entirely in one of the data directories. If data is not well balanced among partitions this can lead to load imbalance between disks" (`hardware-and-os.md`). RAID balances at a lower level but costs write throughput and space, and the docs found that rebuilding a RAID array "effectively disables the server" (same section). Since Kafka replicates, redundancy inside the broker is not needed.

New partitions avoid cordoned directories. Since 4.3, `cordoned.log.dirs` marks directories that receive no new partitions, which is the first step of decommissioning a directory: cordon it, move its partitions away with `kafka-reassign-partitions.sh`, stop the broker, remove the directory from `log.dirs` (`docs/operations/basic-kafka-operations.md`, "Decommissioning log directories"). Moves between directories on one broker can be throttled with `--replica-alter-log-dirs-throttle` (same page, "Limiting bandwidth usage during data migration").

> [!info] Placement counts partitions, not bytes
> The docs say partitions are assigned round-robin. The code places a new partition in the directory with the fewest partitions (`LogManager.nextLogDirs`). Either way, a few large partitions can fill one disk while others stay empty. See [Where documentation and code differ](#where-documentation-and-code-differ).

### When a disk fails or fills

When a read or write in a log directory throws an I/O error, the broker marks the whole directory offline. It stops serving every replica in it, keeps serving replicas in other directories, and tells the controller, which moves leadership and shrinks ISRs (code: `ReplicaManager.handleLogDirFailure`). Two settings and facts shape what happens:

- `log.dir.failure.timeout.ms` (default 30000): "If the broker is unable to successfully communicate to the controller that some log directory has failed for longer than this time, the broker will fail and shut down" (`ServerLogConfigs.java`).
- If the failed directory holds the KRaft metadata log, the broker halts at once (code: `ReplicaManager.handleLogDirFailure`, "Shutdown broker because the metadata log dir ... has failed"). The docs do not say this.

A disk that runs out of space produces I/O errors too, so on Kafka a full disk behaves like a failed disk. With a single volume per broker, the metadata log is on that volume, so a full disk stops the broker. A crash-looping broker with a full disk then needs more space before it can start, because recovery and the metadata log both need room. That is why retention settings, disk alerts and volume expansion matter more than any flush tuning.

The documented metrics are `kafka.log:type=LogManager,name=OfflineLogDirectoryCount` (healthy value 0) and `kafka.log:type=LogManager,name=LogDirectoryOffline` per directory (`monitoring.md`).

**Rule of thumb**: alert well before a volume fills (for example at 70 to 80 percent), and expand the volume or cut retention then. Kafka has no documented way to bring a failed directory back while the broker runs, so plan on fixing the volume and restarting the broker.

### JBOD on Strimzi

Strimzi's storage types are `ephemeral`, `persistent-claim` and `jbod`, set per `KafkaNodePool` (CRD `045-Crd-kafkanodepool.yaml`). Strimzi's docs recommend JBOD even with one volume: "Even if you start with only one volume, using JBOD allows for future scaling by adding more volumes as needed, and that is why it is always recommended" (`assembly-storage.adoc`). The storage type cannot be changed after deployment, but volumes can be added to or removed from JBOD storage.

| Fact | Source |
|---|---|
| PVCs (PersistentVolumeClaims, Kubernetes requests for a volume) for JBOD are named `data-<volume_id>-<cluster>-<pool>-<pod_id>`. | `con-config-storage-kraft.adoc` |
| Volume IDs cannot change. Reusing a removed ID requires deleting the old PVC first. | same |
| Volumes can grow by raising `size` if the storage class allows expansion; Strimzi restarts the pods afterwards. Shrinking is not supported; remove a JBOD volume instead after moving its partitions. | same |
| The KRaft metadata log sits on the lowest-ID volume unless one volume has `kraftMetadata: shared`. Changing it, or adding a lower ID, rolls the nodes and recreates the metadata log. | `con-config-storage-kraft-metadata.adoc` |
| Use Cruise Control to move partitions between volumes; `KafkaRebalance` with `rebalanceDisk: true` balances disks within each broker. | `con-config-storage-kraft.adoc`; CRD `049-Crd-kafkarebalance.yaml` |
| Strimzi manages `log.dirs`: options starting with `log.dir` are forbidden in `spec.kafka.config`, which also blocks `log.dir.failure.timeout.ms`. | code: `KafkaClusterSpec.FORBIDDEN_PREFIXES`, `AbstractConfiguration` |
| Block storage such as Amazon EBS (Elastic Block Store) is strongly recommended; NFS (Network File System, shared storage over the network) "is not guaranteed to work". XFS and ext4 are supported. | `con-considerations-for-data-storage.adoc` |

Storage classes, EBS volume types and zone placement are covered in [[05 - Hardware and Sizing on AWS]] and [[06 - Kafka on Kubernetes with Strimzi]].

## Worked examples

### 1. How old is the oldest data on disk?

> [!info] Illustrative. Built from the roll rules (`LogSegment.shouldRoll`), the retention rules in `log.md` and `UnifiedLog`, and the defaults in `LogConfig.java`. Placeholder traffic numbers.

Topic `clicks`, `retention.ms` = 3 days, default `segment.bytes` (1 GiB = 1,073,741,824 bytes) and `segment.ms` (7 days), retention check every 5 minutes, delete delay 1 minute.

Busy partition, 2 MB/s (2,000,000 bytes per second):

- Time to fill a segment: 1,073,741,824 / 2,000,000 ≈ 537 s ≈ 9 minutes.
- Oldest data on disk: about 3 days + 9 minutes + 5 minutes + 1 minute ≈ 3 days 15 minutes.

Quiet partition, 1 KB/s (1,000 bytes per second):

- Time to fill a segment: 1,073,741,824 / 1,000 ≈ 1,073,742 s ≈ 12.4 days. That is longer than `segment.ms`, so the segment rolls after 7 days instead (at the first append after 7 days of record timestamps).
- A segment becomes deletable when its newest record is 3 days old. Its oldest record is then up to 7 + 3 = 10 days old.
- Disk held by this partition: up to 10 days × 86,400 s × 1,000 B/s ≈ 864 MB instead of the 259 MB that 3 days would suggest.

Lesson: on quiet partitions `segment.ms` dominates retention. For a topic where "deleted after 3 days" is a promise, set `segment.ms` to a fraction of `retention.ms`, for example 1 day, so the overshoot is at most a day.

### 2. Disk per broker with size retention

> [!info] Illustrative. Built from `TopicConfig.RETENTION_BYTES_DOC` (per partition) and the deletion rule in `UnifiedLog.deleteRetentionSizeBreachedSegments`. Placeholder numbers.

Topic `events`: 12 partitions, RF 3, `retention.bytes` = 50 GiB, `segment.bytes` = 1 GiB, peak write rate per partition 5 MB/s, 6 brokers.

- Replicas per broker: 12 × 3 / 6 = 6.
- Growth between retention checks: 5 MB/s × 300 s = 1,500 MB ≈ 1.4 GiB.
- Maximum per replica: 50 + 1 + 1.4 ≈ 52.4 GiB.
- Per broker for this topic: 6 × 52.4 ≈ 314 GiB.
- Topic total across the cluster: 12 × 3 × 52.4 ≈ 1,886 GiB, not 50 GiB. A common mistake is reading `retention.bytes` as a topic limit.

Add every topic, the internal topics, and headroom for reassignments (a moving replica exists twice for a while) and for an unexpected retention failure. Instance and volume choices are in [[05 - Hardware and Sizing on AWS]].

### 3. Segments, map areas and file descriptors

> [!info] Illustrative. Built from the two-map-areas-per-segment and file descriptor guidance in `hardware-and-os.md`. Placeholder numbers.

A broker hosts 3,000 partition replicas holding 1,500 GiB in total.

- With 1 GiB segments: about 1,500 closed segments plus at least one active segment per replica, so roughly 1,500 + 3,000 = 4,500 segments. Map areas: 2 × 4,500 = 9,000. Comfortable under the `vm.max_map_count` of "around 65535" that the docs give as a common Linux default.
- If someone sets `segment.bytes` to 10 MiB on a 1,000 GiB compacted topic on this broker: 1,000 × 1,024 / 10 = 102,400 segments, so 204,800 map areas. The docs warn this "likely cause broker crash with OutOfMemoryError (Map failed)" with the default limit.

The docs' file descriptor floor, (partitions) × (partition size / segment size), gives the same order of magnitude. Lesson: small segments are a hidden cost. Use `segment.ms` rather than tiny `segment.bytes` when you want earlier rolls.

### 4. How many keys one cleaning pass handles

> [!info] Illustrative. Built from the 24 bytes per entry in `design.md` and the defaults in `CleanerConfig.java`. The 2 GiB per thread cap is from `LogCleaner.java`.

With defaults (128 MiB dedupe buffer, load factor 0.9, 1 thread):

- Usable bytes: 134,217,728 × 0.9 = 120,795,955.
- Keys per pass: 120,795,955 / 24 ≈ 5,033,164, about 5 million distinct keys in the dirty part of one log.

A Connect offsets topic with tens of thousands of source partitions fits easily. A change-data-capture topic (CDC: a stream of every row change from a database, [[12 - Change Data Capture with Debezium]]) with 50 million distinct keys in its dirty part needs about 10 passes, so the dirty part shrinks slowly and `max-dirty-percent` stays high.

The design doc's example: "with 8GB of cleaner buffer one cleaner iteration can clean around 366GB of log head (assuming 1kB messages)". Check: 8 GiB / 24 B ≈ 358 million keys; × 1,024 bytes ≈ 366 GB. The code, however, gives each thread at most 2 GiB, so 8 GiB only takes effect with at least 4 threads (`log.cleaner.threads=4`).

### 5. A compacted topic on Strimzi

> [!info] Illustrative. Built from the `KafkaTopic` CRD (`043-Crd-kafkatopic.yaml`) and the compaction settings above. The values are starting points for a keyed reference-data topic, not tuning.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: customer-profiles
  labels:
    strimzi.io/cluster: my-cluster
spec:
  partitions: 12
  replicas: 3
  config:
    cleanup.policy: compact
    min.insync.replicas: 2
    delete.retention.ms: 259200000
    segment.ms: 86400000
    max.compaction.lag.ms: 604800000
```

- `delete.retention.ms` of 3 days (3 × 86,400,000) covers a consumer outage over a long weekend.
- `segment.ms` of 1 day means the active segment rolls daily if records arrive, so it can be compacted.
- `max.compaction.lag.ms` of 7 days makes a dirty record eligible within a week even if the dirty ratio stays low.

### 6. Tiered storage on Strimzi with an S3 plugin

> [!info] Illustrative. Built from Strimzi's `ref-storage-tiered.adoc` and `040-Crd-kafka.yaml`, and from the Aiven plugin's README and `docs/configs.rst` at v1.2.1 (read 2026-12-10). The image, bucket and region are placeholders. Credentials are deliberately left out; see the question callout above.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: my-cluster
spec:
  kafka:
    image: registry.example.com/kafka/strimzi-kafka-tiered:example
    tieredStorage:
      type: custom
      remoteStorageManager:
        className: io.aiven.kafka.tieredstorage.RemoteStorageManager
        classPath: "/opt/kafka/plugins/tiered-storage/core/*:/opt/kafka/plugins/tiered-storage/s3/*"
        config:
          storage.backend.class: io.aiven.kafka.tieredstorage.storage.s3.S3Storage
          s3.bucket.name: kafka-tiered-example
          s3.region: us-east-1
          chunk.size: "4194304"
    config:
      min.insync.replicas: 2
      rlmm.config.remote.log.metadata.topic.replication.factor: 3
    # listeners, version, metadataVersion and the rest as in file 06
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: clickstream-archive
  labels:
    strimzi.io/cluster: my-cluster
spec:
  partitions: 24
  replicas: 3
  config:
    remote.storage.enable: true
    retention.ms: 2592000000
    local.retention.ms: 86400000
```

The arithmetic for local disk, with placeholder traffic of 20 MB/s into the topic, 6 brokers, RF 3:

- Without tiering, 30 days: 20 × 2,592,000 s = 51,840,000 MB ≈ 51.8 TB per copy; × 3 = 155.5 TB; / 6 ≈ 25.9 TB per broker.
- With `local.retention.ms` = 1 day: 20 × 86,400 = 1,728,000 MB ≈ 1.73 TB per copy; × 3 ≈ 5.18 TB; / 6 ≈ 0.86 TB per broker, plus one remote copy of about 51.8 TB.
- Add headroom for uploads that fall behind: local segments stay until uploaded. At 20 MB/s, one hour of failed uploads adds 72,000 MB × 3 / 6 = 36 GB per broker.

Storage prices are left out on purpose. To compare costs, use: `local cost = local TB × RF × price per TB-month of your volume type` against `tiered cost = (local TB with short retention × RF × volume price) + (total TB × object storage price) + request and retrieval charges`, with prices from the AWS pages for your region on the day you decide ([[05 - Hardware and Sizing on AWS]]).

### 7. A JBOD node pool on Strimzi

> [!info] Illustrative. Built from Strimzi's `con-config-storage-kraft.adoc`, `con-config-storage-kraft-metadata.adoc` and the `KafkaNodePool` CRD. The storage class name is a placeholder defined elsewhere ([[06 - Kafka on Kubernetes with Strimzi]]).

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: brokers
  labels:
    strimzi.io/cluster: my-cluster
spec:
  replicas: 6
  roles:
    - broker
  storage:
    type: jbod
    volumes:
      - id: 0
        type: persistent-claim
        size: 2000Gi
        class: kafka-example-storage
        deleteClaim: false
        kraftMetadata: shared
```

One volume today, `jbod` so that a second volume (`id: 1`) can be added later without changing the storage type. `kraftMetadata: shared` pins the metadata log to volume 0, so adding a volume never moves it. `deleteClaim: false` keeps the data if the pool is deleted by mistake.

## Recommended starting points

| Setting | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| `cleanup.policy` | `delete` | `delete`; `compact` only for keyed changelog topics | **Documented** (`TopicConfig`, `design.md`) | Keyed state topics, Connect internal topics (always `compact`) | `compact` rejects keyless records; `compact,delete` breaks Connect internal topics |
| `retention.ms` | 7 days | The replay window you promise consumers, per topic | **Documented** default; value is a **Rule of thumb** | When consumers need longer replay or disks are tight | Too short: slow consumers lose data; too long: disk |
| `retention.bytes` | -1 | Unset, or a per-partition guard on high-volume topics | **Rule of thumb**: protects disks against traffic spikes; test with `RetentionSizeInPercent` | When one topic could fill a disk | Size retention can delete data younger than `retention.ms` |
| `segment.bytes` | 1 GiB | Keep | **Documented** default | Rarely; prefer `segment.ms` | Small segments multiply files, map areas and descriptors |
| `segment.ms` | 7 days | Keep for busy topics; 1 day or less on quiet or compacted topics with deadlines | **Rule of thumb** from worked example 1 | When retention or compaction must act sooner | More segments |
| `log.retention.check.interval.ms` | 300000 | Keep | **Documented** default | Very small size limits | Frequent checks cost CPU and I/O |
| `flush.messages` / `flush.ms` | off | Keep off | **Documented**: `hardware-and-os.md` | RF 1 topics that must survive node crashes | Higher latency, lower throughput |
| `min.insync.replicas` | 1 | 2 with RF 3, set in `spec.kafka.config` | **Documented**: `TopicConfig`, Strimzi warning | 1 only where availability beats durability | Too high blocks writes during maintenance |
| `unclean.leader.election.enable` | false | false | **Documented**: `design.md` | Never by default; per incident, per partition | Silent loss of committed records |
| `min.cleanable.dirty.ratio` | 0.5 | Keep | **Documented** default | Lower to compact more often on small topics | More cleaner I/O |
| `delete.retention.ms` | 1 day | ≥ longest outage of any state-rebuilding consumer | **Rule of thumb** from `design.md` guarantee 4 | Consumers that may be down longer | Too short: deleted keys reappear for lagging consumers |
| `max.compaction.lag.ms` | never | Set only where deletion deadlines exist | **Documented** behaviour; value is a **Rule of thumb** | Privacy or contractual deletion deadlines | More frequent cleaning |
| `log.cleaner.threads` | 1 | Keep, then watch `max-clean-time-secs` and `max-dirty-percent` | **Rule of thumb**; test by comparing those metrics before and after | Many large compacted partitions | More disk I/O and memory share |
| `log.cleaner.dedupe.buffer.size` | 128 MiB | Keep unless one pass cannot cover a log (worked example 4) | **Documented** default | Compacted topics with many millions of keys | Heap use; at most 2 GiB per thread is used |
| `message.timestamp.after.max.ms` | 1 hour | Keep | **Documented** default | Never raise without reason | Future-dated records pin segments on disk |
| `num.recovery.threads.per.data.dir` | 2 | Keep | **Documented** default | Slow restarts after crashes | Recovery I/O at startup |
| Strimzi storage type | none | `jbod`, one volume, `kraftMetadata: shared` | **Documented**: Strimzi recommends JBOD | Add volumes when one is not enough | Type cannot be changed later |
| Disk alerts | none | Alert at 70 to 80 percent per volume | **Rule of thumb**: a full disk takes the directory offline; test by checking alert firing in a test cluster | — | Without them, the first symptom is a stopped broker |
| Tiered storage | off | Off unless retention needs far exceed affordable local disk | **Documented** limits in `tiered-storage.md` | Long retention on high-volume delete-policy topics | Third-party plugin, no compacted topics, custom images |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Disk keeps filling although `retention.ms` is short | Quiet partitions whose active segment rolls only after `segment.ms`; or records with future timestamps (log line `contains future timestamp(s)`); or `retention.ms=-1` / empty `cleanup.policy` | Lower `segment.ms`; find the producer with a wrong clock; check topic configs with `kafka-configs.sh --describe` |
| Topic uses far more disk than `retention.bytes` | `retention.bytes` is per partition, and each replica holds a copy | Recalculate: partitions × RF × (`retention.bytes` + segment) |
| Broker stops with a full disk and crash-loops | Full volume makes the log directory fail; the metadata log is on it | Expand the PVC, or free space by lowering retention on other brokers' replicas after the broker is back; then restart |
| `OfflineLogDirectoryCount` > 0 | Volume I/O errors or full disk | Replace or expand the volume, restart the broker; replicas re-sync from leaders |
| Broker takes many minutes to start after a crash | Log recovery of all unflushed segments | Watch `remainingSegmentsToRecover`; consider `num.recovery.threads.per.data.dir`; raise Strimzi `terminationGracePeriodSeconds` so planned restarts stay clean |
| Producer gets `INVALID_RECORD`, "Compacted topic cannot accept message without key" | Keyless records sent to a compacted topic, often because the broker default `log.cleanup.policy` is `compact` | Set keys, or use `cleanup.policy=compact` only on the topics that need it |
| Compacted topic still holds many old values per key | Dirty ratio below 0.5, values still in the active segment, `min.compaction.lag.ms` too high, or the cleaner thread died | Check `max-dirty-percent`, `DeadThreadCount` and `uncleanable-partitions-count`; lower `segment.ms`; restart the broker if the cleaner died, after reading `log-cleaner` log lines |
| A deleted key reappears in a consumer's rebuilt state | The consumer lagged more than `delete.retention.ms` and missed the tombstone | Raise `delete.retention.ms`; rebuild that consumer's state from scratch |
| Consumers hit offset-out-of-range and reset | Retention deleted data before the group read it | Longer retention, faster consumers, lag alerts ([[03 - Consumers and Groups]]) |
| Connect worker fails at startup with "is required to have 'cleanup.policy=compact'" | Internal topic created with `delete` or `compact,delete` | Recreate it as `compact` only or point the worker at a correct topic, keeping its contents ([[15 - Connect Troubleshooting]]) |
| Setting `remote.storage.enable=true` fails: "Remote log storage only supports topics with cleanup.policy=delete" | Topic is compacted | Tiered storage cannot be used on it |
| Setting `remote.storage.enable=false` fails: "It is invalid to disable remote storage without deleting remote data" | Disabling requires `remote.log.delete.on.disable=true` | Decide: delete remote data, or use `remote.log.copy.disable=true` |
| Brokers fail to start after turning tiered storage off cluster-wide | Topics with `remote.storage.enable=true` still exist | Turn tiering on again, delete or disable those topics, then turn it off |
| Local disk fills on a tiered topic | Uploads failing or slow, so local segments cannot be deleted | Check `RemoteCopyErrorsPerSec`, `RemoteCopyLagBytes`, plugin logs and S3 permissions |
| Records missing after an outage, `UncleanLeaderElectionsPerSec` > 0 | Unclean leader election | Find affected partitions and offsets; replay from the source; keep unclean election off |
| One JBOD disk full, others empty | Placement counts partitions, not bytes | Rebalance disks with Cruise Control (`rebalanceDisk: true`) or `kafka-reassign-partitions.sh` with `log_dirs` |

## Debugging

### Evidence to collect first

All commands are examples to read, not to run against a live cluster from this page. On Strimzi they run inside a broker pod; the bootstrap address is a placeholder.

1. Disk use per log directory and partition: `bin/kafka-log-dirs.sh --bootstrap-server kafka.example.com:9092 --describe --topic-list orders` (options from `LogDirsCommand.java`).
2. The topic's effective settings: `bin/kafka-configs.sh --bootstrap-server kafka.example.com:9092 --entity-type topics --entity-name orders --describe --all`.
3. Earliest and latest offsets, and for tiered topics the earliest local and latest tiered offsets: `bin/kafka-get-offsets.sh --bootstrap-server kafka.example.com:9092 --topic orders --time earliest` (also `latest`, `earliest-local`, `latest-tiered`; `GetOffsetShell.java`).
4. What is inside a segment (timestamps, keys, batch boundaries): `bin/kafka-dump-log.sh --files /var/lib/kafka/data-0/kafka-log3/orders-0/00000000000000368769.log --print-data-log` (`DumpLogSegments.java`).
5. Broker log lines about retention, recovery and the cleaner. On Strimzi all broker logs go to the pod's standard output (Strimzi `default-logging/KafkaCluster.properties`).

Log lines worth searching for, as verbatim fragments from the 4.3.2 code:

| Log line | Meaning | Source |
|---|---|---|
| `Deleting segment ... due to log retention time` | Normal time-based deletion | `UnifiedLog.java` |
| `contains future timestamp(s), making it ineligible to be deleted` | A segment is pinned by future-dated records | `UnifiedLog.java` |
| `Recovering unflushed segment` | Log recovery after an unclean shutdown | `LogLoader.java` |
| `Stopping serving replicas in dir` | A log directory failed | `ReplicaManager.scala` |
| `Shutdown broker because the metadata log dir` | The directory with the metadata log failed; the broker halts | `ReplicaManager.scala` |
| `Cannot use more than 2G of cleaner buffer space per cleaner thread` | The dedupe buffer per thread is capped | `LogCleaner.java` |
| `Marking its partition (...) as uncleanable` | The cleaner hit an error on a partition and skips it from now on | `LogCleaner.java` |

### Metrics

| Concept | Metric | Healthy | Documented in |
|---|---|---|---|
| Offline log directories | `kafka.log:type=LogManager,name=OfflineLogDirectoryCount` | 0 | `monitoring.md` |
| Per-directory status | `kafka.log:type=LogManager,name=LogDirectoryOffline` | 0 | `monitoring.md` |
| Partition size | `kafka.log:type=Log,name=Size,topic=...,partition=...` | within plan | `monitoring.md` |
| Size against `retention.bytes` | `kafka.log:type=Log,name=RetentionSizeInPercent,...` | under 100 | `monitoring.md` |
| Segment count | `kafka.log:type=Log,name=NumLogSegments,...` | stable | `monitoring.md` |
| Log start / end offset | `kafka.log:type=Log,name=LogStartOffset` / `LogEndOffset` | start advances with retention | `monitoring.md` |
| Recovery progress | `kafka.log:type=LogManager,name=remainingLogsToRecover`, `remainingSegmentsToRecover` | 0 after start | `monitoring.md` |
| Flush rate and time | `kafka.log:type=LogFlushStats,name=LogFlushRateAndTimeMs` | low rate with default settings | `monitoring.md` |
| Keyless records rejected | `kafka.server:type=BrokerTopicMetrics,name=NoKeyCompactedTopicRecordsPerSec` | 0 | `monitoring.md` |
| Cleaner health | `kafka.log:type=LogCleaner,name=DeadThreadCount` | 0 | code: `LogCleaner.java` |
| Cleaner effort | `kafka.log:type=LogCleaner,name=max-clean-time-secs`, `max-buffer-utilization-percent`, `cleaner-recopy-percent`, `max-compaction-delay-secs` | stable | design doc names `max-clean-time-secs` and `max-compaction-delay-secs`; all in `LogCleaner.java` |
| Cleaner backlog | `kafka.log:type=LogCleanerManager,name=max-dirty-percent`, `time-since-last-run-ms`, and per directory `uncleanable-partitions-count`, `uncleanable-bytes` (tag `logDirectory`) | uncleanable 0 | design doc names `uncleanable-partitions-count`; all in `LogCleanerManager.java` |
| Unclean elections | `kafka.controller:type=ControllerStats,name=UncleanLeaderElectionsPerSec` | 0 | `monitoring.md` ([[01 - How Kafka Works]]) |
| Tiered uploads | `kafka.server:type=BrokerTopicMetrics,name=RemoteCopyLagBytes`, `RemoteCopyLagSegments`, `RemoteCopyErrorsPerSec` | lag small, errors 0 | `monitoring.md`, "Tiered Storage Monitoring" |
| Tiered reads | `RemoteFetchBytesPerSec`, `RemoteFetchErrorsPerSec`, `kafka.log.remote:type=RemoteLogManager,name=RemoteLogReaderFetchRateAndTimeMs` | errors 0 | `monitoring.md` |
| Tiered deletes | `RemoteDeleteLagBytes`, `RemoteDeleteErrorsPerSec` | errors 0 | `monitoring.md` |
| Local pressure on tiered topics | `kafka.log.remote:type=RemoteLogManager,name=LocalRetentionSizeInPercent,...` | under 100 | `monitoring.md` |

Volume fill level is a Kubernetes and node metric (kubelet volume statistics), not a Kafka one. How Strimzi exports these to Prometheus is in [[19 - Security, Monitoring and the Wider Family]].

> [!tip] Changing the cleaner's log level
> Kafka 4.1 renamed the cleaner logger to `org.apache.kafka.storage.internals.log.LogCleaner` (`upgrade.md`, 4.1 notes). Strimzi 1.3.1's default broker logging still lists the old `kafka.log.LogCleaner` logger. Cleaner lines still appear through the `org.apache.kafka` logger, but to change the cleaner's level alone, use the new name.

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| What an offset is | "Each message is uniquely identified by a 64-bit integer offset giving the byte position of the start of this message" (`docs/implementation/log.md`, first paragraph). `message-format.md` and the design doc describe logical offsets. | Offsets are a per-partition record counter (`storage/.../log/LogValidator.java`, `validateMessagesAndAssignOffsets`). | Offsets count records. This file follows `message-format.md`. Same finding as [[01 - How Kafka Works]]. |
| Checksum checked at recovery | Recovery checks "the CRC32 of the message payload" per message (`log.md`, "Guarantees"). `message-format.md` describes one CRC-32C per batch. | One CRC-32C per record batch (`clients/.../record/internal/DefaultRecordBatch.java`). | Corruption is detected and truncated per batch. |
| Oversized reads | A read of a large message "can be retried multiple times, each time doubling the buffer size" (`log.md`, "Reads"). | The broker returns at least the first whole batch even above the fetch limit (`ReplicationConfigs.REPLICA_FETCH_MAX_BYTES_DOC`; consumer `fetch.max.bytes` docs in `ConsumerConfig.java`). | No retry loop; a large batch never stalls a reader. |
| What recovery scans | "Iterates over all messages in the newest log segment" (`log.md`, "Guarantees"). `hardware-and-os.md` says "any log segment not known to be fsync'd". | After an unclean shutdown, every segment from the recovery point on; nothing after a clean shutdown (`storage/.../log/LogLoader.java`, `recoverLog`). | This file follows `hardware-and-os.md`. Recovery time grows with unflushed data, not just one segment. |
| Placement across log directories | "Partitions will be assigned round-robin to data directories" (`docs/operations/hardware-and-os.md`, "Disks and Filesystem"). | The directory with the fewest partitions, skipping cordoned ones (`core/src/main/scala/kafka/log/LogManager.scala`, `nextLogDirs`). | Placement balances partition counts, not bytes. Watch per-disk usage on JBOD. |
| Dedupe buffer size | "With 8GB of cleaner buffer one cleaner iteration can clean around 366GB of log head" (`design.md`, "Log Compaction Details"). | At most 2 GiB per cleaner thread is used; the excess is ignored with a warning (`storage/.../log/LogCleaner.java`, `CleanerThread`). | Buffers above 2 GiB need more threads to take effect. |
| Enabling compaction per topic | "To enable log cleaning on a particular topic, add the log-specific property `log.cleanup.policy=compact`" (`design.md`, "Configuring The Log Cleaner"); the next paragraph says it is a broker-wide setting. Topic docs use `cleanup.policy`. | `log.cleanup.policy` is the broker default for all topics; compacted topics reject keyless records (`storage/.../log/LogValidator.java`, `validateKey`). | Use `cleanup.policy` on the topic. A broker-wide `compact` breaks keyless producers on every topic without an override. |
| Meaning of `min.cleanable.dirty.ratio` | Topic docs: "By default we will avoid cleaning a log where more than 50% of the log has been compacted" (`TopicConfig.MIN_CLEANABLE_DIRTY_RATIO_DOC`). Broker docs: "the minimum ratio of dirty log to total log for a log to eligible for cleaning" (`CleanerConfig.LOG_CLEANER_MIN_CLEAN_RATIO_DOC`). | Cleans when cleanable dirty bytes / (clean + cleanable bytes) is above the ratio (`storage/.../log/LogToClean.java`, `LogCleanerManager.java`). | The broker wording is right: a log is cleaned once more than half of it is dirty. |
| Connect internal topic policy | The internal topics should "be configured for compaction" (`docs/kafka-connect/user-guide.md`). | An existing internal topic must have exactly `cleanup.policy=compact` or the worker throws a `ConfigException` at startup (`connect/runtime/.../util/TopicAdmin.java`, `verifyTopicCleanupPolicyOnlyCompact`). | `compact,delete` stops workers from starting. |
| Basis of time retention | Strimzi: "The retention period is based on the time messages were appended to the segment" (Strimzi `con-broker-config-properties.adoc`). Kafka: the largest record timestamp in the segment (`log.md`, "Deletes"). | Largest record timestamp; future timestamps block deletion (`storage/.../log/UnifiedLog.java`, `deleteRetentionMsBreachedSegments`). | With `CreateTime`, producer clocks decide. This file follows Kafka's page. |
| Cleaner logger name | The logger moved to `org.apache.kafka.storage.internals.log.LogCleaner` (`upgrade.md`, 4.1 notes). | Strimzi's default broker logging configures `kafka.log.LogCleaner` (Strimzi `cluster-operator/src/main/resources/default-logging/KafkaCluster.properties`). | A level set on the old name has no effect on the cleaner. |

## Checklist

- [ ] Every topic has a deliberate `retention.ms`; nothing relies on the 7-day default by accident.
- [ ] Topics with deletion promises or low traffic have a `segment.ms` well below their retention.
- [ ] Disk planning uses partitions × RF × (retention size + one segment + growth per check interval), plus headroom.
- [ ] Volume usage alerts fire well before 100 percent, and `OfflineLogDirectoryCount` is alerted on.
- [ ] Flush settings are at their defaults; durability comes from RF 3, `min.insync.replicas=2`, `acks=all` and replicas in different zones.
- [ ] `min.insync.replicas` is set explicitly in Strimzi's `spec.kafka.config`.
- [ ] `unclean.leader.election.enable` is false cluster-wide and on every topic.
- [ ] The broker default `log.cleanup.policy` is `delete`; compaction is set per topic with `cleanup.policy=compact`.
- [ ] Every producer to a compacted topic sets keys; `NoKeyCompactedTopicRecordsPerSec` is 0.
- [ ] Connect's config, offset and status topics have exactly `cleanup.policy=compact`.
- [ ] `delete.retention.ms` on compacted topics exceeds the longest expected consumer outage.
- [ ] Log cleaner metrics (`DeadThreadCount`, `uncleanable-partitions-count`, `max-dirty-percent`) are on a dashboard.
- [ ] Strimzi node pools use `jbod` storage with `kraftMetadata` set on one volume, and `deleteClaim: false`.
- [ ] If tiered storage is used: Kafka is 4.3.2 or later, the plugin's version and licence are recorded, no compacted topic has it, and `RemoteCopyLagBytes` and `RemoteCopyErrorsPerSec` are alerted on.

## Sources

Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2; Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at 1.3.1. `storage/.../log/` stands for `storage/src/main/java/org/apache/kafka/storage/internals/log/`.

Kafka documentation:

- `docs/implementation/log.md`: log layout, writes, reads, deletes, recovery.
- `docs/design/design.md`: "Persistence", "Replication", "Unclean leader election", "Availability and Durability Guarantees", "Log Compaction" and its subsections.
- `docs/operations/hardware-and-os.md`: file descriptors, memory maps, disks and filesystems, flush management, Linux flush behaviour.
- `docs/operations/tiered-storage.md`: overview, configuration, quick start, limitations.
- `docs/operations/eligible-leader-replicas.md`: ELR and `min.insync.replicas`.
- `docs/operations/basic-kafka-operations.md`: decommissioning log directories, replication throttles.
- `docs/operations/monitoring.md`: log, log manager, broker topic and tiered storage metrics.
- `docs/configuration/tiered-storage-configs.md`: RLMM prefixes.
- `docs/getting-started/upgrade.md`: 4.0 to 4.3.2 notable changes (minimum segment size, recovery threads, cleaner deprecation and logger rename, empty `cleanup.policy`, cordoned directories, `remote.log.metadata.topic.min.isr`, KAFKA-20732).
- `docs/kafka-connect/user-guide.md`: internal topics.

Kafka code, for defaults (the generated config docs come from these classes) and behaviour:

- `clients/src/main/java/org/apache/kafka/common/config/TopicConfig.java`
- `server-common/src/main/java/org/apache/kafka/server/config/ServerLogConfigs.java`
- `storage/.../log/LogConfig.java`, `CleanerConfig.java`, `LogCleaner.java`, `LogCleanerManager.java`, `LogToClean.java`, `UnifiedLog.java`, `LogSegment.java`, `LogLoader.java`, `LogValidator.java`, `LogFileUtils.java`, `OffsetIndex.java`, `TimeIndex.java`
- `storage/src/main/java/org/apache/kafka/server/log/remote/storage/RemoteLogManagerConfig.java`, `RemoteLogManager.java`
- `storage/src/main/java/org/apache/kafka/server/log/remote/metadata/storage/TopicBasedRemoteLogMetadataManagerConfig.java`
- `core/src/main/scala/kafka/log/LogManager.scala`, `core/src/main/scala/kafka/server/ReplicaManager.scala`
- `metadata/src/main/java/org/apache/kafka/controller/PartitionChangeBuilder.java`, `ReplicationControlManager.java`
- `connect/runtime/src/main/java/org/apache/kafka/connect/util/TopicAdmin.java`, `connect/storage/KafkaTopicBasedBackingStore.java`, `KafkaConfigBackingStore.java`, `ConnectorOffsetBackingStore.java`
- `tools/src/main/java/org/apache/kafka/tools/LogDirsCommand.java`, `LeaderElectionCommand.java`, `GetOffsetShell.java`, `DumpLogSegments.java`

Strimzi:

- `documentation/assemblies/configuring/assembly-storage.adoc`, `documentation/modules/configuring/con-considerations-for-data-storage.adoc`, `con-config-storage-kraft.adoc`, `con-config-storage-kraft-metadata.adoc`, `ref-storage-tiered.adoc`, `con-config-kafka-kraft.adoc`
- `documentation/modules/managing/con-broker-config-properties.adoc`
- `packaging/install/cluster-operator/040-Crd-kafka.yaml`, `043-Crd-kafkatopic.yaml`, `045-Crd-kafkanodepool.yaml`, `049-Crd-kafkarebalance.yaml`
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaBrokerConfigurationBuilder.java` (`withTieredStorage`), `KafkaConfiguration.java`, `AbstractConfiguration.java`; `api/src/main/java/io/strimzi/api/kafka/model/kafka/KafkaClusterSpec.java`; `operator/resource/KafkaConfigurationDiff.java`
- `cluster-operator/src/main/resources/default-logging/KafkaCluster.properties`

Other pages, read 2026-12-10:

- Aiven `tiered-storage-for-apache-kafka`: release v1.2.1 and licence (Apache-2.0) from the GitHub API; `README.md` and `docs/configs.rst` at tag v1.2.1; source directory listing of `storage/s3` at v1.2.1 for the `S3Storage` class name.

## Self-check questions

1. A topic has `retention.ms` of 1 day and receives about one record a minute per partition. Why can a partition still hold a week of data, and which setting fixes it?
2. A broker's Kafka container is OOM-killed and restarted on the same node. Can it lose records that were written to its page cache but not flushed? What happens if instead the whole node loses power?
3. A topic has 20 partitions, RF 3 and `retention.bytes` of 10 GiB. Roughly how much disk can it use across the cluster with 1 GiB segments?
4. Why does a producer get "Compacted topic cannot accept message without key" after someone sets `log.cleanup.policy=compact` on the brokers?
5. A consumer rebuilds a cache from a compacted topic and was down for three days. Some keys that were deleted are back in its cache. What happened and what setting prevents it?
6. Why must Kafka Connect's offset topic be compacted, and what happens if it is created with `cleanup.policy=compact,delete`?
7. Name two documented limitations of tiered storage in Kafka 4.3.2 and one thing Strimzi needs from you before you can use it.
8. With ELR enabled, a follower's node crashes and comes back. Why can it no longer be elected from the ELR until it is back in the ISR?

> [!success]- Answers
> 1. Retention deletes only closed segments, and a slow partition's segment rolls by `segment.ms` (7 days) long before it reaches 1 GiB. The oldest record in a segment can be up to 7 days plus 1 day old before the segment goes. Lower `segment.ms` on that topic, for example to a few hours.
> 2. A process kill does not lose page cache data, because the page cache belongs to the kernel; the broker still runs log recovery because the shutdown was unclean. A power loss can lose unflushed data on that broker, which it then re-fetches from the leader. Committed data is safe as long as another in-sync replica survives.
> 3. `retention.bytes` is per partition. Each replica holds up to about 10 + 1 GiB plus what arrives between checks, so about 20 × 3 × 11 = 660 GiB, plus growth between retention checks.
> 4. `log.cleanup.policy` is the broker default for every topic without an override, so those topics become compacted, and the broker rejects any record without a key in a compacted topic.
> 5. Tombstones are removed after `delete.retention.ms` (default 1 day). The consumer lagged longer, so the tombstones were gone before it read them, and it kept the old values. Set `delete.retention.ms` longer than the longest consumer outage, and rebuild the cache.
> 6. Compaction keeps the latest offset for every source partition forever while removing old ones; time retention would delete offsets and make source connectors re-read or skip data. With `compact,delete` on an existing topic, the worker refuses to start with a `ConfigException`.
> 7. Any two of: no compacted topics; tiering must be disabled on every topic before disabling it on brokers; admin actions need clients from 3.0; no segments without producer snapshots (topics from before 2.8.0). Strimzi needs a custom broker image containing a remote storage plugin, because Kafka ships none.
> 8. The node crash was an unclean shutdown, so its unflushed data may be gone and it can no longer prove it holds every committed record. The controller removes it from the ISR and ELR; it must re-sync from the leader and rejoin the ISR first.

**Next:** [[05 - Hardware and Sizing on AWS]]
