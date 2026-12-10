#kafka #connect

# Change Data Capture with Debezium

> [!abstract] What you will learn
> - What log-based change data capture is, how it differs from query-based capture, and what Debezium 3.7.1 adds on top of Kafka Connect.
> - How snapshots work: the `snapshot.mode` options, initial, blocking and incremental snapshots, and the signals that start, pause and stop them.
> - The PostgreSQL connector in depth: logical decoding plug-ins, replication slots, publications, why WAL grows when the connector is down or slow, heartbeats, replica identity, failover, permissions, and what changes on Amazon RDS and Aurora.
> - The MySQL connector in depth: binlog settings, GTIDs, the schema history topic and the settings it must have, snapshot locking, permissions, and binlog retention on RDS and Aurora.
> - The change event format (envelope, `before`, `after`, `op`, `source`, tombstones, transaction metadata) and how Debezium names topics.
> - The `ExtractNewRecordState` and outbox `EventRouter` transforms, delivery guarantees and exactly-once support as Debezium documents them, and what happens when offsets or the database log position are lost.
> - Tuning settings with defaults, how to protect the source database, and a failure-modes table with the dangerous cases first.
> - Where the Debezium 3.7.1 documentation and code disagree.

## Summary

Change data capture (CDC) means turning every committed insert, update and delete in a database into an event that other systems can consume. Debezium is a set of Kafka Connect source connectors that does this by reading the database's own transaction log: the write-ahead log (WAL) in PostgreSQL and the binary log (binlog) in MySQL. This series pins Debezium 3.7.1.Final, which is built against Kafka 4.3.1 (`pom.xml`, `version.kafka`); the rest of the series pins Kafka 4.3.2, a patch release of the same line. Debezium is Apache License 2.0 (`LICENSE.txt`).

A Debezium connector always runs one task ([[08 - Connect Architecture]]). On first start it takes a snapshot: it reads the current content of the captured tables and emits a `read` event per row. It then streams changes from the log position it recorded at the start of the snapshot, so nothing committed in between is missed. Each event carries the row before and after the change, the operation, and source metadata such as the log position and transaction ID. By default each table gets its own topic, named `<topic.prefix>.<schema or database>.<table>`.

The hard parts are on the database side. PostgreSQL keeps WAL for a replication slot until the connector confirms it, so a stopped or slow connector makes WAL grow on the primary until the disk is full. Dropping the slot frees the disk but breaks the connector's position. MySQL keeps binlog files only for a retention period, so a connector stopped for longer than that cannot resume. MySQL also needs a schema history topic that must never be deleted, compacted or partitioned. Most production incidents with Debezium come from these three things, and this file puts them first.

Debezium's documented guarantee is at-least-once: after a crash some events are emitted again. Exactly-once is available through Kafka Connect's exactly-once source support for the PostgreSQL and MySQL connectors, with a warning from Debezium itself about its correctness. Data formats and transforms in general are in [[09 - Connect Data Handling]], offsets and exactly-once in [[10 - Connect Delivery Guarantees]], running the workers in [[11 - Running Connect]], and the JDBC source, which uses query-based capture, in [[14 - Other Common Connectors]].

## Vocabulary

This file reuses the Kafka glossary in [[01 - How Kafka Works]] and the Connect glossary in [[08 - Connect Architecture]] unchanged: worker, connector, task, source offset, offset topic, converter, transform (SMT), predicate, config provider, Connect leader. The table adds the CDC terms.

