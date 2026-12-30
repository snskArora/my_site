#kubernetes #ecosystem #operations

# Multi-Cluster Kubernetes

> [!abstract] What you will learn
> - Good and bad reasons for a second cluster, and what every further cluster costs.
> - The four models for running several clusters, and why stretching one cluster over regions is usually the wrong one.
> - What identity, permissions and policy mean when each cluster is its own island.
> - The Multi-Cluster Services API: `ServiceExport`, `ServiceImport`, the `clusterset.local` names, and the rules for conflicts, traced step by step for one Service.
> - The state of the other SIG Multicluster APIs: ClusterProfile, PlacementDecision, ClusterProperty and Work.
> - How the fleet tools differ: Argo CD ApplicationSets, Open Cluster Management, Karmada, Cluster API and MultiKueue.
> - What never replicates between clusters, and how to calculate an honest failover time.
> - How to decide that one cluster is enough.

## Summary

A Kubernetes cluster ends at its API server. Names, Services, permissions, Leases and controllers know nothing about any other cluster. Core Kubernetes v1.38 has no object that says "these two clusters belong together". Everything in this file is therefore built *on top*, with custom resources, agents and networks that you choose and operate.

That gives four separate problems. People often buy a tool for one and expect it to solve the others:

| Problem | Question | Typical answer |
|---|---|---|
| **Lifecycle** | Who creates, upgrades and deletes the clusters? | Cluster API, a cloud provider ([[10 - Cluster Lifecycle Tools and Distributions]]) |
| **Delivery** | How does the same configuration reach all of them? | GitOps, Open Cluster Management, Karmada |
| **Connectivity** | How does a pod here call a Service there? | A flat network or gateways, plus the Multi-Cluster Services API or a mesh |
| **State** | Where is the data after a cluster is lost? | Replication by the database. No cluster tool does this for you |

The standard vocabulary comes from SIG Multicluster, the Kubernetes interest group for this subject. A **ClusterSet** is a group of clusters with a high degree of mutual trust and one common authority. Inside it, **namespace sameness** applies: a namespace with a given name is the *same* namespace in every cluster, with the same owner. Most of the APIs below make sense only if this rule is true for you.

The most important sentence for operations is this one: **from the outside, a dead cluster and an unreachable cluster look the same.** Every timer in this file is a guess about which of the two it is.

| Project | Version described here | State |
|---|---|---|
| Multi-Cluster Services (MCS) API | v0.5.2 (2026-07-13) | `v1beta1`. KEP-1645 is `implementable`, stage beta |
| Cluster Inventory API (ClusterProfile, PlacementDecision) | v0.2.0 (2026-10-14) | `v1alpha2`, alpha. KEP-4322 and KEP-5313 are `provisional` |
| About API (ClusterProperty) | No release tag, `master` of 2026-09-14 | `v1beta1`. KEP-2149 stage beta |
| Work API | No release tag, `master` of 2026-11-24 | `v1alpha1`. KEP-6456 is `provisional` |
| Karmada | v1.19.2 (2026-11-30) | Its README names Kubernetes versions up to 1.36 |
| Open Cluster Management (OCM) | v1.4.0 (2026-10-07) | |
| Argo CD | v3.6.7 (2026-12-15) | Tested with 1.34 to 1.37 |
| Submariner | v0.25.0 (2026-11-02) | |
| Cilium Cluster Mesh | v1.20.6 (2026-12-17) | Tested with 1.33 to 1.36 |
| Kueue (MultiKueue) | v0.21.2 (2026-12-17) | MultiKueue is beta |

The versions and states in the table were read on 2026-12-28. A KEP is a Kubernetes Enhancement Proposal, the design document of a feature. All these APIs are CustomResourceDefinitions (CRDs, objects that add new kinds, see [[01 - Custom Resources and CRDs]]). You install them. No Kubernetes version brings them along.

## Why more than one cluster

### The reasons

| Reason | What a second cluster gives | Ask first |
|---|---|---|
| **Blast radius** | A bad webhook, a full etcd, a broken upgrade or a wrong cluster-wide change stops one cluster and not all | Do both clusters get the same change in the same minute? Then you have two clusters and one blast radius |
| **Regions and latency** | Users and data in another region get a near copy, and one region can fail | Is the *data* there as well? |
| **Upgrades** | Test a version on real load, or build a new cluster and move the traffic instead of upgrading in place | Can your traffic be moved in small steps? |
| **Scale** | Distance from the documented limits, and smaller fan-out for each change ([[08 - Scale Limits and Performance]]) | Have the usual fixes for one cluster been tried? |
| **Tenancy and compliance** | Separate administrators, keys, audit logs and locations. The strongest isolation that Kubernetes users have ([[11 - Multi-Tenancy]]) | Would a virtual control plane be enough? |
| **Edge** | A shop, a ship or a factory keeps working when its line to the centre is cut | Who upgrades three hundred small clusters? |

Zones are *not* in the list. The documentation describes one cluster that runs across several zones of a region, and recommends at least three zones for the control plane when availability matters. The loss of a zone is a problem that one cluster can solve ([[05 - High Availability Control Planes]]). The loss of a region is not.

### The price

- **Everything fixed is paid again:** control plane, DNS, ingress, monitoring, policy engine, spare nodes. [[09 - Cost and Efficiency]] has the table.
- **Configuration drifts.** Two clusters that are changed by hand are different after a month.
- **A new class of failure appears:** partial connection between healthy clusters.
- **Data gets harder.** Two writers in two places need replication, and replication has a delay or a price per write.
- **Debugging gets one more dimension.** The first question is always "in which cluster?".

## Four models

```mermaid
flowchart TB
  subgraph A["1. Independent clusters, shared delivery"]
    G1["Git"] --> A1["cluster eu-1"]
    G1 --> A2["cluster us-1"]
  end
  subgraph B["2. Hub with members"]
    H["hub: inventory and work lists"]
    M1["agent in eu-1"] -- "pulls" --> H
    M2["agent in us-1"] -- "pulls" --> H
  end
  subgraph C["3. Federation control plane"]
    F["extra API server and scheduler"] -- "places Deployments" --> C1["eu-1"]
    F --> C2["us-1"]
  end
  subgraph D["4. One stretched cluster"]
    E["etcd member, region 1"] --- E2["etcd member, region 2"]
    E2 --- E3["etcd member, region 3"]
  end
```

**1. Independent clusters with shared delivery.** Each cluster stands alone. The same Git repository feeds all of them, with an overlay for each ([[01 - Kustomize]], [[03 - GitOps and Progressive Delivery]]). There is no common brain, so there is nothing central to lose. Placement is a decision of people: a directory says what runs where. This is the model to start with.

**2. A hub with members.** One cluster holds the inventory, and a list of work for each member. An agent in each member fetches its list and applies it. If the hub is down, the members keep what they have. New changes wait.

**3. A federation control plane.** An API server that looks like Kubernetes but starts no pods. You create a Deployment there, a policy says how it is divided, and a scheduler spreads replicas over clusters. This is the most powerful model and the largest dependency: a program now moves workloads between clusters. The Kubernetes project's own attempt, KubeFed, was archived in 2023. The SIG named no successor.

**4. A stretched cluster.** One cluster whose control plane spans regions. This is not multi-cluster at all, but it is often proposed instead.

### Why a stretched cluster is discouraged

[[05 - High Availability Control Planes]] has the measurements of this argument. In short:

- Every write waits for a majority of etcd members, so for at least one round trip between regions. At 50 ms, ten dependent writes through a follower take about one second.
- etcd's documentation asks for an election timeout of at least ten times the round trip. The defaults reach their limit at 100 ms. Larger timers make each leader failure longer.
- Two regions are no better than one, because one of them always holds the majority.
- **It keeps the blast radius.** One bad upgrade, one full etcd or one wrong ClusterRole still hits all regions. This was the reason for a second region in the first place.

