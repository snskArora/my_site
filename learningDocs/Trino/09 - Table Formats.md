#trino #data-lake #performance

# Table Formats

> [!abstract] What you will learn
> - What each Trino 484 connector can read, write and maintain, including the table versions it supports.
> - How Iceberg metadata, snapshots, partition transforms and delete files work, and how they affect query speed.
> - What each maintenance operation removes, its default and minimum retention, and when it can destroy live data.
> - What can go wrong when Trino and another engine or an AWS service maintain the same table.
> - How Iceberg catalogs differ, and what is verified for AWS Glue and Amazon S3 Tables.
> - Why Delta `vacuum` in Trino is different from Delta Lake's own `VACUUM`, and why Hudi results can be out of date.
> - Which property and session names belong to each connector, and where the 484 code differs from the Trino documentation.

A **table format** is a set of rules for tracking which files make up a table, and how that changes over time. The files are usually Parquet or ORC (Optimized Row Columnar). S3 settings, file layout, metastores and caches are in [[08 - Object Storage, File Formats and Caching]]. This file uses the terms split, coordinator and worker from [[01 - How Trino Works]]. Connector support for retries is in [[05 - Scaling, Upgrades and Fault Tolerance]].

**This file follows the Trino 484 documentation.** It uses code only where the documentation says nothing. [Where documentation and code differ](#where-documentation-and-code-differ-in-484) lists every difference found. Warnings mark differences that could cause failures or data loss.

## Summary

- **Iceberg has the broadest support in Trino.** It reads and writes versions 1 to 3 and defaults to version 2. Trino calls version 3 support experimental.
- **Compaction does not delete the old files.** On Iceberg, it makes a new snapshot. The old files remain until no kept snapshot uses them and `expire_snapshots` removes them. On Delta Lake, `vacuum` removes them later.
- **Iceberg `remove_orphan_files` is the riskiest Iceberg procedure.** It deletes old files in the table's data directory that its metadata doesn't link to, and has no dry run. If another table shares that location, it can delete that table's files.
- **The documentation says `gc_enabled` controls snapshot expiry and orphan file removal.** The 484 code doesn't check it for orphan removal, so don't make it your only protection. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).
- **Trino's Delta `vacuum` checks every directory except `_delta_log`.** Delta Lake's own command skips directories whose names start with `_`. Don't keep anything else inside a Delta table's location.
- **`optimize` is documented to select files below its size threshold.** If you need to rewrite a larger file, raise the threshold and check the extra work.
- **Deletes make reads slower until compaction.** Trino adds delete files for row-level changes on Iceberg. It never rewrites the affected data files at that point.
- **Hudi is read-only. Merge-on-Read tables show only their base files**, so recent changes can be missing with no error.
- **The documentation says Lakehouse settings and behavior come from the connector for each format.** The code shares some session settings and hides some procedures, so check both before you use it. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

> [!danger] Maintenance deletes files for good
> Before you run `expire_snapshots`, `remove_orphan_files` or `vacuum`, check who owns the table, its exact location, every engine that uses it, the longest write and query, and the history you must keep. These operations can't be undone in Trino. Recovery depends on protection set up before the deletion, such as S3 versioning.

## Compare the formats

| | Iceberg | Delta Lake | Hive | Hudi |
|---|---|---|---|---|
| **What tracks files** | Metadata files, with a catalog that points to the latest one | Transaction log in `_delta_log` | Metastore partitions plus directory listings | Timeline in the table, plus directory listings |
| **Versions** | Format 1, 2 and 3 (3 is **experimental**) | Reader up to 3, writer up to 7, **and** each required feature must be supported | No format version. Transactional tables need Hive Metastore 3.x. | Documentation says Hudi 0.12.3 or later. The connector uses Hudi library 1.2.1. |
| **Read** | Parquet, ORC, Avro, and all kinds of delete file | Parquet, and deletion vectors | Many formats | Parquet base files only |
| **Insert** | Yes | Yes | Yes, with limits | **No** |
| **Row-level `UPDATE`, `DELETE`, `MERGE`** | Version 2 and 3 | Yes, if the table's features allow it | ACID tables only, with limits | **No** |
| **Time travel** | Snapshot ID, branch, tag or time | Version or time | No | No |
| **Compaction** | `optimize` | `optimize` | `optimize`, off by default and not atomic | No. Use Hudi tools. |
| **Cleanup** | `expire_snapshots`, `remove_orphan_files` | `vacuum` | None. `sync_partition_metadata` changes only the metastore. | No. Use Hudi tools. |
| **Statistics** | File metadata, plus distinct counts in statistics files | Log statistics, plus extended statistics | Stored in the metastore | No table-format statistics procedure |

**ACID** (atomicity, consistency, isolation and durability) describes transactions that don't leave half-finished changes. In Hive, it also names a special kind of table. **Time travel** means querying an older state of a table.

Reading a table does not prove that Trino can write it. Check the table's version, features, types, catalog and operation, not just its format.

## How Iceberg stores a table

Iceberg's specification, read 2026-12-01 at release 1.12.0 (the version Trino 484 uses), describes a tree of immutable files. **Immutable** means a file is never changed after it is written.

```mermaid
flowchart TD
  cat["Catalog: points to the current metadata file"] --> meta["Metadata file (JSON): schema, partitions, properties and snapshots"]
  meta --> snap["Current snapshot"]
  meta --> old["Older snapshots"]
  snap --> list["Manifest list: one entry for each manifest"]
  list --> dm["Data manifest"]
  list --> xm["Delete manifest"]
  dm --> data["Data files"]
  xm --> del["Delete files or deletion vectors"]
  meta -. "optional" .-> stats["Statistics files (Puffin)"]
```

| Part | What it does | Why it matters for speed |
|---|---|---|
| **Catalog** | Stores the location of the latest metadata file. A commit moves this pointer in one atomic step. | Slow or throttled catalog calls delay planning and commits. |
| **Metadata file** | Lists schemas, partition rules, properties, snapshots, branches and tags. | It grows with the snapshot count. Every load has to read it. |
| **Snapshot** | The full state of the table after a commit. | Old snapshots keep old files alive. |
| **Manifest list** | Lists a snapshot's manifests, with partition ranges for each one. | Trino can skip whole manifests. |
| **Manifest** | Lists data files or delete files, with partitions and column ranges. | Trino can skip files. Too many small manifests slow down planning. |
| **Puffin file** | A container for extra data such as distinct-value counts and deletion vectors. | Counts help the optimizer. Deletion vectors mark deleted rows. |

A reader uses **one snapshot** for a table throughout a query. New commits don't change that query's view. This doesn't protect files that another job **physically deletes** while the query is running.

### Commits and conflicts

Iceberg uses **optimistic concurrency**: each writer works without locking out other writers, then checks for changes when it commits. If the catalog pointer moved, it can reload the table, check whether the change is still valid and try the commit again. It normally doesn't recalculate the query's data. A write can still fail if another writer changed data that it depends on.

