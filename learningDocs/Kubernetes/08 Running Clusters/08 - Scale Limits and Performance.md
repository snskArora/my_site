#kubernetes #operations

# Scale Limits and Performance

> [!abstract] What you will learn
> - Why "how many nodes can a cluster have?" has no single answer, and what the scalability envelope is.
> - Every documented threshold, with its source, and which limits are hard and which only make the cluster slower.
> - What the three official service level objectives measure, and what they leave out.
> - For each dimension (etcd, watches, lists, controllers, Services, nodes, addresses, scheduling, events, custom resources): what limits it, what it looks like, and which metric to watch.
> - How to size a cluster on paper, worked through for 1,000 nodes and again for 5,000.
> - Which settings the Kubernetes project changes for its own 5,000-node tests, and what each one trades.
> - How to load test, and what simulated nodes cannot show you.
> - When several smaller clusters are the better answer.

## Summary

Kubernetes documents a largest supported cluster: 5,000 nodes, 150,000 Pods, 110 Pods per node, 300,000 containers. These numbers are true and often misread. They are not four independent limits. They describe corners of one shape, and a cluster can leave that shape long before it reaches any of them.

Five facts carry most of this file:

1. **Scale has many dimensions, and they share the same resources.** Nodes, Pods, Services, objects, watchers and the rate of change all load the same API servers and the same etcd. Using more of one leaves less for the others.
2. **Most thresholds are soft.** Crossing them makes the cluster slower. A few are hard: address ranges, etcd's space quota and the maximum object size. Those fail at once.
3. **Rate of change usually hurts before size.** One write to an object that N clients watch costs N messages. If every node both writes and watches, the cost grows with the square of the node count.
4. **Defaults are made for modest clusters.** etcd's 2 GiB quota, a `/24` of addresses for each node, 20 requests per second for each controller, and ten old ReplicaSets for each Deployment all need a decision before a cluster becomes large.
5. **The official numbers come from one test setup**: strong control plane machines, many small nodes, and a particular mix of workloads. Your mix is different, so measure it.

This file is the map. Each mechanism is explained in its own file, which is linked where it matters. What a cluster costs is in [[09 - Cost and Efficiency]].

It describes Kubernetes v1.38.0. The SIG Scalability documents are from the repository `kubernetes/community` at commit `fe52063599dd` (2026-12-23). A SIG is a special interest group, one of the teams that build Kubernetes. "Derived" marks my own reading of the code, and "estimate" marks my own arithmetic.

## What "scale" means

### The envelope

SIG Scalability calls the set of configurations that Kubernetes supports the **scalability envelope**. Think of a space in which each axis is one quantity: nodes, Pods for each node, Services, backends for each Service, Secrets, namespaces, Pod churn and so on. The envelope is the region of this space in which the cluster still performs well. The thresholds document lists its properties:

| Property | What it means for you |
|---|---|
| It is not a cube, because dimensions depend on each other | You cannot check each number separately and conclude that all is well |
| It is not convex | Two configurations that both work do not guarantee that one in between works |
| The further you go along one dimension, the smaller the cross-section of the others | At 5,000 nodes there is less room for everything else |
| It is bounded | There is an end in every direction |
| It can be decomposed into smaller envelopes | You can study a few dimensions at a time |

Two caveats of the same document matter as much as its numbers. In most cases a threshold is **not a hard limit**: performance degrades, and nothing fails at once. And many cluster-wide thresholds are given for the **largest possible cluster**; for smaller clusters "the limits are proportionally lower".

> [!warning] A small cluster does not have the limits of a large one
> 150,000 Pods is the figure for 5,000 nodes. Read literally, the proportion gives about 30,000 Pods and 2,000 Services at 1,000 nodes. The reason is practical: a smaller cluster normally has a smaller control plane, and the tests at that size use proportionally fewer objects.

### Three kinds of limit

It helps to sort every number by what happens when you pass it. The grouping is mine.

| Kind | Examples | What you see | What helps |
|---|---|---|---|
| **Hard** | Pod and Service ranges, node ports, etcd quota, object size, `maxPods` | A clear error, at once | Plan before you build |
| **Rate** | Client request limits, API Priority and Fairness, disk flushes in etcd | Work arrives late, queues grow | Raise the limit, or do less |
| **Soft** | Object counts, watch counts, rules on a node | Latency and memory grow | Reduce, spread or split |

### Promise and counter-promise

SIG Scalability defines scalability as a contract, in the form "you promise, we promise". If you configure the cluster correctly, use the extension features reasonably, and keep the load within the recommended limits, then the service level objectives are met. The conditions on your side include:

- Appropriately sized control plane machines, and **Events in a separate etcd**.
- Object counts within the thresholds.
- Webhooks that are highly available and fast, and custom resources within their thresholds.
- **Churn of at most 20 per second**, where churn is the number of Pod spec creations, updates and deletions plus the number of user requests in a given second.

A standard kubeadm cluster does not meet the second half of the first condition, because it keeps Events in the main etcd. So even the official promise does not formally cover it. That does not make such a cluster bad. It means that nobody has promised you the numbers.

## The documented thresholds

### Kubernetes documentation

"Considerations for large clusters" says that v1.38 is designed for configurations that meet **all** of these criteria: at most 110 Pods for each node, 5,000 nodes, 150,000 Pods in total and 300,000 containers in total.

They cannot all be at their maximum together. 5,000 nodes with 110 Pods each would be 550,000 Pods. At 5,000 nodes the average is 150,000 / 5,000 = **30 Pods for each node**. With 110 Pods on every node, the Pod limit is reached at 150,000 / 110 = **1,363 nodes**.

### SIG Scalability thresholds

From `sig-scalability/configs-and-limits/thresholds.md`. "TBD" in the original means that nobody has established a number. I leave those rows out, but there are many, among them Secrets, ConfigMaps, DaemonSets, Jobs, StatefulSets and all endpoints together.

| Quantity | In one namespace | In the cluster |
|---|---|---|
| Nodes | n/a | 5,000 |
| Namespaces | n/a | 10,000 |
| Pods | 3,000 | 150,000 |
| Pods on one node | min(110, 10 × cores) | min(110, 10 × cores) |
| Services | 5,000 | 10,000 |
| Endpoints of one Service | 250 | n/a |
| Deployments | 2,000 | TBD |
| Access tokens | 2,000 | 2,000 |
| Token verifications | 5,000 per second | 5,000 per second |

For storage, the limits apply to **each built-in resource type**:

| Quantity | For one resource type |
|---|---|
| Objects, except Events | 150,000 |
| Events | 1,000,000 |
| Size of one object | 1.5 MB |
| Total size | 3 GB |

Three rows surprise people:

- **3,000 Pods in one namespace.** 150,000 Pods need at least 50 namespaces to stay inside.
- **250 endpoints for one Service.** A larger Service works. EndpointSlices were designed for it, and the project's test suite includes a Service with 1,000 endpoints. But you are then beyond the published threshold.
- **10 Pods for each core.** A node with 4 cores should carry 40 Pods, not 110. The kubelet does not enforce this by default.

### Custom resources

The thresholds above are for built-in types only. For custom resources, the numbers are in KEP-95, the enhancement proposal that made them stable:

| Quantity | Suggested maximum |
|---|---|
| CustomResourceDefinitions in a cluster | 500 |
| Custom resources in total, objects up to 50 kB | 40,000 with 4 GB of etcd storage, 80,000 with 8 GB |
| Objects of one definition, up to 10 kB each | 1,500 in one namespace, 10,000 in the cluster |
| 10 to 25 kB each | 600 and 4,000 |
| 25 to 50 kB each | 300 and 2,000 |