The Kubernetes page on several zones speaks about zones *within* one region. The rule of thumb from that file: if voting members are more than about 10 ms apart, compare the design with two clusters before you build it.

## Knowing your clusters: identity and inventory

### A cluster has no name

Kubernetes does not store a name for the cluster itself. The entry in your kubeconfig is your private label. Two objects of the **About API** fill the gap. Its only kind is the cluster-scoped `ClusterProperty`, a name and a value:

```yaml
apiVersion: about.k8s.io/v1beta1
kind: ClusterProperty
metadata:
  name: cluster.clusterset.k8s.io
spec:
  value: eu-1
---
apiVersion: about.k8s.io/v1beta1
kind: ClusterProperty
metadata:
  name: clusterset.k8s.io
spec:
  value: shop-production
```

| Property | Meaning | Rule |
|---|---|---|
| `cluster.clusterset.k8s.io` | The cluster ID | Unique in the ClusterSet, and unchanged while the cluster is a member. A DNS name, below 128 characters |
| `clusterset.k8s.io` | The ClusterSet to which this cluster belongs | Present only while it is a member. A cluster is in one ClusterSet at a time |

The KEP recommends the UID of the namespace `kube-system` as an ID, because it is unique without coordination. A readable name is allowed too. The ID becomes part of DNS names and should also be the `cluster` label in your metrics, so *I* prefer a short readable one and a check for duplicates.

Nothing in core Kubernetes reads these objects. An implementation may ignore them. Cilium, for example, has its own cluster name and number in its configuration. If you have both, keep them equal.

### ClusterProfile: a standard inventory

Every fleet tool has its own object for "a cluster": a Secret in Argo CD, a `Cluster` in Karmada, a `ManagedCluster` in OCM. The **ClusterProfile API** wants to be the common form, so that a scheduler or a delivery tool can read any inventory.

A **cluster manager** (the tool that knows the clusters) writes one ClusterProfile for each member cluster. All profiles in one namespace of a hub cluster form one **inventory**. **Consumers** read it.

```yaml
apiVersion: multicluster.x-k8s.io/v1alpha2
kind: ClusterProfile
metadata:
  name: eu-1
  namespace: fleet
  labels:
    x-k8s.io/cluster-manager: platform
spec:
  displayName: eu-1
  clusterManager:
    name: platform
```

