#networking #linux #operations

# Container and Cloud Networking

> [!abstract] What you will learn
> - What a network namespace isolates, what it does not, and how veth, bridge, macvlan, ipvlan and netkit connect one to the outside.
> - How a packet leaves a container, hop by hop, and which state it loses on the way.
> - The Kubernetes network model, the CNI contract behind it, and the overlay, routed and cloud-native ways to build it.
> - How a Service address becomes a real pod address in iptables, nftables, IPVS and eBPF, and what each approach costs.
> - What network policy and a service mesh do to a packet, and which protocols they do not understand.
> - How an AWS VPC behaves as a network: interfaces, routes, stateful and stateless filters, MTUs, NAT, load balancers and limits.
> - Why this environment is harsher on a new protocol than either a plain LAN or the open internet, and what to do about it.

## Summary

A container has no network of its own in the hardware sense. It has a **network namespace**, which is a private copy of the Linux network stack, and usually one virtual cable to the host. From there the host acts as a switch, a router, a NAT and a firewall for its containers. Everything the earlier files describe now happens inside one machine, before the packet reaches a wire.

Kubernetes adds two promises. Every pod gets its own cluster-wide IP address, and pods reach each other without address translation. Then it adds an exception: a Service has a virtual address that no machine owns, and each node rewrites that address into a real pod address. So pod-to-pod traffic is plain IP, and pod-to-Service traffic is almost always NAT with connection state on every node.

A cloud network such as an AWS VPC (Virtual Private Cloud) adds one more layer. It looks like a set of subnets and routers, but it is a software network with documented rules that differ from a physical one: no broadcast, a filter on each interface, a bandwidth limit for each flow, and idle timers in several places.

The lesson for a protocol designer is that a packet in this environment crosses many devices that each parse it, count it and remember it. They understand TCP and UDP well, SCTP sometimes, and anything else hardly at all. A protocol that wants to work here must look like something they already know, survive changes of address and backend, and assume that state in the middle will expire.

## Network namespaces

A network namespace isolates the resources of the network stack: devices, IPv4 and IPv6 stacks, routing tables, firewall rules, port numbers, and many files under `/proc/net` and `/proc/sys/net` (`network_namespaces(7)`). Two processes in different namespaces can both listen on port 443, because they are using different sets of ports.

A pod is a group of containers that share one network namespace. That is why containers in one pod reach each other over `localhost` and why they compete for the same ports.

### What is shared anyway

A namespace is not a machine. Some things remain common to every container on the host.

| Resource | Per namespace? | Why it matters |
|---|---|---|
| Interfaces, addresses, routes, sockets | Yes | This is the isolation people expect. |
| Netfilter rules and connection tracking entries | Yes | A pod's own namespace can have its own rules, separate from the host's. |
| The maximum number of connection tracking entries | One global value | In a child namespace the kernel makes `nf_conntrack_max` read-only (`net/netfilter/nf_conntrack_standalone.c`). Each namespace's own count is compared with that value. |
| CPU time for packet processing | No | A noisy neighbour can use the softirq time that your packets need. See [[18 - The Linux Packet Path]]. |
| The physical NIC (network interface card), its queues and its bandwidth | No | A physical device lives in exactly one namespace at a time. |
| Kernel version, congestion control modules, drivers | No | A container image cannot bring its own kernel transport. |

The last row decides a lot for a protocol designer. A new transport in the kernel must be installed on every node. A transport in user space over UDP ships inside the container image.

### Settings are not simply inherited

A new namespace does not copy every setting of the host. For the per-interface settings under `net.ipv4.conf` and `net.ipv6.conf`, `devconf_inherit_init_net` controls the behaviour. With the default of 0, IPv4 settings are copied from the initial namespace and IPv6 settings are reset to defaults (`Documentation/admin-guide/sysctl/net.rst`).

```properties
net.core.devconf_inherit_init_net = 0
```

In Linux v7.4, `net.core.somaxconn` is per namespace too, and a new namespace starts with the default. `net.core.rmem_max` and `net.core.wmem_max` are single global values, which a child namespace can read but not change (`net/core/sysctl_net_core.c`). So tuning the host does not prove that a pod is tuned. Read the value from inside the pod.

## Connecting a namespace to the world

### veth: a virtual cable

A **veth** (virtual Ethernet) device is always created as a pair. A frame sent into one end appears as received on the other end. Put one end in the container and keep the other on the host, and you have a cable between them.

Sending on a veth is not a hardware operation. The driver hands the packet to the peer, and the peer's side processes it as an arriving packet, in software (`drivers/net/veth.c`). Three details follow.

- **A second pass.** The packet runs through the container's stack and then through the host's stack. That costs CPU, and it is the main reason for the shortcuts described later.
- **Large packets stay large.** veth supports segmentation offload, so one big TCP packet can cross uncut and be split later, at the physical NIC. A capture on a veth can therefore show packets far larger than the MTU (maximum transmission unit).
- **State is removed at the border.** When a packet changes namespace, the kernel calls `skb_scrub_packet()`. It drops the cached route and the connection tracking reference, and it clears the packet mark (`net/core/skbuff.c`). The host starts again with no memory of what the container's namespace decided.

> [!tip] Design reading of the scrub
> Metadata attached to a packet inside the kernel does not survive a namespace crossing. If something must reach the other side, it has to be in the packet's bytes.

### Bridge or route on the host

The host end of the veth must go somewhere. There are two common choices.

| | Bridged | Routed |
|---|---|---|
| Host end of the veth | Is a port of a Linux bridge | Is a standalone interface with a host route (`/32` or `/128`) to the pod |
| Pod's gateway | An address on the bridge | A dummy address such as 169.254.1.1 |
| Pod to pod on one node | Switched by MAC address | Routed by IP address |
| Broadcast domain | Shared by the pods on that bridge | None. Each pod is alone on its link |
| Examples | CNI `bridge` plugin | Calico, Amazon VPC CNI |

The routed form looks odd inside the pod. The default gateway is 169.254.1.1, an address that no interface on the host has to own. The trick is that the pod never needs to talk **to** the gateway. It only needs the gateway's MAC address to put in the frame. Calico gets it by enabling proxy ARP on the host end, so that the host answers the request itself. The Amazon VPC CNI writes a permanent neighbour entry into the pod instead. [[05 - ARP and Neighbor Discovery]] covers both mechanisms.

### macvlan and ipvlan: skip the host stack

Both attach a virtual interface directly to a parent interface, without a bridge or a veth.

