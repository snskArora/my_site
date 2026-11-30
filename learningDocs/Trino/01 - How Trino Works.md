#trino #architecture

# How Trino Works

> [!abstract] What you will learn
> - What a Trino cluster is made of: coordinator, workers, catalogs and connectors.
> - The steps from SQL text to results, and the query states you see on the way.
> - The exact meaning of plan, fragment, stage, task, split, pipeline, driver, operator and page.
> - How exchanges move data between workers, and why they often decide query speed.
> - How splits and tasks are placed on workers, and what happens when workers join or leave.
> - How Trino shares CPU between queries, including why machines with the same vCPU count can get different defaults.
> - Which component needs CPU, memory, network or disk, so you know what to size.

This file defines the words that the rest of the set uses. Everything here describes open-source Trino 484. Unless a section says otherwise, it describes the default execution mode, where `retry-policy` is `NONE`. Fault-tolerant execution changes some of these rules and is covered in [[05 - Scaling, Upgrades and Fault Tolerance]].

## Summary

- Trino is a **query engine**. It runs SQL (Structured Query Language) over data that lives in other systems. It does not store your tables.
- One **coordinator** plans queries, schedules work and serves clients. **Workers** read data, process it in memory and pass intermediate results to each other.
- The coordinator turns SQL into a **plan**, cuts the plan into **fragments**, and runs each fragment as a **stage**. A stage is made of **tasks** on workers. Tasks run **drivers**, which push **pages** of data through **operators**.
- **Splits** are the units of input from a data source. They set how much scan work can run in parallel. **Exchanges** move pages between stages over the network.
- Scans can use newly joined workers quickly. A stage that hashes data across workers gets its workers when it is scheduled, so a new worker does not join that stage later.
- In the default mode, a query fails if it loses a task that it still needs. Trino does not move that task to another worker.
- The coordinator needs responsive CPU, enough heap and reliable connectivity. Workers need a balance of CPU, memory, network and storage throughput. Adding hardware helps only if it adds more of the resource that is running out.

## Cluster components

```mermaid
flowchart LR
  client["Client: CLI, JDBC driver or BI tool"] -->|"SQL over HTTP or HTTPS"| coord["Coordinator"]
  coord -->|"tasks and splits"| w1["Worker 1"]
  coord -->|"tasks and splits"| w2["Worker 2"]
  w1 <-->|"exchange: pages"| w2
  w1 -->|"final result pages"| coord
  coord -->|"metadata and split lists"| src["Data sources"]
  w1 -->|"read and write data"| src
  w2 -->|"read and write data"| src
```