`spec.clusterManager` cannot be changed later. The useful part is `status`, which the manager writes: `version.kubernetes`, `properties` (copied from the member's ClusterProperty objects), conditions such as `ControlPlaneHealthy` and `Joined`, and `accessProviders`.

`accessProviders` solves a real problem: *how does a controller log in to the cluster that it found?* The profile holds only the address, the CA certificate and the name of a method. It must never hold a secret. The consumer starts a small plugin program for that method, with the same protocol that kubeconfig uses for `exec` plugins, and receives a credential for *its own* identity. The KEP recommends workload identity federation for this.

> [!info] State of the API
> Alpha. In v0.2.0 the CRD serves `v1alpha2` and `v1alpha1`. `v1alpha1` is deprecated but still the *stored* version. The older field `credentialProviders` exists only in `v1alpha1`. Published managers are OCM (behind the alpha gate `ClusterProfile`, off by default), GKE fleets (preview) and KubeFleet. Consumers include MultiKueue (alpha) and an integration for Argo CD. (List of the SIG's site, state of 2026-11-05.)

The same repository has the **PlacementDecision** API: a plain list of chosen clusters, at most 100 for each object. A scheduler writes it, and any tool can act on it. It separates "where should this run?" from "bring it there". OCM v1.4.0 can write it behind the alpha gate `SIGPlacementDecision`.

### Permissions: every cluster is its own issuer

Nothing about identity crosses a cluster boundary by itself. A ServiceAccount token is signed with the key of one cluster. The API server of another cluster rejects it. RBAC (role-based access control) objects are local as well.

| Who | Needs access to | Common way |
|---|---|---|
| People | All clusters | One login provider for all, configured in each API server ([[02 - Authentication]]). The bindings to roles are still per cluster, so deliver them like any configuration |
| A workload | A cloud service, from any cluster | *Workload identity federation*: the cloud trusts the issuer of each cluster ([[04 - Service Accounts and Workload Identity]]) |
| A controller in A | The API server of B | B trusts A's issuer as an external login provider, or a cloud identity that both accept. The poor alternative is a stored token of B in A |
| A workload in A | A workload in B | Mutual TLS with SPIFFE identities, from a mesh or SPIRE |

Three details decide whether this works:

1. **Each cluster needs its own issuer URL.** kubeadm's default is `https://kubernetes.default.svc.<cluster domain>`. It is the same text in every cluster, and nobody outside can reach it. Two such clusters cannot even trust each other, because an API server refuses an external issuer with the same URL as its own. Choose a unique public URL when you create the cluster.
2. **Trust in one more cluster is one more entry.** A cloud role that trusts `system:serviceaccount:shop:web` from the issuer of `eu-1` does not know `us-1`. When you build a replacement cluster during an incident, this entry is what people forget. Automate it with the creation of the cluster.
3. **A SPIFFE trust domain is a decision about sameness.** SPIFFE names look like `spiffe://<trust domain>/ns/shop/sa/web`. If two clusters share the root certificate *and* the trust domain, then the account `web` in `shop` is one identity in both. A policy that admits it admits both. This is namespace sameness applied to security. With one trust domain for each cluster you can tell them apart, and must federate them. Istio allows several trust domains in one mesh, as long as the clusters share a root of trust.

> [!warning] The weakest member sets the level
> In a ClusterSet, whoever controls the namespace `shop` in the least protected cluster acts as `shop` everywhere. Cilium's documentation says it plainly for its own case: all clusters of a Cluster Mesh form a single trust domain, and only clusters with equivalent security should be connected. Do not put a test cluster and production into one ClusterSet.

## Configuration and policy across clusters

### Push or pull

The KEP of the Work API compares the two directions. The choice matters more than the tool.

| | Push: the centre connects to each cluster | Pull: an agent in each cluster connects to the centre |
|---|---|---|
| Network | Every API server must be reachable from the centre | Only the centre must be reachable. Works behind NAT and firewalls |
| Credentials | The centre holds strong credentials for *all* clusters | Each cluster holds one weak credential for its own list |
| Stolen centre | Direct access to every cluster | Attacker can still publish work that all agents apply |
| Scale | The centre does all the work | Work is spread over the agents |
| Feedback | The centre sees at once that a cluster is gone | The centre only sees that an agent is silent |

Neither column is safe against a stolen centre. A pull agent with cluster-administrator rights applies whatever the centre says. Limit the *agent's* rights too.

### Argo CD ApplicationSets

One Argo CD can manage many clusters. Each is a Secret with its address and credentials. The ApplicationSet controller has a **cluster generator**, which creates one Application for each such Secret:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: web
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - clusters:
        selector:
          matchLabels:
            tier: production
  template:
    metadata:
      name: 'web-{{.nameNormalized}}'
    spec:
      project: shop
      source:
        repoURL: https://git.example.com/platform/shop.git
        targetRevision: main
        path: 'apps/web/{{.metadata.labels.region}}'
      destination:
        server: '{{.server}}'
        namespace: shop
```

A new cluster with the label `tier: production` gets the application without any further change. The reverse is dangerous: if you remove the label, the generator no longer produces that Application, and by default it is deleted *together with its workloads*. `spec.syncPolicy.preserveResourcesOnDeletion: true` prevents the second half.

This is a push model, so the Argo CD namespace is as sensitive as all clusters together. The Argo CD series starts at [[00 - How to Read This Book]]. Its sub-module "Multi-Cluster and Scale" compares one central instance with one for each cluster.

> [!warning] A fleet-wide commit is a fleet-wide outage
> All clusters read the same branch. A bad commit then reaches every region within minutes, and the second cluster has given you no protection. Roll out by cluster: one cluster first, wait, then the rest. ApplicationSets have progressive syncs for this, and OCM has a rollout strategy. With directories, promote by commit.

### Open Cluster Management: hub and klusterlet

OCM copies the pattern "control plane and kubelet" one level up. The **hub** stores what should run. The **klusterlet**, an agent in each member, pulls and applies it.

- **Joining needs consent on both sides.** The agent asks with a certificate request, and an administrator of the hub approves it. The member's administrator can stop the agent at any time.
- **Each member has its own namespace on the hub,** and the agent may only work there. A `ManifestWork` (`work.open-cluster-management.io/v1`) in the namespace `eu-1` contains manifests for `eu-1`. The agent applies them and writes the result into `status`.
- **`Placement`** (`cluster.open-cluster-management.io/v1beta1`) selects clusters by labels, claims, taints and scores. The result is a list of names. Something else acts on it, for example an ApplicationSet with the cluster decision resource generator.
- **Failure:** the agent renews a Lease, every 60 seconds by default. After five missed periods, about 5 minutes, the hub marks the cluster as unknown (derived from `pkg/registration/hub/lease/controller.go`) and adds the taint `unreachable`. Placements then leave it out unless they tolerate the taint. The workloads in the member keep running.

### Karmada: an API server for all clusters

Karmada runs a real `kube-apiserver` with its own etcd, but without kubelets. A Deployment there is only a template. Two policies turn it into work:

```yaml
apiVersion: policy.karmada.io/v1alpha1
kind: PropagationPolicy
metadata:
  name: web
  namespace: shop
spec:
  resourceSelectors:
    - apiVersion: apps/v1
      kind: Deployment
      name: web
  placement:
    clusterAffinity:
      clusterNames: [eu-1, us-1]
    replicaScheduling:
      replicaSchedulingType: Divided
      replicaDivisionPreference: Weighted
---
apiVersion: policy.karmada.io/v1alpha1
kind: OverridePolicy
metadata:
  name: web-us
  namespace: shop
spec:
  resourceSelectors:
    - apiVersion: apps/v1
      kind: Deployment
      name: web
  overrideRules:
    - targetCluster:
        clusterNames: [us-1]
      overriders:
        imageOverrider:
          - component: Registry
            operator: replace
            value: registry-us.example.com
```

The **PropagationPolicy** says where: which clusters, and whether each gets all replicas (`Duplicated`) or a share (`Divided`). The **OverridePolicy** says what differs. The chain of objects is: template and policy, then a `ResourceBinding` with the chosen clusters, then one `Work` for each cluster, then the real Deployment. Karmada connects to members directly (push) or through `karmada-agent` (pull).

People choose Karmada for automatic failover. Read the defaults first:

> [!warning] Karmada does not move workloads by default
> When a member is not ready, Karmada v1.19 only adds a `NoSchedule` taint, so nothing *new* goes there. Documented: the controller does not add `NoExecute` taints by itself. Eviction needs such a taint, set by you or by a `ClusterTaintPolicy`. It also needs the feature gate `Failover` (beta, off by default) and the flag `--enable-no-execute-taint-eviction=true`. The project gives the reason in its code: a failover moves everything in the cluster and should be a conscious decision.

### The Work API and MultiKueue

The **Work API** of SIG Multicluster is the common core of the last two tools: an object on a hub that contains manifests for one cluster, plus `AppliedWork` in the member as a record for cleaning up. It is `v1alpha1` with a reference controller and no tagged release. In practice you meet OCM's `ManifestWork` and Karmada's `Work`, which are different kinds with the same idea. The KEP advises against sending Secrets this way.

**MultiKueue** solves placement for batch jobs only. A manager cluster queues a job, reserves quota, and copies its Workload to several worker clusters. The first worker that admits it runs the job, the other copies are deleted, and the manager mirrors the status back. The built-in Job controller of the manager ignores such a Job because of `spec.managedBy` ([[07 - Jobs and CronJobs]]). By default all workers are asked at once. The mode `Incremental` asks up to three at a time and waits five minutes between rounds. It is beta and on by default in Kueue v0.21 ([[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]).

### Cluster API: the layer below

Cluster API creates and upgrades the clusters themselves, from objects in a management cluster. It does not deliver applications and does not connect the clusters. If the management cluster fails, the workload clusters keep running, but nobody repairs or scales them. Its Secrets open every cluster ([[10 - Cluster Lifecycle Tools and Distributions]]).

### Policy

Admission policies, network policies, quotas and roles are objects like any other. They reach other clusters only if something delivers them. Three rules:

- **Deliver policy before workloads,** and to all clusters. A failover into a cluster with other rules can end in rejected pods, or in pods that should have been rejected.
- **A NetworkPolicy does not reach across.** The MCS API states as a non-goal to define what NetworkPolicy means for multi-cluster Services. A `podSelector` selects pods of its own cluster. Extensions exist: Cilium can name another cluster with the label `io.cilium.k8s.policy.cluster`. Since v1.19 its policies select only the local cluster unless you do that.
- **Compare, do not assume.** Render the final manifests for two clusters and look at the difference. Each line should have a reason.

## Connecting the networks

A pod address is valid inside its cluster ([[01 - The Network Model and CNI]]). Two clusters built with the same defaults even use the *same* pod and Service ranges. There are two basic answers.

| | Flat network | Gateways |
|---|---|---|
| Idea | Every pod can reach every pod in all clusters directly | Traffic leaves through a gateway in one cluster and enters through a gateway in the other |
| Address ranges | Must not overlap | May overlap, if the gateway translates or works on a higher layer |
| Path | Shortest, no extra bottleneck | An extra hop. The gateway is a limit and a failure domain |
| Source address at the target | The real pod | Often the gateway, so address-based rules lose their meaning |
| Fault isolation | Lower: one routing domain | Higher |
| Examples | Cilium Cluster Mesh, routed cloud networks | Submariner, mesh gateways |

> [!warning] Choose address ranges before the first cluster
> Non-overlapping pod *and* Service ranges cost nothing on the first day. Later they cost a new cluster, because the ranges of a running cluster are very hard to change. Keep one list for all clusters, including the ones that "will never be connected".

**Cilium Cluster Mesh** (v1.20.6) joins clusters that all run Cilium. Each cluster runs `clustermesh-apiserver`, a pod with a small etcd that shows the local state to the others. Pods talk directly from node to node. It requires unique pod ranges, IP connectivity between all nodes, the same datapath mode everywhere, and versions at most one minor release apart. The limit is 255 clusters, or 511 with a setting that can be chosen only at installation. Cilium's transparent encryption with ztunnel does not work together with Cluster Mesh ([[11 - Service Mesh]], [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]).

**Submariner** (v0.25.0) works with several network plugins. One active gateway node in each cluster holds encrypted tunnels to the gateways of the others, by default with IPsec. A *broker*, a set of objects on one cluster's API server, exchanges the addresses. If the broker is down, the tunnels continue with the last known data. With overlapping ranges, the option Globalnet gives each cluster a slice of a common virtual range and translates. Its known issues list only kube-proxy's iptables mode as supported, and need extra steps with Calico.

**A service mesh** connects *services* instead of networks, with mutual TLS from proxy to proxy. Istio supports one network or several. With several, traffic crosses through gateways, and each control plane reads Services and endpoints from the API servers of *all* clusters, with a stored credential for each. By default it balances requests evenly over all clusters. In ambient mode, multi-cluster with several networks is beta. Documented limits: one shared network is untested, clusters without their own control plane are not supported, and waypoints must have the same names everywhere.

The packet-level background is in [[16 - Tunnels and Overlays]] and [[44 - Container and Cloud Networking]]. A tunnel takes bytes from each packet, so check the MTU (the largest packet size) first when small requests work and large ones hang ([[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]).

## Services across clusters: the MCS API

### The two objects

The Multi-Cluster Services API extends the idea of a Service to a ClusterSet. It is a specification with several implementations, and the project states that there is no reference implementation. The controller that implements it is called the **mcs-controller**.

**`ServiceExport`** is written by you. It has the same name and namespace as the Service. That is the whole link:

```yaml
apiVersion: multicluster.x-k8s.io/v1beta1
kind: ServiceExport
metadata:
  name: web
  namespace: shop
```

**`ServiceImport`** is written by the mcs-controller, in every cluster of the ClusterSet that has the namespace `shop`. That includes the exporting clusters:

```yaml
apiVersion: multicluster.x-k8s.io/v1beta1
kind: ServiceImport
metadata:
  name: web
  namespace: shop
spec:
  type: ClusterSetIP
  ips: ["10.96.41.7"]
  ports:
    - name: http
      protocol: TCP
      port: 80
status:
  clusters:
    - cluster: eu-1
    - cluster: us-1
```

If two clusters export `web` in `shop`, they do not create two services. They create **one**, with the endpoints of both. The names decide, and nothing else. This is namespace sameness at work.

### Why it is built this way

- **Nothing is exported by default.** An API of a team is not an API for the whole company. The owner says so, Service by Service.
- **The link is a name, not a selector or a reference.** A selector could match one Service twice, and a reference could point into another namespace. With names, whoever may write in the namespace may export from it, and normal RBAC is enough.
- **It is an object and not an annotation,** because a Service has no place for the state of an export. `ServiceExport.status.conditions` has one.
- **Existing names do not change.** `web.shop.svc.cluster.local` still means the local Service. Only clients that ask for `clusterset.local` get the multi-cluster one.

The last point has a consequence that surprises people: **exporting a Service does not give existing clients any failover.** They must use the new name.

### Names

| Query | Answer |
|---|---|
| `web.shop.svc.clusterset.local` | Type `ClusterSetIP`: the clusterset IP. Type `Headless`: the addresses of ready endpoints from all clusters, or a subset |
| `db-0.eu-1.db.shop.svc.clusterset.local` | Headless only: the pod with the hostname `db-0` in the cluster `eu-1` |
| `_http._tcp.web.shop.svc.clusterset.local` | SRV records with port and name |
| `eu-1.web.shop.svc.clusterset.local` | Must not exist. The form is reserved |

The last row is deliberate. Two Services with the same name are *the same*, so there is no name for "only the ones in eu-1". If you need that, export two Services with different names, for example `web-eu` and `web-us`.

CoreDNS can answer these names itself. The option `multicluster` of its `kubernetes` plugin is part of CoreDNS v1.15.0, the version that kubeadm v1.38 installs. It is not switched on. The zone must also be in the plugin's own zone list:

```text
kubernetes cluster.local clusterset.local in-addr.arpa ip6.arpa {
    pods insecure
    fallthrough in-addr.arpa ip6.arpa
    multicluster clusterset.local
    ttl 30
}
```

> [!warning] Grant the permission before you change the Corefile
> kubeadm's ClusterRole for CoreDNS does not include `serviceimports`. With the option on, CoreDNS reports itself as ready only after it has read all ServiceImports. If the permission or the CRD is missing, that never happens. The `reload` plugin loads the new file into *all* running replicas within a few minutes, so cluster DNS could lose all its ready pods together (derived from `plugin/kubernetes/ready.go` and `controller.go`). The order is: CRDs, then a ClusterRole with `list` and `watch` on `serviceimports.multicluster.x-k8s.io`, then the Corefile. Test it in another cluster first.

Submariner takes another way. It runs its own DNS server for this zone, and CoreDNS forwards to it.

### When exports disagree

Ports, type, session affinity and similar properties should be the same in every exporting cluster. If they are not:

1. The **oldest** `ServiceExport`, by `creationTimestamp`, wins.
2. Exports get the condition `Conflict: "True"` with a reason such as `PortConflict` or `TypeConflict`.
3. Ports are a special case. The result is the *union*, and traffic for a port goes only to clusters that have it.

Why the oldest, and not the majority or the local one? The local one would give a different service in each cluster. A majority needs a rule for ties. Age is simple, and it protects the running service against a newcomer.

> [!info] A re-created export is a young export
> The age belongs to the object. If you delete and create a `ServiceExport`, for example through a rename in Git, it loses its priority. A conflict that was harmless for a year can then turn around (derived from the rule).

### Special cases

| Service in the exporting cluster | Result |
|---|---|
| `ClusterIP` | `ClusterSetIP`. The address may differ in each importing cluster |
| Headless | `Headless`, no address. Consumers use DNS |
| `NodePort`, `LoadBalancer` | `ClusterSetIP`. The node port or load balancer stays a local matter |
| `ExternalName` | Refused: `Valid: "False"`, reason `InvalidServiceType` |
| No Service with this name | `Valid: "False"`, reason `NoService` |
| Namespace is missing in a cluster | That cluster does not import the service |

### Who implements it

The SIG's list (state of 2026-11-05) names GKE Multi-cluster Services (generally available), Cilium Cluster Mesh (stable), Submariner, Antrea (alpha), and a controller for AWS Cloud Map (alpha). A conformance suite exists. Cilium 1.20.0 has published a passing report for suite v0.5.2. Karmada can also carry exports and imports between its members, but relies on another tool for the network.

Differences that matter in practice:

| | Cilium 1.20 | Submariner 0.25 |
|---|---|---|
| Switched on | `clustermesh.mcsapi.enabled=true` | With service discovery, at installation |
| Address for a normal Service | A clusterset IP in each cluster | By default *no* clusterset IP. DNS answers with the Service address of one cluster, the local one first. A clusterset IP is optional |
| Endpoints of other clusters | In the eBPF maps of the nodes. As EndpointSlices only on request (beta), but needed for headless Services | As EndpointSlices. For a normal Service they contain the remote Service address, not the pods |
| A cluster is unreachable | Endpoints stay **for ever** by default | DNS stops answering with that cluster once the tunnel is not `connected` (derived from its `coredns/resolver/`) |

`ServiceImport.status.endpointSliceObjects` says `Present` or `Absent`. A Gateway controller from another project needs `Present`, because it reads EndpointSlices.

The Gateway API can use a `ServiceImport` as a backend in place of a Service:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: web
  namespace: shop
spec:
  parentRefs:
    - name: public
      namespace: gateways
  hostnames: [shop.example.com]
  rules:
    - backendRefs:
        - group: multicluster.x-k8s.io
          kind: ServiceImport
          name: web
          port: 80
```

GEP-1748, the design document, is `Experimental`, and will stay so until the MCS API itself is stable. A Service in a route always means local endpoints, and a ServiceImport means the ClusterSet. Check that your implementation supports it ([[09 - The Gateway API]]).

## Reaching users: the front door

Users outside must find a working cluster. Three patterns, often combined:

| Pattern | How a dead cluster is left | Speed | Limit |
|---|---|---|---|
| **DNS with health checks.** One name, one address for each cluster | The DNS service removes the address | Detection, plus the TTL (how long an answer may be remembered), plus clients that ignore it | You do not control resolvers and applications on the other side |
| **Anycast or a provider's global load balancer.** One address, announced from many places | Routing or the provider's edge moves the traffic | Usually faster. Depends on the health check or the routing protocol | A route change can break open connections. Often tied to one provider |
| **One gateway, backends in several clusters** (ServiceImport or mesh) | The gateway stops choosing the dead backends | As fast as endpoints are updated | The gateway's own cluster is still one point of failure |

The building blocks are in [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]. Whatever you choose, answer these questions:

- **What does the health check test?** A page that only says "the ingress controller runs" stays green while the application is broken. A page that tests the shared database turns *all* clusters red at once, and then no address is left. Test what this cluster alone is responsible for.
- **What happens if every cluster fails the check?** Some balancers then send traffic to all of them ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] has an example). Find out.
- **Does the DNS record live in the cluster that it should replace?** If a controller such as external-dns in the dead cluster owns the record, who changes it now? ([[04 - Cluster Add-ons - cert-manager, external-dns and Friends]])

