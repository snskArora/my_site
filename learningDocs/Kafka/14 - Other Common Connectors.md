#kafka #connect

# Other Common Connectors

> [!abstract] What you will learn
> - Who publishes each common connector, under which licence, and which release this file was checked against, so you can choose a project instead of inheriting one.
> - JDBC source and sink in depth: query-based capture and how it differs from log-based CDC, the three maintained JDBC projects, query modes, upserts, and the load each puts on a database.
> - Elasticsearch and OpenSearch sinks: document IDs, external versioning, bulk concurrency and back-pressure from the cluster.
> - MongoDB source and sink, an HTTP sink, an S3 source, and the Apache Iceberg sink with its commit coordinator and its exactly-once claim.
> - FileStream and Datagen, and why they belong in tests only.
> - For every connector, the same nine headings: purpose, licence, how it reads or writes, parallelism and `tasks.max`, delivery guarantee (using file 10's sink patterns A to D), key settings with defaults, load on the other system, and failure modes.
> - One comparison table across all of them, and a short method for evaluating a connector you have never seen.

## Summary

File 13 covers the S3 sink, the connector this reader's team runs most. This file covers the others a data platform team usually meets: JDBC source and sink, Elasticsearch and OpenSearch sinks, MongoDB, an HTTP sink, an S3 source, the Apache Iceberg sink, and the test-only FileStream and Datagen connectors. Debezium, the log-based change data capture (CDC) family, has its own file, [[12 - Change Data Capture with Debezium]], and is only compared here.

Three things vary most between connectors and matter more than any single setting:

1. **Licence and publisher.** The same job often has two or three implementations. The JDBC and Elasticsearch connectors from Confluent use the Confluent Community License, which is source-available but not an open-source licence. Confluent's S3 source and HTTP sink are commercial, with a 30-day trial. Aiven, MongoDB, the Apache Iceberg project, Debezium and Kafka itself publish Apache-2.0 connectors. The section [Licences and publishers](#licences-and-publishers) explains what each licence class means for a team running its own Connect on EKS.
2. **Delivery guarantee.** Connect makes sinks at-least-once by default; exactly-once or effectively-once results come only from the connector's design. File 10 names four designs: A (idempotent write by key), B (deterministic output units), C (offsets stored with the data) and D (downstream deduplication) ([[10 - Connect Delivery Guarantees#General patterns for exactly-once or effectively-once sinks]]). Each connector section here says which pattern it uses and under which settings. Most use A, and only when you configure a stable key. The Iceberg sink uses C.
3. **Load on the other system.** A connector is a client of the database, search cluster or API it talks to, and `tasks.max` multiplies its connections and request rate. Each section says how to bound it.

The quickest way in is the [comparison table](#comparison-across-connectors). The [evaluation method](#evaluating-a-connector-you-have-not-met-before) at the end applies to any connector not covered here.

## How each connector section is laid out

Every connector gets the same headings, in the same order, so they can be compared:

| Heading | What it answers |
|---|---|
| What it is for | The job, and when to choose something else. |
| Licence and source | Publisher, repository, the release tag or docs date checked, and the licence as stated in the repository or on the vendor page. |
| How it reads or writes | The mechanism: queries, change streams, bulk requests, files, commits. |
| Parallelism and `tasks.max` | How many tasks the connector actually creates, and what limits useful parallelism. `tasks.max` is the cap defined in [[08 - Connect Architecture]]. |
| Delivery guarantee | What the connector's own docs claim, which of file 10's patterns A to D it uses, and the conditions. |
| Settings that matter | Name, default, when to change, risk. Defaults come from the connector's docs; differences from its code are logged in [Where documentation and code differ](#where-documentation-and-code-differ). |
| Load on the other system | What the connector does to the database, cluster or API, and how to limit it. |
| Common failure modes | The failures specific to this connector. Generic Connect failures are in [[15 - Connect Troubleshooting]]. |

Terms keep the meanings of the Kafka glossary in [[01 - How Kafka Works]] and the Connect glossary in [[08 - Connect Architecture]]: worker, connector (plugin class and instance), task, plugin, converter, transform (SMT, single message transform), source partition and source offset, sink offset, offset topic, and sink consumer group (`connect-<connector name>`). Converters, transforms, error tolerance and dead letter queues (DLQ, a topic that receives records that failed) are in [[09 - Connect Data Handling]]. Installing plugins on Strimzi, client overrides and AWS credentials are in [[11 - Running Connect]].

Three terms this file adds:

| Term | Meaning in this series |
|---|---|
| Query-based capture | A source connector that finds new or changed rows by running SQL queries on a schedule, for example "rows whose `updated_at` is later than the last one I saw". |
| Log-based CDC | A source connector that reads the database's own change log (the PostgreSQL write-ahead log, the MySQL binlog, the MongoDB oplog) and emits one event per committed change ([[12 - Change Data Capture with Debezium]]). |
| Bulk request | One HTTP request to a search cluster that carries many index, update or delete operations (the `_bulk` API of Elasticsearch and OpenSearch). |

## Licences and publishers

### The three licence classes

| Class | Connectors in this file | What it means in practice | Source |
|---|---|---|---|
| Apache License 2.0 (an open-source licence) | Aiven JDBC, Aiven OpenSearch, Aiven S3 source, Aiven HTTP, MongoDB, Apache Iceberg, Debezium JDBC sink, Datagen, Kafka's FileStream | Use, modify and redistribute, including in your own images, with attribution. | `LICENSE` file in each repository at the tag checked |
| Confluent Community License 1.0 (source-available) | Confluent JDBC source and sink, Confluent Elasticsearch sink | Free to use and modify, but not for an "Excluded Purpose", which the licence defines as "making available any software-as-a-service, platform-as-a-service, infrastructure-as-a-service or other similar online service that competes with Confluent products or services that provide the Software". | `LICENSE` lines 25-28 in `kafka-connect-jdbc` at v10.9.10; same licence file in `kafka-connect-elasticsearch` at v16.0.1 |
| Confluent commercial (enterprise licence) | Confluent S3 source, Confluent HTTP sink | "You can use this connector for a 30-day trial period without a license key. After 30 days, you must purchase a connector subscription". The connectors also need a licence topic (`confluent.topic.*` settings). | Confluent docs pages for each, read 2026-12-10 |

> [!info] Not legal advice
> This table repeats what each licence text or vendor page says. Whether your team's use is an "Excluded Purpose" is a question for your legal team, not for this file. An internal data platform that does not sell Kafka as a service to others is the case most teams are in, but get that confirmed once and record the answer.

### Versions checked

Every connector below was checked at the release named here. Repositories were cloned at the tag into the work folder; vendor pages were read on 2026-12-10.

| Connector | Publisher and repository | Tag checked (date) | Licence (from) |
|---|---|---|---|
| JDBC source and sink | Confluent, `confluentinc/kafka-connect-jdbc` | v10.9.10 (2026-11-03) | Confluent Community License 1.0 (`LICENSE`) |
| JDBC source and sink | Aiven, `Aiven-Open/jdbc-connector-for-apache-kafka` | v6.13.0 (2026-09-29) | Apache-2.0 (`LICENSE`, `README.md`) |
| JDBC sink | Debezium, pinned clone `src/debezium` | v3.7.1.Final | Apache-2.0 |
| Elasticsearch sink | Confluent, `confluentinc/kafka-connect-elasticsearch` | v16.0.1 (2026-10-23) | Confluent Community License 1.0 (`LICENSE`) |
| OpenSearch sink | Aiven, `Aiven-Open/opensearch-connector-for-apache-kafka` | v4.1.0 (2026-05-26); a v3.2.0 maintenance release followed on 2026-08-21 | Apache-2.0 (`LICENSE`) |
| S3 source | Aiven, `Aiven-Open/cloud-storage-connectors-for-apache-kafka`, module `s3-source-connector` | v3.4.5 (2026-12-02) | Apache-2.0 (`LICENSE`, module `README.md`) |
| S3 source | Confluent, docs only | docs read 2026-12-10 | Commercial, 30-day trial |
| HTTP sink | Aiven, `Aiven-Open/http-connector-for-apache-kafka` | v0.9.0 (2025-02-26) | Apache-2.0 (`LICENSE`) |
| HTTP sink | Confluent, docs only | docs read 2026-12-10 | Commercial, 30-day trial |
| MongoDB source and sink | MongoDB, `mongodb/mongo-kafka` | r3.1.3 (2026-11-12) | Apache-2.0 (`LICENSE.txt`) |
| Iceberg sink | Apache Iceberg, `apache/iceberg`, directory `kafka-connect` | apache-iceberg-1.12.0 (2026-09-24) | Apache-2.0 (`LICENSE`) |
| Datagen source | Confluent, `confluentinc/kafka-connect-datagen` | v0.7.4 (2026-11-17) | Apache-2.0 (`LICENSE`) |
| FileStream source and sink | Apache Kafka, pinned clone `src/kafka`, module `connect/file` | 4.3.2 | Apache-2.0 |

Two notes on the table. The Aiven OpenSearch repository has two release lines: v4.x on the main branch (OpenSearch Java client, "Minimum required JDK version is 21" in the v4.0.0 release notes) and v3.x with back-ported fixes (v3.2.0 release notes: "Bump to OpenSearch client 2.19.6"). GitHub marks v3.2.0 as "latest" because it was published last; v4.1.0 is the newest version number. Strimzi 1.3.1 images run Java 21 (`docker-images/base/Dockerfile`, `ARG JAVA_VERSION=21`), so v4.x runs on them. Second, the original Iceberg connector repository from Tabular (`databricks/iceberg-kafka-connect`, last release v0.6.19 on 2024-06-06) now opens with "THIS REPOSITORY IS NOT MAINTAINED AS THE CODE HAS BEEN DONATED TO THE UPSTREAM APACHE ICEBERG PROJECT" (README read 2026-12-10). Use the Apache project.

## JDBC source and sink

JDBC (Java Database Connectivity) is the standard Java interface to relational databases. A JDBC connector works with any database that has a JDBC driver, through a per-database "dialect" that knows its SQL quirks. It is the most common connector after the S3 sink, so it gets the most depth here.

### Which JDBC project

| Project | Source | Sink | Licence | Notes |
|---|---|---|---|---|
| Confluent `kafka-connect-jdbc` v10.9.10 | Yes | Yes | Confluent Community License | The original. Dialects for Db2, Derby, MySQL, Oracle, PostgreSQL, SAP HANA, SQLite, SQL Server, Sybase, Vertica and a generic one (`dialect/` directory). Docs on docs.confluent.io. |
| Aiven `jdbc-connector-for-apache-kafka` v6.13.0 | Yes | Yes | Apache-2.0 | "The code was forked before the change of the project's license" (`README.md`). Same dialect list. Some setting names differ from Confluent's (below). Docs in the repository's `docs/` directory. Compiled against Kafka 3.3.2 (`build.gradle.kts`, `kafkaVersion`). |
| Debezium JDBC sink, 3.7.1.Final | No | Yes | Apache-2.0 | Reads Debezium change events natively, without the unwrap transform ("it's not necessary to deploy the SMT", `jdbc.adoc`). Dialects for Db2, MySQL, Oracle, PostgreSQL and SQL Server, plus CockroachDB, SingleStore and StarRocks in the community build. Covered with the rest of Debezium in [[12 - Change Data Capture with Debezium]]. |

Because Aiven's code is a fork, the two source connectors behave alike, and most of this section applies to both. Where a setting name or default differs, both are shown.

### Query-based capture versus log-based CDC

The JDBC source is query-based. Debezium is log-based. The difference decides which one fits a table.

| Question | JDBC source (query-based) | Debezium (log-based, file 12) |
|---|---|---|
| How it finds changes | Runs `SELECT ... WHERE <tracking column> > <last value>` every `poll.interval.ms` per table | Reads the database's change log as it is written |
| Deletes | Not seen. A deleted row simply stops appearing. | Emitted as delete events (and tombstones) |
| Updates | Only with a timestamp column that every writer updates. Several updates between two polls arrive as one row. | Every committed change, in commit order |
| Database setup | A `SELECT` grant and an index on the tracking columns | Log settings (PostgreSQL logical replication, MySQL binlog in row format), a replication user, and on PostgreSQL a replication slot that holds WAL until read |
| Load on the database | Repeated queries; heavier with more tables, shorter intervals and missing indexes | Reading the log; little query load, but a stopped connector makes WAL or binlog retention grow |
| Schema of the output | The result set's columns | The table's columns plus change metadata (`before`, `after`, `op`, source position) |
| Works on views and joins | Yes (`table.types=VIEW`, or `query`) | No, tables only |
| Exactly-once source | Aiven: declared for two modes (below). Confluent: not declared. | See file 12 |

**Rule of thumb**: use Debezium when you need deletes, every intermediate update, or low latency from a busy transactional table. Use the JDBC source for append-only tables, periodic snapshots of small reference tables, views, or databases where you cannot get replication access. To test which you need, compare a day of the table's change volume with what a poll every `poll.interval.ms` would see: if rows are updated several times between polls and consumers care about each update, query-based capture is the wrong tool.

### JDBC source

**What it is for.** Copying rows from relational tables, views or a custom query into topics, one topic per table named `<topic.prefix><table name>`, or exactly `topic.prefix` for a custom query (Aiven `docs/source-connector.md`, "Kafka Topics").

**Licence and source.** See [Which JDBC project](#which-jdbc-project).

**How it reads.** Each task holds one database connection and a queue of tables. For the table at the head of the queue, it waits until `poll.interval.ms` has passed since that table's last query, runs the query, streams every row of the result into records, and moves the table to the back of the queue (`TableQuerierProcessor.java`, v10.9.10). Tables in one task are therefore queried one after another, never in parallel. The `mode` decides the query:

| `mode` | Query shape | Detects | Misses | Docs warning |
|---|---|---|---|---|
| `bulk` | The whole table, every poll | Everything, repeatedly | Nothing, but every row is produced again each poll | "the downstream system can safely handle duplicates" |
| `incrementing` | `WHERE id > last_id ORDER BY id` | New rows | Updates, deletes, and rows whose IDs commit out of order | "this mode can only detect new rows"; with parallel inserts "using incrementing mode to load data from such tables always results in some data loss" (Confluent, "Limitations") |
| `timestamp` | `WHERE ts > last_ts AND ts < now - delay ORDER BY ts` | New and updated rows | Rows sharing a timestamp with one already processed before a crash; rows beyond `batch.max.rows` sharing one timestamp | "this mode can't guarantee that all updated data will be delivered" |
| `timestamp+incrementing` | `WHERE ts < now - delay AND ((ts = last_ts AND id > last_id) OR ts > last_ts) ORDER BY ts, id` | New and updated rows, with a tie-break on ID | Deletes; updates that do not change the timestamp | "This is the most robust and accurate mode" |

Query shapes are from `TimestampIncrementingCriteria.java` (v10.9.10); quotes from the Confluent JDBC source overview, read 2026-12-10. The `now - delay` upper bound uses `timestamp.delay.interval.ms`, which "allow[s] transactions with an earlier timestamp to complete" before rows are read. The source offset per table is the last timestamp and ID seen.

**Parallelism and `tasks.max`.** The connector discovers tables and splits them into `min(number of tables, tasks.max)` groups, one task per group (`JdbcSourceConnector.taskConfigs`, lines 170-231 in Confluent v10.9.10; the same rule in Aiven's `JdbcSourceConnector.java` line 175). With a custom `query` there is always one task. New or dropped tables are found every `table.poll.interval.ms` and trigger a reconfiguration, which restarts all the connector's tasks ([[08 - Connect Architecture#What triggers a rebalance]]). One huge table cannot be split across tasks.

**Delivery guarantee.** The Confluent docs: "This connector guarantees that records are delivered to the Kafka topic at least once. If the connector restarts, there may be some duplicate records". The mode adds its own gaps (table above): `incrementing` and `timestamp` can miss rows even without a crash. For exactly-once source support ([[10 - Connect Delivery Guarantees#Exactly-once source support]]), the connector must declare it. Confluent's connector does not override `exactlyOnceSupport()` (no match in v10.9.10), so it does not declare it. Aiven's returns `SUPPORTED` for `incrementing` and `timestamp+incrementing` and `UNSUPPORTED` otherwise, with the code comment "there may be multiple rows with the same timestamp, which can lead to either data loss or duplicates on restart" (`JdbcSourceConnector.java` lines 220-229, v6.13.0). Aiven's docs do not mention this; treat it as code-only until you test it.

**Settings that matter.** Defaults are from the Confluent configuration reference (read 2026-12-10) unless marked; Aiven's reference (`docs/source-connector-config-options.rst`) agrees except where noted.

| Setting | Default | When to change | Risk |
|---|---|---|---|
| `mode` | `""` (set it explicitly) | Choose per the table above; `timestamp+incrementing` for mutable tables | `incrementing` on mutable data silently misses updates |
| `timestamp.column.name`, `incrementing.column.name` | `""` | Name the tracking columns explicitly | Auto-detection of the incrementing column picks an auto-increment column, which may not be the one you mean |
| `poll.interval.ms` | 5000 | Raise for large or slow-changing tables | Lower means more queries per table per second |
| `batch.max.rows` | 100 in the docs (Confluent and Aiven); 1000 in Confluent's code | Set it explicitly | Larger batches use more task memory; see the differences table |
| `timestamp.delay.interval.ms` | 0 | Set to longer than your longest write transaction on the table | 0 can skip rows whose transaction commits after a later timestamp was read |
| `table.whitelist` / `table.blacklist` (Confluent); same names in Aiven | `""` | Always list tables explicitly in production | Default copies every table the user can see |
| `schema.pattern` | null | Set it on any database with many schemas | Docs: "If you leave this at the default null setting, the connector may time out and fail because of the large amount of table metadata being received" |
| `table.poll.interval.ms` | 60000 | Raise if the table list rarely changes | Each new table restarts all tasks |
| `numeric.mapping` | null (same as `none`) | `best_fit` for NUMERIC columns read by Avro consumers | `none` writes decimals as bytes, awkward downstream ([[09 - Connect Data Handling#Logical types]]) |
| `db.timezone` | `UTC` | Set to the database's time zone for timestamp columns without zone | Wrong zone shifts the timestamp window and can miss rows |
| `quote.sql.identifiers` (Confluent) / `sql.quote.identifiers` (Aiven) | `always` / `true` | Change only for databases with case-sensitive naming problems | Wrong quoting makes "table not found" errors |
| `transaction.isolation.mode` (Confluent only) | `DEFAULT` | `READ_COMMITTED` if the driver default reads uncommitted data | Uncommitted rows can be read and later rolled back |

**Load on the database.** Every table is queried once per `poll.interval.ms` per task cycle, plus a metadata scan every `table.poll.interval.ms`. The incremental queries filter and sort on the tracking columns, so the docs say they "will require indexes on those columns to efficiently perform the queries". Without them each poll is a full table scan. Some drivers read the whole result set into memory before returning the first row; Aiven's docs recommend the driver's fetch size option in the URL (PostgreSQL `defaultRowFetchSize`, MySQL `useCursorFetch=true&defaultFetchSize`) to avoid out-of-memory errors (`docs/source-connector.md`, "Setting Default Fetch Size"). Limit load with a longer `poll.interval.ms`, an explicit table list, fewer tasks (each task is one connection), a read replica as the source, and a database user limited to `SELECT` on the listed tables ("Confluent strongly recommends you follow the principle of least privilege").

**Common failure modes.** Missed rows from the wrong `mode`; full scans after an index is dropped; the connector failing at start because a tracking column is nullable (`validate.non.null`, default true); a changed custom query that keeps the old stored offset ("the previously stored timestamps will still be used", Aiven `docs/source-connector.md`); timeouts reading metadata on large databases with `schema.pattern` unset.

### JDBC sink

**What it is for.** Writing topic records into relational tables, one table per topic by default (`table.name.format` default `${topic}`).

**How it writes.** The sink needs records with schemas: "the record value must be a Connect struct" (Confluent sink overview), so use a schema-carrying converter ([[09 - Connect Data Handling#Choosing a converter]]). Records are grouped into batches of up to `batch.size` and written with prepared statements on a connection with auto-commit off; each `put()` call ends with one database `COMMIT`, or a rollback on error (`JdbcDbWriter.java` lines 61-106, v10.9.10). Because the write is synchronous inside `put()`, the default `flush()` is enough for Connect's offset commit to follow durable data ([[10 - Connect Delivery Guarantees#The contract between Connect and the connector]]). With `auto.create` the sink creates missing tables; with `auto.evolve` it adds missing columns. It never drops columns or changes types: "Since data-type changes and removal of columns can be dangerous, the connector does not attempt to perform such evolutions".

**Parallelism and `tasks.max`.** One task per `tasks.max`, sharing the sink consumer group, so useful tasks are capped by the input partitions ([[08 - Connect Architecture]]). Each task holds its own connection.

**Delivery guarantee.** Docs: "at least once delivery". With `insert.mode=insert` (the default), a replay inserts duplicate rows or fails on a primary key violation. With `insert.mode=upsert` and a primary key from the record key or value, a replay rewrites the same row: pattern A. The docs: "The upsert mode is highly recommended as it helps avoid constraint violations or duplicate data if records need to be re-processed". Deletes need `delete.enabled=true`, which "requires pk.mode to be record_key"; without it, a tombstone fails the task. Per-key order holds because each key comes from one partition and one task.

| Setting | Default (Confluent; Aiven same unless noted) | When to change | Risk |
|---|---|---|---|
| `insert.mode` | `insert` | `upsert` for anything that can be replayed; Aiven adds `multi` (multi-row `INSERT`) | `insert` gives duplicates on replay |
| `pk.mode` / `pk.fields` | `none` / `""` | `record_key` (needed for deletes) or `record_value` | `none` cannot upsert or delete |
| `batch.size` | 3000 | Lower for wide rows or lock-sensitive tables | Docs: the batch is capped by the consumer's `max.poll.records` (default 500), so raise `consumer.override.max.poll.records` with it |
| `delete.enabled` | false | True when the topic carries tombstones that mean "delete" | False fails the task on the first tombstone |
| `auto.create` / `auto.evolve` | false / false | Enable in development; pre-create tables in production | Docs: auto-created types "could adversely affect" performance; review with your DBA |
| `max.retries` / `retry.backoff.ms` | 10 / 3000 | Raise for databases with failovers longer than about 30 s | After the last retry the task fails (Confluent) |
| `table.name.format` | `${topic}` | Quote it (`"${topic}"`) if topic names contain dots | Since 10.7.7, a dotted topic name is split into catalog, schema and table and can produce invalid SQL on MySQL (Confluent "Upgrade considerations") |
| `quote.sql.identifiers` / Aiven `sql.quote.identifiers` | `always` / `true` | Rarely | Case mismatches between quoted and unquoted names |

Aiven's sink also has `topics.to.tables.mapping`, `table.name.normalize` and conditional updates (`update.conditional.column`, default `""`) (`docs/sink-connector-config-options.rst`).

**Load on the database.** One connection and one transaction per task per `put()`; each upsert takes row locks (SQL Server's `MERGE` uses `HOLDLOCK` by default, `mssql.use.merge.holdlock=true`). Total concurrent writers equal the number of running tasks. Limit with `tasks.max`, smaller `batch.size`, and by pre-creating tables and indexes so the sink never runs DDL (data definition language: `CREATE`, `ALTER`) during traffic.

**Common failure modes.** Tombstones with `delete.enabled=false`; `pk.mode=kafka` with `auto.create` on Oracle or MySQL ("an exception can occur ... A primary key must have a fixed length"); schemaless JSON records (no struct); a column type change upstream that `auto.evolve` will not apply; Oracle upserts on a `CHAR` primary key ("ORA-00001", Confluent "Limitations"); PostgreSQL table names truncated to 63 bytes, mapping two topics to one table.

> [!tip] Reading Debezium events with a JDBC sink
> Confluent's and Aiven's sinks need flat rows, so Debezium events must pass through Debezium's unwrap transform first. Debezium's own JDBC sink reads the events directly and maps deletes. Details are in [[12 - Change Data Capture with Debezium]].

## Elasticsearch and OpenSearch sinks

OpenSearch is a fork of Elasticsearch, and Amazon OpenSearch Service runs OpenSearch. The two products have drifted apart, and so have their connectors. Pick the connector by the cluster you write to, not by the name you remember.

| | Confluent Elasticsearch sink v16.0.1 | Aiven OpenSearch sink v4.1.0 |
|---|---|---|
| Licence | Confluent Community License | Apache-2.0 |
| Targets | Elasticsearch 8.x and 9.x only. "Elasticsearch versions 7.x and earlier need the connector version 15.x". "It doesn't support Amazon Elasticsearch Service, Amazon OpenSearch Service, OpenSearch, or any other backend"; it checks for the `X-Elastic-Product: Elasticsearch` response header. | OpenSearch, including "AWS OpenSearch endpoint" (`connection.url` doc) with AWS SigV4 request signing |
| Client | Elasticsearch Java API Client (from 16.0.0) | OpenSearch Java client (from 4.0.0) |
| Docs | docs.confluent.io overview and configuration reference, read 2026-12-10 | `docs/opensearch-sink-connector-config-options.rst` and `README.md` at v4.1.0 |

### How they write

Both sinks share an ancestry and the same shape. `put()` adds records to an in-memory buffer; background threads send bulk requests of up to `batch.size` records, with up to `max.in.flight.requests` requests outstanding per task. At offset-commit time the task waits until buffered records are acknowledged before Connect commits: Confluent's task overrides `preCommit()` and tracks which offsets are safe ("we need to keep track of what's the highest offset that is safe to commit", `AsyncOffsetTracker.java`); Aiven's `flush()` blocks until outstanding requests finish (`OpenSearchSinkTask.java` lines 81-85). So buffered but unsent records are never covered by a committed offset.

Each topic goes to one index named after the topic. Both can instead write to data streams (append-only, time-series indices) or to pre-created indices and aliases mapped per topic (Confluent `external.resource.usage` and `topic.to.external.resource.mapping`; Aiven `existing.resource.type` and `topic.to.existing.resource.mapping`).

### Document IDs and the delivery guarantee

The document ID decides what a replay does:

| ID choice | Confluent setting | Aiven setting | Effect of a replay | Pattern |
|---|---|---|---|---|
| Record key | `key.ignore=false` (default) | `key.ignore=false` (default) | Same document rewritten. Both also send the Kafka offset as an external version, so an older write cannot overwrite a newer one. | A, with ordering protection |
| `topic+partition+offset` | `key.ignore=true` | `key.ignore=true` with `key.ignore.id.strategy=topic.partition.offset` (default) | Same document rewritten; every record is its own document | A (one document per record) |
| Generated by the cluster | `use.autogenerated.ids=true` | `key.ignore.id.strategy=none` | Duplicate documents | None: at-least-once |
| Upsert | `write.method=upsert` | `index.write.method=upsert` | Fields re-applied; no version, so an older record can win if requests reorder | A without ordering protection |

The Confluent docs are explicit. For inserts with `key.ignore=false` on a regular index, "the connector sets the document's external version from the Kafka record offset ... Elasticsearch rejects any write whose version is not newer than the stored document, so each key converges on its latest record. This gives exactly-once, in-order results per key, at any max.in.flight.requests value." For upserts, "Ordering between requests is guaranteed only with max.in.flight.requests=1". Aiven's code does the same for record-key IDs (`BulkOperationBuilder.java` lines 128-135: `version(record.kafkaOffset())`, `VersionType.External`); its docs describe version conflicts only through `behavior.on.version.conflict`.

> [!warning] External versions are Kafka offsets
> A newer document is one with a higher Kafka offset. If you reset the sink to an earlier offset, recreate the topic (offsets restart at 0), or move to a new topic, every rewrite of an existing key carries a lower version and is rejected. The Confluent sink treats that conflict as expected: "the offset advances and the task doesn't fail", logged at DEBUG. Aiven's default `behavior.on.version.conflict=fail` fails the task. Either way the index keeps the old documents. Before replaying into an existing index, delete or reindex it, or write to a new index. This follows from the documented versioning; test it in staging with a reset before relying on a replay.

### Parallelism and `tasks.max`

One task per `tasks.max`, sharing the sink consumer group; "Running more tasks increases throughput when the source topics have multiple partitions" (Confluent). The real concurrency the cluster sees is `tasks × max.in.flight.requests` bulk requests.

### Settings that matter

| Setting | Confluent default | Aiven default | When to change | Risk |
|---|---|---|---|---|
| `batch.size` | 2000 | 2000 | Lower for large documents | Larger requests can hit the cluster's request size limit or time out |
| `bulk.size.bytes` (Confluent only) | 5242880 (5 MB) | n/a | Match to the cluster's recommended bulk size | -1 disables the byte cap |
| `max.in.flight.requests` | 5 | 5 | 1 for upserts that must stay ordered | Higher multiplies load on the cluster |
| `max.buffered.records` | 20000 | 20000 | Lower to cap task memory | Lower means less throughput under bursts |
| `linger.ms` | 1 | 1 | Raise (for example 100 to 1000) to send fuller batches under light load | Adds latency |
| `flush.timeout.ms` | 180000 (3 min) | 10000 (10 s) | Raise on Aiven if the cluster is sometimes slow | "If this timeout is exceeded the task will fail" |
| `max.retries` / `retry.backoff.ms` | 5 / 100 | 5 / 100 | Raise retries to ride out cluster restarts | Backoff doubles per retry; Confluent caps one backoff at 24 hours |
| `read.timeout.ms` / `connection.timeout.ms` | 3000 / 1000 | 3000 / 1000 | Raise read timeout for upserts and large batches | Too low causes retries of requests that were going to succeed |
| `behavior.on.null.values` | `FAIL` | `ignore` | `DELETE` to make tombstones delete documents | Confluent's default fails on the first tombstone |
| `behavior.on.malformed.documents` | `FAIL` | `fail` | `warn` with a DLQ to skip mapping errors | `ignore` hides data loss |
| `schema.ignore` | false | false | True to let the cluster's dynamic mapping decide types | Inferred mapping is fixed at index creation |
| `flush.synchronously` (Confluent only) | false | n/a | True if you need topic-renaming transforms | Docs: "a throughput penalty" |

Mappings are set once. Confluent: the connector "infers a mapping from the schema of the first record ... and does not update it afterward"; later fields depend on the cluster's dynamic mapping, and a change from string to integer is refused. Define index templates before data arrives.

Confluent's sink refuses topic-renaming transforms such as `RegexRouter` and `TimestampRouter` unless `flush.synchronously=true` ("Limitations"). See [[09 - Connect Data Handling#Transforms that change topics on sinks]].

### Authentication

Confluent: `connection.username` and `connection.password`, TLS under `elastic.https.*`, or Kerberos. The user needs "create_index, read, write, view_index_metadata on the indices the connector writes to, and the cluster monitor privilege". Aiven: basic authentication, TLS under `connection.ssl.*`, or AWS SigV4 with `aws.region` and `aws.service.signing.name` (the doc's example value is `es`). In v4.1.0 SigV4 needs either static keys (`aws.access_key_id`, `aws.secret_access_key`) or an STS role (`aws.sts.role.arn` plus `aws.sts.role.session.name`); there is no "use the default credential chain" option, and the endpoint must be given "without scheme" (`OpenSearchSigV4ConfigDefContributor.java`, `validateSettings` and `createAwsCredentialsProvider`). With the STS option, the STS client itself is built with the AWS SDK defaults, so on EKS the worker's Pod Identity or IRSA role ([[11 - Running Connect#AWS credentials on EKS]]) can be the base identity that assumes the target role. That last point is from the code, not the docs: test it before relying on it.

### Load on the cluster and how to limit it

Bulk indexing is the cluster's most expensive routine work. Concurrent bulk requests are `tasks × max.in.flight.requests`. When the cluster is overloaded it rejects whole requests (HTTP 429) or single documents inside a successful response. Confluent: whole-request failures are retried with backoff and jitter; "The connector never retries individual documents. ... Any other per-document rejection, including a per-document 429, is reported to the dead letter queue, if one is configured, and then fails the task". Limit load with fewer tasks, fewer in-flight requests, fuller batches (`linger.ms`), and by pausing the connector during reindexing.

### Common failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Confluent sink fails validation against OpenSearch or Amazon OpenSearch Service | Unsupported backend; header check | Use the Aiven OpenSearch sink |
| Task fails on the first tombstone | `behavior.on.null.values` default `FAIL` (Confluent) | `DELETE` or `IGNORE` |
| Documents stop updating after a replay or topic recreation | External version from offsets | New index, or delete the index before replaying |
| Task fails with a flush timeout | Cluster slow; Aiven default 10 s | Raise `flush.timeout.ms`; reduce load |
| `mapper_parsing_exception` fails the task | Field type differs from the index mapping | Fix the producer or the template; `behavior.on.malformed.documents=warn` with a DLQ meanwhile |
| Upsert updates applied out of order after upgrading Confluent 15.x to 16.x | 16.x sends `max.in.flight.requests` requests, 15.x sent one less | Docs: "set max.in.flight.requests=1 before you upgrade" if you relied on 2 |

## MongoDB source and sink

**What it is for.** The official MongoDB connector, one plugin with both a source and a sink. The source publishes changes from MongoDB to topics; the sink writes topic records into collections. Debezium also has a MongoDB source and a MongoDB sink ([[12 - Change Data Capture with Debezium]]).

**Licence and source.** `mongodb/mongo-kafka` r3.1.3, Apache-2.0 (`LICENSE.txt`). Docs at mongodb.com/docs/kafka-connector/current, read 2026-12-10. Compatibility page: MongoDB 3.6 or later; database- or deployment-wide change streams need 4.0 or later.

### MongoDB source

**How it reads.** The source opens one change stream, MongoDB's feed of changes built from the oplog (the replica set's operation log): "The source connector works by opening a single change stream with MongoDB" (Change Streams page). Change streams "only run on MongoDB replica sets and sharded clusters", not on a standalone server. The source offset is the change stream's resume token. An optional aggregation `pipeline` filters or reshapes events on the server.

**Parallelism and `tasks.max`.** Always one task: `taskConfigs` returns a single configuration whatever `tasks.max` says (`MongoSourceConnector.java` lines 90-92). To spread load, run several connectors on different databases or collections.

**Delivery guarantee.** At-least-once. After a restart, the change stream resumes from the stored token, so events after the last committed source offset are produced again. The connector does not declare exactly-once support (no `exactlyOnceSupport` override in r3.1.3). With `startup.mode=copy_existing`, the docs say "MongoDB may produce duplicate change stream events ... conformant to an 'at-least-once' delivery guarantee".

| Setting | Default | When to change | Risk |
|---|---|---|---|
| `startup.mode` | `latest` | `copy_existing` to copy existing documents first, `timestamp` to start from a time | `latest` ignores all existing data |
| `pipeline` | `[]` | Filter operations or fields on the server | A wrong filter silently drops events |
| `publish.full.document.only` | false | True to publish only the changed document, not the change event | Deletes then carry no document unless tombstones are enabled (`publish.full.document.only.tombstone.on.delete`, default false) |
| `poll.max.batch.size` | 1000 (code) | Lower for large documents | Memory per poll |
| `poll.await.time.ms` | 5000 | Rarely | Latency on idle streams |
| `heartbeat.interval.ms` | 0 (off) | Set (for example 60000) for rarely changing collections | Off can let the resume token age out of the oplog |
| `heartbeat.topic.name` | `__mongodb_heartbeats` | Rename per connector if useful | n/a |
| `offset.partition.name` | `""` | Change to start a fresh change stream after an invalid resume token | Starts from scratch: events between the old token and now are not replayed |
| `startup.mode.copy.existing.max.threads` | number of processors | Lower to reduce load during the initial copy | More threads, more load on the database |

**Load on the database.** One change stream per connector. The docs note the oplog "cannot use indexes" and suggest "a faster disk ... and increase the size of your WiredTiger cache" for change stream performance. `copy_existing` reads every matched collection, using several threads and, by default, temporary disk on the server (`startup.mode.copy.existing.allow.disk.use=true`); schedule it outside peak hours.

**Common failure modes.** The documented one is the invalid resume token: "ResumeToken not found ... Command failed with error 286 (ChangeStreamHistoryLost)", after the connector was paused, or the collection was idle, longer than the oplog window. The docs give two fixes: temporarily set `errors.tolerance=all` and write a change, or set a new `offset.partition.name`. Prevent it with heartbeats and an oplog window longer than your longest planned pause. Also: pointing the source at a standalone server (no change streams).

### MongoDB sink

**How it writes.** Records are converted to documents and written with MongoDB bulk writes. The default write model, `DefaultWriteModelStrategy`, uses `ReplaceOneDefaultStrategy`: replace the document with the same `_id`, inserting if missing (`upsert(true)`, `ReplaceOneDefaultStrategy.java`). Other strategies insert only, update, or delete by a business key (`writemodel.strategy`, `delete.writemodel.strategy`).

**Parallelism and `tasks.max`.** One task per `tasks.max` (`MongoSinkConnector.java` lines 66-72), capped in practice by input partitions.

**Delivery guarantee.** Pattern A only if the `_id` is stable. The default `document.id.strategy` is `BsonOidStrategy`, which generates a new ObjectId for every record, so with defaults a replayed record becomes a second document. For effectively-once writes, set an ID strategy that derives `_id` from the record, so the replace-by-`_id` rewrites the same document. The r3.1.3 code ships, among others, `ProvidedInKeyStrategy`, `ProvidedInValueStrategy`, `FullKeyStrategy`, `PartialKeyStrategy`, `PartialValueStrategy` and `KafkaMetaDataStrategy` in the package `com.mongodb.kafka.connect.sink.processor.id.strategy`; check the docs' ID strategy page for what each takes from the record before choosing.

| Setting | Default | When to change | Risk |
|---|---|---|---|
| `document.id.strategy` | `com.mongodb.kafka.connect.sink.processor.id.strategy.BsonOidStrategy` | Use a key- or value-based strategy | Default duplicates on replay |
| `writemodel.strategy` | `...DefaultWriteModelStrategy` (replace with upsert) | Insert-only for immutable events; update strategies for partial documents | Insert-only gives duplicate-key errors on replay with stable IDs |
| `delete.on.null.values` | false | True to make tombstones delete | False ignores deletes |
| `max.batch.size` | 0 (whole `put()` batch in one bulk write) | Set a cap for large documents | Very large bulk writes |
| `bulk.write.ordered` | true | False for throughput when order within a batch does not matter | Unordered writes continue past errors |
| `rate.limiting.every.n` / `rate.limiting.timeout` | 0 / 0 | Set to throttle writes to a busy cluster | Lower throughput |
| `mongo.errors.tolerance` | `none` | `data` or `all` with a DLQ | Hides bad records |

**Load on the database.** One client per task. Each `put()` becomes one or more bulk writes. Throttle with fewer tasks, `max.batch.size`, or the rate-limiting pair. Replace-with-upsert needs the `_id` index only, which always exists.

**Common failure modes.** Duplicates from the default ID strategy; time series collections that need `timeseries.timefield` to name a BSON DateTime field; tombstones ignored because `delete.on.null.values` is false.

## HTTP sink

**What it is for.** Calling an HTTP API with each record or with batches of records: webhooks, internal services, SaaS ingestion endpoints. Use it when no dedicated connector exists. Remember the API on the other end was probably not designed for replays.

| | Aiven HTTP sink v0.9.0 | Confluent HTTP sink |
|---|---|---|
| Licence | Apache-2.0 | Commercial, 30-day trial; needs a licence topic |
| Status | "We consider the connector stable despite the major version is currently 0" (`README.md`); last release 2025-02-26 | Supported by Confluent for versions at or above its minimum supported version |
| Methods | POST only | POST, PUT or PATCH (`request.method`, default POST) |
| URL | Fixed `http.url` | `http.api.url`, may include `${topic}`, `${key}` and record fields; "batching is disabled when using additional URL parameters" |
| Auth | `none`, `static` (an Authorization header), OAuth2 client credentials | Basic, OAuth2 client credentials, proxy auth, TLS |
| Batching | `batching.enabled` false; `batch.max.size` 500 when enabled | `batch.max.size` 1 |
| Retries | `max.retries` 1, `retry.backoff.ms` 3000, fixed wait; any status 400 or above, and I/O errors (`AbstractHttpSender.java`, `HttpResponseHandler.java`) | `max.retries` 5, `retry.backoff.ms` 3000 with exponential jitter, `retry.on.status.codes` `400-` |
| Timeout | `http.timeout` 30 seconds | `http.connect.timeout.ms` and `http.request.timeout.ms` 30000 |
| On final failure | Task fails, or with batching off and a DLQ configured, the record goes to the DLQ (`HttpSinkTask.java` lines 92-110) | `behavior.on.error` default `fail`; success and error responses can be written to reporter topics |

Confluent figures from its overview and configuration reference, read 2026-12-10.

**How it writes.** Aiven's sink sends synchronously inside `put()`: one request per record, or one request for the whole `put()` batch when batching is on. Retries sleep on the task thread. A null value fails the task with "Record value must not be null" (`HttpSinkTask.java`), so tombstones must be filtered by a transform first ([[09 - Connect Data Handling#Transforms and tombstones]]).

**Parallelism and `tasks.max`.** One task per `tasks.max`, capped by input partitions. Each task sends one request at a time (Aiven), so throughput per task is roughly `batch size / request latency`.

**Delivery guarantee.** At-least-once; both vendors say so. Whether a replay is harmless depends on the API: if it accepts an idempotency key or upserts by an ID taken from the record, you get pattern A; otherwise use pattern D, sending the Kafka coordinates or a business ID so the receiver can drop repeats. Neither connector can tell whether a request that timed out was applied.

**Load on the other system.** Requests per second ≈ records per second ÷ records per request, across all tasks. Limit with fewer tasks and larger batches. Neither documents a rate limiter, so protect the API with its own limits and expect HTTP 429 to be retried as an error.

**Common failure modes.** Tombstones; HTTP 4xx responses retried as if transient and then failing the task; batches larger than the API's body limit; OAuth2 tokens that need refreshing (Confluent: keep 401 in `retry.on.status.codes`, because "OAuth2 token refresh relies on a 401 UNAUTHORIZED response").

## S3 source

**What it is for.** Reading objects from S3 into topics: restoring data that an S3 sink wrote, or ingesting files that other systems drop into a bucket. File 13 covers the S3 sinks; this is the reverse direction.

| | Aiven S3 source (in `cloud-storage-connectors-for-apache-kafka` v3.4.5) | Confluent S3 source |
|---|---|---|
| Licence | Apache-2.0 | Commercial, 30-day trial |
| Variants | One connector, class `io.aiven.kafka.connect.s3.source.S3SourceConnector` | "Generalized" (any naming, JSON, Avro, Byte Array) and "Backup and Restore" (reads what the Confluent S3 sink wrote, back to the same partitions) |
| Formats | `input.format`: `avro`, `parquet`, `jsonl`, `bytes` (default `bytes`); `file.compression.type` `gzip`, `snappy`, `zstd`, `none` (default `none`) | Per variant |
| Delivery | At-least-once; the README describes duplicates after a fast restart ("Acked Records") | "At least once delivery ... the last few messages may be processed again" |
| Docs | Module `README.md` at v3.4.5 | Overview pages for each variant, read 2026-12-10 |

**How it reads (Aiven).** The task lists the bucket with `ListObjectsV2` using a start-after key, reads each new object, splits it into records with a transformer for the input format, and produces them. The source offset per object records how many records of it were sent, so a restart resumes inside a multi-record file (README "Acked Records"; `site/src/site/markdown/design/source.md`). Listing is lexicographic, so the README advises that objects "should be added in lexicographical order", for example with a date or offset at the start of the key. A slow upload that lands behind a later key can be missed; a ring buffer of recently seen keys (`ring.buffer.size`, default 1000) protects against this. `file.name.template` is mandatory ("If not set no objects will be processed") and its `{{topic}}` and `{{partition}}` placeholders can route each object to a topic and partition. Directory buckets are not supported.

**Parallelism and `tasks.max`.** Aiven always creates `tasks.max` tasks (`S3SourceConnector.java` line 63). Objects are divided between tasks by `distribution.type`: `object_hash` (default, a hash of the object key) or `partition` (by the `{{partition}}` value in the key). Every task lists the bucket, so more tasks mean more LIST calls.

**Delivery guarantee.** At-least-once. Neither connector declares exactly-once source support (Aiven: no `exactlyOnceSupport` override). For a restore, replayed records are duplicates in the topic; consumers must tolerate them (pattern D on the consuming side).

| Setting (Aiven) | Default | When to change | Risk |
|---|---|---|---|
| `aws.s3.bucket.name`, `aws.s3.prefix`, `aws.s3.region` | none, none, `us-east-1` | Always set the region | Wrong region causes redirects or failures |
| `file.name.template` | none (mandatory) | Must match the key layout | A loose pattern can match the wrong part of the key; the README shows `22-10-12/customer-topic-1-...` parsed as topic `22` |
| `topic` | none | Set when keys do not carry `{{topic}}` | n/a |
| `input.format` | `bytes` | Match the files | Wrong format fails or produces garbage |
| `ring.buffer.size` | 1000 | Raise if objects upload out of key order | Larger buffer, more memory |
| `max.poll.records` | 500 | Lower for large records | n/a |
| `distribution.type` | `object_hash` | `partition` to keep one partition's files in one task | n/a |
| `native.start.key` | none | To start after a given key (since 3.4.2) | Skips earlier objects |
| `aws.s3.backoff.*` | 100 ms base, 20000 ms max, 3 retries | Raise retries for throttling | n/a |

**Credentials.** Static keys, an STS role (`aws.sts.role.arn`, `aws.sts.role.session.name`), or, with both left blank, the AWS default provider chain (README "Authentication"), which picks up EKS Pod Identity or IRSA ([[11 - Running Connect#AWS credentials on EKS]]). Permissions: `s3:GetObject` and listing the bucket (the README says `s3:ListObjectsV2`; the IAM action that allows that API is `s3:ListBucket`, which the Confluent page lists as "ListBucket"). Confirm action names against the AWS Service Authorization Reference.

**Load on S3.** LIST requests from every task on every poll, plus one GET per object. Large numbers of small objects are slow and costly to read back; this is the other side of the small-files problem in [[13 - The S3 Sink in Depth]].

**Common failure modes.** Nothing read because `file.name.template` is unset or does not match; objects missed because they arrived out of key order; duplicate records after restarts; `Access Denied` from a missing list permission; compression mismatch with the sink that wrote the files (Aiven sink default `gzip`, source default `none`, README "Compression type"). Confluent's generalized variant "won't reload data" after a rename or a new version of an object, and keeps offsets per connector name, so "For a new bucket, you need to create a new connector with an unused name".

> [!warning] The Aiven README's example names the wrong class
> The README's sample configuration uses `connector.class=io.aiven.kafka.connect.s3.S3SourceConnector` and `input.type=jsonl`. The class in v3.4.5 is `io.aiven.kafka.connect.s3.source.S3SourceConnector` (as the README's own first lines say), and the format setting is `input.format`. Copying the sample gives a connector that cannot be created, or a format setting that is ignored. See [Where documentation and code differ](#where-documentation-and-code-differ).

## Apache Iceberg sink

**What it is for.** Writing topics into Apache Iceberg tables, an open table format over files in object storage (Parquet by default) with atomic commits, schema evolution and time travel. Choose it over an S3 sink when the data should land as query-ready tables for engines such as Trino, Spark or Athena, rather than as files you catalogue yourself.

**Licence and source.** Apache Iceberg 1.12.0, directory `kafka-connect` in `apache/iceberg`, Apache-2.0. Docs: `docs/docs/kafka-connect.md` at the tag (published as the Kafka Connect page of the Iceberg docs). The connector began at Tabular and was donated; the old repository says it is not maintained.

> [!question] Verify against current documentation
> The 1.12.0 docs describe only building the connector: "The connector zip archive is created as part of the Iceberg build", in two variants, with and without the Hive Metastore client. A search of Maven Central on 2026-12-10 showed the library JAR `org.apache.iceberg:iceberg-kafka-connect` but no runtime distribution. Check the Iceberg downloads page before planning your image build; if there is no published archive, build it in CI from the release tag and add it to your own Connect image ([[11 - Running Connect#Your own image]]).

### How it writes: workers and a coordinator

```mermaid
sequenceDiagram
  participant T as "Sink tasks (workers)"
  participant C as "Coordinator (inside the task that owns the first partition)"
  participant K as "Control topic control-iceberg"
  participant S as "Object storage"
  participant G as "Iceberg catalog"
  T->>S: "write data files continuously"
  C->>K: "StartCommit (every iceberg.control.commit.interval-ms)"
  K-->>T: "StartCommit"
  T->>K: "in one Kafka transaction: DataWritten (file list), DataComplete (offsets), and the sink group's consumer offsets"
  K-->>C: "responses from all partitions, or timeout"
  C->>G: "one append per table, with control offsets and commit ID in the snapshot summary"
  C->>K: "CommitComplete"
```

Every task writes records into data files under the table's location. Nothing is visible to readers yet. The docs call the design "Commit coordination for centralized Iceberg commits": one coordinator commits for all tasks. The coordinator runs inside whichever task holds the lowest topic partition of the connector's consumer group ("Committer {} contains the first partition {}, this task is the leader", `CommitterImpl.java`). Every `iceberg.control.commit.interval-ms` (default 300000, five minutes) it sends a StartCommit event on the control topic. Each task closes its files and replies, in one Kafka transaction, with the list of files, its consumed offsets, and a commit of those offsets for the sink consumer group (`Channel.java` lines 97-107: `beginTransaction`, `sendOffsetsToTransaction`, `commitTransaction`). The control topic is read with `isolation.level=read_committed` (`KafkaClientFactory.java`). When every partition has answered, or after `iceberg.control.commit.timeout-ms` (default 30000) with whatever has arrived (a "partial commit"), the coordinator commits one Iceberg snapshot per table. The snapshot summary records the control topic offsets under `kafka.connect.offsets.<control topic>.<group>`, and the commit is validated against them so the same files are not appended twice (`Coordinator.java` lines 105, 154-200, 309). The task's `preCommit()` returns nothing, "offset commit is handled by the worker" (`IcebergSinkTask.java` lines 100-104), so Connect's normal sink offset commit is not used.

### Delivery guarantee

The docs list "Exactly-once delivery semantics" and say: "The sink relies on KIP-447 for exactly-once semantics. This requires Kafka 2.5 or later." KIP-447 lets a transactional producer commit consumer offsets for a group it is not part of, as Kafka Streams does ([[18 - Stream Processing]]). In file 10's terms this is pattern C: the position is stored with the data, here as offsets in the Iceberg snapshot plus transactional offsets in Kafka.

What the claim depends on, from the design above (a **Rule of thumb** reading of the code; test it by killing a task in the middle of a commit in staging):

- Exactly-once covers rows in committed snapshots. Data files written by a task that crashes before replying are never committed; they become orphan files in storage until Iceberg's orphan-file cleanup removes them.
- The connector writes appends. The 1.12.0 docs and code describe no upsert or delete mode (the code uses an append writer, `data/PartitionedAppendWriter.java`); the Tabular README's "Row mutations (update/delete rows), upsert mode" line is not in the Apache docs. A replayed source event therefore becomes a second row unless the producer never duplicates. Exactly-once means each Kafka record is committed once, not that the table holds one row per business key.
- It needs transactions on the Kafka cluster, the control topic, and ACLs for transactional IDs (`iceberg.coordinator.transactional.prefix` sets their prefix) and the control consumer group ([[11 - Running Connect#Kafka ACLs Connect needs]]).

### Parallelism and `tasks.max`

One task per `tasks.max`, capped by input partitions. Every task writes its own files per table partition, so more tasks mean more, smaller files per commit.

### Settings that matter

| Setting | Default (docs) | When to change | Risk |
|---|---|---|---|
| `iceberg.tables` or `iceberg.tables.dynamic-enabled` with `iceberg.tables.route-field` | none / false | One of the two is required | Dynamic routing skips records for tables that do not exist |
| `iceberg.catalog.*` (`type`, `uri`, `catalog-impl`, `warehouse`, `io-impl`) | `iceberg.catalog` name `iceberg` | Always | The docs' Glue example uses `org.apache.iceberg.aws.glue.GlueCatalog` with `S3FileIO` |
| `iceberg.control.commit.interval-ms` | 300000 | Lower for fresher data, raise for fewer files | Each commit adds a snapshot and new files per task per partition |
| `iceberg.control.commit.timeout-ms` | 30000 | Raise if large tasks often miss the deadline | Partial commits leave late tasks' files for the next commit |
| `iceberg.control.commit.max-consecutive-failures` | 1 | Raise to tolerate catalog blips | At 1, a single failed commit terminates the coordinator and fails its task |
| `iceberg.control.topic` | `control-iceberg` | One per connector, or keep shared | Docs: created automatically only if the broker allows auto-creation; create it as a `KafkaTopic` |
| `iceberg.tables.auto-create-enabled` / `evolve-schema-enabled` | false / false | Enable evolution to add new fields | Auto-created tables get default partitioning unless `default-partition-by` is set |
| `iceberg.tables.default-id-columns` | none | Set identifier columns for tables you create | Does not turn writes into upserts (see above) |
| `iceberg.kafka.*` | worker client settings | Set if the control clients need different security settings | Control clients that cannot authenticate stop all commits |

Records must be structs or maps: "Messages should be converted to a struct or map using the appropriate Kafka Connect converter".

### Load on the other systems

The catalog sees one commit per table per interval; object storage sees one data file per task per table partition per interval. **Rule of thumb** arithmetic, worked in example 4: files per day ≈ tasks × partitions written per task × (86400 ÷ interval in seconds). Plan regular compaction of small files and snapshot expiry with an engine such as Spark or Trino; the connector does neither.

### Common failure modes

Coordinator terminated after one failed catalog commit (`max-consecutive-failures` 1), which fails the coordinator's task; missing control topic on a cluster without topic auto-creation; data visible only every five minutes, which surprises dashboard users; duplicate rows from replayed upstream events; many small files; ACL errors on transactional IDs.

## Connectors for testing only: FileStream and Datagen

### FileStream source and sink

**What they are.** The example connectors shipped with Kafka: `FileStreamSourceConnector` reads lines from a file (or standard input) into a topic; `FileStreamSinkConnector` writes records to a file (or standard output). Apache-2.0, module `connect/file` at 4.3.2.

**Are they on the plugin path in 4.3.2?** No. The JAR is in the distribution's `libs/` directory (`build.gradle`), but `bin/kafka-run-class.sh` leaves it off the classpath (its exclusion pattern includes `connect-file.*\.jar`), and `plugin.path` has no default. The user guide: these connectors "are not included by default to the `CLASSPATH` or the `plugin.path` of the Connect worker" (`docs/kafka-connect/user-guide.md` line 46). On Strimzi, `plugin.path` is `/opt/kafka/plugins` and the example adds them through `spec.build` with the Maven artifact `org.apache.kafka:connect-file` (`packaging/examples/connect/kafka-connect-build.yaml`).

**What the docs warn.** Strimzi: "The example connectors are not intended for use in a production environment" (`proc-deploying-kafkaconnector.adoc`). Kafka's developer guide calls them simple examples with "trivially structured data -- each line is just a string. Almost all practical connectors will need schemas" (`connector-development-guide.md`).

**How they behave.** The source makes one task ("Only one input stream makes sense", `FileStreamSourceConnector.taskConfigs`), reads up to `batch.size` lines per poll (default 2000), and stores the byte position as its source offset. It declares exactly-once support when `file` is set, because the file is only appended to (`exactlyOnceSupport`). The sink makes `tasks.max` identical tasks that all write to the same `file` path. On Kubernetes that path is inside each worker pod, so the output is spread over pods and lost when a pod is replaced.

### Datagen

**What it is.** `confluentinc/kafka-connect-datagen` v0.7.4, Apache-2.0, a source that generates random records from an Avro schema (a bundled `quickstart` such as `users`, or your own `schema.string` or `schema.filename`). README: "for generating mock data for testing and is not suitable for production scenarios"; Confluent docs: "This connector is not suitable for production use."

**How it behaves.** Every task generates independently: `taskConfigs` returns `tasks.max` configurations (`DatagenConnector.java` lines 64-72), and `iterations` is per task (default -1, unlimited). `max.interval` (default 500 ms) is the maximum pause between records, so one task makes at least about 2 records per second; raise `tasks.max` or lower `max.interval` for load tests. `kafka.topic` names the target topic.

**Where they are useful.** Checking a new Connect cluster end to end, testing converters, transforms and DLQ settings, and load-testing a sink connector with Datagen as the producer. Keep them out of production Connect images, so nobody can create them there.

## Comparison across connectors

Depth of this file follows how common each connector is; this table puts them side by side. "Pattern" refers to file 10's sink patterns A to D.

| Connector (project) | Licence | Direction | How it moves data | Tasks actually created | Guarantee by default | Best case, and its condition | Schema changes | Main load on the other system |
|---|---|---|---|---|---|---|---|---|
| JDBC source (Confluent, Aiven) | CCL / Apache-2.0 | Source | SQL query per table per `poll.interval.ms` | min(tables, `tasks.max`); 1 with `query` | At-least-once, and the mode can miss rows | Aiven declares exactly-once for `incrementing` and `timestamp+incrementing` | New columns appear in the output schema | Repeated queries; needs indexes |
| JDBC sink (Confluent, Aiven) | CCL / Apache-2.0 | Sink | Batched statements, one transaction per `put()` | `tasks.max` | At-least-once (duplicates with `insert`) | Pattern A with `insert.mode=upsert` and a primary key | `auto.evolve` adds columns, never drops or retypes | Connections, row locks |
| Debezium JDBC sink | Apache-2.0 | Sink | Batched statements from change events | `tasks.max` | At-least-once | Pattern A with `insert.mode=upsert` | `schema.evolution` `none`, `basic` or `validate-only` | As above ([[12 - Change Data Capture with Debezium]]) |
| Elasticsearch sink (Confluent) | CCL | Sink | Async bulk requests | `tasks.max` | At-least-once | Pattern A with external versions: docs say "exactly-once, in-order results per key" for inserts with `key.ignore=false` | Mapping inferred once; later changes by dynamic mapping | `tasks × max.in.flight.requests` bulk requests |
| OpenSearch sink (Aiven) | Apache-2.0 | Sink | Async bulk requests | `tasks.max` | At-least-once | Pattern A, external versions for record-key IDs (code) | As Elasticsearch | As Elasticsearch |
| MongoDB source | Apache-2.0 | Source | One change stream | 1 | At-least-once | Not declared | Change events carry documents as they are | Change stream on the oplog; `copy_existing` scan |
| MongoDB sink | Apache-2.0 | Sink | Bulk writes, replace with upsert by `_id` | `tasks.max` | At-least-once with duplicates (new ObjectId per record) | Pattern A with a key- or value-based `document.id.strategy` | Documents are schemaless | Bulk writes; optional rate limit |
| HTTP sink (Aiven) | Apache-2.0 | Sink | Synchronous POST per record or per batch | `tasks.max` | At-least-once | Pattern A or D, only if the API is idempotent or deduplicates | n/a (body is the record) | Request rate = records ÷ batch size |
| HTTP sink (Confluent) | Commercial | Sink | POST, PUT or PATCH, batched | `tasks.max` | At-least-once | As above | n/a | As above |
| S3 source (Aiven) | Apache-2.0 | Source | LIST then GET, split objects into records | `tasks.max` | At-least-once | Not declared | Read per object from Avro or Parquet schema | LIST per task per poll, GET per object |
| S3 source (Confluent) | Commercial | Source | Two variants (generalized, backup and restore) | `tasks.max` | At-least-once | Not stated | Per format | As above |
| Iceberg sink (Apache) | Apache-2.0 | Sink | Data files plus a central commit every 5 minutes | `tasks.max` | Docs claim exactly-once | Pattern C: offsets in snapshot plus Kafka transactions; appends only | `evolve-schema-enabled` adds fields | Catalog commits; small files |
| FileStream source and sink (Kafka) | Apache-2.0 | Both | Lines of a local file | Source 1; sink `tasks.max` | Source declares exactly-once with a file; sink at-least-once | Tests only | None (strings) | Local disk of one pod |
| Datagen (Confluent) | Apache-2.0 | Source | Random records from an Avro schema | `tasks.max`, each generating | n/a (test data) | Tests only | Fixed by the schema | Your Kafka cluster |

## Evaluating a connector you have not met before

The team will meet connectors not listed here. Work through these questions before installing one; each takes minutes with the repository open. File 10 has a companion checklist for sink internals ([[10 - Connect Delivery Guarantees#A checklist for judging a sink connector]]).

| Question | Where to look | Good sign | Warning sign |
|---|---|---|---|
| 1. Licence | `LICENSE` in the repository at the release tag; the vendor's licence section | Apache-2.0, MIT or another open-source licence; or a licence your legal team has already approved | Trial period, licence key, licence topic settings (`confluent.topic.*`), or no `LICENSE` file at all |
| 2. Maintenance | Release list and dates; open issues; supported Kafka and Java versions; who publishes it | A release in the last year; built against a recent Connect API; publisher is the system's vendor or an active project | Last release years ago, or a README saying the code moved (as the Tabular Iceberg repository does) |
| 3. Guarantees | The docs' "delivery" or "features" section; for sources, `exactlyOnceSupport()` in the connector class; for sinks, whether `put()` buffers and whether `preCommit()` or `flush()` waits for durable writes | A stated guarantee with its conditions, and a pattern (A to D) you can identify in code | "Exactly-once" with no conditions, or a sink that buffers without overriding `preCommit()` or `flush()` |
| 4. Schema changes | Docs on "schema evolution", "auto create", "mapping"; what the connector does when a field is added, removed or retyped | Documented behaviour for add, remove and retype, and a setting to turn evolution off | Silent type coercion, or failure on any new field with no setting |
| 5. Restart behaviour | What the source offset contains, what happens if it points to data that no longer exists (an expired resume token, a deleted file), and what a sink replay does to the destination | Documented recovery steps, such as MongoDB's invalid resume token page | Offsets that depend on wall-clock time, or no documented way to reset |
| 6. Parallelism | `taskConfigs()` in the connector class | Clear statement of what `tasks.max` does | A source that always makes one task without saying so |
| 7. Load and limits | Settings for batch size, concurrency, rate limits, timeouts and retries | Bounded retries with backoff, a concurrency cap | Unbounded retries on the task thread, or no timeouts |
| 8. Credentials and secrets | Auth settings; support for the AWS default credential chain; `Password`-typed settings | Supports config providers ([[09 - Connect Data Handling#Config providers and secrets]]) and the default chain on EKS | Credentials only in the connection URL |
| 9. Packaging | Release assets; plugin layout; `META-INF/services` manifests | A ZIP or TAR on the release page that `spec.build` can download, with ServiceLoader manifests ([[08 - Connect Architecture#Plugin discovery]]) | Build from source only, or bundled `kafka-clients` |

A useful habit: write the answers in a short table in your platform repository next to the connector's `KafkaConnector` resource, with the tag you checked. When the connector is upgraded, re-check rows 1, 3 and 4.

## Worked examples

### 1. One Connect image with several Apache-licensed plugins

> [!info] Illustrative. Built from the `KafkaConnect` CRD in Strimzi 1.3.1 (`041-Crd-kafkaconnect.yaml`, `spec.build.plugins[].artifacts[]` types `zip`, `tgz`, `maven`), the release assets listed on each project's GitHub release page (read 2026-12-10), and the Kafka cluster `events` from [[08 - Connect Architecture]]. TLS, authentication, resources and the registry secret are left out; a production-shaped resource is in [[11 - Running Connect#1. A production-shaped Connect cluster on EKS]].

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnect
metadata:
  name: data-connect
  namespace: kafka
  annotations:
    strimzi.io/use-connector-resources: "true"
spec:
  version: 4.3.2
  replicas: 3
  bootstrapServers: events-kafka-bootstrap:9092
  groupId: data-connect-workers
  configStorageTopic: data-connect-configs
  offsetStorageTopic: data-connect-offsets
  statusStorageTopic: data-connect-status
  build:
    output:
      type: docker
      image: registry.example.com/platform/data-connect:2026-12-10
    plugins:
      - name: aiven-jdbc
        artifacts:
          - type: zip
            url: https://github.com/Aiven-Open/jdbc-connector-for-apache-kafka/releases/download/v6.13.0/jdbc-connector-for-apache-kafka-6.13.0.zip
      - name: aiven-opensearch
        artifacts:
          - type: zip
            url: https://github.com/Aiven-Open/opensearch-connector-for-apache-kafka/releases/download/v4.1.0/opensearch-connector-for-apache-kafka-4.1.0.zip
      - name: mongodb
        artifacts:
          - type: zip
            url: https://github.com/mongodb/mongo-kafka/releases/download/r3.1.3/mongodb-kafka-connect-mongodb-3.1.3.zip
```

What to notice:

- Each `plugins` entry becomes its own directory under `/opt/kafka/plugins`, so each connector gets its own class loader ([[08 - Connect Architecture#The plugin path]]).
- Add `sha512sum` to every artifact. Strimzi checks the download against it; the values are left out here because they must come from the files you actually reviewed.
- The Aiven JDBC v6.13.0 build declares runtime dependencies on JDBC drivers, among them `org.postgresql:postgresql:42.7.8` and `com.mysql:mysql-connector-j:8.4.0` (`build.gradle.kts` lines 164-170). Check the unpacked archive for the driver you need before adding another copy; two different driver versions in one plugin directory are a classic `NoSuchMethodError`.
- The Confluent JDBC and Elasticsearch connectors are not here: their licence is the Confluent Community License, and the decision to use them belongs with whoever approves licences. If approved, they are added the same way.
- FileStream and Datagen are deliberately absent from the production image.

### 2. How much query load does a JDBC source put on a database?

> [!info] Illustrative. Built from the poll loop in `TableQuerierProcessor.java` (Confluent v10.9.10) and the defaults in the Confluent configuration reference. Table counts and query times are assumptions.

A connector reads 60 tables with `mode=timestamp+incrementing`, `tasks.max=4`, `poll.interval.ms=5000`.

- Tasks: min(60, 4) = 4, so 15 tables per task, and 4 database connections.
- Each task queries its tables one after another, each table at most once per 5 s. If every query takes 50 ms, one pass over 15 tables takes 15 × 0.05 = 0.75 s, well inside 5 s. Each table is queried every 5 s, so the database sees 60 ÷ 5 = 12 queries per second.
- If the index on `updated_at` is dropped and each query becomes a 2 s scan, one pass takes 15 × 2 = 30 s. Each table is now queried every 30 s instead of 5 s (latency rises six-fold), and the database runs 4 full scans at all times, one per task.
- Lowering `poll.interval.ms` to 1000 with healthy 50 ms queries gives 60 ÷ 1 = 60 queries per second for the same data.

The lesson: the load is tables ÷ interval queries per second when queries are fast, and up to `tasks.max` concurrent queries when they are slow. Indexes matter more than any connector setting.

### 3. How hard does an OpenSearch sink push the cluster?

> [!info] Illustrative. Built from the Aiven OpenSearch v4.1.0 defaults (`batch.size` 2000, `max.in.flight.requests` 5) and the Confluent docs' description of bulk concurrency. Record sizes and rates are assumptions.

Topic `orders` has 12 partitions; records average 1 KB; the sink has `tasks.max=6`.

- Maximum concurrent bulk requests: 6 tasks × 5 in flight = 30.
- Maximum size of one request: 2000 records × 1 KB ≈ 2 MB. Records in flight at once: 30 × 2000 = 60000, about 60 MB.
- Buffered records per task are capped at `max.buffered.records` 20000, about 20 MB per task, 120 MB across 6 tasks, all in worker heap ([[11 - Running Connect#Sizing workers]]).

If the cluster starts rejecting with HTTP 429, first halve concurrency (`max.in.flight.requests=2`: 12 concurrent requests) before reducing tasks, because tasks also bound consumer parallelism.

### 4. How many files does the Iceberg sink create?

> [!info] Illustrative. Built from the commit cycle in the Iceberg 1.12.0 docs and `Coordinator.java`. Partition counts are assumptions; the real number depends on the table's partition spec and Iceberg's target file size.

Connector `events-sink`, `tasks.max=4`, table partitioned by `hours(ts)`, default commit interval 300000 ms.

- Commits per day: 86400 ÷ 300 = 288 snapshots.
- In a typical interval each task holds records for 1 or 2 hourly partitions; assume 1.5 on average. Files per commit ≈ 4 × 1.5 = 6. Files per day ≈ 288 × 6 = 1728 data files, roughly 72 per hourly partition.
- With `commit.interval-ms=60000`: 1440 commits, about 8640 files per day. With 900000 (15 min): 96 commits, about 576 files.

The trade is freshness against file count. Whatever you choose, schedule compaction and snapshot expiry; the connector does not run them.

### 5. A JDBC sink that survives replays

> [!info] Illustrative. Built from the Aiven JDBC sink options (`docs/sink-connector-config-options.rst`, v6.13.0) and the `KafkaConnector` CRD in Strimzi 1.3.1 (`047-Crd-kafkaconnector.yaml`). The database, topic and secret names are placeholders; the credentials use the directory config provider pattern (a Secret mounted at `/mnt/analytics-db`) from [[09 - Connect Data Handling#5. Secrets from a Kubernetes Secret on Strimzi]].

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnector
metadata:
  name: customers-to-postgres
  namespace: kafka
  labels:
    strimzi.io/cluster: data-connect
spec:
  class: io.aiven.connect.jdbc.JdbcSinkConnector
  tasksMax: 6
  config:
    topics: customers
    connection.url: jdbc:postgresql://db.example.com:5432/analytics
    connection.user: ${dir:/mnt/analytics-db:username}
    connection.password: ${dir:/mnt/analytics-db:password}
    insert.mode: upsert
    pk.mode: record_key
    pk.fields: customer_id
    delete.enabled: true
    auto.create: false
    auto.evolve: false
    batch.size: 500
    max.retries: 10
    retry.backoff.ms: 3000
    errors.tolerance: none
```

The same in properties form:

```properties
connector.class=io.aiven.connect.jdbc.JdbcSinkConnector
tasks.max=6
topics=customers
connection.url=jdbc:postgresql://db.example.com:5432/analytics
insert.mode=upsert
pk.mode=record_key
pk.fields=customer_id
delete.enabled=true
auto.create=false
auto.evolve=false
batch.size=500
```

Why each line:

- `upsert` with `pk.mode=record_key`: a replay rewrites the same row (pattern A), and `delete.enabled=true` turns tombstones into deletes, which requires `record_key`.
- `tasksMax: 6` assumes `customers` has at least 6 partitions; more tasks than partitions would sit idle.
- `batch.size: 500` matches the consumer's default `max.poll.records` of 500, so the setting means what it says; a larger value needs `consumer.override.max.poll.records` and an override policy that allows it ([[11 - Running Connect#Client overrides and the override policy]]).
- `auto.create` and `auto.evolve` are off: the table and its primary key are created by a reviewed migration.
- `max.retries` 10 with 3000 ms backoff rides out about 30 s of database unavailability before the task fails.

## Recommended starting points

| Choice or setting | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Connector project | n/a | Apache-licensed project where one exists and fits; vendor connector when the system's vendor publishes one (MongoDB) | **Rule of thumb**: licence class from each `LICENSE`; fewer approvals and no licence topic | When a licensed connector has a feature you need and the licence is approved | Licence obligations discovered after rollout |
| JDBC source `mode` | none | `timestamp+incrementing` for mutable tables, `incrementing` for append-only | **Documented**: "most robust and accurate mode" | Use Debezium when deletes or every update matter | Missed rows in the weaker modes |
| JDBC source `timestamp.delay.interval.ms` | 0 | Longer than the longest write transaction on the table, for example 5000 | **Documented** purpose; value is a **Rule of thumb**: measure the longest transaction in the database's statistics | Raise if late-committing rows are missed | Adds that much latency |
| JDBC source `table.whitelist`, `schema.pattern` | all tables, null | Explicit list and schema | **Documented** timeout warning for `schema.pattern` | Never leave unset in production | Copies unexpected tables; metadata timeouts |
| JDBC sink `insert.mode` and `pk.mode` | `insert`, `none` | `upsert`, `record_key` | **Documented**: "The upsert mode is highly recommended" | `insert` only for append-only data you can deduplicate later | Duplicates or constraint failures on replay |
| JDBC sink `auto.create`, `auto.evolve` | false, false | Keep false in production | **Documented**: review auto-created types with your DBA | Development only | Inefficient column types; DDL under load |
| Search sink document IDs | `key.ignore=false` | Keep, with keyed topics | **Documented** (Confluent delivery guarantees) | `key.ignore=true` for keyless event streams | Duplicates with generated IDs |
| Search sink `max.in.flight.requests` | 5 | 5, or 1 with upserts | **Documented** ordering rule | Lower when the cluster returns 429 | Reordered upserts |
| Aiven OpenSearch `flush.timeout.ms` | 10000 | 60000 | **Rule of thumb**: the Confluent equivalent defaults to 180000; a 10 s timeout fails tasks during short cluster stalls. Test by watching flush times in the worker log during a cluster rolling restart | Raise further if tasks fail on flush during maintenance | Longer before a real hang fails the task |
| MongoDB source `heartbeat.interval.ms` | 0 | 60000 for rarely changing collections | **Documented** prevention for invalid resume tokens | Keep 0 only for busy collections | Resume token falls off the oplog |
| MongoDB sink `document.id.strategy` | `BsonOidStrategy` | A strategy based on the record key | **Rule of thumb** from the code: default generates a new `_id` per record | Keep the default only for insert-once event logs with downstream deduplication | Duplicates on replay |
| HTTP sink batching | Aiven off; Confluent `batch.max.size` 1 | Enable batching if the API accepts arrays or newline-separated bodies | **Rule of thumb**: request count drops by the batch size; test against the API's body size limit | Keep per-record for APIs that take one object | A rejected batch fails or DLQs all its records |
| Iceberg `commit.interval-ms` | 300000 | Keep, unless consumers need fresher data | **Documented** default; trade-off from worked example 4 | Lower for freshness, raise for fewer files | Small files and snapshot growth |
| Iceberg `commit.max-consecutive-failures` | 1 | 3 | **Rule of thumb**: a single catalog timeout should not fail the task; test by blocking the catalog for one interval in staging | Keep 1 if you prefer fast failure and alerting | Later failure means data stays invisible longer |
| `tasks.max` for any sink | 1 | Up to the input partitions, sized against the other system's capacity | **Documented** consumer group rule ([[08 - Connect Architecture]]) | Raise with partitions | Load on the other system multiplies |
| FileStream and Datagen | n/a | Test clusters only | **Documented**: "not intended for use in a production environment", "not suitable for production use" | Never in production images | Data on pod-local disk; uncontrolled test data |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| JDBC source misses some updated rows | `mode=timestamp` with duplicate timestamps, or `incrementing` on a mutable table, or `timestamp.delay.interval.ms=0` with long transactions | Switch to `timestamp+incrementing`, add a delay, or move to Debezium |
| JDBC source misses deletes | Query-based capture cannot see deletes | Soft deletes in the table, or Debezium |
| JDBC source puts heavy load on the database | Missing index on tracking columns, too many tables per interval, `bulk` mode | Index, raise `poll.interval.ms`, list fewer tables, read from a replica |
| JDBC source fails at start on a large database | `schema.pattern` null, metadata read times out | Set `schema.pattern` and an explicit table list |
| JDBC source restarts all tasks every minute or so | Table list changes each `table.poll.interval.ms` (for example temporary tables) | Use an explicit `table.whitelist` |
| JDBC sink duplicate rows after a restart | `insert.mode=insert` | `upsert` with a primary key |
| JDBC sink task fails on a tombstone | `delete.enabled=false` | Enable deletes with `pk.mode=record_key`, or drop tombstones with a transform |
| JDBC sink SQL syntax error after an upgrade, on MySQL | Dotted topic name split into catalog, schema and table (Confluent 10.7.7 and later) | `table.name.format="${topic}"` |
| Search sink stops updating documents after a replay | External version (offset) lower than the stored one | New index or delete before replay |
| Confluent Elasticsearch sink fails validation | Target is OpenSearch, or a proxy strips `X-Elastic-Product` | Aiven OpenSearch sink; fix the proxy |
| Search sink task fails with per-document 429 | Cluster overloaded; per-document rejections are not retried | Reduce `tasks.max` and `max.in.flight.requests`; scale the cluster |
| MongoDB source fails with `ChangeStreamHistoryLost` | Resume token aged out of the oplog | Docs' recovery steps; enable heartbeats |
| MongoDB sink has duplicate documents | Default `BsonOidStrategy` | Key-based ID strategy |
| HTTP sink fails on the first 4xx | Every status of 400 and above is treated as an error and retried, then the task fails | Fix the request; use a DLQ (Aiven: per-record mode only) |
| S3 source reads nothing | `file.name.template` missing or not matching keys | Set a template that matches the key layout |
| S3 source misses objects | Objects uploaded out of lexicographic key order | Key objects by time or offset; raise `ring.buffer.size` |
| Iceberg data appears only every five minutes | Commit interval 300000 | Expected; lower the interval if needed |
| Iceberg sink task failed, log says the coordinator terminated | One failed catalog commit with `max-consecutive-failures=1` | Fix catalog access; raise the limit; restart the task |
| Iceberg sink: many tiny files | Short interval, many tasks, fine partitioning | Longer interval, compaction job |
| FileStream sink output scattered or lost | Each task writes its own pod's local file | Use a real sink; FileStream is for tests |

## Debugging

### Evidence to collect first

1. The connector's status, per-task `worker_id` and trace ([[08 - Connect Architecture#5. Reading a status response]]).
2. The connector's configuration as stored (`GET /connectors/{name}/config`), to see the real `mode`, ID strategy, `insert.mode` or `document.id.strategy`, not what you think was applied.
3. The plugin version on the workers: `GET /connector-plugins` shows the `version` of each class.
4. The other system's view: slow query log and the `pg_stat_statements` view (PostgreSQL) or equivalent for JDBC; the search cluster's bulk thread pool rejections; the MongoDB oplog window; the catalog's snapshot list for Iceberg; the API's access log for HTTP.
5. For sinks, the consumer group lag of `connect-<connector>` ([[03 - Consumers and Groups]]). For the Iceberg sink, lag on the sink group moves only at each commit, every `commit.interval-ms`.
6. Worker logs for the lines below.

### Log lines that map to this file

| Log text | Connector, class | Meaning |
|---|---|---|
| `The connector has not been able to read the list of tables from the database yet.` | Confluent JDBC source, `JdbcSourceConnector` | Startup metadata read has not finished; one idle task runs meanwhile |
| `No tables were found so there's no work to be done.` | Confluent JDBC source | Whitelist or patterns match nothing |
| `Write of {} records failed, remainingRetries={}` | Confluent JDBC sink, `JdbcSinkTask` | A batch failed; the task will back off `retry.backoff.ms` and retry |
| `Error during write operation. Attempting rollback.` | Confluent JDBC sink, `JdbcDbWriter` | The `put()` transaction is rolled back |
| `Sending failed and no retries remain, stopping` | Aiven HTTP sink, `AbstractHttpSender` | All retries used; the task fails unless the record goes to a DLQ |
| `Record value must not be null` | Aiven HTTP sink, `HttpSinkTask` | A tombstone reached the sink |
| `Committer {} contains the first partition {}, this task is the leader` | Iceberg sink, `CommitterImpl` | This task runs the coordinator |
| `Coordinator {} completed commit {}, committed to {} table(s), valid-through {}` | Iceberg sink, `Coordinator` | A successful commit; data is now visible |
| `Commit {} failed for task {} ({} consecutive failures, terminating)` | Iceberg sink, `Coordinator` | The coordinator gave up; the leader task will fail with `Coordinator unexpectedly terminated on committer ...` |
| `ResumeToken not found ... (ChangeStreamHistoryLost)` | MongoDB source (from its troubleshooting page) | Resume token no longer in the oplog |
| `Starting file source connector reading from {}` | Kafka FileStream source | Shows the file, or "standard input" |

Log texts are from the code at the tags in [Versions checked](#versions-checked), except the MongoDB line, which is quoted from MongoDB's troubleshooting page.

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Confluent JDBC source `batch.max.rows` default | 100 (Confluent "Configuration Reference for JDBC Source Connector", read 2026-12-10) | `BATCH_MAX_ROWS_DEFAULT = 1000` (`src/main/java/io/confluent/connect/jdbc/source/JdbcSourceConnectorConfig.java` line 121, v10.9.10) | Set the value explicitly. This file follows the docs in its tables. Aiven's docs and code both say 100. |
| Confluent JDBC source parallelism | Feature list: "Supports one task ... The JDBC Source connector can read one or more tables from a single task. In query mode, the connector supports running only one task." (Confluent JDBC source overview) | Tables are split into min(tables, `tasks.max`) tasks; one task only with `query` (`JdbcSourceConnector.java` lines 170-231) | Raising `tasks.max` does spread tables across tasks and connections; it does not split one table. |
| Aiven S3 source class and format setting | Sample configuration: `connector.class=io.aiven.kafka.connect.s3.S3SourceConnector`, `input.type=jsonl` (`s3-source-connector/README.md` lines 266 and 276, v3.4.5) | Class `io.aiven.kafka.connect.s3.source.S3SourceConnector` (`S3SourceConnector.java` lines 17 and 41); format key `input.format` (`commons/.../config/TransformerFragment.java` line 37) | Use the class and key from the code, which the README's opening line and its parameter list also give. The sample as written does not create a working connector. |
| Aiven S3 source buffer setting | `aws.s3.fetch.buffer.size`, default 1000 (README, lines 240 and 307) | Deprecated, mapped to `ring.buffer.size` with a deprecation log (`s3-commons/.../S3ConfigFragment.java` lines 129-131 and 246-252; `commons/.../SourceConfigFragment.java`) | Use `ring.buffer.size`; the old name still works for now. |
| Iceberg control group prefix | `iceberg.control.group-id-prefix` "default is `cg-control`" (`docs/docs/kafka-connect.md`, 1.12.0) | `DEFAULT_CONTROL_GROUP_PREFIX = "cg-control-"` (`kafka-connect/kafka-connect/src/main/java/org/apache/iceberg/connect/IcebergSinkConfig.java` line 100) | Consumer group ACL prefixes should be `cg-control-`, with the dash. |
| FileStream JAR name | `connect-file-4.3.0.jar` (`docs/kafka-connect/user-guide.md` line 46; `docs/getting-started/quickstart.md` lines 150-155) | The 4.3.2 build names it after `version=4.3.2` (`gradle.properties` line 17), so the file is `libs/connect-file-4.3.2.jar` | Following the quickstart literally on 4.3.2 points `plugin.path` at a file that does not exist, and the FileStream classes are not found. |

## Checklist

- [ ] Each connector in use has a recorded licence, publisher, release tag and the date it was checked.
- [ ] Licences other than Apache-2.0 or MIT have been approved by whoever approves licences, including any licence topic they need.
- [ ] Every sink's delivery pattern (A to D) is written down, with the settings it depends on (`insert.mode=upsert`, `key.ignore=false`, an ID strategy, the Iceberg commit cycle).
- [ ] JDBC sources use `timestamp+incrementing` or `incrementing` deliberately, list tables explicitly, set `schema.pattern`, and have indexes on tracking columns.
- [ ] Tables that need deletes or every update are captured with Debezium, not the JDBC source.
- [ ] JDBC sinks use `upsert` with a primary key, and tables are created by migrations, not `auto.create`.
- [ ] Search sinks use the right product's connector, keyed IDs, and a reviewed index template; replays go to a new index.
- [ ] MongoDB sources have heartbeats on quiet collections and an oplog window longer than the longest planned pause; MongoDB sinks use a stable `_id`.
- [ ] HTTP sinks target idempotent APIs or send an ID the receiver deduplicates on; tombstones are filtered.
- [ ] S3 sources have a matching `file.name.template` and keys that sort in arrival order.
- [ ] Iceberg sinks have a pre-created control topic, ACLs for transactional IDs and the `cg-control-` group, and a compaction and snapshot-expiry job.
- [ ] `tasks.max` for each connector has been checked against both input partitions and the other system's capacity.
- [ ] FileStream and Datagen exist only in test images.

## Sources

Connector repositories, cloned at the tags in [Versions checked](#versions-checked) into the work folder:

- Confluent `kafka-connect-jdbc` v10.9.10: `LICENSE`; `src/main/java/io/confluent/connect/jdbc/JdbcSourceConnector.java`; `source/JdbcSourceConnectorConfig.java`, `source/TimestampIncrementingCriteria.java`, `source/TableQuerierProcessor.java`; `sink/JdbcSinkConfig.java`, `sink/JdbcSinkTask.java`, `sink/JdbcDbWriter.java`; `dialect/`.
- Aiven `jdbc-connector-for-apache-kafka` v6.13.0: `README.md`, `LICENSE`, `build.gradle.kts`, `docs/source-connector.md`, `docs/sink-connector.md`, `docs/*-config-options.rst`, `src/main/java/io/aiven/connect/jdbc/JdbcSourceConnector.java`.
- Confluent `kafka-connect-elasticsearch` v16.0.1: `LICENSE`, `ElasticsearchSinkConnectorConfig.java`, `ElasticsearchSinkTask.java`, `AsyncOffsetTracker.java`.
- Aiven `opensearch-connector-for-apache-kafka` v4.1.0: `README.md`, `LICENSE`, `docs/opensearch-sink-connector-config-options.rst`, `OpenSearchSinkConnectorConfig.java`, `OpenSearchSinkTask.java`, `request/BulkOperationBuilder.java`, `sig4/OpenSearchSigV4ConfigDefContributor.java`; release notes for v3.2.0, v4.0.0 and v4.1.0 from the GitHub releases API, read 2026-12-10.
- Aiven `cloud-storage-connectors-for-apache-kafka` v3.4.5: `s3-source-connector/README.md`, `S3SourceConnector.java`, `commons/.../SourceConfigFragment.java`, `commons/.../DistributionType.java`, `s3-commons/.../S3ConfigFragment.java`, `site/src/site/markdown/design/source.md`.
- Aiven `http-connector-for-apache-kafka` v0.9.0: `README.md`, `docs/sink-connector-config-options.rst`, `HttpSinkTask.java`, `config/HttpSinkConfig.java`, `sender/AbstractHttpSender.java`, `sender/HttpResponseHandler.java`.
- MongoDB `mongo-kafka` r3.1.3: `LICENSE.txt`, `MongoSourceConnector.java`, `MongoSinkConnector.java`, `source/MongoSourceConfig.java`, `sink/MongoSinkTopicConfig.java`, `sink/writemodel/strategy/`, `sink/processor/id/strategy/`.
- Apache Iceberg apache-iceberg-1.12.0: `docs/docs/kafka-connect.md`; `kafka-connect/kafka-connect/src/main/java/org/apache/iceberg/connect/` (`IcebergSinkTask.java`, `IcebergSinkConfig.java`, `channel/CommitterImpl.java`, `channel/Coordinator.java`, `channel/Channel.java`, `channel/KafkaClientFactory.java`, `data/RecordUtils.java`, `data/PartitionedAppendWriter.java`).
- Confluent `kafka-connect-datagen` v0.7.4: `README.md`, `LICENSE`, `DatagenConnector.java`, `DatagenTask.java`.
- `databricks/iceberg-kafka-connect` `README.md` (main branch) and GitHub repository metadata, read 2026-12-10.

Vendor documentation, read 2026-12-10:

- Confluent: JDBC Source Connector overview and configuration reference; JDBC Sink Connector overview and configuration reference; Elasticsearch Service Sink Connector overview and configuration reference; HTTP Sink Connector overview and configuration reference; Amazon S3 Source Connector index, Generalized and Backup and Restore overviews; Datagen Source Connector (all under docs.confluent.io/kafka-connectors/).
- MongoDB Kafka Connector docs (mongodb.com/docs/kafka-connector/current/): overview, Compatibility, Change Streams, All Source Connector Configuration Properties, Startup Properties, All Sink Connector Configuration Properties, Invalid Resume Token.
- Maven Central search for `org.apache.iceberg` Kafka Connect artifacts and `org.mongodb.kafka:mongo-kafka-connect`.

Pinned sources (the GitHub repositories at the pinned tags):

- Kafka 4.3.2: `docs/kafka-connect/user-guide.md` (plugin path, exactly-once support), `docs/kafka-connect/connector-development-guide.md`, `docs/getting-started/quickstart.md`, `build.gradle`, `bin/kafka-run-class.sh` line 36, `gradle.properties`, `connect/file/src/main/java/org/apache/kafka/connect/file/`, `connect/api/.../source/SourceConnector.java`, `connect/runtime/.../SourceConnectorConfig.java`.
- Strimzi 1.3.1: `packaging/install/cluster-operator/041-Crd-kafkaconnect.yaml`, `047-Crd-kafkaconnector.yaml`, `packaging/examples/connect/kafka-connect-build.yaml`, `documentation/modules/deploying/proc-deploying-kafkaconnector.adoc`, `docker-images/base/Dockerfile`.
- Debezium 3.7.1.Final: `documentation/modules/ROOT/pages/connectors/jdbc.adoc`.

## Self-check questions

1. A table's rows are updated several times an hour and consumers need deletes. Which source connector type fits, and why not the JDBC source?
2. A JDBC source reads 3 tables with `tasks.max=8`. How many tasks run, and can one large table be split?
3. Which JDBC sink settings make a replay harmless, and which file 10 pattern is that?
4. An Elasticsearch sink with `key.ignore=false` was reset to the start of its topic to rebuild an index in place. Why did nothing change in the index?
5. Why does a MongoDB sink with default settings create duplicates on replay, and what fixes it?
6. The Iceberg sink claims exactly-once. Name two things that claim does not cover.
7. Your team wants FileStream for a production log-shipping job on Strimzi. What do the docs say, and what would happen to the output?
8. Name five questions to answer before installing a connector you have not used before.

> [!success]- Answers
> 1. Log-based CDC (Debezium, [[12 - Change Data Capture with Debezium]]). The JDBC source runs queries, so it never sees deletes and collapses several updates between polls into one row.
> 2. Three: the connector creates min(tables, `tasks.max`) tasks. A table is never split across tasks.
> 3. `insert.mode=upsert` with `pk.mode` (`record_key` if deletes are needed, with `delete.enabled=true`) and `pk.fields`. That is pattern A, idempotent write by key.
> 4. The sink sends the Kafka offset as an external version. The documents already in the index carry the same or higher versions, so the rewrites are rejected as version conflicts, which the Confluent sink treats as expected and skips. Write to a new index, or delete the index before the replay.
> 5. The default `document.id.strategy` (`BsonOidStrategy`) gives every record a new `_id`, so the replace-by-`_id` never finds the earlier copy. Use a strategy that takes the `_id` from the record key or value.
> 6. Any two of: duplicates already present in the input topic (it writes appends, with no upsert mode in the 1.12.0 docs); data files written but not committed before a crash (orphans in storage); freshness, since data is visible only after each commit; it depends on Kafka transactions and the right ACLs.
> 7. Strimzi: "The example connectors are not intended for use in a production environment". The sink tasks write to a file inside each worker pod, so output is split across pods and lost when a pod is replaced. They are not even on the plugin path by default in 4.3.2.
> 8. Licence; maintenance and supported versions; delivery guarantee and its conditions (the pattern); behaviour on schema changes; restart and reset behaviour. Also parallelism, load limits, credentials and packaging.

**Next:** [[15 - Connect Troubleshooting]]
