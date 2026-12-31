#kubernetes #networking #ecosystem

# External Load Balancing - Cloud Controllers, MetalLB and BGP

> [!abstract] What you will learn
> - Who acts when you create a Service of type `LoadBalancer`, in which loop, and which fields and events it writes.
> - How a load balancer decides which nodes may receive traffic: the node set, the health checks, and why Kubernetes keeps these two apart.
> - What changes between node targets and pod targets, and where the client's address survives.
> - How MetalLB, kube-vip and Cilium make an address reachable without a cloud, with ARP or with BGP, and how long each needs to fail over.
> - Why adding or removing one node can reset connections that never touched it, and what reduces the damage.
> - How to remove a node without breaking traffic.
> - How to find the broken hop when `EXTERNAL-IP` is set but clients cannot connect.

## Summary

A Service of type `LoadBalancer` is a request: "make this Service reachable from outside, at an address of its own." Kubernetes defines the request and the place for the answer, `status.loadBalancer`. It does not contain a load balancer. Something else must fulfil the request, and there are two families:

- **In a cloud**, a controller calls the provider's API, creates a load balancer product outside the cluster, and keeps its list of targets up to date.
- **On your own hardware**, software in the cluster picks an address from a pool and convinces the surrounding network to deliver packets for it to one or more nodes. It does so with ARP (Address Resolution Protocol, which maps an IPv4 address to a hardware address on the local network) or with BGP (Border Gateway Protocol, with which routers exchange routes).

In both cases the last step is usually the same. A packet reaches a node, and the service proxy on that node sends it to a pod ([[05 - kube-proxy and the Service Data Plane]]).

```mermaid
flowchart LR
  C["Client"] --> L["Load balancer or router"]
  L --> N1["Node A: service proxy"]
  L --> N2["Node B: service proxy"]
  N1 --> P1["Pod"]
  N2 --> P2["Pod"]
  L -. "health check" .-> N1
  L -. "health check" .-> N2
  K["Controller"] -- "watches Services and Nodes" --> A["API server"]
  K -- "configures" --> L
```

Three questions explain most behaviour in this file:

1. **Which nodes are candidates?** A controller decides, slowly, from the API.
2. **Which candidates get new connections now?** A health check or a routing protocol decides, in seconds.
3. **What happens to connections that already exist when the answer changes?** That depends on who keeps connection state. A cloud load balancer usually does. A router does not.

This file describes Kubernetes v1.38.0, MetalLB v0.16.2, kube-vip v1.3.3 and Cilium v1.20.6. The fields of the Service are described in [[04 - Services and EndpointSlices]].

## From the Service to an address

### Who is responsible

The field `spec.loadBalancerClass` (stable since v1.24) names the implementation.

| `loadBalancerClass` | Who acts |
|---|---|
| Not set | The *default* implementation. In a cloud this is normally the cloud-controller-manager |
| Set | Only an implementation that watches for exactly this value. Every default implementation must ignore the Service |

The field exists because clusters need more than one implementation, for example a public cloud load balancer and a cheap internal one. KEP-1959 (a Kubernetes Enhancement Proposal is the design document of a feature) records that each cloud had invented its own "please ignore this Service" annotation before. A larger object like `GatewayClass` was considered, and rejected for Services because the Gateway API was already on its way ([[09 - The Gateway API]]).

The class cannot be changed while the type stays `LoadBalancer`. The KEP gives the reason: no implementation should have to handle a Service that moves to another one. To change it, recreate the Service, or change the type away and back. Both release the address.

> [!warning] Two defaults fight
> Nothing in the API stops two implementations from both treating Services without a class as theirs. Each then writes its own address into `status.loadBalancer`. If you install a second implementation, give it a class. The table under "Comparison of the options" names the setting for each product.

### The service controller

In a cloud, the **service controller** runs inside the cloud-controller-manager (CCM), the process that holds all cloud-specific control loops ([[04 - The Built-in Controllers and the Cloud Controller Manager]]). The loop is common code, in `staging/src/k8s.io/cloud-provider/controllers/service/controller.go`. Each provider implements five methods behind it, among them `EnsureLoadBalancer`, `UpdateLoadBalancer` and `EnsureLoadBalancerDeleted`.

```mermaid
sequenceDiagram
  participant U as You
  participant A as API server
  participant S as Service controller
  participant P as Cloud API
  U->>A: "POST Service, type LoadBalancer"
  A->>A: "allocate clusterIP, nodePort, healthCheckNodePort if needed"
  A-->>S: "watch: new Service"
  S->>A: "event EnsuringLoadBalancer"
  S->>A: "PATCH: add finalizer service.kubernetes.io/load-balancer-cleanup"
  S->>P: "EnsureLoadBalancer(Service, nodes)"
  P-->>S: "address or host name"
  S->>A: "event EnsuredLoadBalancer"
  S->>A: "PATCH status.loadBalancer.ingress"
```

Details that matter in practice, derived from the code:

- **The finalizer comes first.** A finalizer is an entry that holds back the deletion of an object until somebody has cleaned up. The controller adds it *before* it creates anything. If it crashes in the middle, the Service still cannot vanish and leave a paid load balancer behind.
- **The order at deletion is the reverse.** The load balancer goes first, then the finalizer. If the cloud API refuses, for example for lack of permission, the Service stays in `Terminating`, and the event `SyncLoadBalancerFailed` tells you why.
- **Errors are retried** after 5 s, 10 s, 20 s and so on, up to 300 s. A provider can ask for a fixed delay instead, for example while its load balancer is still starting.
- **One Service at a time.** `--concurrent-service-syncs` defaults to 1. If one cloud call takes minutes, all other Services wait.
- **Only some changes trigger work**: type, ports, source ranges, session affinity, `loadBalancerIP`, external IPs, `externalTrafficPolicy`, `healthCheckNodePort`, the number of IP families, and *any* annotation.

> [!warning] Nobody repairs manual changes in the cloud console
> The controller compares Kubernetes objects with each other. It does not poll the cloud. The informer replays every Service each 30 seconds, but the update handler drops an event in which nothing has changed (`needsUpdate`). If someone edits the load balancer by hand, the change stays until the Service changes or the controller restarts. At a restart it processes every Service once.

**When the CCM is down**, existing load balancers keep working, because they are outside the cluster. But their node lists are frozen. New Services stay `<pending>`, and deleted ones stay in `Terminating`.

**When you delete the whole cluster**, nothing is left that could call the cloud API. Delete the Services of type `LoadBalancer` first and wait until they are gone, or you will keep paying for their load balancers.

### What the address means

The controller writes one or more entries to `status.loadBalancer.ingress`, each with an `ip` or a `hostname`. With an `ip` comes `ipMode` (stable since v1.32):

| `ipMode` | How packets arrive at the node or pod | What kube-proxy does |
|---|---|---|
| `VIP` (default) | The destination is still the load balancer's address | Captures the address on every node |
| `Proxy` | The destination is the node or the pod | Ignores the address |

