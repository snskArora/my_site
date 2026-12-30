#kubernetes #platforms

# GKE and AKS - What Differs

> [!abstract] What you will learn
> - Which Kubernetes versions Google GKE and Azure AKS offer today, how long each lives, and who decides when you upgrade.
> - What the two modes of each platform mean: Autopilot and Standard on GKE, Automatic and Standard on AKS.
> - Which parts of this book change: pod addresses, the data plane, network policies, storage classes, load balancers.
> - How people and pods get an identity on each platform, in two or three steps.
> - What each platform changes in your manifests, forbids, or reserves for itself.
> - How EKS, GKE and AKS compare in one table, and a short rule for choosing.

## Summary

GKE (Google Kubernetes Engine) and AKS (Azure Kubernetes Service) both run upstream Kubernetes. Objects, controllers and `kubectl` work as in the rest of this book. As with [[01 - EKS - What Differs]], the differences are in who runs the parts, how you log in, and what the parts are plugged into.

These are comparison notes, not a guide to either platform. The four points that matter most:

- **Each platform has two modes, and the mode matters more than the vendor.** In GKE Autopilot and AKS Automatic, the provider also runs the nodes, enforces security rules and *changes your manifests*. In the two Standard modes you run the nodes.
- **GKE upgrades your cluster whether you ask or not.** You can only delay it. AKS Standard does nothing by default, but from 2027-06-01 it upgrades clusters that have fallen out of support.
- **Version 1.38 is on GKE, but only in the Rapid channel, which has no SLA.** (An SLA, service level agreement, is a promise of availability with a refund.) AKS does not have it yet.
- **The defaults are moving.** On both platforms, defaults for networking, load balancers and node settings have changed within the last few versions. An old cluster and a new one can behave differently.

| Part of this book | GKE | AKS |
|---|---|---|
| Control plane | Hidden. Upgraded by Google, always | Hidden. Upgraded when you say so, or when support ends |
| Nodes | Standard: yours. Autopilot: Google's | Standard: yours. Automatic: created by Karpenter |
| Pod addresses | From the VPC, a `/24` per node | Usually an overlay, invisible outside the cluster |
| Network policies | Always on with Dataplane V2, otherwise optional | Off until you choose an engine. On in Automatic |
| Login | Google accounts, IAM and RBAC side by side | Local admin certificate by default, Entra ID recommended |
| Default storage class | One for single-node volumes, another for shared ones | `default`, zone-redundant on clusters with several zones |
| Gateway API | Built in | Add-ons |

> [!info] How to read the facts in this file
> All vendor facts were read on **2026-12-29** in the text of Google's and Microsoft's own pages. None comes from a search result or a summary. The list with links and page dates is under Sources. The EKS column of the three-way table is taken from [[01 - EKS - What Differs]]. Anything with a number, a version or a date may change within weeks, so check it before you depend on it.

## Versions and upgrades

### What is offered today

This book describes v1.38.0, released on 2026-12-16.

| Version | GKE Rapid | GKE Regular | GKE Stable | GKE support ends (standard / extended) | AKS | AKS support ends (community / long-term) |
|---|---|---|---|---|---|---|
| 1.38 | Since 2026-12-22 | Planned 2027-01 | Planned 2027-Q2 | 2028-Q1 / 2029-Q1 | **No.** Planned: general availability in Feb 2027 | Not set |
| 1.37 | Yes | Since 2026-10-22 | Planned 2027-01 | 2027-12-22 / 2028-10-22 | Since Oct 2026 | Oct 2027 / Oct 2028 |
| 1.36 | Yes | Yes | Yes | 2027-08-09 / 2028-06-09 | Yes, default for new clusters | Jun 2027 / Jun 2028 |
| 1.35 | Yes | Yes | Yes | 2027-04-11 / 2028-02-11 | Yes | Mar 2027 / Mar 2028 |
| 1.34 | Yes | Yes | Yes | 2027-01-25 / 2027-11-25 | Community support ended Nov 2026 | Long-term until Nov 2027 |

Two remarks on 1.38:

- **GKE** offers `1.38.0-gke.6567002` in the Rapid channel. The SLA does not cover minor versions that exist only there, and Google recommends the channel for testing in pre-production.
- **AKS**: the release calendar announced a preview for November 2026. The AKS release tracker, whose data was updated on 2026-12-28, contains no 1.38 version in any region, and the newest release notes on GitHub (2026-10-25) do not offer it. So treat it as not available. AKS does not support alpha features of any version unless it says so. GKE has separate *alpha clusters* for them.

### Two different upgrade models

| | GKE | AKS |
|---|---|---|
| Who starts an upgrade | Google. You can delay, not refuse | You, or an auto-upgrade channel that you choose. The default for Standard is `none` |
| Channels | *Release channels*: Rapid, Regular (default), Stable, Extended. They decide which versions you see **and** when you are upgraded | *Auto-upgrade channels*: `none`, `patch`, `stable` (newest patch of N-1), `rapid` (newest version). N is the newest supported minor version. Automatic is fixed to `stable` |
| Normal support | About 14 months from the Regular channel | About 12 months: the three newest versions |
| Longer support | Extended channel, up to 24 months in total. Not for Autopilot | LTS (long-term support), one more year. Needs the Premium tier and an explicit choice |
| Fee for longer support | 0.50 USD per hour on top of 0.10, only once standard support has ended | The price list has a meter "Long Term Support" of 0.60 USD per hour (East US) |
| End of support | Upgraded to the next version. An emergency exclusion delays it by up to 90 days | 60 days of grace, then a *platform-initiated upgrade* |
| Saying "not now" | Maintenance windows, and exclusions: "no upgrades" for at most 90 days, "no minor upgrades" until the end of support | Planned maintenance windows, best effort |
| Deprecated APIs in use | Automatic minor upgrades pause, until support ends | Upgrades stop, except platform-initiated ones |
| Nodes may be older by | **2** minor versions | 3 minor versions |
| Skipping a minor version | Never for the control plane | Not in community support. LTS to LTS is possible |

Upstream allows a kubelet to be three minor versions older than the API server ([[06 - Upgrades, Version Skew and API Deprecations]]). GKE's own policy is stricter: two.

> [!warning] From 2027-06-01, AKS upgrades forgotten clusters
> A cluster that is still on an unsupported version 60 days after its end of life is upgraded by AKS. Microsoft states that this upgrade ignores your maintenance window, does not stop for removed APIs, and can override a PodDisruptionBudget. There is no opt-out. Only staying on a supported version avoids it.

**Ways back.** On GKE, a minor upgrade of the control plane to 1.33 or later has two steps. First the new binaries run but *emulate* the old version. Kubernetes has this ability built in, as "emulation version". During this soak time (24 hours for automatic upgrades, 6 hours to 7 days if you start it) you can roll back. After the second step you cannot. On AKS, a *node pool* can be rolled back within 7 days. I found no way back for the control plane in the pages I read. EKS allows one within 7 days.

**Draining during an upgrade.** All three platforms add a new node, then drain an old one, but they give up differently:

| | A PodDisruptionBudget blocks the drain |
|---|---|
| GKE | After **one hour**, the remaining pods are evicted by force. The upgrade continues |
| AKS | After the drain timeout (**30 minutes** by default, up to 24 hours), the upgrade **stops**. Part of the pool may already be new |
| EKS managed node group | After **15 minutes**, the update fails, unless you use the force option |

A too strict budget therefore costs you downtime on GKE and a stuck upgrade on AKS. [[10 - Disruptions, Eviction and Graceful Shutdown]] explains how to write one that allows a drain.

**Node images** are a second clock. AKS publishes Linux images weekly and does not support an image older than 90 days. Its node OS channel is separate from the Kubernetes channel, and for new clusters it is `NodeImage`: nodes are replaced within your window. On GKE, the node image is part of the GKE version. The OS changes with the Kubernetes version too: from 1.38 on, the AKS choice `Ubuntu` will mean Ubuntu 26.04 instead of 24.04 (announced in the release notes).

## Control plane

### What the provider runs

