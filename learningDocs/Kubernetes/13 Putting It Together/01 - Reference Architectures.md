#kubernetes #operations

# Reference Architectures

> [!abstract] What you will learn
> - How to go from requirements to a cluster design, starting with the failure that the design must survive.
> - A small cluster for one team, worked through completely: what to accept, and what never to skip, also at home or at an edge site.
> - A production cluster over three zones for many services, with the arithmetic for quorum, spare capacity, addresses and failover times.
> - A platform for many tenants and several clusters: when a namespace is enough, when a control plane or a cluster of its own is needed.
> - For each design, what it does *not* protect against, and the signal that tells you to move to the next one.
> - Which decisions are expensive to change later, and why.
> - How to review an existing cluster against these designs.

## Summary

The other files of this book explain mechanisms. This one puts them together. It introduces no new mechanism, and it repeats an explanation only where a decision needs it.

A design is a list of answers to one question: **what must keep working when something breaks, and what may stop?** The answer decides how many copies you need, where they stand, and how much of the machinery in this book you should leave out. Every part that you add has to be upgraded, monitored and understood at night.

| | **A. Small cluster** | **B. Production cluster over three zones** | **C. Platform** |
|---|---|---|---|
| Users | One team | Many services, one organisation | Many teams, and some tenants you do not trust |
| Must survive | One machine, or nothing but a restore | One machine during an upgrade window, one whole zone | One zone, one region, one bad change, one hostile tenant |
| Control plane | 3 stacked nodes, or 1 node with a tested restore | Managed, or 3 stacked nodes in 3 zones | One for each cluster, plus a management cluster |
| Tenancy | None | Namespaces for teams | Namespaces by default, own control plane or own cluster on defined signals |
| Largest risk that remains | The site, and the people | A cluster-wide mistake | The shared tools: Git, the identity provider, the management cluster |
| Leave out | Service mesh, policy engine, node autoscaler | Second cluster for availability inside one region | A stretched cluster, automatic failover of data |

Four ideas return in all three designs:

1. **Failure domains come before replicas.** Three copies in one zone do not survive the zone.
2. **Copies are not a backup.** A deletion reaches every copy.
3. **The slowest support table sets your version.** The network plugin, the storage and the operators decide which Kubernetes version you can run.
4. **A few decisions are for life.** Address ranges, the network plugin, the shape of the datastore, the tenancy model and your own API types deserve most of the thinking on the first day.

> [!info] What is fact and what is judgement in this file
> **All choices in this file are my own synthesis: rules of thumb, not recommendations of the Kubernetes project.** Each one has a reason and a way to test it. The facts behind them come from the linked files of this book, where their sources and versions are given, or from the official documentation, which is then marked **Documented**. The clusters are invented. Sizes and loads are assumptions, and the calculations are mine. Nothing was run on a cluster. Facts about products and prices are those of 2026-12-28, as in the linked files.

## Terms used here

Terms that are not listed here have the meaning from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]].

| Term | One plain sentence |
|---|---|
| Failure domain | A group of things that can fail together: a machine, a rack, a zone, a region. |
| Quorum | The majority of etcd members that must confirm each write. |
| CNI plugin | The network plugin: the software that gives pods addresses and connects them (Container Network Interface). |
| CIDR | A range of addresses written as a first address and a prefix length, such as `10.244.0.0/16`. |
| CRD | CustomResourceDefinition, an object that adds a new kind to the API. |
| RBAC | Role-based access control, the authorizer that decides from roles and bindings who may do what. |
| OIDC | OpenID Connect, the protocol with which a company login vouches for a person. |
| CEL policy | A ValidatingAdmissionPolicy or MutatingAdmissionPolicy: a rule in the Common Expression Language that runs inside the API server. |
| KMS | Key management service, an outside service that keeps the main encryption key. |
| PDB | PodDisruptionBudget, a limit on how many pods a drain may remove at once. |
| HPA, VPA | The Horizontal and the Vertical Pod Autoscaler: they change the number of pods, or their size. |
| GitOps | A controller in the cluster keeps applying what is written in a Git repository. |
| RPO, RTO | How much of the newest data may be lost, and how long the recovery may take. |
| VIP | Virtual IP, an address that moves from one machine to another. |
| Stacked | The layout in which each control plane node also runs one etcd member. |

## How to use the designs

Work through a design in this order. The order matters, because each step limits the next one.

```mermaid
flowchart TD
  R["1. Requirements: users, data, promises"] --> F["2. Which failure must it survive, and how fast?"]
  F --> D["3. Failure domains: machines, zones, regions"]
  D --> L["4. Decisions for life: addresses, network plugin, datastore, tenancy"]
  L --> V["5. Version: what do all support tables allow?"]
  V --> O["6. The rest: exposure, storage, security, delivery"]
  O --> T["7. Test the failure from step 2"]
  T -- "the test fails" --> D
```

Three rules for reading the tables:

- The column "Why, and why not the others" gives the alternatives and the reason why they lose *in this design*. Another design can reach the opposite answer.
- The column "Test" is part of the decision. A choice that nobody has tested is a hope.
- Where the choice is "leave it out", that is a decision too. Write it down, with the signal that would change it.

### The version falls out of the support tables

This book describes Kubernetes v1.38.0. On 2026-12-28, a production cluster with the usual add-ons could not run it with everybody's support. Take the add-ons of your design, and find the versions that *all* of them name. The numbers are from the linked files:

| Component | Kubernetes versions it names | Source |
|---|---|---|
| Calico v3.33.1 | 1.35 to 1.37 | [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]] |
| Cilium v1.20.6 | 1.33 to 1.36 | The same |
| Longhorn v1.13.1 | 1.34 or later needed, tested up to 1.36 | [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] |
| Rook v1.21.5 | 1.32 to 1.37 | The same |
| CloudNativePG v1.31.0 | 1.35 to 1.37 | [[06 - Running Stateful Workloads]] |
| KEDA 2.21 | 1.34 to 1.36, tested | [[05 - Autoscaling Pods - HPA, VPA and KEDA]] |
| Kyverno v1.20.0 | 1.34 to 1.37 | [[10 - Policy Engines - Kyverno and Gatekeeper]] |
| Argo CD v3.6 | 1.34 to 1.37 | [[03 - GitOps and Progressive Delivery]] |
| cert-manager v1.22.0 | 1.34 to 1.38 | [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]] |

- Calico, CloudNativePG, Kyverno, Argo CD and cert-manager together: the highest common version is **1.37**.
- Replace Calico with Cilium, or add Longhorn or KEDA: it falls to **1.36**.

What that costs is time. Version 1.36 reaches its end of life on 2027-06-28 and 1.37 on 2027-10-28 ([[06 - Upgrades, Version Skew and API Deprecations]]). Counted from 2026-12-29, that is 181 days or 303 days until you must have moved. This agrees with that file's rule of thumb to stay one minor version behind the newest.

> [!warning] A version that nobody lists is not a version that fails
> It means that nobody promises that it works. If you accept that, write down who accepted it. And because this book describes v1.38.0, check defaults and feature stages again for the version that you run.

## Design A: a small cluster for one team

### Requirements

| Question | Answer in this design |
|---|---|
| Who uses it | One team of a few people who trust each other. They are also the operators |
| What runs | Some web services, a few small databases, internal tools |
| Where | One zone, one server room, one flat, or one shop |
| Promise | Best effort in working hours. An outage of an hour is a nuisance, not a disaster |
| Data | A few volumes matter. Losing an hour of changes is acceptable, losing everything is not |
| Must survive | The loss of any one machine, with people asleep. The loss of the site by a restore |
| May stop | Everything, when the site has no power or network |

The scarce resource is not hardware. It is the attention of the people. So the design removes parts wherever it can.

```mermaid
flowchart TB
  U["Users"] --> L["Layer 2 address from MetalLB"]
  K["kubectl, nodes: api.example.com"] --> V["VIP for the API servers"]
  subgraph S["One site"]
    subgraph N1["node-1"]
      A1["control plane, etcd"]
      W1["workloads"]
    end
    subgraph N2["node-2"]
      A2["control plane, etcd"]
      W2["workloads"]
    end
    subgraph N3["node-3"]
      A3["control plane, etcd"]
      W3["workloads"]
    end
    A1 --- A2
    A2 --- A3
    A1 --- A3
  end
  L --> W1
  L --> W2
  V --> A1
  V --> A2
  V --> A3
  G["Git, outside"] --> S
  S --> B["Backups, another place"]
  P["Probe, outside"] --> L
```

### Decisions: the base

