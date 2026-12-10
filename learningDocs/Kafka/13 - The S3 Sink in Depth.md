#kafka #connect

# The S3 Sink in Depth

> [!abstract] What you will learn
> - How to tell which S3 sink you run from its connector class, and what licence, version and source repository each one has.
> - How the Confluent S3 sink and the Aiven S3 sink group records into S3 objects: object names, partitioners and file name templates, and which timestamp decides the time folder.
> - Every setting that decides when an object is written (record counts, record time, wall-clock time, schema changes, offset commits) and what each does to object size, latency and memory.
> - When the Confluent sink gives exactly-once objects, which settings break that, and why the Aiven sink is at-least-once.
> - How multipart upload works, how much memory each open object costs, and how to do the memory arithmetic for a task.
> - The IAM permissions each connector needs, action by action, and how SSE-S3, SSE-KMS and S3 Bucket Keys interact with the connector settings.
> - How to avoid small files, how S3 request-rate limits apply, and how to lay out the output for Trino or Athena.
> - Where each project's documentation and its code disagree, and what that means in production.

## Summary

The S3 sink is a sink connector that reads Kafka topics and writes the records into objects in an Amazon S3 bucket. S3 (Amazon Simple Storage Service) is the object store of AWS (Amazon Web Services). Two S3 sinks are in common use, and they behave differently enough that you must know which one you run. The connector class tells you: `io.confluent.connect.s3.S3SinkConnector` is the Confluent S3 sink, and `io.aiven.kafka.connect.s3.AivenKafkaConnectS3SinkConnector` is the Aiven S3 sink.

Both connectors buffer records per Kafka partition, stream them into S3 with multipart upload, and make an object visible only when its upload completes. They differ in what decides when an object is finished:

- The **Confluent S3 sink** finishes ("rotates") an object when a record count (`flush.size`), a span of record time (`rotate.interval.ms`), a wall-clock schedule (`rotate.schedule.interval.ms`) or a schema change says so. It commits Kafka offsets only for records whose objects are complete. Object names contain the Kafka offset of the first record. With a deterministic partitioner and deterministic rotation, a restart rewrites exactly the same objects, so readers see each record once. Confluent calls this exactly-once delivery.
- The **Aiven S3 sink** collects records for one offset-commit interval of the Connect worker (`offset.flush.interval.ms`, default 60 seconds) and finishes every open object at each offset commit, or earlier when `file.max.records` is reached. Object boundaries depend on timing, so a restart can write some records again into differently named objects. It is at-least-once.

The decisions that matter most in production are the same for both: object size (too small hurts query engines and S3 request rates, too large costs memory and latency), the memory each open object takes (one multipart part buffer each: 25 MiB by default for Confluent, 60 MiB for Aiven), the IAM (Identity and Access Management, the AWS permission system) permissions and encryption settings, and the folder layout that Trino or Athena will read.

Licences differ. The Confluent S3 sink is under the Confluent Community License, which is not an open-source licence and forbids offering the software as a competing online service. The Aiven S3 sink is under the Apache License 2.0.

This file builds on [[08 - Connect Architecture]] (workers, tasks, sink offsets). Converters, transforms and the dead letter queue are in [[09 - Connect Data Handling]], delivery guarantees in general in [[10 - Connect Delivery Guarantees]], and running Connect on Strimzi, including AWS credentials for worker pods, in [[11 - Running Connect]].

## Terms used in this file

The Connect terms come from the glossary in [[08 - Connect Architecture]] and keep exactly that meaning; the Kafka terms come from [[01 - How Kafka Works]]. The ones this file leans on, repeated for convenience:

| Term | Meaning in this series | Defined in |
|---|---|---|
| Sink connector | A connector that reads from Kafka and writes to an outside system. | [[08 - Connect Architecture]] |
| Task | The unit of work that copies data. Each task has its own configuration, its own thread and its own Kafka clients. Identified as `<connector>-<n>` with n from 0. | [[08 - Connect Architecture]] |
| Sink offset | For sink connectors: the ordinary Kafka consumer offset of the sink task's consumer group, stored in `__consumer_offsets`, not in the offset topic. | [[08 - Connect Architecture]] |
| Sink consumer group | The consumer group a sink connector's tasks share, named `connect-<connector name>` by default. | [[08 - Connect Architecture]] |
| Converter | A plugin that turns Connect's internal data into the bytes stored in Kafka and back, for keys and values. | [[08 - Connect Architecture]] |
| Transform (SMT) | A single message transform: a plugin that changes one record at a time inside the connector's pipeline. | [[08 - Connect Architecture]] |
| Partition, offset, record | One ordered log of a topic; a record's position in it; one event with key, value, timestamp and headers. | [[01 - How Kafka Works]] |

Terms specific to S3 and to this file:

| Term | Meaning in this file |
|---|---|
| Bucket | An S3 container for objects, with a globally unique name. |
| Object, key | One stored file in a bucket, and its full name, for example `topics/orders/partition=0/orders+0+0000000000.avro`. S3 has no real folders: `/` is just a character in the key. |
| Prefix | The leading characters of a key. S3 scales request rates per prefix. |
| Multipart upload | The S3 API (application programming interface) that uploads one object as numbered parts: `CreateMultipartUpload`, then `UploadPart` for each part, then `CompleteMultipartUpload`. The object appears only after the complete call. Both connectors use it for every object. |
| Part | One piece of a multipart upload, 5 MiB to 5 GiB except the last. MiB and GiB are binary units: 1 MiB = 1,048,576 bytes. |
| Rotation | Finishing the current object (completing its upload) and starting a new one. Confluent's word; this file uses it for both connectors. |
| Partitioner (Confluent) | The class that turns a record into an encoded partition, the folder part of the key, for example `partition=3` or `year=2026/month=12/day=10/hour=14`. Not to be confused with a Kafka partition. |
| Encoded partition | The output of a Confluent partitioner for one record. |
| File name template (Aiven) | `file.name.template`, the pattern that builds each object key from the topic, partition, start offset, timestamp or key. |
| Record grouper (Aiven) | The Aiven class that decides which object a record goes to; chosen from the variables in the file name template. |
| Format | How records are serialized inside an object: Avro, Parquet, JSON lines, CSV (comma-separated values) or raw bytes. |
| SSE-S3, SSE-KMS | Server-side encryption with keys managed by S3, or with keys in AWS KMS (Key Management Service). |
| S3 Bucket Key | A bucket-level key that S3 derives from a KMS key, so it calls KMS far less often. |
| DLQ | Dead letter queue: a Kafka topic that receives records a connector could not process ([[09 - Connect Data Handling]]). |

## Which S3 sink do you run?

### Connector classes, repositories, versions and licences

| | Confluent S3 sink | Aiven S3 sink |
|---|---|---|
| `connector.class` | `io.confluent.connect.s3.S3SinkConnector` | `io.aiven.kafka.connect.s3.AivenKafkaConnectS3SinkConnector` |
| Source repository | `confluentinc/kafka-connect-storage-cloud`, module `kafka-connect-s3`; shared partitioners, formats and schema code in `confluentinc/kafka-connect-storage-common` | `Aiven-Open/cloud-storage-connectors-for-apache-kafka`, module `s3-sink-connector`, with `commons` and `s3-commons` |
| Latest release tag (checked 2026-12-10) | `v12.1.16`. Confluent Hub's API also reports 12.1.16 as the latest version. | `v3.4.5` (GitHub release of 2026-12-03) |
| Shared library version used | `kafka-connect-storage-common` 12.0.18: the `v12.1.16` build sets its parent and `kafka.connect.storage.common.version` to 12.0.18. The newest storage-common tag is `v13.1.6`, which adds features the 12.1.16 sink does not use. | `commons` and `s3-commons` from the same repository and tag |
| Licence | Confluent Community License Version 1.0 (`LICENSE` and `pom.xml` in both Confluent repositories). Not open source. You may use, modify and redistribute it, but not for an "Excluded Purpose": a software-as-a-service or similar online service that competes with Confluent. | Apache License 2.0 (`LICENSE`, root `README.md`) |
| Documentation | docs.confluent.io: "Amazon S3 Sink Connector for Confluent Platform" overview and its configuration reference (pages served as version 12.2, read 2026-12-10) | `s3-sink-connector/README.md` in the repository, also published on the project site |
| Release archive | `https://hub-downloads.confluent.io/api/plugins/confluentinc/kafka-connect-s3/versions/12.1.16/confluentinc-kafka-connect-s3-12.1.16.zip` (from the Confluent Hub API) | `https://github.com/Aiven-Open/cloud-storage-connectors-for-apache-kafka/releases/download/v3.4.5/s3-sink-connector-for-apache-kafka-3.4.5.zip` (from the GitHub release) |

The Aiven connector used to live in `Aiven-Open/s3-connector-for-apache-kafka`. That repository is archived (last release `v2.15.0`), and its README points to the combined repository, which GitHub now redirects to `Aiven-Open/cloud-storage-connectors-for-apache-kafka`. The connector class name did not change, so a cluster may still run a 2.x Aiven build under the same class name. Check the version too.

> [!info] Confluent docs version versus the GitHub tag
> On 2026-12-10 the Confluent "current" documentation pages are labelled 12.2 and show `confluentinc/kafka-connect-s3:12.2.0` in an install example, while the newest GitHub tag and the Confluent Hub API both say 12.1.16. This file describes the 12.2 docs and the 12.1.16 code. If you run a different version, check its changelog.

### How to check what a cluster runs

Each of these is an example to read, not to run from this page. All give you the class name and, where shown, the plugin version.

| Where | What to look at |
|---|---|
| Strimzi `KafkaConnector` resource | `spec.class`. Strimzi does not let you set `connector.class` inside `spec.config`. |
| Connect REST API | `GET /connectors/<name>/config` shows `connector.class`. `GET /connector-plugins` lists every installed plugin class with its `version`, for the worker that answers. |
| Strimzi `KafkaConnect` image build | `spec.build.plugins[].artifacts[].url`: a `confluentinc-kafka-connect-s3-<version>.zip` or an `s3-sink-connector-for-apache-kafka-<version>` archive. |
| Worker logs at start | INFO lines `Loading plugin from: <path>` for each plugin location under `/opt/kafka/plugins/` and `Added plugin '<class>'` for each class found (`PluginScanner.java`, `DelegatingClassLoader.java`; see plugin discovery in [[08 - Connect Architecture]]). |
| Configuration style | Confluent settings look like `s3.bucket.name`, `flush.size`, `partitioner.class`, `format.class`. Aiven settings look like `aws.s3.bucket.name`, `file.name.template`, `format.output.type`. |

If the class is neither of these two, this file does not describe your connector. Other S3 sinks exist with their own semantics.

## How a sink task writes to S3

Both connectors follow the sink task contract from [[08 - Connect Architecture]]: the worker polls the task's consumer, converts and transforms records, hands them to `put()`, and at each offset commit calls the task's `preCommit()` hook, which may flush data and returns the offsets that are safe to commit.

```mermaid
sequenceDiagram
  participant W as "Worker loop (WorkerSinkTask)"
  participant T as "S3 sink task"
  participant S3 as "Amazon S3"
  participant K as "__consumer_offsets"
  W->>T: "put(records), after every poll, even an empty one"
  T->>T: "group records by object, buffer in memory"
  T->>S3: "CreateMultipartUpload (first bytes of a new object)"
  T->>S3: "UploadPart (each time a part buffer fills)"
  Note over T,S3: "Object is invisible until completed"
  T->>S3: "CompleteMultipartUpload (rotation)"
  W->>T: "preCommit(current offsets), every offset.flush.interval.ms (default 60 s)"
  T-->>W: "offsets that are safe (Confluent: only up to the last completed object)"
  W->>K: "commit those offsets for group connect-<name>"
```

