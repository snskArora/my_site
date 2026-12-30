#kubernetes #networking #internals

# kube-proxy and the Service Data Plane

> [!abstract] What you will learn
> - How a packet to a Service address becomes a packet to a pod, and which kernel state remembers the choice.
> - What kube-proxy does and does not do, and the status of each proxy mode in v1.38.
> - The exact chains, rules, sets and maps that the `iptables` and `nftables` modes write for one Service, with their real names.
> - When the client's source address survives and when it is replaced, for each kind of traffic.
> - How changes reach the kernel: the timers, partial and full syncs, retries, and what grows with the size of the cluster.
> - What happens to connections when a pod terminates, and why UDP needs special cleanup.
> - How eBPF replacements differ, and how to configure, observe and debug kube-proxy.

## Summary

A Service has a virtual IP address. No network interface answers for it ([[04 - Services and EndpointSlices]] covers the API side). Something on every node must therefore catch packets to that address and send them to a real pod. The default component for this job is **kube-proxy**.

The name misleads. In its normal modes, kube-proxy does not carry your traffic. It is a controller: it watches Services and EndpointSlices, and it writes rules into the Linux kernel of its own node. The kernel does the work for each packet. If kube-proxy stops, the rules stay, and traffic continues with the last known list of pods.

The rules do three things to the first packet of a connection:

1. **Match** the Service: destination address, protocol and port.
2. **Choose** one endpoint, by default at random.
3. **Rewrite** the destination address and port to that endpoint. This is **DNAT**, destination network address translation. In some cases the node also marks the packet so that its source is rewritten later. This is **masquerade**, a form of source NAT.

The kernel's connection tracking table, **conntrack**, remembers the result. All later packets of the connection follow the stored entry and never see the rules again. Replies are translated back. Most surprises in this file follow from that one fact: rules decide about *new* connections, and conntrack decides about *existing* ones.

```mermaid
flowchart LR
  A["API server"] -- "watch: Services, EndpointSlices, own Node" --> K["kube-proxy on each node"]
  K -- "writes rules" --> R["Kernel: iptables or nftables"]
  C["Client packet to 10.96.0.87:80"] --> R
  R -- "first packet: choose, DNAT" --> T["conntrack entry"]
  C -- "later packets" --> T
  T --> P["Pod 10.244.2.7:8080"]
```

In v1.38 the default mode on Linux is `iptables`. The mode `nftables` is stable and is the planned successor. The mode `ipvs` is deprecated. This file describes Kubernetes v1.38.0. For hooks, tables, NAT and conntrack in general, read [[15 - NAT, Firewalls and Middleboxes]] first, because this file builds on it.

## What kube-proxy is responsible for

| Task | Who does it |
|---|---|
| Give the Service an address and a node port | API server ([[04 - Services and EndpointSlices]]) |
| Work out which pods are behind it | EndpointSlice controller |
| Translate the name to the address | Cluster DNS ([[07 - Cluster DNS and Service Discovery]]) |
| **Send packets for the address to a pod** | **kube-proxy, or a replacement** |
| Carry the packet to a pod on another node | Network plugin ([[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]) |
| Enforce NetworkPolicy | Network plugin ([[10 - Network Policies]]) |
| Bring outside traffic to a node | Cloud or bare-metal load balancer ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]) |

### What it watches

kube-proxy opens watches for four resources (`cmd/kube-proxy/app/server.go`):

| Resource | Filter | Used for |
|---|---|---|
| Services | Not headless, and without the label `service.kubernetes.io/service-proxy-name` | Addresses, ports, policies |
| EndpointSlices | Without the label `service.kubernetes.io/headless` | Endpoints and their conditions |
| Node | Only its own | Node addresses, zone label, deletion |
| ServiceCIDRs | All | The drop rule of `nftables` mode |

The label `service.kubernetes.io/service-proxy-name` is the official way to hand a single Service to another implementation: kube-proxy ignores any Service that has it, whatever the value. Services of type `ExternalName` have no address and are skipped too.

The default ClusterRole `system:node-proxier` allows exactly these reads plus writing events. kube-proxy writes nothing else to the API.

> [!info] kube-proxy exits when its node changes identity
> kube-proxy reads the addresses of its Node at startup. If they change later, or if the Node object is deleted, the process exits, and its supervisor (normally a DaemonSet) starts it again with fresh values. With `detectLocalMode: NodeCIDR` it also exits when `spec.podCIDRs` changes (`pkg/proxy/nodemanager/nodemanager.go`). An unexpected restart with the log line `NodeIPs changed for the node` is therefore intended behaviour.

### Why a virtual address and not just DNS

The documentation answers this: some DNS implementations do not respect record lifetimes, some applications look up a name once and keep the answer forever, and very short lifetimes would load DNS heavily. A stable virtual address moves the problem from every client into one place on each node. The price is that every node holds the rules for every Service, and that all traffic to Services depends on conntrack.

## Proxy modes and their status

| Mode | Status in v1.38 | Needs | In one line |
|---|---|---|---|
| `iptables` | **Default** on Linux | iptables binaries | Lists of rules, one or more for each Service and endpoint |
| `nftables` | Stable since v1.33. Recommended as the replacement for `ipvs`, planned as the future default | Kernel 5.13 or later, `nft` 1.0.1 or later | Maps instead of lists, small updates |
| `ipvs` | **Deprecated** since v1.35. Still works by default in v1.38 | IPVS kernel modules, ipset, and iptables as well | The kernel's IPVS load balancer plus iptables rules around it |
| `kernelspace` | The only mode on Windows | Windows | Rules in the Windows Virtual Filtering Platform ([[07 - Windows Nodes and Mixed-OS Clusters]]) |

The older `userspace` mode was removed in v1.26 (KEP-3866).

**The default will change.** The documentation says that a future version will change the default from `iptables` to `nftables`, and advises you to set the mode explicitly in every cluster. kube-proxy v1.38 is more specific. If no mode is set, it logs a message and records the Warning event `KubeProxyDefaultMode` on its Node: "Note that in Kubernetes 1.40 the default mode will switch to 'nftables'". KEP-5343 (a Kubernetes Enhancement Proposal, the design document of a change) plans this but is still marked provisional. Treat 1.40 as the current plan. kubeadm v1.38 writes `mode: iptables` into its configuration if you leave the mode empty.

**The timetable for `ipvs`.** The documentation says that it will be disabled by default from v1.40, where the feature gate `KubeProxyIPVS` can bring it back, and fully removed in v1.43. In v1.38 the gate exists with the stage deprecated and the default `true`. Each start in this mode records the Warning event `IPVSDeprecation`.

**If the chosen mode cannot run**, kube-proxy exits with an error. It does not fall back to another mode. For example, `nftables` on an old kernel ends with `kube-proxy in nftables mode requires kernel 5.13 or later`.

## The example

All rules below belong to this Service. It continues the example of [[01 - How Kubernetes Works - From kubectl apply to a Running Container]], now with a node port.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  type: NodePort
  clusterIP: 10.96.0.87
  selector:
    app: web
  ports:
    - name: http
      port: 80
      targetPort: http
      nodePort: 30080
```

| Item | Value |
|---|---|
| Cluster CIDR (all pods), Service range | `10.244.0.0/16`, `10.96.0.0/16` |
| `node-1` | `192.0.2.11`, runs endpoint `10.244.1.5:8080` |
| `node-2` | `192.0.2.12`, runs endpoint `10.244.2.7:8080` |
| `node-3` | `198.51.100.13`, runs endpoint `10.244.3.9:8080` |
| Client pod | `10.244.1.20` on `node-1` |
| Client outside the cluster | `203.0.113.50` |
| kube-proxy setting | `clusterCIDR: 10.244.0.0/16` |

> [!info] How the rules and names in this file were made
> Nothing here was captured from a cluster. I wrote the rules by following the code in `pkg/proxy/iptables/proxier.go` and `pkg/proxy/nftables/proxier.go`, and computed the hashes in the names with the same algorithm. I checked the algorithm against names in the repository's own unit tests. The comments that kube-proxy adds to the rules are left out for readability. The tools `iptables-save` and `nft list` print some rules in a slightly different form.

## iptables mode, chain by chain

An iptables **chain** is an ordered list of rules. Built-in chains such as `PREROUTING` are attached to hooks in the packet path. Other chains run only when a rule jumps to them. Chains live in tables: `nat` for rewriting, `filter` for accepting and dropping. The kernel consults the `nat` table only for the first packet of a connection.

### The entry points

kube-proxy inserts a few jump rules at the top of the built-in chains. These are the ones in the `nat` table:

```text
PREROUTING   ->  KUBE-SERVICES       packets that arrive: from pods, from the network
OUTPUT       ->  KUBE-SERVICES       packets from processes on the node itself
POSTROUTING  ->  KUBE-POSTROUTING    packets about to leave: masquerade
```

And in the `filter` table:

| Chain | Called from | Purpose |
|---|---|---|
| `KUBE-SERVICES` | `FORWARD`, `OUTPUT`, new connections only | Reject or drop when a cluster IP has no usable endpoint |
| `KUBE-EXTERNAL-SERVICES` | `INPUT`, `FORWARD`, new connections only | The same for node ports, load balancer IPs and external IPs |
| `KUBE-NODEPORTS` | `INPUT` | Accept traffic to health check node ports |
| `KUBE-PROXY-FIREWALL` | `INPUT`, `OUTPUT`, `FORWARD`, new connections only | Drop load balancer traffic that `loadBalancerSourceRanges` does not allow |
| `KUBE-FORWARD` | `FORWARD` | Accept forwarded Service traffic, drop invalid packets |
| `KUBE-FIREWALL` | `INPUT`, `OUTPUT` | Protect the loopback range (see "NodePort" below) |

### The chains of one Service

```mermaid
flowchart TB
  S["KUBE-SERVICES"] -- "10.96.0.87 tcp 80" --> V["KUBE-SVC-67NZLRHBNDSAWJRO<br/>choose an endpoint"]
  S -- "last rule: any local address" --> N["KUBE-NODEPORTS"]
  N -- "tcp 30080" --> X["KUBE-EXT-67NZLRHBNDSAWJRO<br/>external traffic: mark for masquerade"]
  X --> V
  V -- "1/3" --> E1["KUBE-SEP-34ZZ2QFGO32YYXXO<br/>DNAT to 10.244.1.5:8080"]
  V -- "1/3" --> E2["KUBE-SEP-DYSIX5QMVXZZP7LU<br/>DNAT to 10.244.2.7:8080"]
  V -- "1/3" --> E3["KUBE-SEP-RWEQV2B7Q5U44J6N<br/>DNAT to 10.244.3.9:8080"]
