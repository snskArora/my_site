#kubernetes #operations

# Running Clusters

> [!abstract] What you will learn
> - What must exist before a cluster runs its first pod, and what kubeadm does for you and leaves to you.
> - Which certificates a cluster has, how they are renewed, and what fails when one expires.
> - How to prepare the operating system, the kernel and the resource reservations of a node.
> - Which parts of a control plane need a majority, and what clients see when one part fails.
> - In which order to upgrade, which versions may run together, and where the way back ends.
> - How to back up and restore a cluster, and what goes wrong when the API returns to an older state.
> - Which limits a growing cluster meets first, and where its money goes.
> - What lifecycle tools and distributions add to kubeadm.

This part is for the people who build and operate clusters. It starts with a cluster assembled piece by piece, continues with kubeadm, certificates and node setup, and then covers the long life of a cluster: availability, upgrades, recovery, growth and cost. It ends with a survey of the tools and distributions that take over some of this work. It assumes the component map in [[03 - Cluster Architecture]]. Some files also rely on [[Kubernetes/07 Internals/_landing]], above all the etcd and node files, and link to the exact place. If a cloud provider runs your control plane, the files on nodes, upgrades, recovery, scale and cost still matter to you.

## Reading order

1. [[01 - Bootstrapping a Cluster by Hand]]: which files, keys and processes does a cluster need, and in which order? How do you know that each step worked?
2. [[02 - Building a Cluster with kubeadm]]: what does each phase of `kubeadm init` and `kubeadm join` do? How does a new machine know that it has reached the right cluster?
3. [[03 - Cluster PKI and Certificates]]: which certificate expired, and what does that break? Who renews it?
4. [[04 - Node Operating System, Kernel and Runtime Setup]]: which kernel settings does a node need, and who changes them? How much should you reserve for the system?
5. [[05 - High Availability Control Planes]]: what do three machines protect against, and what do they not? Why do two zones not help?
6. [[06 - Upgrades, Version Skew and API Deprecations]]: what do you upgrade first? What can you still undo?
7. [[07 - Backup, Restore and Disaster Recovery]]: what is not in an etcd snapshot? What happens to pods and volumes when the API goes back in time?
8. [[08 - Scale Limits and Performance]]: which limit will you meet first? Is one large cluster better than several small ones?
9. [[09 - Cost and Efficiency]]: what do you really pay for? Why do smaller requests sometimes save nothing?
10. [[10 - Cluster Lifecycle Tools and Distributions]]: which gaps of kubeadm does each tool close? How do the distributions differ from upstream?

The first three files belong together. [[01 - Bootstrapping a Cluster by Hand]] explains what each certificate, flag and object is for. [[02 - Building a Cluster with kubeadm]] explains who creates them and when. [[03 - Cluster PKI and Certificates]] follows the certificates through their whole life (a PKI, or public key infrastructure, is the system of authorities, certificates and keys). [[04 - Node Operating System, Kernel and Runtime Setup]] can be read on its own. [[06 - Upgrades, Version Skew and API Deprecations]] uses the kubeadm file. [[05 - High Availability Control Planes]] and [[07 - Backup, Restore and Disaster Recovery]] are two halves of one subject: the first is about surviving a loss, and the second about what replication cannot repair. [[08 - Scale Limits and Performance]] and [[09 - Cost and Efficiency]] draw on many other parts, and are best read when you know those mechanisms.

On a first pass, read [[02 - Building a Cluster with kubeadm]], [[06 - Upgrades, Version Skew and API Deprecations]] and [[07 - Backup, Restore and Disaster Recovery]]. Go back to [[01 - Bootstrapping a Cluster by Hand]] when you want to know why a step exists. Leave [[08 - Scale Limits and Performance]] until your cluster grows, and [[10 - Cluster Lifecycle Tools and Distributions]] until you choose a tool. Do not leave [[03 - Cluster PKI and Certificates]] too long: in a kubeadm cluster, the control plane certificates last one year by default.

## You are ready to move on when…

- You can list, in order, what must exist before a node becomes `Ready`, and say why it waits for a network plugin.
- You can say what kubeadm does not do, and who does it in your cluster.
- You can name the three certificate authorities of a kubeadm cluster, and say which certificates renew themselves.
- You can find out which kernel settings a node runs with, and who changed them.
- You can explain why the number three comes from etcd and not from the API server.
- You can put the components in upgrade order, and explain why nothing may be newer than the API server it talks to.
- You can list what you need besides an etcd snapshot to restore a cluster, and you have a plan to test the restore.
- You can explain why replication does not protect you from a deleted namespace.
- You can tell a hard limit from a soft one, and explain why the rate of change usually hurts before size does.
- You can explain the gaps between provisioned, requested and used capacity, and say who can close each one.

## Where this part connects

- [[Kubernetes/01 Foundations/_landing]] introduces the components that this part installs.
- [[Kubernetes/07 Internals/02 etcd/_landing]] explains the database behind the availability and recovery files.
- [[Kubernetes/07 Internals/04 Nodes/_landing]] explains the kubelet and the runtime that node setup prepares.
- [[Kubernetes/03 Networking/_landing]] covers the network plugin, cluster DNS and load balancers that a new cluster still needs.
- [[Kubernetes/04 Storage/_landing]] covers volume snapshots, and backups of stateful applications.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] covers the autoscalers that decide how many nodes you pay for.
- [[Kubernetes/06 Security/_landing]] covers hardening of the finished cluster.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] covers what to watch in a running cluster, and what to do when it breaks.

**Next:** [[01 - Bootstrapping a Cluster by Hand]]
