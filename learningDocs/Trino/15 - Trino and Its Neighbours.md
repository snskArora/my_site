#trino #architecture

# Trino and Its Neighbours

> [!abstract] What you will learn
> - How Trino and PrestoDB came from the same project, and what each side says about the split.
> - How to find out whether you run open-source Trino, Starburst, PrestoDB or another engine, and which version.
> - What may differ from the open-source Trino 484 described in this set, especially on Starburst and Athena.
> - What PrestoDB, Spark SQL, Athena, Dremio and ClickHouse say they are built to do.
> - Which trade-offs matter for six common workloads, and what to test for each one.
> - How to compare engines fairly, and why a vendor benchmark can't choose for you.

This file compares Trino with nearby products. Trino facts come from the **484 documentation**, using the words defined in [[01 - How Trino Works]]. Facts about another product come from that product's own official pages, read on **2026-12-01**. These products change often, so check the linked page for your version before you decide anything.

**Nothing here ranks products.** Names are in alphabetical order inside the workload tables. A product's page describes what its maker supports and recommends. It doesn't prove how the product will perform with your data. No product was run for this file.

## Summary

- **Trino and PrestoDB share code history, but they are separate projects now.** Trino was called PrestoSQL until December 2020. Don't assume that a property, function or connector works the same way in both.
- **Starburst Enterprise is a commercial distribution of Trino.** It adds its own features and has its own release cycle. SEP 2026.6.1 says it is powered by Trino **483**, so don't assume that it has settings that were new in 484.
- **Athena is a managed AWS service.** Its engine version 3 includes work from open-source Trino, but it doesn't support Trino connectors or Trino's fault-tolerant execution. Server tuning in this set doesn't apply to it.
- **Spark SQL** is part of a general data processing engine. **Dremio** adds precomputed copies that its optimizer can use. **ClickHouse** is a database with its own storage, and can also query some data lake tables.
- **Find out what you run before you use advice from this set.** Check the server's version, its image and its Helm release. One of these alone can mislead you.
- **Choose by testing your own workload.** Include concurrency, failures, data freshness, security, operations and total cost, not only the time of one query.

| Product | What its pages call it | Version or page covered | Who runs the servers |
|---|---|---|---|
| Trino | A tool that queries large amounts of data with distributed queries | 484, 15 October 2026 | You |
| Starburst Enterprise (SEP) | The commercial distribution of Trino | 2026.6.1 LTS, 24 November 2026 | You, in the Kubernetes deployment |
| Starburst Galaxy | A fully managed analytics platform built on Trino | Service page with no version | Starburst |
| PrestoDB | An open-source distributed SQL query engine | 0.300, 4 November 2026 | You |
| Spark SQL | Spark's module for structured data | Spark 4.3.0 | You, or a managed service |
| Athena SQL | A serverless interactive query service | Engine version 3 | AWS |
| Dremio Enterprise and Cloud | A data lakehouse platform | Enterprise 26.x; Cloud page with no version | You for Enterprise, Dremio for Cloud |
| ClickHouse | A column-oriented analytics database | 26.11, 24 November 2026, for the open-source release | You, or ClickHouse Cloud |

SQL (Structured Query Language) is the language used to query data. LTS (long-term support) means that a release gets fixes for longer. A lakehouse uses open table formats, such as Iceberg, to manage tables in object storage. **Serverless** means that the provider manages the servers. It doesn't mean that limits and costs go away.

Some documentation pages have no version, or they always show the newest release. The versions above are the ones shown on 2026-12-01. They aren't a claim that every linked page describes only that version.

## How Trino and PrestoDB split

### Timeline

| Date | Event | Source |
|---|---|---|
| 2012 | Presto began at Facebook. Both the Trino founders and the Linux Foundation say so. | Trino blog, 2019 and 2020; Linux Foundation, 2019 |
| 2013 | Presto was released under the Apache License. | Trino blog, 2019 |
| January 2019 | Martin Traverso, Dain Sundstrom and David Phillips announced the Presto Software Foundation. Release 300 is dated 22 January 2019. | Trino blog, 31 January 2019; Trino release notes |
| 23 September 2019 | The Linux Foundation announced the Presto Foundation. Facebook, Alibaba, Twitter and Uber were its founding members. | Linux Foundation press release |
| 27 December 2020 | PrestoSQL announced its new name, Trino. | Trino blog |
| 3 January 2021 | Trino 351 renamed the client headers, JDBC driver, server metrics and Docker image. | Trino release 351 |

JDBC (Java Database Connectivity) is the standard way for Java programs to connect to databases.

```mermaid
flowchart LR
  A["Presto at Facebook, 2012"] --> B["PrestoSQL, from 2019"]
  A --> C["PrestoDB, Presto Foundation, from 2019"]
  B --> D["Trino, renamed December 2020"]
  D --> E["Starburst Enterprise and Galaxy"]
  D -.-> F["Athena engine version 3 includes features from Trino"]
```

The diagram shows the main links only. It doesn't show every code change that moved between projects. AWS says that Athena engine version 3 follows the **Trino and Presto projects** more closely, and that its improvements include features from open-source Trino. It doesn't name a Trino release that the whole service matches.

### What each side says

**Trino's founders** wrote in 2020 that Facebook management wanted tighter control in 2018. They said Facebook gave its developers commit rights without prior Presto experience, and without involving the community. They gave this as their reason for leaving Facebook. They also said that Facebook applied for the Presto trademark, and that a year of talks about it with Facebook and the Linux Foundation didn't reach an agreement. They said this was why the project had to be renamed.

**The Linux Foundation's 2019 announcement** said the new foundation would have an open and neutral governance model, with each founding member represented. In it, Facebook's head of open source said that other companies wanted to collaborate, and that the foundation could help the community grow. The announcement doesn't describe the earlier dispute or the trademark talks.

PrestoDB 0.300's architecture document says that Facebook first developed PrestoDB, and that the Presto Foundation now governs it. The Trino Software Foundation says it governs Trino.

> [!info] What these sources can show
> These are statements by the groups involved, and they don't cover the same events. This file reports who said what. It doesn't decide who was right. The PrestoDB website refused automated requests on 2026-12-01, so its own posts weren't read. PrestoDB's view comes from its GitHub repository and the Linux Foundation announcement.

### What the split means for you

- Trino's glossary calls **Presto and PrestoSQL** old names for Trino. In other places, "Presto" can mean **PrestoDB**. Ask which project someone means.
- Trino's release notes include old `0.x` releases up to 0.215, followed by 300. PrestoDB still uses `0.x` numbers. **A larger number doesn't make one project newer than the other.** Trino 484 and PrestoDB 0.300 follow different release lines.
- A page about "Presto 0.2xx" may describe the shared history or PrestoDB. Check its date and project.
- Trino 351 changed its protocol headers to start with `X-Trino-`. Its new command-line tool and JDBC driver don't work with older servers. PrestoDB 0.300's REST documentation uses `X-Presto-` headers. REST is a common style of HTTP interface.

> [!warning] Don't copy settings between Trino and PrestoDB
> Matching names don't prove matching behaviour. Check the property, default, type and function in the exact project and version. Use a driver that the server's project supports. The Trino documentation says its command-line tool should be the same version as the cluster or newer, and that versions before 350 aren't supported.

Trino 351 also added `protocol.v1.alternate-header-name` to support old clients. Its release notes call the property deprecated and say it will be removed. Plan to replace old clients instead of depending on it.

## Which one do you run?

### Useful signs

Collect at least **two separate signs**. Company image copies, custom charts and proxies can hide the original names.

