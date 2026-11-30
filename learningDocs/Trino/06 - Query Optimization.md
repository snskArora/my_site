#trino #performance

# Query Optimization

> [!abstract] What you will learn
> - How to read `EXPLAIN` and `EXPLAIN ANALYZE` from Trino 484, line by line.
> - What joins, aggregations, subqueries and window functions make Trino do.
> - How table statistics drive the cost-based optimizer, and what happens when they are missing.
> - Why Trino picks a broadcast or partitioned join, with the actual rules and cost arithmetic.
> - How to tell whether pushdown and dynamic filtering are working.
> - How to find and fix skew, large sorts, heavy aggregations and slow writes.
> - Which optimizer settings matter, with their defaults, session names and risks.
> - A repeatable method for going from a slow query to a tested fix.

This file describes open-source Trino 484. It uses the words defined in [[01 - How Trino Works]], such as fragment, stage, task, split, exchange, build side and probe side. Unless a section says otherwise, it describes the default mode, where `retry-policy` is `NONE`.

## Summary

- **Read less, move less, keep less in memory.** Most useful query fixes do one of these. Try them before adding hardware.
- Use `EXPLAIN` to see what Trino **plans** to do. Use `EXPLAIN ANALYZE` to see what it **did**. `EXPLAIN ANALYZE` runs the statement, including any writes.
- **Compare estimated rows with actual rows first.** A large gap near the bottom of the plan can cause bad choices above it. `?` means that Trino has no estimate.
- **Keep statistics current on join, filter and grouping columns.** Without them, Trino can't compare join costs. It falls back to simpler rules.
- **A broadcast join copies the build side to every task that runs the join. A partitioned join spreads both sides.** The broadcast size limit is `100MB` by default, and it often decides before cost does.
- **Dynamic filtering** uses values from the build side to skip probe-side data while the query runs. It helps most when the build side is small and selective.
- **Adding workers does not fix one hot key.** Rows with the same key go to the same task in a normal partitioned join, aggregation or window.
- **Test fixes in one session first.** Session properties affect only your own queries. Change server settings only after testing with a realistic workload.

## SQL concepts you need for plans

The examples use an `orders` table with one row per order, and a smaller `customers` table with one row per customer.

### Joins

A **join** combines rows from two inputs, usually where a key matches.

| SQL | What it returns | What to watch for |
|---|---|---|
| `a JOIN b ON ...` (inner join) | Only matching pairs of rows | If a key appears 3 times in `a` and 4 times in `b`, the result has `3 × 4 = 12` rows for that key. This is called **fan-out**. |
| `a LEFT JOIN b ON ...` | Every row of `a`, with `b` columns set to `NULL` (no value) when there is no match | A condition such as `WHERE b.status = 'OPEN'` removes the unmatched rows, so the result is the same as an inner join. To keep unmatched rows, put the condition in `ON`. |
| `a RIGHT JOIN b ON ...` | Every row of `b`, plus the matches from `a` | With the default `AUTOMATIC` distribution, it uses a partitioned join when it has a normal equality condition. |
| `a FULL JOIN b ON ...` | All matched and unmatched rows from both sides | With `AUTOMATIC`, it also uses a partitioned join when it has a normal equality condition. |
| `a CROSS JOIN b` | Every possible pair of rows | 1 million rows × 1,000 rows gives 1 billion rows. A missing join condition can cause this by accident. |
| `WHERE a.id IN (SELECT id FROM b)` | Rows of `a` with a match in `b`, without repeating them for each match. This is a **semi-join**. | It avoids join fan-out. The optimizer may rewrite it as another type of join. |
| `WHERE NOT EXISTS (...)` | Rows with no match. This is an **anti-join**. | Prefer it to `NOT IN` when the subquery can return `NULL`. With `NOT IN`, one `NULL` in a non-empty subquery result can stop every row from being returned. |

An **equality condition** such as `a.id = b.id` lets Trino use a hash lookup. Conditions such as `a.ts BETWEEN b.start_ts AND b.end_ts` can't be used as hash keys. Without an equality condition, Trino usually has to copy the build side to the join tasks and may compare many more rows. If the business rules allow it, add an equality condition, such as a shared date or customer.

### Aggregations

An **aggregation** turns many rows into fewer results. `count`, `sum`, `avg`, `min` and `max` are aggregate functions. `GROUP BY customer_id` makes one result per customer. The number of different values in a column is its **cardinality**, or **NDV** (number of distinct values).

```sql
SELECT customer_id, count(*) AS order_count, sum(amount) AS total_amount
FROM lake.sales.orders
WHERE order_date >= DATE '2026-01-01'
GROUP BY customer_id
HAVING count(*) > 10;
```

`WHERE` filters rows **before** grouping, and `HAVING` filters groups **after** it. If a condition doesn't depend on an aggregate, put it in `WHERE`, so that less data needs to be grouped.

`count(DISTINCT user_id)` counts each user once. It's often expensive because Trino must keep track of the different values. `ROLLUP`, `CUBE` and `GROUPING SETS` calculate several kinds of totals in one query. They can also make several grouped versions of each input row.

### Window functions

A **window function** calculates a value across related rows but **keeps each row**. An aggregation with `GROUP BY` reduces them to one row per group. This query numbers each customer's orders, with the newest first:

```sql
SELECT customer_id, order_id, order_ts,
       row_number() OVER (
         PARTITION BY customer_id
         ORDER BY order_ts DESC, order_id DESC
       ) AS rn
FROM lake.sales.orders;
```

- `PARTITION BY` splits rows into groups that are calculated separately. This is not the same as a table partition. In most cases, all the rows for one value must reach the same task.
- `ORDER BY` inside `OVER` sets the order within each group. Adding `order_id` breaks ties, so the result is the same every time, provided `order_id` is unique.
- Without `PARTITION BY`, all rows form one group. That can send the whole input to one task.
- `rank()` gives tied rows the same number and then leaves gaps. `dense_rank()` doesn't leave gaps. `row_number()` gives every row a different number.
- Functions such as `sum(amount) OVER (...)` can use a **frame**, which is the set of rows to include around the current row. With `ORDER BY` but no explicit frame, the default frame ends with the current row and any rows tied with it. Write `ROWS BETWEEN ...` when you need an exact row-based running total.

### Common table expressions and other syntax

| SQL | What it means | Why it matters |
|---|---|---|
| `WITH recent AS (...)` | Gives a subquery a name. This is a **CTE** (common table expression). | **Documented:** Trino puts the CTE's SQL in each place where it is used. It isn't saved as a temporary table. Using an expensive CTE more than once can repeat the work, so check the plan for repeated scans. If you need to reuse it, consider a table or materialized view (a saved query result), depending on what the connector supports. |
| Correlated subquery | A subquery that uses a value from the outer query | Trino usually rewrites it as a join. Look for extra joins and aggregations in the plan. |
| `UNION` and `UNION ALL` | `UNION` removes duplicate rows. `UNION ALL` keeps them. | Use `UNION ALL` when duplicates are impossible or wanted, so Trino doesn't have to remove them. |
| `ORDER BY ... LIMIT 100` | Returns the first 100 rows in that order. This is called **Top-N**. | Trino can keep the best rows without sorting everything. `LIMIT` without `ORDER BY` can return any matching rows. |
| `approx_distinct(user_id)` | Estimates the number of distinct values | **Documented:** its standard error is 2.3%, but that isn't a limit on the error for any one query. Use it only when an estimate is acceptable. |

## Reading EXPLAIN

A **query plan** shows the steps Trino will take. `EXPLAIN` creates a plan without running the statement. Planning still reads metadata and statistics, so it can put load on the metastore or source.

```sql
EXPLAIN
SELECT customer_id, count(*)
FROM lake.sales.orders
GROUP BY customer_id;
```

| Command | What it does | When to use it |
|---|---|---|
| `EXPLAIN` or `EXPLAIN (TYPE DISTRIBUTED)` | Shows the planned fragments without running the statement | The normal starting point |
| `EXPLAIN (TYPE IO, FORMAT JSON)` | Shows the input tables, column constraints and output table as JSON (JavaScript Object Notation, a text format for data) | To check what will be read or written |
| `EXPLAIN (TYPE VALIDATE)` | Checks the statement without running it | To catch SQL errors before a job runs |
| `EXPLAIN (FORMAT JSON)` | Shows the plan as JSON. **Documented:** the format may change between versions. | For tools that are tested with your Trino version |
| `EXPLAIN ANALYZE` | **Runs the statement** and shows what happened | To compare estimates with actual results |
| `EXPLAIN ANALYZE VERBOSE` | **Runs the statement** and adds more metrics and distributions | For connector metrics, task distributions, window details and output buffer use |

**Documented:** `EXPLAIN (TYPE LOGICAL)` is deprecated and will be removed. The `EXPLAIN` page says to use `EXPLAIN (TYPE DISTRIBUTED)` instead, but the release 479 notes deprecate that too and recommend plain `EXPLAIN`. This file follows the `EXPLAIN` page. Plain `EXPLAIN` gives the same type of plan by default and follows both pages. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

> [!danger] EXPLAIN ANALYZE makes real changes
> `EXPLAIN ANALYZE INSERT`, `DELETE`, `UPDATE` and `MERGE` change data if they succeed. The command also uses CPU, memory and the source, just like the query would. To study a write, start with plain `EXPLAIN`. You can also run `EXPLAIN ANALYZE` on its `SELECT` part, but that doesn't measure the write.

### How to read the tree

1. Find the table scans. They are the leaves, which are the lowest steps of the plan.
2. Follow the data **upwards** to the step that uses it. Within a fragment, a child is indented below its parent.
3. `RemoteSource[3]` means that this step reads the output of fragment 3. Go to fragment 3 to see where its data comes from. The `EXPLAIN ANALYZE` page writes this as `RemoteSource[sourceFragmentIds = [3]]`.
4. Check each fragment's label and `Output partitioning`. They are different: one says where the fragment's work runs, and the other says how its output is sent.
5. For a join, the **first child is the left (probe) side** and the **second child is the right (build) side**. This is the order after optimization, so it can differ from your SQL.

| Text in the plan | What it means | What to check |
|---|---|---|
| `Fragment 1 [HASH]` | Work is divided by a hash of one or more values. | One task could get much more data than the others. |
| `Output partitioning: HASH [customer_id]` | This fragment's output is sent by customer. | Remote network use and hot customer values |
| `Output partitioning: BROADCAST []` | Each consumer task gets a full copy. | Size after filtering, and memory on every worker |
| `Output partitioning: SINGLE []` | Output is gathered into one task. | Too many rows reaching one worker |
| `Input partition count` / `Output partition count` | A partition count was set for this exchange. If the lines are missing, this plan didn't set one here. | Whether a low count limits a large operation |
| `Layout` | The columns and types that this step produces | Wide columns that aren't needed |
| `TableScan` | Trino reads the table, with no separate Trino filter or projection combined with the scan. | The connector may still apply a filter. |
| `ScanFilter`, `ScanProject`, `ScanFilterProject` | The scan is combined with a Trino filter, a projection or both. | The remaining `filterPredicate` |
| `filterPredicate` | A filter that **Trino still needs to apply** | The connector may also use part of it to skip data. This line doesn't mean that nothing was pushed down. |
| A `:: [...]` line below a column | A value constraint passed to the connector | Filtering at the source or in file metadata, depending on the connector |
| `InnerJoin`, `LeftJoin`, `RightJoin`, `FullJoin` | A hash join, with its condition in brackets and a `Distribution` line | `PARTITIONED` or `REPLICATED`. Trino prints `REPLICATED` for a broadcast join. |
| `SemiJoin` | Checks for matches in a filtering input | Its `Distribution` line and filtering input size |
| `CrossJoin` | Combines every pair of rows | A missing join condition |
| `Aggregate(PARTIAL)` / `Aggregate(FINAL)` in `EXPLAIN`, or `Aggregate[type = PARTIAL, ...]` / `FINAL` in `EXPLAIN ANALYZE` | Groups some data early, then combines the results | Whether the first step really reduces rows |
| `Window`, `RowNumber`, `TopNRanking` | Work for window functions. `TopNRanking` keeps only the rows needed for a ranking limit. | Large groups, or a ranking limit that wasn't used |
| `PartialSort` with a later `RemoteMerge` | Sorts in parallel, then merges the sorted streams | The final merge runs in one task. |
| `TopNPartial` / `TopN` | Finds the first N rows on each task, then combines them | A large N |
| `LocalExchange` | Moves pages between drivers in the same task | Skew between drivers |
| `TableWriter`, `MergeWriter`, `TableCommit` | Writes data, then commits it | Partition counts, writer counts, file sizes and commit time |

Names such as `RemoteExchange[REPARTITION]` appear in logical plans. A distributed plan is cut at remote exchanges, so you see `RemoteSource` or `RemoteMerge` instead.

### What the estimates mean

`Estimates: {rows: 2000000 (190.73MB), cpu: 190.73M, memory: 0B, network: 0B}` is a planning estimate, not a measurement:

- `rows` is how many rows the step is expected to produce. The size in brackets is the estimated size of those rows **inside Trino**, not the size of the compressed files.
- **Documented:** `cpu`, `memory` and `network` don't represent real units. Trino uses them only to compare plans. The network cost is not a prediction of bytes sent.
- `?` means unknown. It doesn't mean zero. An unknown scan or filter often makes the estimates above it unknown as well.
- A combined scan step can show two or three sets of estimates separated by `/`. They follow the order scan, filter, project, leaving out any part that isn't there.

Data sizes in Trino settings and plans use powers of 1,024, so `1MB` means 1,048,576 bytes.

> [!info] Plan formats in this file
> Where the 484 documentation shows a format, this file uses it. `EXPLAIN` text follows `sql/explain.md`, such as `Aggregate(FINAL)[regionkey]`. `EXPLAIN ANALYZE` text follows `sql/explain-analyze.md`, such as `Aggregate[type = FINAL, keys = [clerk], hash = [$hashvalue]]`. Where the documentation shows no format, this file uses the code's. The 484 plan printer uses one set of forms for both commands and no longer prints `$hashvalue` or `grouped = false`. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484) before you write a tool that searches plan text.

## Reading EXPLAIN ANALYZE

`EXPLAIN ANALYZE` adds three kinds of information:

1. **Query times:** `Queued`, `Analysis`, `Planning` and `Execution`.
2. **Fragment totals:** CPU, scheduled and blocked time, input and output, and rows per task.
3. **Step details:** time shares, output rows and how evenly drivers received input.

It leaves out the outermost output stage, because that is where the `EXPLAIN ANALYZE` step itself runs. Its text therefore often starts at fragment 1.

| What you see | How to interpret it |
|---|---|
| High `Queued` | The query waited before it could run. Check resource groups: [[07 - Workload Management and Multiple Clusters]]. |
| High `Analysis` or `Planning` | Check metadata and statistics calls, query complexity and coordinator load. These times can overlap, so don't assume you can add them together. |
| High CPU compared with scheduled time | The step spends most of its processing time using CPU. Read or process less data, or find the expensive expression or operator. |
| High scheduled time but low CPU time | Processing calls include time when the CPU isn't doing their work, such as a blocking read. The worker may also be short of CPU. Check source, network and worker CPU metrics. |
| High `Blocked` with high `Input` | This stage is waiting for data from another stage. Look at the stage that sends it. |
| High `Blocked` with high `Output` | Its output can't be sent quickly enough. Look at the stage or client that receives it. |
| `per task: avg.: X std.dev.: Y` on the **fragment** line | Both are **row counts**. The standard deviation isn't a percentage here. Compare `Y / X`. |
| `Input avg.: X rows, Input std.dev.: Y%` on a **step** | The average is per operator instance, which is normally one per driver. The standard deviation **is a percentage**. With few drivers or rows, a high percentage may not matter. |
| `Amount of input data processed by the workers for this stage might be skewed` | Trino adds this when the 99th percentile of **input bytes per task** is more than twice the 49th percentile. Percentiles are approximate. The message is a clue, and its absence doesn't rule out skew in time, memory or output. |
| `Peak Memory ... per task: max`, printed by 484's code but missing from the documented example | User memory for the stage and its largest task. It isn't the container's total memory. See [[02 - Memory, the JVM and Spill]]. |
| `Input: ... Filtered: 99.90%` on a scan | Trino threw away almost every row **after the connector had returned it**. Check the filter, partitions and file layout. A low percentage can be good if the connector already skipped unwanted rows. |
| `Physical Input`, as the documentation shows it, or `Physical input` and `Physical input time` in 484's code | How much physical data the connector reported and how long reading took. Not every connector reports these. Compare physical input with the logical input when both are shown. |
| `Splits generation wait time` | Waiting while the connector lists splits. Check metadata, file listing, small files and dynamic filter waits. |
| `Spilled` | Temporary data written to disk. Check memory and disk: [[02 - Memory, the JVM and Spill]]. |
| `Dynamic filters` with `collection time` | Values or ranges collected for this scan, and the time taken. `uncollected` means there's no completed collection time. |

**Documented:** the relative cost of each step is based on **wall time** (elapsed time), which may or may not match its CPU time. So don't use a high percentage alone to decide that a step needs more CPU. Compare the printed CPU, scheduled and blocked times as well. These times are added up across parallel work, so they can be much longer than the query took. A step with a large blocked time may only be waiting for another step.

> [!info] Documentation and code differ here
> Code in 484 calculates separate percentages from CPU, scheduled and blocked time. It also prints more query and stage totals. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Run the same query more than once, and note whether the first run warmed up a cache. Also note what else was running. The documentation says that these statistics may not be completely accurate, especially for queries that finish quickly.

## Statistics and the cost-based optimizer

The **cost-based optimizer** (CBO) is the part of planning that uses estimated rows and data size to compare choices. It can't know the true result sizes before the query runs.

### What statistics Trino uses

| Statistic | What it helps estimate |
|---|---|
| Row count | Scan size and the sizes of the steps above it |
| Data size of a column | Bytes, broadcast size and network work |
| Null fraction | How many rows a filter or join may remove |
| Number of distinct values (NDV) | Equality filters, join matches and the number of groups |
| Lowest and highest values | Range filters, such as dates |

The connector decides which statistics are available. Some depend on column type or file format. Statistics are estimates and can be out of date. For example, a date can be correlated with a product launch, but separate statistics for each column don't record that link.

```sql
SHOW STATS FOR lake.sales.customers;
```

```sql
SHOW STATS FOR (
  SELECT customer_id
  FROM lake.sales.orders
  WHERE order_date >= DATE '2026-11-01'
);
```

`SHOW STATS` returns a row for each column. The row with a `NULL` `column_name` contains the table's row count. `NULL` in a statistic means it's missing or unavailable. The second form shows the estimated statistics for a query result, which helps when you check a filter. **Documented:** the column with the share of `NULL` values is called `nulls_fractions`. The statistics page also says that the Hive connector doesn't currently provide statistics on data size.

> [!warning] A script that reads `nulls_fractions` can fail
> Code in 484 calls this column `nulls_fraction`. Check the column names your cluster returns before a script reads them by name. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### Keep statistics current

`ANALYZE` reads a table and collects statistics. It can be expensive, so plan when it runs.

```sql
ANALYZE lake.sales.orders
WITH (columns = ARRAY['customer_id', 'order_date']);
```

This example is for the Iceberg connector, which supports `columns`. Other connectors may have different options or may not support `ANALYZE`. List the options with `SELECT * FROM system.metadata.analyze_properties`. Iceberg's documentation says that if statistics were previously collected for all columns, you must drop the extended statistics before analyzing just some of them. Check the effect of dropping statistics on other queries first.

| Source | How statistics are kept up to date |
|---|---|
| Iceberg | Trino normally gets the row count from table metadata, even without `ANALYZE`. Extended statistics add information such as NDV. `iceberg.extended-statistics.collect-on-write` defaults to `true`. Use `ANALYZE` if important statistics are missing or out of date, for example after another engine writes data. |
| Delta Lake | `delta.extended-statistics.enabled` and `delta.extended-statistics.collect-on-write` both default to `true`. Use `ANALYZE` when needed. |
| Hive | `hive.collect-column-statistics-on-write` defaults to `true`. For partitioned tables, you can analyze selected partitions. |
| Databases and other sources | It depends on the connector. Some read statistics kept by the source, so they may need to be updated there. See [[10 - Relational and Warehouse Connectors]]. |

These write settings only cover writes made **through Trino**, and they don't promise perfect statistics after every kind of change. [[09 - Table Formats]] covers the differences between table formats.

**Rule of thumb:** start with the columns used in joins, selective filters and `GROUP BY`, because these feed the most important estimates. Run `ANALYZE` after a big load or a clear change in the data, not after every small write. To test it, save the old plan and its actual row counts, analyze one table, and compare the estimates, query time and `ANALYZE` cost.

### What happens when statistics are missing

- **Join order:** If Trino can't work out the cost, full join enumeration stops. The documentation says that Trino then uses the `ELIMINATE_CROSS_JOINS` strategy. It mostly keeps your order, but tries to avoid unnecessary cross joins.
- **Join distribution:** **Documented:** in `AUTOMATIC` mode, Trino uses a partitioned join if it can't work out a cost, for example because the tables have no statistics. The code first tries two size rules, so you may still see a broadcast join or swapped sides. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).
- **Filters:** If Trino can't estimate a scan filter at all, its output normally becomes **unknown**. There are exceptions. If Trino can estimate at least one condition joined with `AND`, but not all of them, it multiplies the known estimate by 0.9. This happens only once, even if it can't estimate several conditions. It also uses 0.9 for some extra join conditions and some filters after a semi-join. With `optimizer.non-estimatable-predicate-approximation.enabled=true`, the default, the same factor can be used for a filter **above an aggregation**, such as `HAVING`. `optimizer.default-filter-factor-enabled` would use it more widely for filters it can't estimate, but is `false` by default. A factor of 0.9 is only a rough guess. If a condition really keeps 1 in 10,000 rows, using 0.9 for it overestimates the rows by `0.9 / 0.0001 = 9,000` times.
- **Partition count:** Trino doesn't reduce the hash partition count when the sizes or row counts it needs are unknown.

If several filters depend on each other, estimates can still be wrong even with good statistics. Trino's defaults partly allow for this: `optimizer.filter-conjunction-independence-factor` is `0.75`, and `optimizer.join-multi-clause-independence-factor` is `0.25`. A value of 0 assumes that the columns are fully correlated, so only the most selective condition drives the estimate. Change these only after testing many queries, because they affect more than the query you want to fix.

## Join order and distribution

For an ordinary hash join, Trino loads the build (right) side into a lookup structure, then reads the probe (left) side. Two separate decisions matter:

1. **Join order:** which inputs are joined first, and which one is the build side.
2. **Join distribution:** whether the build side is copied to each join task or split between tasks.

### How Trino chooses join order

The default `join_reordering_strategy=AUTOMATIC` compares possible orders for **inner joins**. It uses equality conditions to find possible joins, then compares estimated CPU, memory and network costs. The default weights are `75`, `10` and `15`. They affect how Trino compares plans and don't limit resources. Leave them alone unless you can test a large, varied workload.

By default, `max_reordered_joins=8` lets Trino consider up to 8 joins, or 9 inputs, together. **Documented:** the number of possible orders grows factorially with the number of relations, so raising the limit can cause serious performance problems.

Without usable costs, **Documented:** list larger tables before smaller ones as a fallback for SQL join order. For a simple hash join, try to keep the smaller **filtered** input on the right. This depends on current behaviour, and the documentation warns that it may change. Changing the order of outer joins can change the result, so don't move one only to speed up the query.

### Broadcast versus partitioned

| | Broadcast, shown as `REPLICATED` | Partitioned, shown as `PARTITIONED` |
|---|---|---|
| Probe side | Usually stays where it was scanned | Repartitioned by the join key, unless its existing partitioning can be reused |
| Build side | Copied in full to every join task. If the probe side already runs in one task, the build side is gathered there instead. | Repartitioned by the join key, unless its existing partitioning can be reused |
| Build memory | About one full copy **per task**, plus lookup overhead | One part of the build side per task, plus lookup overhead. Skew can make parts uneven. |
| Main risk | Too much memory on every worker | Network use and skewed keys |
| Usually suits | A small filtered build side with a much larger probe side | A large build side with evenly spread keys |

These rules apply when `join_distribution_type=AUTOMATIC`:

1. `RIGHT` and `FULL` joins with equality conditions must be partitioned. An inner or left join without an equality condition must use replication. A join whose build side can return at most one row normally uses replication too. If Trino can swap the two sides, it checks these rules again for the new build side.
2. Where either choice is possible, Trino considers broadcasting only if **either** the estimated build output **or** the total estimated output of the build side's table scans is at most `join_max_broadcast_table_size`. The scan estimate uses only the columns those scans produce. It doesn't use this second test if the build side contains a step that can expand the data, such as a join or `UNNEST`.
3. If all the costs are known, it compares the allowed choices, including swapping sides. **Documented:** if no cost can be computed, it uses a partitioned join. See [What happens when statistics are missing](#what-happens-when-statistics-are-missing).

A few limits are easy to miss:

- **The limit applies to an estimate.** It doesn't stop a build side from being larger at run time.
- **It doesn't apply to joins that must use replication.** For example, a non-equality join can still copy a large build side.
- **Documented: `BROADCAST` uses broadcast distribution for all joins, and `PARTITIONED` uses partitioned distribution for all joins.**
- **Documented:** you can cap the size of the replicated table when **either** join reordering **or** join distribution is `AUTOMATIC`. Join reordering is `AUTOMATIC` by default.

> [!warning] Don't rely on the size cap when you force BROADCAST
> Code in 484 skips the cap when `join_distribution_type` is `BROADCAST`, even if join reordering is `AUTOMATIC`. A large build side can then make the query run out of memory. The code also leaves some joins partitioned or replicated whichever type you force. Check the plan, and see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

For a cross join, Trino can also spread a probe input that starts on one task, using round-robin, when the output is large or its size is unknown. The build side is still replicated.

### How the cost changes with worker count

Let `P` be the estimated probe output, `B` the estimated build output, and `N` the estimated number of workers that can run the join. All the sizes use the same unit. When Trino picks a distribution with `DetermineJoinDistributionType`, the costs are:

| Choice | CPU | Memory | Network | With the default weights |
|---|---|---|---|---|
| Partitioned | `2P + 3B` | `B` | `P + B` | `75(2P + 3B) + 10B + 15(P + B) = 165P + 250B` |
| Broadcast | `P + 2BN` | `BN` | `BN` | `75(P + 2BN) + 10BN + 15BN = 75P + 175BN` |

Broadcast costs less when `75P + 175BN < 165P + 250B`. This simplifies to `B(175N - 250) < 90P`. For `N ≥ 2`:

`B < 90P / (175N - 250)`

As you add workers, broadcasting becomes relatively **more expensive**, because each join task needs another copy. This formula doesn't include the cost of join output, which is the same for both choices. The full join-order comparison also looks at the cost of the rest of the plan. It can choose differently. This is a relative cost, not a prediction of run time or a safe amount of memory.

### Reuse existing partitioning

Sometimes both inputs are already partitioned in a compatible way. For suitable bucketed tables, a **colocated join** can avoid moving data between workers. Check for missing remote exchanges or connector partitioning in the plan. Bucketing can also limit parallelism when there are few buckets. [[08 - Object Storage, File Formats and Caching]] explains the layout choices.

**Documented:** the configuration property is `optimizer.colocated-joins-enabled`, and the session property is `colocated_join`. Trino uses a colocated join when both sides have the same table partitioning on the join keys. The conditions for `optimizer.use-table-scan-node-partitioning` must also be met.

> [!warning] The documented configuration name can stop Trino from starting
> Code in 484 doesn't have the documented configuration name. It calls the property `colocated-joins-enabled`, and reports an unused property as a startup error. Use the session property `colocated_join` for tests. Before you set the configuration property, read [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

## Pushdown

**Pushdown** means giving work to the connector. Depending on the connector, the source, file reader or split planner can then avoid work in Trino. Less data may need to leave the source.

| Type | What can be pushed down | How to check |
|---|---|---|
| Predicate pushdown | A row filter, such as a date range | Look for column constraints below the scan and compare them with `filterPredicate`. Then check physical input and splits. |
| Projection pushdown | Choosing only the needed columns | Check the scan's `Layout`, and physical input if it's reported. Avoid `SELECT *`. |
| Dereference pushdown | Reading one field from a `ROW` (a value with named fields) | Check the scan's column details. Support depends on the connector and file reader. |
| Aggregation pushdown | Work such as `count` or `sum` | The pushed-down aggregation is part of the scan, so Trino doesn't show an `Aggregate` for it. |
| Join pushdown | A join within one catalog | The scan contains the source query, and there's no Trino join for it. Some connector-specific conditions also apply. |
| Limit and Top-N pushdown | A limit, with or without sorting | Look for it in the scan details. Trino can keep its own `Limit` or `TopN` if the connector doesn't guarantee the result. |

A `ScanFilter` doesn't prove that pushdown failed. A connector may skip files or row groups (sections of a file) with one part of a filter, while Trino checks the rest. The pushdown documentation says a fully pushed-down predicate doesn't appear in `ScanFilterProject`. That can't show whether another filter was only **partly** pushed down. Use the plan, actual scan input and, where possible, source metrics together.

### Write filters that can skip data

Suppose `event_ts` is a `timestamp(6)` without a time zone, and you need one day's data. A half-open range includes the start and excludes the end, so it works with any timestamp precision:

```sql
WHERE event_ts >= TIMESTAMP '2026-11-30 00:00:00'
  AND event_ts <  TIMESTAMP '2026-12-01 00:00:00'
```

For a timestamp with a time zone, use boundaries in the right zone. Otherwise, you might include the wrong hours.

Trino can rewrite some casts, `date_trunc` calls and `year(...)` comparisons into filters that can use ranges. A function doesn't always stop pushdown. The rewrite depends on the types, values and expression. **Rule of thumb:** write direct ranges for important filters, because they're easier to understand and check. Compare the constraints, splits, physical input and results of both versions.

Filter on a partition column where possible, but don't add a filter that changes which rows are returned. A leading wildcard such as `LIKE '%invoice%'` usually doesn't give min/max file statistics a useful range. Other features may still help. See [[08 - Object Storage, File Formats and Caching]].

For databases and search systems, less data in Trino may mean **more work for the source**. Check the limits in [[10 - Relational and Warehouse Connectors]] and [[11 - Streaming, Search and NoSQL Connectors]] before you push down an expensive join.

## Dynamic filtering

**Dynamic filtering** collects values or ranges from the build side while the query runs, then uses them to filter the probe side.

```mermaid
flowchart LR
  build["Read and filter the build side"] --> collect["Collect keys or min/max ranges"]
  collect --> local["Filter local probe scans where possible"]
  collect --> coord["Combine filters on the coordinator"]
  coord --> splits["Skip later splits if the connector can"]
  coord --> scan["Send filters to probe scans"]
```

Not every query uses every path. For a broadcast join, a worker can use its own complete build copy for local probe scans. The coordinator can also use filters while it lists splits. For partitioned joins, the coordinator combines filters and can send them to probe scans.

Dynamic filtering helps most when:

- The smaller, selective input is the build side.
- The join uses a supported condition. Trino creates dynamic filters for **inner and right joins** using `=`, `<`, `<=`, `>`, `>=` or `IS NOT DISTINCT FROM`. It also supports semi-joins used as `IN` filters. `IS NOT DISTINCT FROM` works like equality, except that two `NULL` values count as equal.
- The connector and file layout can use the filter to skip splits, files or row groups. Even if they can't, row filtering may remove rows in Trino and save join work. It doesn't necessarily avoid reading them.
- Filter values arrive before the probe splits are listed or processed. This is a trade-off: waiting can save reads but also delay the query.

`enable_dynamic_row_filtering=true` can filter individual rows in scans. With the default threshold of `0.7`, Trino avoids applying a row filter that still selects more than 70% of rows. Other dynamic filter uses, such as split pruning, are separate.

### Check whether it worked

1. In `EXPLAIN`, look for `dynamicFilterAssignments` on the join. A semi-join shows `dynamicFilterId` instead. Find the same ID in the probe scan's `dynamicFilters`.
2. In `EXPLAIN ANALYZE`, find `Dynamic filters` and `collection time` on the probe scan.
3. Compare probe input, physical input, split counts and time with the setting on and off in separate, otherwise identical runs.
4. In the query's JSON, check `dynamicFiltersStats`. An operator's `dynamicFilterSplitsProcessed` counts the splits processed after a dynamic filter was pushed into that table scan. It doesn't count how many splits or rows were skipped. See [[14 - Monitoring and Troubleshooting]].

Seeing a filter in the plan proves only that Trino **planned** to use one. A collected filter can still be too broad, arrive too late or be unusable by the connector.

### Wait time depends on the connector

| Connector | Property | Default wait | Catalog session property |
|---|---|---|---|
| Iceberg | `iceberg.dynamic-filtering.wait-timeout` | `1s` | `dynamic_filtering_wait_timeout` |
| Delta Lake | `delta.dynamic-filtering.wait-timeout` | `0s` | `dynamic_filtering_wait_timeout` |
| Hive | `hive.dynamic-filtering.wait-timeout` | `0m` (code default, because the Hive page doesn't give one) | `dynamic_filtering_wait_timeout` |
| Connectors that use the shared JDBC (Java Database Connectivity) dynamic filtering | `dynamic-filtering.wait-timeout` | `20s` | `dynamic_filtering_wait_timeout` |
| MongoDB | `mongodb.dynamic-filtering.wait-timeout` | `5s` | `dynamic_filtering_wait_timeout` |

These are maximum waits, not fixed delays. Other work can continue while a scan waits. JDBC is a standard Java interface for databases. Not every connector uses the shared JDBC feature, so check your connector file before you use that setting.

**Rule of thumb:** consider a longer wait when a large probe scan starts before a selective filter is ready, because the wait may avoid far more work. Change the wait for one catalog and session. Then compare `collection time`, splits, physical input and total time, both for this query and for queries where dynamic filtering doesn't help. Don't make small queries wait longer just to help one report.

### Collection limits

Trino first tries to collect distinct values. If there are too many, it can switch to a minimum and maximum value. If the limits for that are passed too, it may not produce a useful filter. Min/max ranges aren't available for every type, including `REAL` and `DOUBLE`. They can also contain many values that weren't in the build side. Values `1` and `1000000` form a range that includes almost a million other integers.

| Limit | Normal default | Default for a pre-partitioned build |
|---|---|---|
| Distinct values per driver | `50000` | `20000` |
| Size per driver | `4MB` | `200kB` |
| Rows for min/max per driver | `100000` | `30000` |
| Size per operator | `5MB` | `5MB` |

The final combined limit is `dynamic-filtering.max-size-per-filter=10MB`. The normal limits apply to broadcast joins and to collection before partitioning in fault-tolerant execution. The pre-partitioned limits apply when a partitioned join collects values after the build side has been partitioned, without fault-tolerant execution. Property names for the first two columns start with `dynamic-filtering.` and `dynamic-filtering.partitioned.`. Their endings are `max-distinct-values-per-driver`, `max-size-per-driver`, `range-row-limit-per-driver` and `max-size-per-operator`.

These limits have no system session properties. Raise one only if the plan should use a dynamic filter and a controlled test shows that the limit made it less useful. The risks are more CPU and memory use, larger filters to send, and more coordinator work. Often, a smaller build side or a better table layout helps more.

## Skew

**Skew** means that a few tasks, drivers or splits get much more work than the rest. The stage can't finish until the slow work is done. Its total memory use might look acceptable even while one worker is close to its limit.

| Kind | Cause | Possible fix |
|---|---|---|
| **Key skew** | One customer, country, `NULL` or default value has many rows in a join, window or aggregation. | Filter rows you don't need, aggregate earlier, use a suitable key, or test a safe broadcast. In special cases, salt the key. |
| **Split or file skew** | Some splits need much more work. | Check file sizes, formats and the split plan. See [[08 - Object Storage, File Formats and Caching]]. |
| **Worker problem** | One worker is slower, or other work is using its CPU. | Compare input and other stages on that worker. Check the Kubernetes node before you rewrite the query. |
| **Write partition skew** | A few table partitions receive most of the output. | Check the write layout, partition count and writer settings. |

### Confirm it

Check in this order:

1. Compare input **rows and bytes** for the tasks in the same stage. The skew message and fragment-level standard deviation can help you find the stage.
2. Compare their CPU, scheduled and blocked time. Similar input with one slow task points towards a slow worker or source.
3. If a join, group or window key looks hot, measure it with the same filters as the original query:

```sql
SELECT customer_id,
       count(*) AS row_count,
       100.0 * count(*) / sum(count(*)) OVER () AS percent_of_rows
FROM lake.sales.orders
WHERE order_date >= DATE '2026-11-01'
GROUP BY customer_id
ORDER BY row_count DESC
LIMIT 20;
```

`count(*)` counts each customer's rows. The window function `sum(count(*)) OVER ()` adds up those counts **without removing the rows for each customer**. The last column is therefore each customer's share of all rows. This diagnostic query can be expensive too, so use a suitable date range and the normal query limits.

For joins, check the key counts on **both** sides. If a key has 5 million probe rows and 100 build rows, a normal inner equality join makes `5,000,000 × 100 = 500 million` rows for that key. More workers don't reduce that output. First check whether those duplicates are expected.

### Choose a fix

1. **Remove rows that can't affect the result**, including `NULL` join keys in an inner join, before they reach the join. Don't replace all `NULL` values with one real key. That creates a new hot key and can make false matches.
2. **Check that the query is correct.** A missing join column can cause fan-out, and adding it can fix both the result and the skew. Add it only if it's really part of the relationship.
3. **Aggregate before joining** when this doesn't change the result. Summing a value **after** a join can count it more than once, so moving the sum can change the answer.
4. **Test broadcasting a safely small build side.** It avoids repartitioning the probe side by the hot key. It doesn't reduce fan-out from repeated build keys, and scans can still be uneven.
5. **Use salting only for a measured hot join key.** **Salting** adds a small extra value to the key, so one key can be spread across several tasks. The build side needs a copy of each row for every salt value.

This is the general pattern for an **inner join** where `customers.customer_id` is unique. It uses 16 salt values:

```sql
WITH salted_orders AS (
  SELECT o.*, random(16) AS salt
  FROM lake.sales.orders AS o
),
salted_customers AS (
  SELECT c.*, s.salt
  FROM lake.sales.customers AS c
  CROSS JOIN UNNEST(sequence(0, 15)) AS s(salt)
)
SELECT o.order_id, c.segment
FROM salted_orders AS o
JOIN salted_customers AS c
  ON o.customer_id = c.customer_id
 AND o.salt = c.salt;
```

`sequence(0, 15)` makes an array of 16 numbers. `UNNEST` turns each number into a row, and the cross join pairs every customer with all 16 numbers. `random(16)` chooses a number from 0 to 15 for each order. Each order therefore still matches one copy of its customer. Both CTEs are used only once. Check that the plan partitions by **both** `customer_id` and `salt`, not just `customer_id`. If it uses only `customer_id`, the key isn't spread. The customer side becomes 16 times bigger, and the extra key and `UNNEST` can affect estimates. Salting every row when only one key is hot can slow down the query. It also doesn't fix output fan-out.

**Rule of thumb:** use salting only after simpler fixes have failed, because it adds memory, network use and SQL that is harder to maintain. Compare results first, then compare the largest task, total CPU and peak memory. The sources checked here don't describe a general way for Trino to split hot join or aggregation keys automatically. Writer rebalancing is a separate feature.

## Aggregations, Top-N, sorting and windows

### Aggregations

Trino often uses two steps:

1. A **partial aggregation** combines matching rows near the scan, before the remote exchange.
2. A **final aggregation** combines partial results after rows with the same group key reach the same task.

A partial step helps when many rows share each key. It helps little when almost every row has its own key. In that case, adaptive partial aggregation can turn the partial work off while the query runs. Its default threshold for unique rows is `0.8`. It checks this only after processing at least 1.5 times the partial memory limit. It tries again after much more input has been processed. This is **not** one of the adaptive plans used in fault-tolerant execution.

Even after this step, the final aggregation must hold data for its groups. For a large or wide `GROUP BY`, try these fixes:

- Filter rows and remove columns that aren't needed before grouping. Don't add a column to `GROUP BY` just to show it, because that can create more groups.
- If a column always has the same value for each group key, use `any_value(column)` to avoid including it in the key. If it can vary, decide which value you need. `any_value` doesn't choose a particular one.
- Check if the next step can use the existing partitioning. `use_cost_based_partitioning=true` can avoid another repartition when the estimates support it.
- Use `approx_distinct` if an estimate is acceptable. For several exact `DISTINCT` aggregates, check the plan before changing `distinct_aggregations_strategy`.
- Precalculate a daily summary if many reports need the same totals. Count its storage and refresh costs as part of the fix.

For suitable queries with **several different distinct inputs**, or a mix of distinct and ordinary aggregates, `AUTOMATIC` chooses between several strategies. It compares the estimated group count with available tasks and `task.concurrency`. With known estimates, it uses one step if there are more than `64 × tasks × task.concurrency` groups. It also does this above `8 × tasks × task.concurrency` if there are more than two grouping columns. If it has no NDV estimate, or there are no grouping columns, it considers other strategies that can use more parallelism. A single distinct aggregate can use a different rewrite. Force a strategy only for the query you tested, because these choices trade CPU, memory, scans and network use.

### Top-N and full sorts

For `ORDER BY order_ts DESC LIMIT 100`, `TopNPartial` can keep up to 100 candidate rows on each driver. A later `TopN` chooses the best 100 overall. This usually uses far less memory than sorting all rows. A very large limit can still be expensive. `OFFSET` also adds work because the skipped rows still have to be found.

Without a limit, a final `ORDER BY` must sort all the result rows. With `distributed_sort=true` in the default mode, Trino normally sends rows round-robin to several `PartialSort` tasks. One task then merges the sorted streams. Sorting work uses more than one worker, but **the final merge still runs in one task**. A slow client can also slow down the output. Remove a final sort that nobody needs, or add a limit only if returning fewer rows is correct. Sorting in an ordinary subquery doesn't guarantee the final order. Put the required `ORDER BY` in the outermost query.

`distributed_sort` is always disabled with `TASK` retries, even if its setting is `true`. It can still run with `QUERY` retries.

### Windows

A window usually partitions rows by its `PARTITION BY` keys, sorts them and calculates values. It can use a lot of memory when a group is large. To improve it:

1. Filter and remove columns **before** the window if this doesn't change which rows the function should consider. Moving a filter can change a rank or running total.
2. Check for a hot `PARTITION BY` value. Adding another column changes the groups and **can change the answer**.
3. If you need only the top few rows per group, put the ranking in a subquery and filter it outside. SQL doesn't allow a `WHERE` clause to use a window result from the same `SELECT`.
4. Use matching `PARTITION BY` and `ORDER BY` for several windows when possible. Check whether the plan shares partitioning or sorting. Don't assume it always does.

```sql
SELECT customer_id, order_id, order_ts
FROM (
  SELECT customer_id, order_id, order_ts,
         row_number() OVER (
           PARTITION BY customer_id
           ORDER BY order_ts DESC, order_id DESC
         ) AS rn
  FROM lake.sales.orders
)
WHERE rn <= 3;
```

With `optimize_top_n_ranking=true`, Trino can replace this with `TopNRanking`. It then doesn't need to keep every row in each group. This rewrite supports a window with only `row_number()` or `rank()`, with an `ORDER BY` and a usable upper limit such as `rn <= 3`. It isn't available for `dense_rank()` or for a window calculation with several functions. With `rank() <= 3`, ties can return more than 3 rows per group. Use the function that gives the result you need, not just the faster one.

## Adaptive plans in fault-tolerant execution

**Documented:** adaptive plan optimizations use runtime statistics to change the plan during execution. They are only available when fault-tolerant execution is enabled. The code uses them only with `TASK` retries. `fault-tolerant-execution-adaptive-query-planning-enabled` is `true` by default. When you use `EXPLAIN ANALYZE`, an `AdaptivePlan` can show `[Initial Plan]` and `[Current Plan]` branches. Each label appears only on the top step of its branch.

One possible change swaps the sides of a partitioned join. **Documented:** this adaptive join reordering is **on by default**. To turn it off, set `fault-tolerant-execution-adaptive-join-reordering-enabled` to `false`. The session property is `fault_tolerant_execution_adaptive_join_reordering_enabled`. A swap needs all of the following:

- Fault-tolerant execution and adaptive query planning on. In the code, this means `retry-policy=TASK`.
- Adaptive join reordering on.
- A plan with the right shape. This isn't a general search for a better order of all joins.
- A build side larger than `5GB` and more than `1.5` times the size of the probe side, using the default limits.

> [!info] Documentation and code differ here
> In the 484 code, adaptive join reordering is off by default. Check it with `SHOW SESSION LIKE 'fault_tolerant_execution_adaptive_join_reordering_enabled'`. A replan can restart work that has already begun, so compare task restarts before and after you change it. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

Adaptive partial aggregation and writer scaling can happen without `TASK` retries. They change how running operators work, but they don't change the query plan this way. [[05 - Scaling, Upgrades and Fault Tolerance]] covers fault-tolerant execution and its exchange costs.

## Writer scaling and file output

Writing can be limited by source speed, data movement, encoding files, storage or the commit. Find the slow part first. Extra writers can make small files and use more memory without making a slow commit any faster.

Trino can scale in two places:

| Place | When it adds work |
|---|---|
| **More writer tasks across the cluster** (`scale_writers`) | It starts with one task. It can add one at a time when at least half of the source tasks, by count or by output size, have overused output buffers. The existing writer tasks must also have processed enough data. |
| **More writers in a task** (`task_scale_writers_enabled`) | The local buffer must be at least half full, and the query's memory use on that worker must be below its limit. The data check and rebalancing rules depend on whether the write is partitioned. |

**Documented:** the default threshold is `writer_scaling_min_data_processed=120MB` **of uncompressed data per writer**. The introduction to the same page says physical data instead, but the property description says uncompressed. For task scaling, total writer input must reach `120MB × the maximum writers in each existing task`, added across those tasks. Having enough data isn't enough if source buffers aren't full.

**Documented:** local scaling pauses when total memory use passes `task.scale-writers.max-writer-memory-percentage` of the maximum memory per node. The default is **70%**. The page doesn't separate partitioned writes from unpartitioned ones, but the code does. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). In the code, the maximum is `query.max-memory-per-node`, and Trino measures only this query's memory on the worker. Trino also limits the planned number of writers using `query.max-memory-per-node` and `max-memory-per-partition-writer`. The default for the second property is `256MB`. Neither check guarantees that a write has enough memory.

**Documented:** the default for `task.max-writer-count` is the number of physical CPUs on the node, kept between `2` and `64`. A value you set must be a power of two.

For example, with 8 physical CPUs, the default is 8. With 32, it is 32. With 128, it is capped at 64. The page doesn't say what happens when the CPU count isn't a power of two. The code uses a larger default, which can use more memory and create more files. Check `SHOW SESSION LIKE 'task_max_writer_count'`, and see [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). [[01 - How Trino Works]] explains how the physical processor count can differ between x86 and Arm. The number of writers that can run also depends on the write type, the connector and memory.

`scale_writers` affects writer tasks across the cluster, and only if the connector and operation allow it. The Iceberg, Delta Lake and Hive code checked for 484 allows writer scaling for new tables and inserts. `MERGE` doesn't use cluster writer scaling. A partitioned table execution operation, such as `OPTIMIZE`, can also disable it to avoid small files. This doesn't prevent other parts of those operations from running in parallel.

For partitioned writes, `use_preferred_write_partitioning=true` sends rows according to the connector's preferred partitioning. **Documented:** each partition is written by a separate writer, so some connectors, such as Hive, write only one new file per partition. Skewed partitions can overload a writer. In some cases, the code can use several writers for one large partition, so check the number of files. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484) and [[09 - Table Formats]] for sorting and partition choices.

## A method from slow query to fix

1. **Describe the problem.** Record the query ID, query state, normal run time, recent changes, worker count and whether other queries are slow. Check first that the query has not been queued or held up by a client.
2. **Protect production.** Don't rerun an expensive query or write without permission and limits. Start with `EXPLAIN`, saved query details and the Web UI.
3. **Find the first big difference.** Work up from the scans and compare estimated rows with actual rows. The first large gap can explain the choices above it. If the actual rows aren't available, use safe counts on small filtered inputs.
4. **Check the scan.** Look at columns, file pruning, split counts, physical input and rows removed after reading. Fix unnecessary reading before you tune joins.
5. **Check each join.** Look at its conditions, build side, distribution, fan-out, build size and dynamic filters.
6. **Check large blocking steps.** Look for big groups, distinct values, sorts, windows, skew and spill.
7. **Find the resource limit.** Compare CPU, scheduled and blocked time with worker CPU, memory, network, source and GC (garbage collection, where Java frees unused memory) metrics for the same period. Use the table in [[01 - How Trino Works]].
8. **Write down one likely cause and what you expect to change.** For example: "If customer statistics are the cause, the estimated build rows and join choice should change after `ANALYZE`."
9. **Change one thing.** Fix wrong SQL first. Then look at statistics, filters and table layout. If you need a setting, test it as a session property.
10. **Check the result.** Compare the rows returned, physical input, network activity, CPU, largest task, peak memory and run time. Repeat the test with similar cache use and other work. For writes, check the number and size of files too.
11. **Roll out carefully.** Record the change, the risk, the evidence and how to undo it. Use a limited session default if only some users need it. [[07 - Workload Management and Multiple Clusters]] explains session property managers. Check again after data or Trino versions change.

A row estimate that is wrong by a factor of ten needs attention, but it doesn't always change the best plan. **Rule of thumb:** investigate large errors where a changed estimate could affect build size, broadcasting or partition count. These choices can cost far more than the estimate itself. To test it, improve the statistics and see whether the plan and actual work improve.

### Change a setting for one session

```sql
SET SESSION join_distribution_type = 'PARTITIONED';

EXPLAIN
SELECT o.order_id
FROM lake.sales.orders AS o
JOIN lake.sales.customers AS c ON o.customer_id = c.customer_id;

RESET SESSION join_distribution_type;
```

Run these in the same client session. Some clients don't keep session changes between requests. Check with `SHOW SESSION LIKE 'join_distribution_type'`. A catalog setting needs its catalog name, such as `SET SESSION lake.dynamic_filtering_wait_timeout = '5s'`.

## Worked examples

### Example 1: read a broadcast join and its dynamic filter

```sql
SELECT c.segment, count(*) AS order_count
FROM lake.sales.orders AS o
JOIN lake.sales.customers AS c
  ON o.customer_id = c.customer_id
WHERE o.order_date >= DATE '2026-11-01'
  AND c.region_id = 7
GROUP BY c.segment;
```

> [!info] Illustrative plan, not captured output
> This was built from the documented formats in `sql/explain.md`, `admin/dynamic-filtering.md` and, for `LocalExchange[SINGLE] ()`, `optimizer/pushdown.md`. The step names were checked in Trino 484's `PlanPrinter.java`, which prints several of them differently. **Trino 484 doesn't print the `$hashvalue` fields shown here.** Estimates, layouts, the steps that calculate hash values and some details are left out, and table names are simplified. It assumes the date filter is fully applied by the connector, that Trino applies the region filter, and that the build side's source tables are estimated at fewer than 1 million rows in total. A real plan can have different fragments and steps, and may move the aggregation.

```text
Fragment 0 [SINGLE]
    Output partitioning: SINGLE []
    Output[segment, order_count]
    └─ RemoteSource[1]

Fragment 1 [HASH]
    Output partitioning: SINGLE []
    Aggregate(FINAL)[segment]
    └─ LocalExchange[HASH][$hashvalue] ("segment")
       └─ RemoteSource[2]

Fragment 2 [SOURCE]
    Output partitioning: HASH [segment][$hashvalue_1]
    Aggregate(PARTIAL)[segment]
    └─ InnerJoin[("customer_id" = "customer_id_1")][$hashvalue_2, $hashvalue_3]
       │   Distribution: REPLICATED
       │   dynamicFilterAssignments = {customer_id_1 -> #df_412}
       ├─ ScanFilterProject[table = lake:sales.orders, grouped = false, filterPredicate = true, dynamicFilters = {"customer_id" = #df_412}]
       └─ LocalExchange[SINGLE] ()
          └─ RemoteSource[3]

Fragment 3 [SOURCE]
    Output partitioning: BROADCAST []
    ScanFilterProject[table = lake:sales.customers, grouped = false, filterPredicate = ("region_id" = BIGINT '7')]
```

Read it from the bottom up:

1. **Fragment 3 scans and filters customers.** `filterPredicate` shows that Trino checks `region_id`. The connector may also use that condition to skip data. Check its column constraints and physical input.
2. **`BROADCAST []` sends the filtered customers to every fragment 2 task.** `REPLICATED` confirms the join type. The second child is the build side, so customers are being loaded for the join.
3. **`LocalExchange[SINGLE] ()` gathers the build rows inside each task.** **Documented:** Trino uses a single-threaded lookup when the build side is estimated to have fewer than 1 million rows. The code counts the rows in the build side's source tables instead, and can't do this if the build side contains a join or `UNNEST`. This example meets both rules.
4. **The same `df_412` appears on the join and the orders scan.** Trino can use customer IDs to filter orders. Run a safe `EXPLAIN ANALYZE` to check when it was collected and how much work it saved.
5. **The date filter isn't in `filterPredicate`.** The documented format shows `filterPredicate = true` when Trino has no ordinary filter left to apply. In this example, the connector applies all of it. Check the scan's column constraints before drawing that conclusion in a real plan.
6. **Fragment 2 partly counts orders before sending them to fragment 1.** Fragment 1 combines the counts, and fragment 0 gathers the results.

If the actual customer output is much bigger than its estimate, the broadcast may use too much memory. If the dynamic filter is missing, first check which side is the build side, then check the join type and condition.

### Example 2: find skew in EXPLAIN ANALYZE

Suppose a join stage has 10 tasks. Nine receive 10 million input rows each, and one receives 110 million. Every row is assumed to be 100 bytes in Trino. The row total includes both join inputs.

| Calculation | Result |
|---|---|
| Total rows | `9 × 10M + 110M = 200M` |
| Average per task | `200M / 10 = 20M` |
| Standard deviation | `√((9 × (10M - 20M)² + (110M - 20M)²) / 10) = 30M` |
| Standard deviation ÷ average | `30M / 20M = 1.5` |
| Largest task ÷ average | `110M / 20M = 5.5` |
| Total size | `200M × 100 B = 20,000,000,000 B ≈ 18.63GB` in Trino units |

> [!info] Illustrative EXPLAIN ANALYZE excerpt, not captured output
> This was built from the fragment line in `sql/explain-analyze.md`, the skew message in Trino 484's `PlanPrinter.java`, which the documentation doesn't show, and the calculation above. Text in angle brackets replaces values that aren't needed here. Because the percentiles are approximate, check for the actual skew message in your output.

```text
Fragment 2 [HASH]
    CPU: <time>, Scheduled: <time>, Blocked <time> (Input: <time>, Output: <time>), Input: 200000000 rows (18.63GB); per task: avg.: 20000000.00 std.dev.: 30000000.00, Output: <rows> (<size>)
    Amount of input data processed by the workers for this stage might be skewed
```

The fragment's `std.dev.` is **30 million rows**, not 30 million percent. One task has 5.5 times the average input. Check the task list in the Web UI or `system.runtime.tasks` to find it. Then check for a hot join key with the query in [Confirm it](#confirm-it). If all 10 workers are used equally by other work, doubling the cluster doesn't split that key. A safe broadcast or salting might spread its probe rows, but neither fixes join fan-out.

### Example 3: why a 2 GB build side may not be broadcast

> [!info] Illustrative calculation
> This uses the cost formulas in Trino 484's `CostCalculatorWithEstimatedExchanges.java`, the default weights in `OptimizerConfig.java`, and the rules in `DetermineJoinDistributionType.java`. The sizes are invented estimates of uncompressed data inside Trino. This is not a benchmark.

Assume an inner equality join with 10 workers, a 200 GB probe output and a 2 GB build output. For the build side, source table scans produce 20 GB before filtering. GB here means Trino's power-of-1,024 unit. Costs below are relative numbers after multiplying by GB, not actual CPU, memory or network use.

- Partitioned: `165 × 200 + 250 × 2 = 33,500`
- Broadcast: `75 × 200 + 175 × 2 × 10 = 18,500`

Broadcast has the lower cost. The break-even build size is:

`90 × 200 / (175 × 10 - 250) = 18,000 / 1,500 = 12 GB`

But **both** the 2 GB build output and the 20 GB source output are over the `100MB` limit. Trino therefore doesn't consider broadcasting in the normal cost comparison, so it doesn't matter that its cost is lower. This is why a raised limit can change a plan so sharply.

Memory must be checked separately. A broadcast would hold about `10 × 2 GB = 20 GB` of raw build data across the cluster, **plus lookup and other operator memory**. Each worker needs at least its own 2 GB copy. If 5 such joins ran at the same time, that would be at least `5 × 2 = 10 GB` per worker before overhead. With 50 workers, the cost break-even falls to `18,000 / (175 × 50 - 250) ≈ 2.12 GB`. A 2 GB build is then close to the point where partitioning is estimated to cost less.

Try `SET SESSION join_max_broadcast_table_size = '2200MB'` only if the actual build size is reliable and you have enough memory for the number of queries you expect. `2200MB` is about 2.15 GB. In this example, it allows the 2 GB build output but not the 20 GB source output. Compare peak memory and run time under normal load. Don't change the server default because of one query. Also check whether dropping columns or filtering earlier can get the build side under `100MB`.

### Example 4: calculate the hash partition count

> [!info] Illustrative calculation
> This uses the rules in Trino 484's `DeterminePartitionCount.java` and `TaskCountEstimator.java`. Data sizes are Trino estimates, not file sizes. The numbers are made up. The calculation is for a read in the default mode.

Assume 40 eligible workers, `max_hash_partition_count=100`, `min_hash_partition_count=4`, `min_input_size_per_task=5GB`, `min_input_rows_per_task=10000000` and `query.max-memory-per-node=20GB`. The total estimated scan output is 60 GB and 150 million rows. No join or union produces more than that. There are no multi-key joins or other steps that make Trino skip this calculation.

| Step | Result |
|---|---|
| Most partitions that current workers can use | `min(40, 100) = 40` |
| Size-based count | `floor(60 / 5) = 12` |
| Memory-based check | `floor(60 × 2 / 20) = 6` |
| Row-based count | `floor(150M / 10M) = 15` |
| Chosen count | `max(12, 6, 15, 4) = 15` |
| Is it much lower than the maximum? | `15 × 2 = 30`, which is less than `40`, so Trino can use 15 |

An eligible hash stage can use **15 workers**, even though the cluster has 40. That leaves more room for other small queries. For a heavy query, it may limit CPU, memory or network capacity. Look for `Input partition count: 15` or `Output partition count: 15`. If estimates are wrong, fix the statistics first. If they're correct and the stage is limited, test a higher `min_hash_partition_count` in one session, and check that it doesn't affect smaller queries.

If the row estimate rose to 250 million, its count would be `floor(250M / 10M) = 25`. Because `25 × 2 = 50` is at least 40, Trino wouldn't set a lower count. The hash stage could then use up to 40 workers.

### Example 5: avoid sorting every row in each group

Use the query in [Windows](#windows) that returns the latest 3 orders for each customer.

> [!info] Illustrative plan comparison, not captured output
> These fragments were built from `visitWindow` and `visitTopNRanking` in Trino 484's `PlanPrinter.java`, and the order names in `SortOrder.java`. The documentation shows only `Window[]`, without these values, and doesn't show `TopNRanking`. Other fragments, estimates, the filter on `rn` and some plan details are left out. The exact shape depends on the query and the connector.

If Trino keeps a normal window, you may see this:

```text
Window[partitionBy = [customer_id], orderBy = [order_ts DESC NULLS LAST, order_id DESC NULLS LAST]]
│   rn := row_number() ...
└─ ...
```

If it can use the limit, you may see this:

```text
TopNRanking[partitionBy = [customer_id], orderBy = [order_ts DESC NULLS LAST, order_id DESC NULLS LAST], limit = 3]
│   rn := ROW_NUMBER
└─ ...
```

For a customer with 1 million orders, `TopNRanking` only needs up to three candidate rows at a time **for that customer, in each running operator**. Several copies of the operator can hold their own candidates before the final ranking. Other customers and pages need memory too. The plan may still repartition all the input by `customer_id`, so fewer ranking rows in memory doesn't automatically fix network use or one hot customer.

If you need only one order per customer, you can also use:

```sql
SELECT customer_id, max_by(order_id, order_ts) AS latest_order_id
FROM lake.sales.orders
GROUP BY customer_id;
```

`max_by(x, y)` returns the value of `x` from a row with the highest `y`. **It isn't the same as the earlier query if timestamps tie**, or when `NULL` values affect the result. It doesn't use `order_id` as a tie-breaker. Use it only if those differences are acceptable. Compare its results, memory and CPU with the window query.

### Example 6: estimate when more writers are added

> [!info] Illustrative calculation
> This uses the defaults in `admin/properties-task.md` and `admin/properties-writer-scaling.md`. It also uses checks the documentation doesn't describe, from Trino 484's `TaskManagerConfig.java`, `FeaturesConfig.java`, `ScaledWriterScheduler.java`, `ScaleWriterExchanger.java`, `LocalExecutionPlanner.java` and `SystemSessionProperties.java`. The values and layout are assumptions, not observations from a running cluster.

Assume an unpartitioned Iceberg insert with scaling enabled. Each worker has 8 physical processors, enough CPU and `query.max-memory-per-node=20GB`. The query uses less than 10 GB on each worker, so it stays below the local scaling limit.

- Documented default for `task.max-writer-count`: 8 physical CPUs, which is between 2 and 64, so `8`.
- Writers allowed by the planning memory check: `ceil(20GB / 256MB) = 80`. The limit of 8 is lower, so each task can use up to 8 writers.
- One writer task can't trigger another until it has received at least `8 × 120MB = 960MB` of uncompressed input. **At least half** of the source tasks, by count or output size, must also have overused output buffers.
- With 6 writer tasks, total writer input must be at least `6 × 8 × 120MB = 5,760MB` before Trino can consider a seventh. It also needs the buffer condition and another eligible worker.
- Inside one task, the first local writer must process at least `1 × 120MB`. The local buffer must also be at least half full before a second can be used. With the documented 70% limit, Trino stops adding local writers when memory use passes `20GB × 0.7 = 14GB` on the worker.

**Code behaviour:** the code gives a default of 16 writers and a fixed 50% limit for this unpartitioned write. The same steps then give `16 × 120MB = 1,920MB`, `6 × 16 × 120MB = 11,520MB` and `20GB × 0.5 = 10GB`. If you set `task.max-writer-count` yourself, use your own value in place of 8 or 16. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

These numbers are **minimum checks**, not targets or file sizes. If the source is slow, its buffers may never fill, so scaling may never start. That can be useful, because more writers wouldn't make the source faster. Compare input speed, writer CPU and memory, S3 work, files and commit time before changing any threshold.

### Example 7: from slow report to a tested fix

> [!info] Illustrative investigation
> This uses the method and join rules described above. All row counts, sizes and changes are invented to show how to reason about a query. They aren't benchmark results.

A daily customer report has become slow. `customers` is an unpartitioned **Hive** table, `hive.sales.customers`, whose statistics are missing. Orders is an Iceberg table with a known size. The SQL is `FROM hive.sales.customers AS c JOIN lake.sales.orders AS o ON c.customer_id = o.customer_id`. In a saved `EXPLAIN ANALYZE` result, the customers scan produces **20 million rows**, but its estimate is `?`. The query needs only `customer_id` and `segment` from customers. The orders input has **900 million rows**. The join is partitioned, and its build side is orders.

1. **First check the SQL.** Both tables use the correct key, and customer IDs are unique. Results match a smaller checked sample. The report doesn't need any other customer columns.
2. **Measure the build side.** With 64 bytes per row as a rough estimate, customers are about `20M × 64 B = 1.28 billion B ≈ 1.19 GB` in Trino. They may take more memory when used in a join. This is probably smaller than the 900 million-row orders side, but customers are still too large for the default broadcast limit.
3. **Find one possible cause.** Customer statistics are missing, so Trino can't work out the cost. It kept the SQL order and used the documented fallback, a partitioned join. The code's size rules can't compare the two sides here either. Orders is on the right, so it became the build side. The prediction is: "After statistics are collected, the estimate should be close to 20 million rows, and customers should become the build side."
4. **Change one thing.** In an approved maintenance period, run `ANALYZE hive.sales.customers WITH (columns = ARRAY['customer_id', 'segment'])`. First check whether statistics for all columns already exist, because Hive needs those dropped before you analyze only some columns. Record its CPU use and run time.
5. **Check the prediction.** Run plain `EXPLAIN` first. If the row estimate is now about 20 million and customers are the second child of the join, the predicted change happened. `PARTITIONED` can still be the right choice for a 1.19 GB build side.
6. **Measure the result.** With approval to rerun the query, use the same date range and similar cache use and load. Compare results, physical input, network activity, build-side rows, largest task, peak memory, CPU and run time. If the build side changes but peak memory doesn't improve, look for skew, fan-out or a larger operation. Don't assume a better plan fixed everything.
7. **Make it last.** Find out why customer statistics were missing. If a load written by another engine caused this, add a suitable `ANALYZE` step and watch its cost. Keep the old and new plans, so the same problem can be recognized after another load.

Setting `join_distribution_type='BROADCAST'` at step 4 would have been a risky shortcut. If customers became the build side, every join task would receive at least its 1.19 GB copy. If the SQL order kept orders there, as it did here, Trino could try to copy the **900 million-row side** instead. Forcing the type doesn't mean the smaller side becomes the build side.

## Recommended starting points

**Use session properties for tests.** The table shows `configuration property` / `session property` when they differ. `—` means there isn't a system session property for that setting. Catalog settings are covered separately above.

### Joins, statistics and partition counts

| Setting | Default | When to change it | Risk |
|---|---|---|---|
| `optimizer.join-reordering-strategy` / `join_reordering_strategy` | `AUTOMATIC` | **Documented:** keep automatic ordering. **Rule of thumb:** use `NONE` for one query to see whether the chosen order caused a problem. Compare both plans before a controlled run. | The SQL order may be much worse. It can also change when data changes. |
| `optimizer.max-reordered-joins` / `max_reordered_joins` | `8`; allowed range `2`–`62` | **Rule of thumb:** raise it slightly for a query if `EXPLAIN` shows a poor order across more than 8 inner joins. Compare planning time and the final plan. | More planning CPU, sometimes much more. |
| `join-distribution-type` / `join_distribution_type` | `AUTOMATIC` | **Rule of thumb:** force a choice only to test one query whose actual input sizes you know. Check which input is the build side first. | Broadcasting can use far more memory. Partitioning can add network traffic and skew. |
| `join-max-broadcast-table-size` / `join_max_broadcast_table_size` | `100MB` | **Documented:** lower it to avoid bad plans and leave room for more queries. **Rule of thumb:** raise it for one query when its build size is stable and every task has enough memory. Test at normal concurrency. | Incorrect estimates or concurrent joins can cause memory failures. |
| `optimizer.join-partitioned-build-min-row-count` / `join_partitioned_build_min_row_count` | `1000000` | **Documented:** for smaller estimated builds, a single-threaded lookup can avoid repartitioning the probe side locally. **Rule of thumb:** lower it if building a small lookup is a measured CPU bottleneck. `0` turns this optimization off. Compare build and probe time. | Extra local exchange work. Wrong estimates can choose the wrong setup. |
| `optimizer.colocated-joins-enabled` / `colocated_join` | `true` | **Rule of thumb:** turn it off for one query only to check whether connector partitioning limits parallelism. Compare exchanges, task input and total time. | It can add expensive exchanges. The code uses a different configuration name, so the documented one can stop Trino from starting. See the warning in [Reuse existing partitioning](#reuse-existing-partitioning). |
| `cpu-cost-weight`, `memory-cost-weight`, `network-cost-weight` / — | `75`, `10`, `15` | **Rule of thumb:** keep them. Test a full set of queries only if you have strong evidence that the cost choices are wrong across the cluster. | Many plans can change at once. These aren't hard resource limits. |
| `optimizer.filter-conjunction-independence-factor` / `filter_conjunction_independence_factor` | `0.75` | **Documented:** lower values assume more correlation between filters. **Rule of thumb:** test a change only if representative plans show a consistent error. | It can make other estimates worse. |
| `optimizer.join-multi-clause-independence-factor` / `join_multi_clause_independence_factor` | `0.25` | **Documented:** lower values assume more correlation between join conditions. **Rule of thumb:** test a change only for repeated multi-key estimate errors. | It can make other estimates worse. |
| `optimizer.non-estimatable-predicate-approximation.enabled` / `non_estimatable_predicate_approximation_enabled` | `true` | **Rule of thumb:** turn it off for a diagnostic plan if a rough estimate above an aggregation seems to cause a poor choice. Compare the plans and actual row counts. | Unknown estimates can prevent other cost-based choices. |
| `optimizer.default-filter-factor-enabled` / `default_filter_factor_enabled` | `false` | **Rule of thumb:** test `true` for one query only if an unknown filter estimate blocks a useful plan. Check how far 0.9 is from the real fraction. | It makes a rough estimate look known, so the resulting plan can be much worse. |
| `optimizer.min-input-size-per-task` / `min_input_size_per_task` | `5GB` | **Documented:** this helps choose a hash partition count. **Rule of thumb:** test a lower value if a measured stage needs more tasks and its statistics are accurate. | More network connections and less room for other queries. `0MB` turns off the automatic reduction. |
| `optimizer.min-input-rows-per-task` / `min_input_rows_per_task` | `10000000` | **Documented:** this also affects the chosen partition count. **Rule of thumb:** test a lower value for CPU-heavy hash stages with many small rows. | More tasks and exchange overhead. `0` turns off the automatic reduction. It also disables the rule that can spread a cross-join probe from one task. |
| `query.max-hash-partition-count` / `max_hash_partition_count` | `100` | **Rule of thumb:** raise it for a tested large query only if more than 100 workers can do useful hash work. | More network connections and coordinator work. |
| `query.min-hash-partition-count` / `min_hash_partition_count` | `4` | **Rule of thumb:** raise it for a tested read whose automatically chosen hash count is too low. | Small queries may use too many workers. |
| `query.determine-partition-count-for-write-enabled` / `determine_partition_count_for_write_enabled` | `false` | **Rule of thumb:** test `true` for small writes only if too many eligible hash tasks are a measured problem. Check memory too. | Fewer tasks can use more memory each. This is why automatic reduction is off for writes. |
| `query.min-hash-partition-count-for-write` / `min_hash_partition_count_for_write` | `50` | **Rule of thumb:** test a change only when the setting above is on and the write plan shows a partition count that needs to change. | Too few partitions can overload writers. Too many add connections and work. |
| `optimizer.use-cost-based-partitioning` / `use_cost_based_partitioning` | `true` | **Rule of thumb:** turn it off for one query if reused partitioning causes measured skew. Compare the plans. | More repartitioning work. |
| `optimizer.use-exact-partitioning` / `use_exact_partitioning` | `false` | **Rule of thumb:** test `true` if reusing partitioning on only some keys causes measured skew. | It can add several remote exchanges. |

### Dynamic filtering, aggregations, sorting and windows

| Setting | Default | When to change it | Risk |
|---|---|---|---|
| `enable-dynamic-filtering` / `enable_dynamic_filtering` | `true` | **Rule of thumb:** use `false` for one test to measure whether it helps. | Turning it off can greatly increase reads and join work. |
| `enable-dynamic-row-filtering` / `enable_dynamic_row_filtering` | `true` | **Rule of thumb:** turn it off for one test if row filtering uses a lot of CPU but removes few rows. | More rows reach the join. |
| `dynamic-row-filtering.selectivity-threshold` / `dynamic_row_filtering_selectivity_threshold` | `0.7` | **Rule of thumb:** raise it only if filters that keep more than 70% of rows still reduce total work. Compare scan CPU and rows sent to the join. | Higher values can spend CPU on filters that remove little data. |
| `dynamic-filtering.max-distinct-values-per-driver` and the other collection limits / — | Shown in [Collection limits](#collection-limits) | **Rule of thumb:** raise one only if a limit makes a selective filter too broad or unusable, and better table layout doesn't help. | More memory, CPU and coordinator work. |
| `optimizer.prefer-partial-aggregation` / `prefer_partial_aggregation` | `true` | **Rule of thumb:** test `false` if partial aggregation uses a lot of CPU but barely reduces data. Compare network use too. | More rows can reach the final aggregation. |
| `adaptive-partial-aggregation.enabled` / `adaptive_partial_aggregation_enabled` | `true` | **Rule of thumb:** keep it on. Turn it off for one test if changing modes hurts a measured workload. | It may waste CPU on partial work that doesn't reduce data. |
| `adaptive-partial-aggregation.unique-rows-ratio-threshold` / `adaptive_partial_aggregation_unique_rows_ratio_threshold` | `0.8` | **Rule of thumb:** test a change only after comparing partial input and output rows over time. A lower value can stop partial work sooner. | Too low can send more data. Too high can keep inefficient partial work running. |
| `task.max-partial-aggregation-memory` / — | `16MB` | **Rule of thumb:** test a higher value if partial aggregation often flushes early but still reduces many rows. Check worker memory under normal concurrency. | More memory in every partial aggregation. |
| `optimizer.distinct-aggregations-strategy` / `distinct_aggregations_strategy` | `AUTOMATIC`, when neither this nor the older mark-distinct strategy is set | **Rule of thumb:** compare an alternative for one query when its plan shows low parallelism or an unnecessary extra scan. | It can greatly increase CPU, memory, reads or network traffic. Unsupported choices use one step instead. |
| `optimizer.optimize-metadata-queries` / `optimize_metadata_queries` | `false` | **Documented:** this can speed up some queries that use only partition metadata, such as `MAX`. Test it only if empty partitions can't affect the result. | **It can return wrong results** if the connector includes partitions with no rows. |
| `optimizer.push-aggregation-through-outer-join` / `push_aggregation_through_outer_join` | `true` | **Documented:** this can reduce work in suitable correlated subqueries. **Rule of thumb:** turn it off for one query if aggregating early costs more than a highly selective join. | Turning it off can send far more data into the join. |
| `distributed-sort` / `distributed_sort` | `true` | **Rule of thumb:** keep it on in the default mode. Compare `false` for a measured small sort. It's always off with `TASK` retries. | Turning it off can put all the sorting on one task. |
| `optimizer.optimize-top-n-ranking` / `optimize_top_n_ranking` | `true` | **Rule of thumb:** keep it on. Turn it off only to compare one ranking query. | Turning it off can keep many more rows in memory. |

### Writers and adaptive execution

| Setting | Default | When to change it | Risk |
|---|---|---|---|
| `scale-writers` / `scale_writers` | `true` | **Rule of thumb:** turn it off only for a tested write where the slow start affects total time. Compare writer tasks, files and commit time. | More small files and more memory use from the start. |
| `task.scale-writers.enabled` / `task_scale_writers_enabled` | `true` | **Rule of thumb:** turn it off for one test if changing the number of local writers hurts the write. Check the new writer count. | Less flexible writing. Without preferred partitioning, unpartitioned writes may use only `task.min-writer-count` writers per task. |
| `writer-scaling-min-data-processed` / `writer_scaling_min_data_processed` | `120MB` of uncompressed data per writer | **Rule of thumb:** lower it only if a write-limited job scales too late. Raise it if scaling starts too soon and creates too many small files. Check buffers and file sizes. | Too low can create small files and use more memory. Too high can slow down large writes. |
| `task.scale-writers.max-writer-memory-percentage` / `task_scale_writers_max_writer_memory_percentage` | `70` | **Rule of thumb:** change it only after measuring memory and slow scaling. Compare local writer counts before and after. | Too high can use up memory. The code ignores it for unpartitioned writes and uses a fixed 50%. |
| `max-memory-per-partition-writer` / `max_memory_per_partition_writer` (hidden session property) | `256MB` | **Rule of thumb:** raise this planning estimate only if measured writer memory is higher and tasks have too many writers. It can reduce the planned writer count. | Too low may allow too many writers. Too high can slow down writes. It doesn't reserve memory. |
| `task.min-writer-count` / `task_min_writer_count` | `1` | **Documented:** a higher value may help when neither preferred partitioning nor local scaling is used, and writing is the limit. | With many partitions, every local writer can have many open, buffered files. |
| `task.max-writer-count` / `task_max_writer_count` | The number of physical CPUs, kept between `2` and `64`. The code uses a larger default. | **Rule of thumb:** lower it when writer memory or small files are the limit. Raise it only if local scaling or preferred partitioning has reached this limit and there's spare CPU and memory. Use a power of two. | More writers can use much more memory and create more files. Fewer can slow down writing. |
| `query.max-writer-task-count` / `max_writer_task_count` | `100` | **Rule of thumb:** lower it if an unpartitioned write makes too many files or overloads S3. Raise it only if a write is limited and more than 100 workers can do useful work. Connector limits may also apply. | More files, S3 requests and commit work, or slower writes if it's too low. |
| `use-preferred-write-partitioning` / `use_preferred_write_partitioning` | `true` | **Documented:** this can reduce the number of files in each partition. **Rule of thumb:** turn it off for one write if hot partitions are the measured limit and the extra files are acceptable. | Turning it off can make many small files and use a lot of writer memory. |
| `redistribute-writes` / `redistribute_writes` | `true` | **Documented:** you can turn it off if you know that output isn't skewed. **Rule of thumb:** test it for one unpartitioned write without writer task scaling. | Uneven output may overload some writers. **Documented:** this setting hashes rows across nodes. The code distributes them differently. |
| `fault-tolerant-execution-adaptive-query-planning-enabled` / `fault_tolerant_execution_adaptive_query_planning_enabled` | `true`, used with fault-tolerant execution | **Rule of thumb:** turn it off for one query only if replanning is the measured problem. | Loses plan changes based on actual sizes. |
| `fault-tolerant-execution-adaptive-join-reordering-enabled` / `fault_tolerant_execution_adaptive_join_reordering_enabled` | On (`true`), used with fault-tolerant execution. The code default is `false`. | **Documented:** set it to `false` to turn off this optimization. **Rule of thumb:** compare `true` and `false` for a large partitioned join if estimates are poor and its build side turns out to be too big. Check the current session value first, then compare task restarts and total time. | Replanning can restart work. Without it, a poor build side may stay in place. |
| `fault-tolerant-execution-adaptive-join-reordering-size-difference-ratio` / hidden session property with the same name and underscores | `1.5` | **Rule of thumb:** consider a higher ratio if enabled swaps restart work without saving enough. | A higher ratio leaves more large build sides in place. |
| `fault-tolerant-execution-adaptive-join-reordering-min-size-threshold` / hidden session property with the same name and underscores | `5GB` | **Rule of thumb:** consider a higher value if enabled swaps of smaller joins cause expensive restarts. | A higher value can leave some poor build choices unchanged. |

Hidden session properties aren't listed by `SHOW SESSION`. Don't rely on them as a stable interface for routine changes.

> [!info] Illustrative coordinator configuration
> This was built from the property names and defaults in `admin/properties-optimizer.md`, `admin/properties-general.md` and `optimizer/cost-based-optimizations.md`. These are all defaults, so you don't need to add them.

> [!warning] Don't copy the last line without checking its name
> The last line uses the documented name. Code in 484 doesn't use that name, so adding it can stop the coordinator from starting. You can leave it out because `true` is already the default. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

```properties
optimizer.join-reordering-strategy=AUTOMATIC
join-distribution-type=AUTOMATIC
join-max-broadcast-table-size=100MB
optimizer.colocated-joins-enabled=true
```

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Planning is slow, and workers have little to do | Slow metadata or statistics calls, too many joins considered together, or coordinator GC | Compare analysis, planning and source response times. Reduce query complexity, or test a lower `max_reordered_joins`. See [[14 - Monitoring and Troubleshooting]]. |
| Estimated rows are `?` | Statistics are missing, the connector doesn't provide them, or Trino can't estimate the expression | Check `SHOW STATS`. Collect useful statistics, then check which filters still can't be estimated. |
| Actual rows are hundreds of times higher than the estimate | Old statistics, related filter columns, skew or join fan-out | Find the **lowest** step with the wrong estimate, then fix its data, statistics or join. |
| A broadcast join runs out of memory | The build side was bigger than expected, the join was forced to broadcast, or a non-equality join had to copy it | Check the `REPLICATED` join, its build output and worker memory. Filter it earlier, fix its estimate or condition, or let an eligible join use `PARTITIONED`. |
| Changing the broadcast limit doesn't change the plan | Neither size test is met, the join can't be broadcast, or another plan costs less | Check the build side's output and source estimates, join type and all possible costs. |
| Join output is far larger than expected | Duplicate keys or a missing condition | Count keys on both sides, check the relationship and compare results. Fix the SQL before adding hardware. |
| `dynamicFilterAssignments` is missing | The setting is off, the join isn't supported, Trino couldn't create a useful filter, or the build side is on the wrong side | Check the condition, join type, build side and `enable_dynamic_filtering`. |
| A dynamic filter exists but doesn't reduce reads | It arrived too late, its range is broad, or the connector and files can't use it | Compare collection time, its values, splits and physical input. Check the layout and test the wait time. |
| Only one or two tasks are slow | A hot key, uneven files or a slow worker | Compare input bytes and rows before deciding to salt. If input is similar, check the worker. |
| A final aggregation uses a lot of memory | Many groups, wide data, hot keys or exact distinct values | Filter and remove columns early. Check the groups and whether an approximate result is acceptable. |
| A window needs a lot of memory | A very large group or a ranking limit that Trino can't use | Check the largest group and the plan. Use a supported limited ranking only if it returns the correct rows. |
| `ORDER BY` is slow even with several sort tasks | One task must merge the final result, or the client is slow | Remove a sort you don't need, add a correct limit, and check the final task and client. |
| A write creates many small files | Too many writers, many partitions or early scaling | Compare the write plan, task and local writer counts with the number of files in each partition. Fix the layout before lowering limits. |
| A write is slow, but writer scaling doesn't help | The source, network, commit, skew, memory or too few full buffers is the limit | Check both scaling conditions and time spent in each write step. |
| `CREATE TABLE ... AS`, `INSERT` or `MERGE` ran during diagnosis | `EXPLAIN ANALYZE` was used on a write | Follow your data recovery procedure. Plain `EXPLAIN` doesn't undo a write that has already been committed. |
| The coordinator won't start after the documented property `optimizer.colocated-joins-enabled` was set | Code behaviour: 484 uses the name `colocated-joins-enabled` and rejects unused properties | Remove the line, because `true` is already the default, or use the name in the code. Then check the startup log and [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). |

## Debugging

### Collect useful information

For each slow query, save:

- The query ID, safe query text, start and end time, client, resource group, Trino version and worker count.
- Plain `EXPLAIN` from before and after the change.
- `EXPLAIN ANALYZE`, only if it's safe to run the statement.
- Any changed session properties, and statistics for the important columns.
- CPU, scheduled, blocked and peak memory for the slowest stage and its tasks.
- Physical input and split listing time, as well as worker, source and S3 metrics from the same period.

SQL, plans, dynamic filter values and query JSON can contain private data. Remove sensitive data before you share them.

### Check task differences

This example uses fields that 484 exposes for running and recent queries. Replace the placeholder with a real query ID:

```sql
SELECT stage_id, task_id, node_id,
       split_cpu_time_ms, split_scheduled_time_ms, split_blocked_time_ms,
       processed_input_bytes, output_bytes
FROM system.runtime.tasks
WHERE query_id = '<query_id>'
ORDER BY stage_id, processed_input_bytes DESC;
```

Compare tasks **within the same stage**. `processed_input_bytes` is measured in bytes, not rows. Two stages can do very different work. Old tasks may no longer be in this table.

### Identify what is slow

1. **Compare planning and execution time.** Adding workers won't fix slow planning.
2. **Check blocked time.** Look at the stages that send data to the blocked stage and receive data from it. The blocked stage may only be waiting.
3. **Find the lowest wrong row estimate.** Work up from there to see which plan choices it affects.
4. **Compare physical input, logical input and output.** Reading a lot but producing little may mean that filtering happens late. Producing many more rows than were read can mean join fan-out.
5. **Compare tasks.** If one task has much more input, look for skew. If tasks have similar input but one is slow, look at its worker.
6. **Compare CPU and source metrics.** If the CPUs are busy, reduce CPU work. If they aren't, check for source, network or split limits.
7. **Change only the possible cause.** Compare the row counts, plan, resources and results before you decide the fix worked.

### Where documentation and code differ in 484

The main text follows the documentation. This table shows where 484's code behaves differently. Documentation pages are under `docs/src/main/sphinx/`. Unless stated otherwise, code paths are under `core/trino-main/src/main/java/io/trino/`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Plain `EXPLAIN` format | `sql/explain.md` shows `Output[regionkey, _col1]`, `Aggregate(FINAL)[regionkey]`, `LocalExchange[HASH][$hashvalue] ("regionkey")`, `RemoteSource[1]`, `$hashvalue` columns and `grouped = false`. | `sql/planner/planprinter/PlanPrinter.java` and `TextRenderer.java` print names and values, such as `Output[columnNames = [segment, order_count]]`, `Aggregate[type = FINAL, keys = [segment]]`, `LocalExchange[partitioning = HASH, arguments = [segment::varchar]]` and `RemoteSource[sourceFragmentIds = [1]]`. They don't print `$hashvalue` or `grouped`, and leave out empty values and `[]`. | Read plans by step name, not by exact text. Tools that search plan text must be tested with your version. |
| `EXPLAIN (TYPE DISTRIBUTED)` | The docs disagree. `sql/explain.md` recommends it in place of `TYPE LOGICAL`. `release/release-479.md` deprecates both types and recommends `EXPLAIN` without a type. | It still works. Only `TYPE LOGICAL` gives a deprecation warning (`sql/analyzer/QueryExplainer.java`). | This file follows the `EXPLAIN` page. In scripts, plain `EXPLAIN` gives the same type of plan and avoids the deprecated type. |
| Joins and filters in plans | `admin/dynamic-filtering.md` shows `InnerJoin[("a" = "b")][$hashvalue, ...]`, quoted column names and `filterPredicate = true`. | `PlanPrinter.java` prints `InnerJoin[criteria = (a = b), distribution = REPLICATED]`, as well as the `Distribution` line. It doesn't put quotes around simple column names, and leaves out `filterPredicate` when it's simply true. | Look for the `Distribution` line and the filter IDs, which appear in both formats. |
| Top-N in plans | `optimizer/pushdown.md` shows `TopN[5 by (custkey ASC NULLS LAST)]`. | `PlanPrinter.java` prints `TopN[count = 5, orderBy = [...]]`. | The step name and its meaning are the same. |
| Two documented plan formats | `sql/explain.md` shows `Aggregate(FINAL)[...]` and `RemoteSource[1]`. `sql/explain-analyze.md` shows `Aggregate[type = FINAL, ...]` and `RemoteSource[sourceFragmentIds = [2]]`. | `PlanPrinter.java` uses one set of forms for both commands. It's close to the `EXPLAIN ANALYZE` page, but without `hash` and `hashColumn`. | This file uses each command's own page. |
| `EXPLAIN ANALYZE` percentages | `sql/explain-analyze.md` says relative cost is based on wall time. | `TextRenderer.java` divides each step's CPU, scheduled and blocked time by the query's total for that type of time. | On a 484 cluster, each percentage is a share of one type of time, not of the time the query took. |
| Other `EXPLAIN ANALYZE` output | The example in `sql/explain-analyze.md` has no `Finishing` time, `Peak Memory` line or task count. It shows `Physical Input`. | `PlanPrinter.java` prints `Finishing`, then `Peak Memory: ..., Tasks count: ...; per task: max: ...` for each fragment. It prints `Physical input` and `Physical input time`. | Use the extra lines if your cluster prints them. They help you find memory problems. |
| `SHOW STATS` null column | `sql/show-stats.md` says `nulls_fractions`. | `sql/rewrite/ShowStatsRewrite.java` says `nulls_fraction`. | A script that reads the documented name can fail. |
| Hive data size statistics | `optimizer/statistics.md` says the Hive connector doesn't provide statistics on data size. | `plugin/trino-hive/src/main/java/io/trino/plugin/hive/statistics/AbstractHiveStatisticsProvider.java` calculates a data size for variable-width columns when the metastore has the values it needs. | Check `data_size` in `SHOW STATS`. |
| Join distribution when costs are unknown | `admin/properties-general.md` says `AUTOMATIC` uses partitioned joins if no cost can be computed. | `sql/planner/iterative/rule/DetermineJoinDistributionType.java` first checks whether either side's source tables are known to be small enough to broadcast. If not, and one known output size is more than 8 times the other, it makes the smaller side the build side of a partitioned join, when allowed. If neither rule decides, it keeps the SQL order and normally uses a partitioned join. | You can still get a broadcast join or swapped sides. Check the plan. |
| Number of join orders | `admin/properties-optimizer.md` says the number grows factorially. | `sql/planner/iterative/rule/ReorderJoins.java` skips combinations that aren't connected, so growth depends on how the tables are joined. Joining many tables on one shared key doesn't benefit. | Treat the documented growth as the worst case, and measure planning time before you raise the limit. |
| Multi-table joins in SQL order | `optimizer/cost-based-optimizations.md` says the result of the first join becomes the build side, and the next table becomes its probe side. | For joins written without parentheses, `core/trino-grammar/src/main/antlr4/io/trino/grammar/sql/SqlBase.g4` and `sql/planner/RelationPlanner.java` put earlier joins on the left. `sql/planner/LocalExecutionPlanner.java` builds from the right side. The result of an earlier join is therefore the next join's probe side, unless the optimizer changes it. | Check which input is second under each join in the plan. Don't work it out from the SQL alone. |
| Forcing a join type | `optimizer/cost-based-optimizations.md` says `BROADCAST` and `PARTITIONED` apply to all joins. | `DetermineJoinDistributionType.java` still partitions `RIGHT` and `FULL` joins with equality conditions when you set `BROADCAST`. `sql/planner/optimizations/AddExchanges.java` can also use a partitioned join if the probe side is already partitioned on the join keys. `PARTITIONED` still leaves joins replicated if they are inner or left joins without equality conditions, or their build side can return at most one row. `DetermineSemiJoinDistributionType.java` uses the type you force for a semi-join that hasn't been rewritten. | The setting may not change the join you want to fix. Check `Distribution`. |
| Broadcast size cap | `optimizer/cost-based-optimizations.md` says the cap can be used when **either** join reordering or join distribution is `AUTOMATIC`. | `ReorderJoins.java` and `DetermineJoinDistributionType.java` check the cap only when join distribution is `AUTOMATIC`. | If you force `BROADCAST`, a large build side can use up memory, whatever the cap is. |
| Single-threaded join lookup | `admin/properties-optimizer.md` compares the limit with the estimated rows on the build side. | `sql/planner/iterative/rule/UseNonPartitionedJoinLookupSource.java` adds up the rows in the build side's source tables. It skips the change if that total is unknown, for example when the build side contains a join. | A small filtered build side may still use the partitioned lookup if its source table is large. |
| Colocated join configuration name | `admin/properties-optimizer.md` says `optimizer.colocated-joins-enabled`. | `sql/planner/OptimizerConfig.java` uses `colocated-joins-enabled`. Airlift 451 reports an unused property as a startup error. | The documented line can stop Trino from starting. The session property is `colocated_join` in both. |
| When adaptive planning is available | `optimizer/adaptive-plan-optimizations.md` says it's available when fault-tolerant execution is enabled, which includes `QUERY` retries. | Only `execution/scheduler/faulttolerant/EventDrivenFaultTolerantQueryScheduler.java` uses the adaptive planner. `execution/SqlQueryExecution.java` chooses this scheduler only for `TASK` retries. | Don't expect adaptive plans with `QUERY` retries. |
| Adaptive join reordering | `optimizer/adaptive-plan-optimizations.md` says it's on by default. | `execution/QueryManagerConfig.java` sets the default to `false`, and `TestQueryManagerConfig.java` confirms it. | You may need to set it to `true` to get the documented default. Test it first, because a replan can restart work. |
| `task.max-writer-count` | `admin/properties-task.md` says it's the number of physical CPUs, kept between 2 and 64. | `execution/TaskManagerConfig.java` takes **twice** the physical processor count, rounds it up to a power of two, and keeps it between 2 and 64. With 6 processors, the default is 16. With 8, it's 16. With 48, it's 64. | Writes can use more memory and create more files than the documented default suggests. Set a value if you need a fixed limit. |
| Writer scaling threshold | The introduction to `admin/properties-writer-scaling.md` says physical data. The property description says uncompressed data. | `execution/scheduler/ScaledWriterScheduler.java` and `operator/exchange/ScaleWriterExchanger.java` count data before it's encoded. | This file uses the property description, which is more specific and matches the code. The threshold isn't a target file size. |
| Local writer memory limit | `admin/properties-writer-scaling.md` describes one limit of 70% by default, with no difference between write types. | `operator/exchange/ScaleWriterExchanger.java` stops at a fixed 50% for unpartitioned writes. `ScaleWriterPartitioningExchanger.java` uses the property for partitioned writes. | Raising the percentage doesn't help unpartitioned writes. They can stop adding writers sooner than the documentation suggests. |
| Writers for each partition | `admin/properties-write-partitioning.md` says each partition has its own writer. Some connectors, such as Hive, write one new file per partition. | When writer scaling is on and the connector allows several writers per partition, `sql/planner/optimizations/AddExchanges.java` and `operator/output/SkewedPartitionRebalancer.java` can spread a large partition across writers. This isn't available with `TASK` retries or fixed bucket mappings. | A large partition can get more than one new file. |
| `redistribute-writes` | `admin/properties-general.md` says it hashes data across nodes. | `sql/planner/optimizations/AddExchanges.java` uses round-robin for an unpartitioned write without writer task scaling. | Don't expect rows with the same value to go to the same writer. |

## Checklist

- [ ] I know that `EXPLAIN ANALYZE` runs the statement and can change data.
- [ ] I checked that the SQL returns the right rows before I tried to make it faster.
- [ ] I found the first large difference between estimated and actual rows.
- [ ] Important join, filter and group columns have current, useful statistics.
- [ ] Scans read only the columns, partitions and data the query needs, as far as I can tell.
- [ ] I know which join input is the build side and whether it is broadcast.
- [ ] The build side of each broadcast join fits in memory on every worker, including overhead and concurrent queries.
- [ ] I checked both the plan and the results of any dynamic filter.
- [ ] I compared task input before I treated a slow task as skew.
- [ ] I checked large groups, `DISTINCT`, windows and full sorts.
- [ ] I checked the final writer count, file sizes and commit time for slow writes.
- [ ] I tested one change in a session before I changed a server default.
- [ ] I compared results, resources and run time under similar conditions.
- [ ] I recorded the risk and how to undo the change.

## Sources

Paths are in the Trino repository at tag `484`. The relevant parts were checked on 2026-12-01.

**Documentation**, under `docs/src/main/sphinx/`:

- Plans and SQL: `sql/explain.md`, `sql/explain-analyze.md`, `sql/show-stats.md`, `sql/show-session.md`, `sql/set-session.md`, `sql/analyze.md`, `sql/select.md`, `functions/aggregate.md`, `functions/array.md`, `functions/math.md`.
- Optimizer: `optimizer/statistics.md`, `optimizer/cost-based-optimizations.md`, `optimizer/cost-in-explain.md`, `optimizer/pushdown.md`, `optimizer/adaptive-plan-optimizations.md`, `admin/properties-optimizer.md`, `admin/properties-general.md`, `admin/properties.md`.
- Execution and writes: `admin/dynamic-filtering.md`, `admin/dist-sort.md`, `admin/properties-task.md`, `admin/properties-writer-scaling.md`, `admin/properties-write-partitioning.md`, `release/release-457.md`, `release/release-479.md`.
- Connector statistics and filters: `connector/iceberg.md`, `connector/delta-lake.md`, `connector/hive.md`.

**Source code**, under `core/trino-main/src/main/java/io/trino/` unless stated:

- Defaults and session names: `SystemSessionProperties.java`, `FeaturesConfig.java`, `sql/planner/OptimizerConfig.java`, `execution/QueryManagerConfig.java`, `execution/TaskManagerConfig.java`, `execution/DynamicFilterConfig.java`, `memory/NodeMemoryConfig.java`, `util/MachineInfo.java`. The adaptive join default was also checked in `core/trino-main/src/test/java/io/trino/execution/TestQueryManagerConfig.java`.
- Plan output: `sql/planner/planprinter/PlanPrinter.java`, `sql/planner/planprinter/TextRenderer.java`, `sql/planner/planprinter/NoOpAnonymizer.java`, `sql/planner/plan/JoinType.java`, `operator/ExplainAnalyzeOperator.java`, `sql/rewrite/ShowStatsRewrite.java`, `sql/ir/ExpressionFormatter.java`, and `core/trino-spi/src/main/java/io/trino/spi/connector/SortOrder.java`.
- Estimates and cost: under `cost/`, `CostComparator.java`, `CostCalculatorWithEstimatedExchanges.java`, `CostCalculatorUsingExchanges.java`, `TaskCountEstimator.java`, `PlanNodeStatsEstimateMath.java`, `FilterStatsCalculator.java`, `FilterStatsRule.java`, `FilterProjectAggregationStatsRule.java`, `SimpleFilterProjectSemiJoinStatsRule.java` and `JoinStatsRule.java`.
- Join and distinct planning: under `sql/planner/iterative/rule/`, `ReorderJoins.java`, `DetermineJoinDistributionType.java`, `DetermineSemiJoinDistributionType.java`, `AdaptiveReorderPartitionedJoin.java`, `UseNonPartitionedJoinLookupSource.java`, `DistinctAggregationStrategyChooser.java`, `OptimizeMixedDistinctAggregations.java` and `MultipleDistinctAggregationToMarkDistinct.java`.
- Windows, filters and partitioning: `sql/planner/iterative/rule/PushdownFilterIntoWindow.java`, `sql/planner/iterative/rule/Util.java`, `sql/planner/iterative/rule/UnwrapDateTruncInComparison.java`, `sql/planner/iterative/rule/UnwrapYearInComparison.java`, `sql/planner/iterative/rule/UnwrapCastInComparison.java`, and under `sql/planner/optimizations/`, `WindowFilterPushDown.java`, `PredicatePushDown.java`, `AddExchanges.java` and `DeterminePartitionCount.java`.
- Running operators: `operator/aggregation/partial/PartialAggregationController.java`, `sql/planner/LocalExecutionPlanner.java`, `execution/scheduler/faulttolerant/EventDrivenFaultTolerantQueryScheduler.java`.
- Writers: `execution/scheduler/ScaledWriterScheduler.java`, `operator/exchange/LocalExchange.java`, `operator/exchange/ScaleWriterExchanger.java`, `operator/exchange/ScaleWriterPartitioningExchanger.java`, `operator/output/SkewedPartitionRebalancer.java`, and `core/trino-spi/src/main/java/io/trino/spi/connector/WriterScalingOptions.java`.
- Connector defaults, under `plugin/`: `IcebergConfig.java`, `DeltaLakeConfig.java`, `HiveConfig.java`, `JdbcDynamicFilteringConfig.java`, `MongoClientConfig.java` and their related session-property classes. Writer scaling was checked in `IcebergMetadata.java`, `DeltaLakeMetadata.java` and `HiveMetadata.java`. Iceberg row counts were checked in `TableStatisticsReader.java`.

**Airlift:** Trino 484 sets version 451 in its `pom.xml`. This version reports unused configuration properties as startup errors: [Bootstrap.java at tag 451](https://raw.githubusercontent.com/airlift/airlift/451/bootstrap/src/main/java/io/airlift/bootstrap/Bootstrap.java), read 2026-12-01.

**Other files in this set:** [[01 - How Trino Works]] for shared terms, execution states and x86 and Arm processor counts.

## Self-check questions

1. The build side of a join has an estimated 10 MB output, but its source scans produce 5 GB. Can `AUTOMATIC` consider broadcasting it with the default limit?
2. A stage shows `avg.: 20000000.00 std.dev.: 30000000.00`. What do these numbers measure, and what should you check next?
3. `ScanFilter` has a date condition in `filterPredicate`. Does that prove the connector couldn't use any part of it?
4. Why might adding workers make a broadcast join cost more?
5. What proves that a dynamic filter saved work, rather than just appeared in the plan?
6. Why does `rank() <= 3` sometimes return more than three rows per group?
7. With fault-tolerant execution in Trino 484, is adaptive join reordering on by default?
8. A worker has 16 physical processors. What is the documented default for `task.max-writer-count`?

> [!success]- Answers
> 1. Yes, if the join can be broadcast. Trino checks whether **either** the 10 MB estimated build output **or** the source scan output meets the limit. The output does. Trino still compares costs, so it may choose a partitioned join.
> 2. They measure input rows per task. The standard deviation is **30 million rows**, or 1.5 times the average. It's not a percentage. Compare input bytes, time and hot keys for tasks in that stage.
> 3. No. Trino may still need to check a filter that the connector already used to skip data. Check the scan constraints, splits and physical input.
> 4. Each extra join task needs a full copy of the build side. That adds network, memory and CPU work. In the simple cost formula, the largest build size for which broadcasting is cheaper falls as `N` rises.
> 5. Compare controlled runs, including splits, physical input, probe rows, total CPU and run time. Also check whether the filter was collected and which values it used. The planned filter ID alone isn't proof.
> 6. Tied rows get the same rank, so more than three rows can have a rank from 1 to 3. Use `row_number()` with a unique tie-breaker if you need no more than three rows.
> 7. Yes, according to the documentation. The code default is `false`, so check the session property on your cluster. Adaptive query planning in general is `true` in both.
> 8. It is 16, because the default is the number of physical CPUs, kept between 2 and 64. The code gives 32 instead: `2 × 16 = 32`, which is already a power of two.

**Next:** [[07 - Workload Management and Multiple Clusters]]
