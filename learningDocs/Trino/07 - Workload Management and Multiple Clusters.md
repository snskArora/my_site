#trino #performance #operations

# Workload Management and Multiple Clusters

> [!abstract] What you will learn
> - How resource groups decide whether a query runs, waits or is rejected.
> - How selectors match, and the mistakes that can block queries without any error at startup.
> - What each scheduling policy does, and where its documentation and code differ.
> - Which query limits are hard limits, and which ones a user can raise.
> - How to use session property managers, sources and client tags together.
> - When to split work across clusters, and what splitting does not solve.
> - How Trino Gateway 22 routes, checks health and falls back, and how to do a blue-green upgrade with it.

Everything here describes open-source Trino 484, Helm chart `trino` 1.45.0 and Trino Gateway 22. Terms such as coordinator, worker, query state and task are defined in [[01 - How Trino Works]].

> [!info] Gateway chart version
> The pinned clone of the charts repository (tag `trino-1.45.0`) contains Gateway chart **1.21.0**, which installs Gateway 21. The release for Gateway 22 is chart **1.22.0** (tag `trino-gateway-1.22.0`, commit `19a890d2`). The two chart folders were compared: only the version numbers in `Chart.yaml` and `README.md` differ. Templates and values are identical. The Gateway chart statements below apply to both.

## Summary

- **Resource groups control admission.** They decide when a query may start. They don't reserve CPU or memory, and they don't slow down or stop a query that is already running.
- **The first matching selector wins.** Regular expressions must match the **whole** value. If no selector matches, the query fails. Always end with a catch-all selector.
- **A selector must point to a group that has no sub-groups.** Trino doesn't check this at startup. A mistake can work at first and fail later.
- **Concurrency limits are the main tool.** Size them from measured memory per query. Use CPU and scan quotas only when you need to share capacity over time.
- **Query limits stop single queries.** CPU, scan and write limits in the server configuration can't be raised by a session. The three time limits can, so treat them as defaults unless access control stops users from changing them.
- **With the file managers, a changed file needs a coordinator restart.** A Helm change to these files restarts the coordinator, which fails its running queries.
- **Use a second cluster for isolation, different settings, upgrades or resilience.** It also doubles many limits and source connections.
- **Trino Gateway picks a cluster for each new query.** Requests that carry a known query ID go to the cluster that owns the query. If a routing group has no healthy cluster, the Gateway **silently uses the default group**.

## Which tool solves which problem

| Problem | Tool | What it does not do |
|---|---|---|
| Too many queries run at once | `hardConcurrencyLimit` on a resource group | It treats a tiny query and a huge query as the same. |
| One team uses all the slots | Separate groups or per-user groups | Running queries still share the same workers. |
| One query uses too much CPU, scans too much or runs too long | Query limits | They end the query. They don't queue it. |
| One query uses too much memory | Memory limits: [[02 - Memory, the JVM and Spill]] | They don't make the query more efficient. |
| A team uses too much over an hour | CPU or scan quotas on a group | They don't stop running queries. |
| Different defaults for each workload | Session property manager | It sets defaults, not fixed values. |
| Workloads need different hardware, retry modes or failure boundaries | Separate clusters | Shared metastores, storage and source databases are still shared. |
| One address for several clusters | Trino Gateway | It can't move a running query to another cluster. |
| Not enough worker capacity | Scaling: [[05 - Scaling, Upgrades and Fault Tolerance]] | More workers don't fix an overloaded coordinator. |
| One slow query | [[06 - Query Optimization]] | Queue settings only change when it starts. |

Resource groups are also separate from CPU sharing on workers. Once queries run, each worker shares processing time between tasks, as explained in [[01 - How Trino Works]]. A group with a higher scheduling weight gets to **start** queries sooner. Its queries do not run faster.

## How a query is admitted

```mermaid
flowchart TD
  submit["Query submitted"] --> selector{"First matching selector?"}
  selector -->|"none"| rejected["Fails: QUERY_REJECTED"]
  selector -->|"match"| defaults["Apply session property defaults"]
  defaults --> group["Submit to the resource group"]
  group --> run{"Can this group and every parent run it?"}
  run -->|"yes"| slot["Takes a slot, waits for workers, then runs"]
  run -->|"no"| queue{"Can this group and every parent queue it?"}
  queue -->|"yes"| queued["QUEUED"]
  queue -->|"no"| full["Fails: QUERY_QUEUE_FULL"]
  queued --> recheck["Checked again about every 100 ms and when a query ends"]
  recheck --> slot
```

The order of the last two checks comes from the code. The documentation says only that new queries are rejected once `maxQueued` is reached. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

A **resource group** is a named set of limits. Groups form a tree: a query goes into one group and also counts towards every parent above it. A **root group** has no parent. Root groups don't share limits with each other, but their queries still share the same workers.

Four details matter in production:

1. **Every level must have room.** A per-user group with free slots still has to wait if its parent is full.
2. **Documented: new queries are rejected once `maxQueued` is reached.** Don't set it to `0` for a group whose queries must run. The code still starts a query if every level has a free slot, even when the queue is full. Don't rely on that.
3. **Waiting for workers uses a slot.** A query takes its slot before it enters `WAITING_FOR_RESOURCES`. If a cluster has scaled to too few workers, waiting queries can fill the group.
4. **The limits look at current use, not expected use.** When a group is below its memory limit, several queries can start together and then exceed that limit. This is why you also need a concurrency limit.

### Without a configuration file

If `etc/resource-groups.properties` doesn't exist, all queries go into one group called `global`. These two settings control it:

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `query.max-concurrent-queries` | `1000` | **Rule of thumb:** replace the single group with resource groups on a shared cluster, because 1000 mixed queries can use far more memory than the cluster has. Use a load test to find a safe number. | Too low leaves capacity idle. Too high overloads the cluster. |
| `query.max-queued-queries` | `5000` | **Rule of thumb:** lower it if clients should fail quickly instead of waiting a long time. Check their timeouts and retry behavior. | Clients that retry at once can overload the coordinator. |

Both settings **stop having any effect** when a resource group manager is configured.

## Configuring resource groups

There are two built-in managers, `file` and `db`. Both run on the coordinator.

| | File manager | Database manager |
|---|---|---|
| **Where the rules are** | A JSON (JavaScript Object Notation, a structured text format) file | MySQL, PostgreSQL or Oracle tables |
| **When changes apply** | After a coordinator restart | It reloads every second by default. |
| **Selector order** | Order in the file | `priority`, highest first |
| **Unknown field** | Trino won't start. | Not applicable: the columns are fixed. |
| **If it breaks** | A bad file stops the coordinator from starting. | The last good configuration stays in use, but only for a limited time. |
| **Good for** | Rules that change rarely and are reviewed in Git | Rules that must change without a coordinator restart |

```properties
resource-groups.configuration-manager=file
resource-groups.config-file=/etc/trino/resource-groups/resource-groups.json
```

### Group fields

These are all the fields that the file manager accepts in a group. The field names are case-sensitive.

| Field | Required or default | When to change it | Risk or rule |
|---|---|---|---|
| `name` | Required | Use `${USER}`, `${SOURCE}` or a named variable to create groups as needed. | The configured name can't be empty or contain a dot. A value filled in by a variable **can** contain a dot, so a username such as `ana@example.com` works. The expanded name can't be empty. |
| `maxQueued` | Set it every time. The documentation says it's required. | Set it to the longest queue that is still useful. | It can't be negative. Parents count all the queries queued below them. Don't rely on what happens when it's missing. |
| `hardConcurrencyLimit` | Required, but the older name `maxRunning` also works | Set it from measured memory, CPU and source limits. | It can't be negative. **`0` means that queries can't run.** |
| `softConcurrencyLimit` | Same as the hard limit | **Documented:** once this many queries are running, new queries run only if no peer group below its soft limit is eligible, or if all eligible peers are above theirs. | It can't be higher than the hard limit. Under most policies, the code doesn't use it to choose a group. See the warning below. |
| `softMemoryLimit` | `100%` | Set it to stop new queries from starting when the group uses too much memory. | Use a size such as `100GB`, or a percentage up to `100%` of the cluster's query memory pool. Running queries can go over it. New ones wait only when use is **above** the limit. |
| `softCpuLimit` | No limit | Use it to reduce concurrency before the hard limit is reached. | Needs `hardCpuLimit` and `cpuQuotaPeriod`. It can't be higher than the hard limit. |
| `hardCpuLimit` | No limit | Use it to share CPU time over a period. | Needs `cpuQuotaPeriod`. New queries wait, but running ones continue. |
| `hardPhysicalDataScanLimit` | No limit | Use it to limit how much data a group reads over a period. | Needs `physicalDataScanQuotaPeriod`. Use a size, not a percentage. New queries wait, but running ones continue. |
| `schedulingPolicy` | `fair` | See the policy table below. | `fair`, `weighted`, `weighted_fair` or `query_priority`. Upper or lower case both work. |
| `schedulingWeight` | `1` | Give one sub-group a larger share of query starts. | It must be more than zero. The **parent's** policy uses it. |
| `jmxExport` | `false` | Turn it on for a small, fixed set of important groups. | JMX (Java Management Extensions) is Java's interface for metrics. On a per-user group, this creates a set of metrics for every user. |
| `subGroups` | None | Use it to divide a group. | Names must be unique within the same parent. |

`cpuQuotaPeriod` and `physicalDataScanQuotaPeriod` go at the **top level** of the file, next to `rootGroups` and `selectors`. They have no default, and they apply to all groups.

### Scheduling policies

The documentation says there are three values, but lists these four. The code accepts all four. A policy matters only when **queries are waiting and this group can start one**. It picks the next sub-group. In a group with no sub-groups, it picks the next query.

| Policy | How it picks a sub-group | How it picks a query |
|---|---|---|
| `fair` | Sub-groups take turns. | First in, first out |
| `weighted` | At random, in proportion to `schedulingWeight` | At random, in proportion to `query_priority`. With equal priorities, this is **not** first in, first out. |
| `weighted_fair` | Compares each sub-group's running queries with its weighted share, and picks the one furthest below its share | Highest `query_priority` first |
| `query_priority` | By the highest-priority query waiting directly in each sub-group | Highest `query_priority` first |

`query_priority` is a session property. Its default is `1`, it must be greater than zero, and higher numbers come first. Users can set it themselves unless access control prevents that. Otherwise, the `weighted` and `query_priority` policies let users move themselves ahead.

> [!warning] Policy settings to check before you use them
> - **Documented:** weights are used by `weighted` and `weighted_fair`, and the default policy is `fair`. **The official example still gives weights to the sub-groups of `adhoc`, which has no policy.** The code ignores those weights. If you add an explicit `fair` or `query_priority` policy to a parent like this, the rules are **rejected**, and the file manager stops Trino from starting. Set `weighted` or `weighted_fair` on the parent if you want to use weights. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).
> - **The documentation describes `softConcurrencyLimit` for all policies.** The code uses it to choose between sub-groups only when the parent uses `weighted`. Use `hardConcurrencyLimit` for a limit that must always apply.
> - Under `weighted` and `weighted_fair`, give **every** sub-group in a parent a weight, or none of them. Trino rejects a mix.
> - Every sub-group below a `query_priority` parent must use that policy too. Leave the sub-groups' `schedulingPolicy` out and they inherit it. If you set a different policy, startup doesn't catch it. The first query sent to that group fails.
> - Avoid deep trees under `query_priority`. The 484 code only looks at queries waiting directly in a sub-group. If that sub-group has its own sub-groups, its priority counts as `0`.