```

| Prefix | One for each | Exists when |
|---|---|---|
| `KUBE-SVC-` | Service port | It has endpoints and uses policy `Cluster` for some traffic |
| `KUBE-SVL-` | Service port | A traffic policy is `Local` and this node has an endpoint |
| `KUBE-EXT-` | Service port | It has endpoints and is reachable from outside (node port, load balancer IP or external IP) |
| `KUBE-FW-` | Service port | `loadBalancerSourceRanges` is in use |
| `KUBE-SEP-` | Endpoint of a Service port | The endpoint is usable from this node |

The suffix is a hash: SHA-256 of `shop/web:http` followed by `tcp`, encoded in base32 and cut to 16 characters. For `KUBE-SEP-` chains the endpoint, `10.244.1.5:8080`, is added to the input. Three useful things follow. The four chains of one Service port share the same suffix. The names are the same on every node. And they stay the same when kube-proxy restarts. The reason for a hash at all is in a code comment: iptables chain names must be at most 28 characters long.

### A pod connects to the cluster IP

The client pod `10.244.1.20` opens a connection to `10.96.0.87:80`. The packet arrives from the pod's interface and reaches `PREROUTING`, then `KUBE-SERVICES`:

```text
-A KUBE-SERVICES -m tcp -p tcp -d 10.96.0.87 --dport 80 -j KUBE-SVC-67NZLRHBNDSAWJRO
```

There is one such rule for each address and port of each Service, and the kernel tests them **in order**. This is the linear search that makes this mode slow in clusters with very many Services.

```text
-A KUBE-SVC-67NZLRHBNDSAWJRO -m tcp -p tcp -d 10.96.0.87 --dport 80 ! -s 10.244.0.0/16 -j KUBE-MARK-MASQ
-A KUBE-SVC-67NZLRHBNDSAWJRO -m statistic --mode random --probability 0.3333333333 -j KUBE-SEP-34ZZ2QFGO32YYXXO
-A KUBE-SVC-67NZLRHBNDSAWJRO -m statistic --mode random --probability 0.5000000000 -j KUBE-SEP-DYSIX5QMVXZZP7LU
-A KUBE-SVC-67NZLRHBNDSAWJRO -j KUBE-SEP-RWEQV2B7Q5U44J6N
```

- The first rule marks traffic to the cluster IP that does **not** come from a pod. Our client is a pod, so the rule does not match. "When the source address is lost" below explains it.
- The other three choose an endpoint. The probabilities look unequal but are fair. The first rule takes 1/3. The second sees the remaining 2/3 and takes half of it, which is 1/3. The last takes the rest. With n endpoints, rule number i, counted from 0, has the probability 1/(n - i).

Say the second rule wins:

```text
-A KUBE-SEP-DYSIX5QMVXZZP7LU -s 10.244.2.7 -j KUBE-MARK-MASQ
-A KUBE-SEP-DYSIX5QMVXZZP7LU -m tcp -p tcp -j DNAT --to-destination 10.244.2.7:8080
```

The first rule is for *hairpin* traffic, a pod that reaches itself through its own Service. The second is the translation. From here on, the packet is an ordinary packet to a pod address. The node looks up a route for `10.244.2.7`, and the network plugin's data path takes it to `node-2`. This order is important: **DNAT happens before routing**, so the routing table, and also NetworkPolicy rules in the `filter` table, see the pod address and never the cluster IP.

At `POSTROUTING`, `KUBE-POSTROUTING` finds no mark and returns. The source stays `10.244.1.20`. The pod sees its true client.

### What conntrack stores

When the first packet leaves, the kernel stores the connection with both directions (illustrative, in the style of `conntrack -L`):

```text
tcp  src=10.244.1.20 dst=10.96.0.87 sport=41000 dport=80
     src=10.244.2.7 dst=10.244.1.20 sport=8080 dport=41000
