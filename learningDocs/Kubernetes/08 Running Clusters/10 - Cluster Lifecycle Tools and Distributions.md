#kubernetes #operations #ecosystem

# Cluster Lifecycle Tools and Distributions

> [!abstract] What you will learn
> - Which jobs kubeadm leaves open, and which kind of tool closes each of them.
> - How Cluster API turns "build me a cluster" into objects and controllers, and what each object owns.
> - One cluster creation, one rolling upgrade and one node repair in Cluster API, step by step, by controller and object.
> - What kOps and Kubespray do differently, and which Kubernetes versions they cover.
> - How k3s, k0s, RKE2, Talos Linux and OpenShift differ from upstream in datastore, packaging, bundled parts, security defaults and upgrades.
> - What kind and minikube are good for, and where they mislead you.
> - What the label "Certified Kubernetes" proves, and what it does not.

## Summary

kubeadm turns *one existing machine* into a member of a cluster ([[02 - Building a Cluster with kubeadm]]). It does not create machines, does not choose a network plugin, does not replace a broken node, and has to be run once per machine. Everything in this file exists because of those gaps.

The tools fall into four groups:

| Group | What you get | Examples here |
|---|---|---|
| **Lifecycle manager** | Controllers that create, upgrade, repair and delete whole clusters | Cluster API |
| **Installer** | A program that you run, which builds upstream Kubernetes on machines | kOps, Kubespray |
| **Distribution** | A packaged Kubernetes with its own choices of datastore, network and add-ons | k3s, k0s, RKE2, OpenShift, and Talos Linux, which is also an operating system |
| **Local cluster** | A disposable cluster on one computer | kind, minikube |

Five facts to keep:

1. **Cluster API applies the Deployment idea to machines.** A MachineDeployment owns MachineSets, which own Machines. A Machine is replaced, not repaired.
2. **An upgrade in Cluster API is a rollout of new machines.** Nothing runs `kubeadm upgrade` on the old ones.
3. **Distributions differ least in the API and most around it**: the datastore, the network, ingress, the service load balancer, the defaults for security.
4. **On 2026-12-28, twelve days after v1.38.0, few tools offer 1.38.** Of the distributions compared here, only Talos Linux has a final release with it.
5. **Certification proves the behaviour of stable, non-optional APIs.** It says nothing about security, scale, network policy or support.

This is a survey of a fast-moving field. Every version was read from the project's own repository or documentation on 2026-12-28. Check the version you plan to use.

## Why tools exist above kubeadm

Building a cluster involves more than the control plane:

| Job | kubeadm | Who can do it |
|---|---|---|
| Create machines, networks and a load balancer | No | Cluster API with an infrastructure provider, kOps, the OpenShift installer, or your own infrastructure code |
| Prepare the operating system and the runtime | No, it only checks | Kubespray, kOps, node images, Talos |
| Start the control plane, issue certificates | **Yes** | All of them, some by calling kubeadm |
| Install a network plugin | No | Kubespray, kOps and the distributions. Not Cluster API's core |
| Upgrade many machines in the right order | One machine per command | All of them |
| Notice a dead machine and replace it | No | Cluster API, cloud instance groups |
| Keep many clusters equal | No | Cluster API, or a tool on top |

The narrow scope is deliberate. kubeadm is meant as a building block, and several tools below call it: Cluster API's default provider, Kubespray, kind and minikube.

There are two ways to build on top. An **imperative** tool runs when you start it and stops when it is done. Between two runs nobody watches the machines. A **declarative** manager stores the desired cluster as objects, and controllers reconcile all the time. That is the same difference as between a script and a controller in [[01 - Controllers, Informers and the Reconciliation Loop]].

## Cluster API

Cluster API is a project of SIG Cluster Lifecycle, the Kubernetes group that also owns kubeadm. This section describes **v1.15.1**, released on 2026-12-17.

### The management cluster

Cluster API is a set of custom resources and controllers. They run in a Kubernetes cluster called the **management cluster**. The clusters that they build are **workload clusters**.

```mermaid
flowchart LR
  U["You: kubectl apply"] --> API
  subgraph M["Management cluster"]
    API["API server"]
    CORE["Core provider"] --> API
    BP["Bootstrap provider"] --> API
    CP["Control plane provider"] --> API
    IP["Infrastructure provider"] --> API
  end
  IP --> CLOUD["Cloud or hypervisor API"]
  CLOUD --> W["Workload cluster machines"]
  CORE --> WAPI["Workload cluster API server"]
  CP --> WAPI
  W --- WAPI
```

This raises a chicken-and-egg question: who builds the management cluster? The documented answer is a temporary **bootstrap cluster**, often made with kind. It creates the real management cluster, and `clusterctl move` then moves the objects over. `clusterctl` is the project's command-line tool. It installs providers (`init`), upgrades them, and renders cluster templates.

Two consequences, in my words:

- **If the management cluster is down, workload clusters keep running.** Their API servers and kubelets do not depend on it. But nobody scales them, upgrades them or replaces dead machines.
- **The management cluster is the most sensitive cluster you own.** With the kubeadm provider it holds, for each workload cluster, Secrets named `<cluster>-ca`, `<cluster>-etcd`, `<cluster>-sa` and `<cluster>-proxy`, with the private keys of the certificate authorities, and `<cluster>-kubeconfig` with administrator access. It also holds cloud credentials. Who can read Secrets there controls every cluster. Keep application workloads out of it, which the documentation also recommends.

### Four kinds of provider

The work is split so that a new cloud or a new distribution needs only one new part:

| Provider | Question it answers | Object that carries the answer | Example |
|---|---|---|---|
| **Core** | How do all the parts fit together? | `Cluster`, `Machine`, `MachineSet`, `MachineDeployment` and others | `cluster-api-controller` |
| **Infrastructure** | Where do machines, networks and the API address come from? | An *InfraCluster* and an *InfraMachine*, such as `AWSCluster` and `AWSMachine` | AWS, Azure, vSphere, Metal3 |
| **Bootstrap** | How does a bare machine become a node? | A *BootstrapConfig*, such as `KubeadmConfig` | kubeadm, Talos, k3s, RKE2 |
| **Control plane** | How is a set of control plane machines run safely? | A control plane object, such as `KubeadmControlPlane` | kubeadm, Talos, k0smotron, Kamaji |

They never call each other. They meet at fields that a **contract** defines. For example, every InfraMachine must report `spec.providerID`, and every BootstrapConfig must name a Secret with the start-up data. The core controllers read those fields without knowing the type. This release's contract is `v1beta2`.

That separation is why I call Cluster API the model that others move towards. Its provider list names bootstrap or control plane providers for k3s, k0s, RKE2, Talos and MicroK8s, next to kubeadm. Hosted control planes such as Kamaji plug in at the same place ([[11 - Multi-Tenancy]]).

### The objects

The core kinds are served as `cluster.x-k8s.io/v1beta2`. `KubeadmControlPlane` is `controlplane.cluster.x-k8s.io/v1beta2`, and `KubeadmConfig` is `bootstrap.cluster.x-k8s.io/v1beta2`.

