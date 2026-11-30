#trino #data-lake #performance

# Object Storage, File Formats and Caching

> [!abstract] What you will learn
> - How Trino 484 connects to S3, and what its connection, timeout and retry settings do.
> - Why S3 throttles requests, what AWS currently guarantees, and how to calculate request load and cost.
> - How Parquet and ORC files are laid out, and each step Trino uses to avoid reading data.
> - How file size, row group size and split size affect speed, memory and request counts.
> - What partitioning, sorting and bucketing each do, and how they go wrong.
> - What a metastore does, which caches exist for it, and which connectors really use them.
> - How the new file system cache in 484 is configured, sized and checked on local NVMe disks.

This file covers what the object storage connectors share. Those are Iceberg, Delta Lake, Hive, Hudi and Lakehouse. How each table format behaves, and how to maintain its tables, is in [[09 - Table Formats]]. The terms split, split weight, affinity key, coordinator and worker are used as defined in [[01 - How Trino Works]].

## Summary

- **Every byte read from S3 is an HTTP request.** Fast scans need few, useful requests spread over many connections. Small files, poor data layout and repeated reads cause most of the waste.
- **`s3.max-error-retries=20` means up to 20 retries, according to the documentation.** The code allows one fewer. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Persistent throttling can hold a request for minutes before it fails.
- **S3 scales by partitioned prefix, and it does so gradually.** The AWS page read on 2026-12-01 states at least 3,500 write-type or 11,000 GET/HEAD requests per second for each one. A `/` in an object name does not create a partitioned prefix.
- **The cheapest read is the one that is skipped.** Skip partitions first, then files, then row groups or stripes, and then pages. Sorting often decides how well the later steps work.
- **Avoid lots of small files.** Parquet files smaller than 3 MB are read whole, so column pruning saves no S3 bytes for them. Aim for files of hundreds of megabytes unless your measurements say otherwise.
- **Metastore caching is per catalog, only on the coordinator, and differs by connector.** The documented statistics cache time is `5m`, but the code turns that cache off by default for Iceberg. Long cache times can return old metadata.
- **In 484, the disk cache is configured for each server through a cache manager.** Catalogs only opt in, with `fs.cache.enabled=true`. Older instructions that put `fs.cache.directories` in a catalog file no longer apply.

In property values, Trino's `kB`, `MB` and `GB` are powers of 1,024. The arithmetic in this file uses KiB, MiB, GiB and TiB, which are also powers of 1,024, to make that clear.

## The native S3 file system

**S3** (Amazon Simple Storage Service) stores **objects**. An object is data with a name, called its **key**, inside a **bucket**. Trino's **native S3 file system** turns file operations into S3 API (application programming interface) requests. It is off until you set this in the catalog:

```properties
fs.s3.enabled=true
s3.region=eu-west-1
```

These `fs.s3.*` and `s3.*` names are shared by the Iceberg, Delta Lake, Hive, Hudi and Lakehouse connectors. Their code all loads the same file system module. The old S3 support that used `hive.s3.*` has been removed, so migrate those settings using the table in the documentation. `s3.max-connections` replaces `hive.s3.max-connections`, for example. AWS S3 and MinIO are the only S3 implementations the documentation says are tested.

The AWS **SDK** (software development kit) is the library Trino uses to call AWS. Trino 484 uses version 2.55.12. Credentials and IAM (AWS Identity and Access Management) permissions are covered in [[13 - Authorization, Secrets and AWS Permissions]]. Pod-level access is in [[04 - Deploying Trino on EKS]].

### What each operation becomes

| Trino work | S3 requests | What affects the number |
|---|---|---|
| Read part of a file | `GET` with a byte range | Splits, columns, range merging and cache hits |
| Find a file's size or modification time when Trino doesn't already have it | `HEAD` | Metadata already held by the table format or split |
| List a directory | `ListObjectsV2`, in pages | Number of objects. Mainly a concern for Hive-style tables. |
| Write a small file through the output stream | One `PUT` | Files that are smaller than the part size when they are closed |
| Write a larger file through the output stream | Start the upload, upload each part, then complete it | File size divided by `s3.streaming.part-size`, plus two |
| Delete many files | `DeleteObjects`, up to 1,000 keys per request | Number of files |

This table describes successful requests. Retries add more. Table formats can also read and write their own metadata files, so data-file counts alone don't give the total. Use the metrics in [Debugging](#debugging) to measure the real mix.

### Connections and timeouts

Trino creates one **HTTP connection pool** per catalog on each Trino server. A pool is a group of connections that can be reused. If a catalog uses S3 security mapping, all its S3 clients share that one pool. Security mapping selects credentials by user or location.

| Property (all five connectors) | Default | When to change it | Risk |
|---|---|---|---|
| `s3.max-connections` | `500` per catalog per server | **Rule of thumb:** raise it only when `PendingConcurrencyAcquires` stays above zero, the time to get a connection is rising, and the CPU and network have room. In that case requests are queueing in Trino. Test on one cluster, in steps. | More open sockets, more buffers and a higher request rate, which can make throttling worse. |
| `s3.socket-connect-timeout` | Not set by Trino. SDK default: `2s` | **Rule of thumb:** raise it only if connections are proven to be slow to open. Check DNS and routing first. Compare connection errors before and after. | Real network faults take longer to show up. |
| `s3.socket-timeout` | Not set by Trino. SDK default: `30s` | **Rule of thumb:** raise it if healthy requests pause for longer than the limit. Check the stalled requests first. | Stalled requests hold their connections for longer. |
| `s3.connection-max-idle-time` | Not set by Trino. SDK default: `60s` | **Rule of thumb:** set it below the idle limit of a proxy or firewall that closes connections. Confirm with connection-reset errors. | A low value means more TLS (Transport Layer Security, which encrypts connections) handshakes. |
| `s3.connection-ttl` | Not set by Trino. SDK default: no age limit | **Rule of thumb:** set it if old connections need to be replaced regularly, for example after DNS changes. Watch connection times and errors. | A short limit means more new connections. |
| `s3.tcp-keep-alive` | `false` | **Rule of thumb:** try it when a network device silently drops idle connections. Compare reset errors. | It cannot fix a routing fault. How often it checks depends on the operating system. |

The SDK also limits the wait for a free pool connection to **10 seconds**. Trino 484 has no property for this limit. A timeout there can therefore mean a full pool, not slow S3 storage. Raising the pool size without fixing throttling usually adds load to the same bottleneck.

