#kubernetes #operations #networking

# Troubleshooting Cluster Networking

> [!abstract] What you will learn
> - A method that finds the one hop where a packet stops, instead of guessing which component is broken.
> - What the *form* of a failure (refused, reset, timeout, no route, wrong name) already proves before you open a tool.
> - Six paths, hop by hop: pod to pod on one node, across nodes, pod to Service, pod to the outside, outside to a Service, and DNS. For each hop: what can fail, and the evidence that shows it.
> - Twelve causes that cut across these paths, each with its signature: MTU black holes, reverse-path filtering, policy drops, conntrack exhaustion and others.
> - How to tell a fault of one node from a fault of the whole cluster.
> - Which debugging container can do what, which privileges it needs, and what it cannot see.
> - The wrong turns that cost the most time.

## Summary

A packet that does not arrive was stopped at exactly one place. It was never sent, or some hop did not know where to send it, or a rule dropped it, or it was delivered and the *answer* was lost. Troubleshooting is the search for that place. Everything else, such as the name of the broken component and the fix, follows from it.

The method has five steps:

1. **Write down the real connection.** Both pods, both nodes, both addresses and ports, before and after translation.
2. **Read the form of the failure.** A refusal means that something answered. A timeout means that a packet was lost, in one of two directions.
3. **Choose the path**, and remove one layer at a time: name, Service address, pod address, same node.
4. **Find the last hop that saw the packet.** Look from both ends. The fault is just behind it.
5. **Change one thing**, and only after you saved the evidence.

```mermaid
flowchart LR
  N["Name: web.shop"] --> V["Service address: 10.96.0.87:80"]
  V --> P["Pod address on another node: 10.244.2.7:8080"]
  P --> L["Pod address on the same node: 10.244.1.5:8080"]
  L --> S["Inside the pod: localhost:8080"]
```

Each step to the right removes one mechanism from the path. **The first step to the right that works tells you which mechanism is broken: the one you just removed.**

This file is a method. It says where to look and how to read what you find. *Why* each mechanism works as it does is explained in the files of the Networking part, and each step links the right one. If the pods themselves are not running or not ready, start with [[04 - Troubleshooting Workloads]]. If nodes or the control plane are broken, start with [[06 - Troubleshooting Clusters and Nodes]].

It describes Kubernetes v1.38.0, CoreDNS v1.15.0, Flannel v0.29.0, Calico v3.33.1 and Cilium v1.20.6. Kernel behaviour was read from Linux v7.4.

## The method

### The example network

The addresses are those of the Networking files.

| Item | Value |
|---|---|
| Cluster CIDR (range of all pods), Service range | `10.244.0.0/16`, `10.96.0.0/16` |
| `node-1` | `192.0.2.11`, pods in `10.244.1.0/24` |
| `node-2` | `192.0.2.12`, pods in `10.244.2.0/24` |
| `node-3` | `198.51.100.13`, **another subnet**, pods in `10.244.3.0/24` |
| Service `web` in `shop` | Cluster IP `10.96.0.87`, port 80, node port 30080 |
| Its endpoints, port 8080 | `10.244.1.5` on `node-1`, `10.244.2.7` on `node-2`, `10.244.3.9` on `node-3` |
| Client pod | `10.244.1.20` on `node-1` |
| Client outside, server outside | `203.0.113.50`, `203.0.113.80` |
| Inside each node | Linux bridge `cni0`, between nodes a VXLAN tunnel `flannel.1` on UDP port 8472 |

VXLAN is a tunnel that carries Ethernet frames in UDP packets ([[16 - Tunnels and Overlays]]). If your plugin routes pods without a bridge, or uses eBPF (small programs that run inside the kernel), the hops have other names. [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] shows each design. Its four questions are the best preparation for this file: how does a packet leave the pod, find a local pod, find a remote pod, and where are its addresses rewritten?

### Write down the connection

Most errors become visible in this table, before any tool is used. Fill it in for the connection that fails.

| Question | Example | Where to find it |
|---|---|---|
| Source pod, its address, its node | `frontend`, `10.244.1.20`, `node-1` | `kubectl get pod -o wide` |
| Destination as the client writes it | `http://web.shop:80` | Application configuration |
| Name resolved to | `10.96.0.87` | `getent ahosts` in the client pod |
| Destination **after** Service translation | `10.244.2.7:8080`, one of three | EndpointSlices |
| Node of that destination | `node-2` | EndpointSlices, field `nodeName` |
| Source as the destination sees it | `10.244.1.20`, or a node address | See the tables of the six paths |
| Is a proxy on the way? | Sidecar, ingress controller, load balancer | Pod spec, Service type |

Two questions about scope cut the problem further:

- **Always, or a share of the attempts?** A stable share points to one of several endpoints, nodes or paths. Worked example 1 turns the share into a diagnosis.
- **From everywhere, or from one node?** This separates a node fault from a cluster fault. The section "Node-local or cluster-wide" has the table.

### Read the form of the failure

The way a TCP connection fails is evidence. This table adds the Kubernetes meaning to the general one in [[46 - Measuring and Debugging Networks]].

| The client sees | What happened | Usual meaning in a cluster |
|---|---|---|
| Name error, fast | A DNS server answered "no" | Wrong name or namespace, missing Service. Path 6 |
| Name error, after seconds | No DNS server answered | DNS path broken. Path 6 |
| `connection refused`, at once | A TCP reset, or an ICMP "port unreachable" | See below: these are two different faults |
| `no route to host`, after a few seconds | ICMP "host unreachable", or a failed neighbour lookup | On a bridge: the address belongs to no pod any more |
| Timeout while connecting | The first packet or its answer was dropped silently | Policy, missing route, blocked tunnel, `Local` policy without endpoint |
| Connects, then hangs with larger data | Large packets are lost | MTU black hole |
| Connects, then `connection reset by peer` | Something ended an open connection | The application, a sidecar, or lost connection tracking state |

ICMP is the protocol for error messages of the IP layer ([[11 - ICMP, Path MTU and Fragmentation]]).

**Two kinds of "refused".** The client program prints the same text, but a capture shows the difference:

| Packet that comes back | Sent by | Meaning |
|---|---|---|
| TCP segment with the flag RST | The pod's own kernel | The packet reached the pod. Nothing listens on that port, or only on `127.0.0.1` |
| ICMP "port unreachable" | A **node** | A rule said reject. For a cluster IP, kube-proxy found no usable endpoint |

The second row follows from three facts. kube-proxy writes a `REJECT` rule for a Service without endpoints ([[05 - kube-proxy and the Service Data Plane]]). The default answer of an iptables `REJECT`, and of an nftables `reject`, is an ICMP port-unreachable message. And Linux turns that message into "connection refused" while a TCP connection is being opened (`icmp_err_convert` in `net/ipv4/icmp.c`). So one capture in the client pod, with the filter `tcp or icmp`, tells you whether to look at the application or at the EndpointSlices.

### Find the hop

Send one kind of packet again and again, for example one request per second from the client pod. Then look for it at one point after another. The fastest order is not from left to right. Start in the middle, at the point that divides the path into two halves.

The addresses change on the way, so you must know what to look for at each point. This is one request from the client pod to `10.96.0.87:80`, for which kube-proxy chose the pod on `node-2`:

| Capture point | Request | Reply |
|---|---|---|
| `eth0` in the client pod, or the host end of its cable | `10.244.1.20:41000 > 10.96.0.87:80` | `10.96.0.87:80 > 10.244.1.20:41000` |
| `flannel.1` on `node-1` | `10.244.1.20:41000 > 10.244.2.7:8080` | `10.244.2.7:8080 > 10.244.1.20:41000` |
| `eth0` on `node-1` and on `node-2` | UDP `192.0.2.11 > 192.0.2.12:8472`, with the line above inside | UDP `192.0.2.12 > 192.0.2.11:8472` |
| `flannel.1` on `node-2`, and `eth0` in the pod `web` | `10.244.1.20:41000 > 10.244.2.7:8080` | `10.244.2.7:8080 > 10.244.1.20:41000` |

> [!info] How this table was made
> It is derived from the data path described in the files linked above, and was not captured. The "cable" is the veth pair, a pair of virtual interfaces with one end in the pod and one on the node.

Read the table as a list of tests:

- The cluster IP appears **only** on the client's side of the client's node. If you search for it on `node-2`, you find nothing, and that is correct.
- If `flannel.1` on `node-1` still shows `10.96.0.87`, the translation did not happen. Look at kube-proxy on `node-1`.
- If the reply reaches the client with the source `10.244.2.7:8080`, the translation was not reversed. The client does not know this connection and resets it.
- Do not use `cni0` to decide whether the translation happened. With the kernel module `br_netfilter`, the request is rewritten inside the bridge, before the capture point of `cni0` (derived from `br_input.c` and `br_netfilter_hooks.c`).

Always check the reply with the same care. A request that arrives and an answer that gets lost look exactly like a lost request to the client.

> [!tip] An empty capture proves something only if the point is on the path
> eBPF data paths can move a packet past a capture point. With Cilium's eBPF host routing, packets *for* a pod do not appear on the host end of its veth. Send a packet that must pass the point first, and check that you can see it.

### Rules about evidence

1. **Read counters twice.** A counter since boot proves nothing. The increase while you send test packets does.
2. **Test with the real protocol and port.** `ping` uses ICMP. Service rules do not match it, and the behaviour of NetworkPolicy for ICMP is undefined in the documentation.
3. **Test from a pod, not from a node.** A process on a node has another source address, passes other netfilter hooks, and is often exempt from policy.
4. **Rules decide about new connections, conntrack about existing ones.** Conntrack is the kernel's table of connections. After each change, test with a *new* connection. The same holds in reverse: an old connection that still works does not show that the rules are correct.
5. **Save before you change.** Restarting an agent or deleting a pod removes state that you may need.

