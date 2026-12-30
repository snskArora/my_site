#kubernetes #operations

# Backup, Restore and Disaster Recovery

> [!abstract] What you will learn
> - Which state a cluster has, where each part lives, who owns it, and which backup protects it.
> - How to take an etcd snapshot that can be used, what it contains, and which checks prove less than they seem to.
> - What `etcdutl snapshot restore` rewrites in the data, and why Kubernetes needs the options `--bump-revision` and `--mark-compacted`.
> - The restore, step by step and with the reason for each step: one control plane node, three members, new machines, and a lost quorum.
> - What happens to pods, volumes, tokens, nodes and load balancers when the API goes back in time, and what to do about each.
> - How Velero works, what it silently leaves out, and when to use it instead of an etcd snapshot or a new deployment from Git.
> - How to calculate how much you can lose and how long a recovery takes, and how to test both.

## Summary

A Kubernetes cluster keeps its desired state in one database, etcd. That makes backup look simple: copy the database. It is not enough, for two reasons. Much of what a cluster needs is **not** in etcd: volume data, private keys, encryption keys, images, cloud resources. And etcd cannot be put back alone without consequences, because everything *around* it has moved on since the copy was made.

There are three ways back, and most teams need more than one:

| Way | Restores | Best for |
|---|---|---|
| **etcd snapshot** | The whole API, exactly as it was, with the same object identities | The same cluster, when its database is lost or damaged |
| **Velero** (object and volume backup through the API) | Selected objects as *new* objects, and volume data | One namespace, one application, a move to another cluster |
| **Git** (deploy again) | Everything that was declared there | A new cluster for stateless workloads, and the base for all others |

Six facts explain most of this file:

1. **A snapshot is the state of one member at one moment.** It contains no volume data, and none of the key files of the control plane.
2. **A snapshot needs the keys of its own time**: the service account key, the cluster certificate authority (CA) and, if Secrets are encrypted, the encryption keys.
3. **A restore creates a new etcd cluster** that starts with old data. Members of the old one must never join it.
4. **Going back in time confuses clients that remember the future.** A watch from a version that does not exist yet is not an error. It is silent. The revision bump and restarts solve this.
5. **The world outside did not go back.** Containers run that the API does not know, and the API lists volumes that no longer exist. The first minutes after a restore can delete things. Plan them.
6. **A backup that was never restored is an assumption.**

This file describes Kubernetes v1.38.0, etcd v3.7.3 (the version that kubeadm v1.38 installs) and Velero v1.19.0. "Derived" marks conclusions that I drew from the source code. Nothing here was run on a cluster.

Three terms are used throughout. The **recovery point objective** (RPO) is how much recent change you accept to lose, measured in time. The **recovery time objective** (RTO) is how long the recovery may take. **Disaster recovery** (DR) is the plan for losing a whole cluster or site, not one machine.

> [!warning] Replication is not backup
> Three etcd members protect against a lost machine. They do not protect against `kubectl delete namespace shop`. The deletion is replicated to all three within milliseconds. High availability is in [[05 - High Availability Control Planes]]; this file is about what it cannot repair.

## An inventory of state

Before choosing a tool, list what would have to come back. The owner column matters most: a thing without an owner has no backup.

| State | Where it lives | Usual owner | Protected by | If it is lost |
|---|---|---|---|---|
| All API objects, custom resources included | etcd | Cluster operator | etcd snapshots; partly Git and Velero | The cluster forgets everything. Running pods continue at first |
| Data in PersistentVolumes (PVs) | Storage system | Application team | The database's own backup, or volume backups copied elsewhere | Gone. No etcd snapshot helps |
| Cluster CA, etcd CA and front-proxy CA | Files on control plane nodes, for kubeadm in `/etc/kubernetes/pki` | Cluster operator | Encrypted copy, offline | New CAs. Every node and every client certificate must be replaced |
| Service account key pair (`sa.key`, `sa.pub`) | The same directory | Cluster operator | The same copy | All service account tokens become invalid |
| Encryption configuration, or the key in a key management service (KMS) | A file on each control plane node, or an outside service | Security team | A copy apart from the etcd snapshots. For a KMS, its own protection against deletion | Encrypted objects are unreadable, in etcd and in all snapshots |
| Control plane configuration: flags, patches, audit and admission files | Node files, partly the ConfigMap `kubeadm-config` | Cluster operator | Git or the tool that builds the machines | Rebuilt by guessing |
| Manifests and charts | Git | Application and platform teams | A mirror of the repository | Desired state exists only in etcd |
| Container images | Registry | Platform team | Replication, retention rules | Pods start only where the image is still on the node |
| Load balancers, disks, DNS records, machines | Cloud account | Created by controllers, owned by nobody | Not backed up. Created again, or adopted | Orphans that cost money, or addresses that change |
| Secrets from outside: passwords, API keys | Secret store, or only in etcd | Application team | The secret store's backup | Rotate everything |
| Databases and queues outside the cluster | Outside | Their team | Their backup | A restored cluster meets newer data |

The mechanisms behind the rows are explained elsewhere: [[03 - Cluster PKI and Certificates]] for the keys, [[08 - Secrets Management and Encryption at Rest]] for encryption, [[06 - Running Stateful Workloads]] for application data, [[04 - Volume Snapshots, Clones and Data Sources]] for volumes.

Two rows are often missing in real plans. First, **the recovery tools themselves**: the credentials for the backup bucket, the KMS login, the access to Git. If they are stored only as Secrets in the cluster, they are lost together with it. Second, **the things that controllers created**. No backup lists them, and after a restore they are the main source of surprises.

```mermaid
flowchart LR
  subgraph IN["In an etcd snapshot"]
    A["All API objects"]
    B["Secrets, as stored"]
    C["PV and PVC objects"]
  end
  subgraph OUT["Not in it"]
    D["Volume data"]
    E["CA keys, sa.key"]
    F["Encryption keys"]
    G["Images"]
    H["Load balancers, disks, DNS"]
  end
  B -. "readable only with" .-> F
  C -. "names of" .-> D
  A -. "tokens valid only with" .-> E
  A -. "references to" .-> G
  A -. "describes" .-> H
```

## Taking an etcd snapshot

### What the command does

`etcdctl snapshot save <file>` connects to one member and streams its database. The steps, from `server/etcdserver/api/v3rpc/maintenance.go` and `client/v3/snapshot/v3_snapshot.go` at v3.7.3:

1. The client refuses more than one endpoint: `snapshot must be requested to one selected node, not multiple`. The result is the state of exactly that member.
2. The member commits its pending batch to its database file (bbolt), and opens a read transaction. From here on, the view does not change, although writes continue.
3. It sends the whole file, and at the end a SHA-256 checksum of all bytes.
4. The client writes to `<file>.part`, checks that the length fits a file with a checksum, flushes it to disk, and renames it. A file with the final name is therefore complete.

```bash
# on a kubeadm control plane node; the paths are kubeadm's
etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/healthcheck-client.crt \
  --key=/etc/kubernetes/pki/etcd/healthcheck-client.key \
  snapshot save /var/backups/etcd-snapshot.db
```

There is no time limit unless you set `--command-timeout`. A backup job should set one, or a hanging transfer blocks all later ones.

### Consistency, and which member to ask

The snapshot is consistent in itself: it contains all changes up to one etcd revision, and none after it. No object is half written. But the request does not ask the leader or the quorum first (derived: the handler reads the local backend only). Two things follow:

- **A member that lags, or that is cut off from the others, returns an old state without an error.** Compare the members before you choose. `etcdctl endpoint status --cluster -w table` shows the applied index of each.
- **It also works when the quorum is lost.** That is useful in an emergency, and it is used below.

*Rule of thumb:* take the snapshot from a healthy follower and not from the leader, because the stream reads the whole file from the disk that the leader needs for its writes. To test whether it matters for you, watch `etcd_disk_backend_commit_duration_seconds` on that member during a snapshot. With kubeadm's stacked layout, a simple alternative is a job on every control plane node, at different times. This also removes the single point of failure of the backup itself.

The open read transaction has one side effect: while it lives, etcd cannot reuse the pages that were freed since, so the file can grow under a heavy write load ([[01 - etcd Internals - Raft, MVCC and bbolt]]). A slow upload that is connected directly to the stream makes this longer. Save to a local disk first, then upload.

### Integrity: three checks that differ