| | GKE | AKS |
|---|---|---|
| Where | Virtual machines in a Google project, for one cluster only | A Microsoft subscription, dedicated to one cluster |
| Copies | Regional cluster: several, in several zones. **Zonal cluster: one** | Spread over zones automatically where the region has them |
| Cluster state | etcd, or **Spanner** (Google's distributed database) behind the etcd API | "etcd or a compatible key-value store" |
| Backup of the state | For you, only at the API level, for example Backup for GKE | AKS backs up etcd every 30 minutes, but does not give you the backup or restore it on request |
| Default way in | From 1.38: a DNS name, checked by IAM. IP endpoints are off | Public IP address and name. Can be limited to address ranges or made private |
| SLA for the API server | Regional and Autopilot 99.95%, zonal 99.5% | Standard and Premium tier: 99.95% with zones, 99.9% without. **Free tier: none** |
| SLA for pods | Autopilot pods in several zones: 99.9% | Automatic: 99.9% of qualifying pods ready within 5 minutes |
| Fee | 0.10 USD per cluster and hour. A monthly credit covers one zonal or Autopilot cluster | Free tier: 0 on Microsoft's pages, but see the note below. Standard: 0.10. Automatic: 0.16 (East US price list) |

> [!question] Verify the fee of the AKS Free tier
> Two Microsoft sources differ (both read 2026-12-29). The AKS pricing page says "Free (only pay for underlying resources)", and the page on pricing tiers says "Free cluster management". Microsoft's retail price list, however, has a meter named `FreeTierInfrastructureCost Uptime SLA` at 0.05 USD per hour, effective since 2026-10-01. I found no announcement that explains it. Look for this meter in your own cost report before you count on 0.

A zonal GKE cluster has a single control plane. While it is upgraded or resized, you cannot change anything in the cluster, although running pods continue ([[05 - High Availability Control Planes]]).

> [!warning] GKE 1.38 changes how you reach a new cluster
> For clusters created with 1.38 or later without IP settings, only the DNS endpoint is on. A caller then needs the IAM permission `container.clusters.connect` *before* RBAC is asked at all. By default, this endpoint accepts neither service account tokens nor client certificates. Pipelines that log in with a ServiceAccount token need another method, or the option switched on. Existing clusters do not change.

### What you cannot change

On both platforms you get no etcd access, no static pods and no free choice of API server flags. Differences worth knowing:

| Topic | GKE | AKS |
|---|---|---|
| Admission plugins | `DenyServiceExternalIPs` is on for clusters created since 1.21. Upstream leaves it off | Fixed list, published in the FAQ. It includes `PodNodeSelector` and `PodTolerationRestriction`, which upstream leaves off |
| Anonymous requests | New clusters since 1.35: health endpoints only | Not stated in the pages I read |
| Service account token lifetime | See the question below | The one-year extension is off since 1.30. A token lives at most 24 hours |
| Encryption at rest | Storage layer always. Encryption of Secrets with your own key is optional | Storage layer always. Encryption of Secrets through KMS is optional |
| Login providers | Google identities | Entra ID, or another OIDC provider through structured authentication (preview) |

> [!question] Verify against current documentation
> Neither vendor publishes all flags of its control plane. Timers in this book, such as the node monitor grace period, are upstream defaults. Measure them before you build on them. The same goes for the token extension on GKE.

## Modes and nodes

### The four modes

```mermaid
flowchart LR
  subgraph G["GKE"]
    GS["Standard: you run node pools"] -->|"Autopilot ComputeClass"| GM["Some workloads on Google-managed nodes"]
    GA["Autopilot: Google runs all nodes"]
  end
  subgraph A["AKS"]
    AS["Standard: you run system and user pools"] -->|"node auto-provisioning"| AK["Karpenter creates user nodes"]
    AA["Automatic: system nodes hosted by AKS, user nodes by Karpenter"]
  end
```

| | GKE Standard | GKE Autopilot | AKS Standard | AKS Automatic |
|---|---|---|---|---|
| Vendor's advice | For special needs | Recommended | For full control | Recommended |
| You manage nodes | Yes | No | Yes | No, but the VMs of your workloads are in your subscription |
| Can be changed later | You can add Autopilot per workload | No Standard node pools | Move to Automatic in preview | Move to Standard |
| You pay for | Machines | **Pod requests**, or machines plus a premium if you ask for specific hardware | Machines | Machines plus a fee that depends on the machine family, and the higher cluster fee |
| Scales to zero nodes | Optional from 1.37.1 | Yes, after 3 hours without workloads | User pools yes, system pools no | Karpenter removes unused user nodes |
| SSH to nodes | Yes | No | On by default, internal address only | Not stated in the pages I read |
| Node OS | Container-Optimized OS (default), Ubuntu, Windows | Container-Optimized OS | Ubuntu (default), Azure Linux, Azure Container Linux, Windows | Azure Linux for system nodes |
| Privileged pods | Yes | No, except allowlisted partner software | Yes | Limited by the Baseline level |
| Upgrades | Google starts them | Google starts them | You | AKS, `stable` channel |

*Container-Optimized OS* and *Azure Container Linux* are small systems with a read-only root filesystem and no package manager ([[04 - Node Operating System, Kernel and Runtime Setup]]). Software for nodes must come as a DaemonSet.

### What Autopilot and Automatic do to a Pod

This is the most surprising difference from upstream. An admission step changes or rejects what you wrote.

| | GKE Autopilot | AKS Automatic (*deployment safeguards*, enforced) |
|---|---|---|
| Missing requests | Adds 0.5 vCPU, 2 GiB memory, 1 GiB ephemeral storage per container (general-purpose class) | Adds 500m CPU and 2 GiB memory as request **and** limit |
| Requests too small | Raised to the minimum: 50m and 52 MiB with bursting, 250m and 512 MiB without | Raised to 100m and 100 MiB |
| CPU to memory ratio | Must be between 1:1 and 1:6.5. The smaller value is raised | No rule |
| Requests too large | Rejected above 30 vCPU or 110 GiB in the general-purpose class | No rule |
| Pod Security | Baseline plus parts of Restricted, with its own exceptions. Cannot be turned off | Baseline in enforce mode. You may exempt namespaces |
| `hostNetwork`, `hostPath`, `hostPort` | Refused. Exceptions: reading `/var/log`, random host ports | Refused by Baseline |
| Seccomp | Set to `RuntimeDefault` | Not mentioned |
| `NET_RAW` | Dropped, can be added back | As in Baseline |
| Placement | GKE adds nodes to fit | Adds preferred anti-affinity and a soft topology spread |
| Probes, image tag `latest` | No rule | Refused if probes are missing, or for `latest` |
| Changes in `kube-system` | Refused | Refused, also `exec` into system pods |

On AKS Standard, the same safeguards are optional and can only warn. On GKE Standard, you can switch on four of Autopilot's cluster policies one by one, for example `no-system-mutation`.

> [!warning] A GitOps tool sees these changes as drift
> The stored object differs from the manifest in Git. Set requests explicitly and within the allowed range, so that nothing has to be changed. [[03 - GitOps and Progressive Delivery]] explains how to ignore a field that somebody else owns.

### Node pools

**GKE Standard.** A *node pool* is a group of equal machines. The first has three nodes *per zone*, so a regional cluster over three zones starts with nine. The default is 110 pods per node, the maximum 512. Deleting a node pool does **not** respect PodDisruptionBudgets by default.

**AKS Standard.** There are two kinds of pool:

| | System pool | User pool |
|---|---|---|
| Purpose | CoreDNS, `metrics-server`, `konnectivity-agent` | Your applications |
| Minimum | 2 nodes, 3 recommended, 4 vCPUs each | 0 nodes |
| Windows, Spot | No | Yes |

AKS only *prefers* to put system pods on the system pool. To keep your own pods away, taint it with `CriticalAddonsOnly=true:NoSchedule`.

**Spot nodes** are cheap machines that the cloud can take back:

| | GKE | AKS |
|---|---|---|
| Warning before the end | 30 seconds by default: 15 for normal pods, then 15 for system pods. Up to 120 seconds from 1.35 | Up to 30 seconds, on a best-effort basis |
| Label | `cloud.google.com/gke-spot=true` | `kubernetes.azure.com/priority=spot` (the older `.../scalesetpriority` is deprecated) |
| Taint | Only if you add it (Standard) | `kubernetes.azure.com/scalesetpriority=spot:NoSchedule`, added by AKS |

**Repair.** Both replace a node that has been `NotReady` for about 10 minutes. GKE drains it (for at most one hour) and creates it again. AKS reboots, then reimages, then redeploys it, and by default does not drain first. A node that is created again or reimaged loses the data on its own disk.

**Reserved memory.** Both now calculate the reservation from the *maximum number of pods*, so a high limit costs memory on every node. The second worked example shows it.

## Networking

### Where pod addresses come from

```mermaid
flowchart TB
  subgraph G["GKE, VPC-native"]
    V["VPC subnet"] --> GP["Primary range: nodes"]
    V --> GS["Secondary range: pods, a /24 per node"]
    V2["34.118.224.0/20, managed by Google"] --> GC["Services"]
  end
  subgraph A["AKS, Azure CNI Overlay"]
    N["VNet subnet"] --> AN["Nodes only"]
    O["Private pod CIDR"] --> AP["Pods, a /24 per node"]
    AP -->|"leaves the cluster as the node's address"| AN
  end
```

A *VPC* (Google) or *VNet* (Azure) is your private network in the cloud.

| | GKE | AKS: Overlay | AKS: Pod Subnet | AKS: Node Subnet (legacy) | AKS: kubenet (legacy) |
|---|---|---|---|---|---|
| Pod addresses from | A secondary range of the subnet | A separate private range | A subnet of their own | The nodes' subnet | A separate private range |
| Reachable from the network | Yes | No | Yes | Yes | No |
| Default pods per node | 110 (Standard) | 250 | See the vendor page | 30 | 110 with the CLI |
| Watch out | A `/24` per node even for few pods | The `/24` cannot be changed | Plan two subnets | Addresses are reserved for the maximum, whether used or not | **Retires on 2028-03-31**, 400 nodes at most |
| State | Default for all new clusters | Recommended by Microsoft | Recommended for direct access | Only if you need it | Migrate |

Azure's overlay needs no tunnel: Microsoft describes a separate routing domain in the Azure network, without encapsulation. So the loss of packet size described in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] is not a topic for traffic between its pods. Background on cloud networks is in [[44 - Container and Cloud Networking]].

> [!warning] Name the network plugin yourself on AKS Standard
> Two of Microsoft's pages say that AKS Standard uses kubenet if you choose nothing, while other pages recommend Azure CNI Overlay and announce the end of kubenet. Do not rely on the default. Pass `--network-plugin azure --network-plugin-mode overlay`, and `--network-dataplane cilium` for Linux clusters.

### Data plane, policies and DNS

| | GKE | AKS |
|---|---|---|
| Classic data plane | `kube-proxy`, with Calico if you enable policies | `kube-proxy` in `iptables` mode. IPVS and nftables are a preview setting |
| eBPF data plane | **Dataplane V2**, built with Cilium (DaemonSet `anetd`). No `kube-proxy`. Default in Autopilot, a choice in Standard | **Azure CNI Powered by Cilium**. No `kube-proxy`. Default in Automatic, a choice in Standard. Linux only |
| Can it be switched later | Dataplane V2: **no**, only at creation | Yes, Microsoft documents an update path |
| Network policies | Dataplane V2: always enforced. Otherwise off until you enable Calico | None until you choose an engine: Cilium (recommended), Calico, or Azure NPM (ends 2028-09-30 on Linux, already ended on Windows) |
| Cilium's own policies | Supported. Clusters that use `CiliumNetworkPolicy` are limited to 1,000 nodes, so Google advises the cluster-wide kind for more | Layer 3 and 4 included. DNS names and layer 7 need the extra feature set Advanced Container Networking Services |
| Cluster DNS | Autopilot: **Cloud DNS**, no DNS pods needed. Standard: `kube-dns`, which is based on CoreDNS since 1.36 | CoreDNS. **LocalDNS**, a cache on each node, is switched on from 1.37.2 where it fits |

Both Cilium variants share one trap: a NetworkPolicy `ipBlock` cannot be used for pod addresses ([[10 - Network Policies]]). Google adds Service addresses to this rule, Microsoft adds node addresses. On AKS, a rule that allows `0.0.0.0/0` still blocks traffic to pods. Use selectors for pods.

On GKE, a strict egress policy must also leave the way to the metadata server open, or pods lose their Google credentials. For Dataplane V2:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-gke-metadata
  namespace: shop
spec:
  podSelector: {}
  policyTypes:
    - Egress
  egress:
    - to:
        - ipBlock:
            cidr: 169.254.169.254/32
      ports:
        - protocol: TCP
          port: 80
        - protocol: TCP
          port: 8080
```

DNS and everything else that the pods need must be allowed too. A provider's build of Cilium is not the open source project. Do not install your own Cilium agents or other eBPF programs beside it. Google rules this out in writing.

## Identity

### People: how a login becomes permissions

| | GKE | AKS |
|---|---|---|
| Identity | Google account, group or IAM service account | Microsoft Entra ID user, group or application. **By default also local accounts**: an administrator certificate |
| Authorization in the cluster | RBAC ([[03 - Authorization and RBAC]]) | RBAC |
| Authorization outside | IAM: roles for the whole project | Azure RBAC, checked by an authorization webhook |
| They combine as | Either one is enough. RBAC is asked first, then IAM | You can use both. One that allows is enough |
| Finest scope outside | Not below the project: an IAM role applies to all clusters in it | One namespace. Also a whole subscription |

This is the same double system as on EKS. A person can have rights that no RoleBinding shows. In v1.38, the webhook authorizer cannot list its rules: `kubectl auth can-i --list` marks the answer as incomplete (derived from `webhook.go` in the API server source). So ask a concrete question, such as `kubectl auth can-i delete pods -n shop`, and look at the IAM or Azure role assignments as well.

> [!warning] AKS starts with a back door
> Local accounts are on by default, even if you connect Entra ID. Microsoft calls the `--admin` access "a non-auditable backdoor option". Create clusters with Entra ID and `--disable-local-accounts`. On an existing cluster, rotate the certificates afterwards, because old copies stay valid until then.

### Pods: how a workload gets cloud permissions

The principle is in [[04 - Service Accounts and Workload Identity]]: a short-lived cluster token is exchanged for a cloud token.

**GKE: Workload Identity Federation**

1. The Google library in the pod asks the usual metadata address for a token. The *GKE metadata server*, a DaemonSet on the node, intercepts the request.
2. It gets a signed ServiceAccount token for this pod from the API server, and exchanges it at Google's Security Token Service.
3. IAM checks the resulting identity against policies on the resource. You can name a ServiceAccount there directly. No annotation is needed.

**AKS: Microsoft Entra Workload ID**

1. A webhook sees the pod label `azure.workload.identity/use: "true"`. It adds a projected token with the audience `api://AzureADTokenExchange`, and environment variables.
2. The Azure library sends this token to Entra ID. Entra ID checks its signature with the public keys of the cluster's OIDC issuer.
3. If a *federated identity credential* names this issuer, namespace and ServiceAccount, the pod receives a token of the managed identity.

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: web
  namespace: shop
  annotations:
    azure.workload.identity/client-id: 00000000-0000-0000-0000-000000000000
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
        azure.workload.identity/use: "true"
    spec:
      serviceAccountName: web
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
```

The label belongs on the pod template, not on the Deployment.

| | GKE | AKS |
|---|---|---|
| On by default | Autopilot yes, Standard optional | Automatic yes, Standard optional. The OIDC issuer is on for new clusters from 1.34 |
| Trust boundary | **The project.** Same namespace and ServiceAccount name in two clusters is the *same* identity | One cluster per credential |
| Limit | 6,000 token exchanges per minute (can be raised) | 20 credentials per managed identity. *Identity bindings* (generally available) remove this limit |
| Node metadata and credentials | Sensitive parts are hidden from pods when the feature is on | **Open to all pods.** Blocking it is a preview feature |

> [!warning] Two clusters in one Google project trust each other
> Whoever can create the namespace `shop` with a ServiceAccount `web` in *any* cluster of the project gets the permissions of `shop/web` in all of them. Put clusters with different owners into different projects.

## Storage

| | GKE | AKS |
|---|---|---|
| Block driver | `pd.csi.storage.gke.io`: Persistent Disk and Hyperdisk | `disk.csi.azure.com` |
| Shared files | Filestore (NFS), Cloud Storage FUSE, Lustre | Azure Files (SMB, NFS), Blob storage, NetApp Files |
| Default class | `standard-rwo`. From 1.37.1, claims with ReadWriteMany and no class get `regional-rwx` | `default`, the same as `managed-csi`: Standard SSD |
| Other built-in classes | `premium-rwo`, several Filestore classes | `managed-csi-premium`, `managed-csi-premium-v2` (from 1.35), `azurefile-csi`, `azurefile-csi-premium` |
| A normal volume lives in | One zone. A regional disk keeps copies in two | **All zones** (ZRS, zone-redundant storage) from 1.29 on, if the cluster spans zones |
| Exception | Hyperdisk volumes are zonal | `managed-csi-premium-v2` stays in one zone |

Both platforms install the block driver for you, unlike EKS. Three consequences:

- **GKE: the default depends on the access mode.** Upstream has one default class for all claims ([[02 - Persistent Volumes, Claims and Storage Classes]]). On GKE, a forgotten class name in a shared claim now creates a managed file server, which is priced differently from a disk.
- **AKS: a pod can follow its disk into another zone.** This makes StatefulSets easier, but zone-redundant disks cost more. Create your own class with an LRS disk (copies in one zone) if you do not need it.
- **Not every machine takes every disk.** On GKE Autopilot, a claim for an older disk type can silently place the pod on E2 machines. On Azure, the VM size limits the number of disks.

[[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] compares performance.

## Load balancing, Ingress and Gateway API

| | GKE | AKS |
|---|---|---|
| Service `LoadBalancer`, external | Regional passthrough load balancer. From 1.37 in the newer form with one backend group per Service | One Azure Standard Load Balancer for the cluster by default. It also carries outgoing traffic |
| Internal | `loadBalancerClass: networking.gke.io/l4-regional-internal` | Annotation `service.beta.kubernetes.io/azure-load-balancer-internal: "true"` |
| Ingress without installing anything | Works: creates a Google load balancer. In **maintenance mode**, no new features | None by default |
| Gateway API | Built in and on by default, generally available. CRDs of v1.5.0 | You enable it. CRDs v1.6.1 for 1.37, v1.5.1 for 1.36 |
| Who carries the traffic | Google's proxies outside the cluster | Your choice, next table |

The options on AKS:

| Option | API | Proxies run | State |
|---|---|---|---|
| Application routing add-on with NGINX | Ingress | In the cluster | **Support ended in November 2026** |
| Application routing add-on, Gateway API (class `approuting-istio`) | Gateway API | In the cluster | Its successor. Default for new Automatic clusters from 1.36 |
| Application Gateway for Containers | Ingress and Gateway API | Outside, in Azure | Available |
| Istio add-on | Istio and Gateway API | In the cluster | Available, not together with the second row |

The reason for the change is the end of the ingress-nginx project ([[08 - Ingress]], [[09 - The Gateway API]]).

> [!warning] GKE Ingress ignores `ingressClassName`
> The built-in controller still looks at the old annotation `kubernetes.io/ingress.class` (`gce` or `gce-internal`). If you set only `ingressClassName`, it does nothing. If you set neither, it creates a **public** load balancer. The second case also applies to a manifest written for another controller that you forgot to install.

An internal load balancer for the running example on GKE:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  type: LoadBalancer
  loadBalancerClass: networking.gke.io/l4-regional-internal
  selector:
    app: web
  ports:
    - port: 443
      targetPort: 8443
```

This class needs GKE 1.33.1 or later with *subsetting*, which is always on from 1.36. The field cannot be changed later. On AKS, remove `loadBalancerClass` and add the annotation from the table.

## Autoscaling

| | GKE | AKS |
|---|---|---|
| Existing pools | Cluster Autoscaler, operated by Google | Cluster Autoscaler, operated by AKS |
| New machine types on demand | *Node pool auto-creation*, steered by `ComputeClass` objects | *Node auto-provisioning* (NAP): managed **Karpenter** with `NodePool` and `AKSNodeClass` |
| In the managed mode | Always | Always |
| Pods | HPA and Google's own VPA (on in Autopilot) | HPA, and VPA and KEDA as add-ons (on in Automatic) |

Details of both node autoscalers are in [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]], and of pod scaling in [[05 - Autoscaling Pods - HPA, VPA and KEDA]]. Differences to remember:

