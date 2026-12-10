#kafka #clients

# Producers

> [!abstract] What you will learn
> - What happens inside the Java producer between `send()` and the broker's response: serializer, partitioner, record accumulator, sender thread.
> - How the built-in partitioner picks a partition for keyed and unkeyed records in Kafka 4.x, and what changed from older versions.
> - How `batch.size`, `linger.ms`, compression and `buffer.memory` trade latency for throughput, with the arithmetic.
> - What `acks`, retries, `delivery.timeout.ms` and idempotence each guarantee, and how they interact with ordering.
> - How transactions work end to end (transaction coordinator, producer epochs, markers, the last stable offset), well enough to reason about exactly-once in Connect and Streams.
> - Which errors the producer retries by itself and which ones your code (or Connect) must handle.
> - Every producer default in 4.3.2 that matters, what changed in 4.x, and where the docs and code disagree.

## Summary

A producer is a client that appends records to topics. In the Java client (the one Kafka Connect, Kafka Streams and most JVM applications use) `send()` does not talk to the network. It serializes the record, picks a partition, and appends it to an in-memory record batch for that partition. A background sender thread collects ready batches, groups them by the broker that leads each partition, and sends one produce request per broker. The broker's answer completes each record's future and runs its callback.

Almost every producer setting is a dial on that pipeline. `batch.size` and `linger.ms` decide how full a batch gets before it leaves. `compression.type` shrinks whole batches. `buffer.memory` caps how much can wait in memory. `acks` decides what the leader waits for before it answers. `delivery.timeout.ms` bounds the whole life of a record, retries included.

Kafka 4.x producers are safe by default: `acks=all`, unlimited retries bounded by a 2-minute delivery timeout, and idempotence on, which means retries cannot write duplicates or reorder records within a partition. The 4.0 release changed the default `linger.ms` from 0 to 5 ms and made a conflicting `max.in.flight.requests.per.connection` an error instead of a silent fallback.

Transactions extend idempotence across partitions and across restarts. A transactional producer writes to several partitions, and optionally commits a consumer's offsets, as one atomic unit. Consumers with `isolation.level=read_committed` see either all of it or none of it. This is the building block for exactly-once processing in Kafka Streams ([[18 - Stream Processing]]) and for exactly-once source connectors in Kafka Connect ([[10 - Connect Delivery Guarantees]]).

This file uses the vocabulary of [[01 - How Kafka Works]]: record, record batch, partition, leader, ISR (in-sync replicas), high watermark, last stable offset, committed, transaction coordinator.

## The producer pipeline

```mermaid
flowchart LR
  subgraph app["Application threads"]
    S["send(record, callback)"]
    I["Interceptors"]
    SER["Key and value serializers"]
    PART["Partitioner"]
  end
  subgraph acc["Record accumulator (buffer.memory)"]
    Q0["orders-0: batch, batch"]
    Q1["orders-1: batch"]
    Q2["orders-2: batch"]
  end
  subgraph snd["Sender thread"]
    R["Ready check: full, linger expired, flush, memory pressure"]
    D["Drain: group batches by leader broker"]
    N["Network client: up to max.in.flight requests per connection"]
  end
  B1["Broker 1"]
  B2["Broker 2"]
  S --> I --> SER --> PART --> acc
  acc --> R --> D --> N
  N -- "ProduceRequest" --> B1
  N -- "ProduceRequest" --> B2
  B1 -- "response: offsets or error" --> N
  N -- "complete futures, run callbacks, retry or fail" --> app
```

Step by step (`KafkaProducer.java` class and `send()` javadoc; `RecordAccumulator.java`):

1. **Interceptors.** Any classes in `interceptor.classes` see the record first and may change it. There are none by default.
2. **Metadata.** The producer needs the topic's partition list and leaders. The first send to a topic can block for up to `max.block.ms` (default 60000) while it fetches them. Metadata for a topic that has not been produced to for `metadata.max.idle.ms` (default 300000) is dropped, so the next send fetches it again.
3. **Serialization.** `key.serializer` and `value.serializer` turn objects into bytes. They have no defaults; you must set both. Schema-aware serializers (Avro, Protobuf, JSON Schema) are covered in [[16 - Schemas and Schema Registry]].
4. **Size check.** A serialized record larger than `max.request.size` (default 1048576) or `buffer.memory` fails at once with `RecordTooLargeException` (`KafkaProducer.ensureValidRecordSize`).
5. **Partitioning.** Explained in the next section.
6. **Append.** The record goes into the newest open batch for its partition, or a new batch if that one is full. A new batch is allocated at `batch.size` bytes, or larger if one record needs more (`RecordAccumulator.java` line 329). If no memory is free, `send()` blocks for up to `max.block.ms` and then fails with `BufferExhaustedException`.
7. **Ready check.** The sender thread considers a partition's batch ready when it is full, when it has waited `linger.ms`, when the accumulator is out of memory and threads are waiting, or when the producer is flushing or closing (`RecordAccumulator.ready()` javadoc).
8. **Drain and send.** Ready batches are grouped by leader broker. One ProduceRequest per broker carries one batch per partition, up to `max.request.size`. At most `max.in.flight.requests.per.connection` (default 5) requests can be unanswered on one connection.
9. **Completion.** On success each record's future completes with its partition and offset, and callbacks run. On a retriable error the batch goes back into the queue. On a fatal error, or when `delivery.timeout.ms` runs out, the future fails with the exception.

Two facts from the javadoc matter for application code:

- `send()` is asynchronous. It returns as soon as the record is buffered. Calling `.get()` on the returned future makes it synchronous, at a large cost in throughput.
- Callbacks run on the producer's single I/O (sender) thread, so a slow callback delays sending for every thread that shares the producer. Callbacks for records to the same partition run in order. Since 4.1, calling `flush()` inside a callback throws a `KafkaException` because it would deadlock (`docs/getting-started/upgrade.md`, 4.1.0 Producer notes).

The producer is thread-safe, and the javadoc says sharing one instance across threads "will generally be faster than having multiple instances". `close()` blocks until all previously sent requests complete. Not closing a producer leaks its buffer memory and its sender thread.

## Partitioning

### How a partition is chosen in 4.x

`KafkaProducer.partition()` decides in this order (`KafkaProducer.java` lines 1469-1489, matching the `partitioner.class` docs):

| Case | Partition |
|---|---|
| The record names a partition | That partition. |
| `partitioner.class` is set | Whatever the custom partitioner returns. |
| The record has a key and `partitioner.ignore.keys=false` (default) | `murmur2(serialized key bytes)`, made positive, modulo the topic's total number of partitions (`BuiltInPartitioner.partitionForKey`). |
| No key, or `partitioner.ignore.keys=true` | The built-in "sticky" logic below picks one. |

Keyed records are the basis of per-key ordering: the same key always maps to the same partition, as long as the partition count does not change. The hash uses the count of all partitions, not only the ones with a live leader. So when a partition's leader is unavailable, keyed records for it wait in the buffer (and may time out) rather than move to another partition. That is what keeps per-key order.

> [!warning] Adding partitions remaps keys
> The docs warn that with `hash(key) % number_of_partitions`, increasing the partition count sends existing keys to different partitions, "potentially affecting message ordering guarantees for existing keys", and Kafka does not move existing data (`docs/operations/basic-kafka-operations.md`, "Modifying topics"). Pick the partition count of a keyed topic up front ([[07 - Operations and Upgrades]]).

### Unkeyed records: the built-in sticky partitioner

For unkeyed records the producer does not spread records one by one. It "sticks" to one partition until at least `batch.size` bytes have gone to it, then switches (`partitioner.class` docs). Sticking fills batches faster, so the producer sends fewer, larger batches. Over time each partition gets roughly the same number of bytes.

What the code adds to the docs (`BuiltInPartitioner.java`):

- The switch happens after between 1× and 2× `batch.size` bytes. The producer avoids switching while the current batch is not yet ready to send, so it does not leave small fragments behind, but it always switches by 2× `batch.size`.
- With `partitioner.adaptive.partitioning.enable=true` (default) the next partition is a weighted random choice. Partitions whose queues of unsent batches are shorter are more likely, so brokers that drain faster get more data. Without load information it picks uniformly at random among partitions that have a leader.
- With `partitioner.availability.timeout.ms` above 0 (default 0, off), a partition whose broker has not accepted produce requests for that long is skipped for unkeyed records.

Neither adaptive setting has any effect when a custom `partitioner.class` is set (`ProducerConfig` docs for both).

### What changed from older producers

| Version | Change | Source |
|---|---|---|
| 4.0 | `org.apache.kafka.clients.producer.internals.DefaultPartitioner` and `org.apache.kafka.clients.producer.UniformStickyPartitioner` were removed. Their behaviour is built into the producer when `partitioner.class` is unset. Configs that still name them fail at startup with a `ConfigException`: "Class ... could not be found" (`ConfigDef.java`). | `upgrade.md`, 4.0.0 removals |
| 4.0 | The `onNewBatch` method was removed from the `Partitioner` interface. Custom partitioners written against it must be rebuilt. | `upgrade.md`, 4.0.0 removals |
| 4.2 | The misspelt Java constant `PARTITIONER_ADPATIVE_PARTITIONING_ENABLE_CONFIG` was deprecated in favour of `PARTITIONER_ADAPTIVE_PARTITIONING_ENABLE_CONFIG`. The property name `partitioner.adaptive.partitioning.enable` did not change. | `upgrade.md`, 4.2.0 |