```

The first line is what the client sends. The second is what the reply looks like when it arrives. A reply from `10.244.2.7:8080` matches the second line, and the kernel changes its source back to `10.96.0.87:80`. The client never learns the pod's address.

This works only if the reply passes the **same node** that did the translation, because the entry exists nowhere else. The condition explains why masquerade is needed for outside traffic, and also the failure of Services between two pods on one Linux bridge. That case needs the kernel module `br_netfilter`, because a bridged reply does not enter the IP stack ([[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]).

> [!warning] nftables mode does not remove the need for br_netfilter
> Derived from `pkg/proxy/nftables/proxier.go`. The proxier creates tables only in the families `ip` and `ip6`, none in the `bridge` family, and the only traffic between pods that it masquerades is a pod talking to itself. So nothing in it brings a bridged reply back to conntrack. Flannel's documentation (v0.29.0) suggests `nftables` mode as a way to live without `br_netfilter`. I cannot confirm that from the kube-proxy source. On a bridge, test a Service whose endpoint is on the client's own node, or use a plugin that routes every packet.

### The masquerade mark

`KUBE-MARK-MASQ` does not change the address. It only sets a bit on the packet inside the kernel. The real work happens in `POSTROUTING`:

```text
-A KUBE-MARK-MASQ -j MARK --or-mark 0x4000
-A KUBE-POSTROUTING -m mark ! --mark 0x4000/0x4000 -j RETURN
-A KUBE-POSTROUTING -j MARK --xor-mark 0x4000
-A KUBE-POSTROUTING -j MASQUERADE --random-fully
```

Two steps are needed because the *reason* for the masquerade is visible only before DNAT, while the kernel allows source NAT only after routing. The mark carries the decision from one place to the other. The bit is 14 by default (2^14 = 0x4000) and can be changed with `iptables.masqueradeBit`. Choose another bit if other software on the node uses the same one. The mark is cleared so that the packet is not masqueraded again if it passes through the network stack a second time, for example inside a tunnel.

`MASQUERADE` uses the address of the interface through which the packet leaves. `--random-fully` picks a random source port, which reduces port collisions between connections that are set up at the same moment.

### KUBE-FORWARD

```text
-A KUBE-FORWARD -m conntrack --ctstate INVALID -j DROP
-A KUBE-FORWARD -m mark --mark 0x4000/0x4000 -j ACCEPT
-A KUBE-FORWARD -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
```

The last two rules let masqueraded Service traffic through even if the default policy of `FORWARD` is to drop.

The first rule is a workaround. Conntrack can classify a valid TCP packet as `INVALID`, for example when its sequence number is outside the window that conntrack expects. Such a packet is not translated back. It would reach the client with the pod's address as its source, the client would answer with a reset, and a healthy connection would die. Dropping the packet makes TCP retransmit it. The documentation says that kernels before 6.1 have a bug that triggers this for long-lived connections, and that the workaround was later found to cause other problems in some clusters. kube-proxy leaves the rule out if the kernel setting `nf_conntrack_tcp_be_liberal` is on, which you can request with `conntrack.tcpBeLiberal: true`. `nftables` mode installs no workaround at all.

### No endpoints

If a Service has no usable endpoint anywhere, kube-proxy writes nothing for it into the `nat` table. The packet keeps the cluster IP and meets a rule in the `filter` table:

```text
-A KUBE-SERVICES -m tcp -p tcp -d 10.96.0.87 --dport 80 -j REJECT
```

The client gets an error at once instead of a long timeout. That is the reason for the rule: "connection refused" from a Service address usually means "no ready endpoints". The other verdict is `DROP`, used when endpoints exist but a `Local` policy forbids this node to use them. Then the client sees a timeout. The rule's comment names the case: `"shop/web:http has no endpoints"` or `"shop/web:http has no local endpoints"`.

| Verdict | Meaning | Client sees |
|---|---|---|
| `REJECT` | No usable endpoint in the whole cluster | Immediate refusal |
| `DROP` | Policy `Local`, and no endpoint on this node | Timeout |
| No rule at all, wrong port on the cluster IP | kube-proxy in `iptables` mode does not know the port | The packet follows the node's normal routes, usually ending in a timeout |

### Session affinity

With `sessionAffinity: ClientIP`, the iptables module `recent` keeps one list of client addresses for each endpoint. The chain `KUBE-SVC-` first gets a rule for each endpoint that asks "was this source address seen in this endpoint's list in the last 10800 seconds?" and jumps there if so. The random rules follow for new clients. The `KUBE-SEP-` chain adds the client to its list on each new connection.

Four limits follow from this. The memory is on the node, so a client that enters through another node can get another pod. All clients behind one NAT address stick to one pod. The timeout runs from the last *new* connection, because established connections do not pass these rules. And affinity counts for one Service port, so two ports of one Service can lead one client to two different pods.

## NodePort and external traffic

### Traffic policy Cluster

A client outside connects to `192.0.2.11:30080`. The last rule of `KUBE-SERVICES` sends every packet with a local destination address to `KUBE-NODEPORTS`:

```text
-A KUBE-SERVICES -m addrtype --dst-type LOCAL -j KUBE-NODEPORTS
-A KUBE-NODEPORTS -m tcp -p tcp --dport 30080 -j KUBE-EXT-67NZLRHBNDSAWJRO
-A KUBE-EXT-67NZLRHBNDSAWJRO -j KUBE-MARK-MASQ
-A KUBE-EXT-67NZLRHBNDSAWJRO -j KUBE-SVC-67NZLRHBNDSAWJRO
```

If node ports on localhost are active, one more rule with the same target counts the packets to `127.0.0.0/8`. It is left out here.

With `externalTrafficPolicy: Cluster`, the default, **every** external connection is marked, even if the chosen pod happens to be on this node. Here is why it is needed. Suppose the pod on `node-2` is chosen:

| Step | Where | Source | Destination |
|---|---|---|---|
| 1 | Arrives at `node-1` | `203.0.113.50:50000` | `192.0.2.11:30080` |
| 2 | `node-1` after DNAT | `203.0.113.50:50000` | `10.244.2.7:8080` |
| 3 | `node-1` after masquerade | `192.0.2.11:41822` | `10.244.2.7:8080` |
| 4 | Pod replies | `10.244.2.7:8080` | `192.0.2.11:41822` |
| 5 | `node-1` reverses both changes | `192.0.2.11:30080` | `203.0.113.50:50000` |

Without step 3, the pod would send its reply towards `203.0.113.50` directly from `node-2`. The client would receive a packet from an address it never contacted, and would discard it. The masquerade forces the reply back through `node-1`, the only node with the conntrack entry. The cost is an extra hop, and the pod sees a node address instead of the client. With an overlay network it is the address of the tunnel interface, because that is where the packet leaves.

### Traffic policy Local

With `externalTrafficPolicy: Local`, a node uses only endpoints on itself. The reply then passes the same node anyway, so no masquerade is needed and the client address survives. On `node-1` the external chain becomes:

```text
-A KUBE-EXT-67NZLRHBNDSAWJRO -s 10.244.0.0/16 -j KUBE-SVC-67NZLRHBNDSAWJRO
-A KUBE-EXT-67NZLRHBNDSAWJRO -m addrtype --src-type LOCAL -j KUBE-MARK-MASQ
-A KUBE-EXT-67NZLRHBNDSAWJRO -m addrtype --src-type LOCAL -j KUBE-SVC-67NZLRHBNDSAWJRO
-A KUBE-EXT-67NZLRHBNDSAWJRO -j KUBE-SVL-67NZLRHBNDSAWJRO
-A KUBE-SVL-67NZLRHBNDSAWJRO -j KUBE-SEP-34ZZ2QFGO32YYXXO
```

The first three rules are the *short circuit*. If a pod or the node itself connects to the external address, the policy is ignored and all endpoints of the cluster are used. A code comment gives the idea: this simulates the packet going out to the load balancer and coming back in, where it could land on any node. So `Local` limits only traffic from outside.

On a node without an endpoint, the last rule of `KUBE-EXT-` is missing, and this rule in the `filter` table catches what was not short-circuited:

```text
-A KUBE-EXTERNAL-SERVICES -m addrtype --dst-type LOCAL -m tcp -p tcp --dport 30080 -j DROP
```

A load balancer must therefore know which nodes have endpoints. For Services of type `LoadBalancer` with this policy, kube-proxy opens the `healthCheckNodePort` on every node. It answers 200 if the node has at least one **ready** local endpoint *and* kube-proxy itself is healthy, and 503 otherwise. The body and the header `X-Load-Balancing-Endpoint-Weight` contain the number of local endpoints. If the port cannot be opened, the Service gets the Warning event `FailedToStartServiceHealthcheck`. How load balancers use this is in [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]].

### Load balancer addresses and source ranges

If `status.loadBalancer.ingress[].ip` is set and its `ipMode` is not `Proxy`, kube-proxy also captures that address on every node. A pod that connects to the external address of a Service in its own cluster is therefore redirected on its own node and never reaches the real load balancer. With `ipMode: Proxy` kube-proxy leaves the address alone, which is needed when the load balancer does something that must not be skipped, such as TLS termination or the PROXY protocol.

`loadBalancerSourceRanges` adds the chain `KUBE-FW-`: allowed sources go on to `KUBE-EXT-`, everything else is not translated and is then dropped by `KUBE-PROXY-FIREWALL`.

> [!warning] Source ranges do not protect the node port
> kube-proxy applies `loadBalancerSourceRanges` only to packets addressed to the load balancer IP. A code comment says it openly: node ports are not subject to it, "and we can't change that". A client that can reach a node on port 30080 is not filtered. Use a firewall or a NetworkPolicy, or turn node ports off with `allocateLoadBalancerNodePorts: false` if your load balancer does not need them.

### Which addresses accept node ports

| Mode | Default of `nodePortAddresses` | Effect |
|---|---|---|
| `iptables`, `ipvs` | `all` | Every address of the node, including management networks |
| `nftables` | `primary` | Only the primary address or addresses of the Node object |

The field accepts CIDR ranges and the keywords `primary`, `localhost` and `all`. In `iptables` mode kube-proxy logs a warning when the field is unset and recommends `--nodeport-addresses primary`.

**Loopback.** In `iptables` mode with the default settings, a node port also works on `127.0.0.1` for IPv4. The kernel normally refuses to route loopback addresses to another interface, so kube-proxy sets the sysctl `net.ipv4.conf.all.route_localnet` to 1. This weakens a protection: services that listen only on localhost could become reachable from neighbours on the network (CVE-2020-8558). The rule in `KUBE-FIREWALL` closes this hole again by dropping packets to `127.0.0.0/8` that come from elsewhere. If you do not need node ports on localhost, avoid the whole construction with `nodePortAddresses: ["primary"]` or `iptables.localhostNodePorts: false`.

`nftables` mode never sets this sysctl. Since v1.38 it can serve localhost node ports in another way: the feature `KubeProxyNFTablesLocalhostNodePorts` (beta, on by default) starts a small TCP proxy inside kube-proxy when `nodePortAddresses` names `localhost` explicitly. `all` is not enough. Here kube-proxy really does carry the traffic, for TCP only. UDP and SCTP packets to these ports are rejected and counted.

## When the source address is lost

This table collects the rules for the `iptables` and `nftables` modes. "Kept" means that the pod sees the original client address.

| Client | Connects to | `externalTrafficPolicy` | Source seen by the pod |
|---|---|---|---|
| Pod | Cluster IP | Any | Kept |
| Pod | Its own Service, and is chosen itself | Any | Replaced (hairpin) |
| Process on a node | Cluster IP | Any | Replaced by an address of that node, unless its source is in the cluster CIDR |
| Outside, routed to a node | Cluster IP | Any | Replaced |
| Outside | Node port, load balancer IP or external IP | `Cluster` | Replaced |
| Outside | The same | `Local` | **Kept** |
| Pod | The same | `Cluster` | Replaced |
| Pod | The same | `Local` | Kept (short circuit) |

Two conditions apply. First, `masqueradeAll: true` replaces the source for all cluster IP traffic. Second, a load balancer in front that terminates connections has already replaced the address before the packet reaches a node.

### How kube-proxy recognises a pod

"Comes from a pod" cannot be seen in a packet, so you must tell kube-proxy how to decide. This is `detectLocalMode`:

| Value | A packet counts as pod traffic if | Also needs |
|---|---|---|
| `ClusterCIDR` (default) | Its source is in the pod range of the whole cluster | `clusterCIDR` |
| `NodeCIDR` | Its source is in this node's `spec.podCIDRs` | Node ranges assigned by the control plane |
| `BridgeInterface` | It arrives on the named bridge | `detectLocal.bridgeInterface` |
| `InterfaceNamePrefix` | It arrives on an interface whose name has this prefix | `detectLocal.interfaceNamePrefix` |

> [!warning] An empty clusterCIDR silently removes rules
> With the default mode and no `clusterCIDR`, kube-proxy only logs a message and runs without detection. Two groups of rules are then missing (derived from `localdetector.go` and both proxiers). Traffic from outside to a cluster IP is no longer masqueraded, so replies from pods on other nodes can bypass this node. And the short circuit for pods does not exist, so a pod that connects to an external address of a `Local` Service is treated like an outside client and is dropped on nodes without an endpoint. kubeadm fills in the field from `networking.podSubnet`, if you set that.

## nftables mode

nftables is the successor of iptables in the same kernel framework ([[15 - NAT, Firewalls and Middleboxes]]). kube-proxy owns one table for each IP family, `ip kube-proxy` and `ip6 kube-proxy`. Because the table is private, its names need no `KUBE-` prefix, and other programs that reload their own rules do not touch it.

### The same Service, as maps

On `node-1`:

```text
set cluster-ips          { 10.96.0.87 }
set nodeport-ips         { 192.0.2.11 }
set hairpin-connections  { 10.244.1.5 . 10.244.1.5 . tcp . 8080 }

map service-ips          { 10.96.0.87 . tcp . 80 : goto service-KHN6ECMT-shop/web/tcp/http }
map service-nodeports    { tcp . 30080 : goto external-KHN6ECMT-shop/web/tcp/http }