| Check | What it proves | What it does not prove |
|---|---|---|
| `etcdctl snapshot save` ended with success | The transfer was complete, and the length is right | It does not compare the checksum |
| `etcdutl snapshot status <file> -w table` | The bbolt structure is sound. It prints a hash, the revision, the number of keys and the size | The hash is a CRC32 that it calculates now. It does not compare the SHA-256 at the end of the file (derived from `Status` in `etcdutl/snapshot/v3_snapshot.go`) |
| `etcdutl snapshot restore` into an empty scratch directory | The SHA-256 matches, and a data directory can be built | That Kubernetes works with it |

So **a trial restore is the real integrity check**, and it needs no cluster: it only writes files. Run it on every snapshot, or on one per day, on a machine that is not a cluster member. The revision from `status` is worth recording with each file. It must rise from one snapshot to the next. If it does not, you are asking a member that is cut off.

`etcdctl snapshot status` and `etcdctl snapshot restore` no longer exist in v3.7. Both are in `etcdutl`, the tool that works on files.

### Other ways to copy the database

- **Copy the file `member/snap/db`** of a member that is stopped. The Kubernetes documentation allows this. The etcd documentation adds that data can be missing which is only in the write-ahead log (WAL). The copy has no checksum, so a restore needs `--skip-hash-check`.
- **A snapshot of the disk** below etcd, where the storage supports it. The Kubernetes documentation names this too. It contains the WAL if that is on the same volume. It also contains the member's identity, so treat it as a copy of one member, not as a neutral backup.
- **kubeadm's own copy.** `kubeadm upgrade` copies the member's data to `/etc/kubernetes/tmp/kubeadm-backup-etcd-<date>-<time>` before it upgrades etcd. It is a safety net for that upgrade, on the same disk. It is not a backup.

### What belongs beside the snapshot, and what must not

> [!danger] A snapshot without its keys can be worthless, and a snapshot with its keys is the whole cluster
> The file contains every object, and every Secret as it was stored. Without encryption at rest, that is plain base64. The Kubernetes documentation says to encrypt snapshot files. With encryption at rest, the values are unreadable without the keys **that were in use when the snapshot was taken**. Store both, and store them apart: different location, different credentials.

Keep a small record with every snapshot. It answers the questions that nobody can answer during an outage:

| Record | Why |
|---|---|
| Time, member, revision, size, SHA-256 of the file | Find the right file, detect a stale source, set the revision bump |
| etcd version | The documentation supports a restore with the same minor version; another patch version is fine |
| Kubernetes version | Objects are stored in versions that this API server understands |
| Name of the encryption key or KMS key in use | Old snapshots need old keys. Keep a key as long as a snapshot needs it |
| Fingerprint of the cluster CA and of `sa.pub` | Shows whether existing nodes and tokens will be accepted |

### How often

If a snapshot starts every *I* minutes and is safe in its remote location after *D* minutes, then the worst loss is **I + D**. The reason: just before a new copy is complete, the newest usable one is one interval plus one transfer old.

**Documented:** the Kubernetes documentation asks for periodic backups and gives no number. *Rule of thumb:* every 30 to 60 minutes, and one before every upgrade or etcd member change. The database is small, usually below a few GiB, so frequency is cheap. To choose your number, ask what changes in the API without being in Git: PersistentVolumeClaims, Secrets made by controllers, objects that users create by hand. That is what the interval puts at risk.

## What a restore rewrites

`etcdutl snapshot restore` does not start anything and does not talk to anyone. It reads one file and writes a new data directory. The steps (`Restore` in `etcdutl/snapshot/v3_snapshot.go`):

1. Check that the member's own name and peer address appear in `--initial-cluster`, and that the target directory is missing or empty.
2. Copy the database, cut off the checksum, and compare it.
3. **Delete the old membership** from the database: all members, and the list of removed members.
4. If asked, raise the revision and mark it as compacted.
5. **Write the new membership** from `--initial-cluster`, and create a new WAL with a new member ID and cluster ID. The Raft log starts again at term 1.
6. Set the consistent index, which tells etcd how much of the log is already in the database, to match the new log.

All keys and values are kept, with their old revisions. Only the identity and, on request, the revision counter change.

| Option | Meaning | Common mistake |
|---|---|---|
| `--data-dir` | The new directory | Pointing it at the old data. It refuses: `data-dir "..." not empty or could not be read` |
| `--name` | This member's name | Not equal to an entry in `--initial-cluster` |
| `--initial-advertise-peer-urls` | This member's peer address | Leaving the default `http://localhost:2380` |
| `--initial-cluster` | All members of the new cluster | Different lists on different machines |
| `--initial-cluster-token` | A name for the new cluster, default `etcd-cluster` | Leaving the default, see below |
| `--bump-revision`, `--mark-compacted` | Raise the revision, and declare everything before it as compacted. Only allowed together | Leaving them out for Kubernetes |
| `--skip-hash-check` | Accept a file without a checksum | Using it for a file that *has* one, to silence an error |

### Why a new cluster token

The etcd documentation says that the member "loses its former identity", so that it cannot join the old cluster by accident. The code shows the limit of this. A member ID is a hash of the peer addresses and the token. The cluster ID is a hash of the member IDs (`computeMemberID` and `genID` in `server/etcdserver/api/membership/`). **The same addresses with the same token give the same IDs again.** For a restored single member with an unchanged address and the default token, the cluster ID equals the one from its first start.

So give each restore its own token, for example `restore-2026-12-28`. Then an old member that somebody starts by mistake has another cluster ID, and the new members reject it. The token is used only at this moment. Afterwards the IDs are in the WAL, and etcd ignores its `--initial-*` flags (derived from `server/etcdserver/bootstrap.go`). The etcd manifest does not need to change for it.

### Why Kubernetes needs the revision bump

This is the least known part of a restore, and the one with the quietest failure.

Every etcd write raises one counter, the revision. Kubernetes shows it as `resourceVersion`. Controllers, kubelets and other clients list objects once, remember the version N, and then **watch**: "send me everything after N" ([[03 - Storage, Resource Versions and the Watch Cache]]). They rely on the counter never going back.

A plain restore breaks this. Assume the snapshot is from revision 40,000,000 and the cluster had reached 40,720,000. After the restore, a kubelet that never stopped asks for a watch from 40,719,950.

```mermaid
sequenceDiagram
  participant C as "Client that remembers 40,719,950"
  participant A as "API server after the restore"
  Note over A: "Without bump: current revision 40,000,000"
  C->>A: "watch from 40,719,950"
  A-->>C: "200 OK, stream open, no events"
  Note over C: "Works with its old cache"
  Note over A: "With bump of 1,000,000,000: current revision 1,040,000,000"
  C->>A: "watch from 40,719,950"
  A-->>C: "ERROR event, code 410, too old resource version"
  C->>A: "list again"
  A-->>C: "Complete current state"
```

The details, derived from v1.38.0:

- **A version from the future is not refused on a watch.** The watch cache only checks whether N is too *old* (`checkResourceVersionLocked` in `cacher/watch_cache_history.go`). Then it delivers only events with a version above N (`processEvent` in `cacher/cache_watcher.go`). There are none until the counter has caught up.
- **A list with a future version is refused**, after a wait of 3 seconds, with `Too large resource version`. client-go then lists again without a version and is healthy.
- **Which of the two happens is chance.** After a watch breaks, client-go's reflector (the part that lists and watches) tries again with the same version if the error was "connection refused". That is the typical error of a stopped API server. It takes the silent path. After most other errors it starts from the beginning, which leads to the list, and it recovers (`isWatchErrorRetriable` and `watch` in `client-go/tools/cache/reflector.go`).
- **Silence does not heal by itself.** Such a watch ends after 5 to 10 minutes, and the client repeats it with the same version. When the counter has finally passed N, events flow again. But the client never learns what differed in between, because it never listed again.

The bump repairs this at its root. `--bump-revision` writes one empty record at *old revision + bump*. `--mark-compacted` tells etcd that everything up to that revision is compacted, which means that its history is gone. Now every version that any client can remember lies *before* the start of the available history. Every watch gets the 410 answer that all clients must handle anyway, and lists again. The etcd documentation "highly" recommends this for Kubernetes.

It protects a second thing. Kubernetes detects conflicting updates by comparing `resourceVersion`. Without a bump, the counter passes through numbers that were already given to other contents before the disaster. A client with an old copy could then find a matching number and overwrite a newer object. With the bump, no number is ever used twice.

