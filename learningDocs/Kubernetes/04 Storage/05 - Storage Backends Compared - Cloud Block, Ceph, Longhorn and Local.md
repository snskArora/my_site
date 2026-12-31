#kubernetes #storage #ecosystem

# Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local

> [!abstract] What you will learn
> - Five questions that describe any storage backend, whatever its brochure says.
> - What a volume physically is on cloud block storage, NFS, Ceph RBD, CephFS, Longhorn, OpenEBS and local disks, and who keeps the copies.
> - What each backend does when a disk, a node or the network fails, and which part of the recovery is yours.
> - Which access modes each driver really accepts, checked in its source code, and not only what the word "shared" suggests.
> - What limits performance on each path, using the limits that vendors publish.
> - Attachment limits, expansion and snapshots, side by side.
> - A decision guide, marked as my own rule of thumb.

## Summary

A StorageClass hides the storage behind it. That is good for the manifest and bad for the person who is on call. Two claims can look the same in `kubectl get pvc`, while one is a directory on a single disk and the other is kept in three copies on three machines.

Backends fall into four families:

| Family | A volume is | Copies of the data | Follows the pod to | Examples in this file |
|---|---|---|---|---|
| Cloud block | A virtual disk that the provider attaches to one machine | Made by the provider, by default inside one zone | Any node in the zone | EBS, Persistent Disk and Hyperdisk, Azure Disk |
| Network file | A directory or share on a file server | Whatever the server does | Any node that reaches the server | NFS, EFS, Filestore, Azure Files |
| Replicated storage in the cluster | A virtual disk or directory, cut up or copied over your own nodes | Made by software that you run | Any node that runs the driver | Ceph with Rook, Longhorn, OpenEBS Mayastor |
| Local | A disk, partition, logical volume or directory of one node | None | Nowhere | Static provisioner, OpenEBS Local PV, local-path-provisioner |

Four facts decide most choices:

- **Local storage has the shortest path and no second copy.** Every other family pays for its second copy with network round trips on each write.
- **A copy in another zone costs write latency.** The write is confirmed only when the far copy has it.
- **Block storage is for one node at a time.** Drivers accept `ReadWriteMany` on block storage only as a raw device (`volumeMode: Block`), for software that coordinates its own writes. For a shared directory you need a file system that is built for sharing.
- **Replicated data does not mean automatic failover.** When a node dies, the data is safe, but the volume is still attached to the dead node. Kubernetes does not move it until somebody or something confirms that the node is really gone ([[03 - CSI and How Storage Drivers Work]]).

None of this is a backup. Replication copies a wrong `DELETE` just as faithfully as a right one.

This file describes Kubernetes v1.38.0 and the following versions, which were the latest releases on 2026-12-28:

| Project | Version | Kubernetes versions that the project names |
|---|---|---|
| Rook | v1.21.5 | v1.32 to v1.37 supported |
| Ceph | v21.2.2 "Umbrella" (2026-12-21) | Not applicable |
| Ceph-CSI | v3.18.2 | Tested with v1.34 to v1.36 |
| Longhorn | v1.13.1 | v1.34 or later needed, tested up to v1.36 |
| OpenEBS | v4.6.2 (Mayastor 2.12.2, Local PV LVM 1.10.1, ZFS 2.11.2, Hostpath 4.6.0, Rawfile 0.15.3) | Not stated on the pages I read |
| sig-storage-local-static-provisioner | v2.10.0 | v1.21 or later (its table ends at v2.9.0) |
| local-path-provisioner | v0.0.39 | v1.12 or later |
| NFS CSI driver | v4.13.6 | v1.21 or later |
| AWS EBS CSI driver, EFS CSI driver | v1.70.0, v4.0.1 | |
| Persistent Disk CSI driver | v1.30.1 | |
| Azure Disk CSI driver, Azure File CSI driver | v1.36.4, v1.35.11 | |

> [!warning] Kubernetes v1.38 is newer than what these projects have tested
> Rook, Ceph-CSI and Longhorn do not list v1.38 yet. Storage is the last component to run on an untested combination. Before a cluster upgrade, check the support table of your storage first ([[06 - Upgrades, Version Skew and API Deprecations]]).

Vendor pages of AWS, Google Cloud and Microsoft Azure were read on 2026-12-28. Limits change often. Treat each number as "the vendor said this on that day".

## Five questions for any backend

1. **Where do the bytes live?** On which disks, in how many copies, and in which failure domains. A failure domain is a group of things that fail together: a disk, a node, a rack, a zone.
2. **Who confirms a write, and after how many copies?** This decides the write latency, and what you can lose. The recovery point objective (RPO) is the amount of recent data that a failure may cost you. An RPO of zero needs *synchronous* replication: the write is confirmed only when all required copies have it.
3. **Who may write at the same time, and who stops an old writer?** Stopping a node that may still be alive from writing is called *fencing*. Without it, two nodes can write to one ext4 file system and destroy it.
4. **How long is the path, and which part of it is the narrowest?** A volume is never faster than the machine's network, the disk below or its own purchased limit, whichever is smallest.
5. **Who repairs it at night?** For cloud storage it is the provider. For storage in your cluster it is you.

The rest of this file answers these questions for each backend.

### What happens first on every backend when a node dies

The start of the story is the same everywhere, because Kubernetes tells it and not the storage ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]):

1. The node stops sending heartbeats. After 40 to 60 seconds (`--node-monitor-grace-period` is 50 seconds, and the range comes from the heartbeat and check intervals) it is marked not ready or unreachable.
2. After 300 more seconds (the default toleration) its pods are deleted. The kubelet that should confirm this is gone, so the pods stay in `Terminating`.
3. A Deployment creates a replacement pod at once. A StatefulSet does not, because the old pod name still exists ([[05 - StatefulSets]]).
4. For storage with an attach step, the VolumeAttachment still points to the dead node. A `ReadWriteOnce` volume is not attached to a second node.
5. The deadlock ends in one of three ways: the node comes back, somebody adds the taint `node.kubernetes.io/out-of-service` after checking that the machine is off, or the pod is force deleted. The force delete does not free the volume at once: it only lets the forced detach begin, which waits 6 minutes. The details and timers are in [[03 - CSI and How Storage Drivers Work]].

> [!warning] Confirm the power state first
> The taint and the force delete both tell Kubernetes "this node is off". If it is only cut off from the network, its containers still run and may still write. The Kubernetes documentation says to verify that the node is shut down or powered off before adding the taint.

So when this file says "survives the loss of a node", it means that the *data* survives. How fast the *pod* comes back depends on step 5.

## Cloud block storage

### Architecture and what a volume is

A cloud block volume is a virtual disk on a storage service of the provider. The machine sees an ordinary block device, but each read and write crosses the provider's network. Google says it plainly: its durable disks "are network-attached devices that transmit data over Google's networks".

The driver's controller calls the cloud API to create the disk and to attach it to the virtual machine that is your node. The driver's node part formats and mounts it. The attach step is a call to a remote API, with rate limits and with a maximum number of disks per machine.

### Replication and failure behaviour

| | Inside one zone (default) | Across zones |
|---|---|---|
| AWS EBS | The volume "stores your data in a single Availability Zone" | **Multi-AZ volume**: two zones, synchronous, for `gp3` and `io2` |
| Google Cloud | Zonal disk: "distributed across several physical disks" in one zone | **Regional Persistent Disk** and **Hyperdisk Balanced High Availability**: two zones, synchronous |
| Azure Disk | **LRS** (locally redundant storage): three copies in one data center, synchronous | **ZRS** (zone-redundant storage): three zones, synchronous. Premium SSD and Standard SSD only. |

What each failure means:

- **A disk or server of the provider fails.** The provider handles it. What remains is a small chance of losing a volume. AWS states 99.8% to 99.9% durability for `gp3`, that is, an annual failure rate of 0.1% to 0.2%, and 99.999% for `io2`. Google states better than 99.999% for zonal balanced and SSD Persistent Disk. Azure states at least 11 nines for LRS and 12 nines for ZRS. The vendors count in different ways, so do not compare these numbers with each other.
- **Your node fails.** The disk is unharmed. The pod waits for the detach, as described above. Any other node *in the same zone* can take over.
- **The zone fails.** A volume in one zone is unavailable until the zone returns. Its PersistentVolume (PV) carries a node affinity for that zone, so the pod stays `Pending` ([[02 - Persistent Volumes, Claims and Storage Classes]]). A volume across zones can be used from the other zone, if you have a node and free capacity there.
- **The network between node and storage fails.** The device stops answering. How long an application hangs before it sees an error depends on the driver in the guest kernel. The pages I read give no common number.