## Evidence on a node

The following commands only read. On a node they need root, or a debugging pod as described below. Which one to use is given at each hop.

| Question | Command | How to read it |
|---|---|---|
| Is the interface there and up? | `ip -d -s link show dev cni0` | State, MTU, counters `errors` and `dropped` |
| Which host interface belongs to this pod? | `cat /sys/class/net/eth0/iflink` in the pod, then `ip link` on the node | The number is the index of the interface on the node |
| What would the node do with this packet? | `ip route get 10.244.2.7 from 10.244.1.20 iif cni0` | Interface and next hop. Without `from` and `iif` you get the answer for the node's *own* packets |
| Is the next hop's hardware address known? | `ip neigh show` | `FAILED` or `INCOMPLETE` is bad |
| Behind which bridge port is this pod? | `bridge fdb show br cni0` | One entry for each active pod |
| Behind which node is this tunnel address? | `bridge fdb show dev flannel.1` | `dst` must be the node's real address |
| What did conntrack record? | `conntrack -L -d 10.96.0.87` | See the next table |
| Is conntrack losing packets? | `conntrack -S` | `drop`, `insert_failed`. See "Conntrack" below |
| Which kernel counters moved? | `nstat -n; sleep 10; nstat` | `TcpExtIPReversePathFilter`, `IpFragFails`, `IpInAddrErrors`, `IpExtInNoRoutes` |
| Which rules exist, and do they match? | `iptables-save -c`, `nft list table ip kube-proxy` | See path 3 |
| Did the network card drop something? | `ethtool -S eth0` | Names depend on the driver |

All counters and tables belong to **one Linux network namespace**. Run the command inside the pod's namespace to see the pod's, and on the node to see the node's. [[18 - The Linux Packet Path]] lists every place where the kernel drops a packet, with the counter that moves and the *drop reason* that tracing shows.

**Reading a conntrack entry.** An entry has two halves: what the client sends, and what the reply must look like. The second half shows which endpoint was chosen.

| Entry for a connection to `10.96.0.87:80` | It proves |
|---|---|
| `SYN_SENT`, `[UNREPLIED]`, second half `src=10.244.2.7` | Translation works on this node. No answer has come back. Test the path to `10.244.2.7` |
| `[UNREPLIED]`, second half `src=10.96.0.87` | The packet passed **untranslated**. No rule knew this address and port at that moment |
| `ESTABLISHED`, `[ASSURED]` | Both directions passed this node. The network path works. Look at the application or at packet size |
| No entry, although the packet entered the node | A rule dropped or rejected it, or the plugin does not use the kernel's conntrack |

The last row follows from the code: the kernel puts an entry into the table only when the packet is about to leave or to be delivered (`__nf_conntrack_confirm`). A packet dropped in `FORWARD` leaves no entry.

## Path 1: pod to pod on one node

The simplest path, and the base of all others. The client `10.244.1.20` connects to `10.244.1.5:8080`, both on `node-1`. No Service, no tunnel, no second node. The mechanism is in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]].

| # | Hop | What can fail | Evidence | Command |
|---|---|---|---|---|
| 1 | Destination process | It does not listen, or only on `127.0.0.1`, or on another port | TCP reset at once | `ss -ltn` in the pod: the address must be `0.0.0.0`, `*`, `[::]` or the pod's address |
| 2 | Client pod | No address, no route, wrong route | An error in the client, nothing on the cable | `ip address`, `ip route get 10.244.1.5` in the pod |
| 3 | Neighbour lookup in the client | No answer to the ARP request | Entry `INCOMPLETE` or `FAILED` | `ip neigh show` in the pod |
| 4 | Cable to the host | The host end is down, or not a port of the bridge | Packets leave `eth0` in the pod and do not appear on the node | `bridge link show`, `ip -s link` on the node |
| 5a | Bridge | No entry for the destination, or the port is blocked | The frame appears on one port and not on the other | `bridge fdb show br cni0` |
| 5b | Host routing, in designs without a bridge | No host route for the destination pod, or forwarding is off | No output interface `cali...` or `lxc...` for the address | `ip route get`, `sysctl net.ipv4.ip_forward` |
| 6 | Policy | A NetworkPolicy blocks egress of the client or ingress of the destination | Timeout. The packet is on the client's cable and not on the destination's | See "NetworkPolicy drops" |

ARP is the protocol that finds the hardware address for an IPv4 address ([[05 - ARP and Neighbor Discovery]]).

Three readings save time here:

- **Same-node traffic works while everything else fails.** On a bridge this traffic is *switched*, not routed. It needs neither `ip_forward` nor any route. So it proves little about the node's routing.
- **A pod with `hostNetwork: true` is not on this path.** It has the node's address. A test from it is a test from the node.
- **A new pod fails for a moment and then works.** Policy and addresses are programmed after the pod starts. With Calico, an interface that the agent does not know yet is dropped on purpose ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]).

If the pod has no address at all, the fault is earlier, when the sandbox was built: see "A plugin that is not ready on one node".

## Path 2: pod to pod across nodes

Now the client `10.244.1.20` on `node-1` connects to `10.244.2.7:8080` on `node-2`. If path 1 works on both nodes and path 2 fails, the fault is in the tables between the nodes, or in the network that carries them.

```mermaid
flowchart LR
  A["Client pod"] --> B["cni0, node-1"] --> C["flannel.1, node-1"] --> D["eth0, node-1"]
  D --> E["Network: UDP 8472"] --> F["eth0, node-2"] --> G["flannel.1, node-2"] --> H["cni0, node-2"] --> I["Pod web"]
```

| # | Hop | What can fail | Evidence | Command |
|---|---|---|---|---|
| 1 | Forwarding on `node-1` | `ip_forward` is 0, or a rule in `FORWARD` drops | Packet on the cable, not on `flannel.1`. `IpInAddrErrors` or `IpExtInNoRoutes` rises if forwarding is off | `sysctl net.ipv4.ip_forward`, `iptables-save -c -t filter` |
| 2 | Route to the remote range | Missing or stale | `ip route get` answers with the default route | `ip route show 10.244.2.0/24` |
| 3 | Tunnel tables on `node-1` | Neighbour or forwarding entry missing, or it points to an old node address | Inner packet on `flannel.1`, no outer packet on `eth0`, or one to a wrong node | `ip neigh show dev flannel.1`, `bridge fdb show dev flannel.1` |
| 4 | Network between the nodes | UDP 8472 or IP protocol 4 is blocked, or the cloud drops packets with pod addresses | Outer packet leaves `node-1`, does not arrive on `node-2` | `tcpdump -ni eth0 'host 192.0.2.12 and udp port 8472'` on both nodes |
| 5 | Removal of the outer header on `node-2` | Another port or network identifier, or a second plugin uses the same port | Outer packet arrives on `eth0`, nothing on `flannel.1` | `ip -d link show flannel.1` on both nodes |
| 6 | Delivery on `node-2` | Local route, bridge, reverse-path filter, ingress policy | Packet on `flannel.1`, not on the pod's cable | Path 1 on `node-2`, `nstat` |
| 7 | The way back | Any of the above, from `node-2` to `node-1` | Reply leaves the pod and is lost | The same table in reverse |

**Compare the two remote endpoints.** `10.244.2.7` is on a node in the same subnet, `10.244.3.9` is behind a router. That difference is a test:

| `10.244.2.7` (same subnet) | `10.244.3.9` (other subnet) | Points to |
|---|---|---|
| Works | Fails | A router that does not know pod addresses (plain routes, BGP only between nodes), or a firewall between the subnets |
| Fails | Fails | The tunnel port or protocol, `node-1` itself, or policy |
| Fails | Works | `node-2`, or its entries on `node-1` |

**First check that the nodes reach each other.** If `node-1` cannot reach `node-2` at `192.0.2.12`, no pod network can work. But the reverse proves little: nodes that answer each other's `ping` can still have a blocked UDP port 8472.

**The TTL of the arriving packet** (time to live, a counter that each router lowers) tells you how often it was routed. [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] has the table of expected values.

The agent of the plugin writes these tables, so its log and state come next:

| Plugin | Is the peer known? | Is the agent healthy? |
|---|---|---|
| Flannel v0.29.0 | Annotations `flannel.alpha.coreos.com/public-ip` and `backend-data` on the *other* Node | Log of the pod in `kube-flannel` |
| Calico v3.33.1 | `calicoctl node status` on the node shows each BGP peer. With VXLAN there are no peers: look at `ip route` | `kubectl get tigerastatus`, readiness of `calico-node` |
| Cilium v1.20.6 | `cilium-dbg bpf ipcache list`: address, identity, tunnel endpoint | `cilium-dbg status --verbose` |

BGP is the routing protocol that some plugins use between nodes and routers. Calico's documentation states the typical picture: if containers on one host reach each other and the internet, but not containers on other hosts, the BGP configuration is the probable cause.

Cilium brings a tool for exactly this path. `cilium-health status --verbose`, run in an agent pod, shows the result of periodic probes to every node *and* to a small endpoint on every node. If the node answers and its endpoint does not, the tunnel or the routing is broken, not the network below.

## Path 3: pod to Service

The client connects to `10.96.0.87:80`. This adds two things to the paths above: a **choice** of endpoint, and a **translation**. Both happen on the *client's* node, for the first packet of the connection ([[05 - kube-proxy and the Service Data Plane]]).

Before anything else, connect to each endpoint directly, from the same client pod: `10.244.1.5:8080`, `10.244.2.7:8080`, `10.244.3.9:8080`.

- **One of them fails:** it is not a Service problem. Go to path 1 or 2 with that address.
- **All work, the cluster IP fails:** continue here.

