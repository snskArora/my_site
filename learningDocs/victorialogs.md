#observability #logging #victorialogs #logsql #fluent-bit #grafana #kubernetes #homelab

A practical, source-backed guide to centralized logging with VictoriaLogs, written for someone who is new to observability and is about to run VictoriaLogs (fed by Fluent Bit, viewed in Grafana) on a two-node homelab Kubernetes cluster.

How to use this guide:

- Read sections 1 to 5 in order the first time. They build the mental model (what a log is, how logs move in Kubernetes, how VictoriaLogs stores them).
- Sections 6 to 8 are the "doing" part: getting logs in, querying them with LogsQL, and looking at them in vmui and Grafana.
- Sections 9 to 11 are for judgement and operations: trade-offs against other tools, the Helm chart, sizing, monitoring and troubleshooting.
- Section 12 has hands-on labs to run once the stack is deployed. Sections 13 to 15 are quizzes, a glossary and further reading.
- Section 16 describes how this lab is planned to use VictoriaLogs.
- Collector depth (Fluent Bit inputs, parsers, buffering) lives in the companion guide [`fluentbit.md`](fluentbit.md). Metrics and VictoriaMetrics live in [`victoriametrics.md`](victoriametrics.md). This guide only covers the collector as far as VictoriaLogs needs it.

Every non-obvious claim links to its source. Where something could not be verified, the text says so.

## Versions this guide targets

