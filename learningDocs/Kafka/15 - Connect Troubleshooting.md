#kafka #connect #operations

# Connect Troubleshooting

> [!abstract] What you will learn
> - A one-page first response for any Kafka Connect incident, and the evidence to save before anyone restarts, resets or deletes anything.
> - Which restarts, resets and deletions make an incident worse, and why.
> - The REST endpoints that diagnose a connector (status, config, tasks, offsets, restart with `includeTasks` and `onlyFailed`, and `/admin/loggers` with its `scope`), with what each one really does in Kafka 4.3.2.
> - The Connect metrics worth alerting on and watching, by group, with their Prometheus names in both Strimzi 1.3.1 metrics modes, and two gaps in what the common alerts catch.
> - The log lines worth searching for, quoted from the 4.3.2 code and the connectors' code.
> - Thirteen playbooks, each from symptom to first checks, likely causes, fixes and how to confirm the fix: failed tasks, silent connectors, sink lag, rebalance storms, crash-looping or OOM-killed workers, serialization errors, dead letter queues, duplicates and gaps, lost source positions, plugin conflicts, offset changes, S3 small or late files, and Debezium slot growth; plus pointers for MirrorMaker 2 and for two Connect clusters merged by a shared group ID.
> - Where the Kafka and Strimzi documentation and code disagree on things that matter in an incident.

## Summary

This is the start-here file for a Kafka Connect incident on Strimzi 1.3.1 and Kafka 4.3.2 on EKS (Amazon Elastic Kubernetes Service, the managed Kubernetes of AWS, Amazon Web Services). It does not repeat how Connect works. [[08 - Connect Architecture]] explains workers, tasks, rebalances and states; [[09 - Connect Data Handling]] converters, transforms and the dead letter queue; [[10 - Connect Delivery Guarantees]] offsets; [[11 - Running Connect]] the Strimzi resources and the REST API (an interface of plain HTTP requests); [[12 - Change Data Capture with Debezium]], [[13 - The S3 Sink in Depth]] and [[14 - Other Common Connectors]] the connectors; [[17 - Replication Between Clusters]] MirrorMaker 2, which runs on Connect. This file links to their detail and adds the incident view: what to look at first, in which order, and what not to touch.

Three rules carry most incidents:

1. **Save the evidence before you restart.** A restart replaces the stack trace in the status topic, moves tasks to other workers, resets task metrics, and on Kubernetes can lose the log of the crashed container. Two minutes spent saving status, offsets, logs and metrics usually decide whether the cause is ever found.
2. **Know what a restart does not fix.** Connect never restarts failed tasks by itself, a rebalance does not restart them either, and a plain `POST /connectors/{name}/restart` restarts only the connector instance, not its tasks. Bad data, a lost source position or a missing plugin come back after every restart.
3. **Never reset offsets, drop a replication slot or delete a connector as a first move.** Each of these can turn a delay into a permanent gap or a large replay. They are sometimes the right fix, but only as a decision with its cost written down.

The monitoring part has two findings that change what to alert on. In the 4.3.2 code a task that fails while it is being created, for example because its converter class is missing after an image change, is not counted by `connector-failed-task-count`, and a connector whose class cannot be loaded has no `connector-metrics` status at all, so the two Connect alerts in Strimzi's examples (and in [[19 - Security, Monitoring and the Wider Family]]) stay silent; the `task-startup-failure-total` and `connector-startup-failure-total` counters catch these. And with Strimzi's `strimziMetricsReporter` mode, the default allow list for Connect leaves out the source task and sink task metric groups.

## How to use this file