**How the failover between zones works** differs. With an Azure ZRS disk there is no active side: the disk can be attached in any of the zones. A ZRS volume can be "scheduled on the zone or nonzone node". An EBS Multi-AZ volume has one active replica that serves all I/O and one standby. The EBS driver compares the zone of the target node with the active zone when it attaches the volume. If they differ, it calls the failover first (`failoverIfNeeded` in `pkg/cloud/cloud.go`). AWS says that a failover is designed to finish in under 10 seconds, 99% of the time.

An EBS Multi-AZ class looks like this. The feature is new, so check the region list and the extra IAM permissions in the driver's install guide:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: ebs-two-zones
provisioner: ebs.csi.aws.com
parameters:
  type: gp3
  configurationType: multi-az-1
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
```

The driver needs at least two zones in the topology of the request, and it chooses the standby zone with the lowest latency itself. Multi-AZ volumes do not support Multi-Attach, and the driver cannot create one as a clone.

### Access modes

| Driver | `ReadWriteOnce` | `ReadOnlyMany` | `ReadWriteMany` |
|---|---|---|---|
| EBS | Yes | No, the driver rejects it | Only with `volumeMode: Block`, on `io1`, `io2` or `io2a`, up to 16 instances in one zone |
| Persistent Disk, Hyperdisk | Yes | Yes. Balanced Persistent Disk: at most 10 instances. Hyperdisk ML: up to 2,500, depending on its size. | Only with `volumeMode: Block`, on disk types with multi-writer mode. Hyperdisk Balanced: up to 8 instances. |
| Azure Disk | Yes | Only with `volumeMode: Block` and `maxShares` of 2 or more | The same. Ultra Disk and Premium SSD v2: up to 15 nodes. |

(Modes from `isValidCapability` in the EBS driver, `validateVolumeCapability` in the Persistent Disk driver and `IsValidVolumeCapabilities` in the Azure Disk driver. Instance counts from the vendor pages.)

`ReadWriteOncePod` works with all of them. It is enforced by the scheduler and the kubelet. For a driver that does not know the finer modes, the provisioner passes the request on as a single-node writer.

All three vendors give the same warning about shared disks: ext4 and XFS are not made for several machines. You need a cluster file system, or software that uses reservations on the disk to decide who may write.

### Performance: two limits, and the smaller one wins

You buy a limit for the volume. The machine has its own limit for all its volumes together. AWS advises matching the two. Google says that a Hyperdisk volume reaches its performance only on an instance with the same limit or a higher one, and that Persistent Disk writes also count against the network limit of the machine.

| Volume type | Maximum size | Maximum IOPS | Maximum throughput | Vendor's words on latency |
|---|---|---|---|---|
| AWS `gp3`, `gp3a` | 64 TiB | 80,000 | 2,000 MiB/s | |
| AWS `io2`, `io2a` | 64 TiB | 256,000 | 4,000 MiB/s | Designed for an average under 500 microseconds with 16 KiB I/O |
| Google Hyperdisk Balanced | 64 TiB | 160,000 | 2,400 MiB/s | Below a millisecond |
| Google SSD Persistent Disk | 64 TiB | Grows with disk size and vCPU count | The same | "Designed for single-digit millisecond latencies" |
| Azure Premium SSD v2 | 65,536 GiB | 80,000 | 2,000 MB/s | Below a millisecond (AKS page) |
| Azure Ultra Disk | 65,536 GiB | 400,000 | 10,000 MB/s | "Consistently low submillisecond" |
| Azure Premium SSD | 32,767 GiB | 20,000 | 900 MB/s | |

IOPS means input/output operations per second. These are ceilings and not what you get by default. A `gp3` volume created by the EBS driver without parameters has a throughput of 125 MiB/s.

`gp3a` and `io2a` are *Adaptive Volumes*: you pay for the data stored and not for the size of the volume. `gp3` and Hyperdisk let you set performance apart from size. With Persistent Disk, a bigger disk is a faster disk. Existing volumes can be changed with a VolumeAttributesClass ([[02 - Persistent Volumes, Claims and Storage Classes]]).

**The price of a second zone** is stated clearly by AWS: the write latency of a Multi-AZ volume is about that of a normal volume plus the network round trip between the zones. Microsoft says the same in fewer words: writes on LRS are faster than on ZRS. Reads are not affected on EBS, because the active replica serves them.

### Attachment limits

This limit surprises more people than any performance number. The driver reports a maximum per node when it registers, the kubelet stores it in the CSINode object, and the scheduler counts against it.

| Cloud | Limit |
|---|---|
| AWS, newer Nitro instances (for example M7i, M8g) | A limit for EBS volumes only, which depends on the instance size |
| AWS, other Nitro instances (for example M5) | Mostly 28 attachments, **shared** by EBS volumes, network interfaces and local NVMe disks |
| Google Cloud | Up to 128 Persistent Disk volumes and 257 TiB on most machines. 16 volumes and 3 TiB on shared-core machines. The driver reports 127 and 15, which leaves one for the boot disk. |
| Azure | Depends on the VM size, column "Max data disks". The AKS page gives 64 as an example for powerful sizes with 16 cores. |

On AWS instances with a shared limit, the number of free slots changes while the node runs, because the pod network plugin may add network interfaces. Kubernetes can refresh the number: the feature gate `MutableCSINodeAllocatableCount` is stable and always on since v1.36, and the driver asks for it with `nodeAllocatableUpdatePeriodSeconds` in its CSIDriver object. For EBS, this needs driver v1.46.0 or later with metadata from the instance metadata service.

### Expansion and snapshots

- **Expansion** works online on all three. No volume can shrink. EBS accepts four modifications of one volume in 24 hours, and the next one only after the previous has finished, which can take hours. An Azure Standard HDD, Standard SSD or Premium SSD of up to 4 TiB must be detached before it can grow beyond 4 TiB. Premium SSD v2 and Ultra Disk do not have this restriction.
- **Snapshots** are supported by all three drivers. EBS snapshots are incremental and are copied to all zones of the region. So a snapshot is also the way to move a zonal volume to another zone. Azure calls its snapshots crash-consistent: they hold what a power cut at that moment would leave behind ([[04 - Volume Snapshots, Clones and Data Sources]]).

### Operational cost

Low. There is no storage software of your own except the driver. You pay in money and in design work: zones, attachment limits, and API rate limits when many volumes move at once. Volumes with `reclaimPolicy: Retain`, and volumes left over from deleted clusters, cost money until somebody deletes them.

## Network file storage

### Architecture and what a volume is

A server owns the file system. The nodes mount a part of it over the network, usually with NFS (Network File System). There is no block device on the node and nothing to attach. A volume is only a directory, an access point or a share:

| Backend | A dynamically provisioned volume is |
|---|---|
| NFS CSI driver | A new subdirectory of an export on a server that **you already run** |
| Amazon EFS | An *access point* in an existing EFS file system: an entrance with a fixed root directory and user identity |
| Google Filestore | A Filestore instance, or with the multishare class a share of one |
| Azure Files | A file share, used over SMB (Server Message Block) or NFS |

### Failure behaviour

- **Loss of a client node.** The easy case. There is no attach step (`attachRequired: false` in the NFS and EFS drivers), so a new pod mounts the volume on another node at once. The other side of this coin: nothing stops the old node from writing, and nothing in the storage layer enforces `ReadWriteOnce`.
- **Loss of the server.** All clients of all its volumes stop together. A plain NFS server is one failure domain, whatever number of pods uses it. EFS Regional file systems store data in several zones and stay available when a zone fails. EFS One Zone does not, and AWS says that data may be lost if the zone is destroyed. Filestore has a zonal and several other tiers.
- **Network partition.** The mount options decide. With `hard`, the default of the Linux NFS client, requests are repeated for ever: the application hangs, and it continues when the server returns. With `soft` or `softerr` the application gets an error after some retries. The manual page `nfs(5)` warns that a soft timeout "can cause silent data corruption in certain cases".

So the choice is between waiting and risking data. The manual page says to prefer `soft` or `softerr` only when a responsive client matters more than data integrity.

### Access modes

This is the family for `ReadWriteMany` with a normal file system. The Azure File driver accepts all modes. The EFS driver lists the single-node writer and multi-node writer modes.

"Many can write" does not mean "many can write without thinking". NFS has *close-to-open* consistency: a client that opens a file sees what another client wrote before it closed that file. While both have it open, there is no such promise. EFS documents the same semantics, and it supports only advisory locks, which are locks that work only if every program asks for them. A program written for a local disk may assume more.

### Performance and limits

Every operation that needs the server costs at least one round trip. Programs that touch many small files suffer most, because each open, lookup and close is a request of its own. Large sequential reads suffer least.

AWS publishes best-case latencies for EFS Regional: about 1 ms for a read and 2.7 ms for a write. One client gets at most 1,500 MiB/s with Elastic throughput and a recent client or driver, and 500 MiB/s otherwise. With the older *Bursting* mode, a small file system is a slow one: the baseline is 50 KiB/s for each GiB stored.

There is no disk attachment limit. Other limits take its place. EFS allows 25,000 connections and 10,000 access points per file system. For your own NFS server the limit is its disk, its network card and its CPU.

### Expansion and snapshots

- **The size on an NFS volume is not a limit.** The NFS CSI driver answers an expansion request with success and changes nothing on the server (`ControllerExpandVolume` in `pkg/nfs/controllerserver.go`). A pod can fill the whole export. On EFS the capacity of the claim is a placeholder too, because the file system grows by itself.
- **Filestore volumes** are real instances with a real size. The smallest is 1 TiB, and multishares divide one instance into smaller volumes. They can be expanded.
- **A snapshot of the NFS CSI driver is a tar archive** on the server, compressed by default. The driver reads every file to make it. It is not a cut at one moment, and on a large volume it takes long.
- **The EFS driver has no snapshot and no expansion call.** AWS points to AWS Backup for EFS.

### Operational cost

For a managed service: low, plus attention to throughput modes and prices. For your own server: you operate a stateful machine outside the reach of Kubernetes, and everything depends on it.

## Ceph with Rook

### Architecture in outline

Ceph is a distributed storage system that existed before Kubernetes. Rook is an operator that runs Ceph inside a cluster, and it is "not in the Ceph data path". If the operator stops, I/O continues, but repairs and changes do not.

| Daemon | Job |
|---|---|
| **MON** (monitor) | Keeps the maps of the cluster. A majority must agree. Usually three. |
| **OSD** (object storage daemon) | Owns one disk. Stores objects, copies them to other OSDs, repairs. |
| **MGR** (manager) | Metrics, dashboard and modules |
| **MDS** (metadata server) | For CephFS only. Serves the directory tree. |

All data ends up as objects in *pools*. A pool is divided into *placement groups* (PGs). A function called CRUSH computes from the object name and the cluster map which OSDs hold it. Clients run the same function. So there is no central table to ask, and the kernel of your node talks directly to the right OSD.

```mermaid
flowchart LR
  P["Pod on node A"] --> K["Kernel RBD client on node A"]
  K -->|"1. write"| O1["Primary OSD, node B"]
  O1 -->|"2. copy"| O2["OSD, node C"]
  O1 -->|"2. copy"| O3["OSD, node D"]
  O2 -->|"3. stored"| O1
  O3 -->|"3. stored"| O1
  O1 -->|"4. confirmed"| K
  M["MONs"] -.->|"cluster map"| K