| Component | Version | How it was checked |
|---|---|---|
| VictoriaLogs (single-node) | v1.54.0, released 2026-11-13 | [VictoriaLogs changelog](https://docs.victoriametrics.com/victorialogs/changelog/) and the [v1.54.0 release](https://github.com/VictoriaMetrics/VictoriaLogs/releases/tag/v1.54.0). Docs were read at the `v1.54.0` git tag of the [VictoriaLogs repo](https://github.com/VictoriaMetrics/VictoriaLogs), not the live site, because the live site already shows unreleased `tip` changes. |
| Helm chart `victoria-logs-single` | 0.13.13 (appVersion v1.54.0, released 13 Nov 2026) | [chart source](https://github.com/VictoriaMetrics/helm-charts/tree/master/charts/victoria-logs-single), rendered locally with `helm template` |
| Helm chart `victoria-logs-collector` | 0.3.9 (appVersion v1.54.0) | [chart source](https://github.com/VictoriaMetrics/helm-charts/tree/master/charts/victoria-logs-collector) |
| Fluent Bit | 5.1.3 | [release v5.1.3](https://github.com/fluent/fluent-bit/releases/tag/v5.1.3), chart appVersion |
| Helm chart `fluent/fluent-bit` | 0.58.3 | [chart source](https://github.com/fluent/helm-charts/tree/main/charts/fluent-bit) |
| Grafana | 13.3.1 | appVersion of the chart below |
| Helm chart `grafana-community/grafana` | 14.5.0 | [chart source](https://github.com/grafana-community/helm-charts/tree/main/charts/grafana) |
| VictoriaLogs Grafana datasource plugin | plugin ID `victoriametrics-logs-datasource`, catalog version 0.34.0 | [`plugin.json` in the plugin repo](https://github.com/VictoriaMetrics/victorialogs-datasource) and the [Grafana plugin catalog page](https://grafana.com/grafana/plugins/victoriametrics-logs-datasource/) |
| Kubernetes / MicroK8s / containerd | 1.35 / 1.35.6 / 2.1.6 | Taken from the lab description, not independently verified |

Two corrections to keep in mind:

- The `victoria-logs-single` 0.13.13 chart does not deploy a collector by default, but it has not removed the option entirely: its `Chart.yaml` still declares an optional `vector` subchart, guarded by `vector.enabled`, which defaults to `false` ([chart source](https://github.com/VictoriaMetrics/helm-charts/tree/master/charts/victoria-logs-single)). The dedicated collector chart is `victoria-logs-collector`, which runs `vlagent` ([vlagent docs](https://docs.victoriametrics.com/victorialogs/vlagent/#collect-kubernetes-pod-logs)).
- The plugin's main branch already documents an unreleased change that will require VictoriaLogs v1.54.0 or newer ([plugin repo README, compatibility section](https://github.com/VictoriaMetrics/victorialogs-datasource)). That is fine for this lab, which runs v1.54.0.

## Table of contents

- [1. Logging fundamentals](#1.%20Logging%20fundamentals)
  - [1.1 What a log is](#1.1%20What%20a%20log%20is)
  - [1.2 Unstructured and structured logs](#1.2%20Unstructured%20and%20structured%20logs)
  - [1.3 Log levels](#1.3%20Log%20levels)
  - [1.4 Why centralize logs](#1.4%20Why%20centralize%20logs)
  - [1.5 Logs, metrics and traces](#1.5%20Logs,%20metrics%20and%20traces)
  - [1.6 Cost and retention thinking](#1.6%20Cost%20and%20retention%20thinking)
- [2. How logs flow in Kubernetes](#2.%20How%20logs%20flow%20in%20Kubernetes)
  - [2.1 The end-to-end path](#2.1%20The%20end-to-end%20path)
  - [2.2 Container logs on the node](#2.2%20Container%20logs%20on%20the%20node)
  - [2.3 Node logs: journald](#2.3%20Node%20logs%20journald)
  - [2.4 Where the collector fits](#2.4%20Where%20the%20collector%20fits)
- [3. VictoriaLogs at a glance](#3.%20VictoriaLogs%20at%20a%20glance)
- [4. The data model](#4.%20The%20data%20model)
  - [4.1 Log entries and fields](#4.1%20Log%20entries%20and%20fields)
  - [4.2 The message field `_msg`](#4.2%20The%20message%20field%20_msg)
  - [4.3 The time field `_time`](#4.3%20The%20time%20field%20_time)
  - [4.4 Streams: `_stream` and `_stream_id`](#4.4%20Streams%20_stream%20and%20_stream_id)
  - [4.5 How streams are stored on disk](#4.5%20How%20streams%20are%20stored%20on%20disk)
  - [4.6 Stream cardinality: the one way to hurt VictoriaLogs](#4.6%20Stream%20cardinality%20the%20one%20way%20to%20hurt%20VictoriaLogs)
  - [4.7 Choosing stream fields for Kubernetes](#4.7%20Choosing%20stream%20fields%20for%20Kubernetes)
  - [4.8 Limits worth knowing](#4.8%20Limits%20worth%20knowing)
- [5. Architecture](#5.%20Architecture)
  - [5.1 Single-node](#5.1%20Single-node)
  - [5.2 Cluster mode: vlinsert, vlselect, vlstorage](#5.2%20Cluster%20mode%20vlinsert,%20vlselect,%20vlstorage)
  - [5.3 vlagent and the collector chart](#5.3%20vlagent%20and%20the%20collector%20chart)
  - [5.4 Storage layout and partitions](#5.4%20Storage%20layout%20and%20partitions)
  - [5.5 Retention by time and by disk space](#5.5%20Retention%20by%20time%20and%20by%20disk%20space)
  - [5.6 Compression, memory and CPU](#5.6%20Compression,%20memory%20and%20CPU)
  - [5.7 Key flags cheat sheet](#5.7%20Key%20flags%20cheat%20sheet)
  - [5.8 Multitenancy and security basics](#5.8%20Multitenancy%20and%20security%20basics)
- [6. Ingestion](#6.%20Ingestion)
  - [6.1 Supported protocols](#6.1%20Supported%20protocols)
  - [6.2 HTTP query parameters and headers](#6.2%20HTTP%20query%20parameters%20and%20headers)
  - [6.3 Trying ingestion with curl](#6.3%20Trying%20ingestion%20with%20curl)
  - [6.4 Fluent Bit to VictoriaLogs walkthrough](#6.4%20Fluent%20Bit%20to%20VictoriaLogs%20walkthrough)
  - [6.5 Debugging ingestion](#6.5%20Debugging%20ingestion)
- [7. LogsQL deep dive](#7.%20LogsQL%20deep%20dive)
  - [7.1 Mental model](#7.1%20Mental%20model)
  - [7.2 Words and tokens](#7.2%20Words%20and%20tokens)
  - [7.3 Filters](#7.3%20Filters)
  - [7.4 Logical operators](#7.4%20Logical%20operators)
  - [7.5 Pipes](#7.5%20Pipes)
  - [7.6 Stats functions](#7.6%20Stats%20functions)
  - [7.7 Performance habits](#7.7%20Performance%20habits)
  - [7.8 Kubernetes cookbook](#7.8%20Kubernetes%20cookbook)
- [8. Looking at logs: API, vmui, vlogscli, Grafana](#8.%20Looking%20at%20logs%20API,%20vmui,%20vlogscli,%20Grafana)
  - [8.1 HTTP query API](#8.1%20HTTP%20query%20API)
  - [8.2 vmui](#8.2%20vmui)
  - [8.3 vlogscli](#8.3%20vlogscli)
  - [8.4 Grafana with the VictoriaLogs plugin](#8.4%20Grafana%20with%20the%20VictoriaLogs%20plugin)
- [9. Comparison with Loki, Elasticsearch and OpenSearch](#9.%20Comparison%20with%20Loki,%20Elasticsearch%20and%20OpenSearch)
- [10. The victoria-logs-single Helm chart](#10.%20The%20victoria-logs-single%20Helm%20chart)
- [11. Operations](#11.%20Operations)
  - [11.1 Sizing](#11.1%20Sizing)
  - [11.2 Monitoring VictoriaLogs itself](#11.2%20Monitoring%20VictoriaLogs%20itself)
  - [11.3 Troubleshooting playbook](#11.3%20Troubleshooting%20playbook)
  - [11.4 Backups](#11.4%20Backups)
  - [11.5 Upgrades](#11.5%20Upgrades)
  - [11.6 Deleting logs](#11.6%20Deleting%20logs)
- [12. Hands-on labs](#12.%20Hands-on%20labs)
  - [Lab 1: Health and configuration](#Lab%201%20Health%20and%20configuration)
  - [Lab 2: First look at real data](#Lab%202%20First%20look%20at%20real%20data)
  - [Lab 3: Inventory of fields and streams](#Lab%203%20Inventory%20of%20fields%20and%20streams)
  - [Lab 4: Write your own logs into a sandbox tenant](#Lab%204%20Write%20your%20own%20logs%20into%20a%20sandbox%20tenant)
  - [Lab 5: Dry run with debug](#Lab%205%20Dry%20run%20with%20debug)
  - [Lab 6: Filter semantics on real data](#Lab%206%20Filter%20semantics%20on%20real%20data)
  - [Lab 7: A crashing pod](#Lab%207%20A%20crashing%20pod)
  - [Lab 8: Node services from journald](#Lab%208%20Node%20services%20from%20journald)
  - [Lab 9: Stats over time](#Lab%209%20Stats%20over%20time)
  - [Lab 10: Live tailing](#Lab%2010%20Live%20tailing)
  - [Lab 11: Feel the cardinality](#Lab%2011%20Feel%20the%20cardinality)
  - [Lab 12: Grafana](#Lab%2012%20Grafana)
  - [Lab 13: Storage internals](#Lab%2013%20Storage%20internals)
  - [Lab 14: Snapshot drill](#Lab%2014%20Snapshot%20drill)
  - [Cleanup](#Cleanup)
- [13. Self-check quizzes](#13.%20Self-check%20quizzes)
- [14. Glossary](#14.%20Glossary)
- [15. Further reading](#15.%20Further%20reading)
- [16. How this lab uses it](#16.%20How%20this%20lab%20uses%20it)
  - [16.1 The design](#16.1%20The%20design)
  - [16.2 Suggested stream fields and why](#16.2%20Suggested%20stream%20fields%20and%20why)
  - [16.3 Planned configuration sketch](#16.3%20Planned%20configuration%20sketch)
  - [16.4 To be confirmed after deployment](#16.4%20To%20be%20confirmed%20after%20deployment)
  - [16.5 Day-one checklist](#16.5%20Day-one%20checklist)

## 1. Logging fundamentals

### 1.1 What a log is

A log is a timestamped record of something a program decided to tell you about: "server started", "request served in 12 ms", "cannot connect to database". OpenTelemetry defines a log simply as ["a recording of an event"](https://opentelemetry.io/docs/concepts/signals/). Each record usually has three parts:

- **When**: a timestamp.
- **What**: a message, the human-readable text.
- **Context**: extra details such as which program, which host, which request, how long it took.

Programs write logs to a file, to the terminal (`stdout` and `stderr`), or to a system service like journald. In Kubernetes the convention is to write to `stdout` and `stderr`: the Kubernetes docs call this ["the easiest and most adopted logging method for containerized applications"](https://kubernetes.io/docs/concepts/cluster-administration/logging/).

### 1.2 Unstructured and structured logs

**Unstructured** logs are free text. They are easy for humans and hard for machines:

```text
2026-11-20 10:15:02 ERROR failed to connect to db host=postgres-rw port=5432 after 3 retries
```

To answer "how many connection failures per host?" a machine has to parse that text, and every program formats text differently.

**Structured** logs are key/value records. The two common encodings are:

- **JSON**, one object per line (often called [JSON lines or ndjson](https://jsonlines.org/)):

  ```json
  {"ts":"2026-11-20T10:15:02Z","level":"error","msg":"failed to connect to db","host":"postgres-rw","port":5432,"retries":3}
  ```

- **logfmt**, a flat list of `key=value` pairs ([description and examples](https://brandur.org/logfmt)):

  ```text
  ts=2026-11-20T10:15:02Z level=error msg="failed to connect to db" host=postgres-rw port=5432 retries=3
  ```

Structured logs let a log database filter and aggregate on fields (`level`, `host`) without guessing. VictoriaLogs handles both kinds, but it shines with structured logs: its docs recommend storing labels as separate fields rather than packing them into the message, because ["storing labels separately results in much faster filtering on such labels"](https://docs.victoriametrics.com/victorialogs/logql-to-logsql/#data-model).

### 1.3 Log levels

A level says how important a record is. The most formal scale comes from syslog, [RFC 5424 section 6.2.1](https://datatracker.ietf.org/doc/html/rfc5424#section-6.2.1), which journald also uses for its `PRIORITY` field ([journald fields](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html)):

| Code | Name | Meaning |
|---|---|---|
| 0 | Emergency | system is unusable |
| 1 | Alert | action must be taken immediately |
| 2 | Critical | critical conditions |
| 3 | Error | error conditions |
| 4 | Warning | warning conditions |
| 5 | Notice | normal but significant condition |
| 6 | Informational | informational messages |
| 7 | Debug | debug-level messages |

Application frameworks use their own, similar names (`debug`, `info`, `warn`, `error`, `fatal`), and there is no universal field name or spelling. One app writes `"level":"error"`, another `"severity":"ERROR"`, and Kubernetes components using klog start each line with a level letter and the date, in the form `Lmmdd hh:mm:ss.uuuuuu threadid file:line] msg` where `L` is one of `I`, `W`, `E`, `F` ([klog source](https://github.com/kubernetes/klog/blob/main/klog.go); example in [Kubernetes system logs](https://kubernetes.io/docs/concepts/cluster-administration/system-logs/)). So `E1120 ...` is an error logged on 20 November. Also, klog ["Output will always be written to stderr, regardless of the output format"](https://kubernetes.io/docs/concepts/cluster-administration/system-logs/), so "written to stderr" does not mean "is an error". Lower numbers mean worse problems in syslog, so "errors and worse" is `PRIORITY <= 3`. You will see in section 7 how to deal with this mix when querying.

### 1.4 Why centralize logs

Logs left on each machine have three problems:

1. **They disappear.** The Kubernetes docs are explicit: ["If a pod is evicted from the node, all corresponding containers are also evicted, along with their logs."](https://kubernetes.io/docs/concepts/cluster-administration/logging/) Rotation also deletes old files, and `kubectl logs` only shows the latest file: ["Only the contents of the latest log file are available through `kubectl logs`."](https://kubernetes.io/docs/concepts/cluster-administration/logging/#log-rotation)
2. **They are scattered.** To debug a problem that touches CoreDNS, Envoy Gateway and Postgres you would need three `kubectl logs` commands, maybe on two nodes, plus `journalctl` for node services.
3. **They are hard to analyse.** You cannot ask "which namespace produced the most errors in the last day?" with `grep` across machines.

Centralized logging copies every log line, as it is written, into one store with its own lifecycle. Kubernetes calls this [cluster-level logging](https://kubernetes.io/docs/concepts/cluster-administration/logging/): ["logs should have a separate storage and lifecycle independent of nodes, pods, or containers."](https://kubernetes.io/docs/concepts/cluster-administration/logging/) Kubernetes itself ["does not provide a native storage solution for log data"](https://kubernetes.io/docs/concepts/cluster-administration/logging/), which is why you add a collector (Fluent Bit) and a store (VictoriaLogs).

### 1.5 Logs, metrics and traces

The three classic observability signals answer different questions ([OpenTelemetry signals](https://opentelemetry.io/docs/concepts/signals/)):

| Signal | What it is | Good at | Weak at | In this lab |
|---|---|---|---|---|
| Metrics | ["A measurement captured at runtime"](https://opentelemetry.io/docs/concepts/signals/), stored as numbers over time | Cheap trends, dashboards, alerting ("CPU is 90%") | Explaining *why* something happened | VictoriaMetrics, see [`victoriametrics.md`](victoriametrics.md) |
| Logs | ["A recording of an event"](https://opentelemetry.io/docs/concepts/signals/) | Detail and context for one event ("this request failed because ...") | Expensive at high volume, harder to aggregate | VictoriaLogs (this guide) |
| Traces | ["The path of a request through your application"](https://opentelemetry.io/docs/concepts/signals/) | Following one request across services | Need app instrumentation | Not deployed |

A typical workflow: a metric shows something is wrong (error rate jumped at 10:15), logs explain what happened (the database refused connections), and traces show where a single slow request spent its time. Logs can also produce metrics: counting error lines per minute is a log-derived metric, and LogsQL does that with its `stats` pipe (section 7).

### 1.6 Cost and retention thinking

Logs are the bulkiest signal. Three questions decide how much you pay in disk, RAM and attention:

- **How much do you produce?** Measure bytes per day before guessing. Chatty debug logging can dominate everything else.
- **How long do you need it?** Most debugging happens within hours or days. This lab chose 14 days.
- **What is the hard ceiling?** A disk cap protects the node from a log storm. This lab chose 10 GiB.

VictoriaLogs helps on cost because it compresses well: its docs say it ["usually compresses logs by 10x or more times"](https://docs.victoriametrics.com/victorialogs/#retention-by-disk-space-usage). It supports both a time limit and a disk-space limit at the same time, whichever hits first (section 5.5). A useful habit: decide what you would never query (for example health-check access logs) and drop it at the collector instead of paying to store it.

## 2. How logs flow in Kubernetes

### 2.1 The end-to-end path

```mermaid
flowchart LR
  A["App in container<br/>writes to stdout/stderr"] --> B["containerd<br/>(container runtime)"]
  B --> C["CRI log files<br/>/var/log/pods/..."]
  C --> D["Fluent Bit DaemonSet<br/>(tail + kubernetes filter)"]
  J["Node services<br/>kubelite, dqlite, containerd, kernel"] --> K["journald<br/>/var/log/journal"]
  K --> D
  D -->|"HTTP POST<br/>/insert/jsonline"| E["VictoriaLogs<br/>(store + index)"]
  E -->|"LogsQL over HTTP"| F["Grafana / vmui / curl"]
```

Step by step:

1. The application writes a line to `stdout` or `stderr`.
2. The container runtime captures it. ["A container runtime handles and redirects any output generated to a containerized application's `stdout` and `stderr` streams. ... the integration with the kubelet is standardized as the _CRI logging format_."](https://kubernetes.io/docs/concepts/cluster-administration/logging/)
3. The runtime writes it to a file on the node. ["By default, kubelet directs your container runtime to write logs into directories within `/var/log/pods`."](https://kubernetes.io/docs/concepts/cluster-administration/logging/) `/var/log/containers` holds symlinks to these files, and that is the path most collectors watch.
4. A **node-level logging agent** (the collector) tails those files. Kubernetes recommends running it as a DaemonSet, one per node: ["Because the logging agent must run on every node, it is recommended to run the agent as a `DaemonSet`."](https://kubernetes.io/docs/concepts/cluster-administration/logging/)
5. The collector enriches each line (namespace, pod, container) and ships it to VictoriaLogs over HTTP.
6. VictoriaLogs stores, compresses and indexes it, and answers queries from Grafana, its own web UI (vmui), or `curl`.

### 2.2 Container logs on the node

Each line in a CRI log file looks like this (example from the [Fluent Bit multiline docs](https://docs.fluentbit.io/manual/pipeline/parsers/multiline-parsing)):

```text
2024-01-15T10:30:45.123456789Z stdout F Complete log message
2024-01-15T10:30:46.123456789Z stderr P This is a partial
2024-01-15T10:30:46.123456790Z stderr P message that spans
2024-01-15T10:30:46.123456791Z stderr F multiple lines
```

The fields are: the runtime's timestamp, the stream (`stdout` or `stderr`), a flag (`F` for a full line, `P` for a partial line that continues on the next one), and the text. Fluent Bit's built-in `cri` parser uses exactly this regular expression, `^(?<time>.+?) (?<stream>stdout|stderr) (?<_p>F|P) (?<log>.*)$`, with `time` as its time key ([Fluent Bit v5.1.3 source](https://github.com/fluent/fluent-bit/blob/v5.1.3/src/multiline/flb_ml_parser_cri.c)). So after parsing, the record has a `log` field (the text) and a `stream` field (`stdout` or `stderr`), and the record timestamp is the runtime's timestamp.

The kubelet rotates these files. Defaults are `containerLogMaxSize: 10Mi` and `containerLogMaxFiles: 5` ([log rotation](https://kubernetes.io/docs/concepts/cluster-administration/logging/#log-rotation)), which matches this lab: at most about 50 MiB per container stays on disk. That is another reason to ship logs off the node quickly: a noisy container can rotate through its 50 MiB in minutes.

### 2.3 Node logs: journald

Not everything runs in a pod. ["On Linux nodes that use systemd, the kubelet and container runtime write to journald by default."](https://kubernetes.io/docs/concepts/cluster-administration/logging/) MicroK8s runs its control plane as snap services. Since 1.21, ["many individual services ... were consolidated into a single kubelite service"](https://canonical.com/microk8s/docs/configuring-services), and the services you care about here are ([MicroK8s services](https://canonical.com/microk8s/docs/configuring-services)):

| systemd unit | What it runs |
|---|---|
| `snap.microk8s.daemon-kubelite` | scheduler, controller manager, proxy, kubelet and API server as subprocesses |
| `snap.microk8s.daemon-k8s-dqlite` | the dqlite datastore holding Kubernetes state |
| `snap.microk8s.daemon-containerd` | the container runtime |
| `snap.microk8s.daemon-apiserver-proxy` | on worker nodes (1.25+), a proxy to the control plane API |

Kernel messages (OOM kills, disk errors, network driver resets) also land in journald, with `_TRANSPORT=kernel` ([journald fields](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html)). Useful journald fields:

| Field | Meaning ([source](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html)) |
|---|---|
| `MESSAGE` | "The human-readable message string for this entry." |
| `PRIORITY` | 0 (emerg) to 7 (debug), as a decimal string |
| `_SYSTEMD_UNIT` | the unit that produced the entry |
| `_HOSTNAME` | "The hostname of the originating host." |
| `_TRANSPORT` | how the entry arrived: `audit`, `driver`, `syslog`, `journal`, `stdout`, `kernel` |
| `SYSLOG_IDENTIFIER` | the program tag |
| `_PID`, `_BOOT_ID` | process ID and boot ID (change on restart / reboot) |

### 2.4 Where the collector fits

The collector is the only component that touches node files. It reads CRI files and the journal, attaches Kubernetes metadata by asking the API server, and pushes batches to VictoriaLogs. This guide uses Fluent Bit; section 6.4 shows exactly what VictoriaLogs needs from it, and [`fluentbit.md`](fluentbit.md) covers Fluent Bit itself (inputs, buffering, back-pressure, its own metrics). An alternative is VictoriaMetrics' own collector, `vlagent`, covered in section 5.3.

## 3. VictoriaLogs at a glance

VictoriaLogs is an open-source log database from the VictoriaMetrics team, released under Apache 2.0 ([overview](https://docs.victoriametrics.com/victorialogs/)). Its key design ideas, each explained later:

- **One binary, almost no tuning.** ["No need in tuning for VictoriaLogs - it uses reasonable defaults for command-line flags, which are automatically adjusted for the available CPU and RAM resources."](https://docs.victoriametrics.com/victorialogs/#tuning)
- **Every field is indexed for search.** ["VictoriaLogs automatically indexes all the fields in all the ingested logs."](https://docs.victoriametrics.com/victorialogs/keyconcepts/#data-model) There is no schema or mapping to design.
- **Streams.** Logs from one application instance are grouped into a stream and stored together, which improves compression and query speed (section 4.4).
- **Columnar storage in daily partitions.** Each field is stored as its own column, blocks are skipped with bloom filters, and each day is a separate directory, which makes retention cheap ([how it works](https://docs.victoriametrics.com/victorialogs/faq/#how-does-victorialogs-work)).
- **LogsQL.** A query language built for logs: filters to select lines, pipes to transform and aggregate ([LogsQL](https://docs.victoriametrics.com/victorialogs/logsql/)).
- **Many ingestion protocols.** JSON lines, Elasticsearch bulk, Loki, OpenTelemetry, syslog, journald, Datadog, Splunk (section 6).
- **Built-in web UI (vmui)** and an official Grafana datasource plugin.

The project claims it ["uses up to 30x less RAM and up to 15x less disk space than other solutions such as Elasticsearch and Grafana Loki"](https://docs.victoriametrics.com/victorialogs/). Treat that as a vendor benchmark claim, not a guarantee for your workload (section 9 discusses trade-offs).

## 4. The data model

This is the most important section. If you understand fields and streams, everything else (ingestion parameters, query speed, disk use) follows.

### 4.1 Log entries and fields

A log entry in VictoriaLogs is a flat set of `field=value` pairs, both strings. ["A single log entry can be expressed as a single-level JSON object with string keys and string values."](https://docs.victoriametrics.com/victorialogs/keyconcepts/#data-model) For example:

```json
{
  "_time": "2026-11-20T10:15:02Z",
  "_msg": "failed to connect to db",
  "kubernetes.namespace_name": "default",
  "kubernetes.pod_name": "shop-7d9f6c5b8-x2k4f",
  "level": "error",
  "retries": "3"
}
```

Rules applied during ingestion ([data model](https://docs.victoriametrics.com/victorialogs/keyconcepts/#data-model)):

- **Nested JSON is flattened** with dots: `{"host":{"os":{"version":"1.2.3"}}}` becomes `host.os.version=1.2.3`. This is why Fluent Bit's nested `kubernetes` object becomes fields like `kubernetes.pod_name`.
- **Numbers, booleans and arrays become strings**: `"offset": 12345` becomes `"12345"`, an array becomes its JSON text. Numeric filters and math still work on numeric-looking strings (section 7).
- **Empty values are the same as missing values.** `{"_msg":"foo","x":""}` equals `{"_msg":"foo"}`.
- **All fields are indexed** for full-text search.
- To keep a nested object as one JSON string instead of flattening it, list it in `preserve_json_keys` at ingestion ([HTTP parameters](https://docs.victoriametrics.com/victorialogs/data-ingestion/#http-parameters)).

There are four special fields, all starting with an underscore: `_msg`, `_time`, `_stream` and `_stream_id`. Everything else is an ordinary field.

### 4.2 The message field `_msg`

Every entry is expected to have `_msg`, the human-readable text. If your source calls it something else, tell VictoriaLogs at ingestion with the `_msg_field` query arg (or `VL-Msg-Field` header). It accepts a comma-separated list, and ["the first non-empty field from the list is treated as log message"](https://docs.victoriametrics.com/victorialogs/data-ingestion/#http-query-string-parameters). If nothing is found, `_msg` is set to the `-defaultMsgValue` flag, whose default is the text `missing _msg field; see https://docs.victoriametrics.com/victorialogs/keyconcepts/#message-field` ([flags](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags)).

If you see that text in your logs, your `_msg_field` setting does not match your data. That is the single most common ingestion mistake, and it is easy to fix (section 6.4).

### 4.3 The time field `_time`

`_time` is when the event happened. It accepts RFC 3339 / ISO 8601 strings or Unix timestamps in seconds, milliseconds, microseconds or nanoseconds ([time field](https://docs.victoriametrics.com/victorialogs/keyconcepts/#time-field)). Use `_time_field` (or `VL-Time-Field`) to read it from another field. ["If `_time` field is missing, or if it equals `0`, or if it equals `-`, then the data ingestion time is used as log entry timestamp."](https://docs.victoriametrics.com/victorialogs/keyconcepts/#time-field)

Two consequences:

- A timestamp without a timezone is parsed in the server's local timezone ([server-side timezone](https://docs.victoriametrics.com/victorialogs/#server-side-timezone)). Prefer timestamps with `Z` or an offset.
- Logs outside `[now - retentionPeriod, now + futureRetention]` are **dropped at ingestion** and counted in `vl_rows_dropped_total` ([retention](https://docs.victoriametrics.com/victorialogs/#retention)). A node with a badly wrong clock can silently lose logs this way.

### 4.4 Streams: `_stream` and `_stream_id`

A **log stream** is the sequence of logs from one application instance. VictoriaLogs says: ["Log entries received from a single application instance form a log stream in VictoriaLogs."](https://docs.victoriametrics.com/victorialogs/keyconcepts/#stream-fields) You tell it which fields identify the instance with `_stream_fields` at ingestion. Those are the **stream fields**. Each entry then gets:

- `_stream`: the stream fields rendered like Prometheus labels, for example `{kubernetes.namespace_name="kube-system",kubernetes.pod_name="coredns-abc12",kubernetes.container_name="coredns"}`.
- `_stream_id`: a unique ID for that stream, usable in the `_stream_id:...` filter.

What happens depending on what you send ([stream fields](https://docs.victoriametrics.com/victorialogs/keyconcepts/#stream-fields)):

```mermaid
flowchart LR
  A["Incoming entry"] --> B{"_stream_fields set?"}
  B -- no --> C["_stream = {}<br/>(one big stream)"]
  B -- yes --> D{"all listed fields present?"}
  D -- yes --> E["_stream from all listed fields"]
  D -- no --> F["_stream from the fields that exist<br/>(still a distinct stream)"]
```

Why streams matter:

- **Compression.** Logs of one instance look alike, so storing them together compresses better: ["a log stream from a single application instance is usually compressed better than a mixed log stream from multiple distinct applications."](https://docs.victoriametrics.com/victorialogs/keyconcepts/#stream-fields)
- **Query speed.** A stream filter like `{kubernetes.namespace_name="flux-system"}` lets VictoriaLogs skip every block belonging to other streams.

**Stream fields vs regular fields.** Both are stored and searchable. The difference is that stream fields decide *grouping on disk* and can be used in the fast `{...}` stream filter. A regular field such as `level` or `trace_id` is still fully indexed for search, but does not split data into streams. The LogsQL docs show the speed difference: `{app="nginx"}` is equivalent to `app:="nginx"` ["but the upper query usually works much faster"](https://docs.victoriametrics.com/victorialogs/logsql/#stream-filter).

### 4.5 How streams are stored on disk

A short tour of the storage engine, from the [FAQ](https://docs.victoriametrics.com/victorialogs/faq/#how-does-victorialogs-work) and the VictoriaMetrics blog post on [columnar storage internals](https://victoriametrics.com/blog/victorialogs-internals-columnar-storage-on-disk/):

```text
<storageDataPath>/
  partitions/
    20261119/            one directory per UTC day
      datadb/            "parts": immutable files holding the log data
      indexdb/           catalog of the streams seen that day
    20261120/
      datadb/
      indexdb/
```

- **Daily partitions.** ["The per-day subdirectories have `YYYYMMDD` names"](https://docs.victoriametrics.com/victorialogs/#partitions-lifecycle) under `partitions/`. Retention deletes whole day directories, which is fast. A query with a time filter only opens the days it needs.
- **indexdb** is the per-day stream catalog: which streams exist and which fields they carry. A stream filter consults it first ([blog](https://victoriametrics.com/blog/victorialogs-internals-columnar-storage-on-disk/#2-daily-partitions)).
- **Parts and blocks.** Data is written as immutable parts, merged in the background into bigger parts. Inside a part, rows are packed into blocks; each block holds rows from **one stream**, sorted by time, capped at roughly 2 MiB uncompressed ([blog](https://victoriametrics.com/blog/victorialogs-internals-columnar-storage-on-disk/#41-logs-are-grouped-into-blocks-by-stream-and-by-time)).
- **Columns.** ["it stores log fields into distinct data blocks. E.g. values for the same log field across multiple log entries are stored in a single data block. This allows reading data blocks only for the needed fields during querying."](https://docs.victoriametrics.com/victorialogs/faq/#how-does-victorialogs-work)
- **Bloom filters** per block and column answer "could this word be in this block?" so blocks without the word are skipped ([FAQ](https://docs.victoriametrics.com/victorialogs/faq/#how-does-victorialogs-work)).
- **Sparse time index** lets time filters skip blocks too ([FAQ](https://docs.victoriametrics.com/victorialogs/faq/#how-does-victorialogs-work)).

So a query such as `_time:1h {kubernetes.namespace_name="flux-system"} error` touches: one or two day partitions, then only flux-system streams, then only blocks whose bloom filter might contain `error`, then only the `_msg` column. That is why time filters and stream filters are the two biggest performance levers.

### 4.6 Stream cardinality: the one way to hurt VictoriaLogs

**Cardinality** means "how many distinct values". VictoriaLogs is fine with high-cardinality *fields*: ["VictoriaLogs works perfectly with such fields unless they are associated with log streams."](https://docs.victoriametrics.com/victorialogs/keyconcepts/#high-cardinality) The danger is putting a frequently changing field into `_stream_fields`, because every new combination of stream field values creates a new stream. The docs list the effects: slower ingestion and queries, more memory, CPU, disk space and disk I/O ([high cardinality](https://docs.victoriametrics.com/victorialogs/keyconcepts/#high-cardinality)). The rule: ["Never add non-constant fields to streams if these fields may change with every log entry of the same stream."](https://docs.victoriametrics.com/victorialogs/keyconcepts/#how-to-determine-which-fields-must-be-associated-with-log-streams)

Concrete bad examples for this cluster (the reasoning is mine, built on the rule above):

| `_stream_fields` value | What goes wrong |
|---|---|
| `kubernetes.pod_name,trace_id` | A new stream per request. Classic high cardinality. |
| `kubernetes.pod_name,client_ip` | A new stream per client address. |
| `log` (the whole message) | Every distinct line becomes its own stream. Catastrophic. |
| `date` (the timestamp) | Every timestamp becomes a stream. Catastrophic. |
| `kubernetes.pod_name,level` | Not explosive (a handful of levels), but splits one container's output into several streams, which breaks "one stream = one instance" and gains nothing. |
| `kubernetes.docker_id` instead of container name | Bounded, but every container restart creates a new stream. A crash-looping pod churns streams. |
| `_SYSTEMD_UNIT` when templated units exist | VictoriaLogs' journald docs warn that units like `systemd-coredump@.service` can create unbounded values ([journald stream fields](https://docs.victoriametrics.com/victorialogs/data-ingestion/journald/#stream-fields)). |
| `_PID` | Changes on every service restart. |

The opposite mistake is too *coarse*: no `_stream_fields` at all puts everything into `{}`, and a single stream for a whole namespace mixes many apps. Both waste the compression and filtering benefits. The VictoriaMetrics blog calls the coarse case a "fat stream" and fixes it by adding a pod field ([concepts blog](https://victoriametrics.com/blog/victorialogs-concepts-message-time-stream/)).

How to detect a cardinality problem:

- The `vl_streams_created_total` metric. ["If this metric increases much faster than expected outside the normal creation of daily partitions, then there is a high chance of high-cardinality issues"](https://docs.victoriametrics.com/victorialogs/keyconcepts/#high-cardinality). Note it counts a stream again in each new daily partition, so a jump at midnight UTC is normal.
- The query `_time:1d | count_uniq(_stream_id)` returns the number of streams in the last day ([LogsQL troubleshooting](https://docs.victoriametrics.com/victorialogs/logsql/#check-the-number-of-unique-log-streams)).
- The `-logNewStreams` flag, or a temporary `POST /internal/log_new_streams?seconds=N`, logs every newly created stream so you can see which field varies ([logging new streams](https://docs.victoriametrics.com/victorialogs/#logging-new-streams)).

### 4.7 Choosing stream fields for Kubernetes

The docs give a clear test ([how to choose](https://docs.victoriametrics.com/victorialogs/keyconcepts/#how-to-determine-which-fields-must-be-associated-with-log-streams)):

1. Include fields that **identify the instance** (container, instance, host).
2. Optionally add fields that **stay constant for the instance's lifetime** and that you filter on often (namespace, node, pod, job).
3. ["There is **no need to add all the constant fields to log streams**"](https://docs.victoriametrics.com/victorialogs/keyconcepts/#how-to-determine-which-fields-must-be-associated-with-log-streams).
4. Never add per-event fields.

For container logs, the docs' own example uses namespace, node name, pod name and container name ([stream fields](https://docs.victoriametrics.com/victorialogs/keyconcepts/#stream-fields)). The field *names* depend on your collector. With Fluent Bit's Kubernetes filter the metadata arrives as a nested `kubernetes` object with keys such as `pod_name`, `namespace_name`, `container_name` and `host` ([example record](https://docs.fluentbit.io/manual/pipeline/filters/kubernetes)), which VictoriaLogs flattens to:

```text
kubernetes.namespace_name,kubernetes.pod_name,kubernetes.container_name,kubernetes.host
```

Why each one:

- `kubernetes.namespace_name`: constant, and the most common filter.
- `kubernetes.pod_name`: identifies the instance. Pod names of Deployments carry random suffixes, so each rollout creates new streams. That is normal, bounded churn.
- `kubernetes.container_name`: separates containers in multi-container pods (for example a CloudNativePG instance and its sidecars).
- `kubernetes.host` (node name): constant for a pod's lifetime, so it adds **no** extra streams, but it enables a fast `{kubernetes.host="dell"}` filter. It is optional.

For comparison, `vlagent` uses `kubernetes.container_name`, `kubernetes.pod_name`, `kubernetes.pod_namespace` by default ([vlagent stream fields](https://docs.victoriametrics.com/victorialogs/vlagent/#stream-fields)): the same idea with different field names.

For journald entries, VictoriaLogs' own journald endpoint defaults to `(_MACHINE_ID, _HOSTNAME, _SYSTEMD_UNIT)` and suggests `_TRANSPORT` ["to separate out kernel and audit logs which are not associated with a `_SYSTEMD_UNIT`"](https://docs.victoriametrics.com/victorialogs/data-ingestion/journald/#stream-fields). For journald sent by Fluent Bit, a good set is `_HOSTNAME,_SYSTEMD_UNIT,_TRANSPORT`. Section 16 applies this to the lab.

### 4.8 Limits worth knowing

| Limit | Value | Source |
|---|---|---|
| Max size of one log entry | 2 MB, hardcoded; lower it with `-insert.maxLineSizeBytes` (default 256 KiB per line) | [FAQ](https://docs.victoriametrics.com/victorialogs/faq/#what-length-a-log-record-is-expected-to-have), [flags](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags) |
| Best performance | entries up to about 10 KB; OK up to 100 KB | [FAQ](https://docs.victoriametrics.com/victorialogs/faq/#what-length-a-log-record-is-expected-to-have) |
| Field name length | 128 bytes; longer names cause the entry to be ignored | [FAQ](https://docs.victoriametrics.com/victorialogs/faq/#what-is-the-maximum-supported-field-name-length) |
| Fields per entry | 2000 hardcoded; `-insert.maxFieldsPerLine` defaults to 1000 | [FAQ](https://docs.victoriametrics.com/victorialogs/faq/#how-many-fields-a-single-log-entry-may-contain), [flags](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags) |

The FAQ warns about JSON with unbounded *key names* (for example `items.item-1` ... `items.item-N`): ["Do not ingest such logs into VictoriaLogs."](https://docs.victoriametrics.com/victorialogs/faq/#how-many-fields-a-single-log-entry-may-contain) Use `preserve_json_keys=items` to keep such an object as one string.

## 5. Architecture

### 5.1 Single-node

Single-node VictoriaLogs is one process that accepts writes, stores data and answers queries, all on one HTTP port, `9428` by default ([cluster docs](https://docs.victoriametrics.com/victorialogs/cluster/#architecture)). The docs recommend staying on single-node as long as one machine can carry the load: ["If you have the ability to run a single-node VictoriaLogs on a host with more CPU / RAM / storage space / storage IO, then it is preferred to do this instead of switching to cluster mode"](https://docs.victoriametrics.com/victorialogs/cluster/), because it is simpler and faster on the same hardware. For a homelab, single-node is the right size.

Useful endpoints on port 9428:

| Path | Purpose |
|---|---|
| `/insert/...` | ingestion (section 6) |
| `/select/logsql/...` | queries (section 8.1) |
| `/select/vmui/` | web UI ([web UI](https://docs.victoriametrics.com/victorialogs/querying/#web-ui)) |
| `/metrics` | Prometheus-format self metrics ([monitoring](https://docs.victoriametrics.com/victorialogs/#monitoring)) |
| `/health` | health check; the Helm chart uses it as the readiness probe (seen in the rendered chart, section 10) |
| `/internal/partition/...` | partition and snapshot management, `POST` only ([partitions](https://docs.victoriametrics.com/victorialogs/#partitions-lifecycle)) |

### 5.2 Cluster mode: vlinsert, vlselect, vlstorage

When one machine is not enough, cluster mode splits the roles ([architecture](https://docs.victoriametrics.com/victorialogs/cluster/#architecture)):

```mermaid
flowchart LR
  C["Collectors"] --> I1["vlinsert"]
  I1 -->|"/internal/insert"| S1["vlstorage 1"]
  I1 --> S2["vlstorage 2"]
  G["Grafana / vmui"] --> Q1["vlselect"]
  Q1 -->|"/internal/select/*"| S1
  Q1 --> S2
```

- `vlinsert` accepts logs on all ingestion protocols and spreads them across `vlstorage` nodes.
- `vlselect` accepts queries, runs them on all `vlstorage` nodes in parallel and merges the results.
- `vlstorage` stores data and executes the query parts sent to it.

All three are the **same binary**: passing `-storageNode=host1:9428,host2:9428` turns a process into an insert+select front end, and `-insert.disable` or `-select.disable` restrict it to one role ([architecture](https://docs.victoriametrics.com/victorialogs/cluster/#architecture)). A plain single-node instance can act as a `vlstorage`, so migration is "just add its TCP address to the list of `vlstorage` nodes" ([cluster docs](https://docs.victoriametrics.com/victorialogs/cluster/)).

Availability behaviour: ingestion keeps working if some `vlstorage` nodes are down (new logs go to the rest), while queries return `502 Bad Gateway` unless partial responses are allowed ([high availability](https://docs.victoriametrics.com/victorialogs/cluster/#high-availability)). Real HA for both reads and writes means sending copies to independent instances, for example with `vlagent` replication and `vmauth` in front for queries ([HA setup](https://docs.victoriametrics.com/victorialogs/#high-availability)). None of this is needed for the lab.

### 5.3 vlagent and the collector chart

`vlagent` is VictoriaMetrics' log agent ([vlagent docs](https://docs.victoriametrics.com/victorialogs/vlagent/)). It can:

- discover and tail all pod logs on a node (`-kubernetesCollector`), adding metadata and an `output_stream` field (`stdout`/`stderr`);
- tail plain files;
- accept the same push protocols as VictoriaLogs (on port 9429 by default) and forward them;
- replicate to several VictoriaLogs instances and buffer on disk when a destination is down.

The docs suggest it when you need replication, on-disk buffering over unstable links, or automatic Kubernetes collection, and say: ["Send logs directly to VictoriaLogs when you have a single instance and a stable network connection - this reduces operational complexity."](https://docs.victoriametrics.com/victorialogs/vlagent/#when-to-use-vlagent) The `victoria-logs-collector` Helm chart (0.3.9) deploys it as a DaemonSet.

Why this lab uses Fluent Bit instead: the lab wants pod logs **and** journald from one agent. The vlagent docs at v1.54.0 describe a Kubernetes collector and a file collector; I found no journald reader in them, so journald would need a second agent. This is my reading of the docs, not a statement from VictoriaMetrics.

### 5.4 Storage layout and partitions

Everything lives under `-storageDataPath` (default `victoria-logs-data`; the Helm chart sets `/storage`). Per-day partitions are named `YYYYMMDD` in UTC ([partitions](https://docs.victoriametrics.com/victorialogs/#partitions-lifecycle)). Partition endpoints (all `POST`):

| Endpoint | Does |
|---|---|
| `/internal/partition/list` | list active partitions |
| `/internal/partition/detach?name=YYYYMMDD` | hide a day from queries and ingestion, so it can be moved |
| `/internal/partition/attach?name=YYYYMMDD` | bring a day back |
| `/internal/partition/snapshot/create?partition_prefix=YYYYMMDD` | instant snapshot for backups (prefix may be `YYYYMM` or `YYYY`) |
| `/internal/partition/snapshot/list`, `/snapshot/delete?path=...`, `/snapshot/delete_stale?max_age=1d` | manage snapshots |

In v1.53.0 these became `POST`-only and can be protected with `-partitionManageAuthKey` ([changelog](https://docs.victoriametrics.com/victorialogs/changelog/)).

### 5.5 Retention by time and by disk space

**Time-based retention.** `-retentionPeriod` defaults to `7d`; minimum `1d`, maximum `100y` ([retention](https://docs.victoriametrics.com/victorialogs/#retention)). Watch the unit: in the flag reference, ["If suffix isn't set, then the duration is counted in months"](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags), so always write `14d`, never `14`. Partitions older than the retention are deleted, and entries outside the window are rejected at ingestion. `-futureRetention` (default `2d`) rejects timestamps too far in the future.

**Disk-based retention.** Two mutually exclusive flags drop the oldest days when disk use grows ([retention by disk space usage](https://docs.victoriametrics.com/victorialogs/#retention-by-disk-space-usage)):

- `-retention.maxDiskSpaceUsageBytes=10GiB`: absolute cap on the data directory size.
- `-retention.maxDiskUsagePercent=80`: cap on the filesystem usage percentage.

["VictoriaLogs will refuse to start if both flags are set simultaneously."](https://docs.victoriametrics.com/victorialogs/#retention-by-disk-space-usage) Both work together with `-retentionPeriod`: whichever limit is hit first wins.

Caveats you must plan for ([limitations](https://docs.victoriametrics.com/victorialogs/#limitations-of-disk-space-usage-based-retention)):

- ["VictoriaLogs keeps at least two last days of data"](https://docs.victoriametrics.com/victorialogs/#retention-by-disk-space-usage), so the cap can be exceeded if two days of data are larger than it.
- ["Disk space usage is checked periodically."](https://docs.victoriametrics.com/victorialogs/#limitations-of-disk-space-usage-based-retention) Usage can overshoot between checks.
- If the disk actually fills, VictoriaLogs ["switches to read-only mode and cannot drop data as expected."](https://docs.victoriametrics.com/victorialogs/#limitations-of-disk-space-usage-based-retention) Separately, storage stops accepting data when free space falls below `-storage.minFreeDiskSpaceBytes` (default 10,000,000 bytes) ([flags](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags)).
- Capacity planning asks for ["At least 20% of free storage space"](https://docs.victoriametrics.com/victorialogs/#capacity-planning), because background merges need room.

Practical consequence: if the cap is 10 GiB, the volume should be noticeably larger than 10 GiB (for example 13 to 15 GiB), not exactly 10 GiB. Section 16 discusses this for the lab.

### 5.6 Compression, memory and CPU

- **Compression**: about 10x or more is typical ([docs](https://docs.victoriametrics.com/victorialogs/#retention-by-disk-space-usage)). Measure your real ratio with `vl_uncompressed_data_size_bytes / vl_compressed_data_size_bytes` ([metrics](https://docs.victoriametrics.com/victorialogs/metrics/#vl_compressed_data_size_bytes)). Random-looking values (IDs, hashes) compress badly; the FAQ shows how to find the fields that use the most disk with the `block_stats` pipe ([FAQ](https://docs.victoriametrics.com/victorialogs/faq/#how-to-determine-which-log-fields-occupy-the-most-of-disk-space)).
- **Memory**: caches may use up to `-memory.allowedPercent` of system memory, default 60 ([flags](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags)). Heavy pipes (`sort`, `stats`, `uniq`) need memory proportional to what they hold, which is why `sort ... limit N` and `uniq ... limit N` exist ([sort pipe](https://docs.victoriametrics.com/victorialogs/logsql/#sort-pipe), [uniq pipe](https://docs.victoriametrics.com/victorialogs/logsql/#uniq-pipe)).
- **CPU**: queries are parallel across cores: ["Data blocks are processed in parallel on all the available CPU cores during querying."](https://docs.victoriametrics.com/victorialogs/faq/#how-does-victorialogs-work) Concurrent queries are capped by `-search.maxConcurrentRequests`, and each query by `-search.maxQueryDuration` (default 30s) ([resource limits](https://docs.victoriametrics.com/victorialogs/querying/#resource-usage-limits)).
- **Freshness**: ingested logs sit in memory buffers ["which aren't available for querying for up to a second"](https://docs.victoriametrics.com/victorialogs/#forced-flush). In practice logs are queryable about a second after arrival.
- **Headroom**: keep 50% of RAM and 50% of CPU spare for spikes ([capacity planning](https://docs.victoriametrics.com/victorialogs/#capacity-planning)).

### 5.7 Key flags cheat sheet

All from the [v1.54.0 flag list](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags) unless noted.

| Flag | Default | Why you might touch it |
|---|---|---|
| `-storageDataPath` | `victoria-logs-data` | where data lives (chart: `/storage`) |
| `-httpListenAddr` | port 9428 ([cluster docs](https://docs.victoriametrics.com/victorialogs/cluster/#architecture)) | change port or add TLS |
| `-retentionPeriod` | `7d` | time retention; always give a unit |
| `-retention.maxDiskSpaceUsageBytes` | `0` (off) | absolute disk cap |
| `-retention.maxDiskUsagePercent` | unset | percentage disk cap (exclusive with the above) |
| `-futureRetention` | `2d` | accept timestamps further in the future |
| `-storage.minFreeDiskSpaceBytes` | `10000000` | below this free space, writes stop |
| `-memory.allowedPercent` | `60` | cache size |
| `-search.maxQueryDuration` | `30s` | kill long queries |
| `-search.maxConcurrentRequests` | depends on CPU count | concurrent query cap |
| `-search.logSlowQueryDuration` | `5s` | log slow queries |
| `-insert.maxLineSizeBytes` | `262144` | max line size accepted |
| `-insert.maxFieldsPerLine` | `1000` | max fields per entry |
| `-defaultMsgValue` | `missing _msg field; see ...` | value used when `_msg` is missing |
| `-logNewStreams` | off | log each new stream (cardinality debugging) |
| `-logIngestedRows` | off | log every ingested row (very verbose) |
| `-loggerFormat` | `default` (chart sets `json`) | format of VictoriaLogs' own logs |
| `-delete.enable` | off | enable the delete API |
| `-httpAuth.username` / `-httpAuth.password` | empty (no auth) | basic auth for the HTTP server |
| `-healthcheck` | new in v1.54.0 | check the running process without curl ([changelog](https://docs.victoriametrics.com/victorialogs/changelog/)) |

Flags can also come from environment variables when `-envflag.enable` is set ([environment variables](https://docs.victoriametrics.com/victorialogs/#environment-variables)); the Helm chart enables this with prefix `VM_`.

### 5.8 Multitenancy and security basics

- **Tenants.** A tenant is an `(AccountID, ProjectID)` pair of 32-bit integers, set with the `AccountID` and `ProjectID` HTTP headers on both writes and reads; the default is `(0, 0)` ([multitenancy](https://docs.victoriametrics.com/victorialogs/#multitenancy)). A query only sees its tenant's data. Tenants are handy in a lab: put experiments into `AccountID: 42` so they never mix with real logs.
- **No authorization by default.** ["VictoriaLogs doesn't perform per-tenant authorization."](https://docs.victoriametrics.com/victorialogs/#multitenancy) Anyone who can reach port 9428 can write, read, and call internal endpoints unless you set `-httpAuth.*` or put a proxy such as `vmauth` in front ([security and load balancing](https://docs.victoriametrics.com/victorialogs/security-and-lb/)). In a cluster, a Kubernetes NetworkPolicy restricting who can reach the pod is a cheap first step (the chart has a `networkPolicy` section).

## 6. Ingestion

### 6.1 Supported protocols

VictoriaLogs accepts logs from many shippers: syslog (rsyslog, syslog-ng), Filebeat, Fluent Bit, Fluentd, Logstash, Vector, Promtail / Grafana Alloy, Telegraf, the OpenTelemetry Collector, journald, Datadog and Splunk ([data ingestion](https://docs.victoriametrics.com/victorialogs/data-ingestion/)). Under the hood these map to a handful of protocols:

| Protocol | Endpoint or flag | What to know |
|---|---|---|
| JSON lines (ndjson) | `POST /insert/jsonline` | The simplest and most explicit option. Invalid lines are skipped with a warning and counted in `vl_http_errors_total` ([JSON stream API](https://docs.victoriametrics.com/victorialogs/data-ingestion/#json-stream-api)). |
| Elasticsearch / OpenSearch bulk | `POST /insert/elasticsearch/_bulk` | Lets Elasticsearch-speaking shippers write to VictoriaLogs. Stops at the first error and returns it ([bulk API](https://docs.victoriametrics.com/victorialogs/data-ingestion/#elasticsearch-bulk-api)). |
| Loki push (JSON) | `POST /insert/loki/api/v1/push` | Message and time are taken from the Loki payload; all labels in `"stream"` become stream fields unless `_stream_fields` overrides them ([Loki API](https://docs.victoriametrics.com/victorialogs/data-ingestion/#loki-json-api)). |
| OpenTelemetry (OTLP over HTTP) | `POST /insert/opentelemetry/v1/logs` | All resource attributes become stream fields unless `VL-Stream-Fields` overrides them; the log body is the message ([OpenTelemetry](https://docs.victoriametrics.com/victorialogs/data-ingestion/opentelemetry/)). |
| journald export format | `POST /insert/journald` | For `systemd-journal-upload`. Uses `__REALTIME_TIMESTAMP` as time, `(_MACHINE_ID, _HOSTNAME, _SYSTEMD_UNIT)` as stream fields and derives `level` from `PRIORITY` ([journald](https://docs.victoriametrics.com/victorialogs/data-ingestion/journald/)). |
| Syslog (RFC 3164, RFC 5424) | `-syslog.listenAddr.tcp`, `.udp`, `.unix` flags | Extracts `hostname`, `app_name`, `proc_id` (default stream fields), `level`, `facility` and more ([syslog](https://docs.victoriametrics.com/victorialogs/data-ingestion/syslog/)). |
| Datadog agent | point `logs_dd_url` at VictoriaLogs | ([Datadog](https://docs.victoriametrics.com/victorialogs/data-ingestion/datadog-agent/)) |
| Splunk HEC | `/insert/splunk/services/collector/event` | ([Splunk](https://docs.victoriametrics.com/victorialogs/data-ingestion/splunk/)) |
| Native | `/insert/native` | What `vlagent` uses: its `-remoteWrite.url` ["must end with `/insert/native`"](https://docs.victoriametrics.com/victorialogs/vlagent/#quick-start). |

For Fluent Bit, VictoriaLogs documents the HTTP output with `/insert/jsonline` ([Fluent Bit setup](https://docs.victoriametrics.com/victorialogs/data-ingestion/fluentbit/)), and that is what this guide uses.

### 6.2 HTTP query parameters and headers

These work on all HTTP ingestion endpoints. Each can be a query arg or a header; ["HTTP query string parameters have priority over HTTP Headers"](https://docs.victoriametrics.com/victorialogs/data-ingestion/#http-parameters).

| Query arg | Header | Meaning |
|---|---|---|
| `_msg_field` | `VL-Msg-Field` | Field(s) holding the message. Comma-separated; first non-empty wins. Unset: read `_msg`, else `-defaultMsgValue`. |
| `_time_field` | `VL-Time-Field` | Field(s) holding the timestamp. Unset: read `_time`, else ingestion time. |
| `_stream_fields` | `VL-Stream-Fields` | Comma-separated stream fields. If the **query arg** is unset, stream fields are taken from a `_stream` field in the entry when present (otherwise the stream is `{}`); if the **header** is unset, all logs go to `{}`. |
| `ignore_fields` | `VL-Ignore-Fields` | Fields to drop. A trailing `*` makes a prefix match, for example `kubernetes.annotations*`. |
| `decolorize_fields` | `VL-Decolorize-Fields` | Fields to strip ANSI color codes from. Prefixes with `*` allowed. |
| `extra_fields` | `VL-Extra-Fields` | `name=value` pairs added to every entry, overwriting existing fields of the same name. |
| `preserve_json_keys` | `VL-Preserve-JSON-Keys` | JSON keys to keep as one JSON string instead of flattening. |
| `debug` | `VL-Debug` | With `1`, entries are **not stored**; they are written to VictoriaLogs' own log so you can inspect them. |
| (none) | `AccountID`, `ProjectID` | Tenant to write into ([multitenancy](https://docs.victoriametrics.com/victorialogs/#multitenancy)). |

All rows are from the [HTTP parameters docs](https://docs.victoriametrics.com/victorialogs/data-ingestion/#http-parameters). Two subtleties:

- `_stream_fields` decides grouping **at write time**. Changing it later only affects new data; old entries keep their old streams.
- ANSI color codes break word matching, so decolorizing at ingestion is recommended ([decolorizing](https://docs.victoriametrics.com/victorialogs/data-ingestion/#decolorizing)).

### 6.3 Trying ingestion with curl

These are adapted from the [ingestion docs](https://docs.victoriametrics.com/victorialogs/data-ingestion/). Assume VictoriaLogs is reachable at `localhost:9428` (section 12 shows how with `kubectl port-forward`).

JSON lines, with the message and time in other fields and `stream` as the stream field:

```sh
echo '{ "log": { "level": "info", "message": "hello world" }, "date": "0", "stream": "stream1" }
{ "log": { "level": "error", "message": "oh no!" }, "date": "0", "stream": "stream1" }
' | curl -X POST -H 'Content-Type: application/stream+json' --data-binary @- \
  'http://localhost:9428/insert/jsonline?_stream_fields=stream&_time_field=date&_msg_field=log.message'
```

Note `_msg_field=log.message`: the nested `log.message` was flattened first, then picked as the message. `"date": "0"` means "use ingestion time".

Elasticsearch bulk:

```sh
echo '{"create":{}}
{"_msg":"cannot open file","_time":"0","host.name":"host123"}
' | curl -X POST -H 'Content-Type: application/json' --data-binary @- \
  http://localhost:9428/insert/elasticsearch/_bulk
```

Loki push (labels become stream fields):

```sh
curl -H "Content-Type: application/json" -XPOST "http://localhost:9428/insert/loki/api/v1/push" --data-raw \
  '{"streams": [{ "stream": { "instance": "host123", "job": "app42" }, "values": [ [ "0", "foo fizzbuzz bar" ] ] }]}'
```

Check what arrived:

```sh
curl http://localhost:9428/select/logsql/query -d 'query=fizzbuzz'
```

Expected shape of the answer (one JSON object per line):

```json
{"_msg":"foo fizzbuzz bar","_stream":"{instance=\"host123\",job=\"app42\"}","_time":"2023-07-20T23:01:19.288676497Z"}
```

### 6.4 Fluent Bit to VictoriaLogs walkthrough

This section shows exactly what VictoriaLogs needs from Fluent Bit. Fluent Bit internals (buffers, retries, the position database, multiline handling) are in [`fluentbit.md`](fluentbit.md).

**Step 1: know what a Fluent Bit record looks like.** After the `tail` input with the `cri` parser and the `kubernetes` filter, a pod log record, as the HTTP output serializes it, looks roughly like this (structure from the [kubernetes filter docs](https://docs.fluentbit.io/manual/pipeline/filters/kubernetes); values invented):

```json
{
  "date": "2026-11-20T10:15:02.123456Z",
  "stream": "stderr",
  "log": "E1120 10:15:02.123456       1 reflector.go:150] failed to list ...",
  "kubernetes": {
    "pod_name": "coredns-5d78c9869d-abcde",
    "namespace_name": "kube-system",
    "pod_id": "c759a5f5-....",
    "labels": {"k8s-app": "kube-dns"},
    "host": "msi",
    "container_name": "coredns",
    "docker_id": "2acc....",
    "container_image": "coredns/coredns:..."
  }
}
```

`date` is added by the HTTP output: its `json_date_key` option names the time key and defaults to `date`, and `json_date_format` sets its format, for example `iso8601` ([HTTP output](https://docs.fluentbit.io/manual/pipeline/outputs/http)). The record time itself comes from the CRI timestamp (section 2.2).

**Step 2: map it to VictoriaLogs' model.**

| VictoriaLogs concept | Fluent Bit source | Ingestion parameter |
|---|---|---|
| `_time` | `date` (record time, ISO 8601) | `_time_field=date` |
| `_msg` | `log` for plain text; for JSON apps the merged message key (`msg` or `message`, see step 3) | `_msg_field=msg,message,log` |
| stream fields | `kubernetes.*` after flattening | `_stream_fields=kubernetes.namespace_name,kubernetes.pod_name,kubernetes.container_name,kubernetes.host` |
| other fields | everything else (`stream`, `kubernetes.labels.*`, merged JSON keys) | stored and indexed automatically |

**Step 3: understand `Merge_Log` and `Keep_Log`.** With `merge_log` on, the Kubernetes filter checks whether `log` is a JSON map and, if so, appends its keys to the record. With `keep_log` off, ["the `log` field is removed from the incoming message once it has been successfully merged"](https://docs.fluentbit.io/manual/pipeline/filters/kubernetes). So:

- A plain-text line keeps its `log` field.
- A JSON line such as `{"level":"error","msg":"reconcile failed"}` loses `log` and gains `level` and `msg`.

That is why `_msg_field` should be a list (`msg,message,log`): VictoriaLogs takes the first non-empty one, which covers JSON loggers that use `msg`, JSON loggers that use `message`, and plain text. If you only set `_msg_field=log` (as in VictoriaLogs' generic example) while `Keep_Log` is `Off`, every JSON app line ends up with the `-defaultMsgValue` text instead of a real message.

An alternative is `merge_log_key`, which nests the parsed keys under one key instead of the record root ([kubernetes filter](https://docs.fluentbit.io/manual/pipeline/filters/kubernetes)), avoiding collisions with `stream`, `kubernetes` or `date`. Then the message list becomes, for example, `app.msg,app.message,log`. Both work; nesting is safer, merging at the root gives shorter field names.

**Step 4: why not use VictoriaLogs' generic example as is.** The [VictoriaLogs Fluent Bit page](https://docs.victoriametrics.com/victorialogs/data-ingestion/fluentbit/) uses:

```text
uri /insert/jsonline?_stream_fields=stream&_msg_field=log&_time_field=date
```

That is a valid minimal example, but for Kubernetes `stream` is just `stdout` or `stderr`, so the whole cluster would end up in two giant streams. Use the Kubernetes fields from step 2 instead.

**Step 5: the configuration.** Fluent Bit chart 0.58.3 takes classic-format config snippets in `config.inputs`, `config.filters` and `config.outputs` ([chart values](https://github.com/fluent/helm-charts/tree/main/charts/fluent-bit)). A sketch for this lab (the host name assumes a Helm release called `vl` in namespace `monitoring`, see section 10):

```yaml
config:
  inputs: |
    [INPUT]
        Name              tail
        Tag               kube.*
        Path              /var/log/containers/*.log
        multiline.parser  cri
        Mem_Buf_Limit     5MB
        Skip_Long_Lines   On

    [INPUT]
        Name                systemd
        Tag                 host.*
        Path                /var/log/journal
        Systemd_Filter      _SYSTEMD_UNIT=snap.microk8s.daemon-kubelite.service
        Systemd_Filter      _SYSTEMD_UNIT=snap.microk8s.daemon-k8s-dqlite.service
        Systemd_Filter      _SYSTEMD_UNIT=snap.microk8s.daemon-containerd.service
        Systemd_Filter      _TRANSPORT=kernel
        Systemd_Filter_Type Or
        Read_From_Tail      On

  filters: |
    [FILTER]
        Name                kubernetes
        Match               kube.*
        Merge_Log           On
        Keep_Log            Off
        K8S-Logging.Parser  On
        K8S-Logging.Exclude On

  outputs: |
    [OUTPUT]
        Name              http
        Match             kube.*
        Host              vl-victoria-logs-single-server.monitoring.svc
        Port              9428
        URI               /insert/jsonline?_stream_fields=kubernetes.namespace_name,kubernetes.pod_name,kubernetes.container_name,kubernetes.host&_msg_field=msg,message,log&_time_field=date
        Format            json_lines
        Json_Date_Key     date
        Json_Date_Format  iso8601

    [OUTPUT]
        Name              http
        Match             host.*
        Host              vl-victoria-logs-single-server.monitoring.svc
        Port              9428
        URI               /insert/jsonline?_stream_fields=_HOSTNAME,_SYSTEMD_UNIT,_TRANSPORT&_msg_field=MESSAGE&_time_field=date
        Format            json_lines
        Json_Date_Key     date
        Json_Date_Format  iso8601
```

Notes on the journald part, all from the [systemd input docs](https://docs.fluentbit.io/manual/pipeline/inputs/systemd):

- `systemd_filter` can be repeated, and `systemd_filter_type` decides whether they combine with `and` or `or`. The docs list `or` as the default, and the v5.1.3 source agrees ([source](https://github.com/fluent/fluent-bit/blob/v5.1.3/plugins/in_systemd/systemd.c)); setting it explicitly documents intent.
- `path` points at the journal directory. Persistent journald lives in `/var/log/journal`, which the chart's default `/var/log` hostPath mount already covers.
- `strip_underscores` would turn `_SYSTEMD_UNIT` into `SYSTEMD_UNIT`. This guide keeps the original names so queries match `journalctl` and VictoriaLogs' own journald docs.
- Fluent Bit stamps each journal record with the journal's realtime timestamp (`sd_journal_get_realtime_usec` in the [v5.1.3 source](https://github.com/fluent/fluent-bit/blob/v5.1.3/plugins/in_systemd/systemd.c)), so `_time_field=date` gives the real event time.
- `PRIORITY` arrives as a number string. The automatic `level` field described in the [journald ingestion docs](https://docs.victoriametrics.com/victorialogs/data-ingestion/journald/#level-field) belongs to the `/insert/journald` endpoint; the JSON lines docs describe no such mapping. Query `PRIORITY:<=3` instead, or add a `level` field in Fluent Bit.

Design choices here that are options, not facts (section 16 lists which are still open for the lab):

- **Two outputs or one.** Two outputs keep pod and journald settings separate and readable. One output with the union of both lists would also work, because missing stream fields are simply skipped ([stream fields](https://docs.victoriametrics.com/victorialogs/keyconcepts/#stream-fields)), but it couples the two pipelines.
- **Annotations.** The Kubernetes filter includes pod annotations by default (`annotations On`) ([kubernetes filter](https://docs.fluentbit.io/manual/pipeline/filters/kubernetes)). Large annotations are copied onto every line. Either turn them off in Fluent Bit or drop them in VictoriaLogs with `ignore_fields=kubernetes.annotations*`.
- **Compression.** `compress gzip` is supported by the HTTP output and VictoriaLogs' docs suggest it across datacenters, saving ["network bandwidth and costs by up to 5 times"](https://docs.victoriametrics.com/victorialogs/data-ingestion/fluentbit/). Inside one cluster it mostly trades CPU for bandwidth you do not lack.
- **Extra fields.** `extra_fields=cluster=homelab` would tag every entry. Useful only once there is more than one cluster.
- **Duplicates on restart.** I found no deduplication feature in the VictoriaLogs docs, so assume that any line Fluent Bit re-sends (for example after losing its file positions) is stored twice. Fluent Bit's position database (`db` option of `tail` and `systemd`) prevents that; see [`fluentbit.md`](fluentbit.md).

**Step 6: verify before trusting it.** VictoriaLogs' Fluent Bit page recommends adding `debug=1` to the URI and reading VictoriaLogs' own logs to check fields and stream fields ([Fluent Bit setup](https://docs.victoriametrics.com/victorialogs/data-ingestion/fluentbit/)). Two warnings (my reasoning, not from the docs):

- With `debug=1` **nothing is stored**, so do it briefly.
- VictoriaLogs prints the debug rows to its stdout, and Fluent Bit also collects VictoriaLogs' own pod logs. If the output that carries VictoriaLogs' pod logs has `debug=1`, each printed row is collected, sent back with `debug=1`, and printed again: an endless chain of log lines that floods the node's log files, even though nothing is stored. The `-logIngestedRows` flag has the same loop, and there every round is also stored. The `vlagent` docs note that the agent collects its own logs by default and show how to exclude its own pod ([vlagent](https://docs.victoriametrics.com/victorialogs/vlagent/#excluding-vlagents-own-logs)). So either keep VictoriaLogs' own pod out of the debugged output (for example with the `tail` input's `exclude_path` option, [tail docs](https://docs.fluentbit.io/manual/pipeline/inputs/tail)), or prefer the safer checks in section 6.5 and test `debug=1` with a single `curl` request instead.

### 6.5 Debugging ingestion

Work from the cheapest check to the most invasive ([troubleshooting](https://docs.victoriametrics.com/victorialogs/data-ingestion/#troubleshooting)):

1. **Is anything arriving?** `curl http://localhost:9428/select/logsql/query -d 'query=*' | head`. The docs explain that `head` cancels the query after about 10 lines, so this is safe even with lots of data.
2. **Is the counter growing?** `vl_rows_ingested_total` on `/metrics` should increase. Per protocol it has a `type` label (`jsonline`, `loki`, `elasticsearch`, ...) ([metrics](https://docs.victoriametrics.com/victorialogs/metrics/#vl_rows_ingested_total)).
3. **Are entries being rejected?** `vl_rows_dropped_total{reason=...}` with reasons `debug`, `too_many_fields`, `too_big_timestamp`, `too_small_timestamp` ([metrics](https://docs.victoriametrics.com/victorialogs/metrics/#vl_rows_dropped_total)). `vl_too_long_lines_skipped_total` counts lines over `-insert.maxLineSizeBytes`.
4. **Are requests failing?** `vl_http_errors_total{path="/insert/jsonline"}` counts invalid JSON lines ([JSON stream API](https://docs.victoriametrics.com/victorialogs/data-ingestion/#json-stream-api)). Also read the collector's own logs and metrics.
5. **Do fields look right?** Query `_time:5m | field_names` and look at `_stream` on a few entries (section 7). Look for the default message text: `_time:1h "missing _msg field"`.
6. **Do stream fields look right?** `_time:1d | count_uniq(_stream_id)` and `_time:1d | top 20 by (_stream)`.
7. **Only then** use `debug=1` on one request, or `-logNewStreams` to see stream creation.

## 7. LogsQL deep dive

All syntax in this section comes from the [LogsQL reference](https://docs.victoriametrics.com/victorialogs/logsql/) at v1.54.0 unless another link is given. Field names in the examples follow the Fluent Bit setup of section 6.4.

### 7.1 Mental model

A LogsQL query is **filters, then optional pipes**:

```logsql
_time:1h {kubernetes.namespace_name="flux-system"} error | stats by (kubernetes.pod_name) count() as errors | sort by (errors desc)
```

- **Filters** (before the first `|`) select log entries. Several filters separated by spaces are joined with `AND`.
- **Pipes** (`| name ...`) process the selected entries in order: keep fields, extract values, compute stats, sort, limit.

A query ["must contain at least a single filter"](https://docs.victoriametrics.com/victorialogs/logsql/#query-syntax). `*` matches everything. Results come back in arbitrary order unless you sort, because sorting large results costs CPU and RAM ([tutorial](https://docs.victoriametrics.com/victorialogs/logsql/#logsql-tutorial)). Queries can span lines and contain `#` comments.

Filters apply to `_msg` unless you name a field with `field:filter`. `level:error` searches the `level` field; `error` alone searches the message.

### 7.2 Words and tokens

Full-text filters work on **words**: ["A token is considered a word if it contains only UTF-8-encoded Unicode letters, digits, and underscores."](https://docs.victoriametrics.com/victorialogs/logsql/#word) Everything else separates words. For example `foo_bar (baz-123,"тест45")!` contains the words `foo_bar`, `baz`, `123` and `тест45`.

This matters because `error` does **not** match `errors`, `ERROR` or `someerror`. That is different from Loki's `|=` substring filter ([LogQL to LogsQL](https://docs.victoriametrics.com/victorialogs/logql-to-logsql/#line-filter)) and from `grep`. When you want looser matching, reach for prefix (`error*`), case-insensitive (`i(error)`) or substring (`*error*`) filters, in that order of preference.

### 7.3 Filters

**Time filter.** Always use one; the web UI and Grafana add it for you from the time picker ([time filter](https://docs.victoriametrics.com/victorialogs/logsql/#time-filter)).

| Syntax | Meaning |
|---|---|
| `_time:5m` | last 5 minutes |
| `_time:2.5d15m` | durations can be combined |
| `_time:2026-11-20Z` | that UTC day (`Z`), or add `+05:30` style offsets |
| `_time:[2026-11-19Z, 2026-11-20Z)` | half-open range |
| `_time:1h offset 1d` | the same hour yesterday |
| `_time:day_range[08:00, 18:00)` | working hours each day ([day range](https://docs.victoriametrics.com/victorialogs/logsql/#day-range-filter)) |
| `_time:week_range[Mon, Fri]` | weekdays ([week range](https://docs.victoriametrics.com/victorialogs/logsql/#week-range-filter)) |

Times without a timezone use the server's local timezone. Durations accept `ns`, `µs`, `ms`, `s`, `m`, `h`, `d`, `w`, `y` ([durations](https://docs.victoriametrics.com/victorialogs/logsql/#duration-values)).

**Stream filter** `{...}`: a Prometheus-style label selector over stream fields, the fastest way to narrow a search ([stream filter](https://docs.victoriametrics.com/victorialogs/logsql/#stream-filter)).

```logsql
{kubernetes.namespace_name="kube-system", kubernetes.container_name="coredns"}
{kubernetes.namespace_name=~"flux-system|kube-system"}
{kubernetes.namespace_name in ("flux-system", "kube-system")}
{kubernetes.namespace_name not_in ("kube-system")}
{_SYSTEMD_UNIT="snap.microk8s.daemon-k8s-dqlite.service"}
```

Only stream fields work inside `{}`. If a field is not a stream field, use an ordinary field filter instead. The docs' troubleshooting section warns that writing `app:=nginx` when `app` *is* a stream field gives the right answer but the slow path ([test stream filters](https://docs.victoriametrics.com/victorialogs/logsql/#test-stream-filters-in-the-query)).

**`_stream_id` filter**: `_stream_id:0000007b000001c850d9950ea6196b1a4812081265faa1c7`, or `_stream_id:in(<subquery>)` ([`_stream_id` filter](https://docs.victoriametrics.com/victorialogs/logsql/#_stream_id-filter)).

**Text filters** (all default to `_msg`; prefix with `field:` to target another field):

| Filter | Example | Matches | Does not match |
|---|---|---|---|
| Word | `error` | `an error happened` | `ERROR`, `errors` |
| Phrase | `"ssh: login fail"` | `ERROR: ssh: login fail for user` | `ssh login fail`, `ssh: login failed` |
| Prefix | `err*`, `"unexpected fail"*` | `error`, `unexpected failure` | `Error`, `fooerror` |
| Substring | `*ampl*` | `Example message` | `EXAMPLE` |
| Case-insensitive | `i(error)`, `i("ssh: login fail")`, `i(err*)` | `ERROR`, `Error` | |
| Exact | `="fatal error: cannot find /foo/bar"`, `level:="error"` | the whole value only | longer values |
| Exact prefix | `="Processing request"*` | values starting with it | |
| Multi-exact | `level:in("error", "fatal")` | either exact value | |
| Regexp (RE2) | `~"err\|warn"`, `~"(?i)timeout"` | substrings matching the regexp | |
| Sequence | `seq("ssh", "login", "fail")` | those words in that order | |
| Pattern | `pattern_match("user_id=<N>, ip=<IP4>")` | placeholders `<N>`, `<UUID>`, `<IP4>`, `<TIME>`, `<DATE>`, `<DATETIME>`, `<W>` | |

Sources: [word](https://docs.victoriametrics.com/victorialogs/logsql/#word-filter), [phrase](https://docs.victoriametrics.com/victorialogs/logsql/#phrase-filter), [prefix](https://docs.victoriametrics.com/victorialogs/logsql/#prefix-filter), [substring](https://docs.victoriametrics.com/victorialogs/logsql/#substring-filter), [case-insensitive](https://docs.victoriametrics.com/victorialogs/logsql/#case-insensitive-filter), [exact](https://docs.victoriametrics.com/victorialogs/logsql/#exact-filter), [exact prefix](https://docs.victoriametrics.com/victorialogs/logsql/#exact-prefix-filter), [multi-exact](https://docs.victoriametrics.com/victorialogs/logsql/#multi-exact-filter), [regexp](https://docs.victoriametrics.com/victorialogs/logsql/#regexp-filter), [sequence](https://docs.victoriametrics.com/victorialogs/logsql/#sequence-filter), [pattern match](https://docs.victoriametrics.com/victorialogs/logsql/#pattern-match-filter).

**Field presence and value filters:**

| Filter | Meaning |
|---|---|
| `host.hostname:*` | field is present and non-empty ([any value](https://docs.victoriametrics.com/victorialogs/logsql/#any-value-filter)) |
| `host.hostname:""` | field is missing or empty ([empty value](https://docs.victoriametrics.com/victorialogs/logsql/#empty-value-filter)) |
| `response_size:>10KiB`, `PRIORITY:<=3` | numeric comparison ([range comparison](https://docs.victoriametrics.com/victorialogs/logsql/#range-comparison-filter)) |
| `request.duration:range[1, 5)` | numeric range with open or closed ends ([range](https://docs.victoriametrics.com/victorialogs/logsql/#range-filter)) |
| `user.ip:ipv4_range("10.0.0.0/8")` | IPv4 range ([IPv4 range](https://docs.victoriametrics.com/victorialogs/logsql/#ipv4-range-filter)) |
| `kubernetes.*:nginx` | the word in any field with that prefix; slower than naming one field ([multiple fields](https://docs.victoriametrics.com/victorialogs/logsql/#searching-over-multiple-fields)) |
| `user_id:in(_time:1d path:admin \| fields user_id)` | values returned by a subquery ([subquery](https://docs.victoriametrics.com/victorialogs/logsql/#subquery-filter)) |

Quote field names or values that contain special characters: `"kubernetes.labels.app.kubernetes.io/name":="flux"`. LogsQL accepts double quotes, single quotes and backticks ([string literals](https://docs.victoriametrics.com/victorialogs/logsql/#string-literals)).

### 7.4 Logical operators

`AND` (or a space), `OR`, and `NOT` (or `-`, or `!`). ["The `NOT` operation has the highest priority, `AND` has the middle priority and `OR` has the lowest priority."](https://docs.victoriametrics.com/victorialogs/logsql/#logical-filter) Use `!=` and `!~` for negated exact and regexp filters.

The classic trap:

```logsql
_time:5m error -buggy_app OR foobar
```

means `(error AND NOT buggy_app) OR foobar`, which returns every `foobar` line even without `error`. Add parentheses: `_time:5m error -(buggy_app OR foobar)` ([tutorial](https://docs.victoriametrics.com/victorialogs/logsql/#logsql-tutorial)). Grouping on one field is allowed: `level:(error OR fatal)`.

Order matters for speed: ["VictoriaLogs executes logical operations from the left to the right"](https://docs.victoriametrics.com/victorialogs/logsql/#logical-filter), so put cheap and selective filters (words, phrases) first and expensive ones (regexp, case-insensitive) last.

### 7.5 Pipes

The full list has more than 50 pipes ([pipes](https://docs.victoriametrics.com/victorialogs/logsql/#pipes)). These are the ones you will use daily:

| Pipe | Example | Does |
|---|---|---|
| `fields` (alias `keep`) | `\| fields _time, kubernetes.pod_name, _msg` | keep only these fields; also reduces disk reads ([fields](https://docs.victoriametrics.com/victorialogs/logsql/#fields-pipe)) |
| `delete` (`drop`, `rm`) | `\| delete kubernetes.labels.*` | remove fields |
| `rename`, `copy` | `\| rename kubernetes.pod_name as pod` | rename or copy fields |
| `sort` | `\| sort by (_time desc) limit 100` | sort; `limit` inside keeps memory bounded ([sort](https://docs.victoriametrics.com/victorialogs/logsql/#sort-pipe)) |
| `limit` (`head`), `offset` | `\| limit 20` | cap the number of rows |
| `first` / `last` | `\| last 10 by (_time)` | top N by a sort key, optionally `partition by (...)` ([first](https://docs.victoriametrics.com/victorialogs/logsql/#first-pipe)) |
| `filter` (`where`) | `\| filter errors:>10` | filter again after other pipes ([filter](https://docs.victoriametrics.com/victorialogs/logsql/#filter-pipe)) |
| `stats` | `\| stats by (level) count() as n` | aggregate (section 7.6) ([stats](https://docs.victoriametrics.com/victorialogs/logsql/#stats-pipe)) |
| `top` | `\| top 10 by (kubernetes.pod_name)` | most frequent values with a `hits` count ([top](https://docs.victoriametrics.com/victorialogs/logsql/#top-pipe)) |
| `uniq` | `\| uniq by (kubernetes.namespace_name) with hits` | distinct values ([uniq](https://docs.victoriametrics.com/victorialogs/logsql/#uniq-pipe)) |
| `extract` | `\| extract "duration=<dur>ms"` | pull values out of text with a placeholder pattern ([extract](https://docs.victoriametrics.com/victorialogs/logsql/#extract-pipe)) |
| `extract_regexp` | `\| extract_regexp "(?P<ip>([0-9]+[.]){3}[0-9]+)"` | same with RE2 named groups |
| `unpack_json` | `\| unpack_json from log fields (level, msg)` | parse JSON in a field into fields ([unpack_json](https://docs.victoriametrics.com/victorialogs/logsql/#unpack_json-pipe)) |
| `unpack_logfmt` | `\| unpack_logfmt from _msg` | parse logfmt into fields |
| `format` | `\| format "<kubernetes.pod_name>: <_msg>" as line` | build a new field from a template ([format](https://docs.victoriametrics.com/victorialogs/logsql/#format-pipe)) |
| `math` (`eval`) | `\| math round(errors / total * 100, 0.01) as pct` | arithmetic on numeric fields ([math](https://docs.victoriametrics.com/victorialogs/logsql/#math-pipe)) |
| `replace`, `replace_regexp` | `\| replace ("secret", "***") at _msg` | rewrite text in results |
| `collapse_nums` | `\| collapse_nums prettify \| top 10 (_msg)` | replace numbers with placeholders to find message patterns ([FAQ](https://docs.victoriametrics.com/victorialogs/faq/#how-to-detect-the-most-frequently-seen-logs)) |
| `stream_context` | `\| stream_context before 5 after 10` | like `grep -B/-A` inside each stream; must come first after the filters ([stream_context](https://docs.victoriametrics.com/victorialogs/logsql/#stream_context-pipe)) |
| `field_names`, `field_values` | `\| field_names` | which fields exist, which values a field has |
| `facets` | `\| facets` | most frequent values per field |
| `block_stats`, `query_stats` | `\| block_stats` | storage and query diagnostics |
| `join`, `union` | | combine query results |

Notes on the most useful ones:

- **`extract`** patterns look like `text1<field1>text2<field2>`. Placeholders match up to the next literal text, `<_>` skips text, and quoted values are unquoted automatically. Add `if (<filter>)` to apply it conditionally: `| extract if (ip:"") "ip=<ip> "` ([extract format](https://docs.victoriametrics.com/victorialogs/logsql/#format-for-extract-pipe-pattern)).
- **`unpack_json`** overwrites fields with the same names; add `keep_original_fields` to avoid that, and `fields (...)` to unpack only what you need.
- **`filter` after `stats`** is how you express "only groups with more than N": `| stats by (host) count() n | filter n:>1000`. The `filter` keyword may be omitted when the filter starts with `field:`.

### 7.6 Stats functions

`stats` computes aggregates, optionally grouped with `by (...)`. The function list ([stats functions](https://docs.victoriametrics.com/victorialogs/logsql/#stats-pipe-functions)):

| Function | Returns |
|---|---|
| `count()` | number of entries; `count(field)` counts non-empty values |
| `count_uniq(f)`, `count_uniq_hash(f)` | number of distinct values (exact, or hash-based) |
| `count_empty(f)` | entries where the field is empty |
| `sum`, `avg`, `min`, `max`, `median`, `stddev` | numeric aggregates |
| `quantile(0.95, f)` | percentile |
| `rate()`, `rate_sum(f)` | per-second rate over the query time range ([rate](https://docs.victoriametrics.com/victorialogs/logsql/#rate-stats)) |
| `sum_len(f)` | total length of the values, a proxy for bytes |
| `uniq_values(f)`, `values(f)` | the values themselves |
| `any(f)`, `row_any()`, `row_min(f)`, `row_max(f)`, `field_min`, `field_max` | sample values or whole rows |
| `histogram(f)` | a VictoriaMetrics histogram, used for heatmaps |
| `json_values(...)` | entries as a JSON array |

Grouping options ([stats pipe](https://docs.victoriametrics.com/victorialogs/logsql/#stats-pipe)):

```logsql
_time:1h | stats by (kubernetes.namespace_name) count() as lines
_time:6h error | stats by (_time:5m) count() as errors
_time:1w | stats by (_time:1d offset 2h) count() as per_day
_time:1h | stats by (request_size_bytes:10KB) count() as requests
_time:5m | stats by (ip:/24) count() as per_subnet
```

Conditional stats compute several subsets in one pass:

```logsql
_time:1h kubernetes.namespace_name:*
  | stats by (kubernetes.namespace_name)
      count() as total,
      count() if (level:in("error", "ERROR", "fatal")) as errors
  | math round(errors / total * 100, 0.01) as error_pct
  | sort by (error_pct desc)
```

The `stats` keyword may be omitted (`_time:1d | count_uniq(_stream)`), and running or total stats over buckets exist via `running_stats` and `total_stats`.

### 7.7 Performance habits

From the [performance tips](https://docs.victoriametrics.com/victorialogs/logsql/#performance-tips) and [troubleshooting](https://docs.victoriametrics.com/victorialogs/logsql/#troubleshooting) sections:

1. Always have a time filter, as narrow as useful.
2. Add a stream filter whenever you know the namespace, pod or unit.
3. Use `| fields ...` when entries have many fields you do not need.
4. Put fast, selective filters first; regexps and `i(...)` last.
5. Prefer words and phrases over `*substring*` and regexps; prefer `="prefix"*` over `~"^prefix"`.
6. Reduce rows before heavy pipes (`sort`, `uniq`, `stats` with many groups).
7. To find a slow part, replace pipes with `| count()` and add filters one at a time.
8. Check stream counts with `count_uniq(_stream_id)` if many tiny streams are suspected.

### 7.8 Kubernetes cookbook

These assume the Fluent Bit field names from section 6.4. Application log formats differ per workload, so treat the "error" filters as starting points to tune after deployment (section 16 lists what to confirm).

**A reusable "looks like an error" filter.** Apps use different level fields and spellings, Kubernetes components using klog start error lines with `E` (or `F` for fatal) plus the date, such as `E1120` (section 1.3), and some apps only put the word in the text. `stream:stderr` is not a reliable error signal, because klog writes everything to stderr. One pragmatic union:

```logsql
(level:in("error", "ERROR", "Error", "fatal", "FATAL", "panic") OR i(error) OR i(failed) OR ~"^[EF][0-9]{4} ")
```

Expect some false positives (a message that merely mentions "error"). Check which level field names exist with `_time:1h | field_names` and which values with `_time:1h | field_values level`.

**1. Errors per namespace, last hour**

```logsql
_time:1h kubernetes.namespace_name:*
  (level:in("error", "ERROR", "fatal") OR i(error) OR ~"^[EF][0-9]{4} ")
  | stats by (kubernetes.namespace_name) count() as errors
  | sort by (errors desc)
```

**2. Logs of a crashing pod, across restarts**

`kubectl logs --previous` only shows the last terminated container ([logging docs](https://kubernetes.io/docs/concepts/cluster-administration/logging/)). VictoriaLogs keeps every restart:

```logsql
_time:3h {kubernetes.namespace_name="logs-lab", kubernetes.pod_name="crashy"}
  | sort by (_time)
  | fields _time, stream, kubernetes.docker_id, _msg
```

The container ID (`kubernetes.docker_id`) changes on each restart, so you can list the restarts and their last words:

```logsql
_time:3h {kubernetes.namespace_name="logs-lab", kubernetes.pod_name="crashy"}
  | stats by (kubernetes.docker_id) min(_time) as first_line, max(_time) as last_line, count() as lines
  | sort by (first_line)
```

```logsql
_time:3h {kubernetes.namespace_name="logs-lab", kubernetes.pod_name="crashy"}
  | last 5 by (_time) partition by (kubernetes.docker_id)
```

**3. Journald: kubelite, dqlite, containerd**

```logsql
_time:1h {_SYSTEMD_UNIT="snap.microk8s.daemon-kubelite.service", _HOSTNAME="msi"} | sort by (_time desc) limit 200
```

```logsql
_time:24h {_SYSTEMD_UNIT="snap.microk8s.daemon-k8s-dqlite.service"} (i(error) OR i(timeout) OR i(leader*))
  | sort by (_time)
```

```logsql
_time:24h {_HOSTNAME="dell"} PRIORITY:<=3 | stats by (_SYSTEMD_UNIT) count() as bad
```

The second query's terms are guesses at what dqlite trouble looks like; refine them with real data. `PRIORITY:<=3` means "error or worse" in syslog terms (section 1.3).

**4. Kernel messages (OOM kills, hardware errors)**

```logsql
_time:7d {_TRANSPORT="kernel"} ("Out of memory" OR oom* OR i(segfault) OR "I/O error")
  | fields _time, _HOSTNAME, _msg
```

**5. Top noisy pods (by lines and by bytes)**

```logsql
_time:1h kubernetes.pod_name:* | top 10 by (kubernetes.namespace_name, kubernetes.pod_name)
```

```logsql
_time:1h kubernetes.pod_name:*
  | stats by (kubernetes.namespace_name, kubernetes.pod_name) count() as lines, sum_len(_msg) as msg_bytes
  | sort by (msg_bytes desc) limit 10
```

**6. Error rate over time**

```logsql
_time:6h kubernetes.namespace_name:* (level:in("error", "ERROR") OR i(error))
  | stats by (_time:5m, kubernetes.namespace_name) count() as errors
  | sort by (_time)
```

In Grafana's `Range` query type you drop the `_time` grouping and let the panel's step do it: `kubernetes.namespace_name:* i(error) | stats by (kubernetes.namespace_name) count()` (section 8.4). For a per-second figure use `stats rate()`.

**7. Most frequent message shapes in a namespace**

```logsql
_time:1h {kubernetes.namespace_name="kube-system"} | collapse_nums prettify | top 10 (_msg)
```

**8. Context around a panic**

```logsql
_time:1h panic | stream_context before 20 after 20
```

**9. Parse JSON that was not merged at ingestion**

```logsql
_time:15m {kubernetes.namespace_name="flux-system"} | unpack_json from log fields (level, msg) | filter level:error
```

**10. Extract a number from text and compute a percentile**

```logsql
_time:1h {kubernetes.container_name="my-app"} "took"
  | extract "took <dur>ms"
  | stats quantile(0.95, dur) as p95_ms, max(dur) as max_ms
```

**11. Inventory and health of your log data**

```logsql
_time:1d | count_uniq(_stream_id)
_time:1d | top 20 by (_stream)
_time:1d | uniq by (kubernetes.namespace_name, kubernetes.pod_name)
_time:1h | field_names
_time:1h "missing _msg field" | top 10 by (kubernetes.namespace_name, kubernetes.container_name)
```

The last one finds sources where `_msg_field` does not match the data (section 4.2).

**12. Which streams and fields use the most disk** (from the [FAQ](https://docs.victoriametrics.com/victorialogs/faq/#how-to-determine-which-log-streams-occupy-the-most-of-disk-space))

```logsql
_time:1d
  | block_stats
  | stats by (_stream) sum(values_bytes) as values_bytes, sum(bloom_bytes) as bloom_bytes
  | math (values_bytes + bloom_bytes) as total_bytes
  | first 10 (total_bytes desc)
```

Replace `by (_stream)` with `by (field)` to rank fields instead.

**13. "When did this last happen?"** (adapted from [LogsQL examples](https://docs.victoriametrics.com/victorialogs/logsql-examples/))

```logsql
_time:7d {kubernetes.namespace_name="flux-system"} i(error)
  | stats max(_time) as last_seen
  | math round((now() - last_seen) / 1s) as seconds_ago
```

## 8. Looking at logs: API, vmui, vlogscli, Grafana

### 8.1 HTTP query API

Everything (vmui, Grafana, vlogscli) is built on these endpoints ([querying](https://docs.victoriametrics.com/victorialogs/querying/#http-api)). Parameters can be sent as GET args or as form fields (`curl -d`).

| Endpoint | Returns | Key parameters |
|---|---|---|
| `/select/logsql/query` | matching entries as JSON lines | `query`, `start`, `end`, `limit`, `offset`, `sort_direction=asc` (new in v1.54.0), `timeout`, `format=csv` |
| `/select/logsql/tail` | live tail (stream) | `query`, `start_offset`, `offset`, `refresh_interval` |
| `/select/logsql/hits` | counts per time bucket (the volume histogram) | `query`, `start`, `end`, `step`, `field` |
| `/select/logsql/facets` | most frequent values per field | `query`, `start`, `end`, `limit` |
| `/select/logsql/stats_query` | instant stats, Prometheus-compatible JSON | `query` with a `stats` pipe, `time` |
| `/select/logsql/stats_query_range` | stats over time, Prometheus-compatible JSON | `query` with a `stats` pipe, `start`, `end`, `step` |
| `/select/logsql/streams`, `/stream_ids` | streams with hit counts | `query`, `start`, `end`, `limit` |
| `/select/logsql/stream_field_names`, `/stream_field_values` | stream field names / values | `query`, `field` |
| `/select/logsql/field_names`, `/field_values` | all field names / values of one field | `query`, `field`, `limit` |

Behaviour worth knowing ([querying logs](https://docs.victoriametrics.com/victorialogs/querying/#querying-logs)):

- With `limit=N` you get the N **newest** matches, or the N oldest with `sort_direction=asc`. Without `limit`, results are unsorted and you may get everything.
- Closing the connection cancels the query, so piping into `head` is safe.
- `start` defaults to the oldest stored timestamp, `end` to the newest, so add a time filter or `start`.
- Tenants are chosen with `AccountID` / `ProjectID` headers.

Examples:

```sh
curl -s http://localhost:9428/select/logsql/query -d 'query=_time:15m error' -d 'limit=20'
curl -s http://localhost:9428/select/logsql/query -d 'query=_time:1h error' | jq -r '._time + " " + ._msg' | sort | tail
curl -s http://localhost:9428/select/logsql/hits -d 'query=error' -d 'start=3h' -d 'end=now' -d 'step=1h'
curl -s http://localhost:9428/select/logsql/stats_query_range \
  -d 'query=kubernetes.namespace_name:* | stats by (kubernetes.namespace_name) count()' \
  -d 'start=6h' -d 'end=now' -d 'step=5m'
curl -N http://localhost:9428/select/logsql/tail -d 'query={kubernetes.namespace_name="flux-system"}'
```

Live tailing notes ([live tailing](https://docs.victoriametrics.com/victorialogs/querying/#live-tailing)): the tail query cannot use `stats`, `uniq`, `top`, `sort`, `limit` or `offset`; new logs are delayed by `offset` (default 5 seconds) to let collectors catch up; order is only guaranteed within a stream; and a query matching more than 10,000 logs per check returns an error, so filter tightly. Since v1.54.0 tailing returns an error rather than risking running out of memory when too many new logs match ([changelog](https://docs.victoriametrics.com/victorialogs/changelog/)).

### 8.2 vmui

The built-in web UI is at `http://<host>:9428/select/vmui/` ([web UI](https://docs.victoriametrics.com/victorialogs/querying/#web-ui)). It has four result views:

- **Group**: rows grouped by stream fields. Best for reading.
- **Table**: one row per entry; expand a row to see all fields (expansion in Table view arrived in v1.54.0, [changelog](https://docs.victoriametrics.com/victorialogs/changelog/)).
- **JSON**: the raw API response, handy to see exact field names.
- **Live**: live tailing of the query.

Above the results is a hits chart (the volume histogram) that can be grouped by a field, and the query box has LogsQL autocomplete. vmui sets the time filter from its time picker, so queries typed there do not need `_time:`. A public demo is at [play-vmlogs.victoriametrics.com](https://play-vmlogs.victoriametrics.com/) (linked from the [web UI docs](https://docs.victoriametrics.com/victorialogs/querying/#web-ui)).

Tip: vmui is the quickest way to answer "what fields does this data actually have?". Run `_time:5m {kubernetes.namespace_name="kube-system"}`, switch to JSON, and read the field names.

### 8.3 vlogscli

`vlogscli` is an interactive terminal client, ["similar to psql for PostgreSQL"](https://docs.victoriametrics.com/victorialogs/querying/vlogscli/), with history, `less`-style scrolling, several output formats and live tailing. It ships in the `vlutils` release archive and as a Docker image. By default it queries `http://localhost:9428/select/logsql/query`; change it with `-datasource.url`. It is optional: everything it does can be done with `curl` and vmui.

### 8.4 Grafana with the VictoriaLogs plugin

**Install.** The plugin ID is `victoriametrics-logs-datasource` ([`plugin.json`](https://github.com/VictoriaMetrics/victorialogs-datasource)); its manifest declares `grafanaDependency: ">=10.4.0"`, so Grafana 13.3.1 is in range (not tested by me). With the `grafana-community/grafana` chart, list it under `plugins:`. In chart 14.5.0 the chart passes that list to Grafana as the `GF_PLUGINS_PREINSTALL_SYNC` environment variable (seen in the chart's pod template, [chart source](https://github.com/grafana-community/helm-charts/tree/main/charts/grafana)). Grafana's `preinstall_sync` setting installs from the Grafana catalog ["before starting Grafana. Useful when used with provisioning."](https://grafana.com/docs/grafana/latest/setup-grafana/configure-grafana/), and a version can be pinned with `plugin_id@version` ([same page](https://grafana.com/docs/grafana/latest/setup-grafana/configure-grafana/)). That means the Grafana pod needs outbound internet access to the catalog at startup.

**Provision the datasource from git** (format from the [plugin docs](https://docs.victoriametrics.com/victorialogs/integrations/grafana/); service name assumes release `vl`, see section 10):

```yaml
plugins:
  - victoriametrics-logs-datasource@0.34.0
datasources:
  datasources.yaml:
    apiVersion: 1
    datasources:
      - name: VictoriaLogs
        type: victoriametrics-logs-datasource
        uid: victorialogs
        access: proxy
        url: http://vl-victoria-logs-single-server.monitoring.svc:9428
        jsonData:
          maxLines: 1000
```

`maxLines` is the datasource-wide line limit. The plugin docs give a default of 1000 and a hard maximum of 10000 ([line limits](https://docs.victoriametrics.com/victorialogs/integrations/grafana/#line-limits)).

**Query types.** The plugin has three, and choosing the right one is most of the skill ([building queries](https://docs.victoriametrics.com/victorialogs/integrations/grafana/#building-queries)):

| Query type | Use with | Backed by | Query must |
|---|---|---|---|
| `Raw Logs` | Logs panel, Table panel, Explore | `/select/logsql/query` (+ `/hits` for the volume chart) | be filters, optionally with pipes |
| `Range` | Time series panel, heatmap | `/select/logsql/stats_query_range` | end in a `stats` pipe |
| `Instant` | Stat, gauge, bar panels | `/select/logsql/stats_query` | end in a `stats` pipe |

The [querying docs](https://docs.victoriametrics.com/victorialogs/querying/#querying-log-range-stats) confirm that `stats_query_range` is the endpoint the Grafana plugin uses. Grafana passes the dashboard time range and step, so in `Range` queries you do not write `_time:` or `by (_time:...)` yourself.

**Explore.** Pick the VictoriaLogs datasource in Explore, type a LogsQL query (for example `{kubernetes.namespace_name="flux-system"}`) and you get the logs volume histogram plus the lines. Grafana's general Explore features apply: click a line for **Log details**, add positive or negative filters from a field, open **Log context** around a line, and dedupe repeated lines ([Logs in Explore](https://grafana.com/docs/grafana/latest/explore/logs-integration/)). The plugin also offers a **Drilldown** drawer to explore by field, stream field and message pattern without writing LogsQL (added in plugin v0.33.0, [plugin changelog](https://github.com/VictoriaMetrics/victorialogs-datasource)).

**Live tailing.** Click **Live** in the Explore toolbar ([Logs in Explore](https://grafana.com/docs/grafana/latest/explore/logs-integration/)). The plugin lists ["Show live-streaming logs"](https://docs.victoriametrics.com/victorialogs/integrations/grafana/#capabilities) as a capability and implements it with the tail endpoint, so the tail restrictions of section 8.1 apply.

**Panels that make a useful first dashboard:**

| Panel | Type | Query |
|---|---|---|
| Error lines per namespace | Time series, `Range` | `kubernetes.namespace_name:* (level:in("error","ERROR") OR i(error)) \| stats by (kubernetes.namespace_name) count()` |
| Log volume per namespace | Time series, `Range` | `kubernetes.namespace_name:* \| stats by (kubernetes.namespace_name) count()` |
| Node service problems | Time series, `Range` | `_SYSTEMD_UNIT:* PRIORITY:<=3 \| stats by (_HOSTNAME, _SYSTEMD_UNIT) count()` |
| Kernel OOM kills (count) | Stat, `Instant` | `{_TRANSPORT="kernel"} ("Out of memory" OR oom*) \| stats count()` |
| Noisiest pods | Table, `Instant` | `kubernetes.pod_name:* \| stats by (kubernetes.namespace_name, kubernetes.pod_name) count() as lines \| sort by (lines desc) limit 10` |
| Recent errors | Logs, `Raw Logs` | `kubernetes.namespace_name:* (level:in("error","ERROR") OR i(error))` |

Two more plugin features worth knowing ([plugin docs](https://docs.victoriametrics.com/victorialogs/integrations/grafana/)):

- **Ad hoc filters** on a dashboard are sent as VictoriaLogs' `extra_filters` parameter by default, so one namespace dropdown can filter every panel.
- **Log level rules** in the datasource settings map field conditions to Grafana log levels (`error`, `warning`, ...), which colours the logs panel even when apps spell levels differently.

The plugin also supports Grafana alerting (`"alerting": true` in `plugin.json`), which this lab does not use yet.

## 9. Comparison with Loki, Elasticsearch and OpenSearch

The honest summary: all three can centralize Kubernetes logs. They differ in what they index, what they expect from you, and how they scale.

| | VictoriaLogs | Grafana Loki | Elasticsearch / OpenSearch |
|---|---|---|---|
| What is indexed | All fields, for full-text search, with streams for grouping ([data model](https://docs.victoriametrics.com/victorialogs/keyconcepts/#data-model)) | Only labels: ["In Loki, the content of each log line is not indexed."](https://grafana.com/docs/loki/latest/get-started/labels/) | Every field according to an index mapping: ["Each index has a mapping that defines the data type for each field"](https://www.elastic.co/docs/manage-data/data-store/index-basics) |
| High-cardinality values (`trace_id`, `user_id`) | Fine as regular fields, never as stream fields ([high cardinality](https://docs.victoriametrics.com/victorialogs/keyconcepts/#high-cardinality)) | Not as labels: ["Loki performs very poorly when your labels have high cardinality."](https://grafana.com/docs/loki/latest/get-started/labels/) Use structured metadata instead | Fine as fields |
| Storage | Local disk, daily partitions | Compressed chunks ["in an object store such as Amazon Simple Storage Service (S3) or Google Cloud Storage (GCS)"](https://grafana.com/docs/loki/latest/get-started/overview/), filesystem for small setups | Local disk, shards and replicas |
| Query language | LogsQL | LogQL, which can also make metrics from logs ([overview](https://grafana.com/docs/loki/latest/get-started/overview/)) | Several: Query DSL, ES\|QL, KQL, Lucene syntax, SQL and more ([query languages](https://www.elastic.co/docs/explore-analyze/query-filter/languages)) |
| Operating model | One binary, near-zero tuning ([tuning](https://docs.victoriametrics.com/victorialogs/#tuning)); cluster mode when needed | Monolithic single binary for ["up to approximately 20GB per day"](https://grafana.com/docs/loki/latest/get-started/deployment-modes/), scalable modes beyond that | A cluster of nodes; each index has a mapping, primary shards and replicas ([index basics](https://www.elastic.co/docs/manage-data/data-store/index-basics), [index settings](https://www.elastic.co/docs/reference/elasticsearch/index-settings/index-modules)) |
| Grafana | Plugin (`victoriametrics-logs-datasource`) | Built in: ["Grafana includes built-in support for Loki"](https://grafana.com/docs/grafana/latest/datasources/loki/) | Elasticsearch is [built in](https://grafana.com/docs/grafana/latest/datasources/elasticsearch/); OpenSearch uses a [plugin](https://grafana.com/grafana/plugins/grafana-opensearch-datasource/) |
| Licence | Apache 2.0 ([overview](https://docs.victoriametrics.com/victorialogs/)) | AGPL-3.0 (per the [GitHub repository](https://github.com/grafana/loki) metadata) | OpenSearch: Apache 2.0, ["derived from Elasticsearch 7.10.2"](https://opensearch.org/faq/). Elasticsearch licensing is not compared here. |

Trade-offs in plain words:

- **Against Loki.** Loki's model is "index a few labels, scan text at query time". That is cheap to ingest and scales well on object storage, but text search across large ranges is slower and label design is critical: Loki recommends ["aim to have 10 - 15 labels at a maximum"](https://grafana.com/docs/loki/latest/get-started/labels/). VictoriaLogs indexes everything for full-text search, so needle-in-haystack queries (find this request ID across all namespaces) are its strength; in my view its weak sides are a younger project with a smaller ecosystem, and storage on local disk rather than object storage. VictoriaMetrics claims full-text queries ["up to 1000x faster than Grafana Loki"](https://docs.victoriametrics.com/victorialogs/faq/#what-is-the-difference-between-victorialogs-and-grafana-loki); treat that as a vendor claim to test on your own data. Both share the stream selector syntax `{app="nginx"}`, and VictoriaLogs accepts the Loki push protocol, so moving between them is not hard ([LogQL to LogsQL](https://docs.victoriametrics.com/victorialogs/logql-to-logsql/)).
- **Against Elasticsearch / OpenSearch.** VictoriaLogs' FAQ describes them as ["general-purpose databases for fast full-text search over large set of documents"](https://docs.victoriametrics.com/victorialogs/faq/#what-is-the-difference-between-victorialogs-and-elasticsearch-opensearch), not specialised for logs. Their strength is a large ecosystem and many query languages; the cost is operational weight: mappings, shards and replicas to plan, and, per the same FAQ, high RAM and disk usage and ["Non-trivial index setup"](https://docs.victoriametrics.com/victorialogs/faq/#what-is-the-difference-between-victorialogs-and-elasticsearch-opensearch). One concrete difference: by default a single Elasticsearch search cannot page past `from + size` of 10,000 hits (`index.max_result_window` ["Defaults to `10000`"](https://www.elastic.co/docs/reference/elasticsearch/index-settings/index-modules)), while VictoriaLogs streams any number of results ([FAQ](https://docs.victoriametrics.com/victorialogs/faq/#what-is-the-difference-between-victorialogs-and-elasticsearch-opensearch)). VictoriaLogs' resource claims (["Up to 30x less RAM usage than Elasticsearch"](https://docs.victoriametrics.com/victorialogs/faq/#what-is-the-difference-between-victorialogs-and-elasticsearch-opensearch)) are again vendor statements.
- **For this homelab.** RAM is the scarce resource and there is no object store. A single small binary with local storage, full-text search and a Grafana plugin fits well. If the lab later wanted Grafana's Loki-only features, or object-storage retention measured in months, Loki would be the natural alternative.

## 10. The victoria-logs-single Helm chart

Chart `victoria-logs-single` 0.13.13 from `https://victoriametrics.github.io/helm-charts/` deploys single-node VictoriaLogs v1.54.0 ([chart docs](https://docs.victoriametrics.com/helm/victoria-logs-single/), [source](https://github.com/VictoriaMetrics/helm-charts/tree/master/charts/victoria-logs-single)). The important values, read from the chart's `values.yaml`:

| Value | Default | Notes |
|---|---|---|
| `server.mode` | `statefulSet` | `deployment` also possible |
| `server.retentionPeriod` | `1` | **No unit means months**, so the default is one month. Write `14d`. |
| `server.retentionDiskSpaceUsage` | `""` | Disk cap; a bare number is GiB. Rendered as `-retention.maxDiskSpaceUsageBytes` |
| `server.retentionMaxDiskUsagePercent` | `""` | Rendered as `-retention.maxDiskUsagePercent` |
| `server.persistentVolume.enabled` / `size` / `storageClassName` | `true` / `10Gi` / `""` | Empty class uses the cluster default (here `local-path`) |
| `server.persistentVolume.mountPath` | `/storage` | Becomes `-storageDataPath` |
| `server.extraArgs` | `envflag.enable: true`, `envflag.prefix: VM_`, `loggerFormat: json`, `http.shutdownDelay: 15s` | Any VictoriaLogs flag, without the leading dash |
| `server.resources` | `{}` | Set requests and limits yourself (section 11.1) |
| `server.nodeSelector`, `tolerations`, `affinity` | empty | Pin to a node |
| `server.service.type` / `clusterIP` | `ClusterIP` / unset | Unset `clusterIP` renders a **headless** Service with the default (legacy) naming |
| `server.ingress`, `server.route` | disabled | `route` creates a Gateway API `HTTPRoute` |
| `server.serviceMonitor`, `server.vmServiceScrape` | disabled | Need the Prometheus operator or VictoriaMetrics operator |
| `server.syslog.tcp` / `udp` | empty | Syslog listeners |
| `dashboards.enabled` | `false` | Creates ConfigMaps with the VictoriaLogs dashboard for a Grafana sidecar or the Grafana operator |
| `networkPolicy.enabled` | `false` | Restrict who can reach port 9428 |
| `vector.enabled` | `false` | Optional Vector subchart (collector); leave off when using Fluent Bit |

The chart refuses to render if none of `retentionPeriod`, `retentionDiskSpaceUsage` or `retentionMaxDiskUsagePercent` is set (a `fail` in its `_helpers.tpl`).

A values file matching the lab's plan:

```yaml
server:
  retentionPeriod: 14d
  retentionDiskSpaceUsage: 10
  persistentVolume:
    enabled: true
    size: 15Gi
  nodeSelector:
    kubernetes.io/hostname: msi
  resources:
    requests:
      cpu: 100m
      memory: 256Mi
    limits:
      memory: 1Gi
```

Rendering it locally with `helm template vl victoria-logs-single --repo https://victoriametrics.github.io/helm-charts/ --version 0.13.13 --namespace monitoring -f values.yaml` (no cluster access needed) produced, among other things:

```yaml
kind: Service
metadata:
  name: vl-victoria-logs-single-server
spec:
  clusterIP: None
  ports:
    - name: http
      port: 9428
---
kind: StatefulSet
spec:
  template:
    spec:
      containers:
        - name: vlsingle
          image: victoriametrics/victoria-logs:v1.54.0
          args:
            - --envflag.enable
            - --envflag.prefix=VM_
            - --http.shutdownDelay=15s
            - --httpListenAddr=:9428
            - --loggerFormat=json
            - --retention.maxDiskSpaceUsageBytes=10GiB
            - --retentionPeriod=14d
            - --storageDataPath=/storage
          readinessProbe:
            httpGet:
              path: /health
              port: http
          livenessProbe:
            tcpSocket:
              port: http
          resources:
            limits:
              memory: 1Gi
            requests:
              cpu: 100m
              memory: 256Mi
  volumeClaimTemplates:
    - metadata:
        name: server-volume
      spec:
        resources:
          requests:
            storage: 15Gi
```

What to take from it:

- **Names** follow `<release>-victoria-logs-single-server`. With release `vl` in `monitoring`, the in-cluster URL is `http://vl-victoria-logs-single-server.monitoring.svc:9428` and the pod is `vl-victoria-logs-single-server-0`. If the release is named differently, every URL in this guide changes accordingly.
- **Headless Service.** `clusterIP: None` means the DNS name resolves straight to the pod IP. With one replica that works fine for Fluent Bit and Grafana.
- **Security context**: non-root user 1000, read-only root filesystem, all capabilities dropped (chart defaults).
- **Distroless image**: since v1.52.0 the image has no shell ([changelog](https://docs.victoriametrics.com/victorialogs/changelog/)), so `kubectl exec ... sh` will not work; use the HTTP API or `kubectl debug`.
- The container was renamed from `vlogs` to `vlsingle` in chart 0.13.11 (chart `CHANGELOG.md`), which matters if you script `kubectl logs -c ...`.
- The resource numbers above are my starting suggestion for a small homelab, not a documented recommendation. Validate them with the metrics in section 11.2.

## 11. Operations

### 11.1 Sizing

**Disk.** A simple model:

```text
disk needed ~= (raw bytes per day / compression ratio) x retention days
               + room for the last 2 days (always kept)
               + at least 20% free for merges
```

Worked example for this lab: a 10 GiB cap over 14 days allows about 730 MiB of *compressed* data per day. At the documented "10x or more" compression ([retention by disk space](https://docs.victoriametrics.com/victorialogs/#retention-by-disk-space-usage)) that is roughly 7 GiB of raw logs per day before the disk cap, rather than the 14-day limit, starts deleting data. A quiet two-node homelab probably produces far less, but that is an assumption to confirm after deployment with:

| Question | MetricsQL / PromQL on VictoriaLogs' `/metrics` |
|---|---|
| Raw volume per day | `sum(increase(vl_bytes_ingested_total[24h]))` ([metric](https://docs.victoriametrics.com/victorialogs/metrics/#vl_bytes_ingested_total), an estimate of the JSON size) |
| Entries per second | `sum(rate(vl_rows_ingested_total[5m]))` |
| Real compression ratio | `sum(vl_uncompressed_data_size_bytes) / sum(vl_compressed_data_size_bytes)` |
| Disk used | `sum(vl_data_size_bytes)` ([metric](https://docs.victoriametrics.com/victorialogs/metrics/#vl_data_size_bytes)) |
| Effective disk cap | `vl_max_disk_space_usage_bytes` ([metric](https://docs.victoriametrics.com/victorialogs/metrics/#vl_max_disk_space_usage_bytes)) |

**RAM and CPU.** The docs give no sizing formula; they say defaults adapt to the machine and ask for 50% spare RAM and CPU ([capacity planning](https://docs.victoriametrics.com/victorialogs/#capacity-planning)). My suggestion for a small homelab is a memory request of 256Mi with a 1Gi limit, and a small CPU request without a tight CPU limit, because queries briefly use all cores ([FAQ](https://docs.victoriametrics.com/victorialogs/faq/#how-does-victorialogs-work)). Watch `process_resident_memory_anon_bytes` against `vm_available_memory_bytes` (the pair used by the official `TooHighMemoryUsage` alert in [alerts-health.yml](https://github.com/VictoriaMetrics/VictoriaLogs/blob/master/deployment/docker/rules/alerts-health.yml)) and adjust. Whether `vm_available_memory_bytes` reflects the container limit rather than the node's RAM is to be confirmed after deployment.

### 11.2 Monitoring VictoriaLogs itself

VictoriaLogs exposes Prometheus-format metrics at `/metrics` and recommends scraping them with VictoriaMetrics, vmagent or Prometheus ([monitoring](https://docs.victoriametrics.com/victorialogs/#monitoring)). Recommended extras from the same page: the Grafana dashboard for single-node ([ID 22084](https://grafana.com/grafana/dashboards/22084)) and the alert rule files [alerts-vlogs.yml](https://github.com/VictoriaMetrics/VictoriaLogs/blob/master/deployment/docker/rules/alerts-vlogs.yml) and [alerts-health.yml](https://github.com/VictoriaMetrics/VictoriaLogs/blob/master/deployment/docker/rules/alerts-health.yml). Even without alerting, those rule files are a good list of what to put on a dashboard. VictoriaLogs also logs to its own stdout, which in this lab Fluent Bit will ship into VictoriaLogs itself.

The metrics that matter most (descriptions from the [metrics reference](https://docs.victoriametrics.com/victorialogs/metrics/)):

| Watch | Expression | Why |
|---|---|---|
| Ingestion alive | `sum(rate(vl_rows_ingested_total[5m])) by (type)` | Drops to zero when the collector breaks |
| Rejected entries | `sum(rate(vl_rows_dropped_total[5m])) by (reason)` | Wrong timestamps, too many fields, debug mode. Official alert: `rate(vl_rows_dropped_total[5m]) > 0` ([retention](https://docs.victoriametrics.com/victorialogs/#retention)) |
| Over-long lines | `increase(vl_too_long_lines_skipped_total[1h])` | Lines above `-insert.maxLineSizeBytes` |
| Bad requests | `increase(vl_http_errors_total[5m])` | Invalid JSON lines, bad queries |
| Stream churn | `increase(vl_streams_created_total[1h])` | Cardinality early warning (expect a bump at 00:00 UTC) |
| Disk pressure | `sum(vl_data_size_bytes) / (sum(vl_free_disk_space_bytes) + sum(vl_data_size_bytes))` | Official `DiskRunsOutOfSpace` alert fires above 0.8 for 30 minutes |
| Read-only | `vl_storage_is_read_only` | 1 means writes are refused |
| Slow queries | `increase(vl_slow_queries_total[1h])` | Queries over `-search.logSlowQueryDuration` |
| Query saturation | `increase(vl_concurrent_select_limit_timeout_total[5m])` | Queries waited too long for a slot |
| Restarts | `changes(process_start_time_seconds[15m])` | Crash loops, OOM kills |

For this lab, adding VictoriaLogs as a scrape target of the lab's VictoriaMetrics is the natural route; see [`victoriametrics.md`](victoriametrics.md). The chart's `serviceMonitor` and `vmServiceScrape` options need operators that the lab does not run.

### 11.3 Troubleshooting playbook

**No logs arriving**

1. Is VictoriaLogs up? `kubectl -n monitoring get pods`, then `curl $VL/health` through a port-forward (section 12).
2. Is anything stored? `curl $VL/select/logsql/query -d 'query=*' -d 'limit=5'`.
3. Is the counter moving? `curl -s $VL/metrics | grep '^vl_rows_ingested_total'` twice, a minute apart.
4. Is the collector sending? Check Fluent Bit's logs for HTTP errors or connection refused, and its own metrics (see [`fluentbit.md`](fluentbit.md)). Typical causes: wrong service DNS name (release name), wrong port, a NetworkPolicy, or the output `Match` not matching the input `Tag`.
5. Are entries rejected? `vl_rows_dropped_total{reason="too_small_timestamp"}` means timestamps older than the retention (clock skew, or backfilling old files); `too_big_timestamp` means future timestamps beyond `-futureRetention`.
6. Is `debug=1` still in the URI? Then nothing is stored by design.

**Logs arrive, but the message says "missing _msg field"**

`_msg_field` does not name a field that exists. Find the affected sources with `_time:1h "missing _msg field" | top 10 by (kubernetes.namespace_name, kubernetes.container_name)`, look at one entry in vmui's JSON view, and extend the `_msg_field` list (section 6.4, step 3).

**Wrong or missing stream fields**

- `_stream` is `{}` for everything: `_stream_fields` is missing from the URI, or misspelled. Remember the header `VL-Stream-Fields` and the query arg behave slightly differently when absent (section 6.2).
- `_stream` has only some of the fields: those fields were missing from the entry. For pod logs this usually means the Kubernetes filter could not enrich the record (API permissions, tag prefix mismatch). VictoriaLogs builds the stream from the fields present ([stream fields](https://docs.victoriametrics.com/victorialogs/keyconcepts/#stream-fields)).
- Field names differ from what you typed in `_stream_fields` (for example `kubernetes.namespace` vs `kubernetes.namespace_name`): check with `_time:5m | field_names`.
- Fixing `_stream_fields` only affects new data. Old entries keep their old streams until retention removes them.

**Too many streams**

1. Count: `_time:1d | count_uniq(_stream_id)` and compare with what you expect (roughly the number of containers that ran today plus a few journald streams).
2. Find the culprit: `_time:1h | top 20 by (_stream)` and look for a varying value; or enable stream logging for a minute with `curl -X POST "$VL/internal/log_new_streams?seconds=60"` and read `kubectl logs` ([logging new streams](https://docs.victoriametrics.com/victorialogs/#logging-new-streams)).
3. Remove the varying field from `_stream_fields`. It stays searchable as a regular field.

**Slow queries**

1. Add or narrow the time filter. Add a stream filter.
2. Follow the [query troubleshooting guide](https://docs.victoriametrics.com/victorialogs/logsql/#troubleshooting): replace pipes with `| count()` to see how many rows each filter matches, reorder filters (selective and cheap first), then add pipes back one at a time.
3. Replace `*substring*`, `~"regexp"` and `i(...)` with words or phrases where possible.
4. Use `| fields ...` to read fewer columns, and `sort ... limit N` instead of a full sort.
5. Check `vl_slow_queries_total` and VictoriaLogs' own log, which records queries slower than `-search.logSlowQueryDuration` (5s by default).
6. If many tiny streams exist, fix stream fields (above).

**Disk full or read-only**

1. Check `vl_storage_is_read_only`, `vl_free_disk_space_bytes`, `vl_data_size_bytes`.
2. Remember the cap is checked periodically and the last two days are always kept ([limitations](https://docs.victoriametrics.com/victorialogs/#limitations-of-disk-space-usage-based-retention)). If two days of data exceed the volume, lower ingestion (drop noisy logs at the collector), or grow the volume.
3. Find what uses space with the `block_stats` queries in section 7.8 (recipe 12).
4. Make sure the PVC is larger than `retentionDiskSpaceUsage` with 20% headroom.
5. Last resort: lower `retentionPeriod` or the disk cap and restart; old partitions are dropped by VictoriaLogs itself. Do not delete partition directories by hand while VictoriaLogs is running; detach them first ([partitions](https://docs.victoriametrics.com/victorialogs/#partitions-lifecycle)).

**Grafana shows nothing**

- `Save & test` on the datasource fails: wrong URL, or (with newer plugin versions) a VictoriaLogs version older than the plugin requires ([plugin README](https://github.com/VictoriaMetrics/victorialogs-datasource)).
- A `Range` or `Instant` panel errors: the query does not end in a `stats` pipe.
- A logs panel shows only 1000 lines: that is the line limit (section 8.4).

### 11.4 Backups

VictoriaLogs backs up per day ([backup and restore](https://docs.victoriametrics.com/victorialogs/#backup-and-restore)):

1. `POST /internal/partition/snapshot/create?partition_prefix=YYYYMMDD` returns snapshot paths.
2. Copy each snapshot with `rsync -avh --delete <snapshot>/ <dest>/YYYYMMDD` (or `rclone` to object storage).
3. Delete the snapshot: `POST /internal/partition/snapshot/delete?path=...`, or rely on `-snapshotsMaxAge` (default 3d, [flags](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags)).

Restore: detach the day (or stop VictoriaLogs), `rsync` it back into `<storageDataPath>/partitions/`, attach it (or start). Disk-level snapshots also work.

For a homelab with 14-day retention, a valid choice is no log backups at all: logs are short-lived diagnostic data. Whether to back them up is a lab decision (section 16).

### 11.5 Upgrades

- ["It is safe upgrading VictoriaLogs to new versions unless release notes say otherwise."](https://docs.victoriametrics.com/victorialogs/#upgrading) Skipping versions and downgrading are also safe unless the notes say otherwise. Always read the [changelog](https://docs.victoriametrics.com/victorialogs/changelog/) between your version and the target.
- The procedure is a graceful stop (`SIGINT`), wait, start the new version. In Kubernetes that is a StatefulSet rolling restart; the chart sets `-http.shutdownDelay=15s` and a 60 second termination grace period.
- During the restart VictoriaLogs is unavailable for a short time. Fluent Bit retries failed HTTP flushes (behaviour and limits in [`fluentbit.md`](fluentbit.md)), so short restarts should not lose logs, but confirm that by checking for a gap after the first upgrade.
- Recent changes worth knowing when coming from older versions ([changelog](https://docs.victoriametrics.com/victorialogs/changelog/)): v1.52.0 switched the image to distroless; v1.53.0 made `/internal/*` management endpoints `POST`-only; v1.54.0 added `sort_direction` and `-healthcheck`.
- Upgrade VictoriaLogs before the Grafana plugin when a plugin release raises its minimum VictoriaLogs version.

### 11.6 Deleting logs

Deletion is off by default, which the docs present as a security feature. With `-delete.enable`, `POST /delete/run_task?filter=<LogsQL filter>` starts an asynchronous deletion, and `/delete/active_tasks` and `/delete/stop_task` track it. It rewrites stored data and is meant for rare cases such as removing accidentally logged secrets ([how to delete logs](https://docs.victoriametrics.com/victorialogs/#how-to-delete-logs)). URL-encode the filter in `curl`, for example `{app=nginx}` becomes `%7Bapp%3Dnginx%7D`.

## 12. Hands-on labs

Run these after the stack is deployed. They assume namespace `monitoring` and a release named `vl`; adjust names if yours differ. Labs 7 and 10 create a throwaway namespace `logs-lab`; the cleanup step removes it. Experiments that write data use tenant `AccountID: 42` so they never mix with real logs (they expire with retention).

**Setup (once per terminal session)**

```sh
export NS=monitoring
export VL_POD=$(kubectl -n "$NS" get pods -l app.kubernetes.io/name=victoria-logs-single -o jsonpath='{.items[0].metadata.name}')
kubectl -n "$NS" port-forward "pod/$VL_POD" 9428:9428
```

In a second terminal:

```sh
export NS=monitoring VL=http://localhost:9428
export VL_POD=$(kubectl -n "$NS" get pods -l app.kubernetes.io/name=victoria-logs-single -o jsonpath='{.items[0].metadata.name}')
```

The label selector comes from the rendered chart (section 10). Open vmui at `http://localhost:9428/select/vmui/`.

### Lab 1: Health and configuration

```sh
curl -s -o /dev/null -w '%{http_code}\n' "$VL/health"
kubectl -n "$NS" get pod "$VL_POD" -o jsonpath='{.spec.containers[0].args}' ; echo
```

Expected outcome: HTTP `200`, and an args list containing `--retentionPeriod=14d`, `--retention.maxDiskSpaceUsageBytes=10GiB` and `--storageDataPath=/storage`.

### Lab 2: First look at real data

```sh
curl -s "$VL/select/logsql/query" -d 'query=_time:5m' -d 'limit=3' | jq .
curl -s "$VL/select/logsql/query" -d 'query=_time:5m' -d 'limit=200' | jq -r '._stream' | sort | uniq -c | sort -rn | head
```

Expected outcome: entries with `_time`, `_msg`, `_stream`, `kubernetes.*` fields (pod logs) or `_SYSTEMD_UNIT`, `_HOSTNAME`, `PRIORITY` (journald). `_stream` values look like `{kubernetes.container_name="coredns",kubernetes.host="msi",...}`, never `{}`.

### Lab 3: Inventory of fields and streams

```sh
curl -s "$VL/select/logsql/query" -d 'query=_time:1h | field_names | sort by (hits desc)' | head -40
curl -s "$VL/select/logsql/query" -d 'query=_time:1d | count_uniq(_stream_id)'
curl -s "$VL/select/logsql/stream_field_names" -d 'query=*' -d 'start=1h'
curl -s "$VL/select/logsql/stream_field_values" -d 'query=*' -d 'start=1h' -d 'field=kubernetes.namespace_name'
```

Expected outcome: the field list shows the merged JSON keys of your apps (useful for tuning `_msg_field`), the stream count is in the tens (containers plus journald units, not thousands), and the namespace values match `kubectl get ns`.

### Lab 4: Write your own logs into a sandbox tenant

```sh
printf '%s\n' \
  '{"app":"demo","instance":"demo-1","level":"info","_msg":"service started"}' \
  '{"app":"demo","instance":"demo-1","level":"error","_msg":"cannot open file /etc/demo.conf"}' \
| curl -s -X POST -H 'AccountID: 42' --data-binary @- \
    "$VL/insert/jsonline?_stream_fields=app,instance"

curl -s -H 'AccountID: 42' "$VL/select/logsql/query" -d 'query={app="demo"}'
curl -s "$VL/select/logsql/query" -d 'query={app="demo"}' | wc -l
```

Expected outcome: two entries with `_stream` `{app="demo",instance="demo-1"}` and `_time` set to ingestion time (no time field was sent). The same query without the header returns `0` lines: tenants are isolated.

### Lab 5: Dry run with debug

```sh
echo '{"app":"demo","instance":"demo-2","_msg":"dry run"}' \
| curl -s -X POST -H 'AccountID: 42' --data-binary @- \
    "$VL/insert/jsonline?_stream_fields=app,instance&debug=1"
kubectl -n "$NS" logs "$VL_POD" --tail=5
curl -s -H 'AccountID: 42' "$VL/select/logsql/query" -d 'query={instance="demo-2"}' | wc -l
```

Expected outcome: VictoriaLogs' own log shows the parsed entry, including its stream, and the query returns `0`: debug entries are not stored. `vl_rows_dropped_total{reason="debug"}` went up by one ([metrics](https://docs.victoriametrics.com/victorialogs/metrics/#vl_rows_dropped_total)).

### Lab 6: Filter semantics on real data

Run each in vmui over the last hour and note the counts:

```logsql
{kubernetes.namespace_name="kube-system"} error | count()
{kubernetes.namespace_name="kube-system"} i(error) | count()
{kubernetes.namespace_name="kube-system"} error* | count()
{kubernetes.namespace_name="kube-system"} *error* | count()
{kubernetes.namespace_name="kube-system"} ~"(?i)error" | count()
```

Expected outcome: the counts grow from top to bottom (case-insensitive, then prefix, then substring catch more), and the last two are slower on large ranges. Explain each difference using section 7.2.

### Lab 7: A crashing pod

```sh
kubectl create namespace logs-lab
kubectl -n logs-lab run crashy --image=busybox:1.28 --restart=Always -- \
  sh -c 'echo "starting at $(date)"; echo "fatal: config file missing" >&2; sleep 5; exit 1'
kubectl -n logs-lab get pod crashy -w
```

After two or three restarts, in vmui:

```logsql
{kubernetes.namespace_name="logs-lab", kubernetes.pod_name="crashy"} | sort by (_time) | fields _time, stream, kubernetes.docker_id, _msg
```

```logsql
{kubernetes.namespace_name="logs-lab", kubernetes.pod_name="crashy"} | stats by (kubernetes.docker_id) min(_time) as started, count() as lines | sort by (started)
```

Expected outcome: `kubectl logs --previous` shows only the last attempt, while VictoriaLogs shows every attempt, one `kubernetes.docker_id` per restart, with `stream` `stdout` for the first line and `stderr` for the second.

### Lab 8: Node services from journald

In vmui (last hour):

```logsql
{_SYSTEMD_UNIT="snap.microk8s.daemon-kubelite.service"} | stats by (_HOSTNAME) count()
{_SYSTEMD_UNIT="snap.microk8s.daemon-k8s-dqlite.service"} | sort by (_time desc) limit 20
{_TRANSPORT="kernel"} | sort by (_time desc) limit 20
```

On `msi`, compare with `journalctl -u snap.microk8s.daemon-k8s-dqlite -n 20`.

Expected outcome: kubelite lines from both nodes, dqlite lines only from the node(s) running dqlite, and the same latest dqlite lines as `journalctl` shows. If a unit is missing, check the unit name with `systemctl list-units 'snap.microk8s*'` on the node and the `Systemd_Filter` lines in Fluent Bit.

### Lab 9: Stats over time

```sh
curl -s "$VL/select/logsql/query" -d 'query=_time:3h kubernetes.namespace_name:* | stats by (_time:15m) count() as lines | sort by (_time)'
curl -s "$VL/select/logsql/hits" -d 'query=kubernetes.namespace_name:*' -d 'start=3h' -d 'end=now' -d 'step=15m' | jq '.hits[0].total'
```

Expected outcome: about 12 buckets of line counts (13 if the range does not start on a 15-minute boundary); the `hits` total equals the sum of the buckets (the bucket boundaries may differ slightly, see [hits stats](https://docs.victoriametrics.com/victorialogs/querying/#querying-hits-stats)).

### Lab 10: Live tailing

```sh
kubectl -n logs-lab run talker --image=busybox:1.28 -- sh -c 'while true; do echo "tick $(date +%s)"; sleep 1; done'
curl -N "$VL/select/logsql/tail" -d 'query={kubernetes.namespace_name="logs-lab", kubernetes.pod_name="talker"}'
```

Then open vmui's Live tab and Grafana Explore's Live mode with the same query.

Expected outcome: a new `tick` line roughly every second, delayed by about 5 seconds (the tail `offset` default, [live tailing](https://docs.victoriametrics.com/victorialogs/querying/#live-tailing)). Stop with Ctrl+C.

### Lab 11: Feel the cardinality

```sh
curl -s "$VL/metrics" | grep '^vl_streams_created_total'
for i in $(seq 1 500); do echo "{\"app\":\"card\",\"request_id\":\"req-$i\",\"_msg\":\"handled request $i\"}"; done \
| curl -s -X POST -H 'AccountID: 42' --data-binary @- "$VL/insert/jsonline?_stream_fields=app,request_id"
for i in $(seq 1 500); do echo "{\"app\":\"card2\",\"request_id\":\"req-$i\",\"_msg\":\"handled request $i\"}"; done \
| curl -s -X POST -H 'AccountID: 42' --data-binary @- "$VL/insert/jsonline?_stream_fields=app"
curl -s "$VL/metrics" | grep '^vl_streams_created_total'
curl -s -H 'AccountID: 42' "$VL/select/logsql/query" -d 'query=_time:10m app:in("card", "card2") | stats by (app) count_uniq(_stream_id) as streams, count() as lines'
```

Expected outcome: `card` has 500 streams for 500 lines, `card2` has 1, and `vl_streams_created_total` grew by about 501. Both are equally searchable by `request_id:="req-42"`. Now imagine `card` at 1000 requests per second.

### Lab 12: Grafana

1. In Explore, choose the VictoriaLogs datasource, `Raw Logs`, and run `{kubernetes.namespace_name="flux-system"}`. Open Log details on a line and add a filter from a field.
2. Create a dashboard with three panels from the table in section 8.4: "Error lines per namespace" (`Range`), "Kernel OOM kills" (`Instant`), "Recent errors" (`Raw Logs`).
3. Add an ad hoc filter variable on `kubernetes.namespace_name` and watch all panels follow it.

Expected outcome: the time series panel shows one series per namespace, the stat shows a number (probably 0), and the logs panel shows lines with levels coloured.

### Lab 13: Storage internals

```sh
curl -s -X POST "$VL/internal/partition/list"; echo
curl -s "$VL/metrics" | grep -E '^vl_(data_size_bytes|compressed_data_size_bytes|uncompressed_data_size_bytes|free_disk_space_bytes|max_disk_space_usage_bytes|storage_is_read_only)'
```

Expected outcome: one partition name per day since deployment (`YYYYMMDD`, UTC), a compression ratio you can compute from the uncompressed and compressed sizes, `vl_max_disk_space_usage_bytes` equal to 10 GiB (10737418240), and read-only `0`.

### Lab 14: Snapshot drill

```sh
DAY=$(date -u -d yesterday +%Y%m%d)
curl -s -X POST "$VL/internal/partition/snapshot/create?partition_prefix=$DAY"; echo
curl -s -X POST "$VL/internal/partition/snapshot/list"; echo
curl -s -X POST "$VL/internal/partition/snapshot/delete_stale?max_age=1s"; echo
```

Expected outcome: a JSON array with one snapshot path for yesterday, the same path in the list, and an empty list after `delete_stale`. Copying the snapshot off the node (the actual backup) is left out on purpose until a backup target exists.

### Cleanup

```sh
kubectl delete namespace logs-lab
```

Tenant 42 data disappears with retention.

## 13. Self-check quizzes

Try to answer before opening each answer.

**Q1.** What is the difference between a stream field and a regular field?

<details><summary>Answer</summary>

Both are stored and searchable. Stream fields (set with `_stream_fields` at ingestion) decide how entries are grouped into streams on disk and can be used in the fast `{...}` stream filter. Regular fields do not affect grouping. See section 4.4.
</details>

**Q2.** Why is `trace_id` a bad stream field but a perfectly good regular field?

<details><summary>Answer</summary>

It changes on almost every entry, so as a stream field it would create a new stream per request, which slows ingestion and queries and costs memory and disk ([high cardinality](https://docs.victoriametrics.com/victorialogs/keyconcepts/#high-cardinality)). As a regular field it is indexed like any other and `trace_id:="..."` is fast.
</details>

**Q3.** What happens if Fluent Bit sends logs to `/insert/jsonline` without `_stream_fields`?

<details><summary>Answer</summary>

Unless entries carry a `_stream` field, everything lands in the single stream `{}`. Logs are still stored and searchable, but compression and stream filtering are lost.
</details>

**Q4.** Many entries have `_msg` equal to `missing _msg field; see https://...`. What happened and how do you fix it?

<details><summary>Answer</summary>

The `_msg_field` list did not match any non-empty field in those entries, so VictoriaLogs used `-defaultMsgValue`. Inspect an affected entry (vmui JSON view), then add the right field name to `_msg_field`, for example `msg,message,log`. Typical cause with Fluent Bit: `Merge_Log On` plus `Keep_Log Off` removed `log` from JSON lines.
</details>

**Q5.** In the Helm chart you set `server.retentionPeriod: 14`. What retention do you get?

<details><summary>Answer</summary>

14 months: without a unit, the duration is counted in months ([flags](https://docs.victoriametrics.com/victorialogs/#list-of-command-line-flags)). Write `14d`.
</details>

**Q6.** You set both `-retention.maxDiskSpaceUsageBytes` and `-retention.maxDiskUsagePercent`. What happens?

<details><summary>Answer</summary>

VictoriaLogs refuses to start; the two are mutually exclusive ([retention by disk space](https://docs.victoriametrics.com/victorialogs/#retention-by-disk-space-usage)).
</details>

**Q7.** The disk cap is 10 GiB. Can the data directory grow beyond 10 GiB?

<details><summary>Answer</summary>

Yes. The check runs periodically, so usage can overshoot between checks, and the last two days are always kept even if they exceed the cap ([limitations](https://docs.victoriametrics.com/victorialogs/#limitations-of-disk-space-usage-based-retention)). Size the volume with headroom.
</details>

**Q8.** Does the filter `error` match the message `Errors detected`? Write one that does.

<details><summary>Answer</summary>

No: word filters are case-sensitive and match whole words, and `Errors` is a different word. `i(error*)` matches (case-insensitive prefix).
</details>

**Q9.** What does `_time:5m error -buggy_app OR foobar` return, and how do you write what was probably meant?

<details><summary>Answer</summary>

`NOT` binds tightest, then `AND`, then `OR`, so it is `(error AND NOT buggy_app) OR foobar`: every `foobar` line is returned. Intended: `_time:5m error -(buggy_app OR foobar)`.
</details>

**Q10.** If `app` is a stream field, which is faster, `{app="nginx"}` or `app:="nginx"`, and why?

<details><summary>Answer</summary>

`{app="nginx"}`. The stream filter finds matching streams in the per-day stream catalog and skips all blocks of other streams; the exact filter has to check the `app` column across blocks ([stream filter](https://docs.victoriametrics.com/victorialogs/logsql/#stream-filter)).
</details>

**Q11.** You want a Grafana time series of errors per namespace. Which query type, and what must the query end with?

<details><summary>Answer</summary>

`Range`, backed by `/select/logsql/stats_query_range`. The query must end with a `stats` pipe, for example `... | stats by (kubernetes.namespace_name) count()`. Grafana supplies the time range and step.
</details>

**Q12.** Why is `kubectl logs --previous` not a substitute for centralized logging?

<details><summary>Answer</summary>

It only shows the most recent terminated container, only from the latest rotated file, and nothing after the pod is evicted or deleted ([Kubernetes logging](https://kubernetes.io/docs/concepts/cluster-administration/logging/)). VictoriaLogs keeps every restart for the whole retention.
</details>

**Q13.** Name the metric that shows ingestion is working and the one that shows entries being rejected (and why).

<details><summary>Answer</summary>

`vl_rows_ingested_total` should keep increasing. `vl_rows_dropped_total` with its `reason` label (`too_small_timestamp`, `too_big_timestamp`, `too_many_fields`, `debug`) explains rejections ([metrics](https://docs.victoriametrics.com/victorialogs/metrics/)).
</details>

**Q14.** Why does adding `kubernetes.host` to the stream fields not increase the number of streams?

<details><summary>Answer</summary>

A pod runs on exactly one node for its whole life, so the node name is constant within each pod's stream. It adds a useful filter without splitting any stream.
</details>

**Q15.** In live tailing, new lines appear a few seconds late. Why?

<details><summary>Answer</summary>

The tail endpoint deliberately delays new logs by `offset` (5 seconds by default) so collectors can deliver late entries ([live tailing](https://docs.victoriametrics.com/victorialogs/querying/#live-tailing)).
</details>

**Q16.** Why is adding `debug=1` to the Fluent Bit output that also carries VictoriaLogs' own pod logs a bad idea?

<details><summary>Answer</summary>

VictoriaLogs prints each debug entry to its stdout, Fluent Bit collects that line and sends it back with `debug=1`, and it is printed again, endlessly. Test with a single `curl` request, or exclude VictoriaLogs' own pod first (section 6.4).
</details>

**Q17.** How do you find which fields or streams use the most disk?

<details><summary>Answer</summary>

Use the `block_stats` pipe aggregated `by (field)` or `by (_stream)`, as in the FAQ queries (section 7.8, recipe 12).
</details>

**Q18.** What is a tenant, and how do you query tenant `(42, 0)` with curl?

<details><summary>Answer</summary>

A tenant is an `(AccountID, ProjectID)` pair that isolates data. Send headers: `curl -H 'AccountID: 42' -H 'ProjectID: 0' .../select/logsql/query -d 'query=*'` ([multitenancy](https://docs.victoriametrics.com/victorialogs/#multitenancy)).
</details>

**Q19.** Where on disk are logs for 20 November 2026 kept, and why does that make retention cheap?

<details><summary>Answer</summary>

In `<storageDataPath>/partitions/20261120/` (UTC day). Retention deletes whole day directories instead of rewriting data ([partitions](https://docs.victoriametrics.com/victorialogs/#partitions-lifecycle)).
</details>

**Q20.** When should you move from single-node to cluster mode?

<details><summary>Answer</summary>

Only when one machine with more CPU, RAM, disk or I/O can no longer carry the load. The docs prefer scaling single-node vertically first, because it is simpler and faster on the same hardware ([cluster](https://docs.victoriametrics.com/victorialogs/cluster/)).
</details>

## 14. Glossary

| Term | Meaning |
|---|---|
| Agent / collector | A program on each node that reads logs and ships them to the store. Here: Fluent Bit. |
| ANSI color codes | Escape sequences that colour terminal output; they break word matching unless stripped (`decolorize_fields`). |
| `AccountID` / `ProjectID` | HTTP headers that select a tenant. |
| Block | A chunk of up to about 2 MiB of rows from one stream inside a part, stored column by column. |
| Bloom filter | A compact structure that answers "is this word possibly in this block?" so blocks can be skipped. |
| Cardinality | The number of distinct values of a field (or of stream field combinations). |
| Churn | New streams replacing old ones, for example after pod restarts or rollouts. |
| CRI | Container Runtime Interface, the API between the kubelet and runtimes such as containerd. |
| CRI log format | `<time> <stdout\|stderr> <F\|P> <text>` lines written under `/var/log/pods`. |
| DaemonSet | A Kubernetes workload that runs one pod per node; the usual shape for log collectors. |
| Datasource (Grafana) | A Grafana connection to a backend; here the VictoriaLogs plugin `victoriametrics-logs-datasource`. |
| `debug=1` | Ingestion parameter that logs entries instead of storing them. |
| Explore | Grafana's ad hoc query view, with log details, context and live mode. |
| Field | A `name=value` pair in a log entry. All fields are indexed. |
| Flattening | Turning nested JSON into dotted field names (`kubernetes.pod_name`). |
| Headless Service | A Kubernetes Service with `clusterIP: None`; its DNS name resolves to the pod IPs directly. |
| Hits | Counts of matching entries per time bucket (the volume histogram). |
| indexdb | The per-day catalog of streams inside a partition. |
| journald | systemd's logging service; stores entries with fields like `MESSAGE`, `PRIORITY`, `_SYSTEMD_UNIT`. |
| JSON lines (ndjson) | One JSON object per line; the format of `/insert/jsonline` and of query results. |
| Live tailing | Following new matching logs as they arrive (`/select/logsql/tail`). |
| logfmt | A flat `key=value key2="value 2"` log format. |
| LogsQL | VictoriaLogs' query language: filters, then pipes. |
| `_msg` | The message field. |
| Part | An immutable file set holding a batch of rows; small parts are merged into bigger ones. |
| Partition | One UTC day of data in its own directory `partitions/YYYYMMDD`. |
| Phrase filter | A quoted sequence of words that must appear together, for example `"connection refused"`. |
| Pipe | A processing step after `\|` in LogsQL (`stats`, `sort`, `extract`, ...). |
| `PRIORITY` | journald's syslog severity, 0 (emergency) to 7 (debug). |
| Retention | How long data is kept; by time (`-retentionPeriod`) and/or disk size. |
| Stream | All entries from one application instance, grouped by the stream fields. |
| Stream fields | The fields named in `_stream_fields` that identify a stream. |
| `_stream` / `_stream_id` | The stream's labels (`{a="b"}`) and its unique ID. |
| Structured logging | Emitting logs as key/value records (JSON, logfmt) instead of free text. |
| Tenant | An isolated data space identified by `(AccountID, ProjectID)`. |
| `_time` | The entry's timestamp. |
| vlagent | VictoriaMetrics' log collector and forwarder. |
| vlinsert / vlselect / vlstorage | The write, read and storage roles of cluster mode. |
| vlogscli | Interactive command-line client for LogsQL. |
| vmui | The web UI built into VictoriaLogs at `/select/vmui/`. |
| Word | A run of letters, digits and underscores; the unit of full-text matching. |

## 15. Further reading

| Link | Why it is worth reading |
|---|---|
| [VictoriaLogs key concepts](https://docs.victoriametrics.com/victorialogs/keyconcepts/) | The data model and stream-field guidance in the authors' words; reread it whenever you change `_stream_fields`. |
| [LogsQL reference](https://docs.victoriametrics.com/victorialogs/logsql/) | Every filter, pipe and stats function with examples; the troubleshooting section at the end is excellent. |
| [LogsQL examples](https://docs.victoriametrics.com/victorialogs/logsql-examples/) | Short recipes for common questions, good for building muscle memory. |
| [Data ingestion](https://docs.victoriametrics.com/victorialogs/data-ingestion/) | All protocols, HTTP parameters and the ingestion troubleshooting checklist. |
| [Querying](https://docs.victoriametrics.com/victorialogs/querying/) | The HTTP API in detail, including live tailing and resource limits. |
| [VictoriaLogs main docs](https://docs.victoriametrics.com/victorialogs/) | Retention, storage, partitions, backups, monitoring and the full flag list. |
| [VictoriaLogs FAQ](https://docs.victoriametrics.com/victorialogs/faq/) | How the engine works, limits, comparisons and disk-usage queries. |
| [Metrics reference](https://docs.victoriametrics.com/victorialogs/metrics/) | What each self-monitoring metric means; needed for dashboards. |
| [Columnar storage internals (blog)](https://victoriametrics.com/blog/victorialogs-internals-columnar-storage-on-disk/) | Explains partitions, parts, blocks and bloom filters; makes performance advice intuitive. |
| [Message, time and stream concepts (blog)](https://victoriametrics.com/blog/victorialogs-concepts-message-time-stream/) | A gentle walkthrough of `_msg`, `_time` and streams with good and bad examples. |
| [VictoriaLogs basics (blog)](https://victoriametrics.com/blog/victorialogs-architecture-basics/) | Visual overview of single-node vs cluster and data flow. |
| [LogQL to LogsQL](https://docs.victoriametrics.com/victorialogs/logql-to-logsql/) | Useful if you know Loki, and a sharp explanation of how the two models differ. |
| [Grafana plugin docs](https://docs.victoriametrics.com/victorialogs/integrations/grafana/) | Query types, panels, ad hoc filters, line limits and provisioning. |
| [vlagent](https://docs.victoriametrics.com/victorialogs/vlagent/) | The alternative collector, and good background on Kubernetes collection and buffering. |
| [Kubernetes logging architecture](https://kubernetes.io/docs/concepts/cluster-administration/logging/) | The official description of where logs live on a node and why cluster-level logging exists. |
| [Fluent Bit Kubernetes filter](https://docs.fluentbit.io/manual/pipeline/filters/kubernetes) and [HTTP output](https://docs.fluentbit.io/manual/pipeline/outputs/http) | The two Fluent Bit pages that decide what VictoriaLogs receives. |
| [Loki: understand labels](https://grafana.com/docs/loki/latest/get-started/labels/) | The Loki view of streams and cardinality; reading it sharpens your stream-field instincts for any system. |
| [VictoriaLogs changelog](https://docs.victoriametrics.com/victorialogs/changelog/) | Read before every upgrade. |

## 16. How this lab uses it

This section describes the **plan**. Nothing here is deployed yet. Anything not yet decided or not yet observable is marked "to be confirmed after deployment".

### 16.1 The design

```mermaid
flowchart TB
  subgraph msi["msi (control plane)"]
    P1["/var/log/pods<br/>(CRI files)"] --> FB1["Fluent Bit pod"]
    J1["journald<br/>kubelite, k8s-dqlite, containerd, kernel"] --> FB1
    VL["VictoriaLogs v1.54.0<br/>StatefulSet + PVC (local-path)"]
    G["Grafana 13.3.1<br/>+ VictoriaLogs plugin"]
  end
  subgraph dell["dell (worker)"]
    P2["/var/log/pods<br/>(CRI files)"] --> FB2["Fluent Bit pod"]
    J2["journald<br/>kubelite, containerd, kernel"] --> FB2
  end
  FB1 -->|"HTTP /insert/jsonline"| VL
  FB2 -->|"HTTP /insert/jsonline"| VL
  G -->|"LogsQL over HTTP"| VL
```

| Item | Plan | Status |
|---|---|---|
| Store | Single-node VictoriaLogs v1.54.0, chart `victoria-logs-single` 0.13.13, pinned to `msi` | Decided |
| Retention | 14 days (`server.retentionPeriod: 14d`) | Decided |
| Disk cap | 10 GiB (`server.retentionDiskSpaceUsage: 10`, rendered as `-retention.maxDiskSpaceUsageBytes=10GiB`) | Decided |
| Collector | Fluent Bit 5.1.3 DaemonSet, chart `fluent/fluent-bit` 0.58.3 | Decided |
| Sources | All pod logs; journald for `snap.microk8s.daemon-kubelite`, `snap.microk8s.daemon-k8s-dqlite`, `snap.microk8s.daemon-containerd`, and kernel messages | Decided |
| Transport | HTTP from Fluent Bit to VictoriaLogs; endpoint `/insert/jsonline` as in section 6.4 | HTTP decided; exact URI to be confirmed |
| UI | Grafana 13.3.1 (chart `grafana-community/grafana` 14.5.0) with `victoriametrics-logs-datasource`, datasource provisioned from git | Decided |
| Alerting | None | Decided |

### 16.2 Suggested stream fields and why

For pod logs:

```text
_stream_fields=kubernetes.namespace_name,kubernetes.pod_name,kubernetes.container_name,kubernetes.host
```

For journald:

```text
_stream_fields=_HOSTNAME,_SYSTEMD_UNIT,_TRANSPORT
```

Reasoning, using the rules from section 4.7:

- **They identify the producer.** A pod log stream is one container in one pod; a journald stream is one unit on one host. That is exactly the docs' definition of a stream as ["a single application instance"](https://docs.victoriametrics.com/victorialogs/keyconcepts/#stream-fields).
- **They are constant for the producer's lifetime.** Namespace, pod, container and node never change for a running container; host and unit never change for a service.
- **They match how this lab will search.** "Show me flux-system", "show me this crashing pod", "what happened on dell", "dqlite logs on msi" all become fast `{...}` stream filters.
- **`_TRANSPORT` exists for the kernel.** Kernel messages have no `_SYSTEMD_UNIT`; with `_TRANSPORT` they get their own `{_HOSTNAME="msi",_TRANSPORT="kernel"}` stream instead of a partial one. VictoriaLogs' journald docs suggest the same field ([journald stream fields](https://docs.victoriametrics.com/victorialogs/data-ingestion/journald/#stream-fields)). For unit logs it adds no streams, because a unit's transport (`stdout` or `journal`) is usually stable; if a unit logs over two transports it simply gets two streams, which is harmless (assumption, to be confirmed).
- **`kubernetes.host` is free.** It never splits a pod's stream (a pod lives on one node) and gives a node filter.

Deliberately left out (all remain searchable as regular fields):

| Field | Why not a stream field |
|---|---|
| `stream` (`stdout`/`stderr`) | Would split many containers into two streams for little benefit; filter with `stream:stderr` instead. |
| `kubernetes.labels.*` | Useful for filtering, but there are many and they add nothing to identity. |
| `kubernetes.docker_id`, `kubernetes.pod_id` | Change on restart or recreation; pure churn. |
| `level`, `PRIORITY` | Describe the event, not the producer. |
| `_PID`, `_BOOT_ID` | Change on service restart or reboot. |
| request IDs, IPs, paths | High cardinality; the classic mistake (section 4.6). |

Expected stream count (estimate, to be confirmed after deployment with `_time:1d | count_uniq(_stream_id)`): one per running container, plus new ones for each restart or rollout that day, plus about seven journald streams (on `msi`: kubelite, k8s-dqlite, containerd, kernel; on `dell`: kubelite, containerd, kernel). For a homelab that should be tens to low hundreds per day, which is small for VictoriaLogs.

### 16.3 Planned configuration sketch

VictoriaLogs values (section 10):

```yaml
server:
  retentionPeriod: 14d
  retentionDiskSpaceUsage: 10
  persistentVolume:
    enabled: true
    size: 15Gi
  nodeSelector:
    kubernetes.io/hostname: msi
  resources:
    requests:
      cpu: 100m
      memory: 256Mi
    limits:
      memory: 1Gi
```

Fluent Bit: the inputs, filter and two outputs from section 6.4. Grafana: the `plugins` and `datasources` values from section 8.4.

### 16.4 To be confirmed after deployment

| Topic | What to confirm | How |
|---|---|---|
| Release name and DNS | The plan assumes release `vl`, giving `vl-victoria-logs-single-server.monitoring.svc:9428`. Any other name changes the Fluent Bit host and Grafana URL. | `kubectl -n monitoring get svc` |
| Volume size vs cap | "Disk capped at 10 GiB" is implemented here as the retention cap. Because the cap is checked periodically, two days are always kept, and 20% should stay free, the PVC should be larger than 10 GiB (15Gi in the sketch). If instead the PVC itself must be 10 GiB, the cap should be lower (for example 8 GiB). This interpretation is open. | Decide; then watch `vl_data_size_bytes` and `vl_free_disk_space_bytes` |
| Storage location | `storageClassName` empty uses the default class (`local-path`), so data sits on `msi`'s disk. | `kubectl get pvc -n monitoring` |
| Resources | 256Mi request / 1Gi limit is a suggestion, not a documented figure. | Lab 13 metrics and `kubectl top` equivalents in Grafana after a week |
| Message field list | Whether `msg,message,log` covers Flux, Envoy Gateway, Calico, CoreDNS, cloudflared, CloudNativePG, VictoriaMetrics and Grafana logs. | `_time:1h "missing _msg field" \| top 10 by (kubernetes.namespace_name, kubernetes.container_name)` |
| Level fields | Which field names and values each workload uses for levels (affects the error filters in section 7.8). | `_time:1h \| field_values level`, and `field_names` per namespace |
| Merge mode | `Merge_Log` at the record root vs `Merge_Log_Key` (section 6.4, step 3). | Open choice |
| Annotations | Keep, turn off in Fluent Bit, or `ignore_fields=kubernetes.annotations*`. | Check sizes with the `block_stats` query (section 7.8) |
| journald units | Exact unit names on each node, whether `dell` runs `snap.microk8s.daemon-k8s-dqlite`, and whether to add `snap.microk8s.daemon-apiserver-proxy` (the worker-node API proxy, [MicroK8s services](https://canonical.com/microk8s/docs/configuring-services)). | `systemctl list-units 'snap.microk8s*'` on each node; Lab 8 |
| Fluent Bit on `msi` | Checked 2026-11-21: neither node has taints, so no toleration is needed today. | `kubectl get nodes -o custom-columns=NAME:.metadata.name,TAINTS:.spec.taints` |
| Duplicates | That Fluent Bit keeps file and journal positions across restarts so lines are not re-sent (see [`fluentbit.md`](fluentbit.md)). | Restart a Fluent Bit pod and look for doubled lines |
| Self-monitoring | Adding VictoriaLogs' `/metrics` as a scrape target in the lab's VictoriaMetrics, and importing dashboard 22084 from git. | See [`victoriametrics.md`](victoriametrics.md) |
| Volume and ratio | Real raw bytes per day and compression ratio, to check the 10 GiB / 14 day plan. | Section 11.1 expressions after 24 hours |
| Exposure | VictoriaLogs has no authentication by default. Plan: reachable only inside the cluster (Grafana, Fluent Bit, port-forward), optionally enforced with the chart's `networkPolicy`. | Open choice |
| Backups | Whether 14-day logs need backups at all (section 11.4). | Open choice |
| Plugin version | Pin `victoriametrics-logs-datasource@0.34.0` (current catalog version) or follow latest; a coming plugin release requires VictoriaLogs v1.54.0 or newer, which the lab meets. | Decide when writing Grafana values |
| Timezone | Partitions and `Z`-suffixed time filters are UTC; times without a zone use the server's local zone (`TZ`, [server-side timezone](https://docs.victoriametrics.com/victorialogs/#server-side-timezone)). | Check one `_time` in vmui against `date -u` |

### 16.5 Day-one checklist

1. Labs 1 to 3: VictoriaLogs healthy, args correct, data arriving, streams look like `{kubernetes...}` and `{_HOSTNAME=...}`, never `{}`.
2. No (or few) `missing _msg field` entries; fix `_msg_field` if needed.
3. `vl_rows_dropped_total` flat; investigate any `too_small_timestamp`.
4. Stream count in the expected range.
5. After 24 hours: bytes per day, compression ratio, disk used. Revisit the 10 GiB / 14 day numbers.
6. Grafana: datasource `Save & test` passes, Explore works, the first dashboard from section 8.4 renders.
