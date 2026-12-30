#kubernetes #networking #ecosystem

# CNI Plugins in Depth - Calico, Cilium and Flannel

> [!abstract] What you will learn
> - How Flannel, Calico and Cilium are built: which processes run on each node, which run once per cluster, and where each keeps its state.
> - How each one gives addresses to pods, and what happens when a node or a pool runs out.
> - Which data planes each offers, what the defaults are at the versions stated here, and what each mode demands from the network and the kernel.
> - How each enforces network policy, and what is different when one compiles rules from addresses and another from identities.
> - What replacing `kube-proxy`, encrypting traffic and observing flows involve in each project.
> - What breaks when an agent, a controller or the API server is down, and what to check before an upgrade.
> - How to choose, and which choices are hard to change later.

## Summary

A CNI plugin (Container Network Interface, the specification a container runtime uses to ask for pod networking) is described in the specification as a program that runs for a moment and exits. The products people call "CNI plugins" are much more than that. Each one is a small distributed system with a per-node agent, a source of truth, an address allocator and a data plane. The short-lived binary is its smallest part.

- **Flannel** does one job: it makes the pod range of every node reachable from every other node. One agent, `flanneld`, reads Node objects and writes routes. It enforces no network policy, and it delegates interfaces and addresses to standard plugins.
- **Calico** treats each node as a router. Its agent, Felix, programs routes and access rules. It can speak BGP (Border Gateway Protocol, the routing protocol of the internet) to your physical network. It offers iptables, nftables and eBPF data planes, and its own block-based address allocator.
- **Cilium** loads eBPF programs (small verified programs that run inside the Linux kernel) at the interfaces of pods and nodes. Its policy is based on a numeric identity derived from labels, not on addresses. It can replace `kube-proxy`, encrypt traffic and report every flow.

This file covers how each is built and operated. The contract between the runtime and the plugin is in [[01 - The Network Model and CNI]]. The generic packet paths (bridge, routed, overlay, eBPF) are in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]].

### Versions used here

| Project | Version read | Kubernetes versions the project lists as tested |
|---|---|---|
| Flannel | v0.29.0, with its CNI binary v1.10.0-flannel1 | None listed in the pages read |
| Calico | v3.33.1, with the Tigera operator v1.44.1 | 1.35, 1.36, 1.37 |
| Cilium | v1.20.6 | 1.33, 1.34, 1.35, 1.36 |

> [!warning] Kubernetes v1.38 is newer than the tested ranges
> When this was written, neither Calico nor Cilium listed v1.38 as tested. Both say that other versions may work. Check the compatibility page of the plugin **before** you upgrade the cluster, because the plugin often limits the Kubernetes version you can run ([[06 - Upgrades, Version Skew and API Deprecations]]).

All three projects change defaults between minor releases. Treat each default below as true for the version in the table, and verify it for yours.

## A common frame: five jobs

Every one of these systems has to do the same five jobs. Comparing them job by job is easier than comparing feature lists.

| Job | Question | Flannel | Calico | Cilium |
|---|---|---|---|---|
| Attach | Who creates the pod's interface? | A standard plugin, `bridge` by default | The `calico` binary | The `cilium-cni` binary with the local agent |
| Address | Who picks the pod's IP? | `host-local`, from the node's `spec.podCIDR` | `calico-ipam`, from cluster-wide blocks | The local agent, from a range given to the node |
| Connect | Who tells nodes about each other's pods? | `flanneld`, from Node annotations | Felix, or BIRD over BGP | The agent, from `CiliumNode` and `CiliumEndpoint` objects |
| Protect | Who enforces policy? | Nobody | Felix | The agent, through eBPF |
| Observe | Who can tell you what was dropped? | Nobody | Goldmane and Whisker (tech preview) | Hubble |

IPAM (IP address management) is the usual name for the second job.

Two design ideas return in all three:

1. **The agent is not in the packet path.** It writes state into the kernel, and the kernel forwards. An agent that restarts should not interrupt existing connections. The exceptions matter, and each section names them: BGP sessions, user-space proxies and DNS proxies.
2. **The agent reconciles, like any controller.** It reads desired state, compares it with the kernel's state and corrects the difference. On restart it has to recognise what an earlier instance created, or it leaks routes and rules.

## Flannel

### Components

| Component | Kind | Role |
|---|---|---|
| `flanneld` | DaemonSet `kube-flannel-ds` in `kube-flannel` | Publishes this node's tunnel data, watches the other nodes, writes routes, writes `/run/flannel/subnet.env` |
| `install-cni-plugin` (init container) | Same pod | Copies the `flannel` binary to `/opt/cni/bin` |
| `install-cni` (init container) | Same pod | Writes `/etc/cni/net.d/10-flannel.conflist` |
| `kube-flannel-cfg` | ConfigMap | `net-conf.json` (network and backend) and the CNI configuration |

There is no controller, no custom resource and no database of its own. This is the *kube subnet manager* mode, which the project recommends. Outside Kubernetes, Flannel stores its leases in etcd instead.

Flannel depends on two things it does not provide. The kube-controller-manager must assign a `podCIDR` to each node (`--allocate-node-cidrs=true` and `--cluster-cidr`). The standard CNI plugins (`bridge`, `host-local`, `portmap`) must be present in `/opt/cni/bin`.

### How a node joins the network

The order below is derived from `main.go`, `pkg/subnet/kube/kube.go` and `pkg/backend/vxlan/` at v0.29.0, for the default VXLAN backend. VXLAN is a tunnel that carries Ethernet frames inside UDP packets ([[16 - Tunnels and Overlays]]).

1. `flanneld` finds its node name from its own pod, reads `net-conf.json`, and starts an informer on Nodes. It waits up to 10 minutes for the first synchronisation.
2. It chooses an interface, by default the one that holds the default route, and takes its address as the node's public IP.
3. It creates the device `flannel.1` (the number is the VXLAN network identifier, 1 by default). It reuses the MAC address stored in the node's annotations, so that other nodes' entries stay valid after a restart.
4. It checks that `spec.podCIDR` is set and lies inside `Network`. It then patches its Node with annotations.
5. It installs masquerade and forward rules, and repeats that check every 5 seconds by default (`--iptables-resync`).
6. It writes `subnet.env`, reports ready on `/readyz`, and sets the Node condition `NetworkUnavailable` to `False` with the reason `FlannelIsUp`.
7. For every other node with Flannel annotations, it writes one neighbour entry, one forwarding database entry and one route, in that order. The route comes last so that the kernel never has to resolve a neighbour that is still missing.

The annotations are the whole control protocol:

| Annotation (`flannel.alpha.coreos.com/...`) | Content |
|---|---|
| `kube-subnet-manager` | `"true"` marks a node managed by Flannel. Other nodes are ignored. |
| `backend-type` | For example `vxlan` |
| `backend-data` | For VXLAN, the network identifier and the MAC address of the tunnel device |
| `public-ip` | The address to send tunnel packets to |
| `public-ip-overwrite` | Set by an administrator to override the published address |

**Why it is built this way.** A comment in the VXLAN backend records the history. Earlier versions let the kernel ask the daemon on each miss, so traffic stalled when the daemon was down. The current version writes everything in advance. The cost is one route, one neighbour entry and one forwarding entry per remote node. The benefit is that a crashed `flanneld` does not affect existing paths.

### What the CNI binary does

