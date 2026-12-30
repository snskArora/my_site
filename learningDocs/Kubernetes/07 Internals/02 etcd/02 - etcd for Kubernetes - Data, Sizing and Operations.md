#kubernetes #internals #operations

# etcd for Kubernetes - Data, Sizing and Operations

> [!abstract] What you will learn
> - How kube-apiserver uses etcd: which flags matter, which keys fill the database, and how an etcd revision becomes a `resourceVersion`.
> - How many members to run, and what quorum means for failures, maintenance and write latency.
> - Every flag that kubeadm v1.38 writes into the etcd static pod, and which important settings it leaves at etcd's defaults.
> - Why the database file grows, who compacts, what defragmentation costs, and how to recover from the `NOSPACE` alarm.
> - How to estimate the database size and the disk latency that a cluster needs, with the arithmetic written out.
> - How to add, remove and replace members safely, with learners.
> - Which metrics to watch, and which thresholds etcd's own documentation and alert rules give.
> - Which etcd versions work with Kubernetes v1.38, and how to upgrade and downgrade etcd.

## Summary

etcd is the key-value database that stores every Kubernetes object. A cluster of etcd **members** (processes, usually one per machine) elects one leader. A write counts only when a majority of the members, called the **quorum**, has it on disk. If the majority is lost, no Kubernetes object can change.

Most etcd trouble in Kubernetes comes from three sources, and each has its own numbers to watch:

1. **Disk latency.** Every write waits for a disk flush on a majority of members. A slow disk makes every API write slow, and a very slow one makes the leader lose its role.
2. **Database size.** etcd keeps old versions of each key until they are compacted, and its file never shrinks by itself. When the file of *any* member reaches the space quota (2 GiB by default), the whole cluster refuses writes until an administrator acts.
3. **Membership mistakes.** Adding a member before removing a dead one, or working on two members at the same time, can remove the quorum.

This file covers how Kubernetes uses etcd and how to operate it. How Raft, the multi-version store and the bbolt file work inside is in [[01 - etcd Internals - Raft, MVCC and bbolt]]. The API server's storage code is in [[03 - Storage, Resource Versions and the Watch Cache]]. Snapshots as a backup, and restoring them, are in [[07 - Backup, Restore and Disaster Recovery]].

The versions are Kubernetes v1.38.0 and etcd v3.7.3, the etcd version that kubeadm v1.38.0 installs. Newer v3.7 patch releases exist (v3.7.5 on 2026-12-28). Paths starting with `server/`, `etcdctl/` or `contrib/` are in the etcd repository. Other paths are in the Kubernetes repository.

> [!info] About the commands in this file
> The commands are examples. Nothing here was run on a cluster, and no output is captured output.

## How Kubernetes uses etcd

### One client, one key space

Among the Kubernetes components, only kube-apiserver talks to the main etcd store. It uses etcd's gRPC API (gRPC is a remote procedure call protocol over HTTP/2) on client port 2379. The members talk to each other on peer port 2380.

These kube-apiserver flags define the connection (`staging/src/k8s.io/apiserver/pkg/server/options/etcd.go`, defaults in `storage/storagebackend/config.go` next to it):

| Flag | Default | Meaning |
|---|---|---|
| `--etcd-servers` | none, required | Client URLs, comma separated |
| `--etcd-cafile`, `--etcd-certfile`, `--etcd-keyfile` | none | The certificate authority (CA) that signed etcd's certificate, and the API server's client certificate and key |
| `--etcd-prefix` | `/registry` | Put in front of every key |
| `--etcd-servers-overrides` | none | A different etcd cluster for chosen resources |
| `--etcd-compaction-interval` | `5m` | How often the API server compacts etcd. 0 turns it off. |
| `--etcd-healthcheck-timeout`, `--etcd-readycheck-timeout` | `2s` each | Timeouts of the two health checks below |
| `--etcd-count-metric-poll-period` | `1m` | How often objects are counted for metrics |

Do not change `--etcd-prefix` on a running cluster. The API server would look under the new prefix and find an empty cluster. The old data would still be there, but unread.

### Health checks

The API server registers two checks for each etcd cluster. Both read the key `<prefix>/health` with a normal, linearizable read, so both need a quorum. The key does not have to exist (`storagebackend/factory/etcd3.go`).

| Check | Endpoint | Effect when it fails |
|---|---|---|
| `etcd` | `/livez`, `/readyz`, `/healthz` | The API server counts as not alive. With kubeadm's probes the kubelet restarts it after 8 failures in a row. |
| `etcd-readiness` | `/readyz` only | The API server counts as not ready. A load balancer that checks `/readyz` stops sending to it. |

Restarting an API server does not repair etcd. If API servers restart in a loop, look at etcd first.

### Revisions and resourceVersion

etcd has one counter for the whole cluster, the **revision**. Every transaction that changes something increases it by one. The revision at which a key was last written is the object's `resourceVersion`. Three consequences matter for operations:

- The counter covers all resources, so its growth is the cluster's total write rate.
- A restored snapshot brings back an older counter. Clients that remember newer versions are then wrong about the state. [[07 - Backup, Restore and Disaster Recovery]] covers the remedy.
- Two etcd clusters have two counters. If Events live in a separate etcd, their versions cannot be compared with those of other objects.

### What fills the database

The key layout is described in [[03 - Storage, Resource Versions and the Watch Cache]]. For capacity, sort the keys by how they behave:

| Data | Keys under `/registry` | Behaviour |
|---|---|---|
| Pods | `pods/<namespace>/<name>` | Many and large. Each is written several times while it starts and stops. |
| Events | `events/<namespace>/<name>` | Many, small, and deleted by an etcd lease after `--event-ttl` (default 1 hour) |
| Node Leases | `leases/kube-node-lease/<node>` | Tiny, but each kubelet renews its Lease every 10 seconds |
| Nodes | `minions/<node>` | Large, because of the status. Written at least every 5 minutes by default. |
| Secrets and ConfigMaps | `secrets/...`, `configmaps/...` | Few writes, but each can be close to 1 MiB |
| ReplicaSets | `replicasets/<namespace>/<name>` | Old ones stay for rollback, up to `revisionHistoryLimit` (default 10) per Deployment |
| Custom resources | `<group>/<plural>/...` | Stored as JSON. Size and write rate depend entirely on the controller. |

A few keys are not API objects. `compact_rev_key`, which has no prefix, coordinates compaction. `/registry/masterleases/` records the live API servers.

Size limits stack up. etcd rejects a client request above 1.5 MiB (`--max-request-bytes`, 1,572,864 bytes) with `etcdserver: request is too large`. etcd is designed for small values, and large ones slow down the other requests (**Documented**: etcd, System limits).

### A separate etcd for Events

**Documented**: in large clusters, Event objects can go to a dedicated etcd instance (Considerations for large clusters). The flag looks like this:

```text
--etcd-servers-overrides=/events#https://10.0.0.21:2379;https://10.0.0.22:2379;https://10.0.0.23:2379
```

The format is `group/resource#servers`. The core group is empty, servers are separated by semicolons, and several overrides by commas. What follows from the code:

- It works only for resources compiled into kube-apiserver, so not for custom resources. The flag's help text says so.
- Only the server list changes. The override uses the same CA, client certificate and prefix as the main cluster.
- The override gets its own compaction loop and its own health checks. If the Events etcd is down, the API server is unhealthy too. The split protects the main etcd from load, not from failure.
- Nothing is migrated. After the change, the old Events in the main etcd are no longer visible and expire there through their leases.

## Members and quorum

### The arithmetic

With `n` voting members, quorum is `floor(n / 2) + 1`, and the cluster survives the loss of `n - quorum` members.

| Members | Quorum | Failures tolerated | Left during maintenance of one member |
|---|---|---|---|
| 1 | 1 | 0 | Outage |
| 2 | 2 | 0 | Outage |
| 3 | 2 | 1 | 0 further failures |
| 4 | 3 | 1 | 0 further failures |
| 5 | 3 | 2 | 1 further failure |
| 7 | 4 | 3 | 2 further failures |