The diagram shows the direct client protocol. [Results to the client](#results-to-the-client) describes the other option.

| Term | Meaning |
|---|---|
| **Cluster** | One coordinator plus zero or more workers. |
| **Node** (Trino node) | One running Trino server. Each is one Java process in one JVM (Java Virtual Machine, the program that runs Java code). In these files, "node" alone can also mean a Kubernetes node, so the text says "worker", "coordinator" or "Kubernetes node" where it matters. |
| **Coordinator** | The server that clients connect to. It parses and plans SQL, schedules work, tracks the cluster and returns results. |
| **Worker** | A server that runs tasks: it reads from sources, processes data and exchanges it with other workers. |
| **Data source** | The system that holds the data, such as a data lake on S3 (Amazon's object storage service) or a PostgreSQL database. |
| **Connector** | The code that adapts Trino to one kind of data source. It is similar to a database driver. |
| **Plugin** | A package that adds features to Trino. Connectors are delivered as plugins, and so are other extensions. |
| **Catalog** | A named configuration of a connector: which connector to use, where the source is, and how to access it. Several catalogs can use the same connector. |
| **Schema** | A group of tables and other objects inside a catalog. |
| **Table** | Rows organized into named, typed columns. Its full name is `catalog.schema.table`. |

Trino's built-in discovery and its internal communication run over the same HTTP (Hypertext Transfer Protocol, the web's request protocol) server that clients use. HTTPS is HTTP protected by encryption. Securing both kinds of traffic is covered in [[12 - Authentication and TLS]].

### Catalog files

With the default `catalog.management=static`, each server reads its catalog files at startup only. The file name becomes the catalog name, so `etc/catalog/lake.properties` creates the catalog `lake`. Changing a file therefore needs a restart. The `dynamic` value adds `CREATE CATALOG` and `DROP CATALOG`. The documentation calls it experimental and warns that the full `CREATE CATALOG` statement, including credentials, is logged and visible in the Web UI. It also warns that some connectors, including all the ones that read from S3, do not release all their resources when a catalog is dropped.

Catalogs are described further in [[04 - Deploying Trino on EKS]] (how they are deployed) and in the connector files: [[09 - Table Formats]], [[10 - Relational and Warehouse Connectors]] and [[11 - Streaming, Search and NoSQL Connectors]].

### How workers join the cluster

Trino 484 uses its own announcement system by default (`discovery.type=ANNOUNCE`). These intervals are fixed in the code:

1. A worker sends its address to each `discovery.uri` at startup and then waits 5 seconds between announcements.
2. The coordinator starts a check of its known nodes every 5 seconds. It calls `/v1/info` on each one to get its state, version and environment name.
3. Only a node in the `ACTIVE` state can be chosen for new work.
4. A node whose environment name or Trino version differs from the coordinator's becomes `INVALID`. It is hidden from the cluster, and the coordinator logs a mismatch warning.
5. If a check fails, the node stops being `ACTIVE`. It becomes `GONE` if the connection could not be made, and usually `INACTIVE` for other failures.
6. Once a node has stopped announcing itself, its announcement expires after 30 seconds. The coordinator drops the node once it has also gone 30 seconds without seeing that announcement. Removal can therefore take about a minute, but a failed check stops new work earlier.

Step 4 matters in upgrades. **A cluster cannot run mixed Trino versions.** During a rolling update, workers whose version differs from the coordinator's cannot be used. See [[05 - Scaling, Upgrades and Fault Tolerance]].

The `DRAINING`, `DRAINED` and `SHUTTING_DOWN` states are part of controlled shutdown, which that file also covers.

> [!info] Older failure-detector settings
> In 484, the `failure-detector.*` settings are only loaded when `discovery.type=AIRLIFT_DISCOVERY`. They do not tune the default announcement system. Airlift is the Java server library that Trino is built on.

## From SQL to results

```mermaid
flowchart TD
  sql["SQL statement"] --> queue["Accept and queue the query"]
  queue --> wait["Wait for enough workers"]
  wait --> analyze["Analyze and plan"]
  analyze --> optimize["Optimize the plan"]
  optimize --> fragment["Cut the plan into fragments"]
  fragment --> schedule["Schedule stages, tasks and splits"]
  schedule --> execute["Workers run drivers and exchange pages"]
  execute --> result["Return results to the client"]
```

This is a simplified view. Some steps overlap: for example, workers can run early splits while the coordinator is still listing later ones.

1. **Submit.** The client sends SQL text to the coordinator. Resource groups (rules that limit and queue queries) decide when the query may start. See [[07 - Workload Management and Multiple Clusters]].
2. **Wait for workers.** Trino checks that enough workers are active. `query-manager.required-workers` sets the minimum.
3. **Analyze.** The coordinator parses the SQL and checks it. It resolves table names, columns, types and permissions, using metadata (data that describes tables) from the connectors.
4. **Plan and optimize.** The coordinator builds a tree of plan nodes and improves it. It can push filters and other work down to the source, reorder joins and choose how to distribute them. The cost-based optimizer uses table statistics to compare some choices. See [[06 - Query Optimization]].
5. **Fragment.** The plan is cut wherever data must move between tasks.
6. **Schedule.** The coordinator creates tasks for the stages, gets splits from connectors and assigns them to workers.
7. **Execute.** Tasks read data, process it and stream pages to other tasks.
8. **Return.** The client fetches the results and the query finishes.

### Statement versus query

A **statement** is the SQL text. A **query** is everything Trino creates to run it: its ID, configuration, plan, stages, tasks and splits. Running the same statement twice creates two queries.

### Query states

| State | Meaning | Where to look if it stays there |
|---|---|---|
| `QUEUED` | Accepted and waiting to run. | Resource group limits: [[07 - Workload Management and Multiple Clusters]]. |
| `WAITING_FOR_RESOURCES` | Waiting for required resources. In the normal dispatch path, this is where Trino waits for the minimum number of workers. | Worker pods, node registration and version mismatches. |
| `DISPATCHING` | Being handed over for execution. | Normally short. Check the coordinator's health. |
| `PLANNING` | Being planned. | Slow metadata or statistics calls, a complex query, or an overloaded coordinator. |
| `STARTING` | Execution is starting. | Coordinator load, split listing and task creation. |
| `RUNNING` | At least one task has started running. | Stages, tasks and the resource that is limiting them. |
| `BLOCKED` | Waiting for resources, such as buffer space, memory or splits. | Memory, splits, disk or network limits, skew, too few workers, a costly later stage, or a slow client. |
| `FINISHING` | Finishing up, such as committing a write. | The metastore (the service that stores table metadata), the table format's commit, or the client still reading results. |
| `FINISHED` | Done, and all output has been consumed. | Nothing to fix. |
| `FAILED` | Failed. This includes cancelled queries. | The error code first, then the failed task and its worker. |

The Web UI (the browser interface served by the coordinator) documentation lists these states, except `WAITING_FOR_RESOURCES` and `DISPATCHING`. Those two come from the code. The documentation says that `BLOCKED` is normal, but should be investigated if it lasts. The code treats it differently: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

## The execution hierarchy

| Term | Definition | Where it exists |
|---|---|---|
| **Plan** | A tree of **plan nodes**, the logical steps needed to answer the query, such as a scan, join or aggregation. | Coordinator |
| **Fragment** | A part of the distributed plan that can run without a remote exchange inside it. | Coordinator. A copy of the fragment is sent with its tasks. |
| **Stage** | The execution of one fragment. The coordinator tracks it. The stage itself does not run on a worker. | Coordinator |
| **Task** | One worker's share of a stage. In the default mode, a stage has at most one task on each server it uses. | Usually workers. Some tasks run on the coordinator. |
| **Pipeline** | A chain of operators inside a task. A task can have several, connected by local exchanges or shared structures such as a join's hash table. | Inside a task |
| **Driver** | One running copy of a pipeline. Drivers are the lowest level of parallelism. | Inside a pipeline |
| **Operator** | One processing step in a driver, such as scan, filter, join or aggregation. | Inside a driver |
| **Split** | A description of one section of source data that a task can process. It describes the data but does not contain the rows. | Created through the connector on the coordinator, then assigned to a task |
| **Page** | A batch of rows stored by column. Operators pass data to each other in pages. | Memory, or encoded for transfer between tasks |
| **Block** | The values of one column inside a page. | Inside a page |

```mermaid
flowchart TD
  q["Query"] --> s["Stage: runs one fragment"]
  s --> t1["Task on worker 1"]
  s --> t2["Task on worker 2"]
  t1 --> p1["Pipeline"]
  p1 --> d1["Driver A: scan, filter, partial aggregation"]
  p1 --> d2["Driver B: scan, filter, partial aggregation"]
  sp1["Split 1"] -.-> d1
  sp2["Split 2"] -.-> d2
```

Five details avoid common confusion:

- **A plan node is not exactly an operator.** One plan node can become several operators, and several plan nodes can be combined into one. `EXPLAIN` mostly shows plan nodes. Combined names such as `ScanFilterProject` show a scan, filter and projection (choosing or calculating columns) that run together.
- **A scan usually runs one driver per split.** This applies to pipelines that read source splits. Other pipelines have a driver count set when the task is planned, often based on `task.concurrency`.
- **The word "split" is overloaded.** Trino's split counters count units of driver work. These include drivers that do not read source splits. A task can therefore report splits even if it reads no table.
- **A split is not always a file.** A connector may divide a large file into several splits. For another source, a whole table might be one split. File and split sizes are covered in [[08 - Object Storage, File Formats and Caching]].
- **Pages have a size target, not one fixed size.** The common page builder uses a default limit of 1 MiB, but operators and connectors can produce other sizes. A MiB (mebibyte) is 1,048,576 bytes.

### Fragment types

The label after the fragment number in `EXPLAIN` tells you how the fragment's work is distributed:

| Label | Where the work runs |
|---|---|
| `SOURCE` | On workers that are assigned source splits. |
| `HASH` | On a set of workers. Each worker handles a share of the rows, chosen by a hash of the key columns. A **hash** is a number calculated from a value, so equal values always go to the same place. |
| `ROUND_ROBIN` | On a set of workers that take turns receiving data. |
| `BROADCAST` | On a fixed number of nodes, with the input data broadcast to all of them. `Output partitioning` can also be `BROADCAST`, where each consumer task gets a full copy of the output. |
| `SINGLE` | In one task, on one server. That is not necessarily the coordinator. |
| `COORDINATOR_ONLY` | On the coordinator. Not listed in the `EXPLAIN` documentation, but present in the code. |

A connector can also provide its own partitioning, for example for bucketed tables. That label starts with the catalog's identity instead of one of these names. Writer stages can add `(scale writers)`.

A fragment has two separate properties: the label above says how its work is distributed, while `Output partitioning` says how it sends its output to the next stage. A `SOURCE` fragment can therefore have `HASH` output partitioning.

### Leaf, intermediate and root stages

- A **leaf stage** has no child stage feeding it. It usually scans tables.
- An **intermediate stage** reads pages from other stages. Joins and final aggregations are common examples.
- The **root stage** produces the query's final output. It is normally fragment 0.

A stage can do both kinds of input. In a broadcast join, a stage may scan one table and receive the other through an exchange. It reads source splits but is not a leaf stage.

## Exchanges

An **exchange** moves pages between parts of a query.

| Kind | Moves data between | Main cost |
|---|---|---|
| **Remote exchange** | Tasks in different stages, often on different workers | Network, CPU to encode and decode pages, and buffer memory |
| **Local exchange** | Drivers inside one task | CPU and memory, but no network |

In a distributed plan, a remote exchange marks the boundary between fragments. The consumer side shows up as `RemoteSource`, or `RemoteMerge` if it keeps sorted order. In the default mode, the consumer task **pulls** pages over HTTP from the producer task's **output buffer**.

Three remote patterns matter most:

| Pattern | What happens | Common use |
|---|---|---|
| **Gather** | All data goes to one task. | Final results and some global operations |
| **Repartition** | Each row goes to one of several tasks, often chosen by a hash of its key. | Partitioned joins and final `GROUP BY` |
| **Replicate** (broadcast) | Each consumer task gets a full copy. | A small join input, called the **build side** |

A join's **build side** is loaded into a lookup structure in memory. Its **probe side** is then read and matched against that structure. [[06 - Query Optimization]] explains how Trino chooses the sides and the distribution.

### Backpressure

Buffers have limited size. If a consumer is slow, its producer's output buffer fills up and the producer has to wait. That wait can spread back to the table scan. This is called **backpressure**. It limits how much data builds up between stages, but it also means that **a blocked stage may only be showing a problem somewhere else**. A slow stage, a skewed task (one that gets far more data than the others) or a slow client can be the cause.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `exchange.max-buffer-size` | `32MB` per exchange client (the part of an operator's input that fetches pages) | **Documented:** larger clusters may get better network throughput from a larger buffer. Change it only if you have measured waiting on exchange input while the network still has room. | Less memory for other work. Many exchanges can run at once. |
| `exchange.client-threads` | `25` | **Documented:** large or highly concurrent clusters may need more. | More context switching (the CPU moving between threads) and more memory use. |
| `exchange.max-response-size` | `16MB` | **Documented:** a higher value may help on high-latency networks. A lower value may reduce skew on large clusters. | A large response can fill the buffer with data from only a few tasks. |
| `exchange.compression-codec` | `NONE`. `LZ4` with fault-tolerant execution. | **Rule of thumb:** test `LZ4` (a fast compression method) if the network is saturated and the CPUs have room, because compression trades CPU for fewer bytes. Compare query time, CPU and network use on the same queries. | It slows queries down when CPU is already the limit. |
| `sink.max-buffer-size` | `32MB` per task output buffer | **Documented:** raising it may help with high network latency or many nodes. | More memory held by each task. |
| `sink.max-broadcast-buffer-size` | `200MB` | **Documented:** if it is too small, it can stop a broadcast join's probe-side tasks from scaling to new nodes. Change it only when broadcast output is the measured limit. | More memory for broadcast buffers. |

