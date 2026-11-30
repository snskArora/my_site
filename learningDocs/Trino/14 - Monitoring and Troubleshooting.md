#trino #operations #performance

# Monitoring and Troubleshooting

> [!abstract] What you will learn
> - What to do in the first minutes of an incident, and what evidence to save before you restart anything.
> - What the Web UI, system tables, logs, metrics, traces and event listeners can each tell you, and how long they keep it.
> - How chart 1.45.0 collects metrics, who is allowed to read `/metrics`, and why a scrape can return 401 or 403.
> - How a JMX name becomes an OpenMetrics name, and which documented names return no data on a default 484 cluster.
> - Which alerts and capacity signals to start with, and how to choose their thresholds.
> - How to keep query history safely, and what happens when an event listener fails.
> - Playbooks for slow, queued and failed queries, lost workers, S3, skew, GC, the coordinator, metastores and missing metrics.

**Start here during an incident.** Go to the [first-response checklist](#first-response-checklist), then to the matching [playbook](#playbooks). The detail behind each playbook is in the linked file. The terms coordinator, worker, stage, task, split and blocked time are used as defined in [[01 - How Trino Works]].

## Summary

- **Save evidence before you restart.** Restarting the coordinator fails its running queries and clears its query history. Restarting a worker can fail work too, and removes its counters and thread state.
- **Find the waiting point first.** Queued, planning, running and blocked queries have different causes. Adding workers fixes only some of them.
- **Collect from every server.** The coordinator knows about queries and the cluster. Each worker knows about its own heap, memory pool, splits and S3 calls.
- **No data doesn't mean healthy.** Some documented names don't exist on a default 484 cluster. An alert on a metric that doesn't exist never fires.
- **The Gateway's documented `METRICS` check marks Trino 484 backends as unhealthy.** The metric it needs isn't exported. Don't treat that as proof that Trino is down.
- **Send query history to another system.** The coordinator keeps only a limited history in memory. Event records can contain SQL text and other sensitive data.
- **Change one thing, then repeat the same test.** A restart can hide a problem without fixing it.

**How this file treats differences:** the main text follows the official Trino and Trino Gateway documentation. When code at the pinned versions does something else, the difference is listed in [Where documentation and code differ in 484](#where-documentation-and-code-differ-in-484). If it could mislead you during an incident, there is a warning beside the advice too. Where the docs say nothing, names and behaviour come from the code.

## First-response checklist

Try to finish the first five steps within a few minutes. They don't change anything.

1. **Write down the time, the impact and the exact error.** Use UTC. Save one or two query IDs, the client and the cluster name. If you use a Gateway, find which backend ran the query.
2. **Check whether the coordinator responds.** `/v1/info` is public and needs no query slot. A good answer doesn't prove that workers, catalogs or queries work.
3. **Find where queries are.** Look at their states in the Web UI. If you can run SQL, use the query below.
4. **Compare workers with Kubernetes.** Count the workers Trino sees, the ready pods and the expected number. Note recent restarts, rollouts, scaling and node replacements.
5. **Check whether the metrics can be trusted.** Are all the scrape targets up? Does each metric you need have a recent value?
6. **Save the evidence** in the next table.
7. **Choose one playbook** and make the smallest safe change. If the cluster is overloaded, reducing new work is often safer than a restart.
8. **Confirm that it worked** with the same query or signal, then watch it for longer than the failure normally takes to come back.

```sql
SELECT state, count(*) AS queries, max(queued_time_ms) AS longest_queue_ms
FROM system.runtime.queries
WHERE state NOT IN ('FINISHED', 'FAILED')
GROUP BY state
ORDER BY queries DESC;
```

This query needs a place to run, so it can get stuck in the same queue. **Set up and test an administrator's access before an incident**, as described in [[07 - Workload Management and Multiple Clusters]].

### Evidence to collect before any restart

| Evidence | Where to get it | Why it can't wait |
|---|---|---|
| Query details and JSON for an affected query | Web UI, **JSON** link | It's held in the coordinator's memory and expires. |
| Query, task and node lists | `system.runtime.queries`, `tasks` and `nodes` | They show current or recent state only. |
| Pod status, events and restart reasons | `kubectl describe pod` and `kubectl get events` | Kubernetes doesn't keep events for long. |
| Logs, including the previous container's | Central logs, or `kubectl logs` with and without `--previous` | Logs kept only in the pod can be lost when it's replaced. |
| Metric charts for at least an hour before the problem | Prometheus | Counters start again from zero after a restart. |
| Thread stacks, if a server is stuck | `/v1/thread`, or `jcmd <java-pid> Thread.print` | They disappear when the process stops. Take three, about 10 seconds apart (**rule of thumb:** one sample can't show whether a thread is moving). |
| Heap details, only if they're needed | `jcmd <java-pid> GC.heap_info` | Object histograms and heap dumps can pause Java. A dump can also fill the disk. See [[02 - Memory, the JVM and Spill]]. |
| Recent changes | Helm revision, image, catalog, rule, IAM, network and table changes | They're often the quickest clue. |

These are examples and haven't been run. Check the context and namespace first:

```bash
kubectl -n trino get pods -o wide
kubectl -n trino describe pod <pod>
kubectl -n trino logs <pod> -c <trino-container> --timestamps
kubectl -n trino logs <pod> -c <trino-container> --previous --timestamps
kubectl -n trino get events --sort-by=.lastTimestamp
kubectl -n trino exec <pod> -c <trino-container> -- jcmd <java-pid> Thread.print
```

> [!danger] Treat the evidence as sensitive
> Query JSON, SQL, plans, logs, stacks and heap dumps can contain customer data, user names, internal addresses and secrets. Store them somewhere with restricted access. Never paste them into a public issue.

**If Trino can't be reached:** save the pod events, the previous logs, thread stacks (if the process still runs) and charts. Only then decide whether to restart. **If someone's data or security is at risk, contain that first**, even if you lose some evidence.

## Where to look

| Tool | Best for | Limits |
|---|---|---|
| Web UI (`/ui`, or the older `/ui/legacy`) | Query states, stages, tasks and the full query JSON | Recent queries only. What you see depends on access control. |
| System tables | Comparing queries, tasks and nodes with SQL | Current or recent state. The query needs to be admitted, like any other. |
| `/metrics` (**OpenMetrics**, a standard text format for metrics) | Trends and alerts | Each server reports only its own values. |
| **JMX** (Java Management Extensions, Java's standard interface for reading metrics) | Exploring everything that is available | Needs a JMX client, or a JMX catalog that you can query with SQL. |
| **OpenTelemetry** (a standard for traces and other monitoring data) | Seeing where one query spent its time across services | Off by default. Sampled queries only. |
| Logs | Startup, errors, GC, worker and memory killer messages | Volume, rotation and sensitive data |
| Event listeners | Long-term query history, usage and audit | Need a separate system, and can lose events. |

### The Web UI

**Documented:** users must sign in. If authentication isn't configured, any user name works, with no password. Without system access control, **every user can view and kill any query**. Restrict access before you share the address. See [[12 - Authentication and TLS]] and [[13 - Authorization, Secrets and AWS Permissions]].

**Documented:** the Web UI lists a `BLOCKED` query state. It isn't always a problem, but check it if it persists. Causes include low memory, slow storage or networks, skew, too few workers, and a client that reads results too slowly. In SQL and alerts, look for running queries that are fully blocked. `BLOCKED` isn't one of the states in `system.runtime.queries`.

| Setting | Default | When to change it | Risk |
|---|---|---|---|
| `query.max-history` | `100` | **Rule of thumb:** raise it if queries leave the Web UI before anyone can look at them. Watch the coordinator's heap after GC, because the history is kept in memory. | More coordinator memory. It's still not long-term history. |
| `query.min-expire-age` | `15m` | **Rule of thumb:** raise it a little if you need more time to look at queries. Test it at your busiest time. | Busy clusters keep many more queries in memory. |

### System tables

The `system` catalog is always available. [[01 - How Trino Works]] has task and node queries.

| Table | Use it to find | Be careful |
|---|---|---|
| `system.runtime.queries` | State, resource group, queue, analysis and planning time, and error code | It can contain SQL text. |
| `system.runtime.tasks` | Skew, or one slow worker | Compare tasks within one stage. Old tasks disappear. |
| `system.runtime.nodes` | Worker versions and states | **Documented:** lists *visible* nodes. `INVALID` and `GONE` nodes aren't in the list, so compare it with Kubernetes pods and the coordinator's log. |
| `system.runtime.optimizer_rule_stats` | Planning rules that take a lot of time overall | Totals since the server started, not for one query |
| `system.runtime.transactions` | Transactions that are open or idle | It shows only current transactions. |

An administrator can stop a query with this command. The reason is included in the error that the user sees:

```sql
CALL system.runtime.kill_query(query_id => '<query_id>', message => 'Stopped during incident: contact the platform team');
```

Before you stop a write, find out how the connector handles partial work. See [[05 - Scaling, Upgrades and Fault Tolerance]].

## Metrics

### How `/metrics` works

**Documented:** metrics are on automatically. Each coordinator and worker has its own `/metrics` endpoint and reports its own values. The endpoint uses the same authentication as the Web UI and clients. On a secured cluster, the user also needs **permission to read system information**. That's separate from permission to query tables.

| Result | Likely cause | Check |
|---|---|---|
| `401` | Authentication failed. A common cause is **sending a password to a server without password authentication**. | Which authentication does that server use? Workers normally have none in the chart. |
| `403`, `Management only resource` | The user signed in but can't read system information. | Check the system information rules on **that server's role**. |
| `403`, `Authentication over HTTP is not enabled` | The request used plain HTTP, and Trino is set up to allow authentication only over HTTPS. | Check TLS, `http-server.process-forwarded` and the scrape scheme. |
| `503` during startup | Access control isn't ready yet. | Wait for startup, then check the logs. |
| Timeout | Network policy, overload, or too many metrics | Check the path to the pod, CPU and response size. |

**Documented:** with file-based access control, the first matching system information rule wins. If there are no such rules, or none of them match, access is denied. An example rule:

```json
{
  "system_information": [
    { "user": "metrics", "allow": ["read"] }
  ]
}
```

Add this section to your existing rules file. Don't replace the whole file with it. Check which rules each role uses, including the rules the chart adds for graceful shutdown. See [[05 - Scaling, Upgrades and Fault Tolerance]].

**Documented:** `management.user` sets one fixed user for management endpoints. It applies only to HTTP unless you also set `management.user.https-enabled`. That user still needs a system information rule.

> [!danger] `management.user` removes sign-in from management endpoints
> Anyone who can reach those endpoints over a covered connection acts as that user. It affects **every** management endpoint, not only `/metrics`. Give the user `read` only, restrict network access, and have your security team review it. If that user also had `write`, anyone who could connect could ask a worker to shut down.

### How the chart collects metrics

Chart 1.45.0 can create a **ServiceMonitor** for each role. This is a resource that tells the Prometheus Operator (software that manages Prometheus on Kubernetes) what to collect. The templates at the pinned tag do the following:

| Value | Default | What it does |
|---|---|---|
| `serviceMonitor.enabled` | `false` | Creates both ServiceMonitors. The Prometheus Operator must already be installed. |
| `serviceMonitor.labels` | `prometheus: kube-prometheus` | Must match what your Prometheus selects. If it doesn't, **nothing is collected and Helm shows no error**. |
| `serviceMonitor.interval` | `30s` | How often each target is scraped. |
| `serviceMonitor.openMetrics.enabled` | `true` | Collects Trino's own `/metrics`. It needs no sidecar. |
| `serviceMonitor.openMetrics.username` | `admin` | User for basic authentication. Use a separate read-only user. |
| `serviceMonitor.coordinator.openMetrics.password` | Empty | Password for the coordinator. Don't set the shared `serviceMonitor.openMetrics.password`: rendering fails unless the worker has its own value, because workers reject passwords by default. |
| `serviceMonitor.openMetrics.authSecret` | Empty | Use your own Secret with `username` and `password` keys. Set it **separately for each role**, with an empty password for the workers. |
| `serviceMonitor.tlsConfig` | `{}` | Applies only to the coordinator's HTTPS endpoint. |
| `jmx.enabled` | `false` | Opens Trino's remote JMX ports: `9080` (registry) and `9081` (server). |
| `jmx.exporter.enabled` | `false` | Adds a **JMX exporter** sidecar on port `5556`. This separate program reads JMX and creates its own metric names. Set `jmx.enabled` and the exporter's configuration as well. |

Three more things to know:

- The coordinator is scraped over HTTPS only if the chart's `server.config.https.enabled` is `true`. Workers are always scraped over HTTP. **If TLS ends at a load balancer, the generated coordinator scrape uses plain HTTP.** With authentication configured and `http-server.process-forwarded=true`, Trino doesn't allow authentication over plain HTTP by default, so the scrape gets a `403`. Use an approved internal HTTPS endpoint, or review `management.user` carefully. Don't turn on `http-server.authentication.allow-insecure-over-http` just to fix monitoring.
- The default exporter image comes from `bitnamilegacy`. The chart's own comments say that it gets no more updates or security patches. **Use `/metrics` unless you need the exporter's names.** If you need the exporter, use a maintained image. **Remote JMX needs its own protection:** don't expose its ports outside the pod. Airlift 451 sets JMX authentication and TLS to off when it starts the remote JMX agent, and the chart's JMX settings don't add them.
- If you use the chart's NetworkPolicy, allow Prometheus to reach the ports it scrapes. Scrape pods directly, not through a load-balanced address. Otherwise you get a random worker's values each time.

### How names are formed

Airlift 451 is the library Trino 484 uses to export metrics. The docs don't give full naming rules, so these come from Airlift 451, the jmxutils 1.29 library and Trino's naming code. The default prefix is `trino`. Changing `jmx.base-name` changes the names below.

| Kind | How the name is formed | Example |
|---|---|---|
| Trino's own objects, exported automatically | The JMX object name and attribute, with each run of other characters replaced by `_` | `trino.execution:name=QueryManager`, `RunningQueries` becomes `trino_execution_name_QueryManager_RunningQueries`. |
| Trino's own named objects | The type comes before the name. | `trino_memory_type_MemoryPool_name_general_FreeBytes` |
| Counters (Airlift's `CounterStat`) | One total since startup, with no `_total` or time window added | `trino_execution_name_QueryManager_FailedQueries` |
| Time and distribution values (`TimeStat`, `DistributionStat`) | A summary for each window, such as `_FiveMinutes` and `_AllTime`, with `_count`, `_sum` and `quantile` values | `trino_execution_name_QueryManager_ExecutionTime_FiveMinutes{quantile="0.95"}` (in milliseconds) |
| Connector, plugin and JVM objects that you **add** | `JMX_<domain>_NAME_<name>_TYPE_<type>_ATTRIBUTE_<attribute>`. Parts that don't exist are left out. | `JMX_java_lang_TYPE_Memory_ATTRIBUTE_HeapMemoryUsage_used` |

**Only Trino's own server objects are exported automatically.** Connectors and plugins use separate exporters. To add their objects and the JVM's, use the documented property:

```properties
openmetrics.jmx-object-names=java.lang:type=Memory|java.lang:type=Threading|io.trino.filesystem.s3:type=S3FileSystemStats,*
```

**Documented:** separate object names with `|`. Here `,*` selects the S3 object for every catalog. Set this property on both roles. Default: none. When to change it: you need specific JVM or connector metrics. **Risk:** broad patterns such as `*:*` can make scrapes slow and store far too many series. Pattern values that match an object whose domain contains `_` can make **the whole scrape fail**, because the 451 exporter rejects such domains. Test each addition on one server, and check its response size and scrape time.

If you set `node.annotations` or `node.annotation-file`, Airlift adds those values to **every metric** as labels. Never put secrets in them, or values that change on each restart. They also break the Gateway's `METRICS` check, because Gateway 22 compares the whole text before the first space, including the labels.

### Metrics that matter

Start with these. The **Source** column says where the JMX name comes from. `Docs` means an official page lists it. `Code` means the docs don't cover it. OpenMetrics names without `JMX_` come from the naming rules above, except the two Gateway names and the GC name, which are in the Gateway docs. **None were checked on a running cluster, so check each one on `/metrics` first.**

| Question | JMX object and attribute | OpenMetrics name | Read it on | Source |
|---|---|---|---|---|
| How many queries are active? **Documented:** executing or queued. | `trino.execution:name=QueryManager`, `RunningQueries` | `trino_execution_name_QueryManager_RunningQueries` | Coordinator | Docs. See D1. |
| How many are queued? | Same object, `QueuedQueries` | `trino_execution_name_QueryManager_QueuedQueries` | Coordinator | Gateway docs (OpenMetrics name) |
| How many are waiting for workers, and for how long? | Same object, `WaitingForResourcesQueries` and `WaitingForResourcesMaxAgeInSeconds` | `trino_execution_name_QueryManager_WaitingForResourcesQueries` and `..._WaitingForResourcesMaxAgeInSeconds` | Coordinator | Docs |
| How many running queries are fully blocked? | Same object, `FullyBlockedQueries` | `trino_execution_name_QueryManager_FullyBlockedQueries` | Coordinator | Code |
| What kind of failures are there? | Same object, `FailedQueries.FiveMinute.Count`, plus `InternalFailures`, `ExternalFailures` and `UserErrorFailures` with the same ending | `trino_execution_name_QueryManager_InternalFailures`, and so on | Coordinator | Docs (JMX). See D2 for OpenMetrics. |
| Are queries failing because of limits or low resources? | Same object, `InsufficientResourcesFailures` | `trino_execution_name_QueryManager_InsufficientResourcesFailures` | Coordinator | Code |
| How long do queries take? | Same object, `ExecutionTime.FiveMinutes.P50` | `trino_execution_name_QueryManager_ExecutionTime_FiveMinutes{quantile="0.5"}` | Coordinator | Docs (JMX) |
| How many nodes are active? | `trino.failuredetector:name=HeartbeatFailureDetector`, `ActiveCount` | `trino_failuredetector_name_HeartbeatFailureDetector_ActiveCount` | Coordinator | Docs. **Not available by default: see D3.** |
| How many active workers are there? | `trino.node:name=CoordinatorNodeManager`, `ActiveWorkerCount` | `trino_node_name_CoordinatorNodeManager_ActiveWorkerCount` | Coordinator | Code. It isn't the documented metric. |
| Do waiting queries need more workers? | `trino.execution:name=ClusterSizeMonitor`, `RequiredWorkers` | `trino_execution_name_ClusterSizeMonitor_RequiredWorkers` | Coordinator | Code. It's the highest requirement among **waiting** queries only, and is `0` when none are waiting. |
| How much cluster memory is free? | `trino.memory:type=ClusterMemoryPool,name=general`, `FreeDistributedBytes` | `trino_memory_type_ClusterMemoryPool_name_general_FreeDistributedBytes` | Coordinator | Docs. It can hide one full node. |
| How many nodes have full pools? | Same object, `BlockedNodes` | `trino_memory_type_ClusterMemoryPool_name_general_BlockedNodes` | Coordinator | Code |
| How full is this server's pool? | `trino.memory:type=MemoryPool,name=general`, `FreeBytes` and `MaxBytes` | `trino_memory_type_MemoryPool_name_general_FreeBytes` and `..._MaxBytes` | Every server | Code. The `connector/jmx.md` example shows `freebytes` but does not define it. |
| Has the memory killer acted? | `trino.memory:name=ClusterMemoryManager`, `QueriesKilledDueToOutOfMemory` | `trino_memory_name_ClusterMemoryManager_QueriesKilledDueToOutOfMemory` | Coordinator | Docs. It doesn't count every memory failure. |
| Are there frequent major GCs? | `io.airlift.stats:name=GcMonitor`, `MajorGc` | `io_airlift_stats_name_GcMonitor_MajorGc_FiveMinutes_count` | Every server | Gateway docs (OpenMetrics name) |
| Is the JVM pausing? | `io.airlift.stats:name=PauseMeter`, `TotalPauseSeconds` | `io_airlift_stats_name_PauseMeter_TotalPauseSeconds` | Every server | Code |
| How much heap is in use? | `java.lang:type=Memory`, `HeapMemoryUsage.used` | `JMX_java_lang_TYPE_Memory_ATTRIBUTE_HeapMemoryUsage_used` | Every server | Docs (JMX). Add the object first. |
| How many threads are there? | `java.lang:type=Threading`, `ThreadCount` | `JMX_java_lang_TYPE_Threading_ATTRIBUTE_ThreadCount` | Every server | Docs (JMX). Add the object first. |
| How many worker threads are active? | `RunningSplits` on `trino.execution.executor:name=TaskExecutor` | None on a default cluster | Every server | Docs. **Not available by default: see D4.** |
| How much split work is running and waiting? | `trino.execution.executor.dedicated:name=ThreadPerDriverTaskExecutor`, `TotalRunningSplits`, `TotalRunningLeafSplits` and `TotalPendingLeafSplits` | `trino_execution_executor_dedicated_name_ThreadPerDriverTaskExecutor_TotalRunningSplits`, and so on | Every server | Code. It isn't the documented metric. |
| How much data do tasks read? | `trino.execution:name=SqlTaskManager`, `InputDataSize.FiveMinute.Count` | `trino_execution_name_SqlTaskManager_InputDataSize` | Every server | Docs (JMX). See D2. |
| Are event listeners slow? | `trino.eventlistener:name=EventListenerManager`, `QueryCompletedTime` | `trino_eventlistener_name_EventListenerManager_QueryCompletedTime_FiveMinutes{quantile="0.99"}` (in milliseconds) | Coordinator | Code |
| Is S3 throttling catalog `lake`? | `io.trino.filesystem.s3:type=S3FileSystemStats,name=lake`, `Total.ThrottlingExceptions.TotalCount` | `JMX_io_trino_filesystem_s3_NAME_lake_TYPE_S3FileSystemStats_ATTRIBUTE_Total_ThrottlingExceptions_TotalCount` | Every server | Code. Add the object first. |
| Are S3 calls waiting for a connection? | Same S3 object, `HttpClientStats.PendingConcurrencyAcquires` | `JMX_io_trino_filesystem_s3_NAME_lake_TYPE_S3FileSystemStats_ATTRIBUTE_HttpClientStats_PendingConcurrencyAcquires` | Every server | Code. Add the object first. |
| How well is the disk cache working? | `io.trino.blob.cache.alluxio:type=AlluxioCacheStats,name=lake`, `HitRatio` | `JMX_io_trino_blob_cache_alluxio_NAME_lake_TYPE_AlluxioCacheStats_ATTRIBUTE_HitRatio` | Every server | Docs (object). Add the object first. |

The D numbers refer to the [differences table](#where-documentation-and-code-differ-in-484). The S3 names assume a catalog called `lake` on Iceberg, Delta Lake, Hive or Lakehouse with default naming. For Hudi, find the object first. [[08 - Object Storage, File Formats and Caching]] explains the S3 and cache values. For the task memory allocator and the exchange, see [[05 - Scaling, Upgrades and Fault Tolerance]]. **Documented:** the exchange objects are `trino.plugin.exchange.filesystem:name=FileSystemExchangeStats` and `trino.plugin.exchange.filesystem.s3:name=S3FileSystemExchangeStorageStats`. Add them in the same way as the S3 objects.

> [!warning] Two documented names give no data on a default 484 cluster
> `HeartbeatFailureDetector` `ActiveCount` (D3) and `TaskExecutor` `RunningSplits` (D4) aren't exported by default. **An empty chart or a silent alert on either of them says nothing about your workers.** Check workers with `system.runtime.nodes`, Kubernetes pods and scrape targets too. The table's two names from the code can help, but they aren't the documented metrics.

To explore JMX with SQL, an approved JMX catalog can read the current values from all nodes. Object names become lowercase table names, so quote them:

```sql
SHOW TABLES FROM jmx.current;

SELECT *
FROM jmx.current."trino.memory:*type=memorypool*";
```

**Documented:** the JMX connector can also save samples in memory. That isn't long-term monitoring, because a restart clears them. Limit who can use the catalog: JMX shows internal details of the servers.

## Traces and logs

### OpenTelemetry

**Documented:** tracing is off by default. When it's on, the coordinator and workers send traces for planning, execution and many connectors. Trino uses a client's trace identifier if there is one. Every server must be able to reach the endpoint.

```properties
tracing.enabled=true
otel.exporter.endpoint=http://otel-collector.example.com:4317
otel.exporter.protocol=grpc
otel.tracing.sampling-ratio=0.1
```

| Setting | Default | When to change it | Risk |
|---|---|---|---|
| `tracing.enabled` | `false` | Turn it on when metrics can't show where the time goes. | Extra load, and traces can include internal details. Use an encrypted and authenticated path to the collector. |
| `otel.tracing.sampling-ratio` | `1` (everything) | **Rule of thumb:** start at `0.1` on a busy cluster, because full tracing can overload the collector. Compare its load and the share of useful traces, then adjust. | A low value can miss the one query you need. Child spans follow the parent's decision. |
| `otel.exporter.protocol` | `grpc` | Use `http/protobuf` if your collector needs it. | If the protocol and endpoint don't match, traces are lost. |

### Logs

In the container, read Trino's main log from the pod. Send logs to a central system so they outlive the pod. Search for these:

| Text or code | What it tells you |
|---|---|
| `Detected SIMD Support for architecture=` | **SIMD** lets one CPU instruction process several values. The line includes `vectorBitWidth`. A value below 256 means that vectorized Parquet decoding is off. The list at the end is about exchange data. See [[03 - Hardware and Sizing on AWS]]. |
| `Node version mismatch` | The coordinator rejected a worker running another version. |
| `Query Kill Decision` | What the low-memory killer did, with memory details |
| `Major GC:` | A major GC. At `WARN`, the heap was nearly full and little memory was freed. |
| `Shutdown requested` | Graceful shutdown started. |
| `Failed to publish QueryCompletedEvent` | A listener threw an error while handling a finished query. |
| `REMOTE_HOST_GONE`, `PAGE_TRANSPORT_ERROR`, `PAGE_TRANSPORT_TIMEOUT` | Lost contact between servers. Find the first worker that failed. |

| Setting | Default | When to change it | Risk |
|---|---|---|---|
| `log.console-format` | `TEXT` | Set it to `JSON` if your log system reads container output and can parse it. | Parsers for text logs stop working. |
| `log.annotation-file` | None | **Documented:** adds values such as the pod name to logs sent over TCP, or written to a file as JSON. | Never put secrets in the file. See D5 before you copy the examples in the logging guide. |
| Log levels in `log.properties` | `INFO` | Set one package to `DEBUG` for a short time while you investigate. | Lots of output, and possibly sensitive data. Put it back afterwards. |

> [!warning] One annotation setting in the logging guide can stop Trino
> The logging guide shows both `node.annotations-file` and `node.annotation-file`. In the code, `node.annotations-file` isn't a setting, and Trino doesn't start with an unknown property. The logging reference page's `log.annotation-file` works as an older name. See [D5](#where-documentation-and-code-differ-in-484).

For GC logs, use the documented flag and steps in [[02 - Memory, the JVM and Spill]].

## Query history with event listeners

An **event listener** is a plugin that receives events when a query is created and when it completes or fails. **Documented:** it's configured in `etc/event-listener.properties`. For several listeners, list their files in `event-listener.config-files`. Only the coordinator loads listeners. The chart's `eventListenerProperties` value writes the default file on both roles.

| Type (`event-listener.name`) | Sends to | Key settings and their defaults | If the target fails (from the code) |
|---|---|---|---|
| `http` | An HTTP or HTTPS service | `log-created=false` and `log-completed=false`, so **it sends nothing until you turn one on**. Also `connect-retry-count=0`, `connect-retry-delay=1s`, `connect-backoff-base=2` and `connect-max-delay=1m` | Requests are sent in the background. After the last attempt, the event is logged as an error and **lost**. See D6 for which failures are retried. |
| `kafka` | Kafka topics | `publish-created-event=true`, `publish-completed-event=true`, `max-request-size=5MB`, `request-timeout=10s` and `anonymization.enabled=false` | Records are sent in the background. Failures, including records that are too large, are logged and counted. |
| `mysql` | The `trino_queries` table, which it creates | `db.url`, which can include credentials | **It writes each completed query while Trino waits.** A slow database can keep coordinator threads busy. A failed insert is logged and lost. |
| `openlineage` | **OpenLineage** (a standard for tracking where data comes from and goes), by console or HTTP | `transport.type=CONSOLE`, which prints events to the coordinator's output. **Documented** query types: `DELETE`, `INSERT`, `MERGE`, `UPDATE` and `ALTER_TABLE_EXECUTE`. See D7. | It's for lineage, not a complete record of queries. |

Each setting starts with the listener's prefix, for example `http-event-listener.`, `kafka-event-listener.`, `mysql-event-listener.` or `openlineage-event-listener.`. These four listeners come with the standard server. Another plugin, the HTTP server listener, isn't included in the standard package or image, so this file doesn't recommend it.

**What happens to queries when a listener fails:**

- **At startup:** a bad configuration, or a listener type that isn't installed, stops the coordinator from starting. **Documented:** the Kafka and MySQL listeners also stop startup by default if they can't initialize. Both have a `terminate-on-initialization-failure` setting that defaults to `true`. Setting it to `false` helps availability but can lose history without stopping Trino. **For a required audit record, don't change it without approval from whoever owns that record.**
- **While running:** Trino catches a listener's error, logs a warning and calls the next listener. **The query doesn't fail because of it.** Trino itself doesn't resend the event. Any retries are done by the listener or its client library.
- **If a listener is slow:** listeners run one after another, so a slow one delays the others and keeps coordinator threads busy. Watch `QueryCompletedTime`.
- **If the coordinator dies:** events that haven't been sent, and running queries that never complete, can be missing. Compare created and completed events to find gaps, and don't treat event history alone as a guaranteed audit record. See [[13 - Authorization, Secrets and AWS Permissions]].

### Sensitive fields

| Event data | Why it's sensitive |
|---|---|
| Query text and prepared query | They can contain personal data, credentials and business logic. |
| Text and JSON plans, the stage payload and dynamic filter statistics | They can contain filter values and table details. |
| User, original user, principal, groups and roles | Identity and access details |
| Client address, user agent, source, client info, client tags and trace token | Client details, or anything that a client puts in them |
| Session properties | They can reveal settings and business context. |
| Inputs, outputs, columns, routines and column lineage | Show which data someone used. |
| Failure message and failure JSON | They can contain data values, addresses and file paths. |

Encrypt the data in transit and at rest. Limit who can read it, keep it only as long as needed, and mask SQL before you share it more widely. Keep MySQL URLs and HTTP header credentials in secrets. The Kafka listener's `excluded-fields` replaces the named fields with null. Test its output with fake sensitive values. For example, excluding `query` doesn't exclude plans or error messages.

> [!warning] Kafka anonymization may leave SQL text readable
> **Documented:** `kafka-event-listener.anonymization.enabled` anonymizes the event data before it's sent. In the code, it anonymizes only the text and JSON plans. SQL, users, errors and other fields keep their values. **Don't rely on it to hide sensitive data.** See [D8](#where-documentation-and-code-differ-in-484).

## Capacity signals

One value rarely shows that you need more capacity. Look for **several signals over the same period**, and compare them with a normal day.

| Signals together | Most likely limit | Next step |
|---|---|---|
| The queue is growing, and worker CPU and memory are busy | Workers, or too much work | Reduce demand or fix costly queries. Then use [[03 - Hardware and Sizing on AWS]]. |
| The queue is growing, but workers are idle | Resource groups, quotas, worker requirements or the coordinator | [Queued queries](#queries-are-queued) |
| Splits are waiting, and CPU is high on every worker | CPU | Optimize the heaviest queries before testing more workers. |
| Splits are waiting, but only a few workers are busy | Skew, placement or popular cached data | [Skew](#one-task-or-worker-is-slow) |
| CPU is low, and network traffic stays at its baseline limit | Network | [[03 - Hardware and Sizing on AWS]] |
| CPU is low, and S3 wait times or throttling are rising | S3, or its connection pool | [S3](#s3-is-slow-or-throttling) |
| Pools often have little free memory, or nodes are blocked | Query memory, concurrency or skew | [Memory](#queries-or-pods-run-out-of-memory) |
| The heap stays high after GC, but the pool has room | Memory that Trino doesn't track, or a leak | [GC](#long-gc-pauses) |
| Planning is slow, and the coordinator's CPU or GC is high | Coordinator | [Coordinator](#the-coordinator-is-overloaded) |

`RequiredWorkers` doesn't measure how busy the cluster is. It goes back to `0` when no query is waiting for workers, even if queries are still running. [[05 - Scaling, Upgrades and Fault Tolerance]] explains what this means for autoscaling.

## Playbooks

Save the evidence first. Each playbook starts with checks that only read information. Check a fix with **the same signal that showed the problem**.

### A query is slow

- **Symptom:** one query, or one group of queries, takes longer than usual.
- **First checks:** 1. Compare queued, analysis, planning and execution time. 2. Find the stage with the most CPU, scheduled or blocked time. 3. Compare tasks within that stage. 4. Compare the plan, physical input, worker count and cache state with a good run.
- **Likely causes:** changed data or statistics, a poor plan, reads that skip too little data, skew, a slow source, other queries or a slow client.
- **Fixes:** update useful statistics, or fix the SQL or table layout. Use [[06 - Query Optimization]] for plans, [[08 - Object Storage, File Formats and Caching]] for S3 reads, or [[09 - Table Formats]] for table maintenance. For other sources, use [[10 - Relational and Warehouse Connectors]] or [[11 - Streaming, Search and NoSQL Connectors]].
- **Confirm:** run the same read on comparable data, with the same concurrency and cache state. Its results should be the same, and the slow stage should improve. **`EXPLAIN ANALYZE` runs the statement, including writes.** Don't use it on a write or an overloaded source.

### Queries are queued

- **Symptom:** `QUEUED` or `WAITING_FOR_RESOURCES` queries keep increasing, or queries fail with `QUERY_QUEUE_FULL`.
- **First checks:** 1. Separate the two states. 2. For `QUEUED`, check the resource group and **all its parents**. 3. For `WAITING_FOR_RESOURCES`, compare the required workers, active workers and pods. 4. Check CPU, memory, quotas and how long running queries take.
- **Likely causes:** a concurrency, memory, CPU or scan limit, slow queries using the slots, too few workers, or failed scaling.
- **Fixes:** stop unnecessary work, or fix the query or worker problem. Change the group that's blocking only if there's room for more work. Use [[07 - Workload Management and Multiple Clusters]] for groups and [[05 - Scaling, Upgrades and Fault Tolerance]] for worker requirements.
- **Confirm:** queries start normally, the oldest wait gets shorter, and CPU, memory and failures don't get worse. A shorter queue isn't enough if queries are being **rejected**.

### Queries or pods run out of memory

- **Symptom:** a query memory error, `CLUSTER_OUT_OF_MEMORY`, a Java memory error or `OOMKilled`.
- **First checks:** 1. Save the exact error and the pod's last termination reason. 2. Decide which layer failed: query limit, Trino pool, Java heap or other memory, container, or node. 3. Check `BlockedNodes` and **each** worker's pool. 4. Search for `Query Kill Decision`. 5. Compare memory across tasks.
- **Likely causes:** skew, a large join build side or aggregation, too much concurrency, limits that don't fit together, too little headroom, or too little room outside the heap.
- **Fixes:** reduce the query's memory use, its skew or the concurrency first. Then use the memory table for that layer in [[02 - Memory, the JVM and Spill]]. Don't raise only one limit. A bigger heap can make container kills more likely.
- **Confirm:** repeat the workload at normal concurrency. No nodes should stay blocked, and there should be no new memory kills or pod restarts. Check the heap **after GC** as well.

### A worker disappears

- **Symptom:** Trino sees fewer workers, or queries fail with `REMOTE_HOST_GONE`, `NO_NODES_AVAILABLE` or a page transport error.
- **First checks:** 1. Compare the pods with `system.runtime.nodes`, which doesn't list `INVALID` or `GONE` nodes. 2. Check the pod's events, its previous logs and its Kubernetes node. 3. Look for a version or environment mismatch in the coordinator's log. 4. Test traffic in both directions.
- **Likely causes:** an out-of-memory kill, a failed probe, Spot or Karpenter replacing the node, a rollout, a long JVM pause, a network or shared-secret problem, or mixed versions.
- **Fixes:** fix the cause of the **first** worker failure. Pause a faulty rollout or scale-in if that's safe. Don't force-delete a worker that is shutting down unless you accept that its work will be lost. Use [[04 - Deploying Trino on EKS]] and [[05 - Scaling, Upgrades and Fault Tolerance]].
- **Confirm:** the expected workers are `ACTIVE` and run the same version, and they stay that way through a normal scaling cycle. A distributed test read should work. Rerun a failed write only after you check what it committed.

> [!warning] Don't use the documented failure detector metric to prove that a worker is healthy
> By default, 484 doesn't export `HeartbeatFailureDetector` `ActiveCount`. If there is no value, that doesn't mean zero workers or that all workers are healthy. See [D3](#where-documentation-and-code-differ-in-484).

### S3 is slow or throttling

- **Symptom:** scans are slow, queries fail with `SlowDown` or 503, or S3 calls wait for connections.
- **First checks:** 1. Find the catalog, table and worker. 2. Compare throttling, retries, server errors and latency. 3. Check connections that are in use or pending. 4. Compare small files, splits and bytes with a good run. 5. Compare with S3 metrics for the same time. If errors come from the exchange, check that bucket separately.
- **Likely causes:** many small requests to busy prefixes, a sudden increase in load, a full connection pool, a network limit or an S3 problem.
- **Fixes:** slow down or pause the job that's making the most requests, and combine small files. Change connections or attempts only if the evidence supports it. Use [[08 - Object Storage, File Formats and Caching]]. For the exchange, use [[05 - Scaling, Upgrades and Fault Tolerance]]. **More workers or retries can make throttling worse.**
- **Confirm:** at similar load, throttling falls and scans speed up. Lower traffic alone doesn't prove the cause is fixed.

### One task or worker is slow

- **Symptom:** one task takes much longer than the others in its stage, or one worker is much busier.
- **First checks:** 1. Compare input bytes, CPU, scheduled, blocked time and memory within the stage. 2. Check whether the slow worker is the same across several queries. 3. Check its instance type, restarts, GC, network and disk.
- **Likely causes:** **if the task has much more input**, look for a hot key, uneven files or popular cached data. **If the input is similar**, look for a bad or different worker.
- **Fixes:** for skew, fix the keys, join or file layout using [[06 - Query Optimization]]. For a bad worker, save its evidence. Then use a graceful shutdown, as described in [[05 - Scaling, Upgrades and Fault Tolerance]].
- **Confirm:** tasks are more even in the same query. If you replaced a worker, check that the problem doesn't follow the query to another worker.

**Documented:** for splits that have run longer than `task.interrupt-stuck-split-tasks-warning-threshold` (default `10m`), Trino prints call stacks at `/v1/maxActiveSplits` and generates JMX metrics. `task.interrupt-stuck-split-tasks-timeout` defaults to `10m` (see D10). This stuck-task check only covers threads blocked in the Joni regular expression library.

> [!warning] On a default 484 server, `/v1/maxActiveSplits` isn't available
> A failed request there **doesn't prove that no split is stuck**. The default executor doesn't register the endpoint. Compare tasks, then take several thread stacks through `/v1/thread` (with permission to read system information) or `jcmd`. Don't change the experimental executor during an incident. See [D9](#where-documentation-and-code-differ-in-484).

### Long GC pauses

- **Symptom:** several queries pause together, workers time out, or major GCs become frequent.
- **First checks:** 1. Find out which servers are affected. 2. Compare GC times with query delays, failed probes and page transport errors. 3. Check the heap after GC, the memory pool and CPU throttling. 4. If GC logs are on, read the pause type and cause.
- **Likely causes:** too much live data, a high allocation rate, too little headroom, large objects or a leak. **If pauses don't match GC,** check other JVM safepoints, CPU throttling and the host.
- **Fixes:** reduce memory-heavy work first. Then use the GC section of [[02 - Memory, the JVM and Spill]]. Change the heap or flags only with evidence, and restart servers in a planned way.
- **Confirm:** under similar load, pauses are shorter and less frequent, and the heap after GC is stable. A restart always empties the heap, so **a healthy heap just after a restart proves nothing**.

### The coordinator is overloaded

- **Symptom:** planning is slow, the Web UI or clients time out, or workers are idle while queries wait.
- **First checks:** 1. Check the coordinator's CPU, throttling, heap after GC and network. 2. Compare analysis and planning times. 3. Count short queries, large plans, splits, large result sets and Web UI or metric requests. 4. Check metastore response times and event listener time. 5. Take three thread stacks.
- **Likely causes:** many queries at once, complicated plans, many splits or partitions, slow metadata, large results, a slow listener or too small a coordinator.
- **Fixes:** limit new queries, then reduce the work that's causing the load. Fix a slow metastore or listener first if it's the cause. Use [[06 - Query Optimization]] for plans and [[03 - Hardware and Sizing on AWS]] for coordinator size. Consider separate clusters using [[07 - Workload Management and Multiple Clusters]]. **More workers can increase coordinator load.**
- **Confirm:** planning and client response times recover at similar load, and coordinator CPU and GC stay healthy.

### A metastore is slow or failing

- **Symptom:** queries spend a long time in analysis or planning, metadata calls fail, or new tables or partitions don't appear.
- **First checks:** 1. Find out which catalogs are affected. Try a small metadata query on a healthy catalog. 2. Check errors, throttling, response times, network, credentials and recent IAM changes. 3. Check how many partitions or tables are requested. 4. Check metadata caches before you treat old data as a service failure.
- **Likely causes:** too many requests, a service limit, a slow database behind Hive Metastore, expired credentials, a network problem or a cache with old data.
- **Fixes:** reduce the number of tables or partitions a query needs, and fix the service or its access. Flush only the affected cache if possible. Use [[08 - Object Storage, File Formats and Caching]] for metastores and caches, and [[13 - Authorization, Secrets and AWS Permissions]] for permissions.
- **Confirm:** planning time and service errors recover, and a fresh metadata read shows the expected data. Test without depending on a warm cache.

To find metrics for your metastore, run `SHOW TABLES FROM jmx.current` and look for `metastore`. With Glue in the Hive connector and default naming, look for `trino.plugin.hive.metastore.glue:type=GlueMetastoreStats,name=<catalog>`. It includes time and failure counts for each call. Hive Metastore uses an object named after `ThriftHiveMetastore`. Other connectors can use other names. These names come from the code.

### Metrics are missing, or a Gateway backend is unhealthy

- **Symptom:** a dashboard is empty, a scrape target is down, or the Gateway marks a working cluster as `UNHEALTHY`.
- **First checks:** 1. Is the scrape target missing, down, or up without the metric you need? 2. For a missing target, check the ServiceMonitor's labels and namespace. 3. For `401` or `403`, check the [endpoint table](#how-metrics-works). 4. Search the raw output for the exact name. 5. For the Gateway, compare its required metrics with that output, and test a real query **directly** on the backend.
- **Likely causes:** wrong selector, access, name, role or exporter, a rejected object pattern, new labels, or a documented name that isn't exported.
- **Fixes:** fix access to or collection of the affected target. Don't make all management endpoints public. For a documented name that isn't exported, choose a tested replacement on purpose and note that it isn't the documented setting.
- **Confirm:** the metric has a recent value on every expected server. Stop one test target to check that its alert fires. For the Gateway, check both a healthy and a failed test backend from **every** replica.

**Documented:** the Gateway's `METRICS` monitor needs at least one active worker by default. It checks this metric:

```yaml
clusterStatsConfiguration:
  monitorType: METRICS
monitor:
  metricMinimumValues:
    trino_metadata_name_DiscoveryNodeManager_ActiveNodeCount: 1
```

This snippet goes in the Gateway configuration. **Documented:** if you set `metricMinimumValues`, your map replaces the default one.

> [!danger] The documented check gives a false UNHEALTHY result with Trino 484
> Trino 484 doesn't export that metric. If it's missing, the Gateway marks the backend as `UNHEALTHY`, **so turning on this check can remove every 484 backend from routing**. Don't turn it on before a test. `INFO_API` is the documented default, but it doesn't check workers. If you need a worker check, read [D11 and D12](#where-documentation-and-code-differ-in-484) and test an override. [[07 - Workload Management and Multiple Clusters]] covers the other monitors.

## Worked examples

> [!info] Illustrative
> These examples were built from chart 1.45.0's templates and values, the Trino 484 and Gateway 22 docs and code, and Airlift 451's exporter. They haven't been run. All thresholds are examples, not measured limits. Check every name on your servers first.

### Example 1: collect metrics with the chart

This example assumes that the coordinator doesn't need a password, for example in a test cluster. The user `metrics` still needs `read` access to system information on **both roles** if you use access control:

```yaml
# helm-values
serviceMonitor:
  enabled: true
  labels:
    release: prometheus
  interval: 30s
  scrapeTimeout: 20s
  openMetrics:
    enabled: true
    username: metrics
additionalConfigProperties:
  - openmetrics.jmx-object-names=java.lang:type=Memory|java.lang:type=Threading|io.trino.filesystem.s3:type=S3FileSystemStats,*
```

Replace `release: prometheus` with a label your Prometheus selects. Helm merges maps, so the default `prometheus: kube-prometheus` label stays too. If the coordinator requires a password, **use TLS and a coordinator-only Secret**, and keep the workers' password empty. If you already have `additionalConfigProperties`, add this line to that list, because Helm replaces lists. Each scrape must finish within `scrapeTimeout`, which can't be longer than the interval.

**How much data is that?** The number of samples a day is `servers × samples per scrape × 86,400 / interval in seconds`. For example, 11 servers with a placeholder of 5,000 samples each, scraped every 30 seconds, produce `11 × 5,000 × 86,400 / 30 = 158,400,000` samples a day. Use a real scrape to find your own number. Drop unused series only after checking that no alert or dashboard uses them.

### Example 2: starter alerts

These rules assume that the Services are named `trino` and `trino-worker`, the catalog is `lake`, and Prometheus keeps the `namespace`, `service` and `pod` labels. Example 1 also needs to be in place. **Change the namespace, names and thresholds to match your cluster.** `max by (namespace)` avoids double counting when two coordinators overlap for a short time, but it also hides which pod reported the value.

```yaml
groups:
  - name: trino-starter
    rules:
      - alert: TrinoCoordinatorMetricsMissing
        expr: absent(trino_execution_name_QueryManager_RunningQueries{namespace="trino", service="trino"})
        for: 3m
      - alert: TrinoScrapeDown
        expr: up{namespace="trino", service=~"trino|trino-worker"} == 0
        for: 3m
      # Documented name. Not exported by default in 484: this rule never fires there.
      - alert: TrinoActiveNodesLowDocumented
        expr: max by (namespace) (trino_failuredetector_name_HeartbeatFailureDetector_ActiveCount{namespace="trino", service="trino"}) < 6
        for: 5m
      # Code-derived name, not the documented metric. Counts active workers.
      - alert: TrinoActiveWorkersLow
        expr: max by (namespace) (trino_node_name_CoordinatorNodeManager_ActiveWorkerCount{namespace="trino", service="trino"}) < 6
        for: 5m
      - alert: TrinoQueueHigh
        expr: max by (namespace) (trino_execution_name_QueryManager_QueuedQueries{namespace="trino", service="trino"}) > 20
        for: 10m
      - alert: TrinoWaitingForWorkers
        expr: max by (namespace) (trino_execution_name_QueryManager_WaitingForResourcesMaxAgeInSeconds{namespace="trino", service="trino"}) > 120
        for: 2m
      - alert: TrinoInternalFailures
        expr: sum by (namespace) (increase(trino_execution_name_QueryManager_InternalFailures{namespace="trino", service="trino"}[10m])) > 3
      - alert: TrinoMemoryKiller
        expr: sum by (namespace) (increase(trino_memory_name_ClusterMemoryManager_QueriesKilledDueToOutOfMemory{namespace="trino", service="trino"}[10m])) > 0
      - alert: TrinoBlockedMemoryNodes
        expr: max by (namespace) (trino_memory_type_ClusterMemoryPool_name_general_BlockedNodes{namespace="trino", service="trino"}) > 0
        for: 2m
      - alert: TrinoMemoryPoolLow
        expr: trino_memory_type_MemoryPool_name_general_FreeBytes{namespace="trino"} / trino_memory_type_MemoryPool_name_general_MaxBytes{namespace="trino"} < 0.10
        for: 10m
      - alert: TrinoFrequentMajorGc
        expr: io_airlift_stats_name_GcMonitor_MajorGc_FiveMinutes_count{namespace="trino"} > 2
        for: 2m
      - alert: TrinoS3Throttling
        expr: sum by (namespace) (rate(JMX_io_trino_filesystem_s3_NAME_lake_TYPE_S3FileSystemStats_ATTRIBUTE_Total_ThrottlingExceptions_TotalCount{namespace="trino"}[5m])) > 1
        for: 5m
      - alert: TrinoS3MetricMissing
        expr: absent(JMX_io_trino_filesystem_s3_NAME_lake_TYPE_S3FileSystemStats_ATTRIBUTE_Total_ThrottlingExceptions_TotalCount{namespace="trino"})
        for: 10m
```

> [!warning] The documented active-node alert does nothing on a default 484 cluster
> `TrinoActiveNodesLowDocumented` uses the OpenMetrics form of the documented JMX name. By default, **484 doesn't export it, so the alert can't fire**, even if every worker is lost. `TrinoActiveWorkersLow` uses another metric, whose name comes from the code. Also compare ready pods with their expected number, for example with your Kubernetes metrics. See [D3](#where-documentation-and-code-differ-in-484).

Don't rely on the last known value if a scrape fails. `up` can be `1` even when one metric is missing, so this example also checks for two key names. A target that was never found has no `up` value, and one that has disappeared has no current one. Compare the number of `up` targets with the expected number of pods. `absent()` is empty if even one matching series exists, so it can't tell you that a single worker is missing. If you scale to zero on purpose, adjust these alerts.

**Every threshold here is a rule of thumb. Here is why, and how to test each one:**

| Alert | Why this value | How to choose yours and test it |
|---|---|---|
| Missing metrics and scrapes: `3m`, or `10m` for S3 | `3m` is several 30 s scrapes, so one failed scrape doesn't alert. S3 gets longer because a catalog may start late. | Choose how long you can go without monitoring, then block one test target. |
| Active nodes or workers: fewer than 6 for 5 minutes | Example for a cluster that needs at least 6 workers | Use the fewest workers that can meet your targets, not the normal autoscaling size. Include startup time, then test losing a worker. |
| Queue: more than 20 for 10 minutes | Example for a cluster where a short queue is normal | Compare queue length and wait time with your targets on normal and peak days. Use per-group limits for important groups. Test with controlled load. |
| Waiting for workers: oldest more than 120 s | Example of a delay that users would notice | Stay below `query-manager.required-workers-max-wait`, but allow for normal startup. Test with a worker group that takes too long to start. |
| Internal failures: more than 3 in 10 minutes | Ignores a single failure | Measure failures per hour and per finished query. A quiet cluster may need an alert for one. A busy one needs a ratio. Test with old incident data. |
| Memory killer: any kill in 10 minutes | Each kill needs a look, although not always someone woken at night. | Raise it only if your owners accept some kills. Test with old incident data. |
| Blocked memory nodes: any for 2 minutes | Short peaks can clear, while longer ones stop queries. | Compare how long they last with user delays. Test with a memory-heavy workload in a test cluster. |
| Free pool memory: below 10% for 10 minutes | An early warning. It isn't a failure on its own, and `FreeBytes` has already had revocable memory subtracted, although Trino may be able to free some of it. | Use a value that gives you time to act before nodes are blocked. Compare it with blocked nodes and slow queries. |
| Major GC: more than 2 | The Gateway docs use `2` as their example maximum. This count fades over time, so it isn't an exact five-minute total. | Find your normal value and compare it with pauses and delays. Test in a test cluster with heavy memory use. |
| S3 throttling: more than 1 per second for 5 minutes | Ignores a few throttling errors, which can happen normally. | Measure the number **and** the share of calls on a busy day. Compare with query time. Replay old data instead of throttling production. |

Use the alerts for the documented failure counters together with a check that the metric exists. After a coordinator restart, its counters start again. `increase()` handles that, but work between the last scrape and the restart can be missed.

### Example 3: send completed events over HTTP

```yaml
# helm-values
eventListenerProperties:
  - event-listener.name=http
  - http-event-listener.log-completed=true
  - http-event-listener.connect-ingest-uri=https://events.example.com/trino
  - http-event-listener.connect-retry-count=3
  - http-event-listener.connect-retry-delay=1s
  - http-event-listener.connect-backoff-base=2
  - http-event-listener.connect-max-delay=10s
```

The default retry count is `0`. This example makes up to `1 + 3 = 4` attempts. The delays before the retries are about 1, 2 and 4 seconds, or `1 + 2 + 4 = 7` seconds in total, plus the time taken by each request. **Rule of thumb:** start with a small number of retries to get past short failures. Test an outage at your peak query rate and check the coordinator's memory, because waiting events use it. More retries can delay new events and still don't guarantee delivery. For a missing event, check both the listener's error log and the receiver.

## Recommended starting points

| Area | Starting point | Why, and how to test it |
|---|---|---|
| Metrics | Collect `/metrics` from **each** server every 30 seconds, as the chart does. | **Rule of thumb:** this gives enough detail for incidents without too much data. Check scrape time and size, then stop one target in a test. |
| Access | Use a separate user with only `read` access to system information. | **Rule of thumb:** this limits the damage if its credentials leak. Check that it can read metrics but can't shut down a worker. Test query access separately. |
| Added metrics | Add only the JVM and catalog objects that you use. | **Rule of thumb:** this limits series and failed scrapes. Compare output size and time before and after. |
| Alerts | Start with user impact, missing data, workers, the queue, memory and GC. Send early warnings to a chart or ticket. | **Rule of thumb:** this helps people trust urgent alerts. Compare each alert with past incidents and remove those that never lead to action. |
| Query history | Send completed events to a separate, protected system. Add created events if you need to find queries that never finished. | **Rule of thumb:** in-memory history is lost at a restart. Stop the receiver in a test and measure missing events. |
| Traces | Off, or sampled at 10%, until you need them | **Rule of thumb:** this controls load and data exposure. Compare how often you find a useful trace with the cost. |
| Logs | Store logs from every container outside the pod. Keep them for at least as long as it takes to notice and investigate an incident. | **Rule of thumb:** pod logs can disappear. Replace a test pod, then find its earlier logs. |
| Incident access | Keep a separate administrator path and resource group. | **Rule of thumb:** a full queue can block your checks. Test it while the normal queue is full. |
| Gateway health | Don't turn on the documented `METRICS` default with 484 before you test it. | The warning above explains the false `UNHEALTHY` result. Test at least one good and one failed backend. |

## Failure modes

Monitoring can fail too. Problems with Trino itself are in the [playbooks](#playbooks).

| Symptom | Likely cause | Fix |
|---|---|---|
| ServiceMonitors exist, but there are no targets | Prometheus doesn't select their label or namespace. | Match the labels and namespaces in the Prometheus configuration. |
| Workers return `401`, but the coordinator works | A password was sent to the workers. | Use an empty worker password, or configure authentication there. |
| Scrapes return `403` | The user can't read system information, or plain HTTP sign-in isn't allowed. | Read the error, then fix the rule or scheme. |
| Every scrape fails after adding JMX objects | A pattern matched an object with `_` in its domain, or the response became too large or slow. | Remove the new pattern. Add and test smaller ones. |
| The active-node chart is empty and its alert never fires | The documented failure detector object isn't exported by default. | Follow the warnings and D3. Check worker pods and nodes too. |
| The running-splits chart is empty | The documented executor object isn't exported by default. | Use D4 and check the name on every server. |
| `/v1/maxActiveSplits` isn't found | The default executor doesn't register the documented endpoint. | Take several thread stacks and compare tasks. See D9. |
| An alert on a documented `FiveMinute.Count` value has no OpenMetrics data | `/metrics` exports one total for these counters. | Use `increase()` or `rate()` on the total after you check its name. See D2. |
| The Gateway marks every 484 backend as `UNHEALTHY` with its documented metric | The metric is missing. Access or labels can also cause this. | Test a query directly, then use the [Gateway playbook](#metrics-are-missing-or-a-gateway-backend-is-unhealthy). |
| A query is missing from the Web UI | It expired, the coordinator restarted, the user can't see it, or it ran on another backend. | Check event history and the Gateway's records. |
| Some query events are missing | Retries ran out, a send failed, an insert failed or the coordinator stopped. | Compare listener errors with the receiver, and created with completed events. |
| The coordinator doesn't start after a listener change | Bad settings, a missing plugin, or a Kafka or MySQL target that isn't available | Read the startup log, and fix or roll back the change. Check audit rules before allowing startup without history. |
| Query events are late, and the coordinator is busy | A listener is slow. With MySQL, the database may be slow. | Check `QueryCompletedTime`, thread stacks and the target. |
| Trino doesn't start after adding annotations | An unknown name, such as `node.annotations-file` | Find the name in the startup error. See D5. |

## Debugging

Start with the [first-response checklist](#first-response-checklist), then choose a [playbook](#playbooks).

### Check a metric name

1. **Find the object.** Use an approved JMX tool or catalog on the correct role. Check that it exists, even if the docs list it.
2. **Find the exact exported name** in that server's raw `/metrics`. Trino's own objects and added JMX objects use different formats.
3. **Check its type and unit.** Some totals are exported as gauges. `ExecutionTime` and the listener times are in milliseconds. GC times are in seconds.
4. **Check its source.** The coordinator and workers don't export the same objects. Decide whether to use a sum, the highest value or one pod's value.
5. **Test both cases:** a value that should trigger the alert, and a missing metric.

This example reads one metric. It hasn't been run. It assumes a local, approved connection to a server that doesn't need a password:

```bash
curl -sS -H 'X-Trino-User: metrics' --get --data-urlencode 'name[]=trino_execution_name_QueryManager_RunningQueries' http://localhost:8080/metrics
```

Don't put passwords on the command line, where shell history or process lists can show them. An empty filtered result can mean a wrong name or role, so check the full output too.

### Where documentation and code differ in 484

The main text follows the docs. Documentation paths are under `docs/src/main/sphinx/` in the Trino repository. `main/` means `core/trino-main/src/main/java/io/trino/`.

| Topic | What the docs say (page) | What the code does (path) | What it means for you |
|---|---|---|---|
| **D1.** `RunningQueries` | Active queries, executing or queued (`admin/jmx.md`) | Counts only queries in the `RUNNING` state (`main/dispatcher/DispatchManager.java`). `QueuedQueries` is separate. | A low value doesn't prove the queue is empty. Check both. |
| **D2.** Recent counts | Lists values such as `FailedQueries.FiveMinute.Count` (`admin/jmx.md`) | They exist in JMX. On `/metrics`, each `CounterStat` becomes one total since startup (Airlift 451 `OpenMetricsCollector.java` and `types/Counter.java`). | Don't look for a five-minute counter on `/metrics`. Use `increase()` or `rate()`. |
| **D3.** Active nodes | `trino.failuredetector:name=HeartbeatFailureDetector`, `ActiveCount` (`admin/jmx.md`) | The object exists only with `discovery.type=AIRLIFT_DISCOVERY`. The default is `ANNOUNCE` (`main/node/NodeInventoryConfig.java`, `NodeManagerModule.java` and `AirliftNodeInventoryModule.java`). By default, the code exports `CoordinatorNodeManager`, including `ActiveWorkerCount`. | **No data, and alerts that never fire.** Don't change discovery just for a metric. |
| **D4.** Active worker threads | `RunningSplits` on `trino.execution.executor:name=TaskExecutor` (`admin/properties-task.md`) | By default, the code exports `trino.execution.executor.dedicated:name=ThreadPerDriverTaskExecutor`, with `TotalRunningSplits`, `TotalRunningLeafSplits` and `TotalPendingLeafSplits` (`main/server/ServerMainModule.java` and `main/execution/executor/dedicated/ThreadPerDriverTaskExecutor.java`). The older executor is exported as `TimeSharingTaskExecutor`, not `TaskExecutor`. | **No data.** The new values count splits, not exactly the same thing as active threads. |
| **D5.** Log annotations | `log.annotation-file` (`admin/properties-logging.md`). `admin/logging.md` shows both `node.annotations-file` and `node.annotation-file`. | `node.annotation-file` is the current name, and `log.annotation-file` is an older name for the logging setting (Airlift 451 `LoggingConfiguration.java` and `NodeConfig.java`). `node.annotations-file` isn't defined. | The reference page's name works. **`node.annotations-file` stops startup.** `node.annotation-file` also adds labels to all metrics. |
| **D6.** HTTP listener retries | Retries server errors, defined as status 500 or higher (`admin/event-listeners-http.md`) | Also retries `408`, `429` and connection failures, up to the configured count (`plugin/trino-http-event-listener/.../HttpEventListener.java`) | The receiver may get more attempts than expected. It should handle duplicate events. |
| **D7.** OpenLineage query types | `DELETE`, `INSERT`, `MERGE`, `UPDATE` and `ALTER_TABLE_EXECUTE` (`admin/event-listeners-openlineage.md`) | Also includes `DATA_DEFINITION` (`plugin/trino-openlineage/.../OpenLineageListenerConfig.java`) | You may get events for definition changes too. Set the list if it matters. |
| **D8.** Kafka event anonymization | The Kafka page says it anonymizes the event data (`admin/event-listeners-kafka.md`). The 394 release notes mention only anonymized query plans (`release/release-394.md`). | Anonymizes the text and JSON plans only (`main/event/QueryMonitor.java` and `KafkaEventListener.java`) | **SQL and other fields can still be readable.** Protect and filter the data. |
| **D9.** Long-running splits | Prints call stacks at `/v1/maxActiveSplits` and generates JMX metrics (`admin/properties-task.md`) | The endpoint and its JMX object are registered only for the older time-sharing executor (`main/server/ServerMainModule.java` and `TaskExecutorResource.java`). The default executor doesn't register them. | **A missing endpoint doesn't prove that nothing is stuck.** Use task details and thread stacks. |
| **D10.** `task.interrupt-stuck-split-tasks-timeout` | `10m` (`admin/properties-task.md`) | `15m` (`main/execution/TaskManagerConfig.java`) | Don't expect a task to be stopped at the documented default. Check your startup configuration. |
| **D11.** Gateway health metric | `trino_metadata_name_DiscoveryNodeManager_ActiveNodeCount: 1` (Gateway `docs/installation.md`) | Gateway 22 uses that name, but 484 exports `trino_node_name_CoordinatorNodeManager_ActiveNodeCount` (`MonitorConfiguration.java`, `ClusterStatsMetricsMonitor.java` and `main/node/CoordinatorNodeManager.java`). | **Healthy 484 backends become `UNHEALTHY`.** Check any replacement and its threshold on a test backend. |
| **D12.** What the Gateway counts | At least one active **worker** (Gateway `docs/installation.md`) | In 484, the closest match, `ActiveNodeCount`, counts all active nodes, including coordinators (`main/node/CoordinatorNodeManager.java`). `trino_node_name_CoordinatorNodeManager_ActiveWorkerCount` subtracts the active coordinators. | With `ActiveNodeCount` and a minimum of `1`, **a cluster with no workers can look healthy**. If you override the check, test the worker count and set your real minimum. |
| **D13.** Memory pools in JMX | Sample output shows the `general`, `reserved` and `system` pools (`connector/jmx.md`) | Exports only `general` (`main/memory/LocalMemoryManagerExporter.java` and `ClusterMemoryManager.java`) | Don't alert on the other pools. They have no data. |
| **D14.** Adding JMX objects | `openmetrics.jmx-object-names` (`admin/openmetrics.md`) | The current name is `metrics.jmx-object-names`. The documented name still works as an older name (Airlift 451 `MetricsConfig.java`). | You can use the documented name with 484. Check it when you upgrade. |
| **D15.** Time values on `/metrics` | Sample output shows gauges such as `_Min`, `_P25` and `_P90` (`admin/openmetrics.md`) | Time values are summaries with `_count`, `_sum` and `quantile` labels for 0.5, 0.75, 0.9, 0.95 and 0.99. There is no minimum or P25 (Airlift 451 `types/Summary.java`). | Queries based on the sample names return no data. |
| **D16.** `BLOCKED` queries | A possible query state (`admin/web-interface.md`) | It isn't in the engine's `QueryState`, which `system.runtime.queries` uses. Blocked work is shown separately, for example by `FullyBlockedQueries` (`main/execution/QueryState.java` and `main/dispatcher/DispatchManager.java`). | A SQL filter for `state = 'BLOCKED'` finds nothing, **even when queries are blocked**. |

## Checklist

Before an incident:

- [ ] Prometheus scrapes every coordinator and worker directly, and the number of targets matches the number of pods.
- [ ] The metrics user can only read system information, and `management.user` isn't set without a security review.
- [ ] Every alert and dashboard name exists in the raw output of the right role.
- [ ] Nobody relies on D3, D4 or D9 alone to decide that the cluster is healthy.
- [ ] If the Gateway uses `METRICS`, every replica has been tested with good and failed backends. The documented default isn't used untested with 484.
- [ ] Missing metrics and missing targets trigger alerts, and each alert has an owner, a tested threshold and a playbook.
- [ ] Logs and query history are stored outside the pods, with limited access and a set retention time.
- [ ] Failed, slow and missing event delivery has been tested. Audit needs are covered.
- [ ] The Kafka listener's anonymization isn't treated as full data protection.
- [ ] The administrator's access works when normal queues are full.

During and after an incident:

- [ ] The time, impact, query IDs, recent changes and evidence are saved before any restart.
- [ ] The waiting point and the first failure are known, or marked as unknown.
- [ ] One change was made at a time, and any interrupted writes were checked before a retry.
- [ ] The original signal recovered under similar load, and stayed healthy long enough.
- [ ] The cause, the fix, and any missing alert or evidence are written down. Sensitive evidence is removed when it's no longer needed.

## Sources

Read 2026-12-01, at the pinned tags unless noted.

**Trino 484 documentation** (`docs/src/main/sphinx/`): `admin/jmx.md`, `admin/openmetrics.md`, `admin/opentelemetry.md`, `admin/logging.md`, `admin/properties-logging.md`, `admin/properties-task.md`, `admin/properties-query-management.md`, `admin/web-interface.md`, `admin/tuning.md`, `admin/event-listeners-http.md`, `admin/event-listeners-kafka.md`, `admin/event-listeners-mysql.md`, `admin/event-listeners-openlineage.md`, `develop/event-listener.md`, `connector/jmx.md`, `connector/system.md`, `object-storage/file-system-cache.md` and `security/file-system-access-control.md`.

**Trino Gateway 22:** `docs/installation.md`, and `MonitorConfiguration.java` and `ClusterStatsMetricsMonitor.java` in `gateway-ha`.

**Trino 484 code:**

- Metrics and nodes: `PrefixObjectNameGeneratorModule.java`, `JmxNamingConfig.java`, `Server.java`, `ServerMainModule.java`, `CoordinatorModule.java`, `DispatchManager.java`, `QueryManagerStats.java`, `QueryState.java`, `ClusterSizeMonitor.java`, `SqlTaskManager.java`, `SqlTaskIoStats.java`, `ClusterMemoryManager.java`, `ClusterMemoryPool.java`, `MemoryPool.java`, `LocalMemoryManagerExporter.java`, `NodeManagerModule.java`, `NodeInventoryConfig.java`, `AirliftNodeInventoryModule.java`, `FailureDetectorModule.java`, `HeartbeatFailureDetector.java`, `CoordinatorNodeManager.java`, `ThreadPerDriverTaskExecutor.java`, `TimeSharingTaskExecutor.java`, `TaskExecutorResource.java`, `TaskManagerConfig.java` and `BlockEncodingSimdSupport.java`.
- Access: `ServerSecurityModule.java`, `AuthenticationFilter.java`, `InsecureAuthenticator.java`, `ResourceSecurityDynamicFeature.java`, `SecurityConfig.java` and `FileBasedSystemAccessControl.java`.
- Connectors: `ConnectorObjectNameGeneratorModule.java`, `S3FileSystemStats.java`, `AwsSdkV2ApiCallStats.java`, `AwsSdkV2HttpClientStats.java`, `AlluxioCacheStats.java`, `AlluxioBlobCacheManager.java`, `GlueMetastoreStats.java`, `GlueMetastoreModule.java`, `ThriftMetastoreModule.java` and `FileSystemExchangeModule.java`.
- Events: `EventListenerManager.java`, `EventListenerModule.java`, `QueryMonitor.java`, the event classes in `io.trino.spi.eventlistener`, the four listener plugins, and the server's `trino.xml` package list.

**Libraries:** Airlift 451 source files from Maven Central, modules `metrics`, `openmetrics`, `stats`, `jmx`, `log-manager`, `opentelemetry` and `tracing`, plus `NodeConfig.java` and `NodeInfo.java`. Airbase 418 sets jmxutils 1.29. Its published source package leaves out the naming classes, and its GitHub repository has no 1.29 tag. Those naming rules were read from the published 1.29 binary: <https://repo1.maven.org/maven2/org/weakref/jmxutils/1.29/>.

**Helm chart 1.45.0:** `values.yaml`, and the templates `_helpers.tpl`, `servicemonitor-coordinator.yaml`, `servicemonitor-worker.yaml`, `secret-servicemonitor.yaml`, `configmap-coordinator.yaml`, `configmap-worker.yaml`, `configmap-jmx-exporter.yaml`, `deployment-coordinator.yaml`, `deployment-worker.yaml`, `service-coordinator.yaml` and `service-worker.yaml`.

> [!question] Verify against current documentation
> Check how your Prometheus and Prometheus Operator versions handle OpenMetrics names and target labels. Their documentation and behaviour weren't checked for this file. Check the starter alerts in a test Prometheus before you use them.

## Self-check questions

1. Why should you save evidence before restarting a coordinator or worker?
2. A chart of the documented `HeartbeatFailureDetector` `ActiveCount` is empty. What does that tell you?
3. What does the Gateway's documented default `METRICS` check require, and what happens with Trino 484?
4. What do the docs say `/v1/maxActiveSplits` does? What if it isn't found on a default 484 server?
5. The documented JMX value is `FailedQueries.FiveMinute.Count`. What can you use on `/metrics`?
6. A worker scrape returns `401`, but the coordinator's works. What should you check first? What about a `403` with `Management only resource`?
7. Does a listener error while Trino is running make the query fail? Can history be lost?
8. `RequiredWorkers` is `0`. Is the cluster idle?

> [!success]- Answers
> 1. A coordinator restart fails its running queries and clears its in-memory history. A worker restart can fail work, and its counters and thread stacks are lost. Pod logs can be lost as well.
> 2. It says nothing about worker health. The docs list the metric, but 484 doesn't export it by default (D3). Check nodes, pods and scrape targets, and make sure a missing metric triggers an alert.
> 3. The docs require `trino_metadata_name_DiscoveryNodeManager_ActiveNodeCount` to be at least `1`, described as at least one active worker. Trino 484 doesn't export it, so the Gateway marks the backend as `UNHEALTHY` even if it works (D11). Test any override, because the closest match also counts coordinators (D12).
> 4. It prints call stacks for splits that run longer than the warning threshold. On a default 484 server, the endpoint isn't registered (D9). That doesn't prove that nothing is stuck, so compare tasks and take several thread stacks.
> 5. Use `increase()` or `rate()` on `trino_execution_name_QueryManager_FailedQueries` after checking its name. `/metrics` exports one total since startup (D2).
> 6. For `401`, check whether a password was sent to a worker without password authentication. For that `403`, check the user's permission to read system information on that worker.
> 7. The query doesn't fail because of the error. Trino logs it and calls the next listener. The event can be lost. A slow listener can also keep coordinator threads busy.
> 8. Not necessarily. It only covers queries still waiting for workers, so queries can be running.

**Next:** [[15 - Trino and Its Neighbours]]