- **GKE** ends a drain during scale-down after one hour and then stops the machine. With the profile `optimize-utilization` (the only one in Autopilot), it also changes the pods' `schedulerName` to `gke.io/optimize-utilization-scheduler`.
- **A ComputeClass is a wish for new nodes, not for scheduling.** The scheduler does not know its priorities. A pod may land on an existing node of lower preference.
- **NAP** does not support Windows, and a cluster with it cannot be stopped.

## Security defaults

| | GKE | AKS |
|---|---|---|
| Machine integrity | Shielded nodes: on by default. Standard can turn them off | Trusted Launch: a choice per node pool |
| Node joins the cluster | From 1.37.2, in new clusters, the control plane creates Node objects, not the kubelet | As upstream |
| Encrypted memory | Confidential nodes, optional | Confidential VMs, optional |
| Stronger isolation of pods | GKE Sandbox: gVisor, or small virtual machines (`microvm`). gVisor works in Autopilot | Pod Sandboxing, optional |
| Addresses of nodes | **Public by default.** Choose private nodes | Private |
| Pod Security admission | On, but no level is set. Ignored for `kube-system` | On, but no level is set. Automatic adds Baseline through Azure Policy |
| Managed policy engine | Policy Controller: **deprecated** since 2026-11-12, blocks the upgrade to 1.39 | Azure Policy add-on, which *is* Gatekeeper. A second Gatekeeper is not supported |