| Kind | Closest relative | Job |
|---|---|---|
| `Cluster` | none | The root. Pod and Service ranges, the API endpoint, references to the InfraCluster and the control plane object |
| `Machine` | Pod | One host and its Node. Points to a BootstrapConfig and an InfraMachine |
| `MachineSet` | ReplicaSet | Keeps N Machines of one template |
| `MachineDeployment` | Deployment | Rolls worker machines from one template to the next |
| `KubeadmControlPlane` | StatefulSet, loosely | Owns the control plane Machines *and* their etcd members |
| `MachineHealthCheck` | none | Decides which Machines are unhealthy |
| `MachinePool` | none | Hands a group of machines to a cloud's own group mechanism |
| `MachineDrainRule` | none | Decides which pods are drained, skipped or waited for, and in what order |
| `ClusterClass` | none | A template for whole clusters |

> [!warning] `v1beta1` is about to disappear
> `v1beta1` of these kinds is deprecated since Cluster API v1.11. According to the version page, v1.16 will stop serving it, planned for April 2027. Many examples on the web still use it. Field names changed between the versions, for example `nodeDrainTimeout` became `deletion.nodeDrainTimeoutSeconds`.

A minimal cluster without ClusterClass looks like this. It uses the `Dev` kinds, the test provider in the Cluster API repository, because their schema is published at the same tag. That provider is for development only. On a real platform, only the infrastructure kinds change.

```yaml
apiVersion: cluster.x-k8s.io/v1beta2
kind: Cluster
metadata:
  name: shop-prod
  namespace: clusters
spec:
  clusterNetwork:
    pods:
      cidrBlocks: ["10.244.0.0/16"]
    services:
      cidrBlocks: ["10.96.0.0/16"]
  infrastructureRef:
    apiGroup: infrastructure.cluster.x-k8s.io
    kind: DevCluster
    name: shop-prod
  controlPlaneRef:
    apiGroup: controlplane.cluster.x-k8s.io
    kind: KubeadmControlPlane
    name: shop-prod
---
apiVersion: controlplane.cluster.x-k8s.io/v1beta2
kind: KubeadmControlPlane
metadata:
  name: shop-prod
  namespace: clusters
spec:
  replicas: 3
  version: v1.37.4
  machineTemplate:
    spec:
      infrastructureRef:
        apiGroup: infrastructure.cluster.x-k8s.io
        kind: DevMachineTemplate
        name: shop-prod-cp-v1-37-4
---
apiVersion: cluster.x-k8s.io/v1beta2
kind: MachineDeployment
metadata:
  name: shop-prod-md-0
  namespace: clusters
spec:
  clusterName: shop-prod
  replicas: 3
  selector:
    matchLabels:
      pool: md-0
  template:
    metadata:
      labels:
        pool: md-0
    spec:
      clusterName: shop-prod
      version: v1.37.4
      bootstrap:
        configRef:
          apiGroup: bootstrap.cluster.x-k8s.io
          kind: KubeadmConfigTemplate
          name: shop-prod-md-0
      infrastructureRef:
        apiGroup: infrastructure.cluster.x-k8s.io
        kind: DevMachineTemplate
        name: shop-prod-md-v1-37-4
```

The references need four more objects: the `DevCluster`, two `DevMachineTemplate`s and the `KubeadmConfigTemplate`. References name an API group and a kind, but no version. The controllers find the right version from the contract.

### Why machines are replaced

The documentation states the principle: from Cluster API's point of view, Machines are immutable. After creation, only labels, annotations and status change. Infrastructure templates are immutable too, so you create a new one with a new name and change the reference.

The gain is that there is only one code path. Creating, upgrading, repairing and resizing are all "create a machine" and "delete a machine". A node carries no leftovers of earlier versions that could surprise you. The price is that every change costs a drain and a boot, and local data on the machine is lost.

There are two refinements. Fields that do not affect the machine itself, such as drain timeouts, are copied to existing Machines without a rollout. And since v1.12, extensions can offer **in-place updates**. The gate `InPlaceUpdates` is alpha and off in v1.15.

### MachineHealthCheck

A MachineHealthCheck selects Machines by label and lists what counts as unhealthy.

```yaml
apiVersion: cluster.x-k8s.io/v1beta2
kind: MachineHealthCheck
metadata:
  name: shop-prod-md-0
  namespace: clusters
spec:
  clusterName: shop-prod
  selector:
    matchLabels:
      pool: md-0
  checks:
    nodeStartupTimeoutSeconds: 600
    unhealthyNodeConditions:
      - type: Ready
        status: Unknown
        timeoutSeconds: 300
      - type: Ready
        status: "False"
        timeoutSeconds: 300
  remediation:
    triggerIf:
      unhealthyLessThanOrEqualTo: 40%
```

It **marks**, it does not delete. It sets the condition `HealthCheckSucceeded` to `False` and `OwnerRemediated` to `False` on the Machine. The owner, a MachineSet or a KubeadmControlPlane, then deletes the Machine. The split matters, because only the owner knows what is safe. The KubeadmControlPlane controller refuses if removing the machine would cost etcd its quorum, or if there is only one control plane machine.

> [!warning] The brake is off by default
> `unhealthyLessThanOrEqualTo` defaults to `100%`. A fault that makes all nodes look dead, such as a network failure between the nodes and the API server, then leads to the replacement of all of them. Set a limit. Percentages are rounded down: 40% of 3 machines is 1.

### ClusterClass and managed topologies

With plain objects, a cluster needs about seven objects, and an upgrade needs several edits in the right order. A **ClusterClass** holds the templates once. A Cluster then only names the class, the version and the sizes:

```yaml
apiVersion: cluster.x-k8s.io/v1beta2
kind: Cluster
metadata:
  name: shop-staging
  namespace: clusters
spec:
  topology:
    classRef:
      name: standard
    version: v1.37.4
    controlPlane:
      replicas: 3
    workers:
      machineDeployments:
        - class: default-worker
          name: md-0
          replicas: 3
```

The **topology controller** computes the KubeadmControlPlane, the MachineDeployments and the templates from the class, applies the class's patches with the cluster's variables, and writes the result. If somebody edits a generated object, the controller sets the fields it manages back. The gate `ClusterTopology` is beta and on by default since v1.15.

A class is also a shared dependency: a change to it can roll the machines of every cluster that uses it. *Rule of thumb:* give classes a version in their name, and move clusters from one to the next. To test this, change a class that only a throwaway cluster uses and count the new Machines.

### Supported versions

| Cluster API | Management cluster | Workload clusters |
|---|---|---|
| v1.15.1 | 1.34 to 1.38 | 1.32 to 1.38 |
| v1.14.6 or later | 1.33 to 1.38 | 1.31 to 1.38 |

(From the version page at tag v1.15.1.) Support for 1.38 arrived in the patch release v1.15.1; v1.15.0 ends at 1.37. On 2026-12-28 the release list showed v1.14.5 as the newest 1.14 patch, so the second row was not usable yet. An infrastructure provider has its own table, and the narrower one decides.

### What Cluster API does not do

- **It installs no network plugin.** New nodes stay `NotReady` until you add one. `ClusterResourceSet` can apply manifests to new clusters, add-on providers can install Helm charts, or GitOps can take over ([[03 - GitOps and Progressive Delivery]]).
- **It does not upgrade CoreDNS on its own.** Unlike `kubeadm upgrade`, the KubeadmControlPlane controller touches CoreDNS only if you set `spec.kubeadmConfigSpec.clusterConfiguration.dns.imageTag`.
- **It is not a backup.** `clusterctl move` is designed for the bootstrap case. The documentation says that it is not a backup and restore solution, and that it never restores `status`. See [[07 - Backup, Restore and Disaster Recovery]].
- **It does not decide how many workers you need.** Cluster Autoscaler can manage a MachineDeployment that carries its minimum and maximum annotations ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