| # | Hop | What can fail | Evidence | Command |
|---|---|---|---|---|
| 1 | Service object | Wrong port, wrong protocol, no cluster IP | `spec.ports` does not contain what the client uses | `kubectl -n shop get service web -o yaml` |
| 2 | EndpointSlices | No endpoint, none `ready`, port missing | "refused" through ICMP. The section "EndpointSlices without ready endpoints" | `kubectl -n shop get endpointslices -l kubernetes.io/service-name=web -o yaml` |
| 3 | Rules on the client's node | kube-proxy does not run or does not sync | Rules missing, or endpoints in the rules differ from the slices | See below |
| 4 | Translation of the first packet | Packet does not meet the rules | Cluster IP visible on `flannel.1` or on `eth0` of the node | `conntrack -L -d 10.96.0.87` |
| 5 | Path to the chosen pod | As in path 1 or 2 | `[UNREPLIED]` with that endpoint in the second half | Path 1 or 2 |
| 6 | Reply passes the same node's conntrack | On a bridge the reply can take a shortcut | Reply reaches the client with the pod's address as source | Capture in the client pod |

### Compare the rules with the API

The question for hop 3 is not "does kube-proxy run?" but "does this node have the *current* endpoints?".

```bash
# Which mode is active on this node?
curl -s http://127.0.0.1:10249/proxyMode

# What the API says
kubectl -n shop get endpointslices -l kubernetes.io/service-name=web \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}{"\t"}{.conditions}{"\n"}{end}'

# iptables mode: what the node has
iptables-save -c -t nat | grep 'shop/web:http'
iptables-save -c -t filter | grep 'shop/web:http'

# nftables mode: what the node has
nft list map ip kube-proxy service-ips
nft list map ip kube-proxy no-endpoint-services
nft list table ip kube-proxy | grep -A4 'chain service-.*shop/web/tcp/http'
```

What you should find in each mode:

| | `iptables` mode | `nftables` mode |
|---|---|---|
| Dispatch to the Service | Rule in `KUBE-SERVICES` for `10.96.0.87` | Element in the map `service-ips` |
| Choice of endpoint | Chain `KUBE-SVC-67NZLRHBNDSAWJRO` | Chain `service-KHN6ECMT-shop/web/tcp/http` |
| Endpoint | Chains `KUBE-SEP-...`, each with one `DNAT` | Entries of the map inside the `dnat` rule |
| No usable endpoint in the cluster | `filter` rule with the comment `shop/web:http has no endpoints`, target `REJECT` | Element in `no-endpoint-services` with `goto reject-chain` |
| Endpoints exist, but a `Local` policy excludes this node | Comment `shop/web:http has no local endpoints`, target `DROP` | Element with `drop` |
| Wrong port on a valid cluster IP | No rule. The packet follows the node's normal routes, usually into a timeout | Rejected by `cluster-ips-check` |

DNAT is destination network address translation, the rewriting of the destination ([[15 - NAT, Firewalls and Middleboxes]]).

**Counters.** With `-c`, `iptables-save` prints packets and bytes in front of each rule. In the `nat` table they count *connections*, because only the first packet of a connection passes it. Open ten new connections and see which `KUBE-SEP-` chain grows. In `nftables` mode, kube-proxy's rules for Services carry **no counters** (derived from `pkg/proxy/nftables/proxier.go`; the only named counters are for rejected node ports on localhost). There you trace packets instead.

> [!example] Trace one client through nftables
> This adds a table of your own, in front of all others, and marks matching packets for tracing. It changes the node, so remove it afterwards with `nft delete table ip debugtrace`. The priority -350 lies before connection tracking and before kube-proxy.
>
> ```text
> table ip debugtrace {
>   chain pre {
>     type filter hook prerouting priority -350; policy accept;
>     ip saddr 10.244.1.20 ip daddr 10.96.0.87 tcp dport 80 meta nftrace set 1
>   }
> }
> ```
>
> `nft monitor trace` then prints every rule that a marked packet meets, in all nftables tables, up to the verdict. Rules made by the `iptables-nft` variant are included, because they are nftables rules too. Rules of `iptables-legacy` are not.

With an eBPF replacement for kube-proxy, none of this shows anything. The equivalents are `cilium-dbg service list` and `cilium-dbg bpf lb list` for Cilium, and `calico-node -bpf nat dump` for Calico, each run in the agent's pod on the *client's* node. Socket-level translation also means that no packet ever carries the cluster IP.

### Hop 6: the reply that skips the translation

If pods hang on a Linux bridge, a reply from a pod on the *same* node goes directly over the bridge to the client. It never meets conntrack, and it keeps the source `10.244.1.5:8080`. The repair is the kernel module `br_netfilter` with `net.bridge.bridge-nf-call-iptables = 1`.

The signature is unmistakable once you know it: the Service fails **only** for clients on nodes that have an endpoint, and only for the share of connections that choose the local one. Direct connections to the pod work.

> [!warning] This applies to nftables mode too
> kube-proxy's `nftables` mode creates no table in the `bridge` family, so it does not see the bridged reply either (derived from the proxier, see [[05 - kube-proxy and the Service Data Plane]]). A switch from `iptables` to `nftables` mode does not remove the need for `br_netfilter` on a bridge.

A pod that reaches every endpoint of its own Service except itself has the related *hairpin* problem, which is fixed in the CNI configuration. The same file and [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] explain it.

## Path 4: pod to the outside

The client pod connects to `203.0.113.80:443`. On the way out, the node normally replaces the pod's address by its own. This is *masquerade*, a form of source NAT.

| # | Hop | What can fail | Evidence | Command |
|---|---|---|---|---|
| 1 | Name | DNS for external names is a separate path | Error or delay before any connection | Path 6 |
| 2 | Policy | Egress policy | Timeout, nothing on the node's `eth0` | "NetworkPolicy drops" |
| 3 | Route on the node | No default route. Or the destination overlaps with the pod or Service range, so the packet goes to a pod | `ip route get` shows `cni0` or `flannel.1` for an outside address | `ip route get 203.0.113.80 from 10.244.1.20 iif cni0` |
| 4 | Masquerade | Missing, or the destination is on the list of exceptions | On `eth0`, the source is still `10.244.1.20` | `tcpdump -ni eth0 'host 203.0.113.80'` |
| 5 | Free source port | All ports towards one destination are in use | Only this destination fails, `insert_failed` rises | "Source port exhaustion" |
| 6 | Network of the cloud or company | Firewall, NAT gateway, security group, source check | Packet leaves `eth0` with the node's address, nothing comes back | Their flow logs, and the same test from the node |
| 7 | Reply | Comes back to another node or interface | `[UNREPLIED]` in conntrack although the server answered | "Asymmetric routes" |

**The source address on `eth0` is the test that divides this path.** If it is the node's address `192.0.2.11`, Kubernetes has finished its part, and the rest is an ordinary network problem of that node. If it is the pod's address, look at the masquerade rules, unless your network is meant to see pod addresses.

Each plugin defines "outside" in its own way, and this explains a common surprise: one internal network is not reachable and the internet is. Either the plugin does not masquerade for that network and it has no route back to the pods, or its range overlaps with yours. The table of exceptions per plugin is in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]].

Then repeat the test **from the node itself**. If the node fails too, it is not a pod network problem. If the node works and the pod fails, the difference lies in hops 2 to 5.

## Path 5: outside to a Service

The client `203.0.113.50` connects to `192.0.2.11:30080`, or to a load balancer that forwards to it. The first question divides the path in half: **do the packets arrive at a node?**

```bash
tcpdump -ni eth0 'tcp port 30080 and host 203.0.113.50'
```

If the load balancer delivers packets for its own address, filter on that address and the Service port instead. If it opens connections of its own, filter on the load balancer's addresses. If nothing arrives, the fault is in the load balancer, its health checks, its announcement or a firewall. [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] covers all of these.

If packets do arrive, the traffic policy decides what to look for.

### With `externalTrafficPolicy: Cluster`

The default. The node may forward to any endpoint, and it replaces the client's address so that the reply comes back through it.

| # | Hop | What can fail | Evidence |
|---|---|---|---|
| 1 | Node port rule | kube-proxy does not listen on this address of the node. In `nftables` mode, only the primary address by default | Works on one address of the node, not on another. `nft list set ip kube-proxy nodeport-ips` |
| 2 | Host firewall | Drops new connections to the port. In `nftables` mode kube-proxy cannot bypass a local firewall | Packet on `eth0`, counter of the firewall's rule rises |
| 3 | Translation and masquerade | As in path 3 | `conntrack -L -p tcp --orig-port-dst 30080` shows endpoint and new source |
| 4 | Path to the pod | As in path 2, but with a *node* as the source | Look for `192.0.2.11`, or the node's tunnel address `10.244.1.0`, **not** for `203.0.113.50` |
| 5 | Ingress policy of the pod | A rule for the client's address does not match, because the pod's side sees a node | Works when the endpoint is on the receiving node, fails otherwise |

### With `externalTrafficPolicy: Local`

The node uses only its own endpoints and keeps the client's address.

| # | Hop | What can fail | Evidence |
|---|---|---|---|
| 1 | Local endpoint | None on this node: the packet is dropped, by design | Timeout. `has no local endpoints` with a rising counter (`iptables`), or `drop` in `no-endpoint-nodeports` (`nftables`) |
| 2 | Health check | The load balancer sends to such nodes because it does not use, or cannot reach, `healthCheckNodePort` | `curl -i http://192.0.2.11:<healthCheckNodePort>/healthz` must give 200 with a ready local endpoint, 503 without |
| 3 | `FORWARD` policy | The first packet has no masquerade mark, so a default of `DROP` can stop it in `iptables` mode | Works with `Cluster`, fails with `Local` on a node that *has* an endpoint |
| 4 | Reply | Leaves by the node's own route to `203.0.113.50`, which may not be the way the request came | Reply visible on another interface, or dropped by a filter on the way |

> [!tip] One test separates the two
> Connect to the node port of **each** node in turn. With `Local`, exactly the nodes with a ready endpoint must answer. With `Cluster`, all must. Any other pattern is a finding.