All rows are rules of thumb.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| Control plane and etcd | **Three nodes, stacked**, that also run the workloads. Remove kubeadm's control plane taint | Three members survive one loss. *Two* nodes are worse than one, because both are needed ([[05 - High Availability Control Planes]]). External etcd needs twice the hosts. Separate control plane nodes would be safer: [[03 - Cluster Architecture]] advises against ordinary workloads on them in production, because a pod that exhausts memory or disk can take etcd down. Here that would double the hardware, so reservations and memory limits have to do the job | Cut the power of one node. Fill the memory of one node with a test pod |
| API address | A **DNS name** as `controlPlaneEndpoint` from the first `init`, pointing at a VIP held by keepalived with HAProxy, or by kube-vip | It cannot be added later in a supported way. A fixed address of one node ends the availability of the API with this node | Power off the node that holds the VIP |
| Node pool and system | **One pool, equal machines.** On your own hardware, an image-based system such as Talos, or a small distribution such as k3s. kubeadm if the team wants to see every part | The guide in [[10 - Cluster Lifecycle Tools and Distributions]] gives these three answers for a small team, for the edge and for learning. A managed service loses here only if the site must work alone or the hardware exists already. In a cloud it is the first choice also for a small team | Rebuild one node from nothing, and measure the time |
| Pod network | The plugin that your distribution brings, **if it enforces NetworkPolicy**. Otherwise Calico | Flannel alone enforces no policy, and the objects would be stored and ignored. k3s adds a policy controller to Flannel. Cilium does more than this team can use | A forbidden connection must fail |
| Service data plane | `kube-proxy`, with the mode written down | Replacing it adds a dependency that you must debug. The default mode will change in a later version, so state it ([[05 - kube-proxy and the Service Data Plane]]) | Read the mode in the configuration of kube-proxy |
| Exposure | **One Gateway or ingress controller**, on one address from MetalLB in layer 2 mode | BGP needs routers that speak it. A load balancer for each Service wastes addresses. New work starts with the Gateway API, because Ingress is frozen ([[08 - Ingress]]) | Power off the node that announces the address |
| DNS | CoreDNS with 2 replicas on different nodes, and a PDB | kubeadm creates no PDB, and its spread is only a preference ([[07 - Cluster DNS and Service Discovery]]) | Drain a node while a client resolves names |
| Storage | **Local volumes for data that can be rebuilt or that the application replicates.** Longhorn if a single-copy application must return on another node | Ceph needs people who learn it. Replicated storage alone gives no automatic failover: the volume stays attached to a dead node until somebody confirms that it is off. With three nodes there is also no fourth one on which a lost copy could be rebuilt ([[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]) | Power off the node with the volume, and follow your own procedure |
| Databases | One replica with tested backups, if an hour of outage is acceptable | An operator with three members recovers in about a minute, but it is one more thing to know. Take it for the one database that hurts ([[06 - Running Stateful Workloads]]) | Restore the database, and query it |

> [!warning] One label stops external traffic in this layout
> kubeadm puts the label `node.kubernetes.io/exclude-from-external-load-balancers` on every control plane node, and MetalLB honours it. If all nodes are control plane nodes, no node is left to announce an address. Remove the label ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]).

### Decisions: security

All rows are rules of thumb.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| People | A credential for each person, bound with RBAC. An OIDC login if you already have a provider, otherwise client certificates that last hours or days | A shared `admin.conf` cannot be taken back, and certificates cannot be revoked ([[02 - Authentication]]). A login server only for this cluster is more work than it saves. It must not run *in* the cluster without a second way in | Remove a person, and see how long access lasts |
| Workloads | One ServiceAccount for each application. No token mounted where the API is not used | `default` is used by every pod that names no account ([[04 - Service Accounts and Workload Identity]]) | List the bindings, and name the application behind each |
| Admission and policy | Built-in only: Pod Security Admission, and two or three CEL policies | A policy engine is a webhook in the write path. In a small cluster its pods can be on the node that just died | Send an object that must be refused |
| Pod security | `baseline` enforced, `restricted` as warning, in every namespace. `privileged` only in the namespaces of node agents | A namespace without a label restricts nothing ([[06 - Pod Security - Security Contexts and Pod Security Standards]]) | List namespaces without the `enforce` label |
| Sandboxing | None. User namespaces (`hostUsers: false`) for images that insist on root | The team runs its own code. gVisor and Kata Containers answer a threat that this design excludes ([[07 - Sandboxing and Runtime Security]]) | Ask: does anybody run code from strangers here? If yes, this row changes |
| Secrets | **SOPS or Sealed Secrets** in Git, plus encryption at rest with a local key (`secretbox`) | An external store is one more server. A KMS in the same building creates a circle at a cold start, because the API servers need it before they can read Secrets. A local key protects the backups only if it is not stored with them ([[08 - Secrets Management and Encryption at Rest]]) | Read a Secret from a restored snapshot |
| Images | Pinned by digest, from a registry *outside* the cluster | A registry inside is a circle: its own image would have to come from somewhere. Signature checks need a webhook and an emergency procedure, so leave them to the pipeline ([[09 - Image and Supply Chain Security]]) | Start the cluster from cold, with the registry reachable only from outside |

### Decisions: operation

All rows are rules of thumb.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| Pod autoscaling | Fixed replica counts. An HPA only where the load really changes. A VPA in mode `Off` for better requests | On a fixed set of machines, more pods only move the shortage | Compare requests with use once a quarter |
| Node autoscaling | None | There is nothing to order. In a cloud, a fixed small group is easier to reason about | - |
| Quotas | A LimitRange with defaults for memory and CPU. A quota for the namespace in which people experiment | Quotas between friends are bureaucracy, but one runaway Job can still fill all nodes | Start a Job with 500 pods |
| Observability | One small metrics system with short retention, logs in one place, and **one probe that runs somewhere else** | A monitoring system inside the cluster is silent when the cluster is dead ([[02 - Metrics and Monitoring]]) | Switch the cluster off. Who is told? |
| Delivery | GitOps with Argo CD or Flux, one repository | `kubectl apply` from laptops leaves nothing to rebuild from. GitOps is the cheapest disaster recovery that this team will ever practise | Delete a namespace that holds no data |
| Backup | etcd snapshot every hour, the keys apart from it, and a dump of each database. All of it leaves the site | Snapshots of volumes on the same disks are lost with the disks | Restore everything on a borrowed machine, once a year |
| Upgrades | Three times a year or less, but **at least once a year**. One node at a time. Add-ons first, if one release supports both versions | kubeadm's control plane certificates live for one year, and an upgrade renews them ([[03 - Cluster PKI and Certificates]]). A cluster that nobody touches for a year stops working | Read the end dates of the certificates |
| Cost | Few machines, no reserve except one node | The largest cost is the time of the team | Count the add-ons that nobody can explain, and remove one |

### The numbers

**Quorum.** Three members need floor(3 / 2) + 1 = 2. One may fail, and *during maintenance of one node none may fail*. In the simple model of [[05 - High Availability Control Planes]] (each node is unavailable 1% of the time, the zone 0.1%), one node gives 98.90%, which is 96 hours of outage per year. Two nodes give 97.91% (183 hours), and three nodes in one zone 99.870% (11.4 hours). The model compares layouts. It is not a promise.

**Room on a node.** Assume 4 CPUs and 16 GiB, of which the kernel reports 15.5 GiB = 15,872 MiB.

| Step | CPU | Memory | From |
|---|---|---|---|
| Capacity | 4,000m | 15,872 MiB | Assumed |
| `maxPods` 40, at 10 pods for each core | | | The threshold min(110, 10 x cores) in [[08 - Scale Limits and Performance]] |
| `kubeReserved` | -100m | 15 x 40 + 500 = -1,100 MiB | The pod-based formula of GKE in [[04 - Node Operating System, Kernel and Runtime Setup]]. CPU rounded up by me |
| `systemReserved` | -100m | -512 MiB | My choice, to be measured |
| Hard eviction | | -500 MiB | As in the example of the same file |
| **Allocatable** | **3,800m** | **13,760 MiB** | |
| Control plane pods | -650m | -2,048 MiB | kubeadm requests 250m + 200m + 100m + 100m ([[02 - Building a Cluster with kubeadm]]). The memory is my assumption, because the static pods carry almost no memory request |
| **Left for DaemonSets and workloads** | **3,150m** | **11,712 MiB** | |

One of three nodes may fail, so all requests together must fit on two: 2 x 3,150m = **6,300m** and 2 x 11,712 = **23,424 MiB**. That is two thirds of the total. The scheduler does not know this limit. You have to watch it.

**Addresses.** `10.244.0.0/16` with a `/24` for each node is enough for 2^(24-16) = 256 nodes ([[01 - The Network Model and CNI]]). Size is no problem here. **Overlap** is: home and office networks like private ranges too, and kubeadm's default Service range, `10.96.0.0/12`, covers `10.96.0.0` to `10.111.255.255`. Choose three ranges that differ from every network you may ever connect, including the VPN.

**Failover, default timers, one node loses power:**