Facts from the Kafka 4.3.2 runtime (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/WorkerSinkTask.java`) that explain both connectors:

- **`put()` runs after every poll, even when the poll returned nothing** (`deliverMessages()` is called unconditionally, and the poll timeout is at most the time left to the next commit). Time-based checks inside the connector therefore run at least every `offset.flush.interval.ms` even on an idle topic.
- **Offsets are committed every `offset.flush.interval.ms`** (worker setting, default 60000 ms), or earlier when a task calls `requestCommit()`. Normal commits are asynchronous; the commit when partitions are revoked is synchronous.
- **`offset.flush.interval.ms` is a worker setting only.** Sink tasks read it from the worker configuration; there is no per-connector override for sinks. On Strimzi it goes in `KafkaConnect.spec.config` and applies to every connector in that Connect cluster.
- **If `preCommit()` throws, the worker logs `Offset commit failed, rewinding to last committed offsets` and seeks the consumer back**, so the records are delivered again. The task keeps running.
- **When partitions are revoked in a rebalance, the worker calls `preCommit()` for those partitions, then the task's `close()` for them, then commits.** When partitions are lost (the consumer was kicked out of the group), it only calls `close()`.
- **A `RetriableException` from `put()` pauses the task's partitions and redelivers the same batch**; any other exception from `put()` fails the task with `Task threw an uncaught and unrecoverable exception`, and it stays `FAILED` until restarted.

The S3 side, from the AWS user guide (pages read 2026-12-10):

- A multipart upload's parts are 5 MiB to 5 GiB, except the last part, which has no minimum. An upload has at most 10,000 parts. The maximum object size is 48.8 TiB ("Amazon S3 multipart upload limits").
- "After you initiate a multipart upload and upload one or more parts, you must either complete or stop the multipart upload to stop incurring charges for storage of the uploaded parts." AWS recommends a lifecycle rule with `AbortIncompleteMultipartUpload` ("Uploading and copying objects using multipart upload", "Configuring a bucket lifecycle configuration to delete incomplete multipart uploads"). Both connectors can leave incomplete uploads behind when a task dies, so set that rule on every sink bucket.

Because every object is a multipart upload, each object costs at least three write requests: one `CreateMultipartUpload`, one or more `UploadPart`, one `CompleteMultipartUpload`. That matters for request rates and cost (worked example 6).

## The Confluent S3 sink

Sources for this section: the Confluent overview page "Amazon S3 Sink Connector for Confluent Platform" and "Configuration Reference for Amazon S3 Sink Connector for Confluent Platform" (both read 2026-12-10), then the code at `kafka-connect-storage-cloud` `v12.1.16` (paths below start at `kafka-connect-s3/src/main/java/io/confluent/connect/s3/`) and `kafka-connect-storage-common` `v12.0.18`.

### Object names and layout

The docs give the general key format:

```text
<topics.dir>/<topic>/<encodedPartition>/<topic>+<kafkaPartition>+<startOffset>.<format>
```

| Part | Setting | Default | Notes |
|---|---|---|---|
| `<topics.dir>` | `topics.dir` | `topics` | Top-level prefix. Use it to keep connectors and environments apart in one bucket. |
| `<topic>` | none | | The record's topic. Transforms that rename the topic are not supported (see errors below). |
| `<encodedPartition>` | `partitioner.class` | `DefaultPartitioner`, which gives `partition=<n>` | See partitioners. |
| `<kafkaPartition>`, `<startOffset>` | `filename.offset.zero.pad.width` | 10 | The Kafka partition and the offset of the first record in the object, zero-padded so names sort in offset order. |
| Delimiters | `directory.delim`, `file.delim` | `/`, `+` | |
| Extension | from `format.class` and compression | | `.avro`; `.json` or `.json.gz`; `.bin` or `.bin.gz` (`format.bytearray.extension`); Parquet adds the codec: `.snappy.parquet` for the default Snappy codec, `.zstd.parquet`, `.gz.parquet`, plain `.parquet` for `none` (`ParquetRecordWriterProvider.getExtension`, Parquet 1.15.2 `CompressionCodecName`). |

The docs' quick start shows the result for the default partitioner and `flush.size=3`:

```text
topics/s3_topic/partition=0/s3_topic+0+0000000000.avro
topics/s3_topic/partition=0/s3_topic+0+0000000003.avro
topics/s3_topic/partition=0/s3_topic+0+0000000006.avro
```

The start offset in the name is what makes rewrites land on the same key. The name depends only on the topic, the Kafka partition, the encoded partition and the first record's offset.

**Keys and headers.** By default only record values are written ("The S3 connector doesn't use the message key"). With `store.kafka.keys=true` and `store.kafka.headers=true` the connector writes companion objects with the same name plus `.keys.<ext>` and `.headers.<ext>`, one-to-one with the value objects. Their formats are set by `keys.format.class` and `headers.format.class` (default Avro). The docs add: when key or header storage is on and a record has no key or headers, the record goes to the DLQ and is skipped.

**Tombstones** (records with a null value). `behavior.on.null.values` decides: `fail` (default) fails the task, `ignore` skips them, `write` writes them under the folder named by `tombstone.encoded.partition` (default `tombstone`) and requires `store.kafka.keys=true`, because the key is the only content. With `ignore` and a DLQ or error log configured, skipped tombstones are reported to the DLQ unless `report.null.values.to.dlq=false`; with `errors.tolerance=none` that report fails the task, so the docs tell you to turn reporting off in that case.

### Partitioners: how records are grouped into folders

| Partitioner (`partitioner.class`) | `<encodedPartition>` | Needs | Deterministic (docs) |
|---|---|---|---|
| `io.confluent.connect.storage.partitioner.DefaultPartitioner` | `partition=<kafkaPartition>` | nothing | Always |
| `io.confluent.connect.storage.partitioner.FieldPartitioner` | `<field>=<value>`, several fields joined with `/` | `partition.field.name` (no default); the value must be a `STRUCT`, so a schema-based converter | Always |
| `io.confluent.connect.storage.partitioner.TimeBasedPartitioner` | `path.format` applied to the record's timestamp | `path.format`, `partition.duration.ms`, `locale`, `timezone`, `timestamp.extractor` | Only with `Record` or `RecordField` extractor |
| `io.confluent.connect.storage.partitioner.DailyPartitioner` | `year=YYYY/month=MM/day=dd` | `locale`, `timezone`, `timestamp.extractor` | Same as time-based |
| `io.confluent.connect.storage.partitioner.HourlyPartitioner` | `year=YYYY/month=MM/day=dd/hour=HH` | `locale`, `timezone`, `timestamp.extractor` | Same as time-based |

Details that matter:

- **The field partitioner and nested fields.** The configuration reference says `partition.field.name` supports only top-level fields; the overview page says dot-separated nested paths are now supported (but not fields with a literal dot, and not inside arrays). The two pages disagree, so this file follows the reference page: use top-level fields. The 12.0.18 code does resolve nested paths ([Where documentation and code differ](#where-documentation-and-code-differ)). Supported value types in the code are integer types, string and boolean; any other type is a `PartitionException` (`FieldPartitioner.encodePartitionValue`).
- **The time-based partitioner.** `path.format` is a date pattern with literal text in single quotes, for example `'year'=YYYY/'month'=MM/'day'=dd/'hour'=HH`. `partition.duration.ms` is the bucket width: the docs' example 600000 (10 minutes) gives "no more than 10 minutes of records" per object in a folder. Keep `path.format` and `partition.duration.ms` consistent: hourly folders with 3600000. In the code, `locale` and `timezone` are mandatory (empty values are a `ConfigException`) and the bucket is computed in the configured time zone (`TimeBasedPartitioner.configure`, `getPartition`).
- **Which timestamp decides the folder** is `timestamp.extractor`:

| `timestamp.extractor` | Timestamp used | Deterministic | Typical use |
|---|---|---|---|
| `Wallclock` (default) | "the system time when the record is processed" | No: a replay lands in the replay's hour | Only when processing time is what you want |
| `Record` | "the timestamp of the Kafka record denoting when it was produced or stored by the broker", that is the record's `CreateTime` or `LogAppendTime` ([[02 - Producers]]) | Yes | The usual choice |
| `RecordField` | The value of `timestamp.field` (default `timestamp`) in the record value | Yes | Event time from the payload |
| A class name | Your own `TimestampExtractor` | Your responsibility | |

In the code, `RecordField` accepts a Connect `Timestamp`, an `INT32` or `INT64` number of milliseconds, or a string that is either all digits or an ISO-8601 date-time; it works on a `Struct` or on a schemaless `Map` value (`TimeBasedPartitioner.RecordFieldTimestampExtractor`). A record whose timestamp cannot be determined raises a `PartitionException`.

The docs allow custom partitioners and extractors in a JAR placed in the connector's own `lib` directory. On Strimzi that means adding the JAR to the same plugin artifact list as the connector ([[11 - Running Connect]]).

### Formats and compression

| `format.class` | Output | Compression setting | Requires |
|---|---|---|---|
| `io.confluent.connect.s3.format.avro.AvroFormat` | Avro container file with the schema in the header | `avro.codec`: `null` (default), `deflate`, `snappy`, `bzip2` | Records with a schema |
| `io.confluent.connect.s3.format.parquet.ParquetFormat` | Parquet file | `parquet.codec`: `snappy` (default), `none`, `gzip`, `lz4`, `brotli`, `zstd`, `lzo` | The Avro, Protobuf or JSON Schema converter; the docs say the `JsonConverter` "results in a NullPointerException and a StackOverflowException". No recursive schemas, which includes Protobuf `google.protobuf.Struct`. |
| `io.confluent.connect.s3.format.json.JsonFormat` | One JSON record per line | `s3.compression.type`: `none` (default) or `gzip`; `s3.compression.level` -1 to 9 | Works with or without schemas. The only choice for schemaless JSON topics. |
| `io.confluent.connect.s3.format.bytearray.ByteArrayFormat` | Raw value bytes, separated by `format.bytearray.separator` (default the line separator) | `s3.compression.type` | `value.converter=org.apache.kafka.connect.converters.ByteArrayConverter` |

JSON (JavaScript Object Notation) is a plain-text format; Avro and Parquet are binary formats that carry their schema; Parquet stores data by column, which query engines read efficiently. `s3.compression.type=gzip` with Avro or Parquet is rejected by the connector's validator, because those formats compress internally (`S3SinkConnectorValidator.COMPRESSION_SUPPORTED_FORMATS`).

> [!warning] Byte array output and embedded separators
> The docs warn that with `ByteArrayFormat` "An input record that contains the line separator will look like multiple records in the output S3 object". Binary values such as Avro bytes can contain a newline byte. Use `ByteArrayFormat` only for values that cannot contain the separator, or choose a separator that cannot occur.

Schema and schemaless records cannot be mixed in one connector: "Attempting this causes a runtime exception" (docs caution). In the code the error is `Switch between schema-based and schema-less data is not supported` (`StorageSchemaCompatibility.validateAndCheck`).

### When an object is written: rotation

Each assigned Kafka partition has its own writer (`TopicPartitionWriter`), which may hold several open objects at once, one per encoded partition. The docs call the decision to finish objects the rotation strategy: "These strategies can be combined as needed, and rotation occurs whenever any of the strategies signals a rotation."

| Trigger | Setting and default | What the docs say | Deterministic | Effect on size, latency, memory |
|---|---|---|---|---|
| Record count | `flush.size`, no default (required) | "the maximum number of records that should be written to a single S3 object" | Yes | Caps records per object. On a quiet partition the object waits until another trigger fires. |
| Span of record time | `rotate.interval.ms`, default -1 (off) | The object's clock starts at the first record's timestamp "as determined by the partitioner's `timestamp.extractor`"; a record outside the span rotates the object. "if the connector has no more records to process, the connector may keep the file open until the connector can process another record (this can be a long time)." Only one writer at a time: "When the S3 connector encounters data that belongs to a previously closed output partition, it closes the current partition and creates a new partition". | Yes, with `Record` or `RecordField` | Bounds the time span inside an object, not the latency. Idle partitions keep data invisible and offsets uncommitted. Late or out-of-order data causes extra rotations and small objects. |
| Wall-clock schedule | `rotate.schedule.interval.ms`, default -1 (off); needs `timezone` | Rotates "on a regular basis using the current time, rather than the record time"; "Time of commit will be adjusted to 00:00 of selected timezone"; Connect calls the connector "at least every `offset.flush.interval.ms`", so even idle partitions rotate. Several writers: late data gets its own object instead of closing the current one. | No: "will invalidate exactly-once guarantees" | Bounds latency to about the interval plus up to one `offset.flush.interval.ms`. More open objects during late data, so more memory. |
| Schema change | `schema.compatibility`, default `NONE` | With `NONE`, a schema change commits the current files and starts new ones; with `BACKWARD`, `FORWARD` or `FULL` the connector projects records to one schema where it can (next section) | Yes | Frequent schema changes, or records with several schemas in one topic, make many small objects. |

Rotation in the code (`TopicPartitionWriter.java`), for orientation:

- A rotation finishes all open objects of that Kafka partition at once (`commitFiles()` loops over every open file), then records `offsetToCommit = last written offset + 1`.
- With `rotate.interval.ms` set and a time-based partitioner, any record whose encoded partition differs from the previous record's also rotates (setting `rotate.file.on.partition.change`, default `true`, not in the docs). That is the code behind "one writer at a time". If `rotate.interval.ms` is set with a partitioner that is not time-based, the task logs a WARN that the property "is ignored".
- The scheduled time is the next multiple of the interval counted from local midnight in `timezone`, capped at the next midnight (`DateTimeUtils.getNextTimeAdjustedByDay`). An interval of 3600000 rotates at the top of every hour; an interval that does not divide a day evenly gives a shorter last window before midnight.
- Each rotation is logged at INFO as `ROTATION TRIGGERED: <reason> for topic-partition <tp>, ...` and `FILES COMMITTED: Topic-partition <tp>, files: <n>, target commit offset: <offset>, ...`. Every 5 minutes each writer also logs `DIAGNOSTIC: Connector has <n> total buffered records for <tp> ...` with the active triggers. These lines answer "why are my objects this size?".

> [!info] What "per object" means for `flush.size` in the code
> The docs describe `flush.size` per object. In the 12.1.16 code the counter is per Kafka partition and covers every open object of that partition; reaching it rotates all of them. With one open object per partition (default partitioner, or time-based with `rotate.interval.ms`) the two readings agree. With a field partitioner, or several open time folders, each object holds fewer than `flush.size` records. See [Where documentation and code differ](#where-documentation-and-code-differ).

The code also pauses a Kafka partition's consumption while that partition's in-memory queue holds at least `flush.size` records (`pauseOrResumeOnBuffer`), so a slow S3 upload applies back-pressure instead of growing memory without limit.

### Offsets and delivery: when it is exactly-once

The task's `flush()` does nothing ("The connector is managing the offsets"); `preCommit()` returns, for each Kafka partition, only the offset after the last completed rotation (`S3SinkTask.preCommit`). Records sitting in open objects are therefore never committed. Consequences:

- After a crash or restart, the task resumes from the start of the oldest unfinished object, rebuilds it from the same records, and uploads it under the same key.
- If a crash happens after an upload completed but before its offset was committed, the object is uploaded again with the same key and, with deterministic settings, the same content. The docs: "such a re-upload is transparent to the user of the S3 bucket".
- If a task fails "before an upload completes, the file does not become visible to S3".
- The sink consumer group's lag includes every record in open objects. A large, steady lag on an S3 sink can be normal; compare it with `flush.size` times the number of partitions before you alarm on it.
- The code has one extra rule: if a partition has nothing buffered or open (for example all its records were dropped by the converter under `errors.tolerance=all`), `preCommit()` commits the worker's consumed position for it, so the offset does not stay frozen.

In the terms of [[10 - Connect Delivery Guarantees]], this is pattern B, deterministic output units: the object name and contents are a function of topic, partition and first offset, a replay overwrites the same objects, and `preCommit()` keeps offsets behind the completed objects. The docs' conditions for exactly-once, in one table:

| Condition | Exactly-once | Source |
|---|---|---|
| `DefaultPartitioner` or `FieldPartitioner` with rotation by `flush.size` and schema changes | Yes | Docs: "the default and field partitioners are always deterministic" |
| `TimeBasedPartitioner` (or daily or hourly) with `timestamp.extractor=Record` or `RecordField`, rotation by `flush.size`, `rotate.interval.ms` and schema changes | Yes | Docs: "The deterministic rotation strategy configuration is `rotate.interval.ms`" |
| `timestamp.extractor=Wallclock` | No | Docs: only `Record` and `RecordField` are deterministic |
| `rotate.schedule.interval.ms` set | No | Docs: "setting `rotate.schedule.interval.ms` is nondeterministic and will invalidate exactly-once guarantees" |
| Bucket versioning enabled | Yes for the latest version; older versions may hold re-uploads | Docs: "if you view the most recent version among those files, you will see that the persistence of data exactly once remains valid" |

**Rule of thumb: other things that break it.** These follow from the naming rule (same first offset, same key) rather than from the docs; test them in a non-production bucket by killing a task mid-object and comparing listings.

- Changing `flush.size`, `rotate.interval.ms`, the partitioner, `path.format`, `partition.duration.ms`, `timezone`, `topics.dir`, the format or the compression while objects are unfinished. The rebuilt objects get different boundaries or names, and the old completed-but-uncommitted objects stay. Stop the connector, let it finish, or accept duplicates.
- A transform whose output depends on the processing time or on outside state, when that output feeds the partitioner (for example a field set to "now" used by `FieldPartitioner` or `RecordField`).
- Resetting the sink offsets or recreating the connector under the same name with old objects still in the bucket ([[10 - Connect Delivery Guarantees]]).
- Lifecycle rules or people deleting objects whose records are later re-read.

Exactly-once here means "each record appears in exactly one visible object". It does not make a downstream reader transactional: a query that runs while objects are being rewritten still sees whole objects, never partial ones, but it may see an object appear that holds records already in an older, deleted or replaced version if you break the conditions above.

### Multipart upload, part size and memory

Every object is written through `S3OutputStream`, which creates a multipart upload with the first part and completes it at rotation (`S3OutputStream.java`):

| Setting | Default | Range | What it does |
|---|---|---|---|
| `s3.part.size` | 26214400 (25 MiB) | 5242880 to 2147483647 | Size of each part, and of the in-memory buffer each open object holds |
| `s3.elastic.buffer.enable` | `false` | | When `true`, the buffer starts small and grows to `s3.part.size` as data arrives; the docs warn it "may cause decreased performance or increased CPU usage" |
| `s3.elastic.buffer.init.capacity` | 131072 (128 KiB) | at least 4096 | Starting size of the elastic buffer; in the code it doubles each time it fills, up to `s3.part.size` (`ElasticByteBuffer.expand`) |

How memory is used, from the code:

- **One part buffer per open object.** Without the elastic buffer, `SimpleByteBuffer` allocates the full `s3.part.size` when the object is opened. With the default partitioner that is one buffer per assigned Kafka partition; with a field or time-based partitioner it is one per open encoded partition.
- **Parquet adds its own buffer.** The Parquet writer builds a whole row group in memory before it writes to the stream. The connector sets the page size (64 KiB) but not the row group size (`ParquetRecordWriterProvider`), so Parquet's default applies: `parquet.block.size` of 128 MB, and the Parquet docs note that larger row groups "consume more memory when writing" (parquet-java 1.15.2 `parquet-hadoop/README.md`). For objects smaller than 128 MB, the whole object's encoded data sits in memory until rotation.
- **The record queue.** Each writer queues incoming records and pauses its partition at `flush.size` queued records.

The arithmetic for one task, as a **Rule of thumb** (an upper bound to test against measured heap):

```text
part buffers  = open objects per task × s3.part.size
open objects  = assigned Kafka partitions × open encoded partitions per Kafka partition
Parquet extra = open objects × min(encoded object size, 128 MiB)
```

Worked example 5 applies it. The S3 limit of 10,000 parts means the part size also caps the object size: 25 MiB × 10,000 = about 244 GiB, far above any sensible object. Part size therefore matters for memory and request count, not for the object size limit.

Other upload settings: `s3.part.retries` (default 3, "Maximum number of retry attempts for failed requests"), `s3.retry.backoff.ms` (default 200, the first backoff; the docs describe exponential backoff with jitter "capped at 24 hours"), `s3.send.digest` (default `false`, sends an MD5 digest with each part), `s3.http.send.expect.continue` (default `true`). The code differs on the backoff cap and on what "retries" counts; see [Where documentation and code differ](#where-documentation-and-code-differ).

### Schema evolution

The docs describe `schema.compatibility`:

| Value | Behaviour (docs) |
|---|---|
| `NONE` (default) | Each object has one schema. "When the connector observes a schema change in data, it commits the current set of files for the affected topic partitions and writes the data with new schema in new files." |
| `BACKWARD` | Tracks the latest schema written. A record with a newer version rotates; a record with an older version is projected to the latest schema and written to the same objects. |
| `FORWARD` | Projects records to the oldest schema and keeps writing the same objects. |
| `FULL` | Same as `BACKWARD`. |

Constraints from the docs and the code:

- "Schema evolution only works if the records are generated with the default naming strategy, which is TopicNameStrategy." With other subject naming strategies (several record types in one topic), set `NONE` and expect "small object files because the sink connector creates a new file every time the schema ID changes between records". Subject naming strategies are in [[16 - Schemas and Schema Registry]].
- `BACKWARD`, `FORWARD` and `FULL` compare schema versions, and the code requires every schema to carry one (`Schema version required for ... compatibility`). Schemas from the Avro, Protobuf and JSON Schema converters have versions from the registry. The plain `JsonConverter` sets a version only if the schema embedded in each message has a `version` field (`JsonConverter.java`), which producers rarely send, so JSON-with-schema topics normally need `NONE`.
- With `NONE`, "change" means the Connect schemas are not equal (`StorageSchemaCompatibility.NONE.check`), not that the registry version changed.
- An enum schema change in the value fails the compatibility check in every mode except `NONE`, and the record goes to the DLQ (docs, Limitations).
- With key or header storage on, only value schemas may evolve: a key or header schema change "will currently stop with a failure" (docs).

### Rebalance, restart and scaling

- **Partition revoked in a rebalance.** `preCommit()` commits up to the last completed object; `close()` then closes the writers of the revoked partitions only, which aborts their open multipart uploads (`S3SinkTask.close`, `S3OutputStream.internalClose`). The new owner re-reads from the committed offset and rebuilds the same objects. Large objects therefore mean more re-reading after each rebalance.
- **Task or worker crash.** Nothing is closed, so open multipart uploads stay incomplete until the lifecycle rule removes them. The new owner starts from the committed offset.
- **Restart of a healthy task.** Same as a revocation of all its partitions.
- **Scaling.** The connector always creates exactly `tasks.max` tasks with identical configurations (`S3SinkConnector.taskConfigs`); partitions are spread by the sink consumer group. More tasks than input partitions leaves tasks idle ([[08 - Connect Architecture]]).
- **Start-up checks.** The task calls `HeadBucket` and fails with `Non-existent S3 bucket: <name>` only on a 404; on a 403 it logs that the bucket exists "but not in this region or we don't have permissions to it" and continues (`S3FileUtils.bucketExists`).

### Errors, retries and the dead letter queue

The DLQ and `errors.tolerance` are explained in [[09 - Connect Data Handling]]. What matters here is which S3 sink failures reach it.

| Failure | Where it goes | Source |
|---|---|---|
| Converter or transform error | Connect's own error handling (`errors.tolerance`, DLQ), before the connector sees the record | Kafka `user-guide.md`, error reporting |
| Record the partitioner cannot place (`PartitionException`: no timestamp, unsupported field type, value not a struct) | Errant record reporter (DLQ) if configured, otherwise the task fails | `TopicPartitionWriter.executeState` |
| Record that cannot be projected or written in the format (`SchemaProjectorException`, `DataException`, schema parse errors) | Errant record reporter if configured, otherwise the task fails | `TopicPartitionWriter.write`, `writeRecord` |
| Null value with `behavior.on.null.values=ignore` | Reported to the DLQ if one is configured and `report.null.values.to.dlq=true` | Docs; `S3SinkTask.maybeReportNullRecordToDlq` |
| Field named in `partition.field.name` missing from the schema | `DataException` raised outside the reporter path: the task fails | `FieldPartitioner.encodePartition` (code only) |
| A transform changed the topic name | `No writer found for topic partition ...`: the task fails. The docs list `RegexRouter`, `TimestampRouter` and others as not allowed. | Docs, Limitations; `S3SinkTask.getTopicPartitionWriterOrThrow` |
| S3 error the AWS SDK classes as retryable (throttling, 5xx, network) after the SDK's retries | `RetriableException`: the task rewinds that partition to the start of its open objects, waits `retry.backoff.ms` (default 5000), and tries again, indefinitely. The task stays `RUNNING`; lag grows. | `S3ErrorUtils`, `S3SinkTask.put` |
| S3 error that is not retryable (403 access denied, KMS key denied, bucket missing) | `ConnectException`: the task fails | `S3ErrorUtils.throwConnectException` |

**Write failures never go to the DLQ.** The DLQ holds individual bad records; an S3 outage or a permission problem is not a record problem. Alert on task state and on sink lag, not on DLQ volume, for S3 problems.

The connector also does not support buckets or objects with S3 Object Lock (docs, Limitations).

### Settings that exist in the code but not in the docs

These are defined in `S3SinkConnectorConfig.java` at `v12.1.16` and do not appear on the overview or reference page read on 2026-12-10. They are listed so you recognise them; prefer the documented behaviour.

| Setting | Default | What the code does |
|---|---|---|
| `enable.conditional.writes` | `true` | Only when `rotate.schedule.interval.ms` is set and keys and headers are not stored: completes uploads with `If-None-Match: *`, so an existing object is never overwritten. If the key exists, S3 answers 412 (Precondition Failed, per the AWS "conditional writes" page) and the task moves its start offset forward to the first offset whose object does not exist, scanning at most `max.files.scan.limit` (internal, default 100) offsets, then retries. |
| `rotate.file.on.partition.change` | `true` | With `rotate.interval.ms` and a time-based partitioner, rotates when the encoded partition changes between consecutive records. |
| `max.write.duration.ms` | `Long.MAX_VALUE` (no limit) | Caps how long one `put()` spends writing, so a slow S3 does not exceed the consumer's `max.poll.interval.ms` ([[03 - Consumers and Groups]]). |
| `partitioner.max.open.files` | -1 (no limit), internal | Rotates when a Kafka partition already has this many open objects and a record needs another one. |
| `s3.object.tagging.key.value.pairs`, `s3.object.behavior.on.tagging.error` | empty, `ignore` | Extra tags, and whether a tagging failure fails the task. `s3.object.tagging=true` (documented) adds `startOffset`, `endOffset` and `recordCount` tags. |
| `s3.schema.partition.affix.type` | `NONE` | Adds the record schema name before or after the encoded partition. |
| `json.decimal.format` | `BASE64` | How `JsonFormat` writes decimals: `BASE64` or `NUMERIC`. |

## The Aiven S3 sink

Sources for this section: the project's `s3-sink-connector/README.md` at `v3.4.5` (the connector's documentation), then the code at the same tag: `s3-sink-connector/src/main/java/io/aiven/kafka/connect/s3/`, `s3-commons/src/main/java/io/aiven/kafka/connect/` and `commons/src/main/java/io/aiven/kafka/connect/common/`. The README calls itself partly transitional: "Since version `2.6` all existing configuration is deprecated and will be replaced with new one". Use only the new dotted names (`aws.s3.bucket.name`, `file.name.template`), not the underscore names (`aws_s3_bucket`, `output_compression`).

### Object names: the file name template

The README: objects are named `<prefix><filename>`, and the file name comes from `file.name.template`, default `{{topic}}-{{partition}}-{{start_offset}}` plus `.gz` when compression is on. Variables:

| Variable | Value |
|---|---|
| `{{topic}}` | The Kafka topic |
| `{{partition}}`, `{{partition:padding=true}}` | The Kafka partition; padding gives leading zeros |
| `{{start_offset}}`, `{{start_offset:padding=true}}` | The offset of the first record in the file; padding gives leading zeros (20 digits in the code) |
| `{{timestamp:unit=yyyy}}`, `MM`, `dd`, `HH` | "the timestamp of when the Kafka record has been processed by the connector", formatted in `file.name.timestamp.timezone` (default UTC). Only these four units exist. |
| `{{key}}` | The record key as a string |

A constant prefix inside the template puts objects into folders: the README's example is `dir1/dir2/{{topic}}-{{partition:padding=true}}-{{start_offset:padding=true}}.gz`. When you set the template yourself, write the extension yourself; the connector does not add one.

The variables you use choose the **record grouper**, and only some combinations are allowed (README, "File name format"; `RecordGrouperFactory`):

| Variables in the template | Mode | What an object contains |
|---|---|---|
| `topic`, `partition`, `start_offset`, optionally `timestamp` | Changelog: grouping by topic and partition | All records of one partition (and one timestamp value) received since the last flush, in offset order |
| `key` only | Compact: grouping by key | One record: the latest value for that key before a flush. Later flushes overwrite the object. `file.max.records` must be 1 or unset. |
| `key`, `topic`, `partition` | Compact, per partition | As above, per topic and partition |
| `topic`, `partition`, `key`, `start_offset`, optionally `timestamp` (code; not in the README list) | Changelog per key | Records of one key within one partition |

The README warns about key grouping: "If the same key appears in multiple partitions, the result may be unexpected", the stored value "is non-deterministic".

> [!warning] Do not set `aws.s3.prefix`
> `aws.s3.prefix` is deprecated in the README ("Use ... `file.name.template` instead"). In the code, setting it (or the old `aws_s3_prefix`) switches the object name to the old fixed pattern `<prefix><topic>-<partition>-<padded start offset>[.avro][.gz]` and ignores `file.name.template` for naming (`S3SinkConfig.usesFileNameTemplate`, `S3SinkTask.oldFullKey`). Put folder prefixes in the template instead.

### Formats and compression

| `format.output.type` | Output | Notes from the README |
|---|---|---|
| `csv` (default) | One line per record, fields separated by commas, key and value Base64-encoded unless `format.output.fields.value.encoding=none` | Requires `ByteArrayConverter` (or `StringConverter` for keys) |
| `jsonl` | JSON lines, one object per record | No schema in the output even with `value.converter.schemas.enable=true` |
| `json` | One JSON array per file | Same |
| `parquet` | Parquet with a record of `key`, `offset`, `timestamp`, `headers`, `value` as selected | With `JsonConverter`, messages must carry a schema; header values must all have the same type |

`format.output.fields` chooses which of `key`, `value`, `offset`, `timestamp` and `headers` are written (default `value`). `format.output.envelope=false` drops the `{"value": ...}` wrapper when only one field is written.

`file.compression.type` takes `gzip`, `snappy`, `zstd` or `none`. The README gives the default as `gzip` in its property list and as `none` in its example; set it explicitly ([Where documentation and code differ](#where-documentation-and-code-differ)). For text formats the whole file is compressed; for Parquet the code passes it to Parquet as the column codec (`ParquetConfig.compressionCodecName`), so the file stays a valid Parquet file.

From the code (not in the README): `format.output.type=avro` also exists and writes an Avro container file with a `.avro` extension in the default name (`FormatType.AVRO`). Parquet and Avro output need schemas on both key and value; a record without them fails with `Record must have schemas for key and value` (`SchemaBasedTopicPartitionRecordGrouper`).

### When an object is written

The README's description is short: "Incoming records are being grouped until flushed. The connector flushes grouped records in one file per `offset.flush.interval.ms` setting for partitions that have received new messages during this period. The setting defaults to 60 seconds." `offset.flush.interval.ms` is the worker setting from earlier in this file, so the object cadence of every Aiven sink in a Connect cluster follows one worker-wide value.

| Trigger | Setting and default | Documented behaviour | Effect |
|---|---|---|---|
| Offset commit | `offset.flush.interval.ms` (worker), 60000 | One file per partition per interval, for partitions with new data | Main control of object size and latency. Larger values: bigger objects, more memory, later visibility, more re-reading after a crash. |
| Record count | `file.max.records`, 0 (unlimited) | "The maximum number of records to put in a single file" | Smaller objects. |
| Byte count | `file.max.bytes`, 0 (unlimited) | "The maximum number of bytes to put in a single file" (configuration description in `SinkConfigFragment`; not in the README) | Uses a rough size estimate (below). |
| Upload pacing | `max.linger.ms`, 10000 (1000 to 60000) | "The maximum amount of time in milliseconds for the sink connector to wait before starting to upload data if no other threshold is met" (configuration description) | Moves buffered records into the open uploads; does not finish objects. |
| Part size | `aws.s3.part.size.bytes`, 60 MiB (5 MiB to 2 GiB) | "Multipart uploads begins as soon as a part size of data is available ..., the upload is completed when it meets the number of allowed records in a single file, or a flush is called by the connector" | See memory below. |
| Schema change (Parquet, Avro) | none | not documented | Starts a new object for the partition. |
| Hour change (template with `timestamp`) | `file.name.timestamp.timezone` | Records processed in a new hour get a new name | A new object per hour per partition. |
| Rebalance, task stop | none | not documented | All open objects are finished (see rebalance below). |

How the code implements this (`S3SinkTask.java`):

- `put()` adds each record to the record grouper and to a byte estimate. When the estimate reaches `aws.s3.part.size.bytes`, or `max.linger.ms` has passed since the last write, the buffered records are written into one `S3ObjectWriter` per object key, which streams them into a multipart upload.
- `flush()`, called by the default `preCommit()` at every offset commit, writes what is left, then closes every open writer (each close completes its multipart upload), clears the grouper, and only then lets the worker commit offsets. If any close fails, `flush()` throws, offsets are not committed, and the worker rewinds.
- `file.max.records` and `file.max.bytes` work by calling `requestCommit()`, which makes the worker run an offset commit soon. That commit finishes **every** open object of the task, not only the one that reached the limit.
- The byte estimate is "a rough approximation based on the byte length of the key and value's String representation" plus 20 bytes per record (`BufferTracker.estimateRecordSize`). For struct values it is the length of the struct's `toString()`, not of the bytes written, so `file.max.bytes` and the part-size trigger are approximate.
- While the estimate is above the part size, the task pauses all its partitions, and resumes when it falls to half (`checkRecordSize`).

> [!question] Verify against current documentation
> In the 3.4.5 code, with `file.max.records` greater than 0, the grouper appears to start a new object for a partition after every write cycle (every `max.linger.ms` or part-size write), not only after the record limit: the partition's record list is cleared after each write, and the rotation check treats an empty list as "rotate" (`TopicPartitionRecordGrouper` constructor and `clearFileBuffers`, `S3SinkTask.writeBufferedRecordsToS3`). Old writers stay open until the next offset commit, each holding a part buffer. The README does not describe this. Test it in a non-production bucket before relying on `file.max.records`; with the default (unlimited) the object for a partition is reused across write cycles.

### Offsets and delivery: at-least-once

The Aiven task does not override `preCommit()`, so Kafka's default applies: "The default implementation simply invokes `flush(Map)` and is thus able to assume all `currentOffsets` are safe to commit" (`SinkTask.java`). After `flush()` succeeds, every record delivered to the task is in a completed object, and the worker commits the consumed positions.

What happens after a crash between an upload and the commit:

- The task restarts at the last committed offset. The first object it writes for each partition starts at that offset, so with a template of `topic`, `partition` and `start_offset` only, it gets the same key as an object written before the crash and replaces it.
- Later objects start wherever the new run's flush boundaries fall, which depend on timing. Records already in objects with other start offsets are written again under new keys. Those are duplicates.
- With a `timestamp` variable from the wall clock, even the first object can get a new key, so all re-read records become duplicates.
- Key grouping (`{{key}}` templates) is naturally idempotent for the latest value per key, apart from the multi-partition warning above.

The README makes no exactly-once claim. Treat the Aiven sink as at-least-once and make readers tolerate duplicates: keep `offset` in `format.output.fields` and deduplicate on topic, partition and offset, which is pattern D (downstream deduplication) in [[10 - Connect Delivery Guarantees]]. The changelog grouping is not pattern B, because its object boundaries follow the commit timer rather than the offsets. The key grouping behaves like pattern A (idempotent write by key) for the latest value per key.

### Multipart upload, part size and memory

| Setting | Default | Range | Source |
|---|---|---|---|
| `aws.s3.part.size.bytes` | 62914560 (60 MiB) | 5 MiB to 2 GiB | README; `S3SinkConfig.DEFAULT_PART_SIZE` |

From the code (`S3OutputStream.java`, `S3ObjectWriter.java`):

- Each open object allocates a `ByteBuffer` of the full part size when its writer is created. There is no elastic option.
- Each part upload copies the buffer contents once more while the request is built (`inputStream.readAllBytes()`), so expect a transient second part-sized array during an upload.
- An object stays open from its first record until the next offset commit. The number of open objects per task is the number of distinct object keys seen since the last commit: normally one per assigned partition that received data, plus one per extra hour (timestamp templates), per schema change (Parquet, Avro), and per extra write cycle when `file.max.records` is set (the question box above).
- On top of that, the grouper holds the records not yet written, up to about one part size by the estimate before the task pauses.

The arithmetic for one task, **Rule of thumb**:

```text
part buffers = open objects per task × aws.s3.part.size.bytes
record buffer ≈ up to aws.s3.part.size.bytes (estimated), plus one transient part copy per upload
```

With the 60 MiB default this grows quickly: 12 partitions per task is 720 MiB of part buffers alone (worked example 5). Lower the part size before anything else; 8 MiB to 16 MiB parts are plenty for objects of a few hundred MiB.

On failure, a part upload error aborts that multipart upload. A failed complete does not abort it, and a crashed task leaves its uploads open; the README tells you to add the lifecycle rule for incomplete uploads ("Cleaning temporary files from failed multipart uploads").

S3 request retries are set by `aws.s3.backoff.delay.ms` (default 100), `aws.s3.backoff.max.delay.ms` (default 20000) and `aws.s3.backoff.max.retries` (default 3, at most 30). `kafka.retry.backoff.ms` sets how long Connect waits before redelivering after a retriable error (README).

### Schema handling

There is no `schema.compatibility` setting. For Parquet and Avro output the code starts a new object whenever the key or value schema of a partition's records changes (`SchemaBasedTopicPartitionRecordGrouper`), so each object has one schema; the README says only that the Parquet schema is built from the key and value schemas. For CSV and JSON output schemas are not written at all. A topic whose records alternate between schemas therefore produces one small object per run of identical schemas, like the Confluent sink with `NONE`.

### Rebalance, restart and errors

- **Partitions revoked.** The worker calls `preCommit()` for the revoked partitions, which runs `flush()`. `flush()` finishes all open objects of the task, including those of partitions the task keeps, then offsets are committed for the revoked partitions (`WorkerSinkTask.commitOffsets`). Every rebalance therefore cuts every open object of every affected task short: frequent rebalances mean small objects.
- **Task stop.** `stop()` closes, and so completes, any writer still open.
- **Crash.** Open uploads stay incomplete; records since the last commit are re-read (duplicates as above).
- **Errors.** The task does not use Connect's errant record reporter, so no record reaches the DLQ from the connector itself; only converter and transform errors can ([[09 - Connect Data Handling]]). A failed S3 write in `put()` is thrown as a `ConnectException`, which fails the task (`processSingleFileWrite`, `writeBufferedRecordsToS3`); a failure while closing objects in `flush()` makes the commit fail and the worker rewind. Use Strimzi's `autoRestart` for transient S3 errors ([[11 - Running Connect]]).
- **Tasks.** As with any sink, partitions are spread over the tasks by the sink consumer group.
- **Transforms that rename topics.** Object keys use the topic the task sees, after transforms, while offsets are committed by the worker for the original coordinates ([[09 - Connect Data Handling]], transforms that change topics on sinks). Renaming topics on this sink changes object names but not offset handling. The Confluent sink rejects such transforms instead.

## The two connectors compared

| Topic | Confluent S3 sink 12.1.16 | Aiven S3 sink 3.4.5 |
|---|---|---|
| Licence | Confluent Community License 1.0 (source-available, not open source) | Apache License 2.0 |
| Connector class | `io.confluent.connect.s3.S3SinkConnector` | `io.aiven.kafka.connect.s3.AivenKafkaConnectS3SinkConnector` |
| Output formats | Avro, Parquet, JSON lines, raw bytes | CSV, JSON lines, JSON array, Parquet (Avro in code) |
| Compression | Avro codec; Parquet codec (default Snappy); gzip for JSON and bytes | `file.compression.type`: gzip, snappy, zstd, none (Parquet: column codec) |
| Folder layout | Partitioner classes: Kafka partition, record fields, time buckets in any `path.format` | `file.name.template` with topic, partition, start offset, key, and year/month/day/hour |
| Time source for folders | Record timestamp, a field, or wall clock (`timestamp.extractor`) | Processing time (README); see differences for the code |
| Object finished by | `flush.size`, `rotate.interval.ms` (record time), `rotate.schedule.interval.ms` (wall clock), schema change | Every offset commit (`offset.flush.interval.ms`, worker-wide), `file.max.records`, `file.max.bytes`, rebalance, schema change |
| Per-connector control of object cadence | Yes | No: the main control is a worker setting |
| Offsets committed | Only up to completed objects (`preCommit`) | All delivered records, after closing all objects (`flush`) |
| Delivery to S3 | Exactly-once with deterministic partitioner and rotation (docs) | At-least-once |
| Default part size, memory per open object | 25 MiB; elastic buffer option | 60 MiB; no elastic option |
| Open objects per partition | One per encoded partition | One per object key since the last commit |
| Schema evolution | `schema.compatibility`: NONE, BACKWARD, FORWARD, FULL with projection | New object on any schema change (Parquet, Avro) |
| Keys and headers | Optional companion objects | Fields inside each output record |
| Tombstones | `behavior.on.null.values`: fail (default), ignore, write | Written as empty fields in CSV; check your format |
| Errant records to DLQ | Yes for partitioning, projection and format errors, and null values | No (only converter and transform errors, via Connect) |
| S3 write errors | Retriable: rewind and retry, task stays RUNNING; others: task FAILED | Task FAILED (write in `put`) or rewind (close in `flush`) |
| Rebalance | Open uploads of revoked partitions aborted, work redone | All open objects of the task finished early |
| SSE | `s3.ssea.name` (AES256, aws:kms), `s3.sse.kms.key.id`, SSE-C | `aws.s3.sse.algorithm` (AES256, aws:kms, aws:kms:dsse), no key ID setting |
| Default region | `us-west-2` | `us-east-1` |
| Object tagging | Optional offsets and count tags | No |

How to choose, if you get to choose: the Confluent sink when you need exactly-once objects, record-time folders or per-connector rotation control, and its licence is acceptable for your use. The Aiven sink when the Apache licence matters, at-least-once is acceptable (readers deduplicate on offset), and one object per partition per commit interval suits you. The choice is the user's; this table is the evidence.

> [!example] The Tombstones row for Aiven
> The README says only that null keys, values or timestamps are written as empty strings in CSV ("If the key, the value or the timestamp is null, an empty string will be output instead"). It says nothing for JSON or Parquet. Test tombstone handling with your format before relying on it.

## Small files: why they happen and how to avoid them

Small objects hurt in three ways. Query engines list and open every object, and Athena's tuning guide says "Datasets that consist of many small files result in poor overall query performance" (Athena "Optimize data", read 2026-12-10). Every object costs at least three S3 write requests. And S3 Lifecycle, replication and inventory all scale with object count.

The number of objects is roughly, per Kafka partition:

```text
Confluent: objects per day ≈ max( records per day / flush.size,
                                  86,400 s / rotation interval in s,
                                  time folders per day )  × open encoded partitions
           + extra rotations from schema changes and late records
Aiven:     objects per day ≈ 86,400 s / offset.flush.interval.ms in s   (for partitions with data)
           + extra objects from hour changes, schema changes, file.max.records and rebalances
```

| Cause | Connector | Fix |
|---|---|---|
| Low `flush.size` or short `rotate.schedule.interval.ms` | Confluent | Size them from the partition's record rate (worked example 1). |
| Default 60 s `offset.flush.interval.ms` | Aiven | Raise the worker setting (for example 300000), ideally in a Connect cluster dedicated to S3 sinks, because it also changes source offset commit timing for every connector there ([[11 - Running Connect]]). |
| Many Kafka partitions for little data | Both | Each Kafka partition writes its own objects. An archive of a 48-partition topic with 1 MB/s writes 48 objects per rotation. Fewer partitions on new topics, or a longer rotation. |
| High-cardinality `FieldPartitioner` field | Confluent | Partition only by low-cardinality fields, or by time. |
| Out-of-order record timestamps with `rotate.interval.ms` | Confluent | Each switch between time folders rotates ("one writer at a time"). Use `Record` time from a producer that sets it in order, or accept `rotate.schedule.interval.ms` (not exactly-once). |
| Several schemas in one topic | Both | Separate topics per schema, or Confluent with `schema.compatibility=NONE` and acceptance of more objects. |
| Frequent rebalances | Aiven mainly | Stabilise the Connect cluster ([[08 - Connect Architecture]]): each rebalance finishes all open Aiven objects. For Confluent a rebalance re-reads data but does not create extra objects. |
| `file.max.records` set | Aiven | Leave unset unless you have tested it (see the question box in the Aiven section). |

**Rule of thumb: target object size.** Aim for objects of tens to a few hundred MiB for data that engines query directly. Why: larger objects mean fewer requests and less listing per query, while the memory for an open object (part buffer, plus a Parquet row group of up to 128 MB) and the delay before data is visible grow with object size. Test it by running your typical query against one day written with two settings and comparing planning time, scanned bytes and S3 request counts. If latency requirements force small objects, compact them later (Athena's guide suggests "Glue ETL to combine them into larger files"), or consider an Iceberg sink ([[14 - Other Common Connectors]]).

## S3 request-rate limits

From "Best practices design patterns: optimizing Amazon S3 performance" (read 2026-12-10): "Amazon S3 supports at least 3,500 PUT/COPY/POST/DELETE or 11,000 GET/HEAD requests per second per partitioned prefix and automatically scales to higher request rates as your traffic grows." Scaling "happens gradually and is not instantaneous. While Amazon S3 is scaling to your new higher request rate, you might see some 503 (Slow Down) errors." A prefix is just leading characters: "organizing keys into folder-like paths does not by itself increase your request rate."

What this means for S3 sinks:

- Every multipart request counts as a write: `CreateMultipartUpload` and `CompleteMultipartUpload` are POSTs, `UploadPart` is a PUT. An object of size S costs `2 + ceil(S / part size)` write requests, plus one `PutObjectTagging` with Confluent's `s3.object.tagging=true`.
- Sinks rarely come near the limit with sensible object sizes. They do when many partitions rotate at the same moment into one prefix with tiny objects: scheduled rotation fires for every partition at the same wall-clock instant (worked example 6).
- 503 Slow Down responses are retried by the AWS SDK (Confluent: `s3.part.retries`; Aiven: `aws.s3.backoff.*`). If retries run out, the Confluent task rewinds and retries after `retry.backoff.ms`; the Aiven task fails or rewinds.
- Readers count too: Athena's guide warns that a query over "many thousands of files" can exceed request quotas and fail with `SlowDown: Please reduce your request rate`.

> [!info] Two AWS pages give different GET numbers
> The S3 performance page says 11,000 GET/HEAD requests per second per partitioned prefix; Athena's "Optimize data" page says "Amazon S3 supports up to 5,500 requests per second to a single index partition". This file uses the S3 page, which is the more specific source.

## IAM permissions, action by action

S3 sinks on EKS (Amazon Elastic Kubernetes Service) normally get AWS credentials from the worker pod's identity through the AWS SDK's default credential chain; setting that up on Strimzi is in [[11 - Running Connect]]. Both connectors use the AWS SDK for Java 2.x default provider when no keys are configured (Confluent: `s3.credentials.provider.class` default `DefaultCredentialsProvider`; Aiven: `S3ConfigFragment.getCustomCredentialsProviderV2`). This section is about what that identity must be allowed to do.

### What the documentation asks for

| Connector | Documented permissions |
|---|---|
| Confluent | Text: `PutObject`, `GetObject`, `AbortMultipartUpload`. Example policy: `s3:ListAllMyBuckets` on `arn:aws:s3:::*`; `s3:ListBucket`, `s3:GetBucketLocation` on the bucket; `s3:PutObject`, `s3:GetObject`, `s3:AbortMultipartUpload`, `s3:PutObjectTagging` on the objects ("IAM Policy for S3") |
| Aiven | `s3:GetObject`, `s3:PutObject`, `s3:AbortMultipartUpload`, `s3:ListMultipartUploadParts`, `s3:ListBucketMultipartUploads` ("Authorization") |

### What the code calls, mapped to IAM actions

The mapping is from the AWS Service Authorization Reference, "Actions, resources, and condition keys for Amazon S3", table "API operations defined by Amazon S3" (read 2026-12-10).

| S3 API call | Confluent: when | Aiven: when | IAM action (Service Authorization Reference) | Resource |
|---|---|---|---|---|
| `HeadBucket` | Task start | never | `s3:ListBucket` | Bucket |
| `CreateMultipartUpload` | Each object | Each object | `s3:PutObject` | Object |
| `UploadPart` | Each part | Each part | `s3:PutObject` | Object |
| `CompleteMultipartUpload` | Each object | Each object | `s3:PutObject` | Object |
| `AbortMultipartUpload` | Writer closed on revoke or failure | Part upload failure | `s3:AbortMultipartUpload` | Object |
| `HeadObject` | Only with conditional writes (scheduled rotation), after a 412 | never | `s3:GetObject` | Object |
| `PutObjectTagging` | Only with `s3.object.tagging=true` | never | `s3:PutObjectTagging` | Object |
| ACL header on create | Only with `s3.acl.canned` | never | The reference also lists `s3:PutObjectAcl` for `CreateMultipartUpload` | Object |
| KMS, through S3 | SSE-KMS with a customer managed key | Same | `kms:GenerateDataKey` and `kms:Decrypt` on the key: "To perform a multipart upload to encrypt an object with an AWS KMS key, you must have the `kms:GenerateDataKey` and `kms:Decrypt` permissions for the key" (S3 user guide, "Using server-side encryption with AWS KMS keys", read 2026-12-10) | KMS key |
| `sts:AssumeRole` | With `AwsAssumeRoleCredentialsProvider` | With `aws.sts.role.arn` | `sts:AssumeRole` on the target role | IAM role |

Searches of the sink code at both tags found no calls to `ListBuckets`, `GetBucketLocation`, `ListParts` or `ListMultipartUploads`. The Confluent `HeadBucket` check also tolerates a 403 (it logs and continues), so `s3:ListBucket` is not strictly needed to start.

**Assuming another role per connector.** Running separate Connect clusters per permission set is described in [[11 - Running Connect]]. Inside one cluster, the Confluent docs show role chaining with their own provider:

```properties
s3.credentials.provider.class=io.confluent.connect.s3.auth.AwsAssumeRoleCredentialsProvider
s3.credentials.provider.sts.role.arn=arn:aws:iam::111122223333:role/orders-archive-writer
s3.credentials.provider.sts.role.session.name=orders-to-s3
s3.credentials.provider.sts.role.external.id=orders-to-s3-external-id
```

The code passes every connector setting that starts with `s3.credentials.provider.` to the provider with that prefix removed, and the provider reads `sts.role.arn`, `sts.role.external.id`, `sts.role.session.name` and an optional `sts.region` (`S3SinkConnectorConfig.getCredentialsProvider`, `auth/AwsAssumeRoleCredentialsProvider.java`). The worker's own role then needs `sts:AssumeRole` on each target role, and anyone who can create a connector can name any role the worker may assume.

> [!warning] Use the prefixed names for the assume-role settings
> The Confluent configuration reference lists these settings as bare `sts.role.arn`, `sts.role.external.id` and `sts.role.session.name`. The code does not read bare names from the connector configuration; only `s3.credentials.provider.sts.*` reaches the provider, as in the overview page's example. With bare names the role is not assumed. See [Where documentation and code differ](#where-documentation-and-code-differ).

The Aiven sink assumes a role when `aws.sts.role.arn` is set (README), with `aws.sts.role.external.id` recommended "for the security reason".

**Recommendation.** Start from the documented list (**Documented**), scoped to one bucket and, where you can, one prefix. Remove actions only after a test run with the trimmed policy and the exact settings you use in production (**Rule of thumb**: the code paths that need `s3:GetObject` and `s3:PutObjectTagging` in Confluent are switched on by settings, so a policy that works today can fail after a configuration change). Never grant `s3:DeleteObject`: neither sink needs it, and without it a misconfigured connector cannot destroy data. Both policies are in worked example 7.

## Encryption: SSE-S3, SSE-KMS and Bucket Keys

The AWS facts, from the S3 user guide pages "Using server-side encryption with AWS KMS keys (SSE-KMS)", "Configuring default encryption" and "Reducing the cost of SSE-KMS with Amazon S3 Bucket Keys" (all read 2026-12-10):

- "Starting January 5, 2023, all new object uploads to Amazon S3 are automatically encrypted at no additional cost" with SSE-S3 as the base level.
- "If your PUT request headers don't include encryption information, Amazon S3 uses the bucket's default encryption settings to encrypt the objects."
- "If your PutObject request specifies `aws:kms` in the `x-amz-server-side-encryption` header, but does not specify the `x-amz-server-side-encryption-aws-kms-key-id` header, then Amazon S3 assumes that you want to use the AWS managed key." AWS managed keys "can't be shared cross-account".
- The KMS key must be in the same Region as the bucket. With SSE-KMS "you are subject to the requests per second (RPS) quotas of AWS KMS". An S3 Bucket Key "can reduce your AWS KMS request costs by up to 99 percent", and a request header can override the bucket's Bucket Key setting.

What each connector sends (code):

| Connector setting | Header sent on `CreateMultipartUpload` | Result |
|---|---|---|
| Confluent `s3.ssea.name` empty (default) | none | Bucket default encryption |
| Confluent `s3.ssea.name=AES256` | SSE-S3 | SSE-S3 |
| Confluent `s3.ssea.name=aws:kms` and `s3.sse.kms.key.id=<key ARN>` | SSE-KMS with that key | SSE-KMS with your key |
| Confluent `s3.ssea.name=aws:kms`, no key ID | none (the code sends the KMS header only with a key ID) | Bucket default encryption |
| Confluent `s3.ssea.name=AES256` and `s3.sse.customer.key` | SSE-C headers on create and every part | SSE-C (customer-provided key) |
| Aiven `aws.s3.sse.algorithm` unset | none | Bucket default encryption |
| Aiven `aws.s3.sse.algorithm=AES256` | SSE-S3 | SSE-S3 |
| Aiven `aws.s3.sse.algorithm=aws:kms` | SSE-KMS without a key ID | The AWS managed key `aws/s3`, per the AWS rule above, not your customer managed key |

Neither connector sends the Bucket Key header, so the bucket's Bucket Key setting applies.

**Recommendation (Rule of thumb, applies to both connectors):** set the bucket's default encryption to SSE-KMS with a customer managed key and enable the S3 Bucket Key; leave the connector's encryption setting unset; give the worker role `kms:GenerateDataKey` and `kms:Decrypt` on that key. Why: it works identically for both connectors, keeps encryption policy in one place that the bucket owner controls, and Bucket Keys keep KMS request rates far below the quotas. Test it by uploading through the connector and checking each object's encryption key in its metadata (`HeadObject`), and watch for KMS throttling in CloudTrail or connector logs.

> [!warning] Bucket policies that require the KMS key header
> The AWS SSE-KMS page shows a bucket policy that denies `s3:PutObject` when the request has no `x-amz-server-side-encryption-aws-kms-key-id` header. With that policy, the bucket-default approach fails for both connectors, and the Aiven sink cannot comply at all because it has no key ID setting. If you need to enforce a key, use the Confluent sink with `s3.ssea.name=aws:kms` and `s3.sse.kms.key.id`, or enforce through the bucket's default encryption instead of a deny policy.

## Reading the output with Trino or Athena

This section states only what the Athena documentation and the Trino 484 Hive connector documentation (both read 2026-12-10) say. Details of running Trino or Athena are out of scope.

### Lay out the keys as Hive-style partitions

Athena "can use Apache Hive style partitions, whose data paths contain key value pairs connected by equal signs (for example, `country=us/...`)". Trino's `sync_partition_metadata` expects "the partition column names in file system paths to use lowercase (e.g. `col_x=SomeValue`)" unless `case_sensitive` is false.

| Connector | Layout that produces Hive-style time partitions |
|---|---|
| Confluent | `TimeBasedPartitioner` with `path.format='year'=YYYY/'month'=MM/'day'=dd/'hour'=HH` (or `'dt'=YYYY-MM-dd`), `timestamp.extractor=Record`. Table location: `s3://<bucket>/<topics.dir>/<topic>/`. |
| Aiven | A template with constant folder names: `<topic>/year={{timestamp:unit=yyyy}}/month={{timestamp:unit=MM}}/day={{timestamp:unit=dd}}/hour={{timestamp:unit=HH}}/{{topic}}-{{partition:padding=true}}-{{start_offset:padding=true}}.<ext>`. The hour is processing time (README). |

Athena also advises: "store files in a flat structure in each partition location. Do not use any additional directory hierarchies", because "When Athena plans a query, it lists all files in all partitions matched by the query." Keep one table per folder hierarchy: "keep data for separate tables in separate folder hierarchies". For the Confluent sink, the `.keys.*` and `.headers.*` companion objects sit in the same folders as the value objects, so do not enable them on connectors whose output a table reads directly.

**Rule of thumb: use `timezone=UTC`** (Confluent) and `file.name.timestamp.timezone=UTC` (Aiven, the default). Local time zones with daylight saving have an hour that repeats and an hour that does not exist once a year, which makes hourly folders ambiguous. Test by checking the folders written across a daylight-saving change in a test bucket if you must use local time.

### Register partitions

| Engine | Options (from its docs) |
|---|---|
| Athena | `MSCK REPAIR TABLE` for Hive-style partitions; Athena's guide advises against it for ongoing maintenance because it "can take a long time to run, only adds new partitions, and does not remove old partitions". `ALTER TABLE ADD PARTITION`, AWS Glue crawlers, or **partition projection**, which "removes the need to manage partitions altogether" and suits predictable patterns such as dates. With projection, "make sure to include predicates on all partition keys", and Athena ignores partition metadata in the catalog for that table. |
| Trino (Hive connector) | `system.sync_partition_metadata(schema_name, table_name, mode, case_sensitive)` with modes `ADD`, `DROP`, `FULL`; `system.register_partition(...)` for one location; Athena-style partition projection support, enabled by default by the catalog property `hive.partition-projection-enabled` and per table by `partition_projection_enabled`. |

Athena also says partition keys should be `STRING`: "Athena requires partition keys to be of type STRING in order to push down partition filtering into AWS Glue."

### Formats and file sizes for queries

- Athena recommends columnar formats such as Parquet, and "When using columnar file formats, make sure that your files aren't too small."
- The Trino Hive connector reads ORC, Parquet, Avro, JSON, OpenX JSON, text, CSV and others (`format` table property values listed in its docs). Raw byte output (Confluent `ByteArrayFormat`) is only queryable if the bytes happen to be text in one of those formats.
- An object becomes visible only when its multipart upload completes, so a query never sees half an object. With the Confluent sink and deterministic settings, a rewritten object replaces an identical one. With the Aiven sink, deduplicate on topic, partition and offset in queries or in a compaction job.

## Worked examples

All bucket names, account IDs, key IDs and rates below are placeholders. The bucket name `example-com-kafka-archive` has no dots on purpose: AWS documents restrictions for bucket names with dots (for example with Transfer Acceleration), so hyphens are the safer habit.

### 1. Confluent: hourly Parquet folders, exactly-once

> [!info] Illustrative. Built from the Confluent overview and configuration reference (read 2026-12-10), `S3SinkConnectorConfig.java` and `TopicPartitionWriter.java` at v12.1.16, `TimeBasedPartitioner.java` at storage-common 12.0.18, and the `KafkaConnector` CRD (`047-Crd-kafkaconnector.yaml`, Strimzi 1.3.1). The traffic numbers are assumptions.

Assumptions: topic `orders`, 12 partitions, 3,000 records/s in total, 1 KiB per record as written by the producer, values in Avro through a schema registry. Requirements: hourly folders by event time, objects of roughly 100 MiB or more before compression, no duplicates.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnector
metadata:
  name: orders-to-s3
  namespace: kafka
  labels:
    strimzi.io/cluster: data-connect
spec:
  class: io.confluent.connect.s3.S3SinkConnector
  tasksMax: 3
  autoRestart:
    enabled: true
    maxRestarts: 10
  config:
    topics: orders
    s3.bucket.name: example-com-kafka-archive
    s3.region: us-east-1
    topics.dir: raw
    storage.class: io.confluent.connect.s3.storage.S3Storage
    format.class: io.confluent.connect.s3.format.parquet.ParquetFormat
    parquet.codec: snappy
    key.converter: org.apache.kafka.connect.storage.StringConverter
    value.converter: io.confluent.connect.avro.AvroConverter
    value.converter.schema.registry.url: https://schema-registry.example.com:8081
    partitioner.class: io.confluent.connect.storage.partitioner.TimeBasedPartitioner
    path.format: "'year'=YYYY/'month'=MM/'day'=dd/'hour'=HH"
    partition.duration.ms: 3600000
    locale: en-US
    timezone: UTC
    timestamp.extractor: Record
    flush.size: 150000
    rotate.interval.ms: 900000
    schema.compatibility: NONE
    behavior.on.null.values: ignore
    s3.part.size: 26214400
```

Arithmetic:

| Quantity | Calculation | Result |
|---|---|---|
| Records per partition | 3,000 / 12 | 250 records/s |
| Time to reach `flush.size` | 150,000 / 250 | 600 s (10 min) |
| Raw bytes per object | 150,000 × 1 KiB | about 146 MiB before Parquet encoding and Snappy |
| Objects per partition per day | 86,400 / 600 = 144, plus at most 24 extra rotations at hour changes | at most 168 |
| Objects per day | 12 × 168 | at most 2,016 |
| Data visible after | up to 10 min for the object, plus up to 60 s for the offset commit | |

Why each choice:

- `timestamp.extractor: Record` plus rotation only by `flush.size`, `rotate.interval.ms` and schema changes meets the docs' exactly-once conditions. `rotate.schedule.interval.ms` is left unset for that reason.
- `rotate.interval.ms: 900000` bounds the time span in an object when traffic is low. It does not bound latency: a partition that goes quiet keeps its last object open until the next record arrives. If that matters more than exactly-once, see example 2.
- The hourly `path.format` and `partition.duration.ms: 3600000` agree. With `rotate.interval.ms` set, the first record of a new hour rotates the object, so objects never span two folders.
- `behavior.on.null.values: ignore` because the default `fail` would stop the task on the first tombstone.

Memory per task: 12 partitions over 3 tasks is 4 partitions per task, with one open object each (one writer at a time). Part buffers: 4 × 25 MiB = 100 MiB. Parquet row groups: each object's encoded data stays in memory up to the 128 MB row group size, so up to 4 × 128 MB ≈ 488 MiB as an upper bound. The record queue pauses at `flush.size` records per partition, which only fills when S3 is slow. Budget roughly 600 MiB per task plus the consumer and worker baseline from [[11 - Running Connect]] (sizing workers), then measure. Halving `flush.size` roughly halves the Parquet term.

### 2. Confluent: gzip JSON lines every five minutes, at-least-once

> [!info] Illustrative. Built from the Confluent overview ("Write raw message values into S3", scheduled rotation) and configuration reference (read 2026-12-10), and `TopicPartitionWriter.java`, `S3SinkConnectorConfig.java` at v12.1.16. Rates are assumptions.

Assumptions: topic `clickstream`, 24 partitions, schemaless JSON values, analysts want data in S3 within about 5 minutes, and duplicates are acceptable.

```properties
name=clickstream-to-s3
connector.class=io.confluent.connect.s3.S3SinkConnector
tasks.max=4
topics=clickstream
s3.bucket.name=example-com-kafka-archive
s3.region=us-east-1
topics.dir=raw
storage.class=io.confluent.connect.s3.storage.S3Storage
format.class=io.confluent.connect.s3.format.json.JsonFormat
s3.compression.type=gzip
key.converter=org.apache.kafka.connect.storage.StringConverter
value.converter=org.apache.kafka.connect.json.JsonConverter
value.converter.schemas.enable=false
partitioner.class=io.confluent.connect.storage.partitioner.TimeBasedPartitioner
path.format='dt'=YYYY-MM-dd/'hour'=HH
partition.duration.ms=3600000
locale=en-US
timezone=UTC
timestamp.extractor=Record
flush.size=500000
rotate.schedule.interval.ms=300000
schema.compatibility=NONE
behavior.on.null.values=ignore
s3.elastic.buffer.enable=true
```

- `rotate.schedule.interval.ms=300000` with `timezone=UTC` rotates at :00, :05, :10 and so on, even on idle partitions, because Connect calls `put()` at least every `offset.flush.interval.ms`. Latency: about 5 minutes plus up to 60 seconds.
- This breaks exactly-once (docs). Objects per day: 24 partitions × 288 windows = 6,912, plus extra objects when late records open a second hour folder.
- `flush.size=500000` is a safety cap that normal traffic should not reach in 5 minutes.
- With scheduled rotation set, the undocumented `enable.conditional.writes` (default `true`) is active: after a restart the task will not overwrite an object that exists and skips forward instead ([settings in the code](#settings-that-exist-in-the-code-but-not-in-the-docs)).
- Memory: 6 partitions per task, up to 2 open hour folders each around the hour boundary, so up to 12 open objects. With fixed buffers that is 12 × 25 MiB = 300 MiB per task; the elastic buffer starts each at 128 KiB and grows only as data arrives, which suits small 5-minute objects.

### 3. Aiven: hourly folders of gzip JSON lines

> [!info] Illustrative. Built from the Aiven `s3-sink-connector/README.md` at v3.4.5 (template variables, formats, compression, part size) and the configuration definitions in `FileNameFragment.java`, `SinkConfigFragment.java` and `S3ConfigFragment.java` at the same tag. Rates are assumptions.

Assumptions: topic `audit-events`, 6 partitions, 200 records/s in total, 2 KiB per record, JSON values without schemas, a Connect cluster dedicated to S3 sinks with the worker setting `offset.flush.interval.ms=300000`.

```properties
name=audit-to-s3
connector.class=io.aiven.kafka.connect.s3.AivenKafkaConnectS3SinkConnector
tasks.max=2
topics=audit-events
aws.s3.bucket.name=example-com-kafka-archive
aws.s3.region=us-east-1
key.converter=org.apache.kafka.connect.storage.StringConverter
value.converter=org.apache.kafka.connect.json.JsonConverter
value.converter.schemas.enable=false
format.output.type=jsonl
format.output.fields=key,value,offset,timestamp
format.output.envelope=true
file.compression.type=gzip
file.name.template=raw/audit-events/year={{timestamp:unit=yyyy}}/month={{timestamp:unit=MM}}/day={{timestamp:unit=dd}}/hour={{timestamp:unit=HH}}/{{topic}}-{{partition:padding=true}}-{{start_offset:padding=true}}.jsonl.gz
file.name.timestamp.timezone=UTC
aws.s3.part.size.bytes=8388608
```

- The template contains `topic`, `partition` and `start_offset`, so this is changelog grouping, and the `timestamp` variables give hourly Hive-style folders by processing time.
- `offset` is written into every line so that readers can deduplicate (pattern D in [[10 - Connect Delivery Guarantees]]).
- `file.compression.type` and the template extension are set explicitly; the template must carry `.jsonl.gz` itself.
- Object size: 200 / 6 ≈ 33 records/s per partition × 300 s × 2 KiB ≈ 19.5 MiB raw per object every 5 minutes. With the default 60 s commit interval it would be about 3.9 MiB, five times as many objects.
- Objects per day: 6 × 288 = 1,728, plus up to 6 per hour change.
- Memory per task: 3 partitions, up to 2 open objects each around an hour change, 8 MiB parts: 6 × 8 MiB = 48 MiB, plus the record buffer (paused above about 8 MiB by estimate) and one transient part copy. With the 60 MiB default it would be 360 MiB.

### 4. Aiven: Parquet from Avro records

> [!info] Illustrative. Built from the Aiven README (Parquet format, compression) and `ParquetConfig.java`, `SchemaBasedTopicPartitionRecordGrouper.java` at v3.4.5.

```properties
name=payments-to-s3
connector.class=io.aiven.kafka.connect.s3.AivenKafkaConnectS3SinkConnector
tasks.max=3
topics=payments
aws.s3.bucket.name=example-com-kafka-archive
aws.s3.region=us-east-1
key.converter=org.apache.kafka.connect.storage.StringConverter
value.converter=io.confluent.connect.avro.AvroConverter
value.converter.schema.registry.url=https://schema-registry.example.com:8081
format.output.type=parquet
format.output.fields=key,value,offset,timestamp
file.compression.type=zstd
file.name.template=raw/payments/{{topic}}-{{partition:padding=true}}-{{start_offset:padding=true}}.parquet
aws.s3.part.size.bytes=16777216
```

- Both key and value have schemas (`StringConverter` gives a string schema, the Avro converter a record schema), which Parquet output requires.
- `file.compression.type=zstd` becomes the Parquet column codec, so the object is a normal Parquet file; the extension is chosen in the template.
- Every schema change in a partition starts a new object, so a schema rollout produces one short object per partition.
- Memory per object: the 16 MiB part buffer plus the Parquet writer's in-memory row group, which for objects below the 128 MB default holds the whole object until the commit closes it.

### 5. Memory arithmetic, three cases

> [!info] Illustrative. Built from the buffer allocation in `S3OutputStream.java` (both connectors), `ElasticByteBuffer.java` (Confluent) and the defaults above. Upper bounds for planning, not measurements; JVM (Java virtual machine) heap sizing is in [[11 - Running Connect]].

| Case | Open objects per task | Part size | Part buffers per task |
|---|---|---|---|
| A. Confluent, default partitioner, 8 partitions per task | 8 | 25 MiB | 8 × 25 = 200 MiB |
| B. Confluent, `FieldPartitioner` on `country` with 40 values seen per partition, 8 partitions per task | 8 × 40 = 320 | 25 MiB | 320 × 25 = 8,000 MiB: the pod is killed for memory long before |
| B with `s3.elastic.buffer.enable=true` | 320 | 128 KiB at start, doubling to 25 MiB | 40 MiB at start; grows with data per object |
| B with `s3.part.size=5242880` | 320 | 5 MiB | 1,600 MiB |
| C. Aiven defaults, 12 partitions per task, all receiving data | 12 | 60 MiB | 720 MiB, plus up to about 60 MiB of records and a 60 MiB transient copy during an upload |
| C with `aws.s3.part.size.bytes=8388608` | 12 | 8 MiB | 96 MiB |

The lesson of case B: open objects multiply by partitions and by distinct folder values. Partition only by low-cardinality fields, or use the elastic buffer, or both. The lesson of case C: Aiven's 60 MiB default is generous; lower it to what your objects need.

### 6. Objects, requests and cost

> [!info] Illustrative. Built from the AWS "optimizing Amazon S3 performance" page and multipart limits (read 2026-12-10), and the request sequence in both connectors' `S3OutputStream.java`. Prices are placeholders, not AWS prices; latency is an assumption.

Example 1 writes at most 2,016 objects per day. Each object of about 146 MiB raw, say 40 MiB after Parquet and Snappy (an assumption; measure yours), with 25 MiB parts takes `2 + ceil(40 / 25) = 4` write requests. That is about 8,064 write requests per day, 0.09 per second on average: nowhere near 3,500 per second.

The case that can hit the limit: 200 Kafka partitions, a `FieldPartitioner` with 20 values each, and `rotate.schedule.interval.ms=60000`. At every minute boundary up to 200 × 20 = 4,000 small objects are finished, each needing `CreateMultipartUpload`, one `UploadPart` and `CompleteMultipartUpload`: 12,000 requests. A task uploads one request at a time on its own thread, so the burst rate is bounded by `tasks × 1 / request latency`. With 20 tasks and an assumed 50 ms per request, that is at most 400 requests per second, and the burst takes about 30 seconds. **Rule of thumb**: S3's per-prefix limit is reached only with many tasks and tiny objects; tiny objects are the problem to fix first.

Monthly request cost, with placeholder prices:

```text
write requests per month = objects per month × (2 + parts per object)
cost of writes           = write requests per month / 1,000 × P_write    (P_write: your Region's price per 1,000 PUT/POST requests)
cost of incomplete parts = bytes left in incomplete uploads × P_storage  (stopped by the AbortIncompleteMultipartUpload lifecycle rule)
```

### 7. IAM and KMS policies for the worker role

> [!info] Illustrative. Built from the Confluent "IAM Policy for S3" example, the Aiven README "Authorization" list, the AWS Service Authorization Reference for S3 and the SSE-KMS permission rule (read 2026-12-10). Account `111122223333`, role and key IDs are placeholders.

Identity policy for the role the Connect workers use, scoped to the `raw/` prefix that both examples write to. It is the union of the two documented lists, minus `s3:ListAllMyBuckets`, which neither sink's code calls, plus KMS:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BucketLevel",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation", "s3:ListBucketMultipartUploads"],
      "Resource": "arn:aws:s3:::example-com-kafka-archive"
    },
    {
      "Sid": "ObjectLevel",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts",
        "s3:PutObjectTagging"
      ],
      "Resource": "arn:aws:s3:::example-com-kafka-archive/raw/*"
    },
    {
      "Sid": "BucketDefaultKmsKey",
      "Effect": "Allow",
      "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
      "Resource": "arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab"
    }
  ]
}
```

Notes:

- Dropping `s3:ListAllMyBuckets` from Confluent's example is a **Rule of thumb** based on the code search above; test the connector with this policy before production.
- Scoping objects to `raw/*` means a connector with a different `topics.dir` (Confluent) or template prefix (Aiven) gets access denied, which is the point.
- If the KMS key is a customer managed key, its key policy must also allow this role (the key policy and the identity policy both apply). The role here is the one from the Pod Identity association or IRSA in [[11 - Running Connect]].
- No `s3:DeleteObject`.

Bucket lifecycle rule for incomplete uploads, from the AWS example (7 days there; choose your own):

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-multipart-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    }
  ]
}
```

## Recommended starting points

| Setting | Connector | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|---|
| Connector class | both | n/a | Whichever the team already runs; record class and version in the runbook | **Documented** classes | Licence review, or need for exactly-once (Confluent) | Switching changes names, formats and guarantees: plan a new prefix |
| `flush.size` | Confluent | none (required) | Records per partition in your target rotation time, for objects of tens to hundreds of MiB | **Documented** meaning; size is **Rule of thumb** (small-files section) | Object size too small or memory too high | Too low: small files. Too high: memory, latency, more re-reading after rebalances |
| `rotate.interval.ms` | Confluent | -1 | About the time `flush.size` takes at normal traffic, with `Record` time | **Documented** deterministic rotation | Quiet topics where objects must close | Idle partitions hold objects open; out-of-order data makes small files |
| `rotate.schedule.interval.ms` | Confluent | -1 | Unset when exactly-once matters; otherwise the latency you need, dividing 24 hours | **Documented**: breaks exactly-once | Latency requirement stricter than exactly-once | Duplicates after failures; synchronized bursts |
| `timestamp.extractor` | Confluent | `Wallclock` | `Record` (or `RecordField` for payload event time) | **Documented** deterministic extractors | Only for processing-time layouts | `Wallclock` breaks exactly-once and puts replays in the wrong folder |
| `timezone`, `locale` | Confluent | empty (required for time partitioners) | `UTC`, `en-US` | **Documented** settings; UTC is **Rule of thumb** (daylight-saving hours) | Business folders in local time | Ambiguous or missing hour folders |
| `schema.compatibility` | Confluent | `NONE` | `NONE`; `BACKWARD` only with versioned schemas from a registry and `TopicNameStrategy` | **Documented** | Frequent compatible schema changes creating many objects | Projection errors to the DLQ or task failure |
| `behavior.on.null.values` | Confluent | `fail` | `ignore` unless tombstones must be archived (`write` plus `store.kafka.keys=true`) | **Documented** | Compacted topics whose deletes matter downstream | `fail` stops the task on the first tombstone |
| `s3.part.size` | Confluent | 25 MiB | Default; 5 to 8 MiB with many open objects | **Documented** default and range; memory math **Rule of thumb** | Memory pressure | Smaller parts: more requests per object |
| `s3.elastic.buffer.enable` | Confluent | `false` | `true` when open objects per task are many or small | **Documented** | Field or multi-folder partitioning | More CPU, per docs |
| `offset.flush.interval.ms` (worker) | Aiven mainly | 60000 | 300000 in a Connect cluster dedicated to Aiven S3 sinks | **Documented** README cadence; value is **Rule of thumb** | Objects too small or too large | Affects every connector in the cluster; longer means more memory and more re-reading |
| `aws.s3.part.size.bytes` | Aiven | 60 MiB | 8 to 16 MiB | **Documented** default; memory math **Rule of thumb** | Very large objects | Smaller parts mean more requests |
| `file.compression.type` | Aiven | unclear (README says both `gzip` and `none`) | Always set it explicitly | **Documented** values | Never leave it implicit | Compressed content under a name without `.gz` |
| `file.max.records` | Aiven | 0 | Unset | **Rule of thumb** from the code behaviour in the question box | After testing in a staging bucket | Many small objects and extra open buffers |
| Region | both | Confluent `us-west-2`, Aiven `us-east-1` | Always set `s3.region` or `aws.s3.region` to the bucket's Region | **Documented** defaults | n/a | Wrong-Region errors or redirects |
| Encryption | both | Bucket default | Bucket default SSE-KMS with a customer managed key and S3 Bucket Key; connector setting unset | AWS docs are **Documented**; the choice is **Rule of thumb** | Need to name the key per request (Confluent only) | Aiven's `aws:kms` uses the AWS managed key |
| Lifecycle rule | both | none | `AbortIncompleteMultipartUpload` after a few days | **Documented** by AWS and the Aiven README | n/a | Without it, parts from crashed tasks are billed forever |
| `tasks.max` | both | 1 | No more than the input partitions; enough that each task's open-object memory fits | **Documented** sink task rules ([[08 - Connect Architecture]]) | Lag or memory per task | Idle tasks; per-task memory too high |

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Task fails at the first tombstone: `Null valued records are not writeable with current behavior.on.null.values 'settings.` | Confluent default `behavior.on.null.values=fail` | Set `ignore`, or `write` with `store.kafka.keys=true`. |
| Confluent sink lag stays high and objects appear rarely | `flush.size` too large for the traffic; `rotate.interval.ms` waiting for a next record; no scheduled rotation | Read the `ROTATION TRIGGERED` and `DIAGNOSTIC` log lines; lower `flush.size` or add `rotate.interval.ms`; use scheduled rotation if exactly-once is not needed. |
| Thousands of tiny objects | Short rotation, high-cardinality field partitioning, alternating schemas, out-of-order timestamps, Aiven's 60 s commit interval, frequent rebalances | See the small-files table. |
| Worker pods OOM-killed (killed for exceeding the memory limit) after adding a connector | Open objects × part size, Parquet row groups | Memory arithmetic in worked example 5; smaller parts, elastic buffer (Confluent), fewer tasks per worker, larger limits ([[11 - Running Connect]]). |
| Task fails with `No writer found for topic partition ...` | A transform renamed the topic on the Confluent sink | Remove the topic-changing transform; use `topics.dir` or separate connectors. |
| Task `RUNNING`, lag growing, log shows S3 errors and retries | Confluent: retryable S3 errors (throttling, 5xx, network) loop with `retry.backoff.ms` | Check S3 health and 503 Slow Down rates; reduce burst (fewer, larger objects); check network from the pods. |
| Task `FAILED` with access denied | IAM policy missing an action, KMS key policy missing the role, wrong prefix, or the pod uses other credentials | Compare the action table above with the policy; check CloudTrail for the denied call and the principal; [[11 - Running Connect]] for credentials. |
| Objects encrypted with `aws/s3` instead of your key | Aiven `aws.s3.sse.algorithm=aws:kms` sends no key ID | Unset it and use the bucket default SSE-KMS key. |
| Duplicates in query results | Aiven (at-least-once), or Confluent with scheduled rotation, `Wallclock` time, or settings changed with objects open | Deduplicate on topic, partition and offset; use the exactly-once conditions for Confluent. |
| Storage bill includes data not visible as objects | Incomplete multipart uploads from crashed tasks or failed completes | Add the `AbortIncompleteMultipartUpload` lifecycle rule; list in-progress uploads to measure. |
| Aiven objects are gzip but named without `.gz` | Compression left unset with no template (code behaviour) | Set `file.compression.type` and a template with the extension. |
| Confluent task fails: `Field '<name>' is not present in the schema.` | Field partitioner on a field missing from some records | Partition on a field every schema has, or route those records elsewhere. |
| Assumed role not used by the Confluent sink | Bare `sts.role.*` names from the reference page | Use `s3.credentials.provider.sts.role.*`. |
| Parquet output fails or the task stack-overflows | `JsonConverter` with `ParquetFormat`, or a recursive schema such as `google.protobuf.Struct` (Confluent docs) | Use a registry converter; avoid recursive types. |
| Aiven task fails: `Record must have schemas for key and value` | Parquet or Avro output with a schemaless key or value | Use converters that give both schemas (for example `StringConverter` for keys). |
| Startup error `Non-existent S3 bucket: <name>` | Wrong bucket name or Region | Fix `s3.bucket.name` and `s3.region`. |