The limit of 500 definitions has nothing to do with etcd. It comes from the time needed to publish the OpenAPI schema again after a change, slightly over 35 seconds with 500 definitions when it was measured. These numbers are old, from before the watch cache could answer consistent reads, so treat them as cautious. The namespace column was derived from a 5-second objective that has since become 30 seconds.

### Limits set by defaults

These come from the v1.38.0 source. Each creates a limit that you can meet without having chosen it.

| Setting | Default | Limit it creates | Where |
|---|---|---|---|
| kubelet `maxPods` | 110 | Pods on a node | `pkg/kubelet/apis/config/v1beta1/defaults.go` |
| kubelet `podsPerCore` | 0, no limit | If set, capacity = min(cores × `podsPerCore`, `maxPods`) | `pkg/kubelet/nodestatus/setters.go` |
| Node range size | `/24` for IPv4, `/64` for IPv6 | Nodes = 2^(node mask - cluster mask) | `cmd/kube-controller-manager/app/core.go` |
| Service range | kubeadm: `10.96.0.0/12`. API server without the flag: `10.0.0.0/24`, deprecated | Services with a cluster IP | `cmd/kubeadm/app/apis/kubeadm/v1beta4/defaults.go`, `pkg/kubeapiserver/options/options.go` |
| Node port range | 30000 to 32767 | 2,768 ports for all NodePort and LoadBalancer Services | `pkg/kubeapiserver/options/options.go` |
| `--max-endpoints-per-slice` | 100 | Size of an EndpointSlice | `pkg/controller/endpointslice/config/v1alpha1/defaults.go` |
| `--max-requests-inflight` + `--max-mutating-requests-inflight` | 400 + 200 | 600 seats on each API server | `apiserver/pkg/server/config.go` |
| Watch history for each resource | 100 to 102,400 events, target 75 s | How long a client may be disconnected | `apiserver/pkg/storage/cacher/watch_cache_history.go` |
| Request body | 3 MiB | Size of one write request | `apiserver/pkg/server/config.go` |
| etcd `--max-request-bytes` | 1.5 MiB | Size of one stored object | etcd `server/embed/config.go` |
| ConfigMap and Secret data | 1 MiB | Data in one object | `pkg/apis/core/types.go` |
| All annotations of one object | 256 KiB | | `apimachinery/pkg/api/validation/objectmeta.go` |
| etcd `--quota-backend-bytes` | 2 GiB | The whole database file | etcd `server/storage/quota.go` |
| Controller manager client | 20 per second, burst 30 | Requests of each controller | `pkg/controller/apis/config/v1alpha1/defaults.go` |
| Scheduler client | 50 per second, burst 100 | Bindings | `pkg/scheduler/apis/config/v1/defaults.go` |
| kubelet client | 50 per second, burst 100 | Status updates from one node | `pkg/kubelet/apis/config/v1beta1/defaults.go` |
| kubelet event client | 50 per second, burst 100 | Events from one node | the same |
| `--event-ttl` | 1 hour | How many Events are stored at once | `pkg/controlplane/apiserver/options/options.go` |

The request body may be twice as large as an etcd request on purpose. A comment in the source explains it: the body may be JSON, and it becomes smaller when it is converted to protobuf for etcd. (Protobuf is a compact binary format.) Custom resources are stored as JSON, so they gain nothing from this. A custom resource of 2 MB passes the first check and fails at etcd.

## The service level objectives

A **service level indicator** (SLI) says what is measured. A **service level objective** (SLO) sets a target for it. Three SLOs are official. All others are marked "work in progress" and have no number: the documents literally say "≤ X".

| | Mutating API calls | Read-only API calls | Pod startup |
|---|---|---|---|
| **Measured** | Latency of `POST`, `PUT`, `PATCH`, `DELETE` on single objects, for every pair of resource and verb | Latency of get and list, for every pair of resource and scope | From the Pod's creation timestamp until all its containers are reported as started and this is observed through a watch |
| **Target (99th percentile)** | ≤ 1 s | ≤ 1 s for one object, ≤ 30 s for a namespace or the whole cluster | ≤ 5 s |
| **Left out** | Webhook time, queue time in API Priority and Fairness, virtual and aggregated resources, custom resources | The same, and watches | Image pulls, init containers, Pods that mount other volumes than Secret, ConfigMap, downward API and `emptyDir`, Pods that cannot be scheduled at once |
| **Metric** | `apiserver_request_sli_duration_seconds` (alpha) | The same | `kubelet_pod_start_sli_duration_seconds` (alpha) |

Common conditions: a default installation, the thresholds respected, churn of at most 20 per second. The value is the 99th percentile over 5 minutes, judged per **cluster-day**. A footnote explains that the SLO is about the fraction of good minutes in a day.

### How to read them

- **They are floors, not goals.** The overview itself says that they guarantee "that cluster isn't completely dead" and do not meet user expectations in many areas. A cluster whose lists take 29 seconds meets the objective.
- **What is left out is often what hurts.** A slow webhook delays every user and does not touch the SLI. So watch `apiserver_request_duration_seconds` (stable), which includes webhook and queue time, *and* the SLI metric. The difference between them is the part that you added yourself.
- **The list objective is generous on purpose.** It was 5 seconds for a namespace. SIG Scalability raised it, because namespaces with tens of thousands of objects became normal.
- **The API objective does not cover custom resources.** KEP-95 set its targets with the same method, but the official SLO excludes them.
- **The startup metric is wider than the SLI.** Derived: the kubelet excludes a Pod only if it sees `PodScheduled=False`. But a kubelet receives a Pod only after it was bound, and binding sets this condition to true. So a Pod that waited 10 minutes for a new node is counted with those 10 minutes. The SLO document admits that this exclusion is easy in tests and still an open question in production. When the metric is bad, compare it with `scheduler_pod_scheduling_sli_duration_seconds` before you blame the nodes.

### Indicators without a target