| What | Time | From |
|---|---|---|
| etcd elects a new leader | 0.8 to 1.9 s | [[05 - High Availability Control Planes]] |
| The API address moves | About 3.6 s with keepalived, 13 to 24 s with kube-vip in ARP mode | The same |
| The Service address moves | About 5 to 7 s with MetalLB in layer 2 mode and 3 nodes | [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] |
| Dead pods leave the Services | 40 to 60 s. Longer if the leading controller manager was on this node | [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |
| Replacements for Deployments | 340 to 360 s, or 100 to 120 s with `tolerationSeconds: 60` | The same |
| A database with one replica on network storage | Never by itself. About 650 to 670 s if a person needs 10 minutes to verify that the machine is off, and then sets the out-of-service taint | [[06 - Running Stateful Workloads]] |

**Backup.** A snapshot every 60 minutes that is safe after 1 minute gives a worst loss of 60 + 1 = 61 minutes of API changes ([[07 - Backup, Restore and Disaster Recovery]]). Whatever is in Git is not lost at all.

### One machine, at home or at an edge site

One node is a legitimate design if you say clearly what it is: a server that is restored, not a cluster that survives. The differences:

- **Accept:** every reboot is an outage. No drain is possible, because the pods have nowhere to go. A PDB that allows no disruption only blocks your own maintenance.
- **Datastore:** etcd with one member, or SQLite, which k3s uses by default. A k3s server on SQLite cannot get a second server until the data is converted to embedded etcd ([[10 - Cluster Lifecycle Tools and Distributions]]). If you may grow to three nodes, decide this first.
- **Storage:** the directory provisioner of the distribution is a sound choice, together with a backup that has been restored at least once.
- **Shutdown:** configure graceful node shutdown, and connect it to the battery supply if there is one. An announced shutdown lets databases stop in order. It is off until the periods are set ([[10 - Disruptions, Eviction and Graceful Shutdown]]).
- **Edge:** a site must work while its line to the centre is cut. Running pods do not need the control plane, but a *reboot* without a line needs images on the node and no outside KMS. With many sites, the question is no longer the cluster but the fleet: use pull-based delivery, one definition for all, and treat the sites as in design C.

[[02 - MicroK8s - What Differs]] describes another small distribution.

### What never to skip

You can leave out nearly everything in this book for a small cluster, but not these. Each costs minutes on the first day, and each has no repair afterwards.

1. **A copy of the datastore, the keys and the volumes in another place, restored once.** The keys are the certificate authorities, the service account key and the encryption key.
2. **All manifests in Git.**
3. **A DNS name for the API, and address ranges that overlap with nothing.**
4. **A date for the next upgrade,** before the certificates and the version expire.
5. **Requests and memory limits on every container, and reservations on every node.** Your etcd lives there.
6. **Pod Security labels on every namespace,** and `super-admin.conf` away from the machines.
7. **One check from outside** that calls a person.

### What it does not protect against

- **The site.** Fire, theft, a dead switch, a long power cut. Only the restore helps.
- **Two problems at the same time.** During maintenance, the reserve is zero.
- **Noisy or compromised workloads.** A container that breaks out is on a control plane node, next to etcd.
- **A mistake with wide rights.** All of you are administrators.
- **The absence of the one person who knows it.**

### Signals to move on

| Signal | Move to |
|---|---|
| Somebody outside the team loses money or sleep when it is down | B |
| Requests stay above two thirds of the capacity | A larger A first. B if it must also survive a zone |
| A maintenance window is no longer acceptable | B, or five members |
| A second team wants access, and you hesitate to give it | B, with namespaces and quotas |
| You have three such sites and change them by hand | The fleet part of C |

## Design B: a production cluster over three zones

### Requirements

| Question | Answer in this design |
|---|---|
| Who uses it | Several teams of one organisation. They trust each other's intentions, not each other's mistakes |
| What runs | About 300 Deployments, 1,500 pods at the peak, some databases |
| Peak requests | 240 CPUs and 960 GiB of memory, DaemonSets not included |
| Where | One region with three zones, in a cloud or in three rooms with independent power and network |
| Promise | Users should not notice the loss of a machine. The loss of a zone may cost errors for about a minute |
| Data | Databases lose at most seconds. The recovery of a deleted namespace takes less than an hour |
| Must survive | Any one node *while another one is upgraded*. Any one zone, at peak load, without ordering new machines |
| May stop | Deployments of new versions, for some minutes. Everything, if the region fails |

"Without ordering new machines" is deliberate. When a zone fails, all other customers want machines in the remaining zones too.

```mermaid
flowchart TB
  U["Users"] --> LB["External load balancer, all zones"]
  subgraph R["One region"]
    subgraph Z1["zone a"]
      C1["API server, etcd"]
      G1["gateway proxy"]
      W1["9 workers"]
      D1[("database member")]
    end
    subgraph Z2["zone b"]
      C2["API server, etcd"]
      G2["gateway proxy"]
      W2["9 workers"]
      D2[("database member")]
    end
    subgraph Z3["zone c"]
      C3["API server, etcd"]
      G3["gateway proxy"]
      W3["9 workers"]
      D3[("database member")]
    end
    C1 --- C2
    C2 --- C3
    C1 --- C3
  end
  LB --> G1
  LB --> G2
  LB --> G3
  O["Outside: Git, registry, secret store, monitoring probe"] --> R
  R --> B["Backups in another account or region"]
```

### Decisions: the base

All rows are rules of thumb. "Self-managed" marks what matters only if no provider runs your control plane.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| Control plane and etcd | **Managed service** if you run in one cloud. **Self-managed: three stacked nodes, one in each zone**, that run nothing else | **Documented:** at least three zones if availability is important. Two zones do not help, because one always holds the majority. External etcd needs six machines. Five members are recommended by the documentation for production. I start with three, if a lost node can be replaced within hours and if work stops when one is missing. Choose five (2 + 2 + 1) if a failure during an upgrade must not stop the API ([[05 - High Availability Control Planes]]) | Stop one node for maintenance, then cut the power of a second one, in a test cluster |
| API load balancer | Self-managed: a redundant balancer that checks `/readyz` every 5 s, takes a server out after 2 failures, and closes its connections | A TCP check keeps a server without etcd in rotation for 70 to 85 s. The defaults of an AWS Network Load Balancer react in about 30 to 70 s. If the API servers use a shared KMS, decide about `?exclude=kms-providers`, because an outage of the KMS fails the check on all servers at once | Stop one etcd member, and count failed requests |
| Node pools | **One pool for each zone**, same machine type, 16 CPUs and 64 GiB. A second set only for databases or special hardware | One pool over all zones cannot promise a node in the zone of a volume ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]). Small nodes pay more for DaemonSets, large ones lose more when they fail | Calculate the share of overhead and of one lost node |
| Operating system | An image with a version: the provider's node image, or an immutable system. Nodes are **replaced, not repaired** | Hand-made nodes drift apart, and nobody can rebuild them ([[04 - Node Operating System, Kernel and Runtime Setup]]) | Delete a random node every month |
| Pod network | The provider's plugin in a cloud. Otherwise **Calico or Cilium**. Routed without a tunnel where the network allows it | Flannel has no policy. Between Calico and Cilium decide by what your team can debug at night, then by features. In the cloud, a foreign plugin costs you support ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]) | Follow one lost packet with the tools of the plugin, before you choose it |
| Service data plane | `kube-proxy` in the mode `nftables` if all kernels are 5.13 or newer, otherwise `iptables`. A plugin's replacement if you chose the plugin for it | `ipvs` is deprecated. `nftables` updates cost less, and it is the planned default | Compare sync times on a few nodes first |
| Exposure | **Gateway API**, one shared Gateway owned by the platform team, a listener or hostname for each team. A cloud load balancer in front, that sends directly to pods or checks nodes quickly | Ingress is frozen, and ingress-nginx is retired. A load balancer for each Service costs money, addresses and attention. A mesh as entry brings the whole mesh ([[09 - The Gateway API]]) | Drain a node with a proxy under load. Count errors |
| East-west traffic | Plain Services with `trafficDistribution: PreferSameZone` where the traffic is large. **No mesh** until two of its jobs are needed | A mesh is worth it for authenticated encryption between many services, with a team that owns it ([[11 - Service Mesh]]) | Write down which need it meets, and the smaller answer |
| DNS | CoreDNS, at least 3 replicas, one in each zone, with a PDB. Replicas follow the size of the cluster | Two replicas can be in one zone. An HPA on CPU reacts when DNS is already slow | Cordon a zone, and restart CoreDNS |
| Storage classes | Two: a default with `Delete`, and `database` with `Retain`. Both zonal, `WaitForFirstConsumer`, expandable | `Immediate` creates the disk in a zone where the pod perhaps cannot run. Block storage over several zones costs write latency, so keep it for the software that cannot replicate | Delete a test claim of each class, and follow the disk |
| Stateful workloads | A managed database outside, if one fits. Otherwise an operator with **three members in three zones**, hard rules for node and zone, a spare node in each zone | A single member with a network volume waits for a person. Two members have no majority. The operator needs a named owner ([[06 - Running Stateful Workloads]]) | Power off the node of the primary |

### Decisions: security

All rows are rules of thumb.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| People | OIDC login from the company provider, groups bound with RoleBindings in namespaces. Two emergency credentials in a safe, with an alert on their use | Certificates cannot be revoked. `cluster-admin` for all is a wait for the first mistake. If the login provider is down, you need the second way in | Remove a person from the group, and use `kubectl auth can-i` with their groups |
| Workloads | One ServiceAccount for each application. **Workload identity federation** for cloud services. A unique, public issuer URL | Stored cloud keys do not expire. kubeadm's default issuer cannot be used for federation ([[04 - Service Accounts and Workload Identity]]) | Search all Secrets for cloud keys |
| Admission and policy | **CEL policies first.** A policy engine only for what they cannot do: scans of stored objects, generated objects, image signatures | A policy inside the API server cannot be down. An engine with `failurePolicy: Fail` is part of the control plane: 3 replicas in 3 zones, short timeout, `kube-system` and its own namespace excluded ([[05 - Admission Control, Webhooks and CEL Policies]]) | Scale the engine to zero, and list what stops |
| Pod security | `restricted` enforced for new namespaces, `baseline` for old ones with a date. The version pinned. `seccompDefault: true` on all nodes | `baseline` everywhere is easier and stays for ever. Starting with `restricted` costs least on an empty cluster | A dry run of the stricter level reports nothing |
| Sandboxing | Only for services that parse hostile input | Everywhere, it costs performance and compatibility | Compare latency and memory with and without it |
| Network policy | Default-deny in every namespace for ingress. Egress in a second step. DNS allowed on UDP and TCP | Egress on the first day breaks things that nobody knew about ([[10 - Network Policies]]) | A test set with connections that must fail |
| Secrets | An **external store**, with the External Secrets Operator. Encryption at rest with KMS v2 | Encrypted files in Git work, but rotation and audit are easier in a store. The operator still creates ordinary Secrets, so encryption at rest stays necessary ([[08 - Secrets Management and Encryption at Rest]]) | Rotate one password, and measure when the last pod has it |
| Supply chain | Digests in all templates, images from one registry, scanned and signed in the pipeline. Enforcement at admission after a phase of warnings | Enforcement without practice stops your own emergency fix. The registry must be available in all zones ([[09 - Image and Supply Chain Security]]) | Push an unsigned image to a test namespace |