- **Inserts** usually work together, because they only add files.
- **`UPDATE`, `DELETE` and `MERGE`** check the files they used and conflicting deletes. If the table property `write.delete.isolation-level` is `serializable` (Iceberg's default), Trino also checks for new data files that may match. Its code uses this delete setting for updates and merges too.
- **`optimize`** fails if one of its source files is no longer current, or if another commit adds row-level position deletes or a deletion vector for one. It can allow a concurrent **equality delete**, because the new files keep the starting sequence number. Those deletes still apply to them.

How the pointer is protected depends on the catalog. With Hive Metastore, Trino takes a lock by default (`iceberg.hive-catalog.locking-enabled=true`). With locking off, it asks Hive Metastore to check the expected metadata location. With Glue, it sends the Glue table version it expects. REST catalogs apply the update on their server. **Every writer must use the same real catalog.** Two catalogs with different pointers to the same files don't protect each other.

> [!warning] Don't turn off Hive Metastore locking just for speed
> **Documented:** turn it off only if your metastore has HIVE-26882. If it uses MySQL or MariaDB, it also needs HIVE-28121. Every other catalog that commits to the tables must use Iceberg 1.3 or later with Hive locks off. `object-storage/metastores.md` lists the required versions.

### Snapshots, branches and tags

A **branch** is a named line of snapshots that can move. A **tag** is a name for one snapshot. Trino can **read** both:

```sql
SELECT * FROM lake.sales.orders FOR VERSION AS OF 8954597067493422955;
SELECT * FROM lake.sales.orders FOR VERSION AS OF 'month-end';
SELECT * FROM lake.sales.orders FOR TIMESTAMP AS OF TIMESTAMP '2026-11-01 00:00:00 UTC';
```

Time-based queries use the history of **which snapshot was current**, as the specification recommends. After a rollback, that can differ from following each snapshot back to its parent. A snapshot that only existed on a branch isn't in this history.

`rollback_to_snapshot` returns the table to a **previous** snapshot. It doesn't delete anything straight away, but queries stop seeing the later changes. Check the target in `$history` and `$snapshots` first. The code accepts more than previous snapshots ([Where documentation and code differ](#where-documentation-and-code-differ-in-484)). Commits made by other engines after the one you choose are hidden too. Snapshots left outside the current line can be removed by a later `expire_snapshots`. Stop writers, record the current ID and, if you may need to return to it, add a protective tag with a tool that supports tags. Check the row counts before allowing writes again.

## Iceberg partitioning and sorting

A **partition transform** calculates a partition value from a column. Users filter on the original column, and Iceberg works out which partitions could match. This is called **hidden partitioning**.

| Transform in Trino | What it does | Good fit | Watch for |
|---|---|---|---|
| `country` (identity) | Uses the value itself | Few values and common equality filters | Too many different values |
| `year(ts)`, `month(ts)`, `day(ts)`, `hour(ts)` | Groups dates or times. `hour` needs a timestamp. | Time-range filters | `hour` can create many tiny files |
| `bucket(id, 64)` | Uses a hash to pick one of 64 groups | Equality filters and some joins on a column with many values | Doesn't help range filters. Skewed keys still make large buckets. |
| `truncate(code, 4)` | Uses the first 4 characters | Useful prefix filters | The right length depends on the data |

These are the transforms in the Trino documentation. The Iceberg version 3 specification also allows transforms that use several columns. The Trino documentation doesn't list those, so don't assume Trino can write them.

```sql
CREATE TABLE lake.sales.orders (
    order_id BIGINT,
    customer_id BIGINT,
    order_time TIMESTAMP(6) WITH TIME ZONE,
    country VARCHAR
)
WITH (
    format = 'PARQUET',
    format_version = 2,
    partitioning = ARRAY['day(order_time)'],
    sorted_by = ARRAY['customer_id']
);
```

**Rule of thumb:** start with one time transform that matches common filters, then sort by a selective filter column. Choose `day` only if a normal day has enough data for healthy files. Test `month` too. Check files, bytes and query time for common filters, not just the total table size.

### Change partitioning safely

Changing `partitioning` affects **new files only**. Old files keep the partition rule, called a **partition spec**, that they were written with. Trino plans both kinds correctly. Filters may not skip old files as well, though, so performance can be mixed until you rewrite the old data.

```sql
ALTER TABLE lake.sales.orders
SET PROPERTIES partitioning = ARRAY['month(order_time)'];
```

This property gives the **complete** new list. Any existing field you leave out is removed for new data. The documentation lists these table properties as changeable: `format`, `format_version`, `partitioning`, `sorted_by`, `max_commit_retry`, `delete_after_commit_enabled`, `max_previous_versions`, `object_store_layout_enabled` and `data_location`.

**Don't use `optimize` as a guaranteed way to move all old data to the new partitioning.** It is documented to work on each partition separately. A single small file with no deletes doesn't meet its conditions. To move all the data, create a new table with `CREATE TABLE AS`, check it, and plan when to switch. See [example 3](#3-rewrite-old-data-after-a-partition-change).

### Sorting

`sorted_by` sorts rows **inside each output file**. It doesn't sort the whole table, and files can still have overlapping ranges. Trino supports sorting by columns themselves, including nested fields. If another engine uses a transform in the sort order, Trino can apply only the parts it supports. It then doesn't record the full sort order on the file.

Each sort buffer can use up to `iceberg.writer-sort-buffer-size` (default `64MB`), for every open writer. Once the buffer is full, Trino writes a sorted temporary file. Without `iceberg.sorted-writing.local-staging-path`, these files go to the **table's storage**, which adds S3 writes and reads. A local path can be faster, but its disk needs enough space. The documentation says that when `fs.hadoop.enabled` is off, a local path also needs local file system support (`fs.local.enabled=true`). That page describes a shared mount on every node, not temporary worker disks. Test how the path is resolved, and what happens when its disk fills up, on one worker before you use it. Don't put it on the root disk. [[03 - Hardware and Sizing on AWS]] covers local disks, and [[04 - Deploying Trino on EKS]] covers mounts.

## Iceberg versions and deletes

| Version | What it adds | Trino 484 |
|---|---|---|
| **1** | Basic tables | Reads, appends, and can delete whole files. `UPDATE`, `MERGE` and row-level `DELETE` fail. |
| **2** | Row-level delete files and stricter metadata | **Default for new tables.** Supports row-level changes. |
| **3** | Deletion vectors, row tracking, default column values, new types, and encryption metadata | **Experimental.** Trino writes deletion vectors, but doesn't support every version 3 feature. |
| **4** | Still being developed, and **not adopted** in the specification read for this file | Not supported. The highest allowed `format_version` is 3. |

Version 3 limits in Trino 484:

- `add_files` and `add_files_from_table` don't work.
- Trino can read encrypted tables when key management is configured, but **can't write** to them.
- It can read the `unknown` type, but refuses to write to a table that contains it, even in a nested field.
- Default column values need version 3.
- `variant` and nanosecond timestamps need version 3.
- The `optimize`, `expire_snapshots` and `remove_orphan_files` checks stop at version 3.

**Upgrading can leave other engines unable to read or write the table.** The specification says older readers may not understand newer features. Before changing `format_version`, test every reader, writer, catalog, backup tool and maintenance service on a copy. Don't expect to lower the version afterwards.

### Delete files

| Kind | How it marks rows | Does Trino write it? | Cost for later reads |
|---|---|---|---|
| **Position delete file** (version 2) | By data file and row number | **Yes**, for version 2 tables | Trino has to find and load the delete files for each data file |
| **Deletion vector** (version 3) | A compact bitmap of row numbers for one data file | **Yes**, for version 3 tables | At most one per data file, but it still has to be loaded |
| **Equality delete file** | By matching column values, such as an ID | **No**, but Trino can read it | Trino has to compare column values. It may need extra columns. |

Version 3 doesn't allow **new** position delete files. Files from before an upgrade remain valid until they are replaced. When Trino writes a deletion vector, it combines it with the earlier row deletes for that file, as the specification requires.

Trino uses **merge-on-read** for row-level Iceberg changes: it writes delete information now, and readers apply it later. **Copy-on-write** would rewrite whole data files during the statement. Trino's write code doesn't use Iceberg's `write.delete.mode`, `write.update.mode` or `write.merge.mode` settings to choose. Another engine might.

For version 2, each writer task makes one position delete file for each data file that **it** changes. Several writers can create more than one for the same data file. A small `UPDATE` across many data files can therefore create many small delete files as well as new data files.

### When a delete only changes metadata

**Documented:** Trino can delete whole partitions when the filter uses **only identity partition columns** and matches entire partitions. If a table is partitioned by `country`, this statement deletes one partition:

```sql
DELETE FROM lake.sales.customers
WHERE country = 'US';
```

Don't plan on this for `day`, `bucket` or other transforms. Use version 2 or 3 for row-level deletes. Check the plan with `EXPLAIN` before a large delete. **The old files still exist** and remain readable through older snapshots until those expire.

## Maintain Iceberg tables

### The order matters

**Rule of thumb:** run maintenance in the order below. Each step can make work for the next one. Skip any step that a measurement shows you don't need.

```mermaid
flowchart LR
  a["1. optimize: rewrite small files and apply deletes"] --> b["2. optimize_manifests: only if planning is slow"]
  b --> c["3. expire_snapshots: remove old history and its files"]
  c --> d["4. remove_orphan_files: rarely, after safety checks"]
```

| Procedure | Default | Minimum retention | What can be lost |
|---|---|---|---|
| `optimize` | `file_size_threshold` 100MB | None | Nothing straight away. Old files become removable after their snapshots expire. |
| `optimize_manifests` | No arguments | None | Nothing straight away. Old manifests are handled the same way. |
| `expire_snapshots` | `retention_threshold` 7d, `clean_expired_metadata` false | **7d** | Time travel, rollback and change reads for expired snapshots, and files only they used |
| `remove_orphan_files` | `retention_threshold` 7d | **7d** | Any old enough file in the table's data directory that its metadata doesn't link to |
| `rollback_to_snapshot` | Needs a snapshot ID | None | Later changes are hidden, and may then expire |
| `drop_extended_stats` | No arguments | None | Distinct-value statistics for **every** snapshot, until you run `ANALYZE` again |
| `add_files`, `add_files_from_table` | See [below](#add-migrate-and-register-existing-files) | None | Nothing straight away, but two owners now share the same files |

All of these use `ALTER TABLE ... EXECUTE`. `optimize` runs across the workers. The cleanup, manifest, rollback and statistics procedures run on the **coordinator**, so adding workers doesn't speed up their main work. Those that work on many files can put pressure on its memory, network and S3 request rate.

The minimum is a safety check on the value you pass. It doesn't prove that 7 days is safe for your table.

| Minimum | Catalog property (default `7d`) | Session property |
|---|---|---|
| Snapshot expiry | `iceberg.expire-snapshots.min-retention` | `<catalog>.expire_snapshots_min_retention` |
| Orphan removal | `iceberg.remove-orphan-files.min-retention` | `<catalog>.remove_orphan_files_min_retention` |

`<catalog>` is the **name of your Trino catalog**, such as `lake`. The error message always shows `iceberg.` as the session prefix. That is wrong if your catalog has another name. Two older catalog property names with underscores still work.

> [!danger] Don't lower a minimum just to free space
> A lower value can let cleanup delete files that a running query, a delayed commit or a rollback still needs. Find the longest reader and writer **in every engine** first. Don't give ordinary users permission to lower these session properties. [[13 - Authorization, Secrets and AWS Permissions]] covers session property rules.

### optimize

```sql
ALTER TABLE lake.sales.orders
EXECUTE optimize(file_size_threshold => '128MB')
WHERE order_time >= TIMESTAMP '2026-11-01 00:00:00 UTC'
  AND order_time <  TIMESTAMP '2026-11-02 00:00:00 UTC';
```

`optimize` reads the chosen data files, applies their deletes and writes new files. It then replaces the old files in a new snapshot. **Documented:** it works on each partition separately and merges files **below** `file_size_threshold` (default `100MB`) if the partition has either:

- more than one data file to merge, or
- at least one data file with delete files.

A `WHERE` clause can use partition columns, or `$path` and `$file_modified_time`. The code adds two details the documentation doesn't cover:

- With a filter on `$path` or `$file_modified_time`, the rewrite still applies deletes to the rows. Trino doesn't remove the delete file entries from the new snapshot.
- Global equality deletes (stored without a partition) are removed only when the **whole table** is optimized.

> [!warning] The code can select more data than the documentation says
> In 484, `optimize` can also rewrite **large files that have deletes**. If it finds a file from an old partition spec, it can also include single files. A run can need more CPU, S3 requests and temporary extra storage than you planned. Use a narrow filter first and check `rewritten_data_files_count`. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

`file_size_threshold` chooses the **input**. `iceberg.target-max-file-size` (default 1GB) sets the approximate **output** target. A table's `target_max_file_size` takes priority. More parallel writers can still make smaller files. See [[08 - Object Storage, File Formats and Caching]].

You can sort one rewrite with `optimize(sorted_by => ARRAY['customer_id'])`. It changes only the selected files, so it doesn't re-sort the whole table.

**Running it with other engines:** `optimize` can waste a lot of work if its commit fails. Deletes or another compaction that touches the same files are common causes. Pick time ranges that are no longer changing, and let only one service compact a table. Use whole partition ranges and check the plan.

**Storage goes up first**, because the old and new files both exist. The result reports `rewritten_data_files_count`, `removed_delete_files_count` and `added_data_files_count`. A removed delete file is no longer used by the new snapshot, but may still be on S3.

### optimize_manifests

```sql
ALTER TABLE lake.sales.orders EXECUTE optimize_manifests;
```

**Documented:** this rewrites manifest files and groups them by the **partitioning columns**. `commit.manifest.target-size-bytes` sets their maximum size (8 MB by default in Iceberg). It doesn't rewrite data files. The code adds that it does nothing if there is only one data manifest and it is smaller than the target. It uses at most 200 groups to limit coordinator memory.

Use it when planning is slow **and** there are many small data manifests, or partition filters don't skip enough of them. It is a commit, so it can conflict with other writers. The old manifests remain until their snapshots expire.

### expire_snapshots

```sql
ALTER TABLE lake.sales.orders
EXECUTE expire_snapshots(retention_threshold => '14d', retain_last => 20);
```

**Documented:** this applies to all snapshots older than `retention_threshold`. It removes them and their related metadata and data files. Files that kept snapshots still use are not removed. `retain_last` sets the minimum number of ancestor snapshots to keep, whatever their age. It **defaults to 1**.

- **Branches can have their own rules.** The documented `$refs` table shows each branch's minimum snapshot count and maximum snapshot age, and the maximum age of each branch or tag. Read it first.
- **Set `retain_last` yourself** if you need more than one snapshot.
- **`clean_expired_metadata=true`** also removes partition specs and schemas that no snapshot uses. Its default is false. Try it on a copy first if other tools use them.
- **The code adds:** Trino uses the procedure's age instead of the table's `history.expire.max-snapshot-age-ms`. Snapshots on no branch or tag expire by age, including changes hidden by a rollback.

> [!warning] Branch settings can keep less history than the minimum
> The documentation says the threshold must meet the catalog minimum. The code checks only the threshold you pass. A branch's own settings can still remove its snapshots **sooner**, even within the 7-day minimum. Branches and tags past their maximum age can be removed too (except `main`). Check `$refs` before every new expiry schedule. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

Trino commits the metadata change **before** it deletes files. If it stops between those steps, some files may be left behind as orphans. Running expiry again may not find them, because their snapshots have already gone.

**Documented:** `gc_enabled` controls whether garbage collection, such as snapshot expiry and orphan file removal, is allowed. Its default is true. From the code, expiry fails when it is false. It also refuses tables with a custom `write.location-provider.impl`.

> [!warning] A snapshot doesn't protect a running reader from expiry
> A query remembers which snapshot it uses, but that doesn't stop another process from expiring it. Keep history longer than the longest query. Include streaming jobs, backups, incremental readers, retries and engines other than Trino. Pause expiry during long backfills.

### remove_orphan_files

```sql
ALTER TABLE lake.sales.orders
EXECUTE remove_orphan_files(retention_threshold => '14d');
```

An **orphan file** is in storage but isn't used by any table metadata. A failed write or interrupted cleanup can leave one.

**Documented:** this procedure removes all files from the table's data directory that metadata doesn't link to and that are older than `retention_threshold`. The code fills in some details. It lists files in subdirectories too, and deletes them in batches of 1,000. It keeps `version-hint.text`, and the metadata and statistics files that the table still tracks.

> [!warning] Don't rely on gc_enabled to stop orphan removal
> The table property documentation says `gc_enabled` controls orphan removal, and the 484 release notes say it can prevent it. **The 484 code doesn't check `gc_enabled` in this procedure, so it can still delete files.** Also limit who can run the procedure, and stop scheduled jobs. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

| Hazard | What can happen |
|---|---|
| **Another table in the same location, or inside it** | Trino doesn't know about its files, so it can delete them. |
| **A long write or delayed commit** | Files that aren't committed yet look like orphans. Cleanup may delete them before the commit. The table would then refer to missing files. |
| **Two catalogs or copies of the metadata** | The copy Trino uses may not know about files used by the other one. |
| **Migrated or added files** | A source table can use files inside this location, or have its own files there. This table doesn't track the source's references. |
| **Anything else stored there** | Exports, checkpoints and backups can be deleted once they are old enough. |

There is **no dry run** (a preview that deletes nothing). Iceberg's Spark procedure has one, and a 3-day default. Its documentation, read 2026-12-01, says cleanup is dangerous if its retention is shorter than the time any write needs. **Don't assume** a Spark preview will match what Trino deletes.

Before you run it:

1. Confirm the live metadata location, table location and **every** writer.
2. Check for other tables that share, contain or are inside the location, including in other catalogs.
3. Compare a recent S3 inventory with the table's references. Investigate unknown paths.
4. Stop writers and compaction. Check for delayed commits too. Don't rely only on the retention period.
5. Confirm that you can recover deleted objects, and test that process. S3 versioning helps only if it was on, and the old object versions still exist.
6. Start with a small table that has its own location and a long retention. Check the metrics and the query results before you continue.

It reports `processed_manifests_count`, `active_files_count`, `scanned_files_count`, `deleted_files_count` and `deleted_bytes`. These numbers come **after** deletion, so they aren't a safety check.

### Old metadata files

Every commit writes a new metadata JSON file. Snapshot expiry makes new metadata smaller, but **doesn't** delete every old JSON file.

| Table property | Catalog property | Effective default | When to change it and the risk |
|---|---|---|---|
| `delete_after_commit_enabled` | `iceberg.delete-after-commit-enabled` | false | Turn on if frequent commits leave many JSON files. You lose old metadata files that some recovery processes use. |
| `max_previous_versions` | `iceberg.max-previous-versions` | 100 | Change how many older metadata files are tracked. Keep enough for recovery. |
| `max_commit_retry` | `iceberg.max-commit-retry` | 4 | Raise if short commit conflicts are common. This can hide badly scheduled writers and make commits take longer. |

These defaults are in the Trino documentation. With cleanup on, Iceberg deletes only tracked metadata files that go over the limit. Files it has stopped tracking need orphan cleanup.

### DROP TABLE

**Treat `DROP TABLE` as permanent deletion.** **Documented:** it removes the table's data and its metastore entry. Dropping a table with data or metadata **outside its base directory isn't supported**.

From the code for Glue, Hive Metastore and JDBC, when garbage collection is enabled, Trino deletes the referenced files and then the **whole table directory**. Other tables in that directory lose their files too. The 484 release notes say `gc_enabled` can stop `DROP TABLE` from deleting table files. Use `unregister_table` if you want to remove only the catalog entry. Save the exact metadata location first, and make sure your catalog supports it.

> [!warning] gc_enabled=false doesn't keep everything after DROP TABLE
> With Iceberg's file cleanup, the code keeps data and delete files but **still removes manifests, manifest lists, metadata and statistics**. The remaining files don't show the table's final state. For a table with files outside its directory, some catalogs also **try to delete the files it references** instead of refusing the drop. Don't use either as a recovery method. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

With a REST catalog, the server normally handles the purge, so its rules also matter. `iceberg.unique-table-location=true` (default) adds a unique suffix to new automatic locations. Keep it on, and don't set two tables to the same explicit location.

### Add, migrate and register existing files

| Operation | What happens | Main risk |
|---|---|---|
| `EXECUTE add_files` | Adds existing files without copying them. It is off until `iceberg.add-files-procedure.enabled=true`. It supports format versions 1 and 2. | **It doesn't check that the file schemas match**, so queries can fail or give wrong results. The documentation says it can't add files to a partitioned table from a location. |
| `EXECUTE add_files_from_table` | Adds a Hive table's files without copying them. It supports format versions 1 and 2. **Documented:** `partition_filter` is optional and chooses partitions to add. | Both tables now use the same files. Cleanup or a drop on either side can break the other. |
| `CALL system.migrate` | Changes a Hive table into an Iceberg table **in place**. It is available with Hive Metastore, Glue and the file metastore. It rejects ACID, Delta, Hudi and Iceberg tables. | It updates the metastore before its final Iceberg commit. Stop writers, back up the entry and plan how to recover. Bucketing isn't kept. `recursive_directory` defaults to `fail`. |
| `CALL system.register_table` | Adds a catalog entry for existing Iceberg metadata. It is off until `iceberg.register-table-procedure.enabled=true`. | An old metadata file can bring back an old state. A second writable entry splits the table into two histories. |
| `CALL system.unregister_table` | Removes the catalog entry and keeps the files. | Without the saved metadata location, recovery is harder. Other catalogs may still point to the files. |

> [!warning] Adding files from a partitioned table may need a filter
> The documentation shows `partition_filter` as optional. For a **partitioned source**, the code fails without one: `partition_filter argument must be provided for partitioned tables`. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

**Rule of thumb:** treat shared files as temporary. Make the old table read-only and turn off cleanup on **both** sides. Compare row counts and important totals. For full separation, use `CREATE TABLE AS` in a new location. It costs more to write, but the new table doesn't use the old files.

## Iceberg statistics and materialized views

Iceberg manifests hold file statistics such as row counts, null counts and value ranges. They help Trino skip files and estimate rows. Parquet writes in Trino 484 use Iceberg's **default** metrics settings, not the table's custom metrics settings. The code has a TODO for this. Don't expect `write.metadata.metrics.*` to change the statistics for Parquet data files written by Trino. Iceberg also has a default 100-column limit, but its library applies it only when a writer supplies the table schema. Trino's Parquet and ORC code doesn't, so this limit doesn't apply to files it writes. Other engines may use it. If a filter skips few files in a very wide table, check each writer's file statistics in `$files`.

**NDV** (number of distinct values) helps the optimizer estimate joins and groups. Trino stores it in Puffin files as **Theta sketches**, which are compact estimates.

```sql
ANALYZE lake.sales.orders WITH (columns = ARRAY['customer_id', 'country']);
SHOW STATS FOR lake.sales.orders;
```

- **Documented:** `ANALYZE` collects statistics for **all** columns, unless you use `columns` to choose some. From the code, it replaces the NDV statistics for the columns it analyzes.
- `iceberg.extended-statistics.collect-on-write=true` by default. The session property is `<catalog>.collect_extended_statistics_on_write`.
- For a new, empty or replaced table, Trino collects statistics for all supported columns. For an existing table with data, it updates only columns **that already have NDV**. Run `ANALYZE` first on tables made by other engines if you need those statistics.
- Trino looks back through earlier snapshots to find the nearest statistics. After many changes by engines that don't update them, they can be out of date. Deletes don't remove values from a sketch, so NDV can stay too high. Plan to refresh them after large changes, using the documented steps below.
- **Documented:** if statistics were collected for **all columns**, you must run `drop_extended_stats` **before analyzing the table again**. Dropping them can make plans worse until `ANALYZE` finishes.

```sql
ALTER TABLE lake.sales.orders EXECUTE drop_extended_stats;
```

[[06 - Query Optimization]] explains how statistics affect plans.

**Materialized views** store query results in an Iceberg table. Whether you can create one depends on the catalog (see below). With `iceberg.incremental-refresh-enabled=true` (default), Trino may add only new results. This needs a suitable query with one source table, no source from another connector, and a known earlier snapshot. Otherwise, it deletes the stored rows and inserts the new results in **one transaction**. Stop other processes from writing to the storage table.

Each refresh also tries to expire the storage table's old snapshots. By default, it removes at most 200 (`iceberg.materialized-views.refresh-max-snapshots-to-expire`) that are older than 4h (`iceberg.materialized-views.refresh-snapshot-retention-period`). The normal 7-day minimum doesn't apply. A query on a view that runs longer than 4 hours can therefore lose the files it needs. Raise this retention for long readers. If this cleanup fails, the refresh still succeeds and Trino only logs the problem. Check old snapshots as well as the refresh status. In 484, you can also run `optimize`, `expire_snapshots` and some other procedures with `ALTER MATERIALIZED VIEW ... EXECUTE`.

## Iceberg catalogs

| `iceberg.catalog.type` | How commits are protected | Limits to check |
|---|---|---|
| `hive_metastore` (default) | Lock by default, or an expected-value check | Every engine must use compatible protection. |
| `glue` | Expected Glue table version | Can't rename schemas. Check Glue request limits in file 08. |
| `rest` | The REST server | Trino supports views, but **not materialized views**. Each server supports different features. |
| `jdbc` | The catalog database | No materialized views. Back up and protect the database. The documentation warns about compatibility and suggests REST. |
| `nessie` | Nessie server | No views, materialized views, or `register_table` and `unregister_table`. |
| `snowflake` | Managed by Snowflake | **Read-only** (documented). No views or materialized views. Missing partition information can make reads much slower. |

**JDBC** (Java Database Connectivity) is Java's standard way to connect to databases. **REST** means the catalog is a web service. The Iceberg REST specification defines its main requests, but servers can still support different features.

REST defaults to know:

| Property | Default | When to change it and the risk |
|---|---|---|
| `iceberg.rest-catalog.security` | `NONE` | Set the server's required method: `OAUTH2`, `SIGV4` or `GOOGLE`. Never expose a catalog without authentication. |
| `iceberg.rest-catalog.vended-credentials-enabled` | `false` | Use it if the server gives out limited, temporary storage credentials. It needs the native file system, and you can't enable `register_table` too. |
| `iceberg.rest-catalog.max-retries` | `5` | The documentation says only requests that are safe to repeat are retried. A higher value can delay failures. Check the table's state after an unclear commit. |
| `iceberg.rest-catalog.nested-namespace-enabled` | `false` | Turn on only if the server supports nested namespaces. Check the names in other tools. |
| `iceberg.rest-catalog.snapshot-loading-mode` | `ALL` | `REFS` can make large metadata responses smaller. The documentation says to turn off `iceberg.extended-statistics.collect-on-write` with it. Test branches, time travel and maintenance. |

For Databricks Unity Catalog, the Trino documentation requires `iceberg.security=read_only`.

### AWS Glue and Amazon S3 Tables

There are three separate AWS choices:

1. **`iceberg.catalog.type=glue`** uses Trino's own Glue catalog code for tables in ordinary S3 buckets. The documentation covers it. Shared Glue settings are in [[08 - Object Storage, File Formats and Caching]].
2. **The Glue Iceberg REST endpoint** gives REST access to Glue tables, including S3 Tables. AWS recommends it if you need unified management, central governance and detailed access control.
3. **The Amazon S3 Tables Iceberg REST endpoint** gives basic access to one table bucket.

**S3 Tables** is an S3 service that stores and maintains Iceberg tables in **table buckets**. The Trino 484 connector and metastore pages don't have S3 Tables setup instructions. The 471 release notes mention support, and the 484 code and tests have special handling for it. A setting in a test shows what the project tested. **It is not a documented support promise.**

This example for the Glue REST endpoint follows the Trino test:

```properties
connector.name=iceberg
iceberg.catalog.type=rest
iceberg.rest-catalog.uri=https://glue.eu-west-1.amazonaws.com/iceberg
iceberg.rest-catalog.warehouse=s3tablescatalog/example-table-bucket
iceberg.rest-catalog.security=SIGV4
iceberg.rest-catalog.signing-name=glue
iceberg.rest-catalog.view-endpoints-enabled=false
iceberg.rest-catalog.metrics-reporting-enabled=false
fs.s3.enabled=true
s3.region=eu-west-1
```

**SigV4** (Signature Version 4) is how AWS signs requests. Trino's default signing name is `execute-api`, so set `glue` here. It looks for signing credentials in this order: `s3.iam-role`, static keys, then the AWS default chain. On EKS, use pod credentials instead of static keys. See [[13 - Authorization, Secrets and AWS Permissions]].

> [!question] Verify against current documentation
> AWS's page, read 2026-12-01, gives the warehouse as `111122223333:s3tablescatalog/example-table-bucket`. The Trino test leaves out the account ID. Check the value for your account, especially for access across accounts. AWS also describes permissions in IAM (Identity and Access Management) and Lake Formation (its data access service), plus a Lake Formation setting that lets external engines use full table access. Test these on a separate table.

For the direct S3 Tables endpoint, Trino's test uses `https://s3tables.<region>.amazonaws.com/iceberg`, the table bucket's ARN (Amazon Resource Name, a full AWS resource ID) as the warehouse, SigV4, the signing name `s3tables`, and no view endpoints.

| AWS fact, read 2026-12-01 | What it means for Trino |
|---|---|
| The S3 Tables endpoint doesn't support **stage-create** (preparing a new table before its first commit). AWS says this prevents `CREATE TABLE AS`. | Trino 484 has special code to avoid this limit. Test `CREATE TABLE AS`, including what a failure leaves behind. |
| The S3 Tables endpoint supports drops **only with purge**, and doesn't support views, OAuth or nested namespaces. | A drop permanently deletes the table. Don't plan to recover it with `unregister_table`. Trino's S3 Tables test marks register and unregister as unsupported. |
| The S3 Tables endpoint and the Glue REST endpoint both limit table metadata to 50 MB. Glue's federated catalogs have a lower 5 MB limit per call. | Watch metadata size. Frequent commits and long history make it grow. |
| The Glue REST page lists Iceberg **versions 1 and 2**. The Glue optimizer pages also cover version 3 tables. | Don't assume that support for one AWS feature applies to the endpoint. Check before using version 3. |
| AWS says S3 Tables maintenance must use its own maintenance API. | **Don't use Trino's `remove_orphan_files` on S3 Tables.** Don't use other Trino cleanup there unless AWS documents it as safe. |

**Documented:** the Iceberg page says `ANALYZE` collects column statistics, and that extended statistics are collected on write by default. It doesn't mention an exception for S3 Tables.

> [!warning] ANALYZE fails on S3 Tables
> The 484 code rejects it with `S3 Tables do not support analyze`, and doesn't write extended statistics there. Don't schedule `ANALYZE` on these tables. Test important joins, because their plans may be worse. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

#### Maintenance by AWS

**S3 Tables maintenance is on by default.** AWS's pages, read 2026-12-01, say:

- **Compaction** targets 512MB files by default. You can choose 64MB to 512MB. It can conflict with user writes, so writers should retry.
- **Snapshot management** keeps at least 1 snapshot and has a maximum age of 120 hours by default. That is 5 days, which is shorter than Trino's 7-day minimum. When a snapshot expires, files that only it used become **noncurrent immediately**, whatever their age. They are permanently deleted after the noncurrent period (10 days by default).
- AWS says it can't manage the whole table's snapshots if the table has user-created branches or tags, or sets `history.expire.max-snapshot-age-ms` or `history.expire.min-snapshots-to-keep`. The considerations page words this slightly differently. Monitor the job status, or storage may keep growing.
- **Unreferenced file removal** makes unreferenced objects noncurrent after 3 days, then **permanently deletes** them 10 days later by default. References from outside the table don't protect them. If a commit arrives late, it can refer to a file that has already been made noncurrent. That file can later be lost permanently.

**Glue table optimizers** are a separate feature that can compact tables, expire snapshots and delete orphan files. AWS warns that tables sharing a location can lose each other's files, and that retention must be longer than the longest delayed commit. Orphan deletion doesn't delete files created on or before the optimizer's creation date. Each snapshot retention or orphan deletion run deletes at most 1,000,000 files. If snapshot retention reaches that limit, the remaining files become orphans. Compaction is suspended after 4 failures in a row. AWS also says S3 lifecycle expiry rules must not cover table paths.

**Choose one owner for each maintenance job on each table.** For example, AWS could compact the table and expire its snapshots, with no Trino schedule for either job. Record the choice. Running both can cause conflicts and wasted work. The shorter retention can also remove history that the other owner expects.

## Iceberg performance settings

| Property | Default in 484 | When to change it | Risk |
|---|---|---|---|
| `iceberg.split-manager-threads` | Twice the coordinator's CPUs | Split generation is slow, but the coordinator and S3 have spare capacity | More S3 requests and coordinator CPU use |
| `iceberg.planning-threads` | Twice the CPUs | Planning large metadata is slow and the coordinator has spare capacity | More S3 requests and memory use |
| `iceberg.metadata.parallelism` | 8. Only table loading runs in parallel. | Loading metadata for many tables is slow | Catalog or S3 throttling |
| `iceberg.file-delete-threads` | Twice the CPUs | File deletion is slow. Lower it if S3 throttles the requests. | Deletes go faster, but that doesn't make them safer |
| `iceberg.dynamic-filtering.wait-timeout` | 1s | A selective join filter often arrives just after the limit | Every affected scan may have to wait |
| `iceberg.max-partitions-per-writer` | 100 | A checked write really needs more partitions | More memory and tiny files |
| `iceberg.idle-writer-min-file-size` | 16MB | Idle writers hold too much memory, or close files that are too small | Lower saves memory but makes smaller files. Higher does the opposite. |
| `iceberg.bucket-execution` | true | Turn off only to test a problem with bucketed joins | More data may move between workers |
| `iceberg.object-store-layout.enabled` | false | You have proved that S3 key prefixes cause throttling | Keys no longer follow the partition layout, so tools that expect partition directories may fail. Trino uses Iceberg metadata to find files. Only new files change. |
| `iceberg.query-partition-filter-required` | false | Large tables need protection from scans without a partition filter | Valid queries can fail. Test scheduled jobs and tools. |
| `merge_manifests_on_write` (session only) | true | Turn off for many small appends if merging manifests makes commits slow | Many small manifests make later planning slower. Schedule `optimize_manifests`. |

**Rule of thumb:** fix file counts, delete files, manifests and filters before adding threads. More threads can't fix a layout that makes every query read unneeded metadata or files. Compare the same query before and after one change, when other load is similar.

## Delta Lake

Delta Lake tracks a table in `_delta_log`. Each commit adds a numbered JSON file. **Checkpoints** combine earlier entries, so readers don't have to replay every commit. Data files use Parquet. The metastore entry gives the table's location, and the log gives its current files.

### Protocol and features

The **protocol** says what a reader or writer must understand. New Trino tables start at reader version 1 and writer version 2. Enabling features can raise these versions. Trino supports reader versions up to 3 and writer versions up to 7, but at those versions **each required feature must be supported too**.

The documentation lists these table features and says **no others are supported**:

| Support | Features |
|---|---|
| **Readers and writers** | Column mapping, deletion vectors, timestamp without time zone, vacuum protocol check |
| **Readers only** | Iceberg compatibility V1 and V2, type widening, V2 checkpoint |
| **Writers only** | Append-only tables, column invariants, `CHECK` constraints, change data feed |

Tables that use a reader-only feature are **readable but not writable**. From the code, Trino also refuses to write to tables with generated columns, identity columns or UniForm (Universal Format, which makes Delta tables readable as other formats). The documentation's type table includes variant, but its feature table doesn't. Don't rely on variant support without testing it. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

> [!warning] An unsupported Delta table can look missing
> If Trino doesn't support the table's reader version or a required reader feature, it writes a **DEBUG** log message and returns no table. Users may see a "table doesn't exist" error. Check the table's protocol before you recreate or register it.

**Upgrading the protocol can lock out other engines.** Check every reader, writer and cleanup tool first. Test on a copy, and don't assume you can downgrade later.

### Deletes and commits

**Deletion vectors** are off by default for new tables (`delta.deletion-vectors-enabled=false`). When a table has them enabled, Trino can mark rows as deleted without rewriting each data file. Otherwise, row-level changes rewrite the affected files. Vectors make changes cheaper, but add work to reads until the data is rewritten. Append-only tables reject row-level changes.

On S3, `delta.s3.transaction-log-conditional-writes.enabled=true` by default. S3 creates a log file only if that version doesn't already exist. **Every writer must use compatible protection.**

If you set it to `false`, Trino uses its older lock files. Writes then also need `delta.enable-non-concurrent-writes=true`. Those locks **don't detect** other engines, or Trino clusters that use conditional writes. The documentation warns that this can corrupt the table. Don't mix the two methods, even during a rolling change. Stop every writer before changing this setting.

Trino checks for conflicts in metadata, protocol, and added and removed files. Appends that don't depend on earlier data can often succeed together. The `Serializable` isolation level makes Trino's write fail if there is any concurrent commit. The log retry code makes up to 200 retries after log conflicts, about 400 ms apart with some variation. This can't fix a real data conflict.

### optimize

```sql
ALTER TABLE delta.sales.orders
EXECUTE optimize(file_size_threshold => '128MB')
WHERE order_date = DATE '2026-11-01';
```

**Documented:** all files below the threshold (default `100MB`) are merged. The filter can use partition columns, `$path`, `$file_modified_time` and `$file_size`. The example assumes that `order_date` is a partition column.

A file at or above the threshold isn't selected, even if it has a deletion vector. A higher threshold can select it, but also selects more files. The code treats a single small file differently ([Where documentation and code differ](#where-documentation-and-code-differ-in-484)). From the code, `optimize` also forces a checkpoint. Run it on data that isn't changing, and expect storage to grow until `vacuum` removes the old files. `removed_deletion_vectors_count` counts vectors removed from the table's state. It doesn't count deleted files.

### vacuum

```sql
CALL delta.system.vacuum('sales', 'orders', '14d');
```

**Documented:** this removes old files that aren't in the transaction log. It also removes files that aren't needed to read table snapshots newer than the retention period. All three arguments are required. The default minimum retention is **7 days**. Its catalog property is `delta.vacuum.min-retention`, and its session property is `<catalog>.vacuum_min_retention`. The caller needs `INSERT` and `DELETE` permission. There is **no dry run**.

From the code, Trino keeps active files and their deletion vectors, plus files removed by recent log versions. Other files are deleted once they are older than the cutoff. It lists everything under the table location except `_delta_log`.

> [!danger] Trino's vacuum doesn't skip other underscore directories
> Delta Lake's documentation, read 2026-12-01, says its `VACUUM` skips directories that start with `_`, and suggests keeping streaming checkpoints in one. **Trino doesn't skip them.** It can delete old files in directories such as `_checkpoints`. It also doesn't add `_change_data` files to its keep list, so old **change data feed** files (records of changed rows) can be deleted. Move other data somewhere else before you use Trino's `vacuum`. Check how long change data readers need those files.

`vacuum` can also affect:

- **Time travel** to versions that need deleted files. A version can still be in the log after its data files are gone.
- **Long queries and streaming jobs** that use an older version.
- **Delayed commits** that use files written before the cutoff.
- **Shallow clones** (tables that reuse another table's files). Vacuuming the source can delete files its clone needs.
- **Other tables inside its location.** It doesn't know which of their files are in use.

Delta Lake recommends at least 7 days, and a period longer than the longest transaction and the greatest streaming delay. **Rule of thumb:** use 14 days if you have no measurements yet, then calculate the retention as in [example 2](#2-choose-a-retention-period). Use longer if you need more history. Trino refuses to vacuum tables with unsupported writer features or UniForm.

Delta Lake's documentation says its tools clean up old log files after checkpoints, and keep 30 days by default. A search of Trino's Delta connector found no use of `logRetention`, `expiredLog` or `deletedFileRetention`. **Don't delete `_delta_log` files by hand.** Use a compatible Delta tool, and check how far back you need history.

### Statistics, dropping tables and other operations

By default, `ANALYZE` processes only new or changed files. `mode = 'full_refresh'` starts again. You can also use `files_modified_after` and `columns`. Later runs must use the same columns or fewer.

```sql
ANALYZE delta.sales.orders WITH (mode = 'full_refresh');
```

The documentation disagrees with itself. Its property reference says `delta.extended-statistics.collect-on-write=true` (default) collects extended statistics during writes. This file follows that reference. The session property is `<catalog>.extended_statistics_collect_on_write`. Its statistics section says writes don't update statistics, and that you must run `ANALYZE` again. **Run `ANALYZE` regularly on large tables that are queried often.** That is also the documented advice. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484). Many updates and deletes can make the statistics inaccurate, even after another `ANALYZE`. Then use:

```sql
CALL delta.system.drop_extended_stats('sales', 'orders');
ANALYZE delta.sales.orders;
```

This `CALL` is for Delta tables. Iceberg uses `ALTER TABLE ... EXECUTE drop_extended_stats`.

- **`DROP TABLE`** deletes the whole location of a managed table. It keeps the files of an external table. Trino refuses to drop UniForm tables.
- **`register_table`** is off until `delta.register-table-procedure.enabled=true`. `unregister_table` removes only the metastore entry. `flush_metadata_cache` clears cached metadata, not data.
- **The change data feed** needs `change_data_feed_enabled`. It prevents column renames and `CREATE OR REPLACE`.

> [!warning] Upgrade before you use Trino for maintenance
> The 484 release notes fix possible **data loss** when Trino wrote checkpoints for tables with deletion vectors from other engines, or tables that another engine had restored. They also fix duplicate rows that other Delta readers could see after `OPTIMIZE` on tables with deletion vectors. If an older Trino version wrote to such tables, check them before doing more maintenance. Upgrading doesn't prove that an existing table is correct.

### Performance settings

| Property | Default in 484 | When to change it | Risk |
|---|---|---|---|
| `delta.metadata.cache-ttl` | 30m | Repeated planning spends too long loading table metadata | More coordinator memory. Check behavior after changes by other engines. |
| `delta.metadata.cache-max-retained-size` | 5% of maximum JVM memory | The cache is too small and the coordinator has spare memory | Less heap for queries |
| `delta.transaction-log.max-cached-file-size` | 16MB | Large log files are read repeatedly | More coordinator memory |
| `delta.metadata.parallelism` | 8. Only table loading runs in parallel. | Loading many tables is slow | Metastore and S3 throttling |
| `delta.checkpoint-processing.parallelism` | 4. Only V2 checkpoint sidecar files are read in parallel. | Reading those files is slow and the coordinator has spare capacity | More CPU, memory and S3 requests |
| `delta.default-checkpoint-writing-interval` | 10 commits. `checkpoint_interval` sets it for one table. | Readers process too many JSON files, or frequent checkpoints make writes slow | Lower values add write work. Higher values add read work. |
| `delta.dynamic-filtering.wait-timeout` | **0s** (from code; the documentation gives no default) | Selective join filters usually arrive soon after scans start | Each affected scan may wait |
| `delta.max-partitions-per-writer` | 100 | A checked write needs more partitions | More memory and small files |
| `delta.idle-writer-min-file-size` | 16MB | Idle writers use too much memory or make small files | Lower values make smaller files. Higher values use more memory. |
| `delta.load-metadata-from-checksum-file` | true | Turn off to test a checksum file problem | Trino may need to read more metadata |
| `delta.object-store-layout.enabled` | false | You have proved that S3 key prefixes cause throttling | Keys no longer follow the partition layout. Test every reader. Only new files change. |

**Documented:** coordinator memory use grows with the transaction log. You must keep the number of active files low by running `OPTIMIZE` and `VACUUM` regularly. Monitor coordinator heap use too. The documented MBean (a named Java monitoring object) is `io.trino.plugin.deltalake.transactionlog:type=TransactionLogAccess,name=<catalog>`. The documentation says its cache hit rates should be close to 1.0. A low rate isn't always a problem, for example just after a restart.

## Hive tables

Hive tables usually have no snapshots. The metastore lists their partitions, and Trino lists files in those locations. A reader can see a mix of old and new files if another process changes a directory during a query.

| Operation | Trino 484 support |
|---|---|
| Time travel and `CREATE OR REPLACE TABLE` | No |
| Writing to external tables | Off until `hive.non-managed-table-writes-enabled=true`. Coordinate with every other writer first. |
| `DELETE` on a table without ACID | Only whole partitions |
| Row-level `UPDATE` and `DELETE` | Transactional ORC tables only. ACID support needs Hive Metastore 3.x. |
| `MERGE` | ACID tables only, according to the documentation |
| ACID writes with query retries on | Rejected. See [[05 - Scaling, Upgrades and Fault Tolerance]]. |
| ACID writes in an explicit transaction | Rejected |
| Tables from Hive Streaming Ingest | Not supported |
| Trino statistics collection for transactional tables | Not supported |

**Insert-only tables** are transactional tables that allow new rows but not row-level updates. Their support also needs Hive Metastore 3.x. Trino has no Hive ACID compaction procedure, so use a compatible Hive service.

### Hive optimize is not atomic

Trino can merge small files in tables without ACID, but this is off by default. You turn it on with a **session property**:

```sql
SET SESSION hive.non_transactional_optimize_enabled = true;

ALTER TABLE hive.sales.orders
EXECUTE optimize(file_size_threshold => '128MB')
WHERE order_date = DATE '2026-11-01';

RESET SESSION hive.non_transactional_optimize_enabled;
```

The first `hive` is the Trino catalog name. The filter here uses a partition column. **Documented:** files below the threshold (default `100MB`) are merged. From the code, Trino refuses transactional tables, bucketed tables and some tables with header or footer settings.

Trino adds the new files **before** it deletes the old ones. Queries running at that time can read both copies and return **duplicate rows**. If it fails partway through deletion, duplicates can remain. The documentation says you may need to clean up the table directory by hand, using the Trino logs and error message.

**Rule of thumb:** for important data, build a replacement partition in a **new location**. Check it, stop readers and writers, and then change the partition's location using a tested process. Keep the old location until you have checked the results. If you must use `optimize`, stop readers **and** writers first, back up the partition, and compare row counts afterwards.

### Hive procedures

| Procedure | What it changes | Main risk |
|---|---|---|
| `sync_partition_metadata` | Adds or removes **metastore entries** after comparing them with storage. Modes: `ADD`, `DROP`, `FULL`. | `DROP` and `FULL` can hide valid partitions if a path or listing is wrong. They don't delete the data files. |
| `create_empty_partition` | Creates an empty partition | Other tools may treat it as complete |
| `register_partition` | Adds a partition entry. Needs `hive.allow-register-partition-procedure=true`. | A wrong location exposes the wrong data |
| `unregister_partition` | Removes a partition entry but keeps its data | Queries no longer see that data |
| `drop_stats` | Removes statistics | Worse plans until they are collected again |
| `flush_metadata_cache` | Clears cached metadata | The next queries may load more from the metastore |

```sql
CALL hive.system.sync_partition_metadata('sales', 'orders', 'ADD', true);
```

The last argument controls case-sensitive partition names, and defaults to `true`. Start with `ADD`. Before using `DROP` or `FULL`, save the current partition list, then compare it with storage. Hive has **no** Trino procedure for snapshot expiry or orphan cleanup.

### Hive limits

| Property | Default in 484 | When to change it and the risk |
|---|---|---|
| `hive.max-partitions-per-scan` | 1,000,000 | Lower it to block expensive scans. A value that is too low blocks valid queries. Raising it can overload the metastore and coordinator. |
| `hive.max-partitions-per-writers` | 100 | Raise it only for a checked write. Too many partitions use memory and create small files. |
| `hive.collect-column-statistics-on-write` | true | Turn it off only if statistics work is a measured write problem. Later plans may be worse. |
| `hive.dynamic-filtering.wait-timeout` | 0m (from code; the documentation gives no default) | Raise it if useful join filters arrive just after scans start. Affected scans may wait. |

## Hudi

Hudi keeps its history in a **timeline** of table actions. Trino 484's connector uses the Hudi 1.2.1 library. The documentation asks for tables from Hudi 0.12.3 or later. This **doesn't prove** that every newer table version or feature works. Test the exact table version and settings.

Trino can only **read** Hudi tables. It doesn't support time travel, or Hudi compaction, cleaning or clustering. **Documented:** Hudi needs access to a Hive Metastore, and its tables must be synced there. Data files must be Parquet. The general metastore page also allows Glue for Hudi, but this file follows the Hudi page. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484). The `$timeline` metadata table shows its actions:

```sql
SELECT * FROM hudi.sales."orders$timeline";
```

- **Copy-on-Write (CoW)** tables rewrite base files when rows change. Trino can read the latest version of their data.
- **Merge-on-Read (MoR)** tables also keep recent changes in log files. Trino can make only **read-optimized** queries, which use base files. It doesn't merge the log files.

> [!danger] Trino can return old Merge-on-Read data without an error
> Trino always lists the latest **base files**. Its table check also accepts Hudi's real-time input formats, but the connector still reads only base files. A table name ending in `_rt` doesn't mean Trino includes the newest changes. Until the writing engine **compacts** them into base files, inserts, updates and deletes in log files can be missing from the results. If users need the latest data, use a compatible engine or use CoW tables.

**Cleaning can break long queries.** Hudi's documentation, read 2026-12-01, says cleaning runs automatically and uses `KEEP_LATEST_COMMITS` by default. It also warns about long-running queries. Set the Hudi writer to keep file versions longer than the longest Trino query. Check both cleaning and compaction in the engine that runs them.

| Property | Default in 484 | When to change it | Risk |
|---|---|---|---|
| `hudi.split-generator-parallelism` | 4 | Creating splits is slow and there is spare capacity | More coordinator work and S3 requests |
| `hudi.split-loader-parallelism` | 4 | Loading partitions is slow and there is spare capacity | More metastore and S3 requests |
| `hudi.max-outstanding-splits` | 1000 | The split queue regularly becomes empty | More coordinator memory |
| `hudi.max-splits-per-second` | 2,147,483,647 | Lower it to protect a busy cluster or storage | Scans may start more slowly |
| `hudi.size-based-split-weights-enabled` | true | Test turning it off if split weights balance work badly | Different scheduling, possibly with less even load |
| `hudi.standard-split-weight-size` | 128MB | Test only after checking how splits are spread across workers | Workers may get too much or too little work |
| `hudi.query-partition-filter-required` | false | Protect large partitioned tables from broad scans | Valid queries may fail |
| `hudi.ignore-absent-partitions` | false | **Keep false** unless missing locations are expected and monitored | True can **silently leave out data** |

[[08 - Object Storage, File Formats and Caching]] covers `hudi.max-split-size`. It has no matching Hudi session property.

## Lakehouse connector

The Lakehouse connector uses one Trino catalog for Iceberg, Delta Lake, Hive and Hudi tables. It uses Hive Metastore or Glue through `hive.metastore`. **Documented:** don't set `iceberg.catalog.type`. Use the Iceberg connector for REST, JDBC, Nessie or Snowflake catalogs, including the REST setup for S3 Tables above.

```properties
connector.name=lakehouse
hive.metastore=glue
hive.metastore.glue.region=eu-west-1
fs.s3.enabled=true
s3.region=eu-west-1
lakehouse.table-type=ICEBERG
```

`lakehouse.table-type` sets the default format for new tables. Its default is `ICEBERG`. The documentation's table creation examples choose the table format with `type`, and the data file format with `format`:

```sql
CREATE TABLE lakehouse.sales.events (id BIGINT)
WITH (type = 'DELTA');
```

> [!warning] Use type, not format, to choose the table format
> The `lakehouse.table-type` description says `format` overrides it. That conflicts with the same page's examples. In code, `type` chooses the table format, and `format` is a data file format. Something like `format = 'DELTA'` doesn't choose Delta and can fail. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

Set `type` explicitly in important `CREATE TABLE` statements. A changed catalog default then can't change the new table's format. The documented choices for `lakehouse.table-type` are `HIVE`, `ICEBERG` and `DELTA`. The Lakehouse page says you can write data in every format, including Hudi. The more specific Hudi page gives **read-only** support, so this file follows that page.

### Settings

**Documented:** configuration, session and table properties, and their behavior, come from the connector for each format. Start with that connector's documentation:

| Setting | Iceberg | Delta Lake | Hive |
|---|---|---|---|
| Split size | `iceberg.max-split-size`, not set. The Iceberg table's split size is used. | `delta.max-split-size`, 128MB | `hive.max-split-size`, 64MB |
| Dynamic filter wait | `iceberg.dynamic-filtering.wait-timeout`, 1s | `delta.dynamic-filtering.wait-timeout`. Its default isn't documented. | `hive.dynamic-filtering.wait-timeout`. Its default isn't documented. |
| Compression | `iceberg.compression-codec`, ZSTD. The documentation also lists LZ4, but see the warning below. | `delta.compression-codec`, ZSTD | `hive.compression-codec`, GZIP |

Hive also has a documented Parquet split size, `hive.parquet.max-split-size`, with a default of 120MB.

> [!warning] Lakehouse can ignore format settings or fail to start
> In the 484 code, formats that share a session property name use the **first definition**, and Hive comes first. Hive's split size and dynamic filter wait can replace the Iceberg and Delta settings. Hive's compression can replace Delta's. **Other shared properties with different defaults can stop the catalog from loading.** Check the startup log, then run `SHOW SESSION LIKE '<catalog>.%'`. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

> [!warning] LZ4 can fail for Iceberg Parquet and Avro
> The documentation lists LZ4 without a file format limit, but the code rejects it for Parquet and Avro. This also applies to the Iceberg connector. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

After any change, test split counts, filter waits and the compression of new files for each format. If one format needs different settings, separate connectors avoid the shared values.

### Procedures

**Documented:** Lakehouse combines the features of its underlying connectors, and their behavior applies. The 484 release notes say it supports procedures such as `system.sync_partition_metadata` and `system.vacuum`. They also list table procedures such as `optimize` and `expire_snapshots`, and sorting Iceberg files with `optimize(sorted_by => ...)`.

From the code, table procedures (`ALTER TABLE ... EXECUTE`) follow the table's actual format. They fail if that format doesn't support them.

> [!warning] Some documented procedures may be missing
> In the 484 code, Lakehouse hides `CALL` procedures when more than one format uses the same name. Examples are `register_table`, `unregister_table` and `flush_metadata_cache`. It also doesn't add Iceberg `migrate`. Calls to these fail. Check before you use them in a recovery plan. Use the format's own connector if you need them. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

**All the dangers for the table's format still apply.** A Hive `optimize` in Lakehouse isn't atomic, and Delta `vacuum` still checks underscore directories. Check the format before you run anything. Don't use one maintenance job for all the tables.

## Run more than one engine safely

The table's format lets engines coordinate **commits**. It doesn't automatically coordinate file deletion, resource use or maintenance schedules.

| Rule | Why |
|---|---|
| Use one real catalog entry or pointer for each writable Iceberg table. | Separate pointers can create two different histories. |
| Check each engine's format version, features, types and delete support. | One engine can make a table that another can't safely use. |
| Give every table its own location. Don't put tables inside other tables. | Cleanup and drops can delete another table's files. |
| Give each job one owner: compaction, expiry, orphan cleanup, and any clustering. | Overlapping jobs cause conflicts and different retention periods. |
| Keep files longer than the longest reader, writer, retry, delayed commit, streaming delay and recovery period. | Physical deletion doesn't wait for those processes. |
| Don't use S3 lifecycle expiry on active table paths. | S3 doesn't know which files the table still needs. |
| Stop orphan cleanup during migrations, restores, backfills and clone checks. | Needed files may not be referenced by the table yet, or only by another table. |
| Use compatible Delta log protection in every writer. | Mixed methods can corrupt the table. |
| Keep a list of tables, locations, owners, writers, retention periods and last successful jobs. | You need this information before deleting anything, and during an incident. |

> [!danger] A longer retention doesn't make shared locations safe
> Table A's cleanup doesn't know about table B. Once table B's files are old enough, the cleanup can delete them, however recently they were read. Use separate locations.

## Property and session names

Replace `<catalog>` with your Trino catalog's name. Don't assume that one connector's property works in another.

| Purpose | Iceberg | Delta Lake | Hive | Hudi |
|---|---|---|---|---|
| Output file target | `iceberg.target-max-file-size`, or the table's `target_max_file_size` | `delta.target-max-file-size`, or session `target_max_file_size` | `hive.target-max-file-size`, or session `target_max_file_size` | No writes |
| Split size, catalog | `iceberg.max-split-size` | `delta.max-split-size` | `hive.max-split-size` | `hudi.max-split-size` |
| Split size, session | `<catalog>.max_split_size` | `<catalog>.max_split_size` | `<catalog>.max_split_size` | None |
| Dynamic filter wait, catalog | `iceberg.dynamic-filtering.wait-timeout` | `delta.dynamic-filtering.wait-timeout` | `hive.dynamic-filtering.wait-timeout` | No matching property in the Hudi docs |
| Dynamic filter wait, session | `<catalog>.dynamic_filtering_wait_timeout` | `<catalog>.dynamic_filtering_wait_timeout` | `<catalog>.dynamic_filtering_wait_timeout` | None |
| Statistics on write, catalog | `iceberg.extended-statistics.collect-on-write` | `delta.extended-statistics.collect-on-write` | `hive.collect-column-statistics-on-write` | No writes |
| Statistics on write, session | `<catalog>.collect_extended_statistics_on_write` | `<catalog>.extended_statistics_collect_on_write` | `<catalog>.collect_column_statistics_on_write` | No writes |
| Partition limit for each writer | `iceberg.max-partitions-per-writer` | `delta.max-partitions-per-writer` | `hive.max-partitions-per-writers` | No writes |
| Allow compaction | No switch | No switch | Session `<catalog>.non_transactional_optimize_enabled` | Not available |
| Minimum retention, catalog | `iceberg.expire-snapshots.min-retention`, `iceberg.remove-orphan-files.min-retention` | `delta.vacuum.min-retention` | None | None |
| Minimum retention, session | `<catalog>.expire_snapshots_min_retention`, `<catalog>.remove_orphan_files_min_retention` | `<catalog>.vacuum_min_retention` | None | None |

**Documented:** Lakehouse uses the underlying connectors' properties. Its [settings section](#settings) warns about differences in code. The documentation doesn't list the sort buffer properties. In code, their prefix in Lakehouse is `lakehouse.` instead of `iceberg.`. Check the names after each upgrade:

```sql
SHOW SESSION LIKE '%retention%';
SHOW CREATE TABLE lake.sales.orders;
```

## Choose a format

Start with **who writes the table and which features they need**. A format that only Trino can use well may be the wrong choice for a shared data platform.

| Need | Usually a good first choice | Why, and what to check |
|---|---|---|
| A new table mainly used by Trino, with changes or changing partitions | **Iceberg version 2** | Trino has its broadest maintenance support here. Check every other engine too. |
| A table managed mainly by Delta tools, also used by Trino | **Delta Lake** | Keep the main writer's format. Check each protocol feature. |
| An existing simple, append-only Hive table | **Keep Hive for now** | A migration has a cost. Move it if you need safe changes, snapshots or safe compaction. |
| A streaming system that already uses Hudi | **Keep Hudi, with Trino as a reader** | Confirm that users can accept the read-optimized view. Use another format if Trino must write. |
| A managed service in AWS | **Iceberg in S3 Tables**, after a test | Test the endpoint, statistics, permissions and maintenance. The 484 docs don't have a setup page. |
| Different formats in one Glue or Hive Metastore | **Separate connectors or Lakehouse** | Lakehouse gives one catalog name. Separate connectors give clearer settings and their own procedures. |

This table is a **rule of thumb**, not a performance ranking. Test the same data, sort order, file sizes, filters, changes and maintenance before comparing speed. Include the cost of rewriting, reading deletes, listing files, planning and keeping history.

**Use Iceberg version 3 only when** you need one of its features, every engine supports that feature, and you accept that Trino's support is experimental. Deletion vectors alone aren't enough reason to upgrade.

## Worked examples

> [!info] Illustrative examples
> These examples use made-up sizes and times. They are built from the Trino 484 documentation, the Iceberg specification, and the Delta Lake documentation described above. Code is used only where the Trino documentation says nothing. They aren't benchmarks. Replace every number with your own measurement.

### 1. Which files will optimize choose?

> [!info] Illustrative
> Built from the `optimize` sections of the Trino 484 Iceberg and Delta Lake documentation. All files are in scope and there are no conflicting changes. The threshold is 100MB.

| Partition | File | Deletes? | Iceberg | Delta |
|---|---|---|---|---|
| A | 20 MB | No | Yes, two files can be merged | Yes |
| A | 30 MB | No | Yes, two files can be merged | Yes |
| B | 400 MB | Yes | No, it isn't below 100MB | No, it isn't below 100MB |
| B | 400 MB | No | No | No |
| C | 40 MB | No | No, it is alone and has no deletes | **Yes**, it is below 100MB |

- **Iceberg input:** 20 + 30 = **50 MB**.
- **Delta input:** 20 + 30 + 40 = **90 MB**.

"Deletes" means a delete file or deletion vector for Iceberg, and a deletion vector for Delta. If the 40 MB file had deletes, Iceberg would select it too. Output sizes also depend on compression, the rows removed and the number of writers.

> [!warning] Leave room for a larger Iceberg rewrite
> From the code, the same files could give **450 MB** of Iceberg input (20 + 30 + 400) and **50 MB** of Delta input. Use the result metrics from a small run to check your plan. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

### 2. Choose a retention period

> [!info] Illustrative
> Built from the physical deletion rules above. Suppose the longest query is 12 hours, the longest write including retries is 30 hours, a delayed commit can take another 72 hours, a stream can be 48 hours behind, and the team must be able to query any point in the last 14 days.

**For history:** a 12-hour query may start from a version that is already 14 days old. The minimum is 14 days + 12 hours = **14.5 days**. Round up to **15 days**. The 48-hour stream delay also fits in this period.

**For uncommitted files:** 30 + 72 = 102 hours, or **4.25 days**. Adding a 2-day safety margin gives 6.25 days. Trino's 7-day minimum is higher, and the history target is higher still.

Use **15 days** for expiry and orphan cleanup in this example. For Delta, use 15 days for `vacuum` too, and check that the log covers the same period. Check branch settings and other engines. This doesn't protect against shared locations or unknown readers. Stop writers before orphan cleanup anyway.

### 3. Rewrite old data after a partition change

> [!info] Illustrative
> Built from the Iceberg `optimize` conditions in the Trino documentation. A table changes from `day(order_time)` to `month(order_time)`. None of its old files has deletes.

| Old day | Files | Selected at 128MB? | Selected at 512MB? |
|---|---|---|---|
| 1 | 60 MB | No, it is the only file | No, it is the only file |
| 2 | 60 MB and 80 MB | Yes, 140 MB | Yes, 140 MB |
| 3 | 300 MB | No, it isn't below the threshold | No, it is the only file |

The documented input is 60 + 80 = **140 MB** for either threshold. Days 1 and 3 stay in the old layout, so raising the threshold doesn't move all the data. If **all** of it must move, copy the full 60 + 60 + 80 + 300 = **500 MB** to a new table. Check the rows and partitions before switching. Plan for both copies until you can safely remove the old table.

> [!warning] optimize may still rewrite more than 140 MB
> The code has a special rule for old partition specs. Here it could select 200 MB at 128MB, or all 500 MB at 512MB. Don't rely on this to move the data, but leave enough capacity for it. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

### 4. Plan storage for compaction

> [!info] Illustrative
> Built from Iceberg's snapshot rules. A table has 10 TiB of current data. Each weekly compaction replaces 2 TiB with about 2 TiB of new data. Expiry runs weekly with a 14-day retention. There are no other changes.

- After the first run: 10 + 2 = **12 TiB**.
- Files replaced by three weekly runs can exist at once, because the oldest set may be waiting for the next expiry. The old files can use 3 × 2 = **6 TiB**.
- Peak estimate: 10 + 6 = **16 TiB**, plus metadata, failed writes, tags, branches and other changes.

If S3 versioning is on, deleted objects can use storage for longer. Check the bucket's versioning and lifecycle rules too. Deletes can therefore free less space than Trino's metrics suggest.

### 5. Choose partition sizes

> [!info] Illustrative
> Built from the Iceberg partition rules, the file size advice in file 08 and the default limit of 100 partitions per writer. A table gets the same amount of data every day, spread evenly.

`day(event_time)` with `bucket(customer_id, 64)` makes up to 365 × 64 = **23,360 partitions a year**.

| Data each day | Average for each day and bucket | Result |
|---|---|---|
| 2 GiB | 2,048 MiB ÷ 64 = **32 MiB** | Too small for the 128-512 MiB rule of thumb. Remove the bucket or use fewer. |
| 50 GiB | 51,200 MiB ÷ 64 = **800 MiB** | Enough data for healthy files, if each bucket doesn't get split across too many writers. |

A 3-day backfill can have 3 × 64 = **192 partitions**. If one writer gets all of them, it exceeds its limit of 100. Trino fails with `Exceeded limit of 100 open writers for partitions`. Load one day at a time first: 64 partitions fit. Check for skew before raising the limit.

### 6. Check an Iceberg scan

> [!info] Illustrative
> Built from the metric names in `IcebergSplitSource.java`. Invented values from two runs of the same query, one before and one after `optimize`. This isn't exact plan output.

```text
Metric                 Before     After
dataFiles               2,400       120
positionalDeleteFiles   3,000         0
dataManifests             180        12
scanPlanningDuration    8.00s     1.50s
```

The second run uses 2,400 - 120 = 2,280 fewer data files, or 95%. It also applies no position delete files. This shows less scan work, but it doesn't prove why the query became faster. Data manifests fell too, so `optimize_manifests` isn't clearly needed. Compare wall time, CPU, input bytes, S3 requests and cache state before choosing the next step. [[06 - Query Optimization]] explains `EXPLAIN ANALYZE VERBOSE`.

## Recommended starting points

These are **rules of thumb** unless they say otherwise. Change one thing at a time and test it as described.

| Area | Start with | How to check |
|---|---|---|
| Iceberg version | Version 2 (**documented default**) | Test every engine before using version 3. |
| Partitioning | One time transform, with no bucket | Check data per partition, file sizes and files skipped by common filters. |
| Sorting | One selective column that is often filtered | Compare input bytes against extra write time and temporary storage. |
| Compaction | Closed time ranges with many small files or deletes. Start with the **documented default** of 100MB. | Check selected bytes, conflicts, output files and query time. |
| Manifest rewrites | Only after `$manifests` and planning time show a problem | Compare manifests and planning time before and after. |
| Iceberg expiry | At least 7 days (**documented minimum**), and longer than your calculated need | Check the oldest reader, branches, tags, streams and recovery needs. |
| Iceberg `retain_last` | **Documented default:** 1. Set a higher value if you need more snapshots. | Check `$snapshots` and branch settings in `$refs`. |
| Iceberg orphan cleanup | No automatic schedule until you have completed the safety checks. Don't use `gc_enabled` as the only protection. | Check location ownership, writers, inventory and a recovery test. |
| Delta `vacuum` | 14 days if unmeasured, then a calculated value of at least 7 days | Check clones, streams, change data, underscore directories and time travel. |
| Delta S3 commits | Keep conditional writes on (**documented default**) | Check every writer before any change. |
| Statistics | Keep collection on write on (**documented default** for Iceberg, Delta and Hive). Run `ANALYZE` after large changes. Drop the statistics first when the documentation says to. | Compare row estimates with actual rows. |
| Hive `optimize` | Keep it off. Replace partitions in a new location instead. | Check row counts and make sure the old location isn't in use. |
| Hudi | Use Trino for data whose delay is acceptable | Compare with a compatible Hudi reader before and after compaction. |
| Lakehouse | Set `type` explicitly. Use the documented settings for each format, then check for shared values. | Test split counts, filter waits and Delta compression by format. |
| S3 Tables | Let AWS maintain the tables | Check job status, metadata size, statistics and commit conflicts. |

A safe weekly Iceberg review could use these queries:

```sql
SELECT content, count(*) AS files, sum(file_size_in_bytes) AS bytes
FROM lake.sales."orders$files"
GROUP BY content;

SELECT count(*) AS manifests, sum(length) AS bytes
FROM lake.sales."orders$manifests";

SELECT committed_at, snapshot_id, operation, summary
FROM lake.sales."orders$snapshots"
ORDER BY committed_at DESC
LIMIT 20;

SELECT * FROM lake.sales."orders$refs";
```

In `$files`, `content` is 0 for data, 1 for position deletes and 2 for equality deletes. These queries read metadata, which can still be expensive for a very large table. The byte total for delete files may count a shared Puffin file more than once, because several deletion vectors can be in one file.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Queries get slower after many updates | Many delete files or deletion vectors | Check delete counts. Run `optimize` on quiet ranges, then compare the results. |
| `optimize` finishes, but S3 storage grows | Old snapshots, versions or removed files still use the old data | This is expected. Check retention, tags and branches. Use the correct cleanup later. |
| Iceberg planning is slow, but few rows are read | Many manifests, or weak partition filters | Check `$manifests`, split metrics and filters. Then consider `optimize_manifests`. |
| `optimize` leaves a file alone | It isn't below the threshold. For Iceberg, it can also be the only file in its partition, with no deletes. | Check the documented conditions. If it is too large, calculate the extra work and raise the threshold for a narrow range. |
| `optimize` rewrites more than expected | The code can select more Iceberg files than the documentation says | Use a narrow filter, and check the metrics. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484). |
| Orphan cleanup runs on a table with `gc_enabled=false` | The code doesn't make the check that the documentation describes | **Stop the schedule.** Check deleted files, then restrict who can run the procedure. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484). |
| `partition_filter argument must be provided for partitioned tables` | The code needs a filter that the documentation shows as optional | Add one partition at a time with a filter, and check the rows. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484). |
| `ICEBERG_COMMIT_ERROR` or `TRANSACTION_CONFLICT` | Another writer changed related data or metadata | Find the other commit. Run jobs at different times and check the table before you retry. |
| `Retention specified (...) is shorter than the minimum retention` | The value is below the minimum | Use a safe longer value. Don't lower the minimum just to make the command work. |
| `expire_snapshots` refuses the table | `gc_enabled=false`, a custom location provider, or another check | Find out why it was set. Don't turn garbage collection on until you know who uses the files. |
| Files are missing after orphan cleanup | Shared location, delayed commit, wrong metadata, or files used by another table | **Stop all writers and cleanup.** Save logs, metadata and S3 evidence. Recover object versions before anything else changes. |
| A long query fails with missing files | Expiry, `vacuum`, Hudi cleaning or AWS maintenance deleted files it needed | Stop cleanup. Compare the file's deletion time with the query and retention period. Increase the retention. |
| A Delta table looks missing | Unsupported reader version or feature, or a catalog or permission problem | Check the protocol, catalog entry and DEBUG logs. Don't recreate it. |
| Trino can read a Delta table but not write to it | A writer feature, generated or identity column, UniForm or column mapping mode | Use a compatible writer, or plan and test a migration. |
| Delta writes disagree or are lost | Writers used different methods to protect the log | **Stop every writer.** Keep the log and data. Ask a Delta expert to check the table before any repair. |
| A Delta streaming checkpoint is missing | Trino `vacuum` removed old files from an underscore directory | Stop the stream and `vacuum`. Recover the files if possible. Move checkpoints out of the table. |
| Hive returns duplicate rows after `optimize` | Queries overlapped the operation, or it failed during deletion | Stop access. Use the logs, backup and file list to find the duplicates before deleting anything. |
| Trino shows older Hudi rows than another engine | Trino read base files, and recent changes are still in log files | Check compaction. Use a reader that supports real-time queries if needed. |
| A Lakehouse catalog fails with `Conflicting session property` | The code requires matching defaults for this shared property | Make the values the same, or use separate connectors. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484). |
| Delta files in Lakehouse use GZIP instead of the documented ZSTD | The code can use Hive's `compression_codec` | See [Where documentation and code differ](#where-documentation-and-code-differ-in-484). Set and test the Lakehouse session property, or change the Hive property for both formats. |
| `S3 Tables do not support analyze` | The code rejects `ANALYZE` on S3 Tables, which the documentation doesn't mention | See [Where documentation and code differ](#where-documentation-and-code-differ-in-484). Don't keep retrying. Test important join plans and data layout without those statistics. |
| S3 Tables snapshots keep growing | Branches, tags or `history.expire.*` properties may block AWS snapshot management | Check AWS maintenance status and the current AWS rules before changing anything. |
| A writer reports too many open partitions | Too many partitions went to one writer | Load fewer partitions at a time, or change the partitioning. Check memory and file sizes before raising the limit. |

## Debugging

**If files are missing, stop cleanup first.** Don't run repair, orphan cleanup, `vacuum`, rollback or registration until you know which metadata is correct. Those commands can remove evidence or recovery options.

### 1. Identify the table

Record the Trino catalog, connector, real table format, location, catalog entry, table version and current snapshot or log version. In Lakehouse, check the `type`. List every writer and cleanup service, including AWS services.

```sql
SHOW CREATE TABLE lake.sales.orders;
SELECT * FROM lake.sales."orders$properties";
SELECT * FROM delta.sales."orders$history" ORDER BY version DESC LIMIT 20;
```

The `$properties` query is for Iceberg. The `$history` query is for Delta Lake.

### 2. Decide whether it's a data, planning or scan problem

| Evidence | What to check |
|---|---|
| **Wrong or missing rows** | Snapshot or version, rollback, branch, recent commits, and the Hudi view. For Hive, check for overlapping file changes. |
| **Slow before scans start** | Catalog calls, metadata size, manifests, Delta log, coordinator CPU, garbage collection and S3 throttling |
| **Too many files or bytes** | Filters, partition rules, sorting, file statistics and small files |
| **Slow scan with few bytes** | Delete files or vectors, network, worker CPU and other work |
| **Poor join plan** | NDV, row estimates, old statistics and missing columns |

Run the query with `EXPLAIN ANALYZE VERBOSE` when it is safe to run it again. **This runs the statement, including writes.** For an Iceberg scan, look for `dataFiles`, `dataManifests`, `skippedDataManifests`, `equalityDeleteFiles`, `positionalDeleteFiles`, `deletionVectorFiles` and `scanPlanningDuration`. Not every query has every metric.

### 3. Check Iceberg history

```sql
SELECT * FROM lake.sales."orders$history" ORDER BY made_current_at DESC LIMIT 20;
SELECT * FROM lake.sales."orders$metadata_log_entries" ORDER BY timestamp DESC LIMIT 20;
SELECT * FROM lake.sales."orders$refs";
SELECT * FROM lake.sales."orders$partitions" LIMIT 100;
```

Compare `$history` with `$snapshots`, especially after a rollback. `$history` shows which snapshots became current. `$snapshots` also lists snapshots that aren't in that history. In 484, `$snapshots`, `$history` and `$metadata_log_entries` show time zone timestamps in **UTC**.

### 4. Check maintenance and deletion

1. Match query IDs, commits, maintenance jobs and object deletion times in UTC.
2. Find which identity deleted the object, if S3 logging recorded it. Check lifecycle rules and AWS maintenance too.
3. Find out whether the missing file belongs to a current or old snapshot, another table, a clone or an unfinished commit.
4. Check each job's **actual** retention, including session, branch, AWS and engine settings.
5. Save the metadata, log, storage inventory and version IDs before any recovery. Use a copy to test the repair.

**Trino's caches can hide a change for a while.** Check the metadata's actual location before you assume data is missing. File 08 explains how each cache works and when it refreshes. Clearing a cache **doesn't** restore deleted files. Use [[14 - Monitoring and Troubleshooting]] for logs and metrics, and [[06 - Query Optimization]] for plans.

### Where documentation and code differ in 484

**The main text follows the documentation.** Use this table if a result doesn't match it, and check each difference again after an upgrade. Documentation paths are under `docs/src/main/sphinx/`. Code paths are under `plugin/`. `ICE` means `trino-iceberg/src/main/java/io/trino/plugin/iceberg`, `DEL` means `trino-delta-lake/src/main/java/io/trino/plugin/deltalake`, and `LAKE` means `trino-lakehouse/src/main/java/io/trino/plugin/lakehouse`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| **Iceberg `gc_enabled` and orphan files** | It controls orphan removal (`connector/iceberg.md`), and can prevent it (`release/release-484.md`). | `remove_orphan_files` doesn't check it (`ICE/IcebergMetadata.java`, `ICE/procedure/RemoveOrphanFiles.java`). | **Files can be deleted even when it is false.** Restrict the procedure and stop its schedules too. |
| **Iceberg `gc_enabled` and `DROP TABLE`** | It can stop `DROP TABLE` from deleting table files (`release/release-484.md`). | With Iceberg's file cleanup, data and delete files are kept. Manifests, metadata and statistics are still deleted (`dropTable` in `ICE/catalog/glue/TrinoGlueCatalog.java`, and Iceberg 1.12.0's `CatalogUtil.java`). | **The table can't be restored from its remaining data files alone.** |
| **Iceberg `DROP TABLE` outside the base directory** | Not supported (`connector/iceberg.md`). | Hive Metastore, Glue and JDBC don't refuse the drop. They try to delete referenced files, wherever they are (`ICE/catalog/hms/TrinoHiveCatalog.java`, `ICE/catalog/glue/TrinoGlueCatalog.java`, `ICE/catalog/jdbc/TrinoJdbcCatalog.java`). | **Files outside the directory can be lost.** Don't expect an error to protect them. |
| **Iceberg `optimize` files** | In each partition, files **below** the threshold are merged if there is more than one, or one has delete files (`connector/iceberg.md`). | Files **at** the threshold can be selected, and files of any size with deletes. Once it finds a file from an old partition spec, single files with no deletes can be selected too (`ICE/IcebergSplitSource.java`). | A run can cost more than planned. Use a narrow filter and check the metrics. |
| **Iceberg partition deletes** | Whole-partition deletes need filters only on identity partition columns (`connector/iceberg.md`). | Complete ranges for some ordered transforms, such as `day`, can also be enforced (`ICE/IcebergUtil.java`). | Some other deletes may only change metadata. Check the plan and don't depend on it. |
| **Iceberg `retain_last`** | Defaults to 1 (`connector/iceberg.md`). | If it isn't set, the code uses the table's `history.expire.min-snapshots-to-keep`. It uses 1 only if that property isn't set either (`ICE/IcebergMetadata.java`, and Iceberg 1.12.0's `TableProperties.java`). | More snapshots may be kept, which uses more storage. Set `retain_last` explicitly. |
| **Iceberg expiry and branches** | Expiry affects all snapshots older than a threshold that can't be below the minimum. The same page's `$refs` section describes branch and tag settings (`connector/iceberg.md`). | Branches and tags can protect older snapshots. A branch's own rule can also remove newer ones, because only the procedure's threshold is checked against the minimum (`ICE/IcebergMetadata.java`, and Iceberg 1.12.0's `RemoveSnapshots.java`). | **History can be lost before 7 days**, or kept longer than expected. Check `$refs`. |
| **Iceberg orphan file matching** | All old files in the data directory that metadata doesn't link to are removed (`connector/iceberg.md`). | It lists the table location, not a `data_location` outside it. It keeps any file whose **name** matches a referenced file (`ICE/procedure/RemoveOrphanFiles.java`). | Some orphans may remain. Don't treat the result as a complete storage check. |
| **Iceberg `optimize_manifests`** | Manifest files are grouped by the partitioning columns (`connector/iceberg.md`). | Only data manifests are rewritten, and only the **first** partition field is used for grouping (`ICE/procedure/OptimizeManifests.java`). | Filters on later fields may not improve. Delete manifests aren't rewritten. |
| **Iceberg rollback target** | Rolls back to a previous snapshot (`connector/iceberg.md`). | Accepts any snapshot ID the table knows, even one that isn't an ancestor (`ICE/IcebergMetadata.java`, and Iceberg 1.12.0's `SetSnapshotOperation.java`). | Check the ID carefully. A wrong valid ID may be accepted. |
| **Iceberg `partition_filter`** | Shown as an option for choosing partitions (`connector/iceberg.md`). | Required if the source is partitioned (`ICE/IcebergMetadata.java`). | **The command fails without it.** |
| **Iceberg transforms** | `truncate` uses the first characters of a value. `void` isn't listed (`connector/iceberg.md`). | The parser accepts `void`, and Iceberg's `truncate` also works with numbers (`ICE/PartitionFields.java`, and the Iceberg specification). | You may see these in tables from other tools. Use the documented forms for new tables. |
| **Changeable Iceberg table properties** | Lists nine properties (`connector/iceberg.md`). | Also accepts `extra_properties`, `compression_codec`, `gc_enabled`, `orc_bloom_filter_columns`, `parquet_bloom_filter_columns`, `parquet_writer_row_group_size` and `target_max_file_size` (`ICE/IcebergMetadata.java`). | Plan around the documented list. Test any others first. |
| **Iceberg `ANALYZE` columns** | Without `columns`, collects statistics for all columns (`connector/iceberg.md`). | Skips some types, including arrays, maps, rows, geospatial types and variant (`ICE/IcebergMetadata.java`). | Missing NDV for these columns may be normal. |
| **Statistics on S3 Tables** | `ANALYZE` collects statistics, and collection on write is on by default. No S3 Tables exception is given (`connector/iceberg.md`). | `ANALYZE` fails, and extended statistics aren't written (`ICE/IcebergMetadata.java`). | **Scheduled `ANALYZE` queries fail.** Test join plans without these statistics. |
| **Iceberg LZ4 compression** | `iceberg.compression-codec` and `compression_codec` list LZ4, with no file format limit (`connector/iceberg.md`). | LZ4 is rejected for Parquet and Avro (`ICE/IcebergTableProperties.java`, `ICE/IcebergAvroFileWriter.java`). | **Table creation or writes can fail.** The documented default is ZSTD. |
| **`iceberg.split-manager-threads`** | Twice the coordinator's CPUs (`connector/iceberg.md`). | The default is no more than 32 (`ICE/IcebergConfig.java`). | Above 16 CPUs, the default is lower than documented. Set a value only after testing. |
| **Iceberg retention error** | Minimum retention can be set with a catalog session property (`connector/iceberg.md`). | The error always says `iceberg.`, whatever your catalog's name is (`ICE/IcebergMetadata.java`). | Use your Trino catalog's name in `SET SESSION`. |
| **Delta `optimize` files** | All files below the threshold are merged (`connector/optimize.fragment`). | A small file alone in its partition is skipped unless it has a deletion vector (`DEL/DeltaLakeSplitManager.java`). | Some small files may remain. Another run may not change them. |
| **Delta statistics on write** | The docs disagree. The property reference says they are collected on write by default, but the statistics section says writes don't update them (`connector/delta-lake.md`). | `INSERT` and `CREATE TABLE AS` update them by default (`DEL/DeltaLakeMetadata.java`). | The main text follows the property reference. Still run `ANALYZE` regularly, as documented. |
| **Delta variant** | The docs disagree. The type table includes it, but the feature table doesn't and says no other features are supported (`connector/delta-lake.md`). | Variant and its preview are in the reader list, but not the writer list (`DEL/transactionlog/DeltaLakeTableFeatures.java`). | The main text follows the feature table. Reads may work, but test them first. Don't plan writes. |
| **Delta type widening preview** | Type widening is read-only. No other features are supported, and the preview isn't listed (`connector/delta-lake.md`). | The reader list also includes the preview (`DEL/transactionlog/DeltaLakeTableFeatures.java`). | A table may be readable without being documented as supported. |
| **Hudi metastore** | The docs disagree. The Hudi page requires Hive Metastore (`connector/hudi.md`), but the general page also allows Glue (`object-storage/metastores.md`). | The shared metastore setting accepts `thrift` and `glue` (`trino-hive/src/main/java/io/trino/plugin/hive/metastore/MetastoreTypeConfig.java`). | The main text follows the Hudi page. Test Glue before you rely on it. |
| **Lakehouse writes to Hudi** | The docs disagree. The overview says you can query and write Hudi (`connector/lakehouse.md`), but the Hudi page gives read access only (`connector/hudi.md`). | The insert, create and merge code doesn't handle Hudi (`LAKE/LakehouseMetadata.java`). | The main text follows the Hudi page. **Hudi writes fail.** |
| **Lakehouse table format property** | The docs disagree. The `lakehouse.table-type` description says `format`, but the examples use `type` (`connector/lakehouse.md`). The Iceberg page says `format` is the data file format (`connector/iceberg.md`). | `type` chooses the table format (`LAKE/LakehouseTableProperties.java`). | Use `type`, as in the examples. Using `format` for this can make the statement **fail**. |
| **Lakehouse settings** | Session and configuration properties, and their behavior, come from the underlying connectors (`connector/lakehouse.md`). | The first definition of a shared session property wins: Hive, Iceberg, Delta, then Hudi. Default values can differ for `max_split_size`, `dynamic_filtering_wait_timeout` and `compression_codec`. Hive supplies 64MB, 0 and GZIP. Compression affects Hive and Delta, not Iceberg. Other different defaults cause `Conflicting session property` (`LAKE/LakehouseSessionProperties.java`). | **The catalog may not start**, and some Iceberg and Delta settings may have no effect. Use matching values for other shared properties. Set these three in the Hive properties or the session, and test each format. |
| **Lakehouse procedures** | Combines the features of the underlying connectors (`connector/lakehouse.md`). The release notes list some of its procedures (`release/release-484.md`). | Hides `CALL` procedures with names used by more than one format. Iceberg `migrate` isn't included (`LAKE/LakehouseConnector.java`, `LAKE/LakehouseIcebergModule.java`). | **Some calls fail.** Use the format's own connector if you need them. |

