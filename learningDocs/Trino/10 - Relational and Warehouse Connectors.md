#trino #connectors #performance

# Relational and Warehouse Connectors

> [!abstract] What you will learn
> - Which seven of these eight connectors use JDBC, and why BigQuery is different.
> - How many splits a scan creates, and why more workers don't make one normal JDBC scan faster.
> - What each connector can send to the source: filters, aggregations, joins, Top-N and limits.
> - Why text filters are treated differently, and how to check what was pushed down.
> - How dynamic filters change the SQL sent to a source, and what their wait costs.
> - How writes work, how many connections they can open, and what can be left behind after a failure.
> - How Trino can overload a production database, and which limits really protect it.
> - The setup, type and tuning problems to check for each connector.

This file covers PostgreSQL, MySQL, SQL Server, Oracle, Redshift, Snowflake, ClickHouse and BigQuery in open-source Trino 484. It uses the terms from [[01 - How Trino Works]]. Pushdown and dynamic filtering in general are in [[06 - Query Optimization]]. Retry support is in [[05 - Scaling, Upgrades and Fault Tolerance]]. Deployment is in [[04 - Deploying Trino on EKS]].

## Summary

- **Seven of the eight connectors use JDBC** (Java Database Connectivity, Java's standard way to connect to databases). **BigQuery uses Google's APIs instead.**
- **A normal JDBC scan has one split.** One worker runs one query over one connection. Adding workers doesn't make that scan faster. Redshift can create many splits by first writing the result to S3 with `UNLOAD`. BigQuery normally creates one split per read stream.
- **The overload risk comes from concurrency and expensive queries.** Several users, catalogs and clusters can each open scans. A single pushed-down join or aggregation can also use a lot of the source's CPU.
- **Pushdown moves work to the source.** It can send far less data to Trino, but it can also make a production database slower. Join pushdown is cost-based by default for PostgreSQL, MySQL, SQL Server and Redshift.
- **Text is a special case.** Databases can compare and sort text differently from Trino. Depending on the connector, the operation and the type, Trino sends none of a text filter, sends it as a first pass and checks again, or sends all of it.
- **The shared JDBC code waits up to 20 seconds for dynamic filters.** All seven JDBC connectors use it. BigQuery doesn't use dynamic filters to limit what it reads.
- **Statistics come from the source** for PostgreSQL, MySQL, SQL Server and Redshift. Trino 484 doesn't read table statistics for the other four.
- **Default JDBC inserts write the data twice on the target**: first to a temporary table, then to the final table.
- **Resource groups limit queries, not connections.** Use a dedicated database account with its own connection limit and time limit. For production databases, a read replica is usually the safest place to read from.
- **Snowflake, and BigQuery with its default settings, need two JVM flags.** The standard launcher adds only one of them. See [JVM flags](#jvm-flags-for-snowflake-and-bigquery).

## At a glance

| Connector | Uses JDBC | Splits for a normal table scan | Join pushdown default | Table statistics |
|---|---|---|---|---|
| PostgreSQL | Yes | 1 | On, cost-based | Yes |
| MySQL | Yes | 1 | On, cost-based | Yes |
| SQL Server | Yes | 1 | On, cost-based | Yes |
| Oracle | Yes | 1 | **Off**, and **not cost-based** if you turn it on | No |
| Redshift | Yes | 1, or one per file with `UNLOAD` | On, cost-based | Yes |
| Snowflake | Yes | 1 | Off. The normal code path can't convert join conditions either. | No |
| ClickHouse | Yes | 1 | Off, and not documented | No |
| BigQuery | **No** | One per Storage Read API stream, or 1 in the cases [listed below](#bigquery) | Not supported | No |

The documentation lists these minimum source versions and default ports. Both the coordinator and the workers need network access.

| Source | Minimum version in the 484 documentation | Default port |
|---|---|---|
| PostgreSQL | 12 | 5432 |
| MySQL | 5.7 or 8.0 and higher | 3306 |
| SQL Server | 2019, or Azure SQL Database | 1433 |
| Oracle | **23** | 1521 |
| ClickHouse | 25.3, or Altinity 23.3 | 8123 |
| Redshift | None listed | 5439 |
| Snowflake, BigQuery | Services without a version to choose | 443 for BigQuery. Use your account's connection settings for Snowflake. |

## How a JDBC scan works

```mermaid
flowchart LR
  coord["Coordinator: plan, metadata and statistics"] -->|"metadata queries"| db["Source database"]
  coord -->|"one split"| worker["One worker"]
  worker -->|"one connection, one SELECT"| db
  db -->|"rows"| worker
  worker -->|"pages through an exchange"| others["Other workers"]
```

1. The coordinator reads metadata, and statistics if the connector supports them.
2. It pushes as much of the query as it safely can into the table scan.
3. If there's a useful dynamic filter, it may wait before it creates the split.
4. The shared JDBC code creates **one split**. One worker opens a connection, sends a `SELECT` and turns the rows into pages.
5. Exchanges can spread those pages across workers for later joins and aggregations. **Those steps can run in parallel, but the read from the source can't.**

The source may use several CPU cores to run that one query. That is the source's own parallelism, not Trino's.

This matters in practice:

- **Adding workers or CPU to Trino doesn't fix a slow JDBC read.** Reduce the rows and columns, improve the source query, or copy the data to a data lake.
- **A table's partitions in the source don't become Trino splits** in these connectors.
- **Each table scan left in the plan adds its own source query.** Two unpushed tables in a join mean two queries. A fully pushed join can need only one.
- **With fault-tolerant execution, a retried scan reads the source again.** Two attempts can see different data unless the source gives them the same snapshot.

### How rows are fetched

The **fetch size** tells a JDBC driver how many rows to fetch at a time. It affects memory and network round trips. It doesn't create splits.

| Connector | Default behavior in the connector code |
|---|---|
| PostgreSQL, Redshift, Oracle | `max(100000 / columns, 1000)` rows, using whole-number division. Catalog properties can replace it: `postgresql.fetch-size`, `redshift.fetch-size` and `oracle.fetch-size`. |
| MySQL | Turns on the driver's streaming results. |
| SQL Server, Snowflake, ClickHouse | The connector doesn't set a fetch size, so the driver decides. |

PostgreSQL and Redshift also turn off auto-commit (which commits each statement by itself), because their fetch size may otherwise be ignored. A long read can then keep a transaction open. Watch long transactions and cleanup on the source.

For MySQL and SQL Server, if Trino closes a result before reading it all, it **aborts the connection**. Their drivers would otherwise try to read the remaining rows. Trino also tries to cancel the running statement when it closes a JDBC scan. Cancellation depends on the driver and database, so check on the source that the query really stopped.

### Scan-byte limits don't see JDBC reads

The shared JDBC reader reports **zero physical bytes**. This has two effects:

- `Physical input` in `EXPLAIN ANALYZE` isn't useful for measuring a normal JDBC scan. Use input rows, time and the source's metrics.
- **`query.max-scan-physical-bytes` and resource group scan quotas can't limit normal JDBC reads.** Don't rely on them to protect a database. [[07 - Workload Management and Multiple Clusters]] explains these limits.

Redshift `UNLOAD` file reads and BigQuery readers do report bytes. They may not match what the vendor bills.

## Connections

### Metadata connections

`query.reuse-connection=true` is the default. **On the coordinator**, it can keep an idle metadata connection for the same Trino query for up to 2 seconds, with at most 10 idle connections in the cache. It isn't a shared pool for all queries, and the 10 doesn't limit open connections. Workers don't use this cache.

If metadata caching is off, browsing schemas, planning queries and reading statistics can add source queries. The default, `metadata.cache-ttl=0s`, turns it off. Turning it on can reduce load but can also show stale tables, columns or statistics. The cache has its own settings:

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `metadata.cache-ttl` | `0s` (off) | **Rule of thumb:** try a short time, such as 30 seconds, if metadata queries cause measurable load. Compare source queries and planning time before and after. | Stale metadata. |
| `metadata.statistics.cache-ttl` | Same as `metadata.cache-ttl` | Statistics queries are slow but table definitions must be fresh. It can be set by itself. | Plans may use old statistics. |
| `metadata.schemas.cache-ttl` and `metadata.tables.cache-ttl` | Same as `metadata.cache-ttl` | Names need different cache times. Set `metadata.cache-ttl` to a non-zero value first. | New or deleted objects may not appear correctly. |
| `metadata.cache-missing` | `false` | You see many repeated lookups for missing objects. | A new object may seem to be missing until its entry expires. |
| `metadata.cache-maximum-size` | `10000` objects | Only if a measured cache is too small. The metadata or statistics cache must be on. | A larger cache uses more memory. |

The `system.flush_metadata_cache()` procedure in a JDBC catalog clears its cache. Clearing it makes later queries ask the source again.

### Worker connections and pools

For the seven JDBC connectors, **only Oracle uses a connection pool in the connector, and it's on by default**. A **connection pool** keeps open connections for later use. The other six have no shared pool on the workers. The source still needs a limit of its own.

| Oracle property | Default | When to change it | Risk |
|---|---|---|---|
| `oracle.connection-pool.enabled` | `true` | Only if testing shows that the pool causes a problem. | Turning it off can create many new connections. It also removes Trino's local pool limit. |
| `oracle.connection-pool.min-size` | `1` | Keep it low unless opening connections is slow enough to matter. | Idle sessions multiply by the number of nodes and catalogs. |
| `oracle.connection-pool.max-size` | `30` | Set it from the database's connection budget. | Too low makes queries wait or fail. Too high can use up the database's sessions. |
| `oracle.connection-pool.inactive-timeout` | `20m` | Idle connections stay open too long, or are opened and closed too often. | Longer keeps sessions open. Shorter can cause more connections. |
| `oracle.connection-pool.wait-duration` | `3s` | Waiting briefly is safer than failing at once. | Longer waits hide a shortage and can make queries slower. |

**The Oracle pool belongs to one JVM and one catalog.** With 10 workers and one coordinator, the default maximum is `(10 + 1) × 30 = 330` possible connections for one catalog. This is a limit for each pool, not for the cluster. The code also runs Oracle's query call on Trino's driver thread. A slow call that hasn't returned its first result can therefore occupy worker execution capacity.

The shared JDBC code may retry some failures when it opens connections and runs other JDBC operations. It makes at most 5 attempts in total, within 30 seconds, waiting 50 ms at first and up to 5 seconds. It retries transient SQL errors, meaning errors that may go away. Oracle also treats its recoverable SQL errors this way. This doesn't make a lost read continue from its last row, and it doesn't guarantee that retrying a write is safe. During an outage, retries can add more connection attempts.

## Pushdown

### What the shared JDBC code does

| Operation | Default | What limits it |
|---|---|---|
| **Columns** | Reads only the columns the plan needs | `SELECT *` makes every accessible column necessary. |
| **Filters on column values** | Supported | Rules depend on the type and connector. Trino can keep all or part of the filter. |
| **More complex filter expressions** | On: `complex-expression-pushdown.enabled=true` | The connector must be able to convert that exact expression. |
| **Aggregations** | On: `aggregation-pushdown.enabled=true` | Every aggregate and input must be supported, and some connectors don't group by text in the source. If one aggregate isn't supported, **the aggregation isn't pushed down**. |
| **Joins** | `join-pushdown.enabled=false` in the shared code, but `true` for PostgreSQL, MySQL, SQL Server and Redshift | Both inputs must use the same catalog. The connector must also support the join type and every condition. |
| **Top-N** (`ORDER BY` with `LIMIT`) | On where supported: `topn-pushdown.enabled=true` | Text and database sort rules matter. Oracle has no Top-N pushdown. |
| **Limit** | Used where supported | All seven JDBC connectors support it. A limit over 2,147,483,647 isn't pushed down. |

Filters must also be supported when there is an aggregation above them. **If Trino must check a filter again, it can't push an aggregation through that filter safely.** An apparently small text filter can therefore make Trino read many rows.

The matching catalog session properties are `complex_expression_pushdown`, `aggregation_pushdown_enabled`, `join_pushdown_enabled` and `topn_pushdown_enabled`.

### Many values: the compaction threshold

`domain-compaction-threshold` sets how many separate values or ranges Trino pushes down before it uses a simpler filter. A list of numbers usually becomes **one range from the lowest to the highest value**. Trino then keeps the original condition to remove extra rows.

The default is `256`, except for ClickHouse, where it is `1000`. The maximum you can set is `500` for SQL Server and `1000` for Oracle. The session property is `domain_compaction_threshold`.

**A list of text values may behave differently.** A text range isn't safe for some connectors. If compaction would create one, the code for PostgreSQL (by default), SQL Server and Snowflake sends **none of that text condition**. MySQL's documentation says text filters are never pushed, so the threshold doesn't matter there. One more value can therefore turn a small indexed lookup into a much larger read.

**Rule of thumb:** test a higher threshold only when the larger list lets the source use an index or skip much more data. Long lists can make source queries slower to plan and run. Compare the SQL, the source plan and the rows read.

### Text filters and collations

A **collation** is a database's set of rules for comparing and sorting text. It can ignore case or accents. Some sources also ignore spaces at the end when they compare values. Trino's `VARCHAR` comparison is case-sensitive and counts those spaces.

A **first-pass filter** asks the source for rows that could match, and then Trino checks them again. It still saves data transfer, but the plan keeps a `Filter`. **That filter doesn't prove that nothing was pushed down.**

This table describes comparisons between a column and literal values, such as `name = 'Ana'`. Long lists also follow the compaction rules above.

| Connector | Equality and `IN` on text | Not equal and ranges on text |
|---|---|---|
| PostgreSQL | **Documented:** pushed | **Documented:** not equal (`!=`) is pushed. Ranges aren't pushed unless you turn on the experimental collation setting. |
| MySQL | **Documented:** no text filters are pushed | **Documented:** not pushed |
| SQL Server | A first-pass filter for `VARCHAR` and `NVARCHAR`, and for `CHAR` and `NCHAR` with a case-insensitive collation. Pushed in full for case-sensitive `CHAR` and `NCHAR`. | Not equal can be pushed for case-sensitive `CHAR` and `NCHAR` only. Ranges aren't pushed. |
| Oracle | Pushed in full for normal `CHAR` and `VARCHAR2` types. Not pushed for `CLOB` and `NCLOB`. | Same as for equality, including ranges. |
| Redshift | Pushed in full for mapped `CHAR` and `VARCHAR` | Pushed, including ranges |
| Snowflake | A first-pass filter for mapped text | Not pushed |
| ClickHouse | **Documented:** pushed for Trino text types. `Enum` is one of them. `String` and `FixedString` become `VARBINARY` by default, so this applies only when they are mapped to `VARCHAR`. | **Documented:** not pushed for text types |
| BigQuery | Pushed for `STRING` | Pushed, including ranges |

For SQL Server, names containing `_CS` or `_BIN` count as case-sensitive. `_CS` can still ignore other differences, such as accents. The SQL Server documentation says to use a `_BIN2` collation to match Trino exactly.

`LIKE` is separate. In the code, PostgreSQL and ClickHouse can push supported `VARCHAR` patterns, and SQL Server can do it when the column is case-sensitive. MySQL's documentation says text filters aren't pushed. A `LIKE` with a wildcard at the start can still scan a whole table **in the source**.

> [!warning] Check text filters on the source before you rely on them
> **PostgreSQL:** the code doesn't push `!=` between a text column and a literal by default, so a query can read many more rows than the documentation suggests. A statement that needs that filter fully pushed can also fail or use another write method. **ClickHouse:** the code doesn't push `Enum` filters. It pushes text ranges and `!=` for `String` mapped to `VARCHAR`, so the source's comparison rules can affect results. **MySQL:** the code can push some text filters, which adds work on the source. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### Join pushdown

The normal `AUTOMATIC` strategy in PostgreSQL, MySQL, SQL Server and Redshift needs size estimates for both inputs **and** for the join result. If any of them is missing, it doesn't push the join. Otherwise, it pushes the join only when:

`estimated join size < 1.25 × (estimated left size + estimated right size)`

The connector must first be able to convert the join. The comparison estimates data size, not the source's CPU, locks or spare capacity. **A cost-based choice can still be bad for a busy production database.**

| Connector | Important join rules |
|---|---|
| PostgreSQL | No full outer joins. Text equality joins can be pushed. |
| MySQL | No full outer joins. The normal code path converts supported numeric comparisons, not text joins. |
| SQL Server | The normal code path supports numeric comparisons, but not ordinary text equality joins. |
| Redshift | No full outer joins. Equality and range conditions can be pushed, including some text conditions. |
| Oracle | Off by default. If you turn it on, supported joins are pushed **without the shared cost check**. Numeric and supported text comparisons can be converted. |
| Snowflake | Off by default. The normal code path has no converter for join conditions, so changing `join-pushdown.enabled` isn't enough. |
| ClickHouse | Off by default and not listed in its documentation. If you turn it on, the limited converter has **no cost check**. Don't use this as a supported feature. |
| BigQuery | Not implemented in the connector. |

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `join-pushdown.enabled` | `true` for PostgreSQL, MySQL, SQL Server and Redshift. `false` for the other JDBC connectors. | **Rule of thumb:** turn it off for a busy source if pushed joins use too many resources. Compare the source plan and impact first. | Off can send much more data to Trino. Turning it on for Oracle removes the cost check from the decision. |
| `join-pushdown.strategy` | `AUTOMATIC`, for the four cost-aware connectors only | **Documented:** use `EAGER` only for testing and troubleshooting. | It ignores the cost check, so a bad join can overload the source and return many rows. |

The catalog session property for the strategy is `join_pushdown_strategy`. Test any change in a single session first.

### Table statistics

The **cost-based optimizer** uses table estimates to choose plans. See [[06 - Query Optimization]]. For PostgreSQL, MySQL, SQL Server and Redshift, `statistics.enabled` is `true` by default. Maintain statistics in the **source database**, because Trino reads them from there.

- **PostgreSQL:** Trino uses PostgreSQL's row and column statistics. If the table has never been analyzed or vacuumed, its row count can be unknown.
- **MySQL:** index and histogram statistics can add column estimates. A **histogram** describes how values are spread across a column. The documentation says MySQL 8.0 and later can create histograms. Without one, the column must be first in an index.
- **SQL Server:** Trino can use single-column statistics. Some are created by SQL Server, and the documentation shows how to create missing ones.
- **Redshift:** Trino reads Redshift's statistics. If a join isn't pushed, use `SHOW STATS` to check whether estimates are available.

`SHOW STATS FOR example.sales.orders` shows what Trino receives. Reading statistics adds a small amount of load. Turning off `statistics.enabled` can stop cost-based join pushdown and make join choices worse. **Only change it if statistics queries cause a measured problem.**

## Dynamic filtering

In a join, Trino can collect values from the smaller side and add them to the scan of the other side. [[06 - Query Optimization]] explains how they are collected. For all seven JDBC connectors:

1. The coordinator can wait for the filter before it creates the source split. `dynamic-filtering.wait-timeout` defaults to **20 seconds**.
2. It adds the available values to the JDBC scan. They become part of the source SQL if the connector supports that condition.
3. The same text and compaction rules apply as for normal filters. A filter shown in Trino's plan may therefore be missing from the source SQL, or changed to a wider range.

The shared connector feature is off for a scan with a pushed-down limit, because adding a filter could make that limited query slower. It's also skipped if there's nothing to filter.

The wait is a **maximum**, not a fixed 20-second delay. If the filter isn't ready in time, the scan starts with what is available. **A filter that arrives after a JDBC scan starts isn't added to its running SQL.** The scan may already be reading a whole table.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `dynamic-filtering.enabled` | `true` | Turn it off in one session to compare a query that waits but gains nothing. | Useful filters may no longer reach the source. |
| `dynamic-filtering.wait-timeout` | `20s` | **Rule of thumb:** increase it when a small, selective build side usually takes just over 20 seconds and the target scan is expensive. Lower it if queries wait for filters that rarely help. Compare the same queries with several values. | Higher can add delay. Lower can start much larger source scans. |

The catalog session properties are `dynamic_filtering_enabled` and `dynamic_filtering_wait_timeout`.

Redshift also applies the filter **before** it creates its `UNLOAD` query. The Parquet reader for the unloaded files doesn't use later dynamic filters. BigQuery doesn't use them in its split or read-session code, so there's no connector wait to tune. Trino can still filter its rows after reading them, as [[06 - Query Optimization]] explains. This reduces join work, but not BigQuery read traffic.

## Writes

### What a normal JDBC insert does

```mermaid
flowchart LR
  rows["Rows in Trino"] --> writers["Writers, each with its own connection"]
  writers -->|"batches"| temp["Temporary table in the target schema"]
  temp -->|"INSERT ... SELECT"| target["Target table"]
  target --> cleanup["Drop temporary table"]
```

By default, Trino creates a temporary table. Writers add rows in batches and **commit each batch to that table**. At the end, a single source statement copies the rows into the target table. Trino then drops the temporary table.

**CTAS (`CREATE TABLE AS SELECT`) is different.** With `retry-policy=NONE`, the shared code writes a temporary table and then **renames** it, so there's no second copy. With query or task retries, it creates the target and a temporary table, then copies the successful rows, like an insert.

For inserts, this keeps unfinished batches out of the target table. It also has costs:

- **The target writes the data twice** and needs space for both copies.
- The final copy can create locks, log traffic, replica lag and extra disk use.
- The database account needs permission to create, write to, read from and drop these tables.
- A failed cleanup can leave tables with names starting with `tmp_trino_`. Check that the query has ended before you remove one.

`insert.non-transactional-insert.enabled=true` skips the temporary table. **Documented:** data can be corrupted in rare cases if the insert fails, because it can't be rolled back. **Committed batches can remain in the target.** Running it again can then create duplicates. In the code, it can't be used with Trino query or task retries, as the [write warning](#other-write-operations) explains. Use it only when partial results are easy to find and safe to replace.

### Write connections

Each writer opens a connection. For these JDBC connectors, writer scaling is off, so a normal insert uses `task.min-writer-count` writers in each writing task. The default is `1`.

**When Trino redistributes rows before a write and `retry-policy` isn't `TASK`, the number of writer tasks is limited by the smallest of:**

- Available workers
- `write.parallelism`, default `8` (allowed range 1-128)
- `query.max-writer-task-count`, default `100`

`redistribute-writes=true` is the default. If it's off, don't assume that these task limits apply. A source table with one split may then write from one worker, while other plans may have more writers. With `TASK` retries, **the code doesn't apply `write.parallelism` or `query.max-writer-task-count` as a writer-node limit for this exchange**. Rely on a database connection limit and test with concurrent writes.

A normal insert can therefore have up to 8 write connections, even with 100 workers. If you change `task.min-writer-count` to 2, the same 8 tasks can open 16. Extra connections for metadata, setup and cleanup aren't included. Other statements can also open more than one set of connections.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `write.parallelism` | `8` | **Rule of thumb:** start with 2-4 on a shared production database. Increase it only if the target has spare capacity and throughput rises. | More connections, locks, log writes and replica lag. |
| `write.batch-size` | `1000` rows | **Documented:** don't change it, because this can reduce performance. | Large batches can use more memory and make failures more expensive. Small batches add round trips. |
| `insert.non-transactional-insert.enabled` | `false` | Only for writes where partial results can be detected and replaced safely. | Failed queries can leave rows in the target. |
| `merge.non-transactional-merge.enabled` | `false` | **Documented:** MySQL and PostgreSQL need it for `MERGE`. Use it only if a partial update is acceptable. Read the [write warning](#other-write-operations) first. | A failed `MERGE` can leave some changes in place. |

The catalog session properties are `write_parallelism`, `write_batch_size`, `non_transactional_insert` and, according to the documentation, `non_transactional_merge_enabled`.

> [!warning] The documented MERGE session property doesn't exist in the code
> The code calls it `non_transactional_merge`, so setting the documented name fails. Run `SHOW SESSION LIKE '<catalog>.%'` to check, or use the catalog property. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### Other write operations

| Connector | Row-level `MERGE` | Writes with query and task retries |
|---|---|---|
| PostgreSQL, MySQL | **Documented:** yes, with non-transactional `MERGE` on. The code also needs a primary key on the target. | **Documented:** yes, with any retry policy |
| SQL Server, Oracle, Redshift | No | **Documented:** yes, with any retry policy |
| Snowflake, ClickHouse | No | **No** |
| BigQuery | No | **Documented:** yes, with any retry policy. It uses its own write code. |

> [!warning] Some documented writes fail when retries are on
> - **Non-transactional inserts:** the shared JDBC code rejects them with query or task retries. Turn them off when you use retries.
> - **MySQL `MERGE`:** the code rejects it whenever retries are on. Run it with `retry-policy=NONE`, for example on another cluster.
> - **PostgreSQL `MERGE`:** the code rejects it with retries if the documented non-transactional setting is on. **Turning on that setting can also leave a partial update.** In the code, PostgreSQL has a transactional `MERGE` that works without the setting. It can also work with retries. Test that first.
>
> See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484) and [[05 - Scaling, Upgrades and Fault Tolerance]].

**Documented:** for connectors that support `UPDATE`, the assigned values and predicates must be constants, and one statement can't update every column in a row. For connectors whose page includes the `DELETE` limitation, a `DELETE` with a `WHERE` clause works only if its condition can be pushed fully. **A text filter that Trino must check again can therefore stop a delete.** The code can use row-level merge for some other PostgreSQL and MySQL updates and deletes, so the limits above apply. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Check the connector page and try the exact statement on test data. See [[05 - Scaling, Upgrades and Fault Tolerance]] before using retries with writes.

## Type mapping

Connectors translate source types to Trino types, and not always exactly. This affects results, pushdown and writes.

| Source | What to check |
|---|---|
| **All JDBC connectors** | By default, `unsupported-type-handling=IGNORE` **hides columns** with unsupported types. `CONVERT_TO_VARCHAR` may show them as text instead. Text can have a different order, precision or filter behavior. |
| **PostgreSQL** | `NUMERIC` without precision becomes Trino `NUMBER`. Arrays are disabled by default. An `ENUM` becomes text, but its order in PostgreSQL may not be alphabetical. |
| **MySQL** | `TIMESTAMP` becomes `TIMESTAMP WITH TIME ZONE`. The connector uses the Trino JVM's time zone for the MySQL session, and MySQL must know that zone. `DATETIME` becomes `TIMESTAMP`. Unsigned integers may need a larger Trino type: `BIGINT UNSIGNED` becomes `DECIMAL(20,0)`. |
| **SQL Server** | Trino writes `VARCHAR` and `CHAR` using SQL Server's `NVARCHAR` and `NCHAR` types. Text longer than 4,000 characters uses `NVARCHAR(max)`. Date and time filters with values before 1583 aren't pushed down. |
| **Oracle** | Oracle `DATE` includes a time and becomes `TIMESTAMP(0)`. Unbounded Trino `VARCHAR` becomes `NCLOB`, and filters on it aren't pushed down. The docs warn that dates before 1582-10-15 can be wrong. |
| **Redshift** | Check numeric precision, dates and timestamps. Also compare results with `UNLOAD` on and off. AWS says Parquet unload keeps timestamp values for `TIMESTAMPTZ`, but not their time zone. |
| **Snowflake** | Semi-structured types, such as `VARIANT` and `ARRAY`, are unsupported by default, so their columns are hidden. Check the meaning of each timestamp type too. |
| **ClickHouse** | `String` and `FixedString` become `VARBINARY` by default. Mapping them to `VARCHAR` needs valid text. Trino turns `UInt64` into a decimal, and doesn't push filters on `Decimal` or `Float32`. |
| **BigQuery** | `TIMESTAMP` uses UTC. **Columns with unparameterized `BIGNUMERIC`, or more than 38 digits, are hidden.** `TIMESTAMP` columns are also hidden when a read uses the query API instead of the Storage Read API. |

Before releasing a new catalog, compare `SHOW COLUMNS` with the source. Use known rows to test empty text, spaces at the end, accents, null values, time zones, the largest numbers and old dates. Check both reads and writes.

`decimal-mapping` is a separate setting. PostgreSQL, MySQL and ClickHouse default to `MAP_TO_NUMBER` when a decimal can't fit a Trino `DECIMAL`. Redshift uses an older module whose default is `STRICT`, which doesn't map unsupported decimals. Oracle has its own number settings. **Don't choose rounding just to make an unsupported column appear.** It can change financial or other exact data.

## How Trino can overload a source

### Where the load comes from

| Cause | Why it grows | Main control |
|---|---|---|
| **Many queries at once** | Each unpushed table scan can run its own query and use its own connection. | Resource groups in Trino, plus the source's connection limit |
| **Large scans** | One connection can still read a huge table and use most of the source's disk and cache. | Better filters and indexes, read replicas, source time limits or copied data |
| **Expensive pushed work** | Joins, aggregations and sorting use the source's CPU, memory and temporary storage. | Source workload limits, and targeted pushdown changes |
| **Parallel writes** | Each writer can use a connection. Temporary copies add more writes. | `write.parallelism`, plus source limits |
| **Source-specific parallelism** | Oracle pools multiply by node. BigQuery creates many read streams. Redshift `UNLOAD` uses the source's slices. | Connector-specific limits and source controls |
| **Metadata** | Tools can list thousands of tables and columns, or ask for them often. | Short metadata caching and well-configured tools |
| **Retries and extra clusters** | Failed work runs again. Blue and green clusters both open connections during a release. | Budget for all clusters, and watch retries during an outage |

Autoscaling workers doesn't add splits to one normal JDBC scan. **It can still allow more queries, writer tasks or Oracle pools.** Count these when you change a cluster's size or concurrency.

### Use several layers of protection

1. **Read from a replica, a reporting database or copied data.** Keep heavy reports off the production writer.
2. **Create a separate database account for each Trino catalog or workload.** Give it only the access it needs. Use a read-only account for reads.
3. **Set a connection limit on the source** for that account. Leave connections for applications, administrators, monitoring and failover.
4. **Set a time limit and resource limits on the source.** Include memory, temporary storage, I/O or concurrency if the source supports them.
5. **Put queries that use the source in a smaller Trino resource group.** Selectors have no field for the catalogs a query uses. `queryText` can match the SQL text, but it can miss tables reached through a default catalog or a view. Use controlled users, groups, sources or client tags, or use a separate cluster. Treat labels that clients set themselves as routing information, not security controls.
6. **Use Trino query time and CPU limits too.** A source limit is still needed, because cancellation might not stop the source at once. Scan-byte limits don't protect normal JDBC sources.
7. **Move repeated reports to the data lake** and test their freshness. [[08 - Object Storage, File Formats and Caching]] explains the storage choices. [[09 - Table Formats]] covers the table formats.

Access control must also stop users from going around the resource group. It should cover any catalog that uses a powerful database account. See [[07 - Workload Management and Multiple Clusters]] and [[13 - Authorization, Secrets and AWS Permissions]].

### A connection budget

Work out the budget for each source across **all** Trino clusters:

`available for Trino = source limit - reserved - application peak - safety margin`

Then estimate:

`Trino peak = read scans + write connections + metadata and control connections`

- **Read scans:** `concurrent queries × unpushed source scans per query`. Use a load test or busy plans to estimate the number of scans.
- **Write connections:** `concurrent writes × writer tasks × writers per task`.
- **Metadata and control:** measure this. A statement may open several connections one after another, but they may not all be open at once.

Trino's own PostgreSQL tests show **how many connections a statement opens in total**. They are not a peak-concurrency benchmark. Some normal `SELECT` statements opened 2-3, a join opened 3-5 and an insert or CTAS opened 6 in the test setup. Your number will be different, so measure it on the source.

For Oracle, also calculate `nodes × pool maximum × catalogs`, including the coordinator. Compare it with the estimate above. Pools can also hold idle connections.

**If one source account has a connection limit, extra connections can make Trino queries fail.** This protects the database, but Trino doesn't automatically wait for a free connection. Keep the resource group's measured peak below the source limit. Test a full load to see what users see.

### Read replicas

A **read replica** is a copy of a database used for reads. It usually receives changes **asynchronously**: changes reach the copy after they commit on the main database. Replicas can therefore be behind.

**Documented for Amazon RDS** (Amazon Relational Database Service, read 2026-12-01):

- RDS creates read replicas asynchronously. RDS for SQL Server, Oracle, MySQL, MariaDB, PostgreSQL and Db2 support them, with engine-specific rules.
- **An instance with a normal Multi-AZ standby doesn't let you read from that standby.** Multi-AZ keeps a copy in another Availability Zone for failover. AWS documents Multi-AZ database clusters separately, so check which deployment you have.
- A mounted Oracle replica doesn't accept user connections, so Trino can't read from it.
- Each read replica costs the same as a normal database instance of its class.

A replica protects the main database from most read load. It **doesn't remove the need for limits**. Replicas can fall behind or run out of memory. Heavy reads can also affect changes being applied.

For PostgreSQL, changes being applied can cancel a conflicting replica query after its configured delay. `hot_standby_feedback` can prevent cleanup conflicts, but it can also leave more unused rows on the main database and use more storage there. This is a trade-off for the database team. Trino can't choose it.

Use a replica endpoint in `connection-url`, not just a read-only user on the main database. Also check that failover won't send Trino to the new main database. Monitor lag and tell users how old the data may be. If a report needs the newest data, reserve main-database capacity for it and test it separately.

### Source limits

Work with the database team to choose limits. The sources below were read on 2026-12-01:

| Source | Useful limits and cautions |
|---|---|
| **PostgreSQL** | `CREATE ROLE ... CONNECTION LIMIT` limits a login role. The default, `-1`, means no limit. The limit isn't exact and doesn't apply to superusers. `max_connections` is typically 100 and needs a restart to change. `ALTER ROLE ... SET` changes a role's default session settings. A default isn't a hard limit, so ask the database team how they enforce a time limit. |
| **MySQL** | `MAX_USER_CONNECTIONS` limits connections for one MySQL account. `0` means that the global value applies. An account includes both its user and host, so check whether one workload can use several. |
| **SQL Server** | `user connections` limits the whole server, so don't change it just for Trino. Its default, `0`, allows up to 32,767. **Resource Governor** can group a login's work and limit CPU, memory and physical reads, but check your edition and version. Each server in an availability group needs its own configuration. |
| **Oracle** | `SESSIONS_PER_USER` in a user's profile can limit their sessions, but resource limits must be enabled. `SESSIONS` limits the whole database. |
| **Redshift** | AWS lists 2,000 connections for RA3 and RG clusters, and for a serverless workgroup. This isn't a safe query target. **Workload management** controls queries. A manual setup has at most 50 total slots across its user-defined queues. |
| **Snowflake** | A warehouse supplies the compute for a query. Use a separate one for Trino. `MAX_CONCURRENCY_LEVEL` is 8 by default, but it's not an exact connection limit. `STATEMENT_TIMEOUT_IN_SECONDS` defaults to 172,800 (2 days), and queued statements have no default timeout. |
| **ClickHouse** | Query limits include `max_execution_time`, `max_memory_usage` and `max_rows_to_read`. For maximum limits, `0` means unlimited. By default, going over a limit raises an error. **The `break` overflow mode returns a partial result instead**, so don't use it for Trino reports. Check your account's settings and server version. |
| **BigQuery** | Use quotas and a controlled billing project. JDBC connection limits don't apply. Storage API quotas cover reads, and other rules cover query jobs. |

For RDS, the default PostgreSQL limit is `LEAST(DBInstanceClassMemory/9531392, 5000)`. **More database memory doesn't mean that this many connections are safe.** Connections use memory, and active queries also need CPU and disk. `DBInstanceClassMemory` is in bytes after RDS has reserved some memory, so don't use the advertised instance size in the formula.

**Connection proxies are optional.** Amazon RDS Proxy can share connections for supported engines. AWS recommends it when applications open and close connections often or keep many open. Long reads, transactions and session settings can reduce its benefits. Test compatibility, cancellation and failover. **A proxy doesn't make expensive SQL cheap**, and it can hide a connection backlog.

### Find a query on the source

`query.comment-format` adds a comment to SQL sent by the JDBC connectors. This example helps you link it to a Trino query:

```properties
query.comment-format=trino_query=$QUERY_ID
```

It's off unless you set it. **Documented:** the JDBC driver or source logging can remove comments, so test it. Don't include secrets or sensitive client information. User names and labels may be private too.

## PostgreSQL

**Scan and pushdown:** one split through JDBC. It can push supported numeric, date and text filters, limits, Top-N, joins and many aggregations. These include `count`, `sum`, `avg`, `min`, `max`, standard deviation, variance, covariance, correlation and regression functions. `count(DISTINCT x)` can be pushed except for text. Grouping by text, and `min` or `max` of text, aren't pushed down. Top-N can use normal text columns because Trino adds PostgreSQL's `C` collation.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `postgresql.fetch-size` | Not set: `max(100000 / columns, 1000)` rows | Large rows use too much worker memory, or a measured network delay limits a read. | Larger uses more memory. Smaller adds round trips. |
| `postgresql.experimental.enable-string-pushdown-with-collate` | `false` | Text ranges cause large reads. Compare the results and the source plan before and after. | An index with another collation may not help. The feature is experimental. |
| `postgresql.array-mapping` | `DISABLED` | You need array columns. Choose a mapping that fits their shape. | Different dimensions and values may not map correctly. |
| `postgresql.include-system-tables` | `false` | You have a clear need to query system tables. | More metadata is visible. |

The catalog session property for text ranges is `enable_string_pushdown_with_collate`. In the code, it also enables `!=` comparisons with text literals.

**Indexes matter after pushdown.** A filter in the source SQL doesn't mean that PostgreSQL used an index. Use PostgreSQL's plan to check. A long read can keep an old database snapshot, so watch long transactions, dead rows and replica conflicts.

**Documented:** `MERGE` needs `merge.non-transactional-merge.enabled=true`, and a failure can leave a partial update. **Code behaviour:** without that setting, `MERGE` writes changes to staging tables, then uses one connection with auto-commit off to commit the final changes together. Both methods need a primary key. Read the [write warning](#other-write-operations) before you turn on the setting.

## MySQL

**Scan and pushdown:** one split through JDBC, with streaming results. It can push limits, Top-N on non-text columns, supported joins and these aggregations: `count`, `sum`, `avg`, `min`, `max`, standard deviation and variance. Grouping by text, `min` or `max` of text, and `count(DISTINCT ...)` aren't pushed down. Filters on `REAL` columns aren't pushed either.

**Text needs special care.** **Documented:** filters on text columns such as `CHAR` and `VARCHAR` aren't pushed, because MySQL may ignore case when it compares text. Trino then reads the rows and filters them itself, so add a selective numeric or date filter where you can. The code can push some text filters. Check the source SQL before adding an index. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

The JDBC URL must **not include a database name**. MySQL databases appear as Trino schemas. Don't add driver settings just because another application uses them. Trino already sets its own time zone, text encoding, streaming and batch options. Conflicting values can change results or performance.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `mysql.auto-reconnect` | `true` | Only if testing shows that driver reconnects cause a problem. | Reconnecting can hide connection problems. It doesn't make a transaction safe to continue. |
| `mysql.max-reconnects` | `3` | You have measured how long outages last. | More attempts can increase load during recovery. |
| `mysql.connection-timeout` | `10s` | Normal connections take longer, or you want to fail sooner. | Too short makes slow networks fail. Too long delays error reports. |
| `mysql.jdbc.use-information-schema` | `true` | Only for a tested compatibility problem. | Metadata behavior and cost may change. |

**Documented:** a `MERGE` needs `merge.non-transactional-merge.enabled=true` or the matching session property, and it can leave partial changes. The code uses a different session property name and rejects `MERGE` when retries are on. Read the [write warning](#other-write-operations). For critical tables, use a transaction in MySQL or another workflow designed for safe writes.

## SQL Server

**Scan and pushdown:** one split through JDBC. It can push limits, Top-N on non-text columns, supported joins, and `count`, `sum`, `avg`, `min`, `max`, standard deviation and variance. It doesn't push grouping by text, `min` or `max` of text, or `count(DISTINCT ...)`.

Text filters depend on the type **and** the collation. Even with a case-sensitive collation, equality on `VARCHAR` or `NVARCHAR` is only a first-pass filter, because SQL Server ignores trailing spaces when comparing. Text ranges aren't pushed. Use the [text table](#text-filters-and-collations) to find the rule, then check the SQL on the server.

If the database allows snapshot isolation, the connector uses it by default. **Snapshot isolation** lets a transaction read older row versions instead of waiting for writers. Ask the database team where row versions are stored, and watch that storage and long transactions. If the database doesn't allow it, this code doesn't enable it.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `sqlserver.snapshot-isolation.disabled` | `false` | A tested transaction rule needs another isolation level. | Reads and writes may block each other more. Read behavior changes too. |
| `sqlserver.bulk-copy-for-write.enabled` | `false` | **Rule of thumb:** test it for large inserts if normal batches are slow. Check the column and target-table limits first. | Locking, logging and load can change. |
| `sqlserver.bulk-copy-for-write.lock-destination-table` | `false`. Trino uses it only when bulk copy is on. | During a controlled load, when other users can wait for the target table. | A stronger table lock can block applications. |
| `sqlserver.stored-procedure-table-function-enabled` | `false` | Users need a reviewed stored procedure. | It can give users source operations that normal table access doesn't. |

The write session properties are `bulk_copy_for_write` and `bulk_copy_for_write_lock_destination_table`. **Fast bulk copy can still overload the server.** It doesn't make a one-split read faster.

## Oracle

**Scan and pushdown:** one split through JDBC, usually through a connection pool. It can push limits and supported filters, including ranges on normal text types. **Documented:** it can also push `count`, `count(DISTINCT ...)`, `sum`, `avg`, `min` and `max`. Standard deviation and variance work only for `DOUBLE`, and covariance only for `REAL` or `DOUBLE`. In the code, `avg` covers floating-point and decimal types, but not `BIGINT`. Text can also be used for `min`, `max`, grouping and `count(DISTINCT ...)`. **There's no Top-N pushdown**, so Trino can read many rows for an `ORDER BY ... LIMIT` query.

Filters on `CLOB`, `NCLOB`, `BLOB` and `RAW` aren't pushed. In a new table, use bounded `VARCHAR(n)`, with `n` no more than 4,000, for text you need to filter. Unbounded Trino text becomes `NCLOB`.

Join pushdown is off, and Trino doesn't read Oracle statistics. Turning on `join-pushdown.enabled` doesn't add those statistics. It can push an expensive supported join **without comparing its cost**. Test it only in a small session.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `oracle.fetch-size` | Not set: `max(100000 / columns, 1000)` rows | Large rows use too much memory, or a network delay limits a read. | Larger uses more memory. Smaller adds round trips. |
| `oracle.synonyms.enabled` | `false` | Users need synonyms, which are other names for objects. | Metadata queries and the list of visible objects can grow. |
| `oracle.remarks-reporting.enabled` | `false` | Users need table and column comments. | Metadata queries can be slower. |
| `oracle.number.default-scale` | Not set. The type mapping table says `NUMBER` without precision and scale becomes Trino `NUMBER`, but this property's description says it's unsupported. This file follows the table. | Only when a reviewed type mapping needs a fixed number of decimal places. | Data may not fit or may lose precision, depending on the rounding mode. |
| `oracle.number.rounding-mode` | `UNNECESSARY` | Only together with a reviewed number mapping. | It can change values, especially in financial data. |

> [!warning] Setting the documented Oracle default can hide columns
> In the code, the rounding mode is unset by default. Setting it, **even to `UNNECESSARY`**, turns on older mapping rules. Those rules can hide `NUMBER` columns that would otherwise appear as Trino `NUMBER`. Leave it unset unless you have tested it, and compare `SHOW COLUMNS` before and after. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

The pool settings and calculation are in [Worker connections and pools](#worker-connections-and-pools). Lower `oracle.connection-pool.max-size` **before** adding nodes when the database has a fixed connection budget.

## Redshift

**Normal scan and pushdown:** one split through JDBC. It can push supported filters, including text ranges, as well as limits, Top-N and supported joins. Aggregations include `count`, `count(DISTINCT ...)`, `sum`, `avg`, `min`, `max`, standard deviation and variance. Text can be used in supported aggregations, grouping and Top-N. Short ranges of whole numbers can be turned into lists of values, up to the compaction threshold. The connector has no `MERGE`.

### Parallel reads with UNLOAD

Set `redshift.unload-location` to turn this on. Trino then uses two steps:

1. The **coordinator** runs a Redshift `UNLOAD`, which writes the filtered result to S3 as Parquet. Trino asks for files of up to 64 MB, and the final size can vary.
2. Trino creates **one split per Parquet file**. Workers read the files from S3 in parallel.

Workers can't read the result until `UNLOAD` finishes. Small results may be faster without it. Large results can benefit, especially if one JDBC connection limits the read. **It adds work and files on Redshift and S3.** Count both when you compare costs.

Trino falls back to one JDBC split in any of these cases:

- The scan has a pushed-down limit.
- No columns need to be read.
- A column uses a `TIME` or `VARBINARY` type in Trino.
- A filter uses a decimal column or value that the code identifies as unsupported.
- `unload_enabled` is `false` in the catalog session.

This isn't a fallback for every error. If an `UNLOAD` query fails, for example because of a missing permission, Trino doesn't automatically run it again as a JDBC read.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `redshift.unload-location` | Not set, so no `UNLOAD` | A large JDBC read is the bottleneck and the source and S3 have spare capacity. | Temporary data, S3 permissions, request costs and Redshift load. |
| `redshift.unload-iam-role` | Not set: `IAM_ROLE DEFAULT` in the `UNLOAD` SQL | Use a separate least-privilege role instead of the cluster's default one. | A wrong role makes `UNLOAD` fail. A broad role allows too much access. |
| `redshift.fetch-size` | Not set: `max(100000 / columns, 1000)` rows | Test only when a JDBC read is limited by its row batches. It doesn't change S3 file reads. | Larger uses more memory. Smaller adds round trips. |

Catalog session property `unload_enabled` lets you compare the two methods in one session. It doesn't create an S3 location if the catalog has none.

**There are two sets of permissions.** The Redshift role needs to write the objects. Trino's identity needs to list and read the results and delete the query's directory during cleanup. Give both access only to a separate prefix, and include any required KMS permissions. KMS (AWS Key Management Service) manages encryption keys.

The S3 bucket and Redshift must be in the same Region, because the connector doesn't send the `REGION` option. Trino removes the files when query cleanup runs. **Documented:** add an S3 lifecycle rule in case cleanup fails. It must only remove files after any running query could have finished with them. Files can contain sensitive results, so encrypt them and limit access. If bucket versioning is on, the lifecycle rule must also remove old versions.

**This connector binds its own S3 file system.** Follow the Redshift page's S3 settings, but don't add `fs.s3.enabled`. Give Trino's AWS identity only the access it needs. [[08 - Object Storage, File Formats and Caching]] explains S3 settings, and [[13 - Authorization, Secrets and AWS Permissions]] covers permissions.

AWS says Parquet `UNLOAD` keeps timestamp values for `TIMESTAMPTZ` but not their time zone. Check floating-point values too, because AWS warns about possible precision changes after repeated unloading and loading. Compare results with `UNLOAD` on and off before you use it for important reports.

## Snowflake

**Scan and pushdown:** one split through JDBC. It can push supported filters, limits, Top-N on non-text columns, and aggregations such as `count`, `sum`, `avg`, `min`, `max`, standard deviation, variance, covariance, correlation and regression. Non-text `count(DISTINCT ...)` is also supported. Text equality is a first-pass filter. Grouping by text, or finding its `min` or `max`, isn't pushed down. There's no conversion of `LIKE` or other complex filter expressions.

**Snowflake may use parallel compute inside the query, but Trino still reads its result through one split.** Trino doesn't read Snowflake table statistics. Join pushdown is off, and turning it on isn't enough for the normal join code to push a join.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `snowflake.account` | Not set | Use your account's identifier. | A wrong account stops the connection or opens the wrong account. |
| `snowflake.database` | Not set | Choose the one database for this catalog. The documentation says a catalog can access only one. | Users see the wrong schemas. |
| `snowflake.role` | Not set | Use a separate role with only the required access. | A broad role exposes more data. |
| `snowflake.warehouse` | Not set | **Rule of thumb:** choose a warehouse used only by Trino. Check its queue, run time and credit use. | A shared one can slow other work. A larger one can cost more. |
| `snowflake.http-proxy` | Not set | Your network requires a proxy. | Credentials and sensitive traffic may cross another system. Protect them. |

Set a statement time limit, a queue time limit and a spending limit in Snowflake, not just in Trino. `MAX_CONCURRENCY_LEVEL` is a warehouse setting that affects how statements run and queue. It doesn't set a connection limit for the Trino account. Keep the number of active Trino queries below what the warehouse can handle.

The connector rejects `MERGE` and Trino retries for inserts. `DELETE` is supported, but only where its whole filter can be pushed down. Test text filters carefully.

## ClickHouse

**Scan and pushdown:** one split through JDBC. **Documented:** it can push limits, some filters, and the aggregations `count`, `sum`, `avg`, `min` and `max`. Top-N, `count(DISTINCT ...)`, correlation and covariance aren't listed. The code implements them, but it doesn't push decimal `avg`. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

**`String` and `FixedString` become `VARBINARY` by default.** In the code, filters on that type aren't pushed down. With `clickhouse.map-string-as-varchar=true`, they become text. **Documented:** `=` and `IN` filters on text can then be pushed, but ranges and `!=` can't. This can cause a very large change in scan size. Use the mapping only if the bytes are valid text. Binary data needs the default.

In the code, filters on `Decimal` and `Float32` aren't pushed down. The code doesn't push `Enum` filters either, although the documented text rules include them. The main indexes of ClickHouse's MergeTree tables help only when the pushed filter uses their ordering well. If the source must read most of a table, pushing down a small aggregation can still be expensive.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `clickhouse.map-string-as-varchar` | `false` | Your columns contain valid text, and users need to filter it. Check accents, null values and results. | Binary values can be read incorrectly. |
| `clickhouse.cluster-name` | Not set | You run DDL (Data Definition Language, commands that change tables) on a ClickHouse cluster. | A wrong cluster name can fail or change the wrong servers. This doesn't split reads. |
| `domain-compaction-threshold` | `1000` for ClickHouse | Large lists are slow to plan, or a higher value lets ClickHouse skip much more data. | Higher makes larger SQL queries. Lower can read more rows. |

The catalog session property for text mapping is `map_string_as_varchar`. `clickhouse.cluster-name` applies to DDL that Trino sends. It doesn't create a split for each shard. **Trino still sends one query over one connection for each scan**, whatever the table's layout in ClickHouse.

For a default insert, the staging table uses the `Log` engine, not the target's engine. The final `INSERT ... SELECT` writes to the target. Test space, permissions, replication and cleanup on the same cluster layout. Trino retries aren't supported for writes, and the connector has no `MERGE`.

## BigQuery

BigQuery is **not a JDBC connector**. JDBC connection settings, the 20-second dynamic filter wait and `write.parallelism` don't apply to it.

### Reads

For a normal table, the connector uses the **BigQuery Storage Read API**. Google creates a read session with one or more streams, and **each stream becomes a Trino split**. **Documented:** the default parallelism is:

`default parallelism = number of workers × 3`

**Documented:** `bigquery.max-parallelism` sets the most partitions the data can be split into. Reduce it if the default is too high. **Code behaviour:** Trino asks for this default only as a preferred minimum, and never asks for more than 100. Google chooses the actual number, so it's **not a guaranteed minimum or a normal maximum**. If you set the property, Trino sends it as the maximum number of streams and reduces the preferred minimum if needed. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

| Read | Splits and API |
|---|---|
| Normal table, snapshot or BigLake external table | One split per Storage Read API stream |
| View, or materialized view, when views are enabled and materialization isn't skipped | BigQuery first creates a temporary result. Trino then reads it through Storage API streams. |
| Wildcard table, other external table, or a view with materialization skipped | One split through BigQuery's query API |
| A read that needs no columns, such as some `count(*)` queries | One split, after BigQuery runs a count query |
| The `query` table function | One split or Storage API streams, depending on the query result path |

For normal table reads, supported filters and selected columns are included in the read session. This reduces the data sent to Trino, but the source cost depends on BigQuery's pricing and storage rules. Nested `ROW` fields can also be selected when their parent is supported. BigQuery doesn't push down normal joins, aggregations or Top-N. Limits are pushed down only on API-query paths, **not for normal Storage API table reads**. Use a selective filter, not just `LIMIT`, to reduce work.

The connector doesn't use dynamic filters to reduce the BigQuery read. A join can start reading the large side before the smaller side's values are known. If a source-side join matters, test a BigQuery view, a prepared table or the `query` function. Don't use a large `IN` list without checking the 1 MB filter limit and query performance.

### Views and query results

Views are off by default. Turning on `bigquery.views-enabled` lets users read them. By default, **BigQuery creates a temporary result before the Storage API can read it**. This can add cost, storage, permissions and delay. Its expiry defaults to 24 hours, while Trino's cache of this result defaults to 15 minutes.

`bigquery.skip-view-materialization=true` uses the query API instead. This avoids that temporary result but doesn't create Storage API splits. The documentation says it doesn't support `BIGNUMERIC` or `TIMESTAMP`. `bigquery.view-materialization-with-filter=true` can add a supported filter before making the temporary result. Test whether it helps queries with different filters, because this can reduce reuse.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `bigquery.max-parallelism` | Not set. The documented default parallelism is workers × 3. | **Rule of thumb:** set a low value when streams use too much API quota or affect other users. Test throughput as you increase it. | Too low makes large reads slower. |
| `bigquery.arrow-serialization.enabled` | `true` | Turn it off only to test a compatibility problem. | The other format can perform differently. Turning it on again requires the JVM flags below. |
| `bigquery.arrow-serialization.max-allocation` | `100MB` | Reads fail because this limit is full, and the workers have enough memory outside the Java heap. | Higher allows more off-heap memory on each node, for each BigQuery catalog. |
| `bigquery.max-read-rows-retries` | `3` | Temporary read problems justify more attempts. | More attempts can increase load during an outage. |
| `bigquery.query-results-cache.enabled` | `false` | Repeated queries can use results in BigQuery's cache. Test freshness and identity rules first. | Cached results may not suit every query. |
| `bigquery.views-enabled` | `false` | Users need views and you have checked their cost and permissions. | Extra query work and temporary storage by default. |
| `bigquery.view-expire-duration` | `24h` | Temporary view results must be kept for a different time. It must stay longer than the view cache time. | Longer uses more storage. Shorter can repeat work. |
| `bigquery.views-cache-ttl` | `15m` | The default reuse time doesn't fit your freshness needs. | Longer can return older data. Shorter can add work. |

**Arrow** is a data format that stores values in columns. Its memory is outside the Java heap. **The 100 MB default is a limit for each BigQuery catalog on each node.** Each stream's share is the limit divided by twice the number of processors that Java sees. With 16 processors, that's `100 / (16 × 2) = 3.125 MB` per stream, so one stream can reach its limit while the total is still low. Account for the full catalog limit, as well as other non-heap memory, in the pod limit. See [[02 - Memory, the JVM and Spill]].

The setting for the project that contains the data is `bigquery.project-id`. `bigquery.parent-project-id` is the billing project. Set them explicitly if they differ, and follow the rules for project IDs on the BigQuery page. Give Trino only the Google Cloud permissions it needs. Protect its service-account key, or use a supported way to get credentials without a long-lived key. EKS Pod Identity supplies **AWS** credentials. It doesn't grant access to BigQuery by itself.

### Quotas

Google's quota page (read 2026-12-01) lists these limits for the Storage Read API:

- **Concurrent read connections:** 2,000 per project in the `us` and `eu` multi-regions, or 400 in other regions. Availability can be lower.
- **`ReadRows` requests:** 25,000 per user per project per minute.
- **Control requests**, including creating a read session: 5,000 per user per minute.
- **Filter size:** 1 MB when creating a read session.

Quotas can change, and some can be increased. Check your own project before you set concurrency. Error `RESOURCE_EXHAUSTED` can mean that you have reached a quota, so look at the exact quota and region.

Google documents Storage Read sessions as reading a **snapshot**. By default, it uses the data when the session was created. The stated expiry is at least 6 hours. A new read session or a separate table in the same Trino query may use another snapshot. Trino's retry support doesn't make separate reads one transaction.

### Writes

Trino writes through the **Storage Write API** to a temporary BigQuery table. It also records which writers succeeded. It then runs `INSERT ... SELECT` to add only their rows to the target. This is more work than a direct write, but it supports Trino's insert retries. There's no Trino `MERGE` support for BigQuery. `DELETE` needs a supported filter that can run fully in BigQuery.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `bigquery.write-retry-max-attempts` | `5` attempts in total, including the first | Temporary errors still fail after the normal attempts. | Too many attempts add API load and delay failures. |
| `bigquery.write-retry-initial-delay` | `500ms` | API limits need a longer first delay. | Too short can increase the load during a problem. |
| `bigquery.write-retry-max-delay` | `30s` | Longer waits are safe and help the service recover. | Too long delays an error. |

Google's quota page lists 5,000 concurrent Storage Write connections in a region and 20,000 in a multi-region. It lists throughput of 3 GB/s for the `us` and `eu` multi-regions and 300 MB/s for other regions, and 10,000 `CreateWriteStream` requests per hour, per project and region. Read the current page to see which project each quota uses. **Don't change the client channel pool only to increase throughput**: check that gRPC requests are the bottleneck first. gRPC is the protocol these APIs use for remote calls.

## JVM flags for Snowflake and BigQuery

The **Snowflake** connector checks for both flags. **BigQuery** checks for them when `bigquery.arrow-serialization.enabled=true`, its default:

| Flag | Does the standard Trino 484 launcher add it? |
|---|---|
| `--sun-misc-unsafe-memory-access=allow` | **Yes**, on Java 25. [[02 - Memory, the JVM and Spill]] explains this flag. |
| `--add-opens=java.base/java.nio=ALL-UNNAMED` | **No**. Neither the image's default `jvm.config` nor chart 1.45.0 adds it. |

`--add-opens` lets the connector's libraries access Java's internal `java.nio` code. The check looks at the flags passed to Java. If one is missing, connector setup reports an error. With static catalogs, **Trino can fail to start because of this one catalog**.

In the standard chart, add only the missing flag to **both** the coordinator and worker JVM lists, then restart them. A custom launcher or image may differ. Check the actual Java command on both server types. Example 6 shows the Helm values. The checks don't apply to the other six connectors.

## Worked examples

> [!info] All examples are illustrative
> These examples were built from Trino 484's code and documentation, chart 1.45.0, and the official pages listed in Sources. Names, data sizes and database limits are placeholders. They are not test results or ready-to-use limits.

### Example 1: a connection budget for PostgreSQL

> [!info] Illustrative
> Built from the JDBC split and writer rules in Trino 484, and the documented PostgreSQL connection limits. The application and metadata numbers are assumptions.

Assume `max_connections=100`, 3 reserved superuser connections, an application peak of 50 and a safety margin of 15:

`available for Trino = 100 - 3 - 50 - 15 = 32`

The first plan for one Trino cluster is:

| Work | Calculation | Peak connections |
|---|---|---|
| 8 read queries, each with 2 unpushed scans | `8 × 2` | 16 |
| 1 insert, 10 available workers, 1 writer per task | `min(10, 8, 100) × 1` | 8 |
| Metadata, setup and cleanup at the measured peak | Assumption | 6 |
| **Total** | `16 + 8 + 6` | **30** |

This leaves only 2 of the 32 connections. Two similar clusters, such as blue and green during an upgrade, could use `30 × 2 = 60`. That is **28 more than available**.

Set `write.parallelism=2`, and allow 3 read queries **per cluster**. Assume that a test then measured 3 metadata and control connections per cluster:

| Work | Calculation per cluster | Two clusters |
|---|---|---|
| Reads | `3 × 2 = 6` | 12 |
| One insert | `min(10, 2, 100) × 1 = 2` | 4 |
| Metadata, setup and cleanup | `3` | 6 |
| **Total** | `6 + 2 + 3 = 11` | **22** |

Both clusters fit: `32 - 22 = 10` connections remain. Each cluster needs a concurrency limit for this source, not just the shared database limit. A shared role limit of 30 would leave a small margin for Trino errors and still stay under 32. **Don't treat 30 as safe until you test every query type at the same time.** Include failover and long reads. If the two clusters use different roles, a role limit of 30 doesn't stop their combined total from going over 32. Split the budget between the roles instead. A role limit also doesn't control CPU or disk.

This calculation assumes that `retry-policy` isn't `TASK`. With `TASK`, don't use `write.parallelism` as the limit on writer nodes.

### Example 2: Oracle pools grow with the cluster

> [!info] Illustrative
> Built from the Oracle pool code and defaults. The number of nodes and database budget are assumptions.

The database team allows Trino 60 sessions. One coordinator and 10 workers use one Oracle catalog:

`11 nodes × 30 default maximum = 330 possible pooled connections`

This is `330 - 60 = 270` over budget. A pool maximum of 5 gives:

`11 × 5 = 55 possible connections`

It leaves 5 spare sessions, but **two such catalogs could reach 110**, and a second cluster would add more. Autoscaling to 12 workers would give `13 × 5 = 65`, also over the limit. Plan for the largest allowed cluster, and for upgrades. Also enforce the source limit and test requests that arrive when the pool is full.

```properties
oracle.connection-pool.min-size=0
oracle.connection-pool.max-size=5
oracle.connection-pool.wait-duration=3s
```

A minimum of `0` lets pools become empty. It can make the next query slower, so test it.

### Example 3: check a text filter and an aggregation

> [!info] Illustrative plan details, not captured output
> Built from the plan formats in `optimizer/pushdown.md` and `admin/dynamic-filtering.md`, and the SQL Server page's filter rules. These are only the relevant parts. Real plans also include estimates, layouts, fragments and other steps, and 484 prints some of them differently.

This query reads a SQL Server `VARCHAR` column:

```sql
SELECT region_id, count(*)
FROM sqlserver_sales.sales.customers
WHERE status = 'active'
GROUP BY region_id;
```

**Documented:** SQL Server applies this filter first, and Trino checks it again. The aggregation therefore stays in Trino. The plan still shows a filter and `Aggregate` steps:

```text
Aggregate(PARTIAL)[region_id]
└─ ScanFilterProject[table = ..., filterPredicate = ("status" = 'active')]
```

This **doesn't** mean the whole table was sent to Trino. SQL Server's logged SQL should include the status filter. A full table scan inside SQL Server is still possible if there's no useful index.

When a numeric filter and the aggregation are both fully pushed down, the scan includes the aggregation:

```text
TableScan[... columns=[region_id:..., count(*):...] groupingSets=[[region_id:...]] ...]
```

In that case, Trino shows no separate aggregation for the work it pushed down. Check the source plan as well as the Trino plan before calling either method faster.

### Example 4: what a large dynamic filter becomes

> [!info] Illustrative
> Built from the connector filter rules and their default threshold. The key values are examples.

A build side produces 300 keys. PostgreSQL's default compaction threshold is 256:

- **Numeric keys:** PostgreSQL receives one range, such as `customer_id >= 10 AND customer_id <= 900000`. Trino also keeps the exact keys. If these 300 keys are far apart, the source may read almost everything in the range.
- **Text keys:** with the default PostgreSQL text setting, the values would become an unsafe text range. The text dynamic filter isn't added to the source SQL.

In one session, try `domain_compaction_threshold=500`:

```sql
SET SESSION example.domain_compaction_threshold = 500;
```

The source can now receive all 300 keys. This helps only if it can use them well and the filter is ready before the scan starts. Compare its plan, rows read and run time. Reset the session setting after the test.

### Example 5: decide whether to push a join

> [!info] Illustrative
> Built from the `AUTOMATIC` rule in `JdbcJoinPushdownUtil.java`. All sizes are estimates, not table sizes measured on disk.

The optimizer estimates 10 GB on the left and 1 GB on the right:

`cutoff = 1.25 × (10 + 1) = 13.75 GB`

| Estimated join result | Size check |
|---|---|
| 2 GB | Allowed: 2 < 13.75 |
| 20 GB | Not pushed: 20 ≥ 13.75 |
| Unknown | Not pushed |

This is only the size check. The connector must also support the join. A 2 GB result can still use a lot of source CPU and temporary storage. Test it on the replica, and compare it with `join_pushdown_enabled=false` in one session.

### Example 6: Helm values for Snowflake

> [!info] Illustrative Helm values
> Built from chart 1.45.0 and the connector's required JVM flags. The account, role, warehouse and Secret are placeholders. Create the Secret `warehouse-catalog` separately, with the keys `SNOWFLAKE_USER` and `SNOWFLAKE_PASSWORD`. Check your source's supported authentication method before using this example.

```yaml
# helm-values
envFrom:
  - secretRef:
      name: warehouse-catalog
coordinator:
  additionalJVMConfig:
    - --add-opens=java.base/java.nio=ALL-UNNAMED
worker:
  additionalJVMConfig:
    - --add-opens=java.base/java.nio=ALL-UNNAMED
catalogs:
  warehouse: |
    connector.name=snowflake
    connection-url=jdbc:snowflake://example.snowflakecomputing.com
    connection-user=${ENV:SNOWFLAKE_USER}
    connection-password=${ENV:SNOWFLAKE_PASSWORD}
    snowflake.account=example
    snowflake.database=ANALYTICS
    snowflake.role=TRINO_READER
    snowflake.warehouse=TRINO_WH
```

The standard launcher adds the other required flag. Without it, add both. **Helm replaces lists rather than joining them**, so keep any existing `additionalJVMConfig` and `envFrom` entries. These values show only part of a deployment. Setting `catalogs` keeps the chart's `tpch` and `tpcds` examples unless you remove them. [[04 - Deploying Trino on EKS]] explains the full Helm setup and restarts.

BigQuery needs the same JVM lists when Arrow is on, but uses different catalog settings and credentials.

### Example 7: BigQuery streams and Redshift files

> [!info] Illustrative
> Built from the split code, Redshift `UNLOAD` SQL and the quota page read on 2026-12-01. Workload and file sizes are assumptions.

With 20 workers, BigQuery's **documented default parallelism** is:

`20 × 3 = 60 streams per read session`

The code's limit of 100 doesn't change this result. It matters from 34 workers: with 40, the documentation gives `40 × 3 = 120`, but the code asks for `100`. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Seven concurrent read sessions **that receive exactly 60 streams each** would use:

`7 × 60 = 420 read connections`, assuming that all streams are open at once

In a region with a limit of 400, that is 20 too many. This isn't a prediction: Google might create more or fewer streams, and they might not all be open. To start a controlled test, set:

```properties
bigquery.max-parallelism=20
```

Seven sessions would have at most `7 × 20 = 140` streams. Compare read time, API errors and the project's other workloads before choosing a value. Queries can have more than one read session.

For Redshift, an **encoded Parquet result** of 10 GiB with a target file size of 64 MiB gives about:

`10 × 1024 / 64 = 160 files`

This could become about 160 splits. Redshift approximates file sizes and writes by slice, so the real number can be different. Use the actual result size in S3, not the uncompressed table size. The files are ready only after `UNLOAD` finishes.

## Recommended starting points

**Rule of thumb:** these are places to start testing. They put the source's safety first.

| Situation | Start here | How to test it |
|---|---|---|
| **Production database** | A separate reporting copy or a read replica, a read-only account and 2-4 concurrent queries on the source. For a busy source, start with one. | Run normal reports during a representative busy period. Watch application latency, CPU, I/O, locks, replica lag and errors. |
| **Connections** | A budget for each source, a database-enforced limit and a lower Trino concurrency limit | Run the largest allowed cluster and all clusters at once. Include inserts, metadata, upgrades and failover. |
| **Source time limit** | Just above the longest approved query. Add a Trino limit too. | Cancel a long read and write, and check that both systems stop the work. |
| **Join pushdown** | `AUTOMATIC` for the four cost-aware connectors. Keep it off for Oracle and the other sources. | Compare the result, both plans and the effect on other source users. |
| **Dynamic filtering** | On, with a 20-second wait for JDBC | Test values such as 0, 10 and 20 seconds with several queries. Check the source SQL and total time. |
| **Compaction threshold** | Keep the connector's default | Change it in one session and compare rows read, source planning time and run time. |
| **Fetch size** | Leave it unset | Find whether the network, source or worker memory is the limit. Then compare two or three values. |
| **Metadata cache** | Off for frequently changing tables. Try 30 seconds if its load is a problem. | Check fewer source queries against how quickly users see changes. |
| **Writes** | `write.parallelism=2` on a shared source, with default transactional inserts | Test batch time, locks, log traffic, storage and failure cleanup. |
| **Oracle pool** | `floor(session budget / nodes)` for one cluster and catalog, with room for failures | Use the largest allowed node count. If the result is less than 1, reduce the nodes or get another budget. |
| **Redshift `UNLOAD`** | Off for small reads. Test it for large results when JDBC is the bottleneck. | Compare time to first row, total time, Redshift load, S3 cost and results. |
| **BigQuery parallelism** | Leave it unset only when quota is clearly sufficient. Otherwise, start with a small measured limit. | Run concurrent reads and check stream use, throughput and API errors. |

Queries on one source can be different sizes, so a low concurrency limit isn't always safe. Change one thing at a time. **Pause a test if it harms the application**, and plan how to return to the previous settings. A property in a static catalog file needs the usual Trino restart. Check the dependent queries after it.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| A JDBC read stays slow after adding workers | A normal scan has one split. | Reduce the data, tune the source, or store the data in a system that supports parallel reads. |
| Too many connections on the source | Concurrent scans, writer tasks, Oracle pools, retries or other clusters | Reduce the source's query concurrency. Set a database limit and calculate all connections again. |
| One heavy query slows the application but uses one connection | A large scan or expensive pushed-down work | Stop the query safely. Use a replica, and test indexes, pushdown and source resource limits. |
| A dynamic filter appears in the plan but not in the source SQL | It wasn't ready in time, its type isn't supported, or the threshold or text rule changed it. | Check its timing, its type and the SQL. Test a short change to the wait or threshold. |
| `Filter` is still in the plan | It may be a first-pass filter that Trino checks again. | Check the source SQL and the rows it returns. Don't judge from the plan alone. |
| A short text list works, but a longer one reads much more data | Compaction would create an unsafe text range. | Test a higher threshold in one session or use another supported filter. |
| Join pushdown doesn't happen | Wrong catalogs, an unsupported condition, missing statistics or a size above the cutoff | Check the connector, conditions and `SHOW STATS`. Don't use `EAGER` as a permanent fix. |
| A scan-byte quota doesn't stop JDBC reads | The shared reader reports zero physical bytes. | Use source limits, query time limits and concurrency controls. |
| Inserts write much more data than expected | Data is written to a temporary table and then copied. | Plan for both copies. Use non-transactional inserts only when partial results are safe. |
| `tmp_trino_` tables remain | The query or cleanup failed. | Check that the related query has ended, then clean up using the source's approved process. |
| `MERGE` or a write with retries is rejected | The operation, target or retry setting isn't supported. The code has limits that the documentation doesn't list. | Check the [write table and warning](#other-write-operations), target key and exact statement. Don't turn on non-transactional writes just to avoid an error. |
| Rows are missing, duplicated or different after a replica or retry | Replica lag, separate source snapshots or an unclear write result | Check source transactions and timing. Use a safe write workflow, and don't retry an unclear result blindly. |
| Oracle `NUMBER` columns disappear after the rounding mode is set | Code behaviour: any value, even `UNNECESSARY`, turns on older mapping rules. | Remove the setting, then compare `SHOW COLUMNS` with the source. |
| A column is missing | Its source type isn't supported, and the default is to hide it. | Check the source type and connector page. Test any text conversion for correctness. |
| Results have the wrong case, spaces, dates or time zones | Type mapping or source comparison rules differ. | Compare known values in both systems, then change the mapping or query safely. |
| Snowflake or BigQuery fails during startup | A required JVM flag is missing. | Add it to both the coordinator and workers. Check the launcher and the actual Java command. |
| Redshift `UNLOAD` fails, or JDBC works with it turned off | Region, role, S3, KMS or query problem | Check both AWS roles, the bucket Region and the Redshift error. An SQL error doesn't always cause a fallback. |
| BigQuery returns `RESOURCE_EXHAUSTED` | A quota or service limit may be full. | Check that exact quota, its project and Region. Reduce streams or concurrency, or request a change if available. |
| A view works in BigQuery but not in Trino, or it costs more than expected | Views are off, permissions are missing, or a temporary result was created. | Check the view settings, permissions and jobs. Test the API option and its type limits. |
| ClickHouse text filters read too much | `String` uses the default `VARBINARY` mapping. | Check that the data is valid text. Then test the `VARCHAR` mapping and compare results. |

## Debugging

### Check one slow query

1. **Keep the Trino query ID, time, catalog and source endpoint.** Check whether it's the main database or a replica.
2. **Run `EXPLAIN`.** Count the source scans, and check `TableScan`, the filter steps, joins and aggregations. The scan text can show column constraints or source SQL, but not always the final SQL.
3. **Find its SQL on the source.** Use `query.comment-format` where possible. Check the final filters, waits, plan, rows, temporary storage and locks. **Don't assume that a filter means the source used an index.**
4. Use `EXPLAIN ANALYZE` only when it's safe to run the query again. It also runs writes. Compare input rows with output rows. For normal JDBC scans, don't use physical bytes.
5. If dynamic filtering matters, compare its collection time with the source query's start time. Then check whether the SQL contains the filter.
6. Test **one session setting at a time**. Use the same data and source conditions. Compare results as well as speed.
7. Check whether the slow part is in the source, the network, one worker or a later Trino stage. The first stage of a normal JDBC read has one active source split.

Change a setting only in a safe test session:

```sql
SET SESSION example.join_pushdown_enabled = false;
SET SESSION example.dynamic_filtering_wait_timeout = '5s';
RESET SESSION example.join_pushdown_enabled;
RESET SESSION example.dynamic_filtering_wait_timeout;
```

This example assumes that `example` is one of the four cost-aware JDBC catalogs. Property names belong to catalogs, so check `SHOW SESSION LIKE 'example.%'` before using them. Some properties aren't available for every connector.

### Check connection load

- Compare the number of Trino queries, unpushed source scans and source sessions at the **same time**.
- For each session, check its user, client host, SQL, state, start time and transaction age. Also check idle Oracle pool connections.
- Compare all Trino clusters. Check for a recent scale-out, a deployment, retries or automated metadata queries.
- Check the source's CPU, I/O, locks, temporary storage and replication lag. A low connection count doesn't prove that the database is healthy.

Trino's JDBC code exports Java measurements for client and connection calls through JMX (Java Management Extensions). Use the names registered by your running server, because catalog and wrapper details affect them. [[14 - Monitoring and Troubleshooting]] covers JMX, query history and alerts.

### Where documentation and code differ in 484

The main text follows the documentation. This table shows where 484's code behaves differently. Documentation pages are under `docs/src/main/sphinx/`. `JDBC` means `plugin/trino-base-jdbc/src/main/java/io/trino/plugin/jdbc`. Each client class is in its connector's own plugin folder, such as `plugin/trino-mysql/src/main/java/io/trino/plugin/mysql/MySqlClient.java`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| MySQL text filters | No text predicates are pushed (`connector/mysql.md`, `connector/no-pushdown-text-type.fragment`). | `=` and `IN` can be a first-pass filter for `VARCHAR` and for `CHAR` with a case-insensitive collation. For case-sensitive `CHAR`, `=`, `IN` and `!=` can be pushed in full. Case-sensitive `LIKE` can be pushed too. Collations ending in `_ci` count as case-insensitive. If compaction would turn a text list into a range, the filter isn't pushed. (`MySqlClient.java`) | MySQL may do more work and send fewer rows than documented. Check its SQL before you decide about indexes. |
| PostgreSQL text `!=` | It's pushed (`connector/postgresql.md`). | By default, a comparison with a literal isn't pushed. The collation setting turns it on. The `ENUM` test also expects Trino to keep the filter. (`PostgreSqlClient.java`) | **A query can read many more rows than expected.** Check the source SQL. |
| ClickHouse text filters | For text types, `=` and `IN` are pushed, but ranges and `!=` aren't (`connector/no-inequality-pushdown-text-type.fragment`). `Enum` maps to `VARCHAR` (`connector/clickhouse.md`). | `String` and `FixedString` mapped to `VARCHAR` use full pushdown, including ranges and `!=`. `Enum` filters aren't pushed. (`ClickHouseClient.java`) | `Enum` filters can read more data. **Text ranges use ClickHouse's comparison rules**, so compare results with known values. |
| ClickHouse operations | Lists limits and `avg`, `count`, `max`, `min` and `sum`, with no type limits. Top-N isn't listed. (`connector/clickhouse.md`) | Also pushes Top-N, `count(DISTINCT ...)`, correlation and covariance. `avg` works for floating-point and `BIGINT`, but not decimals. (`ClickHouseClient.java`) | Decimal `avg` can send many rows to Trino. Don't rely on operations that aren't listed. |
| Oracle `avg` | It's pushed, with no type limit (`connector/oracle.md`). | There are rules for floating-point and decimal types, but not `BIGINT` (`OracleClient.java`). | A `BIGINT` average can stop the whole aggregation from being pushed. Check the plan. |
| Oracle `NUMBER` without precision and scale | The page disagrees with itself. The type table maps it to `NUMBER`, but `oracle.number.default-scale` says it's unsupported when that property isn't set. (`connector/oracle.md`) | It maps to `NUMBER` when neither number property is set (`OracleClient.java`). | The main text follows the type table. Check `SHOW COLUMNS`. |
| `oracle.number.rounding-mode` | `UNNECESSARY` (`connector/oracle.md`). | Unset. Any value, including `UNNECESSARY`, turns on the older mapping. If it has no default scale, that mapping hides unscaled `NUMBER` columns. (`OracleConfig.java`, `OracleClient.java`) | **Setting the documented default can hide columns.** Leave it unset unless you've tested it. |
| `MERGE` session property | `non_transactional_merge_enabled` (`connector/non-transactional-merge.fragment`). | `non_transactional_merge` (`JDBC/JdbcWriteSessionProperties.java`). | **Setting the documented name fails.** Check `SHOW SESSION`. |
| PostgreSQL `MERGE` | It needs the non-transactional setting (`connector/postgresql.md`, `connector/non-transactional-merge.fragment`). | It works without it, using staging tables and one final transaction. With the setting on, updates and deletes skip their staging tables. (`PostgreSqlClient.java`, `JDBC/BaseJdbcClient.java`) | **The documented setting can leave a partial update.** Test `MERGE` without it first. |
| PostgreSQL `MERGE` with retries | Reads and writes support any retry policy, and `MERGE` needs the non-transactional setting (`connector/postgresql.md`, `connector/non-transactional-merge.fragment`). | Non-transactional `MERGE` is rejected with retries. Transactional `MERGE` is allowed if the table has a primary key. (`JDBC/DefaultJdbcMetadata.java`, `JDBC/BaseJdbcClient.java`) | **`MERGE` with the documented setting fails when retries are on.** Test it without that setting, or run it without retries. |
| MySQL `MERGE` with retries | Reads and writes support any retry policy (`connector/mysql.md`). | `MERGE` is rejected whenever retries are on (`MySqlClient.java`). | **MySQL `MERGE` fails.** Run it with `retry-policy=NONE`, for example on another cluster. |
| Non-transactional inserts with retries | The JDBC connector pages that support writes with retries also offer non-transactional inserts, without saying that the two can't be used together (`connector/non-transactional-insert.fragment`). | The combination is rejected (`JDBC/DefaultJdbcMetadata.java`). | **These inserts fail.** Turn off non-transactional inserts when you use retries. |
| `UPDATE` and `DELETE` limits | `UPDATE` needs constant values and predicates. `DELETE` needs a filter that can be pushed fully. (`connector/sql-update-limitation.fragment`, `connector/sql-delete-limitation.fragment`) | PostgreSQL and MySQL support row-level merge, which other updates and deletes can use. They then have the same key, setting and retry limits as `MERGE`. (`JDBC/DefaultJdbcMetadata.java`, `JDBC/BaseJdbcClient.java`, `MySqlClient.java`) | A statement outside the documented limits may run, with the same risk of partial changes as `MERGE`. This is inferred from the merge support in the code. It wasn't traced through the planner or run. Test the exact statement. |
| BigQuery parallelism | The default is the number of workers × 3 (`connector/bigquery.md`). | That number, up to 100, is only a preferred minimum. Google chooses the actual number, up to `bigquery.max-parallelism` if it's set. A code comment says "at least 100", but the calculation uses at most 100. (`plugin/trino-bigquery/src/main/java/io/trino/plugin/bigquery/ReadSessionCreator.java`) | From 34 workers, Trino asks for fewer streams than documented. Measure the actual number. |
| Plan text | `optimizer/pushdown.md` shows `Aggregate(PARTIAL)[regionkey]` and `TableScan[postgresql:...]`. | `PlanPrinter.java` prints named fields, such as `Aggregate[type = PARTIAL, keys = [...]]` and `TableScan[table = ...]`. Scans can also show `constraint on [...]` or `Query[SELECT ...]`. | Look for the steps, not the exact text. See [[06 - Query Optimization]]. |

Some pages don't mention features at all. This doesn't always mean that the code lacks them or that they're safe to use. **The code confirms behavior in 484, not a promise of support in later versions.**

## Checklist

**Before connecting a source**

- [ ] I know whether it uses JDBC, how many splits a scan creates and which statistics Trino can read.
- [ ] The source version and network access from **both** the coordinator and workers are supported.
- [ ] Snowflake or BigQuery has every required JVM flag on both server types.
- [ ] A separate, least-privilege account uses the right reporting or replica endpoint.
- [ ] I tested failover and checked that this endpoint doesn't send reports to the main database unexpectedly.
- [ ] I compared types, text rules, null values, dates, time zones and decimals with known source data.

**Protect the source**

- [ ] The connection budget includes every application, administrator, catalog, pool and cluster.
- [ ] It covers the largest cluster, upgrades, writes, metadata, failover and retries.
- [ ] The source enforces limits on the account's connections and work.
- [ ] Trino limits concurrent source queries, and access control stops users from avoiding that limit.
- [ ] I don't rely on scan-byte limits for normal JDBC reads.
- [ ] I have alerts for source sessions, application latency, CPU, I/O, locks, storage and replica lag.

**Test queries and writes**

- [ ] I checked the final SQL and the source's query plan for important filters and joins.
- [ ] I compared `AUTOMATIC` join pushdown with it turned off, without harming production.
- [ ] I tested when dynamic filters arrive and what happens above the compaction threshold.
- [ ] I tested partial failures, cleanup, duplicate safety, retries and cancellation for each write operation.
- [ ] Oracle pools, BigQuery streams and Redshift `UNLOAD` have limits that suit the source.
- [ ] Redshift's temporary files have encryption, narrow access and lifecycle cleanup.

## Sources

**Trino 484 documentation**, under `docs/src/main/sphinx/`:

- `connector/postgresql.md`, `connector/mysql.md`, `connector/sqlserver.md`, `connector/oracle.md`, `connector/redshift.md`, `connector/snowflake.md`, `connector/clickhouse.md` and `connector/bigquery.md`.
- The shared JDBC, pushdown, type mapping, query comment and write files in `connector/*.fragment`.
- `optimizer/pushdown.md`, `admin/dynamic-filtering.md`, `admin/properties-query-management.md` and `admin/properties-task.md`.
- `release/release-446.md` and `release/release-476.md`, for JVM flags.

**Trino 484 source:**

- Shared JDBC code in `plugin/trino-base-jdbc`: `BaseJdbcClient.java`, `DefaultJdbcMetadata.java`, `DefaultQueryBuilder.java`, `JdbcPageSource.java`, `JdbcPageSink.java`, `JdbcDynamicFilteringSplitManager.java`, `DynamicFilteringJdbcSplitSource.java`, `PredicatePushdownController.java`, `JdbcJoinPushdownUtil.java`, connection and retry classes, and configuration classes.
- Each JDBC connector's client, module and configuration classes. This also includes Oracle's pool, Redshift's unload and Parquet readers, ClickHouse's expression rules, and the PostgreSQL, MySQL and SQL Server connector tests.
- `plugin/trino-bigquery`: `BigQuerySplitSource.java`, `ReadSessionCreator.java`, `BigQueryMetadata.java`, `BigQueryTypeManager.java`, `BigQueryFilterQueryBuilder.java`, `BigQueryPageSink.java`, readers and configuration classes.
- `lib/trino-plugin-toolkit`: `JdkCompatibilityChecks.java` and `TemporaryTables.java`.
- `core/trino-main`: `AddExchanges.java`, `LocalExecutionPlanner.java`, `TableScanOperator.java`, `ScanFilterAndProjectOperator.java`, `StaticCatalogManager.java`, `FeaturesConfig.java`, `QueryManagerConfig.java` and the plan printer. SPI (Service Provider Interface, Trino's API for plugins): `ConnectorMetadata.java`.
- Image and chart: `core/docker`, and the pinned chart's `values.yaml` and `templates/configmap-*.yaml`.

**Launcher:** Airlift launcher 321, `java_static_config.go`, used to check which JVM flags are added. Airlift is the Java server library that Trino is built on. File 02 lists the launcher's sources: [[02 - Memory, the JVM and Spill]].

**Official pages, all read 2026-12-01:**

- PostgreSQL 19: [connections](https://www.postgresql.org/docs/current/runtime-config-connection.html), [hot standby](https://www.postgresql.org/docs/current/hot-standby.html), [`CREATE ROLE`](https://www.postgresql.org/docs/current/sql-createrole.html) and [`ALTER ROLE`](https://www.postgresql.org/docs/current/sql-alterrole.html).
- [MySQL 8.4 account resource limits](https://dev.mysql.com/doc/refman/8.4/en/user-resources.html).
- SQL Server: [user connections](https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/configure-the-user-connections-server-configuration-option) and [Resource Governor](https://learn.microsoft.com/en-us/sql/relational-databases/resource-governor/resource-governor).
- Oracle Database 26 documentation: [`SESSIONS`](https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/SESSIONS.html) and [`CREATE PROFILE`](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/CREATE-PROFILE.html).
- Amazon RDS: [database connection limits](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Limits.html) and [read replicas](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_ReadRepl.html).
- Amazon Redshift: [quotas](https://docs.aws.amazon.com/redshift/latest/mgmt/amazon-redshift-limits.html) and [`UNLOAD`](https://docs.aws.amazon.com/redshift/latest/dg/r_UNLOAD.html).
- [Snowflake parameters](https://docs.snowflake.com/en/sql-reference/parameters).
- [ClickHouse query complexity limits](https://clickhouse.com/docs/operations/settings/query-complexity).
- BigQuery: [quotas](https://docs.cloud.google.com/bigquery/quotas) and [Storage Read API](https://docs.cloud.google.com/bigquery/docs/reference/storage).

## Self-check questions

1. You double the workers, but one PostgreSQL scan takes just as long. Why? Name a connector here that can create more read splits.
2. Why can a source have too much load even with a low connection count?
3. A SQL Server plan still has a filter on the `VARCHAR` condition `status = 'active'`. Does this prove that SQL Server didn't use the filter? What should you check?
4. Why can adding one value to a text `IN` list make a PostgreSQL query read much more data?
5. How does a 20-second dynamic filter wait help, and when can a late filter not help a JDBC scan?
6. How many connections can one ordinary insert use for writers, with 10 workers, default write settings and no `TASK` retries? What changes with `TASK`?
7. A Snowflake catalog prevents Trino from starting. The standard launcher adds one required JVM flag. Which flag might you still need to add, and where?
8. Why isn't a scan-byte quota enough to protect a normal JDBC source? Name three better protections.

> [!success]- Answers
> 1. A normal PostgreSQL scan has one split, which one worker reads. The extra workers can help later steps but not that read. BigQuery can create one split per read stream, and Redshift can create one per file after `UNLOAD`.
> 2. One query can read a large table or run an expensive join or aggregation. The connection count doesn't measure CPU, I/O, memory, temporary storage or locks.
> 3. No. The documentation says SQL Server uses it as a first-pass filter, and Trino checks it again. Check SQL Server's SQL, plan and rows read.
> 4. Passing the compaction threshold could turn the text list into a range. The default PostgreSQL rule doesn't push this unsafe text range, so the whole text condition can disappear from the source SQL.
> 5. It can let the source read fewer rows by adding values from the other side of the join. If the filter arrives after the scan starts, Trino can't add it to the running SQL. Unsupported types and compaction can also limit how useful it is.
> 6. Normally up to `min(10, 8, 100) × 1 = 8`, plus other connections. This assumes normal row redistribution. With `TASK`, the code doesn't apply `write.parallelism` or `query.max-writer-task-count` as that writer-node limit. Measure it and use a source limit.
> 7. `--add-opens=java.base/java.nio=ALL-UNNAMED`, on both the coordinator and workers. Add both required flags if your own launcher doesn't add the first one.
> 8. The normal JDBC reader reports zero physical bytes. Use a replica or copied data, a source-enforced account limit and a small Trino concurrency limit. Source time and resource limits help too.

**Next:** [[11 - Streaming, Search and NoSQL Connectors]]