On `ADD`, the `flannel` binary reads `subnet.env`, builds a configuration for the `bridge` plugin with `host-local` as its address plugin, and calls it. It saves that configuration under `/var/lib/cni/flannel/<container id>`, so that `DEL` can repeat the same call even after the settings changed.

It never contacts the API server or `flanneld`. If `subnet.env` is missing, `ADD` fails with an error that tells you to check the Flannel pod's log. `/run` is normally cleared at boot, so on a rebooted node no pod can start until `flanneld` has run once.

### Backends

| Backend | How it moves packets | Needs | Encrypted | Status in v0.29.0 |
|---|---|---|---|---|
| `vxlan` | Tunnel over UDP 8472 on Linux | UDP reachability between nodes | No | Recommended, and the default |
| `host-gw` | A plain route through the other node | All nodes on one layer 2 segment | No | Recommended for experienced users |
| `wireguard` | Tunnel over UDP 51820 (51821 for IPv6) | WireGuard in the kernel | Yes | Recommended |
| `ipip`, `ipsec`, `tencent-vpc`, `alloc` | Various | Various | `ipsec` only | Experimental |
| `udp` | User-space tunnel over UDP 8285 | A TUN device | No | Deprecated, to be removed |

`DirectRouting: true` makes the `vxlan` backend use plain routes for nodes in the same subnet, and the tunnel only for the others.

> [!warning] The default backend changed in v0.29.0
> If `net-conf.json` has no `Backend`, Flannel now uses `vxlan`. Before v0.29.0 it used `udp`. All nodes must use the same backend: each node ignores nodes that announce another type. A rolling upgrade of a cluster that relied on the old default therefore splits the network until every node is done. Set `Backend` explicitly before you upgrade.

> [!warning] Unencrypted backends do not authenticate either
> The Flannel documentation states that any host able to reach a node's backend port can inject packets into the pod network, with spoofed pod addresses. Restrict the port to the cluster's nodes, or use `wireguard`.

### Policy with Flannel

`flanneld` enforces nothing. A NetworkPolicy object in a Flannel-only cluster is stored and has no effect ([[10 - Network Policies]]). There are three ways to add enforcement:

- The Helm chart value `netpol.enabled=true` adds the Kubernetes SIGs `kube-network-policies` controller as a second container.
- **Canal**, which is Flannel for connectivity plus Calico's Felix for policy. Calico's own documentation recommends using Calico's VXLAN instead for new clusters.
- Cilium chained behind Flannel.

## Calico

### Components

| Component | Where | Role |
|---|---|---|
| `calico-node` | DaemonSet in `calico-system` | One container with several supervised processes: Felix, confd, BIRD |
| Felix | In `calico-node` | Programs interfaces, routes, access rules and address translation |
| BIRD | In `calico-node`, when BGP is on | Exchanges routes with other nodes and with your routers |
| confd | In `calico-node` | Renders BIRD's configuration from Calico resources |
| `calico-typha` | Deployment | Fans out one watch on the API server to many Felix instances |
| `calico-kube-controllers` | Deployment | Cleans up after deleted nodes, collects leaked addresses, and more |
| `calico`, `calico-ipam` | Binaries on each node | The CNI plugin and its address plugin |
| Tigera operator | Deployment in `tigera-operator` | Installs and upgrades all of the above from an `Installation` object |
| Goldmane, Whisker | Deployments, optional | Flow aggregation and a web console (tech preview) |

Since v3.33 most of these run from a single image, `calico/calico`. The old separate images such as `calico/typha` and `calico/cni` are no longer published, which breaks private mirrors that list images by name.

**Why Typha exists.** Without it, every Felix would watch the API server, and each update would be sent once per node. Typha holds the watch, removes duplicates and filters. The operator scales it: one replica per 200 nodes, plus spare ones for availability, with a minimum of three in clusters of more than four nodes (`pkg/common/autoscale.go`).

### The datastore, and where the API objects live

Calico normally stores everything in the Kubernetes API. Direct etcd access also exists, but the eBPF data plane does not support it.

There are two ways to expose the resources, and v3.33 changed the default for new installations:

| Mode | How `projectcalico.org/v3` is served | Who uses it |
|---|---|---|
| Native v3 CRDs | They are ordinary CRDs (CustomResourceDefinitions, which add new kinds to the API). Validation is in the schema, defaulting in admission policies, the rest in a webhook. | Default for new installations. Needs Kubernetes 1.34 or later. |
| Aggregated API server | A separate API server translates v3 into internal `crd.projectcalico.org/v1` CRDs. | Existing clusters keep it on upgrade. To be removed in a future release. |

The operator chooses the mode from the CRDs it finds, and never switches a running cluster. The native mode uses MutatingAdmissionPolicy, which is generally available from Kubernetes 1.36 ([[05 - Admission Control, Webhooks and CEL Policies]]).

> [!warning] Native CRDs do not protect reads of tiered policies
> With native CRDs, the per-tier RBAC of Calico is enforced for create, update and delete only. Admission webhooks never see reads. If some users must not read another team's policies, tier RBAC alone does not achieve it in this mode. The Calico documentation lists this as a known limitation.

The main kinds:

| Kind | Purpose |
|---|---|
| `Installation` (`operator.tigera.io/v1`) | What to install, with which data plane and pools |
| `FelixConfiguration` | Agent settings, for the cluster or per node |
| `IPPool`, `IPAMConfiguration`, `IPReservation` | Address ranges and allocation rules |
| `IPAMBlock`, `BlockAffinity`, `IPAMHandle` | Allocation state. Do not edit. |
| `BGPConfiguration`, `BGPPeer`, `BGPFilter` | Routing |
| `NetworkPolicy`, `GlobalNetworkPolicy`, `Tier`, `NetworkSet`, `HostEndpoint` | Security |
| `StagedNetworkPolicy` and two similar kinds | Policies that are evaluated and reported, but not enforced |

`NetworkPolicy` exists both in `networking.k8s.io/v1` and in `projectcalico.org/v3`. Use the full resource name with `kubectl`, for example `networkpolicies.projectcalico.org`.

### Addresses: blocks and affinity

`calico-ipam` ignores `spec.podCIDR`. It divides each `IPPool` into **blocks**, by default `/26` for IPv4 (64 addresses) and `/122` for IPv6. A node claims a block when it first needs one, and claims more as it fills up.

**Why blocks.** The design notes in the repository give two reasons. If each pod creation updated one cluster-wide bitmap, all nodes would compete for one object. With blocks, almost every allocation is a compare-and-swap on an object that only one node uses. In addition, one route per block is enough, instead of one per pod.

The rules an operator needs to know:

- **Order of preference.** A node first uses free addresses in its own blocks, then claims a new block. If no block is free, it **borrows** single addresses from another node's block. Borrowed addresses need a `/32` route of their own.
- **`strictAffinity: true`** forbids borrowing. Windows nodes require it.
- **Limit.** A node may own 20 blocks by default. See the warning below.
- **Pool selection.** A pod annotation wins over a namespace annotation, which wins over the CNI configuration, which wins over "all enabled pools". `nodeSelector` and `namespaceSelector` on the pool limit who may use it.
- **Tunnel addresses.** With VXLAN, IP-in-IP or WireGuard, each node also takes one address per tunnel type from a pool.
- **`blockSize` cannot be changed** on an existing pool. You create a new pool and migrate.