chain services {
  ip daddr @cluster-ips ip saddr != 10.244.0.0/16 mark set mark or 0x4000
  ip daddr . meta l4proto . th dport vmap @service-ips
  ip daddr @nodeport-ips meta l4proto . th dport vmap @service-nodeports
}

chain external-KHN6ECMT-shop/web/tcp/http {
  mark set mark or 0x4000
  goto service-KHN6ECMT-shop/web/tcp/http
}

chain service-KHN6ECMT-shop/web/tcp/http {
  meta l4proto tcp dnat ip addr . port to numgen random mod 3 map { 0 : 10.244.1.5 . 8080 , 1 : 10.244.2.7 . 8080 , 2 : 10.244.3.9 . 8080 }
}
```

The chain `services` is the whole dispatch for **all** Services of the cluster. The kernel builds a key from destination address, protocol and port and looks it up once in a *verdict map*, a table whose values are actions. The number of Services no longer matters much for the first packet. The choice of endpoint is one lookup as well: a random number modulo 3 selects an entry.

| Aspect | `iptables` | `nftables` |
|---|---|---|
| Find the Service | One rule after another | One map lookup |
| Choose the endpoint | A chain of random rules | One random number, one map lookup |
| Rules for each endpoint | Own chain with 2 rules | A map entry. Own chain only with session affinity |
| Hairpin | A rule in each endpoint chain | One set with the local endpoints, checked once at `postrouting` |
| Wrong port on a valid cluster IP | No rule | Rejected (`cluster-ips-check`) |
| Unallocated address in the Service range | No rule | Dropped. A changed ServiceCIDR does not start a sync by itself, so the rule follows at the next full sync (derived) |
| Names | Hash only | Hash plus readable name |

A chain name begins with `service-`, `local-`, `external-`, `endpoint-` or `firewall-`, then 8 characters of hash, then `namespace/name/protocol/port name`. You can search for a Service by name, which is a real help in debugging.

With session affinity, each endpoint gets a chain such as `endpoint-FDH7QP7U-shop/web/tcp/http__10.244.1.5/8080` and a set with the prefix `affinity-`, whose elements expire after the configured time.

### Where it hooks in

| Base chain | Hook | Priority | Job |
|---|---|---|---|
| `filter-prerouting-pre-dnat`, `filter-output-pre-dnat` | prerouting, output | -110 | `loadBalancerSourceRanges`, before DNAT |
| `nat-prerouting`, `nat-output` | prerouting, output | -100 | Service dispatch and DNAT |
| `filter-input`, `filter-forward`, `filter-output` | input, forward, output | 0 | Reject and drop without endpoints, unknown ports |
| `nat-postrouting` | postrouting | 100 | Masquerade |

KEP-3866 points to these priorities as the way to run your own rules before or after kube-proxy, in your own table. Do not edit the rules inside kube-proxy's table. They are not an interface and are overwritten.

### Behaviour that differs from iptables mode

The documentation lists these differences for a migration:

- **Node port addresses:** only `primary` by default, as shown above.
- **Firewalls:** in nftables, an accept in one table cannot override a drop in another. So this mode does not try to get past a local firewall. You must open the node port range, the health check ports and forwarded traffic yourself.
- **Conntrack workaround:** the `INVALID` drop rule does not exist. If `kubeproxy_iptables_ct_state_invalid_dropped_packets_total` grows in your cluster today, set `conntrack.tcpBeLiberal: true` when you switch.
- **Localhost node ports:** need the explicit keyword. If `kubeproxy_iptables_localhost_nodeports_accepted_packets_total` is above zero, somebody uses them.

Also check your network plugin. A plugin that manipulates kube-proxy's iptables chains cannot work with this mode. Calico, for example, requires that both use nftables together ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]). A `portmap` configuration that names `KUBE-MARK-MASQ` breaks too, because the chain does not exist here ([[01 - The Network Model and CNI]]).

**Switching.** Change `mode` and restart kube-proxy. When it starts in `nftables` mode it deletes the rules of the iptables-based modes, and the other way round, so no reboot is needed. Between the cleanup and the first sync, new connections to Services on that node fail (derived from the order in `cmd/kube-proxy/app/options.go`), so roll through the nodes one at a time. Moving from `ipvs` to `iptables` has no such cleanup, since both use iptables chains with the same names. The project recommends a reboot of each node in that case.

## IPVS mode

IPVS (IP Virtual Server) is a layer 4 load balancer in the Linux kernel. kube-proxy uses it like this:

- It creates a dummy interface `kube-ipvs0` and assigns **every** Service address to it, so that the kernel treats those packets as local and gives them to IPVS.
- It creates one IPVS *virtual server* for each address and port, with one *real server* for each endpoint. IPVS finds the virtual server in a hash table.
- IPVS cannot do everything that Services need. Masquerade, source ranges and filtering still use iptables, with kernel address sets (*ipset*) in place of long rule lists. Names such as `KUBE-CLUSTER-IP` and `KUBE-LOOP-BACK` are ipsets.

The default scheduler is `rr`, round robin, and others can be chosen with `ipvs.scheduler`. The project's own explanation for the deprecation is instructive. The kernel API was a poor match for Services and never covered all edge cases. It has no batch updates, so large changes are slow. And the special schedulers help little, because each node decides alone and knows nothing about the connections of other nodes.

If you still use it, plan the move to `nftables`. If your kernel is too old, the documentation suggests `iptables`, which is much faster than it was when `ipvs` mode was created.

## Which endpoints are used

The proxiers share one function that decides which endpoints count: `CategorizeEndpoints` in `pkg/proxy/topology.go`. It works for each Service port and each node.

| Traffic | First choice | If that is empty | If that is empty too |
|---|---|---|---|
| Policy `Cluster` | Ready endpoints, limited by topology hints | Endpoints that are terminating but still serving | `REJECT` |
| Policy `Local` | Ready endpoints on this node | Endpoints on this node that are terminating but still serving | `DROP`, or `REJECT` if the whole cluster has none |

**Topology hints.** The EndpointSlice controller may write hints for nodes or zones. kube-proxy prefers endpoints hinted for its own node, then for its own zone. It uses hints only if *every* ready endpoint has one of that kind and at least one fits this node or zone. Otherwise it ignores them and uses all endpoints. This all-or-nothing rule protects against half-updated slices. The meaning of the fields is in [[04 - Services and EndpointSlices]].

### Graceful termination

When a pod is deleted, its endpoint changes to `ready: false`, `terminating: true`. `serving` stays true while the readiness probe still passes. The effect on each node after the next sync:

- **New connections** go to the other, ready endpoints.
- **Existing TCP connections continue.** The rule for the endpoint is gone, but established connections do not read rules. Their conntrack entries still point to the pod. As long as the pod accepts packets, they work. So connection draining on this level needs no feature. It is a property of conntrack, and the application must finish its connections within the grace period.
- **If only terminating endpoints are left**, and they are still serving, they receive new connections too (KEP-1669, stable since v1.28).

The last rule exists for load balancers. Imagine `externalTrafficPolicy: Local`, one pod on this node, and a rolling update that removes it. The health check starts to fail at once, because it counts only ready endpoints, but the load balancer needs several probes to notice. Without the fallback, every new connection in that interval would be dropped. With it, the old pod serves them.

A pod can refuse this role: it fails its readiness probe, or it exits immediately. This is also why a server should keep accepting connections for a short time after it receives SIGTERM. The kubelet sends the signal at about the same time as the endpoint changes, not after all nodes have updated their rules ([[02 - Pod Lifecycle, Probes and Termination]], [[10 - Disruptions, Eviction and Graceful Shutdown]]).

In `ipvs` mode the mechanism differs. The real server gets the weight 0, which stops new connections, and is removed later. Every minute kube-proxy checks whether its connections have ended. UDP and SCTP real servers are removed at once.

## From an API change to a rule: syncs and timers

### The loop

```mermaid
sequenceDiagram
  participant E as EndpointSlice controller
  participant A as API server
  participant T as Change tracker
  participant R as Sync runner
  participant K as Kernel
  E->>A: "update EndpointSlice"
  A-->>T: "watch event"
  T->>T: "record change for shop/web"
  T->>R: "request a run"
  Note over R: "wait until minSyncPeriod since the last run has passed"
  R->>T: "take all recorded changes"
  R->>K: "write rules in one transaction"
  R->>K: "clean stale UDP conntrack entries, if needed"