```

### What a volume is

- **RBD** (RADOS block device): an image that is cut into objects, 4 MiB each by default, spread over all OSDs of the pool. The node's kernel presents it as a disk. It is thin-provisioned, so only written blocks use space.
- **CephFS**: a directory (a *subvolume*) in a file system that all clients share. File data goes directly from client to OSDs. Names, sizes and permissions go through the MDS.

A pool with three copies on three different hosts, after Rook's example. The StorageClass then names this pool and the secrets of the driver:

```yaml
apiVersion: ceph.rook.io/v1
kind: CephBlockPool
metadata:
  name: replicapool
  namespace: rook-ceph
spec:
  failureDomain: host
  replicated:
    size: 3
```

### Replication and failure behaviour

A pool has a `size`, the number of copies (default 3), and a `min_size`, the number that must be available for I/O. If it is not set, Ceph uses size minus half the size, rounded down: 2 for a size of 3. A write is confirmed only after all available copies are stored. The alternative is *erasure coding*: data chunks plus parity chunks, which needs less space and more CPU and network work.

| Event | What Ceph does | What you see |
|---|---|---|
| **One disk fails** | The OSD misses its heartbeats (sent every 6 s, tolerated for 20 s). When two OSDs in different subtrees report it, the MONs mark it `down`. Another OSD becomes primary. After 10 minutes `down` it is marked `out`, and its data is copied again onto other OSDs. | A pause of some seconds for the affected PGs, then `degraded`, then recovery traffic |
| **One node fails** | The same for all its OSDs at once. With `failureDomain: host`, no PG loses more than one copy. | The same, with more recovery traffic. With only three storage nodes there is no fourth place, so the pool stays degraded until the node returns. |
| **Two of three copies are gone** | The PG falls below `min_size` and stops all I/O. | Applications hang. The data is not lost while one copy is intact. |
| **The MONs lose their majority** | Nothing can be done in the cluster. | Everything stops |
| **An MDS fails** | After 15 s without a sign of life, a standby takes over, if there is one. | A pause on CephFS. RBD is not affected. |
| **Network partition** | The side with the MON majority goes on, for PGs with enough copies there. | On the other side, I/O stops. Ceph prefers standing still to two versions of the truth. |

(Timers are the defaults of v21.2.2 in `src/common/options`. The consequences for three nodes and for a partition are my derivation from these rules.)

Rook watches the MONs too. It checks them every 45 seconds and replaces one that has been down for 10 minutes. During a drain it uses PodDisruptionBudgets so that only one failure domain at a time can go down ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

**When the node with the client dies**, the usual story applies. Rook's documentation says that an RBD volume "cannot automatically be mounted on another node". Ceph-CSI adds a guard of its own. Before it maps an RBD image for a single writer, it checks whether another client still watches the image, and otherwise fails with `rbd image ... is still being used`.

Ceph can also fence. It can put a client address on a *blocklist*, and then the OSDs refuse everything from that client, even if the node comes back to life. Rook can do this automatically when a node gets the `out-of-service` taint. **This is off by default.** It needs the CSI-Addons controller, its sidecar, and `enableFencing: true` on the driver.

> [!warning] Do not remove the taint early
> Rook and Ceph-CSI both say that the `out-of-service` taint must stay until the node has gone through a full power cycle. Old mounts and mapped devices survive on it until then, and can corrupt the volume.

### Access modes

| | `ReadWriteOnce`, `ReadWriteOncePod` | `ReadOnlyMany` | `ReadWriteMany` |
|---|---|---|---|
| RBD | Yes | From a snapshot or a clone (alpha) | Only with `volumeMode: Block`. The driver says: "multi node access modes are only supported on rbd `block` type volumes". |
| CephFS | Yes | Alpha | Yes, with a normal file system |

Ceph-CSI marks `ReadWriteOncePod` as alpha on its side, although Kubernetes itself has had it stable since v1.29.

### Performance

One write needs a trip from the client to the primary OSD, a trip from there to the replicas, and a commit on several disks. So Ceph is not the fastest choice for one thread that waits for each write. Its strength is the sum: many clients and many disks work in parallel, and there is no central server in the way.

What limits it, according to the Ceph hardware guide:

- **Network.** At least 10 Gbit/s, and 25 Gbit/s for substantial load. Each written byte crosses the network several times.
- **Drives with power loss protection.** Every write is flushed. SSDs without such protection can become very slow under this load.
- **CPU.** With NVMe disks an OSD can use five or six cores on real clusters.
- **Memory.** An OSD aims at 4 GiB by default. The guide recommends twice that sum per host.

For CephFS, the MDS is the narrow point for work with many small files. The guide calls it single-threaded and advises a high clock rate.

### Limits, expansion, snapshots

- **Attachments.** Ceph-CSI reports no maximum per node (I found none in its source). The practical limit is the node itself.
- **Size and space.** At 85% usage of an OSD Ceph warns, at 90% it stops moving data onto it, and at 95% the cluster stops accepting writes. **A full Ceph cluster stops every application on it**, so watch this number before all others.
- **Quota.** CephFS enforces the size of a claim with a quota, and the client takes part in enforcing it. It needs a kernel of at least 4.17. The documentation calls quotas "cooperative" and not suited for untrusted clients.
- **Expansion** works for both, online (marked beta by Ceph-CSI).
- **Snapshots and clones** are stable for both. An RBD snapshot is crash-consistent. RBD clones depend on their parent until the driver copies them out (*flattens* them), which it does when the chain or the number of snapshots grows too long.

### Operational cost

High. Rook automates installation, upgrades and the repair of daemons. It does not replace knowledge of Ceph. You need at least three storage nodes, with free disks and with CPU and memory for the daemons. You need somebody who can read `ceph status` and who knows what "PGs undersized" means. Ceph major versions end quickly: Umbrella was released on 2026-10-28, and its estimated end of life is 2028-06-01. So upgrades never stop. Rook itself warns that an upgrade "is not without risk", including data loss.

In return you get block, file and object storage from one system, with growth by adding disks.

## Longhorn

### Architecture in outline

Longhorn takes the opposite approach to Ceph. It does not spread every volume over all disks. It gives **each volume its own small storage controller**, called the *engine*, and a few complete copies, called *replicas*.

- `longhorn-manager` runs on every node as a DaemonSet. It is the control plane and stores its state in custom resources.
- The *engine* of a volume runs on the node where the pod runs. It sends each write to all replicas at the same time.
- A *replica* is a full copy on one disk of one node.
- Engines and replicas run inside *instance-manager* pods, one per node and data engine.

There are two data engines:

| | V1 (default) | V2 |
|---|---|---|
| Engine | A Linux process, connected to the node with iSCSI, a protocol for disks over a network | A target in SPDK, a toolkit that drives disks from user space. Connected with NVMe over TCP. |
| Replica | A directory of sparse files on an existing file system | A logical volume on a disk that Longhorn owns completely |
| Extra needs per node | `open-iscsi` | One dedicated CPU core and 2 GiB of huge pages, kernel 6.7 or later recommended |
| State | Stable | Generally available since v1.12.0, off until you enable it |

> [!warning] Read the notes of your version before using V2
> The v1.13.1 notes say that an interrupted snapshot deletion on V2 can corrupt a volume, and they recommend periodic backups. They also say that a live upgrade to v1.13.0 deleted user snapshots, which v1.13.1 fixes.

### What a volume is

With V1, a volume is a chain of sparse files in a directory on each replica node, by default under `/var/lib/longhorn`. The top of the chain takes the writes, and each snapshot is one older layer. To find the newest version of a block quickly, the replica keeps a read index in memory: one byte for each 4 KiB.

Two consequences:

- **A volume cannot be larger than what one disk can hold**, because each replica is complete. Splitting a volume over nodes ("sharding") exists for V2 as an experimental feature.
- **Deleted files do not free space by themselves.** Longhorn sees blocks and not files. You need a filesystem trim, and snapshots keep old blocks alive. A volume can use more disk than its nominal size.

### Replication and failure behaviour

The number of replicas is a parameter of the class, by default 3. Replicas go to different nodes, because the setting that would allow two on one node is off by default. For zones the matching setting is on: Longhorn prefers different zones, but accepts the same one. A volume with N replicas survives the loss of N-1.

| Event | What Longhorn does | What you see |
|---|---|---|
| **A replica disk fails** | The engine waits up to 8 s for an answer, marks the replica as failed, and continues with the others. A new replica is built elsewhere. | A short pause, the volume is `degraded`, then rebuild traffic |
| **A node with only a replica fails** | The same, but Longhorn waits up to 600 s for the old replica to return, because reusing its data is cheaper than a full copy. | `degraded` for longer |
| **The node with the pod fails** | The engine dies with it. The other replicas are intact. A new engine starts where the pod is started next. | The pod waits, as on any backend with an attach step |
| **The engine loses contact with all replicas** | The last replica gets twice the timeout, 16 s. Then the volume is faulted. *Automatic salvage* looks for usable replicas. | I/O errors. The file system can turn read-only. Longhorn tries to remount it, or deletes the pod so that its controller starts a new one. |

Longhorn can shorten the wait when the pod's node fails. The setting *Pod Deletion Policy When Node is Down* force deletes the stuck pods of StatefulSets, Deployments or both. The default is `do-nothing`.

> [!question] Verify against current documentation
> The pages I read do not say how Longhorn stops an engine on a node that is alive but cut off, while a new engine starts elsewhere. Before you enable automatic pod deletion, test a network cut in your own environment, and not only a power cut.

### Access modes

- **`ReadWriteOnce` and `ReadWriteOncePod`**: yes.
- **`ReadOnlyMany`**: the driver does not list it (`csi/controller_server.go` in `longhorn-manager`).
- **`ReadWriteMany`**: yes, with a detour. Longhorn starts a `share-manager` pod for the volume. This pod mounts the volume and exports it over NFSv4.1. So all clients depend on one pod on one node, and the data can cross the network twice: from client to `share-manager`, and from there to the replicas. The default mount option is `softerr`, so a long interruption gives errors to the application, and Longhorn's own documentation says that data loss may occur then.
- **Migratable `ReadWriteMany`**: for live migration of virtual machines, with `volumeMode: Block` only.

If the node with the `share-manager` pod dies, all clients of that volume wait until a new one runs. An experimental setting, *RWX Volume Fast Failover*, uses a Lease to notice this faster.

### Performance

The engine sits next to the pod, so a write needs one network round trip to the replicas, not two in sequence. The slowest replica decides the speed. In V1 each request also passes through iSCSI and two user-space processes. V2 was written to shorten this path, and pays with a CPU core that is always busy.

*Data locality* changes the picture:

- `disabled` (default): replicas can be anywhere.
- `best-effort`: Longhorn tries to keep one replica on the pod's node.
- `strict-local`: exactly one replica, on the pod's node. This is close to a local disk, without a second copy. It is meant for databases that replicate themselves.

Longhorn recommends SSD or NVMe disks and 10 Gbit/s between nodes. It says that latency matters more for stability than throughput, and that hard disks can make volumes unstable. It also suggests two replicas for data-intensive work.

### Limits, expansion, snapshots

- **Attachments.** The driver reports 0, which means "no limit known". The scheduler therefore does not count these volumes.
- **Snapshots.** At most 250 per volume by default.
- **Expansion** works online for V1 and V2, except with the experimental UBLK frontend.
- **A CSI snapshot can mean two things.** With `type: snap` in the VolumeSnapshotClass it is a layer in the replicas, which dies with the volume. With `type: bak` it is a backup that is copied to an object store or NFS server. Only the second helps when the cluster is lost.

### Operational cost

Medium. The user interface and built-in backups make the start easy. The requirements are modest: three nodes with 4 vCPUs and 4 GiB each. The work comes later:

- By default a drain is blocked while the node holds the last healthy replica of a volume.
- Each node reboot degrades every volume with a replica on that node.
- With V1, old instance-manager pods stay after an upgrade until their volumes have been detached.
- If the instance-manager pod dies, all engines and replicas on the node die with it. So its CPU reservation (12% of the node by default) matters.

## OpenEBS

OpenEBS is not one backend but a collection with one name. The choice of engine matters more than the choice of OpenEBS.

| Engine | A volume is | Copies | State in v4.6 |
|---|---|---|---|
| **Replicated PV Mayastor** | A logical volume in an SPDK pool on each replica node | As many as `repl` says, synchronous | Stable |
| **Local PV LVM** | A logical volume in an LVM volume group of the node | None | Stable |
| **Local PV ZFS** | A ZFS dataset or volume in a pool of the node | None across nodes. The pool can mirror over its own disks. | Stable |
| **Local PV Hostpath** | A directory under `/var/openebs/local` | None | Stable, not a CSI driver |
| **Local PV Rawfile** | A file that is used as a disk | None | Experimental, off by default |

### Mayastor

Mayastor is built like Longhorn V2: one controller per volume, called the *nexus*, sends writes to full replicas over NVMe over Fabrics. It needs 2 GiB of huge pages and x86-64 CPUs with SSE4.2. By default it also polls, which keeps CPU cores busy.

- **Node loss.** If the node with the nexus fails, an agent on the client's node notices the broken path, and a new nexus is started on another node. This needs more than one replica and native NVMe multipath in the kernel. The design document describes fencing: the new nexus sets NVMe reservation keys on the replicas, and the old one is refused from then on.
- **Replica loss.** The nexus keeps a log of what the missing replica did not get. If the replica returns within 10 minutes, only this part is copied. Otherwise a full copy is made.
- **Access modes.** `ReadWriteOnce` and `ReadWriteOncePod`. `ReadWriteMany` exists only for raw block devices and only as an experiment for virtual machine migration.
- **Limits.** The driver reports no attachment limit. A pool is exactly one disk, and a volume must fit into one pool. Thin provisioning is a parameter (`thin`).
- **Expansion and snapshots.** Both supported. Expansion needs all replicas online.
- **A dependency of its own.** It stores its configuration in a separate etcd cluster that you now operate too.

### The local engines

LVM and ZFS are the grown-up way to use local disks: real volumes with a real size, created on demand, with expansion and snapshots. ZFS also has clones. OpenEBS itself says "no" for ZFS in the row "near disk performance" of its comparison, because ZFS does more work per write. All of them share the limits of the next section.

## Local volumes

### Architecture and what a volume is

There is no storage system, only the disk of a node and a PV that says on which node it is. Kubernetes has two mechanisms, and [[02 - Persistent Volumes, Claims and Storage Classes]] explains the API side:

- **The static provisioner** (`sig-storage-local-static-provisioner`). You prepare disks and mount them below a *discovery directory*. A DaemonSet finds each mount point and creates one PV of type `local` for it. After the claim is deleted, it wipes the volume and offers it again. It creates no volumes on demand: the number and the sizes are fixed by your partitions.
- **Dynamic provisioners** such as the OpenEBS local engines create a logical volume or directory when a claim arrives. Because they use `WaitForFirstConsumer`, the scheduler chooses the node first.

### Failure behaviour

- **Disk loss.** The data is gone. A RAID, a mirror over several disks in the same node, helps against this and nothing else.
- **Node loss.** The data is unreachable, and lost if the disk belongs to the machine and the machine is gone. The pod can run nowhere else. It stays `Pending` even after the Node object is deleted.
- **Network partition.** The volume does not notice.

In a cloud, a local NVMe disk usually shares the life of the virtual machine. Google says that Local SSD data is lost if the machine stops for any reason. Then a node *replacement*, which happens in every upgrade and every scale-down, means data loss, and not only a rare accident.

The static provisioner has a second program for this, the *node cleanup controller*. When a node has been deleted and does not return within a waiting time, it deletes the claims and PVs that pointed to it. A StatefulSet then creates new, empty claims, and the application copies its data from the other members. Use it only if you want exactly that.

> [!warning] Do not reuse a node name with old PVs
> The project's best practices warn about this: a new node with the same name looks like the home of the old PVs. The pod then starts on an empty disk. Put the UUID of the file system into the path, so that a wrong disk does not match.

### Access modes, limits, performance

`ReadWriteOnce` is the natural mode. The static provisioner uses it by default. It can be set to something else, but other nodes still cannot reach the disk.

There is no attachment limit, since the disks are already there. You run out of *space or disks on the right node* instead. A driver that publishes storage capacity helps the scheduler to avoid full nodes.

Performance is that of the disk, with no network and no copies. For that reason this is the best choice for software that waits for every write. What is left is competition: several volumes on one disk share its throughput. The static provisioner's advice is one whole disk per volume for I/O isolation, and one partition per volume for capacity isolation.

`local` PVs of the static provisioner have no expansion and no snapshots. LVM and ZFS engines have both.

### Operational cost

Low for software and high for procedures. There is almost nothing that can break. But each node replacement is now an operation on your data, and you have to plan it ([[06 - Running Stateful Workloads]]).

## Directory provisioners in small distributions

Small distributions want a default StorageClass that works without any preparation. They use a directory on the node's disk.

| | local-path-provisioner | MicroK8s hostpath storage |
|---|---|---|
| Where you meet it | K3s includes it as class `local-path`. It can be installed anywhere. | Add-on `hostpath-storage`, class `microk8s-hostpath` |
| Provisioner name | `rancher.io/local-path` | `microk8s.io/hostpath` |
| Default directory | `/opt/local-path-provisioner`. In K3s: `/var/lib/rancher/k3s/storage`. | `/var/snap/microk8s/common/default-storage` |
| PV type | `hostPath` by default, or `local` | `hostPath` |
| Bound to the node | Yes, with node affinity | Yes, with node affinity |
| Capacity enforced | **No** ("the capacity limit will be ignored") | **No** ("can grow beyond the capacity set in the volume claim") |

How `local-path-provisioner` works: when a pod has been placed, the provisioner starts a small helper pod on that node, which creates the directory. When the claim is deleted and the policy is `Delete`, another helper pod runs `rm -rf` on it.

What follows from this design:

- **It is a directory on a disk that others use too.** Without a limit, one database can fill the disk that also holds images and logs. The kubelet then reports disk pressure and evicts pods ([[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]]).
- **The reclaim policy is usually `Delete`.** Deleting the claim deletes the only copy of the data.
- **`ReadWriteMany` is refused**: `NodePath only supports ReadWriteOnce and ReadWriteOncePod (1.22+) access modes`. The exception is the option `sharedFileSystemPath`, for a directory that is already a shared mount on all nodes.
- **No snapshots and no expansion.** I found no code for either in the provisioner.
- **A multi-node cluster keeps working until it does not.** The first pod decides the node for ever. This is often noticed only on the day of the first drain.

For a single-node cluster, for development and for caches it is a sound choice. For data that matters, it needs a backup that you have restored at least once.

## Side by side

### Failure

| Backend | One disk lost | One node lost | One zone lost | Fencing of an old writer |
|---|---|---|---|---|
| Cloud block, one zone | Provider's task | Data safe, reattach in the zone | Unavailable | Detach through the cloud API |
| Cloud block, several zones | Provider's task | Data safe | Data safe, reattach in another zone | The same |
| Own NFS server | As good as its RAID | Clients: no effect. Server: all stop. | As the server | None in the driver |
| EFS Regional | Provider's task | No effect | Available | None for `ReadWriteOnce` |
| Ceph, size 3, by host | Repairs itself | Repairs itself, if a spare host exists | Only if you spread copies over three zones | Blocklist, optional |
| Longhorn, 3 replicas | Repairs itself | Repairs itself, if a spare node exists | Only if replicas are in different zones | Not described on the pages I read |
| Mayastor, 3 replicas | Repairs itself | Repairs itself, if a spare pool exists | As Longhorn | NVMe reservations |
| Local and directory | Data lost | Data unreachable or lost | The same | Not needed |

### Features

| Backend | RWX with a file system | Attachment limit | Expansion | Snapshots |
|---|---|---|---|---|
| EBS, Persistent Disk, Azure Disk | No | Yes, per machine type | Yes | Yes |
| NFS CSI driver | Yes | No | Accepted, without effect | A tar archive |
| EFS | Yes | No | Not needed | Not in the driver |
| Ceph RBD | No | None reported | Yes | Yes |
| CephFS | Yes | None reported | Yes | Yes |
| Longhorn | Yes, through an NFS pod | None reported | Yes | Yes |
| Mayastor | No | None reported | Yes | Yes |
| Local PV LVM, ZFS | No | None | Yes | Yes |
| Static provisioner | No | None | No | No |
| local-path, MicroK8s hostpath | No | None | No | No |

### The path of one write

This is my summary of the sections above. It counts the network trips that must happen one after the other before a write is confirmed:

| Backend | Trips in sequence | The narrowest point is usually |
|---|---|---|
| Local | 0 | The disk |
| Longhorn, Mayastor (controller on the pod's node) | 1, to the slowest replica | Network and slowest replica disk |
| Ceph RBD | 2, client to primary, primary to replicas | Network, and disk flushes |
| Cloud block, one zone | At least 1, the inside is not visible | The purchased limit or the machine's limit |
| Cloud block, two or three zones | The same, plus a trip between zones | Latency between zones |
| NFS | 1 or more per operation, also for metadata | Server, and the number of small operations |

A trip count is not a benchmark. It tells you which question to ask when you measure.

## Worked examples

> [!info] How these examples were built
> The numbers come from the vendor limits, defaults and timers quoted in this file. The arithmetic is mine. Nothing was run or measured.

### Example 1: how much data fits on four storage nodes?

Four nodes with one free disk of 4 TiB each give 16 TiB of raw space.

**Ceph, three copies, `failureDomain: host`:**

1. Simple answer: 16 / 3 = 5.33 TiB.
2. But the cluster must survive the loss of one node *and repair itself*. Then 12 TiB raw remain, and Ceph warns at 85%: 12 x 0.85 = 10.2 TiB raw, which is 10.2 / 3 = **3.4 TiB of data**.
3. So in normal operation the alarm belongs at 10.2 / 16 = 64% raw usage, and not at 85%.

**Longhorn, three replicas, on default disks:**

1. By default, 30% of a default disk is reserved: 4 x 0.7 = 2.8 TiB per disk.
2. With an over-provisioning limit of 100%, the *nominal* sizes of all replicas on a disk may add up to 2.8 TiB. For four disks this is 11.2 TiB.
3. Divided by three replicas: **3.73 TiB of nominal volume size**. Snapshots come on top of this in real usage, and nothing is kept free for a rebuild after a node loss.

With a cloud disk, one request for 3.4 TiB gives 3.4 TiB. This difference belongs in every cost comparison.

### Example 2: how many database pods fit on one node?

A StatefulSet uses two EBS volumes per pod, one for data and one for the log. The node is an `m5.xlarge`, with a shared limit of 28 attachments.

1. The primary network interface and two more for pod addresses use 3 slots: 28 - 3 = 25. This is AWS's own example.
2. The root volume of the node is an EBS volume too: 25 - 1 = 24.
3. 24 / 2 = **12 pods**.
4. The pod network plugin adds one more interface: 23 slots, 11 pods. If the CSINode object still says 24, the scheduler places a twelfth pod, and its second volume cannot be attached.

On instances with a dedicated EBS limit, step 4 does not exist.

### Example 3: one node loses power, minute by minute

A pod with an RBD or Longhorn volume runs on `node-b`. The same node also holds a copy of the data. At time 0 the power fails. All settings are defaults.

| Time | Kubernetes | Ceph | Longhorn |
|---|---|---|---|
| About 8 s | | | Engines on other nodes mark their replica on `node-b` as failed and go on without it |
| About 20 to 30 s | | OSDs on `node-b` are reported and marked `down`. Other PGs continue. | |
| 40 to 60 s | Node is marked unreachable | | |
| 340 to 360 s | Pod is deleted, stays in `Terminating` | | |
| About 10 min | | OSDs are marked `out`. Recovery starts. | Longhorn stops waiting for the old replica. Rebuild starts. |
| Later | Still `Terminating` | Data fully replicated again, if there is a fourth node | The same |

The lesson is in the last row. **The storage has healed itself, and the pod is still down.** Neither system tells Kubernetes that the node is off. Somebody must check it and add the taint, or a tool must do it. With Longhorn, the pod deletion policy can do it.

The same table for a local volume is short: from 340 to 360 s on, the pod waits for the return of the node.

### Example 4: what does latency do to a commit?

A database with one writer sends a write, waits for the confirmation, and sends the next one. Then the highest possible rate is 1 divided by the latency.

| Storage | Latency stated by the vendor | Highest rate for one waiting writer |
|---|---|---|
| EBS `io2`, one zone | Under 0.5 ms on average | About 2,000 per second |
| EBS `io2` Multi-AZ, zones 0.4 ms apart | At least 0.9 ms (AWS's estimate) | About 1,100 per second |
| EFS Regional | 2.7 ms, best case | About 370 per second |

The limit of 256,000 IOPS on the first line does not help this writer at all. IOPS limits matter for *parallel* requests. The number of requests that must be in flight is rate times latency: for 10,000 writes per second at 0.9 ms this is 10,000 x 0.0009 = 9.

This is why databases collect several commits into one flush, and why "more IOPS" often changes nothing.

### Example 5: how long is the data at risk?

After a disk of 1 TiB of data is lost, the copies must be made again. At the full speed of a 10 Gbit/s link:

2^40 bytes x 8 / 10^10 bit/s = 880 s, about 15 minutes.

The Ceph guide says 20 minutes, which is more realistic. With 1 Gbit/s it is 2.4 hours in theory and three hours in the guide. During this time a second failure hurts more, and the applications share the network with the repair. This is the real reason for fast networks in storage clusters.

### Example 6: does 99.9% durability need a backup?

An annual failure rate of 0.1% to 0.2% sounds like nothing. With 1,000 `gp3` volumes, it means one or two lost volumes per year on average. The chance of at least one loss in a year is 1 - 0.999^1000 = 63% at the lower rate and 86% at the higher one, if failures are independent. So the answer is yes, and that is before anybody deletes the wrong claim.

## Good practice

- **Choose by failure, then by speed.** Write down what must happen when a disk, a node and a zone are lost. Several backends drop out before any benchmark. (Rule of thumb. Test it by switching off a node in a test cluster.)
- **Do not stack copies without a reason.** A database with three members on storage with three copies writes each byte nine times. For software that replicates itself, use local volumes, `strict-local`, or a class with one replica. (Longhorn documents this for `strict-local`. The multiplication is mine.)
- **But do not take away the last copy by accident.** With one storage copy, the three members must run on three nodes. Enforce it with anti-affinity or topology spread ([[03 - Placement - Affinity, Taints and Topology Spread]]).
- **Use `WaitForFirstConsumer` for zonal and local storage.** (Documented, for example in the EBS driver's parameter guide.)
- **Give storage its own disks.** Not the root disk. (Documented by Longhorn. For Ceph the guide wants separate drives for system and data.)
- **Alert on fullness early.** For Ceph, use the number from example 1. For thin provisioning, alert on the real usage of the pool and not on the sum of the claims. (Rule of thumb.)
- **Measure with your own pattern.** Use small writes with a flush after each one for databases, and large sequential reads for analytics. Measure for longer than the caches and burst credits last. (Rule of thumb.)
- **Keep backups in another system.** A snapshot in the same Ceph cluster or in the same Longhorn replicas is lost together with the original.
- **Rehearse the node failure** with the people who are on call: check the power state, add the taint, watch the volume move, and power cycle the node before the taint is removed.
- **Upgrade storage and cluster separately.** Wait until the replicas are healthy between nodes. (Rook and Longhorn both use PodDisruptionBudgets to enforce this.)
- **Offer few classes with honest names**, such as `local-one-copy` or `block-two-zones`. The name is often all that a user reads. (Rule of thumb.)

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Pod `Pending`, `node(s) didn't match PersistentVolume's node affinity` | Zonal or local volume, and no usable node in that zone or on that host | Add capacity in the zone. For a lost local disk, delete the claim and restore the data. |
| Pod `Pending`, `node(s) exceed max volume count` | Attachment limit reached | More or bigger nodes, fewer volumes per pod |
| Volume stays in attaching, cloud error `AttachmentLimitExceeded` | The reported limit was too high, for example after new network interfaces | Driver with periodic limit updates, or reserve slots (`--reserved-volume-attachments` in the EBS driver) |
| Event `FailedAttachVolume`, `Waiting for detach for volume ...` (older releases wrote `Multi-Attach error`) | An RWO volume is still attached to another node: a rolling update, or a dead node | `Recreate` strategy or a StatefulSet. For a dead node, the procedure in [[03 - CSI and How Storage Drivers Work]]. |
| `ReadWriteMany` claim is rejected by a block driver | A file system was requested on many nodes | Use a network file system, CephFS or a Longhorn RWX volume |
| `rbd image ... is still being used` | Another client still watches the image | Find it. If the node is dead, make sure that it is off. |
| All applications on Ceph stop writing at once | An OSD reached 95%, or PGs fell below `min_size`, or the MONs lost their majority | `ceph status` tells which. Add space or bring OSDs back. Do not lower `min_size` to 1 as a habit: Ceph warns that this risks data loss. |
| Longhorn volume `degraded` for hours | No node meets the placement rules, or no disk has space | Check scheduling conditions and free space of the disks |
| Longhorn replicas fail and rebuild in a loop | One node has a bad disk or network, and Longhorn picks it again | Disable scheduling on that node or disk, then delete the failed replica (Longhorn knowledge base) |
| File system in the pod is suddenly read-only | I/O errors below it, for example lost replicas or a network cut | Repair the storage first, then restart the pod |
| `drain` does not finish on a storage node | The PodDisruptionBudget protects the last copy, or Ceph is still repairing | Wait for healthy replicas. Do not force it. |
| Application hangs without an error on NFS | Server not reachable, `hard` mount | Restore the server |
| Node reports disk pressure, one volume directory is huge | Directory provisioner without a capacity limit | Move the data to storage with real sizes |
| Pod starts with an empty volume after a node was replaced | Local path on a new disk, the node name was reused | Restore from a member or a backup. Use unique paths. |

## Debugging

### Find the layer

1. **Which backend is it?** The provisioner of the class and the `volumeHandle` of the PV name it.

   ```
   kubectl get pvc <claim> -n shop -o jsonpath='{.spec.volumeName}'
   kubectl get pv <volume> -o yaml
   ```

   Look at `spec.csi.driver`, `spec.csi.volumeHandle` and `spec.nodeAffinity`. If there is no `csi` block but `local` or `hostPath`, the data is on one node.
2. **Is it attached, and where?** `kubectl get volumeattachment` shows the node for drivers with an attach step.
3. **Is there a limit?** `kubectl get csinode <node> -o yaml` shows `allocatable.count` for each driver. If it is missing, the scheduler does not count.
4. **What does the backend say?** From here on, Kubernetes knows nothing more:

| Backend | First look |
|---|---|
| Cloud | The state of the disk with the ID from `volumeHandle` in the cloud console, and the metrics of disk *and* machine against their limits |
| NFS | From the node: is the server reachable, and is the export full? |
| Ceph | In the Rook toolbox: `ceph status`, then `ceph health detail`, `ceph osd tree`, `ceph osd df` |
| Longhorn | `kubectl -n longhorn-system get volumes.longhorn.io,engines.longhorn.io,replicas.longhorn.io`, or its user interface. Logs are in the instance-manager pod of the node. |
| Mayastor | `kubectl openebs mayastor get rebuild-history <volume UUID>` and the other `get` commands of the plugin, and the DiskPool objects |
| Local | The disk itself: free space, kernel messages, SMART data |

### Slow storage: whose limit is it?

Compare three numbers over the same minutes: the I/O of the volume, the limit of the volume, and the limit of the machine or disk. If the I/O is far below all limits and each request is slow, the program is waiting for its own confirmations, as in example 4. Then only a shorter path or more parallel work helps.

For replicated storage, look for a rebuild first. It is the most common reason for "suddenly slow". (Rule of thumb.)

### Where the docs and the code differ

| Topic | What the docs say | What the code or another page says | What it means for you |
|---|---|---|---|
| Default volume limits per node | "Node-specific Volume Limits" lists scheduler defaults of 39 for EBS, 16 for Persistent Disk and 16 for Azure Disk | In v1.38.0 the scheduler plugin has only the CSI check (`pkg/scheduler/framework/plugins/nodevolumelimits/csi.go`). The limit is what the driver reports in CSINode. | A driver that reports nothing has no limit |
| Longhorn: lowest Kubernetes version | "Best Practices" (1.13.1): at least v1.21 | "Important Notes" (1.13.1) and `kubeVersion` in the Helm chart: v1.34 | Plan with v1.34 |
| Longhorn: snapshots per volume | "Architecture and Concepts": up to 254 | Settings: 2 to 250, default 250 | Plan with 250 |
| Rook: duration of a fence | "Block Storage Overview": about 3 years | Ceph-CSI v3.18.2 uses 157,784,760 s, about 5 years (`internal/util/cephcmds.go`) | None in practice: remove the fence on purpose, do not wait for it |
| Mayastor: thin provisioning | "I/O Path Description": not supported | "Storage Class Parameters": the `thin` parameter | It is supported. The first page is old. |

## Decision guide

> [!info] This is my own rule of thumb
> It is derived from the properties above. It is not a vendor recommendation. Test the result: switch off a node, fill a disk, restore a backup.

```mermaid
flowchart TD
  A["Do several nodes write to the same directory?"] -->|"yes"| B["In a cloud?"]
  B -->|"yes"| B1["Managed file service: EFS, Filestore, Azure Files"]
  B -->|"no"| B2["CephFS if you run Ceph, otherwise an NFS server or Longhorn RWX for light use"]
  A -->|"no"| C["Does the application replicate its data itself?"]
  C -->|"yes"| D["Local volume or one-copy class, members on different nodes"]
  C -->|"no"| E["In a cloud?"]
  E -->|"yes"| F["Must it survive the loss of a zone without a restore?"]
  F -->|"yes"| F1["Block volume across zones, if the write latency is acceptable"]
  F -->|"no"| F2["Zonal block volume with snapshots"]
  E -->|"no"| G["At least three storage nodes, and people to run storage?"]
  G -->|"yes, small"| G1["Longhorn or Mayastor"]
  G -->|"yes, large or file and object needed"| G2["Ceph with Rook"]
  G -->|"no"| G3["Local volume with frequent backups, or external storage"]