> [!warning] The block limit is a hard stop, even when borrowing is allowed
> When a node owns its maximum number of blocks and all are full, allocation fails with "cannot allocate new block due to per host block limit". The code returns before it reaches the borrowing step (`libcalico-go/lib/ipam/ipam.go`). With the defaults this happens at 20 x 64 = 1,280 addresses. It matters when you lower `maxBlocksPerHost` or use very small blocks.

**Garbage collection.** An address can leak when a node disappears before `DEL` runs. The node controller inside `calico-kube-controllers` compares allocations with existing pods. An allocation must look unused for a grace period (15 minutes by default) and is checked once more before release. An empty block is released only after two observations, and each node keeps at least one block. If this Deployment is down for a long time, addresses leak without any visible error until a pool is exhausted.

### Connecting nodes

The encapsulation is a property of the **IP pool**, not of the node:

| Pool setting | Between nodes in one subnet | Across subnets | Notes |
|---|---|---|---|
| None | Plain routing | Plain routing | The network must learn the pod routes, usually over BGP |
| `IPIP` | Tunnel | Tunnel | IPv4 only. Azure blocks it. |
| `VXLAN` | Tunnel (UDP 4789) | Tunnel | Does not need BGP |
| `IPIPCrossSubnet`, `VXLANCrossSubnet` | Plain routing | Tunnel | Documented recommendation if you need an overlay |

These are the names in the operator's `Installation`. The `IPPool` object itself has two fields, `ipipMode` and `vxlanMode`, with the values `Always`, `CrossSubnet` and `Never`.

The operator's built-in default is `IPIP`. The example manifest that most people apply sets `VXLANCrossSubnet`. Check what you actually have: `kubectl get ippools.projectcalico.org -o yaml`.

**Who writes the routes to other nodes** also depends on the pool:

| Pool | Written by |
|---|---|
| VXLAN | Always Felix |
| IP-in-IP | Felix, by default since v3.33. BIRD before that. |
| No encapsulation | BIRD by default, from routes learned over BGP |

`clusterRoutingMode` in the `Installation` changes this. It sets one field in `FelixConfiguration` and one in `BGPConfiguration`, which must complement each other. If you set them by hand and they overlap, both components fight over the same routes. If they leave a gap, nobody writes them. Nothing detects the mistake. Letting BIRD program IP-in-IP routes is deprecated, with removal intended in v3.35.

**BGP topologies.** By default every node peers with every other (a full mesh). The documentation recommends this up to about 100 nodes. Beyond that, use route reflectors, which are nodes that pass routes on, or peer with your top-of-rack switches. See [[14 - BGP and How the Internet Is Wired]] for the protocol and [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] for advertising Service addresses.

### Data planes

`linuxDataplane` in the `Installation` selects one of `Iptables` (the default), `Nftables`, `BPF` or `VPP`. Internally the first three are one program with different back ends.

**iptables and nftables.** Felix owns chains whose names begin with `cali-`. In the kernel's own chains it only inserts jumps to them. Pod selectors become IP sets (kernel tables of addresses), so a rule tests membership in a set and does not list addresses. In iptables mode each rule carries a hash in a comment. Felix uses it to recognise its own rules and to detect changes made by others.

The Calico documentation requires that Calico and `kube-proxy` use nftables mode together. Felix's own default, `nftablesMode: Auto`, follows `kube-proxy`. In an operator installation this is not automatic, though: with the default `linuxDataplane: Iptables` the operator sets `nftablesMode` to `Disabled` (`pkg/controller/installation/felixconfig.go`). If your `kube-proxy` runs in nftables mode, set `linuxDataplane: Nftables` yourself.

**Order of updates.** The kernel refuses a rule that names a missing set, and refuses to delete a set in use. Felix therefore always creates sets, then updates rules, then deletes old sets.

**eBPF.** Programs run at the traffic control hook of each pod interface and each node interface. Policy, connection tracking and Service translation happen there. Address translation for traffic that leaves the cluster is still done by iptables or nftables, because choosing a free source port needs state that the programs cannot safely keep. The eBPF mode has clear conditions:

| Topic | Condition in v3.33 |
|---|---|
| Kernel | 5.10 or later (or Red Hat 8.4 with 4.18.0-305 or later) |
| Datastore | Kubernetes API only |
| `kube-proxy` | Replaced. It should be disabled. If it cannot be, set `bpfKubeProxyIptablesCleanupEnabled: false`. |
| API server address | Calico must reach it without a Service address, because Calico now implements Services |
| Not supported | Floating IPs, SCTP, GKE, mixed clusters with Windows or non-eBPF nodes |

> [!warning] eBPF mode and kernel 5.15 in v3.33
> The release notes for 3.33 list a known issue: on kernel 5.15 the eBPF data plane does not start, because one program exceeds the kernel verifier's limit. Kernel 6.8 and later are unaffected, and other kernels between 5.10 and 6.8 are untested. This is a regression from 3.32. Read the known issues again for your exact version.

### Policy

Felix turns NetworkPolicy, Calico policies and ClusterNetworkPolicy into one ordered evaluation. **Tiers** are ordered groups of policies:

| Tier | Order | Holds | Default action |
|---|---|---|---|
| `kube-admin` | 1,000 | ClusterNetworkPolicy, Admin tier | `Pass` |
| Your own | Any | Calico policies | `Deny`, unless you set `Pass` |
| `default` | 1,000,000 | Kubernetes NetworkPolicy, and Calico policies without a tier | `Deny` |
| `kube-baseline` | 10,000,000 | ClusterNetworkPolicy, Baseline tier | `Pass` |

Inside a tier, policies are evaluated by `order`, lowest first. A rule's action is `Allow`, `Deny`, `Log` or `Pass`, where `Pass` jumps to the next tier. If a tier contains a policy that selects the endpoint but no rule decides, the tier's default action applies. If no policy in the tier selects the endpoint, the tier is skipped. That is the trap of tiers: the first policy you add to a high tier denies everything it does not mention, unless the tier or the last rule says `Pass`.

Since v3.32, AdminNetworkPolicy and BaselineAdminNetworkPolicy are **silently ignored**. They were replaced by ClusterNetworkPolicy. Calico v3.33 and Cilium v1.20 both read its `v1alpha2` version. Upstream is already one step further: the CRD of the network-policy-api project at v0.3.1 also serves `v1beta1` and stores that version ([[10 - Network Policies]]).

**New pods fail closed.** The CNI plugin creates the interface before Felix knows about it. The rules therefore end in a drop for any `cali*` interface that is not listed. A new pod has no network for a short time instead of an unprotected one. Applications that connect in their first milliseconds may need a retry. `linuxPolicySetupTimeoutSeconds` lets the CNI plugin wait for the policy, up to the time you set. The default is 0, no waiting.

### Encryption and observability

**WireGuard** is enabled with `wireguardEnabled: true` in `FelixConfiguration`. Felix creates `wireguard.cali` (UDP 51820). Points to remember:

- Traffic between pods on the same node is not encrypted.
- Traffic to a node without WireGuard support is sent **in clear text**, without an error.
- Encryption of traffic between the nodes themselves is supported only on EKS and AKS.

**Flow logs.** Felix sends flow records to Goldmane, which aggregates them, and Whisker displays them. Both are tech preview in v3.33. The default manifests install them on new clusters, but an upgrade from a version before 3.30 does not. Staged policies appear in these logs with the verdict they *would* give. Felix can also serve Prometheus metrics, which are off by default.