> [!danger] Deleting the Cluster object deletes the cluster
> The Cluster controller cleans up everything it owns: machines, load balancers and all. A GitOps tool that prunes a `Cluster` manifest removed from a repository does exactly that. *Rule of thumb:* turn pruning off for these objects, and allow very few people to delete them. To test the protection, remove a throwaway cluster's file from the repository.

## Installers

### kOps

kOps calls itself "`kubectl` for clusters". Version **v1.37.0** was released on 2026-11-10. AWS and Google Cloud are officially supported. DigitalOcean, Hetzner and OpenStack are beta, Azure is alpha.

**How it builds a cluster.** The desired state is a cluster specification plus *instance groups*, stored as files in a **state store**, typically an object storage bucket. `kops update cluster` computes the complete configuration and creates the cloud resources, or writes Terraform files instead. All machines, control plane included, run in the cloud's own instance groups, so the cloud replaces a terminated machine. On each machine, a program called `nodeup` installs the runtime and the kubelet and writes the static pod manifests. kOps does this itself and does not call kubeadm. A component called `etcd-manager` runs etcd, attaches its volumes, and handles backups and etcd upgrades. The default network plugin for new clusters is Cilium.

**How it upgrades.** You change `kubernetesVersion` and run `kops reconcile cluster`. It updates and replaces the control plane instances first, and then the rest. The older pair, `update` followed by `rolling-update`, could start new nodes with a newer kubelet before all API servers were replaced. That breaks the skew policy, and the kOps documentation warns that it can crash kubelets on upgrades to 1.31.

**Versions.** The newest supported Kubernetes minor version is that of kOps itself, plus the two before it. Two more are accepted but deprecated. For v1.37.0 that means 1.35 to 1.37 by the policy text, and the code warns below 1.34 and refuses below 1.32. kOps typically follows a Kubernetes release by about a month.

### Kubespray

Kubespray is a set of Ansible playbooks. Ansible is a tool that logs in to machines over SSH and brings them to a described state. Version **v2.32.0** was released on 2026-09-22.

**How it builds a cluster.** You supply the machines and an inventory file that lists them. The playbook `cluster.yml` then works through fixed stages: prepare the system, install the runtime, install etcd, install the kubelets, run **kubeadm**, install the network plugin and then the applications. It runs on many Linux distributions, on any cloud and on bare metal.

**Defaults worth knowing** at this tag: containerd, Calico, and etcd as a service on the host instead of a static pod. kube-proxy runs in **IPVS** mode.

> [!warning] Change the kube-proxy mode
> IPVS mode is deprecated in Kubernetes and planned to be disabled in v1.40 ([[05 - kube-proxy and the Service Data Plane]]). Kubespray v2.32.0 still sets `kube_proxy_mode: ipvs`. It also accepts `iptables` and `nftables`. Decide before you build.

**How it upgrades.** The playbook `upgrade_cluster.yml` handles control plane nodes one at a time and workers in batches, 20% of them by default. It cordons, drains, upgrades in place and uncordons. Skipping a Kubespray release is not supported.

**Versions.** The default is Kubernetes 1.36.4, the minimum 1.34.0. This release contains no checksums for 1.37 or 1.38, so it cannot install them as shipped.

### The difference in one table

| | Cluster API v1.15.1 | kOps v1.37.0 | Kubespray v2.32.0 |
|---|---|---|---|
| Creates machines | Yes, through a provider | Yes | No (you bring them) |
| Where the desired state lives | Objects in a management cluster | Files in a state store | An inventory and variables, usually in Git |
| Runs | Always | When you start it | When you start it |
| Uses kubeadm | With the default providers | No | Yes |
| Upgrade | New machines | New machines | In place |
| Replaces a dead node by itself | Yes, with a MachineHealthCheck | The cloud's instance group replaces terminated machines | No |
| Newest Kubernetes | 1.38 | 1.37 | 1.36 |
| Fits | Many clusters | A few clusters on AWS or Google Cloud | Existing machines, mixed Linux, bare metal |

The last row is my judgement.

## Distributions

A distribution makes decisions for you. Ask each one the same questions: where is the state, how is it packaged, what is bundled, what is safe by default, and how does it upgrade?

### k3s

Version **v1.37.4+k3s1**, 2026-12-16. Kubernetes 1.37.4. A release candidate for 1.38.0 existed on 2026-12-28.

k3s is one binary of less than 100 MB. A *server* runs the control plane components, a kubelet and containerd inside one supervisor. An *agent* runs only the node parts.

- **Datastore.** SQLite by default, for a single server. For several servers you choose embedded etcd or an external MySQL, MariaDB, PostgreSQL or etcd. SQL databases work through **kine**, a small program that speaks the etcd API and stores the data in tables.
- **Bundled.** Flannel with VXLAN, a network policy controller taken from kube-router, CoreDNS, Traefik as ingress controller, metrics-server, a local volume provisioner, the Gateway API types (since 1.37), and **ServiceLB**. ServiceLB makes Services of type LoadBalancer work without a cloud: it runs a DaemonSet per Service that opens the Service's port on the nodes. Most parts can be switched off with `--disable`.
- **Different from upstream.** Agents open a tunnel to the servers, and the API server reaches kubelets through it. The components share one process, so there are no static pods to inspect, and all logs are in one stream.
- **Security defaults.** The hardening guide says that many CIS controls pass without changes. But audit logging is off, no Pod Security level is enforced, and encryption of Secrets needs `--secrets-encryption`.
- **Upgrade.** Replace the binary and restart, servers first. Or install Rancher's system-upgrade-controller, which runs a Job per node from a `Plan` object. That controller does not stop you from skipping a minor version.

> [!warning] SQLite is a decision about availability
> A k3s cluster on SQLite has one server and cannot get a second one. The documentation describes the way out: restart the server with `--cluster-init`, which converts the data to embedded etcd. Test it on a copy first.

### k0s

Version **v1.37.4+k0s.0**, 2026-12-11. Kubernetes 1.37.4.

k0s is also one binary, but with a different philosophy: bundle little.

- **Datastore.** etcd for several nodes, SQLite through kine for a single node. MySQL and PostgreSQL also work.
- **Packaging.** The binary unpacks the upstream programs and supervises them as plain processes. **A controller runs no kubelet and no container runtime by default.** It therefore does not appear in `kubectl get nodes` and cannot run pods.
- **Bundled.** kube-router as default network plugin (Calico as an option), CoreDNS, metrics-server, kube-proxy, and Konnectivity. Konnectivity is the upstream tunnel through which API servers reach nodes. The project states that it will not bundle ingress controllers or storage.
- **Security defaults.** The isolated control plane is the main one. The documentation shows how to add a Pod Security configuration, and says that audit settings are left to you.
- **Upgrade.** `k0sctl apply` from outside over SSH, or **Autopilot** from inside with a `Plan` object. Autopilot updates all controllers first, one at a time, and checks that every controller is ready before each step.

