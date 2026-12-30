#kubernetes #operations #ecosystem

# Metrics and Monitoring

> [!abstract] What you will learn
> - The separate metric pipelines in a cluster, and which question each one can answer.
> - What the number in `kubectl top` means, from the kernel counter to your terminal, and why it can be missing.
> - What ALPHA, BETA and STABLE promise for a metric, how a metric disappears in an upgrade, and the flags that help.
> - Every metrics endpoint of the Kubernetes components, its port, and the exact permission that a scraper needs.
> - What kube-state-metrics, adapters, Prometheus and the Prometheus Operator add, with the limits of each.
> - A consolidated table of the metrics worth alerting on, with stability level and the file that explains the mechanism.
> - How to turn indicators into objectives for a cluster, with the arithmetic of an error budget.
> - Why cardinality decides the cost, and why a missing metric is not a zero.

## Summary

A metric is a number with a name, a set of labels and a time. Kubernetes components publish metrics as plain text over HTTP. Something else must collect, store and evaluate them. Kubernetes contains no metrics database, no dashboards and no alerting, and its documentation recommends no specific product.

Four sources matter, and they do not replace each other:

| Source | Answers | Example |
|---|---|---|
| **Resource metrics**: kubelet, then metrics-server | How much CPU and memory does it use now? | `kubectl top`, the HorizontalPodAutoscaler |
| **Component metrics**: `/metrics` on each component | Is Kubernetes itself healthy and fast? | `apiserver_request_total` |
| **Object state**: kube-state-metrics | What do the stored objects say? | `kube_deployment_status_replicas_available` |
| **Application metrics**: your own code | Do users get answers? | Request rate, errors, duration |

Five facts carry most of this file:

1. **metrics-server is for autoscaling, not for monitoring.** It keeps two samples per container in memory and has no history.
2. **Memory in `kubectl top` is the working set.** That is usage minus the file cache that the kernel has marked inactive. It is neither what the process allocated nor what the kernel compares with the limit.
3. **A metric has a stability level, and most are ALPHA.** Of the 633 metrics in the v1.38.0 list, 37 are STABLE, 76 are BETA and 520 are ALPHA (my count).
4. **Cost follows the number of time series**, not the number of metrics. One label with many values can multiply the bill by thousands.
5. **No data is not zero.** An alert on a series that does not exist stays silent. This is the most common way in which monitoring fails.

This file describes Kubernetes v1.38.0, metrics-server v0.9.2, kube-state-metrics v2.21.0, Prometheus v3.17.0, Prometheus Operator v0.96.0, prometheus-adapter v0.12.0 and kubernetes-mixin version-1.6.0.

## The language of metrics

**Prometheus** is a monitoring system that stores time series and evaluates rules over them. Its text format became the common language, and Kubernetes components use it. A response looks like this (shape only):

```text
# HELP apiserver_request_total [STABLE] Counter of apiserver requests ...
# TYPE apiserver_request_total counter
apiserver_request_total{code="200",resource="pods",verb="LIST",...} 1027
```

| Term | Meaning |
|---|---|
| **Time series** | One metric name with one exact combination of label values. Change one value and it is another series |
| **Counter** | A number that only grows, and starts at 0 again when the process restarts. You use its rate |
| **Gauge** | A number that goes up and down, such as a queue length |
| **Histogram** | Counts of observations in ranges (buckets), plus a sum and a count. Percentiles are estimated from it |
| **Scrape** | One HTTP request by which the monitoring system reads all current values of a target |
| **Cardinality** | The number of time series |

Prometheus pulls: it asks each target at a fixed interval. This has a useful side effect. For each target it writes the series `up`, which is 1 if the scrape worked and 0 if not. A process that is down cannot report that it is down, but a failed pull shows it.

### Native histograms

A classic histogram needs one series per bucket. A **native histogram** is a newer format: the buckets grow exponentially and are stored together in one series. The gate `NativeHistograms` is beta and on by default since v1.37. Kubernetes components then offer both forms. The native form is sent only in the protobuf format (a binary encoding), which Prometheus requests if `scrape_native_histograms` is `true`. The documentation names about ten times fewer series as the benefit.

> [!warning] Turning on native histograms can empty your dashboards
> With `scrape_native_histograms: true` and the default `always_scrape_classic_histograms: false`, Prometheus stores only the native form. Every query on `..._bucket` then returns nothing, and alerts built on it go silent. Documented: set both to `true` during a migration.

## The resource metrics pipeline, end to end

This is the pipeline behind `kubectl top` and CPU or memory autoscaling.

```mermaid
flowchart LR
  K["kernel: cgroup files"] --> C["cAdvisor in the kubelet"]
  C --> S["kubelet stats provider"]
  R["container runtime (CRI)"] --> S
  S --> E["/metrics/resource"]
  S --> Y["/stats/summary"]
  E --> M["metrics-server: last two samples"]
  M --> A["API server: metrics.k8s.io"]
  A --> T["kubectl top"]
  A --> H["HPA and VPA"]
```

### Step 1: the kubelet collects

The kernel counts CPU time and memory per cgroup, the kernel's grouping of processes ([[02 - Containers from First Principles]]). **cAdvisor** (container advisor) is a library inside the kubelet that reads these files for each cgroup. It keeps 2 minutes of samples in memory.

The kubelet sets the collection interval to 10 seconds, but the timer has jitter. Each wait is between one and two times the interval. If nothing changed between two samples, the interval is doubled, up to 15 seconds. So a new sample arrives after 10 to 20 seconds, or after 15 to 30 for an idle container (derived from `pkg/kubelet/cadvisor/cadvisor_linux.go` and the cAdvisor library).

By default the kubelet also asks the container runtime through the CRI (Container Runtime Interface) for its list of containers and their statistics, and then replaces CPU and memory with the cAdvisor values where it has them.

The gate `PodAndContainerStatsFromCRI` (beta since v1.37, off by default) moves pod and container statistics to the runtime. It needs containerd 2.2 or CRI-O 1.31. The documentation says that cAdvisor-based pod and container metrics are deprecated since v1.37. The metric `kubelet_metrics_provider` shows which source a node uses. See [[04 - Container Runtimes - CRI, containerd and runc]].

### Step 2: the kubelet publishes

The same numbers leave the kubelet in two forms:

- **`/metrics/resource`**: a very small Prometheus page with CPU, memory, swap and start time, for the node, each pod and each container. Its CPU and memory metrics are STABLE.
- **`/stats/summary`**, the *Summary API*: JSON with much more, such as volumes, filesystems, network and pressure. The kubelet's own eviction logic uses the same data.

### Step 3: metrics-server scrapes

metrics-server lists the nodes through the API server and requests `/metrics/resource` from every kubelet. Three details explain most surprises. They come from its source.

- **It needs two samples for CPU.** The kubelet gives a counter of CPU seconds. metrics-server stores the last two samples and computes `(last - previous) / time between them`. The time between them is the `window` in the API. For a container that is younger than one resolution but at least 10 seconds old, it uses the start of the container, with a counter of 0, as the first sample.
- **It is all or nothing per pod.** If one running container has no previous sample, or a CPU counter or working set of 0, the whole pod is left out.
- **Each round replaces everything.** If a kubelet does not answer in time, the node and its pods vanish from the API until the next good round. Old values are not kept.

The interval is `--metric-resolution`: 60 seconds in the code, 15 seconds in the published manifests. The project advises against going below 15 seconds, because the kubelet does not compute new values faster.

### Step 4: the API serves

metrics-server is an extension API server. An `APIService` object tells the main API server to forward the group `metrics.k8s.io` to it ([[01 - API Aggregation and Other Extension Points]]). The objects `NodeMetrics` and `PodMetrics` are computed for each request. They are not in etcd, and a watch on them is not possible.

> [!info] Which version is served?
> The API type `metrics.k8s.io/v1` is stable since v1.37. But metrics-server v0.9.2 still serves only `v1beta1`. The version belongs to the server that you installed, not to your cluster. `kubectl top` in v1.38 accepts both, and the HPA controller still reads `v1beta1`.

Access is ordinary RBAC (role-based access control) on `pods` and `nodes` in the group `metrics.k8s.io`. The default roles do not contain this group. The manifests of metrics-server add read access to `view`, `edit` and `admin` through role aggregation ([[03 - Authorization and RBAC]]).