### CPU and scan quotas

A quota works like a bucket. Running queries add to the group's recorded usage. Each second, Trino subtracts some of it. Usage never goes below zero.

`Usage removed per second = hard limit / quota period in seconds`

- **At or above the hard limit,** no new query starts in that group or any group below it.
- **Between the soft and hard CPU limits,** the concurrency limit is reduced in steps. It always drops by at least one, unless that would take it below one, because at least one query may run.
- **A query that is already running can go far past the limit.** The whole group then waits until enough usage has been removed.
- **This is not a fixed clock window.** Usage does not reset to zero every hour.
- Usage is kept in the coordinator's memory. A restart clears it.

The documentation says the soft limit reduces the maximum number of running queries. The exact formula comes from the code and is shown in [Example 3](#example-3-cpu-quota-arithmetic).

## Selectors

A **selector** is a rule that sends a query to a group. All the conditions in a selector must match. Leaving out a condition means it matches anything.

| Field | How it matches |
|---|---|
| `user` | Java regular expression against the current session user. |
| `originalUser` | Java regular expression against the user before a session user change, for example through `SET SESSION AUTHORIZATION`. |
| `authenticatedUser` | Java regular expression against the user that logged in. If there is none, the value is an empty string. |
| `userGroup` | Java regular expression. At least one of the user's groups must match. You need a group provider for this: [[12 - Authentication and TLS]]. These are people groups, **not** resource groups. |
| `source` | Java regular expression against the source sent by the client. If there is none, the value is an empty string. |
| `queryText` | Java regular expression against the submitted SQL text. |
| `queryType` | One exact type from the list below. Upper or lower case both work. It isn't a regular expression. |
| `clientTags` | A list. The query must have **all** of these tags, and may have more. Tags are case-sensitive. |
| `selectorResourceEstimate` | Accepted by the code but not listed on the resource groups page. It matches client **estimates** of `executionTime`, `cpuTime` and `peakMemory`, each with an optional `min` (inclusive) and `max` (exclusive). If a limit is set and the client didn't send that estimate, the selector doesn't match. These are claims from the client, not measurements. |
| `group` | Required. The full path of the target group, with dots between levels. |

### Matching rules that cause mistakes

- **Regular expressions match the whole value.** `airflow` doesn't match `airflow-prod`. Use `airflow.*`. Likewise, `etl` in `queryText` doesn't find `etl` inside a longer statement.
- **Regular expressions are case-sensitive** unless you add a flag such as `(?i)`. In `queryText`, `.` doesn't match a line break unless you add `(?s)`. For example, `(?is).*orders.*` matches `ORDERS` in a multi-line query.
- **In JSON, write each backslash twice.** To match a literal dot, use `\\.`.
- **The order matters.** The first match wins, so put specific rules before general ones.
- **The target path must use the configured template.** If the group is named `${USER}`, write `global.interactive.${USER}`. `global.interactive.ana` is not a configured path.
- **`${USER}` is the current session user.** `${SOURCE}` becomes an empty string if the client doesn't send a source, so a group named only `${SOURCE}` fails with an empty-name error. A name such as `src-${SOURCE}` avoids this.
- **You can define your own variables** with named groups, such as `(?<tool>.*)`, in `user`, `originalUser`, `authenticatedUser`, `source` and `queryText`. You can't use them in `userGroup`. A name can only be defined once in each selector. If the group is optional and doesn't capture anything, its variable is missing, and the query fails.
- **Don't put personal data or passwords in a source or tag.** The source appears in query metadata such as `system.runtime.queries`.

> [!danger] A selector must point to a leaf group
> A **leaf group** has no active sub-groups. At startup, Trino checks only that the target group **exists**. It doesn't check that it's a leaf.
>
> Sub-groups are created when a query first needs them. Suppose one selector points to `global` and another points to `global.interactive.${USER}`:
>
> 1. Queries sent to `global` can run until the first sub-group is created.
> 2. After that, they fail with `INVALID_RESOURCE_GROUP` and a message that the group is not a leaf group.
> 3. If queries are already **queued** directly in `global`, Trino can't create the sub-group. The queries that need it fail instead.
>
> Check every target path by hand. A quick test on a newly started coordinator can miss this problem.

### Query types

| Type | What it includes |
|---|---|
| `SELECT` | Queries that read data |
| `EXPLAIN` | `EXPLAIN`, but **not** `EXPLAIN ANALYZE`, which gets the type of the statement inside it |
| `DESCRIBE` | `DESCRIBE`, `SHOW` statements, `DESCRIBE INPUT` and `DESCRIBE OUTPUT` |
| `INSERT` | `INSERT`, `CREATE TABLE AS` and `REFRESH MATERIALIZED VIEW` |
| `UPDATE`, `DELETE`, `MERGE` | The statement with the same name |
| `ANALYZE` | Collecting table statistics |
| `ALTER_TABLE_EXECUTE` | Table procedures run with `ALTER TABLE EXECUTE`, such as file compaction. The code also uses this type for materialized view procedures. |
| `DATA_DEFINITION` | Most other statements that change objects, permissions, sessions or transactions. It includes `CREATE`, `DROP`, `GRANT`, `SET SESSION`, `USE`, `PREPARE`, `START TRANSACTION` and **all `CALL` statements**. |

For a prepared statement, the type comes from the prepared SQL when the client runs `EXECUTE`. However, `queryText` is matched against the text that was submitted, which may only contain the `EXECUTE` command. Prefer `queryType`, users, sources or tags over `queryText`.

**Keep a way to stop queries.** **Documented:** send `system.runtime.kill_query()` to a group by its `DATA_DEFINITION` type, so that it doesn't wait behind the query you want to stop. **Rule of thumb:** make this group a separate **root** group. A sub-group would still have to wait if its parent were over a memory or CPU limit. Test it while the other root group is full. Because `CALL` has this type too, keep the limit small and check which connector procedures your users can call.

### Sources and client tags

| Client | Source | Tags |
|---|---|---|
| Trino CLI (command-line interface) | `--source` | `--client-tags` |
| JDBC (Java Database Connectivity) driver | `source` | `clientTags` |
| HTTP client | `X-Trino-Source` header | `X-Trino-Client-Tags` header |

Separate several tags with commas, for example `etl,critical`. Trino removes spaces around each tag.

> [!warning] Sources and tags are not proof of identity
> The client chooses these values. Anyone can send `--source airflow`. If a selector gives access to extra capacity, also match `authenticatedUser`, `user` or `userGroup`. `user` is only reliable if you also control impersonation (running as another user), as described in [[13 - Authorization, Secrets and AWS Permissions]]. Use sources and tags to separate trusted workloads.

## The database manager

The database manager stores groups, selectors and quota periods in tables. It creates or updates those tables at startup.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `resource-groups.refresh-interval` | `1s` | **Rule of thumb:** increase it if the repeated reads put measurable load on the database. Measure how long a rule change takes to apply. | Changes take longer to apply. |
| `resource-groups.max-refresh-interval` | `1h` | **Rule of thumb:** set it longer than your longest planned database outage. Test an outage outside production. | After refreshes have failed for longer than this, **all new queries fail** with `CONFIGURATION_UNAVAILABLE`. A longer value allows old rules to stay in use for longer. |
| `resource-groups.exact-match-selector-enabled` | `false` | **Documented:** use it to add a table of exact source names, checked before the normal selectors. | It adds a database lookup for queries that have a source. If that lookup fails, Trino uses the normal selectors, so a query can go to a different group. |
| `resource-groups.db-migrations-enabled` | `true` | **Rule of thumb:** turn it off only if another process manages the tables, because Trino needs the right table structure. Test upgrades on a copy of the database. It isn't listed on the resource groups page. | Missing changes to the tables can stop the rules from loading. |

Four differences from the file manager:

- **Higher `priority` comes first.** Give each selector a different priority. The order of equal values isn't something you should rely on.
- **Each group's `environment` must match `node.environment`.** In the code, a database `NULL` (no value) matches every environment. Blue and green clusters with different environment names need rows for both.
- **A bad change doesn't show up as a startup error.** The refresh fails, the coordinator logs `Error loading configuration from db`, and the last good rules stay in use until the time limit above. Set an alert for this log message.
- **A coordinator that starts with rules it can't load can't accept queries.** An outage or an invalid change that did not affect running coordinators can therefore stop a restarted one.

> [!warning] The official database example can stop new queries
> The example on the 484 resource groups page uses `hard_physical_data_scan_limit` but adds only a `cpu_quota_period` row. The page calls `physicalDataScanQuotaPeriod` optional, but the code requires a `physical_data_scan_quota_period` row when you use a scan limit. Without it, the rules don't load, so a newly started coordinator can't accept queries. Add that row to `resource_groups_global_properties` first. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

## Query limits

These limits end a query instead of making it wait. Trino checks them about once a second, so a query can go slightly past a limit before it ends.

| Property | Default | Session property | Can a session raise it? | When to change it | Risk |
|---|---|---|---|---|---|
| `query.max-execution-time` | `100d` | `query_max_execution_time` | **Yes** | **Rule of thumb:** limit runaway queries by workload, because normal run times differ. Start above the slowest successful run and review the queries that would be stopped. | Can stop valid long jobs. Doesn't include queueing, analysis or planning. |
| `query.max-run-time` | `100d` | `query_max_run_time` | **Yes** | **Rule of thumb:** use it when the result is no longer useful after a certain time. Compare it with total time, **including the queue**. | A query can be stopped without ever having started. |
| `query.max-planning-time` | `10m` | `query_max_planning_time` | **Yes** | **Rule of thumb:** lower it if long planning ties up the coordinator. First compare it with normal planning times. | Can stop complex queries. **Documented:** some planning work may not stop immediately. |
| `query.max-cpu-time` | `1000000000d` | `query_max_cpu_time` | No. The lower limit applies. | **Rule of thumb:** set it as a safety limit based on past CPU use, because run time depends on how busy the cluster is. Test it against your largest valid jobs. | Can stop valid large jobs. |
| `query.max-scan-physical-bytes` | No limit | `query_max_scan_physical_bytes` | No, if the server limit is set. | **Rule of thumb:** use it to catch missing partition filters. Compare it with the physical input of normal queries. | Trino has already read the data by the time it stops the query. |
| `query.max-write-physical-size` | No limit | `query_max_write_physical_size` | No, if the server limit is set. | **Rule of thumb:** use it to limit unexpectedly large writes. Test how the connector cleans up after a failed write. | Can stop valid backfills. |
| `query.max-output-data-size` | No limit | None | No | **Rule of thumb:** use it to protect the coordinator and clients from very large results. Compare it with the output size of valid exports. | Can stop valid exports. |
| `query.max-stage-count` | `150` | `query_max_stage_count` (hidden) | **Yes**, through a hidden session property. Don't use it as a routine override. | **Rule of thumb:** simplify the query before raising it, because each stage adds coordination work. Compare stage and task counts with a test run. | **Documented:** a high value can make the cluster unstable and cause unrelated queries to fail. |

> [!danger] Time limits are only defaults
> For the three time limits, Trino uses only the session value. The server setting provides its **default**, not its maximum. A user who may set `query_max_execution_time` can raise it above the server value.
>
> If a time limit must be enforced, use access control to stop users from changing that session property: [[13 - Authorization, Secrets and AWS Permissions]]. Set `query.max-cpu-time` as well, because a session can lower that limit but can't raise it.

Memory limits and the low-memory killer (which ends queries when workers run out of memory) are in [[02 - Memory, the JVM and Spill]].

## Session property managers

A **session property** changes how one session's queries run. A **session property manager** sets defaults for matching queries. You can use a file or a database. This section covers the file manager:

```properties
session-property-config.configuration-manager=file
session-property-manager.config-file=/etc/trino/session-property-config.json
```

Rules can match `user`, `source`, `queryType`, `clientTags` and `group`. The first two and `group` are Java regular expressions that must match the whole value. Here, `group` is the full, expanded **resource group** name, such as `global.interactive.ana@example.com`. The required `sessionProperties` field contains the settings. Their values must be strings, even for numbers.

| | Resource group selectors | Session property rules |
|---|---|---|
| **Which rules apply?** | Only the first match | **All** matches |
| **If they conflict** | Later rules aren't checked. | The later rule wins. |
| **Can a user override the result?** | They may be able to change the input, such as a tag. | **Yes.** A value set by the user wins, unless access control rejects it. |
| **If nothing matches** | The query is rejected. | No defaults are added. |

The order is: choose the resource group, apply the session defaults, then submit the query to the group. This has two useful results:

- A session rule can match the chosen resource group.
- A session rule can set `query_priority` for the group's queue. It doesn't change which group was chosen.

The file manager rejects unknown fields at startup, but it doesn't check whether each session property exists. A misspelled property can therefore make matching queries fail later. To set a catalog property, use `catalog_name.property_name`. The catalog must exist. Test each rule with a real query. **Documented:** `queryType` here can be `DATA_DEFINITION`, `DELETE`, `DESCRIBE`, `EXPLAIN`, `INSERT` or `SELECT`. The code accepts more types. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

## Changing the rules on EKS

EKS (Elastic Kubernetes Service) is AWS's managed Kubernetes service. Trino chart 1.45.0 has a setting for each manager:

| Helm value | With `type: configmap` | With `type: properties` |
|---|---|---|
| `resourceGroups` | Puts `resourceGroupsConfig` in a ConfigMap (a Kubernetes object for configuration), mounted at `/etc/trino/resource-groups/resource-groups.json` by default | Writes `properties` to `resource-groups.properties`. Use it for the database manager. |
| `sessionProperties` | Writes `sessionPropertiesConfig` to `/etc/trino/session-property-config.json` by default | Writes `properties` to `session-property-config.properties` |

Both JSON settings are copied without Helm template processing, so `${USER}` is kept as it is.

> [!danger] A Helm rule change restarts the coordinator
> The chart adds a checksum (a short value calculated from content) of the coordinator's ConfigMap template to its pod. With either JSON option, a rule change also changes that checksum, so Kubernetes replaces the coordinator pod. Running queries fail, and the CPU and scan usage recorded for quotas is lost.
>
> If you edit the ConfigMap directly, the checksum doesn't change and Trino doesn't reload the rules. Plan for a restart, switch traffic to another cluster first, or use the database manager. A rule change in its tables doesn't restart the pod, but a change to its Helm settings does.

Don't put a database password directly in the `properties` value, because the chart writes it to a ConfigMap. Use an environment variable from a Kubernetes Secret and refer to it as `${ENV:VARIABLE_NAME}`. Secret handling is covered in [[13 - Authorization, Secrets and AWS Permissions]], and the rest of the chart is covered in [[04 - Deploying Trino on EKS]].

## When one cluster is not enough

Start with resource groups. Add a cluster when you need something that they can't provide:

| Sign | Why a second cluster helps | Check first |
|---|---|---|
| Large jobs still slow down dashboards after you limit concurrency | Separate workers provide real CPU, memory and network isolation. | Slow scans, data skew or a source that both clusters would still share |
| The coordinator is overloaded by planning, scheduling or many clients | Each cluster has its own coordinator. | A large coordinator, too many small files or very complex queries |
| Batch jobs need `TASK` retries, but interactive queries need low latency | Each cluster can have its own retry policy and exchange storage. | Connector support in [[05 - Scaling, Upgrades and Fault Tolerance]] |
| Workloads need different memory-to-CPU ratios, Spot use or local disks | Each cluster can use different nodes. | Sizing in [[03 - Hardware and Sizing on AWS]] |
| Teams need different catalogs, security rules or upgrade times | The clusters can have different configurations. | Whether access control alone is enough |
| You can't accept one coordinator as a single point of failure | New queries can go to another cluster. Running queries on the failed cluster are still lost. | Whether a short restart is acceptable |

Separate clusters have costs:

- **Idle capacity isn't shared.** Two clusters may need more workers in total than one.
- **Resource group limits and quotas apply to each cluster.** Two clusters with a limit of 20 allow 40 queries in total. The database manager shares the **rules**, not the usage.
- **Load on sources and metadata services can double.** Check database connections, metastore limits and S3 request rates: [[08 - Object Storage, File Formats and Caching]] and [[10 - Relational and Warehouse Connectors]].
- **Caches are separate.** A new cluster starts with empty caches.
- **Both clusters can write to the same tables.** Whether this is safe depends on the table format and its catalog: [[09 - Table Formats]].
- **You have more to run:** certificates, alerts, upgrades, configuration and possibly a Gateway database.

### Interactive and batch clusters

| | Interactive | Batch |
|---|---|---|
| **Goal** | Low and predictable response time | Finish the work reliably and at low cost |
| **Retry policy** | Often `NONE` | Consider `TASK` for long jobs if the connectors support it. |
| **Concurrency** | Higher, with smaller queries and limits per user | Lower, with large queries |
| **Queue** | Short, so users don't wait for a result they no longer need | Longer, but still useful for the job's deadline |
| **Time limits** | Short | Based on each job's deadline |
| **Capacity** | Keep enough workers ready for normal demand. | Can scale with the schedule. Consider Spot when retries make interruptions acceptable. |
| **Scaling risk** | New workers may arrive too late for short queries. | Scale-in can interrupt work without a suitable drain or retry plan. |

These are **Rules of thumb**, because the two workloads fail in different ways: users notice delays, while batch jobs lose work. Test each type of workload alone and together. Compare p95 latency (95% of queries finish at or below this time), failures and cost per completed job. Split them only if the results improve. [[05 - Scaling, Upgrades and Fault Tolerance]] covers retries, Spot and scaling.

## Trino Gateway 22

**Trino Gateway** is a separate proxy (a server that forwards requests) and load balancer for Trino clusters. Clients connect to one address. The Gateway needs a MySQL, PostgreSQL or Oracle database for its cluster list and query history. In the Gateway, a **backend** is a Trino cluster.

```mermaid
flowchart LR
  client["Client"] --> lb["Load balancer"]
  lb --> gw["Trino Gateway replicas"]
  gw <--> db[("Gateway database")]
  gw -->|"routing group: interactive"| i1["Interactive cluster blue"]
  gw -->|"routing group: interactive"| i2["Interactive cluster green"]
  gw -->|"routing group: batch"| b1["Batch cluster"]
```

A **routing group** is a named set of backends. It has no connection to a resource group: the Gateway first picks a **cluster**, then that cluster picks a **resource group**.

### How a request is routed

1. **Requests for a known query go back to its cluster.** The Gateway saves the query ID and its backend after it submits a query. It keeps them in memory and, by default, in the database. Result requests therefore work across replicas. This also works when a backend is inactive, as long as it's still running and the mapping is known.
2. **A new query gets a routing group.** It comes from a rule, an external service or the `X-Trino-Routing-Group` header.
3. **If none is chosen, the default routing group is used.** It's `adhoc` unless you change `routing.defaultRoutingGroup`.
4. **The Gateway finds the active and `HEALTHY` backends** in the group.
5. **It picks one.** **Documented:** the default router chooses at random. The routing logic page says "adaptive or round-robin" (taking turns) instead. This file follows the more specific router and operation pages. The Gateway 22 code also chooses at random.
6. **If the group has no suitable backend, the Gateway tries the default group.** If that group has none either, the request fails with `Number of active backends found zero`.

> [!danger] Fallback can send batch jobs to the interactive cluster
> Fallback to the default group is silent and can't be turned off with a Gateway 22 setting. If `batch` has no healthy backend and the default is `interactive`, batch queries go to the interactive cluster. The query history still shows the **requested** group, so look at the backend too.
>
> Protect every cluster with its own resource groups, including limits for traffic it doesn't normally get. Choose the default group as a deliberate overflow destination. If batch jobs must never go there, add a selector for trusted batch users to a group with `hardConcurrencyLimit` and `maxQueued` both set to `0`. Their queries are then rejected with `QUERY_QUEUE_FULL`. Test this before you rely on it.

#### What is not kept on one cluster

- **Transactions that use several statements.** Gateway 22 has no routing based on transaction ID. If a routing group has several backends, a later statement can reach a coordinator that doesn't know the transaction and fail with `UNKNOWN_TRANSACTION`. Use one active backend for these clients. Changing which backend is active can still break an open transaction.
- **OAuth 2.0 logins, by default.** OAuth 2.0 is a standard for giving an application access after a separate login. A login needs several requests to the same coordinator. **Documented:** with more than one backend, cookie routing can keep the browser's `/oauth2` requests on one cluster. **By itself, it doesn't fix CLI and JDBC logins**, because their polling requests don't carry cookies. Set `routing.oauth2RoutingEnabled: true`, which is off by default, to send every part of the login to the coordinator that started it. [[12 - Authentication and TLS]] has the details. The Gateway documentation also warns that HTTP request logs can contain login IDs, which could let someone take over a login in progress. Restrict access to these logs, or turn them off.
- **A query after the Gateway has lost its mapping.** This can happen if query history is off, its record has expired, or a backend is removed too early. The Gateway tries to find the query on other backends. The 22 code checks only replies that have already arrived, without waiting for the rest. It can then choose the first active backend in the default group, which may be the wrong cluster. Don't rely on this search.

### Routing methods

| Method | Use it when | What to know |
|---|---|---|
| **Header** (default) | Clients can set `X-Trino-Routing-Group`. | The client chooses the group. This is not a security control. |
| **Rules file** | You can use headers, the user or the SQL to choose a group. | When rules are on, the Gateway **doesn't use the routing header by itself**. A rule must read it. |
| **External service** | Rules need data from another system. | The service receives request headers except those in `excludeHeaders`. Exclude `Authorization` and any other credentials it doesn't need. **Documented:** if its answer contains `errors`, the query goes to the default group. The code can use the group in the answer instead. If the call fails, the Gateway uses the routing header. |

With `requestAnalyzerConfig.analyzeRequest: true`, rules can also use the user and parsed SQL. This adds work for each request. The Gateway only reads the SQL's structure: **it doesn't look inside views**, so don't use table-based routing as access control. If parsing fails, the Gateway uses empty query properties, so plan for that case.

### Routing rules

A rules file can contain several YAML (a text format for configuration) documents, separated by `---`. Conditions and actions use MVEL (MVFLEX Expression Language, which looks similar to Java).

- **Every matching rule runs.** If several set `routingGroup`, the **last one wins**. This is the opposite of Trino's selectors, where the first match wins.
- **Lower `priority` numbers run first.** Put general rules at low numbers and specific rules at high ones, so that the specific rules win.
- **Documented: a missing `priority` is `INT_MAX`,** the largest possible integer, so that rule runs last. Always set it anyway, as the warning below explains.
- **`contains` looks for part of a string.** The condition `contains "etl"` also matches the tag `not-etl`. Use distinct tags such as `route=batch`. Even then, `route=batch-test` also matches.
- **By default, the file is read again after one minute** (`rulesRefreshPeriod`). The reload happens when a request needs the rules.

> [!warning] A missing priority can send queries to the wrong cluster
> The Gateway 22 code uses **`0`** when `priority` is missing. The rule can then run first and be replaced by later rules, so queries can go to another cluster. Give every rule its own priority. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

**Documented:** if the rules file can't be parsed, the Gateway logs an error and uses the routing header.

> [!danger] An invalid rules file can fail requests
> Don't depend on that fallback. In the Gateway 22 code, the file is first read when a request needs it, **after** the code that handles the fallback. If it can't be read or parsed, that request fails. An error while a condition or action runs isn't handled by the fallback either. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).
>
> Check the YAML, run the rules on a non-production Gateway and send real test requests before each change. A passing readiness check does **not** show that the rules work.

> [!warning] Don't mount the rules file with subPath
> The Gateway's Helm instructions use `subPath` (mounting one file or folder from a volume) and say that Kubernetes updates the file. The Kubernetes documentation says that a ConfigMap mounted with `subPath` **doesn't receive updates**. Mount the whole directory instead, as in [Example 5](#example-5-gateway-values-and-routing-rules). Kubernetes updates the files after a delay, and then the Gateway must reload them. The two delays add up, and replicas can use different rules for a short time. The same Gateway example also writes `items` as a map, but Kubernetes needs a list of `key` and `path` pairs, so its version can be rejected. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).

### Health checks

The Gateway checks each backend's health separately from its **active** setting. Active means that an administrator allows new traffic. Healthy means that the latest check passed. A backend needs both to receive new queries.

| Status | Gets new queries? | Meaning |
|---|---|---|
| `HEALTHY` | Yes, if active | The latest check passed. |
| `PENDING` | No | It was just added, changed or activated, or the coordinator is starting. |
| `UNHEALTHY` | No | **Documented:** the latest check failed. |
| `UNKNOWN` | No | **Documented:** the status couldn't be determined, or the backend is inactive. The code can also show this after a failed `JDBC` or `UI_API` check. |

| Monitor | What it checks | Limits |
|---|---|---|
| `INFO_API` (default) | `/v1/info` responds and the coordinator is no longer starting. | It doesn't check for workers, catalogs or query execution. A coordinator with no workers can still be `HEALTHY`. |
| `METRICS` | OpenMetrics values (a standard text format for metrics) | It can check limits such as a minimum number of active nodes. **Don't use its default settings with Trino 484**: see below. |
| `JDBC` | Runs a query on `system.runtime.queries` | It tests more of the query path, but **uses Trino's resource groups**. A full group can make the check fail, so send its user to a small, separate root group. |
| `JMX` | Trino's JMX endpoint | Needs the access described in the Gateway documentation. **It also fails with Trino 484**: see below. |
| `UI_API` | Trino's Web UI statistics | **Documented:** older method that may be deprecated, only for Web UI form login. |
| `NOOP` | Nothing | **Documented:** turns health checks off. Don't use it as a production health check. |

**Documented:** by default, the `METRICS` monitor requires `trino_metadata_name_DiscoveryNodeManager_ActiveNodeCount` to be at least `1`. The documentation says this means at least one active worker. This is the documented setting:

```yaml
clusterStatsConfiguration:
  monitorType: METRICS
monitor:
  metricMinimumValues:
    trino_metadata_name_DiscoveryNodeManager_ActiveNodeCount: 1
```

This goes under `config` in the Helm values. You also need a `backendState` user with access to the metrics. If you set this map yourself, it replaces the whole default map. Read the warning below before you use this check with Trino 484.

> [!danger] The documented METRICS default and the JMX monitor fail with Trino 484
> Trino 484 doesn't have the `DiscoveryNodeManager` class. It exports `CoordinatorNodeManager` in the package `io.trino.node` instead. If any required metric is missing, the Gateway marks the backend as `UNHEALTHY`. The `JMX` monitor always asks for `trino.metadata:name=DiscoveryNodeManager`. Gateway 22 has no setting to change that name, so don't use `JMX` with Trino 484. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484).
>
> **Possible override, from the code and not checked on a live cluster:** the closest match is `trino_node_name_CoordinatorNodeManager_ActiveNodeCount`. It counts all active nodes, **including coordinators**, so a cluster with no workers can pass a minimum of `1`. `trino_node_name_CoordinatorNodeManager_ActiveWorkerCount` leaves coordinators out. Both names assume Trino's default JMX names. Check `/metrics`, then test the override and your real minimum on a test backend. The default names for running and queued queries still match Trino 484. [[14 - Monitoring and Troubleshooting]] covers these metrics.

**Each Gateway replica has its own health status, and by default checks every minute.** This has several effects:

- After a cluster fails, new queries can still go there until each replica's next check finishes.
- A newly activated backend is `PENDING` **on the replica that handled the request**. It gets no new queries from that replica until a check passes. Other replicas keep their own status until their next check.
- The default `INFO_API` check can't see a cluster with a broken catalog or no workers.
- A ready Gateway has only finished its first round of checks. `/trino-gateway/readyz` can return `200` even if **every** backend is unhealthy. Set a separate alert for healthy backends in each routing group.

| Gateway setting | Default | When to change it | Risk |
|---|---|---|---|
| `monitor.taskDelay` | `1m` | **Rule of thumb:** try `10s` if a minute of failed new queries is too long, because it sets how often checks start. Test failures and check coordinator load. | More checks from every replica. A short problem can remove a backend sooner. |
| `monitor.retries` | `0` | **Rule of thumb:** try `1` if checks sometimes get HTTP `502`, `503` or `504`. For `INFO_API` and `METRICS`, other errors aren't retried. | It can take longer to detect a failure. |
| `routing.defaultRoutingGroup` | `adhoc` | **Rule of thumb:** set it to a real overflow group, because it's also used when another group has no healthy backend. Test this with a group whose backends are all inactive. | A missing or empty group leaves nowhere to send the query. A busy one can be overloaded. |
| `routingRules.rulesRefreshPeriod` | `1m` | **Rule of thumb:** lower it if rule changes must apply faster. Measure the full delay, including the ConfigMap update. | More file reads. Errors in the rules also take effect sooner. |
| `dataStore.queryHistoryHoursRetention` | `4` hours | **Rule of thumb:** set it longer than your longest query plus the drain time, because the history is also used to find a query's cluster. Test result requests through a second replica. | A larger database that keeps SQL text for longer. |
| `dataStore.queryHistoryEnabled` | `true` | **Rule of thumb:** keep it on, especially with several replicas, because they need a shared way to find queries. | If it's off, another replica may not find the right cluster. |
| `dataStore.queryHistoryMaxQueryTextLength` | No limit | **Documented:** set it to shorten the SQL text that is saved. | You can't see the full query in the history. Short SQL can still contain sensitive values. |
| `dataStore.maxPoolSize` | Off | **Documented:** `10` is a reasonable starting point for many deployments. This is per replica, so make sure the database can handle the total. | Too few connections can delay requests. Too many can overload the database. |
| `databaseCache.enabled` | `false` | **Rule of thumb:** turn it on if routing must survive short database outages. It caches the backend list, **not** query history. Test an outage. | Other replicas can use an old backend list, including after a backend is deactivated. |
| `databaseCache.refreshAfterWrite` | `5s` | **Rule of thumb:** keep the default, then test how long changes take on every replica. This is when an entry **may** be refreshed. The refresh runs in the background after a request. | A higher value can keep an old list in use for longer. |
| `databaseCache.expireAfterWrite` | `1h` | **Rule of thumb:** set it longer than the database outage you need to survive. | Once it expires, routing needs the database again. |
| `routing.asyncTimeout` | `2m` | **Rule of thumb:** keep the default unless you know that requests from the Gateway to Trino are being cut off. This is for one HTTP request, not the whole query. | Longer waits can hold resources when a backend has a problem. |
| `proxyResponseConfiguration.responseSize` | `32MB` | **Rule of thumb:** raise it only if a valid response is too large for this limit, because the code **cuts off** anything past the limit and the client can then get an incomplete response. Test several large responses at once. | The Gateway keeps each response in memory while forwarding it, so a higher value raises the risk of running out of memory. |

By default, a lost database connection can stop the Gateway from finding backends for new queries. The database cache helps with the backend list, but saving query history and finding unknown query IDs still need the database. Use a database that can handle failures, and test an outage with your exact settings.

### Choosing the least busy cluster

By default, the Gateway ignores load and chooses at random. To use load instead, add this router:

```yaml
modules:
  - io.trino.gateway.ha.module.QueryCountBasedRouterProvider
```

**Documented:** it uses running queries and queue lengths for each user to choose the least busy cluster for that user. In the code, it compares the user's queued queries, then all queued queries, then running queries. It uses numbers from the last health check, with local changes between checks. Replicas don't share those changes. It treats a small query and a huge query as the same, and doesn't compare cluster sizes.

The monitor must provide query counts. `INFO_API` doesn't. **Documented:** the installation page says `METRICS`, `JDBC` and `JMX` can provide counts. The router page lists `UI_API` and `JDBC`. This file follows the installation page, which describes each monitor. In the Gateway 22 code, `METRICS`, `JDBC` and `JMX` don't provide counts **per user**, so with them the choice isn't made for each user. Trino 484 also doesn't have the node information that `JMX` needs, as explained above. The router can read the user only from the `X-Trino-User` header. **Rule of thumb:** start with random routing for clusters of the same size. Change it only if the load is uneven, and compare queue time on each cluster before and after.

### Security and forwarded requests

- **Gateway login protects the Gateway's interface and API, not Trino queries.** The Gateway normally passes Trino requests through without checking the user. Keep authentication on every Trino cluster, and block direct access where needed. Gateway 22 can also convert a client certificate identity into a signed token (JWT). See the Gateway security documentation and [[12 - Authentication and TLS]].
- **Set up Gateway authentication and authorization before you make it available.** Its API can add, remove and turn off backends. Allow only administrators and automation to reach its admin paths, even inside your network.
- **On every Trino coordinator, set `http-server.process-forwarded=true`** when the Gateway passes requests through. The default is `false`. **Documented:** without this setting, Trino gives clients result addresses that bypass the Gateway. **Code behaviour:** with `false`, Trino returns HTTP 406 for any request with an `X-Forwarded-*` header, which the Gateway adds by default. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). This setting makes Trino trust forwarded headers, so only trusted proxies should be able to connect.
- **If a load balancer is in front of the Gateway,** also set `http-server.process-forwarded: true` in the Gateway's `serverConfig`. Make sure that clients can't bypass this load balancer.
- **Protect query history.** It stores SQL text, users and sources.
- **Check direct downloads.** If clients use the spooling protocol (where large results go through storage), they may need access to that storage as well. See [[01 - How Trino Works]].

