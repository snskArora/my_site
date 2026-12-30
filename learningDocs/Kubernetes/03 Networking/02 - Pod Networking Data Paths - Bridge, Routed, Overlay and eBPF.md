#kubernetes #networking #internals

# Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF

> [!abstract] What you will learn
> - The four questions that describe every pod network, whatever its name.
> - The path of a packet between two pods on one node, through a bridge and through plain host routes, and why the difference matters for Services.
> - The path between nodes: static routes, BGP, VXLAN, Geneve, IP-in-IP and cloud VPC routing, with the exact kernel entries each one needs.
> - What changes when eBPF programs take the packet away from the normal host stack.
> - How to calculate the pod MTU for each mode, and why some MTU mistakes heal themselves while others hang connections.
> - Where a pod's source address is rewritten, and where it must not be.
> - Why a pod can fail to reach itself through its own Service.
> - How to find the hop that loses a packet.

## Summary

The Kubernetes network model says that every pod can reach every other pod directly, without address translation ([[01 - The Network Model and CNI]]). It does not say how. This file follows the packet through the usual answers.

Inside one node the packet crosses a virtual cable from the pod to the host. The host then either **switches** it by MAC address through a Linux bridge, or **routes** it by IP address to a host route for the destination pod. Between nodes, somebody must know which node holds the destination address. Either the network knows (static routes, BGP or a cloud route table), or it does not, and the node hides the pod packet inside a packet addressed to the other node (an overlay). An eBPF data path makes the same decisions in small programs attached to the interfaces, and can skip much of the host's stack.

Three consequences explain most problems:

- An overlay adds bytes, so the pod MTU must be smaller than the network's MTU by exactly that amount.
- Traffic that leaves the cluster usually needs the node's source address, and traffic between pods must keep the pod's. One rule has to tell them apart.
- A shortcut also skips whatever was installed on the longer path: conntrack, Service translation, policy or a firewall.

CNI plugins only appear when a pod is created or deleted. In the packet's path there are only the kernel objects that they, and their daemons, left behind.

This file describes Kubernetes v1.38.0. Plugin behaviour is taken from the CNI reference plugins v1.10.0, Flannel v0.29.0 (CNI plugin v1.10.0-flannel1), Calico v3.33.1, Cilium v1.20.6 and the Amazon VPC CNI plugin v1.23.4, and kernel behaviour from Linux v7.4. How to choose and operate these plugins is in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

## How to read a data path

### Four questions

Every pod network answers these four questions. If you can answer them for your cluster, you can predict every table on the node. The scheme is mine.

| Question | Possible answers |
|---|---|
| How does the packet leave the pod? | A veth pair (a virtual cable with one end in the pod), or a netkit pair |
| How does the node find a *local* pod? | A bridge's MAC table, one host route per pod, or an eBPF map |
| How does the node find a *remote* pod? | A route per node, a BGP route, a tunnel, the cloud's route table, or an eBPF map |
| Who rewrites addresses, and for which destinations? | iptables or nftables rules with conntrack, or eBPF with its own maps |

### The example network

All traces use the same addresses. The names of host interfaces are shortened.

| Item | Address |
|---|---|
| Cluster CIDR (the range for all pods) | `10.244.0.0/16` |
| `node-1`, interface `eth0` | `192.0.2.11`, pod range `10.244.1.0/24` |
| `node-2`, interface `eth0` | `192.0.2.12`, pod range `10.244.2.0/24` |
| `node-3`, interface `eth0`, in another subnet | `198.51.100.13`, pod range `10.244.3.0/24` |
| Pod A and pod B on `node-1` | `10.244.1.5`, `10.244.1.6` |
| Pod C on `node-2` | `10.244.2.7` |
| A server outside the cluster | `203.0.113.80` |

### The kernel objects

| Object | What it answers | How to list it |
|---|---|---|
| veth pair | Carries a frame between two Linux network namespaces | `ip -d link show type veth` |
| Bridge and FDB | "Behind which port is this MAC address?" The FDB is the forwarding database. | `bridge fdb show br cni0` |
| Route | "Which interface and next hop for this IP address?" | `ip route get <address>` |
| Neighbour entry | "Which MAC address belongs to this next hop?" (ARP for IPv4, NDP for IPv6) | `ip neigh show` |
| Tunnel device | Adds and removes outer headers | `ip -d link show flannel.1` |
| Tunnel FDB entry | "Behind which *node* is this MAC address?" | `bridge fdb show dev flannel.1` |
| conntrack entry | "Which connection is this, and how were its addresses changed?" | `conntrack -L` |
| eBPF program and map | Any of the above, answered by code | `bpftool net`, or the plugin's own tool |

Two facts about the kernel are needed throughout. The background is in [[18 - The Linux Packet Path]] and [[44 - Container and Cloud Networking]].

- **A packet arriving from a veth is received, not sent, by the host.** For the host, a pod is a machine on a cable. The packet passes the host's `PREROUTING`, routing, `FORWARD` and `POSTROUTING` stages like any routed packet.
- **State does not cross the cable.** When a packet changes namespace, the kernel drops its cached route, its conntrack reference and its mark (`skb_scrub_packet()` in `net/core/skbuff.c`). The host starts afresh.

The host must be allowed to forward: `net.ipv4.ip_forward = 1`. Both reference plugins that give out a gateway enable it themselves. It is easily switched off again by a hardening script, and then local traffic over a bridge may still work while everything routed stops.

## Same node, bridged

This is the CNI `bridge` plugin. Flannel uses it by default for the part inside the node.

### What the plugin builds

For each pod, the plugin does the following (`plugins/main/bridge/bridge.go`):

1. Creates the bridge if it is missing. The default name is `cni0`.
2. Creates a veth pair, with `eth0` in the pod and the other end on the host.
3. Makes the host end a port of the bridge.
4. Gives `eth0` the address from the IPAM (IP address management) plugin, for example `10.244.1.5/24`.
5. With `isGateway`, puts the first address of the range, `10.244.1.1/24`, on the bridge and enables forwarding. With `isDefaultGateway`, also adds a default route in the pod.
6. Fixes the bridge's MAC address. Without this, a bridge takes the lowest MAC among its ports, and the pods' neighbour entries for the gateway would become wrong as pods come and go.

The bridge now has two roles. It is a switch for the pods, and it is a network interface of the host, with an address of its own.

```mermaid
flowchart LR
  subgraph PA["Pod A"]
    A["eth0 10.244.1.5/24"]
  end
  subgraph PB["Pod B"]
    B["eth0 10.244.1.6/24"]
  end
  subgraph H["node-1"]
    VA["veth-a"] --- BR["cni0 10.244.1.1/24"]
    VB["veth-b"] --- BR
    BR --- R["Host routing"]
    R --- E["eth0 192.0.2.11"]
  end
  A --- VA
  B --- VB
```

### Pod A to pod B

| # | Where | What happens | Table used |
|---|---|---|---|
| 1 | Pod A | `10.244.1.6` lies in `10.244.1.0/24`, so it is on the same link. No gateway is needed. | Pod's routes |
| 2 | Pod A | Asks by ARP for the MAC address of `10.244.1.6`. The bridge floods the request to all ports. Pod B answers. | Pod's neighbour table |
| 3 | veth | The frame appears on `veth-a` on the host. | |
| 4 | `cni0` | The bridge learns "MAC of A is behind `veth-a`" and looks up the MAC of B. | Bridge FDB |
| 5 | `cni0` | Sends the frame out of `veth-b`. | |
| 6 | Pod B | Receives a packet from `10.244.1.5` with its TTL (time to live, the hop counter) unchanged. | |

The host never made a routing decision. The packet was switched, as it would be by a hardware switch ([[04 - Switching, VLANs and Loop Prevention]]). Learned FDB entries age out after 300 seconds by default, and the next frame to an unknown MAC address is flooded again.

### Bridged packets are invisible to iptables

Netfilter's IP hooks sit in the routing stack. A switched frame does not enter it, so iptables rules and conntrack on the host do not see traffic between pod A and pod B. That is harmless for direct traffic. It breaks Services.

Suppose pod A connects to a Service address, `10.96.0.20`, and `kube-proxy` chooses pod B, which is on the same node:

1. The Service address is not in `10.244.1.0/24`, so pod A sends the packet to its gateway, the bridge's own address. It enters the host's IP stack.
2. The host rewrites the destination to `10.244.1.6`, and conntrack remembers the change. The packet goes out through `cni0` to pod B.
3. Pod B sees the source `10.244.1.5`. That is in its own subnet, so it answers **directly**, through the bridge.
4. The reply does not pass conntrack, so its source stays `10.244.1.6`. Pod A is waiting for a reply from `10.96.0.20`. It does not know this packet, and the connection fails.

The usual repair is the kernel module `br_netfilter` with the setting `net.bridge.bridge-nf-call-iptables = 1`. It passes bridged IP packets to the iptables hooks *as if* they were routed, so the reply in step 4 meets conntrack and is translated back. Flannel's documentation requires it when pods are on a bridge and kube-proxy runs in `iptables` or `ipvs` mode, and Flannel logs a warning that begins with `br_netfilter check failed` when it is missing. The same documentation notes that kubeadm no longer checks this since Kubernetes 1.30.

> [!warning] br_netfilter is on its way out
> The kernel documentation calls bridge netfilter a legacy feature that is scheduled for removal and not available in user namespaces. Flannel's documentation adds that some distributions, such as RHEL 10, no longer ship it. For new nodes, prefer a design in which every pod packet is routed.

> [!question] Verify against current documentation
> Flannel's documentation offers kube-proxy's `nftables` mode as one of two ways to live without `br_netfilter`. The kernel's bridge documentation says that nftables rules in the `ip`, `ip6` and `inet` families do not see bridged traffic either, and the v1.38.0 nftables proxier uses the `ip` and `ip6` families. I found nothing in it that would bring the direct reply back to conntrack. [[05 - kube-proxy and the Service Data Plane]] comes to the same result from the proxier's source: `nftables` mode does not remove the need for `br_netfilter` on a bridge. Test the same-node Service case before you rely on this. The other way, `ptp`, follows from the routing itself and is explained next.

## Same node, routed

Here there is no shared switch. Each pod is alone on its cable, and the host has one route for each pod. The CNI `ptp` plugin, Calico and the Amazon VPC CNI plugin work this way.

### What is in the tables

On `node-1`, with Calico:

```text
10.244.1.5 dev cali-a scope link
10.244.1.6 dev cali-b scope link
```

Inside pod A, whose address is `10.244.1.5/32`:

```text
default via 169.254.1.1 dev eth0
169.254.1.1 dev eth0 scope link
```

A `/32` address means "nobody else is on my link". So even traffic to pod B, on the same node, goes to the gateway and therefore through the host's routing.

The gateway `169.254.1.1` belongs to no interface. It does not have to. A next hop is only used to find a MAC address, and any answer that delivers the frame to the host will do. The three plugins supply that answer in different ways:

| Plugin | Gateway seen by the pod | How the pod learns the MAC address |
|---|---|---|
| `ptp` | A real address, by default the first one of the node's range. It is placed as a `/32` on *every* host-side veth. | Normal ARP |
| Calico (IPv4) | `169.254.1.1` | Proxy ARP: the plugin sets `proxy_arp = 1` on the host end, which then answers with its own MAC address |
| Calico (IPv6) | The link-local address of the host end | Normal neighbour discovery |
| Amazon VPC CNI | `169.254.1.1`, or `fe80::1` for IPv6 | A permanent neighbour entry that the plugin writes into the pod |

Calico's source gives the reason for proxy ARP: the address does not have to be assigned to each host-side interface, "which is one fewer thing to maintain and one fewer thing we may clash over" (`cni-plugin/pkg/dataplane/linux/dataplane_linux.go`). Calico also sets the ARP answer delay, `proxy_delay`, to 0. [[05 - ARP and Neighbor Discovery]] explains proxy ARP in general.

> [!tip] Proxy ARP needs a route
> The kernel answers a proxied ARP request only if forwarding is on for that interface and it has a route to the requested address through a *different* interface (`net/ipv4/arp.c`). For `169.254.1.1` that is normally the default route. On a node without a default route, Calico pods can lose their gateway. This is derived from the code. The fix is any route that covers the address.

### Pod A to pod B

| # | Where | What happens |
|---|---|---|
| 1 | Pod A | Default route, next hop `169.254.1.1`, frame to the MAC address of `cali-a`. |
| 2 | `node-1` | The packet arrives on `cali-a`. `PREROUTING` runs: conntrack, and Service translation if the destination was a Service. |
| 3 | `node-1` | Route lookup: `10.244.1.6 dev cali-b`. |
| 4 | `node-1` | `ip_forward()` lowers the TTL by 1, then `FORWARD` runs. Policy rules for both pods sit here. |
| 5 | `node-1` | `POSTROUTING` runs. The packet leaves through `cali-b`. |
| 6 | Pod B | Receives it with a TTL of 63, if pod A started with the Linux default of 64. |

Pod B's reply takes the same way back, because pod B is alone on its link too. Conntrack sees both directions. This is why the routed design has no `br_netfilter` problem.

`ptp` gets the same effect with a different trick. The pod's address keeps its `/24` mask, but the plugin deletes the automatic "directly connected" route and replaces it with a route to the subnet *via the gateway* (`plugins/main/ptp/ptp.go`).

### Bridge and routed compared

| | Bridged | Routed |
|---|---|---|
| Lookup for a local pod | MAC address in the FDB | IP address in the routing table |
| Broadcasts and ARP between pods | Reach all pods on the node | None. A pod cannot even address another pod's MAC. |
| Host rules see same-node traffic | Only with `br_netfilter` | Always |
| A pod can pretend to be another pod by ARP | Possible, since they share a link | Not at layer 2. A false source IP must still be filtered. |
| Entries per node | One address for the whole range | One route per pod |
| TTL between two local pods | Unchanged | Lower by 1 |

## Between nodes with plain routes

If the network can deliver a packet addressed to a pod, no wrapping is needed. The packet on the wire carries the real pod addresses. What differs is who holds the route.

### Static routes, node to node

Flannel's `host-gw` backend writes one route for each other node (`pkg/backend/hostgw/hostgw.go`). Cilium does the same with `auto-direct-node-routes`. On `node-1`:

```text
10.244.1.0/24 dev cni0 scope link src 10.244.1.1
10.244.2.0/24 via 192.0.2.12 dev eth0
```

Pod A to pod C:

| # | Where | What happens | Source and destination IP | Destination MAC |
|---|---|---|---|---|
| 1 | Pod A | `10.244.2.7` is not local, so the frame goes to the gateway. | A to C | `cni0` |
| 2 | `node-1` | Matches `10.244.2.0/24 via 192.0.2.12`. TTL becomes 63. | A to C | |
| 3 | `node-1` | Asks by ARP for `192.0.2.12` on `eth0`. | A to C | `node-2` |
| 4 | Switch | Forwards by MAC address. It never looks at the pod addresses. | A to C | `node-2` |
| 5 | `node-2` | Matches its own `10.244.2.0/24 dev cni0`. TTL becomes 62. | A to C | |
| 6 | `node-2` | The bridge finds the port of pod C. | A to C | Pod C |

The important line is step 4. The switch only sees two nodes talking. This is why `host-gw` needs all nodes on the same layer 2 network. To `node-3`, in another subnet, the next hop would have to be a router, and that router has no idea where `10.244.3.0/24` is. It would drop the packet or send it to its own default route.

The plugins treat this case differently. Flannel's documentation simply lists direct layer 2 connectivity as a requirement of `host-gw`. Cilium refuses to install a direct route when the way to the node leads through a gateway. It reports an error that contains `must be directly reachable`, unless `direct-routing-skip-unreachable` tells it to skip such nodes.

### Routes spread by BGP

BGP (Border Gateway Protocol) is the protocol with which routers tell each other which addresses they can reach ([[14 - BGP and How the Internet Is Wired]]). If each node speaks it, the *network* can learn where the pods are, and the nodes no longer need to share a link.

With Calico the pieces fit together like this:

1. Calico's IPAM gives each node small address blocks, by default `/26` for IPv4. Say `node-2` has `10.244.2.0/26`.
2. The BGP daemon BIRD on `node-2` announces the block: "for `10.244.2.0/26`, send to me". It announces the block and not each pod, so the number of routes follows the number of blocks. One exception is an address that a node has *borrowed* from another node's block. It is announced separately and wins, because the longest matching prefix wins ([[12 - IP Forwarding and Route Lookup]]).
3. The peers learn the route. Peers are either all other nodes (a full mesh) or the routers next to the nodes, or route reflectors.
4. BIRD on `node-1` writes the result into the kernel. The table then looks like the `host-gw` case:

```text
10.244.2.0/26 via 192.0.2.12 dev eth0 proto bird
```

On the packet's level nothing is new. What is new is that a router can take part. If the rack's router is a peer, it also has `10.244.3.0/26 via 198.51.100.13`. Then a node needs no route for each block. It can send a packet for `10.244.3.9` to its default gateway, and the router knows the rest.

> [!warning] A mesh between nodes does not teach the routers
> If only the nodes speak BGP to each other, `node-1` learns that `10.244.3.0/26` is behind `198.51.100.13`. But the packet must cross the router between the two subnets, and the router was never told. Across subnets you need one of two things: peering with the routers, or encapsulation for that traffic only (`CrossSubnet`, below).

**Why there is a blackhole route.** Calico also installs `blackhole 10.244.2.0/26` on `node-2` itself. Every running pod has a more specific `/32` route, so the blackhole only catches addresses in the block that no pod uses. Without it, such a packet would follow the default route back to the router, which would send it to `node-2` again, until the TTL ran out. The blackhole ends that loop. The explanation is mine. The route is in `bird_aggr.cfg.template` and `route_mgr.go`.

**When BIRD restarts.** The configuration uses `persist` ("Don't remove routes on bird shutdown") and BGP graceful restart. Packets therefore keep flowing on the old routes while the daemon is away. This is a general property of these designs: the daemon *programs* the data path, but it is not *in* it.

### The cloud's route table

A cloud network is not a switch. It delivers packets according to its own tables, and it only delivers to addresses that it knows. There are two ways to make it know pods.

**Routes in the cloud's table, one for each node.** The route controller of the cloud-controller-manager reads `spec.podCIDRs` of each Node and creates a cloud route "this range is behind this machine". The kube-controller-manager reference lists `--configure-cloud-routes` as true and a reconciliation period of 10 s by default. Until the route exists, the controller sets the node condition `NetworkUnavailable` to true with the reason `NoRouteCreated`. Afterwards it sets it to false, with `RouteCreated`. In v1.38 a mode that reacts to node changes instead of polling exists behind `CloudControllerManagerWatchBasedRoutesReconciliation` (beta, off by default). See [[04 - The Built-in Controllers and the Cloud Controller Manager]].

Such clouds usually check that a machine only sends packets from its own address. AWS calls this the source/destination check, and it must be disabled on an instance that forwards for others (AWS documentation, read 2026-12-28).

**Pod addresses that belong to the machine.** This is called *VPC-native*. Pod addresses are real addresses of the virtual network, so no route per node is needed.

- On **Google Cloud**, each node gets an alias IP range, by default a `/24`, and pod addresses are "natively routable within the VPC network" (GKE documentation, read 2026-12-28).
- On **AWS**, the VPC CNI plugin attaches further network interfaces, called ENIs (elastic network interfaces), to the instance, and gives their secondary addresses to pods.

The AWS case has a twist. A node now has several uplinks, and the VPC expects a packet to leave through the interface that owns its source address. An ordinary routing table looks only at the destination. So the plugin adds *policy routing* rules, which can select a table by source:

```text
512:   from all to 10.0.97.30 lookup main
1024:  from all fwmark 0x80/0x80 lookup main
1536:  from 10.0.97.30 lookup 2
```

Read it as follows. Traffic *to* the pod uses the main table, which has the pod's `/32` route. Traffic *from* the pod uses table 2, whose only purpose is a default route through the pod's own ENI. The marked traffic in the middle must use the primary ENI, because its source address will be rewritten to the primary address. The mark is set early for a reason: source translation happens *after* routing, so the routing decision must already be right before the address changes (`pkg/networkutils/network.go`).

Pods whose address belongs to the primary ENI do not need the last rule. [[01 - EKS - What Differs]] covers limits and configuration.

## Between nodes with encapsulation

An overlay asks only one thing of the network: that nodes reach each other. The node wraps the pod's packet in a second packet from node to node. The formats are explained in [[16 - Tunnels and Overlays]]. Here is what Kubernetes plugins build with them.

### VXLAN with Flannel, entry by entry

VXLAN carries Ethernet frames in UDP. As a protocol it can learn where a MAC address lives by flooding. Flannel does not use that. Its daemon `flanneld` watches the other nodes and writes every entry in advance, because it already knows the answer.

Each node has a device `flannel.1` (the number is the VXLAN network identifier, VNI) with the first address of its range as a `/32`: `10.244.1.0` on `node-1`, `10.244.2.0` on `node-2`. For each remote node, `flanneld` writes **one route, one neighbour entry and one FDB entry** (`pkg/backend/vxlan/`). On `node-1`, for `node-2`:

```text
ip route:    10.244.2.0/24 via 10.244.2.0 dev flannel.1 onlink
ip neigh:    10.244.2.0 dev flannel.1 lladdr 5e:00:00:00:00:02 PERMANENT
bridge fdb:  5e:00:00:00:00:02 dev flannel.1 dst 192.0.2.12 self permanent
```

Each entry answers one question, and the answer is the key for the next one:

```mermaid
flowchart LR
  A["Destination 10.244.2.7"] -- "route" --> B["Next hop 10.244.2.0 on flannel.1"]
  B -- "neighbour entry" --> C["MAC of flannel.1 on node-2"]
  C -- "tunnel FDB entry" --> D["Outer destination 192.0.2.12"]
```

`onlink` tells the kernel to accept a next hop that is not in any local subnet. The MAC address is that of the *remote tunnel device*. When Flannel uses the Kubernetes API as its store, every node publishes its own in an annotation on its Node object, and that is how the others know it.

Pod A to pod C:

| # | Where | What happens |
|---|---|---|
| 1 | Pod A | Sends to its gateway `10.244.1.1`. |
| 2 | `node-1` | Conntrack, then the route through `flannel.1`. TTL becomes 63. |
| 3 | `node-1` | The neighbour entry supplies the inner destination MAC. |
| 4 | `flannel.1` | The FDB entry supplies `192.0.2.12`. The kernel adds the VXLAN, UDP and outer IP headers. The UDP source port is a hash of the inner flow. |
| 5 | `node-1` | The outer packet is a *new* packet, sent by the host itself. It is routed again and leaves through `eth0`. |
| 6 | Network | Sees UDP from `192.0.2.11` to `192.0.2.12`, port 8472. |
| 7 | `node-2` | The packet is for the node's own address. The UDP port leads to the VXLAN device, which removes the outer headers. |
| 8 | `flannel.1` | The inner packet appears as received on `flannel.1`. The inner MAC address is the device's own, so it goes up to routing. |
| 9 | `node-2` | Route `10.244.2.0/24 dev cni0`. TTL becomes 62. The bridge delivers it to pod C. |

A frame on the wire, from outside to inside:

| Outer Ethernet | Outer IPv4 | UDP | VXLAN | Inner Ethernet | Inner IPv4 | Payload |
|---|---|---|---|---|---|---|
| 14 bytes, node MACs | 20, node to node | 8, port 8472 | 8, VNI 1 | 14, tunnel device MACs | 20, A to C | TCP and data |

**Why write the entries in advance?** The comment at the top of Flannel's `vxlan.go` tells the history. The first version let the kernel ask the daemon each time it missed an entry. If the daemon was down, new connections failed. With permanent entries, a crash or restart of `flanneld` does not interrupt traffic. The price is one route, one neighbour and one FDB entry for *every* remote node on *every* node, used or not.

**What removes them.** Entries for a node disappear when the daemon sees that the node is gone. If the node is deleted while `flanneld` is not running, its route stays. Flannel v0.29.0 therefore cleans up stale routes at startup, but only when it could read the complete list of nodes.

### Encapsulate only where it is needed

The two methods can be mixed. Between nodes of one subnet the packet is sent as it is, and only across a router is it wrapped.