Fault-tolerant execution changes the `exchange.compression-codec` default to `LZ4`. The code does this only with `TASK` retries: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). In that mode, tasks exchange data through external storage. [[05 - Scaling, Upgrades and Fault Tolerance]] covers the settings for that mode.

## Scheduling

There are three separate scheduling decisions:

1. **When does a stage start?** The execution policy decides this.
2. **Which workers do the stage's work?** The node scheduler and the stage type decide this.
3. **Which drivers get CPU time?** The task executor on each worker decides this.

### When stages start

The default `query.execution-policy` is `phased`. It takes dependencies between stages into account. For example, it can wait for a join's build side before it starts a probe-side stage whose output cannot be used yet. It can still run several source stages at once. `all-at-once` starts every stage together. **Documented:** it can use more resources at the beginning, but it usually increases overall query time. Keep `phased` unless you have tested your workload.

Stages are not strict one-after-another steps. Many stages run at the same time, with pages streaming between them. Operators such as a full sort may need all of their input before they produce any output. They are called **blocking operators**. Some streaming aggregations can produce output earlier.

### How scan work is placed

For each batch of source splits, the default `uniform` scheduler does the following:

1. It finds the workers that can take the split. Remotely accessible splits, such as files on S3, can usually run on any worker. Some sources require specific workers.
2. If the split has a preferred location, it prefers those workers. A connector can provide an **affinity key**, which steers the same data towards the same workers. This helps the local file cache. **Documented:** for cached files, if the preferred workers are too busy, the split and its caching move to a less busy worker. The scheduler code waits instead: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Caching is covered in [[08 - Object Storage, File Formats and Caching]].
3. Without a preference, it looks at up to `node-scheduler.min-candidates` randomly chosen workers.
4. It picks a worker with room for the split. By default, it balances the **queued split weight for that stage**. It does not measure a worker's actual CPU, memory or network use.
5. If none of the workers it can use has room, the split waits.

A **split weight** lets a connector say that a small split is less work than a standard one. The split limits use these weights, so the number of actual splits can be higher than the setting.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `node-scheduler.max-splits-per-node` | `256` standard-weight splits | **Documented:** consider a higher value when large batches of queries arrive, or when a connector creates many short splits without giving them weights. | More memory use and less balanced work. |
| `node-scheduler.min-pending-splits-per-task` | `16` standard-weight splits | **Documented:** raise it for the same reasons, when tasks run out of splits while the coordinator still has more. | More memory use and less balanced work. It cannot be higher than either of the other two limits. |
| `node-scheduler.max-adjusted-pending-splits-per-task` | `2000` standard-weight splits | **Documented:** this caps the automatically adjusted queue. Change it only if fast workers keep running out of queued splits. | Larger queues. It applies only to the `uniform` policy. |
| `node-scheduler.min-candidates` | `10` | **Documented:** a value that is too low can leave the work unbalanced. Test a higher value if placement is uneven. | A higher value uses more coordinator CPU and can add latency. |
| `node-scheduler.include-coordinator` | `true` in Trino, `false` in Helm chart 1.45.0 | **Documented:** use `false` on larger clusters so that query work doesn't compete with coordination. **Rule of thumb:** use `false` on every multi-node production cluster, because the coordinator is shared by all queries. To test it, compare query time and coordinator CPU and GC (garbage collection, where the JVM frees unused memory) under normal load. | With `true`, query work can slow down or destabilize the whole cluster. With `false`, you need at least one worker to run distributed work. |

Helm is a packaging tool for Kubernetes, and its packages are called charts. Even with `false`, some operations must run on the coordinator. The setting stops ordinary split and task placement there. It doesn't make the coordinator idle.

### How hash stages are placed

When a hash stage with only remote inputs is scheduled, Trino picks a random set of eligible servers, up to the stage's partition count. Each one gets one task. This has three effects:

- **The partition count limits how many workers are used.** The default `query.max-hash-partition-count` is `100`, so such a stage uses at most 100 workers even in a larger cluster. Its scans can still use more.
- **Small queries may use fewer workers.** On larger clusters, the optimizer can lower the count if it has good enough statistics. The normal minimum for reads is `query.min-hash-partition-count`, which is `4`. It skips this step in several cases, such as when statistics are missing or when there's little to gain. By default it also skips it for writes. `Input partition count` and `Output partition count` in the plan show a count that was set this way. If they're missing, the optimizer didn't set one.
- **Workers don't join later.** A worker that joins after the stage is scheduled gets none of that stage's work.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `query.max-hash-partition-count` | `100` | **Rule of thumb:** consider a higher value on clusters with more than 100 workers, if large joins or aggregations are limited by memory or CPU on the workers they use. The default stops those stages from using the rest. Test it per session first with `max_hash_partition_count`. Compare time, peak memory and network use. | More tasks, network connections and coordinator work. Smaller queries may gain nothing. |
| `query.min-hash-partition-count` | `4` | **Rule of thumb:** raise it if plans show that too few partitions are limiting important queries, because it sets a floor for the optimizer's choice. Test it per session with `min_hash_partition_count`. | Small queries use more workers and network connections. |

### What happens when the cluster grows