With `VIP`, a pod that connects to the external address of a Service in its own cluster never leaves its node. That is fast, but it skips everything the load balancer does. KEP-1860 names TLS termination (Transport Layer Security, encryption) and the PROXY protocol as features that break this way. Before the field existed, providers avoided the shortcut by writing a host name instead of an address.

It has a second consequence for you: **a successful test from inside the cluster says nothing about the path from outside.**

## Which nodes receive traffic

### The node set

The service controller passes a list of nodes to the cloud. A node is on the list unless one of these is true (`stableNodeSetPredicates`):

| Reason to leave a node out | Does this change alone trigger an update? |
|---|---|
| It has the label `node.kubernetes.io/exclude-from-external-load-balancers` | Yes |
| It has the taint `ToBeDeletedByClusterAutoscaler` | No. It counts only when something else causes an update |
| Its Node object has a deletion timestamp | No. The final removal of the object triggers the update |

A new Node, a removed Node and a changed `spec.providerID` also trigger an update of all load balancers. Success is reported by the event `UpdatedLoadBalancer`, failure by `UpdateLoadBalancerFailed`. An empty list gives the Warning `UnAvailableLoadBalancer`.

**`NotReady` is not a reason.** A node that is not ready stays in the load balancer. Until v1.26 it was removed from Services with policy `Cluster`, and KEP-3458 (stable since v1.30) explains why this was wrong:

- `Ready` says that the kubelet reports to the API server. It says little about whether the node can forward packets. The health check of the load balancer tests exactly that.
- Removing a node from a load balancer can cut all its connections at once. A kubelet that is silent for a minute should not have this effect.
- In a large cluster, some node is always changing its state. Each change meant one cloud API call per Service, up to the rate limit.

The invariant is: **the controller says which nodes exist, the health check says which nodes work.**

> [!info] kubeadm labels its control plane nodes
> kubeadm sets the exclude label on every control plane node. In a cluster in which these nodes also run your workloads, or in a cluster with one node, no node is left for the load balancer. MetalLB honours the label too. Remove the label if you want traffic there.

### Health checks with policy Cluster

With `externalTrafficPolicy: Cluster`, every node can forward to every endpoint. So the only question is whether the *node* works. Kubernetes offers an answer for that: `/healthz` on port 10256 of kube-proxy. It returns 200 if both are true:

1. kube-proxy is not late. No change has been waiting for longer than two sync periods.
2. The node is not on its way out. It has no deletion timestamp, and no taint `ToBeDeletedByClusterAutoscaler`.

The second condition is the subject of KEP-3836 (stable since v1.31). Its purpose is to announce the end of a node *before* it ends, so that the load balancer can stop sending new connections while the old ones finish.

**Documented:** the Kubernetes project recommends that providers check this port. The API cannot force them, and they differ:

| Provider integration | Default check for policy `Cluster` | Can it use kube-proxy's port? |
|---|---|---|
| GKE | TCP port 10256, which cannot be changed (page of 2026-12-10) | It always does |
| AWS cloud provider v1.38.0 | TCP connection to the node port | Yes, with `ClusterServiceLoadBalancerHealthProbeMode` set to `Shared` in its configuration |
| AWS Load Balancer Controller v3.8.0, instance targets | TCP connection to the node port | Through the health check annotations |
| Azure cloud provider v1.37.7 | The node port of each Service port | Yes, with `clusterServiceLoadBalancerHealthProbeMode: shared` |

The difference is easy to miss. A check of the *node port* is forwarded by kube-proxy to some pod, perhaps on another node. It passes on a node that is about to be deleted, and it fails on all nodes at once when the application is broken.

### Health checks with policy Local

With `externalTrafficPolicy: Local`, a node may use only its own endpoints, and drops the traffic if it has none. The load balancer must avoid such nodes. For this case the API server allocates `spec.healthCheckNodePort` when the Service is stored, and kube-proxy on every node listens there.

The answer comes from `pkg/proxy/healthcheck/service_health.go`:

- **200** if the node has at least one *ready* local endpoint and kube-proxy is not late. Otherwise **503**.
- The body is a small JSON document with `localEndpoints` and `serviceProxyHealthy`.
- The header `X-Load-Balancing-Endpoint-Weight` carries the number of local endpoints. A load balancer can use it to send more traffic to nodes with more pods. GKE does so if you ask for weighted load balancing (annotation `networking.gke.io/weighted-load-balancing: pods-per-node`).

Two design decisions are hidden here.

**Terminating endpoints do not count, but they still work.** When the last pod on a node begins to shut down, the check fails immediately, while kube-proxy keeps sending arriving connections to that pod as long as it still passes its readiness probe. The gap between "the check fails" and "the load balancer has noticed" is covered by the dying pod. This works only if the pod really keeps serving that long. Worked example 2 calculates it.

**A node that is being deleted still answers 200.** The documentation gives the reason: if all endpoints happened to be on nodes that are being removed, failing all checks would cause an outage. Here the drain of the pods takes the node out of service, one Service at a time.

### What "unhealthy" does to open connections

The Kubernetes documentation says that load balancers "which support connection draining" let existing connections finish when the check fails. Read your provider's documentation on this point, because the default may be the opposite.

> [!warning] An AWS Network Load Balancer cuts connections to unhealthy targets by default
> The AWS documentation (read 2026-12-28) says that connection termination for unhealthy targets is enabled by default: when a target fails its checks, the load balancer terminates established connections. Then a check that fails early to *announce* a removal ends the very connections it was meant to protect. The attribute `target_health_state.unhealthy.connection_termination.enabled=false` keeps them, and `target_health_state.unhealthy.draining_interval_seconds` limits for how long. Deregistering a target is a different path. It drains for 300 seconds by default.

Also know what happens when *no* target is healthy. The same documentation says that a Network Load Balancer then "fails open" and sends traffic to all targets. A wrong health check on every node can therefore look like a working setup, until one node becomes healthy.

## Node targets or pod targets

The classic design sends traffic to a node port, because a node port exists on every node of every cluster, whatever the pod network looks like. If the cloud network can route to pod addresses, the load balancer can also target the pods directly.