## Data and state

### What does not replicate

| State | Why it stays | What to do |
|---|---|---|
| **PersistentVolumes** | A volume belongs to a storage system in one place, and the PV holds its local handle | Replicate in the database, or copy snapshots or backups to the other region |
| **Secrets** | Objects in one etcd | An external secret store that both clusters read ([[08 - Secrets Management and Encryption at Rest]]) |
| **Leases** | Leader election is a race for one object in one API server | Expect **one leader in each cluster**. See below |
| **CRDs and their versions** | Installed by cluster | Deliver definitions first. A version that is not served there cannot be applied |
| **Assigned values**: cluster IPs, node ports, load balancer addresses, UIDs | Chosen by each cluster | Refer to names, not to values |
| **Autoscaler state, Jobs in progress, Events** | Observed state | Accept the loss |
| **Certificates from ACME** | Issued to one cluster | Issue in each, and watch the rate limits of the issuer |

> [!warning] Two clusters run everything twice
> A CronJob that is delivered to two clusters runs twice. An operator with leader election has one leader in each, and both may act on the same cloud account or the same database. The Lease protects only within one cluster ([[02 - Leader Election and Leases]]). For each scheduled task and each controller that touches something outside, decide which cluster does it, for example with an overlay that sets `suspend: true` in the others. Then write down how this changes in a failover.

