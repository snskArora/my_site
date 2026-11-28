#observability #logging #fluent-bit #log-shipping #journald #victorialogs #kubernetes #homelab
# Fluent Bit: zero to hero

A practical, source-backed learning guide to Fluent Bit as the Kubernetes log collector of this homelab. It starts at "what is a log shipper" and ends with configuring, operating and troubleshooting Fluent Bit on the two-node MicroK8s cluster, shipping to VictoriaLogs. The companion guides are [`victorialogs.md`](victorialogs.md) (the store and its query language) and [`victoriametrics.md`](victoriametrics.md) (metrics, which will scrape Fluent Bit).

## Versions this guide targets

| Component | Version | Notes |
|---|---|---|
| Fluent Bit | 5.1.3 | The `appVersion` of chart 0.58.3 ([Chart.yaml](https://raw.githubusercontent.com/fluent/helm-charts/main/charts/fluent-bit/Chart.yaml)). Released 2026-09-30 ([v5.1.3 announcement](https://fluentbit.io/announcements/v5.1.3/)). Fluent Bit 5.2.0 is already out and marked "Latest" on [GitHub releases](https://github.com/fluent/fluent-bit/releases). |
| Helm chart `fluent/fluent-bit` | 0.58.3 | Values and templates read from the `fluent-bit-0.58.3` tag ([values.yaml](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/values.yaml), [README](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/README.md)). |
| VictoriaLogs | v1.54.0 | Released 2026-11-13 ([changelog](https://docs.victoriametrics.com/victorialogs/changelog/)). |
| Kubernetes | 1.35 | MicroK8s 1.35.6 with containerd 2.1.6. |

How claims are sourced:

- Fluent Bit links point at the versioned 5.1 manual (`docs.fluentbit.io/manual/5.1/...`), because the unversioned manual already describes 5.2. The 5.1 manual also mentions features added in 5.1.4 and 5.1.5. Those are **not** in 5.1.3, and this guide says so wherever it matters.
- Where the docs were silent, I read the Fluent Bit 5.1.3 source code and link the exact file.
- "TBC" means "to be confirmed after deployment". Section 19 lists every claim I could not verify.

## Table of contents

- [1. Why a log shipper exists](#1.%20Why%20a%20log%20shipper%20exists)
- [2. How Kubernetes container logging actually works](#2.%20How%20Kubernetes%20container%20logging%20actually%20works)
- [3. Fluent Bit architecture](#3.%20Fluent%20Bit%20architecture)
- [4. The tail input in depth](#4.%20The%20tail%20input%20in%20depth)
- [5. The Kubernetes filter in depth](#5.%20The%20Kubernetes%20filter%20in%20depth)
- [6. The systemd input in depth](#6.%20The%20systemd%20input%20in%20depth)
- [7. Parsers and multiline](#7.%20Parsers%20and%20multiline)
- [8. The filter toolbox and processors](#8.%20The%20filter%20toolbox%20and%20processors)
- [9. Buffering, backpressure and reliability](#9.%20Buffering,%20backpressure%20and%20reliability)
- [10. Outputs](#10.%20Outputs)
- [11. The fluent-bit Helm chart](#11.%20The%20fluent-bit%20Helm%20chart)
- [12. Monitoring Fluent Bit](#12.%20Monitoring%20Fluent%20Bit)
- [13. Troubleshooting playbook](#13.%20Troubleshooting%20playbook)
- [14. Security](#14.%20Security)
- [15. Hands-on labs](#15.%20Hands-on%20labs)
- [16. Self-check quizzes](#16.%20Self-check%20quizzes)
- [17. Glossary](#17.%20Glossary)
- [18. Further reading](#18.%20Further%20reading)
- [19. What I could not verify](#19.%20What%20I%20could%20not%20verify)
- [20. How this lab uses it](#20.%20How%20this%20lab%20uses%20it)

## 1. Why a log shipper exists

### 1.1 Logs and observability in two paragraphs

A **log** is a timestamped record a program writes about what it is doing: "listening on :8080", "connection refused", a stack trace. Some logs are free text; others are **structured** (for example one JSON object per line) so a machine can pick out fields like `level` or `user`.

**Observability** means being able to answer questions about a running system from the outside, using the signals it emits. The usual three are logs (what happened, in words), metrics (numbers over time) and traces (the path of one request across services). This guide is about getting logs off the machines that produce them and into a place where you can search them.

### 1.2 The problem in Kubernetes

On a Kubernetes node, container logs are just files on local disk, and they are short-lived:

- The kubelet rotates them. ["Only the contents of the latest log file are available through `kubectl logs`"](https://kubernetes.io/docs/concepts/cluster-administration/logging/), so with the default 10 MiB rotation a pod that wrote 40 MiB shows you at most 10 MiB.
- ["If a pod is evicted from the node, all corresponding containers are also evicted, along with their logs"](https://kubernetes.io/docs/concepts/cluster-administration/logging/).
- Kubernetes itself does not store logs: ["Kubernetes does not provide a native storage solution for log data"](https://kubernetes.io/docs/concepts/cluster-administration/logging/).

The Kubernetes docs call the fix **cluster-level logging**: ["logs should have a separate storage and lifecycle independent of nodes, pods, or containers"](https://kubernetes.io/docs/concepts/cluster-administration/logging/). Their recommended shape is a **node-level logging agent**, run ["as a `DaemonSet`"](https://kubernetes.io/docs/concepts/cluster-administration/logging/) (a DaemonSet runs one copy of a pod on every node), which ["doesn't require any changes to the applications running on the node"](https://kubernetes.io/docs/concepts/cluster-administration/logging/). The alternatives are sidecar containers per application, which the same page says can cause ["significant resource consumption"](https://kubernetes.io/docs/concepts/cluster-administration/logging/), or apps pushing logs themselves.

### 1.3 What a log shipper does

A **log shipper** (also called a log collector or log agent) is that node-level agent. Its jobs, in pipeline order:

1. **Discover** sources: new log files as pods start, the system journal.
2. **Read reliably**: remember how far it got in each file (an **offset**), survive file rotation and its own restarts.
3. **Parse**: turn a raw line into fields (time, stream, message, JSON keys).
4. **Enrich**: add context the line does not carry, such as the pod's namespace and labels.
5. **Filter and transform**: drop noise, rename fields, redact secrets.
6. **Buffer**: hold data while the destination is slow or down.
7. **Route and deliver**: send each record to the right destination, retrying on failure.
8. **Report on itself**: metrics and health so you know it is working.

Three roles show up in logging architectures: the **agent** on each node (Fluent Bit here), an optional **aggregator** that receives from many agents and does heavier processing (Fluentd is a classic choice), and the **backend** that stores and queries (VictoriaLogs here). This lab has no aggregator: each Fluent Bit pod sends straight to VictoriaLogs.

### 1.4 Fluentd and Fluent Bit

Both are Fluent projects. The Fluent Bit docs compare them like this ([Fluentd and Fluent Bit](https://docs.fluentbit.io/manual/5.1/about/fluentd-and-fluent-bit)):

| Attribute | Fluentd | Fluent Bit |
|---|---|---|
| Scope | Containers / Servers | Embedded Linux / Containers / Servers |
| Language | C and Ruby | C |
| Memory | Greater than 60 MB | Approximately 450 KB |
| Performance | Medium | High |
| Dependencies | Ruby gem with gem dependencies | Zero dependencies, unless a plugin needs one |
| Plugins | Over 1,000 external plugins | Over 100 built-in plugins |
| License | Apache 2.0 | Apache 2.0 |

The memory figures describe the bare programs. A real Kubernetes DaemonSet pod with metadata caches and buffers uses tens of MiB (my estimate, TBC in Lab 3). The docs add that the two ["can complement each other or be used as standalone solutions"](https://docs.fluentbit.io/manual/5.1/about/fluentd-and-fluent-bit) and that ["cloud providers have switched from Fluentd to Fluent Bit for performance and compatibility"](https://docs.fluentbit.io/manual/5.1/about/fluentd-and-fluent-bit). A common large-scale pattern is Fluent Bit as the agent and Fluentd as the aggregator. For a two-node homelab, an aggregator is unnecessary.

### 1.5 Alternatives, honestly

| Tool | What it is | Strengths | Weaknesses for this lab |
|---|---|---|---|
| **Fluent Bit** | C agent with a plugin pipeline | Tiny footprint, mature Kubernetes and journald support, generic HTTP output that VictoriaLogs documents ([VictoriaLogs Fluent Bit setup](https://docs.victoriametrics.com/victorialogs/data-ingestion/fluentbit/)) | Tag/match routing and buffering need understanding; config format is mid-migration from classic to YAML; frequent releases |
| **Vector** | ["A lightweight, ultra-fast tool for building observability pipelines"](https://vector.dev/), ["Built in Rust"](https://vector.dev/), site owned by Datadog | Its `kubernetes_logs` source enriches from the API and merges partial CRI lines automatically ([kubernetes_logs](https://vector.dev/docs/reference/configuration/sources/kubernetes_logs/)) | Another config language to learn; journald would be a separate source |
| **OpenTelemetry Collector** | Vendor-neutral collector for logs, metrics and traces | Filelog receiver with a `container` parser plus the `k8sattributes` processor ([OTel Kubernetes components](https://opentelemetry.io/docs/platforms/kubernetes/collector/components/)) | Filelog receiver is "beta" for logs and only persists offsets with a storage extension ([filelog README](https://raw.githubusercontent.com/open-telemetry/opentelemetry-collector-contrib/main/receiver/filelogreceiver/README.md)); the OTel docs admit ["Configuring a Filelog Receiver is not trivial"](https://opentelemetry.io/docs/platforms/kubernetes/collector/components/) |
| **Grafana Alloy** | A vendor-neutral distribution of the OpenTelemetry Collector with ["native pipelines for leading telemetry signals, such as Prometheus and OpenTelemetry"](https://grafana.com/docs/alloy/latest/) | `loki.source.kubernetes` reads logs through the Kubernetes API without node filesystem access ([docs](https://grafana.com/docs/alloy/latest/reference/components/loki/loki.source.kubernetes/)); VictoriaLogs accepts its Loki push format ([VictoriaLogs Promtail/Alloy](https://docs.victoriametrics.com/victorialogs/data-ingestion/promtail/)) | Grafana-centric; reading via the API puts log traffic through the API server |
| **Promtail** | Loki's former agent | None for new setups | ["Promtail is end of life (EOL) as of March 2, 2026"](https://grafana.com/docs/loki/latest/send-data/promtail/) |
| **vlagent** | VictoriaLogs' own agent | Collects all pod logs with Kubernetes metadata, per-destination disk buffering, replication to several VictoriaLogs ([vlagent](https://docs.victoriametrics.com/victorialogs/vlagent/)) | Tied to VictoriaLogs; its docs show journald only as an ingestion protocol, not as a journal reader, so node journald would need another path |
| **Fluentd** | Ruby/C log router | 1,000+ plugins, strong as an aggregator | Heavier as a per-node agent (table above) |

### 1.6 Why Fluent Bit here

The lab's decided design needs pod logs and node journald from the same agent, with a well-understood way into VictoriaLogs. Fluent Bit does both in one small DaemonSet, and VictoriaLogs documents the exact output to use. The costs are real and covered later: you must understand tags, buffering and retries (sections 3 and 9), and the default settings are not safe for production as they stand (retries, long lines, annotations).

## 2. How Kubernetes container logging actually works

### 2.1 From a print statement to a file

```mermaid
flowchart LR
    A["App process in a container<br/>writes to stdout and stderr"] --> B["containerd<br/>CRI runtime"]
    B --> C["/var/log/pods/ns_pod_uid/container/0.log<br/>one CRI-format line per write"]
    K["kubelet<br/>rotates at 10Mi, keeps 5 files"] -.->|"rename, then reopen"| C
    S["/var/log/containers/pod_ns_container-id.log<br/>symlink made by kubelet"] --> C
    F["Fluent Bit pod on the same node<br/>tail input"] -->|"reads through"| S
    L["kubectl logs"] -->|"kubelet serves the latest file"| C
```

The container runtime captures whatever the app writes to its standard output (stdout) and standard error (stderr). ["Different container runtimes implement this in different ways; however, the integration with the kubelet is standardized as the CRI logging format"](https://kubernetes.io/docs/concepts/cluster-administration/logging/). CRI (Container Runtime Interface) is the API between the kubelet and runtimes such as containerd. The kubelet decides where files go and when they rotate; ["the runtime writes the container logs to the given location"](https://kubernetes.io/docs/concepts/cluster-administration/logging/).

### 2.2 Where the files live

- **The real files**: ["By default, kubelet directs your container runtime to write logs into directories within `/var/log/pods`"](https://kubernetes.io/docs/concepts/cluster-administration/logging/). On this lab the layout is `/var/log/pods/<namespace>_<pod>_<uid>/<container>/<n>.log`, where `n` is the container instance number (the original design called it `<instance#>`, [CRI logging proposal](https://github.com/kubernetes/design-proposals-archive/blob/main/node/kubelet-cri-logging.md)).
- **The symlinks**: the kubelet also maintains `/var/log/containers`, its "legacy" log directory, with one symlink per container named `<pod>_<namespace>_<container>-<containerID>.log` ([kubelet `legacy.go`](https://raw.githubusercontent.com/kubernetes/kubernetes/release-1.35/pkg/kubelet/kuberuntime/legacy.go)). That name carries the pod, namespace and container, which is why Fluent Bit tails the symlinks and not the real files (section 5.2).
- **MicroK8s detail**: the kubelet's root directory is `/var/snap/microk8s/common/var/lib/kubelet` because MicroK8s is a snap, but pod logs still land in `/var/log/pods` and `/var/log/containers` on this lab, so standard collector configs work unchanged.

### 2.3 The CRI log line format

Each line in a CRI log file looks like this (examples from the [CRI logging proposal](https://github.com/kubernetes/design-proposals-archive/blob/main/node/kubelet-cri-logging.md)):

```text
2016-10-06T00:17:09.669794202Z stdout F The content of the log entry 1
2016-10-06T00:17:09.669794202Z stdout P First line of log entry 2
2016-10-06T00:17:09.669794202Z stdout P Second line of the log entry 2
2016-10-06T00:17:10.113242941Z stderr F Last line of the log entry 2
```

Four space-separated parts:

1. **Timestamp** in RFC 3339 with nanoseconds, added by the runtime when it captured the output.
2. **Stream**: `stdout` or `stderr`.
3. **Tag**: `F` (full) or `P` (partial). ["Partial (`P`) is used when a log entry is split into multiple lines by the runtime"](https://github.com/kubernetes/design-proposals-archive/blob/main/node/kubelet-cri-logging.md) and the entry has not ended yet; `F` marks a complete entry or the last piece of a split one.
4. **Message**: the text the app wrote.

Fluent Bit's built-in `cri` parser uses exactly this shape. In the 5.1.3 source it is the regex `^(?<time>.+?) (?<stream>stdout|stderr) (?<_p>F|P) (?<log>.*)$` with time format `%Y-%m-%dT%H:%M:%S.%L%z` ([`flb_ml_parser_cri.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/src/multiline/flb_ml_parser_cri.c)). So after parsing, a record has the keys `time`, `stream`, `_p` and `log`, and its timestamp is the CRI timestamp (TBC: look at the fields of a real entry in Lab 4).

### 2.4 Partial lines

Runtimes split very long writes into several `P` lines followed by one `F`. A collector that treats every file line as a separate log would chop a long JSON document into broken fragments. Fluent Bit's `cri` multiline mode handles this: it groups lines by `stream` and keeps joining `log` contents until it sees `F` (in the source: `key_group` is `stream`, `key_pattern` is `_p`, match string `F`, [`flb_ml_parser_cri.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/src/multiline/flb_ml_parser_cri.c)). containerd has a configurable maximum line size that triggers splitting; I did not verify its default for containerd 2.1.6.

Note: partial-line joining is not the same as stack-trace joining. A Java stack trace is many complete (`F`) lines that only a human sees as one event. Section 7.4 covers that.

### 2.5 Rotation and what a collector must survive

Kubelet settings and defaults ([KubeletConfiguration](https://kubernetes.io/docs/reference/config-api/kubelet-config.v1beta1/)):

| Setting | Default | This lab |
|---|---|---|
| `containerLogMaxSize` | `10Mi` | `10Mi` |
| `containerLogMaxFiles` | `5` | `5` |
| `containerLogMaxWorkers` | `1` | default |
| `containerLogMonitorInterval` | `10s` | default |

How rotation actually happens, from the kubelet 1.35 source ([`container_log_manager.go`](https://raw.githubusercontent.com/kubernetes/kubernetes/release-1.35/pkg/kubelet/logs/container_log_manager.go)):

1. Every monitor interval, for each running container, the kubelet checks whether the live file is at least `containerLogMaxSize`.
2. If so, it gzips older rotated files (`.gz`), deletes the oldest so that at most `MaxFiles - 2` rotated files remain, then **renames** the live file to `0.log.<YYYYMMDD-hhmmss>` and asks the runtime to **reopen** the original path as a new, empty file.
3. The newest rotated file is deliberately left uncompressed, per the code comment, ["so that container can still write and fluentd can finish reading"](https://raw.githubusercontent.com/kubernetes/kubernetes/release-1.35/pkg/kubelet/logs/container_log_manager.go).

So in steady state each container has: the live file, one uncompressed rotated file, and up to three `.gz` files (with `MaxFiles=5`). Because the check runs every 10 seconds, a very chatty container can overshoot 10 MiB before rotation.

What this means for any collector:

- **Follow the inode, not the name.** After the rename, the old data keeps its inode (the file's identity on disk) under a new name. The collector must finish reading it, then pick up the new file at the old path.
- **Never match rotated names**, or the same data is read twice. Tailing `/var/log/containers/*.log` matches only the symlinks, which always point at the live file.
- **Keep up.** A collector can realistically read the live file and the just-rotated one. Once the kubelet compresses or deletes a file, unread lines in it are gone. A collector paused by backpressure for too long loses data here (section 9).
- **Persist offsets** keyed by inode so a restart neither re-reads nor skips.
- **Notice new files** quickly so short-lived pods are not missed.
- **Reassemble partial lines** (section 2.4).

### 2.6 Node logs: journald

Not everything is a container. ["On Linux nodes that use systemd, the kubelet and container runtime write to journald by default"](https://kubernetes.io/docs/concepts/cluster-administration/logging/). journald is systemd's logging service; it stores binary journal files and you read them with `journalctl`.

On MicroK8s the relevant units are ([MicroK8s services](https://canonical.com/microk8s/docs/configuring-services)):

- `snap.microk8s.daemon-kubelite`: ["runs as subprocesses the scheduler, controller, proxy, kubelet, and apiserver services"](https://canonical.com/microk8s/docs/configuring-services).
- `snap.microk8s.daemon-k8s-dqlite`: the dqlite datastore holding cluster state (on `msi` only in this lab).
- `snap.microk8s.daemon-containerd`: the container runtime.

journald writes to `/var/log/journal/<machine-id>/` and ["log data is stored persistently if `/var/log/journal/` exists during boot"](https://www.freedesktop.org/software/systemd/man/latest/systemd-journald.service.html). On this lab the journal is persistent and about 3 GiB per node, which matters for where Fluent Bit starts reading (section 6.4).

## 3. Fluent Bit architecture

### 3.1 Events

Everything Fluent Bit moves is an **event** (also called a **record**): a timestamp, optional metadata, and a body of key/value pairs. Its wire format is `[[TIMESTAMP, METADATA], MESSAGE]`, the timestamp being seconds since the Unix epoch with a nanosecond fraction ([key concepts](https://docs.fluentbit.io/manual/5.1/concepts/key-concepts)). Internally Fluent Bit ["uses a binary serialization data format called MessagePack"](https://docs.fluentbit.io/manual/5.1/concepts/key-concepts) (msgpack, a compact binary cousin of JSON). That is why `stdout` debug output by default looks like `[1475898721, {"cpu_p"=>0.5, ...}]` rather than JSON.

### 3.2 The pipeline

```mermaid
flowchart LR
    subgraph IN["Inside each input"]
        I["Input plugin<br/>tail, systemd, dummy"] --> P["Parser or multiline parser"]
        P --> IP["Input processors<br/>YAML only"]
    end
    IP --> F["Filters<br/>main thread, tag match"]
    F --> B[("Buffer<br/>chunks in memory or on disk")]
    B --> R{"Router<br/>tag vs match"}
    R --> OP["Output processors"] --> O1["Output: http to VictoriaLogs"]
    R --> O2["Output: stdout"]
```

The stages ([data pipeline](https://docs.fluentbit.io/manual/5.1/concepts/data-pipeline)):

- **Input**: ["Input plugins gather information from different sources"](https://docs.fluentbit.io/manual/5.1/concepts/data-pipeline). Examples: `tail` (files), `systemd` (journald), `dummy` (test data).
- **Parser**: ["Parsers convert unstructured data to structured data"](https://docs.fluentbit.io/manual/5.1/concepts/data-pipeline).
- **Filter**: ["Filters let you alter the collected data before delivering it to a destination"](https://docs.fluentbit.io/manual/5.1/concepts/data-pipeline).
- **Buffer**: memory or disk storage for records awaiting delivery.
- **Router**: sends records ["through filters, and then to one or multiple destinations"](https://docs.fluentbit.io/manual/5.1/concepts/data-pipeline) using tags and match rules.
- **Output**: the destination, such as an HTTP endpoint.
- **Processors**: attached to one input or output rather than global (section 3.7).

### 3.3 Tags and match rules

Every record carries a **tag**, ["an internal string used in a later stage by the Router"](https://docs.fluentbit.io/manual/5.1/concepts/key-concepts). Inputs set it. Filters and outputs have a **match** rule that selects tags ([router](https://docs.fluentbit.io/manual/5.1/data-pipeline/router)):

- `match: kube.*` uses a wildcard; `*` matches anything.
- `match_regex: .*_sensor_[AB]` uses a regular expression instead; if both are set, `match_regex` wins ([pipeline section](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/pipeline-section)).
- A record whose tag matches no output is dropped: ["If data has a `tag` that doesn't match at routing time, the data is deleted"](https://docs.fluentbit.io/manual/5.1/data-pipeline/router).

The `tail` input has a useful trick: a `*` in its tag is replaced by the file path with slashes turned into dots ([tail](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail)). With `tag: kube.*`, the file `/var/log/containers/web-7d9_default_nginx-<64 hex>.log` gets the tag `kube.var.log.containers.web-7d9_default_nginx-<64 hex>.log`. The Kubernetes filter later reads the pod name, namespace and container back out of that tag.

Since 4.2 there is also **conditional routing**: a `routes` block on an input sends each record to outputs based on field values, YAML only ([router](https://docs.fluentbit.io/manual/5.1/data-pipeline/router)). Tag routing is enough for this lab.

### 3.4 Timestamps

Every event has a timestamp, set by the input or by a parser ([key concepts](https://docs.fluentbit.io/manual/5.1/concepts/key-concepts)). In this lab:

- Pod logs: the `cri` parser sets it from the CRI timestamp (section 2.3), the moment containerd captured the line.
- journald: the `systemd` input uses the journal's realtime timestamp via `sd_journal_get_realtime_usec` ([`systemd.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/plugins/in_systemd/systemd.c)), which is `__REALTIME_TIMESTAMP`, the time journald received the entry ([journal fields](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html)).
- Without any parser, `tail` uses the time it read the line, which is wrong after a backlog. That is one reason to always use the `cri` parser.

The HTTP output writes the timestamp into the JSON body under `json_date_key` (default `date`) in the `json_date_format` you choose (section 10.1).

### 3.5 Chunks and the buffer

Records are grouped into **chunks** that average about 2 MB each ([buffering](https://docs.fluentbit.io/manual/5.1/data-pipeline/buffering)). A chunk is "up" when loaded in memory and "down" when it exists only on disk. Buffered data is stored in the internal binary format and is immutable; once delivered, the chunk is removed from memory and disk ([buffering](https://docs.fluentbit.io/manual/5.1/data-pipeline/buffering)). Section 9 is all about this.

### 3.6 The engine, the scheduler and threads

Fluent Bit is event-driven ([multithreading](https://docs.fluentbit.io/manual/5.1/administration/multithreading)):

- A main event loop ["runs in the main Fluent Bit thread"](https://docs.fluentbit.io/manual/5.1/administration/multithreading) and handles timers, flush scheduling and retries.
- Every `flush` interval (default 1 second, [service section](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/service-section)) the engine hands ready chunks to outputs as **flush tasks**.
- Inputs run in the main thread unless `threaded` is on.
- ["filters always run in the main thread"](https://docs.fluentbit.io/manual/5.1/administration/multithreading). An expensive filter (a slow Lua script, a big regex) slows everything.
- Outputs can have **workers**, threads that flush in parallel. The HTTP output defaults to `workers 2` ([http output](https://docs.fluentbit.io/manual/5.1/data-pipeline/outputs/http)).
- The **scheduler** decides when a failed chunk is retried (section 9.4).

### 3.7 Filters versus processors

| | Filters | Processors |
|---|---|---|
| Where defined | Globally, in `pipeline.filters` | Under one input or output, in `processors.logs` |
| Selection | Tag match | None: they see everything their plugin handles |
| Thread | Main thread | ["Processors run in the same thread as their associated input or output plugin"](https://docs.fluentbit.io/manual/5.1/data-pipeline/processors) |
| Config format | Classic and YAML | ["Only YAML configuration files support processors"](https://docs.fluentbit.io/manual/5.1/data-pipeline/processors) |

Processors include `content_modifier`, `labels`, `metrics_selector`, `opentelemetry_envelope`, `sampling` and `sql`, and you can run ["any filter as a processor"](https://docs.fluentbit.io/manual/5.1/data-pipeline/processors/filters). Since 4.0 a processor can carry a `condition` so it only acts on matching records ([conditional processing](https://docs.fluentbit.io/manual/5.1/data-pipeline/processors/conditional-processing)).

### 3.8 YAML versus classic configuration, and what changed in 4.x and 5.x

Fluent Bit has two config formats. **Classic** (`.conf`, sections like `[INPUT]`) is what most blog posts and the Helm chart's defaults still use. **YAML** is the future:

- YAML is ["the standard configuration format as of Fluent Bit v3.2"](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit), and from 3.2 on ["YAML configuration files support all of the settings and features that classic configuration files support"](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml), plus extras such as processors.
- ["Fluent Bit classic mode configuration will be deprecated at the end of 2026"](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/classic-mode). That is weeks away, so this guide uses YAML and shows classic only for comparison.

The same pipeline in both formats:

```yaml
service:
  flush: 1
  log_level: info

pipeline:
  inputs:
    - name: dummy
      tag: demo
      dummy: '{"message": "hello", "level": "info"}'

  outputs:
    - name: stdout
      match: '*'
      format: json_lines
```

```text
[SERVICE]
    Flush      1
    Log_Level  info

[INPUT]
    Name   dummy
    Tag    demo
    Dummy  {"message": "hello", "level": "info"}

[OUTPUT]
    Name    stdout
    Match   *
    Format  json_lines
```

YAML top-level sections ([YAML configuration](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml)): `env`, `includes`, `service`, `pipeline`, `parsers`, `multiline_parsers`, `plugins`, `upstream_servers`, and `extensions` (5.1+). Keys that classic repeats on several lines (for example `Systemd_Filter`) become YAML lists.

Changes in the 4.x and 5.x lines that affect this guide:

| Version | Change | Source |
|---|---|---|
| 4.0 | Conditional processing for processors | [conditional processing](https://docs.fluentbit.io/manual/5.1/data-pipeline/processors/conditional-processing) |
| 4.0.6 | `fluentbit_output_latency_seconds` metric | [monitoring](https://docs.fluentbit.io/manual/5.1/administration/monitoring) |
| 4.2 | Conditional routing; `--dry-run` performs full property validation | [router](https://docs.fluentbit.io/manual/5.1/data-pipeline/router), [configuring](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit) |
| 5.0 | `/api/v2/health` returns JSON with HTTP 200 or 500; shared `http_server.*` settings for HTTP-based inputs; OAuth 2.0 for the HTTP output; `fluentbit_logs` input; `fluentbit_hot_reloaded_times` became a counter | [what's new in v5](https://docs.fluentbit.io/manual/installation/whats-new-in-fluent-bit-v5.0), [upgrade notes](https://docs.fluentbit.io/manual/5.0/installation/upgrade-notes) |
| 5.0 | For emitter-based filters such as `rewrite_tag`, `storage.pause_on_chunks_overlimit` now defaults to on with filesystem storage | [upgrade notes](https://docs.fluentbit.io/manual/5.0/installation/upgrade-notes) |
| 5.0.6 | `${VAR:-default}` in configs | [environment variables](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/environment-variables-section) |
| 5.1 | If the HTTP server cannot bind, Fluent Bit exits at startup; nested maps in YAML `service` and input sections; multi-worker listeners; TLS certificate reload | [monitoring](https://docs.fluentbit.io/manual/5.1/administration/monitoring), [v5.1.0 announcement](https://fluentbit.io/announcements/v5.1.0/) |
| 5.1.3 | In-flight flush requests capped at 4096 on Linux (excess deferred, not dropped); retries deferred this way do not count against `Retry_Limit`; `tls.crl_file`; stricter header validation in the HTTP output | [backpressure](https://docs.fluentbit.io/manual/5.1/administration/backpressure), [scheduling](https://docs.fluentbit.io/manual/5.1/administration/scheduling-and-retries), [TLS](https://docs.fluentbit.io/manual/5.1/administration/transport-security), [v5.1.3 announcement](https://fluentbit.io/announcements/v5.1.3/) |
| 5.1.4 (not in 5.1.3) | `multiline_buffer_limit` also applies to `cri` and `docker`; Kubernetes filter validates names from custom regexes | [multiline parsing](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/multiline-parsing), [kubernetes filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes) |
| 5.1.5 (not in 5.1.3) | `PATCH` in the HTTP output | [http output](https://docs.fluentbit.io/manual/5.1/data-pipeline/outputs/http) |

### 3.9 The service section

Global settings live under `service` ([service section](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/service-section)). The ones you will touch:

| Key | Default | Meaning |
|---|---|---|
| `flush` | `1` | Seconds between flushes to outputs |
| `grace` | `5` | Seconds to wait on shutdown |
| `log_level` | `info` | `off`, `error`, `warn`, `info`, `debug`, `trace` |
| `http_server` / `http_listen` / `http_port` | `off` / `0.0.0.0` / `2020` | Built-in HTTP server for metrics and health |
| `health_check` | `off` | Enables health evaluation (section 12.3) |
| `scheduler.base` / `scheduler.cap` | `5` / `2000` | Retry backoff bounds in seconds |
| `storage.path` | none | Directory for filesystem buffering; required for it |
| `storage.sync` | `normal` | `normal` or `full` |
| `storage.max_chunks_up` | `128` | Chunks kept in memory for filesystem-buffered inputs |
| `storage.backlog.mem_limit` | `5M` | Memory for replaying chunks left from a previous run |
| `storage.metrics` | `off` | Storage metrics on the HTTP server |
| `storage.keep.rejected` | `off` | Keep undeliverable chunks (dead letter queue) |
| `hot_reload` | `on` | Allows configuration reload on SIGHUP |

### 3.10 Environment variables

Any value can reference `${VARIABLE}`; `${HOSTNAME}` is predefined, and since 5.0.6 `${VAR:-default}` supplies a fallback ([environment variables](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/environment-variables-section)). The `env` section defines variables, including ones read from files with an optional `refresh_interval`. Beware: inside a pod, `HOSTNAME` is the pod name, not the node name. Use the Kubernetes downward API (`spec.nodeName`) if you need the node.

### 3.11 Your first pipeline

The quickest way to see Fluent Bit work is the command line, which the docs use throughout: `-i` names an input, `-o` an output, `-p` sets a property, `-m` sets the match ([http output](https://docs.fluentbit.io/manual/5.1/data-pipeline/outputs/http), [lua filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/lua)). Lab 11 runs these inside a throwaway pod:

```shell
fluent-bit -i dummy -p 'dummy={"msg":"hi"}' -o stdout -p format=json_lines -m '*'
```

Expected: one JSON line per second, like `{"date":1763..., "msg":"hi"}`. Change `format` to `msgpack` (the default) to see the Ruby-hash style instead.

## 4. The tail input in depth

All parameters below are from the [tail docs](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail) unless noted.

### 4.1 What tail does

`tail` watches files that match `path`, reads new lines as they are appended, and emits one record per line (or per joined multiline group). It handles rotation and remembers offsets.

### 4.2 Paths, exclusions and tags

| Key | Default | Use |
|---|---|---|
| `path` | none | Glob(s), comma-separated. For Kubernetes: `/var/log/containers/*.log` |
| `exclude_path` | none | Globs to skip, for example Fluent Bit's own container |
| `tag` | none | `kube.*` expands to `kube.<path with dots>` |
| `tag_regex` | none | Build tags from named groups in the filename |
| `path_key` | none | Add the file path as a field (handy for debugging) |
| `key` | `log` | Field name for lines without a parser |

Do not point `path` at `/var/log/pods/*/*/*.log` if you use the Kubernetes filter's defaults: the filter expects the `/var/log/containers` file name in the tag (section 5.2).

### 4.3 The offset database

| Key | Default | Meaning |
|---|---|---|
| `db` | none | SQLite file tracking files and offsets. ["The database file essentially stores `inode=offset` so it should be unique per instance of the plugin"](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail) |
| `db.sync` | `normal` | `extra`, `full`, `normal`, `off` |
| `db.locking` | `false` | Faster, but external `sqlite3` can no longer read the file while Fluent Bit runs |
| `db.journal_mode` | `wal` | WAL is fast but creates `-shm` and `-wal` files and is unsafe on network filesystems |
| `db.compare_filename` | `false` | Match stored state on inode **and** filename, not inode alone |

Without a `db`, every restart decides from scratch where to start (section 4.8), which means either lost or duplicated lines. With one, on a graceful shutdown (SIGTERM) ["Fluent Bit synchronizes file offsets with the database to ensure no data is lost"](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail); after a crash or SIGKILL it ["guarantees at-least-once delivery"](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail), meaning a few lines may be read twice.

In Kubernetes the DB must survive pod restarts, so it goes on a hostPath directory, not in the container filesystem or an `emptyDir`. `db.compare_filename` protects against inode reuse (a deleted file's inode given to a new file); whether it compares the symlink name or the resolved name was not documented, so leave it at the default unless you see wrong offsets.

### 4.4 Discovering files

- `refresh_interval` (default `60` seconds) is how often the glob is re-scanned for new files. A pod that starts and is deleted within that window can be missed entirely, so the lab draft uses `10`.
- `inotify_watcher` (default `true`) uses Linux inotify to learn about appends. With many files, the docs recommend raising `fs.inotify.max_user_watches` and `fs.inotify.max_user_instances`.
- `ignore_older` skips files older than an age like `1d`. Useful to avoid reading ancient files on first deploy.

### 4.5 Rotation handling

["File rotation is properly handled, including `logrotate`'s `copytruncate` mode"](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail). For Kubernetes (rename, not copytruncate), the important knobs are:

- `rotate_wait` (default `5` seconds): how long to keep reading a rotated file for pending data. If Fluent Bit is behind when rotation happens, five seconds may not be enough to drain it; the lab draft raises it to `30` (TBC whether that is needed).
- The docs warn that ["the `Path` patterns can't match the rotated files"](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail); otherwise rotated data is read twice. The `/var/log/containers/*.log` glob is safe.
- `watcher_interval` (default `2s`) is for the watcher ["that monitors symbolic link rotation"](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail).

### 4.6 Memory and long lines

| Key | Default | Meaning |
|---|---|---|
| `buffer_chunk_size` | `32k` | Initial read buffer per file |
| `buffer_max_size` | `32k` | Maximum per-file buffer growth |
| `skip_long_lines` | `false` | Skip a line that does not fit, instead of giving up on the file |
| `truncate_long_lines` | `false` | Truncate such lines instead |
| `mem_buf_limit` | none | Memory cap for this input's buffered data (memory buffering only, section 9) |

The trap: by default a line longer than `buffer_max_size` makes Fluent Bit **stop monitoring that file**. One giant JSON line and that container's logs silently stop. Always set `skip_long_lines: on` (the chart's default config does) or `truncate_long_lines: on`. Remember each file gets its own buffer, so memory grows with the number of containers.

Note that ["The multiline parser isn't affected by the `buffer_max_size` configuration option"](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/multiline-parsing) and `skip_long_lines` is not applied to multiline messages. The `multiline_buffer_limit` guard (default 2MB) only covers `cri` and `docker` from 5.1.4 on; the docs explain that before 5.1.4 only `regex` multiline parsers enforced it ([multiline parsing](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/multiline-parsing)). On 5.1.3, a container that writes an endless stream of `P` fragments can therefore inflate one record in memory. It is rare, but it is a reason to set a memory limit on the pod.

### 4.7 Multiline for containers

```yaml
pipeline:
  inputs:
    - name: tail
      path: /var/log/containers/*.log
      multiline.parser: cri
```

The docs' example is `multiline.parser: docker, cri`, and ["It will use the first parser which has a `start_state` that matches the log"](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail). Docker JSON log files do not exist on a containerd node, so this lab can use `cri` alone. When `multiline.parser` is set, do not also set the legacy `parser`, `parser_firstline`, `multiline` or `docker_mode` options.

### 4.8 Where to start reading

| Key | Default | Applies to |
|---|---|---|
| `read_from_head` | `false` | Files found **at startup** that have no stored offset |
| `read_newly_discovered_files_from_head` | `true` | Files discovered **after** startup |

So on the very first deploy, existing log contents are skipped and only new lines are shipped; new pods are read from their first line. If you want a backfill of what is already on disk (up to about 50 MiB per container in this lab), set `read_from_head: true` for the first run. That is a decision for the lab (section 20).

### 4.9 Baseline for Kubernetes

```yaml
    - name: tail
      alias: pods
      tag: kube.*
      path: /var/log/containers/*.log
      multiline.parser: cri
      db: /var/lib/fluent-bit/tail-pods.db
      db.locking: true
      refresh_interval: 10
      rotate_wait: 30
      skip_long_lines: on
      buffer_max_size: 256k
      storage.type: filesystem
```

`alias` names the plugin instance in metrics instead of `tail.0` ([monitoring](https://docs.fluentbit.io/manual/5.1/administration/monitoring)). `storage.type` is explained in section 9.

## 5. The Kubernetes filter in depth

Defaults below are from the [kubernetes filter docs](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes) and match the 5.1.3 source ([`kubernetes.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/plugins/filter_kubernetes/kubernetes.c)).

### 5.1 What it adds

The filter attaches a `kubernetes` map to each record: `pod_name`, `namespace_name`, `pod_id`, `labels`, `annotations`, `host` (the node), `pod_ip`, `container_name`, `docker_id` (the container ID, despite the name), `container_hash` and `container_image` ([kubernetes filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes)). VictoriaLogs flattens nested keys with dots, so these become fields like `kubernetes.pod_name` and `kubernetes.labels.app` ([key concepts](https://docs.victoriametrics.com/victorialogs/keyconcepts/)).

### 5.2 How it finds the pod

1. The tail tag is `kube.var.log.containers.<file>`. The filter strips `kube_tag_prefix` (default `kube.var.log.containers.`).
2. It matches the rest against a built-in regex. In 5.1.3 that is `(?<pod_name>...)_(?<namespace_name>[^_]+)_(?<container_name>.+)-(?<docker_id>[a-z0-9]{64})\.log$` ([`kube_regex.h`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/plugins/filter_kubernetes/kube_regex.h)), which is exactly the `/var/log/containers` symlink name from section 2.2.
3. It looks up `namespace/pod` in its cache, and on a miss asks the API server (or the kubelet).
4. It merges the metadata into the record.

If your tail tag or path differ, set `kube_tag_prefix` and, if needed, `regex_parser` to a parser that captures at least `namespace_name` and `pod_name`.

### 5.3 Where metadata comes from

| Key | Default | Meaning |
|---|---|---|
| `kube_url` | `https://kubernetes.default.svc:443` | API server |
| `kube_token_file`, `kube_ca_file` | service account paths | Credentials mounted into the pod |
| `use_kubelet` | `Off` | Ask the node's kubelet instead of the API server |
| `kubelet_host` / `kubelet_port` | `127.0.0.1` / `10250` | Kubelet endpoint |
| `buffer_size` | `32k` | Buffer for API responses; `0` is unlimited |

**API server mode** is the default and needs only `get`, `list`, `watch` on pods and namespaces. **Kubelet mode** takes load off the API server on big clusters. It needs `hostNetwork: true` and `dnsPolicy: ClusterFirstWithHostNet` (["Otherwise it can't resolve DNS for kubelet"](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes)) plus `nodes/proxy` permission. In 5.1.3 kubelet mode matches pod names exactly rather than by prefix ([kubernetes filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes)). With two nodes, API server mode is the simpler choice.

`buffer_size` matters: the docs warn that a pod spec larger than `buffer_size` leaves some metadata missing from the logs ([kubernetes filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes)). Pods with many env vars or big annotations hit 32k quickly; the lab draft raises it to `256k` (TBC).

### 5.4 Caching

Metadata is cached by namespace and pod name. `kube_meta_cache_ttl` defaults to `0`, meaning entries never expire by time, so a StatefulSet pod that keeps its name can keep stale labels until it restarts. Set a TTL (for example `60`) if label changes must show up quickly, at the cost of more API calls. `cache_use_docker_id` refreshes on container restart. Namespace metadata has its own TTL, `kube_meta_namespace_cache_ttl` (default 900 seconds).

### 5.5 Labels, annotations and namespace metadata

| Key | Default | Notes |
|---|---|---|
| `labels` | `On` | Pod labels |
| `annotations` | `On` | Pod annotations. Every annotation is copied onto every log line. Large ones (for example `kubectl.kubernetes.io/last-applied-configuration`) waste storage, so the lab draft turns this off (TBC, see [`victorialogs.md`](victorialogs.md) section 16.4 for the alternative of dropping them in VictoriaLogs) |
| `owner_references` | `Off` | Adds `ownerReferences` |
| `namespace_labels` / `namespace_annotations` | `Off` | Adds `kubernetes_namespace` map |
| `namespace_metadata_only` | `Off` | Only namespace data |

### 5.6 Merge_Log and Keep_Log

Many apps log JSON. Without help, the JSON stays a string inside `log`.

- `merge_log` (default `Off`): ["When enabled, check if the `log` field content is a JSON string map. If it's, append the map fields as part of the log structure"](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes).
- `keep_log` (default `On`): when off and `merge_log` on, ["the `log` field is removed from the incoming message once it has been successfully merged"](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes).
- `merge_log_key`: nest the parsed keys under one key instead of the record root.
- Order of attempts: a parser suggested by a pod annotation, else `merge_parser`, else JSON. ["If `log` value processing fails, the value is untouched"](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes).

Example. The app prints `{"level":"error","msg":"reconcile failed"}`. With `merge_log: on, keep_log: off`, the record leaves the filter as:

```json
{"stream": "stderr", "time": "2026-11-20T10:15:02.123456789Z", "level": "error", "msg": "reconcile failed", "kubernetes": {"namespace_name": "flux-system", "pod_name": "...", "container_name": "manager", "host": "msi"}}
```

A plain-text line keeps its `log`. That is why VictoriaLogs must be told to look for the message in several places: `_msg_field=msg,message,log` (section 10.1, and [`victorialogs.md`](victorialogs.md) section 6.4). Merging at the root gives short field names but can collide with existing keys (`stream`, `time`, `kubernetes`); `merge_log_key` avoids collisions at the price of longer names. The lab draft merges at the root (TBC).

### 5.7 Annotations that pods can set

With `k8s-logging.parser: on` and `k8s-logging.exclude: on` (both default `Off`), pod owners can steer Fluent Bit ([kubernetes filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes)):

```yaml
metadata:
  annotations:
    fluentbit.io/parser: logfmt
    fluentbit.io/exclude: "true"
```

- The general form is `fluentbit.io/parser[_stream][-container]`, where `_stream` is `_stdout` or `_stderr` and `-container` targets one container of the pod. The same suffixes work for `exclude`.
- The parser named must exist in Fluent Bit's config (section 7).
- Exclude values must be quoted booleans.
- With `namespace_exclude: on` (present in the 5.1.3 source), a Namespace annotated `fluentbit.io/exclude: "true"` drops all its pods' logs unless a pod opts back in with `"false"`. It needs `get` on namespaces.

### 5.8 RBAC

The docs' ClusterRole grants `get`, `list`, `watch` on `namespaces`, `pods`, `nodes` and `nodes/proxy`, and notes that `nodes/proxy` is needed for requests to the kubelet ([kubernetes filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes)). The Helm chart grants only `namespaces` and `pods` by default and adds `nodes`, `nodes/metrics` and `nodes/proxy` when `rbac.nodeAccess: true` ([clusterrole template](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/templates/clusterrole.yaml)). For API server mode, the chart default is enough.

## 6. The systemd input in depth

### 6.1 What a journal record carries

journald stores many fields per entry ([journal fields](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html)):

| Field | Meaning |
|---|---|
| `MESSAGE` | The human-readable text |
| `PRIORITY` | Syslog severity as a number string, 0 (`emerg`) to 7 (`debug`) |
| `SYSLOG_IDENTIFIER` | Program tag |
| `_PID`, `_UID`, `_GID`, `_COMM`, `_EXE`, `_CMDLINE` | Process that logged |
| `_SYSTEMD_UNIT` | The unit the process belongs to |
| `_HOSTNAME`, `_MACHINE_ID`, `_BOOT_ID` | Where and in which boot |
| `_TRANSPORT` | How it arrived: `audit`, `driver`, `syslog`, `journal`, `stdout`, `kernel` |

Fields with one leading underscore are **trusted**: ["implicitly added by the journal and cannot be altered by client code"](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html). Double-underscore fields like `__REALTIME_TIMESTAMP` and `__CURSOR` are addressing metadata, not stored fields, and cannot be used as match filters.

### 6.2 Parameters

From the [systemd input docs](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/systemd):

| Key | Default | Meaning |
|---|---|---|
| `path` | none | Journal directory. Unset: default local journal |
| `db` | none | SQLite file storing the journal **cursor** (position) |
| `db.sync` | `full` | `extra`, `full`, `normal`, `off` |
| `read_from_tail` | `false` | Start at the end, skipping existing entries |
| `systemd_filter` | none | `FIELD=value` match; repeatable |
| `systemd_filter_type` | `or` | Combine filters with `and` or `or` |
| `max_entries` | `5000` | Entries per round, limits startup bursts |
| `max_fields` | `8000` | Fields per record |
| `strip_underscores` | `false` | `_PID` becomes `PID` |
| `lowercase` | `false` | Lowercase field names |
| `tag` | none | `*` is replaced by the unit name |
| `namespace` | none | Read a journald namespace; exclusive with `path` |

### 6.3 Filters, units and the kernel

In 5.1.3, each `systemd_filter` value is passed to journald's `sd_journal_add_match`, joined with `sd_journal_add_disjunction` (or) or `sd_journal_add_conjunction` (and) depending on `systemd_filter_type` ([`systemd_config.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/plugins/in_systemd/systemd_config.c)). So any journald field match works, not just units. The docs only show `_SYSTEMD_UNIT=...`, but `_TRANSPORT=kernel` is a valid journald match and selects kernel messages:

```yaml
    - name: systemd
      alias: journald
      tag: host.*
      path: /var/log/journal
      db: /var/lib/fluent-bit/systemd.db
      read_from_tail: on
      systemd_filter_type: or
      systemd_filter:
        - _SYSTEMD_UNIT=snap.microk8s.daemon-kubelite.service
        - _SYSTEMD_UNIT=snap.microk8s.daemon-k8s-dqlite.service
        - _SYSTEMD_UNIT=snap.microk8s.daemon-containerd.service
        - _TRANSPORT=kernel
```

Tags: with `tag: host.*`, the `*` becomes `_SYSTEMD_UNIT`, so kubelite entries are tagged `host.snap.microk8s.daemon-kubelite.service`. Kernel messages have no unit, and the docs say the wildcard is then replaced by `unknown` ([systemd input](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/systemd)): `host.unknown`. On `dell` the dqlite match simply matches nothing.

`strip_underscores` and `lowercase` change record field names only, never the filter syntax. This guide keeps the original names (`_HOSTNAME`, `_SYSTEMD_UNIT`) so queries look like `journalctl` and match [`victorialogs.md`](victorialogs.md).

### 6.4 Where it starts, and the cursor

From the 5.1.3 source ([`systemd_config.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/plugins/in_systemd/systemd_config.c)):

1. With `read_from_tail: on` it seeks to the end of the journal (skipping up to 350 entries to work around a systemd quirk); otherwise to the head.
2. Then, if a `db` exists and holds a cursor, it seeks to that cursor and skips the entry already processed. **The stored cursor wins over `read_from_tail`.**

Without `read_from_tail`, a first start reads the whole matching journal; with about 3 GiB of journal per node that is a large backfill. The chart's default config sets `Read_From_Tail On` ([values.yaml](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/values.yaml)), and so does this lab's draft. With a `db` on a hostPath, later restarts resume exactly where they stopped.

### 6.5 Opening the journal inside a container

The source shows two modes ([`systemd_config.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/plugins/in_systemd/systemd_config.c)):

- **`path` unset**: `sd_journal_open(SD_JOURNAL_LOCAL_ONLY)`, which ["makes sure only journal files generated on the local machine will be opened"](https://www.freedesktop.org/software/systemd/man/latest/sd_journal_open.html). "Local" is decided by the machine ID, so the container needs the host's `/etc/machine-id`. That is why the chart mounts it.
- **`path` set**: `sd_journal_open_directory(path, 0)`. In the current systemd source, a directory opened this way also enumerates its machine-ID subdirectories ([`sd-journal.c`](https://raw.githubusercontent.com/systemd/systemd/main/src/libsystemd/sd-journal/sd-journal.c)), so `path: /var/log/journal` reads `/var/log/journal/<machine-id>/*.journal` without needing the machine ID. The image bundles Debian's `libsystemd0` ([Dockerfile](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/dockerfiles/Dockerfile)); I did not check that its version behaves identically to `main`.

Either way, `/var/log/journal` must be mounted (the chart's `/var/log` hostPath covers it) and readable (the container runs as root, section 14). This lab sets `path` explicitly, consistent with [`victorialogs.md`](victorialogs.md), and keeps the machine-id mount; Lab 8 confirms it works.

## 7. Parsers and multiline

### 7.1 Parser types

A parser turns a string into fields. Keys ([configuring parsers](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/configuring-parser)):

| Key | Meaning |
|---|---|
| `name`, `format` | Identifier and type: `json`, `regex`, `ltsv`, `logfmt` |
| `regex` | Ruby-syntax regex with named groups (for `regex`) |
| `time_key`, `time_format` | Field holding the time and its `strptime` format |
| `time_keep` | Keep the original time field (default `false`) |
| `time_offset`, `time_zone`, `time_system_timezone` | For timestamps without a zone |
| `time_strict` | Require exact format (default `true`) |
| `types` | `field:type` pairs: `string`, `integer`, `bool`, `float`, `hex` |
| `decode_field`, `decode_field_as` | Decode JSON or escaped strings inside a field |
| `skip_empty_values` | Default `true` |

**JSON** ([json parser](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/json)):

```yaml
parsers:
  - name: json_time
    format: json
    time_key: time
    time_format: '%Y-%m-%dT%H:%M:%S %z'
```

**logfmt** turns `key1=val1 key2=val2 key3` into fields; a bare key becomes `true` unless `logfmt_no_bare_keys: true` ([logfmt parser](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/logfmt)):

```yaml
parsers:
  - name: logfmt
    format: logfmt
```

**Regex** uses the Onigmo engine in Ruby mode. Group names may only use letters, digits and underscores, and complex backtracking patterns can be slow or even a denial-of-service risk ([regex parser](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/regular-expression)). Test patterns on [Rubular](https://rubular.com/), as the docs suggest. A small example for a line like `2026-11-20 10:15:02 WARN disk almost full`:

```yaml
parsers:
  - name: simple_level
    format: regex
    regex: '^(?<time>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (?<level>[A-Z]+) (?<message>.*)$'
    time_key: time
    time_format: '%Y-%m-%d %H:%M:%S'
    time_zone: UTC
```

### 7.2 Time formats

Time parsing uses `strptime(3)` specifiers. `%L` reads fractional seconds and is valid only right after `%S` or `%s` ([configuring parsers](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/configuring-parser)). If the timestamp has no zone, Fluent Bit cannot guess one: set `time_offset`, `time_zone` (an IANA name, overrides `time_offset`) or `time_system_timezone`. Wrong zones show up as logs shifted by whole hours (section 13).

### 7.3 Where parsers run

- On an input with `parser:` (for plain files that are not CRI).
- Inside the Kubernetes filter via `merge_parser` or the `fluentbit.io/parser` annotation.
- In the **parser filter**, which parses a chosen field ([parser filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/parser)):

```yaml
  filters:
    - name: parser
      match: kube.*
      key_name: log
      parser: logfmt
      reserve_data: on
```

`reserve_data` keeps the other fields of the record; without it, only the parsed fields survive. `preserve_key` keeps the original `log` too.

In YAML, define parsers in a top-level `parsers:` section; classic configs use a separate parsers file referenced by `parsers_file`.

### 7.4 Multiline: stack traces

Built-in multiline parsers: `cri`, `docker`, `go`, `java`, `json`, `python`, `ruby` ([multiline parsing](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/multiline-parsing)). On Kubernetes there are two layers:

1. `cri` in the tail input rejoins `P`/`F` fragments.
2. A language parser joins complete lines that belong to one stack trace. It must run **after** the CRI layer, on the `log` field, so it goes in the **multiline filter**:

```yaml
  filters:
    - name: multiline
      match: kube.*
      multiline.key_content: log
      multiline.parser: java,python,go
      mode: parser
      buffer: on
      flush_ms: 2000
```

Rules from the [multiline filter docs](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/multiline-stacktrace):

- ["the multiline filter should be the first filter"](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/multiline-stacktrace), before the Kubernetes filter, or earlier filters run twice on re-emitted records.
- ["you can not configure multiple multiline filter definitions that match the same tags"](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/multiline-stacktrace); list all parsers in one.
- With `buffer` on, records are held and re-emitted through an internal emitter input once complete or after `flush_ms`; its memory is capped by `emitter_mem_buf_limit` (default `10M`).

A custom parser is a small state machine. The docs' example ([multiline parsing](https://docs.fluentbit.io/manual/5.1/data-pipeline/parsers/multiline-parsing)):

```yaml
multiline_parsers:
  - name: multiline-regex-test
    type: regex
    flush_timeout: 1000
    rules:
      - state: start_state
        regex: '/([a-zA-Z]+ \d+ \d+\:\d+\:\d+)(.*)/'
        next_state: cont
      - state: cont
        regex: '/^\s+at.*/'
        next_state: cont
```

A line matching `start_state` begins a record; following lines matching `cont` are appended; anything else (or `flush_timeout` ms of silence) ends it. The lab plan does not include stack-trace joining yet: add it once a workload actually needs it.

## 8. The filter toolbox and processors

### 8.1 Which tool for which job

| Need | Use | Why |
|---|---|---|
| Drop or keep records by a field value | `grep` | Simple, cheap |
| Add, rename, remove, copy keys, with conditions | `modify` | Many operations, conditional |
| Add static keys, keep only some keys | `record_modifier` | `record`, `remove_key`, `allowlist_key`, `uuid_key` |
| Move keys into or out of a nested map | `nest` | `nest` and `lift` |
| Send some records down a different route | `rewrite_tag` | Re-emits with a new tag |
| Anything custom (redaction with patterns, computed fields) | `lua` | Full scripting, slowest |
| Cap a noisy source | `throttle` | Rate limit |
| Parse a field | `parser` | Section 7.3 |
| Join stack traces | `multiline` | Section 7.4 |
| Assert record shape in tests | `expect` | Section 13.3 |

### 8.2 grep

`regex KEY REGEX` keeps matches; `exclude KEY REGEX` drops matches; nested keys use the record accessor syntax `$kubernetes['labels']['app']` ([grep](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/grep)). Drop kube-probe access-log noise:

```yaml
    - name: grep
      match: kube.*
      exclude: log kube-probe
```

In the default `legacy` mode you may have only one `regex`; with `logical_op: and|or` you can have several, but mixing `regex` and `exclude` then errors.

### 8.3 modify

Rules run in order after all `condition` checks pass ([modify](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/modify)): `set`, `add`, `remove`, `remove_wildcard`, `remove_regex`, `rename`, `hard_rename`, `copy`, `hard_copy`, `move_to_start`, `move_to_end`. Conditions include `key_exists`, `key_does_not_exist`, `key_value_equals`, `key_value_matches` and more.

```yaml
    - name: modify
      match: kube.*
      condition:
        - key_does_not_exist level
      add: level unknown
```

### 8.4 record_modifier

```yaml
    - name: record_modifier
      match: '*'
      record:
        - cluster homelab
      remove_key: _p
```

`record` appends key/value pairs (values can be `${ENV}` references), `remove_key` deletes keys, `allowlist_key` keeps only listed keys ([record_modifier](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/record-modifier)).

### 8.5 nest

`operation: nest` gathers keys matching `wildcard` under `nest_under`; `operation: lift` moves keys out of `nested_under`, optionally with `add_prefix`/`remove_prefix` ([nest](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/nest)). Flatten the Kubernetes map for a backend that dislikes nesting:

```yaml
    - name: nest
      match: kube.*
      operation: lift
      nested_under: kubernetes
      add_prefix: k8s_
```

VictoriaLogs flattens nesting itself, so this lab does not need it.

### 8.6 rewrite_tag

A rule is `KEY REGEX NEW_TAG KEEP` ([rewrite_tag](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/rewrite-tag)). Matching records are re-emitted at the start of the pipeline under the new tag; `KEEP` decides whether the original continues too.

```yaml
    - name: rewrite_tag
      match: kube.*
      rule: $stream ^(stderr)$ stderr.$TAG true
      emitter_name: re_emitted_stderr
```

Warnings: the filter's `match` must not match the new tag, or records loop (Fluent Bit detects and rejects this). The emitter buffers in memory up to `emitter_mem_buf_limit` (default `10M`); use `emitter_storage.type: filesystem` when outputs may push back. Since 5.0, `storage.pause_on_chunks_overlimit` defaults to on for emitter-based filters with filesystem storage ([upgrade notes](https://docs.fluentbit.io/manual/5.0/installation/upgrade-notes)).

### 8.7 lua

The callback is `function(tag, timestamp, record)` returning `code, timestamp, record`, where code `-1` drops, `0` keeps unchanged, `1` replaces timestamp and record, `2` replaces only the record ([lua](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/lua)). A redaction example:

```lua
function redact(tag, timestamp, record)
  local msg = record["log"]
  if type(msg) ~= "string" then
    return 0, timestamp, record
  end
  local cleaned = string.gsub(msg, "(password=)%S+", "%1[REDACTED]")
  record["log"] = cleaned
  return 2, timestamp, record
end
```

```yaml
    - name: lua
      match: kube.*
      script: /fluent-bit/scripts/redact.lua
      call: redact
```

The chart mounts `luaScripts` entries at `/fluent-bit/scripts` ([pod template](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/templates/_pod.tpl)). Lua numbers are doubles, so list integer fields in `type_int_key`; `protected_mode` (default true) stops a script error from crashing Fluent Bit. Lua runs per record in the main thread: keep scripts short.

### 8.8 throttle

```yaml
    - name: throttle
      match: kube.*
      rate: 1000
      window: 300
      interval: 1s
```

Allows about `rate` records per `interval`, averaged over `window` intervals, dropping the excess ([throttle](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/throttle)). The docs do not say whether the limit is per tag or for the whole filter instance; assume the whole instance. Use it as a circuit breaker for a misbehaving app, not as routine policy, because dropped logs are gone.

### 8.9 Processors in practice

The same work can be done by a processor attached to an input, which runs in that input's thread and needs no tag match ([content_modifier](https://docs.fluentbit.io/manual/5.1/data-pipeline/processors/content-modifier)):

```yaml
    - name: tail
      tag: kube.*
      path: /var/log/containers/*.log
      multiline.parser: cri
      processors:
        logs:
          - name: content_modifier
            context: body
            action: delete
            key: _p
```

`content_modifier` actions are `insert`, `upsert`, `delete`, `rename`, `hash`, `extract` and `convert`. Note the Kubernetes filter is designed around tag-based records from tail, so keep it as a regular filter.

## 9. Buffering, backpressure and reliability

### 9.1 Memory versus filesystem buffering

Each input picks a `storage.type` (default `memory`) ([buffering](https://docs.fluentbit.io/manual/5.1/data-pipeline/buffering)):

| Type | Behavior | Trade-off |
|---|---|---|
| `memory` | Chunks only in RAM | Fastest, ["more prone to data loss"](https://docs.fluentbit.io/manual/5.1/data-pipeline/buffering) |
| `filesystem` | Each chunk is memory-mapped to a file, plus an in-memory copy when space allows | Survives restarts and crashes; more I/O |
| `memrb` | Fixed-size ring buffer; when full, ["drops the oldest chunks"](https://docs.fluentbit.io/manual/5.1/data-pipeline/buffering) instead of pausing | Never blocks, loses data under pressure |

Filesystem buffering needs `storage.path` in `service`. Related limits:

- `storage.max_chunks_up` (service, default `128`): how many filesystem chunks may be in memory at once, shared by all filesystem-buffered inputs. At about 2 MB a chunk, 128 chunks is roughly 256 MB of RAM at worst (my estimate from the docs' average). The lab draft uses `32`.
- `storage.pause_on_chunks_overlimit` (input, default `off`): when `max_chunks_up` is reached, `off` keeps writing new chunks to disk only; `on` pauses the input.
- `storage.total_limit_size` (output, no default): caps the disk queue for that output; when full, ["the oldest chunk from its queue will be discarded"](https://docs.fluentbit.io/manual/5.1/data-pipeline/buffering).
- `storage.backlog.mem_limit` (service, default `5M`): memory used to replay chunks left from a previous run.

### 9.2 Backpressure

**Backpressure** is when data comes in faster than it can go out ([backpressure](https://docs.fluentbit.io/manual/5.1/administration/backpressure)).

```mermaid
flowchart TD
    V["VictoriaLogs down or slow"] --> E["http output gets 5xx,<br/>timeouts or connection errors"]
    E --> RT["chunk marked Retry;<br/>scheduler waits, then retries"]
    RT --> Q["chunks pile up"]
    Q --> M{"input storage.type"}
    M -->|"memory"| MP["mem_buf_limit reached:<br/>input paused"]
    M -->|"filesystem"| FS["new chunks go to disk;<br/>max_chunks_up caps RAM"]
    FS --> TL["storage.total_limit_size reached:<br/>oldest chunk discarded"]
    MP --> TP["tail stops reading;<br/>offsets stay where they were"]
    TP --> ROT["kubelet keeps rotating;<br/>unread data compressed, then deleted"]
```

With memory buffering, `mem_buf_limit` is the guard. When it is reached Fluent Bit logs `[warn] [input] <PLUGIN NAME> paused (mem buf overlimit)` and later `[info] [input] <PLUGIN NAME> resume (mem buf overlimit)` ([backpressure](https://docs.fluentbit.io/manual/5.1/administration/backpressure)). It is a soft limit: one write can overshoot it. For `tail`, a pause is not immediate loss, because the data is still in the file and the offset has not moved. Loss happens when the pause lasts longer than kubelet rotation lets the data live (section 2.5). For a container writing 1 MiB/s, that is well under a minute.

With filesystem buffering, Fluent Bit keeps reading files into chunks on disk, so rotation is much less of a threat; the limit becomes the disk budget in `storage.total_limit_size`. Since 5.1.3 the engine also caps in-flight flush requests at 4096 and defers the rest to the next cycle rather than dropping them ([backpressure](https://docs.fluentbit.io/manual/5.1/administration/backpressure)).

### 9.3 Delivery guarantees

Fluent Bit is **at-least-once** at best:

- Tail offsets after a crash may lag, so a few lines are re-read ([tail](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail)).
- If VictoriaLogs stores a batch but the response is lost (timeout), Fluent Bit retries and the batch is stored twice. That is my reasoning from how retries work; VictoriaLogs has no deduplication that I found, as [`victorialogs.md`](victorialogs.md) also notes.
- With memory buffering, records already read into RAM but not yet delivered are lost if the pod is killed (OOM, node crash). Filesystem buffering keeps them.

And it can be **at-most-once** where you configure it to drop: retries exhausted, 4xx responses (section 9.5), `total_limit_size` overflow, `memrb`, `throttle`.

### 9.4 Retries and the scheduler

Per output, `retry_limit` ([scheduling and retries](https://docs.fluentbit.io/manual/5.1/administration/scheduling-and-retries)):

- Default **`1`**. One retry, then the chunk is discarded. This default is a frequent cause of silent loss.
- An integer N: up to N retries.
- `no_limits` or `False`: retry forever (bounded only by buffer limits).
- `no_retries`: never retry.

The wait before retry N is random between `scheduler.base` and `min(base × 2^N, scheduler.cap)`, defaults 5 and 2000 seconds. After a long outage, some chunks may wait up to 2000 seconds (33 minutes) between attempts even though VictoriaLogs is back. For a homelab, `scheduler.cap: 60` makes recovery prompt (TBC).

When retries are exhausted or disabled, the data is discarded by default ([scheduling and retries](https://docs.fluentbit.io/manual/5.1/administration/scheduling-and-retries)); `storage.keep.rejected: on` keeps such chunks in a dead letter queue under `storage.path` (subdirectory `rejected` by default, [service section](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/service-section)).

### 9.5 What the HTTP output treats as success, retry or error

From the 5.1.3 source ([`out_http/http.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/plugins/out_http/http.c)):

| Response | Result |
|---|---|
| 200 to 205 | Success. Logged at **info** level with the status line |
| 4xx except 408 and 429 | **Error**: "chunk will not be retried"; the data is dropped |
| 408, 429, 5xx, other statuses | Retry |
| Connection failure, timeout | Retry |

Two practical consequences:

- A wrong URI or malformed query string that VictoriaLogs rejects with 400 loses data without retries. Test the URI before deploying (Lab 4 and the `debug=1` advice in [`victorialogs.md`](victorialogs.md) section 6.4).
- Every successful flush writes an info line to Fluent Bit's own log, which becomes a pod log Fluent Bit collects and ships: a steady trickle of self-generated lines. Set `log_level: warn` on the HTTP outputs (per-plugin `log_level` is documented in the [pipeline section](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/pipeline-section)), or exclude Fluent Bit's own logs.

### 9.6 What happens when VictoriaLogs is down or slow

Timeline with the lab draft (filesystem buffering, `retry_limit: no_limits`, `scheduler.cap: 60`):

1. Requests fail; chunks are marked for retry with backoff up to 60 s. `fluentbit_output_retries_total` climbs.
2. Inputs keep reading. New chunks land in `/var/lib/fluent-bit/buffer`; at most 32 chunks stay in RAM.
3. If the outage lasts until an output's queue reaches `storage.total_limit_size`, its oldest chunks are discarded. Size the limit for the longest outage you want to survive.
4. After enough failed retries in `hc_period`, `/api/v2/health` turns unhealthy, so the pod goes not-ready (readiness probe) but is not restarted (liveness probe uses `/`).
5. When VictoriaLogs returns, queued chunks drain and readiness recovers. Expect a burst of ingestion.

If VictoriaLogs is merely slow, flush tasks take longer, more chunks are in flight, and the same mechanisms engage more gently. `fluentbit_output_latency_seconds` and `fluentbit_output_backpressure_wait_seconds` show it (section 12).

### 9.7 How not to lose logs or OOM the node

- Use filesystem buffering on a hostPath, with `storage.max_chunks_up` sized for the memory limit and `storage.total_limit_size` per output sized for the disk.
- Set `retry_limit: no_limits` (or a large number) and a modest `scheduler.cap`.
- Set `skip_long_lines` and a sensible `buffer_max_size`.
- Turn off annotations or other large metadata you do not need.
- Give the pod a memory limit, so a bug kills Fluent Bit and not a neighbor; with filesystem buffering a restart loses little.
- Watch `fluentbit_input_ingestion_paused`, `fluentbit_output_retries_failed_total`, `fluentbit_output_dropped_records_total` and the storage metrics.

## 10. Outputs

### 10.1 The http output to VictoriaLogs

VictoriaLogs' JSON lines endpoint `/insert/jsonline` accepts one JSON object per line ([data ingestion](https://docs.victoriametrics.com/victorialogs/data-ingestion/)). VictoriaLogs documents the Fluent Bit side with `format json_lines`, `json_date_format iso8601` and a URI carrying query parameters ([VictoriaLogs Fluent Bit setup](https://docs.victoriametrics.com/victorialogs/data-ingestion/fluentbit/)).

HTTP output keys that matter ([http output](https://docs.fluentbit.io/manual/5.1/data-pipeline/outputs/http)):

| Key | Default | For VictoriaLogs |
|---|---|---|
| `host` / `port` | `127.0.0.1` / `80` | The VictoriaLogs Service and `9428` |
| `uri` | none | `/insert/jsonline?...` with query parameters |
| `format` | `json` | `json_lines`: one record per line |
| `json_date_key` | `date` | Name of the timestamp key |
| `json_date_format` | none | `iso8601` (also `double`, `epoch`, `epoch_ms`, `java_sql_timestamp`) |
| `compress` | none | `gzip`, `snappy` or `zstd` |
| `header` | none | Repeatable; for example `AccountID` and `ProjectID` for tenants |
| `workers` | `2` | Parallel flush threads |
| `http.response_timeout` | `60s` | Wait for a response |
| `log_response_payload` | `true` | Log the response body |
| `http_user` / `http_passwd` | none | Basic auth if VictoriaLogs is put behind a proxy |
| TLS | via `tls.*` keys | [transport security](https://docs.fluentbit.io/manual/5.1/administration/transport-security) |

Common keys that work on any output: `match`, `alias`, `log_level`, `retry_limit`, `storage.total_limit_size`.

VictoriaLogs query parameters ([HTTP parameters](https://docs.victoriametrics.com/victorialogs/data-ingestion/#http-parameters)):

| Parameter | Meaning | Pod logs | journald |
|---|---|---|---|
| `_time_field` | Field(s) with the timestamp; first non-empty wins | `date` | `date` |
| `_msg_field` | Field(s) with the message; ["the first non-empty field from the list is treated as log message"](https://docs.victoriametrics.com/victorialogs/data-ingestion/#http-parameters) | `msg,message,log` | `MESSAGE` |
| `_stream_fields` | Fields that identify a stream | `kubernetes.namespace_name,kubernetes.pod_name,kubernetes.container_name,kubernetes.host` | `_HOSTNAME,_SYSTEMD_UNIT,_TRANSPORT` |
| `ignore_fields` | Fields to drop (`prefix*` allowed) | optional, for example `_p` | |
| `extra_fields` | `name=value` added to every entry | optional | |
| `debug=1` | Log entries instead of storing them | testing only | |

Why these values (in agreement with [`victorialogs.md`](victorialogs.md) sections 6.4 and 16.2, which I checked against the sources):

- **`_msg_field=msg,message,log`**: with `merge_log: on` and `keep_log: off`, JSON lines lose `log` and their message sits in `msg` or `message`; plain-text lines keep `log` (section 5.6). A single `_msg_field=log` would leave every JSON line with VictoriaLogs' `-defaultMsgValue` placeholder.
- **Stream fields**: a VictoriaLogs **stream** is the log of one producer, and stream fields must be constant for its lifetime; ["Never add non-constant fields to streams"](https://docs.victoriametrics.com/victorialogs/keyconcepts/), and high-cardinality values like ["`ip`, `user_id` and `trace_id` must never be associated with log streams"](https://docs.victoriametrics.com/victorialogs/keyconcepts/). Namespace, pod, container and node identify one container instance; host, unit and transport identify one journald producer, with `_TRANSPORT` giving kernel messages (which have no unit) a stream of their own. If an entry lacks one listed field, VictoriaLogs builds the stream from the fields that are present (the stream-fields flowchart in [key concepts](https://docs.victoriametrics.com/victorialogs/keyconcepts/)).
- **Not `stream` (stdout/stderr) as the stream field**: VictoriaLogs' generic example uses `_stream_fields=stream`, which for Kubernetes would put the whole cluster into two streams.
- **`_time_field=date` with `json_date_format: iso8601`**: VictoriaLogs accepts RFC 3339 and Unix timestamps ([data ingestion](https://docs.victoriametrics.com/victorialogs/data-ingestion/)); ISO 8601 is unambiguous. The HTTP output has no documented default format, so set it explicitly.

Compression: VictoriaLogs says `compress gzip` ["usually allows saving network bandwidth and costs by up to 5 times"](https://docs.victoriametrics.com/victorialogs/data-ingestion/fluentbit/). Inside one LAN it trades CPU for bandwidth you probably do not lack. The lab draft enables it (cheap on this volume, TBC).

The outputs, one per source so each has its own stream fields and message field:

```yaml
  outputs:
    - name: http
      alias: vl-pods
      match: kube.*
      host: vl-victoria-logs-single-server.monitoring.svc
      port: 9428
      uri: /insert/jsonline?_stream_fields=kubernetes.namespace_name,kubernetes.pod_name,kubernetes.container_name,kubernetes.host&_msg_field=msg,message,log&_time_field=date
      format: json_lines
      json_date_key: date
      json_date_format: iso8601
      compress: gzip
      retry_limit: no_limits
      storage.total_limit_size: 1G
      log_level: warn

    - name: http
      alias: vl-journal
      match: host.*
      host: vl-victoria-logs-single-server.monitoring.svc
      port: 9428
      uri: /insert/jsonline?_stream_fields=_HOSTNAME,_SYSTEMD_UNIT,_TRANSPORT&_msg_field=MESSAGE&_time_field=date
      format: json_lines
      json_date_key: date
      json_date_format: iso8601
      compress: gzip
      retry_limit: no_limits
      storage.total_limit_size: 512M
      log_level: warn
```

The host assumes a VictoriaLogs Helm release named `vl` in namespace `monitoring`, which gives a headless Service called `vl-victoria-logs-single-server` ([`victorialogs.md`](victorialogs.md) section 10). The release name is not final: TBC after deployment.

### 10.2 The loki output as an alternative

VictoriaLogs also accepts the Loki push API at `/insert/loki/api/v1/push`, where Loki labels become stream fields ([VictoriaLogs Promtail/Loki](https://docs.victoriametrics.com/victorialogs/data-ingestion/promtail/)). Fluent Bit's `loki` output has `host`, `port` (default `3100`), `uri` (default `/loki/api/v1/push`), `labels`, `label_keys`, `remove_keys`, `line_format` (`json` or `key_value`), `auto_kubernetes_labels` and `structured_metadata` ([loki output](https://docs.fluentbit.io/manual/5.1/data-pipeline/outputs/loki)):

```yaml
    - name: loki
      match: kube.*
      host: vl-victoria-logs-single-server.monitoring.svc
      port: 9428
      uri: /insert/loki/api/v1/push
      labels: job=fluent-bit, namespace=$kubernetes['namespace_name'], pod=$kubernetes['pod_name'], container=$kubernetes['container_name']
```

Trade-off: Loki labels map naturally onto streams, and you could later point the same output at a real Loki. But the JSON lines path is the one VictoriaLogs documents for Fluent Bit, maps fields one to one, and keeps the whole record as searchable fields. This lab uses JSON lines. (The loki snippet is a sketch; I did not test the record accessor syntax inside `labels` beyond the docs' `$sub['stream']` example.)

### 10.3 stdout for debugging

`stdout` prints records to Fluent Bit's own log. `format` defaults to `msgpack` and also takes `json`, `json_lines`, `json_stream`; `json_date_format` defaults to `double` ([stdout output](https://docs.fluentbit.io/manual/5.1/data-pipeline/outputs/standard-output)).

```yaml
    - name: stdout
      match: host.*
      format: json_lines
      json_date_format: iso8601
```

**Warning for in-cluster use**: stdout output becomes Fluent Bit's container log, which Fluent Bit's own tail input reads. With `match: kube.*` every printed record is read back, printed again, read back again: an endless, growing loop. Only print a narrow tag (like `host.*`), exclude Fluent Bit's own log file with `exclude_path`, or debug in a separate test pod (Lab 11).

## 11. The fluent-bit Helm chart

### 11.1 Installing

The Fluent Bit docs install from the classic repository ([Kubernetes install](https://docs.fluentbit.io/manual/5.1/installation/downloads/kubernetes)):

```shell
helm repo add fluent https://fluent.github.io/helm-charts
helm upgrade --install fluent-bit fluent/fluent-bit --version 0.58.3 -n monitoring -f values.yaml
```

The chart README also offers a signed OCI chart, `oci://ghcr.io/fluent/helm-charts/fluent-bit` ([README](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/README.md)). In this repo everything is applied by Flux, so in practice the values go into a Flux `HelmRelease` like the existing ones in `infrastructure/controllers/` (location TBC).

### 11.2 What it creates

From the 0.58.3 templates and [values](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/values.yaml):

| Object | Default |
|---|---|
| DaemonSet | `kind: DaemonSet`; image `cr.fluentbit.io/fluent/fluent-bit`, tag = chart `appVersion` (5.1.3) |
| ConfigMap | `fluent-bit.conf` (classic, built from `config.service`, `inputs`, `filters`, `outputs`), `custom_parsers.conf`, plus every `config.extraFiles` entry, mounted at `/fluent-bit/etc/conf` ([configmap template](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/templates/configmap.yaml)) |
| ServiceAccount, ClusterRole, ClusterRoleBinding | `serviceAccount.create: true`, `rbac.create: true`, `nodeAccess: false` |
| Service | `ClusterIP`, port 2020 |
| ServiceMonitor | Off; only rendered if the `monitoring.coreos.com/v1` API exists ([servicemonitor template](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/templates/servicemonitor.yaml)) |
| Probes | liveness `GET /`, readiness `GET /api/v2/health`, both on port `http` |

The **default config is a demo**: it tails containers with `multiline.parser docker, cri`, reads only `kubelet.service` from journald, and ships to an Elasticsearch host named `elasticsearch-master`. You must replace it.

### 11.3 Volumes

Default `daemonSetVolumes` are hostPaths for `/var/log`, `/var/lib/docker/containers` and `/etc/machine-id` (`type: File`). The `/var/log` mount is read-write by default; the other two are read-only ([values](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/values.yaml)). For this lab:

- `/var/log`: needed (pod logs, symlinks and `/var/log/journal`). Make it read-only.
- `/var/lib/docker/containers`: not needed on containerd. Drop it.
- `/etc/machine-id`: keep (section 6.5).
- Add a writable hostPath, for example `/var/lib/fluent-bit` (`type: DirectoryOrCreate`), for the offset DBs and filesystem buffer.

### 11.4 Other values you will use

| Value | Default | Use |
|---|---|---|
| `args` | `--workdir=/fluent-bit/etc`, `--config=/fluent-bit/etc/conf/fluent-bit.conf` | Point at a YAML file instead |
| `config.extraFiles` | `{}` | Add `fluent-bit.yaml` (rendered through `tpl`, so avoid `{{` in it) |
| `luaScripts` | `{}` | Mounted at `/fluent-bit/scripts` |
| `tolerations`, `nodeSelector`, `affinity` | empty | Scheduling |
| `resources` | `{}` | Set requests and a memory limit |
| `priorityClassName` | `""` | For example `system-node-critical` |
| `env`, `envFrom` | empty | Downward API values such as the node name |
| `podAnnotations` | `{}` | For example `fluentbit.io/exclude` on Fluent Bit itself |
| `hotReload.enabled` | `false` | Adds `--enable-hot-reload` and a `configmap-reload` sidecar that POSTs to `/api/v2/reload` ([pod template](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/templates/_pod.tpl)) |
| `updateStrategy` | `{}` | DaemonSet rollout settings |
| `existingConfigMap` | `""` | Bring your own ConfigMap |
| `networkPolicy.enabled` | `false` | Restrict access to port 2020 |

When hot reload is disabled, the chart puts a `checksum/config` annotation on the pod template, so any config change rolls the DaemonSet ([daemonset template](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/templates/daemonset.yaml)). That is simple and predictable; hot reload is optional.

### 11.5 Using YAML config with this chart

The chart only templates classic config, but you can ship a YAML file through `config.extraFiles` and point `args` at it. The classic `fluent-bit.conf` is still rendered into the ConfigMap but unused; blank the classic sections so nobody mistakes it for the live config:

```yaml
args:
  - --workdir=/fluent-bit/etc
  - --config=/fluent-bit/etc/conf/fluent-bit.yaml

config:
  service: ""
  inputs: ""
  filters: ""
  outputs: ""
  customParsers: ""
  extraFiles:
    fluent-bit.yaml: |
      service:
        flush: 1
      pipeline:
        inputs: []
```

[`victorialogs.md`](victorialogs.md) section 6.4 shows the same pipeline in classic snippets inside `config.inputs`/`filters`/`outputs`; both formats work. That sketch concentrates on what VictoriaLogs needs and leaves out the offset DBs, filesystem buffering and retry settings, so treat section 20.3 here as the complete version. This guide prefers YAML because classic is being deprecated and processors are YAML-only.

### 11.6 Running on the control-plane node

A DaemonSet automatically tolerates `not-ready`, `unreachable`, the pressure taints and `unschedulable` ([DaemonSet](https://kubernetes.io/docs/concepts/workloads/controllers/daemonset/)), but not the control-plane taint. The Kubernetes docs' example adds:

```yaml
tolerations:
  - key: node-role.kubernetes.io/control-plane
    operator: Exists
    effect: NoSchedule
```

Checked on 2026-11-21 with `kubectl get nodes -o custom-columns=NAME:.metadata.name,TAINTS:.spec.taints`: neither `msi` nor `dell` has any taint (MicroK8s does not taint its control-plane node by default here). The toleration is harmless to keep, and protects you if a taint is added later.

## 12. Monitoring Fluent Bit

### 12.1 The HTTP server and its endpoints

Enable with `http_server: on` (port `2020`). Endpoints ([monitoring](https://docs.fluentbit.io/manual/5.1/administration/monitoring)):

| Path | Returns |
|---|---|
| `/` | Build information (JSON) |
| `/api/v1/uptime` | Uptime |
| `/api/v1/metrics`, `/api/v1/metrics/prometheus` | Legacy metrics |
| `/api/v2/metrics` | Metrics in cmetrics text |
| `/api/v2/metrics/prometheus` | Metrics in Prometheus text format (**use this**) |
| `/api/v1/storage` | Storage metrics; needs `storage.metrics: on` |
| `/api/v1/health` | Health as a string |
| `/api/v2/health` | Health as JSON; HTTP 200 healthy, 500 unhealthy |
| `/api/v2/reload` | POST/PUT triggers hot reload; GET shows the reload count |

Since 5.1, if the server cannot bind its port, Fluent Bit exits at startup ([monitoring](https://docs.fluentbit.io/manual/5.1/administration/monitoring)).

### 12.2 Key metrics

From the v2 list in the [monitoring docs](https://docs.fluentbit.io/manual/5.1/administration/monitoring). Metric labels use the plugin `name`, which `alias` replaces (for example `name="pods"` instead of `name="tail.0"`).

| Metric | What it tells you |
|---|---|
| `fluentbit_input_records_total`, `fluentbit_input_bytes_total` | Ingestion per input |
| `fluentbit_input_ingestion_paused` | 1 while an input is paused (backpressure) |
| `fluentbit_input_files_opened_total`, `_closed_total`, `_rotated_total` | Tail file activity |
| `fluentbit_input_long_line_skipped_total`, `fluentbit_input_long_line_truncated_total` | Long lines dropped or cut |
| `fluentbit_input_multiline_truncated_total` | Multiline records truncated |
| `fluentbit_output_proc_records_total`, `fluentbit_output_proc_bytes_total` | Successfully delivered |
| `fluentbit_output_retries_total`, `fluentbit_output_retried_records_total` | Retry activity |
| `fluentbit_output_retries_failed_total` | Chunks discarded after retries expired |
| `fluentbit_output_dropped_records_total` | Records dropped (unrecoverable error or expired retries) |
| `fluentbit_output_errors_total` | Unrecoverable chunk failures |
| `fluentbit_output_latency_seconds` | End-to-end chunk latency histogram |
| `fluentbit_output_backpressure_wait_seconds` | Time spent waiting on backpressure |
| `fluentbit_filter_drop_records_total`, `fluentbit_filter_add_records_total` | Records removed or added by filters |
| `fluentbit_input_storage_chunks_up`, `_down`, `fluentbit_input_storage_overlimit` | Per-input buffer state |
| `fluentbit_storage_fs_chunks`, `fluentbit_storage_mem_chunks` | Global buffer state |
| `fluentbit_uptime`, `fluentbit_build_info` | Restarts and version |

Useful queries (MetricsQL, which accepts PromQL):

```text
sum by (name) (rate(fluentbit_input_records_total[5m]))
sum by (name) (rate(fluentbit_output_proc_records_total[5m]))
sum by (name) (increase(fluentbit_output_retries_failed_total[1h])) > 0
sum by (name) (increase(fluentbit_output_dropped_records_total[1h])) > 0
max by (name) (fluentbit_input_ingestion_paused) == 1
sum by (name) (fluentbit_input_storage_chunks_down)
```

A healthy pipeline has input and output rates roughly equal, retries near zero, no failed retries, no drops.

### 12.3 Health checks

`health_check: on` with `hc_errors_count` (default 5), `hc_retry_failure_count` (default 5) and `hc_period` (default 60 s). Errors and retry failures are summed across outputs within the period; above either threshold the endpoint is unhealthy ([monitoring](https://docs.fluentbit.io/manual/5.1/administration/monitoring)). The v2 JSON includes `status`, `errors`, `retries_failed` and the limits.

The chart's readiness probe uses `/api/v2/health`, so "unhealthy" makes the pod not-ready. That only removes it from the metrics Service; it does not restart it (liveness uses `/`). This is the right behavior: restarting would not fix an unreachable VictoriaLogs. Keep `health_check: on` in your YAML; what `/api/v2/health` returns with health checks off was not documented.

### 12.4 Scraping by VictoriaMetrics

The lab's VictoriaMetrics is a single node without an operator, so the chart's `ServiceMonitor` cannot be used. Instead add a scrape job to VictoriaMetrics' `-promscrape.config` file ([how to scrape](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#how-to-scrape-prometheus-exporters-such-as-node-exporter)) using Kubernetes service discovery ([kubernetes_sd_configs](https://docs.victoriametrics.com/victoriametrics/sd_configs/#kubernetes_sd_configs)). The chart labels pods with `app.kubernetes.io/name` and `app.kubernetes.io/instance` ([helpers](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/templates/_helpers.tpl)) and names the container port `http`:

```yaml
scrape_configs:
  - job_name: fluent-bit
    metrics_path: /api/v2/metrics/prometheus
    kubernetes_sd_configs:
      - role: pod
        namespaces:
          names: [monitoring]
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_label_app_kubernetes_io_name]
        regex: fluent-bit
        action: keep
      - source_labels: [__meta_kubernetes_pod_container_port_name]
        regex: http
        action: keep
      - source_labels: [__meta_kubernetes_pod_node_name]
        target_label: node
```

Scraping each pod (not the Service) matters: a Service would load-balance and you would see one random node per scrape. The label-name sanitizing (`app.kubernetes.io/name` becoming `app_kubernetes_io_name`) follows the usual Prometheus convention; confirm the exact meta label in VictoriaMetrics' target page after deployment (TBC, see [`victoriametrics.md`](victoriametrics.md)).

## 13. Troubleshooting playbook

### 13.1 First moves for any problem

1. `kubectl -n monitoring get ds,pods -o wide`: one Running pod per node?
2. `kubectl -n monitoring logs ds/fluent-bit --tail=100` (or each pod): look for `[error]` and `[warn]`.
3. Port-forward and read metrics and health (Lab 3).
4. On the VictoriaLogs side: `vl_rows_ingested_total` rising? Any `vl_rows_dropped_total`? ([data ingestion troubleshooting](https://docs.victoriametrics.com/victorialogs/data-ingestion/#troubleshooting))

### 13.2 Symptoms

| Symptom | Likely causes | Checks and fixes |
|---|---|---|
| **No logs at all** | Wrong host/port/URI; DNS; VictoriaLogs down; output rejected (4xx, dropped without retry); config not loaded | Fluent Bit log lines `HTTP status=` (errors are logged at error level); `fluentbit_output_errors_total`; curl the URI from a test pod; `--dry-run` the config |
| **Logs from some pods missing** | `fluentbit.io/exclude` annotation; `exclude_path`; file stopped being monitored after a long line; pod lived shorter than `refresh_interval`; grep/throttle drops | `skip_long_lines: on`; `fluentbit_input_long_line_skipped_total`; `fluentbit_filter_drop_records_total`; lower `refresh_interval` |
| **Duplicates** | No `db` or DB on non-persistent storage; path matches rotated files; two collectors on one node; crash (at-least-once); retries after timeouts | `db` on hostPath; path `/var/log/containers/*.log`; check for leftover DaemonSets; raise `http.response_timeout` if VictoriaLogs is slow |
| **Missing Kubernetes metadata** | Tag does not start with `kube.var.log.containers.`; RBAC; API unreachable; `buffer_size` too small; pod already deleted when looked up | Logs show `could not get meta for POD`; `kubectl auth can-i list pods --as=system:serviceaccount:monitoring:fluent-bit` should say `yes` ([kubernetes filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes)); raise `buffer_size` |
| **Stale labels** | `kube_meta_cache_ttl: 0` | Set a TTL |
| **Wrong timestamps** | No `cri` parser (read time used); app `time` field merged but `_time_field` points elsewhere; timezone-less app timestamps parsed as UTC; `json_date_format` unset | Use `multiline.parser: cri`; `_time_field=date`; set `time_zone` in custom parsers; `json_date_format: iso8601` |
| **`_msg` shows a placeholder** | JSON apps use another message key; `_msg_field` too narrow | Query for the placeholder (see [`victorialogs.md`](victorialogs.md) section 16.4); extend `_msg_field` |
| **High memory / OOMKilled** | Many files × `buffer_max_size`; `storage.max_chunks_up` too high; annotations; unbounded `cri` multiline on 5.1.3; emitter buffers; Lua | Lower `max_chunks_up`; annotations off; set limits; watch `fluentbit_input_storage_chunks_up` |
| **Backpressure** | VictoriaLogs slow; retries; tiny `mem_buf_limit` | `paused (mem buf overlimit)` messages; `fluentbit_input_ingestion_paused`; filesystem buffering; check VictoriaLogs resources |
| **Pod not ready** | Health check failing because outputs fail | `curl /api/v2/health` shows counts; fix the output, not the probe |
| **No journald records** | Journal not mounted or unreadable; `read_from_tail` with a quiet unit; wrong unit names; stored cursor from another machine | `journalctl -u snap.microk8s.daemon-kubelite -n 5` on the node; check unit names with `systemctl list-units 'snap.microk8s*'`; delete the systemd DB to reset |
| **Fluent Bit floods its own logs** | stdout output matching `kube.*`; info-level success lines from the HTTP output | Section 10.3; `log_level: warn` on outputs |

### 13.3 Debugging techniques

- **Raise verbosity** globally with `log_level: debug` or per plugin with `log_level` on one input/output ([pipeline section](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/pipeline-section)). `trace` is extremely noisy.
- **Print records** with a narrowly matched `stdout` output (section 10.3).
- **Validate config** with `fluent-bit --dry-run -c fluent-bit.yaml`. It prints `configuration test is successful` and exits 0, or exits non-zero with errors; since 4.2 it also rejects unknown properties ([configuring](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit)).
- **Assert structure** with the `expect` filter (`key_exists`, `key_val_eq`, `action: exit`) in a test pipeline ([validating data](https://docs.fluentbit.io/manual/5.1/local-testing/validating-your-data-and-structure)).
- **Feed test data** with the `dummy` input (`dummy`, `rate`, `samples`, [dummy](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/dummy)).
- **Get a shell**: the production image is distroless with ["No shell or package manager"](https://docs.fluentbit.io/manual/5.1/installation/downloads/docker); use the `-debug` tag variant (the docs list tags like `5.1.5-debug`; `5.1.3-debug` should exist by the same pattern, TBC) in a separate pod.
- **Check what VictoriaLogs received**: `curl .../select/logsql/query -d 'query=_time:5m' -d 'limit=5'` ([querying](https://docs.victoriametrics.com/victorialogs/querying/)), or `debug=1` on a single curl request.
- **Inspect the tail DB** (only with `db.locking: false`): `sudo sqlite3 /var/lib/fluent-bit/tail-pods.db 'select * from in_tail_files limit 5;'`. The table name is from memory, not verified (TBC).

## 14. Security

### 14.1 hostPath access

A log agent needs the node's files, and the Kubernetes docs are blunt: ["Using the `hostPath` volume type presents many security risks"](https://kubernetes.io/docs/reference/storage/volume-types/#hostpath). Host access ["can expose privileged system credentials (such as for the kubelet) or privileged APIs (such as the container runtime socket)"](https://kubernetes.io/docs/reference/storage/volume-types/#hostpath). The same page lists the legitimate case: a container that transfers system logs, ["accessing those logs using a read-only mount of `/var/log`"](https://kubernetes.io/docs/reference/storage/volume-types/#hostpath).

So: mount `/var/log` **read-only** (the chart default is read-write), mount `/etc/machine-id` read-only, drop the unused Docker directory, and give write access only to a dedicated `/var/lib/fluent-bit` directory. Note that on Linux ["read-only mounts are not recursively read-only by default"](https://kubernetes.io/docs/concepts/storage/volumes/); nothing writable is normally mounted under `/var/log`, but `recursiveReadOnly: Enabled` exists if you want to be strict. hostPath usage ["is not treated as ephemeral storage usage"](https://kubernetes.io/docs/reference/storage/volume-types/#hostpath), so watch the buffer directory's disk use yourself; `storage.total_limit_size` is your cap.

### 14.2 Privileges

The production image is `gcr.io/distroless/cc-debian13` with no `USER` instruction ([Dockerfile](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/dockerfiles/Dockerfile)), so it runs as root. That is how it reads root-owned container logs and journal files. The chart does not set `privileged`, and Fluent Bit does not need it. Hardening options from the chart's commented `securityContext` (drop all capabilities, `readOnlyRootFilesystem: true`) are plausible because root can read files it owns without extra capabilities and all writes go to the hostPath, but I have not verified them on this lab: TBC.

### 14.3 RBAC and what it exposes

`get`/`list`/`watch` on pods means the service account can read every pod spec in the cluster, including environment variables written in plain text. Treat the Fluent Bit service account as sensitive, keep `rbac.nodeAccess: false` unless you switch to kubelet mode, and do not put secrets in env values (use Secret references).

### 14.4 The HTTP server

Port 2020 serves metrics, health and, when hot reload is active, `POST /api/v2/reload`. The service section lists `hot_reload` with default `on`, described as allowing configuration reload on SIGHUP ([service section](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit/yaml/service-section)); I could not confirm whether that alone exposes the HTTP reload endpoint, so check `GET /api/v2/reload` after deployment (TBC). Anyone who can reach the port can at least read metrics. The chart's `networkPolicy.enabled` can restrict access to VictoriaMetrics.

### 14.5 Annotations as a control

With `k8s-logging.exclude: on`, anyone who can annotate a pod can hide its logs. In a single-owner homelab that is a convenience; in a shared cluster it is an audit gap.

### 14.6 Redacting sensitive data

Best: do not log secrets. Then, in order of preference:

- Drop whole fields: `modify` `remove`, `record_modifier` `remove_key`/`allowlist_key`, or VictoriaLogs `ignore_fields`.
- Hash a field: `content_modifier` with `action: hash` ([content_modifier](https://docs.fluentbit.io/manual/5.1/data-pipeline/processors/content-modifier)).
- Mask patterns inside a message: a `lua` filter (section 8.7).

### 14.7 Transport

Traffic to VictoriaLogs stays inside the cluster over plain HTTP. If that changes, the HTTP output supports `tls`, `tls.verify` (default on), `tls.ca_file`, `tls.vhost` and, since 5.1.3, `tls.crl_file` ([transport security](https://docs.fluentbit.io/manual/5.1/administration/transport-security)).

## 15. Hands-on labs

These assume Fluent Bit is deployed in namespace `monitoring` as in section 20, with release name `fluent-bit` and VictoriaLogs reachable as in section 10.1 (both TBC). Pick one Fluent Bit pod name with `kubectl -n monitoring get pods -l app.kubernetes.io/name=fluent-bit -o wide`.

To query VictoriaLogs from your machine (Service name TBC):

```shell
kubectl -n monitoring port-forward svc/vl-victoria-logs-single-server 9428:9428
```

### Lab 1: Look at raw logs on a node

Goal: see exactly what Fluent Bit reads.

```shell
sudo ls -l /var/log/containers | head -5
sudo ls -l /var/log/pods/kube-system_*/*/
sudo tail -n 3 "$(sudo readlink -f "$(sudo ls /var/log/containers/*.log | head -1)")"
```

Expected: symlinks named `<pod>_<namespace>_<container>-<64 hex>.log` pointing into `/var/log/pods/...`; lines in the CRI format of section 2.3; in busy containers, a `0.log.<date-time>` file and some `.gz` files.

### Lab 2: Is it running everywhere, and is the config what you think?

```shell
kubectl -n monitoring get ds fluent-bit
kubectl -n monitoring get pods -l app.kubernetes.io/name=fluent-bit -o wide
kubectl -n monitoring get configmap fluent-bit -o jsonpath='{.data.fluent-bit\.yaml}'
kubectl -n monitoring logs <pod> | head -40
```

Expected: `DESIRED 2`, `READY 2`, one pod on `msi` and one on `dell`; the YAML you intended; startup lines without `[error]`, including a systemd `seek_cursor=... OK` line on restarts (from the source, [`systemd_config.c`](https://raw.githubusercontent.com/fluent/fluent-bit/v5.1.3/plugins/in_systemd/systemd_config.c)).

### Lab 3: Metrics and health by hand

```shell
kubectl -n monitoring port-forward <pod> 2020:2020
curl -s localhost:2020/ | head
curl -s localhost:2020/api/v2/health
curl -s localhost:2020/api/v2/metrics/prometheus | grep -E 'fluentbit_(input_records|output_proc_records|output_retries|output_dropped)_total'
```

Expected: build info JSON; `{"status":"ok",...}` with HTTP 200; counters with `name="pods"`, `name="journald"`, `name="vl-pods"`, `name="vl-journal"`; input and output record counts growing at similar rates. Also note the pod's memory use (from VictoriaMetrics or `kubectl describe`) to compare with the 450 KB figure of section 1.4.

### Lab 4: Trace one line end to end

```shell
kubectl create namespace flb-lab
kubectl -n flb-lab run echo --image=busybox:1.36 --restart=Never -- sh -c 'echo "flb_lab_token_1 hello"; sleep 3600'
curl -s localhost:9428/select/logsql/query -d 'query=flb_lab_token_1' -d 'limit=5'
```

Expected within a few seconds: one entry with `_msg` `flb_lab_token_1 hello`, `_stream` `{kubernetes.container_name="echo",kubernetes.host="...",kubernetes.namespace_name="flb-lab",kubernetes.pod_name="echo"}`, plus `stream`, `time`, `_p`, `kubernetes.labels.*` and `date` fields (this confirms the record shape claimed in section 2.3). Check `_time` against the CRI timestamp in the node file from Lab 1.

### Lab 5: JSON merge and the message field

```shell
kubectl -n flb-lab run json --image=busybox:1.36 --restart=Never -- sh -c 'echo "{\"level\":\"warn\",\"msg\":\"flb_lab_token_2 json works\"}"; sleep 3600'
curl -s localhost:9428/select/logsql/query -d 'query=flb_lab_token_2' -d 'limit=5'
```

Expected: `level` is its own field, `_msg` is `flb_lab_token_2 json works`, and there is no `log` field (`keep_log: off`). Repeat with `"message"` instead of `"msg"` and confirm `_msg` is still right.

### Lab 6: Steer with annotations

```shell
kubectl -n flb-lab run quiet --image=busybox:1.36 --restart=Never --annotations='fluentbit.io/exclude=true' -- sh -c 'echo flb_lab_token_3; sleep 3600'
kubectl -n flb-lab run kv --image=busybox:1.36 --restart=Never --annotations='fluentbit.io/parser=logfmt' -- sh -c 'echo "user=alice action=login flb=token4"; sleep 3600'
```

Expected: `flb_lab_token_3` never appears in VictoriaLogs; the `kv` entry has fields `user`, `action`, `flb` (requires the `logfmt` parser in the config and `k8s-logging.*` on).

### Lab 7: Partial lines

```shell
kubectl -n flb-lab run long --image=busybox:1.36 --restart=Never -- sh -c 'printf "flb_lab_token_5 "; head -c 40000 /dev/zero | tr "\0" "x"; echo; sleep 3600'
```

Expected: on the node, the file may show several `P` lines and one `F` (depends on containerd's maximum line size, TBC); in VictoriaLogs, exactly one entry containing the token and the full run of `x` characters, unless it exceeded `buffer_max_size` handling or VictoriaLogs' own maximum line size.

### Lab 8: journald and the kernel

```shell
journalctl -u snap.microk8s.daemon-kubelite -n 3 -o json-pretty | head -40
echo "flb_lab_token_6 kernel test" | sudo tee /dev/kmsg
curl -s localhost:9428/select/logsql/query -d 'query=flb_lab_token_6' -d 'limit=5'
curl -s localhost:9428/select/logsql/query -d 'query={_SYSTEMD_UNIT="snap.microk8s.daemon-kubelite.service"}' -d 'limit=3'
```

Expected: the kernel line arrives with `_TRANSPORT` `kernel` and stream `{_HOSTNAME="msi",_TRANSPORT="kernel"}` (or `dell`); kubelite entries arrive with `MESSAGE` as `_msg`. If nothing arrives, check section 6.5.

### Lab 9: Outage drill

Goal: prove the buffer works. Scale VictoriaLogs down (the StatefulSet name follows the release, TBC), generate logs, bring it back.

```shell
kubectl -n monitoring scale statefulset vl-victoria-logs-single-server --replicas=0
kubectl -n flb-lab run burst --image=busybox:1.36 --restart=Never -- sh -c 'for i in $(seq 1 3000); do echo "flb_lab_token_7 $i"; done; sleep 3600'
curl -s localhost:2020/api/v2/metrics/prometheus | grep -E 'retries_total|storage_fs_chunks|dropped'
curl -s localhost:2020/api/v2/health
kubectl -n monitoring scale statefulset vl-victoria-logs-single-server --replicas=1
```

Expected: retries climb, filesystem chunks appear, health turns unhealthy after enough failures; within about `scheduler.cap` seconds of VictoriaLogs returning, the LogsQL query `_time:30m flb_lab_token_7 | stats count() n` ([LogsQL](https://docs.victoriametrics.com/victorialogs/logsql/)) reports 3000, and `fluentbit_output_dropped_records_total` did not move.

### Lab 10: Restart without gaps or duplicates

```shell
kubectl -n flb-lab run counter --image=busybox:1.36 --restart=Never -- sh -c 'i=0; while true; do echo "flb_lab_token_8 $i"; i=$((i+1)); sleep 0.2; done'
kubectl -n monitoring delete pod <fluent-bit pod on the counter's node>
```

Wait a minute, then compare the count of entries with the last number seen:

```text
_time:30m flb_lab_token_8 | stats count() n
```

Expected: the count equals the highest counter value plus one (no gap from the restart, no duplicates thanks to the offset DB on hostPath). A few duplicates would indicate an unclean shutdown; a gap would indicate the DB is not persistent.

### Lab 11: Validate a config before shipping it

Run the debug image with a test config in a throwaway pod (tag TBC):

```shell
kubectl -n flb-lab create configmap flbtest --from-file=fluent-bit.yaml=./my-fluent-bit.yaml
kubectl -n flb-lab run flbtest --image=cr.fluentbit.io/fluent/fluent-bit:5.1.3-debug --restart=Never --overrides='{"spec":{"containers":[{"name":"flbtest","image":"cr.fluentbit.io/fluent/fluent-bit:5.1.3-debug","command":["/fluent-bit/bin/fluent-bit","--dry-run","-c","/cfg/fluent-bit.yaml"],"volumeMounts":[{"name":"cfg","mountPath":"/cfg"}]}],"volumes":[{"name":"cfg","configMap":{"name":"flbtest"}}]}}'
kubectl -n flb-lab logs flbtest
```

Expected: `configuration test is successful`. Put a typo in a property name and run again: an `unknown configuration property` error ([configuring](https://docs.fluentbit.io/manual/5.1/administration/configuring-fluent-bit)). Without `--dry-run`, the same pod with a `dummy` input and `stdout` output is a safe playground for parsers and filters, since its logs are in `flb-lab`, not mixed with the real pipeline (they will still be collected; exclude it with the annotation from Lab 6).

### Lab 12: Cleanup

```shell
kubectl delete namespace flb-lab
```

## 16. Self-check quizzes

<details>
<summary>1. Why can't you rely on <code>kubectl logs</code> for history?</summary>

It only returns the latest log file (at most `containerLogMaxSize`, 10 MiB here), and logs disappear with evicted pods. Rotated files are not served.
</details>

<details>
<summary>2. What do <code>P</code> and <code>F</code> mean in a CRI log line, and which Fluent Bit setting deals with them?</summary>

Partial and full. The runtime splits long writes into `P` pieces ending with an `F`. `multiline.parser: cri` on the tail input rejoins them.
</details>

<details>
<summary>3. Why tail <code>/var/log/containers/*.log</code> and not <code>/var/log/pods/**</code>?</summary>

The symlink names carry pod, namespace and container in the format the Kubernetes filter's default regex expects, and the glob never matches rotated files.
</details>

<details>
<summary>4. Kubelet renamed <code>0.log</code>. What must Fluent Bit do?</summary>

Keep reading the old inode to its end (within `rotate_wait`), then follow the new file at the same path, with offsets tracked per inode in the `db`.
</details>

<details>
<summary>5. What is the default <code>retry_limit</code>, and why does it matter?</summary>

`1`. After one failed retry the chunk is discarded. Set `no_limits` or a high number for VictoriaLogs.
</details>

<details>
<summary>6. VictoriaLogs answers 400 Bad Request. What does the 5.1.3 HTTP output do?</summary>

Treats it as an unrecoverable error: the chunk is not retried and its data is dropped. Only 408, 429, 5xx and connection problems are retried.
</details>

<details>
<summary>7. With <code>merge_log: on</code> and <code>keep_log: off</code>, why is <code>_msg_field=log</code> wrong?</summary>

For JSON lines the `log` key is removed after merging, so the message lives in `msg` or `message`. Use `msg,message,log`.
</details>

<details>
<summary>8. Name two ways memory buffering can lose data that filesystem buffering avoids.</summary>

A pod kill (OOM, node crash) loses chunks held only in RAM; a long pause under `mem_buf_limit` lets kubelet rotate away unread file data.
</details>

<details>
<summary>9. What does <code>storage.total_limit_size</code> do when reached?</summary>

Discards the oldest chunk in that output's queue to make room.
</details>

<details>
<summary>10. Where does a journald record's timestamp come from in Fluent Bit?</summary>

`sd_journal_get_realtime_usec`, the journal's realtime timestamp (`__REALTIME_TIMESTAMP`, when journald received the entry).
</details>

<details>
<summary>11. You set <code>read_from_tail: on</code> but after a restart Fluent Bit resends older entries. How?</summary>

It cannot resend older ones if a cursor is stored: the stored cursor wins over `read_from_tail` and resumes just after the last processed entry. If entries were re-sent, the `db` was probably lost (not on persistent storage).
</details>

<details>
<summary>12. Why are filters slower to scale than processors?</summary>

Filters all run in the main thread; processors run in their input's or output's thread.
</details>

<details>
<summary>13. Why is <code>stream</code> a bad VictoriaLogs stream field for Kubernetes?</summary>

It has two values, so all containers collapse into two streams. Streams should identify one producer: namespace, pod, container, node.
</details>

<details>
<summary>14. Your stdout debug output made Fluent Bit's log explode. Why?</summary>

Its printed records became its own container log, which its tail input read and printed again. Match a narrow tag or exclude its own log file.
</details>

<details>
<summary>15. The readiness probe fails while VictoriaLogs is down. Is that a problem?</summary>

No. Readiness only affects Service endpoints; the liveness probe (`/`) keeps the pod alive, and buffering continues. Restarting would not help.
</details>

<details>
<summary>16. What happens to a container's logs if one line exceeds <code>buffer_max_size</code> and <code>skip_long_lines</code> is off?</summary>

Fluent Bit stops monitoring that file, so the container's later logs are silently lost.
</details>

## 17. Glossary

| Term | Meaning |
|---|---|
| Agent / collector / shipper | Program on each node that reads logs and sends them on |
| Aggregator | Optional central tier receiving from many agents |
| Alias | Custom name for a plugin instance, used in metrics |
| Annotation | Key/value metadata on a Kubernetes object, not used for selection |
| At-least-once | Every record is delivered, possibly more than once |
| Backpressure | Input faster than output; buffers fill |
| Cardinality | Number of distinct values; high cardinality stream fields hurt VictoriaLogs |
| Chunk | Fluent Bit's unit of buffered records, about 2 MB |
| CRI | Container Runtime Interface; also its log line format |
| Cursor | journald's opaque position marker |
| DaemonSet | Kubernetes workload running one pod per node |
| Dead letter queue | Storage for chunks that could not be delivered (`storage.keep.rejected`) |
| Downward API | Kubernetes way to expose pod fields (like node name) to containers |
| Emitter | Internal input used by `rewrite_tag` and buffered `multiline` to re-inject records |
| Enrichment | Adding context (Kubernetes metadata) to records |
| Filter | Global pipeline step selected by tag match |
| Flush | Handing buffered chunks to outputs, every `flush` seconds |
| hostPath | Volume that mounts a node directory into a pod |
| Inode | A file's identity on disk, unchanged by rename |
| journald | systemd's logging service |
| JSON lines | One JSON object per line (ndjson) |
| logfmt | `key=value key2=value2` log format |
| LogsQL | VictoriaLogs' query language |
| Match / match_regex | Rule selecting records by tag |
| MessagePack (msgpack) | Binary JSON-like format Fluent Bit uses internally |
| Multiline parser | Joins several lines into one record |
| Offset DB | SQLite file remembering read positions |
| Output | Destination plugin |
| Parser | Turns a string into fields |
| Processor | Step attached to one input or output, YAML only |
| Record / event | Timestamp, metadata and key/value body |
| Retry_Limit | Max retries per chunk for an output |
| Rotation | Kubelet renaming a full log file and starting a new one |
| Router | Matches tags to outputs |
| Stream (VictoriaLogs) | Logs from one producer, identified by stream fields |
| Tag | Routing label on every record |
| Tail | Input plugin that follows files |
| Worker | Output thread doing flushes in parallel |

## 18. Further reading

- [Fluent Bit 5.1 manual](https://docs.fluentbit.io/manual/5.1/concepts/key-concepts): the official docs for the exact version in this lab; start with key concepts and the data pipeline.
- [Tail input](https://docs.fluentbit.io/manual/5.1/data-pipeline/inputs/tail): every option and the rotation and reliability notes; reread after your first incident.
- [Kubernetes filter](https://docs.fluentbit.io/manual/5.1/data-pipeline/filters/kubernetes): workflow, caching, annotations and troubleshooting in one page.
- [Buffering](https://docs.fluentbit.io/manual/5.1/data-pipeline/buffering) and [backpressure](https://docs.fluentbit.io/manual/5.1/administration/backpressure): the two pages that decide whether you lose data.
- [Scheduling and retries](https://docs.fluentbit.io/manual/5.1/administration/scheduling-and-retries): backoff math and `Retry_Limit` values.
- [Monitoring](https://docs.fluentbit.io/manual/5.1/administration/monitoring): the full metric list and health semantics.
- [Upgrade notes](https://docs.fluentbit.io/manual/5.0/installation/upgrade-notes): read before every minor upgrade; 5.x changed several defaults.
- [VictoriaLogs Fluent Bit setup](https://docs.victoriametrics.com/victorialogs/data-ingestion/fluentbit/): the destination's own instructions, short and exact.
- [VictoriaLogs key concepts](https://docs.victoriametrics.com/victorialogs/keyconcepts/): streams and cardinality, the one thing to get right on the receiving side.
- [Kubernetes logging architecture](https://kubernetes.io/docs/concepts/cluster-administration/logging/): why node agents exist and how rotation is configured.
- [CRI logging proposal](https://github.com/kubernetes/design-proposals-archive/blob/main/node/kubelet-cri-logging.md): the original definition of the log line format.
- [kubelet container log manager source](https://raw.githubusercontent.com/kubernetes/kubernetes/release-1.35/pkg/kubelet/logs/container_log_manager.go): 400 readable lines that show exactly how rotation works.
- [systemd journal fields](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html): what every journald field means.
- [fluent-bit chart values](https://raw.githubusercontent.com/fluent/helm-charts/fluent-bit-0.58.3/charts/fluent-bit/values.yaml): the source of truth for the chart's knobs.
- [`victorialogs.md`](victorialogs.md): the companion guide; its sections 6 and 16 are the other half of this pipeline.

## 19. What I could not verify

- The memory use of a real Fluent Bit DaemonSet pod on this lab (section 1.4): estimate only, measure in Lab 3.
- containerd 2.1.6's default maximum log line size that triggers `P` splitting (sections 2.4, Lab 7).
- That records from `multiline.parser: cri` carry exactly `time`, `stream`, `_p`, `log` keys: inferred from the 5.1.3 parser source, confirm with `stdout` (section 2.3).
- Whether `rotate_wait` still counts down while the tail input is paused, which affects loss risk under backpressure (sections 4.5, 9.2).
- Whether `db.compare_filename` compares the symlink path or the resolved path (section 4.3).
- That Debian trixie's `libsystemd0` in the image enumerates machine-ID subdirectories like systemd `main` does when `path` is set (section 6.5).
- Whether `throttle` limits per tag or per filter instance (section 8.8).
- That `content_modifier` on the tail input sees `_p` after the CRI multiline step (section 8.9).
- The roughly 256 MB worst-case memory for `storage.max_chunks_up: 128` (section 9.1) is my arithmetic from the documented 2 MB average chunk size.
- Duplicate delivery after a lost HTTP response (section 9.3) is reasoning, not documented behavior.
- The `loki` output label syntax with record accessors (section 10.2).
- What `/api/v2/health` returns when `health_check` is off, and whether `hot_reload: on` (the documented default) exposes `/api/v2/reload` without `--enable-hot-reload` (sections 12.3, 14.4).
- VictoriaMetrics' exact meta label name for `app.kubernetes.io/name` (section 12.4).
- That a `5.1.3-debug` image tag exists (section 13.3, Lab 11).
- The tail DB table name `in_tail_files` (section 13.3).
- That dropping all capabilities and a read-only root filesystem work for Fluent Bit here (section 14.2).
- ~~Whether `msi` has a control-plane taint (section 11.6).~~ Checked 2026-11-21: no taints on either node.
- The VictoriaLogs Service and StatefulSet names, which depend on the release name (sections 10.1, 15).

## 20. How this lab uses it

This section describes the **plan**. Nothing here is deployed yet. Items marked TBC are to be confirmed after deployment.

### 20.1 The design

```mermaid
flowchart LR
    subgraph msi["msi (control plane)"]
        P1["/var/log/containers<br/>CRI files"] --> FB1["fluent-bit pod"]
        J1["journald: kubelite, k8s-dqlite,<br/>containerd, kernel"] --> FB1
        VL[("VictoriaLogs v1.54.0<br/>14 days, 10 GiB cap")]
        VM[("VictoriaMetrics")]
    end
    subgraph dell["dell (worker)"]
        P2["/var/log/containers<br/>CRI files"] --> FB2["fluent-bit pod"]
        J2["journald: kubelite,<br/>containerd, kernel"] --> FB2
    end
    FB1 -->|"HTTP /insert/jsonline"| VL
    FB2 -->|"HTTP /insert/jsonline"| VL
    VM -.->|"scrape :2020/api/v2/metrics/prometheus"| FB1
    VM -.->|"scrape"| FB2
```

| Item | Plan | Status |
|---|---|---|
| Collector | Fluent Bit 5.1.3, chart `fluent/fluent-bit` 0.58.3, DaemonSet in `monitoring` on both nodes | Decided |
| Pod logs | `tail` on `/var/log/containers/*.log` with `multiline.parser: cri`, Kubernetes filter (API server mode, `merge_log` on, `keep_log` off) | Decided (filter details TBC) |
| Node logs | `systemd` input for `snap.microk8s.daemon-kubelite`, `snap.microk8s.daemon-k8s-dqlite` (msi only), `snap.microk8s.daemon-containerd`, and `_TRANSPORT=kernel` | Decided |
| Destination | Single-node VictoriaLogs on `msi`, `http` output to `/insert/jsonline` | Decided |
| Stream fields | Pods: `kubernetes.namespace_name,kubernetes.pod_name,kubernetes.container_name,kubernetes.host`; journald: `_HOSTNAME,_SYSTEMD_UNIT,_TRANSPORT` | Proposed, same as [`victorialogs.md`](victorialogs.md) |
| Message field | Pods: `msg,message,log`; journald: `MESSAGE` | Proposed; coverage TBC |
| Time field | `date`, ISO 8601 | Proposed |
| Retention | 14 days, 10 GiB cap (on the VictoriaLogs side) | Decided |
| Self-monitoring | VictoriaMetrics scrapes `/api/v2/metrics/prometheus` on each pod | Decided; scrape config TBC |
| Config format | YAML file via `config.extraFiles` | Proposed |

### 20.2 What each choice protects against

- **Offset DBs on hostPath** (tail and systemd): no duplicates or gaps across pod restarts (Lab 10).
- **Filesystem buffering with `total_limit_size`**: VictoriaLogs restarts and upgrades do not lose logs; disk use stays bounded.
- **`retry_limit: no_limits` and `scheduler.cap: 60`**: no silent discard after one retry; quick catch-up after outages.
- **`skip_long_lines`**: one huge line cannot stop a container's logs.
- **`annotations: off`**: no copy of every annotation on every line.
- **`read_from_tail: on`** for journald: no 3 GiB backfill on first start.
- **`log_level: warn` on outputs**: no info line per flush feeding back into the pipeline.
- **Read-only `/var/log`**: the agent cannot modify what it collects.

### 20.3 Draft Helm values

Not deployed. Every value marked TBC needs checking against the live cluster.

```yaml
kind: DaemonSet

image:
  repository: cr.fluentbit.io/fluent/fluent-bit
  tag: "5.1.3"

serviceAccount:
  create: true

rbac:
  create: true
  nodeAccess: false

tolerations:
  - key: node-role.kubernetes.io/control-plane
    operator: Exists
    effect: NoSchedule

priorityClassName: system-node-critical # TBC

resources: # TBC after a week of metrics
  requests:
    cpu: 50m
    memory: 64Mi
  limits:
    memory: 256Mi

args:
  - --workdir=/fluent-bit/etc
  - --config=/fluent-bit/etc/conf/fluent-bit.yaml

daemonSetVolumes:
  - name: varlog
    hostPath:
      path: /var/log
  - name: etcmachineid
    hostPath:
      path: /etc/machine-id
      type: File
  - name: state
    hostPath:
      path: /var/lib/fluent-bit
      type: DirectoryOrCreate

daemonSetVolumeMounts:
  - name: varlog
    mountPath: /var/log
    readOnly: true
  - name: etcmachineid
    mountPath: /etc/machine-id
    readOnly: true
  - name: state
    mountPath: /var/lib/fluent-bit

config:
  service: ""
  inputs: ""
  filters: ""
  outputs: ""
  customParsers: ""
  extraFiles:
    fluent-bit.yaml: |
      service:
        flush: 1
        log_level: info
        http_server: on
        http_listen: 0.0.0.0
        http_port: 2020
        health_check: on
        scheduler.cap: 60
        storage.path: /var/lib/fluent-bit/buffer
        storage.sync: normal
        storage.max_chunks_up: 32
        storage.metrics: on

      parsers:
        - name: logfmt
          format: logfmt
        - name: json
          format: json

      pipeline:
        inputs:
          - name: tail
            alias: pods
            tag: kube.*
            path: /var/log/containers/*.log
            multiline.parser: cri
            db: /var/lib/fluent-bit/tail-pods.db
            db.locking: true
            refresh_interval: 10
            rotate_wait: 30
            skip_long_lines: on
            buffer_max_size: 256k
            storage.type: filesystem

          - name: systemd
            alias: journald
            tag: host.*
            path: /var/log/journal
            db: /var/lib/fluent-bit/systemd.db
            read_from_tail: on
            systemd_filter_type: or
            systemd_filter:
              - _SYSTEMD_UNIT=snap.microk8s.daemon-kubelite.service
              - _SYSTEMD_UNIT=snap.microk8s.daemon-k8s-dqlite.service
              - _SYSTEMD_UNIT=snap.microk8s.daemon-containerd.service
              - _TRANSPORT=kernel
            storage.type: filesystem

        filters:
          - name: kubernetes
            match: kube.*
            merge_log: on
            keep_log: off
            k8s-logging.parser: on
            k8s-logging.exclude: on
            labels: on
            annotations: off
            buffer_size: 256k

        outputs:
          - name: http
            alias: vl-pods
            match: kube.*
            host: vl-victoria-logs-single-server.monitoring.svc
            port: 9428
            uri: /insert/jsonline?_stream_fields=kubernetes.namespace_name,kubernetes.pod_name,kubernetes.container_name,kubernetes.host&_msg_field=msg,message,log&_time_field=date
            format: json_lines
            json_date_key: date
            json_date_format: iso8601
            compress: gzip
            retry_limit: no_limits
            storage.total_limit_size: 1G
            log_level: warn

          - name: http
            alias: vl-journal
            match: host.*
            host: vl-victoria-logs-single-server.monitoring.svc
            port: 9428
            uri: /insert/jsonline?_stream_fields=_HOSTNAME,_SYSTEMD_UNIT,_TRANSPORT&_msg_field=MESSAGE&_time_field=date
            format: json_lines
            json_date_key: date
            json_date_format: iso8601
            compress: gzip
            retry_limit: no_limits
            storage.total_limit_size: 512M
            log_level: warn
```

Notes on the draft:

- It renders cleanly with `helm template` against chart 0.58.3 (checked while writing this guide): a DaemonSet with service account `fluent-bit`, image `cr.fluentbit.io/fluent/fluent-bit:5.1.3`, the three hostPath volumes, the toleration, and the YAML file in the ConfigMap. That proves the values are well-formed, not that the pipeline works; the labs do that. The chart also renders a `helm test` pod (`testFramework.enabled: true` by default) that only runs on `helm test`.
- The `host` assumes VictoriaLogs release `vl` in `monitoring` (headless Service `vl-victoria-logs-single-server`). TBC once the release name is final; if the short `.svc` name does not resolve from Fluent Bit's resolver, use the full `...monitoring.svc.cluster.local` (TBC).
- The buffer budget is 1G + 512M of disk per node, and `max_chunks_up: 32` (roughly 64 MB of chunk memory by the 2 MB average). Both are guesses to revisit after measuring real volume. VictoriaLogs' disk cap is separate (see [`victorialogs.md`](victorialogs.md) section 16).
- The VictoriaMetrics scrape job is in section 12.4.
- In git, this becomes a Flux `HelmRelease` plus `HelmRepository` for `https://fluent.github.io/helm-charts`, following the pattern of `infrastructure/controllers/envoy-gateway.yaml`. Exact location TBC.

### 20.4 Open decisions (to be confirmed after deployment or decided before it)

| Topic | Options | Note |
|---|---|---|
| Backfill on first deploy | `read_from_head: false` (default, only new lines) or `true` once (ship up to ~50 MiB per container already on disk) | One-time choice |
| Merge mode | Root (`merge_log` only) or nested (`merge_log_key`) | Root gives short names, nested avoids collisions ([`victorialogs.md`](victorialogs.md) 6.4) |
| Annotations | Off in Fluent Bit (draft) or kept and dropped with VictoriaLogs `ignore_fields=kubernetes.annotations*` | |
| Fluent Bit's own logs | Collect (draft, with outputs at `warn`) or exclude with a `fluentbit.io/exclude: "true"` pod annotation | Collecting keeps its errors searchable |
| `_p` field | Keep, drop with `ignore_fields=_p` in the URI, or a `content_modifier` processor | Cosmetic |
| Compression | `gzip` (draft) or none | CPU vs bandwidth on a LAN |
| Stack-trace joining | Add the multiline filter when a workload needs it | Section 7.4 |
| apiserver-proxy unit on `dell` | Add `snap.microk8s.daemon-apiserver-proxy` to the journald filters or not | Check with `systemctl list-units 'snap.microk8s*'` |
| Security context | Drop capabilities and read-only root filesystem, if they work | Section 14.2 |
| Hot reload | Off (draft, config changes roll the DaemonSet) or on with the sidecar | Section 11.4 |

### 20.5 Day-one checklist

1. Labs 2 and 3: both pods running and healthy, metrics show records flowing on all four plugins.
2. Lab 4 and 5: a test line arrives with the right `_stream`, `_msg` and `_time`.
3. Lab 8: kubelite and kernel entries arrive from both nodes.
4. Lab 10: a Fluent Bit restart causes no gap and no duplicates.
5. Lab 9: an outage drill loses nothing.
6. VictoriaMetrics shows `fluentbit_output_dropped_records_total` and `fluentbit_output_retries_failed_total` flat at zero for a day.
7. Resolve every TBC in section 19 that the labs answered, and record decisions in `decision.md`.