These are defined, but promise nothing: startup of stateful Pods, network programming latency (from a change of a Service or its ready Pods until the node's rules are updated), DNS programming latency, in-cluster network latency, DNS latency, first packet latency, throughput, watch latency, and the latency of admission plugins and webhooks.

They are still a good list of what to measure. `kubeproxy_network_programming_duration_seconds` implements the second one.

## What limits each dimension

```mermaid
flowchart TB
  C["Clients: kubelets, kube-proxy, controllers, agents, people"] -->|"lists: seats and memory"| A["API servers"]
  C -->|"writes: seats"| A
  A -->|"watch events: network and CPU"| C
  A -->|"writes: disk flush, quota"| E[("etcd")]
  E -->|"one watch for each resource"| A
  K["Controllers and scheduler"] -->|"client rate limits"| A
  A -->|"EndpointSlices"| P["Rules on every node"]
```

### etcd: size and write latency

**What limits it.** Every write waits for a disk flush on a majority of the members. Total throughput survives a slow disk, because etcd groups writes, but the latency of each write does not. The database holds all live objects *plus* every version written in the last 5 to 10 minutes. When the file of any member reaches the quota, the whole cluster refuses writes.

**What grows it.** Object count times size, and write rate times size. The second is easy to overlook: a controller that rewrites a 100 KB object ten times a second adds 600 MB of history in ten minutes.

A hidden multiplier is `revisionHistoryLimit`. Its default of 10 keeps ten old ReplicaSets for each Deployment, so 13,637 Deployments with full history hold 13,637 × 11 = 150,007 ReplicaSets, above the threshold for one type.

**Where it is explained.** [[02 - etcd for Kubernetes - Data, Sizing and Operations]] for sizing, [[01 - etcd Internals - Raft, MVCC and bbolt]] for the mechanism.

**Watch.** `etcd_disk_wal_fsync_duration_seconds` (99th percentile below 10 ms), `etcd_mvcc_db_total_size_in_bytes` against `etcd_server_quota_backend_bytes`, and `apiserver_resource_objects` and `apiserver_resource_size_estimate_bytes` to see *which* resource grows.

### Watch fan-out and the watch cache

**What limits it.** The API server keeps one watch per resource on etcd and copies each event to every interested client. The encoding is done once and shared, but the event is sent to each client separately. So the cost of a write is roughly the object size times the number of watchers.

This gives three patterns:

| Pattern | Example | Growth with N nodes |
|---|---|---|
| Each event goes to one node | A kubelet watches Pods with `spec.nodeName=<itself>` | Linear |
| Each event goes to all nodes | kube-proxy watches all EndpointSlices | N for each change |
| Every node writes, and every node watches | An agent on each node watches all Nodes | **N²** |

The third pattern is the classic mistake. Each kubelet writes its Node status at least every 5 minutes. With 1,000 nodes, an agent that watches all Nodes from every node receives 1,000 / 300 × 1,000 = 3,333 events per second in total. At 15 KB each this is 50 MB per second. With 5,000 nodes it is 83,333 events and 1.25 GB per second, for a cluster in which nothing happens. (Estimate, with the node size assumed.) The frequent heartbeat every 10 seconds is a separate tiny object, the Lease, so it does not add to this.

**ConfigMaps and Secrets add watches quietly.** By default, a kubelet opens **one watch for each ConfigMap and Secret** that its pods use (derived from `pkg/kubelet/util/manager/watch_based_manager.go`). That includes `kube-root-ca.crt` in each namespace, which the automatic token volume mounts. These watches are cheap when idle, but there are many. **Documented**: marking them `immutable: true` significantly reduces the load on the API server, because the kubelet closes the watch.

**Memory.** Each API server holds every object of every cached resource, decoded, plus the recent history. For 150,000 Pods, the storage file estimates about 5.5 GB for each API server, for Pods alone.

**A restart is the worst moment.** A new API server has an empty history. A client that returns with an older version than the server's first one must fetch the full state again. If thousands do so together, that is the largest load the server ever sees. The project's 5,000-node test on Google Cloud therefore restarts an API server on purpose.

**Where it is explained.** [[03 - Storage, Resource Versions and the Watch Cache]].

**Watch.** `apiserver_longrunning_requests{verb="WATCH"}` by resource, `apiserver_watch_events_sizes` (bytes sent), `apiserver_watch_cache_stalled_watchers`, `watch_cache_capacity` (102,400 means that the time window is shrinking), and the memory of the process.

### Lists, and API Priority and Fairness

**What limits it.** A list costs memory and CPU in proportion to the objects that must be **read**, not to those returned. A label selector that matches three Pods still walks through all Pods in the scope. API Priority and Fairness charges for this: one seat for every 100,000 estimated bytes, at most 10 seats for a list from the cache, out of 600 seats in total.

v1.38 has improved this a lot. Consistent lists are normally answered from the watch cache (stable since 1.34, no gate any more), and since v1.38 consistent reads of a single object are too (`ConsistentGetFromCache`, beta, on). Older snapshots are served from memory, and informers get their first state as a stream instead of one large answer (`WatchList`, stable). Lists are cheaper than old advice suggests. Events are the exception: they are not cached, so every list of Events goes to etcd.

**What overload looks like.** Requests wait in queues, then receive status 429 with `Retry-After`. That is the protection working. If the API server is killed for using too much memory instead, the protection was set too wide.

**Where it is explained.** [[04 - API Priority and Fairness]].

**Watch.** `apiserver_flowcontrol_rejected_requests_total`, `apiserver_flowcontrol_request_wait_duration_seconds`, `apiserver_flowcontrol_priority_level_seat_utilization`, and `apiserver_storage_list_fetched_objects_total` against `apiserver_storage_list_returned_objects_total`: a large ratio reveals selective lists over large collections.

### Controllers: memory and request rate

**What limits it.** Two separate things. An informer holds every object of its type in memory, and for a short time twice during a relist. And each controller in kube-controller-manager may send only 20 requests per second after a burst of 30.

The second limit decides how fast a large cluster can change. A rollout that replaces 3,000 Pods needs 3,000 creations and 3,000 deletions, all from the ReplicaSet controller: at least (6,000 - 30) / 20 = **about 5 minutes**, however fast everything else is. More workers (`--concurrent-replicaset-syncs`) do not change that.

**Every operator you install has its own informers.** Ten operators that each cache all Pods hold ten more copies of them. Restrict their caches by namespace, by label, or to metadata only.

**Where it is explained.** [[01 - Controllers, Informers and the Reconciliation Loop]] and [[04 - The Built-in Controllers and the Cloud Controller Manager]].

**Watch.** `workqueue_depth`, `workqueue_queue_duration_seconds`, and the memory of each controller. If a queue grows and the CPU is idle, suspect the client limit.

### Services, EndpointSlices and kube-proxy

**What limits it.** Two costs with different causes:

- **The change reaches every node.** One new endpoint rewrites one slice of up to 100 endpoints, about 10 KB, and kube-proxy on every node receives it. KEP-752 calculates 50 MB for one such change in a cluster of 5,000 nodes. A rolling update of 20,000 endpoints sends about 1 TB. With the old Endpoints object it would have been 200 TB.
- **Every node holds all rules.** In `iptables` mode, a Service with one port and n endpoints needs about 3n + 2 rules. 10,000 Services with 10 endpoints each make 320,000 rules on *every* node. Each update must also rewrite the chain with one rule for every Service.

The `nftables` mode (stable) avoids the second cost: an update is proportional to the change. **Documented**: the mode is designed for better performance and scalability than `iptables`. For the packets themselves, the difference becomes noticeable only with tens of thousands of Services. The project's own 5,000-node test on Google Cloud runs with `nftables`, and the one on AWS with `iptables`.

**Readiness that flaps is expensive.** A probe that fails and recovers writes the slice twice. Multiply by the number of nodes.

**Where it is explained.** [[04 - Services and EndpointSlices]] and [[05 - kube-proxy and the Service Data Plane]].

**Watch.** `kubeproxy_sync_proxy_rules_duration_seconds`, `kubeproxy_network_programming_duration_seconds`, `kubeproxy_sync_proxy_rules_iptables_total`, and `endpoint_slice_controller_endpointslices_changed_per_sync`.

### Cluster DNS

CoreDNS keeps all Services and EndpointSlices in memory. Its scaling guide gives the formula MB = (Pods + Services) / 1000 + 54 for default settings. kubeadm sets a memory limit of 170Mi, which is 178 MB. By the formula, the limit is reached at about 124,000 Pods and Services together. The project's tests raise it to 340Mi at 5,000 nodes. This is a good example of what the documentation says about add-ons in general: their default limits come from small and medium clusters. See [[07 - Cluster DNS and Service Discovery]].

### Pods on one node

**What limits it.** `maxPods` is a number the kubelet reports, not a measurement of what the node can bear. The real costs are:

- **The PLEG.** The pod lifecycle event generator lists all containers every second. If no list succeeds for 3 minutes, the node becomes `NotReady`. More containers and a slow disk make each list slower.
- **Status updates.** The kubelet writes Pod statuses one after another, with two requests for each. At 50 requests per second this is at most about 25 updates per second. When 200 Pods start together, the last one becomes `Ready` in the API seconds after it is ready in fact.
- **Exec probes, log files, inotify instances, process IDs, connection tracking.** [[04 - Node Operating System, Kernel and Runtime Setup]] has the arithmetic. The default of 128 inotify instances for each user is often reached first.
- **The overhead of the kubelet and the runtime**, which grows with the number of pods and must be reserved.
- **What is lost at once.** A node with 250 pods that fails produces 250 replacements, 250 bindings and many endpoint changes in one burst.

**The formula of the threshold is a setting.** This fragment gives exactly min(110, 10 × cores):

```yaml
# fragment of a KubeletConfiguration
maxPods: 110
podsPerCore: 10
```

Above 110 you leave the documented range. Test it with your own images and probes, and make sure that the node's address range fits.

**Where it is explained.** [[01 - The Kubelet - Architecture and the Sync Loop]].

**Watch.** `kubelet_pleg_relist_duration_seconds`, `kubelet_pod_status_sync_duration_seconds`, `kubelet_runtime_operations_duration_seconds`.

### Addresses

Address ranges are the least forgiving dimension: they fail hard, and they are difficult to change later.

- **Nodes.** With one block for each node, the number of nodes is 2^(node mask - cluster mask). A `/16` with `/24` blocks ends at 256 nodes. The next node gets the event `CIDRNotAvailable`, and pods on it get no network. The size is the same for every node.
- **Pods on a node.** A `/24` has 253 usable addresses with the usual plugins, enough for 110 pods. A `/26` has 61. The scheduler does not know this and still places 110.
- **IPv6.** The node mask may be at most 16 bits longer than the cluster mask, so one range serves at most 65,536 nodes.
- **Services.** A `/24` has 254 addresses. You can add a second range later with a ServiceCIDR object.
- **Node ports.** 2,768 in total. Every LoadBalancer Service takes one for each port unless it sets `allocateLoadBalancerNodePorts: false`.
- **Cloud limits.** Plugins that give pods addresses from the cloud network have other limits: addresses for each network interface, and routes for each routing table. They depend on the provider ([[01 - EKS - What Differs]], [[03 - GKE and AKS - What Differs]]).

**Where it is explained.** [[01 - The Network Model and CNI]].

**Watch.** `node_ipam_controller_cidrset_usage_cidrs`, `kube_apiserver_clusterip_allocator_available_ips`, `kube_apiserver_nodeport_allocator_available_ports`. If your network plugin manages addresses itself, use its own metrics.

### Scheduler throughput

**What limits it.** Scheduling decisions run strictly one after another, but the decision is rarely the bottleneck. The project's benchmark requires an average of at least 680 Pods per second with 5,000 nodes and 10,000 simple Pods, with the client limit raised far above the default. With the default client limit of 50 requests per second, bindings cannot exceed 50 per second for long.

What makes the decision itself slow is **required and preferred pod affinity and anti-affinity**, topology spread, and extenders. SIG Scalability's case studies describe a cluster in which an anti-affinity rule on the DNS pods delayed their start so much that cluster creation timed out, at 2,000 nodes.

In a large cluster the scheduler does not score all nodes. By default it stops at 420 suitable nodes out of 1,000, and at 500 out of 5,000.

**Where it is explained.** [[01 - The Scheduler - Queue, Cycle and Framework]] and [[03 - Placement - Affinity, Taints and Topology Spread]].

**Watch.** `scheduler_pending_pods{queue="active"}`, and `scheduler_scheduling_algorithm_duration_seconds` against `scheduler_scheduling_attempt_duration_seconds`.

### Events

Events are small, but there are many, and they live for an hour. They are written at the worst time, because every failure produces them. Three brakes exist:

1. **In the client.** Similar events are combined, and each source may send a burst of 25 about one object, then one every 5 minutes.
2. **In the kubelet.** 50 events per second for each node. With 1,000 nodes this still allows 50,000 per second, so it protects a node and not the cluster.
3. **In the API server.** The admission plugin `EventRateLimit` (alpha, off by default) sets limits for the server, a namespace, a user, or a source and object. An event above the limit gets 429 and is lost.

The strongest measure is a **separate etcd for Events**, with `--etcd-servers-overrides`. It is a documented recommendation for large clusters and a condition of the SLOs. It isolates the load. It does not isolate failures: the API server also depends on the second etcd. See [[02 - etcd for Kubernetes - Data, Sizing and Operations]] and [[03 - Events, Audit Logs and Tracing]].

### Custom resources, webhooks and extensions

- **Size.** SIG Scalability's advice: keep objects below about 20 kB. Up to 100 kB is acceptable if they rarely change. Above that, talk to them first. Do not collect many sub-objects in one object. That was the mistake of Endpoints.
- **Encoding.** Custom resources are stored and sent as JSON, which is larger and slower to parse than protobuf.
- **Definitions.** Each served version of each definition has its own watch cache, handlers and schema. Hundreds of definitions cost memory even without any objects.
- **Conversion webhooks** run when stored objects are read into the cache. A slow one delays every reader.
- **Admission webhooks** add their latency to each matching write, and take the cluster down with them if they fail closed.
- **Your controller** is subject to all the rules above. The usual errors are status writes that trigger the next reconcile, and full lists in a loop.

See [[01 - Custom Resources and CRDs]] and [[04 - Writing Controllers with controller-runtime]].

## Tuning for large clusters

### What the project itself changes

The best evidence for useful settings is the configuration with which Kubernetes is tested at 5,000 nodes. The table compares it with the defaults. It comes from the repositories `kubernetes/kops` (commit `b495344ff8d1`) and `kubernetes/test-infra` (commit `8d1eda442e05`), for the job `ci-kubernetes-e2e-gce-scale-performance-5000`.

| Setting | Default | In the test | What it trades |
|---|---|---|---|
| Control plane | | 3 machines of type `c4d-standard-96` | Money |
| Workers | | 5,000 machines of type `e2-medium` | Tests the control plane, not node density |
| etcd quota | 2 GiB | 32 GiB (20 GiB on AWS) | Longer defragmentation and recovery, more memory. etcd suggests at most 8 GiB for normal environments |
| Events | Main etcd | A second etcd | One more cluster to operate |
| etcd volumes | | 10,000 IOPS | Money |
| API server compaction interval | 5 min | 150 s | Less history in etcd, shorter life of `continue` tokens |
| API server seats | 400 + 200 = 600 | 640 + 0 = 640 | More memory at peak. Almost unchanged, even on a very large machine |
| Controller manager client | 20, burst 30 | 500, burst 500 | Controllers can overload the API server |
| Scheduler client | 50, burst 100 | 100, burst 100 | The same |
| kubelet client | 50 per second | 100 per second | The same, times 5,000 |
| `--endpointslice-updates-batch-period` | 0 | 500 ms | New endpoints appear up to 0.5 s later, but with fewer writes |
| `--delete-collection-workers` | 1 | 16 | Faster namespace deletion, more parallel load |
| kube-proxy mode | `iptables` | `nftables` (AWS: `iptables`) | Needs a newer kernel. Some behaviour differs |
| `maxPods` | 110 | 96 | |
| Pod range | | `10.64.0.0/10` | 4 million addresses |
| CoreDNS memory limit | 170Mi | 340Mi | |

Two lessons are easy to miss. The project multiplies the controller manager's request rate by 25, but leaves the concurrency of the API server almost alone. The first removes an artificial brake, and the second is the safety belt. And the nodes are tiny: a green result says nothing about nodes with 110 busy pods.

> [!warning] Do not copy this table
> These values belong together with machines of 96 virtual CPUs. A client limit of 500 against a control plane with 4 CPUs removes the brake without giving you an engine. Raise one setting at a time, and only when a metric shows that it is the bottleneck.

### Other knobs

| Knob | Use it when | Trade |
|---|---|---|
| Larger control plane machines | Always first. **Documented**: scale vertically, then horizontally once the return falls | A restart of a larger process takes longer |
| More API servers | Watch traffic or CPU is the limit | Each has its own full cache. More watches on etcd |
| `--goaway-chance` (start with 0.001) | Connections gather on one server after a restart | Clients reconnect more often. Never with a single API server or without a load balancer |
| `--watch-cache-max-events` | Memory grows because of large objects that change often | Clients get "too old" errors sooner |
| `revisionHistoryLimit` of 2 or 3 | ReplicaSets dominate the object count | Fewer revisions to roll back to |
| `--event-ttl` below 1 hour | Events fill etcd | Less evidence after an incident. Export them first |
| `immutable: true` on ConfigMaps and Secrets | Many watches on them | A change needs a new object |
| `percentageOfNodesToScore` | The *algorithm* is slow, which you have measured | Worse placement |
| `nodeStatusUpdateFrequency`, `nodeStatusReportFrequency` | Rarely. Setting only the first multiplies status writes by 30 | See [[01 - The Kubelet - Architecture and the Sync Loop]] |
| `ShardedListAndWatch` (beta, on since v1.38) | One controller replica cannot digest all events | The controller must be written for it |

The most effective tuning is usually not a flag. It is one agent less that watches everything, one controller that stops writing unchanged status, or objects that become smaller.

### Node autoscaling at scale

An autoscaler changes the picture in two ways. It makes the node count a variable, so size address ranges for its **maximum**, not for today. And it adds churn: each new node means DaemonSet pods, image pulls, routes and new watches. **Documented**: add nodes in batches with pauses, because some cloud providers limit the rate of new instances, and raise the provider's quotas first. See [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].

## Load testing

### What to simulate

Your production mix, not the largest number you can reach. A useful test has four parts:

1. **State.** The number and *size* of objects as you expect them. Empty ConfigMaps and Pods with one container prove little. The project's test on Google Cloud now pads its Pods to 30 KB for this reason.
2. **Watchers.** The agents and operators that you really run. They cause most of the fan-out.
3. **Churn.** Rollouts, autoscaling, jobs, and node replacement, at the peak rate.
4. **Faults.** Restart an API server, lose an etcd leader, drain a rack, during the load.

Then increase **one** dimension until an objective breaks. The point where it breaks, and the metric that moved first, is the result. The number alone is not.

### The tools

| Tool | Version read | What it does |
|---|---|---|
| **ClusterLoader2** (`kubernetes/perf-tests`) | Commit `ab827c4dd4b2` (2026-12-18), no release tags | The official framework. A test in YAML declares states ("this many Deployments") and how fast to reach them. It measures against the SLOs and fails if they are missed |
| **kube-burner** | v2.9.0 | Creates, patches, reads and deletes objects at a chosen rate, with churn. It records latencies of Pods, nodes, Services, volumes and more, and collects Prometheus metrics. It can fail on thresholds |
| **kwok** (Kubernetes WithOut Kubelet) | v0.8.0 | Simulates nodes and pods. One controller, not one agent for each node, plays the status updates that kubelets would send |
| **scheduler_perf** (in the Kubernetes repository, `test/integration/scheduler_perf`) | v1.38.0 | Benchmarks only the scheduler, against an API server and etcd without nodes |

**Kubemark**, the older simulator with "hollow" kubelets, was removed from the Kubernetes repository in v1.38. SIG documents still describe it.

### What the official load test does

`clusterloader2/testing/load/config.yaml` creates **30 Pods for each node** by default, so 150,000 at 5,000 nodes, exactly the documented maximum. A quarter of the Pods are in groups of 250, a quarter in groups of 30, and half in groups of 5. About half of the Deployments get a Service. There is one namespace for every 100 nodes. The test creates everything, scales the groups to random sizes between 50% and 150%, and deletes everything. Jobs, StatefulSets, DaemonSets, Secrets and ConfigMaps are included.

By default the test paces itself at 10 Pods per second. The project's 5,000-node jobs switch this pacing off and create up to 100 *workload objects* per second, so the controllers and the scheduler set the Pod rate. During the run it measures API latency, Pod startup, scheduling throughput, network programming, the watch cache, API Priority and Fairness, and etcd.

The 5,000-node performance job runs every other day and the 100-node job every 30 minutes. On the project's dashboards, the small one is listed as release-blocking and the large one as informing. In a review of past cases from 2018, SIG Scalability found that about 60% of the regressions were already caught with 100 real or 500 simulated nodes. So a small test, run often, is worth more than a large one, run once.

### What kwok can and cannot show

A kwok node is a Node object with a heartbeat. A pod "runs" because the kwok controller writes `phase: Running` and an invented address into its status.

| Question | kwok? | Why |
|---|---|---|
| Does the scheduler cope with 5,000 nodes and my affinity rules? | Yes | It sees only API objects |
| Does my operator keep up with 50,000 objects? How much memory does it need? | Yes | The same |
| How large does etcd become? | Yes, if the objects have realistic sizes | They are real objects |
| Does the node autoscaler decide correctly? | Yes, both projects have kwok providers | |
| Can the API server serve the watches of 5,000 nodes? | **No** | One kwok controller watches for all nodes. Real nodes open about ten watches each, plus one for each ConfigMap and Secret (derived) |
| How fast do endpoints reach the nodes? | **No** | There is no kube-proxy |
| How fast do Pods start? | **No** | No image, no runtime, no network plugin |
| How many Pods can a node carry? | **No** | There is no node |

Its README claims that it reliably maintains 1,000 nodes and 100,000 pods, and creates 20 nodes or pods per second. Beyond that, the simulator itself may be what you measure. To close the watch gap, add clients that open the missing watches, or combine many simulated nodes with some real ones.

Simulation can also mislead in subtler ways. In one published case, simulated pods all had the same address. The Endpoints objects therefore stayed almost empty, and the results looked better than reality.

> [!warning] A load test is a denial of service that you run yourself
> Never start with a cluster that others use. A test leaves millions of old versions in etcd and can trigger the space quota. Deleting is as heavy as creating.

## One large cluster or several smaller ones

This section looks only at scale. Isolation, organisation and cost have their own arguments ([[11 - Multi-Tenancy]], [[09 - Cost and Efficiency]], [[05 - Multi-Cluster Kubernetes]]).

| | Few large clusters | Several smaller ones |
|---|---|---|
| Distance to the limits | Small. Every new add-on must be checked | Large. Defaults mostly work |
| Fan-out | A change reaches all nodes | Limited to one cluster. Splitting an N² load into k clusters divides the total by k |
| Failure and mistakes | Everything at once: a bad webhook, a full etcd, a failed upgrade | One part |
| Restart and recovery | Long: large caches, large snapshots, many clients | Short |
| Packing | Better. One pool of free capacity | Free capacity is split |
| Fixed overhead | One control plane, one set of add-ons | One for each cluster |
| Largest single application | Can be very large | Must fit, or be divided |
| Operations | Needs specialists for scale | Needs automation for fleets |

An early goals document of Kubernetes (April 2016) records Google's experience: when needs exceed the natural limits of a cluster, they "typically choose to build more clusters, rather than trying to build larger clusters". The reasons given are the loss of capacity when a whole cluster fails, and the complexity needed to go beyond natural limits.

**Rules of thumb**, all mine:

- Set your own ceiling well below the documented one, for example at half of what your load test reached. Reason: you need room for a bad day, and for an upgrade in which nodes exist twice. Test: run the worst rollout and an API server restart at that size.
- Split when a *shared* component is at its limit after the obvious fixes. Do not split because one team has a badly written controller. It would take the problem along.
- Split along lines that already exist: region, environment, team, or product. A single application across two clusters needs traffic management and data replication.
- Decide early. To divide a cluster later is a migration.

## Worked examples

> [!info] How these examples were built
> The cluster is invented, and nothing was measured. It is the cluster of the sizing example in [[02 - etcd for Kubernetes - Data, Sizing and Operations]], so the two files can be read together. Object sizes and write rates are assumptions, and the formulas come from the sources named above. MB and GB are powers of ten, MiB and GiB powers of two.

**The cluster.** 1,000 nodes with at most 110 pods, 30,000 Pods, 3,000 Deployments with one Service of 10 endpoints each, 10,000 ConfigMaps and Secrets, 10,000 custom resources. Three API servers. The second column multiplies everything by five.

### Example 1: addresses

| Question | 1,000 nodes | 5,000 nodes |
|---|---|---|
| Blocks needed | 1,000 | 5,000 |
| Smallest range with `/24` blocks | 2^10 = 1,024 blocks: `/14` | 2^13 = 8,192 blocks: `/11` |
| Spare blocks | **24** | 3,192 |
| With `/25` blocks (125 usable addresses) | `/15` | `/12` |
| Services | 3,000: `/20` with 4,094 addresses | 15,000: `/18` with 16,382 |

The `/14` fits and is still wrong. Replacing nodes 50 at a time needs 50 more blocks, but only 24 are free. The autoscaler has no room either. Choose a `/13` (2,048 blocks), or `/25` blocks in a `/14`, also 2,048. With `/25` only 15 addresses are spare on a full node, so fast pod replacement can run out.

Look at the waste as well. 30,000 pods occupy 30,000 of the 262,144 addresses of a `/14`, or 11%. That is the price of fixed blocks. If your private address space is scarce, compare plugins that assign smaller blocks on demand ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]).