**A test from inside does not count.** For a pod, or for the node itself, kube-proxy shortcuts the external address and ignores the `Local` policy. So `curl` from a node can succeed while every outside client fails.

If the Service belongs to an ingress controller or a gateway, there are *two* connections: client to proxy, and proxy to pod. Test each one alone. The second is path 3 or 2 with the proxy's pod as the client. See [[08 - Ingress]] and [[09 - The Gateway API]].

## Path 6: DNS

A DNS lookup is path 3 with UDP (the User Datagram Protocol, which has no connections and does not repeat lost packets), to the Service `kube-dns`, plus rules about names. The whole mechanism is in [[07 - Cluster DNS and Service Discovery]], which also has a decision tree for names.

**Ask for one exact name, with a dot at the end.** This removes the search list from the problem:

```bash
dig +tries=1 +time=2 web.shop.svc.cluster.local. A
```

| Answer | It proves | Go to |
|---|---|---|
| The address `10.96.0.87` | DNS works for this name. If the application still fails, the short name or the search list is the difference | `/etc/resolv.conf`, `getent ahosts web` |
| `NXDOMAIN` | A server answered: the name does not exist | Service, namespace, spelling. For a headless Service: ready endpoints |
| `NOERROR` without an address | The name exists, but not with this record type | Normal for AAAA in an IPv4 cluster |
| `SERVFAIL` or `REFUSED` | CoreDNS was reached and has a problem | Its log, the upstream servers |
| Timeout | Packets are lost | The hop table below |

| # | Hop | What can fail | Evidence |
|---|---|---|---|
| 1 | `/etc/resolv.conf` in the pod | Points to the node's servers: `dnsPolicy: Default`, or host network without `ClusterFirstWithHostNet` | `nameserver` is not `10.96.0.10` |
| 2 | Egress policy | DNS is not allowed, or only on UDP | All names time out in this pod, not in others. Or only large answers fail |
| 3 | Node cache, if you use NodeLocal DNSCache | The process was killed and its rules remain | All pods of **one node** time out |
| 4 | Service `kube-dns` | Path 3: rules, endpoints, conntrack | `dig @<address of a CoreDNS pod>` works, `dig @10.96.0.10` does not |
| 5 | CoreDNS pod | Not ready, overloaded, on an unreachable node | `dig @<pod>` fails for one pod and works for the other: a share of lookups times out |
| 6 | Upstream server | Slow or unreachable from the nodes with CoreDNS | Cluster names work, external names fail |
| 7 | TCP | Port 53 TCP blocked | Small answers work, `dig +tcp` fails |

The query to each CoreDNS pod *by address*, from the failing pod, is the test that divides this path. It removes the Service and leaves the pod network.

**What CoreDNS writes.** The plugin `errors` is on by default. Each failed query gives one line with the result code, the name, the type and the cause. This is the form from the plugin's source and README, with addresses of the example:

```text
[ERROR] plugin/errors: 2 api.example.com. A: read udp 10.244.2.3:40112->192.0.2.53:53: i/o timeout
```

The code `2` is `SERVFAIL`. The two addresses name the hop: the CoreDNS pod, and the upstream server that did not answer. So this line is about path 4 *from CoreDNS*, not about the client.

To see all queries, add the plugin `log`. Its default format is:

```text
{remote}:{port} - {>id} "{type} {class} {name} {proto} {size} {>do} {>bufsize}" {rcode} {>rflags} {rsize} {duration}
```

If a query that you send never appears in the log of *any* CoreDNS pod, it was lost before CoreDNS. If it appears with an answer and the client still times out, the reply was lost. Remove `log` afterwards, because it writes one line per query.

A lookup that sometimes takes about 5 seconds means one lost packet: 5 seconds is the resolver's default timeout.

## Causes that cut across the paths

Each of these can appear on several paths. Learn the signature first: it tells you when to think of the cause at all.

### MTU and fragmentation black holes

**Signature:** connections open, small requests work, large answers or uploads hang. Often only across nodes, or only across one link.

The MTU (maximum transmission unit) is the largest IP packet that an interface sends. A tunnel adds bytes to each packet, 50 for VXLAN over IPv4. If the pod's MTU does not leave room for them, full-size packets are too large *behind* the node. If the message that says so never reaches the sender, large packets vanish.

| Evidence | Command |
|---|---|
| Largest size that passes with "do not fragment" set | `ping -M do -s 1422 10.244.2.7`. The payload plus 28 bytes is the packet size, here 1450. Between *nodes* first, then between pods |
| MTU of the pod, on the interface and on the route | `ip link show eth0` and `ip route` in the pod. Cilium in tunnel mode keeps the full value on the interface and sets the smaller one on the route |
| Segment size that each side announces | Option `mss` in the first two packets of a TCP capture. With IPv4 it is the MTU minus 40 |
| The node itself refused a packet as too large | `IpFragFails` in `nstat` on the node, and an ICMP "fragmentation needed" message towards the pod |
| Same segment sent again and again | A capture at the sender, `retrans` in `ss -ti` |

A policy or firewall that blocks ICMP can turn a harmless MTU difference into a black hole. If `ping` is blocked by policy, use the TCP evidence instead. The arithmetic for each plugin, and why some mistakes heal themselves, is in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]. The general mechanism is in [[11 - ICMP, Path MTU and Fragmentation]].

The fix is the MTU in the plugin's configuration. Pods that already run keep the old value until they are replaced.

> [!warning] Captures inside a host show giant packets
> TCP packets far above the MTU in a capture are normal. The network card splits them later. This is not an MTU problem.

### Asymmetric routes and reverse-path filtering

**Signature:** the request arrives and the server answers, but the client gets nothing. Or packets arrive on an interface and disappear before any rule sees them. Typical on nodes with several network interfaces.

Two mechanisms are behind this:

1. **State is on one machine only.** The node that translated a connection is the only one that can reverse it. If the reply takes another way, the client gets a packet from an address that it never contacted. Stateful firewalls on the way have the same problem.
2. **Reverse-path filtering.** The kernel looks up the *source* address of an arriving packet in its routing table. In strict mode (`rp_filter = 1`) it drops the packet if the best route back leads through another interface. In loose mode (`2`) it drops only if no route exists at all. The kernel's default is 0, but the kernel documentation notes that some distributions switch it on at boot.

| Evidence | Command |
|---|---|
| The counter of this check rises | `nstat -asz TcpExtIPReversePathFilter` |
| Which mode is active? | `sysctl net.ipv4.conf.all.rp_filter net.ipv4.conf.eth1.rp_filter`. **The larger of the two values counts** |
| Which way would a reply take? | `ip route get 203.0.113.50`, and `ip rule list` for policy routing |
| Log line `martian source` in the kernel log | Only if `log_martians` is on |

A capture shows the packet on the interface, because the capture point is before the check. Then it is in no later capture and in no rule counter.

Fix the route if you can. If the asymmetry is intended, use loose mode on that interface. Cilium, for example, sets loose mode on the interface of the default route in AWS ENI mode, and warns that direct server return might not work with strict mode on a node with several devices. [[12 - IP Forwarding and Route Lookup]] explains the check.

### NetworkPolicy drops

**Signature:** a timeout, not a refusal. Independent of packet size. Depends on *who* connects: another pod with other labels, or another namespace, gets through.

Work in two steps: first predict from the objects, then prove with the plugin. [[10 - Network Policies]] shows how to evaluate a connection by hand. Remember three points while you do it. Both ends must allow the connection. The rule must name the *pod's* port (8080), not the Service's (80). And the plugin's own policy kinds count too.

Kubernetes cannot tell you that a policy dropped something, because NetworkPolicy has no status and causes no event. The proof comes from the plugin:

| Plugin family | How to prove a drop |
|---|---|
| No enforcement, for example Flannel alone | It cannot be a NetworkPolicy. Look elsewhere |
| Calico, `iptables` | `iptables-save -c -t filter`: chains `cali-fw-<interface>` for packets *from* the pod and `cali-tw-<interface>` for packets *to* it. The counter of the rule with the comment `End of tier default. Drop if no policies passed packet` rises with your test |
| Calico, any data plane | Flow logs in Whisker (tech preview), or a temporary Calico policy rule with `action: Log`. In `iptables` mode the kernel log then has lines with the prefix `calico-packet` |
| Calico, `nftables` | Tracing with `nft monitor trace`, as shown in path 3, through the table `calico` |
| Calico, eBPF | `calico-node -bpf counters dump --iface=<interface>`, row "Dropped by policy" |
| Cilium | `hubble observe --verdict DROPPED --pod shop/web-abc`, or `cilium-dbg monitor --type drop` on the node of the pod. The reason is `Policy denied`, or `Policy denied by denylist` |
| Any, without tools | The packet is on the cable of the source pod and never on the cable of the destination pod, on one node. This shows a drop between them, not its author |

Egress is enforced on the source's node and ingress on the destination's node. Run the tool on the right one, or on both.

**Do not delete policies to test.** You open the traffic for everybody, open connections may keep working afterwards, and you learn only that *some* policy was involved. An additional policy that allows exactly your test connection is a better experiment.

### Conntrack: table full, and races

**Signature of a full table:** on one busy node, *new* connections fail at random, to all destinations, while existing ones continue.

| Evidence | Command |
|---|---|
| `nf_conntrack: table full, dropping packet` | Kernel log of the node |
| Used entries near the maximum | `sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max` |
| Column `drop` rises | `conntrack -S`, or `/proc/net/stat/nf_conntrack` (hexadecimal, one line per CPU) |
| Who fills it? | `conntrack -L` grouped by protocol, state and destination |