| Term | Meaning in this series | Deeper in |
|---|---|---|
| Change data capture (CDC) | Producing an event for every committed row change in a database. | this file |
| Log-based CDC | CDC that reads the database's transaction log. What Debezium does. | this file |
| Query-based CDC | CDC that repeatedly runs `SELECT` queries, usually on a timestamp or incrementing column. What the JDBC source does. | this file, [[14 - Other Common Connectors]] |
| WAL (write-ahead log) | PostgreSQL's transaction log. Every change is written here before the data files. | this file |
| LSN (log sequence number) | A position in the PostgreSQL WAL. The PostgreSQL connector's source offset. | this file |
| Logical decoding | The PostgreSQL feature that turns WAL records into row changes for a client. | this file |
| Output plug-in | The server-side code that formats logical decoding output: `pgoutput` (built into PostgreSQL 10 and later) or `decoderbufs` (Debezium's). | this file |
| Replication slot | A named, persistent PostgreSQL object that remembers how far one consumer has read and keeps the WAL that consumer still needs. | this file |
| Publication | A PostgreSQL object listing which tables `pgoutput` sends changes for. | this file |
| Replica identity | A per-table PostgreSQL setting that decides which old column values are written to the WAL for updates and deletes. | this file |
| Binlog (binary log) | MySQL's log of committed changes, used for replication and by Debezium. | this file |
| GTID (global transaction identifier) | A MySQL ID that names each transaction uniquely across a replication topology. | this file |
| Schema history topic | A single-partition Kafka topic in which the MySQL connector records every DDL (data definition language: `CREATE`, `ALTER`, `DROP`) statement with its binlog position. Internal to the connector. | this file |
| Snapshot | Reading the current content of tables and emitting a `read` event per row. Initial, blocking or incremental. | this file |
| Signal | A command sent to a running connector, for example "snapshot these tables", through a table, a Kafka topic, JMX (Java Management Extensions, the JVM's management interface) or a file. | this file |
| Change event | One Debezium record: a key (the row's primary key) and a value (the envelope). | this file |
| Envelope | The value structure `before`, `after`, `source`, `op`, `ts_ms` and optionally `transaction`. | this file |
| Tombstone | A record with a key and a `null` value, which tells log compaction to drop the key ([[04 - Storage and Retention]]). | this file |
| Topic prefix (`topic.prefix`) | The logical name of the captured server. Prefixes every topic name and is part of the source partition in the offset topic. | this file |

## Log-based versus query-based CDC

Debezium's features page lists what log-based capture gives you compared with polling or dual writes: all changes are captured, delay is "in the millisecond range" for MySQL and PostgreSQL without frequent polling, no change to the data model such as a "Last Updated" column, deletes are captured, and old row state and metadata such as the transaction ID can be included (`documentation/modules/ROOT/pages/features.adoc`).

| Question | Log-based (Debezium) | Query-based (JDBC source, [[14 - Other Common Connectors]]) |
|---|---|---|
| How changes are found | Reads the transaction log through the replication protocol | Runs `SELECT ... WHERE updated_at > ?` or `WHERE id > ?` on a schedule |
| Deletes | Captured, with the old row if replica identity allows | Not visible: a deleted row simply stops appearing |
| Intermediate states | Every committed change, in commit order | Only the state at poll time; two updates between polls become one |
| Schema requirements | None on the tables (PostgreSQL needs a primary key or replica identity for useful updates and deletes) | A reliable timestamp or strictly increasing column on every table |
| Load on the database | One replication connection reading the log; snapshot queries at start | Repeated queries, often full or index range scans |
| Setup on the database | Server settings (`wal_level`, binlog format), privileges, slots or binlog retention | A read-only database user |
| Risk to the database | WAL or binlog retention: a stopped consumer can fill the primary's disk (PostgreSQL) | Query load; no retention risk |
| Transaction metadata | Available (`txId`, LSN, GTID) | Not available |

**Rule of thumb**: choose log-based CDC when you need deletes, every change, or low delay, and when the database team agrees to run replication slots or binlog retention. Choose query-based capture when you only need periodic copies of tables and cannot get replication privileges.

## How Debezium runs on Kafka Connect

```mermaid
flowchart LR
  subgraph db["Source database"]
    LOG["WAL or binlog"]
    TBL["Tables (snapshot reads)"]
    SIG["Signal table (optional)"]
  end
  subgraph w["Connect worker"]
    T["Debezium task (the only task)"]
    Q["In-memory queue max.queue.size"]
    P["Task producer (Connect)"]
    HP["Schema history producer and consumer (MySQL, own clients)"]
  end
  subgraph k["Kafka"]
    DT["Data topics prefix.schema.table"]
    OFF["Connect offset topic"]
    SH["Schema history topic (MySQL)"]
    HB["Heartbeat, transaction, schema change topics"]
  end
  LOG -- "replication stream" --> T
  TBL -- "SELECT during snapshot" --> T
  SIG -. "signals" .-> T
  T --> Q --> P --> DT
  P --> HB
  P -. "source offset (LSN, binlog position)" .-> OFF
  T --> HP --> SH
  T -. "after offset commit: confirm LSN to the slot" .-> LOG
```

What this picture means in practice:

- **One task per connector.** `tasks.max` is accepted but ignored: "The PostgreSQL connector always uses a single task" and the MySQL connector "always uses a single task" (`postgresql.adoc`, `ref-mariadb-mysql-rqd-connector-cfg-props.adoc`). Throughput of one connector is the throughput of one thread reading one log. To scale, split the tables across several connectors, each with its own slot or server ID.
- **A queue between reading and producing.** The connector reads the log on its own thread into a blocking queue (`max.queue.size`, default 8192 records). Connect's `poll()` drains up to `max.batch.size` (default 2048) records at a time. When Kafka is slow or down, the queue fills and the connector stops reading the log, which is how back-pressure reaches the database ("Kafka becomes unavailable" in `postgresql.adoc`).
- **Debezium's own Kafka clients.** The MySQL connector writes the schema history topic with its own producer and reads it with its own consumer, configured with `schema.history.internal.kafka.bootstrap.servers` and the pass-through prefixes `schema.history.internal.producer.` and `schema.history.internal.consumer.` (`ref-connector-pass-through-database-history-properties-for-configuring-producer-and-consumer-clients.adoc`). These do not inherit the worker's security settings. The Kafka signal channel creates another consumer (`signal.kafka.bootstrap.servers`).
- **Confirming the position to the database happens after Kafka has the data.** Connect calls the task's `commit()` after it has written source offsets to the offset topic, every `offset.flush.interval.ms` (default 60000 ms, [[08 - Connect Architecture]]). Only then does the PostgreSQL connector flush the LSN to the replication slot (`BaseSourceTask.commit`, `PostgresStreamingChangeEventSource.commitOffset`). So the slot normally lags Kafka by up to a minute, and the database keeps that much WAL even when everything is healthy.

Versions: the Debezium 3.7 release page lists Java 17 or later for connectors, Kafka Connect 3.1 and later, PostgreSQL 14 to 18 and MySQL 8.0, 8.4 and 9.7 as tested (debezium.io/releases/3.7, read 2026-12-10). Kafka 4.x Connect also needs Java 17 ([[08 - Connect Architecture]]).

## Snapshots

### Why a snapshot is needed

The log does not hold the whole history: PostgreSQL "normally purges write-ahead log (WAL) segments after some period of time" and MySQL "is typically set up to purge binlogs after a specified period of time" (`postgresql.adoc`, `shared-mariadb-mysql.adoc`). So the first time a connector starts it reads the tables themselves, then streams from the log position it noted before reading.

### The initial snapshot, step by step

PostgreSQL (`postgresql.adoc`, "Snapshots"):

1. Start a transaction with the isolation level from `snapshot.isolation.mode`.
2. Read the current position in the WAL.
3. Scan the tables and emit a `read` event (`op: r`) per row.
4. Commit the transaction.
5. Record the completed snapshot in the offsets.

If the connector stops between steps 1 and 5, it starts the whole snapshot again on restart. After step 5 it streams from the position read in step 2.

MySQL does the same with locks around the position read (`shared-mariadb-mysql.adoc`, "Initial snapshots that use a global read lock"): it takes a global read lock (`FLUSH TABLES WITH READ LOCK`) to block writes, starts a `REPEATABLE READ` consistent-snapshot transaction, reads the binlog position and the schemas of all tables, writes them to the schema history topic, releases the global lock, then scans the tables inside the transaction. Where global read locks are not allowed, as on Amazon RDS and Aurora, it takes table-level locks instead, which needs the `LOCK TABLES` privilege, and the table-lock workflow releases them only after all tables are read ("Initial snapshots that use table-level locks", steps 7 to 9).

> [!danger] On RDS and Aurora MySQL the initial snapshot blocks writes to captured tables for its whole duration
> With table-level locks, the code cannot release the locks early: "Tables were locked explicitly, but to get a consistent snapshot we cannot release the locks until we've read all tables" (`BinlogSnapshotChangeEventSource.releaseSchemaSnapshotLocks`). A one-hour snapshot means one hour without writes to those tables. Use `snapshot.locking.mode=none`, which the docs say is safe "_only_ if no schema changes occur while the snapshot is running", or skip the data snapshot (`no_data`) and run an incremental snapshot instead. The log line `Writes to MySQL tables prevented for a total of ...` reports the actual time.

### `snapshot.mode`

Default `initial` for both connectors (`PostgresConnectorConfig.SNAPSHOT_MODE`; MySQL advanced properties).

| Value | What it does | When to use |
|---|---|---|
| `initial` (default) | Snapshot if there are no stored offsets, then stream. With offsets, stream from them. | Normal start of a new connector. |
| `initial_only` | Snapshot, then stop without streaming. | One-off copies. |
| `no_data` (`schema_only` is the deprecated name) | No data snapshot. PostgreSQL: streams from the stored LSN, or from the slot's creation point if none. MySQL: still captures table structures into schema history, but emits no `read` events. | Only "when you know that all data of interest is still reflected in the WAL" (PostgreSQL), or when an incremental snapshot will follow. |
| `when_needed` | Snapshot only if there are no offsets, or if the stored position is no longer available on the server. | When an automatic re-snapshot is better than a failed connector. See the warning below. |
| `always` | Snapshot on every start. | PostgreSQL docs suggest it after promoting a new primary without failover slots. Rarely right otherwise. |
| `recovery` (MySQL; `schema_only_recovery` deprecated) | Rebuild a lost or corrupted schema history topic from the current table definitions, then stream from the stored offset. | Only if no schema change happened since the connector stopped ("Do not use this mode ... if schema changes were committed to the database after the last connector shutdown"). |
| `configuration_based`, `custom` | Behaviour from `snapshot.mode.configuration.based.*` properties, or a custom `Snapshotter` class. | Special cases. |

> [!warning] `when_needed` hides gaps by re-reading everything
> When the stored position is gone, `when_needed` resets the offsets and takes a new snapshot (`BaseSourceTask.validateSchemaHistory`: "The last recorded offset is no longer available but we are in ... snapshot mode. Attempting to snapshot data to fill the gap."). No change is lost from the final state, but deletes made during the gap are never emitted, every row is emitted again as a `read`, and a large table means a long, heavy snapshot. With `initial`, the connector fails instead and a person decides. **Rule of thumb**: keep `initial` in production and alert on the failure; choose `when_needed` only for small tables where an automatic re-snapshot is cheap.

### PostgreSQL snapshot isolation and locking

`snapshot.isolation.mode` (default `serializable`) chooses the transaction for the snapshot. In the code, when the connector has just created the slot, it uses `REPEATABLE READ` with the snapshot exported by slot creation, whatever the setting; otherwise `serializable` becomes `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE, READ ONLY, DEFERRABLE` and the other values become `REPEATABLE READ`, `READ COMMITTED` or `READ UNCOMMITTED`, all `READ ONLY` (`PostgresSnapshotChangeEventSource.snapshotTransactionIsolationLevelStatement`). `snapshot.locking.mode` defaults to `none`; `shared` takes `LOCK TABLE ... IN ACCESS SHARE MODE` while schemas are read (`SharedSnapshotLock.java`). The docs warn that `none` must not be used "if schema changes might occur during the snapshot".

Whatever the mode, the snapshot is one long transaction that reads every captured table. **Rule of thumb** from PostgreSQL's normal behaviour: a long transaction keeps the tables it has read locked against `ALTER TABLE` until it ends and holds back vacuum's cleanup of old row versions, so run large initial snapshots off-peak or use incremental snapshots.

### Incremental snapshots

An incremental snapshot reads tables in chunks while streaming continues (`con-connector-incremental-snapshot.adoc`, design DDD-3):

- Each table is sorted by primary key and read in chunks of `incremental.snapshot.chunk.size` rows (default 1024).
- For each chunk the connector opens a "snapshot window" by writing a watermark to the signal table, reads the chunk into memory, and closes the window with another watermark. While the window is open, a streamed change to a row in the buffered chunk replaces the buffered `read` event, so a stale snapshot row never overwrites a newer change.
- Progress is kept in the offsets, so an interrupted incremental snapshot resumes where it stopped.
- You can start one at any time, for example after adding a table to `table.include.list`, with the `execute-snapshot` signal.

Requirements and limits:

- A signal table that the connector can write to, because watermarks are written there. `incremental.snapshot.watermarking.strategy=insert_delete` (default `insert_insert`) keeps that table from growing.
- Read-only alternatives: PostgreSQL 13 and later with `read.only=true` uses transaction IDs as watermarks; MySQL with `read.only=true` uses executed GTID sets and needs GTIDs enabled.
- PostgreSQL "does not support schema changes while an incremental snapshot is running". MySQL has `incremental.snapshot.allow.schema.changes` (default `false`).
- Tables need a primary key, or a `surrogate-key` given in the signal.

### Blocking snapshots and parallel snapshots

A blocking snapshot is an initial snapshot triggered at run time: streaming stops, the listed tables are snapshotted, streaming resumes. It is faster than an incremental snapshot for a large new table, but the docs warn that events between the signal and the stop "might" be emitted again after the snapshot (`con-connector-blocking-snapshot.adoc`).

`snapshot.max.threads` (default 1) parallelises the initial snapshot by splitting tables into primary-key chunks. The docs mark chunk-based parallel snapshots as incubating, "subject to change without notice" (`con-connector-chunk-based-parallel-snapshots.adoc`). More threads mean more concurrent queries on the source.

### Signals

Signals start and control snapshots and a few other actions (`documentation/modules/ROOT/pages/configuration/signalling.adoc`).

| Channel | How you send | Setup | Notes |
|---|---|---|---|
| `source` (enabled by default) | `INSERT` into the signal table | Table with columns `id`, `type`, `data`; `signal.data.collection` set; connector user has `INSERT` on it; with `pgoutput` the table must be in the publication | Required for incremental snapshot watermarks, except read-only mode. |
| `kafka` | Produce to `signal.kafka.topic` (default `<topic.prefix>-signal`); the record key "must match the value of the `topic.prefix`" | Add `kafka` to `signal.enabled.channels`; set `signal.kafka.bootstrap.servers`; topic with one partition | Debezium creates its own consumer for it. |
| `jmx`, `file`, custom | JMX operation, a file, or your own class | Add to `signal.enabled.channels` | |

Signal types: `execute-snapshot` (type `incremental` or `blocking`, a list of table regular expressions, optional `additional-conditions` filters), `stop-snapshot`, `pause-snapshot`, `resume-snapshot`, `log`, and for MySQL `set-binlog-position`. "With the exception of the `source` channel, Debezium signaling channels do not implement retry policies", so check that a signal took effect, for example with notifications or the snapshot metrics.

Example: start an incremental snapshot of two tables through the signal table.

```sql
INSERT INTO debezium.signals (id, type, data)
VALUES ('2026-12-10-orders-backfill', 'execute-snapshot',
        '{"data-collections": ["public.orders", "public.order_lines"], "type": "incremental"}');
```

> [!warning] Anyone who can write to a signal channel can make the connector re-read tables
> A signal table or signal topic is a control interface. Restrict `INSERT` on the table and write access to the topic to the people and the connector principal that need it.

## The PostgreSQL connector in depth

### How it reads changes

PostgreSQL's logical decoding, available since 9.4, extracts committed changes from the WAL and passes them through an output plug-in (`postgresql.adoc`, "Overview"). The connector opens a replication connection with the PostgreSQL JDBC driver (42.7.13 in this release, `pom.xml`), attaches to a replication slot, and receives the changes in commit order. Each change carries its LSN, which becomes the source offset.

The connector's offset in the Connect offset topic is keyed by the connector name and the source partition `{"server": "<topic.prefix>"}` (`PostgresPartition.java`). The value holds `lsn`, `lsn_proc` (last completely processed LSN), `lsn_commit` (last commit LSN), `txId` and `ts_usec`, plus snapshot flags (`SourceInfo.java`, `PostgresOffsetContext.java`). Changing `topic.prefix` therefore also loses the offset: the docs say "Do not change the value of this property".

Limits of logical decoding that the docs list (`postgresql.adoc`, "Overview"):

- DDL is not decoded, so there are no schema change events. The connector refreshes its in-memory table schema when the shape of incoming rows changes (`schema.refresh.mode`).
- `pgoutput` "does not capture values for generated columns".
- Only UTF-8 databases are supported.
- Primary key columns come from JDBC metadata, not from the stream. The docs give a procedure for changing a primary key definition: make the database read-only, let Debezium catch up, stop it, change the key, restart.

### Output plug-ins: `pgoutput` or `decoderbufs`

| | `pgoutput` | `decoderbufs` |
|---|---|---|
| Who maintains it | PostgreSQL community; built into PostgreSQL 10 and later | Debezium community; C extension compiled and installed on the server |
| Install | Nothing to install | `shared_preload_libraries = 'decoderbufs'` and a build per server version |
| Managed services (RDS, Aurora, Cloud SQL, Azure) | Supported; the docs say set `plugin.name=pgoutput` | Not installable on RDS: the RDS page lists `test_decoding` and `wal2json` as shipped plug-ins besides `pgoutput` |
| Table selection | A publication on the server | Filtering in the connector |
| Logical decoding messages (`op: m`) | PostgreSQL 14 and later | |

> [!warning] The default `plugin.name` is `decoderbufs`
> In the community build, `plugin.name` defaults to `decoderbufs` (`postgresql.adoc`; `PostgresConnectorConfig.PLUGIN_NAME`). On RDS, Aurora and most managed services you must set `plugin.name=pgoutput` explicitly, or the connector cannot create its slot.

### Replication slots

A replication slot is PostgreSQL's record of one consumer's position. The docs put the key property plainly: "Replication slots are guaranteed to retain all WAL entries that are required for Debezium even during Debezium outages" (`postgresql.adoc`, "Configuring replication slot"). The connector uses the slot named by `slot.name` (default `debezium`) and creates it at start if it does not exist and the user has the privileges.

| Setting | Default | Meaning |
|---|---|---|
| `slot.name` | `debezium` | Must be unique per connector. Lower-case letters, digits and underscore. |
| `slot.drop.on.stop` | `false` | Drop the slot on a graceful stop. "Set to `true` in only testing or development environments." |
| `slot.failover` | `false` | Create a failover slot (PostgreSQL 17 and later). |
| `slot.max.retries` / `slot.retry.delay.ms` | 6 / 10000 | Retries when the slot is busy or unreachable at start. |
| `offset.mismatch.strategy` | `no_validation` | What to do when the stored LSN and the slot's confirmed position differ at start (below). |

Two columns of `pg_replication_slots` tell you where a slot stands (`postgresql.adoc`, "WAL disk space consumption"): `confirmed_flush_lsn` is the position the connector has confirmed; `restart_lsn` is "the LSN of the oldest WAL that the connector might require". WAL older than `restart_lsn` can be removed.

> [!danger] Never share a slot between connectors
> "When multiple connectors share a slot, PostgreSQL delivers each change event to only one of the competing consumers ... PostgreSQL provides no warnings when this misconfiguration occurs, making the data loss silent" (`postgresql.adoc`, "Setting up multiple connectors for the same database server"). In practice a second connector on an active slot fails with "replication slot ... is active" and the code adds a hint about distinct slot names (`PostgresReplicationConnection.startStreaming`), but a slot that alternates between two connectors loses data. Give every connector its own `slot.name` and its own `publication.name`.

### Why WAL grows, and how to bound it

WAL is retained from the slot's `restart_lsn` onward. It grows when the connector does not confirm new positions:

| Cause | What happens | Fix |
|---|---|---|
| Connector stopped, failed, paused, or its task unassigned | No confirmation at all; WAL grows at the database's full WAL rate. This includes the Connect scheduled rebalance delay of up to 5 minutes after a worker crash ([[08 - Connect Architecture]], worked example 2). | Alert on slot lag; restart quickly; tune `scheduled.rebalance.max.delay.ms`. |
| Connector slower than the write rate | Lag and WAL grow steadily. | Find the bottleneck: Kafka produce, converters, transforms, or one huge transaction. Split tables across connectors. |
| Busy database, quiet captured tables | The connector reads WAL but emits nothing, so no offsets are committed and no LSN is confirmed (`postgresql.adoc`, "WAL disk space consumption"). | `heartbeat.interval.ms` so offsets move. |
| Several databases in one instance, captured database quiet | WAL is shared by all databases, but the slot only sees events of its own database, so it never advances. | Heartbeats plus `heartbeat.action.query` that writes to a heartbeat table in the captured database. |
| Idle RDS instance | RDS writes to its own system tables about every 5 minutes, invisible to the connector (`postgresql.adoc`, tip for RDS). | Same as above. |
| `lsn.flush.mode=manual` (or deprecated `flush.lsn.source=false`) | The connector never confirms. | Only with an external process that advances the slot. |
| Connector deleted, slot left behind | Slot is inactive forever. | Drop the slot when you retire a connector, after confirming nothing needs it. |

Heartbeats need care with `pgoutput`: "you must add the table to the PostgreSQL publication specified by the publication.name property" unless the publication is `FOR ALL TABLES` (`postgresql.adoc`). Heartbeat records go to topic `__debezium-heartbeat.<topic.prefix>` (`topic.heartbeat.prefix`, default `__debezium-heartbeat`).

The ceiling is a PostgreSQL setting, not a Debezium one. `max_slot_wal_keep_size` (default -1, unlimited) caps the WAL that slots may retain; if a slot's `restart_lsn` falls further behind, "the standby using the slot may no longer be able to continue replication due to removal of required WAL files" (PostgreSQL documentation, runtime-config-replication, read 2026-12-10). For Debezium that means the connector loses its position and needs a new snapshot, but the primary keeps running. The current PostgreSQL docs also list `idle_replication_slot_timeout` (default 0, off), which invalidates slots inactive for longer than the timeout.

> [!warning] The Debezium page names the wrong PostgreSQL setting
> `postgresql.adoc` ("Replication parameters and performance considerations") says "you can set `wal_keep_size` to limit the maximum WAL size of a replication slot". PostgreSQL documents `wal_keep_size` as the *minimum* WAL kept for standbys (default 0). The setting that limits slot retention is `max_slot_wal_keep_size`.

> [!question] Verify against current documentation
> Whether `max_slot_wal_keep_size` and `idle_replication_slot_timeout` can be changed on your RDS or Aurora engine version, and in which PostgreSQL version `idle_replication_slot_timeout` first appeared, were not checked against AWS pages for this file.

**Rule of thumb** for choosing a cap: set `max_slot_wal_keep_size` below the free WAL disk space, so that a stuck connector costs you a re-snapshot rather than the primary. Worked example 1 shows the arithmetic. This trades the database's availability for the connector's continuity; agree it with the database owners.

### Publications (`pgoutput` only)

With `pgoutput`, PostgreSQL sends changes only for tables in the publication named by `publication.name` (default `dbz_publication`). `publication.autocreate.mode` decides what the connector does (`postgresql.adoc`):

| Value | Behaviour |
|---|---|
| `all_tables` (default) | Use the publication if it exists; otherwise run `CREATE PUBLICATION <name> FOR ALL TABLES`. |
| `filtered` | Create or `ALTER PUBLICATION ... SET TABLE` to exactly the tables matched by the include and exclude lists. Needs table ownership (below). Recommended by the docs for CrunchyBridge-style permission limits. |
| `no_tables` | Create an empty publication if none exists. |
| `disabled` | Never create; fail if the publication is missing. |

If `skipped.operations` is set (default `t`, truncate), the connector adds `WITH (publish = '...')` so PostgreSQL does not even send the skipped operations.

> [!danger] A `FOR ALL TABLES` publication can make application `UPDATE` and `DELETE` statements fail
> PostgreSQL: "Tables with a replica identity defined as `NOTHING`, `DEFAULT` without a primary key, or `USING INDEX` with a dropped index, cannot support `UPDATE` or `DELETE` operations when included in a publication replicating these actions. Attempting such operations will result in an error on the publisher" (PostgreSQL documentation, logical-replication-publication, read 2026-12-10). The default `all_tables` publication includes every table in the database, including tables Debezium does not capture. One table without a primary key then rejects updates and deletes from your application. Prefer a publication created by the database team for the captured tables only, with `publication.autocreate.mode=disabled` or `filtered`.

### Replica identity and TOAST

Replica identity decides what the `before` field of updates and deletes contains (`postgresql.adoc`, "Replica identity"):

| `REPLICA IDENTITY` | `before` in update and delete events |
|---|---|
| `DEFAULT` (PostgreSQL's default) | Primary key columns only; for updates, only key columns whose value changed. Tables without a primary key: per the Debezium page, only create events are emitted (and see the publication danger above). |
| `FULL` | All columns. Larger WAL. |
| `USING INDEX <index>` | The columns of that unique index. |
| `NOTHING` | Nothing. |

Values larger than about 8 KB are stored out of line (TOAST, The Oversized-Attribute Storage Technique). An unchanged TOASTed column that is not part of the replica identity is not in the WAL for an update, so the connector emits the placeholder from `unavailable.value.placeholder` instead of the value (`postgresql.adoc`, "Toasted values"). Sinks that write whole rows must handle that placeholder, or the table needs `REPLICA IDENTITY FULL`.

**Rule of thumb**: use `REPLICA IDENTITY FULL` only for tables where consumers need the full old row or where TOAST placeholders are a problem. It increases WAL volume for every update and delete on that table.

### Permissions

From `postgresql.adoc` ("Setting up permissions", "Setting privileges to enable Debezium to create PostgreSQL publications", "Configuring PostgreSQL to allow replication"):

| Need | Privilege |
|---|---|
| Replication connection and slot | `REPLICATION` and `LOGIN` on the role; on RDS, membership of `rds_replication` |
| Snapshot | `SELECT` on captured tables |
| Create a publication | `CREATE` on the database; to add a table to a publication the user must own it, which the docs solve with a shared owner role |
| Signal and heartbeat tables | `INSERT` (and `DELETE` for `insert_delete` watermarking, as a **Rule of thumb** from how that strategy removes rows) |
| Network | A `pg_hba.conf` `replication` entry for the connector's address (self-managed servers) |

The docs advise against superuser: it "potentially exposes your PostgreSQL data to unauthorized access". **Rule of thumb**: have the database team create the slot and the publication, and give the connector only `REPLICATION`, `LOGIN`, `SELECT` and `INSERT` on the signal table. That removes the need for `CREATE` and table ownership.

### Failover and replication slots

What happens to the slot when the primary fails depends on the PostgreSQL version (`postgresql.adoc`, "Supported PostgreSQL topologies" and "Cluster failures"):

| Version | Slots after failover | What you do |
|---|---|---|
| 15 or earlier | Slots exist only on the primary and are not copied to standbys | Create the slot on the new primary before writes resume, then re-snapshot (`snapshot.mode=always` per the docs) because changes between promotion and slot creation are not in any slot. |
| 16 | Slots can exist on standbys but are not synchronised automatically | Advance the standby slot manually and periodically. |
| 17 and later | Failover slots: `slot.failover=true`, plus `synchronized_standby_slots` on the primary naming the standby's physical slot | After promotion the connector continues from the synchronised slot. The docs say: pause the connector, verify the slot, update connection settings, resume. "Do not drop or re-create the failover replication slot." |

The Debezium docs add: "Some managed PostgreSQL services (for example, AWS RDS and GCP CloudSQL) use disk replication to implement replication to a standby. As a result, these services automatically replicate the replication slot so that it is available after a failover."

> [!question] Verify against current documentation
> The AWS pages read for this file (2026-12-10) do not state what happens to logical slots during an RDS Multi-AZ instance failover or an Aurora writer failover. The RDS slot synchronisation feature (RDS for PostgreSQL 17, `sync_replication_slots=1`, `rds.logical_slot_sync_dbname`, `hot_standby_feedback=1`, `synchronized_standby_slots`) is documented for read replicas. Test a failover in a non-production copy and compare `pg_replication_slots` before and after.

### Amazon RDS and Aurora PostgreSQL

From AWS pages read 2026-12-10 (RDS "Performing logical replication for Amazon RDS for PostgreSQL"; Aurora "Setting up logical replication for your Aurora PostgreSQL DB cluster" and "Overview of PostgreSQL logical replication with Aurora"):

| Topic | RDS for PostgreSQL | Aurora PostgreSQL |
|---|---|---|
| Turn on | Static parameter `rds.logical_replication=1` in the DB parameter group, then reboot | `rds.logical_replication=1` in a custom DB cluster parameter group, then reboot the writer; check `SHOW wal_level` returns `logical` |
| Roles | `rds_superuser` to turn it on; `rds_replication` "to manage logical slots and to stream data using logical slots" | `rds_superuser` for setup |
| Plug-in | `pgoutput`; RDS lists `test_decoding` and `wal2json` as shipped plug-ins | `pgoutput` by default; `wal2json` also available |
| WAL storage | Instance storage: "If you set up a logical replication slot and don't read from the slot, data can be written and quickly fill up your DB instance's storage" | Aurora storage; AWS warns an inactive slot "prevents the vacuum from removing obsolete tuples" |
| Other | Changing the parameter "can increase WAL generation" | Logical decoding from read replicas (PostgreSQL 16 feature) "isn't supported on Aurora PostgreSQL" |

Debezium's own RDS notes (`postgresql.adoc`, "PostgreSQL on Amazon RDS"): set `plugin.name=pgoutput`; grant `rds_replication` to the connector user; grant `SELECT` for snapshots; IAM authentication through `database.connection.factory.class=io.debezium.connector.postgresql.connection.PostgresAwsIamConnectionFactory` with the AWS Advanced JDBC Wrapper on the classpath. The connector's role check accepts membership of `rds_superuser`, `rdsadmin`, `rdsrepladmin` or `rds_replication` in place of the `REPLICATION` attribute, and only logs an error (`Postgres roles LOGIN and REPLICATION are not assigned to user`) if none applies (`PostgresConnector.checkLoginReplicationRoles`).

AWS says that after a blue/green switchover "AWS Database Migration Service (AWS DMS) replication tasks can't resume because the checkpoint from the blue environment is invalid in the green environment" (RDS blue/green considerations, read 2026-12-10). **Rule of thumb**: treat a Debezium connector the same way. A blue/green switchover or major version upgrade means a new slot on the new instance and a planned re-snapshot or the Debezium upgrade procedure below.

### Upgrading PostgreSQL

The documented procedure (`postgresql.adoc`, "Upgrading PostgreSQL") boils down to: stop writes; let the connector drain the slot and check the flushed LSN; stop the connector; drop the slot; upgrade; create the slot manually before writes resume; check the publication; rename the connector (so old offsets are not used), set `slot.name`, and start with `snapshot.mode=no_data`. If you could not verify the drain, use `initial` instead. Do not use `slot.drop.on.stop` for this: "This property is for testing only."

### When the stored offset and the slot disagree

At start the connector compares its stored LSN with the slot. Two mechanisms are involved:

1. The log position check (always on, internal setting `log.position.check.enable`, default `true`). Before creating the slot, the connector looks it up; if the slot does not exist, or its `restart_lsn` is newer than the stored LSN, the position counts as unavailable (`PostgresConnection.validateLogPosition`). With `initial` or `no_data` the task then fails with "The connector is trying to read change stream starting at ..., but this is no longer available on the server. Reconfigure the connector to use a snapshot mode when needed." With `when_needed` it re-snapshots (`BaseSourceTask.validateSchemaHistory`).
2. `offset.mismatch.strategy` (default `no_validation`, marked Technology Preview in the docs). `trust_offset` fails if the slot is ahead of the offset and advances the slot if the offset is ahead; the code comment calls it "Recommended for preventing silent data loss when slot is untrustworthy". `trust_slot` and `trust_greater_lsn` jump the offset forward to the slot, which "skips replaying events between the stored offset and the slot position".

The data-loss path is human, not automatic: the connector fails loudly, and someone "fixes" it by deleting offsets, switching to `no_data`, or choosing `trust_slot`. Every one of those skips the changes between the old position and the new slot. The only lossless repairs are a new snapshot or the upgrade procedure above.

## The MySQL connector in depth

### How it reads changes

The MySQL connector connects as a replication client (it "uses this unique ID to join the MySQL database cluster as another server", `database.server.id`) and reads the binlog with the binlog client library (0.41.5, `pom.xml`). Row events give the changed rows. Because the binlog also contains DDL, the connector parses each DDL statement and keeps an in-memory model of every table's structure, so it can decode rows written under older schemas.

The offset holds the binlog `file`, `pos`, `row` and `event` counters and, with GTIDs, the `gtids` set (`BinlogSourceInfo.java`, `BinlogOffsetContext.java`).

### Binlog settings

From `shared-mariadb-mysql.adoc` ("Enabling the binlog", "binlog configuration properties", "Validating binlog row value options"):

| Server setting | Required value | Why |
|---|---|---|
| `server-id` | Unique per server and replication client | Replication identity. |
| `log_bin` | Set | Binlog on. |
| `binlog_format` | `ROW` | Statement-based logs do not contain row values. |
| `binlog_row_image` | `FULL` | The connector needs whole rows. |
| `binlog_expire_logs_seconds` | Longer than any outage you want to survive (MySQL default 2592000, 30 days) | Purged binlogs end the connector's position. |
| `binlog_row_value_options` | Not `PARTIAL_JSON` | Otherwise updates cannot be consumed. |
| `log_bin_compress` (MariaDB) | 0 | Compressed binlog entries are not supported. |
| `binlog_rows_query_log_events` | Optional `ON` | Adds the original SQL to events (`include.query`). |

Connector settings that matter: `database.server.id` is required and must be unique among all replication clients, including other Debezium connectors (`BinlogConnectorConfig.SERVER_ID` is `.required()`). `binlog.net.read.timeout` and `binlog.net.write.timeout` (0 means server default) help with `EOFException` disconnects on large transactions. Large snapshots can hit `wait_timeout` and `interactive_timeout` on the server.

### GTIDs

GTIDs are "not required for a Debezium MySQL connector", but they let a connector move to another server in a replication topology and find the right position, and they are needed for read-only incremental snapshots (`mysql.adoc`, "Enabling GTIDs"). Turn on `gtid_mode=ON` and `enforce_gtid_consistency=ON`. In multi-source topologies `gtid.source.includes` and `gtid.source.excludes` choose which GTID sources count.

**Rule of thumb**: enable GTIDs. Without them the position is a file name and byte offset that only make sense on one server, so a failover to a replica means a new snapshot.

### The schema history topic

The schema history topic is the MySQL connector's memory of table structures. At start the connector reads the whole topic and replays the DDL up to the binlog position it resumes from (`shared-mariadb-mysql.adoc`, "Schema history topic").

| Property | Default | Notes |
|---|---|---|
| `schema.history.internal.kafka.topic` | none, required | One topic per connector. |
| `schema.history.internal.kafka.bootstrap.servers` | none, required | The connector's own clients; add security with `schema.history.internal.producer.*` and `schema.history.internal.consumer.*`. |
| `schema.history.internal.kafka.recovery.attempts` / `...recovery.poll.interval.ms` | 100 / 100 | Startup fails if the topic cannot be read to the end in about attempts × interval of empty polls. |
| `schema.history.internal.store.only.captured.tables.ddl` | `false` | Keep `false` so adding a table later works. |
| `schema.history.internal.skip.unparseable.ddl` | `false` | `true` "can lead to data loss or mangling". |

Topic settings the topic must have:

| Topic setting | Required | Source |
|---|---|---|
| Partitions | 1. "Never partition the database schema history topic." | `shared-mariadb-mysql.adoc` |
| Retention | Infinite. "Database schema history topics require infinite retention." | `oracle.adoc` (same storage code) |
| `cleanup.policy` | `delete`, with `retention.ms` and `retention.bytes` unlimited | Code: created with `cleanup.policy=delete`, `retention.ms=9223372036854775807`, `retention.bytes=-1`, one partition, broker default replication factor; warns if the policy is not `delete`, if `retention.bytes` is not -1, if `retention.ms` is neither -1 nor at least 5 years, or if there is more than one partition (`KafkaSchemaHistory.java`). |
| Replication factor | 3 with `min.insync.replicas=2` | **Rule of thumb** from [[01 - How Kafka Works]]; the code uses the broker default. |

> [!warning] Do not make the schema history topic compacted
> The storage page says connectors "store their schema history in a separate compacted topic" (`configuration/storage.adoc`). The code writes history records with a `null` key and creates the topic with `cleanup.policy=delete`. Kafka refuses keyless records on a compacted topic ("Compacted topic cannot accept message without key", `LogValidator.java` in Kafka 4.3.2), so a pre-created compacted history topic breaks the connector. See [Where documentation and code differ](#where-documentation-and-code-differ).

What happens when it is lost: with offsets present and the history topic missing, the connector logs `Database schema history was not found but was expected` and fails with "The db history topic is missing. You may attempt to recover it by reconfiguring the connector to recovery." (`BaseSourceTask.validateSchemaHistory`). `snapshot.mode=recovery` rebuilds it from current table definitions, which is only correct if no DDL ran since the connector stopped. A history topic truncated by retention is worse: the connector may start with incomplete table definitions.

Separate from the internal topic, `include.schema.changes` (default `true`) publishes DDL events to the topic named `<topic.prefix>`, for consumers. The docs call its format incubating.

Schema change tools such as `gh-ost` and `pt-online-schema-change` create helper tables; the docs say the connector must capture changes in those helper tables too.

### Permissions

`GRANT SELECT, RELOAD, SHOW DATABASES, REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO '<user>'`, plus `LOCK TABLES` on RDS and Aurora because global read locks are not allowed (`shared-mariadb-mysql.adoc`, "Creating a user" and "Descriptions of user permissions"). `SELECT`, `RELOAD` and `SHOW DATABASES` are used for snapshots; `REPLICATION SLAVE` reads the binlog; `REPLICATION CLIENT` is "always" required for `SHOW MASTER STATUS` and related statements. A signal table needs `INSERT` for the connector user.

### Amazon RDS and Aurora MySQL

From AWS pages read 2026-12-10:

| Topic | RDS for MySQL | Aurora MySQL |
|---|---|---|
| Binlog on | Automated backups on (backup retention above 0) turns binary logging on ("Configuring RDS for MySQL binary logging") | `binlog_format` in a custom DB cluster parameter group (`OFF` disables it), then reboot the writer ("Configuring Aurora MySQL binary logging") |
| `binlog_format` | Dynamic parameter; AWS recommends mixed in general and row-based for new replication setups; Debezium needs `ROW` | Static; same values |
| Binlog retention | `CALL mysql.rds_set_configuration('binlog retention hours', 24);` Default `NULL`, which "means binary logs aren't retained (0 hours)"; maximum 168 (7 days) | Not covered on the pages read |
| Cost | "Enabling binary logging increases the number of write disk I/O operations" | Same, measured by `VolumeWriteIOPs` |
| Binlog location | Primary instance | "Binary logs are accessible only from the primary DB instance, not from the replicas" |

> [!danger] On RDS for MySQL the default binlog retention is effectively zero
> With `binlog retention hours` unset, RDS purges binlogs "as soon as possible". A connector restart that takes longer than the purge cycle loses its position and needs a new snapshot. Set retention to cover your longest expected connector outage, within the 168-hour maximum, and watch storage.

Debezium's docs add that hosted MySQL does not permit global read locks, so snapshots take table-level locks (see the danger box under Snapshots).

### Moving the binlog position by hand

The `set-binlog-position` signal sets the next read position to a binlog file and position, or a GTID set, then needs a connector restart. The docs warn: a later position skips changes, an earlier one replays them (`shared-mariadb-mysql.adoc`, "Setting the binlog position via a signal"). Use it only with a recorded, known-good position.

## The change event format

### Key and value

Each event has a key and a value; with the JSON converter and schemas enabled, each carries a `schema` and a `payload` part, which makes events self-describing but large. The docs point to Avro with a schema registry to "significantly decrease the size" ([[16 - Schemas and Schema Registry]]).

- **Key**: the table's primary key columns, or the columns of the replica identity index, or the columns named in `message.key.columns`. For a table without a primary or unique key, "the change event's key is null" (`postgresql.adoc`, "Change event keys"). A null key means events for that table are spread over partitions with no per-row ordering.
- **Value**: the envelope.

An update event value, from the docs' example with names changed:

```json
{
  "before": { "id": 1 },
  "after": { "id": 1, "first_name": "Anne Marie", "last_name": "Kretchmar", "email": "anne@example.com" },
  "source": {
    "version": "3.7.1.Final",
    "connector": "postgresql",
    "name": "orders",
    "ts_ms": 1559033904863,
    "snapshot": false,
    "db": "orders",
    "schema": "public",
    "table": "customers",
    "txId": 556,
    "lsn": 24023128,
    "xmin": null
  },
  "op": "u",
  "ts_ms": 1465584025523
}
```

| Field | Meaning |
|---|---|
| `before` | Row before the change. `null` for creates and reads. For PostgreSQL its content depends on replica identity. |
| `after` | Row after the change. `null` for deletes. |
| `op` | `c` create, `u` update, `d` delete, `r` read (snapshot), `t` truncate, `m` message (PostgreSQL logical decoding message). |
| `source` | Where the change came from: Debezium version, connector type and name, database, schema, table, transaction ID, log position (`lsn` for PostgreSQL; `file`, `pos`, `gtid`, `server_id` for MySQL), `ts_ms` (when the change was made in the database), and `snapshot` (values from `SnapshotRecord.java`: `true`, `first`, `first_in_data_collection`, `last_in_data_collection`, `last`, `false`, `incremental`). |
| `ts_ms`, `ts_us`, `ts_ns` | When the connector processed the event, from the Connect worker's clock. `ts_ms - source.ts_ms` is the capture lag. |
| `transaction` | Only with `provide.transaction.metadata=true`: transaction `id`, `total_order`, `data_collection_order`. |

### Deletes, tombstones and key changes

- A delete produces a delete event (`op: d`, `before` set, `after: null`) followed by a tombstone with the same key and a `null` value, so compaction can remove the key (`tombstones.on.delete`, default `true`).
- An update that changes the primary key produces a delete for the old key (with header `__debezium.newkey`), a tombstone, and a create for the new key (with header `__debezium.oldkey`) (`postgresql.adoc`, "Primary key updates").
- A truncate event has a `null` key. On multi-partition topics "there is no ordering guarantee" between it and row events. PostgreSQL skips truncates by default (`skipped.operations=t`).

### Transaction metadata

With `provide.transaction.metadata=true` the connector writes `BEGIN` and `END` events to `<topic.prefix>.transaction` (`topic.transaction` overrides the name). The `END` event carries `event_count` and per-table counts, so a consumer can tell when it has every event of a transaction. Metadata exists only for transactions after the connector was deployed (`postgresql.adoc`, "Transaction metadata").

## Topic naming

| Topic | Default name | Written by |
|---|---|---|
| Table changes, PostgreSQL | `<topic.prefix>.<schema>.<table>` | Connect producer |
| Table changes, MySQL | `<topic.prefix>.<database>.<table>` | Connect producer |
| Transaction metadata | `<topic.prefix>.transaction` | Connect producer |
| Heartbeats | `__debezium-heartbeat.<topic.prefix>` | Connect producer |
| Schema change events (MySQL) | `<topic.prefix>` | Connect producer |
| Schema history (MySQL) | `schema.history.internal.kafka.topic`, no default | Debezium's own producer |
| Kafka signals | `<topic.prefix>-signal` by default | You |

Names come from `topic.naming.strategy` (default `io.debezium.schema.SchemaTopicNamingStrategy`) with `topic.delimiter`. Schema names must follow Avro naming, so invalid characters are replaced by underscores, which "can lead to unexpected conflicts" if two tables differ only in such characters (`postgresql.adoc`, "Data change events"). To merge or rename topics use the topic routing transform.

Topics are created through Kafka Connect topic creation (`topic.creation.enable`, default `true` on the worker) with `topic.creation.default.replication.factor` and `topic.creation.default.partitions` in the connector configuration, or by the broker, or by you (`configuration/topic-auto-create-config.adoc`). **Rule of thumb**: with Strimzi, either declare topics as `KafkaTopic` resources or set explicit topic creation groups; keep table topics compacted if consumers rebuild state from them, with the tombstones above.

Partitions and ordering: Debezium emits changes per table in commit order and keys them by primary key, so all changes to one row land in one partition, in order. Across rows and tables there is no order in Kafka. Changes in one transaction spanning several tables go to several topics.

## Transforms for Debezium events

Transforms in general, predicates and their ordering are in [[09 - Connect Data Handling]]. Both transforms below ship in the Debezium connector archives (`debezium-connect-plugins` is a dependency of each connector, `debezium-connector-postgres/pom.xml`).

### `ExtractNewRecordState` (unwrap)

Most sinks want a flat row, not an envelope. `io.debezium.transforms.ExtractNewRecordState` replaces the value with the `after` structure (`transformations/event-flattening.adoc`).

| Option | Default | What it does |
|---|---|---|
| `delete.tombstone.handling.mode` | `tombstone` | `drop`: remove delete events and tombstones. `tombstone`: drop the delete event, keep the tombstone. `rewrite`: keep the delete as the `before` row plus `__deleted: true`, drop the tombstone. `rewrite-with-tombstone`: the same, plus keep the tombstone. `delete-to-tombstone`: turn the delete into a tombstone. |
| `add.fields` | none | Copy envelope fields into the value, prefixed `__`, for example `op,table,lsn,source.ts_ms` becomes `__op`, `__table`, `__lsn`, `__source_ts_ms`. |
| `add.headers` | none | The same, as record headers. |
| `route.by.field` | none | Route to the topic named by a field of `after` (or `before` for deletes). |
| `replace.null.with.default` | `true` | Replace nulls with the column default. |
| `drop.fields.header.name`, `drop.fields.from.key`, `drop.fields.keep.schema.compatible` | none, `false`, `true` | Remove fields listed in a header. |

The SMT passes through records that are not change events, such as heartbeats and schema change events, but the docs recommend a predicate so that it only touches data topics (`event-flattening.adoc`, "Options for applying the event-flattening transformation selectively"). With the default, a sink sees inserts and updates as rows and deletes as tombstones, which is right for a key-based upsert sink and wrong for an append-only sink such as S3, where you usually want `rewrite` so deletes become rows with `__deleted=true` ([[13 - The S3 Sink in Depth]]).

Where to apply it: on the source connector, every consumer gets flat rows and the envelope is gone from Kafka; on each sink connector, Kafka keeps the full events and each sink flattens for itself. The docs: "To enable Apache Kafka to retain the Debezium change event messages in their original format, configure the SMT for a sink connector." **Rule of thumb**: keep the envelope in Kafka and unwrap in sinks, unless every consumer wants flat rows and nobody needs `before` or `op`.

```properties
transforms=unwrap
transforms.unwrap.type=io.debezium.transforms.ExtractNewRecordState
transforms.unwrap.delete.tombstone.handling.mode=rewrite
transforms.unwrap.add.fields=op,table,lsn,source.ts_ms
transforms.unwrap.predicate=isOrdersData
predicates=isOrdersData
predicates.isOrdersData.type=org.apache.kafka.connect.transforms.predicates.TopicNameMatches
predicates.isOrdersData.pattern=orders\\.public\\..*
```

### Outbox `EventRouter`

The outbox pattern lets a service write a business change and an event in one database transaction: it inserts the event into an outbox table, and Debezium publishes it. `io.debezium.transforms.outbox.EventRouter` turns each outbox insert into a clean event (`transformations/outbox-event-router.adoc`).

Default outbox table columns: `id` (event ID, becomes header `id`), `aggregatetype` (selects the topic), `aggregateid` (becomes the record key, so events of one aggregate stay ordered), `type`, `payload` (becomes the value).

| Option | Default | Notes |
|---|---|---|
| `route.by.field` | `aggregatetype` | Column used in the topic name. |
| `route.topic.replacement` | `outbox.event.${routedByValue}` | Topic name pattern. An `aggregatetype` of `orders` goes to `outbox.event.orders`. |
| `table.field.event.key` | `aggregateid` | Record key. |
| `table.field.event.id` | `id` | Header for deduplication. |
| `table.field.event.payload` | `payload` | Value. |
| `table.expand.json.payload` | `false` | Turn a JSON string payload into a structured value (with `JsonConverter`). |
| `table.fields.additional.placement` | none | Copy columns to headers, the envelope or the partition, for example `type:header:eventType`. |
| `table.op.invalid.behavior` | `warn` | What to do on an `UPDATE` of an outbox row (`warn`, `error`, `fatal`). Outbox rows are insert-only; deletes are filtered out automatically. |
| `route.tombstone.on.empty.payload` | `false` | Emit a tombstone for an empty payload. |

The docs say a connector with this SMT "should capture changes that occur in an outbox table only", or apply it through a predicate or `route.topic.regex`. Deletes being filtered means the application can insert and delete the outbox row in the same transaction to keep the table small; the insert still reaches the WAL or binlog. For Avro payloads written by the application, the docs use `value.converter=io.debezium.converters.BinaryDataConverter` with a delegate converter for heartbeat and other non-outbox records.

The outbox gives at-least-once publication: consumers must deduplicate on the `id` header.

## Delivery guarantees and exactly-once

### What Debezium promises

The connector pages say: "When the system is operating normally or being managed carefully then Debezium provides _exactly once_ delivery of every change event record. If a fault does happen then the system does not lose any events. However, while it is recovering from the fault, it's possible that the connector might emit some duplicate change events" (`postgresql.adoc` and `shared-mariadb-mysql.adoc`, "Behavior when things go wrong"). The exactly-once page states it more strictly: "Debezium provides at-least-once delivery guarantees" (`configuration/eos.adoc`).

Where duplicates come from, in the docs' terms:

- **Worker crash.** Tasks "terminate without recording their most recently processed offsets"; the replacement resumes from the last committed offset. "The number of duplicate events depends on the offset flush period and the volume of data changes just before the crash." The Connect side is in [[10 - Connect Delivery Guarantees]].
- **Blocking snapshots** may repeat events emitted between the signal and the pause.
- **Snapshot isolation choices** other than the defaults can emit a row both as `read` and as a streamed change.

How to deduplicate: each event's `source` holds the log position (PostgreSQL `lsn` and `txId`; MySQL binlog `file`, `pos`, `row` and `gtid`). For one row key, a consumer can drop any event whose position is not newer than the last one it applied. Upserts keyed by primary key make most duplicates harmless.

### Exactly-once source support

Debezium's exactly-once page (`configuration/eos.adoc`):

- The MariaDB, MongoDB, MySQL, Oracle, PostgreSQL and SQL Server connectors "support participation in Kafka Connect's exactly-once delivery". In code the PostgreSQL connector declares `ExactlyOnceSupport.SUPPORTED` (`PostgresConnector.exactlyOnceSupport`), as do the binlog connectors (`BinlogConnector.java`).
- Requirements: distributed mode, Kafka Connect 3.3.0 or later, `exactly.once.source.support=enabled` on every worker, `exactly.once.support=required` on the connector, and `transaction.boundary=poll` (the default) "must be set to `poll` for all Debezium source connectors".
- Known issues: "there are known issues in Kafka transaction protocol which may have impact also on the correctness of Kafka Connect exactly-once delivery". The page names KAFKA-17734, KAFKA-17754 and KAFKA-17582 and the Jepsen reports on Redpanda and Bufstream. Whether those Kafka issues are fixed in 4.3.2 was not checked for this file, as in [[10 - Connect Delivery Guarantees]].

```properties
exactly.once.support=required
transaction.boundary=poll
```

What exactly-once covers and what it does not, combining [[10 - Connect Delivery Guarantees]] with the Debezium facts above:

| Covered | Not covered |
|---|---|
| Records of one `poll()` batch and their source offset commit together in one Kafka transaction, so a crash does not re-emit committed batches | The schema history topic, written by Debezium's own producer outside the Connect transaction (`KafkaSchemaHistory.java`) |
| Consumers with `isolation.level=read_committed` never see aborted batches | Consumers using the default `read_uncommitted` ([[03 - Consumers and Groups]]) |
| | Changes the database no longer has (slot dropped, binlog purged) |
| | Duplicates created downstream by at-least-once sinks |

**Rule of thumb**: use exactly-once source support when consumers count or sum events and cannot deduplicate; otherwise at-least-once with key-based upserts is simpler and avoids the transaction overhead described in [[10 - Connect Delivery Guarantees]].

## Offsets: what is stored and what happens when it is lost

### What survives what

| Lost | Effect with `snapshot.mode=initial` | Recovery |
|---|---|---|
| A worker pod | Nothing; offsets are in Kafka. The task restarts elsewhere after the scheduled rebalance delay and re-emits events since the last offset commit. | None needed. |
| The connector's offsets (reset, deleted offset topic, renamed connector, changed `topic.prefix`) | The connector finds no offset and takes a new full snapshot, then streams. All rows are emitted again as `read`. PostgreSQL with an existing slot then streams from the snapshot's position. | Plan for the re-snapshot load and for consumers seeing every row again. To avoid the snapshot, restore offsets with the Connect offsets API while the connector is stopped ([[10 - Connect Delivery Guarantees]]). |
| The database's log position (PostgreSQL slot dropped or behind the offset; MySQL binlog purged) | The task fails at start: "The connector is trying to read change stream starting at ..., but this is no longer available on the server. Reconfigure the connector to use a snapshot mode when needed." (`BaseSourceTask.validateSchemaHistory`) | The changes in the gap are gone. Re-snapshot (`when_needed`, or reset offsets with `initial`), or for selected tables an incremental snapshot after a `no_data` restart. Downstream, deletes in the gap are never seen. |
| The MySQL schema history topic | Task fails: "The db history topic is missing. You may attempt to recover it by reconfiguring the connector to recovery." | `snapshot.mode=recovery` if no DDL happened since the stop; otherwise a new connector with a full snapshot. |
| The Connect config topic | Connector definitions gone; offsets still in the offset topic | Recreate with the same name (Strimzi `KafkaConnector` resources do this) and it resumes. |

> [!warning] Deleting a connector does not delete its slot or its offsets
> After `DELETE /connectors/{name}`, the source offsets stay in the offset topic ([[08 - Connect Architecture]]) and the PostgreSQL slot stays on the primary, retaining WAL forever. Retiring a PostgreSQL connector is two steps: delete the connector, then drop the slot.

## Load on the source database and how to protect it

| Load | When | How to limit it |
|---|---|---|
| Snapshot queries (full table scans) | Initial, blocking and incremental snapshots | Run off-peak; incremental snapshots with a modest `incremental.snapshot.chunk.size`; keep `snapshot.max.threads` at 1 unless the database has spare I/O; point MySQL connectors at a replica with binlog and GTIDs on, if the topology allows. |
| Long snapshot transaction | PostgreSQL and MySQL initial snapshots | Holds back vacuum (PostgreSQL) and old row versions (InnoDB undo); split large databases across connectors or use incremental snapshots. |
| Write locks | MySQL global read lock briefly; RDS and Aurora MySQL table locks for the whole snapshot | `snapshot.locking.mode=none` when no DDL runs during the snapshot, or `no_data` plus incremental snapshots. |
| Retained WAL or binlog | Always, more when the connector lags or stops | Alert on slot lag; `max_slot_wal_keep_size`; heartbeats; binlog retention sized to outage tolerance. |
| Logical decoding CPU and I/O | Always; one WAL sender process per slot decodes all WAL, including tables not captured | Fewer slots: one connector per database rather than per table set, where throughput allows. |
| `REPLICA IDENTITY FULL` | Every update and delete on that table | Only where needed. |
| Binlog and logical WAL volume | Turning on `wal_level=logical` or binary logging | AWS: changing `rds.logical_replication` "can increase WAL generation"; binary logging "increases the number of write disk I/O operations". |
| Heartbeat action query | Every `heartbeat.interval.ms` | One small `INSERT` or `UPDATE`; keep the interval in tens of seconds or more. |
| Signal table writes | Incremental snapshots (watermarks) | `insert_delete` watermarking. |

## Key tuning settings

Defaults are from the connector reference pages and confirmed in `CommonConnectorConfig.java`, `PostgresConnectorConfig.java` and `BinlogConnectorConfig.java` unless noted.

| Setting | Default | When to change | Risk |
|---|---|---|---|
| `max.batch.size` | 2048 | Raise with large, steady change volume, together with the producer batch settings ([[02 - Producers]]) | Larger memory per poll |
| `max.queue.size` | 8192 | Raise if `QueueRemainingCapacity` often reaches 0 while Kafka keeps up; must stay larger than `max.batch.size` | Heap: queue size × event size |
| `max.queue.size.in.bytes` | 0 (no byte limit) | Set when rows are large or vary in size, to bound heap | Too small throttles reading |
| `poll.interval.ms` | 500 (capped at 5000) | Lower for latency on quiet tables | More empty polls |
| `heartbeat.interval.ms` | 0 (off) | Set (for example 10000 to 60000, **Rule of thumb**) on every PostgreSQL connector, and on MySQL when captured tables are quiet | Extra records in the heartbeat topic |
| `heartbeat.action.query` | none | PostgreSQL with a quiet captured database next to busy ones, or on idle RDS | A write every interval |
| `snapshot.fetch.size` | 10240 (PostgreSQL); unset (MySQL, which streams row by row and warns against setting it) | Lower for very wide rows on PostgreSQL | Memory |
| `incremental.snapshot.chunk.size` | 1024 | Raise for faster incremental snapshots if memory and database allow | Memory, longer queries |
| `snapshot.max.threads` | 1 | Raise for big initial snapshots with spare database capacity (incubating feature) | Database load |
| `snapshot.lock.timeout.ms` | 10000 | Raise if the snapshot fails waiting for locks | Waits behind long transactions |
| `status.update.interval.ms` (PostgreSQL) | 10000 | Rarely | Dead connections found more slowly |
| `errors.max.retries` | -1 (retry forever) | Set a limit if you prefer a failed task to endless reconnects | Unbounded retries hide outages unless alerted |
| `retriable.restart.connector.wait.ms` | 10000 | Raise during known database maintenance | Slower recovery |
| `database.query.timeout.ms` | 600000 | Raise for very slow snapshot queries | Hung queries held longer |
| `provide.transaction.metadata` | `false` | When consumers need transaction boundaries | Extra topic and envelope field |
| `tombstones.on.delete` | `true` | `false` only if no topic is compacted and consumers dislike tombstones | Compacted topics keep deleted keys forever |
| `skipped.operations` | `t` | `none` to see truncates | Truncate events have no key |
| Worker `offset.flush.interval.ms` | 60000 (Kafka) | Lower to shrink the duplicate window and confirm LSNs to PostgreSQL sooner | More offset commits |
| Worker `scheduled.rebalance.max.delay.ms` | 300000 (Kafka) | Lower for Connect clusters running Debezium ([[08 - Connect Architecture]]) | More task moves |

Producer settings for the task (compression, batch size, linger) are set per connector with `producer.override.*` when the override policy allows ([[11 - Running Connect]]). Debezium's documented metric for throughput limits is the queue: `QueueRemainingCapacity` near 0 means Kafka or the converters are the bottleneck; `MilliSecondsBehindSource` rising while the queue is empty means reading is the bottleneck.

## Other Debezium connectors

From `connectors/index.adoc`, `connectors/index-sink.adoc` and each connector page. "An incubating connector is one that has been released for preview purposes and is subject to changes that may not always be backward compatible." Tested database versions are on the release page (debezium.io/releases/3.7, read 2026-12-10).

| Connector | How it captures | Maturity in 3.7 docs | In the pinned repository |
|---|---|---|---|
| MariaDB | Binlog, shares the MySQL documentation and code base | Not marked incubating | Yes (`debezium-connector-mariadb`) |
| MongoDB | MongoDB change streams | Not marked incubating | Yes |
| SQL Server | SQL Server's CDC tables; "CDC must be enabled on both the database and on each table" | Not marked incubating | Yes |
| Oracle | LogMiner by default (`database.connection.adapter=logminer`); other adapters available | Not marked incubating | Yes |
| Db2 | IBM SQL Replication (ASN Capture and Apply) | Not marked incubating | No (separate repository) |
| Cassandra | Commit logs; "not implemented on top of the Kafka Connect framework" but a process on each Cassandra node | Not marked incubating | No |
| CockroachDB | CockroachDB enriched changefeeds | Not marked incubating (label removed in 3.7.0.Beta2 per the release page) | No |
| Vitess | VStream | Incubating | No |
| Spanner | Spanner change streams | Incubating | No |
| Informix, YashanDB, Ingres, Milvus | Database-specific | Incubating | No |
| JDBC sink, MongoDB sink | Sink connectors that apply Debezium events to a database | Documented as sinks | JDBC sink yes |

Debezium can also run without Kafka Connect, as Debezium Server or the embedded engine (`architecture.adoc`); that is outside this series.

## Worked examples

### 1. How fast does WAL fill the primary's disk when the connector stops?

> [!info] Illustrative. Built from the slot retention rule in `postgresql.adoc` ("Replication slots are guaranteed to retain all WAL entries ...") and `max_slot_wal_keep_size` from the PostgreSQL documentation (read 2026-12-10). The WAL rate and disk sizes are assumptions; measure your own WAL rate by sampling `pg_current_wal_lsn()` twice and taking `pg_wal_lsn_diff` of the two values.

Assume a primary that writes WAL at an average of 5 MB/s in busy hours, with 200 GiB free on the volume that holds WAL.

- Time to fill the disk with the connector down: 200 GiB × 1024 MiB/GiB ÷ 5 MiB/s = 40960 s ≈ 11.4 hours.
- A Connect worker crash with the default `scheduled.rebalance.max.delay.ms` (about 310 s idle, [[08 - Connect Architecture]] worked example 2) retains about 310 × 5 = 1550 MiB, about 1.5 GiB. Harmless.
- A connector left `FAILED` over a weekend (60 hours) needs 60 × 3600 × 5 = 1080000 MiB ≈ 1055 GiB. The disk fills on Friday night.

Bounding it: set `max_slot_wal_keep_size` to 100 GiB. The slot then stops being usable after 100 × 1024 ÷ 5 = 20480 s ≈ 5.7 hours, the primary keeps at least 100 GiB of headroom, and the connector needs a new snapshot. Alerting: alert when retained WAL passes, for example, 20 GiB (about 68 minutes at this rate), which leaves hours to react before the cap.

### 2. A PostgreSQL connector as a Strimzi `KafkaConnector`

> [!info] Illustrative. Built from the Strimzi 1.3.1 `KafkaConnector` CRD (`047-Crd-kafkaconnector.yaml`: `class`, `tasksMax`, `config`, `state`), the property reference in `postgresql.adoc`, and the Connect cluster of [[08 - Connect Architecture]] worked example 3 (Kafka cluster `events`, Connect cluster `data-connect`, namespace `kafka`). The password comes from an environment variable through Kafka's `EnvVarConfigProvider`, which must be enabled on the `KafkaConnect` resource with the variable mapped from a Secret ([[09 - Connect Data Handling]], [[11 - Running Connect]]). The database team has created the slot `orders_debezium` and the publication `orders_debezium_pub` for the listed tables, and the table `debezium.signals`.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnector
metadata:
  name: orders-pg-source
  namespace: kafka
  labels:
    strimzi.io/cluster: data-connect
spec:
  class: io.debezium.connector.postgresql.PostgresConnector
  tasksMax: 1
  state: running
  config:
    database.hostname: orders-db.example.com
    database.port: 5432
    database.user: debezium
    database.password: ${env:ORDERS_DB_PASSWORD}
    database.dbname: orders
    database.sslmode: verify-full
    topic.prefix: orders
    plugin.name: pgoutput
    slot.name: orders_debezium
    publication.name: orders_debezium_pub
    publication.autocreate.mode: disabled
    offset.mismatch.strategy: trust_offset
    table.include.list: public.orders,public.order_lines,public.customers,debezium.signals,debezium.heartbeat
    snapshot.mode: initial
    heartbeat.interval.ms: 30000
    heartbeat.action.query: "INSERT INTO debezium.heartbeat (id, ts) VALUES (1, now()) ON CONFLICT (id) DO UPDATE SET ts = now()"
    signal.data.collection: debezium.signals
    incremental.snapshot.watermarking.strategy: insert_delete
    topic.creation.default.replication.factor: 3
    topic.creation.default.partitions: 6
    topic.creation.default.cleanup.policy: compact
    exactly.once.support: requested
```

Why each choice:

- `plugin.name: pgoutput` because the default `decoderbufs` is not available on managed PostgreSQL.
- `publication.autocreate.mode: disabled` with a pre-created publication: avoids the `FOR ALL TABLES` danger and the need for `CREATE` and table ownership.
- `offset.mismatch.strategy: trust_offset`: fail if the slot is ahead of the offset (a recreated slot) instead of silently skipping. The docs mark it Technology Preview; test it.
- The signal and heartbeat tables are in `table.include.list` so the publication filter and the connector both see them. The heartbeat query is a single-row upsert so the table does not grow.
- `topic.creation.default.*`: Connect creates table topics with these settings ([[08 - Connect Architecture]]); `cleanup.policy: compact` keeps the latest row per key and relies on tombstones for deletes.
- `exactly.once.support: requested` is the Connect default spelled out; switch to `required` only when the workers run with exactly-once source support ([[10 - Connect Delivery Guarantees]]).

Topics produced: `orders.public.orders`, `orders.public.order_lines`, `orders.public.customers`, `orders.debezium.signals`, `orders.debezium.heartbeat` (the last two carry little and can be dropped with a filter transform), and `__debezium-heartbeat.orders`.

### 3. A MySQL connector on Aurora MySQL with Avro

> [!info] Illustrative. Built from `shared-mariadb-mysql.adoc` and the MySQL property references, `configuration/avro.adoc` (Debezium), and the Apicurio Registry 3.4.0 serde documentation (`assembly-configuring-kafka-client-serdes.adoc`, which shows `apicurio.registry.url` ending in `/apis/registry/v3`). Host names and secrets are placeholders. The Kafka listener uses TLS with SCRAM; the schema history clients need their own security settings because they do not inherit the worker's. Aurora binlog settings (row format, retention) are assumed done per the AWS pages above.

```properties
connector.class=io.debezium.connector.mysql.MySqlConnector
database.hostname=inventory-cluster.cluster-abcdefghijkl.eu-west-1.rds.example.com
database.port=3306
database.user=debezium
database.password=${env:INVENTORY_DB_PASSWORD}
database.server.id=184054
topic.prefix=inventory
database.include.list=inventory
snapshot.mode=no_data
snapshot.locking.mode=none
signal.data.collection=inventory.debezium_signals
heartbeat.interval.ms=30000
schema.history.internal.kafka.topic=inventory.schema-history
schema.history.internal.kafka.bootstrap.servers=events-kafka-bootstrap.kafka.svc:9093
schema.history.internal.producer.security.protocol=SASL_SSL
schema.history.internal.producer.sasl.mechanism=SCRAM-SHA-512
schema.history.internal.consumer.security.protocol=SASL_SSL
schema.history.internal.consumer.sasl.mechanism=SCRAM-SHA-512
key.converter=io.apicurio.registry.utils.converter.AvroConverter
key.converter.apicurio.registry.url=http://registry.example.com:8080/apis/registry/v3
key.converter.apicurio.registry.auto-register=true
value.converter=io.apicurio.registry.utils.converter.AvroConverter
value.converter.apicurio.registry.url=http://registry.example.com:8080/apis/registry/v3
value.converter.apicurio.registry.auto-register=true
schema.name.adjustment.mode=avro
```

Notes:

- `snapshot.mode=no_data` with `snapshot.locking.mode=none`: the connector records table structures and starts streaming without the long table locks Aurora would force. The data backfill then runs as an incremental snapshot through the signal table, chunk by chunk, while writes continue. `none` is safe only if no DDL runs while the schema is read.
- The history producer and consumer also need SASL credentials (`sasl.jaas.config` with the same prefixes, from a config provider) and TLS trust settings; they are left out here and covered in [[11 - Running Connect]].
- The schema history topic `inventory.schema-history` should be pre-created as one partition, `cleanup.policy=delete`, `retention.ms=-1`, `retention.bytes=-1`, replication factor 3.
- Debezium's `avro.adoc` shows the Apicurio URL ending in `/apis/registry/v2`. Apicurio Registry 3.4 documents `/apis/registry/v3` for its serdes and still serves v2 ([[16 - Schemas and Schema Registry]]); this example follows the Apicurio reference because it is the more specific page for that converter.

### 4. How long does the initial snapshot take, and what does it hold?

> [!info] Illustrative. Built from the snapshot workflows in `postgresql.adoc` and `shared-mariadb-mysql.adoc`, and the table-lock behaviour in `BinlogSnapshotChangeEventSource.java`. The 15 MB/s rate is an assumption for one task with JSON values; measure yours with the `RowsScanned` snapshot metric over a few minutes on a test copy.

Captured tables: 300 GiB of row data. One task snapshots at about 15 MiB/s.

Duration: 300 × 1024 ÷ 15 = 20480 s ≈ 5.7 hours.

During those 5.7 hours:

- PostgreSQL: one open transaction on the primary, vacuum held back for that time, and WAL retained from the slot's creation point (5.7 h × 3600 × 5 MiB/s ≈ 100 GiB at the WAL rate of example 1), released only once streaming catches up and confirms.
- Self-managed MySQL with `minimal` locking: writes blocked only while the global read lock is held to read the binlog position and schemas, typically seconds; then a consistent-read transaction for 5.7 hours.
- RDS or Aurora MySQL with `minimal` locking: table read locks for all 5.7 hours. Writes to every captured table wait. This is why example 3 uses `no_data` plus an incremental snapshot.
- Kafka: 300 GiB of `read` events, times replication factor 3 on the brokers' disks ([[05 - Hardware and Sizing on AWS]]).

### 5. How many duplicates after a worker crash?

> [!info] Illustrative. Built from "Kafka Connect process crashes" in `postgresql.adoc` and the offset commit cycle in [[10 - Connect Delivery Guarantees]] (worked example 1 there has the general form). The change rate is an assumption.

A connector emits 2000 change events per second. `offset.flush.interval.ms` is 60000. The worker is OOM-killed (killed by the kernel for exceeding its memory limit) just before an offset commit.

Upper bound of re-emitted events: 2000 × 60 = 120000, plus whatever was in flight. With `offset.flush.interval.ms=10000` the bound drops to 20000, at the cost of six times as many offset commits. With exactly-once source support, committed `poll()` batches are not re-emitted.

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| `plugin.name` (PostgreSQL) | `decoderbufs` | `pgoutput` | **Documented**: required on RDS and Cloud SQL (`postgresql.adoc`) | Only for self-managed servers with `decoderbufs` installed | Wrong value: slot creation fails |
| Slot and publication | Created by the connector (`debezium`, `dbz_publication`, `FOR ALL TABLES`) | Pre-created by the database team, one of each per connector; `publication.autocreate.mode=disabled` | **Documented**: "it is best to manually create publications"; unique slot per connector | Development environments | `FOR ALL TABLES` fails updates and deletes on tables without a replica identity |
| `heartbeat.interval.ms` | 0 | 30000 on every PostgreSQL connector; plus `heartbeat.action.query` for quiet databases | **Documented** need (WAL growth section); the value is a **Rule of thumb**: test by watching retained WAL on the slot during a quiet hour | Raise if the heartbeat topic traffic matters | WAL grows on quiet databases without it |
| `max_slot_wal_keep_size` (server) | -1 (unlimited) | Below free WAL disk space | **Rule of thumb** from PostgreSQL docs: protects the primary, costs a re-snapshot | Agree with database owners | Too low: frequent slot loss under normal lag |
| Slot lag alert | none | Alert on retained WAL size per slot and on `active = false` | **Rule of thumb**: worked example 1 | Thresholds per WAL rate | Missing alert: disk full |
| `offset.mismatch.strategy` | `no_validation` | `trust_offset` | **Documented** behaviour; code comment recommends it against silent loss; Technology Preview | If tests show problems | Fails start when the slot was recreated, which needs a human decision |
| `snapshot.mode` | `initial` | `initial`; `no_data` plus incremental snapshot for very large tables or RDS/Aurora MySQL | **Documented** modes | `when_needed` only where an automatic re-snapshot is cheap | `when_needed` hides gaps behind re-snapshots |
| `snapshot.locking.mode` (MySQL) | `minimal` | `minimal` self-managed; `none` on RDS and Aurora with no DDL during snapshot | **Documented** (`ref-mariadb-mysql-adv-connector-cfg-props.adoc`) and code | Allow DDL during snapshots: keep locks and use off-peak windows | `none` with concurrent DDL: inconsistent schema |
| MySQL binlog retention | MySQL 30 days; RDS `NULL` (none) | At least the longest connector outage you accept, for example 72 hours on RDS (max 168) | **Documented** defaults (AWS, MySQL page); value is **Rule of thumb** | More storage available or stricter recovery targets | Too short: lost position and re-snapshot |
| GTIDs (MySQL) | Off | On | **Documented**: needed for failover between servers and read-only incremental snapshots | Never | Without them, failover means re-snapshot |
| Schema history topic | Created by the connector with broker default RF | Pre-created: 1 partition, `delete`, `retention.ms=-1`, `retention.bytes=-1`, RF 3, `min.insync.replicas=2`; never deleted | **Documented** (one partition, infinite retention) and code (policy) | Never | Loss or truncation stops the connector |
| `topic.prefix`, connector name, `slot.name`, `database.server.id` | none | Chosen once, documented, never changed | **Documented** warning on `topic.prefix`; offset keys in code | Never on a running pipeline | New topics, lost offsets, re-snapshot |
| `tombstones.on.delete` | `true` | `true` | **Documented** | `false` only without compacted topics | Deleted keys never removed |
| Transforms | none | Keep envelope in Kafka; `ExtractNewRecordState` in sinks; `delete.tombstone.handling.mode=rewrite` for append-only sinks | **Documented** options; placement is **Rule of thumb** | All consumers want flat rows | Unwrapping at the source loses `before` and `op` for everyone |
| Exactly-once | Off | Off, with key-based upserts downstream | **Rule of thumb** from Debezium's own caution in `eos.adoc` | Consumers that cannot deduplicate | Transaction overhead; Debezium's warning about Kafka transaction issues |
| Worker `scheduled.rebalance.max.delay.ms` | 300000 | 60000 to 120000 on clusters with Debezium | **Rule of thumb** ([[08 - Connect Architecture]]) | Slow pod restarts | Idle CDC and retained WAL during the delay |

## Failure modes

Dangerous ones first: the first three can take down or silently damage a production database or the pipeline's correctness.

| Symptom | Likely cause | Fix |
|---|---|---|
| PostgreSQL primary disk filling, `pg_wal` growing; slot shows `active = f` or a large retained size | Connector stopped, failed, deleted without dropping its slot, or slow; or a quiet captured database with heartbeats off | Restart or fix the connector first. If the disk will fill before it can catch up, drop the slot as a deliberate decision: the primary survives, the connector then needs a new snapshot. Afterwards set `max_slot_wal_keep_size`, heartbeats and slot alerts. |
| Connector fails at start: "...is trying to read change stream starting at ..., but this is no longer available on the server" | Slot dropped or recreated (manual drop, failover without slot sync, `max_slot_wal_keep_size` invalidation, upgrade, blue/green switchover), or MySQL binlog purged | Changes in the gap are gone. Do not "fix" by deleting offsets or using `no_data` without a backfill. Re-snapshot (`when_needed`, or reset offsets) or run incremental snapshots of affected tables; tell consumers that deletes in the gap are missing. |
| MySQL connector fails at start: "The db history topic is missing..."; or decoding errors after a restart | Schema history topic deleted, compacted, partitioned, or truncated by retention | If no DDL ran since the stop: `snapshot.mode=recovery`, then back to `initial`. Otherwise a new connector (new name and history topic) with a full snapshot. Recreate the topic with the settings above. |
| Application `UPDATE` or `DELETE` fails on the PostgreSQL primary with an error about replica identity | `FOR ALL TABLES` publication (the default `all_tables` mode) includes a table without a primary key or replica identity | Give the table a primary key or `REPLICA IDENTITY FULL`, or replace the publication with one that lists only captured tables. |
| Writes to MySQL tables blocked for hours after starting a connector on RDS or Aurora | Table-level snapshot locks held for the whole snapshot | Stop the connector (locks are released when its transaction ends); restart with `snapshot.locking.mode=none` or `no_data` plus incremental snapshot. |
| Data silently missing for some tables; no errors | Two connectors share one slot, or a connector reads a publication that lacks some tables | One slot and one publication per connector; compare `pg_publication_tables` with `table.include.list`. |
| Connector fails: "Failed to start replication stream at ... replication slot ... is active" | Another process, or a previous task not yet stopped, holds the slot | Find the holder in `pg_stat_replication` and `pg_replication_slots.active_pid`; wait for the old task; use distinct slot names. |
| Connector fails creating the slot | Missing `REPLICATION` privilege or `rds_replication` role, `max_replication_slots` exhausted, `wal_level` not `logical`, `plugin.name` left as `decoderbufs` | Fix privileges and server parameters (reboot needed on RDS/Aurora). |
| Snapshot restarts from zero after every rebalance or crash | Initial snapshots are not resumable; the worker restarts during a long snapshot | Make the snapshot shorter (incremental snapshots resume), keep workers stable, lower `scheduled.rebalance.max.delay.ms`. |
| `MilliSecondsBehindSource` rising, `QueueRemainingCapacity` at 0 | Producing to Kafka is the bottleneck (broker throttling, small batches, slow converter or registry) | Producer overrides ([[02 - Producers]], [[11 - Running Connect]]), check brokers and registry. |
| Lag rising with an empty queue | Reading is the bottleneck: one huge transaction, TOAST-heavy rows, `REPLICA IDENTITY FULL` on hot tables, network | Split tables across connectors; review replica identity. |
| Update events with a placeholder value instead of a column | Unchanged TOASTed column with replica identity `DEFAULT` | Handle `unavailable.value.placeholder` downstream or use `REPLICA IDENTITY FULL` on that table. |
| Duplicates after restarts | At-least-once delivery | Expected. Deduplicate by key and log position, or use exactly-once source support. |
| Deleted rows remain in a sink | Sink dropped delete events (`ExtractNewRecordState` default drops the delete event and keeps only a tombstone the sink ignores) | `delete.tombstone.handling.mode=rewrite`, or a sink that handles tombstones. |
| Connector cannot write the schema history topic: errors about keys on a compacted topic | History topic pre-created as compacted | Recreate with `cleanup.policy=delete` and infinite retention (needs `recovery` or a new connector). |
| History or signal consumer cannot connect to Kafka (authentication errors) while the task's main producer works | `schema.history.internal.*` or `signal.kafka.*` clients lack security settings | Add the security properties with the pass-through prefixes. |
| New topics appear after a configuration change; old ones stop | `topic.prefix` changed | Change it back; the old offsets are keyed by the old prefix. |
| MySQL connector disconnects with `EOFException` on big transactions | Server `net_write_timeout` or `net_read_timeout` too low | `binlog.net.write.timeout`, `binlog.net.read.timeout`. |
| Task fails with `TooManyTasksException` or ignores `tasks.max` | Debezium uses one task | Leave `tasks.max=1`. |

## Debugging

### Evidence to collect first

1. Connector and task status, worker ID and trace ([[08 - Connect Architecture]]). Note that Debezium retries retriable errors itself (`errors.max.retries=-1`), so a `RUNNING` task may be looping on reconnects: read the worker log too.
2. On PostgreSQL, the slots and publications:

```sql
SELECT slot_name, plugin, active, active_pid, restart_lsn, confirmed_flush_lsn, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots;

SELECT pubname, puballtables FROM pg_publication;
SELECT * FROM pg_publication_tables WHERE pubname = 'orders_debezium_pub';
```

3. On MySQL, `SHOW BINARY LOGS;` (oldest file still present), the GTID settings, and on RDS `CALL mysql.rds_show_configuration;` for binlog retention.
4. The connector's offsets: `GET /connectors/{name}/offsets` ([[10 - Connect Delivery Guarantees]]). Compare the stored LSN with the slot's `confirmed_flush_lsn` and `restart_lsn`, or the stored binlog file with `SHOW BINARY LOGS`.
5. The schema history topic's description: partitions, `cleanup.policy`, `retention.ms`, earliest offset 0.
6. Debezium metrics (below) and the worker log lines in the next table.

These are examples to read, not commands to run against a live system from this page.

### Log lines

| Log text (3.7.1) | Logged by | Meaning |
|---|---|---|
| `Creating replication slot with command ...` | `PostgresReplicationConnection` | The connector is creating its slot: expected only on first start. On a restart, the slot was missing. |
| `Obtained valid replication slot ...` | `PostgresConnection` | Slot found. |
| `Failed to start replication stream at ..., waiting for ... ms and retrying` | `PostgresReplicationConnection` | Slot busy or unreachable; retries up to `slot.max.retries`. |
| `Using offset mismatch strategy '...'` | `PostgresConnectorConfig` | Which `offset.mismatch.strategy` is active. |
| `Last recorded offset is no longer available on the server.` | `BaseSourceTask` | The stored position is gone; next line says whether it re-snapshots or fails. |
| `The connector is trying to read change stream starting at ..., but this is no longer available on the server.` | `BaseSourceTask` | Startup failure: lost position. |
| `Database schema history was not found but was expected` | `BaseSourceTask` | MySQL history topic missing. |
| `Database schema history topic '...' option 'cleanup.policy' should be 'delete' but is '...'` | `KafkaSchemaHistory` | History topic misconfigured; also logged for `retention.bytes` and `retention.ms`. |
| `Database schema history topic '...' should have one partiton but has '...'` (sic) | `KafkaSchemaHistory` | History topic has more than one partition. |
| `Unable to flush and acquire global read lock, will use table read locks after reading table names` | `BinlogSnapshotChangeEventSource` | MySQL snapshot on RDS/Aurora: writes will be blocked for the snapshot. |
| `Writes to MySQL tables prevented for a total of ...` | `BinlogSnapshotChangeEventSource` | How long writes were blocked. |
| `Awaiting end of restart backoff period after a retriable error` | `BaseSourceTask` | Debezium is restarting itself after a retriable error. |

### Metrics

MBeans `debezium.postgres:type=connector-metrics,context=streaming,server=<topic.prefix>` and `debezium.mysql:...` with `context=snapshot` or `context=schema-history` (`frag-common-mbean-name.adoc`). Useful ones: `MilliSecondsBehindSource`, `MilliSecondsSinceLastEvent`, `QueueRemainingCapacity`, `CurrentQueueSizeInBytes`, `Connected`, `TotalNumberOfEventsSeen` (streaming); `SnapshotRunning`, `RowsScanned`, `RemainingTableCount` (snapshot); `BinlogFilename`, `BinlogPosition`, `GtidSet`, `NumberOfDisconnects` (MySQL streaming). `custom.metric.tags` keeps MBean names stable when configurations change. Retained WAL is not a Debezium metric: take it from the database (the query above or your database monitoring). Alerting is in [[19 - Security, Monitoring and the Wider Family]].

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Schema history topic cleanup policy | "Connectors store their schema history in a separate compacted topic" (`documentation/modules/ROOT/pages/configuration/storage.adoc`, "Kafka") | Creates the topic with `cleanup.policy=delete`, `retention.ms=Long.MAX_VALUE`, `retention.bytes=-1`, one partition; warns if the policy is not `delete`; writes records with a `null` key (`debezium-storage/debezium-storage-kafka/src/main/java/io/debezium/storage/kafka/history/KafkaSchemaHistory.java`). Kafka rejects keyless records on compacted topics (`storage/src/main/java/org/apache/kafka/storage/internals/log/LogValidator.java`, Kafka 4.3.2). | Pre-create the history topic as `delete` with infinite retention, as `oracle.adoc` ("require infinite retention") and the code imply. A compacted history topic breaks writes. |
| Lost slot after an upgrade | "The connector then skips any existing change events in the log, and only resumes streaming from the most recent position in the log. This can lead to silent data loss" (`postgresql.adoc`, "Upgrading PostgreSQL") | Before creating the slot the connector checks it: a missing slot, or one whose `restart_lsn` is after the stored LSN, makes the position unavailable; with `initial` or `no_data` the task fails, with `when_needed` it re-snapshots (`PostgresConnection.validateLogPosition`, `BaseSourceTask.validateSchemaHistory`; internal `log.position.check.enable`, default `true`). The page's own "Configuration and startup errors" section describes this failure. | With default settings, expect a loud startup failure, not a silent skip. Loss happens when someone works around the failure (offset reset, `no_data`, `trust_slot`). Follow the upgrade procedure. |
| MySQL binlog purged | "When the connector is restarted, the MySQL server no longer has the starting point and the connector performs another initial snapshot" (`shared-mariadb-mysql.adoc`, "MySQL purges binlog files") | With `initial` the task fails with "...no longer available on the server. Reconfigure the connector to use a snapshot mode when needed."; only `when_needed` re-snapshots (`BaseSourceTask.validateSchemaHistory`). The snapshot section of the same page says the connector "fails, and returns an error". | Plan for a failed task and a decision, not an automatic snapshot, unless you chose `when_needed`. |
| Database unavailable | "If this happens, the connector fails with an error and stops. When the server is available again, restart the connector." (`postgresql.adoc`, "PostgreSQL becomes unavailable"; same for MySQL) | `errors.max.retries` defaults to unlimited (`CommonConnectorConfig.DEFAULT_MAX_RETRIES = ErrorHandler.RETRIES_UNLIMITED`); retriable errors such as connection failures restart the connector internally after `retriable.restart.connector.wait.ms` (`BaseSourceTask`). The property reference documents this default. | The task usually stays `RUNNING` and reconnects by itself. Alert on Debezium's `Connected` metric and lag, not only on `FAILED` tasks. This file follows the property reference. |
| PostgreSQL `serializable` snapshot | `serializable` runs "in a transaction that uses a repeatable read isolation level, blocking concurrent DDL changes on the tables, and locking the database to index creation ... The entire range of table keys remains locked until the snapshot completes" (`postgresql.adoc`, `snapshot.isolation.mode`) | Runs `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE, READ ONLY, DEFERRABLE` (or `REPEATABLE READ` with the exported snapshot when the slot was just created) and takes no explicit locks unless `snapshot.locking.mode=shared` (`PostgresSnapshotChangeEventSource.snapshotTransactionIsolationLevelStatement`, `SharedSnapshotLock.java`). | Locking comes from PostgreSQL's normal rules for a long read transaction, not from Debezium-issued locks. Test DDL and index creation against a running snapshot in a non-production copy if it matters. |

## Checklist

- [ ] Every PostgreSQL connector uses `plugin.name=pgoutput`, its own slot and its own publication, created by the database team for the captured tables only.
- [ ] No table in any Debezium publication lacks a primary key or a replica identity.
- [ ] Retained WAL per slot and inactive slots are alerted on; `max_slot_wal_keep_size` is set below free WAL disk space, agreed with the database owners.
- [ ] Heartbeats are on for every PostgreSQL connector, with a heartbeat table in the publication where databases are quiet.
- [ ] The failover behaviour of slots on your PostgreSQL version and service (RDS, Aurora) is tested, and the runbook says what to do after a failover.
- [ ] MySQL: `binlog_format=ROW`, `binlog_row_image=FULL`, GTIDs on, binlog retention set (RDS `binlog retention hours`) to cover the longest accepted outage.
- [ ] MySQL schema history topics are pre-created: 1 partition, `cleanup.policy=delete`, infinite retention, RF 3, and protected from deletion.
- [ ] RDS and Aurora MySQL connectors avoid table-locked data snapshots (`snapshot.locking.mode=none` or `no_data` plus incremental snapshot).
- [ ] The connector database user has only the documented privileges; no superuser.
- [ ] `topic.prefix`, connector names, slot names and `database.server.id` are recorded and never changed.
- [ ] Retiring a PostgreSQL connector includes dropping its slot.
- [ ] Downstream consumers deduplicate or upsert by key; sinks handle deletes deliberately (`delete.tombstone.handling.mode`).
- [ ] Signal tables and topics have restricted write access.
- [ ] `scheduled.rebalance.max.delay.ms` and `offset.flush.interval.ms` are chosen for the Connect cluster that runs Debezium.

## Sources

Debezium paths are in the GitHub repository `debezium/debezium` at tag v3.7.1.Final; documentation pages under `documentation/modules/ROOT/`.

Debezium documentation:

- `pages/features.adoc`, `pages/architecture.adoc`, `pages/connectors/index.adoc`, `pages/connectors/index-sink.adoc`: what Debezium is, connector list and maturity.
- `pages/connectors/postgresql.adoc`: overview, snapshots, streaming, topic names, transaction metadata, events, replica identity, TOAST, setup, slots, publications, RDS, permissions, topologies, WAL disk space, multiple connectors, upgrades, properties, behaviour when things go wrong.
- `pages/connectors/mysql.adoc` and `partials/modules/all-connectors/shared-mariadb-mysql.adoc`: topologies, schema history, snapshots and locks, signals for binlog position, setup, binlog, GTIDs, permissions, behaviour when things go wrong.
- `partials/modules/all-connectors/ref-mariadb-mysql-rqd-connector-cfg-props.adoc`, `ref-mariadb-mysql-adv-connector-cfg-props.adoc`, `ref-connector-configuration-database-history-properties.adoc`, `ref-connector-pass-through-*.adoc`: MySQL and shared properties.
- `partials/modules/all-connectors/con-connector-incremental-snapshot.adoc`, `con-connector-ad-hoc-snapshots.adoc`, `con-connector-blocking-snapshot.adoc`, `con-connector-chunk-based-parallel-snapshots.adoc`: snapshots.
- `partials/modules/all-connectors/ref-connector-monitoring-*.adoc`, `frag-common-mbean-name.adoc`: metrics.
- `pages/configuration/signalling.adoc`, `pages/configuration/eos.adoc`, `pages/configuration/storage.adoc`, `pages/configuration/topic-auto-create-config.adoc`, `pages/configuration/avro.adoc`.
- `pages/transformations/event-flattening.adoc`, `pages/transformations/outbox-event-router.adoc`.
- `pages/connectors/oracle.adoc` (history topic retention), `mongodb.adoc`, `sqlserver.adoc`, `db2.adoc`, `cassandra.adoc`, `cockroachdb.adoc`, `vitess.adoc`, `spanner.adoc` (capture mechanisms).

Debezium code:

- `pom.xml`: Kafka 4.3.1, PostgreSQL driver, binlog client versions. `LICENSE.txt`: Apache 2.0.
- `debezium-connector-common/src/main/java/io/debezium/connector/common/BaseSourceTask.java`: startup validation, commit, retriable restarts.
- `debezium-connector-common/src/main/java/io/debezium/config/CommonConnectorConfig.java`: shared defaults.
- `debezium-connector-postgres/src/main/java/io/debezium/connector/postgresql/`: `PostgresConnectorConfig.java`, `PostgresConnector.java`, `PostgresConnectorTask.java`, `PostgresStreamingChangeEventSource.java`, `PostgresSnapshotChangeEventSource.java`, `PostgresOffsetContext.java`, `SourceInfo.java`, `PostgresPartition.java`, `connection/PostgresConnection.java`, `connection/PostgresReplicationConnection.java`, `snapshot/lock/SharedSnapshotLock.java`.
- `debezium-connector-binlog/src/main/java/io/debezium/connector/binlog/`: `BinlogConnectorConfig.java`, `BinlogConnector.java`, `BinlogSnapshotChangeEventSource.java`, `BinlogOffsetContext.java`, `BinlogSourceInfo.java`.
- `debezium-storage/debezium-storage-kafka/src/main/java/io/debezium/storage/kafka/history/KafkaSchemaHistory.java`; `debezium-connector-common/src/main/java/io/debezium/relational/HistorizedRelationalDatabaseConnectorConfig.java`.
- `debezium-connect-plugins/src/main/java/io/debezium/transforms/ExtractNewRecordState.java`, `ExtractNewRecordStateConfigDefinition.java`.
- `debezium-connector-common/src/main/java/io/debezium/pipeline/signal/channels/KafkaSignalChannel.java`.

Kafka 4.3.2 (the GitHub repository `apache/kafka`): `storage/src/main/java/org/apache/kafka/storage/internals/log/LogValidator.java` (keyless records on compacted topics).

Strimzi 1.3.1 (the GitHub repository `strimzi/strimzi-kafka-operator`): `packaging/install/cluster-operator/047-Crd-kafkaconnector.yaml`; `documentation/modules/configuring/con-external-config.adoc`.

Apicurio Registry 3.4.0 (the GitHub repository `Apicurio/apicurio-registry`): `docs/modules/ROOT/pages/getting-started/assembly-configuring-kafka-client-serdes.adoc`.

Other official pages, all read 2026-12-10:

- Debezium release page: https://debezium.io/releases/3.7/
- AWS, Performing logical replication for Amazon RDS for PostgreSQL: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.FeatureSupport.LogicalReplication.html
- AWS, Managing logical slot synchronization for RDS for PostgreSQL: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Appendix.PostgreSQL.CommonDBATasks.pglogical.slot.synchronization.html
- AWS, Overview of PostgreSQL logical replication with Aurora: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.Logical.html
- AWS, Setting up logical replication for your Aurora PostgreSQL DB cluster: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.Logical.Configure.html
- AWS, Limitations and considerations for Amazon RDS blue/green deployments: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/blue-green-deployments-considerations.html
- AWS, Setting and showing binary log configuration (RDS for MySQL): https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/mysql-stored-proc-configuring.html
- AWS, Configuring RDS for MySQL binary logging: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_LogAccess.MySQL.BinaryFormat.html
- AWS, Configuring Aurora MySQL binary logging: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/USER_LogAccess.MySQL.BinaryFormat.html
- PostgreSQL documentation (version 19, "current"), Replication settings: https://www.postgresql.org/docs/current/runtime-config-replication.html
- PostgreSQL documentation, Publication: https://www.postgresql.org/docs/current/logical-replication-publication.html

## Self-check questions

1. Name three things log-based CDC captures that a query-based JDBC source cannot.
2. A PostgreSQL connector has been `FAILED` since Friday evening. What is happening on the database, and what two settings would have limited the damage?
3. Why does a PostgreSQL connector on a quiet database inside a busy instance make WAL grow, and how do you fix it?
4. You start a MySQL connector with default settings against Aurora MySQL. What happens to application writes during the initial snapshot, and how would you avoid it?
5. List the settings the MySQL schema history topic must have, and say what happens if it is deleted.
6. After a failover the connector fails with "...is trying to read change stream starting at ..., but this is no longer available on the server". A colleague proposes deleting the connector's offsets. What does that do, and what is lost?
7. A sink writing to S3 never shows deleted rows. Which transform setting explains it, and what would you change?
8. What does Debezium's documentation say about exactly-once delivery, and what does exactly-once source support not cover?

> [!success]- Answers
> 1. Deletes, every intermediate change between polls (each committed update), and transaction metadata such as the transaction ID and log position, without needing an "updated at" column.
> 2. The replication slot retains all WAL since the connector's last confirmed position, so `pg_wal` grows at the full WAL rate until the disk fills. A slot lag alert would have caught it, and `max_slot_wal_keep_size` would have capped retention at the cost of a re-snapshot. (Heartbeats do not help a stopped connector.)
> 3. WAL is shared by all databases, but the slot only sees events of its own database; with no captured events there are no offset commits and no LSN confirmations. Enable `heartbeat.interval.ms` and a `heartbeat.action.query` that writes to a heartbeat table in the captured database (and in the publication with `pgoutput`).
> 4. Aurora does not allow a global read lock, so the connector takes table-level read locks and, with `minimal` locking, holds them until all tables are read: writes to captured tables are blocked for the whole snapshot. Use `snapshot.locking.mode=none` (only if no DDL runs during the snapshot) or `snapshot.mode=no_data` followed by an incremental snapshot.
> 5. One partition, `cleanup.policy=delete`, infinite retention (`retention.ms` and `retention.bytes` unlimited), and a sensible replication factor. If it is deleted, the connector fails at start with "The db history topic is missing..."; `snapshot.mode=recovery` rebuilds it only if no DDL happened since the stop, otherwise a new connector with a full snapshot is needed.
> 6. With `initial`, a connector without offsets takes a new full snapshot; with `no_data` it starts streaming from the new slot. Either way the changes between the old position and the new slot are never streamed. A full snapshot restores the final state but deletes in the gap are never emitted; `no_data` loses the gap entirely. The decision must be explicit and consumers told.
> 7. `ExtractNewRecordState` with the default `delete.tombstone.handling.mode=tombstone` drops the delete event and keeps only a tombstone, which an append-only sink ignores. Use `rewrite` so a delete becomes a row with `__deleted=true`.
> 8. The connector pages say exactly-once in normal operation and at-least-once with possible duplicates during recovery; the exactly-once page says Debezium provides at-least-once and can join Kafka Connect's exactly-once source support (distributed mode, `exactly.once.source.support=enabled`, `exactly.once.support=required`, `transaction.boundary=poll`), with a warning about open Kafka transaction issues. It does not cover the schema history topic written by Debezium's own producer, `read_uncommitted` consumers, changes the database no longer has, or duplicates made by sinks.

**Next:** [[13 - The S3 Sink in Depth]]