kubeadm's default Service range, a `/12` with about a million addresses, is far larger than either column needs. It costs nothing in Kubernetes, but it overlaps with much of a company network.

### Example 2: objects and etcd

The inputs come from the etcd file: 808.5 MB of live objects, 680 KB per second of new versions kept for up to 600 s, and 25% overhead.

| | 1,000 nodes | 5,000 nodes |
|---|---|---|
| Live objects | 808.5 MB | 4,042.5 MB |
| History | 408 MB | 2,040 MB |
| In use at the peak, with overhead | 1,521 MB | **7,603 MB** |
| Share of 2 GiB (2,147 MB) | 71% | Impossible |
| Share of 8 GiB (8,590 MB) | 18% | **89%** |
| Writes per second | 273 | 1,367 |

At 5,000 nodes, even the largest quota that etcd suggests for normal environments is nearly full. Now move the Events out. They account for 183 MB of live data and 36 MB of history at 1,000 nodes, so 1,095 MB in total at 5,000:

- Main etcd: (4,042.5 + 2,040 - 1,095) × 1.25 = **6,234 MB**, or 73% of 8 GiB.
- Events etcd: 1,095 × 1.25 = 1,369 MB, or 64% of 2 GiB.

So the split also helps with size. The project's own choice of 20 and 32 GiB for tests of this size no longer looks extravagant.