### What metrics-server is not for

The project says it plainly: do not use it to forward metrics to monitoring systems, or as a source for them. Collect `/metrics/resource` from the kubelets instead. It also does not claim to be an accurate source of resource usage. By default it requests 100m CPU and 200Mi of memory, enough for 100 nodes. For each further node, add 1m CPU and 2Mi.

How the autoscaler uses these values is in [[05 - Autoscaling Pods - HPA, VPA and KEDA]].

## What kubectl top really shows

### CPU

The value is an **average over the window**, in thousandths of a core. `250m` over 15 seconds can be a steady quarter of a core, or one full core for 3.75 seconds and then silence. So a container can be throttled hard while `kubectl top` shows a value far below its limit. Look at the throttling counters for that ([[08 - Resource Requests, Limits and Quality of Service]]).

### Memory

The value is the **working set** at one moment. In the cAdvisor code it is:

```text
working set = memory usage of the cgroup - inactive_file
```

Usage counts everything that the kernel charges to the cgroup: anonymous memory (heap, stacks), file cache, and kernel memory. `inactive_file` is the part of the file cache that was not used recently, so the kernel can drop it first. The result is an *estimate* of what cannot be freed easily. It has consequences:

| You compare it with | The difference |
|---|---|
| The heap that your runtime reports | The working set also holds stacks, native libraries, kernel memory and active file cache |
| Resident memory in `top` or `ps` | Those count memory shared between processes for each process, and no unmapped file cache |
| `memory.current` in the cgroup | That includes the inactive file cache, so it is higher |
| The memory limit | The kernel compares *usage* with the limit, but reclaims cache before it kills. A working set close to the limit is dangerous. A high usage with a low working set is normal |

A growing working set is not proof of a leak. A program that reads many files again and again keeps its cache *active*, and active cache counts.

### Pods, containers and nodes

- `kubectl top pod` adds up the containers that the API returned. It does not include pod-level overhead such as the sandbox process. `--containers` shows them separately.
- `kubectl top node` is not the sum of the pods. It is measured on the root cgroup, so system daemons and the kubelet are in it. On cgroup v2 the root has no usage file, and the library adds up anonymous memory and file cache from `memory.stat` instead. Other kernel memory is then not in the node's number.
- The node's percentage uses **allocatable** by default, not capacity. It can exceed 100%, because reserved memory is used too but is not in the denominator. `--show-capacity` changes the denominator.
- `kubectl top pod` prints no percentage. The API does not know requests or limits.

### When it shows nothing

| Message | Meaning |
|---|---|
| `Metrics API not available` | No supported version of `metrics.k8s.io` is in discovery. metrics-server is not installed, or it never became available |
| `metrics not available yet` | The API answers, but has no data. Wait two rounds, then read the log of metrics-server |
| A pod is missing | It is new, a container just restarted, or one container has no data yet |
| A node shows `<unknown>` | The node exists, but its kubelet could not be scraped |

## Custom and external metrics

`metrics.k8s.io` knows CPU and memory only. Two more API groups exist for everything else, with the same trick: an extension API server translates each request.

| API group | Versions in the v1.38 client library | Describes |
|---|---|---|
| `custom.metrics.k8s.io` | `v1beta1`, `v1beta2` | A metric that belongs to a Kubernetes object, such as requests per second of a Pod |
| `external.metrics.k8s.io` | `v1beta1` | A metric with no object, such as the length of a queue in a cloud service |

Kubernetes defines these APIs and ships no server for them. An **adapter** is such a server. prometheus-adapter runs a Prometheus query for each request. Its configuration says which series become API metrics, and which labels name the namespace and the pod. By default it refreshes the list of known metrics every 10 minutes, so a new metric does not appear at once. Its latest tag is v0.12.0 from May 2024: check the state of the project before you build on it.

Which adapter to choose, KEDA, and the rule of one provider per API group are covered in [[05 - Autoscaling Pods - HPA, VPA and KEDA]].

## Component metrics and their promises

### Stability levels

Kubernetes wraps the Prometheus library in its own framework, `component-base/metrics`. Each metric carries a stability level, and the help text shows it in brackets. The reason is given in KEP-1209 (a KEP is a Kubernetes Enhancement Proposal, a design document): monitoring depends on metric names, so they should be treated more like an API.

| Level | Promise | After deprecation, it is hidden in |
|---|---|---|
| **STABLE** | Not renamed or deleted without deprecation. The type does not change, and labels are neither added nor removed | 3 minor releases later at the earliest |
| **BETA** | No label is removed. Labels may be added | 1 minor release later at the earliest |
| **ALPHA** | None. It can change or vanish in any release | The same release |
| none | Metrics from cAdvisor, the Go runtime and other projects bypass the framework. No Kubernetes promise covers them | |

Two consequences are easy to miss. First, adding a label to a BETA metric breaks a query that joins on the exact label set, so aggregate with `sum by (...)`. Second, the popular `container_*` metrics on `/metrics/cadvisor` have no level. The STABLE metric with the same name `container_cpu_usage_seconds_total` is another series, on `/metrics/resource`.

### Deprecated, hidden, deleted

A deprecated metric is still served, with `(Deprecated since ...)` in its help text. After the period above it is **hidden**: the code exists, but the metric is not registered. Later it is deleted from the code.

You can bring hidden metrics back with `--show-hidden-metrics-for-version`. It accepts only the previous minor version, `1.37` on a v1.38 component. Any other value stops the component. This is deliberate: the value is wrong after the next upgrade, so you cannot forget it. In the code the flag is a simple switch. It shows *every* metric that is still in the code and hidden, not only those hidden in that one release.

> [!warning] A STABLE metric is gone by default in v1.38
> `apiserver_storage_objects`, the number of stored objects by type, was deprecated in v1.34. With the STABLE period of three releases it is hidden since v1.37. Dashboards that use it are empty. Its successor is `apiserver_resource_objects` (ALPHA), with the labels `group` and `resource`.
>
> In v1.38, two BETA webhook counters became deprecated: `apiserver_admission_webhook_rejection_count` and `apiserver_admission_webhook_fail_open_count`. By the rule for BETA they can be hidden in v1.39. Move to the names that end in `_total` now.

### Limiting what a component publishes

| Flag | Effect |
|---|---|
| `--disabled-metrics` | A list of full metric names that are not registered at all. It wins over showing hidden metrics |
| `--allow-metric-labels` | For one metric and label, a list of allowed values. Every other value is replaced by `unexpected` |
| `--allow-metric-labels-manifest` | The same as a file: a flat YAML map of `"metric,label": "value1,value2"` |

These exist on kube-apiserver, kube-controller-manager and kube-scheduler. In v1.38.0 the kubelet and kube-proxy have only the setting to show hidden metrics.

They exist for emergencies. KEP-2305 describes the problem: a coding mistake puts identifiers into a label, memory of the component grows without end, and without these flags only a new Kubernetes release could help. The allow list keeps the total correct and folds the unknown values into one series. How often that happens is counted in `cardinality_enforcement_unexpected_categorizations_total` (ALPHA). Write the values without spaces: the code splits at commas and does not trim.

## The endpoints and who may read them

### The map

Default ports and addresses in v1.38.0. "kubeadm" is the common cluster installer ([[02 - Building a Cluster with kubeadm]]).

| Component | Port | Paths | Access | Reachable on a kubeadm cluster |
|---|---|---|---|---|
| kube-apiserver | 6443 | `/metrics`, `/metrics/slis` | HTTPS, authentication and authorization | Yes |
| kube-controller-manager | 10257 | `/metrics`, `/metrics/slis` | HTTPS, delegated to the API server | Only from its own node (`127.0.0.1`) |
| kube-scheduler | 10259 | `/metrics`, `/metrics/resources`, `/metrics/slis` | HTTPS, delegated | Only from its own node |
| cloud-controller-manager | 10258 | `/metrics` | HTTPS, delegated | Depends on the provider |
| kubelet | 10250 | `/metrics`, `/metrics/cadvisor`, `/metrics/resource`, `/metrics/probes`, `/metrics/slis`, `/stats/summary` | HTTPS, delegated | Yes |
| kube-proxy | 10249 | `/metrics`, `/metrics/slis` | **Plain HTTP, no authentication** | Only from its own node (default `127.0.0.1`) |
| etcd | 2381 | `/metrics` | Plain HTTP under kubeadm | Only from its own node |
| CoreDNS | 9153 | `/metrics` | Plain HTTP | Yes, through the pod network |