The limit counts entries for each Linux network namespace, but the maximum is one value for the whole node. A pod with a sidecar proxy tracks its connections inside its *own* namespace too. If that table is full, the message is `nf_conntrack: table full in netns <number>, dropping packet`, and the node's own count looks harmless (derived from `nf_conntrack_core.c`). The size of the table and how to raise it are in [[04 - Node Operating System, Kernel and Runtime Setup]].

**Signature of a race:** single packets are lost although the table is nearly empty. Mostly UDP, mostly DNS, visible as delays of about 5 seconds.

Two packets that open the same connection at the same moment, on two CPUs, both create an entry, and one of them collides at the end. Current kernels repair most of these cases for UDP. The counters tell the difference:

| Column in `conntrack -S` | Meaning in Linux v7.4 |
|---|---|
| `clash_resolve` | A collision was repaired. No packet was lost |
| `insert_failed` | A collision could not be repaired. **The packet was dropped** |
| `drop` | No entry could be created, for example because the table is full. **The packet was dropped** |
| `early_drop` | An older entry was thrown out to make room. The table is, or was, full |
| `invalid` | Packets that belong to no known connection. A few are normal |

Older kernels count some of these differently. The mechanism for DNS is explained in [[07 - Cluster DNS and Service Discovery]].

Cilium and Calico's eBPF mode keep their own tables. There the reason is `CT: Map insertion failed` in Cilium's drop events, or "failed to create conntrack" in Calico's counters.

### Stale UDP entries

**Signature:** after a pod was replaced, *one* long-running UDP sender loses everything. A new sender works. A restart of the sender "fixes" it.

Each packet of such a sender refreshes its conntrack entry, so the entry never expires and still points to the old pod.

```bash
conntrack -L -p udp -d 10.96.0.200
```

If the second half of the entry names an address that is in no EndpointSlice of the Service, the entry is stale. kube-proxy removes such entries after each successful sync that changed a UDP Service. So a stale entry that stays means one of the gaps described in [[05 - kube-proxy and the Service Data Plane]]: a node port whose Service had no serving endpoint, a failed sync, SCTP, or a table on another machine. `kubeproxy_conntrack_reconciler_deleted_entries_total` shows whether the cleanup works at all. Repair one flow with `conntrack -D` and exactly the filter that you used to list it.

### Source port exhaustion

**Signature:** connections to *one* external address and port fail or are slow to open. Other destinations work from the same node. It appears under load and disappears by itself.

When a node masquerades, all pods share its address. A connection is identified by protocol, both addresses and both ports. For one destination `203.0.113.80:443` and one node address, only the source port is left, and the kernel takes it from 1024 to 65535: 64,512 values (`nf_nat_core.c`).

If the kernel finds no free port, it does not refuse. It keeps a port that is in use, and the packet is dropped at the end as a collision. So **the counter is `insert_failed`, and there is no log line.** For the same reason the problem begins before the last port is gone. Worked example 3 calculates it.

| Evidence | Command |
|---|---|
| Number of entries to this destination | `conntrack -L -p tcp -d 203.0.113.80 --dport 443` and count the lines |
| Their states | Many in `TIME_WAIT` means short connections. The entry stays for 120 s by default |
| `insert_failed` rises with the failures | `conntrack -S` |

The best fix is to reuse connections in the application. Otherwise spread the clients over more nodes, or give them more source addresses. A NAT gateway of a cloud provider has a limit of its own, with its own metrics. Both can be the cause.

The same limit applies *inside* the cluster to node ports with `externalTrafficPolicy: Cluster`: there, one node address and one pod address and port share the 64,512 ports.

### Missing kernel modules and settings

**Signature:** it worked until a reboot, a new node image or a security update. All pods of the affected nodes, no other nodes.

| Missing | What breaks | Check |
|---|---|---|
| `net.ipv4.ip_forward = 1` | Everything that is routed: other nodes, outside, Services on a bridge. Same-node traffic on a bridge still works | `sysctl net.ipv4.ip_forward` |
| `net.ipv6.conf.all.forwarding = 1` | The same for IPv6 only | `sysctl net.ipv6.conf.all.forwarding` |
| `br_netfilter`, or its setting is 0 | Services with an endpoint on the client's own node, on a bridge | `lsmod`, `sysctl net.bridge.bridge-nf-call-iptables` |
| `vxlan`, `wireguard` | The tunnel device does not exist. The agent's log says so | `ip -d link` |
| `nf_conntrack` not loaded at boot | kube-proxy can fail at start | Its log |

A later file in `sysctl.d` can undo your setting. [[04 - Node Operating System, Kernel and Runtime Setup]] shows how to find who changed it. The kernel documentation calls `br_netfilter` a legacy feature, and some distributions no longer ship it, so a new image can take it away.

### A plugin that is not ready on one node

**Signature:** new pods on one node stay in `ContainerCreating`. Pods that already run there usually keep working, because the agent is not in the path of packets.

There are two different states:

| State | What you see | Meaning |
|---|---|---|
| The runtime says that the network is not ready | Node `Ready: False`. The message contains `container runtime network not ready: NetworkReady=false reason:NetworkPluginNotReady`. Pods get the event `NetworkNotReady` with `network is not ready: ...` | No valid CNI configuration, or the plugin reports an error. `cni plugin not initialized` is containerd's text for "no configuration loaded" |
| The network counts as ready, but the plugin fails for a pod | Node `Ready: True`. Pods get `FailedCreatePodSandBox` | The configuration exists. The agent is down, or no address is free. The *end* of the message names the cause |

CNI, the Container Network Interface, is the contract between the runtime and the plugin. `crictl info` on the node shows the configuration that is really loaded. The agent's pod uses the host network, so it can run and write logs even now. Start with `kubectl get pods -A -o wide --field-selector spec.nodeName=<node>`. The causes one by one are in [[01 - The Network Model and CNI]].

What a dead agent does to *running* pods depends on the product: BGP routes can be withdrawn, and DNS rules with a proxy in the agent stop. The table is in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

### kube-proxy that does not sync

**Signature:** old Services work and new ones do not, from one node. Or a share of connections goes to pods that no longer exist, and the share grows with each rollout.

The rules stay in the kernel when kube-proxy stops. Nothing breaks at once, and the node drifts away from the API.

| Evidence | What it tells you |
|---|---|
| The rules differ from the EndpointSlices | The proof. See path 3 |
| `curl -s http://127.0.0.1:10256/livez` gives 503 | A change has waited longer than two sync periods (60 s by default) |
| `kubeproxy_sync_proxy_rules_last_queued_timestamp_seconds` much newer than `..._last_timestamp_seconds` | The same, as metrics |
| Log: `Sync failed`, `Failed to execute iptables-restore`, `nftables sync failed` | The kernel refused the rules |
| Log: `Not syncing iptables until Services and Endpoints have been received from master` (at verbosity 2) | It has never received the complete lists since its start: connection or permission |

> [!warning] A healthy kube-proxy can have old rules
> Derived from `pkg/proxy/healthcheck/proxy_health.go`. The health check asks only whether a *received* change is waiting too long. If kube-proxy has lost its connection to the API server, it receives nothing, so nothing waits, and both `/livez` and `/healthz` answer 200. In a healthy answer the field `lastUpdated` is the time of your request, not of the last sync. Only the comparison with the API shows this state.

### EndpointSlices without ready endpoints

**Signature:** `connection refused` at once through ICMP, from **every** node. With a headless Service: `NXDOMAIN`.

| What the slices show | Cause |
|---|---|
| No addresses | The selector matches no pod in this namespace, or the pods have no address yet |
| Addresses with `ready: false` | The readiness probe fails. Go to [[04 - Troubleshooting Workloads]] |
| `ready: false`, `serving: true`, `terminating: true` | The pod is shutting down. If only such endpoints exist, kube-proxy still uses them |
| Ready addresses, but `ports` is empty or lacks the port | The named `targetPort` matches no container port |
| Ready addresses of pods that do not exist | Nobody updates the slices: a slice without its controller, or kube-controller-manager is down |

If the controller cannot write, the Service has the warning event `FailedToUpdateEndpointSlices` with the error of the API server. The conditions and the controller are explained in [[04 - Services and EndpointSlices]].

`kubectl get endpointslices` lists addresses that are *not* ready without marking them. Use `-o yaml`.

### A mesh sidecar in the path

**Signature:** results that contradict each other. A TCP connection opens although nothing listens on the port. Errors have a format that your application does not produce.

A sidecar is a proxy container in the same pod. Rules inside the pod's network namespace redirect every TCP connection to it ([[11 - Service Mesh]]). Three consequences for your tests:

- **"Connected" means connected to the proxy.** The proxy accepts first and connects to the real destination afterwards. Test with a complete request, not with a TCP connect.
- **A debug container in the pod is redirected as well**, because it shares the namespace. The exception is the user ID of the proxy, 1337 for Istio and 2102 for Linkerd: a process with this ID bypasses the proxy.
- **On the network between pods you see other ports.** Ambient mode of Istio uses TCP 15008, Linkerd uses 4143. A NetworkPolicy that allows only 8080 then blocks all traffic, as a timeout.

Look for a proxy under `initContainers` as well as under `containers`. Then send the same request from a pod outside the mesh, straight to the pod address. If that works, the network is fine and the fault is in the mesh.

### Neighbour table overflow

**Signature:** on nodes in very large flat networks, or with very many pods on one bridge, *some* destinations fail at random. The kernel log says `neighbor table overflow!`.

The kernel keeps at most `net.ipv4.neigh.default.gc_thresh3` learned entries, 1024 by default. Raise the three `gc_thresh` values on such nodes. Permanent entries, such as those that Flannel writes for its tunnel, do not count.

## Node-local or cluster-wide

Run the same test from a pod on two nodes, and towards endpoints on two nodes. Four results are enough to find the region of the fault.