**Check the counts against the thresholds:**

| Type | 1,000 nodes | 5,000 nodes | Threshold |
|---|---|---|---|
| Pods | 30,000 | 150,000 | 150,000: exactly at it |
| ReplicaSets, 11 for each Deployment | 33,000 | **165,000** | 150,000 for each type |
| Services | 3,000 | **15,000** | 10,000 |
| Events | 183,000 | 915,000 | 1,000,000 |
| Namespaces, at 3,000 Pods each | at least 10 | at least 50 | 10,000 |

Pods and nodes are within the documented limits, and the cluster is still outside the envelope, in two dimensions nobody thinks about. `revisionHistoryLimit: 3` reduces the ReplicaSets to 60,000. The Services need a different design: does every Deployment need one? By the proportional rule, 3,000 Services at 1,000 nodes are also above their share of 2,000.

### Example 3: watches and fan-out

**How many watches?** Derived from the v1.38.0 source, a kubelet and kube-proxy together open about 10 permanent watches: Pods, the own Node, Services, RuntimeClasses and a few more for the kubelet; Services, EndpointSlices, ServiceCIDRs and the own Node for kube-proxy. Assume that the 30 pods of a node come from 10 namespaces, and that each uses one ConfigMap and one Secret of its own.

- For each node: 10 + 30 + 30 + 10 (`kube-root-ca.crt` in each namespace) = 80.
- Cluster: 80 × 1,000 = **80,000** watches, about 26,700 on each API server. At 5,000 nodes: 400,000 and 133,000.