| Work | Can a newly joined worker help? |
|---|---|
| New queries | Yes, once the worker is `ACTIVE` and the scheduler has refreshed its node list. The uniform scheduler keeps that list for up to 5 seconds. |
| A leaf scan with splits that still need a worker | Usually, unless those splits are tied to particular workers. |
| A scan that also receives data from another stage, as in a broadcast join | Sometimes. If split placement is blocked while a child stage's task is also blocked on a full output buffer, Trino fixes the worker list to avoid a deadlock (two sides waiting for each other forever). |
| A hash stage that has already been scheduled | No. |
| Splits that were already assigned | No. They are not moved to the new worker. |

This is why adding workers often helps the next queries more than the ones already running. Writer stages can also add tasks as they run. Autoscaling is covered in [[05 - Scaling, Upgrades and Fault Tolerance]], and writer scaling in [[06 - Query Optimization]].

### How workers share CPU

In Trino 484, the **thread-per-driver executor** is on by default. A **thread** is a sequence of instructions that the operating system can run on a CPU. Here is how the executor works:

- Each running driver has its own thread. A limited number of **slots**, set by `task.max-worker-threads`, decides how many of these threads can process data at once.
- A driver gets up to about 1 second of processing at a time. It can then be asked to give up its slot so that other work can run. This is a target, not a hard stop: some operations take longer to respond.
- A driver that has to wait for data, memory or buffer space gives up its slot. A thread can still hold its slot while it waits for something that Trino doesn't track, such as a blocking read inside a connector.
- The scheduler shares processing time fairly between tasks. Query priority and fairness between teams are separate features, covered in [[07 - Workload Management and Multiple Clusters]].

Slots limit how many drivers run, but they don't reserve CPU cores. The JVM also needs CPU for garbage collection, compiling code, network requests and other threads.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `task.max-worker-threads` | 2 × the node's CPUs | **Documented:** try a higher value if all the threads are busy but CPU use is low. | More heap use and context switching. A higher value does not help when CPU is already full. |
| `task.min-drivers` | 2 × `task.max-worker-threads` | **Documented:** a lower value may help new tasks respond sooner. A higher value may increase resource use. | Too low can leave resources idle. Too high uses more memory. |
| `task.min-drivers-per-task` | `3` | **Rule of thumb:** keep the default. It guarantees each task some leaf drivers while it has source splits to process, even past the `task.min-drivers` target. Test any change with your normal number of concurrent queries, because the guarantee applies to every task. | A higher value lets many tasks start too much work at once. |
| `task.concurrency` | The node's physical CPU count, from 2 to 32. The default is `8` in fault-tolerant execution mode. | **Documented:** use lower values for many concurrent queries and higher values for only a few. | Higher values can increase memory use and context switching. The value must be a power of two. |

`task.min-drivers` is a **worker-wide target for running source drivers**. It is not a limit on all drivers. Non-leaf drivers do not wait behind this target, so a worker can have more drivers than the target suggests.

> [!warning] The same vCPU count can give a different default on different instance types
> A **vCPU** (virtual CPU) is a processor as the operating system sees it. The documented default for `task.concurrency` is based on physical CPUs, not vCPUs. On x86 instance types with two hardware threads per core, two vCPUs share one physical core. AWS Graviton (Arm) types have one thread per core. With 16 vCPUs, the default is therefore `8` on an x86 machine with two threads per core and `16` on a Graviton machine. Some x86 types, such as AMD-based r7a and r8a, have one thread per core, so their default at 16 vCPUs is also `16`. This is a difference in configuration. It does not tell you which is faster. Set the value explicitly when you compare machine types. Hardware is compared in [[03 - Hardware and Sizing on AWS]].

**Code behaviour:** the code also rounds `task.concurrency` up to a power of two, and a Kubernetes CPU limit that lowers the JVM's processor count lowers the `task.concurrency` and thread defaults. The documentation doesn't mention either. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Because the coordinator and workers can calculate different defaults, **Rule of thumb:** set `task.concurrency` explicitly to the same value on all servers when their CPU sizes differ. The source code notes that different settings on the coordinator and workers can cause errors if only one side uses a value of 1. The minimum of 2 exists to avoid that. To test a value, check the startup configuration on every server and compare representative queries.

## Results to the client

Clients fetch results with a series of HTTP requests. Each response gives the address for the next request. Trino has two ways to deliver the results:

| Protocol | Path for result data | Effect on the cluster |
|---|---|---|
| **Direct** (used when spooling isn't configured, or the client doesn't ask for it) | Workers → coordinator → client | Needs no extra setup, but large results use more coordinator CPU and network. A slow client can hold back the query. |
| **Spooling** | Coordinator and workers → object storage → client | The coordinator mainly sends the locations of the stored results. Large results can be transferred in parallel. It needs object storage, configuration and a client that supports it. If the client doesn't support it, or the query wouldn't benefit, Trino uses the direct protocol. |

**Spooling** means writing the results to storage so that the client can collect them from there. It is separate from **spill**, which moves intermediate data from memory to disk ([[02 - Memory, the JVM and Spill]]). It is also separate from the **exchange manager**, which stores exchange data for fault-tolerant execution ([[05 - Scaling, Upgrades and Fault Tolerance]]).

`protocol.spooling.enabled` is `true` by default. Spooling also needs a shared secret key and a storage configuration. The code's default is `false`, so set the property to `true` yourself, as the documentation's minimal example does. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Clients need network access to the storage location. By default, spooling on S3 also encrypts each part of the results using SSE-C (server-side encryption with a key supplied by the caller). If the bucket doesn't allow SSE-C, writes fail.

The client must also keep reading its results or checking the query's progress. The default `query.client.timeout` is `5m`. If the client stops contacting the coordinator for that long, Trino can treat the query as abandoned and end it.

## What each component needs

### Coordinator

| Resource | What uses it | Sign that it may be short |
|---|---|---|
| **CPU** | Parsing, planning, scheduling splits, tracking tasks, encryption and direct results | Slow planning and scheduling across many queries while workers have spare CPU |
| **Memory** | Plans, metadata, split queues, task information, query history and result buffers | High heap use, long GC pauses or coordinator restarts |
| **Network** | Status traffic, metadata calls, direct results and (with HTTPS) encrypted connections | Slow direct results or communication errors with many workers |
| **Disk** | Mainly logs and Trino's data directory. Ordinary query data does not need a large coordinator disk. | Disk-full errors or very slow logging |

Coordinator load depends on more than query count. Complex plans, many stages and tasks, lots of small splits, metadata-heavy queries and large direct results all add to it. A coordinator can be overloaded while the workers are idle. Adding workers may make that worse, because the coordinator has more tasks and nodes to track.

The default `query.max-history` is `100`, and `query.min-expire-age` is `15m`. Trino keeps finished queries for at least that age, so a busy cluster can hold more than 100 of them. This information uses coordinator memory.

### Workers

| Resource | What uses it | Sign that it may be short |
|---|---|---|
| **CPU** | Decompressing and decoding files, filters, expressions, joins, aggregations, encoding exchange data and encryption | High CPU use, with drivers ready to run but waiting for slots |
| **Memory** | Join tables, aggregations, sorts, windows, exchange buffers, readers and writers | Queries blocked on memory, query memory errors, long GC pauses or killed pods |
| **Network** | Reading remote data, such as S3, and remote exchanges | Throughput near the network limit, with CPU waiting for input |
| **Source throughput** | S3 requests, database connections and query capacity at the source | Scans that wait while workers have spare CPU and network capacity |
| **Local disk** | Logs, plus spill or the file cache if enabled | High disk latency, low free space or failed spill and cache writes |