## Debugging

### Evidence to collect first

1. The connector configuration (`GET /connectors/<name>/config` or the `KafkaConnector` resource): class, version from `GET /connector-plugins`, every rotation and partitioner setting, and the worker's `offset.flush.interval.ms`.
2. Task status and traces (`GET /connectors/<name>/status`).
3. Sink lag per partition: `kafka-consumer-groups.sh --describe --group connect-<name>`. For the Confluent sink, compare with the records that can sit in open objects.
4. A listing of the newest objects under the prefix with sizes and timestamps, and of in-progress multipart uploads (`ListMultipartUploads`, from an admin account).
5. Worker logs for the lines below, at INFO; for the Aiven sink, DEBUG on `io.aiven.kafka.connect.s3` shows each write and close (`PUT /admin/loggers/io.aiven.kafka.connect.s3`, [[11 - Running Connect]]).
6. CloudTrail events for denied S3 or KMS calls, with the principal.

These commands are examples to read, not to run against a live system from this page.

### Log lines

| Log text | Connector | Meaning |
|---|---|---|
| `ROTATION TRIGGERED: <reason> for topic-partition <tp>, ...` | Confluent | Why an object was finished: flush size, periodic time interval, partition change, scheduled time, schema incompatibility, tombstone change or max open files. |
| `FILES COMMITTED: Topic-partition <tp>, files: <n>, target commit offset: <offset>, records per file: ...` | Confluent | Objects completed and the offset that will be committed. |
| `DIAGNOSTIC: Connector has <n> total buffered records for <tp> (flush size limit: ...)` | Confluent | Every 5 minutes per partition: what is open and which triggers are enabled. |
| `Property 'rotate.interval.ms' is set to '<n>ms' but partitioner is not an instance of '...TimeBasedPartitioner'. This property is ignored.` | Confluent | Setting has no effect. |
| `Errant record written to DLQ due to: ...` | Confluent | A record went to the DLQ from the connector. |
| `Bucket <name> exists, but not in this region or we don't have permissions to it.` | Confluent | `HeadBucket` returned 301 or 403 at start; check Region and IAM. |
| `Multipart upload failed to complete for bucket '<bucket>' upload id '<id>'. Reason: ...` | Confluent | A complete failed; the upload is aborted. |
| `Failed to write records for record key <key>: ...` | Aiven | An S3 write failed in `put()`; the task fails. |
| `Error closing S3 file s3://<bucket>/<key>: ...` | Aiven | A complete failed in `flush()`; offsets not committed. |
| `Offset commit failed, rewinding to last committed offsets` | Kafka | `preCommit()` threw; data will be re-read. |
| `RetriableException from SinkTask:` | Kafka | The batch will be redelivered. |
| `Task threw an uncaught and unrecoverable exception.` | Kafka | The task is now `FAILED`. |