An even number adds a machine that can fail without adding tolerance. That is why the advice is always an odd number.

More members do not add write capacity. The leader sends every write to every member, and a write waits for a larger majority. Only one thing improves: the number of failures survived.

- **Documented** (Kubernetes): a five-member cluster is recommended for production. Do not scale etcd in or out as a routine, and never put it in an autoscaling group. Going from three to five for more reliability is reasonable.
- **Documented** (kubeadm): at least three stacked control plane nodes, or three separate etcd hosts, for high availability.
- **Documented** (etcd FAQ): probably no more than seven members.
- **Rule of thumb**: three members are enough if you can replace a failed one within hours. Choose five when a second failure during maintenance must not stop the cluster. To test your choice, ask what happens if a machine dies while you upgrade another one.

Where to place the members, stacked or external, is the subject of [[05 - High Availability Control Planes]].

### What the quorum means for latency

A commit needs the leader and the fastest `quorum - 1` followers. The slowest member of a three-member cluster therefore does not slow down commits, but the second fastest does. A slow *leader* always hurts, because all writes pass through it.

### What an outage of etcd looks like

If the quorum is lost, writes fail and linearizable reads fail. The API server's health checks fail as well. Pods that already run keep running, because the kubelet and the container runtime do not need etcd. Nothing is scheduled, scaled or repaired. When enough members return, the cluster elects a leader and continues without help. If they never return, a restore is needed.

## What kubeadm v1.38 writes

kubeadm runs etcd as a static pod (a pod that the kubelet starts from a file, without the API server) from `/etc/kubernetes/manifests/etcd.yaml`. The content comes from `cmd/kubeadm/app/phases/etcd/local.go`. `<ip>` is the node's advertise address, and `<pki>` is `/etc/kubernetes/pki`.

| Flag | Value | Why |
|---|---|---|
| `--name` | node name | Must match the entry in `--initial-cluster` |
| `--data-dir` | `/var/lib/etcd` | A `hostPath` volume, so data survives the pod |
| `--listen-client-urls` | `https://127.0.0.1:2379,https://<ip>:2379` | The local API server uses the first, kubeadm and administrators the second |
| `--advertise-client-urls` | `https://<ip>:2379` | What `member list` reports to clients |
| `--listen-peer-urls`, `--initial-advertise-peer-urls` | `https://<ip>:2380` | Traffic between members |
| `--initial-cluster` | `<name>=https://<ip>:2380`, or all members when joining | Read only when the data directory is empty |
| `--initial-cluster-state` | `existing`, only when joining | Join instead of starting a new cluster |
| `--cert-file`, `--key-file` | `<pki>/etcd/server.crt`, `.key` | Server certificate for clients |
| `--trusted-ca-file` | `<pki>/etcd/ca.crt` | CA for client certificates |
| `--client-cert-auth` | `true` | Refuse clients without a certificate from that CA |
| `--peer-cert-file`, `--peer-key-file` | `<pki>/etcd/peer.crt`, `.key` | Certificate for traffic between members |
| `--peer-trusted-ca-file` | `<pki>/etcd/ca.crt` | CA for the other members |
| `--peer-client-cert-auth` | `true` | Refuse members without a certificate |
| `--snapshot-count` | `10000` | Raft entries applied before the log is truncated. The same as etcd's default. |
| `--listen-metrics-urls` | `http://127.0.0.1:2381` | Metrics and health over plain HTTP, reachable only from the node |
| `--feature-gates` | `InitialCorruptCheck=true` | Compare data with the other members at start, and exit if it differs |
| `--watch-progress-notify-interval` | `5s` | Regular progress reports that the API server's watch cache uses (etcd's default is 10 minutes) |

The pod uses the host network, the priority class `system-node-critical`, and requests 100m CPU and 100Mi memory without limits. The requests are small. They reserve almost nothing on a busy control plane node.

The probes use port 2381:

| Probe | Path | Period, timeout, failures |
|---|---|---|
| Startup | `/readyz` | 10 s, 15 s, 24 (4 minutes by default) |
| Liveness | `/livez` | 10 s, 15 s, 8 |
| Readiness | `/readyz` | 1 s, 15 s, 3 |

`/livez` does one local read. `/readyz` checks a local read, a linearizable read, the absence of a `CORRUPT` alarm, and that the member is not a learner (`server/etcdserver/api/etcdhttp/health.go`). Neither looks at the `NOSPACE` alarm. **An etcd pod can be Ready while the cluster refuses writes.** The older `/health` endpoint does report both alarms.

What kubeadm does *not* set is just as important:

- `--quota-backend-bytes`: the default of 2 GiB applies.
- `--auto-compaction-retention`: etcd does not compact by itself. The API server does it.
- `CompactHashCheck` and `--corrupt-check-time`: no corruption check while running.
- Defragmentation and backups: nothing is scheduled.

To change flags on a kubeadm cluster, set them in the cluster configuration, so that the next upgrade keeps them:

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
etcd:
  local:
    dataDir: /var/lib/etcd
    extraArgs:
      - name: quota-backend-bytes
        value: "8589934592"
```

The configuration alone does not change a running node. The manifest must be generated again or edited to match, on one control plane node at a time ([[02 - Building a Cluster with kubeadm]]).

With local etcd, kubeadm sets `--etcd-servers=https://127.0.0.1:2379` for kube-apiserver. Each API server depends on the etcd member of its own node. If that member stops or blocks, that API server fails too, even though etcd as a whole is healthy.

## Space: history, compaction, fragmentation and the quota

### Four numbers that are often confused

| Number | Metric | What it is |
|---|---|---|
| Live data | `apiserver_resource_size_estimate_bytes` (sum) | The current version of each object, as estimated by the API server |
| In use | `etcd_mvcc_db_total_size_in_use_in_bytes` | Live data plus history not yet compacted, plus overhead |
| File size | `etcd_mvcc_db_total_size_in_bytes` | In use plus free pages inside the file |
| Quota | `etcd_server_quota_backend_bytes` | The limit for the **file size** |

The quota check compares the file size, not the size in use, with the limit: `Size() + cost < quota` (`server/storage/quota.go`). Free pages inside the file are reused before the file grows, so fragmentation alone does not trigger the alarm. But a file that once grew stays large. If it is at the limit, writes are refused even when most of it is free.

### Compaction

Compaction deletes old versions of keys. In Kubernetes, kube-apiserver requests it every 5 minutes, and keeps between 5 and 10 minutes of history. The algorithm is in [[03 - Storage, Resource Versions and the Watch Cache]]. etcd's own automatic compaction is off by default and is not needed as long as the API server does the job.

**Rule of thumb**: leave one compactor in charge. If etcd compacts more aggressively than the API server expects, clients in the middle of a paginated list get 410 errors earlier. To see that compaction works, check that `etcd_debugging_mvcc_compact_revision` rises every few minutes. It is a debugging metric and may change.

Compaction frees pages inside the file. It does not make the file smaller.

### Defragmentation

Defragmentation copies all live pages into a new file and replaces the old one. This gives the free space back to the filesystem. Its cost is easy to underestimate:

- **It blocks the member.** `defrag()` in `server/storage/backend/backend.go` holds the locks for reads and writes during the whole copy. etcd's documentation says the same: a live member cannot read or write while it is defragmented.
- **It works on one member only.** The request is not replicated. Each member is defragmented separately.
- **It needs free disk space** for a second copy of the data in use, in the same directory.
- **The time depends on the data in use.** A comment in etcd's metrics code gives about 1 second per 100 MB. Slow disks take longer. `etcd_disk_backend_defrag_duration_seconds` records the real value.

A blocked member still takes part in Raft, because the log is a separate file and a separate loop. It keeps acknowledging log entries, but it does not apply them or answer clients. So the cluster continues, and only the clients of this member wait.

In a stacked kubeadm cluster, that client is the API server of the same node. My derivation from the probe settings:

| Block lasts | Effect |
|---|---|
| more than about 2 s | The local API server's etcd check fails, and `/readyz` fails |
| more than about 70 to 85 s | The kubelet restarts the local API server (8 failed liveness probes, 10 s apart) |
| more than about 2 minutes | The kubelet restarts etcd itself, in the middle of the copy (8 liveness probes that each time out after 15 s) |

> [!warning] etcdctl gives up after 5 seconds, etcd does not
> `etcdctl` has a default `--command-timeout` of 5 s, and it applies to `defrag`. After that, etcdctl prints `Failed to defragment etcd member` and, with several endpoints or `--cluster`, **goes on to the next member**. The server ignores the lost client and continues. Two members can then be blocked at the same time (derived from `etcdctl/ctlv3/command/defrag_command.go` and `server/etcdserver/api/v3rpc/maintenance.go`). Set a timeout well above the expected duration, and address one member per command.

**When to do it.** **Documented** (Kubernetes): defragmentation is expensive, so do it as rarely as possible, but often enough that no member reaches the quota. The page recommends a tool such as `etcd-defrag`, which can run as a CronJob. etcd's alert rules ask for it when less than half of the file is in use and more than 100 MiB are in use. **Rule of thumb**: if the file is far below the quota, leave it alone. The free pages will be used by the next burst anyway.

**How to do it**, one member at a time:

1. Check that all members are healthy and that no other maintenance is running, and take a snapshot. Before v3.7.5, a machine crash shortly after a defragmentation can bring back the old file ([[01 - etcd Internals - Raft, MVCC and bbolt]]).
2. Defragment a follower, with a long timeout.
3. Wait until it is healthy and its applied index has caught up with the others.
4. Continue with the next follower. Do the leader last, after moving the leadership away with `etcdctl move-leader`. This order is a rule of thumb: every linearizable read and write involves the leader.

etcd can also defragment at start, before it serves clients, with `--bootstrap-defrag-threshold-megabytes`. The feature gate `StopGRPCServiceOnDefrag` (alpha, off) makes a member report itself as not serving during the operation, so that clients with several endpoints can switch.

### The quota and the NOSPACE alarm

The quota protects etcd from growing until it is slow or the disk is full. The default is 2 GiB. The suggested maximum for normal environments is 8 GiB, and etcd logs a warning at start above that (**Documented**: System limits).

When a write would exceed the quota on **any** member, that member raises the alarm `NOSPACE` through Raft, so it applies to the whole cluster and survives restarts. From then on:

| Operation | Result |
|---|---|
| Put, a transaction that contains a put, lease grant | Refused with `etcdserver: mvcc: database space exceeded` |
| Reads and watches | Work |
| Deletes, lease revocation, compaction, defragmentation | Work |