**How large?** Larger than the number of writes since the snapshot, with a wide margin. The documentation's example is 1,000,000,000, which covers a week at up to about 1,650 writes per second (1,000,000,000 / 604,800 s). The counter is a 64-bit number, so a billion per restore is no problem. All members must use the same value.

> [!warning] The Kubernetes page does not mention the bump
> The page "Operating etcd clusters for Kubernetes" describes a restore without it. It tells you to stop all API servers first, and recommends restarting the scheduler, the controller manager and the kubelets. Do both: the bump for the clients that you forget, and the restarts for state that components hold outside a watch.

### Why all API servers must be stopped

The Kubernetes documentation says not to restore etcd while any API server runs. The reason is its cache. An API server answers most reads and all watches from memory. If it survives the restore, it holds objects from the lost future. Without a bump, it even considers itself fresh: its cache is at 40,720,000, etcd says 40,000,000, so nothing seems to be missing (derived from `waitUntilFresh` in `cacher/watch_cache_freshness.go`). Its clients then act on objects that no longer exist.

## Restore procedures

Before any of these, ask whether you need a restore at all:

| Situation | Restore? |
|---|---|
| One of three members is lost | No. Replace the member ([[05 - High Availability Control Planes]]) |
| Two of three are down but their disks exist | No. Start them. etcd continues where it was |
| One namespace was deleted | Rarely. An etcd restore takes the *whole* cluster back. Prefer Git, Velero, or read the objects from a snapshot that you started in isolation |
| Two of three disks are gone | Yes, but first look at the survivor. It is newer than any backup |
| All members lost, or data corrupted on all | Yes |
| The whole site is lost | Yes on new machines, or a new cluster from Git and Velero |

**Reading from an isolated copy** deserves more use. Restore the snapshot into a scratch directory on a separate machine, start one etcd and one API server there with the right encryption configuration, no controllers and no kubelets, and export the few objects you need. The production cluster is not touched. The copy contains all Secrets, so protect the machine like a control plane node.

### Single control plane node

The layout is kubeadm's: etcd and the API server are static pods, started by the kubelet from files in `/etc/kubernetes/manifests`. Moving a file out of that directory stops the pod.

| Step | What it does | Why here |
|---|---|---|
| 1. Copy the current data directory and `/etc/kubernetes` away | Keeps a way back | The old data may turn out to be better than the snapshot |
| 2. Move the manifests of the scheduler and controller manager away | They stop acting | They must not work on old and new state in one breath |
| 3. Move the API server's manifest away. Wait until the container is gone | No cache survives, no writes arrive | The kubelet looks at the directory every 20 s, and the stop takes time too. Check with `crictl ps` |
| 4. Move etcd's manifest away, wait, then rename `/var/lib/etcd` | Frees the directory | The restore refuses a directory with content |
| 5. `etcdutl snapshot restore` | Writes the new data directory | See below |
| 6. Put etcd's manifest back. Check the health and the revision | etcd serves the old data under a new identity | Find etcd problems before the API server adds its own |
| 7. Check that the encryption configuration matches the snapshot, and that the KMS answers | The API server will be able to read Secrets | Without the KMS it does not become ready, and controllers fail in confusing ways |
| 8. Put the API server's manifest back. Wait for `/readyz` | The API is back, at the old state | |
| 9. **Look before anything acts.** Compare nodes, volumes and CronJobs with reality | Your chance to correct objects | The controllers are still stopped |
| 10. Put the controller manager and the scheduler back | Reconciling starts | |
| 11. Restart the kubelets, then the other long-running clients | Nobody keeps an old cache | See "What to restart" |

```bash
# step 5: one member. Name and address must be those in etcd.yaml
etcdutl snapshot restore /var/backups/etcd-snapshot.db \
  --data-dir /var/lib/etcd \
  --name cp-1 \
  --initial-cluster cp-1=https://192.0.2.11:2380 \
  --initial-advertise-peer-urls https://192.0.2.11:2380 \
  --initial-cluster-token restore-2026-12-28 \
  --bump-revision 1000000000 --mark-compacted
```

`etcdutl` works on files, so it must be on the machine. It is part of the etcd release. Use the minor version of the etcd that wrote the snapshot and will read the directory.

If you restore into another directory instead, change the `hostPath` of the volume `etcd-data` in the etcd manifest. On a kubeadm cluster, also change `etcd.local.dataDir` in the ConfigMap `kubeadm-config`. Otherwise, as the documentation warns, the next `kubeadm upgrade` writes a manifest for the old directory, and the cluster starts with old data again.

> [!warning] Step 9 has a gap: the kubelets
> While the controllers are stopped, nothing is created or evicted. But the kubelets of all nodes connect as soon as an API server answers, and they act at once: they kill pods that the API does not know. If you need time to look, block port 6443 for everything except your own address before step 8. The load balancer alone is not enough, because pods and the node's own kubelet use other paths ([[05 - High Availability Control Planes]]).

### Three members

The logic is the same, and three rules are added:

1. **Everything stops before anything starts.** All API servers first, then all etcd members. One old API server or one old member that still runs can mix the two worlds.
2. **All members are built from the same snapshot file**, with the same `--initial-cluster`, token and bump. Only `--name`, the peer address and the machine differ. Copy one file to all machines and compare its SHA-256. The restore gives each member the same Raft history of a few membership entries, so Raft would not notice different contents. kubeadm turns on etcd's check for corruption at start, which compares hashes with the other members and makes a member with different data fail. Do not rely on it as your only check: members that are not reachable yet are skipped.
3. **Start all members together, then check, then start the API servers.** One member alone has no quorum and serves nothing. That is normal.

```bash
# on cp-2; cp-1 and cp-3 differ only in --name and the peer URL
etcdutl snapshot restore /var/backups/etcd-snapshot.db \
  --data-dir /var/lib/etcd \
  --name cp-2 \
  --initial-cluster cp-1=https://192.0.2.11:2380,cp-2=https://192.0.2.12:2380,cp-3=https://192.0.2.13:2380 \
  --initial-advertise-peer-urls https://192.0.2.12:2380 \
  --initial-cluster-token restore-2026-12-28 \
  --bump-revision 1000000000 --mark-compacted
```

**Two ways to three members:**

| | Restore all three | Restore one, then join two |
|---|---|---|
| Steps by hand | The same on three machines | One restore, then the normal join |
| Redundancy | At once | Only after both joins |
| Risk | Different files or flags | A longer time with a single copy |
| Fits | The machines still exist, with their certificates and manifests | The other machines are lost or doubtful, and will be rebuilt anyway |

In the second way, the restored member knows only itself. The other machines must be cleaned first, and join as described in [[02 - Building a Cluster with kubeadm]].

### New machines

All control plane machines are gone. What decides the size of the job is not etcd but the keys:

| You have | Result |
|---|---|
| Snapshot, cluster CA, `sa.key`, encryption keys, the same API address | Existing worker nodes reconnect with their certificates. Tokens stay valid |
| The same, but another API address | The kubeconfig files of all workers must change. The API server's certificate needs the new name |
| Snapshot and encryption keys, but no CA | A new CA. Every worker must join again. All client certificates are new |
| Snapshot without `sa.key` | A new key pair. Every token is invalid until it is issued again. Pods with old tokens get errors until then |
| Snapshot without the encryption keys | Encrypted objects are lost. One unreadable Secret makes listing all Secrets fail |

The order for a kubeadm cluster:

1. Prepare the machines: runtime, kubelet, the *same* versions as before. A recovery is a bad moment for an upgrade.
2. Put the CAs, `sa.key` and `sa.pub` in `/etc/kubernetes/pki`. kubeadm keeps a CA that it finds, and creates the other certificates for the new names and addresses.
3. Put the encryption configuration, the audit policy and the patches in place. Test the path to the KMS.
4. Restore the snapshot into `/var/lib/etcd` with the **new** name and peer address.
5. Run `kubeadm init` with the configuration file that you kept. Its preflight check refuses a filled data directory. The check is called `DirAvailable--var-lib-etcd`, and it must be ignored on purpose (name derived from `cmd/kubeadm/app/preflight/checks.go`).
6. Delete the Node objects of the old control plane machines. They came back with the snapshot.
7. Point the stable name of the API to the new machines. Join the other control plane nodes, then check the workers.

> [!question] Verify against current documentation
> The kubeadm documentation does not describe `init` on a restored data directory. The steps follow from what kubeadm v1.38 does with existing files. Test this path before you depend on it.