```

| Situation | I would start with | Because | Think again if |
|---|---|---|---|
| Ordinary service in a cloud | The zonal SSD class (`gp3`, Hyperdisk Balanced, Premium SSD v2) | Nothing to operate | Pods are many and small, and the attachment limit decides the node count |
| One database without replication, zone loss must be survived | Block storage across zones | RPO of zero without touching the application | Its commits are sequential and latency-bound (example 4) |
| Kafka, Cassandra, a database with replicas | Local NVMe, or zonal block with one copy | The second copy exists already | Nodes are replaced often, and copying the data back takes too long |
| Shared uploads or content | A managed file service | Real `ReadWriteMany` | The application could use object storage, which is often simpler still |
| Own hardware, three to about ten nodes, block storage only | Longhorn | Easy to understand: whole copies, one engine per volume | One volume is larger than a disk, or total throughput matters |
| Own hardware, many disks, block and file and object | Ceph with Rook | Scales with disks, repairs in parallel, fences | Nobody has time to learn it |
| NVMe on own hardware, latency matters, replication needed | Mayastor or Longhorn V2, after a test | Short path with NVMe over TCP | CPU cores are scarce |
| One node, edge, development | The directory provisioner of the distribution | Works at once | The data matters and there is no backup |

The border of "about ten nodes" is a feeling and not a limit of the software. If two rows fit, take the one with less to operate.

## Checklist

- [ ] For each StorageClass I can say how many copies exist, and in which failure domains.
- [ ] I know what happens to a pod when its node dies, who confirms that the node is off, and how.
- [ ] Fencing is configured where the backend offers it, or the manual procedure is written down.
- [ ] Access modes in the claims match what the driver accepts, and `ReadWriteMany` is used only where files are really shared.
- [ ] Volumes per node are below the attachment limit, with the network interfaces counted.
- [ ] Zonal and local classes use `WaitForFirstConsumer`.
- [ ] There are alerts for fullness of the pool or disk, for degraded volumes and for running rebuilds.
- [ ] After the loss of one node, enough space remains to restore all copies.
- [ ] Nothing important lives only in a directory provisioner or on instance-local disks.
- [ ] Backups are outside the storage system, and one has been restored.
- [ ] The storage project supports the Kubernetes version of the next upgrade.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Who has the data?** For each StorageClass in the cluster, create a claim and a pod, and find out from the PV alone on which node, zone or server the bytes are. Observe which PVs have a node affinity.
2. **Break a size.** Create a claim of 100 MiB on a directory provisioner and write 200 MiB. Do the same on a class with real volumes. Compare what the program sees.
3. **Lose a node.** Run a StatefulSet with replicated storage on three nodes and cut the power of the node with the pod. Write down when the storage reports `degraded`, when the pod is deleted and when the pod runs again. Explain each gap.
4. **Feel the latency.** Write small blocks with a flush after each one, first with one writer and then with sixteen. Compare the two rates on two different classes.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):
- Node-specific Volume Limits: /docs/concepts/storage/storage-limits/
- Node Shutdowns, non-graceful node shutdown: /docs/concepts/cluster-administration/node-shutdown/
- Persistent Volumes: /docs/concepts/storage/persistent-volumes/
- Storage Classes: /docs/concepts/storage/storage-classes/
- Volumes: /docs/concepts/storage/volumes/

Kubernetes source: the GitHub repository `kubernetes/kubernetes` at tag v1.38.0, `pkg/scheduler/framework/plugins/nodevolumelimits/`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`.