What the special paths contain:

- **`/metrics/cadvisor`**: detailed container metrics by cgroup. Usually the largest page of a node.
- **`/metrics/resource`**: the small CPU and memory page from above.
- **`/metrics/probes`**: results and durations of probes, by container.
- **`/metrics/resources`** on the scheduler (note the plural): `kube_pod_resource_request` and `kube_pod_resource_limit`, the effective request and limit of each pod. Both are STABLE. They include pod-level resources and overhead, so kube-state-metrics itself recommends them over its own container metrics.
- **`/metrics/slis`**: one gauge and one counter per health check. See the section on objectives.

> [!info] The scheduler answers 200 with an empty page
> Only the leading scheduler fills `/metrics/resources`. A standby returns success with no content (derived from `cmd/kube-scheduler/app/server.go`). The target is up and has no series. Scrape all instances, and alert if no instance has the series.

### The permissions

There are two kinds, because the kubelet is addressed as a node:

| Target | What is checked |
|---|---|
| API server, controller manager, scheduler | Verb `get` on the **non-resource URL**, for example `/metrics/slis`. A URL that is not a resource in the API, so each path must be listed |
| kubelet, any path below `/metrics` | Verb `get` on the resource `nodes`, subresource `metrics` |
| kubelet, `/stats/*` | Verb `get` on `nodes/stats` |