The addresses of the old API servers disappear from the Service `kubernetes` by themselves. Each API server registers its address in etcd under `masterleases`, with a time to live of 15 seconds. The old entries are in the snapshot, but nobody renews them (`pkg/controlplane/reconcilers/lease.go`).

> [!danger] Never run the old and the restored cluster side by side
> A restored copy has the same object UIDs, the same cloud credentials and the same volume handles as the original. If both run, both sets of controllers manage the same load balancers, disks, DNS records and databases, and each "repairs" what the other did. Before you start the copy, make sure that the original is off, or cut the copy off from the cloud API and from the networks it could change. This applies to every restore test.

### Permanent loss of the quorum

Two of three members are gone for good, disks included. The survivor cannot elect a leader. It refuses writes, and removing the dead members is a write too. But its data is newer than your last backup, often by an hour. So do not reach for the backup first.

**What the survivor is missing.** A write is confirmed when a majority has it. The two lost members could confirm writes that the survivor had not received yet. If it was in step, this is a fraction of a second. If it was lagging, it is more. With two survivors out of five, take the one with the higher applied index in `etcdctl endpoint status`. Name the endpoints yourself, because `--cluster` first asks for the member list, and that needs a quorum.

There are three ways to use it:

| Way | What you get | Notes |
|---|---|---|
| **A. `etcdctl snapshot save` from the running survivor**, then a normal restore with a bump | All data that the survivor has applied | Works without a quorum (derived). The result is a clean new cluster with a checksum and a bump. *Preferred, my recommendation* |
| **B. Copy `member/snap/db`** from the stopped survivor, restore with `--skip-hash-check` | The database file, without changes that are only in the WAL | If the process does not start any more |
| **C. Start etcd once with `--force-new-cluster`** | The data, including confirmed entries from the WAL | Keeps the old cluster ID. No bump. See below |

`--force-new-cluster` turns the survivor into a cluster of one. etcd reads its WAL, throws away entries that it does not know to be confirmed, and adds entries that remove all other members (`bootstrapWALFromSnapshot` in `server/etcdserver/bootstrap.go`). The etcd documentation strongly discourages it, because it panics if members of the old cluster are still alive. The flag must be removed again after this one start. In v3.7.3 the start can panic if the database is ahead of the WAL, for example after a crash. v3.7.5 reports a clear error instead.

The order for way A: stop all API servers; save the snapshot from the survivor; stop the survivor and keep a copy of its data directory; then continue with the procedure for one node or for three members. Wipe the disks of the lost machines if they ever return.

## After a restore to an older state

This is the part that plans leave out. The API is back at time T0, the time of the snapshot. Nodes, storage and cloud are at T1, the present. Everything that changed in between now contradicts the API, and the controllers will resolve each contradiction in favour of the API. That is their job.

### What each contradiction leads to

The table is my summary, derived from v1.38.0. The paths are in Sources.

| What changed between T0 and T1 | State after the restore | What happens | What you should do |
|---|---|---|---|
| **Pod created** | Runs on a node, unknown to the API | A kubelet that kept running stops it with its normal grace period, once it has the new list. A kubelet that was restarted finds unknown containers and stops them after 1 second, without `preStop` hooks | Expect a wave of stops. For sensitive pods, drain connections first |
| **Pod deleted or replaced** | The API lists it as bound to its node, often still as `Running` and ready | The kubelet starts it again, with a new sandbox and IP address. Until its status is corrected, EndpointSlices can contain the old address | Wait for the status updates before you open traffic |
| **Pod unchanged** | Same UID on both sides | It keeps running without a restart | Nothing |
| **Node added** | The machine runs, there is no Node object | The kubelet does not register again until it restarts. Its pods are stopped | Restart the kubelet |
| **Node removed** | A Node object without a machine | It becomes `Unknown` after 40 to 60 s, and its pods are deleted after about 5 more minutes. A cloud controller deletes the Node sooner | Delete the Node object by hand |
| **PV and claim created** | The disk exists, both objects are gone | The disk is an orphan. **If a StatefulSet creates the claim again, it gets a new, empty disk** | Before the controllers start: create the PV object again by hand for the existing disk, reserved for the claim |
| **PV and claim deleted, policy `Delete`** | Both objects say `Bound`, the disk is gone | Pods hang in `ContainerCreating` with attach or mount errors | Restore the volume from its own backup, or delete the claim |
| **Volume expanded** | The API shows the old size | The filesystem is already larger | Request the size again |
| **Volume moved to another node** | Old VolumeAttachment objects | Attaching can wait for a detach from the old node | Compare VolumeAttachments with the storage system |
| **Secret changed** | The old value is back | Pods get old passwords and certificates at the next refresh or start | Write the current values again, first for databases and TLS |
| **Token, ServiceAccount or RoleBinding deleted on purpose** | **It is back** | A token that is not expired works again, if its ServiceAccount (and the Pod or Secret it is bound to) is back with the same UID | Repeat every revocation since T0. Treat it as a security task |
| **ServiceAccount created** | Gone | Its tokens are refused. Created again, it has a new UID, so old tokens stay invalid | Recreate the pods that use it |
| **Job finished** | It is unfinished | **It runs again** | Decide before the controllers start: suspend or delete it |
| **CronJob ran** | `status.lastScheduleTime` is old | The controller sees missed times and starts the latest one, unless `startingDeadlineSeconds` has passed | Suspend CronJobs with effects outside the cluster. **Resuming starts the missed run as well**, so set a short `startingDeadlineSeconds` first |
| **Leader election Lease renewed** | Old holder, old time | Candidates wait for one full lease duration, 15 s by default, by their own clock, then one takes over | Nothing |
| **Service of type `LoadBalancer` created** | The Service is gone | The cloud load balancer remains and costs money. A new Service gets a new UID, and usually a new load balancer and address | Find and delete orphans. Change DNS |
| **Service of type `LoadBalancer` deleted** | It is back, with the old address in its status | The controller creates a load balancer again. The address can differ | Check the address |
| **CustomResourceDefinition changed, operator upgraded** | Old definitions and old custom resources, perhaps with a new operator | Depends on the operator | Match the operator's version to the state |
| **Events** | Old events are back | They have an etcd lease. They disappear about one hour later (`--event-ttl`) | Ignore them |

Static pods do not appear in the table. They come from files on the node, so a restore does not touch them.

### Three rows deserve more attention

**The empty disk.** A StatefulSet had 2 replicas at T0 and was scaled to 3 later. After the restore and a new `kubectl apply`, replica 3 gets a claim with a new UID, and dynamic provisioning creates a new disk. The pod becomes ready, everything is green, and the database starts empty. The right disk sits unused in the storage system. To keep it, create the PV first, with the same `volumeHandle` and with a `claimRef` to the claim's name and namespace, but without a UID. [[02 - Persistent Volumes, Claims and Storage Classes]] shows such an object. Finding these disks needs an inventory: compare the volume handles of all PVs with the list from the storage system, and look at each disk that has no PV.

**Automation that cleans up.** A controller that compares the cloud with the API takes the API's side. Karpenter is a clear case. Its garbage collector deletes every machine that it once created, that has no NodeClaim object, and that is older than 5 minutes. It runs every 10 seconds after a start (`pkg/controllers/nodeclaim/garbagecollection/controller.go` in the AWS provider v1.16.0). After a restore, all machines that were added since T0 match this description. New nodes disappear with their pods.

**Things that act on others.** Jobs, CronJobs and operators send mails, charge cards, promote databases. A database operator that finds its cluster object at T0 may believe in a primary that has since failed over. Pause such controllers, look, and then start them one after the other.

> [!danger] Decide the order in which controllers return
> Keep these stopped until you have compared the API with reality: node autoscalers, storage and database operators, CronJobs, DNS automation, GitOps tools with pruning. Most of them are Deployments, and their pods may never have stopped running. Prepare a list of what to scale to 0. Apply it, and wait until their pods are gone, before you open the API server for everyone. Scaling needs the controller manager and the kubelets, so start those first and restore the network access of these tools last. For a node autoscaler, taking away its cloud credentials for the moment is faster and safer.

### What to restart