| Plugin | Setting |
|---|---|
| Flannel | `DirectRouting: true` for the backends `vxlan` and `ipip`. The default is false. |
| Calico | `vxlanMode: CrossSubnet` or `ipipMode: CrossSubnet` on the IP pool |

Flannel decides with a simple test: it asks the kernel for the route to the other node, and if the answer has no gateway, the node is directly reachable. A side effect is worth knowing. The pod MTU must still fit the *wrapped* case, because a pod does not know which way its packet will take. The mode saves work on each packet, but it does not give the bytes back.

### IP-in-IP

IP-in-IP puts one IPv4 header in front of the packet and nothing else. There is no inner Ethernet header, so no neighbour or FDB entries are needed. The next hop of the route *is* the outer destination. With Calico:

```text
10.244.2.0/26 via 192.0.2.12 dev tunl0 onlink
```

One device, `tunl0`, serves all nodes. This is the smallest overhead of all, 20 bytes, and it has three limits:

- It carries only IPv4.
- It is IP protocol 4, not UDP or TCP. Firewalls must allow that protocol, and some clouds do not. Calico's documentation names Azure as a place where VXLAN works and IP-in-IP does not.
- It has no ports. Every connection between two nodes looks like the same flow to a router that spreads load by ports. The worked examples show what this can cost.

In Calico v3.33 the routes for IP-in-IP pools are programmed by Calico's own agent, Felix, by default (`programClusterRoutes: EnabledIPIPOnly`). BIRD programs those of pools without encapsulation. Leaving IP-in-IP routes to BIRD is deprecated and is to be removed in v3.35. VXLAN routes always come from Felix.

### Geneve and WireGuard

**Geneve** works like VXLAN on the wire, with the same basic size and UDP port 6081. The difference is optional extra fields. Cilium offers it as an alternative to VXLAN, and can use an option of 12 bytes to carry load-balancer information, which then has to be added to the overhead.

**WireGuard** encrypts as well as wraps. The device chooses the peer by the *inner destination address*. Each peer has a list of allowed ranges, and that list replaces the FDB. The use for encryption is in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

### What an overlay costs

| Cost | Detail |
|---|---|
| Bytes | 20 to 95 per packet, see the MTU section |
| Lookups | Two complete routing passes on each side, one for the inner and one for the outer packet |
| Conntrack | The outer UDP packets can fill the table too. VXLAN uses a different source port in each direction, so the two halves never match and stay "unreplied". Calico and Cilium install `NOTRACK` rules for the tunnel port. I found none in Flannel's source. |
| Offload | A network card must understand the outer header to split and checksum the inner packet. If it cannot, the CPU does it ([[18 - The Linux Packet Path]]). |
| Visibility | The network sees only nodes. Flow logs and firewalls between nodes cannot tell pods apart. |

> [!warning] A plain overlay does not authenticate anything
> Flannel's documentation says it directly: any host that can send packets to a node's backend port can inject packets into the overlay, with a false pod source address. Allow the tunnel port only from other nodes, for IPv4 *and* IPv6. Note that the port differs: 8472 for Flannel on Linux and for Cilium's VXLAN, 4789 for Calico, 6081 for Geneve.

## eBPF data paths

eBPF lets a program run at fixed points in the kernel, after a verifier has checked it ([[20 - Kernel Bypass and Programmable Data Planes]]). A program can read a packet, look something up in a map, rewrite the packet and send it to another interface. That is enough to replace the bridge, the FDB, parts of the routing, and conntrack. Cilium is the example here. Calico has an eBPF mode too.

### Where the programs sit

| Program (Cilium v1.20.6) | Attached to | Sees |
|---|---|---|
| `cil_from_container` | Host end of the pod's veth, tc ingress | Everything the pod sends |
| `cil_to_container` | Host end of the pod's veth, tc egress, in some modes | Packets that the stack delivers to the pod |
| `cil_from_netdev`, `cil_to_netdev` | `eth0` | Everything that enters and leaves the node |
| `cil_from_overlay`, `cil_to_overlay` | `cilium_vxlan` or `cilium_geneve` | Tunnel traffic |
| `cil_sock4_connect` and related | A cgroup, at the system calls `connect()`, `sendmsg()`, `recvmsg()` | No packets, only sockets |

"tc" is the traffic control layer, the first and last stop for a packet at an interface. A packet leaving the pod is *arriving* at the host end, so it meets the tc *ingress* program. The maps hold what other designs keep in kernel tables: local pods with their interface and MAC address, the owner node of each remote address (the *ipcache*), connections, Services and policy.

### Pod to pod on one node

1. Pod A sends to its gateway, an address of the node. The eBPF program itself answers the ARP request with the MAC address of the host end (`tail_handle_arp` in `bpf_lxc.c`).
2. `cil_from_container` looks up the connection and the policy for pod A's egress.
3. It finds `10.244.1.6` in the map of local endpoints. It rewrites both MAC addresses and lowers the TTL.
4. It jumps to pod B's policy program for the ingress check.
5. It redirects the packet to pod B's interface.

The bridge, the host's routing table and the iptables chains took no part.

### Pod to pod between nodes, through a tunnel

This is Cilium's default when nothing is configured. The tunnel is VXLAN on UDP port 8472.

```mermaid
sequenceDiagram
  participant A as Pod A
  participant L as cil_from_container on node-1
  participant T as cilium_vxlan on node-1
  participant O as cil_from_overlay on node-2
  participant C as Pod C
  A->>L: "packet to 10.244.2.7"
  Note over L: "policy, ipcache lookup: node 192.0.2.12"
  L->>T: "set tunnel key, redirect"
  T->>O: "UDP 8472, VNI field = identity of pod A"
  Note over O: "endpoint lookup, ingress policy of pod C"
  O->>C: "redirect"
```

Two differences from Flannel stand out:

- **There is one tunnel device with no per-node entries.** The program looks up the remote node in a map and hands it to the device with each packet, as a *tunnel key*. There are no neighbour or FDB entries to inspect. `bridge fdb` shows nothing useful here.
- **The VNI is not a network number.** Cilium puts the sender's *security identity* there. The receiver can apply policy without looking up the source address.

By default, the way through `cilium_vxlan` skips the host's routing for the inner packet. The outer packet is an ordinary UDP packet of the node, and passes the host stack as before.

### Native routing, and two kinds of host routing

With `routing-mode: native` there is no tunnel. The network must be able to deliver pod addresses, exactly as in the routed section above. One more choice then decides how much of the host stack the packet meets. The names are confusing, so here they are side by side:

| Name | Question it answers |
|---|---|
| Native *routing* | How does a packet get to another **node**? Without encapsulation. |
| eBPF *host* routing | How does a packet get **through the host**? With eBPF redirects, not through the upper stack. |

**Legacy host routing.** The program returns "continue", and the packet goes through the host's normal routing and all iptables hooks. This is slower, and it is compatible with everything installed there.

**eBPF host routing.** The program asks the kernel's routing table itself, through a helper, and redirects:

- Leaving the node, `bpf_redirect_neigh()` sends the packet to `eth0` and lets the kernel fill in the MAC addresses.
- Entering a pod, `bpf_redirect_peer()` moves the packet from the ingress of `eth0` straight to the *inner* end of the pod's veth. The kernel documentation of the helper says that the change of namespace happens "without going through the CPU's backlog queue". An ordinary veth crossing puts the packet in that queue and handles it in a second round.

Cilium's chart does not disable this mode, but it only takes effect when Cilium also does two jobs that otherwise need netfilter: the Service translation (`kubeProxyReplacement=true`) and the masquerade (`bpf.masquerade=true`). Neither is on by default in the chart. If one is missing, the agent falls back and logs `Falling back to legacy host routing`. The logic is sound: a packet that skips netfilter also skips kube-proxy's rules and the iptables masquerade.

> [!warning] Skipping netfilter skips *your* rules too
> Cilium's documentation states that with eBPF host routing, packets no longer hit the netfilter tables in the host namespace, so features that depend on them stop working. Node firewalls, logging rules and third-party agents built on iptables can silently lose sight of pod traffic. Take an inventory before you switch.

**netkit** replaces the veth pair with a device made for this purpose. The eBPF program runs as part of the device's transmit function, still while the packet leaves the pod (`drivers/net/netkit.c`). It needs kernel 6.8, and Cilium v1.20 marks it as beta, with `veth` as the default.