### Metrics

Kafka Connect task metrics (`ConnectMetricsRegistry.java`, Kafka 4.3.2), under `kafka.connect:type=sink-task-metrics` and `type=task-error-metrics`:

| Metric | What it shows for an S3 sink |
|---|---|
| `sink-record-active-count`, `-max`, `-avg` | Records read but not yet committed: for the Confluent sink, roughly what sits in open objects. A steady sawtooth is normal; a rising floor is not. |
| `offset-commit-completion-rate`, `offset-commit-skip-rate` | Whether commits happen. |
| `put-batch-avg-time-ms`, `put-batch-max-time-ms` | Time spent in `put()`, which includes S3 uploads for both connectors. |
| `partition-count` | Partitions per task, for memory arithmetic. |
| `total-record-errors`, `deadletterqueue-produce-requests` | Records sent to error handling and the DLQ. |

The consumer's own `records-lag-max` (consumer fetch metrics) and the group lag from `kafka-consumer-groups.sh` show how far behind the committed offsets are. Alerts and dashboards are in [[15 - Connect Troubleshooting]] and [[19 - Security, Monitoring and the Wider Family]].

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Confluent `flush.size` scope | "the maximum number of records that should be written to a single S3 object" (overview, "S3 Object Uploads") | One counter per Kafka partition across all its open objects; reaching it rotates them all (`TopicPartitionWriter.java` `writeRecord`, `rotateOnSize`, `commitFiles`) | With field or multi-folder partitioning, objects hold fewer records than `flush.size`. Size it per Kafka partition. |
| Confluent retry backoff cap | Backoff "is capped at 24 hours" (overview, "Automatic Retries") | Capped at the larger of `s3.retry.backoff.ms` and 20 seconds (`S3SinkConnectorConfig.S3_RETRY_MAX_BACKOFF_TIME_MS`, `getS3RetryMaxBackoffMs`; `S3Storage.newExponentialBackoffStrategy`) | Retries finish much sooner than the docs' table suggests; the connector then rewinds and retries after `retry.backoff.ms`. |
| Confluent `s3.part.retries` | "Maximum number of retry attempts" (configuration reference) | Used as the AWS SDK's `maxAttempts`, which includes the first attempt; the code logs "retry n of `s3.part.retries - 1`" (`S3Storage.newRetryStrategy`) | Default 3 means 2 retries. |
| Confluent nested `partition.field.name` | Reference: "Nested fields ... are not supported"; overview: nested paths "now" supported | Nested paths resolved with `DataUtils.getNestedField` (`FieldPartitioner.java`, storage-common 12.0.18) | This file follows the reference page; nested fields work in this version but are documented inconsistently. |
| Confluent assume-role settings | Reference lists bare `sts.role.arn`, `sts.role.external.id`, `sts.role.session.name`; overview example uses `s3.credentials.provider.sts.role.*` | Only settings with the `s3.credentials.provider.` prefix reach the provider (`S3SinkConnectorConfig.getCredentialsProvider`, `CREDENTIALS_PROVIDER_CONFIG_PREFIX`) | Use the prefixed names; bare names are ignored and the role is not assumed. |
| Confluent default credentials provider | "By default the connector uses DefaultAWSCredentialsProviderChain ... limitation of the underlying AWS SDK v1 client" (reference) | Default `software.amazon.awssdk.auth.credentials.DefaultCredentialsProvider`, SDK v2 (`S3SinkConnectorConfig.java` lines 119-121) | The reference's type line is right; ignore the SDK v1 wording. |
| Confluent `aws:kms` without key ID | "No encryption is used when no key is provided" (reference, `s3.sse.kms.key.id`) | No SSE header is sent (`S3OutputStream.newMultipartUpload`); S3 then applies the bucket default, at least SSE-S3 (AWS "Configuring default encryption") | Objects are still encrypted, with the bucket default, not unencrypted. |
| Confluent IAM | Example policy includes `s3:ListAllMyBuckets` and `s3:GetBucketLocation` ("IAM Policy for S3") | No `ListBuckets` or `GetBucketLocation` calls in the sink code at v12.1.16 | Those two can likely be dropped after testing. |
| Confluent hidden settings | Not on the overview or reference page | `enable.conditional.writes` (default `true`), `rotate.file.on.partition.change`, `max.write.duration.ms` and others (`S3SinkConnectorConfig.java`) | With scheduled rotation, the sink silently refuses to overwrite existing objects and skips forward. |
| Aiven default compression | Property list: `file.compression.type` "Defaults to `gzip`"; example: "the default is `none`" (README) | Content is gzip when neither the new nor the old setting is set (`S3SinkConfig.getCompressionType`), but the default file name gets its extension from `FileNameFragment.getCompressionType`, which treats unset as `none` | Objects can be gzip without `.gz`. Always set the property. |
| Aiven timestamp source | `timestamp.source` "Supports only `wallclock`" (README) | `file.name.timestamp.source` drives the template, and accepts `wallclock` or `event` (record timestamp) (`FileNameFragment.java`, `TimestampSource.java`); `timestamp.source` only affects the deprecated prefix path | Event-time folders exist in the code but are undocumented; this file uses the documented processing time. |
| Aiven `file.max.records` | "The maximum number of records to put in a single file" (README) | Appears to start a new object after each write cycle as well (`TopicPartitionRecordGrouper`, `S3SinkTask.writeBufferedRecordsToS3`) | Smaller objects and more open buffers than expected; test before use. |
| Aiven part size description | README: default 60 MiB | Configuration description says "default is 5242880 (5MB)" while the default value is 60 MiB (`S3SinkConfig.addS3partSizeConfig`) | The default is 60 MiB. |
| Aiven prefix setting | "Use `file.name.prefix` and `file.name.template` instead" (README, `aws.s3.prefix`) | No `file.name.prefix` setting exists; a prefix goes in the template | Put folders in `file.name.template`. |
| Aiven STS settings | `aws.sts.role.session.name` required, `aws.sts.role.session.duration`, `aws.sts.config.endpoint` (README) | The provider uses a fixed session name `AwsV2SDKConnectorSession`, the S3 Region for STS, and no duration (`AwsCredentialProviderFactory.getV2StsProvider`) | Session name and duration settings have no effect beyond validation. |
| Aiven IAM | Needs `s3:ListMultipartUploadParts`, `s3:ListBucketMultipartUploads`, `s3:GetObject` (README) | Calls only the multipart create, part, complete and abort APIs | Extra permissions are harmless; keep them unless your policy review requires trimming, then test. |
| Aiven Avro output | README lists csv, json, jsonl, parquet | `format.output.type=avro` exists (`FormatType.AVRO`) | Undocumented; prefer the documented formats. |