### Running the Gateway on EKS

The Gateway chart puts everything under `config` in a Kubernetes Secret and mounts it as `config.yaml`. The Gateway documentation mentions `dataStoreSecret`, `backendStateSecret` and `authenticationSecret`, but **chart 1.22.0 doesn't have these values**. Don't rely on them. Use `envFrom` and references such as `${ENV:GATEWAY_DB_PASSWORD}` instead. See [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). Protect both Secrets, because `config` can contain other sensitive values.

| Chart value | Default | Suggestion |
|---|---|---|
| `replicaCount` | `1` | **Rule of thumb:** use at least two in different Availability Zones (separate AWS locations within a Region), because one replica is a single point of failure. Stop one during active queries to test this. The database must also be resilient. |
| `podDisruptionBudget` | `minAvailable: 1` | A pod disruption budget limits how many pods planned work can remove. **Documented by Kubernetes:** if the minimum is the same as the replica count, a node drain never completes. The chart's defaults have this problem: one replica and a minimum of one. Use two replicas with `minAvailable: 1`, then test a node drain. |
| `resources` | 2 CPUs and `4Gi` for both requests and limits | **Rule of thumb:** use these only to start, because needs depend on request rate, response size and SQL parsing. Run a load test that includes large responses. A higher value can waste capacity, while a lower value can cause delays or restarts. |
| `topologySpreadConstraints` | Empty | **Rule of thumb:** spread replicas across zones so that one zone failure doesn't stop all of them. Check where the pods are running. Strict rules can leave pods unscheduled. |
| `terminationGracePeriodSeconds` | `30` | This is how long Kubernetes gives the pod to stop. **Rule of thumb:** compare it with load balancer deregistration time and your longest open request. Test a rolling update. Too short can cut off requests, while too long slows down updates. |
| `serviceMonitor.enabled` | `false` | Turn it on if you use Prometheus Operator, which manages Prometheus monitoring. Set labels that match your setup. |

