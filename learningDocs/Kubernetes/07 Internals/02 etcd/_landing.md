#kubernetes #internals

# etcd

> [!abstract] What you will learn
> - How etcd elects a leader, replicates a log and decides that a write is done.
> - How the write-ahead log, the multi-version store and the database file work together, and why a crash between them loses nothing.
> - What compaction and defragmentation each do, and why the database file never shrinks by itself.
> - Which keys Kubernetes stores, who compacts them, and how a revision becomes a `resourceVersion`.
> - How many members to run, how fast their disks must be, and how to replace a member safely.
> - Which metrics to watch, and how to recover when the space quota is reached.

etcd is the database that stores every Kubernetes object. This sub-part has two files: one about how etcd works inside, and one about how Kubernetes uses it and how you operate it. Both describe etcd v3.7.3, the version that kubeadm v1.38 installs. They assume that you know what the API server stores and why, from [[Kubernetes/01 Foundations/_landing]]. The theory of consensus and of crash recovery is in [[47 - State Replication, Consensus and Storage Protocols]] and [[49 - Durable State - Write-Ahead Logs and Crash Recovery]].

## Reading order

1. [[01 - etcd Internals - Raft, MVCC and bbolt]]: when exactly is a write safe? What happens when a leader dies, a disk stalls or the network splits?
2. [[02 - etcd for Kubernetes - Data, Sizing and Operations]]: how large will the database become, and how fast must its disk be? How do you replace a member without losing the quorum?

The first file explains the mechanisms, and the second one applies them. The second file repeats what it needs, so you can read it alone. If a rule in it seems arbitrary, such as defragmenting after compaction or removing a dead member before adding a new one, the reason is in the first file or follows from its account of the quorum.

On a first pass, operators should read [[02 - etcd for Kubernetes - Data, Sizing and Operations]] and leave [[01 - etcd Internals - Raft, MVCC and bbolt]] for later. If a cloud provider runs your control plane, the Summary of each file is enough to begin with.

## You are ready to move on when…

- You can calculate the quorum for a number of members, and say how many failures the cluster survives.
- You can explain which disk write a client waits for, and which one happens later in the background.
- You can explain why a slow disk can make a leader lose its role.
- You can tell compaction from defragmentation, and say which of the two makes the file smaller.
- You can describe what happens to the whole cluster when one member's file reaches the space quota, and how to recover.
- You can explain why the order of removing and adding members matters.
- You can name the metrics that show disk latency and database size.

## Where this part connects

- [[Kubernetes/07 Internals/01 API Server/_landing]] covers the only component that normally talks to etcd, and the cache in front of it.
- [[Kubernetes/08 Running Clusters/_landing]] covers high availability layouts, snapshots and restore, and the limits of large clusters.
- [[Kubernetes/06 Security/_landing]] covers encryption of the stored data, and protection of etcd itself.
- [[Kubernetes/07 Internals/03 Controllers/_landing]] is the next sub-part, about the programs that react to what is stored.

**Next:** [[01 - etcd Internals - Raft, MVCC and bbolt]]