| Component | Restart? | Reason |
|---|---|---|
| kube-apiserver | Always. It must be stopped *during* the restore | Its cache is from the lost future |
| kube-controller-manager, kube-scheduler | Yes, **documented** | The page recommends it so that they do not rely on stale data. They also lose their leader lock during the outage and exit by themselves |
| kubelet, on all nodes | Yes, **documented** | The same reason. Also registers a node that is missing. The price: unknown pods get only 1 second to stop |
| kube-proxy, network plugin agents, CoreDNS | *Rule of thumb:* yes | They program the data path from a cache. A silent watch means wrong routes, not an error |
| Operators, ingress controllers, GitOps tools, autoscalers | *Rule of thumb:* yes, in your order | They use the same client library. Not all of them are written in Go, and some keep state in memory |

With the revision bump, watches recover without restarts. Without it, a client that you forget can stay silent for hours. The next section calculates this.

If your network plugin stores address allocations as custom resources, these records went back too. An address that was given to a new pod after T0 looks free. Restart the agents, and read your plugin's own page on restores ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]).

## Velero

Velero is an open source tool that backs up through the Kubernetes API and not below it. This section uses v1.19.0 (2026-11-17), the latest release when I checked on 2026-12-28. Its table of tested versions names Kubernetes 1.36.5 and 1.37.1, and its "expected" range is open upwards. So 1.38 is expected to work, but is not listed as tested. What Velero can and cannot do for a *database* is in [[06 - Running Stateful Workloads]].

### Architecture

Velero is a Deployment with controllers, a command line client, and optionally the **node agent**, a DaemonSet that moves volume data. Every operation is a custom resource in Velero's namespace.

| Object | Role |
|---|---|
| `Backup` | One backup: what to include, how to treat volumes, how long to keep it |
| `Schedule` | A cron expression and a template for backups |
| `Restore` | One restore, from a backup, with filters and changes |
| `BackupStorageLocation` | A bucket or a prefix in an object store |
| `VolumeSnapshotLocation` | Where provider snapshots go, for the older plugin method |
| `DataUpload`, `DataDownload`, `PodVolumeBackup`, `PodVolumeRestore` | One volume's data on its way out or back |
| `BackupRepository` | The deduplicating store for volume data, one per namespace |

**The object store is the source of truth, not the cluster.** Velero compares the bucket with its `Backup` objects every minute, and creates objects for backups that it finds. That is why a new, empty cluster can restore: install Velero, point it to the bucket, wait, and the backups appear.

### What a backup does

1. The controller validates the `Backup`, and lists all selected resources from the API server, in the *preferred version* of each API group.
2. For each pod it runs the pre hooks, handles its volumes, and runs the post hooks. Since v1.15, items that belong together are grouped, so that hooks run around the whole group.
3. It writes all objects as JSON into one archive, and uploads it.
4. If volume data must be moved, the backup waits in the phase `WaitingForPluginOperations` until the copies are done.

The backup is **not atomic**. Objects are listed one after the other while the cluster changes. The documentation says that inconsistent results are unlikely but possible. An etcd snapshot has one revision. A Velero backup has a period.

### What is included, and what is not

By default a backup contains all namespaces, all resources and the cluster-scoped objects. If you select namespaces, cluster-scoped objects are left out, except those that are pulled in, such as the PV of a claim. Then ClusterRoles, StorageClasses and CustomResourceDefinitions must come from somewhere else.

| Not covered | Consequence |
|---|---|
| Everything outside the API: CA keys, static pod files, node setup | Velero cannot rebuild a control plane |
| Labelled `velero.io/exclude-from-backup=true` | Left out on purpose |
| On restore: Nodes, Events, CSINodes, VolumeAttachments, Velero's own backups and restores | Never restored. They belong to one cluster |
| On restore: mirror pods, finished Pods and finished Jobs | Skipped, so finished Jobs do not run again |
| On restore: `status`, UIDs, owner references | Removed. The objects are new. Owner references return only if a controller adopts the objects |
| Volume data, if no method applies | See below |

> [!danger] A `Completed` backup can be without volume data
> If a PV has no matching snapshot method, Velero writes `Persistent volume is not a supported volume type for Velero-native volumeSnapshotter snapshot, skipping.` at *info* level, and continues. The documentation says that Velero snapshots "any persistent volumes" by default. In fact it needs a plugin for that storage, or CSI support, which must be switched on with `--features=EnableCSI`. Worse follows at the restore: a PV with the reclaim policy `Delete` and without data is provisioned **new and empty**, and the restore goes on. Check the volume part of `velero backup describe <name> --details`, not only the phase.

### Three ways to handle volume data

| Method | Where the data ends up | Consistency | Remember |
|---|---|---|---|
| **CSI snapshot only** | In the storage system. The bucket has only object descriptions | Crash-consistent per volume | Fast. Lost together with the storage system. Another cluster needs the same driver and access to the snapshots |
| **CSI snapshot with data movement** (`snapshotMoveData: true`) | In the bucket. The snapshot is removed afterwards | The same | Survives the loss of the site. The restore copies everything back |
| **File system backup** | In the bucket | None: reads live files | For volumes without snapshots. "Beta quality" by its own page. Not for `hostPath` volumes |

Crash-consistent means: as if the power had failed at that moment. Data movement has two movers. `velero-fs`, the default, reads files. `velero-block`, new in v1.19, reads blocks, and only the changed ones if the CSI driver supports changed block tracking. The documentation recommends the block mover where it is possible, and data movement in general over file system backup.

Hooks run commands in a container before and after a volume is handled, for example a flush or a freeze. A post hook runs once the snapshot exists, not after the upload. Details and limits are in [[06 - Running Stateful Workloads]] and [[04 - Volume Snapshots, Clones and Data Sources]].

> [!warning] Protect the bucket like the cluster
> The archive contains Secrets in plain form, because Velero reads them through the API, which decrypts them. The locations page says that Velero itself does not encrypt this data. For volume data in the repository, all installations use one static, common key, so "anyone who has access to your backup storage can decrypt your backup data". Encrypt the bucket, limit who can read it, and keep its credentials away from the users of the cluster.

### A schedule

```yaml
apiVersion: velero.io/v1
kind: Schedule
metadata:
  name: all-nightly
  namespace: velero
spec:
  schedule: "0 2 * * *"
  template:
    storageLocation: default
    snapshotMoveData: true
    ttl: 336h0m0s
```

- `ttl` is the retention, here 14 days. The default is 30 days. A controller looks for expired backups every hour, and deletes the archive, the snapshots and the restores that belong to them.
- One backup goes to one location. For a second copy in another region, use a second schedule or the replication of the object store.
- **Expiry works only while Velero runs.** A bucket of a dead cluster keeps its backups, which is what you want.
- **Object lock:** the documentation says that Velero has no support for immutable storage, because it changes its files at the end of a backup. It works on S3, where a change creates a new version, and it does not work with bucket-wide locks. Test this before you rely on it against ransomware.

Deleting with `kubectl delete backup` removes only the object, and the sync brings it back. `velero backup delete` removes the data as well.

### What a restore does

Velero reads the archive and creates objects in a fixed order. The order is the interesting part, because it encodes the dependencies of Kubernetes. The order is Velero's default, the reasons are mine:

| Order | Resources | Why before the rest |
|---|---|---|
| 1 | CustomResourceDefinitions | Custom resources cannot be created before their type exists |
| 2 | Namespaces | Everything else lives in them |
| 3 | StorageClasses, snapshot classes, snapshot contents, snapshots, DataUploads | Volumes are made from them |
| 4 | PersistentVolumes, PersistentVolumeClaims | Pods wait for them |
| 5 | ClusterRoles, Roles, ServiceAccounts, bindings | Pods need their identity and its rights |
| 6 | Secrets, ConfigMaps, LimitRanges, PriorityClasses | Pods refer to them or are changed by them |
| 7 | **Pods, then ReplicaSets** | A restored pod carries the hooks and the volume data. The ReplicaSet then adopts it instead of creating another one |
| 8 | Endpoints, Services | |
| 9 | All others in alphabetical order, then a few Cluster API and packaging kinds | Deployments, StatefulSets, webhooks, custom resources |

An example of the detail: Velero removes the node name from a pod before it creates it, so the scheduler chooses again. It removes the binding from a claim that must be provisioned again. And it removes automatically assigned node ports, unless you set `--preserve-nodeports`.

**Existing objects are skipped.** By default a restore never changes an object that exists. ServiceAccounts are the exception: they are merged. `--existing-resource-policy=update` tries to patch objects instead. For volume data in an existing claim, there is a separate option, new in v1.19, which needs stopped pods.

This default has a trap. If something else creates the claim first, such as a GitOps tool that applies the StatefulSet, then the claim exists, and it is empty. Velero skips it, **data included**. So restore volumes first, and let the deployment tool start afterwards.