**Memory is not just a place to cache tables.** Many operators need it to work, such as a join that has to hold its build side. If there isn't enough, the query may wait, fail, or spill if spill is enabled and the operation supports it. [[02 - Memory, the JVM and Spill]] explains the limits.

**The network carries two large flows.** It brings data in from remote sources and moves exchange data between workers. Both can share the same instance network limit, so check them together.

### Which resource is the bottleneck?

| What you see | Likely limit | Next step |
|---|---|---|
| High CPU time and busy CPUs | CPU | Reduce the work first ([[06 - Query Optimization]]), then compare CPU options ([[03 - Hardware and Sizing on AWS]]). |
| High scheduled time, low CPU time and low CPU use | Often reads or other waits that hold a slot | Check the source and the network before adding threads. |
| High blocked time | Upstream data, downstream buffers, memory or a slow client | Find what is being waited for. Check the other stages, memory and the client. |
| One task has much more input or runs much longer than the others | Skew, or one slow worker | Compare data per task, then check that worker. |
| Few tasks, but many idle workers | Low parallelism | Check the split count, source limits and partition count. |
| Slow planning, with workers idle | The coordinator or a metadata service | Check coordinator CPU and GC, and the metadata service's response times. |

These are clues to follow up, not proof. **Scheduled time** is time spent in processing calls, including some waiting. **Blocked time** is time spent waiting on something that Trino tracks. **CPU time** is time spent using a CPU. Scheduled, blocked and CPU time are all added up across parallel work, so each can be much larger than the query's elapsed time (its **wall time**).

## Worked examples

### Example 1: follow one query through the cluster

```sql
SELECT region, count(*) AS orders
FROM lake.sales.orders
WHERE order_date >= DATE '2026-01-01'
GROUP BY region;
```

> [!info] Illustrative plan, not captured output
> This was built from the fragment pattern and text formats in Trino 484's `EXPLAIN` and `EXPLAIN ANALYZE` documentation. The operator names were checked in `PlanPrinter.java`. The `$hashvalue` fields follow the documentation, but the 484 code doesn't print them: see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Estimates, layouts, predicates and some other details are left out. The table name is simplified. A real plan can differ, for example if the connector can fully apply the filter or if Trino uses a different aggregation.

```text
Fragment 0 [SINGLE]
    Output partitioning: SINGLE []
    Output[columnNames = [region, orders]]
    └─ RemoteSource[sourceFragmentIds = [1]]

Fragment 1 [HASH]
    Output partitioning: SINGLE []
    Aggregate[type = FINAL, keys = [region], hash = [$hashvalue]]
    └─ LocalExchange[partitioning = HASH, hashColumn = [$hashvalue], arguments = ["region"]]
       └─ RemoteSource[sourceFragmentIds = [2]]

Fragment 2 [SOURCE]
    Output partitioning: HASH [region][$hashvalue_1]
    Aggregate[type = PARTIAL, keys = [region], hash = [$hashvalue_1]]
    └─ ScanFilter[table = lake:sales.orders]
```

Read it from the bottom up, starting with fragment 2:

1. **Fragment 2 scans the table.** The coordinator gets splits from the connector and assigns them to workers. Source drivers read and filter the rows. The partial aggregation then counts rows per region on each worker, before anything crosses the network.
2. **A remote exchange repartitions the partial counts.** The hash of `region` decides which fragment 1 task gets each count, so all the counts for one region go to the same task.
3. **Fragment 1 finishes the aggregation.** Inside each task, a local exchange sends rows with the same region to the same driver. The final aggregation then adds up the partial counts.
4. **Fragment 0 gathers the results.** Its one task collects the output of fragment 1. The results then go back to the client.

Suppose there are 6 active workers, all 6 are used by fragments 1 and 2, the coordinator is excluded from ordinary work, and the hash partition count isn't reduced:

| Fragment | Tasks | Why |
|---|---|---|
| 2 | 6 | Each worker gets source splits. |
| 1 | 6 | `min(6 workers, 100 partitions) = 6` |
| 0 | 1 | A `SINGLE` fragment has one task. |
| **Total** | **13** | `6 + 6 + 1 = 13` |

Thirteen tasks does not mean thirteen drivers. Each task can have many drivers and more than one pipeline. Having only a few regions also limits how many fragment 1 tasks get data. If there are three regions, at most three of those tasks have rows to count, however many workers there are.

### Example 2: scan parallelism on each worker

> [!info] Illustrative calculation
> This was built from the defaults in Trino 484's `admin/properties-task.md`. Without a CPU limit, the code gives the same values for these machines. The table size, split size, hardware and even spread of work are assumptions. These numbers are not a benchmark.

Assume the following: 6 workers, 16 vCPUs on each node, no CPU limit, 100 GiB to scan, and 128 MiB per split. A GiB (gibibyte) is 1,024 MiB. The x86 machines have 2 threads per core, and the Arm machines have 1. Only this query is running.

| Calculation per worker | x86, 8 physical cores | Arm, 16 physical cores |
|---|---|---|
| `task.max-worker-threads` | `16 × 2 = 32` | `16 × 2 = 32` |
| `task.min-drivers` | `32 × 2 = 64` | `32 × 2 = 64` |
| `task.concurrency` | 8 physical CPUs = `8` | 16 physical CPUs = `16` |

The total number of splits is `100 × 1024 / 128 = 800`. Spread evenly, that is `800 / 6 ≈ 133` splits per worker.

A worker aims to have up to 64 source drivers running, but only 32 drivers of any kind can hold a slot at once. At most `6 × 32 = 192` can hold slots across the cluster. The scan may start with fewer running drivers and change that number as it goes. Each worker's 32 slots still share 16 vCPUs, so 192 slots is not 192 CPUs of processing capacity.

Now suppose the table is written as only 12 splits. There can be at most 12 source drivers for this scan, or about 2 per worker. Adding more workers cannot create more scan parallelism. The fix may be a different file layout or source split setting. If the 12 splits are so small that the query is already quick, there may be nothing to fix.

### Example 3: how join distribution changes the network load

> [!info] Illustrative calculation
> This compares only the bytes exchanged to distribute the join inputs. It assumes 6 workers, even data and hash distribution, 300 GB from the probe side and 2 GB from the build side after filtering. It ignores source reads, page encoding, compression, buffering and join output. It is not a benchmark.

**Partitioned join:** both sides are hashed across the 6 workers. On average, 1/6 of the rows already belong on the worker that holds them, and 5/6 must go to another worker. The network traffic between workers is:

`(300 + 2) × 5/6 ≈ 251.7 GB`

That is about `251.7 / 6 ≈ 42 GB` sent and 42 GB received by each worker.

**Broadcast join:** the probe side stays where it was scanned. Every worker needs the whole 2 GB build side and already has about 1/6 of it. The network traffic is:

`2 × (6 - 1) = 10 GB`

But the cluster now holds 6 copies of the build data, so `2 × 6 = 12 GB` in total, instead of about 2 GB. The actual join structures need additional memory. With the partitioned join, each worker holds about `2 / 6 ≈ 0.33 GB` of build data. With the broadcast join, each holds 2 GB.