For Kubernetes this means the following (derived from the storage code and etcd's `capped.go` and `quota.go`):

- Every create and update fails. kube-apiserver returns HTTP 500 with etcd's message.
- `kubectl delete` works only for objects that are removed in one step. A Pod with a grace period, or an object with finalizers, first needs an *update* that sets `deletionTimestamp`. That is a put, so it fails.
- Lease renewals fail. kube-scheduler and kube-controller-manager lose their leader election ([[02 - Leader Election and Leases]]).
- **The API server's compaction stops as well.** Each round begins with a put to `compact_rev_key`. The alarm refuses it, and the API server logs `compact failed`. So waiting does not help. The history that fills the file will not be compacted until you do it.
- Running pods keep running.

The write that triggers the alarm is a special case. etcd checks the quota twice, and a write that passes the first check but not the second is stored, although the client gets the error (**Documented**: Maintenance). Read the object again before you repeat a create.

**Recovery.** **Documented** (etcd, Maintenance and FAQ): compact, defragment every member, disarm the alarm. In Kubernetes I would add a step before and one after:

1. **Find and stop the writer**, if one exists. Otherwise the alarm returns. Compare `apiserver_resource_objects` and `apiserver_resource_size_estimate_bytes` by resource.
2. **Compact** to the current revision, and wait until the pages are really free.
3. **Defragment** each member, one after the other.
4. **Check** that the file size of every member is clearly below the quota.
5. **Disarm** the alarm. It never disappears by itself.
6. **Correct the cause**: fewer or smaller objects, or a larger quota.

```bash
etcdctl endpoint status --cluster -w json      # note "revision" in the header
etcdctl compact <revision> --physical
etcdctl --endpoints=https://10.0.0.11:2379 --command-timeout=120s defrag
etcdctl endpoint status --cluster -w table     # DB SIZE against QUOTA, per member
etcdctl alarm disarm
etcdctl alarm list
```

`etcdctl alarm disarm` clears all alarms, including `CORRUPT`. Run `alarm list` first.

Compacting to the newest revision ends all paginated lists in progress with a 410 error, and forces a reload of any watch cache that lags behind. That is acceptable in this situation. The API server may log one more `compact failed` afterwards, because its own next target is already compacted.

If the disk has room, a faster first aid is to raise `--quota-backend-bytes` on every member, restart them one at a time, and disarm. This buys time and repairs nothing. The same quota must be set on all members, because the smallest one decides.

## Performance: disk, network, CPU and memory

### Why the disk decides

A member may acknowledge a log entry only after it is on stable storage. etcd appends entries to the write-ahead log (WAL, a file that is only appended to) and calls `fdatasync`. Two different disk operations have their own metrics:

| Operation | When | Metric |
|---|---|---|
| WAL fsync | Before a member acknowledges log entries. Part of the latency of every write. | `etcd_disk_wal_fsync_duration_seconds` |
| Backend commit | When applied changes are flushed to the database file, every 100 ms or 10,000 operations | `etcd_disk_backend_commit_duration_seconds` |

**Documented** (etcd, Performance): the minimum time of a write is the network round trip between members plus the time of one fdatasync. A spinning disk needs about 10 ms for it, an SSD often less than 1 ms.

One goroutine per member processes the Raft loop: it handles the clock tick, saves the log and waits for the fsync, all in sequence (`server/etcdserver/raft.go`). Two consequences follow:

- A member performs at most `1 / fsync latency` log flushes per second. Throughput above that comes only from **batching**: all entries that arrive during one flush go into the next.
- While a leader waits for its disk, it does not send heartbeats. The followers wait for one to two election timeouts, chosen at random (1 to 2 s by default), and then elect a new leader.

### Hardware

**Documented** (etcd, Hardware recommendations):

| Resource | Typical | Heavy load |
|---|---|---|
| CPU | 2 to 4 cores | 8 to 16 dedicated cores |
| Memory | 8 GB | 16 to 64 GB |
| Disk | 50 sequential IOPS | 500 sequential IOPS, SSD |
| Disk bandwidth | 10 MB/s | 100 MB/s, for fast recovery of a member |
| Network | 1 GbE | 10 GbE |

IOPS means input/output operations per second. Cloud providers publish *concurrent* IOPS, which can be ten times the *sequential* figure that etcd needs. The page's four example sizes name clusters of 50, 250, 1,000 and 3,000 nodes, with machines from 2 cores and 8 GB to 16 cores and 64 GB. They assume machines used only by etcd.

The etcd FAQ adds that a machine should have at least as much memory as the quota.

**Disk space.** **Rule of thumb**: plan twice the quota plus 1 GB. The database may reach the quota, and defragmentation or an incoming snapshot needs a second copy. The WAL adds segments of 64 MB, and five are kept by default. Watch the free space of the filesystem as well, because the quota does not cover the WAL.

**A separate disk.** etcd's FAQ recommends a dedicated disk if other processes compete for it. On a stacked control plane node, the usual competitors are container images, container logs and audit logs. To test, compare the fsync metric during an image pull with a quiet period.

### Network and time parameters

The defaults, a 100 ms heartbeat and a 1,000 ms election timeout, suit members in one data centre. **Documented** (etcd, Tuning): set the heartbeat near the round-trip time between members, and the election timeout to at least ten times the round-trip time. All members must use the same values. A higher timeout also means that a real leader failure is noticed later.

### Measuring

`etcdctl check perf` writes load for 60 seconds and reports pass or fail. The loads in the v3.7.3 code are 150, 1,000, 8,000 and 15,000 writes per second for `s`, `m`, `l` and `xl`. It passes if the throughput reaches 90% of the target, the slowest request takes at most 500 ms, and the standard deviation is at most 100 ms.

> [!warning] Not on a production etcd
> `check perf` writes keys of 256 bytes with values of 1 KiB. The `l` load writes about 480,000 of them in a minute, which is more than 600 MB of history. On a cluster near its quota this can trigger `NOSPACE`. Use it before the cluster goes into service.

## Changing members

### The rules

1. **One change at a time**, and wait until the cluster is healthy again.
2. **Remove a dead member first, then add its replacement.** With 3 members and 1 dead, removing leaves 2 members with a quorum of 2, both alive. Adding first gives 4 members with a quorum of 3 and only 2 alive.
3. **Add new members as learners.**
4. **Never reuse the data directory of a removed member.** Start the replacement with an empty one.

etcd enforces part of this with `--strict-reconfig-check` (on by default). In v3.7.3 the check is stricter than its description. To add a member, *also as a learner*, the member that handles the request must have been connected for 5 seconds to enough voting members to form the quorum of the *enlarged* cluster (`mayAddMember` in `server/etcdserver/server.go`). With 3 members and 1 dead, 2 are connected and `quorum(4)` is 3, so the answer is `etcdserver: unhealthy cluster`. This is why `kubeadm join` for a new control plane node fails until the dead member is removed.

### Learners

A **learner** receives the log but has no vote and does not count for the quorum. It solves a real problem: a new voting member is empty, counts for the quorum immediately, and may need minutes to catch up, or may never start because of a wrong address. A learner that fails costs nothing and can simply be removed.

- A learner refuses normal client requests with `etcdserver: rpc not supported for learner`, and its `/readyz` fails.
- Promotion is a separate step. The leader accepts it only when the learner has at least 90% of the leader's log index (`readyPercentThreshold`). Otherwise the answer is `etcdserver: can only promote a learner member which is in sync with leader`.
- Only one learner is allowed at a time (`--max-learners`, default 1). A second one gets `etcdserver: too many learner members in cluster`.

### Replacing a failed member by hand

The order below follows the Kubernetes page "Operating etcd clusters", with a learner added as etcd recommends:

```bash
etcdctl member list -w table
etcdctl member remove <id-of-dead-member>
etcdctl member add etcd-4 --learner --peer-urls=https://10.0.0.14:2380
# start etcd on the new machine: empty data directory,
# --initial-cluster-state=existing, --initial-cluster with all current members
etcdctl member promote <id-of-new-member>
etcdctl endpoint health --cluster
```

The new member needs its own certificates before it starts. If API servers list several etcd endpoints, update `--etcd-servers` and restart them one at a time.

### What kubeadm does

- **Join** (`CreateStackedEtcdStaticPodManifestFile`): it adds the member as a learner, writes the static pod manifest, waits until the member has started, and promotes it. Failed calls are repeated for up to 2 minutes per step (`timeouts.etcdAPICall`). Learner mode is always on. The kubeadm feature gate `EtcdLearnerMode` was removed in v1.33.
- **Parallel joins** compete for the single learner slot. **Rule of thumb**: join control plane nodes one after the other.
- **Large databases**: the startup probe uses `/readyz`, which fails for a learner. If the member is not promoted within about 4 minutes, the kubelet restarts it (derived). `timeouts.controlPlaneComponentHealthCheck` controls this limit.
- **Reset**: `kubeadm reset` removes the node's member and then deletes the data. If the node is already dead, nobody has removed its member. Do it with `etcdctl member remove`.

### Corruption

If members hold different data for the same revision, reads depend on which member answers. kubeadm turns on the check at start: a member whose data differs from its peers exits. For a check during operation, etcd has two options:

| Check | Setting | Cost |
|---|---|---|
| Compare hashes computed during compaction, every minute | `--feature-gates=CompactHashCheck=true` (alpha, off) | Low |
| Compare hashes of the whole database | `--corrupt-check-time=<interval>` (default off) | High. etcd suggests an interval of a couple of hours. |

If one of them finds a difference, it raises the alarm `CORRUPT`. All writes are then refused with `etcdserver: corrupt cluster`, and `/readyz` fails. Repair the member by replacing it, then disarm the alarm.

> [!warning] Do not copy the flags from etcd's Data Corruption page
> The v3.7 page still names `--experimental-initial-corrupt-check` and similar flags. All `--experimental-*` flags were removed in etcd v3.7, and a process that receives one does not start (**Documented**: Upgrade etcd from v3.6 to v3.7).

## Securing etcd

**Documented** (Kubernetes): access to etcd is equivalent to root permission in the cluster. A client that can read etcd reads every Secret that is not encrypted at rest. A client that can write to it bypasses authentication, authorization and admission completely. etcd's own user accounts are not planned to be used by Kubernetes. The protection is therefore the network plus mutual TLS (both sides present a certificate).

| Connection | Server certificate | Client certificate | Flags in etcd |
|---|---|---|---|
| API server to etcd | `etcd/server.crt` | `apiserver-etcd-client.crt` | `--cert-file`, `--key-file`, `--client-cert-auth`, `--trusted-ca-file` |
| Member to member | `etcd/peer.crt` | `etcd/peer.crt` | `--peer-cert-file`, `--peer-key-file`, `--peer-client-cert-auth`, `--peer-trusted-ca-file` |
| kubeadm and administrators to etcd | `etcd/server.crt` | `etcd/healthcheck-client.crt` | as in the first row |

What to know about these certificates:

- **Every certificate signed by the etcd CA gives full access.** `--client-cert-auth` checks only the signature chain. The name `kube-etcd-healthcheck-client` sounds harmless, but the certificate can delete all data. Use a separate CA for etcd, as kubeadm does, and guard `etcd/ca.key`.
- Peer certificates need both extended key usages, `serverAuth` and `clientAuth`. kubeadm also gives both to the server certificate.
- If a peer certificate contains IP addresses, the peer's source address must match one of them. Address translation between members, or a changed node address, leads to refused connections.
- etcd reads the certificate files again for each new connection. Replaced files work without a restart (**Documented**: Transport security model).
- The metrics port 2381 has no authentication. Keep it on localhost, or restrict who can reach it, if you change `--listen-metrics-urls`.

Restrict ports 2379 and 2380 by firewall to the control plane nodes. Encryption of the stored data is a separate layer, covered in [[08 - Secrets Management and Encryption at Rest]]. The full list of certificates and their renewal is in [[03 - Cluster PKI and Certificates]].

## Tools

`etcdctl` talks to running members over the network. `etcdutl` works on files of a member that is stopped, or on a snapshot file.

On a kubeadm node, these variables save typing (every etcdctl option has an `ETCDCTL_` form):

```bash
export ETCDCTL_ENDPOINTS=https://127.0.0.1:2379
export ETCDCTL_CACERT=/etc/kubernetes/pki/etcd/ca.crt
export ETCDCTL_CERT=/etc/kubernetes/pki/etcd/healthcheck-client.crt
export ETCDCTL_KEY=/etc/kubernetes/pki/etcd/healthcheck-client.key
```

| Question | Command | Notes |
|---|---|---|
| Who are the members? | `etcdctl member list -w table` | An empty name means the member never started |
| Can each member serve a linearizable read? | `etcdctl endpoint health --cluster` | Also reports unhealthy if any alarm is active |
| Size, quota, leader, log position? | `etcdctl endpoint status --cluster -w table` | Shows `DB SIZE`, `IN USE`, `PERCENTAGE NOT IN USE`, `QUOTA`, `IS LEADER`, `RAFT TERM`, `RAFT APPLIED INDEX`, `ERRORS` |
| Which alarms? | `etcdctl alarm list` | |
| Do the members hold the same data? | `etcdctl endpoint hashkv --cluster --rev=<revision>` | Compare at the same revision. Different compaction states can also give different hashes. |
| Move the leader | `etcdctl move-leader <member-id>` | `--endpoints` must include the current leader |
| How many keys of one type? | `etcdctl get /registry/pods/ --prefix --count-only -w fields` | Use the `--count-only` form. A full read of a large prefix is expensive. |
| Save a snapshot | `etcdctl snapshot save <file>` | [[07 - Backup, Restore and Disaster Recovery]] |
| Check a snapshot | `etcdutl snapshot status <file> -w table` | Hash, revision, number of keys, size |
| Hash of a snapshot's contents | `etcdutl hashkv <file>` | |
| Defragment a stopped member | `etcdutl defrag --data-dir <dir>` | |

Never write to `/registry` with etcdctl as a normal way of working. It skips validation, admission and conversion. Values are in most cases binary protobuf, and encrypted if encryption at rest is on.

## Versions, upgrades and downgrades

### Which etcd for Kubernetes v1.38

There is no single number. Each source answers a different question:

| Requirement | etcd version | Source |
|---|---|---|
| Minimum recommended for production | 3.4.29+ or 3.5.11+ | Kubernetes, Operating etcd clusters |
| Consistent reads from the watch cache | 3.4.31+ or 3.5.13+ | Kubernetes API Concepts |
| Accepted by kubeadm v1.38 as external etcd | 3.5.24 or later | `MinExternalEtcdVersion` in `cmd/kubeadm/app/constants/constants.go` |
| Installed by kubeadm v1.38 | 3.7.3 (`3.7.3-0`) | `DefaultEtcdVersion`, same file |
| Streaming reads (`EtcdRangeStream`, beta, on) | 3.7 or later, with automatic fallback | Kubernetes, Operating etcd clusters |
| Maintained by the etcd project | 3.5, 3.6 and 3.7. Support for 3.5 ends when 3.8 is released. | etcd, Versioning |

The Kubernetes page is the official minimum. In practice, follow the strictest line that applies to you. etcd 3.4 is no longer maintained by its project, so it gets no security fixes there. **Rule of thumb**: run the latest patch of the minor version that kubeadm installs, because the Kubernetes release was tested with it.

In v1.38.0, kubeadm's table `SupportedEtcdVersion` has entries for Kubernetes 1.35, 1.36 and 1.37, all with `3.7.3-0`, but none for 1.38. For 1.38, the function uses the nearest entry, so the result is 3.7.3-0 as well. The warning about it appears only with `-v=1` or higher.

### Upgrade rules

**Documented** (etcd):

- Upgrade one minor version at a time. Skipping one is not supported.
- First go to a recent patch of the old version: 3.5.32 or later before 3.6, and 3.6.11 or later before 3.7.
- Upgrade the members one by one. A mixed cluster works with the protocol of the lowest version.
- When the last member runs the new version, the **cluster version** rises. From then on an old binary refuses to join. Before that moment you can still go back by restarting the old binaries.
- Take a snapshot first.

An external etcd at 3.5 therefore needs two rolling upgrades to reach 3.7.

**kubeadm** upgrades a local etcd as part of `kubeadm upgrade`, before the other control plane components of the node. It checks that etcd has a healthy majority, copies the data directory to a backup directory, replaces the manifest, and waits. If the new etcd does not become healthy, it restores the old manifest, and the old data if necessary. `--etcd-upgrade=false` skips the step. kubeadm refuses to install an *older* etcd than the running one: it skips etcd and continues. It does not check whether the upgrade skips a minor version (derived from `CheckEtcdDowngrade` in `cmd/kubeadm/app/phases/upgrade/staticpods.go`). This matters if you pinned `etcd.local.imageTag` to an old version. External etcd is never upgraded by kubeadm. Component order and version skew are in [[06 - Upgrades, Version Skew and API Deprecations]].

### Downgrades

etcd can go back by exactly one minor version, online, member by member. etcd v3.7 documents the path from 3.7 to 3.6:

1. `etcdctl downgrade validate 3.6`
2. `etcdctl downgrade enable 3.6`. The cluster now uses the 3.6 protocol, and the storage format is converted. In `endpoint status`, `STORAGE VERSION` must show 3.6.0 for all members.
3. Replace the binaries one by one, the leader last.
4. `etcdctl downgrade cancel` stops the process, as long as not all members are downgraded.

The sources judge its maturity differently. The v3.7 documentation describes the procedure without a warning. The etcdctl README at tag v3.7.3 still calls downgrades "an experimental feature in v3.6" that is "not recommended for production clusters". Treat it as an emergency path, take a snapshot, and test it first. Going back two versions means restoring a snapshot from before the upgrade, and losing all later changes.

## Metrics that matter

With kubeadm, metrics are at `http://127.0.0.1:2381/metrics` on each control plane node, so a Prometheus server in the cluster cannot reach them by default. They are also served on port 2379 with a client certificate. Remember that such a certificate gives full access.

etcd's documentation gives two sets of numbers. The FAQ describes a *healthy* disk. The alert rules in `contrib/mixin`, which the Monitoring page links as default alerts, describe an *emergency*. The gap between them is large: an fsync of 200 ms breaks the first and does not trigger the second.

| Metric | What it tells you | Healthy (FAQ and docs) | Default alert |
|---|---|---|---|
| `etcd_disk_wal_fsync_duration_seconds` | Disk latency of the log | p99 below 10 ms | p99 above 0.5 s warning, above 1 s critical, for 10 min |
| `etcd_disk_backend_commit_duration_seconds` | Disk latency of the database file | p99 below 25 ms | p99 above 0.25 s for 10 min |
| `etcd_server_has_leader` | 0 means this member is unavailable | 1 | 0 for 1 min, critical |
| `etcd_server_leader_changes_seen_total` | Elections | Rare, except in maintenance | 4 or more in 15 min |
| `etcd_server_heartbeat_send_failures_total` | The leader is late, usually because of its disk | 0 | none |
| `etcd_server_slow_apply_total` | Writes and reads that took longer than 100 ms in the storage engine | Applying normally takes less than 50 ms | none |
| `etcd_server_proposals_pending` | Writes waiting for commit | Near 0 | none |
| `etcd_server_proposals_failed_total` | Failed writes: elections or no quorum | 0 | more than 5 per second for 15 min |
| `etcd_server_proposals_committed_total` minus `..._applied_total` | Apply backlog | Below a few thousand, not rising | none |
| `etcd_network_peer_round_trip_time_seconds` | Latency between members | Below a tenth of the election timeout | p99 above 0.15 s for 10 min |
| `etcd_mvcc_db_total_size_in_bytes` / `etcd_server_quota_backend_bytes` | Fill level | see below | above 95% for 10 min, critical. A second rule warns if the growth of 4 hours would pass the quota in the next 4. |
| `..._in_use_in_bytes` / `..._size_in_bytes` | Share of the file in use | | below 50% with more than 100 MiB in use |
| `etcd_disk_defrag_inflight` | 1 while a member is blocked by defragmentation | 0 | none |

p99 is the 99th percentile: 99% of the operations were faster.

- **Alert earlier than the defaults.** **Rule of thumb**: warn when fsync p99 stays above 10 ms or commit p99 above 25 ms, and when the file passes 70% of the quota. At 95% of 2 GiB, only about 107 MB are left.
- **Alert on the alarm.** No default rule covers `NOSPACE` directly. Failed writes show in the API server as `etcd_request_errors_total`. `etcd_debugging_server_alarms` exists, but it is a debugging metric.
- **The rule `etcdGRPCRequestsSlow`** uses `grpc_server_handling_seconds`. etcd exports it only with `--metrics=extensive`, so on a kubeadm cluster this rule never fires. etcd 3.7 has `etcd_server_request_duration_seconds` by default.

From the API server's side:

| Metric | Use |
|---|---|
| `etcd_request_duration_seconds` | Latency as the API server sees it, by operation and resource. It includes the network and queueing. |
| `apiserver_storage_size_bytes` | File size, for alerts without access to etcd. With several endpoints each poll asks a random one, so the value can jump. |
| `apiserver_resource_objects`, `apiserver_resource_size_estimate_bytes` | Which resource fills the database |

If the API server reports slow etcd requests and etcd's own disk metrics are good, look at the network, at the CPU, and at large lists.

## Worked examples

> [!info] How these examples were built
> The clusters, addresses and object sizes are invented. The behaviour and the formulas come from the sources named in the text. Nothing was run. MB means 1,000,000 bytes here, and MiB and GiB are powers of two.

### Example 1: how large will the database be?

**The cluster.** 1,000 nodes, 30,000 Pods, 3,000 Deployments.

**Step 1: live data.** The average sizes are assumptions. Replace them with `apiserver_resource_size_estimate_bytes` divided by `apiserver_resource_objects`.

| Objects | Count | Assumed size | Total |
|---|---|---|---|
| Pods | 30,000 | 10 KB | 300 MB |
| Events: 50 per second, kept up to 3,660 s | 183,000 | 1 KB | 183 MB |
| ReplicaSets: 3,000 × (1 current + 10 old) | 33,000 | 4 KB | 132 MB |
| ConfigMaps and Secrets | 10,000 | 8 KB | 80 MB |
| Custom resources | 10,000 | 5 KB | 50 MB |
| EndpointSlices | 3,000 | 10 KB | 30 MB |
| Deployments | 3,000 | 6 KB | 18 MB |
| Nodes | 1,000 | 15 KB | 15 MB |
| Node Leases | 1,000 | 0.5 KB | 0.5 MB |
| **Sum** | | | **808.5 MB** |

The 3,660 s are the 1-hour lifetime plus up to 60 s, because the API server reuses etcd leases.

**Step 2: history.** An update leaves the old version in the database until compaction, at most about 10 minutes. The write rates are assumptions, except the first two, which follow from kubelet defaults.

| Writes | Rate | Size | Volume |
|---|---|---|---|
| Node Lease renewals (every 10 s) | 100/s | 0.5 KB | 50 KB/s |
| Node status (every 5 min) | 3.3/s | 15 KB | 50 KB/s |
| Pod updates | 40/s | 10 KB | 400 KB/s |
| Other updates | 20/s | 6 KB | 120 KB/s |
| Event updates | 10/s | 1 KB | 10 KB/s |
| Expired Events, until compacted | 50/s | 1 KB | 50 KB/s |
| **Sum** | | | **680 KB/s** |

History: 680 KB/s × 600 s = 408 MB.

**Step 3: overhead.** Pages are not completely full, and each version has metadata. Assume 25%. This factor is a guess, and it can be calibrated by comparing the in-use metric with your own sum.

(808.5 + 408) × 1.25 = **about 1,521 MB in use at the peak**.

**Step 4: compare.** 2 GiB is 2,147 MB, so the database is at 71%. That looks comfortable.

**Step 5: a bad day.** A faulty controller rewrites a 100 KB custom resource 10 times per second. That is 1 MB/s, or 600 MB of extra history. (808.5 + 408 + 600) × 1.25 = 2,271 MB. This is above the quota, so the cluster goes into `NOSPACE`, although the live data has not grown at all.

**What follows:**

- Write rate times object size matters as much as the number of objects.
- The default quota is small for a cluster of this size. A quota of 8 GiB leaves room. Memory and defragmentation time grow with the data, not with the limit.
- After the faulty controller is stopped, compaction brings the use back to about 1,521 MB, but the file stays at its peak. The difference is fragmentation, and the next burst will reuse it.

### Example 2: what fsync latency means for writes

The load of Example 1 is about 273 writes per second: 100 + 3.3 + 40 + 20 + 10 updates, 50 Event creations and 50 expiries. (Expired keys of one lease are in fact removed together, so this is an upper estimate.)

Assume 0.5 ms round-trip time and the same disk in all members. The leader writes its log in parallel with sending it, so one write takes about `round trip + fsync`.

| fsync | Flushes per second (1 / fsync) | One client, one write after another | Entries per flush needed for 273 writes/s |
|---|---|---|---|
| 0.5 ms | 2,000 | 1,000/s | below 1 |
| 2 ms | 500 | 400/s | below 1 |
| 10 ms | 100 | 95/s | 2.7 |
| 25 ms | 40 | 39/s | 6.8 |
| 100 ms | 10 | 10/s | 27 |

Read the table like this:

- **Total throughput survives a slow disk**, because etcd batches. Even 27 entries per flush is not much.
- **Latency does not survive.** Kubernetes does many dependent writes: create the Pod, bind it, update its status several times. At 100 ms each, ten dependent writes take a full second.
- The two hardware figures from the documentation fit in here: 50 sequential IOPS correspond to 20 ms per flush, 500 to 2 ms.
- **The tail decides stability.** A disk with a median of 2 ms and rare pauses of 1.5 s can lose its leader role at each pause, because no heartbeat is sent for longer than a follower may be willing to wait. This is why you watch the p99 and the leader changes, not the average.

### Example 3: replacing a dead member

A stacked kubeadm cluster has members `cp-1`, `cp-2` and `cp-3`. The machine `cp-3` is lost.

| Step | Voting members | Quorum | Alive | Further failures tolerated |
|---|---|---|---|---|
| Start | 3 | 2 | 3 | 1 |
| `cp-3` dies | 3 | 2 | 2 | 0 |
| **Wrong**: add `cp-4` as a voter first | 4 | 3 | 2 | No quorum. etcd refuses this with `unhealthy cluster`. |
| **Right**: `member remove` of `cp-3` | 2 | 2 | 2 | 0 |
| `kubeadm join` on `cp-4` adds a learner | 2 | 2 | 2 | 0 |
| The learner catches up and is promoted | 3 | 2 | 3 | 1 |

```mermaid
sequenceDiagram
  participant A as "Administrator"
  participant L as "etcd leader (cp-1)"
  participant K as "kubeadm on cp-4"
  participant N as "etcd on cp-4"
  A->>L: "member remove cp-3"
  A->>K: "kubeadm join --control-plane"
  K->>L: "MemberAddAsLearner(https://cp-4:2380)"
  L-->>K: "member list"
  K->>N: "write etcd.yaml, the kubelet starts etcd"
  L->>N: "snapshot, then log entries"
  K->>L: "MemberPromote, repeated until accepted"
  L-->>K: "voting member"
  K->>L: "status of all endpoints"
```

The tolerance does not improve between the second and the last step. The time until the replacement is promoted is the time without a safety margin.

The Node object `cp-3` and its entry in the load balancer are separate tasks.

### Example 4: recovering from NOSPACE

Three members, quota 2 GiB (2,147 MB). Writes fail with `etcdserver: mvcc: database space exceeded`. The current revision is 48,200,000.

| Step | In use | File size | Alarm | Writes |
|---|---|---|---|---|
| Found | 2,100 MB | 2,150 MB | on | Refused |
| Faulty controller stopped. It cannot write now, but it would continue after the repair. | 2,100 MB | 2,150 MB | on | Refused |
| `compact 48200000 --physical` | 1,010 MB | 2,150 MB | on | Refused |
| Disarming now would be too early | 1,010 MB | 2,150 MB | returns with the next put | Refused |
| `defrag` on member 2, then 3, then 1 | about 1,010 MB | about 1,010 MB each | on | Refused |
| `alarm disarm` | 1,010 MB | 1,010 MB | off | Accepted |

1,010 MB is the live data of Example 1 with its overhead (808.5 × 1.25), because compacting to the current revision removes all history.

At 100 MB per second, each defragmentation takes about 10 s. That is twice the default timeout of etcdctl. Without `--command-timeout`, the command reports a failure although the member is still working. With `--cluster`, it would start the next member after 5 s, while the first is still blocked.

The fourth row is the most common mistake. The check compares the *file size*, and compaction does not change it.

## Good practice

- **Give etcd a fast disk of its own** and measure it before the cluster goes live. **Documented** target: fsync p99 below 10 ms.
- **Run 3 or 5 members** in separate failure domains. **Documented**: Kubernetes recommends five for production.
- **Set the quota on purpose.** **Rule of thumb**: 8 GiB for clusters beyond a few hundred nodes or with many custom resources, with at least that much memory. Test: compute Example 1 with your own metrics.
- **Alert on 70% of the quota, on fsync and commit p99, on leader changes, and on `has_leader`.**
- **Keep the API server as the only compactor**, and leave `--etcd-compaction-interval` alone.
- **Defragment rarely, one member at a time, with a long timeout**, and never during another change.
- **Limit the sources of growth**: `revisionHistoryLimit`, object count quotas ([[11 - Multi-Tenancy]]), TTLs for finished Jobs, and controllers that write status only when it changes.
- **Do one member change at a time.** Remove the dead member first. Use learners.
- **Guard the etcd CA key and the client certificates** like cluster administrator credentials.
- **Take snapshots regularly and before each upgrade or member change**, and test the restore ([[07 - Backup, Restore and Disaster Recovery]]).
- **Use the same version and flags on all members**, except during a rolling change.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Every write fails with `etcdserver: mvcc: database space exceeded`, reads work, etcd pods are Ready | `NOSPACE` alarm | Compact, defragment each member, disarm. Then remove the cause. |
| The alarm returns seconds after `alarm disarm` | A member's file is still at the quota | Check `DB SIZE` for *every* member, defragment the one you missed |
| Database grows without end, no alarm yet | Compaction does not run: interval 0, or no API server reaches etcd | Look for `compact failed` in the API server log and restore the setting |
| `apply request took too long` in the etcd log | Slow disk, busy CPU, or very large ranges | Compare commit p99 and CPU, find large lists |
| Frequent leader changes | fsync pauses, CPU starvation, or network latency | fsync p99 on the leader first, then peer round-trip time. Raise the timeouts only for real network distance. |
| `etcdserver: request timed out` or `etcdserver: no leader` | No quorum, or an election in progress | `endpoint health` for each member. Bring members back before you change the membership. |
| One API server of a stacked cluster restarts, the others are fine | Its local member is down or blocked, for example by defragmentation | Check the etcd member of this node |
| `kubeadm join --control-plane` fails with `etcdserver: unhealthy cluster` | A dead member is still in the member list | `etcdctl member remove` for it |
| `etcdserver: too many learner members in cluster` | Another join is running, or an old join failed and left its learner | Wait, or remove the orphaned learner |
| A member exits at start and logs a data inconsistency with its peers | `InitialCorruptCheck` found different data | Replace the member. Do not turn off the check. |
| All writes fail with `etcdserver: corrupt cluster` | `CORRUPT` alarm | Compare hashes, replace the wrong member, disarm |
| etcd does not start after an upgrade to 3.7 | A removed `--experimental-*` flag in the manifest | Use the flag without the prefix, or the feature gate |
| A member refuses to start with an older binary | The cluster version is already higher | Use the newer binary, or follow the downgrade procedure |
| Peers log `x509: certificate is valid for ..., not ...` | The peer certificate does not contain the source address | Issue a certificate with the right addresses |
| `Failed to defragment etcd member`, and the member hangs | The 5 s timeout of etcdctl | Wait for `finished defragmenting directory` in the etcd log before touching another member |

## Debugging

### Questions in order

1. **Is there a quorum?** `etcdctl endpoint health --cluster`. If the API is down, run it on a control plane node. etcd as a static pod does not need the API server.
2. **Is there an alarm?** `etcdctl alarm list`.
3. **Is there space?** `etcdctl endpoint status --cluster -w table`. Compare `DB SIZE`, `IN USE` and `QUOTA` for each member.
4. **Is one member behind?** Compare `RAFT APPLIED INDEX` between the members. `RAFT TERM` must be equal. A rising term means elections.
5. **Is the disk slow?** fsync and commit histograms, for each member.
6. **Is the load unusual?** Growth of the revision over one minute, and `etcd_request_duration_seconds` and object counts by resource in the API server.
7. **What does the log say?** `crictl logs` for the etcd container, if the API server is not available.

### Log messages worth knowing

| Message | Meaning |
|---|---|
| `apply request took too long` | A request took longer than `--warning-apply-duration` (100 ms) |
| `message exceeded backend quota; raising alarm` | The moment when `NOSPACE` begins |
| `defragmenting`, `finished defragmenting directory` | Start and end of the block, with sizes and duration |
| `rejecting member add request; ...` | The strict reconfiguration check refused, with the reason |
| `rejecting promote learner: learner is not ready` | The learner is below 90% of the leader's log |
| `etcd: endpoint (...) compact failed: ...` | In the **kube-apiserver** log: compaction does not work |

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means |
|---|---|---|---|
| Minimum etcd version | 3.4.29+ and 3.5.11+ (Operating etcd clusters) | kubeadm v1.38.0 refuses external etcd below 3.5.24 (`MinExternalEtcdVersion`) | The documented minimum is enough for the API server, but not for kubeadm |
| TLS flags of etcd | `--key` and `--cert` for "secure client communication" (Operating etcd clusters) | These are etcdctl options. etcd uses `--key-file` and `--cert-file` (`server/etcdmain/help.go`) | Use the `-file` names in the etcd manifest |
| Starting five members | One command with all five client URLs in `--listen-client-urls` (same page) | Each member can listen only on its own addresses, and needs `--initial-cluster` for its peers | Follow etcd's clustering guide or the kubeadm page |
| `etcdctl snapshot status` | Shown as deprecated, with a tab of its own (same page) | Gone from etcdctl v3.7.3. Only `snapshot save` is left. | Use `etcdutl snapshot status` |
| Address of kubeadm's etcd | "listen on `localhost:2379`" (kubeadm Implementation details) | Listens on localhost and the advertise address (`phases/etcd/local.go`) | Port 2379 is reachable from the network. Restrict it by firewall. |
| Image registry of kubeadm's etcd | `registry.gcr.io` (same page) | `registry.k8s.io` | Mirror from `registry.k8s.io` |
| `--snapshot-count` default | 100,000 since v3.2 (etcd, Maintenance) | 10,000 (`server/etcdserver/server.go`) | kubeadm sets 10,000 too |
| Corruption check flags | `--experimental-*` (etcd v3.7, Data Corruption) | Removed in v3.7. Now `--feature-gates=InitialCorruptCheck=true`, `CompactHashCheck=true`, and `--corrupt-check-time`. | The documented flags stop etcd from starting |
| Two feature gates | The descriptions of `CompactHashCheck` and `InitialCorruptCheck` are swapped (etcd, Feature Gates) | `server/features/etcd_features.go` | `InitialCorruptCheck` is the check at start |
| Adding members | Rejected if too few members are *started* (etcd, Runtime reconfiguration) | Also rejected without 5 s of connection to the quorum of the enlarged cluster, for learners too (`mayAddMember`) | Remove dead members first, always |
| Loads of `check perf` | 10,000 to 3,000,000 per second (etcdctl README) | 150 to 15,000 per second (`etcdctl/ctlv3/command/check.go`) | A pass proves much less than the README suggests |
| Log text for slow applies | `apply entries took too long` (etcd FAQ) | `apply request took too long` (`server/etcdserver/txn/util.go`) | Search for the second text |

## Checklist

- [ ] 3 or 5 voting members, no learner left over, each in its own failure domain.
- [ ] etcd's disk was measured. fsync p99 is below 10 ms and commit p99 below 25 ms under load.
- [ ] `--quota-backend-bytes` was chosen on purpose and is equal on all members.
- [ ] Memory is at least as large as the quota. The disk has room for twice the quota.
- [ ] Metrics of every member are collected. Alerts exist for the fill level, fsync, leader changes and a missing leader.
- [ ] The API server compacts. No second compactor is configured without a reason.
- [ ] The recovery steps for `NOSPACE` are written down, including the etcdctl timeout.
- [ ] Ports 2379, 2380 and 2381 are reachable only for those who need them.
- [ ] The etcd CA key and client certificates are treated as administrator credentials.
- [ ] etcd's version is maintained by its project, and meets kubeadm's minimum.
- [ ] No `--experimental-*` flags are left before an upgrade to 3.7.
- [ ] Snapshots are taken, encrypted, stored elsewhere, and restores are tested.

## Try it yourself

These need a throwaway cluster that you can afford to break, with access to its control plane nodes.

1. **Watch history grow and shrink.** Update one large ConfigMap in a loop for a few minutes, then stop. Observe the size in use and the file size for 15 minutes. Explain why one of them falls and the other does not.
2. **Reach the quota.** Set a very small quota on a test etcd and fill it with ConfigMaps. Find out which `kubectl` commands still work, then bring the cluster back.
3. **Lose a member.** In a cluster with three control plane nodes, stop one etcd member, then try to join a fourth node. Observe the error, and find out what has to happen first.
4. **Compare disks.** Observe the fsync histogram while the node is idle, and while it pulls a large image. Decide whether etcd needs its own disk there.

## Sources

**Kubernetes documentation** (kubernetes.io, read 2026-12-28)

- "Operating etcd clusters for Kubernetes", `/docs/tasks/administer-cluster/configure-upgrade-etcd/`
- "Considerations for large clusters", `/docs/setup/best-practices/cluster-large/`
- "PKI certificates and requirements", `/docs/setup/best-practices/certificates/`
- "Options for Highly Available Topology", `/docs/setup/production-environment/tools/kubeadm/ha-topology/`
- "Set up a High Availability etcd Cluster with kubeadm", `/docs/setup/production-environment/tools/kubeadm/setup-ha-etcd-with-kubeadm/`
- "Implementation details", `/docs/reference/setup-tools/kubeadm/implementation-details/`
- "kubeadm init", `/docs/reference/setup-tools/kubeadm/kubeadm-init/`
- "Kubernetes API Concepts", `/docs/reference/using-api/api-concepts/`
- "kube-apiserver", `/docs/reference/command-line-tools-reference/kube-apiserver/`

**Kubernetes source**: the GitHub repository `kubernetes/kubernetes` at tag v1.38.0

- `cmd/kubeadm/app/phases/etcd/local.go`, `cmd/kubeadm/app/util/etcd/etcd.go`, `cmd/kubeadm/app/util/staticpod/utils.go`, `cmd/kubeadm/app/constants/constants.go`, `cmd/kubeadm/app/images/images.go`, `cmd/kubeadm/app/preflight/checks.go`
- `cmd/kubeadm/app/phases/controlplane/manifests.go`, `cmd/kubeadm/app/phases/certs/certlist.go`, `cmd/kubeadm/app/phases/upgrade/staticpods.go`, `cmd/kubeadm/app/cmd/phases/reset/removeetcdmember.go`
- `staging/src/k8s.io/apiserver/pkg/server/options/etcd.go`
- `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go`, `.../storagebackend/factory/etcd3.go`, `.../storage/etcd3/compact.go`, `.../storage/etcd3/lease_manager.go`, `.../storage/etcd3/metrics/metrics.go`, `.../storage/errors/storage.go`
- `pkg/kubeapiserver/default_storage_factory_builder.go`, `pkg/kubelet/kubelet.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`
- KEP-6404, API server write throughput, in the GitHub repository `kubernetes/enhancements`, for the Pod size of 10 KB

**etcd documentation**, version v3.7 (etcd.io, from the GitHub repository `etcd-io/website`, commit d9d123fa7a4f of 2026-12-16)

- "Hardware recommendations", "Maintenance", "Monitoring etcd", "Performance", "Runtime reconfiguration", "Design of runtime reconfiguration", "Failure modes", "Data Corruption", "Transport security model", "Disaster recovery" and "Versioning", under `/docs/v3.7/op-guide/`
- "Tuning", "FAQ", "Metrics" and "Feature Gates", under `/docs/v3.7/`. "System limits", `/docs/v3.7/dev-guide/limit/`. "etcd learner design", `/docs/v3.7/learning/design-learner/`.
- "Upgrading etcd clusters and applications", "Upgrade etcd from v3.5 to v3.6" and "Upgrade etcd from v3.6 to v3.7", under `/docs/v3.7/upgrades/`. "Downgrade etcd from v3.7 to v3.6", `/docs/v3.7/downgrades/downgrade_3_7/`.

**etcd source**: the GitHub repository `etcd-io/etcd` at tag v3.7.3

- `server/etcdmain/help.go`, `server/features/etcd_features.go`, `server/etcdserver/server.go`, `server/etcdserver/raft.go`, `server/etcdserver/util.go`, `server/etcdserver/corrupt.go`, `server/etcdserver/bootstrap.go`
- `server/etcdserver/apply/` (`uber_applier.go`, `quota.go`, `capped.go`, `corrupt.go`), `server/etcdserver/api/v3rpc/` (`quota.go`, `maintenance.go`, `health.go`, `grpc.go`), `server/etcdserver/api/etcdhttp/health.go`
- `server/storage/quota.go`, `server/storage/backend/backend.go`, `server/storage/backend/metrics.go`, `server/storage/mvcc/metrics.go`, `server/storage/wal/wal.go`, `server/etcdserver/metrics.go`
- `etcdctl/README.md`, `etcdctl/ctlv3/ctl.go`, `etcdctl/ctlv3/command/` (`defrag_command.go`, `check.go`, `ep_command.go`, `alarm_command.go`, `snapshot_command.go`, `printer.go`), `etcdutl/README.md`, `contrib/mixin/alerts/alerts.libsonnet`

## Self-check questions

1. A cluster has four etcd members. How many can fail, and why is this not better than three?
2. The size in use is 600 MB, the file is 2,150 MB, and the quota is 2 GiB. Can writes be refused? What would you do?
3. Why does waiting not end a `NOSPACE` alarm, although the API server compacts every five minutes?
4. All etcd pods are Ready, but no object can be created. Which command do you run first, and why did the probes not show the problem?
5. Why must the dead member be removed before its replacement is added, even if the new one is a learner?
6. `etcdctl defrag --cluster` prints an error for the first member after 5 seconds. What is happening on the members now?
7. fsync p99 is 40 ms. The default alert rules are silent. Is everything fine?
8. An external etcd runs 3.5.20. You want to use it with kubeadm v1.38, and later move to 3.7. What are the steps?

> [!success]- Answers
> 1. One. Quorum of 4 is 3, so a second failure stops the cluster, exactly as with 3 members. There is one more machine that can fail.
> 2. Yes. The quota is compared with the file size, not with the size in use, and 2 GiB is about 2,147 MB. The next put raises `NOSPACE`. The history is small already, so defragment the members one at a time, then disarm the alarm if it was raised.
> 3. Each compaction round of the API server starts with a put to `compact_rev_key`. The alarm refuses all puts, so no compaction happens. The alarm itself is also stored, and only `alarm disarm` removes it.
> 4. `etcdctl alarm list` (or `endpoint health`, which also reports alarms). The probes use `/livez` and `/readyz`. They check reads, the `CORRUPT` alarm and the learner state, but not `NOSPACE`.
> 5. In v3.7.3 the check for adding a member requires a connection to the quorum of the enlarged cluster, for learners as well. With 2 of 3 alive, the quorum of 4 is 3, so the request is refused. For a voting member the danger is also real: the quorum would rise to 3 with only 2 alive.
> 6. The first member continues to defragment, because the server does not stop when the client gives up. etcdctl has moved on to the second member, so two members may be blocked at the same time.
> 7. No. The FAQ asks for a p99 below 10 ms. The alert rules start at 500 ms, which is an emergency level.
> 8. kubeadm needs at least 3.5.24, and etcd asks for 3.5.32 or later before 3.6. So: snapshot, rolling update to the latest 3.5 patch, then 3.6 at 3.6.11 or later, then 3.7. After the first step the cluster is acceptable for kubeadm.

**Next:** [[Kubernetes/07 Internals/03 Controllers/_landing]]