Seven of eight exist only because of ConfigMaps and Secrets. With `immutable: true` on those that belong to the applications, 20 remain for each node.

**What does one endpoint change cost?** API Priority and Fairness reserves extra time for a write with many watchers: ceil(watchers / 10) seats for 5 ms each, reshaped to at most 10 seats. Only watchers on the same API server count. Assume that the write itself takes 20 ms, and that the level `workload-high` has 98 seats, so 9 writes of 10 seats run at once.

| Watchers on this API server | Extra time | Highest rate of slice writes at this server |
|---|---|---|
| 333 (1,000 nodes, 3 servers) | 34 × 5 ms / 10 = 17 ms | 9 / 0.037 = 243 per second |
| 1,667 (5,000 nodes, 3 servers) | 167 × 5 ms / 10 = 84 ms | 9 / 0.104 = 87 per second |
| 5,000 (5,000 nodes, 1 server) | 500 × 5 ms / 10 = 250 ms | 9 / 0.27 = 33 per second |

Adding API servers helps here, because it divides the watchers.

**And the network?** Suppose that a rollout changes 20 slices per second. If a slice is full (10 KB), the API servers send 20 × 10 KB × 1,000 = **200 MB per second**, or 1.6 Gbit/s. At 5,000 nodes it is 1 GB per second, or 8 Gbit/s. The slices in this cluster have only 10 endpoints, about 1 KB by KEP-752's figure of 100 bytes for each endpoint, so the real traffic is about a tenth of that. **Large Services that change often are the expensive ones**, not many small ones.

### Example 4: how long does a mass restart take?

A security fix requires a restart of 10% of all Pods: 3,000 of 30,000.

| Brake | Calculation | 3,000 Pods | 15,000 Pods |
|---|---|---|---|
| SIG prerequisite: churn ≤ 20 per second | (create + delete) / 20 | 300 s | 1,500 s |
| ReplicaSet controller at its default limit | (2 × Pods - 30) / 20 | 299 s | 1,499 s |
| Scheduler at its default limit | (Pods - 100) / 50 | 58 s | 298 s |

These are lower bounds. The default client limit of the controller happens to hold the cluster at about the churn for which the SLOs are promised. That is a useful way to see it: the slow default is a speed limiter. If you raise it to 100 per second, the second row falls to about one minute, and churn is five times the prerequisite. Then your own load test must show that the objectives still hold.

For 15,000 Pods, 25 minutes may be too long for an urgent fix. This is an argument for a higher limit on a control plane that can carry it, or for smaller clusters that are updated in parallel.

### Example 5: the other shared parts

| Part | Formula | 1,000 nodes | 5,000 nodes |
|---|---|---|---|
| Lease renewals | nodes / 10 s | 100 per second | 500 per second |
| Node status without changes | nodes / 300 s | 3.3 per second | 17 per second |
| CoreDNS memory | (Pods + Services) / 1000 + 54 | 87 MB | 219 MB, **above** kubeadm's limit of 178 MB |
| Rules on each node in `iptables` mode | Services × (3 × 10 + 2) | 96,000 | 480,000 |
| Pod cache in one controller, 30 KB for each decoded Pod | | 0.9 GB | 4.5 GB |

At 5,000 nodes, CoreDNS is killed for using too much memory, and it looks like a DNS problem. Nothing in this example involves a wrong setting. Every default was right at a hundred nodes.

## Good practice