A minimal role for a scraper that also finds its targets through the API:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: metrics-scraper
rules:
  - nonResourceURLs: ["/metrics", "/metrics/slis", "/metrics/resources"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["nodes/metrics"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["nodes", "services", "pods"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["discovery.k8s.io"]
    resources: ["endpointslices"]
    verbs: ["get", "list", "watch"]
```

Kubernetes also creates the ClusterRole `system:monitoring`. In v1.38.0 it allows `/metrics`, `/metrics/slis`, the health paths, `/flagz`, `/statusz` and `nodes/metrics`. It does not allow `/metrics/resources` or `nodes/stats`. It is bound to a group of the same name. Bind the *role* to your ServiceAccount and do not put your scraper into the *group*: the documentation says that the API server respects the trace header of requests from that group, which a scraper does not need. (In the v1.38.0 code the group `system:masters` is trusted in the same way, `apiserver/pkg/endpoints/filters/traces.go`.)

> [!danger] Never give a monitoring system nodes/proxy
> Many old examples read kubelet metrics through `/api/v1/nodes/<name>/proxy/metrics`. That needs `get` on `nodes/proxy`. The RBAC Good Practices page warns that this permission is *not* read-only: it opens the kubelet API, which includes running commands in containers. Scrape port 10250 of the kubelet directly, with `nodes/metrics`.

### Delegated checks depend on the API server

The scheduler, the controller manager and the kubelet do not know your tokens. They ask the API server with a TokenReview (who is this?) and a SubjectAccessReview (may they do this?). The answers are cached: 10 seconds in the scheduler and the controller manager, and by default 2 minutes for authentication and 5 minutes for allowed requests in the kubelet.

So when the API server is down, new scrapes of the scheduler and the controller manager with a ServiceAccount token soon fail, although both processes run. The kubelets follow a few minutes later. In a control plane outage, several targets go dark for one reason. Do not read this as several failures. (Derived from the option defaults.)

### What a metrics page gives away

The documentation of `system:monitoring` notes that metrics can expose sensitive information. Labels contain names of namespaces, pods, images, nodes, volumes and webhooks. The build information names the exact version. That is a good map for an attacker ([[01 - The Kubernetes Threat Model and Attack Paths]]), so:

- Keep unauthenticated ports (kube-proxy, etcd, and many exporters) on localhost or behind a network rule. If you set kube-proxy's `metricsBindAddress` to `0.0.0.0`, everybody who can reach the node can read its metrics and its configuration page `/configz`.
- Prefer a collector on the node's own network (a DaemonSet with `hostNetwork: true`) over opening the control plane ports to the pod network.
- Leave the kubelet's `readOnlyPort` at 0. It serves without authentication.
- Protect the monitoring system itself. Its database holds the data of all tenants, and most installations have one login for everybody ([[11 - Multi-Tenancy]]).
- Grant only `get`. On several components an HTTP `DELETE` on a metrics path resets the values.

## kube-state-metrics: objects as numbers

kube-state-metrics is a separate project of Kubernetes. It lists and watches objects through the API server, keeps them in memory, and turns fields into metrics. It measures nothing.

| Question | Source |
|---|---|
| How much memory *may* this container use? | kube-state-metrics (`kube_pod_container_resource_limits`), or the scheduler |
| How much memory *does* it use? | kubelet (`container_memory_working_set_bytes`) |
| How many replicas are wanted, and available? | kube-state-metrics |
| How long did the API server take? | API server |

Most useful alerts join two sources, for example usage divided by limit.

Facts to know at v2.21.0:

- **Compatibility:** it is built with client-go v1.37. Newer fields are not visible yet. It has its own stability marks (STABLE, EXPERIMENTAL). Most Deployment, StatefulSet and Job metrics are STABLE.
- **Two ports:** 8080 for object metrics and 8081 for its own. Scrape both. Otherwise a failing list, for example because of a missing permission, looks like a cluster without such objects. The counter is `kube_state_metrics_list_total{result="error"}`.
- **No protection by default:** `--auth-filter` adds authentication and authorization. Without it, everybody who reaches port 8080 reads the state of the whole cluster.
- **Its own permissions are broad.** The example ClusterRole lists Secrets, because `secrets` is one of the default resources. Listing Secrets returns their contents. If you do not need the metric, remove `secrets` from `--resources` and from the role.

### Keeping it small

| Setting | Use |
|---|---|
| `--resources` | Only these object types. Saves API traffic, memory and series |
| `--metric-allowlist` or `--metric-denylist` | Names or patterns. Only one of the two can be set |
| `--metric-labels-allowlist`, `--metric-annotations-allowlist` | Kubernetes labels and annotations are **not** exported by default. Name the few keys you need, for example `pods=[app,team]`. The project warns that `*` has severe performance implications |
| `--namespaces`, `--namespaces-denylist` | Limit the scope |

### Sharding

One instance is enough for most clusters. Larger ones split the work:

- **`--shard` and `--total-shards`**: each instance keeps the objects whose UID hash falls to it. This divides memory and page size. It does not divide the traffic: each shard still receives and decodes every object. With a StatefulSet, the shard number can come from the pod name.
- **`--node`** in a DaemonSet: each instance watches only the pods of its node, so this divides the traffic too. It works for pods only. Pods without a node need one more instance with `--track-unscheduled-pods`.

If one shard is missing, a part of the objects has no metrics, and sums are too low without any error. Alert on the number of shards that are up.

### Custom resources

A configuration can turn fields of custom resources into metrics (`--custom-resource-state-config-file`). In v2.21.0 this is still marked experimental, and it is feature-frozen in favour of a new project, `resource-state-metrics`. It will be deprecated once the new project is stable.

## Prometheus in a cluster

### Finding targets

Prometheus watches the API server and builds its target list from objects. This is its *Kubernetes service discovery*. A *role* selects the source: `node`, `service`, `pod`, `endpointslice`, `endpoints` (built on the deprecated Endpoints API) or `ingress`. Relabeling rules then keep, drop and name the targets.

Three rules avoid common errors:

- **Scrape instances, never a load balancer.** Each API server has its own counters. If a scrape reaches a different one each time, the counter seems to jump back and forth, and every rate is wrong. `kubectl get --raw /metrics` has the same limit: it shows one server.
- **Keep the target's address as a label**, and aggregate in the query.
- **Kubelet samples carry their own timestamps.** Prometheus uses them by default. Its documentation says that such series, when they stop, keep their last value for 5 minutes. So a deleted container seems to use memory for 5 more minutes.

### The Prometheus Operator in outline

The Prometheus Operator is a controller that manages Prometheus with custom resources. Each team can then describe its own scrape targets and alerts.

| Kind (`monitoring.coreos.com/v1`) | Describes |
|---|---|
| `Prometheus` | One installation. The operator creates a StatefulSet per shard |
| `ServiceMonitor` | Scrape the endpoints of the Services that match a selector |
| `PodMonitor` | Scrape Pods directly, without a Service |
| `PrometheusRule` | Alerting and recording rules |

The way from object to scrape:

1. You create a ServiceMonitor.
2. The operator checks whether a `Prometheus` object selects it, with `serviceMonitorSelector` and `serviceMonitorNamespaceSelector`.
3. It writes a new Prometheus configuration into a Secret, and Prometheus reloads it.
4. Prometheus itself watches Services, endpoints and Pods with *its own* ServiceAccount, and applies the rules.

Each step can fail silently. Selectors have a trap: an empty selector `{}` matches everything, a missing one matches nothing. A missing *namespace* selector means "only the namespace of the Prometheus object".

A Service and its ServiceMonitor for the running example. The field `port` is the *name* of the Service port:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web-metrics
  namespace: shop
  labels:
    app: web
spec:
  clusterIP: None
  selector:
    app: web
  ports:
    - name: metrics
      port: 9090
---
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: web
  namespace: shop
spec:
  serviceDiscoveryRole: EndpointSlice
  selector:
    matchLabels:
      app: web
  sampleLimit: 5000
  endpoints:
    - port: metrics
      interval: 30s
```

`serviceDiscoveryRole` matters. If it is unset here and in the `Prometheus` object, the operator uses the old Endpoints API, which is deprecated since Kubernetes v1.33. `sampleLimit` makes a scrape fail if the target returns more samples. That protects the database from a label mistake, at the price of losing that target.

> [!warning] A ServiceMonitor can leak a token
> The endpoint field `bearerTokenFile` makes Prometheus send the content of a file with each scrape. The operator's documentation warns that a malicious target can receive the ServiceAccount token of Prometheus in this way. If tenants may write ServiceMonitors, set `arbitraryFSAccessThroughSMs.deny: true` on the `Prometheus` object, and `enforcedNamespaceLabel` so that tenants cannot claim another namespace.

An alert rule for the same example:

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: web
  namespace: shop
spec:
  groups:
    - name: web
      rules:
        - alert: WebTargetsMissing
          expr: absent(up{namespace="shop", service="web-metrics"} == 1)
          for: 5m
          labels:
            severity: critical
        - alert: WebReplicasUnavailable
          expr: kube_deployment_status_replicas_available{namespace="shop", deployment="web"} < 2
          for: 10m
          labels:
            severity: warning
```

The first rule fires if no healthy target is left, whether the targets are down or gone.

### Dashboards and rules that you need not write

**kubernetes-mixin** is a collection of alert rules, recording rules and Grafana dashboards for Kubernetes. A *mixin* is such a package written in Jsonnet, a language that generates JSON. It moved to the `kubernetes-sigs` organisation. **kube-prometheus** (v0.19.0) packages the operator, Prometheus, exporters and these rules. Its table lists Kubernetes 1.33 to 1.37.

Take such a set as a starting point, and check three things:

- **The selectors.** The rules expect job names such as `kubelet` and `kube-state-metrics`. With other names, nothing matches and nothing fires.
- **The metrics.** The project states that its rules are not tested against a matrix of Kubernetes versions. At version-1.6.0, the scheduler dashboard queries `scheduler_volume_scheduling_duration_seconds` and the kubelet dashboard `storage_operation_errors_total`. Neither exists in the v1.38.0 metrics list, so these panels are empty.
- **The meaning.** Each alert should lead to an action. Delete what nobody acts on.

## The metrics worth alerting on

This table brings together what the mechanism files recommend. Each name and level was checked against the metrics list and the source of v1.38.0. Thresholds depend on your cluster: record a normal week first. The last column explains the mechanism.

### Control plane

| Metric | Level | What it tells you | Mechanism |
|---|---|---|---|
| `apiserver_request_total` | STABLE | Requests by `code`, `verb`, `resource`. The share of 5xx is the first number to watch. Requests refused with 401 or 403 by the filters are not in it | [[01 - The API Server Request Path]] |
| `apiserver_request_duration_seconds` | STABLE | Latency as the client sees it, with webhooks and queues | [[01 - The API Server Request Path]] |
| `apiserver_request_sli_duration_seconds` | ALPHA | Latency without webhooks and queues. The official objective uses it | [[08 - Scale Limits and Performance]] |
| `apiserver_flowcontrol_rejected_requests_total` | BETA | Requests refused with 429, by priority level and `reason` | [[04 - API Priority and Fairness]] |
| `apiserver_flowcontrol_request_wait_duration_seconds` | BETA | Time in the queue. Rises before rejections start | [[04 - API Priority and Fairness]] |
| `apiserver_current_inflight_requests` | STABLE | How many requests run at once | [[01 - The API Server Request Path]] |
| `apiserver_admission_webhook_rejection_total` | BETA | With `error_type="calling_webhook_error"`: a webhook is broken and blocks writes | [[05 - Admission Control, Webhooks and CEL Policies]] |
| `apiserver_admission_webhook_fail_open_total` | BETA | A broken webhook was ignored, so a policy was not applied | [[05 - Admission Control, Webhooks and CEL Policies]] |
| `aggregator_unavailable_apiservice` | ALPHA | 1 if an extension API, such as `metrics.k8s.io`, is down | [[01 - API Aggregation and Other Extension Points]] |
| `apiserver_requested_deprecated_apis` | STABLE | Somebody uses an API that will be removed. Check before an upgrade | [[06 - Upgrades, Version Skew and API Deprecations]] |
| `apiserver_client_certificate_expiration_seconds` | ALPHA | Somebody's client certificate ends soon | [[03 - Cluster PKI and Certificates]] |
| `apiserver_audit_error_total` | ALPHA | Audit events are being lost | [[03 - Events, Audit Logs and Tracing]] |
| `etcd_request_duration_seconds` | ALPHA | etcd as the API server sees it. Not an etcd metric, despite its name | [[03 - Storage, Resource Versions and the Watch Cache]] |
| `apiserver_storage_size_bytes` | STABLE | Size of the etcd database file. Usable where you cannot reach etcd | [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| `scheduler_pending_pods` | STABLE | Waiting pods by `queue`. `unschedulable` that stays above 0 needs a person or more nodes | [[01 - The Scheduler - Queue, Cycle and Framework]] |
| `scheduler_schedule_attempts_total` | STABLE | `result="error"` is an internal problem, not a lack of room | [[01 - The Scheduler - Queue, Cycle and Framework]] |
| `scheduler_pod_scheduling_sli_duration_seconds` | BETA | Time from entering the queue until scheduled | [[01 - The Scheduler - Queue, Cycle and Framework]] |
| `scheduler_unschedulable_pods` | BETA | Which `plugin` refuses the pods | [[02 - Scheduler Plugins One by One]] |
| `leader_election_master_status` | ALPHA | 1 on the leader. The sum by `name` over all instances should be 1 | [[02 - Leader Election and Leases]] |
| `workqueue_depth`, `workqueue_queue_duration_seconds` | BETA | A controller cannot keep up. `name` says which | [[01 - Controllers, Informers and the Reconciliation Loop]] |
| `node_collector_zone_health` | ALPHA | Percentage of healthy nodes per zone | [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |
| `node_collector_evictions_total` | STABLE | The controller manager is giving up on nodes | [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |

etcd has its own metrics and does not use these levels. The most important are `etcd_server_has_leader`, `etcd_disk_wal_fsync_duration_seconds`, and `etcd_mvcc_db_total_size_in_bytes` compared with `etcd_server_quota_backend_bytes`. Normal values and default alerts are in [[02 - etcd for Kubernetes - Data, Sizing and Operations]].

### Nodes and the data plane

| Metric | Level | What it tells you | Mechanism |
|---|---|---|---|
| `kubelet_pleg_relist_duration_seconds` | ALPHA | The kubelet's loop that lists containers is slow. An early sign of a sick node | [[01 - The Kubelet - Architecture and the Sync Loop]] |
| `kubelet_runtime_operations_errors_total` | ALPHA | The container runtime returns errors, by operation | [[04 - Container Runtimes - CRI, containerd and runc]] |
| `kubelet_run_podsandbox_errors_total` | ALPHA | Pods cannot get a sandbox. Often the network plugin | [[01 - The Network Model and CNI]] |
| `kubelet_pod_start_sli_duration_seconds` | ALPHA | Pod startup without image pulls. The official objective uses it | [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] |
| `kubelet_evictions` | ALPHA | The node ran short of memory, disk or process IDs, by `eviction_signal` | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] |
| `kubelet_admission_rejections_total` | ALPHA | The kubelet refused pods that the scheduler had sent | [[01 - The Kubelet - Architecture and the Sync Loop]] |
| `kubelet_certificate_manager_client_ttl_seconds` | ALPHA | Seconds left for the kubelet's certificate. Turns into `+Inf` when it has expired, so alert early and also on the renewal errors | [[03 - Cluster PKI and Certificates]] |
| `kubelet_volume_stats_available_bytes` | ALPHA | Free space in a claim. Only while a pod uses it, and only if the driver reports it | [[02 - Persistent Volumes, Claims and Storage Classes]] |
| `storage_operation_duration_seconds` | BETA | Mounts and attaches, with `status` | [[03 - CSI and How Storage Drivers Work]] |
| `resource_scrape_error` | STABLE | 1 if `/metrics/resource` could not be built. Autoscaling is blind on this node | This file |
| `prober_probe_total` | BETA | Failing probes, also below the failure threshold | [[02 - Pod Lifecycle, Probes and Termination]] |
| `container_oom_events_total` | none (cAdvisor page) | Out-of-memory kills by container. A node-wide kill is counted for the root cgroup | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] |
| `container_cpu_cfs_throttled_periods_total` | none | Throttling. Divide by `container_cpu_cfs_periods_total` | [[08 - Resource Requests, Limits and Quality of Service]] |
| `kubeproxy_sync_proxy_rules_last_timestamp_seconds` | ALPHA | Compare with `..._last_queued_timestamp_seconds`. If a change is queued and no sync follows, Services are out of date on this node | [[05 - kube-proxy and the Service Data Plane]] |
| `kubeproxy_network_programming_duration_seconds` | ALPHA | From an endpoint change until the node knows it | [[05 - kube-proxy and the Service Data Plane]] |
| `coredns_dns_responses_total` | none (CoreDNS) | The share of `rcode="SERVFAIL"` | [[07 - Cluster DNS and Service Discovery]] |

Neither table contains the usage of the machine itself, such as disk latency and network errors. A node exporter, for example the one of the Prometheus project, supplies those.

### Workloads

From kube-state-metrics, with its own levels:

| Metric | What to look for |
|---|---|
| `kube_node_status_condition` | `condition="Ready"` with `status="true"` equal to 0 |
| `kube_pod_container_status_waiting_reason` | `CrashLoopBackOff` or an image pull reason for many minutes ([[02 - Pod Lifecycle, Probes and Termination]]) |
| `kube_deployment_status_replicas_available` | Lower than `kube_deployment_spec_replicas` for longer than a rollout takes ([[04 - ReplicaSets and Deployments]]) |
| `kube_deployment_status_observed_generation` | Lower than `kube_deployment_metadata_generation`: the controller does not react |
| `kube_job_status_failed`, `kube_job_failed` | Failed Jobs ([[07 - Jobs and CronJobs]]) |
| `kube_horizontalpodautoscaler_status_condition` | `ScalingActive` is false: the autoscaler has no metrics |
| `kube_poddisruptionbudget_status_pod_disruptions_allowed` | 0 for hours: the next node drain will hang ([[10 - Disruptions, Eviction and Graceful Shutdown]]) |
| `kube_persistentvolumeclaim_status_phase` | `Pending` for a long time |

## Pressure: the PSI metrics

Usage does not say whether work had to wait. **PSI** (Pressure Stall Information) does: the kernel measures the time in which tasks were stalled for CPU, memory or I/O. The gate `KubeletPSI` is stable, and locked on since v1.36. It needs cgroup v2 and a kernel of version 4.20 or later, built with `CONFIG_PSI=y`. Some distributions switch it off until you boot with `psi=1`.

| Kernel term | Meaning | Metric on `/metrics/cadvisor` |
|---|---|---|
| `some` | At least one task waited | `container_pressure_{cpu,memory,io}_waiting_seconds_total` |
| `full` | All tasks that were not idle waited at the same time | `container_pressure_{cpu,memory,io}_stalled_seconds_total` |

These are counters in seconds, so their rate is a share of time: `rate(...waiting_seconds_total[5m])` of 0.2 means that somebody waited during 20% of the time. The Summary API also has the kernel's own averages over 10, 60 and 300 seconds, as percentages.

How to read them (my summary):

- **CPU waiting with usage far below the limit**: the container is throttled in bursts, or the node is crowded.
- **Memory waiting that rises with a flat working set**: the kernel reclaims cache and the application reads it again. The limit is too tight, long before an OOM kill (out of memory).
- **I/O waiting without memory pressure**: the disk is the limit.

If the kernel has no PSI, the kubelet leaves the metrics out. The page has no zeros in their place.

## Indicators and objectives for a cluster

A **service level indicator** (SLI) is what you measure. A **service level objective** (SLO) is the target for it. The **error budget** is the part that may fail: 100% minus the target.

### The official objectives

SIG Scalability, the group that tests large clusters, has three official objectives, all as a 99th percentile per cluster-day: mutating calls on single objects within 1 second, reads within 1 second (30 seconds for lists of a namespace or a cluster), and pod startup within 5 seconds without image pulls. They come with conditions and exclusions. [[08 - Scale Limits and Performance]] explains them in full. They are a minimum for "the cluster is not broken", not a promise to your users.

### Component SLIs

Each component publishes its health checks at `/metrics/slis`:

- `kubernetes_healthcheck{name, type}`: a gauge, 1 for healthy and 0 for not. STABLE.
- `kubernetes_healthchecks_total{name, type, status}`: a counter of results. STABLE.

KEP-3466 gives the reason: health endpoints return text, and somebody had to run a special agent to turn that text into data. The page is small, and the documentation intends it for frequent scraping.

> [!info] The values change only when somebody asks for the health
> The code records a result when a request to `/healthz`, `/livez` or `/readyz` runs the check, not when you scrape `/metrics/slis` (derived from `apiserver/pkg/server/healthz/healthz.go`). Scraping every 5 seconds shows nothing new if the only prober asks every 10 seconds. If nobody asks, there is no series at all.

### Objectives of your own

A practical set, as a **rule of thumb**. The test is simple: when one is missed, would you act?

| Objective | Indicator |
|---|---|
| The API answers | A probe from outside the cluster against `/readyz`, plus the share of requests in `apiserver_request_total` without a 5xx code |
| The API is fast | `apiserver_request_sli_duration_seconds` for the platform, and the full duration for what users feel |
| Pods start | `kubelet_pod_start_sli_duration_seconds`, and `scheduler_pod_scheduling_sli_duration_seconds` for the wait before |
| Services route and names resolve | A small client in the cluster that calls a Service by name |
| Workloads run | Measured by each application, not by the platform |

The outside probe is not optional. An API server that is down serves no metrics and counts no errors. Its error ratio is not 100%. It is absent.

Alert on how fast the budget is spent, the *burn rate*, not on each error. A burn rate of 1 uses exactly the whole budget in the period. The mixin uses four pairs of windows for the API server. The arithmetic is in example 4.

## Cardinality and the cost of scraping

### Where series come from

The number of series is the product of the values of all labels that occur together:

```text
series = targets x (label sets) x (series per label set)
```

A classic histogram with B buckets needs B + 3 series per label set: the buckets, `+Inf`, the sum and the count. `apiserver_request_duration_seconds` has 23 buckets, so 26 series.

| Source of growth | Why | What helps |
|---|---|---|
| Histograms of the API server | verb, resource, scope and more, times 26 | Drop buckets or whole metrics at scrape time, native histograms |
| `/metrics/cadvisor` | Every container and pod cgroup and their parents, times devices and interfaces | Drop the families that nobody queries |
| kube-state-metrics | Several series per state: a pod has 5 for its phase, one for each possible value | Fewer resources, a deny list |
| Pod names and UIDs | Each rollout makes new series. The old ones stay in the database until retention ends | Aggregate with recording rules, shorter retention for raw data |
| Labels with user input: user IDs, full URLs, e-mail addresses | No upper limit. The Prometheus naming guide forbids it | Fix the application. Use logs or traces for single events |

*Churn*, the rate at which new series appear, is a cost of its own. A cluster with a constant number of pods and many rollouts creates far more series than it has at any one moment.

### Who pays

- **The target.** It must format every series at each scrape. For the API server, that is CPU time on the control plane. The requests also pass through API Priority and Fairness. With the default configuration, those from a ServiceAccount outside `kube-system` fall into the `service-accounts` flow with the level `workload-low` ([[04 - API Priority and Fairness]]). So monitoring can be slowed down exactly when the API server is overloaded.
- **The network.** Every page crosses it, often between zones, which some clouds charge for ([[09 - Cost and Efficiency]]).
- **The database.** Memory follows the number of active series, disk follows the number of samples. The Prometheus documentation gives 1 to 2 bytes per sample on disk.

Dropping series with `metricRelabelings` happens after the transfer. It saves storage, but neither the work of the target nor the network. Only a setting at the source (`--disabled-metrics`, `--resources`) saves everything.

## A missing metric is not a zero

In a query language like PromQL (the query language of Prometheus), a comparison with a series that does not exist returns nothing. An alert rule that returns nothing is healthy. So every reason for missing data looks like good news.

| Why the series is missing | Example |
|---|---|
| The event never happened | A counter with labels appears at the first event. `apiserver_flowcontrol_rejected_requests_total` does not exist until the first rejection |
| The feature or limit is not used | The `container_cpu_cfs_*` metrics exist only for containers with a CPU limit |
| Only the leader reports | `kube_pod_resource_request` |
| The exporter reports only what is true | `kube_pod_status_reason` in kube-state-metrics v2.21.0 has a series only for the reason that is set |
| The metric is declared but nothing fills it | The reflector metrics of client-go in v1.38.0 ([[01 - Controllers, Informers and the Reconciliation Loop]]) |
| The metric is hidden, renamed or disabled | `apiserver_storage_objects` in v1.38 |
| The target is down, or was never discovered | `up` is 0, or `up` does not exist |
| The scrape was refused | A `sampleLimit` was exceeded, or authorization failed |

A subtle case is the first event. A counter that appears with the value 1 has no earlier sample, so `rate()` and `increase()` do not see this first step. For rare and serious events, such as an audit failure, alert on the value (`> 0`) as well as on the increase.

Three habits protect you:

1. For each important rule, add a second one with `absent()` on the same series or on `up`.
2. Compare the number of targets with the number of nodes. `absent()` is silent while one single target remains.
3. Send a permanent test alert, and let an outside system complain when it stops. Only that detects a broken monitoring system.

## Worked examples

> [!info] These examples are illustrative
> The numbers are invented or marked as assumptions. The formulas come from the documentation and the source named in each example. Nothing was measured on a cluster.

### Example 1: from kernel counters to kubectl top

A container of `web` has a memory limit of 512Mi. Two samples of the kubelet, 15 seconds apart:

| | First sample | Second sample |
|---|---|---|
| CPU counter | 1200.00 s | 1203.75 s |
| Anonymous memory | | 180Mi |
| Active file cache | | 40Mi |
| Inactive file cache | | 200Mi |
| Kernel memory | | 12Mi |

- CPU: (1203.75 - 1200.00) / 15 = 0.25 cores, shown as `250m`.
- Usage: 180 + 40 + 200 + 12 = 432Mi, which is 84% of the limit.
- Working set: 432 - 200 = **232Mi**, which is 45% of the limit. `kubectl top` shows `232Mi`.

An alert on usage would report this healthy container. An alert on the working set does not. How old can the value be? The kubelet's sample is up to 20 seconds old for a busy container, and metrics-server asks every 15 seconds. So the value can be about 35 seconds old, and the CPU part describes the time before that. `kubectl top` cannot show a spike of 5 seconds.

### Example 2: a STABLE metric disappears

`apiserver_storage_objects` was deprecated in v1.34. The rule in `component-base/metrics/registry.go` is: hidden from minor version `deprecated + 3` for STABLE.

| Version | State | With the flag |
|---|---|---|
| 1.33 | Normal | |
| 1.34 to 1.36 | Served, help text says deprecated | |
| 1.37 | Hidden | `--show-hidden-metrics-for-version=1.36` shows it |
| 1.38 | Hidden, still in the code | `--show-hidden-metrics-for-version=1.37` shows it |
| Later | Can be deleted | The flag cannot help |

A capacity alert `apiserver_storage_objects > 100000` worked in v1.36. After the upgrade to v1.37 it never fires again, and nothing reports an error. Before each upgrade, search your rules for metrics whose help text contains `Deprecated since`.

### Example 3: cardinality and what it costs

**The API server.** Assume 3 API servers and 1,500 label sets that occur on each.

- `apiserver_request_duration_seconds`: 3 x 1,500 x 26 = 117,000 series.
- `apiserver_request_sli_duration_seconds` with 21 buckets: 3 x 1,500 x 24 = 108,000 series.
- As native histograms: 3 x 1,500 = 4,500 series for each of the two.

**A bad label.** A counter in `web` with 20 routes and 5 status codes on 3 replicas has at most 3 x 20 x 5 = 300 series. Add a label with the user ID, and assume 50,000 users: up to 15,000,000. The change is one line of code.

**Rollouts.** 500 pods with 2 probe types and one result each have 1,000 active series in `prober_probe_total`. This metric has the pod name and the pod UID as labels. With 10 rollouts a day, 10,000 new series appear each day, although 1,000 are active at any time.

**Storage.** Assume 8,600 series from all pages of one node, 100 nodes, an interval of 30 seconds, 15 days of retention, and 2 bytes per sample:

- 860,000 series / 30 s = 28,667 samples per second.
- 28,667 x 1,296,000 s x 2 bytes = about 74 GB.

At an interval of 15 seconds it is 149 GB. The number of active series, and with it most of the memory, stays the same.

### Example 4: an error budget for the API

The target is 99.9% of requests without a server error, over 30 days. If the traffic is even, the budget equals 0.1% of 43,200 minutes, or **43.2 minutes** of full outage.

Burn rates, for any target, over 30 days (720 hours):

| Burn rate | Window | Budget used in the window | Budget gone after |
|---|---|---|---|
| 14.4 | 1 hour | 14.4 x 1 / 720 = 2% | 50 hours |
| 6 | 6 hours | 6 x 6 / 720 = 5% | 5 days |
| 3 | 1 day | 3 x 24 / 720 = 10% | 10 days |
| 1 | 3 days | 1 x 72 / 720 = 10% | 30 days |

With a target of 99.9%, a burn rate of 14.4 is an error ratio of 1.44%. The mixin's default target for the API server is 99%, so there the same alert needs 14.4% bad requests. Set the target yourself before you trust the alert. Each window is paired with a short one (5 minutes for the first), so that the alert ends soon after the problem ends.

### Example 5: an alert from the documentation that never fires

The Kubernetes page about kube-state-metrics has an alert for pods that hang in termination. Its core is:

```text
count(kube_pod_deletion_timestamp) by (namespace, pod)
  * count(kube_pod_status_reason{reason="NodeLost"} == 0) by (namespace, pod) > 0
```

The intention: a pod is being deleted, *and* its node is not lost. The second half expects a series with the value 0. In kube-state-metrics v2.21.0 this metric is created only for a reason that is set, always with the value 1. `== 0` matches nothing, the product is empty, and the alert is silent for every stuck pod.

Written for missing data, it works in both cases:

```text
kube_pod_deletion_timestamp
  unless on (namespace, pod) (kube_pod_status_reason{reason="NodeLost"} == 1)
```

`unless` keeps the left side where the right side has no match. For the duration, compare with the clock: `time() - kube_pod_deletion_timestamp > 300`. The value is the time at which the grace period ends.

## Good practice

- **Use metrics-server for autoscaling and a real monitoring system for everything else.** Documented by the metrics-server project.
- **Scrape every instance directly.** Rule of thumb: counters are per process. To test it, look for a rate that is negative or jumps when you scrape through a balancer.
- **Give the scraper `nodes/metrics` and the listed URLs, nothing more.** Documented: `nodes/proxy` is not read-only. To test it, ask with `kubectl auth can-i get nodes --subresource=proxy --as=system:serviceaccount:monitoring:prometheus`. The answer should be no.
- **Alert on symptoms first.** Rule of thumb: page a person for failing or slow requests, and use causes (queue length, disk latency) for dashboards and tickets. To test it, count how many pages of the last month led to an action.
- **Prefer STABLE metrics, and list the ALPHA ones that you depend on.** The levels are documented. The list is my advice, because it is your checklist for each upgrade.
- **Set a sample limit on every target that a team controls.** Rule of thumb: about twice the present size. To test it, compare it with the automatic series `scrape_samples_scraped`.
- **Run monitoring outside the failure that it should report.** Rule of thumb: at least the outside probe and the test alert must not depend on this cluster. To test it, ask what you would receive if the whole cluster lost power.
- **Aggregate early.** Rule of thumb: use recording rules (queries whose results are stored as new series) for dashboards, and keep raw per-pod data for a short time.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `Metrics API not available` | metrics-server is missing, or its APIService is not available | `kubectl get apiservice v1beta1.metrics.k8s.io`, then the pod and its log |
| metrics-server runs but is never ready, its log shows certificate errors | The kubelet's serving certificate is not signed by a CA that metrics-server trusts | Sign the kubelet certificates ([[03 - Cluster PKI and Certificates]]). `--kubelet-insecure-tls` is meant for tests only |
| `kubectl get --raw /apis/metrics.k8s.io/v1/...` returns 404 | This metrics-server serves only `v1beta1` | Use `v1beta1` |
| One pod comes and goes in `kubectl top` | One of its containers restarts again and again. After each start the whole pod is left out until that container has complete data | Fix that container |
| 401 or 403 on a kubelet scrape | The kubelet does not accept webhook tokens, or `nodes/metrics` is missing | Check the kubelet's authentication settings, then the role |
| 403 on `/metrics/slis` or `/metrics/resources`, while `/metrics` works | Non-resource URLs are matched path by path | Add each path to the role |
| Controller manager, scheduler, etcd or kube-proxy are always down in Prometheus | They listen on `127.0.0.1` (kubeadm) | Use a collector with the host network on those nodes |
| A ServiceMonitor has no targets | It is not selected, or the port has no such name, or Prometheus may not read EndpointSlices in that namespace | Check the selectors, the Service, and the RBAC, in this order |
| Dashboards are empty after an upgrade | A metric was hidden or renamed, or only native histograms are stored | Search the help text of the old version for "Deprecated". Check `always_scrape_classic_histograms` |
| Sums from kube-state-metrics are suddenly too low | One shard is down, or a list permission is missing | Alert on `up` per shard and on list errors |
| Prometheus runs out of memory after a deployment | A new label with unlimited values | Find the metric (see Debugging), drop it, fix the code, set a limit |
| Several control plane targets fail together | The API server is down, so delegated authorization fails | Repair the API server first |

## Debugging

### Is the number missing, wrong, or true?

```mermaid
flowchart TD
  A{"Is the series there?"} -- "no" --> B{"Is up = 1 for the target?"}
  B -- "up is absent" --> B1["Discovery: selector, port name, RBAC"]
  B -- "up = 0" --> B2["Scrape: network, TLS, 401, 403, limits"]
  B -- "up = 1" --> B3["Source: hidden, leader only, no event yet, dropped by relabeling"]
  A -- "yes" --> C{"Is it plausible?"}
  C -- "no" --> C1["Unit, counter without rate, several sources added up, old timestamp"]
  C -- "yes" --> D["Believe it, and go to the mechanism file"]
```

### Look at the source itself

Reading the page directly answers whether the problem is before or after the scrape. Requests to a component:

```bash
kubectl get --raw /metrics | grep '^# HELP apiserver_resource_objects'
kubectl get --raw /apis/metrics.k8s.io/v1beta1/nodes
kubectl get --raw /apis/metrics.k8s.io/v1beta1/namespaces/shop/pods
kubectl top pod -n shop --containers
kubectl get apiservice v1beta1.metrics.k8s.io
```

An administrator can also read a kubelet page through the API server, for example `kubectl get --raw /api/v1/nodes/NODE/proxy/metrics/resource`. This uses `nodes/proxy`. It is fine for a person with full rights, and wrong as a permanent scrape path.

### Find the expensive metric

```text
# Series by metric name
topk(20, count by (__name__) ({__name__=~".+"}))

# Largest targets
topk(20, scrape_samples_scraped)

# Values of one label
count(count by (user_id) (http_requests_total))
```

The first query reads every series, so run it rarely on a large server. The page `/api/v1/status/tsdb` of Prometheus gives similar statistics cheaply.

### Which data belongs to which source

The name `container_memory_working_set_bytes` exists on `/metrics/resource` *and* on `/metrics/cadvisor`. If you scrape both, a sum without a filter counts everything twice. The cAdvisor page also has series for the pod and for the parent cgroups, with an empty `container` label. So filter by path and with `container!=""`.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 or the named project does | What it means for you |
|---|---|---|---|
| Component SLIs | The example shows `[ALPHA]`, and the page describes the gate `ComponentSLIs` ("Kubernetes Component SLI Metrics") | Both metrics are STABLE (`component-base/metrics/prometheus/slis/metrics.go`). The gate no longer exists | You can rely on them. Do not set the gate: an unknown gate stops the component |
| The list of metrics | "Kubernetes Metrics Reference" is generated for v1.37 | v1.38.0 has 28 more metrics, and 10 moved from ALPHA to BETA (`hack/tools/instrumentation/documentation/documentation-list.yaml`, my comparison) | Check the help text of your own component |
| Path of the pod resource metrics | The metrics reference says `/metrics`, "Metrics For Kubernetes System Components" says `/metrics/resources` | `/metrics/resources` (`cmd/kube-scheduler/app/server.go`) | Follow the second page |
| Metrics API version | The examples use `/apis/metrics.k8s.io/v1/` ("Resource metrics pipeline") | metrics-server v0.9.2 serves only `v1beta1` (its `pkg/api/install.go`) | The examples return 404 with this version |
| Alert for stuck pods | The rule on "Metrics for Kubernetes Object States" | It cannot fire with kube-state-metrics v2.21.0 (example 5) | Do not copy it |
| Fallback of CRI statistics | If the runtime lacks the metrics, the kubelet falls back to cAdvisor ("CRI Pod & Container Metrics") | This is true for the Summary API. For `/metrics/cadvisor`, only the CRI collector is registered when the gate is on, and `kubelet_metrics_provider` says `cri` (`pkg/kubelet/server/server.go`) | Before you turn the gate on everywhere, compare the page on one node |
| Source of container statistics | From the runtime, with cAdvisor as the alternative ("Tools for Monitoring Resources") | cAdvisor values win by default (`pkg/kubelet/stats/cri_stats_provider.go`). "Node metrics data" says the same | Follow "Node metrics data" |
| Allow-list file | The flag's help text shows a map below the key `allowListMapping`, and says that the flag overrides the file | The file must be a flat map, as on "Metrics For Kubernetes System Components". Setting both is an error (`component-base/metrics/api/v1/config.go`) | Use the flat form, and only one of the two |
| Values in `--allow-metric-labels` | The general format has a space after each comma | Values are not trimmed (`component-base/metrics/options.go`) | Write no spaces |
| Hidden metrics | The flag shows metrics hidden in the previous release | It shows all metrics that are hidden and still in the code (`component-base/metrics/options.go`) | More series than expected can appear |
| Role `system:monitoring` | Health paths and `/metrics` ("Using RBAC Authorization") | Also `/metrics/slis`, `/flagz`, `/statusz` and `nodes/metrics` (`plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`) | The role is enough for the kubelet, and it is wider than documented |
| PSI example | 0.74% of 10 seconds is "0.0074 seconds or 74 milliseconds" ("Understand PSI Metrics") | 0.0074 x 10 s = 0.074 s | 74 milliseconds is right |

## Checklist

- [ ] I know which pipeline answers which question, and I do not use metrics-server as a monitoring source.
- [ ] I can explain the difference between working set, usage and the limit.
- [ ] Every API server, scheduler, controller manager, etcd member, kubelet and kube-proxy is a target, or I know why not.
- [ ] The scraper has `nodes/metrics` and the listed URLs, and not `nodes/proxy`.
- [ ] Unauthenticated metrics ports are not reachable from pods or from outside.
- [ ] kube-state-metrics exports only the labels that I use, and its own port 8081 is scraped.
- [ ] Each important alert has a partner for missing data.
- [ ] The API is probed from outside the cluster, and a permanent test alert is watched from outside.
- [ ] I have a list of the ALPHA, BETA and deprecated metrics in my rules, and I check it before each upgrade.
- [ ] I have written objectives with an error budget, and an alert on the burn rate.
- [ ] Targets that teams control have a sample limit.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Compare the memory numbers.** Goal: see why they differ. Run a container that reads a large file several times. Observe the working set, the usage and the resident memory of the process over time, and explain each step.
2. **Lose data on purpose.** Goal: learn what silence looks like. Write an alert on a metric, then remove the permission of the scraper, then the target itself. Observe `up`, the series and the alert in each case.
3. **Break a label.** Goal: feel cardinality. Add a random value as a label to a test application, with a sample limit on its target. Observe the number of series, the memory of the monitoring system, and what happens at the limit.
4. **Watch a burst.** Goal: see what an average hides. Give a container a CPU limit and a load that comes in short bursts. Compare `kubectl top`, the throttling ratio and the CPU pressure.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Metrics For Kubernetes System Components: `/docs/concepts/cluster-administration/system-metrics/`
- Metrics for Kubernetes Object States: `/docs/concepts/cluster-administration/kube-state-metrics/`
- Kubernetes Metrics Reference: `/docs/reference/instrumentation/metrics/`
- Kubernetes Component SLI Metrics: `/docs/reference/instrumentation/slis/`
- Node metrics data: `/docs/reference/instrumentation/node-metrics/`
- CRI Pod & Container Metrics: `/docs/reference/instrumentation/cri-pod-container-metrics/`
- Understand Pressure Stall Information (PSI) Metrics: `/docs/reference/instrumentation/understand-psi-metrics/`
- Native Histogram Support for Kubernetes Metrics: `/docs/reference/instrumentation/native-histograms/`
- Resource metrics pipeline: `/docs/tasks/debug/debug-cluster/resource-metrics-pipeline/`
- Tools for Monitoring Resources: `/docs/tasks/debug/debug-cluster/resource-usage-monitoring/`
- Using RBAC Authorization: `/docs/reference/access-authn-authz/rbac/`
- Kubelet authentication/authorization: `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- kube-apiserver, kube-controller-manager and kube-scheduler references: `/docs/reference/command-line-tools-reference/`

Kubernetes Enhancement Proposals:

- KEP-1209: Metrics stability framework
- KEP-1748: Pod resource metrics
- KEP-2305: Metrics cardinality enforcement
- KEP-3466: Kubernetes component health SLIs
- KEP-4205: Expose PSI Metrics
- KEP-5207: metrics.k8s.io API definition
- KEP-5808: Native histogram support
- KEP-5905: Mixins migration

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/component-base/metrics/` (`opts.go`, `options.go`, `registry.go`, `metric.go`, `api/v1/config.go`, `features/kube_features.go`, `prometheus/slis/`)
- `hack/tools/instrumentation/documentation/documentation-list.yaml` (names, levels and labels)
- `pkg/kubelet/server/server.go`, `pkg/kubelet/server/auth.go`, `pkg/kubelet/server/stats/summary.go`, `pkg/kubelet/stats/cri_stats_provider.go`, `pkg/kubelet/metrics/collectors/`, `pkg/kubelet/cadvisor/cadvisor_linux.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`
- `vendor/github.com/google/cadvisor/lib/` (`container/libcontainer/handler.go`, `manager/container.go`, `metrics/prometheus.go`) and `vendor/github.com/opencontainers/cgroups/fs2/memory.go`
- `cmd/kube-scheduler/app/server.go`, `pkg/scheduler/metrics/resources/resources.go`, `cmd/kube-proxy/app/server.go`, `cmd/kubeadm/app/phases/controlplane/manifests.go`, `cmd/kubeadm/app/phases/etcd/local.go`
- `staging/src/k8s.io/apiserver/pkg/endpoints/metrics/metrics.go`, `staging/src/k8s.io/apiserver/pkg/server/healthz/healthz.go`, `staging/src/k8s.io/apiserver/pkg/server/options/authorization.go`, `staging/src/k8s.io/apiserver/pkg/storage/etcd3/metrics/metrics.go`, `staging/src/k8s.io/apiserver/pkg/apis/flowcontrol/bootstrap/default.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`
- `staging/src/k8s.io/kubectl/pkg/cmd/top/` and `staging/src/k8s.io/kubectl/pkg/metricsutil/metrics_printer.go`

Other projects:

- The GitHub repository `kubernetes-sigs/metrics-server` at tag v0.9.2: `README.md`, `FAQ.md`, `docs/command-line-flags.txt`, `manifests/base/`, `pkg/api/`, `pkg/scraper/`, `pkg/server/`, `pkg/storage/`
- The GitHub repository `kubernetes/kube-state-metrics` at tag v2.21.0: `README.md`, `docs/`, `internal/store/pod.go`, `examples/standard/`
- The GitHub repository `prometheus-operator/prometheus-operator` at tag v0.96.0: `Documentation/`, `example/prometheus-operator-crd/`
- The GitHub repository `prometheus-operator/kube-prometheus` at tag v0.19.0: `README.md`, `manifests/`
- The GitHub repository `kubernetes-monitoring/kubernetes-mixin` (now `kubernetes-sigs/kubernetes-mixin`) at tag version-1.6.0: `README.md`, `config.libsonnet`, `alerts/`, `dashboards/`
- The GitHub repository `kubernetes-sigs/prometheus-adapter` at tag v0.12.0: `README.md`
- The GitHub repository `prometheus/prometheus` at tag v3.17.0: `docs/configuration/configuration.md`, `docs/querying/basics.md`, `docs/querying/functions.md`, `docs/storage.md`
- Prometheus, Metric and label naming, read 2026-12-28: `https://prometheus.io/docs/practices/naming/`
- Google, The Site Reliability Workbook, chapter Alerting on SLOs (origin of the burn rate method), read 2026-12-28: `https://sre.google/workbook/alerting-on-slos/`

## Self-check questions

1. `kubectl top pod` shows 100m for a container with a limit of 500m, but its requests are slow and it is throttled. How can both be true?
2. A container's memory usage is at 95% of its limit, and its working set is at 40%. Is it about to be killed?
3. Why does metrics-server need two samples, and what do you see right after a container restarts?
4. A colleague gives the monitoring ServiceAccount `get` on `nodes/proxy`, "because it is only reading". What do you answer, and what do you grant?
5. You upgrade, and an alert on a STABLE metric never fires again. How could that happen without a broken promise?
6. You scrape `/metrics/slis` every 5 seconds, but the health values change at most every 10 seconds. Why?
7. An alert reads `rate(some_errors_total[5m]) > 0`. Name two situations with errors in which it stays silent.
8. The error ratio of the API server is not available during an outage. Which measurement do you need?

> [!success]- Answers
> 1. The CPU value is an average over the window, about 15 seconds. The limit is enforced in much shorter periods. Bursts are throttled while the average stays low.
> 2. Probably not. The difference is inactive file cache, which the kernel drops before it kills. Watch the working set and the memory pressure.
> 3. The kubelet publishes a counter of CPU seconds, and a rate needs two points. After a restart the container has no valid earlier sample, so the whole pod is missing until there is one. A young container can use its start time instead.
> 4. The permission opens the kubelet API, including the execution of commands, so it is not read-only. Grant `get` on `nodes/metrics` and scrape the kubelet directly.
> 5. It was deprecated at least three minor releases ago and is now hidden. The rule returns no data, and no data does not fire.
> 6. The values are recorded when a health endpoint is called, for example by a probe every 10 seconds, and not by the scrape.
> 7. The first error creates the series, and a rate needs an earlier sample. Or the target is down or not discovered, so the series does not exist. A hidden or renamed metric is a third case.
> 8. A probe from outside the cluster. A server that is down reports nothing about itself.

**Next:** [[03 - Events, Audit Logs and Tracing]]