## Cilium

### Components

| Component | Where | Role |
|---|---|---|
| `cilium-agent` | DaemonSet `cilium` | Allocates pod addresses, computes policy, loads eBPF programs, fills eBPF maps, serves Hubble data |
| `cilium-operator` | Deployment, 2 replicas with leader election | Registers CRDs, assigns ranges to nodes, removes unused identities and endpoints |
| `cilium-envoy` | DaemonSet | The Envoy proxy for layer 7 rules, Ingress and Gateway API |
| `cilium-cni` | Binary on each node | Creates the interface and asks the local agent for the rest |
| Hubble Relay, Hubble UI | Deployments, off by default | Cluster-wide view of flows |

An eBPF **map** is a table in kernel memory that programs read and the agent writes. Maps and programs stay in the kernel when the agent stops. This is why the documentation can say that connectivity, policy enforcement and load balancing in general remain functional during an upgrade.

There is an important difference from the other two plugins: `cilium-cni` needs the local agent for every `ADD`. While the agent is down, existing pods keep working, but no pod can start on that node.

**`cni.exclusive`** is `true` by default. Cilium renames every other file in `/etc/cni/net.d` to `*.cilium_bak`. This prevents pods from starting with a different plugin while the agent is down. It also disables any other tool that puts its own configuration there. The guides for chaining Cilium behind the cloud plugins therefore set it to `false`.

### State: Kubernetes objects

By default agents share state through CRDs in the `cilium.io` group. An external etcd can be used instead for very large clusters.

| Kind | Written by | Meaning |
|---|---|---|
| `CiliumNode` | Agent and operator | A node's addresses, its pod ranges, its encryption key |
| `CiliumEndpoint` | Agent | One per pod, with its address and identity |
| `CiliumIdentity` | Agent | One per distinct set of labels |
| `CiliumEndpointSlice` | Operator (beta, off) | Batches of endpoints, to reduce API traffic |
| `CiliumNetworkPolicy`, `CiliumClusterwideNetworkPolicy` | You | Policy |
| `CiliumNodeConfig` | You | Agent settings for selected nodes |
| `CiliumPodIPPool`, `CiliumLoadBalancerIPPool`, `CiliumBGP...`, `CiliumEgressGatewayPolicy` | You | Optional features |

The operator is not in the packet path. If it is down, a new node may get no pod range and stale objects accumulate, but forwarding continues.

### Identity: the central idea

Cilium does not compile "allow frontend" into a list of addresses. It works in two steps:

1. The agent takes the security-relevant labels of a pod, including its namespace, and looks up or creates a number for that set. All pods with the same set share the number.
2. Each node keeps a map from IP address to identity (the *IP cache*). Each pod has a **policy map** with entries of the form (identity, protocol, port).

When a packet arrives, the program finds the sender's identity and looks for an entry in the receiver's policy map. In tunnel mode, the identity travels in the header of the tunnel packet, so the receiving node does not have to look it up.

**Why this design.** The documentation compares it with address-based filters. There, each new `frontend` pod forces a rule update on every node that runs a `backend` pod. With identities, a new pod with known labels changes no policy at all. Only the IP cache gets one more entry.

The costs follow from the same design:

- **Label churn is expensive.** A label with a unique value per pod creates one identity per pod. Identities in one cluster are limited to a 16-bit range, about 65,000. You can exclude labels from identity (*identity-relevant labels*).
- **Policy maps are finite.** The default is 16,384 entries per pod. A rule that selects very many identities on many ports can fill it. Watch the metric `cilium_bpf_map_pressure`.
- **Identity must propagate.** For a moment after a pod starts, other nodes do not know its address. They treat it as an address outside the cluster.

Special identities start with `reserved:`, for example `reserved:host`, `reserved:remote-node`, `reserved:kube-apiserver` and `reserved:world` (everything outside).

### Addresses

| Mode | Who assigns ranges to nodes | Notes |
|---|---|---|
| `cluster-pool` (default) | The Cilium operator, in `CiliumNode` | Ignores `spec.podCIDR`. Default pool `10.0.0.0/8`, one `/24` per node. |
| `kubernetes` | The kube-controller-manager, in `spec.podCIDRs` | Uses the ranges that the rest of Kubernetes knows |
| `multi-pool` | The operator, from `CiliumPodIPPool` objects | Several pools, and more ranges for a node on demand |
| `eni`, `azure` | The cloud provider's API | Pods get addresses of the cloud network |

With `cluster-pool`, a node gets one range and cannot get a second. If it is full, new pods on that node fail even when the rest of the pool is empty.

> [!warning] Check the default range before you install
> The default pool is `10.0.0.0/8`. The documentation warns that if your nodes also have addresses in that range, you lose connectivity to other nodes. Set `ipam.operator.clusterPoolIPv4PodCIDRList` explicitly. You may add ranges to the list later, but you must not change existing entries or the mask size.

**Documented:** do not change the IPAM mode of a running cluster. The only supported online migration is from `cluster-pool` to `multi-pool`.

### Connecting nodes and serving Services

| Setting | Default | Alternative |
|---|---|---|
| `routingMode` | `tunnel`, VXLAN on UDP 8472 | `tunnelProtocol: geneve` (UDP 6081), or `routingMode: native` |
| Masquerade | By iptables | `bpf.masquerade: true`, which also enables faster host routing |
| `kubeProxyReplacement` | `false` | `true` |
| Interface type | `bpf.datapathMode: veth` | `netkit`, or `auto` |

**Native routing** leaves cross-node delivery to the kernel's routing table. Something must fill it: `autoDirectNodeRoutes: true` when all nodes share one layer 2 segment, the cloud's network, or a BGP daemon. You also set `ipv4NativeRoutingCIDR`, the range inside which addresses are not masqueraded.

**Replacing `kube-proxy`.** With the default `false`, Cilium balances only ClusterIP traffic from pods, packet by packet, and `kube-proxy` does the rest. With `true`, Cilium handles ClusterIP, NodePort, LoadBalancer, external IPs and `hostPort`. For connections that start on the node or in a pod, it translates the address already at the `connect()` system call, so no packet ever carries the Service address (*socket load balancing*). [[05 - kube-proxy and the Service Data Plane]] compares the mechanisms. Consequences for operation:

- The agent must reach the API server without a Service address. Set `k8sServiceHost` and `k8sServicePort`. Otherwise the agent waits for a Service that only the agent can provide.
- Switching on a live cluster breaks existing Service connections, because the two translation tables do not know each other.
- `kube-proxy` leaves its rules behind. The guide shows how to remove them.
- NFS and SMB mounts through a Service address need a kernel with specific fixes.
- SCTP (a less common transport protocol) works only in a few basic cases.

### Policy

Cilium enforces three kinds together: NetworkPolicy, `CiliumNetworkPolicy` and `CiliumClusterwideNetworkPolicy`. ClusterNetworkPolicy support is new in 1.20 and must be switched on.