| Pattern | Look at |
|---|---|
| Fails from one *client* node, to every destination | That node: forwarding, conntrack table, agent, kube-proxy |
| Fails from one client node, only through Services | kube-proxy on that node |
| Fails from one client node, only for names | Node-local DNS cache, or the rules for `kube-dns` on that node |
| Fails to one *destination* node, from everywhere | That node: tunnel, routes, firewall, agent. Or its entries on the others |
| Fails to one pod, from everywhere | The pod, or an ingress policy on it |
| Fails for one Service, from everywhere | EndpointSlices, ports, policy |
| Fails for all *new* Services, from everywhere | kube-controller-manager (slices are not written), or every kube-proxy has lost the API server |
| Fails between two groups of nodes | Firewall or router between them, BGP session, different plugin versions or backends |
| All nodes, all pods, since one moment | What changed then: plugin upgrade, firewall, cloud route table, a cluster-wide policy |
| New pods fail everywhere, old ones work | Address pool, plugin's datastore, API server |
| Names fail everywhere, addresses work | CoreDNS, its Service, its upstream servers |

A node that is broken while the others work is good news: you have a correct example beside it. Compare the two nodes command by command: `sysctl`, `lsmod`, `ip rule`, `ip route`, the versions of the kernel and of the agent.

For faults of the node or the control plane itself, continue with [[06 - Troubleshooting Clusters and Nodes]].

## Tools inside the cluster

You need two viewpoints: inside the pod's network namespace, and on the node. The forms of `kubectl debug` and all its profiles are explained in [[04 - Troubleshooting Workloads]]. This section covers only what matters for the network.

### An ephemeral container in the pod

An ephemeral container is added to a *running* pod and shares its Linux network namespace. So it has the same address, routes, `/etc/resolv.conf` and policies. No other test is as close to what the application sees.

```bash
kubectl -n shop debug -it web-abc --image=registry.example.com/nettools:1.0 --profile=netadmin
```

| Good to know | Detail |
|---|---|
| It shares the network, not the process list | Add `--target=<container>` to see the processes of one container |
| It cannot be removed | It stays in the Pod until the Pod is deleted |
| Static pods do not support it | Use the node instead |
| A *copy* made with `--copy-to` is another pod | It has another address and normally none of the original labels. Then no Service sends to it, and no policy that selects by label applies. It is wrong for network tests |
| Added capabilities need root | If the pod sets `runAsUser` to another user, `NET_RAW` from the profile has no effect |

### A pod on the node

```bash
kubectl debug node/node-1 -it --image=registry.example.com/nettools:1.0 --profile=sysadmin
```

This creates a pod on that node in the node's network, process and IPC (inter-process communication) namespaces. It tolerates all taints. With the profile `sysadmin` it is privileged, and the node's filesystem is mounted at `/host`.

From there you can enter the network namespace of any pod and use the tools of your own image:

```bash
# On the node: find the process of a container, then enter only its network namespace
crictl inspect -o go-template --template '{{.info.pid}}' <container-id>
nsenter -t <pid> -n tcpdump -ni eth0 'tcp port 8080 or icmp'
```

`nsenter -n` changes only the network. Files, and therefore `/etc/resolv.conf`, are still those of your debug container. So a name lookup made this way does **not** test the pod's DNS configuration.

### Which privileges a test needs

| You want to | Capability | Profile of `kubectl debug` |
|---|---|---|
| Connect, resolve names, list sockets | None | Any, also `restricted` |
| Capture packets in the pod | `NET_RAW` | `netadmin`. The default `general` works only if the runtime grants `NET_RAW` by default: containerd does, CRI-O does not |
| Read rules and conntrack of the node, capture on its interfaces | `NET_ADMIN`, `NET_RAW` | `netadmin`, on a node |
| Enter a pod's network namespace from the node | `SYS_ADMIN` | `sysadmin`, on a node |
| Inspect eBPF programs and maps | Privileged | `sysadmin`, on a node, or the plugin's own agent pod |

On a node, `netadmin` mounts no host filesystem. In v1.38.0 only `general`, `legacy` and `sysadmin` do.

**Who may do this?** An ephemeral container needs `patch` on `pods/ephemeralcontainers`, which the default roles `edit` and `admin` do not include. Attaching needs `create` on `pods/attach`. The Pod Security levels apply as well: Baseline refuses the profiles `general`, `netadmin` and `sysadmin` for a container in a pod, and node debugging pods with any of these three. The profiles `baseline` and `restricted` are accepted, but on a node they give you an ordinary pod with its own network, which is useless for looking at the node. See [[03 - Authorization and RBAC]] and [[06 - Pod Security - Security Contexts and Pod Security Standards]].

> [!danger] A privileged pod on a node is root on that node
> It can read every Secret mounted there and the traffic of all pods. Restrict who may create it ([[01 - The Kubernetes Threat Model and Attack Paths]]), keep a namespace for it, and delete it when you are finished. `kubectl debug` does not delete it for you. A capture contains names, addresses and any unencrypted content: filter tightly, cut packets short with `-s 128`, and delete the file.

### What each viewpoint cannot see

| From | Not visible |
|---|---|
| Inside the pod | Translation, policy, tunnels, everything after the cable |
| The node | What the application resolves. Traffic on `localhost` inside pods. Packets that eBPF moves past the capture point |
| A test pod of your own | Policies and node of the *real* client. Give it the same labels and node, or use an ephemeral container |

Be careful with a test pod that carries the labels of a workload: if it matches a Service's selector and is ready, it receives real traffic.

## Common wrong turns

| Wrong turn | Why it misleads | Do this |
|---|---|---|
| `ping` to a cluster IP | Service rules match the Service's protocol and port only. The result says nothing | Connect to port 80 |
| `ping` to test a policy | The behaviour for ICMP is undefined | Use the real protocol and port |
| Testing from the node | Other source address, other hooks, exempt from most ingress policy | Test from the pod |
| Looking at kube-proxy on the *server's* node | The choice and the translation happen on the *client's* node | Look at the client's node |
| Searching for the cluster IP in a capture on the server's node | It was replaced before the packet left | Search for the pod's address and port 8080 |
| Searching for the outside client's address on the pod's node, policy `Cluster` | The first node replaced it | Search for that node's address |
| "The Service has an EndpointSlice, so it has endpoints" | An empty Service has an empty slice too | Read `conditions` and `ports` |
| `dig web` fails, so DNS is broken | `dig` does not use the search list by default | Use the full name with a final dot, or `getent` |
| Restarting CoreDNS at the first name error | Most name errors are a wrong name, a policy, or path 3 | Ask one CoreDNS pod directly first |
| Restarting every agent at once | It removes the evidence, and a rollout on all nodes can break what still worked | One node, after you saved its state |
| Changing two things | You do not know which one helped, and the other one stays | One change, one test |
| Testing with an old connection after the fix | It follows its old conntrack entry | Open a new connection |
| Trusting one successful attempt | With three endpoints and one broken, two of three attempts succeed | Repeat 20 times |
| Reading iptables on a node with an eBPF data plane | Packets do not pass there | Use the plugin's tool |

## Worked examples

> [!info] These examples are illustrative
> They are calculated from the mechanisms and source files named in the text, with the example network from above. Nothing was captured from a cluster.

### Example 1: what the failure rate tells you

The Service `web` has one endpoint on each of `node-1`, `node-2` and `node-3`. A fourth node, `node-4`, is in the subnet of `node-1` and has none. kube-proxy chooses at random, so each endpoint gets one third of new connections. You open many new connections from a pod on `node-1` and from a pod on `node-4`.

| Fault | From `node-1` | From `node-4` | Reasoning |
|---|---|---|---|
| The pod `10.244.2.7` is broken | 1/3 fail | 1/3 fail | One endpoint in three, whoever asks |
| Bridge without `br_netfilter` | 1/3 fail | 0 | Only the *local* choice fails, and `node-4` has none |
| All tunnels blocked | 2/3 fail | All fail | Only the local choice works |
| Router does not know the pod ranges | 1/3 fail | 1/3 fail | Only `10.244.3.9` is behind the router. From `node-3` it would be 2/3 |
| kube-proxy on `node-1` is stuck, one endpoint was replaced | 1/3 fail | 0 | Old rules on one node only |
| No ready endpoint | All refused | All refused | `REJECT` on every node |

The second and fifth rows look the same from these two places. One direct test separates them. For the bridge fault, `10.244.1.5:8080` answers when you connect to it directly. For the stuck kube-proxy, the rules contain an address that is not in the EndpointSlices.

How many attempts are enough? If one third fails, the chance that 10 attempts all succeed is (2/3)^10 = 1.7%. With 20 attempts it is 0.03%. So 20 new connections are a good habit, and one is not a test.

### Example 2: one failing connection, step by step

The client pod reports timeouts to `http://web.shop`, "about two thirds of the time".

| # | Test | Result | Conclusion |
|---|---|---|---|
| 1 | `getent ahosts web.shop` in the pod | `10.96.0.87` | Path 6 works |
| 2 | 20 new connections to `10.96.0.87:80` | 13 time out | A share, so endpoints or paths differ. No refusal, so there are ready endpoints |
| 3 | Direct: `10.244.1.5:8080`, `10.244.2.7:8080`, `10.244.3.9:8080` | Works, timeout, timeout | Not a Service problem. The local endpoint works, both remote ones fail: path 2 |
| 4 | The same from a pod on `node-2` | Only `10.244.2.7` works | Not one bad node. The way between nodes is broken in general |
| 5 | On `node-1`: capture on `flannel.1`, then on `eth0` | Inner packet on `flannel.1`, outer UDP packet to `192.0.2.12:8472` leaves `eth0` | Hops 1 to 3 of path 2 work |
| 6 | On `node-2`: the same filter on `eth0` | Nothing | The packet is lost at hop 4, between the nodes |
| 7 | From `node-1`: `ping 192.0.2.12` | Answers | The nodes reach each other. So it is not the link but the UDP port |