| | macvlan | ipvlan |
|---|---|---|
| Decides the receiver by | Destination MAC address | IP address |
| MAC addresses on the wire | One per container | The parent's MAC, shared by all |
| Modes | private, vepa, bridge, passthru, source | l2, l3 (default), l3s |
| Problem | A switch port or cloud network that allows one MAC per port will drop the traffic | In l3 mode there is no broadcast or multicast |

The kernel's own advice is to prefer ipvlan when the switch allows only one MAC per port, when many MACs would push the NIC into promiscuous mode, or when the container is not trusted with layer 2 (`Documentation/networking/ipvlan.rst`).

The price is that the host is no longer in the middle. In ipvlan `l3` mode, iptables connection tracking does not see both directions. The `l3s` mode exists to fix that, at a slightly lower speed. Host-based policy and Service translation have the same problem. This is a general pattern: every shortcut around the host stack also goes around the functions placed there.

### netkit and eBPF shortcuts

**eBPF** (a way to run checked programs inside the kernel, see [[20 - Kernel Bypass and Programmable Data Planes]]) removes much of the double work. The helper `bpf_redirect_peer()` moves a packet from the physical interface straight into the container's end of the veth, without going through the per-CPU backlog queue.

**netkit** is a device pair built for this job. An eBPF program is part of the device's transmit routine, so the decision about where the packet goes is made as it leaves the container (`drivers/net/netkit.c`). Cilium supports it from kernel 6.8 and documents that veth mode will be deprecated once such kernels are common.

## How a packet leaves a container

This is the general case: a routed design, with the destination on another node.

```mermaid
flowchart LR
  subgraph P["Pod namespace"]
    A["App socket"] --> B["Pod routing table"] --> C["eth0 (veth end)"]
  end
  subgraph H["Host namespace"]
    D["veth host end"] --> E["PREROUTING: conntrack, Service DNAT"]
    E --> F["Routing decision"] --> G["FORWARD: policy"]
    G --> I["POSTROUTING: masquerade"] --> J["Tunnel, or NIC directly"]
  end
  C --> D
  J --> K["Network"]
```

1. The application writes to a socket. TCP, IP and the pod's own routing table run in the pod's namespace.
2. The packet crosses the veth and arrives on the host **as if from a wire**. It is now forwarded traffic, not local output.
3. Connection tracking looks up the packet. If it is the first packet to a Service address, a destination NAT rule picks a pod.
4. The host routes on the **new** destination address.
5. Policy rules on the forward path accept or drop it.
6. If the pod's address must not be seen outside, the source address is rewritten here.
7. The packet goes to the NIC, or into a tunnel device that wraps it and routes it again.

Because the host forwards, it must have forwarding enabled, it decrements the TTL (time to live) by one, and it applies the MTU of the outgoing interface. When a packet with the Don't Fragment bit is too large, the host sends an ICMP error back to the pod. ICMP is IP's error reporting protocol, see [[11 - ICMP, Path MTU and Fragmentation]].

```properties
net.ipv4.ip_forward = 1
```

The return path is the mirror image, with one condition: replies must pass the same translation state. A design in which the reply takes another path breaks NAT and stateful filters.

## The Kubernetes network model

The model is short (Kubernetes documentation, "Services, Load Balancing, and Networking"):

- Each pod gets its own unique cluster-wide IP address.
- All pods can communicate with all other pods, on the same node or not, directly, without proxies or NAT, unless they are segmented on purpose.
- Agents on a node can communicate with all pods on that node.

The reason is simplicity for applications. Older container systems mapped container ports to host ports, so an application saw one address and its peers saw another. Protocols that carry addresses inside their messages broke. With one address per pod, a pod behaves much like a virtual machine for port allocation, naming and discovery.

Kubernetes 1.38 adds an alpha exception: a pod can set `podNetwork: Isolated` and get only a loopback interface.

Kubernetes defines the model but does not implement most of it. The pod network, and usually network policy, come from a separate component.

### CNI: the contract with the plugin

**CNI** (Container Network Interface) is the specification between a container runtime and a network plugin. It is a good example of a small protocol.

- The plugin is an **executable file**. The runtime runs it, passes parameters such as `CNI_COMMAND`, `CNI_CONTAINERID`, `CNI_NETNS` and `CNI_IFNAME` as environment variables, sends JSON on standard input and reads a JSON result on standard output.
- The main operations are `ADD`, `DEL`, `CHECK`, `STATUS`, `VERSION` and `GC` (garbage collection).
- Plugins can be **chained**. Each gets the previous result and may modify it. `DEL` runs the list in reverse order.
- `DEL` must still be sent when `ADD` failed, and it may be sent more than once. A plugin must therefore cope with cleaning up something that is half built or already gone.

The CNI plugin runs only when a pod is created or deleted. It is not in the packet path. The rules, routes and programs it leaves behind are.

### Three ways to build the pod network

| Style | How a pod packet crosses the network | Needs from the network | Cost |
|---|---|---|---|
| Overlay | Wrapped in an outer packet between nodes (VXLAN, Geneve, IP-in-IP, WireGuard) | Only that nodes reach each other | Header bytes, a smaller MTU, extra CPU, inner flow hidden from the network |
| Routed | Sent as it is. The network or the nodes know a route for each node's block of pod addresses | Must carry pod addresses: a shared layer 2, or BGP (Border Gateway Protocol) | Route distribution, and cooperation from the network |
| Cloud-native | Sent as it is, with addresses the cloud itself assigned to the node's interfaces | The cloud's API | Uses up subnet addresses, tied to instance limits |

Examples, each from its own documentation:

- **Flannel** offers `vxlan`, and `host-gw`, which needs direct layer 2 connectivity between nodes. Its `DirectRouting` option uses plain routes inside a subnet and VXLAN only between subnets.
- **Cilium** uses encapsulation when nothing is configured, because it asks least of the network. Its native routing mode leaves delivery to the network.
- **Calico** installs a host route for each local pod and can spread routes with BGP.
- **Amazon VPC CNI** gives pods addresses from the VPC, described below.

> [!warning] Two VXLAN port numbers
> The VXLAN port assigned by IANA, the registry for protocol numbers, is 4789, but the Linux driver, Flannel on Linux and Cilium default to 8472. A firewall opened for "VXLAN" may block the overlay. See "Where standards and implementations differ" under Debugging.

An overlay hides the pod's flow from the network's hash. RFC 7348 (section 5) recommends deriving the outer UDP source port from a hash of the inner headers, so that different inner flows can take different paths. [[16 - Tunnels and Overlays]] explains the encapsulations and [[42 - Datacenter Networks]] the fabrics below them.