```

kube-proxy keeps two trackers, one for Services and one for EndpointSlices. An event only records the difference and asks for a run. Several requests become one run. A change that is reverted before the run costs nothing.

| Setting | Default | Meaning |
|---|---|---|
| `minSyncPeriod` | 1 s | Shortest pause between the end of one sync and the start of the next |
| `syncPeriod` | 30 s | Retry interval after a failed sync. In `iptables` mode also the interval of the canary check and of the cleanup in large clusters. Twice this value is the health timeout |
| Full sync | 1 h, fixed in the code | A complete rewrite even without changes |
| `configSyncPeriod` | 15 min | Resync interval of the API client's caches |

After a quiet period, a single change is applied immediately. The pause matters only for the changes that follow. When a Deployment with 100 pods is deleted, the first sync handles the first event and the later ones collect many events each.

### Partial and full syncs

A naive controller would compare desired and actual rules on each run. For iptables, even *reading* the rules is slow. So kube-proxy assumes that the kernel still has what it wrote last time, and sends only what changed (KEP-3453). If the kernel refuses such a partial update, because the assumption was wrong, the next run writes everything.

| | `iptables` | `nftables` |
|---|---|---|
| Size of a partial sync | The dispatch chains with one rule for **every** Service, plus the chains of changed Services | Only changed Services |
| Why | `iptables-restore` can only replace whole chains | Map elements can be added one by one |
| Full sync when | Start, topology label change, failed sync, canary lost, every hour | The same without the canary |
| In large clusters | Above 1000 endpoints: no hourly full sync, rule comments are left out, stale chains are removed at most once per `syncPeriod` | No such switch |

> [!info] The invariant behind startup
> kube-proxy writes nothing until it has received the complete list of Services **and** EndpointSlices. Rules made from half of the data would break working Services. Until then, the rules of the previous process stay active, so a restart does not normally interrupt anything.

### What notices damage by others

In `iptables` mode, kube-proxy creates an empty chain `KUBE-PROXY-CANARY` in the tables `mangle`, `nat` and `filter`. Every `syncPeriod` it checks whether the chain still exists **in `mangle`**. If a firewall restart has deleted everything, the canary is gone, and a full sync follows.

> [!warning] A partly damaged ruleset can stay broken
> Derived from `monitor.go` in the vendored iptables library and from the proxier. If somebody flushes only the `nat` table, the canary in `mangle` survives and nothing is noticed. Partial syncs do not restore the jump rules in `PREROUTING` and `OUTPUT`. The repair comes with the next full sync, up to an hour later. With more than 1000 endpoints there is no hourly full sync at all. Restart kube-proxy after such an accident. In `nftables` mode there is no canary either: after `nft flush ruleset`, the repair starts with the next sync that touches a missing object and fails, or with the hourly full sync.

### What grows with the cluster

For `S` Services with one port and `n` ready endpoints each, reachable only by cluster IP, `iptables` mode writes this many rules in `nat`: 1 for dispatch, 1 for the masquerade mark, n for the choice, and 2n in the endpoint chains. That is `3n + 2` for each Service.

| Cluster | Rules in `nat` | Rules in one partial sync for one changed Service |
|---|---|---|
| 100 Services, 3 endpoints each | 1,100 | About 100 + 10 |
| 5,000 Services, 5 endpoints each | 85,000 | About 5,000 + 16 |
| 10,000 Services, 10 endpoints each | 320,000 | About 10,000 + 31 |

These are my calculations, without the constant rules. The new connection of an unlucky client passes up to `S` rules before it finds its Service. In `nftables` mode the lookup does not grow like this, and a sync is proportional to the change. The documentation adds a useful caution: for packet processing, the difference becomes noticeable only with tens of thousands of Services.

Every node holds the complete set. A node with one pod has the same rules as a node with a hundred. [[08 - Scale Limits and Performance]] puts this next to the other limits of a cluster.

## Conntrack: the state you cannot see in the API

### Why UDP needs cleanup

For TCP, a stale entry solves itself. If the pod is gone, the client's connection breaks, the client opens a new one from another port, and the first packet is a new connection that reads the current rules.

UDP has no connections. Conntrack still creates an entry for each pair of addresses and ports and keeps it while packets flow. The kernel's defaults are 30 seconds for an entry without a proper dialogue and 120 seconds for an established stream, and **each packet restarts the timer**. A client that sends from one fixed port, such as a metrics or log sender, keeps its entry alive forever. If the entry points to a deleted pod, all its packets go to an address where nobody listens. New rules do not help, because the packets never reach them.

So after a sync, kube-proxy deletes such entries (`pkg/proxy/conntrack/cleanup.go`):

1. It runs only if the sync included a change of endpoints for a Service with a UDP port, or a deleted UDP Service port. Listing the table is expensive.
2. It lists all conntrack entries of the IP family.
3. It selects UDP entries whose original destination is a Service address and port, or a node port, and whose reply source is **not** a serving endpoint of that Service.
4. It deletes them. The client's next packet is treated as new and reaches a current endpoint.

Step 3 uses *serving* endpoints and ignores traffic policies and topology. The aim, stated in the code, is that UDP behaves like TCP: a policy change or a pod in graceful termination does not cut existing flows.

Three gaps remain, derived from the same code:

| Gap | Consequence |
|---|---|
| Only UDP is handled | Stale SCTP entries stay until they time out |
| Node port entries are skipped while the Service has no serving endpoint | A one-way UDP sender to a node port can stay stuck until an endpoint returns |
| The cleanup follows a *successful* sync, and the reason for it is not remembered | If the sync fails, the retry repairs the rules but not the entries. The next UDP change catches up |

The opposite order occurs too. A client that sent packets *before* the rules existed has an entry without translation. The same check removes it, because its reply source is not an endpoint.

### Table size and timeouts

Every connection to a Service needs an entry on the node. When the table is full, the kernel drops packets of new connections. At startup, kube-proxy sets the kernel's limits from its configuration:

| Field in `conntrack` | Default | Sysctl or effect |
|---|---|---|
| `maxPerCore` | 32768 | `nf_conntrack_max` = this value times the number of CPUs, capped at 1,048,576 |
| `min` | 131072 | Lower limit for the result |
| `tcpEstablishedTimeout` | 24 h | The kernel default is 5 days |
| `tcpCloseWaitTimeout` | 1 h | |
| `tcpBeLiberal` | `false` | `nf_conntrack_tcp_be_liberal` |
| `udpTimeout`, `udpStreamTimeout` | 0, leave as is | |

It only *raises* `nf_conntrack_max`. A larger value set by you is kept. `maxPerCore: 0` tells it not to touch the limit. An idle TCP connection loses its entry after 24 hours without packets. The next packet no longer finds the old translation, and the connection usually breaks. Use keepalives for long idle connections.

DNS lookups are the largest producer of short UDP entries in many clusters. NodeLocal DNSCache avoids both the translation and the entries ([[07 - Cluster DNS and Service Discovery]]).

## Replacing kube-proxy with eBPF

eBPF programs are small verified programs that run inside the kernel ([[20 - Kernel Bypass and Programmable Data Planes]]). Cilium and Calico can use them to implement Services themselves. Then kube-proxy should not run. The idea is the same, match, choose, rewrite, remember, but the place and the data structures change.

| Question | kube-proxy | eBPF replacement |
|---|---|---|
| Where is the Service matched? | Netfilter hooks, for the first packet | At the `connect()` call, or at the pod's or node's interface |
| Where are Services stored? | Rules, or nftables maps | eBPF hash maps |
| Where are connections remembered? | Kernel conntrack | The project's own eBPF maps. For translation at the socket, the socket itself |
| Outside traffic to a remote pod | Always masqueraded with policy `Cluster` | Masqueraded by default. Direct server return is an option |
| Endpoint choice | Random | Random, or Maglev consistent hashing for outside traffic (Cilium) |
| Seen in `iptables-save` or `conntrack -L` | Yes | No. Use the project's own tools |

**Translation at the socket.** When a pod calls `connect()` with the cluster IP, a program replaces the address with that of a pod, before any packet exists. No packet needs translation, in either direction, and the bridge problem and the hairpin rewrite disappear for this traffic. The limits: it works only for sockets of the host's kernel, so not for gVisor or virtual machines, and software that wants to see the Service address, such as a sidecar proxy, is bypassed. Cilium also has to close sockets actively when a backend is deleted, because a connected UDP socket would otherwise keep sending to the old address. It is the stale conntrack problem in a new place. Calico enables connect-time translation for TCP only by default.

**Direct server return (DSR).** The node that receives an outside packet forwards it to the backend's node together with the Service address. The backend's node replies directly to the client. This removes the extra hop and keeps the client address even with policy `Cluster`. The network must allow a node to send packets with an address that is not its own, which the source and destination checks of AWS and Google Cloud prevent until you switch them off, and the additional information can lower the MTU ([[41 - Load Balancing and Proxies]]).

**What stays the same.** The Service API, EndpointSlices, traffic policies, topology hints and the fallback to terminating endpoints. The behaviour in detail is the project's responsibility, not that of Kubernetes. Check its list of limitations. For example, Cilium v1.20 supports SCTP only in a few basic cases. One bootstrap problem is common to all: the agent that implements Services cannot use the Service address of the API server to start, so it needs a direct address. Plugin details and versions are in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

**When is it worth it?** Rule of thumb: if you already run such a plugin and want DSR, socket translation or its observability, use its replacement. If the only problem is slow updates or many Services, try `nftables` mode first, because it is a change of one setting. Test this by comparing `kubeproxy_sync_proxy_rules_duration_seconds` and the connection time to a Service before and after.

## Configuration

kube-proxy reads a file of the kind `KubeProxyConfiguration`, version `kubeproxy.config.k8s.io/v1alpha1`. The name says alpha, but this is the only version. Most command line flags are ignored when `--config` is used. kube-proxy watches the file and exits when it is written to or renamed. In a kubeadm cluster the file is the ConfigMap `kube-proxy` in `kube-system`, and the documentation tells you to delete the kube-proxy pods after a change. kubeadm installs one DaemonSet, so all nodes share one configuration.

```yaml
apiVersion: kubeproxy.config.k8s.io/v1alpha1
kind: KubeProxyConfiguration
mode: nftables
clusterCIDR: 10.244.0.0/16
nodePortAddresses:
  - primary
nftables:
  minSyncPeriod: 1s
  syncPeriod: 30s
conntrack:
  maxPerCore: 32768
  min: 131072
  tcpBeLiberal: false