## Checklist

- [ ] The connector class and plugin version of every S3 sink are recorded, with its licence.
- [ ] Every Aiven sink sets `file.compression.type` and `file.name.template` with the extension; no `aws.s3.prefix`.
- [ ] Every Confluent sink sets `flush.size` from measured record rates, `timezone`, `locale`, `timestamp.extractor=Record` (or `RecordField`) for time folders, and `behavior.on.null.values`.
- [ ] Where exactly-once matters: deterministic partitioner, no `rotate.schedule.interval.ms`, no `Wallclock`, and rotation settings are changed only after the connector has finished its open objects.
- [ ] Readers of Aiven output (or Confluent with scheduled rotation) deduplicate on topic, partition and offset.
- [ ] Memory per task has been computed (open objects × part size, plus Parquet) and checked against the worker limit.
- [ ] `s3.region` or `aws.s3.region` matches the bucket's Region.
- [ ] The worker role's policy covers the documented actions on the right prefix, and the KMS key policy allows the role; no `s3:DeleteObject`.
- [ ] Bucket default encryption is SSE-KMS (or SSE-S3) as required, with Bucket Key, and the connector encryption setting is unset unless deliberately used.
- [ ] The bucket has an `AbortIncompleteMultipartUpload` lifecycle rule.
- [ ] Object size and count per day are within targets; small-file causes are checked after each configuration change.
- [ ] Output layout is Hive-style, UTC, one table per folder hierarchy, with partitions registered by projection or a scheduled job.
- [ ] Alerts exist for failed tasks, sink lag beyond the expected open-object backlog, and DLQ growth.