## Services: addresses that nobody owns

Pods come and go, so clients need a stable name. A **Service** gives a set of pods one virtual address, the ClusterIP. No interface answers for that address in the usual design. Each node intercepts packets to it and rewrites them. The list of real pods is kept in **EndpointSlice** objects.

Why not DNS alone? The Kubernetes documentation gives the reasons: a long history of resolvers ignoring TTLs, applications that look up a name once and keep the answer forever, and the load that very low TTLs would cause. This is a real design trade-off. The cluster pays for per-node NAT in order to work with clients that never re-resolve.

### kube-proxy modes

**kube-proxy** is the default agent. It watches Services and EndpointSlices and programs the kernel. It does not carry the packets itself.

| Mode | Data structure | Status in Kubernetes 1.38 |
|---|---|---|
| `iptables` | A list of rules per Service and per endpoint | Default. The documentation says a future version will change the default to `nftables` |
| `nftables` | Maps: one lookup by address, protocol and port, then a random choice | Needs kernel 5.13 or later. Recommended as the replacement for `ipvs` |
| `ipvs` | Hash table in the kernel's IPVS load balancer | Deprecated since 1.35. To be off by default from 1.40 and removed in 1.43 |

In `iptables` mode a new connection is compared with Service rules one after another until one matches. In `nftables` mode the first step is a map lookup, whose cost does not grow in the same way. The documentation says that the gain in packet processing becomes noticeable only with tens of thousands of Services. Faster rule updates are the other benefit.

Only the **first** packet of a connection makes the choice. The result is stored in connection tracking, and later packets follow the stored entry. This is what keeps a TCP connection on one pod, and it is also why the state must survive for as long as the connection does.

### When the source address changes too

Destination NAT works only if the reply returns through the same node, so that it can be reversed. kube-proxy rewrites the source as well (this is called **masquerade**) in cases such as these:

- **NodePort or load balancer traffic** with `externalTrafficPolicy: Cluster`. The packet may enter at one node and be sent to a pod on another. The pod then sees a node's address, not the client's.
- **A pod that reaches itself through a Service.** Without a source change the pod would receive a packet from its own address. In `iptables` mode, an explicit rule marks this case for masquerade.

With `externalTrafficPolicy: Local`, only nodes with a local endpoint accept the traffic, and the client's address is kept. The price is uneven load, and dropped traffic at nodes without an endpoint.

### eBPF replacements

An eBPF data plane such as Cilium's can replace kube-proxy. The important difference is **where** the translation happens.

| Point | What happens | Consequence |
|---|---|---|
| Socket (`connect()`, `sendmsg()`) | The destination is changed before a packet exists | No per-packet NAT. The socket is really connected to the pod |
| tc hook on the interface | Address rewritten in the packet, with state in eBPF maps | Similar to NAT, without netfilter |
| XDP (eXpress Data Path), in the NIC driver | External traffic is forwarded before the stack sees it | Helps nodes that only relay traffic to another node |

Translation at the socket is elegant, but it depends on the application using normal kernel sockets. Cilium's documentation lists cases where it is ineffective, such as pods running in gVisor or in virtual machines. A sidecar that needs to see the original Service address is another conflict, and there is a setting to turn socket translation off inside pods.

For traffic from outside, Cilium can also use DSR (direct server return, in which the backend replies directly to the client). The backend must then learn which Service address to reply from. Cilium can carry that in an IPv4 option or an IPv6 extension header, in a Geneve option, or by using IP-in-IP. Its documentation warns that cloud fabrics may drop packets with the IP option, and that some datacenter routers handle such packets in a slow path and drop them above a threshold. [[41 - Load Balancing and Proxies]] covers DSR and consistent hashing in general.

## Network policy

A **NetworkPolicy** selects pods and lists which connections are allowed. Its rules are worth knowing exactly:

- A pod with no policy accepts and sends everything. A pod becomes isolated in a direction as soon as one policy selects it for that direction.
- Policies only add permissions. Their order does not matter.
- For a connection between two pods, the egress policy of the source **and** the ingress policy of the destination must both allow it.
- Replies to allowed connections are allowed implicitly, so an implementation has to be stateful.
- The API object has no effect if the pod network does not implement it. Nothing reports an error.

The limits matter more to a protocol designer. The API controls TCP, UDP and SCTP. For other protocols the documentation says that behaviour is **undefined**: a "deny all" policy is guaranteed to deny only those three, and an implementation may allow or drop the rest.

> [!warning] "Deny all" does not cover every protocol
> Do not rely on NetworkPolicy to block or allow ICMP or a new IP protocol. Two clusters with the same policy can behave differently. This also means that a policy may block the ICMP messages that path MTU discovery needs.

It is also implementation-defined whether a policy change affects connections that already exist.

## Service mesh in outline

A **service mesh** puts a proxy next to applications to add mutual TLS, retries, telemetry and routing without changing their code. Istio offers two forms:

- **Sidecar mode.** Each pod gets its own Envoy proxy. Rules in the pod's namespace redirect outbound TCP to port 15001 and inbound TCP to port 15006.
- **Ambient mode.** One proxy per node, called ztunnel, handles layer 4. It holds sockets inside each pod's namespace. Traffic between workloads in the mesh goes through HBONE, which is HTTP/2 CONNECT over mutual TLS on TCP port 15008. An optional **waypoint** proxy adds layer 7 functions.

For the transport this is a large change. One TCP connection becomes a chain of connections: application to local proxy, proxy to proxy, proxy to application. Acknowledgements, congestion control and keepalives are local to each part. A successful `write()` followed by a transport acknowledgement now proves only that the nearest proxy has the bytes. An end-to-end guarantee has to come from the application protocol.

Istio's documentation states that non-TCP protocols such as UDP are not proxied. They pass by without mesh features. In HBONE, several application connections share one HTTP/2 connection, so they also share its fate when a TCP segment is lost. Sharing is narrower than "the same two identities": from a reading of the ztunnel source at 1.32.2 (not run), the connection pool is keyed by the source and destination addresses as well as the identity, so connections are shared per source pod. See head-of-line blocking in [[36 - HTTP 2 and HTTP 3]].

## AWS VPC as the cloud example

All AWS facts in this section come from AWS documentation pages read 2026-12-24, listed under Sources. Quotas and defaults change, so check them again before you design with them.

### Subnets, routing and interfaces

A VPC is a private address range in one Region. A subnet is part of that range in one Availability Zone. In each subnet AWS reserves the first four addresses and the last one. The base address plus one is the VPC router. The base of the VPC range plus two is the DNS server.

