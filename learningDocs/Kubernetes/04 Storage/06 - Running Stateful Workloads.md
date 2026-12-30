#kubernetes #storage #operations

# Running Stateful Workloads

> [!abstract] What you will learn
> - How to decide whether a database or queue belongs in the cluster, and in which form.
> - How network disks, local disks and network file systems change the failure behaviour, not only the speed.
> - What happens to a StatefulSet pod and its volume when a node dies, with the recovery time of six designs calculated from the default timers.
> - Why a failover needs three separate protections against two writers, and which of them Kubernetes gives you.
> - What a real backup consists of, and what Velero does and does not do for a database.
> - What to demand from a database operator, shown on three real ones.
> - Why databases are slow in clusters: flush latency, shared disks, page cache and memory limits.
> - How to drain, upgrade and replace nodes without losing a quorum.

## Summary

Kubernetes keeps a **process** running and gives it back its **volume**. It does not know what is in the volume. Whether the data is current, whether a second copy exists, and who may write are questions for the database, and for the operator that manages it. An **operator** is a controller that manages one kind of application ([[08 - Operators - Patterns, Pitfalls and Lifecycle]]).

The other files of this part describe mechanisms. This one puts them together into designs. Seven statements carry most of it:

1. **Two different things can fail over.** Either the *volume* moves to another node, or the *role* moves to another copy of the data. The first needs a confirmed dead node. The second needs replication, and takes about a minute.
2. **A dead node does not heal by itself.** A StatefulSet pod that was running when its node died stays `Terminating`, and its volume stays attached, until somebody confirms that the machine is off.
3. **Replication protects against lost machines. Backup protects against wrong writes.** A `DROP TABLE` is replicated in milliseconds.
4. **The commit speed of a database is the flush speed of its disk.** No CPU or memory setting repairs a slow flush.
5. **A PodDisruptionBudget protects against polite requests only.** Rolling updates, crashes and dead nodes do not ask.
6. **`Ready` is a statement by the application.** It can mean "in sync", "alive", or even "waiting for help". Find out which.
7. **A backup that has never been restored is a hope.** Measure the restore, because it is your recovery time.

This text describes Kubernetes v1.38.0. The other projects are CloudNativePG v1.31.0, the Percona Operator for MySQL based on Percona XtraDB Cluster v1.20.0, Strimzi 1.4.0 and Velero v1.19.0. Where the text says "derived", I read the behaviour in the source code.

Two terms are used throughout. The **recovery time** (often RTO, recovery time objective) is how long the service is down. The **data loss window** (RPO, recovery point objective) is how much of the newest data may be missing afterwards.

## Should it run in the cluster?

The question has three answers, not two: a managed service outside, an operator inside, or a plain StatefulSet inside. This table is my rule of thumb. To test a decision, write down who acts at 3 a.m. when the primary's node dies, and rehearse it once.

| Situation | Usual answer | Why |
|---|---|---|
| A managed service exists, and its price and features are acceptable | Managed service | Failover, backup and upgrades are somebody else's duty |
| Several teams need many similar databases | Operator | One learned procedure for all of them, databases as manifests |
| On your own hardware, or the data must stay in place | Operator | The alternative is the same work on virtual machines |
| Software that replicates its own data and joins by itself | Operator, or StatefulSet if none is maintained | The replacement of a member is close to what a StatefulSet does |
| One small database, an outage of an hour is acceptable | StatefulSet with one replica and tested backups | Little machinery, honest expectations |
| Critical data, and nobody in the team knows the database well | Not in the cluster | An operator automates knowledge. It does not replace it. |
| The cluster itself needs this database to start | Not in the same cluster | A circular dependency appears on the worst day |

**What the cluster makes better:** uniform deployment, placement by rules, replacement of lost members, configuration in Git.

**What the cluster makes harder:** pods are moved more often than servers, the disk is often behind a network, neighbours share the machine, and there are more layers to search when something is slow.

Not everything with a volume is a database. A cache that can be rebuilt needs no backup, no careful drain and no StatefulSet with retained claims. First ask of each volume: **what happens if this is gone?** If the answer is "it is slow for ten minutes", stop here and use an `emptyDir` ([[01 - Volumes and Ephemeral Storage]]).

## Three kinds of storage, three kinds of failure

The products are compared in [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]. For the design, the class matters more than the product.

| | Network block volume | Local disk (often NVMe) | Network file system |
|---|---|---|---|
| The data lives | In a storage system, usually with its own copies | On one disk of one machine | On a file server |
| The pod can move | Within the reach of the volume, often one zone | No | Anywhere |
| Node dies | Data is safe. The volume must be detached first. | This copy is unavailable, perhaps for ever | Data is safe, nothing to detach |
| A flush has to travel | Over the network to the storage system | To the disk in the machine | Over the network to the server |
| Guard against two nodes in Kubernetes | Yes, with a single-node access mode | Yes, the volume exists on one node only | None |
| A member is replaced by | Attaching the same volume again | Copying the data from another member | Mounting again |
| Fits | One replica, or members that are slow to rebuild | Databases that replicate themselves | Shared files. For databases, only if the vendor says so. |

(My summary. The guard is explained in [[03 - CSI and How Storage Drivers Work]].)

**Network block** is the default choice, because it separates the life of the data from the life of the machine. You pay with latency at every flush, and with a zone boundary for most cloud disks.

**Local** is the choice when flush latency decides, and only if the software keeps other copies. A local volume turns "node lost" into "member lost". A `local` PersistentVolume carries a node affinity, so the pod can run nowhere else ([[02 - Persistent Volumes, Claims and Storage Classes]]).

**Network file systems** need a statement by the database vendor. Two examples show how different these are:

- PostgreSQL permits NFS (Network File System). The firm requirement is the mount option `hard`. It also strongly recommends the `sync` option in the server's export, because otherwise a flush on the client does not guarantee that the data is on permanent storage.
- Strimzi strongly recommends block storage for Kafka brokers, and says that file storage such as NFS "is not guaranteed to work".

> [!warning] ReadWriteMany removes a protection
> With `ReadWriteMany`, Kubernetes lets pods on several nodes mount the volume at the same time. A database with one writer needs the opposite. Use `ReadWriteOncePod` for it: one pod in the whole cluster. `ReadWriteOnce` still allows two pods on one node.

### Do not replicate twice by accident

A replicated database on replicated storage multiplies the copies. Three members on volumes with three replicas each make nine copies, and every write is done nine times. CloudNativePG's documentation calls this write amplification. It suggests one replica at the storage level, *if* no single storage host or disk then holds the data of several members.

That condition is the difficult part. Three members on three nodes help nothing if their volumes sit on the same storage machine. **Rule of thumb:** replicate in the database, and give each member storage that fails independently. To test it, find out for each member which physical disk holds its data, and write the list down.

### The StorageClass of a database

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: database
provisioner: csi.storage.example.com
parameters:
  type: fast
reclaimPolicy: Retain
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
```

- **`Retain`**: a deleted claim does not destroy the disk. The price is manual cleanup. For a class that several tenants share, the documentation recommends `Delete` instead ([[11 - Multi-Tenancy]]).
- **`WaitForFirstConsumer`**: the volume is created where the pod can run.
- **`allowVolumeExpansion`**: a full disk stops a database. Growing it must not need a migration. Volumes never shrink.

`parameters` belong to the driver. If it supports a VolumeAttributesClass (stable since v1.34), you can later change performance values such as IOPS (input/output operations per second) without a new volume.

## Placement: what may fail together

Replication only helps if the copies do not die together. So name the **failure domains** first: the node, the zone, and often things that Kubernetes does not see, such as a rack, a power line or a storage array.

### Quorum arithmetic

A **quorum** system, such as etcd or a Galera cluster, works only while a majority of its members can talk to each other.

| Members | Majority | May be lost |
|---|---|---|
| 1 | 1 | 0 |
| 2 | 2 | 0 |
| 3 | 2 | 1 |
| 4 | 3 | 1 |
| 5 | 3 | 2 |

The formula is `floor(n / 2) + 1`. An even number costs one more member and tolerates nothing more. Two members are *worse* than one for writes, since both are needed.

**Zones follow the same arithmetic.** With two zones, three members split 2 and 1. If the zone with two members fails, the quorum is gone. No placement of any number of members survives the loss of either of two zones, because one of them always holds at least half. A quorum needs three zones. If you have only two, put a small voting member elsewhere if the software offers that, or accept a manual decision.

A system with a primary and replicas, such as PostgreSQL, has no quorum of its own. Something outside must decide who is primary. That decider needs a quorum: in the cluster, it is the API server with etcd behind it.

### Hard or soft rules

By default, the scheduler spreads pods of a StatefulSet only as a preference. Under pressure, it puts two members on one node. For members of one database, make the node rule hard:

```yaml
affinity:
  podAntiAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      - topologyKey: kubernetes.io/hostname
        labelSelector:
          matchLabels:
            app: orders-db
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule
    labelSelector:
      matchLabels:
        app: orders-db