## Sources

Confluent S3 sink (all read 2026-12-10):

- Clone of `confluentinc/kafka-connect-storage-cloud` at tag `v12.1.16`: `LICENSE`, `pom.xml` (licence, storage-common 12.0.18 parent); under `kafka-connect-s3/src/main/java/io/confluent/connect/s3/`: `S3SinkConnector.java`, `S3SinkConnectorConfig.java`, `S3SinkConnectorValidator.java`, `S3SinkTask.java`, `TopicPartitionWriter.java`, `storage/S3OutputStream.java`, `storage/S3Storage.java`, `storage/SimpleByteBuffer.java`, `storage/ElasticByteBuffer.java`, `storage/CompressionType.java`, `format/*/…RecordWriterProvider.java`, `format/S3RetriableRecordWriter.java`, `util/S3ErrorUtils.java`, `util/S3FileUtils.java`, `auth/AwsAssumeRoleCredentialsProvider.java`, `errors/FileExistsException.java`; tests `TopicPartitionWriterTest.java`, `integration/S3SinkConnectorIT.java`.
- Clones of `confluentinc/kafka-connect-storage-common` at `v12.0.18` (used by the sink) and `v13.1.6` (latest tag): `partitioner/.../DefaultPartitioner.java`, `FieldPartitioner.java`, `TimeBasedPartitioner.java`, `PartitionerConfig.java`; `core/.../StorageSinkConnectorConfig.java`, `schema/StorageSchemaCompatibility.java`; `common/.../util/DateTimeUtils.java`.
- docs.confluent.io: "Amazon S3 Sink Connector for Confluent Platform" (`/kafka-connectors/s3-sink/current/overview.html`) and "Configuration Reference for Amazon S3 Sink Connector for Confluent Platform" (`/configuration_options.html`), served as version 12.2.
- Confluent Hub API, `api.hub.confluent.io/api/plugins/confluentinc/kafka-connect-s3`: latest version 12.1.16, archive URL, licence.