### Decisions: operation

All rows are rules of thumb.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| Pod autoscaling | HPA for stateless services, with `minReplicas` set for the loss of a zone. VPA in mode `Off` for recommendations. KEDA for queues | An HPA and a VPA must not act on the same metric. Autoscaling is too slow for a failure: capacity must stand there already ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]) | Remove a third of the pods at peak load |
| Node autoscaling | **One** autoscaler: Karpenter where your provider has it, otherwise Cluster Autoscaler with one group for each zone. The minimum of each zone holds the reserve, or placeholder pods do | Without a minimum, it removes exactly the reserve that you need for a zone. Karpenter does not wait by default (`consolidateAfter: 0s`), so set some minutes, and `limits` | Take one zone away at the quietest hour, and again at the peak. Do the replacements fit without new nodes? |
| Quotas and fairness | ResourceQuota and LimitRange in every namespace. Three or four priority classes. The default settings of API Priority and Fairness | Without quotas, the first runaway Job takes the reserve. More priorities than people can order are noise ([[04 - Priority and Preemption]]) | Ask two people which of two classes wins |
| Observability | Metrics, logs, exported events and the **audit log**, all stored outside the cluster. Alerts on symptoms, and on the silent faults: Leases, certificates, etcd size, webhooks | Events are gone after an hour, and audit is off by default in a kubeadm cluster. An alerting system inside dies with the cluster ([[03 - Events, Audit Logs and Tracing]]) | Search for yesterday's warnings. Stop the monitoring, and see who notices |
| Delivery | GitOps, with one identity for each team. Automatic to staging, a pull request to production. Canaries only for services with enough traffic | A pipeline with administrator rights is the most valuable target in the company. A canary without traffic is a slow rollout ([[03 - GitOps and Progressive Delivery]]) | Release a version that is broken on purpose |
| Backup | Git, plus the backup of each database with its log, plus Velero for volumes and objects that neither covers. Self-managed: an etcd snapshot every 30 minutes | With a managed control plane there is usually no access to etcd, so the snapshot does not exist. A snapshot is also too blunt for one deleted namespace ([[07 - Backup, Restore and Disaster Recovery]]) | One question for each kind of state: from where does it come back? |
| Upgrades | A **staging cluster with the same add-ons** first. Then production, one minor version behind the newest, three times a year. Nodes replaced zone by zone, after one canary node for a day | In-place upgrades keep old configuration. One upgrade in a year works but collects the removals of three releases ([[06 - Upgrades, Version Skew and API Deprecations]]) | Upgrade staging under a copy of the load |
| Cost controls | A written reserve of one third, low-priority work inside it, quotas on load balancers and expensive storage, a cost report for each namespace | An unwritten reserve looks like waste and is removed. Charging before showing starts an argument about the model ([[09 - Cost and Efficiency]]) | Explain the idle share of last month in one sentence |

### The numbers

**Quorum.** Three members, one in each zone. A zone takes one member, two remain, and that is the quorum of 2. In the same model as above, three nodes in three zones give 99.964%, or 3.2 hours per year. For clients that go through a load balancer with 99.9%, it is 0.99964 x 0.999 = about 99.86%. The balancer is now the weaker part.

**Workers.** The example node of [[04 - Node Operating System, Kernel and Runtime Setup]] has 16 CPUs and 64 GiB, and offers 15,600m and 60,940 MiB after reservations. Assume DaemonSets with 500m and 1,024 MiB on each node.

| Step | CPU | Memory |
|---|---|---|
| Left for workloads on one node | 15,100m | 59,916 MiB |
| Peak requests | 240 CPUs | 960 GiB = 983,040 MiB |
| Nodes that must *survive* | 240 / 15.1 = 15.9, so 16 | 983,040 / 59,916 = 16.4, so **17** |
| In two zones | | 17 / 2 = 8.5, so 9 in each zone |
| **Total** | | **3 x 9 = 27 workers** |

Check after the loss of a zone: 18 nodes offer 271.8 CPUs and 1,078,488 MiB, more than the peak. In normal times, memory requests fill 983,040 / 1,617,732 = 61% of the 27 nodes. That is below the limit of (N - 1) / N = two thirds for three zones ([[09 - Cost and Efficiency]]).

More checks:

- *Pods for each node:* 1,500 / 27 = 56, and 1,500 / 18 = 84 after a zone loss. With 8 DaemonSet pods (assumed) that is 92, below `maxPods` of 110.
- *Overhead:* DaemonSets take 0.5 of 16 CPUs, about 3%. One lost node is 1 / 27, about 4% of the capacity. Both are below the 10% that the cost file uses as a rule of thumb.
- *With two zones* the same promise needs 17 nodes in each, 34 in total. The third zone is cheaper, not only safer.
- *One more node* is needed at each step of an upgrade if you want the zone reserve to stay complete. Add it first, then drain.

**Addresses.** Suppose that 200 nodes is the largest size you can imagine. [[08 - Scale Limits and Performance]] suggests planning for twice that. A `/16` with `/24` blocks ends at 256 nodes, so take a `/15`: 2^(24-15) = **512** blocks. For Services, a `/20` has 4,094 addresses, enough for more than ten times the 300 Deployments. kubeadm's default `/12` works too, but it blocks a large part of the private address space of the company. If the plugin gives pods addresses of the cloud network, this calculation is different: see [[01 - EKS - What Differs]].

**etcd.** The example with 1,000 nodes and 30,000 pods in [[02 - etcd for Kubernetes - Data, Sizing and Operations]] reaches 71% of the default quota of 2 GiB. This cluster is far smaller. The quota is not the risk here. The disk is: measure that the 99th percentile of the flush time is below 10 ms.

**Replicas and targets.** With an even spread over three zones, the loss of one raises the load of each remaining pod by the factor 3 / 2 = 1.5.

- To survive a zone at exactly 100% use, the target may be at most 1 / 1.5 = 67%.
- If load can also grow by 40% before new pods are ready, both factors multiply: 1 / (1.5 x 1.4) = 48%.

So a service that must not slow down at all in a zone failure runs at about half of its requests. Most services do not need that. Decide it for each class of service, because it is your largest cost.

**Upgrades.** With the 6 minutes for each node of the upgrade file, 27 nodes one at a time need 162 minutes. Three at a time inside one zone need 9 rounds, 54 minutes.

> [!warning] Low priority and Cluster Autoscaler
> [[04 - Priority and Preemption]] uses -1000 as an example value for work that may be interrupted. Cluster Autoscaler ignores pods with a priority below -10 by default: they neither order a node nor keep one. That is right for batch work that only fills the reserve. It is wrong for placeholder pods that should *hold* the reserve. Give those exactly -10 ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

**Recovery.** The example in [[07 - Backup, Restore and Disaster Recovery]] has the same shape: snapshots every 30 minutes and safe after 1 minute lose at most 31 minutes of API changes, databases with a log archive lose about 5 minutes, and a lost control plane needs about 81 minutes, more than half of it for people. If you promise less than an hour, the restore of a namespace must come from Git and from Velero, not from etcd.

### A workload that uses the design

The cluster can only offer three zones. Each workload must use them. This is `web` with the settings that matter for a zone failure:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          nodeTaintsPolicy: Honor
          labelSelector:
            matchLabels:
              app: web
          matchLabelKeys: ["pod-template-hash"]
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app: web
          matchLabelKeys: ["pod-template-hash"]
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
          resources:
            requests: {cpu: 500m, memory: 512Mi}
            limits: {memory: 512Mi}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web
  namespace: shop