The fault is a firewall between the nodes that drops UDP 8472. Seven tests found it, and none of them changed anything. Test 3 was the most valuable one: it removed the Service and split the endpoints at the same time.

Note what would have been wasted time. The logs of CoreDNS, kube-proxy and the application are all clean, because each of these works.

### Example 3: when do source ports run out?

All pods of `node-1` call one API at `203.0.113.80:443`. The node masquerades with one address.

- Ports available for this destination: 65,535 - 1,024 + 1 = **64,512**.
- After a connection closes, its entry stays for 120 s in the state `TIME_WAIT`. With short connections, a steady rate r needs r x 120 ports. The limit is 64,512 / 120 = about **537 new connections per second** for the whole node.

The kernel does not search the whole range. For each new connection it tries 128 ports from a random start, then 64, 32, 16 and 8 from new random starts: 248 attempts at most. If a share f of the ports is in use, spread evenly, the chance that all attempts hit used ports is about f^248:

| Ports in use | Share f | Chance that a new connection fails |
|---|---|---|
| 58,061 | 0.90 | Practically zero |
| 62,577 | 0.97 | 0.05% |
| 63,867 | 0.99 | 8% |
| 64,189 | 0.995 | 29% |

So failures do not begin gently. Between 97% and 99% the rate jumps from "nobody notices" to "one in twelve". A lost first packet is sent again by TCP after about a second, so what users see first is not an error but a slow connection.

The table is my approximation. Two things make reality better for TCP: during its last attempts the kernel may take over an entry that is in `TIME_WAIT`, and long-lived connections need one port however much they send. Reusing 50 open connections per pod instead of opening 500 per second solves the problem completely.

### Example 4: a response that hangs

Pods have an MTU of 1450, correct for VXLAN on 1500. But a new link between the nodes carries only 1400 bytes, and its router drops fragments. A client fetches a page of 5,000 bytes from `10.244.2.7`.

- Segment size with IPv4: 1450 - 40 = 1410 bytes. With the TCP timestamp option 12 fewer, so **1398 bytes** of data in each full segment.
- The largest pod packet that fits through the link is 1400 - 50 = 1350 bytes. That is 1350 - 52 = **1298 bytes** of data.

| Packet | Size in the pod | On the wire, +50 | Arrives? |
|---|---|---|---|
| First packets of the handshake | 60 | 110 | Yes |
| Request, 300 bytes of data | 352 | 402 | Yes |
| Response, segments 1 to 3, 1398 bytes each | 1450 | 1500 | **No** |
| Response, segment 4, the last 806 bytes | 858 | 908 | Yes |

The client receives the *end* of the response and never the beginning. A capture in the client pod shows a complete handshake, one small data packet with a gap before it, and repeated acknowledgements for the same position. That picture is typical for a black hole. A page of 1,000 bytes works, which is why the health check of 200 bytes is green.

The proof is one pair of commands between the *nodes*: `ping -M do -s 1372` (1400 bytes) answers, and `-s 1373` does not. The new pod MTU is 1350.

## Good practice

- **Keep a small connectivity test ready and run it on every node.** *Rule of thumb*: one pod for each node that connects to a pod on its own node, a pod on another node, a Service, a name and an outside address. The first red cell of this matrix often names the path. Test it by breaking one node of a test cluster. Cilium's documentation has a ready-made set of this kind.
- **Write down the four answers for your data path** before the incident: how a packet leaves the pod, finds local pods, finds remote pods, and where it is rewritten. *Rule of thumb*: if nobody on the team can fill in the capture table above for your plugin, you are not ready to debug it.
- **Watch the node counters all the time.** *Rule of thumb*: conntrack usage and `insert_failed`, `TcpExtIPReversePathFilter`, and the age of the last kube-proxy sync per node. All three fail silently. [[02 - Metrics and Monitoring]] covers the collection.
- **Compare rules with the API, not only health endpoints.** *Rule of thumb*, derived from the health check described above.
- **Give access to tools before you need them.** Documented: `pods/ephemeralcontainers` is not in the default roles, so grant it to a debugging group. Keep a scanned tool image in your own registry.
- **Use the narrowest profile.** *Rule of thumb*: `restricted` for connections and names, `netadmin` for captures, `sysadmin` only on a node and only if you must enter namespaces.
- **Compare with a healthy node.** *Rule of thumb*: a difference between two nodes of the same image is nearly always the finding.
- **Keep the capture short and filtered.** *Rule of thumb*: one connection, headers only, a few seconds. The rules for good captures are in [[46 - Measuring and Debugging Networks]].

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Refused at once, ICMP port unreachable in the capture | No ready endpoint | Selector, readiness, port name |
| Refused at once, TCP reset in the capture | Nothing listens on `targetPort`, or only on `127.0.0.1` | Correct the port or the listen address |
| Service fails for one third of connections, only from nodes with an endpoint | Bridge without `br_netfilter` | Load the module and set the sysctl, or use a routed plugin |
| Same-node pods work, all other nodes fail | Tunnel port or protocol blocked, routes missing, agent down | Path 2, find the last hop |
| Only nodes in another subnet fail | Router does not know the pod ranges | Peer with the router, or encapsulate across subnets |
| Connects, then hangs on large data | MTU | Correct the plugin's MTU, replace the pods |
| Timeout that depends on the client's labels or namespace | NetworkPolicy | Prove it with the plugin's tool, add the rule at the right end |
| Packets arrive on a second interface and vanish | Reverse-path filter | Correct the route, or loose mode |
| New connections fail at random on one busy node | Conntrack table full | Raise the maximum, reduce short flows |
| Only one external destination fails, under load | Source ports used up | Reuse connections, more source addresses |
| One UDP sender is lost after a rollout | Stale conntrack entry | Delete the entry, or restart the sender |
| New Services do not work from one node | kube-proxy does not sync, or lost the API server | Its log and connection, then restart it |
| Node port works on some nodes only | `Local` policy without a local endpoint | Expected. Use the health check port |
| Node port works from inside and not from outside | The inside test took a shortcut. Firewall or load balancer | Test from outside, capture on `eth0` |
| New pods stay in `ContainerCreating` on one node | Plugin not ready there | `crictl info`, the agent's log |
| Names time out on one node | Node-local DNS cache killed, or rules for `kube-dns` | Restart the cache, path 3 |
| External names fail, cluster names work | Upstream of CoreDNS | The `errors` lines in its log |
| TCP connects although the port is closed | A sidecar proxy accepts first | Test with a full request |
| All pods of a node are cut off after a reboot | A sysctl or module was set by hand only | Files in `sysctl.d` and `modules-load.d` |

## Debugging

### The decision tree

```mermaid
flowchart TD
  A["A connection fails"] --> B{"Does the name resolve?"}
  B -- "no" --> B1["Path 6: DNS"]
  B -- "yes" --> C{"How does it fail?"}
  C -- "refused, TCP reset" --> C1["Port or listen address of the pod"]
  C -- "refused, ICMP" --> C2["EndpointSlices without ready endpoints"]
  C -- "hangs after connecting" --> C3["MTU"]
  C -- "timeout" --> D{"Does the pod address work directly?"}
  D -- "yes" --> D1["Path 3: rules on the client's node, br_netfilter"]
  D -- "no" --> E{"Does a pod on the same node as the server reach it?"}
  E -- "no" --> E1["Path 1: the pod, ingress policy, that node"]
  E -- "yes" --> F{"Does the outer packet reach the server's node?"}
  F -- "no" --> F1["Path 2: client node or network between nodes"]
  F -- "yes" --> F2["Path 2: server node, ingress policy, reply"]
```

For traffic to the outside, use the source address on the node's `eth0` as the first question (path 4). For traffic from outside, ask first whether packets arrive at a node (path 5).

### A compact order of work

```bash
# 1. The connection: who, where
kubectl -n shop get pods -o wide
kubectl -n shop get service web -o yaml
kubectl -n shop get endpointslices -l kubernetes.io/service-name=web -o yaml
kubectl -n shop get networkpolicy

# 2. From the client pod: name, Service, each endpoint
getent ahosts web.shop
curl -sv -m 3 http://10.96.0.87:80/
curl -sv -m 3 http://10.244.2.7:8080/

# 3. On the client's node: translation and route
conntrack -L -d 10.96.0.87
ip route get 10.244.2.7 from 10.244.1.20 iif cni0

# 4. On both nodes: the last hop that sees the packet
tcpdump -ni flannel.1 'host 10.244.2.7 and tcp port 8080'
tcpdump -ni eth0 'host 192.0.2.12 and udp port 8472'

# 5. On the node where it stops: what moved?
nstat -n; sleep 10; nstat
conntrack -S
```

If step 5 shows no counter, trace the kernel's drop reasons as shown in [[18 - The Linux Packet Path]]. `NETFILTER_DROP` means that a rule did it, `IP_RPFILTER` the reverse-path filter, `NEIGH_FAILED` a missing neighbour, `PKT_TOO_BIG` the MTU.

### Diagnostics of the plugins

| | Collect everything for a report | Documentation |
|---|---|---|
| Cilium v1.20.6 | `cilium sysdump` | Operations, "Troubleshooting" |
| Calico v3.33.1 | `calicoctl node diags` on the node, as root | Operations, "Troubleshooting and diagnostics" |
| Flannel v0.29.0 | Log of the `kube-flannel` container | `Documentation/troubleshooting.md` |