AWS (read 2026-12-28, docs.aws.amazon.com):
- Amazon EBS User Guide: Amazon EBS volumes, Amazon EBS volume types, Amazon EBS Multi-AZ volumes, Multi-Attach, Amazon EBS snapshots, Modify an Amazon EBS volume
- Amazon EC2 User Guide: Amazon EBS volume limits for Amazon EC2 instances
- Amazon EFS User Guide: How Amazon EFS works, Amazon EFS performance specifications, Features, Quotas
- The GitHub repository `kubernetes-sigs/aws-ebs-csi-driver` at tag v1.70.0: `docs/parameters.md`, `docs/multi-attach.md`, `docs/faq.md`, `docs/options.md`, `docs/install.md`, `pkg/driver/controller.go`, `pkg/cloud/cloud.go`
- The GitHub repository `kubernetes-sigs/aws-efs-csi-driver` at tag v4.0.1: `docs/README.md`, `pkg/driver/node.go`, `deploy/kubernetes/base/csidriver.yaml`

Google Cloud (read 2026-12-28, cloud.google.com):
- Compute Engine: Choose a disk type, Persistent Disk, Google Cloud Hyperdisk overview, Share disks between instances, About synchronous disk replication
- Google Kubernetes Engine: GKE persistent volumes and provisioning. Filestore: Access Filestore instances with the Filestore CSI driver.
- The GitHub repository `kubernetes-sigs/gcp-compute-persistent-disk-csi-driver` at tag v1.30.1: `README.md`, `pkg/gce-pd-csi-driver/node.go`, `pkg/gce-pd-csi-driver/utils.go`