spec:
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app: web
```

- `nodeTaintsPolicy: Honor` lets replacements start in the two remaining zones. With the default, `Ignore`, the dead zone still counts, and the replacements stay `Pending` in the middle of the outage ([[03 - Placement - Affinity, Taints and Topology Spread]]).
- `spec.replicas` is missing on purpose, because an HPA owns it. In production, the image is named by digest.
- The PDB helps in a drain. It does nothing in a zone failure, because taint-based eviction does not ask it ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

### What it does not protect against

- **A cluster-wide mistake.** A bad webhook, a wrong ClusterRole, a full etcd, a failed upgrade: three zones have one API.
- **The region.** You have a restore, not a failover.
- **Errors in the first minute.** After the loss of a node or a zone, the cluster believes in the dead pods for 40 to 60 s or longer. Only clients with short timeouts and retries hide this.
- **A hostile tenant.** Namespaces separate mistakes. They do not separate kernels.
- **Wrong data.** Replication copies a wrong `DELETE` to all three zones.
- **Shared dependencies outside:** the login provider, the registry, the secret store, the KMS, DNS.

### Signals to move on

| Signal | Move to |
|---|---|
| A contract or the business demands survival of a region, *and* the data can be in two regions | C, with a second cluster |
| You are afraid of cluster upgrades | First a better staging cluster. Then a second production cluster |
| A tenant needs its own CRD versions, webhooks or Kubernetes version | C, a control plane for this tenant |
| Strangers run their own code | C, own nodes and own cluster |
| A shared component reaches a limit after the usual repairs | Split along a line that exists already: product, team, environment |
| "Every team should have its own cluster" | None. Ask which failure it protects against |

## Design C: a platform with many tenants and several clusters

### Requirements

| Question | Answer in this design |
|---|---|
| Who uses it | 40 teams of one organisation. Three of them need their own versions of CRDs. One product runs code that customers upload |
| What runs | Everything. Some services are critical and must survive a region |
| Where | Two regions with three zones each |
| Promise | Critical services come back within minutes after the loss of a region. Data loses seconds. One tenant cannot stop another |
| Must survive | Everything in B. One region. One bad change to the platform. A customer who tries to break out |
| May stop | Self-service functions of the platform, for hours. Less critical services in a lost region, until the restore |
| The operators | A platform team. The product that it runs is the platform |

Three separate problems hide in this list: *isolation*, *blast radius* and *regions*. One tool does not solve all three.

```mermaid
flowchart TB
  GIT["Git: one definition, one overlay for each cluster"]
  M["Management cluster: Cluster API, inventory"]
  FD["Front door: DNS with health checks"]
  subgraph R1["Region 1, three zones"]
    P1["prod-1: 40 teams in namespaces"]
    V1["virtual control planes for 3 teams, own nodes"]
    X1["untrusted-1: customer code, sandboxed"]
  end
  subgraph R2["Region 2, three zones"]
    P2["prod-2: the same teams"]
    X2["untrusted-2"]
  end
  N["nonprod: receives every change first"]
  P1 --- V1
  GIT -- "wave 1" --> N
  GIT -- "wave 2" --> P2
  GIT -- "wave 3" --> P1
  M -- "creates and repairs machines" --> R1
  M --> R2
  M --> N
  FD --> P1
  FD --> P2
  P1 -- "database replication" --> P2
```

### The tenancy decision

This is the first decision, because all others depend on it. It follows the chart in [[11 - Multi-Tenancy]], applied to the three kinds of tenants, and it is a rule of thumb like the rest:

| Tenant | Mistakes, greed, hostility? | Boundary | Why not the others |
|---|---|---|---|
| 37 ordinary teams | Mistakes and greed | **One namespace, or a few, for each team** in a shared cluster | A cluster for each team costs a control plane, add-ons and a reserve each. The example in [[09 - Cost and Efficiency]] needs 20 nodes for ten small clusters and 9 for one |
| 3 teams with their own CRDs | Mistakes and greed, but they need their own cluster-scoped objects | **A virtual control plane**, on dedicated nodes if they are noisy | There is only one set of CRDs in a cluster. No setting changes that. A full cluster gives more than they need |
| Customers who upload code | Hostility | **Separate clusters, with a sandboxed runtime, and no credentials in common** | A virtual control plane with shared nodes shares the kernel. Its own documentation says that shared nodes are no boundary for untrusted tenants |

*Test:* act as a tenant of each kind. Try to read another namespace, to choose a high priority, to reach another tenant's pod, and to fill the API. Repeat it after each change of the platform.

### Decisions: the base

All rows are rules of thumb. Where a row says "as B", the reasons are those of design B.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| Clusters | **Independent clusters with shared delivery.** One production cluster in each region, one for non-production, one or more for untrusted code, one for management | A **stretched cluster** over regions keeps the blast radius, waits a round trip for each write, and still dies with a bad upgrade. A **federation control plane** moves workloads by program and is the largest dependency ([[05 - Multi-Cluster Kubernetes]]) | Delete one small cluster, and rebuild it from Git |
| Control planes and etcd | As B in each cluster. Cluster API or a managed service creates them | A platform that builds clusters by hand has as many designs as clusters. The management cluster is not in the path of traffic. If it fails, nobody repairs or scales, but everything runs. It opens every cluster, so isolate it and back it up ([[10 - Cluster Lifecycle Tools and Distributions]]) | Switch the management cluster off for a day |
| Automatic repair | Machine health checks **with a limit**, for example 40% | The default limit of Cluster API is 100%. A network fault then replaces every machine | Cut the network between the nodes and the API, in a test cluster |
| Node pools | A general pool for each zone. Pools with a taint *and* a label for tenants with special needs. The label uses the prefix `node-restriction.kubernetes.io/` | A toleration alone sends nobody to a node, and a label that a node can set itself is no security control | Create a pod of tenant A with the toleration of tenant B |
| Pod network | **One plugin in all clusters**, with cluster-wide policy above the tenants. Unique ranges in all clusters | A default-deny that the tenant can overrule is a suggestion. ClusterNetworkPolicy or the plugin's own cluster-wide policy has precedence | As a tenant, add a policy that allows everything |
| Between clusters | **Gateways or public names first.** A flat network or the Multi-Cluster Services API only inside a set of clusters with equal trust | A flat network joins the failure domains. The weakest member sets the level of security for all | Cut the link. Which services notice? |
| Exposure | One Gateway for each tenant group, owned by the platform. DNS with health checks in front of the regions | In a shared Ingress, any team can claim any host name. DNS is slower than anycast but does not tie you to one provider | Ask for a host name that belongs to another team |
| DNS | As B, plus replicas for the query load. Accept that tenants can look up each other's Service names, or restrict it | Names are not secrets | - |
| Storage | One class for each *back end that is really separate*. Reclaim policy `Delete` for tenants, `Retain` in the class for databases | A second class with the same parameters separates only the accounting. A retained volume can carry data to the next tenant | Claim a volume by name from another tenant |
| State across regions | **The database replicates, asynchronously. One region has the primary. A person decides about the failover** | No cluster tool replicates volumes for you. Writing in both regions needs an application that handles conflicts, or a round trip for each write. An automatic decision cannot tell a dead region from a cut link | A planned switch in both directions, twice a year |

### Decisions: security

All rows are rules of thumb.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| People | One login provider for all clusters. Bindings delivered from Git with the tenant | Separate accounts for each cluster are never removed completely | Remove one person. Check every cluster |
| Workloads | A **unique issuer URL for each cluster**, registered automatically wherever it must be trusted | In a replacement cluster, this entry is what people forget during an incident | Build a new cluster, and start a pod that needs cloud storage |
| The tenant template | One template in Git: Namespace with labels, quotas, LimitRange, network policies, and the RoleBinding **last** | The dangerous tenant is the one that lacks one object | List tenant namespaces without a quota or a policy |
| Admission and policy | CEL policies for what the standards do not check: priority class, tolerations, `nodeName`, runtime class, host names. A policy engine for scans and generated objects | These fields let one tenant hurt another. Check `UPDATE` too, because tolerations can be added later | Try each of them as a tenant |
| Pod security | `restricted` for all tenants. A sandboxed runtime is *required* by policy in the clusters for customer code | An optional sandbox is left out by the one tenant who needs it | A pod without the runtime class is refused |
| Secrets | A store with one area for each tenant. Encryption at rest in each cluster, with its own key | etcd has one encryption configuration for all namespaces, so there is no key for each tenant. With one KMS key for all clusters, one deletion ends everything | Try to read the area of another tenant with your own workload |
| Supply chain | Signatures enforced for platform components and critical services. Allowed registries for each tenant | Push rights to a repository are deployment rights | Move a tag in the registry, and see what happens |

### Decisions: operation

All rows are rules of thumb.

| Area | Choice | Why, and why not the others | Test |
|---|---|---|---|
| Autoscaling | As B. In addition, critical services keep enough **running** replicas in each region for the traffic of both | During a region failure, everybody orders machines | Take one region out of DNS at peak time |
| Quotas and fairness | Quotas with **object counts**, custom resources included. An own priority level for tenants in API Priority and Fairness. One priority for all, and one lower class | A quota without counts leaves etcd open. By default, tenants share a level with your platform controllers | Create objects in a loop until something says no. What says it? |
| Observability | Collect in each cluster, view in one place *outside the regions*. The cluster name on every series and line. Tenants see only their own data | Prometheus has no tenants for reading, so a proxy or separate instances must filter. A dead cluster sends no alert: alert on silence | Stop one cluster's collector |
| Delivery | GitOps that **pulls**: an agent in each cluster. One identity for each tenant. Waves: non-production, then one region, then the other | One central controller with keys for all clusters is a single prize. Two clusters that get a change in the same minute are one blast radius | Look at the last five changes: how long was the first cluster alone with them? |
| Backup and recovery | As B in each cluster. Warm or active second region for critical services, backup and rebuild for the rest | Two regions for everything doubles the bill for services that may wait a day | Rebuild a non-critical service in the other region |
| Upgrades | Clusters one after another, a week apart. For a large step, a **new cluster** and a move of the traffic | In place, there is no way back after the first writes. With a new cluster, the old one is the way back, for stateless services | Replace the non-production cluster completely, once a year |
| Cost controls | A cost report for each tenant with a written rule for shared cost. Quotas that match a budget. Every cluster has an owner and a reason | A cluster without a reason lives for ever | List clusters by requests. Ask the owner of the smallest one |

### The numbers

**Addresses for all clusters.** The design has 6 clusters: management, non-production, two for production, two for untrusted code. Plan 16 slots. Give each a `/15` for pods (512 nodes) and a `/20` for Services:

- Pods: 16 = 2^4 blocks of `/15` make a **`/11`**, for example `10.128.0.0/11`. Cluster *n*, counted from 0, gets `10.(128 + 2n).0.0/15`.
- Services: 16 blocks of `/20` make a **`/16`**, for example `10.160.0.0/16`. Cluster *n* gets `10.160.(16n).0/20`.

The last cluster, *n* = 15, has pods in `10.158.0.0/15` and Services in `10.160.240.0/20`. Nothing overlaps, and one line in a table reserves a range. This costs nothing on the first day.

**How many tenants fit into etcd?** The example in [[11 - Multi-Tenancy]] allows 100 ConfigMaps and 100 Secrets of up to 1 MiB for each tenant: 200 MiB at worst. With a quota of 8 GiB: 8,192 / 200 = 40.96. The 40 teams of this design would need 8,000 of the 8,192 MiB, without counting pods or old revisions. With 50 of each, the worst case is 100 MiB, and 40 teams reach 4,000 / 8,192 = 49%. So the counts in the tenant template follow from the number of tenants:

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: tenant-budget
  namespace: team-a
spec:
  hard:
    requests.cpu: "10"
    requests.memory: 40Gi
    limits.memory: 60Gi
    pods: "100"
    count/configmaps: "50"
    count/secrets: "50"
    services.loadbalancers: "0"
    services.nodeports: "0"
```