| | Node targets | Pod targets |
|---|---|---|
| Path | Load balancer, node, perhaps a second node, pod | Load balancer, pod |
| Requirement | Node ports, or a load balancer that delivers packets for its own address | Pod addresses that are routable in the cloud network ([[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]) |
| Who chooses the pod | The service proxy. The load balancer does not see pods | The load balancer |
| What changes the target list | Nodes come and go | Every rollout and every scaling step |
| Health check | The node, or a local endpoint | The pod itself |
| `externalTrafficPolicy` | Decides about the second hop and the client address | Has no effect on the path. No service proxy is involved |
| Load per pod | Uneven with `Local`, even with `Cluster` | Even |

With pod targets you can set `allocateLoadBalancerNodePorts: false` and save the node ports. **Do this only if the implementation never uses them.** On an existing Service you must also remove the `nodePort` values yourself.

### The two clocks problem of pod targets

With pod targets, two independent systems follow the same pods. The Deployment controller believes the Pod's `Ready` condition. The load balancer believes its own registration and health check, which are slower. A fast rollout can delete the last old pod while all new ones are still being registered.

- **At the start of a pod**, a *readiness gate* closes the gap. This is an additional condition that must be true before the Pod counts as ready ([[02 - Pod Lifecycle, Probes and Termination]]). The AWS Load Balancer Controller injects one into new pods if the namespace has the label `elbv2.k8s.aws/pod-readiness-gate-inject: enabled`. It works only for pod targets.
- **At the end of a pod**, the pod must keep serving until the load balancer has stopped sending. A `preStop` hook with `sleep` is the usual way. The time to cover is: controller reaction, plus cloud API, plus propagation in the load balancer.

### Two controllers on AWS

AWS is a good example of the class mechanism, because two controllers exist.

| | AWS cloud provider (in the CCM) | AWS Load Balancer Controller |
|---|---|---|
| Creates | Classic Load Balancers by default, or Network Load Balancers | Network Load Balancers |
| Targets | Nodes only | Nodes (`instance`) or pods (`ip`) |
| Responsible for | Services without a class | `loadBalancerClass: service.k8s.aws/nlb` |
| State | Critical fixes only, says the EKS guide (read 2026-12-28) | Recommended by the same guide |

The second one also installs a mutating webhook that sets its class on new Services of type `LoadBalancer`. So it becomes the default for *new* Services, and old ones stay where they were. The setting is `enableServiceMutatorWebhook`. More about both is in [[01 - EKS - What Differs]], and about other clouds in [[03 - GKE and AKS - What Differs]].

## Keeping the client's address

The pod sees the client's address only if no hop on the way replaces it. There are two places where that happens.

1. **The load balancer.** A *passthrough* load balancer forwards the packets as they are. A *proxy* accepts the connection and opens a new one, so the pod sees the proxy's address.
2. **The node.** With policy `Cluster`, the service proxy replaces the source with its own address, so that the reply comes back through it.

| Load balancer | Policy `Cluster` | Policy `Local` | Pod targets |
|---|---|---|---|
| Passthrough, or client address preserved | Node address | **Client address** | **Client address** |
| Proxy | Node address | Load balancer address | Load balancer address |

This table describes kube-proxy. Cilium can keep the address with policy `Cluster` too, in its DSR mode (direct server return, in which the node with the pod answers the client itself).

If a proxy is on the path, only additional data can carry the client's address. For HTTP that is a header such as `Forwarded`. For any other protocol over TCP there is the **PROXY protocol**: a short block with the original addresses, sent before the first byte of the connection. The format is explained in [[41 - Load Balancing and Proxies]].

For Kubernetes, four facts about it are important.

- **kube-proxy does not know it.** The block is payload. It passes through to the pod, and the application must be configured to expect it.
- **It is all or nothing.** An application that expects the block rejects connections without it, and one that does not expect it sees garbage. Clients inside the cluster that use the cluster IP send no block. Give them a second port or a second Service.
- **It can break health checks.** On an AWS Network Load Balancer the block is also sent on health check connections. kube-proxy's health check server does not understand it. The AWS Load Balancer Controller's documentation therefore advises against the PROXY protocol together with node targets and policy `Local`.
- **It is a claim, not a proof.** Accept it only from the load balancer's addresses. Otherwise anyone who reaches the pod or a node port can invent a client address.

On AWS, note one default that surprises people: for pod targets with TCP or TLS, client address preservation is *disabled*. For node targets it is enabled.

## Without a cloud: two jobs

On your own hardware there is no product to call. Two jobs remain, and it helps to keep them apart, because different programs can do them.

1. **Address management.** Choose a free address from a pool that belongs to you, and write it to `status.loadBalancer.ingress`.
2. **Announcement.** Make the network deliver packets for this address to a node.

Once a packet has arrived, kube-proxy takes over. It has a rule for the address on every node, because it is listed in the Service status with mode `VIP`. The address does not have to be configured on any interface. A `ping` to it usually fails, and this proves nothing.

| | Address management | Announcement on layer 2 | Announcement with BGP |
|---|---|---|---|
| MetalLB | `IPAddressPool` | `L2Advertisement` | `BGPAdvertisement`, `BGPPeer` |
| kube-vip | None of its own. A separate cloud provider writes the address | ARP mode | BGP mode |
| Cilium | `CiliumLoadBalancerIPPool` | `CiliumL2AnnouncementPolicy` (beta) | `CiliumBGPClusterConfig`, `CiliumBGPPeerConfig`, `CiliumBGPAdvertisement` |

These tools are for networks that you control. In a public cloud they generally do not work: the virtual network answers ARP itself and only knows addresses that the cloud assigned. MetalLB's documentation lists the platforms.

### Layer 2 or BGP

| | Layer 2 | BGP |
|---|---|---|
| Needs from the network | Nothing but a shared Ethernet segment | A router that you may configure, with multipath enabled |
| Nodes that receive traffic for one address | One | Many |
| Is it load balancing? | No. It is failover. The bandwidth of one node is the limit | Yes, for each connection |
| Address must be | In the subnet of the nodes | Any address that the router accepts |
| Failure detection | By the cluster's own members | By the router |
| Typical failure | Two nodes answer, or a client keeps an old ARP entry | Connections reset when the set of nodes changes |

**Rule of thumb:** use layer 2 for small sites and laboratories, and when one node can carry the traffic. Use BGP if you have routers and people who operate them. To test the choice, pull the plug of the active node under load and measure how long new connections fail.

## MetalLB

MetalLB has two components. The **controller** (a Deployment) does address management. The **speaker** (a DaemonSet on the host network) announces.

```yaml
apiVersion: metallb.io/v1beta1
kind: IPAddressPool
metadata:
  name: public
  namespace: metallb-system
spec:
  addresses:
    - 198.51.100.0/27
---
apiVersion: metallb.io/v1beta1
kind: L2Advertisement
metadata:
  name: public-l2
  namespace: metallb-system
spec:
  ipAddressPools:
    - public
```

Without an `L2Advertisement` or a `BGPAdvertisement`, Services get addresses and nobody announces them. This is the most common mistake: `EXTERNAL-IP` looks perfect, and nothing answers.

A Service can ask for a pool with the annotation `metallb.io/address-pool`, or for an address with `metallb.io/loadBalancerIPs`. By default MetalLB handles Services *without* a class. With the flag `--lb-class`, on controller and speaker, it handles only that class.

### Layer 2 mode

One speaker answers ARP requests for the address, or for IPv6 the corresponding neighbour solicitations ([[05 - ARP and Neighbor Discovery]]). There is no vote and no stored leader. Every speaker computes the same thing (`speaker/layer2_controller.go`):

1. Collect the candidates: nodes with a living speaker that match the advertisement, are not excluded by label, and do not have the condition `NetworkUnavailable`. With policy `Local`, only nodes with a usable endpoint of the Service.
2. Sort them by the hash of node name and address, `sha256(node + "#" + ip)`. Since v0.16.2 `preferredNodeSelectors` can put a score in front of the hash.
3. If I am first, I announce.

The hash distributes different addresses over different nodes without any coordination. And the loss of a node moves only the addresses of that node.

"A living speaker" is decided by *memberlist*, a gossip protocol between the speakers on port 7946, TCP and UDP. The Kubernetes API is too slow for this: a node becomes `NotReady` only after about 40 to 60 seconds. When a speaker disappears, the others recompute, and the new winner sends unsolicited ARP announcements, immediately and then about once per second for five seconds, so that neighbours replace the old hardware address.

The limits follow from the design:

- **One node carries the whole traffic of an address.** With policy `Cluster` the pods still share the work. With policy `Local` only pods on the announcing node get traffic, and the others are standby.
- **A split brain is possible.** Speakers that cannot hear each other compute different lists. Then two nodes answer for one address. If port 7946 is blocked between nodes, this is the permanent state.
- **A client can ignore the announcement** and keep sending to the dead node until its own entry expires.

> [!warning] kube-proxy in ipvs mode needs strict ARP
> In `ipvs` mode, every Service address sits on a local interface of every node, so every node would answer ARP requests for it. MetalLB's documentation requires `ipvs.strictARP: true` in the configuration of kube-proxy.

> [!warning] Upgrading to MetalLB v0.16.2 splits the speakers for a while
> The release notes say that the derivation of the gossip encryption key was fixed, and that speakers cannot exchange gossip across this version boundary while the rollout is in progress. In layer 2 mode that means two groups that do not see each other. Plan a maintenance window.

### BGP mode

Every speaker opens a BGP session to the routers that you name and announces the address as a /32 route (/128 for IPv6). The router now has several equal routes to one address and distributes connections over them.

```yaml
apiVersion: metallb.io/v1beta2
kind: BGPPeer
metadata:
  name: tor-1
  namespace: metallb-system
spec:
  myASN: 64512
  peerASN: 64513
  peerAddress: 192.0.2.1
  holdTime: 30s
  keepaliveTime: 10s
---
apiVersion: metallb.io/v1beta1
kind: BGPAdvertisement
metadata:
  name: public-bgp
  namespace: metallb-system
spec:
  ipAddressPools:
    - public
```

An ASN is an autonomous system number, the identity of a network in BGP ([[14 - BGP and How the Internet Is Wired]]). A speaker announces a Service if all of this is true (`speaker/bgp_controller.go`):

| Policy | Condition |
|---|---|
| `Cluster` | The Service has at least one usable endpoint *anywhere* |
| `Local` | It has at least one usable endpoint *on this node* |
| both | The node matches the advertisement, is not excluded by label, and is not `NetworkUnavailable` |

"Usable" means ready, or terminating and still serving. A route therefore stays until the last local pod has stopped serving, not only until its deletion begins.

Neither `NotReady` nor a cordon withdraws a route. (A version that reacted to a cordon was released as v0.14.9 and reverted in v0.15.0.)

There are three BGP implementations. **FRR-K8s** is the default since v0.16.0. It drives FRR, a widely used routing suite. The older **FRR mode** is deprecated. The **native** one is small, but has no IPv6 and no BFD.

**BFD** (Bidirectional Forwarding Detection) is a fast heartbeat between two routers ([[13 - Routing Inside a Network - OSPF, IS-IS and BFD]]). BGP alone notices a silent peer only after the *hold time*: 180 seconds by default with FRR-K8s, 90 seconds with the native implementation. Both sides use the smaller of their two values. Set it deliberately, or use a `BFDProfile`.

## kube-vip

kube-vip was built to give the control plane of a cluster a highly available address, and it still does that ([[05 - High Availability Control Planes]]). It can also announce Services.

- **It does not choose addresses.** It waits until something writes the annotation `kube-vip.io/loadbalancerIPs` (or the deprecated `spec.loadBalancerIP`). Usually this is the separate kube-vip cloud provider, which reads pools from a ConfigMap. kube-vip then announces the address and fills in the Service status.
- **In ARP mode** the leader is chosen with a Lease, a small API object that a holder must keep renewing ([[02 - Leader Election and Leases]]). By default *one* leader carries *all* Services. With `svc_election: "true"` each Service has its own election. That setting is also required for `externalTrafficPolicy: Local`, because only then do just the nodes with a local pod take part.
- **In BGP mode** without leader election, every node announces.
- Unlike MetalLB, it puts the address on a network interface in ARP mode. The documentation warns that the kubelet, or Calico, can mistake it for the address of the node. Set `--node-ip` explicitly.

It takes over Services with no class, and those with the class `kube-vip.io/kube-vip-class`. To make it accept only its own class, switch the legacy handling off (`--lbClassNameLegacyHandling=false`).

> [!warning] Shared addresses became stricter in v1.3.0
> Several Services can share one address only if all of them use `externalTrafficPolicy: Cluster`. With an election for each Service, they must also share the lease. The project's README describes what to check before an upgrade from v1.2.

## Cilium

If Cilium is your network plugin ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]), it can do both jobs without another product.