```

The price is a **spare node**. With three members, a hard rule and three nodes, a drain leaves one pod `Pending`: no permitted node is free. Strimzi's documentation recommends a spare node for this reason. Network volumes narrow the choice further: the spare must be in the *same zone* as the volume.

Placement is decided once, when the volume is born. After that, the volume leads and the pod follows. If two volumes were created in one zone, no later rule repairs it. You must rebuild a member on a new volume. How the rules work is in [[03 - Placement - Affinity, Taints and Topology Spread]].

**Dedicated nodes.** CloudNativePG strongly recommends separate nodes for PostgreSQL in production, with a label and a taint, ideally in multiples of three. This is also the most reliable answer to noisy neighbours, as shown below.

## When the node dies

This is the centre of the design. The steps are derived in [[03 - CSI and How Storage Drivers Work]] and [[05 - StatefulSets]]. Here they are put on one time line.

### What the control plane does

Take a pod `orders-db-0` with a network volume, and a node that loses power at 0 s.

| Step | Time | From |
|---|---|---|
| The last heartbeat was sent | -10 to 0 s | The kubelet renews its Lease every 10 s (a quarter of 40 s) |
| The node becomes `Unknown`, the pod's `Ready` becomes `False` | 40 to 60 s | `--node-monitor-grace-period` 50 s, checked every 5 s |
| The pod is deleted and shows `Terminating` | 340 to 360 s | Default toleration of 300 s for the `unreachable` taint |
| The Pod object disappears | **Never** | Only the kubelet of the dead node could confirm the stop |
| A new `orders-db-0` is created | **Never** | The name is still taken |
| The volume is detached | **Never** | A pod that still counts as running wants it |

The range in the second row is my calculation. The controller does not read the time in the Lease. It notes when *it* saw a change, up to 5 s late, and it needs up to 5 s more to see that 50 s have passed. So the earliest case is 50 - 10 = 40 s, and the latest is 50 + 5 + 5 = 60 s (derived from `node_lifecycle_controller.go`). CloudNativePG's documentation gives "about 40 to 55 seconds".

> [!danger] There is no automatic volume failover after 6 minutes
> The documentation says that Kubernetes force detaches volumes when a pod deletion has not succeeded for 6 minutes and the node is unhealthy. In v1.38.0 that timer starts only when no pod wants the volume on the node any more: the Pod object is gone, its phase is `Failed` or `Succeeded`, or it is terminating and its status shows no running container. The last status of a dead node says "running" for ever. So the 6 minutes begin after somebody removes the pod, and not after the power loss. Test this in a throwaway cluster before you promise a recovery time.

If the machine comes back before about 340 s, nothing is moved at all. The kubelet starts the containers again on the same node with the same volume.

### The volume moves, or the role moves

There are two ways to continue, and they have different preconditions.

**Moving the volume** gives one copy of the data to a new process. It needs proof that the old process is dead, because two kernels that write to one disk destroy the filesystem. The proof can come from:

- a person or a fencing tool that switches the machine off and then sets the taint `node.kubernetes.io/out-of-service`;
- a cloud controller that finds the machine deleted, and deletes the Node object.

**Moving the role** promotes another copy that is already running. The old volume is not touched, so nobody has to detach it. The precondition is different: the old primary must stop accepting writes, or its writes must become worthless. The database's own protocol or the operator has to ensure this.

This explains why replicated designs recover in about a minute and single-copy designs do not. It also explains what the operator does *not* solve. After the promotion you have one member less, and the lost pod is still `Terminating`. For the return to full strength, the dead node must be dealt with in either design.

### Shorter timers do not help where you expect it

| Change | Effect |
|---|---|
| `tolerationSeconds: 30` for `unreachable` on the pod | `Terminating` after about 70 to 90 s and not 340 to 360 s. The name is still taken. **No faster recovery** for a StatefulSet. |
| Shorter `--node-monitor-grace-period` | Everything starts earlier, also for nodes that were only slow. The documentation demands a value above the sum of two connection timeouts of the kubelet's client. |
| `kubectl delete pod --force` | Frees the name at once and *then* starts the 6-minute timer. Slow, and as dangerous as the taint. |
| Out-of-service taint with `NoExecute` | Deletes the pods, force deletes them in the next collector cycle, and detaches at once |
| Readiness probe with short periods | Helps for a crashed process on a living node. Without a kubelet, no probe runs. |

### A clean shutdown is different

If the kubelet notices the shutdown, the outcome changes completely. With *graceful node shutdown* configured (the periods are 0 by default, so it is off), this happens:

1. The kubelet stops the pod, sets its phase to `Failed`, and waits for the unmount within the configured period.
2. The StatefulSet controller deletes a pod in the phase `Failed`. The API server uses a grace period of 0 for a finished pod, so the object disappears at once, without the kubelet.
3. The controller creates the replacement. The name is free.
4. If the kubelet still managed to report the unmount, the detach follows normally. If not, the 6-minute timer runs, because no pod wants the volume any more.

(Derived from `nodeshutdown_manager.go`, `stateful_set_control.go`, `pkg/registry/core/pod/strategy.go` and the attach-detach `reconciler.go`.)

So a few lines in the kubelet configuration turn "stuck until somebody acts" into "minutes at worst", for every shutdown that is announced. They do nothing for a power loss. The settings and their limits are in [[10 - Disruptions, Eviction and Graceful Shutdown]].

> [!info] A stopped cloud machine is not a deleted one
> The cloud controller deletes the Node object only if the provider says that the machine does not exist. For a machine that exists but is stopped, it adds the taint `node.cloudprovider.kubernetes.io/shutdown` with the effect `NoSchedule`. This removes no pod and detaches no volume. *Stopping* a broken machine leaves you stuck. *Terminating* it lets the cluster recover. (Derived from the cloud node lifecycle controller. A machine group that replaces unhealthy machines does the second.)

### With a local disk

The way out of the dead node is the same, but the result is not. The new pod gets the same claim, the claim is bound to a volume of the dead node, and the pod stays `Pending`. You must decide that this copy is lost: delete the claim, then the pod. The controller creates a new claim, and the database copies the data from another member.

Two traps:

- **Identity without memory.** The new `orders-db-1` has the old name and an empty disk. Some consensus systems must not accept such a member as the old one, because it has forgotten what it voted for. etcd's documentation says to *remove* the failed member and add a new one. Follow your software's procedure, not the habit of deleting a claim.
- **A rebuilt machine with the old host name** satisfies the node affinity of the old local volume. Remove such volumes together with the machine.

### One stuck pod can block the others

With the default `OrderedReady`, the StatefulSet controller stops at the first pod that is terminating or not ready. If `orders-db-0` is stuck on a dead node and `orders-db-2` is then lost for another reason, `orders-db-2` is **not** recreated. A tolerable loss has become a loss of quorum. `podManagementPolicy: Parallel` avoids it. **Rule of thumb:** use `Parallel` for members that can start in any order. To test it, block `orders-db-0` and delete `orders-db-2`. The field cannot be changed later.

## Failover and split-brain

**Split-brain** means that two members believe they are the primary and both accept writes. Afterwards there are two histories, and no tool can merge them without loss. It is worse than an outage.

A network partition makes this hard. The old primary is cut off but healthy. From outside, it looks exactly like a dead one.

### Three doors to guard

| Door | Question | What Kubernetes gives you | What is missing |
|---|---|---|---|
| **Identity** | Can two pods be `orders-db-0`? | A unique name. No second pod while the object exists. | Broken by `--force` and by a wrong out-of-service taint |
| **Storage** | Can two nodes write to one volume? | The attach guard for single-node modes, and `ReadWriteOncePod` | Nothing for shared volumes. Nothing between *different* volumes. |
| **Role** | Can two members with their own volumes be primary? | A Lease object as a building block | Everything else: the decision, and stopping the old primary |

A StatefulSet guards the first two. In a replicated database, each member has its own name and its own volume. **So the third door is the one that matters, and it is open** unless the software closes it.

There are three ways to close it:

1. **A majority in the data path.** A member that is cut off with the minority cannot commit, so it is harmless even if it does not know. etcd and Galera work this way, in different forms.
2. **A lease plus self-termination.** The primary renews a Lease in the API server. If it cannot, it stops itself *before* another one may take over. This works only if the old primary is alive enough to stop itself in time.
3. **Fencing from outside.** Something switches the machine off, or cuts its network or storage.

A Lease alone is not enough. The leader election library of Kubernetes states that it does not guarantee a single leader. [[11 - Designing Applications for Kubernetes]] shows how a paused process breaks it.

> [!warning] A Service is not a fence
> Removing the old primary from a Service stops *new* connections by that path. Existing connections, clients with a direct address and local jobs continue to write.

### How CloudNativePG combines two of them

Its documentation describes both halves, and says to keep both enabled:

- **The Lease holds back the new primary.** A replica may take over only after it has watched the Lease unchanged for `leaseDurationSeconds` (15 s).
- **The isolation check stops the old one.** If the primary could not renew for longer than `renewDeadlineSeconds` (10 s), *and* it cannot reach at least one other instance (or one of them names another primary), it shuts PostgreSQL down. With the default values, this is requested 10 to 13 s after the last renewal.

10 to 13 s is less than 15 s. That difference is the whole safety margin. The documentation adds an honest limit: if the instance manager hangs while PostgreSQL continues, a manual promotion can still create two primaries.

The second condition of the check is deliberate. If only the API server is down, and the instances still see each other, the primary continues. An outage of the control plane does not stop the database.

### What may be lost

Failover without data loss requires that the new primary has everything that was confirmed to clients.

| Replication | A commit is confirmed after | Loss on failover | Price |
|---|---|---|---|
| Asynchronous | Local flush | The newest commits, as much as the replica was behind | None in latency |
| Synchronous, one of two replicas | Local flush and one replica | None, *if* the right replica is promoted | Network and a remote flush at each commit. Writes stop if no replica answers. |
| Majority, as in etcd | A majority has it | None, while a majority survives | The same |

The condition in the second row is easy to miss. With "one of two", the transaction is on *some* replica. If the primary and exactly this replica are gone, the other one looks healthy and lacks data. CloudNativePG offers `failoverQuorum` for this. It promotes only if R + W > N, where R is the number of promotable replicas that can be reached, W the number of confirmations per commit, and N the number of possible synchronous replicas:

- Primary lost, both replicas reachable: 2 + 1 > 2. Promotion is safe.
- Primary and one replica lost: 1 + 1 = 2, which is not more than 2. It refuses, and waits for you.

Synchronous replication is off by default in CloudNativePG. This is typical: the default favours availability. Decide it yourself. Use three members, not two, or the loss of one replica stops all writes.

## Budgets, probes and the end of a pod

The mechanisms are in [[10 - Disruptions, Eviction and Graceful Shutdown]] and [[02 - Pod Lifecycle, Probes and Termination]]. For data, four decisions matter.

**1. The budget: `maxUnavailable: 1`.** The documentation recommends it for quorum systems of any size. It also counts members that are already lost: with a dead member, a drain of the next node has to wait. That is what you want.

**2. Unready pods.** The general recommendation is `unhealthyPodEvictionPolicy: AlwaysAllow`. For storage, think first. A member that is being repaired may be unready and hold the only current copy of something. With `AlwaysAllow`, a drain can remove it, whatever else is broken. The default `IfHealthyBudget` allows this only while enough other members are healthy.

**3. The probes.**

| Probe | Should mean | Common mistake |
|---|---|---|
| Startup | "The process is alive, even if it still replays its log" | A budget shorter than a crash recovery. The kubelet kills the database in the middle of the repair, and it starts again from the beginning. |
| Liveness | "The process hangs, and a restart will help" | Checking replication or peers. A network problem then restarts all members together. |
| Readiness | "This member serves, and the next one may be taken down" | Reporting ready before the member has caught up |

CloudNativePG gives the startup probe 3600 s by default (`startDelay`). That shows the order of magnitude.

> [!warning] Ready is what the author decided
> In the Percona operator, database pods that wait for the recovery of a fully crashed cluster report themselves as **ready**. This is intended: with ordered start, the later pods would otherwise never be created, and the operator could not compare them. If automatic recovery is switched off, you see all pods `READY` and a database that serves nobody. Monitor the database, not the column.

**4. The grace period.** A database needs time to write a checkpoint, hand over its role and send its last log records. CloudNativePG uses 1800 s (`stopDelay`), Kubernetes 30 s. If the period is too short, the next start is a crash recovery. Compare the value with graceful node shutdown, which can cut it, and with your platform: Percona's documentation notes that some cloud providers evict pods anyway after their own timeout.

### The StatefulSet with these decisions

If you run a replicated database without an operator, this is the part that Kubernetes can do. Joining, promotion and backup are still yours. The headless Service is described in [[05 - StatefulSets]].

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: orders-db
  namespace: shop
spec:
  serviceName: orders-db
  replicas: 3
  podManagementPolicy: Parallel
  updateStrategy:
    type: OnDelete
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain
    whenScaled: Retain
  selector:
    matchLabels:
      app: orders-db
  template:
    metadata:
      labels:
        app: orders-db
    spec:
      terminationGracePeriodSeconds: 600
      affinity:
        podAntiAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            - topologyKey: kubernetes.io/hostname
              labelSelector:
                matchLabels:
                  app: orders-db
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              app: orders-db
      containers:
        - name: db
          image: registry.example.com/db:3.2.1
          resources:
            requests:
              cpu: "2"
              memory: 8Gi
            limits:
              memory: 8Gi
          startupProbe:
            exec:
              command: ["/usr/local/bin/db-admin", "alive"]
            periodSeconds: 10
            failureThreshold: 360
          readinessProbe:
            exec:
              command: ["/usr/local/bin/db-admin", "in-sync"]
            periodSeconds: 10
          volumeMounts:
            - name: data
              mountPath: /var/lib/db
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOncePod"]
        storageClassName: database
        resources:
          requests:
            storage: 100Gi
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: orders-db
  namespace: shop
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      app: orders-db
```