AWS says S3 has **no limit on the number of connections to a bucket** and recommends spreading requests over separate connections. Your clients still have limits, though. See [example 1](#1-connections-across-a-cluster).

### Retries, precisely

| Property (all five connectors) | Default | When to change it | Risk |
|---|---|---|---|
| `s3.max-error-retries` | `20` retries | **Rule of thumb:** lower it if failing sooner is better than waiting. Raise it only if brief throttling causes query failures and you are already fixing the cause. Compare query failures, retries and slow-query times. | Low: brief faults fail queries. High: requests wait longer, and can keep adding load. |
| `s3.retry-mode` | `LEGACY` | **Documented:** `STANDARD` retries a standard set of errors. `ADAPTIVE` adds automatic client-side throttling. **Rule of thumb:** keep `LEGACY` unless a test under realistic load shows that another mode is better. All three modes use Trino's limit, but their other rules differ. | Different delays and limits. `ADAPTIVE` can also slow requests that are unrelated to the throttled data. |

**Documented:** `s3.max-error-retries` is the maximum number of retries after an error. The default of `20` therefore means 1 first attempt plus up to 20 retries, or 21 attempts in total.

> [!warning] A value of 1 turns retries off in the code
> The 484 code counts the first attempt in this limit, so it makes one fewer retry than documented. A value of `1` allows **no** retries, so a brief S3 error can fail the query. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

With the default `LEGACY` mode, the SDK behaves like this:

- **Which errors it retries.** It retries errors that it classes as throttling, including S3's `SlowDown`. It also retries several kinds of temporary error, such as certain server and connection errors. It does not retry every error: a permission error, for example, is not normally temporary.
- **How long it waits after throttling.** The longest waits are 0.5 s, 1 s, 2 s and so on, doubling up to 20 s. Each wait is picked at random from the upper half of that range. This variation is called **jitter**. It stops many clients retrying at the same moment.
- **How long it waits after other retryable errors.** It uses a different delay that starts from a 100 ms base and is also limited to 20 s.
- **When it stops early.** The retry strategy keeps a budget of 500 tokens. Each retry of a non-throttling error costs 5 tokens, and successes can return tokens. If the budget is empty, the SDK does not make another non-throttling retry. **Throttling retries cost 0 tokens**, so this budget does not stop them.

The SDK respects a longer delay if one is suggested to it. Its limits apply to each S3 request, not to the whole query. Failed queries can also be retried by fault-tolerant execution, described in [[05 - Scaling, Upgrades and Fault Tolerance]]. That is a separate layer, and its retries multiply the total work.

### Writes and memory

Trino's S3 output stream fills one buffer while it uploads at most **one earlier part in the background**. It waits for that upload before starting the next. Each open stream can therefore use **up to about two parts of memory**. A writer may have several files open, so many partitions can multiply this cost.

| Property (all five connectors) | Default | When to change it | Risk |
|---|---|---|---|
| `s3.streaming.part-size` | `32MB` (allowed: `5MB` to `256MB`) | **Rule of thumb:** test a higher value when you write few, very large files and upload requests are the limit. Test a lower one when many open files use too much memory. Compare writer memory, time and upload requests. | Higher uses more memory per open file. Lower makes more requests and reduces the maximum object size. |
| `s3.storage-class` | `STANDARD` | Choose it from how the data is accessed and from the current AWS price and retrieval rules. Do not choose it just to speed up Trino. | Some classes add retrieval charges or need a restore before objects can be read. |
| `s3.sse.type` | `NONE` | Set it to meet your encryption policy, not for speed. `KMS` uses AWS KMS (Key Management Service). On AWS S3, the documentation says `NONE` and `S3` are equivalent. | Wrong keys or permissions make reads or writes fail. KMS also adds quotas and charges. |

AWS allows at most **10,000 parts per upload**. With 32 MiB parts, an object can be at most 10,000 × 32 MiB = 320,000 MiB, or **312.5 GiB**. That is far above normal data file sizes.

If a server dies during an upload, cleanup may never run. AWS keeps charging for uploaded parts until the upload is completed or stopped. **Documented:** AWS recommends a bucket lifecycle rule with `AbortIncompleteMultipartUpload`. **Rule of thumb:** make the limit longer than your longest write, so it doesn't stop an upload that is still running. Check this against job durations before you apply it.

With SSE-KMS (server-side encryption using KMS keys), AWS says **S3 Bucket Keys** can cut KMS request costs by up to 99 percent by reducing calls to KMS. Configuring one affects **new objects only**. Check KMS policies that use an object's ARN (Amazon Resource Name, an AWS resource identifier) as the encryption context, because Bucket Keys use the bucket's ARN. Existing objects need to be copied to start using one.

### Network path

AWS recommends keeping S3 data and EC2 (Amazon Elastic Compute Cloud) instances in the same Region. A **gateway VPC endpoint** gives an Amazon VPC (Virtual Private Cloud, a private network) a route to S3 without an internet gateway or NAT device. **NAT** (network address translation) lets private servers reach outside networks. AWS says gateway endpoints have no additional charge. The endpoint and bucket must be in the same Region, and every route table used by the worker subnets needs the endpoint route.

Do not add or change an endpoint during important queries. AWS warns that this can disconnect open connections. Availability Zone costs are covered in [[03 - Hardware and Sizing on AWS]] and [[04 - Deploying Trino on EKS]].

Keep `s3.cross-region-access=false`, its default, unless you really need access to buckets in other Regions. **Rule of thumb:** use a catalog in the right Region when you can. Compare request time and transfer cost. Enabling the setting makes access possible but doesn't remove the distance or cost.

## Request rates, throttling and cost

### What AWS says

| Fact | AWS wording in short (pages read 2026-12-01) |
|---|---|
| Write-type rate | At least **3,500** `PUT`/`COPY`/`POST`/`DELETE` requests per second for each partitioned prefix |
| Read-type rate | At least **11,000** `GET`/`HEAD` requests per second for each partitioned prefix |
| Meaning of a partitioned prefix | A prefix whose keys S3 has assigned to their own partition as traffic grew. It is not the same as any path you can write. |
| Meaning of `/` | Nothing special. Folder-like paths do not raise the limit on their own. |
| Scaling | Automatic but gradual. Until it finishes, you may get HTTP `503 Slow Down` errors. |
| High traffic on a new prefix | It may be throttled until S3 scales for it. |
| Spreading the load | Use many prefixes that stay the same over time. AWS suggests putting a hash-based character at the **start** of key names. |

> [!warning] Do not use these figures as a fixed limit or a target
> The figures say "at least" and apply to each **partitioned** prefix. A new table path does not automatically get its own full allowance. Older material may give different numbers, so check the AWS page in [Sources](#sources) when you plan. This section applies to general purpose buckets. S3 Express One Zone has its own guidance.

**Listing has its own cost.** The rates above do not name `LIST`. Don't assume that it has the GET/HEAD allowance. Measure listing separately.

### How a Trino cluster causes throttling

Each worker sends S3 requests independently. The total comes from all workers, catalogs, clusters and other applications that use the same keys. Throttling is often caused by:

- A large scan that starts on a path with little recent traffic.
- A scan of many small files.
- Many similar dashboard queries starting at the same time.
- A large write or delete on one part of the bucket.
- Autoscaling that suddenly adds workers.

Fix the cause in this order:

1. **Remove requests.** Improve filters and file layout, combine small files, and cache data that is read again and again.
2. **Smooth the load.** Limit concurrent scans and stagger jobs, as described in [[07 - Workload Management and Multiple Clusters]]. Increase traffic to new paths gradually.
3. **Spread out the keys.** Use a key layout that the table format supports. Do not rename live files by hand, because table metadata points to their exact locations. See [[09 - Table Formats]].
4. **Change the client settings last.** Adding retries or connections does not remove the load. Contact AWS Support if throttling continues after S3 has had time to scale.

### Calculate the cost

`request cost = sum over each request type of (requests / pricing unit × current price for that type, Region and storage class)`

On the AWS pricing page, read 2026-12-01, the price depends on the request type. `LIST` requests cost the same as S3 Standard `PUT`, `COPY` and `POST` requests. `DELETE` requests are free. Reading from S3 Standard-IA (Infrequent Access), One Zone-IA and Glacier Instant Retrieval also has a retrieval charge. The text from that page did not include its rate table, so check the current `GET` and `HEAD` rates yourself.

Also include KMS, data transfer, storage and any endpoint charges. Retries can add billable requests. **Rule of thumb:** use the bucket's request metrics or billing data for cost, not Trino's counters. Trino's `calls` counter counts SDK calls, and one call can include several attempts. Compare the two over the same period.

## File formats and data skipping

Parquet and ORC (Optimized Row Columnar) are **columnar** formats. They store the values of each column together, so a query can often read just the columns it needs. Table formats use them for data files and add their own metadata. Which formats each connector supports is in [[09 - Table Formats]].

| Idea | Parquet name | ORC name |
|---|---|---|
| Large block of rows | **Row group** | **Stripe** |
| One column inside that block | **Column chunk** | One or more **streams** |
| Smaller unit used to skip rows | **Page**, when page indexes exist | **Row group**, usually up to 10,000 rows in files written by Trino |
| File summary | **Footer** at the end of the file | File footer and stripe statistics |

> [!warning] "Row group" means two different things
> A Parquet row group is a large block. An ORC row group is a small set of rows inside a stripe. Make sure you know the format before you compare sizes.

```mermaid
flowchart TD
  q["Query filter"] --> p["1. Skip partitions"]
  p --> f["2. Skip files using table metadata, if available"]
  f --> s["3. Create splits for the files that remain"]
  s --> r["4. Skip Parquet row groups or ORC stripes"]
  r --> g["5. Skip Parquet pages or ORC row groups"]
  g --> v["6. Read the needed columns and filter the rows"]
```

Not every file or connector can use every step. Dynamic filters, which are created while a query runs, can help with several of them. They are covered in [[06 - Query Optimization]].

### How Parquet row groups are skipped

Trino first reads the footer. A split handles a row group only if it contains that group's **start**, so the group is not read twice. This also means that splits smaller than the row groups can be empty: they open the file but find no work.

For the remaining row groups, Trino checks these in order:

1. **Column statistics** in the footer, such as the minimum, maximum and null count. These work best when each row group covers a narrow range of values.
2. The **column index**, if it exists and is enabled. It stores statistics for pages. It can rule out the whole row group, or let Trino skip only some of its pages.
3. A **Bloom filter**, if it exists and is enabled. This small structure can prove that a value is **absent**, but can only say that a value **might** be present. It helps with equality filters on columns with many different values. It is not useful for wide ranges.
4. The **dictionary**, if the column chunk uses only dictionary-encoded pages. A dictionary lists the different values. If none match, Trino can skip the row group.

Trino only goes past step 1 for columns where the extra checks could help. Those checks can read more index or dictionary data. Missing or inaccurate statistics reduce skipping. `parquet.ignore-statistics=true` is a workaround for files with **bad** statistics, not a performance setting.

### How S3 reads are grouped

Trino merges Parquet reads if the gap between them is at most `1MB` and the combined read is at most `8MB`. It splits larger ranges into pieces of up to `8MB`. This reduces the number of requests, but it can read some unneeded bytes between columns. The number of selected columns therefore does not equal the number of requests.

For a file above the small-file limit, Trino first reads up to `48kB` from the end to find the footer. If the footer is larger, it makes another read. **Documented:** a file **smaller than 3 MB is read whole**. Trino loads it into memory. Reading one column of such a file still downloads every column.

### Parquet settings

These reader and writer names are loaded by the Iceberg, Delta Lake, Hive, Hudi and Lakehouse connectors. Loading a writer setting does not mean that the connector can write tables. Hudi's support is covered in [[09 - Table Formats]].

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `parquet.use-column-index` | `true` | **Documented:** this skips pages using column indexes. **Rule of thumb:** keep it on. Turn it off briefly to check whether bad indexes cause a problem. Compare the results and bytes read. | Turning it off can increase the data read and decoded. |
| `parquet.use-bloom-filter` | `true` | **Documented:** this controls whether Bloom filters are used. **Rule of thumb:** keep it on unless checks cost more than they save. Compare the same selective queries. | Off can mean more scanning. On can add reads. The filters must already be in the files. |
| `parquet.max-merge-distance` | `1MB` | **Rule of thumb:** try a higher value when there are many small reads close together and S3 latency is the limit. Compare requests, bytes and time. | Higher values download more unneeded bytes. |
| `parquet.max-buffer-size` | `8MB` | **Rule of thumb:** test a higher value for large sequential reads when request latency is the limit. Compare requests, peak memory and time. | More memory for each read, and longer individual reads. |
| `parquet.small-file-threshold` | `3MB` (maximum `15MB`) | **Rule of thumb:** lower it if queries read few columns from many small files. Test a higher value only if extra requests cost more than the extra bytes. | Higher uses more memory and reads unneeded columns. Lower can add requests. |
| `parquet.footer-read-size` | `48kB` | **Rule of thumb:** raise it if normal footers are often larger than this. Check footer sizes and requests first. | Higher reads more bytes for every normal file. |
| `parquet.max-footer-read-size` | `15MB` | **Documented:** this protects workers from very large footers. **Rule of thumb:** fix the files first. Raise it only to recover known data, then test worker memory. | A large footer can use a lot of memory or crash a worker. |
| `parquet.writer.row-group-size` | `128MB` | **Rule of thumb:** start with the default. Test changes on real scans and filters. | Larger row groups use more writer memory and skip data less precisely. Smaller ones add metadata and can reduce compression. |
| `parquet.writer.page-size` | `1MB` | **Rule of thumb:** keep it unless tests with selective filters show a benefit from smaller pages. Compare bytes, CPU and file size. | Smaller pages add overhead. Larger pages skip data less precisely. |

The Parquet project's guidance (read 2026-12-01) recommends row groups of **512 MB to 1 GB**. This differs from Trino's 128 MB default. **Rule of thumb:** don't copy the general recommendation to Trino without testing, because larger groups use more memory in each open writer. Compare read time, data skipped and writer peak memory.

Don't confuse `parquet.writer.row-group-size` with `target-max-file-size`. The first sets the size of blocks inside a file. The second is a target for the **whole file**.

### How ORC skips data

Trino checks, in order:

1. The file statistics.
2. Which stripes belong to the split. A split handles a stripe if it contains the stripe's start. Trino then checks those stripes' statistics.
3. The statistics of the row groups inside the remaining stripes, plus their Bloom filters if enabled and present.

When all the stripes selected for a read are no larger than the 8 MB tiny-stripe threshold, Trino can group their reads. ORC files written by Trino use these defaults: `32MB` minimum and `64MB` maximum stripe size, up to 10 million rows per stripe, and up to 10,000 rows per row group. Memory limits can make stripes smaller.

| Property (Iceberg, Hive and Lakehouse) | Default | When to change it | Risk |
|---|---|---|---|
| `orc.bloom-filters.enabled` (read the warning below first) | `false` | **Documented:** this uses ORC Bloom filters to skip data. **Rule of thumb:** test `true` when equality filters are selective and the files already contain Bloom filters. Compare bytes and CPU. | Extra index reads can cost more than they save. |
| `hive.orc.max-merge-distance` | `1MB` | **Rule of thumb:** test a higher value when small nearby reads are the limit. Compare requests and bytes. | Reads more unneeded bytes. |
| `hive.orc.max-buffer-size` | `8MB` | **Rule of thumb:** test a higher value for large reads when latency is the limit. Compare memory and time. | Uses more memory per read. |
| `hive.orc.tiny-stripe-threshold` | `8MB` | **Rule of thumb:** fix writers that create tiny stripes before changing it. If you test it, compare requests, bytes and memory. | Higher groups more data into reads, including data that may not be needed. |

The documentation doesn't list the last three properties in this table. Their names come from the code.

> [!warning] The documented ORC names can stop a catalog from starting
> The shared file format page uses names that start with `orc.`, such as `orc.bloom-filters.enabled`. The 484 code uses `hive.orc.` instead, even for Iceberg and Lakehouse. Trino doesn't accept unused catalog properties, so the documented name can stop the catalog from starting. Before you set one, read [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

## File size, small files and splits

Files that are too small add work at every stage: more metadata, more splits, more footer reads, more S3 requests and more scheduling on the coordinator. Compression and encoding may also work less well. Files that are too large make skipping, rewriting and retries less precise. They also take longer to replace if you change only a few rows.

**Rule of thumb: start with files of 128 to 512 MiB for large analytic tables.** This is usually enough data for a full split or more, without making every rewrite huge. Use smaller files when a partition doesn't hold enough data or data must arrive quickly. Test on your own queries. Compare time, number of splits, S3 requests, planning time and the cost of rewriting the files. Don't create large partitions just to reach a size target.

Trino's target of `1GB` is a limit it aims for, **not a promise to create 1 GB files**. A writer that receives only 20 MB can create a 20 MB file. More writers, more partitions and more frequent commits usually mean smaller files. See [[06 - Query Optimization]] for writer scaling, and [[09 - Table Formats]] for combining files.

### Properties differ by connector

| Connector | Maximum or target split size | Target file size for writes | Default compression setting |
|---|---|---|---|
| Iceberg | `iceberg.max-split-size`: **not set**. The table's target is used instead. Iceberg 1.12.0 defaults `read.split.target-size` to 128 MiB. | `iceberg.target-max-file-size`: `1GB` | `iceberg.compression-codec`: `ZSTD` |
| Delta Lake | `delta.max-split-size`: `128MB` | `delta.target-max-file-size`: `1GB` | `delta.compression-codec`: `ZSTD` |
| Hive | `hive.max-split-size`: `64MB`, but **`hive.parquet.max-split-size`: `120MB` for Parquet** | `hive.target-max-file-size`: `1GB` | `hive.compression-codec`: `GZIP` |
| Hudi | `hudi.max-split-size`: `120MB` | No equivalent in its connector configuration | No equivalent in its connector configuration |

A **Lakehouse** catalog can read several table formats. **Documented:** its configuration properties, session properties, table properties and behavior come from the underlying connectors. Use the documentation for the table format you are using. [[09 - Table Formats]] has the details.

> [!warning] Lakehouse can ignore format settings or fail to start
> In the 484 code, formats that share a session property name use the **first definition**, and Hive comes first. Hive's split size and compression can replace other formats' settings. **Other shared properties with different defaults can stop the catalog from loading.** Check the startup log and test each format. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

**ZSTD** (Zstandard) and **GZIP** are compression methods. These settings affect **new files**. They don't rewrite old files, and a table property or session property may choose differently.

Hive sometimes makes its last two splits equal in size, instead of one full split and a small remainder. Some files can't be divided. **Documented:** when `iceberg.max-split-size` isn't set, Trino uses the split size in the Iceberg table properties. A configured value is a target, not a hard limit. The code adds more rules. When Iceberg metadata includes row group positions, the default can be **one split per row group**. Setting `iceberg.max-split-size` (session property: `max_split_size`) also lets Trino merge neighbouring Iceberg tasks from the same file up to that size. Leaving it unset keeps that merging off, even if the table sets its own target. The property is therefore not a prediction for every file.

| Split setting | Default | When to change it | Risk |
|---|---|---|---|
| A connector maximum or target from the table above | See the table | **Rule of thumb:** use smaller splits if there are too few to keep workers busy and the files can be divided. Use larger ones if split scheduling is the limit. Test one connector at a time, through its session property if it has one. | Too small adds footer reads, metadata work and empty splits. Too large reduces parallelism and can increase skew. |
| `iceberg.minimum-assigned-split-weight`, `delta.minimum-assigned-split-weight`, `hive.minimum-assigned-split-weight` and `hudi.minimum-assigned-split-weight` | `0.05` each | **Rule of thumb:** raise it if workers have too many tiny splits queued and use too much memory. Compare queued splits, scan time and memory. | Higher lets fewer tiny splits queue, which can leave workers waiting for work. |

A minimum weight of `0.05` lets about 20 of the smallest splits take the space of one standard split, because 1 ÷ 0.05 = 20. Combining files reduces the real work. Changing split weights only changes how that work is queued.

## Partitioning, sorting and bucketing

| Method | What it does | Good fit | Common mistake |
|---|---|---|---|
| **Partitioning** | Groups rows by partition values, so whole groups of files can be skipped. | A common filter, such as a date, with enough data for each value. | Partitioning by a user ID or another column with very many values, which creates tiny files. |
| **Sorting** | Puts rows with similar values close together, so files, row groups and pages cover narrower ranges. | Selective filters inside a partition. | Expecting sorted files to make every query's final result sorted. |
| **Bucketing** | Uses a hash of a column to put each row into one of a fixed number of groups. | Some selective filters, aggregations and joins, if the table format and query plan can use the buckets. | Assuming that bucketing always avoids an exchange, or choosing far too many buckets. |

**Cardinality** is the number of different values in a column. High-cardinality columns are usually poor choices for direct partitioning, but may be good for sorting or bucketing. Iceberg's partition transforms can reduce the number of groups. They and the settings for each format are in [[09 - Table Formats]].

**Rule of thumb:** use few partition columns, and choose them from real filters. Check the data in a **typical partition per write**, not just the total table size. Then sort by one or two columns that are often filtered. Test both the benefit to reads and the cost of sorting, because sorting uses CPU, memory and sometimes disk during writes. Start with the column that gives the most skipping. A second sort column helps most among rows that have the same first value.

Sorting only within each file leaves overlapping ranges across files, so files may still not be skipped. A broader rewrite can reduce the overlap, but costs more. For skewed keys, all of the methods can leave some groups much larger than others.

## Metastores and catalogs

A **metastore** is a service that stores information about tables, such as their schemas and locations. Iceberg calls its service a **catalog**. That is different from a **Trino catalog**, which is a set of connector settings. Not every metastore stores the same information. Iceberg and Delta Lake also keep important metadata in S3.

| Service | How Trino uses it | Property to choose it | Watch for |
|---|---|---|---|
| **Hive Metastore** (HMS) | A service reached through Thrift, a remote procedure call system | `hive.metastore=thrift` for Hive, Delta Lake and Hudi. `iceberg.catalog.type=hive_metastore` for Iceberg. The Hudi page requires HMS. | Database load, timeouts and locks |
| **AWS Glue Data Catalog** | AWS's managed metadata service | `hive.metastore=glue` for Hive and Delta Lake. `iceberg.catalog.type=glue` for Iceberg. The general metastores page also allows Glue for Hudi, but this file follows the more specific Hudi page. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). | API quotas, throttling, permissions and Region |
| **Iceberg REST catalog** | An HTTP API for Iceberg tables. REST (Representational State Transfer) is a common style of web API. | `iceberg.catalog.type=rest` | Service availability, authentication and catalog limits |
| **Other Iceberg catalogs** | JDBC (Java Database Connectivity) stores the catalog in a database. Nessie and Snowflake have their own services. | `iceberg.catalog.type=jdbc`, `nessie` or `snowflake` | Different features and write support. See [[09 - Table Formats]]. |

Lakehouse chooses its shared metastore with `hive.metastore`, not by using several `iceberg.catalog.type` values. Its limits are in [[09 - Table Formats]].

Fix metadata calls at their source before you cache them for a long time. Use narrow schema searches, avoid huge numbers of partitions, and find tools that list all metadata too often. **Connection pooling is not the same as caching.** More connections let more calls run at once. They don't make any call unnecessary.

### Glue client settings

These Glue names apply to Hive, Delta Lake and Lakehouse when they use Glue, and to Iceberg with its Glue catalog. The `GlueClient` they configure is separate from the S3 client. Unrelated catalogs, including REST catalogs, don't use these settings.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `hive.metastore.glue.max-connections` | `30` | **Rule of thumb:** raise it only if calls wait for local connections while Glue is not throttling. Compare call latency and throttling. | More concurrent calls can use up the Glue API quota. |
| `hive.metastore.glue.max-error-retries` | `10` retries | **Rule of thumb:** reduce metadata calls first. Change it only if a test shows that a different limit improves recovery. | Higher can hide throttling and make planning slow. Lower can make brief problems fail queries. |
| `hive.metastore.glue.partitions-segments` | `5` | **Rule of thumb:** test a higher value if loading partitions from one large table is slow and Glue has spare quota. | More parallel calls and more throttling. |
| `hive.metastore.glue.skip-archive` | `false` | **Documented:** `false` keeps older Glue table versions. Choose the value based on your rollback needs, not just its speed. | `true` means you can't rely on Glue's archived versions for rollback. |

> [!warning] Set `skip-archive` yourself if you need Glue rollback
> The code changes the default to `true` for an Iceberg Glue catalog, so Glue may not keep the old versions you expect. Set it to `false` if you need them. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

**Documented:** `10` means up to **10 retries** for the Glue client. As with S3, the code makes one fewer, and a value of `1` turns retries off. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). The Glue client replaces the delay for **non-throttling** retries with one that starts from a 20 ms base and is limited to 1.5 s. It doesn't replace the SDK's separate delay for throttling errors. `s3.retry-mode` doesn't control Glue.

### Metastore caches

This cache is **in memory, separate for each Trino catalog and only on the coordinator**. The code turns it off on workers because it can't invalidate their copies. It also starts empty after the coordinator restarts.

| Property (connectors that use the shared Hive metastore cache) | Default | When to change it | Risk |
|---|---|---|---|
| `hive.metastore-cache-ttl` | `0s`, so object metadata isn't cached by default | **Rule of thumb:** test `1m` for repeated planning calls if users can accept stale metadata. Compare metastore calls and planning time. | New tables, partitions and schema changes made outside this catalog can be hidden until entries expire. |
| `hive.metastore-stats-cache-ttl` | `5m`. The code can use a longer or shorter time. | **Rule of thumb:** use less time if plans need newer statistics, or more if statistics calls are the proven limit. Compare plans and calls. | Old statistics can lead to a poor plan. |
| `hive.metastore-refresh-interval` | Not set | **Documented:** refreshes old entries in the background after access, but before they expire. **Rule of thumb:** use less time than the cache TTL (time to live, how long an entry stays valid), then check the metastore load. | More background calls. It doesn't make data immediately up to date. |
| `hive.metastore-cache-maximum-size` | `20000` objects | **Rule of thumb:** raise it if the cache evicts useful entries and the coordinator has spare heap. Compare the hit rate, heap and garbage collection. | More coordinator memory. Object count doesn't directly measure memory. |
| `hive.metastore-cache.cache-partitions` | `true` | **Documented:** you can turn it off to avoid inconsistent behavior caused by caching. **Rule of thumb:** with HMS, use `false` if partition changes must be seen sooner and the calls are affordable. | More calls when off. **With Glue, the code rejects `false` and the catalog doesn't start.** See the warning below. |
| `hive.metastore-cache.cache-missing` | `true` | **Rule of thumb:** with HMS, use `false` if new tables made outside Trino must be seen sooner and the extra calls are affordable. | More calls when off. See the Glue warning below. |
| `hive.metastore-cache.cache-missing-partitions` and `hive.metastore-cache.cache-missing-stats` | `false` each | **Rule of thumb:** with HMS, test `true` if repeated calls for missing partitions or statistics are a measured limit. | When on, Trino can take longer to notice new partitions or statistics. See the Glue warning below. |

The documentation doesn't give separate defaults for each connector. In the code, they differ:

- **Hive, Delta Lake and Hudi** use the general defaults. Even when metadata caching is `0s`, the statistics cache can still be on.
- **Iceberg** with Hive Metastore or Glue sets the default statistics cache time to `0s` instead of the documented `5m`. The code says that Iceberg does not use the shared caching wrapper. Don't tune the Hive metastore cache and expect Iceberg planning to improve. Its other catalogs have different caches. See [[09 - Table Formats]].
- **Lakehouse** loads all its table formats into one set of connector settings. Its Iceberg module sets the same `0s` default for the shared statistics cache. Set the value explicitly, then check the startup configuration.
- **Glue** has its own cache implementation, but uses these cache times and size settings. It requires partition caching and all the "missing object" caches to be on.
- **User impersonation** (calling the metastore as the Trino user) uses separate settings for each user. `hive.user-metastore-cache-ttl` defaults to `0s`, so with impersonation the general shared cache isn't used by default. Higher values use a cache for each user.

> [!warning] Don't turn these caches off with Glue
> With Glue, the code requires partition caching and all the "missing object" caches to be on. **Setting any of them to `false`, including the documented default for two of them, stops the catalog from starting.** If you don't set those two, the code uses the value of `hive.metastore-cache.cache-missing`, which is `true` by default. With HMS, set all three "missing" properties to `false` if changes made outside Trino must be noticed sooner and the extra calls are affordable. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

If a metadata change is missing, first check whether it was made through another catalog or outside Trino. Hive and Delta Lake provide `flush_metadata_cache`. Hive can also flush one partition. Use the smallest target that fits, not every table. This doesn't clear the file system cache:

```sql
CALL lake.system.flush_metadata_cache(
  schema_name => 'sales',
  table_name => 'orders'
);
```

Here, `lake` must be a Hive or Delta Lake catalog. Don't assume that the other connectors have the same procedure.

### Hive file listing cache

This is another cache, separate from the metastore and data caches. **Hive** can cache directory listings **between queries** for tables selected with `hive.file-status-cache-tables`. The default list is empty, so this shared cache is off. Selected listings are kept for `1m`, with a `1GB` size limit.

**Rule of thumb:** use it only for tables where listings are slow and new files may appear late. Compare listing calls and time to see new files. Even when this cache is off, Hive has a separate cache for each transaction, limited to `100MB` in total. These Hive-only names don't control listings for the Iceberg, Delta Lake or Hudi connectors.

## File system cache on local NVMe

The file system cache keeps pieces of S3 files near the workers, so later queries can avoid some S3 reads. **NVMe** (Non-Volatile Memory Express) is a fast interface for solid-state disks. Many AWS instance types offer NVMe disks as **instance store**, storage attached to the host that does not outlast the instance. [[03 - Hardware and Sizing on AWS]] covers choosing them.

This cache stores **file data**. It does not store query results, replace memory, or speed up joins directly. It is also separate from spill, the exchange manager and the metastore cache.

### Two cache managers

| Manager | Where it stores data | What it is for | How it is loaded |
|---|---|---|---|
| `alluxio` | Local disk. It uses the Alluxio library inside Trino, so it doesn't need a separate Alluxio cluster. | Table data for catalogs with `fs.cache.enabled=true`. It also serves their metadata reads on the coordinator. | You must list it in `cache-manager.config-files`. |
| `memory` | Java heap, on the coordinator | **Documented:** metadata files read during query planning, for catalogs that don't cache table data. For Iceberg, `iceberg.metadata-cache.enabled` controls it and defaults to `true`. | Loaded automatically, unless listed with your own settings |

The memory manager is loaded on every server, but this use is limited to the **coordinator**. Cached metadata uses coordinator heap. The cache page doesn't limit this to certain connectors, but the code uses it only for Iceberg and Lakehouse. Don't expect it to speed up planning for other catalogs. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

> [!warning] Do not copy the old catalog settings
> In Trino 484, put directories, sizes, page size and TTL in a **cache manager file on every server**. Set only `fs.cache.enabled=true` in each catalog that should use the disk cache. Use the same cache manager configuration on all servers, including the coordinator. If a catalog enables the cache but a server has no suitable manager, the catalog fails to start.

**Documented:** table data caching is available for **Iceberg, Delta Lake and Hive**. The code also loads the cache for Hudi and Lakehouse, but they aren't on this list, so don't rely on it for them. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### What happens on a read

```mermaid
flowchart LR
  split["Split from a file"] --> worker["A preferred worker, or a less busy worker"]
  worker --> hit{"Is the next page cached?"}
  hit -->|"Yes"| disk["Read from local disk"]
  hit -->|"No"| s3["Read the rest of the range from S3"]
  s3 --> save["Store full cache pages"]
  save --> result["Return the data"]
  disk --> result
```

1. **Documented:** with the cache on, Trino prefers a fixed set of workers for each **file**. The code uses an affinity key for each split, as the warning below explains.
2. The default number of preferred workers is `2`. In the code, when workers change, only the keys assigned to the affected workers should move.
3. **Documented:** if the preferred workers are too busy, the split and its caching move to a less busy worker. Those reads can create cached copies elsewhere. The default scheduler in the code works differently.
4. For each read, the worker uses cached pages from the start of the range until it reaches a missing page. It reads **the rest of that range from S3**, even if some later pages are cached, and saves the pages it read. It doesn't use other workers' disks.
5. Alluxio's default is to write cache pages as part of the read, **not in the background**. A slow disk can therefore slow a cache miss.

> [!warning] Don't plan capacity on the documented move to other workers
> In Trino 484's default `uniform` scheduler, the code treats active preferred workers as the only candidates. If they are full, the split **waits**. Another worker is used only if none of them can be selected, for example because they have left. This can overload workers that hold popular data while others are idle. The affinity key uses the file path, the split's **offset** and its **length**, not just the file. Fault-tolerant execution with `TASK` retries assigns work differently. See [[05 - Scaling, Upgrades and Fault Tolerance]] and [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Because the key in the code includes the split's position and size, changing the maximum split size can move work to workers with a cold cache. Adding or replacing workers can also make part of the cache cold. **Rule of thumb:** compare cache changes with the same workers and split settings, after a warm-up run.

Cache identifiers, which decide whether cached data matches a file, also differ:

| Connector | Identifies a file by | Important effect |
|---|---|---|
| Iceberg | Its location | This suits files that never change. Overwriting a file at the same path can leave old data in the cache. |
| Delta Lake | Its location, excluding several changing metadata files | This has the same limit for overwritten data files. |
| Hive, Hudi and Lakehouse | Location, modification time and length | A changed file normally gets a new identifier. Getting the values may need a `HEAD` request if Trino doesn't already have them. |

Lakehouse uses the shared default here, **even for its Iceberg and Delta Lake tables**.

> [!danger] Invalidating a file does not remove its disk pages
> Alluxio's invalidation method in 484 does nothing. Old pages leave only through **TTL or size-based eviction**. Never overwrite Iceberg or Delta Lake data files at the same path. If Delta tables are deleted and recreated at the same path, consider `delta.fs.cache.disable-transaction-log-caching=true` (default `false`) for their log files. It doesn't protect overwritten data files. Use normal, uniquely named files instead.

The disk cache contains **copies of table data**. Anyone with access to the host or cache volume may be able to read it outside Trino. Plan disk encryption, pod access and clean-up with that in mind. See [[13 - Authorization, Secrets and AWS Permissions]].

### Cache settings

The first five properties go in the **Alluxio cache manager file**, not in a catalog:

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `fs.cache.directories` | Required | **Documented:** use existing, writable directories on fast, local, dedicated disks on every server. | A missing mount can put the cache on the root disk. Directory or permission errors can stop startup. |
| `fs.cache.max-sizes` | None. Set this **or** percentages, not both. | **Rule of thumb:** use it when the disks for each server type have the same known size. Leave free space and watch disk use. Give one value for each directory. | Too large can fill the disk. Too small causes constant replacement. |
| `fs.cache.max-disk-usage-percentages` | None. Set this **or** sizes, not both. | **Rule of thumb:** use it when server disks differ in size. Start at 80 percent of a disk used only by the cache, then watch its free space. | It uses the disk's **total** size, not its free space. Directories on the same disk each count the whole disk. |
| `fs.cache.ttl` | `7d` | **Rule of thumb:** shorten it to limit how long old copies stay, or lengthen it if useful pages expire while there is space. Compare the hit ratio and evictions. | Shorter means more S3 reads. Longer keeps copies for longer, including stale data. Alluxio checks for expired pages every hour by default, so removal isn't instant. |
| `fs.cache.page-size` | `1MB` (`64kB` to `15MB`) | **Documented:** larger pages can transfer too much, while smaller pages can mean more downloads. **Rule of thumb:** keep `1MB` unless tests of your typical column reads show a benefit. | Large pages waste space and network on small reads. Small pages increase requests and cache metadata. |

| Property | Where and default | When to change it | Risk |
|---|---|---|---|
| `cache-manager.config-files` | Server configuration. Empty, with the memory manager loaded automatically. | **Documented:** list the Alluxio file on every server to use the disk cache. | A missing file or wrong path stops startup. |
| `fs.cache.enabled` | Catalog file: `false`. Documented for Iceberg, Delta Lake and Hive. | **Rule of thumb:** enable it for catalogs where the same remote data is often read and S3 is a measured limit. Compare cold and warm runs. | Writes cached data to disk, and scans of cold data can become slower. |
| `node-scheduler.cache-preferred-hosts-count` | Coordinator configuration: `2` | **Documented:** a higher value spreads work and helps when nodes fail. **Rule of thumb:** test `3` if workers that hold popular data are busy while others are idle. Compare the balance, scan time and hit ratio. | More copies use more total cache space. |
| `fs.memory-cache.max-size` | Memory cache manager: 2 percent of maximum heap | **Rule of thumb:** raise it only if metadata files are often replaced and the coordinator has spare heap. | Less coordinator heap for planning and other work. |
| `fs.memory-cache.max-content-length` | Memory cache manager: `8MB` (maximum `15MB`) | **Rule of thumb:** raise it if metadata files over 8 MB are read often. Lower it if large files keep replacing useful small ones. Compare the hit rate and heap. | Large files can replace many small ones. A lower limit means larger metadata files are read from storage each time. |
| `fs.memory-cache.ttl` | Memory cache manager: `1h` | **Rule of thumb:** lengthen it only if useful metadata expires before it is read again. Compare the hit rate and heap. | Uses heap for longer, up to its size limit. |

> [!warning] Put the memory cache settings in a cache manager file
> The Iceberg page calls the three `fs.memory-cache.*` properties catalog properties. The more specific cache page puts them in a cache manager file, as this table does, and the code reads them there. In a catalog file, they're unused and can stop the catalog from starting. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Keep `node-scheduler.optimized-local-scheduling=true`. This default lets the normal scheduler use preferred workers. Turning it off stops the cache affinity key from directing splits there.

### NVMe and Kubernetes

Instance store data survives an instance **reboot**, but not a stop, hibernation or termination. AWS says it also doesn't survive failure of the underlying disk. That is acceptable for this cache, because S3 still has the source files. It also means that autoscaling and node replacement can produce cold caches and extra S3 traffic.

A pod can also move to another Kubernetes node. Whether it finds existing data depends on the volume. Alluxio's default can restore cache information in the background at startup, but don't count on a warm cache after a pod or node is replaced.

**Documented:** don't use the root disk. Use dedicated storage that is local to each server. **Rule of thumb:** don't share a nearly full disk between the cache and spill, because either can use the space or bandwidth the other needs. If you must share one, set limits for both, keep free space and test them together.

For disk preparation, Karpenter (which adds Kubernetes nodes automatically) and scheduling, use [[04 - Deploying Trino on EKS]]. Check that each directory is really on the NVMe disk. A `hostPath` directory (a directory on the Kubernetes node) can exist on the root disk even when the NVMe disk is not mounted.

### Is the cache worth it?

It is most useful when **the same data is read again**, and S3 reads are slow, expensive or limited by network throughput. It helps less when each query reads new data, joins use most of the time, or local disk is no faster than S3 access. A high hit ratio alone does not prove it is worth the cost.

Test these three cases with the same queries and workers:

1. **No disk cache:** use separate test catalogs or restart with a planned configuration change.
2. **Cold cache:** use new data, or replace test nodes. Never delete live cache files by hand.
3. **Warm cache:** run the same queries again, then run the real mix of queries at its normal concurrency.

Compare query times, S3 bytes and requests, disk bandwidth and wait times, CPU, and the cost of the NVMe instances. Include worker replacement in the test if you use autoscaling or Spot instances.

## Worked examples

> [!info] How these examples were made
> All the examples are **illustrative**. They use Trino 484's documented defaults, or the code's where the documentation says nothing. They also use AWS SDK 2.55.12 and Helm chart 1.45.0, plus the AWS pages read on 2026-12-01. Table sizes, worker counts and prices are made up. They are planning arithmetic, not benchmark results.

### 1. Connections across a cluster

With 20 workers, 3 S3 catalogs and the default 500 connections:

`20 workers × 3 catalogs × 500 = 30,000 possible worker connections`

The coordinator adds up to `1 × 3 × 500 = 1,500`, for a total limit of **31,500**. This is a maximum, not the normal number in use. If you double the setting to 1,000, the limit becomes **63,000**. S3 doesn't limit connections to the bucket, but proxies, NAT devices, the operating system or a firewall might. More connections can also increase S3 request rates.

### 2. How long a throttled request can wait

Assume that every attempt is throttled immediately, the mode is `LEGACY`, and S3 doesn't suggest a longer delay. The documented default of 20 retries means 20 delays, one before each retry.

| Delays | Longest total wait |
|---|---|
| First 6: 0.5 + 1 + 2 + 4 + 8 + 16 | 31.5 s |
| Last 14: 14 × 20 | 280 s |
| **Total** | **311.5 s** |

Because each delay is chosen from the upper half of its range, the total is between about **155.75 and 311.5 seconds**. **Code behaviour:** the code makes only 19 retries. That means 13 waits of up to 20 s, for a total of `31.5 + 260 = 291.5` s at most, or at least about 145.75 s. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). This excludes the time taken by the requests themselves. Many S3 requests can wait at the same time, so don't add all their waits together to estimate the query time. Raising the setting to `21` adds one more wait of 10 to 20 s in this example.

### 3. Small files versus larger files

Both layouts store **1 TiB** of Parquet data. The query reads 25 percent of the bytes, and all its requests go to one partitioned prefix that can serve 11,000 reads per second. Ignore listing, retries, table metadata and cache hits.

| | 1 MiB files | 256 MiB files |
|---|---|---|
| Files | 1,048,576 | 1 TiB ÷ 256 MiB = 4,096 |
| Data downloaded | **1 TiB**, because files smaller than 3 MiB are read whole | About 256 GiB of column data, plus footers |
| `GET`s for data | At least 1 per file = 1,048,576 | If every read is 8 MiB: 256 GiB ÷ 8 MiB = 32,768 |
| `GET`s for footers | Included in the whole-file read | 4,096 files × 2 splits of 128 MiB = 8,192, if each footer fits in one read |
| Total planned `GET`s | **1,048,576** | **40,960** |
| Minimum time from the request rate alone | 1,048,576 ÷ 11,000 = **95.3 s** | 40,960 ÷ 11,000 = **3.7 s** |

Here, the small-file layout needs **25.6 times as many requests** and downloads four times as many data bytes. The second column also assumes that both splits in every file find work. Its reads could be smaller than 8 MiB, which would raise the count. The time shown is not a query-time estimate. Network and CPU can be slower, and real S3 capacity may be different.

With a made-up price of `$P` per 1,000 `GET` requests, the costs are `1,048.576 × $P` and `40.960 × $P`. Use a current price, and include retries and other charges.

### 4. Memory for open uploads

Suppose a worker writes to 40 S3 files at the same time, with the default 32 MiB part size. Each can hold one part that it is filling and one that is uploading:

`40 files × 2 parts × 32 MiB = 2,560 MiB = 2.5 GiB`

Writers, formats and allocation need more memory on top of this. Increasing the part size to 64 MiB raises the approximate upload memory to **5 GiB**.

A 1 GiB file needs `1,024 ÷ 32 = 32` part uploads. Starting and completing the upload add 2 more, so there are **34 successful S3 requests**. With 64 MiB parts, it needs 16 + 2 = **18**. This saves requests but uses more memory.

### 5. Size a disk cache

Assume 6 TiB of popular data and 20 workers. To leave room for one copy on each of two preferred workers, plan for:

1. Cached data, including copies: `6 TiB × 2 = 12 TiB`
2. Per worker: `12 TiB × 1,024 ÷ 20 = 614.4 GiB`
3. Cache disk if 80 percent can be used: `614.4 ÷ 0.8 = 768 GiB`

This assumes that the data is spread evenly. Popular splits, cache overhead, changing workers and reads on other workers can make this too small. The doubled figure is a **planning allowance**: two preferred workers do not guarantee two full copies. If only 400 GiB of cache is available per worker, the cluster's total is `20 × 400 = 8,000 GiB`, or about **7.8 TiB**. It might hold one copy of the popular data, but not two. Use a measured hit ratio to decide whether more space is worth the cost.

### 6. Configure the cache with Helm

> [!info] Illustrative Helm values
> These partial values use Helm chart 1.45.0 and Trino 484. The Glue catalog, Region, bucket access and paths are examples. They are not a complete deployment.

Before you use this pattern, make sure that **each Kubernetes node that can run these pods, including the coordinator's node,** has a separate disk mounted at `/mnt/nvme`. Its `/mnt/nvme/trino-cache` directory must exist. Trino must be able to write to it. Chart 1.45.0 runs as user and group 1000 by default. `type: Directory` only checks that the directory exists. It does **not** prove that the disk is mounted.

```yaml
# helm-values
additionalConfigProperties:
  - cache-manager.config-files=/etc/trino/cache-manager-alluxio.properties

coordinator:
  additionalConfigFiles:
    cache-manager-alluxio.properties: |
      cache-manager.name=alluxio
      fs.cache.directories=/cache
      fs.cache.max-disk-usage-percentages=80
      fs.cache.ttl=7d
      fs.cache.page-size=1MB
  additionalVolumes:
    - name: file-cache
      hostPath:
        path: /mnt/nvme/trino-cache
        type: Directory
  additionalVolumeMounts:
    - name: file-cache
      mountPath: /cache

worker:
  additionalConfigFiles:
    cache-manager-alluxio.properties: |
      cache-manager.name=alluxio
      fs.cache.directories=/cache
      fs.cache.max-disk-usage-percentages=80
      fs.cache.ttl=7d
      fs.cache.page-size=1MB
  additionalVolumes:
    - name: file-cache
      hostPath:
        path: /mnt/nvme/trino-cache
        type: Directory
  additionalVolumeMounts:
    - name: file-cache
      mountPath: /cache

catalogs:
  lake: |
    connector.name=iceberg
    iceberg.catalog.type=glue
    hive.metastore.glue.region=eu-west-1
    fs.s3.enabled=true
    s3.region=eu-west-1
    fs.cache.enabled=true
```

Both server types need the **same cache manager settings**. The coordinator can use a smaller disk, because the 80 percent setting uses each disk's own size. If both pods can run on the same Kubernetes node, they must not share this directory. Keep them apart or give each pod its own storage. Also check your cluster's rules for `hostPath`, because it gives pods access to files on the node. [[04 - Deploying Trino on EKS]] covers safer storage choices, scheduling, credentials and a complete deployment.

Changing a mounted cache file or catalog file needs a planned server restart in this static setup. Don't give workers different settings during that change. Because the default memory cache manager is loaded automatically, the example doesn't list it. This catalog still uses Alluxio for coordinator metadata reads, because its disk cache is on.

## Recommended starting points

| Area | Start with | Why, and when to change it |
|---|---|---|
| S3 access | `fs.s3.enabled=true`, the correct `s3.region` and no cross-Region access | Uses the native S3 support and keeps data close. Check an endpoint route from every worker subnet. |
| S3 connections and retries | Default `500` connections, `20` retries and `LEGACY` | **Rule of thumb:** this gives you a baseline. Change one setting only after you find the limit. Compare throttling, waits and failures under the same load. |
| File size | 128 to 512 MiB for large analytic tables | **Rule of thumb:** balances file work and flexibility. Adjust it using measured scans, writes and rewrite costs. |
| Parquet row groups | Default `128MB` | **Rule of thumb:** the default avoids extra writer memory until tests show that a change helps. Compare reads, data skipping and memory. |
| ORC Bloom filters | Leave reads off (`false`) | **Rule of thumb:** turn them on only when existing filters help selective queries. Compare bytes and CPU. |
| Data layout | Few partitions based on common filters, then sort by a selective filter column | **Rule of thumb:** this avoids tiny partitions and improves file-level skipping. Test both reads and writes. |
| Metastore cache | Keep connector defaults, with no long metadata cache time | **Rule of thumb:** up-to-date metadata is safer. Test `1m` only when calls are the limit and stale metadata is acceptable. |
| File cache | Off until repeated reads are proven, then use dedicated NVMe on every server and the same settings | **Rule of thumb:** it avoids extra disks that don't help. Compare cold, warm and normal mixed workloads. |
| Incomplete uploads | Set a lifecycle rule that is longer than your longest write | **Documented:** AWS recommends a rule. **Rule of thumb:** check job durations so the rule does not stop active uploads. |

Security and storage choices can't be reduced to one safe default. Choose encryption, storage classes and sharing rules from your requirements.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Throttling counter rises and scans slow down. Some queries fail with `SlowDown`. | Too many requests to a partitioned prefix, often from small files or a sudden increase in load | Reduce requests, smooth out the load and give S3 time to scale. Then review key layout. Don't start by adding connections or attempts. |
| Requests wait for a connection, then time out, while S3 itself has few errors. | The connection pool is full. Waiting for a connection has a 10 s SDK limit. | Find slow or excess requests first. Raise the pool slightly only if the network, CPU and S3 have room. |
| A query appears stuck for minutes after S3 errors. | Many requests are using long retry delays | Check SDK retries and throttling. Fix the source of the load. Consider fewer retries only as a deliberate way to fail sooner. |
| Reading one column downloads almost the full table. | Parquet files are smaller than 3 MB, or the file layout leaves little data to skip | Combine small files. Review filters, sorting and row groups. |
| Many splits do little work. | Splits are smaller than row groups, or there are many tiny files | Check both sizes. Combine files, then test the right connector split setting. |
| Planning is slow before scans begin. | Too much metadata, partition listing or metastore work | Find the slow service. Reduce tables, partitions and files scanned, then consider suitable caching. |
| A new Hive partition or file isn't visible. | Old metastore entry or a separate Hive file listing cache | Check both caches and their times. Flush the smallest affected part of the metastore cache, or wait for listings to expire. |
| The catalog won't start after caching is turned on. | Missing Alluxio manager, bad path or missing directory permissions on one server | Check the config file, mount and access on the coordinator **and** every worker. |
| A Glue catalog won't start after partition caching or missing-object caching is turned off. | Code behaviour: the Glue cache rejects those values, even though the documentation allows them | Remove the `false` values. Use a short cache time if freshness is the concern. |
| A catalog won't start after an `orc.*` or `fs.memory-cache.*` property was added | Code behaviour: these documented names or locations aren't used by the catalog | Check both names in [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484), then check the startup log. |
| A Lakehouse catalog fails with `Conflicting session property` | Code behaviour: some shared properties need matching defaults | Make the values the same, or use separate connectors. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |
| Some workers are busy while others are idle, and cached splits wait. | Code behaviour: popular data is tied to only a few preferred workers. The documentation says work moves elsewhere. | Measure the imbalance. Test a preferred count of `3`, and allow for more copies. |
| The hit ratio falls after scaling or a change to split size. | New workers, replaced disks or different affinity keys created cold cache data | Warm up before comparing. Keep workers and split settings stable during the test. |
| The node's root disk fills up. | The cache path isn't on the intended disk, or it uses a percentage of the wrong disk | Stop placing cache work there safely, then fix the mount, limits and node preparation. Don't just delete active cache files. |
| Old data is returned after files were overwritten at the same path. | Iceberg and Delta cache keys don't include a file's modification time, and Alluxio doesn't invalidate pages | Stop overwriting files. Restore correct, uniquely named files using the table format's recovery process. Plan a controlled cache reset if needed. |
| Writing to many partitions uses too much worker memory. | Many open files, each with upload and format buffers | Reduce open partitions and files. Consider a smaller S3 part size, then test requests and memory. |
| S3 storage costs rise, but there are no new visible objects. | Parts remain from incomplete uploads | Check incomplete uploads. Add a lifecycle rule that does not interrupt active writes. |

## Debugging

Start with **one slow query and one time range**. Compare it with a healthy run of the same query. Don't change retries, split sizes, file layout and cache settings all at once.

### Find the limit

1. **Check where time is spent.** Use the Web UI and `EXPLAIN ANALYZE VERBOSE` to compare planning, scan time, rows, input bytes and splits. `EXPLAIN ANALYZE` **runs the query**, including any writes. See [[06 - Query Optimization]].
2. **Check for queueing.** Compare leased and available S3 connections with pending requests and wait times. In the code, a split may also be waiting for its preferred workers or a full scheduling queue, not S3.
3. **Check S3 errors.** Compare Trino's SDK retries, throttling errors, server errors and latency with bucket metrics. AWS suggests CloudWatch request metrics, S3 Storage Lens advanced metrics or server access logs for 503 responses. Some have an extra cost.
4. **Check the files.** Find the number of files, size range, row group or stripe size, and how much each filter skips. An average can hide thousands of tiny files.
5. **Check metadata calls.** Split planning delays into metastore, S3 metadata and table-format work. Check Glue or HMS errors, time and limits.
6. **Check the cache.** Compare bytes from cache and S3, disk wait time, free space and worker changes. A high lifetime hit ratio can hide a recent problem.
7. **Change one thing and compare.** Use the same data version, queries, worker count and concurrency. Record both cold and warm results.

### Metrics

JMX (Java Management Extensions) provides metrics from Java programs. Assuming a catalog named `lake` and the default naming settings:

| What to check | MBean (a named group of JMX values) | Main values |
|---|---|---|
| S3 calls for Iceberg, Delta Lake, Hive or Lakehouse | `io.trino.filesystem.s3:type=S3FileSystemStats,name=lake` | Total and per-operation calls, failures, retries, throttling errors, server errors and latency |
| S3 connection pool | The same S3 MBean, under `HttpClientStats` | Available and leased connections, pending requests and time to get a connection |
| Disk cache | `io.trino.blob.cache.alluxio:type=AlluxioCacheStats,name=lake` | `HitRatio`, `CacheReads` and `ExternalReads` |
| Memory cache for metadata | `io.trino.blob.cache.memory:type=MemoryBlobCacheStats,name=lake` | Memory cache statistics for that catalog |

Hudi doesn't use the same connector naming module, so find its S3 MBean instead of assuming this name. Metrics are **separate for each server**, so check them all.

`HitRatio` is the fraction of **bytes** served from the disk cache since those counters began. Use changes in `CacheReads` and `ExternalReads` for a recent period. `ExternalReads` can include extra bytes read to fill whole cache pages, so it isn't exactly the number of bytes the query asked for.

Only use this query if a JMX catalog named `jmx` already exists and your access is approved. The connector uses lowercase names, with the properties sorted:

```sql
SELECT *
FROM jmx.current."io.trino.filesystem.s3:name=lake,type=s3filesystemstats";
```

It returns a row for each server that has the MBean. Start with `SELECT *` to find the exact column names. [[14 - Monitoring and Troubleshooting]] covers collecting metrics safely and setting alerts.

### Read the pattern

| What you see together | Most likely next step |
|---|---|
| High pending S3 requests, rising connection wait time and little throttling | Check for slow requests and the pool limit, then worker resources. |
| High throttling, retries and latency | Find the keys, jobs and files that cause the load. Reduce or spread requests. |
| High input bytes, but few useful rows | Check filters, partitions, sorting, statistics, row groups and tiny files. |
| Low input bytes, but many requests | Check small files, file metadata and separate small reads. |
| Cold reads are slow, but warm reads are fast | S3 reads are likely part of the problem. Test whether the repeated use justifies the cache cost. |
| Warm reads are slow, even with a high hit ratio | Check disk wait time, decoding CPU, joins, memory and exchanges. |
| Planning is slow, but scans are normal | Check the metastore, table metadata, partitions and coordinator. |
| Some workers are idle while preferred workers are full | This matches the code, not the documentation. Check affinity, popular data and the preferred count. |

### Where documentation and code differ in 484

The main text follows the documentation. This table shows where 484's code behaves differently. Documentation pages are under `docs/src/main/sphinx/`. `HIVE` means `plugin/trino-hive/src/main/java/io/trino/plugin/hive`, and `ICE` means `plugin/trino-iceberg/src/main/java/io/trino/plugin/iceberg`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| `s3.max-error-retries` | The maximum number of **retries**, `20` by default (`object-storage/file-system-s3.md`). | Passes the value to the SDK as `maxAttempts`, which includes the first attempt (`lib/trino-filesystem-s3/src/main/java/io/trino/filesystem/s3/S3FileSystemLoader.java`, SDK 2.55.12). The default is **19 retries**. | **A value of `1` means no retries.** To get a given number of retries, add 1 to the setting and test it. |
| `hive.metastore.glue.max-error-retries` | The maximum number of **retries**, `10` by default (`object-storage/metastores.md`). | Also passed as `maxAttempts`, so the default is **9 retries** (`HIVE/metastore/glue/GlueMetastoreModule.java`). | Glue calls fail one retry sooner, and `1` means no retries. |
| ORC and Parquet names | `orc.time-zone`, `orc.bloom-filters.enabled`, `orc.read-legacy-short-zone-id` and `parquet.time-zone` (`object-storage/file-formats.md`). | All three ORC names have a `hive.` prefix in the code (`HIVE/orc/OrcReaderConfig.java`, `HIVE/HiveConfig.java`). The Parquet time zone is `hive.parquet.time-zone` for Hive and `delta.parquet.time-zone` for Delta Lake (`HIVE/HiveConfig.java`, `plugin/trino-delta-lake/src/main/java/io/trino/plugin/deltalake/DeltaLakeConfig.java`). | **The documented names can stop a catalog from starting.** Check the property name in your version first. |
| Small Parquet files | Files **below** the threshold are read whole (`object-storage/file-formats.md`). | Files **at** the threshold can also be read whole (`HIVE/parquet/ParquetPageSourceFactory.java`). | This makes a difference only when a file is exactly at the limit. |
| Missing partition and statistics caches | `cache-missing-partitions` and `cache-missing-stats` default to `false` (`object-storage/metastores.md`). | If they aren't set, they use `cache-missing`, which is `true` by default (`lib/trino-metastore/src/main/java/io/trino/metastore/cache/CachingHiveMetastoreConfig.java`). | Missing partitions and statistics can be remembered by default. With HMS, set them explicitly if this matters. |
| Glue cache settings | Partition caching can be turned off. Missing-object caching has settings, and two of them default to `false`. The page doesn't exclude Glue (`object-storage/metastores.md`). | All four settings must be `true` with Glue (`HIVE/metastore/glue/GlueMetastoreModule.java`). | **A `false` value stops a Glue catalog from starting.** |
| `hive.metastore-stats-cache-ttl` | `5m` (`object-storage/metastores.md`). | Uses the larger of `5m` and the metadata cache time (`CachingHiveMetastoreConfig.java`). Iceberg's HMS and Glue modules use `0s` (`ICE/catalog/IcebergHiveMetastoreModule.java`), which Lakehouse also loads. | Set the value yourself if you need a fixed time, and check it after startup. |
| `hive.metastore.glue.skip-archive` | `false` (`object-storage/metastores.md`). | Iceberg changes the default to `true` (`ICE/catalog/glue/IcebergGlueCatalogModule.java`). | **Old Glue table versions may not be kept.** Set it to `false` if you need them. |
| Hudi metastore | The docs disagree. The Hudi page requires Hive Metastore (`connector/hudi.md`), but the general page also allows Glue (`object-storage/metastores.md`). | The shared metastore setting accepts `thrift` and `glue` (`HIVE/metastore/MetastoreTypeConfig.java`). | The main text follows the Hudi page. Test Glue before you rely on it. |
| Iceberg LZ4 compression | `iceberg.compression-codec` and `compression_codec` list LZ4, with no file format limit (`connector/iceberg.md`). | LZ4 is rejected for Parquet and Avro (`ICE/IcebergTableProperties.java`, `ICE/IcebergAvroFileWriter.java`). | **Table creation or writes can fail.** The documented default is ZSTD. |
| Lakehouse settings | Session and configuration properties, and their behavior, come from the underlying connectors (`connector/lakehouse.md`). | The first definition of a shared session property wins: Hive, Iceberg, Delta, then Hudi. Default values can differ for `max_split_size`, `dynamic_filtering_wait_timeout` and `compression_codec`. Other different defaults cause `Conflicting session property` (`plugin/trino-lakehouse/src/main/java/io/trino/plugin/lakehouse/LakehouseSessionProperties.java`). | **The catalog may not start**, and some Iceberg and Delta settings may have no effect. [[09 - Table Formats]] explains how to check them. |
| Iceberg split size | If `iceberg.max-split-size` isn't set, the split size in the table properties is used (`connector/iceberg.md`). | Row group positions in the metadata can give one split per row group. Setting the property also turns on merging of neighbouring tasks (`ICE/IcebergSplitSource.java`). | Split sizes can be smaller than the table's target. Check the actual split count. |
| Busy preferred workers | Work and caching move to a less busy worker (`object-storage/file-system-cache.md`). | The default `uniform` scheduler uses only active preferred workers, so a split waits if they're full (`core/trino-main/src/main/java/io/trino/execution/scheduler/UniformNodeSelector.java`). | Popular data can overload a few workers. Test a higher preferred count, which uses more cache space. |
| What gets preferred workers | A fixed set of workers for each file (`object-storage/file-system-cache.md`). | For each split, based on its path, offset and length (`lib/trino-filesystem/src/main/java/io/trino/filesystem/cache/CacheSplitAffinityProvider.java`). | One large file can be spread across many workers. A different split size can make the cache cold. |
| Memory cache connectors | Used for metadata files in catalogs that don't cache table data, with no connector list (`object-storage/file-system-cache.md`). | Turned on only for Iceberg and Lakehouse (`ICE/IcebergConnectorFactory.java`, `LakehouseFileSystemModule.java`). The Hive, Delta Lake and Hudi factories turn it off. | Don't expect it to reduce metadata reads for Hive, Delta Lake or Hudi. |
| Disk cache connectors | Iceberg, Delta Lake and Hive (`object-storage/file-system-cache.md`). | Hudi and Lakehouse also load the file system module, and Hudi splits get preferred workers (`HudiConnectorFactory.java`, `LakehouseFileSystemModule.java`). | `fs.cache.enabled` can work for these connectors, but it isn't documented. Don't rely on it. |
| `fs.memory-cache.max-content-length` | The docs disagree. The Iceberg page says `15MB` (`connector/iceberg.md`). The cache page says `8MB`, with a maximum of `15MB` (`object-storage/file-system-cache.md`). | `8MB` (`plugin/trino-blob-cache-memory/src/main/java/io/trino/blob/cache/memory/MemoryBlobCacheConfig.java`). | The main text uses the cache page, because it's more specific and gives the limit. Metadata files over 8 MB aren't cached unless you raise the limit. |
| Where `fs.memory-cache.*` goes | The docs disagree. The Iceberg page calls these catalog properties (`connector/iceberg.md`). The cache page puts them in a cache manager file (`object-storage/file-system-cache.md`). | They're read only from the memory cache manager's configuration (`plugin/trino-blob-cache-memory/src/main/java/io/trino/blob/cache/memory/MemoryBlobCacheManagerFactory.java`). | The main text follows the cache page. **Putting them in a catalog file can stop that catalog from starting.** |

## Checklist

- [ ] The S3 bucket, endpoint and workers are in the intended Region, and every worker subnet has the right S3 route.
- [ ] I counted possible S3 connections across all servers and catalogs.
- [ ] I know that the documentation says up to 20 retries for S3 and 10 for Glue, but the code makes one fewer of each. I haven't set either to `1` unless I want no retries.
- [ ] I checked current AWS request guidance, and didn't treat each `/` path as a partitioned prefix.
- [ ] I measured file counts and size ranges, not just the average file size.
- [ ] I checked both Parquet row groups or ORC stripes **and** split sizes.
- [ ] Partition columns match common filters, and typical partitions have enough data per write.
- [ ] I compared the read benefits of sorting with its extra write cost.
- [ ] I checked the exact property names for each connector, including the difference between `orc.*` and `hive.orc.*`.
- [ ] I know which caches each catalog uses, how old their data can be and where each one is stored.
- [ ] If disk caching is on, every server has the same cache manager settings and a writable, dedicated disk.
- [ ] I tested cold, warm and normal mixed workloads, including worker replacement.
- [ ] Dashboards include S3 errors and connection waits, plus disk cache use if it is enabled.
- [ ] A lifecycle rule removes incomplete uploads without stopping the longest normal writes.
- [ ] I can undo each tuning change and compare it with a baseline.

## Sources

**Trino 484 source and documentation** (paths are relative to the Trino repository at tag `484`):

- S3: `docs/src/main/sphinx/object-storage/file-system-s3.md`, and `S3FileSystemConfig.java`, `S3FileSystemLoader.java`, `S3FileSystem.java`, `S3Input.java`, `S3OutputStream.java` and `S3FileSystemStats.java` in `lib/trino-filesystem-s3/src/main/java/io/trino/filesystem/s3/`.
- File formats: `docs/src/main/sphinx/object-storage/file-formats.md`, the `lib/trino-parquet` and `lib/trino-orc` modules, and the reader and writer settings in `plugin/trino-hive/src/main/java/io/trino/plugin/hive/parquet/` and `.../hive/orc/`.
- Connector differences: the configuration, module and split classes in `plugin/trino-iceberg`, `trino-delta-lake`, `trino-hive`, `trino-hudi` and `trino-lakehouse`.
- Metastores: `docs/src/main/sphinx/object-storage/metastores.md`, `docs/src/main/sphinx/connector/hive.md`, `docs/src/main/sphinx/connector/delta-lake.md`, `docs/src/main/sphinx/connector/lakehouse.md`, `lib/trino-metastore/src/main/java/io/trino/metastore/cache/`, `GlueMetastoreModule.java` and `IcebergHiveMetastoreModule.java`.
- Caching: `docs/src/main/sphinx/object-storage/file-system-cache.md`, `lib/trino-filesystem/src/main/java/io/trino/filesystem/cache/`, `lib/trino-filesystem-manager/.../FileSystemModule.java`, `plugin/trino-blob-cache-alluxio`, `plugin/trino-blob-cache-memory` and `core/trino-main/.../CacheManagerRegistry.java`.
- Split placement: `UniformNodeSelector.java`, `StableHostAddressProvider.java` and `NodeSchedulerConfig.java` in `core/trino-main/src/main/java/io/trino/execution/scheduler/`.
- JMX names: `docs/src/main/sphinx/connector/jmx.md`, `JmxMetadata.java` and `ConnectorObjectNameGeneratorModule.java`.

**Libraries and chart at the versions used:**

- [AWS SDK for Java 2.55.12](https://github.com/aws/aws-sdk-java-v2/tree/2.55.12), read 2026-12-01: `BaseRetryStrategy.java`, `LegacyRetryStrategy.java`, `DefaultRetryStrategy.java`, `AwsErrorCode.java`, `SdkHttpConfigurationOption.java`, and the delay and retry token classes. The version comes from Trino's `pom.xml`.
- [Apache Iceberg 1.12.0, `TableProperties.java`](https://github.com/apache/iceberg/blob/apache-iceberg-1.12.0/core/src/main/java/org/apache/iceberg/TableProperties.java), read 2026-12-01.
- [Alluxio 2.9.6, `PropertyKey.java`](https://github.com/Alluxio/alluxio/blob/v2.9.6/core/common/src/main/java/alluxio/conf/PropertyKey.java), read 2026-12-01.
- Trino Helm chart 1.45.0: `charts/trino/values.yaml`, and the coordinator, worker and catalog templates.

**Official pages, read 2026-12-01:**

- AWS S3 performance: [overview and request rates](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html), [guidelines](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance-guidelines.html) and [design patterns](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance-design-patterns.html).
- AWS S3 uploads and cost: [multipart limits](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html), [multipart uploads](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html), [S3 pricing](https://aws.amazon.com/s3/pricing/) and [S3 Bucket Keys](https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucket-key.html).
- AWS network and disks: [S3 gateway endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html) and [instance store data persistence](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-store-lifetime.html).
- Apache Parquet: [configuration guidance](https://parquet.apache.org/docs/file-format/configurations/).

## Self-check questions

1. What does the documentation say `s3.max-error-retries=20` means? What happens when S3 keeps throttling a request in the default mode?
2. Does giving every table its own `/` path guarantee 11,000 reads per second for each table? Why?
3. Why can a query that selects one column from a 2 MiB Parquet file download all 2 MiB?
4. When can setting `iceberg.max-split-size` do more than change how files are divided?
5. Why might setting `hive.metastore-cache-ttl` fail to speed up an Iceberg catalog?
6. Where do you configure disk cache directories in 484, and what goes in each catalog file?
7. Two preferred workers hold popular data and are full, while other workers are idle. What should happen according to the documentation, how does the code differ, and what could you test?
8. Why is overwriting an Iceberg data file at the same path especially risky when the disk cache is on?

> [!success]- Answers
> 1. Up to **20 retries** after the first attempt. In `LEGACY` mode, throttling retries don't use the SDK's 500-token budget. If each attempt is throttled immediately and no longer delay is suggested, the waits add up to about 155.75 to 311.5 s, plus request time. The code makes one fewer retry, for about 145.75 to 291.5 s.
> 2. **No.** S3 gives `/` no special meaning. The AWS figure is for a **partitioned** prefix, and S3 creates partitions gradually as traffic grows.
> 3. Its size is below the default 3 MB `parquet.small-file-threshold`. Trino reads the whole file into memory, so column pruning doesn't reduce the S3 bytes.
> 4. **Documented:** when it's unset, Trino uses the table's split size. In the code, setting it also lets Trino **merge neighbouring tasks from the same Iceberg file**, up to the chosen size. With it unset, the code may make one split per row group when the metadata includes their positions.
> 5. In the code, Iceberg doesn't use the shared Hive metastore caching wrapper, and its module sets the default statistics cache time to `0s`. The documented default is `5m`. Other Iceberg catalogs can have their own caches. First find where planning time is being spent.
> 6. Put the directories, size limit, TTL and page size in an **Alluxio cache manager file**, listed in `cache-manager.config-files` on every server. Put only `fs.cache.enabled=true` in each catalog that should use it.
> 7. The documentation says the work moves to a **less busy worker**. In the code's default scheduler, splits **wait** while those preferred workers are active, and other workers are used only if no preferred workers can be selected. Test a higher `node-scheduler.cache-preferred-hosts-count`, such as `3`, and measure the extra copies, balance and hit ratio.
> 8. Iceberg's cache key uses the file's location, not its modification time. Alluxio doesn't remove the old pages when a file is invalidated, so readers can get old data until TTL or size-based eviction. Data files must not be overwritten at the same path.

**Next:** [[09 - Table Formats]]