A route table decides where a packet leaving the subnet goes. The longest matching prefix wins, as on any router. Every table has a **local** route that covers the whole VPC. A subnet is called public when its table has a route to an internet gateway.

An **ENI** (elastic network interface) is a virtual NIC. It holds private addresses, security groups and a **source/destination check**. That check, on by default, requires the instance to be the source or the destination of its traffic. An instance that routes, does NAT or acts as a firewall for others must have it disabled. A routed pod network that uses addresses unknown to the VPC meets this same check.

The VPC resembles Ethernet, but AWS states that broadcast is not supported. A discovery protocol that relies on broadcast will not work here.

### Security groups and network ACLs

| | Security group | Network ACL (access control list) |
|---|---|---|
| Attached to | An interface | A subnet |
| Rules | Allow only. All rules are evaluated | Allow and deny. First match in number order |
| State | Stateful: replies are allowed automatically | Stateless: replies need their own rule |
| Default rule quota | 60 inbound and 60 outbound per group, 5 groups per interface | 20 per direction, up to 40 |

A security group remembers connections, with a limit per instance and idle timers. Some flows are **untracked**: when rules allow all addresses in both directions, no entry is needed. Connections through NAT gateways and Network Load Balancers, among others, are always tracked.

For a protocol other than TCP, UDP or ICMP, only the addresses and the protocol number are tracked. Return traffic of the same protocol is accepted for 600 seconds.

A network ACL has no memory, so it must allow the ephemeral ports of the clients. AWS suggests 1024-65535 to cover the different client types. It must also allow ICMP "fragmentation needed" (type 3, code 4), or path MTU discovery fails silently.

### MTU inside AWS

| Path | Largest packet |
|---|---|
| Inside a VPC, current generation instances | 9001 bytes |
| VPC peering in one Region | 9001 bytes |
| VPC peering between Regions | 8500 bytes |
| Transit gateway (a regional router that joins VPCs) | 8500 bytes, 1500 for VPN |
| NAT gateway | 8500 bytes |
| Internet gateway, VPN, or between Regions without a transit gateway | 1500 bytes |

One instance therefore has at least three possible path MTUs, depending on the destination. NAT gateways and transit gateways also clamp the TCP MSS (maximum segment size), which hides the problem from TCP. **UDP-based protocols get no such help** and must discover the size themselves.

### Bandwidth for a single flow

AWS limits one flow to 5 Gbit/s when the instances are not in the same cluster placement group. Inside such a group the limit is 10 Gbit/s. ENA Express can reach up to 25 Gbit/s between eligible instances in one Availability Zone.

What counts as a flow depends on the protocol. For TCP and UDP it is the 5-tuple. For anything else, AWS gives GRE and IPsec as examples, it is the 3-tuple of source address, destination address and protocol number. A new IP protocol, or a tunnel without UDP, therefore puts **all** traffic between two hosts into one flow and one limit.

### NAT gateway

A NAT gateway lets private subnets open connections outward. Its documented properties read like a list of assumptions about protocols:

- It supports **TCP, UDP and ICMP only**.
- Each of its IPv4 addresses supports up to 55,000 simultaneous connections to each unique destination (address, port and protocol).
- A connection that is idle for 350 seconds times out. After that, a client that continues gets a TCP RST.
- It does not support IP fragmentation for TCP or ICMP.
- It scales from 5 to 100 Gbit/s and from 1 to 10 million packets per second. Beyond the packet limit it drops.
- A zonal gateway lives in one Availability Zone. If that zone fails, subnets in other zones that depend on it lose access.

> [!warning] Idle connections die early
> 350 seconds is far below the minimum of 2 hours 4 minutes that RFC 5382 requires for established TCP connections in a NAT. It is also below the usual first TCP keepalive of 2 hours. See "Where standards and implementations differ" under Debugging.

### Load balancers

An **Application Load Balancer** works at layer 7 and terminates the client's connection. A **Network Load Balancer** (NLB) works at layer 4. For TCP, the NLB picks a target by hashing the protocol, addresses, ports and TCP sequence number. For UDP it hashes the 5-tuple. For QUIC it can route by a server ID inside the connection ID, so a client may change its address and still reach the same target.

Other NLB properties to design around:

- The TCP idle timeout is 350 seconds by default and can be set from 60 to 6000 seconds. The UDP flow timeout is 120 seconds and cannot be changed. After it, a packet may go to a **different target**.
- Client addresses are preserved for some target types and protocols, not all. With preservation on, a target that calls its own load balancer can fail, because source and destination may be the same machine. AWS notes that this applies to EKS pods on one node, even though the pods have different addresses.
- With preservation off, there is a limit of about 55,000 connections to each target address and port, because the NLB's own source ports run out.

### Pods with VPC addresses

The Amazon VPC CNI gives each pod a secondary address of one of the node's ENIs. No overlay is needed, and VPC routing delivers to the pod directly.

Inside the node it is the routed design described earlier. The pod has a `/32` address, a default route via 169.254.1.1 and a permanent neighbour entry. On the host, a policy rule per pod with priority 512 selects the main table for traffic **to** the pod. For pods on secondary ENIs, a rule with priority 1536 sends traffic **from** the pod to the routing table of the right interface. With that second rule, a packet leaves through the interface that owns its source address. [[12 - IP Forwarding and Route Lookup]] explains policy rules.

Traffic from a pod to an IPv4 address outside the VPC's ranges has its source changed to the node's primary address by default. Setting `AWS_VPC_K8S_CNI_EXTERNALSNAT=true` leaves that work to a NAT gateway.

The cost is addresses. In the default mode, pod density is limited by the number of ENIs and addresses per ENI. **Prefix mode** assigns `/28` blocks of 16 addresses in place of single ones. The plugin also keeps a warm pool of unused addresses for fast pod starts, and it holds a released address for 30 seconds before reuse, so that kube-proxy on every node can catch up.

Pods share the node's security groups by default. Security groups for pods give a pod its own branch interface.

## Where state lives, and when it expires

One connection from a pod to the outside can have an entry in several tables. Each has its own timer, and the shortest one wins.

| Place | Idle timer, TCP established | Idle timer, UDP |
|---|---|---|
| Linux conntrack defaults | 432,000 s (5 days) | 30 s one-way, 120 s once both directions were seen |
| Linux conntrack as set by kube-proxy | 86,400 s (24 hours) | Kernel values |
| EC2 security group | 350 s on Nitro v6 instances, 432,000 s on others | 30 s one-way or single exchange, 180 s for a stream |
| NAT gateway | 350 s | 350 s (AWS gives one value for connections) |
| NLB | 350 s, adjustable | 120 s, fixed |