| Sign | What it may mean | What can mislead you |
|---|---|---|
| Image `trinodb/trino` | The official open-source Trino image | Your company may have copied, renamed or changed it. |
| Chart `starburst-enterprise`, or registry `harbor.starburstdata.net` | Starburst Enterprise | Your company may use its own registry. |
| File `etc/starburstdata.license` | Starburst Enterprise with a licence file | The directory can be changed, and Kubernetes can supply the licence another way. A missing file **doesn't rule out** Starburst. |
| Release such as `483-e` or `2026.6.1` | The Starburst numbering styles, before and after 2026.6 | Your company may use similar tags for its own builds. |
| A whole-number version, such as `484` | Trino's numbering style | Custom builds can report another value. The number doesn't prove who built it. |
| A version such as `0.300` | PrestoDB's numbering style | Old releases from before the split also used `0.x`. |
| JDBC URL that starts with `jdbc:trino:` | A Trino driver | It identifies the **driver setting**, not the company that built the server. |
| Headers that start with `X-Trino-` or `X-Presto-` | The client protocol in use | Old-client support and proxies can affect this. |
| JMX names that start with `trino.` or `com.facebook.presto` | Trino or PrestoDB | Trino 351 says the base name can be changed with `jmx.base-name`. |
| An Athena workgroup and the Athena API | Athena | Its engine version isn't a full Trino release number. |

JMX (Java Management Extensions) shows measurements from a Java process. An API (application programming interface) lets programs talk to each other. The JMX name `com.facebook.presto` appears in the PrestoDB 0.300 documentation. It **doesn't** mean that Meta runs your cluster.

### Find your version and distribution