healthzBindAddress: 0.0.0.0:10256
metricsBindAddress: 127.0.0.1:10249
```

Things to know about it:

- `iptables`, `ipvs` and `nftables` each have their own section with their own `syncPeriod`, `minSyncPeriod` and so on. **Only the section of the active mode counts.** When you change the mode, move your settings. One surprise: `ipvs` mode takes `masqueradeAll` and `masqueradeBit` from the `iptables` section.
- `bindAddress` binds nothing. The documentation calls the name a historical artifact. A specific address overrides the node's primary IP. It also decides the IP family that is treated as primary.
- An unknown field does not stop kube-proxy. It logs `Using lenient decoding as strict decoding failed` and continues. A misspelled field is therefore ignored, so read the log after a change.
- `--init-only` performs the privileged setup and exits. Afterwards kube-proxy can run with only the capability `CAP_NET_ADMIN`.
- `--cleanup` removes the rules of all modes and exits. The documentation offers it "as is" and not as an official feature.

### Health and metrics endpoints

| Address | Path | Answer |
|---|---|---|
| `:10256` | `/healthz` | 200 if syncs are not overdue **and** the node is not being removed |
| `:10256` | `/livez` | 200 if syncs are not overdue |
| `127.0.0.1:10249` | `/metrics`, `/proxyMode`, `/configz` | Metrics, active mode, effective configuration |

"Overdue" means that a change has been waiting for longer than two times `syncPeriod`, so 60 seconds by default. "Being removed" means that the Node has a deletion timestamp, or the taint `ToBeDeletedByClusterAutoscaler`. Load balancers for `externalTrafficPolicy: Cluster` should check `/healthz`, so that they drain a node before it disappears.

> [!danger] Never use /healthz as the liveness probe of kube-proxy
> When a node is about to be removed, `/healthz` fails on purpose. As a liveness probe it would make the kubelet restart kube-proxy again and again until the node is gone, exactly while connections are draining. Use `/livez`.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the v1.38.0 source, the documentation and kernel defaults, with the example Service from above. Nothing was captured from a cluster. Ports and random choices are invented.

### Example 1: one request, every rewrite

The client pod `10.244.1.20` on `node-1` requests `http://web.shop`, and the pod on `node-2` is chosen.

| # | Where | What happens | Source | Destination |
|---|---|---|---|---|
| 1 | Client pod | DNS returned `10.96.0.87`. The first packet (SYN) leaves the pod | `10.244.1.20:41000` | `10.96.0.87:80` |
| 2 | `node-1`, `PREROUTING` | New to conntrack. `KUBE-SERVICES`, `KUBE-SVC-`, `KUBE-SEP-DYSIX5QMVXZZP7LU`: DNAT | `10.244.1.20:41000` | `10.244.2.7:8080` |
| 3 | `node-1`, routing | Route for `10.244.2.0/24` leads to `node-2` | unchanged | unchanged |
| 4 | `node-1`, `FORWARD`, `POSTROUTING` | Not marked. Entry stored | unchanged | unchanged |
| 5 | `node-2` | An ordinary packet to a pod. **No Service rule matches here** | unchanged | unchanged |
| 6 | Pod `web` | Answers. It sees the real client pod | `10.244.2.7:8080` | `10.244.1.20:41000` |
| 7 | `node-1`, `PREROUTING` | Conntrack finds the entry and reverses the DNAT | `10.96.0.87:80` | `10.244.1.20:41000` |
| 8 | Every later packet | Steps 2 and 7 by conntrack alone | | |

What to learn from it: the choice is made on the **client's** node. If a Service fails from one node only, look at kube-proxy on that node and not on the node of the backend. A packet capture on `node-2` never shows the cluster IP.

### Example 2: policy Local and uneven load

Four pods of `web` run on two nodes: three on `node-1` and one on `node-2`. A load balancer spreads connections evenly over the healthy nodes. `node-3` has no pod, fails its health check and gets nothing.

| | Policy `Cluster` | Policy `Local` |
|---|---|---|
| Share of `node-1`, `node-2`, `node-3` at the load balancer | 1/3 each | 1/2, 1/2, 0 |
| Each pod on `node-1` | 1/4 = 25% | 1/2 x 1/3 = 16.7% |
| The pod on `node-2` | 1/4 = 25% | 1/2 = 50% |
| Extra hop | In most cases | Never |
| Client address | Lost | Kept |

The single pod gets three times the load of the others. Spread the pods evenly over the nodes if you use `Local` ([[03 - Placement - Affinity, Taints and Topology Spread]]).

### Example 3: how long does a new endpoint take to receive traffic?

| Step | Typical wait | Upper limit in this chain |
|---|---|---|
| Readiness probe succeeds, kubelet updates the Pod status | Depends on `periodSeconds` | |
| EndpointSlice controller writes the slice | Short, longer under load | |
| Watch event reaches kube-proxy on each node | Short | |
| Wait for the sync runner | 0 s if the last sync ended more than 1 s ago | Remaining time of a running sync + 1 s |
| The sync itself | Depends on mode and size | |

Suppose that a sync takes 4 s in a large cluster with `iptables` mode. A change that arrives just after a sync has begun waits 4 s for its end, 1 s pause, and then 4 s for the next sync: about 9 s. With a sync of 0.1 s it is about 1.2 s. This is why the duration of a sync matters twice, and why nodes switch to a new endpoint at different moments. The histogram `kubeproxy_network_programming_duration_seconds` measures the time from the change of the pod or Service to the finished sync. It uses a timestamp that the EndpointSlice controller writes, so clock differences between machines distort it.

### Example 4: a UDP sender and a replaced pod

An agent sends metrics by UDP from the fixed port 45000 to a Service `10.96.0.200:8125`, one packet every 10 seconds. The only pod, `10.244.2.8`, is replaced by `10.244.3.4`.

| Time | Event | Without cleanup | With kube-proxy's cleanup |
|---|---|---|---|
| 0 s | Old pod is terminating but serving | Entry points to `10.244.2.8` | Same. The flow continues on purpose |
| 5 s | Old pod is gone, new pod is ready, rules updated | Entry still points to `10.244.2.8` | Entry deleted: its reply source is no serving endpoint |
| 10 s | Next packet | Restarts the 30 s timer, goes to the dead address | New for conntrack, reads the rules, goes to `10.244.3.4` |
| Later | A packet every 10 s | The entry never expires, because 10 s is less than 30 s | Normal |

The arithmetic in the third column is the whole problem: an entry survives as long as the interval between packets is shorter than the timeout. The same reasoning tells you where kube-proxy cannot help: in clients that are connected at the socket level by an eBPF replacement, and in conntrack tables on other machines along the path.

### Example 5: the size of the conntrack table

kube-proxy's target for `nf_conntrack_max` = the larger of `min` and (`maxPerCore` x CPUs, at most 1,048,576).

| CPUs | 32768 x CPUs | kube-proxy's target with defaults |
|---|---|---|
| 2 | 65,536 | 131,072 (the minimum) |
| 4 | 131,072 | 131,072 |
| 16 | 524,288 | 524,288 |
| 64 | 2,097,152 | 1,048,576 (the cap) |

The target is not always the resulting sysctl, because kube-proxy only raises the value (`setSysctls` in `pkg/proxy/conntrack/sysctls.go`). The kernel's own default equals its number of hash buckets, which is memory divided by 16,384 and at most 262,144 (kernel documentation, `nf_conntrack-sysctl.rst`). On a node with 4 GiB of memory or more that is already 262,144, so in the first two rows the sysctl stays at 262,144. [[04 - Node Operating System, Kernel and Runtime Setup]] has the kernel side.

Is that enough? A proxy on a 4-core node opens 2,000 short UDP lookups per second, each to a new source port. Each entry lives 30 seconds, so 2,000 x 30 = 60,000 entries exist at any time, nearly half of a table of 131,072, for DNS alone. If you need more on a large node, set `min` to the wanted value. The cap does not apply to `min`.

## Good practice