A real template also limits storage, Services, Jobs and every custom resource that a tenant can create.

**Shares of the API server.** One API server has 600 seats by default. A level for tenants with 30 shares, added to the default 245, gets ceil(600 x 30 / 275) = 66 seats on each server. With `borrowingLimitPercent: 100` it may borrow the same amount again. If all 40 tenants send as much as they can, each gets 66 / 40 = 1.65 seats, or at most 132 / 40 = 3.3. That is a fair minimum and not a good service, so the level needs a check when tenants are added ([[04 - API Priority and Fairness]]).

**How many workers for the quotas?** 40 teams with 40 GiB of requests each make 1,600 GiB = 1,638,400 MiB. With the node of design B (59,916 MiB), that is 27.3, so 28 nodes.

| What must be survived with all quotas fully used | Calculation | Workers |
|---|---|---|
| One node | 28 + 1 | 29 |
| One zone of three | 28 / 2 = 14 in each zone | 42 |

The multi-tenancy file asks for the first, and the cost file calculates the second. They answer different questions. A shared cluster over three zones that promises the quota *also during a zone failure* needs 42. If you choose fewer, tell the tenants that a quota is a ceiling and not a reservation.

**The loss of a region.** With two equal regions, the survivor carries twice its load. To stay at 80%, each may run at only 80% x (2 - 1) / 2 = **40%** before. With three regions it is 53%. From the failover example in [[05 - Multi-Cluster Kubernetes]]:

| Part | Time |
|---|---|
| Users reach the other region: checks every 10 s, 3 failures, DNS lifetime of 60 s | 22 to 97 s |
| Enough capacity | 0 if it was running, else minutes |
| Writes: a person decides, fences the old primary, promotes the new one | Minutes to an hour |
| Lost transactions at 200 per second and a delay of 2 s | Up to 400 |

Report the largest number. If the business needs writes within seconds, this design is wrong, and the *application* must change first.

### What it does not protect against

- **The shared tools.** Whoever controls Git, the login provider, the registry or the management cluster controls everything. These now deserve the strictest rules of all.
- **A mistake in the common definition.** Waves give you time to see it. They do not stop a fault that shows only after two weeks.
- **Two copies of one decision.** A CronJob in two clusters runs twice. A Lease protects only inside one cluster.
- **Data that diverges** after a promotion while the old region was still alive.
- **A vulnerability in the sandbox,** or in the control plane of a shared cluster.
- **Unclear responsibility.** The platform team repairs the platform. Who repairs `web` at night is not answered by any diagram.

### Signals that you have outgrown it, or that it is too much

| Signal | What to do |
|---|---|
| The platform team spends most of its time on upgrades | Fewer clusters, fewer add-ons, or managed services |
| Nobody dares to switch off a region in a test | The second region is not protection yet. Fix that before you add a third |
| Most clusters hold one small team | Merge them. Go back to B for these teams |
| Teams build their own clusters beside the platform | Ask what they could not get. A platform without a legal way to ask for more is avoided |
| A regulation demands separate operation, not only separate clusters | A separate installation with separate people |

## What changes as you grow

The same area seen across the designs. Read a row from left to right to see what you will have to rebuild.

| Area | A | B | C | Hard step |
|---|---|---|---|---|
| Failure domain | Machine | Zone | Region | A to B: machines and data must move into three zones |
| Reserve in normal times | One third (one of three nodes) | One third (one of three zones) | 60% for services that run in two regions | B to C: money |
| Dead node | A person acts for databases | Operators act, new machines come by themselves | The same | A to B: replicated databases |
| Access | Everybody is administrator | Groups in namespaces | A template for each tenant | A to B: taking rights away |
| Policy | Labels and a few rules | Rules, then an engine | Rules that tenants cannot change | B to C: old exceptions |
| Secrets | In Git, encrypted | External store | Store with an area for each tenant | A to B: rotation of everything once |
| Delivery | One repository | One identity for each team | Waves over clusters | B to C: overlays that really are equal |
| Upgrade | Evening work | Staging first | Fleet, one after another | None, if you practise |
| People | Part of a job | A few who are on call | A product team | A to B: somebody is on call |

Two observations. The step from A to B is a **new cluster**, not a change of the old one: addresses, zones and roles are all different. And the step from B to C keeps the clusters of B. It adds clusters beside them. So if B is well built, C is mostly organisation.

## Decisions that are expensive to change later

Most settings in Kubernetes can be changed with a restart. These cannot, or only with work on every pod, every client or every tenant. The grouping is mine.

| Decision | What stands in the way later | What is possible | Choose so |
|---|---|---|---|
| **Pod range and block size** | `spec.podCIDRs` of a node is immutable. All nodes get blocks of one size, and there is one range for each address family. `kubeadm upgrade` does not support a change ([[01 - The Network Model and CNI]]) | Some plugins with their own address management can add ranges. Otherwise a new cluster | Twice the largest number of nodes you can imagine. No overlap with any network, including future clusters |
| **Service range** | **Documented:** replacing the default range is "a complex operation". All Services must be created again, also `kubernetes.default`. With kubeadm, the DNS address is the 10th of the range and stands in the configuration of every kubelet, and the first address is in the API server's certificate | *Extending* is easy: add a ServiceCIDR object, no restart needed ([[04 - Services and EndpointSlices]]). On EKS the range is fixed | Large enough, but without covering the company network |
| **Address families** | The families are fixed by a flag of the API server. **Documented:** changing the primary family is even more complicated than replacing the range | Adding a second family, with changes to many components | Decide about IPv6 before the first `init` |
| **Cluster domain** | It is in every kubelet's configuration and so in every pod's `resolv.conf`, in the Corefile, in a name of the API server's certificate, and in kubeadm's default token issuer. Applications write full names into their configuration (my derivation from [[02 - Building a Cluster with kubeadm]] and [[07 - Cluster DNS and Service Discovery]]) | In theory all of it can be changed. I know no documented procedure | Keep `cluster.local`, also with several clusters. Tell clusters apart by a cluster ID and an issuer URL. Applications use short names |
| **Network plugin** | A pod keeps the network it was created with, so every pod must be created again. Two networks exist during the change, and each enforces policy for only a part of the pods ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]) | Two documented migrations. Usually a new cluster | Test policy, failure and debugging before the first workload |
| **Name of the API endpoint** | The address is in all kubeconfig files and certificates. kubeadm cannot make a cluster highly available that was created without `controlPlaneEndpoint` | - | A DNS name, also for one machine |
| **Datastore and its place** | From one member to three is easy, and from three to five too. From SQLite to etcd it is a conversion. From one zone to three, members must be replaced one at a time (my derivation). No layout repairs the choice of only two zones | Member changes without an outage, if the quorum holds ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]) | Three failure domains, or the honest statement that there is one |
| **Token issuer URL** | Every outside system trusts this text | Both issuers for a while: the new one first, the old one second ([[04 - Service Accounts and Workload Identity]]) | A unique public URL for each cluster, from the first day |
| **Tenancy model** | It is in namespace names, roles, pipelines, dashboards and in people's habits. To divide a cluster is a migration of each tenant | Easier if namespace names are unique in the whole organisation (**Documented** advice) | Decide for the *least* trusted tenant you expect in two years |
| **Your own API types** | `group`, `kind`, plural and scope can never change. A field cannot be renamed or removed inside a version. Old versions stay until all stored objects and clients have moved ([[01 - Custom Resources and CRDs]]) | A new version with a conversion. A new CRD for the rest | Own the domain of the group. Start with `v1alpha1` or `v1beta1`. Conditions and `observedGeneration` from the start. `v1` only when you can keep it |