### Patterns and their limits

RTO (recovery time objective) is how long the service may be down. RPO (recovery point objective) is how much new data may be lost.

| Pattern | Second cluster | RTO | RPO | Honest limit |
|---|---|---|---|---|
| **Backup and rebuild** | Does not exist | Hours | Age of the last copied backup | Tested once a year at best. Quotas and images may be missing |
| **Warm standby** | Runs, small, database follows | Minutes, until capacity is there | Delay of asynchronous replication | Someone must decide. The standby is never tested by real users |
| **Active-active, one writer** | Serves users, writes go to one region | Seconds to minutes for reads. For writes: the promotion of a new primary | As above | Writes from the far region pay the round trip |
| **Active-active, many writers** | Equal | Lowest | Depends on the database | The application must handle conflicts, or pay consensus across regions for each write |

Two rules hold for all of them:

1. **Fence the old primary before you promote a new one.** You cannot see whether the old region is dead or only cut off. If it is alive and takes writes, you get two histories, and no tool merges them. [[06 - Running Stateful Workloads]] explains fencing inside a cluster. Between clusters there is no kubelet, no taint and no Lease to help. You need a third place that both can ask, or a person.
2. **For data, a slow and certain failover is often better than a fast one.** Ten minutes without writes is an outage. Two diverged databases are weeks of work.

[[07 - Backup, Restore and Disaster Recovery]] covers the restore into another cluster, including the `Retain` trap, where a second cluster attaches the production disk.

## Observability across clusters

- **Collect in each cluster, view in one place.** The documentation suggests distributed time series databases such as Thanos or Cortex for a view over several clusters. Keep a local collector, so that a cluster can be examined while the link is down ([[02 - Metrics and Monitoring]]).
- **Put the cluster ID on every metric, log line and trace.** Use the same text as in `ClusterProperty`. Without it, two series called `shop/web` are added up in silence.
- **Alert on silence.** A dead cluster sends no alert. The central place must notice missing data.
- **Watch from outside.** At least one check must run outside all clusters and use the public name.
- **Measure the links.** Round-trip time and loss for each pair of clusters, and the state of the tunnel or mesh connection. Many "application" problems between clusters are found here.
- **Keep the dashboard out of the blast radius.** If the central monitoring runs in `eu-1`, then the loss of `eu-1` also blinds you.

## When one cluster is enough

*Rule of thumb, all of this section. It is my order of questions, not a documented procedure.*

```mermaid
flowchart TD
  A{"Must the service survive the loss of a region, or serve users in distant regions with low latency?"} -- "yes" --> B{"Is the data layer ready for two regions?"}
  B -- "no" --> C["Solve the data first. Until then: one cluster over three zones, and copied backups"]
  B -- "yes" --> M["Two or more clusters"]
  A -- "no" --> D{"Does a contract demand separate administration, keys or location?"}
  D -- "yes" --> M
  D -- "no" --> E{"Measured scale limit, or sites that must work alone?"}
  E -- "yes" --> M
  E -- "no" --> F{"Do you fear cluster upgrades or cluster-wide mistakes?"}
  F -- "yes" --> G["A second, smaller cluster for testing. No ClusterSet"]
  F -- "no" --> H["One cluster over three zones"]
```

Weak reasons, each with the better answer:

| "We need a second cluster because..." | First try |
|---|---|
| "...a node or a zone may fail" | One cluster over three zones, spread constraints, disruption budgets |
| "...teams disturb each other" | Quotas, priorities, dedicated nodes, or a virtual control plane ([[11 - Multi-Tenancy]]) |
| "...each team wants its own bill" | A cost report by namespace |
| "...it is best practice" | Ask which failure it protects against, and test that failure |

**How to test the decision:** switch off one whole cluster in a planned exercise, at normal load. If you do not dare to, the second cluster is not protection yet. It is only a second thing that can fail.

## Worked examples

> [!info] These examples are illustrative
> Nothing was run or captured. The traces are derived from KEP-1645, the MCS API v0.5.2, and the source and documentation of Cilium v1.20.6. Addresses, loads and check intervals are invented. Times marked as derived come from the files that are linked.

### Example 1: one exported Service, object by object

Three clusters form a ClusterSet with Cilium Cluster Mesh: `eu-1`, `us-1` and `ap-1`. All three have the namespace `shop`. `eu-1` and `us-1` each run the Deployment and the Service `web` with 3 pods. `ap-1` only has clients.

| # | Where | What happens | Object that changes |
|---|---|---|---|
| 1 | `eu-1` | A user creates the `ServiceExport` `web` | `ServiceExport` in `eu-1` |
| 2 | `eu-1` | The export is valid: a Service with this name exists. Its summary (cluster, ports, type, age of the export) is written to the small etcd of the local `clustermesh-apiserver` | Conditions `Valid`, `Ready`, `Conflict: "False"` |
| 3 | All three | The controller of each cluster reads the summaries of all clusters. The namespace `shop` exists, so it creates the import | `ServiceImport` `web`, type `ClusterSetIP`, `status.clusters: [eu-1]` |
| 4 | All three | It creates a *derived* Service without a selector. The local API server gives it a cluster IP from the local range | Service `derived-isrlchlhrq` |
| 5 | All three | It copies this IP into the import | `ServiceImport.spec.ips`. A different address in each cluster |
| 6 | All three | The Cilium agents write the endpoints into the eBPF maps of the nodes: local ones from the local EndpointSlices, remote ones from the mesh | No API object for the remote endpoints. `endpointSliceObjects: Absent` |
| 7 | `ap-1` | CoreDNS sees the import and can answer | None |
| 8 | `us-1` | A user creates the same `ServiceExport` there | The imports now list `eu-1` and `us-1`. 6 endpoints |