> [!warning] Give Autopilot a checksum
> The `sha256` of the download is optional. Without it, the content is installed unchecked and runs as the user of k0s, usually root. The documentation says to set it for production.

### RKE2

Version **v1.37.4+rke2r1**, 2026-12-17. Kubernetes 1.37.4. A release candidate for 1.38.0 existed on 2026-12-28.

RKE2 takes the operating model of k3s, one binary with servers and agents, and moves the inside closer to upstream. The control plane runs as **static pods**. Its audience is regulated environments.

- **Datastore.** Embedded etcd. External databases are possible, and embedded SQLite is experimental.
- **Bundled.** Canal by default, which means Flannel between nodes and Calico for policy. Cilium, Calico and Flannel are alternatives. Also CoreDNS, metrics-server and a snapshot controller. ServiceLB exists but is off. You cannot change the network plugin of a running cluster.
- **Ingress.** Traefik is the default for new clusters since v1.36. ingress-nginx was retired in March 2026 ([[08 - Ingress]]). RKE2 v1.37 accepts it only together with Traefik, for migration, and the documentation says that clusters still using it will fail to upgrade to v1.38.
- **Security defaults.** Images are built from source on a hardened base, with FIPS 140-2 validated cryptography on amd64 (FIPS is a United States government standard for cryptographic modules). Secrets are encrypted at rest automatically. With `profile: cis`, the `restricted` Pod Security level applies to all namespaces but a few system ones. Without the profile, the level is `privileged`.
- **Upgrade.** As with k3s: packages, the binary, or the system-upgrade-controller.

### Talos Linux

Version **v1.15.0**, 2026-12-23. It installs Kubernetes **1.38.0** by default and supports 1.33 to 1.38.

Talos is an operating system that does nothing but run Kubernetes. The system side, with no shell, no SSH and an API instead, is described in [[04 - Node Operating System, Kernel and Runtime Setup]]. The Kubernetes side:

- **Datastore.** etcd (v3.7.5 by default), run by Talos as a system service.
- **Packaging.** One machine configuration file per node describes both the system and Kubernetes. The control plane components are static pods that Talos generates. kubeadm is not used.
- **Bundled.** Flannel with VXLAN, CoreDNS and kube-proxy. There is no ingress controller, load balancer or metrics-server. Other plugins, and kube-proxy replacement with Cilium, are documented.
- **Security defaults.** The strictest upstream-like set in this comparison, in my reading: the `baseline` Pod Security level is enforced everywhere except in `kube-system`, audit logging is on, Secrets are encrypted, and anonymous access to the API server is limited to the health endpoints (in configurations generated since Talos 1.14).
- **Upgrade.** Two separate operations. `talosctl upgrade` replaces the system image of one node and can fall back to the old one. `talosctl upgrade-k8s` upgrades Kubernetes on the whole cluster: control plane components, then kube-proxy, then the kubelets. The recommended path for Talos itself goes through every minor version, because only neighbouring versions are tested.

### OpenShift and OKD

**OpenShift Container Platform 5.0** is Red Hat's product. Its release notes name Kubernetes **1.36** as the base. The newest patch in the documentation that I read was 5.0.3, of 2026-11-30. **OKD** is the community distribution. The newest final release was 5.0.0-okd-scos.9 of 2026-11-30, with Kubernetes 1.36.6. A preview of OKD 5.1 contained 1.37.3.

OpenShift is a platform on top of Kubernetes. The OKD project lists a web console, an integrated image registry, builds from source, monitoring with Prometheus and login through existing directories among its additions.

- **Datastore.** etcd, managed by an operator. It is not encrypted by default, but this can be switched on.
- **Packaging.** The operating system is part of the product. All machines must run Red Hat Enterprise Linux CoreOS (release notes of 5.0), and the runtime is CRI-O. Nearly everything else is run by **cluster operators**.
- **Bundled.** OVN-Kubernetes as network plugin. It handles Services itself, so no separate kube-proxy runs. An HAProxy-based ingress controller serves `Ingress` objects and OpenShift's own `Route` objects.
- **Security defaults.** **Security context constraints** (SCCs) decide what a pod may do. They are an API of OpenShift. The `restricted` ones make a pod run with a user ID from a range that belongs to its namespace. Ordinary users get a restricted one, so an image that insists on running as root fails here although it runs elsewhere.
- **Upgrade.** The Cluster Version Operator verifies the signature of the new *release image*, which holds all manifests of a version, and applies them in a fixed order. Then the Machine Config Operator drains, updates and reboots the nodes, one at a time per pool by default. The cluster offers only update paths that Red Hat's update service recommends for it.

> [!tip] What "it runs on OpenShift" tests
> An application that runs under OpenShift's restricted constraints is usually well prepared for the `restricted` level elsewhere. The reverse needs care: `Route`, SCCs and image streams exist only there. Use `Ingress` or the Gateway API if you want to move.

### Comparison

| | Datastore | Packaging | Bundled beyond DNS | Default network plugin | kube-proxy | Kubernetes (2026-12-28) | Upgrade |
|---|---|---|---|---|---|---|---|
| **Upstream with kubeadm** | etcd, static pod | Packages and static pods | Nothing | None | Yes | 1.38.0 | One command per machine |
| **k3s** v1.37.4+k3s1 | SQLite. Also etcd or SQL | One binary, one process | Traefik, ServiceLB, metrics-server, local storage, policy controller | Flannel | Yes, inside the process | 1.37.4 | Replace the binary, or `Plan` objects |
| **k0s** v1.37.4+k0s.0 | etcd. SQLite on one node | One binary, several processes | metrics-server, Konnectivity | kube-router | Yes | 1.37.4 | `k0sctl`, or Autopilot |
| **RKE2** v1.37.4+rke2r1 | etcd | One binary, static pods | Traefik, metrics-server, snapshot controller | Canal | Yes. Cilium or Calico can replace it | 1.37.4 | Packages or binary, or `Plan` objects |
| **Talos** v1.15.0 | etcd, system service | Whole operating system | Nothing | Flannel | Yes. Can be disabled for Cilium | 1.38.0 | `talosctl upgrade-k8s` |
| **OpenShift** 5.0 | etcd, by operator | Operating system and operators | Ingress, console, registry, monitoring and more | OVN-Kubernetes | No, OVN-Kubernetes replaces it | 1.36 | Cluster-wide, by operators |
| **MicroK8s** | See [[02 - MicroK8s - What Differs]] | | | | | | |
| **EKS** | See [[01 - EKS - What Differs]] | | | | | | |
| **GKE and AKS** | See [[03 - GKE and AKS - What Differs]] | | | | | | |

How to read the version column: a distribution must rebuild, test and certify after each upstream release. A lag of weeks is normal. What matters more is how fast *security patches* arrive. k3s and RKE2 released 1.37.4 in the week of 2026-12-16, k0s on 2026-12-11. *Rule of thumb:* before you choose, look up the last three upstream patch releases and count the days until the distribution had them.

## Local clusters

Both tools here build real clusters with kubeadm. They differ in what plays the machine.