What happens at expiry also differs. A NAT gateway answers TCP with a reset, so the client learns quickly. A security group sends no signal, and packets that needed the expired entry are dropped. A UDP flow through an NLB continues without any signal, possibly to a target that has never heard of it.

## Worked examples

### 1. A pod calls a Service on another node

> [!info] Illustrative
> The topology is invented and uses documentation addresses. The bytes were built offline with scapy, which also computed the checksums. The checksum updates were recalculated by hand and match. No packet was sent.

Pod A (192.0.2.10) is on node 1 (198.51.100.11). It opens a TCP connection to the Service 203.0.113.10 port 80. The chosen backend is pod B, 192.0.2.70 port 8080, on node 2 (198.51.100.12). The nodes are joined by a VXLAN overlay on port 8472.

| Where | Source | Destination | TTL | Change |
|---|---|---|---|---|
| Leaving pod A | 192.0.2.10:40000 | 203.0.113.10:80 | 64 | None |
| Node 1, PREROUTING | 192.0.2.10:40000 | 192.0.2.70:8080 | 64 | Destination NAT, entry created |
| Node 1, after forwarding | 192.0.2.10:40000 | 192.0.2.70:8080 | 63 | TTL reduced |
| On the wire, inner packet | 192.0.2.10:40000 | 192.0.2.70:8080 | 63 | Wrapped |
| On the wire, outer packet | 198.51.100.11 | 198.51.100.12:8472 (UDP) | 64 | Added by the tunnel |
| Arriving in pod B | 192.0.2.10:40000 | 192.0.2.70:8080 | 62 | Unwrapped and forwarded by node 2 |

Pod B sees pod A's real address. Its reply goes from 192.0.2.70:8080 to 192.0.2.10:40000. Node 1 finds the entry and changes the source back to 203.0.113.10:80. Without that step, pod A would see a reply from a stranger and reset it.

The SYN (the segment that opens the connection) as it leaves pod A, 44 bytes, header fields grouped:

```text
IPv4  4500 002c 1c46 4000 4006 2071 c000020a cb00710a
TCP   9c40 0050 11223344 00000000 6002 faf0 be5b 0000 02040582
```

The same SYN inside the tunnel, after NAT and one TTL step:

```text
IPv4  4500 002c 1c46 4000 3f06 9b35 c000020a c0000246
TCP   9c40 1f90 11223344 00000000 6002 faf0 18e0 0000 02040582
```

Four things changed: the destination address, the destination port, the TTL, and **both** checksums.

- **IPv4 checksum for the address.** The Internet checksum can be updated without reading the whole header (see [[02 - Bits, Signals and the Physical Link]]). Start from the complement of `2071`, which is `df8e`. Add the complements of the old words `cb00` and `710a`, then the new words `c000` and `0246`: `df8e + 34ff + 8ef5 + c000 + 0246 = 265c8`. Fold the carry: `65c8 + 2 = 65ca`. The complement is `9a35`.
- **IPv4 checksum for the TTL.** The word `4006` becomes `3f06`, which is `0100` less, so the checksum rises by `0100` to `9b35`.
- **TCP checksum.** TCP covers the addresses through its pseudo-header, so it changes as well. The complement of `be5b` is `41a4`. Then `41a4 + 34ff + 8ef5 + ffaf + c000 + 0246 + 1f90 = 2e71d`. Fold: `e71d + 2 = e71f`. The complement is `18e0`.

The last calculation is why a NAT must understand the transport. It has to know that a checksum exists, where it is, and that it covers the addresses.

The frame on the wire is 14 (outer Ethernet) + 20 (outer IPv4) + 8 (UDP) + 8 (VXLAN) + 14 (inner Ethernet) + 44 = **108 bytes**, not counting the frame check sequence. For this small packet the overlay more than doubles the size.

### 2. How sequential rules make a fair choice

> [!info] Illustrative
> Calculated from the way kube-proxy 1.38 writes probabilities (`pkg/proxy/iptables/proxier.go`): with n endpoints, rule i (counting from 0) matches with probability 1/(n - i), and the last rule always matches.

With 4 endpoints the rules use 0.25, 0.3333333333, 0.5 and "always".

| Rule | Chance to get this far | Match probability | Share |
|---|---|---|---|
| 1 | 1 | 1/4 | 1/4 |
| 2 | 3/4 | 1/3 | 1/4 |
| 3 | 3/4 x 2/3 = 1/2 | 1/2 | 1/4 |
| 4 | 1/2 x 1/2 = 1/4 | 1 | 1/4 |

The choice is fair per **connection**, not per request or per byte. With 4 endpoints and 4 long-lived connections, the chance that every endpoint gets exactly one is 4!/4^4 = 24/256, about 9%. A protocol that multiplexes everything over one long connection gives this kind of balancer almost nothing to balance.

### 3. The MTU budget

> [!info] Illustrative
> Arithmetic from the header sizes in RFC 7348 and the MTU values in the AWS table above.

VXLAN over IPv4 costs 14 (inner Ethernet) + 8 (VXLAN) + 8 (UDP) + 20 (outer IPv4) = 50 bytes of the outer packet. Over IPv6 it costs 70.

| Network MTU | Pod MTU, VXLAN over IPv4 | TCP MSS over IPv4 without options |
|---|---|---|
| 1500 | 1450 | 1410 |
| 9001 | 8951 | 8911 |

The value 1410 is the MSS in the SYN above: `0582` in hexadecimal.

Now let a pod with MTU 8951 send a UDP datagram to the internet. The internet gateway passes 1500 bytes. With the Don't Fragment bit set, the packet needs an ICMP error to come back through the NAT, the security group, the network ACL and the node's policy. If any one of them drops it, the sender sees a black hole: small messages work, large ones vanish.

### 4. How many pods fit on a node

> [!info] Illustrative
> Uses the formula and the c5.large limits (3 ENIs, 10 IPv4 addresses each) from the AWS EKS best practices guide.

- **Default mode:** 3 x (10 - 1) + 2 = **29 pods**. One address per ENI is its primary address. The 2 stands for host-network pods, which need no address of their own.
- **Prefix mode:** each of the 9 slots holds a `/28` with 16 addresses, so 3 x 9 x 16 + 2 = **434** by addresses alone. CPU, memory and the kubelet's own maximum become the limit long before that.

