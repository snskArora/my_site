#kafka #connect

# Connect Delivery Guarantees

> [!abstract] What you will learn
> - How a source task's offsets travel from `poll()` to the offset topic, which offsets are safe to commit, and when commits happen.
> - Exactly-once source support: the three values of `exactly.once.source.support`, the two-step rolling enablement, transaction boundaries, zombie fencing, the ACLs (access control lists, the broker's permission rules) it needs, what connectors must implement and what it does not cover.
> - How sink tasks commit consumer offsets through `preCommit()` and `flush()`, every `offset.flush.interval.ms`, and why sinks are at-least-once unless the connector does more.
> - The general patterns an exactly-once or idempotent sink uses, which files 12 to 14 refer back to.
> - What happens to records in flight on a crash, a rebalance, a restart and a pod termination, with a failure-point table for each path: what is duplicated and what can be lost.
> - The offsets endpoints of the REST API (the management interface of plain HTTP requests, the protocol web browsers use, that every worker serves) for read, alter and reset, their exact preconditions and errors, and the Strimzi equivalent.
> - What deleting a connector leaves behind, which tombstones it writes, and how to clean up or reuse offsets.

## Summary

Every Connect task must remember how far it got, so that after a restart it carries on instead of starting over. A source task remembers a source offset per source partition, chosen by the connector (a byte position in a file, a log position in a database), and Connect stores it in the offset topic. A sink task remembers an ordinary Kafka consumer offset per topic partition, stored in `__consumer_offsets` under the group `connect-<connector name>`. The terms are defined in [[08 - Connect Architecture]].

By default both paths give at-least-once delivery. Connect writes the data first and the position second, and it never saves a position for data that has not been safely written. A crash between the two replays the data, which means duplicates, but nothing is skipped. Source offsets are saved every `offset.flush.interval.ms` (default 60000 ms), and only for records the Kafka broker has acknowledged. Sink offsets are saved on the same interval, and only after the connector's `preCommit()` (by default `flush()`) has confirmed that the outside system holds the data.

Exactly-once is possible on both sides, but differently. For source connectors, Connect itself can do it since Kafka 3.3: with `exactly.once.source.support=enabled` on every worker, each task writes its records and its source offsets in one Kafka transaction, and old copies of a task are fenced off. Consumers then need `isolation.level=read_committed` to benefit, and the connector must be able to resume exactly from any offset it emitted. For sink connectors there is no framework switch. A sink is exactly-once only if the connector makes its writes idempotent or stores its position in the outside system atomically with the data. The S3 sink's way is in [[13 - The S3 Sink in Depth]]; the general patterns are here.

Two settings decide how much you replay. `offset.flush.interval.ms` sets the normal replay window. `task.shutdown.graceful.timeout.ms` (default 5000 ms for all tasks of a worker together, not each) decides whether a stopping task gets its final commit. A task that does not stop in time is cancelled and skips that commit. Losses, as opposed to duplicates, come from a short list of causes: `errors.tolerance=all`, producer overrides that weaken `acks`, sink connectors that report offsets before the data is durable, retention that deletes data before it is read, and lost or reset offsets.

Offsets can be read at any time with `GET /connectors/{name}/offsets`. They can be changed or reset only while the connector is `STOPPED`, through `PATCH` and `DELETE` on the same path, or with `spec.alterOffsets` and the `strimzi.io/connector-offsets` annotation on Strimzi. Deleting a connector does not delete its offsets: a new connector with the same name resumes from them.

## Terms this file adds

The Kafka terms from [[01 - How Kafka Works]] and the Connect terms from [[08 - Connect Architecture]] keep their meaning. In particular "source offset", "sink offset" and "offset topic" are used exactly as defined in the Connect glossary, and "commit" for a consumer means saving its position, as in [[03 - Consumers and Groups]].

| Term | Meaning in this series |
|---|---|
| At-most-once, at-least-once, exactly-once | A crash can lose records but never repeat them; can repeat but never lose; neither. Defined from the consumer side in [[03 - Consumers and Groups#Delivery guarantees and isolation levels]]. |
| Offset commit, offset flush | Connect's act of saving positions: source offsets to the offset topic, sink offsets to `__consumer_offsets`. The settings call it "flush" (`offset.flush.interval.ms`); the code and logs say "commit". This file says "commit". |
| In-flight record | A record a task has taken in but whose position is not yet committed: for sources, returned by `poll()` but not yet covered by a committed source offset; for sinks, given to `put()` but not yet covered by a committed consumer offset. |
| Acknowledged record | For a source task, a record the broker has confirmed through the producer callback, with the acknowledgement level set by `acks` ([[02 - Producers]]). |
| Committable source offset | Per source partition, the source offset of the latest record such that it and every earlier record from that source partition that was sent have been acknowledged. Only these are written. |
| Exactly-once source support | The framework feature (KIP-618, a Kafka Improvement Proposal, the design document behind a change; shipped in Kafka 3.3) that writes a source task's records and source offsets in one Kafka transaction. Turned on per worker with `exactly.once.source.support`. |
| Transaction boundary | The rule that decides when an exactly-once source task commits its transaction: after every `poll()` batch, on a time interval, or when the connector says so (`transaction.boundary`). |
| Transactional ID | The stable name a transactional producer uses ([[02 - Producers#Choosing a transactional.id]]). Connect derives one per task, `<group.id>-<connector>-<task>`, and one for the Connect leader, `connect-cluster-<group.id>`. |
| Zombie | A task or leader instance the cluster has replaced but which is still running somewhere, for example on a worker that lost its network. The same word as in [[02 - Producers]]. |
| Zombie fencing | Making sure zombies can no longer write. Kafka does it by raising the producer epoch of a transactional ID, so the older instance's writes are rejected. |
| Task generation | One set of task configurations for a connector, written together and closed by a `commit-<name>` record in the config topic. Reconfiguring a connector creates a new generation. |
| Task count record | The `tasks-fencing-<name>` record in the config topic that says how many task producers of the previous generation must be fenced before a new generation starts. |
| `preCommit()` / `flush()` | The two sink task methods Connect calls before committing consumer offsets. `flush()` must make all records given to `put()` durable. `preCommit()` returns the offsets that are safe to commit; by default it calls `flush()` and returns every offset. |
| Tombstone | A record with a key and a null value. In a compacted topic it deletes that key ([[04 - Storage and Retention]]). Connect writes tombstones to its internal topics to forget connectors, statuses and offsets. |
| Idempotent write | A write that has the same effect when repeated, for example an upsert by primary key or an object stored under a name derived from the input. The basis of most exactly-once sinks. |

## Where each position lives

```mermaid
flowchart LR
  subgraph src["Source path"]
    SS["Outside system (database, files)"] --> ST["Source task: poll()"]
    ST --> PR["Task producer"]
    PR --> DT["Data topic"]
    PR -. "after acknowledgement" .-> SO["Source offsets in memory"]
    SO -- "every offset.flush.interval.ms (or in the transaction)" --> OT["Offset topic, key [connector, source partition]"]
  end
  subgraph snk["Sink path"]
    DT2["Data topic"] --> CO["Task consumer, group connect-name"]
    CO --> PUT["Sink task: put()"]
    PUT --> EXT["Outside system (S3, database, index)"]
    PUT -. "every offset.flush.interval.ms: preCommit() then commit" .-> CG["__consumer_offsets, group connect-name"]
  end
```

| | Source connector | Sink connector |
|---|---|---|
| Position | Source offset per source partition, a JSON (a plain-text data format) map chosen by the connector | Kafka offset per topic partition (the next offset to read) |
| Stored in | The offset topic (`offset.storage.topic`), or the connector's own topic (`offsets.storage.topic`) | `__consumer_offsets`, group `connect-<connector name>` by default |
| Written by | The worker (at-least-once) or the task's transactional producer (exactly-once) | The task's consumer, with `commitAsync` normally and `commitSync` on close |
| Read when | A task starts and asks its `OffsetStorageReader` | The consumer is assigned partitions; `SinkTaskContext.offset()` can override |
| Default guarantee | At-least-once | At-least-once |
| Exactly-once | Framework feature, needs connector support | Connector feature only |
| Kept after `DELETE /connectors/{name}` | Yes, until reset or tombstoned | Yes, until the group's offsets expire (`offsets.retention.minutes`, default 7 days after the group is empty) or the group is deleted |
| Change it with | Offsets REST API while `STOPPED` | Offsets REST API while `STOPPED`, or consumer group tools |

Sources: `docs/kafka-connect/user-guide.md` (offsets endpoints, "Exactly-once support"), `docs/kafka-connect/connector-development-guide.md` ("Resuming from Previous Offsets", "Sink Tasks"), `Worker.baseConsumerConfigs` (`group.id`, `auto.offset.reset=earliest`, `enable.auto.commit=false`). Offset expiry is from [[03 - Consumers and Groups#Where committed offsets live]].

## Source offsets: the at-least-once path

This is what happens when `exactly.once.source.support` is `disabled`, the default. The exactly-once path, which replaces parts of it, follows in the next section.

### What a source offset looks like

A source task attaches two small maps to every record it returns from `poll()`: the source partition, which names an input stream, and the source offset, which is the position in that stream just after the record. The developer guide's file example uses `{"filename": "test.txt"}` and `{"position": 30}`. In the offset topic the key is a JSON array of the connector name and the source partition, and the value is the source offset as JSON ([[08 - Connect Architecture#What each topic holds]]). For the file example:

```text
key:   ["file-source",{"filename":"test.txt"}]
value: {"position":30}
```

Three consequences follow from the key format:

- **Offsets belong to a connector name.** Rename a connector and the new name starts with no offsets. Delete and recreate it with the same name and it finds the old ones.
- **Offsets do not belong to a task.** A task finds its position by asking for the source partitions it was given. If the connector splits its work differently after a reconfiguration, each new task still finds the offsets for its source partitions. That is also why a source task must not invent source partitions that another task also writes.
- **Only the latest value per key is kept.** The topic is compacted, so it holds one position per source partition, not a history.

When a task starts, it reads offsets through `context.offsetStorageReader()`. Every read first reads the offset topic to its end, so it sees every committed offset, including ones written by another worker a moment ago (`KafkaOffsetBackingStore.get`, code comment: "it always requires checking end offsets"). What the task does with the offset is up to the connector: "only the connector knows how to seek back to the right position in the input stream" (`connector-development-guide.md`, "Resuming from Previous Offsets").

### The commit cycle, step by step

```mermaid
sequenceDiagram
  participant T as "Task thread"
  participant P as "Task producer"
  participant B as "Brokers"
  participant C as "Offset committer thread (one per worker)"
  participant O as "Offset topic"
  T->>T: "poll() returns records with source offsets"
  T->>T: "transforms, converters"
  T->>P: "send(record)#59; track it as in flight"
  P->>B: "produce (acks=all)"
  B-->>P: "acknowledged"
  P-->>T: "callback: mark record acknowledged"
  T->>T: "next loop: move acknowledged offsets to 'committable'"
  C->>T: "every offset.flush.interval.ms: take committable offsets"
  C->>O: "write latest offset per source partition"
  O-->>C: "acknowledged within offset.flush.timeout.ms"
  C->>T: "call SourceTask.commit()"
```

In detail, from `AbstractWorkerSourceTask.java`, `WorkerSourceTask.java`, `SubmittedRecords.java` and `SourceTaskOffsetCommitter.java`:

1. **Poll and send.** The task thread calls `poll()`, runs each record through the transforms and converters, and hands it to the task's producer. Before sending, the record is added to a queue per source partition, in poll order (`SubmittedRecords.submit`).
2. **Acknowledge.** When the broker confirms the write, the producer callback marks the record acknowledged. Acknowledgements can arrive out of order across Kafka partitions.
3. **Find what is committable.** At the start of each loop iteration the task thread walks each source partition's queue from the head and removes acknowledged records until it finds one that is not acknowledged. The offset of the last removed record is that source partition's committable offset (`SubmittedRecords.committableOffsets`). A record still waiting for its acknowledgement holds back every later record of the same source partition, but not other source partitions.
4. **Commit on a timer.** A single-threaded scheduler per worker runs each source task's commit every `offset.flush.interval.ms`, measured from the end of the previous run (`scheduleWithFixedDelay`). It takes the committable offsets, writes one record per source partition to the offset topic and waits up to `offset.flush.timeout.ms` for the broker to acknowledge them (`WorkerSourceTask.commitOffsets`).
5. **Tell the connector.** After a successful write the worker calls the task's `commit()` hook, and it has already called `commitRecord()` for each acknowledged record. Connectors for systems with acknowledgements, such as message queues, use these to acknowledge messages in the outside system; Connect itself does not need them (`connector-development-guide.md`, "Task Example - Source Task").

If the write times out or fails, the offsets are kept and retried at the next interval with any newer ones: "will try again on next flush interval with latest offsets" (log text in `WorkerSourceTask.commitOffsets`). A failed commit never moves a position backwards and never skips one; it only widens the replay window.

> [!tip] One commit thread serves every source task on a worker
> The scheduler that runs source offset commits has one thread per worker (`SourceTaskOffsetCommitter`, `newSingleThreadScheduledExecutor`). A commit that waits the full `offset.flush.timeout.ms` delays the commits of every other source task on that worker. Slow offset-topic writes therefore widen the replay window of all of them. Watch `offset-commit-max-time-ms` per task.

### Which offsets are committable: an example

> [!info] Illustrative. Built from the queue logic in `SubmittedRecords.committableOffsets`.

A task reads two tables. `poll()` returned five records in this order:

| Order | Source partition | Source offset | Acknowledged by broker? |
|---|---|---|---|
| 1 | `{"table":"orders"}` | `{"lsn":101}` | yes |
| 2 | `{"table":"orders"}` | `{"lsn":102}` | no (still in the producer) |
| 3 | `{"table":"orders"}` | `{"lsn":103}` | yes |
| 4 | `{"table":"customers"}` | `{"lsn":7}` | yes |
| 5 | `{"table":"customers"}` | `{"lsn":8}` | yes |

Committable now: `orders` → `{"lsn":101}` (record 2 blocks 103), `customers` → `{"lsn":8}`. If the worker crashes now and the task restarts, it resumes `orders` after 101 and re-sends 102 and 103. Record 103 was already written, so it is duplicated. Nothing is lost.

### When source offsets are committed

| Moment | What happens | Code |
|---|---|---|
| Every `offset.flush.interval.ms` (60 s) | Committable offsets are written, as above | `SourceTaskOffsetCommitter.schedule` |
| Orderly stop: revocation in a rebalance, task or connector restart, reconfiguration, `PUT /stop`, worker shutdown (pausing is not a stop; the timer keeps committing) | The task stops polling, waits up to `offset.flush.timeout.ms` for all in-flight records to be acknowledged, then commits once more | `WorkerSourceTask.finalOffsetCommit` |
| Task fails with an exception | The same final commit is attempted for records already acknowledged; the periodic committer stops committing for a failed task | `AbstractWorkerSourceTask.execute`, `WorkerSourceTask.shouldCommitOffsets` |
| Task did not stop within `task.shutdown.graceful.timeout.ms` | The task is cancelled. Its producer is closed and the final commit is skipped ("Skipping final offset commit as task has been cancelled", DEBUG) | `Worker.awaitStopTask`, `AbstractWorkerSourceTask.execute` |
| Worker process killed (OOM kill, that is killed by the kernel for exceeding its memory limit; node loss) | Nothing more is committed | |

`task.shutdown.graceful.timeout.ms` is documented as "the total amount of time, not per task. All task have shutdown triggered, then they are waited on sequentially" (`WorkerConfig.java`, the source of the configuration reference). A worker that stops 30 tasks in a rebalance or at shutdown has 5 seconds for all of them; the later tasks get what is left, possibly nothing.

### What the producer contributes

The task producer is configured by Connect, not by the producer defaults: `acks=all`, `max.in.flight.requests.per.connection=1`, effectively unlimited `delivery.timeout.ms` and `max.block.ms`, and idempotence off ([[02 - Producers#What Connect's source producers use]]). So a record is acknowledged only when every in-sync replica has it, and the producer retries practically forever instead of giving up. With idempotence off a retry after a lost response can still write a record twice; that is a second, smaller source of duplicates on top of the replay window.

These values can be replaced with worker `producer.*` settings or connector `producer.override.*` settings. The code comment in `Worker.baseProducerConfigs` warns that overriding them "may compromise the delivery guarantees of Kafka Connect". Lowering `acks` lets a broker failure lose acknowledged records whose offsets are then committed, which is permanent loss. Setting a finite `delivery.timeout.ms` turns a long broker outage into a failed send, which fails the task (or skips the record, see the next warning).

> [!warning] `errors.tolerance=all` also skips records Kafka rejected
> The Connect docs describe `errors.tolerance=all` as skipping records that fail "during conversion or within transformations". In 4.3.2 a source task (without exactly-once support) with `errors.tolerance=all` also skips a record whose asynchronous send to Kafka failed, for example because it was too large or the topic was not writable, and commits its source offset as if it had been written. The record is gone; only an error log line and the error metrics record it. With the default `errors.tolerance=none` the task fails instead. See [Where documentation and code differ](#where-documentation-and-code-differ). Error handling in general is in [[09 - Connect Data Handling]].

Records that a transform drops on purpose (for example with a filter) are not sent, and Connect does not track an offset for them. Their position is committed only when a later record of the same source partition is acknowledged, so a stream where every record is filtered keeps re-reading from its last committed position after each restart. That repeats work but loses nothing.

### Settings for the at-least-once source path

| Setting (worker) | Default | When to change | Risk |
|---|---|---|---|
| `offset.flush.interval.ms` | 60000 | Lower (for example 10000) when duplicates after a crash are expensive downstream. **Rule of thumb**: the replay window after a crash is about this interval plus one commit, so it scales linearly. Test by killing a worker pod in staging and counting duplicates. | Lower: more writes to the offset topic (one record per source partition per task per interval) and more `commit()` calls into the connector. Applies to sink tasks too. |
| `offset.flush.timeout.ms` | 5000 | Raise if logs show "Timed out waiting to flush offsets to storage". | Higher: one slow commit delays every other source task's commit on that worker. Has no effect with exactly-once support (`WorkerConfig.java`). |
| `task.shutdown.graceful.timeout.ms` | 5000 (total per worker stop) | Raise when workers run many tasks or tasks that take long to stop, so tasks get their final commit. | Higher: rebalances and pod shutdowns take longer; keep it below `rebalance.timeout.ms` (60000) and the pod's termination grace period. |

## Exactly-once source support

### What it changes

With exactly-once source support on, a source task no longer writes records first and offsets later. It writes both in one Kafka transaction, using a transactional producer ([[02 - Producers#Transactions and exactly-once]]). The worker setting's own description: "Whether to enable exactly-once support for source connectors in the cluster by using transactions to write source records and their source offsets, and by proactively fencing out old task generations before bringing up new ones" (`DistributedConfig.java`, the source of the configuration reference).

```mermaid
sequenceDiagram
  participant T as "Source task (transactional producer)"
  participant TC as "Transaction coordinator"
  participant D as "Data topic partitions"
  participant O as "Offset topic partition"
  T->>TC: "initTransactions(): fence older instance of this task ID"
  T->>T: "poll() returns a batch"
  T->>D: "send records (transaction open)"
  T->>O: "send source offsets for those records (same transaction)"
  T->>TC: "commitTransaction()"
  TC->>D: "COMMIT markers"
  TC->>O: "COMMIT markers"
  Note over D,O: "read_committed readers see records and offsets together, or neither"
```

The result, for consumers that read with `isolation.level=read_committed`:

- A record and its source offset become visible together. If the task dies before the commit, the transaction is aborted (by the next instance's `initTransactions()`, or by the coordinator after `transaction.timeout.ms`), the records are never seen by `read_committed` consumers, and the offsets are never seen by the restarted task, which reads its offsets with `read_committed` too (`Worker.exactlyOnceSourceOffsetsConsumerConfigs`). It re-reads the same data and writes it again, once.
- A zombie copy of a task cannot add records after its replacement started, because its producer epoch is fenced.

What changes in the worker, from `Worker.java`, `ExactlyOnceWorkerSourceTask.java` and `DistributedHerder.java`:

| Area | At-least-once (default) | Exactly-once source support |
|---|---|---|
| Who writes source offsets | The worker's offset-topic producer, on a timer | The task's own transactional producer, inside each transaction |
| When offsets are written | Every `offset.flush.interval.ms` | At each transaction boundary |
| Periodic committer thread | Yes | Not created |
| `offset.flush.timeout.ms` | Applies | "has no effect" (`WorkerConfig.java`) |
| Task producer | Idempotence off, no transactional ID | Idempotence on, `transactional.id=<group.id>-<connector>-<task>`; both are forced and a conflicting user value is replaced with a warning |
| Async send failure with `errors.tolerance=all` | Record skipped, offset committed | Surfaces when the transaction commits; the task fails and the transaction is aborted |
| Final commit when the task fails | Attempted | Skipped: "Skipping final offset commit as task has failed" |
| Pause | Task stops polling | Same, and the open transaction is committed first |
| Task start | Immediate | Leader fences the previous generation if needed, then `initTransactions()`, then the worker checks the task is still current |
| Config topic writes by the Connect leader | Plain producer | Transactional producer, ID `connect-cluster-<group.id>` (also in `preparing`) |
| Config topic reads by workers | `read_uncommitted` | `read_committed` |

### The worker setting: three values

`exactly.once.source.support` is a distributed-worker setting with the values `disabled` (default), `preparing` and `enabled` (`DistributedConfig.ExactlyOnceSourceSupport`).

| Value | Source tasks | Connect leader's config-topic writes | Use |
|---|---|---|---|
| `disabled` | At-least-once path | Plain producer | Default |
| `preparing` | At-least-once path | Transactional producer with ID `connect-cluster-<group.id>`, so a zombie leader cannot write configurations after a new leader took over (`DistributedConfig.transactionalLeaderEnabled`, code comment) | Intermediate step on an existing cluster |
| `enabled` | Exactly-once path for every source connector on the cluster | Transactional producer as above | Target state |

The procedure is documented: "For new Connect clusters, set the `exactly.once.source.support` property to `enabled` in the worker config for each node in the cluster. For existing clusters, two rolling upgrades are necessary. During the first upgrade, the `exactly.once.source.support` property should be set to `preparing`, and during the second, it should be set to `enabled`" (`user-guide.md`, "Worker configuration"). The setting's reference text says the same, adding "A rolling upgrade may be used for both changes".

The reason for the middle step follows from the table: by the time any worker runs exactly-once tasks, every worker that could become Connect leader already writes the config topic with a fencable, transactional producer. Skipping `preparing` on a running cluster would let old-mode and new-mode workers, and old-mode leaders, coexist during the roll.

Rolling steps for an existing cluster (on Strimzi, each `spec.config` change rolls the Connect pods because the configuration hash on the pod template changes):

1. Check the prerequisites below: brokers with transactions working, the transaction state topic healthy, ACLs in place, every worker able to reach the leader's REST address.
2. Set `exactly.once.source.support=preparing` on every worker. Wait until all pods have restarted and every connector is `RUNNING`.
3. Set `exactly.once.source.support=enabled` on every worker. Wait for the second roll.
4. For each source connector that should refuse to run without exactly-once, set `exactly.once.support=required` (next section).
5. Switch downstream consumers of those topics, including sink connectors, to `isolation.level=read_committed`.

Exactly-once source support needs distributed mode: "standalone Connect workers cannot provide exactly-once semantics" (`user-guide.md`).

> [!question] Verify against current documentation
> The 4.3 docs do not describe turning exactly-once source support off again. From the code, after a change back to `disabled`: a connector with its own offsets topic reads it with `isolation.level=read_committed` by default (`Worker.regularSourceOffsetsConsumerConfigs`), but the worker's shared offset topic is read with the consumer default, `read_uncommitted`, unless the worker configuration sets `isolation.level` itself (`KafkaOffsetBackingStore.configure` copies the unprefixed worker settings and forces `read_committed` only while exactly-once is enabled). A task could then pick up a source offset from an aborted transaction and skip the records that transaction never delivered. Do not switch it off on a running cluster without testing the exact procedure in staging.

### The connector settings

| Setting (source connector) | Values and default | What it does |
|---|---|---|
| `exactly.once.support` | `requested` (default), `required` | `required` "forces a preflight check for the connector to ensure that it can provide exactly-once semantics with the given configuration". Creating or validating the connector fails if the worker doing the check does not have exactly-once enabled ("This worker does not have exactly-once source support enabled."), if the connector returns `UNSUPPORTED`, or if it does not implement the check at all. `requested` skips the check. |
| `transaction.boundary` | `poll` (default), `interval`, `connector` | When the task's transaction is committed. Next section. |
| `transaction.boundary.interval.ms` | unset; then the worker's `offset.flush.interval.ms` | Only for `interval`: how long a transaction may collect records. Must be ≥ 0. |
| `offsets.storage.topic` | unset; then the worker's offset topic | A separate offset topic for this connector. "Only applicable in distributed mode." Created if it does not exist, on the Kafka cluster the connector's producer writes to. |

Defaults and texts from `SourceConnectorConfig.java`, which generates the source connector configuration reference.

> [!warning] `requested` does not mean "only if supported"
> On a worker with `exactly.once.source.support=enabled`, every source connector runs on the transactional path, whatever `exactly.once.support` says (`DistributedHerder.startTask`). A connector that cannot resume exactly from its offsets still gets transactions, but not exactly-once results. `exactly.once.support=required` is the only way to make Connect refuse a connector that does not declare support. Use it for every connector you count on.

### Transaction boundaries

| `transaction.boundary` | When a transaction commits | Good for | Watch out for |
|---|---|---|---|
| `poll` (default) | After each `poll()` batch has been handed to the producer, and on stop or pause | Most connectors. Debezium's docs require it for their connectors ([[12 - Change Data Capture with Debezium]]). | A connector whose `poll()` returns few records makes many small transactions, each adding a commit marker to every partition it touched and a write to the offset topic. Check `transaction-size-avg`. |
| `interval` | After a batch, once `transaction.boundary.interval.ms` has passed since the last commit; and on stop or pause | Fewer, larger transactions | `read_committed` consumers see nothing until the commit, so end-to-end latency rises by up to the interval. The interval must stay well below the task producer's `transaction.timeout.ms` (default 60000), or the transaction expires and the task fails. |
| `connector` | When the task calls `TransactionContext.commitTransaction()` (or `commitTransaction(record)`) | Units the outside system defines, such as all records from one file; sources that cannot give every record a unique offset | Only connectors whose `canDefineTransactionBoundaries()` returns `SUPPORTED`; otherwise validation fails. If the connector aborts a transaction, its records are dropped but the offsets are still committed, "so that the task doesn't see the same records all over again" (code comment). On stop, an open transaction is committed only if the connector has asked for a commit; otherwise it is never committed, and is aborted when the task's next instance starts or the transaction times out. |

Sources: `connector-development-guide.md`, "Defining transaction boundaries"; `ExactlyOnceWorkerSourceTask.buildTransactionManager`.

When a transaction outlives its timeout, the task fails with a message that lists the remedies: "The task ... was unable to finish writing records to Kafka before its producer transaction expired. ... tune the connector's producer configuration for higher throughput, increase the transaction timeout for the connector's producers, decrease the offset commit interval (if using interval-based transaction boundaries), or use the 'poll' transaction boundary" (`ExactlyOnceWorkerSourceTask.wrapTransactionTimeoutError`). Raising the timeout means setting `transaction.timeout.ms` for the task producer (`producer.override.transaction.timeout.ms` on the connector, or `producer.transaction.timeout.ms` on the worker). It is capped by the broker's `transaction.max.timeout.ms` (default 900000, 15 minutes), and a long open transaction holds back every `read_committed` reader of the partitions it touched ([[02 - Producers#What consumers see]]).

### Transactional IDs and zombie fencing

```mermaid
flowchart TD
  A["Connector reconfigured: generation N+1 with K tasks"] --> B{"Task count record exists for generation N?"}
  B -- "no (first start with exactly-once)" --> W["Leader writes task count record K"]
  B -- "yes, M tasks" --> C{"M = 1 and K = 1?"}
  C -- "yes" --> W
  C -- "no" --> F["Leader fences transactional IDs group-connector-0 .. M-1 with Admin fenceProducers"]
  F --> W
  W --> S["Each new task: initTransactions() bumps its own ID's epoch"]
  S --> V["Worker checks the task's generation is still current, then starts it"]
```

Each task's producer uses the transactional ID `<group.id>-<connector>-<task number>` (`Worker.taskTransactionalId`). Starting a task with the same number automatically fences its previous instance. That is not enough when a connector is reconfigured: if the old generation had four tasks and the new one two, nothing would ever fence the old tasks 2 and 3. So before any task of a new generation starts, the Connect leader fences every transactional ID of the previous generation, whose size it reads from the `tasks-fencing-<connector>` record in the config topic, and then writes a new task count record (`DistributedHerder.doFenceZombieSourceTasks`). It skips the fencing round when there is no task count record yet, or when both generations have exactly one task.

Practical consequences:

- **Task start needs the leader.** A worker that starts an exactly-once task asks the leader to fence, forwarding a signed request to the leader's internal `PUT /connectors/{name}/fence` endpoint if it is not the leader itself. If the leader cannot be reached, the task fails with "Failed to perform round of zombie fencing". REST connectivity between Connect pods ([[08 - Connect Architecture#What the Connect leader does]]) becomes a requirement for data flow, not only for management.
- **Fencing uses the connector's admin client** (`Worker.fenceZombies`, client ID `connector-worker-adminclient-<connector>`), with any `admin.override.*` credentials of the connector. That principal needs `Write` on the task transactional IDs.
- **`group.id` is part of every transactional ID.** Two Connect clusters with different `group.id` values never fence each other's tasks, even for connectors with the same name. Changing a cluster's `group.id` creates a new Connect cluster ([[08 - Connect Architecture]]); it would also orphan the old transactional IDs, which the brokers expire after `transactional.id.expiration.ms` (7 days by default, [[02 - Producers]]).

### Offset topics under exactly-once

Records and offsets can share a transaction only if they go to the same Kafka cluster through the same producer. So with exactly-once on, each source connector has a connector-level offset store written by its tasks' producers (`Worker.offsetStoreForExactlyOnceSourceTask`):

| Connector config | Primary offset store (in the transaction) | Secondary store |
|---|---|---|
| No `offsets.storage.topic`, producer writes to the worker's Kafka cluster | The worker's offset topic, written by the task producer | None |
| `offsets.storage.topic` set to another topic | That topic | The worker's offset topic |
| Producer overridden to another Kafka cluster (`producer.override.bootstrap.servers`) | A connector-specific offset topic on that cluster (named by `offsets.storage.topic`, or the worker topic's name if unset) | The worker's offset topic |

With a secondary store, reads take the primary's value and fall back to the secondary for source partitions the primary does not have, which lets an existing connector keep its old offsets after moving to its own topic. Writes go to the primary first; the copy to the secondary happens afterwards and its failures are only logged, except for tombstones (see [Tombstones in the offset topics](#tombstones-in-the-offset-topics)) (`ConnectorOffsetBackingStore.java`, class and `set` comments). The worker decides "same cluster" by comparing bootstrap server lists, so an override that lists different addresses for the same cluster is treated as a different cluster (`Worker.sameOffsetTopicAsWorker`, code comment).

A task may not produce records to its own offsets topic while exactly-once is on: "Source tasks may not produce to their own offsets topics when exactly-once support is enabled". The code comment explains the deadlock it prevents.

### ACLs

From `user-guide.md`, "ACL requirements". The worker principal needs, in addition to the usual Connect ACLs ([[11 - Running Connect]]):

| Operation | Resource | Name | When |
|---|---|---|---|
| Write | TransactionalId | `connect-cluster-<group.id>` | `preparing` or `enabled` |
| Describe | TransactionalId | `connect-cluster-<group.id>` | `preparing` or `enabled` |
| IdempotentWrite | Cluster | the Kafka cluster ID | Only for brokers older than 2.8: "deprecated as of 2.8" |

Each source connector's principal needs:

| Operation | Resource | Name | When |
|---|---|---|---|
| Write | Topic | destination topics | Always |
| Create | Topic | destination topics | Only if `topic.creation.enable` is `true` and the topics do not exist |
| Describe | Topic | the connector's offsets topic (`offsets.storage.topic` of the connector, else of the worker) | Exactly-once enabled |
| Write | TransactionalId | `<group.id>-<connector>-<task>` for every task | Exactly-once enabled |
| Describe | TransactionalId | `<group.id>-<connector>-<task>` for every task | Exactly-once enabled |

The docs allow a prefix ACL `<group.id>-<connector>` "if there is no risk of conflict with other transactional IDs". The risk is real: the prefix for connector `pg` also matches connector `pg-orders`, whose IDs start `<group.id>-pg-orders-`.

On Strimzi the connector principal is usually the same `KafkaUser` as the worker, because task clients inherit the worker's `producer.*` and `consumer.*` security settings. It differs only when a connector overrides credentials.

> [!warning] Overridden connector credentials need more than the docs' table
> With exactly-once on, the task's own producer writes the offsets topic and the task's own consumer reads it (`Worker.offsetStoreForExactlyOnceSourceTask`). A connector principal with only the documented `Describe` on that topic fails with authorization errors. Grant it `Read` and `Write` too (and `Create` for a new connector-specific offsets topic). See [Where documentation and code differ](#where-documentation-and-code-differ).

### What connectors must implement

The developer guide sets the bar: a connector "must be able to provide meaningful source offsets for each record that it emits, and resume consumption from the external system at the exact position corresponding to any of those offsets without dropping or duplicating messages" (`connector-development-guide.md`, "Supporting exactly-once"). In API terms (`SourceConnector.java`):

| Method | Needed for | Default |
|---|---|---|
| Offsets on every `SourceRecord`, and seeking to them on start | The guarantee itself | Up to the connector |
| `exactlyOnceSupport(config)` returning `SUPPORTED` or `UNSUPPORTED` | `exactly.once.support=required` | Returns `null`, which `required` treats as "does not implement the API required for preflight validation" |
| `canDefineTransactionBoundaries(config)` and use of `context.transactionContext()` | `transaction.boundary=connector` | `UNSUPPORTED`; the context is `null` unless the user chose `connector` |
| `alterOffsets(config, offsets)` | Validating or propagating REST offset changes | Returns `false`: the change is applied to Connect's offsets only |

Which real connectors qualify is a per-connector fact. Debezium's documentation lists its MariaDB, MongoDB, MySQL, Oracle, PostgreSQL and SQL Server connectors as supporting it, with `exactly.once.support=required` and `transaction.boundary=poll` (`debezium/documentation/modules/ROOT/pages/configuration/eos.adoc`); details in [[12 - Change Data Capture with Debezium]]. Other source connectors are covered in [[14 - Other Common Connectors]].

### What exactly-once source support does not cover

- **Sink connectors.** It is a source-side feature only. Sinks are covered below.
- **Consumers that read uncommitted data.** `isolation.level` defaults to `read_uncommitted` for every consumer, including Connect's own sink tasks. Such consumers see records from aborted transactions, which after a task crash are exactly the records that will be written again: duplicates.
- **Connectors that cannot resume exactly.** Transactions make the Kafka side atomic; they cannot repair a source whose offsets are approximate.
- **Effects outside Kafka.** Calls the connector makes to the source system, including the `commit()` and `commitRecord()` acknowledgements, which run after the transaction commits, and side effects of converters such as schema registrations, are not part of the transaction.
- **Records skipped on purpose.** Records dropped by transforms or by `errors.tolerance=all` during conversion are still skipped.
- **Data the source system no longer has.** If the task is down longer than the source keeps its change log, the gap is permanent ([[12 - Change Data Capture with Debezium]]).
- **The secondary offset store.** Copies to the worker's offset topic when a connector has its own are not transactional.
- **Standalone mode.**
- **Kafka transaction bugs.** Debezium's page cautions that open Apache Kafka issues in the transaction protocol "may have impact also on the correctness of Kafka Connect exactly-once delivery" and names KAFKA-17734, KAFKA-17754 and KAFKA-17582 (`eos.adoc`, "Known issues and considerations"). Their status was not checked for this file.

> [!question] Verify against current documentation
> Whether the Kafka issues Debezium cites are fixed in 4.3.2 was not verified. Check the Apache Kafka issue tracker before treating exactly-once results as guaranteed for critical data, and keep downstream deduplication where duplicates are costly.

### Costs to plan for

- **Transaction state load.** Every source task holds a transactional producer and commits at every boundary. The brokers' `__transaction_state` topic needs its default replication factor of 3 ([[02 - Producers#The pieces]]).
- **Latency for readers.** `read_committed` readers see a transaction's records only after it commits: up to one `poll()` cycle with `poll`, up to the interval with `interval`.
- **Slower task starts.** Fencing, `initTransactions()` and reading offsets with `read_committed` happen before the first `poll()`.
- **More moving parts at startup.** Task start depends on the leader's REST endpoint and on the connector principal's transactional-ID ACLs.

## Sink offsets: how sink tasks commit

### The contract between Connect and the connector

A sink task's position is its consumer group's committed offsets, so committing is a consumer commit ([[03 - Consumers and Groups#Offsets and commits]]). What Connect adds is a rule about when an offset may be committed. The `SinkTask` API states it: `put()` "should either write them to the downstream system or batch them for later writing. If this method returns before the records are written to the downstream system, the task must implement `flush(Map)` or `preCommit(Map)` to ensure that offsets are only committed for records that have been written to the downstream system (hence avoiding data loss during failures)" (`connect/api/.../sink/SinkTask.java`).

| Method | Called | Contract (javadoc and developer guide) |
|---|---|---|
| `put(records)` | For every batch the consumer returns, after conversion and transforms | Write or buffer. May throw `RetriableException` to have the same batch delivered again. |
| `flush(currentOffsets)` | From the default `preCommit()` | "should push any outstanding data to the destination system and then block until the write has been acknowledged" (`connector-development-guide.md`, "Sink Tasks") |
| `preCommit(currentOffsets)` | Before every commit | Returns "a map of offsets by topic-partition that are safe to commit", or an empty map "if Connect-managed offset commit is not desired". Default: call `flush()`, return everything. |
| `open(partitions)` | After partitions are assigned, before fetching | Create writers; may call `context.offset(...)` to seek. |
| `close(partitions)` | Before partitions are taken away | Close writers. "Any errors raised from this method will cause the task to stop." |

`currentOffsets` holds, per partition, the next offset after the last record handed to a `put()` that returned normally. The offsets are the original Kafka coordinates, before any transform changed the topic or partition. Connectors that buffer, like the S3 sink, override `preCommit()` to return only the offsets of data that is already durable in the outside system ([[13 - The S3 Sink in Depth]]).

### The commit cycle

```mermaid
sequenceDiagram
  participant C as "Task consumer"
  participant W as "Sink task thread"
  participant T as "Connector's SinkTask"
  participant G as "Group coordinator (__consumer_offsets)"
  loop until next commit is due
    W->>C: "poll(time until next commit)"
    C-->>W: "records"
    W->>W: "convert, transform"
    W->>T: "put(records)"
    W->>W: "currentOffsets = last put offset + 1"
  end
  W->>W: "wait for pending dead letter queue writes"
  W->>T: "preCommit(currentOffsets)"
  T->>T: "default: flush(), block until durable"
  T-->>W: "offsets safe to commit"
  W->>W: "drop offsets ahead of what was consumed, or for partitions not assigned"
  W->>G: "commitAsync(offsets)"
  G-->>W: "committed (callback)"
```

From `WorkerSinkTask.iteration`, `commitOffsets` and `onCommitCompleted`:

1. **Everything runs on the task thread.** The task's loop polls the consumer with a timeout that ends when the next commit is due, so commits happen roughly every `offset.flush.interval.ms` (default 60000) after the previous one. A `put()` or `flush()` that blocks also blocks commits and polling.
2. **Dead letter queue first.** If a dead letter queue (DLQ) is configured, Connect waits until the failed records sent to it are written before it commits past them ([[09 - Connect Data Handling]]).
3. **Ask the connector.** `preCommit()` is called with a copy of `currentOffsets`. If it throws, Connect logs "Offset commit failed, rewinding to last committed offsets", seeks the consumer back to the last committed offsets and delivers those records to `put()` again.
4. **Sanitise the answer.** An empty map means "do not commit". Offsets beyond what was consumed are ignored with the warning "Ignoring invalid task provided offset ... not yet consumed". Offsets for partitions the task does not own are ignored too. If nothing changed since the last commit, nothing is sent.
5. **Commit.** Normally with `commitAsync()`; when partitions are being closed, with `commitSync()`. A commit that has not completed within `offset.flush.timeout.ms` is logged as "Commit of offsets timed out" and counted as failed, so the next one can start; a late answer to an older commit is ignored by sequence number and counted in `offset-commit-skip-total`.

A connector can ask for an early commit with `context.requestCommit()`, which "is only a hint to the runtime" (`SinkTaskContext.java`). Connect also requests one when the connector is paused.

### When sink offsets are committed

| Moment | What Connect does | Code |
|---|---|---|
| Every `offset.flush.interval.ms` | `preCommit()`, then `commitAsync()` | `WorkerSinkTask.iteration` |
| Connector asked with `requestCommit()`, or connector paused | Same, at the next loop | same |
| Partitions revoked in a consumer group rebalance | `preCommit()`, `close(partitions)`, `commitSync()` | `HandleRebalance.onPartitionsRevoked`, `closePartitions` |
| Partitions lost (this consumer's session timed out) | `close(partitions)` only, no commit | `HandleRebalance.onPartitionsLost` |
| Task stops in an orderly way (worker rebalance, restart, reconfiguration, `PUT /stop`, shutdown) | For all partitions: `preCommit()`, `close()`, `commitSync()` | `WorkerSinkTask.execute`, `closeAllPartitions` |
| Task fails (for example `put()` threw a non-retriable exception) | The same closing commit runs, for offsets up to the last `put()` that succeeded | same |
| Task cancelled after `task.shutdown.graceful.timeout.ms` | Commit skipped: "Skipping final offset commit as task has been cancelled" | `WorkerSinkTask.doCommit` |

> [!warning] The sink group override is `consumer.override.group.id`
> The ACL table in the docs spells the connector setting `consumer.overrides.group.id`. The prefix Connect recognises is `consumer.override.`, so a setting spelled as in the docs is not applied: the group stays `connect-<name>`, and ACLs granted for the intended group do not match. See [Where documentation and code differ](#where-documentation-and-code-differ).

Where a sink starts reading: from the group's committed offset for each partition, or, for partitions without one, from `auto.offset.reset`, which Connect sets to `earliest` for sink consumers (`Worker.baseConsumerConfigs`). A new sink connector therefore reads its topics from the oldest retained record, unless the connector seeks elsewhere in `open()`.

### Settings for the sink path

| Setting | Default | When to change | Risk |
|---|---|---|---|
| `offset.flush.interval.ms` (worker) | 60000 | Lower to shrink the replay window for connectors whose `preCommit()` returns everything after `flush()`. For connectors that decide durability themselves (S3), their own rotation settings matter more ([[13 - The S3 Sink in Depth]]). | Lower: more `flush()` calls; for connectors that write a file or batch per flush, smaller outputs. Also changes source tasks on the same worker. |
| `offset.flush.timeout.ms` (worker) | 5000 | Raise if logs show "Commit of offsets timed out" and the group coordinator is merely slow. | Does not limit how long `flush()` may take (see the differences table). |
| `consumer.max.poll.interval.ms` (worker `consumer.` prefix, or `consumer.override.` per connector) | 300000 | Raise when `put()` plus `flush()` can take longer than 5 minutes. | If exceeded, the consumer leaves its group, its partitions move to other tasks without a commit, and everything since the last commit is replayed ([[03 - Consumers and Groups#Poll loop timeouts]]). |
| `consumer.isolation.level` / `consumer.override.isolation.level` | `read_uncommitted` | Set to `read_committed` for sinks that read topics written by exactly-once sources or other transactional producers. Documented: `user-guide.md`, "Sink connectors". | None for non-transactional topics. With it, an open transaction upstream holds the sink back. |
| `task.shutdown.graceful.timeout.ms` (worker) | 5000, total | Raise for workers with many sink tasks or slow `flush()`. | Longer rebalances and shutdowns. |

## At-least-once versus exactly-once sinks

### Why sinks are at-least-once by default

The framework commits only what `preCommit()` returns, after the connector says it is durable. A crash after the outside system has the data but before the consumer commit is recorded makes the next owner of the partition deliver those records again. Connect cannot close that gap alone, because the outside system and `__consumer_offsets` cannot be updated atomically. The Kafka docs say it in general terms: writing to other systems "generally requires cooperation with such systems" ([[02 - Producers#What a transaction gives you]]). The Connect docs say it for sinks: exactly-once is possible "if a sink connector supports exactly-once semantics" (`user-guide.md`, "Exactly-once support").

### General patterns for exactly-once or effectively-once sinks

Files 12 to 14 refer to these patterns by letter. "Effectively-once" means duplicates may be delivered to the connector, but the outside system ends up as if each record arrived once.

| Pattern | How it works | Needs | Typical connectors |
|---|---|---|---|
| A. Idempotent write by key | Each record becomes an upsert or overwrite keyed by its own key (a primary key, a document ID). A replayed record rewrites the same row with the same value. | A stable key per record; the destination keeps only the latest state per key; per-key order, which Kafka keeps within a partition | JDBC sink in upsert mode, search index sinks with document IDs ([[14 - Other Common Connectors]]) |
| B. Deterministic output units | Records are grouped into output units (files, objects, batches) whose name and contents are a pure function of the Kafka coordinates, for example topic, partition and first offset. A replay rewrites the same unit with the same contents instead of creating a new one. | Unit boundaries that do not depend on wall-clock time or arrival speed, so a replay cuts the same units; an overwrite that replaces a unit atomically | Object store sinks ([[13 - The S3 Sink in Depth]]) |
| C. Offsets stored with the data | The connector writes the data and the last offset it covers in one atomic step in the destination (a database transaction, an atomic rename). In `open()` it reads the stored offset and calls `context.offset(partition, offset)` so the consumer starts there; Kafka's committed offset is only a hint. The developer guide describes this for HDFS ("use atomic move operations to make sure the `flush()` operation atomically commits the data and offsets"). | A destination with transactions or atomic publish | Database sinks that support it, HDFS-style file sinks |
| D. Downstream deduplication | Each record carries a unique ID (its topic, partition and offset, or a business ID), and readers or a later job drop repeats. | A unique ID that survives transforms; readers that deduplicate | Any sink, as a safety net |

Whatever the pattern, two more conditions apply:

- **Read only committed input.** If the input topic is written with transactions, set `isolation.level=read_committed` for the sink's consumer, or aborted records are written to the destination.
- **Assume a zombie can write.** Connect fences source tasks but not sink tasks. A sink task on a worker that lost contact with Kafka may still finish a `put()` or `flush()` after its partitions have moved to another task: the worker stops its tasks only after losing the coordinator for `heartbeat.interval.ms` ([[08 - Connect Architecture#Joining the group]]), and the consumer's own commit is then rejected, but the outside write has happened. Pattern B tolerates this if both writers produce identical units; pattern C can tolerate it if the destination's atomic step checks that the stored offset is older than the one being written. **Rule of thumb** derived from the hand-over rule in [[03 - Consumers and Groups#The hand-over rule]]; test it by pausing a worker's network in staging while it writes.

### A checklist for judging a sink connector

When reading a sink connector's documentation (files 13 and 14 do this for the common ones), look for answers to:

1. Does `put()` write synchronously, or buffer? If it buffers, does it override `preCommit()` or `flush()` so offsets are committed only for durable data?
2. Which pattern (A to D) does it use, and under which settings? Exactly-once claims are usually conditional on specific settings.
3. Does it store offsets in the destination and seek on `open()`? Then Connect's committed offsets, and the offsets REST API, are only part of its state.
4. What does it do on `RetriableException`, and does it set `context.timeout()` to back off?
5. Is a partial write possible (half a batch in a database without a transaction, half a file)? What does a replay do to it?

## Crash, rebalance and restart: what happens to records in flight

### Orderly stops and the time budget

Most events stop tasks in an orderly way: a worker rebalance that revokes them, a restart through the REST API or Strimzi's auto-restart, a configuration change, `PUT /stop`, and a pod's graceful shutdown. In all of them the worker asks each task to stop, then waits up to `task.shutdown.graceful.timeout.ms` for all of them together, and cancels any task still running (`Worker.stopAndAwaitTasks`, `awaitStopTasks`; log line "Graceful stop of task ... failed."). A task that stops in time gets its final commit; a cancelled one does not.

On Kubernetes several limits are nested, and the inner ones must fit inside the outer ones:

| Limit | Default | What happens when it runs out |
|---|---|---|
| Pod `terminationGracePeriodSeconds` (Strimzi `template.pod`) | 30 s (Strimzi API reference, `PodTemplate`) | The kubelet kills the JVM (Java virtual machine, the worker process): no more commits of any kind. |
| `rebalance.timeout.ms` (worker) | 60000 | A worker still stopping revoked tasks is removed from the Connect group ([[08 - Connect Architecture]]). |
| `task.shutdown.graceful.timeout.ms` (worker) | 5000, for all tasks being stopped | Remaining tasks are cancelled and skip their final commit. |
| `offset.flush.timeout.ms` (worker) | 5000 | Source: the final wait for in-flight acknowledgements and the offset write give up; offsets are lost for this stop, not for good. |

**Rule of thumb**: `offset.flush.timeout.ms` < `task.shutdown.graceful.timeout.ms` < `terminationGracePeriodSeconds` and < `rebalance.timeout.ms`, with room for the slowest `flush()` of any sink on the worker. All four failures cause duplicates, not loss, for well-behaved connectors. Test by deleting a Connect pod in staging and looking for "Graceful stop of task" errors in its log.

### Worker rebalance (the Connect group)

Covered in [[08 - Connect Architecture#Rebalancing]]. For delivery it means:

- Revoked tasks stop in an orderly way on the old worker, with their final commits, before the follow-up rebalance starts them elsewhere. A moved task replays nothing if its final commit succeeded, apart from the at-least-once window of records still unacknowledged at that moment.
- Tasks of a worker that crashed stay unassigned until the scheduled rebalance delay ends. They commit nothing in that time. When they start elsewhere, they replay everything since their last periodic commit.
- For sinks, the consumer group moves the dead task's partitions to the connector's other tasks after the consumer `session.timeout.ms` (45 s). The dead task's partitions are "lost", not revoked, so nothing is committed for them: the new owners replay from the last commit.

### Sink consumer group rebalance

Each sink connector's tasks are one consumer group. With the consumer defaults Connect does not change (`group.protocol=classic`, `partition.assignment.strategy=[RangeAssignor, CooperativeStickyAssignor]`), these rebalances are eager: every task of the connector gives up all its partitions, which runs `preCommit()`, `close()` and a synchronous commit for each, then gets a new assignment and `open()` ([[03 - Consumers and Groups#Eager versus incremental cooperative]]). A connector whose `flush()` is expensive pays that cost on every rebalance of its group, including each time one of its tasks moves between workers. Choosing the cooperative assignor or the new consumer protocol for sink consumers is covered in [[11 - Running Connect]].

### Restarting a task or connector

| Action | Source task | Sink task |
|---|---|---|
| `POST /connectors/{name}/tasks/{id}/restart`, or restart with `includeTasks=true` | Orderly stop and final commit, then start; resumes from the committed source offsets | Orderly stop and closing commit, then start; consumer rejoins the group and resumes from committed offsets |
| Restart of a `FAILED` task | The failed instance already attempted its final commit (at-least-once) or skipped it (exactly-once); the new one replays from what was committed | The failed instance committed up to its last successful `put()` if its closing `flush()` worked |
| Configuration change | Connector restarts; tasks stop and restart if task configurations changed ([[08 - Connect Architecture]]). With exactly-once, the leader fences the previous generation first. | Same, plus a consumer group rebalance |
| `PUT /stop` then `PUT /resume` | Tasks shut down with final commits; their configurations are removed; on resume they are recreated | Same; the consumers leave the group, so the group is empty while stopped |
| `PUT /pause` | Tasks stop polling; offsets keep being committed for what was acknowledged; with exactly-once the open transaction is committed | Consumer partitions paused; a commit is requested |

### Failure-point table: source connector, at-least-once

> [!info] Illustrative. Built from the code paths described above (`AbstractWorkerSourceTask`, `WorkerSourceTask`, `SubmittedRecords`, `SourceTaskOffsetCommitter`, `Worker.baseProducerConfigs`) and the producer behaviour in [[02 - Producers]]. "Loss" means a record that existed in the source and never reached Kafka.

| # | The task or worker fails... | Duplicated after restart | Can be lost |
|---|---|---|---|
| 1 | After `poll()` returned records, before they were sent | Nothing | Nothing, if the source still has the data |
| 2 | After sending, before the broker acknowledged | Records the broker had in fact written | Nothing |
| 3 | After acknowledgement, before the next periodic commit | Every record since the last committed source offset: up to about `offset.flush.interval.ms` of output plus one commit's duration | Nothing |
| 4 | During the offset write, or the write timed out | As row 3 | Nothing |
| 5 | Orderly stop, task stopped in time | Only records still unacknowledged after the `offset.flush.timeout.ms` wait | Nothing |
| 6 | Orderly stop, task cancelled after `task.shutdown.graceful.timeout.ms` | As row 3 | Nothing |
| 7 | A broker leader changes and the non-idempotent producer retries a batch whose first attempt succeeded | That batch, in the topic itself | Nothing |
| 8 | A send fails asynchronously, `errors.tolerance=none` | Records after the last committable offset | Nothing; the task is `FAILED` until restarted |
| 9 | A send fails asynchronously, `errors.tolerance=all` | Nothing | **That record**: skipped and its offset committed |
| 10 | A transform or converter fails, `errors.tolerance=all` | Nothing | **That record**, by design ([[09 - Connect Data Handling]]) |
| 11 | Producer overridden to `acks=1` or `acks=0`, leader broker fails | Possibly | **Acknowledged records** not yet replicated |
| 12 | Offset topic loses data or is reset (wrong cleanup policy, replication factor 1, unclean election, manual reset) | Everything, if the connector restarts from the beginning | Everything after its position, if the connector's "no offset" rule is "start from now" (connector-specific) |
| 13 | Task down longer than the source keeps its data (database log retention, rotated files) | Nothing | **The gap**, permanently; see each connector's file |

### Failure-point table: source connector, exactly-once

> [!info] Illustrative. Built from `ExactlyOnceWorkerSourceTask`, `DistributedHerder` fencing and the transaction behaviour in [[02 - Producers]]. "Duplicated" is from the point of view of a `read_committed` consumer unless stated.

| # | The task or worker fails... | Duplicated | Can be lost |
|---|---|---|---|
| 1 | Before the transaction commits | Nothing for `read_committed` readers. `read_uncommitted` readers already saw the aborted records and will see them again. | Nothing |
| 2 | After the commit, before `commitRecord()` and `commit()` acknowledged in the source system | Depends on the connector: a source that redelivers unacknowledged messages may produce them again | Nothing |
| 3 | A zombie copy keeps running after its replacement started | Nothing: its writes fail with a fencing error | Nothing |
| 4 | The transaction times out (`interval` boundary too long, slow brokers) | Nothing | Nothing; the task fails until restarted |
| 5 | Task fails for any other reason | Nothing; there is no final commit, the open transaction is aborted | Nothing |
| 6 | `errors.tolerance=all` skips a record in a transform or converter | Nothing | **That record**, by design |
| 7 | Connector cannot resume exactly from its offsets | Whatever its resume logic re-reads | Whatever it skips |
| 8 | Source data expired while the task was down | Nothing | **The gap**, as at-least-once row 13 |

### Failure-point table: sink connector

> [!info] Illustrative. Built from `WorkerSinkTask`, the `SinkTask` contract and the consumer behaviour in [[03 - Consumers and Groups]]. "Duplicated" means written to the outside system twice by a connector that does not use patterns A to C.

| # | The task or worker fails... | Duplicated in the outside system | Can be lost |
|---|---|---|---|
| 1 | After `put()` buffered records, before `flush()` | Nothing (they were never written); they are redelivered | Nothing |
| 2 | After `flush()` made data durable, before the consumer commit completed | Everything flushed since the last committed offset | Nothing |
| 3 | `commitAsync()` failed (rebalance in progress, coordinator moved) | As row 2, unless a later commit succeeds first | Nothing |
| 4 | Worker crash: partitions lost after the consumer session timeout | As row 2, for every partition the task owned; a zombie may also still write | Nothing |
| 5 | `preCommit()` or `flush()` threw | Records already partly written before the failure are redelivered | Nothing |
| 6 | Task cancelled after `task.shutdown.graceful.timeout.ms` | As row 2 | Nothing |
| 7 | `put()` plus `flush()` exceeded `max.poll.interval.ms` | As row 2; the consumer left the group | Nothing |
| 8 | Connector bug: `preCommit()` returns offsets for data not yet durable | Nothing | **Records buffered but not written** when the crash hit |
| 9 | Converter or transform failure, `errors.tolerance=all` | Nothing | **That record**, unless a dead letter queue holds it ([[09 - Connect Data Handling]]) |
| 10 | Connector down longer than the topic's retention | Nothing | **Records deleted before they were read**; `auto.offset.reset=earliest` jumps over the gap silently |
| 11 | Connector stopped or deleted longer than `offsets.retention.minutes` (7 days) after its group became empty | **Everything still retained in the topic**, because the group restarts at `earliest` | Nothing |
| 12 | Input written with transactions, sink reads `read_uncommitted` | **Records from aborted transactions** | Nothing |

## The offsets REST endpoints

Offset management in the REST API comes from KIP-875, which `user-guide.md` cites. There are three endpoints on one path. The request and response bodies use the same shape for both connector types: a list of `partition` and `offset` objects. For source connectors both are whatever maps the connector uses; for sink connectors they have a fixed format.

```json
{
  "offsets": [
    {
      "partition": { "kafka_topic": "orders", "kafka_partition": 0 },
      "offset": { "kafka_offset": 1520 }
    },
    {
      "partition": { "kafka_topic": "orders", "kafka_partition": 1 },
      "offset": null
    }
  ]
}
```

That is the sink format, from the docs' `FileStreamSinkConnector` example. `kafka_offset` is the next offset to read, as for any committed consumer offset. A `null` offset means "reset this partition" and is accepted for both connector types in `PATCH` (`user-guide.md`).

### Read: `GET /connectors/{name}/offsets`

| Aspect | Behaviour | Source |
|---|---|---|
| Precondition | The connector exists (otherwise 404). Any state: running, paused, stopped or failed. | `AbstractHerder.connectorOffsets` |
| Source connectors | Reads the connector's offset store to its end and returns every source partition with a non-null offset, using the same stores the tasks use (including a connector-specific topic and the worker topic as fallback) | `Worker.sourceConnectorOffsets` |
| Sink connectors | Lists the committed offsets of the connector's consumer group with the admin client | `Worker.sinkConnectorOffsets` |
| What you see | Committed positions only. Offsets a running task holds in memory, or a running sink's consumer position, are not included. | same |

On a running connector the result is therefore up to one `offset.flush.interval.ms` (or one transaction) behind.

### Alter: `PATCH /connectors/{name}/offsets`

### Reset: `DELETE /connectors/{name}/offsets`

Both are forwarded to the Connect leader and checked there (`DistributedHerder.modifyConnectorOffsetsChecks`, `Worker.modifyConnectorOffsets`):

| Check, in order | Failure | HTTP status |
|---|---|---|
| (`PATCH` only) The body has at least one entry | "Partitions / offsets need to be provided for an alter offsets request" | 400 |
| No rebalance is expected | "Cannot complete request momentarily due to stale configuration (typically caused by a concurrent config change)" | 409 |
| The connector exists | "Connector ... not found" | 404 |
| Target state is `STOPPED` and the connector has zero tasks | "Connectors must be in the STOPPED state before their offsets can be modified. This can be done for the specified connector by issuing a 'PUT' request to the '/connectors/<name>/stop' endpoint" | 400 |
| Exactly-once source connectors: a round of zombie fencing succeeds | "Failed to perform zombie fencing for source connector prior to modifying offsets" | 500 |
| The connector's `alterOffsets()` accepts the change | "...because it doesn't support external modification of offsets" (connector threw `UnsupportedOperationException`) or the connector's own validation error | 500 |
| The whole operation finishes within 90 seconds | A "Timed out while..." message | 500 |

The 409 is common right after `PUT /stop`, because stopping writes new (empty) task configurations and triggers a rebalance. Retry after a few seconds. The docs' wording of the precondition is "The connector must exist and must be in the stopped state"; a paused connector is rejected.

What each request does:

| | Source connector | Sink connector |
|---|---|---|
| `PATCH` with offsets | Calls the connector's `alterOffsets()`, then writes the given offsets to its offset store, in a transaction if exactly-once is on | Calls `alterOffsets()`, then `alterConsumerGroupOffsets` for partitions with a value and `deleteConsumerGroupOffsets` for partitions with `null` |
| `DELETE` | Writes a tombstone for every source partition the connector has in its offset store | Deletes the connector's consumer group; "group not found" counts as success, so the request is idempotent |
| On next start | Each task finds no offset for a reset source partition and does what the connector does for a new source (for Debezium, its snapshot mode decides: [[12 - Change Data Capture with Debezium]]) | Partitions without an offset start at `auto.offset.reset`, which is `earliest` for Connect sinks |
| Fails if | Offset topic unreadable or write fails | Tasks still in the group (zombies): "either because its tasks haven't stopped completely yet or the connector was resumed before the request to reset its offsets could be successfully completed. If the connector is in a stopped state, this operation can be safely retried. If it doesn't eventually succeed, the Connect cluster may need to be restarted to get rid of the zombie sink tasks." |

The success message tells you whether the connector took part. "The offsets for this connector have been altered successfully" means the connector's `alterOffsets()` is implemented. "The Connect framework-managed offsets for this connector have been altered successfully. However, if this connector manages offsets externally, they will need to be manually altered in the system that the connector uses" means it is not, so for a sink that keeps its position in the destination (pattern C), Connect's change may be overridden by the connector's `open()` (`Worker.completeModifyOffsetsCallback`).

> [!warning] Altered source offsets must be in the connector's own format
> For source connectors "the request body format depends on the connector implementation" (`user-guide.md`). Connect only checks that keys and values are simple JSON types (`OffsetUtils.validateFormat`); unless the connector validates them in `alterOffsets()`, a wrong key name or type is stored and only fails, or is silently ignored, when the task starts. Copy the shape from a `GET` of the same connector, change only the values, and keep the original response as a backup.

### On Strimzi

With `KafkaConnector` resources, Strimzi drives the same endpoints from the resource. From Strimzi's procedures (`proc-listing-connector-offsets.adoc`, `proc-altering-connector-offsets.adoc`, `proc-resetting-connector-offsets.adoc`) and the CRD, the custom resource definition that sets the resource's schema (`047-Crd-kafkaconnector.yaml`):

| Task | Resource changes | Trigger |
|---|---|---|
| List | `spec.listOffsets.toConfigMap.name: <configmap>` | Annotate the `KafkaConnector` with `strimzi.io/connector-offsets=list`. Strimzi writes the `GET` response to the ConfigMap's `offsets.json` key. |
| Alter | `spec.state: stopped` and `spec.alterOffsets.fromConfigMap.name: <configmap>` with the new `offsets.json` | Annotate with `strimzi.io/connector-offsets=alter`, then set `spec.state: running` |
| Reset | `spec.state: stopped` | Annotate with `strimzi.io/connector-offsets=reset`, then set `spec.state: running` |

"The annotation remains until either the list operation succeeds or it is manually removed from the resource." Worked example 4 shows a reset end to end. Operating `KafkaConnector` resources in general is in [[11 - Running Connect]].

## Removed connectors, leftovers and tombstones

### What `DELETE /connectors/{name}` writes and leaves

| Topic | Written on delete | Left behind |
|---|---|---|
| Config topic | Tombstones for `connector-<name>` and `target-state-<name>` (`KafkaConfigBackingStore.removeConnectorConfig`) | The `task-<name>-<n>`, `commit-<name>` and `tasks-fencing-<name>` records: task configurations are never tombstoned ("Removal of tasks is not currently supported"); workers drop them from their view when they read the connector tombstone |
| Status topic | Tombstones for the connector's and each task's status (state `DESTROYED` is written as a null value), and for its active-topic records, as the docs say: "Upon connector deletion, the set of the connector's active topics is also deleted" (`administration.md`) | Nothing of importance |
| Offset topic | Nothing | Every source offset of the connector, indefinitely, because the topic is compacted |
| `__consumer_offsets` | Nothing | The sink consumer group's offsets, until `offsets.retention.minutes` (default 10080, 7 days) after the group became empty, or until the group is deleted |
| Transaction state | Nothing | The task transactional IDs, until the brokers expire them after `transactional.id.expiration.ms` |

Consequences:

- **A connector recreated with the same name resumes.** It finds its old source offsets, or its old sink group offsets if fewer than 7 days have passed ([[08 - Connect Architecture#What each action does]]).
- **A sink recreated after more than 7 days starts at `earliest`.** Its old offsets have expired, so it re-reads everything still retained in its topics. For a large retained topic this is a huge, silent replay.
- **Orphaned source offsets cost almost nothing** (one compacted record per source partition), but they are a trap for anyone who later reuses the name.

### Cleaning up, or keeping, a connector's offsets

To delete a connector and its position:

1. `PUT /connectors/{name}/stop`; wait for the tasks to disappear from `GET /connectors/{name}/status`.
2. `DELETE /connectors/{name}/offsets`; retry on 409.
3. `DELETE /connectors/{name}`.

If the connector was already deleted, the offsets endpoints cannot reach it, because "the connector must exist". Recreate it first without running it, using `POST /connectors` with `"initial_state": "STOPPED"` (`user-guide.md`, REST API), then reset its offsets and delete it again. For a sink, deleting the consumer group `connect-<name>` with the consumer group tools does the same job ([[03 - Consumers and Groups]]).

To move a connector to a new name and keep its position, copy the offsets: `GET` them from the old connector, create the new one with `initial_state` `STOPPED`, `PATCH` the same body onto it, stop and delete the old one, then resume the new one (worked example 5). This also works for a sink, because the body format is the same and the new connector's group is `connect-<new name>`.

### Tombstones in the offset topics

A reset writes one tombstone per source partition. Readers then drop the key from their view of the offsets and from the list of the connector's source partitions (`KafkaOffsetBackingStore`, `OffsetUtils.processPartitionKey`), and compaction later removes the old values and, after the topic's `delete.retention.ms`, the tombstone itself ([[04 - Storage and Retention#Tombstones and delete.retention.ms]]).

A connector with its own offset topic and the worker's topic as fallback needs care: if the tombstone reached only the connector's topic, the reader would fall back to the old value in the worker's topic, and the reset would silently not happen. So when offsets to write include tombstones, Connect writes in three phases (`ConnectorOffsetBackingStore.set`, KAFKA-15018 in the code comment): first the tombstones to the worker's topic (failure fails the request), then everything to the connector's topic (failure fails the request), then the non-null offsets to the worker's topic (failure only logged).

## Worked examples

### 1. How many duplicates does a source crash cause?

> [!info] Illustrative. Built from the commit cycle in `WorkerSourceTask` and `SourceTaskOffsetCommitter` (fixed-delay scheduling) and the defaults in `WorkerConfig.java`. The rate and commit time are assumptions.

A CDC source task (change data capture: reading a database's change log) produces 2,000 records per second. A commit takes about 0.2 s. The worker pod is OOM-killed.

- Commits start `offset.flush.interval.ms` after the previous one ended, so they are about 60 + 0.2 = 60.2 s apart.
- Worst case, the crash hits just before a commit: everything acknowledged in the last 60.2 s has no committed offset.
- Records replayed after restart: 2,000 × 60.2 = 120,400.
- Average case, half that: about 60,000.

With `offset.flush.interval.ms=10000`: worst case 2,000 × 10.2 = 20,400. The cost is more offset writes: if the task reads 50 tables (50 source partitions), at most 50 small records every 10 s, 5 per second, which is negligible for the offset topic. **Rule of thumb**: the worst-case duplicates after a crash are rate × (interval + commit time); lower the interval if downstream deduplication is expensive.

With exactly-once source support and `transaction.boundary=poll`, the same crash replays the records of one uncommitted `poll()` batch, and `read_committed` consumers see each of them once.

### 2. Do sink tasks get their final commit when a pod stops?

> [!info] Illustrative. Built from `Worker.stopAndAwaitTasks` and `awaitStopTasks` (all tasks are told to stop at once, then waited for in turn against one shared deadline), `WorkerSinkTask.doCommit`, and the Strimzi `terminationGracePeriodSeconds` default. Flush times are assumptions.

A worker runs 24 sink tasks. Each buffers up to 8 s of data and needs up to 8 s to flush it when stopped. Each task receives 1,000 records per second, and `offset.flush.interval.ms` is 60000. Strimzi restarts the pod for an upgrade.

| Setting | Value | Outcome |
|---|---|---|
| `task.shutdown.graceful.timeout.ms` | 5000 (default) | All 24 tasks start flushing in parallel. At 5 s the shared deadline passes; every task still flushing is cancelled and skips its commit. |
| Replay after restart | | Up to 60 s × 1,000 = 60,000 records per task since the last periodic commit, so up to 24 × 60,000 = 1,440,000 records written again |
| `task.shutdown.graceful.timeout.ms` | 20000 | All tasks finish their 8 s flush and commit. Replay: none, apart from records polled after the stop signal. |
| `terminationGracePeriodSeconds` | must be > 20 s plus the rest of the shutdown | With the default 30 s there are 10 s left for everything else; **Rule of thumb**: set 60 s, and check that `rebalance.timeout.ms` (60000) still exceeds the task budget. |

### 3. Enabling exactly-once source support on an existing Strimzi cluster

> [!info] Illustrative. Built from `user-guide.md` ("Worker configuration", "ACL requirements"), `SourceConnectorConfig.java`, Debezium's `eos.adoc`, and the Strimzi 1.3.1 CRDs `041-Crd-kafkaconnect.yaml`, `044-Crd-kafkauser.yaml` and `047-Crd-kafkaconnector.yaml`. Names continue worked example 3 of [[08 - Connect Architecture]]: Kafka cluster `events`, Connect cluster `data-connect` with `groupId: data-connect-workers`, namespace `kafka`. Only the parts this file is about are shown; TLS (Transport Layer Security, encryption in transit), authentication and image building are in [[11 - Running Connect]]. The Debezium settings themselves are in [[12 - Change Data Capture with Debezium]].

Step 1: add the transactional-ID ACLs to the Connect user before changing any worker. The worker needs its leader ID; the connector `pg-source` (one task) needs its task IDs.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: data-connect
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  authentication:
    type: tls
  authorization:
    type: simple
    acls:
      - resource:
          type: transactionalId
          name: connect-cluster-data-connect-workers
          patternType: literal
        operations:
          - Write
          - Describe
      - resource:
          type: transactionalId
          name: data-connect-workers-pg-source-0
          patternType: literal
        operations:
          - Write
          - Describe
      # plus the usual Connect ACLs for the internal topics, groups and data topics
```

Literal IDs per task avoid the prefix overlap described in the ACL section; add one entry per task number the connector can create (`tasksMax`).

Step 2: first rolling restart, with `preparing`.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnect
metadata:
  name: data-connect
  namespace: kafka
  annotations:
    strimzi.io/use-connector-resources: "true"
spec:
  replicas: 3
  bootstrapServers: events-kafka-bootstrap:9092
  groupId: data-connect-workers
  configStorageTopic: data-connect-configs
  offsetStorageTopic: data-connect-offsets
  statusStorageTopic: data-connect-status
  config:
    exactly.once.source.support: preparing
```

Wait until every pod has been replaced and all connectors are `RUNNING`. Then step 3: change only that line to `exactly.once.source.support: enabled` and wait for the second roll.

Step 4: make the connector require exactly-once.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnector
metadata:
  name: pg-source
  namespace: kafka
  labels:
    strimzi.io/cluster: data-connect
spec:
  class: io.debezium.connector.postgresql.PostgresConnector
  tasksMax: 1
  state: running
  config:
    exactly.once.support: required
    transaction.boundary: poll
    # Debezium connection and capture settings: see file 12
```

Step 5: give downstream consumers `isolation.level=read_committed`; for sink connectors on any Connect cluster:

```properties
consumer.override.isolation.level=read_committed
```

What to check after each step: no task `FAILED` with "Failed to perform round of zombie fencing" or an authorization error naming a transactional ID; the source task metrics now include `transaction-size-avg`; and `kafka-transactions.sh list` (on a broker pod) shows the IDs `connect-cluster-data-connect-workers` and `data-connect-workers-pg-source-0`.

### 4. Resetting a sink connector so it re-reads its topics

> [!info] Illustrative. Built from the offsets endpoints in `user-guide.md` and the response texts in `DistributedHerder.modifyConnectorOffsetsChecks` and `Worker.resetSinkConnectorOffsets`. Host and connector names are placeholders; these are example commands to read, not to run against a live system from this page.

Goal: the sink `orders-to-s3` must write its topic again from the oldest retained record.

```bash
curl -s -X PUT http://connect.example.com:8083/connectors/orders-to-s3/stop
curl -s http://connect.example.com:8083/connectors/orders-to-s3/status
curl -s -X DELETE http://connect.example.com:8083/connectors/orders-to-s3/offsets
curl -s -X PUT http://connect.example.com:8083/connectors/orders-to-s3/resume
```

What to expect at each step:

1. `stop` returns an empty success response (the method returns nothing, `ConnectorsResource.stopConnector`). The status then shows the connector `STOPPED` and an empty task list.
2. A `DELETE` sent too soon can return 409 "Cannot complete request momentarily due to stale configuration"; retry. One sent while a task's consumer is still in the group fails with the "zombie sink tasks" message; retry after the tasks are gone.
3. On success the body is `{"message":"The offsets for this connector have been reset successfully"}`, or the longer "Connect framework-managed offsets" message if the connector does not implement `alterOffsets()`.
4. After `resume`, the group `connect-orders-to-s3` no longer exists, so every partition starts at `earliest`. For an object-store sink, whether this overwrites earlier objects or adds new ones depends on its naming (pattern B), which is why the S3 sink's settings in [[13 - The S3 Sink in Depth]] matter before you do this.

On Strimzi the same is `spec.state: stopped`, then the annotation `strimzi.io/connector-offsets=reset`, then `spec.state: running`.

### 5. Renaming a source connector without losing its position

> [!info] Illustrative. Built from the `initial_state` field of `POST /connectors` and the offsets endpoints (`user-guide.md`). Offsets are keyed by connector name, so a rename is a copy. The file connector body is the docs' own example.

Old name `file-source`, new name `orders-file-source`.

1. `GET /connectors/file-source/offsets` returns, say, `{"offsets":[{"partition":{"filename":"test.txt"},"offset":{"position":30}}]}`.
2. `PUT /connectors/file-source/stop`, then `GET` the offsets again: the final commit may have moved them.
3. `POST /connectors` with `{"name": "orders-file-source", "config": {...same config...}, "initial_state": "STOPPED"}`.
4. `PATCH /connectors/orders-file-source/offsets` with the body from step 2.
5. `DELETE /connectors/file-source` (and optionally reset its offsets first, as in the cleanup procedure).
6. `PUT /connectors/orders-file-source/resume`.

Step 2 matters: copying offsets from a running connector copies a position that is up to one commit interval old, which turns into duplicates.

### 6. Choosing a transaction interval

> [!info] Illustrative. Built from `ExactlyOnceWorkerSourceTask` (the `interval` boundary commits after a batch once the interval has passed), the transaction timeout defaults in [[02 - Producers]], and the error text in `wrapTransactionTimeoutError`. Throughput is an assumption.

A source task produces 5,000 records per second of 1 KB each. The team wants fewer, larger transactions and tries `transaction.boundary=interval`.

| `transaction.boundary.interval.ms` | Records per transaction | Bytes per transaction | Latency added for `read_committed` readers | Margin to `transaction.timeout.ms` (60000) |
|---|---|---|---|---|
| unset → `offset.flush.interval.ms` = 60000 | 5,000 × 60 = 300,000 | about 300 MB | up to 60 s | none: the commit can only start after 60 s, so the transaction is likely to expire and fail the task |
| 20000 | 100,000 | about 100 MB | up to 20 s | about 40 s |
| `poll` boundary instead | one `poll()` batch | depends on the connector | about one poll cycle | large |

**Rule of thumb**: keep the interval at a third of `transaction.timeout.ms` or less, or raise the producer timeout with `producer.override.transaction.timeout.ms` (within the broker's 15-minute cap) knowing that it lengthens how long a stuck task can hold back `read_committed` readers.

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Delivery target | At-least-once everywhere | At-least-once plus idempotent or deduplicating consumers | **Documented**: Connect is at-least-once unless source support is enabled and the connector supports it, or the sink connector supports exactly-once (`user-guide.md`) | Enable exactly-once source support when duplicates in Kafka are costly and the source connectors declare support | Exactly-once settings without `read_committed` readers buy nothing |
| `offset.flush.interval.ms` | 60000 | 60000; 10000 to 30000 for sources whose duplicates are expensive | Default **Documented**; lower value is a **Rule of thumb** from worked example 1; test by killing a pod in staging and counting duplicates | Lower for a shorter replay window | More offset writes and `flush()` calls, for every task on the worker |
| `offset.flush.timeout.ms` | 5000 | Keep | **Documented** default | Raise if commits time out while brokers are healthy | One slow source commit delays all source commits on the worker |
| `task.shutdown.graceful.timeout.ms` | 5000 (total) | 20000 to 30000 on workers with buffering sinks or many tasks | Default **Documented**; value is a **Rule of thumb** from worked example 2; test by deleting a pod and checking for "Graceful stop of task ... failed." | Raise further if that log line appears | Longer rebalances and pod shutdowns |
| Pod `terminationGracePeriodSeconds` (Strimzi `spec.template.pod`) | 30 | At least the task budget plus 30 s | **Rule of thumb**: the JVM needs time after the tasks stop | With the task budget | Slower rolling restarts |
| `exactly.once.source.support` | `disabled` | `disabled` until needed; on new clusters that need it, `enabled` from the start | **Documented**: new clusters `enabled`, existing ones `preparing` then `enabled` | When source connectors support it and readers use `read_committed` | Every source connector on the cluster moves to the transactional path |
| `exactly.once.support` (connector) | `requested` | `required` for every connector you rely on for exactly-once | **Documented** (`SourceConnectorConfig.java`); Debezium's docs ask for `required` | Leave `requested` for connectors that work but do not declare support, after reading their docs | `required` blocks creation if the check fails, which is the point |
| `transaction.boundary` | `poll` | `poll` | **Documented** default; **Rule of thumb** from worked example 6 | `interval` only for very small batches, with the interval at most a third of `transaction.timeout.ms` | Expired transactions fail the task |
| Sink `isolation.level` | `read_uncommitted` | `read_committed` for topics written transactionally (`consumer.override.isolation.level`) | **Documented**: `user-guide.md`, "Sink connectors" | | Allowed only if `connector.client.config.override.policy` permits the override (default `All`) |
| `errors.tolerance` for sources | `none` | `none` where loss is unacceptable | **Documented** default; loss behaviour from the code (see the differences table) | `all` only for data you may drop, with error logging on | Silent loss of records Kafka rejected |
| Source producer overrides | `acks=all`, near-infinite timeouts | Do not override | **Documented** in the code comment of `Worker.baseProducerConfigs` | Never for data that matters | Loss of acknowledged records |
| Offset changes | | Always `stop`, `GET` and save a copy, change, `GET` again, `resume` | **Documented** preconditions (`user-guide.md`) | | Wrong source offset format is accepted and fails later |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Duplicates downstream after every pod restart | Normal at-least-once replay, made worse by cancelled tasks skipping their final commit | Look for "Graceful stop of task ... failed." Raise `task.shutdown.graceful.timeout.ms` and the pod grace period; lower `offset.flush.interval.ms`; make consumers idempotent. |
| Duplicates although exactly-once source support is on | Downstream consumers read `read_uncommitted` (the default), or the connector runs with `requested` but cannot resume exactly | Set `isolation.level=read_committed` on readers and sinks; use `exactly.once.support=required`. |
| Records missing from a topic with no task failure | Source task with `errors.tolerance=all` skipped records whose send failed, or a transform filtered them | Search worker logs for "failed to send record to"; check `total-record-errors` and `total-records-skipped` ([[09 - Connect Data Handling]]); set `errors.tolerance=none` for that connector. |
| Sink re-wrote a whole topic after being recreated | Recreated after the sink group's offsets expired (7 days empty), so it started at `earliest` | Before deleting a sink you may recreate, save `GET .../offsets`; restore with `PATCH` on a `STOPPED` new connector. |
| Recreated source connector skipped its initial load | Old source offsets under the same name still exist | Stop it, reset its offsets, resume; or use a new name. |
| `PATCH` or `DELETE .../offsets` returns 400 "Connectors must be in the STOPPED state" | Connector running or paused | `PUT /stop` first. |
| Offsets request returns 409 | Rebalance pending, usually right after `PUT /stop` | Retry after a few seconds. |
| Sink offset reset fails with "zombie sink tasks" | A task consumer is still in the group | Wait and retry; if it persists, find the worker whose task did not stop (logs) and restart that pod. |
| Source task fails: "unable to finish writing records to Kafka before its producer transaction expired" | Transaction open longer than `transaction.timeout.ms` | Use `poll` boundaries, shorten `transaction.boundary.interval.ms`, raise `producer.override.transaction.timeout.ms`, or fix broker slowness. |
| Source task fails: "Failed to perform round of zombie fencing" | Leader's REST endpoint unreachable, or missing `Write` on the task transactional IDs | Check worker-to-worker REST ([[08 - Connect Architecture]]); add the ACLs above. |
| Connector creation fails: "This worker does not have exactly-once source support enabled." | `exactly.once.support=required` on a cluster without `enabled` | Finish the two-step roll first. |
| Connector creation fails: "The connector does not implement the API required for preflight validation" | Connector returns `null` from `exactlyOnceSupport()` | Read its docs; if it supports exactly-once, use `requested`. |
| Source task fails at once: "Source tasks may not produce to their own offsets topics" | A transform routes records to the connector's offsets topic | Fix the routing. |
| `read_committed` consumers of a source topic stall | An exactly-once source task's transaction is open for long (slow brokers, `interval` boundary) | See [[02 - Producers#What consumers see]]; check `transaction-size-avg` and the task's state. |
| Source commits log "Timed out waiting to flush offsets to storage" repeatedly | Offset topic slow or unavailable (under-replicated, `min.insync.replicas` not met) | Fix the offset topic's partitions; the replay window grows until then. |
| Sink logs "Commit of offsets timed out" or "Offset commit failed, rewinding" | Coordinator slow, or the connector's `preCommit()`/`flush()` failed | Check broker health; for the second, the connector's own error in the log. |
| Sink logs "Ignoring invalid task provided offset ... not yet consumed" | Connector bug: `preCommit()` returns offsets ahead of consumption | Report it; Connect ignores those offsets, so nothing is lost. |

## Debugging

### Evidence to collect first

1. `GET /connectors/{name}/status` and `GET /connectors/{name}/offsets` for the connector, saved with a timestamp.
2. Worker configuration values: `offset.flush.interval.ms`, `offset.flush.timeout.ms`, `task.shutdown.graceful.timeout.ms`, `exactly.once.source.support`, and the connector's `errors.tolerance`, `exactly.once.support`, `transaction.boundary`, `producer.override.*` and `consumer.override.*`.
3. Worker logs around the event, searching for the lines below.
4. For sinks, `kafka-consumer-groups.sh --describe --group connect-<name>`: committed offsets, lag, members.
5. For exactly-once sources, `kafka-transactions.sh list` and `describe --transactional-id <group.id>-<connector>-<task>` on a broker pod, to see open or hanging transactions.
6. The task metrics below, before and after the event.

All commands here are examples to read, not to run against a live system from this page.

### Log lines that map to this file

| Log text (4.3.2) | Logged by | Meaning |
|---|---|---|
| `Committing offsets for <n> acknowledged messages` (INFO) | `WorkerSourceTask` | A periodic source commit started. |
| `Timed out waiting to flush offsets to storage; will try again on next flush interval with latest offsets` (ERROR) | `WorkerSourceTask` | The offset write did not finish within `offset.flush.timeout.ms`. |
| `Failed to commit offsets` (ERROR) | `SourceTaskOffsetCommitter` | A periodic source commit failed. |
| `failed to send record to <topic>:` (ERROR) | `AbstractWorkerSourceTask` | An asynchronous send failed. With `errors.tolerance=all` (no exactly-once) the record was skipped. |
| `Graceful stop of task <id> failed.` (ERROR) | `Worker` | Task cancelled after `task.shutdown.graceful.timeout.ms`; its final commit was skipped. |
| `Commit of offsets timed out` (WARN) | `WorkerSinkTask` | A sink consumer commit did not complete within `offset.flush.timeout.ms`. |
| `Offset commit failed, rewinding to last committed offsets` (ERROR) | `WorkerSinkTask` | The connector's `preCommit()` threw; records will be delivered again. |
| `Ignoring invalid task provided offset ...` (WARN) | `WorkerSinkTask` | The connector returned an offset Connect will not commit. |
| `RetriableException from SinkTask:` (ERROR) | `WorkerSinkTask` | `put()` asked for a retry; the batch is redelivered. |
| `Skipping final offset commit as task has failed` (DEBUG) | `ExactlyOnceWorkerSourceTask` | Exactly-once task failed; its open transaction will be aborted. |
| `Aborting transaction for batch as requested by connector` (INFO) | `ExactlyOnceWorkerSourceTask` | Connector-defined boundary aborted a transaction. |
| `Failed to perform zombie fencing for source connector prior to modifying offsets` (ERROR) | `DistributedHerder` | Offset change on an exactly-once connector could not fence. |
| `Successfully processed removal of connector '<name>'` (INFO) | `KafkaConfigBackingStore` | A worker read a connector's config tombstone. |

### Metrics that map to this file

All under `kafka.connect:type=<group>,connector=<name>,task=<n>` (`ConnectMetricsRegistry.java`; generated table in `docs/operations/monitoring.md`).

| Group | Metric | Use |
|---|---|---|
| `connector-task-metrics` | `offset-commit-success-percentage`, `offset-commit-failure-percentage` | Share of successful commits, source and sink |
| `connector-task-metrics` | `offset-commit-avg-time-ms`, `offset-commit-max-time-ms` | Commit duration; a source commit near `offset.flush.timeout.ms` delays other tasks |
| `source-task-metrics` | `source-record-active-count`, `-max`, `-avg` | Records "produced by this task but not yet completely written to Kafka": the in-flight backlog |
| `source-task-metrics` | `transaction-size-avg`, `-min`, `-max` | Records per transaction with exactly-once |
| `sink-task-metrics` | `sink-record-active-count`, `-max`, `-avg` | Records "read from Kafka but not yet completely committed/flushed/acknowledged by the sink task": what a crash would replay |
| `sink-task-metrics` | `offset-commit-completion-total`, `offset-commit-skip-total`, `offset-commit-seq-no` | Commit progress; rising skips mean late commit answers |
| `sink-task-metrics` | `put-batch-avg-time-ms`, `put-batch-max-time-ms`, `sink-record-lag-max` | Slow `put()` and how far behind the consumer position the task is |

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| What `errors.tolerance=all` skips in source tasks | "By default, any error encountered during conversion or within transformations will cause the connector to fail. Each connector configuration can also enable tolerating such errors by skipping them" (`docs/kafka-connect/user-guide.md`, "Error Reporting in Connect"); the setting's text: "'all' changes the behavior to skip over problematic records" (`ConnectorConfig.ERRORS_TOLERANCE_DOC`). Producer failures are not mentioned. | Without exactly-once, a record whose asynchronous send fails is also skipped and acknowledged, so its source offset is committed (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/WorkerSourceTask.java` line 176, `AbstractWorkerSourceTask.java` line 440). With exactly-once the error fails the transaction instead (`ExactlyOnceWorkerSourceTask.producerSendFailed`). | `errors.tolerance=all` on a source connector can lose records that reached the producer but not Kafka, with only an ERROR log. Use `none` for sources whose data must not be lost. |
| What `offset.flush.timeout.ms` bounds for sinks | "Maximum number of milliseconds to wait for records to flush and partition offset data to be committed to offset storage before cancelling the process and restoring the offset data to be committed in a future attempt" (configuration reference, generated from `WorkerConfig.OFFSET_COMMIT_TIMEOUT_MS_DOC`). | Sink tasks call `preCommit()`/`flush()` synchronously with no time limit; the timeout only marks a still-pending asynchronous consumer commit as failed so the next can start (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/WorkerSinkTask.java` lines 250-257 and 444). | A slow sink `flush()` is not cut off by this setting. It blocks the task's polling and commits, bounded only by the consumer's `max.poll.interval.ms` and, at shutdown, `task.shutdown.graceful.timeout.ms`. |
| ACLs for a source connector principal with exactly-once | Per-connector principal needs `Describe` on the offsets topic, plus `Write`/`Describe` on its transactional IDs and `Write` on destination topics (`docs/kafka-connect/user-guide.md`, "ACL requirements"). | The task's transactional producer writes the source offsets into the offsets topic, and the task's consumer reads it with `read_committed` (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/Worker.java`, `offsetStoreForExactlyOnceSourceTask`, `ExactlyOnceSourceTaskBuilder`); a connector-specific offsets topic is also created if missing. | Only relevant when a connector overrides its credentials: that principal also needs `Read` and `Write` (and `Create` for a new connector-specific topic) on its offsets topic. Grant them, or tasks fail with authorization errors on the offsets topic. |
| Override prefix in the sink ACL row | Group name is "the value of `consumer.overrides.group.id` if present in the Connector configuration" (`docs/kafka-connect/user-guide.md`, "ACL requirements"). | The connector prefix is `consumer.override.` (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/ConnectorConfig.java` line 211). | Use `consumer.override.group.id`; with the docs' spelling the group is not changed. |

## Checklist

- [ ] Every team that consumes Connect output knows whether it gets at-least-once or exactly-once, and consumers of at-least-once topics tolerate duplicates.
- [ ] `offset.flush.interval.ms` has been chosen against the cost of duplicates (worked example 1).
- [ ] `task.shutdown.graceful.timeout.ms`, the pod's `terminationGracePeriodSeconds` and `rebalance.timeout.ms` are nested correctly, and a test pod deletion logs no "Graceful stop of task ... failed."
- [ ] No source connector whose data must not be lost runs with `errors.tolerance=all`.
- [ ] No connector overrides the source producer's `acks`, `delivery.timeout.ms` or `max.block.ms`.
- [ ] Each sink connector's delivery behaviour is known: which pattern (A to D) it uses and under which settings ([[13 - The S3 Sink in Depth]], [[14 - Other Common Connectors]]).
- [ ] Sinks that read transactionally written topics use `isolation.level=read_committed`.
- [ ] If exactly-once source support is used: it was enabled with `preparing` then `enabled`; the transactional-ID ACLs exist; connectors use `exactly.once.support=required`; readers use `read_committed`; worker-to-worker REST works.
- [ ] Runbooks change offsets only through `stop`, `GET` (saved), `PATCH` or `DELETE`, `GET`, `resume`, or the Strimzi equivalent.
- [ ] Deleting a connector for good includes resetting its offsets first; reusing a name is a deliberate choice.
- [ ] Dashboards show offset commit failure percentage, `source-record-active-count`, `sink-record-active-count` and consumer lag for each sink group.

## Sources

All Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at tag 1.3.1. Debezium paths are in the GitHub repository `debezium/debezium` at tag v3.7.1.Final.

Kafka documentation:

- `docs/kafka-connect/user-guide.md`: client prefixes and overrides, REST API including the offsets endpoints and `initial_state`, "Error Reporting in Connect", "Exactly-once support" (sink and source, worker configuration), "ACL requirements".
- `docs/kafka-connect/connector-development-guide.md`: "Task Example - Source Task" (`commit`, `commitRecord`), "Sink Tasks" (`put`, `flush`), "Resuming from Previous Offsets", "Exactly-once source connectors" (supporting it, transaction boundaries, validation APIs).
- `docs/kafka-connect/administration.md`: topic tracking and connector deletion.
- `docs/configuration/kafka-connect-configs.md`: configuration reference, generated from `DistributedConfig`, `WorkerConfig`, `SourceConnectorConfig` and `SinkConnectorConfig`.
- `docs/operations/monitoring.md`: Connect metrics (generated from `ConnectMetricsRegistry`).

Kafka code (under `connect/runtime/src/main/java/org/apache/kafka/connect/` unless noted):

- `runtime/AbstractWorkerSourceTask.java`, `WorkerSourceTask.java`, `SubmittedRecords.java`, `SourceTaskOffsetCommitter.java`: at-least-once source path, committable offsets, final commits, tolerance of send failures.
- `runtime/ExactlyOnceWorkerSourceTask.java`: transactions, boundaries, abort handling, timeout error text.
- `runtime/WorkerSinkTask.java`: sink commit cycle, `preCommit` handling, rebalance callbacks, rewind, cancellation.
- `runtime/Worker.java`: task client configs (`baseProducerConfigs`, `exactlyOnceSourceTaskProducerConfigs`, `baseConsumerConfigs`, offsets consumers), transactional IDs, `fenceZombies`, offset stores, `connectorOffsets`, `modifyConnectorOffsets` and its sink and source variants, `stopAndAwaitTasks`.
- `runtime/distributed/DistributedHerder.java`: exactly-once validation, `startTask`, zombie fencing, `modifyConnectorOffsetsChecks`, `stopConnector`, active topic reset.
- `runtime/distributed/DistributedConfig.java`, `runtime/WorkerConfig.java`, `runtime/SourceConnectorConfig.java`, `runtime/ConnectorConfig.java`: settings, defaults and their reference texts.
- `storage/KafkaConfigBackingStore.java`, `KafkaStatusBackingStore.java`, `KafkaOffsetBackingStore.java`, `ConnectorOffsetBackingStore.java`, `OffsetUtils.java`: removal tombstones, fencable leader producer, offset reads and the three-phase tombstone write.
- `runtime/AbstractHerder.java`: `onDeletion`, `connectorOffsets`.
- `runtime/rest/resources/ConnectorsResource.java`, `runtime/rest/HerderRequestHandler.java`, `runtime/rest/errors/ConnectExceptionMapper.java`, `runtime/rest/RestServer.java`: endpoints, status codes, the 90-second request timeout.
- `runtime/ConnectMetricsRegistry.java`: metric names and descriptions.
- `connect/api/src/main/java/org/apache/kafka/connect/sink/SinkTask.java`, `SinkTaskContext.java`, `connect/api/src/main/java/org/apache/kafka/connect/source/SourceConnector.java`, `SourceTask.java`: connector contracts.

Strimzi:

- `packaging/install/cluster-operator/041-Crd-kafkaconnect.yaml`, `044-Crd-kafkauser.yaml`, `047-Crd-kafkaconnector.yaml`: resource fields.
- `documentation/modules/configuring/proc-listing-connector-offsets.adoc`, `proc-altering-connector-offsets.adoc`, `proc-resetting-connector-offsets.adoc`: offsets through `KafkaConnector`.
- `documentation/modules/appendix_crds.adoc` (`PodTemplate`): `terminationGracePeriodSeconds` default.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/operator/assembly/KafkaConnectAssemblyOperator.java`: configuration hash on Connect pods.

Debezium:

- `documentation/modules/ROOT/pages/configuration/eos.adoc`: connectors supporting exactly-once, required settings, known issues.

## Self-check questions

1. A source task has sent records with source offsets 101, 102 and 103 for one source partition. The broker has acknowledged 101 and 103. Which offset can be committed, and what happens to 103 if the worker crashes now?
2. Why can a worker that stops 30 tasks lose the final commits of some of them even though each task stops in under 2 seconds?
3. What do the values `disabled`, `preparing` and `enabled` of `exactly.once.source.support` change, and why does an existing cluster need two rolling restarts?
4. A cluster has `exactly.once.source.support=enabled`. A source connector with the default `exactly.once.support` does not support exactly-once. What happens?
5. A consumer of a topic written by an exactly-once source connector sees duplicates after a worker crash. What is the most likely cause?
6. What does a sink task's default `preCommit()` do, and why do buffering connectors override it?
7. Why can't you reset a connector's offsets while it is paused, and what three things can make the request fail after you stop it?
8. A sink connector was deleted three weeks ago and is recreated with the same name. Where does it start reading, and what would have happened after three days instead?

> [!success]- Answers
> 1. Offset 101, because 102 is not yet acknowledged and blocks every later record of that source partition. After a crash the task resumes after 101 and sends 102 and 103 again, so 103 is duplicated. Nothing is lost.
> 2. `task.shutdown.graceful.timeout.ms` (default 5000) is a total for all tasks being stopped, waited for one after another against one deadline. If flushes or in-flight waits add up past 5 seconds, the remaining tasks are cancelled and skip their final commit, which causes replays, not loss.
> 3. `disabled` is the default at-least-once path. `preparing` keeps tasks at-least-once but makes the Connect leader write the config topic with a transactional producer (`connect-cluster-<group.id>`). `enabled` adds transactional source tasks, zombie fencing and `read_committed` config reads. The middle step ensures that every worker that could become leader writes with a fencable producer before any worker runs exactly-once tasks, so old-mode and new-mode workers never mix during a roll.
> 4. It still runs on the transactional path, because every source task on an enabled worker does, but it does not get exactly-once results. The default `requested` performs no check; only `required` makes Connect refuse a connector that does not declare support.
> 5. The consumer reads with the default `isolation.level=read_uncommitted`, so it saw records from the transaction that was aborted by the crash, and then saw them again when the restarted task wrote them in a committed transaction.
> 6. It calls `flush()`, which must make all records given to `put()` durable, and returns all current offsets as safe to commit. Connectors that buffer and write in larger units override `preCommit()` to return only the offsets of data that is already durable, so a crash never commits past buffered data.
> 7. The precondition is target state `STOPPED` with zero tasks: a paused connector still has tasks that hold positions in memory. After stopping, the request can fail with 409 while the rebalance caused by the stop is pending, with the zombie-tasks error if a sink task's consumer is still in the group, or because the connector's `alterOffsets()` rejects the change (or the exactly-once fencing round fails).
> 8. Its group's offsets expired 7 days after the group became empty (`offsets.retention.minutes`), so it starts at `earliest` and re-writes everything still retained in its topics. After three days the offsets would still exist and it would resume where the deleted connector stopped.

**Next:** [[11 - Running Connect]]