| | kind v0.33.0 (2026-08-26) | minikube v1.39.0 (2026-09-02) |
|---|---|---|
| A "node" is | A container that runs systemd, containerd and a kubelet | A container, a virtual machine, or the host itself, depending on the *driver* |
| Default Kubernetes | 1.37.0 (image `kindest/node:v1.37.0`) | 1.37.0 (oldest tested: 1.28.0) |
| Runtime | containerd | containerd by default since v1.39. Docker and CRI-O possible |
| Network plugin | `kindnetd`, can be disabled | Chosen by driver: kindnet for containers and several nodes, otherwise a bridge |
| Several nodes, several control planes | Yes, in the configuration file | Yes, `--nodes` and `--ha` |
| LoadBalancer Services | Through a separate program, Cloud Provider KIND | `minikube tunnel` |
| Add-ons | None | Many, with one command |
| Made for | Testing Kubernetes itself, continuous integration | Learning and daily development on macOS, Linux and Windows |

Neither had a release with 1.38 as default on 2026-12-28.

**What they are good for:** checking manifests and controllers against a real API server, testing upgrades of your own objects, reproducing a bug, learning.

**Where they mislead you:**

- **All nodes share one computer.** In kind and with minikube's container driver they also share one kernel. A test with three nodes tests scheduling rules, but not a machine failure, and not capacity.
- **Storage is a local directory.** Zone rules, attach limits and slow detach do not occur.
- **The network is flat and fast.** Overlay problems such as wrong packet sizes stay hidden.
- **There is no cloud.** Load balancers, identity and node autoscaling are absent or imitated.
- **You are the administrator.** Missing permissions show up only later.

The minikube documentation strongly discourages production use. Cluster API's documentation notes that kind is not designed for it. For k3s users, the same binary can serve on a laptop and in production, which removes some of these gaps, but not the first one.

## Conformance and Certified Kubernetes

### What the programme is

**Conformance tests** are a subset of the Kubernetes end-to-end tests. SIG Architecture, the group that guards the project's design, approves each one. The list for v1.38.0 has 467 tests (`test/conformance/testdata/conformance.yaml`).

The CNCF, the foundation that hosts Kubernetes, runs the **Certified Kubernetes** programme on top. It is self-certification:

1. The vendor runs the complete suite with Sonobuoy or Hydrophone, two test runners. Skipping a test is not allowed.
2. The vendor opens a pull request in the GitHub repository `cncf/k8s-conformance` with the logs and instructions to reproduce them.
3. A bot and a reviewer check it. After acceptance the product may use the mark, for that Kubernetes minor version.

A product can be certified for the current minor version and the two before it. The terms forbid a vendor to stop users from running the same tests. So **you can check the claim yourself**.

State on 2026-12-28 (repository commit of 2026-12-18): the directory for v1.36 had 124 products, v1.37 had 61, and v1.38 had one. k3s, k0s, RKE2, Talos, kOps and OpenShift had entries for v1.37, where OpenShift's was a 5.1 preview. Kubespray's newest was for v1.36. kind and minikube had none in these three. kind describes its nodes as conformant, but that is not a certification.

### What it promises

The tests check that the stable, non-optional APIs exist and behave as specified. They cover, among others, the object APIs with watch and patch, Pods and probes, Deployments, StatefulSets, DaemonSets and Jobs, Services and cluster DNS, pod-to-pod traffic, ConfigMaps and Secrets, and service account tokens. An application that uses only those should run on every certified product.

### What it does not promise

The rules for tests exclude whole areas: alpha and beta features, optional features (the document names policy enforcement), features of one cloud, anything that needs a non-default admission plugin, and direct use of the kubelet API.

| Question | Does conformance answer it? |
|---|---|
| Are NetworkPolicies enforced? | **No.** The v1.38.0 list has no NetworkPolicy test. On a certified cluster, a policy can be accepted and ignored ([[10 - Network Policies]]) |
| Does an Ingress route traffic? | No. The two Ingress tests check only that the API works. A controller is not required |
| Do LoadBalancer Services get an address? | No. No test mentions them |
| Is there a default StorageClass with a working provisioner? | No. The tests state that they do not depend on one |
| Is Gateway API available? | No. It is a separate project with its own conformance tests ([[09 - The Gateway API]]) |
| Is it secure by default? | No. No test looks at audit logs, encryption or Pod Security defaults |
| Is it fast, does it scale, does it survive failures? | No |
| How long is a version supported, how fast are patches? | No |
| Do Windows nodes work? | No, they are optional |

> [!tip] Turn the table into your own test
> The rows with "no" are where distributions differ. Write one small check for each row that your applications need, and run it on every new cluster.

## Worked examples

> [!info] How these were built
> All traces are illustrative. They are derived from the Cluster API v1.15.1 source and documentation, for the cluster `shop-prod` above. Nothing was run. Where a time is given, the calculation is shown.

### Creating a cluster

```mermaid
sequenceDiagram
  participant I as Infrastructure provider
  participant C as Core controllers
  participant K as KubeadmControlPlane controller
  participant B as Bootstrap provider
  participant W as Workload cluster
  C->>I: "owner reference on the InfraCluster"
  I->>C: "endpoint set, provisioned: true"
  K->>K: "create CA Secrets and kubeconfig"
  K->>B: "Machine 1 with KubeadmConfig"
  B->>C: "Secret with cloud-init for kubeadm init"
  C->>I: "InfraMachine may boot"
  I->>W: "machine boots, kubeadm init runs"
  K->>C: "controlPlaneInitialized: true"
  K->>W: "Machines 2 and 3 join, one at a time"
  C->>W: "worker Machines join"
```

| Step | Who | Reads | Writes |
|---|---|---|---|
| 1 | You | | `Cluster`, `KubeadmControlPlane`, `MachineDeployment`, templates |
| 2 | Cluster controller | `spec.infrastructureRef`, `spec.controlPlaneRef` | Owner references on both objects |
| 3 | Infrastructure provider | Its InfraCluster | Network and API load balancer. Then `spec.controlPlaneEndpoint` and `status.initialization.provisioned` |
| 4 | Cluster controller | Those fields | Copies the endpoint to `Cluster.spec.controlPlaneEndpoint`, sets `status.initialization.infrastructureProvisioned` |
| 5 | KubeadmControlPlane controller | Both | The CA Secrets, then the kubeconfig Secret, then the first Machine with its `KubeadmConfig` and InfraMachine |
| 6 | KubeadmConfig controller | The Machine that owns the config | Takes a lock, so only one machine runs `kubeadm init`. Writes a Secret with the start-up data and its name in `status.dataSecretName` |
| 7 | Machine controller | That name | Copies it to `Machine.spec.bootstrap.dataSecretName` |
| 8 | Infrastructure provider | The Secret | Boots the machine with it. cloud-init runs `kubeadm init`. Sets `spec.providerID` |
| 9 | KubeadmControlPlane controller | The ConfigMap `kubeadm-config` in the *workload* cluster | `status.initialization.controlPlaneInitialized: true` once it exists |
| 10 | Machine controller | Nodes in the workload cluster | Finds the Node whose `spec.providerID` equals the Machine's, sets `Machine.status.nodeRef` |
| 11 | KubeadmControlPlane controller | Health of API server, controller manager, scheduler and etcd on each machine | Machine 2, then Machine 3, each only after all checks pass |
| 12 | MachineDeployment and MachineSet controllers | The control plane object | The MachineSet is created early. Its Machines are held back while the control plane is still provisioning |
| 13 | KubeadmConfig controller | The worker's config | A bootstrap token with a life of 15 minutes, renewed until the node has joined, and the join data |