## Blue-green upgrades

In a **blue-green upgrade**, you start a new cluster (green), move new queries to it, and keep the old cluster (blue) until its queries finish. The two clusters must be **separate**. A Trino cluster can't mix versions, as explained in [[01 - How Trino Works]].

```mermaid
sequenceDiagram
  participant O as Operator
  participant G as Gateway replicas
  participant B as Blue cluster
  participant N as Green cluster
  O->>N: Deploy and test directly
  O->>G: Add green as inactive
  O->>G: Activate green
  G->>N: Check health from every replica
  Note over G: New queries are split between blue and green
  O->>G: Deactivate blue
  G->>N: Send new queries
  G->>B: Send requests for existing blue queries
  O->>B: Wait until its queries have finished
  Note over O,B: Keep blue ready for rollback
```

### Before you start

- Check Trino's release notes between the two versions. Also check the support requirements for every connector and client.
- Give green its own release name, Service, discovery address and fault-tolerant exchange storage path. Check that both clusters can safely use the same **data** tables.
- If you use the database resource group manager, check the rows for green's `node.environment`.
- Make sure there's enough node, IP address, database connection and metastore capacity to run both clusters. Two full-size clusters can need about twice the worker capacity.
- Set the query history retention longer than your longest query plus the drain time.
- Find clients that use transactions or keep old connection settings. Plan OAuth logins too.