The remaining built-in alternative is `org.apache.kafka.clients.producer.RoundRobinPartitioner`, which sends consecutive records to different partitions and ignores keys. The docs warn of "a known issue that will cause uneven distribution when a new batch is created" (KAFKA-9965). **Rule of thumb:** there is rarely a reason to use it. Use the default, or set `partitioner.ignore.keys=true` if you need keys in the record but do not want them to choose the partition.

> [!info] Clients in other languages
> Non-Java clients (for example those built on librdkafka) use their own default partitioners and hash functions, so the same key can land in a different partition than with the Java client. This file describes the Java client. Check your client's documentation before mixing producers in different languages on one keyed topic.

### Producers and availability zones

The producer always writes to the partition leader, wherever it is. The 4.3.2 producer has no `client.rack` setting (it is absent from the `ProducerConfig` definitions), so on EKS (Amazon Elastic Kubernetes Service) about two thirds of produce traffic from a pod crosses availability zones when leaders are spread evenly over three zones. Cross-zone cost is modelled in [[05 - Hardware and Sizing on AWS]].

## Batching, linger and compression

### batch.size and linger.ms

| Setting | Default | Meaning |
|---|---|---|
| `batch.size` | 16384 (16 KiB) | Upper bound of one partition's batch in bytes. The buffer is allocated at this size up front. `0` disables batching, which the code treats as a batch size of 1 byte, so every record gets its own batch (`KafkaProducer.java` line 437). |
| `linger.ms` | 5 | How long a not-yet-full batch may wait for more records. Changed from 0 to 5 in 4.0 "as the efficiency gains from larger batches typically result in similar or lower producer latency despite the increased linger" (`ProducerConfig` `linger.ms` docs; `upgrade.md` 4.0.0). |

A batch leaves when it reaches `batch.size` or when it has waited `linger.ms`, whichever comes first. Under heavy load batches fill before linger expires, so linger adds nothing. Under light load linger adds up to its value in latency. The docs add that "broker backpressure can result in a higher effective linger time than this setting": while `max.in.flight.requests.per.connection` requests are already waiting on a connection, new batches for that broker wait too and keep filling.

Batching helps the broker as much as the producer. Each produce request costs the broker a network read, a queue slot, CRC (checksum) validation and an append per partition ([[01 - How Kafka Works]], "How a produce request flows"). Fewer, larger batches mean fewer requests per byte.

### compression.type