Why these and not others? They have one property in common: **the value has been copied to places that no controller reconciles.** A replica count lives in one object, and a controller makes the world follow. An address range lives in routes, certificates, firewalls, configuration files and in the memory of clients. Nothing corrects those copies for you.

Smaller ones of the same kind: the `volumeClaimTemplates` and `podManagementPolicy` of a StatefulSet, the `value` of a PriorityClass, the `loadBalancerClass` of a Service, and the names of topology labels on your own hardware.

> [!tip] A page for the first day
> Write these ten decisions on one page, with the reason and the name of the person who decided. In two years, somebody will ask why the pod range is what it is. "Nobody knows" is the most common reason why it cannot be changed.

## Worked examples

> [!info] Illustrative
> The three examples trace one failure through each design. The timers are the defaults of v1.38.0 as derived in the linked files. The additions are mine. Nothing was measured.

### Example 1: design A, one node loses power at night

`node-2` holds the etcd leader, the VIP of the API, the announced Service address, one of two pods of `web`, and the only pod of a database with a Longhorn volume. The leading controller manager is on another node.

| Time | What happens | Object that changes |
|---|---|---|
| 0.8 to 1.9 s | The two other members elect a leader. Writes work | - |
| About 3.6 s | keepalived moves the VIP | - |
| 5 to 7 s | MetalLB announces the Service address from another node. About half of the new connections still go to the dead `web` pod | - |
| 40 to 60 s | The node becomes `Unknown`. Its pods are not ready | Node conditions, Pod conditions, EndpointSlice |
| Same time | All connections go to the living `web` pod. It carries double load | - |
| 340 to 360 s | Both pods are deleted. `web` gets a new pod on `node-1` or `node-3`, if the two-thirds rule was kept | Pod, ReplicaSet status |
| Until morning | The database pod stays `Terminating`. Its volume stays attached | Nothing changes |
| Morning, *A* | A person sees that the machine is dark, and sets the out-of-service taint | Node taint |
| *A* + about 70 s at most | The pod object is removed within 20 s. The volume moves in 20 s and the database starts in 30 s (both assumed in [[06 - Running Stateful Workloads]]) | Pod, VolumeAttachment |

What does the design give? The web service recovered while everybody slept. The database waited for a person, and that was the agreement in the requirements. If it was not, the answer is a replicated database and not a shorter timer.

Until `node-2` is back, the quorum has no reserve. **Do not upgrade anything now.** And if the machine is lost for good, first remove its etcd member and then join the replacement ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]).

### Example 2: design B, zone c fails at peak load

Self-managed. Zone c holds 9 workers with about 56 pods each, one control plane node with the leading controller manager, and the primary of a database that CloudNativePG manages. The load balancer for the API checks every 5 s.

```mermaid
sequenceDiagram
  participant E as "etcd, zones a and b"
  participant L as "API load balancer"
  participant C as "new controller manager leader"
  participant W as "ReplicaSets, scheduler"
  participant D as "database operator"
  Note over E: "0.8 to 1.9 s: writes work"
  Note over L: "about 5 to 20 s: dead server is out"
  Note over C: "13 to 24 s: takes the Lease"
  C->>C: "63 to 80 s: nodes of zone c are Unknown"
  C->>D: "primary is not ready"
  D->>D: "about 82 to 100 s: replica promoted"
  C->>W: "from 363 s: pods of the first node deleted"
  W->>W: "replacements in zones a and b"
  C->>W: "about 453 to 470 s: pods of the last node"
```

**The arithmetic.**

- *The API load balancer* needs two failed checks, 5 s apart, with up to 10 s of timeout each (assumed): 5 s to 5 + 5 + 10 = 20 s.
- *Nodes are marked* at (13 to 23.8) + (50 to 55) = 63 to 80 s, plus the time to fill the caches. The new leader gives every node a fresh 50 s. If the leader had been in another zone, it would be 40 to 60 s.
- *The database:* (63 to 80) + 15 + (4 to 5) = 82 to 100 s. The 59 to 80 s in [[06 - Running Stateful Workloads]] assume that the controller manager survives. Its operator must also have a living replica.
- *Marking the pods* takes requests: 9 nodes x (4 + 56) = 540. At 20 per second after a burst of 30: (540 - 30) / 20 = 25.5 s. So the last dead pods leave the Services half a minute after the first.
- *Eviction:* the zone has 10 nodes and none is ready, which is a full disruption, with one node every 10 s. The last one follows 9 x 10 = 90 s after the first: 363 + 90 = 453 s to 380 + 90 = 470 s. The short partial state in between can add some 10 to 25 s ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

**What do users see?** Until the marking, a client that is spread over all endpoints hits a dead pod with one of three new connections. With one retry it is 1/3 x 1/3 = 1/9, about 11%. With `PreferSameZone`, callers in zones a and b use pods in their own zone and hardly notice (my derivation). After the marking, two thirds of the pods carry everything. Whether that works was decided earlier, by the target of the HPA. The replacements after 6 to 8 minutes restore the reserve in *pods*. The reserve in *nodes* is gone until the zone returns.

**What do operators do?** Nothing in the first ten minutes, except stop all deployments and upgrades. Pods with volumes in zone c wait for the zone.

### Example 3: design C, a bad policy goes out

The platform team changes a CEL policy. By mistake it refuses every pod without a certain label, and it is enforced with `Deny`.

| Step | Where | What happens | Who notices |
|---|---|---|---|
| Wave 1, Monday | Non-production | The GitOps agent applies the policy. Running pods continue, because admission checks only new requests. The next rollout of any team hangs: the ReplicaSet cannot create pods | Teams, within hours |
| What if nobody deploys in non-production? | | The policy looks harmless for a week | Nobody |
| Wave 2, a week later | prod-2 | Rollouts hang. A node is replaced, and *its pods do not come back* | An alert on pods that are missing for longer than 10 minutes |
| The region is taken out of DNS | Front door | After 22 to 97 s, users are in region 1, which was built to carry both | - |
| Repair | Git | The change is reverted. The agent applies it. The ReplicaSet controller tries again by itself, but its waits may have grown to 1,000 s ([[01 - Controllers, Informers and the Reconciliation Loop]]) | - |
| Wave 3 | prod-1 | Never happened | |

The lesson is in the second row. The wave protects only if the first cluster is *used*. A permanent test helps: a CronJob in the non-production cluster that deploys, scales and deletes a small application every hour, with an alert when it fails. And the rule from [[05 - Admission Control, Webhooks and CEL Policies]] would have shown the mistake without any damage: start with `Warn` and `Audit`, count, then `Deny`.

In design B, the same mistake would have reached the only production cluster directly.

## Good practice

All points are rules of thumb, unless marked.

- **Write the failure before the design.** One sentence: "we survive X, within Y, and lose at most Z". *Why:* each table above follows from it. *Test:* give the sentence to somebody else, and see whether they choose the same number of zones.
- **Start one design smaller than you think.** *Why:* parts that nobody needs still fail, and still need upgrades. *Test:* for each component, name the requirement that it serves. Remove those without one.
- **But take the decisions for life from the next larger design.** *Why:* a larger address range, a DNS name and a unique issuer cost nothing now. *Test:* read the table of expensive decisions as if you had to build design C in two years.
- **Buy the control plane if you can.** *Why:* it carries the most risk and gives your users the least. *Test:* count the hours that your team spent on etcd and certificates last year.
- **Keep the outside outside.** Git, registry, secret store, monitoring probe and backups must not depend on the cluster that they rebuild or watch. *Test:* start from an empty cluster, with nothing else running.
- **Give the reserve a number and a name.** One node, one zone, one region. *Test:* does everything fit when you subtract it?
- **Do not mix the promises.** One namespace with a promise of design B in a cluster of design A has the availability of A. *Test:* list the promises that teams have made about services in this cluster.
- **Use one design for all clusters of a kind.** *Why:* exceptions are what fails during a failover. *Test:* render the manifests of two clusters, and explain each difference.
- **Test the failure on a date in the calendar.** *Why:* an untested failover is a guess. **Documented:** the page about several zones also asks you to plan the repair for the case that all zones fail together. *Test:* look for the date of the last one.

## Failure modes

How designs fail, as opposed to components.

| Symptom | Cause in the design | Fix |
|---|---|---|
| A cluster with three control plane nodes is down after the loss of one zone | Two nodes were in that zone | One member in each of three zones |
| The zone failed, and replacements stay `Pending` | No reserve, the autoscaler had removed it, or a hard spread rule still counts the dead zone | Two-thirds rule, a minimum for each zone, `nodeTaintsPolicy: Honor` |
| Everything recovered but one database | One replica, and nobody confirmed that the node was off | Replicated database, or a written procedure with names |
| After a cold start, nothing starts | A circle: registry, DNS, KMS or login provider run in the cluster | Move them out, or give each a second way |
| A small, untouched cluster refuses all connections one morning | The certificates are one year old | An upgrade or a renewal every year, and an alert |
| New nodes join, but their pods get no address | The pod range is used up | New cluster, or a plugin that can add ranges |
| Two clusters cannot be connected | They use the same default ranges | Gateways that translate, or a rebuild of one |
| A tenant's object stops all tenants | A shared webhook, CRD or database | Counts in quotas, CEL policies instead of webhooks, an own control plane |
| The second region was up, but it collapsed | Both ran above 50% | At most 40% each, or fewer services in the failover |
| A failover produced two histories of the data | The old primary was cut off, not dead | Fence first. A person decides |
| The upgrade is blocked for months | One operator or plugin names no newer version | Support tables in the design. Fewer dependencies |
| Nobody can say why the platform has a component | It came with a blog post | One line for each component: requirement, owner, how to remove it |