### 5. NAT ports and keepalives

> [!info] Illustrative
> Uses the documented AWS limits and timers. The connection durations are invented.

**Ports.** Many pods call one external API at a single address and port through a NAT gateway with one address. The limit is 55,000 simultaneous connections. If each connection stays open for 60 seconds, the highest sustainable rate is 55,000 / 60 = **916 new connections per second**. With connections reused for 100 requests each, the same limit allows about 91,600 requests per second. Reuse helps far more than a second address, which only doubles the number.

**Keepalives.** A UDP protocol runs from a pod, through conntrack and a security group, to an NLB. The timers after two-way traffic are 120, 180 and 120 seconds. To survive the loss of one keepalive, two intervals must fit into 120 seconds, so the interval must be below 60 seconds. **Rule of thumb:** keep the interval below half of the shortest timer, because then one lost keepalive does no harm. Test it by leaving a connection idle for several intervals, dropping one keepalive, and sending data.

If only one side has sent so far, the shortest timer is 30 seconds, and the same rule would ask for less than 15. That is too often: RFC 8085 (section 3.5) says that keepalives SHOULD NOT be sent more frequently than once every 15 seconds. The better answer is to get a reply early, which moves the flow to the longer timer. On the open internet, plan for shorter timers than these. RFC 9000 (section 10.1.2) reports that sending every 30 seconds is necessary to keep most middleboxes from losing UDP state.

## Design lessons

**1. Run over UDP or TCP unless you control every node and every network.**
Trade-off: 8 bytes of UDP header and less freedom, against working at all. Evidence: Kubernetes Services accept TCP, UDP and SCTP only. An AWS NAT gateway passes TCP, UDP and ICMP only. NetworkPolicy leaves other protocols undefined. For a protocol it does not know, the Linux NAT code rewrites the IP addresses and leaves the rest of the packet alone. It has no port to change (`net/netfilter/nf_nat_proto.c`). Two pods on one node that talk to the same remote host would then need the same reply tuple, and replies cannot be told apart.

**2. Put the flow identity where the network already looks.**
Trade-off: one stable 5-tuple keeps packets in order, but several are needed for more bandwidth. Evidence: AWS limits a 5-tuple flow to 5 Gbit/s outside a cluster placement group, and it treats protocols other than TCP and UDP as one flow per address pair. A protocol for bulk data should be able to spread one association over several source ports, and then it must handle reordering between them.

**3. Give connections an identity that is not an address.**
Trade-off: extra bytes in each packet and a linkability question, against surviving change. Evidence: addresses are rewritten at the Service, at the node and at the NAT gateway. An NLB forgets a UDP flow after 120 seconds and may choose another target. QUIC's connection ID solves both problems, and the NLB can now route on a server ID inside it. A load balancer can use such an ID only if its layout is agreed with the servers. See [[27 - QUIC]].

**4. Do not carry addresses inside messages, and do not check them.**
Trade-off: some protocols want to tell a peer where to connect. Evidence: a client sees the Service address while the server sees its own pod address, so the two never agree on the 4-tuple. If an integrity check covers the addresses, as in the TCP and UDP pseudo-header, every NAT must know how to repair it. A new design over UDP should protect its own payload with its own authentication and leave the outer addresses out.

**5. Do not use IP options or extension headers for essential information.**
Trade-off: they are the clean place for per-packet metadata, but networks punish them. Evidence: Cilium's own IP-option mode for DSR may be dropped by cloud networks or handled in a slow path by routers, so the project added Geneve and IP-in-IP alternatives. This is a published case of a protocol extension being moved into a tunnel in order to survive.

**6. Treat every idle timer as shorter than the standard says.**
Trade-off: keepalives cost packets, battery and state, against silent loss of the path. Evidence: the table in "Where state lives". A good design does three things: it makes keepalives optional and configurable, it detects a dead path quickly when it has data to send, and it resumes cheaply. Cheap resumption is better than frequent keepalives.

**7. Find the packet size per path, and never depend on ICMP alone.**
Trade-off: probing takes time and some lost probes, against black holes. Evidence: one instance can see 9001, 8500 and 1500 on different paths, the overlay takes 50 to 70 bytes more, and stateless filters can drop the ICMP message. AWS clamps the TCP MSS for you, and nothing does so for a UDP protocol. Use datagram PLPMTUD, which probes with the protocol's own packets (RFC 8899, see [[11 - ICMP, Path MTU and Fragmentation]]).

**8. Offer an explicit way to move clients elsewhere.**
Trade-off: a more complex shutdown, against broken work at each deployment. Evidence: pods are replaced all the time, and layer 4 balancing happens only when a connection starts. A long-lived connection stays on its old pod until one side ends it. HTTP/2 has the GOAWAY frame for this (RFC 9113, section 6.8). A new protocol should have a "finish what you are doing and reconnect" signal from the first version, and clients should add random delay before they reconnect.

**9. End-to-end guarantees must live in your protocol, not in the transport's acknowledgement.**
Trade-off: an extra message per operation, against false confidence. Evidence: with a mesh or a layer 7 balancer, the transport ends at a proxy. If "accepted" must mean "the server has processed it", the server must say so in a message of your own.

**10. Decide early whether it ships in the kernel or in the image.**
Trade-off: kernel code is fast and has offloads, user space is deployable. Evidence: all containers on a node share one kernel, so a kernel transport needs a change on every node, while a user-space library ships with the application. In a managed platform the user may not control the node at all.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Small requests work, large responses hang | MTU mismatch, for example a pod MTU that ignores tunnel overhead, with ICMP errors filtered | Set the pod MTU to the network MTU minus the overhead. Allow ICMP type 3 code 4 and ICMPv6 type 2 |
| Pods on one node reach each other, pods on different nodes do not | Overlay port blocked, or in a routed design a missing route or the AWS source/destination check | Open the real tunnel port. Check routes on both nodes. Disable the check on forwarding instances |
| New connections fail while old ones work, under load | Connection tracking table full on the node, or the per-instance allowance used up on AWS | Compare `nf_conntrack_count` with `nf_conntrack_max`. On AWS read `conntrack_allowance_exceeded`. Reuse connections, shorten timers |
| Connections through a NAT gateway are reset after a quiet period | The 350-second idle timeout | TCP keepalive or application heartbeat below 350 seconds, or reconnect on error |
| Random connection failures to one busy external address | NAT port exhaustion for that destination | Reuse connections. Add addresses to the NAT gateway. Split by subnet |
| UDP clients keep sending to a pod that is gone | A stale connection tracking entry kept alive by the client's own traffic. kube-proxy contains cleanup code for this case | Check the entry with `conntrack -L`. Make the protocol notice missing replies and use a new source port |
| Occasional DNS timeouts under load | Dropped or raced UDP connection tracking entries. The Kubernetes documentation names these races as a reason for its node-local DNS cache | Run the node-local cache. Look at `insert_failed` in `conntrack -S`. See [[33 - DNS]] |
| A pod cannot reach itself through its Service or its load balancer | Hairpin: source and destination become the same endpoint | Enable hairpin mode on the bridge port. For an NLB, disable client IP preservation or avoid the loop |
| The server logs node addresses, not client addresses | Masquerade with `externalTrafficPolicy: Cluster` | Use `Local`, or pass the address with PROXY protocol or an HTTP field |
| One pod receives most of the load | Few long-lived connections, balanced only when they were opened | Balance per request at layer 7 or in the client, or limit connection age |
| A NetworkPolicy exists but nothing is blocked | The pod network does not implement policy | Verify with a real connection test, not by reading the object |
| macvlan containers work on a laptop but not in the cloud or on a locked switch port | The network accepts only one known MAC address | Use ipvlan, or a routed design |
| Throughput stops near 5 Gbit/s on a much larger instance | AWS limit for a single flow | Use several connections, a cluster placement group or ENA Express |