Microsoft Azure (read 2026-12-28, learn.microsoft.com):
- Select a disk type for Azure IaaS VMs, Redundancy options for Azure managed disks, Share an Azure managed disk across VMs, Overview of Azure Disk Storage, Expand Virtual Hard Disks on a Linux VM
- Azure Kubernetes Service: Use Container Storage Interface (CSI) Drivers, Create and Manage Persistent Volumes with Azure Disks
- The GitHub repositories `kubernetes-sigs/azuredisk-csi-driver` at tag v1.36.4, `pkg/azureutils/azure_disk_utils.go`, and `kubernetes-sigs/azurefile-csi-driver` at tag v1.35.11, `pkg/azurefile/azurefile.go`

NFS: the GitHub repository `kubernetes-csi/csi-driver-nfs` at tag v4.13.6, `README.md`, `docs/driver-parameters.md`, `pkg/nfs/controllerserver.go`. Linux manual page `nfs(5)` at man7.org (read 2026-12-28).

Rook and Ceph:
- The GitHub repository `rook/rook` at tag v1.21.5, `Documentation/`: Prerequisites, Storage Architecture, Block Storage Overview, Filesystem Storage Overview, Ceph CSI Drivers, CSI Configuration, Monitor Health, Ceph Upgrades, Rook Upgrades. `design/ceph/ceph-managed-disruptionbudgets.md`.
- The GitHub repository `ceph/ceph` at tag v21.2.2, `doc/`: Architecture, Hardware Recommendations, Pools, Placement Group States, Configuring Monitor/OSD Interaction, RBD Exclusive Locks, RBD Snapshots, CephFS Quotas, CephFS client eviction, CephFS standby. Defaults in `src/common/options/`.
- Ceph Releases, docs.ceph.com/en/latest/releases/ (read 2026-12-28)
- The GitHub repository `ceph/ceph-csi` at tag v3.18.2: `README.md`, `docs/design/proposals/non-graceful-node-shutdown.md`, `internal/rbd/controllerserver.go`, `internal/rbd/rbd_attach.go`, `internal/util/cephcmds.go`