- **Set the mode explicitly in every cluster.** Documented: the default will change in a future version, and an explicit setting prevents a surprise during an upgrade.
- **Move away from `ipvs` now.** Documented: it is deprecated and has a removal date. `nftables` is the recommended replacement if the kernel is new enough.
- **Before you switch to `nftables`, check four things.** Documented: node ports on other addresses than the primary one, node ports on localhost, a local firewall, and the counter for dropped invalid packets. Rule of thumb: also check every component that writes its own iptables rules. Test on a few nodes first with a separate DaemonSet and node selector.
- **Set `nodePortAddresses: ["primary"]` in `iptables` mode too.** kube-proxy itself recommends it in its log. It reduces the number of open addresses and makes a later switch easier.
- **Set `clusterCIDR`, or another working `detectLocalMode`.** Rule of thumb: without it two groups of rules are missing, as shown above. To test it, look for the masquerade rule of any Service on a node.
- **Leave `minSyncPeriod` at 1 s.** Documented: earlier recommendations for large values are obsolete since v1.28. Raise it only if the average sync takes much longer than a second.
- **Do not raise `syncPeriod` to very large values.** Documented: this once helped, but now it harms more than it helps. It also delays the retry after an error and makes `/healthz` insensitive.
- **Do not build on kube-proxy's chains.** Documented: the project declares them internal (blog, 2022). Use your own table or chain.
- **Use policy `Local` for the client address, and then spread the pods.** Rule of thumb: example 2 shows the cost of uneven placement.
- **Give a server time between SIGTERM and closing its listener.** Rule of thumb: nodes learn about the termination at different times. Test it with a constant load of new connections during a rollout.
- **Alert on failed and overdue syncs on each node.** Rule of thumb: a single node with old rules is hard to see in service-level metrics. The next section names the metrics.
- **Do not set `externalIPs`.** Documented: the field is deprecated since v1.36, because any user who can create a Service can redirect traffic for an address of their choice (CVE-2020-8554). The gate `AllowServiceExternalIPs` still defaults to true in v1.38. Setting it to false on kube-proxy makes it ignore the field.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Connection to a cluster IP is refused at once | No usable endpoint in the cluster, so there is a `REJECT` rule. Or the pod itself refuses | Check the EndpointSlices, then the pod's port |
| Connection to a node port times out on some nodes only | `externalTrafficPolicy: Local` and no endpoint on those nodes | Expected. Use the health check node port, or policy `Cluster` |
| Pods on some nodes cannot reach a Service with `internalTrafficPolicy: Local` | No endpoint on those nodes. Packets are dropped, there is no fallback | Run the backend as a DaemonSet, or use `trafficDistribution: PreferSameNode` |
| A Service fails from one node, works from the others | kube-proxy on the *client's* node is not running, or its syncs fail | Check that node's kube-proxy log and `/healthz` |
| All new Services fail, old ones work | kube-proxy cannot reach the API server, or no longer syncs. The old rules are still in the kernel | Restore the connection. Look for `Sync failed` |
| Some connections fail right after a rollout | Clients reach pods that have already stopped listening | Delay the shutdown in the application or with a `preStop` sleep |
| A UDP client keeps sending into nothing | A stale conntrack entry in one of the gaps described above, or on another machine | Delete the entry with `conntrack -D`, use a new source port, restart the sender |
| Random resets on long connections in `nftables` mode | Packets that conntrack classifies as invalid, kernel before 6.1 | `conntrack.tcpBeLiberal: true`, or a newer kernel |
| `nf_conntrack: table full, dropping packet` in the kernel log | Too many entries for `nf_conntrack_max` | Raise `min` or `maxPerCore`. Reduce short UDP flows |
| A pod cannot reach itself through its Service, others can | Hairpin: the bridge port does not send a frame back | Turn on hairpin mode in the network plugin |
| Services fail only between pods on the same node | Bridge without `br_netfilter`: replies bypass conntrack | Load the module, or use a routed plugin |
| Pod sees a node address as the client | Masquerade, policy `Cluster` | Policy `Local`, a proxy that passes the address on, or DSR |
| Node port not reachable on a second interface after a mode change | `nftables` mode listens only on `primary` | Set `nodePortAddresses` |
| All Services on a node broken after a firewall reload | Only the `nat` table was flushed, so the canary did not notice | Restart kube-proxy. Fix the firewall script |
| kube-proxy exits with `must be iptables, nftables or blank` | `mode: ipvs` with the gate `KubeProxyIPVS` off. This will be the default from v1.40 | Change the mode, or turn the gate on for the transition |
| Services behave inconsistently after a plugin change | kube-proxy and an eBPF replacement both run, or old rules were left behind | Run only one. Remove old rules with `kube-proxy --cleanup` or a reboot |

## Debugging

### Decide which part is broken

```mermaid
flowchart TD
  A{"Does the pod answer on its own address and port?"} -- "no" --> A1["Pod or network problem, not Services"]
  A -- "yes" --> B{"Does an EndpointSlice list it as ready, with the right port?"}
  B -- "no" --> B1["Selector, probe or port name"]
  B -- "yes" --> C{"Does the cluster IP work from some nodes?"}
  C -- "yes" --> C1["Look at kube-proxy on the failing client node"]
  C -- "no" --> D{"Do the rules for the Service exist on a node?"}
  D -- "no" --> D1["kube-proxy: running? syncing? right mode? Service labelled for another proxy?"]
  D -- "yes" --> E["Follow the packet: counters, conntrack, capture"]
```

Test with the real port. `ping` to a cluster IP proves nothing, because the rules match only the protocol and port of the Service.

### Read the rules on a node

These commands only read. They need root on the node.

```bash
# Active mode
curl -s http://127.0.0.1:10249/proxyMode

# iptables mode: find the Service by its comment, then follow the hash
iptables-save -t nat | grep 'shop/web:http'
iptables-save -t filter | grep 'has no'

# nftables mode: names are readable
nft list map ip kube-proxy service-ips
nft list table ip kube-proxy | grep 'shop/web'

# ipvs mode
ipvsadm -Ln

# What conntrack knows about the Service address
conntrack -L -d 10.96.0.87
conntrack -L -p udp --orig-dst 10.96.0.200
```

Three hints. Above 1000 endpoints, the rules in the `KUBE-SVC-` load balancing part and in the `KUBE-SEP-` chains have no comments. Search for the address first and follow the chain names. With `iptables-save -c` you see packet counters. They count **connections**, not packets, in the `nat` table, since only first packets pass it. And on systems with both iptables variants, `iptables-legacy` and `iptables-nft` show different rule sets. kube-proxy uses the one in which it finds the kubelet's chains, for example `KUBE-IPTABLES-HINT`.

### Metrics

All of them have the prefix `kubeproxy_` and are of alpha stability, so names can change between versions.

| Metric | Question it answers |
|---|---|
| `sync_proxy_rules_duration_seconds` | How long does a sync take? `sync_full_...` and `sync_partial_...` split it for `iptables` and `nftables` |
| `sync_proxy_rules_last_timestamp_seconds` and `sync_proxy_rules_last_queued_timestamp_seconds` | Is a node stuck? If "queued" is much newer than the last success, yes |
| `network_programming_duration_seconds` | How long from a change to active rules? |
| `sync_proxy_rules_iptables_restore_failures_total`, `sync_proxy_rules_iptables_partial_restore_failures_total` | Do writes fail in `iptables` mode? |
| `sync_proxy_rules_nftables_sync_failures_total`, `sync_proxy_rules_nftables_cleanup_failures_total` | The same in `nftables` mode |
| `sync_proxy_rules_iptables_total` | How many rules exist, by table? |
| `sync_proxy_rules_no_local_endpoints_total` | How many Service ports with policy `Local` have no endpoint here? |
| `iptables_ct_state_invalid_dropped_packets_total` | Does the workaround for invalid packets matter here? |
| `conntrack_reconciler_deleted_entries_total`, `conntrack_reconciler_sync_duration_seconds` | Does the UDP cleanup work, and what does it cost? |
| `proxy_healthz_total`, `proxy_livez_total` | Which answers did the health endpoints give, by code? |

The metrics server listens only on localhost by default. To collect metrics from outside, set `metricsBindAddress`, and protect the port: it is plain HTTP without authentication, and it also serves the configuration.

### Logs

| Text in the log | Meaning |
|---|---|
| `No kube-proxy mode specified: defaulting to 'iptables'` | Set the mode |
| `Detect-local-mode set to ClusterCIDR, but no cluster CIDR specified for primary IP family` | Rules for pod detection are missing |
| `Not syncing iptables until Services and Endpoints have been received from master` | Startup, or no connection to the API server |
| `Failed to execute iptables-restore` | The kernel refused the rules. The lines around the error follow |
| `nftables sync failed` | The same in `nftables` mode |
| `Sync failed` with `retryingTime` | A full sync will follow |
| `IPTables canary deleted` | Another program flushed the tables |

