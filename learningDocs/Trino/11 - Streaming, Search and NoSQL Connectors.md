#trino #connectors #performance

# Streaming, Search and NoSQL Connectors

> [!abstract] What you will learn
> - How Kafka, Elasticsearch, OpenSearch, MongoDB and Cassandra data becomes tables, and where each schema comes from.
> - How each connector creates splits, and how to calculate how many you get.
> - Which filters, columns, limits and aggregations each source can handle, and what is read in full.
> - How the Elasticsearch and OpenSearch connectors differ in Trino 484.
> - What each connector can write, and which writes work when retries are on.
> - What load each connector puts on its source, and how to limit it.
> - Which defaults matter, when to change them and what can go wrong.
> - Where the documentation and the code differ.

This file describes open-source Trino 484. It uses the terms from [[01 - How Trino Works]], such as split, driver, task and catalog. Pushdown and dynamic filtering are explained in [[06 - Query Optimization]]. Databases that use JDBC (Java Database Connectivity, Java's standard way to connect to databases) are in [[10 - Relational and Warehouse Connectors]]. Unless a section says otherwise, it describes the default mode, where `retry-policy` is `NONE`.

NoSQL is a loose name for databases that don't use the usual relational table model. MongoDB stores documents, and Cassandra stores rows in partitions chosen by a key.

## Summary

- **These systems are built for small, targeted reads. Trino can easily send them large scans.** Limit the load first, then make the query faster.
- **Splits behave very differently.** Kafka uses offset ranges. Elasticsearch and OpenSearch scans use shards. Cassandra uses token ranges or partition keys. **A MongoDB scan is always one split**, so more workers don't make that scan faster.
- **Kafka has no index on message content.** Only partition, offset and some timestamp filters reduce what Trino reads. A partition with no messages after your start time is read **in full**.
- **Elasticsearch and OpenSearch are no longer near-copies.** In 484, only Elasticsearch pushes down Top-N and aggregations. It also checks for incomplete results and for mappings that make filters unsafe.
- **Cassandra needs a filter on the partition key.** Otherwise it scans the whole table. The code needs equality or `IN` on every partition key column. Long `IN` lists can also cause thousands of one-at-a-time lookups while the query is planned.
- **MongoDB guesses a missing schema from one document and saves the guess.** Review it before people depend on it.
- **Only MongoDB supports inserts and CTAS (`CREATE TABLE AS SELECT`) with retries on.** Kafka and Cassandra reject their inserts when retries are on. The Elasticsearch and OpenSearch connectors only read.
- **Limit load in more than one place:** quotas or separate replicas on the source, resource groups in Trino, and good filters. For repeated analytics, copy the data to a table format such as Iceberg.

## Compare the connectors

### Tables, schemas and splits

| Connector | A table is | Columns come from | Splits for a normal scan |
|---|---|---|---|
| Kafka | A topic | JSON files, or a schema registry. Internal columns are always available. | Ranges of offsets in each partition |
| Elasticsearch | An index, alias or wildcard pattern | Index mappings, plus `_id`, `_source` and `_score` | One per shard group |
| OpenSearch | An index, alias or wildcard pattern | Index mappings, plus the same built-in columns | One per shard group |
| MongoDB | A collection or view | An entry in the `_schema` collection, guessed if it's missing | **One** |
| Cassandra | A table or materialized view | Cassandra's own schema | Token ranges, or groups of partition keys |

An **offset** is a message's position in a Kafka partition. A **shard** is one part of a search index. A **shard group** here means one shard and its copies. Trino picks one copy to list in the split, and prefers a replica (an extra copy) if one is available. A **token** is the number that Cassandra calculates from a partition key to decide where a row is stored.

Split addresses are **hints**, not rules, for all five connectors. Workers normally don't run on the same machines as the source, so don't expect local reads on EKS (Elastic Kubernetes Service, AWS's managed Kubernetes).

None of the five connectors returns table statistics to the optimizer. Trino therefore often can't estimate the size of these scans, and can choose a poor join order. Check the plan as described in [[06 - Query Optimization]].

### Pushdown

"No" means that this connector doesn't implement that kind of pushdown in 484. Trino still does the work, but has to read the data first.

| Work | Kafka | Elasticsearch | OpenSearch | MongoDB | Cassandra |
|---|---|---|---|---|---|
| Filters | Partition, offset and some timestamp filters | Suitable fields. Some `LIKE` filters on `keyword` fields. | By field type, with fewer safety checks. Some `LIKE` filters on `keyword` fields. | Ranges and equality on supported types | **Documented:** partition keys, including ranges, and `IN` on clustering keys. The code differs on ranges. |
| Only needed columns | Not at the broker. Trino decodes only the columns it needs. | Yes | Yes | Yes | Yes, for top-level columns |
| Fields inside a `ROW` | No | Yes | Yes, on by default | Yes, on by default | No |
| `LIMIT` | No | Per split. Trino keeps the final limit. | Per split. Trino keeps the final limit. | Yes. MongoDB applies the full limit. | No |
| Top-N (`ORDER BY` with `LIMIT`) | No | Yes, for some columns. Trino keeps the final Top-N. | **No** | No | No |
| Aggregations | No | Yes, for some functions and types | **No** | No | No |
| Joins | No | No | No | No | No |
| Dynamic filters at the source | No | No | No | **Yes**, unless a limit was pushed down | No |

`count(*)` is a special case for both search connectors. When a scan needs no columns, each split asks for a **count** instead of fetching documents. Elasticsearch can also push `count(*)` down as an aggregation. OpenSearch counts each shard, and Trino still does the aggregation.

Trino can still use a dynamic filter inside a worker when the source can't use it. That may save join work, but not source reads.

### Writes and retries

| Connector | Writes in 484 | Writes with `QUERY` or `TASK` retries | What can remain after a failure |
|---|---|---|---|
| Kafka | `INSERT` with file-based table definitions. No inserts with the schema registry. | `INSERT` is **rejected** | Messages that were already sent. Sending is **at least once**, so duplicates are possible. |
| Elasticsearch, OpenSearch | None through SQL writes | Nothing to support | Not applicable |
| MongoDB | `INSERT`, `DELETE`, CTAS, and some table and schema changes | **Documented:** writes are supported with any retry policy | Without retries, a failed `INSERT` can leave documents behind. With retries, the final copy isn't fully atomic. See [MongoDB writes](#mongodb-writes). |
| Cassandra | `INSERT`, CTAS, `CREATE TABLE`, `TRUNCATE` and limited `DELETE`. `DROP TABLE` is off by default. | `INSERT` and CTAS are **rejected** | Rows that were already written, and possibly a new CTAS table |

Atomic means that either all of a change happens or none of it does. None of these connectors implements row-level `UPDATE` or `MERGE` in 484. This matches the insert and CTAS rows in [[05 - Scaling, Upgrades and Fault Tolerance]]. Reads can run with retries, but a retry may read **different data** if the source has changed. It also repeats source reads.

### Versions and timing

The Trino column is what the 484 documentation requires. A source version can meet Trino's minimum but no longer get fixes from its vendor. All dates below were read on 2026-12-01.

| Source | Required by Trino 484 | Client library in 484 | Vendor support |
|---|---|---|---|
| Kafka | 3.3 or later, with KRaft (Kafka's built-in metadata system) | `kafka-clients` 4.3.1 | Check the Kafka project or your service provider. |
| Elasticsearch | 7.x or 8.x | `elasticsearch-rest-client` 9.5.5 | Elastic's support for 7.17 ended on 2026-01-15. For 8.x, maintenance ends on 2027-01-15 and support on 2027-07-15. Minor releases have extra rules. |
| OpenSearch | 1.1.0 or later | OpenSearch clients 3.8.0 | 1.x support has ended. 2.x is in maintenance, and 3.x is current. |
| MongoDB | 6.0 or later | Java driver 5.13.0 | **Support for 6.0 ended on 2025-07-31.** It ends on 2027-08-31 for 7.0 and 2029-10-31 for 8.0. |
| Cassandra | **4.0 or later**, new in 484 | Java driver 4.17.0 | 4.0, 4.1 and 5.0 are maintained. The project plans to maintain 4.0 until 6.0 is released. |

Elasticsearch 9 isn't in Trino's requirements, even though the client version starts with 9. Don't treat the client version as a promise of server support.

> [!question] Verify against current documentation
> A service that works with the same clients isn't always the same product. This file doesn't verify Amazon MSK, Amazon DocumentDB, Amazon Keyspaces or other compatible services. Check the calls, data types and limits you need in a test environment.

## How to limit load

### What sets the load

For connectors that can create many splits, a useful **upper estimate** for one scan is:

```text
active scan splits <= smaller of:
  total splits in the scan
  workers x leaf drivers that one task can run
```

Leaf drivers are the drivers that read source splits. `task.min-drivers` is a **target for the whole worker**, not a limit for each query. Tasks are also guaranteed some leaf drivers, which can take a busy worker past that target. See [[01 - How Trino Works]]. The formula doesn't include planning calls, retries, or several requests from one split.

A join or `UNION` can scan one source many times. Count **every scan**. A CTE (common table expression, a named query in a `WITH` clause) might also be read more than once. Check the plan.

### Controls

| Control | What it limits | Important limit |
|---|---|---|
| A separate source account with a quota | The source can limit this account, no matter what Trino does. | Not every source has one. A low limit can cause timeouts. |
| Separate replicas or a separate data center | Keeps much of the reading away from live traffic. | Replication can lag, and shared disks or networks can still be affected. |
| A resource group for this kind of work, with a low `hardConcurrencyLimit` | How many **queries** run at once | Resource groups choose queries by things such as user, source and client tags, **not by the catalogs a query uses**. One query can still create a large load. See [[07 - Workload Management and Multiple Clusters]]. |
| A separate Trino cluster | Limits both worker count and worker settings | Costs more, and you need to control who uses it. |
| `task.max-drivers-per-task` | Extra leaf drivers in each task on a worker | Applies to **all catalogs** and needs a restart. See below. |
| Copying the data on a schedule | Replaces many user scans with one planned scan | Results are older, and you have another pipeline to run. |

Use `query.max-execution-time` as a safety stop, not a load limit. A query can do a lot of damage before it times out. The source may also keep working for a while after Trino cancels.

**Documented:** `task.max-drivers-per-task` controls how many drivers a task runs at once. `task.min-drivers-per-task` guarantees a minimum while the task still has splits. The properties page doesn't list the session property, but the release 0.213 notes say that `max_drivers_per_task` can limit concurrency.

> [!warning] These limits may not protect a source
> In the code, the default thread-per-driver executor ignores the `max_drivers_per_task` **session property**. It uses the `task.max-drivers-per-task` **configuration property** instead. Even then, the default minimum guarantees up to `3` leaf drivers for each task, so a maximum of `1` or `2` alone doesn't reduce the total below 3. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Don't rely on the session property to protect a source. Changing either configuration property affects **every catalog** on that worker.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `task.max-drivers-per-task` | `2147483647` | **Rule of thumb:** on a dedicated cluster, lower it if one scan has too many active splits. First test `16`, then change it based on source response times. | Slows every scan on the workers. Values below `task.min-drivers-per-task` don't lower that guaranteed amount. |
| `task.min-drivers-per-task` | `3` | **Rule of thumb:** only lower it on a dedicated cluster if the source needs fewer than three splits per task. Set the maximum too, then check both running splits and source load. | Can leave CPU unused and reduce how fairly tasks share a worker. |

**Rule of thumb:** give each source its own catalog, account and dashboard. Begin with one large query at a time. Increase concurrency only while the source's response time, errors and free capacity stay within its owner's limits. The source's owner, not Trino's maximum speed, should set the limit.

### Other paths to the source

- **Metadata calls use the source too.** BI (business intelligence) tools often list schemas and columns. Avoid queries on `information_schema.columns` that aren't limited to one schema. The Elasticsearch connector lists metadata for its tables before it filters the columns.
- **Native query functions** send query text to the source. They're useful for targeted work, but easy to misuse. A pushed-down search can be harder to limit than a normal scan.
- **These catalogs use configured source credentials**, not a different source login for each Trino user. Give them only the access they need. Limit catalogs, native query functions and Cassandra's `system.execute` procedure in Trino too. See [[13 - Authorization, Secrets and AWS Permissions]].
- **Encryption is off by default** for these source connections. A MongoDB URL can also turn on TLS (Transport Layer Security, which encrypts network connections). See [[12 - Authentication and TLS]] and [[13 - Authorization, Secrets and AWS Permissions]].

Choose the right approach for each type of work:

| Need | Good choice | Why |
|---|---|---|
| Check a few recent messages or known keys | Query the source with a tight filter | It reads little data and the result is recent. |
| Join a small source result to a large table | Filter the source strongly, then check the plan | The optimizer has no statistics for the source. |
| Search by text relevance | The source's search API or a native query function | Normal SQL filters don't calculate search relevance. |
| Run dashboards often, or scan long periods | Copy to Iceberg or another analytics table | One controlled copy replaces many source scans. |
| Feed a live application | The source's own client | Trino isn't a replacement for a fast key lookup or message consumer. |

## Kafka

### Tables and schemas

The default `FILE` table-description supplier uses two things:

- `kafka.table-names` lists the tables to make available. Trino **doesn't discover every topic**.
- `kafka.table-description-dir` contains JSON files that map each key and message to columns. The default directory is `etc/kafka`.

A description file that isn't in `kafka.table-names` doesn't create a table. A listed table without a file still works, but it only has internal columns. Trino uses that table name as the topic name. The files load when the catalog starts, so restart Trino after a change. Put the same files and any schema files on **every** Trino server.

The `CONFLUENT` supplier finds schemas in a Confluent Schema Registry (a service that stores message schemas). It picks up changes without a restart and caches the subject list for `1s` by default. A **subject** is a named list of schema versions. The default table mapping uses `<topic>-key` and `<topic>-value`. For other subject names, add them to the quoted table name, as the connector documentation shows.

**Documented:** this supplier supports **Avro and Protobuf** (two formats that use schemas). One note on the Kafka page says it only supports Avro. This file follows the more detailed Protobuf sections on the same page. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Protobuf needs extra Confluent files on every server. Check their license. **Neither format supports `INSERT` with this supplier.**

Useful internal columns include:

| Column | Use |
|---|---|
| `_partition_id` | The partition. Filters can skip whole partitions. |
| `_partition_offset` | The message's position. Filters can reduce the range that Trino reads. |
| `_timestamp` | The message's timestamp. Pushdown has special rules, described below. |
| `_message`, `_key` | The raw data as text. This only makes sense for text. |
| `_headers` | Message headers |
| `_message_corrupt`, `_key_corrupt` | Whether decoding failed. **Documented:** always `false` for a table without a definition file. |
| `_segment_start`, `_segment_end` | **Documented:** the first offset in the row's segment, and the offset just after its last one |
| `_segment_count` | **Documented:** the row's running count within its segment |

They're hidden from `SELECT *` by default, but you can name them in a query.

> [!warning] Queries that use the segment columns fail
> The 484 code doesn't have `_segment_start`, `_segment_end` or `_segment_count`. Use `_partition_id` and `_partition_offset` instead. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

> [!warning] The code marks a message with no value as corrupt
> A Kafka **tombstone** is a message whose value is null. It often marks a key as deleted. The code sets `_message_corrupt` to `true` for every tombstone, even without a table definition. **Filtering out "corrupt" rows can therefore remove valid deletes.** See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). An empty value also has `_message_length = 0`, and some decoders may mark it as corrupt too. These columns alone can't always tell a tombstone from bad data, so check what your producers send.

### How Kafka splits work

When Trino plans the scan, it gets the first and end offsets of each partition. The end offset isn't included. Messages that arrive after that aren't in that scan. A self-join can contain two scans with **different end offsets**.

For each partition left after filtering, where `end` is at least `start`:

```text
split count = floor((end - start) / kafka.messages-per-split) + 1
```

`floor` means round down. The extra split comes from the code's range check. Even an empty partition gets one empty split, and an exact multiple gets an extra empty split. Small offset gaps, such as those from compaction, count in the calculation even though there are no messages to return.

**Each split creates a consumer**, assigns one partition to it, moves to its start offset and reads until its end. Trino turns off automatic offset commits and assigns partitions directly. It doesn't join your application's consumer group or change that group's offsets. It still uses the brokers' connections, CPU, disk cache, disks and network.

More partitions can allow more parallel reading, but they also create more splits. Smaller splits create more parallel work, consumers and startup work. They can also send many readers to **the same partition leader**. Larger splits reduce this overhead, but leave less parallel work and make a failed task repeat more work.

### Kafka filters

| Filter | What Trino does |
|---|---|
| `_partition_id` | Skips partitions for equality, `IN` and ranges. Separate ranges may be combined into one wider range. |
| `_partition_offset` | Uses one range for all remaining partitions. `IN (10, 9000000)` can read **everything from 10 to 9000000**. |
| `_timestamp` lower bound | Asks Kafka for the first offset at or after that time in each partition |
| `_timestamp` upper bound | Used for `LogAppendTime` topics. It's only used for `CreateTime` if you force it. |
| Any key, header or message field | Nothing is filtered in Kafka. Trino reads the remaining offset ranges, decodes the data and then filters rows. |

Trino keeps these filters and checks them again after reading, so a wide offset range returns the right rows but costs more.

**Quiet partitions can cause huge scans.** If no message in a partition is at or after the lower timestamp bound, Kafka returns no matching offset. The connector then **keeps the partition's original start offset and reads the whole partition**. Trino removes the old rows later. A narrow time filter can therefore read a topic's full history from quiet partitions. Add safe partition or offset filters where you can, and compare physical input with the amount you expected.

Kafka topics use `CreateTime` timestamps by default. Producers set these, so they can be out of order. Stopping at the first message after an upper time bound could skip older timestamps that come later. That is why Trino doesn't push this bound down by default.

> [!danger] Forcing the upper bound can lose rows
> `kafka.timestamp-upper-bound-force-push-down-enabled=true`, or the `timestamp_upper_bound_force_push_down_enabled` session property, is safe only if timestamps **never go backwards** inside a partition. Otherwise, valid rows can be missing. Keep it `false` unless you have proved this for every topic affected by the setting. Check rows with and without the setting, and include late messages in the test.

`_timestamp` is `TIMESTAMP(3)` **without a time zone**, and its values come from Kafka's UTC (Coordinated Universal Time) milliseconds. Write UTC boundaries directly, such as `_timestamp >= TIMESTAMP '2026-12-01 09:00:00'`. Don't assume that your session's local time is the same.

### Data that disappears or is uncommitted

Kafka may delete old messages after Trino creates a split but before a worker reads it. This is more likely if the query starts near the oldest retained offset or waits a long time.

The 484 connector doesn't set `auto.offset.reset`. Kafka 4.3's default is `latest`. If a split's offset no longer exists, the consumer can jump to the end. Based on the connector's read loop and Kafka's documented behavior, **the split can then end successfully with missing rows**. This wasn't tested on a running cluster. Setting `auto.offset.reset=none` makes Kafka report an error instead. `earliest` may recover if old segments were deleted, but it can also hide missing data.

**Rule of thumb:** for queries that must be complete, set `auto.offset.reset=none` in a Kafka client properties file, and keep data for much longer than the longest queue and query time. Test that a deleted offset causes an error. You can also stop the query from starting too close to the oldest offset, but retention can still move past that point.

Kafka's default `isolation.level` is `read_uncommitted`, so Trino can return messages from **aborted transactions**. Use `read_committed` if your producers use transactions and you only want committed data. An open transaction can then make later messages unavailable until it ends. Apply either setting through `kafka.config.resources`, and check it with your Kafka team.

### Kafka settings

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `kafka.messages-per-split` | `100000` | **Rule of thumb:** raise it when there are many short splits. Lower it when a few large splits are slow **and** brokers have spare capacity. Compare split time and broker load. | Too low creates too many consumers. Too high reduces parallelism and increases retry work. |
| `kafka.buffer-size` | `64kB` | **Documented:** the read buffer must hold at least one message, and ideally many. There is one for each worker and data node. Raise it if your largest message doesn't fit, then test reads. | More memory. In the code, this is only the network receive buffer (`receive.buffer.bytes`), so raising it may not help with large messages. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |
| `kafka.timestamp-upper-bound-force-push-down-enabled` | `false` | Only if timestamps are proven to stay in order in each partition. | Missing rows |
| `kafka.confluent-subjects-cache-refresh-interval` | `1s` | Raise it, up to `30s`, if metadata calls overload the schema registry. | New subjects take longer to appear. |
| `kafka.config.resources` | Empty | For supported Kafka client settings, including SASL (a family of login methods). The connector's own property only supports `PLAINTEXT` and `SSL`. | The files must exist on every server and may contain secrets. Some settings are replaced by Trino. Test them on a separate catalog. |

Kafka's own consumer defaults include `fetch.max.bytes=52428800` (50 MiB) and `max.partition.fetch.bytes=1048576` (1 MiB). A MiB (mebibyte) is 1,048,576 bytes. These aren't strict memory limits: Kafka can return a record batch that is larger than the limit so that the consumer can continue. Don't raise them without measuring worker memory and broker load across **all active consumers**.

### Kafka load and writes

A full scan of old data may read from disk and push useful data out of the broker's page cache (data the operating system keeps in memory). Many consumers add connections and requests. **Documented:** Kafka supports byte-rate and request-rate quotas. They're unlimited by default. Give Trino its own authenticated user and set its quota with the Kafka team. Quotas apply on each broker, so use your leader layout when you work out the total limit.

Watch broker disk reads, network use, request latency, throttling, active connections and **consumer delay in your applications**. Trino's scan isn't a useful consumer-lag measurement.

For `INSERT`, each Trino writer creates its own Kafka producer. The code sets `acks=all`, which waits for all in-sync replicas, and `linger.ms=5`, which allows short waits to build batches. A failed query can't remove messages that Kafka has accepted. Don't blindly resubmit an insert. Use unique message IDs and consumers that can safely handle duplicates. Trino doesn't let you choose a message's partition directly.

## Elasticsearch and OpenSearch

Both connectors send HTTP (Hypertext Transfer Protocol, the web's request protocol) requests to the search cluster. Each Trino server has its own connection pool. The default limit is **25 connections per catalog, per Trino server**. This is the total limit across all the search nodes. It's **not** 25 connections to each node.

### Search tables and schemas

Each catalog has one Trino schema, `default` by default. Indexes and aliases (other names for one or more indexes) appear as tables. You can also query a wildcard pattern, such as `"logs-2026.11.*"`.

The columns come from the index mapping, which defines each field's type. Some details can change what you see:

- If field names differ only by case, Trino leaves them all out. Unsupported types are also skipped.
- The mapping doesn't say whether a field contains an array. Add `isArray` under `_meta.trino` in the mapping when needed. Use `asRawJson` for mixed or complex values that should be returned as text. A field can't use both.
- A `date` field with a `format` setting is skipped. Only date fields **without** that setting become `TIMESTAMP(3)` columns.
- For an alias or wildcard, **the visible columns come from one index**. Elasticsearch uses the first index name in alphabetical order. OpenSearch uses the first mapping in the response. A field that only exists in another index can be missing. Keep mappings consistent with index templates, or query each version separately.

Elasticsearch also checks whether filters, Top-N and aggregations are safe across **all the matching indexes**. OpenSearch doesn't check all the mappings.

### Search splits and scroll contexts

A normal scan asks `_search_shards` which shards match the table name. It creates **one split for each shard group returned**. A date filter in SQL doesn't change the number of splits. Many small shards create many requests, while one large shard can be a slow split that Trino can't divide.

A date filter can still reduce the data read inside each shard. Choosing a smaller index pattern is better when possible, because it also removes whole shards.

A scan split uses the **scroll API**, which reads results in batches while the source keeps a search context open:

1. The first request chooses one shard, sends the filters and asks for only the needed source fields. A request for `_source` fetches the whole source document.
2. Each batch has up to `1000` documents by default. A smaller pushed-down limit can reduce this. Trino loads each response into worker memory and decodes it.
3. Each batch renews the search context for `1m` by default.
4. Trino tries to clear the context when the split closes. If a worker stops suddenly, the source may have to wait for it to expire.

The scroll API isn't Trino's split size. Changing `scroll-size` changes the batch size, but **doesn't create more splits**.

Open contexts use source memory, even while Trino isn't asking for another batch. **Documented:** the default limit is **500 open scrolls** in both Elasticsearch 8.19 and OpenSearch. OpenSearch describes this as a limit for each node. Elastic no longer recommends scroll for deep paging, but both Trino connectors still use it. Raising the source limit doesn't create more memory or CPU.

### Elasticsearch and OpenSearch differences in 484

| Area | Elasticsearch connector | OpenSearch connector |
|---|---|---|
| Server versions in Trino's documentation | 7.x or 8.x | 1.1.0 or later |
| Client | Low-level REST client 9.5.5. REST is a common style of web API. | OpenSearch clients 3.8.0, including the high-level client |
| Filter checks | Checks field types **and** details that can make indexed values differ from the returned values | Checks field types. It doesn't make the extra checks listed below. |
| Alias and wildcard mappings | Columns come from one index, but pushdown checks compare all the matching mappings | Uses one mapping for columns and pushdown decisions |
| Zero as a `REAL` or `DOUBLE` range boundary | Trino checks the filter, because positive and negative zero can behave differently | The connector can push it down. There's no special check. |
| Top-N | **Yes**, for suitable columns. Not for `REAL`, `DOUBLE` or built-in columns. | **No** |
| Aggregations | **Yes**, with the limits below | **No** |
| Splits for a pushed-down aggregation | **One split** runs a search across all matching shards | Not available. Normal scans feed Trino's aggregation. |
| `elasticsearch.aggregation-page-size` | `10000` | No matching property |
| Choosing only fields inside a `ROW` | Yes. There's no connector property to turn off just this feature. | `opensearch.projection-pushdown-enabled=true` by default. The session property is `projection_pushdown_enabled`. |
| Incomplete normal scans or counts | Requests complete results. Fails if the response says it timed out or a shard failed. | Doesn't set `allow_partial_search_results` or check these response fields |
| Full-text search in the table name | `"index: query"` is supported | Not supported. Use `raw_query` for native search. |
| `raw_query` | `system.raw_query`. Returns one JSON response as text. | `system.raw_query`. Returns one JSON response as text. |
| AWS request signing | Region and credential settings. There's no deployment type. | Also needs `opensearch.aws.deployment-type`: `PROVISIONED` or `SERVERLESS` |
| SQL writes | No | No |

The shared settings have the same defaults. Use `elasticsearch.` or `opensearch.` at the start of each property, as needed. **Don't copy a catalog between products and only change `connector.name`.**

> [!warning] OpenSearch can return a partial result
> OpenSearch allows partial search results by default when a shard fails or a request times out. The 484 connector doesn't change that, and doesn't check the response's timeout or failed-shard fields. Based on the code and OpenSearch documentation, a query could **succeed with missing rows**. This wasn't tested on a running cluster. If results must be complete, ask the OpenSearch team to test `search.default_allow_partial_results=false`. It affects requests from **other clients** that don't choose their own behavior. Trino 484 fixed this for Elasticsearch normal scans, but there's no matching OpenSearch change in its release notes. In both connectors, `raw_query` returns the source's response. Check that JSON yourself for incomplete results.

### Which filters are safe

Both connectors can push down filters on these types: booleans, integers, `REAL`, most `DOUBLE` fields, supported timestamps and `keyword` strings. They don't push down normal comparisons on `text` fields. **Documented:** types that aren't in a connector's type table, such as `scaled_float`, aren't supported. The code reads `scaled_float` as `DOUBLE`, but doesn't push down its filters. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

`LIKE` can become a source regular expression for a suitable **top-level `keyword` field**. Leading wildcards can still make the source do a lot of work. SQL `LIKE` isn't a replacement for full-text search.

Elasticsearch adds checks for cases where the searchable value may differ from what Trino reads. It keeps filters in Trino for fields that:

- use `null_value`, `ignore_malformed=true` or a script,
- are `keyword` fields with `ignore_above` or a normalizer (which changes text before it's indexed),
- are arrays or raw JSON declared in `_meta`, runtime fields or targets of `copy_to`,
- are inside `nested` or disabled objects, or left out by `_source` rules,
- can't be searched, or have different mappings in the matching indexes.

Disabling `_source` or the whole mapping also stops pushdown for mapped fields. For the full rules, read "Predicate push down" on the 484 Elasticsearch connector page.

The 484 OpenSearch connector **doesn't make these extra checks**. For example, suppose `ignore_above` means that long `keyword` values aren't indexed. A source filter could miss those documents, even though their source text contains the value. Compare known examples before you trust important OpenSearch results.

Elasticsearch's checks use the **current** mapping. They can't detect every old document that was indexed with a different setting. Elasticsearch may also convert a number stored as text when it indexes it, while the source keeps the original text. To compare results with and without pushdown, use `SET SESSION allow_pushdown_into_connectors = false`. It's a **diagnostic, hidden session property** that affects every catalog and can cause a much larger scan. Try it only on a small index or time range. Reset it afterwards.

### Elasticsearch Top-N and aggregations

Elasticsearch can find the first `N` rows in each shard. Trino then combines those rows and finds the final `N`. Sort columns must support filter pushdown and have doc values (field values stored in columns for sorting and aggregation). For a sorted limit, the source might still need to compare many matching documents.

Aggregation pushdown works when all of these are true:

- There's only one grouping set. `GROUPING SETS`, `ROLLUP` and `CUBE` aren't pushed down.
- The function is `count`, `avg`, `min`, `max` or `sum`. It isn't `DISTINCT` and doesn't have an aggregate `FILTER` or order.
- Grouping fields and function inputs pass the safety checks and have doc values. Grouping by `REAL` or `DOUBLE` isn't supported. `count(*)` doesn't need an input field.
- `avg` uses a numeric type. `min` and `max` use a numeric type **other than `BIGINT`**. `sum` uses only `REAL` or `DOUBLE`.
- No limit or Top-N was pushed down first.

If any part isn't supported, Trino reads the data and does the aggregation itself. Trino may be able to push down a supported inner aggregation but not one above it.

The **one** aggregation split sends grouped results in pages of up to `10000`. Each page is a separate search, and the code doesn't open a point-in-time snapshot. Changes to the index between pages can affect the result. Grouping by many values can use a lot of source memory and CPU, even though Trino shows little input data. A page must also fit the source's `search.max_buckets` limit. The documented Elasticsearch 8.19 default is 65,536.

Use `EXPLAIN` to check. A pushed-down aggregation is part of the scan, so there's no Trino `Aggregate` for it. Elasticsearch may push down Top-N while Trino keeps its final `TopN`. The scan details and source request show whether the source is doing it.

### Search settings

Except for `aggregation-page-size`, these defaults apply to **both connectors**. Replace `<prefix>` with `elasticsearch` or `opensearch`.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `<prefix>.scroll-size` | `1000` | Lower it for large documents that cause memory trouble. Raise it for small documents when many requests are the problem. | Higher values use more memory on both sides. Lower values need more requests. |
| `<prefix>.scroll-timeout` | `1m` | Raise it only if worker delays regularly cause scroll contexts to expire. Fix slow processing first if you can. | Abandoned contexts use source memory for longer. |
| `<prefix>.request-timeout` | `10s` | Raise it for a proven slow operation after fixing its filter or aggregation. | Trino and the source can stay busy with bad queries for longer. |
| `<prefix>.connect-timeout` | `1s` | Raise it only if normal connection setup is slower than this. | Trino takes longer to detect an unreachable source. |
| `<prefix>.max-http-connections` | `25` per Trino server and catalog | Lower it if measured traffic needs a smaller connection limit. Raise it only if the pool is the bottleneck **and** the source has spare capacity. | Too low makes active splits wait. Those splits may still have scroll contexts open. Too high sends more requests to the source. |
| `<prefix>.http-thread-count` | Processors visible to the JVM (Java Virtual Machine) | Keep the default unless a profile shows that these network threads limit throughput. | More threads can add overhead. They don't add source capacity. |
| `<prefix>.backoff-init-delay` | `500ms` | Raise it if short rejection spikes need more time to clear. | Too low can add to the overload. Too high slows recovery. |
| `<prefix>.backoff-max-delay` | `20s` | Change it with the total retry time, if the source is overloaded for longer. | Longer waits also keep Trino work open. |
| `<prefix>.max-retry-time` | `30s` | Change it only to match planned recovery time. | Too short causes query failures. Too long hides overload and keeps work open. |
| `elasticsearch.aggregation-page-size` | `10000` | Lower it for large result pages. Raise it only after checking both memory use and `search.max_buckets`. | Higher values use more memory or fail at the source. Lower values need more separate searches. |
| `<prefix>.node-refresh-interval` | `1m` | Lower it if node addresses change often. | More metadata calls |
| `<prefix>.ignore-publish-address` | `false` | Use `true` if the source reports addresses that Trino pods can't reach, such as behind a proxy or mapped port. | All requests keep using the configured hosts. Check that they're highly available. |

The automatic retries are only for HTTP status **429** ("too many requests"). These connector-level request retries are separate from Trino's query and task retries. They don't retry every timeout or connection error. Reduce concurrency when you see 429s. Longer retries alone don't fix an overload.

### Search load

Large scans read documents, use network bandwidth and keep scroll contexts open. Sorting, regular expressions and grouping by many values mainly use CPU and memory on the source. Replicas can share reads, but also need enough CPU, memory and disks. Trino may read from a primary shard if a usable replica isn't available, and other searches still share the same data nodes.

**Documented:** Elasticsearch 8.19 gives each node a fixed search pool of `int((allocated processors × 3) / 2) + 1` threads and a queue of 1,000. These are limits, **not targets for Trino**. Watch search rejections, queue length, latency, open contexts, heap and CPU for each node. Give Trino a read-only account with access to only the needed indexes. Set source-side cancellation and workload limits where your version supports them.

> [!question] Check AWS deployments
> `SERVERLESS` in the OpenSearch connector chooses the AWS signing name `aoss`. It doesn't prove that a collection supports the connector's calls. AWS's OpenSearch Serverless operations page, read 2026-12-01, doesn't list `_nodes`, `_search_shards` or `_search/scroll`. **The connector uses all three for normal scans.** Test a normal scan and a longer one before choosing this setup. Don't assume that `raw_query` or metadata alone proves scans work. For an Amazon OpenSearch Service domain, check all the calls against your exact engine version, network setup and access policy.

## MongoDB

### MongoDB tables and schemas

Databases become schemas. Collections and views become tables. MongoDB doesn't give every collection one fixed schema, so Trino stores table definitions in a collection named `_schema` in each database.

**Documented:** the connector tries to guess field types when it starts. The guess can be wrong, so you may need to correct it. **Code behaviour:** it guesses when Trino first needs a collection that has no definition. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). It then:

1. Reads **one document**, without a chosen sort order.
2. Guesses the types of its fields, including nested fields and arrays.
3. Creates a unique index on table names in `_schema`, if needed.
4. **Saves the guess** in `_schema`.

Later changes in the documents **don't change that saved definition automatically**. A field that's missing from the first document, or null in it, doesn't get a column. The first document might also have a type that other documents don't use. An empty collection can be saved without any fields. Trino then caches each table definition for a fixed **1 minute**, so a direct edit might not appear at once.

**Rule of thumb:** create and review `_schema` entries before people use the catalog. Include nested field names that use capital letters as quoted row fields. Test missing fields, mixed types, nulls and decimal sizes using a sample that represents the collection. Back up the definitions and include them in schema changes. Don't let the first person to query a collection define it by chance.

**Documented:** the MongoDB account needs write access to `_schema`. Follow this unless you have tested another setup. In the code, a normal read doesn't write to `_schema` if the definition **already exists**. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### MongoDB reads

Each table scan creates **one split, always**. Collection size, MongoDB shards and the number of Trino workers don't change that. One Trino driver reads and decodes the result, even if a MongoDB router asks several database shards for the data. More workers might help later joins or aggregations, but they don't split that scan.

Filters can be pushed down for `CHAR`, `VARCHAR`, decimals, `ObjectId` (MongoDB's common ID type), and the primitive types that the connector allows. They include supported integers, floating-point numbers, dates, times and timestamps. Array, JSON and whole-row filters stay in Trino. A filter on a supported field inside a `ROW` can be pushed down. General functions and `LIKE` expressions stay in Trino too, although Trino may turn some of them into supported ranges.

The connector requests only the needed columns or nested fields. It fully pushes down positive limits up to `2147483647`. MongoDB applies the limit, so Trino doesn't need to apply the same limit again. Other sorts, Top-N and aggregations stay in Trino. A MongoDB index can make a pushed-down filter fast, but **pushdown doesn't prove that MongoDB used an index**. Use MongoDB's `explain` on the matching query.

> [!warning] Index collation can make a pushed-down filter slow
> **Collation** is the set of rules for comparing text. The connector always reads with MongoDB's `simple` collation. MongoDB can't use an index for text comparisons if the index has a different collation. Don't assume that an index used by your application also helps Trino. Test the exact filter with `simple` collation. Give Trino a suitable index only if its value is worth the extra write cost and storage.

Use `system.query(database, collection, filter)` to send a MongoDB filter in the MongoDB query language. This function accepts a filter, **not a MongoDB aggregation pipeline** (a list of processing steps). It still uses the table definition in `_schema` and one split. Keep its filter selective, and use indexes that support it.

### MongoDB dynamic filtering

MongoDB can wait for a filter built from the other side of a join. The connector adds the filter available when the scan begins to the MongoDB query. It simplifies detailed values if there are more than `1000`, so MongoDB can receive a wider range. It skips dynamic filtering if a limit was already pushed down, because adding a filter would change which rows the limit returns.

The default maximum wait is **5 seconds**, as listed in [[06 - Query Optimization]]. This can help when the build side is small and MongoDB has an index on the join field. A filter that arrives late can't change a MongoDB query that has already started. Check the plan, rows read and MongoDB's own query details.

### MongoDB writes

**Documented:** MongoDB supports inserts, CTAS, deletes, table creation, and some comments and schema changes. Writes are supported with any retry policy. A filtered delete must be fully pushed down to use the connector's `deleteMany` path. There's no row-level `UPDATE` or `MERGE`.

**Documented:** the only supported `ALTER TABLE` actions are renaming a table, adding a column and dropping a column. Some simple-looking changes are expensive:

- `ALTER TABLE ... DROP COLUMN` removes that field from all documents that have it.
- Adding a column only changes the saved definition. It doesn't rewrite the collection.

Treat column drops as large writes. Check how your replicas, storage and applications will handle them.

> [!warning] The code also runs column renames and some type changes
> These aren't documented. `ALTER TABLE ... RENAME COLUMN` **updates documents across the collection**. A type change only changes the saved definition. Don't rely on an error to stop either one: limit who can change tables. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Without retries, writers use ordered `insertMany` calls directly on the target collection. If an `INSERT` fails, rows that were already written can remain. CTAS tries to drop its new target table after a failure.

With `QUERY` or `TASK` retries, writers use a temporary collection and mark rows with a writer ID. Trino then keeps rows from successful writers, uses a MongoDB `$lookup` step to find them, and copies them to the target with `$merge`. This uses extra storage and writes, and can make the final step slow. MongoDB documents that a failed `$merge` **doesn't undo its earlier writes**. Support for retries doesn't make the final copy fully atomic. Don't blindly resubmit if the result is unclear.

### MongoDB settings

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `mongodb.read-preference` | `PRIMARY` | Use `SECONDARY` or `SECONDARY_PREFERRED` if old data is acceptable and those replicas have spare capacity. | Secondary reads can return **old data**. `SECONDARY_PREFERRED` can still put reads on the primary. |
| `mongodb.connections-per-host` | `100` per Trino server for each MongoDB host | Set a measured connection limit, especially with many catalogs or servers. | Too low makes work wait. Too high allows more connections. Reducing it doesn't limit a single scan's data rate. |
| `mongodb.min-connections-per-host` | `0` | Keep the default unless connection setup is a measured problem. | Higher values keep unused connections open. |
| `mongodb.max-wait-time` | `120000` milliseconds | Lower it for a faster error when the pool is full. | Too low can fail queries during normal short waits. |
| `mongodb.connection-timeout` | `10000` milliseconds | Change it only if the network's normal connection time needs it. | Long waits hide connection problems. |
| `mongodb.socket-timeout` | `0` milliseconds, meaning no timeout | Set a tested limit if stuck network calls are a problem. It doesn't limit a whole scan. | Too low can stop a healthy but slow batch. |
| `mongodb.cursor-batch-size` | `0`, the driver's default | Lower a positive value for large documents. Raise it only if many small batches are slow. | A large value uses more memory. **Don't use `1` or a negative value** for a normal full scan. |
| `mongodb.projection-pushdown-enabled` | `true` | Only turn it off to check a problem. The session property is `projection_pushdown_enabled`. | Reads extra nested data. |
| `mongodb.dynamic-filtering.wait-timeout` | `5s` | Raise it for a useful filter that arrives late. Lower it if waiting doesn't help. The session property is `dynamic_filtering_wait_timeout`. | Raising it can add delay. Lowering it can cause larger scans. |
| `mongodb.write-concern` | `ACKNOWLEDGED` | Choose `MAJORITY` or another setting to match the required durability (how well writes survive failures). | Stronger settings can be slower. `UNACKNOWLEDGED` can hide write failures. |
| `mongodb.allow-local-scheduling` | `false` | **Documented:** set it to `true` if Trino and MongoDB share a cluster and splits should run on the same node as MongoDB. A shared deployment isn't recommended. | **Documented:** it can cause them to compete for resources. The code does the opposite. See below. |

The driver applies connection URL options **after** these properties. An option in the URL can therefore replace a catalog setting. Check both when a setting seems to have no effect.

> [!warning] Turning on local scheduling removes the location hints
> In the 484 code, `mongodb.allow-local-scheduling=true` provides **no addresses**, while `false` provides MongoDB's server addresses. They're only scheduling hints because the split can run anywhere. Test split placement before you rely on this setting. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### MongoDB load

The main risks are collection scans, large documents, missing indexes and reads that push active data out of memory. A single split can still cause a lot of work: it limits Trino's scan parallelism, not how much MongoDB has to read. Many queries create many separate scans and cursors.

Use replicas reserved for reports if you can, such as with MongoDB read preference tags in the connection URL. A lagging replica can return old results, so set an acceptable age. Watch primary and replica CPU, disk reads, cache use, replication lag, open cursors, examined keys and documents, and connection pools. The **secondary** read modes don't guarantee spare capacity, and a one-split scan can still read too much from a replica.

## Cassandra

### Cassandra tables and schema

Keyspaces become Trino schemas. Tables and materialized views (tables that Cassandra keeps updated from another table) become Trino tables. Cassandra supplies the column definitions, so Trino doesn't infer them. Collection types such as lists, maps and sets become `VARCHAR`. Most unsupported normal columns are skipped. An unsupported partition key type causes an error.

Trino matches names without case. If two keyspaces, tables or columns differ only by case, queries can fail. New tables made by Trino use a generated `id` column of type `UUID` (a unique identifier) as their **only primary key**. They don't use your SQL columns as a useful partition key. Design important Cassandra tables in Cassandra, not with Trino CTAS.

### Cassandra reads and splits

A **partition key** chooses a Cassandra partition and the nodes that hold it. It can have several columns. **Clustering columns** put rows in order within a partition. **Documented:**

- A query with no filter on the partition key reads all partitions.
- `IN` filters work only on partition key and clustering key columns.
- Range filters (`<`, `>` and `BETWEEN`) work only on partition keys.

> [!warning] A range on a partition key still scans the whole table
> In the 484 code, a partition key range doesn't limit which partitions are read. Trino scans every token range, then applies the range filter. **Don't use a partition key range to protect Cassandra from a full scan.** Use equality or `IN` on every partition key column. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

**Code behaviour:** the filter shape decides which read path Trino uses:

| Filter | How Trino reads |
|---|---|
| Equality or `IN` on **every** partition key column | It first checks each key combination, then reads the partitions it finds |
| The above plus suitable filters on clustering columns | Reads only the matching part of those partitions |
| One equality on an indexed column, without the full partition key | Adds that one filter to every token-range split |
| A range on any partition key column, or a missing partition key column | Scans every token range. An indexed equality can reduce the rows read in each range. |
| Any other filter without the full partition key | Scans every token range and checks the filter in Trino |

In the code, clustering columns must be used **in their defined order**. Trino can push down equality or `IN`, then one range, and stops after that range. If one column has several separate ranges, it can send a wider range and keep the exact check in Trino. If a clustering column is skipped, Trino can't push filters on the columns after it.


The connector chooses top-level columns, but doesn't push down limits, sorts, Top-N, aggregations or dynamic filters. `LIMIT 10` might stop the query early, but Cassandra doesn't receive that limit from the normal scan. `system.query` sends one CQL (Cassandra Query Language) statement as **one split**. Use it for a targeted query, and check the query in Cassandra first.

### Partition lookups while planning

When every partition key column has equality or `IN` values, Trino makes every possible key combination. The **coordinator** runs a `SELECT DISTINCT` for each combination, **one at a time**, before it can start the normal scan:

```text
planning lookups = values for key 1 x values for key 2 x ...
```

A long `IN` list can keep the query in planning and add load before any worker starts. This happens even if most keys don't exist.

For the keys that it finds:

- A **single-column** partition key groups keys with the same replicas. Each normal split has up to `100` key values. More than one group can still use the same nodes.
- A **multi-column** key makes one split for each matching partition. `cassandra.partition-size-for-batch-select` doesn't combine them.

For many known keys, use a short list, a planned ingestion job, or a table designed for that query. Don't put thousands of values in an `IN` filter just to avoid a full scan.

### Token-range splits

A full scan starts with Cassandra's **token ranges**. A wrapped range crosses the end of the token ring and is divided at that point. For a supported partitioner, Trino estimates the partitions in each range:

```text
range estimate = round(total partition estimate x range's share of the ring)
requested pieces = max(1, floor(range estimate / cassandra.split-size))
```

**Documented:** `cassandra.split-size` is the number of keys in each split. By default, Trino uses the values in `system.size_estimates`. `cassandra.splits-per-node` sets the number of splits for each node. Override it only for Cassandra versions before 2.1.5, which Trino 484 doesn't support. The formulas above come from the code. In the code, the total comes from `system.size_estimates`, unless `splits-per-node` is set. The number of pieces for a range is a target. Very small ranges may not have enough tokens to divide. Trino shuffles the splits before it assigns them. Nodes with many virtual nodes, or vnodes (several token ranges for each node), can make many splits even with a tiny table. Cassandra 5.0's supplied configuration uses `num_tokens: 16`. Check the actual ring, not just that default.

> [!warning] Setting `cassandra.splits-per-node` can create very large splits
> In the 484 code, this property and its `splits_per_node` session property **replace the estimated total number of partitions in the table**. Small values usually create the minimum number of pieces for each token range, so splits can become huge and time out. Leave it unset, as the documentation recommends for supported versions, and use `cassandra.split-size` to control split size. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

> [!question] Check how complete the size estimate is
> Trino reads `system.size_estimates` through one query and adds the returned rows. This file doesn't verify whether the result covers all your Cassandra nodes. Compare that total with a trusted estimate for the table, and look at the actual split count before a large scan.

Increasing `cassandra.split-size` usually means fewer, larger scans. Lowering it means more, smaller scans. Wide partitions (those with many rows) can still make one split slow, because Trino estimates **partitions, not bytes or rows**. Token-range splits also can't divide one wide partition.

### Cassandra settings

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `cassandra.consistency-level` | `ONE` for reads and writes | Choose a level that matches your data centers and correctness needs. For example, use `LOCAL_QUORUM` only after checking replication and write consistency. | Stronger levels wait for more replicas. Weaker levels can return older or incomplete data. One setting applies to both reads and writes. |
| `cassandra.fetch-size` | `5000` rows | Lower it for wide rows or large values. Raise it only if many small pages limit speed. | Higher values use more memory on Cassandra and Trino. It **doesn't change split size**. |
| `cassandra.split-size` | `1024` keys per split. The code counts estimated partitions. | Raise it if there are too many small scans. Lower it if a few splits are slow and the cluster has spare capacity. | Higher values can cause long scans and timeouts. Lower values create more simultaneous reads. |
| `cassandra.partition-size-for-batch-select` | `100` keys | Lower it if single-key `IN` queries are too large. Raise it only with Cassandra testing. | Larger `IN` queries can put more work on one coordinator node. Smaller ones add requests. |
| `cassandra.splits-per-node` | Not set: uses `system.size_estimates` | **Documented:** override it only for Cassandra versions before 2.1.5. Trino 484 needs 4.0 or later, so leave it unset. | The code uses it as a partition count, so wrong values can create too few or too many splits. |
| `cassandra.batch-size` | `100` statements | Lower it to fit your row sizes and Cassandra's batch limits. Test real data first. | Large batches can overload a coordinator or be rejected. Very small batches need more requests. |
| `cassandra.client.read-timeout` | `12s` | Change it only after checking Cassandra's server timeouts, split size and data layout. | A longer client wait doesn't extend server timeouts. |
| `cassandra.client.connect-timeout` | `5s` | Change it only if normal connection setup needs longer. | Longer waits delay detection of a failed node. |
| `cassandra.retry-policy` | `DEFAULT` | `BACKOFF` can help with brief "unavailable" errors. **Avoid `DOWNGRADING_CONSISTENCY`** unless the data owner accepts its results. | Retries add load. Downgrading can weaken the consistency you chose. |
| `cassandra.load-policy.use-dc-aware` | `true` | Keep it on. Set `cassandra.load-policy.dc-aware.local-dc` to the exact local data center name. | The default setup fails without the local data center name. Remote reads can add cost, delay and load. |
| `cassandra.no-host-available-retry-timeout` | `1m` | Change it to match an agreed outage or recovery time. | Too long hides an outage. Too short fails during brief interruptions. |
| `cassandra.speculative-execution.limit` | Off | Consider it only if a few slow replicas cause delays **and** the cluster has spare capacity. | Sends duplicate reads and can make an overload worse. |
| `cassandra.speculative-execution.delay` | `500ms` | Set it from normal read times if you turn on speculative execution. | Too short sends many duplicate reads. |

The driver only starts speculative reads for statements marked safe to repeat. This connector marks normal table reads that way. It **doesn't mark** native `system.query` reads or write batches that way.

By default, reads don't use other data centers for failover. `cassandra.load-policy.dc-aware.used-hosts-per-remote-dc=0` turns it off. Don't change that during an incident without checking consistency, cost and spare capacity in the remote data center.

### Cassandra writes and deletes

Trino uses **logged batches** of up to `100` inserts for each writer. A batch can contain rows from many partitions. Cassandra's documentation says that making a batch atomic across partitions has a performance cost. Atomic doesn't mean that the partitions are isolated from other readers while it happens. A batch isn't a fast bulk-loading tool. Use a Cassandra loading method that you have tested for large loads.

**Documented:** the Cassandra 5.0 configuration warns when a batch that touches several partitions is over `5KiB`. It rejects one over `50KiB`. A KiB (kibibyte) is 1,024 bytes. Check your server's actual settings. Don't raise these limits just to fit Trino's default batch. The documentation warns that raising the warning limit can make nodes unstable.

An `INSERT` can replace existing columns with the same primary key. **Documented:** a `DELETE` works only if its `WHERE` clause matches whole partitions.

> [!warning] The code can delete part of a partition
> It also accepts fully pushed-down filters on clustering columns. **Don't rely on an error to stop these deletes.** Check which rows match first, and limit who can delete. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Each matching partition uses a separate delete statement, and the whole SQL delete isn't atomic. Many deletes also create tombstones (markers for deleted data) that Cassandra must handle later.

`TRUNCATE` and the native procedure can make large changes. `cassandra.allow-drop-table=false` only blocks the normal `DROP TABLE` statement. `system.execute` can send a CQL drop statement if the Cassandra account allows it. Remove this permission from the source account where possible, and limit who can use the procedure in Trino. See [[13 - Authorization, Secrets and AWS Permissions]].

### Cassandra load

A full scan sends many token-range reads to replicas. Each split can use a lot of disk, cache and CPU, especially with wide partitions or many tombstones. A stronger consistency level adds replica work. Wide reads can also compete with **compaction** (Cassandra's process of merging data files) and normal application reads.

A separate analytics data center, with its own replicas and local consistency, often protects live traffic better than a Trino concurrency limit. Confirm its replication, capacity and repair process first. Cassandra also has a request-rate limit in its configuration, but the number of requests doesn't show how heavy each read is. Watch read and range latency, timeouts, dropped messages, pending compactions, disk use, garbage collection, large partitions, tombstones and coordinator load. Trino's 12-second client timeout is longer than Cassandra 5.0's supplied limits of 5 seconds for a read and 10 seconds for a range. Raising only the client timeout won't fix a server timeout.

## Worked examples

### Example 1: a Kafka time filter with quiet partitions

> [!info] Illustrative
> Built from the split, range and timestamp code in `Range.java`, `KafkaSplitManager.java` and `KafkaFilterManager.java`. The topic sizes are made up. The calculation assumes that offsets have no gaps.

A topic has 12 partitions. Each has 8,000,000 messages, averaging 1 KiB. You filter for the past hour:

- Eight busy partitions have 240,000 messages at or after the lower time bound.
- Four quiet partitions have none.

| Scan | Calculation | Splits |
|---|---|---|
| Whole topic | `12 × (floor(8,000,000 / 100,000) + 1)` | `12 × 81 = 972` |
| Busy partitions after the time filter | `8 × (floor(240,000 / 100,000) + 1)` | `8 × 3 = 24` |
| Quiet partitions after the time filter | `4 × (floor(8,000,000 / 100,000) + 1)` | `4 × 81 = 324` |
| **Filtered scan in total** | `24 + 324` | **348** |

The filtered scan covers `8 × 240,000 + 4 × 8,000,000 = 33,920,000` messages. At 1 KiB each, that's about `32.35 GiB`. The busy partitions account for only `1,920,000` messages, or about `1.83 GiB`. A GiB (gibibyte) is 1,073,741,824 bytes. These are estimates of message data, not exact network use.

If you know that only partitions 0 to 7 are busy for this time range, and those partitions are **guaranteed** to contain all the wanted rows, add:

```sql
WHERE _timestamp >= TIMESTAMP '2026-12-01 09:00:00'
  AND _partition_id BETWEEN 0 AND 7
```

Don't use a partition filter based on a guess, because it can remove valid rows. If there's no safe partition filter, look up offsets for each partition and use a carefully checked offset filter. A single `_partition_offset` filter applies to **all partitions**, so different starting offsets may need a `UNION ALL` with one partition and offset range per branch.

Setting `messages-per-split=500000` creates `8 × 1 + 4 × 17 = 76` splits. That reduces consumer startup work, but **doesn't reduce the 33,920,000 messages read**.

### Example 2: estimate open search contexts

> [!info] Illustrative
> Built from the connector's one-split-per-shard-group rule, the worker executor, and OpenSearch's documented default of 500 contexts per node. All the workload numbers are made up. Assume that `task.max-drivers-per-task` is at its default, and that splits and source work are evenly spread.

You query 90 daily indexes, each with 5 shard groups. One normal scan creates `90 × 5 = 450` splits. Four queries can have up to `4 × 450 = 1,800` scan splits in total.

Assume that each of 10 workers has a `task.min-drivers` target of 64. If the scans fill only that target, there are about `10 × 64 = 640` active splits. Each can hold a scroll context. On three data nodes, an even spread is about `640 / 3 = 214` contexts per node. That's below 500, but extra guaranteed drivers, uneven shard placement, contexts left by failed workers and **other applications** could take it higher. A total below 1,500 doesn't prove that every node is safe.

The HTTP pool allows at most `10 × 25 = 250` simultaneous worker requests for the catalog. **The other scrolls can stay open while they wait**, so the connection limit isn't a limit on contexts. Planning can add requests from the coordinator.

Querying only seven needed indexes reduces each scan to `7 × 5 = 35` splits, or 140 across four queries. Do this before raising the source's scroll limit.

### Example 3: Cassandra planning and scan splits

> [!info] Illustrative
> Built from `CassandraSession.java`, `CassandraTokenSplitManager.java` and their defaults. Assume that none of the token ranges wrap, that they are equal, and that each is large enough to divide. Real ranges are often uneven.

**Partition lookup:** a query has 20, 30 and 5 values for a three-part partition key. The coordinator runs `20 × 30 × 5 = 3,000` lookups, one after another. If you measured 2 ms per lookup, they would take about `3,000 × 2 ms = 6 seconds` before normal scan work. The 2 ms is a placeholder, **not a benchmark**. With three key columns, each partition found makes a separate split.

**Full scan:** 12 Cassandra nodes have 16 tokens each, so there are `12 × 16 = 192` token ranges. Trino gets an estimate of 48,000,000 partitions from Cassandra.

```text
partitions per range = 48,000,000 / 192 = 250,000
pieces per range     = floor(250,000 / 1,024) = 244
total splits         = 192 x 244 = 46,848
```

With `cassandra.split-size=10240`, each range makes `floor(250,000 / 10,240) = 24` pieces. The scan makes `192 × 24 = 4,608` splits. Each one covers more partitions and could time out. Test one large partition and one normal partition before using this setting everywhere.

**Documented:** `cassandra.splits-per-node=64` gives 64 splits for each node, or `12 × 64 = 768` splits. Leave it unset on supported versions.

**Code behaviour:** it replaces the estimate of 48,000,000 with 64 partitions, so each range makes its minimum of one split. The whole scan makes **192** very large splits. That can be worse than too many small ones. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### Example 4: choose a Cassandra batch size

> [!info] Illustrative
> Built from Trino's 100-row batch default and the supplied Cassandra 5.0 batch limits. The 800-byte size is a made-up average of the size that Cassandra counts. Measure real rows, because this can be different from their SQL size.

A batch covers several partitions:

```text
default batch = 100 x 800 bytes = 80,000 bytes
fail limit    = 50 x 1,024      = 51,200 bytes
rows at limit = floor(51,200 / 800) = 64
```

The default batch can be rejected. A test setting of `40` gives `40 × 800 = 32,000` bytes and leaves space for some larger rows. It's still over the warning limit of `5 × 1,024 = 5,120` bytes. Only `floor(5,120 / 800) = 6` average rows fit below that. Don't choose a batch size from averages alone. Measure the largest rows, then use a smaller batch or a proper bulk-loading tool.

### Example 5: catalogs for limited source access

> [!info] Illustrative
> Built from chart 1.45.0's `catalogs`, `envFrom` and `kafka` values, plus the connector properties in 484. This shows only the settings discussed in this file. It isn't a complete production deployment. Combine it with [[04 - Deploying Trino on EKS]] and check the rendered files.

```yaml
# helm-values
envFrom:
  - secretRef:
      name: example-source-credentials

catalogs:
  tpch: null
  tpcds: null
  events: |
    connector.name=kafka
    kafka.nodes=kafka-1.example.com:9093,kafka-2.example.com:9093
    kafka.security-protocol=SSL
    kafka.table-names=streaming.orders
    kafka.table-description-dir=/etc/trino/schemas
    kafka.timestamp-upper-bound-force-push-down-enabled=false
  search: |
    connector.name=opensearch
    opensearch.host=search.example.com
    opensearch.port=9200
    opensearch.tls.enabled=true
    opensearch.security=PASSWORD
    opensearch.auth.user=trino_read
    opensearch.auth.password=${ENV:OPENSEARCH_PASSWORD}
    opensearch.max-http-connections=10
  documents: |
    connector.name=mongodb
    mongodb.connection-url=${ENV:MONGODB_URL}
    mongodb.read-preference=SECONDARY
    mongodb.connections-per-host=10
  profiles: |
    connector.name=cassandra
    cassandra.contact-points=cassandra-1.example.com,cassandra-2.example.com
    cassandra.load-policy.dc-aware.local-dc=analytics
    cassandra.consistency-level=LOCAL_ONE
    cassandra.security=PASSWORD
    cassandra.username=trino_read
    cassandra.password=${ENV:CASSANDRA_PASSWORD}
    cassandra.tls.enabled=true

kafka:
  mountPath: /etc/trino/schemas
  tableDescriptions:
    orders.json: |-
      {
        "tableName": "orders",
        "schemaName": "streaming",
        "topicName": "orders",
        "message": {
          "dataFormat": "json",
          "fields": [
            {
              "name": "order_id",
              "mapping": "order_id",
              "type": "BIGINT"
            },
            {
              "name": "status",
              "mapping": "status",
              "type": "VARCHAR"
            }
          ]
        }
      }
```

The secret named `example-source-credentials` needs `OPENSEARCH_PASSWORD`, `MONGODB_URL` and `CASSANDRA_PASSWORD`. Never put real values in the Helm file. The MongoDB URL must turn on TLS and can include the tags that choose reporting replicas. A truststore holds the certificates that Trino trusts. This example assumes that the sources' certificates are already trusted. If they aren't, mount truststores and set the right properties. If a source requires client certificates, add keystores too.

`SECONDARY` and `LOCAL_ONE` are **choices, not safe defaults**. MongoDB reads can be old. `LOCAL_ONE` waits for one local replica and can also return old data. Make sure the data owners accept this, and check that the replicas have enough capacity. Changing the Cassandra consistency level affects writes too.

This file doesn't set Kafka's consumer properties. For complete results, mount the same client file on **every Trino server**, and refer to it with `kafka.config.resources`. After testing these settings, the file might contain:

```properties
# not-validated: these are Kafka client properties, not Trino properties
auto.offset.reset=none
isolation.level=read_committed
```

Use `read_committed` only if that's the result you need. Keep login details in a protected secret, not in this example.

### Example 6: use a resource group for source queries

> [!info] Illustrative
> Built from the group and selector fields explained in [[07 - Workload Management and Multiple Clusters]]. The numbers are examples, not recommendations. This is only part of a configuration.

```json
{
  "rootGroups": [
    {
      "name": "source-access",
      "softMemoryLimit": "20%",
      "hardConcurrencyLimit": 2,
      "maxQueued": 20
    },
    {
      "name": "other",
      "softMemoryLimit": "80%",
      "hardConcurrencyLimit": 20,
      "maxQueued": 200
    }
  ],
  "selectors": [
    {
      "clientTags": ["source-access"],
      "group": "source-access"
    },
    {
      "group": "other"
    }
  ]
}
```

This lets up to two tagged queries run at once. It doesn't stop a user from leaving out the tag, limit their scans, or know which catalogs they use. Use authentication, source quotas and catalog access rules to enforce the boundary. Plan it with the rest of your resource groups. A separate cluster can be a stronger boundary.

## Recommended starting points

Every item here is a **Rule of thumb**, unless it says **Documented**. They're cautious places to start testing, not promises that the source can handle the load. The setting tables above list defaults, risks and reasons to change them.

| Area | Start here | Why, and what to test |
|---|---|---|
| All sources | Use separate catalogs and source accounts. Allow one large query at a time. | Makes load easier to limit and trace. Raise concurrency slowly while the source stays within its owner's limits. |
| Metadata | Limit searches to one schema. Schedule large metadata scans for quiet times. | Avoids hidden load on the source. Check source metadata calls and planning time. |
| Kafka | Keep `messages-per-split=100000`. Use time **and** safe partition or offset filters. Set a source quota. | Gives a known starting split size. Check quiet partitions, broker disk reads and application lag. |
| Kafka completeness | Test `auto.offset.reset=none` and the isolation level you need. Keep data longer than the whole query can take. | Makes missing offsets visible and helps avoid them. Test deletion and transactions. |
| Elasticsearch, OpenSearch | Choose a small index pattern. Keep `scroll-size=1000`. Lower `max-http-connections` from 25 only if a connection budget needs it. | The index pattern controls shard splits. The pool doesn't limit open scrolls. Compare shard, context and rejection counts. |
| Elasticsearch aggregations | Keep `aggregation-page-size=10000`. Avoid grouping by many values on a live cluster. | Avoids unplanned larger source responses. Compare the results and source cost with a small non-pushed-down test. |
| OpenSearch completeness | Ask the source owner to test `search.default_allow_partial_results=false`. | Helps make incomplete normal searches fail. Test effects on other clients and simulate a shard failure. |
| MongoDB | Create reviewed `_schema` definitions. Use a reporting replica if old data is acceptable. | Prevents bad guesses and protects the primary. Measure replica lag and check that queries use indexes. |
| MongoDB joins | Keep the `5s` dynamic filter wait. Only change it after comparing examined documents with and without waiting. | Filters help only if they arrive early and reduce MongoDB reads. |
| Cassandra | Use the whole partition key, with only a few key combinations. Set the local data center. Use a separate analytics data center if possible. | Avoids broad scans and limits planning work. Count lookup queries and measure live traffic. |
| Cassandra writes | Set `batch-size` from measured batch bytes. Use a bulk-loading tool for large writes. | Many-partition batches can overload nodes. Test warnings, failures and coordinator load. |
| Repeated analytics | Copy changes or snapshots to Iceberg, using a method whose consistency you have checked. | Replaces many source scans with one planned process. Test completeness, age and recovery. |
| Production workload | Use client tags and resource groups. Move to a separate cluster if they can't protect the source. | Limits concurrency and creates a stronger boundary when needed. Test what happens when users don't send tags. |

**Documented:** the Kafka quota feature, OpenSearch partial-result default, Elasticsearch thread pool details and MongoDB stale-read warning come from the vendor pages listed in [Sources](#sources). **Documented** also covers the Trino version requirements and the documented default values. The wider source limits are Rules of thumb because hardware, data and other applications are different.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| A one-hour Kafka query reads days of data | A partition had no message at or after the lower time bound, so Trino used its original start offset. | Use a safe partition or per-partition offset filter. Compare physical input after the change. |
| A Kafka query is missing rows | Offsets expired, timestamps were out of order with forced pushdown, the time zone was wrong, or the scan ended at an older end offset. | Set `auto.offset.reset=none`, turn off forced pushdown, use UTC bounds and check retention. Run a new query if you need newer messages. |
| Kafka returns rolled-back transactions | `isolation.level=read_uncommitted`, the Kafka default | Test `read_committed`, including how open transactions delay reads. |
| Kafka brokers or applications slow down | Many split consumers, reads from old data, or too many requests at the same partition leader | Apply a quota. Reduce data and query concurrency. Then adjust split size. |
| A Kafka table is missing, or only shows internal columns | It isn't in `kafka.table-names`, its file isn't on every server, or the schema registry has no matching subject. | Check names, case, files and registry access. Restart after file changes. |
| A search query returns HTTP 429, or fails after short delays | Search thread pools or queues are full | Reduce query concurrency and index count. Fix expensive filters and aggregations. Don't just increase retry time. |
| An error says that too many scroll contexts are open | Too many scan splits or old contexts, possibly from several clients | Read fewer shards and run fewer queries. Find what left the contexts open. Raise the limit only after checking memory. |
| A search scroll disappears during a query | Processing took longer than the keep-alive time, or a node restarted | Check worker delays and source health. Raise `scroll-timeout` only with a context memory estimate. |
| An OpenSearch query succeeds with fewer rows than expected | Partial search results, or a filter whose indexed values differ from source values | Check failed shards and timed-out requests. Test the partial-results setting. Compare filters and mappings with source documents. |
| A search column is missing, or differs between indexes | Trino used another index's mapping, or skipped its type, date format or duplicate name. | Make templates consistent. Query each mapping version separately. |
| A small-result Elasticsearch aggregation overloads the cluster | The source did the grouping in one large aggregation. | Check the source request and number of groups. Filter it, precalculate it, or test turning off pushdown on a **small** range. |
| A MongoDB query has missing or wrong columns | The definition was guessed from one document, or the documents changed. | Correct `_schema`, allow up to a minute for the cached definition to expire, and test representative documents. |
| More workers don't speed up a MongoDB scan | It's one split. | Use better filters and indexes, or copy the data. Use safe, non-overlapping `UNION ALL` ranges only if the source can handle more scans. |
| A MongoDB text filter scans everything | No suitable index, different collation, or a filter that can't be pushed down | Run MongoDB's `explain` with `simple` collation. Check indexes, filter types and the Trino plan. |
| MongoDB reads old data | A non-primary read preference and replication lag | Use the primary if you need current data, after checking its load. Otherwise, set an acceptable age and check lag. |
| A failed MongoDB or Cassandra insert left data behind | The connector doesn't make the whole insert one transaction. | Count and check the target before you retry. Use stable IDs and a safe recovery process. |
| A Kafka or Cassandra insert fails because retries are enabled | Both insert paths reject query retries. | Use a session or cluster with `retry-policy=NONE`, if allowed. Check that resubmitting won't duplicate data. |
| A Cassandra query stays in planning | One lookup for each combination of partition-key values | Reduce the values, use a suitable table or load the data another way. Count the lookups. |
| A query on `_segment_start`, `_segment_end` or `_segment_count` fails | Code behaviour: these documented Kafka columns don't exist. | Use `_partition_id` and `_partition_offset`. |
| A Cassandra query with a partition key range scans the whole table | Code behaviour: a range doesn't choose partitions. | Use equality or `IN` on every partition key column. |
| A Cassandra scan creates far too many or too few splits | Bad size estimate, small default split size, many token ranges, or misuse of `splits-per-node` | Work out the token ranges and expected pieces. Check `system.size_estimates` and adjust `split-size` in tests. |
| A Cassandra scan times out | Large partitions, too much work for one token range, overload or tombstones | Reduce concurrency and filter by the full key. Check table design, partition sizes and server timeouts before raising client timeouts. |
| A Cassandra insert says a batch is too large | The batch exceeds the cluster's failure threshold | Lower `cassandra.batch-size` based on the largest measured rows. Don't raise the server's limit as the first fix. |

The exact error text can differ by source version. Record the full error and the source-side details.

## Debugging

### Start with four questions

1. **What did Trino send?** Use `EXPLAIN` to check the filter, columns, limit, aggregation and dynamic filter. Then check source logs or traces, where safe. The plan alone might not show the final source request.
2. **How many splits did it create?** Use the Web UI or query details. Compare the number with the rules above, including every scan of the source.
3. **Where is it waiting?** A query that's still planning might be looking up Cassandra partitions, listing metadata or getting offsets. A running query with little Trino CPU use might be waiting for the source.
4. **What else is using the source?** Compare the source's CPU, disk, errors and response times before, during and after the query. Include live applications and other Trino clusters.

`EXPLAIN` doesn't normally run table scans, but planning can still call the source for metadata, mappings and **Cassandra partition lookups**. Planning can also save a missing MongoDB definition in `_schema`, even for a plain `EXPLAIN`. `EXPLAIN ANALYZE` runs the statement, **including writes**. Don't use either one carelessly on a source that's already in trouble.

For a read, start with a tight filter and compare planned work with actual work:

```sql
EXPLAIN
SELECT order_id, status
FROM events.streaming.orders
WHERE _partition_id = 3
  AND _partition_offset >= 1200000
  AND _partition_offset < 1250000;
```

After you check the plan and source capacity, use `EXPLAIN ANALYZE` for the same small query. Compare split count, physical input, scan time and source metrics. `Physical input` may be measured or estimated differently by each connector. For normal search scans, the connector counts returned source documents. For a pushed-down Elasticsearch aggregation, it counts response bytes. Neither measures the source's disk reads. Kafka's count covers message keys and values, not all protocol or network data.

### Check the source

| Connector | Check in Trino | Check in the source |
|---|---|---|
| Kafka | Partition and offset filters, split count, input per split | Byte and request rates, throttling, disk reads, partition leaders, retention, transaction state and application lag |
| Elasticsearch | Aggregation or Top-N in the scan, filter eligibility, shard splits, scroll delay | Search threads, rejections, open contexts, slow logs, shard failures, heap and CPU |
| OpenSearch | Remaining `Aggregate` or `TopN`, filter details, shard splits | The same checks as Elasticsearch, plus **partial responses** |
| MongoDB | One scan split, filters, requested fields, dynamic filter details | `explain`, examined keys and documents, `_schema`, replication lag, cursor and pool use |
| Cassandra | Planning time, requested partition values, splits and rows per split | Query traces for a small test, partition size, tombstones, coordinator load, timeouts and node balance |

Both search clients publish JMX (Java Management Extensions, a system for reading Java metrics) timing data for searches, next scroll pages, counts and 429 delays. Use a JMX tool to find the exact object names on your version. Metric names and monitoring are covered in [[14 - Monitoring and Troubleshooting]].

Don't turn on detailed connector logging for long in production without checking what it records. Debug logs can contain filters, search requests, CQL or document values. Protect and shorten their retention. The search and MongoDB code logs query details at debug level. Cassandra logs some CQL there too. Kafka clients can be noisy. The Kafka documentation suggests `org.apache.kafka=WARN` in `log.properties`.

### Test pushdown safely

1. Choose a small, fixed test set and make sure the source can handle it. On Kafka, use a fixed offset range that won't expire. For changing data, use a separate fixed copy.
2. Run the query and save the result, plan, input and source work.
3. In a **new session**, run `SET SESSION allow_pushdown_into_connectors = false`. Run the same small query. This can cause a **full scan**, even if your test needs only a few rows.
4. Compare the rows, not just the count. Include nulls, zero, negative zero, long strings, mixed types, time boundaries and late messages where relevant.
5. Reset the property and keep the test small. It affects **all connectors** in that session. If results differ, check mappings, data types and source behavior before choosing which one is right.

This session property is hidden in 484, so it isn't in `SHOW SESSION`. The Elasticsearch documentation recommends it when mappings and older documents may not match. Don't use it as a normal production setting.

### Where documentation and code differ in 484

The main text follows the documentation. This table shows where 484's code behaves differently. Documentation pages are under `docs/src/main/sphinx/`. `KAFKA`, `MONGO` and `CASS` mean the `src/main/java/io/trino/plugin/kafka`, `.../mongodb` and `.../cassandra` folders in `plugin/trino-kafka`, `plugin/trino-mongodb` and `plugin/trino-cassandra`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Kafka segment columns | Lists `_segment_start`, `_segment_end` and `_segment_count` (`connector/kafka.md`). | They don't exist (`KAFKA/KafkaInternalFieldManager.java`). | **Queries that use them fail.** Use the partition and offset columns. |
| Kafka `_message_corrupt` | `true` if the message couldn't be decoded, and always `false` without a definition file (`connector/kafka.md`). | Also `true` for every null message value, with or without a definition (`KAFKA/KafkaRecordSet.java`). | **Filtering on it can remove valid tombstones.** It doesn't prove that data is bad. |
| Kafka schema registry formats | The page disagrees with itself. One note says only Avro is supported, but other sections give Protobuf steps and types. (`connector/kafka.md`) | Reads Avro and Protobuf, and rejects inserts for both (`KAFKA/schema/confluent/ConfluentModule.java`). | The main text follows the detailed Protobuf sections. Test Protobuf before you rely on it. |
| `kafka.hide-internal-columns` | `true` (`connector/kafka.md`). | The default is also `true`, but the property's built-in description says "Default is no" (`KAFKA/KafkaConfig.java`). | Trust the page, not the built-in description. |
| `kafka.buffer-size` | A data buffer that must hold at least one message, with one for each worker and data node (`connector/kafka.md`). | Sets each consumer's `receive.buffer.bytes`, and each split has its own consumer. It isn't a limit on message or fetch size. (`KAFKA/DefaultKafkaConsumerFactory.java`) | Raising it may not help with large messages, and uses memory for each consumer. |
| Elasticsearch and OpenSearch types | Types outside the table aren't supported, including `scaled_float` (`connector/elasticsearch.md`, `connector/opensearch.md`). | Also read `scaled_float` as `DOUBLE` and `binary` as `VARBINARY`, among others (`ElasticsearchMetadata.java` and `OpenSearchMetadata.java` in the connectors' plugin folders). | Extra columns may appear. Compare their values with the source before you use them. |
| When MongoDB guesses a schema | At startup (`connector/mongodb.md`). | When a collection without a definition is first needed, including during planning. It then saves the guess. (`MONGO/MongoSession.java`) | **The first query on a collection can decide its columns.** Create the definition before people use it. |
| MongoDB `_schema` access | The account needs write access (`connector/mongodb.md`). | A normal read of a table that already has a definition doesn't write to `_schema` (`MONGO/MongoSession.java`). | A read-only account may work, but it isn't the documented setup. Test metadata, new collections and upgrades. |
| MongoDB local scheduling | `true` lets splits run on the same worker and MongoDB node (`connector/mongodb.md`). | `true` gives no addresses. `false` gives MongoDB's addresses as hints. (`MONGO/MongoClientModule.java`) | **The setting works the other way round.** Check where splits run. |
| MongoDB `ALTER TABLE` | Only renaming a table, and adding or dropping a column (`connector/mongodb.md`). | Also renames columns and changes some types (`MONGO/MongoMetadata.java`, `MONGO/MongoSession.java`). | **A column rename can update a whole collection.** Limit who can change tables. |
| Cassandra range filters | They can be applied only to partition keys (`connector/cassandra.md`). | Partition key ranges don't choose partitions, so every token range is scanned. Suitable clustering ranges work after the full partition key is fixed. (`CASS/CassandraPartitionManager.java`, `CASS/CassandraClusteringPredicatesExtractor.java`) | **A partition key range can scan the whole table.** Use equality or `IN` on every partition key column. |
| Cassandra `splits-per-node` | The number of splits per node, to be overridden only for versions before 2.1.5 (`connector/cassandra.md`). | Replaces the table's total estimated partition count (`CASS/CassandraTokenSplitManager.java`). | **Small values can create huge splits that time out.** Leave it unset. |
| Cassandra deletes | The `WHERE` clause must match whole partitions (`connector/cassandra.md`). | Fully pushed-down clustering filters also work (`CASS/CassandraMetadata.java`, `CASS/util/CassandraCqlUtils.java`). | **A delete can remove part of a partition instead of failing.** Check the matching rows first. |
| Limiting drivers for each task | `task.max-drivers-per-task` is the maximum, and `task.min-drivers-per-task` guarantees a minimum. The page doesn't say which one wins if the maximum is lower. (`admin/properties-task.md`) The `max_drivers_per_task` session property can limit concurrency (`release/release-0.213.md`). | The default executor ignores the session property. The guaranteed minimum wins over a lower maximum. (`core/trino-main/src/main/java/io/trino/execution/executor/dedicated/ThreadPerDriverTaskExecutor.java`) | **The session property doesn't protect a source.** To go below 3, lower both configuration properties. This affects every catalog. |

## Checklist

**Before you connect**

- [ ] The source's owner has agreed to the queries, concurrency and times that Trino can use.
- [ ] The source version is supported by both Trino 484 and its vendor.
- [ ] Each catalog has its own source account with only the access it needs.
- [ ] TLS is on and certificates are checked. Secrets aren't in the Helm values.
- [ ] Catalogs, native query functions and Cassandra's procedure are limited to the right users.
- [ ] Quotas, replicas or a separate data center protect live traffic where possible.

**Tables and results**

- [ ] Kafka descriptions or registry subjects have been checked. The same files are on every Trino server.
- [ ] Kafka retention, transactions, missing offsets, late messages and time zones have been tested.
- [ ] Elasticsearch and OpenSearch mappings are consistent, and important filters return the right rows.
- [ ] OpenSearch partial-result behavior has been tested with its owner.
- [ ] MongoDB's `_schema` entries were reviewed before people used them. Index collation was checked.
- [ ] Cassandra tables are designed for their partition-key filters, and replication and consistency match the data owner's needs.

**Load and performance**

- [ ] The expected splits for each scan were calculated, including self-joins and unions.
- [ ] Cassandra key combinations were counted, along with the coordinator's lookup time.
- [ ] Large queries have a resource group, and someone has tested missing or incorrect client tags.
- [ ] Anyone changing per-task driver limits knows that they affect every catalog and need a worker restart.
- [ ] Source dashboards show the load and response times of **live applications**, not just Trino.
- [ ] Repeated analytics use a copied dataset if source scans aren't safe.

**Writes and recovery**

- [ ] Kafka and Cassandra inserts run with retries off, and a recovery process is ready.
- [ ] MongoDB writes with retries have enough temporary storage. The target is checked after unclear failures.
- [ ] Cassandra batch sizes were tested with real row sizes, not just the default row count.
- [ ] Large MongoDB column changes and Cassandra deletes have been checked by the source owner.
- [ ] No one blindly resubmits an unclear write.

## Sources

Paths are in the Trino repository at tag `484`. The relevant parts were checked on 2026-12-01.

**Trino documentation**, under `docs/src/main/sphinx/`:

- `connector/kafka.md`, `connector/elasticsearch.md`, `connector/opensearch.md`, `connector/mongodb.md`, `connector/cassandra.md` and `connector/procedures-execute.fragment`.
- `admin/properties-task.md` and `release/release-0.213.md` for the task driver settings, and `release/release-484.md` for the Elasticsearch fixes, new pushdown and Cassandra version change.

**Trino source:**

- Kafka, under `plugin/trino-kafka/src/main/java/io/trino/plugin/kafka/`: `KafkaConfig.java`, `KafkaMetadata.java`, `KafkaSplitManager.java`, `KafkaFilterManager.java`, `Range.java`, `KafkaRecordSet.java`, `KafkaInternalFieldManager.java`, `DefaultKafkaConsumerFactory.java`, `DefaultKafkaProducerFactory.java` and `KafkaPageSink.java`. Also the file and Confluent classes in `schema/`, and `DummyRowDecoder.java` in Trino's record decoder library.
- Elasticsearch, under `plugin/trino-elasticsearch/src/main/java/io/trino/plugin/elasticsearch/`: `ElasticsearchConfig.java`, `ElasticsearchMetadata.java`, `ElasticsearchSplitManager.java`, `ElasticsearchQueryBuilder.java`, `ScanQueryPageSource.java`, `AggregateQueryPageSource.java`, `client/ElasticsearchClient.java`, `client/BackpressureRestClient.java` and the classes in `aggregation/`.
- OpenSearch, under `plugin/trino-opensearch/src/main/java/io/trino/plugin/opensearch/`: `OpenSearchConfig.java`, `OpenSearchMetadata.java`, `OpenSearchSplitManager.java`, `OpenSearchQueryBuilder.java`, `ScanQueryPageSource.java`, `client/OpenSearchClient.java`, its request-retry clients and its AWS classes.
- MongoDB, under `plugin/trino-mongodb/src/main/java/io/trino/plugin/mongodb/`: `MongoClientConfig.java`, `MongoClientModule.java`, `MongoMetadata.java`, `MongoSession.java`, `MongoSplitManager.java`, `MongoPageSourceProvider.java`, `MongoPageSink.java`, `TypeUtils.java` and `ptf/Query.java`.
- Cassandra, under `plugin/trino-cassandra/src/main/java/io/trino/plugin/cassandra/`: `CassandraClientConfig.java`, `CassandraClientModule.java`, `CassandraMetadata.java`, `CassandraSession.java`, `CassandraPartitionManager.java`, `CassandraClusteringPredicatesExtractor.java`, `CassandraSplitManager.java`, `CassandraTokenSplitManager.java`, `CassandraRecordSetProvider.java` and `CassandraPageSink.java`.
- Engine: `ThreadPerDriverTaskExecutor.java`, `TaskManagerConfig.java` and `SystemSessionProperties.java` in `core/trino-main`. `ConnectorSplit.java` in `core/trino-spi`. Client versions came from the repository's main `pom.xml` and the connector build files.
- Chart 1.45.0: `charts/trino/values.yaml` and the coordinator and worker deployment templates.

**Vendor pages, all read 2026-12-01:**

- Kafka 4.3: [consumer settings](https://kafka.apache.org/43/configuration/consumer-configs/), [topic settings](https://kafka.apache.org/43/configuration/topic-configs/), [quota operations](https://kafka.apache.org/43/operations/basic-kafka-operations/), [design and quotas](https://kafka.apache.org/43/design/design/) and [the consumer API](https://kafka.apache.org/43/javadoc/org/apache/kafka/clients/consumer/KafkaConsumer.html).
- Elastic: [paging and scroll limits, 8.19](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/paginate-search-results.html), [the scroll API](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/scroll-api.html), [search settings](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/search-settings.html), [search thread pools](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/modules-threadpool.html) and [product support dates](https://www.elastic.co/support/eol).
- OpenSearch: [the scroll API](https://docs.opensearch.org/latest/api-reference/search-apis/scroll/), [the search API](https://docs.opensearch.org/latest/api-reference/search-apis/search/), [search settings](https://docs.opensearch.org/latest/install-and-configure/configuring-opensearch/search-settings/) and [the release schedule](https://opensearch.org/releases/).
- AWS: [OpenSearch Service supported operations](https://docs.aws.amazon.com/opensearch-service/latest/developerguide/supported-operations.html) and [OpenSearch Serverless operations](https://docs.aws.amazon.com/opensearch-service/latest/developerguide/serverless-genref.html).
- MongoDB: [collation](https://www.mongodb.com/docs/manual/reference/collation/), [read preference](https://www.mongodb.com/docs/manual/core/read-preference/), [`$merge`](https://www.mongodb.com/docs/manual/reference/operator/aggregation/merge/) and [support dates](https://www.mongodb.com/legal/support-policy/lifecycles).
- Cassandra: [the 5.0 configuration](https://cassandra.apache.org/doc/5.0/cassandra/managing/configuration/cass_yaml_file.html), [batch statements](https://cassandra.apache.org/doc/5.0/cassandra/developing/cql/dml.html) and [current releases](https://cassandra.apache.org/_/download.html). Java driver 4.17: [load balancing](https://docs.datastax.com/en/developer/java-driver/4.17/manual/core/load_balancing/index.html), [retries](https://docs.datastax.com/en/developer/java-driver/4.17/manual/core/retries/index.html) and [speculative reads](https://docs.datastax.com/en/developer/java-driver/4.17/manual/core/speculative_execution/index.html).

## Self-check questions

1. A Kafka partition has 200,000 offsets to read. How many splits does it create with the default settings?
2. A Kafka query has a lower time bound. Why might it still read a quiet partition from its first offset?
3. Why doesn't a limit of 25 HTTP connections per Trino server mean that each server can only open 25 scroll contexts?
4. Which connector in this file supports dynamic filtering at the source, and when does it skip it?
5. An Elasticsearch query pushes down `sum` on a `BIGINT` column. Is that expected in Trino 484?
6. A Cassandra query has 10, 20 and 5 values for a three-part partition key. How many partition lookups does the coordinator run?
7. Someone sets `cassandra.splits-per-node=64`. What does the documentation say it does, what does the code do, and what should you do on a supported version?
8. Do retries make a MongoDB insert atomic, and can Kafka and Cassandra insert with retries on?

> [!success]- Answers
> 1. **3 splits.** `floor(200,000 / 100,000) + 1 = 3`. The last one is empty.
> 2. If Kafka finds no message at or after that time in the partition, the connector keeps the original start offset and reads the whole partition. Trino removes rows that don't match afterwards.
> 3. Each scan split can keep its own context open between requests. A connection can serve another split while the first split's context stays open. A connection limit isn't a context limit.
> 4. **MongoDB.** It skips dynamic filtering if a limit was already pushed down. The filter also has to be available when the MongoDB query begins.
> 5. **No.** `sum` is only pushed down for `REAL` and `DOUBLE`. `min` and `max` also exclude `BIGINT`, while `count` and `avg` can support it if the other checks pass.
> 6. `10 × 20 × 5 = 1,000` lookups, one at a time. Existing partitions then create scan splits.
> 7. The documentation says it sets 64 splits per node. The code replaces the table's total estimated partition count with 64, so each token range that isn't empty makes one split, which can be very large. Leave it unset, and use `split-size` to change split size.
> 8. **No.** The documentation says MongoDB writes support any retry policy, but its final copy isn't fully atomic. Kafka and Cassandra reject inserts when retries are on.

**Next:** [[12 - Authentication and TLS]]