[[07 - Sandboxing and Runtime Security]] explains the isolation techniques, [[06 - Pod Security - Security Contexts and Pod Security Standards]] the levels, and [[10 - Policy Engines - Kyverno and Gatekeeper]] the engines. For GKE, Google recommends built-in CEL policies as the replacement ([[05 - Admission Control, Webhooks and CEL Policies]]).

## What each platform reserves or manages

| | GKE | AKS |
|---|---|---|
| Namespaces | `kube-system` and other managed ones. Autopilot refuses changes there | `kube-system` and others with the label `control-plane`. Automatic refuses changes there |
| Node labels | Set by GKE: `cloud.google.com/gke-nodepool`, `cloud.google.com/gke-spot`, `cloud.google.com/compute-class` and more | The prefixes `kubernetes.azure.com/` and `kubernetes.io/` are reserved |
| Your webhooks | Autopilot rewrites them to skip managed namespaces, and refuses those that catch `nodes`, `persistentVolumes`, certificate requests or token reviews. The same holds for CEL policies | The *admissions enforcer* excludes `kube-system` and AKS's own namespaces. Label `admissions.enforcer/disabled: "true"` turns that off for a webhook |
| Webhook location | Inside the cluster or outside | Must be reachable inside the cluster, because AKS restricts outgoing traffic of the API server |
| Webhooks of the platform | Admission in the control plane. Errors mention "GKE Warden" | `azure-wi-webhook-controller-manager` (workload identity), Gatekeeper with Azure Policy, others with add-ons |
| Cannot be removed | Autopilot: persistent disk, Filestore and Cloud Storage drivers, NodeLocal DNSCache, HTTP load balancing, managed Prometheus | Components with the label `kubernetes.azure.com/managedby: aks`. Helm releases beginning with `aks-managed` |
| In your cloud account | Machines of Autopilot are not visible as VMs | The *node resource group* (`MC_...`). Changing anything in it by hand is unsupported |
| Size limits | Standard 65,000 nodes, above 5,000 with conditions. Autopilot 5,000 | 5,000 nodes. Free tier 1,000, recommended for fewer than 10 |

> [!warning] Do not repair AKS nodes through Azure
> Changes to the machines or load balancers in the `MC_` group are lost at the next upgrade and can put the cluster outside support. Use the AKS API or a DaemonSet. A *node resource group lockdown* blocks such changes. It is fixed in Automatic and optional in Standard.

## EKS, GKE and AKS side by side

The EKS column repeats [[01 - EKS - What Differs]]. "Managed mode" means Auto Mode, Autopilot and Automatic.

| | EKS | GKE | AKS |
|---|---|---|---|
| Newest version (2026-12-29) | 1.37 | **1.38** in Rapid, 1.37 in Regular | 1.37 |
| Support for one version | 14 + 12 months | About 14 + 10 months | About 12 + 12 months |
| Who upgrades the control plane | You, until support ends | Google | You, or a channel you choose |
| Way back after a minor upgrade | 7 days | During the soak time only | None found. Node pools: 7 days |
| Fee per cluster and hour | 0.10 USD | 0.10 USD | 0 (Free tier, but see the note on its fee above), 0.10 (Standard tier) or 0.16 (Automatic) |
| The same in long support | 0.60 USD | 0.60 USD | Meter of 0.60 USD (East US) |
| Control plane SLA | 99.95%, more with provisioned capacity | 99.95% regional, 99.5% zonal | 99.95% with zones, 99.9% without, none in the Free tier |
| Login | IAM principal, mapped by access entries | Google identity | Entra ID, local accounts on by default |
| Beside RBAC | Access policies | IAM roles | Azure role assignments |
| Pod identity | Pod Identity or IRSA | Workload Identity Federation | Entra Workload ID, identity bindings |
| Node credentials for pods | Depends on the hop limit | Protected with Workload Identity Federation | Open |
| Pod addresses | VPC, per network interface | VPC, a `/24` per node | Overlay (recommended) |
| Pods per node | By instance type, 29 on `m5.large` | 110 by default, up to 512 | 250 by default with Overlay |
| Network policies | Off by default, VPC CNI enforces after a switch | Always with Dataplane V2 | An engine must be chosen |
| Changing the CNI plugin | Possible, plugin not supported by AWS | Not described in the pages I read | "Bring your own CNI", plugin not supported by Microsoft |
| Block storage driver | You install it | Installed | Installed |
| Default storage class | **None** since 1.30 | Yes, by access mode | Yes, zone-redundant where possible |
| Ingress on a fresh cluster | None | Works, maintenance mode | None. Gateway in Automatic |
| Gateway API | AWS Load Balancer Controller | Built in | Add-ons |
| Node autoscaling | Cluster Autoscaler, Karpenter (run by you) | Cluster Autoscaler, node pool auto-creation | Cluster Autoscaler, managed Karpenter |
| Managed mode: nodes | Yours, owned by EKS, at most 21 days old | Google's | Yours. System nodes at Microsoft |
| Managed mode: DaemonSets | Yes (Fargate: no) | Yes, without privileges | Yes |
| Managed mode: changes to pods | None described there | Requests and security settings | Requests, limits, spreading |
| Managed mode: price | A fee on each instance | Per pod request, or a premium | A fee by machine family |
| Alpha features | Not supported | Only in alpha clusters | Not supported |