| Setting | Decision behind it |
|---|---|
| `Parallel` | A member stuck on a dead node does not block the replacement of another |
| `OnDelete` | The controller always starts with the highest number and does not know who the primary is. You choose the order. |
| `Retain`, twice | No wrong `replicas` value deletes data |
| `startupProbe`: 360 x 10 s | One hour for a crash recovery |
| No liveness probe | A deliberate omission: add one only for a hang that a restart repairs |
| Memory limit equal to request, no CPU limit | Last in line for eviction, no throttling. The class is `Burstable`, because CPU has no limit. |
| No `unhealthyPodEvictionPolicy` | The careful default for data |

The example tool `db-admin` and its commands are invented. Everything depends on `in-sync` being an honest answer.

## Backup and restore

A backup is defined by the restore. Write down two numbers for each database: how much data may be lost, and how long the restore may take. Then choose the method, and not the other way round.

### Three building blocks

| Method | What it is | Data loss window | Restore | Weakness |
|---|---|---|---|---|
| **Logical dump** | SQL or records, written by a database tool | Since the last dump | Slow: everything is loaded and indexed again | Long for large data. CloudNativePG's documentation calls `pg_dump` "not suitable for business continuity". |
| **Physical copy** | The files, as a volume snapshot or by a backup tool | Since the last copy | Fast | Tied to the version and architecture of the database |
| **Physical copy plus log archive** | The same, and every log segment is copied away continuously | Minutes or less | The copy, then replay to a chosen moment | More parts to operate |

Only the third gives **point-in-time recovery** (PITR): "restore the state of 14:31, just before the bad statement". For data that matters, it is the standard. CloudNativePG archives a log segment at least every 5 minutes by default, and derives from this a data loss window of at most 5 minutes.

A log archive alone is worthless. It needs a base copy to start from. And a gap in the archive ends every recovery at the gap, so alert on a failed archive as you would on a failed disk.

### When is a volume snapshot a valid copy?