- **Default.** A pod that no policy selects accepts everything. The first policy that selects it, per direction, switches that direction to default-deny. `enableDefaultDeny: false` in a Cilium policy prevents the switch.
- **Deny wins.** `ingressDeny` and `egressDeny` rules take precedence over every allow rule, in whatever kind of policy. There is no `order` field among these policies.
- **Layer 7.** A rule can restrict HTTP requests or DNS names. Matching traffic is redirected to a proxy on the node: Envoy for HTTP, the agent's own proxy for DNS.
- **`toFQDNs`.** Egress to a DNS name works by watching DNS answers. The proxy sees that `api.example.com` resolves to an address, and that address becomes allowed.

This example allows the pods labelled `app: web` to receive traffic from `app: frontend`, and to reach one external name. The DNS rule is required, because it makes the lookup visible to the proxy.

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: web
  namespace: shop
spec:
  endpointSelector:
    matchLabels:
      app: web
  ingress:
    - fromEndpoints:
        - matchLabels:
            app: frontend
      toPorts:
        - ports:
            - port: "8080"
              protocol: TCP
  egress:
    - toEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: kube-system
            k8s-app: kube-dns
      toPorts:
        - ports:
            - port: "53"
              protocol: ANY
          rules:
            dns:
              - matchPattern: "*"
    - toFQDNs:
        - matchName: api.example.com
      toPorts:
        - ports:
            - port: "443"
              protocol: TCP