The name in step 4 is not random. It is `derived-` plus the first 10 characters of a hash of `shop/web`, so it is the same in every cluster.

A client in `ap-1` now sends a request:

```mermaid
sequenceDiagram
  participant P as "client pod in ap-1"
  participant D as "CoreDNS in ap-1"
  participant N as "node in ap-1 (eBPF)"
  participant E as "web pod in eu-1 or us-1"
  P->>D: "A web.shop.svc.clusterset.local."
  D-->>P: "10.98.12.40, the clusterset IP of ap-1"
  P->>N: "TCP SYN to 10.98.12.40:80"
  N->>N: "choose one of 6 backends"
  N->>E: "TCP SYN to the pod address, port 8080"
  E-->>P: "answer"
```

Four things to notice:

- **DNS knows nothing about clusters or health.** It returns one stable local address. The choice of a backend is made on the node for each connection.
- **All data that the client's node uses is local.** No request to another API server is needed for a connection.
- **Distance is ignored.** With 6 equal backends, half of the connections go to each region. If you want the near ones first, say so, for example with Cilium's annotation `service.cilium.io/affinity: "local"` in `exportedAnnotations`.
- **Write the final dot.** The name has only four dots. With the usual `ndots:5`, the resolver tries the search domains first and sends several useless queries ([[07 - Cluster DNS and Service Discovery]]).

### Example 2: what happens when a cluster disappears

The same setup. Something fails in `us-1`. What do clients in `eu-1` and `ap-1` notice?

| Failure in `us-1` | What the others see | Effect on clients elsewhere |
|---|---|---|
| **One pod is not ready** | The endpoint changes in the EndpointSlice, and the mesh passes it on | Correct after the normal delay plus the propagation between clusters |
| **One node loses power** | Nothing at first. After 40 to 60 s its pods become not ready ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]) | Connections to these pods fail for up to a minute |
| **The control plane is down, nodes run** | The last known endpoints. `clustermesh-apiserver` is a pod and keeps answering | Traffic works. Pods that die from now on stay in the list |
| **The whole cluster, or the link to it, is gone** | The connection to the mesh breaks | Depends on one setting |

In the last case, Cilium keeps the last known endpoints. The setting `clustermesh.cacheTTL` limits for how long. Its default is `0s`, which means for ever. So 3 of 6 backends lead nowhere:

- A new connection fails with probability 3 / 6 = 50%.
- With one independent retry: 0.5 x 0.5 = 25%. With two retries: 12.5%.
- A failed connection is not refused quickly. The packets vanish, so the client waits for its own connect timeout. With a timeout of 2 s, each failed attempt costs 2 s.

With `cacheTTL: 5m`, the remote endpoints are removed 5 minutes after the loss was noticed. Then all traffic goes to `eu-1`.