### Switch traffic

1. **Deploy green and test it directly.** Check node versions, catalogs, security, writes to test tables and important queries. Compare results and performance.
2. **Add green to the same routing group as blue, but leave it inactive.** Check its internal `proxyTo` address and its external address.
3. **Optional: test it through the Gateway.** Put green in a separate routing group, such as `interactive-test`. Add a rule for a trusted test user, activate green and wait until it's healthy. Remember that this group can also fall back to the default. Confirm **which backend** ran each test. Then deactivate green before you move it to blue's group. Updating an active backend also sets it to `PENDING` on the replica that handles the request.
4. **Activate green.** Check that it is `HEALTHY` on **every Gateway replica**. Checking the shared Gateway address may only show one of them.
5. **Compare blue and green.** With random routing and one healthy cluster of each color, each gets about half of new queries over time. This isn't an exact split, and Gateway 22 doesn't support percentages in its built-in routing. Make sure each cluster can handle that share.
6. **Deactivate blue, but don't delete it.** New queries stop going there on each replica once it sees the change. Requests for known blue queries continue to reach blue. If you use the database cache, allow time for every replica to refresh its backend list. Send test queries through every replica.
7. **Wait until blue is empty.** Connect **directly** to blue and check active queries with the SQL in [Debugging](#debugging). Clients must finish reading their results too. Check more than once, because a request that has already passed through the Gateway can still arrive.
8. **Keep blue available during the rollback period.** Then delete its Gateway entry and shut down the cluster. [[05 - Scaling, Upgrades and Fault Tolerance]] covers graceful shutdown.

```bash
# Examples only. Supply the Gateway's configured API authentication.
curl -X POST https://gateway.example.com/gateway/backend/activate/interactive-green
curl -X POST https://gateway.example.com/gateway/backend/deactivate/interactive-blue
```

### Roll back

1. Make sure blue is still running and its catalogs work.
2. Activate blue. Wait until **every Gateway replica** reports it as `HEALTHY`.
3. **Then** deactivate green. If you do this first, the group may have no healthy cluster, and its queries will go to the default group.
4. Let green's queries finish. Stop them only if the problem is serious enough to lose that work.
5. Check any data or tables that green changed. Routing back to blue doesn't undo those changes. Before the upgrade, check that blue can read any new table features you plan to use.

> [!warning] Blue-green doesn't move running queries
> If blue crashes or you shut it down, its running queries are lost unless their own retry configuration can recover them. The Gateway can't move them to green. It also can't protect a multi-statement transaction during the switch.

## Worked examples

> [!info] Illustrative examples
> These examples use made-up workloads. They are based on the Trino 484 resource group, selector and session property code, the `trino` chart 1.45.0 values, Gateway 22 code and the `trino-gateway` chart 1.22.0 values. Replace every size, name and limit with your own measured values. They haven't been run on a cluster.

### Example 1: Calculate concurrency limits

Assume there are 10 workers. Each one has 60 GB in its query memory pool, **after** heap headroom. [[02 - Memory, the JVM and Spill]] explains how to find this value. For each workload, the peak memory below is the 95th percentile of **total distributed memory per query**. This is the memory used across all workers.

| Item | Calculation | Result |
|---|---|---|
| Cluster pool | 10 workers × 60 GB | 600 GB |
| Target, leaving 10% spare | 600 GB × 0.90 | 540 GB |
| 36 interactive queries at 4 GB each | 36 × 4 GB | 144 GB |
| 8 batch queries at 45 GB each | 8 × 45 GB | 360 GB |
| Total if both are full | 144 GB + 360 GB | 504 GB |
| Below the target by | 540 GB − 504 GB | 36 GB |

This gives a first **test** limit of 36 interactive and 8 batch queries. The sum of two 95th percentiles is not a guaranteed maximum. Queries can be larger, and one worker can run out first because of skew. The calculation also ignores the two small groups in Example 2. Also check CPU, sources and the coordinator. If the CPU is already full with 25 interactive queries, 36 would make them slower.

Now set the root limit to 40. Both groups together can ask for 36 + 8 = 44 slots, so the root group sometimes has to choose which query starts next. If the root limit were 44 or more, concurrency alone would never make the weights matter.

Suppose both groups have queries that can start. The root uses `weighted_fair`, with a weight of 3 for interactive and 1 for batch. There are 33 interactive and 6 batch queries running. The code adds 1 to total use to avoid division by zero:

| Group | Use | Expected share | Use divided by expected share |
|---|---|---|---|
| Interactive | 33 / (33 + 6 + 1) = 0.825 | 3 / (3 + 1) = 0.75 | 0.825 / 0.75 = **1.10** |
| Batch | 6 / (33 + 6 + 1) = 0.150 | 1 / (3 + 1) = 0.25 | 0.150 / 0.25 = **0.60** |

Batch has the lower result, so its query starts next. The weights set a target for **running queries**, not CPU or memory. A 45 GB batch query counts the same as a 4 GB interactive query.

### Example 2: Resource groups and selectors

This file uses the limits above. `${USER}` creates a group for each interactive user. `control` and `monitoring` are root groups, so they don't have to wait for `global`. They still need coordinator capacity, and the monitoring query also needs a worker. A busy cluster can therefore delay them.

```json
{
  "rootGroups": [
    {
      "name": "control",
      "softMemoryLimit": "5%",
      "hardConcurrencyLimit": 5,
      "maxQueued": 50,
      "jmxExport": true
    },
    {
      "name": "monitoring",
      "softMemoryLimit": "5%",
      "hardConcurrencyLimit": 2,
      "maxQueued": 10,
      "jmxExport": true
    },
    {
      "name": "global",
      "softMemoryLimit": "90%",
      "hardConcurrencyLimit": 40,
      "maxQueued": 300,
      "schedulingPolicy": "weighted_fair",
      "jmxExport": true,
      "subGroups": [
        {
          "name": "interactive",
          "softMemoryLimit": "40%",
          "hardConcurrencyLimit": 36,
          "maxQueued": 150,
          "schedulingPolicy": "fair",
          "schedulingWeight": 3,
          "jmxExport": true,
          "subGroups": [
            {
              "name": "${USER}",
              "softMemoryLimit": "10%",
              "hardConcurrencyLimit": 5,
              "maxQueued": 20
            }
          ]
        },
        {
          "name": "batch",
          "softMemoryLimit": "70%",
          "hardConcurrencyLimit": 8,
          "maxQueued": 150,
          "schedulingPolicy": "fair",
          "schedulingWeight": 1,
          "jmxExport": true
        }
      ]
    }
  ],
  "selectors": [
    {
      "authenticatedUser": "gateway-monitor",
      "group": "monitoring"
    },
    {
      "queryType": "DATA_DEFINITION",
      "group": "control"
    },
    {
      "authenticatedUser": "svc-airflow",
      "source": "airflow.*",
      "clientTags": ["route=batch"],
      "group": "global.batch"
    },
    {
      "group": "global.interactive.${USER}"
    }
  ]
}
```

The per-user memory limit is 10% of the 600 GB pool, or 60 GB. It is only checked before another query starts, so one query can use more than that.

| Query | Where it goes | Why |
|---|---|---|
| `SELECT` by `gateway-monitor` | `monitoring` | The first selector matches. |
| `CALL system.runtime.kill_query(...)` by `ana` | `control` | `CALL` is `DATA_DEFINITION`. Permission to stop the query is checked separately. |
| `INSERT` by `svc-airflow`, source `airflow-prod`, tags `route=batch,daily` | `global.batch` | The user, source and required tag all match. An extra tag is allowed. |
| The same `INSERT`, but with no tag | `global.interactive.svc-airflow` | The batch selector doesn't match. The last one does. |
| `SELECT` by `ana`, who sends source `airflow-prod` and tag `route=batch` | `global.interactive.ana` | The user doesn't match, so copying the source and tag doesn't help. |
| `SELECT` by `ana@example.com`, with no source | `global.interactive.ana@example.com` | The catch-all matches. A dot that comes from a variable is allowed. |
| `EXPLAIN ANALYZE INSERT` by `ana` | `global.interactive.ana` | Its type is `INSERT`, not `EXPLAIN` or `DATA_DEFINITION`. |

`authenticatedUser` is trustworthy only if authentication is set up correctly. It's the username after Trino's user mapping, so check the real value. If `ana` already has five queries running, the sixth one waits. If `ana` also has 20 queries waiting, the next query that can't start fails with `QUERY_QUEUE_FULL`. It can fail earlier if a parent queue is full.

All four target paths are leaf groups. Every field, required quota period and scheduling rule was checked against the 484 documentation, and against the code where the documentation says nothing. The weights are on both sub-groups of a `weighted_fair` parent, and the per-user group has no weight under its `fair` parent.

### Example 3: CPU quota arithmetic

Assume the workers have 160 vCPUs in total. If all of them are busy for an hour, they use 160 CPU-hours. You want one group to use an average of about 25% over time, so you choose a hard limit of 40 CPU-hours and a soft limit of 30 CPU-hours. `cpuQuotaPeriod` is one hour, and `hardConcurrencyLimit` is 10. These are the settings for that group:

```json
{
  "name": "quota-example",
  "hardConcurrencyLimit": 10,
  "maxQueued": 100,
  "softCpuLimit": "30h",
  "hardCpuLimit": "40h"
}
```

The file also needs `"cpuQuotaPeriod": "1h"` at the top level. This is a partial example, not a full file.

**Quota removed each second:** 40 CPU-hours / 3600 seconds = 40 CPU-seconds per second. This is the same as 40 vCPUs being busy all the time.

**At 35 CPU-hours of recorded use:**

1. Penalty = (35 − 30) / (40 − 30) = 0.5
2. New limit = floor(10 × (1 − 0.5)) = **5** queries
3. If five or more queries are already running, they continue, but no new query starts yet.

**If running queries push usage to 60 CPU-hours:** when all work in the group stops, usage must fall from 60 to below 40. At 40 CPU-hours per hour, this takes (60 − 40) / 40 = 0.5 hours, or **just over 30 minutes**. New queries can't start during that time. If queries are still running, they add more usage, so the wait is longer. At first, usage is still above the soft limit, so only one query may run.

This long wait is why CPU quotas can surprise interactive users. The quota limits use over time, but it doesn't reserve those 40 vCPUs.

### Example 4: Session defaults and Trino Helm values

These rules work with the groups in Example 2:

```json
[
  {
    "group": "global\\..*",
    "sessionProperties": {
      "query_max_execution_time": "6h"
    }
  },
  {
    "group": "global\\.interactive\\..*",
    "sessionProperties": {
      "query_max_execution_time": "15m",
      "query_max_run_time": "30m",
      "query_max_scan_physical_bytes": "2TB"
    }
  }
]
```

- A **batch query** matches only the first rule. Its default execution limit is six hours.
- An **interactive query** matches both. The later rule changes its execution limit to 15 minutes and adds the other two limits.
- Its 30-minute run limit includes time in the queue. A query that waits for 25 minutes has only about five minutes left to plan and run, even though its execution limit is 15 minutes.
- If the user sets `query_max_execution_time=4h`, their value wins, unless access control stops it. They can also change the 2 TB scan default if there's no server limit. If there is, the lower value applies.

This shortened Helm example shows where the settings go. In a real configuration, use the **full JSON** from Example 2. The small configuration below is also valid on its own. It puts all queries in per-user groups.

```yaml
# helm-values
resourceGroups:
  type: configmap
  resourceGroupsConfig: |-
    {
      "rootGroups": [
        {
          "name": "global",
          "hardConcurrencyLimit": 40,
          "maxQueued": 300,
          "subGroups": [
            {
              "name": "${USER}",
              "hardConcurrencyLimit": 5,
              "maxQueued": 20
            }
          ]
        }
      ],
      "selectors": [
        {"group": "global.${USER}"}
      ]
    }
sessionProperties:
  type: configmap
  sessionPropertiesConfig: |-
    [
      {
        "group": "global\\..*",
        "sessionProperties": {
          "query_max_execution_time": "6h"
        }
      }
    ]
```

Applying either change with Helm restarts the coordinator.

### Example 5: Gateway values and routing rules

These values are for the separate **Gateway** chart, 1.22.0. They show the routing, database and availability settings, not a complete secure deployment. Add Gateway authentication and authorization, TLS (encrypted connections), network rules and monitoring. The Kubernetes Secret `trino-gateway-db` must provide `GATEWAY_DB_USER` and `GATEWAY_DB_PASSWORD`. The ConfigMap `trino-gateway-rules` must contain a key called `rules.yaml`.

```yaml
replicaCount: 2
envFrom:
  - secretRef:
      name: trino-gateway-db
config:
  serverConfig:
    node.environment: production
    http-server.http.enabled: true
    http-server.process-forwarded: true
  dataStore:
    jdbcUrl: jdbc:postgresql://gateway-db.example.com:5432/gateway
    user: ${ENV:GATEWAY_DB_USER}
    password: ${ENV:GATEWAY_DB_PASSWORD}
    driver: org.postgresql.Driver
    queryHistoryHoursRetention: 24
    queryHistoryMaxQueryTextLength: 10000
    maxPoolSize: 10
  routing:
    defaultRoutingGroup: interactive
  routingRules:
    rulesEngineEnabled: true
    rulesType: FILE
    rulesConfigPath: /etc/trino-gateway-rules/rules.yaml
  clusterStatsConfiguration:
    monitorType: INFO_API
  monitor:
    taskDelay: 10s
    retries: 1
volumes:
  - name: routing-rules
    configMap:
      name: trino-gateway-rules
volumeMounts:
  - name: routing-rules
    mountPath: /etc/trino-gateway-rules
    readOnly: true
podDisruptionBudget:
  minAvailable: 1
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        app.kubernetes.io/name: trino-gateway
```

With two replicas, the maximum number of pooled database connections is usually 2 × 10 = 20. During a rolling update, extra pods can add more. The chart's default 25% surge with two replicas allows up to one extra pod (2 × 0.25 = 0.5, rounded up to 1), so plan for at least 3 × 10 = **30** connections. Also allow for old pods that are still stopping, and for administration and other applications. The 24-hour retention works only if your longest query plus its drain time is shorter than that.

`rules.yaml` contains these rules:

```yaml
---
name: "airflow to batch"
description: "Send Airflow queries to batch"
priority: 10
condition: 'request.getHeader("X-Trino-Source") == "airflow"'
actions:
  - 'result.put("routingGroup", "batch")'
---
name: "explicit interactive"
description: "Let a specific tag override the source"
priority: 20
condition: 'request.getHeader("X-Trino-Client-Tags") contains "route=interactive"'
actions:
  - 'result.put("routingGroup", "interactive")'
```

| Source | Client tags | Rules that match | Requested group |
|---|---|---|---|
| `airflow` | None | Priority 10 | `batch` |
| `airflow` | `route=interactive` | Both. Priority 20 runs last. | `interactive` |
| `superset` | None | None | `interactive`, which is the default |
| `airflow-prod` | None | None. The first rule needs an exact match. | `interactive`, which is the default |

Clients control both of these headers. These rules choose a cluster, but they don't limit access to it. If no `batch` backend is healthy, its queries also go to `interactive`. The resource groups on that cluster must be able to handle this.

## Recommended starting points

| Area | Starting point | Type and reason |
|---|---|---|
| Resource groups | Create a few groups by workload, not one for every application. Add per-user groups only for interactive users. | **Rule of thumb:** a small tree is easier to understand and monitor. Test who waits when the cluster is busy. Too few groups can't separate important work, while too many can make limits hard to understand. |
| Selectors | Use trusted identities first, and then sources or tags. End with a catch-all that points to a limited leaf group. | **Documented:** the first match wins. The code rejects queries with no match. Using identity is a **Rule of thumb**, because clients choose their source and tags. Test every path, including unknown clients. |
| Concurrency | Calculate it from p95 memory, then lower it if CPU, the coordinator or a source is the real limit. | **Rule of thumb:** the lowest resource limit sets the safe maximum. Increase one workload at a time until latency or failures get worse. |
| Scheduling | Use `fair` first. Use `weighted_fair` when workloads need different shares of running queries. | **Rule of thumb:** `fair` is easier to understand, and `weighted_fair` accounts for queries already running. Test with both groups waiting and the parent full. Weights don't divide CPU or memory. |
| Queue size | Estimate `maxQueued = longest useful wait / time between query starts`. | **Rule of thumb:** if a query starts every 2 seconds and 60 seconds is the longest useful wait, start with 60 / 2 = 30. Query times vary, so use a load test. A large queue hides overload. A small one rejects short bursts. |
| `DATA_DEFINITION` | Use a small, separate root group. | **Documented:** send `kill_query()` to a group by type. The separate root group is a **Rule of thumb**, because it avoids a shared parent's limits. Test it while the main group is full. Other `CALL` statements can also use this group. |
| CPU and scan quotas | Leave them off until measurements show that you need them. | **Rule of thumb:** overuse can block a whole group for a long time. Test recovery after a large query goes over its limit. |
| Time limits | Set defaults by workload, then use access control if users must not change them. | Server values are only defaults in the code. Choosing limits by workload is a **Rule of thumb**. Review a normal week's query times before you stop any queries. |
| Number of clusters | Start with one if resource groups can protect the important work. Split only for a measured or required reason. | **Rule of thumb:** one cluster shares spare capacity and is simpler to run. Compare latency, failures and cost. Keeping one cluster also keeps one coordinator as a single point of failure. |
| Gateway health check | Start with `INFO_API`. Also run synthetic queries (regular test queries), and alert if they fail. | **Rule of thumb:** `INFO_API` has few dependencies, but can't test a query. The extra test finds worker and catalog problems. Make sure it doesn't overload the cluster. |
| Gateway capacity | Run two replicas in different zones with a resilient database. | **Rule of thumb:** this avoids depending on one pod. Test a pod, zone and database failure. It costs more and has more parts to run. |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `QUERY_REJECTED`: no matching resource group | No selector matched. | Add a final catch-all selector that points to a limited leaf group. Check for a partial regular expression and for a missing tag. |
| `QUERY_QUEUE_FULL` | The query can't start, and its group or a parent has a full queue. | Find which level is full. Reduce demand, fix slow queries or add capacity before you make the queue larger. Make clients wait longer between retries. |
| `INVALID_RESOURCE_GROUP`: not a leaf group, sometimes only after a restart or the first dynamic group | A selector points to a parent group. | Send it to a leaf group. Check all selectors, not just the one that failed. |
| A query fails because a sub-group can't be added while queries are queued | Queries are queued directly in the parent group. | Fix the selector that points to the parent. Stop or finish those queued queries. |
| The queue grows while workers are idle | A concurrency, memory or quota limit has been reached at some level, or slots are held by queries waiting for workers. | Check every parent, quota use and `WAITING_FOR_RESOURCES` queries. Then change the limit that is actually blocking queries. |
| Queries wait long after a group's large query ends | CPU or scan use is still above the quota. | Wait for the usage to fall. Adjust the limit or period, and add a limit for each query. A restart clears the usage, but also fails running queries. |
| Weights seem to do nothing | The parent isn't busy, or it uses the default `fair` policy. **Documented:** only `weighted` and `weighted_fair` use weights. | Set a policy on the **parent**. Test with queries waiting in both sub-groups. |
| Trino won't start after a rule change | Invalid JSON, an unknown field, a missing quota period, a missing group or an invalid policy or weight | Check the coordinator logs and fix the file. Test the complete file on a non-production cluster first. |
| Every query fails with `CONFIGURATION_UNAVAILABLE` | The database manager never loaded its rules, or refreshes have failed for too long. | Check database access, logs, quota rows and selectors. Fix the rules and confirm that a refresh succeeds. |
| A user's query runs past the server's time limit | The session set a higher limit. | Use access control to block that session property. Set a CPU limit as a backstop. |
| Batch queries run on the interactive cluster | The `batch` routing group has no active, healthy backend, or no rule matched. | Check the backend's status on every Gateway replica, the rules and the default group. Limit this traffic with resource groups on each cluster. |
| A routing header has no effect | The rules engine is on and no rule reads the header. | Add an explicit rule, or turn off the rules engine if you want to use only the header. |
| A Gateway rule with no priority is replaced by another rule | Code behaviour: a missing priority is `0` in Gateway 22, but the documentation says `INT_MAX`. | Set a different priority on every rule. Put specific rules last. |
| New queries through the Gateway fail after a rule change | Code behaviour: the rules file is missing or invalid, or an expression failed. The documented fallback to the routing header doesn't apply. | Restore the last working file. Check the logs, YAML and MVEL. Send a test query through every replica. |
| A rules ConfigMap was updated, but the Gateway still uses the old rules | It's mounted with `subPath`, or one of the two refreshes hasn't happened yet. | Mount the directory. Check the file in each pod, and wait for `rulesRefreshPeriod`. |
| Every Trino 484 backend becomes `UNHEALTHY` after you turn on `METRICS` or `JMX` | Trino 484 doesn't have the node information that these monitors use. The cause could also be access or the endpoint address. | For `METRICS`, check `/metrics` with the monitor's user, then set the correct metric name and minimum. For `JMX`, use another monitor. |
| A Gateway with the `JDBC` monitor loses healthy clusters when they are busy | Its check is waiting or was rejected by a resource group. | Put the monitor's user in a small, separate root group. Check coordinator and worker capacity too. |
| Result requests fail after a Gateway restart or through another replica | The query history is off, expired or unavailable. | Restore the database and history. Set the retention longer than your longest query, and test result requests across replicas. |
| Trino returns HTTP 406 to requests from the Gateway | Code behaviour: Trino rejects `X-Forwarded-*` headers when `http-server.process-forwarded` is `false`. | Set it to `true` on each coordinator, and restrict direct access. |
| Client result addresses bypass the Gateway | Trino isn't using the forwarded headers, or a proxy isn't passing them correctly. | Set `http-server.process-forwarded=true` on each coordinator. Check headers at every proxy and block untrusted access. |
| `UNKNOWN_TRANSACTION` behind the Gateway | The transaction's next statement went to another cluster. The transaction may also have expired. | Use one active backend for that client, and don't switch it during a transaction. Check the timeout too. |
| A Gateway node drain never finishes | `replicaCount: 1` is used with `minAvailable: 1`. | Run two healthy replicas. Check that the disruption budget allows one pod to be removed. |

## Debugging

### A query is queued or rejected

1. **Find the cluster.** If you use the Gateway, look up the query and check its **backend**, not only its requested routing group.
2. **Check its state and error.** On that cluster, use the Web UI or this query:

```sql
SELECT query_id, state, "user", source, resource_group_id,
       queued_time_ms, error_type, error_code
FROM system.runtime.queries
ORDER BY created DESC
LIMIT 50;
```

3. **Read the group path.** `resource_group_id` is an array, such as `['global', 'interactive', 'ana']`. If it isn't the expected group, go through the selectors in order using the real values. Remember that every condition must match, and the first matching selector wins. A query that was rejected because no selector matched has no group to show.
4. **See which groups have queries waiting.** This query shows use at the final group, not in each parent:

```sql
SELECT resource_group_id, state, count(*) AS queries,
       max(queued_time_ms) AS longest_queue_ms
FROM system.runtime.queries
WHERE state NOT IN ('FINISHED', 'FAILED')
GROUP BY resource_group_id, state
ORDER BY queries DESC;
```

5. **Check each parent.** An authorized administrator can request `/v1/resourceGroupState/global/interactive` on the coordinator. The address uses `/` between levels. URL-encode any special characters in a name. The endpoint needs permission to read management information, and returns `404` if no query has created that group yet. Compare running and queued queries, memory, CPU and scan use with each limit.
6. **Check metrics over time.** With `jmxExport: true`, look at `RunningQueries`, `QueuedQueries`, `WaitingQueuedQueries`, `MemoryUsageBytes`, `CpuUsageMillis` and `PhysicalInputDataUsageBytes`. These are the JMX attribute names for each resource group. Here, `RunningQueries` is that group's value, not the cluster's `QueryManager` metric, which the documentation defines as queries that are executing or queued. Check the exact exported names in your system. [[14 - Monitoring and Troubleshooting]] covers metrics and query history.
7. **Find the real limit** before you increase it. Check worker CPU and memory, coordinator load and the source. If they are already busy, more concurrency usually makes queries slower.

`system.runtime.queries` contains only recent queries, and what a user can see depends on access control. The query used for debugging can appear in its own results. If queues are full, it may also have to wait, so test an administrator's access path before an incident.

### A query goes to the wrong cluster

1. Find its requested group and **actual backend** in the Gateway's query history.
2. Check whether the routing group has a backend that is both active and `HEALTHY`. If it doesn't, the Gateway uses the default group.
3. Go through **all** the rules from the lowest priority to the highest. Every match runs, and the last value wins. Check the exact headers, including whether a proxy changes them.
4. Check the file in every Gateway pod and look for errors in the logs. Don't copy passwords or tokens from headers or logs into a ticket.
5. Compare the results from each replica. Health, random routing, rule reload times and cached backend lists can differ.
6. Check the Gateway's cluster health metrics. On `/metrics`, find the values for healthy, unhealthy, pending and unknown status for each cluster. Check each pod instead of only the load-balanced address. Use the names returned by your version.

### Checking that blue is empty

After deactivating blue on every Gateway replica, connect directly to blue as a user who can see all queries. Replace `drain-check` with the source name you use for this check:

```sql
SELECT query_id, state, "user", source, created
FROM system.runtime.queries
WHERE state NOT IN ('FINISHED', 'FAILED')
  AND (source IS NULL OR source <> 'drain-check')
ORDER BY created;
```

For example, run the CLI with `--source drain-check`. Don't use this source for anything else. An empty result only includes the queries that this user is allowed to see. Repeat the check and look at client traffic before you shut down the cluster. Any connections that bypass the Gateway also need to be stopped.

### Where documentation and code differ in 484

The main text follows the documentation. This section shows where the code behaves differently. Check each difference again after an upgrade.

**Trino 484.** Documentation pages are under `docs/src/main/sphinx/`. `RG` means `plugin/trino-resource-group-managers/src/main/java/io/trino/plugin/resourcegroups`, and `CORE` means `core/trino-main/src/main/java/io/trino`.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| `maxQueued` | New queries are rejected once the limit is reached (`admin/resource-groups.md`). | A query is rejected only if it can't start **and** at least one level has a full queue (`CORE/execution/resourcegroups/InternalResourceGroup.java`). With `maxQueued: 0`, a query can still use a free slot. | Don't rely on a full queue, or on `0`, to block queries. To block a group, also set `hardConcurrencyLimit` to `0`. |
| `softConcurrencyLimit` | Applies between peer groups, with no limit on which policy is used (`admin/resource-groups.md`). | It affects which sub-group is chosen only when the parent uses `weighted` (`CORE/execution/resourcegroups/InternalResourceGroup.java`). | Under `fair`, `weighted_fair` and `query_priority`, it doesn't give priority to groups below their limit. |
| Weights in the official example | Weights are for `weighted` and `weighted_fair` (`admin/resource-groups.md`). The example gives weights to the sub-groups of `adhoc`, which has no policy (`admin/resource-groups-example.json`). | A missing policy means `fair`, so the weights are accepted but ignored. They're rejected if the parent explicitly uses `fair` or `query_priority` (`RG/AbstractResourceConfigurationManager.java`). | The example's weights on these sub-groups do nothing. Adding `fair` explicitly makes the rules **invalid**. |
| Number of policies | Says there are three values, then lists four (`admin/resource-groups.md`). | Accepts all four (`SchedulingPolicy.java` in `trino-spi`). | Use any of the four. |
| Scan quota period in the database example | The period is optional, and the example leaves it out even though it sets scan limits (`admin/resource-groups.md`). | A scan limit needs a period (`RG/AbstractResourceConfigurationManager.java`). | **The example's rules don't load.** Add the `physical_data_scan_quota_period` row. |
| `ALTER_TABLE_EXECUTE` | Covers table procedures run with `ALTER TABLE EXECUTE` (`admin/resource-groups.md`). | Also covers materialized view procedures (`CORE/util/StatementUtils.java`). | A selector for this type can match more queries than expected. |
| Session rule query types | Lists six types (`admin/session-property-managers.md`). | Compares the value with the query's type, so `UPDATE`, `MERGE`, `ANALYZE` and `ALTER_TABLE_EXECUTE` also work (`plugin/trino-session-property-managers/src/main/java/io/trino/plugin/session/SessionMatchSpec.java`). | `INSERT` and `DELETE` rules don't match `UPDATE` or `MERGE`. Test extra types before using them. |
| `http-server.process-forwarded` | `false` by default (`admin/properties-http-server.md`). The Gateway docs say that without it, the first request works, but later result addresses bypass the Gateway (`docs/installation.md`). | `false` means `REJECT`, so any request with an `X-Forwarded-*` header gets HTTP 406 (Airlift 451 `HttpServerConfig.java` and `RejectForwardedRequestCustomizer.java`). | **Requests through the Gateway can fail.** Set it to `true` on each coordinator, and restrict direct access. |

**Trino Gateway 22.** These are Gateway differences, not Trino differences. Documentation pages are in the Gateway repository's `docs/` folder. `GW` means `gateway-ha/src/main/java/io/trino/gateway/ha` in that repository.

| Topic | What the docs say | What the code or other source does | What it means for you |
|---|---|---|---|
| Missing rule priority | `INT_MAX`, so the rule runs last (`routing-rules.md`). | Uses `0` (`GW/router/MVELRoutingRule.java`). | **Queries can go to the wrong cluster.** Set every priority. |
| Rules file that can't be parsed | An error is logged, and the routing header is used (`routing-rules.md`). | The file is read during a request. An error isn't caught there, so the request fails (`GW/router/FileBasedRoutingGroupSelector.java`). | **A bad rules file can fail queries.** Test it before deploying it. |
| External service `errors` | The query goes to the default group (`routing-rules.md`). | With `propagateErrors: false`, the Gateway still uses the group in the answer. With `true`, it returns an error (`GW/router/ExternalRoutingGroupSelector.java`). | Leave the group out of an answer that contains errors, and test both cases. |
| Default router | The docs disagree. `routers.md` and `operation.md` say random. `routing-logic.md` says adaptive or round-robin. | Random (`GW/router/StochasticRoutingManager.java`). | The main text follows the router and operation pages. Don't expect clusters to take turns. |
| Health statuses | The docs disagree. `routing-rules.md` lists three, and `operation.md` lists four. `installation.md` says a failed check gives `UNHEALTHY`. | There are four. A failed `JDBC` or `UI_API` check can leave the status as `UNKNOWN` (`GW/clustermonitor/ClusterStatsJdbcMonitor.java`, `ClusterStatsHttpMonitor.java`). | The main text follows `operation.md`. Alert on both `UNHEALTHY` and `UNKNOWN`. Neither gets new queries. |
| Default `METRICS` metric | `trino_metadata_name_DiscoveryNodeManager_ActiveNodeCount: 1` (`installation.md`). | Gateway 22 uses that name, but Trino 484 exports `trino_node_name_CoordinatorNodeManager_ActiveNodeCount` (`GW/config/MonitorConfiguration.java`, `GW/clustermonitor/ClusterStatsMetricsMonitor.java` and Trino's `CORE/node/CoordinatorNodeManager.java`). The 484 name comes from the code and wasn't checked on a live cluster. | **Healthy 484 backends become `UNHEALTHY`.** Check any replacement and its minimum on a test backend. |
| What the `METRICS` check counts | At least one active **worker** (`installation.md`). | In Trino 484, the closest match, `ActiveNodeCount`, counts all active nodes, including coordinators. `ActiveWorkerCount` subtracts the active coordinators (`CORE/node/CoordinatorNodeManager.java`). | With `ActiveNodeCount` and a minimum of `1`, **a cluster with no workers can look healthy**. If you override the check, test the worker count and set your real minimum. |
| `JMX` monitor | Can be used to get counts and node information (`installation.md`). | Always asks for `trino.metadata:name=DiscoveryNodeManager` (`GW/clustermonitor/ClusterStatsJmxMonitor.java`). Trino 484 doesn't have that class. | **All Trino 484 backends become `UNHEALTHY`.** Use another monitor. |
| Query count routing | Chooses using each user's queries (`routers.md`). The docs disagree about the monitors: `routers.md` says `UI_API` or `JDBC`, but `installation.md` says `METRICS` or `JDBC`, with `JMX` as an alternative. | `METRICS`, `JDBC` and `JMX` don't provide counts per user, but `UI_API` does (classes in `GW/clustermonitor/`). | With the first three, the choice depends only on the cluster's total load. |
| Helm secret values | Lists `dataStoreSecret`, `backendStateSecret` and `authenticationSecret`, and uses `backendStateSecret` for the database settings (`installation.md`). | Chart 1.22.0 has no such values in its `values.yaml` or templates. | **These settings aren't used, so the Gateway may start without its database settings.** Use `envFrom` with environment variable references. |
| Rules ConfigMap with `subPath` | The example uses `subPath` and says Kubernetes updates the file (`installation.md`). | The Kubernetes documentation says a ConfigMap mounted with `subPath` isn't updated. | The main text follows the Kubernetes documentation. Mount the directory, or the Gateway can keep using old rules. |
| ConfigMap `items` | The example writes `items` as a map with `name` and `path` (`installation.md`). | The Kubernetes documentation uses a list, where each entry has `key` and `path`. | **The documented example can be rejected.** Use a list, or leave `items` out to mount every key. |

## Checklist

- [ ] Every selector targets a **leaf** group, and the last selector is a limited catch-all.
- [ ] Every regular expression was tested against the full value. Every JSON backslash is doubled.
- [ ] Selectors that give access to important capacity use a trusted user or user group, not only a source or tag.
- [ ] Every group has `maxQueued` and `hardConcurrencyLimit`. No group accidentally has a concurrency limit of `0`.
- [ ] Concurrency was calculated from memory and tested against CPU, sources and the coordinator.
- [ ] Weights have a `weighted` or `weighted_fair` **parent**. All of its sub-groups have a weight.
- [ ] Every CPU or scan limit has its quota period. You have tested how long it takes to recover after the limit is exceeded.
- [ ] `DATA_DEFINITION` has a separate, limited root group. You have tested `kill_query()` when other queues are full.
- [ ] Access control protects any time limits or priorities that users must not change.
- [ ] The JSON was tested on a non-production coordinator. The production change has a restart window or uses another method.
- [ ] There's an alert for failed database rule refreshes, if you use the database manager.
- [ ] Limits take every cluster into account, including total connections to each source.
- [ ] The Gateway's default group exists. Its clusters can handle overflow, or their resource groups reject it.
- [ ] Every Gateway rule has its own priority. Invalid files and failed expressions were tested.
- [ ] Health checks and test queries were tried with a failed coordinator, no workers and a broken catalog.
- [ ] The Gateway has at least two replicas, a resilient database, authentication and authorization. Query history is kept long enough.
- [ ] Trino uses forwarded headers only from trusted proxies, and result addresses go through the Gateway.
- [ ] Transactions, OAuth logins, long queries, replica restarts and rollback were tested before a blue-green upgrade.
- [ ] Green is healthy on **every replica** before blue is turned off. Blue stays available until it is empty and no longer needed for rollback.

## Sources

Trino 484 documentation (tag `484`, `docs/src/main/sphinx/`):

- `admin/resource-groups.md`, `admin/resource-groups-example.json`, `admin/session-property-managers.md`, `admin/properties-query-management.md`, `admin/openmetrics.md`
- `client/cli.md`, `client/jdbc.md`, `develop/client-protocol.md`, `admin/properties-http-server.md`, `security/tls.md`, `security/group-mapping.md`

Trino 484 code (tag `484`):

- `plugin/trino-resource-group-managers/src/main/java/io/trino/plugin/resourcegroups/`: `ResourceGroupSpec`, `SelectorSpec`, `StaticSelector`, `SelectorResourceEstimate`, `ResourceGroupNameTemplate`, `ResourceGroupIdTemplate`, `ManagerSpec`, `AbstractResourceConfigurationManager`, `FileResourceGroupConfigurationManager`, and the classes and database migrations used by the database manager.
- `plugin/trino-session-property-managers/src/main/java/io/trino/plugin/session/`: `SessionMatchSpec`, `AbstractSessionPropertyManager` and `file/FileSessionPropertyManager`.
- `core/trino-main/src/main/java/io/trino/execution/resourcegroups/`: `InternalResourceGroup`, `InternalResourceGroupManager`, `LegacyResourceGroupConfigurationManager` and the queue classes.
- `core/trino-main/src/main/java/io/trino/`: `dispatcher/DispatchManager`, `execution/QueryManager`, `execution/QueryManagerConfig`, `execution/QueryTracker`, `SystemSessionProperties`, `Session`, `util/StatementUtils`, `server/HttpRequestSessionContextFactory`, `server/ResourceGroupStateInfoResource`, `server/ServerInfoResource`, `connector/system/QuerySystemTable`, `node/NodeManagerModule`, `node/CoordinatorNodeManager`, `server/PrefixObjectNameGeneratorModule`, `server/CoordinatorModule` and `NotInTransactionException`.
- `core/trino-spi/src/main/java/io/trino/spi/`: `resourcegroups/QueryType`, `resourcegroups/ResourceGroupId` and `StandardErrorCode`.

Trino Gateway 22 (tag `22`):

- Documentation in `docs/`: `design.md`, `routers.md`, `routing-logic.md`, `routing-rules.md`, `operation.md`, `installation.md`, `gateway-api.md`, `security.md`, `backend-tags.md` and `release-notes.md`.
- Code in `gateway-ha/src/main/java/io/trino/gateway/`: the classes in `ha/router`, `ha/handler`, `ha/clustermonitor`, `ha/config`, `ha/module` and `proxyserver` that handle routing, health, query history and proxy requests.

Helm charts:

- `trino` chart 1.45.0 (tag `trino-1.45.0`): `values.yaml`, `templates/configmap-coordinator.yaml` and `templates/deployment-coordinator.yaml`.
- Gateway chart 1.21.0 from that same clone, compared with chart 1.22.0 (tag `trino-gateway-1.22.0`, https://github.com/trinodb/charts/tree/trino-gateway-1.22.0/charts/gateway, read 2026-12-01): `values.yaml` and templates.

Kubernetes documentation:

- ConfigMaps, including updates and `subPath`: https://kubernetes.io/docs/concepts/configuration/configmap/ (read 2026-12-01)
- Pod disruption budgets and node drains: https://kubernetes.io/docs/tasks/run-application/configure-pdb/ (read 2026-12-01)

## Self-check questions

1. A selector has `"source": "airflow"`. Does it match a query whose source is `airflow-prod`? What happens if no other selector matches?
2. Why can a selector that points to a parent group work after a restart and fail later?
3. A group has `maxQueued: 0`, and a concurrency slot is free at every level. What do the documentation and the code say about its next query?
4. Two sub-groups have weights of 3 and 1, but their parent has no `schedulingPolicy`. What effect do the weights have?
5. The server has a 1-hour limit for both execution time and CPU time. A user sets both session limits to 4 hours. Which limits apply?
6. Why can changing a resource group JSON file through the Helm chart fail running queries?
7. All backends in the Gateway's `batch` group are unhealthy. Where do new batch queries go?
8. In a blue-green upgrade, why should you wait for green to be healthy on every replica before you deactivate blue?

> [!success]- Answers
> 1. No. The regular expression must match the whole source. If no other selector matches, the query fails with `QUERY_REJECTED`. Use `airflow.*`, and add a final catch-all selector.
> 2. Trino creates sub-groups only when a query needs one. Until then, the parent can act as a leaf group. Once it has an active sub-group, queries sent to the parent fail with `INVALID_RESOURCE_GROUP`.
> 3. The documentation says new queries are rejected once `maxQueued` is reached, so don't use `0` for queries that must run. The code can still start the query if every level also has enough memory and quota left.
> 4. None. The default policy is `fair`, and only `weighted` and `weighted_fair` use weights. Set one of those policies on the parent. If you explicitly set `fair`, the code rejects the weights.
> 5. The user's 4-hour execution limit applies, unless access control stops them from setting it. The CPU limit stays at 1 hour, because the lower of the server and session values applies.
> 6. The chart's checksum changes, so Kubernetes restarts the coordinator pod. Queries running on that coordinator fail. The file manager also needs a restart to read the new rules.
> 7. They go to an active, healthy backend in the Gateway's default routing group. The query history still shows `batch` as the requested group. If the default group has no such backend, the request fails.
> 8. Each replica has its own health status. If a replica doesn't see green as healthy when blue is deactivated, it has no suitable backend in that group. It then uses the default group, or fails the request if there is no healthy backend there either.

**Next:** [[08 - Object Storage, File Formats and Caching]]