### Restoring into another cluster

1. Install Velero there, with the same location, and set its `accessMode` to `ReadOnly`. Otherwise this cluster could expire or delete the only backups.
2. Wait for the sync, one minute by default.
3. Check that the needed API versions exist. An object was saved in one version, and **that version must be served by the new cluster**. If it is not, the object is not restored. The feature `EnableAPIGroupVersions` (beta in Velero) saves all served versions and chooses a match. It must be on in both clusters, and it must be on *before* the backup.
4. Map what differs: StorageClass names and image registries with ConfigMaps in Velero's namespace, anything else with resource modifiers, namespaces with `--namespace-mappings`.
5. Restore, read the warnings, and compare.

The documentation rules out a restore into a cluster with a *lower* Kubernetes version. Snapshots do not cross cloud providers, and with the AWS and Azure plugins not even regions. Use data movement or file system backup for that.

> [!warning] `Retain` volumes are restored as they are
> A PV with a policy other than `Delete`, and without data in the backup, is created again with its original volume handle. In the same cluster this reconnects the old disk, which is what you want. In a *second* cluster that can reach the same storage, a restore test now points to the production disk. Exclude PVs, or use another storage account.

After such a restore, all objects have new UIDs. Tokens from the old cluster are not valid, since the UID of the ServiceAccount and usually the signing key differ. Outside systems that trust the old cluster's token issuer must learn the new one ([[04 - Service Accounts and Workload Identity]]).

## Git as a way back, and its limits

If every manifest is in Git and a tool applies them, a new cluster is a deployment: create the cluster, install the tool, wait. This is the best base for a recovery, because it is exercised every day. [[03 - GitOps and Progressive Delivery]] and [[00 - How to Read This Book]] cover the tools. Its limits decide what else you need:

| Not in Git | Fill the gap with |
|---|---|
| Volume data | Database backups, Velero |
| Secrets, or the key that opens them. With Sealed Secrets, the private key exists only in the cluster | A secret store outside, or a backup of the sealing keys ([[08 - Secrets Management and Encryption at Rest]]) |
| The link between a claim and its disk | Velero, or PV objects written by hand |
| Objects that users or controllers create | etcd snapshot, Velero |
| Assigned values: node ports, cluster IPs, load balancer addresses | Fix them in the manifest where outsiders depend on them, and use DNS names |
| Order: definitions before custom resources, certificates before webhooks | The tool's ordering features, tested on an empty cluster |
| The images themselves | The registry's own recovery plan. If the registry runs *in* the cluster, there is a circle |

The last kind of gap is hidden: **circles**. The Git server runs in the cluster. The DNS zone is written by a controller in the cluster. The login for the cloud goes through a service in the cluster. Each works until the day when nothing runs. Only a test on an empty cluster finds them.

## Which tool for which loss

| Loss | etcd snapshot | Velero | Git | Database backup |
|---|---|---|---|---|
| One object or namespace deleted | Too blunt | **Yes** | **Yes**, if declared | |
| Wrong data written by an application | No | To the last backup | No | **Yes**, to a chosen minute if it has a log archive |
| etcd data lost, machines exist | **Yes** | No | Slow alternative | |
| All control plane machines lost, workers alive | **Yes**, with the keys | No | No: running pods would be cut off | |
| Whole site lost, storage too | Limited value: it describes disks and nodes that are gone | **Yes**, with moved data | **Yes** | **Yes** |
| Move to another cluster or provider | No | **Yes** | **Yes** | **Yes** |
| Bad cluster upgrade | **Yes**, with the old binaries | No | New cluster | |

Two observations. An etcd snapshot is best when *only* etcd is lost, and it gets worse the more of the surroundings are gone. Git and Velero behave the other way round. And with a managed control plane, you usually have no access to etcd at all, so the first column does not exist ([[01 - EKS - What Differs]], [[03 - GKE and AKS - What Differs]]).

*Rule of thumb:* run your own control plane with etcd snapshots **and** Git. Add the database's own backup for each database, and Velero for the volumes and objects that neither covers. Test the choice with one question per row of the inventory: "from where does this come back?"

## Worked examples

> [!info] All examples are illustrative
> The numbers are invented, and the calculations are mine. The behaviour is derived from the sources named in the text. Nothing was measured or run.

### Example 1: how much and how long

**The design.** Self-managed cluster, three control plane nodes. The etcd file has 900 MiB. A snapshot starts every 30 minutes. Reading it takes 900 / 100 = 9 s at 100 MiB/s, uploading 900 / 50 = 18 s at 50 MiB/s. With the check, assume D = 1 minute. Databases archive their log every 5 minutes. Velero runs every hour with data movement: 100 GiB of changes at 200 MiB/s in total need 102,400 / 200 = 512 s, about 8.5 minutes.

**What can be lost (RPO = I + D):**

| State | Calculation | Worst loss |
|---|---|---|
| API objects | 30 + 1 | 31 min |
| Database contents | 5 plus the upload of a segment | about 5 min |
| Other volumes | 60 + 8.5 | 68.5 min |
| Manifests in Git | Last push | about 0 |

The numbers differ, and that is a result of its own. After a disaster, the database can know an order whose uploaded file is missing, because the file was on another volume. The application must tolerate this.

**How long it takes (RTO), control plane lost, workers and storage intact:**

| Step | Minutes |
|---|---|
| Notice, understand, decide | 30 |
| Three new machines | 10 |
| Fetch keys and configuration from their safe | 5 |
| Download the snapshot (900 / 50 = 18 s) | 1 |
| Restore, start etcd, verify | 5 |
| Start the API servers, check | 5 |
| Compare with reality, correct | 15 |
| Controllers, kubelets, checks | 10 |
| **Sum** | **81** |

**The whole site lost, storage too:** the largest volume has 2 TiB. At 200 MiB/s its restore takes 2,097,152 / 200 = 10,486 s, about 175 minutes. If it starts after the 81 minutes and the others run beside it, the total is about 256 minutes, or 4 h 16 min.

Two lessons. In the first case, etcd itself needs one tenth of the time, and people need more than half. A written procedure saves more than a faster disk. In the second case, only the largest volume counts. If four hours are too long, no backup tool helps. You need a database replica at the other site.

**What the copies cost.** Keep 48 half-hourly, 14 daily and 8 weekly snapshots: 70 × 900 MiB = 63,000 MiB, about 62 GiB. That is small, so the retention can be generous. The price is hidden elsewhere: the weekly copies are 8 weeks old, so every encryption key of the last 8 weeks must be kept too.

### Example 2: the silent client

The cluster writes 200 revisions per second. The snapshot has revision 40,000,000. One hour later, at 40,720,000, etcd is lost. The team restores without a bump, restarts the API servers, the controllers and the kubelets, and forgets an ingress controller. During the outage its connection was refused, so it only repeated its watch.

1. Its last version is 40,719,950. The API server is now at 40,000,000. The watch is accepted and silent.
2. The missing 719,950 revisions take 719,950 / 200 = about 3,600 s, **one hour**, if the write rate is the same as before.
3. In this hour, Deployments roll and pods get new addresses. The ingress controller sends traffic to the addresses in its memory. Its health check is green.
4. After the hour, new changes arrive. But every change with a version *below* 40,719,951 was filtered out for good. A Service whose pods have not changed since then stays wrong until something changes it again or the controller restarts.

With `--bump-revision 1000000000 --mark-compacted`, the API server starts at 1,040,000,000 or a little above. The first repeated watch gets 410, the client lists everything, and the problem lasts seconds. The one hour was not bad luck. It is roughly the age of the snapshot, whatever the write rate is.

### Example 3: a restore from T0 = 10:00 at T1 = 10:40

The Deployment `web` in namespace `shop` has 3 replicas. What happened in between:

| Time | Change |
|---|---|
| 10:00 | Snapshot. ReplicaSet `web-a` has the pods a1, a2, a3 |
| 10:15 | New version. ReplicaSet `web-b` with b1, b2, b3. `web-a` is at 0 |
| 10:20 | StatefulSet `db` is scaled from 2 to 3. Claim `data-db-2` gets disk `vol-0c` |
| 10:30 | CronJob `invoice` (`30 * * * *`) sends the invoices |
| 10:40 | etcd is lost. The team restores the snapshot from 10:00 |