| Setting | Default | Meaning |
|---|---|---|
| `compression.type` | `none` | Codec for whole batches: `none`, `gzip`, `snappy`, `lz4`, `zstd`. |
| `compression.gzip.level` | -1 (the library's default level) | Valid 1 to 9, or -1. |
| `compression.lz4.level` | 9 | Valid 1 to 17. |
| `compression.zstd.level` | 3 | Valid -131072 to 22. |

Levels are from `CompressionType.java`; the config docs only say "the compression level to use".

Compression works on full batches, so "more batching means better compression" (`compression.type` docs). Records in one batch often share field names and repeated values, which compress well together. The broker keeps the producer's codec when the topic's `compression.type` is `producer` (the default) and stores and serves the batch still compressed. A different topic codec makes the broker recompress every batch ([[01 - How Kafka Works]]). The Strimzi tuning guide notes that compression happens on the thread that calls `send()` (`documentation/modules/managing/con-producer-config-properties.adoc`).

**Rule of thumb:** for JSON or Avro event data, `lz4` or `zstd` usually cut network and disk use several-fold for modest CPU. The ratio depends entirely on your data, so measure it: the producer metric `compression-rate-avg` reports compressed size divided by uncompressed size per batch. Test by producing a representative sample with `kafka-producer-perf-test.sh` and each codec, and compare that metric and the producer's CPU.

### Memory: buffer.memory and max.block.ms

`buffer.memory` (default 33554432, 32 MiB) caps the bytes waiting in the accumulator. When it is full, `send()` blocks for up to `max.block.ms` (default 60000) and then fails with `BufferExhaustedException`, which is a kind of `TimeoutException`. The docs say this "is not a hard bound" on total producer memory, because compression buffers and in-flight requests use more.

The buffer fills when records arrive faster than brokers accept them: a broker restart, a leader election, a slow follower holding up `acks=all`, or quota throttling. Unsent records are only in memory. If the process dies, they are gone; the Strimzi guide says the same ("there is a risk of unsent data in the buffer being lost").

On Kubernetes, the container's memory limit must cover the JVM (Java virtual machine) heap, and the heap must hold `buffer.memory` plus the application's own needs. **Rule of thumb:** heap of at least twice `buffer.memory` for a dedicated producer process; check with the `buffer-available-bytes` and `bufferpool-wait-ratio` metrics under a broker restart.

## Acknowledgements, retries and timeouts

### acks

| `acks` | The leader responds when | Can lose an acknowledged record? |
|---|---|---|
| `0` | Never; the record is "considered sent" once it is in the socket buffer. Offsets come back as -1, and retries have no effect. | Yes, any failure. |
| `1` | It has written the record to its own log. | Yes, if the leader fails before followers copy it. |
| `all` (`-1`), the default | Every current ISR member has it, and the ISR is at least the topic's `min.insync.replicas`. | Not while one ISR member survives (the `acks` docs). |

`acks=all` alone does not guarantee several copies. It waits for the current ISR, which can shrink to the leader alone. Pair it with `min.insync.replicas=2` on RF 3 topics, so that writes are refused (`NotEnoughReplicasException`) rather than stored on a single replica ([[01 - How Kafka Works]], "acks and min.insync.replicas"; [[04 - Storage and Retention]]).

### The timeouts and what each bounds

```mermaid
flowchart LR
  A["send() called"] -->|"max.block.ms: metadata wait + buffer wait"| B["Record in accumulator"]
  B -->|"linger.ms: batching wait"| C["Batch sent"]
  C -->|"request.timeout.ms: one attempt"| D["Response or retry"]
  D -->|"retry.backoff.ms to retry.backoff.max.ms"| C
  B -.->|"delivery.timeout.ms: from send() returning to success or failure, retries included"| E["Callback"]
  D --> E
```

| Setting | Default | Bounds |
|---|---|---|
| `max.block.ms` | 60000 | How long `send()`, `partitionsFor()` and the transaction methods may block: metadata fetch plus waiting for buffer memory. Time spent in serializers or a custom partitioner does not count. |
| `linger.ms` | 5 | Batching delay. |
| `request.timeout.ms` | 30000 | One request's wait for a response. The docs say it "should be larger than `replica.lag.time.max.ms`" (broker default 30000) to reduce duplicates from unnecessary retries. |
| `delivery.timeout.ms` | 120000 | The whole time from `send()` returning to the callback: waiting in the buffer, every attempt and every backoff. Must be at least `linger.ms` + `request.timeout.ms`. |
| `retries` | 2147483647 | Number of resends of a batch that fails with a retriable error. The docs advise leaving it unset and using `delivery.timeout.ms` instead. |
| `retry.backoff.ms` | 100 | First wait before a retry. Grows exponentially per failure. |
| `retry.backoff.max.ms` | 1000 | Ceiling for that wait, with ±20% random jitter so that clients do not retry in lockstep. |

If you explicitly set `delivery.timeout.ms` below `linger.ms` + `request.timeout.ms`, the producer refuses to start with a `ConfigException`. If you lowered only `request.timeout.ms` or raised `linger.ms` so that the default is too small, it raises `delivery.timeout.ms` to the sum and logs a warning (`KafkaProducer.configureDeliveryTimeout`, lines 581-600).

The default `request.timeout.ms` and the broker's `replica.lag.time.max.ms` are both 30000, so the defaults sit at, not above, the docs' advice. With idempotence on (the default) a retry after a timeout cannot write a duplicate, so this matters mainly for non-idempotent producers such as Connect source tasks (see below).

### What gets retried

The producer retries a batch only if the error is retriable, the batch has not passed `delivery.timeout.ms`, and it has not used up `retries` (`Sender.canRetry`). Errors fall into these groups (class hierarchy in `clients/src/main/java/org/apache/kafka/common/errors`):

| Error | Retried automatically? | Typical cause | What your code should do |
|---|---|---|---|
| `NotLeaderOrFollowerException`, `UnknownTopicOrPartitionException` | Yes, after a metadata refresh | Leadership moved; topic just created | Nothing, unless it persists. |
| `NotEnoughReplicasException`, `NotEnoughReplicasAfterAppendException` | Yes | ISR below `min.insync.replicas` | Alert; fix the brokers. |
| `TimeoutException` (request or delivery) | Request timeouts yes; a delivery timeout is final | Broker slow or unreachable | Log and decide: resend, park, or stop. |
| `BufferExhaustedException` | No (thrown from `send()`'s future after `max.block.ms`) | Producing faster than brokers accept | Slow down, raise `buffer.memory`, or find the broker problem. |
| `RecordTooLargeException` | No | Record above `max.request.size`, or batch above the topic's `max.message.bytes` | Fix the size limits (worked example 4). If a multi-record batch is rejected as too large, the producer first splits it and retries the halves (`Sender.java` line 676). |
| `InvalidTimestampException` | No | Record timestamp more than `message.timestamp.after.max.ms` in the future (default 1 hour since 4.0) or more than `message.timestamp.before.max.ms` in the past | Fix the producer's clock or timestamps. |
| `TopicAuthorizationException`, `ClusterAuthorizationException` | No | Missing ACLs (access control lists) | Fix the ACLs ([[19 - Security, Monitoring and the Wider Family]]). |
| `SerializationException` | No, thrown from `send()` itself | Serializer cannot encode the object | Fix the data or schema. |
| `OutOfOrderSequenceException` | No | The broker saw a gap in an idempotent producer's sequence numbers | Close the producer and create a new one (javadoc). |

Two consequences:

- **Infinite retries are not infinite.** With defaults, a record that cannot be delivered fails after 2 minutes with a `TimeoutException` in its callback. Applications that ignore callbacks lose those records silently. Always check the callback or the future.
- **Your own resend is a new record.** Idempotence deduplicates the producer's internal retries only. The javadoc warns that application-level re-sends "cannot be de-duplicated".

## Ordering and idempotence

### Why retries used to reorder and duplicate

Without idempotence, two problems appear as soon as retries are on:

- **Duplicates.** The leader appends a batch, but the response is lost or times out. The producer resends, and the batch is appended twice.
- **Reordering.** With more than one request in flight, batch 1 fails and is retried while batch 2 succeeds, so batch 2's records land first (`retries` and `max.in.flight.requests.per.connection` docs).

### How the idempotent producer fixes both

With `enable.idempotence=true` the producer first gets a producer ID (PID) and epoch from a broker (the InitProducerId request). Every batch then carries the PID, the epoch and a sequence number per partition. The broker keeps, for each producer and partition, metadata about the last 5 batches it appended. It drops a batch it has already appended (a duplicate) and rejects one with a gap in sequence numbers (design doc, "Message Delivery Semantics"; `max.in.flight.requests.per.connection` docs). The batch header fields `producerId`, `producerEpoch` and `baseSequence` are described in [[01 - How Kafka Works]].

That is why idempotence requires at most 5 requests in flight: "broker only retains at most 5 batches for each producer". Within that limit the docs say ordering "will be preserved" for any value.

The guarantee has limits, all documented:

- It covers retries inside one producer session. A new producer instance gets a new PID, so a record resent after a restart is a new record. Transactions remove this limit for the cases they cover.
- It covers one partition at a time. Atomic writes across partitions need transactions.
- The broker forgets a producer ID after `producer.id.expiration.ms` (default 86400000, one day) without writes from it, or sooner if retention deletes its last write. The broker docs say setting it at least as high as `delivery.timeout.ms` "can help prevent expiration during retries" (`TransactionLogConfig.PRODUCER_ID_EXPIRATION_MS_DOC`).

### Idempotence is on by default, with conditions

`enable.idempotence` defaults to `true` (since 3.0, per the `KafkaProducer` javadoc). It requires `acks=all`, `retries` > 0 and `max.in.flight.requests.per.connection` ≤ 5. What happens on a conflict depends on which setting conflicts and whether you set `enable.idempotence` yourself (`ProducerConfig.postProcessAndValidateIdempotenceConfigs`, lines 591-651; `upgrade.md` 4.0.0):

| Your config | `enable.idempotence` not set | `enable.idempotence=true` set explicitly |
|---|---|---|
| `acks=0` or `acks=1` | Idempotence silently turns off (logged at INFO). | `ConfigException`: producer does not start. |
| `retries=0` | Idempotence silently turns off (logged at INFO). | `ConfigException`. |
| `max.in.flight.requests.per.connection` > 5 | `ConfigException` since 4.0. Earlier versions fell back to non-idempotent. | `ConfigException`. |
| `transactional.id` set but idempotence ended up off | `ConfigException`: "Cannot set a transactional.id without also enabling idempotence." | n/a |

> [!warning] max.in.flight above 5 now stops the producer from starting
> The `enable.idempotence` reference text says that with conflicting settings and idempotence not set explicitly, "idempotence is disabled". For `max.in.flight.requests.per.connection` above 5 this is no longer true: since 4.0 the producer throws a `ConfigException` at construction. Old tuning guides that raise it to 10 or more will break a 4.x producer unless `enable.idempotence=false` is also set. See [Where documentation and code differ](#where-documentation-and-code-differ).

**Idempotence costs little.** The broker does sequence checks it already has the data for, and the producer makes one extra InitProducerId request at startup. **Rule of thumb:** leave it on. The only common reason to turn it off is a broker or proxy that does not support it, or the ACL (access control list) setup described below.

### ACLs for idempotent producers

The authorization docs list `IdempotentWrite` on the Cluster resource as required for an idempotent produce (`docs/security/authorization-and-acls.md`). The Kafka Connect docs say that ACL "has been deprecated as of 2.8 and will only be necessary for Connect clusters running on pre-2.8 Kafka clusters" (`docs/kafka-connect/user-guide.md`). The 4.3.2 code agrees with the Connect page: InitProducerId without a transactional ID is allowed with either `IdempotentWrite` on the cluster or `Write` on any topic, and produce requests do not check `IdempotentWrite` at all (`KafkaApis.scala`, `handleInitProducerIdRequest` lines 1616-1617; `handleProduceRequest`). So a producer with only `Write` and `Describe` on its topics, like the Strimzi example user in `packaging/examples/user/kafka-user.yaml`, works with idempotence on. This difference is logged in the Debugging section.

### Ordering without idempotence

If you must turn idempotence off and still need order within a partition, set `max.in.flight.requests.per.connection=1`. That is the documented alternative, and the Strimzi guide shows it. It costs throughput, because each connection waits for one response before sending the next request.

### What Connect's source producers use

Kafka Connect builds its own producer config for source tasks and overrides several producer defaults. The Connect docs do not list these; the code at `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/Worker.java` (`baseProducerConfigs`, lines 844-862) sets:

| Setting | Connect's value | Plain producer default |
|---|---|---|
| `enable.idempotence` | `false` | `true` |
| `acks` | `all` | `all` |
| `max.in.flight.requests.per.connection` | `1` | `5` |
| `delivery.timeout.ms` | `2147483647` | `120000` |
| `max.block.ms` | `9223372036854775807` (Long.MAX_VALUE) | `60000` |

The code comment explains that idempotence is off "to ensure Connect continues to work with many Kafka broker versions". The result is ordered, at-least-once delivery that retries practically forever: a source task never drops a record because of a timeout, but duplicates are possible after retries. Worker-level `producer.*` settings and per-connector `producer.override.*` settings replace these values ([[11 - Running Connect]]). Exactly-once source support uses transactional producers instead ([[10 - Connect Delivery Guarantees]]).

## Transactions and exactly-once

### What a transaction gives you

A transactional producer can write records to many partitions, and add a consumer group's offsets, so that "either all messages are successfully written or none of them are" (design doc, "Message Delivery Semantics"). Kafka uses this for read-process-write pipelines: consume from topic A, write results to topic B, and commit the input offsets, all in one transaction. If anything fails, the transaction aborts, the output is never seen by `read_committed` consumers, and the input offsets roll back, so the input is processed again from the same place.

Kafka's docs are careful about scope:

- Exactly-once holds for reading, processing and writing Kafka topics: "the transactional producer and the consumer using read-committed isolation level can be used generally to provide exactly-once delivery when reading, processing and writing data on Kafka topics."
- Writing to other systems "generally requires cooperation with such systems". The usual pattern is to store the consumer's offset in the destination together with the data, as some Connect sink connectors do ([[10 - Connect Delivery Guarantees]], [[13 - The S3 Sink in Depth]]).
- Only the producer is transactional. The consumer just filters what it reads, according to `isolation.level` ([[03 - Consumers and Groups]]).

### The pieces

| Piece | What it is | Default or location |
|---|---|---|
| `transactional.id` | A stable name you give the producer. It survives restarts, so a new instance can finish or abort the old instance's transaction and fence it off. Setting it turns on idempotence. | No default: transactions are off. |
| Transaction coordinator | The broker that leads the `__transaction_state` partition the transactional ID hashes to. It stores each transactional ID's state. | Any broker; chosen by hash. |
| `__transaction_state` | Internal compacted topic holding transaction state. | 50 partitions (`transaction.state.log.num.partitions`), RF 3 (`transaction.state.log.replication.factor`), `min.insync.replicas` 2 (`transaction.state.log.min.isr`) (`TransactionLogConfig.java`). |
| Producer epoch | A counter per transactional ID, raised each time an instance initializes. Requests carrying an older epoch are rejected. This is "fencing". | Kept by the coordinator. |
| Transaction markers | Control batches (COMMIT or ABORT) the coordinator writes into every partition the transaction touched. | See control batches in [[01 - How Kafka Works]]. |
| Last stable offset (LSO) | The first offset in a partition that belongs to a still-open transaction. `read_committed` consumers read only up to it. | Per partition. |
| `transaction.timeout.ms` (producer) | How long a transaction may stay open before the coordinator aborts it. | 60000 |
| `transaction.max.timeout.ms` (broker) | Largest `transaction.timeout.ms` a producer may ask for; a larger value fails with `InvalidTxnTimeoutException`. | 900000 (15 minutes) |
| `transactional.id.expiration.ms` (broker) | How long the coordinator keeps an idle transactional ID. | 604800000 (7 days) |

The `transactional.id` docs note that transactions by default "require a cluster of at least three brokers", because `__transaction_state` needs RF 3. On a one- or two-broker development cluster, lower `transaction.state.log.replication.factor` and `transaction.state.log.min.isr`.

### How a transaction flows

```mermaid
sequenceDiagram
  participant P as "Transactional producer"
  participant TC as "Transaction coordinator"
  participant TS as "__transaction_state"
  participant L as "Partition leaders (output topics)"
  participant GC as "Group coordinator (__consumer_offsets)"
  P->>TC: "FindCoordinator(transactional.id)"
  P->>TC: "InitProducerId: bump epoch, finish or abort old transaction"
  TC->>TS: "write new epoch"
  Note over P: "beginTransaction() is local only"
  P->>L: "Produce batches (PID, epoch, sequence, transactional flag)"
  L->>TC: "add partition to transaction (transaction.version 2)"
  P->>TC: "AddOffsetsToTxn(group id)"
  P->>GC: "TxnOffsetCommit(offsets)"
  P->>TC: "EndTxn(commit)"
  TC->>TS: "PrepareCommit"
  TC-->>P: "commit acknowledged"
  TC->>L: "WriteTxnMarkers: COMMIT"
  TC->>GC: "WriteTxnMarkers: COMMIT"
  TC->>TS: "CompleteCommit"
```

1. **Initialize once.** `initTransactions()` finds the coordinator and sends InitProducerId. The coordinator raises the producer epoch for that transactional ID. If a previous instance left a transaction open, it is aborted; if it had begun completing, the call waits for it (`initTransactions()` javadoc). From now on, any older instance that uses the same transactional ID gets `ProducerFencedException`. This is how Kafka stops a "zombie" (an instance that was presumed dead but is still running) from writing.
2. **Begin.** `beginTransaction()` only changes local state.
3. **Send.** Records are sent as usual, in batches flagged as transactional. Each partition must be registered with the coordinator before transactional data is written to it. With the 4.x protocol (`transaction.version=2`), the partition leader does this itself with one call, instead of the client adding the partition and the leader verifying it (`docs/operations/transaction-protocol.md`, "Performance").
4. **Add offsets (read-process-write only).** `sendOffsetsToTransaction(offsets, consumer.groupMetadata())` tells the coordinator which group is involved, then sends the offsets to the group coordinator as part of the transaction. They count as committed only if the transaction commits. The consumer must have `enable.auto.commit=false` and must not commit offsets itself (javadoc).
5. **Commit or abort.** `commitTransaction()` first flushes unsent records. If any send in the transaction failed, it throws that error and does not commit. Otherwise it sends EndTxn. The coordinator records PrepareCommit, writes COMMIT markers to every partition in the transaction and to `__consumer_offsets`, then records CompleteCommit. `abortTransaction()` does the same with ABORT markers.

`commitTransaction()` returns once the coordinator has recorded the decision; marker writing finishes asynchronously. The transaction-protocol page notes that the client can start adding partitions to its next transaction before the markers are written; the broker then retries internally on `CONCURRENT_TRANSACTIONS`, which can show up as higher produce latency.

The coordinator's states, from `transaction-coordinator/src/main/java/org/apache/kafka/coordinator/transaction/TransactionState.java` (the docs do not list them), are what `kafka-transactions.sh describe` shows: `Empty`, `Ongoing`, `PrepareCommit`, `PrepareAbort`, `CompleteCommit`, `CompleteAbort`, `PrepareEpochFence`, and `Dead` for an expired ID.

### What consumers see

| Consumer `isolation.level` | Reads up to | Records from aborted transactions | Records from open transactions |
|---|---|---|---|
| `read_uncommitted` (default) | High watermark | Delivered | Delivered |
| `read_committed` | LSO | Filtered out | Held back until the transaction ends |

Markers take up offsets, so a transactional topic has gaps in its offsets, and consumer lag computed as "end offset minus committed offset" counts markers too. An open transaction holds back the LSO of every partition it wrote to. A producer that begins a transaction and then hangs stalls all `read_committed` consumers of those partitions until the coordinator aborts it after `transaction.timeout.ms`. The `transaction.max.timeout.ms` docs give this as the reason for the cap: a large timeout "can stall consumers reading from topics included in the transaction". Consumer details are in [[03 - Consumers and Groups]].

### The 4.x transaction protocol (transaction.version 2)

Kafka 4.0 brought "Transactions Server-Side Defense" (KIP-890, a Kafka Improvement Proposal). With it, the producer epoch is bumped on every transaction, "to ensure every transaction includes the intended messages and duplicates are not written as part of the next transaction" (`docs/operations/transaction-protocol.md`).

- It is controlled by the cluster feature `transaction.version`. Level 2 is the latest production level in 4.3.2 (`server-common/.../TransactionVersion.java`). New clusters get it, and an upgraded cluster enables it when the upgrade is finalized with `kafka-features.sh upgrade --release-version 4.x` (`upgrade.md`, 4.0.0).
- Clients 4.0 and newer switch to it at the start of the next transaction after they notice the server supports it. No restart is needed, and downgrading is safe (`transaction-protocol.md`).
- Brokers can be tuned with `add.partitions.to.txn.retry.backoff.ms` and `add.partitions.to.txn.retry.backoff.max.ms` for the internal retries mentioned above.
- Independently of the protocol version, `transaction.partition.verification.enable` (broker, default `true`) makes the leader check that a partition was added to the transaction before accepting transactional data (`TransactionLogConfig.java`).

How Strimzi sets and upgrades feature versions is covered in [[06 - Kafka on Kubernetes with Strimzi]] and [[07 - Operations and Upgrades]].

### Handling transaction errors

The design doc ("Using Transactions") sorts transactional errors into categories:

| Category | Meaning | What to do |
|---|---|---|
| Retriable | Temporary; the client retries internally. | Nothing. |
| Refresh-retriable | Needs a metadata refresh, then retried internally. | Nothing. |
| Abortable (`TransactionAbortableException`) | The transaction cannot commit. | Call `abortTransaction()`, rewind the consumer to the last committed offsets, process again. |
| Application-recoverable (`ProducerFencedException`, `InvalidProducerEpochException`) | This producer instance can no longer be used. | Close the producer, create a new one, and restart processing from committed offsets. |
| Invalid configuration | A configuration problem. | Fix it; the producer need not restart. |
| Other `KafkaException` | Everything else. | Application-specific. |

The upgrade notes add that applications "should treat timeouts as reasons to abort the ongoing transaction", because retrying after a `TimeoutException` risks duplicates (`upgrade.md`, 4.0.0, KIP-890 and KIP-1050). The `send()` javadoc also lists `OutOfOrderSequenceException`, `UnsupportedVersionException` and `AuthorizationException` as fatal for a transactional producer: the only option left is `close()`.

The design doc's simplest policy: on any error, discard and recreate both producer and consumer. The consumer group then rebalances and resumes from the last committed offset, which is exactly the state before the failed transaction.

> [!tip] One producer per consumer
> The design doc recommends "one producer instance for each consumer instance" when combining transactions with consumer-group rebalancing. Passing `consumer.groupMetadata()` to `sendOffsetsToTransaction` lets the group coordinator fence a producer whose consumer has been kicked out of the group, so you do not need a separate transactional ID per input partition. That stronger fencing needs brokers 2.5 or newer, which every 4.x cluster is (javadoc).

### Choosing a transactional.id

The javadoc says the transactional ID "should be unique to each producer instance running within a partitioned application" and would "typically be derived from the shard identifier". Two live instances with the same ID fence each other, one after the other. **Rule of thumb** that follows: derive it from something stable per instance, such as a StatefulSet pod ordinal (`orders-enricher-0`, `orders-enricher-1`), not from a random UUID. A random ID on each restart gives up fencing of the previous instance: its open transaction is only aborted when `transaction.timeout.ms` passes. Kafka Connect and Kafka Streams generate transactional IDs for you ([[10 - Connect Delivery Guarantees]], [[18 - Stream Processing]]).

### Two-phase commit with an external coordinator

`transaction.two.phase.commit.enable` (producer and broker, default `false`) lets a producer take part in a two-phase commit (2PC) run by an external transaction manager. Such transactions "never expire", so `transaction.timeout.ms` may not be set with it, and the broker must allow it with the same-named broker setting (`ProducerConfig.java` lines 638-650; `TransactionStateManagerConfig.java`). The 4.3 docs say nothing more about using it; treat it as a specialist feature.

> [!question] Verify against current documentation
> How 2PC participation is used in practice (client API calls, recovery steps, ACLs beyond the `TWO_PHASE_COMMIT` check seen in `KafkaApis.scala`) is not described in the 4.3.2 docs. Check the current Kafka documentation before relying on it.

## Throughput versus latency

The documented trade-off (design doc, "Asynchronous send") is "a small amount of additional latency for better throughput". The settings that move it:

| Goal | Change | Why | Cost |
|---|---|---|---|
| More throughput per broker | Raise `linger.ms` (10-100) and `batch.size` (64-256 KiB) | Fuller batches, fewer requests | Up to `linger.ms` extra latency at low load; more memory per active partition |
| Less network and disk | `compression.type=lz4` or `zstd` | Smaller batches | Producer CPU; consumer CPU to decompress |
| Lower latency at low load | `linger.ms=0` | Sends at once | Smaller batches, more broker requests |
| Survive longer broker stalls | Raise `buffer.memory`, keep `delivery.timeout.ms` ≥ the stall | Room to buffer | Memory; more data lost if the process dies |
| Lower tail latency on `acks=all` | Fix slow followers; do not drop to `acks=1` first | Produce waits for the slowest ISR member ([[01 - How Kafka Works]]) | — |

**Rule of thumb, from how batching works:** look at per-partition rate, not total rate. A producer writing 10 MB/s spread over 200 partitions sends only 50 KB/s to each, so a 16 KiB batch takes 330 ms to fill and linger decides batch size. Worked example 1 shows the arithmetic.

The Strimzi tuning guide adds a measurement point worth keeping: over a long period, high-percentile latency "is dominated by behavior around broker restarts", so benchmark through a rolling restart, not only in steady state.

`kafka-producer-perf-test.sh` is the documented tool for trying settings. In 4.2 its options were renamed: use `--bootstrap-server` and `--command-property` instead of `--producer-props` (`upgrade.md`, 4.2.0).

## Configuration reference: every producer setting that matters

All defaults are from `clients/src/main/java/org/apache/kafka/clients/producer/ProducerConfig.java` and `CommonClientConfigs.java` at 4.3.2, which generate the docs page `docs/configuration/producer-configs.md`.

| Setting | Default | Notes |
|---|---|---|
| `bootstrap.servers` | none (required) | A few broker addresses for the first connection ([[01 - How Kafka Works]]). |
| `key.serializer`, `value.serializer` | none (required) | |
| `client.id` | `""` | If unset, the code uses `producer-<n>`, or `producer-<transactional.id>` for transactional producers (`ProducerConfig.maybeOverrideClientId`). Set it: it names the producer in broker logs, quotas and metrics. |
| `acks` | `all` | |
| `enable.idempotence` | `true` | |
| `retries` | 2147483647 | |
| `max.in.flight.requests.per.connection` | 5 | Must be ≤ 5 with idempotence. |
| `delivery.timeout.ms` | 120000 | |
| `request.timeout.ms` | 30000 | |
| `retry.backoff.ms` / `retry.backoff.max.ms` | 100 / 1000 | |
| `max.block.ms` | 60000 | |
| `batch.size` | 16384 | |
| `linger.ms` | 5 | Was 0 before 4.0. |
| `compression.type` | `none` | |
| `compression.gzip.level` / `.lz4.level` / `.zstd.level` | -1 / 9 / 3 | |
| `buffer.memory` | 33554432 | |
| `max.request.size` | 1048576 | Also caps the uncompressed size of one batch. |
| `partitioner.class` | none (built-in) | |
| `partitioner.ignore.keys` | `false` | |
| `partitioner.adaptive.partitioning.enable` | `true` | |
| `partitioner.availability.timeout.ms` | 0 | |
| `transactional.id` | none | |
| `transaction.timeout.ms` | 60000 | |
| `transaction.two.phase.commit.enable` | `false` | |
| `metadata.max.age.ms` | 300000 | Forced metadata refresh interval. New partitions are found within this time. |
| `metadata.max.idle.ms` | 300000 | |
| `metadata.recovery.strategy` | `rebootstrap` | Go back to `bootstrap.servers` if every known broker is unreachable. |
| `metadata.recovery.rebootstrap.trigger.ms` | 300000 | |
| `send.buffer.bytes` / `receive.buffer.bytes` | 131072 / 32768 | TCP socket buffers; -1 uses the OS default. |
| `connections.max.idle.ms` | 540000 | Set below the broker's 10 minutes so the client closes first (code comment). |
| `socket.connection.setup.timeout.ms` / `.max.ms` | 10000 / 30000 | |
| `reconnect.backoff.ms` / `reconnect.backoff.max.ms` | 50 / 1000 | |
| `interceptor.classes` | empty | |
| `enable.metrics.push` | `true` | Sends client metrics to the cluster only if a broker-side subscription matches this client. |
| `security.protocol` | `PLAINTEXT` | TLS and SASL in [[19 - Security, Monitoring and the Wider Family]]. |

## Worked examples

### 1. Why keys make batching harder

> [!info] Illustrative. Built from the `batch.size` and `linger.ms` docs and the sticky partitioner logic in `BuiltInPartitioner.java`. It ignores per-record overhead and compression, and assumes records arrive evenly.

A service sends 2,000 records/s of 500 bytes each, so 2,000 × 500 = 1,000,000 bytes/s (1 MB/s), to a topic with 24 partitions. Defaults: `batch.size` 16,384, `linger.ms` 5.

**Keyed, keys spread evenly.** Each partition gets 2,000 / 24 ≈ 83.3 records/s. In 5 ms that is 83.3 × 0.005 ≈ 0.42 records, so almost every batch leaves with a single record. The producer sends about 2,000 batches/s, each about 500 bytes.

Raise `linger.ms` to 50: 83.3 × 0.05 ≈ 4.2 records, about 2,100 bytes per batch. Batches per second drop to 24 partitions / 0.05 s = 480, about four times fewer. The price is up to 50 ms extra latency.

**Unkeyed, sticky partitioner.** All records go to one partition until about 16 KiB has gone there. In 5 ms the producer gets 2,000 × 0.005 = 10 records, 5,000 bytes, all for the same partition. So each batch carries about 10 records, and the producer sends about 200 batches/s, ten times fewer than the keyed case with the same settings.

Lesson: per-partition rate drives batching. Use keys when you need per-key order or compaction, not by habit.

### 2. Sizing buffer.memory for a broker restart

> [!info] Illustrative. Built from the `buffer.memory` and `max.block.ms` docs. Rates are placeholders.

A producer writes 20 MB/s (20,000,000 bytes/s). Default `buffer.memory` = 33,554,432 bytes.

- If every partition stalls (for example a leader election storm), the buffer fills in 33,554,432 / 20,000,000 ≈ 1.7 s.
- After that `send()` blocks for up to `max.block.ms` = 60 s, then fails with `BufferExhaustedException`.

To absorb a 10 s stall without blocking: 20,000,000 × 10 = 200,000,000 bytes, so set `buffer.memory` to about 200 MB (for example `209715200`, 200 MiB). By the heap rule of thumb above, that producer wants a heap of about 400 MiB, and the pod's memory limit must be above the heap plus JVM overhead. If blocking `send()` for a while is acceptable, keep the default and rely on `max.block.ms` instead.

In practice a single broker restart stalls only the partitions that broker led, and only until leaders move, which a clean controlled shutdown makes quick ([[07 - Operations and Upgrades]]). Watch `bufferpool-wait-ratio` during a rolling restart to see whether the buffer was ever full.

### 3. How long a record can take to fail

> [!info] Illustrative. Built from the timeout and backoff docs in `ProducerConfig.java` and `CommonClientConfigs.java`, with defaults.

Defaults: `linger.ms` 5, `request.timeout.ms` 30,000, `delivery.timeout.ms` 120,000, `retry.backoff.ms` 100 growing to 1,000.

- Check: 120,000 ≥ 5 + 30,000 = 30,005, so the config is valid.
- Suppose the leader accepts the connection but never answers. Attempt 1 times out at about 30 s. After about 0.1 s of backoff, attempt 2 times out at about 60.1 s. Attempt 3 at about 90.3 s, attempt 4 starts at about 90.7 s and is cut off at 120 s, when the delivery timeout expires.
- The callback gets a `TimeoutException` about 120 s after `send()` returned, after 4 attempts, although `retries` is 2,147,483,647.

If your application must react faster, lower `delivery.timeout.ms` (and `request.timeout.ms` with it), not `retries`.

### 4. A record that is too large

> [!info] Illustrative. Built from the `max.request.size` docs, `KafkaProducer.ensureValidRecordSize`, and the broker limit described in [[01 - How Kafka Works]]. The compression ratio is an assumption.

An application sends one 1,500,000-byte JSON document per record. Defaults: producer `max.request.size` 1,048,576; topic `max.message.bytes` 1,048,588 (1 MiB plus 12 bytes of log overhead), measured after compression.

1. 1,500,000 > 1,048,576, so `send()` fails at once with `RecordTooLargeException` naming `max.request.size`. Nothing reaches the broker.
2. Raise `max.request.size` to 2,097,152 (2 MiB). With `compression.type=none`, the batch reaches the broker at about 1.5 MB, above 1,048,588, so the broker rejects it with `MESSAGE_TOO_LARGE`. The batch has only one record and cannot be split, so the callback gets `RecordTooLargeException`.
3. Add `compression.type=zstd`. If this JSON compresses 5:1, the batch is about 1,500,000 / 5 = 300,000 bytes on the wire, under the topic limit. Accepted.
4. Without compression, the alternative is to raise the topic's `max.message.bytes` above 1.5 MB. Consumers and followers still work, because they always get at least one whole batch ([[01 - How Kafka Works]]).

**Rule of thumb:** keep records small (store large blobs in S3 and send a reference). Large records waste batch memory and make every component's limits matter.

### 5. A transactional read-process-write service on Strimzi

> [!info] Illustrative. Built from the design doc's "Using Transactions", the `KafkaProducer` javadoc, the ACL table in `authorization-and-acls.md`, and the KafkaUser CRD in `src/strimzi/packaging/install/cluster-operator/044-Crd-kafkauser.yaml` (Strimzi 1.3.1). Names are placeholders.

A service `orders-enricher` runs as a 3-replica StatefulSet. It reads `orders`, writes `orders-enriched`, and must not lose or duplicate output.

Producer settings for pod `orders-enricher-0`:

```properties
bootstrap.servers=kafka-bootstrap.example.com:9093
security.protocol=SSL
client.id=orders-enricher-0
transactional.id=orders-enricher-0
acks=all
enable.idempotence=true
transaction.timeout.ms=60000
linger.ms=20
batch.size=65536
compression.type=zstd
```

Consumer settings that go with it:

```properties
group.id=orders-enricher
isolation.level=read_committed
enable.auto.commit=false
```

The loop, in outline: `initTransactions()` once; then for each poll: `beginTransaction()`, process and `send()` each output record, `sendOffsetsToTransaction(nextOffsets, consumer.groupMetadata())`, `commitTransaction()`. On `ProducerFencedException` or `InvalidProducerEpochException`, close and recreate the producer. On other `KafkaException`s and on `TimeoutException`, call `abortTransaction()` and seek the consumer back to its committed offsets.

The ACLs, as a Strimzi `KafkaUser` (operations from the ACL table: FindCoordinator needs Describe on the transactional ID; InitProducerId, AddPartitionsToTxn, AddOffsetsToTxn, EndTxn and TxnOffsetCommit need Write on it; AddOffsetsToTxn and TxnOffsetCommit need Read on the group):

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: orders-enricher
  labels:
    strimzi.io/cluster: my-cluster
spec:
  authentication:
    type: tls
  authorization:
    type: simple
    acls:
      - resource:
          type: topic
          name: orders
          patternType: literal
        operations:
          - Describe
          - Read
      - resource:
          type: group
          name: orders-enricher
          patternType: literal
        operations:
          - Read
      - resource:
          type: topic
          name: orders-enriched
          patternType: literal
        operations:
          - Describe
          - Write
      - resource:
          type: transactionalId
          name: orders-enricher-
          patternType: prefix
        operations:
          - Describe
          - Write
```

No `IdempotentWrite` on the cluster is needed: the topic `Write` ACL is enough for 4.3.2 brokers (see the ACL section above). Pin the topics: `orders-enriched` should have RF 3 and `min.insync.replicas=2`, as the javadoc asks for topics used in transactions.

### 6. Reading the producer metrics after a change

> [!info] Illustrative. Metric names from `docs/operations/monitoring.md` ("Producer monitoring") and `SenderMetricsRegistry.java`. The numbers are invented to show the reasoning.

After raising `linger.ms` from 5 to 20 on a producer:

| Metric (group `producer-metrics`) | Before | After | Reading |
|---|---|---|---|
| `batch-size-avg` (bytes) | 3,100 | 11,800 | Batches about 3.8× fuller. |
| `records-per-request-avg` | 40 | 150 | Fewer, larger requests. |
| `record-queue-time-avg` (ms) | 4 | 17 | The extra linger shows up here. |
| `request-latency-avg` (ms) | 9 | 8 | Broker side unchanged or better. |
| `compression-rate-avg` | 0.42 | 0.31 | Bigger batches compress better (lower is better). |

End-to-end latency per record is roughly queue time plus request latency: 4 + 9 = 13 ms before, 17 + 8 = 25 ms after. Decide whether 12 ms more is worth about four times fewer requests on the brokers.

## Recommended starting points

For a JVM producer of important data on a Strimzi cluster with RF 3 topics. Start here, then measure.

| Setting | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| `acks` | `all` | `all` | **Documented**: `acks` docs, strongest guarantee | `1` only for data you can lose, for lower latency | Lost acknowledged records when a leader fails |
| `enable.idempotence` | `true` | `true` (leave unset) | **Documented**: no duplicates or reordering from retries | Off only if the brokers or a proxy cannot support it | Off: duplicates and, with >1 in flight, reordering |
| `max.in.flight.requests.per.connection` | 5 | 5 | **Documented**: ≤ 5 keeps order with idempotence | 1 if idempotence is off and order matters | Above 5: producer fails to start (4.x) |
| `delivery.timeout.ms` | 120000 | 120000 | **Documented** default | Raise to ride out longer outages; lower to fail fast | Too low: records fail during normal leader moves; too high: slow failure reporting and more buffered data at risk |
| `retries` | 2147483647 | leave unset | **Documented**: use `delivery.timeout.ms` instead | Never for normal use; `0` gives at-most-once | `0` turns idempotence off and drops records on transient errors |
| `linger.ms` | 5 | 5, or 10-50 for throughput-heavy producers | **Documented** default; higher values are a **Rule of thumb**: test with worked example 1 and `batch-size-avg` | Raise when `batch-size-avg` is far below `batch.size` and latency allows | Extra latency up to the value at low load |
| `batch.size` | 16384 | 16384; 65536-262144 for high per-partition rates | **Rule of thumb**: bigger batches help only if they fill; check `batch-size-avg` | Raise when batches regularly reach the limit | More memory per active partition; larger batches against `max.message.bytes` |
| `compression.type` | `none` | `lz4` or `zstd` | **Rule of thumb**: batches of structured data compress well; test with `compression-rate-avg` and CPU | `none` for already-compressed payloads | Producer and consumer CPU |
| `buffer.memory` | 33554432 | default, or throughput × stall seconds | **Documented** behaviour; sizing is a **Rule of thumb** (worked example 2) | When `bufferpool-wait-ratio` > 0 during restarts | More heap; more unsent data lost on a crash |
| `request.timeout.ms` | 30000 | 30000 | **Documented** default | Keep ≥ broker `replica.lag.time.max.ms` | Too low: needless retries during ISR changes |
| `client.id` | generated | the app name plus instance | **Documented**: for tracing requests in broker logs | — | Without it, quotas and logs are hard to tie to an app |
| `transactional.id` | none | stable per instance (pod ordinal) | **Documented**: javadoc, unique per instance | Only if you need atomic multi-partition writes or read-process-write exactly-once | Shared IDs fence each other; random IDs lose zombie fencing |
| `transaction.timeout.ms` | 60000 | 60000 | **Documented** default | Raise only if a transaction legitimately takes longer | Long timeouts stall `read_committed` consumers when a producer hangs |
| Topic `min.insync.replicas` | 1 | 2 with RF 3 | **Documented** ([[01 - How Kafka Works]]) | — | 1 makes `acks=all` no stronger than the ISR at that moment |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Producer fails at startup with `ConfigException` "must be set to at most 5" | `max.in.flight.requests.per.connection` > 5 with idempotence on (now default) | Set it to 5 or less, or set `enable.idempotence=false` explicitly if you accept duplicates. |
| `ConfigException`: "Must set acks to all in order to use the idempotent producer" | `enable.idempotence=true` set explicitly together with `acks=0` or `1` | Choose one: `acks=all`, or drop the explicit idempotence setting. |
| Startup fails with a class-not-found error for `DefaultPartitioner` or `UniformStickyPartitioner` | Classes removed in 4.0 | Remove `partitioner.class`; the default behaviour is built in. |
| `send()` blocks, then `BufferExhaustedException` / `TimeoutException` after 60 s | Buffer full: brokers slow, a partition without leader, throttling | Find the broker problem first (`record-queue-time-max`, broker request metrics); then consider `buffer.memory`. |
| First `send()` to a topic blocks ~60 s and fails | Metadata unavailable: wrong bootstrap address, unreachable advertised listener, topic does not exist and auto-creation is off | Check connectivity and the topic ([[01 - How Kafka Works]], "How clients find the cluster"). |
| Callbacks get `TimeoutException` after ~120 s | `delivery.timeout.ms` expired while retrying | Fix the cause (leaderless partition, under-min-ISR, network); size the timeout to the outages you want to ride out. |
| `NotEnoughReplicasException` retries, then timeouts | ISR below `min.insync.replicas` | Restore replicas ([[04 - Storage and Retention]]). |
| `RecordTooLargeException` | Record above `max.request.size`, or batch above topic `max.message.bytes` | Worked example 4. |
| `InvalidTimestampException` | Record timestamps more than 1 hour ahead of the broker clock (4.0 default of `message.timestamp.after.max.ms`) | Fix client clocks or timestamp logic; raise the topic setting only deliberately. |
| Duplicates in the topic although idempotence is on | Application-level resends, a restarted producer resending its last records, or Connect's non-idempotent source producer | Make resends impossible or use transactions; for Connect see [[10 - Connect Delivery Guarantees]]. |
| Records reordered within a partition | Idempotence off with more than one request in flight | Turn idempotence on, or set `max.in.flight.requests.per.connection=1`. |
| Data from one key in two partitions | Partition count increased, or producers in different languages hash differently | Plan partition counts; use one client type or one partitioner. |
| Uneven partition sizes with unkeyed data | Adaptive partitioning sends more to faster brokers (by design), or a hot key | Expected in moderation; for hot keys change the key design. |
| `ProducerFencedException` | Another instance initialized with the same `transactional.id` | Make IDs unique per instance; this instance must close. |
| `read_committed` consumers stall; lag grows while producers seem fine | An open transaction holds the LSO: a hung or crashed producer, or a very long `transaction.timeout.ms` | Wait for the timeout abort, or find it with `kafka-transactions.sh find-hanging` and abort it (see Debugging). |
| `InvalidTxnTimeoutException` at `initTransactions()` | `transaction.timeout.ms` above broker `transaction.max.timeout.ms` (15 min) | Lower the producer value. |
| `initTransactions()` times out on a small dev cluster | `__transaction_state` cannot be created: fewer brokers than its RF 3 | Lower `transaction.state.log.replication.factor` and `.min.isr` on dev clusters only. |
| `TransactionalIdAuthorizationException` or `TRANSACTIONAL_ID_AUTHORIZATION_FAILED` | Missing Describe or Write ACL on the transactional ID | Worked example 5. |

## Debugging

### Evidence to collect first

1. The producer's exact exception, from the callback or future, with its stack trace and the record's topic and partition.
2. The producer's effective configuration. The Java client logs all values at startup ("ProducerConfig values:"), after defaults and overrides are applied.
3. Producer metrics around the time of the problem (table below).
4. The broker side for the partitions involved: under-replicated or under-min-ISR state and request time breakdown for `Produce` ([[01 - How Kafka Works]], Debugging).
5. For transactional problems, the transaction state:

```bash
bin/kafka-transactions.sh --bootstrap-server kafka-bootstrap.example.com:9093 --command-config client.properties list
bin/kafka-transactions.sh --bootstrap-server kafka-bootstrap.example.com:9093 --command-config client.properties describe --transactional-id orders-enricher-0
bin/kafka-transactions.sh --bootstrap-server kafka-bootstrap.example.com:9093 --command-config client.properties describe-producers --topic orders-enriched --partition 0
bin/kafka-transactions.sh --bootstrap-server kafka-bootstrap.example.com:9093 --command-config client.properties find-hanging --broker-id 0
```

These are examples to read. The subcommands `list`, `describe`, `describe-producers`, `find-hanging` and `abort` are defined in `tools/src/main/java/org/apache/kafka/tools/TransactionsCommand.java`; check `--help` for the exact flags of your version before running anything. Aborting a transaction by hand discards its data for `read_committed` readers, so it is a last resort.

### Producer metrics that matter

All under MBean `kafka.producer:type=producer-metrics,client-id=<id>` unless noted (names from `docs/operations/monitoring.md` and `SenderMetricsRegistry.java`).

| Metric | What it tells you | Watch for |
|---|---|---|
| `record-error-rate` / `record-error-total` | Records that finally failed | Any non-zero value: data the app may have lost |
| `record-retry-rate` | Retries | Sustained retries: broker or network trouble |
| `record-queue-time-avg` / `-max` | Time batches waited in the accumulator | Growing: linger, a full buffer, or slow brokers |
| `request-latency-avg` / `-max` | Time from request sent to response | Compare with broker `Produce` `TotalTimeMs` |
| `batch-size-avg` | Average bytes per partition per request | Far below `batch.size`: linger or key spread limits batching |
| `records-per-request-avg` | Batching effectiveness across partitions | |
| `compression-rate-avg` | Compressed ÷ uncompressed | Near 1: compression not helping |
| `buffer-available-bytes`, `bufferpool-wait-ratio`, `waiting-threads` | Buffer pressure | Wait ratio above 0: `send()` is blocking |
| `buffer-exhausted-rate` | Sends dropped because the buffer stayed full | Any non-zero value |
| `requests-in-flight` | Requests awaiting response | Stuck at the in-flight limit: broker slow |
| `produce-throttle-time-avg` / `-max` | Broker quota throttling | Non-zero: quota hit ([[07 - Operations and Upgrades]]) |
| `batch-split-rate` | Batches split after `MESSAGE_TOO_LARGE` | Non-zero: batches near the topic limit |
| `metadata-age` | Seconds since the last metadata refresh | |
| `txn-commit-time-ns-total`, `txn-abort-time-ns-total` and the other `txn-*` totals | Time spent in transaction calls | Rising abort time: aborts are happening |
| Per topic: `kafka.producer:type=producer-topic-metrics,client-id=<id>,topic=<topic>`: `record-send-rate`, `byte-rate`, `record-error-rate`, `record-retry-rate`, `compression-rate` | The same per topic | |

On the brokers, `kafka.server:type=AddPartitionsToTxnManager,name=VerificationFailureRate` should be 0 in steady state; the docs say transient errors "are expected during rolls and reassignments of the transactional state partition" (`monitoring.md`).

### Common log lines and what they mean

Only lines whose text is in the 4.3.2 code are listed.

| Log text (producer) | Meaning |
|---|---|
| `Idempotence will be disabled because acks is set to 1, not set to 'all'.` (or `retries is set to 0`) | INFO at startup: your config silently turned idempotence off (`ProducerConfig.java` lines 606, 616). |
| `delivery.timeout.ms should be equal to or larger than linger.ms + request.timeout.ms. Setting it to ...` | WARN: the default delivery timeout was raised to fit your other settings. |
| `Instantiated a transactional producer.` / `Instantiated an idempotent producer.` | INFO: which mode the producer is in (`KafkaProducer.java` lines 624-626). |
| `Aborting incomplete transaction` | INFO: `abortTransaction()` was called (line 827). |

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Idempotence fallback with `max.in.flight.requests.per.connection` > 5 | "If conflicting configurations are set and idempotence is not explicitly enabled, idempotence is disabled" (`enable.idempotence` reference, `docs/configuration/producer-configs.md`, generated from `ProducerConfig.ENABLE_IDEMPOTENCE_DOC`). The 4.0 upgrade notes instead say it "will no longer automatically fall back" (`docs/getting-started/upgrade.md`, 4.0.0 Producer). | Throws `ConfigException` whenever idempotence is on (the default) and the value is above 5, whether or not idempotence was set explicitly (`clients/src/main/java/org/apache/kafka/clients/producer/ProducerConfig.java` lines 620-624). Fallback still happens for `acks` and `retries`. | This file follows the upgrade note, which names this exact case. A 3.x config with a high in-flight value stops a 4.x producer from starting. |
| ACL needed for idempotent produce | An idempotent produce requires `IdempotentWrite` on the Cluster resource; InitProducerId is listed with `IdempotentWrite` on Cluster (`docs/security/authorization-and-acls.md`, operations table). The Connect page says this ACL is deprecated since 2.8 and only needed for pre-2.8 clusters (`docs/kafka-connect/user-guide.md`). | InitProducerId without a transactional ID is allowed with `IdempotentWrite` on the cluster or `Write` on any topic; Produce checks only topic `Write` and, for transactional requests, transactional-ID `Write` (`core/src/main/scala/kafka/server/KafkaApis.scala` lines 1616-1617 and `handleProduceRequest` around line 400). | You do not need to grant the cluster-wide `IdempotentWrite` ACL to producers on 4.3.2. Topic `Write` is enough. |
| Transactional exception categories | Lists an "AbortableException" category among RetriableException, RefreshRetriableException, ApplicationRecoverableException, InvalidConfigurationException and KafkaException (`docs/design/design.md`, "Using Transactions"). | `RetriableException`, `RefreshRetriableException`, `ApplicationRecoverableException` and `InvalidConfigurationException` exist; there is no `AbortableException` class. The abortable error is `TransactionAbortableException`, which extends `ApiException` (`clients/src/main/java/org/apache/kafka/common/errors/`). | Catch `TransactionAbortableException` (and treat `TimeoutException` the same way), not a non-existent base class. |
| `bufferpool-wait-time` metric | Listed as a producer metric, "The fraction of time an appender waits for space allocation" (`docs/operations/monitoring.md`, "Producer monitoring"). | `bufferpool-wait-time` is only an internal sensor name. The registered metrics are `bufferpool-wait-ratio` and `bufferpool-wait-time-ns-total` (`clients/src/main/java/org/apache/kafka/clients/producer/internals/BufferPool.java` lines 47-92). | Dashboards should use `bufferpool-wait-ratio`; a `bufferpool-wait-time` panel stays empty. |
| Sticky partition switch point | The default strategy sends records to a partition "until at least `batch.size` bytes is produced to the partition" (`partitioner.class` reference). | Switches after between 1× and 2× `batch.size` bytes, delaying the switch while the current batch is not ready (`clients/src/main/java/org/apache/kafka/clients/producer/internals/BuiltInPartitioner.java`, `updatePartitionInfo`). | Short-term distribution is lumpier than the docs suggest; long-term balance is the same. |
| Linger default and broker compatibility in the javadoc | "By default a buffer is available to send immediately ... However if you want to reduce the number of requests you can set `linger.ms` to something greater than 0", and the client works with brokers "0.10.0 or newer" (`KafkaProducer` class javadoc, rendered as the API docs). | `linger.ms` defaults to 5 (`ProducerConfig.java` line 405). The 4.0 upgrade notes say 4.x clients need brokers 2.1 or newer (`upgrade.md`, 4.0.0). | Two docs disagree; this file follows the config reference and upgrade notes. |
| Strimzi producer tuning guide defaults | `linger.ms` "The default value is `0`" and `transaction.timeout.ms` "The default value is `900000` milliseconds" (`src/strimzi/documentation/modules/managing/con-producer-config-properties.adoc`). | Kafka 4.3.2 defaults are `linger.ms=5` and `transaction.timeout.ms=60000`; 900000 is the broker's `transaction.max.timeout.ms` (`ProducerConfig.java` lines 405 and 534; `TransactionStateManagerConfig.java` line 33). | Two docs disagree; this file follows the Kafka reference. Copying 900000 from the Strimzi example means a hung transaction can stall `read_committed` consumers for 15 minutes instead of 1. |

## Checklist

- [ ] Producers of important data run with `acks=all` and idempotence on (the defaults), and no config sets `max.in.flight.requests.per.connection` above 5.
- [ ] No config names `DefaultPartitioner` or `UniformStickyPartitioner`; custom partitioners do not implement `onNewBatch`.
- [ ] Every `send()` checks its callback or future, and failures are logged or routed somewhere; nothing assumes "infinite retries" means "never fails".
- [ ] Applications do not resend on their own after a failed send unless duplicates are acceptable or transactions are used.
- [ ] `delivery.timeout.ms` is sized to the outages the service should ride out, and `buffer.memory` and the pod memory limit can hold that much data.
- [ ] Each producer sets a meaningful `client.id`.
- [ ] Keyed topics have their final partition count, and all producers of a keyed topic use the same partitioner.
- [ ] Compression is on for structured data, and `compression-rate-avg` confirms it helps.
- [ ] Record sizes are well below `max.request.size` and the topic's `max.message.bytes`.
- [ ] Transactional producers use a stable, unique `transactional.id` per instance, handle fencing by recreating the producer, and abort on timeouts.
- [ ] Downstream consumers of transactional topics use `isolation.level=read_committed`.
- [ ] `transaction.timeout.ms` is no larger than needed.
- [ ] Producer ACLs grant topic `Write` and `Describe`, plus transactional-ID `Describe` and `Write` where transactions are used, and nothing cluster-wide.
- [ ] Alerts exist for producer `record-error-rate` > 0 and `buffer-exhausted-rate` > 0, and dashboards show `record-queue-time-avg` and `request-latency-avg`.

## Sources

All Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at 1.3.1.

Kafka documentation:

- `docs/configuration/producer-configs.md`: includes the generated producer config reference, whose text and defaults come from `ProducerConfig.java` and `CommonClientConfigs.java`.
- `docs/design/design.md`: "End-to-end Batch Compression", "The Producer" (load balancing, asynchronous send), "Message Delivery Semantics", "Using Transactions", "Availability and Durability Guarantees".
- `docs/operations/transaction-protocol.md`: transaction protocol version 2 (KIP-890), upgrade, performance, broker retry settings.
- `docs/getting-started/upgrade.md`: 4.0.0 producer changes (linger default, idempotence fallback, removed partitioner classes and `onNewBatch`, KIP-890, `TransactionAbortableException`, timestamp default), 4.1.0 `flush()` in callbacks, 4.2.0 deprecations and tool option renames.
- `docs/operations/basic-kafka-operations.md`: effects of adding partitions.
- `docs/operations/monitoring.md`: producer monitoring, `AddPartitionsToTxnManager` metrics.
- `docs/security/authorization-and-acls.md`: operations and resources for produce and transaction APIs.
- `docs/kafka-connect/user-guide.md`: `IdempotentWrite` deprecation note, client config prefixes.
- `KafkaProducer` class and method javadoc in `clients/src/main/java/org/apache/kafka/clients/producer/KafkaProducer.java` (the published API docs).

Kafka code, used for defaults and to check behaviour:

- `clients/src/main/java/org/apache/kafka/clients/producer/ProducerConfig.java`, `KafkaProducer.java`, `RoundRobinPartitioner.java`
- `clients/src/main/java/org/apache/kafka/clients/producer/internals/BuiltInPartitioner.java`, `RecordAccumulator.java`, `BufferPool.java`, `Sender.java`, `SenderMetricsRegistry.java`
- `clients/src/main/java/org/apache/kafka/clients/CommonClientConfigs.java`
- `clients/src/main/java/org/apache/kafka/common/record/internal/CompressionType.java`
- `clients/src/main/java/org/apache/kafka/common/errors/` (exception hierarchy)
- `transaction-coordinator/src/main/java/org/apache/kafka/coordinator/transaction/TransactionLogConfig.java`, `TransactionStateManagerConfig.java`, `TransactionState.java`, `AddPartitionsToTxnConfig.java`
- `server-common/src/main/java/org/apache/kafka/server/common/TransactionVersion.java`
- `server-common/src/main/java/org/apache/kafka/server/config/ServerLogConfigs.java` (timestamp limits)
- `core/src/main/scala/kafka/server/KafkaApis.scala` (produce and InitProducerId authorization)
- `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/Worker.java` (Connect source producer defaults)
- `tools/src/main/java/org/apache/kafka/tools/TransactionsCommand.java`

Strimzi:

- `documentation/modules/managing/con-producer-config-properties.adoc`: producer tuning guide.
- `packaging/install/cluster-operator/044-Crd-kafkauser.yaml`: KafkaUser ACL schema.
- `packaging/examples/user/kafka-user.yaml`: example producer ACLs.

## Self-check questions

1. A record has a key and the topic has 12 partitions. Which partition does the default producer choose, and what happens to that choice if the topic grows to 16 partitions?
2. A producer sends 3,000 small keyed records/s spread evenly over 300 partitions with default settings. Roughly how many records are in each batch, and what single setting would you change first to improve batching?
3. A team upgrades a producer from 3.7 to 4.3 and it now fails at startup with a `ConfigException` about "at most 5". What setting caused it, and what are the two fixes?
4. With all defaults, a partition's leader stops answering. How long until the application learns that a record failed, and through which channel?
5. What exactly does idempotence protect against, and name two kinds of duplicate it does not prevent.
6. In a read-process-write transaction, what makes the input offsets roll back when the transaction aborts, and what must the application still do itself?
7. A `read_committed` consumer has stopped making progress on one partition while `read_uncommitted` consumers of the same partition are fine. What is the most likely cause, and how long can it last with default settings?
8. Which ACLs does a transactional producer need on a 4.3.2 cluster, and why is `IdempotentWrite` on the cluster not among them?

> [!success]- Answers
> 1. It hashes the serialized key with murmur2 and takes the result modulo 12 (the count of all partitions). After growing to 16, the modulo changes, so most keys map to a different partition; existing data stays where it is, and per-key order across the change is not guaranteed.
> 2. Each partition gets 3,000 / 300 = 10 records/s, so in the default 5 ms linger only 0.05 records arrive: nearly every batch holds one record. Raise `linger.ms` first (for example to 50 ms, giving about 0.5 records, or more for real gains), or reconsider whether the data needs keys.
> 3. `max.in.flight.requests.per.connection` set above 5. Since 4.0 the default idempotent producer no longer falls back. Fix by lowering it to 5 or less, or by setting `enable.idempotence=false` explicitly and accepting possible duplicates.
> 4. About 120 seconds, the default `delivery.timeout.ms`. The failure arrives as a `TimeoutException` in the record's callback or when calling `get()` on its future, not as an exception from `send()`.
> 5. It stops the producer's own internal retries from appending a batch twice or out of order within a partition during one producer session. It does not prevent duplicates from the application resending a record itself, or from a new producer instance (new producer ID) resending records after a restart. Connect's default source producer, which has idempotence off, is another source.
> 6. The offsets were written to `__consumer_offsets` as part of the transaction with `sendOffsetsToTransaction`, so the abort marker discards them along with the output. The application must still rewind its consumer (seek to the committed offsets, or recreate the consumer) because the consumer does not rewind automatically.
> 7. An open transaction is holding the last stable offset: a producer began a transaction and has hung or crashed. With defaults the coordinator aborts it after `transaction.timeout.ms`, 60 seconds; a producer may ask for up to the broker cap of 15 minutes.
> 8. `Describe` and `Write` on its transactional ID (FindCoordinator needs Describe; InitProducerId, AddPartitionsToTxn, EndTxn need Write), `Write` (and `Describe`) on the output topics, and `Read` on the consumer group if it commits offsets in the transaction. In 4.3.2 the broker grants a producer ID to anyone with `Write` on a topic or a transactional ID, and produce requests never check `IdempotentWrite`.

**Next:** [[03 - Consumers and Groups]]