- **Write down your numbers.** Nodes, Pods, Services, objects for each type, average sizes, writes per second. *Rule of thumb*: compare them with the thresholds every quarter, and scale the cluster-wide ones down in proportion to your nodes. A dashboard with `apiserver_resource_objects` does most of the work.
- **Fix the address plan first.** *Rule of thumb*: plan for twice the largest node count you can imagine. A test is simple arithmetic, as in Example 1.
- **Set etcd's quota on purpose, give it a fast disk, and move Events out in large clusters.** The last is **Documented**.
- **Scale the control plane up, then out.** **Documented**.
- **Review every DaemonSet for its watches.** *Rule of thumb*: an agent on each node must not watch all Pods or all Nodes without a selector. Test: compare `apiserver_longrunning_requests{verb="WATCH"}` before and after the installation, on a cluster with a known number of nodes.
- **Keep objects small and stable.** Below about 20 kB (SIG Scalability). Do not write a status that has not changed.
- **Use informers, not list loops.** Recommended in SIG Scalability's FAQ. Never poll with full lists from a DaemonSet or CronJob.
- **Raise the limits of add-ons with the cluster.** **Documented**. Check CoreDNS, metrics collectors, network plugin controllers and ingress controllers.
- **Give cluster-essential add-ons a system priority class.** **Documented**.
- **Alert on trends, not only on limits.** *Rule of thumb*: growth of the database, of the watch count and of the sync time predicts trouble weeks ahead.
- **Repeat the load test for each minor version.** *Rule of thumb*: the project fixes regressions and creates new ones, and your mix of add-ons is not in its tests.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| New nodes are `NotReady`, event `CIDRNotAvailable` | The cluster range has no free block | Remove unused Node objects. A lasting fix needs a larger range, which is a migration for most plugins |
| Pods stay in `ContainerCreating` on full nodes only | The node's block is smaller than `maxPods` | Lower `maxPods` |
| All writes fail with `etcdserver: mvcc: database space exceeded` | The quota is reached | Recovery steps in [[02 - etcd for Kubernetes - Data, Sizing and Operations]]. Then find the resource that grew |
| API servers are killed one after another for using too much memory | Clients of the first one moved to the others and fetched their full state | More memory. Restart one at a time and wait. Find the largest lists |
| Many clients get 429 | A priority level is full, often because of one client | Find the flow, and isolate it ([[04 - API Priority and Fairness]]) |
| Rollouts are slow, and no component is busy | Client limits of the controller manager or the scheduler | Raise `--kube-api-qps` and `--kube-api-burst` in steps |
| New Pods get traffic late on some nodes | Long rule updates in kube-proxy | `nftables` mode, fewer Services, more CPU for kube-proxy |
| DNS fails at random after the cluster has grown | CoreDNS is over its memory limit or short of CPU | Raise the limits, add replicas |
| Nodes flap between `Ready` and `NotReady` under load | The PLEG is slow: too many containers or a slow disk | Fewer pods for each node, a faster disk |
| Everything was fine until a new agent was installed | A watch on all Pods or Nodes from each node | Add a field selector, or use one central component |
| The API latency SLI is good, and users complain | Webhook or queue time | Compare the two latency metrics |
| A load test passed, and production fails | Small objects, simulated nodes, or missing watchers in the test | Compare object sizes and watch counts of both |

## Debugging

### Which dimension is it?

Start from the symptom and find the shared component that is slow. The order below goes from cheap to expensive checks.

1. **Is a hard limit reached?** Look for errors that name it: `CIDRNotAvailable`, `range is full`, `database space exceeded`, `request is too large`, `Too many pods`.
2. **Is the API server slow by itself?** Compare the SLI metric with the full latency. If only the full one is bad, look at webhooks and at queue time.
3. **Is etcd slow?** `etcd_request_duration_seconds` on the API server and the fsync metric on etcd. If the first is bad and the second is good, look at the network, the CPU, and large lists.
4. **Who sends the load?** Requests by resource and verb, then the priority level and flow, then the audit log for the user agent.
5. **Is somebody throttling itself?** The queue is long and the CPU is idle. client-go logs `client-side throttling` for long waits.
6. **Is it one node?** Compare the PLEG and status metrics of that node with others.

Useful queries:

```text
# The three official indicators, as 99th percentiles
histogram_quantile(0.99, sum by (le, resource, verb) (rate(apiserver_request_sli_duration_seconds_bucket{verb=~"POST|PUT|PATCH|APPLY|DELETE"}[5m])))
histogram_quantile(0.99, sum by (le, resource, scope) (rate(apiserver_request_sli_duration_seconds_bucket{verb=~"GET|LIST", subresource!~"log|proxy"}[5m])))
histogram_quantile(0.99, sum by (le) (rate(kubelet_pod_start_sli_duration_seconds_bucket[5m])))

# Largest resources, by estimated bytes and by count
topk(10, max by (group, resource) (apiserver_resource_size_estimate_bytes))
topk(10, max by (group, resource) (apiserver_resource_objects))

# Open watches, and bytes sent to watchers
topk(10, sum by (resource) (apiserver_longrunning_requests{verb="WATCH"}))
topk(10, sum by (resource) (rate(apiserver_watch_events_sizes_sum[5m])))
```

`APPLY` is how these metrics report a server-side apply. Counts of stored objects are the same on every API server, so take the maximum. Watches and traffic are different on each, so add them up.