1. The API server returns. It knows `web-a` with a1 to a3 as running, and nothing of `web-b`. `db` has 2 replicas.
2. The kubelets get their pod lists. They stop b1 to b3 and `db-2`, which are unknown, and start a1 to a3. **For a moment, `web` has no ready pod**, because both happen at the same time and nothing coordinates them. The rules of a rolling update do not apply: this is not a rollout.
3. The team has kept the controllers stopped. It compares and finds: disk `vol-0c` without a PV, and the CronJob with `lastScheduleTime` 09:30.
4. It creates a PV with the handle `vol-0c`, the same StorageClass and size, and a `claimRef` to `shop/data-db-2`, and suspends `invoice`. Otherwise the controller would see 10:30 as missed, and send the invoices a second time.
5. It starts the controllers. Then it applies the current manifests from Git: `web` rolls to version b again, `db` gets its third replica, and `data-db-2` binds to the old disk.
6. It checks that `db-2` found its old data. Then it resumes `invoice`, but not by only removing the suspension: the documentation warns that missed runs of a resumed CronJob are started immediately. It first sets `startingDeadlineSeconds: 60`, so that 10:30 is too old to count.

Without step 3 the result would look healthy as well. The errors would be an empty replica and a set of double invoices.

## Good practice

- **Write the inventory table for your own cluster**, with a name in every owner cell. Rule of thumb: a row without an owner is the row that will be missing.
- **Store snapshots outside the failure domain of the cluster**, in another account or site, with credentials that can write but not delete. *Why:* an attacker or a wrong script with cluster rights should not be able to remove the backups. Test it by trying to delete one.
- **Encrypt snapshots, and keep the keys apart. Documented** for the snapshot files. Keep CA keys, `sa.key` and encryption keys in a second place, and try the login to that place without the cluster.
- **Keep old encryption keys as long as the oldest snapshot.** See [[08 - Secrets Management and Encryption at Rest]].
- **Always restore with a bump and with a new cluster token.** The bump is recommended by etcd's documentation. The token is my derivation from how IDs are calculated.
- **Alert on the age of the newest good snapshot**, not on the failure of the job. A job that no longer runs does not fail.
- **Keep the tools with the backups**: `etcdutl` in the right version, the kubeadm configuration, the image list, the written procedure. A document in a wiki that runs in the cluster is not available.
- **Take a snapshot before upgrades and member changes** ([[06 - Upgrades, Version Skew and API Deprecations]]). Going back a minor version of Kubernetes means restoring this snapshot with the old binaries.
- **Prefer small blast radius.** Restore a namespace from Git or Velero if that is enough. An etcd restore takes back everybody's last hour.

### Testing restores

A test has levels. Each one finds errors that the level before cannot find:

| Level | What | How often (rule of thumb) | Finds |
|---|---|---|---|
| 1 | Restore each snapshot into a scratch directory | Every snapshot, automatic | Damaged or cut files |
| 2 | Start etcd and an API server on the copy, isolated, and read a Secret | Weekly, automatic | Missing encryption keys, stale source, wrong versions |
| 3 | Restore one application with its data into an empty namespace, and query the data | Monthly, per important application | Volumes without data, missing hooks, forgotten objects |
| 4 | Build a whole cluster from nothing, by someone who did not write the procedure | Once or twice a year | Circles, missing access, wrong order, the real duration |

Record the duration of each step at level 4. That is your RTO. The number in the plan was an estimate until then. Give the test cluster no credentials for production clouds, storage or DNS.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `snapshot must be requested to one selected node, not multiple` | Several endpoints given | Name exactly one |
| `snapshot missing hash but --skip-hash-check=false` | The file is a copy of `member/snap/db`, or the end is cut off | For a copy: `--skip-hash-check`. For a cut file: use another one |
| `expected sha256 ..., got ...` | The file was changed or damaged | Use another file. Do not skip the check |
| `--mark-compacted required if --revision-bump > 0` | Only one of the two options given. The text names the option wrongly, it is `--bump-revision` | Give both |
| `data-dir "..." not empty or could not be read` | Old data is still there | Move it away, do not delete it |
| Restored members do not find each other | Different `--initial-cluster` or token, or wrong peer addresses | Restore all again with equal values |
| A member stops with `found data inconsistency with peers` | Built from another snapshot or with another bump | Stop all, restore all from one file |
| API server is not ready, `kms-providers` fails | KMS unreachable, or the key was deleted | Restore the path to the KMS first |
| Listing Secrets fails after the restore | The snapshot is older than the last key rotation | Add the old key for reading |
| Every token is refused | New `sa.key`, or another issuer | Put the old pair back. Otherwise recreate the pods |
| Some controllers do nothing, without errors | Silent watch, no bump | Restart them |
| A node is missing, its kubelet logs `error getting node` | The node was added after the snapshot | Restart that kubelet |
| New nodes disappear some minutes after the restore | A node autoscaler removes machines that the API does not know | Stop the autoscaler, or let it replace them on purpose |
| A database is empty after the restore | A new claim got a new disk | Stop it, find the old disk, bind it by hand |
| No pod can be created, webhook errors | An admission webhook is registered with `failurePolicy: Fail`, and its pods do not run yet | Remove the webhook configuration for the moment, start its pods, restore it ([[05 - Admission Control, Webhooks and CEL Policies]]) |
| Velero: `Completed`, but volumes are empty | No snapshot method, or the claim existed before | Read the details of the backup. Restore volumes before the deployment tool runs |
| Velero: objects of one kind are missing | Their API version is not served in the new cluster | Install the definition or the add-on in the old version, or save all versions |
| Velero: `PartiallyFailed` | One or more items had errors | `velero restore logs` or `velero backup logs`. It can still be used as a source |

### Common mistakes

- Backing up etcd and not the keys. Or keeping both in one bucket.
- Making a volume snapshot in the same storage system, and calling it a backup.
- Restoring one member of three from a snapshot, while two healthy ones run. A single lost member is *replaced*. It gets its data from the others.
- Starting the API servers while one etcd member still runs with old data.
- Restoring the whole cluster because one namespace is gone.
- Running the restore test with production credentials.
- Measuring only the success of the backup job.

## Debugging

**Is the snapshot usable?** `etcdutl snapshot status <file> -w table` for revision and size, then a trial restore for the checksum. Compare the revision with that of the running cluster: `etcdctl endpoint status -w table`.

**Which identity does the restored etcd have?** Its log shows `restored snapshot` from the tool, and at start `restarting local member` with `cluster-id` and `local-member-id`. All members must show the same cluster ID.

**Did the bump work?** The tool logs `bumping latest revision` with the old and the new value, then `marking revision compacted`. Afterwards, any list shows it: `kubectl get --raw '/api/v1/namespaces/default/pods?limit=1'` returns a `resourceVersion` above the bump.

**Which clients recovered?** With the bump, expect `too old resource version` in many client logs, once per watch. That is the success message. A long-running client *without* it, and without a restart, is suspicious.

**What does the API believe, and what is true?** Three comparisons find most problems:

```bash
# nodes the API knows, with the cloud's machine id
kubectl get nodes -o custom-columns=NAME:.metadata.name,ID:.spec.providerID
# volumes the API knows; compare with the storage system's list
kubectl get pv -o custom-columns=PV:.metadata.name,HANDLE:.spec.csi.volumeHandle,CLAIM:.spec.claimRef.name,PHASE:.status.phase
# containers on one node; compare with the pods of that node
crictl pods
```

**Velero.** `velero backup describe <name> --details` lists each volume and how it was handled. `velero restore describe` shows warnings per namespace. Data transfers have their own objects: `kubectl -n velero get datauploads,datadownloads,podvolumebackups,podvolumerestores`.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Restoring with `etcdctl` | A tab shows `etcdctl snapshot restore` and `status` as deprecated ("Operating etcd clusters for Kubernetes") | Both are gone from etcdctl v3.7.3 (`etcdctl/ctlv3/command/snapshot_command.go` has only `save`) | Use `etcdutl`. Have it at hand before the emergency |
| Revision after a restore | The same page does not mention it. etcd's "Disaster recovery" highly recommends the bump for Kubernetes | A watch from a future version is accepted and silent (`cacher/watch_cache_history.go`, `cache_watcher.go`) | Use both options |
| Restarting etcd after its directory changed | The same page: delete the etcd pod with `kubectl`, or restart the kubelet | The pod in the API is only a mirror. The page "Create static Pods" says that deleting it does not stop the static pod | A changed manifest is enough, or restart the kubelet. With the API servers stopped, `kubectl` does not work anyway |
| Cost of a snapshot | The same page: "will not affect the performance of the member" | The member reads its whole file, and holds a read transaction (`server/storage/backend/backend.go`) | Usually small. Avoid the leader on slow disks |
| Identity after a restore | etcd's "Disaster recovery": the member "loses its former identity" | IDs are a hash of addresses and token, without a random part (`membership/member.go`, `cluster.go`) | Same addresses and same token give the same IDs. Choose a new token |
| Velero and volumes | "By default, `velero backup create` makes disk snapshots of any persistent volumes" ("How Velero Works") | Without a matching plugin or `EnableCSI`, the volume is skipped with an info message (`pkg/backup/item_backupper.go`) | Check each volume in the backup's details |