## Upstream assumptions that do not hold

**On GKE:**

| What upstream leads you to expect | What is true on GKE |
|---|---|
| A cluster stays on its version until I upgrade it | Google upgrades it. You can only delay |
| Nodes may be three minor versions behind | Two |
| A PodDisruptionBudget holds back a drain as long as needed | One hour, then the pods go. Deleting a node pool ignores budgets by default |
| RBAC decides alone | IAM roles of the project also allow |
| A client certificate or ServiceAccount token gets me in | Not through the DNS endpoint, the default for new clusters from 1.38 |
| `kube-proxy` runs on every node | Not with Dataplane V2 |
| CoreDNS runs as a Deployment | Autopilot uses Cloud DNS |
| `ingressClassName` selects the controller | The built-in one reads the old annotation |
| One default StorageClass | One per access mode, from 1.37.1 |
| The kubelet registers its node | Not in new clusters from 1.37.2 |
| The state is in etcd | It may be in Spanner |
| My manifest is stored as I wrote it | Not in Autopilot |
| `externalIPs` in Services works | Refused by default |

**On AKS:**

| What upstream leads you to expect | What is true on AKS |
|---|---|
| Nobody touches an old cluster | From 2027-06-01, AKS upgrades it 60 days after its end of life |
| RBAC decides alone | With Azure RBAC, role assignments also allow. The local administrator bypasses Entra ID |
| Pods can be reached from the network, or only with a tunnel | With Overlay they cannot be reached, although no tunnel is used |
| A NetworkPolicy works once the cluster runs | Only with a policy engine |
| `ipBlock: 0.0.0.0/0` covers everything | Not pods and nodes with Cilium |
| A volume keeps its pod in one zone | Not with the built-in zone-redundant classes |
| A webhook can watch `kube-system` | The admissions enforcer excludes it |
| Old service account tokens work for a year | 24 hours at most |
| I may use labels under `kubernetes.io/` on nodes | The whole prefix is reserved for node labels |
| A drain that hangs waits forever | It ends after 30 minutes and stops the upgrade |
| Pods cannot read cloud credentials of the node | They can, unless you restrict the metadata service |
| My manifest is stored as I wrote it | Not in Automatic |

## Choosing: a rule of thumb

> [!tip] Rule of thumb (mine, not a vendor's)
> **Take the cloud where your data and your people already are.** The differences on this page are smaller than the cost of a second cloud. Test it by listing the three services that your application calls most, and where they run.

After that:

1. **Start with the managed mode** (Autopilot, Automatic) if your workloads need no privileged pods and no special kernel settings. Test it by applying your real manifests to a trial cluster, and count the refused ones.
2. **Take Standard** if you run node agents of your own, need another operating system, or pack many small pods onto large machines.
3. **If you want to decide about upgrades yourself**, AKS and EKS give you more room than GKE. If you would rather never think about them, GKE and AKS Automatic fit better.
4. **If network addresses are scarce**, AKS Overlay needs the fewest.
5. **If you need long support with a managed mode**, check first. GKE's Extended channel excludes Autopilot, and AKS's LTS needs the Premium tier, while Automatic clusters are created in the Standard tier.

## Worked examples

### Example 1: one Deployment, three kinds of cluster

> [!info] Illustrative
> Built from the vendors' rules for resource requests and deployment safeguards. Nothing was run.

Take the Deployment `web` from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]: 3 replicas, requests of 100m CPU and 128Mi memory, a readiness probe, no liveness probe.

| Step | GKE Standard or AKS Standard | GKE Autopilot | AKS Automatic |
|---|---|---|---|
| Deployment admitted | Unchanged | Class limits checked | Safeguards checked. Microsoft's example error asks for a readiness **and** a liveness probe, so expect a refusal |
| CPU request | 100m | 100m with bursting, **250m** without | 100m (the minimum) |
| Memory request | 128Mi | 128Mi with bursting, **512Mi** without | 128Mi |
| CPU to memory | Not checked | 0.1 vCPU to 0.125 GiB is 1 : 1.25, allowed | Not checked |
| Added | Nothing | Ephemeral storage request, seccomp profile | Preferred anti-affinity, soft topology spread |
| Node for the pods | Must exist, or an autoscaler adds one | Created or resized by Google | Created by Karpenter |

One detail is unclear for Automatic. For a container with a CPU request but no CPU limit, as here, Microsoft's table says "Set request equal to limit". Look at the stored Pod to see whether a CPU limit was added.

Now remove the `resources` block. For three replicas, Autopilot requests 3 × 0.5 = 1.5 vCPU and 3 × 2 = 6 GiB, and bills for them. Automatic sets the same amounts, and also a *limit* of 500m CPU per container. The application is then throttled at half a CPU, although nobody wrote a limit ([[08 - Resource Requests, Limits and Quality of Service]]).

### Example 2: what the maximum number of pods costs

> [!info] Illustrative
> My arithmetic with the formulas on both vendors' pages. A node with 16 GiB (or GB) of memory.

GKE, versions from 1.36.6 and 1.37.2: the smaller of the old formula and `15 MiB × maxPods + 500 MiB`. The 500 MiB are for Container-Optimized OS. For Ubuntu nodes it is 700 MiB, and image streaming adds more.

- Old formula: 25% of 4 + 20% of 4 + 10% of 8 = 1 + 0.8 + 0.8 = 2.6 GiB.
- With 110 pods: 15 × 110 + 500 = 2,150 MiB, about 2.1 GiB. This is smaller, so it counts.
- With 32 pods: 15 × 32 + 500 = **980 MiB**.

AKS, from 1.29: the smaller of `20 MB × maxPods + 50 MB` and 25% of the memory.

- With 250 pods (the default with Overlay): 5,050 MB, but 25% is 4,000 MB. So **4,000 MB**, a quarter of the machine.
- With 110 pods: 2,250 MB.
- With 30 pods: **650 MB**.

Both add 100 MiB for the eviction threshold. So choose the maximum for each node pool by what you really run. On AKS it cannot be changed afterwards without a new pool.

### Example 3: addresses for 100 nodes

> [!info] Illustrative
> My arithmetic. One extra node during upgrades, default settings.

| | Addresses taken from your cloud network | Smallest range |
|---|---|---|
| GKE | Pods: 100 × 256 = 25,600. Nodes: 100 more from the primary range | `/17` for pods (32,768 addresses, room for 128 nodes) |
| AKS Overlay | Nodes only: 100 + 1, and 5 reserved by Azure = 106. Pods use a private range: 101 × `/24` | `/25` for nodes. `/17` private for pods |
| AKS Node Subnet | 101 × (1 + 30) = 3,131, and 5 reserved | `/20` (4,096) |

In the GKE case, a `/18` ends at 64 nodes. The autoscaler then cannot add nodes, although there is quota. On the other hand, pods on GKE can be reached directly and appear with their own address in firewall logs. That is what you pay the addresses for.

## Good practice