```

> [!warning] ipBlock does not match pods or nodes in Cilium by default
> A NetworkPolicy with an `ipBlock` that covers the pod or node range does not match those addresses, because they already have an identity. `policyCIDRMatchMode` changes this. A policy moved from another plugin can therefore behave differently.

### Encryption and observability

Encryption is off by default. `encryption.type` offers three mechanisms:

| Type | Keys | Remarks |
|---|---|---|
| `ipsec` (the chart's default type) | A shared Secret that you create and rotate | Decryption uses one CPU core per tunnel |
| `wireguard` | Created per node, the public key is published in `CiliumNode` | UDP 51871. Encrypting node traffic as well is beta. |
| `ztunnel` | Certificates per workload | Beta. A proxy with mutual TLS, enabled per namespace. |

Traffic inside one node is not encrypted with WireGuard. There is also a documented window in which the first packets to a very new pod leave in clear text, because the node does not know yet that the address belongs to the cluster. `encryption.strictMode.egress.enabled` drops such packets instead, for IPv4 only.

**Hubble** is on by default inside each agent. It keeps recent flows in memory and serves them on TCP 4244. Each flow carries the identities of both sides, the verdict and, for drops, a reason. For a view of the whole cluster you enable Relay, and optionally the UI. Hubble is not a log store: the buffer is short, so export the flows if you need history.

Cilium also contains a BGP control plane, load balancer address pools, an egress gateway, a Gateway API implementation and multi-cluster connectivity. These are covered in [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]], [[09 - The Gateway API]] and [[05 - Multi-Cluster Kubernetes]].

## Comparison

| Aspect | Flannel v0.29 | Calico v3.33 | Cilium v1.20 |
|---|---|---|---|
| Processes per node | 1 | Several in one container | Agent and Envoy |
| Cluster-wide parts | None | Operator, Typha, kube-controllers | Operator, optional Relay |
| State | Node annotations | Calico CRDs, or etcd | Cilium CRDs, or etcd |
| Address model | One fixed range per node | Blocks on demand, borrowing | One range per node, or several with multi-pool |
| Uses `spec.podCIDR` | Yes, required | No, with its own IPAM | No, by default |
| Default path between nodes | VXLAN, UDP 8472 | IP-in-IP by the operator's default, VXLAN across subnets in the example manifest | VXLAN, UDP 8472 |
| BGP | No | Yes, built in | Yes, optional, for advertising routes |
| Kernel mechanism | Routes and a bridge | iptables, nftables or eBPF | eBPF, with iptables for some tasks by default |
| Kubernetes NetworkPolicy | Only with an add-on | Yes | Yes |
| Policy beyond Kubernetes | No | Tiers, explicit deny, hosts, staged policies | Explicit deny, HTTP, DNS names, hosts |
| Replaces `kube-proxy` | No | In eBPF mode | Optional |
| Encryption | WireGuard backend | WireGuard | WireGuard, IPsec, ztunnel (beta) |
| Flow visibility | None | Goldmane and Whisker (tech preview) | Hubble |
| Minimum kernel | None stated in the pages read | 5.10 | 5.10 (or 4.18 on RHEL 8.10) |

### How to choose

The table gives rules of thumb of mine, not project statements. Test each against your own requirements, on your own kernel and network.

| Your situation | Start with | Why |
|---|---|---|
| Small or edge cluster, trusted network, no policy requirement | Flannel | Fewest parts, and all state is visible in `ip route` and the Node annotations |
| Your data centre speaks BGP and wants pod addresses to be routable | Calico | BIRD peers with your routers, and no tunnel is needed |
| You need ordered, delegated policy across teams, or policy for hosts | Calico | Tiers and `HostEndpoint` |
| You need DNS-name or HTTP rules, or an answer to "who dropped this packet?" | Cilium | Layer 7 policy and Hubble |
| Very many Services or fast pod turnover | Cilium, or Calico with eBPF | Map lookups instead of rule lists. Compare with nftables `kube-proxy` first. |
| Old or unusual kernels, or strict limits on privileged code | Calico with iptables, or Flannel | eBPF modes depend most on the kernel version |
| A managed cloud cluster | The provider's plugin | Support. See the next section. |

One more criterion outweighs many features: **whether your team can debug it at night**. The skills differ. One needs iptables and BGP, another needs eBPF maps and identities.

### Cloud VPC plugins in outline

A VPC (virtual private cloud) is a tenant's private network at a cloud provider. The providers' plugins connect pods to it directly:

| Platform | Default approach | Data plane and policy | Source, read 2026-12-28 |
|---|---|---|---|
| Amazon EKS | The Amazon VPC CNI attaches network interfaces to the node and gives each pod an address of the VPC. A local daemon, `ipamd`, keeps a warm pool. | Policy through an optional eBPF node agent | EKS user guide, and the plugin's repository at v1.23.4 |
| Google GKE | Dataplane V2 is on by default for new Autopilot clusters. It must be chosen when the cluster is created. | Built with Cilium and eBPF, no `kube-proxy` | GKE Dataplane V2 page |
| Azure AKS | Azure CNI Overlay is recommended for most scenarios. The older kubenet retires on 2028-03-31. | "Azure CNI Powered by Cilium" is available with each Azure CNI option | AKS CNI overview, updated 2026-07-31 |

Pods with real network addresses avoid tunnels and work with the cloud's own tools. The price is that pods consume addresses and per-instance limits of the cloud network. A provider's build of Cilium is not the same as open source Cilium: which CRDs you may use is the provider's decision. Details are in [[01 - EKS - What Differs]] and [[03 - GKE and AKS - What Differs]].

## Worked examples

### A new pod on each plugin

> [!info] Illustrative trace
> Built by reading the CNI code of each project at the versions above. It was not run on a cluster. The pod is `web` in namespace `shop`.

| Step | Flannel | Calico | Cilium |
|---|---|---|---|
| 1. Runtime calls `ADD` | `flannel` reads `/run/flannel/subnet.env` | `calico` reads its configuration and contacts the API server | `cilium-cni` connects to the agent's local socket |
| 2. Address | `host-local` takes the next free address of the node's range and records it in a local file | `calico-ipam` takes a lock on the node, then updates an `IPAMBlock` through the API server | The agent takes an address from the node's range |
| 3. Interface | `bridge` creates a veth pair on the bridge `cni0` | A veth named `cali` plus 11 characters of a hash of `shop.web` | A veth named `lxc...`, with an eBPF program |
| 4. Policy | None | Felix sees the pod and programs its chains. Until then the interface drops. | The agent finds the identity and builds the policy before `ADD` returns |
| 5. Other nodes | Nothing changes. The range is already routed. | Nothing changes, unless a new block or a borrowed address needs a route | Every node adds one entry to its IP cache |

Two conclusions follow. First, Flannel can start pods with the API server unreachable, as far as networking is concerned. Calico cannot, because allocation is an API write. Second, only Cilium has to tell every node about every pod. That is the price of identity, and the reason `CiliumEndpointSlice` exists.

### Address arithmetic

> [!info] Illustrative arithmetic
> The defaults come from the projects' code and documentation. The calculation is mine.

**Flannel** with `10.244.0.0/16` and the controller manager's default of one `/24` per node: 2^(24-16) = 256 nodes. The 257th node gets no `podCIDR`, and its Flannel pod fails with "pod cidr not assigned".

**Calico** with a `/16` pool and `/26` blocks: 2^(26-16) = 1,024 blocks. A node with 110 pods needs 2 blocks (128 addresses, of which one or more may go to tunnels). With 300 nodes at 2 blocks each, 600 blocks are used. With 1,100 nodes there are more nodes than blocks. The last nodes have to borrow every address, and each borrowed address is an extra route everywhere. The IP pool documentation therefore advises having at least as many blocks as nodes.

**Cilium** with the default `10.0.0.0/8` and `/24` per node: 2^(24-8) = 65,536 ranges. Each has 256 addresses, minus 2 that the allocator reserves, minus one for the node's router address and one for the health endpoint. That leaves 252 for pods. With `clusterPoolIPv4MaskSize: 26` the same sum is 64 - 4 = 60, which is *less* than the kubelet's default of 110 pods. Pods beyond that are scheduled and then stay in `ContainerCreating`.

### MTU arithmetic

> [!info] Illustrative arithmetic
> Constants from `pkg/backend/*` (Flannel), the MTU page (Calico) and `pkg/mtu/mtu.go` (Cilium).

The MTU (maximum transmission unit) is the largest packet an interface sends. On a 1,500-byte IPv4 network, each plugin arrives at:

| Mode | Flannel | Calico | Cilium |
|---|---|---|---|
| No encapsulation | 1500 | 1500 | 1500 |
| IP-in-IP | (experimental) | 1500 - 20 = 1480 | Not offered between nodes |
| VXLAN | 1500 - 50 = 1450 | 1500 - 50 = 1450 | 1500 - 50 = 1450 |
| WireGuard | 1500 - 80 = 1420 | 1500 - 60 = 1440 | 1500 - 95 = 1405 |
| VXLAN and WireGuard | Not combined | WireGuard replaces the tunnel between capable nodes | 1500 - 50 - 95 = 1355 |

The WireGuard values differ because the projects reserve different amounts for the outer IPv6 header and for padding. Cilium in tunnel mode encapsulates twice. Calico does not. After any change of encapsulation, existing pods keep their old MTU until they are recreated. [[11 - ICMP, Path MTU and Fragmentation]] explains what happens when the value is too high.

### Control-plane arithmetic for Calico

> [!info] Illustrative arithmetic
> The full-mesh formula is general. The Typha formula is from the operator's `autoscale.go`.

A full mesh of n nodes has n x (n - 1) / 2 sessions. For 100 nodes that is 4,950, and each node holds 99. For 500 nodes it is 124,750, and each node holds 499. With 3 route reflectors and clients that peer with 2 of them, each ordinary node holds 2.

Typha replicas for 300 nodes: 300 / 200 = 1 (rounded down), plus 1, plus 1 spare = 3. For 1,000 nodes: 5 + 1 + 1 = 7.

### Reading a tiered decision

> [!info] Illustrative trace
> Built from the tier semantics in the Calico documentation.

A security team creates tier `security` with `order: 300` and no `defaultAction`. It adds one policy that selects all pods and has a single ingress rule: deny traffic from a list of bad addresses. The namespace `shop` has a NetworkPolicy that allows `frontend` to reach `web`.

1. A packet from `frontend` to `web` arrives. The tier `security` has order 300, so it comes first.
2. The policy selects `web`. Its deny rule does not match.
3. The policy selected the endpoint but no rule decided. The tier's default action applies. It was not set, so it is `Deny`.
4. The packet is dropped. The allow rule in the `default` tier is never read.

The repair is `defaultAction: Pass` on the tier, or a final rule with `action: Pass`:

```yaml
apiVersion: projectcalico.org/v3
kind: Tier
metadata:
  name: security
spec:
  order: 300
  defaultAction: Pass
```

## Good practice

- **Documented: decide ranges first.** Pod ranges must not overlap with node or Service ranges, or with networks your pods have to reach. This is the setting that is hardest to change in all three plugins.
- **Rule of thumb: write every default you depend on into your configuration**, such as backend, encapsulation, IPAM mode and range, `kubeProxyReplacement`. All three projects changed a default within the last releases. To test it, render the manifests of the old and the new version and compare them.
- **Documented (Calico): use a cross-subnet mode** if you need an overlay. Nodes in one subnet then avoid the tunnel.
- **Documented (Cilium): save your Helm values in a file.** Do not use `--reuse-values` between minor versions, because it ignores new values. Set `upgradeCompatibility` to the version you first installed.
- **Documented (Cilium): run the pre-flight check** before an upgrade. It pulls the new image first, which shortens the time without an agent.
- **Rule of thumb: keep the plugin's version ahead of the cluster's version.** Upgrade the plugin first, to a release that lists the target Kubernetes version as tested.
- **Rule of thumb: roll out agents slowly.** Flannel's manifest uses the DaemonSet default of one unavailable node, and so does Calico. Cilium's chart allows two. Look at drops and readiness after the first node.
- **Rule of thumb: taint new nodes until the network is ready**, if another CNI configuration may already exist on them. Cilium supports this with the taint `node.cilium.io/agent-not-ready`, and removes it when the agent is ready. Its documentation recommends the effect `NoExecute`.
- **Rule of thumb: open only the ports in this table, and only between nodes.**

| Plugin | Ports between nodes |
|---|---|
| Flannel | UDP 8472 (VXLAN), or UDP 51820 and 51821 (WireGuard) |
| Calico | TCP 179 (BGP), IP protocol 4 (IP-in-IP), UDP 4789 (VXLAN), TCP 5473 (Typha), UDP 51820 and 51821 (WireGuard) |
| Cilium | UDP 8472 (VXLAN) or 6081 (Geneve), TCP 4240 (health), TCP 4244 (Hubble), UDP 51871 (WireGuard) |

### Changing from one plugin to another

A pod keeps the network it was created with. Changing plugins therefore means recreating every pod, and during the change two networks exist.

Two migrations are documented by the projects: Flannel (VXLAN) to Calico with a migration controller, and other plugins to Cilium node by node. The Cilium method needs a new pod range and a different tunnel port, because both Flannel and Cilium use UDP 8472. Policy enforcement needs a plan of its own, since the old and the new plugin each see only part of the pods. For most teams, a new cluster and a move of the workloads is the easier path.

### Upgrade concerns by project

| Project | Look at | Examples from the current release |
|---|---|---|
| Flannel | Implicit defaults | `udp` to `vxlan` when `Backend` is missing |
| Calico | The upgrade notes page, image names, kernel versions | Single image. From 3.31, hold Typha back, or all `calico-node` pods lose readiness together. For a rollback from eBPF, set `bpfAttachType` to `TCX` or `TC` first. |
| Cilium | Removed Helm values, policy semantics, Gateway API CRDs | Kafka and generic layer 7 rules removed. With `toServices` and `toPorts`, a missing Service now means deny. If you use Cilium's Gateway API support, version 1.6.1 of those CRDs is required first. |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| All new pods on a node stay in `ContainerCreating`, old ones work | Agent not ready. For Cilium the agent is down, for Flannel `subnet.env` is missing, for Calico the API server is unreachable. | Read the agent's log on that node. Repair the agent, not the pod. |
| Flannel pod restarts, log says "pod cidr not assigned" | `spec.podCIDR` is empty | Configure node range allocation in the controller manager, or extend an exhausted cluster range |
| Pods on one node reach each other, but not pods on other nodes | Tunnel port or IP protocol 4 blocked by a firewall, or a cloud that drops IP-in-IP | Open the port, or change the encapsulation |
| Flannel nodes all announce the same public IP | The default route is on a NAT interface that is identical on all machines | Set `--iface` or `--iface-can-reach` |
| Small requests work, large transfers hang | MTU too high for the tunnel | Compare the pod's MTU with the arithmetic above. Correct it and recreate the pods. |
| `calico-node` not ready: "BIRD is not ready: BGP not established with ..." | TCP 179 blocked, or a stale Node resource of a removed machine | Open the port, or delete the stale node |
| Calico: "cannot allocate new block due to per host block limit" | `maxBlocksPerHost` reached | Raise the limit, or use larger blocks in a new pool |
| Calico: a pool looks full, but there are few pods | Leaked allocations, `calico-kube-controllers` not running | Restore it. Inspect with `calicoctl ipam check`. |
| Calico: a new policy in a high tier cuts off traffic it does not mention | The tier's implicit deny | `defaultAction: Pass`, or a final `Pass` rule |
| Calico: AdminNetworkPolicy has no effect after an upgrade | Not enforced since v3.32 | Replace it with ClusterNetworkPolicy |
| Calico eBPF: programs fail to load after an upgrade to v3.33 | Kernel 5.15 | Kernel 6.8 or later, or stay on 3.32 |
| Cilium agent never becomes ready after `kube-proxy` was removed | It tries to reach the API server at the Service address | Set `k8sServiceHost` and `k8sServicePort` |
| Cilium: node loses contact with other nodes right after installation | The pod range contains the node addresses | Reinstall with a separate range |
| Cilium: DNS fails on a node while the agent restarts | Pods with DNS rules use the agent's DNS proxy | Expected. Keep restarts short, and limit DNS rules to pods that need them. |
| Cilium: some allowed traffic is dropped in a large cluster | A policy map is full | Check `cilium_bpf_map_pressure`. Make selectors narrower, or reduce the number of identities. |
| Some pods have no policy or no connectivity after a plugin change | They were created by the old plugin | Recreate them |

### What each failure does to running traffic

This table is my summary of the sections above.

| Down | Flannel | Calico | Cilium |
|---|---|---|---|
| Node agent | Existing traffic flows. New nodes are not learned. | Existing traffic flows. New pods stay blocked. With BGP, the node's routes can be withdrawn. | Existing traffic flows. No new pods. DNS rules time out. |
| Cluster-wide part | (none) | Address leaks are not collected. Without Typha, updates stop. | No range for new nodes. Stale objects remain. |
| API server | Existing traffic flows. New pods still get addresses. | Existing traffic flows. No new addresses. Policy is frozen. | Existing traffic flows. Policy and identities are frozen. |

## Debugging

Work from the general to the specific. [[05 - Troubleshooting Cluster Networking]] has the full method. These are the plugin-specific entry points.

**First questions for any plugin:**

1. Is the agent on **both** nodes ready? One broken node explains many strange patterns.
2. Does it fail between pods on one node, or only across nodes? The first points to the interface or policy, the second to tunnel, routes or firewall.
3. Does it work by pod IP but not through the Service? Then look at the Service data plane, not at the plugin's routing.

| Goal | Flannel | Calico | Cilium |
|---|---|---|---|
| Agent health | `kubectl -n kube-flannel get pods -o wide` | `kubectl get tigerastatus`, `kubectl -n calico-system get pods -o wide` | `cilium-dbg status --verbose` in the agent pod |
| Peers | Node annotations | `calicoctl node status` on the node | "Cluster health" in the status output |
| Routes | `ip route` (`proto 77` marks Flannel's routes), `bridge fdb show dev flannel.1` | `ip route`, looking for `cali*`, `vxlan.calico`, `tunl0` | `cilium-dbg bpf ipcache list` |
| Addresses | `cat /run/flannel/subnet.env` | `calicoctl ipam show --show-blocks`, `calicoctl ipam check` | `kubectl get ciliumnodes -o yaml` |
| Policy and drops | (none) | Whisker, or `calico-node -bpf counters dump` in eBPF mode | `hubble observe --verdict DROPPED`, `cilium-dbg monitor --type drop` |

**Reading Cilium drop reasons.** The text tells you which subsystem to look at. The strings are from `pkg/monitor/api/drop.go`:

| Reason | Meaning |
|---|---|
| `Policy denied` | No allow rule matched |
| `Policy denied by denylist` | An explicit deny rule matched |
| `Stale or unroutable IP` | The program found no usable destination for the address |
| `CT: Map insertion failed` | The connection tracking map is full |
| `Traffic is unencrypted` | Strict mode refused clear text |
| `Service backend not found` | The Service has no usable backend |

**Is it the policy or the network?** In Cilium, a drop with a reason answers this at once. In Calico, use flow logs, or a temporary `Log` rule. Do not remove policies to test in production: you would open the traffic and learn little.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Calico, who programs IP-in-IP routes | "Overlay networking" page: BGP by default. The installation and `BGPConfiguration` references describe the newer default. | Felix, since v3.33 (`felix/config/config_params.go`, `EnabledIPIPOnly`) | This file follows the reference pages. With IP-in-IP pools, broken BGP no longer necessarily breaks routes inside the cluster. |
| Calico, `maxBlocksPerHost` | The `IPAMConfiguration` page shows a sample with `strictAffinity: false` and `maxBlocksPerHost: 4` | The library's own setter, used by `calicoctl`, rejects this pair. A direct `kubectl` write is accepted, and the limit then stops allocation without borrowing (`libcalico-go/lib/ipam/ipam.go`). | Do not copy the sample. Set `strictAffinity: true` if you limit blocks. |
| Calico, pools that overlap (native CRDs) | "Native v3 CRDs" page: a `Disabled` status condition. "IP pool" page: `Allocatable` is `False` with the reason `CIDROverlap`. | `Allocatable` with `CIDROverlap` (`api/pkg/apis/projectcalico/v3/ippool.go`) | Alert on `Allocatable=False` |
| Calico, pods without any policy | "Policy tiers" page: ingress is allowed only from the same namespace | The profile made for each namespace allows all ingress and egress (`libcalico-go/lib/backend/k8s/conversion/conversion.go`), as the Kubernetes model requires | Do not rely on isolation between namespaces. Add a default-deny policy. |
| Calico, port for Flannel VXLAN | "System requirements" page: UDP 4789 | Flannel uses the kernel default, 8472 on Linux, as its own documentation says | For Canal, open UDP 8472 |

> [!warning] Namespaces are not isolated without a policy
> The fourth row matters for security. In a Calico cluster with no policies, a pod accepts traffic from every namespace.

## Checklist

- [ ] The plugin version lists your Kubernetes version as tested, or you accept the risk knowingly.
- [ ] Pod, Service and node ranges do not overlap, and the default range of the plugin was a deliberate choice.
- [ ] The per-node range or block limit fits the maximum number of pods per node.
- [ ] Encapsulation, IPAM mode and backend are written explicitly in your configuration.
- [ ] Firewall rules allow the tunnel, BGP and health ports between nodes only.
- [ ] The kernel of **every** node pool meets the needs of the data plane you chose, including known issues.
- [ ] A NetworkPolicy was tested with real traffic, both allowed and denied.
- [ ] If `kube-proxy` is replaced, the agent has a direct address for the API server.
- [ ] If encryption is on, you know which traffic is still unencrypted.
- [ ] The cluster-wide components are monitored, not only the agents.
- [ ] You have read the upgrade notes of every minor version between the old and the new one.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Find the state.** For the plugin of your cluster, collect everything one node knows about another node: objects, routes, neighbour entries or eBPF maps. Observe which of them change when you add a pod, and which only when you add a node.
2. **Stop the agent.** Prevent the plugin's agent from running on one node. Observe existing connections, a new pod on that node, and a new policy that selects a pod there. Compare with the table of failures.
3. **Exhaust the addresses.** Install with a deliberately small range per node and create more pods than fit. Observe the events on the pods, and find the place where the plugin reports the reason.
4. **Meet the implicit deny.** With Calico, create a tier with one policy that denies something harmless. Observe what else stops, and find two different ways to repair it.

## Sources

Kubernetes documentation (kubernetes.io):

- "Installing Addons", /docs/concepts/cluster-administration/addons/
- "Network Plugins", /docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/

Flannel:

- The GitHub repository `flannel-io/flannel` at tag v0.29.0: `Documentation/configuration.md`, `backends.md`, `troubleshooting.md`, `netpol.md`, `kube-flannel.yml`; `main.go`; `pkg/subnet/kube/kube.go`; `pkg/backend/vxlan/`; `pkg/backend/wireguard/`; `pkg/trafficmngr/`
- The GitHub repository `flannel-io/cni-plugin` at tag v1.10.0-flannel1: `flannel.go`, `flannel_linux.go`

Calico:

- Calico Open Source 3.33 documentation (docs.tigera.io), from the GitHub repository `tigera/docs`, state of 2026-12-26: "Component architecture", "Native v3 CRDs", "Upgrade notes", "Release notes", "IP pool", "IPAM configuration", "Configure BGP peering", "Overlay networking", "Configure MTU", "Enabling the eBPF data plane", "Encrypt in-cluster pod traffic", "Get started with policy tiers", "System requirements", "Migrate a Kubernetes cluster from flannel/Canal"
- The GitHub repository `projectcalico/calico` at tag v3.33.1: `felix/DESIGN.md`, `felix/design/`, `design/ipam/`, `design/cluster-route-programming/`, `libcalico-go/lib/ipam/ipam.go`, `felix/config/config_params.go`, `api/pkg/apis/projectcalico/v3/`, `manifests/custom-resources.yaml`
- The GitHub repository `tigera/operator` at tag v1.44.1: `api/v1/installation_types.go`, `pkg/controller/ippool/defaults.go`, `pkg/controller/installation/core_controller.go`, `pkg/common/autoscale.go`

Cilium:

- The GitHub repository `cilium/cilium` at tag v1.20.6, `Documentation/` (published at docs.cilium.io): "Component Overview", "Routing", "IPAM", "Masquerading", "Kubernetes Without kube-proxy", "Transparent Encryption", "Identity-Based", "Security Identities", "Network Policy", "eBPF Maps", "Upgrade Guide", "System Requirements", "Kubernetes Compatibility", "Considerations on Node Pool Taints and Unmanaged Pods", "Migrating a cluster to Cilium"
- The same repository: `install/kubernetes/cilium/values.yaml` and `templates/`, `pkg/mtu/mtu.go`, `pkg/defaults/`, `plugins/cilium-cni/cmd/cmd.go`, `pkg/monitor/api/drop.go`

Cloud providers (read 2026-12-28):

- Amazon EKS User Guide, "Assigning IPs to Pods with the Amazon VPC CNI", and the GitHub repository `aws/amazon-vpc-cni-k8s` at tag v1.23.4, `README.md`
- Google Kubernetes Engine documentation, "GKE Dataplane V2"
- Microsoft Learn, "CNI Networking in Azure Kubernetes Service (AKS)", updated 2026-07-31

## Self-check questions

1. Why can a node with a crashed `flanneld` still reach pods on other nodes, and what will it miss?
2. A Calico node has filled all its blocks. Under which condition does it borrow an address, and under which does allocation fail although other blocks have space?
3. Which component writes the route to a remote node for a VXLAN pool, for an IP-in-IP pool and for a pool without encapsulation in Calico v3.33?
4. Why does a new pod with labels that already exist in the cluster cause no policy update in Cilium, and what does change?
5. A team adds its first policy to a high-priority Calico tier and unrelated traffic stops. What happened?
6. Why must you give Cilium, or Calico in eBPF mode, a direct address for the API server?
7. A security review asks whether "WireGuard is on" means that all pod traffic is encrypted. What do you answer for Calico and for Cilium?
8. You migrate from Flannel to Cilium node by node. Why do you have to change the tunnel port and the pod range?

> [!success]- Answers
> 1. `flanneld` writes routes, neighbour entries and forwarding entries in advance, and the kernel uses them without the daemon. The node misses changes: nodes that join, leave or change their address.
> 2. It borrows when `strictAffinity` is false, it has not reached its block limit, and no unclaimed block is left. It fails when strict affinity is on, or when the node has reached its maximum number of blocks (20 by default), even if borrowing is otherwise allowed.
> 3. Felix, Felix (since v3.33, by default), and BIRD with routes learned over BGP.
> 4. Policy maps contain identities, and the identity of that label set already exists. Only the map from IP address to identity gets a new entry on each node.
> 5. The policy selected the endpoints, no rule decided, and the tier's default action `Deny` applied before lower tiers were read. Set `defaultAction: Pass` or add a final `Pass` rule.
> 6. They implement Services themselves once `kube-proxy` is gone. The address of the `kubernetes` Service works only after the agent has read the API, so the agent would wait for itself.
> 7. No. In both, traffic within one node is not encrypted. In Calico, traffic to nodes without WireGuard goes out in clear text, and node traffic is covered only on EKS and AKS. In Cilium, node traffic needs an extra beta setting, and first packets to a very new pod can leave unencrypted unless strict mode is on.
> 8. Both use VXLAN on UDP 8472 by default, so the two tunnels would collide on each node. Separate pod ranges let the Linux routing table decide which network a destination belongs to.

**Next:** [[04 - Services and EndpointSlices]]