## Checklist

- [ ] The inventory is written, and each row has an owner and a source to come back from.
- [ ] Snapshots run on a schedule, on more than one member, with a timeout, and leave the site.
- [ ] An alert fires if the newest verified snapshot is too old.
- [ ] CA keys, `sa.key` and encryption keys are stored apart from the snapshots, and somebody can reach them without the cluster.
- [ ] Old encryption keys are kept as long as old snapshots.
- [ ] The restore procedure contains our real names, addresses, token rule and bump value.
- [ ] We know what to keep stopped after a restore: autoscalers, operators, CronJobs, GitOps pruning.
- [ ] We can list disks and load balancers that no API object describes.
- [ ] Every database has its own backup, and a restore of it was queried.
- [ ] For Velero: each volume shows a method in the details, and the bucket is protected like the cluster.
- [ ] RPO and RTO are calculated, and the RTO was measured in a full test this year.
- [ ] The test cluster cannot reach production clouds, storage or DNS.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break, with access to its control plane node.

1. **Travel back in time.** Goal: see the contradictions. Take a snapshot, then create a Deployment, delete another one, and finish a Job. Restore the snapshot. Observe what the kubelet does with the containers, and which objects return.
2. **Hear the silence.** Goal: understand the bump. Keep a raw watch command open with a noted `resourceVersion`, restore once without and once with the bump, and start the same watch again. Observe what the API server answers.
3. **Find the orphan.** Goal: practise the most expensive mistake. After a snapshot, scale a StatefulSet with a volume up, write a file into the new volume, and restore. Observe where the data is, and get it back under the same claim name.
4. **Delete a namespace, with Velero.** Goal: check your assumption about volumes. Back up a namespace with a filled volume, delete it, and restore it. Observe the content of the volume, and what the backup's details said about it.

## Sources

**Kubernetes documentation** (kubernetes.io, source of 2026-12-27):

- "Operating etcd clusters for Kubernetes", /docs/tasks/administer-cluster/configure-upgrade-etcd/ (backing up, restoring)
- "Creating a cluster with kubeadm", /docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/ (cluster resilience)
- "Upgrading kubeadm clusters", /docs/tasks/administer-cluster/kubeadm/kubeadm-upgrade/ (recovering from a failure state)
- "Encrypting Confidential Data at Rest", /docs/tasks/administer-cluster/encrypt-data/
- "Create static Pods", /docs/tasks/configure-pod-container/static-pod/
- "Persistent Volumes", /docs/concepts/storage/persistent-volumes/ (reserving a PersistentVolume)
- "CronJob", /docs/concepts/workloads/controllers/cron-jobs/ (schedule suspension, starting deadline)
- "Cluster Shutdown and Restart", /docs/tasks/administer-cluster/cluster-shutdown-and-restart/

**The GitHub repository `kubernetes/kubernetes` at tag v1.38.0:**

- `staging/src/k8s.io/apiserver/pkg/storage/cacher/` (`cacher.go`, `cache_watcher.go`, `watch_cache_history.go`, `watch_cache_freshness.go`), `staging/src/k8s.io/client-go/tools/cache/reflector.go`
- `pkg/kubelet/kubelet.go` (`HandlePodRemoves`), `pkg/kubelet/kubelet_pods.go` (`HandlePodCleanups`), `pkg/kubelet/pod_workers.go` (`calculateEffectiveGracePeriod`), `pkg/kubelet/kubelet_node_status.go`
- `pkg/serviceaccount/claims.go`, `pkg/controller/volume/persistentvolume/pv_controller.go`, `pkg/controller/cronjob/cronjob_controllerv2.go`, `pkg/controlplane/reconcilers/lease.go`, `pkg/controlplane/instance.go`
- `staging/src/k8s.io/client-go/tools/leaderelection/leaderelection.go`, `staging/src/k8s.io/cloud-provider/cloud.go`
- `cmd/kubeadm/app/phases/etcd/local.go`, `cmd/kubeadm/app/preflight/checks.go`

**etcd:** documentation for v3.7 on etcd.io, "Disaster recovery" (/docs/v3.7/op-guide/recovery/) and "Maintenance" (/docs/v3.7/op-guide/maintenance/). The GitHub repository `etcd-io/etcd` at tag v3.7.3: `etcdutl/snapshot/v3_snapshot.go`, `etcdutl/etcdutl/snapshot_command.go`, `client/v3/snapshot/v3_snapshot.go`, `server/etcdserver/api/v3rpc/maintenance.go`, `server/etcdserver/bootstrap.go`, `server/etcdserver/corrupt.go`, `server/etcdserver/api/membership/`, `server/storage/backend/backend.go`, `server/storage/mvcc/kvstore.go`; and at tag v3.7.5 `server/etcdserver/bootstrap.go`.

**Velero:** documentation for v1.19: "How Velero Works", "Restore Reference", "Disaster recovery", "Cluster migration", "Container Storage Interface Snapshot Support in Velero", "CSI Snapshot Data Movement", "File System Backup", "Backup Hooks", "Backup Reference", "Resource filtering", "Volume Data In-place Restore", "Enable API Group Versions Feature", "Backup Storage Locations and Volume Snapshot Locations". The GitHub repository `velero-io/velero` (formerly `vmware-tanzu/velero`) at tag v1.19.0: `README.md`, `pkg/restore/restore.go`, `pkg/restore/actions/`, `pkg/controller/restore_controller.go`, `pkg/backup/item_backupper.go`, `pkg/cmd/server/config/config.go`.

**Karpenter:** the GitHub repository `aws/karpenter-provider-aws` at tag v1.16.0, `pkg/controllers/nodeclaim/garbagecollection/controller.go`.

## Self-check questions

1. You have an etcd snapshot from last night and nothing else. All control plane machines are gone, the workers run. What can you restore, and what will be broken?
2. `etcdutl snapshot status` prints a hash and a revision. Is the file intact?
3. Why does a watch from a future `resourceVersion` do more damage than one from a version that is too old?
4. Two of three etcd members are lost for good. Your last backup is 50 minutes old. What do you do first?
5. A StatefulSet was scaled up after the snapshot. After the restore and a new deployment, all its pods are ready. Why should you still worry?
6. A snapshot starts every 60 minutes and needs 5 minutes until it is safe. How much can you lose?
7. Your GitOps tool and a Velero restore start at the same time in a new cluster. What can go wrong with the volumes?
8. Why must a restored copy of the cluster for a test not have the cloud credentials of the original?

> [!success]- Answers
> 1. You can restore all API objects. But without the cluster CA, no worker certificate is accepted, so all nodes must join again. Without `sa.key`, all tokens are invalid. If Secrets were encrypted and the key was only on the lost machines, they are gone.
> 2. Not proven. The command checks the structure of the database and calculates a new CRC32. The SHA-256 at the end of the file is only compared by `etcdutl snapshot restore`.
> 3. A version that is too old gives the error 410, and the client lists again and is correct. A future version is accepted. The client gets no events and no error, and it works with an old cache until the counter has caught up. Changes in the gap are never delivered.
> 4. Stop the API servers and take a snapshot from the surviving member. This works without a quorum, and its data is newer than the backup. Then restore a new cluster from it, with a bump.
> 5. The claim was unknown to the restored API, so a new claim got a new, empty disk. The pod is ready with no data, and the old disk is an orphan in the storage system.
> 6. 65 minutes: the interval plus the time until the copy is safe.
> 7. The GitOps tool can create the claims first, with empty disks. Velero skips claims that exist, and does not restore their data. Restore the volumes first.
> 8. The copy has the same object UIDs, volume handles and settings. Its controllers would manage the same load balancers, disks and DNS records, and could change or delete what production uses.

**Next:** [[08 - Scale Limits and Performance]]