## Checklist

**Before creating or changing a table**

- [ ] The main writer, all readers and all maintenance services support the table's version and features.
- [ ] There is one real catalog pointer for each writable Iceberg table.
- [ ] The table has its own location. No other table is above or below it.
- [ ] Partition sizes and writer counts have been calculated, and common filters have been tested.
- [ ] Branches, tags, change data, streams, clones and recovery needs are recorded.
- [ ] In Lakehouse, `type` is explicit. Documented settings have been checked against the actual values and startup logs.
- [ ] Relevant rows in [Where documentation and code differ](#where-documentation-and-code-differ-in-484) have been checked.

**Before maintenance**

- [ ] Each job has one owner. Other schedules and AWS services have been checked.
- [ ] The table's format, location and current metadata or log version are recorded.
- [ ] Retention is longer than the longest reader, writer, delayed commit, stream delay and recovery need.
- [ ] For Iceberg expiry, `retain_last` is explicit if you need more than 1 snapshot. `$refs` has been checked.
- [ ] `gc_enabled=false` isn't the only protection against orphan cleanup or a table drop.
- [ ] For compaction, the input size, free cluster capacity, conflicts and extra storage have been checked.
- [ ] For orphan cleanup or Delta `vacuum`, locations, uncommitted files, shared files and recovery have all been checked.
- [ ] Delta underscore directories and change data files have been checked before `vacuum`.
- [ ] Hive readers **and** writers are stopped before `optimize`.
- [ ] Trino orphan cleanup isn't used on S3 Tables.

**After maintenance**

- [ ] The result, commit, failures and metrics have been recorded.
- [ ] Important row counts and totals have been checked in every engine.
- [ ] File sizes, deletes, manifests, planning time and query cost have been compared.
- [ ] Old versions have been checked against the recovery promise.
- [ ] Storage and S3 object versions are being monitored.

## Sources

**Trino 484 source and documentation** (paths are relative to the Trino repository at tag `484`):

- Iceberg documentation: `docs/src/main/sphinx/connector/iceberg.md` and `docs/src/main/sphinx/object-storage/metastores.md`.
- Iceberg source, in `plugin/trino-iceberg/src/main/java/io/trino/plugin/iceberg/`: `IcebergConfig.java`, `IcebergSessionProperties.java`, `IcebergTableProperties.java`, `IcebergMetadata.java`, `IcebergSplitSource.java`, `IcebergMergeSink.java`, `IcebergPageSink.java`, `IcebergFileWriterFactory.java`, `IcebergUtil.java`, `PartitionFields.java`, `TableStatisticsReader.java`, and the `procedure/`, `catalog/` and `system/` packages. `procedure/RemoveOrphanFiles.java` contains the orphan cleanup code.
- S3 Tables evidence: `docs/src/main/sphinx/release/release-471.md`, `TrinoRestCatalog.java`, `IcebergMetadata.java`, and the test classes `IcebergQueryRunner.java` and `TestIcebergS3TablesConnectorSmokeTest.java`. Tests aren't product documentation.
- Delta Lake: `docs/src/main/sphinx/connector/delta-lake.md`, and these files in `plugin/trino-delta-lake/src/main/java/io/trino/plugin/deltalake/`: `DeltaLakeConfig.java`, `DeltaLakeMetadata.java`, `DeltaLakeSplitManager.java`, `procedure/VacuumProcedure.java` and `transactionlog/DeltaLakeTableFeatures.java`.
- Hive: `docs/src/main/sphinx/connector/hive.md`, `docs/src/main/sphinx/connector/optimize.fragment`, and `HiveMetadata.java`, `HiveConfig.java`, `HiveSessionProperties.java` and the `procedure/` package in `plugin/trino-hive/src/main/java/io/trino/plugin/hive/`.
- Hudi: `docs/src/main/sphinx/connector/hudi.md`, the configuration, session, metadata and split classes in `plugin/trino-hudi`, `HudiReadOptimizedDirectoryLister.java`, and `HiveUtil.java`.
- Lakehouse: `docs/src/main/sphinx/connector/lakehouse.md`, and `LakehouseConnector.java`, `LakehouseSessionProperties.java`, `LakehouseMetadata.java`, `LakehouseTableProperties.java` and `LakehouseIcebergModule.java` in `plugin/trino-lakehouse/src/main/java/io/trino/plugin/lakehouse/`.
- Differences between the documentation and code are listed under [Where documentation and code differ](#where-documentation-and-code-differ-in-484).
- Local staging and changes in 484: `docs/src/main/sphinx/object-storage/file-system-local.md` and `docs/src/main/sphinx/release/release-484.md`.

**Apache Iceberg 1.12.0, read 2026-12-01:**

- [Specification](https://github.com/apache/iceberg/blob/apache-iceberg-1.12.0/format/spec.md), [maintenance](https://github.com/apache/iceberg/blob/apache-iceberg-1.12.0/docs/docs/maintenance.md), [configuration](https://github.com/apache/iceberg/blob/apache-iceberg-1.12.0/docs/docs/configuration.md), [Spark procedures](https://github.com/apache/iceberg/blob/apache-iceberg-1.12.0/docs/docs/spark-procedures.md) and [reliability](https://github.com/apache/iceberg/blob/apache-iceberg-1.12.0/docs/docs/reliability.md).
- [Core source](https://github.com/apache/iceberg/tree/apache-iceberg-1.12.0/core/src/main/java/org/apache/iceberg): `TableProperties.java`, `RemoveSnapshots.java`, `SetSnapshotOperation.java`, `BaseRewriteFiles.java`, `MergingSnapshotProducer.java`, `BaseRowDelta.java`, `CatalogUtil.java` and `MetricsConfig.java`.

**Delta Lake and Apache Hudi, read 2026-12-01:**

- Delta Lake: [protocol](https://github.com/delta-io/delta/blob/master/PROTOCOL.md) (the current version, not pinned to a release) and [table utility commands](https://docs.delta.io/delta-utility/).
- Apache Hudi: [table and query types](https://hudi.apache.org/docs/table_types) and [cleaning](https://hudi.apache.org/docs/cleaning). These are the current documentation pages. They don't prove what Trino's connector supports.

**AWS, read 2026-12-01:**

- S3 Tables access: [S3 Tables Iceberg REST endpoint](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-integrating-open-source.html) and [Glue Iceberg REST endpoint](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-integrating-glue-endpoint.html).
- S3 Tables maintenance: [overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-maintenance-overview.html), [table maintenance](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-maintenance.html), [table bucket maintenance](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-table-buckets-maintenance.html) and [considerations](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-considerations.html).
- Glue REST: [connect to the Data Catalog](https://docs.aws.amazon.com/glue/latest/dg/connect-glu-iceberg-rest.html), [access methods](https://docs.aws.amazon.com/glue/latest/dg/access_catalog.html) and [limits](https://docs.aws.amazon.com/glue/latest/dg/limitation-glue-iceberg-rest-api.html).
- Glue optimizers: [overview](https://docs.aws.amazon.com/glue/latest/dg/table-optimizers.html), [snapshot retention](https://docs.aws.amazon.com/glue/latest/dg/snapshot-retention-management.html), [orphan file deletion](https://docs.aws.amazon.com/glue/latest/dg/orphan-file-deletion.html) and [considerations](https://docs.aws.amazon.com/glue/latest/dg/optimizer-notes.html).

## Self-check questions

1. Why can `optimize` use more S3 storage, and what has to happen before its old Iceberg files can be deleted?
2. What does the Trino documentation say `gc_enabled` controls? Why isn't it enough to protect files?
3. A 400 MB file has deletes, and the `optimize` threshold is 100MB. What do the Iceberg and Delta documentation say?
4. Why might a 7-day minimum still be unsafe? Name three things to measure.
5. Why can Trino's Delta `vacuum` delete a streaming checkpoint that Delta Lake's `VACUUM` would keep?
6. A Delta table exists in the metastore, but Trino says it doesn't. What format problem should you check?
7. Why can a Hudi Merge-on-Read table return old data, even when its name ends in `_rt`?
8. Where does the documentation say Lakehouse settings come from? What should you check before relying on them?

> [!success]- Answers
> 1. `optimize` writes new files while older snapshots still use the old ones. Every snapshot that uses the old files must expire, including any kept by a branch or tag. Then cleanup can delete them.
> 2. It says `gc_enabled` controls garbage collection, such as snapshot expiry and orphan file removal. The 484 code differs and doesn't check it for orphan removal. Restrict the procedure, stop its schedules and check who uses the files.
> 3. Neither selects it, because it isn't below 100MB. The Iceberg code differs and can select it because it has deletes, so leave capacity for that.
> 4. The minimum doesn't know how your systems work. Measure, for example, the longest query, write including retries, delayed commit, stream delay and recovery period. Even a long retention doesn't make a shared location safe.
> 5. Trino skips only `_delta_log`. Delta Lake's documentation says its command skips directories that start with `_`.
> 6. Check the reader version and required reader features. If one is unsupported, Trino writes a DEBUG log message and returns no table. Check the catalog and permissions too.
> 7. Trino reads only its latest base files. It doesn't merge recent changes from log files until Hudi compacts them into base files.
> 8. They come from the connector for each table format. The code can use Hive's values for other formats, or stop the catalog from loading if shared defaults differ. Check the startup log, `SHOW SESSION`, and test each format.

**Next:** [[10 - Relational and Warehouse Connectors]]