In this example, broadcasting greatly reduces network traffic but uses more memory. If the build side is large, broadcasting can run out of memory or become slower. Trino's choice depends on its settings, statistics and limits. See [[06 - Query Optimization]] before forcing either one.

### Example 4: basic server configuration

> [!info] Illustrative configuration
> This was built from the minimal configuration in Trino 484's deployment documentation. It leaves out security, memory, catalogs and other production settings. `coordinator.example.com` is a placeholder. Use [[04 - Deploying Trino on EKS]] for Helm values.

Coordinator `etc/config.properties`:

```properties
coordinator=true
node-scheduler.include-coordinator=false
http-server.http.port=8080
discovery.uri=http://coordinator.example.com:8080
```

Worker `etc/config.properties`:

```properties
coordinator=false
http-server.http.port=8080
discovery.uri=http://coordinator.example.com:8080
```

All the servers need the same Trino version and the same `node.environment` value. Every server needs a different `node.id`. **Documented:** it should also stay the same after restarts and upgrades. If you leave it out, Airlift creates a random one each time the server starts. These node settings go in `etc/node.properties`.

## Recommended starting points

| Area | Starting point | Basis |
|---|---|---|
| Server placement | Run one Trino process per machine. | **Documented:** the concepts page recommends it. It avoids competition for the machine's resources. |
| Coordinator | Set `node-scheduler.include-coordinator=false` in multi-node production clusters. | **Documented** for larger clusters. **Rule of thumb** for smaller production clusters, because all queries depend on the coordinator. Test it by comparing query times and coordinator CPU and GC under normal load. |
| Versions | Use the same Trino version on every server. | **Documented by behaviour in code:** servers with another version become `INVALID`. |
| Stage scheduling | Keep `query.execution-policy=phased`. | **Documented:** this is the default. It maximizes resource use and gives the lowest query wall time. |
| Task threads and split queues | Keep the defaults until you have found a bottleneck. Then change one setting at a time. | **Documented:** the defaults should work well for most workloads. Changing one setting at a time is a **Rule of thumb**, because these settings affect each other. Test it with the same queries and the same concurrency. |
| Comparing instance types | Compare the defaults, then also test with the same explicit `task.concurrency`. | **Rule of thumb:** a different default may explain the difference. Use the same data, queries and cache state for each run. |
| Minimum workers | Set `query-manager.required-workers` if queries should not start on a very small cluster. | **Rule of thumb:** the default is only `1`, so queries can start before most workers are ready. Test it by starting with fewer workers than required and checking how queries wait and fail. |
| Large client results | Consider the spooling protocol when direct results overload the coordinator. | **Documented:** spooling gives higher throughput and reduces coordinator CPU and network load. Check client support and storage access first. |
| Adding workers | Check what is limiting the query first. | **Rule of thumb:** workers do not fix too few splits, a slow source or an overloaded coordinator. Test it by running the same queries with different worker counts. |

Two worker-startup properties need more detail:

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `query-manager.required-workers` | `1` | Raise it if running with only a few workers would cause memory failures or unacceptable performance. Data definition statements (which create or change objects such as tables) and queries that read only internal catalogs, such as `system`, wait for just one worker. | Queries wait if the cluster stays too small. This setting doesn't start any workers, so check that your autoscaling can reach this number without a running query. |
| `query-manager.required-workers-max-wait` | `5m` | Match it to your measured worker startup time, with some extra. | If it is too short, queries fail before workers are ready. If it is too long, users wait longer to see a capacity problem. |

Keep the minimum below your usual worker count so that losing one worker doesn't stop new queries. It is only checked when a query starts. Trino does not stop a running query if the count drops later.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| A worker pod is running, but Trino does not show the worker | Wrong `discovery.uri`, blocked traffic, or failed internal authentication | Check the worker's announcement warnings, DNS (the name lookup system), network policies, and internal TLS (encryption for network connections) and shared-secret settings. Traffic must work **in both directions**: the coordinator also calls the worker. |
| Workers disappear during an upgrade, with a version mismatch in the coordinator log | Servers are running different versions | Use an upgrade method that doesn't rely on mixed versions. See [[05 - Scaling, Upgrades and Fault Tolerance]]. |
| A worker is hidden, with an environment mismatch in the coordinator log | `node.environment` differs | Use the same value on all servers in the cluster. |
| `Insufficient active worker nodes` (`GENERIC_INSUFFICIENT_RESOURCES`) | Too few workers were active before `query-manager.required-workers-max-wait` ran out | Check worker startup and registration. Then check that the minimum and wait time fit the cluster. |
| `NO_NODES_AVAILABLE` | No active worker can take the work. Some splits may need particular workers. | Check the worker states and the connector's placement needs. If you don't have any workers, remember that ordinary work can't run on an excluded coordinator. |
| `REMOTE_HOST_GONE` | A task failed to communicate, and the coordinator had marked its server as `GONE` | Check for pod restarts, killed containers, Spot interruptions (AWS taking back spare capacity), and network problems. Rerun the query if that is safe. Use fault-tolerant execution if its trade-offs fit. |
| `PAGE_TRANSPORT_ERROR` or `PAGE_TRANSPORT_TIMEOUT` | One task couldn't get pages from another | Check both workers. Look for long GC pauses, high CPU, network drops or a worker that stopped. A longer timeout can hide the real problem. |
| `QUERY_HAS_TOO_MANY_STAGES` | The plan has more stages than `query.max-stage-count`, which is `150` by default | Simplify or divide the query first. A higher limit can overload the cluster and make it unstable. |
| Queries stay blocked while a client reads results | The client is slow, and its wait has spread back through the query | Fetch fewer rows, fix the client, or consider spooling. |
| More workers do not speed up a query | Too few splits, the partition limit, skew, a slow source, a slow client or coordinator load | Find the limit in the table above before adding more workers. |
| Adding workers makes the cluster slower | The coordinator, metastore or source was already the bottleneck | Fix that bottleneck. Compare its load before and after the new workers joined. |

Before you rerun a failed write, check whether it was committed. A client can lose contact with the coordinator before it learns whether the write finished. Rules for retrying writes depend on the connector. See [[05 - Scaling, Upgrades and Fault Tolerance]].

## Debugging

### Start with the stage where time is lost

1. **Check the query state.** For `QUEUED`, look at resource groups. For `WAITING_FOR_RESOURCES`, check the workers. For `PLANNING`, look at the coordinator and metadata services. For `RUNNING`, continue below.
2. **Check the workers.** Make sure that the expected number are active and on the same version.
3. **Find where the work is.** In the Web UI or `EXPLAIN ANALYZE`, look for the stage with the most CPU, scheduled or blocked time. A stage with a lot of blocked time may be waiting for another stage.
4. **Compare its tasks.** One slow task suggests skew or a bad worker. If all the tasks are slow, a shared limit is more likely.
5. **Compare CPU, scheduled and blocked time.** Then check worker CPU, memory, GC, network and source metrics for the same period.
6. **Fix one cause and repeat the same test.** Account for cache effects and other queries that were running.

`EXPLAIN` normally plans a statement without running it. **`EXPLAIN ANALYZE` runs the statement.** If the statement writes data, it makes those changes. It can also create a lot of load. The documentation warns that its figures may be inaccurate, especially for short queries.