### At the socket, before there is a packet

For a Service, the earliest useful moment is the `connect()` call. The program `cil_sock4_connect` replaces the Service address by a pod address in the socket. From then on, the pod's own TCP stack sends to pod C. No packet ever carries the Service address, and no packet needs translation.

The limits follow from the place. It only works for sockets of the host's kernel. Cilium's documentation lists KubeVirt, Kata Containers and gVisor as cases where it is ineffective, and an Istio sidecar as software that needs to see the original address. `socketLB.hostNamespaceOnly=true` turns it off inside pods. The rest of the Service topic is in [[05 - kube-proxy and the Service Data Plane]].

## MTU and overhead

The MTU (maximum transmission unit) is the largest IP packet that an interface sends. The rule is one line:

```text
pod MTU = smallest MTU on any path between nodes - bytes added inside that MTU
```

The outer Ethernet header is not counted, since an MTU never includes it. The *inner* Ethernet header is counted, because it travels as payload.

### The arithmetic

| Mode | Added bytes | Pod MTU on 1500 | Pod MTU on 9001 |
|---|---|---|---|
| Routed, BGP, VPC-native | 0 | 1500 | 9001 |
| IP-in-IP | 20 (IPv4) | 1480 | 8981 |
| VXLAN or Geneve without options, IPv4 between nodes | 20 + 8 + 8 + 14 = 50 | 1450 | 8951 |
| VXLAN or Geneve without options, IPv6 between nodes | 40 + 8 + 8 + 14 = 70 | 1430 | 8931 |
| WireGuard, IPv4 between nodes | 20 + 8 + 32 = 60 | 1440 | 8941 |
| WireGuard, IPv6 between nodes | 40 + 8 + 32 = 80 | 1420 | 8921 |

The table gives the exact sizes. The plugins do not all use them. For WireGuard, Calico subtracts 60 or 80, Flannel always 80, and Cilium 95, which also covers the largest possible padding. Do not copy a number from one plugin to another.

### Where the plugin puts the value

| Plugin | How it finds the MTU | Where it applies it |
|---|---|---|
| CNI `bridge`, `ptp` | Only from the option `mtu`. They do not look at the network. | The veth pair, and the bridge |
| Flannel | MTU of the chosen node interface minus the overhead | `/run/flannel/subnet.env`, from where the CNI plugin passes it to `bridge` |
| Calico | Detects the node's MTU, then takes the smallest value of all *enabled* encapsulations | The pod interface and the tunnel device |
| Cilium | Detects the node's MTU | The pod's `eth0` keeps the **full** MTU. The reduced value is on the pod's default **route**. |

The last line surprises people. With Cilium in tunnel mode, `ip link` in a pod shows 1500, and that is correct. `ip route` shows `mtu 1450`.

It also matters for safety. The eBPF redirect into the tunnel skips `ip_forward()`, which is the function that would tell a sender "too big". The route in the pod prevents the large packet from being created at all.

All of these are set when the pod's interface is created. A changed MTU reaches a pod only when the pod is replaced. During such a rollout, old and new pods coexist. This is safe when you *lower* the MTU of pods, and unsafe when you raise the pods before the network.

> [!example] Flannel with IPv6 between nodes (derived from code)
> Flannel v0.29.0 subtracts 50 in every case, but the kernel limits a new VXLAN device to the node's MTU minus 70 when the outer header is IPv6. On a 1500-byte network, pods would get 1450 and the device `flannel-v6.1` 1430. Large packets then rely on ICMPv6 "packet too big" messages from the node. The backend option `MTU: 1480` makes both values 1430. Compare the two with `ip link` before you change anything.

### When the value is wrong

Two mistakes look similar in the configuration and behave very differently.

**The pod MTU is larger than the tunnel device's MTU.** Pod 1500, `flannel.1` 1450. The node itself notices, in `ip_forward()`: the packet is larger than the outgoing interface. It drops the packet and sends an ICMP "fragmentation needed" message with the value 1450 to the pod. TCP adapts within one round trip. This costs a little for each new destination, and it fails only if something blocks ICMP between the node and its own pod.

**The tunnel device's MTU is larger than the real network allows.** The node believes in 1500, but a link in between carries 1400. The inner packet of 1450 fits the device, so nobody on the node objects. The outer packet of 1500 is then too large in the *middle* of the network. A router there answers to the outer source address, which is the node. The pod is not told. What follows depends on the tunnel:

| Tunnel | Outer "don't fragment" bit | Result |
|---|---|---|
| VXLAN device with default settings | Not set | IPv4 routers may split the outer packet. It works, slowly, if nobody drops fragments. If fragments are dropped, large packets vanish. |
| IP-in-IP | Copied from the inner packet | The router's message updates the node's idea of the path. The node then sends an ICMP message with the smaller value to the pod for later packets. |
| WireGuard | Set (as Calico's documentation notes) | Large packets are dropped |

The first two rows are derived from `vxlan_core.c` and `ip_tunnel.c`. The visible effect is the classic one: connections open, small answers work, large ones hang. Calico's documentation gives a real example: on AKS the interface says 1500, while the network below carries 1400.

A safety net exists in TCP: it can detect such a black hole and try smaller segments (`net.ipv4.tcp_mtu_probing`). Cilium's chart enables that in pods by default, in the mode `blackhole`. It is slow to react and does not help UDP. [[11 - ICMP, Path MTU and Fragmentation]] has the details.

## Leaving the cluster: masquerade

### Why it is needed

Pod addresses are usually private, and the world outside has no route back to them. So a node replaces the pod's source address by its own on the way out. Linux calls this *masquerade*: source NAT to whatever address the outgoing interface has. Conntrack keeps the original, so that the reply can be translated back ([[15 - NAT, Firewalls and Middleboxes]]).

Pod A to `203.0.113.80`:

| # | Where | Source | Destination |
|---|---|---|---|
| 1 | Pod A sends | `10.244.1.5:41000` | `203.0.113.80:443` |
| 2 | `node-1`, after routing, `POSTROUTING` | `192.0.2.11:52344` | `203.0.113.80:443` |
| 3 | The server answers | `203.0.113.80:443` | `192.0.2.11:52344` |
| 4 | `node-1`, `PREROUTING`: conntrack finds the entry | `203.0.113.80:443` | `10.244.1.5:41000` |
| 5 | `node-1` routes to the new destination | | Pod A |

The order is important. In step 4 the address is restored *before* routing, so the node can find the pod. And the packet must come back to the same node, because only that node has the entry.

### The rule must know what is inside

The network model forbids NAT between pods. So the rule cannot be "rewrite everything that leaves the node". Each plugin defines "inside" in its own way:

| Plugin | Not masqueraded |
|---|---|
| CNI `bridge`, `ptp` with `ipMasq` | Only the destination range of the pod's own address, for example `10.244.1.0/24`, and multicast |
| Flannel with `--ip-masq` | From a pod to anywhere in the cluster CIDR, and multicast |
| Calico, `natOutgoing: true` on the IP pool | Destinations in *any* Calico IP pool. Optionally also the nodes' addresses (`natOutgoingExclusions`). |
| Cilium | Destinations in `ipv4-native-routing-cidr` (by default the node's own allocation range, in public clouds the detected VPC range). Tunnelled pod traffic is not affected, because it leaves through a Cilium device. In eBPF mode, the addresses of other nodes are also exempt. |
| Amazon VPC CNI | Destinations in the CIDR blocks of the VPC. Everything else gets the primary address of the primary ENI, unless `AWS_VPC_K8S_CNI_EXTERNALSNAT=true`. |
| `ip-masq-agent` | The private ranges `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` and link-local, by default |

> [!warning] ipMasq of the bridge plugin breaks the model on more than one node
> The reference plugin only knows the subnet of its own node. Its rules accept `10.244.1.0/24` unchanged and masquerade the rest, and "the rest" includes the pods of all other nodes (`pkg/ip/ipmasq_iptables_linux.go`). Pod C then sees `node-1` as the client. NetworkPolicy that selects pod A as a source no longer matches. If you build a network from the reference plugins, leave `ipMasq` off and install one rule per node for the whole cluster CIDR. Flannel does exactly this: its CNI plugin sets `ipMasq` to the opposite of the daemon's own setting.

Flannel's chain `FLANNEL-POSTRTG` shows how much thought one rule needs. Simplified, in order:

| # | Match | Action | Purpose |
|---|---|---|---|
| 1 | Mark `0x4000` | Return | kube-proxy will handle this packet. Avoid double NAT. |
| 2 | From this node's pods to the cluster CIDR | Return | Pod to pod keeps its address |
| 3 | From the cluster CIDR to this node's pods | Return | The same, for the receiving node |
| 4 | From outside to this node's pods | Return | Keep the client address when traffic arrives at the node that has the pod |
| 5 | From the cluster CIDR to anything but multicast | Masquerade | Pods to the outside |
| 6 | From outside to the cluster CIDR | Masquerade | Forwarded to a pod on another node, so replies must return through this node |

`MASQUERADE` is used with `--random-fully` where iptables supports it. It chooses ports at random, which makes it less likely that two new connections pick the same one at the same moment.

### Traffic of the node itself

A process on `node-1`, such as the kubelet with its probes, needs a source address that pods can answer. The kernel takes it from the outgoing interface. To a local pod this is `10.244.1.1` on the bridge. To a remote pod it is `10.244.1.0`, the address of `flannel.1`. Flannel's source says that this address exists for exactly this purpose. In a policy or a log, these addresses mean "a node", not "a pod".

If a process on the node connects to a *Service*, the source address is chosen before the destination is rewritten. The packet can then enter the tunnel with the wrong local address. Calico has an extra masquerade rule for packets that leave through a tunnel device with a local address that is not the tunnel's own.

## Hairpin: a pod that calls itself

A pod connects to its own Service, and the load balancer picks the same pod. The packet has to turn around and go back where it came from. This is called *hairpin* traffic, and two separate things can stop it.

**Problem 1: the source address.** After the translation, the packet goes from `10.244.1.5` to `10.244.1.5`. The pod would answer itself internally, and the reply would never pass the translation. So kube-proxy marks this case and masquerades it. In `iptables` mode, a rule matches packets that come from the endpoint's own address. In `nftables` mode, a set called `hairpin-connections` holds these pairs. Cilium's eBPF path uses a special loopback address as the source instead.

**Problem 2: the bridge port.** A switch never sends a frame out of the port it came in on, and neither does a Linux bridge, unless the port has *hairpin mode* (`should_deliver()` in `net/bridge/br_forward.c`).

At first sight problem 2 should not occur, because a packet to a Service goes to the gateway and is routed. The reason is `br_netfilter` again. With it, the destination is rewritten while the frame is still in the *bridge*. The kernel notices that the new destination is behind the same bridge, changes the MAC address, and lets the bridge deliver the frame directly, "we can still bridge the packet" (`br_nf_pre_routing_finish()` in `br_netfilter_hooks.c`). Now the frame's exit port is its entry port, and the bridge drops it.

So the two settings belong together: a bridge with `br_netfilter` needs `hairpinMode: true` in the CNI configuration. The `bridge` plugin leaves it off by default. Flannel's standard manifest turns it on. Routed designs have no port rule to violate, and only need the masquerade.

The setting is made in the CNI configuration. The kubelet's `hairpinMode` option still exists, see the table of differences under Debugging.

## The modes compared

| Mode | Needs from the network | State on each node | Overhead | Breaks when |
|---|---|---|---|---|
| Bridge (one node) | Nothing | FDB, one entry per local pod | None | `br_netfilter` or hairpin mode is missing |
| Static routes | One layer 2 network | One route per node | None | A node moves to another subnet, or the switch filters unknown source addresses |
| BGP | Routers that take part, or one layer 2 network | One route per block, or only a default route | None | A session or a filter is wrong. Traffic then follows the default route. |
| Cloud routes | A route table with room for every node | One route per local pod or one per range | None | The table's limit is reached, or the source check is on |
| VPC-native | Free addresses in the subnet | Routes and rules per pod | None | Addresses or interfaces run out |
| VXLAN, Geneve | UDP between nodes | One set of entries per node, or an eBPF map | 50 or 70 | The port is blocked, or the MTU is wrong |
| IP-in-IP | IP protocol 4 between nodes | One route per block | 20 | The cloud drops the protocol |
| eBPF host routing | Kernel support, and eBPF for Services and masquerade | eBPF maps | As the mode it runs with | Something on the node depends on netfilter |

What all modes share: none of them notices that a pod is dead. A route or FDB entry points at a *node* and stays until the control plane removes it. Taking dead pods out of use is the job of readiness and EndpointSlices ([[04 - Services and EndpointSlices]]).

## Worked examples

> [!info] These examples are illustrative
> They are calculated from the tables above and from the cited source code. Nothing was captured from a cluster.

### Example 1: how much does the overlay take from the wire?

Take full-sized TCP packets on a 1500-byte network. Every Ethernet frame also needs 38 bytes on the wire: 14 header, 4 checksum, 8 preamble and 12 gap. The TCP and IPv4 headers with the timestamp option take 20 + 20 + 12 = 52 bytes.

| Mode | Pod MTU | TCP data per packet | Bytes on the wire | Share of data |
|---|---|---|---|---|
| Routed | 1500 | 1448 | 1538 | 94.1% |
| IP-in-IP | 1480 | 1428 | 1538 | 92.8% |
| VXLAN, IPv4 | 1450 | 1398 | 1538 | 90.9% |
| Routed, 9001 | 9001 | 8949 | 9039 | 99.0% |
| VXLAN, 9001 | 8951 | 8899 | 9039 | 98.5% |

For large transfers the bytes cost 3.2 percentage points, and with jumbo frames almost nothing. Small packets are different. A UDP message of 64 bytes is 92 bytes as an IP packet. It takes 130 bytes on the wire when routed, and 180 with VXLAN: 38% more.

### Example 2: does this MTU work?

A ping with the "don't fragment" flag tests one size. Its payload is the packet size minus 28 (20 IPv4, 8 ICMP).

| Test from pod A to pod C | Payload | Expected with VXLAN on 1500 |
|---|---|---|
| `ping -M do -s 1422 10.244.2.7` | 1422 + 28 = 1450 | Answers |
| `ping -M do -s 1423 10.244.2.7` | 1451 | A local error in the pod, because its own MTU is 1450 |

If the first one gets *no answer and no error*, while `-s 1000` works, the packet was lost after it was wrapped. The wrapped size was 1450 + 50 = 1500. So some link between the nodes carries less than 1500. Lower the payload until answers return. If the largest working payload is 1322, then the pod packet is 1350 and the network's real limit is 1350 + 50 = 1400.

### Example 3: many connections, one flow

Twenty pods on `node-1` send to pods on `node-2`, in AWS. The EC2 documentation (read 2026-12-28) limits a single flow outside a cluster placement group to 5 Gbps. It defines a flow by five values for TCP and UDP (addresses, ports, protocol), and by only three for other protocols, naming GRE and IPsec as examples.

| Mode | What the network counts | Upper limit for all 20 together |
|---|---|---|
| VPC-native | 20 TCP flows | 20 x 5 Gbps, then the instance limit |
| VXLAN | Up to 20 UDP flows, since the source port is a hash of the inner flow | The same, minus hash collisions |
| IP-in-IP | One flow: same addresses, same protocol, no ports | 5 Gbps |

The last line is my inference, since the page does not name IP-in-IP. The same happens in a datacenter that spreads flows over parallel links by hash ([[42 - Datacenter Networks]]).

### Example 4: reading the TTL

A capture inside pod C shows how many times the packet was routed. The sender starts at 64.

| TTL in the receiving pod | Meaning |
|---|---|
| 64 | Same node, switched by a bridge |
| 63 | Routed once: same node with a routed design, or another node with Cilium's tunnel, where only the receiving side lowers it |
| 62 | Routed by both nodes: `host-gw`, BGP within one subnet, or Flannel's VXLAN |
| 61 or less | There was also a router between the nodes, and the packet was not encapsulated |

An overlay hides the routers in between, because they lower the *outer* TTL. The Cilium value is derived from `bpf_lxc.c` and `local_delivery.h`.

### Example 5: a Service on a bridge without br_netfilter

Three replicas run behind a Service. Pod B is on the client's node, two others are on other nodes. kube-proxy chooses at random.

- With probability 2/3 the packet goes to another node. The reply returns through the client's node and its conntrack. It works.
- With probability 1/3 the choice is pod B. The reply goes directly over the bridge, untranslated. The connection fails.

So one connection in three fails, and only from nodes that have a replica. On a cluster with one replica on another node, everything seems fine. A failure rate close to "local replicas divided by all replicas" is the signature of this problem.

## Good practice

- **Use plain routing where the network can carry pod addresses, and an overlay where it cannot.** Rule of thumb: an overlay is the price of not having to coordinate with the network. Test it by asking whether every router between two nodes would know a pod address.
- **Encapsulate only across subnets.** Documented (Calico, "Overlay networking"): `CrossSubnet` is recommended to reduce the overhead. Remember to keep the smaller MTU.
- **Prefer a routed pod interface to a bridge on new nodes.** Rule of thumb: the kernel documentation has `br_netfilter` scheduled for removal, and a routed design does not need it. Test it with a Service whose backend is on the client's node.
- **Measure the real path between nodes before you set the MTU.** Rule of thumb: the interface can claim more than the network carries. Test it with the ping from example 2, between *nodes* first and pods second.
- **Do not lower the MTU by guesswork.** Rule of thumb: a value that is too small hides the cause and costs throughput for ever. Calculate it.
- **Restrict tunnel ports to the nodes.** Documented (Flannel, "Security considerations"): the backends without encryption accept packets from anyone who can reach the port.
- **Allow ICMP between nodes and pods.** Documented (AWS, "Path MTU Discovery", and the general mechanism): path MTU discovery needs these messages.
- **Define the masquerade exceptions deliberately.** Rule of thumb: list every network that must see real pod addresses, and check that it also has a route *back*. Test it by looking at the client address in a server's log.
- **Change the data path node by node, with new nodes.** Documented (Cilium, "Tuning Guide"): many of these settings cannot be changed under running pods.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Pods on one node reach each other, but not pods on other nodes | The tunnel port or IP protocol 4 is blocked, a route is missing, or the cloud's source check is on | Find the last hop that sees the packet, then open the port, repair the route, or disable the check |
| It works within a subnet, but not across | Static routes or a node-only BGP mesh, with a router that does not know the pods | Peer with the router, or use the cross-subnet mode |
| Connections open, large answers hang | The MTU is too large for the real path | Example 2, then correct the MTU and replace the pods |
| A Service fails for some connections, only from nodes with a replica | A bridge without `br_netfilter` | Load the module and set the sysctl, or use a routed pod interface |
| A pod cannot reach itself through its Service | Hairpin mode is off on a bridge | Set `hairpinMode: true` in the CNI configuration, and replace the pods |
| The server logs a node address for traffic from another pod | The masquerade rule does not cover the cluster CIDR | Correct the range. Do not use the reference plugin's `ipMasq` across nodes. |
| Pods cannot reach the internet, nodes can | No masquerade for the pod range, or a cloud that rejects pod source addresses | Enable masquerade |
| Pods cannot reach one internal network | That network has no route back to the pods, or overlaps the pod range | Masquerade for that destination, or add the route. An overlap needs new addresses. |
| Everything routed stops after a security update | `net.ipv4.ip_forward` is 0, or the `FORWARD` policy is `DROP` with no accept rule for pods | Restore the setting. Flannel adds accept rules by default. |
| Replies are dropped on a node with several uplinks | Strict reverse path filtering (`rp_filter = 1`) and an asymmetric route | Use loose mode on that interface, or make the path symmetric |
| New connections fail on a busy node, `nf_conntrack: table full` in the kernel log | Too many entries, possibly also tunnel packets | Raise the limit, and exclude tunnel traffic from tracking |
| A firewall or logging agent on the node no longer sees pod traffic | eBPF host routing skips netfilter | Use the plugin's own policy and observation, or legacy host routing |
| Traffic to the pods of a removed node still leaves for its old address | A stale route or FDB entry | Restart the network agent, and check that the Node object is gone |

## Debugging

### Bisect the path

Send one kind of packet all the time (a ping, or a request per second) and look for it at each interface, from the sender outwards. The first place where it is missing is just after the problem.

```mermaid
flowchart TD
  A{"Seen at the host end of pod A's veth?"} -- "no" --> A1["Pod: route, gateway MAC address, pod policy"]
  A -- "yes" --> B{"Seen on the tunnel device or eth0 of node-1?"}
  B -- "no" --> B1["node-1: forwarding, route, FORWARD rules, policy"]
  B -- "yes" --> C{"Outer packet seen on eth0 of node-2?"}
  C -- "no" --> C1["Network: port, protocol 4, source check, MTU, router"]
  C -- "yes" --> D{"Inner packet seen on the tunnel device of node-2?"}
  D -- "no" --> D1["VNI or port differs, or the source is not allowed"]
  D -- "yes" --> E{"Seen at the host end of pod C's veth?"}
  E -- "no" --> E1["node-2: route, FDB, ingress policy"]
  E -- "yes" --> F["Pod C, or the way back: repeat in reverse"]
```

Then do the same for the reply. A request that arrives and a reply that gets lost look exactly like a lost request from where the client stands.

### Commands on the node

These only read state.

```bash
# What would the kernel do with this packet?
ip route get 10.244.2.7 from 10.244.1.5 iif cni0

# Tunnel device, its MTU, port and VNI
ip -d link show flannel.1

# The three entries for a remote node
ip route show 10.244.2.0/24
ip neigh show dev flannel.1
bridge fdb show dev flannel.1

# Bridge ports, with the hairpin flag
bridge -d link show

# Policy routing
ip rule list
ip route show table all

# Connection tracking for one pod
conntrack -L -s 10.244.1.5

# Outer packets between two nodes
tcpdump -ni eth0 'host 192.0.2.12 and (udp port 8472 or proto 4)'

# Attached eBPF programs
bpftool net
```

`ip route get` with `from` and `iif` is the most useful of these. Without them, the kernel answers for a packet that the *node* sends, and that can take another route than a forwarded one.

### Traps when you look

- **Captures show giant packets.** A capture on a veth or bridge can show TCP packets far above the MTU. They are split later, by the network card. This is not an MTU problem ([[46 - Measuring and Debugging Networks]]).
- **eBPF redirects hide packets.** With `bpf_redirect_peer()`, a packet for a pod does not appear on the host end of its veth. Capture inside the pod, or use the plugin's tool, for example `cilium-dbg monitor --type drop`.
- **Counters in iptables do not move.** With eBPF this can be normal. Look at the maps before you conclude that no traffic arrives.
- **A test from the node is not a test from a pod.** It uses another source address, passes `OUTPUT` and not `FORWARD`, and is often exempt from policy.
- **A test between two pods says nothing if you do not know where they run.** Always note both nodes, with `kubectl get pod -o wide`.

The complete method for clusters is in [[05 - Troubleshooting Cluster Networking]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Hairpin mode of the kubelet | "Debug Services" and the kubelet configuration reference tell you to set the kubelet's `hairpin-mode` to `hairpin-veth` or `promiscuous-bridge`, and to look for the effective mode in the kubelet's log. | The kubelet reads the option, sets its default (`promiscuous-bridge`) and validates it, but no other code uses the value (`pkg/kubelet/apis/config/`, `cmd/kubelet/app/options/options.go`, derived by searching the tree). This fits the page "Network Plugins", which says that managing CNI left the kubelet's scope in 1.24. | Changing it has no effect. Set `hairpinMode` in the configuration of the CNI `bridge` plugin. |

## Checklist

- [ ] I can say how a packet leaves the pod, finds a local pod, finds a remote pod, and where its addresses are rewritten, in *my* cluster.
- [ ] I know whether my pods are on a bridge. If they are, `br_netfilter` is loaded and hairpin mode is on.
- [ ] I have calculated the pod MTU from the measured path between nodes, not from the interface alone.
- [ ] The tunnel port or protocol is open between all nodes, and closed to everyone else.
- [ ] Every network between my nodes either knows the pod addresses or never sees them.
- [ ] Traffic between pods keeps its source address, checked in a server log.
- [ ] I know which destinations see pod addresses and which see node addresses.
- [ ] I know which tools on my nodes depend on iptables, before I enable eBPF host routing.
- [ ] I can test a same-node, a cross-node and a cross-subnet pair of pods separately.

## Try it yourself

These need a throwaway cluster that you can afford to break, with at least two nodes.

1. **Draw your own path.** Goal: answer the four questions from evidence. Look at the routes in a pod, the interfaces and routes on its node, and the entries for one other node. Observe which table leads to the next, and draw the chain up to the outer destination address.
2. **Find the exact MTU.** Goal: connect arithmetic and observation. Send pings of different sizes with "don't fragment", between two nodes and between two pods. Observe the largest size that works in each case, and explain the difference in bytes.
3. **Count the hops.** Goal: use the TTL as a tool. Compare the TTL that arrives for a pod on the same node, on another node, and from the node itself. Observe the values, and derive whether your plugin bridges or routes inside the node.
4. **Follow a source address.** Goal: see where masquerade happens. Run a small server that logs client addresses, once as a pod and once outside the cluster. Observe which address appears for a direct call, for a call through a Service, and for a pod that calls itself through its Service.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Services, Load Balancing, and Networking: `/docs/concepts/services-networking/`
- Cluster Networking: `/docs/concepts/cluster-administration/networking/`
- Network Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`
- Cloud Controller Manager: `/docs/concepts/architecture/cloud-controller/`
- Container Runtimes: `/docs/setup/production-environment/container-runtimes/`
- IP Masquerade Agent User Guide: `/docs/tasks/administer-cluster/ip-masq-agent/`
- Debug Services: `/docs/tasks/debug/debug-application/debug-service/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- kube-controller-manager: `/docs/reference/command-line-tools-reference/kube-controller-manager/`

Kubernetes source, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubelet/apis/config/` and `cmd/kubelet/app/options/options.go` (hairpin option)
- `pkg/proxy/iptables/proxier.go`, `pkg/proxy/nftables/proxier.go`, `pkg/proxy/nftables/supported.go` (masquerade mark, hairpin, table families)
- `staging/src/k8s.io/cloud-provider/controllers/route/route_controller.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

CNI plugins and pod networks:

- The GitHub repository `containernetworking/plugins` at tag v1.10.0: `plugins/main/bridge/bridge.go`, `plugins/main/ptp/ptp.go`, `plugins/ipam/host-local/`, `pkg/ip/ipmasq_iptables_linux.go`
- The GitHub repository `flannel-io/flannel` at tag v0.29.0: `Documentation/backends.md`, `Documentation/troubleshooting.md`, `Documentation/kube-flannel.yml`, `pkg/backend/`, `pkg/trafficmngr/iptables/iptables.go`, `pkg/ip/iface.go`
- The GitHub repository `flannel-io/cni-plugin` at tag v1.10.0-flannel1: `flannel_linux.go`
- The GitHub repository `projectcalico/calico` at tag v3.33.1: `cni-plugin/pkg/dataplane/linux/dataplane_linux.go`, `felix/dataplane/linux/` (`vxlan_mgr.go`, `ipip_mgr.go`, `noencap_mgr.go`, `route_mgr.go`, `masq_mgr.go`, `int_dataplane.go`), `felix/rules/nat.go`, `felix/rules/static.go`, `felix/config/config_params.go`, `api/pkg/apis/projectcalico/v3/`, `node/filesystem/etc/calico/confd/templates/`
- Calico documentation 3.33, "Configure MTU to maximize network performance" and "Overlay networking" (docs.tigera.io, read 2026-12-28)
- The GitHub repository `cilium/cilium` at tag v1.20.6: `Documentation/network/concepts/routing.rst`, `Documentation/network/concepts/masquerading.rst`, `Documentation/network/ebpf/`, `Documentation/network/kubernetes/kubeproxy-free.rst`, `Documentation/operations/performance/tuning.rst`, `bpf/` (`bpf_lxc.c`, `bpf_overlay.c`, `bpf_host.c`, `bpf_sock.c`, `lib/local_delivery.h`, `lib/encap.h`, `lib/fib.h`, `lib/lb.h`), `pkg/mtu/mtu.go`, `pkg/datapath/connector/ipam.go`, `pkg/datapath/linux/node.go`, `pkg/kpr/initializer/kube_proxy_replacement.go`, `install/kubernetes/cilium/values.yaml`
- The GitHub repository `aws/amazon-vpc-cni-k8s` at tag v1.23.4: `docs/cni-proposal.md`, `README.md`, `cmd/routed-eni-cni-plugin/driver/driver.go`, `pkg/networkutils/network.go`

Linux kernel, the GitHub repository `torvalds/linux` at tag v7.4:

- `Documentation/networking/bridge.rst`, `Documentation/networking/vxlan.rst`, `Documentation/networking/ip-sysctl.rst`
- `net/bridge/br_input.c`, `net/bridge/br_forward.c`, `net/bridge/br_netfilter_hooks.c`, `include/linux/if_bridge.h`
- `drivers/net/veth.c`, `drivers/net/netkit.c`, `drivers/net/vxlan/vxlan_core.c`, `drivers/net/geneve.c`, `include/net/vxlan.h`
- `net/core/skbuff.c`, `net/core/filter.c`, `net/ipv4/ip_forward.c`, `net/ipv4/arp.c`, `net/ipv4/ip_tunnel.c`, `net/netfilter/nf_nat_masquerade.c`, `net/netfilter/nf_conntrack_core.c`, `include/uapi/linux/bpf.h`

Cloud documentation (all read 2026-12-28):

- Amazon EC2 User Guide, "Network maximum transmission unit (MTU) for your EC2 instance" and "Amazon EC2 instance network bandwidth"
- Amazon VPC User Guide, "Enable private resources to communicate outside the VPC" (source/destination checks)
- Amazon EKS User Guide, "Enable outbound internet access for Pods"
- Google Kubernetes Engine documentation, "VPC-native clusters"

## Self-check questions

1. Two pods on one node talk directly without trouble. A Service with a backend on the same node fails, and the same Service works from other nodes. The pods are on a bridge. What is missing, and why does direct traffic not need it?
2. A Calico pod has the gateway `169.254.1.1`, and no interface has that address. Why does it work?
3. Why can `host-gw` not reach a node in another subnet, although the nodes can ping each other?
4. Name the three entries that Flannel's VXLAN backend writes for each remote node, and the question that each one answers.
5. The network carries 1500 bytes, and the nodes talk over IPv6. What is the pod MTU with VXLAN? Show the sum.
6. Pod interfaces have MTU 1500 and the VXLAN device has 1450. Another cluster has 1450 on both, but a link between the nodes carries only 1400. Which one hangs, and why?
7. In a cluster built with the `bridge` plugin and `ipMasq: true`, a NetworkPolicy that allows pod A does not match traffic from pod A on another node. Explain.
8. You enable eBPF host routing, and an iptables-based audit rule stops counting pod traffic. Is the traffic gone?

> [!success]- Answers
> 1. `br_netfilter` with `bridge-nf-call-iptables = 1`. The backend answers over the bridge, so the reply skips conntrack and keeps the wrong source address. Direct traffic was never translated, so it has nothing to undo.
> 2. The next hop is only needed to find a MAC address. The host end of the veth answers the ARP request by proxy ARP, the frame reaches the host, and the host routes by the packet's real destination.
> 3. Ping between nodes uses node addresses, which the router knows. The pod packet carries a pod address as its destination. The router between the subnets has no route for it.
> 4. A route (which next hop has this pod range?), a neighbour entry (which MAC address has this next hop?) and a tunnel FDB entry (which node has this MAC address?).
> 5. 1500 - (40 + 8 + 8 + 14) = 1500 - 70 = 1430.
> 6. The second one. In the first, the node itself drops the large packet and tells the pod the right size. In the second, the wrapped packet is too large in the middle of the network, and any error message goes to the node, not to the pod. If the fragments are dropped as well, large packets just disappear.
> 7. The plugin only exempts its own node's subnet from masquerade. Traffic to pods on other nodes gets the node's address as its source, so the policy no longer sees pod A.
> 8. No. The packets are redirected before they reach the netfilter hooks. The rule sees nothing because it is no longer on the path.

**Next:** [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]
