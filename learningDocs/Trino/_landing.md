#trino

# Trino

> [!abstract] What you will learn
> - How Trino runs a query, and why the coordinator, workers, splits and exchanges decide what hardware helps.
> - How memory, the JVM and spill fit together, and how to tell a query memory error from an `OutOfMemoryError` and from `OOMKilled`.
> - How to choose and size AWS hardware, deploy Trino on EKS with Helm, and scale, upgrade and use fault-tolerant execution without surprises.
> - How to read a query plan and fix slow queries by reading less, moving less and keeping less in memory.
> - How object storage, file formats, caching and table formats (Iceberg, Delta Lake, Hive, Hudi) affect speed, cost and risk.
> - What each relational, warehouse, streaming, search and NoSQL connector does to its source system, and how to limit that load.
> - How authentication, TLS, authorization, secrets and AWS permissions fit together, and where the defaults leave gaps.
> - How to collect evidence and troubleshoot an incident, and how Trino differs from its neighbours.

This set is for someone who supports Trino on AWS EKS (Elastic Kubernetes Service, AWS's managed Kubernetes). It is informational. It has no demos, and nothing in it was run. It focuses on hardware, hosting and optimization, because those decide most of what goes right or wrong in production. It is written for open-source Trino, because the distribution you run may not be known in advance.

## Versions

| Component | Version | Verified |
|---|---|---|
| Trino | 484 | 2026-12-01 |
| Trino Helm chart | 1.45.0 | 2026-12-01 |
| Trino Gateway | 22 | 2026-12-01 |

AWS and other product facts are dated where they are used. A different version or distribution, such as Starburst, can behave differently. Check what you run with `SELECT version()` and with the image and Helm release, as file 15 explains. File 15 also says not to identify Starburst Enterprise from the `version()` result alone: use the image and the vendor's release notes, or ask the vendor. See [[15 - Trino and Its Neighbours]].

## How these notes treat the documentation and the code

- The main text follows the official Trino documentation, and the official Trino Gateway documentation for the Gateway.
- Code at the pinned versions is used where the documentation says nothing.
- Other products use their own official documentation. Helm chart facts come from the chart's templates and values, not from its comments.
- Where the documentation and the code differ and the notes cover the difference, it is logged in the section "Where documentation and code differ in 484" of the file it affects. Warnings appear beside many of the risky ones. Not every difference is logged, so this is not a complete list.
- Examples and plans are illustrative. Nothing was run.
- Advice carries one of two labels:
  - **Documented** means the advice comes from an official page that the file cites.
  - **Rule of thumb** means the advice is a working guideline, not a documented rule. The file says why it is reasonable and how to test it on your own workload.

## Files

★ marks the centrepiece files. They cover hardware, hosting and optimization, and they are where most of the reading time should go.

| File | What it covers |
|---|---|
| [[01 - How Trino Works]] | The coordinator, workers, plans, stages, tasks, splits and exchanges, and which resource limits each part of a query. |
| [[02 - Memory, the JVM and Spill]] | The heap, the memory pool, query memory limits, the three kinds of memory failure, and spill. |
| ★ [[03 - Hardware and Sizing on AWS]] | How to find the bottleneck and size CPU, memory, network and disk on AWS instances. |
| ★ [[04 - Deploying Trino on EKS]] | The Helm chart, its defaults, node and zone layout, S3 access with Pod Identity, and the load balancer. |
| ★ [[05 - Scaling, Upgrades and Fault Tolerance]] | Scaling out and in, graceful shutdown, version upgrades, Spot capacity and fault-tolerant execution. |
| ★ [[06 - Query Optimization]] | Reading plans, statistics, join types, dynamic filtering, skew and session-level tests. |
| [[07 - Workload Management and Multiple Clusters]] | Resource groups, query limits, using more than one cluster, and Trino Gateway routing. |
| ★ [[08 - Object Storage, File Formats and Caching]] | S3 requests and layout, Parquet and file skipping, small files, metastore caching and the disk cache. |
| ★ [[09 - Table Formats]] | Iceberg, Delta Lake, Hive, Hudi and Lakehouse behaviour, compaction and the maintenance operations that delete files. |
| [[10 - Relational and Warehouse Connectors]] | JDBC and BigQuery connectors, pushdown, splits, statistics and how to protect the source database. |
| [[11 - Streaming, Search and NoSQL Connectors]] | Kafka, Elasticsearch, OpenSearch, Cassandra and MongoDB: how each splits work and how to limit load. |
| [[12 - Authentication and TLS]] | TLS, ending TLS at the load balancer, authentication types, OAuth and Trino Gateway. |
| [[13 - Authorization, Secrets and AWS Permissions]] | Access control rules, OPA, the shared AWS role, and keeping secrets out of Helm values. |
| [[14 - Monitoring and Troubleshooting]] | Saving evidence, finding where a query waits, metrics, query history and the Gateway health check. |
| [[15 - Trino and Its Neighbours]] | How Trino differs from PrestoDB, Starburst, Athena, Spark SQL, Dremio and ClickHouse, and how to find out what you run. |

## Reading paths

**Starting from zero**
1. [[01 - How Trino Works]]
2. [[02 - Memory, the JVM and Spill]]
3. [[03 - Hardware and Sizing on AWS]]
4. [[04 - Deploying Trino on EKS]]
5. [[06 - Query Optimization]]
6. [[14 - Monitoring and Troubleshooting]]

**Sizing or choosing hardware**
1. [[01 - How Trino Works]]
2. [[02 - Memory, the JVM and Spill]]
3. [[03 - Hardware and Sizing on AWS]]
4. [[08 - Object Storage, File Formats and Caching]]
5. [[04 - Deploying Trino on EKS]]

**Deploying or upgrading on EKS**
1. [[04 - Deploying Trino on EKS]]
2. [[05 - Scaling, Upgrades and Fault Tolerance]]
3. [[12 - Authentication and TLS]]
4. [[13 - Authorization, Secrets and AWS Permissions]]
5. [[07 - Workload Management and Multiple Clusters]]
6. [[14 - Monitoring and Troubleshooting]]

**A slow query**
1. [[06 - Query Optimization]]
2. [[08 - Object Storage, File Formats and Caching]]
3. [[09 - Table Formats]]
4. [[02 - Memory, the JVM and Spill]]
5. [[07 - Workload Management and Multiple Clusters]]
6. [[14 - Monitoring and Troubleshooting]]

**An incident**
1. [[14 - Monitoring and Troubleshooting]]
2. [[02 - Memory, the JVM and Spill]]
3. [[05 - Scaling, Upgrades and Fault Tolerance]]
4. [[07 - Workload Management and Multiple Clusters]]
5. [[04 - Deploying Trino on EKS]]

**A security review**
1. [[12 - Authentication and TLS]]
2. [[13 - Authorization, Secrets and AWS Permissions]]
3. [[04 - Deploying Trino on EKS]]
4. [[09 - Table Formats]]
5. [[14 - Monitoring and Troubleshooting]]

**Adding a data source**
1. [[01 - How Trino Works]]
2. [[10 - Relational and Warehouse Connectors]]
3. [[11 - Streaming, Search and NoSQL Connectors]]
4. [[09 - Table Formats]]
5. [[07 - Workload Management and Multiple Clusters]]
6. [[13 - Authorization, Secrets and AWS Permissions]]

## Ready to move on

- [ ] I can explain what the coordinator, workers, stages, tasks and splits do, and why a query fails when it loses a task.
- [ ] I can tell a query memory error, a Java `OutOfMemoryError` and a container `OOMKilled` apart.
- [ ] I can work from the bottleneck to an AWS instance choice, and compare cost per finished work, not per hour.
- [ ] I can describe what the Helm chart creates and which of its defaults I must change.
- [ ] I can explain why a version upgrade in place is an outage and what graceful shutdown waits for.
- [ ] I can compare estimated and actual rows in a plan and name the usual fixes.
- [ ] I can explain how small files and data layout affect S3 reads.
- [ ] I can state which table maintenance operations delete files for good and what to check before running them.
- [ ] I can explain why resource groups do not protect a source database, and what does.
- [ ] I can explain the difference between authentication and authorization, and name the gaps in the defaults.
- [ ] I can save evidence before a restart and find where a query is waiting.
- [ ] I can find out which version and distribution I am running.

**Next:** [[01 - How Trino Works]]