Consistency levels, group snapshots and freezing are explained in [[04 - Volume Snapshots, Clones and Data Sources]]. For databases this gives the following rules:

- **One volume, a database with a write-ahead log:** a plain snapshot is usable. The start after a restore is a crash recovery. PostgreSQL's documentation says so, and demands that the log is included.
- **Data and log on two volumes:** two separate snapshots are *not* usable by themselves. You need a group snapshot, or the database's backup mode together with the log archive.
- **Several members, one snapshot each:** these are several copies of nearly the same moment, not one cluster state. Restore one member and let the others copy from it, unless your software says otherwise.
- **A snapshot is not a backup** as long as it lives on the storage system that it protects.

### Velero in this picture

**Velero** backs up Kubernetes objects to object storage, and can take care of the volumes. It has four ways to treat a volume (documentation of v1.19):

| Way | What leaves the cluster's storage | Consistency | Remark |
|---|---|---|---|
| CSI snapshot | **Only the snapshot objects.** The data stays with the storage provider. | Crash-consistent per volume | Fast. Only as safe as the provider's snapshots. |
| CSI snapshot with data movement, file system mover (default) | The data, to the backup location | Crash-consistent per volume | Reads a changed large file completely, again and again |
| CSI snapshot with data movement, block mover | The data | Crash-consistent per volume | Reads only changed blocks if the driver supports changed block tracking. The documentation recommends it for databases. |
| File System Backup | The data, read from the **live** filesystem | **None** | The only way without snapshots, for example for `local` volumes. "Beta quality" by its own documentation. |

> [!danger] The first row is not an off-site backup
> `velero backup create` with CSI snapshots and without `--snapshot-move-data` uploads the manifests and not the volume contents. If the storage system or the account is lost, the backup contains the descriptions of volumes that no longer exist. Use data movement, or a snapshot type that the provider copies elsewhere.

File System Backup of a running database is the most dangerous row, because it looks like success. The files are read one after the other while the database changes them. Point it at a dump file instead, or at a stopped member.

If an application has several volumes, Velero can take a group snapshot. The claims need the label `velero.io/volume-group` with a common value, and the driver must support it. Without the label, the volumes are snapshotted independently.

**Hooks** are commands that Velero runs in a container before and after the volumes of a pod are backed up. They are set by annotations on the pod or in the backup object. This schedule makes a member flush first, takes a snapshot, and moves the data away:

```yaml
apiVersion: velero.io/v1
kind: Schedule
metadata:
  name: orders-db
  namespace: velero
spec:
  schedule: "15 2 * * *"
  template:
    includedNamespaces:
      - shop
    snapshotMoveData: true
    datamover: velero-block
    ttl: 720h0m0s
    hooks:
      resources:
        - name: flush
          includedNamespaces:
            - shop
          labelSelector:
            matchLabels:
              app: orders-db
          pre:
            - exec:
                container: db
                command: ["/usr/local/bin/db-admin", "checkpoint"]
                onError: Fail
                timeout: 2m
```

