#kafka #clients

# Consumers and Groups

> [!abstract] What you will learn
> - How a consumer reads: the poll loop, its position, and how fetching, processing and heartbeats fit together.
> - What a committed offset is, where Kafka stores it, and how commit timing decides between at-most-once and at-least-once delivery.
> - What a consumer group and a rebalance are, explained generally enough that the Connect files can build on it.
> - The two consumer group protocols in Kafka 4.3.2: the classic protocol (the client default) and the new consumer protocol from KIP-848, how they differ in settings and in rebalance behaviour, and how to switch.
> - Assignors, static membership, isolation levels, lag, and every timeout in the poll loop, with defaults.
> - Share groups (Kafka's queues), as far as the 4.3 documentation describes them.
> - Which metrics, logs and commands to check first when a consumer group misbehaves, and where the 4.3 docs and code disagree.

## Summary

A consumer is a client that reads records from Kafka by asking partition leaders for "records from offset X onwards". Kafka does not push records and does not delete them when read. The consumer keeps its own position, one number per partition: the offset of the next record it wants ([[01 - How Kafka Works]]).

To share the work of reading a topic, consumers with the same `group.id` form a consumer group. Kafka splits the topic's partitions between the group's members so that each partition is read by exactly one member. One broker, the group coordinator, manages each group and stores the group's committed offsets in the internal topic `__consumer_offsets`. A committed offset is the consumer's saved position: where a replacement consumer will start if this one dies. When and how you commit decides whether a crash loses records (at-most-once) or replays some (at-least-once).

When members join, leave or die, or when the subscribed partitions change, the group rebalances: partitions move between members. Rebalances are normal, but frequent or slow ones stop processing and cause duplicates. Kafka 4.3.2 has two protocols for this. The classic protocol runs the rebalance through the clients and makes every member take part in each rebalance; with the default assignors, every member also stops all its partitions. The new consumer protocol (KIP-848, a Kafka Improvement Proposal; generally available since 4.0) moves the assignment to the broker and rebalances incrementally, with no group-wide pause. The broker supports both. The Java consumer still defaults to `group.protocol=classic` in 4.3.2; you opt in with `group.protocol=consumer`. Kafka plans to make the new protocol the default in 5.0.

Share groups are a third group type, production-ready since 4.2. In a share group, several consumers can read the same partition, and records are acknowledged one by one, like a traditional message queue. They give up per-partition ordering to get that.

Kafka Connect builds on all of this. A sink connector's tasks are ordinary consumers in a group named `connect-<connector name>`, and Connect workers use the same group machinery to share connectors and tasks ([[08 - Connect Architecture]]).

## Terms this file adds

These build on the glossary in [[01 - How Kafka Works]], whose terms (consumer group, group coordinator, offset, high watermark, last stable offset and so on) keep their meanings here.

| Term | Meaning in this series |
|---|---|
| Member | One consumer instance taking part in a group. The coordinator gives it a member ID. |
| Position | The offset of the next record a consumer will return for a partition. Lives in the consumer's memory and moves on every `poll()`. |
| Committed offset | The position a consumer has saved in `__consumer_offsets` (or elsewhere). Where a restarted or replacement consumer resumes. Always the offset of the next record to read, not the last one processed. |
| Subscribe / assign | `subscribe()` lets the group decide which partitions a consumer gets. `assign()` names the partitions directly and skips group membership. |
| Assignment | The set of partitions a member owns right now. |
| Assignor | The algorithm that decides the assignment: client-side in the classic protocol, broker-side in the new one. |
| Rebalance | The process of changing the assignment when membership or subscriptions change. |
| Generation / epoch | A counter that rises with each rebalance. The classic protocol calls it the generation; the new protocol has a group epoch and a per-member epoch. Commits from a stale generation or epoch are rejected. |
| Eager rebalance | Every member gives up all its partitions at the start of a rebalance, then gets a new assignment. |
| Incremental cooperative rebalance | Members keep the partitions they will keep, and give up only those that must move. |
| Classic protocol / consumer protocol | The two consumer group protocols. Selected per consumer with `group.protocol`. |
| Static member | A member with a fixed `group.instance.id` that keeps its assignment across restarts. |
| Session timeout | How long the coordinator waits without a heartbeat before it removes a member. |
| Rebalance timeout | How long a member has to finish its part of a rebalance. The Java consumer uses `max.poll.interval.ms` for it. |
| Lag | How far a consumer is behind the end of a partition, in records. |
| Share group / share consumer | A group in which several consumers may read the same partition and acknowledge records individually. |
| Acquisition lock | In a share group, a time-limited lock that reserves a record for one consumer. |

## How a consumer reads: the poll loop

A consumer application is a loop around `poll()`:

```mermaid
sequenceDiagram
  participant App as "Application thread"
  participant C as "KafkaConsumer"
  participant GC as "Group coordinator"
  participant L as "Partition leaders"
  App->>C: "subscribe(orders)"
  loop every iteration
    App->>C: "poll(timeout)"
    C->>GC: "join, heartbeat, get assignment (as needed)"
    C->>L: "Fetch from current position"
    L-->>C: "record batches"
    C-->>App: "up to max.poll.records records"
    App->>App: "process records"
    App->>C: "commitSync() / commitAsync() (or auto-commit)"
    C->>GC: "OffsetCommit"
  end
```

What happens, in the words of the `KafkaConsumer` documentation (`clients/src/main/java/org/apache/kafka/clients/consumer/KafkaConsumer.java`, class Javadoc):

1. **Joining.** After `subscribe()`, the consumer "will automatically join the group when `poll(Duration)` is invoked". Before that it finds its group coordinator by sending a FindCoordinator request to any broker (`docs/implementation/distribution.md`).
2. **Fetching.** The consumer sends Fetch requests to the leader of each partition it owns, starting at its position. Fetching is described in [[01 - How Kafka Works]]. Records arrive in batches and are buffered in the consumer.
3. **Returning records.** `poll()` returns at most `max.poll.records` records (default 500). This "does not impact the underlying fetching behavior"; the consumer caches fetched records and hands them out across several polls (`ConsumerConfig.java`, `MAX_POLL_RECORDS_DOC`).
4. **Liveness.** The consumer sends heartbeats to the coordinator in the background. If the coordinator sees no heartbeat for the session timeout, the member is considered dead and its partitions are reassigned. Separately, if the application does not call `poll()` within `max.poll.interval.ms` (default 300000 ms, 5 minutes), "the client will proactively leave the group so that another consumer can take over its partitions" (Javadoc, "Detecting Consumer Failures"). This catches a stuck processing loop that still heartbeats.
5. **Committing.** The consumer saves its position as a committed offset, automatically or when the application asks.

Two consequences matter in practice:

- **Processing time per poll is bounded.** All the records returned by one `poll()` must be processed before the next `poll()`, within `max.poll.interval.ms`. If processing is slow or uneven, lower `max.poll.records`, raise `max.poll.interval.ms`, or hand records to worker threads and `pause()` the partitions meanwhile. The Javadoc describes all three.
- **The consumer is not thread-safe.** Only `wakeup()` may be called from another thread (Javadoc, "Multi-threaded Processing"). The usual pattern is one consumer per thread.

### subscribe() or assign()

| | `subscribe(topics)` | `assign(partitions)` |
|---|---|---|
| Who chooses partitions | The group, through rebalances | The application |
| Failure handling | Partitions of a dead member move to others | None: "consumer failures will not cause assigned partitions to be rebalanced" |
| Group membership | Yes | No. The `group.id` is used only for storing offsets. |
| Typical user | Most applications, Connect sink tasks | Tools, or apps that keep per-partition local state and are restarted by an orchestrator |

You cannot mix the two in one consumer (Javadoc, "Manual Partition Assignment"). With `assign()`, give each consumer its own `group.id`, or two consumers can overwrite each other's committed offsets.

## Offsets and commits

### Position versus committed offset

The Javadoc separates two numbers per partition:

- The **position**: "the offset of the next record that will be given out. It will be one larger than the highest offset the consumer has seen in that partition."
- The **committed position**: "the last offset that has been stored securely. Should the process fail and restart, this is the offset that the consumer will recover to."

The committed offset is the offset of the next record to read: "The committed offset should always be the offset of the next message that your application will read" (Javadoc, "Manual Offset Control"). If you processed offset 41, commit 42.

Offsets are not always consecutive. Compaction removes records, and transactions leave control records that consumers never see (they use offsets), so a consumer at position 5 can jump to 7 (Javadoc, "Offsets and Consumer Position"). Never treat "offset difference" as "number of records you will receive".

### Where committed offsets live

Committed offsets for a group are stored by its group coordinator in `__consumer_offsets`, a compacted internal topic (`docs/implementation/distribution.md`). How it works:

- **Which broker is the coordinator.** The group ID is hashed onto one of the 50 partitions of `__consumer_offsets` (`offsets.topic.num.partitions`, default 50). The leader of that partition is the group's coordinator (`GroupCoordinatorService.java` line 427: `Utils.abs(groupId.hashCode()) % numPartitions`). If that broker fails, leadership moves and so does the coordinator. Consumers rediscover it with FindCoordinator.
- **Durability.** "The broker sends a successful offset commit response to the consumer only after all the replicas of the offsets topic receive the offsets" (`distribution.md`), or the commit fails after `offsets.commit.timeout.ms` (default 5000). The topic uses a replication factor (RF, the number of copies of each partition) of 3 by default (`offsets.topic.replication.factor`).
- **Loading.** A broker that just became coordinator first loads its `__consumer_offsets` partitions into memory. Meanwhile offset fetches fail with `CoordinatorLoadInProgressException` and the consumer retries (`distribution.md`). This is a short, normal pause after a broker restart.
- **Expiry.** Offsets are not kept forever. With the default `offsets.retention.minutes` of 10080 (7 days), a group's offsets are deleted 7 days after the group becomes empty, or 7 days after the last commit for a partition of a topic the group no longer subscribes to. For `assign()` users, 7 days after the last commit. Deleting a group or a topic deletes its offsets at once (`GroupCoordinatorConfig.java`, `OFFSETS_RETENTION_MINUTES_DOC`).

A consumer that comes back after its offsets expired behaves like a brand-new group, which brings us to `auto.offset.reset`.

### Where a consumer starts: auto.offset.reset

`auto.offset.reset` decides what happens "when there is no initial offset in Kafka or if the current offset does not exist any more on the server (e.g. because that data has been deleted)" (`ConsumerConfig.java`, `AUTO_OFFSET_RESET_DOC`):

| Value | Behaviour |
|---|---|
| `latest` (default) | Start at the end of the partition. Records already in the topic are skipped. |
| `earliest` | Start at the oldest record still retained. |
| `by_duration:<duration>` in ISO 8601 form (the international standard date and duration notation) | Start at the records written that long ago, for example `by_duration:P1D`. |
| `none` | Throw an exception to the application. |

The doc adds a trap: with `latest`, "altering partition numbers ... may cause message delivery loss since producers could start to send messages to newly added partitions ... before consumers reset their offsets". Kafka Connect sets `earliest` for sink connector consumers (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/Worker.java`, `baseConsumerConfigs`). Strimzi's tuning guide recommends `earliest` to avoid missing records when offsets expire (`documentation/modules/managing/con-consumer-config-properties.adoc`).

### Committing: automatic or manual

| Method | How | Delivery if the consumer crashes | Notes |
|---|---|---|---|
| Auto-commit | `enable.auto.commit=true` (default), every `auto.commit.interval.ms` (default 5000) | At-least-once, if every record from a `poll()` is processed before the next `poll()` or `close()` | Commits happen inside `poll()`, before a rebalance and on close (`ConsumerCoordinator.java` lines 575, 766, 1021). Hand records to another thread and the commit can run ahead of processing: records are lost. |
| `commitSync()` | Blocks until the coordinator confirms | At-least-once if called after processing | Simple. Costs one round trip per commit. |
| `commitAsync()` | Returns at once; optional callback | At-least-once if called after processing; a failed async commit is not retried for you | Common pattern: `commitAsync()` in the loop, `commitSync()` before close and in `onPartitionsRevoked` (Strimzi tuning guide). |
| Commit before processing | Commit, then process | At-most-once: a crash after the commit loses the records | Only for data you can afford to lose. |
| Offsets stored with the output | `enable.auto.commit=false`, store the offset in the same database transaction as the result, `seek()` on start | Exactly-once into that store | The Javadoc's "Storing Offsets Outside Kafka"; this is how exactly-once sinks work ([[10 - Connect Delivery Guarantees]]). |

The Javadoc's warning about auto-commit is worth quoting in full: "Using automatic offset commits can also give you 'at-least-once' delivery, but the requirement is that you must consume all data returned from each call to `poll(Duration)` before any subsequent calls, or before closing the consumer. If you fail to do either of these, it is possible for the committed offset to get ahead of the consumed position, which results in missing records."

If `group.id` is not set, the consumer turns auto-commit off, and setting `enable.auto.commit=true` without a group ID is an error (`ConsumerConfig.maybeOverrideEnableAutoCommit`).

## Delivery guarantees and isolation levels

The design doc frames delivery from the consumer side as a choice of order (`docs/design/design.md`, "Message Delivery Semantics"):

- Read, save position, then process: **at-most-once**. A crash after saving loses the unprocessed records.
- Read, process, then save position: **at-least-once**. A crash after processing replays the records since the last commit. "In many cases messages have a primary key and so the updates are idempotent."
- **Exactly-once** inside Kafka (read from Kafka, write to Kafka): a transactional producer writes the output records and the consumer's offsets in one transaction, and downstream consumers use `isolation.level=read_committed`. The consumer side needs `isolation.level=read_committed` and `enable.auto.commit=false` (design doc, "Using Transactions"). The producer side is in [[02 - Producers]].
- **Exactly-once into another system** needs that system's cooperation, for example storing offsets with the output. "Otherwise, Kafka guarantees at-least-once delivery by default."

`isolation.level` controls what a consumer sees of transactional data (`ConsumerConfig.java`, `ISOLATION_LEVEL_DOC`):

| Value | Reads up to | Sees aborted transactional records | Notes |
|---|---|---|---|
| `read_uncommitted` (default) | High watermark | Yes | Non-transactional data is the same in both modes. |
| `read_committed` | Last stable offset (LSO) | No | An open transaction holds back everything after it in that partition, so a stuck producer transaction stalls these consumers. Lag metrics are measured against the LSO. |

Transaction markers occupy offsets and are never returned, so both modes see offset gaps on transactional topics (Javadoc, "Reading Transactional Messages").

## Consumer groups and the group coordinator

A consumer group is "a single logical subscriber that happens to be made up of multiple processes" (Javadoc). Each partition goes to exactly one member, so:

- A topic with N partitions keeps at most N members of one group busy. Extra members sit idle as standbys.
- Different groups read independently. Ten groups reading one topic each get every record, and each group has its own committed offsets.
- Queue-like behaviour comes from one group; publish-subscribe from one group per subscriber.

Every group is one of four types in 4.3.2, and the coordinator shows the type and protocol in `kafka-groups.sh --list` (`docs/operations/basic-kafka-operations.md`, "Managing groups"):

| Group type | Created by | Protocol name shown | File |
|---|---|---|---|
| Classic | Consumers with `group.protocol=classic`, Connect workers, older clients | the embedded protocol, for example `consumer` or `connect` | this file, [[08 - Connect Architecture]] |
| Consumer | Consumers with `group.protocol=consumer` | `consumer` | this file |
| Share | Share consumers | `share` | this file |
| Streams | Kafka Streams with `group.protocol=streams` | `streams` | [[18 - Stream Processing]] |

Group states, as the broker reports them. Classic groups use the states in the `NumGroups...` metrics, consumer groups those in the `consumer-group-count` metric (`docs/operations/monitoring.md`, "Group Coordinator Monitoring"; `ConsumerGroup.ConsumerGroupState` in `group-coordinator/src/main/java/org/apache/kafka/coordinator/group/modern/consumer/ConsumerGroup.java`):

| State | Classic group | Consumer group | Meaning |
|---|---|---|---|
| `Empty` | yes | yes | No members. Offsets may still exist, and their retention clock starts. |
| `PreparingRebalance` | yes | | Waiting for members to rejoin. |
| `CompletingRebalance` | yes | | Waiting for the leader's assignment. |
| `Assigning` | | yes | The coordinator is computing a new target assignment. |
| `Reconciling` | | yes | Members are moving towards the target assignment. |
| `Stable` | yes | yes | Every member has its assignment. |
| `Dead` | yes | yes | The group is being removed. |

Share groups report `Empty`, `Stable` and `Dead` (`GroupState.java` table).

## Rebalancing

This section explains rebalancing in general first, because the same ideas apply to consumer groups, Kafka Streams and Kafka Connect workers. [[08 - Connect Architecture]] builds on it for Connect's own protocol.

### What a rebalance is, and what triggers it

A rebalance changes who owns which partitions. The `ConsumerRebalanceListener` Javadoc lists the triggers: "any time the members of the group change or the subscription of the members changes. This can occur when processes die, new process instances are added or old instances come back to life after failure", and when "the number of partitions is administratively adjusted". A new topic matching a subscribed regular expression also triggers one (`KafkaConsumer` Javadoc).

In operational terms, a rebalance starts when:

| Trigger | How the coordinator finds out |
|---|---|
| A consumer starts | It joins the group. |
| A consumer shuts down cleanly | It sends a leave request (dynamic members; static members by default do not, see [Static membership](#static-membership)). |
| A consumer crashes or its pod is killed | No heartbeats for the session timeout. |
| A consumer's processing stalls | It misses `max.poll.interval.ms`, logs "consumer poll timeout has expired" and leaves the group itself. |
| Partitions are added to a subscribed topic, or a new topic matches a subscribed pattern | Metadata refresh on the client (classic) or the coordinator (new protocol). |
| A member changes its subscription | It sends the new subscription. |

Every rebalance increases a counter: the generation in the classic protocol, the group epoch in the new one. Offset commits carry it, and a commit from a member that missed a rebalance is rejected. On the client this surfaces as `CommitFailedException`, whose message reads "Commit cannot be completed since the group has already rebalanced and assigned the partitions to another member" (`clients/src/main/java/org/apache/kafka/clients/consumer/CommitFailedException.java`). The fencing is a safety feature: it stops two members from both committing for one partition.

### The hand-over rule

Whatever the protocol, ownership moves in two steps. The old owner revokes a partition, which is its chance to commit offsets and flush state. Then the new owner receives it. The listener Javadoc promises: "if a partition is reassigned from one consumer to another, then the old consumer will always invoke `onPartitionsRevoked` for that partition prior to the new consumer invoking `onPartitionsAssigned` for the same partition."

There is one exception. If a member is removed because its session timed out, its partitions "may be reassigned before we have a chance to revoke them gracefully". Its `onPartitionsLost` callback runs instead, and it can no longer commit for those partitions. Records it processed but did not commit are processed again by the new owner. This is a major source of duplicates in an at-least-once system; the other is a member that does not commit in `onPartitionsRevoked`.

### Eager versus incremental cooperative

The two styles differ in what members give up:

- **Eager.** "The EAGER rebalance protocol requires a consumer to always revoke all its owned partitions before participating in a rebalance event" (`ConsumerPartitionAssignor.java`, `RebalanceProtocol` Javadoc). Every member stops processing every partition until the new assignment arrives, even for partitions that end up with the same owner.
- **Incremental cooperative.** "COOPERATIVE rebalance protocol allows a consumer to retain its currently owned partitions before participating in a rebalance event." Only partitions that must move are revoked. In the classic protocol this takes two rounds: the first round tells owners which partitions to give up, and "the revoked partitions can be reassigned to other consumers in the next rebalance event" (same Javadoc).

```mermaid
flowchart TB
  subgraph eager["Eager: a third consumer joins"]
    E1["C1: p0 p1 p2, C2: p3 p4 p5"] --> E2["All six partitions revoked, nobody processes"]
    E2 --> E3["C1: p0 p1, C2: p2 p3, C3: p4 p5"]
  end
  subgraph coop["Incremental cooperative: a third consumer joins"]
    K1["C1: p0 p1 p2, C2: p3 p4 p5"] --> K2["C1 revokes p2, C2 revokes p5; p0 p1 p3 p4 keep flowing"]
    K2 --> K3["C3 receives p2 p5"]
  end
```

Connect workers have used incremental cooperative rebalancing by default since Connect 2.3 (`docs/kafka-connect/administration.md`). Kafka Streams uses it too.

### The three timers

Three settings bound every rebalance. Their names depend on the protocol; the [comparison table](#classic-versus-new-side-by-side) maps them.

| Timer | What it bounds | Classic setting (client) | New protocol setting (broker) |
|---|---|---|---|
| Heartbeat interval | How often a member proves it is alive | `heartbeat.interval.ms` (3000) | `group.consumer.heartbeat.interval.ms` (5000) |
| Session timeout | How long without heartbeats before the coordinator removes a member | `session.timeout.ms` (45000) | `group.consumer.session.timeout.ms` (45000) |
| Rebalance timeout | How long a member has to finish its part of a rebalance (rejoin, or revoke partitions) | `max.poll.interval.ms` (300000), sent by the client | the same `max.poll.interval.ms`, sent by the client |

The rebalance timeout is `max.poll.interval.ms` in both protocols. The classic consumer passes it as the JoinGroup rebalance timeout (`ClassicKafkaConsumer.java` line 324), and the new consumer sends it in its heartbeat (`ConsumerHeartbeatRequestManager.java`). That is why a long poll interval slows down rebalances: "increasing this value may delay a group rebalance since the consumer will only join the rebalance inside the call to poll" (Javadoc).

Connect workers have the same three timers as worker settings with their own defaults: `session.timeout.ms` 10000, `heartbeat.interval.ms` 3000 and an explicit `rebalance.timeout.ms` 60000 (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/distributed/DistributedConfig.java`). [[08 - Connect Architecture]] explains how they apply to workers.

### The classic protocol

In the classic protocol the clients do the assignment. The flow, from the `AbstractCoordinator` class documentation (`clients/src/main/java/org/apache/kafka/clients/consumer/internals/AbstractCoordinator.java`):

1. "Group Registration: Group members register with the coordinator providing their own metadata (such as the set of topics they are interested in)." This is the JoinGroup request.
2. "Group/Leader Selection: The coordinator select the members of the group and chooses one member as the leader."
3. "State Assignment: The leader collects the metadata from all the members of the group and assigns state." The leader consumer runs the assignor locally and sends the result back in its SyncGroup request.
4. "Group Stabilization: Each member receives the state assigned by the leader and begins processing." Every member gets its assignment in the SyncGroup response.

```mermaid
sequenceDiagram
  participant C1 as "Consumer 1 (becomes leader)"
  participant C2 as "Consumer 2"
  participant GC as "Group coordinator"
  Note over GC: "A member joins or leaves: generation N ends"
  GC-->>C1: "Heartbeat response: REBALANCE_IN_PROGRESS"
  GC-->>C2: "Heartbeat response: REBALANCE_IN_PROGRESS"
  C1->>GC: "JoinGroup (subscription)"
  C2->>GC: "JoinGroup (subscription)"
  Note over GC: "Waits for every known member, up to the rebalance timeout"
  GC-->>C1: "JoinGroup response: you are leader, all subscriptions, generation N+1"
  GC-->>C2: "JoinGroup response: generation N+1"
  C1->>C1: "run assignor"
  C1->>GC: "SyncGroup (assignment for everyone)"
  C2->>GC: "SyncGroup (empty)"
  GC-->>C1: "SyncGroup response: your partitions"
  GC-->>C2: "SyncGroup response: your partitions"
```

What this means in practice:

- **There is a barrier.** The coordinator waits until every known member has rejoined, up to the rebalance timeout. One slow member, for example one stuck in a long processing loop, holds up the whole group.
- **Eager is the default.** The default `partition.assignment.strategy` is `[RangeAssignor, CooperativeStickyAssignor]`. The client picks the rebalance style that every listed assignor supports (`ConsumerCoordinator.java` lines 249-273), and `RangeAssignor` supports only eager. So a classic consumer with default settings does eager rebalances. The config docs describe the way out: the list "allows upgrading to the CooperativeStickyAssignor with just a single rolling bounce that removes the RangeAssignor from the list" (`ConsumerConfig.java`, `PARTITION_ASSIGNMENT_STRATEGY_DOC`).
- **The first rebalance of a new group waits.** The broker delays the first rebalance of an empty classic group by `group.initial.rebalance.delay.ms` (default 3000) so that consumers starting together join one rebalance instead of several (`GroupCoordinatorConfig.java`).
- **Session timeouts are bounded by the broker.** The client's `session.timeout.ms` must lie between the broker's `group.min.session.timeout.ms` (6000) and `group.max.session.timeout.ms` (1800000).

Connect workers also use the classic group protocol, with their own embedded protocol (`connect`) and their own assignment logic ([[08 - Connect Architecture]]).

### The new consumer protocol (KIP-848)

The new protocol moves the work to the broker. The operations page summarises it: it "improves the scalability of consumer groups while simplifying consumers. It also decreases rebalance times, thanks to its fully incremental design, which no longer relies on a global synchronization barrier" (`docs/operations/consumer-rebalance-protocol.md`).

How it works, from that page and the group coordinator code (`group-coordinator/src/main/java/org/apache/kafka/coordinator/group/`):

1. **One request type.** Each member sends a ConsumerGroupHeartbeat at the interval the broker tells it. The heartbeat carries the member's subscription and its current assignment. There is no JoinGroup or SyncGroup.
2. **The broker computes the target.** When membership or subscriptions change, the coordinator bumps the group epoch and runs a server-side assignor to compute a target assignment for every member. The assignors are `uniform` (the default) and `range`, set by the broker's `group.consumer.assignors`.
3. **Each member reconciles on its own.** The coordinator tells each member, in its heartbeat response, which partitions to give up and which to take. A member first revokes what it must give up, then reports that in its next heartbeat, and then receives partitions that other members have released. The code calls these member states `UNREVOKED_PARTITIONS` ("the member must revoke some partitions") and `UNRELEASED_PARTITIONS` ("waits on some partitions which have not been revoked by their previous owners yet") (`modern/MemberState.java`).
4. **No barrier.** Members that do not need to change anything keep processing and are not asked to do anything. A slow member delays only the partitions moving to or from it.
5. **Per-member timeout.** If a member does not revoke its partitions within its rebalance timeout, the coordinator fences that member only. The broker logs "Member {} fenced from the group because it failed to transition from epoch {} within {}ms." (`GroupMetadataManager.java`, `scheduleConsumerGroupRebalanceTimeout`).
6. **Batched assignment updates.** Since 4.3, the coordinator recomputes target assignments at most once per `group.consumer.assignment.interval.ms` (default 1000 ms), so a burst of joins causes one new target rather than many (`docs/getting-started/upgrade.md`, 4.3.0 notes).

```mermaid
sequenceDiagram
  participant C1 as "Consumer 1 (owns p0-p5)"
  participant C2 as "Consumer 2 (new)"
  participant GC as "Group coordinator"
  C2->>GC: "ConsumerGroupHeartbeat (join, subscription)"
  Note over GC: "Group epoch 5 to 6, target: C1 p0-p2, C2 p3-p5"
  GC-->>C2: "epoch 6, assignment: none yet (p3-p5 not released)"
  C1->>GC: "ConsumerGroupHeartbeat (owns p0-p5)"
  GC-->>C1: "revoke p3-p5"
  C1->>C1: "commit offsets for p3-p5, keep processing p0-p2"
  C1->>GC: "ConsumerGroupHeartbeat (owns p0-p2)"
  GC-->>C1: "epoch 6, stable"
  C2->>GC: "ConsumerGroupHeartbeat"
  GC-->>C2: "assignment: p3-p5"
```

Other differences on the client:

- **Server-side regular expressions.** With the new protocol, use `subscribe(SubscriptionPattern)`; the pattern uses the RE2J format (RE2J is a Java port of Google's RE2 regular-expression library) "and is now evaluated on the server side" (`consumer-rebalance-protocol.md`).
- **New threading model.** "When enabled, the new consumer protocol is used alongside an improved threading model", with new client metrics for it (same page).
- **Rebalance listener callbacks** still run in the application thread inside `poll()`.
- **Authorization for tools.** To describe a group that uses the consumer protocol, "the admin client needs DESCRIBE access to all the topics used in the group" (`basic-kafka-operations.md`).

Documented limitations in 4.3 (`consumer-rebalance-protocol.md`, "Limitations"):

- "Client-side assignors are not supported." A custom `ConsumerPartitionAssignor` cannot be used; custom logic has to be a broker-side `ConsumerGroupPartitionAssignor` listed in `group.consumer.assignors`.
- "Rack-aware assignment strategies are not fully supported yet."

### Classic versus new, side by side

| Aspect | Classic (`group.protocol=classic`) | New (`group.protocol=consumer`) |
|---|---|---|
| Client default in 4.3.2 | Yes (`ConsumerConfig.DEFAULT_GROUP_PROTOCOL`) | No, opt in |
| Who assigns partitions | The leader consumer, with a client-side assignor | The group coordinator, with a server-side assignor |
| Assignor setting | `partition.assignment.strategy` (client) | `group.consumer.assignors` (broker); optional `group.remote.assignor` (client) picks one by name |
| Rebalance style | Eager by default; cooperative with `CooperativeStickyAssignor` only | Always incremental |
| Group-wide barrier | Yes: all members rejoin | No |
| Heartbeat interval | `heartbeat.interval.ms` on the client, default 3000 | `group.consumer.heartbeat.interval.ms` on the broker, default 5000, allowed 5000-15000 |
| Session timeout | `session.timeout.ms` on the client, default 45000, broker allows 6000-1800000 | `group.consumer.session.timeout.ms` on the broker, default 45000, allowed 45000-60000 |
| Per-group override | No | Yes: group configs `consumer.session.timeout.ms`, `consumer.heartbeat.interval.ms`, `consumer.assignment.interval.ms` set with `kafka-configs.sh --entity-type groups` |
| Rebalance timeout | `max.poll.interval.ms` | `max.poll.interval.ms` |
| Batching of membership changes | `group.initial.rebalance.delay.ms` (3000) delays the first rebalance of a new group | `group.consumer.assignment.interval.ms` (1000) limits how often target assignments are recomputed |
| Maximum group size | `group.max.size` (unlimited) | `group.consumer.max.size` (unlimited) |
| Client settings rejected | `group.remote.assignor` | `partition.assignment.strategy`, `heartbeat.interval.ms`, `session.timeout.ms` |
| `enforceRebalance()` | Works | Not usable |
| Regex subscription | Client-side `java.util.regex` | Server-side RE2J via `SubscriptionPattern` |
| Client rebalance metrics | `join-*`, `sync-*`, `rebalance-*` | `rebalance-*` (no join or sync) |

Defaults and ranges come from `ConsumerConfig.java`, `CommonClientConfigs.java`, `GroupCoordinatorConfig.java` and `GroupConfig.java`. The rejected-settings lists are `CLASSIC_PROTOCOL_UNSUPPORTED_CONFIGS` and `CONSUMER_PROTOCOL_UNSUPPORTED_CONFIGS` in `ConsumerConfig.java`.

One consequence of the table: with the new protocol and default broker settings, you cannot detect a dead consumer faster than 45 seconds. The minimum allowed session timeout is also 45000 ms (`group.consumer.min.session.timeout.ms`). Lowering it is a broker change. A clean shutdown still leaves the group at once.

### Which protocol is in use by default in 4.3.2

Both sides must agree before a group uses the new protocol.

- **Client side: classic.** `group.protocol` defaults to `classic`. The docs: "the protocol is not enabled by default. The `group.protocol` configuration must be set to `consumer` to enable it" (`consumer-rebalance-protocol.md`). The code agrees (`ConsumerConfig.java` line 115).
- **Broker side: enabled, through a feature flag.** "The new consumer protocol is automatically enabled on the server since Apache Kafka 4.0. Enabling and disabling the protocol on the server side is controlled by the `group.version` feature flag" (same page). In the code, the broker accepts ConsumerGroupHeartbeat only if `group.coordinator.rebalance.protocols` contains `consumer` (it does by default) and `group.version` is at least 1 (`core/src/main/scala/kafka/server/KafkaApis.scala` lines 2600-2602). `group.version=1` is the default feature level for any metadata version from 4.0 on (`server-common/src/main/java/org/apache/kafka/server/common/GroupVersion.java`, `Feature.defaultVersion`).
- **`group.coordinator.rebalance.protocols` is deprecated** in 4.3 and will be removed in 5.0, after which "all protocols will always be enabled and controlled solely by feature versions (`group.version`, `streams.version`, `share.version`)" (`upgrade.md`, 4.3.0 notes).

On Strimzi: a cluster that Strimzi 1.3.1 creates on Kafka 4.3.2 is formatted with `kafka-storage.sh format -r=<metadata version>` (`docker-images/kafka-based/kafka/scripts/kafka_run.sh` line 62 in the Strimzi source), which sets every feature to its default for that release, so `group.version` is 1. A cluster that was created on Kafka 3.x and upgraded by Strimzi is different: the operator updates only `metadata.version` (`cluster-operator/src/main/java/io/strimzi/operator/cluster/operator/assembly/KRaftMetadataManager.java`, `updateVersion`), and Kafka does not raise other features when `metadata.version` rises.

> [!question] Verify against current documentation
> Neither the Kafka 4.3 docs nor the Strimzi 1.3.1 docs say whether a cluster upgraded from 3.x through Strimzi ends up with `group.version=1` and `share.version=1`. The code paths above suggest it does not. Check with `kafka-features.sh --bootstrap-server <host:9092> describe` (the command the Streams upgrade guide uses for `streams.version`) before relying on the new protocol or share groups. Raising the features is part of [[07 - Operations and Upgrades]].

The documented timeline for the client default (`consumer-rebalance-protocol.md`, citing KIP-1274): early access in 3.7, generally available in 4.0, `KafkaConsumer` defaults to the new protocol in 5.0, and in 6.0 `KafkaConsumer` supports only the new protocol, "while the broker still supports `Classic` for backward compatibility".

### Switching a group to the new protocol

Documented paths (`consumer-rebalance-protocol.md`, "Upgrade & Downgrade"):

- **Offline.** "Consumer groups are automatically converted from `Classic` to `Consumer` and vice versa when they are empty." Stop all consumers, set `group.protocol=consumer`, start them again. Committed offsets stay.
- **Online.** Roll out consumers with `group.protocol=consumer` one by one. "When the first consumer using the new Consumer rebalance protocol joins the group, the group is converted from `Classic` to `Consumer`, and the Classic rebalance protocol is interoperated to work with the new Consumer rebalance protocol. This is only possible when the classic group uses an assignor that does not embed custom metadata." The reverse works the same way: the group becomes classic again "when the last consumer using the new Consumer rebalance protocol leaves the group".
- **Broker policy.** `group.consumer.migration.policy` (default `bidirectional`) controls whether non-empty groups may convert: `upgrade`, `downgrade` or `disabled` restrict it. Empty groups always convert (`GroupCoordinatorConfig.java`).
- **Assignor mapping.** Pick the server-side assignor that matches the old client-side one: `RangeAssignor` maps to `range`; `CooperativeStickyAssignor`, `StickyAssignor` and `RoundRobinAssignor` map to `uniform` (`consumer-rebalance-protocol.md`).

When the online upgrade is refused, the broker logs one of several "Cannot upgrade classic group ... to consumer group because ..." messages, for example "because an unsupported custom assignor is in use" (`GroupMetadataManager.java`, `validateOnlineUpgrade`).

> [!warning] Remove the classic-only settings first
> The docs say `heartbeat.interval.ms`, `session.timeout.ms` and `partition.assignment.strategy` are "no longer usable" with the new protocol. The code is stricter: a consumer that sets any of them together with `group.protocol=consumer` fails to start with `ConfigException: ... cannot be set when group.protocol=CONSUMER`. Remove them in the same change. See [Where documentation and code differ](#where-documentation-and-code-differ).

Once the protocol is switched, the broker-level defaults apply to every group. To give one group a different session timeout, set a group config, within the broker's allowed range:

```bash
bin/kafka-configs.sh --bootstrap-server kafka.example.com:9092 --alter \
  --entity-type groups --entity-name orders-loader \
  --add-config consumer.session.timeout.ms=60000
```

The docs show this same command form for Streams groups (`docs/streams/upgrade-guide.md`); the consumer group config names are in `GroupConfig.java`.

## Assignors

An assignor decides which member gets which partition. In the classic protocol it runs in the leader consumer; in the new protocol it runs in the coordinator.

| Assignor | Protocol | Style | Behaviour | Source |
|---|---|---|---|---|
| `RangeAssignor` | classic | eager | "Assigns partitions on a per-topic basis." Consumers get contiguous ranges, so partition 0 of every topic goes to the same consumer, which helps co-partitioned joins. | `PARTITION_ASSIGNMENT_STRATEGY_DOC` |
| `RoundRobinAssignor` | classic | eager | "Assigns partitions to consumers in a round-robin fashion." | same |
| `StickyAssignor` | classic | eager | "Guarantees an assignment that is maximally balanced while preserving as many existing partition assignments as possible." | same |
| `CooperativeStickyAssignor` | classic | cooperative (also eager) | Same logic as sticky, "but allows for cooperative rebalancing". The class doc says "Users should prefer this assignor for newer clusters." | same; `CooperativeStickyAssignor.java` |
| `uniform` | new | incremental | Default server-side assignor. Spreads partitions evenly and keeps existing assignments where it can. | `consumer-rebalance-protocol.md`; `GroupCoordinatorConfig.CONSUMER_GROUP_ASSIGNORS_DEFAULT` |
| `range` | new | incremental | Server-side equivalent of `RangeAssignor`. | same |

To move classic consumers to cooperative rebalancing safely, every member must support the cooperative protocol before any member relies on it. That is why the default list holds both assignors: one rolling restart that removes `RangeAssignor` switches the group (`PARTITION_ASSIGNMENT_STRATEGY_DOC`). Strimzi's tuning guide also recommends `CooperativeStickyAssignor` for classic consumers.

## Static membership

By default, a member gets a new member ID every time it starts, and the group rebalances when it leaves and again when it comes back. The design doc's motivation: for "code deploys, configuration updates and periodic restarts", this "dynamic membership" causes "a large percentage of tasks re-assigned to different instances" (`docs/design/design.md`, "Static Membership").

Static membership gives each member a persistent identity, `group.instance.id`:

- "If set, the consumer is treated as a static member, which means that only one instance with this ID is allowed in the consumer group at any time. This can be used in combination with a larger session timeout to avoid group rebalances caused by transient unavailability (e.g. process restarts)" (`CommonClientConfigs.GROUP_INSTANCE_ID_DOC`).
- A static member that closes does not send a leave request by default in the classic protocol (`AbstractCoordinator.shouldSendLeaveGroupRequest`: only dynamic members leave on a default close). In the new protocol it sends a heartbeat that marks it as temporarily gone "and would be back within the session timeout" (`ConsumerMembershipManager.isLeavingGroup`). In both cases its partitions wait for it, unassigned, until the session timeout.
- If it comes back with the same `group.instance.id` within the session timeout, it gets its old partitions back without a rebalance.
- If it does not come back in time, the coordinator removes it and the group rebalances as usual.
- A static member that exceeds `max.poll.interval.ms` is not removed at once either: "the consumer will stop sending heartbeats and partitions will be reassigned after expiration of the session timeout" (`MAX_POLL_INTERVAL_MS_DOC`).
- Two running instances with the same ID are a configuration error. The broker fences the duplicate, which gets `FencedInstanceIdException` (design doc).

The trade-off is plain: static membership swaps rebalances for idle partitions. During a restart, that member's partitions are not processed by anyone, and lag builds on them until it returns or the session timeout expires.

The design doc's instructions still say to make sure "the upgraded brokers are using `inter.broker.protocol.version` of 2.3 or beyond". That setting no longer exists in Kafka 4.x; KRaft clusters use `metadata.version` instead (`docs/getting-started/zk2kraft.md`). On Kafka 4.3.2 nothing needs to be set on the brokers for static membership. This is logged in [Where documentation and code differ](#where-documentation-and-code-differ).

**Rule of thumb** for Kubernetes: static membership only helps if the ID survives a restart. Pods of a Deployment get new names on every rollout, so their names make poor IDs. Pods of a StatefulSet keep their names (`orders-loader-0`, `orders-loader-1`), which can be passed into `group.instance.id` through the Downward API. To test it, restart one pod and confirm that `rebalance-total` on the other members does not change.

## Poll loop timeouts

Every timeout a consumer application touches, with 4.3.2 defaults (`ConsumerConfig.java`, `CommonClientConfigs.java`, `GroupCoordinatorConfig.java`):

| Setting | Where | Default | What it bounds |
|---|---|---|---|
| `max.poll.interval.ms` | client | 300000 (5 min) | Longest time between `poll()` calls before the member leaves the group. Also the rebalance timeout. |
| `max.poll.records` | client | 500 | Records per `poll()`. Your per-poll processing budget is roughly `max.poll.records` × time per record. |
| `session.timeout.ms` | client, classic only | 45000 | Time without heartbeats before removal. |
| `heartbeat.interval.ms` | client, classic only | 3000 | Heartbeat frequency. The docs: "typically should be set no higher than 1/3" of the session timeout. |
| `group.consumer.session.timeout.ms` | broker, new protocol | 45000 (allowed 45000-60000) | Same as `session.timeout.ms`, for new-protocol groups. |
| `group.consumer.heartbeat.interval.ms` | broker, new protocol | 5000 (allowed 5000-15000) | Same as `heartbeat.interval.ms`, for new-protocol groups. |
| `fetch.max.wait.ms` | client | 500 | Longest time the broker holds a fetch waiting for `fetch.min.bytes` ([[01 - How Kafka Works]]). |
| `request.timeout.ms` | client | 30000 | Longest wait for any single request's response. |
| `default.api.timeout.ms` | client | 60000 | Default timeout for blocking calls without their own timeout, such as `commitSync()` and `committed()`. |
| `close()` timeout | client API (application programming interface, the Java methods) | 30 s | How long `close()` waits to commit and leave (Javadoc of `close()`). |
| `offsets.retention.minutes` | broker | 10080 (7 days) | How long offsets survive an empty group. |

`poll(Duration)` itself "does not block beyond the timeout awaiting partition assignment"; the old `poll(long)` that did was removed in 4.0 (`upgrade.md`, 4.0 notes).

On Kubernetes, give the pod enough `terminationGracePeriodSeconds` for `close()` to finish. A consumer killed before `close()` completes does not leave the group, so its partitions stay idle for the session timeout.

## Lag

Lag is the distance between the end of a partition and a consumer's progress, in records. Two numbers are called lag, and they differ:

| Measure | Formula | Where you see it |
|---|---|---|
| Committed-offset lag | log end offset − committed offset | `kafka-consumer-groups.sh --describe` (`LAG` column), Strimzi's Kafka Exporter (`kafka_consumergroup_lag`) |
| Position lag | log end offset (or LSO for `read_committed`) − position | Client metric `records-lag-max` in `consumer-fetch-manager-metrics`. Its description says: "This is based on current offset and not committed offset" (`FetchMetricsRegistry.java`). |

Committed-offset lag is the one that matters for recovery: it is how much would be re-read if the group restarted now. It also only moves when the group commits, so a group that commits every 5 seconds shows a sawtooth.

Strimzi's Kafka Exporter computes lag from `__consumer_offsets` and needs groups that commit: "This topic only contains information if consumer groups are actively committing offsets" (`documentation/modules/metrics/proc-kafka-exporter-deploy.adoc`). Groups using `assign()` without commits are invisible to it. Share groups keep their progress in `__share_group_state` instead, so do not expect the exporter to report them; use `kafka-share-groups.sh --describe` and the share group metrics. Strimzi's example alert fires at `kafka_consumergroup_lag > 1000` (`packaging/examples/metrics/prometheus-install/prometheus-rules/prometheus-kafka-exporter-topic-rules-group.yaml`); 1000 is an example, not a recommendation for your data.

Lag in records says nothing about time. **Rule of thumb:** alert on lag that keeps growing, or on time to catch up (lag ÷ (consume rate − produce rate)), not on a fixed record count. Worked example 4 shows the arithmetic.

## Share groups (queues)

### Status in 4.3

- Kafka 4.1 shipped share groups as a preview that had to be switched on with `share.version=1` (`upgrade.md`, 4.1 notes).
- In 4.2, "Queues for Kafka (KIP-932) is production-ready" (`upgrade.md`, 4.2.0 notes).
- In 4.3.2 the broker accepts share group requests only when the `share.version` feature is at least 1 (`KafkaApis.scala` lines 4237-4239). `share.version=1` is the default feature level for metadata version 4.2 and later (`ShareVersion.java`), so a cluster created on 4.3.2 has it. A cluster upgraded from an older release may not; see the question callout under [Which protocol is in use by default](#which-protocol-is-in-use-by-default-in-432).
- 4.3 added the group configs `share.delivery.count.limit`, `share.partition.max.record.locks` and `share.renew.acknowledge.enable`, with broker settings for their minimum and maximum values (KIP-1240, `upgrade.md`, 4.3.0 notes).
- 4.2.1 fixed "a critical deadlock in the KIP-932 Share Group path" (`upgrade.md`, 4.2.1 notes). Avoid 4.2.0 for share groups.

### How share groups differ from consumer groups

The design doc lists the "fundamental differences" (`docs/design/design.md`, "The Share Consumer"):

- "The consumers in a share group cooperatively consume records, and partitions may be assigned to multiple consumers."
- "The number of consumers in a share group can exceed the number of partitions in a topic."
- "Records are acknowledged individually, though the system is optimized for batch processing to improve efficiency."
- "Delivery attempts to consumers in a share group are counted, which enables automated handling of unprocessable records."

The price is ordering: share groups give "more flexible sharing of records than a consumer group, at the expense of record ordering" (`KafkaShareConsumer` Javadoc). The upgrade notes say when to use them: "in cases where records are processed one at a time, rather than as part of an ordered stream."

### How a record moves through a share group

```mermaid
stateDiagram-v2
  [*] --> Available
  Available --> Acquired: "delivered to a consumer, lock starts"
  Acquired --> Acknowledged: "ACCEPT"
  Acquired --> Available: "RELEASE, or lock expires"
  Acquired --> Archived: "REJECT"
  Available --> Archived: "delivery count limit reached"
  Acquired --> Acquired: "RENEW extends the lock"
  Acknowledged --> [*]
  Archived --> [*]
```

- **Acquisition lock.** A fetched record is locked for one consumer for `share.record.lock.duration.ms` (default 30000 ms, broker default `group.share.record.lock.duration.ms`). If the consumer does nothing, "the lock is automatically released when its duration elapses" and the record becomes available again (design doc).
- **Acknowledgement types.** Accept (processed), release (try again), reject (unprocessable, never deliver again), renew (still working, extend the lock) (design doc; `KafkaShareConsumer` Javadoc).
- **Delivery count.** Each delivery counts. When a record would become available again after reaching the limit, the broker archives it instead (`server/src/main/java/org/apache/kafka/server/share/fetch/InFlightState.java`, `tryUpdateState`). The limit is `share.delivery.count.limit`, default 5 (broker `group.share.delivery.count.limit`). The 4.3 docs describe no dead letter topic for share groups; archived records are simply not delivered again.
- **In-flight limit.** At most `group.share.partition.max.record.locks` (default 2000) records per partition and share group are acquired at once. "Once this limit is reached, fetching operations will temporarily yield no further records" (design doc).
- **Where it starts.** A new share group starts at the latest offset by default (`share.auto.offset.reset`, default `latest`, `GroupConfig.java`). Unlike consumer groups, this is a group setting, not a client setting.
- **Transactions.** `share.isolation.level` (group config, default `read_uncommitted`). With `read_committed`, "an open transaction blocks the progress of the share group" (`KafkaShareConsumer` Javadoc, which names the setting differently; see the differences table).
- **State storage.** Share group progress is stored in the internal topic `__share_group_state`, 50 partitions, RF 3 and `min.insync.replicas` 2 by default (`ShareCoordinatorConfig.java`). Clusters with fewer than 3 brokers must lower `share.coordinator.state.topic.replication.factor` and `share.coordinator.state.topic.min.isr` before first use (`upgrade.md`, 4.2 notes).

### Share consumer settings

Client settings (`ConsumerConfig.java`):

| Setting | Default | Meaning |
|---|---|---|
| `share.acknowledgement.mode` | `implicit` | `implicit`: the next `poll()` or `commitSync()`/`commitAsync()` accepts everything delivered. `explicit`: the application must `acknowledge()` every record before the next `poll()`, or `poll()` throws `IllegalStateException`. |
| `share.acquire.mode` | `batch_optimized` | `batch_optimized` may return more than `max.poll.records` to match batch boundaries and may prefetch. `record_limit` returns at most `max.poll.records` and does not prefetch, so locks start only when records are handed to the application. |

Group settings, set with `kafka-configs.sh --entity-type groups` (`GroupConfig.java`; broker defaults and limits in `ShareGroupConfig.java` and `GroupCoordinatorConfig.java`):

| Group setting | Broker default | Allowed range (broker settings) |
|---|---|---|
| `share.record.lock.duration.ms` | 30000 | 15000-60000 |
| `share.delivery.count.limit` | 5 | 2-10 |
| `share.partition.max.record.locks` | 2000 | 100-4000 |
| `share.session.timeout.ms` | 45000 | 45000-60000 |
| `share.heartbeat.interval.ms` | 5000 | 5000-15000 |
| `share.auto.offset.reset` | `latest` | `earliest`, `latest`, `by_duration:<duration>` |
| `share.isolation.level` | `read_uncommitted` | `read_committed`, `read_uncommitted` |

A share group can have at most `group.share.max.size` members, default 200 (`GroupCoordinatorConfig.java`).

### When to use a share group

**Rule of thumb**, from the documented trade-offs: use a share group when records are independent jobs (send an email, call an API, resize an image), when you need more workers than partitions, or when one bad record must not block the rest. Keep a consumer group when order per key matters, when you rely on offsets for replay, or when your tooling (lag exporters, Connect) expects consumer groups. Kafka Connect sink tasks use consumer groups, not share groups ([[08 - Connect Architecture]]). Test it by running both against a copy of the topic and comparing throughput, redeliveries (`RecordAcknowledgementsPerSec` by `ackType`) and `AcquisitionLockTimeoutPerSec`.

Share groups are managed with `kafka-share-groups.sh` (`--list`, `--describe`, `--reset-offsets`, `--delete-offsets`, `--delete`). Its `--describe` shows a start offset and lag per partition: "The start offset is the earliest offset for in-flight records being evaluated for delivery to share consumers" (`basic-kafka-operations.md`, "Managing share groups").

## Worked examples

### 1. How many consumers, how many partitions

> [!info] Illustrative. Built from the one-partition-one-member rule (`KafkaConsumer` Javadoc) and placeholder workload numbers.

A topic receives 3,000 records/s at peak. Processing one record takes 2 ms on one consumer thread.

- One consumer handles 1,000 ms ÷ 2 ms = 500 records/s.
- Peak needs 3,000 ÷ 500 = 6 consumers just to keep up.
- To catch up after an outage you need spare capacity. With 2× headroom: 12 consumers.
- One group can keep at most one consumer busy per partition, so the topic needs at least 12 partitions. A 6-partition topic caps the group at 6 busy members, whatever you deploy.

Adding partitions later changes which partition each key maps to ([[02 - Producers]]), and with `auto.offset.reset=latest` consumers can miss the first records in the new partitions (`AUTO_OFFSET_RESET_DOC`). Size partitions for growth up front. Share groups remove the cap, but not the ordering trade-off.

### 2. Does one poll fit inside max.poll.interval.ms?

> [!info] Illustrative. Built from the `max.poll.records` and `max.poll.interval.ms` defaults in `ConsumerConfig.java`. Per-record times are placeholders.

The worst-case time between two `poll()` calls is about `max.poll.records` × slowest time per record.

| Workload | Per record | × 500 records | Within 300,000 ms? |
|---|---|---|---|
| Parse and write to a local buffer | 2 ms | 1,000 ms | Yes |
| One database upsert each | 50 ms | 25,000 ms | Yes |
| One slow HTTP (web request) call each, timing out at 1 s | 1,000 ms | 500,000 ms | No: the member leaves the group, logs "consumer poll timeout has expired", and its commit fails with `CommitFailedException` |

Fixes for the last row, smallest first: `max.poll.records=100` gives 100,000 ms, which fits with margin. Or raise `max.poll.interval.ms`, which also lengthens rebalances. Or process on worker threads and `pause()` the partitions. **Rule of thumb:** keep the worst case under half of `max.poll.interval.ms`, so a slow dependency does not push the group into a rebalance loop. Test by injecting latency in the dependency and watching `time-between-poll-max`.

### 3. A rolling restart under four configurations

> [!info] Illustrative. Built from the eager and cooperative rules in `ConsumerPartitionAssignor.RebalanceProtocol`, the new-protocol reconciliation in `consumer-rebalance-protocol.md` and `MemberState.java`, and the static membership rules in the design doc. It assumes a sticky assignment that moves the fewest partitions; a real assignor may move more.

Group of 3 consumers (A, B, C), 12 partitions, 4 each. A Kubernetes rollout restarts A, then B, then C. Each restart takes 20 s, well within the 45 s session timeout.

| Configuration | Per pod restart | Whole rollout |
|---|---|---|
| Classic, dynamic, default assignors (eager) | 2 rebalances (leave, rejoin). In each, all 12 partitions are revoked and reassigned, so the whole group stops twice. | 6 group-wide stops |
| Classic, dynamic, `CooperativeStickyAssignor` | Leave: 1 rebalance; A's 4 partitions go to B and C, the other 8 keep flowing. Rejoin: 2 rounds; B and C give up 2 each in the first, A gets 4 in the second. | 9 rebalance rounds, 24 partition hand-overs, no group-wide stop |
| New protocol, dynamic | Leave: B and C each get 2 of A's partitions. Rejoin: B and C each revoke 2, A gets 4. No rounds; members only act on their own changes. | 24 partition hand-overs, no group-wide stop, no barrier |
| Either protocol, static (`group.instance.id`), restart under 45 s | 0 rebalances. A's 4 partitions sit unprocessed for 20 s. | 0 hand-overs; 4 partitions × 20 s idle per pod |

Every hand-over is a point where uncommitted work can be repeated, so fewer hand-overs also means fewer duplicates. The static row trades hand-overs for 20 s of lag on a third of the partitions. If a restart takes longer than the session timeout, the static row becomes the dynamic row plus the 45 s wait.

### 4. How long will this lag take to clear?

> [!info] Illustrative. Arithmetic only; rates are placeholders. Use committed-offset lag from `kafka-consumer-groups.sh --describe` or `kafka_consumergroup_lag`.

A group is 1,800,000 records behind in total. Producers write 3,000 records/s. With all consumers running, the group processes 6,000 records/s.

- Net drain rate: 6,000 − 3,000 = 3,000 records/s.
- Time to clear: 1,800,000 ÷ 3,000 = 600 s = 10 minutes.
- If the group could process only 3,000 records/s, the net rate is 0 and the lag never clears; adding consumers (up to the partition count) is the only way out.

This is why time to clear, not record count, makes a better alert. The same 1,800,000 records is 10 minutes for this group and never for a group running at capacity.

### 5. What a consumer crash costs

> [!info] Illustrative. Built from the default timeouts in `ConsumerConfig.java` and `GroupCoordinatorConfig.java`, and the session and commit rules quoted above. Rates are placeholders.

Classic protocol, default settings, auto-commit every 5 s. Consumer A owns 4 partitions, each receiving 500 records/s. Its pod is killed with no chance to call `close()` (for example, an OOM kill: the kernel or kubelet ends a process that is out of memory).

| Time | Event |
|---|---|
| t = 0 | A dies. Its last auto-commit was up to 5 s earlier. |
| t ≈ 45 s | No heartbeat for `session.timeout.ms`: the coordinator removes A and starts a rebalance. |
| t ≈ 45-48 s | B and C learn of it in their next heartbeat response (every 3 s), rejoin, and with eager assignors stop all their partitions too. |
| t ≈ 48 s + | B and C own A's partitions and resume from A's last committed offsets. |

Cost:

- A's partitions were unprocessed for about 48 s: 4 × 500 × 48 = 96,000 records of extra lag.
- Records A processed but had not committed are processed again: up to 5 s × 4 × 500 = 10,000 duplicates, plus whatever A had fetched but not yet committed.

With the new protocol the detection is the same 45 s (heartbeats every 5 s), but B and C do not stop their own partitions. With a clean shutdown (`close()` within the pod's grace period), the dynamic member leaves at once and the 45 s wait disappears.

### 6. Share group throughput ceiling from the lock limit

> [!info] Illustrative. Built from `group.share.partition.max.record.locks` (default 2000) in `ShareGroupConfig.java` and the lock behaviour in the design doc. Processing times are placeholders.

At most 2,000 records per partition can be acquired at once in one share group. If each record is held for its whole processing time, then by Little's law (average items in flight = throughput × time each item spends in flight) the ceiling per partition is 2,000 ÷ processing time.

| Processing time per record | Ceiling per partition |
|---|---|
| 0.1 s | 20,000 records/s |
| 1 s | 2,000 records/s |
| 20 s | 100 records/s |

A record that takes 20 s is also close to the 30 s lock. If processing sometimes exceeds the lock, the record is delivered again to someone else while the first consumer is still working on it. Use renewal acknowledgements (explicit mode) or a longer `share.record.lock.duration.ms` (up to 60000 by default) for slow work.

### 7. Two consumer configurations

> [!info] Illustrative. Built from `ConsumerConfig.java` (names and defaults), the design doc's delivery semantics and the Strimzi consumer tuning guide. Hostnames and names are placeholders.

An at-least-once consumer on the classic protocol, with cooperative rebalancing and static membership. `group.instance.id` would come from the StatefulSet pod name.

```properties
bootstrap.servers=kafka-bootstrap.example.com:9093
group.id=orders-loader
client.id=orders-loader-0
group.instance.id=orders-loader-0
key.deserializer=org.apache.kafka.common.serialization.StringDeserializer
value.deserializer=org.apache.kafka.common.serialization.StringDeserializer
group.protocol=classic
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
session.timeout.ms=45000
enable.auto.commit=false
auto.offset.reset=earliest
max.poll.records=200
max.poll.interval.ms=300000
isolation.level=read_committed
```

The same consumer on the new protocol. The classic-only settings are gone, because leaving them in stops the consumer from starting. Session timeout and heartbeat now come from the broker or a group config.

```properties
bootstrap.servers=kafka-bootstrap.example.com:9093
group.id=orders-loader
client.id=orders-loader-0
group.instance.id=orders-loader-0
key.deserializer=org.apache.kafka.common.serialization.StringDeserializer
value.deserializer=org.apache.kafka.common.serialization.StringDeserializer
group.protocol=consumer
group.remote.assignor=uniform
enable.auto.commit=false
auto.offset.reset=earliest
max.poll.records=200
max.poll.interval.ms=300000
isolation.level=read_committed
```

`isolation.level=read_committed` matters only if producers to the topic use transactions; it is harmless otherwise. TLS (Transport Layer Security, encryption on the wire) and authentication settings are left out here and covered in [[19 - Security, Monitoring and the Wider Family]].

## Recommended starting points

Starting points for consumer applications and for the broker's group settings on Strimzi. Each has its default, when to change it, and the risk.

| Setting | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| `group.protocol` | `classic` | Existing applications: keep `classic` until tested. New applications: `consumer` is worth evaluating. | **Documented**: generally available (GA) since 4.0, default in 5.0 (`consumer-rebalance-protocol.md`). Choosing it now is a **Rule of thumb**: test a rolling restart and a scale-out in staging and compare `rebalance-latency-max` and lag. | Use `consumer` when rebalance pauses hurt and you need no client-side assignor or rack-aware assignment | Consumer fails to start if classic-only settings remain; broker must have `group.version=1` |
| `enable.auto.commit` | `true` | `false`, commit after processing | **Documented**: Javadoc warning on auto-commit; Strimzi tuning guide | Keep `true` only if all records are processed inside the poll loop before the next `poll()` | Auto-commit with async processing loses records |
| `auto.offset.reset` | `latest` | `earliest` for pipelines that must not miss data | **Documented**: `AUTO_OFFSET_RESET_DOC`; Strimzi guide; Connect sets `earliest` for sinks | `latest` for consumers that only care about new events | `earliest` on a new group re-reads the whole retained topic |
| `partition.assignment.strategy` (classic) | `RangeAssignor, CooperativeStickyAssignor` (eager in practice) | `CooperativeStickyAssignor` only, via one rolling restart | **Documented**: config doc and assignor Javadoc ("prefer this assignor for newer clusters") | Keep `RangeAssignor` only if you need co-partitioned ranges | Members whose assignor lists share no assignor are rejected with `INCONSISTENT_GROUP_PROTOCOL` (`GroupMetadataManager.java`); go through the default two-assignor list as documented |
| `max.poll.records` | 500 | Sized so the worst case fits in half of `max.poll.interval.ms` (worked example 2) | **Rule of thumb**; test with injected latency | Lower for slow per-record work | Too low reduces throughput per poll |
| `max.poll.interval.ms` | 300000 | Keep | **Documented** default | Raise only when processing per poll cannot be bounded | Higher values delay rebalances for the whole classic group |
| `session.timeout.ms` (classic) / `group.consumer.session.timeout.ms` (new) | 45000 / 45000 | Keep | **Documented** defaults | Raise to ride out longer pauses (static members restarting); lower in classic for faster failover | Lower: false removals during garbage collection (GC) pauses or CPU (processor) throttling. Higher: slower failover. New protocol minimum is 45000 unless the broker minimum is lowered. |
| `group.instance.id` | unset | Set from a stable pod name (StatefulSet) for consumers that restart often | **Documented**: design doc, `GROUP_INSTANCE_ID_DOC`; Kubernetes mapping is a **Rule of thumb** | Leave unset for Deployments whose pod names change | Duplicate IDs fence a consumer (`FencedInstanceIdException`); partitions idle during restarts |
| `isolation.level` | `read_uncommitted` | `read_committed` when producers use transactions | **Documented**: design doc, "Using Transactions" | — | A hung transaction stalls `read_committed` consumers on that partition |
| `offsets.retention.minutes` (broker) | 10080 | Keep, or raise if groups can be idle longer than 7 days | **Documented** default | Batch groups that run weekly or monthly | Expired offsets trigger `auto.offset.reset`: re-read or skip data |
| `group.initial.rebalance.delay.ms` (broker, classic) | 3000 | Keep | **Documented** default; Strimzi guide | Raise if many consumers start together and cause several rebalances | Delays the first assignment of every new group |
| Pod `terminationGracePeriodSeconds` | Kubernetes default | At least the consumer's `close()` time (30 s default) plus your shutdown work | **Rule of thumb**: `close()` commits and leaves the group; test by deleting a pod and checking that the others rebalance within seconds, not 45 s | — | Too short: each pod stop costs a full session timeout of idle partitions |
| `share.coordinator.state.topic.replication.factor` / `.min.isr` (broker) | 3 / 2 | Keep on clusters with 3+ brokers | **Documented**: `upgrade.md` 4.2 notes | Lower to 1 only on test clusters with fewer than 3 brokers | Share group state lost with one broker |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Group rebalances every few minutes; logs show "consumer poll timeout has expired" | Processing of one poll's records takes longer than `max.poll.interval.ms` | Lower `max.poll.records`, speed up processing, or process asynchronously with `pause()` (worked example 2). |
| `CommitFailedException` on `commitSync()` | The group rebalanced and the partitions moved, usually after a poll timeout | Same as above. The records will be processed again by the new owner; make processing idempotent. |
| Duplicates after every deploy | Dynamic members, eager rebalances, commits only every few seconds | Commit in `onPartitionsRevoked`, switch to `CooperativeStickyAssignor` or the new protocol, consider static membership, give pods time to `close()`. |
| Whole group pauses on every scale event | Classic protocol with the default assignor list (eager) | Remove `RangeAssignor` with one rolling restart, or move to the new protocol. |
| Consumer does not start: `ConfigException ... cannot be set when group.protocol=CONSUMER` | Classic-only settings left in place after switching protocol | Remove `session.timeout.ms`, `heartbeat.interval.ms` and `partition.assignment.strategy`. |
| Consumer fails with "The cluster does not support the new CONSUMER group protocol" | Broker has `group.version=0` or `consumer` removed from `group.coordinator.rebalance.protocols` | Check `kafka-features.sh describe`; raise `group.version` ([[07 - Operations and Upgrades]]), or set `group.protocol=classic`. |
| A new group starts at the end and misses existing data | `auto.offset.reset=latest` (default) | Set `earliest` before first start, or reset offsets with `kafka-consumer-groups.sh --reset-offsets` while the group is stopped. |
| A group that was idle for over a week re-reads everything, or skips everything | Offsets expired after `offsets.retention.minutes`, then `auto.offset.reset` applied | Raise retention for such groups, or restore offsets from a known position with `--reset-offsets`. |
| Some consumers in a group have no partitions | More members than partitions | Expected. Add partitions (with care) or accept them as standbys. |
| A `read_committed` consumer stops at one offset while producers keep writing | An open transaction holds the LSO back | Find the transactional producer that hung ([[02 - Producers]]); the transaction timeout aborts it eventually. |
| Lag shows only on some partitions after a restart | Static member restarting: its partitions wait for it | Expected up to the session timeout. If longer, the member is not coming back with the same ID. |
| A consumer is shut down with `FencedInstanceIdException` | Two running instances share one `group.instance.id`, for example two pods with a fixed ID during a rollout | Derive the ID from a unique, stable name. |
| Offset fetches fail briefly with `CoordinatorLoadInProgressException` after a broker restart | The new coordinator is loading `__consumer_offsets` | Normal for seconds. If long, check `partition-load-time-max` and the size of `__consumer_offsets`. |
| `kafka-consumer-groups.sh --describe` fails for a group that works | Group uses the consumer protocol and the tool's principal lacks DESCRIBE on all its topics | Grant DESCRIBE on the topics ([[19 - Security, Monitoring and the Wider Family]]). |
| Share consumers get no records although the topic has data | In-flight limit reached (`share.partition.max.record.locks`), or the group started at `latest` | Speed up acknowledgements; check `InFlightMessageCount`; check `share.auto.offset.reset`. |
| Some records are never processed by a share group, with no error | They hit `share.delivery.count.limit` and were archived | Find why they are released or time out (`AcquisitionLockTimeoutPerSec`); log and `REJECT` poison records yourself so they are visible. |
| Share consumer calls fail with `UnsupportedVersionException` | `share.version` is 0 on the cluster | Check `kafka-features.sh describe` and raise `share.version` ([[07 - Operations and Upgrades]]). |

## Debugging

### Evidence to collect first

1. **Who is in the group, and what do they own?** `kafka-consumer-groups.sh --bootstrap-server <host:9092> --describe --group <group> --members --verbose`, then `--state` for the coordinator, assignment strategy, state and member count (`basic-kafka-operations.md`).
2. **What type of group is it?** `kafka-groups.sh --bootstrap-server <host:9092> --list` shows `TYPE` (Classic, Consumer, Share, Streams) and `PROTOCOL`.
3. **Where is the lag, and is it growing?** The `LAG` column per partition, sampled twice a minute or so apart. Lag on all partitions points at throughput; lag on some partitions points at one member or one hot key.
4. **Which features does the cluster have?** `kafka-features.sh --bootstrap-server <host:9092> describe` for `group.version` and `share.version`.
5. **Client logs** around the incident, searched for the strings below.
6. **The broker log of the coordinator** (the broker shown by `--state`), searched for the group ID.

All commands are examples to read, not to run from this page. On Strimzi they run inside a broker pod or any pod with the Kafka tools and credentials.

### Log lines that matter

| Where | Text | Meaning |
|---|---|---|
| Client (classic) | `consumer poll timeout has expired. This means the time between subsequent calls to poll() was longer than the configured max.poll.interval.ms` | Processing is too slow; the member left the group (`AbstractCoordinator.java` line 1152). |
| Client (new) | `Consumer poll timeout has expired.` | Same, new consumer (`AbstractHeartbeatRequestManager.java` line 172). |
| Client | `Commit cannot be completed since the group has already rebalanced and assigned the partitions to another member.` | `CommitFailedException`, usually after the above. |
| Client (new) | `The cluster does not support the new CONSUMER group protocol. Set group.protocol=classic on the consumer configs to revert to the CLASSIC protocol until the cluster is upgraded.` | Broker side not enabled (`AbstractHeartbeatRequestManager.java` line 100). |
| Client | `... cannot be set when group.protocol=CONSUMER` | Classic-only settings in a new-protocol consumer (`ConsumerConfig.java` line 786). |
| Broker | `Member {} fenced from the group because it failed to transition from epoch {} within {}ms.` | New protocol: a member did not revoke partitions within its rebalance timeout (`GroupMetadataManager.java`). |
| Broker | `Cannot upgrade classic group {} to consumer group because ...` | Online migration refused; the reason follows (`GroupMetadataManager.validateOnlineUpgrade`). |

### Metrics that map to this file

Client metrics are per consumer, tagged with `client-id` (`docs/operations/monitoring.md`, "Consumer monitoring"; names checked in `clients/src/main/java/org/apache/kafka/clients/consumer/internals/`):

| Question | Metric | Healthy |
|---|---|---|
| Is the poll loop keeping up? | `kafka.consumer:type=consumer-metrics` `time-between-poll-max`, `poll-idle-ratio-avg` | `time-between-poll-max` well below `max.poll.interval.ms` |
| How far behind is this consumer? | `kafka.consumer:type=consumer-fetch-manager-metrics` `records-lag-max` | Small and not growing |
| How often does it rebalance? | `kafka.consumer:type=consumer-coordinator-metrics` `rebalance-rate-per-hour`, `rebalance-total`, `failed-rebalance-total` | Near 0 outside deploys |
| How long do rebalances take? | same group, `rebalance-latency-avg`, `rebalance-latency-max`; classic also `join-time-max`, `sync-time-max` | Seconds, not tens of seconds |
| Are listener callbacks slow? | same group, `partitions-revoked-latency-max`, `partitions-assigned-latency-max`, `partitions-lost-latency-max` | Small |
| Are commits healthy? | same group, `commit-latency-max`, `commit-rate` | Stable |
| How many partitions does it own? | same group, `assigned-partitions` | Roughly partitions ÷ members |

Broker metrics on the group coordinator (`monitoring.md`, "Group Coordinator Monitoring"):

| Question | Metric |
|---|---|
| How many groups of each type? | `kafka.server:type=group-coordinator-metrics,name=group-count,protocol={consumer|classic|streams}` (and `protocol=share`) |
| Rebalance rate, new protocol | `kafka.server:type=group-coordinator-metrics,name=consumer-group-rebalance-rate` |
| Rebalance rate, classic | `kafka.server:type=group-coordinator-metrics,name=group-completed-rebalance-rate` |
| Groups stuck rebalancing | `kafka.server:type=GroupMetadataManager,name=NumGroupsPreparingRebalance` and `NumGroupsCompletingRebalance` (classic); `consumer-group-count,state=assigning` and `state=reconciling` (new) |
| Offsets expiring | `kafka.server:type=group-coordinator-metrics,name=offset-expiration-rate` |
| Coordinator loading after failover | `kafka.server:type=group-coordinator-metrics,name=partition-load-time-max` |
| Coordinator overloaded | `kafka.server:type=group-coordinator-metrics,name=thread-idle-ratio-avg`, `event-queue-size` |

Share groups add `kafka.server:type=ShareGroupMetrics,name=RecordAcknowledgementsPerSec,ackType={Accept|Release|Reject|Renew}`, `kafka.server:type=SharePartitionMetrics,name=AcquisitionLockTimeoutPerSec,...` and `InFlightMessageCount` (`monitoring.md`, "Share Group Monitoring"). A rising `Release` or lock-timeout rate means records are being redelivered.

Lag in Prometheus on Strimzi comes from Kafka Exporter (`kafka_consumergroup_lag`), configured under `spec.kafkaExporter` in the `Kafka` resource ([[06 - Kafka on Kubernetes with Strimzi]], [[19 - Security, Monitoring and the Wider Family]]).

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Static membership prerequisites | "make sure the upgraded brokers are using `inter.broker.protocol.version` of 2.3 or beyond" (`docs/design/design.md`, "Static Membership", line 173). | No main code in 4.3.2 defines `inter.broker.protocol.version`; only two code comments mention the old IBP (inter-broker protocol) constant (`core/src/main/scala/kafka/server/AbstractFetcherThread.scala` lines 591, 614). Another docs page lists it as removed: "Removed broker protocol version-related configurations ... `inter.broker.protocol.version`" (`docs/getting-started/zk2kraft.md` lines 71-72). | Nothing to set on 4.x brokers for static membership. Do not add `inter.broker.protocol.version` to a Strimzi `Kafka` resource. The feature level is `metadata.version`. |
| Classic-only settings with the new protocol | `heartbeat.interval.ms`, `session.timeout.ms`, `partition.assignment.strategy` and `enforceRebalance()` "are no longer usable" (`docs/operations/consumer-rebalance-protocol.md` line 72). | Setting any of the three configs with `group.protocol=consumer` throws `ConfigException` when the consumer is created (`clients/src/main/java/org/apache/kafka/clients/consumer/ConsumerConfig.java` lines 407-413, 766-788). | "Not usable" means "the consumer will not start". Remove them in the same change that sets `group.protocol=consumer`. |
| Share group in-flight limit name | The broker property is `group.share.record.lock.partition.limit` (`KafkaShareConsumer` Javadoc, `clients/src/main/java/org/apache/kafka/clients/consumer/KafkaShareConsumer.java` line 114). The design doc names `group.share.partition.max.record.locks` (`design.md`, "The Share Consumer"). | Only `group.share.partition.max.record.locks` (broker) and `share.partition.max.record.locks` (group) exist (`group-coordinator/src/main/java/org/apache/kafka/coordinator/group/modern/share/ShareGroupConfig.java` line 36; `GroupConfig.java` line 68). | Use the design doc's name. A setting under the Javadoc's name does nothing. |
| Share group isolation level name | "controlled by the `group.share.isolation.level` configuration property" (`KafkaShareConsumer.java` line 254). | The setting is the group config `share.isolation.level` (`group-coordinator/src/main/java/org/apache/kafka/coordinator/group/GroupConfig.java` line 80); no `group.share.isolation.level` exists. | Set `share.isolation.level` on the group with `kafka-configs.sh --entity-type groups`. |
| Fetch wait setting name | Purgatory size "depends on `fetch.wait.max.ms` in the consumer", and share fetch purgatory "is high if share consumers use a large value for `fetch.wait.max.ms`" (`docs/operations/monitoring.md` lines 676, 6624). | The consumer setting is `fetch.max.wait.ms` (`ConsumerConfig.java`, `FETCH_MAX_WAIT_MS_CONFIG`); no client setting `fetch.wait.max.ms` exists. | Tune `fetch.max.wait.ms`. |
| `last-heartbeat-seconds-ago` | "The number of seconds since the last controller heartbeat" (`monitoring.md` line 3787). | "The number of seconds since the last coordinator heartbeat was sent" (`AbstractCoordinator.java` line 1449; `metrics/HeartbeatMetricsManager.java` line 70). | The metric is about the group coordinator, not the KRaft controller. |

## Checklist

- [ ] Every consumer application has a deliberate `group.id`, and no two unrelated applications share one.
- [ ] Topics have at least as many partitions as the largest consumer group you plan to run against them.
- [ ] `enable.auto.commit` is `false` wherever records are processed outside the poll loop, and commits happen after processing.
- [ ] `auto.offset.reset` is chosen on purpose for each group (`earliest` for pipelines that must not miss data).
- [ ] Worst-case processing time per `poll()` is under half of `max.poll.interval.ms`.
- [ ] Classic consumers use `CooperativeStickyAssignor` alone, or the group has moved to `group.protocol=consumer`.
- [ ] New-protocol consumers do not set `session.timeout.ms`, `heartbeat.interval.ms` or `partition.assignment.strategy`.
- [ ] `kafka-features.sh describe` shows `group.version` 1 (and `share.version` 1 if share groups are used).
- [ ] Static membership, where used, takes its ID from a stable and unique name.
- [ ] Pods have enough termination grace time for `close()` to finish.
- [ ] `isolation.level=read_committed` is set where producers use transactions.
- [ ] Groups that are idle for longer than 7 days have a plan for offset expiry.
- [ ] Lag is monitored (Kafka Exporter or client metrics) with alerts on growth or time to clear, plus `rebalance-rate-per-hour` and `failed-rebalance-total`.
- [ ] Share groups, where used, have `share.auto.offset.reset`, `share.delivery.count.limit` and `share.record.lock.duration.ms` set on purpose, and poison records are rejected and logged.

## Sources

All Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at 1.3.1.

Kafka documentation:

- `docs/operations/consumer-rebalance-protocol.md`: the new protocol, server and client settings, migration, timeline, limitations.
- `docs/design/design.md`: "The Consumer", "Consumer Position", "Static Membership", "Message Delivery Semantics", "Using Transactions", "The Share Consumer".
- `docs/implementation/distribution.md`: consumer offset tracking and the group coordinator.
- `docs/operations/basic-kafka-operations.md`: "Checking consumer position", "Managing groups", "Managing consumer groups", "Managing share groups".
- `docs/operations/monitoring.md`: "Group Coordinator Monitoring", "Consumer monitoring", "Share Group Monitoring".
- `docs/getting-started/upgrade.md`: 4.0 to 4.3 notes on the new group coordinator, KIP-848, share groups and `group.coordinator.rebalance.protocols`.
- `docs/getting-started/zk2kraft.md`: removed configurations.
- `docs/kafka-connect/administration.md`, `docs/kafka-connect/user-guide.md`: Connect's rebalancing and sink consumer groups.
- `docs/streams/upgrade-guide.md`: group config example with `kafka-configs.sh --entity-type groups`.
- Javadoc in the clients module, which is the published API documentation: `KafkaConsumer.java`, `KafkaShareConsumer.java`, `ConsumerRebalanceListener.java`, `ConsumerPartitionAssignor.java`, `CooperativeStickyAssignor.java`, `CommitFailedException.java`.

Kafka code (configuration classes generate the configuration docs):

- `clients/src/main/java/org/apache/kafka/clients/consumer/ConsumerConfig.java`, `clients/src/main/java/org/apache/kafka/clients/CommonClientConfigs.java`
- `clients/src/main/java/org/apache/kafka/clients/consumer/internals/`: `AbstractCoordinator.java`, `ConsumerCoordinator.java`, `ClassicKafkaConsumer.java`, `ConsumerHeartbeatRequestManager.java`, `AbstractHeartbeatRequestManager.java`, `ConsumerMembershipManager.java`, `FetchMetricsRegistry.java`, `metrics/`
- `clients/src/main/java/org/apache/kafka/common/GroupState.java`
- `group-coordinator/src/main/java/org/apache/kafka/coordinator/group/`: `GroupCoordinatorConfig.java`, `GroupConfig.java`, `GroupCoordinatorService.java`, `GroupMetadataManager.java`, `modern/MemberState.java`, `modern/consumer/ConsumerGroup.java`, `modern/share/ShareGroupConfig.java`, `metrics/GroupCoordinatorMetrics.java`
- `share-coordinator/src/main/java/org/apache/kafka/coordinator/share/ShareCoordinatorConfig.java`
- `server/src/main/java/org/apache/kafka/server/share/fetch/InFlightState.java`
- `server-common/src/main/java/org/apache/kafka/server/common/GroupVersion.java`, `ShareVersion.java`, `Feature.java`
- `core/src/main/scala/kafka/server/KafkaApis.scala`
- `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/Worker.java`, `connect/runtime/src/main/java/org/apache/kafka/connect/util/SinkUtils.java`

Strimzi:

- `documentation/modules/managing/con-consumer-config-properties.adoc`: consumer tuning guidance.
- `documentation/modules/metrics/proc-kafka-exporter-deploy.adoc` and `packaging/examples/metrics/prometheus-install/prometheus-rules/prometheus-kafka-exporter-topic-rules-group.yaml`: lag monitoring.
- `docker-images/kafka-based/kafka/scripts/kafka_run.sh`, `cluster-operator/src/main/java/io/strimzi/operator/cluster/operator/assembly/KRaftMetadataManager.java`: storage formatting and metadata version updates.

## Self-check questions

1. A consumer processed the record at offset 41 in partition 3. Which offset should it commit, and why?
2. Auto-commit is on, and the application hands each polled batch to a thread pool and returns to `poll()` at once. What can go wrong on a crash?
3. A classic consumer uses default settings. Is its rebalance eager or cooperative, and why?
4. Name three differences between the classic and the new consumer protocol that an operator would notice.
5. A team adds `group.protocol=consumer` to a consumer that already sets `session.timeout.ms=30000`. What happens?
6. A static member restarts and is back in 20 s. What happens to its partitions during those 20 s, and what changes if it takes 90 s?
7. `kafka-consumer-groups.sh` shows a lag of 2,000,000 records, producers write 5,000 records/s and the group processes 9,000 records/s. How long until it catches up?
8. When would you choose a share group over a consumer group, and what do you give up?

> [!success]- Answers
> 1. Offset 42. The committed offset is the offset of the next record to read, so a restarted consumer starts at 42 and does not process 41 again.
> 2. Auto-commit commits the position inside `poll()`, which may be ahead of what the threads have finished. On a crash, records that were committed but not yet processed are lost. The Javadoc requires all records from a poll to be processed before the next poll for auto-commit to give at-least-once.
> 3. Eager. The default list is `RangeAssignor, CooperativeStickyAssignor`, the client uses the protocol every listed assignor supports, and `RangeAssignor` supports only eager.
> 4. Any three of: the broker computes the assignment (server-side assignors `uniform` and `range`); there is no group-wide barrier and rebalances are always incremental; session timeout and heartbeat interval are broker settings (with per-group overrides) instead of client settings; the client rejects `partition.assignment.strategy`, `session.timeout.ms` and `heartbeat.interval.ms`; client-side assignors are not supported; the minimum session timeout is 45 s by default; the client metrics have no join or sync times.
> 5. The consumer fails to start with a `ConfigException` saying `session.timeout.ms` cannot be set when `group.protocol=CONSUMER`. The session timeout must come from the broker's `group.consumer.session.timeout.ms` or a group config.
> 6. For 20 s its partitions are not processed by anyone and their lag grows; no rebalance happens and it gets the same partitions back. With 90 s it exceeds the 45 s session timeout: the coordinator removes it, the group rebalances, and it rejoins later with another rebalance.
> 7. The net drain rate is 9,000 − 5,000 = 4,000 records/s, so 2,000,000 ÷ 4,000 = 500 s, a little over 8 minutes.
> 8. When records are independent jobs, you need more consumers than partitions, or one bad record must not block others: share groups allow many consumers per partition, per-record acknowledgement and automatic delivery limits. You give up per-partition ordering, offset-based replay in the usual sense, and tooling built around consumer groups (lag exporters, Connect).

**Next:** [[04 - Storage and Retention]]