1. **Find the actual server.** Follow the client address through any load balancer and Trino Gateway. A gateway can send different queries to different clusters. See [[07 - Workload Management and Multiple Clusters]].
2. **Ask the server for its version.** Use the checks in [Debugging](#debugging).
3. **Check the image and its digest.** A digest identifies exact image contents. A tag can be moved to another image.
4. **Check the Helm chart and release notes.** Chart and server versions are separate. Open-source Trino chart 1.45.0 is covered in [[04 - Deploying Trino on EKS]].
5. **List added plugins and custom settings.** Even an open-source server can have company plugins or a modified image.
6. **Find the upstream Trino version.** For Starburst, use the exact release notes. Don't work it out by removing `-e` from a tag.
7. **Ask the platform owner or supplier** if these signs disagree. Keep their answer with your cluster records.

| What you find | Where to look first | How to use this set |
|---|---|---|
| Unmodified open-source Trino 484 | Trino 484 documentation | The whole set was written for this version. |
| Another open-source Trino version | That version's docs and all release notes between the versions | Use the concepts. Check every setting, default and feature. |
| Starburst Enterprise | The exact SEP docs and release notes | Use shared Trino concepts. Check charts, security, caching, connectors and new 484 settings separately. |
| Starburst Galaxy | Galaxy docs and Starburst support | Use query concepts. Don't assume that you can change servers or use SEP settings. |
| PrestoDB | Docs for your PrestoDB version and worker type | Use only general ideas that its docs confirm. Don't copy settings. |
| Athena SQL | Athena docs and your workgroup settings | Use query and storage ideas that the Athena docs confirm. Server sizing, JVM and Trino Helm advice doesn't apply. |
| A custom build or an unknown image | Its build files, owner and added plugins | Treat each 484 statement as unconfirmed until you check it. |

JVM (Java Virtual Machine) is the program that runs Java servers. For an open-source server, the Trino documentation requires 64-bit Java 25, with **25.0.1** as the minimum, and recommends the newest patch. It says Java 26 isn't supported. See the [difference in the startup check](#where-documentation-and-code-differ-in-484).

> [!warning] The startup check doesn't enforce the documented Java patch
> The code checks for Java 25, not 25.0.1. A server that starts may still be below the documented minimum. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

## Starburst: a Trino distribution

### Enterprise and Galaxy

**Starburst Enterprise platform (SEP)** is software that you can run on Kubernetes. Its docs call it the commercial distribution of Trino. They say it is free to download and use, while a number of features need a licence key. The same page says that all security features need a licence. Confirm what your own contract includes.

**Starburst Galaxy** is a separate, fully managed service. Don't use SEP instructions to describe Galaxy.

### Releases are separate from Trino releases

SEP has two support types. **STS** (short-term support) releases are supported until the next STS release. **LTS** releases are supported for 12 months and can get selected fixes. Starburst makes a release available as STS first, then promotes some releases to LTS.

| SEP release | Date | What its notes say about Trino |
|---|---|---|
| 483-e STS | 16 October 2026 | Includes all improvements from Trino 483 |
| 2026.6.1 LTS | 24 November 2026 | Powered by Trino 483 |

From 2026.6, the version format is `YEAR.RELEASE.PATCH`. A final `0` means STS, `1` means LTS, and `2` or more means an LTS patch. The number **doesn't contain the Trino version**. Patches can also include selected later fixes. Read the notes for your exact patch, including its breaking changes.

### What to check against this set

| Area | What Starburst documents | What to check |
|---|---|---|
| Connectors | Connectors that are only in SEP, improved versions of open-source connectors, and community connectors | Exact connector, properties, pushdown, type mapping, licence and support. **The same connector name doesn't guarantee the same behaviour.** |
| Security | Built-in access control, audit and more identity options | Which control makes the final decision, and whether open-source rules also apply. See [[13 - Authorization, Secrets and AWS Permissions]]. |
| Performance | Starburst Warp Speed for some lake connectors, which needs a licence file, and an optional cache service | Which data each cache serves, plus its disks, security and freshness. Don't turn on settings from [[08 - Object Storage, File Formats and Caching]] without checking. |
| Kubernetes | Starburst's own `starburst-enterprise` chart, and SEP autoscaling | Use that chart's values and shutdown steps, **not** the open-source values in [[04 - Deploying Trino on EKS]]. |
| Backend service | A backend service with an external database. Its page says that the service is required, but off by default. | Which features need it, how it is backed up, and what stops if it fails |
| Fault tolerance | SEP's Kubernetes docs point to fault-tolerant execution for large batch operations | Exact connectors, exchange storage, limits and support |

Trino 484 added one file system cache that can be shared by all catalogs on a node. It is set up with `cache-manager.config-files`. SEP 2026.6.1 says it is based on Trino 483. Use this cache setup on SEP only if the exact SEP docs and Starburst support confirm it.

> [!warning] A vendor feature table may not match current open-source Trino
> The SEP comparison page, read 2026-12-01, marks Apache Ranger support as a SEP feature and leaves it blank for Trino. **Trino 484's own documentation includes Ranger access control**, column masks, row filters and audit logs. Ranger is a tool for managing data access rules. The SEP table may be comparing something more specific, but it doesn't make that clear. Use Trino docs to decide what open-source Trino supports. Use SEP docs for SEP.

## How the other engines differ

### PrestoDB

PrestoDB uses a coordinator and workers. Its docs also describe two other ways to run work:

- **Presto C++** replaces Java workers with C++ workers built on the Velox library. The coordinator still uses Java. The 0.300 docs say it is in **active development** and supports only some connectors, functions and types.
- **Presto on Spark** uses Spark to execute Presto queries. Its docs recommend it for very large work that may need thousands of nodes, tens or hundreds of terabytes of memory, and many CPU years.

| PrestoDB 0.300 statement | Why it matters |
|---|---|
| C++ workers can read Iceberg v1 and v2 tables, including position deletes, but can't write Iceberg tables or use equality deletes. | Support depends on the worker type. Check your table versions and delete files. |
| C++ workers don't load Java plugins. | Custom functions and connectors may need other work. |
| C++ workers don't support the out-of-memory killer. Their docs say queries may use more memory than allowed through memory arbitration. | Don't use the memory model in [[02 - Memory, the JVM and Spill]]. |
| Presto can write exchange data to temporary Hive tables during large queries. This is called exchange materialization. | It isn't the same feature as Trino's `TASK` retries. Compare failure behaviour, storage, settings and limits separately. |
| Java coordinators and workers need Java 17. | Don't use Trino 484's Java 25 images or JVM settings. |

These C++ limits **don't apply to every PrestoDB cluster**. Java workers are a separate choice. PrestoDB also has its own connector list, so check each data source by name and version.

### Spark SQL

Spark SQL is part of Apache Spark. SQL and DataFrame code (code that works with tables as objects) use the same execution engine. Spark also has libraries for machine learning, graph work and stream processing.

A Spark application has one **driver** that coordinates work and its own **executor** processes that run tasks and store data. Executors stay up for the whole application unless dynamic allocation removes them. On Kubernetes, Spark can run its driver and executors in pods. You can also use Spark SQL through its Thrift JDBC/ODBC server, without writing application code. ODBC (Open Database Connectivity) is another standard database connection method.

| Spark 4.3.0 behaviour | What it means for a comparison |
|---|---|
| Adaptive query execution has been on by default since Spark 3.2. It uses statistics from the running query to change the plan. | Compare actual plans. Don't compare one-off default settings. |
| `spark.task.maxFailures` defaults to `4` consecutive failures of one task before the job is stopped. | Spark can retry a task. You still need to test lost executors, shuffle data, the driver and the final write. |
| Dynamic allocation, which adds and removes executors as demand changes, is off by default. | Include startup time and idle resources in a fair test. |
| Jobs in one application use first-in, first-out (FIFO) scheduling by default. Fair scheduling is optional. | Test many users at the same time. Short jobs can wait behind a large one. |
| The JDBC reader needs partition settings for partitioned reads. Options control which work is pushed to the source. | Compare load on the source as well as query time. |
| Structured Streaming handles stream processing and uses small batches by default. | It can keep processing a stream. A Trino query on a Kafka topic isn't the same thing. |

Spark's streaming guide gives latencies "as low as" 100 ms for small batches and 1 ms for continuous processing. These are **best-case figures published by the project**, not targets for your workload. Continuous processing provides at-least-once processing. Data can be processed more than once. Small-batch processing can give exactly-once guarantees from start to finish. Check that your source, output and chosen mode support the guarantee you need. Version 4.3.0 also has a separate guide for Real-time Mode.

### Amazon Athena

Athena SQL queries data in S3 (Simple Storage Service, AWS object storage) and other supported sources. AWS manages its servers and engine upgrades. You choose the engine version for each **workgroup**, a group used to control query settings and cost. Automatic upgrades are on by default. Athena can still upgrade a fixed workgroup when its version is no longer available.

Athena also has **Athena for Apache Spark**. It is separate from Athena SQL. The Spark docs list PySpark engine version 3 and Apache Spark version 3.5. Don't treat "Athena version 3" as enough detail until you know which engine someone means.

| Athena behaviour, read 2026-12-01 | What to check |
|---|---|
| Trino and Presto connectors **aren't supported**. Other sources use Athena Federated Query. | Connector type, pushdown, Lambda or Glue setup, network access and source load |
| Federated queries can't use write operations such as `INSERT INTO`. | Whether your job writes back to the source |
| Trino's fault-tolerant execution **isn't supported** in engine version 3. | Retry the job safely from your own system. Don't assume that Athena has no internal recovery. This limit covers only the named Trino feature. |
| The account quota for active DML queries includes running **and queued** queries. Going over the quota can return an error. | Your Region and account quota. Include other teams that use the account. |
| AWS says you can ask to raise the DML timeout to at most 240 minutes. | Your current limit and the slowest expected run |
| You can reserve compute in DPUs (Data Processing Units). One usually provides 4 vCPUs and 16 GB of memory. | Queries needed at once, DPUs for each query, queue time and cost |
| Reserved queries can wait up to 10 hours and don't count towards the DDL or DML query quota. | Whether users can wait that long, and what happens after it |
| Athena creates and works with Iceberg **v2** tables only. It supports Iceberg 1.4.2 and keeps timestamps only to the millisecond. | Table version, delete files and lost timestamp detail before sharing tables |
| Athena uses merge-on-read with position deletes for Iceberg updates. It ignores copy-on-write settings. | Delete file growth, table maintenance and how other engines read the table |

DML (Data Manipulation Language) queries read or change data. DDL (Data Definition Language) commands create or change objects such as tables. vCPUs (virtual CPUs) are the processors that a cloud provider gives you. A merge-on-read update writes delete files that readers apply later. A copy-on-write update replaces affected data files. See [[09 - Table Formats]].

> [!info] Two Athena pages differ on updates and deletes
> The general SQL limitations page says `UPDATE` and `DELETE FROM` aren't supported. The more specific Iceberg page says both work **on Iceberg tables**. This file follows the Iceberg page for Iceberg tables. For other table types, check the exact statement and format.

### Dremio

Dremio can query object storage, lakehouse tables and databases. In Dremio Enterprise, a main coordinator plans work and engines made of executors run it. Dremio Cloud runs its control and execution services in Dremio's environment. Its main data storage is S3, either in Dremio's storage or your own bucket.

**Reflections** are precomputed copies of data or query results. The optimizer can choose one automatically, so users don't need to change their SQL. Check how fresh each one is and what it costs to keep. Dremio doesn't refresh the tables behind external Reflections. Available features also differ by source. Dremio's compatibility table lists Autonomous Reflections for Iceberg, UniForm and Parquet. It doesn't list them for Delta or federated sources, but both of those support manual Reflections. Federated sources are separate systems that Dremio queries where they are.

| Dremio behaviour | What to check |
|---|---|
| Executors can cache remote data on disk. | Repeat the test with both cold and warm caches. |
| The results cache needs the same query plan, unchanged data and the **same user**. Results can be at most 20 MB in Arrow format. Other conditions also apply. | Whether dashboard users run the same query as one service user, and what that means for their permissions |
| Dremio Enterprise 26+ on Kubernetes needs a licence key and won't start without a valid one. | Licence, failover, upgrades and whether Dremio or your team owns each task |
| Dremio Cloud engines can scale replicas and can be set to start from zero. | Startup time, idle cost, queueing, default concurrency and quotas |
| Dremio Cloud lists 8 concurrent queries by default for a Medium replica, with a maximum of 80. | Check current engine settings. **These are limits, not promised speeds.** |

### ClickHouse

ClickHouse is an OLAP (online analytical processing) database. OLAP means running analysis over large sets of data. Unlike Trino, ClickHouse can store and manage tables itself, including its MergeTree tables. It can also query Iceberg, Delta Lake, Hudi and Paimon tables. Before choosing it, decide whether you would **copy data into ClickHouse or query it where it is**. These are different designs.

| ClickHouse behaviour | What it means for your design |
|---|---|
| Its join guide recommends denormalized tables for real-time or latency-sensitive work. Denormalized tables combine data so queries need fewer joins. | Include storage, update work and data freshness in the comparison. Joins are still supported. |
| Incremental materialized views process rows as they are inserted and write the results to another table. | Dashboards can read smaller results, but inserts do more work. Test late data, changes and corrections. |
| The Kafka table engine can read and publish Kafka data. ClickHouse Cloud recommends its ClickPipes service instead. | Check offsets, duplicates, bad messages and monitoring for the option you choose. |
| Many small synchronous inserts can create too many parts. Asynchronous inserts collect them on the server, and **rows can't be queried until they are written from that buffer**. | Choose batch sizes and measure the delay from event to query. |
| Self-managed clusters can spread a table over shards. ClickHouse doesn't rebalance those shards automatically. | Plan growth, data movement, copies, backups and failed servers. ClickHouse Cloud works differently. |
| In ClickHouse Cloud, scaling depends on the plan and service. Idle services can pause, and connections may time out while they start again. | Test startup, retries, limits and cost for your exact plan. |
| Iceberg support differs between reading and writing. Writing to v1 and v3 tables has more limits than writing to v2. | Check each operation and column type, especially if Trino uses the same table. |

ClickHouse can also be a **data source for Trino**. This lets you keep some data in ClickHouse and combine it with other sources, but Trino's ClickHouse connector has its own limits. See [[10 - Relational and Warehouse Connectors]].

## Choosing by workload

Use these tables to choose what to test. "Where it fits" describes a documented design, not a ranking. First remove options that fail a requirement, such as a data source, security rule, table version or recovery need. Then test the rest.

### Interactive lake queries

These are people exploring large tables in object storage, often with changing queries.

| Option | Where it fits | Main trade-offs | Test |
|---|---|---|---|
| Athena SQL | S3 queries without running servers | Service quotas, queueing, engine differences and less control | Your Region's quotas, peak queueing, data scanned and supported table features |
| ClickHouse | Direct queries on supported lake formats, or analysis on loaded data | Direct queries and loaded tables are different designs. Loading adds a pipeline and a copy. | Both designs, freshness, table types and the cost of copied data |
| Dremio | Direct queries with optional Reflections and caching | Refresh work, stored copies, possible old data, editions and licences | Matched and unmatched Reflections, freshness, cold caches and refresh load |
| PrestoDB | Distributed queries with Java or C++ workers | Features and connectors depend on the worker type and version | Your exact connector, table, types and worker type |
| Spark SQL | SQL in a platform that also runs code | Driver and executor startup, shared resources and SQL server setup | Cold and warm applications, short queries next to long jobs, and scheduling |
| Starburst | A supported Trino distribution, as managed Galaxy or self-run SEP | Licences, release timing and features that differ from open-source Trino | The exact edition, base Trino version, caches and security features |
| Trino | Distributed queries where your team runs the cluster | You run the coordinator, workers, capacity, security and upgrades | File layout, plans, concurrency, coordinator load and recovery. See [[06 - Query Optimization]] and [[08 - Object Storage, File Formats and Caching]]. |

### Long batch jobs

These jobs may run for hours, move large amounts of data and write results. **A retried task doesn't by itself make the whole pipeline safe to rerun.**

| Option | Where it fits | Main trade-offs | Test |
|---|---|---|---|
| Athena SQL | Managed SQL jobs that fit its limits | A maximum available DML timeout of 240 minutes, queueing, and no support for Trino fault-tolerant execution | Runtime growth, limits, cancellations, duplicate writes and cleanup |
| ClickHouse | Loading data and changing it inside ClickHouse | Joins, memory, inserts, parts and limits on lake writes | Full data volume, background merges and what happens if a write fails |
| Dremio | SQL changes and table work in Dremio | Engine limits, refreshes, edition features and recovery need checking | Failed executors, retries, writes and competing dashboard queries |
| PrestoDB | Large SQL work. **Presto on Spark** is documented for very large jobs. | Classic Presto, exchange materialization and Presto on Spark fail in different ways | The exact mode, failed workers, exchange storage and target writes |
| Spark SQL | Large data pipelines with SQL or code, and task retries | Shuffle storage, driver failure, output commits and tuning | Lost executors and drivers, skewed joins, full reruns and write guarantees |
| Starburst | Trino-based batch jobs. The SEP docs include fault-tolerant execution. | Exact version, connectors, exchange storage, licence and support | Failures in reads and writes on your exact release |
| Trino | Large SQL jobs with `TASK` retries and an exchange manager | Extra exchange work and storage, connector limits, higher short-query latency and a single coordinator | Lost workers and coordinator, full exchange storage, writes and workflow retries. See [[05 - Scaling, Upgrades and Fault Tolerance]]. |

For Trino, the 484 fault-tolerance reference recommends `TASK` for large batch queries. It also says to run it on a **separate cluster** from short queries. `TASK` needs an exchange manager. Trino calls spill to disk a legacy feature, and points to `TASK` with an exchange manager instead.

The Trino fault-tolerance reference lists these connectors: BigQuery, Delta Lake, Hive, Iceberg, MariaDB, MongoDB, MySQL, Oracle, PostgreSQL, Redshift and SQL Server. Another Trino page has a shorter list. This file follows the more detailed reference. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

> [!warning] Check retry support before enabling it on a cluster
> With retries on, some operations can fail if a connector doesn't support them. The Trino docs disagree about which connectors support writes, so check the connector's page and **test the exact write before production**. For Lakehouse, the code differs from the reference's list. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### Joins across several sources

For example, one query might join an Iceberg table with PostgreSQL. This kind of query can put heavy load on the databases it reads.

| Option | Where it fits | Main trade-offs | Test |
|---|---|---|---|
| Athena SQL | Federated reads through AWS connectors | Trino connectors aren't supported, and federated writes aren't available | Pushdown, network, Lambda where used, source limits and permissions |
| ClickHouse | Joins with data it can access, or with data loaded into ClickHouse | Each integration works differently. Copies can become old. | Direct and loaded designs, source load, join memory and freshness |
| Dremio | Joins over its supported databases and lake sources, with optional manual Reflections on federated sources | Source limits, pushdown, Reflection freshness and stored copies | Source queries, refresh load, user permissions and fresh versus copied data |
| PrestoDB | Joins through supported PrestoDB connectors | C++ workers support fewer connectors than Java workers | Every source with your worker type, plus pushdown and source load |
| Spark SQL | SQL or code that joins Spark data sources | JDBC reads need careful partitioning, and secrets and source load need control | Partition ranges, pushdown, source connections and retry effects |
| Starburst | Joins through SEP or Galaxy connectors | The connectors, limits and licences may differ from open-source Trino | The exact feature matrix, plan, source queries and permissions |
| Trino | SQL joins through configured connectors | Source load, data movement, and connector features and write guarantees that differ. Don't assume one transaction covers every source. | Pushdown, dynamic filtering, source queries, limits and security. See [[10 - Relational and Warehouse Connectors]] and [[11 - Streaming, Search and NoSQL Connectors]]. |

### High-concurrency dashboards

Dashboards can send many similar queries at once. Measure all requests, including those still waiting. An average for completed queries alone can hide a queue.

| Option | Where it fits | Main trade-offs | Test |
|---|---|---|---|
| Athena SQL | Managed queries that fit account quotas or reserved capacity | Quotas count queued queries. Reserved queries can also wait, and both billing methods need comparing. | Peak requests, queue time, quota errors, DPUs and dashboard retries |
| ClickHouse | Analytics tables designed for known queries, with optional materialized views | You must design, load and update the data. Joins and Cloud idling need planning. | Query mix, insert load, freshness, slow requests and restart delay |
| Dremio | BI queries that can use Reflections. Identical queries may also use results caching. | Refreshes and rules for reusing results. The results cache needs the same user. | Real users and permissions, misses, freshness, replica limits and refresh load |
| PrestoDB | Distributed SQL where its features meet the dashboard's needs | Queueing, caches, client support and worker type need checking | Your exact version, peak concurrency and coordinator load |
| Spark SQL | Dashboard queries through its SQL server | FIFO scheduling by default, application limits and competing batch jobs | Fair scheduling, peak users, a busy driver and idle executor settings |
| Starburst | Trino-based dashboards, with extra SEP or Galaxy options to check | Cache and materialized view support depends on edition, version and licence | Freshness, each cache layer, security rules and concurrency |
| Trino | Dashboards with limits, separate capacity and well-designed tables | Coordinator load, repeated scans, queueing and lake layout | Full peak load, client result fetching and limits. See [[07 - Workload Management and Multiple Clusters]] and [[14 - Monitoring and Troubleshooting]]. |

BI (business intelligence) tools create reports and dashboards. Trino's materialized views store query results when they are refreshed. They aren't the same as ClickHouse's insert-time views or Dremio Reflections. Check which connector can create them, how they are refreshed and what happens when they are stale.

### Streaming and real-time data

**Decide how old the data can be, and what must happen when an event arrives.** Querying current data isn't the same as processing every event continuously.

| Option | Where it fits | Main trade-offs | Test |
|---|---|---|---|
| Athena SQL | Queries after a pipeline writes supported tables. Amazon MSK and Kafka are also listed as federated sources. | A federated query isn't a continuous processing job. Both options need freshness and load checks. | Delay from event to query, small files, source load and late events |
| ClickHouse | Data loaded continuously into analytics tables and materialized views | Insert design, parts, duplicates, late updates and recovery | Delay until data can be queried, duplicates, outages, catching up and view results |
| Dremio | Queries after data reaches a supported source. Auto-ingestion can load new files into Iceberg. | File delivery and refreshes affect freshness. This doesn't prove support for continuous event processing. | End-to-end delay, missed or repeated files, refreshes and queries during loading |
| PrestoDB | Queries on sources with a suitable connector, or after a pipeline writes a table | A query isn't a continuous processing job. C++ workers support only some connectors. | Connector and worker support, changing rows, source load and freshness |
| Spark SQL | Continuous processing with **Structured Streaming** | Checkpoints, state, output guarantees and recovery need active management | End-to-end delay, duplicates, restarts, late events and growing state |
| Starburst | Queries through supported connectors, or on tables that a pipeline has written | Galaxy and SEP have different ingestion and connector features | The exact edition, supported source, freshness and recovery |
| Trino | SQL queries on live Kafka topics or frequently updated tables | Kafka rows can appear or disappear between reads. A query doesn't manage continuous processing state. | Topic retention, repeated reads, load and event-to-query delay. See [[11 - Streaming, Search and NoSQL Connectors]]. |

MSK (Managed Streaming for Apache Kafka) is AWS's managed Kafka service. If you must process each event and keep state between events, test a stream processing system for that job. You can still query its output with another engine.

### Serverless or little operations work

Even a managed service leaves you responsible for data access, permissions, costs and recovery. Compare **your remaining tasks**, not only the number of servers you manage.

| Option | Where it fits | Main trade-offs | Test |
|---|---|---|---|
| Athena SQL | AWS-managed SQL with no servers to run | Quotas, service limits and automatic engine upgrades by default | Queueing, upgrade tests, data scanned, reserved capacity and access |
| ClickHouse Cloud | Managed ClickHouse for data loaded into it, plus supported lake access | Scaling and idling depend on the plan. Data pipelines still need an owner. | Startup, network access, scaling, backup, export and all service costs |
| Dremio Cloud | A managed Dremio platform with your bucket or Dremio's storage | Engine limits, data location, caching, Reflections and compute use need checking | Cold start, replicas, permissions, network path, storage ownership and exit plan |
| PrestoDB | A self-run service, unless another provider manages it for you | Open-source PrestoDB doesn't include a managed service | Patching, capacity, on-call work and the provider's exact version |
| Spark SQL | Self-run Spark or a managed Spark service. Athena for Apache Spark is one serverless option. | Managed services have their own versions, limits and APIs. They aren't identical to Spark 4.3.0. | Startup, available versions, idle use, output recovery and limits |
| Starburst Galaxy | A managed, Trino-based platform | Services, supported features, network access and costs differ from SEP | Data sources, private access, limits, support and exit plan |
| Trino on EKS | More control over images, catalogs and capacity | Your team runs Trino and its Kubernetes platform | Patching, upgrades, failed coordinators, on-call work and total cost. See [[04 - Deploying Trino on EKS]]. |

EKS (Elastic Kubernetes Service) is AWS's managed Kubernetes service. **Self-run SEP, Dremio Enterprise and ClickHouse** also need a team to run them. Include both the software and the work in the cost.

## How to run a fair test

### Start with requirements

1. Write down the query mix, data size, number of users, needed freshness and response times. Include the slowest requests and the number that fail.
2. List every source, table version, data type, security rule, write and recovery need. **Remove options that can't meet a required item.**
3. Use the same data, permissions, time range and expected results. Check for changes in row counts, time zones, decimals, text order and null values.
4. Tune each option using its own documentation. Record versions, settings, data layout and people's effort.
5. Run cold and warm tests separately. Include caches, copied data, file maintenance and refreshes.
6. Measure normal load, peak load and overload. Include rejected, failed, cancelled and waiting requests.
7. During a test, stop a worker and a coordinating process. For a managed service, test the failures that you can control. Check for partial or duplicate writes.
8. Compare all costs for the same completed work. Include compute, storage, scanned data, networking, copied data, licences, idle time, support and staff time.

**Rule of thumb:** give each final option the same amount of tuning time. Otherwise, you may be measuring your team's experience instead of the engine. To check this, record each change and ask someone with experience of that product to review it.

### Read benchmarks carefully

A vendor benchmark is a test published by a company that sells one of the products. Use its queries and settings to plan your own test, **not as the result to expect**.

| Question | Why the result may not apply |
|---|---|
| Who published it, and when? | The publisher chooses the test. Product versions may also have changed. |
| What are the exact versions, editions, hardware and settings? | One option may have had more tuning, resources or licensed features. |
| Was data copied, preloaded or cached? | One test may hide loading, refresh and storage costs. |
| Do the data and queries match yours? | File layout, skew, concurrency, joins and security can change the result. |
| Are failures, queueing and slow requests included? | An average of successful queries can hide these problems. |
| Can someone else repeat it? | Missing queries, settings or data make it harder to check. |

This file doesn't use vendor benchmark results.

## Worked examples

> [!info] Illustrative decision scenarios
> These examples use made-up needs and loads. They apply documentation from Trino 484, PrestoDB 0.300, SEP 2026.6.1, Athena engine version 3 and Dremio Cloud, read 2026-12-01. The calculations are planning checks, not measurements. They don't choose a product.

### Example 1: identify an unlabelled cluster

A team says, "We run Trino 484." Its pod uses an image from `registry.example.com/data/query:production`.

| Evidence found | What it tells you |
|---|---|
| The server reports `484` | It looks like Trino's numbering style, but the result doesn't prove who built the image. |
| The image name has no supplier | The company may have copied or changed an image. |
| The build file starts with `trinodb/trino:484` and adds one plugin | It is a **modified open-source Trino 484 image**, if the running image digest matches this build. |
| The Helm chart is the open-source `trino` chart 1.45.0 | This supports the same finding. A chart can also deploy another image, so it isn't enough on its own. |

**Result:** use the 484 docs, but check the added plugin separately. Save the image digest, build file, chart version and plugin version. If the image came from `starburst-enterprise` instead, the next step would be the exact SEP release notes, not the open-source chart documentation.

### Example 2: can a 484 setting be used on SEP?

A team running SEP 2026.6.1 wants to copy the shared file system cache settings from this set.

1. The SEP release notes say **Powered by Trino 483**.
2. The Trino 484 release notes say that the shared cache and `cache-manager.config-files` are **new in 484**.
3. SEP also has its own caching features, so it can differ from both open-source versions.

**Result:** don't copy the setting. Check the SEP cache and connector docs, and ask Starburst if it supports the same setup. Then test startup, cache location, disk limits and access rules on a separate cluster. If there is no clear support, use the caching setup documented for that SEP release.

### Example 3: a batch job that is getting longer

A job takes **200 minutes** today. The team expects its running time to grow by **25%**. The planned Athena timeout is **240 minutes**, the highest increase that AWS says you can request.

- Today's use of the limit: `200 / 240 = 0.833`, or **83.3%**.
- Expected runtime: `200 × 1.25 = 250 minutes`.
- Amount over the limit: `250 - 240 = 10 minutes`.

**As one query, this plan doesn't fit the stated timeout.** Queue time may also affect when results are ready. Check which parts of a query count towards its timeout. The team could split the work, reduce the data scanned, or test an option with suitable recovery. If it compares Trino `TASK` with Spark SQL, it must test each target write, lost workers, a lost coordinator or driver, and a full workflow rerun. **Neither feature alone proves that the final write happens exactly once.**

### Example 4: dashboard load and queueing

There are **150 users**, and each has a dashboard that sends **8 queries every 60 seconds**. The test goal is an average query time of **1.5 seconds**, including time waiting in a queue.

- Arrival rate: `150 × 8 / 60 = 20 queries per second`.
- Average number in the system: `20 × 1.5 = 30 queries`.

The second calculation uses **Little's law**: average number in a stable system = arrival rate × average time in it. Synchronized refreshes, retries and slow queries can make the peak much higher.

| Option to check | Calculation | What it does **not** show |
|---|---|---|
| Dremio Cloud Medium replicas | At the default limit of 8 running queries each, `30 / 8 = 3.75`, so start testing at **4 replicas**. | It doesn't show that four replicas will meet the time goal. Only some of the 30 queries may be running. |
| Athena reserved capacity | Athena gives each DML query between 4 and 124 DPUs. If all 30 are running, the **lowest possible** total is `30 × 4 = 120 DPUs`. | It isn't a size recommendation. If all 30 received 124, the total would be `30 × 124 = 3,720 DPUs`. This is above the listed 1,000 DPUs per account and Region. You would need to change the plan or request a higher quota. |
| Trino | Start with a resource group limit that your worker memory and CPU can support. | **30 isn't automatically a safe limit.** Find it by testing your queries and checking queue time. |

**Result:** run synchronized dashboard refreshes with each user's real permissions. Record queueing, errors, slow requests and data freshness. Reflections, materialized views or shared results can reduce work, but only if their freshness and permission rules are acceptable. Use the same query mix for each option.

### Example 5: join Iceberg data with PostgreSQL

A query joins a large Iceberg table with a small PostgreSQL customer table. PostgreSQL also serves a production application.

| Design | Why test it | What can go wrong |
|---|---|---|
| Trino reads both sources | It can use its Iceberg and PostgreSQL connectors in one SQL query | A weak filter or poor plan can put too much load on PostgreSQL. |
| Athena uses federated access for PostgreSQL | AWS manages the query service | Connector setup, latency, pushdown and limits differ. Federated writes aren't supported. |
| Spark reads both sources | The job may also need Spark code | JDBC reads can open too many connections if partitions are poorly chosen. |
| Copy the PostgreSQL table into the lake first | The query no longer depends on PostgreSQL | The copy can be old, and the pipeline needs an owner and recovery plan. |

**Result:** choose a freshness need and a limit for PostgreSQL load first. Test with a copy of PostgreSQL, not the production server. Check the **SQL the source receives** and how many rows leave it. If copied data is fresh enough and protects the application better, the copy may suit the need. If it must be live, test the direct options with strict limits. Follow each product's docs for its connector.

### Example 6: share an Iceberg table

Trino writes an Iceberg table. Athena also needs to read it. A developer wants a `VARIANT` column, so plans to use Iceberg version 3.

1. Trino 484 uses Iceberg **version 2** for new tables by default.
2. Trino needs **version 3** for `VARIANT`, and calls version 3 support **experimental**.
3. Athena says it creates and works with **version 2** tables only.

**The version 3 design doesn't meet the Athena requirement.** Keep the shared table on version 2 and choose a data type both engines support, or use a separate version 3 table only for engines that support it. Version 2 alone doesn't guarantee that they work together. Check catalog support, delete files, column types and partition changes. Athena keeps timestamps only to the millisecond, so use separate test data to see whether reads or rewrites lose needed detail. Don't change a production table until every reader and writer has been tested.

## Recommended starting points

| Situation | Start with | Type of advice | How to check |
|---|---|---|---|
| You don't know the distribution | Find the running image, version, chart and added plugins | **Rule of thumb:** separate signs catch copied images and misleading labels. | Compare the running image digest with its build records. |
| You run Starburst | Docs and release notes for the exact SEP release, or the Galaxy docs | **Documented:** SEP publishes separate releases and support rules. | Find the Trino version in the SEP release notes. Test changed features. |
| You run an older Trino version | That version's docs and later release notes | **Rule of thumb:** defaults and supported settings can change between versions. | Check each planned setting and run upgrade tests. |
| You move between PrestoDB and Trino | Treat it as a migration, with new clients where needed | **Documented:** Trino 351 changed its protocol and drivers. The projects' current docs describe different features. | Compare results, types, functions, security, writes and client behaviour. |
| You run Trino batch jobs | Test a separate cluster that uses `TASK` retries and an exchange manager | **Documented:** Trino recommends this for large batch queries. | Test worker loss, coordinator loss, exchange limits and target writes. |
| You share Iceberg tables between engines | A feature set that **every** reader and writer supports | **Rule of thumb:** matching table versions alone don't guarantee matching feature support. | Test types, deletes, schema changes, commits and recovery on a copy. |
| You serve dashboards | Set freshness, peak load and permission needs before adding cached or precomputed results | **Rule of thumb:** a fast old result may still be wrong for the dashboard. | Test synchronized refreshes and change the source data during the test. |
| You want less operations work | Compare managed options that meet your required features | **Rule of thumb:** removing servers doesn't remove data, security or cost tasks. | List each remaining task and its owner, then test failure and exit plans. |

Don't copy PrestoDB, Spark, Dremio or ClickHouse settings into Trino. Use the same approach for tuning each product: **record its default, the reason for changing it and the risk.** Trino settings are explained in the other files in this set.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| A copied property stops the server from starting | It belongs to another project, distribution, edition or version. | Check the startup error and exact docs. Remove the unsupported setting, then test again. |
| A driver can't connect after a Presto-to-Trino move | Its headers, URL or driver may use an older protocol. | Use a supported Trino driver and URL. Test authentication and result fetching too. |
| A feature works in open-source Trino but not in SEP | SEP uses another base version, or supports the feature differently. | Check the exact SEP release notes and feature matrix. Ask Starburst for support. |
| A setting works only on some PrestoDB workers | Java and C++ workers support different features. | Check worker types and the C++ limitations. Don't mix unsupported plugins or connectors. |
| An Athena federated query can't write to its source | Federated write operations aren't supported. | Use a supported write service or pipeline. Test partial failure and reruns. |
| Athena rejects requests during a dashboard peak | Running and queued requests reached an account quota, or API calls reached a separate limit. | Find the actual error. Reduce or spread requests, request a quota increase, or test reserved capacity. |
| A Dremio dashboard isn't using its results cache | The user, plan, query or data may differ, or the query may not be eligible. | Check the job details and all cache rules. Test a Reflection if its freshness is suitable. |
| Spark dashboard queries wait behind one large job | First-in, first-out scheduling or a shared application limit may be causing it. | Check the jobs and scheduler. Test fair scheduling or separate applications. |
| ClickHouse reports too many parts | Small synchronous inserts may be creating parts too quickly. | Check inserts and merges. Test larger batches or asynchronous inserts, including their visibility delay. |
| A ClickHouse Cloud connection times out after a quiet period | An idle service may still be starting. | Check its state. Test client retry rules, or turn off idling if the delay isn't acceptable. |
| A shared Iceberg table fails in one engine | That engine may not support its table version, types, deletes or catalog. | Stop changing the table. Check the exact error and feature support before planning a migration. |
| Two products return different results | Data, settings, types, time zones or functions may differ. | Compare small input samples, types, settings and edge cases. Don't hide the difference with rounding until you understand it. |
| A benchmark result isn't seen in production | Load, data, caching, security or resources may differ. | Repeat your workload and record the whole path. Check queueing, failures and total cost. |

## Debugging

### Find the engine and version

Use read-only checks first. Use a low-privilege account if you can. Trino's `version()` returns the server version, and the documentation says it matches `node_version` in `system.runtime.nodes`.

```sql
SELECT version();

SELECT node_id, node_version, coordinator, state
FROM system.runtime.nodes;
```

If access is denied, **don't change the access rules just to see the version**. Ask the platform team, or use one of the other checks below. PrestoDB also documents `system.runtime.nodes`, but its page doesn't list the columns. For PrestoDB, start with `SELECT * FROM system.runtime.nodes`. SEP documents `version()` too. Don't expect that result alone to tell you the Starburst release or its exact Trino base version.

```bash
curl --silent --show-error https://trino.example.com/v1/info
```

Trino's documentation says `GET /v1/info` is public. In 484, the response includes `nodeVersion`, whether the server is a coordinator, and whether it is still starting. A proxy can block or change this request, so confirm which server answered. Don't turn off certificate checks in `curl` to make it work. This endpoint reports only the **server that answers**, not every worker. A working connection also doesn't prove that the server was built by a particular supplier.

### Check Kubernetes

These are read-only **example** commands. Replace the context, namespace, pod and release names, and check them before you run anything. They weren't run for this file.

```bash
kubectl --context example-admin --namespace trino get pods \
  --output custom-columns='NAME:.metadata.name,IMAGE:.spec.containers[*].image'
kubectl --context example-admin --namespace trino get pod example-coordinator \
  --output jsonpath='{.status.containerStatuses[*].imageID}'
helm --kube-context example-admin --namespace trino list
```

Check coordinator **and** worker pods. A deployment can contain more than one container, and an update can leave different images running. Use the image ID to find the image digest, then match it to your company's build records. The `.spec` image shows what was requested. `.status` shows the image ID that Kubernetes reports for the running container. `helm list` shows installed charts. It doesn't show which software is inside a custom image. Don't print full Helm values, environment variables or licence files into tickets, because they may contain secrets.

| Product | First check | What else to record |
|---|---|---|
| Open-source Trino | `version()` and the running image digest | Exact tag, chart, plugins and version of each server |
| Starburst Enterprise | Running image, `starburst-enterprise` chart and exact SEP release notes | Licence features, plugins and upstream Trino version |
| Starburst Galaxy | Galaxy account and service details | Service limits, cluster type and Starburst support case |
| PrestoDB | Nodes table, image digest and worker type | Java or C++ workers, connectors and release notes |
| Spark SQL | `SELECT version()` | Spark distribution, application settings, plugins and driver image |
| Athena SQL | Workgroup details and the selected and effective engine versions | Region, workgroup, query ID, account quotas and output settings |
| Dremio Enterprise | `SELECT * FROM sys.version` | Edition, licence, engines and release notes |
| Dremio Cloud | Project, engine and current changelog | Region, engine settings and service limits |
| ClickHouse | `SELECT version()` | Server and Cloud details, shards, replicas and upgrade channel |

Each SQL check must be run in **that product**, not through a Trino catalog. A query that Trino sends to ClickHouse, for example, doesn't find the version of the Trino server. In Athena, `EffectiveEngineVersion` is the engine that runs the query. `SelectedEngineVersion` is the requested version, which can be `AUTO`. Neither field gives an exact upstream Trino version.

### Compare a query that behaves differently

1. Save the query ID, version, catalog, user, session settings, client, time zone and expected result.
2. Check that both queries read the same data version and use the same permissions.
3. Compare input types and a few rows before comparing joins or aggregations.
4. Use each product's own plan and query details. Plan names that look similar don't prove that the work is the same.
5. Compare queue, planning, execution and result-fetching time separately. For Trino, use [[06 - Query Optimization]] and [[14 - Monitoring and Troubleshooting]].
6. Change **one** thing at a time. Repeat the original test afterwards.
7. If you report a bug, include a small test with made-up data. Remove private values, hostnames and credentials.

> [!question] Verify against current documentation
> The pages checked don't show a sample `version()` result from SEP 2026.6.1. Don't rely on an expected suffix or a script that tries to identify SEP from that result. Use the image and SEP release notes, or ask Starburst.

### Where documentation and code differ in 484

The main text follows the Trino documentation. These differences were found while checking the Trino statements used in this file.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Minimum Java version | `installation/deployment.md`: Java 25, at least **25.0.1**. | `core/trino-main/src/main/java/io/trino/server/TrinoSystemRequirements.java` checks against **25**, not 25.0.1. | Use 25.0.1 or later, preferably the newest patch. A successful startup doesn't prove that your patch meets the documented minimum. |
| Fault-tolerant connectors | **Docs differ:** `admin/fault-tolerant-execution.md` lists **11** connectors. `installation/query-resiliency.md` lists Delta Lake, Hive, Iceberg, MySQL, PostgreSQL and SQL Server for reads **and writes**, and says others support reads only. The BigQuery and MongoDB connector pages say both reads and writes are supported. The main text uses the reference page. | The clients for MariaDB, MySQL, Oracle, PostgreSQL, Redshift and SQL Server pass `true` for retry support. This is in each `*Client.java` file under `plugin/trino-*/src/main/java`. `verifyRetryMode` in `plugin/trino-base-jdbc/src/main/java/io/trino/plugin/jdbc/DefaultJdbcMetadata.java` also rejects retries with non-transactional inserts. `MongoMetadata.java` has a separate path for writes with retries. | Use the reference and connector pages. Check the write mode and test the exact write. The shorter list can make you reject a connector that its own page supports. |
| Lakehouse and retries | The connector list in `admin/fault-tolerant-execution.md` doesn't include Lakehouse. | `plugin/trino-lakehouse/src/main/java/io/trino/plugin/lakehouse/LakehouseMetadata.java` passes the retry mode to the underlying connector for writes. | **Don't treat Lakehouse retries as documented support.** Don't rely on them for production writes unless the documentation changes. Use a listed connector that supports your table, after testing. |

## Checklist

### Before using advice from this set

- [ ] I know which server gets my query, even when a gateway is used.
- [ ] I know the product, edition, exact version and running image digest.
- [ ] I have checked both the coordinator and workers for different versions or images.
- [ ] I have listed the chart, added plugins, custom changes and worker type.
- [ ] If I use SEP, I found its Trino version in the exact release notes.
- [ ] I checked each 484 setting and feature against the version I run.
- [ ] If I run open-source Trino 484, I use Java 25.0.1 or a later Java 25 patch.

### Before choosing an engine

- [ ] I know the required sources, table versions, data types, writes and security rules.
- [ ] I know the needed data freshness, users, response times and recovery time.
- [ ] I have checked current limits on the product's own pages for my edition and Region.
- [ ] Each option gets the same data, permissions, query mix and tuning effort.
- [ ] My tests include cold and warm caches, queueing, overload, failures and reruns.
- [ ] I have checked for partial and duplicate writes after failures.
- [ ] I have tested source load and limits with a copy, not the production database.
- [ ] I checked every shared table with every engine that reads or writes it.
- [ ] I included idle time, copied data, refreshes, networking, licences and staff time in the cost.
- [ ] I know who owns upgrades, security, backups, support and moving away from each option.
- [ ] My decision uses results from my own tests, not a vendor's benchmark.

## Sources

Trino documentation and source were checked at tag **484**. Other official pages were read on **2026-12-01**. Version labels come from those pages or releases. Pages without a version can change at any time.

### Trino and the split

- Trino 484 docs, under `docs/src/main/sphinx`: `overview/use-cases.md`, `overview/concepts.md`, `glossary.md`, `installation/deployment.md`, `installation/containers.md`, `installation/query-resiliency.md`, `admin/fault-tolerant-execution.md`, `admin/spill.md`, `admin/jmx.md`, `functions/system.md`, `connector/system.md`, `security/file-system-access-control.md`, `security/ranger-access-control.md`, `client/cli.md`, `sql/create-materialized-view.md`, `object-storage/file-system-cache.md`, `connector/kafka.md`, `connector/iceberg.md`, `connector/bigquery.md`, `connector/mongodb.md`, and releases 0.215, 300, 351 and 484.
- Trino 484 source: `TrinoSystemRequirements.java`, `ServerInfo.java`, `ServerInfoResource.java`, `NodeSystemTable.java`, `BaseJdbcClient.java`, `DefaultJdbcMetadata.java`, the JDBC clients named above, `BigQueryMetadata.java`, `MongoMetadata.java` and `LakehouseMetadata.java`.
- [Presto Software Foundation launch](https://trino.io/blog/2019/01/31/presto-software-foundation-launch), [PrestoSQL's new name](https://trino.io/blog/2020/12/27/announcing-trino.html) and the [Trino Software Foundation](https://trino.io/foundation).
- [Linux Foundation announcement about the Presto Foundation](https://www.linuxfoundation.org/press/press-release/facebook-uber-twitter-and-alibaba-form-presto-foundation-to-tackle-distributed-data-processing-at-scale), 23 September 2019.

### PrestoDB

The PrestoDB website refused automated requests on 2026-12-01. These pages come from the project's official GitHub repository at tag **0.300**.

- [Release 0.300](https://github.com/prestodb/presto/releases/tag/0.300) and [architecture](https://github.com/prestodb/presto/blob/0.300/ARCHITECTURE.md).
- [Presto C++](https://github.com/prestodb/presto/blob/0.300/presto-docs/src/main/sphinx/presto-cpp.rst) and its [limitations](https://github.com/prestodb/presto/blob/0.300/presto-docs/src/main/sphinx/presto_cpp/limitations.rst).
- [Presto on Spark](https://github.com/prestodb/presto/blob/0.300/presto-docs/src/main/sphinx/admin/spark.rst), [exchange materialization](https://github.com/prestodb/presto/blob/0.300/presto-docs/src/main/sphinx/admin/exchange-materialization.rst), [deployment](https://github.com/prestodb/presto/blob/0.300/presto-docs/src/main/sphinx/installation/deployment.rst), [System connector](https://github.com/prestodb/presto/blob/0.300/presto-docs/src/main/sphinx/connector/system.rst), [connector list](https://github.com/prestodb/presto/blob/0.300/presto-docs/src/main/sphinx/connector.rst) and [statement REST API](https://github.com/prestodb/presto/blob/0.300/presto-docs/src/main/sphinx/rest/statement.rst).

### Starburst

- SEP **2026.6.1**: [overview and comparison](https://docs.starburst.io/latest/get-started/starburst-enterprise.html), [release types and version numbers](https://docs.starburst.io/latest/versions.html), [2026.6 release notes](https://docs.starburst.io/latest/release/release-2026.6.html) and [483-e release notes](https://docs.starburst.io/latest/release/release-483-e.html).
- SEP [connector feature matrix](https://docs.starburst.io/latest/connector/starburst-connectors.html), [licence](https://docs.starburst.io/latest/license-requirements.html), [backend service](https://docs.starburst.io/latest/admin/backend-service.html), [administration topics](https://docs.starburst.io/latest/admin-topics.html), [system functions](https://docs.starburst.io/latest/functions/system.html), [Kubernetes overview](https://docs.starburst.io/latest/k8s.html), [requirements](https://docs.starburst.io/latest/k8s/requirements.html) and [installation](https://docs.starburst.io/latest/k8s/installation.html).
- [Starburst Galaxy](https://docs.starburst.io/starburst-galaxy/index.html), with no service version shown.

### Spark

These pages are for Spark **4.3.0**.

- [Overview](https://spark.apache.org/docs/latest/), [Spark SQL](https://spark.apache.org/docs/latest/sql-programming-guide.html), [SQL performance](https://spark.apache.org/docs/latest/sql-performance-tuning.html), [SQL server](https://spark.apache.org/docs/latest/sql-distributed-sql-engine.html) and [version function](https://spark.apache.org/docs/latest/api/sql/misc-functions/index.html).
- [Cluster overview](https://spark.apache.org/docs/latest/cluster-overview.html), [configuration](https://spark.apache.org/docs/latest/configuration.html), [job scheduling](https://spark.apache.org/docs/latest/job-scheduling.html), [Kubernetes](https://spark.apache.org/docs/latest/running-on-kubernetes.html), [JDBC](https://spark.apache.org/docs/latest/sql-data-sources-jdbc.html) and [Structured Streaming](https://spark.apache.org/docs/latest/streaming/index.html).

### Athena

- [What is Athena](https://docs.aws.amazon.com/athena/latest/ug/what-is.html), [engine versioning](https://docs.aws.amazon.com/athena/latest/ug/engine-versions.html), [engine version 3](https://docs.aws.amazon.com/athena/latest/ug/engine-versions-reference-0003.html) and the [engine version API](https://docs.aws.amazon.com/athena/latest/APIReference/API_EngineVersion.html).
- [Service quotas](https://docs.aws.amazon.com/athena/latest/ug/service-limits.html), [capacity reservations](https://docs.aws.amazon.com/athena/latest/ug/capacity-management.html), [federated queries](https://docs.aws.amazon.com/athena/latest/ug/federated-queries.html) and [SQL limitations](https://docs.aws.amazon.com/athena/latest/ug/other-notable-limitations.html).
- [Iceberg tables](https://docs.aws.amazon.com/athena/latest/ug/querying-iceberg.html), [Iceberg updates](https://docs.aws.amazon.com/athena/latest/ug/querying-iceberg-updating-iceberg-table-data.html) and [Athena for Apache Spark](https://docs.aws.amazon.com/athena/latest/ug/notebooks-spark.html).

### Dremio

The Enterprise pages are for **26.x**. The Cloud pages don't show a version.

- Enterprise [architecture](https://docs.dremio.com/current/what-is-dremio/architecture/), [Reflections and results cache](https://docs.dremio.com/current/acceleration/), [databases](https://docs.dremio.com/current/data-sources/databases/), [Kubernetes](https://docs.dremio.com/current/deploy-dremio/deploy-on-kubernetes/), [licensing](https://docs.dremio.com/current/admin/licensing/), [system tables](https://docs.dremio.com/current/reference/sql/system-tables/) and [26.x release notes](https://docs.dremio.com/current/release-notes/version-260-release/).
- Cloud [architecture](https://docs.dremio.com/dremio-cloud/about/architecture/) and [engines](https://docs.dremio.com/dremio-cloud/admin/engines/).
- The [documentation index](https://docs.dremio.com/llms.txt) describes auto-ingestion. The full auto-ingestion page wasn't checked.

### ClickHouse

The open-source release checked is **26.11**. Guides may also cover other versions or ClickHouse Cloud.

- [Introduction](https://clickhouse.com/docs/get-started/about/intro), [2026 changelog](https://clickhouse.com/docs/resources/changelogs/oss/2026), [join guidance](https://clickhouse.com/docs/concepts/best-practices/minimize-optimize-joins), [incremental materialized views](https://clickhouse.com/docs/concepts/features/materialized-views/incremental-materialized-view) and [asynchronous inserts](https://clickhouse.com/docs/concepts/features/operations/insert/asyncinserts).
- [Kafka engine](https://clickhouse.com/docs/reference/engines/table-engines/integrations/kafka), [data lakes](https://clickhouse.com/docs/guides/use-cases/data-warehousing/index), [Iceberg support](https://clickhouse.com/docs/guides/use-cases/data-warehousing/iceberg-feature-support), [shards and replicas](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/shards) and [system functions](https://clickhouse.com/docs/reference/functions/regular-functions/other-functions).
- The [guide index](https://clickhouse.com/docs/_llms/en/databases/guides.txt) says that shards aren't rebalanced automatically. The full rebalancing guide wasn't checked.
- Cloud [automatic scaling](https://clickhouse.com/docs/products/cloud/features/autoscaling/overview) and [idling](https://clickhouse.com/docs/products/cloud/features/autoscaling/idling).

## Self-check questions

1. Does a version that looks like `484` prove that your server runs unmodified open-source Trino? What else would you check?
2. Why shouldn't you assume that SEP 2026.6.1 supports a setting that was new in Trino 484?
3. Someone says that they use "Presto". What do you need to find out, and why can't you compare version numbers 484 and 0.300?
4. Can you use Trino's connectors, server settings or fault-tolerant execution in Athena engine version 3?
5. Your dashboard starts 20 queries per second, and each spends 1.5 seconds in the system on average. How many queries are in the system on average? Is that a safe concurrency limit?
6. Why does Iceberg version 3 fail the shared-table requirement in Example 6?
7. What do you need to test before saying that one option is better for a long batch job?
8. If the Trino docs require Java 25.0.1 but the server starts on 25, which version should you use?

> [!success]- Answers
> 1. No. A custom build can report the same version. Check the running image digest, its build records, the chart, added plugins and all server versions. Use at least two separate signs.
> 2. SEP 2026.6.1 says that it is powered by Trino 483. SEP can also change features or include later fixes. Check its exact docs and release notes, and ask Starburst if support isn't clear.
> 3. Ask whether they mean PrestoDB or an old name for Trino. Find the exact version and, for PrestoDB, the worker type. Trino and PrestoDB now have separate release lines, so their numbers don't show which is newer.
> 4. No. Athena doesn't support Trino connectors or Trino's fault-tolerant execution, and you don't manage its servers. Some query and storage ideas still apply if the Athena docs confirm them.
> 5. `20 × 1.5 = 30` queries on average. It isn't automatically a safe limit. Refreshes can create a larger peak, and each query needs different resources. Test your real peak, queueing and worker use.
> 6. Trino needs version 3 for the planned `VARIANT` column, while Athena says it creates and works only with version 2 tables. Use a version 2 design with types that both support, or a separate version 3 table. Version 2 still needs compatibility tests.
> 7. Test the required sources and writes, full data volume, limits, queueing, worker and coordinator failures, exchange or shuffle storage, workflow reruns and total cost. Check for partial or duplicate writes. Give each option the same test and tuning effort.
> 8. Follow the Trino documentation: use Java 25.0.1 or a later Java 25 patch, preferably the newest. The startup check accepts 25, but that doesn't make it a documented choice.

**Next:** [[Trino/_landing]]