- **Choose the channel by environment.** **Documented** by Google: Rapid for testing, Regular or Stable for production. On AKS, set `stable` together with a maintenance window. Microsoft names this combination as the way to avoid forced upgrades.
- **Upgrade the test cluster one channel or one week earlier than production.** **Rule of thumb:** it finds problems while production can still wait. Test it by checking which version each cluster will get next.
- **Create GKE clusters as regional clusters.** **Documented.** A zonal cluster has one control plane and a lower SLA.
- **Never run production on the Free tier of AKS.** **Documented.** It has no SLA and a smaller control plane.
- **Write requests on every container**, inside the limits of the managed mode. **Documented** by Google. The defaults of 0.5 CPU and 2 GiB are rarely what you want.
- **Give each trust level its own Google project.** **Documented**, because of identity sameness.
- **Disable local accounts on AKS, and restrict the metadata service** when the feature leaves preview. **Documented.**
- **Use a dedicated identity for GKE nodes** with few permissions instead of the Compute Engine default service account. **Documented.**
- **Name plugin, data plane, storage class and load balancer class explicitly.** **Rule of thumb:** defaults changed on both platforms between 1.35 and 1.38. Test it by creating the same cluster twice, on two versions, and comparing.
- **Use the Gateway API for new entry points.** **Documented** by both. Ingress is in maintenance mode on GKE, and the NGINX add-on of AKS is out of support.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| GKE: the cluster was upgraded overnight | This is normal. No window or exclusion was set | Set a maintenance window, and an exclusion for critical weeks |
| GKE: 403 from the new endpoint, although RBAC is right | `container.clusters.connect` is missing | Grant a role that contains it, for example `roles/container.clusterViewer` |
| GKE: a pipeline with a ServiceAccount token cannot log in to a new cluster | The DNS endpoint does not accept it by default | Use an IAM identity, or enable token login for the endpoint |
| GKE: `GKE Warden authz [denied by managed-namespaces-limitation]` | You changed something in `kube-system` in Autopilot | Use your own namespace |
| GKE: an Ingress does nothing | Only `ingressClassName` is set | Set the annotation, or use a Gateway |
| GKE: pods lose Google access after a new egress policy | The metadata server is blocked | Allow it, as shown under Networking |
| GKE: no new nodes, quota is free | The pod range is used up | Add another pod range, or lower the pods per node in new pools |
| GKE: pods of a StatefulSet run on unexpected small machines in Autopilot | The old disk type exists only for them | Use a Hyperdisk class or name a machine family |
| GKE: the upgrade to 1.39 is blocked | Policy Controller is installed | Move the policies, then remove it |
| AKS: the upgrade fails when it drains a node | A budget allows no eviction | Fix the budget, start the upgrade again |
| AKS: pods have no Azure token | The label is missing on the pod template, or the pods are older than the change | Add the label, create the pods again |
| AKS: `AADSTS700211` after the first identity binding | The webhook pods are not updated yet, often for lack of CPU on system nodes | Make room, then create the pods again |
| AKS: `AADSTS700212` | The token's audience does not match the credential | Project a second token with the right audience |
| AKS: egress to pods blocked in spite of `0.0.0.0/0` | Cilium does not apply `ipBlock` to pods | Add `namespaceSelector` and `podSelector` |
| AKS: a webhook never sees `kube-system` | Admissions enforcer | Intended. Use the label only if you must |
| AKS: a pod is refused in Automatic, message about probes or `latest` | Deployment safeguards | Correct the manifest, or exempt the namespace |
| AKS: scaling fails with an old node image | The image has been retired, for example Azure Linux 2.0 | Move to a supported OS version |
| Both: Argo CD or Flux shows endless drift | The platform changes requests | Write values that it accepts |

## Debugging

First find out what kind of cluster you have. Many answers depend on it.

```bash
# What am I connected to, and as whom?
kubectl version
kubectl auth whoami
kubectl get nodes -L cloud.google.com/gke-nodepool -L kubernetes.azure.com/mode

# GKE: mode, channel, version, network
gcloud container clusters describe my-cluster --location europe-west1

# AKS: mode, tier, channel, network plugin and data plane
az aks show --resource-group my-group --name my-cluster
az aks get-upgrades --resource-group my-group --name my-cluster

# What did the platform change in my pod?
kubectl -n shop get pod -l app=web -o yaml

# Which data plane is running?
kubectl -n kube-system get daemonset

# Which webhooks and policies are in the way?
kubectl get mutatingwebhookconfigurations,validatingwebhookconfigurations
kubectl get validatingadmissionpolicies
```

Then use the normal methods of [[04 - Troubleshooting Workloads]] and [[06 - Troubleshooting Clusters and Nodes]]. Three habits for both platforms:

- **Read the release notes first** when something changed without you. GKE publishes them per channel, AKS on GitHub.
- **Compare the stored object with your manifest** before you search for the error in the application.
- **Look for the drain** when pods were replaced. An upgrade or a scale-down is the most common reason, and the events of the Node show it ([[03 - Events, Audit Logs and Tracing]]).

### Where the docs and the code differ

The control planes are closed, so there is no code to compare. But both vendors' pages contradict each other in places. All were read on 2026-12-29.

| Topic | What one page says | What another page says | What it means for you |
|---|---|---|---|
| GKE Standard: default StorageClass | "Using the Compute Engine persistent disk CSI Driver": the default uses the in-tree `gcePersistentDisk` plugin | "GKE persistent volumes and provisioning": `standard-rwo` | Run `kubectl get storageclass` |
| GKE: persistent disk driver in Standard | The same driver page: "you must enable" it | "Compare features in Autopilot and Standard clusters": on by default | Check older clusters |
| GKE: alpha clusters and channels | "Standard cluster upgrades": they cannot join a release channel | "About release channels": enrol them in Rapid | The second page is more detailed and names versions |
| AKS Standard: default network | "Introduction to AKS Automatic" and "Configure kubenet": kubenet | "Plan pod networking": Overlay is the general recommendation. Kubenet is called legacy | Name the plugin |
| AKS: default pods per node | "Limits for resources, SKUs, and regions": 30 with Azure CNI | "Azure CNI Overlay": 250 | The first seems to mean the flat variants. Set the value |
| AKS: version 1.38 | Release calendar: preview in November 2026 | Release tracker data of 2026-12-28: no 1.38 | Not available yet |
| AKS: upgrades of unsupported clusters | FAQ and "Automatically upgrade a cluster": done at N-3 already | "Platform-initiated upgrades": from 2027-06-01, 60 days after the end of life | Plan with both. Stay in support |
| AKS: node OS channel in Standard | A note: `NodeImage` is the default since API version 2023-06-01 | The comparison tables: "manual selection required" | Set the channel |
| AKS: Gateway API | "Ingress networking" table: the routing add-on supports the Ingress API only | "Application routing add-on with the Gateway API": supported, and the default in Automatic | The second page is newer |
| AKS: Standard to Automatic | "Managed system node pools": not supported | "Migrate AKS Automatic clusters": supported in preview | Test it before you plan with it |
| AKS: fee of the Free tier | Pricing page and "AKS Free, Standard, and Premium Pricing Tiers": free | Retail price list: a meter `FreeTierInfrastructureCost Uptime SLA` of 0.05 USD per hour since 2026-10-01 | Check your own cost report |
| AKS: admission plugins | The FAQ list does not contain `PodSecurity` | "Use Pod Security Admission": on by default | Test with a labelled namespace |

## Checklist

- [ ] The mode is a decision, not an accident.
- [ ] A maintenance window is set. I know who starts an upgrade, and what happens when support ends.
- [ ] Every PodDisruptionBudget allows at least one eviction.
- [ ] All containers have requests that the platform accepts unchanged.
- [ ] Network policy enforcement was tested with a connection that must fail.
- [ ] Critical claims name their StorageClass. No workload uses the permissions of the node.
- [ ] **GKE:** regional cluster, private nodes, no channel "none". The pod range has a `/24` for each node of the largest size.
- [ ] **GKE:** pipelines can log in to the DNS endpoint. Clusters in one project trust each other. Policy Controller is gone before 1.39.
- [ ] **AKS:** Standard or Premium tier. Entra ID on, local accounts off. Auto-upgrade channel and node OS channel set.
- [ ] **AKS:** Overlay instead of kubenet, Cilium instead of Azure NPM, `maxPods` chosen per pool, no Ingress left on the NGINX add-on.

## Try it yourself

These need a throwaway cluster on the platform, which costs money. Delete it afterwards.

1. **See the platform edit your pod.** Goal: know every change. Apply a Deployment without requests to a cluster in the managed mode. Compare the stored Pod with your manifest, and find out who made each change.
2. **Find the second authorization system.** Goal: understand a permission that RBAC does not explain. Give a test identity a read role in the cloud's own system only. Compare what `kubectl auth can-i --list` shows with what the identity can really do.
3. **Prove that a policy is enforced.** Goal: trust your network policies. Create a default-deny policy in a test namespace, and observe a connection that should fail. Then allow it with an `ipBlock`, and with a selector.

## Sources

Vendor pages were read on 2026-12-29 as full page text. The date behind each link is the page's own "last updated" date. Page titles are the vendors', with "AKS" for the long product name.

**Google Kubernetes Engine**

