#kafka #connect #architecture

# Connect Architecture

> [!abstract] What you will learn
> - The Connect vocabulary used by every Connect file in this series: worker, connector, task, plugin, converter, transform, offset, internal topics, herder and leader, each defined once.
> - How a connector splits a job into tasks, which thread and which Kafka clients each task uses, and how source and sink tasks move data.
> - How plugins are found on `plugin.path`, how class loading isolation keeps their libraries apart, and what `plugin.discovery` changes.
> - Standalone versus distributed mode, and why production on Strimzi is always distributed.
> - The three internal topics (config, offset, status): what they hold, the settings they must have, and what breaks when they are wrong.
> - How workers form a group, how the leader assigns connectors and tasks with incremental cooperative rebalancing, and what happens when a worker joins, leaves or crashes, including the 5-minute `scheduled.rebalance.max.delay.ms`.
> - Connector and task states, target states, and what pause, stop, restart, reconfigure and delete do.
> - Where the 4.3 documentation and the 4.3.2 code disagree, and what that means on EKS (Amazon Elastic Kubernetes Service, the managed Kubernetes of AWS, Amazon Web Services).

## Summary

Kafka Connect is a framework, shipped with Apache Kafka, that copies data between Kafka and other systems without you writing producer or consumer code. You give it a configuration, for example "read topics `orders` and `payments` and write them to an S3 bucket", and Connect runs the code that does it, tracks progress, and restarts the work elsewhere when a machine fails.

A Connect cluster is a set of JVM (Java virtual machine) processes called workers. Each worker has a REST API (an interface of plain HTTP requests, the protocol web browsers use) that you use to create and manage connectors. A connector is one configured job. A connector does not move data itself: it splits its job into tasks, and the tasks do the copying. Source tasks read from an outside system and produce to Kafka. Sink tasks consume from Kafka and write to an outside system. The connector, transform and converter code comes from plugins, which are JAR (Java archive) files that the worker loads from `plugin.path`, each in its own isolated class loader.

In distributed mode, which is what Strimzi runs, the workers join a group through a Kafka broker, exactly like consumers join a consumer group. One worker becomes the leader. The leader decides which worker runs which connector and which task, and it is the only worker that writes connector configurations. All shared state lives in three compacted Kafka topics: the config topic (connector and task configurations), the offset topic (how far each source connector has read) and the status topic (what is running where). Workers themselves are stateless, so any worker can take over any task.

When workers join or leave, the group rebalances. Since Kafka 2.3 Connect uses incremental cooperative rebalancing: only the connectors and tasks that must move are stopped. When a worker disappears, its tasks are not reassigned at once. The leader waits up to `scheduled.rebalance.max.delay.ms` (default 300000 ms, five minutes) for it to come back. On Kubernetes, where a pod restart takes tens of seconds, this default decides how long a restarted pod's tasks stand still. It is the single most important rebalancing setting for this reader.

This file covers the architecture. Data formats, transforms and error handling are in [[09 - Connect Data Handling]]. Offsets and delivery guarantees are in [[10 - Connect Delivery Guarantees]]. Worker configuration, Strimzi resources, the REST API and security are in [[11 - Running Connect]]. Incident playbooks are in [[15 - Connect Troubleshooting]]. MirrorMaker 2, which runs on Connect, is in [[17 - Replication Between Clusters]].

## The Connect vocabulary

This table is the shared Connect glossary for files 08 to 15 and 17. It builds on the Kafka glossary in [[01 - How Kafka Works]], whose terms (broker, topic, partition, offset, record, consumer group, group coordinator, leader) keep their meaning. Two words are overloaded, so this series always qualifies them: "Connect leader" (a worker) versus "partition leader" (a replica), and "source offset" or "sink offset" versus a plain Kafka offset.

| Term | Meaning in this series | Deeper in |
|---|---|---|
| Kafka Connect (Connect) | The framework in Apache Kafka that runs connectors. Runs as its own processes, separate from brokers. | this file |
| Connect cluster | All workers that share one `group.id` and one set of internal topics. One Kafka cluster can host many Connect clusters. | this file |
| Worker | One Connect JVM process. On Strimzi, one pod. Runs connectors and tasks, serves the REST API. | this file, [[11 - Running Connect]] |
| Worker ID | The worker's advertised REST `host:port`. Shown as `worker_id` in status output. | this file |
| Standalone mode | One worker on its own, with source offsets in a local file and connector configurations in memory. For development and single-machine jobs. | this file |
| Distributed mode | Workers that form a group through Kafka and keep all state in internal topics. The only mode for production and the mode Strimzi runs. | this file |
| Connector (plugin class) | The Java class that implements a job type, for example `io.confluent.connect.s3.S3SinkConnector`. Named in `connector.class`. | this file |
| Connector (instance) | One named, configured job, for example `orders-to-s3`, created through the REST API or a Strimzi `KafkaConnector`. It runs on one worker, watches the outside system and produces task configurations. | this file |
| Source connector | A connector that reads from an outside system and writes to Kafka. | this file, [[12 - Change Data Capture with Debezium]] |
| Sink connector | A connector that reads from Kafka and writes to an outside system. | this file, [[13 - The S3 Sink in Depth]] |
| Task | The unit of work that copies data. Each task has its own configuration, its own thread and its own Kafka clients. Identified as `<connector>-<n>` with n from 0. | this file |
| `tasks.max` | The connector setting that caps how many tasks it may create. Default 1. The connector may create fewer. | this file, [[11 - Running Connect]] |
| Plugin | Any class Connect loads by name: connectors, converters, header converters, transforms, predicates, config providers, REST extensions and client override policies. Packaged as JAR files. | this file |
| Plugin path (`plugin.path`) | The worker setting that lists directories holding plugins. Each entry directly under a listed directory is loaded in its own class loader. | this file |
| Class loading isolation | Each plugin gets its own class loader that loads the plugin's own libraries first, so two plugins can carry different versions of the same library. Kafka and Connect API classes always come from the worker. | this file |
| Plugin discovery (`plugin.discovery`) | How the worker finds plugin classes at startup: by scanning every class, by Java `ServiceLoader` manifests, or both. | this file |
| Converter | A plugin that turns Connect's internal data into the bytes stored in Kafka and back, for keys and values. Examples: JSON (a plain-text data format), Avro, String, ByteArray. | [[09 - Connect Data Handling]] |
| Header converter | The same, for record headers. | [[09 - Connect Data Handling]] |
| Transform (SMT) | A single message transform: a plugin that changes one record at a time inside the connector's pipeline, for example to rename a field or route to another topic. | [[09 - Connect Data Handling]] |
| Predicate | A condition that decides whether a transform applies to a record. | [[09 - Connect Data Handling]] |
| Config provider | A plugin that resolves `${provider:path:key}` placeholders at runtime, so secrets need not be stored in connector configurations. | [[09 - Connect Data Handling]], [[11 - Running Connect]] |
| Source partition and source offset | For source connectors: a source partition names one input stream (a file, a table, a database log) and the source offset is the position in it, both as small key-value maps chosen by the connector. Stored in the offset topic. | this file, [[10 - Connect Delivery Guarantees]] |
| Sink offset | For sink connectors: the ordinary Kafka consumer offset of the sink task's consumer group, stored in `__consumer_offsets`, not in the offset topic. | this file, [[10 - Connect Delivery Guarantees]] |
| Internal topics | The three compacted topics a distributed Connect cluster keeps its state in: config, offset and status. | this file |
| Config topic | Internal topic (`config.storage.topic`) holding connector configurations, task configurations, target states, restart requests and session keys. Exactly one partition. | this file |
| Offset topic | Internal topic (`offset.storage.topic`) holding source offsets. Default 25 partitions. | this file, [[10 - Connect Delivery Guarantees]] |
| Status topic | Internal topic (`status.storage.topic`) holding the current state of every connector and task, and which topics each connector uses. Default 5 partitions. | this file |
| Herder | The component inside each worker that manages the cluster's connectors: it takes REST requests, reads the config topic, takes part in the group, and tells the local worker what to start and stop. A code-level term that appears in logs and class names (`DistributedHerder`). | this file |
| Connect leader | The one worker that, for the current group generation, computes assignments and is the only writer of connector and task configurations to the config topic. Other workers forward such requests to it. | this file |
| Rebalance | The group protocol round in which workers rejoin and receive a new assignment of connectors and tasks. | this file |
| Generation | The number of a completed rebalance. It rises by one with each rebalance. Shown in logs and status records. | this file |
| Assignment and revocation | The connectors and tasks a worker is told to start, and the ones it is told to stop, in one rebalance. | this file |
| Scheduled rebalance delay | The wait, up to `scheduled.rebalance.max.delay.ms`, before the leader reassigns work from a worker that left. | this file |
| Target state | The state a user asked for: `STARTED`, `PAUSED` or `STOPPED`. Stored in the config topic. | this file |
| Runtime state | What is actually happening: `UNASSIGNED`, `RUNNING`, `PAUSED`, `STOPPED`, `FAILED` or `RESTARTING`. Stored in the status topic and shown by the status API. | this file, [[15 - Connect Troubleshooting]] |
| Sink consumer group | The consumer group a sink connector's tasks share, named `connect-<connector name>` by default. | this file, [[03 - Consumers and Groups]] |

## Connect in one picture

```mermaid
flowchart LR
  subgraph ext["Outside systems"]
    DB["PostgreSQL"]
    S3["Amazon S3 bucket"]
  end
  subgraph cc["Connect cluster: group.id connect-data"]
    W1["Worker 1 (Connect leader): connector pg-source, task pg-source-0"]
    W2["Worker 2: connector orders-to-s3, task orders-to-s3-0"]
    W3["Worker 3: tasks orders-to-s3-1, orders-to-s3-2"]
  end
  subgraph kc["Kafka cluster"]
    T["Data topics: orders"]
    CFG["config topic (1 partition)"]
    OFF["offset topic (25 partitions)"]
    ST["status topic (5 partitions)"]
    GC["Group coordinator for connect-data"]
  end
  U["Operator: REST API or Strimzi KafkaConnector"] -- "create, pause, restart" --> W2
  W2 -. "forward config write" .-> W1
  W1 -- "writes configs" --> CFG
  DB -- "pg-source-0 reads" --> W1
  W1 -- "produce" --> T
  T -- "consume (group connect-orders-to-s3)" --> W2
  T -- "consume" --> W3
  W2 -- "put" --> S3
  W3 -- "put" --> S3
  W1 -- "source offsets" --> OFF
  W1 & W2 & W3 -- "states" --> ST
  W1 & W2 & W3 -. "JoinGroup, SyncGroup, heartbeats" .-> GC
```