Details that explain most stuck creations:

- **Step 9 needs no network plugin.** The signal is a ConfigMap, not a ready node. So the control plane counts as initialized while all nodes are `NotReady`.
- **Step 10 is a comparison of strings.** If the kubelet or the cloud controller manager reports another `providerID`, or none, the machine runs, the Node exists, and Cluster API never connects the two.
- **Workers start with a taint**, `node.cluster.x-k8s.io/uninitialized:NoSchedule`. The Machine controller removes it after it has copied the labels. Pods can therefore not land on a node before its labels are there.

### A rolling upgrade from v1.37.4 to v1.38.0

**Control plane.** You create a new machine template with a 1.38.0 image and change `spec.version` and the template reference of the KubeadmControlPlane in one edit. The controller then:

1. finds that all three Machines no longer match;
2. updates the ConfigMap `kubeadm-config` in the workload cluster;
3. runs its preflight checks: no Machine is being deleted, and every control plane pod and etcd member is healthy;
4. creates one new Machine, which boots and runs `kubeadm join` with 1.38.0;
5. waits until the new machine passes the same checks;
6. picks an old Machine, from the failure domain with the most machines, moves the etcd leadership away if that member leads, and deletes the Machine;
7. repeats until no old Machine is left, and then updates the kube-proxy image.

The deletion in step 6 has a fixed order: drain the node, wait for volumes to detach, **remove the etcd member**, delete the machine, delete the Node. The etcd step works through a *pre-terminate hook*, an annotation on every control plane Machine that stops the Machine controller until the KubeadmControlPlane controller has removed the member.

The arithmetic, with `replicas: 3` and the default `maxSurge: 1`:

| | Start | +1 | -1 | +1 | -1 | +1 | -1 |
|---|---|---|---|---|---|---|---|
| Old machines | 3 | 3 | 2 | 2 | 1 | 1 | 0 |
| New machines | 0 | 1 | 1 | 2 | 2 | 3 | 3 |
| etcd members | 3 | 4 | 3 | 4 | 3 | 4 | 3 |
| Quorum | 2 | 3 | 2 | 3 | 2 | 3 | 2 |
| Members that may fail | 1 | 1 | 1 | 1 | 1 | 1 | 1 |

Three machines are created and three deleted, and one failure is tolerated all the time. With `maxSurge: 0`, allowed from 3 replicas, the old machine goes first. In between there are two members, and none may fail.

**Workers.** You then change `spec.template.spec.version` and the template reference of the MachineDeployment. It creates a new MachineSet and shifts replicas. The defaults are `maxSurge: 1` and `maxUnavailable: 0`, so three workers go 3, 4, 3, 4, 3, 4, 3.

> [!warning] Between the two edits, no worker can be created
> Before a MachineSet creates a Machine, it checks that the control plane is stable and that its own minor version equals the control plane's, because `kubeadm join` requires that. From the start of the control plane upgrade until you change the MachineDeployment, new workers of the old version are therefore on hold. That covers scale-ups by the autoscaler and the replacement of failed nodes. Do not leave a cluster half upgraded over a weekend.

**With a ClusterClass**, you change one field, `spec.topology.version`, and the topology controller orders the rest: the control plane first, then MachineDeployments, one at a time by default.

If the class lists `spec.kubernetesVersions`, the controller can also cross several minor versions. The control plane goes through every one. Workers skip as much as the skew policy allows. For an upgrade from 1.34 to 1.38:

- control plane: 1.35, 1.36, 1.37, 1.38 (4 rollouts);
- workers: at most 3 minor versions behind, so 1.34 may stay until the control plane is at 1.37. Then 1.37, and at the end 1.38 (2 rollouts instead of 4).

From 1.35 to 1.38 the distance is exactly 3, and the workers are rolled only once.

### A worker loses power

One of the three workers dies. The MachineHealthCheck above is in place.

| Time after the failure | What happens |
|---|---|
| 40 to 60 s | The workload cluster's node lifecycle controller sets `Ready` to `Unknown` ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]) |
| 340 to 360 s | The condition is 300 s old. The MachineHealthCheck controller counts 1 unhealthy of 3. The limit is 40% of 3, rounded down: 1. So it may act, and marks the Machine |
| Right after | The MachineSet controller runs its preflight checks and deletes the Machine |
| Then | The Machine controller cordons the node and evicts its pods. For an unreachable node it uses a grace period of 1 s, ignores pods already marked for deletion, and does not wait for volumes |
| Then | The InfraMachine is deleted, so the real machine is destroyed. After that, the Node object is deleted |
| Then | The Machine is gone, the MachineSet counts 2 of 3, and creates a new one |

Three lessons:

- **The replacement comes last.** A MachineSet counts Machines that are being deleted (`SyncMachinesPlanner` in `core/reconcilers/machinedeployment/mdutil/`). As long as the old one hangs in deletion, no new one is created.
- **A PodDisruptionBudget can block this forever.** Evictions respect budgets even on a dead node, and there is no drain timeout by default. Set `spec.template.spec.deletion.nodeDrainTimeoutSeconds` on the MachineDeployment.
- **With two dead workers, nothing happens.** 2 is more than 1. The MachineHealthCheck reports `RemediationAllowed: False` and waits for a human. That is the brake doing its work.

## Good practice

### How to choose

This guide is my own rule of thumb, not a documented recommendation. Start at the top and stop at the first match.

| Your situation | Start with | Because |
|---|---|---|
| You run in one cloud and Kubernetes is not your product | A managed service ([[01 - EKS - What Differs]], [[03 - GKE and AKS - What Differs]]) | The control plane is the part with the most risk and the least benefit for you |
| You need many similar clusters | Cluster API with ClusterClass | The cost per cluster stays flat, and repair is automatic |
| A regulated environment with a support contract | OpenShift or RKE2 | Hardening, certification papers and support are the product |
| Your own hardware, a small team, full control | Talos | The least to maintain on the node, strict defaults |
| Existing Linux machines that must stay as they are | Kubespray or RKE2 | They work with your operating system |
| Edge sites, small machines, one node per place | k3s or k0s | Small, few dependencies, SQLite is enough for one server |
| Learning how it works | kubeadm | Nothing is hidden |
| Tests in continuous integration | kind | Starts fast, disposable |

Test the choice before you commit: build two clusters, upgrade both by one minor version, kill a control plane machine, and restore from a backup. The tool that makes these four boring is the right one. The first installation tells you almost nothing.

### Rules for any tool

- **Follow the tool's way to upgrade.** Do not run `kubeadm upgrade` on machines that Cluster API manages, and do not edit the static pods of RKE2 or Talos. The tool will overwrite the change or lose track.
- **Ask for the Kubernetes version *and* the tool's version.** Each tool release covers a window. You often have to upgrade the tool first.
- **Write down the bundled parts.** Traefik, Flannel or Canal are your responsibility too when a security advisory appears, but their version is chosen by the distribution.
- **Own the exit.** Keep applications free of features that exist in one distribution only, or list the exceptions.

### Rules for Cluster API