(`db-admin` stands for your database's own tool.)

What experts check about hooks:

- **A hook is one command, not a session.** The pre hook has ended when the snapshot is taken. So a mode that ends with its connection cannot be held by a pair of hooks. PostgreSQL's `pg_backup_start` is such a case: its documentation says that the connection "must be maintained until the end of the backup, or the backup will be automatically aborted". A checkpoint, a dump into a file, or `fsfreeze` do work, because their effect remains.
- **The post hook does not wait for the upload.** Velero waits until the snapshot has a handle, and then runs the post hooks (derived from `pvc_action.go` and `backup.go`). So a freeze lasts as long as the cut, not as long as the copy.
- **The timeout is 30 s by default**, and `onError: Fail` is the default for backup hooks. For restore hooks it is `Continue`.
- **Read the result.** `velero backup describe` shows `HooksAttempted` and `HooksFailed`.

> [!warning] Access to the backup location is access to the data
> Velero's documentation lists as a limitation that all backup repositories use one static, common encryption key: "anyone who has access to your backup storage can decrypt your backup data". Protect the bucket accordingly, with credentials that the cluster's users do not have.

### Velero, or the database's own backup?

They answer different questions, and most teams need both.

| | Velero | The database's or operator's backup |
|---|---|---|
| Knows | Kubernetes objects and volumes | Transactions |
| Point-in-time recovery | No | Usually yes, with a log archive |
| Restores | A namespace with everything in it | One database, also into another cluster |
| Contains Secrets and custom resources | Yes, if they are selected | Often not. CloudNativePG says that its backups do not contain the Secrets with the passwords. |

**Rule of thumb:** the database's own method for the data, Velero or Git for everything around it. To test it, restore into an empty namespace with only these two sources, and list what is missing.

One more point for an operator-managed database. By default, a Velero restore creates claims, pods and custom resources, and skips what already exists. Then the operator starts and reconciles what it finds. Whether it accepts restored volumes depends on the operator. The documentation of the three operators in this file does not mention Velero at all. Use the operator's own recovery procedure, or test this combination carefully.

Since v1.19, Velero can also restore the data *into an existing claim* (`--existing-volume-data-policy`). It overwrites the volume. All pods that use it must be stopped first, and the documentation asks for a fresh backup before. It does not work with plain CSI snapshots, only with moved data or File System Backup.

The backup of the cluster itself, including etcd, is the subject of [[07 - Backup, Restore and Disaster Recovery]].

### Practise the restore

A restore test should be a scheduled job and not a project. It should:

1. restore the newest backup into a separate namespace, without access to production;
2. start the database and wait until it accepts queries;
3. run a check that only fresh data passes, for example "the newest order is younger than one hour";
4. record the duration, and compare it with your recovery time.

## Operators: what to demand

A StatefulSet treats all pods alike. A database does not: one is the primary, the replicas must be updated first, and a new member must be filled with data. This gap is why operators exist. CloudNativePG does not even use StatefulSets. Its documentation gives the reasons: a StatefulSet has one template for all roles, cannot resize claims, and recreates a lost log volume empty beside an old data volume.

An operator is also a new dependency with wide permissions. Choose it like a database, not like a tool.

### The questions, and three answers

The three projects were chosen because they differ in design. This is not a ranking. All facts are from their documentation in the versions named above.

| Question | CloudNativePG 1.31.0 (PostgreSQL) | Percona Operator 1.20.0 (XtraDB Cluster) | Strimzi 1.4.0 (Kafka) |
|---|---|---|---|
| **How are pods managed?** | By the operator directly | StatefulSets | Own kind `StrimziPodSet` |
| **Who decides on a new primary?** | The operator, protected by a Lease | Galera has a quorum. The proxy chooses the member that gets the writes. | Kafka itself |
| **What stops an old primary?** | It stops itself if isolated | Galera: a member outside the majority refuses queries | Kafka itself |
| **What if a node dies?** | Promotion when the pod becomes unready. The lost pod returns only after its deletion. | The remaining majority continues. The operator "does not force-delete Pods stuck on a failed node". | - |
| **What happens in a drain?** | A switchover away from a node that is being drained. Two budgets per cluster. | Budget with `maxUnavailable: 1` | A separate webhook, the Drain Cleaner, turns the eviction into a rolling update that respects in-sync replicas |
| **In which order are updates done?** | Replicas first, primary last | Primary last (`SmartUpdate`), waits until each member is synchronised | By the operator, with regard to in-sync replicas |
| **Is there backup with PITR?** | Yes. Object storage by a plugin, or snapshots, plus a log archive. | Yes. Full backups plus binary logs to S3 or Azure storage. PITR is off by default. | Not as a feature. It offers mirroring to a second cluster. |
| **What if the operator is down?** | No failover | Kubernetes, Galera and the proxies continue. Backups, updates and crash recovery wait. | Lost pods may not come back |
| **Which Kubernetes versions?** | Supported: 1.35 to 1.37 | Tested: 1.33 to 1.36, depending on the platform | 1.32 and later |

(A dash means that I did not find a statement. The row "operator is down" is my conclusion for CloudNativePG, because the operator starts the failover, and for the second half of Percona's answer. Strimzi states it directly.)

None of the three names Kubernetes 1.38 as tested. This is normal in the first weeks of a release. **The operator, and not your curiosity, sets the date of the cluster upgrade.** Check this table of each operator before every upgrade.

> [!info] A deprecation to plan for
> CloudNativePG 1.31 is the last minor release with built-in backup to object storage (`barmanObjectStore`). From 1.32.0 it exists only as a plugin. The old method is still the *default* when a backup names none.

### A checklist for the evaluation

Do not read the feature list. Break a test cluster and watch. These are my criteria:

1. **Power off the primary's node.** How long until writes work again? How long until full strength, and who had to act?
2. **Cut the primary's network, but leave it running.** Does it stop accepting writes before the new one starts?
3. **Drain the primary's node.** Is the role moved *before* the pod stops?
4. **Stop the operator, then repeat the first test.**
5. **Roll out a broken image.** Does it stop after one replica?
6. **Restore to a point in time**, in a new cluster, with only the documentation.
7. **Fill a disk.** Is there a warning, and can you grow the volume without an outage?
8. **Remove the operator.** Do the databases and claims survive? What do the owner references say?
9. **Read** the release notes of a year, the list of known issues, and the support period of a version.

### A cluster resource that uses the answers

This CloudNativePG resource combines decisions from this file. It is a sketch, not a complete production setup.

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: orders
  namespace: shop
spec:
  instances: 3
  storage:
    storageClass: database
    size: 100Gi
  walStorage:
    storageClass: database
    size: 20Gi
  postgresql:
    parameters:
      shared_buffers: 2GB
    synchronous:
      method: any
      number: 1
      dataDurability: required
      failoverQuorum: true
  resources:
    requests:
      cpu: "2"
      memory: 8Gi
    limits:
      cpu: "2"
      memory: 8Gi
  affinity:
    podAntiAffinityType: required
    topologyKey: kubernetes.io/hostname
  topologySpreadConstraints:
    - maxSkew: 1
      topologyKey: topology.kubernetes.io/zone
      whenUnsatisfiable: DoNotSchedule
      labelSelector:
        matchLabels:
          cnpg.io/cluster: orders
```

Two defaults are changed on purpose: the anti-affinity is only `preferred` by default, and synchronous replication is off. The backup is missing here and must be added.

## Performance: the four usual suspects

### 1. The flush

A database confirms a commit when its log is on permanent storage. For this it calls `fsync` or a relative, and waits. The **flush latency** of the disk is therefore the lower limit for each commit.

Two numbers of a disk are often confused:

- **IOPS** say how many operations run *in parallel* per second.
- **Flush latency** says how long *one* flush takes. Flushes of one log happen one after the other.

etcd's documentation makes this point: published values are usually for concurrent operations and can be ten times higher than the sequential ones. It gives concrete targets: 50 sequential IOPS at least, 500 for heavily loaded clusters, and a 99th percentile below 10 ms for its log flush metric (`wal_fsync_duration_seconds`).

Databases soften this with **group commit**: one flush confirms all transactions that arrived in the meantime. So many clients together can be fast while a single client is slow. The arithmetic is in the examples.

| Remedy | Works because | Price |
|---|---|---|
| A disk with lower latency, or a local one | It shortens the wait itself | Money, or the mobility of the pod |
| A separate volume for the log | Data and log no longer compete | Snapshots need more care |
| Larger transactions in the application | Fewer flushes for the same work | Code change |
| Asynchronous commit | The client does not wait | A crash loses confirmed transactions |
| Switching flushes off | - | **A crash can destroy the database.** Only for data you can throw away. |

Not every system flushes. Kafka's documentation recommends the default settings, "which disable application fsync entirely", and relies on replication for durability. The consequence for the design: the replicas must not lose power together. For Kafka, spreading over zones is not only for availability. It is part of the durability.

> [!info] A failed flush is fatal on purpose
> PostgreSQL stops with a PANIC if flushing a data file fails (`data_sync_retry` is `off`). After such an error, the kernel may have dropped the data from its cache, and a second attempt could report success although the data is lost. So restarts with this message point to the storage and not to PostgreSQL.

Measure before you install the database, with a tool such as `fio` and the pattern of the database: small sequential writes with a flush after each. PostgreSQL has its own tool, `pg_test_fsync`. Measure from a pod, on the StorageClass you will use, and for longer than the burst credit of the disk.

### 2. The neighbours

Kubernetes shares CPU and memory by requests. **For disk operations there is nothing like it.** A pod cannot request IOPS, and the kubelet of v1.38.0 does not set any limit of the kernel's I/O controller, such as `io.max` (derived by searching `pkg/kubelet`). So one pod can take the whole disk of a node.

On the system disk of a node, these compete: images being pulled and unpacked, logs, writable layers, `emptyDir` volumes, and every volume of a provisioner that uses directories of this disk. On a small cluster, etcd may be there as well. A database in such a place can slow down the control plane.

What helps, best first:

1. **A separate device.** A network volume or a local disk of its own is isolated from the node's system disk. The machine's total limit for storage traffic is still shared.
2. **A separate node**, with a taint.
3. **Limits at the storage system**, where the driver offers them as class parameters.

### 3. The page cache

The **page cache** is memory in which the kernel keeps file contents. For databases that read through the kernel, it is a second cache, often larger than their own. PostgreSQL's documentation recommends 25% of the memory for its own buffers, because it "also relies on the operating system cache".

In a container, this cache counts against the memory limit ([[08 - Resource Requests, Limits and Quality of Service]]). Three consequences:

- **The limit is also the size of the cache.** On a virtual machine, the database used all free memory. In a pod with a tight limit, the same database reads from the disk again and again. It is not killed. It is just slow, with no event and no error.
- **High memory usage is normal.** A database pod near its limit is not a leak. Look at anonymous memory and file cache separately.
- **Active file cache looks like real usage to the kubelet.** The documentation lists this as a known issue: intensive I/O can put a node under memory pressure and trigger evictions. The recommended workaround is to set the memory request equal to the limit.

In the cgroup, `workingset_refault_file` in `memory.stat` counts file pages that had to be read again after they were evicted from the cache. If it rises quickly under normal load, the limit is too small for the working set.

### 4. The memory limit

A database allocates memory per connection and per operation. The peak is far above the average. If the limit is reached and the cache cannot give way, the kernel kills the *whole container*: with cgroup v2, all its processes die together. For a database, this is a crash with log replay.

- **Request equal to limit**, for memory. Then the pod never exceeds its request, and comes last in a memory shortage of the node. CloudNativePG recommends the class `Guaranteed`, which needs the same for CPU.
- **Configure the database for the limit, not for the machine.** Many programs read the memory of the node. Some operators calculate the values from the pod's limit. Percona's does so for the buffer pool.
- **Limit the connections**, or use a connection pooler.
- **Do not copy the advice for `vm.overcommit_memory=2`** from PostgreSQL's documentation. The setting belongs to the node and not to the pod, and the kubelet expects the value 1. By default it writes this value itself at the start (derived from `container_manager_linux.go`).

A **CPU limit** can hurt as well. A primary that is throttled in the middle of a lock lets all others wait. If you do not need the `Guaranteed` class, consider a request without a limit.

## Maintenance: updates, drains and new nodes

### Updating the database

1. **Read the release notes for changes of the disk format.** They decide whether a way back exists. `kubectl rollout undo` restores the pod template and never the data.
2. **Take a backup, and know that it can be restored.**
3. **Update one replica.** Wait until it is in sync, and watch it for a while.
4. **Update the other replicas**, one at a time, each time waiting for "in sync" and not only for `Running`.
5. **Move the primary role** to an updated replica with the database's own command.
6. **Update the old primary last.** It is a replica now.

An operator does steps 3 to 6. A StatefulSet with `RollingUpdate` replaces pods from the highest number down. If the primary happens to be `orders-db-2`, it is taken down first, and the role may then move to a member that is updated next. In the worst case, three members cause three failovers.

A major version often needs a conversion of the files. Then all members are down, or you replicate into a second, new cluster and switch over. The second way costs twice the storage for a time and keeps the way back open.

### Draining a node

`kubectl drain` evicts all pods in parallel and checks budgets. It knows no roles and does not wait for data. For a node with a database member:

1. **Check that all members are healthy**, with the database's own command. If one is already missing, stop here.
2. **Move the primary role away**, if it is on this node.
3. **Drain** with a time limit. The pod stops within its grace period.
4. **Wait until the VolumeAttachments of the drained pods are gone** before you reboot. The Pod object can disappear while the volume is still being unmounted (KEP-6058, see [[03 - CSI and How Storage Drivers Work]]).
5. **Do the work and uncordon the node.**
6. **Wait until the member is in sync again.** Only then continue with the next node. The budget enforces this only if readiness really means "in sync".

The gap in the Eviction API is visible here: an application cannot answer "yes, but first let me move the role". Today, each project solves this in its own way. CloudNativePG holds the primary with a budget and reacts to the cordoned node. Strimzi intercepts the eviction with a webhook. The EvictionRequest API (`EvictionRequestAPI`, alpha and off in v1.38) is meant as the general answer. `kubectl drain` does not use it yet.

### Local volumes: wait or rebuild?

With a local volume, the member cannot move. A drain leaves its replacement `Pending` until the node returns. Two strategies follow:

| | Wait for the node | Rebuild elsewhere |
|---|---|---|
| Fits | A reboot of some minutes, and large data | The machine is replaced, or the data is small |
| Reduced redundancy lasts | As long as the maintenance | As long as the copy |
| Extra load | Catching up with the log | A full copy, read from another member |
| Requires | The log of the missed time still exists on a member | Free disk on another node, and deletion of the claim |

**Upgrading by replacing nodes** is common with managed node groups. For local volumes this means a full copy *per node*. Calculate it before you choose this method (example 4). And never let the automation go faster than the copy.

### Replacing a node that is broken

1. Confirm that the machine is off. Not "unreachable": off.
2. Free the pod: delete the Node object if the machine will not return, or set the out-of-service taint if it will.
3. Network volume: the pod starts elsewhere by itself.
4. Local volume: remove the member in the application if it demands this, then delete the claim and the pod.
5. Wait for "in sync". Check that the budget allows one disruption again.
6. If you set the taint, remove it when the machine is back.

### Growing a volume

Growing usually works without a restart, if the class and the driver allow it. An operator does it through its resource. For a StatefulSet, the claim template cannot be changed, so each claim is changed separately, and the template with the orphan procedure from [[05 - StatefulSets]]. Do not wait until the disk is full: a database that cannot write its log stops.

## Worked examples

> [!info] These examples are illustrative
> They are calculated from the timers in v1.38.0, the documentation of the named projects, and assumed values that each example states. Nothing was run on a cluster. The point is the method: put in your own numbers.

### Example 1: six designs, one dead node

The node loses power at 0 s. Assumed: detach plus attach take 20 s, the start with crash recovery takes 30 s, and a person needs 600 s to be paged and to verify that the machine is off.

| Design | Calculation | Writes work again |
|---|---|---|
| **A.** One replica, network volume, nobody acts | The object stays | Never, until the node returns |
| **B.** As A, and the person sets the out-of-service taint with `NoExecute` | 600 + (0 to 20) + 20 + 30 | 650 to 670 s |
| **C.** As A, and the person force deletes the pod instead | 600 + 360 + 20 + 30 | 1010 s |
| **D.** As A, and the cloud terminates the machine at once | (40 to 60) + (0 to 5) + (40 to 80) + 20 + 30 | 130 to 195 s |
| **E.** One replica, *local* volume | A copy must be restored from a backup | The duration of the restore |
| **F.** Three members with CloudNativePG, default timers | (40 to 60) + 15 + (4 to 5) | about 59 to 80 s |

Where the terms come from:

- **B:** `NoExecute` deletes the pod at once. The pod garbage collector runs every 20 s and force deletes terminating pods on a not-ready node with the taint. The detach does not wait.
- **C:** the name is free at once, but 360 s must pass before the forced detach.
- **D:** the node becomes `Unknown`, the cloud controller looks every 5 s, and the garbage collector waits 40 s in cycles of 20 s for a node that no longer exists. The 300 s toleration does not appear, because this path never needs it.
- **F:** the documentation says that the promotion comes "about `leaseDurationSeconds` plus 4 to 5 seconds" after the pod stops being ready. The time until clients have found the new primary is extra.

Three observations. The person is the largest term in B, so automation of the *verification* is worth more than any tuned timer. C is the slowest and as dangerous as B. And F is the only row in which no volume moves.

### Example 2: the old primary is cut off, not dead

CloudNativePG with default values. The node of the primary loses its network at 0 s. The database process is healthy. The last renewal of the Lease was at 0 s.

| Time | Old primary | Rest of the cluster |
|---|---|---|
| 0 s | Accepts writes from clients on its own node | Replicas lose the stream |
| 10 to 13 s | Cannot renew for 10 s, cannot reach another instance: requests the shutdown of PostgreSQL, fast at first, then immediate | - |
| 40 to 60 s | Stopped | The pod becomes unready. The operator marks the failover. |
| about 59 to 80 s | Stopped | A replica has seen the Lease unchanged for 15 s, and is promoted |

From the shutdown until the promotion, nobody writes. This gap is the price of safety. Writes that the old primary accepted before it stopped and that reached no replica are lost with asynchronous replication. With synchronous replication they were never confirmed.

Now switch the isolation check off. The old primary continues to accept local writes after the promotion, while the new one accepts all others. That is split-brain, although the Lease works perfectly.

### Example 3: flush latency and commits

One client commits single transactions. Only the flush counts here, everything else is ignored.

| Flush latency | One client: 1 / latency | 20 commits share one flush |
|---|---|---|
| 0.5 ms | 2000 per second | 40,000 per second |
| 2 ms | 500 per second | 10,000 per second |
| 10 ms | 100 per second | 2000 per second |

A nightly job that inserts 1,000,000 rows, one transaction each, at 2 ms: 1,000,000 x 2 ms = 2000 s, about 33 minutes. With 1000 rows per transaction, it needs 1000 flushes, which is 2 s of waiting. No other setting comes near this factor.

Add one synchronous replica with a network round trip of 1 ms and the same disk. In the simple model in which the steps follow each other, a commit takes 2 + 1 + 2 = 5 ms, so one client reaches 200 per second.

Then a neighbour fills the same disk, and the flush takes 20 ms: 50 per second for one client. The database did not change.

### Example 4: replacing three nodes

Three members with 1 TiB each. The copy runs at 200 MiB/s.

**Local volumes, nodes replaced:** 1,048,576 MiB / 200 MiB/s = 5243 s, about 87 minutes per member. Three times: 262 minutes, **about 4 hours 22 minutes**. In all this time, one member is missing, and a three-member quorum tolerates no further failure.

**Local volumes, nodes rebooted:** 5 minutes each plus catching up. Three times 5 is 15 minutes plus the catching up.

**Network volumes, nodes replaced:** a move of 30 to 42 s in the example of [[03 - CSI and How Storage Drivers Work]], plus the start. A few minutes for all three.

With five members, the first case is less frightening: one is being copied, and another may still fail.

### Example 5: how much cache is left?

A PostgreSQL pod with a memory limit of 8 GiB = 8192 MiB. Assumed: 10 MiB for each connection, three maintenance processes with 256 MiB each, 300 MiB for the rest.

| Part | 200 connections | 400 connections | 600 connections |
|---|---|---|---|
| `shared_buffers` (25%) | 2048 | 2048 | 2048 |
| Connections | 2000 | 4000 | 6000 |
| Maintenance | 768 | 768 | 768 |
| Rest | 300 | 300 | 300 |
| **Sum in MiB** | 5116 | 7116 | 9116 |
| **Left for the page cache** | 3076 | 1076 | none: 924 over the limit |

From 200 to 400 connections, nothing fails. The cache shrinks to a third, reads go to the disk, and queries become slow. At 600, the container is killed, and all 600 connections are lost together. A connection pooler with 100 server connections keeps you in a better position than the first column.

### Example 6: the two numbers of a backup

A database of 500 GiB. The disk is lost at 01:50.

| Method | Data loss window | Recovery time |
|---|---|---|
| Copy every night at 02:00 | 23 h 50 min | 500 x 1024 / 200 = 2560 s at 200 MiB/s, about 43 min |
| The same copy, plus a log archive every 5 min | At most about 5 min | 43 min, plus the replay of 24 hours of log |

If the day produced 100 GiB of log and the replay runs at 50 MiB/s: 100 x 1024 / 50 = 2048 s, about 34 min. Together 77 min. A copy every 6 hours cuts the replay to about a quarter. So the frequency of the copies decides the *recovery time*, and the archive decides the *data loss*.

## Good practice

- **Use `ReadWriteOncePod` for a database with one writer.** Documented: recommended for production use of StatefulSets.
- **Use `maxUnavailable: 1` in the budget of a quorum system.** Documented ("Specifying a Disruption Budget for your Application").
- **Set memory request equal to limit.** Documented as the workaround for page cache that is counted as used memory ("Node-pressure Eviction").
- **Set the out-of-service taint only after you have verified that the machine is off.** Documented ("Node Shutdowns").
- **Configure graceful node shutdown on nodes with databases.** Rule of thumb: it turns an announced shutdown from a stuck pod into a normal move. To test it, shut a test node down with and without it, and compare how long the pod is missing.
- **Write a node-failure procedure with names in it.** Rule of thumb: who checks the power, with which access, at which hour. To test it, switch a node off without warning the team.
- **Prefer three members in three zones to two large ones.** Rule of thumb, from the quorum arithmetic. To test it, stop all members of one zone.
- **Alert on replication lag, failed log archiving, the age of the newest *restored* backup, and the free space of each volume.** Rule of thumb: these four announce most losses of data. To test them, cause each once.
- **Give the database its own nodes, or at least its own disk.** Rule of thumb for busy databases. To test it, run a disk benchmark in a neighbour pod and watch the commit latency.
- **Let one tool own the pods.** Rule of thumb: do not scale, edit or delete objects below an operator. Change its resource. To test your habits, look for manual changes in the audit log.
- **Keep the backup outside of the reach of the cluster's credentials.** Rule of thumb: whoever can delete the namespace must not be able to delete the backup. To test it, try with the credentials of the backup job.
- **Update the operator, the database and Kubernetes on different days.** Rule of thumb: otherwise you do not know which one caused the problem.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pod `Terminating` for hours, node `NotReady` | The node is dead, and nobody can confirm the stop | Confirm that it is off, then the taint or the deletion of the Node |
| The replacement waits with `Volume is already used by pod(s)` | The old Pod object still exists and counts as running | The same |
| The replacement is `Pending` after a node loss, `node(s) didn't match PersistentVolume's node affinity` | Local volume, or a volume in another zone | Wait for the node, or give up the copy: delete the claim, then the pod |
| A member is `Pending` during a drain | Hard anti-affinity without a spare node in the zone | Add a node, then drain |
| A lost member is not recreated although its node is fine | `OrderedReady`, and a lower number is stuck | Repair the lower one. Use `Parallel` in the next version of the set. |
| All members `READY`, but no queries work | Readiness does not check what you think, or no quorum exists | Use the database's own status command |
| The database restarts again and again after a crash | The startup or liveness probe is shorter than the log replay | Longer startup budget |
| Two histories after a network failure | Split-brain: a forced deletion, or no isolation of the old primary | Stop one side at once. Keep both volumes. Compare by hand. |
| A failover happened, and the newest orders are missing | Asynchronous replication | Accept it, or use synchronous replication with three members |
| All writes hang, reads work | Synchronous replication without a reachable replica | Repair the replica, or relax the rule consciously |
| Commits become slow at certain hours | Another pod uses the same disk, or a burst credit is empty | Compare I/O pressure of all pods on the node. Separate the disks. |
| Slow since the move into the cluster, no errors | Memory limit too small for the page cache | Raise the limit, watch `workingset_refault_file` |
| `OOMKilled` with exit code 137 at peak load | Connections times memory per connection is above the limit | Pooler, limit on connections, higher limit |
| A restored database reports corruption | Copy of live files, or data and log from different moments | Use another backup. Then correct the method. |
| The Velero backup is `Completed`, but the volumes cannot be restored in the new account | Only the snapshot objects were uploaded | Data movement (`--snapshot-move-data`) |
| `kubectl drain` never ends on a node with a single-instance database | A budget that allows nothing, often created by the operator on purpose | Plan the outage, then switch the budget off in the operator's resource |

## Debugging

### The order of the questions

```mermaid
flowchart TD
  A{"Does the database accept writes?"} -- "yes, slowly" --> P["Performance: flush, neighbours, cache, limit"]
  A -- "no" --> B{"Is there a primary or a quorum?"}
  B -- "yes" --> C["Path of the clients: Service, endpoints, role labels, pooler"]
  B -- "no" --> D{"Are enough members running?"}
  D -- "yes" --> E["Database or operator: its log, its Lease, the lag of the members"]
  D -- "no" --> F{"What blocks the pod?"}
  F -- "Terminating" --> G["Dead node"]
  F -- "Pending" --> H["Placement: volume affinity, anti-affinity, resources"]
  F -- "ContainerCreating" --> I["Volume: attach and mount"]
  F -- "Restarting" --> J["Log replay against probe, or OOM"]
```

Ask the database first. Its own status command knows more than any Kubernetes object. Then these commands, all read-only:

```bash
kubectl -n shop get pods -l app=orders-db -o wide
kubectl -n shop get pvc -l app=orders-db
kubectl -n shop get pdb
kubectl -n shop get lease
kubectl get nodes -o custom-columns='NAME:.metadata.name,TAINTS:.spec.taints[*].key'
kubectl get volumeattachments -o custom-columns='PV:.spec.source.persistentVolumeName,NODE:.spec.nodeName,ATTACHED:.status.attached,DELETING:.metadata.deletionTimestamp'
kubectl -n shop get events --sort-by=.lastTimestamp
```

> [!danger] Three commands to avoid in the first ten minutes
> `kubectl delete pod --force`, `kubectl delete pvc`, and the removal of a finalizer. Each of them destroys either a protection or the evidence. First find out which member has the newest data, and make sure that this volume is kept.

### Is it the disk?

The kernel measures how long tasks wait for a resource. This is called **pressure stall information** (PSI). The kubelet exposes it per container (feature `KubeletPSI`, stable since v1.36):

| Metric | Meaning |
|---|---|
| `container_pressure_io_waiting_seconds_total` | Time in which at least one task waited for I/O |
| `container_pressure_io_stalled_seconds_total` | Time in which *all* active tasks waited for I/O |
| `container_pressure_memory_waiting_seconds_total` | The same for memory: a sign that the kernel is busy reclaiming cache |
| `kubelet_volume_stats_available_bytes` | Free space of a claim, if the driver reports it |

Compare the database with its neighbours on the same node. If the I/O pressure of all of them rises together, the disk is shared and full of work. If only the database shows memory *and* I/O pressure, its cache is too small.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Forced detach after 6 minutes | "Node Shutdowns": volumes are force detached when a pod deletion has not succeeded for 6 minutes and the node is unhealthy | The timer starts when no pod wants the volume on the node any more. A terminating pod whose last status shows running containers still wants it (`IsPodTerminated` in `pkg/volume/util/util.go`, `reconciler.go`). | No automatic failover of a single replica after a power loss. Plan an action. |
| Zone check for volumes | "Running in multiple zones": the scheduler uses its `NoVolumeZoneConflict` predicate | The plugin is called `VolumeZone` and checks zone *labels* on the volume. A zonal CSI volume normally carries a node affinity, which the plugin `VolumeBinding` checks (`pkg/scheduler/framework/plugins`). | Search the events for `didn't match PersistentVolume's node affinity`, and read `spec.nodeAffinity` of the PersistentVolume |

## Checklist

- [ ] For each volume, it is written down what happens if it is lost.
- [ ] The two numbers, recovery time and data loss window, are agreed with the owner of the data.
- [ ] The storage class has `Retain`, late binding and expansion, and its flush latency was measured from a pod.
- [ ] Members are on different nodes by a hard rule and in different zones, and a spare node exists in each zone that needs one.
- [ ] I know which physical storage holds which member.
- [ ] The access mode is `ReadWriteOncePod`.
- [ ] I can say what stops an old primary, and I have seen it happen in a test.
- [ ] Synchronous or asynchronous replication is a decision and not a default.
- [ ] Readiness means "in sync". The startup budget is longer than the longest log replay.
- [ ] The budget is `maxUnavailable: 1`, and the policy for unready pods is deliberate.
- [ ] Memory request equals limit, and the database is configured for this limit.
- [ ] Backups are outside the cluster and its credentials, include the log, and were restored in the last month.
- [ ] The operator supports the Kubernetes version that I want to install next.
- [ ] The procedure for a dead node has been rehearsed.

## Try it yourself

These need a throwaway cluster with at least four nodes and a CSI driver, which you can afford to break.

1. **Two ways to fail over.** Goal: see the difference between a moving volume and a moving role. Run a single-replica database on a network volume and a three-member database with an operator. Switch off the node of each primary without a shutdown. Observe when writes work again, and what is still missing one hour later.
2. **Announced or not.** Goal: measure what graceful node shutdown is worth. Shut down a node with a StatefulSet pod in an orderly way, once with the kubelet's periods at 0 and once with them set. Observe the pod's phase, the moment of the replacement, and the VolumeAttachment.
3. **Find the limit of the disk.** Goal: connect flush latency with commits. Measure the flush latency from a pod, predict the commits per second of one client, then measure them. Repeat it while another pod on the same node writes to the same disk.
4. **Restore under time pressure.** Goal: know your recovery time. Delete a table in a test database, then restore the state of one minute before into a new cluster, with only your written procedure. Observe how long each step takes, and what was missing in the procedure.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- StatefulSets: `/docs/concepts/workloads/controllers/statefulset/`
- Force Delete StatefulSet Pods: `/docs/tasks/run-application/force-delete-stateful-set-pod/`
- Node Shutdowns, graceful, non-graceful and forced detach: `/docs/concepts/cluster-administration/node-shutdown/`
- Specifying a Disruption Budget for your Application: `/docs/tasks/run-application/configure-pdb/`
- EvictionRequest API: `/docs/concepts/scheduling-eviction/evictionrequest-api/`
- Node-pressure Eviction, known issues: `/docs/concepts/scheduling-eviction/node-pressure-eviction/`
- Pod Topology Spread Constraints: `/docs/concepts/scheduling-eviction/topology-spread-constraints/`
- Running in multiple zones: `/docs/setup/best-practices/multiple-zones/`
- Persistent Volumes: `/docs/concepts/storage/persistent-volumes/`
- Volume Attributes Classes: `/docs/concepts/storage/volume-attributes-classes/`
- Understanding Pressure Stall Information (PSI) Metrics: `/docs/reference/instrumentation/understand-psi-metrics/`
- kube-controller-manager reference: `/docs/reference/command-line-tools-reference/kube-controller-manager/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`

Enhancement proposals: KEP-2268 Non graceful node shutdown, KEP-4563 EvictionRequest API, KEP-6058 CSI global mount reconstruction.

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `pkg/controller/nodelifecycle/config/v1alpha1/defaults.go`, `plugin/pkg/admission/defaulttolerationseconds/admission.go` (detection and toleration timers)
- `pkg/controller/podgc/gc_controller.go`, `pkg/controller/volume/attachdetach/reconciler/reconciler.go`, `pkg/volume/util/util.go` (removal of pods, forced detach)
- `staging/src/k8s.io/cloud-provider/controllers/nodelifecycle/node_lifecycle_controller.go` (deleted and stopped machines)
- `pkg/controller/statefulset/stateful_set_control.go`, `pkg/registry/core/pod/strategy.go`, `pkg/kubelet/nodeshutdown/nodeshutdown_manager.go` (clean shutdown, blocked order)
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go` (Lease renewal), `pkg/kubelet/cm/container_manager_linux.go` (kernel settings)
- `pkg/scheduler/framework/plugins/volumezone/`, `pkg/scheduler/framework/plugins/volumebinding/`

Operators:

- The GitHub repository `cloudnative-pg/cloudnative-pg` at tag v1.31.0, `docs/src/`: `failover.md`, `instance_manager.md`, `storage.md`, `scheduling.md`, `architecture.md`, `backup.md`, `wal_archiving.md`, `appendixes/backup_volumesnapshot.md`, `kubernetes_upgrade.md`, `rolling_update.md`, `resource_management.md`, `replication.md`, `controller.md`, `supported_releases.md`, and `config/crd/bases/postgresql.cnpg.io_clusters.yaml`
- The GitHub repository `percona/k8spxc-docs`, state of 2026-12-24 (documentation of the operator v1.20.0), `docs/`: `architecture-responsibilities.md`, `architecture-probes.md`, `architecture-workflows.md`, `failover-in-cluster.md`, `scaling.md`, `backups-pitr.md`, `update.md`, `options.md`, `ReleaseNotes/Kubernetes-Operator-for-PXC-RN1.20.0.md`
- The GitHub repository `strimzi/strimzi-kafka-operator` at tag 1.4.0, `documentation/`: storage considerations, pod management, Drain Cleaner, MirrorMaker 2 overview, `shared/attributes.adoc`

Backup:

- The GitHub repository `velero-io/velero` at tag v1.19.0, `site/content/docs/v1.19/`: `how-velero-works.md`, `csi.md`, `csi-snapshot-data-movement.md`, `file-system-backup.md`, `backup-hooks.md`, `restore-hooks.md`, `volume-group-snapshots.md`, `volume-data-inplace-restore.md`; `pkg/backup/actions/csi/pvc_action.go`, `pkg/backup/backup.go`, `pkg/util/csi/volume_snapshot.go`, `config/crd/v1/bases/velero.io_schedules.yaml`

Databases and kernel (read 2026-12-28):

- PostgreSQL documentation, current version: "File System Level Backup", "Continuous Archiving and Point-in-Time Recovery", "WAL Configuration", "Error Handling" (`data_sync_retry`), "Resource Consumption", "Managing Kernel Resources", "Creating a Database Cluster" (NFS), on postgresql.org
- etcd documentation v3.7: "Hardware recommendations", "Frequently Asked Questions", "Runtime reconfiguration", on etcd.io
- Apache Kafka documentation, "Hardware and OS": the GitHub repository `apache/kafka`, branch `trunk`, `docs/operations/hardware-and-os.md`
- Linux kernel documentation v6.12, "Control Group v2": `Documentation/admin-guide/cgroup-v2.rst`

The decision tables, the "three doors", the evaluation checklist and all worked examples are my own summaries and calculations.

## Self-check questions

1. A single-replica database runs on a network volume. Its node loses power. Why does it not start elsewhere after 6 minutes, and what exactly has to happen first?
2. Two teams answer the same power loss. One *stops* the cloud machine, the other *terminates* it. Why does only one of them get the database back?
3. Three members run on three nodes with local volumes. One node dies for good. The pod is force deleted correctly, and still nothing runs. What is missing, and what must you check before you do it?
4. An operator uses a Lease to choose the primary. Why is this not enough against split-brain, and what is the second half?
5. You have two zones and add two more members to a three-member quorum system. Does it now survive the loss of a zone?
6. A Velero backup with CSI snapshots completed. The whole storage account is deleted. What can you restore, and what would have helped?
7. A database is ten times slower in the cluster than on the old virtual machine. CPU is low, and nothing is killed. Name two causes and one measurement for each.
8. Why should a rolling node replacement with local volumes not be controlled by pod readiness alone if the probe only checks the port?

> [!success]- Answers
> 1. The Pod object stays, because only the kubelet of the dead node could confirm the stop. As long as its last status says "running", the volume counts as wanted, and the 6-minute timer does not start. Somebody must verify that the machine is off and then set the out-of-service taint or delete the Node object.
> 2. For a stopped machine, the cloud controller only adds a `NoSchedule` taint. For a machine that no longer exists, it deletes the Node object. Then the garbage collector removes the pods, and the volume is detached.
> 3. The claim still points to a volume that only the dead node can offer. You must delete the claim and then the pod. First check that the other members are healthy and have all data, and whether your software demands that the old member is removed before a new one joins with an empty disk.
> 4. The Lease holds back the new primary. It does not stop an old one that is cut off and still running. The old one must stop itself before the Lease can be taken over, or it must be fenced, or its writes must need a majority.
> 5. No. With five members in two zones, one zone holds at least three. If that zone fails, two of five are left, and the majority is three. You need a third zone.
> 6. The Kubernetes objects, including the snapshot objects, but no data. Moving the snapshot data to a backup location outside of the account would have helped.
> 7. A higher flush latency of the disk: measure with `fio` or `pg_test_fsync` from a pod. A page cache that is too small because of the memory limit: watch `workingset_refault_file` and the I/O pressure. A neighbour on the same disk is a third cause.
> 8. The port opens long before the data is copied. The automation would take the next node while a member is still incomplete, and the quorum or the last complete copy can be lost.

**Next:** [[Kubernetes/05 Scheduling and Capacity/_landing]]