### Useful system tables

The `system` catalog is always available, but access control can limit what users see. These queries show the current state of the cluster:

```sql
SELECT node_id, http_uri, node_version, coordinator, state
FROM system.runtime.nodes;
```

```sql
SELECT query_id, state, queued_time_ms, planning_time_ms, error_type, error_code
FROM system.runtime.queries
ORDER BY created DESC;
```

To compare tasks, replace the placeholder with the ID of a current or recent query:

```sql
SELECT node_id, stage_id, task_id, state,
       queued_splits, running_splits, completed_splits,
       split_cpu_time_ms, split_scheduled_time_ms, split_blocked_time_ms,
       processed_input_bytes, output_bytes
FROM system.runtime.tasks
WHERE query_id = '<query_id>'
ORDER BY stage_id, split_scheduled_time_ms DESC;
```

These tables show runtime information, not permanent history. A task can disappear after its information expires. A server with an environment or version mismatch can be missing from `system.runtime.nodes`, so also compare the list with your Kubernetes worker pods and check the coordinator's log. Longer-term monitoring is covered in [[14 - Monitoring and Troubleshooting]].

### Where documentation and code differ in 484

The rest of this file follows the documentation. Documentation paths are under `docs/src/main/sphinx/`. Code paths are under `core/trino-main/src/main/java/io/trino/` unless they start with `core/`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| `task.concurrency` default | The node's physical CPU count, from 2 to 32. The value must be a power of two. The docs don't say how other counts are rounded. (`admin/properties-task.md`) | It rounds up to a power of two. It counts physical cores only on 64-bit x86 Linux and uses the JVM's available processors elsewhere, including Arm. It never counts more processors than the JVM can use, so a CPU limit can lower it. (`execution/TaskManagerConfig.java`, `util/MachineInfo.java`) | With 12 physical cores, the documented default is 12 and the code uses 16. A CPU limit can also lower the default. Set it explicitly where it matters, using a power of two. |
| `task.max-worker-threads` default | 2 × node CPUs (`admin/properties-task.md`) | 2 × the processors available to the JVM (`execution/TaskManagerConfig.java`) | They match without a CPU limit. With one, the code can use fewer threads. `task.min-drivers` follows this value. |
| `task.max-writer-count` default | The physical CPU count, from 2 to 64 (`admin/properties-task.md`) | **Twice** the counted processors, rounded up to a power of two, from 2 to 64. It uses the same count as `task.concurrency`. (`execution/TaskManagerConfig.java`) | Writes can use more writer threads and memory than the docs suggest. Set a power of two if you need a certain limit. |
| When the fault-tolerant defaults apply | `task.concurrency` is `8` in fault-tolerant execution mode, without naming a retry policy (`admin/properties-task.md`). `admin/fault-tolerant-execution.md` says the `TASK` policy changes some defaults. Its exchange manager section says the exchange codec defaults to `LZ4`, but `admin/properties-exchange.md` says `NONE`, even for fault-tolerant execution. This file uses the fault-tolerant execution page for that mode. | `8` and `LZ4` apply only with `retry-policy=TASK` (`server/ServerMainModule.java`). | With `QUERY` retries, the code keeps the normal defaults. Set either property if you need a certain value. |
| `task.interrupt-stuck-split-tasks-timeout` default | `10m` (`admin/properties-task.md`) | `15m` (`execution/TaskManagerConfig.java`) | Don't expect a task to fail at the documented default. Check your startup configuration, and set `10m` if you need that limit. This only covers threads blocked in the Joni regular expression library. |
| `/v1/maxActiveSplits` | Prints the call stacks of long-running splits (`admin/properties-task.md`) | It is only available with the older time-sharing executor. The default thread-per-driver executor doesn't register it. (`server/ServerMainModule.java`, `server/TaskExecutorResource.java`) | **A missing endpoint doesn't prove that nothing is stuck.** Compare tasks and thread stacks. See [[14 - Monitoring and Troubleshooting]]. |
| JMX (Java Management Extensions, a standard way to read Java metrics) name for running splits | `RunningSplits` on `trino.execution.executor:name=TaskExecutor.RunningSplits` (`admin/properties-task.md`) | The default executor has its own JMX object, with attributes such as `TotalRunningSplits`, `TotalRunningLeafSplits` and `TotalPendingLeafSplits` (`execution/executor/dedicated/ThreadPerDriverTaskExecutor.java`). | By default, the documented object isn't there, so a chart that uses it is empty. The new values count splits, which isn't exactly the same as active threads. Check the names on a running server. |
| `EXPLAIN` examples | Show `$hashvalue` columns and `hash` or `hashColumn` fields. Some use older text formats. (`sql/explain.md`, `sql/explain-analyze.md`) | The main engine code doesn't contain `$hashvalue`. Plans show `Aggregate[type = ..., keys = ...]`, and local exchanges have no `hashColumn`. (`sql/planner/planprinter/PlanPrinter.java`) | Real plans won't match the examples exactly. Don't look for `$hashvalue` in them. |
| Fragment type `BROADCAST` | A fragment type that runs on a fixed number of nodes, with its input broadcast to them all (`sql/explain.md`) | The code uses the broadcast handle to send output to other tasks. It is not normally the label of the fragment that receives the data. (`sql/planner/plan/ExchangeNode.java`) | Look for `BROADCAST` in `Output partitioning`. |
| Query states | The list includes `BLOCKED`, but not `WAITING_FOR_RESOURCES` or `DISPATCHING` (`admin/web-interface.md`). | `BLOCKED` is not a query state. The Web UI shows it for a `RUNNING` query that is fully blocked. The other two are query states. (`execution/QueryState.java`, `core/trino-web-ui/src/main/resources/webapp/src/utils/utils.ts`) | In `system.runtime.queries`, `state = 'BLOCKED'` finds nothing, even when queries are blocked. Fully blocked queries show as `RUNNING`. The code also has a `FullyBlockedQueries` metric (`dispatcher/DispatchManager.java`). |
| Busy preferred workers for cached files | The split and its caching move to a less busy worker (`object-storage/file-system-cache.md`). | The default `uniform` scheduler considers only the preferred workers while any of them is available. If they're all full, the split waits. (`execution/scheduler/UniformNodeSelector.java`) | A few busy preferred workers can hold back a scan while other workers have room. Compare queued splits on each worker. |
| `protocol.spooling.enabled` default | `true` (`admin/properties-client-protocol.md`) | `false` (`server/protocol/spooling/SpoolingEnabledConfig.java`) | Without this property, results use the direct protocol. Set it to `true` to use spooling. |

Don't change `experimental.thread-per-driver-scheduler-enabled` just to get the older endpoint. It is an experimental setting that changes how CPU work is scheduled.

## Checklist

- [ ] I can point to the coordinator, the workers and the catalog used by a query.
- [ ] All servers have the same Trino version and `node.environment`, and no two share a `node.id`.
- [ ] Workers can reach the coordinator, the coordinator can reach the workers, and workers can reach each other.
- [ ] Multi-node production clusters keep ordinary work off the coordinator.
- [ ] The number of active workers in Trino matches the number expected in Kubernetes.
- [ ] The minimum worker count and its wait time match how quickly workers start.
- [ ] I check the number of splits and tasks before I add workers.
- [ ] I compare CPU, scheduled and blocked time instead of looking only at elapsed time.
- [ ] I check source reads and exchanges together when I look at network use.
- [ ] I compare the effective `task.concurrency` when I compare instance types.
- [ ] I know whether clients use the direct or spooling protocol.
- [ ] Clients and support staff know that a query can fail if it loses a worker in the default mode.

