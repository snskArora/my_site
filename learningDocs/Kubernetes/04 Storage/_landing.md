#kubernetes #storage

# Storage

> [!abstract] What you will learn
> - Where every byte that a container writes ends up, and which event deletes it.
> - How a claim finds or creates a volume, and what happens to the data when the claim is deleted.
> - Which component makes each call to a storage driver, and in which order a volume is created, attached and mounted.
> - What happens to a volume when its node dies, and which ways out are safe.
> - How snapshots, clones and restores work, and why a snapshot is not yet a backup.
> - What a volume physically is on cloud disks, network file systems, Ceph, Longhorn and local disks, and how each one fails.
> - How to run a database in a cluster: placement, failover, backup, performance and maintenance.

This part covers data, from a scratch directory that disappears with its pod to a replicated database that must survive a dead machine. It starts with volumes inside a pod, then explains persistent volumes and the drivers behind them, then compares storage systems, and finally puts the pieces together for stateful applications. It assumes [[Kubernetes/01 Foundations/_landing]] and the pod and its lifecycle from [[Kubernetes/02 Workloads/_landing]]. For the last file you also need [[05 - StatefulSets]] and [[10 - Disruptions, Eviction and Graceful Shutdown]].

## Reading order

1. [[01 - Volumes and Ephemeral Storage]]: what survives a container restart, and what survives the pod? Which check evicts a pod that writes too much?
2. [[02 - Persistent Volumes, Claims and Storage Classes]]: which volume does a claim get, and when? What happens to the data when the claim is deleted?
3. [[03 - CSI and How Storage Drivers Work]]: which program makes each call to the driver? Why is a volume stuck after its node died?
4. [[04 - Volume Snapshots, Clones and Data Sources]]: when is a snapshot ready to use? In which cases do you silently get an empty volume?
5. [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]: who keeps the copies of your data? Which part of the recovery is yours?
6. [[06 - Running Stateful Workloads]]: does this database belong in the cluster, and in which form? How long is it down when a node dies?

The first three files form a chain. [[01 - Volumes and Ephemeral Storage]] shows how a volume appears in a pod. [[02 - Persistent Volumes, Claims and Storage Classes]] adds storage that outlives the pod. [[03 - CSI and How Storage Drivers Work]] explains who does the work behind a claim, through CSI, the Container Storage Interface. [[04 - Volume Snapshots, Clones and Data Sources]] reuses the split between claim and volume, and the same drivers. [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] and [[06 - Running Stateful Workloads]] both depend on what the CSI file says about a dead node, so read that section even if you skip the rest of it.

On a first pass, read [[01 - Volumes and Ephemeral Storage]] and [[02 - Persistent Volumes, Claims and Storage Classes]]. They are enough for most application teams. Add [[06 - Running Stateful Workloads]] before you put a database into a cluster, and [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] when you choose storage. The CSI and snapshot files can wait until you operate a driver, or until a volume is stuck.

## You are ready to move on when…

- You can say, for each kind of volume, whether its data survives a container restart and whether it survives the pod.
- You can explain why `sizeLimit` on a disk-backed `emptyDir` is not a quota, and why `hostPath` is a security decision.
- You can explain the difference between `Immediate` and `WaitForFirstConsumer`, and why the second one involves the scheduler.
- You can say what each reclaim policy does to the disk, and which one dynamic provisioning uses by default.
- You can list the four steps of a volume's way to a pod, who calls each one, and in which order they are undone.
- You can explain why Kubernetes waits when a node with an attached volume dies, and what a person has to confirm.
- You can tell a crash-consistent copy from an application-consistent one, and say why replication and snapshots do not replace a backup.
- You can explain the difference between moving the volume and moving the role, and what each needs before a failover is safe.

## Where this part connects

- [[Kubernetes/02 Workloads/_landing]] covers StatefulSets, configuration volumes and disruption budgets.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] explains how volume topology and limits take part in choosing a node.
- [[Kubernetes/06 Security/_landing]] covers file ownership, SELinux labels and the protection of Secrets.
- [[Kubernetes/07 Internals/03 Controllers/_landing]] explains finalizers and volume protection, and [[Kubernetes/07 Internals/04 Nodes/_landing]] explains what happens when a node fails.
- [[Kubernetes/08 Running Clusters/_landing]] covers backup and restore of the whole cluster, and what unused disks cost.

**Next:** [[01 - Volumes and Ephemeral Storage]]