Aiven S3 sink (read 2026-12-10):

- Clone of `Aiven-Open/cloud-storage-connectors-for-apache-kafka` at tag `v3.4.5` (GitHub release of 2026-12-03, Apache-2.0): `README.md`, `LICENSE`, `s3-sink-connector/README.md`; `s3-sink-connector/src/main/java/io/aiven/kafka/connect/s3/`: `AivenKafkaConnectS3SinkConnector.java`, `S3SinkTask.java`, `S3ObjectWriter.java`, `S3OutputStream.java`, `config/S3SinkConfig.java`; `s3-commons/.../config/s3/S3ConfigFragment.java`, `S3SinkBaseConfig.java`, `iam/AwsCredentialProviderFactory.java`; `commons/.../config/FileNameFragment.java`, `SinkConfigFragment.java`, `SinkCommonConfig.java`, `OutputFormatFragment.java`, `TimestampSource.java`, `FormatType.java`, `grouper/RecordGrouperFactory.java`, `TopicPartitionRecordGrouper.java`, `SchemaBasedTopicPartitionRecordGrouper.java`, `output/OutputWriter.java`, `output/parquet/ParquetConfig.java`, `output/parquet/ParquetOutputWriter.java`; tests `S3SinkTaskTest.java`, `S3SinkConfigTest.java`.
- GitHub API: release assets of `v3.4.5`; `Aiven-Open/s3-connector-for-apache-kafka` archived (last release `v2.15.0`), its README pointing to the moved repository; the redirect from `commons-for-apache-kafka-connect`.