- **Documented:** use a dedicated management cluster with backups, and keep applications out.
- **Documented:** manage Machines through a MachineDeployment or a control plane object, not one by one.
- *Rule of thumb:* set `unhealthyLessThanOrEqualTo` and a drain timeout from the first day. Test both by stopping one worker, and then two.
- *Rule of thumb:* set `spec.rollout.before.certificatesExpiryDays` on the KubeadmControlPlane. The machines are then replaced before their certificates expire. The minimum is 7 days. Regular upgrades have the same effect ([[03 - Cluster PKI and Certificates]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Machine stays `Provisioned`, the Node exists | `providerID` of Node and Machine differ or the Node has none | Check the cloud controller manager and the kubelet's provider settings |
| All nodes `NotReady` in a new Cluster API cluster | No network plugin. Cluster API does not install one | Install it, and automate that for the next cluster |
| Workers are never created, control plane is up | MachineSet preflight checks fail | Read the MachineSet's conditions. Often the control plane is still upgrading or on another minor version |
| Machine hangs in `Deleting` | A PodDisruptionBudget blocks the drain, or a hook annotation was never removed | Read the Machine's `Deleting` condition. Fix the budget, or set a drain timeout |
| Dead node is not replaced | Still deleting, limit of the MachineHealthCheck reached, no owner, or the cluster is paused | Check `RemediationAllowed`, `OwnerRemediated` and `Cluster.spec.paused` |
| Control plane machine is not repaired | Only one replica, or removal would cost the etcd quorum | The Machine's `OwnerRemediated` condition says which. Restore health by hand first |
| All workers replaced at once | MachineHealthCheck without a limit during a network fault | Set `unhealthyLessThanOrEqualTo` |
| New nodes crash during a kOps upgrade | New kubelets met old API servers | Use `kops reconcile cluster` |
| RKE2 refuses to start after an upgrade | `ingress-controller: ingress-nginx` alone is no longer accepted in v1.37 | Migrate to Traefik before the upgrade |
| Second k3s server cannot join | The first one uses SQLite | Convert with `--cluster-init`, or use an external database |
| A CSI driver does not work on k0s | k0s keeps the kubelet directory in `/var/lib/k0s/kubelet` | Set the path in the driver's configuration |
| An image runs everywhere but on OpenShift | The security context constraint forbids root or assigns another user ID | Build the image for any user ID. Do not grant `anyuid` out of habit |
| A NetworkPolicy has no effect on a certified cluster | The network plugin does not enforce policies | Test enforcement. The certificate does not cover it |
| Works on kind, fails in production | Permissions, storage, real network or load balancer were missing in the test | Add a stage on a cluster built like production |

## Debugging

### Find out what you are looking at

- `kubectl version` shows the server version. A suffix names the distribution: `+k3s1`, `+rke2r1`, `+k0s`.
- `kubectl get nodes -o wide` shows the operating system image and the runtime.
- `kubectl get pods -n kube-system` shows whether the control plane runs as pods. If there are none, it is managed, or runs as processes (k3s, k0s).

### Cluster API: follow the chain

Work from the root down, in the **management** cluster. Stop at the first object that is not as it should be.

1. `clusterctl describe cluster shop-prod -n clusters` prints the tree of objects with their conditions.
2. `Cluster`: is `InfrastructureReady` true, and is `spec.controlPlaneEndpoint` set? If not, look at the InfraCluster and the infrastructure provider's log.
3. `KubeadmControlPlane`: `Initialized`, `EtcdClusterHealthy`, `ControlPlaneComponentsHealthy`. A rollout that waits names the failing check here.
4. `Machine`: its phase tells you who is responsible.

| Phase | Waiting for | Look at |
|---|---|---|
| `Pending` | Bootstrap data | The BootstrapConfig and its provider |
| `Provisioning` | The real machine | The InfraMachine and its provider |
| `Provisioned` | The Node | The console log of the machine (cloud-init, kubeadm), then `providerID` |
| `Running` | Nothing | The workload cluster |
| `Deleting` | Drain, volumes, hooks or infrastructure | The reason of the `Deleting` condition, such as `DrainingNode` or `WaitingForPreTerminateHook` |

If all looks right and nothing moves, check for a pause: `Cluster.spec.paused`, or the annotation `cluster.x-k8s.io/paused` on the object.

### Where the logs are

| Product | Control plane logs |
|---|---|
| Kubespray, RKE2, Talos, kOps | Container logs of the static pods. On Talos through `talosctl` |
| k3s | The journal of the `k3s` service, all components mixed |
| k0s | The journal of the k0s service on the controller. The controller is not a node |
| OpenShift | `oc get clusteroperators` first, then the pods of the operator that is degraded |

### Where the docs and the code differ

| Topic | What the docs say | What the release does | What it means |
|---|---|---|---|
| Upgrading a managed topology by more than one minor version | "Operating a managed cluster" (Cluster API book): not allowed | "Upgrades" in the same book and `core/webhooks/admission/cluster.go` allow it if the ClusterClass sets `kubernetesVersions` or an upgrade plan extension | The first page is older. Without that list, the limit of one still holds |
| Gate for ClusterClass | The same page: must be set to true | On by default since v1.15 (feature gate page, release notes) | Nothing to enable |
| Who can be remediated | "Concepts": only Machines owned by a MachineSet | The health check page and the code also cover KubeadmControlPlane | Control plane machines can be repaired automatically |
| Drain timeout field | "Machine deletion process": `Machine.spec.nodeDrainTimeout` | `v1beta2` has `spec.deletion.nodeDrainTimeoutSeconds` | Use the new name. The old one belongs to `v1beta1` |
| Default ingress of RKE2 | One tab of "Networking Services": ingress-nginx is deployed by default | The same page and `pkg/cli/cmds/server.go` at v1.37.4: Traefik, and ingress-nginx alone is refused | The tab describes older versions |
| Node runtime of kOps | "Kubernetes Bootstrap": Docker 1.13.1 | containerd (release notes of v1.37.0) | The page is useful for the sequence, not for versions |
| Nodes in minikube | kubernetes.io, "Learning environment": a single-node cluster | Several nodes and several control planes are supported | Both kubernetes.io's "Install Tools" and minikube's own tutorials are right |

## Checklist

- [ ] We know which jobs our tool does, and who does the others: machines, network plugin, node repair, backups.
- [ ] The tool's version supports our current *and* our next Kubernetes version.
- [ ] We have upgraded a test cluster by one minor version with this tool.
- [ ] We have replaced a dead worker and a dead control plane machine, and measured the time.
- [ ] The datastore is chosen on purpose, and it can grow to three servers if needed.
- [ ] We know every bundled component, its version, and how it gets security fixes.
- [ ] Encryption at rest, audit logging and the Pod Security level are checked, not assumed.
- [ ] We tested that NetworkPolicies are enforced.
- [ ] Cluster API: the management cluster is backed up, isolated, and readable by few people.
- [ ] Cluster API: health checks have a limit, and drains have a timeout.
- [ ] Cluster API: no manifest uses `v1beta1` any more.
- [ ] Deleting a cluster object needs more than one mistake.

## Try it yourself

These need a throwaway environment that you can afford to break.

1. **Read a tree of objects.** Goal: see the ownership chain of one worker Machine. Observe which object owns the bootstrap Secret, and what disappears when you delete the Machine.
2. **Block a repair.** Goal: make a node replacement hang with a PodDisruptionBudget. Observe the Machine's `Deleting` condition and when the replacement is created.
3. **Compare two distributions.** Goal: apply the same Deployment, Service of type LoadBalancer, Ingress and default-deny NetworkPolicy to two different products. Observe which of the four *work*, not only which are accepted.

## Sources

Kubernetes documentation (kubernetes.io, read 2026-12-28):

- "Installing Kubernetes with deployment tools", `/docs/setup/production-environment/tools/`
- "Production environment", `/docs/setup/production-environment/`
- "Learning environment", `/docs/setup/learning-environment/`; "Install Tools", `/docs/tasks/tools/`

Cluster API, the GitHub repository `kubernetes-sigs/cluster-api` at tag v1.15.1:

- `docs/book/src/`: `user/concepts.md`, `user/guide/lifecycle/` (`upgrades.md`, `healthchecking.md`, `machine_deletions.md`, `machineset-preflight-checks.md`, `rollout.md`, `autoscaling.md`), `user/guide/configuration/cluster-class/`, `user/guide/configuration/control-plane/kubeadm-control-plane/`, `user/guide/workload/cluster-resource-set.md`, `reference/versions.md`, `reference/feature-gates.md`, `reference/providers.md`, `reference/clusterctl/commands/move.md`, `developer/core/controllers/`
- `docs/proposals/20250513-chained-and-efficient-upgrades-for-clusters-with-managed-topologies.md`
- `core/reconcilers/cluster/cluster_controller_phases.go`, `core/reconcilers/machine/` (`machine_controller.go`, `machine_controller_phases.go`, `machine_controller_noderef.go`), `core/reconcilers/machineset/` (`machineset_controller.go`, `machineset_preflight.go`), `core/reconcilers/machinedeployment/` (`machinedeployment_rollout_rollingupdate.go`, `mdutil/`), `core/reconcilers/machinehealthcheck/`, `core/webhooks/admission/`
- `controlplane/kubeadm/reconcilers/kubeadmcontrolplane/` (`kubeadmcontrolplane_controller.go`, `scale.go`, `update.go`, `preflight.go`, `remediation.go`, `status.go`), `bootstrap/kubeadm/reconcilers/kubeadmconfig/kubeadmconfig_controller.go`, `exp/topology/desiredstate/`, `util/secret/consts.go`
- CRDs under `core/config/crd/bases/`, `controlplane/kubeadm/config/crd/bases/`, `bootstrap/kubeadm/config/crd/bases/`, `test/infrastructure/docker/config/crd/bases/`

Installers:

- The GitHub repository `kubernetes/kops` at tag v1.37.0: `README.md`, `docs/welcome/releases.md`, `docs/boot-sequence.md`, `docs/state.md`, `docs/operations/`, `docs/tutorial/upgrading-kubernetes.md`, `upup/pkg/fi/cloudup/`, and the release notes of v1.37.0
- The GitHub repository `kubernetes-sigs/kubespray` at tag v2.32.0: `README.md`, `docs/operations/upgrades.md`, `playbooks/cluster.yml`, `playbooks/upgrade_cluster.yml`, `roles/kubespray_defaults/`

Distributions:

- k3s: the GitHub repositories `k3s-io/k3s` at tag v1.37.4+k3s1 and `k3s-io/docs` (commit `b152b7d`, 2026-12-22)
- k0s: the GitHub repository `k0sproject/k0s` at tag v1.37.4+k0s.0, `docs/` and `embedded-bins/Makefile.variables`
- RKE2: the GitHub repositories `rancher/rke2` at tag v1.37.4+rke2r1 and `rancher/rke2-docs` (commit `bde71fe`, 2026-12-21)
- Talos Linux: the GitHub repositories `siderolabs/talos` at tag v1.15.0 and `siderolabs/docs` (commit `c764bc8`, 2026-12-23)
- OpenShift: the GitHub repository `openshift/openshift-docs`, branch `enterprise-5.0` (commit `1d26911`, 2026-12-10): release notes, architecture, updating, networking, security context constraints; and `openshift/api`, branch `release-5.0`, `operator/v1/types_network.go`
- OKD: the GitHub repository `okd-project/okd`, `README.md` and the release page of 5.0.0-okd-scos.9

Local clusters:

- The GitHub repository `kubernetes-sigs/kind` at tag v0.33.0, `site/content/docs/` and `pkg/apis/config/defaults/image.go`
- The GitHub repository `kubernetes/minikube` at tag v1.39.0, `site/content/en/docs/`, `pkg/minikube/constants/constants.go`, `pkg/minikube/cni/cni.go`

Conformance:

- The GitHub repository `cncf/k8s-conformance` (commit `4fd17fd`, 2026-12-18): `README.md`, `instructions.md`, `faq.md`, `terms-conditions/Certified_Kubernetes_Terms.md`, and the directories v1.36 to v1.38
- "Conformance Testing in Kubernetes", the GitHub repository `kubernetes/community`, `contributors/devel/sig-architecture/conformance-tests.md`, read 2026-12-28
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0, `test/conformance/testdata/conformance.yaml`

## Self-check questions

1. The management cluster is lost for a day. What do users of the workload clusters notice, and what is at risk?
2. In a new Cluster API cluster, the control plane counts as initialized, but all nodes are `NotReady`. Is this a contradiction?
3. Why does the MachineHealthCheck not delete the unhealthy Machine itself?
4. You upgraded the KubeadmControlPlane to v1.38.0 on Friday and plan the workers for Monday. On Saturday a worker dies. What happens?
5. A five-node worker pool uses `unhealthyLessThanOrEqualTo: 40%`. How many dead nodes are repaired automatically?
6. A cluster with a ClusterClass that lists all versions goes from 1.33 to 1.38. How often are the workers replaced?
7. A single-server k3s cluster should become highly available. What has to change first?
8. A vendor says: "We are Certified Kubernetes, so your NetworkPolicies will work." What is wrong with this?

> [!success]- Answers
> 1. Nothing, as long as no machine fails and nobody needs more capacity from it. The workload clusters run on their own. At risk are repair, scaling and upgrades. If the management cluster cannot be restored, the CA keys and the desired state of all clusters are gone too, unless there is a backup.
> 2. No. "Initialized" means that the ConfigMap `kubeadm-config` exists in the workload cluster. Nodes become ready only with a network plugin, and Cluster API does not install one.
> 3. Only the owner knows whether deletion is safe. The KubeadmControlPlane controller must protect the etcd quorum, and a MachineSet must respect the preflight checks. The MachineHealthCheck only marks.
> 4. It is not replaced. The preflight checks of the old MachineSet see another minor version in the control plane and hold the remediation back. After the MachineDeployment is changed to v1.38.0, the rollout creates new machines.
> 5. 40% of 5 is 2. Two dead nodes are repaired. With three, the MachineHealthCheck stops.
> 6. Twice. Workers may lag 3 minor versions. So they stay at 1.33 until the control plane is at 1.36, go to 1.36, and then to 1.38 at the end.
> 7. The datastore. SQLite works only with one server. Convert to embedded etcd with `--cluster-init`, or use an external database. Then add two servers, for three in total.
> 8. The v1.38.0 conformance list has no test for NetworkPolicy, and the rules exclude optional features such as policy enforcement. Whether policies work depends on the network plugin. Test it.

**Next:** [[Kubernetes/09 Observability and Troubleshooting/_landing]]