**LB IPAM** (load balancer IP address management) is always enabled but does nothing until the first pool exists. The Cilium operator then assigns addresses and reports the result as a condition on the Service, `io.cilium/lb-ipam-request-satisfied`. That is more than most implementations tell you.

```yaml
apiVersion: cilium.io/v2
kind: CiliumLoadBalancerIPPool
metadata:
  name: public
spec:
  blocks:
    - cidr: 198.51.100.0/27
  serviceSelector:
    matchLabels:
      io.kubernetes.service.namespace: shop
```

The selector in the example uses a special key that stands for the namespace. The documentation points out why this matters: users can set any *label* on their own Services, so a selector on ordinary labels does not separate tenants.

**L2 announcements** (beta) elect one node for each Service with a Lease. They need Cilium's replacement for kube-proxy. The documentation says that they are incompatible with `externalTrafficPolicy: Local`. Each Lease is renewed through the API server all the time, so many Services need a higher client rate limit. The documentation gives the formula: number of Services divided by the renew interval in seconds.

**The BGP control plane** runs inside the agent on each node. `CiliumBGPClusterConfig` says which nodes peer with whom, `CiliumBGPPeerConfig` holds timers and options, and `CiliumBGPAdvertisement` selects what to announce. For policy `Local`, a node announces only with a local endpoint. For `Cluster`, all selected nodes announce, by default even if the Service has *no* endpoint at all (`--enable-no-service-endpoints-routable`, default true). MetalLB withdraws the route in that case.

Because the session lives in the agent, **restarting the agent drops the routes**, although the data path in the kernel still works. *Graceful restart* solves this: the router keeps the routes of a silent peer for a while, 120 seconds by default. The price is that it also keeps them when the node is really dead. MetalLB has the same option (`enableGracefulRestart`). Cilium does not support BFD.

The class values are `io.cilium/bgp-control-plane` and `io.cilium/l2-announcer`. Services without a class are served as well. `defaultLBServiceIPAM=none` stops LB IPAM from doing so.

## Comparison of the options