Kafka 4.3.2 (pinned clone `src/kafka`): `connect/runtime/.../WorkerSinkTask.java`, `WorkerConfig.java`, `SinkConnectorConfig.java`, `errors/WorkerErrantRecordReporter.java`, `ConnectMetricsRegistry.java`, `isolation/PluginScanner.java`, `DelegatingClassLoader.java`; `connect/api/.../sink/SinkTask.java`; `connect/json/.../JsonConverter.java`; `docs/kafka-connect/user-guide.md` (error reporting), `connector-development-guide.md` (errant record reporter). Schema Registry 8.4.1: `avro-converter/.../AvroConverter.java`. Strimzi 1.3.1: `packaging/install/cluster-operator/047-Crd-kafkaconnector.yaml`.

Parquet: parquet-java `apache-parquet-1.15.2`, `parquet-hadoop/README.md` (`parquet.block.size`), `ParquetWriter.java`, `parquet-common/.../CompressionCodecName.java` (fetched 2026-12-10).

AWS documentation (all read 2026-12-10):

- Amazon S3 User Guide: "Best practices design patterns: optimizing Amazon S3 performance"; "Amazon S3 multipart upload limits"; "Uploading and copying objects using multipart upload in Amazon S3"; "Configuring a bucket lifecycle configuration to delete incomplete multipart uploads"; "How to prevent object overwrites with conditional writes"; "Using server-side encryption with AWS KMS keys (SSE-KMS)"; "Configuring default encryption"; "Reducing the cost of SSE-KMS with Amazon S3 Bucket Keys".
- Service Authorization Reference: "Actions, resources, and condition keys for Amazon S3" (API operation to IAM action table).
- Amazon Athena User Guide: "Partition your data"; "Use partition projection with Amazon Athena"; "Optimize data".

Trino: "Hive connector" documentation, Trino 484 (`trino.io/docs/current/connector/hive.html`, read 2026-12-10).

## Self-check questions

1. A connector's configuration shows `connector.class=io.aiven.kafka.connect.s3.AivenKafkaConnectS3SinkConnector`. Which delivery guarantee should readers of its objects assume, and how should they protect themselves?
2. A Confluent sink uses `TimeBasedPartitioner` with `timestamp.extractor=Record`, `flush.size=100000` and `rotate.schedule.interval.ms=600000`. Is it exactly-once? What single change makes it so, and what do you lose?
3. Why can the Confluent sink's consumer group lag stay at tens of thousands of records without anything being wrong?
4. A Confluent task has 8 partitions and a `FieldPartitioner` that sees 30 values per partition. Estimate the part-buffer memory with defaults, and name two settings that reduce it.
5. Which S3 sink failures reach the dead letter queue, and which do not?
6. Your bucket's default encryption is SSE-KMS with a customer managed key. An Aiven sink sets `aws.s3.sse.algorithm=aws:kms`. Which key encrypts its objects, and what should you change?
7. Name the IAM actions both connectors need for every object, and the KMS actions needed with SSE-KMS.
8. Why do frequent rebalances create small objects with the Aiven sink but not with the Confluent sink?

> [!success]- Answers
> 1. At-least-once. Its objects are finished at each offset commit, so a crash between an upload and the commit makes records reappear in objects with other names. Keep `offset` (with topic and partition) in the output and deduplicate on them (pattern D in [[10 - Connect Delivery Guarantees]]).
> 2. No: the docs say `rotate.schedule.interval.ms` "is nondeterministic and will invalidate exactly-once guarantees". Remove it (and use `rotate.interval.ms` if you need a time bound). You lose the guarantee that quiet partitions close their objects on time: an object can stay open until the next record arrives.
> 3. Its `preCommit()` commits offsets only up to the last completed object, so every record in an open object counts as lag until the object rotates. Up to about `flush.size` records per partition can be "lagging" by design.
> 4. 8 × 30 = 240 open objects × 25 MiB = 6,000 MiB. Reduce with `s3.elastic.buffer.enable=true` (buffers start at 128 KiB and grow) and a smaller `s3.part.size` (minimum 5 MiB), or partition on a field with fewer values.
> 5. For the Confluent sink: records the partitioner cannot place, records that cannot be projected or written in the format, and skipped null values when reporting is on, provided a DLQ or error log is configured. Converter and transform errors reach it for both connectors through Connect. S3 write failures never do: Confluent retries retryable ones and fails on others, Aiven fails or rewinds.
> 6. The AWS managed key `aws/s3`: AWS documents that `aws:kms` without a key ID header means the AWS managed key, and the Aiven sink has no key ID setting. Leave `aws.s3.sse.algorithm` unset so the bucket default (your customer managed key) applies.
> 7. `s3:PutObject` (for `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`) and `s3:AbortMultipartUpload`; with SSE-KMS, `kms:GenerateDataKey` and `kms:Decrypt` on the key, because a multipart upload needs both.
> 8. Aiven's `flush()` runs during revocation and completes every open object of the task. Confluent's `close()` aborts the open uploads of revoked partitions, and the new owner rebuilds the same objects from the committed offset: data is re-read, but no extra objects appear.

**Next:** [[14 - Other Common Connectors]]