## Sources

Unless a link is given, paths are in the Trino repository at tag `484`. The relevant parts of these files were checked on 2026-12-01.

**Documentation**, under `docs/src/main/sphinx/`:

- Concepts and deployment: `overview/concepts.md`, `installation/deployment.md`, `admin/properties-catalog.md`.
- Tasks and scheduling: `admin/properties-task.md`, `admin/properties-node-scheduler.md`, `admin/properties-query-management.md`, `admin/tuning.md`.
- Exchanges and clients: `admin/properties-exchange.md`, `admin/fault-tolerant-execution.md`, `client/client-protocol.md`, `admin/properties-client-protocol.md`, `object-storage/file-system-cache.md`.
- Plans and diagnosis: `sql/explain.md`, `sql/explain-analyze.md`, `optimizer/cost-in-explain.md`, `admin/web-interface.md`, `connector/system.md`.
- Shutdown states: `admin/graceful-shutdown.md`.

**Source code**, under `core/trino-main/src/main/java/io/trino/` unless stated:

- Discovery and node states: `node/NodeInventoryConfig.java`, `node/NodeManagerModule.java`, `node/AnnounceNodeAnnouncer.java`, `node/AnnounceNodeInventory.java`, `node/CoordinatorNodeManager.java`, `node/RemoteNodeState.java`, `node/NodeState.java`, `node/AirliftNodeInventoryModule.java`, `failuredetector/FailureDetectorModule.java`.
- Query lifecycle: `execution/QueryState.java`, `execution/QueryStateMachine.java`, `execution/QueryTracker.java`, `execution/SqlQueryExecution.java`, `execution/DataDefinitionExecution.java`, `execution/QueryManagerConfig.java`, `execution/ClusterSizeMonitor.java`, `dispatcher/LocalDispatchQuery.java`.
- Planning and placement: `sql/planner/PlanFragmenter.java`, `sql/planner/SystemPartitioningHandle.java`, `sql/planner/PartitioningHandle.java`, `sql/planner/NodePartitioningManager.java`, `sql/planner/optimizations/DeterminePartitionCount.java`, `sql/planner/LocalExecutionPlanner.java`, `cost/TaskCountEstimator.java`.
- Scheduling, under `execution/scheduler/`: `NodeSchedulerConfig.java`, `NodeScheduler.java`, `UniformNodeSelector.java`, `UniformNodeSelectorFactory.java`, `SourcePartitionedScheduler.java`, `FixedCountScheduler.java`, `PipelinedQueryScheduler.java`, `PipelinedStageExecution.java`, `StableHostAddressProvider.java` and `policy/PhasedExecutionSchedule.java`.
- Tasks and CPU sharing: `execution/SqlTaskExecution.java`, `execution/TaskManagerConfig.java`, `util/MachineInfo.java`, `execution/executor/dedicated/ThreadPerDriverTaskExecutor.java`, `execution/executor/dedicated/TaskEntry.java`, `execution/executor/dedicated/SplitProcessor.java`, `execution/executor/scheduler/FairScheduler.java`, `server/ServerMainModule.java`, `server/TaskExecutorResource.java`.
- Exchanges and settings: `operator/DirectExchangeClientConfig.java`, `FeaturesConfig.java`, `server/protocol/spooling/SpoolingEnabledConfig.java`.
- Plan text: `sql/planner/planprinter/PlanPrinter.java`, `sql/planner/planprinter/TextRenderer.java`, `sql/planner/planprinter/NoOpAnonymizer.java`, `sql/planner/Partitioning.java`, `sql/ir/Reference.java`.
- System tables: `connector/system/NodeSystemTable.java`, `connector/system/QuerySystemTable.java`, `connector/system/TaskSystemTable.java`.
- Page size and error codes, under `core/trino-spi/src/main/java/io/trino/spi/`: `Page.java`, `PageBuilder.java`, `block/PageBuilderStatus.java` and `StandardErrorCode.java`.

**Other pinned sources:**

- Airlift 451 is the version set in Trino 484's `pom.xml`. It supplies the `16MB` default for `exchange.max-response-size`: [HttpClientConfig.java at tag 451](https://raw.githubusercontent.com/airlift/airlift/451/http-client/src/main/java/io/airlift/http/client/HttpClientConfig.java), read 2026-12-01. It also creates a random node ID when none is set: [NodeInfo.java at tag 451](https://raw.githubusercontent.com/airlift/airlift/451/node/src/main/java/io/airlift/node/NodeInfo.java), read 2026-12-01.
- Threads per core for AWS instance types: [[03 - Hardware and Sizing on AWS]], which lists the AWS pages and when they were read.
- Helm chart tag `trino-1.45.0`: `charts/trino/values.yaml` and `charts/trino/templates/configmap-coordinator.yaml`, for the coordinator scheduling default.

## Self-check questions

1. What is the difference between a fragment, a stage and a task?
2. A scan has 12 splits and the cluster has 40 workers. What is the maximum number of source drivers for this scan? Why might adding workers not help?
3. Why can a large aggregation use only 100 workers in a 150-worker cluster?
4. A new worker joins while a query is running. Which kinds of work might it help with, and which won't it help with?
5. Why might a worker pod be healthy in Kubernetes but missing from Trino during an upgrade?
6. A stage has high blocked time. Why might the real problem be in another stage, or even in the client?
7. Two 16-vCPU workers run Trino without CPU limits or a `task.concurrency` setting. One is x86 with two threads per core, and the other is Graviton with one. What are their default values, and why does it matter?
8. In Example 3, why does the broadcast join use less network but more memory?

> [!success]- Answers
> 1. A fragment is part of the distributed plan. A stage is the coordinator's record of that fragment being run. A task is one server's share of the stage, usually on a worker.
> 2. At most 12. Adding workers doesn't add splits. The split layout, the source or another part of the query may be the limit.
> 3. The default `query.max-hash-partition-count` is 100. It limits the hash stages, but scans can still use more workers.
> 4. It can help with new queries, and usually with leaf scan splits that still need a worker. It can't join a hash stage that has already been scheduled, and splits that were already assigned don't move. A scan with input from another stage might be able to use it, unless its worker list is fixed. Some splits can also be tied to particular workers.
> 5. Its version may not match the coordinator's, which makes it `INVALID` and hides it from the cluster. Environment, network or authentication problems are other possibilities.
> 6. A slow consumer can fill the buffers and make the stages before it wait. A slow producer can also leave a later stage waiting for input. With the direct protocol, a slow client can have a similar effect.
> 7. They are 8 on x86 and 16 on Graviton, because the default is the number of physical CPUs, from 2 to 32. Different defaults can affect a performance comparison, so also test with the same explicit value.
> 8. Broadcasting leaves the 300 GB probe side where it was scanned and sends only copies of the 2 GB build side. Each of the 6 workers holds the whole build side, instead of about one sixth of it.

**Next:** [[02 - Memory, the JVM and Spill]]