- **Versions and upgrades:** [GKE versioning and support](https://docs.cloud.google.com/kubernetes-engine/versioning) (2026-12-18); [About GKE cluster upgrades](https://docs.cloud.google.com/kubernetes-engine/upgrades) (2026-12-18); [GKE release schedule](https://docs.cloud.google.com/kubernetes-engine/docs/release-schedule) (2026-12-25); [GKE release notes](https://docs.cloud.google.com/kubernetes-engine/docs/release-notes) (newest entry 2026-12-23); [GKE 1.38 changelog](https://docs.cloud.google.com/kubernetes-engine/docs/changelogs/1.38) (2026-12-23); [About release channels](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/release-channels) (2026-12-16); [Maintenance windows and exclusions](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/maintenance-windows-and-exclusions) (2026-12-16); [Manually upgrade a cluster's control plane or node pools](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/upgrading-a-cluster) (2026-12-18); [Standard cluster upgrades](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/cluster-upgrades) (2026-12-17); [Node upgrade strategies](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/node-pool-upgrade-strategies) (2026-12-16)
- **Modes and limits:** [Quotas and limits](https://docs.cloud.google.com/kubernetes-engine/quotas) (2026-12-16); [Enforce Autopilot security policies in Standard clusters](https://docs.cloud.google.com/kubernetes-engine/security/autopilot-cluster-policies-standard) (2026-12-16); [GKE Autopilot overview](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-overview) (2026-12-22); [About GKE modes of operation](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/choose-cluster-mode) (2026-12-16); [Compare features in Autopilot and Standard clusters](https://docs.cloud.google.com/kubernetes-engine/docs/resources/autopilot-standard-feature-comparison) (2026-12-22); [GKE Autopilot security measures](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-security) (2026-12-16); [Resource requests in Autopilot](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-resource-requests) (2026-12-16); [About Autopilot mode workloads in GKE Standard](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/about-autopilot-mode-standard-clusters) (2026-12-16); [Autopilot partners](https://docs.cloud.google.com/kubernetes-engine/docs/resources/autopilot-partners) (2026-12-16)
- **Control plane and access:** [GKE cluster architecture](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/cluster-architecture) (2026-12-16); [Control plane security](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/control-plane-security) (2026-12-22); [About network isolation in GKE](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/network-isolation) (2026-12-22); [Access control](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/access-control) (2026-12-22); [Authorize actions in clusters using role-based access control](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/role-based-access-control) (2026-12-22)
- **Networking:** [VPC-native clusters](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/alias-ips) (2026-12-10); [GKE Dataplane V2](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/dataplane-v2) (2026-12-10); [Control communication between Pods and Services using network policies](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/network-policy) (2026-12-14); [About kube-dns for GKE](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/kube-dns) (2026-12-10); [About Cloud DNS for GKE](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/about-cloud-dns) (2026-12-10); [About LoadBalancer Services](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/service-load-balancer) (2026-12-10); [GKE Ingress for Application Load Balancers](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/ingress) (2026-12-10); [About Gateway API](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/gateway-api) (2026-12-10); [GatewayClass capabilities](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/gatewayclass-capabilities) (2026-12-17)
- **Workload identity:** [About Workload Identity Federation for GKE](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/workload-identity) (2026-12-16)
- **Storage:** [GKE persistent volumes and provisioning](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/persistent-volumes) (2026-12-16); [Using the Compute Engine persistent disk CSI Driver](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/persistent-volumes/gce-pd-csi-driver) (2026-12-16); [Access Filestore instances with the Filestore CSI driver](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/persistent-volumes/filestore-csi-driver) (2026-12-16); [Storage for GKE clusters overview](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/storage-overview) (2026-12-17)
- **Nodes and autoscaling:** [About GKE cluster autoscaling](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/cluster-autoscaler) (2026-12-16); [About node pool auto-creation](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/node-auto-provisioning) (2026-12-16); [About custom ComputeClasses](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/about-custom-compute-classes) (2026-12-17); [Spot VMs](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/spot-vms) (2026-12-16); [About GKE node sizing](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/plan-node-sizes) (2026-12-16); [Node images](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/node-images) (2026-12-16); [About node pools](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/node-pools) (2026-12-18); [Auto-repair nodes](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/node-auto-repair) (2026-12-16)
- **Security:** [Using Shielded GKE Nodes](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/shielded-gke-nodes) (2026-12-16); [Encrypt workload data in-use with Confidential GKE Nodes](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/confidential-gke-nodes) (2026-12-16); [Best practices for hardening your cluster's security](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/hardening-your-cluster) (2026-12-16); [Apply predefined Pod-level security policies using PodSecurity](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/podsecurityadmission) (2026-12-16); [Ensure control plane stability when using webhooks](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/optimize-webhooks) (2026-12-16); [Migrate from Policy Controller](https://docs.cloud.google.com/kubernetes-engine/docs/deprecations/policy-controller) (2026-12-16)
- [Google Kubernetes Engine pricing](https://cloud.google.com/kubernetes-engine/pricing) and [Google Kubernetes Engine Service Level Agreement](https://cloud.google.com/kubernetes-engine/sla)

**Azure Kubernetes Service**

- **Versions and upgrades:** [Supported Kubernetes Versions in AKS](https://learn.microsoft.com/en-us/azure/aks/supported-kubernetes-versions) (2026-10-21); [Long-Term Support for AKS Versions](https://learn.microsoft.com/en-us/azure/aks/long-term-support) (2026-12-03); [Platform-initiated upgrades in AKS](https://learn.microsoft.com/en-us/azure/aks/platform-initiated-upgrades) (2026-10-10); [Automatically Upgrade an AKS Cluster](https://learn.microsoft.com/en-us/azure/aks/auto-upgrade-cluster) (2026-11-18); [Autoupgrade Node OS Images in AKS](https://learn.microsoft.com/en-us/azure/aks/auto-upgrade-node-os-image) (2026-11-18); [Use Planned Maintenance to Schedule and Control Upgrades for AKS Clusters](https://learn.microsoft.com/en-us/azure/aks/planned-maintenance) (2026-10-20); [Upgrade the AKS Cluster Control Plane](https://learn.microsoft.com/en-us/azure/aks/upgrade-aks-control-plane) (2026-07-31); [Configure rolling upgrades for AKS node pools](https://learn.microsoft.com/en-us/azure/aks/upgrade-aks-node-pools-rolling) (2026-09-16); [Roll Back Node Pool Versions in AKS](https://learn.microsoft.com/en-us/azure/aks/roll-back-node-pool-version) (2026-10-10); [Stop AKS Cluster Upgrades Automatically on API Breaking Changes](https://learn.microsoft.com/en-us/azure/aks/stop-cluster-upgrade-api-breaking-changes) (2026-10-10)
- **Modes, tiers, limits and support:** [AKS Core Concepts](https://learn.microsoft.com/en-us/azure/aks/core-aks-concepts) (2026-10-20); [Introduction to AKS Automatic](https://learn.microsoft.com/en-us/azure/aks/intro-aks-automatic) (2026-09-17); [Overview of AKS Automatic Clusters with Managed System Node Pools](https://learn.microsoft.com/en-us/azure/aks/automatic/aks-automatic-managed-system-node-pools-about) (2026-12-08); [Migrate AKS Automatic clusters and managed system node pools](https://learn.microsoft.com/en-us/azure/aks/automatic/aks-automatic-sku-migration) (2026-10-30); [AKS Free, Standard, and Premium Pricing Tiers](https://learn.microsoft.com/en-us/azure/aks/free-standard-pricing-tiers) (2026-10-20); [Limits for resources, SKUs, and regions in AKS](https://learn.microsoft.com/en-us/azure/aks/quotas-skus-regions) (2026-10-20); [Support Policies for AKS](https://learn.microsoft.com/en-us/azure/aks/support-policies) (2026-10-20); [AKS Frequently Asked Questions](https://learn.microsoft.com/en-us/azure/aks/faq) (2026-09-16); [Reliability in AKS](https://learn.microsoft.com/en-us/azure/reliability/reliability-aks) (2026-11-23)
- **Nodes and autoscaling:** [Use System Node Pools in AKS](https://learn.microsoft.com/en-us/azure/aks/use-system-pools) (2026-10-20); [Use labels in AKS cluster](https://learn.microsoft.com/en-us/azure/aks/use-labels) (2026-12-16); [Node Images in AKS](https://learn.microsoft.com/en-us/azure/aks/node-images) (2026-11-18); [Node resource reservations in AKS](https://learn.microsoft.com/en-us/azure/aks/node-resource-reservations) (2026-10-20); [Automatically Repair AKS Nodes](https://learn.microsoft.com/en-us/azure/aks/node-auto-repair) (2026-12-02); [Deploy a Fully Managed Resource Group with Node Resource Group Lockdown in AKS](https://learn.microsoft.com/en-us/azure/aks/node-resource-group-lockdown) (2026-10-20); [Add an Azure Spot node pool to AKS cluster](https://learn.microsoft.com/en-us/azure/aks/spot-node-pool) (2026-10-20); [About Azure Spot Virtual Machines - Azure Virtual Machines](https://learn.microsoft.com/en-us/azure/virtual-machines/spot-vms) (2026-11-20); [Overview of Node Auto-Provisioning (NAP) in AKS](https://learn.microsoft.com/en-us/azure/aks/node-auto-provisioning) (2026-12-14); [AKS Scaling Overview - HPA, VPA, Cluster Autoscaler, and KEDA](https://learn.microsoft.com/en-us/azure/aks/concepts-scale) (2026-08-14); [Cluster autoscaling in AKS overview](https://learn.microsoft.com/en-us/azure/aks/cluster-autoscaler-overview) (2026-09-05)
- **Networking:** [CNI Networking in AKS](https://learn.microsoft.com/en-us/azure/aks/concepts-network-cni-overview) (2026-07-31); [Overview of Azure CNI Overlay Networking in AKS](https://learn.microsoft.com/en-us/azure/aks/concepts-network-azure-cni-overlay) (2026-07-31); [AKS Legacy Container Networking Interfaces (CNI)](https://learn.microsoft.com/en-us/azure/aks/concepts-network-legacy-cni) (2026-07-03); [Configure kubenet networking in AKS](https://learn.microsoft.com/en-us/azure/aks/configure-kubenet) (2026-07-31); [Plan Pod Networking for AKS Workloads](https://learn.microsoft.com/en-us/azure/aks/plan-pod-networking) (2026-09-09); [Configure Azure CNI Powered by Cilium in AKS](https://learn.microsoft.com/en-us/azure/aks/azure-cni-powered-by-cilium) (2026-08-24); [Update Azure CNI IP Address Management (IPAM) Mode and Data Plane Technology for AKS Clusters](https://learn.microsoft.com/en-us/azure/aks/update-azure-cni) (2026-06-03); [Secure Pod Traffic with Network Policies in AKS](https://learn.microsoft.com/en-us/azure/aks/use-network-policies) (2026-12-23); [Configure kube-proxy (iptables/IPVS/nftables) (Preview)](https://learn.microsoft.com/en-us/azure/aks/configure-kube-proxy) (2026-07-03); [Configure LocalDNS in AKS](https://learn.microsoft.com/en-us/azure/aks/localdns-custom) (2026-12-08)
- **Load balancing and ingress:** [Use a Public Standard Load Balancer in AKS](https://learn.microsoft.com/en-us/azure/aks/load-balancer-standard) (2026-09-10); [Create an Internal Load Balancer in AKS](https://learn.microsoft.com/en-us/azure/aks/internal-lb) (2026-07-31); [Ingress Networking in AKS](https://learn.microsoft.com/en-us/azure/aks/concepts-network-ingress) (2026-11-04); [AKS managed NGINX ingress with the application routing add-on](https://learn.microsoft.com/en-us/azure/aks/app-routing) (2026-10-27); [AKS Application Routing Add-On with the Kubernetes Gateway API](https://learn.microsoft.com/en-us/azure/aks/app-routing-gateway-api) (2026-12-01); [AKS Managed Gateway API Installation](https://learn.microsoft.com/en-us/azure/aks/managed-gateway-api) (2026-09-10); [What is Application Gateway for Containers?](https://learn.microsoft.com/en-us/azure/application-gateway/for-containers/overview) (2026-12-16)
- **Identity:** [Access and Identity in AKS](https://learn.microsoft.com/en-us/azure/aks/concepts-identity) (2026-06-25); [Cluster authentication concepts in AKS](https://learn.microsoft.com/en-us/azure/aks/concepts-cluster-authentication) (2026-12-19); [Cluster authorization concepts in AKS](https://learn.microsoft.com/en-us/azure/aks/concepts-cluster-authorization) (2026-04-23); [Use Microsoft Entra ID Authorization for the Kubernetes API in AKS](https://learn.microsoft.com/en-us/azure/aks/entra-id-authorization) (2026-08-18); [Manage local accounts with Microsoft Entra integration](https://learn.microsoft.com/en-us/azure/aks/local-accounts) (2026-04-23); [Use a Microsoft Entra Workload ID on AKS](https://learn.microsoft.com/en-us/azure/aks/workload-identity-overview) (2026-10-20); [Identity bindings for AKS](https://learn.microsoft.com/en-us/azure/aks/identity-bindings-concepts) (2026-11-19); [Use the OpenID Connect (OIDC) Issuer in AKS](https://learn.microsoft.com/en-us/azure/aks/use-oidc-issuer) (2026-10-20); [Block pod access to the IMDS endpoint (preview)](https://learn.microsoft.com/en-us/azure/aks/imds-restriction) (2026-06-11)
- **Storage and security:** [Storage in AKS](https://learn.microsoft.com/en-us/azure/aks/concepts-storage) (2026-11-09); [Create and Manage Persistent Volumes with Azure Disks in AKS](https://learn.microsoft.com/en-us/azure/aks/create-volume-azure-disk) (2026-10-16); [Use Container Storage Interface (CSI) Drivers on AKS](https://learn.microsoft.com/en-us/azure/aks/csi-storage-drivers) (2026-08-04); [Security in AKS](https://learn.microsoft.com/en-us/azure/aks/concepts-security) (2026-09-18); [Trusted Launch with AKS](https://learn.microsoft.com/en-us/azure/aks/use-trusted-launch) (2026-11-20); [Pod sandboxing with AKS](https://learn.microsoft.com/en-us/azure/aks/use-pod-sandboxing) (2026-12-07); [Data encryption at rest concepts for AKS](https://learn.microsoft.com/en-us/azure/aks/kms-data-encryption-concepts) (2026-12-03); [Use Pod Security Admission in AKS](https://learn.microsoft.com/en-us/azure/aks/use-psa) (2026-10-20); [Use Deployment Safeguards to Enforce Best Practices in AKS](https://learn.microsoft.com/en-us/azure/aks/deployment-safeguards) (2026-10-20); [Learn Azure Policy for Kubernetes - Azure Policy](https://learn.microsoft.com/en-us/azure/governance/policy/concepts/policy-for-kubernetes) (2026-08-28); [Add-ons, extensions, and other integrations with AKS](https://learn.microsoft.com/en-us/azure/aks/integrations) (2026-11-04)
- [AKS release tracker](https://releases.aks.azure.com/), its published data with the time stamp 2026-12-28
- AKS release notes: the GitHub repository `Azure/AKS`, releases 2026-07-17 to 2026-10-25 (the newest one on 2026-12-29)
- [Azure retail prices API](https://prices.azure.com/api/retail/prices), service "Azure Kubernetes Service", region `eastus`: meters "Uptime SLA", "FreeTierInfrastructureCost Uptime SLA", "Long Term Support" and "Automatic Hosted Control Plane"
- [Azure Kubernetes Service (AKS) pricing](https://azure.microsoft.com/en-us/pricing/details/kubernetes-service/)

**Upstream**

- Version Skew Policy: `/releases/version-skew-policy/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- Admission Controllers: `/docs/reference/access-authn-authz/admission-controllers/`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `staging/src/k8s.io/apiserver/plugin/pkg/authorizer/webhook/webhook.go` (function `RulesFor`), `pkg/kubeapiserver/options/plugins.go` (admission plugins on by default)

The EKS facts and their sources are in [[01 - EKS - What Differs]].

## Self-check questions

1. A colleague wants to test a feature that is new in Kubernetes 1.38. On which of the two platforms can she do it today, and why should it not be production?
2. You do nothing for two years. What happens to a GKE cluster in the Regular channel, and what to an AKS Standard cluster?
3. A PodDisruptionBudget allows no eviction. How does a node upgrade end on GKE, and how on AKS?
4. A Deployment without `resources` runs well on GKE Standard. What changes in Autopilot, and what in AKS Automatic?
5. Two teams have one GKE cluster each, in the same Google project. Why can one team get the cloud permissions of the other?
6. A pod on AKS with the right ServiceAccount annotation gets no Azure token. What do you check first?
7. You need 200 nodes, and the network team gives you a `/24`. Which model fits, and which does not?
8. `kubectl auth can-i --list` shows no right to delete pods, but a user can delete them. How is that possible on both platforms?

> [!success]- Answers
> 1. On GKE, in the Rapid channel. Versions that exist only in Rapid are not covered by the SLA, and Google recommends the channel for pre-production. AKS does not offer 1.38 yet.
> 2. Google upgrades the GKE cluster again and again, within the windows you set. The AKS cluster stays on its version, because the default channel is `none`. It falls out of support after about a year, and from 2027-06-01 AKS upgrades it 60 days after the end of life, outside your window and even if removed APIs are in use.
> 3. GKE waits one hour and then removes the pods by force, and the upgrade continues. AKS waits 30 minutes by default, and then the upgrade stops until you start it again.
> 4. Autopilot adds requests of 0.5 vCPU, 2 GiB and 1 GiB of ephemeral storage per container, and you pay for them. Automatic adds 500m CPU and 2 GiB as request and as limit, so the CPU is also capped. It may also refuse the pod because of missing probes.
> 5. Both clusters share the project's workload identity pool. Identities consist of namespace and ServiceAccount name, not of the cluster. Whoever creates the same names gets the same identity.
> 6. The label `azure.workload.identity/use: "true"` on the *pod template*. Only labelled pods are changed by the webhook. Then check whether the pod is newer than the change, and whether the federated credential names the right issuer and ServiceAccount.
> 7. AKS with Overlay: only the nodes need addresses, and a `/24` has 251 usable ones in Azure. GKE needs a `/24` *per node* for pods. AKS Node Subnet would need 31 addresses per node with the default settings.
> 8. A second authorizer allows it: IAM on GKE, Azure role assignments on AKS (or the local administrator account). The list comes from RBAC, and the webhook authorizer of v1.38 cannot list its rules.

**Next:** [[Kubernetes/13 Putting It Together/_landing]]