With verbosity 2 you see the duration of each sync, with 4 the pending changes and the conntrack cleanup, and with 9 the complete rules that are sent. A general method for network problems is in [[05 - Troubleshooting Cluster Networking]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Immediate syncs | "Virtual IPs and Service Proxies": with `minSyncPeriod: 0s` kube-proxy always syncs immediately | In a configuration file, 0 is treated as "not set" and becomes 1 s for `iptables` and `nftables` (`pkg/proxy/apis/config/v1alpha1/defaults.go`). The flag `--iptables-min-sync-period=0` works | You cannot get 0 through the file. A very small value such as `1ms` comes close |
| `minSyncPeriod` for `ipvs` | The kube-proxy reference gives 1 s as the default of the flag | With a configuration file the default is 0. `defaults.go` sets no value for `ipvs` | Set it explicitly |
| Accept rules for node ports | "Virtual IPs": `iptables` mode adds rules for each NodePort Service to accept inbound traffic on that port | Accept rules by port exist only for health check node ports. Service traffic is accepted by its mark or as an established connection in `KUBE-FORWARD` (`pkg/proxy/iptables/proxier.go`) | With policy `Local`, the first packet has no mark. A `FORWARD` policy of drop can block it |
| Policy `Local` without a local endpoint, `ipvs` | "Virtual IPs": traffic is not forwarded, or is dropped | `ipvs` mode uses the endpoints of the cluster instead, if the Service uses cluster endpoints at all (`syncEndpoint` in `pkg/proxy/ipvs/proxier.go`). For outside clients the reply has the wrong source and is discarded | Do not rely on `Local` as a boundary in `ipvs` mode |
| Source address of cluster IP traffic | "Using Source IP": packets to a cluster IP from inside the cluster are never source NATed in `iptables` mode | They are for hairpin traffic, for processes on a node outside the cluster CIDR, and with `masqueradeAll` (`pkg/proxy/iptables/proxier.go`) | The statement holds for the common case, one pod to another |
| Terminating endpoints | "Virtual IPs": depends on the gate `ProxyTerminatingEndpoints`, and applies to policy `Local` | The gate no longer exists. The behaviour is always on, and applies to policy `Cluster` too (`pkg/proxy/topology.go`) | Do not set the gate. An unknown gate stops kube-proxy |
| `/healthz` | "Virtual IPs": fails if the node has a deletion timestamp. The timeout is 2 x `iptables.syncPeriod` | It also fails with the taint `ToBeDeletedByClusterAutoscaler`. The timeout uses the `syncPeriod` of the active mode (`pkg/proxy/healthcheck/proxy_health.go`, `cmd/kube-proxy/app/server.go`) | More reasons to use `/livez` for liveness |
| Skipping the kernel check | "Kernel Version Requirements": option `nftables.skipKernelVersionCheck` | The field does not exist. The code reads the environment variable `KUBE_PROXY_NFTABLES_SKIP_KERNEL_VERSION_CHECK` (`pkg/proxy/nftables/supported.go`) | The option in the file is ignored with a log message |
| Localhost node ports in `nftables` mode | "Virtual IPs": enable the gate. The help text of `--iptables-localhost-nodeports`: never allowed in other modes | The gate is beta and on by default. Only the keyword `localhost` or a loopback range is needed | Setting `nodePortAddresses` is enough |
| `NFTablesNetlink` | Feature gate page: netlink is used instead of running `nft` | Netlink is used to list objects. Rules are still written by running `nft -f -` (`vendor/sigs.k8s.io/knftables/nftables.go`) | The `nft` binary is still needed |
| Size of the conntrack table | kube-proxy reference: maximum per CPU core | The product is capped at 1,048,576 (`pkg/proxy/conntrack/sysctls.go`) | On machines with more than 32 CPUs, raise `min` if you need more |
| End of `ipvs` mode | A blog post of 2026-11-16 speaks of removal in v1.40. "Virtual IPs" and KEP-5495: disabled by default in v1.40, removed in v1.43 | v1.38.0 logs the second version | This file follows the documentation page |

> [!warning] A default-drop FORWARD policy and policy Local
> In `iptables` mode, traffic that kept its source address has no masquerade mark, so `KUBE-FORWARD` does not accept its first packet. If your host firewall drops forwarded packets by default, allow traffic to the pod range yourself, or let the network plugin do it. Many plugins add such a rule.

## Checklist

- [ ] The proxy mode is set explicitly, and it is not `ipvs`.
- [ ] I know the kernel version of every node before I choose `nftables`.
- [ ] `clusterCIDR`, or another `detectLocalMode`, matches the real pod network.
- [ ] `nodePortAddresses` is limited to the addresses that need node ports.
- [ ] No Service relies on `loadBalancerSourceRanges` to protect its node port.
- [ ] Services with policy `Local` have pods spread over the nodes, and a load balancer that uses the health check node port.
- [ ] If kube-proxy has a liveness probe, it uses `/livez`.
- [ ] Sync failures, sync duration and the age of the last sync are monitored on every node.
- [ ] The conntrack limit fits the traffic of the largest node.
- [ ] No other component depends on the `KUBE-` chains.
- [ ] I can find the chain of a given Service on a node and follow a packet through it.

## Try it yourself

These need a throwaway cluster that you can afford to break, with access to a node.

1. **Follow the hash.** Goal: connect an API object to kernel rules. Create a Service with three pods and find every rule or map entry that belongs to it on one node. Then scale to one pod and to zero. Observe which parts change, which names stay, and what replaces the rules when no endpoint is left.
2. **Watch the source address.** Goal: verify the table of source addresses. Use a server that prints the client address. Reach it by cluster IP, by node port from outside and by node port from a pod, with both external traffic policies. Observe the address and the conntrack entries on the nodes involved.
3. **Hold a connection across a rollout.** Goal: see the difference between rules and state. Keep one TCP connection and one UDP sender with a fixed source port open while you replace the pods. Observe when each one moves to a new pod, and which conntrack entries appear and disappear.
4. **Damage the rules.** Goal: learn what repairs itself. Delete one Service chain's content, then flush the whole `nat` table, then all tables. Observe the log and measure how long each repair takes.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- kube-proxy reference: `/docs/reference/command-line-tools-reference/kube-proxy/`
- kube-proxy Configuration (v1alpha1): `/docs/reference/config-api/kube-proxy-config.v1alpha1/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`
- Service: `/docs/concepts/services-networking/service/`
- Service Internal Traffic Policy: `/docs/concepts/services-networking/service-traffic-policy/`
- Using Source IP: `/docs/tutorials/services/source-ip/`
- Explore Termination Behavior for Pods And Their Endpoints: `/docs/tutorials/services/pods-and-endpoint-termination-flow/`
- Debug Services: `/docs/tasks/debug/debug-application/debug-service/`
- Linux Kernel Version Requirements: `/docs/reference/node/kernel-version-requirements/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Reconfiguring a kubeadm cluster: `/docs/tasks/administer-cluster/kubeadm/kubeadm-reconfigure/`
- Using NodeLocal DNSCache in Kubernetes Clusters: `/docs/tasks/administer-cluster/nodelocaldns/`
- Kubernetes Metrics Reference: `/docs/reference/instrumentation/metrics/`

Kubernetes blog, for history and design background:

- Kubernetes's IPTables Chains Are Not API (2022-09-07)
- NFTables mode for kube-proxy (2025-02-28)
- Kubernetes v1.36: Deprecation and removal of Service ExternalIPs (2026-05-14)
- Scheduling the removal of the kube-proxy IPVS backend (2026-11-16)

Kubernetes Enhancement Proposals, the GitHub repository `kubernetes/enhancements`, `keps/sig-network/`:

- KEP-3866 Add an nftables-based kube-proxy backend
- KEP-5343 Make nftables the default kube-proxy backend (provisional)
- KEP-5495 Deprecate ipvs mode in kube-proxy
- KEP-6032 nftables Localhost NodePort Userspace Proxy
- KEP-3453 Minimize iptables-restore input size
- KEP-1669 Proxy Terminating Endpoints
- KEP-3836 Kube-proxy improved ingress connectivity reliability

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `cmd/kube-proxy/app/server.go`, `server_linux.go`, `options.go`
- `pkg/proxy/iptables/proxier.go`, `cleanup.go`; `pkg/proxy/nftables/proxier.go`, `supported.go`, and the unit tests of both for the expected rules
- `pkg/proxy/ipvs/proxier.go`, `ipset.go`, `graceful_termination.go`
- `pkg/proxy/conntrack/cleanup.go`, `sysctls.go`
- `pkg/proxy/topology.go`, `serviceport.go`, `endpointslicecache.go`, `servicechangetracker.go`, `endpointschangetracker.go`
- `pkg/proxy/runner/bounded_frequency_runner.go`, `pkg/proxy/nodemanager/nodemanager.go`, `pkg/proxy/util/localdetector.go`, `pkg/proxy/util/nodeport_addresses.go`, `pkg/proxy/localnodeportproxy/proxy.go`
- `pkg/proxy/healthcheck/`, `pkg/proxy/metrics/metrics.go`
- `pkg/proxy/apis/config/v1alpha1/`, `pkg/proxy/apis/config/validation/validation.go`
- `vendor/sigs.k8s.io/iptables-wrappers/pkg/iptables/monitor.go`, `vendor/sigs.k8s.io/iptables-wrappers/pkg/xtables/detect.go`, `vendor/sigs.k8s.io/knftables/nftables.go`
- `cmd/kubeadm/app/componentconfigs/kubeproxy.go`, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects:

- Linux kernel documentation at v7.4: `Documentation/networking/nf_conntrack-sysctl.rst`, `Documentation/networking/bridge.rst`
- The GitHub repository `cilium/cilium` at tag v1.20.6, `Documentation/network/kubernetes/kubeproxy-free.rst`
- Calico documentation for version 3.33 (the GitHub repository `tigera/docs`, state of 2026-12-26), eBPF pages
- The GitHub repository `flannel-io/flannel` at tag v0.29.0, `Documentation/troubleshooting.md`

## Self-check questions

1. kube-proxy on a node has crashed and does not come back. Which traffic still works, and which slowly breaks?
2. A Service has three endpoints. Why do the random rules have the probabilities 1/3, 1/2 and "always"?
3. Why must the choice to masquerade be made before DNAT but carried out after routing?
4. A client outside connects to a node port with policy `Cluster`, and the chosen pod is on the same node. Which address does the pod see, and why?
5. A pod is deleted while a client has an open TCP connection to it through a Service. What happens to this connection, and what happens to new ones?
6. Why does kube-proxy clean conntrack entries for UDP but not for TCP?
7. You switch from `iptables` to `nftables` mode, and a monitoring system can no longer reach node ports on the nodes' second interface. Why?
8. Someone runs a script that flushes only the `nat` table on a node of a cluster with 5,000 endpoints. What happens, and how do you repair it?

> [!success]- Answers
> 1. The rules stay in the kernel, so existing Services continue to work with the last known endpoints. As pods are replaced, more and more rules point to addresses that no longer exist, and new Services do not work from this node.
> 2. The rules are tested one after another. The second is reached only in 2/3 of the cases and takes half of them, which is 1/3. The third takes everything that is left, again 1/3.
> 3. The reason, for example "came in through a node port" or "does not come from a pod and goes to a cluster IP", can be seen only while the original destination is still there. The new source address depends on the outgoing interface, which is known only after routing. A packet mark carries the decision between the two places.
> 4. An address of the node. With policy `Cluster` every external connection is marked for masquerade, without checking whether the chosen pod is local.
> 5. It continues, because conntrack still sends its packets to the terminating pod, until the pod closes it or ends. New connections read the updated rules and go to ready endpoints, or to terminating endpoints that still serve if there are no ready ones.
> 6. A TCP client notices the broken connection and opens a new one, which reads the current rules. A UDP client may keep sending from the same port. Each packet renews the old entry, so it would never expire.
> 7. In `iptables` mode node ports are open on all addresses by default. In `nftables` mode the default is `primary`, the primary address of the Node object. Set `nodePortAddresses` to include the second one.
> 8. The canary that is checked is in the `mangle` table, so kube-proxy does not notice. Partial syncs do not restore the jump rules, and above 1000 endpoints there is no hourly full sync. Services stay broken on this node until kube-proxy is restarted, or until something else causes a full sync.

**Next:** [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]
