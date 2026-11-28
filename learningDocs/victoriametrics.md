#observability #metrics #monitoring #victoriametrics #promql #metricsql #grafana #node-exporter #kube-state-metrics #kubernetes #homelab

A learning guide to metrics monitoring with VictoriaMetrics, written for this homelab: a two-node MicroK8s cluster (`msi` and `dell`) that is about to get a single-node VictoriaMetrics, node-exporter, kube-state-metrics and Grafana. It starts at "what is a metric" and ends at operating, querying and troubleshooting VictoriaMetrics in Kubernetes. Read it in order the first time; afterwards the cookbook, the troubleshooting playbook and the labs work as reference.

## Table of contents

- [0. How to read this guide](#0.%20How%20to%20read%20this%20guide)
- [1. The mental model](#1.%20The%20mental%20model)
- [2. The time-series data model](#2.%20The%20time-series%20data%20model)
- [3. Collecting metrics: pull, push and the scrape loop](#3.%20Collecting%20metrics%20pull,%20push%20and%20the%20scrape%20loop)
- [4. Service discovery and relabeling](#4.%20Service%20discovery%20and%20relabeling)
- [5. Where Kubernetes metrics come from](#5.%20Where%20Kubernetes%20metrics%20come%20from)
- [6. VictoriaMetrics architecture](#6.%20VictoriaMetrics%20architecture)
- [7. Storage internals and the flags that matter](#7.%20Storage%20internals%20and%20the%20flags%20that%20matter)
- [8. Querying with PromQL and MetricsQL](#8.%20Querying%20with%20PromQL%20and%20MetricsQL)
- [9. Grafana](#9.%20Grafana)
- [10. The victoria-metrics-single Helm chart](#10.%20The%20victoria-metrics-single%20Helm%20chart)
- [11. Operations](#11.%20Operations)
- [12. Alerting overview](#12.%20Alerting%20overview)
- [13. Hands-on labs](#13.%20Hands-on%20labs)
- [14. How this lab uses it](#14.%20How%20this%20lab%20uses%20it)
- [15. Self-check quizzes](#15.%20Self-check%20quizzes)
- [16. Glossary](#16.%20Glossary)
- [17. Further reading](#17.%20Further%20reading)
- [18. Verification notes](#18.%20Verification%20notes)

## 0. How to read this guide

### Versions this guide is written against

| Component | Version | How it was checked |
|---|---|---|
| VictoriaMetrics single-node | v1.156.0, released 2026-11-09 | [VictoriaMetrics changelog](https://docs.victoriametrics.com/victoriametrics/changelog/) |
| Helm chart `victoria-metrics-single` | 0.51.0, `appVersion: v1.156.0` | [VictoriaMetrics Helm repository index](https://victoriametrics.github.io/helm-charts/index.yaml), chart tarball inspected |
| Helm chart `prometheus-node-exporter` | 5.2.0, node_exporter 1.13.1 | [prometheus-community Helm index](https://prometheus-community.github.io/helm-charts/index.yaml), chart tarball inspected |
| Helm chart `kube-state-metrics` | 9.0.1, kube-state-metrics 2.20.0 | same index, chart tarball inspected |
| Helm chart `grafana-community/grafana` | 14.5.0, Grafana 13.3.1 | [grafana-community Helm index](https://grafana-community.github.io/helm-charts/index.yaml), chart tarball inspected |
| Kubernetes | 1.35 (MicroK8s 1.35.6, containerd 2.1.6) | `kubectl get nodes -o wide` on the lab |

Most official documentation is published as "latest" rather than per version. The VictoriaMetrics docs track the current release line, the Kubernetes docs site currently shows a newer minor version than 1.35, and the Envoy Gateway docs used here are for v1.10 while the lab runs v1.9.1. Where a statement might depend on the version, the text says so.

### Markers used in this guide

- **Lab-verified (2026-11-20)**: measured on the running lab with read-only commands (`kubectl get`, `kubectl get --raw`, `openssl s_client`). Nothing was changed on the cluster to produce these numbers.
- **To be confirmed after deployment**: a reasonable expectation that cannot be checked until VictoriaMetrics, node-exporter and kube-state-metrics are actually running.
- **Not verified**: something I could not confirm from a source I opened. These are also collected in [section 18](#18.%20Verification%20notes).

### A one-paragraph preview

Every few seconds, programs expose numbers about themselves on an HTTP page called `/metrics`. VictoriaMetrics discovers those pages through the Kubernetes API, fetches them on a fixed schedule (a "scrape"), rewrites their labels according to rules you write ("relabeling"), and stores each number as a point in a time series. Grafana and the built-in UI (vmui) then ask VictoriaMetrics questions in PromQL or its superset MetricsQL, such as "how much CPU did each pod use over the last five minutes compared to what it requested". Everything else in this guide is detail on one of those steps.

## 1. The mental model

### 1.1 Monitoring and observability

The Google SRE book defines monitoring as ["collecting, processing, aggregating, and displaying real-time quantitative data about a system"](https://sre.google/sre-book/monitoring-distributed-systems/). It also separates **white-box monitoring** ("based on metrics exposed by the internals of the system") from **black-box monitoring** ("testing externally visible behavior as a user would see it"). Almost everything in this guide is white-box: the programs tell us about themselves.

Observability is the broader goal: being able to answer new questions about a system from the outputs it already produces, without shipping new code. OpenTelemetry calls those outputs **signals**, ["system outputs that describe the underlying activity of the operating system and applications"](https://opentelemetry.io/docs/concepts/signals/).

### 1.2 Metrics, logs, traces and events

| Signal | What it is | Good at | Weak at | In this lab |
|---|---|---|---|---|
| Metrics | ["A measurement captured at runtime"](https://opentelemetry.io/docs/concepts/signals/): a number with a name, some labels and a timestamp, sampled repeatedly | Trends, alerting, capacity planning, cheap long retention | Explaining one specific request | VictoriaMetrics (this guide) |
| Logs | ["A recording of an event"](https://opentelemetry.io/docs/concepts/signals/): usually a line of text, sometimes structured | The detail of what happened and why | Aggregation over time is expensive | VictoriaLogs, fed by Fluent Bit: see the sibling guide [`victorialogs.md`](victorialogs.md) |
| Traces | ["The path of a request through your application"](https://opentelemetry.io/docs/concepts/signals/) across services | Latency breakdown across many services | Need code instrumentation; storage heavy | Not planned |
| Kubernetes events | API objects such as "Back-off restarting failed container" or "Scheduled" | Short-term "what did Kubernetes just do" | Short lived | `kubectl get events`; MicroK8s ships `--event-ttl=5m` in its [default API server arguments](https://github.com/canonical/microk8s/blob/master/microk8s-resources/default-args/kube-apiserver) (to be confirmed on the nodes) |

The signals complement each other. A typical investigation goes: an alert on a metric tells you **that** something is wrong (error ratio above 5%), a graph narrows down **where** (one pod on `dell`), and logs or events tell you **why** (OOMKilled, bad config). The logs side of that workflow is covered in [`victorialogs.md`](victorialogs.md#1.5%20Logs,%20metrics%20and%20traces).

### 1.3 Why metrics come first

- **Cost is independent of traffic.** A counter of HTTP requests costs the same whether it counts 10 or 10 million requests. Storage grows with the number of series and the scrape frequency, not with load.
- **Numbers compress extremely well.** Prometheus stores ["an average of only 1-2 bytes per sample"](https://prometheus.io/docs/prometheus/latest/storage/); VictoriaMetrics claims [up to 7x less storage than Prometheus](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#prominent-features) on its own benchmark (a vendor number; treat it as an upper bound).
- **They aggregate.** "Sum of CPU across all pods in a namespace" is one query.
- **They are what alerts are built on.** A threshold over time is a natural fit for numbers.

The price: metrics lose detail by design, and every distinct combination of labels costs memory. That second point ([cardinality](#2.6%20Cardinality%20and%20churn)) is the single most important operational idea in this guide.

### 1.4 What to measure: USE, RED and the four golden signals

Three well-known checklists answer "which metrics matter".

- **USE** (Brendan Gregg), for resources such as CPUs, disks and network links: ["For every resource, check utilization, saturation, and errors."](https://www.brendangregg.com/usemethod.html) Utilization is "the average time that the resource was busy servicing work", saturation is "the degree to which the resource has extra work which it can't service, often queued", errors is "the count of error events".
- **RED** (Tom Wilkie, 2015), for request-driven services: [Rate, Errors, Duration](https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/). In Wilkie's words, USE ["doesn't really apply to services; it applies to hardware"](https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/).
- **The four golden signals** (Google SRE): [latency, traffic, errors and saturation](https://sre.google/sre-book/monitoring-distributed-systems/). Think of it as RED plus saturation.

Mapped to this lab (metric names are explained in [section 5](#5.%20Where%20Kubernetes%20metrics%20come%20from)):

| Thing | Method | Example metrics |
|---|---|---|
| Node CPU, memory, disk, network (`msi`, `dell`) | USE | `node_cpu_seconds_total`, `node_memory_MemAvailable_bytes`, `node_filesystem_avail_bytes`, `node_pressure_*` (node-exporter) |
| Containers and pods | USE | `container_cpu_usage_seconds_total`, `container_cpu_cfs_throttled_periods_total`, `container_memory_working_set_bytes` (cAdvisor) |
| Envoy Gateway (HTTP entry point) | RED / golden signals | `envoy_http_downstream_rq_xx`, `envoy_http_downstream_rq_time_bucket` |
| CoreDNS | RED | `coredns_dns_requests_total`, `coredns_dns_responses_total{rcode}`, `coredns_dns_request_duration_seconds` |
| cloudflared tunnel | RED plus availability | `cloudflared_tunnel_total_requests`, `cloudflared_tunnel_request_errors`, `cloudflared_tunnel_ha_connections` |
| Flux controllers | RED for reconciles | `controller_runtime_reconcile_total{result}`, `gotk_reconcile_duration_seconds` |
| Postgres (CloudNativePG) | Availability and saturation | `cnpg_collector_up`, `cnpg_pg_replication_lag` |
| Kubernetes objects | State | `kube_pod_container_status_restarts_total`, `kube_node_status_condition` (kube-state-metrics) |

## 2. The time-series data model

### 2.1 Metric name, labels, samples and series identity

Prometheus, and therefore VictoriaMetrics, uses one simple model: ["Every time series is uniquely identified by its metric name and optional key-value pairs called labels."](https://prometheus.io/docs/concepts/data_model/) Each time series is a list of **samples**, and each sample is a float64 value plus ["a millisecond-precision timestamp"](https://prometheus.io/docs/concepts/data_model/).

```text
container_memory_working_set_bytes{namespace="cloudflared", pod="cloudflared-5867564986-kjpzp", container="cloudflared", node="dell"}
|------------ metric name -------| |------------------------------------- labels ----------------------------------------------|

samples:  (1795197415000, 2.31e+07)  (1795197445000, 2.33e+07)  (1795197475000, 2.29e+07)  ...
           timestamp in ms, value     one every scrape_interval (30 s in this lab)
```

Rules worth memorising, all from the [Prometheus data model page](https://prometheus.io/docs/concepts/data_model/):

- Metric names should match `[a-zA-Z_:][a-zA-Z0-9_:]*` and label names `[a-zA-Z_][a-zA-Z0-9_]*`. Since Prometheus 3.0 any UTF-8 is allowed if quoted, but the page recommends sticking to the classic set for compatibility.
- Label names starting with `__` are reserved for internal use. You will meet many of them during relabeling (`__address__`, `__meta_kubernetes_pod_name`).
- "Labels with an empty label value are considered equivalent to labels that do not exist." So `{env=""}` matches series that have no `env` label at all.
- Internally the metric name is just another label called `__name__`. `up{job="x"}` and `{__name__="up", job="x"}` are the same selector.

**Identity is the whole label set.** Change any label value, even one character, and you have a brand-new series with its own history. This is why a pod restart (new pod name) creates new series, and why putting a request ID into a label is a disaster.

VictoriaMetrics uses the same model and calls stored points [raw samples](https://docs.victoriametrics.com/victoriametrics/keyconcepts/#raw-samples). Two labels are added by the scraper to everything it collects: `job` (the configured job name) and `instance` (the `host:port` that was scraped), per [Prometheus jobs and instances](https://prometheus.io/docs/concepts/jobs_instances/).

### 2.2 The Prometheus text exposition format

When VictoriaMetrics scrapes a target it sends `GET /metrics` and gets back plain text in the [Prometheus text exposition format](https://prometheus.io/docs/instrumenting/exposition_formats/). An annotated example:

```text
# HELP http_requests_total Total HTTP requests handled.
# TYPE http_requests_total counter
http_requests_total{method="get",code="200"} 1027
http_requests_total{method="post",code="500"} 3 1795197445140
# HELP node_memory_MemAvailable_bytes Memory information field MemAvailable_bytes.
# TYPE node_memory_MemAvailable_bytes gauge
node_memory_MemAvailable_bytes 8.123e+09
# TYPE http_request_duration_seconds histogram
http_request_duration_seconds_bucket{le="0.1"} 900
http_request_duration_seconds_bucket{le="0.5"} 990
http_request_duration_seconds_bucket{le="+Inf"} 1000
http_request_duration_seconds_sum 72.4
http_request_duration_seconds_count 1000
```

Line by line, following the [format specification](https://prometheus.io/docs/instrumenting/exposition_formats/):

- `# HELP <name> <text>`: at most one per metric; free-form documentation.
- `# TYPE <name> <type>`: at most one per metric, before its first sample. Types are `counter`, `gauge`, `histogram`, `summary` or `untyped` (the default when missing).
- Sample lines: `name{label="value",...} value [timestamp]`. The value is a float and may be `NaN`, `+Inf` or `-Inf`. The timestamp is optional and in **milliseconds** since the Unix epoch. Most exporters omit it, so the scraper uses the scrape time.
- Escaping: in label values, backslash becomes `\\`, double quote `\"` and newline `\n`.
- A histogram named `x` exposes `x_bucket{le="..."}` per bucket plus `x_sum` and `x_count`; the `le="+Inf"` bucket must exist and equal `x_count`. A summary exposes `x{quantile="..."}` plus `x_sum` and `x_count`.
- The response's `Content-Type` is `text/plain; version=0.0.4`. Since Prometheus 3.0, a missing or unsupported Content-Type fails the scrape in Prometheus.

**Lab-verified (2026-11-20).** The kubelet's cAdvisor endpoint is one of the few that includes timestamps. A real line from `msi`:

```text
container_cpu_usage_seconds_total{container="",cpu="total",id="/kubepods",image="",name="",namespace="",pod=""} 54718.377396 1795197445177
```

That trailing number is why the chart's cAdvisor job sets `honor_timestamps: false` (see [3.6](#3.6%20honor_labels%20and%20honor_timestamps)). Note also `container=""` and `pod=""`: this row is the whole `/kubepods` cgroup, not a container. You will filter these out with `container!=""` in queries.

A small VictoriaMetrics-specific detail: VictoriaMetrics components do not print `TYPE` and `HELP` lines on their own `/metrics` page unless started with [`-metrics.exposeMetadata`](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#monitoring).

### 2.3 OpenMetrics

[OpenMetrics 1.0](https://prometheus.io/docs/specs/om/open_metrics_spec/) (November 2020) is a standardised successor of the text format. Differences you may notice when curling an endpoint that speaks it:

- Content type `application/openmetrics-text; version=1.0.0; charset=utf-8`.
- The exposition must end with `# EOF`.
- Counter samples must end in `_total`, and counters may carry a `_created` sample (the time the counter started).
- Extra types: `stateset`, `info`, `gaugehistogram`, plus `unknown`.
- **Exemplars**: a sample can carry a trace ID, for example `foo_bucket{le="1"} 11 # {trace_id="KOO5S4vxi0o"} 0.67`.

Scrapers negotiate the format with the `Accept` header. For this guide the difference rarely matters; VictoriaMetrics parses both.

### 2.4 Metric types

The four types from the [Prometheus metric types page](https://prometheus.io/docs/concepts/metric_types/):

- **Counter**: "a single monotonically increasing counter whose value can only increase or be reset to zero on restart." Examples: requests served, bytes sent, CPU seconds used. The raw value is almost never interesting; its rate of change is. "Do not use a counter to expose a value that can decrease."
- **Gauge**: "a single numerical value that can arbitrarily go up and down." Examples: memory in use, temperature, number of running pods. You read gauges directly or aggregate them over time (`avg_over_time`).
- **Histogram**: counts observations "in configurable buckets" and "also provides a sum of all observed values." Classic histograms are **cumulative**: the `le="0.5"` bucket counts every observation at or below 0.5 seconds, including those already counted in `le="0.1"`. You estimate percentiles server-side with `histogram_quantile`, and you can aggregate histograms across pods.
- **Summary**: calculates "configurable quantiles over a sliding time window" inside the application. Cheap to query, but summaries from different pods **cannot be aggregated** into a correct overall percentile.

The [histograms and summaries practice page](https://prometheus.io/docs/practices/histograms/) compares them. The points that matter in practice: histogram observations are cheap (a counter increment), histogram quantile error "is limited by the width of the bucket the quantile is located in", and a summary is only worth considering "if aggregation isn't needed".

**Native histograms.** Newer Prometheus versions also have [native histograms](https://prometheus.io/docs/concepts/metric_types/), stored as one composite sample with dynamic buckets instead of one series per bucket. VictoriaMetrics added support for ingesting them in [v1.143.0](https://docs.victoriametrics.com/victoriametrics/changelog/), and its `vmctl` migration tool converts them into `_count`, `_sum` and `_bucket` series with `vmrange` labels. Not verified: whether the ingestion path stores them with exactly the same conversion. None of the lab's exporters are expected to expose native histograms by default (to be confirmed after deployment).

**VictoriaMetrics histograms (`vmrange`).** VictoriaMetrics has its own histogram flavour, produced by its Go library [`VictoriaMetrics/metrics`](https://github.com/VictoriaMetrics/metrics) and by VictoriaMetrics components themselves. Instead of cumulative `le` buckets chosen in advance, buckets are created automatically and labelled with a range. From the [key concepts page](https://docs.victoriametrics.com/victoriametrics/keyconcepts/#histogram):

```text
vm_rows_read_per_query_bucket{vmrange="4.084e+02...4.642e+02"} 2
vm_rows_read_per_query_bucket{vmrange="5.275e+02...5.995e+02"} 1
vm_rows_read_per_query_sum 15582
vm_rows_read_per_query_count 11
```

The first line means two queries read between 408.4 and 464.2 rows. Buckets are **not cumulative**, and only buckets that received observations exist. `histogram_quantile` in MetricsQL accepts both `le` and `vmrange` buckets, `prometheus_buckets()` converts `vmrange` buckets into `le` buckets for Grafana heatmaps, and `histogram_over_time()` builds a `vmrange` histogram out of a gauge. You will see these when you query VictoriaMetrics' own metrics.

### 2.5 Naming conventions

From the [Prometheus naming practices](https://prometheus.io/docs/practices/naming/):

- A single-word application prefix ("namespace"): `node_`, `coredns_`, `cnpg_`, `envoy_`, `vm_`.
- One unit per metric, in **base units**: seconds, bytes, meters, `ratio` (0 to 1) instead of percent. Not milliseconds, not megabytes.
- The unit as a plural suffix: `_seconds`, `_bytes`.
- Counters end in `_total`: `http_requests_total`, `process_cpu_seconds_total`.
- Do not put label names into the metric name. `http_requests_get_total` is wrong; `http_requests_total{method="get"}` is right, because the label can later be aggregated away.

| Bad | Good | Why |
|---|---|---|
| `api_latency_ms` | `api_request_duration_seconds` (histogram) | Base unit, and a histogram instead of a single number |
| `disk_used_percent` | `disk_usage_ratio` or `disk_used_bytes` plus `disk_size_bytes` | Ratios are 0 to 1; raw bytes keep more information |
| `requests_200` | `requests_total{code="200"}` | Dimensions belong in labels |
| `errors` (as a gauge reset every minute) | `errors_total` (counter) | Counters survive missed scrapes; `rate()` handles them |

### 2.6 Cardinality and churn

**Cardinality** is the number of distinct series. Every unique combination of label values is a new series: the naming page's caution is that ["every unique combination of key-value label pairs represents a new time series"](https://prometheus.io/docs/practices/naming/), so do not use labels for "user IDs, email addresses, or other unbounded sets of values".

The VictoriaMetrics FAQ gives three precise definitions:

- An **active time series** is one that ["received at least a single sample during the last hour"](https://docs.victoriametrics.com/victoriametrics/faq/#what-is-an-active-time-series). Memory needs scale with this number.
- **High cardinality** "usually means a high number of active time series", caused by labels with many values such as `user_id`, `url` or `ip` ([FAQ](https://docs.victoriametrics.com/victoriametrics/faq/#what-is-high-cardinality)).
- **High churn rate** means old series are constantly replaced by new ones. The FAQ's examples are `queryid` from postgres_exporter, the Kubernetes `pod` label "which changes with each new deployment", time-derived labels and hash or UUID labels ([FAQ](https://docs.victoriametrics.com/victoriametrics/faq/#what-is-high-churn-rate)). Churn inflates the index on disk and slows multi-day queries.

How cardinality multiplies, with a made-up but typical HTTP histogram:

```text
http_request_duration_seconds_bucket
  12 buckets (le) x 5 methods x 20 routes x 6 status codes x 3 pods = 21,600 series
add a "user_id" label with 10,000 users                          = 216,000,000 series
```

Concrete bad examples to recognise in code review:

| Label | Problem |
|---|---|
| `path="/users/48213/orders/991"` | Unbounded; use the route template `/users/:id/orders/:id` |
| `user`, `email`, `session_id`, `request_id`, `trace_id` | Unbounded; belongs in logs or traces |
| `client_ip` | Unbounded on anything internet facing |
| `timestamp`, `date`, `build_time` | Changes constantly: pure churn |
| `error="dial tcp 10.1.2.3:5432: connection refused"` | Free text with embedded values; use a short `reason` enum |
| `pod` on a metric you aggregate anyway | Churns on every rollout; consider dropping it at scrape time |

**Lab-verified (2026-11-20): real numbers from this cluster.** Counting non-comment lines returned by each endpoint:

| Endpoint | Series |
|---|---|
| API server `/metrics` | 71,061 |
| of which `apiserver_request_duration_seconds_bucket` | 15,096 |
| of which `etcd_request_duration_seconds_bucket` | 12,480 |
| of which `apiserver_request_sli_duration_seconds_bucket` | 10,076 |
| of which `apiserver_request_body_size_bytes_bucket` | 7,200 |
| kubelet `/metrics` on `msi` | 71,029 (see [5.7](#5.7%20MicroK8s%20specifics) for why) |
| kubelet `/metrics` on `dell` | 2,623 |
| kubelet `/metrics/cadvisor` on `msi` / `dell` | 4,481 / 1,544 |
| Envoy proxy `/stats/prometheus` | 1,724 |
| one Flux controller (`kustomize-controller`) | 405 |
| one cloudflared replica | 208 |

The API server alone exposes far more series than everything else in the lab put together, and over half of them are histogram buckets. You will meet these numbers again when sizing VictoriaMetrics and when writing `metric_relabel_configs`.

## 3. Collecting metrics: pull, push and the scrape loop

### 3.1 Pull versus push

VictoriaMetrics supports both models. The [key concepts page](https://docs.victoriametrics.com/victoriametrics/keyconcepts/#pull-model) lists the trade-offs:

| | Pull (scrape) | Push |
|---|---|---|
| Who decides when | The monitoring system | The application |
| Config lives in | One scrape config | Every application |
| Detecting a dead target | Built in: `up == 0` | "It may be hard to tell whether the application went down or just stopped sending metrics" |
| Load control | Central, via scrape interval | Applications "can overload the monitoring system" |
| Network | Monitoring must reach every target | Targets reach one endpoint; easier through firewalls |
| Needs | Service discovery | Nothing on the server side |

Kubernetes favours pull: the API already knows every pod, and `up` gives free health checks. Push is the right tool for short-lived batch jobs; the Prometheus docs say ["the only valid use case for the Pushgateway is for capturing the outcome of a service-level batch job"](https://prometheus.io/docs/practices/pushing/), and warn that a push gateway "never forgets series pushed to it". VictoriaMetrics accepts pushes directly (for example `POST /api/v1/import`, Prometheus remote write, InfluxDB line protocol), so no Pushgateway is needed if you ever do push.

This lab uses pull only: VictoriaMetrics' built-in scraper, configured with `-promscrape.config`.

### 3.2 The scrape loop

```mermaid
sequenceDiagram
    participant K as Kubernetes API
    participant SD as Service discovery
    participant R as relabel_configs
    participant S as Scraper
    participant T as Target /metrics
    participant M as metric_relabel_configs
    participant DB as Storage
    K-->>SD: watch nodes, pods, services, endpointslices
    SD->>R: discovered targets with __meta_* labels
    R->>S: kept targets with final labels (job, instance, ...)
    loop every scrape_interval (random offset per target)
        S->>T: GET /metrics (timeout = scrape_timeout)
        T-->>S: text exposition
        S->>M: parsed samples + target labels
        M->>DB: kept samples
        S->>DB: up, scrape_duration_seconds, scrape_series_added, ...
    end
```

1. **Discover.** The `kubernetes_sd_configs` section watches the API server. VictoriaMetrics re-checks for changes every 30 s by default ([`-promscrape.kubernetesSDCheckInterval`](https://docs.victoriametrics.com/victoriametrics/sd_configs/#kubernetes_sd_configs)); it ignores Prometheus' `refresh_interval` option and uses these per-SD flags instead ([vmagent docs](https://docs.victoriametrics.com/victoriametrics/vmagent/#unsupported-prometheus-config-sections)).
2. **Relabel targets.** `relabel_configs` decide which discovered targets survive and what labels they carry ([section 4](#4.%20Service%20discovery%20and%20relabeling)).
3. **Scrape.** Each target is fetched every `scrape_interval`. To spread load, each target gets a random offset in `[0 ... scrape_interval]`; `scrape_align_interval` and `scrape_offset` override that ([vmagent scrape_config enhancements](https://docs.victoriametrics.com/victoriametrics/vmagent/#scrape_config-enhancements)).
4. **Relabel samples.** `metric_relabel_configs` run on every scraped sample; this is where you drop expensive series.
5. **Store**, together with a handful of synthetic series describing the scrape itself.

The single-node binary embeds the same scraping code as vmagent, so the vmagent docs on scraping apply to it too; the single-node docs say VictoriaMetrics "can be used as drop-in replacement for Prometheus for scraping targets" ([docs](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#how-to-scrape-prometheus-exporters-such-as-node-exporter)).

### 3.3 Scrape interval and timeout

- `scrape_interval`: how often to scrape. In VictoriaMetrics, a job inherits the `global` value, and if `global` has none, ["then one minute interval is used"](https://docs.victoriametrics.com/victoriametrics/sd_configs/#scrape_configs). The Helm chart's default config sets `global.scrape_interval: 15s`; this lab wants **30s**, so the lab's config must set it explicitly.
- `scrape_timeout`: default 10 s, and it ["cannot exceed the `scrape_interval`"](https://docs.victoriametrics.com/victoriametrics/sd_configs/#scrape_configs).
- Use **one interval everywhere**. Brian Brazil's advice is to pick a single interval, ideally shared across the organisation, [somewhere between 10 and 60 seconds](https://www.robustperception.io/keep-it-simple-scrape_interval-id). Mixed intervals make every `rate()` window a puzzle.

Why the interval matters for queries: a `rate()` needs at least two samples in its window. Grafana's `$__rate_interval` guarantees ["a range window large enough to capture at least four scrape samples"](https://grafana.com/docs/grafana/latest/datasources/prometheus/template-variables/), computed as `max($__interval + scrape_interval, 4 * scrape_interval)`, which only works if Grafana knows the scrape interval is 30 s ([section 9](#9.%20Grafana)).

### 3.4 `up` and the other synthetic series

For every scrape, the scraper writes extra series with the target's labels ([vmagent automatically generated metrics](https://docs.victoriametrics.com/victoriametrics/vmagent/#automatically-generated-metrics), matching [Prometheus](https://prometheus.io/docs/concepts/jobs_instances/)):

| Series | Meaning | Typical use |
|---|---|---|
| `up` | 1 if the scrape succeeded, 0 if not | `up == 0` is your first alert |
| `scrape_duration_seconds` | How long the scrape took | Slow exporters |
| `scrape_timeout_seconds` | Configured timeout | `scrape_duration_seconds / scrape_timeout_seconds > 0.8` |
| `scrape_response_size_bytes` | Response size | Find huge targets |
| `scrape_samples_scraped` | Samples in the response | Which target exposes most |
| `scrape_samples_post_metric_relabeling` | Samples kept after `metric_relabel_configs` | Prove your drop rules work |
| `scrape_series_added` | **Approximate** new series this scrape | Churn detector: `sum_over_time(scrape_series_added[1h]) > 1000` |
| `scrape_samples_limit`, `scrape_series_limit`, `scrape_series_current`, `scrape_series_limit_samples_dropped` | Only when the respective limits are set | Limit monitoring |

Notes: in Prometheus, `scrape_timeout_seconds` and friends need the `extra-scrape-metrics` feature flag, while VictoriaMetrics always writes them. `scrape_series_added` stays 0 if staleness markers are disabled (`-promscrape.noStaleMarkers`). Relabeling rules in the scrape config are **not** applied to these synthetic series.

### 3.5 Staleness

When a pod disappears, its last value should not hang on a graph forever. Two mechanisms handle this.

- **Staleness markers.** When a series disappears from a target's response, or the target fails or is removed, the scraper writes a special "stale" sample ([vmagent staleness markers](https://docs.victoriametrics.com/victoriametrics/vmagent/#prometheus-staleness-markers)). Tracking this costs memory, because the previous response per target must be kept.
- **Lookback.** A query at time `t` uses the most recent sample before `t`, but only within a lookback window. In Prometheus ["the lookback period is 5 minutes by default"](https://prometheus.io/docs/prometheus/latest/querying/basics/#staleness). In VictoriaMetrics the window is ["dynamically detected from interval between time series datapoints"](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#list-of-command-line-flags) (`-search.maxLookback`, `-search.maxStalenessInterval`), and `default_rollup`, the function VictoriaMetrics wraps around a bare selector, honours staleness markers.

Practical effect: a deleted pod's lines end promptly on graphs, and gaps appear where scrapes failed. If gaps appear because samples arrive at irregular intervals, the troubleshooting guide suggests `-search.minStalenessInterval=5m` ([troubleshooting](https://docs.victoriametrics.com/victoriametrics/troubleshooting/#unexpected-query-results)).

A related VictoriaMetrics behaviour that surprises newcomers: by default, query results **hide the newest 30 seconds** of data (`-search.latencyOffset=30s`), to avoid half-filled last points ([query latency](https://docs.victoriametrics.com/victoriametrics/keyconcepts/#query-latency)). With a 30 s scrape interval, a brand-new target therefore takes roughly a minute to show up in vmui.

### 3.6 `honor_labels` and `honor_timestamps`

- **`honor_labels`** decides what happens when scraped data already contains a label the scraper wants to set (typically `job` or `instance`). With `false` (the default) the scraped label is renamed to `exported_<name>`; with `true` the scraped value wins. ["Setting honor_labels to "true" is useful for use cases such as federation and scraping the Pushgateway"](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#scrape_config). Kube-state-metrics shows the effect: its pod metrics carry a `namespace` label for the pod they describe, and if your target relabeling also sets `namespace` (to KSM's own namespace), you get `exported_namespace`. The fix is not `honor_labels: true` but not setting such labels on the KSM target at all, which is exactly what VictoriaMetrics' [KSM example](https://docs.victoriametrics.com/victoriametrics/scrape_config_examples/#discovering-and-scraping-kube-state-metrics-in-kubernetes) advises.
- **`honor_timestamps`** decides whether timestamps inside the response are used. Prometheus defaults to `true`; **VictoriaMetrics defaults to `false`** ([sd_configs docs](https://docs.victoriametrics.com/victoriametrics/sd_configs/#scrape_configs), with the reasoning in [issue 4697](https://github.com/VictoriaMetrics/VictoriaMetrics/issues/4697)). The chart's cAdvisor job sets it to `false` explicitly as well.

### 3.7 Safety limits

| Option | Where | Effect |
|---|---|---|
| `sample_limit` | per job | Prometheus treats the whole scrape as failed if exceeded after metric relabeling ([config docs](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#scrape_config)) |
| `series_limit` / `-promscrape.seriesLimitPerTarget` | VictoriaMetrics | Caps unique series per target; excess samples dropped and counted ([cardinality limiter](https://docs.victoriametrics.com/victoriametrics/vmagent/#cardinality-limiter)) |
| `label_limit`, `label_name_length_limit`, `label_value_length_limit` | per job | Reject malformed series |
| `max_scrape_size` / `-promscrape.maxScrapeSize` | VictoriaMetrics | Default 16 MiB uncompressed; bigger responses are rejected |
| `stream_parse: true` / `-promscrape.streamParse` | VictoriaMetrics | Parse in chunks to save memory on huge targets; enabled automatically above `-promscrape.minResponseSizeForStreamParse` ([stream parsing](https://docs.victoriametrics.com/victoriametrics/vmagent/#stream-parsing-mode)) |
| `-storage.maxHourlySeries`, `-storage.maxDailySeries` | storage, global | Drop samples of **new** series beyond a limit ([cardinality limiter](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#cardinality-limiter)) |

## 4. Service discovery and relabeling

### 4.1 `kubernetes_sd_configs` roles

Service discovery (SD) turns Kubernetes objects into scrape targets. Each target starts life with an `__address__` label plus a set of `__meta_kubernetes_*` labels describing the object it came from. The six roles, per the [Prometheus `kubernetes_sd_config` reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#kubernetes_sd_config) (VictoriaMetrics supports the same roles, [docs](https://docs.victoriametrics.com/victoriametrics/sd_configs/#kubernetes_sd_configs)):

| Role | One target per | `__address__` | Typical use |
|---|---|---|---|
| `node` | node | first of InternalIP, ExternalIP, LegacyHostIP, Hostname, on the kubelet port; `instance` is set to the node name | kubelet, cAdvisor |
| `service` | service port | the service's DNS name and port | black-box probing through the service |
| `pod` | declared container port; a container with no ports gets one target with just the pod IP | pod IP and port | exporters and apps |
| `endpoints` | endpoint address and port, plus unmatched container ports of backing pods | pod IP and port | apps behind services (classic approach) |
| `endpointslice` | endpoint in an EndpointSlice | pod IP and port | the modern replacement for `endpoints` |
| `ingress` | ingress path | the ingress host | black-box probing of URLs |

The Prometheus docs note that ["the Endpoints API is deprecated in Kubernetes v1.33+"](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#kubernetes_sd_config) and recommend `endpointslice`. The VictoriaMetrics chart's default jobs still use `role: endpoints`; on Kubernetes 1.35 that still works, but prefer `endpointslice` when you write your own jobs.

Useful options inside a `kubernetes_sd_configs` entry ([VictoriaMetrics docs](https://docs.victoriametrics.com/victoriametrics/sd_configs/#kubernetes_sd_configs)): `namespaces.names` to limit the watch, `selectors` with label or field selectors, and `attach_metadata: {node: true}` to get node labels on pod targets.

A sample of the meta labels you will use most:

| Label | Example value in this lab |
|---|---|
| `__meta_kubernetes_namespace` | `flux-system` |
| `__meta_kubernetes_pod_name` | `kustomize-controller-7d745c5fcb-d54s5` |
| `__meta_kubernetes_pod_node_name` | `msi` |
| `__meta_kubernetes_pod_container_name` | `manager` (all four Flux controllers) |
| `__meta_kubernetes_pod_container_port_number` | `8080` |
| `__meta_kubernetes_pod_container_port_name` | `http-prom` |
| `__meta_kubernetes_pod_annotation_prometheus_io_scrape` | `true` |
| `__meta_kubernetes_pod_label_app` | `kustomize-controller` |
| `__meta_kubernetes_service_name` | `kube-dns` |
| `__meta_kubernetes_node_name` | `dell` |
| `__meta_kubernetes_node_label_kubernetes_io_hostname` | `dell` |

Kubernetes label and annotation keys are turned into label names by replacing every character that is not a letter, digit or underscore with `_`: the annotation `prometheus.io/scrape` becomes `__meta_kubernetes_pod_annotation_prometheus_io_scrape`.

### 4.2 Special labels

| Label | Role |
|---|---|
| `__address__` | `host:port` to scrape; becomes `instance` unless you set `instance` yourself |
| `__scheme__` | `http` or `https` |
| `__metrics_path__` | defaults to `/metrics` |
| `__param_<name>` | URL query parameter `<name>` |
| `__scrape_interval__`, `__scrape_timeout__` | per-target overrides in VictoriaMetrics ([docs](https://docs.victoriametrics.com/victoriametrics/sd_configs/#scrape_configs)) |
| `__series_limit__`, `__sample_limit__`, `__stream_parse__` | more per-target overrides in VictoriaMetrics |
| `__meta_*` | SD metadata, only available during target relabeling |
| `__tmp_*` | scratch space for your own rules; Prometheus guarantees it never uses this prefix itself |
| `__name__` | the metric name, available in metric relabeling |

All labels starting with `__` are removed after relabeling ([Prometheus](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#relabel_config), [VictoriaMetrics](https://docs.victoriametrics.com/victoriametrics/relabeling/#useful-tips-for-target-relabeling)). If you want to keep a meta value, copy it to a normal label.

### 4.3 `relabel_configs` versus `metric_relabel_configs`

```mermaid
flowchart LR
    A[Discovered targets<br/>__address__ + __meta_*] --> B[global.relabel_configs<br/>job relabel_configs]
    B -->|kept targets| C[Scrape /metrics]
    C --> D[global.metric_relabel_configs<br/>job metric_relabel_configs]
    D -->|kept samples| E[-relabelConfig<br/>applies to all ingested data]
    E --> F[(Storage)]
    B -.dropped.-> X[Target never scraped]
    D -.dropped.-> Y[Sample never stored]
```

- **`relabel_configs`** run once per target, before scraping. They decide **whether** a target is scraped and **which labels** all of its samples get. They are cheap: they run when SD changes, not per sample.
- **`metric_relabel_configs`** run on **every scraped sample**, after the scrape. Use them to drop expensive metrics or labels. ["Metric relabeling is applied to samples as the last step before ingestion"](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#metric_relabel_configs) and does not touch `up` and friends.
- VictoriaMetrics adds `global.relabel_configs` and `global.metric_relabel_configs` that apply to all jobs ([available from v1.106.0](https://docs.victoriametrics.com/victoriametrics/relabeling/#scraping-relabeling)), and a separate `-relabelConfig` file that applies to **all ingested data**, scraped or pushed ([docs](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#relabeling)). The chart exposes the latter as `server.relabel`.

Dropping a series at scrape time is the cheapest possible optimisation: the VictoriaMetrics docs recommend preventing unneeded data from being written rather than deleting it later ([how to delete time series](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#how-to-delete-time-series)).

### 4.4 Every common action, with examples

A rule has these fields; the defaults are from the [Prometheus `relabel_config` reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#relabel_config):

| Field | Default | Meaning |
|---|---|---|
| `source_labels` | none | Labels whose values are joined with `separator` |
| `separator` | `;` | Join character |
| `regex` | `(.*)` | **Anchored on both ends**: `foo` means `^foo$`; write `.*foo.*` for "contains" |
| `target_label` | none | Label to write |
| `replacement` | `$1` | Value to write; `$1`, `$2` refer to regex groups |
| `modulus` | none | For `hashmod` |
| `action` | `replace` | What to do |

**replace**: copy or rewrite a value.

```yaml
- source_labels: [__meta_kubernetes_namespace]
  target_label: namespace
- source_labels: [__meta_kubernetes_pod_node_name]
  target_label: node
```

A classic trick from the chart: build `__address__` from the pod IP and a port annotation. With `__address__="10.1.180.145:9440"` and annotation port `8080`, the joined source is `10.1.180.145:9440;8080`, the regex captures `10.1.180.145` and `8080`, and the result is `10.1.180.145:8080`.

```yaml
- source_labels: [__address__, __meta_kubernetes_pod_annotation_prometheus_io_port]
  regex: ([^:]+)(?::\d+)?;(\d+)
  replacement: $1:$2
  target_label: __address__
```

**keep / drop**: filter targets (in `relabel_configs`) or samples (in `metric_relabel_configs`).

```yaml
- source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_scrape]
  regex: "true"
  action: keep
- source_labels: [__name__]
  regex: apiserver_request_duration_seconds_bucket|etcd_request_duration_seconds_bucket
  action: drop
```

**labelmap**: copy every label whose **name** matches, renaming it to the replacement.

```yaml
- action: labelmap
  regex: __meta_kubernetes_pod_label_(.+)
```

A pod label `app.kubernetes.io/name: kube-state-metrics` becomes `app_kubernetes_io_name="kube-state-metrics"` on every sample. Convenient, but it imports every pod label, including high-churn ones like `pod-template-hash` and `controller-revision-hash`. Prefer explicit `replace` rules for the two or three labels you need.

**labeldrop / labelkeep**: remove labels by name.

```yaml
- action: labeldrop
  regex: (id|name|image)
```

Use with care: if removing a label makes two series identical, you get duplicate samples with conflicting values ([VictoriaMetrics tips](https://docs.victoriametrics.com/victoriametrics/relabeling/#useful-tips-for-metric-relabeling)).

**hashmod**: shard targets between several scrapers.

```yaml
- source_labels: [__address__]
  modulus: 2
  target_label: __tmp_hash
  action: hashmod
- source_labels: [__tmp_hash]
  regex: "0"
  action: keep
```

**lowercase / uppercase**: normalise values. **keepequal / dropequal** (Prometheus): keep or drop when the joined `source_labels` equal the value of `target_label`.

A worked example: what happens to the `kustomize-controller` pod's port 9440 target under the chart's `kubernetes-pods` job.

| Step | Rule | Effect on this target |
|---|---|---|
| 1 | drop init containers | not an init container, continue |
| 2 | `keep_if_equal` annotation port vs container port | annotation `8080`, container port `9440`: **dropped** |
| | (the same pod's port 8080 target) | `8080` equals `8080`: continue |
| 3 | keep if `prometheus.io/scrape` is `true` | it is: continue |
| 4 | path from `prometheus.io/path` | no annotation: stays `/metrics` |
| 5 | address from annotation port | `10.1.180.145:8080` |
| 6 | labelmap pod labels | adds `app`, `pod_template_hash`, ... |
| 7, 8 | set `namespace`, `pod` | `flux-system`, `kustomize-controller-...` |

### 4.5 Annotation-based scraping

A widespread convention lets pods and services opt in with annotations. It is **not** a Kubernetes standard; it comes from the old Prometheus Helm chart, and the VictoriaMetrics chart's default jobs are literally marked "COPY from Prometheus helm chart" in its `values.yaml`.

| Annotation | Meaning |
|---|---|
| `prometheus.io/scrape: "true"` | Opt in |
| `prometheus.io/port: "8080"` | Port to scrape |
| `prometheus.io/path: "/stats/prometheus"` | Path if not `/metrics` |
| `prometheus.io/scheme: "https"` | Scheme (service job only) |
| `prometheus.io/scrape_slow: "true"` | Use the 5-minute "slow" job (chart) |
| `prometheus.io/probe: "true"` | Probe the service with a blackbox exporter (chart) |

**Lab-verified (2026-11-20)**, current annotations:

| Object | Annotations |
|---|---|
| Flux controller pods | `prometheus.io/scrape: "true"`, `prometheus.io/port: "8080"` (container port `http-prom` 8080 declared) |
| Envoy Gateway controller pod | `scrape: "true"`, `port: "19001"` |
| Envoy proxy pod | `scrape: "true"`, `port: "19001"`, `path: /stats/prometheus` |
| `kube-system/kube-dns` service (CoreDNS) | `scrape: "true"`, `port: "9153"` |
| cloudflared pods | none, and **no container ports declared**, although metrics listen on `0.0.0.0:2000` (`--metrics 0.0.0.0:2000` in the Deployment) |

Gotchas with the chart's default annotation jobs (my reading of the chart 0.51.0 `values.yaml`; **to be confirmed after deployment** on the `/service-discovery` page):

1. **A declared container port is required.** Both the `kubernetes-pods` and `kubernetes-service-endpoints` jobs start with `keep_if_equal` on the port annotation and `__meta_kubernetes_pod_container_port_number`. VictoriaMetrics treats a missing label as an empty string, so a pod annotated with port 2000 but declaring no container port (cloudflared today) compares `"2000"` with `""` and is dropped.
2. **A port annotation is required too.** For the same reason, a target with a container port but **no** port annotation compares `""` with the port number and is dropped. The kube-state-metrics chart annotates its Service with `prometheus.io/scrape: "true"` only (its `prometheusScrape` value), so the default service job would drop it unless `prometheus.io/port: "8080"` is added. node-exporter's chart sets no annotations at all by default.
3. **Annotate the pod or the service, not both**, or the same endpoint is scraped by two jobs and stored twice (with different `job` labels).

### 4.6 VictoriaMetrics relabeling extensions

VictoriaMetrics accepts every Prometheus action and adds a few ([relabeling cookbook](https://docs.victoriametrics.com/victoriametrics/relabeling/#relabeling-enhancements)). They make rules much shorter.

```yaml
# if: apply a rule only to samples matching a series selector
- if: '{__name__=~"apiserver_request_duration_seconds_bucket|etcd_request_duration_seconds_bucket"}'
  action: drop

# keep_metrics / drop_metrics: match on the metric name directly
- action: drop_metrics
  regex: "go_gc_.+|go_memstats_.+"

# regex as a list, joined with |
- action: keep_metrics
  regex:
    - "node_cpu_seconds_total"
    - "node_memory_.+"
    - "node_filesystem_.+"

# {{label}} templates in replacement
- target_label: fullname
  replacement: "{{namespace}}/{{pod}}"

# keep_if_equal / drop_if_equal: compare the values of several labels
- action: keep_if_equal
  source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_port, __meta_kubernetes_pod_container_port_number]
```

Also available: `keep_if_contains` and `drop_if_contains`, `replace_all` (replace every match, for example `-` with `_` in names), `labelmap_all` (rename all label names), and `graphite` for Graphite-style names.

### 4.7 Debugging relabeling

The scraper ships with its own debugger ([relabel debugging](https://docs.victoriametrics.com/victoriametrics/relabeling/#relabel-debugging)):

- `http://<vm>:8428/targets`: active targets after relabeling, with state, last error, last scrape time, duration and sample count. The `response` link shows what the target returned; the `target` link in the "debug relabeling" column replays your rules step by step.
- `http://<vm>:8428/service-discovery`: everything SD found, **including dropped targets**, with their original labels and a `debug` link. This is where "why is my pod not scraped" gets answered.
- `http://<vm>:8428/metric-relabel-debug`: paste labels and rules, see the result. The same tool runs on the [public playground](https://play.victoriametrics.com/).

## 5. Where Kubernetes metrics come from

### 5.1 The map

```mermaid
flowchart TB
    subgraph node["Each node (msi, dell)"]
        KL["kubelet :10250<br/>/metrics<br/>/metrics/cadvisor<br/>/metrics/resource<br/>/metrics/probes"]
        NE["node-exporter :9100<br/>(DaemonSet, hostNetwork)"]
        APP["app pods<br/>Flux, Envoy, CoreDNS,<br/>cloudflared, CNPG, ..."]
    end
    API["API server :16443 /metrics<br/>(msi only)"]
    KSM["kube-state-metrics :8080<br/>reads the API, exposes object state"]
    VM[("VictoriaMetrics single<br/>:8428")]
    API -. watch objects .-> KSM
    VM -->|scrape| KL
    VM -->|scrape| NE
    VM -->|scrape| APP
    VM -->|scrape| API
    VM -->|scrape| KSM
    VM -. SD watch .-> API
```

| Source | Endpoint | Measures | Question it answers |
|---|---|---|---|
| kubelet | `:10250/metrics` | The kubelet itself: running pods and containers, pod start latency, volume operations | "Is the kubelet healthy on this node?" |
| cAdvisor (inside the kubelet) | `:10250/metrics/cadvisor` | Per-container CPU, memory, filesystem, network, CPU throttling, OOM events | "Which container uses how much, and is it being throttled?" |
| kubelet resource metrics | `:10250/metrics/resource` | A tiny set: container, pod and node CPU seconds, working set memory, swap | "Minimal CPU and memory", what metrics-server reads |
| kubelet probes | `:10250/metrics/probes` | Liveness, readiness and startup probe results | "Are probes failing?" |
| API server | `:16443/metrics` on MicroK8s | Request rate, latency and errors per verb and resource, storage calls, admission, watch cache | "Is the control plane slow or erroring?" |
| kube-state-metrics | `:8080/metrics` | The **state** of API objects: desired vs available replicas, restarts, phases, requests and limits, node conditions | "What does Kubernetes think is happening?" |
| node-exporter | `:9100/metrics` | The host: CPU modes, memory, filesystems, disks, network, pressure stall information | "Is the machine itself healthy?" |

The kubelet endpoints are listed in the [Kubernetes system metrics page](https://kubernetes.io/docs/concepts/cluster-administration/system-metrics/): "kubelet also exposes metrics in `/metrics/cadvisor`, `/metrics/resource` and `/metrics/probes` endpoints. Those metrics do not have the same lifecycle." Kubernetes' own metrics move through a stability lifecycle (alpha, beta, stable, deprecated, hidden, deleted), so names can change across upgrades; the [metrics reference](https://kubernetes.io/docs/reference/instrumentation/metrics/) lists them with their stability level.

### 5.2 The kubelet and cAdvisor

The kubelet embeds [cAdvisor](https://github.com/google/cadvisor/blob/master/docs/storage/prometheus.md), which reads cgroups and exposes container metrics. By default ["Kubernetes fetches node summary metrics data using an embedded cAdvisor"](https://kubernetes.io/docs/reference/instrumentation/node-metrics/); with the `PodAndContainerStatsFromCRI` feature gate, pod and container stats come from the container runtime instead.

The cAdvisor metrics you will use most (from the [cAdvisor metric list](https://github.com/google/cadvisor/blob/master/docs/storage/prometheus.md); all present on the lab's nodes, lab-verified 2026-11-20):

| Metric | Type | Meaning |
|---|---|---|
| `container_cpu_usage_seconds_total` | counter | CPU seconds consumed |
| `container_cpu_cfs_periods_total`, `container_cpu_cfs_throttled_periods_total` | counter | CFS periods elapsed and throttled (CPU limits at work) |
| `container_memory_working_set_bytes` | gauge | The memory number Kubernetes uses for eviction and `kubectl top` |
| `container_memory_rss` | gauge | Resident anonymous memory |
| `container_spec_memory_limit_bytes` | gauge | The memory limit |
| `container_oom_events_total` | counter | OOM events in the container |
| `container_network_receive_bytes_total`, `..._transmit_...` | counter | Per pod network (reported at pod level) |
| `container_fs_usage_bytes` | gauge | Container filesystem usage |

Two practical notes:

- cAdvisor reports the cgroup hierarchy too, so rows exist for `/`, `/kubepods`, `/kubepods/besteffort` and so on, with `container=""` and `pod=""`. Per-container queries need `container!=""`; per-pod network queries need `pod!=""` (network is accounted to the pod sandbox, not to app containers).
- The working set is ["reported as the working set, measured in bytes, at the instant the metric was collected"](https://kubernetes.io/docs/tasks/debug/debug-cluster/resource-metrics-pipeline/), and "typically also includes some cached (file-backed) memory". It can be higher than what the app thinks it uses.

`/metrics/resource` is the endpoint behind the Metrics API: ["Beginning with metrics-server 0.6.x, metrics-server queries the /metrics/resource kubelet endpoint"](https://kubernetes.io/docs/reference/instrumentation/node-metrics/). The Metrics API "only offers the minimum CPU and memory metrics to enable automatic scaling" ([resource metrics pipeline](https://kubernetes.io/docs/tasks/debug/debug-cluster/resource-metrics-pipeline/)). This lab decided not to install metrics-server, so `kubectl top` will not work; Grafana replaces it. Lab-verified: `/metrics/resource` returns only 89 series on `msi` and 28 on `dell`, with names such as `node_cpu_usage_seconds_total`, `pod_memory_working_set_bytes` and `container_cpu_usage_seconds_total`. Scraping it in addition to cAdvisor is optional and mostly redundant.

### 5.3 The API server

The API server exposes its own `/metrics`. On MicroK8s it listens on port 16443 (`--secure-port=16443` in the [default arguments](https://github.com/canonical/microk8s/blob/master/microk8s-resources/default-args/kube-apiserver)). Lab-verified: the `default/kubernetes` EndpointSlice points at `10.10.1.10:16443`, so the chart's `kubernetes-apiservers` job (endpoints of `default/kubernetes`, port name `https`) finds it without any MicroK8s-specific change.

Its biggest families are the ones listed in [2.6](#2.6%20Cardinality%20and%20churn). The `etcd_*` metrics are the API server's view of its storage calls; on MicroK8s the "etcd" it talks to is kine in front of dqlite (`--etcd-servers="unix://${SNAP_DATA}/var/kubernetes/backend/kine.sock:12379"` in the default arguments), but the metric names stay `etcd_*`.

Scraping it needs a bearer token whose identity may `get` the non-resource URL `/metrics`, as in the [Kubernetes RBAC example](https://kubernetes.io/docs/concepts/cluster-administration/system-metrics/).

### 5.4 kube-state-metrics

[kube-state-metrics](https://kubernetes.io/docs/concepts/cluster-administration/kube-state-metrics/) (KSM) "can connect to the Kubernetes API server and expose a HTTP endpoint with metrics generated from the state of individual objects in the cluster". It does not measure usage at all; it converts object fields into series. Metrics you will use constantly ([pod metrics](https://github.com/kubernetes/kube-state-metrics/blob/main/docs/metrics/workload/pod-metrics.md), [node metrics](https://github.com/kubernetes/kube-state-metrics/blob/main/docs/metrics/cluster/node-metrics.md)):

| Metric | Type | Use |
|---|---|---|
| `kube_pod_container_status_restarts_total` | counter | Restart loops |
| `kube_pod_container_status_last_terminated_reason{reason}` | gauge | Why the last run ended (`OOMKilled`, `Error`, ...); marked experimental |
| `kube_pod_container_status_waiting_reason{reason}` | gauge | `CrashLoopBackOff`, `ImagePullBackOff` |
| `kube_pod_status_phase{phase}` | gauge | Pending, Running, Failed, Unknown |
| `kube_pod_container_resource_requests{resource}` / `..._limits` | gauge | Requests and limits (`cpu` in cores, `memory` in bytes) |
| `kube_deployment_spec_replicas` / `kube_deployment_status_replicas_available` | gauge | Desired vs available |
| `kube_node_status_condition{condition,status}` | gauge | `Ready`, `MemoryPressure`, `DiskPressure` |
| `kube_node_status_allocatable{resource}` | gauge | What the scheduler can hand out |

Notes for this lab:

- KSM metrics carry `namespace`, `pod`, `container` labels describing the **object**, so do not add `namespace` or `pod` labels to the KSM target in relabeling (see [3.6](#3.6%20honor_labels%20and%20honor_timestamps)).
- The 9.0.1 chart enables a long list of collectors by default (pods, nodes, deployments, statefulsets, endpointslices, secrets, configmaps, leases and more); `collectorsExclude` trims it. `metricLabelsAllowlist` can copy Kubernetes labels into `kube_*_labels` series; the chart warns that `'*'` "has severe performance implications".
- KSM can also turn **custom resources** into metrics via its custom resource state config. That is how Flux recommends exposing the readiness of Kustomizations and HelmReleases as `gotk_resource_info` (["these metrics are not exported by the Flux controllers themselves"](https://fluxcd.io/flux/monitoring/metrics/)); the ready-made config lives in [flux2-monitoring-example](https://github.com/fluxcd/flux2-monitoring-example).

### 5.5 node-exporter

[node_exporter](https://github.com/prometheus/node_exporter) runs on every node and reads `/proc`, `/sys` and the mounted filesystems. The 5.2.0 chart runs it as a DaemonSet with `hostNetwork: true`, `hostPID: true`, the host root filesystem mounted read-only at `/host/root`, a toleration for all `NoSchedule` taints, and port 9100. Collectors enabled by default on Linux include `cpu`, `meminfo`, `filesystem`, `diskstats`, `netdev`, `loadavg`, `pressure`, `hwmon`, `nvme`, `time` and `uname`; `systemd` and `processes` are off by default ([collector list](https://github.com/prometheus/node_exporter)).

The chart's default `extraArgs` exclude some mount points: `--collector.filesystem.mount-points-exclude=^/(dev|proc|sys|run/containerd/.+|var/lib/docker/.+|var/lib/kubelet/.+)($|/)`. MicroK8s keeps the kubelet root under `/var/snap/microk8s/common/var/lib/kubelet` (`--root-dir=${SNAP_COMMON}/var/lib/kubelet` in the [kubelet default args](https://github.com/canonical/microk8s/blob/master/microk8s-resources/default-args/kubelet)), which that regex does not match. Expect pod volume mounts (tmpfs for projected service account tokens, for example) to appear in `node_filesystem_*` unless you extend the regex. To be confirmed after deployment.

### 5.6 TLS and authentication to the kubelet

The kubelet's port 10250 is HTTPS and authenticated. From the [kubelet authentication and authorization page](https://kubernetes.io/docs/reference/access-authn-authz/kubelet-authn-authz/):

- **Authentication**: anonymous access (disable with `--anonymous-auth=false`), X.509 client certificates (`--client-ca-file`), and bearer tokens checked through the API's TokenReview (`--authentication-token-webhook`). A pod's ServiceAccount token is a bearer token.
- **Authorization**: the default mode is `AlwaysAllow`. With `--authorization-mode=Webhook` the kubelet asks the API server with a SubjectAccessReview. Paths map to subresources of `nodes`: `/metrics/*` maps to `nodes/metrics`, `/stats/*` to `nodes/stats`, and everything else to `nodes/proxy`. The page warns that `nodes/proxy` "grants access to all other kubelet APIs", including running commands in containers, and that "get permission on nodes/proxy is not a read-only permission". Never grant it to a scraper.
- The `KubeletFineGrainedAuthz` gate adds finer subresources for `/pods`, `/healthz` and `/configz`; it is ["Stable since Kubernetes v1.36"](https://kubernetes.io/docs/reference/access-authn-authz/kubelet-authn-authz/) and first appeared in 1.32, so on 1.35 it is not yet GA. It does not change `/metrics/*`.

From inside a pod, the standard scrape settings are:

```yaml
scheme: https
bearer_token_file: /var/run/secrets/kubernetes.io/serviceaccount/token
tls_config:
  ca_file: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
  insecure_skip_verify: false
```

TLS verification only succeeds if the kubelet's serving certificate is signed by a CA in `ca.crt` and contains the address being scraped (the node InternalIP) in its subject alternative names. Many clusters fail that check, which is why the chart's default jobs set `insecure_skip_verify: true`.

There are two ways to reach the kubelet: directly at `<node-ip>:10250`, or through the API server at `/api/v1/nodes/<node>/proxy/metrics/cadvisor`. The proxy route needs `nodes/proxy`, so prefer the direct route.

### 5.7 MicroK8s specifics

**Lab-verified (2026-11-20)**:

- **Kubelet authentication and authorization.** The kubelet's live configuration (read through `/api/v1/nodes/msi/proxy/configz`) shows anonymous auth disabled, webhook token authentication enabled, X.509 client CA set to the MicroK8s CA, **authorization mode `AlwaysAllow`**, and the read-only port disabled. This matches the MicroK8s [kubelet default args](https://github.com/canonical/microk8s/blob/master/microk8s-resources/default-args/kubelet) (`--anonymous-auth=false`, `--authentication-token-webhook=true`, `--read-only-port=0`, no authorization flag). So any valid ServiceAccount token can read the kubelet's metrics today. The older [MicroK8s ports page](https://canonical.com/microk8s/docs/services-and-ports) still lists a read-only port 10255, which this lab does not have.
- **Serving certificates.** Both kubelet certificates are issued by `CN=10.152.183.1`, the same CA that pods receive as `ca.crt` (the `kube-root-ca.crt` ConfigMap). `msi` has SANs `DNS:msi, IP:10.10.1.10, IP:127.0.0.1`; `dell` has `DNS:dell, IP:10.10.1.11`. `openssl s_client -CAfile <kube-root-ca.crt> -verify_ip <node-ip>` returned `Verify return code: 0 (ok)` for both. So the kubelet jobs should work with `insecure_skip_verify: false`; to be confirmed after deployment from inside the VictoriaMetrics pod.
- **API server authorization.** MicroK8s runs the API server with `--authorization-mode=AlwaysAllow` until `microk8s enable rbac` is run ([services and ports](https://canonical.com/microk8s/docs/services-and-ports)). The lab's current draft plan turns RBAC on before the monitoring stack is installed; the chart's ClusterRole (below) is what the scraper needs then.
- **kubelite duplicates control-plane metrics.** MicroK8s runs the API server, controller manager, scheduler, kube-proxy and kubelet in one process called kubelite (`--start-control-plane=true` in the [kubelite args](https://github.com/canonical/microk8s/blob/master/microk8s-resources/default-args/kubelite)). On `msi`, the kubelet's `/metrics` returned **71,029** series, of which 49,645 start with `apiserver_` and 14,185 with `etcd_`, while the API server's `/metrics` returned 71,061 with the same mix. On `dell` (no control plane) the kubelet returned 2,623. In other words, on the control-plane node every component's `/metrics` appears to serve the whole shared registry. I did not find this documented by MicroK8s; a similar effect is reported for K3s, which also runs everything in one process. Consequence: scraping both the `kubernetes-nodes` job and the `kubernetes-apiservers` job (as the chart's defaults do) stores roughly 70,000 series twice. Options are discussed in [section 14](#14.%20How%20this%20lab%20uses%20it).

The chart's ClusterRole, rendered only when `server.scrape.enabled` is true (from the chart's `templates/rbac.yaml`):

```yaml
rules:
  - apiGroups: ["discovery.k8s.io"]
    resources: ["endpointslices"]
    verbs: ["get", "list", "watch"]
  - apiGroups: [""]
    resources: ["nodes", "nodes/metrics", "services", "endpoints", "pods"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["ingresses"]
    verbs: ["get", "list", "watch"]
  - nonResourceURLs: ["/metrics"]
    verbs: ["get"]
```

Note what is absent: `nodes/proxy`. Good.

## 6. VictoriaMetrics architecture

### 6.1 Single-node VictoriaMetrics

One binary, one port (8428), one data directory. It ingests data in many formats (Prometheus scraping, remote write, InfluxDB line protocol, Graphite, OpenTSDB, JSON lines, CSV, OpenTelemetry and more), stores it, and answers queries through the Prometheus querying API with MetricsQL ([prominent features](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#prominent-features)). "All the configuration is done via explicit command-line flags with reasonable defaults" and "all the data is stored in a single directory specified by the `-storageDataPath` command-line flag."

```mermaid
flowchart LR
    subgraph VM["victoria-metrics (single-node) :8428"]
        PS["promscrape<br/>(-promscrape.config)"] --> RL["relabeling,<br/>dedup, limits"]
        IN["push endpoints<br/>/api/v1/write, /api/v1/import, ..."] --> RL
        RL --> ST[("storage<br/>-storageDataPath")]
        Q["query engine<br/>MetricsQL"] --> ST
        API["/api/v1/query*, /vmui,<br/>/targets, /metrics"] --> Q
    end
    T["targets /metrics"] <-->|pull| PS
    G["Grafana"] --> API
    U["you, via port-forward"] --> API
```

Single-node does not replicate data itself; it ["relies on the durability of the persistent storage"](https://docs.victoriametrics.com/victoriametrics/faq/#what-is-the-difference-between-single-node-and-cluster-versions-of-victoriametrics). High availability with single-node means running two identical instances and writing to both (usually with vmagent), then deduplicating or load-balancing reads ([HA docs](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#high-availability)). This lab runs one instance; if `msi` is down, monitoring is down, which the lab's design accepts.

### 6.2 The cluster version

The [cluster version](https://docs.victoriametrics.com/victoriametrics/cluster-victoriametrics/#architecture-overview) splits the binary into three services:

```mermaid
flowchart LR
    W["writers: vmagent,<br/>Prometheus remote write"] --> I1["vminsert"]
    W --> I2["vminsert"]
    I1 -->|consistent hashing<br/>of series| S1[("vmstorage")]
    I1 --> S2[("vmstorage")]
    I2 --> S1
    I2 --> S2
    R["Grafana"] --> Q1["vmselect"]
    Q1 --> S1
    Q1 --> S2
```

- `vminsert` spreads incoming series across storage nodes "according to consistent hashing over metric name and all its labels".
- `vmstorage` stores data; nodes "don't know about each other" (shared nothing).
- `vmselect` fans each query out to all storage nodes and merges the results.

It adds multitenancy and replication. The FAQ is blunt about when to use it: ["it is recommended to use single-node VictoriaMetrics in the majority of cases"](https://docs.victoriametrics.com/victoriametrics/faq/#which-victoriametrics-type-is-recommended-for-use-in-production---single-node-or-cluster); cluster is for multitenancy or workloads in the range of hundreds of millions of active series. Single-node "delivers higher capacity and performance than the cluster version when running on the same hardware", because there is no network hop between components.

### 6.3 The ecosystem

From the [components list](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#components) and each component's page:

| Component | What it does | Used in this lab? |
|---|---|---|
| [vmagent](https://docs.victoriametrics.com/victoriametrics/vmagent/) | Lightweight scraper and push receiver; relabels, filters, aggregates and forwards via remote write, with a disk buffer per destination. Port 8429 | No: single-node scrapes by itself |
| [vmalert](https://docs.victoriametrics.com/victoriametrics/vmalert/) | Evaluates Prometheus-format alerting and recording rules against a datasource; sends alerts to Alertmanager; writes recording-rule results back via remote write | Not now (no alerting yet) |
| [vmalert-tool](https://docs.victoriametrics.com/victoriametrics/vmalert-tool/) | Unit-tests rules | Later, with rules |
| [vmauth](https://docs.victoriametrics.com/victoriametrics/vmauth/) | HTTP proxy that authorizes, routes and load-balances requests. Port 8427 | No |
| [vmbackup](https://docs.victoriametrics.com/victoriametrics/vmbackup/) / [vmrestore](https://docs.victoriametrics.com/victoriametrics/vmrestore/) | Back up instant snapshots to S3, GCS, Azure Blob, S3-compatible storage or a local filesystem; restore them | Possible later |
| [vmbackupmanager](https://docs.victoriametrics.com/victoriametrics/vmbackupmanager/) | Scheduled hourly/daily/weekly/monthly backups; Enterprise | No |
| [vmctl](https://docs.victoriametrics.com/victoriametrics/vmctl/) | Migrates data from Prometheus or Thanos snapshots, InfluxDB, OpenTSDB, remote-read sources (Thanos, Cortex, Mimir, Promscale) and between VictoriaMetrics instances (`vm-native`) | No |
| [Operator](https://docs.victoriametrics.com/operator/) | Kubernetes operator with CRDs such as VMSingle, VMCluster, VMAgent, VMAlert, VMAlertmanager, VMAuth, VMServiceScrape, VMPodScrape, VMNodeScrape, VMProbe, VMRule, VMScrapeConfig; can auto-convert prometheus-operator resources | No (rejected, see [14.5](#14.5%20The%20rejected%20alternative%20victoria-metrics-k8s-stack)) |
| [VictoriaLogs](https://docs.victoriametrics.com/victorialogs/) | The sibling log database | Yes, separate guide |

### 6.4 VictoriaMetrics or Prometheus: an honest comparison

| Aspect | VictoriaMetrics single-node | Prometheus |
|---|---|---|
| Storage efficiency | Claims up to 7x less disk and up to 7x less RAM than Prometheus at high cardinality ([vendor benchmark](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#prominent-features)); the docs themselves note vendors "are often biased" in benchmarks ([benchmarks](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#benchmarks)) | ["1-2 bytes per sample"](https://prometheus.io/docs/prometheus/latest/storage/) |
| Retention | One flag, months or years are normal | Default 15 days; local storage "is not clustered or replicated" ([storage](https://prometheus.io/docs/prometheus/latest/storage/)) |
| Query language | MetricsQL: PromQL plus extensions, with **intentional differences** (no extrapolation in `rate`/`increase`, see [8.7](#8.7%20MetricsQL%20differences%20and%20extensions)) | PromQL, the reference implementation |
| Rules and alerting | Separate process (vmalert) | Built in |
| Scraping | Built in, Prometheus-compatible config, extra relabel actions | Built in |
| Tooling | vmui with cardinality explorer, query tracing, relabel debugger | Web UI, `promtool` |
| Unclean shutdown | Recent samples buffered in memory "for up to a second" before becoming parts; "the last few seconds of inserted data may be lost" on OOM or `kill -9` ([troubleshooting](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#troubleshooting)) | Write-ahead log protects the head block |
| Precision | May reduce precision for values with more than 12 significant decimal digits ([FAQ](https://docs.victoriametrics.com/victoriametrics/faq/#why-do-the-same-metrics-have-differences-in-victoriametrics-and-prometheus-dashboards)) | Full float64 |
| Remote read API | Not supported, by design ([FAQ](https://docs.victoriametrics.com/victoriametrics/faq/#why-doesnrsquot-victoriametrics-support-the-prometheus-remote-read-api-)) | Supported |
| Paid features | Downsampling, retention filters, vmbackupmanager and LTS releases are [Enterprise](https://docs.victoriametrics.com/victoriametrics/enterprise/) | All open source |
| Ecosystem | Smaller, but speaks Prometheus APIs, so Grafana and exporters work unchanged | The CNCF standard; largest ecosystem |

For a two-node homelab with a reclaim-memory goal and 30-day retention, the efficiency and the "one small binary that also scrapes" story are the reasons VictoriaMetrics was picked. The costs to keep in mind: dashboards written for Prometheus can show slightly different numbers (no extrapolation), and alerting will need vmalert or Grafana alerting later.

## 7. Storage internals and the flags that matter

### 7.1 The write path

From the [storage section](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#storage):

```mermaid
flowchart LR
    A["incoming samples"] --> B["in-memory buffer<br/>(up to ~1 s)"]
    B --> C["in-memory parts<br/>(searchable)"]
    C -->|"-inmemoryDataFlushInterval"| D["small parts on disk<br/>data/small/YYYY_MM/"]
    D -->|"background merges"| E["bigger parts<br/>data/big/YYYY_MM/"]
    E -->|"retention"| F["deleted"]
```

1. Samples are buffered in memory for up to a second, then become in-memory **parts** that queries can already read.
2. In-memory parts are flushed to disk periodically, so they "survive unclean shutdown such as out of memory crash, hardware power loss or `SIGKILL`". Anything newer than the last flush can be lost; this is the trade-off for having no write-ahead log.
3. A part contains **blocks** of up to 8K samples from one series, sorted by an internal series ID (TSID) and time. Timestamps and values are compressed separately (`timestamps.bin`, `values.bin`), with `index.bin` and `metaindex.bin` for lookups.
4. Parts are **merged** in the background into bigger parts. Merging keeps file counts low, improves compression and query speed, and is where deduplication, downsampling and deletion physically happen. A new part is registered atomically in `parts.json` only after it is fully written and fsynced, so a crash never leaves a half-written part.
5. Merges need free disk space. VictoriaMetrics "does not merge parts if their combined size exceeds the available free disk space", which makes queries slower over time. Keep at least 20% free in `-storageDataPath`.

VictoriaMetrics does not checksum blocks; if hardware corrupts a part, the process panics on read on purpose, and recovery means deleting the broken part directory while stopped, or restoring from backup.

### 7.2 What is on disk

Under the chart's mount path `/storage` (`-storageDataPath`), from the docs:

```text
/storage
├── data/
│   ├── small/2026_11/        recent, small parts for November 2026, plus parts.json
│   └── big/2026_11/          merged, large parts
├── indexdb/                  inverted index (see 7.3 for the v1.133.0 change)
└── snapshots/                instant snapshots (hard links), created via /snapshot/create
```

Each part directory has a `metadata.json` with `RowsCount`, `BlocksCount`, `MinTimestamp`, `MaxTimestamp` and `MinDedupInterval`. Other files and directories exist (caches, metadata, lock file); not verified in detail. List the directory after deployment to see the exact layout for v1.156.0 (`kubectl -n monitoring exec <pod> -- ls -R /storage | head -50`).

### 7.3 IndexDB

Samples are found by TSID, but you query by labels. The **indexDB** is an inverted index mapping metric names, label names and label values to TSIDs ([IndexDB](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#indexdb)). It has two flavours:

- a **global index**, used for queries spanning a whole partition or more;
- a **per-day index**, one mapping per series per day it was seen, which makes "last few hours" queries fast in high-churn environments like Kubernetes.

Since [v1.133.0](https://docs.victoriametrics.com/victoriametrics/changelog/), each monthly partition has its own index, deleted together with the partition when it leaves retention. Before that, a single global `indexdb` grew until rotation. The FAQ explains why the index can be big in Kubernetes: every pod restart creates new series, and Kubernetes series typically have "~30-40 labels with ~1KB total length", so `indexdb` "may exceed the size of the data folder by up to 2x" ([FAQ](https://docs.victoriametrics.com/victoriametrics/faq/#why-indexdb-size-is-so-large)). The `-disablePerDayIndex` flag helps only for low-churn data such as IoT, not for Kubernetes.

### 7.4 Retention

From the [retention section](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#retention):

- `-retentionPeriod` takes a number and a unit: `h`, `d`, `w`, `M` (month, 31 days), `y`. A bare number means months. Default `1M`; minimum `24h`.
- Data lives in **per-month partitions**. Whole partitions outside retention are deleted "on the first day of the new month"; individual parts outside retention are "eventually deleted" during background merges.
- Rule of thumb from the docs: maximum disk usage is about `(-retentionPeriod + 1)` months of data.
- Extending retention later is safe. Shortening it deletes old data eventually.
- By default, samples more than 2 days in the future are rejected (`-futureRetention`), and `-maxBackfillAge` can reject old samples.
- Per-series retention (`-retentionFilter`) and downsampling are Enterprise features. The community version has one retention per instance.

For this lab, `retentionPeriod: 30d` means "keep 30 days", but plan disk for **up to roughly two months** of data at the worst point of the monthly cycle. A side note from the v1.133.0 changelog: with the per-partition index, users "with retention periods shorter than 1 month" may see disk usage increase. 30 days is one day shorter than `1M`; the effect, if any, is to be confirmed after deployment.

### 7.5 Deduplication

[Deduplication](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#deduplication) keeps one sample (the one with the biggest timestamp) per series per `-dedup.minScrapeInterval` window. Key facts:

- It exists mainly for HA pairs of scrapers that write identical series to one database. Labels must match exactly for samples to be merged.
- The recommended value "must equal to `scrape_interval`".
- All samples are written to disk; dedup happens during merges and at query time.
- It does not shrink the index.

With a single scraper, dedup is optional. Setting `-dedup.minScrapeInterval=30s` is a harmless safety net against accidental double scraping **of identical series** (it does not help when two jobs scrape the same target, because the `job` labels differ).

### 7.6 Memory

- Caches are limited by `-memory.allowedPercent` (default 60% of the memory available to the process) or `-memory.allowedBytes`. These limits "don't limit additional memory, which may be needed on a per-query basis" ([resource usage limits](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#resource-usage-limits)).
- VictoriaMetrics reads cgroup limits; the v1.156.0 changelog contains a fix to "correctly detect CPU and memory cgroup limits" for one cgroup v1 setup. In Kubernetes, set a memory **limit** on the pod so caches are sized against it.
- The most important cache maps active series to TSIDs. When it is too small, inserts become **slow inserts** that read the index from disk; a high share of them "indicates a memory shortage for the current number of active time series" ([FAQ](https://docs.victoriametrics.com/victoriametrics/faq/#what-is-a-slow-insert)).
- Capacity advice: keep "50% of free RAM", "50% of spare CPU" and "at least 20% of free storage space" ([capacity planning](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#capacity-planning)).
- Do not tune cache sizes by hand; the troubleshooting guide says that "frequently leads to OOM exceptions" ([OOM](https://docs.victoriametrics.com/victoriametrics/troubleshooting/#out-of-memory-errors)).

### 7.7 Key flags

Defaults are from the [single-node flag list](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#list-of-command-line-flags). The general advice is to leave flags at their defaults "until the need of tweaking these flag values arises" ([troubleshooting](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#troubleshooting)).

| Flag | Default | Notes |
|---|---|---|
| `-storageDataPath` | `victoria-metrics-data` | Chart sets `/storage` |
| `-retentionPeriod` | `1M` | Chart value `server.retentionPeriod` |
| `-httpListenAddr` | `:8428` | Chart value `server.http` |
| `-memory.allowedPercent` | 60 | Cache budget |
| `-dedup.minScrapeInterval` | off | See 7.5 |
| `-promscrape.config` | none | Chart sets `/scrapeconfig/scrape.yml` when `server.scrape.enabled` |
| `-promscrape.configCheckInterval` | **off** | Without it, edits to the scrape file are only picked up on restart, `SIGHUP` or `/-/reload` |
| `-promscrape.config.strictParse` | `true` | Unknown fields are errors |
| `-promscrape.kubernetesSDCheckInterval` | 30s | How often SD refreshes |
| `-promscrape.maxScrapeSize` | 16 MiB | Per response |
| `-promscrape.noStaleMarkers` | off | Saves memory, disables `scrape_series_added` |
| `-promscrape.seriesLimitPerTarget` | off | Per-target series cap |
| `-promscrape.dropOriginalLabels` | off | Saves memory but loses the "before relabeling" view on `/targets` |
| `-selfScrapeInterval` | off | Scrape own `/metrics` without a scrape job |
| `-relabelConfig` | none | Relabel everything ingested |
| `-search.latencyOffset` | 30s | Newest data hidden from queries |
| `-search.maxQueryDuration` | 30s | Per query; overridable downwards with `timeout` |
| `-search.maxConcurrentRequests` | 2x CPU cores, max 16 | Parallel queries |
| `-search.maxUniqueTimeseries` | auto | Series one query may touch |
| `-search.maxSamplesPerQuery` | 1,000,000,000 | Raw samples one query may process |
| `-search.maxPointsPerTimeseries` | 30,000 | Points returned per series in range queries |
| `-search.logSlowQueryDuration` | 5s | Slow query log |
| `-search.cacheTimestampOffset` | 5m | Newer data always bypasses the rollup cache |
| `-storage.minFreeDiskSpaceBytes` | 100 MB | Below this, the storage "stops accepting new data" |
| `-storage.maxHourlySeries`, `-storage.maxDailySeries` | off | Cardinality limiter |
| `-vmalert.proxyURL` | none | Proxy vmalert's UI and Grafana alerting requests |

The chart also passes `-envflag.enable=true`, `-envflag.prefix=VM_` (any flag can then be set as an environment variable such as `VM_retentionPeriod`) and `-loggerFormat=json`.

### 7.8 VictoriaMetrics' own metrics

VictoriaMetrics "exports internal metrics in Prometheus exposition format at `/metrics` page" ([monitoring](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#monitoring)). The chart's default scrape config includes a `victoriametrics` job for `localhost:8428`. The most useful series, taken from the queries in the official [single-node dashboard](https://grafana.com/grafana/dashboards/10229-victoriametrics-single-node/) (revision 61):

| Question | Query |
|---|---|
| Ingestion rate | `sum(rate(vm_rows_inserted_total[5m]))` |
| Active series | `sum(vm_cache_entries{type="storage/hour_metric_ids"})` |
| Churn (new series per day) | `sum(increase(vm_new_timeseries_created_total[24h]))` |
| Disk used, total and index share | `sum(vm_data_size_bytes)`, `sum(vm_data_size_bytes{type=~"indexdb.*"}) / sum(vm_data_size_bytes)` |
| Free disk | `vm_free_disk_space_bytes - vm_free_disk_space_limit_bytes` |
| Slow inserts | `rate(vm_slow_row_inserts_total[5m]) / rate(vm_rows_added_to_storage_total[5m])` |
| Rejected samples | `sum(increase(vm_rows_ignored_total[1h])) by (reason)` |
| Slow queries | `rate(vm_slow_queries_total[5m])` |
| Memory | `process_resident_memory_bytes`, `vm_available_memory_bytes` |
| Snapshots | `vm_snapshots` |

v1.156.0 also added `process_cgroup_cpu_throttled_seconds_total` to every component ([changelog](https://docs.victoriametrics.com/victoriametrics/changelog/)), handy if you give VictoriaMetrics a CPU limit.

### 7.9 vmui, `/targets`, the cardinality explorer and friends

[vmui](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#vmui) lives at `http://<vm>:8428/vmui`:

- **Query**: graph, table or JSON, with autocomplete. Heatmaps switch on automatically for histogram buckets. Toggles for **Trace query** and **Disable cache**.
- **Raw Query**: the stored samples without any evaluation; the fastest way to see real scrape intervals or duplicates.
- **Explore**: metrics explorer (graphs everything a `job`/`instance` exposes), **cardinality explorer**, top queries, active queries.
- **Tools**: trace analyzer, query analyzer, a WITH-templates playground and the relabel debugger.

The **cardinality explorer** shows the metric names, labels and label-value pairs with the most series, for one day at a time (today by default), optionally narrowed by a series selector. It is built on `/api/v1/status/tsdb`, which accepts `topN`, `date`, `focusLabel` and `match[]` ([TSDB stats](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#tsdb-stats)).

Other endpoints you will use (single-node, port 8428):

| Endpoint | Purpose |
|---|---|
| `/targets`, `/service-discovery`, `/metric-relabel-debug` | Scrape and relabel debugging |
| `/api/v1/query`, `/api/v1/query_range` | Prometheus query API; add `trace=1` for a query trace ([query tracing](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#query-tracing)) |
| `/api/v1/series`, `/api/v1/labels`, `/api/v1/label/<name>/values` | Metadata; VictoriaMetrics defaults to the last day, not all time |
| `/api/v1/export` | Raw samples as JSON lines |
| `/api/v1/status/tsdb`, `/api/v1/status/top_queries`, `/api/v1/status/active_queries` | Cardinality and query statistics |
| `/api/v1/admin/tsdb/delete_series` (POST) | Delete series entirely (not time ranges); space is freed only by later merges |
| `/snapshot/create`, `/snapshot/list`, `/snapshot/delete` | Instant snapshots |
| `/-/reload` | Reload `-promscrape.config` |
| `/internal/force_merge?partition_prefix=YYYY_MM`, `/internal/force_flush` | Maintenance and debugging only |
| `/metrics` | Self-metrics |

All query endpoints also work with a `/prometheus` prefix, for example `/prometheus/api/v1/query`.

## 8. Querying with PromQL and MetricsQL

MetricsQL is "backwards-compatible with PromQL" ([MetricsQL](https://docs.victoriametrics.com/victoriametrics/metricsql/)), so learn PromQL first and treat MetricsQL as extras. Everything in 8.1 to 8.6 works in both.

### 8.1 Instant queries, range queries and the four data types

Two API calls, two different things:

- An **instant query** (`/api/v1/query?query=...&time=...`) evaluates the expression at one moment and returns one value per series. If no raw sample exists exactly at `time`, VictoriaMetrics uses the latest one in the preceding window (5 minutes by default, set by the `step` argument) ([instant query](https://docs.victoriametrics.com/victoriametrics/keyconcepts/#instant-query)). Stat and table panels and alert rules use instant queries.
- A **range query** (`/api/v1/query_range?query=...&start=...&end=...&step=...`) evaluates the same expression at `start`, `start+step`, `start+2*step` and so on ([range query](https://docs.victoriametrics.com/victoriametrics/keyconcepts/#range-query)). Graphs use range queries; Grafana picks `step` from the panel width.

Inside an expression, values have one of the [four PromQL types](https://prometheus.io/docs/prometheus/latest/querying/basics/): **instant vector** (one sample per series, `up`), **range vector** (a window of samples per series, `up[5m]`), **scalar** (`42`) and **string** (unused). Functions like `rate()` take a range vector and return an instant vector. You cannot graph a range vector directly. MetricsQL treats a scalar the same as an instant vector without labels.

### 8.2 Selectors and matchers

```promql
up                                              # every series named up
up{job="kubernetes-nodes"}                      # equality
up{job!="victoriametrics"}                      # inequality
node_filesystem_avail_bytes{mountpoint=~"/|/var/lib/local-path"}   # regex match
container_memory_working_set_bytes{container!=""}                  # "label is set"
{__name__=~"cnpg_collector_.+"}                 # match on the name itself
```

Regex matchers are ["fully anchored"](https://prometheus.io/docs/prometheus/latest/querying/basics/): `env=~"foo"` means `^foo$`. MetricsQL adds `or` inside braces: `{env="prod",job="a" or env="dev",job="b"}` ([features](https://docs.victoriametrics.com/victoriametrics/metricsql/#metricsql-features)).

### 8.3 Counters: `rate`, `irate`, `increase`

From the [Prometheus functions reference](https://prometheus.io/docs/prometheus/latest/querying/functions/):

- `rate(v[d])`: "per-second average rate of increase", with counter resets "automatically adjusted for". "Best suited for alerting, and for graphing of slow-moving counters."
- `irate(v[d])`: per-second rate from "the last two data points". Use only "when graphing volatile, fast-moving counters".
- `increase(v[d])`: the total increase over the window ("syntactic sugar for rate(v) multiplied by the number of seconds").
- **Always take the rate first, then aggregate**: "always take a rate() first, then aggregate. Otherwise rate() cannot detect counter resets when your target restarts." `sum(rate(x[5m]))` is right; `rate(sum(x)[5m:])` is wrong ([why](https://www.robustperception.io/rate-then-sum-never-sum-then-rate/)).

Window size: the window must contain at least two samples. With a 30 s scrape interval, `[2m]` is the practical minimum and `[5m]` a comfortable default; in Grafana use `$__rate_interval`.

```promql
rate(node_network_receive_bytes_total{device!="lo"}[5m])           # bytes per second
sum by (node) (rate(container_cpu_usage_seconds_total{container!=""}[5m]))   # CPU cores per node
increase(kube_pod_container_status_restarts_total[1h])             # restarts in the last hour
```

How MetricsQL differs here (details in [8.7](#8.7%20MetricsQL%20differences%20and%20extensions)): it does not extrapolate and it includes the last sample before the window, so `increase()` over an integer counter returns whole numbers, where Prometheus often returns fractions like `2.0689`.

### 8.4 Aggregation and vector matching

Aggregation operators: `sum`, `avg`, `min`, `max`, `count`, `count_values`, `group`, `stddev`, `stdvar`, `topk`, `bottomk`, `quantile` ([operators](https://prometheus.io/docs/prometheus/latest/querying/operators/)). `by (labels)` keeps only the listed labels; `without (labels)` drops the listed ones and keeps the rest.

```promql
sum by (namespace) (container_memory_working_set_bytes{container!=""})
topk(5, sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!=""}[5m])))
count by (job) (up == 1)
```

Binary operators between two vectors match series with identical label sets. To match on fewer labels use `on (...)` or `ignoring (...)`; when one side has many series per match, add `group_left` or `group_right`. A common Kubernetes pattern is borrowing a label from an "info" metric whose value is always 1:

```promql
sum by (namespace, pod) (container_memory_working_set_bytes{container!=""})
  * on (namespace, pod) group_left (node)
kube_pod_info
```

Comparison operators **filter** by default (`up == 0` returns only the failing series); with `bool` they return 0 or 1 instead. Set operators `and`, `or` and `unless` combine vectors by label set.

### 8.5 `offset`, `@` and subqueries

```promql
sum(rate(envoy_http_downstream_rq_total[5m])) / sum(rate(envoy_http_downstream_rq_total[5m] offset 1d))   # today vs yesterday
max_over_time(rate(container_cpu_usage_seconds_total{container!=""}[5m])[1h:1m])                         # subquery: peak 5m rate within the last hour
```

`offset` shifts a selector back in time; `@` pins evaluation to a timestamp ([basics](https://prometheus.io/docs/prometheus/latest/querying/basics/)). A **subquery**, `<expr>[<range>:<resolution>]`, evaluates an instant expression at each resolution step over a range, producing a range vector you can feed to `*_over_time` functions. Subqueries are easy to create by accident in MetricsQL and are a top cause of slow queries ([troubleshooting](https://docs.victoriametrics.com/victoriametrics/troubleshooting/#slow-queries)).

### 8.6 Histograms and `histogram_quantile`

For classic histograms, rate the buckets, sum them by `le` (plus any label you want to keep), then estimate:

```promql
histogram_quantile(0.99, sum by (le) (rate(coredns_dns_request_duration_seconds_bucket[5m])))
histogram_quantile(0.95, sum by (kind, le) (rate(gotk_reconcile_duration_seconds_bucket[15m])))
```

The `le` label "has to be included in the by clause", and the function assumes observations are spread uniformly inside a bucket ([functions](https://prometheus.io/docs/prometheus/latest/querying/functions/)), so the answer is only as precise as the bucket containing it. The average comes from `_sum` and `_count`: `rate(x_sum[5m]) / rate(x_count[5m])`.

For VictoriaMetrics' own `vmrange` histograms, sum by `vmrange` instead ([key concepts](https://docs.victoriametrics.com/victoriametrics/keyconcepts/#histogram)):

```metricsql
histogram_quantile(0.99, sum(increase(vm_rows_read_per_query_bucket[1h])) by (vmrange))
```

MetricsQL's `histogram_quantile` takes an optional third argument that returns lower and upper bounds of the estimate, and `histogram_quantiles("phi", 0.5, 0.9, 0.99, ...)` returns several at once ([histogram_quantile](https://docs.victoriametrics.com/victoriametrics/metricsql/#histogram_quantile)). When combining histograms, all inputs must have identical bucket boundaries.

### 8.7 MetricsQL differences and extensions

**Intentional differences** ([MetricsQL](https://docs.victoriametrics.com/victoriametrics/metricsql/)):

- `rate` and `increase` take into account "the last raw sample before the lookbehind window" and do **not extrapolate**. Results are closer to what people expect, but differ slightly from Prometheus. `rate_prometheus` (from v1.120.0) and `increase_prometheus` reproduce Prometheus' behaviour when you need to compare.
- `rate()` still returns data when Grafana's step is smaller than the scrape interval.
- `NaN` values are removed from results.
- Functions that do not change a series' meaning, such as `min_over_time` or `round`, **keep** the metric name.

**Defaults that differ** ([rollup functions](https://docs.victoriametrics.com/victoriametrics/metricsql/#rollup-functions), [implicit conversions](https://docs.victoriametrics.com/victoriametrics/metricsql/#implicit-query-conversions)):

- The window in square brackets is optional. For `rate` and `default_rollup` it defaults to `max(step, scrape_interval)`; for other rollups, to `step` (written `1i`, Grafana's `$__interval`). `rate(node_network_receive_bytes_total)` is valid.
- A bare selector is wrapped in `default_rollup()`, which returns the last sample in the window and honours staleness markers.
- Anything other than a selector inside a rollup function becomes a subquery: the docs' example is `rate(sum(up))`, which turns into `rate((sum(default_rollup(up)))[1i:1i])`, almost never what you want. Write `sum(rate(up))`. `-search.disableImplicitConversion` rejects such queries and `-search.logImplicitConversion` logs them.

**Extensions worth knowing** ([features](https://docs.victoriametrics.com/victoriametrics/metricsql/#metricsql-features)):

```metricsql
# WITH templates: name sub-expressions
WITH (
    cpu = container_cpu_usage_seconds_total{container!=""},
    req = kube_pod_container_resource_requests{resource="cpu"}
)
sum by (namespace) (rate(cpu[5m])) / sum by (namespace) (req)

# keep_metric_names: avoid "duplicate time series" errors after functions
rate({__name__=~"node_network_(receive|transmit)_bytes_total"}[5m]) keep_metric_names

# default, if, ifnot: fill gaps or filter by another query
sum(rate(envoy_http_downstream_rq_xx{envoy_response_code_class="5"}[5m])) default 0

# limit after aggregation, numeric suffixes, durations as numbers
sum(container_memory_working_set_bytes{container!=""}) by (pod) limit 10
node_memory_MemAvailable_bytes < 512Mi
```

Other conveniences: `group_left(*)` to copy all labels, `@` and `offset` anywhere in the expression, `[Ni]` windows measured in steps, label manipulation functions such as `label_set`, `label_del` and `label_join`, and many extra rollups (`lag`, `lifetime`, `increases_over_time`, `histogram_over_time`, `quantile_over_time` and more). A WITH template lives only in the query that defines it; the VictoriaMetrics Grafana plugin can store templates per dashboard ([WITH templates](https://docs.victoriametrics.com/victoriametrics/metricsql/#with-templates)).

### 8.8 Recording rules, in concept

A recording rule is a query evaluated on a schedule whose result is stored as a new series. It turns an expensive dashboard query into a cheap lookup and is the standard way to pre-aggregate high-cardinality data. Prometheus names them `level:metric:operations`, for example `path:requests:rate5m` ([rules practices](https://prometheus.io/docs/practices/rules/)). With VictoriaMetrics, recording rules run in vmalert, which writes results back with remote write ([vmalert](https://docs.victoriametrics.com/victoriametrics/vmalert/)). The lab has no vmalert yet; [section 12](#12.%20Alerting%20overview) shows the shape.

### 8.9 Query cookbook for this cluster

Assumptions: node-exporter targets carry a `node` label (as in VictoriaMetrics' [node-exporter example](https://docs.victoriametrics.com/victoriametrics/scrape_config_examples/#discovering-and-scraping-node-exporter-targets-in-kubernetes)), and job names are illustrative. Metric names marked lab-verified were seen on the live cluster on 2026-11-20; the others are to be confirmed after deployment.

**Nodes**

| Question | Query |
|---|---|
| CPU busy % per node | `100 * (1 - avg by (node) (rate(node_cpu_seconds_total{mode="idle"}[5m])))` |
| CPU by mode | `sum by (node, mode) (rate(node_cpu_seconds_total{mode!="idle"}[5m]))` |
| Load per core | `node_load1 / on (node) count by (node) (node_cpu_seconds_total{mode="idle"})` |
| Memory used % | `100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)` |
| Filesystem free % | `100 * node_filesystem_avail_bytes{fstype!~"tmpfs\|overlay\|squashfs"} / node_filesystem_size_bytes{fstype!~"tmpfs\|overlay\|squashfs"}` |
| Root disk full within 24 h? | `predict_linear(node_filesystem_avail_bytes{mountpoint="/"}[6h], 24 * 3600) < 0` |
| Disk busy (1 = saturated) | `rate(node_disk_io_time_seconds_total[5m])` |
| Network receive, physical NICs only | `sum by (node) (rate(node_network_receive_bytes_total{device!~"lo\|cali.*\|vxlan.*\|tunl.*"}[5m]))` |
| Memory pressure stall (PSI) | `rate(node_pressure_memory_waiting_seconds_total[5m])` (name to be confirmed after deployment) |
| Node not Ready | `kube_node_status_condition{condition="Ready",status="true"} == 0` |
| Memory requested vs allocatable | `sum by (node) (kube_pod_container_resource_requests{resource="memory"} * on (namespace, pod) group_left () (kube_pod_status_phase{phase=~"Pending\|Running"} == 1)) / sum by (node) (kube_node_status_allocatable{resource="memory"})` |

**Pods and containers**

| Question | Query |
|---|---|
| CPU cores per pod (lab-verified metric) | `sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!=""}[5m]))` |
| CPU used vs requested | `sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!=""}[5m])) / sum by (namespace, pod) (kube_pod_container_resource_requests{resource="cpu"})` |
| Memory per pod (lab-verified metric) | `sum by (namespace, pod) (container_memory_working_set_bytes{container!=""})` |
| Containers above 80% of memory limit | `sum by (namespace, pod, container) (container_memory_working_set_bytes{container!=""}) / sum by (namespace, pod, container) (kube_pod_container_resource_limits{resource="memory"}) > 0.8` |
| Restarts in the last hour | `increase(kube_pod_container_status_restarts_total[1h]) > 0` |
| CrashLoopBackOff | `kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff"} == 1` |
| OOMKilled recently | `(kube_pod_container_status_last_terminated_reason{reason="OOMKilled"} == 1) and on (namespace, pod, container) (increase(kube_pod_container_status_restarts_total[1h]) > 0)` |
| OOM events (cAdvisor, lab-verified metric) | `increase(container_oom_events_total{container!=""}[1h]) > 0` |
| CPU throttling ratio (lab-verified metrics) | `sum by (namespace, pod, container) (rate(container_cpu_cfs_throttled_periods_total{container!=""}[5m])) / sum by (namespace, pod, container) (rate(container_cpu_cfs_periods_total{container!=""}[5m])) > 0.25` |
| Network receive per pod | `sum by (namespace, pod) (rate(container_network_receive_bytes_total{pod!=""}[5m]))` |
| Pods not running | `sum by (namespace, phase) (kube_pod_status_phase{phase=~"Pending\|Failed\|Unknown"}) > 0` |
| Deployments missing replicas | `kube_deployment_spec_replicas != kube_deployment_status_replicas_available` |

**Platform components**

| Question | Query |
|---|---|
| Flux reconcile errors (lab-verified metric) | `sum by (controller) (increase(controller_runtime_reconcile_errors_total[1h])) > 0` |
| Flux reconcile results (lab-verified: `success`, `error`, `requeue`, `requeue_after`) | `sum by (controller, result) (rate(controller_runtime_reconcile_total[15m]))` |
| Flux p95 reconcile time per kind (lab-verified metric) | `histogram_quantile(0.95, sum by (kind, le) (rate(gotk_reconcile_duration_seconds_bucket[15m])))` |
| Flux objects not Ready (needs KSM custom resource state) | `gotk_resource_info{ready="False"}` |
| Postgres instance up | `cnpg_collector_up == 0` |
| Postgres replication lag (seconds) | `max by (pod) (cnpg_pg_replication_lag)` |
| Envoy requests by status class (lab-verified) | `sum by (envoy_response_code_class) (rate(envoy_http_downstream_rq_xx{envoy_http_conn_manager_prefix="http-8080"}[5m]))` |
| Envoy p99 latency in ms (lab-verified) | `histogram_quantile(0.99, sum by (le) (rate(envoy_http_downstream_rq_time_bucket{envoy_http_conn_manager_prefix="http-8080"}[5m])))` |
| CoreDNS responses by rcode | `sum by (rcode) (rate(coredns_dns_responses_total[5m]))` |
| cloudflared HA connections (lab-verified, currently 4 per replica) | `cloudflared_tunnel_ha_connections` |
| cloudflared origin errors (lab-verified metric) | `rate(cloudflared_tunnel_request_errors[5m])` |
| Fluent Bit output errors | `sum by (pod) (rate(fluentbit_output_errors_total[5m]))` ([Fluent Bit metrics](https://docs.fluentbit.io/manual/administration/monitoring)) |
| VictoriaLogs ingestion | `sum(rate(vl_rows_ingested_total[5m]))` (see [`victorialogs.md`](victorialogs.md#11.2%20Monitoring%20VictoriaLogs%20itself)) |

**Scraping and VictoriaMetrics itself**

| Question | Query |
|---|---|
| What is down | `up == 0` |
| Series per job after relabeling | `sort_desc(sum by (job) (scrape_samples_post_metric_relabeling))` |
| Who is churning | `sort_desc(sum by (job) (sum_over_time(scrape_series_added[1h])))` |
| Scrapes close to timeout | `scrape_duration_seconds / scrape_timeout_seconds > 0.8` |
| Ingestion, active series, disk | see the table in [7.8](#7.8%20VictoriaMetrics'%20own%20metrics) |

Notes on the Envoy rows: the lab's proxy currently reports four HTTP connection managers (`admin`, `eg-ready-http`, `eg-stats-http`, `http-8080`). The readiness listener alone had about 49,000 requests, so always filter to the gateway listener (`http-8080` today; the name follows the Gateway listener). Envoy's `downstream_rq_time` is in [milliseconds](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_conn_man/stats).

## 9. Grafana

### 9.1 VictoriaMetrics as a Prometheus data source

VictoriaMetrics speaks the Prometheus query API, so Grafana's built-in [Prometheus data source](https://grafana.com/docs/grafana/latest/datasources/prometheus/configure/) works unchanged ([VictoriaMetrics Grafana integration](https://docs.victoriametrics.com/victoriametrics/integrations/grafana/)). Settings that matter:

| Setting | Value for this lab | Why |
|---|---|---|
| URL | `http://<vm-service>.monitoring.svc:8428` | The service name depends on the Helm release; to be confirmed after deployment |
| Scrape interval (`timeInterval`) | `30s` | Grafana's default is 15s; it drives `$__rate_interval` |
| Prometheus type / version | `Prometheus`, at least `2.24.x` | VictoriaMetrics recommends this so Grafana uses the efficient label-values API |
| Query timeout | default 60s | VictoriaMetrics cuts queries at 30s anyway (`-search.maxQueryDuration`) |
| HTTP method | POST (default) | Long queries |
| Custom query parameters | empty; `nocache=1` while debugging | Bypasses VictoriaMetrics' rollup cache ([troubleshooting](https://docs.victoriametrics.com/victoriametrics/troubleshooting/#unexpected-query-results)) |

Provisioned as code, using the field names from Grafana's [provisioning docs](https://grafana.com/docs/grafana/latest/administration/provisioning/):

```yaml
apiVersion: 1
datasources:
  - name: VictoriaMetrics
    uid: victoriametrics
    type: prometheus
    access: proxy
    url: http://<vm-service>.monitoring.svc:8428
    isDefault: true
    jsonData:
      timeInterval: 30s
      httpMethod: POST
      prometheusType: Prometheus
      prometheusVersion: 2.24.0
```

A fixed `uid` lets provisioned dashboards reference the data source reliably.

### 9.2 The optional VictoriaMetrics data source plugin

The [`victoriametrics-metrics-datasource`](https://grafana.com/grafana/plugins/victoriametrics-metrics-datasource/) plugin adds MetricsQL awareness, per-dashboard WITH templates, query tracing and a prettify button ([plugin docs](https://docs.victoriametrics.com/victoriametrics/integrations/grafana/datasource/)). Trade-offs:

| | Prometheus data source | VictoriaMetrics plugin |
|---|---|---|
| Installation | Built in | Plugin install in the Grafana chart |
| Community dashboards | Import as is | Need their data source switched |
| Grafana alerting | Supported | Not supported, per the plugin's FAQ |
| MetricsQL functions | Work (Grafana passes the text through), but the editor does not know them | Editor support, tracing, WITH templates |
| WITH templates in exported JSON | n/a | Not exported with the dashboard |

Both can coexist, pointing at the same URL.

### 9.3 Variables

Grafana's Prometheus [template variables](https://grafana.com/docs/grafana/latest/datasources/prometheus/template-variables/) come in types: label names, label values (optionally for a metric), metrics, query result, and the deprecated classic syntax `label_values(metric, label)`. Built-ins:

- `$__interval`: "calculated interval based on time range and panel width".
- `$__range`: the dashboard's time range, for example `1h`.
- `$__rate_interval`: `max($__interval + scrape_interval, 4 * scrape_interval)`, the right window for `rate()` and `increase()`.

```promql
label_values(kube_pod_info, namespace)                                    # variable: namespace
sum by (pod) (rate(container_cpu_usage_seconds_total{namespace=~"$namespace", container!=""}[$__rate_interval]))
```

VictoriaMetrics rounds label lookups to whole days and, without explicit `start`/`end`, looks only at the last day ([API enhancements](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#prometheus-querying-api-enhancements)), so a pod deleted yesterday may still appear in a variable today.

### 9.4 Community dashboards

IDs, owners, dates and revisions checked against the grafana.com API on 2026-11-21:

| ID | Name | Publisher | Last updated (revision) | Notes |
|---|---|---|---|---|
| [1860](https://grafana.com/grafana/dashboards/1860-node-exporter-full/) | Node Exporter Full | rfmoz | 2026-10 (rev 46) | The standard node dashboard; its variables come from `node_uname_info` (`job`, `nodename`, and `instance` shown as "node") |
| [10229](https://grafana.com/grafana/dashboards/10229-victoriametrics-single-node/) | VictoriaMetrics - single-node | VictoriaMetrics | 2026-11 (rev 61) | Official; linked from the [storage docs](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#storage) |
| [15757](https://grafana.com/grafana/dashboards/15757-kubernetes-views-global/) | Kubernetes / Views / Global | dotdc | 2025-02 (rev 43) | Part of a set from [dotdc/grafana-dashboards-kubernetes](https://github.com/dotdc/grafana-dashboards-kubernetes) |
| 15758, 15759, 15760 | Kubernetes / Views / Namespaces, Nodes, Pods | dotdc | 2026-03, 2025-11, 2026-09 (revs 46, 40, 41) | Same set |
| 15761, 15762 | Kubernetes / System / API Server, CoreDNS | dotdc | 2026-03, 2025-11 (revs 21, 22) | Same set |
| 13332 | kube-state-metrics-v2 | garysdevil | 2022-09 (rev 12) | Older |
| [20417](https://grafana.com/grafana/dashboards/20417) | CloudNativePG | CloudNativePG | 2025-04 (rev 4) | Official CNPG dashboard |
| 22084 | VictoriaLogs - single-node | VictoriaMetrics | 2026-10 (rev 12) | See [`victorialogs.md`](victorialogs.md#11.2%20Monitoring%20VictoriaLogs%20itself) |
| 14981 | CoreDNS | egg82 | 2021-09 (rev 2) | Old but popular |
| 16714 | Flux2 | jtyr | 2022-08 (rev 1) | Community; Flux's own dashboards live in [flux2-monitoring-example](https://github.com/fluxcd/flux2-monitoring-example) |
| 24460 | Envoy Gateway / Overview | adinhodovic | 2025-11 (rev 1) | Community |
| 17457, 24874 | Cloudflare Tunnels (cloudflared), Cloudflare Tunnel | tylerobrien, erfianugrah | 2022-11, 2026-02 (revs 6, 4) | Community |

Caveats: many Kubernetes dashboards assume the labels and job names produced by kube-prometheus-stack. With a hand-written scrape config, some panels may come up empty until labels match (to be confirmed after deployment). Pin the dashboard **revision** when provisioning so an upstream update cannot change your dashboards silently.

### 9.5 Provisioning dashboards from git

Grafana loads dashboards from files through a provider ([provisioning](https://grafana.com/docs/grafana/latest/administration/provisioning/)): `type: file`, `options.path`, `foldersFromFilesStructure`, `updateIntervalSeconds`, and `allowUiUpdates` (UI edits are stored in the database and overwritten by the next file change). The grafana-community chart 14.5.0 offers three ways to feed it, all found in its `values.yaml`:

| Option | How | Pros | Cons |
|---|---|---|---|
| `dashboards` with `gnetId` + `revision` (plus `dashboardProviders`) | The chart downloads the JSON from grafana.com when the pod starts; a `datasource:` key fills the data source input | Tiny git diff; pinned revisions | Needs internet at pod start; JSON not reviewable in git |
| JSON files in git as ConfigMaps labelled `grafana_dashboard`, with `sidecar.dashboards.enabled: true` | A sidecar watches ConfigMaps (optionally across namespaces, `searchNamespace`) and writes them into the provider path; `folderAnnotation` sets folders | Fully reviewable; works offline; Flux can generate ConfigMaps from files with Kustomize | JSON files are large; data source references must be fixed up |
| `dashboardsConfigMaps` | Map a provider to existing ConfigMaps | Simple | Less flexible than the sidecar |

Data sources follow the same pattern: the chart's `datasources` value, or ConfigMaps labelled `grafana_datasource` with `sidecar.datasources.enabled`. The lab's decision is "datasources and dashboards from git"; which of these mechanisms to use is still open.

## 10. The victoria-metrics-single Helm chart

### 10.1 What it renders

Everything below comes from inspecting the 0.51.0 chart tarball ([chart docs](https://docs.victoriametrics.com/helm/victoria-metrics-single/)):

- A **StatefulSet** (`server.mode: statefulSet`; `deployment` is the alternative), one replica, with a PVC from a volume claim template: 16Gi, `ReadWriteOnce`, `storageClassName: ""` (the cluster default, `local-path` in this lab), mounted at `/storage`.
- A **Service**. With the default naming it is headless (`clusterIP: None`), port 8428.
- A **ServiceAccount** with its token mounted.
- When `server.scrape.enabled: true`: a ConfigMap `<fullname>-scrapeconfig` with key `scrape.yml`, mounted at `/scrapeconfig`, the flag `-promscrape.config=/scrapeconfig/scrape.yml`, and the ClusterRole shown in [5.7](#5.7%20MicroK8s%20specifics).
- Readiness (`httpGet`) and liveness (`tcpSocket`) probes, `terminationGracePeriodSeconds: 60`, and security contexts enabled.
- Optional, off by default: Ingress, HTTPRoute (`server.route`), ServiceMonitor, NetworkPolicy, PodDisruptionBudget, vmbackupmanager (Enterprise).

Add the repository with `helm repo add vm https://victoriametrics.github.io/helm-charts/`, or use `oci://ghcr.io/victoriametrics/helm-charts/victoria-metrics-single`.

### 10.2 The values that matter

| Value | Default | Effect |
|---|---|---|
| `server.retentionPeriod` | `1` (month) | `-retentionPeriod`; accepts `30d` |
| `server.persistentVolume.enabled` / `.size` / `.storageClassName` | `true` / `16Gi` / `""` | Storage |
| `server.persistentVolume.existingClaim` | `""` | Bring your own PVC |
| `server.resources` | `{}` | No requests or limits by default |
| `server.extraArgs` | `envflag.enable`, `envflag.prefix: VM_`, `loggerFormat: json` | Any flag, written without the leading dash |
| `server.nodeSelector`, `server.affinity`, `server.tolerations` | empty | Placement |
| `server.scrape.enabled` | `false` | Turns on the built-in scraper |
| `server.scrape.config` | `global.scrape_interval: 15s` plus eight jobs | The whole scrape file |
| `server.scrape.extraScrapeConfigs` | `[]` | Jobs appended to `scrape_configs` |
| `server.scrape.configMap` | `""` | Use your own ConfigMap (key `scrape.yml`) instead |
| `server.relabel.enabled` / `.config` / `.configMap` | off | `-relabelConfig` for all ingested data |
| `server.service.*`, `server.ingress.*`, `server.route.*` | ClusterIP, off, off | Exposure |
| `rbac.create` | `true` | ClusterRole (only rendered with scraping on) |

### 10.3 How `server.scrape` works, and its default jobs

`templates/scrape-configmap.yaml` takes `server.scrape.config`, concatenates `extraScrapeConfigs` onto its `scrape_configs`, and writes the result to the ConfigMap. So there are two ways to customise: keep the defaults and append with `extraScrapeConfigs`, or replace `server.scrape.config.scrape_configs` with your own full list (or point `server.scrape.configMap` at your own ConfigMap).

The default jobs and what to watch out for:

| Job | Discovers | Notes |
|---|---|---|
| `victoriametrics` | static `localhost:8428` | Self-monitoring |
| `kubernetes-apiservers` | endpoints of `default/kubernetes`, port name `https` | Works on MicroK8s (port 16443); about 71,000 series in this lab |
| `kubernetes-nodes` | role `node`, kubelet `/metrics` | `insecure_skip_verify: true`; labelmap of all node labels; on `msi` this duplicates the API server's series (see [5.7](#5.7%20MicroK8s%20specifics)) |
| `kubernetes-nodes-cadvisor` | role `node`, `/metrics/cadvisor` | `honor_timestamps: false`; adds a `metrics_path` label |
| `kubernetes-service-endpoints` | role `endpoints`, services annotated `prometheus.io/scrape` | Requires the port annotation to equal a declared container port ([4.5](#4.5%20Annotation-based%20scraping)); picks up CoreDNS |
| `kubernetes-service-endpoints-slow` | same, `prometheus.io/scrape_slow` | 5m interval, 30s timeout |
| `kubernetes-services` | role `service`, annotated `prometheus.io/probe` | Sends probes to an address literally named `blackbox`; useless without a blackbox exporter |
| `kubernetes-pods` | role `pod`, annotated `prometheus.io/scrape` | Picks up Flux and Envoy; misses cloudflared today |

**Reloading.** When Flux updates the values, Helm updates the ConfigMap, and Kubernetes eventually projects the new file into the pod: the delay "can be as long as the kubelet sync period + cache propagation delay" ([ConfigMaps](https://kubernetes.io/docs/concepts/configuration/configmap/#mounted-configmaps-are-updated-automatically)). The chart mounts the whole volume (not a `subPath`), so updates do arrive. But VictoriaMetrics only re-reads the file on restart, `SIGHUP`, a request to `/-/reload`, or periodically if `-promscrape.configCheckInterval` is set (off by default; [configuration update](https://docs.victoriametrics.com/victoriametrics/vmagent/#configuration-update)). Setting `server.extraArgs."promscrape.configCheckInterval": 30s` makes scrape config changes apply without a restart.

### 10.4 An illustrative values file

This shows the shape of the lab's decided parameters. It is an example, not a decision: sizes, resources and the scrape config are open items ([14.4](#14.4%20Open%20questions,%20to%20be%20confirmed%20after%20deployment)).

```yaml
server:
  retentionPeriod: 30d
  nodeSelector:
    kubernetes.io/hostname: msi
  persistentVolume:
    enabled: true
    storageClassName: local-path
    size: 20Gi
  resources:
    requests:
      cpu: 100m
      memory: 256Mi
    limits:
      memory: 1Gi
  extraArgs:
    envflag.enable: true
    envflag.prefix: VM_
    loggerFormat: json
    promscrape.configCheckInterval: 30s
  scrape:
    enabled: true
    config:
      global:
        scrape_interval: 30s
        scrape_timeout: 10s
      scrape_configs: []
```

`local-path` does not enforce PVC sizes (an earlier lab decision notes "no size enforcement"), so `size` is documentation only; the real limit is the node's disk, which is why `vm_free_disk_space_bytes` and node-exporter's filesystem metrics matter. The lab's `local-path` StorageClass is patched to `reclaimPolicy: Retain` (`infrastructure/controllers/local-path.yaml`), so uninstalling the release or deleting the PVC keeps the data folder on `msi` until the PV is cleaned up.

## 11. Operations

### 11.1 Capacity planning

The VictoriaMetrics method is empirical: run the real workload for a day, measure the size of `-storageDataPath`, and extrapolate; "if `-storageDataPath` directory size becomes 10GB after a day-long test run ... it will need at least `10GB*100=1TB` of disk space for `-retentionPeriod=100d`" ([capacity planning](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#capacity-planning)). Before deployment, Prometheus' formula gives a first guess: `needed_disk_space = retention_time_seconds * ingested_samples_per_second * bytes_per_sample` ([storage](https://prometheus.io/docs/prometheus/latest/storage/)).

An estimate for this lab from the measured series counts in [2.6](#2.6%20Cardinality%20and%20churn). node-exporter, kube-state-metrics, CloudNativePG, Fluent Bit and VictoriaLogs are not running yet, so they are excluded; the totals are lower bounds.

| Scenario | Active series (known part) | Samples/s at 30 s | Samples in 30 days | Disk at 1 byte/sample |
|---|---|---|---|---|
| Chart defaults (API server scraped twice on `msi`, all buckets kept) | about 155,000 | about 5,200 | about 13.4 billion | about 13 GB, up to about 27 GB at the monthly worst case |
| Lean (duplicates and the four largest bucket families dropped) | about 40,000 | about 1,300 | about 3.5 billion | about 3.5 GB, up to about 7 GB |

The 1 byte/sample figure is an assumption between Prometheus' "1-2 bytes" and VictoriaMetrics' better compression claims; the index comes on top. Replace this table with real numbers (`sum(vm_data_size_bytes)` after 24 h) once deployed. For memory there is no documented per-series formula: watch `process_resident_memory_bytes` against `vm_available_memory_bytes` and the slow-insert ratio, and keep the recommended 50% headroom. The lab's draft memory budget of 150 to 300 Mi for VictoriaMetrics is plausible for the lean scenario and is to be confirmed after deployment.

### 11.2 Troubleshooting playbook

Start with the [general checklist](https://docs.victoriametrics.com/victoriametrics/troubleshooting/): read the logs (`kubectl -n monitoring logs <pod>`), prefer default flags, check for a newer release.

**A target is down (`up == 0`).** Open `/targets` and read the last error.

| Error looks like | Usual cause | Fix |
|---|---|---|
| `connection refused` | Wrong port or address, process not listening on the pod IP | Check the container port and the exporter's listen address (cloudflared needs `0.0.0.0`) |
| `401` / `403` | Token missing, or identity lacks `nodes/metrics` or non-resource `/metrics` | Check `bearer_token_file` and the ClusterRole (matters once RBAC is on) |
| `x509: certificate signed by unknown authority` / `doesn't contain any IP SANs` | Wrong CA or address not in the certificate | Use the ServiceAccount `ca.crt`, scrape the node InternalIP, or `insecure_skip_verify: true` as a last resort |
| `context deadline exceeded` | Slow or huge response | Raise `scrape_timeout` (at most the interval) or trim the exporter |
| response too big | Above `-promscrape.maxScrapeSize` (16 MiB) | Raise `max_scrape_size` for that job, or drop metrics at the source |
| `404` | Wrong `metrics_path` | Fix the path annotation or job |

To test from inside the cluster: `kubectl -n monitoring run tmp --rm -it --image=curlimages/curl -- curl -s http://<pod-ip>:<port>/metrics | head`.

**A target is missing from `/targets` entirely.** Find it on `/service-discovery`; if it is listed as dropped, click `debug` and see which rule dropped it (usually the annotation and port checks of [4.5](#4.5%20Annotation-based%20scraping)). If it is not discovered at all, check SD errors in the logs and the RBAC for `pods`, `endpointslices` and `nodes`.

**The target is up but a series is missing.**

1. Compare `scrape_samples_scraped` with `scrape_samples_post_metric_relabeling` for that target: a drop rule may be eating it.
2. Search broadly: `{__name__=~".*partial_name.*"}` or `count by (__name__) ({job="x"})`; the labels may differ from what you expect.
3. Remember the 30 s `-search.latencyOffset` and the [query latency](https://docs.victoriametrics.com/victoriametrics/keyconcepts/#query-latency) rules: brand-new data takes a minute to appear.
4. Use vmui's **Raw Query** tab to see what is actually stored, then simplify the query step by step ([unexpected query results](https://docs.victoriametrics.com/victoriametrics/troubleshooting/#unexpected-query-results)).

**High cardinality or churn.**

1. Cardinality explorer, or `curl "$VM/api/v1/status/tsdb?topN=10"`, optionally with `focusLabel=job`.
2. `sort_desc(sum by (job) (sum_over_time(scrape_series_added[1h])))` and `increase(vm_new_timeseries_created_total[24h])` for churn.
3. `curl "$VM/internal/log_new_series?seconds=60"` logs every new series for a minute ([troubleshooting](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#troubleshooting)).
4. If the index share of disk (`sum(vm_data_size_bytes{type=~"indexdb/.+"}) / sum(vm_data_size_bytes)`) is above 0.5, churn is likely ([too much disk](https://docs.victoriametrics.com/victoriametrics/troubleshooting/#too-much-disk-space-used)).
5. Fix with `metric_relabel_configs` (`drop`, `labeldrop`), then guard with `series_limit` or `-storage.maxHourlySeries`.

**Slow queries.** Slow ones are logged above 5 s (`-search.logSlowQueryDuration`). Find them in vmui's **Top queries**, run them with **Trace query**, and look for accidental subqueries, regex selectors over everything, and long windows (`avg_over_time(up[30d])` reads 30 days of raw samples each time). Remedies from the [slow queries guide](https://docs.victoriametrics.com/victoriametrics/troubleshooting/#slow-queries): narrow selectors, shorter windows, recording rules, more CPU.

**OOMKilled.** `kubectl -n monitoring describe pod <pod>` shows `Last State: Terminated, Reason: OOMKilled`. The [three usual causes](https://docs.victoriametrics.com/victoriametrics/troubleshooting/#out-of-memory-errors): hand-tuned flags (remove them), unexpectedly heavy queries (limit with `-search.maxMemoryPerQuery`, `-search.maxUniqueTimeseries`), and too little headroom for the active series (raise the limit or cut cardinality).

**Disk full.** `vm_free_disk_space_bytes` falling; below `-storage.minFreeDiskSpaceBytes` (100 MB) the storage "stops accepting new data". Check for forgotten snapshots (`/snapshot/list`, then `/snapshot/delete`), shorten retention (deletion is eventual), and remember that merges need free space. On `local-path` the volume shares `msi`'s disk with everything else, so alert on node filesystems too.

### 11.3 Upgrades

"It is safe upgrading VictoriaMetrics to new versions unless release notes say otherwise", skipping versions is also safe unless noted, and so is downgrading ([how to upgrade](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#how-to-upgrade-victoriametrics)). The procedure is a graceful `SIGINT`, wait, start the new binary; in Kubernetes that is simply a pod restart within the chart's 60 s grace period. Practical rules:

- Read the [app changelog](https://docs.victoriametrics.com/victoriametrics/changelog/) and the [chart changelog](https://docs.victoriametrics.com/helm/victoria-metrics-single/changelog/) before bumping. Example of a note that matters: v1.133.0 warned that the per-partition index upgrade "requires registering all active time series. Expect slow down of data ingestion and queries during upgrade roll-out."
- With one replica, every upgrade leaves a gap of roughly a minute in the data.
- LTS lines (currently v1.148.x and v1.136.x) are for Enterprise; community users are "advised to regularly upgrade" to the latest release ([LTS releases](https://docs.victoriametrics.com/victoriametrics/lts-releases/)).
- Bump one chart at a time through Flux, and check `/targets` and the dashboards afterwards.

### 11.4 Backups

- **Instant snapshots**: `curl $VM/snapshot/create` returns a name; snapshots live in `<storageDataPath>/snapshots` and are hard links, so they cost nothing at first but pin old parts later. Do not `rm` or `cp` them; use `/snapshot/delete` and vmbackup ([snapshots](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#how-to-work-with-snapshots)). `-snapshotsMaxAge` cleans up automatically.
- **vmbackup** copies a snapshot to S3, GCS, Azure Blob, S3-compatible storage (MinIO, Ceph) or a local path outside `-storageDataPath`, incrementally, and can resume ([vmbackup](https://docs.victoriametrics.com/victoriametrics/vmbackup/)). For Kubernetes the docs recommend a sidecar in the same pod. The chart's `values.yaml` shows vmrestore as an init container for restores.
- **Restore**: stop VictoriaMetrics, run vmrestore into `-storageDataPath`, start.

The lab has no metrics backup decided. Whether 30 days of metrics are worth backing up at all is an open question.

### 11.5 Watching the watcher

A single VictoriaMetrics cannot alert about its own death. Until alerting exists, the official dashboard (10229) plus a glance at `up` covers it. VictoriaMetrics publishes recommended alert rules for its components in [deployment/docker](https://github.com/VictoriaMetrics/VictoriaMetrics/tree/master/deployment/docker); even without alerting, they are a good list of what to watch.

## 12. Alerting overview

The lab has no alerting yet. This section explains the pieces so the later decision is informed.

**Concepts.** An alerting rule is a query plus a duration (`for`): when the query returns series continuously for that long, the alert fires, carrying labels (for routing) and annotations (for humans). In the Prometheus model, rules send alerts to Alertmanager, which "manages those alerts, including silencing, inhibition, aggregation and sending out notifications" ([alerting overview](https://prometheus.io/docs/alerting/latest/overview/)).

**Option 1: vmalert and Alertmanager.**

```mermaid
flowchart LR
    R["rules.yml<br/>(git)"] --> VA["vmalert"]
    VA -->|"-datasource.url: queries"| VM[("VictoriaMetrics")]
    VA -->|"-notifier.url: alerts"| AM["Alertmanager"]
    AM --> N["email, chat, webhook"]
    VA -->|"-remoteWrite.url: recording rules,<br/>alert state"| VM
    VM -->|"-vmalert.proxyURL"| VA
```

vmalert executes Prometheus-format rules "against configured `-datasource.url`", relies on Alertmanager "configured via `-notifier.url`", and persists recording-rule results via `-remoteWrite.url` ([vmalert](https://docs.victoriametrics.com/victoriametrics/vmalert/)). With `-vmalert.proxyURL` on the single-node, vmalert's rules show up in vmui and in Grafana's alerting UI ([vmalert proxy](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/#vmalert)). An illustrative rules file:

```yaml
groups:
  - name: lab-basics
    rules:
      - alert: TargetDown
        expr: up == 0
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.job }} target {{ $labels.instance }} is down"
      - alert: RootDiskFullIn24h
        expr: predict_linear(node_filesystem_avail_bytes{mountpoint="/"}[6h], 24 * 3600) < 0
        for: 30m
      - alert: PodCrashLooping
        expr: increase(kube_pod_container_status_restarts_total[30m]) > 3
      - record: namespace:container_cpu_usage:rate5m
        expr: sum by (namespace) (rate(container_cpu_usage_seconds_total{container!=""}[5m]))
```

**Option 2: Grafana alerting.** Grafana evaluates its own rules: an alert rule "consists of one or more queries and expressions", contact points "determine the notification message and where notifications are sent", and notification policies route alerts "to contact points via label matching" ([fundamentals](https://grafana.com/docs/grafana/latest/alerting/fundamentals/)). It works with the Prometheus-type data source; the VictoriaMetrics plugin does not support alerting.

| | vmalert + Alertmanager | Grafana alerting |
|---|---|---|
| Extra pods | Two | None |
| Rules as code | Plain Prometheus rule files | Grafana provisioning |
| Recording rules | Yes | Grafana can write recording rules to Prometheus-compatible targets (not verified for this setup) |
| Works if Grafana is down | Yes | No |
| Reuse community rule sets | Directly | Needs conversion |

## 13. Hands-on labs

Run these after deployment. Every lab assumes namespace `monitoring` and this setup in one terminal:

```bash
kubectl -n monitoring get svc,pods
export VM_SVC=<victoriametrics service name from the list above>
kubectl -n monitoring port-forward svc/$VM_SVC 8428:8428
```

and in a second terminal `export VM=http://localhost:8428`. Labs 1 to 9 only read; labs 10 and 13 create things and say how to clean up.

**Lab 1: Look at the flags.** `kubectl -n monitoring get pod <vm-pod> -o jsonpath='{.spec.containers[0].args}'`. Expected: `--retentionPeriod=30d`, `--storageDataPath=/storage`, `--promscrape.config=/scrapeconfig/scrape.yml`, `--envflag.enable`, `--envflag.prefix=VM_`, `--loggerFormat=json` and the HTTP listen address. The chart writes flags with two dashes (its `vm.arg` helper); VictoriaMetrics accepts one or two, and this guide uses one.

**Lab 2: Read an exposition.** `curl -s $VM/metrics | grep -E '^vm_rows_inserted_total|^vm_free_disk_space_bytes|^vm_rows_read_per_query_bucket' | head`. Expected: a counter, a gauge and `vmrange` histogram buckets, and no `# TYPE` lines, because VictoriaMetrics hides metadata by default.

**Lab 3: The targets page.** Open `http://localhost:8428/targets`. Expected: one row per target with `state`, `last error`, `duration` and `samples`; every lab component from [14.2](#14.2%20What%20gets%20scraped) that is configured shows `up`.

**Lab 4: Why was this dropped?** Open `http://localhost:8428/service-discovery`, find a dropped target (for example a Flux pod's `healthz` port 9440), click `debug`. Expected: a step-by-step view ending at the rule that dropped it.

**Lab 5: First queries.** In vmui: `up`, then `count by (job) (up)`, then `sort_desc(sum by (job) (scrape_samples_post_metric_relabeling))`. Expected: the per-job sample counts roughly match the series counts in [2.6](#2.6%20Cardinality%20and%20churn) for jobs that exist there.

**Lab 6: Counters.** Graph `node_cpu_seconds_total{mode="idle"}` (an ever-rising line), then `rate(node_cpu_seconds_total{mode="idle"}[5m])` (idle cores per CPU, between 0 and 1), then `sum by (node) (...)`. Compare `increase(kube_pod_container_status_restarts_total[24h])` with `increase_prometheus(kube_pod_container_status_restarts_total[24h])`. Expected: whole numbers versus occasional fractions.

**Lab 7: Raw samples and staleness.** Raw Query tab, `up{job="<kubelet job>"}`, last 10 minutes. Expected: about 20 samples per series, 30 s apart. Then switch to Query for the same range and note that values are filled between samples.

**Lab 8: Cardinality.** Explore, then Cardinality. Expected: API server bucket metrics near the top unless you dropped them. Repeat with the API: `curl -s "$VM/api/v1/status/tsdb?topN=5&focusLabel=job" | jq '.data.seriesCountByFocusLabelValue'`.

**Lab 9: Histograms.** `histogram_quantile(0.99, sum by (le) (rate(coredns_dns_request_duration_seconds_bucket[5m])))`, then `sum(rate(coredns_dns_request_duration_seconds_bucket[5m])) by (le)` and look at the heatmap. Then the VictoriaMetrics flavour: `histogram_quantile(0.99, sum(increase(vm_rows_read_per_query_bucket[1h])) by (vmrange))`. Expected: a p99 in milliseconds for DNS, and a heatmap for both.

**Lab 10: Break something on purpose.** In a scratch namespace:

```bash
kubectl create namespace scratch
kubectl -n scratch run crasher --image=busybox --restart=Always -- sh -c 'sleep 5; exit 1'
kubectl -n scratch run hog --image=busybox --restart=Always --overrides='{"spec":{"containers":[{"name":"hog","image":"busybox","command":["sh","-c","head -c 200m /dev/zero | tail"],"resources":{"limits":{"memory":"32Mi"}}}]}}'
```

Expected within a few minutes: `increase(kube_pod_container_status_restarts_total{namespace="scratch"}[10m]) > 0` for both, `kube_pod_container_status_waiting_reason{namespace="scratch",reason="CrashLoopBackOff"} == 1`, `kube_pod_container_status_last_terminated_reason{namespace="scratch",reason="OOMKilled"} == 1` for `hog`, and `container_oom_events_total{namespace="scratch"}` rising (`tail` buffers its input in memory; if it is not killed, raise `200m`). Clean up: `kubectl delete namespace scratch`. The series stay queryable until retention removes them.

**Lab 11: Drop a metric at scrape time.** In git, add to the API server job:

```yaml
metric_relabel_configs:
  - action: drop_metrics
    regex: apiserver_request_body_size_bytes_bucket
```

After Flux applies it and the config reloads, expected: `scrape_samples_post_metric_relabeling{job="<apiserver job>"}` falls by about 7,200 while `scrape_samples_scraped` stays the same. Revert if you want the data back.

**Lab 12: Query API and tracing.**

```bash
curl -s "$VM/api/v1/query" --data-urlencode 'query=sum(rate(container_cpu_usage_seconds_total{container!=""}[5m]))' -d trace=1 | jq '.data.result, .trace.duration_msec'
curl -s "$VM/api/v1/export" -d 'match[]=up' -d 'start=-10m' | head -3
```

Expected: a result plus a trace duration in milliseconds, then raw samples as JSON lines.

**Lab 13: Snapshot drill.** `curl -s $VM/snapshot/create`, `curl -s $VM/snapshot/list`, query `vm_snapshots` (1), then `curl -s "$VM/snapshot/delete?snapshot=<name>"` and check `vm_snapshots` returns to 0.

**Lab 14: Grafana.** Import dashboard 1860 against the VictoriaMetrics data source. In a panel's query inspector, check the `step` and the window that `$__rate_interval` produced. Expected: at least `2m`, because 4 x 30 s = 120 s; if you see `1m`, the data source's scrape interval is still 15 s.

## 14. How this lab uses it

### 14.1 The decided design

From the lab's decision log (2026-11-20), not deployed yet:

- **One** single-node VictoriaMetrics (`victoria-metrics-single` 0.51.0, v1.156.0) in namespace `monitoring`, **scraping targets itself** with `-promscrape.config`. No vmagent, no operator.
- node-exporter as a DaemonSet (chart 5.2.0) and kube-state-metrics (chart 9.0.1).
- Retention **30 days**, scrape interval **30 s**. No alerting for now. No metrics-server.
- Data on `msi` (local-path storage).
- Grafana (grafana-community/grafana 14.5.0) reads VictoriaMetrics as a **Prometheus-type data source**; data sources and dashboards come from git.
- Logs go to VictoriaLogs via Fluent Bit, described in [`victorialogs.md`](victorialogs.md#16.%20How%20this%20lab%20uses%20it); the collector itself (including scraping its metrics) is covered in [`fluentbit.md`](fluentbit.md).

```mermaid
flowchart TB
    subgraph msi["msi (control plane, 12 CPU, 15 GiB)"]
        VM[("VictoriaMetrics single<br/>30d, 30s, local-path PV")]
        G["Grafana"]
        KL1["kubelet + kubelite<br/>API server :16443"]
        NE1["node-exporter"]
    end
    subgraph dell["dell (worker, 8 CPU, 7 GiB)"]
        KL2["kubelet :10250"]
        NE2["node-exporter"]
    end
    KSM["kube-state-metrics"]
    APPS["Flux, Envoy Gateway, CoreDNS, cloudflared,<br/>CloudNativePG, Fluent Bit, VictoriaLogs"]
    VM -->|scrape| KL1
    VM -->|scrape| KL2
    VM -->|scrape| NE1
    VM -->|scrape| NE2
    VM -->|scrape| KSM
    VM -->|scrape| APPS
    G -->|"PromQL / MetricsQL"| VM
```

### 14.2 What gets scraped

| Target | How it can be discovered | Endpoint | State today (lab-verified 2026-11-20 unless marked) |
|---|---|---|---|
| VictoriaMetrics | static | `localhost:8428/metrics` | n/a |
| kubelet | role `node` | `https://<node-ip>:10250/metrics` | Token auth works, TLS verifiable; `msi` returns about 71,000 series (duplicates) |
| cAdvisor | role `node` | `.../metrics/cadvisor` | 4,481 + 1,544 series |
| API server | `default/kubernetes` endpoints or endpointslice, port `https` | `https://10.10.1.10:16443/metrics` | 71,061 series |
| node-exporter | role `pod`, container `node-exporter`, port name `metrics` | `:9100/metrics` on the node IP | Not deployed; chart sets no annotations |
| kube-state-metrics | role `pod`, container `kube-state-metrics`, port 8080 (as in VictoriaMetrics' [example](https://docs.victoriametrics.com/victoriametrics/scrape_config_examples/#discovering-and-scraping-kube-state-metrics-in-kubernetes)) | `:8080/metrics` | Not deployed; Service annotated `scrape` only |
| Flux controllers (4) | pod annotations (present) | `:8080/metrics` | 405 series for kustomize-controller |
| Envoy Gateway controller | pod annotations (present) | `:19001/metrics` | Annotated |
| Envoy proxy | pod annotations (present) | `:19001/stats/prometheus` | 1,724 series |
| CoreDNS | `kube-dns` Service annotations (present) | `:9153/metrics` | Answering on the pod IP |
| cloudflared (2) | needs a dedicated job or a declared port | `:2000/metrics` | 208 series each; no container port, no annotations |
| CloudNativePG instances / operator | dedicated job on port name `metrics` | `:9187/metrics` / `:8080/metrics` ([CNPG monitoring](https://github.com/cloudnative-pg/cloudnative-pg/blob/main/docs/src/monitoring.md)) | Not deployed |
| Fluent Bit | to be confirmed | `:2020/api/v2/metrics/prometheus` ([Fluent Bit](https://docs.fluentbit.io/manual/administration/monitoring)) | Not deployed |
| VictoriaLogs | to be confirmed | `:9428/metrics` ([docs](https://docs.victoriametrics.com/victorialogs/#monitoring)) | Not deployed |

### 14.3 A scrape config sketch for discussion

Not a decision; it shows how the pieces of this guide combine. Each choice in it corresponds to an open question in 14.4.

```yaml
global:
  scrape_interval: 30s
  scrape_timeout: 10s
scrape_configs:
  - job_name: victoriametrics
    static_configs:
      - targets: ["localhost:8428"]

  - job_name: kubelet
    scheme: https
    bearer_token_file: /var/run/secrets/kubernetes.io/serviceaccount/token
    tls_config:
      ca_file: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
    kubernetes_sd_configs:
      - role: node
    relabel_configs:
      - source_labels: [__meta_kubernetes_node_name]
        target_label: node
    metric_relabel_configs:
      - if: '{__name__=~"(apiserver|etcd|scheduler)_.+"}'
        action: drop

  - job_name: cadvisor
    scheme: https
    bearer_token_file: /var/run/secrets/kubernetes.io/serviceaccount/token
    tls_config:
      ca_file: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
    metrics_path: /metrics/cadvisor
    honor_timestamps: false
    kubernetes_sd_configs:
      - role: node
    relabel_configs:
      - source_labels: [__meta_kubernetes_node_name]
        target_label: node

  - job_name: apiserver
    scheme: https
    bearer_token_file: /var/run/secrets/kubernetes.io/serviceaccount/token
    tls_config:
      ca_file: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
    kubernetes_sd_configs:
      - role: endpointslice
        namespaces:
          names: [default]
    relabel_configs:
      - source_labels: [__meta_kubernetes_service_name, __meta_kubernetes_endpointslice_port_name]
        regex: kubernetes;https
        action: keep
    metric_relabel_configs:
      - action: drop_metrics
        regex:
          - apiserver_request_duration_seconds_bucket
          - apiserver_request_sli_duration_seconds_bucket
          - apiserver_request_body_size_bytes_bucket
          - etcd_request_duration_seconds_bucket

  - job_name: node-exporter
    kubernetes_sd_configs:
      - role: pod
        namespaces:
          names: [monitoring]
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_container_name, __meta_kubernetes_pod_container_port_name]
        regex: node-exporter;metrics
        action: keep
      - source_labels: [__meta_kubernetes_pod_node_name]
        target_label: node

  - job_name: kube-state-metrics
    kubernetes_sd_configs:
      - role: pod
        namespaces:
          names: [monitoring]
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_container_name, __meta_kubernetes_pod_container_port_number]
        regex: kube-state-metrics;8080
        action: keep

  - job_name: annotated-pods
    kubernetes_sd_configs:
      - role: pod
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_scrape]
        regex: "true"
        action: keep
      - action: keep_if_equal
        source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_port, __meta_kubernetes_pod_container_port_number]
      - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_path]
        regex: (.+)
        target_label: __metrics_path__
      - source_labels: [__meta_kubernetes_namespace]
        target_label: namespace
      - source_labels: [__meta_kubernetes_pod_name]
        target_label: pod

  - job_name: coredns
    kubernetes_sd_configs:
      - role: endpointslice
        namespaces:
          names: [kube-system]
    relabel_configs:
      - source_labels: [__meta_kubernetes_service_name, __meta_kubernetes_endpointslice_port_name]
        regex: kube-dns;metrics
        action: keep
      - source_labels: [__meta_kubernetes_pod_name]
        target_label: pod

  - job_name: cloudflared
    kubernetes_sd_configs:
      - role: pod
        namespaces:
          names: [cloudflared]
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_ip]
        replacement: $1:2000
        target_label: __address__
      - source_labels: [__meta_kubernetes_pod_name]
        target_label: pod
```

Points to notice: the kubelet job drops the control-plane families that kubelite duplicates; the API server job drops the four largest bucket families (losing API latency percentiles); the KSM job adds no `namespace`/`pod` labels; `annotated-pods` is a trimmed version of the chart's job; cloudflared is scraped without changing its Deployment. CloudNativePG, Fluent Bit and VictoriaLogs jobs would be added once their pods and ports exist. The `endpointslice` meta label names come from the [Prometheus reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#kubernetes_sd_config). All of it is to be confirmed after deployment on `/targets` and `/service-discovery`.

### 14.4 Open questions, to be confirmed after deployment

1. **Control-plane duplicates on `msi`.** Keep the API server job and drop control-plane families from the kubelet job (sketch), or the reverse, or keep the chart's defaults and accept about 70,000 duplicate series.
2. **API server buckets.** Drop the largest histogram bucket families (saves about 45,000 series, loses latency percentiles), keep them, or drop only some.
3. **Chart default jobs or hand-written jobs.** The defaults miss node-exporter, kube-state-metrics (without a port annotation) and cloudflared, and duplicate the control plane.
4. **cloudflared.** Dedicated job (sketch) or declare `containerPort: 2000` and annotations in its Deployment.
5. **Flux object readiness.** Add a custom resource state config to kube-state-metrics for `gotk_resource_info`, or rely on controller metrics only.
6. **kube-state-metrics collectors.** Trim the default list (`collectorsExclude`) or keep it.
7. **node-exporter mount excludes.** Extend the regex for `/var/snap/microk8s/...` paths after seeing what appears.
8. **TLS to the kubelet.** `insecure_skip_verify: false` verified from outside the cluster; confirm from the pod.
9. **RBAC.** After `microk8s enable rbac`, confirm the API server enforces the ClusterRole, and check whether the kubelet stays on `AlwaysAllow` (today any valid token may use the whole kubelet API).
10. **Reload behaviour.** Set `promscrape.configCheckInterval` or rely on restarts.
11. **Deduplication** on or off.
12. **Resources and disk.** Requests and limits for VictoriaMetrics; measure `sum(vm_data_size_bytes)` after 24 h and compare with [11.1](#11.1%20Capacity%20planning). The decision log notes 2 TB of SSD being added (1 TB per node); where the local-path data directory lives after that is open.
13. **PVC metrics.** Whether `kubelet_volume_stats_*` exist for local-path volumes (no PVCs exist today to check).
14. **Grafana.** Which provisioning mechanism, and whether to add the VictoriaMetrics plugin next to the Prometheus data source.
15. **Dashboards.** Which community dashboards work with the chosen labels and job names.
16. **Backups** of metrics: none, snapshots, or vmbackup to object storage once a bucket exists.

### 14.5 The rejected alternative: victoria-metrics-k8s-stack

The [victoria-metrics-k8s-stack](https://docs.victoriametrics.com/helm/victoria-metrics-k8s-stack/) chart (0.98.1 at the time of writing, bundling VictoriaMetrics v1.156.0) installs the VictoriaMetrics operator plus custom resources for VMSingle or VMCluster, VMAgent, VMAlert and VMAlertmanager, with Grafana, node-exporter and kube-state-metrics as subcharts. It ships scrape objects for the kubelet, API server, CoreDNS, etcd, scheduler, controller manager and kube-proxy, and "installs bunch of dashboards and recording rules from kube-prometheus project"; by default a "sync-job downloads dashboards and rules from public URLs (GitHub raw content) at deploy time".

| | Chosen: single-node chart scraping itself | Rejected: k8s-stack |
|---|---|---|
| Moving parts | One StatefulSet plus two exporters | Operator, CRDs, VMSingle, VMAgent, VMAlert, Alertmanager, sync job |
| Memory | Lower; the decision log estimated the operator and vmagent at about 100 to 150 Mi extra | Higher |
| Dashboards and rules | Chosen by hand from grafana.com and git | Ready on day one |
| Scrape config | Hand-written, every line understood | Generated from CRDs; needs tuning for MicroK8s quirks such as the duplicated control-plane metrics (to be confirmed) |
| Alerting | Added later (vmalert or Grafana) | Included |
| Learning value | High: this guide maps one to one onto the config | Lower: the operator hides the scrape config |
| GitOps | Values and one ConfigMap | Values plus many CRs; operator upgrades to manage |
| Network at deploy | No downloads besides images (unless dashboards use `gnetId`) | Sync job fetches from GitHub by default |

The decision log records the reasoning as "Lightest, fits reclaim goal" (the session's mission included reclaiming CPU and memory); it lists ready-made dashboards and scrape configs as the k8s-stack's advantage and about 100 to 150 Mi more memory for the operator and vmagent as its cost. Moving later is possible because both run the same VictoriaMetrics; how existing data would carry over to an operator-managed VMSingle is not verified.

## 15. Self-check quizzes

Answers are folded; try first.

**Data model and collection**

1. What uniquely identifies a time series?
2. Why should `user_id` never be a label?
3. A counter drops from 5,000 to 12. What happened, and does `rate()` cope?
4. Why can't you average summaries from three pods into a correct p99?
5. What does `scrape_series_added` tell you, and when is it always 0?
6. What does VictoriaMetrics do by default with timestamps inside a scrape response, and how does that differ from Prometheus?

<details><summary>Answers</summary>

1. The metric name plus the full set of label names and values.
2. It is unbounded: every user becomes a new series, exploding memory and the index.
3. The process restarted and the counter reset. `rate()` treats any decrease as a reset and adjusts.
4. Quantiles are computed inside each process over its own observations; quantiles do not add up. Use histograms and `histogram_quantile` over summed buckets.
5. The approximate number of new series per scrape, a churn signal. It is 0 when staleness markers are disabled.
6. It ignores them (`honor_timestamps: false` is the default); Prometheus honours them by default.

</details>

**Discovery and relabeling**

7. Which role gives one target per declared container port?
8. Your rule `regex: prod` does not match `production`. Why?
9. You want to drop a metric before it is stored. `relabel_configs` or `metric_relabel_configs`?
10. Where do you look to see why a pod was not scraped?
11. Why does the chart's default pod job drop cloudflared?

<details><summary>Answers</summary>

7. `pod`.
8. Regexes are anchored; use `prod.*`.
9. `metric_relabel_configs` (or `-relabelConfig` for everything ingested).
10. `/service-discovery`, then the `debug` link for the dropped target.
11. Its `keep_if_equal` compares the port annotation with the declared container port; cloudflared declares no port (and has no annotations).

</details>

**Kubernetes and VictoriaMetrics**

12. Which source answers "how much memory does this container use" and which answers "how many replicas should this Deployment have"?
13. Which kubelet subresource must a scraper's identity be allowed, and which must it never get?
14. Why does `msi`'s kubelet return about 71,000 series?
15. When are partitions outside retention deleted?
16. What does `-search.latencyOffset` do and what is its default?
17. Why is `rate(sum(x))` wrong in MetricsQL?
18. What does `-promscrape.configCheckInterval` change in a Kubernetes deployment?

<details><summary>Answers</summary>

12. cAdvisor (`container_memory_working_set_bytes`); kube-state-metrics (`kube_deployment_spec_replicas`).
13. `nodes/metrics`; never `nodes/proxy`, which allows running commands in containers.
14. kubelite runs the whole control plane in one process on `msi`, and its kubelet `/metrics` includes the API server's and etcd client's series.
15. Whole monthly partitions on the first day of the new month; individual parts eventually, during merges.
16. Hides the newest data from queries to avoid incomplete last points; 30 s.
17. It sums first, then rates, so counter resets are not detected; MetricsQL also turns it into an implicit subquery. Use `sum(rate(x))`.
18. VictoriaMetrics re-reads the scrape file periodically, so ConfigMap changes apply without a restart.

</details>

**Operations**

19. The index uses 60% of the disk. What is the likely cause?
20. What free disk share should `-storageDataPath` keep, and why?
21. Why is `$__rate_interval` better than a hard-coded `[1m]` in this lab?

<details><summary>Answers</summary>

19. High churn rate: many short-lived series, typically pod-level labels or labels with changing values.
20. At least 20%, because merges need space; without it parts pile up and queries slow down.
21. With a 30 s interval, `[1m]` often holds only two samples or fewer; `$__rate_interval` guarantees at least four (2 minutes).

</details>

## 16. Glossary

| Term | Meaning |
|---|---|
| Active series | A series that received a sample in the last hour |
| Alertmanager | Routes, groups, silences and sends alerts |
| Annotation (Kubernetes) | Key-value metadata on an object; `prometheus.io/*` opt into scraping by convention |
| cAdvisor | Container metrics collector embedded in the kubelet |
| Cardinality | Number of distinct series |
| Churn | Rate at which old series are replaced by new ones |
| Counter | Value that only goes up, except on reset |
| Deduplication | Keeping one sample per series per interval |
| Exporter | Program that exposes metrics for something that cannot do so itself (node-exporter) |
| Exposition format | The text format of `/metrics` |
| Gauge | Value that can go up and down |
| Histogram | Bucketed counts of observations plus sum and count |
| IndexDB | VictoriaMetrics' inverted index from labels to series IDs |
| Instance | A scraped endpoint, the `instance` label |
| Instant query / instant vector | Evaluate at one time / one sample per series |
| Job | A group of targets with the same purpose, the `job` label |
| kube-state-metrics | Exporter of Kubernetes object state |
| kubelite | MicroK8s' single process running the Kubernetes components |
| Label | Key-value pair that, with the name, identifies a series |
| Lookback | How far back a query searches for the latest sample |
| MetricsQL | VictoriaMetrics' PromQL-compatible query language |
| Part | An immutable chunk of stored data, merged in the background |
| Partition | One calendar month of data |
| PromQL | Prometheus' query language |
| Pull / push | Server fetches metrics / client sends them |
| Range query / range vector | Evaluate at many steps / a window of samples per series |
| Raw sample | A stored (timestamp, value) pair |
| Recording rule | A query evaluated periodically and stored as a new series |
| Relabeling | Rules that rewrite or filter labels of targets or samples |
| Retention | How long data is kept |
| Rollup function | MetricsQL function over a window of raw samples (`rate`, `avg_over_time`) |
| Scrape | One fetch of a target's `/metrics` |
| Series selector | `name{label="value"}` expression choosing series |
| Service discovery | Finding targets automatically, here from the Kubernetes API |
| Slow insert | A sample whose series ID was not in cache |
| Snapshot | Instant, hard-link-based copy of the data directory |
| Staleness marker | Special sample marking that a series disappeared |
| Summary | Client-side quantiles over a sliding window |
| Target | One scrapeable endpoint |
| TSID | VictoriaMetrics' internal series ID |
| vmagent / vmalert / vmauth / vmbackup / vmctl | Scraper and forwarder / rule evaluator / auth proxy / backup tool / migration tool |
| vmrange | VictoriaMetrics histogram bucket label |
| vmui | VictoriaMetrics' built-in web UI |

## 17. Further reading

**Official documentation**

- [VictoriaMetrics key concepts](https://docs.victoriametrics.com/victoriametrics/keyconcepts/): the data model, instant versus range queries and query latency, with diagrams.
- [Single-node VictoriaMetrics](https://docs.victoriametrics.com/victoriametrics/single-server-victoriametrics/): the reference for flags, storage, retention, dedup, vmui and capacity planning.
- [MetricsQL](https://docs.victoriametrics.com/victoriametrics/metricsql/): every function, plus the list of differences from PromQL.
- [Relabeling cookbook](https://docs.victoriametrics.com/victoriametrics/relabeling/): stages, extensions and ready-made recipes.
- [Scrape config examples](https://docs.victoriametrics.com/victoriametrics/scrape_config_examples/) and [`sd_configs`](https://docs.victoriametrics.com/victoriametrics/sd_configs/): the Kubernetes jobs and every scrape option.
- [vmagent](https://docs.victoriametrics.com/victoriametrics/vmagent/): despite the name, the best documentation of the scraper the single-node also uses.
- [Troubleshooting](https://docs.victoriametrics.com/victoriametrics/troubleshooting/) and [FAQ](https://docs.victoriametrics.com/victoriametrics/faq/): short, practical, and honest about trade-offs.
- [victoria-metrics-single chart](https://docs.victoriametrics.com/helm/victoria-metrics-single/): every value.
- [Prometheus querying basics](https://prometheus.io/docs/prometheus/latest/querying/basics/), [functions](https://prometheus.io/docs/prometheus/latest/querying/functions/) and [operators](https://prometheus.io/docs/prometheus/latest/querying/operators/): PromQL from the source.
- [Prometheus configuration](https://prometheus.io/docs/prometheus/latest/configuration/configuration/): the definitive `kubernetes_sd_config` and `relabel_config` reference.
- [Metric and label naming](https://prometheus.io/docs/practices/naming/) and [histograms and summaries](https://prometheus.io/docs/practices/histograms/): instrumentation basics.
- [Kubernetes system metrics](https://kubernetes.io/docs/concepts/cluster-administration/system-metrics/) and [kubelet authn/authz](https://kubernetes.io/docs/reference/access-authn-authz/kubelet-authn-authz/): where the cluster's metrics come from and who may read them.
- [kube-state-metrics pod metrics](https://github.com/kubernetes/kube-state-metrics/blob/main/docs/metrics/workload/pod-metrics.md): the metric catalogue you will query most.
- [Grafana Prometheus data source](https://grafana.com/docs/grafana/latest/datasources/prometheus/configure/) and [provisioning](https://grafana.com/docs/grafana/latest/administration/provisioning/): how to wire Grafana as code.
- [Flux monitoring](https://fluxcd.io/flux/monitoring/metrics/) and [CloudNativePG monitoring](https://github.com/cloudnative-pg/cloudnative-pg/blob/main/docs/src/monitoring.md): component-specific metrics for this lab.

**Concepts**

- [Monitoring Distributed Systems (Google SRE book)](https://sre.google/sre-book/monitoring-distributed-systems/): the four golden signals and how to think about alerting.
- [The USE Method](https://www.brendangregg.com/usemethod.html): a checklist for resource bottlenecks.
- [The RED Method](https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/): what to measure for services.

**Blog posts**

- [Life of a Label](https://www.robustperception.io/life-of-a-label) (Robust Perception): the clearest walk-through of target labels and relabeling order.
- [relabel_configs vs metric_relabel_configs](https://www.robustperception.io/relabel_configs-vs-metric_relabel_configs): when each runs.
- [Rate then sum, never sum then rate](https://www.robustperception.io/rate-then-sum-never-sum-then-rate/): why the order matters, in five minutes.
- [Staleness and PromQL](https://www.robustperception.io/staleness-and-promql): what stale markers fix.
- [Keep it simple: scrape_interval](https://www.robustperception.io/keep-it-simple-scrape_interval-id): why one interval everywhere.
- [Cardinality explorer](https://victoriametrics.com/blog/cardinality-explorer/) (VictoriaMetrics): using the tool behind section 7.9.
- [vmstorage: retention, merging and deduplication](https://victoriametrics.com/blog/vmstorage-retention-merging-deduplication/): the storage internals from 7.1 to 7.5 in more depth.
- [Inside PromQL](https://grafana.com/blog/2024/10/08/inside-promql-a-closer-look-at-the-mechanics-of-a-prometheus-query/) (Bryan Boreham): how a query is parsed and executed.

**Talks**

- [VictoriaMetrics: scaling to 100 million metrics per second](https://www.youtube.com/watch?v=xfed9_Q0_qU) (Aliaksandr Valialkin, OSMC 2022): design decisions behind the storage engine.
- [How to reduce expenses on monitoring with VictoriaMetrics](https://www.youtube.com/watch?v=lnVnF79XdoE) (Roman Khavronenko, stackconf 2023): cardinality and cost in practice.
- [Monitoring K8s with VictoriaMetrics](https://www.youtube.com/watch?v=ZJQYW-cFOms) (Karan Sharma): a real Kubernetes setup.
- [Remote Write Storage Wars](https://www.youtube.com/watch?v=OsH6gPdxR4s) (PromCon EU 2019): an independent comparison of long-term storage options.

**Play**

- [VictoriaMetrics playground](https://play.victoriametrics.com/): vmui with real data, to practise before the lab is deployed.
- [PromQL cheat sheet](https://promlabs.com/promql-cheat-sheet/) (PromLabs): one page of common patterns.

## 18. Verification notes

How claims were checked: official docs and chart sources were read (VictoriaMetrics docs sources, chart tarballs for all four charts, the Helm repository indexes); grafana.com dashboard IDs were checked through the grafana.com API; lab facts were measured on 2026-11-20 with read-only `kubectl get`, `kubectl get --raw` and `openssl s_client`.

Not verified, or only partly:

- How VictoriaMetrics stores ingested **native histograms** (only the vmctl conversion is documented in what I read).
- The exact **on-disk layout** of v1.156.0 beyond `data/small`, `data/big`, `snapshots` and the parts' files, after the v1.133.0 per-partition index change.
- Whether MicroK8s documents the **kubelite metrics duplication**; the duplication itself was measured, the explanation is an inference.
- Whether the kubelet stays on `AlwaysAllow` after `microk8s enable rbac`.
- The **chart's default jobs dropping** cloudflared and kube-state-metrics: derived from reading `values.yaml` and VictoriaMetrics' `keep_if_equal` semantics, not observed.
- node-exporter **pressure metric names** (`node_pressure_memory_waiting_seconds_total`) and the snap-path mount noise.
- **CloudNativePG, Fluent Bit and VictoriaLogs** endpoints in this lab (taken from their docs; not deployed yet), including whether `cnpg_pg_replication_lag` is in CNPG's default query set.
- `kubelet_volume_stats_*` for local-path volumes.
- Grafana recording rules writing to VictoriaMetrics; Grafana 13 compatibility of each listed community dashboard.
- Carrying data over from this chart to an operator-managed VMSingle.
- Capacity numbers in 11.1 are arithmetic on measured series counts with an assumed 1 byte per sample.
- Articles hosted on Medium (several are linked from the VictoriaMetrics docs, for example the PromQL compliance article and the histogram article) could not be opened (HTTP 403), so they are not linked here; reach them through the [MetricsQL page](https://docs.victoriametrics.com/victoriametrics/metricsql/) and the [key concepts page](https://docs.victoriametrics.com/victoriametrics/keyconcepts/).