| | MetalLB v0.16.2 | kube-vip v1.3.3 | Cilium v1.20.6 |
|---|---|---|---|
| Services without a class | Taken | Taken | Taken |
| Setting to restrict it | `--lb-class` | `--lbClassNameLegacyHandling=false` | `defaultLBServiceIPAM=none` for address management |
| Choice of the layer 2 node | Hash, no stored state | Lease, one for all Services or one for each | Lease for each Service |
| Layer 2 depends on the API server for failover | No | Yes | Yes |
| Policy `Local` on layer 2 | Yes | With `svc_election` | No, according to its documentation |
| BGP hold time by default | 180 s (FRR-K8s), 90 s (native) | 30 s | 90 s |
| BFD | FRR modes | Yes | No |
| Requires a certain network plugin | No | No | Cilium |

## Failover: how long does it take?

Failover has three parts: somebody notices, somebody else takes over, and the neighbours learn about it.

| Mechanism | What notices | Time with defaults, when a node loses power |
|---|---|---|
| Cloud, policy `Cluster` | Health check | Interval times threshold. AWS cloud provider, Network Load Balancer: 30 s x 3, because the provider sets a threshold of 3 itself. A target group that you create by hand has the AWS default of 2, which is the 30 s x 2 in [[05 - High Availability Control Planes]] |
| Cloud, policy `Local` | Health check | AWS cloud provider: 10 s x 2 |
| MetalLB layer 2 | Gossip | About 5 to 7 s in a cluster with 3 nodes. Worked example 3 |
| Cilium layer 2 | Lease | 10 to 20 s (its documentation) |
| kube-vip ARP | Lease | About 15 s, the lease duration, plus up to one retry |
| BGP | Hold time | 180, 90 or 30 s, see above |
| BGP with BFD, MetalLB | Missed heartbeats | 300 ms x 3 = 0.9 s |
| BGP, link to the router lost | The router's own interface | Usually at once |

If the graceful restart option is on, add its restart time to the BGP rows.

A *planned* shutdown is much faster in every row. A speaker that stops says goodbye, and a BGP session that closes withdraws its routes.

One failure is not in the table: **the node lives, but kube-proxy on it does not work.** A cloud check on port 10256 or on the node port notices this. BGP and gossip do not, because neither of them tests the service proxy. The router keeps sending connections into a hole. Monitor kube-proxy yourself on such clusters.

## ECMP and connection resets

**ECMP** (equal-cost multipath) means that a router uses several equal routes at the same time. It computes a hash over addresses and ports of each packet and picks the next hop from the result, so that all packets of a connection take the same path. It stores nothing about connections. The general theory is in [[12 - IP Forwarding and Route Lookup]].

This is fine until the number of next hops changes. With a simple hash, most connections are then assigned to a different node.

```mermaid
flowchart TB
  subgraph B["Before: 4 nodes"]
    R1["Router: hash mod 4"] --> A1["node A: knows the connection"]
  end
  subgraph AF["After: 3 nodes"]
    R2["Router: hash mod 3"] --> B1["node B: has never seen it"]
  end
```

The new node has no connection tracking entry for it. In the best case its service proxy chooses the correct pod by chance. Even then, with policy `Cluster` the node replaces the source address with its *own*, so the pod sees an unknown connection and answers with a reset. MetalLB's documentation says it plainly: expect *all* active connections to the Service to break when a node goes down.

Four points are often overlooked.

- **Adding a node does the same damage as losing one.** So does restarting the BGP process on each node, one after another, without graceful restart.
- **With policy `Local`, the set of nodes follows the pods.** Every rollout that moves pods between nodes changes the routes, and with them the connections of pods that were not touched. With `Cluster`, a rollout does not change the routes.
- **UDP has no reset.** The packets silently go to another pod.
- **Routers limit the number of paths.** If more nodes announce than the router can use, the rest get no traffic. Ask your network team for the limit.

What helps:

| Measure | Effect | Limit |
|---|---|---|
| Resilient hashing on the router | Only connections of the lost node move | A new node still takes some from others |
| Announce from a few stable nodes only | The set changes rarely | Fewer nodes carry the traffic |
| Consistent backend choice on all nodes, such as Cilium's Maglev hashing | A connection that lands on another node still reaches the same pod | Works for policy `Cluster`. The source address must also stay the same, so combine it with DSR (my derivation) |
| A layer of proxies behind the address ([[08 - Ingress]], [[09 - The Gateway API]]) | Rollouts of the application no longer change the routes | The proxies themselves still do |
| Clients that retry | The reset becomes invisible | Requests must be safe to repeat |

### Anycast in outline

**Anycast** means announcing the same address from several places. ECMP over nodes is a small form of it. You can also announce one address from two clusters or two sites, and routing takes each client to the nearest one. A site that withdraws its route is replaced automatically.

It has the same weakness in a larger form: a routing change somewhere else can move a client to another site in the middle of a connection. It suits DNS and short requests best. See [[14 - BGP and How the Internet Is Wired]] and [[05 - Multi-Cluster Kubernetes]].

## Removing a node gracefully

A node takes part in external traffic in two roles, and each has its own end:

- **As a home of endpoints.** `kubectl drain` ends this role by evicting the pods ([[10 - Disruptions, Eviction and Graceful Shutdown]]).
- **As a forwarder** for pods on other nodes, with policy `Cluster`. **Draining does not end this role.** An empty, cordoned node still receives its share of connections and forwards them. If you switch it off now, you cut them.

What ends the forwarder role depends on who removes the node:

| Who removes it | Signal | What happens |
|---|---|---|
| Cluster Autoscaler | Taint `ToBeDeletedByClusterAutoscaler` | `/healthz` of kube-proxy fails. A load balancer that checks it sends no new connections |
| Anything that deletes the Node object while a finalizer holds it | Deletion timestamp | The same |
| You, with `kubectl drain` | Only `spec.unschedulable` | **Nothing.** KEP-3836 rejected this field as a signal, because an administrator may cordon all nodes at once, and that would stop all traffic |
| Nobody, the machine died | None | The health check or the hold time notices |

So a manual removal needs one more step. The label works for the cloud controllers and for MetalLB:

```bash
kubectl label node node-a node.kubernetes.io/exclude-from-external-load-balancers=true
```

A safe order for manual work:

1. **Take the node out of external traffic** with the label. For Cilium's BGP, change the label by which `CiliumBGPClusterConfig` selects the node.
2. **Wait** until the load balancer or the router has stopped using it, and until open connections have ended or your limit is reached.
3. **Drain** it.
4. **Shut it down.** Afterwards remove the label if the node comes back.

If *all* endpoints of a `Local` Service are on this node, change the order: move the pods first, or step 1 cuts the Service off. Cilium's guide for its BGP control plane also drains first and then stops the session.

Check in your provider's documentation how step 1 treats existing connections. The Kubernetes documentation warns that removing an instance from the target set ends all its connections at once. An AWS Network Load Balancer lets them continue during its deregistration delay. With ECMP, step 1 itself causes one rehash, which you cannot avoid but can schedule.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the v1.38.0 source, the source of the named projects, and the vendor pages listed below. Nothing was captured from a cluster. Names and numbers are invented where no default is named.