The metrics mentioned here and their collection are covered in [[02 - Metrics and Monitoring]]. The step-by-step method for a sick control plane is in [[06 - Troubleshooting Clusters and Nodes]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 or the current tests do | What it means |
|---|---|---|---|
| Pods on a node | At most 110 (Considerations for large clusters). SIG thresholds: min(110, 10 × cores) | `maxPods` is 110 and `podsPerCore` is 0, so cores are not considered (`pkg/kubelet/nodestatus/setters.go`) | Set `podsPerCore: 10` if you want the stricter rule |
| Pod startup SLI | Pods that cannot be scheduled at once are excluded (`slos/pod_startup_latency.md`) | The kubelet's metric includes the waiting time, because it sees Pods only after binding (`pkg/kubelet/util/pod_startup_latency_tracker.go`). Derived | A cluster that waits for new nodes seems to miss the objective |
| Lists and etcd | Without `resourceVersion=0`, a list is served from etcd (`configs-and-limits/faq.md`) | Consistent lists normally come from the watch cache (stable since 1.34; the former gate `ConsistentListFromCache` is gone) | `resourceVersion=0` saves less than before, and still returns possibly old data |
| Test control plane | A single control plane machine with 64 cores and 256 GB (the same FAQ) | The Google Cloud job uses 3 machines with 96 virtual CPUs (`kubernetes/test-infra`) | The published thresholds are now tested with a redundant control plane |
| Churn | At most 20 per second (`slos/slos.md`) | The 5,000-node jobs do not pace Pod creation (`CL2_RATE_LIMIT_POD_CREATION` is `false`), and allow the scheduler 100 requests per second | 20 is the promise, not the edge |
| Kubemark | Described as a current tool (SIG Scalability documents) | Removed in v1.38 (`CHANGELOG/CHANGELOG-1.38.md`) | Use kwok or real nodes |
| Sharded list and watch | "To use this feature, enable the feature gate" (Kubernetes API Concepts) | Beta and on by default (`apiserver/pkg/features/kube_features.go`) | Nothing to enable on a v1.38 server |
| Lists in a namespace of custom resources | 5 s objective (KEP-95) | The SLO is 30 s today, and excludes custom resources (`slos/api_call_latency.md`) | The limits for each namespace in KEP-95 are stricter than today's objective |

## Checklist

- [ ] The expected maximum of nodes, Pods, Services, and objects of each type is written down and compared with the thresholds, in proportion to the cluster size.
- [ ] The Pod range has blocks for the largest node count plus replacements. The block size fits `maxPods`.
- [ ] The Service range and the node ports are sufficient.
- [ ] etcd: quota set, fast disk measured, size and history estimated. A decision about a separate etcd for Events exists.
- [ ] API server memory covers the watch caches and a restart of a neighbour.
- [ ] No DaemonSet watches all Pods or Nodes without a selector.
- [ ] `revisionHistoryLimit` was considered, and unused ConfigMaps, Secrets and Jobs are cleaned up.
- [ ] Memory limits of CoreDNS and other add-ons match the size of the cluster.
- [ ] Client limits of the controller manager and the scheduler were raised only with evidence.
- [ ] The three SLIs, webhook latency, object counts, watch counts and rule update times are on a dashboard.
- [ ] A load test with realistic objects, watchers, churn and an API server restart was done.
- [ ] There is an agreed size at which you build another cluster.

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **Find the client limit.** Goal: see throttling where no component is busy. Scale a Deployment of very small pods up by several hundred. Observe the creation times of the Pods, and compare the rate with the controller manager's default. Decide whether the ReplicaSet controller, the scheduler or the kubelet was the slowest.
2. **Count watches.** Goal: connect workloads to the load they cause. Record the number of open watches for each resource. Then add pods with many different ConfigMaps on one node, first mutable and then immutable. Explain the differences.
3. **Measure history.** Goal: see that writes cost space without new objects. Update one large ConfigMap many times and observe etcd's size in use for 15 minutes.
4. **Simulate, then doubt.** Goal: learn the borders of simulation. Add simulated nodes and pods until something becomes slow. List which of your observations would also hold for real nodes, and which would not.

## Sources

**Kubernetes documentation (v1.38, kubernetes.io)**

- Considerations for large clusters: `/docs/setup/best-practices/cluster-large/`
- Node Autoscaling: `/docs/concepts/cluster-administration/node-autoscaling/`
- API Priority and Fairness: `/docs/concepts/cluster-administration/flow-control/`
- Kubernetes API Concepts: `/docs/reference/using-api/api-concepts/`
- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- ConfigMaps (immutable ConfigMaps): `/docs/concepts/configuration/configmap/`
- Admission Control in Kubernetes (EventRateLimit): `/docs/reference/access-authn-authz/admission-controllers/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- kube-apiserver and kube-controller-manager reference: `/docs/reference/command-line-tools-reference/`

**SIG Scalability: the GitHub repository `kubernetes/community` at commit `fe52063599ddeecef8f13aaa405d5d382e87ba49`, `sig-scalability/`**

- `configs-and-limits/thresholds.md`, `configs-and-limits/faq.md`, `configs-and-limits/provider-configs.md`
- `slos/slos.md` (Kubernetes scalability and performance SLIs/SLOs), `slos/api_call_latency.md`, `slos/pod_startup_latency.md`, `slos/watch_latency.md`, `slos/network_programming_latency.md` and the other documents in `slos/`
- `governance/scalability-regressions-case-studies.md` (February 2018), `goals.md` (April 2016)

**Enhancement proposals (`kubernetes/enhancements`)**

- KEP-95 CustomResourceDefinitions (scale targets), KEP-752 EndpointSlice API (sample calculations)

**Test configuration and tools**

- The GitHub repository `kubernetes/perf-tests` at commit `ab827c4dd4b2`: `clusterloader2/README.md`, `clusterloader2/testing/load/`, `clusterloader2/testing/huge-service/`, `clusterloader2/pkg/measurement/common/slos/`
- The GitHub repository `kubernetes/kops` at commit `b495344ff8d1`: `tests/e2e/scenarios/scalability/run-test.sh`
- The GitHub repository `kubernetes/test-infra` at commit `8d1eda442e05`: `config/jobs/kubernetes/sig-scalability/`
- The GitHub repository `kubernetes-sigs/kwok` at tag v0.8.0: `README.md`, `site/content/en/docs/design/architecture.md`, `pkg/kwok/controllers/`
- The GitHub repository `kube-burner/kube-burner` at tag v2.9.0: `README.md`, `docs/`

**Source code: the GitHub repository `kubernetes/kubernetes` at tag v1.38.0**

- The paths in the table "Limits set by defaults". Those that begin with `apiserver` or `apimachinery` are below `staging/src/k8s.io/`
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/util/manager/watch_based_manager.go`, `pkg/kubelet/util/pod_startup_latency_tracker.go`, `pkg/kubelet/config/apiserver.go`
- `cmd/kube-proxy/app/server.go`
- `pkg/controller/nodeipam/ipam/cidrset/`, `pkg/controller/nodeipam/ipam/range_allocator.go`
- `plugin/pkg/admission/eventratelimit/`
- `cmd/kubeadm/app/phases/addons/dns/manifests.go`
- `test/integration/scheduler_perf/misc/performance-config.yaml`
- `CHANGELOG/CHANGELOG-1.38.md`

**etcd: the GitHub repository `etcd-io/etcd` at tag v3.7.3**

- `server/embed/config.go`, `server/storage/quota.go`

## Self-check questions

1. A cluster has 1,400 nodes with 110 Pods each. Which documented limit does it break, although each node is within its own?
2. The API latency SLI is excellent, but every `kubectl apply` takes 4 seconds. What are the two usual suspects, and how do you separate them?
3. A monitoring agent runs on every node and watches all Pods. The cluster grows from 500 to 2,000 nodes, and the number of Pods for each node stays the same. By what factor does the agent's watch traffic grow?
4. A cluster range is `10.0.0.0/15`, and the node mask is the default. How many nodes fit? Name two ways to get more, and what each costs.
5. Why does a second etcd for Events help with the load, but not with availability?
6. A rollout of 2,000 Pods takes several minutes, although the API server, etcd and the scheduler are idle. What do you check first?
7. You tested an operator with 5,000 kwok nodes, and the API server used little CPU. Why is this no proof for 5,000 real nodes?
8. The project's 5,000-node tests set the controller manager's client limit to 500 per second. Why is it wrong to copy this value into a cluster with 50 nodes?

> [!success]- Answers
> 1. The total of 150,000 Pods: 1,400 × 110 = 154,000. The criteria apply together. With 110 Pods on each node, the limit is reached at 1,363 nodes.
> 2. Admission webhooks, and queue time in API Priority and Fairness. The SLI excludes both. Compare it with `apiserver_request_duration_seconds`, then look at the webhook latency metrics and at `apiserver_flowcontrol_request_wait_duration_seconds`.
> 3. By 16. There are 4 times as many Pods, so 4 times as many events, and each goes to 4 times as many watchers. With a field selector for its own node, the traffic would grow by a factor of 4.
> 4. 2^(24 - 15) = 512. A larger range (a `/14` gives 1,024) uses more private addresses and is hard to change later. A longer node mask (`/25` also gives 1,024) leaves 125 addresses for each node, which is tight with 110 pods.
> 5. Event writes no longer compete for the main etcd's disk, quota and history. But the API server uses both, and its health check covers both, so a failure of the second one also makes the API server unhealthy.
> 6. The client limits. 2,000 creations and 2,000 deletions at 20 per second take about 200 seconds. If the workqueue is not empty and the CPU is idle, the controller is waiting for its own rate limiter.
> 7. One kwok controller watches on behalf of all nodes. Real nodes open their own watches, about ten each plus one for each ConfigMap and Secret, and kube-proxy on each node receives every change of an EndpointSlice. That fan-out was missing from the test.
> 8. The limit protects the API server. The tests use control plane machines with 96 virtual CPUs. On a small control plane, a mass change could send far more requests than it can process. Raise the limit in steps when it is the measured bottleneck.

**Next:** [[09 - Cost and Efficiency]]