## Debugging

Work outward from the socket, and always ask **which namespace am I in?**

1. **Enter the pod's namespace.** `nsenter --target <pid> --net ip addr` runs a host tool in the namespace of a container's process, so the image needs no tools of its own.
2. **Read the pod's own view.** `ip route`, `ip neigh` and `ss -tan` show the route, the gateway entry and the sockets.
3. **Find the host end of the veth.** Inside the pod, `ip link` shows `eth0@if231`. The number 231 is the interface index of the peer in the host namespace. `ip link` on the host shows the interface with that index.
4. **Ask the host for its decision.** `ip route get <pod address> from <source> iif <veth>` includes policy rules.
5. **Look at the translation.** `conntrack -L -d <Service address>` shows the original and the reply tuple. When they differ, that is the NAT. With socket-level eBPF translation there is **no** such entry, and `ss` in the pod shows the backend's address.
6. **Capture at two points.** Capture on the veth and on the physical interface, and compare addresses. The point where the packet disappears lies between them. An eBPF redirect can bypass the place where you capture.
7. **Read counters before captures** if the problem depends on load.

| Question | Where to look |
|---|---|
| Is connection tracking full? | `nf_conntrack_count` against `nf_conntrack_max`; `conntrack -S` for `insert_failed`, `drop` and `early_drop` |
| Did the veth drop? | `ip -s link show` on both ends |
| Is kube-proxy slow to apply changes? | Its metric `sync_proxy_rules_duration_seconds` |
| Which rules does kube-proxy have? | `iptables-save -t nat`, chains `KUBE-SERVICES`, `KUBE-SVC-*` and `KUBE-SEP-*`; or `nft list table ip kube-proxy` |
| Is an AWS instance limit reached? | `ethtool -S <interface>`: `bw_in_allowance_exceeded`, `bw_out_allowance_exceeded`, `pps_allowance_exceeded`, `conntrack_allowance_exceeded`, `linklocal_allowance_exceeded` |
| Did the packet reach the ENI? | VPC Flow Logs show accepted and rejected flows, not packet contents |

The `linklocal` counter deserves attention. It covers the Amazon DNS service, the instance metadata service and the time service. DNS failures on a busy node can come from there and not from the DNS server.

kube-proxy raises the limit of the connection tracking table to the value in its configuration, if the current one is lower. The default is 32,768 entries per CPU core with a minimum of 131,072. On a 16-core node that is 524,288:

```properties
net.netfilter.nf_conntrack_max = 524288
net.netfilter.nf_conntrack_tcp_timeout_established = 86400
```

[[46 - Measuring and Debugging Networks]] covers the tools in depth.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| VXLAN port | 4789 SHOULD be the default, and it SHOULD be configurable (RFC 7348, section 5) | The Linux driver defaults to 8472 (`drivers/net/vxlan/vxlan_core.c`). Flannel on Linux and Cilium follow it. Flannel on Windows needs 4789 | Set the port explicitly on both sides. Firewalls and capture filters must use the real one |
| Idle timer for established TCP in a NAT | MUST NOT be less than 2 hours 4 minutes (RFC 5382, REQ-5) | AWS NAT gateway: 350 seconds (NAT gateway troubleshooting page) | Default TCP keepalive is too slow. Set it below 350 seconds or reconnect |
| UDP mapping timer in a NAT | MUST NOT expire in less than 2 minutes, except for certain well-known ports (RFC 4787, REQ-5) | Linux: 30 seconds until a reply is seen, then 120 (`Documentation/networking/nf_conntrack-sysctl.rst`) | One-way UDP flows lose their mapping quickly. Get an answer early |
| NAT mapping behaviour | MUST be endpoint-independent: one internal address and port keeps one external mapping (RFC 4787, REQ-1) | Linux tracks each 5-tuple. kube-proxy masquerades with `--random-fully`, and the VPC CNI does so by default, so each destination can get another port (`net/netfilter/nf_nat_core.c`) | Peer-to-peer hole punching from pods behind such a NAT often fails. Plan for a relay. See [[15 - NAT, Firewalls and Middleboxes]] |

## Checklist

Items marked **Documented** follow from a source cited in this file. The others are **rules of thumb** that come from the failure modes above. Test each one with real traffic on the path that matters.

- [ ] I know in which namespace each interface, rule and socket lives.
- [ ] **Documented:** the pod MTU equals the smallest network MTU in the cluster minus the tunnel overhead.
- [ ] **Documented:** ICMP "fragmentation needed" and ICMPv6 "packet too big" pass every filter in both directions.
- [ ] I have listed each table that keeps state for the flow, with its timer, and the keepalive is less than half the shortest one.
- [ ] Clients reconnect with random delay, and servers can ask them to move.
- [ ] Connection tracking usage is measured on nodes and, on AWS, through the ENA counters.
- [ ] No component depends on seeing the real client address without a documented way to get it.
- [ ] Network policy was tested with real traffic, including ICMP and any unusual protocol.
- [ ] **Documented:** cloud quotas and single-flow limits were checked for the instance types in use.
- [ ] A new protocol was tested through a Service, a NAT gateway and a load balancer, not only pod to pod.

## Try it yourself

Use a Linux machine where you may create network namespaces.