Start with [First response](#first-response-the-one-page-checklist) and [Evidence to collect before restarting anything](#evidence-to-collect-before-restarting-anything). Then go to the playbook whose symptom matches. Use [The diagnostic toolkit](#the-diagnostic-toolkit) as reference while you work.

This file uses the Kafka glossary in [[01 - How Kafka Works]] and the Connect glossary in [[08 - Connect Architecture]] (worker, connector, task, plugin, converter, transform (SMT, single message transform), config provider, source offset, sink offset, offset topic, config topic, status topic, herder, Connect leader, rebalance, scheduled rebalance delay, target state, runtime state, sink consumer group) with exactly those meanings, plus the terms of [[09 - Connect Data Handling]] (error tolerance, dead letter queue (DLQ), errant record reporter), [[10 - Connect Delivery Guarantees]] (in-flight record, committable source offset) and [[11 - Running Connect]] (`KafkaConnect`, `KafkaConnector`, connector resources mode). It adds these:

| Term | Meaning in this series |
|---|---|
| Incident | Any situation where a connector does not move the data it should, or moves wrong data. |
| Evidence bundle | The set of status responses, configurations, offsets, logs, metrics and Kubernetes events saved before any change is made. |
| Playbook | A fixed path from a symptom to first checks, likely causes, fixes and the check that proves the fix. |
| Worker group rebalance | A rebalance of the Connect cluster's own group (`group.id`), which moves connectors and tasks between workers ([[08 - Connect Architecture]]). |
| Sink group rebalance | A rebalance of one sink connector's consumer group `connect-<connector>`, which moves topic partitions between that connector's tasks ([[03 - Consumers and Groups]]). |
| Container OOM kill | The kernel kills the worker container because it used more memory than its Kubernetes limit. Kubernetes shows reason `OOMKilled` and exit code 137. OOM means out of memory. |
| Heap OutOfMemoryError | The JVM (Java virtual machine, the worker process) cannot allocate an object inside its heap. A Java error, not a kill: the process keeps running unless told to exit. |
| Metrics mode | Strimzi's `metricsConfig.type`: `jmxPrometheusExporter` or `strimziMetricsReporter` ([[19 - Security, Monitoring and the Wider Family]]). JMX (Java Management Extensions) is the JVM's management interface that holds the metrics; each metric lives in an MBean (managed bean, a named JMX object). |

Other abbreviations used below: S3 (Amazon Simple Storage Service, the object store), JSON (JavaScript Object Notation, a plain-text data format), DNS (Domain Name System, the name service that turns host names into addresses), CPU (processor), GC (garbage collection, the JVM freeing unused heap memory), SDK (software development kit, here the AWS client library a connector uses), CRD (custom resource definition, the schema of a Strimzi resource), ACL (access control list, Kafka's permission rules), WAL and LSN (PostgreSQL's write-ahead log and a position in it, log sequence number).

All commands in this file are examples to read, not to run against a live system from this page. Host names use `example.com`. On Strimzi the REST API of a Connect cluster named `data-connect` in namespace `kafka` is `http://data-connect-connect-api.kafka.svc:8083`, which load-balances across workers; one worker is reached through its pod DNS name, for example `data-connect-connect-0.data-connect-connect.kafka.svc:8083` ([[11 - Running Connect]]).

## First response: the one-page checklist

```mermaid
flowchart TD
  A["Alert or report"] --> B["1. Scope: which Connect cluster, which connectors, since when?"]
  B --> C["2. Save the evidence bundle (next section)"]
  C --> D{"Any task or connector FAILED?"}
  D -- "yes" --> E["Read the trace: first and last Caused by"]
  E --> F["Playbook: FAILED task"]
  D -- "no" --> G{"Workers restarting or not Ready?"}
  G -- "yes" --> H["Playbook: worker keeps restarting or OOMKilled"]
  G -- "no" --> I{"Rebalance count rising?"}
  I -- "yes" --> J["Playbook: repeated rebalances"]
  I -- "no" --> K{"Data moving? (record counters, lag)"}
  K -- "no" --> L["Playbook: RUNNING but no data"]
  K -- "slowly" --> M["Playbook: sink lag growing"]
  K -- "yes, but wrong" --> N["Playbooks: serialization, DLQ, duplicates or missing data"]
```

The checklist, in order. Each step takes a minute or two.

1. **Scope.** Which Connect cluster, which connectors, which tasks, since when. Is it one connector (usually its data, its target or its configuration) or all connectors on the cluster (usually the workers, Kafka or the network)? Did anything change: a deployment, a `KafkaConnect` or `KafkaConnector` edit, an image, a certificate, a database failover, an AWS permission?
2. **Freeze automation if it would destroy evidence.** If Strimzi's `autoRestart` ([[11 - Running Connect]]) would restart a failed connector before you have read it, annotate the `KafkaConnector` with `strimzi.io/pause-reconciliation: "true"` for the duration of the investigation, and remove it afterwards. Note that this also stops Strimzi from applying any change you make to that resource.
3. **Save the evidence bundle** ([next section](#evidence-to-collect-before-restarting-anything)).
4. **Read the state.** `GET /connectors?expand=status` once for the whole cluster. For each task: state, `worker_id`, and for `FAILED` the first and last "Caused by" of the `trace`. Compare every `worker_id` with the live pods: a `RUNNING` task on a pod that no longer exists is stale ([[08 - Connect Architecture]]).
5. **Read the workers.** Pod restarts and their reasons, `Ready` state, and the last 15 minutes of each worker's log searched for the lines in [Log lines worth searching for](#log-lines-worth-searching-for).
6. **Read the metrics.** Rebalance count, failed and startup-failed tasks, record counters, error counters, sink lag. See [Metrics that matter](#metrics-that-matter).
7. **Check the other side.** The outside system's health and its own view of the connector: the database's replication slot or binlog, the S3 bucket's newest objects, the search cluster's rejections, AWS CloudTrail for denied calls.
8. **Pick a playbook** and follow its "first checks" before changing anything.
9. **Write down the decision** before any restart, reset or deletion: what it will do to offsets and data, using [When a restart or reset makes things worse](#when-a-restart-or-reset-makes-things-worse).
10. **Confirm the fix** with the playbook's own check, not with "the task shows RUNNING". Then remove `pause-reconciliation` if you set it.

## Evidence to collect before restarting anything

| Evidence | How to get it (example) | Why a restart loses it |
|---|---|---|
| Status of every connector and task, with traces | `curl -s http://data-connect-connect-api.kafka.svc:8083/connectors?expand=status` | A restart overwrites the status record and its `trace` in the status topic. `?expand=status` is accepted by `ConnectorsResource.listConnectors` in 4.3.2 but is not in the user guide's endpoint list ([[11 - Running Connect]]). |
| Stored connector configuration | `GET /connectors/{name}/config`; the `KafkaConnector` YAML with `status` | Strimzi may reapply the resource; a hand edit made through REST is reverted at the next reconciliation in connector resources mode. |
| Task configurations | `GET /connectors/{name}/tasks` | New task configurations are written on reconfiguration. They show what each task was really told (topics, tables, partitions). Treat the output as sensitive: it can hold derived secrets ([[09 - Connect Data Handling]]). |
| Committed offsets | `GET /connectors/{name}/offsets` | Commits continue after a restart; you lose the "before" position needed to judge duplicates or gaps ([[10 - Connect Delivery Guarantees]]). |
| Sink group detail | `kafka-consumer-groups.sh --bootstrap-server <host:9093> --command-config admin.properties --describe --group connect-<name> --members --verbose`, then the same without `--members` for per-partition lag | Partition ownership changes with every task restart. |
| Worker logs, all pods, including the previous container | `kubectl -n kafka logs data-connect-connect-0 --since=1h`; add `--previous` for a container that restarted | A second restart of the same container loses the previous log unless your cluster ships logs elsewhere. |
| Pod state and events | `kubectl -n kafka get pods -l strimzi.io/cluster=data-connect -o wide`, `kubectl -n kafka describe pod <pod>`; look at `lastState.terminated.reason` and `exitCode` | Events expire; a rescheduled pod gets a new name and node. |
| Worker health | `GET /health` on each pod: the body says `healthy`, `starting` or `unhealthy`, with the stage the worker is stuck in (`RootResource.healthCheck`) | Answers "what is this worker doing" only while it is in that state. |
| Metrics around the start | Dashboards or a Prometheus range query for the metrics in this file, from one hour before the first symptom | Task metrics restart from zero when a task restarts. |
| Outside system | Database slot or binlog state ([[12 - Change Data Capture with Debezium]]); newest S3 objects and in-progress multipart uploads ([[13 - The S3 Sink in Depth]]); CloudTrail denied calls | A reconnect can change the slot's state; the next upload changes the bucket listing. |
| Plugins actually loaded | `GET /connector-plugins?connectorsOnly=false` on each pod (not through the service), and the `KafkaConnect` `status.connectorPlugins` | A rollout can leave workers with different images; the answer depends on which worker you ask ([[11 - Running Connect]]). |
| Changes | Git history of the `KafkaConnect` and `KafkaConnector` resources, Cluster Operator log lines for the resource ([[11 - Running Connect]]) | Not lost, but forgotten. |

Save the bundle in a ticket or a private bucket, not in a chat channel: status traces, task configurations and DLQ headers can contain personal data or credentials ([[09 - Connect Data Handling#Where secrets can still leak]]).

## When a restart or reset makes things worse

| Action | What it does that people do not expect | When it makes things worse | Do instead |
|---|---|---|---|
| Restart a worker pod (`kubectl delete pod`) | Stops every task on that pod; if the pod was not the Connect leader, its tasks stay unassigned until the scheduled rebalance deadline, up to `scheduled.rebalance.max.delay.ms` (default 300000 ms, five minutes) ([[08 - Connect Architecture]], worked example 2) | Debezium tasks then read nothing for minutes, and the PostgreSQL slot keeps WAL for them; sink groups rebalance | Restart the single connector or task through REST or the Strimzi annotation. Restart a pod only for a worker-level problem. |
| `POST /connectors/{name}/restart` with no parameters | Restarts only the connector instance. `FAILED` tasks stay `FAILED` | You believe you restarted the task; nothing changes | `POST /connectors/{name}/restart?includeTasks=true&onlyFailed=true` (details below). |
| Restart a task that failed on bad data with `errors.tolerance=none` | The task starts from the same committed offset and fails on the same record | With a DLQ configured, each restart writes another copy of the record to the DLQ ([[09 - Connect Data Handling]]); `autoRestart` keeps doing it | Fix the cause or decide to skip the record first (playbook below). |
| Restart Debezium during an initial snapshot | Initial snapshots are not resumable ([[12 - Change Data Capture with Debezium]]) | The snapshot starts again from zero, with its database load and locks | Let the snapshot finish; for large tables use incremental snapshots. |
| Change a Confluent S3 sink's rotation, partitioner or format while objects are open | Rebuilt objects get different boundaries and names ([[13 - The S3 Sink in Depth]]) | Duplicates in the bucket; exactly-once is lost for that window | Change these only when the connector has finished its open objects, or accept duplicates. |
| `DELETE /connectors/{name}/offsets` on a sink | Deletes the sink group; every partition restarts at `earliest` | The sink re-writes everything still retained in its topics ([[10 - Connect Delivery Guarantees]]) | Use `PATCH` with explicit offsets, and only after saving a `GET`. |
| Reset a source connector's offsets | The connector behaves as new: a full snapshot or a re-read, by connector rule | Duplicates downstream; for Debezium, a full snapshot. If combined with `no_data`, a silent gap ([[12 - Change Data Capture with Debezium]]) | Restore saved offsets with `PATCH`, or plan the re-snapshot. |
| Delete and recreate a connector "to start clean" | Offsets survive deletion; the new connector resumes from them ([[08 - Connect Architecture]]) | Nothing is "clean"; or, after seven days, a sink restarts at `earliest` | Stop, change offsets deliberately, resume. |
| Drop a PostgreSQL replication slot to free disk | Frees WAL; the connector's position is gone | The changes between the old position and the new slot are never streamed; deletes in that gap are never seen | Only when the primary's disk is at risk, as an explicit decision with a planned re-snapshot (playbook below). |
| Raise logging to TRACE | Some classes log record contents at TRACE ([[09 - Connect Data Handling]]) | Data, possibly personal, in the log store; log volume spikes | DEBUG on narrow loggers, one worker, for a fixed time. |
| Roll all workers to "clear" a problem | Every non-leader pod's tasks wait for the scheduled rebalance deadline; several rebalances ([[11 - Running Connect]], worked example 4) | Turns a one-connector problem into a cluster-wide outage | Find the connector and act on it alone. |
| `PUT /connectors/{name}/pause` or `/stop` through REST in connector resources mode | Strimzi reverts it at the next reconciliation to the resource's `spec.state` ([[11 - Running Connect]]) | The connector resumes while you think it is stopped, for example during an offset change | Set `spec.state` on the `KafkaConnector`. |

## The diagnostic toolkit

### REST endpoints for diagnosis

The full endpoint list is in [[11 - Running Connect#The REST API]]. These are the ones an incident uses, with what the 4.3.2 code does.

| Endpoint | Use in an incident | Notes from the docs and code |
|---|---|---|
| `GET /connectors?expand=status` | Every connector and task, state and `worker_id`, in one call | Code-only (`ConnectorsResource.listConnectors`); the per-connector form is documented. |
| `GET /connectors/{name}/status` | One connector's state, its tasks, traces | Read from the status topic, "typically a (short) delay" behind reality (`administration.md`). |
| `GET /connectors/{name}/tasks/{id}/status` | One task | Same source. |
| `GET /connectors/{name}/config` | The stored configuration | Placeholders are shown as placeholders; literal secrets in clear ([[09 - Connect Data Handling]]). |
| `GET /connectors/{name}/tasks` | Each task's configuration | Shows how work was split, for example which tables a JDBC source task owns. |
| `GET /connectors/{name}/topics` | Topics the connector has used since its active-topic set was last reset | Useful when a routing transform sends data somewhere unexpected. |
| `GET /connectors/{name}/offsets` | Committed source or sink offsets | Committed positions only, up to one commit interval behind on a running connector ([[10 - Connect Delivery Guarantees]]). |
| `PUT /connector-plugins/{type}/config/validate` | Check a configuration before applying it | Catches unknown classes and invalid values without touching the running connector. |
| `GET /connector-plugins?connectorsOnly=false` | Plugins and versions on the worker that answers | Ask each pod directly during an image rollout. |
| `GET /health` | Is this worker started and is its herder thread answering | 200 healthy; 503 starting; 500 unhealthy when the herder does not answer within 10 s (`RootResource.healthCheck`, [[11 - Running Connect]]). Strimzi's liveness and readiness probes call it. |
| `GET /admin/loggers`, `PUT /admin/loggers/{name}` | Read and change log levels at run time | See below for `scope`. |

#### Restart: what `includeTasks` and `onlyFailed` do

The user guide: `includeTasks` "specifies whether to restart the connector instance and task instances ("includeTasks=true") or just the connector instance ("includeTasks=false")", and `onlyFailed` "whether to restart just the instances with a FAILED status ("onlyFailed=true") or all instances ("onlyFailed=false")"; both default to `false` (`user-guide.md`, "REST API"). The code (`ConnectorsResource.restartConnector`, `RestartRequest.java` lines 47-68) gives this matrix:

| Request | Connector instance | Tasks | Response |
|---|---|---|---|
| `POST /connectors/{name}/restart` | Restarted | Not touched | 204, no body |
| `...?onlyFailed=true` | Restarted only if `FAILED` | Not touched | 202 with the connector's state |
| `...?includeTasks=true` | Restarted | All restarted | 202 with the state (tasks show `RESTARTING`) |
| `...?includeTasks=true&onlyFailed=true` | Restarted only if `FAILED` | Only `FAILED` tasks restarted | 202 with the state |
| `POST /connectors/{name}/tasks/{id}/restart` | Not touched | That task | 204 |

During a rebalance these return 409 (Conflict) with "Request cannot be completed because a rebalance is expected" (`DistributedHerder.java` line 2337); retry after the rebalance. A restart never changes offsets: the restarted task resumes from the last committed position.

On Strimzi in connector resources mode, the equivalent is an annotation on the `KafkaConnector`: `strimzi.io/restart: "true"` restarts the connector instance only, like the bare REST call; `strimzi.io/restart: "includeTasks,onlyFailed"` restarts failed instances including tasks; `strimzi.io/restart-task: "<id>"` restarts one task (`proc-manual-restart-connector.adoc`). The annotation is acted on at the next reconciliation, up to two minutes later, and removed when Connect accepts it. A REST restart is not reverted by the operator, so it is the faster path in an incident.

> [!tip] The default restart is the wrong one for failed tasks
> `POST /connectors/{name}/restart` and `strimzi.io/restart: "true"` leave failed tasks failed. Use `includeTasks=true&onlyFailed=true`, which is also what Strimzi's `autoRestart` sends ([[11 - Running Connect]]).

#### Changing log levels at run time: `/admin/loggers` and `scope`

The user guide lists three admin endpoints: `GET /admin/loggers` ("list the current loggers that have their levels explicitly set and their log levels"), `GET /admin/loggers/{name}` and `PUT /admin/loggers/{name}` ("set the log level for the specified logger"). The body is `{"level": "DEBUG"}`. `admin.listeners` can move these endpoints to separate listeners, and an empty value disables them (`user-guide.md`, "REST API"; [[11 - Running Connect]]).

The guide says nothing about scope. The 4.3.2 code adds a `scope` query parameter (`LoggingResource.setLevel`):

| `scope` | Effect | Response | Persistence |
|---|---|---|---|
| `worker` (default when omitted; an unknown value falls back to it with a WARN) | Changes the level only on the worker that handles the request. The level applies to the named logger and its children. | 200 with the list of loggers changed | Until that worker restarts |
| `cluster` | Writes a `logger-cluster-<name>` record to the config topic; every running worker applies it when it reads the record (`DistributedHerder.setClusterLoggerLevel`, `KafkaConfigBackingStore.processLoggerLevelRecord`) | 204, no body | Workers that start later ignore records written before they finished starting (same method, lines 1229-1258), so a restarted pod comes back at its configured level |

> [!warning] Through Strimzi's API service, a worker-scope change hits one random worker
> The `<name>-connect-api` service load-balances across pods. A `PUT /admin/loggers/...` without `scope=cluster` sent there changes one worker, which may not run the task you care about. Either send it to the pod that runs the task (its `worker_id`), or add `?scope=cluster`. See [Where documentation and code differ](#where-documentation-and-code-differ).

On Strimzi there are two ways to change levels:

| Way | How | Takes effect | Lasts |
|---|---|---|---|
| `spec.logging` in `KafkaConnect` (`type: inline` with `loggers`, or `external` from a ConfigMap) | Edit the resource | Strimzi documents that "changes to inline logging are applied dynamically without requiring a pod restart" (`con-inline-logging-option.adoc`). In the code Strimzi writes the Log4j2 file into the worker's ConfigMap and adds `monitorInterval=30`, so Log4j2 reloads the file within about 30 seconds of the mounted file changing (`LoggingUtils.java` lines 106-123). | Until changed back; survives pod restarts |
| `PUT /admin/loggers/{name}?scope=cluster` | REST, from inside the cluster | Immediately on running workers | Until each worker restarts |

**Rule of thumb**: in an incident use the REST call with `scope=cluster` for a short, reversible change, and write down the original level from `GET /admin/loggers/{name}` first so you can set it back. Use `spec.logging` for anything that must survive restarts. Expect a later `spec.logging` change, which reloads the whole Log4j2 file, to replace levels set through REST; check with `GET /admin/loggers` after any logging change. Test both in a non-production cluster.

Loggers that help most (package names from the code each file cites):

| Problem | Logger | Level |
|---|---|---|
| Worker group and rebalances | `org.apache.kafka.connect.runtime.distributed` | DEBUG |
| Sink task loop, commits | `org.apache.kafka.connect.runtime.WorkerSinkTask` | DEBUG |
| Source task loop, commits | `org.apache.kafka.connect.runtime.WorkerSourceTask` | DEBUG |
| Plugin loading | `org.apache.kafka.connect.runtime.isolation` | DEBUG |
| Confluent S3 sink | `io.confluent.connect.s3` | DEBUG ([[13 - The S3 Sink in Depth]]) |
| Aiven S3 sink | `io.aiven.kafka.connect.s3` | DEBUG ([[13 - The S3 Sink in Depth]]) |
| Debezium PostgreSQL | `io.debezium.connector.postgresql` | DEBUG ([[12 - Change Data Capture with Debezium]]) |

Avoid TRACE on `org.apache.kafka.connect.runtime` in production: classes such as `TransformationChain` and `AbstractWorkerSourceTask` log record keys and values at TRACE ([[09 - Connect Data Handling]]).

### Metrics that matter

Every Connect metric below is in the generated Connect table of `docs/operations/monitoring.md` ("Connect Monitoring"), which is produced from `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/ConnectMetricsRegistry.java`; the MBean is `kafka.connect:type=<group>,...` with the tags shown. The Prometheus names in the third column are the ones Strimzi 1.3.1's example JMX Exporter rules produce (`packaging/examples/metrics/kafka-connect-metrics.yaml`), derived rule by rule. Names for the other metrics mode are in the next section.

| Group (tags) | Metric | Prometheus name, `jmxPrometheusExporter` example rules | What it tells you |
|---|---|---|---|
| `connector-metrics` (connector) | `status` | `kafka_connect_connector_status{connector, status}` = 1 | Connector state on the worker that runs the connector instance. |
| `connector-task-metrics` (connector, task) | `status` | `kafka_connect_connector_task_status{connector, task, status}` = 1 | Task state on the worker that runs the task. |
| `connector-task-metrics` | `running-ratio`, `pause-ratio` | `kafka_connect_connector_task_running_ratio` | Fraction of time running; falls when a task keeps failing and restarting. |
| `connector-task-metrics` | `offset-commit-avg-time-ms`, `offset-commit-max-time-ms` | `kafka_connect_connector_task_offset_commit_avg_time_ms` | Slow commits ([[10 - Connect Delivery Guarantees]]). |
| `connector-task-metrics` | `offset-commit-failure-percentage`, `offset-commit-success-percentage` | Not exported by the example rules (no pattern matches `-percentage`) | Add a rule if you want them. |
| `connect-worker-metrics` (connector) | `connector-failed-task-count`, `connector-running-task-count`, `connector-unassigned-task-count`, `connector-total-task-count` | `kafka_connect_worker_connector_failed_task_count` and so on | Task states of one connector on this worker. See the warning below. |
| `connect-worker-metrics` | `connector-count`, `task-count` | `kafka_connect_worker_task_count` | Work per worker; compare across pods. |
| `connect-worker-metrics` | `connector-startup-failure-total`, `task-startup-failure-total` | `kafka_connect_worker_task_startup_failure_total` | Starts that failed, including the ones the failed-task count misses. |
| `connect-worker-rebalance-metrics` | `completed-rebalances-total`, `rebalancing`, `rebalance-avg-time-ms`, `time-since-last-rebalance-ms`, `epoch` | `kafka_connect_worker_rebalance_completed_rebalances_total` and so on | Worker group stability ([[08 - Connect Architecture]]). |
| `connect-worker-rebalance-metrics` | `leader-name`, `connect-protocol` | `kafka_connect_worker_rebalance_leader_name`, `..._connect_protocol`, with the value as a label | Who leads; protocol should be `sessioned`. |
| `task-error-metrics` (connector, task) | `total-record-failures`, `total-record-errors`, `total-records-skipped`, `total-retries`, `total-errors-logged`, `last-error-timestamp` | `kafka_connect_task_error_total_record_failures` and so on | Bad records and retries ([[09 - Connect Data Handling]]). |
| `task-error-metrics` | `deadletterqueue-produce-requests`, `deadletterqueue-produce-failures` | `kafka_connect_task_error_deadletterqueue_produce_requests`, `..._failures` | DLQ traffic; failures must stay 0. |
| `source-task-metrics` (connector, task) | `source-record-poll-total`, `source-record-write-total`, `source-record-active-count`, `poll-batch-avg-time-ms` | `kafka_connect_source_task_source_record_poll_total` and so on | Is a source reading and writing? In-flight backlog. |
| `sink-task-metrics` (connector, task) | `sink-record-read-total`, `sink-record-send-total`, `sink-record-active-count`, `sink-record-lag-max`, `put-batch-avg-time-ms`, `put-batch-max-time-ms`, `partition-count`, `offset-commit-completion-total`, `offset-commit-skip-total` | `kafka_connect_sink_task_sink_record_read_total`, `kafka_connect_sink_task_put_batch_max_time_ms` and so on | Is a sink reading, how slow is `put()`, are commits happening? |

Two outside measures complete the picture:

- **Sink lag** per group and partition from Kafka Exporter: `kafka_consumergroup_lag{consumergroup="connect-<connector>"}` ([[19 - Security, Monitoring and the Wider Family#Lag monitoring]]). Note that `sink-record-lag-max` is a different number: the docs define it as the lag "behind the consumer's position", not behind the committed offset.
- **Pod restarts and memory**: Kubernetes reports a container OOM kill as reason `OOMKilled` with exit code 137 in the container's last state ([Assign Memory Resources to Containers and Pods](https://kubernetes.io/docs/tasks/configure-pod-container/assign-memory-resource/), read 2026-12-10). Use whichever Kubernetes metrics pipeline your cluster has for restarts and memory working set.

> [!warning] The failed-task alerts miss tasks and connectors that fail while starting
> `connector-failed-task-count` counts only tasks that exist in the worker's task map. In 4.3.2, a task that fails while it is created (missing converter or transform class, invalid task configuration, a DLQ that cannot be initialised) is removed from that map at once, so it is not counted, although the status API shows it `FAILED` (`Worker.startTask`, lines 736-741; `Worker.ConnectorStatusMetricsGroup.taskStatusCounter`). A connector whose class cannot be loaded never gets a `connector-metrics` group, so it has no `status` series at all (`Worker.startConnector`, lines 320-353; the group is created in `WorkerConnector`'s constructor). Both alerts in Strimzi's `prometheus-kafka-connect-rules.yaml` and in [[19 - Security, Monitoring and the Wider Family]] then stay silent during exactly the "plugin missing after an image change" incident. Add alerts on `connector-startup-failure-total` and `task-startup-failure-total` (worked example 2). See [Where documentation and code differ](#where-documentation-and-code-differ).

### How Strimzi 1.3.1 exposes them in each metrics mode

Strimzi's two modes are introduced in [[19 - Security, Monitoring and the Wider Family#How Strimzi exposes metrics to Prometheus]]. For Connect:

| | `jmxPrometheusExporter` | `strimziMetricsReporter` |
|---|---|---|
| Set with | `metricsConfig.type: jmxPrometheusExporter` and `valueFrom.configMapKeyRef` to a rules file; the CRD requires `valueFrom` | `metricsConfig.type: strimziMetricsReporter`, optional `values.allowList` |
| Port | 9404 (`kafka_connect_run.sh` starts the JMX Exporter Java agent on 9404) | 9404 |
| What is exported | What the rules match. The example rules cover all seven Connect groups above, but not `-percentage` attributes | What the allow list matches. Strimzi's default Connect allow list (`KafkaConnectCluster.java` lines 86-100) contains `kafka_connect_connect_coordinator_metrics.*`, `kafka_connect_connector_metrics.*`, `kafka_connect_connector_task_metrics.*`, `kafka_connect_connect_worker_metrics_.*`, `kafka_connect_connect_worker_rebalance.*`, `kafka_connect_task_error_metrics.*` and some client metrics. **It has no pattern for the source task and sink task groups.** |
| Your own list | Edit the rules | An `allowList` you write replaces the default completely (`StrimziMetricsReporterModel.getAllowListOrDefault`), so copy the default and add to it |
| Connector failed | `kafka_connect_connector_status{status="failed"}` | `kafka_connect_connector_metrics_status_info{status="failed"}` (Strimzi's example dashboard) |
| Task failed | `kafka_connect_connector_task_status{status="failed"}`; `kafka_connect_worker_connector_failed_task_count` | `kafka_connect_connector_task_metrics_status_info`; `kafka_connect_connect_worker_metrics_connector_failed_task_count` |
| Record failures | `kafka_connect_task_error_total_record_failures` | `kafka_connect_task_error_metrics_total_record_failures` |
| Rebalancing | `kafka_connect_worker_rebalance_rebalancing` | `kafka_connect_connect_worker_rebalance_metrics_rebalancing` |
| Example alerts | `prometheus-kafka-connect-rules.yaml` (`ConnectFailedConnector`, `ConnectFailedTask`, `ConnectContainersDown`) | None shipped for this mode; rewrite the expressions with these names |

The reporter names in the table are the ones used in Strimzi's example dashboard for the reporter (`packaging/examples/metrics/strimzi-metrics-reporter/grafana-dashboards/strimzi-kafka-connect.json`). For other metrics the pattern is `kafka_connect_` plus the group name with `-` turned into `_`, plus the attribute name the same way, for example `kafka_connect_sink_task_metrics_put_batch_max_time_ms`.

> [!question] Verify against current documentation
> The reporter's exact naming of attributes not used in Strimzi's dashboard (for example whether counters ending in `-total` gain another suffix) was not checked against the Strimzi Metrics Reporter's own code, which is not in the pinned sources. Check every alert expression against a live `/metrics` scrape from a staging pod, as [[19 - Security, Monitoring and the Wider Family]] also advises.

> [!warning] Two Strimzi pages disagree on the reporter's allow list
> The common configuration page says the `allowList` "defaults to `.*`, which allows all metrics" and that the reporter "is only supported in the Kafka brokers and controllers at the moment" (`con-common-configuration-properties.adoc`). The reporter procedure says that without `allowList` "Strimzi applies a curated default set of patterns for the component", and lists Kafka Connect among the supported components (`proc-strimzi-metrics-reporter-kafka-deploy-options.adoc`). The code follows the procedure page. This file follows the procedure page. If you rely on the common page's `.*`, sink lag and source throughput metrics are missing. See [Where documentation and code differ](#where-documentation-and-code-differ).

### Log lines worth searching for

All texts are quoted from the 4.3.2 code unless another source is named; `{}` or `<...>` marks a value filled in at run time. Task log lines start with the task's name, for example `WorkerSinkTask{id=orders-to-s3-0}`.

| Search for | Class (level) | Meaning | Playbook |
|---|---|---|---|
| `Task threw an uncaught and unrecoverable exception. Task is being killed and will not recover until manually restarted` | `WorkerTask`, `WorkerSinkTask` (ERROR) | A task is now `FAILED`. The exception follows. | FAILED task |
| `Exiting WorkerSinkTask due to unrecoverable exception.` | `WorkerSinkTask` (exception text) | Usually wraps an exception from `put()` | FAILED task |
| `Tolerance exceeded in error handler` | `RetryWithToleranceOperator`, `WorkerErrantRecordReporter` (exception text) | A converter, transform or reported record failed with tolerance `none` | Serialization |
| `Failed to start task {}` / `Failed to start connector {}` | `Worker` (ERROR) | Creation failed; the cause follows. Not counted by the failed-task metric | Plugin not found |
| `Failed to find any class that implements Connector and which name matches {}, available connectors are: ...` | `Plugins` (exception text) | Connector class not on any plugin path of this worker | Plugin not found |
| `Failed to find any class that implements {} and which name matches {}, available plugins are: ...` | `Plugins` (exception text) | Same for a converter, transform, predicate or other plugin type | Plugin not found |
| `Loading plugin from: {}` / `Added plugin '{}'` / `Scanning plugins with {} took {} ms` | `PluginScanner`, `DelegatingClassLoader` (INFO) | What the worker found at startup, and how long scanning took | Plugin not found, restarting worker |
| `Failed to discover {} in {}` | `PluginScanner`, `ReflectionScanner` (ERROR) | A plugin class could not be loaded during scanning, often a dependency conflict | Plugin not found |
| `Set up the value converter {} for task {} using the worker config` (or `connector config`) | `Worker` (INFO) | Which converter a task really uses ([[09 - Connect Data Handling]]) | Serialization |
| `Converting byte[] to Kafka Connect data failed due to serialization error` | `JsonConverter` (exception text) | Bytes are not JSON | Serialization |
| `JsonConverter with schemas.enable requires "schema" and "payload" fields and may not contain additional fields.` | `JsonConverter` (exception text) | Plain JSON read with `schemas.enable=true` | Serialization |
| `Failed to deserialize data for topic {} to Avro:` | Confluent `AvroConverter` 8.4.1 (exception text) | Bytes are not Confluent-framed Avro, or the registry lookup failed; read the cause | Serialization |
| `Unknown magic byte!` | Confluent `SchemaId` 8.4.1 (exception text) | The first byte is not the registry framing byte: the topic was not written with a registry serializer ([[16 - Schemas and Schema Registry]]) | Serialization |
| `Could not produce message to dead letter queue. topic={}` | `DeadLetterQueueReporter` (ERROR) | DLQ write failed; for converter and transform errors the record may be lost ([[09 - Connect Data Handling]]) | DLQ |
| `Rebalance started` | `WorkerCoordinator` (INFO) | This worker entered a worker group rebalance | Rebalances |
| `Joined group at generation {} with protocol version {} and got assignment: {} with rebalance delay: {}` | `DistributedHerder` (INFO) | The result; a non-zero delay means a scheduled rebalance is pending | Rebalances |
| `Request joining group due to: {}` | `AbstractCoordinator` (INFO), for the worker group and for sink consumers | The reason this member rejoins | Rebalances |
| `Member {} sending LeaveGroup request to coordinator {} due to {}` | `AbstractCoordinator` (INFO) | A member is leaving, with the reason | Rebalances |
| `Broker coordinator was unreachable for {}ms. Revoking previous assignment {} to avoid running tasks while not being a member the group` | `WorkerCoordinator` (INFO) | The worker stopped all its work after losing the group coordinator ([[08 - Connect Architecture]]) | Rebalances |
| `consumer poll timeout has expired. This means the time between subsequent calls to poll() was longer than the configured max.poll.interval.ms` | `AbstractCoordinator` (WARN), in a sink task's consumer | A sink task spent too long in `put()` or retries and left its group | Sink lag, rebalances |
| `Graceful stop of task {} failed.` | `Worker` (ERROR) | Task cancelled after `task.shutdown.graceful.timeout.ms`; final commit skipped ([[10 - Connect Delivery Guarantees]]) | Duplicates |
| `{} failed to send record to {}:` | `AbstractWorkerSourceTask` (ERROR) | A source record was not accepted by Kafka; with tolerance `all` it is skipped ([[10 - Connect Delivery Guarantees]]) | Missing data |
| `Timed out waiting to flush offsets to storage; will try again on next flush interval with latest offsets` | `WorkerSourceTask` (ERROR) | Source offsets not committed this round | Duplicates |
| `Commit of offsets timed out` | `WorkerSinkTask` (WARN) | Sink commit did not finish in time | Sink lag |
| `Offset commit failed, rewinding to last committed offsets` | `WorkerSinkTask` (ERROR) | `preCommit()` or `flush()` threw; records are read again | Sink lag, duplicates |
| `RetriableException from SinkTask:` | `WorkerSinkTask` | The connector asked for redelivery; the task stays `RUNNING` | RUNNING but no data |
| `Configuring Java heap: -Xms... -Xmx...` | Strimzi start script `dynamic_resources.sh` | The heap the pod started with ([[11 - Running Connect]]) | OOMKilled |
| `java.lang.OutOfMemoryError` | JVM | Heap exhausted inside the JVM; see the OOM playbook | OOMKilled |

Connector log lines are in their own files: Debezium in [[12 - Change Data Capture with Debezium#Log lines]], the S3 sinks in [[13 - The S3 Sink in Depth#Log lines]], JDBC, search, HTTP and Iceberg connectors in [[14 - Other Common Connectors#Log lines that map to this file]]. Strimzi operator lines are in [[11 - Running Connect#Log lines that map to this file]].

## Playbooks

Each playbook has the same parts: symptom, first checks (read-only), likely causes, fixes, how to confirm the fix, and what not to do. Collect the [evidence bundle](#evidence-to-collect-before-restarting-anything) first.

### 1. A task is FAILED

**Symptom.** Status shows a task (or the connector) `FAILED`; `connector-failed-task-count` above 0 or `task-startup-failure-total` rising; Strimzi's `ConnectFailedTask` alert.

**First checks.**

1. `GET /connectors/{name}/status`: read the `trace` of each failed task. The first "Caused by" usually names the layer (converter, transform, connector, AWS SDK, JDBC driver); the last "Caused by" is the root cause.
2. Classify the failure by the first lines of the trace:

| Trace contains | Layer | Go to |
|---|---|---|
| `Tolerance exceeded in error handler`, a converter or transform class | Data, converter or transform | Playbook 6 |
| `Failed to find any class`, `ClassNotFoundException`, `NoSuchMethodError`, `NoClassDefFoundError`, `LinkageError` | Plugin packaging | Playbook 10 |
| `Exiting WorkerSinkTask due to unrecoverable exception.` with a connector class below it | The sink's own write (`put()`), for example a database constraint or S3 access denied | Connector file: [[13 - The S3 Sink in Depth]], [[14 - Other Common Connectors]] |
| `TopicAuthorizationException`, `GroupAuthorizationException`, `TransactionalIdAuthorizationException` | Kafka ACLs | [[11 - Running Connect#Kafka ACLs Connect needs]] |
| `...no longer available on the server` (Debezium) | Lost source position | Playbook 9 |
| `TooManyTasksException` | Connector produced more tasks than `tasks.max` | [[08 - Connect Architecture]] |
| `Could not initialize dead letter queue with topic=` | DLQ topic missing and not creatable | [[09 - Connect Data Handling]] |
| An authentication error from the outside system | Credentials, or a placeholder that did not resolve and was passed on as literal text | [[09 - Connect Data Handling#Config providers and secrets]] |
| `OutOfMemoryError` | Heap | Playbook 5 |

3. Check whether the failure repeats: `last-error-timestamp`, Strimzi `status.autoRestart.count` on the `KafkaConnector`, and the log for the same exception after each restart.
4. Check whether the same task fails on every worker (a data or configuration cause) or only on one (a worker cause: image, memory, network).

**Likely causes**, in order of frequency for this reader: a record the converter or transform cannot handle; the outside system rejecting writes (permissions, schema, constraint, throttling that the connector does not retry); a plugin or dependency missing after an image change; Kafka ACLs; a lost source position.

**Fixes.** Fix the cause first, then restart only what failed: `POST /connectors/{name}/restart?includeTasks=true&onlyFailed=true`, or `strimzi.io/restart: "includeTasks,onlyFailed"`. For a transient cause (a broker restart, a short S3 or database outage) the restart alone is the fix, and Strimzi's `autoRestart` with a `maxRestarts` limit handles it without a human ([[11 - Running Connect]]).

**Confirm.** The task is `RUNNING` on a live `worker_id`; its record counters (`sink-record-send-total` or `source-record-write-total`) rise; `last-error-timestamp` does not move; for sinks, the group lag falls. Watch for one full `offset.flush.interval.ms` (60 s by default) so that at least one offset commit has happened.

**Do not** restart repeatedly on a data error with `errors.tolerance=none`: the task fails on the same record each time, and each failure writes another copy to the DLQ if one is configured ([[09 - Connect Data Handling]]). A worker group rebalance does not restart a failed task either: tasks that stay on their worker are not restarted (`DistributedHerder.startWork` starts only newly assigned tasks), despite what `administration.md` suggests (see [Where documentation and code differ](#where-documentation-and-code-differ)).

### 2. RUNNING, but no data moves

**Symptom.** Connector and tasks `RUNNING`, but downstream sees nothing new; sink lag grows, or the source system's position does not advance.

**First checks.**

1. Is the `RUNNING` real? Compare each `worker_id` with live pods. A crashed worker cannot write `UNASSIGNED`, so a task can show `RUNNING` on a dead pod until the scheduled rebalance deadline ([[08 - Connect Architecture]]).
2. Is the target state `PAUSED` or `STOPPED`? Check `GET /connectors/{name}/status` and the `KafkaConnector` `spec.state`.
3. Do the record counters move? Sources: `source-record-poll-total` and `source-record-write-total`. Sinks: `sink-record-read-total` and `sink-record-send-total`. Read-but-not-sent means records are dropped by a transform, a predicate or tolerance `all` ([[09 - Connect Data Handling]]).
4. Do errors move? `total-record-errors`, `total-records-skipped`, `total-retries`, and in the log `RetriableException from SinkTask:`.
5. How many partitions does each sink task own (`partition-count`)? Tasks with 0 own nothing. Does the sink group have members (`kafka-consumer-groups.sh --describe --members`)?
6. For sources, is the connector itself retrying internally? Debezium retries retriable errors forever by default (`errors.max.retries=-1`) while the task stays `RUNNING`; check its `Connected` metric and log ([[12 - Change Data Capture with Debezium]]).

**Likely causes.**

| Cause | Tell-tale | Fix |
|---|---|---|
| Stale status after a worker crash | `worker_id` of a missing pod | Wait for the deadline, or check `scheduled.rebalance.max.delay.ms` ([[08 - Connect Architecture]]) |
| Connector paused or stopped by a person or by Strimzi | Target state, `spec.state` | Resume through the resource |
| Retriable errors looping: S3 throttling, registry or database unreachable | `RetriableException from SinkTask:`, `total-retries` rising, connector-specific retry lines | Fix the outside system; the task resumes by itself |
| Everything filtered or skipped | Read rises, send flat; `total-records-skipped` rising | Fix the transform chain or the converter ([[09 - Connect Data Handling]]) |
| Sink input topics wrong, or a `topics.regex` matching nothing | `partition-count` 0 on all tasks; `GET /connectors/{name}/topics` | Correct `topics` or `topics.regex` |
| Confluent S3 sink holding data in open objects | Lag steady around `flush.size` per partition, no new objects | Normal by design, or see playbook 12 ([[13 - The S3 Sink in Depth]]) |
| Source with nothing new to read, or reading from the wrong place | Polls return 0; offsets unchanged | Check the source query, table list, slot or bucket prefix ([[12 - Change Data Capture with Debezium]], [[14 - Other Common Connectors]]) |
| Worker lost the group coordinator | `Broker coordinator was unreachable` | Network between pods and brokers, broker health, pod CPU throttling |

**Confirm.** Counters move, lag falls, and the outside system shows new data (new S3 objects, new rows, the slot's `confirmed_flush_lsn` advancing).

**Do not** restart the pod to "unstick" a connector without knowing which of these it is; a stale `RUNNING` turns into a five-minute gap for every other task on the pod.

### 3. Sink lag keeps growing

**Symptom.** `kafka_consumergroup_lag{consumergroup="connect-<name>"}` rising over a window, not just a sawtooth ([[19 - Security, Monitoring and the Wider Family#Lag monitoring]]).

**First checks.**

1. Is the lag real or by design? For the Confluent S3 sink, lag includes every record in open objects, up to about `flush.size` per partition; for the Iceberg sink it moves only at each commit ([[13 - The S3 Sink in Depth]], [[14 - Other Common Connectors]]). Look at the trend, not the level.
2. Is every partition owned? `--describe --members` on the sink group; tasks with `partition-count` 0 while partitions are unassigned means tasks are missing or not running.
3. Is lag spread evenly or in a few partitions? A few hot partitions point at key skew; all partitions point at the sink or the target.
4. Where does time go? `put-batch-avg-time-ms` and `put-batch-max-time-ms` (time in the connector's `put()`, which includes S3 uploads for both S3 sinks), the target's latency and throttling, `offset-commit-skip-total`, and the log for `consumer poll timeout has expired`.
5. Worker resources: CPU throttling, heap near full, GC pauses.

**Likely causes.**

| Cause | Fix |
|---|---|
| Target slower than the input rate (database, search cluster, API) | Scale the target; batch settings in the connector ([[14 - Other Common Connectors]]) |
| Too few tasks, or `tasks.max` not dividing the partitions evenly | Raise `tasks.max` up to the partition count, as a divisor ([[11 - Running Connect]]) |
| Too few partitions in the input topic | Add partitions ([[07 - Operations and Upgrades]]); note this changes key-to-partition mapping |
| Sink consumer leaving its group repeatedly (`consumer poll timeout has expired`) because `put()` or error retries take longer than `max.poll.interval.ms` | Shorten `errors.retry.timeout` ([[09 - Connect Data Handling]]); for the Confluent S3 sink see `max.write.duration.ms` ([[13 - The S3 Sink in Depth]]); raise `consumer.override.max.poll.interval.ms` only with a reason |
| Frequent rebalances, worker or sink group | Playbook 4 |
| Worker CPU or memory starved | More resources or fewer tasks per worker ([[11 - Running Connect]]) |
| S3 throttling (503 Slow Down) retried in a loop | Fewer, larger objects ([[13 - The S3 Sink in Depth]]) |

**Time to drain.** Once the sink is faster than the input, lag falls at the difference of the two rates: drain time = lag ÷ (sink rate − input rate). Worked example 4 does the arithmetic and checks it against topic retention.

**Confirm.** Lag falls at roughly the expected rate; `put-batch-max-time-ms` back to normal; no `consumer poll timeout` lines.

**Do not** reset the sink offsets to "skip" the lag unless the business has agreed to lose those records: `PATCH` to the end is permanent loss for that sink. Watch retention: if lag in time approaches the topic's `retention.ms`, records are deleted before they are read, and the sink jumps over them silently ([[10 - Connect Delivery Guarantees]], sink failure-point row 10).

### 4. Repeated rebalances

**Symptom.** `completed-rebalances-total` rising outside deployments; `rebalancing` often 1; tasks restarting; sink lag in steps.

**First checks.**

1. Which group: the worker group (`connect-worker-rebalance-metrics`, `Rebalance started`, `Joined group at generation`) or a sink group (`Request joining group due to:` from a `connector-consumer-<connector>-<task>` client)?
2. Pod restarts in the same window (playbook 5), Strimzi rolls (`Rolling pod` in the operator log), scaling events, HorizontalPodAutoscaler activity.
3. The reasons in `Request joining group due to: {}` and `Member {} sending LeaveGroup request to coordinator {} due to {}`.
4. `Broker coordinator was unreachable` lines: network or broker problems.
5. Connector reconfigurations: `Handling task config update by stopping tasks` ([[08 - Connect Architecture]]); a connector that changes its task set often (for example a JDBC source whose table list changes, [[14 - Other Common Connectors]]); Strimzi reapplying a configuration that Connect normalises, which restarts the connector at every reconciliation ([[11 - Running Connect]]).

**Likely causes.**

| Cause | Group | Fix |
|---|---|---|
| Worker pods restarting (crash loop, OOM kill, liveness probe) | Worker | Playbook 5 |
| Rolling restarts from frequent `KafkaConnect` changes or certificate renewals | Worker | Batch changes; tune `scheduled.rebalance.max.delay.ms` ([[08 - Connect Architecture]]) |
| CPU throttling or long GC pauses: missed heartbeats (`session.timeout.ms` 10 s for workers) | Worker | CPU request without limit, heap sizing ([[11 - Running Connect]]) |
| A worker cannot keep up with the config topic | Worker | `Didn't reach end of config log quickly enough` ([[08 - Connect Architecture]]) |
| Connector task set keeps changing | Worker | Stabilise the connector's input (explicit table lists) |
| `KafkaConnector` configuration differs from what Connect stores | Worker (connector restarts) | Write values exactly as Connect stores them ([[11 - Running Connect]]) |
| Sink task exceeding `max.poll.interval.ms` | Sink group | Playbook 3 |
| Autoscaling of workers or `tasksMax` | Both | Remove it or use long stabilisation windows ([[11 - Running Connect]]) |

**Confirm.** `completed-rebalances-total` flat for an hour of normal operation; `time-since-last-rebalance-ms` growing steadily.

**Do not** raise `session.timeout.ms` or `rebalance.timeout.ms` first. They hide the symptom and slow down detection of real failures; find the cause.

### 5. A worker keeps restarting or is OOMKilled

**Symptom.** Pod restarts climbing, `CrashLoopBackOff`, pods not Ready, or `lastState.terminated.reason: OOMKilled` with exit code 137.

**First checks.**

1. Why did the last container end? `kubectl describe pod` shows `lastState.terminated` with `reason` and `exitCode`. `OOMKilled` with 137 is a container OOM kill. Another reason with a non-zero exit code is the process exiting by itself; read `kubectl logs --previous`. A liveness failure appears as a Kubernetes event on the pod.
2. The first lines of the previous log: the printed configuration and `Configuring Java heap: -Xms... -Xmx...`. Is the heap what you sized? A memory request without a limit gives a heap of 75% of the node's memory ([[11 - Running Connect#Heap on Strimzi]]).
3. The last lines before the end: an exception at startup (internal topic checks, authentication, a bad worker setting), or a long plugin scan (`Scanning plugins with {} took {} ms`).
4. `GET /health` while the pod is up: `starting` with a stage that does not progress, or `unhealthy` (herder thread not answering).
5. Memory trend: container working set against the limit, heap used after GC, which connectors' tasks were on the pod.

**Likely causes.**

| Cause | Tell-tale | Fix |
|---|---|---|
| Container OOM kill: heap plus everything outside the heap exceeds the limit | `OOMKilled`, 137; heap in the start line near 75% of the limit; growth in non-heap memory (threads, direct buffers, Parquet, many plugins) | Raise the limit or lower per-task memory: fewer open S3 objects or smaller parts ([[13 - The S3 Sink in Depth]]), fewer tasks per worker; redo the sizing ([[11 - Running Connect]], worked example 3 there) |
| Heap too small for the tasks | `java.lang.OutOfMemoryError: Java heap space` in the log | Same sizing work. See the warning below about what the JVM does next |
| Heap sized from the node (request without limit) | Very large `-Xmx` in the start line | Set request equal to limit, or `-Xmx` ([[11 - Running Connect]]) |
| Liveness probe kills a slow-starting worker | Probe failure events; long plugin scan or slow config topic read | Strimzi's default probe: 60 s initial delay, 5 s timeout, then by the CRD defaults every 10 s with 3 failures allowed, so a worker that is not healthy by roughly 80 to 90 s after start is killed. Raise `livenessProbe.initialDelaySeconds` in `KafkaConnect`, or speed up scanning with `plugin.discovery` ([[08 - Connect Architecture]]) |
| Liveness kills a busy worker | `/health` returns 500 because the herder thread does not answer within 10 s, or the probe's 5 s timeout expires first | Find what blocks the herder (a connector that blocks in `start()`, long rebalances); raise the probe timeout and failure threshold |
| Startup error | `required to have a single partition`, `required to have 'cleanup.policy=compact'`, authorization or authentication errors | [[08 - Connect Architecture]] failure modes; [[11 - Running Connect]] |
| Invalid worker setting from `spec.config` | Error right after the configuration printout; all pods after a change | Revert; Strimzi does not validate values ([[11 - Running Connect]]) |
| Node pressure or eviction | Evicted pods, node events | Requests that reflect real use; spread across nodes |

> [!warning] A heap OutOfMemoryError does not stop the worker by default
> Neither Kafka's `kafka-run-class.sh` nor Strimzi's `kafka_connect_run.sh` adds an option that makes the JVM exit on an `OutOfMemoryError` (checked in both scripts at the pinned tags). A task thread that hits it fails like any other exception, and the task becomes `FAILED`. Other threads, including the herder, may fail in ways that leave the worker running but half-broken. **Rule of thumb**: if heap errors happen, make the JVM exit so Kubernetes restarts a clean worker, with `jvmOptions` `"-XX": {"ExitOnOutOfMemoryError": "true"}`. Strimzi's docs say that `-XX` options replace Kafka's default `KAFKA_JVM_PERFORMANCE_OPTS` ("When no `-XX` options are specified, the default Apache Kafka configuration of `KAFKA_JVM_PERFORMANCE_OPTS` is used", `con-common-configuration-properties.adoc`), so repeat the defaults you rely on (worked example 5). Test in staging that the flag appears in the process's command line and that a deliberate heap error restarts the pod.

**Confirm.** No restarts for a period longer than the previous interval between them; heap after GC well below the maximum under normal load; working set below about 90% of the limit ([[11 - Running Connect]]).

**Do not** keep deleting the pod: each deletion idles that pod's source tasks for the scheduled rebalance delay and triggers two worker rebalances. **Do not** remove the memory limit to stop OOM kills: the heap then grows from node memory and the pod starves its neighbours.

### 6. Serialization and schema errors

**Symptom.** Task `FAILED` with `Tolerance exceeded in error handler`, or with tolerance `all`, `total-records-skipped` and DLQ traffic rising.

**First checks.**

1. Stage and class in the trace or the DLQ headers (`__connect.errors.stage`, `__connect.errors.class.name`).
2. Which converter the task really uses: `Set up the value converter ... using the worker config` or `connector config` ([[09 - Connect Data Handling]]).
3. Two or three raw records from the input topic with headers. With `errors.log.include.messages=true` a sink logs topic, partition and offset of the bad record, which tells you exactly which record to read.
4. Who writes the topic and with which serializer; for registry formats, the subject's latest versions and compatibility ([[16 - Schemas and Schema Registry]]).

**Likely causes and fixes.**

| Message (from the trace) | Cause | Fix |
|---|---|---|
| `JsonConverter with schemas.enable requires "schema" and "payload" fields...` | Plain JSON read with `schemas.enable=true` | Set `value.converter` and `value.converter.schemas.enable=false` on the connector, both together ([[09 - Connect Data Handling]]) |
| `Converting byte[] to Kafka Connect data failed due to serialization error` | Not JSON, often Avro read with the JSON converter | Match the converter to the writer |
| `Unknown magic byte!` | Not written in registry framing | Converter mismatch, or one producer not using the registry serializer |
| `Failed to deserialize data for topic ... to Avro:` with a registry error below it | Schema ID not found (different registry, deleted schema) or the registry unreachable | Point at the right registry; restore the schema; network ([[16 - Schemas and Schema Registry]]) |
| A transform class with `DataException` on a null value | Transform meets a tombstone | Guard with a predicate ([[09 - Connect Data Handling]]) |
| Sink-specific schema errors (projection, Parquet without schema) | Connector's format layer | [[13 - The S3 Sink in Depth]] failure modes |

**The decision about the bad record.** With `errors.tolerance=none`, a fixed converter is enough if every record was valid and the configuration was wrong. If a few records are truly bad, choose one, and record the choice:

- Enable `errors.tolerance=all` with a DLQ for this sink ([[09 - Connect Data Handling]]); the bad records go to the DLQ and the rest flows.
- Move the sink's offset past the bad record: stop the connector, `PATCH` the partition's `kafka_offset` to the bad offset plus one, resume ([[10 - Connect Delivery Guarantees]]). This loses that record for this sink.
- For sources, fix the source data or the transform. Do not use `errors.tolerance=all` on a source as a quick fix: sources have no DLQ, and skipped records are lost silently ([[09 - Connect Data Handling]]).

**Confirm.** The task stays `RUNNING` past the bad offset; `total-record-errors` flat; DLQ volume back to its baseline.

### 7. Records in the dead letter queue

**Symptom.** `deadletterqueue-produce-requests` rising, or someone notices records in `dlq.<connector>`.

**First checks.**

1. Read a few DLQ records with headers: `kafka-console-consumer.sh --topic dlq.orders-to-s3 --max-messages 5 --property print.headers=true`. With `errors.deadletterqueue.context.headers.enable=true` the `__connect.errors.*` headers give the original topic, partition, offset, stage, class and exception ([[09 - Connect Data Handling#Dead letter queues]]).
2. One cause or many? Group by `__connect.errors.exception.class.name` and stage.
3. A burst at one time across many records points at an outage (for example the registry unreachable, which is not retried and goes straight to tolerance); a steady trickle points at bad data from one producer.
4. `deadletterqueue-produce-failures` must be 0. If not, some failed records were lost, because for converter and transform errors the worker does not wait for the DLQ write before committing ([[09 - Connect Data Handling]]).

**Fixes.** Fix the cause (producer, converter, transform, registry). Then replay: a second sink connector reading the DLQ with `ByteArrayConverter` and the corrected settings, or a small job that writes the records back to the input topic ([[09 - Connect Data Handling]]). For the Confluent S3 sink, only record-level errors reach the DLQ; S3 write failures never do ([[13 - The S3 Sink in Depth]]).

**Confirm.** New DLQ records stop; replayed records are present in the target; the DLQ consumer used for replay has committed past the replayed range.

**Do not** delete or truncate the DLQ before replay, and do not give the DLQ short retention: it is the only copy of those records for this sink.

### 8. Duplicate or missing data after a restart

**Symptom.** Consumers or the target see repeated records, or a gap, after a pod restart, a rebalance, a redeploy or a connector restart.

**First checks.**

1. Duplicates are normal for at-least-once paths. How many, and from when? Compare with the replay window: up to `offset.flush.interval.ms` of output for a crash, more if a task was cancelled ([[10 - Connect Delivery Guarantees]], worked example 1 there).
2. `Graceful stop of task {} failed.` in the stopped pod's log: the final commit was skipped.
3. `Timed out waiting to flush offsets to storage` or `Commit of offsets timed out` before the event.
4. Gaps: `total-records-skipped` (tolerance `all`), `{} failed to send record to {}:` on sources, transforms with `Filter`, a sink whose lag exceeded retention, a source whose position expired (playbook 9).
5. The saved offsets before and after (`GET .../offsets` from the evidence bundle).
6. Was the connector deleted and recreated, renamed, or its offsets reset?

**Likely causes and fixes.** Use the failure-point tables in [[10 - Connect Delivery Guarantees]] ("Crash, rebalance and restart"). The common ones: a task cancelled because `task.shutdown.graceful.timeout.ms` (5000 ms in total for all tasks of a worker) was too short; a crash between data and offset commits (expected; shorten `offset.flush.interval.ms` if costly); a sink that is not idempotent ([[14 - Other Common Connectors]]); `errors.tolerance=all` on a source (loss); a sink recreated after its group offsets expired (re-read from `earliest`).

**Confirm.** For duplicates, a test pod deletion in staging shows no "Graceful stop" errors and a replay within the expected window. For gaps, count source and target over the affected window and backfill.

**Do not** "fix" duplicates by resetting offsets forward; that converts duplicates into loss.

### 9. A source connector is stuck after its source position is gone

**Symptom.** A source task fails at every start, or keeps re-reading, because the position stored in its offsets no longer exists in the source: a PostgreSQL slot dropped or recreated, a MySQL binlog purged, a MongoDB resume token aged out of the oplog, a JDBC custom query or table changed, S3 objects deleted.

**First checks.**

1. The exact error. Debezium: `The connector is trying to read change stream starting at ..., but this is no longer available on the server.` MongoDB: `ChangeStreamHistoryLost` ([[14 - Other Common Connectors]]).
2. The stored offset (`GET /connectors/{name}/offsets`) against the source: the slot's `restart_lsn` and `confirmed_flush_lsn`, the oldest binlog file, the oplog window ([[12 - Change Data Capture with Debezium#When the stored offset and the slot disagree]]).
3. How long was the connector down, and was there a failover, upgrade or blue/green switchover in that time?

**Likely causes.** Downtime longer than the source keeps its log (binlog retention, oplog size); a database failover or upgrade without slot synchronisation; `max_slot_wal_keep_size` invalidating the slot; someone dropping the slot to save disk.

**Fixes.** The changes in the gap are gone from the log. The choices, from [[12 - Change Data Capture with Debezium]]:

| Choice | Result | Cost |
|---|---|---|
| Re-snapshot (`snapshot.mode=when_needed`, or stop, reset offsets, resume with `initial`) | Final state of every row restored | Full snapshot load; every row emitted again; deletes in the gap never emitted |
| `no_data` plus incremental snapshots of affected tables | Selected tables restored | Must know which tables changed |
| `no_data` alone, or `trust_slot`, or deleting offsets | Streaming resumes from now | **The gap is lost silently**. Only with written agreement |

**Confirm.** The task streams; the slot's `confirmed_flush_lsn` advances; downstream consumers have been told about the replay or the gap.

**Do not** delete the connector's offsets as the first move. That is the "fix" that silently loses data ([[12 - Change Data Capture with Debezium]]).

### 10. Plugin not found or class conflicts after an image change

**Symptom.** After a new image, a `spec.build` rebuild, a Strimzi or Kafka upgrade, or a new `spec.plugins` entry: connectors or tasks fail at start with `Failed to find any class that implements ...`, `ClassNotFoundException`, `NoSuchMethodError`, `NoClassDefFoundError` or `LinkageError`; or a connector works on some pods and not others.

**First checks.**

1. `GET /connector-plugins?connectorsOnly=false` on each pod directly, and `KafkaConnect` `status.connectorPlugins`. Is the class there, with the expected version? Do all pods agree? During a rollout they may not ([[11 - Running Connect]]).
2. The startup log of a failing pod: `Loading plugin from: {}` for each plugin directory, `Added plugin '{}'` for each class, `Failed to discover {} in {}` errors, and the `plugin.discovery` messages ([[08 - Connect Architecture#Plugin discovery]]).
3. Which image digest each pod runs (`kubectl get pod -o jsonpath` on `.status.containerStatuses[*].imageID`). Strimzi deploys builds by digest ([[11 - Running Connect]]).
4. The plugin's directory layout: each plugin in its own directory under `/opt/kafka/plugins/`, dependencies inside it, nothing in `/opt/kafka/libs`.
5. Remember the alerting gap: these failures happen during task or connector creation, so `connector-failed-task-count` and the connector `status` metric do not show them. Look at `task-startup-failure-total` and `connector-startup-failure-total`.

**Likely causes.**

| Cause | Tell-tale | Fix |
|---|---|---|
| Plugin missing from the new image | Class absent from `GET /connector-plugins` | Add it; rebuild ([[11 - Running Connect]]) |
| Converter installed only inside another plugin's directory | Converter class found for one connector, not another | Install the converter as its own plugin, or in the directory of each connector that needs it ([[08 - Connect Architecture]]) |
| `plugin.discovery=service_load` and the plugin has no `ServiceLoader` manifest | Class absent; no scanning errors | Use `hybrid_warn` until the plugin is fixed ([[08 - Connect Architecture]]) |
| Plugin built for another Connect API version | `NoSuchMethodError` or `AbstractMethodError` in Kafka classes | Use a plugin version that supports Kafka 4.3 |
| Two copies of a library in one plugin directory, or a JAR on the worker classpath | `LinkageError`, `ClassCastException` between identical names | One plugin per directory; nothing in `/opt/kafka/libs` ([[08 - Connect Architecture]]) |
| Wrong CPU architecture for native libraries | Errors loading native code on Graviton (arm64) nodes | Build for every architecture you run ([[11 - Running Connect]]) |
| Unpinned artifact URL changed on a forced rebuild | Plugin version changed without a resource change | Versioned URLs with `sha512sum`, or your own image ([[11 - Running Connect]]) |

**Fixes.** Roll back to the previous image digest if the cause is not obvious: Strimzi rolls the workers again and tasks resume from their offsets. Fix the image and test it with `plugin.discovery=hybrid_fail` in a test start ([[08 - Connect Architecture]]).

**Confirm.** All pods list the same plugins and versions; `task-startup-failure-total` stops rising; tasks `RUNNING`; record counters move.

### 11. Offsets that need to be reset or moved

**Symptom.** Not an outage but a task: re-read a topic, skip a bad range, start a source from a new position, rename a connector, or recover from a wrong reset.

**Procedure** (details and API responses in [[10 - Connect Delivery Guarantees#The offsets REST endpoints]]):

1. Save `GET /connectors/{name}/offsets` to a file. This is your undo.
2. Stop the connector: `spec.state: stopped` on the `KafkaConnector` in connector resources mode (a REST stop would be reverted), or `PUT /connectors/{name}/stop` otherwise. Wait until the status shows `STOPPED` with no tasks.
3. Change: `PATCH` with the new offsets (copy the shape from step 1, change only values), or `DELETE` to reset. On Strimzi: `spec.alterOffsets` and the `strimzi.io/connector-offsets=alter` annotation, or `strimzi.io/connector-offsets=reset`. Retry on 409.
4. `GET` the offsets again and compare with what you intended.
5. Resume (`spec.state: running`).

| Watch out for | Why |
|---|---|
| Sinks that keep their position in the target (Iceberg, some JDBC designs) | Connect's change may be ignored by the connector; the success message says "Connect framework-managed offsets" ([[10 - Connect Delivery Guarantees]]) |
| Source offset formats | Connect does not validate the connector's own keys; a wrong key is stored and fails later |
| Confluent S3 sink re-reads | Same object names are overwritten only under its exactly-once conditions ([[13 - The S3 Sink in Depth]]) |
| Debezium | Reset means a new snapshot, or a gap with `no_data` (playbook 9) |
| Zombie sink tasks | "zombie sink tasks" error: a task consumer is still in the group; wait and retry |

**Confirm.** Offsets after resume start at the intended positions; the target shows the expected re-read or skip.

### 12. S3 sink output: too many small files, or files arriving late

**Symptom.** Thousands of tiny objects, query engines slow; or objects appear much later than the data arrived.

**First checks.**

1. Which S3 sink and version ([[13 - The S3 Sink in Depth]], "How to check what a cluster runs").
2. Confluent: the `ROTATION TRIGGERED: <reason>` and `FILES COMMITTED` lines and the five-minute `DIAGNOSTIC` lines; Aiven: the worker's `offset.flush.interval.ms`, rebalance count, `file.max.records`.
3. Object sizes and timestamps under one prefix for one hour.

**Likely causes.**

| Symptom | Connector | Cause | Fix (details in [[13 - The S3 Sink in Depth]]) |
|---|---|---|---|
| Small files | Confluent | Low `flush.size`, short scheduled rotation, high-cardinality field partitioning, out-of-order timestamps with `rotate.interval.ms`, alternating schemas | Size rotation from record rates; partition by time or low-cardinality fields |
| Small files | Aiven | 60 s worker commit interval; rebalances finish all open objects; `file.max.records` | Raise `offset.flush.interval.ms` in a dedicated Connect cluster; fix rebalances (playbook 4) |
| Small files | Both | Many Kafka partitions with little data each | Fewer partitions for new topics; longer rotation |
| Late files | Confluent | `rotate.interval.ms` waits for the next record on an idle partition; large `flush.size` on a quiet topic | Add `rotate.schedule.interval.ms` if exactly-once is not needed; smaller `flush.size` |
| Late files | Aiven | Long `offset.flush.interval.ms` | Shorter interval, accepting smaller files |
| Late files | Both | Task retrying S3 errors, or lag (playbook 3) | Fix S3 errors or lag first |

**Confirm.** Object size distribution and arrival delay for the next few hours match the target.

**Do not** change rotation or partitioning on a running Confluent sink that must stay exactly-once while objects are open ([[13 - The S3 Sink in Depth]]).

### 13. Debezium: replication slot growth

**Symptom.** The PostgreSQL primary's WAL volume grows; the slot shows a large retained size or `active = f`; database alarms about disk space.

**First checks.**

1. The slot query from [[12 - Change Data Capture with Debezium#Evidence to collect first]]: `active`, `active_pid`, `restart_lsn`, `confirmed_flush_lsn`, `wal_status`, retained WAL.
2. Connector state: `FAILED`, `PAUSED`, `STOPPED`, unassigned after a worker crash (scheduled rebalance delay), or `RUNNING` and reconnecting (Debezium's `Connected` metric).
3. Is the connector streaming but not confirming? Quiet captured tables in a busy instance, no heartbeats ([[12 - Change Data Capture with Debezium]]).
4. Time to full disk: free WAL disk ÷ WAL rate ([[12 - Change Data Capture with Debezium]], worked example 1).
5. An orphaned slot from a deleted connector: no connector uses `slot_name`.

**Likely causes and fixes.**

| Cause | Fix |
|---|---|
| Connector failed or stopped | Fix and restart it (playbook 1); it confirms LSNs as it catches up |
| Task unassigned after a worker crash | Waits for the scheduled rebalance deadline; lower `scheduled.rebalance.max.delay.ms` for clusters with Debezium ([[08 - Connect Architecture]]) |
| Quiet database, busy instance | `heartbeat.interval.ms` plus `heartbeat.action.query` ([[12 - Change Data Capture with Debezium]]) |
| Connector slower than the write rate | Find the bottleneck (`QueueRemainingCapacity`, `MilliSecondsBehindSource`) |
| Orphaned slot | Drop it after confirming nothing uses it |
| Disk will fill before any fix lands | Drop the slot as an explicit decision: the primary survives, the connector needs a new snapshot (playbook 9) |

**Confirm.** Retained WAL falls; `confirmed_flush_lsn` advances; `active = t` with the connector's process.

**Do not** restart the Debezium connector during an initial snapshot to "help" it, and do not drop the slot before you have compared the time to a full disk with the time to fix the connector.

### Related situations

**Two Connect clusters merged by a shared `groupId` or internal topics.** Symptoms: connectors you never created appear in `GET /connectors`; the worker count in the rebalance metrics is higher than your pods; tasks land on pods that lack their plugin (playbook 10); in connector resources mode, connectors vanish and reappear, because each Strimzi `KafkaConnect` deletes the connectors that have no `KafkaConnector` of its own ([[11 - Running Connect]]). First checks: `groupId` and the three topic names of every `KafkaConnect` on the Kafka cluster; the members of the worker group (`kafka-consumer-groups.sh --describe --group <groupId> --members`). The workers form one logical cluster, as Strimzi's docs warn ([[08 - Connect Architecture]]). **Rule of thumb** for untangling, to rehearse in staging first: save `GET /connectors/{name}/offsets` for every connector of the cluster you will move; scale that `KafkaConnect` to 0; give it a new `groupId` and three new topic names; recreate its connectors stopped (`spec.state: stopped`), restore source offsets with `spec.alterOffsets`, then run them. Sink connectors keep their positions anyway, because sink offsets live in their own consumer groups, not in the internal topics. Then remove the moved connectors from the remaining cluster.

**MirrorMaker 2.** MirrorMaker 2 runs as Connect connectors, so playbooks 1, 4, 5 and 10 apply to it unchanged. Its lag does not show as consumer group lag; use `replication-latency-ms`, `record-age-ms` and the source consumer's `records-lag-max`, and its own failure modes and log lines, in [[17 - Replication Between Clusters]].

## Worked examples

### 1. Triage of a failed S3 sink task from its status

> [!info] Illustrative. The response shape follows the status example in `administration.md` and the `trace` field described there; the exception texts are from `WorkerSinkTask.java` (Kafka 4.3.2) and the Confluent S3 sink's error handling in [[13 - The S3 Sink in Depth]]. Names, the worker IDs and the trace are invented for the example and shortened.

```json
{
  "name": "orders-to-s3",
  "connector": { "state": "RUNNING", "worker_id": "data-connect-connect-1.data-connect-connect.kafka.svc:8083" },
  "tasks": [
    { "id": 0, "state": "RUNNING", "worker_id": "data-connect-connect-0.data-connect-connect.kafka.svc:8083" },
    { "id": 1, "state": "FAILED", "worker_id": "data-connect-connect-2.data-connect-connect.kafka.svc:8083",
      "trace": "org.apache.kafka.connect.errors.ConnectException: Exiting WorkerSinkTask due to unrecoverable exception.\n\tat ...\nCaused by: org.apache.kafka.connect.errors.ConnectException: ... Access Denied ..." }
  ],
  "type": "sink"
}
```

Reading it with the checklist:

1. Scope: one task of one connector. The connector instance and task 0 run; so the configuration loads and the plugin is present on two workers.
2. The first line, `Exiting WorkerSinkTask due to unrecoverable exception.`, says the exception came from the connector's `put()`, not from a converter. `errors.tolerance` does not cover it ([[09 - Connect Data Handling]]).
3. The last "Caused by" is an S3 access denial, which the Confluent sink treats as not retryable ([[13 - The S3 Sink in Depth]]).
4. Only task 1 fails, on `-connect-2`. Task 0 on `-connect-0` writes to the same bucket. So the cause is likely per pod (credentials) or per prefix (a partition whose objects go under a prefix the policy does not cover), not the whole policy. Check CloudTrail for the denied call: principal, action, object key ([[11 - Running Connect]], AWS credentials).
5. Fix the cause, then `POST /connectors/orders-to-s3/restart?includeTasks=true&onlyFailed=true`. Confirm: task 1 `RUNNING`, new objects for its partitions, lag of its partitions falling.

Meanwhile task 1's partitions did not stay unowned. When a task fails, its thread closes the task, and `WorkerSinkTask.close` closes the consumer, which the code comment says "would cause its consumer to leave the group" (`WorkerSinkTask.java` lines 178-195). The sink group rebalances and gives those partitions to task 0. Their lag may already be falling on task 0, which is why "lag is fine" does not mean "nothing failed". The same task 0 now carries twice the load, which can make it the next to fail if the cause is load-related.

### 2. A Connect alert set that closes the gaps

> [!info] Illustrative. Metric names are those produced by Strimzi 1.3.1's example JMX Exporter rules (`packaging/examples/metrics/kafka-connect-metrics.yaml`), derived rule by rule from the MBeans in `ConnectMetricsRegistry.java` (Kafka 4.3.2), plus Kafka Exporter's `kafka_consumergroup_lag` as used in [[19 - Security, Monitoring and the Wider Family]]. The first two rules are the same as in that file. Thresholds and `for` durations are rules of thumb: test each by causing the condition in staging (a missing converter class, a bad record, a pod deletion). With `strimziMetricsReporter`, rewrite the names using the table in [How Strimzi 1.3.1 exposes them](#how-strimzi-131-exposes-them-in-each-metrics-mode).

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: kafka-connect-alerts
  namespace: kafka
  labels:
    role: alert-rules
spec:
  groups:
    - name: kafka-connect
      rules:
        - alert: ConnectConnectorFailed
          expr: max by (namespace, connector) (kafka_connect_connector_status{status="failed"}) > 0
          for: 5m
          labels:
            severity: warning
        - alert: ConnectTasksFailed
          expr: sum by (namespace, connector) (kafka_connect_worker_connector_failed_task_count) > 0
          for: 5m
          labels:
            severity: warning
        - alert: ConnectStartupFailures
          expr: sum by (namespace, pod) (increase(kafka_connect_worker_task_startup_failure_total[15m]) + increase(kafka_connect_worker_connector_startup_failure_total[15m])) > 0
          labels:
            severity: warning
        - alert: ConnectRecordsSkipped
          expr: sum by (namespace, connector) (delta(kafka_connect_task_error_total_records_skipped[15m])) > 0
          labels:
            severity: warning
        - alert: ConnectDlqWriteFailures
          expr: sum by (namespace, connector) (kafka_connect_task_error_deadletterqueue_produce_failures) > 0
          labels:
            severity: critical
        - alert: ConnectRebalanceStorm
          expr: max by (namespace, pod) (increase(kafka_connect_worker_rebalance_completed_rebalances_total[30m])) > 6
          for: 15m
          labels:
            severity: warning
        - alert: ConnectSinkLagGrowing
          expr: (sum by (namespace, consumergroup) (kafka_consumergroup_lag{consumergroup=~"connect-.+"}) > 10000) and (sum by (namespace, consumergroup) (kafka_consumergroup_lag{consumergroup=~"connect-.+"}) - sum by (namespace, consumergroup) (kafka_consumergroup_lag{consumergroup=~"connect-.+"} offset 30m) > 0)
          for: 30m
          labels:
            severity: warning
```

Why each rule:

- **`ConnectStartupFailures`** catches what the first two miss: tasks and connectors that fail while being created (the warning in [Metrics that matter](#metrics-that-matter)). Both metrics are counters of the worker, so `increase` works across task restarts.
- **`ConnectRecordsSkipped`** fires on any skipped record. The example rules export `total-records-skipped` as a gauge that resets when the task restarts, so `delta` over a window is used; a reset shows as a negative delta and does not fire.
- **`ConnectDlqWriteFailures`** is critical because a failed DLQ write can lose a record for good ([[09 - Connect Data Handling]]). The value resets on task restart; investigate even if it clears.
- **`ConnectRebalanceStorm`**: six worker rebalances in 30 minutes is more than a rolling restart of a three-pod cluster produces with the default delay (two rebalances per moved pod, [[08 - Connect Architecture]]). Raise the threshold for larger clusters.
- **`ConnectSinkLagGrowing`** narrows the general lag rule of [[19 - Security, Monitoring and the Wider Family]] to sink groups. For the Confluent S3 sink or the Iceberg sink, set the floor above the by-design lag (`flush.size` × partitions, or one commit interval of input).

### 3. Raising one logger for an incident, and putting it back

> [!info] Illustrative. Endpoint behaviour from `user-guide.md` ("REST API") and `LoggingResource.java`, `KafkaConfigBackingStore.java` (Kafka 4.3.2). Example commands to read, not to run against a live system from this page.

Goal: see why the S3 sink's commits are slow, on every worker, for 30 minutes.

```bash
# 1. Record the current level (from any worker)
curl -s http://data-connect-connect-api.kafka.svc:8083/admin/loggers/org.apache.kafka.connect.runtime.WorkerSinkTask

# 2. Raise it on all running workers
curl -s -X PUT -H 'Content-Type: application/json' \
  -d '{"level": "DEBUG"}' \
  'http://data-connect-connect-api.kafka.svc:8083/admin/loggers/org.apache.kafka.connect.runtime.WorkerSinkTask?scope=cluster'

# 3. Check on one specific worker that it applied
curl -s http://data-connect-connect-0.data-connect-connect.kafka.svc:8083/admin/loggers/org.apache.kafka.connect.runtime.WorkerSinkTask

# 4. After the investigation, set it back to the level recorded in step 1
curl -s -X PUT -H 'Content-Type: application/json' \
  -d '{"level": "INFO"}' \
  'http://data-connect-connect-api.kafka.svc:8083/admin/loggers/org.apache.kafka.connect.runtime.WorkerSinkTask?scope=cluster'
```

What to expect: step 2 returns 204 with no body. Without `?scope=cluster` it would return 200 with the list of loggers changed, on whichever single worker the service picked. A worker that restarts during the 30 minutes comes back at its configured level, because workers ignore cluster-scope records written before they finished starting. Step 1's response for a logger without an explicit level shows the effective level it inherits.

### 4. How long until sink lag is gone, and will retention win?

> [!info] Illustrative. Rates and retention are assumptions; the drain formula is plain arithmetic, and the retention risk is sink failure-point row 10 of [[10 - Connect Delivery Guarantees]].

An S3 sink fell behind during a three-hour S3 throttling episode.

| Quantity | Value |
|---|---|
| Lag now | 43,200,000 records |
| Input rate | 4,000 records/s |
| Sink rate after the fix (measured from `sink-record-send-total`) | 6,000 records/s |
| Topic `retention.ms` | 86,400,000 ms (24 h) |

- Net drain rate: 6,000 − 4,000 = 2,000 records/s.
- Drain time: 43,200,000 ÷ 2,000 = 21,600 s = 6 hours.
- Age of the oldest unread record now: 43,200,000 ÷ 4,000 = 10,800 s = 3 hours behind. It stays at most 3 hours behind during the drain, far inside the 24-hour retention. Safe.
- Had the sink only reached 4,400 records/s: net 400/s, drain 43,200,000 ÷ 400 = 108,000 s = 30 hours. Still about 3 hours behind at worst, so still safe for retention, but the business sees data 3 hours late for more than a day. More tasks (up to the partition count) or a larger S3 part throughput are then worth it.
- The dangerous case is a sink rate below the input rate: lag in time grows without bound and, after about `retention.ms` minus the current delay, the oldest records are deleted unread and the sink jumps over them.

### 5. A Connect cluster set up for diagnosis

> [!info] Illustrative. Built from the Strimzi 1.3.1 `KafkaConnect` CRD (`041-Crd-kafkaconnect.yaml`: `metricsConfig`, `jvmOptions`, `livenessProbe`, `logging`), the default Connect allow list in `KafkaConnectCluster.java` lines 86-100, the reporter allow-list behaviour in `StrimziMetricsReporterModel.java`, Kafka's default `KAFKA_JVM_PERFORMANCE_OPTS` in `bin/kafka-run-class.sh`, and the probe defaults in `KafkaConnectCluster.java`. TLS, authentication, resources and plugins are left out; see [[11 - Running Connect]] worked example 1. The sink and source task patterns follow the naming of the reporter dashboard and must be checked against a live scrape.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnect
metadata:
  name: data-connect
  namespace: kafka
  annotations:
    strimzi.io/use-connector-resources: "true"
spec:
  replicas: 3
  bootstrapServers: events-kafka-bootstrap:9093
  groupId: data-connect-workers
  configStorageTopic: data-connect-configs
  offsetStorageTopic: data-connect-offsets
  statusStorageTopic: data-connect-status
  metricsConfig:
    type: strimziMetricsReporter
    values:
      allowList:
        - "kafka_admin_client_admin_client_metrics_connection_count"
        - "kafka_connect_connect_coordinator_metrics.*"
        - "kafka_connect_connector_metrics.*"
        - "kafka_connect_connector_task_metrics.*"
        - "kafka_connect_connect_worker_metrics_.*"
        - "kafka_connect_connect_worker_rebalance.*"
        - "kafka_connect_task_error_metrics.*"
        - "kafka_consumer_consumer_coordinator_metrics.*"
        - "kafka_consumer_consumer_fetch_manager_metrics.*"
        - "kafka_consumer_consumer_metrics.*"
        - "kafka_producer_producer_metrics.*"
        - "kafka_producer_producer_node_metrics_incoming_byte"
        - "kafka_producer_producer_topic.*"
        - "kafka_connect_sink_task_metrics.*"
        - "kafka_connect_source_task_metrics.*"
  jvmOptions:
    "-XX":
      "UseG1GC": "true"
      "MaxGCPauseMillis": "20"
      "InitiatingHeapOccupancyPercent": "35"
      "ExplicitGCInvokesConcurrent": "true"
      "MaxInlineLevel": "15"
      "ExitOnOutOfMemoryError": "true"
  livenessProbe:
    initialDelaySeconds: 120
    timeoutSeconds: 5
    failureThreshold: 3
  logging:
    type: inline
    loggers:
      rootLogger.level: INFO
  config:
    config.storage.replication.factor: 3
    offset.storage.replication.factor: 3
    status.storage.replication.factor: 3
    scheduled.rebalance.max.delay.ms: 60000
```

How it maps to this file:

- The first thirteen allow-list entries are Strimzi's default Connect list, copied because a list you write replaces the default. The last two add the source task and sink task groups, without which the "RUNNING but no data" and "sink lag" playbooks lack their main metrics.
- The `-XX` block repeats Kafka's default performance options (`-XX:+UseG1GC -XX:MaxGCPauseMillis=20 -XX:InitiatingHeapOccupancyPercent=35 -XX:+ExplicitGCInvokesConcurrent -XX:MaxInlineLevel=15` in `kafka-run-class.sh`), because any `-XX` entry replaces them, and adds `ExitOnOutOfMemoryError` (**Rule of thumb**, playbook 5). Kafka's `-server` flag is not an `-XX` option and is not repeated.
- `livenessProbe.initialDelaySeconds: 120` doubles Strimzi's default 60 for a worker with several large plugins; set it from the measured `Scanning plugins with {} took {} ms` plus the time to read the config topic, with a margin (**Rule of thumb**).
- `scheduled.rebalance.max.delay.ms: 60000` follows [[08 - Connect Architecture]] and [[11 - Running Connect]].

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Alerts | Strimzi example: failed connector, failed task, containers down | Add startup failures, skipped records, DLQ write failures, rebalance rate, sink lag (worked example 2) | Failed-task gap is from the 4.3.2 code (warning in [Metrics that matter](#metrics-that-matter)); thresholds are **Rule of thumb**, test each by causing the condition in staging | Tune thresholds after a month of data | Missing alerts during plugin and data incidents |
| Metrics mode for Connect | none | Either mode, chosen once per environment; with `strimziMetricsReporter`, extend the allow list with the source and sink task groups | **Documented** modes (Strimzi CRD); the allow-list gap is from `KafkaConnectCluster.java` | When moving modes, rewrite every expression | Silent alerts with wrong names |
| Restart call | `POST .../restart` (connector only) | `?includeTasks=true&onlyFailed=true` in runbooks and tooling | **Documented** parameters (`user-guide.md`) | Never use the bare call for failed tasks | Failed tasks left failed |
| `autoRestart` on `KafkaConnector` | off | `enabled: true`, `maxRestarts` 5 to 10 | **Documented** mechanism; limit is **Rule of thumb** ([[11 - Running Connect]]) | Pause reconciliation during an investigation if restarts would destroy evidence | Unlimited restarts hide permanent failures and repeat DLQ writes |
| Run-time log changes | `scope=worker` | `?scope=cluster`, original level recorded first, reverted after | `scope` from the code (`LoggingResource.java`); **Rule of thumb** for the procedure | Use `spec.logging` for lasting changes | Changing one random worker; forgotten DEBUG logging |
| `errors.log.enable` (connector) | `false` | `true` wherever tolerance is `all` | **Documented** ([[09 - Connect Data Handling]]) | n/a | Skipped records leave no trace |
| `errors.deadletterqueue.context.headers.enable` | `false` | `true` | **Rule of thumb** from [[09 - Connect Data Handling]]: a DLQ record without headers cannot be triaged | n/a | Stack traces in the DLQ may hold data |
| JVM exit on heap exhaustion | not set | `"-XX": {"ExitOnOutOfMemoryError": "true"}` plus Kafka's default `-XX` options | **Rule of thumb**: a clean restart beats a half-broken worker; the replace behaviour of `-XX` is **Documented** by Strimzi | If you have another OOM policy, for example heap dumps for analysis | Forgetting the defaults changes the garbage collector setup |
| Liveness probe | 60 s initial delay, 5 s timeout, 10 s period, 3 failures | Default; raise `initialDelaySeconds` above measured startup | Defaults from `KafkaConnectCluster.java` and the CRD; value is **Rule of thumb** | Workers with many plugins or a large config topic | Too short: crash loops at startup; too long: dead workers detected late |
| Evidence bundle | none | A script or runbook that saves the items in [Evidence to collect](#evidence-to-collect-before-restarting-anything) in one step | **Rule of thumb** | Add connector-specific items | Causes never found |
| Offset changes | n/a | Always: save `GET`, stop through the resource, change, `GET`, resume | **Documented** preconditions ([[10 - Connect Delivery Guarantees]]) | n/a | Irreversible replays or gaps |

## Failure modes

The playbooks are the detailed form; this table is the index.

| Symptom | Likely cause | Fix |
|---|---|---|
| Task `FAILED`, restart does nothing | Bare restart call, which restarts only the connector instance | `?includeTasks=true&onlyFailed=true`, or `strimzi.io/restart: "includeTasks,onlyFailed"` |
| Task fails again right after restart | Data or configuration cause, not transient | Playbook 1 and 6: fix the cause, or decide about the bad record |
| Status `FAILED` but no alert fired | Task failed while being created, or connector class missing; not counted by the failed-task metrics | Alert on startup failure counters (worked example 2) |
| `RUNNING` but nothing moves | Stale status, paused target, retriable loop, filtered records, no partitions | Playbook 2 |
| Sink lag grows | Target slow, too few tasks, poll-interval exits, rebalances | Playbook 3 |
| Rebalances every few minutes | Pod restarts, CPU throttling, frequent rolls, reconfiguring connectors | Playbook 4 |
| Worker `OOMKilled` (exit 137) | Heap plus non-heap above the limit | Playbook 5; resize, fewer open buffers |
| `java.lang.OutOfMemoryError` but no restart | JVM does not exit on heap errors by default | `ExitOnOutOfMemoryError` and sizing |
| Worker killed by liveness probe at start | Startup longer than about 80 to 90 s | Raise `initialDelaySeconds`; faster plugin discovery |
| `Tolerance exceeded in error handler` | Converter or transform failure with tolerance `none` | Playbook 6 |
| DLQ filling | Bad producer data, or an outage of the registry with tolerance `all` | Playbook 7; fix and replay |
| `deadletterqueue-produce-failures` above 0 | DLQ ACLs, record too large, topic deleted | Fix; records may be lost ([[09 - Connect Data Handling]]) |
| Duplicates after every pod restart | Tasks cancelled before their final commit | Raise `task.shutdown.graceful.timeout.ms` and pod grace period ([[10 - Connect Delivery Guarantees]]) |
| Gap in a source's output | Tolerance `all` skipping sends, or expired source position | Playbooks 8 and 9 |
| Debezium fails: position "no longer available on the server" | Slot dropped or binlog purged | Playbook 9; never "fix" by deleting offsets without a backfill |
| `Failed to find any class that implements ...` after an image change | Plugin missing, wrong layout, discovery mode | Playbook 10; roll back the image digest |
| Offsets change through REST is undone | Connector resources mode reverted the REST `stop` | Use `spec.state` and Strimzi's offset annotations |
| Tiny or late S3 objects | Rotation settings, worker commit interval, rebalances | Playbook 12 |
| PostgreSQL WAL growing | Connector stopped, unassigned, or quiet database | Playbook 13 |
| Log level change has no visible effect | Worker-scope change hit another worker through the service | `?scope=cluster`, or call the task's own pod |
| Unknown connectors appear, or connectors vanish and reappear | Two `KafkaConnect` resources share a `groupId` or internal topics | [Related situations](#related-situations) |
| A restarted pod lost a DEBUG level set earlier | Cluster-scope levels are not reapplied to workers that start later | Reapply, or use `spec.logging` |

## Debugging

### Evidence to collect first

The full list is the [evidence bundle](#evidence-to-collect-before-restarting-anything). The short form, for a single connector: `GET /connectors/{name}/status`, `/config`, `/tasks`, `/offsets`; the sink group description; worker logs from all pods with `--previous` where a container restarted; the metrics of this file for the hour before; the outside system's own state. The connector files list their own extra evidence: [[12 - Change Data Capture with Debezium]], [[13 - The S3 Sink in Depth]], [[14 - Other Common Connectors]].

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Do rebalances restart failed tasks? | After a 409 on restart: "You can retry after the rebalance completes, but it might not be necessary since rebalances effectively restart all the connectors and tasks in the cluster" (`docs/kafka-connect/administration.md`, line 71) | With the default incremental cooperative protocol, a worker starts only connectors and tasks newly assigned to it; work that stays on the same worker, including a `FAILED` task, is not restarted (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/distributed/DistributedHerder.java`, `startWork`, line 1975). The same page says elsewhere that "Other tasks are not stopped and restarted during the rebalance". | Always retry the restart after a 409. A rebalance does not repair a failed task unless the task happens to move. |
| What `connector-failed-task-count` counts | "The number of failed tasks of the connector on the worker" (generated Connect table in `docs/operations/monitoring.md`, from `ConnectMetricsRegistry.java` line 377) | Counts only tasks present in the worker's task map; a task that fails during creation is removed from the map at once, so it is not counted (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/Worker.java`, `startTask` lines 736-741, `ConnectorStatusMetricsGroup.taskStatusCounter`). A connector whose instantiation fails gets no `connector-metrics` group (`Worker.startConnector` lines 320-353). | Missing plugins, invalid task configurations and DLQ initialisation errors do not raise the usual failed-task or failed-connector alerts. Alert on `task-startup-failure-total` and `connector-startup-failure-total` too. |
| Scope of `PUT /admin/loggers/{name}` | "set the log level for the specified logger"; no scope mentioned (`docs/kafka-connect/user-guide.md`, lines 386-388) | Default `scope=worker` changes only the worker that handles the request; `scope=cluster` applies to running workers through the config topic, and workers that start later ignore it (`connect/runtime/src/main/java/org/apache/kafka/connect/runtime/rest/resources/LoggingResource.java`; `storage/KafkaConfigBackingStore.java` lines 1229-1258) | Through Strimzi's load-balanced `-connect-api` service, use `?scope=cluster` or call the pod that runs the task. Reapply after pod restarts. |
| Strimzi Metrics Reporter allow list | `allowList` "defaults to `.*`, which allows all metrics", and the reporter "is only supported in the Kafka brokers and controllers at the moment" (`documentation/modules/con-common-configuration-properties.adoc`). The reporter procedure: without `allowList` "Strimzi applies a curated default set of patterns", and Kafka Connect is a supported component (`documentation/modules/metrics/proc-strimzi-metrics-reporter-kafka-deploy-options.adoc`). | Curated Connect default with no source task or sink task patterns (`cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaConnectCluster.java` lines 86-100); a user list replaces it (`model/metrics/StrimziMetricsReporterModel.java`, `getAllowListOrDefault`) | This file follows the procedure page, the more specific one. Add `kafka_connect_sink_task_metrics.*` and `kafka_connect_source_task_metrics.*` to a copy of the default list (worked example 5). |
| Strimzi `-XX` example output | The example of four `-XX` options shows a resulting command line that also contains `-XX:-UseParNewGC` (`documentation/modules/con-common-configuration-properties.adoc`, "-XX option") | The options are turned into flags one for one; no option is added (`cluster-operator/src/main/java/io/strimzi/operator/cluster/model/JvmOptionUtils.java`, lines 135-197) | Harmless. Expect exactly the flags you list, and list every default you still want. |

## Checklist

- [ ] The team's runbook starts with this file's first-response checklist and evidence bundle, and saving the bundle is one script or one documented step.
- [ ] Runbooks and tooling restart failed tasks with `includeTasks=true&onlyFailed=true`, never with the bare restart call.
- [ ] Alerts cover failed connectors, failed tasks, startup failures, skipped records, DLQ write failures, worker rebalance rate and sink lag growth, with names checked against a live scrape for the chosen metrics mode.
- [ ] With `strimziMetricsReporter`, the allow list includes the source task and sink task groups.
- [ ] Every production `KafkaConnector` has `autoRestart` with `maxRestarts`, and the team knows to pause reconciliation when restarts would destroy evidence.
- [ ] Sinks that tolerate errors have a DLQ with context headers, `errors.log.enable=true`, and a written replay procedure.
- [ ] Workers have a memory limit, a heap sized for the worst-case task mix, and a deliberate choice about `ExitOnOutOfMemoryError`.
- [ ] The liveness probe's initial delay covers the measured worker startup time.
- [ ] Offset changes go through stop, saved `GET`, change, `GET`, resume, using `spec.state` and Strimzi's offset annotations in connector resources mode.
- [ ] Nobody resets offsets, drops a replication slot or deletes a connector during an incident without a written decision on the replay or gap it causes.
- [ ] Debezium connectors have slot lag alerts on the database side ([[12 - Change Data Capture with Debezium]]).
- [ ] Every connector's guarantee (at-least-once or exactly-once) is known to the people who consume its output, so duplicates after a restart are not treated as a new incident.

## Sources

Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2; Strimzi paths in `src/strimzi` at 1.3.1; Confluent Schema Registry paths in `src/schema-registry` at v8.4.1.

Kafka documentation:

- `docs/kafka-connect/user-guide.md`: "REST API" (restart parameters, offsets, admin loggers, `admin.listeners`), "Error Reporting in Connect".
- `docs/kafka-connect/administration.md`: states, restart and 409, rebalancing.
- `docs/operations/monitoring.md`: "Connect Monitoring" (generated from `ConnectMetricsRegistry.java`).

Kafka code (under `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/` unless noted):

- `ConnectMetricsRegistry.java`: metric names, groups and descriptions.
- `rest/resources/ConnectorsResource.java` (restart, `expand`), `rest/resources/LoggingResource.java` (`scope`), `rest/resources/RootResource.java` (`/health`), `RestartRequest.java`, `rest/errors/ConnectExceptionMapper.java`.
- `Worker.java` (`startConnector`, `startTask`, `ConnectorStatusMetricsGroup`, graceful stop), `WorkerConnector.java`, `WorkerTask.java`, `WorkerSinkTask.java`, `WorkerSourceTask.java`, `AbstractWorkerSourceTask.java`.
- `distributed/DistributedHerder.java` (`startWork`, `setClusterLoggerLevel`, rebalance logging), `distributed/WorkerCoordinator.java`.
- `connect/runtime/src/main/java/org/apache/kafka/connect/storage/KafkaConfigBackingStore.java` (cluster logger records).
- `errors/RetryWithToleranceOperator.java`, `errors/DeadLetterQueueReporter.java`, `errors/WorkerErrantRecordReporter.java`.
- `isolation/Plugins.java`, `isolation/PluginScanner.java`, `isolation/DelegatingClassLoader.java`, `isolation/ReflectionScanner.java`.
- `connect/json/src/main/java/org/apache/kafka/connect/json/JsonConverter.java`.
- `clients/src/main/java/org/apache/kafka/clients/consumer/internals/AbstractCoordinator.java` (poll timeout, rejoin and leave reasons).
- `bin/kafka-run-class.sh`, `bin/connect-distributed.sh` (JVM defaults).

Strimzi:

- `packaging/install/cluster-operator/041-Crd-kafkaconnect.yaml` (`metricsConfig`, `jvmOptions`, probes, `logging`), `047-Crd-kafkaconnector.yaml`.
- `packaging/examples/metrics/kafka-connect-metrics.yaml` (JMX Exporter rules), `packaging/examples/metrics/strimzi-metrics-reporter/kafka-connect-metrics.yaml` and `grafana-dashboards/strimzi-kafka-connect.json`, `packaging/examples/metrics/prometheus-install/prometheus-rules/prometheus-kafka-connect-rules.yaml`.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaConnectCluster.java` (default allow list, probe defaults), `model/metrics/StrimziMetricsReporterModel.java`, `model/JvmOptionUtils.java`, `model/logging/LoggingUtils.java`, `operator/assembly/AbstractConnectOperator.java`, `operator/assembly/KafkaConnectApiImpl.java`.
- `docker-images/kafka-based/kafka/scripts/kafka_connect_run.sh`.
- `documentation/modules/con-common-configuration-properties.adoc`, `documentation/modules/metrics/proc-strimzi-metrics-reporter-kafka-deploy-options.adoc`, `documentation/modules/configuring/con-inline-logging-option.adoc`, `con-external-logging-option.adoc`, `proc-manual-restart-connector.adoc`.

Confluent Schema Registry 8.4.1: `avro-converter/src/main/java/io/confluent/connect/avro/AvroConverter.java`, `schema-serializer/src/main/java/io/confluent/kafka/serializers/schema/id/SchemaId.java`.

Kubernetes: [Assign Memory Resources to Containers and Pods](https://kubernetes.io/docs/tasks/configure-pod-container/assign-memory-resource/), read 2026-12-10 (`OOMKilled`, exit code 137, kubelet restarts).

Connector-specific sources are listed in [[12 - Change Data Capture with Debezium]], [[13 - The S3 Sink in Depth]] and [[14 - Other Common Connectors]].

## Self-check questions

1. A sink task is `FAILED`. Someone runs `POST /connectors/orders-to-s3/restart` and the task stays `FAILED`. Why, and what should they have run?
2. Before restarting anything, which five pieces of evidence would you save, and why does a restart lose each?
3. After an image change a connector's tasks fail because a converter class is missing, but neither `ConnectTasksFailed` nor `ConnectConnectorFailed` fires. Why, and which metric would have shown it?
4. You run `PUT /admin/loggers/io.confluent.connect.s3` with `{"level":"DEBUG"}` against the `-connect-api` service and see no DEBUG lines from the failing task. What happened, and how do you fix it?
5. A worker logged `java.lang.OutOfMemoryError: Java heap space` an hour ago and is still running. What state is it likely in, and what would you change?
6. A sink is 36,000,000 records behind, the input is 3,000 records/s, the sink manages 5,000 records/s, and the topic keeps 12 hours. How long until the lag is gone, and is any data at risk?
7. A Debezium connector fails at start because its position is no longer available. A colleague proposes deleting its offsets. What does that do?
8. On Strimzi with connector resources mode you stop a connector with `PUT /connectors/{name}/stop` to reset its offsets, and the reset fails or the connector starts again. Why?

> [!success]- Answers
> 1. The bare restart call restarts only the connector instance (`includeTasks` and `onlyFailed` both default to false); it returns 204 and leaves tasks alone. Use `POST /connectors/orders-to-s3/restart?includeTasks=true&onlyFailed=true`, or the Strimzi annotation `strimzi.io/restart: "includeTasks,onlyFailed"`.
> 2. For example: the status with traces (a restart overwrites the status record); the committed offsets (commits continue after the restart, losing the "before" position); the worker logs including the previous container (a further restart loses them); the sink group's partition ownership (changes with every task restart); and the task metrics (they restart from zero). Also the stored configuration, task configurations, pod events and the outside system's state.
> 3. The tasks failed while being created, so the worker removed them from its task map at once, and `connector-failed-task-count` counts only tasks in that map; the connector's `status` metric shows only the connector instance. `task-startup-failure-total` (and for a missing connector class, `connector-startup-failure-total`) rose.
> 4. Without `scope`, the change applies only to the worker that answered, and the service picked one at random, probably not the one running the task. Add `?scope=cluster`, or send the request to the pod in the task's `worker_id`. Record the original level first and set it back afterwards.
> 5. The JVM does not exit on a heap error by default. The task that hit it is probably `FAILED`, and other threads, possibly the herder, may have failed too, leaving a half-working worker. Size the heap for the task mix, and add `ExitOnOutOfMemoryError` through `jvmOptions` `-XX` (repeating Kafka's default `-XX` options) so the pod restarts cleanly.
> 6. Net drain 5,000 − 3,000 = 2,000 records/s, so 36,000,000 ÷ 2,000 = 18,000 s, 5 hours. The oldest unread record is 36,000,000 ÷ 3,000 = 12,000 s, about 3.3 hours old, and does not get older while draining, so it stays inside the 12-hour retention. Nothing is at risk unless the sink slows below the input rate.
> 7. With `initial`, the connector takes a full new snapshot and then streams from the new slot; with `no_data`, it simply streams from now. Either way the changes between the old position and the new slot are never streamed, and deletes in that gap are never seen. It must be an explicit decision, with consumers told, not a first move.
> 8. In connector resources mode the Cluster Operator reconciles the connector to the `KafkaConnector`'s `spec.state` and reverts the REST stop, so the connector is resumed and the offsets request either finds it not `STOPPED` or races with it. Set `spec.state: stopped` on the resource, then use the `strimzi.io/connector-offsets` annotation.

**Next:** [[16 - Schemas and Schema Registry]]