Longhorn:
- Documentation 1.13.1 in the GitHub repository `longhorn/website` (branch `master`, 2026-12-28): Architecture and Concepts, Best Practices, Data Engine Comparison, Important Notes, Node Failure Handling, Data Locality, Volume Recovery, ReadWriteMany (RWX) Volume, Volume Expansion, Volume Size, Settings, Storage Class Parameters, Sharding Storage, Node Maintenance and Kubernetes Upgrade Guide. Knowledge base: Handling Persistent Replica Failures via Node or Disk Isolation.
- The GitHub repositories `longhorn/longhorn`, `chart/`, and `longhorn/longhorn-manager`, `csi/`, both at tag v1.13.1

OpenEBS:
- Documentation 4.6 in the GitHub repository `openebs/website` (branch `main`, 2026-12-26): Release Notes, Data Engines, Prerequisites, Local PV guides, and for Mayastor High Availability, Replica Rebuilds, Resize, Create DiskPool(s), I/O Path Description, Storage Class Parameters, KubeVirt RWX
- The GitHub repositories `openebs/openebs` at tag v4.6.2, `charts/Chart.yaml`, `openebs/mayastor` at tag v2.12.2, `doc/design/ha-failover.md`, and `openebs/mayastor-control-plane` at tag v2.12.2, `control-plane/csi-driver/`