The Service for all examples:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  type: LoadBalancer
  externalTrafficPolicy: Local
  selector:
    app: web
  ports:
    - name: http
      port: 80
      targetPort: http
```

### Example 1: one connection through MetalLB in BGP mode

The Service has three pods: one on `node-a`, two on `node-b`, none on `node-c`. The client is `203.0.113.50`.

1. The API server allocates the cluster IP, node port 30080 and `healthCheckNodePort` 31555. MetalLB does not use the last two.
2. The MetalLB controller takes `198.51.100.7` from the pool and writes it to `status.loadBalancer.ingress`. The API server adds `ipMode: VIP`. The event is `IPAllocated`.
3. The speakers on `node-a` and `node-b` find a local endpoint and announce `198.51.100.7/32`. Each writes the event `nodeAssigned`. `node-c` stays silent.
4. kube-proxy on *all* nodes adds rules for `198.51.100.7:80`.
5. The client connects. The router hashes the packet and picks `node-b`. The packet arrives with destination `198.51.100.7:80`. Nothing has been rewritten so far.
6. kube-proxy's rule on `node-b` changes the destination to a local pod, `10.244.2.7:8080`. With policy `Local` the source stays `203.0.113.50`.
7. The reply passes the same node, which restores the source `198.51.100.7`. It then goes to the node's default gateway.

Share of the traffic, if the router treats both nodes equally:

```text
node-a: 1/2 of connections, 1 pod   -> 50% for this pod
node-b: 1/2 of connections, 2 pods  -> 25% for each pod
```

With policy `Cluster` each pod would get a third, all three nodes would announce, and the pods would see node addresses.

### Example 2: the last pod on a node stops

The same Service, but with an AWS Network Load Balancer from the AWS cloud provider, which checks `healthCheckNodePort` every 10 seconds and needs 2 failures. The only pod on `node-a` is deleted.

| Time | Event |
|---|---|
| 0 s | The Pod gets its deletion timestamp. Its endpoint becomes `ready: false`, `serving: true`, `terminating: true` |
| about 1 s | kube-proxy on `node-a` has synced. The health check port answers 503. New connections still reach the terminating pod |
| up to 11 s | First failed check |
| up to 21 s | Second failed check. The target is unhealthy |
| a few seconds more | All parts of the load balancer know it |

The pod must therefore keep serving for more than 21 seconds after its deletion. If the application stops as soon as it receives SIGTERM, up to 20 seconds of connections to `node-a` are dropped, because kube-proxy may not send them to another node.

The fix is a `preStop` sleep and enough time after it:

```text
preStop sleep                         25 s
time the application needs to finish  15 s
terminationGracePeriodSeconds         at least 40 s, for example 45
```

The default grace period of 30 seconds is not enough here. And remember the connection termination default of this load balancer: connections that are still open when the target becomes unhealthy are cut, unless you change the attribute.

### Example 3: MetalLB layer 2, the announcing node loses power

Three nodes with one speaker each. memberlist v0.6.0 with its defaults for local networks: probe every 1 s, suspicion multiplier 4.

```text
suspicion timeout = 4 x max(1, log10(n)) x 1 s
n = 3:   log10(3) = 0.48, so the factor is 1      -> 4 s
n = 20:  log10(20) = 1.30                         -> 5.2 s (minimum)
```

1. Within 1 to 2 s, another speaker probes the dead node and gets no answer. After about one more second, it marks it as *suspect*.
2. The dead node has 4 s to object. It does not.
3. The others receive the event `NodeLeave` and recompute the list. The first in the new order announces the address and sends an unsolicited ARP packet at once.

Together that is about 5 to 7 seconds. From 4 nodes upwards, the timeout starts at six times the minimum and shrinks to the minimum when two other members confirm the suspicion. Normally this happens within the first seconds.

A new connection that then reaches the new node works, if kube-proxy there does not choose a pod on the dead node. Those pods stay in the EndpointSlices as ready for about 40 to 60 seconds, until the node counts as unreachable ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). With one of three pods on the dead node, one third of the new connections with policy `Cluster` still fail during that time. **The failover of the address is only half of the failover.**

### Example 4: how many connections does one lost node cost?

Four nodes announce an address. The router uses `hash mod N`. One node leaves, so N goes from 4 to 3. A connection keeps its position only if `h mod 4 = h mod 3`. Look at the 12 possible values of `h mod 12`:

```text
h        0 1 2 3 4 5 6 7 8 9 10 11
h mod 4  0 1 2 3 0 1 2 3 0 1 2  3
h mod 3  0 1 2 0 1 2 0 1 2 0 1  2
same     x x x
```

Three of twelve keep their position: 25%. So 75% of the connections move, although only 25% were on the lost node. Two out of three broken connections had nothing to do with it. With resilient hashing, only the unavoidable 25% break.

## Good practice

1. **Set `loadBalancerClass` explicitly when a cluster has, or may get, more than one implementation.** *Rule of thumb*: you cannot add it later without recreating the Service. Test by listing Services of type `LoadBalancer` without a class.
2. **Choose `externalTrafficPolicy` per Service, for a reason.** *Rule of thumb*: `Local` for the client address, `Cluster` for even load and quiet routes. With `Local`, spread the pods evenly over nodes ([[03 - Placement - Affinity, Taints and Topology Spread]]).
3. **Use few external addresses.** *Rule of thumb*: put HTTP behind one ingress controller or Gateway, and keep `LoadBalancer` for that and for protocols that are not HTTP. Each Service costs a load balancer or an address, and one more object to monitor.
4. **Check nodes on kube-proxy's port 10256 for policy `Cluster`.** *Documented* (Virtual IPs and Service Proxies).
5. **Calculate the time a pod must keep serving** from the interval and threshold of your health check, as in example 2. *Rule of thumb*: verify with a constant stream of requests during a rollout.
6. **Read what your load balancer does with open connections** when a target becomes unhealthy, and when it is deregistered. These are two settings.
7. **Set BGP timers on purpose**, and use BFD where both sides support it. *Rule of thumb*: test by cutting power, not by stopping the process, because a clean stop hides the hold time.
8. **Restrict which namespaces can take addresses.** Pools in MetalLB (`serviceAllocation`) and Cilium (`serviceSelector`) can be limited to namespaces. A quota on `services.loadbalancers` limits the number ([[08 - Resource Requests, Limits and Quality of Service]]).
9. **Do not trust `loadBalancerSourceRanges` alone.** The API reference says that it is ignored if the platform does not support it. kube-proxy enforces it for addresses with mode `VIP`, but not on node ports.
10. **Do not edit a managed load balancer by hand.** Use the annotations of the controller. *Reason*: nothing repairs or records the change.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `EXTERNAL-IP` stays `<pending>`, no events on the Service | No implementation is responsible: none is installed, or the class is unknown | Install one, or recreate the Service with the correct class |
| `<pending>`, event `SyncLoadBalancerFailed` | The cloud API refused: permission, quota, subnet, unsupported protocol | Read the message. The retry comes within 5 minutes |
| `<pending>`, event `AllocationFailed` (MetalLB) | The pool is empty, does not match, or the wanted address is taken | Correct the pool or the annotation |
| Address assigned, no answer at all, MetalLB | No `L2Advertisement` or `BGPAdvertisement`, or all nodes carry the exclude label | Create one, remove the label, or use `--ignore-exclude-lb` |
| Works from a node or a pod, not from outside | The inside test used the shortcut of kube-proxy. The announcement or a firewall is broken | Test from outside. Check ARP or routes |
| Service hangs in `Terminating` | The CCM is down, or it cannot delete the load balancer. The finalizer waits | Repair the controller. Remove the finalizer by hand only after you have deleted the load balancer yourself |
| Some connections time out, others work, policy `Local` | The load balancer sends to nodes without endpoints: it ignores the health check port, or a firewall blocks it | Open `healthCheckNodePort` for the checker's addresses |
| All targets are unhealthy, but traffic flows | The load balancer fails open | Fix the check before you rely on it |
| All targets unhealthy after enabling the PROXY protocol | The health check carries the PROXY block and kube-proxy cannot parse it | Use pod targets or policy `Cluster` |
| Short outage at each rollout with pod targets | Pods end before the load balancer has deregistered them, or start before it has registered them | `preStop` sleep, readiness gate |
| Connections reset when a node is added or removed | ECMP rehash | See the table of measures above |
| Connections reset at each rollout, BGP, policy `Local` | The set of announcing nodes changes with the pods | Put proxies in front, or use `Cluster` |
| Two hardware addresses for one external address | Split brain, a duplicate address, or `ipvs` without strict ARP | Open port 7946 between nodes, check the pool, set `strictARP` |
| Address unreachable for minutes after a node failure, only for some clients | They ignored the unsolicited ARP announcement | Clear the entry there. For planned work keep the old node running for a few minutes |
| Routes vanish when Cilium agents restart | The BGP session ends with the agent | Graceful restart |
| Cloud load balancers remain after a cluster was deleted | Nobody was left to remove them | Delete them by hand. Next time delete the Services first |

## Debugging

### Walk from the object to the packet

```mermaid
flowchart TD
  A{"Does status.loadBalancer have an address?"} -- "no" --> A1["Events, class, log of the controller"]
  A -- "yes" --> B{"Does the Service have ready endpoints?"}
  B -- "no" --> B1["Selector, readiness"]
  B -- "yes" --> C{"Does a client outside reach the address?"}
  C -- "yes" --> Z["The path works"]
  C -- "no" --> D{"Do packets arrive at a node?"}
  D -- "no" --> D1["Health checks, ARP, routes, cloud firewall"]
  D -- "yes" --> E{"Has this node a local endpoint, or is the policy Cluster?"}
  E -- "no" --> E1["Load balancer ignores the health check"]
  E -- "yes" --> F["Service proxy, NetworkPolicy, return path"]