1. **Build a pod by hand.** Connect a namespace to the host with a veth pair in the routed style, with a gateway address that no interface owns. Goal: make the namespace reach the host and a second namespace. Observe what is missing when only ARP fails.
2. **Build a Service by hand.** Add a virtual address that is translated to one of two listeners in two namespaces. Goal: predict the connection tracking entry before you look at it. Observe what happens to an open connection, and to a UDP client, when you remove the backend they use.
3. **Shrink the path.** Lower the MTU on one link between two namespaces and drop ICMP on the way. Observe the difference between TCP and UDP, and between a small and a large message.
4. **Let the state expire.** Set a short UDP timeout in a test namespace that does NAT. Observe what the server sees when the client sends again after a pause.

## Sources

Standards

- RFC 7348, Virtual eXtensible Local Area Network (VXLAN) (informational)
- RFC 4787, NAT Behavioral Requirements for Unicast UDP (updated by RFC 6888 and RFC 7857)
- RFC 5382, NAT Behavioral Requirements for TCP (updated by RFC 7857)
- RFC 8085, UDP Usage Guidelines
- RFC 8899, Packetization Layer Path MTU Discovery for Datagram Transports
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport
- RFC 9113, HTTP/2
- CNI specification, `SPEC.md` in the GitHub repository `containernetworking/cni` at tag v1.3.1

Linux

- Linux v7.4: `Documentation/networking/ipvlan.rst`, `Documentation/networking/nf_conntrack-sysctl.rst`, `Documentation/networking/ip-sysctl.rst`, `Documentation/admin-guide/sysctl/net.rst`
- Linux v7.4: `drivers/net/veth.c`, `drivers/net/netkit.c`, `drivers/net/macvlan.c`, `drivers/net/ipvlan/`, `drivers/net/vxlan/vxlan_core.c`, `net/core/skbuff.c`, `net/core/sysctl_net_core.c`, `net/netfilter/nf_conntrack_core.c`, `net/netfilter/nf_conntrack_standalone.c`, `net/netfilter/nf_nat_core.c`, `net/netfilter/nf_nat_proto.c`, `include/uapi/linux/bpf.h`
- `network_namespaces(7)`, Linux man-pages 6.9.1

Kubernetes and network projects

- Kubernetes documentation, read 2026-12-24: Services, Load Balancing, and Networking; Virtual IPs and Service Proxies; Protocols for Services; Network Policies; Network Plugins; Using Source IP; Pods; Using NodeLocal DNSCache
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/proxy/`
- The GitHub repository `cilium/cilium` at tag v1.20.6: `Documentation/network/concepts/routing.rst`, `Documentation/network/kubernetes/kubeproxy-free.rst`, `Documentation/operations/performance/tuning.rst`
- The GitHub repository `flannel-io/flannel` at tag v0.29.0: `Documentation/backends.md`
- The GitHub repository `aws/amazon-vpc-cni-k8s` at tag v1.23.4: `README.md`, `docs/cni-proposal.md`, `cmd/routed-eni-cni-plugin/driver/driver.go`, `pkg/networkutils/network.go`
- Calico documentation, read 2026-12-24: The Calico data path; Configure MTU; Frequently asked questions
- Istio documentation, read 2026-12-24: Protocol Selection; Application Requirements; Ambient data plane; HBONE; Ztunnel traffic redirection

AWS documentation, read 2026-12-24

- Amazon EC2 User Guide: Network MTU; Security group connection tracking; Instance network bandwidth; Elastic network interfaces; Monitor network performance for ENA settings
- Amazon VPC User Guide: NAT gateway basics; Troubleshoot NAT gateways; Amazon VPC quotas; Network ACLs; Custom network ACLs; Path MTU Discovery and network ACLs; Security groups; Infrastructure security; Subnet CIDR blocks; Subnet route tables; Route priority
- Amazon VPC Transit Gateways: Quotas. Amazon VPC Peering Guide: VPC peering basics
- Elastic Load Balancing, Network Load Balancers: What is a Network Load Balancer; Network Load Balancers; Edit target group attributes; Troubleshoot. Application Load Balancers: What is an Application Load Balancer
- Amazon EKS Best Practices Guide: Amazon VPC CNI; Prefix mode for Linux; Security groups per Pod. Amazon EKS User Guide: Enable outbound internet access for Pods

## Self-check questions

1. A pod's default gateway is 169.254.1.1, and no interface on the host has that address. Why does it work?
2. Why must a reply from a Service backend return through the node that translated the request?
3. A UDP protocol works between pods but fails with large messages to the internet. TCP to the same destination works. Give a likely reason.
4. You design a new IP protocol with its own protocol number. Name three places in this environment where it fails or is limited.
5. Four clients each open one long-lived connection to a Service with four pods. Why is the load probably uneven?
6. Why do two pods with the same NetworkPolicy "deny all" possibly differ in how they treat ICMP?
7. A connection through a NAT gateway is quiet for ten minutes, then the client sends data. What happens, and what would an NLB do with a UDP flow after the same pause?
8. What does a TCP acknowledgement prove when the pod is part of a service mesh?

> [!success]- Answers
> 1. The pod never sends a packet to that address. It needs only a MAC address for the frame. The host answers with proxy ARP, or the plugin writes a permanent neighbour entry. The host then routes by the real destination.
> 2. The translation state exists only on that node. If the reply arrived directly, its source would be the pod's address and not the Service address, and the client would not match it to its connection.
> 3. The path MTU outside is 1500 bytes and the pod sends larger packets. The ICMP error is lost on the way. TCP is saved by MSS clamping at the NAT gateway, which does not exist for UDP.
> 4. Kubernetes Services accept only TCP, UDP and SCTP. A NAT gateway supports only TCP, UDP and ICMP. NetworkPolicy behaviour is undefined for it. Linux NAT has no port to rewrite, and AWS counts all traffic between two addresses as a single flow.
> 5. The backend is chosen at random once per connection. The chance that four connections land on four different pods is 24/256, about 9%. Nothing moves them later.
> 6. The API guarantees "deny all" only for TCP, UDP and SCTP. For ICMP the behaviour depends on the network plugin.
> 7. The NAT gateway has dropped the connection after 350 seconds and answers with a TCP reset. The NLB forgets a UDP flow after 120 seconds and treats the packet as a new flow, possibly for another target, without a signal to the client.
> 8. Only that the nearest proxy received the bytes. Whether the server received or processed them must be confirmed by the application protocol.

**Next:** [[45 - Management and Telemetry Protocols]]