Local storage:
- The GitHub repository `kubernetes-sigs/sig-storage-local-static-provisioner` at tag v2.10.0: `README.md`, `docs/`
- The GitHub repository `rancher/local-path-provisioner` at tag v0.0.39: `README.md`, `provisioner.go`
- K3s documentation, Volumes and Storage, in the GitHub repository `k3s-io/docs` (read 2026-12-28)
- MicroK8s documentation, Addon: Hostpath Storage, microk8s.io (read 2026-12-28, last updated three years ago according to the page)

## Self-check questions

1. A team says: "Our data is safe, Longhorn keeps three replicas." Name three events against which this does not help.
2. A pod with an RBD volume was on a node that lost power 30 minutes ago. Ceph reports all PGs `active+clean`. Why can the pod still not be running?
3. Why do block storage drivers accept `ReadWriteMany` only with `volumeMode: Block`?
4. A Ceph pool with size 3 and `failureDomain: host` runs on exactly three storage nodes. One node is lost for good. What works, what does not, and what happens if a second one fails?
5. A node of an older AWS type can take 28 attachments, but only 24 data volumes fit. Where are the other four, and why may the number change?
6. You move a database from a zonal `io2` volume to a Multi-AZ one with the same IOPS setting. Commits per second fall. Why, and what does not help?
7. Why can it be right to use storage with *no* second copy for a database?
8. A claim of 5 GiB on `local-path` holds 40 GiB. How is that possible, and who may suffer?

> [!success]- Answers
> 1. Wrong deletions and software bugs are copied to all replicas. The loss of the cluster, or of a zone if all replicas are in it, takes all copies. Snapshots of type `snap` are lost with the volume, so they do not help either. A backup outside does.
> 2. Ceph has repaired the *data*. The pod is a matter of Kubernetes: it hangs in `Terminating`, and the volume is still attached to the dead node, until the node returns or somebody confirms that it is off, for example with the `out-of-service` taint.
> 3. Ordinary file systems such as ext4 and XFS keep caches and metadata that only one kernel may change. Two nodes would destroy them. With a raw device, the application or a cluster file system takes over the coordination.
> 4. I/O continues with two copies, because `min_size` is 2. The pool stays degraded, because no third host exists for the third copy. If a second node fails, the affected PGs have one copy left, which is less than `min_size`, and I/O stops. The data is not lost as long as the last copy is intact.
> 5. Network interfaces, local NVMe disks and the root volume use the same slots. In the example, three interfaces and the root volume take four. The pod network plugin can add interfaces while the node runs.
> 6. Each write now waits for the other zone as well. A single waiting writer is limited by latency, so more provisioned IOPS do not help. More parallel writes, or grouping commits, do.
> 7. If the database keeps its own replicas on other nodes, the second copy exists already. Another one below it costs latency, network and space. It is right only if the members are on different nodes and a member can be rebuilt in acceptable time.
> 8. The provisioner creates a directory and does not enforce the size. Everything else on that file system suffers: other volumes, and perhaps images, logs and pods, when the kubelet reports disk pressure and evicts.

**Next:** [[06 - Running Stateful Workloads]]