```

The question "do packets arrive at a node?" divides the problem in half. Everything before it belongs to the load balancer or the network. Everything after it is ordinary Service traffic ([[05 - Troubleshooting Cluster Networking]]).

```bash
kubectl -n shop describe service web
kubectl -n shop get service web -o yaml
kubectl -n shop get endpointslices -l kubernetes.io/service-name=web -o yaml
kubectl get nodes -L node.kubernetes.io/exclude-from-external-load-balancers
```

On a node, or from a machine that may reach the nodes:

```bash
curl -i http://192.0.2.11:10256/healthz
curl -i http://192.0.2.11:31555/healthz
tcpdump -ni eth0 host 198.51.100.7
```

The first command asks kube-proxy about the node. The second asks about this Service (use your own `healthCheckNodePort`). From the code, the second answers with a body like this if the node has two local endpoints:

```text
{
	"service": {
		"namespace": "shop",
		"name": "web"
	},
	"localEndpoints": 2,
	"serviceProxyHealthy": true
}
```

### Announcements

| Question | MetalLB | Cilium |
|---|---|---|
| Who announces on layer 2? | `kubectl -n metallb-system get servicel2statuses`, event `nodeAssigned` | Leases named `cilium-l2announce-<namespace>-<service>` in the namespace of Cilium |
| Who announces with BGP? | `kubectl -n metallb-system get servicebgpstatuses` | `cilium bgp routes advertised ipv4 unicast` |
| Is the session up? | Metric `frrk8s_bgp_session_up`, in native mode `metallb_bgp_session_up` | `cilium bgp peers` |
| Is the configuration valid? | Metric `metallb_k8s_client_config_stale_bool`. MetalLB keeps the last valid one | Conditions on the `CiliumBGP...` objects |

For layer 2, run `arping` from another machine in the same segment. You should see exactly one hardware address, that of the announcing node. For BGP, the router tells the truth: look at how many next hops it has *installed* for the address, not at how many it has received.

### Metrics of the service controller

| Metric | Meaning |
|---|---|
| `service_controller_loadbalancer_sync_total` | Updates of node sets |
| `service_controller_nodesync_error_total` | Failed updates of node sets |
| `service_controller_nodesync_latency_seconds` | Duration of one pass over all Services |
| `service_controller_update_loadbalancer_host_latency_seconds` | Duration for one load balancer |

All four are alpha. On the nodes, `proxy_healthz_total` of kube-proxy counts the answers by code, 200 and 503.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| When `/healthz` fails | "Virtual IPs and Service Proxies": if the Node has a deletion timestamp | Also with the taint `ToBeDeletedByClusterAutoscaler` (`pkg/proxy/healthcheck/proxy_health.go`) | Removal by the Cluster Autoscaler is announced early as well |
| Which nodes are used | "Using Source IP": all schedulable nodes in the `Ready` state | Neither state is checked (`stableNodeSetPredicates` in the service controller) | Cordoned and `NotReady` nodes stay in the load balancer |
| Who allocates `healthCheckNodePort` | "Create an External Load Balancer": the service controller | The API server, while it stores the Service (`pkg/registry/core/service/storage/alloc.go`) | The port exists even without a cloud controller |
| Answer of the health check port | "Using Source IP" shows a line of text | A JSON document (`pkg/proxy/healthcheck/service_health.go`) | Match on the status code, not on the text |
| Value of the exclude label | "Well-Known Labels" names only the label and an example with `true` | The service controller parses the value: `false` *includes* the node, and an empty or unknown value excludes it. MetalLB looks only at the presence of the label | Remove the label instead of setting it to `false` |
| Health check port for `Cluster` | "Virtual IPs": checks are configured to target the service proxy's port | The provider decides. The AWS and Azure providers use the node port by default | Look at your load balancer |
| Cilium L2 announcements and policy `Local` | Cilium's guide: incompatible, the address may be announced on nodes without pods | v1.20.6 skips a Service on nodes without a living local backend (`pkg/l2announcer/l2announcer.go`) | The guide may be out of date. Follow it until the project says otherwise |

## Checklist

- [ ] I know which program is responsible for each Service of type `LoadBalancer`, and whether two of them could claim the same one.
- [ ] I know what the load balancer checks, on which port, how often, and after how many failures it acts.
- [ ] I know what happens to open connections when a target becomes unhealthy, and when it is removed.
- [ ] The policy, `Cluster` or `Local`, was chosen on purpose, and pods are spread accordingly.
- [ ] Pods keep serving after their deletion for longer than the load balancer needs to notice.
- [ ] The health check ports are open for the load balancer, and node ports are not open for everyone.
- [ ] If the PROXY protocol is on, the application accepts it only from the load balancer, and internal clients have another way in.
- [ ] On my own hardware: failover was tested by cutting power, and the measured time is written down.
- [ ] With BGP: I know the hold time, the maximum number of paths, and whether the router hashes resiliently.
- [ ] Our procedure for removing a node takes it out of external traffic before the shutdown.
- [ ] Services of type `LoadBalancer` are deleted before a cluster is deleted.

## Try it yourself

These need a throwaway cluster that you can afford to break. For the second and third, you need several nodes in a network that you control.

1. **Watch the health check port.** Goal: create a `LoadBalancer` Service with policy `Local` and ask the health check port on every node. Then scale, delete a pod with a long grace period, and observe when the answer changes compared with when the pod stops answering.
2. **Measure a layer 2 failover.** Goal: open a new connection to the external address several times per second and cut the power of the announcing node. Observe how long *all* attempts fail, and how long *some* still fail afterwards. Explain the difference.
3. **Count broken connections.** Goal: hold many idle connections through an ECMP route to four nodes, then remove one node from the announcement. Compare the share that breaks with example 4, for both traffic policies.

## Sources

Kubernetes documentation (kubernetes.io):

- Service: `/docs/concepts/services-networking/service/`
- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- Create an External Load Balancer: `/docs/tasks/access-application-cluster/create-external-load-balancer/`
- Using Source IP: `/docs/tutorials/services/source-ip/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Creating a cluster with kubeadm: `/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/`