Three things to take from the picture. First, data never passes between workers: each task talks directly to Kafka and to its outside system. Second, workers coordinate only through Kafka (the group coordinator and the internal topics) plus a few REST calls to the Connect leader. Third, a worker holds nothing that cannot be rebuilt from Kafka, which is why a Connect pod can be replaced freely, while the internal topics must be protected like a database.

## Workers, connectors and tasks

### What a connector does and what a task does

The developer guide gives the split of responsibilities (`docs/kafka-connect/connector-development-guide.md`, "Connectors and Tasks"):

- The connector instance "does not perform any data copying". Its configuration "describes the data to be copied, and the `Connector` is responsible for breaking that job into a set of `Tasks` that can be distributed to workers". It does this in its `taskConfigs(maxTasks)` method, which returns one configuration map per task.
- The connector also watches the outside system for changes that need a different split, for example a new table, and then asks the framework to reconfigure: "it notifies the framework and the framework updates any corresponding `Tasks`" ("Dynamic Input/Output Streams").
- Each task "must copy its subset of the data to or from Kafka". Source tasks implement `poll()`, which returns records. Sink tasks implement `put()`, which receives records, and `flush()`, which must make written data durable before Connect commits the matching offsets.

The connector instance is lightweight. A connector can be `FAILED` while its tasks keep running, and the other way round, because they are separate objects that may sit on different workers.

### `tasks.max` and how many tasks you actually get

`tasks.max` (default 1) is an upper bound. The connector decides the real number in `taskConfigs()`. The docs: "The connector may create fewer tasks if it cannot achieve this level of parallelism" (`user-guide.md`, "Configuring Connectors"). Typical patterns:

| Connector type | What limits the task count |
|---|---|
| Sink connectors (S3, JDBC sink, OpenSearch) | Usually create exactly `tasks.max` tasks. Parallelism is then limited by the partitions of the input topics, because the tasks share one consumer group: a task with no partition assigned sits idle. |
| Database CDC (change data capture: reading a database's change log) sources such as Debezium PostgreSQL or MySQL | One task, because one replication stream or binlog reader feeds everything ([[12 - Change Data Capture with Debezium]]). |
| Table-based sources such as JDBC source | Up to one task per table, grouped into at most `tasks.max` tasks ([[14 - Other Common Connectors]]). |

If a connector returns more task configurations than `tasks.max`, Kafka 4.3 fails it with `TooManyTasksException`, unless the deprecated connector setting `tasks.max.enforce` is false (`ConnectorConfig.java`, `TooManyTasksException.java`).

### Where each piece runs: threads and clients

A worker is a JVM process; since Kafka 4.0, Connect requires Java 17 or newer (`upgrade.md`, "Notable changes in 4.0.0"). A worker runs connectors and tasks on a cached thread pool, so every running task occupies one thread for its whole life (`Worker.java`, `Executors.newCachedThreadPool()`). The developer guide relies on this: "Kafka Connect provides each task with a dedicated thread" ("Task Example - Source Task"). A slow or blocked task therefore does not block other tasks on the same worker, but it does hold its thread and its memory.

Each task gets its own Kafka clients, built from the worker configuration (`Worker.java`, `baseProducerConfigs` and `baseConsumerConfigs`):

| Task type | Kafka clients | Client ID | Notes |
|---|---|---|---|
| Source task | One producer | `connector-producer-<connector>-<task>` | Plus an admin client (`connector-adminclient-<connector>-<task>`) when the connector creates topics or has its own offset topic. Exactly-once source support adds more ([[10 - Connect Delivery Guarantees]]). |
| Sink task | One consumer in group `connect-<connector>` | `connector-consumer-<connector>-<task>` | Plus a producer and admin client for the dead letter queue (DLQ, a topic that receives records that failed) if one is configured. |

The worker itself also has clients: a group member for the Connect group, and producers and consumers for the three internal topics. Client settings for tasks come from worker settings prefixed `producer.` and `consumer.`, and per connector from `producer.override.` and `consumer.override.` when the override policy allows them (`user-guide.md`, "Running Kafka Connect"). [[11 - Running Connect]] covers these.

> [!tip] Count clients, not just pods
> A worker running 40 sink tasks holds 40 consumers, each with its own fetch buffers and broker connections. Worker memory and broker connection counts grow with the number of tasks, not with the number of workers. Sizing is in [[11 - Running Connect]].

## Plugins and class loading isolation

### What counts as a plugin

Connect loads these kinds of class by name, and each must be found as a plugin (the list of `ServiceLoader` manifest types in `user-guide.md`, "Developers: Source Migration"): sink connectors, source connectors, converters, header converters, transforms, predicates, config providers, REST extensions and connector client config override policies.

Kafka ships some plugins with the worker: the JSON, String and ByteArray converters, the built-in transforms and predicates, the file and environment config providers, and the MirrorMaker 2 connectors. Almost everything else, including the S3 sink, Debezium and Avro converters, is installed by you.

### The plugin path

`plugin.path` is a comma-separated list of top-level directories. The worker configuration doc (`WorkerConfig.java`, `PLUGIN_PATH_DOC`, which generates the reference page) says each top-level directory may contain any combination of:

1. directories immediately containing JARs with plugins and their dependencies,
2. uber-JARs (one JAR that bundles a plugin with all its dependencies),
3. directories immediately containing the package directory structure of plugin classes.

Symbolic links are followed. Config provider placeholders must not be used in `plugin.path`, because the worker scans plugins before config providers exist. The default is empty (`null`).

The rule that matters for isolation: every entry directly inside a listed directory is one plugin location, and each plugin location gets its own class loader (`PluginUtils.pluginLocations`, `PluginUtils.pluginSources`). A layout like this gives three isolated plugins:

```text
/opt/kafka/plugins/                       <- plugin.path
├── s3-sink/                              <- plugin location 1, own class loader
│   ├── kafka-connect-s3-<version>.jar
│   └── ...its dependency JARs
├── debezium-postgres/                    <- plugin location 2
│   └── ...JARs
└── avro-converter/                       <- plugin location 3
    └── ...JARs
```

Strimzi sets `plugin.path=/opt/kafka/plugins` for you and does not allow you to change it (`KafkaConnectConfigurationBuilder.java`; `plugin.path` is in the forbidden prefixes of `KafkaConnectSpec.java`). When Strimzi builds an image from `spec.build.plugins`, each named plugin lands in its own directory under `/opt/kafka/plugins/<plugin name>/` (`KafkaConnectDockerfile.java`), so each `spec.build.plugins` entry is one isolated plugin. Building images is covered in [[11 - Running Connect]].

> [!warning] Do not put connector JARs on the classpath
> JARs on the worker's classpath (for example in `/opt/kafka/libs`) are not isolated: they share one class loader with Kafka itself. A connector placed there can break the worker or other plugins with a conflicting library version. Put every third-party plugin under `plugin.path`.

### How isolation works

The plugin class loader is child-first: for a class name it first looks in the plugin's own JARs, and only if the class is not there, or must not be isolated, asks the worker's class loader (`PluginClassLoader.java`, class comment and `loadClass`). This lets the S3 sink carry one version of a library and Debezium another, inside the same worker.

Some classes must be shared, otherwise the worker could not call the plugin. The rule in the code (`PluginUtils.shouldLoadInIsolation`, the `EXCLUDE` and `INCLUDE` patterns):

| Always loaded from the worker (never isolated) | Loaded in isolation even though they are in `org.apache.kafka` |
|---|---|
| `java.*` and the Java platform packages (`javax.*` and others in the list) | The built-in transforms and predicates, but not the `Transformation` and `Predicate` interfaces |
| `org.apache.kafka.*`: Kafka clients, the Connect API, the runtime | The JSON converter, the file connectors, the MirrorMaker 2 connectors |
| `org.slf4j.*`: the logging API | `StringConverter`, `SimpleHeaderConverter`, the `converters` package, the basic-auth REST extension, the built-in override policies and config providers |

Two practical consequences:

- **A plugin cannot bring its own Kafka client version.** If a plugin bundles `kafka-clients`, those classes are ignored in favour of the worker's. A plugin built against a much older or newer Connect API can fail at runtime with `NoSuchMethodError` or `ClassNotFoundException`. Check each plugin's supported Connect versions before a Kafka upgrade.
- **Logging is shared.** All plugins log through the worker's SLF4J (Simple Logging Facade for Java, the logging API Kafka uses) and logging configuration, so plugin log levels are set in the worker's logging configuration, not inside the plugin.

> [!question] Verify against current documentation
> The 4.3 user guide does not describe the isolation rules; this section is taken from the 4.3.2 code (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/isolation/`). The exact package list can change between releases.

### Plugin discovery

At startup the worker must find every plugin class. `plugin.discovery` chooses how (`user-guide.md`, "Plugin Discovery"; `WorkerConfig.java`):

| Value | How plugins are found | Startup | Risk |
|---|---|---|---|
| `only_scan` | Reflection: open and inspect every class in every plugin location. The behaviour before 3.6. | Slowest | None for compatibility. |
| `hybrid_warn` (default) | Reflection and `ServiceLoader` manifests. Logs a warning naming plugins that lack manifests. | Slow | None for compatibility. |
| `hybrid_fail` | Same, but the worker refuses to start if any plugin lacks a manifest. | Slow | Startup fails on an incompatible plugin, which is the point: use it to test. |
| `service_load` | Only `ServiceLoader` manifests (`META-INF/services/<plugin type>` files inside the JARs). No scanning. | Fastest | Plugins without manifests "may be unusable". |

The docs' procedure is: verify with `hybrid_warn` logs or a `hybrid_fail` test start, then switch to `service_load`; repeat the check whenever plugins change, ideally in CI (continuous integration) (`user-guide.md`, "Verifying Plugin Compatibility"). The worker helps: with a hybrid mode and all plugins compatible it logs `All plugins have ServiceLoader manifests, consider reconfiguring plugin.discovery=service_load`; otherwise it logs `One or more plugins are missing ServiceLoader manifests may not be usable with plugin.discovery=service_load` followed by the list (`Plugins.java`, `maybeReportHybridDiscoveryIssue`). For incompatible third-party plugins the docs prefer, in order: upgrade the plugin, ask the vendor, or run `bin/connect-plugin-path.sh` to add manifests yourself, which changes the JARs and breaks code signing.

Startup time matters on Kubernetes because a worker is not ready, and its tasks are not running, until scanning is done. With several large plugins, reflection scanning can be a noticeable part of a pod restart.

## Standalone versus distributed mode

| | Standalone | Distributed |
|---|---|---|
| Processes | One worker | Any number of workers with the same `group.id` |
| Start command (docs) | `connect-standalone.sh worker.properties [connector files...]` | `connect-distributed.sh worker.properties` |
| Connector configurations | Files on the command line, or the REST API; held in memory (`MemoryConfigBackingStore`). Connectors created through REST are gone after a restart unless also in a file. | Config topic, written only by the Connect leader |
| Source offsets | Local file `offset.storage.file.filename` | Offset topic |
| Status | In memory | Status topic |
| Fault tolerance | None: "it does not benefit from some of the features of Kafka Connect such as fault tolerance" | Work moves to other workers; state survives any worker |
| Exactly-once source | Not available ("standalone Connect workers cannot provide exactly-once semantics") | Available ([[10 - Connect Delivery Guarantees]]) |
| Good for | Laptops, tests, a job that must run on one specific machine ("collecting log files") | Everything in production, and everything on Kubernetes |

Sources: `user-guide.md`, "Running Kafka Connect" and "Exactly-once support"; `StandaloneHerder.java`; `ConnectStandalone.java`.

Strimzi's `KafkaConnect` resource always runs distributed mode, even with `replicas: 1`. A single distributed worker still keeps its state in Kafka, so a pod restart loses nothing. That is why a one-replica `KafkaConnect` is still better than standalone mode for a small production job. On a pod's local disk, a standalone offset file would vanish with the pod.

## The three internal topics

In distributed mode "Kafka Connect stores the offsets, configs and task statues in Kafka topics" (`user-guide.md`). These topics are the Connect cluster's database. Losing or corrupting them loses connector definitions, source positions or both.

### What each topic holds

| Topic | Worker setting | What is in it (keys from the code) | Who writes | Who reads |
|---|---|---|---|---|
| Config | `config.storage.topic` | `connector-<name>`: connector configuration. `task-<name>-<n>`: one task's configuration. `commit-<name>`: "apply these N task configurations together". `target-state-<name>`: STARTED, PAUSED or STOPPED. `restart-connector-<name>`: a pending restart request. `tasks-fencing-<name>`: task counts for exactly-once fencing. `session-key`: key for signing internal REST requests. `logger-cluster-<namespace>`: cluster-wide log level changes. | The Connect leader only | Every worker, from the beginning, at startup and continuously |
| Offset | `offset.storage.topic` | Key: the connector name plus the source partition, as JSON (for example `["pg-source",{"server":"orders-db"}]`). Value: the source offset, as JSON. | Each source task's worker, periodically | Source tasks when they start |
| Status | `status.storage.topic` | `status-connector-<name>`, `status-task-<name>-<n>`: state, worker ID, generation, error trace. `status-topic-<topic>:connector-<name>`: topics the connector has used. | The worker that runs each connector or task | Every worker, to answer the status REST API |

Key formats are from `KafkaConfigBackingStore.java`, `KafkaStatusBackingStore.java` and `OffsetStorageWriter.java`. The internal topics always use the JSON converter internally, whatever converters your connectors use (`Worker.java`, internal converters).

Two details explain behaviour you will see:

- **The config topic must be a single partition** because it is used as an ordered log. Task configurations are written one record per task, followed by a `commit-<name>` record, and readers apply them only when the commit record arrives, so a worker never runs half an old and half a new task set (`KafkaConfigBackingStore.java`, class comment). A multi-partition config topic would break that order, so the worker refuses to start: "Topic '...' supplied via the 'config.storage.topic' property is required to have a single partition in order to guarantee consistency of connector configurations".
- **Sink offsets are not in the offset topic.** A sink task's progress is its consumer group's committed offsets in `__consumer_offsets`, under group `connect-<connector name>` (`SinkUtils.consumerGroupId`; ACL (access control list, the broker's permission rules) table in `user-guide.md`, "Security"). Resetting a sink connector's position is a consumer group operation or the offsets REST API, covered in [[10 - Connect Delivery Guarantees]].

> [!warning] The config topic holds connector configurations in plain text
> Anything written in a connector configuration, including a database password, is stored as plain JSON in the config topic and readable by any principal that can read that topic. Use config providers so only placeholders are stored ([[09 - Connect Data Handling]]), and restrict read access to the internal topics ([[11 - Running Connect]]).

### Required settings

| Setting | Config topic | Offset topic | Status topic | Source |
|---|---|---|---|---|
| Name | `config.storage.topic`, no default | `offset.storage.topic`, no default | `status.storage.topic`, no default | `DistributedConfig.java`; required on Strimzi `v1` as `spec.configStorageTopic`, `spec.offsetStorageTopic`, `spec.statusStorageTopic` |
| Partitions | Exactly 1 (`config.storage.partitions` does not exist and is ignored with a warning) | `offset.storage.partitions`, default 25 | `status.storage.partitions`, default 5 | `DistributedConfig.java`, `KafkaConfigBackingStore.java` |
| Replication factor | `config.storage.replication.factor`, default 3 | `offset.storage.replication.factor`, default 3 | `status.storage.replication.factor`, default 3 | `DistributedConfig.java`; `-1` means "use the broker default" |
| Cleanup policy | `compact` only | `compact` only | `compact` only | Docs: all three "configured for compaction"; code refuses to start otherwise |
| Docs advice | "should have a single partition, be replicated" | "should have many partitions, be replicated" | "can have multiple partitions, be replicated" | `user-guide.md`, "Running Kafka Connect" |

The compaction rule is enforced. If an existing internal topic has any cleanup policy other than exactly `compact` (for example `delete`, or `compact,delete`), the worker stops with an error that ends "Continuing would likely result in eventually losing ... and problems restarting this Connect cluster in the future" (`TopicAdmin.verifyTopicCleanupPolicyOnlyCompact`). A `delete` policy would let retention remove old connector configurations or offsets. The check is skipped, with an INFO log, if the worker's principal cannot describe topic configurations, so missing ACLs can hide a wrong policy.

When the worker creates the topics itself, it uses the partition and replication settings above and forces `cleanup.policy=compact`. Other topic-level settings can be passed with the prefix of the topic, for example `offset.storage.` followed by a topic config name (`DistributedConfig.topicSettings`). Changing the replication or partition settings after the topics exist has no effect; Strimzi's docs warn about this for replication factors (`con-config-kafka-connect-worker-settings.adoc`). [[04 - Storage and Retention#Compaction and Kafka Connect's internal topics]] explains what compaction does to these topics.

> [!tip] Create the internal topics yourself
> The docs recommend it: "It is recommended to manually create the topics for offset, configs and statuses in order to achieve the desired the number of partitions and replication factors" (`user-guide.md`). On Strimzi, declare them as `KafkaTopic` resources (worked example 3) so their replication factor, `min.insync.replicas` and compaction are visible and reviewed like any other topic.

### Why the offset topic has many partitions

Every source task writes its offsets to the offset topic, keyed by connector and source partition. More partitions spread that load over more brokers, and the docs ask for "many partitions". The status topic is written on every state change and gets fewer. The config topic is small and rarely written, but every worker reads it from the start at startup; with compaction it stays small.

### Other topics a Connect cluster uses

| Topic or group | Purpose | File |
|---|---|---|
| `__consumer_offsets`, groups `connect-<connector>` | Sink connector offsets | [[10 - Connect Delivery Guarantees]] |
| `__consumer_offsets`, the worker `group.id` | The Connect group's membership. The docs warn the `group.id` "must not conflict with consumer group IDs". | this file |
| Per-connector offset topic (`offsets.storage.topic` in a source connector config) | A source connector's private offset topic, used for exactly-once source | [[10 - Connect Delivery Guarantees]] |
| DLQ topic (`errors.deadletterqueue.topic.name`) | Failed sink records | [[09 - Connect Data Handling]] |
| Connector-owned topics (for example Debezium's schema history) | Created and used by the connector itself, not by Connect | [[12 - Change Data Capture with Debezium]] |

> [!warning] Group ID collisions with sink connectors
> Sink connector consumer groups are named `connect-<connector name>`. Strimzi's API reference lists `connect-cluster` as the `groupId` default (`KafkaConnectSpec.adoc`; in the `v1` CRD, the custom resource definition that defines the resource's schema, the field is required), and the name is common in examples. A sink connector named `cluster` in a Connect cluster with that `groupId` would use the consumer group `connect-cluster`, the same ID as the worker group. **Rule of thumb**: give each Connect cluster a `groupId` that cannot be `connect-` plus a connector name, for example `data-connect-workers`.

## Group membership, the leader and the herder

### Joining the group

Each distributed worker joins a group named by its `group.id`, using the same group coordinator machinery as consumer groups ([[03 - Consumers and Groups]]). The docs: "Kafka Connect builds on the existing group management protocol" (`overview.md`). In the 4.3.2 code the worker group is a classic-protocol group with protocol type `connect`, and it does not support static membership (`WorkerCoordinator.java`: `protocolType()` returns `connect`; `onLeaderElected` throws "Connect does not support static membership"). The newer consumer group protocol from [[03 - Consumers and Groups]] does not apply to the worker group.

A worker sends its current config topic offset and its current assignment when it joins (`WorkerCoordinator.metadata`). The group coordinator picks one member as leader and hands it every member's metadata. The leader computes the assignment and returns it through the coordinator.

| Worker setting | Default | What it does |
|---|---|---|
| `session.timeout.ms` | 10000 | If the coordinator gets no heartbeat for this long, it removes the worker and starts a rebalance. Must be within the broker's `group.min.session.timeout.ms` and `group.max.session.timeout.ms`. |
| `heartbeat.interval.ms` | 3000 | How often the worker heartbeats. Should be no more than a third of the session timeout. |
| `rebalance.timeout.ms` | 60000 | "The maximum allowed time for each worker to join the group once a rebalance has begun. This is basically a limit on the amount of time needed for all tasks to flush any pending data and commit offsets." A worker that exceeds it is removed. |
| `worker.sync.timeout.ms` | 3000 | How long a worker that is behind on the config topic tries to catch up before giving up. |
| `worker.unsync.backoff.ms` | 300000 | If it could not catch up, how long it stays out of the group before rejoining. |

Defaults and descriptions from `DistributedConfig.java` and `CommonClientConfigs.REBALANCE_TIMEOUT_MS_DOC`.

A worker that shuts down cleanly leaves the group at once, so a rebalance starts immediately. A worker that crashes, or whose pod is killed without a graceful shutdown, is noticed only after `session.timeout.ms`.

The code adds a safety rule: if a worker cannot reach the group coordinator for `heartbeat.interval.ms`, it stops all its connectors and tasks so that it does not keep running work the group may already have given to someone else. The log line is `Broker coordinator was unreachable for 3000ms. Revoking previous assignment ... to avoid running tasks while not being a member the group` (`WorkerCoordinator.poll`). A short network problem between Connect pods and brokers therefore stops tasks, not just delays them.

### What the Connect leader does

The leader is chosen per generation; it is not a fixed role and moves when the leader worker leaves. Its jobs, from `DistributedHerder.java` (class comment and the `NotLeaderException` checks):

- Computes the assignment in every rebalance.
- Is the only writer of connector configurations, task configurations, target states (stop), restart requests, task count records and the session key to the config topic. A REST request that changes these, sent to any other worker, is forwarded to the leader. The docs: "Some requests received on the follower nodes REST API will be forwarded to the leader node REST API" (`user-guide.md`, "REST API").
- Receives task configurations from whichever worker runs a connector. The worker that runs connector `orders-to-s3` calls its `taskConfigs()`, and if it is not the leader it sends the result to the leader's internal REST endpoint, which writes them (`DistributedHerder.publishConnectorTaskConfigs`).

Workers therefore need to reach each other over HTTP at their advertised REST address (`rest.advertised.host.name`, `rest.advertised.port`, `rest.advertised.listener`). Strimzi sets these per pod. If a follower cannot reach the leader, creating or reconfiguring connectors fails, even though running tasks keep going.

You can see the current leader in each worker's `leader-name` metric (`kafka.connect:type=connect-worker-rebalance-metrics`).

### Internal request signing (the sessioned protocol)

With the default `connect.protocol=sessioned`, the leader generates a session key, distributes it through the config topic, and workers sign internal REST requests (such as forwarded task configurations) with it, so that an outside client cannot forge them (`KafkaConfigBackingStore.java`, class comment citing KIP-507; `DistributedConfig.java`, `inter.worker.*` settings, key lifetime `inter.worker.key.ttl.ms` default 3600000 ms). A KIP (Kafka Improvement Proposal) is the design document behind a Kafka change. If any worker joins with `compatible` or `eager`, the whole group falls back to that protocol and request validation turns off; the leader logs that "the cluster will be insecure" (`DistributedHerder.java`, `onAssigned`).

### The herder

"Herder" is the name of the component, inside each worker, that manages everything above: the REST layer calls it, it reads the config topic, it runs the group membership, and it tells the local `Worker` object which connectors and tasks to start and stop (`Herder.java`, class comment). The distributed herder does most of its work on a single thread, so "requests can get blocked behind a worker rebalance" (`DistributedHerder.java`, class comment). In logs, `DistributedHerder` lines describe cluster coordination and `Worker`, `WorkerSourceTask` and `WorkerSinkTask` lines describe the actual data work.

## Rebalancing

### The three protocols

| `connect.protocol` | Group protocol name | Behaviour |
|---|---|---|
| `eager` | `default` | Every rebalance stops every connector and task on every worker and reassigns everything ("stop the world"). The only behaviour before 2.3. |
| `compatible` | `compatible` | Incremental cooperative rebalancing (from 2.3): only work that must move is stopped. |
| `sessioned` (default) | `sessioned` | Incremental cooperative rebalancing plus signed internal REST requests. |

The group uses the most advanced protocol that every member supports; a worker set to `sessioned` also offers `compatible` and `eager` (`IncrementalCooperativeConnectProtocol.metadataRequest`). Sources: `administration.md`; `ConnectProtocolCompatibility.java`; default from `DistributedConfig.CONNECT_PROTOCOL_DEFAULT`, which also generates the configuration reference page.

> [!warning] The administration page names the wrong default
> `administration.md` says `compatible` "is also the default value when this property is missing". The configuration reference and the code say `sessioned`. Leave `connect.protocol` unset. Setting it to `compatible` on purpose, following that page, turns off signing of internal requests. See [Where documentation and code differ](#where-documentation-and-code-differ).

### What triggers a rebalance

The docs list: a new connector, a connector that needs a different number of tasks, a changed connector configuration, and a worker added or removed, "intentional[ly] ... or due to a failure" (`administration.md`). In the code (`DistributedHerder.ConfigUpdateListener`):

| Event | What happens |
|---|---|
| Connector created or deleted | Rebalance, to place or remove it and its tasks. |
| Connector configuration changed | The connector instance is restarted on its own worker. It produces new task configurations. If they differ from the stored ones, they are written and a rebalance follows, and every task of that connector is stopped and restarted. If they are identical, no rebalance happens. |
| Connector asks for reconfiguration (for example a new table) | Same as above, starting from new task configurations. |
| Worker joins, leaves, or misses its session timeout | Rebalance. |
| Pause or resume | No rebalance. The target state is written to the config topic and each worker applies it to its own tasks. |
| Scheduled rebalance delay expires | Every worker rejoins at the time the leader announced in the last assignment. |

Changing almost any connector setting restarts all of that connector's tasks, because the task configurations usually include the connector settings. Other connectors are not touched.

### Incremental cooperative rebalancing, step by step

```mermaid
sequenceDiagram
  participant W1 as "Worker 1 (leader)"
  participant W2 as "Worker 2"
  participant W3 as "Worker 3 (new)"
  participant GC as "Group coordinator"
  W3->>GC: "JoinGroup (empty assignment)"
  GC-->>W1: "rebalance needed"
  GC-->>W2: "rebalance needed"
  W1->>GC: "JoinGroup (my config offset, my current work)"
  W2->>GC: "JoinGroup (my config offset, my current work)"
  GC-->>W1: "you are leader, here is everyone's metadata"
  W1->>W1: "compute: what to revoke so nobody holds more than its share"
  W1->>GC: "SyncGroup (assignments)"
  GC-->>W2: "revoke tasks b-1, b-2#59; keep the rest running"
  GC-->>W3: "nothing yet"
  W2->>W2: "stop b-1, b-2, commit their offsets"
  W2->>GC: "JoinGroup again (follow-up rebalance)"
  W1->>GC: "SyncGroup (assign b-1, b-2 to Worker 3)"
  GC-->>W3: "start b-1, b-2"
```

The key properties, from `administration.md` and `IncrementalCooperativeAssignor.java` (which cites KIP-415):

- Tasks that do not move keep running through the whole rebalance: "Other tasks are not stopped and restarted during the rebalance, as they would have been with the old protocol".
- Moving work takes two rebalances. In the first, the leader only revokes. Workers stop the revoked work, then rejoin at once (`DistributedHerder.handleRebalanceCompleted`). In the second, the leader assigns the freed work to the workers with the least load.
- A worker must be caught up on the config topic before it starts assigned work. The assignment carries the config offset it was computed from; a worker behind it reads to that offset first, for at most `worker.sync.timeout.ms`, or leaves the group for `worker.unsync.backoff.ms` (`DistributedHerder.readConfigToEnd`).

### How the leader balances work

The assignment algorithm (`IncrementalCooperativeAssignor.performTaskAssignment`, `loadBalancingRevocations`, `assignConnectors`, `assignTasks`) counts connectors and tasks separately and treats every task as equal:

1. Work that was deleted, or is running on two workers by mistake, is revoked.
2. If no delay is active, the leader works out the fair share: with T tasks and W workers, each worker should hold `floor(T / W)` tasks and `T mod W` workers may hold one more. Workers above their share have the excess revoked. The same is done separately for connector instances.
3. New work, revoked work from the previous round and lost work that is due for reassignment are handed out round-robin, least-loaded worker first.

What the algorithm does not do:

- It does not know that one S3 sink task moves 50 MB/s and another 50 KB/s. Two heavy tasks can land on one worker.
- It does not try to spread one connector's tasks across workers. All tasks of a connector can end up on one worker if the counts work out that way.
- It does not consider zones. Workers in one availability zone (AZ, an isolated data centre within an AWS region) can end up holding all of one connector's tasks.

**Rule of thumb**: when task loads are very uneven, run heavy and light connectors in separate Connect clusters, or size every worker for the heaviest likely mix. Check the actual placement with the status API's `worker_id` per task.

There is one more brake in the code. If revoking rebalances follow each other, for example because workers join one at a time during a scale-out, the leader delays further load-balancing revocations with an exponential backoff that starts at 1 ms, multiplies by 40 and is capped at `scheduled.rebalance.max.delay.ms` (`IncrementalCooperativeAssignor` constructor, `consecutiveRevokingRebalancesBackoff`; test `testAssignmentsWhenWorkersJoinAfterRevocations`). During a scale-out from 3 to 6 workers, the new workers can therefore stay partly idle for a while before the load evens out.

### When a worker joins

A new worker joins with an empty assignment. If no revoking rebalance happened just before, the leader revokes excess work immediately and the follow-up rebalance gives it to the new worker (test `testTaskAssignmentWhenWorkerJoins`). Worked example 1 shows the arithmetic. Scaling out therefore restarts some tasks on existing workers: each moved task stops, commits its offsets, and starts again on the new worker.

### When a worker leaves or fails

The docs describe it in one paragraph (`administration.md`):

> If a Connect worker leaves the group, intentionally or due to a failure, Connect waits for `scheduled.rebalance.max.delay.ms` before triggering a rebalance. This delay defaults to five minutes (`300000ms`) to tolerate failures or upgrades of workers without immediately redistributing the load of a departing worker. If this worker returns within the configured delay, it gets its previously assigned tasks in full. However, this means that the tasks will remain unassigned until the time specified by `scheduled.rebalance.max.delay.ms` elapses. If a worker does not return within that time limit, Connect will reassign those tasks among the remaining workers in the Connect cluster.

What the code adds (`IncrementalCooperativeAssignor.handleLostAssignments` and its tests):

- **The clock starts when the leader first sees the work missing, and does not reset when the worker returns.** A returning worker comes back as a new, empty member (there is no static membership). Its old tasks stay unassigned until the original deadline, then go to it. If the departed worker returns after 40 seconds, its tasks still wait for the rest of the five minutes (test `testTaskAssignmentWhenWorkerBounces`).
- **Lost work goes to the workers that were empty during the delay**, round-robin. If two workers restarted, the lost tasks of both are spread across both, not necessarily back to their old owners. If no worker was empty, the lost work is treated as new work and spread by load.
- **Several departures share one deadline.** In a rolling restart, the second pod's tasks are reassigned at the deadline set when the first pod left, if that deadline is still pending.
- **If the leader is the worker that left, there is no delay.** The new leader has no memory of the previous assignment, so it treats the missing work as new and assigns it immediately (tests `testTaskAssignmentWhenLeaderLeavesPermanently` and `testTaskAssignmentWhenLeaderBounces`).
- **`scheduled.rebalance.max.delay.ms=0` turns the delay off.** Lost work is reassigned in the next rebalance, and revocations are never delayed.

For sink connectors, the delay is softened by the consumer group. Each sink task's consumer is a member of group `connect-<connector>`. When a task stops or its worker dies, that consumer group rebalances on its own, and the connector's remaining tasks on other workers take over its partitions (after the consumer's `session.timeout.ms`, default 45000 ms, if the worker crashed). Data keeps flowing for that connector, on fewer tasks, unless all of its tasks were on the lost worker. Source tasks have no such fallback: a source task's work is fixed in its task configuration, so a lost source task's input is not read by anyone until the task is reassigned. This follows from the consumer group design in [[03 - Consumers and Groups]] and the sink group naming in `SinkUtils.java`; test it in your own cluster by stopping one worker and watching the sink consumer group's members with `kafka-consumer-groups.sh --describe --members`.

```mermaid
flowchart TD
  A["Worker leaves the group (clean exit) or misses session.timeout.ms (crash)"] --> B{"Was it the Connect leader?"}
  B -- "yes" --> C["New leader assigns its work at once"]
  B -- "no" --> D{"scheduled.rebalance.max.delay.ms = 0?"}
  D -- "yes" --> C
  D -- "no" --> E["Work stays unassigned, deadline = now + delay (or the pending deadline)"]
  E --> F["Workers rejoin at the deadline"]
  F --> G{"Any worker that was empty during the delay?"}
  G -- "yes" --> H["Lost work assigned round-robin to those workers"]
  G -- "no" --> I["Lost work spread across all workers by load"]
```

## How source and sink tasks run

This section is the outline. The offset and delivery details are in [[10 - Connect Delivery Guarantees]] and the converter and transform details in [[09 - Connect Data Handling]].

### A source task

```mermaid
flowchart LR
  P["task.poll() reads outside system"] --> T["transforms and predicates"]
  T --> C["key, value and header converters"]
  C --> PR["producer.send()"]
  PR --> K["Kafka topic"]
  PR -. "after the broker acknowledges" .-> O["source offset marked ready"]
  O -. "every offset.flush.interval.ms (60 s)" .-> OT["offset topic"]
```

1. The worker calls the task's `poll()` in a loop on the task's own thread. `poll()` returns a list of source records, each with a source partition, a source offset, a topic and a key and value in Connect's data model.
2. Each record goes through the transform chain, then the converters turn key, value and headers into bytes (`AbstractWorkerSourceTask.java`: `transformationChain.apply`, then `convertTransformedRecord`).
3. The task's producer sends the bytes. The worker's defaults for source task producers are `acks=all`, `max.in.flight.requests.per.connection=1`, effectively unlimited `delivery.timeout.ms` and `max.block.ms`, and idempotence off (`Worker.baseProducerConfigs`; the code comment explains idempotence stays off for compatibility with old brokers).
4. Offsets of acknowledged records are written to the offset topic every `offset.flush.interval.ms` (default 60000 ms), with `offset.flush.timeout.ms` (default 5000 ms) as the limit for one commit (`WorkerConfig.java`). After a crash the task restarts from the last committed source offset, so records after it are produced again. This is at-least-once delivery unless exactly-once source support is enabled.

### A sink task

```mermaid
flowchart LR
  K["Kafka topics"] --> CO["task consumer (group connect-name) poll"]
  CO --> CV["converters: bytes to Connect data"]
  CV --> TR["transforms and predicates"]
  TR --> PUT["task.put(records)"]
  PUT --> EXT["outside system, often buffered"]
  PUT -. "every offset.flush.interval.ms" .-> FL["task.flush or preCommit, then commit consumer offsets"]
```

1. The task's consumer polls the topics named by `topics` or `topics.regex`. Its group is `connect-<connector>`, with `enable.auto.commit=false` and `auto.offset.reset=earliest` set by the worker (`Worker.baseConsumerConfigs`). Partitions are divided between the connector's tasks by the normal consumer group protocol.
2. Records are converted first, then transformed (`WorkerSinkTask.convertAndTransformRecord`), then handed to `put()` in batches.
3. `put()` does not need to write synchronously: "in many cases internal buffering will be useful". At commit time Connect calls the task's flush hook, which "should push any outstanding data to the destination system and then block until the write has been acknowledged", and only then commits the consumer offsets (`connector-development-guide.md`, "Sink Tasks"). The S3 sink uses this to decide which offsets are safe ([[13 - The S3 Sink in Depth]]).

The ordering difference matters when writing transforms: on the source side transforms see the connector's records before conversion; on the sink side they see records after the converter has decoded them.

## Lifecycle and states

### Target state and runtime state

Connect separates what you asked for from what is happening:

- The **target state** is set by you and stored in the config topic: `STARTED` (the default for a new connector), `PAUSED` or `STOPPED` (`TargetState.java`). It survives restarts of the whole cluster: "The pause state is persistent, so even if you restart the cluster, the connector will not begin message processing again until the task has been resumed" (`administration.md`). A new connector can be created directly in a target state with the `initial_state` field of `POST /connectors` (`user-guide.md`).
- The **runtime state** is reported by the worker running each connector and task and stored in the status topic. The status API reads it from there, so it is "typically a (short) delay" behind reality (`administration.md`).

### Runtime states

| State | Meaning (docs) | Applies to | Notes from the code |
|---|---|---|---|
| `UNASSIGNED` | "has not yet been assigned to a worker" | Connector, task | Written when a worker stops it in an orderly way (rebalance or shutdown). |
| `RUNNING` | "is running" | Connector, task | Written by the worker that started it, with that worker's ID. |
| `PAUSED` | "has been administratively paused" | Connector, task | Tasks stay allocated and keep their clients. |
| `STOPPED` | "has been stopped" | Connector only | Tasks are shut down and their configurations removed, so they disappear from the status output. |
| `FAILED` | "has failed (usually by raising an exception, which is reported in the status output)" | Connector, task | The `trace` field holds the Java stack trace. Connect "does not automatically restart failed tasks". |
| `RESTARTING` | "is either actively restarting or is expected to restart soon" | Connector, task | Set while a restart request is processed. |

States from `administration.md`; the enum also has `DESTROYED`, which is "never visible to users" (`AbstractStatus.java`).

```mermaid
stateDiagram-v2
  [*] --> UNASSIGNED: "connector created"
  UNASSIGNED --> RUNNING: "assigned and started"
  RUNNING --> PAUSED: "PUT /pause"
  PAUSED --> RUNNING: "PUT /resume"
  RUNNING --> STOPPED: "PUT /stop (connector only)"
  STOPPED --> RUNNING: "PUT /resume"
  RUNNING --> FAILED: "exception"
  FAILED --> RESTARTING: "POST /restart"
  RESTARTING --> RUNNING: "started again"
  RUNNING --> UNASSIGNED: "revoked in a rebalance or orderly shutdown"
```

### What each action does

| Action (REST, from `user-guide.md`) | Connector instance | Tasks | Kafka clients and outside connections | Offsets |
|---|---|---|---|---|
| `PUT /connectors/{name}/pause` | PAUSED | PAUSED; sources stop polling, sinks stop receiving records | Kept open, so resume is fast | Unchanged |
| `PUT /connectors/{name}/stop` | STOPPED | Shut down and removed | Released | Can now be changed through the offsets API |
| `PUT /connectors/{name}/resume` | RUNNING | Created or resumed | Re-created if stopped | Unchanged |
| `POST /connectors/{name}/restart?includeTasks=true&onlyFailed=true` | Restarted if selected | Failed tasks restarted | Re-created for restarted parts | Resume from last committed |
| `POST /connectors/{name}/tasks/{id}/restart` | Unchanged | That task restarted | Re-created for that task | Resume from last committed |
| `PUT /connectors/{name}/config` (changed values) | Restarted | All restarted after a rebalance if task configurations changed | Re-created | Resume from last committed |
| `DELETE /connectors/{name}` | Removed | Removed | Released | Source offsets stay in the offset topic; the sink consumer group stays in `__consumer_offsets` |

Three documented details to remember:

- A restart sent during a rebalance returns HTTP 409 (Conflict). Retry it after the rebalance (`administration.md`).
- "Failed tasks will not transition to the PAUSED state until they have been restarted" (`administration.md`).
- Offsets can only be altered or reset while the connector is STOPPED (`user-guide.md`, offsets endpoints).

On Strimzi you normally do these through the `KafkaConnector` resource (`spec.state`, `spec.autoRestart`, `spec.listOffsets`, `spec.alterOffsets` in `047-Crd-kafkaconnector.yaml`) rather than by calling the REST API, which Strimzi then reconciles. Details are in [[11 - Running Connect]].

> [!warning] Deleting and recreating a connector with the same name reuses its old offsets
> Deletion does not remove source offsets or the sink consumer group. A new connector with the same name, or a sink with the same consumer group, resumes from where the old one stopped. To start over, stop the connector and reset its offsets first ([[10 - Connect Delivery Guarantees]]).

## Worked examples

### 1. A worker joins: the rebalance arithmetic

> [!info] Illustrative. Built from the balancing rules in `IncrementalCooperativeAssignor.java` (`loadBalancingRevocations`, `assignTasks`) and the pattern in the test `testTaskAssignmentWhenWorkerJoins`. Which of the equally loaded workers keeps the extra task depends on iteration order.

Start: 3 workers, 3 connectors, 9 tasks.

| Connector | `tasks.max` | Tasks created |
|---|---|---|
| `orders-to-s3` (S3 sink) | 6 | 6 |
| `pg-source` (Debezium PostgreSQL) | 1 | 1 |
| `jdbc-customers` (JDBC source, 2 tables) | 4 | 2 |

Fair share with 3 workers: connectors 3 / 3 = 1 each; tasks 9 / 3 = 3 each. Suppose the assignment is W1: 1 connector, 3 tasks; W2: 1 and 3; W3: 1 and 3.

Worker W4 joins.

- Connectors: 3 / 4 = 0 remainder 3. Each worker may hold 0, and 3 workers may hold 1. W1 to W3 hold 1 each and W4 holds 0, which already fits, so no connector moves.
- Tasks: 9 / 4 = 2 remainder 1. Each worker should hold 2, and 1 worker may hold 3. Currently 3, 3, 3, 0.
- Rebalance 1 (revocation): the first worker over its share is allowed the one extra and keeps 3. The other two each lose 3 − 2 = 1 task. Two tasks are revoked and stopped. Loads: 3, 2, 2, 0.
- Rebalance 2 (assignment): the two freed tasks go to the least-loaded worker, W4. Final loads: 3, 2, 2, 2. Total 9.

Effect: two tasks were stopped and restarted. If both were `orders-to-s3` tasks, those two tasks paused for the time it took to stop, commit, and start on W4, and the S3 sink consumer group rebalanced twice. Nothing else was touched.

### 2. A Connect pod restarts: how long are its tasks idle?

> [!info] Illustrative. Built from `administration.md` (the delay paragraph), the defaults in `DistributedConfig.java`, and the behaviour in `IncrementalCooperativeAssignor.handleLostAssignments` and the test `testTaskAssignmentWhenWorkerBounces`. Times are rounded and assume W2 is not the Connect leader.

Three workers. W2 runs `pg-source-0` (a source task) and `orders-to-s3-2`. Default `scheduled.rebalance.max.delay.ms=300000`.

Case A, W2's pod is OOM-killed (killed by the kernel for exceeding its memory limit), so it cannot leave the group cleanly:

| Time | Event |
|---|---|
| t = 0 s | W2 dies. |
| t ≈ 10 s | `session.timeout.ms` (10 s) passes. The coordinator removes W2; rebalance. The leader sees the two tasks missing and sets the deadline: 10 + 300 = 310 s. |
| t ≈ 45 s | The sink consumer group notices `orders-to-s3-2`'s consumer is gone (consumer `session.timeout.ms` 45 s) and gives its partitions to `orders-to-s3-0` and `-1`. S3 writing continues on two tasks. |
| t ≈ 70 s | Kubernetes has restarted the pod; W2 rejoins as a new, empty member. Rebalance; the deadline stays at 310 s. |
| t ≈ 310 s | Deadline. W2 is the only empty worker, so both tasks go to it and start. |

`pg-source-0` read nothing from PostgreSQL for about 310 s. Meanwhile the PostgreSQL replication slot kept WAL (write-ahead log, PostgreSQL's change log) for it ([[12 - Change Data Capture with Debezium]]).

Case B, the same with `scheduled.rebalance.max.delay.ms=60000`: deadline 10 + 60 = 70 s. If W2 is back and empty at 70 s, it gets both tasks; if not, they are spread over W1 and W3 and some move back after W2 returns. `pg-source-0` is idle about 70 s instead of 310 s.

Case C, a clean rolling restart by Strimzi (the pod gets a graceful shutdown): W2 leaves the group at once, so the deadline is 0 + 300 = 300 s, and the outcome is the same as case A without the first 10 s. During a rolling restart of three workers, each non-leader pod's tasks wait for a pending deadline. If the restarted pod is the Connect leader, its tasks move immediately.

The formula: idle time of a non-leader worker's source tasks ≈ detection time (0 for a clean exit, `session.timeout.ms` for a crash) + `scheduled.rebalance.max.delay.ms`, or less if a pending deadline from an earlier departure expires sooner.

### 3. Internal topics declared on Strimzi

> [!info] Illustrative. Built from the `KafkaConnect` (`041-Crd-kafkaconnect.yaml`) and `KafkaTopic` (`043-Crd-kafkatopic.yaml`) CRDs in Strimzi 1.3.1, Strimzi's `con-config-kafka-connect.adoc`, and the topic rules above. The Kafka cluster is named `events` in namespace `kafka`. TLS (Transport Layer Security, encryption in transit), authentication and plugin images are left out; they are in [[11 - Running Connect]].

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: data-connect-configs
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  partitions: 1
  replicas: 3
  config:
    cleanup.policy: compact
    min.insync.replicas: 2
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: data-connect-offsets
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  partitions: 25
  replicas: 3
  config:
    cleanup.policy: compact
    min.insync.replicas: 2
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: data-connect-status
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  partitions: 5
  replicas: 3
  config:
    cleanup.policy: compact
    min.insync.replicas: 2
---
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
    config.storage.replication.factor: 3
    offset.storage.replication.factor: 3
    status.storage.replication.factor: 3
    offset.storage.partitions: 25
    status.storage.partitions: 5
    scheduled.rebalance.max.delay.ms: 60000
    plugin.discovery: hybrid_warn
```

How this maps to the concepts:

- `groupId` and the three topic names identify this Connect cluster. Strimzi's docs require them to be unique per Connect cluster on the same Kafka cluster: "If multiple instances use the same cluster group ID and internal topics, they form a single logical cluster and attempt to share internal state" (`con-config-kafka-connect-multiple-instances.adoc`).
- `groupId` is `data-connect-workers`. It does not start with `connect-`, so it can never equal a sink connector's consumer group `connect-<connector name>`.
- The `KafkaTopic` resources fix partitions, replication factor, compaction and `min.insync.replicas=2`. The worker settings repeat the same numbers so that a worker would create identical topics if the `KafkaTopic` resources were missing.
- `scheduled.rebalance.max.delay.ms: 60000` is a **Rule of thumb** choice explained in the next section; the default is 300000.

### 4. The same worker in plain properties: distributed and standalone

> [!info] Illustrative. Built from the required settings in `user-guide.md` ("Running Kafka Connect") and the defaults in `DistributedConfig.java` and `StandaloneConfig.java`. Strimzi writes the distributed file for you; this shows what it contains. Host names are placeholders.

Distributed worker:

```properties
bootstrap.servers=broker1.example.com:9092,broker2.example.com:9092,broker3.example.com:9092
group.id=data-connect-workers
config.storage.topic=data-connect-configs
offset.storage.topic=data-connect-offsets
status.storage.topic=data-connect-status
config.storage.replication.factor=3
offset.storage.replication.factor=3
status.storage.replication.factor=3
offset.storage.partitions=25
status.storage.partitions=5
key.converter=org.apache.kafka.connect.json.JsonConverter
value.converter=org.apache.kafka.connect.json.JsonConverter
plugin.path=/opt/kafka/plugins
listeners=http://0.0.0.0:8083
rest.advertised.host.name=connect-0.example.com
rest.advertised.port=8083
```

Standalone worker for a laptop test:

```properties
bootstrap.servers=localhost:9092
key.converter=org.apache.kafka.connect.json.JsonConverter
value.converter=org.apache.kafka.connect.json.JsonConverter
offset.storage.file.filename=/tmp/connect.offsets
plugin.path=/opt/kafka/plugins
```

Differences to notice: the standalone file has no `group.id` and no topics, and adds a local offsets file. `key.converter` and `value.converter` have no default in Kafka and must always be set (`WorkerConfig.baseConfigDef`); Strimzi defaults both to the JSON converter (`KafkaConnectConfiguration.java`). The REST port 8083 is the documented default when `listeners` is unset.

### 5. Reading a status response

> [!info] Illustrative. The response is the docs' own example from `administration.md`. The interpretation adds the code facts from this file.

```json
{
    "name": "file-source",
    "connector": {
        "state": "RUNNING",
        "worker_id": "192.168.1.208:8083"
    },
    "tasks": [
        {
            "id": 0,
            "state": "RUNNING",
            "worker_id": "192.168.1.209:8083"
        }
    ]
}
```

How to read it:

- The connector instance and its only task run on different workers. That is normal: they are assigned independently.
- `worker_id` is each worker's advertised REST host and port. Compare it with the list of live pods. If a worker ID belongs to a pod that no longer exists, the entry is stale: a crashed worker cannot write `UNASSIGNED`, so its last `RUNNING` stays in the status topic until the new owner writes over it (see the differences table).
- A missing task in `tasks` with the connector `STOPPED` is expected. A task count lower than `tasks.max` may be the connector's choice; check `GET /connectors/{name}/tasks`.
- A `FAILED` task carries a `trace` field. Read its first and last "Caused by" lines first ([[15 - Connect Troubleshooting]]).

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Mode | n/a | Distributed (Strimzi `KafkaConnect`), even for one replica | **Documented**: `user-guide.md`, standalone has no fault tolerance and no exactly-once source | Standalone only for local tests | Standalone loses REST-created connectors and its offsets file with the pod |
| `connect.protocol` | `sessioned` | Leave unset | **Documented**: configuration reference (generated from `DistributedConfig.java`) | Never in normal operation | `compatible` or `eager` turns off internal request signing; `eager` restarts every task on every rebalance |
| `scheduled.rebalance.max.delay.ms` | 300000 | 60000 to 120000 on Kubernetes, set just above the measured time from pod termination to the restarted pod being Ready | Default is **Documented**; the value is a **Rule of thumb**: the delay is pure idle time for a restarted non-leader pod's source tasks (worked example 2). Test by restarting one non-leader pod and timing how long its tasks show as not running. | Raise if pods often take longer than the delay to return (tasks then move twice); use 0 only if you prefer immediate movement over stability | Too low: extra task moves and restarts during every rolling restart. Too high: long idle source tasks and growing source-side backlogs |
| Internal topics | Created by the worker with RF 3 | Pre-create with `KafkaTopic`: RF 3, `min.insync.replicas=2`, compact; offsets 25 partitions, status 5, config 1 | **Documented**: "recommended to manually create the topics"; compaction and partitions from `user-guide.md`; `min.insync.replicas=2` is the **Rule of thumb** from [[01 - How Kafka Works]] | Never shrink; more offset partitions only for very many source connectors | Wrong cleanup policy stops workers; RF 1 loses all connector state with one broker |
| `group.id` and topic names | None in Kafka; required fields in the Strimzi `v1` API (its reference page lists `connect-cluster` and `connect-cluster-configs/offsets/status`) | Unique per Connect cluster; a `groupId` that does not start with `connect-` | **Documented**: Strimzi multiple-instances page; group ID collision is a **Rule of thumb** from the sink group naming | Never change on a running cluster: a new group ID or topic is a new, empty Connect cluster | Shared IDs merge clusters; a collision with a sink connector's group breaks both |
| `plugin.discovery` | `hybrid_warn` | `hybrid_warn`, then `service_load` once a `hybrid_fail` test start passes | **Documented**: `user-guide.md`, "Plugin Discovery" | Re-check after every plugin change | `service_load` with an incompatible plugin makes that plugin unusable |
| Plugin placement | n/a | Every third-party plugin in its own directory under `plugin.path`; nothing on the classpath | **Documented** for `plugin.path` layout (`WorkerConfig.java`); classpath risk is **Rule of thumb** from the isolation code | n/a | Classpath JARs share Kafka's class loader and can break the worker |
| `session.timeout.ms` / `heartbeat.interval.ms` | 10000 / 3000 | Keep | **Documented** defaults (`DistributedConfig.java`) | Raise the session timeout only if workers are removed during long pauses (CPU throttling, garbage collection) | Higher means slower detection of crashed workers |
| `rebalance.timeout.ms` | 60000 | Keep | **Documented** | Raise if workers are removed from the group because stopping their tasks takes longer, for example sink tasks with large buffers to flush | Higher lets a stuck worker hold up every rebalance longer |
| `tasks.max` | 1 | Sinks: no more than the total partitions of the input topics; sources: what the connector can use | **Documented**: connector may create fewer; idle sink tasks follow from consumer group rules ([[03 - Consumers and Groups]]) | Raise with partitions and worker capacity ([[11 - Running Connect]]) | More tasks than partitions: idle tasks that still use memory and connections |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Worker exits at startup: "required to have a single partition" | Config topic created with more than one partition | Create a new single-partition, compacted config topic and point `config.storage.topic` at it, then recreate connectors from their source of truth (Strimzi `KafkaConnector` resources recreate themselves). |
| Worker exits at startup: "required to have 'cleanup.policy=compact'" | An internal topic has `delete` or `compact,delete` | Change the topic's `cleanup.policy` to `compact` (in its `KafkaTopic`), then restart the worker. |
| Worker exits at startup creating internal topics, on a small test cluster | Default replication factor 3 is larger than the number of brokers | Set the three `*.storage.replication.factor` settings to the broker count or `-1`, or pre-create the topics. |
| Tasks of one pod idle for about 5 minutes after every pod restart | Default `scheduled.rebalance.max.delay.ms` | Lower the delay to just above pod restart time (see Recommended starting points). |
| All tasks on a worker stop for no visible reason; log says "Broker coordinator was unreachable" | Worker lost contact with the group coordinator for longer than `heartbeat.interval.ms` | Check network between Connect pods and brokers, broker health and pod CPU throttling. Tasks return after the worker rejoins. |
| Creating or updating connectors fails or times out; running tasks are fine | Followers cannot reach the Connect leader's REST address | Check `rest.advertised.*`, network policies between Connect pods, and REST TLS settings ([[11 - Running Connect]]). |
| A worker repeatedly leaves the group; log mentions reading to the end of the config log | Worker cannot catch up on the config topic within `worker.sync.timeout.ms`, then backs off `worker.unsync.backoff.ms` (5 min) | Check broker health and latency for the config topic, and the worker's Kafka credentials and ACLs on it. |
| Connector `FAILED` with `TooManyTasksException` | Connector produced more task configurations than `tasks.max` | Raise `tasks.max` or report the connector bug; `tasks.max.enforce=false` is a deprecated escape hatch. |
| `ClassNotFoundException` or `NoSuchMethodError` when a connector starts | Plugin missing from `plugin.path`, on the classpath instead, missing a dependency, or built for another Connect API version | Check the plugin directory layout and the plugin's supported Kafka versions; check `GET /connector-plugins` on every worker. |
| Plugin listed on one worker but not another | Images or plugin directories differ between workers, for example mid-rollout | The docs warn `GET /connector-plugins` "only checks for connectors on the worker that handles the request". Make every worker use the same image. |
| Load uneven: one worker at full CPU, others idle | Assignment balances task counts, not load | Separate heavy connectors into their own Connect cluster, or size workers for the heaviest mix ([[11 - Running Connect]]). |
| Connector shows RUNNING on a worker ID that no longer exists | Worker crashed; status not yet overwritten | Wait for the scheduled rebalance deadline, or check that the delay is not disabled by mistake; confirm with worker logs. |
| Recreated connector starts from an old position | Same name reused; old source offsets or sink group still exist | Stop the connector and reset offsets ([[10 - Connect Delivery Guarantees]]). |
| A different Connect cluster's connectors appear in yours | Two `KafkaConnect` resources share a `groupId` or internal topic names | Give each its own `groupId` and topics; untangling needs care with the config topic ([[15 - Connect Troubleshooting]]). |

## Debugging

### Evidence to collect first

1. `GET /connectors/{name}/status` for every affected connector: states, `worker_id` per task, traces. Compare worker IDs with live pods. (The code also accepts `GET /connectors?expand=status` for all connectors at once, `ConnectorsResource.java`, but the 4.3 docs do not list it.)
2. The rebalance metrics from every worker: `leader-name`, `epoch`, `rebalancing`, `completed-rebalances-total`, `time-since-last-rebalance-ms`, `connect-protocol`.
3. Worker logs around the incident, searching for the lines in the next table.
4. Kubernetes events for the Connect pods: restarts, OOM kills, evictions, failed readiness probes.
5. `kafka-topics.sh --describe` for the three internal topics: partitions, replication factor, `cleanup.policy`, ISR.
6. For sink connectors, `kafka-consumer-groups.sh --describe --group connect-<name> --members` to see which task consumers own which partitions.

All commands here are examples to read, not to run against a live system from this page. On Strimzi, Kafka tools run inside a broker pod and the Connect REST API is reachable through the `<name>-connect-api` service on port 8083.

### Log lines that map to this file

| Log text (4.3.2) | Logged by | Meaning |
|---|---|---|
| `Rebalance started` | `WorkerCoordinator` | This worker is entering a rebalance. |
| `Joined group at generation <n> with protocol version <v> and got assignment: ... with rebalance delay: <ms>` | `DistributedHerder` | The new assignment. A non-zero delay means a scheduled rebalance deadline is pending. Protocol version 2 is `sessioned`. |
| `Finished stopping tasks in preparation for rebalance` | `DistributedHerder` | Revoked work has been stopped. |
| `Broker coordinator was unreachable for <ms>ms. Revoking previous assignment ...` | `WorkerCoordinator` | The worker stopped all its work because it lost the coordinator. |
| `Was selected to perform assignments, but do not have latest config found in sync request. Returning an empty configuration to trigger re-sync.` | `IncrementalCooperativeAssignor` | The leader is behind on the config topic; another rebalance follows. |
| `Didn't reach end of config log quickly enough` | `DistributedHerder` | Config topic catch-up timed out; the worker leaves the group for `worker.unsync.backoff.ms`. |
| `Handling task config update by stopping tasks ..., which will be restarted after rebalance if still assigned to this worker` | `DistributedHerder` | A connector's task configurations changed. |
| `One or more plugins are missing ServiceLoader manifests ...` | `Plugins` | Plugin discovery found plugins incompatible with `service_load`. |

All of these are logged at INFO or WARN level in the 4.3.2 code, so the default logging configuration shows them. Log levels can be changed at runtime with `PUT /admin/loggers/{name}` (`user-guide.md`).

### Metrics that map to this file

All under `kafka.connect:type=<group>`, from `docs/operations/monitoring.md` (generated table) and `ConnectMetricsRegistry.java`.

| Group | Metric | Use |
|---|---|---|
| `connect-worker-rebalance-metrics` | `leader-name`, `epoch`, `connect-protocol` | Who is leader; generation; active protocol (expect `sessioned`). |
| `connect-worker-rebalance-metrics` | `rebalancing`, `completed-rebalances-total`, `rebalance-avg-time-ms`, `rebalance-max-time-ms`, `time-since-last-rebalance-ms` | Rebalance frequency and duration; a rising total outside deployments means instability. |
| `connect-worker-metrics` | `connector-count`, `task-count` | Work per worker; compare across workers for balance. |
| `connect-worker-metrics` | `connector-startup-failure-total`, `task-startup-failure-total` | Plugins or configurations that fail to start. |
| `connect-worker-metrics` (per connector) | `connector-running-task-count`, `connector-failed-task-count`, `connector-paused-task-count` | Task health per connector. |

Alert thresholds and dashboards are in [[15 - Connect Troubleshooting]] and [[19 - Security, Monitoring and the Wider Family]].

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Default `connect.protocol` | "`connect.protocol=compatible`, which is also the default value when this property is missing" (`docs/kafka-connect/administration.md`). The configuration reference, generated from `DistributedConfig`, shows `sessioned`. | `CONNECT_PROTOCOL_DEFAULT = ConnectProtocolCompatibility.SESSIONED` (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/distributed/DistributedConfig.java` line 185). | Leave the setting unset. Setting `compatible` on the strength of the administration page disables internal request signing (KIP-507). This file follows the configuration reference, the more specific page. |
| Leader departure | "If a Connect worker leaves the group ... Connect waits for `scheduled.rebalance.max.delay.ms`" (`administration.md`). | A new leader starts with an empty view of the previous assignment and assigns the departed leader's work immediately (`IncrementalCooperativeAssignor.java`, `performTaskAssignment`; tests `testTaskAssignmentWhenLeaderLeavesPermanently`, `testTaskAssignmentWhenLeaderBounces` in `IncrementalCooperativeAssignorTest.java` lines 439-512). | Restarting the leader pod moves its tasks at once; restarting any other pod idles its tasks for the delay. Timings in tests that restart "a pod" vary with which pod was leader. |
| Who gets lost work | "If this worker returns within the configured delay, it gets its previously assigned tasks in full" (`administration.md`). | At the deadline, lost work is spread round-robin over all workers that were empty during the delay; if none, it is treated as new work and spread by load (`IncrementalCooperativeAssignor.handleLostAssignments`, `pickCandidateWorkerForReassignment`). | With one restarted pod, the docs' description holds. With two pods restarted inside one delay, their tasks are mixed between them. |
| `UNASSIGNED` after a crash | UNASSIGNED: "The connector/task has not yet been assigned to a worker" (`administration.md`). | `UNASSIGNED` is written only by the owning worker on an orderly stop (`AbstractHerder.onShutdown`, `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/AbstractHerder.java` lines 228-255). The status API returns what is in the status topic (`AbstractHerder.connectorStatus`). | After a crash, a task can show `RUNNING` with a dead worker's ID until it is reassigned. Do not trust `RUNNING` without checking the worker ID against live pods and the task metrics. |
| Auto-created internal topics | "the topics will be auto created with default number of partitions and replication factor" (`docs/kafka-connect/user-guide.md`, "Running Kafka Connect"). | Created with the worker's `offset.storage.partitions` (25), `status.storage.partitions` (5), 1 partition for config, and `*.replication.factor` (3); broker defaults only when these are `-1` (`KafkaOffsetBackingStore.newTopicDescription`, `KafkaStatusBackingStore`, `KafkaConfigBackingStore`, `TopicCreationConfig.java`). | "Default" means Connect's defaults, not the broker's. On a cluster with fewer than 3 brokers, auto-creation fails unless the replication factors are lowered. |
| Rebalance on configuration change | A rebalance is "also used when ... a connector's configuration is changed" (`administration.md`). | A configuration change restarts the connector on its worker; a rebalance happens only if the regenerated task configurations differ from the stored ones (`DistributedHerder.ConfigUpdateListener`, `publishConnectorTaskConfigs`, `taskConfigsChanged`). | Usually the same outcome, because task configurations normally embed the connector settings. A change that does not alter task configurations restarts only the connector instance. |

## Checklist

- [ ] Every production Connect cluster runs in distributed mode (Strimzi `KafkaConnect`), never standalone.
- [ ] Each Connect cluster has its own `groupId` and its own three internal topic names, and the `groupId` does not start with `connect-`.
- [ ] The internal topics exist as reviewed `KafkaTopic` resources: config 1 partition, offsets 25, status 5, RF 3, `min.insync.replicas=2`, `cleanup.policy=compact`.
- [ ] Read access to the internal topics, especially the config topic, is limited to the Connect workers' principal.
- [ ] Connector secrets use config providers, not literal values in connector configurations.
- [ ] `connect.protocol` is unset, and the `connect-protocol` metric shows `sessioned` on every worker.
- [ ] `scheduled.rebalance.max.delay.ms` has been chosen deliberately against measured pod restart time.
- [ ] Every third-party plugin sits in its own directory under `plugin.path`; nothing extra is on the classpath; all workers run the same image.
- [ ] Plugins have been checked with `hybrid_fail` in a test start before switching to `service_load`.
- [ ] Each connector's `tasks.max` fits its input partitions (sinks) or what the connector can parallelise (sources).
- [ ] Dashboards show rebalance count and time, task counts per worker, and failed tasks per connector.
- [ ] The runbook says that status `RUNNING` must be checked against live worker IDs after a crash.

## Sources

All Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at tag 1.3.1.

Kafka documentation:

- `docs/kafka-connect/overview.md`: features, group management.
- `docs/kafka-connect/user-guide.md`: running standalone and distributed, required worker settings, internal topic advice, connector settings, REST API and offsets endpoints, plugin discovery, exactly-once requirements, security and ACLs.
- `docs/kafka-connect/administration.md`: rebalancing, protocols, `scheduled.rebalance.max.delay.ms`, states, pause, stop, restart, topic tracking.
- `docs/kafka-connect/connector-development-guide.md`: connectors and tasks, source and sink task contracts, dynamic reconfiguration, ServiceLoader manifests.
- `docs/configuration/kafka-connect-configs.md`: configuration reference (generated from `DistributedConfig`).
- `docs/operations/monitoring.md`: Connect monitoring (generated from `ConnectMetricsRegistry`).
- `docs/operations/consumer-rebalance-protocol.md`: classic and consumer group protocols.
- `docs/getting-started/upgrade.md`: Java 17 for Connect, override policy changes.

Kafka code (all under `connect/runtime/src/main/java/org/apache/kafka/connect/`):

- `runtime/distributed/DistributedConfig.java`, `runtime/WorkerConfig.java`, `runtime/standalone/StandaloneConfig.java`, `runtime/ConnectorConfig.java`, `runtime/TopicCreationConfig.java`: settings and defaults.
- `runtime/distributed/WorkerCoordinator.java`, `IncrementalCooperativeAssignor.java`, `IncrementalCooperativeConnectProtocol.java`, `ConnectProtocolCompatibility.java`, `DistributedHerder.java`: group membership, protocols, assignment, rebalance handling, leader duties.
- `storage/KafkaConfigBackingStore.java`, `KafkaOffsetBackingStore.java`, `KafkaStatusBackingStore.java`, `KafkaTopicBasedBackingStore.java`, `OffsetStorageWriter.java`, `util/TopicAdmin.java`: internal topics.
- `runtime/isolation/PluginUtils.java`, `PluginClassLoader.java`, `Plugins.java`, `PluginDiscoveryMode.java`: plugin path, isolation, discovery.
- `runtime/Worker.java`, `AbstractWorkerSourceTask.java`, `WorkerSinkTask.java`, `util/SinkUtils.java`: threads, task clients, record pipeline.
- `runtime/AbstractHerder.java`, `AbstractStatus.java`, `TargetState.java`, `Herder.java`: states and the herder.
- `runtime/ConnectMetricsRegistry.java`: metric names.
- Tests: `connect/runtime/src/test/java/org/apache/kafka/connect/runtime/distributed/IncrementalCooperativeAssignorTest.java`.

Strimzi:

- `packaging/install/cluster-operator/041-Crd-kafkaconnect.yaml`, `043-Crd-kafkatopic.yaml`, `047-Crd-kafkaconnector.yaml`: resource fields.
- `documentation/modules/configuring/con-config-kafka-connect.adoc`, `con-config-kafka-connect-multiple-instances.adoc`, `con-config-kafka-connect-worker-settings.adoc`; `documentation/api/io.strimzi.api.kafka.model.connect.KafkaConnectSpec.adoc`: group ID and topics, defaults, replication factor warning.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaConnectConfigurationBuilder.java`, `KafkaConnectConfiguration.java`, `KafkaConnectDockerfile.java`; `api/src/main/java/io/strimzi/api/kafka/model/connect/KafkaConnectSpec.java`: generated worker settings, plugin directories, forbidden settings.
- `docker-images/kafka-based/kafka/scripts/kafka_connect_run.sh`: Strimzi starts workers with `connect-distributed.sh`.

## Self-check questions

1. What is the difference between a connector instance and a task, and which of them copies data?
2. A sink connector has `tasks.max=8` and reads one topic with 6 partitions. How many tasks are useful, and what do the others do?
3. Why must the config topic have exactly one partition, and what does the worker do if it has more?
4. Where are a sink connector's offsets stored, and where are a source connector's?
5. A plugin JAR bundles its own copy of `kafka-clients`. Which version of the Kafka client classes does the plugin use, and why?
6. A non-leader Connect pod is OOM-killed and is back 60 seconds later. With default settings, roughly how long are its source tasks idle, and why does the early return not help?
7. What is different if the pod that restarted was the Connect leader?
8. After a worker crash the status API shows a task as `RUNNING`. What should you check before believing it?

> [!success]- Answers
> 1. The connector instance holds the job configuration, watches the outside system and splits the job into task configurations. Tasks do all the copying, each on its own thread with its own Kafka clients.
> 2. Six. The tasks share the consumer group `connect-<name>`, and a partition goes to one consumer at a time, so two tasks get no partitions and sit idle while still using memory and connections.
> 3. Task configurations are written as several records followed by a commit record, and workers apply them only when the commit arrives; that needs a single ordered log. A worker refuses to start if the config topic has more than one partition.
> 4. Sink offsets are the consumer group offsets of `connect-<connector name>` in `__consumer_offsets`. Source offsets are in the Connect offset topic (or a per-connector offset topic), keyed by connector name and source partition.
> 5. The worker's. Classes in `org.apache.kafka` are always loaded from the worker's class loader, except a short list of built-in plugins, so the bundled copy is ignored. A plugin built for a very different Connect API can then fail with `NoSuchMethodError`.
> 6. About 310 seconds: 10 seconds for `session.timeout.ms` to detect the crash, then the 300000 ms `scheduled.rebalance.max.delay.ms`. The returning pod joins as a new empty member and the deadline set when the work went missing does not move, so its tasks start only at the deadline.
> 7. A new leader has no record of the previous assignment, so it treats the missing work as new and assigns it immediately, with no delay.
> 8. Whether the task's `worker_id` matches a live worker pod. A crashed worker cannot write `UNASSIGNED`, so the last `RUNNING` stays in the status topic until the task's new owner overwrites it. Also check the task's metrics and that worker's logs.

**Next:** [[09 - Connect Data Handling]]