**Why not simply set 30 seconds?** (My reasoning. Cilium's page only describes the setting.) The timer starts when the *exchange of state* is lost, and that is not proof of a dead cluster. If only `clustermesh-apiserver` or its load balancer in `us-1` is broken, the pods still answer. A short TTL then throws away 3 healthy backends and puts double load on the others. If the cluster is really dead, a long TTL costs failed connections. This is the guess from the summary. KEP-1645 recommends Leases that expire when a source cluster is not reachable, and leaves the time to the implementation.

*Rule of thumb:* set a TTL, longer than your usual network interruptions and shorter than the outage you can accept. Use short connect timeouts and retries in clients, because they help before any TTL does. Test it by blocking the traffic between two clusters.

### Example 3: a conflict between two exports

`eu-1` exported `web` in March with port 80 named `http`. In June `us-1` exports it with port 80 `http`, port 9090 `metrics`, and session affinity `ClientIP`.

1. The order by age is `eu-1`, `us-1`.
2. **Ports:** the union is 80 and 9090. Connections to 9090 go only to pods in `us-1`.
3. **Session affinity:** `None`, from `eu-1`. The setting in `us-1` has no effect on the multi-cluster Service. It still works for the local one.
4. Both exports get `Conflict: "True"`. Cilium reports one reason at a time and checks ports first, so you read `PortConflict`. After you repair the ports, `SessionAffinityConflict` appears.

Repairing one conflict can therefore reveal the next. Compare the Service specs directly instead of following the messages.

### Example 4: the arithmetic of a failover

`eu-1` and `us-1` serve users under `shop.example.com`. A DNS service with health checks returns both addresses. The site `us-1` loses power.

**Step 1, detection.** Checks every 10 s, 3 failures needed, 2 s timeout.

- Best case, a check starts right after the failure: 0 + 10 + 10 + 2 = 22 s.
- Worst case, a check has just passed: 10 + 10 + 10 + 2 = 32 s.

**Step 2, publication.** The provider needs time to change the answer. Assume up to 5 s.

**Step 3, caches.** The TTL is 60 s. A resolver that asked just before the change keeps the old address for 60 s more, others for less.

| | Best | Worst |
|---|---|---|
| Detection | 22 s | 32 s |
| Publication | 0 s | 5 s |
| TTL | 0 s | 60 s |
| **Correct clients recover after** | **22 s** | **97 s** |

About a minute and a half at worst, if everybody follows the rules. Clients that resolve a name once at start-up recover when they are restarted. No calculation covers them.

**Step 4, capacity.** This is where most plans fail. If load is even and one of N equal clusters is lost, use in the rest rises by the factor N / (N - 1). To stay at 80% after the loss, use before must not exceed 80% x (N - 1) / N:

| Clusters | Factor | Highest use before the failure |
|---|---|---|
| 2 | 2.00 | 40% |
| 3 | 1.50 | 53% |
| 4 | 1.33 | 60% |

If you run two clusters at 60% each, the survivor needs 120%. The HorizontalPodAutoscaler acts about every 15 s, new pods must start, and if there are no free nodes, machines must boot. That takes minutes, and at that moment every other customer of the region may want machines too. So the honest sum for this case is not 97 s, but 97 s *plus* the time to add half of your capacity again.

**Step 5, data.** With asynchronous replication, the region may take its last transactions with it. At 200 commits per second and a delay of 2 s, that is up to 200 x 2 = 400 transactions. They are not in `eu-1`, and the promotion of a new primary there is the moment when you accept their loss.

| Part | Automatic? | Time in this example |
|---|---|---|
| Users reach the living region | Yes | 22 to 97 s |
| Enough capacity | Only if it was reserved | 0, or several minutes |
| Writes possible again | Usually a human decision, after fencing | Minutes to an hour |

Report the largest number, not the smallest.

### Example 5: does Karmada help here?

The same failure, with a Deployment that Karmada divides over both clusters, in push mode.

1. Karmada checks each cluster every 10 s, and reports `Ready: False` after failures have lasted 30 s. That is about 30 to 40 s after the failure, plus request timeouts (derived from the documented defaults).
2. It adds a `NoSchedule` taint. With default settings the story **ends here**. The 3 replicas of `us-1` are not replaced.
3. With the gate, the flag and a `NoExecute` taint in place, evictions start at 0.5 resources per second. With 200 affected resources the last one waits 200 / 0.5 = 400 s, almost 7 minutes.
4. The pods in `eu-1` still need room, images and time to start.

Karmada restores *replica counts*. Users were moved by DNS long before. With enough reserve in `eu-1`, you do not need step 3 at all. Without a reserve, it comes too late for the first minutes. Automatic movement is most useful for work that can wait.

### Example 6: replacing a cluster without touching the clients

You want to replace `eu-1` with a new cluster `eu-2` on a newer Kubernetes version. Clients in other clusters already use the `clusterset.local` name.

1. Create `eu-2`. Register its token issuer everywhere the old one is trusted. Join it to the ClusterSet.
2. Deliver policies, then `web`. Do not export yet. Test it locally.
3. Create the `ServiceExport` in `eu-2`. Its pods now take part of the traffic. Watch the error rate.
4. Delete the `ServiceExport` in `eu-1`. Its endpoints disappear from all imports. The clusterset IPs in the importing clusters stay the same, so clients notice nothing. Leave the pods running until open connections have ended.
5. Do the same for the public address in DNS. Wait at least one TTL, and look at the remaining traffic, before you delete anything.
6. Remove `eu-1` from the ClusterSet, then delete the cluster.

The way back until step 6 is to create an export again. Stateful services do not follow this recipe. For them, step 3 is a replication and step 4 a planned promotion.

## Good practice

- **Start with independent clusters and one repository.** *Rule of thumb:* it has no central component that can fail, and every later model still needs it. Test: delete a small cluster and rebuild it from Git alone.
- **Make the ClusterSet as small as the trust.** Documented: a ClusterSet assumes high mutual trust and one authority. Keep production and test apart.
- **Restrict who may create `ServiceExport` objects.** Documented in KEP-1645, above all for `kube-system` and `default`. Ordinary users should not write `ServiceImport` objects at all.
- **Prefer names that carry the difference.** Documented: if the backends of two clusters are not interchangeable, give the Services different names.
- **Reserve address ranges, issuer URLs and cluster IDs centrally,** before a cluster is created. *Rule of thumb:* these three are hard to change later. Test: look for duplicates with a script.
- **Change clusters one after another.** *Rule of thumb:* the second cluster protects you only from what does not reach it at the same time. Test: ask for the last five fleet-wide changes how long the first cluster ran alone with them.
- **Prefer pull for clusters that you do not fully control,** and limit the agent's rights. *Rule of thumb:* the central place should not hold the keys to everything. Test: list which credentials an attacker finds in the hub.
- **Keep the reserve for a lost cluster, and pay for it consciously.** *Rule of thumb:* use the table in example 4. Test: remove one cluster from the front door at peak time.
- **Practise the failover, including the way back.** *Rule of thumb:* the return is harder, because data has to flow in the other direction first.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `clusterset.local` names give NXDOMAIN everywhere | The DNS option is not on, or no `ServiceImport` exists | Check the Corefile and the import |
| CoreDNS is not ready after a Corefile change | The permission or the CRD for `serviceimports` is missing | Revert the Corefile, add both, try again |
| The name works in one cluster, not in another | The namespace does not exist there, so the service is not imported | Create the namespace |
| `ServiceExport` with `Valid: "False"`, reason `NoService` | Different name or namespace | The names must be equal |
| A multi-cluster headless Service gives no answer | No ready endpoint, or the implementation does not write EndpointSlices | With Cilium, enable the synchronization |
| Some connections hang, others work | Backends of an unreachable cluster are still in use | Set a TTL for remote endpoints. Shorten connect timeouts |
| Small requests work, large ones hang between clusters | MTU of the tunnel | See [[05 - Troubleshooting Cluster Networking]] |
| Pods in two clusters have the same address | Overlapping ranges | Gateways with translation, or a new cluster |
| Latency doubled after the second export | Backends in the far region get an equal share | Prefer local endpoints |
| A setting of the Service has no effect across clusters | An older export wins | Read the condition `Conflict` and make the Services equal |
| A task runs twice | The CronJob or operator is active in both clusters | One owner for each task |
| Workloads disappeared from a cluster | Its label changed, and the ApplicationSet deleted the Application | Restore the label. Use `preserveResourcesOnDeletion` |
| Cloud access is refused in the new cluster only | The cloud does not trust the new issuer | Register it when the cluster is created |
| Nothing moved after a cluster failure | The failover of the tool is off by default | Switch it on deliberately, or plan reserve instead |
| Both regions accept writes after a network split | Promotion without fencing | Stop one side at once. Repair the data by hand |

## Debugging

First find the layer. Work from the client to the backend, and note for each command *which cluster* you ask.

1. **Is it exported?** In each exporting cluster, read the conditions of the `ServiceExport`.
2. **Is it imported here?** In the *client's* cluster, read `spec.ips`, `spec.ports` and `status.clusters` of the `ServiceImport`.
3. **Does DNS answer?** Ask for the full name with the final dot.
4. **Are there backends?** EndpointSlices with the MCS label, or the tool of the implementation.
5. **Is the path open?** Connect to a remote *pod* address directly. If this fails, the Service layer is not the problem.
6. **Is it allowed?** Network policies at both ends, and firewalls between the sites.

```bash
# 1. Exporting clusters
kubectl --context eu-1 -n shop get serviceexport web -o yaml
kubectl --context us-1 -n shop get serviceexport web -o yaml

# 2. The client's cluster
kubectl --context ap-1 -n shop get serviceimport web -o yaml

# 4. Endpoints by source cluster, if the implementation writes them
kubectl --context ap-1 -n shop get endpointslice \
  -l multicluster.kubernetes.io/service-name=web \
  -L multicluster.kubernetes.io/source-cluster

# Which cluster is this?
kubectl --context ap-1 get clusterproperty cluster.clusterset.k8s.io -o yaml
```

Hints:

- **Compare the two names.** If `web.shop.svc.cluster.local` works in the exporting cluster and the `clusterset.local` name does not, then the application is fine.
- **Always write `--context`.** The most expensive mistake with several clusters is the right command in the wrong one ([[05 - kubectl and kubeconfig]]).
- **Compare times.** `lastTransitionTime` of the conditions in two clusters shows which side changed first. This assumes synchronised clocks.
- **An empty `EndpointSlice` list is not always a fault.** Look at `endpointSliceObjects` first.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| API group of the MCS API | The examples in KEP-1645 use `multicluster.k8s.io/v1alpha1` | The CRDs in `kubernetes-sigs/mcs-api` v0.5.2 use `multicluster.x-k8s.io`, with `v1beta1` (stored) and `v1alpha1` | Write `multicluster.x-k8s.io/v1beta1` |
| Version of ClusterProperty | The examples in KEP-2149 use `about.k8s.io/v1` | The CRD serves `v1beta1` (stored) and `v1alpha1` (`config/crd/bases/`) | There is no `v1`. Use `v1beta1` |
| DNS name for one cluster | KEP-2149 has a user story with `<clusterid>.<svc>.<ns>.svc.clusterset.local` | The DNS specification of KEP-1645 forbids this form. CoreDNS v1.15.0 has no answer for it (`plugin/kubernetes/parse.go`) | Do not use it. Export under different names |
| CoreDNS and `clusterset.local` | The SIG's page "Configuring CoreDNS with the multicluster option" says that CoreDNS must be recompiled with an external plugin | CoreDNS v1.15.0 has the option in its `kubernetes` plugin (`plugin/kubernetes/README.md`) | No own image is needed. Cilium's documentation asks for CoreDNS 1.12.2 or later |
| DNS schema version | The specification says that `dns-version.clusterset.local` answers `1.0.0` | CoreDNS v1.15.0 answers `1.1.0` in every zone (`plugin/kubernetes/kubernetes.go`) | Do not use this record to detect support |
| Label `x-k8s.io/cluster-manager` | The SIG's page says that each ClusterProfile must have it. KEP-4322 says that a manager may add it | The CRD v0.2.0 does not check it | Set it yourself, but do not rely on it when you read profiles from others |

## Checklist

- [ ] The reason for each cluster is written down, together with the failure that it protects against.
- [ ] Pod and Service ranges, cluster IDs and issuer URLs are unique over all clusters.
- [ ] Every namespace name has the same owner in every cluster of the ClusterSet.
- [ ] Fleet-wide changes reach one cluster first.
- [ ] Somebody knows which credentials the hub or the GitOps instance holds.
- [ ] Exports are limited to people who should publish Services, and conflicts raise an alert.
- [ ] The behaviour towards an unreachable cluster was chosen, not inherited from a default.
- [ ] Each CronJob and each controller that acts on the outside world has one owner cluster.
- [ ] Reserve capacity for the loss of one cluster exists, or its absence is accepted in writing.
- [ ] RTO and RPO are calculated for traffic, capacity and data separately, and were tested this year.
- [ ] Every metric and log line carries the cluster ID, and a silent cluster raises an alert.

## Try it yourself

These need two or three throwaway clusters that you can afford to break.

1. **Cut the link.** Goal: see your implementation guess. Export one Service from two clusters and send constant traffic from a third. Block the connection to one exporter. Observe the share of failed connections, how long it lasts, and what the `ServiceImport` says meanwhile. Then stop only the control plane of an exporter, and compare.
2. **Create a conflict.** Goal: read the rule of age. Export a Service from two clusters with different ports. Observe the import and both exports. Then delete and create the older export, and explain what changed.
3. **Lose a cluster on paper, then for real.** Goal: compare a calculation with the truth. Write down your expected times for detection, DNS, capacity and data. Remove one cluster from the front door, measure all four, and find the largest error.

## Sources

Official Kubernetes documentation (kubernetes.io, repository state of 2026-12-27) and source:

- Running in multiple zones: `/docs/setup/best-practices/multiple-zones/`
- Multi-tenancy: `/docs/concepts/security/multi-tenancy/`
- Observability: `/docs/concepts/cluster-administration/observability/`
- Configure Access to Multiple Clusters: `/docs/tasks/access-application-cluster/configure-access-multiple-clusters/`
- Blog: "Kubernetes v1.35: Job Managed By Goes GA", 2025-12-18
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `cmd/kubeadm/app/phases/addons/dns/manifests.go`

SIG Multicluster:

- KEP-1645: Multi-Cluster Services API, with its DNS specification (`specification.md`)
- KEP-2149: ClusterId for ClusterSet identification
- KEP-4322: Cluster Profile API. KEP-5313: Placement Decision API. KEP-6456: Work API
- Namespace Sameness position statement: the GitHub repository `kubernetes/community`, `sig-multicluster/namespace-sameness-position-statement.md`
- The GitHub repository `kubernetes-sigs/sig-multicluster-site`, state of 2026-11-05, `site-src/` (concepts, implementations, "Archiving Kubefed on Jan 3, 2023")
- The GitHub repositories `kubernetes-sigs/mcs-api` at tag v0.5.2 (`pkg/apis/v1beta1/`, `config/crd/`, `controllers/`), `kubernetes-sigs/cluster-inventory-api` at tag v0.2.0 (`docs/api-versions.md`, `config/crd/bases/`), `kubernetes-sigs/about-api` at commit 93309ed, `kubernetes-sigs/work-api` at commit 5296364

Fleet tools:

- Argo CD: the GitHub repository `argoproj/argo-cd` at tag v3.6.7, `docs/operator-manual/applicationset/` (`Generators-Cluster.md`, `Generators-Cluster-Decision-Resource.md`, `Application-Deletion.md`)
- Open Cluster Management: the GitHub repositories `open-cluster-management-io/ocm` and `open-cluster-management-io/api` at tag v1.4.0, and the project's website repository, state of 2026-12-27 (Architecture, ManagedCluster, Placement, ManifestWork, Releases)
- Karmada: the GitHub repository `karmada-io/karmada` at tag v1.19.2 (`README.md`, `pkg/features/features.go`, `charts/karmada/_crds/`), and `karmada-io/website`, state of 2026-12-25 (Components, Cluster Registration, Cluster Failover, Cluster Failover Process Analysis, Cluster Taint Management, Cluster Status Maintenance)
- Kueue: the GitHub repository `kubernetes-sigs/kueue` at tag v0.21.2, `site/content/en/docs/concepts/multikueue.md`

Networks and Services:

- Cilium: the GitHub repository `cilium/cilium` at tag v1.20.6, `Documentation/network/clustermesh/`, `pkg/clustermesh/` and `install/kubernetes/cilium/values.yaml`
- Submariner: the GitHub repositories `submariner-io/submariner` and `submariner-io/lighthouse` at tag v0.25.0, and `submariner-io/submariner-website`, state of 2026-11-03 (Architecture, Known Issues, `subctl`)
- CoreDNS: the GitHub repository `coredns/coredns` at tag v1.15.0, `plugin/kubernetes/` and `plugin/ready/`
- Istio: the GitHub repository `istio/istio.io`, state of 2026-12-25 (Deployment Models, ambient "Install Multicluster")
- Gateway API: the GitHub repository `kubernetes-sigs/gateway-api` at tag v1.7.1, `geps/gep-1748/`

## Self-check questions

1. A team exports the Service `web` from two clusters. Their existing clients still fail when the local pods are down. Why?
2. Two clusters export `shop/web`, but in the second cluster the namespace `shop` belongs to another team. What happens, and which assumption was broken?
3. Why does Cilium keep the endpoints of an unreachable cluster by default, and what does that cost when the cluster is really dead?
4. You run three equal clusters at 65% use. Can you lose one and stay below 90%?
5. A CronJob that sends invoices is delivered to two clusters by the same ApplicationSet. Both clusters use leader election. What happens?
6. Why does a stretched cluster over three regions not protect you from a bad ClusterRole or a failed upgrade?
7. Karmada manages your Deployments with default settings, and a member cluster burns down. What does Karmada do?
8. Your new cluster is a perfect copy from Git, but its pods get "access denied" from the cloud's object storage. What is the likely reason?

> [!success]- Answers
> 1. They use the `cluster.local` name, which always means the local Service. The multi-cluster Service has another name, under `clusterset.local`, and clients must ask for it.
> 2. The API treats both as one service and mixes the endpoints of two different applications. Namespace sameness was broken: a namespace name must have one owner in the whole ClusterSet.
> 3. From the outside, a dead cluster and a broken connection look the same. Keeping the endpoints protects working backends when only the exchange of state is broken. If the cluster is dead, a matching share of new connections fails until a TTL removes the endpoints. The default TTL is 0, so this never happens by itself.
> 4. No. The factor is 3 / 2 = 1.5, so use would be 97.5%. The highest use before the failure is 90% x 2 / 3 = 60%.
> 5. The invoices are sent twice. Each cluster has its own CronJob controller and its own Leases. A Lease protects only within one cluster.
> 6. It is still one API server state. A cluster-wide object applies in all regions at once, and the control plane is upgraded as one unit.
> 7. It marks the cluster as not ready and adds a `NoSchedule` taint, so nothing new is placed there. Existing replicas are not moved, because eviction needs a `NoExecute` taint, the feature gate `Failover` and a flag.
> 8. The cloud trusts token issuers one by one. The new cluster has another issuer URL and key, and nobody registered it.

**Next:** [[06 - Virtual Machines, Serverless and WebAssembly on Kubernetes]]