Kubernetes Enhancement Proposals:

- KEP-1860: Make Kubernetes aware of the load balancer behaviour
- KEP-1959: Service LoadBalancer class field
- KEP-3458: Remove transient node predicates from KCCM's service controller
- KEP-3836: Kube-proxy improved ingress connectivity reliability

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/cloud-provider/controllers/service/controller.go`, `metrics.go`
- `staging/src/k8s.io/cloud-provider/cloud.go`, `service/helpers/helper.go`, `events/`
- `staging/src/k8s.io/api/core/v1/types.go`, `pkg/apis/core/validation/validation.go`
- `pkg/registry/core/service/storage/alloc.go`
- `pkg/proxy/healthcheck/`, `pkg/proxy/endpointschangetracker.go`, `pkg/proxy/serviceport.go`, `pkg/proxy/iptables/proxier.go`
- `cmd/kubeadm/app/phases/markcontrolplane/markcontrolplane.go`

Other projects:

- The GitHub repository `metallb/metallb` at tag v0.16.2: `website/content/` (concepts, usage, configuration, installation, troubleshooting, release notes), `speaker/`, `controller/service.go`, `internal/speakerlist/`, `internal/layer2/`
- The GitHub repository `metallb/frr-k8s` at tag v0.0.27, `api/v1beta1/frrconfiguration_types.go`; FRR user guide at tag frr-10.5.3, `doc/user/bfd.rst`
- The GitHub repository `hashicorp/memberlist` at tag v0.6.0: `config.go`, `state.go`, `suspicion.go`, `util.go`
- The GitHub repository `kube-vip/kube-vip` at tag v1.3.3: `README.md`, `cmd/kube-vip.go`, `pkg/services/`; and `kube-vip/website`, main branch of 2026-08-19, `content/docs/`
- The GitHub repository `cilium/cilium` at tag v1.20.6: `Documentation/network/` (`lb-ipam.rst`, `l2-announcements.rst`, `bgp-control-plane/`, `kubernetes/kubeproxy-free.rst`), `pkg/l2announcer/`, `pkg/bgp/manager/reconciler/service.go`
- The GitHub repository `kubernetes/cloud-provider-aws` at tag v1.38.0: `pkg/providers/v1/aws.go`, `aws_loadbalancer.go`
- The GitHub repository `kubernetes-sigs/aws-load-balancer-controller` at tag v3.8.0: `docs/`
- The GitHub repository `kubernetes-sigs/cloud-provider-azure` at tag v1.37.7: `pkg/provider/config/azure.go`, `pkg/consts/consts.go`

Vendor pages, read 2026-12-28:

- AWS, "Edit target group attributes for your Network Load Balancer" and "Health checks for Network Load Balancer target groups"
- AWS, Amazon EKS User Guide, "Route TCP and UDP traffic with Network Load Balancers"
- Google Cloud, GKE documentation, "About LoadBalancer Services" (last updated 2026-12-10)

## Self-check questions

1. A node becomes `NotReady` because its kubelet has crashed. kube-proxy and the pods still run. What does the service controller do with the node, and why was the older behaviour changed?
2. You drained a node, and it runs no pods except DaemonSets. Why can switching it off still break connections to a Service with policy `Cluster`?
3. With policy `Local`, the health check fails as soon as the last local pod is terminating, but kube-proxy still sends traffic to that pod. Why is this combination useful, and what must the pod do?
4. `curl` to the external address works from every pod, but not from your laptop. Name the mechanism that makes the first test worthless.
5. A MetalLB Service has an address, and `arping` gets no answer. Name three causes.
6. Four nodes announce an address with BGP and a fifth is added. Nothing failed. Why do users see resets?
7. Your layer 2 failover takes 6 seconds, but a third of new connections fails for almost a minute. Why?
8. Why does the service controller add its finalizer before it calls the cloud, and not after?

> [!success]- Answers
> 1. Nothing. `NotReady` does not remove a node from the set. The health check decides, and it passes, because the node still forwards. Formerly the node was removed, which cut working connections and caused many cloud API calls (KEP-3458).
> 2. The node still forwards traffic for pods on other nodes. `drain` sets only `spec.unschedulable`, which neither the load balancer nor kube-proxy's health check regards. Take it out with the exclude label first.
> 3. The load balancer needs several checks to notice. During this time connections still arrive, and the terminating pod is the only local endpoint that can take them. The pod must keep serving for longer than interval times threshold, for example with a `preStop` sleep.
> 4. The address is in the Service status with `ipMode: VIP`, so kube-proxy on the pod's node redirects the connection directly to an endpoint. The external path is never used.
> 5. No `L2Advertisement` matches the pool, all candidate nodes carry the exclude label, the Service has no usable endpoint, or you are not in the same layer 2 segment.
> 6. The router's hash now has five results instead of four, so most existing connections are sent to a different node, which has no state for them.
> 7. The address has moved, but the pods of the dead node are still listed as ready until the node counts as unreachable after about 40 to 60 seconds. kube-proxy keeps choosing them.
> 8. If the controller crashed between creating the load balancer and adding the finalizer, the Service could be deleted and nobody would know about the load balancer. With the finalizer first, the worst case is a finalizer without a load balancer, which the next sync cleans up.

**Next:** [[07 - Cluster DNS and Service Discovery]]