## Debugging

Here debugging means: compare a cluster that exists with the design that it should be. Do it before an incident does. All commands only read. They are examples, and nothing was run.

### Step 1: which design does it promise to be?

Ask the owners of the three most important services what they have promised to *their* users. Then compare with what the cluster is. The most common finding is a promise of B on a cluster of A.

### Step 2: read the facts

| Question | Command | What you want to see |
|---|---|---|
| How many failure domains? | `kubectl get nodes -L topology.kubernetes.io/zone` | Three zones, equally filled. Empty labels mean that the cluster believes in one zone |
| Where is the control plane? | `kubectl get nodes -l node-role.kubernetes.io/control-plane -L topology.kubernetes.io/zone` | One in each zone. Nothing on a managed service |
| Is it healthy, on each server? | `kubectl get --raw '/readyz?verbose'` | Ask each API server directly, not only the load balancer |
| Which ranges are in use? | `kubectl get servicecidrs` and `kubectl get nodes -o custom-columns=NAME:.metadata.name,CIDR:.spec.podCIDR` | Compare with your list of networks. The plugin may use another range |
| How full is it by requests? | `kubectl describe nodes`, section "Allocated resources" | The sum below (N - 1) / N |
| Which budgets block a drain? | `kubectl get pdb -A` | No permanent 0 in ALLOWED DISRUPTIONS |
| What can stop writes? | `kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations -o custom-columns=NAME:.metadata.name,POLICY:.webhooks[*].failurePolicy` | An owner and several replicas for each `Fail` |
| Which namespaces have no Pod Security level? | `kubectl get namespaces --selector='!pod-security.kubernetes.io/enforce'` | An empty list |
| Which namespaces have no network policy or quota? | `kubectl get networkpolicies,resourcequotas -A`, compared with the namespaces | None is missing |
| Who is administrator? | `kubectl get clusterrolebindings -o wide` | You can name each subject of `cluster-admin` |
| What happens to data? | `kubectl get storageclass` | Reclaim policy and binding mode on purpose |
| What runs once? | `kubectl get deployments,statefulsets -A` | Every "1" has an owner who accepts the outage |

### Step 3: ask what no command shows

1. When was the last restore, and what was restored?
2. When do the certificate authorities, the control plane certificates and the version expire?
3. Who can confirm at night that a machine is off?
4. What runs in this cluster that the cluster needs in order to start?
5. Which component has no owner?
6. Which of the ten expensive decisions was never made by anybody?

### Step 4: rate the gaps

Sort by the damage, and by whether a repair is possible later:

| Class | Example | Do |
|---|---|---|
| **No way back** | No backup, or the keys are missing | Today |
| **Expensive later** | Overlapping ranges, two zones, no endpoint name | Decide now: accept in writing, or plan a new cluster |
| **Breaks at the next failure** | No reserve, a single replica, one webhook pod | This month, then test it |
| **Breaks at the next upgrade** | Unsupported add-ons, deprecated APIs | Before the next upgrade |
| **Untidy** | Names, labels, old namespaces | When there is time |

A structured set of questions for this review is in [[02 - Production Readiness Review]]. What really happened to clusters with such gaps is in [[03 - Failure Case Studies]]. If something is broken right now, go to [[06 - Troubleshooting Clusters and Nodes]].

## Checklist

For any design:

- [ ] One sentence says what the cluster survives, within which time, and what is lost.
- [ ] The number of failure domains is three, or it is honestly one.
- [ ] Requests fit when the largest failure domain is subtracted.
- [ ] Pod, Service and node ranges overlap with nothing, including other clusters.
- [ ] The API has a DNS name, and the token issuer has a unique URL.
- [ ] All support tables allow the chosen version *and* the next one.
- [ ] Every component has a requirement, an owner and an upgrade path.
- [ ] Nothing that the cluster needs for a cold start runs inside it.
- [ ] A restore has been done this year, by somebody who did not write the procedure.
- [ ] The expensive decisions are on one page, with reasons.

For A, also:

- [ ] The seven points that must not be skipped are done.
- [ ] The exclude label is removed if control plane nodes must receive external traffic.

For B, also:

- [ ] A power cut of one node and the loss of one zone were tested, and the times are written down.
- [ ] The autoscaler cannot remove the reserve.
- [ ] Workloads use the zones: spread rules, budgets, `minReplicas`.
- [ ] A staging cluster has the same add-ons.

For C, also:

- [ ] For each tenant, the answers for mistakes, greed and hostility are written down.
- [ ] Object counts in quotas follow from the size of etcd and the number of tenants.
- [ ] Changes reach one *used* cluster first and stay there alone for some time.
- [ ] Each region was switched off in a test, at normal load.
- [ ] The management cluster, Git and the login provider have stricter protection than production.

## Try it yourself

Use throwaway clusters that you can afford to break.

1. **Write the sentence.** Goal: describe a cluster that you know with one sentence about survival, time and loss. Then find one fact in the cluster that contradicts it. Observe how many people have to be asked.
2. **Break the reserve.** Goal: in a cluster with three nodes, fill requests to 80%, and then take one node away. Observe which pods stay `Pending`, and whether priority changes the answer.
3. **Cold start.** Goal: switch a small cluster off completely, then on again, with no other help than your notes. Observe what waits for what.

## Sources

This file is a synthesis. The facts about mechanisms, timers, versions and products come from the files of this book that are linked at each point, and their sources are listed there. Checked again for this file:

Official Kubernetes documentation (kubernetes.io, repository state of 2026-12-27):

- Production environment: `/docs/setup/production-environment/`
- Running in multiple zones: `/docs/setup/best-practices/multiple-zones/`
- Kubernetes Default ServiceCIDR Reconfiguration: `/docs/tasks/network/reconfigure-default-service-ip-ranges/`
- kubeadm Configuration (v1beta4), field `dnsDomain`: `/docs/reference/config-api/kubeadm-config.v1beta4/`

The files on which the numbers rest most:

- Quorum, zones and failover of the control plane: [[05 - High Availability Control Planes]]
- Node failure and zone states: [[05 - Node Lifecycle, Heartbeats and Failure Handling]]
- Reservations: [[04 - Node Operating System, Kernel and Runtime Setup]]
- Addresses: [[01 - The Network Model and CNI]] and [[08 - Scale Limits and Performance]]
- Reserve and cost: [[09 - Cost and Efficiency]]
- Databases: [[06 - Running Stateful Workloads]]
- Recovery: [[07 - Backup, Restore and Disaster Recovery]]
- Tenants: [[11 - Multi-Tenancy]]
- Several clusters: [[05 - Multi-Cluster Kubernetes]]

## Self-check questions

1. A team has two server rooms and wants a highly available cluster. Why do more machines not solve it, and which two honest options are left?
2. In design A, all three nodes run the control plane and the workloads. Which settings protect etcd from the workloads, and which external traffic problem does this layout have with kubeadm?
3. A cluster over three zones runs at 75% of its allocatable memory by requests. The peak has passed the HPA limits. What happens when a zone fails?
4. Why does design B prefer CEL policies to a policy engine, and what would still justify the engine?
5. Three teams want different versions of the same operator in one cluster. Which quota or role helps?
6. Two regions each run at 60%. The failover of DNS takes 97 s at worst. Why is "97 seconds" the wrong promise?
7. Why is the Service range easy to extend but hard to replace?
8. You find a cluster with Cilium v1.20.6, KEDA 2.21 and Kubernetes 1.36, in January 2027. What does the design tell you about the next six months?

> [!success]- Answers
> 1. One of the two rooms always holds half of the members or more, so its loss takes the quorum, whatever the number of machines. Options: a third place for one voting member, or one cluster in each room with applications that survive the loss of a cluster. A third, also honest: one main room and a tested restore.
> 2. Reservations for the system, memory limits on all containers, and requests that leave room for the static pods. kubeadm's label excludes control plane nodes from external load balancers, and MetalLB honours it, so no node announces the address until the label is removed.
> 3. Two thirds of the capacity remain, and 75% is requested. About 8 to 9 percent of the original capacity does not fit, so some replacements stay `Pending`, unless pods of lower priority can be preempted or new nodes arrive in time.
> 4. A CEL policy runs inside the API server and cannot be down. An engine adds a webhook to the write path. It is justified for scans of stored objects, generated objects, outside data and signature checks.
> 5. None. CRDs are cluster-scoped and exist once. These teams need their own control plane, virtual or real.
> 6. It counts only the way of the users. The surviving region would need 120% of its capacity, so new pods and perhaps machines must start. And writes wait for a decision, for fencing and for a promotion. The largest of the three numbers is the honest one.
> 7. A new ServiceCIDR object adds addresses without a restart. A replacement changes the address of every Service, of `kubernetes.default` and of DNS, which are copied into kubelet configurations, certificates and components that nobody reconciles.
> 8. Neither add-on names a version above 1.36, and 1.36 reaches its end of life on 2027-06-28. So within six months new releases of both must appear and be tested, and the cluster must move. Watch their support tables now, and plan the staging upgrade.

**Next:** [[02 - Production Readiness Review]]