These archives contain addresses, names and configuration. Read them before you send them to anyone.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Default profile of `kubectl debug` | "Debug Running Pods": `legacy` if you do not specify one | `general` (`staging/src/k8s.io/kubectl/pkg/cmd/debug/debug.go`) | A debug container gets `SYS_PTRACE` by default, and Baseline refuses it. Neither profile adds `NET_RAW` |
| Filesystem of the node at `/host` | "Debugging Kubernetes Nodes With Kubectl": the node's root filesystem is mounted at `/host` | Only with `general`, `legacy` and `sysadmin`, not with `netadmin`, `baseline` or `restricted` (`profiles.go`) | With `netadmin` you can read rules, but not the node's files |
| Log lines of kube-proxy | "Debug Services": look for `Setting endpoints for ...` with `-v` 4 | The texts are `Adding new service endpoints` and `Updating existing service endpoints`, at verbosity 3 (`pkg/proxy/endpointschangetracker.go`) | Search for the new texts |
| Rules of an endpoint | "Debug Services" shows `-j MARK --set-xmark` in the `KUBE-SEP-` chains | The rule jumps to the chain `KUBE-MARK-MASQ` (`pkg/proxy/iptables/proxier.go`) | Do not take the difference for a fault |
| Search domains | "Debug Services": up to 6 in total | 32 (`MaxDNSSearchPaths` in `pkg/apis/core/validation/validation.go`) | A longer list than 6 is not an error |
| Hairpin traffic | "Debug Services": set the kubelet's `hairpin-mode` | The kubelet does not use the value. See [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] | Set it in the CNI configuration |
| Query logging in CoreDNS | "Debugging DNS Resolution" shows a Corefile with the option `upstream` | CoreDNS v1.15.0 rejects the option. See [[07 - Cluster DNS and Service Discovery]] | Add only the line `log` to your own Corefile |

> [!warning] Do not paste the documented Corefile
> With the option `upstream`, CoreDNS keeps running with its old configuration, and every CoreDNS pod that starts later exits with an error. A debugging step can become the next outage.

## Checklist

- [ ] I wrote down both pods, both nodes, and the addresses before and after translation.
- [ ] I know whether the failure is a refusal, a reset, a timeout or a hang, and who sent the refusal.
- [ ] I know the share of failures from at least 20 new connections, from two client nodes.
- [ ] I tested the name, the Service address and each endpoint separately, from the real client pod.
- [ ] I know the last hop that saw the request, and I checked the reply as well.
- [ ] I looked at kube-proxy on the *client's* node, and compared its rules with the EndpointSlices.
- [ ] I read counters twice while test packets were running.
- [ ] A policy drop was proved with the plugin's tool, not assumed.
- [ ] I saved the evidence, changed one thing, and tested with a new connection.
- [ ] Debug pods, trace tables, captures and temporary log settings are removed.

## Try it yourself

These need a throwaway cluster that you can afford to break, with at least three nodes and access to them.

1. **Fill in the capture table.** Goal: know your own data path. For one connection through a Service, find the addresses at each point between the two pods. Observe where they change, and which points show nothing at all with your plugin.
2. **Break it blind.** Goal: practise the method. Ask a colleague to cause one fault from this file without telling you which. Find it with tests that change nothing. Observe which test removed the most possibilities.
3. **Two refusals.** Goal: see the difference. Connect to a Service without ready endpoints, and to one whose `targetPort` is wrong. Observe the packets that come back in a capture inside the client pod.
4. **Let one node grow old.** Goal: see a silent failure. Stop kube-proxy on one node and replace the pods of a Service several times. Observe the failure rate from that node, from another node, and what the health endpoints of each say.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Debug Services: `/docs/tasks/debug/debug-application/debug-service/`
- Debugging DNS Resolution: `/docs/tasks/administer-cluster/dns-debugging-resolution/`
- Debug Running Pods: `/docs/tasks/debug/debug-application/debug-running-pod/`
- Debugging Kubernetes Nodes With Kubectl: `/docs/tasks/debug/debug-cluster/kubectl-node-debug/`
- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- kube-proxy: `/docs/reference/command-line-tools-reference/kube-proxy/`
- EndpointSlices: `/docs/concepts/services-networking/endpoint-slices/`
- Network Policies: `/docs/concepts/services-networking/network-policies/`
- Ephemeral Containers: `/docs/concepts/workloads/pods/ephemeral-containers/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- Using NodeLocal DNSCache in Kubernetes Clusters: `/docs/tasks/administer-cluster/nodelocaldns/`

Kubernetes source, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/proxy/iptables/proxier.go`, `pkg/proxy/nftables/proxier.go` (chains, maps, verdicts, comments, counters)
- `pkg/proxy/conntrack/cleanup.go`, `pkg/proxy/healthcheck/`, `pkg/proxy/metrics/metrics.go`, `pkg/proxy/endpointschangetracker.go`
- `pkg/controller/endpointslice/endpointslice_controller.go`
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/errors.go`, `pkg/kubelet/events/event.go`, `pkg/kubelet/container/runtime.go`, `pkg/kubelet/nodestatus/setters.go`
- `staging/src/k8s.io/kubectl/pkg/cmd/debug/debug.go`, `profiles.go`
- `pkg/apis/core/validation/validation.go`

Linux kernel, the GitHub repository `torvalds/linux` at tag v7.4:

- `Documentation/networking/ip-sysctl.rst`, `Documentation/networking/nf_conntrack-sysctl.rst`, `Documentation/networking/snmp_counter.rst`, `Documentation/networking/bridge.rst`, `Documentation/ABI/testing/sysfs-class-net`
- `net/netfilter/nf_conntrack_core.c`, `nf_conntrack_standalone.c`, `nf_conntrack_proto_tcp.c`, `nf_nat_core.c`
- `net/ipv4/icmp.c`, `tcp_ipv4.c`, `ip_forward.c`, `ip_input.c`, `fib_frontend.c`, `route.c`, `proc.c`, `net/core/neighbour.c`, `net/bridge/br_input.c`, `br_netfilter_hooks.c`, `include/net/dropreason-core.h`

Manual pages, read 2026-12-28:

- man7.org: `nsenter(1)`, `setns(2)`, `packet(7)`, `capabilities(7)`, `iptables-extensions(8)`, `bridge(8)`, `veth(4)`
- manpages.debian.org (unstable): `conntrack(8)`, `nft(8)`, `ping(8)`

Other projects:

- The GitHub repository `coredns/coredns` at tag v1.15.0: `plugin/errors/`, `plugin/log/`
- The GitHub repository `cilium/cilium` at tag v1.20.6: `Documentation/operations/troubleshooting.rst`, `Documentation/observability/hubble/hubble-cli.rst`, `Documentation/cmdref/`, `pkg/monitor/api/drop.go`, `pkg/datapath/loader/base.go`, `pkg/kpr/initializer/kube_proxy_replacement.go`
- Calico documentation for version 3.33 (the GitHub repository `tigera/docs`): "Troubleshooting and diagnostics", "Troubleshoot eBPF mode", "Use log rules", "View flow logs"
- The GitHub repository `projectcalico/calico` at tag v3.33.1: `felix/rules/`, `felix/iptables/actions.go`, `felix/dataplane/linux/int_dataplane.go`
- The GitHub repository `flannel-io/flannel` at tag v0.29.0: `Documentation/troubleshooting.md`
- The GitHub repository `containerd/containerd` at tag v2.4.4: `internal/cri/server/status.go`, `internal/cri/server/container_status.go`, `pkg/oci/spec.go`
- The GitHub repository `cri-o/cri-o` at tag v1.37.5: `docs/crio.conf.5.md`
- The GitHub repository `kubernetes-sigs/cri-tools` at tag v1.38.0: `cmd/crictl/container.go`

## Self-check questions

1. A client gets "connection refused" from a cluster IP. Which two faults are possible, and which single capture separates them?
2. A Service fails for one third of all new connections from a pod on `node-1`, and never from a pod on `node-4`, which has no endpoint. Name two causes and one test that separates them.
3. You capture on the node of the backend and filter for the cluster IP. You see nothing. What have you learned?
4. kube-proxy answers 200 on `/healthz`, but its node sends traffic to pods that no longer exist. How is that possible, and what proves it?
5. `conntrack -L -d 10.96.0.87` shows an entry in `SYN_SENT` with `[UNREPLIED]` and `src=10.244.2.7` in its second half. What works, and where do you look next?
6. All pods of a node open short connections to one external API. Under load some connections take a second longer. The conntrack table is one quarter full. Which counter do you read, and why is nothing in the log?
7. You use `nsenter -t <pid> -n` from a node debug pod and test a short Service name. It fails, but the application has no problem. Why?
8. Outside clients time out on a node port with policy `Local`, but `curl` from the same node to the same address works. Is the node healthy?

> [!success]- Answers
> 1. Either the pod answered with a TCP reset, because nothing listens on the target port, or a node rejected the packet with an ICMP port-unreachable message, because the Service has no usable endpoint. A capture in the client pod for TCP and ICMP shows which packet came back.
> 2. A bridge without `br_netfilter`, or a kube-proxy on `node-1` with old rules. Connect directly to the local endpoint, and compare the endpoints in the rules with the EndpointSlices. In the first case they are equal, in the second they differ.
> 3. Nothing. The cluster IP is replaced on the client's node. On the backend's node, filter for the pod's address and target port.
> 4. The health check asks only whether a received change waits too long. Without a connection to the API server kube-proxy receives no changes. The proof is the comparison of the node's rules with the EndpointSlices.
> 5. The Service translation on the client's node works, and it chose `10.244.2.7`. No answer has come back. Test the path to that pod directly, in both directions (path 2).
> 6. `insert_failed` in `conntrack -S`. The source ports towards this one destination are nearly used up. The kernel then keeps a port that is in use and drops the packet as a collision, without a message. The size of the whole table is not the limit here.
> 7. `nsenter -n` changes only the network namespace. The `/etc/resolv.conf` is that of the debug container, so it has other servers and search domains.
> 8. The test does not tell you. For traffic from the node itself kube-proxy ignores the `Local` policy and uses all endpoints. The node may simply have no local endpoint, and then it drops outside traffic by design. Check the health check port or the EndpointSlices.

**Next:** [[06 - Troubleshooting Clusters and Nodes]]
