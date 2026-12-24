#networking #l3 #linux

# IP Forwarding and Route Lookup

> [!abstract] What you will learn
> - What a router does to every packet, in order, and which header bytes change.
> - How longest prefix match works, by hand and in the Linux trie.
> - How the RIB, the FIB, next hops and the neighbour table divide the work.
> - How Linux picks a route: policy rules, tables, metrics, route types, VRFs and per-destination exceptions.
> - How a source address is chosen, and why the choice matters on a host with more than one uplink.
> - How reverse path filtering works and when it drops legitimate traffic.
> - How equal-cost multipath hashes flows, what happens when a path is added or removed, and what resilient hashing changes.
> - What a protocol designer can and cannot expect from forwarding nodes.

## Summary

**Forwarding** is the per-packet job of a router: check the header, look up the destination, lower the hop count, and send the packet out of the right interface to the right neighbour. **Routing** is the separate, slower job of deciding what the lookup table should contain. This file covers forwarding. [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]] and [[12 - BGP and How the Internet Is Wired]] cover routing.

The lookup uses **longest prefix match**: of all routes that cover the destination address, the one with the most specific prefix wins. This rule is what lets the internet summarise millions of addresses into one route and still make exceptions.

Linux adds three things around that basic lookup. Policy rules choose which table to look in, using more than the destination. Multipath routes spread flows over several next hops by hashing header fields. Per-destination exceptions remember facts learned later, such as a smaller path MTU.

A few facts matter most to a protocol designer. A router keeps no memory of your flow. The two directions of a conversation are routed independently. Packets of one flow stay on one path only while the hash inputs and the set of next hops stay the same. And a router can spread your traffic only if it can find something in the header that differs between flows.

## New terms in this file

| Term | Meaning |
|---|---|
| Prefix | A block of addresses written as address/length, such as `203.0.113.0/24`. The length says how many leading bits are fixed. |
| Route | A rule that says "for this prefix, do this": usually send to a next hop out of an interface. |
| Next hop | The IP address of the neighbour that gets the packet next. On the last hop it is the destination itself. |
| RIB (Routing Information Base) | Everything the routing protocols and the administrator have offered, including routes that lost. |
| FIB (Forwarding Information Base) | The table used to forward packets, holding only what won. |
| LPM (longest prefix match) | The rule that the most specific matching prefix wins. |
| ECMP (equal-cost multipath) | One prefix with several equally good next hops, used at the same time. |
| VRF (virtual routing and forwarding) | A separate routing table bound to a set of interfaces, so one machine acts like several routers. |
| RPF (reverse path forwarding) | Checking a packet's source address against the routing table. |
| Martian | A packet with a source or destination address that should not appear there. |

## What a router does to each packet

RFC 1812, section 5.2.1, describes the IPv4 forwarding algorithm. It is a description of the required effect, not of the code: an implementation may work differently as long as the result is the same. The table maps those steps to Linux v7.4.

| Step | What happens | What changes in the packet | Where in Linux |
|---|---|---|---|
| 1. Receive | The link layer hands over an IP packet addressed to the router's MAC address | The old Ethernet header is removed | `ip_rcv_core()` |
| 2. Validate | Version, header length, header checksum and total length are checked. A bad packet is dropped without an error message | Nothing | `ip_rcv_core()` |
| 3. Look up | The destination decides: deliver locally, forward, or reject | Nothing | `ip_route_input_slow()` |
| 4. Check the source | Invalid sources are dropped, and the reverse path is checked if configured | Nothing | `fib_validate_source()` |
| 5. Check the TTL | If the TTL (Time to Live) is 1 or 0, drop and send ICMP Time Exceeded | Nothing | `ip_forward()` |
| 6. Check the size | If the packet is larger than the outgoing MTU and may not be fragmented, drop and send an ICMP error | Nothing | `ip_forward()` |
| 7. Rewrite | TTL goes down by one and the header checksum is updated | TTL, header checksum | `ip_decrease_ttl()` |
| 8. Filter | The netfilter `forward` hook runs | Whatever the rules say | `NF_INET_FORWARD` |
| 9. Resolve | The next hop's MAC address is found through ARP or Neighbor Discovery | Nothing | `ip_finish_output2()` |
| 10. Transmit | A new link-layer header is added and the packet is queued | New source and destination MAC | `neigh_output()`, then the qdisc |

Several details in this order have visible effects:

- **Local delivery is decided before the TTL is checked.** RFC 1812, section 4.2.2.9, says a router must not drop a packet addressed to itself because its TTL is 0 or 1. This is why traceroute can reach the last router.
- **The TTL and MTU checks in Linux come before the `forward` filter hook.** A packet that expires here produces an ICMP Time Exceeded even if a forward rule would have dropped it.
- **The source and destination IP addresses do not change.** Only NAT changes them, and NAT is not part of forwarding. See [[13 - NAT, Firewalls and Middleboxes]].
- **The router does not look at the transport header** to pick a route, unless multipath hashing or a policy rule asks for it.

IPv6 is the same with less work. There is no header checksum to verify or update. The field is called Hop Limit, and RFC 8200, section 3, says the packet is discarded if the value was zero on arrival or becomes zero after the decrement. Routers never fragment IPv6, so a packet that is too large always produces an ICMPv6 Packet Too Big message. See [[08 - IPv6]] and [[09 - ICMP, Path MTU and Fragmentation]].

### Why the hop count exists

The hop count is a safety device. Routers update their tables at different moments, so for a short time two routers can point at each other. Without a limit, looping packets would circulate forever and new ones would keep arriving. RFC 1812, section 5.3.1, calls this function critical to ensuring that routing problems cannot melt down the network. The original design also used the field as a clock in seconds. That use died: the same section makes only the decrement by at least one mandatory.

### Fast path and slow path

Every step above must fit in the time between packets. At 100 Gbit/s, minimum-size Ethernet frames arrive every 6.72 ns (the sum is in the worked examples). Hardware routers meet this by running a fixed pipeline for ordinary packets, the **fast path**, and passing odd ones to a general-purpose processor, the **slow path**. The slow path is far smaller and usually rate limited. Anything that makes a packet unusual, such as IP options or an expired TTL, risks sending it there. That is a major reason why options are little used on the internet, as [[07 - IPv4]] explains.

## Longest prefix match

A destination address usually matches several routes. RFC 1812, section 5.2.4.3, defines the choice as a series of pruning steps, applied in order:

1. **Basic match.** Drop every route whose prefix does not cover the destination.
2. **Longest match.** Keep only the routes with the longest prefix.
3. **Weak TOS.** If the router considers the old Type of Service field, prefer routes with a matching value. This step is optional.
4. **Best metric.** Among routes from the same routing domain, keep the lowest metric.
5. **Vendor policy.** Whatever else the router uses to break ties.

The order matters. **Prefix length always beats metric.** A `/24` with a terrible metric wins over a `/16` with a perfect one. A common mistake is to add a "preferred" route with a low metric and wonder why a more specific route still takes the traffic.

The default route, `0.0.0.0/0` or `::/0`, is not a special case. It is a prefix of length zero, so it matches everything and loses to everything else.

### Why longest match

CIDR (Classless Inter-Domain Routing, RFC 4632) lets a provider announce one short prefix for many customers. Longest match makes exceptions possible: a customer that is also reachable through a second provider announces its own longer prefix, and routers follow it without any change to the summary.

Summaries carry a risk. If a router announces the aggregate `198.51.100.0/24` but has lost the route to one part of it, a packet for that part may match the router's own default route and go back where it came from. That is a loop. RFC 4632, section 5.1, therefore requires a router that generates an aggregate to discard packets that match the aggregate but none of its more specific routes. In practice you install a discard route for every aggregate you announce. The kernel will not do this for you:

```text
ip route add blackhole 198.51.100.0/24 metric 4294967295
```

The high metric keeps the discard route out of the way if a real route for the same prefix appears. More specific routes win anyway.

IPv6 uses the same rule. RFC 7608 requires forwarding to handle every prefix length up to `/128`, so do not design anything that assumes routing stops at `/64`.

### How the lookup is made fast

A list of routes checked one by one would be too slow. The usual answer in software is a **trie**, a tree that branches on the bits of the address. Walking down follows the destination's bits. The last matching prefix seen on the way is the answer.

A plain binary trie for IPv4 can need up to 32 steps, each a possible cache miss. Linux uses an **LC-trie** (level-compressed trie) for IPv4, described in the kernel document `fib_trie.rst`. It improves on the binary trie in two ways:

- **Path compression** skips bits where there is no branching. Because bits were skipped, the full key is stored in the leaf and checked there.
- **Level compression** merges several levels into one node with a larger child array, so one memory read can consume many bits.

If the walk reaches a leaf that does not match, the lookup backtracks: it clears the lowest set bit of the child index and tries again, which moves it towards shorter prefixes.

IPv6 has a different structure in Linux, a tree in `net/ipv6/ip6_fib.c`. The result is the same rule.

Hardware routers often use TCAM (ternary content-addressable memory), which compares a key with all entries in parallel and can treat bits as "don't care". Others use fast static memory (SRAM). RFC 4984, the report of the 2006 IAB workshop on routing and addressing, discusses how growth of the global table drives FIB memory size and cost. For a designer the message is simple: **every prefix that cannot be summarised costs memory in every router that carries it.**

## RIB, FIB, next hops and neighbours

Four tables work together, and they change at different speeds.

| Table | Question it answers | Filled by | Where to look on Linux |
|---|---|---|---|
| RIB | Which routes were offered, and by whom? | Routing daemons, static configuration | The daemon, for example FRRouting |
| FIB | For this destination, which next hop and interface? | The RIB's winners, the kernel, the administrator | `ip route show table all` |
| Next-hop objects | What does "next hop 7" mean right now? | Routing daemons, the administrator | `ip nexthop show` |
| Neighbour table | Which MAC address has this next hop? | ARP and Neighbor Discovery | `ip neigh show` |

**Between RIB and FIB** the router must choose between protocols, not only between paths. OSPF and BGP metrics cannot be compared with each other. RFC 1812, section 5.2.4.4, suggests an administrative preference per route source, also called administrative distance. The Linux kernel has no such field. It has a single 32-bit metric, called priority inside the kernel, and lower wins. The kernel's VRF document notes that FRRouting reads the metric as two parts: the upper byte is the administrative distance and the lower three bytes are the priority.

**Next hops must be directly reachable.** When you add an IPv4 route with a gateway, the kernel looks up the gateway and rejects the route with "Nexthop has invalid gateway" unless it is on a connected link. The kernel does not resolve a gateway through another gateway. A routing daemon does that work first and installs the final answer. The `onlink` flag skips the check.

**Next-hop objects** give a next hop an identity. Without them, each route carries its own copy of the next hop. If 100,000 routes share a failed neighbour, 100,000 routes must be rewritten. With an object, the routes hold an id and one update changes them all. The kernel documentation for `nexthop_compat_mode` explains that, by default, old-style notifications are still sent for each route that uses the object. A system that understands the new API can turn that off to get the full benefit.

A next hop may even be of another address family. RFC 8950 defines how BGP advertises IPv4 prefixes with an IPv6 next hop, and Linux accepts `via inet6 ADDRESS` on an IPv4 route. The next hop is only used to find a link-layer address, so its family does not have to match the packet's.

### Connected, local and static routes

Assigning an address creates routes. Suppose a host gets `192.0.2.10/24` on `eth0`:

| Route | Table | Meaning |
|---|---|---|
| `192.0.2.0/24 dev eth0 scope link` | `main` | Connected route: these addresses are on this link, so resolve them directly |
| `local 192.0.2.10 dev eth0` | `local` | Deliver to this host |
| `broadcast 192.0.2.255 dev eth0` | `local` | Subnet broadcast |

"Is this packet for me?" is therefore not a separate test in Linux. It is a route lookup that returns a route of type `local`.

A **static route** is one an administrator writes. It is simple and predictable, and it does not notice failure beyond its own interface. If the next-hop router dies while the link stays up, a static route keeps sending packets into the hole.

### Route types

Routes can also say "no". The types behave differently for forwarded packets and local senders (sources: `ip-route(8)`, `net/ipv4/fib_semantics.c` and `net/ipv4/route.c`).

| Type | Forwarded IPv4 packet | Local sender gets | Lookup continues? |
|---|---|---|---|
| `unicast` | Sent to the next hop | | No |
| `blackhole` | Dropped silently | `EINVAL` | No |
| `unreachable` | ICMP Host Unreachable (code 1) | `EHOSTUNREACH` | No |
| `prohibit` | ICMP Communication Administratively Prohibited (code 13) | `EACCES` | No |
| `throw` | As if the table had no route | `ENETUNREACH` if nothing else matches | Yes, with the next rule |

Prefer `unreachable` to `blackhole` inside your own network. An application that gets an error can fail at once. One that gets silence waits for a timeout. Use `blackhole` where answering would cost too much, for example when absorbing an attack.

## The Linux route lookup

The full lookup has more inputs than the destination.

```mermaid
flowchart TD
  A["Flow key: destination, source, DSCP, mark, input interface, user id, ports"] --> B["Next policy rule, lowest priority number first"]
  B --> C{"Selector matches?"}
  C -- "no" --> B
  C -- "yes" --> D["Longest prefix match in that rule's table"]
  D --> E{"Result?"}
  E -- "no route, throw, or suppressed" --> B
  E -- "blackhole, unreachable, prohibit" --> F["Stop with an error"]
  E -- "one next hop" --> H["Per-destination exception, if any"]
  E -- "several next hops" --> G["Hash the flow, pick one"]
  G --> H
  H --> I["Output interface, gateway, MTU, source address"]
```

### Tables and rules

Linux has many routing tables, each with a number. Three exist from the start: `local` (255), `main` (254) and `default` (253). A list of rules, the routing policy database, decides which table to consult. The starting rules are:

```text
0:      from all lookup local
32766:  from all lookup main
32767:  from all lookup default
```

IPv4 has all three. IPv6 creates only the first two. Rules are tried from the lowest number up. A rule can match on source and destination prefix, input or output interface, DSCP (the traffic-class bits of the IP header), firewall mark, user id, IP protocol, ports and tunnel id. In IPv6 it can also match on the flow label. The full list is in `ip-rule(8)`.

The important behaviour is what happens on a miss. **If the chosen table has no matching route, the lookup moves on to the next rule.** It does not fail. If the table does have a match, even a default route, the search ends there. So a table with a default route is final, and a table without one is only a set of overrides.

Longest prefix match therefore works **inside one table only**. A `/0` in a table consulted first beats a `/32` in a table consulted later.

Two tools soften this:

- `throw` routes say "for this prefix, act as if this table had nothing".
- `suppress_prefixlength N` on a rule rejects results whose prefix length is N or less. The common use is `lookup main suppress_prefixlength 0`: use the main table for specific routes but ignore its default route, then let a later rule supply another default. VPN clients use this pattern.

> [!warning] A partial table fails open
> If you use a separate table to keep traffic inside a tunnel, and the tunnel's routes disappear, the lookup falls through to `main` and the traffic leaves by the ordinary default route. End such a table with an `unreachable default` route with a high metric, so that it fails closed.

While no custom rule exists, Linux skips the rule list. It keeps `local` and `main` in one merged trie, so a packet with a matching route needs a single table lookup. Adding the first custom rule splits them (`fib_unmerge()`) and turns on the general path. The cost per packet then grows with the number of rules, because rules are a list checked in order, not a tree. **Rule of thumb:** keep the rule list short and put the variety in the tables, because a table lookup scales and a rule list does not. Test it by measuring packet rate with 10 and with 1,000 rules that do not match.

### Metrics

Within one table, several routes for the same prefix can coexist if their metrics (or DSCP values) differ. The lowest metric wins and the others wait as backups. A backup takes over only when the better route is removed or its interface goes down.

"Interface down" has a trap in it. Losing carrier (the cable is out, the interface is still administratively up) marks the next hop `linkdown`, but by default Linux still uses the route. To skip such routes:

```properties
net.ipv4.conf.all.ignore_routes_with_linkdown = 1
```

The default is 0.

### Learned exceptions, and the cache that was removed

Linux once had an IPv4 **route cache**: a table with one entry per recent source and destination pair. The kernel documentation says it is no longer used from version 3.6 on. The idea has an inherent weakness. The size of such a cache is set by whoever sends the packets, so a flood with many addresses fills it with useless entries, and performance collapses when it is needed most. An uncached trie lookup costs about the same for every packet, whoever sends it.

What remains is small and bounded:

- **One prepared result per next hop**, used by everything that goes that way. Outgoing results are kept per CPU.
- **Next-hop exceptions** for destinations that differ from their route. The two sources are a path MTU learned from an ICMP error and a gateway learned from an ICMP redirect.

The IPv4 exception table (`fib_nh_exception`) is created on demand for each next hop, with 2,048 buckets of a few entries each. The maximum depth of a bucket is partly random. A comment in the code gives the reason: to avoid some side-channel attacks. State that outsiders can fill and probe can leak information, so predictable eviction is a risk of its own.

A learned path MTU expires after 10 minutes by default (`mtu_expires`), and is never stored below 552 bytes (`min_pmtu`). When a route has several next hops, the MTU is recorded on every one of them, because the kernel cannot tell which path the error describes. IPv6 has its own exception table with the same purpose.

```properties
net.ipv4.route.mtu_expires = 600
net.ipv4.route.min_pmtu = 552
```

By default a **forwarding** Linux box ignores learned path MTUs and uses the MTU of the route or the interface (`ip_forward_use_pmtu = 0`). The documentation explains that such messages are easily forged and could make a router fragment other people's traffic.

## Source address selection

A sender that did not bind an address needs one chosen for it. The choice decides where replies go, because replies are routed to that address.

### Who may send what: the two host models

RFC 1122, section 3.3.4.2, describes two models for a host with several interfaces, and takes no side.

| | Strong host model | Weak host model |
|---|---|---|
| Accepts a packet for an address on another interface | No | Yes |
| Sends with a source address from another interface | No | Yes |
| Outgoing lookup uses | Source, destination, TOS | Destination, TOS |

Linux follows the weak model by default. The kernel documentation puts it this way: IP addresses are owned by the complete host, not by particular interfaces. This makes communication more likely to succeed and is a source of surprise with two uplinks: **choosing a source address does not choose the uplink**. The route lookup does that, and by default it looks only at the destination.

### IPv4

RFC 1122 sets few rules: reply from the address that was addressed, let the application choose, and otherwise pick one. Linux decides in this order:

1. The address the application bound or requested.
2. The `src` attribute of the matching route.
3. A primary address on the outgoing interface, preferring one in the same subnet as the gateway.
4. If that interface has none, a suitable address from another interface.

### IPv6

An IPv6 interface always has several addresses, so the choice is standardised. RFC 6724, section 5, compares candidates pair by pair. The first rule that separates them decides.

| Rule | Prefer the address that |
|---|---|
| 1 | Equals the destination |
| 2 | Has a suitable scope |
| 3 | Is not deprecated |
| 4 | Is a home address (Mobile IPv6) |
| 5 | Is on the outgoing interface |
| 5.5 | Is in a prefix advertised by the chosen next-hop router |
| 6 | Has the same policy label as the destination |
| 7 | Is temporary rather than public (a privacy measure) |
| 8 | Shares the longest prefix with the destination |

RFC 10076 (November 2026) updates this. Rule 5.5 was optional, for implementations that track which router advertised which prefix. It is now required of all nodes. The RFC also changes the default policy table so that ULAs (unique local addresses, the private range of IPv6) rank above IPv4, and requires nodes to recognise "known-local" ULA prefixes and prefer those over global addresses.

Rule 5.5 exists because of a real failure. Take a home with two internet providers, each giving out its own IPv6 prefix through its own router on the same link. If the host uses provider A's address but sends through provider B, provider B sees a source address that is not its own and may drop the packet. The interface is the same for both, so rule 5 cannot help.

> [!warning] Linux v7.4 does not implement rule 5.5
> A Linux host with prefixes from two routers on one link can pair the wrong source address with the wrong router. See `Where standards and implementations differ` below. Until that changes, use source-based policy rules on such hosts.

A server with UDP sockets needs its own care: a socket bound to the wildcard address answers from whatever address the lookup picks, which may not be the one the client contacted. The client then ignores the reply. The fix is to read the destination address of each request and set it as the source of the reply. See [[19 - UDP and Datagram Transport]].

## Reverse path filtering

Destination-based forwarding never needs the source address, so by default nobody checks it. That makes source spoofing possible, and with it reflection attacks. BCP 38 (RFC 2827) asks networks to drop packets with impossible sources at the edge. Unicast RPF automates this using the routing table.

| Mode | Test | Works when | Fails when |
|---|---|---|---|
| Strict (RFC 3704, section 2.2) | The route back to the source uses the interface the packet came in on | Paths are symmetric: single-homed customers, access subnets | Any asymmetric routing: legitimate packets are dropped |
| Feasible path (section 2.3) | The source is reachable over that interface by any known route, not only the best | Multihomed customers that announce the same prefixes everywhere | Announcements differ between links |
| Loose (section 2.4) | Any route to the source exists | Links to other providers | It catches almost nothing: with a default route every source passes |
| Enhanced feasible path (RFC 8704) | The source belongs to an origin network seen on customer links | Provider edge with multihomed customers | Needs BGP data that a plain FIB does not have |

RFC 8704, section 3.7, gives the current recommendation: access lists for directly connected subnets, strict for single-homed customers, enhanced feasible path on other customer links, and loose on peer and transit links.

On Linux the switch is per interface, for IPv4 only:

```properties
net.ipv4.conf.all.rp_filter = 0
net.ipv4.conf.eth0.rp_filter = 1
```

The value 0 is off, 1 is strict, 2 is loose. **The higher of `all` and the interface value applies.** With `all = 1`, setting an interface to 0 changes nothing, while setting it to 2 makes it loose. The kernel default is 0, and the documentation notes that some distributions turn it on in startup scripts. Check the live value, never the assumption. RFC 1812, section 5.3.8, requires the check to be off by default because it can wrongly discard valid packets when paths are asymmetric.

Two details of the Linux check:

- For a multipath route back to the source, the test passes if **any** of its next hops uses the arrival interface. Strict mode with ECMP is therefore less strict than it sounds, and it works.
- The reverse lookup goes through the policy rules, but without the packet's firewall mark unless `src_valid_mark` is 1. If you route by mark and use strict mode, valid packets can be dropped.

For IPv6 there is no such sysctl. Use an nftables `fib` expression or the ip6tables `rpfilter` match.

## Several next hops: ECMP

When a routing protocol finds several paths of equal cost, a router can use all of them. This multiplies capacity and shortens recovery, because the surviving paths are already installed. Modern datacenter fabrics are built on it, as [[34 - Datacenter Networks]] shows.

### Why routers hash instead of taking turns

Sending packets to the next hops in turn balances load perfectly and breaks transports. RFC 2991, section 2, gives the reasons:

- **Reordering.** Paths have different latency, so packets overtake each other. TCP can take that for loss.
- **Path MTU.** Paths may have different MTUs, so the path MTU changes from packet to packet.
- **Debugging.** Ping and traceroute show a mixture of paths.

So routers balance per **flow**. In this series a flow is the packets sharing a 5-tuple (protocol, source and destination address, source and destination port), but a router may use fewer fields. They hash header fields that are constant within a flow and use the hash to choose the next hop. The router stores nothing, and the same flow gets the same answer. The price is uneven load: the hash balances the number of flows, not bytes. Two large flows on the same link collide even if the other links are idle.

### Which fields go into the hash

On Linux this is a sysctl, separately for each family:

```properties
net.ipv4.fib_multipath_hash_policy = 1
net.ipv6.fib_multipath_hash_policy = 1
```

| Policy | IPv4 input | IPv6 input |
|---|---|---|
| 0 (default) | Source and destination address | Source and destination address, flow label, next header |
| 1 | 5-tuple | 5-tuple, without the flow label |
| 2 | As 0, but using the inner addresses if the packet is a tunnel | The same idea, with inner flow label |
| 3 | Fields chosen in `fib_multipath_hash_fields` | The same |

These choices have consequences.

**IPv4 policy 0 uses one path between two hosts**, however many connections they open. That is safe and balances badly between two busy machines. Policy 1 spreads connections.

**Fragments do not carry ports.** Only the first fragment of a datagram has the transport header. Linux therefore leaves the ports out of the hash for every fragment, including the first, so all fragments of a datagram stay together. They may still take a different path from the unfragmented packets of the same flow. RFC 8900, section 3.5, describes the general problem.

**Unknown protocols have no ports.** The Linux flow dissector finds ports, or an equivalent value, for TCP, UDP, UDP-Lite, DCCP, SCTP, ESP and AH (`proto_ports_offset()`). A new IP protocol number gets none, so all its traffic between two addresses uses one path under IPv4.

**ICMP errors should follow the flow they describe.** The source of an ICMP error is a router, not your peer, so hashing the outer header sends it to a different server behind an ECMP hop. RFC 7690 documents this for ICMPv6 Packet Too Big. With policy 0, Linux hashes the addresses of the packet quoted inside the error. With policy 1 it hashes the outer header, and the error can land on the wrong server.

**The flow label is meant for exactly this.** In IPv6 the sender can put flow identity into the fixed header, where a router finds it without searching past extension headers. RFC 6438, section 3, says routers must include at least source address, destination address and flow label in the hash. RFC 6437, section 2, adds the caution that routers must not depend on the label alone, because a sender may set it to zero or badly.

> [!warning] Moving IPv6 to policy 1 removes the flow label from the hash
> Tunnels that carry their entropy only in the outer flow label, as RFC 6438 describes, then collapse onto one path. See `Where standards and implementations differ` below.

**Every tier needs its own seed.** If two routers in a row use the same hash function with the same inputs, the second one receives only flows that already hashed one way, and sends them all the same way. The other links stay empty. This is called **polarization** (RFC 9262, section 5.1.7, has a worked figure). Linux avoids it by default with a random seed for each boot. `fib_multipath_hash_seed` sets a fixed one, which is useful when two machines must agree and harmful when they are stacked.

### From hash to next hop

| Method | How it chooses | Flows that move when one of N next hops is removed | Cost per packet |
|---|---|---|---|
| Modulo-N | hash mod N | (N-1)/N | Constant |
| Hash-threshold (RFC 2992) | Divide the hash range into N regions | Between 1/4 and 1/2 | Constant |
| Highest random weight (RFC 2991) | Hash the flow with each next hop, take the highest | 1/N, the minimum | Proportional to N |
| Resilient table | hash mod buckets, the bucket names the next hop | About 1/N | Constant, plus memory |

1/N is the least possible, since the flows on the removed next hop must go somewhere. Everything above that is unnecessary damage to healthy flows.

**Linux uses hash-threshold for ordinary multipath routes.** It gives each next hop an upper bound in a 31-bit range, in proportion to its weight. Weighted multipath is only a matter of unequal regions.

### Resilient next-hop groups

If ECMP spreads flows over routers that all lead to the same place, moving a flow causes some reordering. If it spreads flows over **servers**, moving a flow kills it: the new server has never heard of the connection. For that case Linux offers resilient groups, described in `nexthop-group-resilient.rst`:

```text
ip nexthop add id 1 via 192.0.2.2 dev eth0
ip nexthop add id 2 via 192.0.2.3 dev eth0
ip nexthop add id 10 group 1/2 type resilient buckets 128 idle_timer 120 unbalanced_timer 0
ip route add 203.0.113.0/24 nhid 10
```

The hash selects one of a fixed number of buckets, and each bucket holds a next hop. When a next hop is removed, only its own buckets are reassigned. When one is **added**, some buckets should move to it, but each may contain live flows. The kernel waits until a bucket has been idle for `idle_timer` (default 120 seconds) and only then moves it. With `unbalanced_timer` at its default of 0 it never forces a move, so a busy group may stay uneven forever. That is the trade: stable flows against even load.

This softens the damage but does not remove it. The table is local to one router, and flows on the failed next hop still move. Load balancers that need more add connection tracking and consistent tables shared between machines. See [[33 - Load Balancing and Proxies]].

### When a next hop fails

ECMP protects you only if the router notices. The signals, from fastest to slowest:

- **Interface down.** The next hop is marked dead and the regions are recalculated.
- **Carrier lost.** The next hop is skipped only with `ignore_routes_with_linkdown = 1`.
- **Neighbour stops answering ARP.** Ordinary IPv4 multipath routes ignore this by default, and the documentation warns that packets could be directed to a failed next hop. `fib_multipath_use_neigh = 1` turns the check on. Groups of next-hop objects with the default type always check it.
- **The router is alive but its path is broken.** Nothing in the local kernel can see this. It needs a routing protocol or BFD, covered in [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]].

### Endpoints can choose to move

The end host has the best information about a broken path: its own packets are not arriving. If the host can change a hash input, it can move its flow without the network's help. Linux TCP does this. After a retransmission timeout it draws a new random value for the socket, which changes the flow label it sends over IPv6. In Linux v7.4 the same value also selects the local ECMP path for IPv6 TCP under policy 0, and the cached route is dropped so that the next packet can take a different one. IPv4 has no such field, so IPv4 TCP cannot do this.

## VRFs

A VRF is a routing table with interfaces attached. Linux implements it as a device. You create the device with a table number and make interfaces its members. Packets arriving on a member are looked up in that table, and so are packets from sockets bound to the VRF device.

```text
ip link add vrf-blue type vrf table 10
ip link set dev vrf-blue up
ip route add table 10 unreachable default metric 4278198272
ip link set dev eth1 master vrf-blue
```

One policy rule with priority 1000, of type `l3mdev`, serves all VRFs. It asks "does this packet belong to a VRF device, and which table does that have?".

The third command matters. Without a default route in the VRF's table, a miss falls through to the next rule, which is `main`, and the tenant's packet leaves by another tenant's route. The kernel's document includes this unreachable default as part of the setup.

The rule for the `local` table has priority 0, so it runs **before** the VRF rule. If isolation of the host's own addresses matters, move the local rule below the VRF rule (the kernel's own tests add it again at priority 32765 and remove the original).

How a VRF compares with its neighbours:

| | VLAN | VRF | Network namespace |
|---|---|---|---|
| Separates | Layer 2 | Layer 3 routing | The whole network stack |
| Interfaces visible to one process | All | All | Only those in its namespace |
| A service can serve several | Not applicable | Yes, with `tcp_l3mdev_accept` or one socket per VRF | Needs a process or a socket per namespace |

Containers use namespaces, covered in [[35 - Container and Cloud Networking]]. Routers that serve many tenants use VRFs.

## Turning a host into a router

Linux does not forward by default. A packet for someone else that arrives on a host is dropped without an ICMP error.

```properties
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1
```

These are not simple switches:

- **`ip_forward` resets other settings.** The documentation says a change resets all configuration parameters to their default state, for hosts (RFC 1122) or for routers (RFC 1812). Set it first and tune afterwards.
- **IPv4 can forward per interface.** `net.ipv4.conf.IFACE.forwarding` controls packets received on that interface.
- **IPv6 `forwarding` changes the host's role.** With it on, the machine ignores Router Advertisements unless `accept_ra` is 2. A server that learned its default route that way loses it when forwarding is enabled, often by a container runtime. To forward on only some interfaces, use `force_forwarding`.

| Setting | Default | What it does |
|---|---|---|
| `net.ipv4.conf.*.send_redirects` | 1 | Tell a sender on the same link about a better first hop |
| `net.ipv4.conf.*.accept_redirects` | 1 on hosts, 0 on routers | Accept such advice |
| `net.ipv4.conf.*.accept_source_route` | Off in effect, since `all` is 0 | Accept packets that carry their own route |
| `net.ipv4.conf.*.bc_forwarding` | 0 | Forward directed broadcasts, which RFC 2644 requires to be off by default |
| `net.ipv4.conf.*.route_localnet` | 0 | Allow `127.0.0.0/8` to be routed |
| `net.ipv4.conf.*.log_martians` | 0 | Log packets with impossible addresses |

**Documented:** a router that runs a routing protocol must not use paths learned from ICMP redirects (RFC 1812, section 5.2.7.2). **Rule of thumb:** turn off both sending and accepting redirects on machines that route on purpose, because redirects change forwarding behind the back of the configuration. Test it by listing exceptions with `ip route show cache` before and after.

## Worked examples

> [!info] How these examples were built
> All are illustrative. The packet bytes were built offline with scapy and the checksums recomputed by a separate script. The flow percentages come from a simulation with 200,000 random hash values. Nothing was sent or captured.

### Example 1: one destination, five routes

The destination is `203.0.113.80`. The last byte, 80, is `01010000` in binary.

| Route | Metric | Covers the destination? | Why |
|---|---|---|---|
| `0.0.0.0/0` | 100 | Yes | Length 0 matches everything |
| `203.0.112.0/22` | 10 | Yes | Covers 203.0.112.0 to 203.0.115.255 |
| `203.0.113.0/24` | 20 | Yes | First 24 bits equal |
| `203.0.113.64/26` | 500 | Yes | First two bits of the last byte: `01` = `01` |
| `203.0.113.128/25` | 5 | No | First bit of the last byte: `0` is not `1` |

Four routes match and the longest is `/26`. It wins although its metric of 500 is the worst. The `/25` has the best metric and does not match, so it never competes.

Now suppose the `/26` is withdrawn. The next packet uses the `/24` with no error and no pause. That silent fallback is useful for redundancy and dangerous when the shorter route points somewhere you did not intend.

### Example 2: what one hop does to the bytes

[[07 - IPv4]] decodes the header field by field. This example follows the checksum arithmetic inside the router.

A 100-byte UDP datagram from `198.51.100.10` to `203.0.113.80` reaches a router with TTL 64. This is the IPv4 header:

```text
45 00 00 64  1c 46 40 00  40 11 b7 b4  c6 33 64 0a  cb 00 71 50
                          ^^    ^^^^^
                          TTL   header checksum
```

The router lowers the TTL from `0x40` to `0x3f`. The checksum must change too. The long way is to add all ten 16-bit words with the checksum field as zero:

```text
4500 + 0064 + 1c46 + 4000 + 3f11 + 0000 + c633 + 640a + cb00 + 7150 = 0x34748
fold the carry:  0x4748 + 0x3 = 0x474b
complement:      ~0x474b      = 0xb8b4
```

The short way uses only the word that changed. RFC 1624 gives `HC' = ~(~HC + ~m + m')`, where `m` is the old word and `m'` the new one. TTL and Protocol share a word, so `m = 0x4011` and `m' = 0x3f11`:

```text
~HC = ~0xb7b4 = 0x484b
~m  = ~0x4011 = 0xbfee
m'            = 0x3f11
sum           = 0x1474a, fold: 0x474a + 1 = 0x474b
HC'           = ~0x474b = 0xb8b4
```

Both give `0xb8b4`. The checksum rose by `0x0100` because the TTL byte fell by one in the upper half of its word. `ip_decrease_ttl()` does exactly that: add `0x0100`, and add one more if the result reached `0xffff`.

The extra condition is the interesting part. Take an old checksum of `0xfeff`. Adding `0x0100` gives `0xffff`, but recomputing from scratch gives `0x0000`. Both mean zero in ones' complement arithmetic, and a receiver that compares bit by bit would reject the first. The earlier method in RFC 1141 had this bug, and RFC 1624 corrected it.

The result on the wire, with every other byte the same:

```text
45 00 00 64  1c 46 40 00  3f 11 b8 b4  c6 33 64 0a  cb 00 71 50
```

An incremental update has another advantage: if the header was corrupted inside the router, the error is carried along, and the next hop detects it. RFC 1812, section 4.2.2.5, mentions this benefit. A full recomputation would make the corrupted header look valid.

### Example 3: ECMP regions, and losing a next hop

Three next hops have equal weight. Linux divides the range 0 to 2^31 - 1. Each upper bound is `round(running weight x 2^31 / total weight) - 1`:

| Next hop | Weight | Upper bound |
|---|---|---|
| A | 1 | 715,827,882 |
| B | 1 | 1,431,655,764 |
| C | 1 | 2,147,483,647 |

A flow whose hash is 900,000,000 is above A's bound and not above B's, so it uses B. With weights 2, 1, 1 the bounds become 1,073,741,823, 1,610,612,735 and 2,147,483,647, and the same flow uses A.

Now take four equal next hops A, B, C, D, and remove B. How many flows change path?

| Method | Formula | Expected | Simulated |
|---|---|---|---|
| Modulo-N | (N-1)/N | 75% | 75.0% |
| Hash-threshold | ((K-1)K + (N-K)(N-K+1)) / (2N(N-1)), with K = 2 | 33.3% | 33.4% |
| Highest random weight | 1/N | 25% | 24.9% |
| Resilient, 128 buckets | B's 32 buckets of 128 | 25% | 25.1% |

Only 25% of flows were on B. With modulo-N, another 50% were moved for nothing. With hash-threshold the position matters: removing A, at the edge, gives K = 1 and moves 50%. RFC 2992 therefore recommends adding new regions in the middle.

### Example 4: a host with two uplinks

A server has `192.0.2.10/24` on `eth0` (gateway `192.0.2.1`) and `198.51.100.10/24` on `eth1` (gateway `198.51.100.1`). The default route points at `eth0`. A client at `203.0.113.80` connects to `198.51.100.10`.

```mermaid
sequenceDiagram
  participant C as "Client 203.0.113.80"
  participant B as "Provider B, eth1"
  participant S as "Server"
  participant A as "Provider A, eth0"
  C->>B: "SYN to 198.51.100.10"
  B->>S: "arrives on eth1"
  Note over S: "Lookup for 203.0.113.80 uses the default route, eth0"
  S->>A: "SYN-ACK from 198.51.100.10"
  Note over A: "Not provider A's address: dropped by ingress filtering"
```

Walk through the failure:

1. With `rp_filter = 1` on `eth1`, the SYN itself is dropped. The route back to `203.0.113.80` uses `eth0`, not `eth1`.
2. With `rp_filter = 0`, the SYN is accepted. The reply has the correct source address and leaves through the wrong provider.
3. Provider A follows BCP 38 and drops it. The client sees a timeout.

The repair is to let the source address take part in the lookup:

```text
ip route add default via 198.51.100.1 dev eth1 table 101
ip rule add from 198.51.100.10 lookup 101 priority 1000
```

The reply now matches rule 1000, finds the default route in table 101 and leaves through `eth1`. The strict reverse path check passes as well. It looks up a route from `198.51.100.10` to the client, so it matches the same rule and gets `eth1`.

### Example 5: how much time a router has

A minimum Ethernet frame is 64 bytes. On the wire it also takes 8 bytes of preamble and start delimiter and 12 bytes of interframe gap, 84 bytes in all. A 1,500-byte packet takes 1,538 bytes in the same way.

| Link speed | 84 bytes (672 bits) | Packets per second | 1,538 bytes | Packets per second |
|---|---|---|---|---|
| 10 Gbit/s | 67.2 ns | 14.88 million | 1,230.4 ns | 0.81 million |
| 100 Gbit/s | 6.72 ns | 148.8 million | 123.0 ns | 8.13 million |
| 400 Gbit/s | 1.68 ns | 595.2 million | 30.8 ns | 32.5 million |

The cost of forwarding is per packet, not per byte. A protocol that sends 64-byte messages asks 18 times more of each router than one that fills 1,500-byte packets with the same number of wire bytes (1,538 / 84 = 18.3).

## Design lessons

**1. Put what forwarders need in a fixed place, early in the header.**
- Trade-off: a fixed layout is less flexible, but it can be processed without parsing.
- Evidence: RFC 8200, section 1, lists header simplification to reduce the common-case processing cost as a goal of IPv6, and the checksum went with it. RFC 9098, section 7.1, describes how extension headers push the ports out of reach and make load sharing fail.

**2. Give the network a flow identifier it can read.**
- Trade-off: more balancing against more visibility. Whatever a router can hash, an observer can use to link packets.
- Evidence: a new IP protocol number has no ports that Linux can find, so all its IPv4 traffic between two hosts takes one path. Running over UDP provides entropy in the source port. RFC 6438 uses the IPv6 flow label for the same purpose. If you encrypt or move the ports, provide a replacement.

**3. Do not assume that one flow means one path for its whole life.**
- Trade-off: tolerance for reordering and path change costs state and timers. Its absence costs connections.
- Evidence: with hash-threshold, between 1/4 and 1/2 of all flows move when a next hop changes (RFC 2992), including flows that were nowhere near the failure. After a move, the path MTU, the delay and the available capacity may all be different.

**4. Let endpoints steer.**
- Trade-off: changing a hash input to escape a bad path can also cause reordering, and can move the flow to a different server behind an ECMP load balancer.
- Evidence: Linux TCP over IPv6 picks a new value after a timeout. If your protocol does the same and its servers sit behind ECMP, connection identity must not depend on the field you change. QUIC solves this with connection IDs, see [[24 - QUIC]].

**5. Treat the two directions as separate paths.**
- Trade-off: probing each direction costs messages, and assuming symmetry costs correctness.
- Evidence: forwarding looks up each destination independently, and RFC 3704, section 2.2, notes that asymmetric routing is normal between providers. Measuring a round trip does not tell you which direction is slow.

**6. On multihomed hosts, bind source address and next hop together.**
- Trade-off: strict pairing loses some flexibility and avoids silent drops at the provider's filter.
- Evidence: RFC 8028 and rule 5.5 of RFC 6724, made mandatory by RFC 10076 after years as an option. A protocol that supports several addresses should test each pair of source and destination, not each address.

**7. If your protocol forwards, include a hop limit from the first version.**
- Trade-off: one byte and one write per hop, against unlimited loops.
- Evidence: RFC 1812, section 5.3.1. Tables in different nodes are never updated at the same instant, so loops during change are normal. This applies to overlays, meshes, message relays and application proxies.

**8. Avoid per-flow state in the middle, and never let a stranger choose its size.**
- Trade-off: a cache speeds up the usual case and creates a worst case that an attacker can trigger.
- Evidence: Linux gave up its IPv4 route cache in favour of a lookup with steady cost. What remains is bounded and evicts in a partly random way. If you must cache something learned from the network, bound it, expire it, and decide what happens when it is full.

**9. Make your addresses easy to aggregate, or do not route on them.**
- Trade-off: addresses that follow the topology scale well but change when a host moves. Permanent identifiers do not aggregate.
- Evidence: RFC 4984, section 2.2, names the use of the IP address as both locator (where) and identifier (who) as a root problem. The approach that works with today's internet is to route on IP addresses and keep identity in your own layer.

**10. Fail with an explicit signal.**
- Trade-off: error messages can be forged and can amplify traffic, so they must be limited and checked.
- Evidence: `unreachable` ends a connection attempt at once and `blackhole` leaves it to time out. RFC 1812 requires the errors, and section 4.3.2.8 says they should be rate limited. So treat an error as a hint and its absence as no information.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Packets arrive (tcpdump shows them) but no reply, and no ICMP | Strict `rp_filter` with asymmetric routing | Check `TcpExtIPReversePathFilter`. Use loose mode, or make routing symmetric with policy rules |
| Setting `rp_filter = 0` on the interface has no effect | The maximum of `all` and the interface applies | Set `all` to 0 as well, or set the interface to 2 |
| Traffic is not forwarded, `IpInAddrErrors` rises | Forwarding is off on the arrival interface | Enable `ip_forward` or the per-interface setting |
| A server loses its IPv6 default route after installing a container runtime | IPv6 forwarding was enabled, so Router Advertisements are ignored | Set `accept_ra` to 2 on the uplink, or configure the route statically |
| Tenant or VPN traffic leaks to the main default route | A policy table or VRF without a final default, so the lookup falls through | Add an `unreachable default` with a high metric to that table |
| Traffic loops until the TTL expires, for part of a summarised prefix | An aggregate is announced without a discard route | Install a `blackhole` or `unreachable` route for the aggregate |
| One ECMP link is full, the others idle | Few large flows, address-only hashing, or polarization | Hash on ports, check seeds in each tier, give tunnels entropy |
| Some connections reset each time a server is added or removed | Hash-threshold ECMP directly to servers | Resilient group, or a load balancer with consistent hashing |
| About 1 in N new connections fails | One ECMP next hop is dead but still in use | Turn on the neighbour check, use next-hop objects, add BFD or a routing protocol |
| Large transfers stall behind an ECMP service, small ones work | The ICMP Packet Too Big message was hashed to another server | Probe the path MTU from the endpoint ([[09 - ICMP, Path MTU and Fragmentation]]), or deliver such errors to all servers (RFC 7690) |
| Adding a route fails with "Nexthop has invalid gateway" | The gateway is not on a connected link | Fix the address, add the connected route first, or use `onlink` |
| A route through an unplugged interface is still used | `linkdown` next hops are used by default | `ignore_routes_with_linkdown = 1` |
| A wrong gateway or MTU for one destination only | A learned exception | `ip route get` shows it, `ip route flush cache` clears it |
| The preferred low-metric route is not used | A longer prefix exists, or an earlier policy rule decides | `ip route get DEST fibmatch`, then `ip rule show` |

## Debugging

**Ask the kernel; do not compute the answer yourself.** `ip route get` runs the real lookup.

```text
ip route get 203.0.113.80
ip route get 203.0.113.80 from 198.51.100.10
ip route get 203.0.113.80 from 192.0.2.77 iif eth0
ip route get 203.0.113.80 mark 0x1
ip route get 203.0.113.80 ipproto udp sport 50000 dport 443
ip route get fibmatch 203.0.113.80
```

- The plain form answers for a packet that this host sends.
- With `iif` it answers for a **forwarded** packet and also applies the reverse path check. This is the most useful form on a router, and the one most often forgotten.
- With `fibmatch` it prints the matching FIB entry rather than the final result.

Then list the inputs:

```text
ip rule show
ip -6 rule show
ip route show table all
ip -d nexthop show
ip nexthop bucket show id 10
ip route show cache
ip neigh show
ip -d link show type vrf
```

**Counters** (`nstat -az` shows them, including zeros):

| Counter | Counts |
|---|---|
| `IpForwDatagrams` | IPv4 packets accepted for forwarding |
| `IpInHdrErrors` | Bad IPv4 headers, and TTL expired in transit |
| `IpInAddrErrors` | Among other things, packets for others while forwarding is off |
| `IpExtInNoRoutes` | No matching route |
| `IpFragFails` | Needed fragmentation and could not do it |
| `TcpExtIPReversePathFilter` | Dropped by `rp_filter` (not only TCP, in spite of the prefix) |
| `Ip6InNoRoutes`, `Ip6InAddrErrors` | The IPv6 equivalents |

**Drop reasons.** Recent kernels attach a reason to each dropped packet, visible in the `skb:kfree_skb` tracepoint. Those that belong to this file include `IP_RPFILTER`, `IP_INNOROUTES`, `IP_TTL_EXCEEDED`, `IP_INVALID_SOURCE`, `IP_LOCAL_SOURCE` and `PKT_TOO_BIG`. See [[15 - The Linux Packet Path]].

**Watch lookups.** The tracepoint `fib:fib_table_lookup` prints the table, flow key, chosen device, gateway and error for each IPv4 table lookup. On a busy machine filter it.

**See the trie.** `/proc/net/fib_trie` prints the IPv4 structure and `/proc/net/fib_triestat` its depth and node counts.

**A method for "it does not get there":**

1. On the sender: `ip route get DEST`. Are the interface, gateway and source address right?
2. `ip neigh show GATEWAY`. Is the next hop resolved?
3. On each router: `ip route get DEST from SOURCE iif ARRIVAL`.
4. On the receiver: the same for the **return** direction. Each direction is routed separately, so each needs its own check.
5. If routes look right, read the counters above before and after a test.

### Where standards and implementations differ

| Topic | What the standard says | What Linux v7.4 does | What it means for you |
|---|---|---|---|
| ECMP and the IPv6 flow label | RFC 6438, section 3: the hash MUST include at least source address, destination address and flow label | Policy 0 includes all three. Policy 1 uses the 5-tuple without the label (`rt6_multipath_hash()` in `net/ipv6/route.c`) | Policy 1 gives no balancing for tunnels that rely on the outer flow label. Use policy 3 with the label and ports, or keep policy 0 |
| IPv6 source address rule 5.5 | RFC 10076, section 3.2: required of all nodes. It was optional in RFC 6724 | Not implemented: `ipv6_get_saddr_eval()` in `net/ipv6/addrconf.c` goes from rule 5 to rule 6 | Hosts with prefixes from two routers on one link may use the wrong pair and be filtered. Use source-based rules |
| Known-local ULAs | RFC 10076, section 3.3: MUST be added to the policy table with label 14 | The default label table has no such entries and gives all of `fc00::/7` label 5 (`net/ipv6/addrlabel.c`) | Add labels with `ip addrlabel` if you depend on the new behaviour |
| Temporary IPv6 addresses | RFC 6724, rule 7: prefer temporary. An implementation MAY reverse this | Prefers public addresses unless `use_tempaddr` is 2 or more. The kernel default is 0 | Privacy addresses are a setting to check, not a given |
| Reserved IPv4 blocks | RFC 1812, section 5.3.7: SHOULD NOT forward Class E (`240.0.0.0/4`) or network 0. RFC 6890 lists `240.0.0.0/4` as not forwardable | The input path rejects multicast and broadcast sources, loopback addresses and exactly `0.0.0.0`. It has no check for `240.0.0.0/4` or the rest of `0.0.0.0/8` (`ip_route_input_slow()`) | A Linux router with a default route forwards these. Filter them at the edge if you rely on this |
| When to send redirects | RFC 1812, section 5.2.7.2: only if the source is on the same subnet as the next hop | `shared_media` is on by default and skips that condition (`__mkroute_input()`) | Hosts may receive redirects to gateways outside their subnet. Turn off `send_redirects` on deliberate one-armed routers |
| Error for a reject route in IPv6 | RFC 4443, section 3.1: code 6, reject route to destination | An `unreachable` route answers with code 0, no route (`ip6_pkt_discard()`) | You cannot tell a missing route from a deliberate reject by the ICMPv6 code |
| Reverse path recommendations | RFC 8704, section 3.7: enhanced feasible path for multihomed customers, loose for peers and transit | Offers strict and loose, IPv4 only. `ip-sysctl.rst` still cites only RFC 3704 | A Linux provider edge needs generated filter lists, and IPv6 needs nftables |

> [!warning] Two of these can hurt silently
> The missing rule 5.5 can break connectivity on multihomed IPv6 hosts. The missing check on reserved blocks weakens source validation on routers with a default route.

## Checklist

- [ ] `ip route get` gives the expected result for both directions, with `iif` on routers.
- [ ] Every aggregate you announce has a discard route.
- [ ] Every policy table and VRF ends in an explicit `unreachable default`, or falls through on purpose.
- [ ] The effective `rp_filter` (the maximum of `all` and the interface) is known, and matches the symmetry of the paths.
- [ ] IPv6 source validation exists somewhere, since `rp_filter` does not cover it.
- [ ] After enabling IPv6 forwarding, the default route is still there.
- [ ] The ECMP hash policy is a decision for each family, and tunnels have entropy.
- [ ] ECMP that points at servers uses resilient groups or a load balancer.
- [ ] Failure of a next hop is detected by something faster than a person.
- [ ] A new protocol exposes a flow identifier, survives a path change, and carries a hop limit if it forwards.

## Try it yourself

Use network namespaces and veth pairs on one Linux machine.

1. **Longest match against metric.** Give one namespace three overlapping routes with misleading metrics. Predict the winner for several destinations, then compare with `ip route get`. Observe what happens as you delete the longest route.
2. **Break and repair asymmetry.** Build a host with two uplinks and only one default route. Send traffic to its second address with `rp_filter` at 0, 1 and 2. Observe which counter moves and on which interface replies leave.
3. **Measure disruption.** Route to four next hops with an ordinary group and then with a resilient group. Record which next hop many different flows use, remove one next hop, and compare how many flows moved with the table in Example 3.
4. **Find the fall-through.** Create a VRF without a default route in its table and look up an outside address from inside it. Observe which table answers, before and after adding an unreachable default.

## Sources

All RFCs were checked against the RFC index for current status. All Linux statements refer to Linux v7.4.

**Standards and other RFCs**
- RFC 1812, Requirements for IP Version 4 Routers (updated by RFC 2644 and RFC 6633). RFC 1122, Requirements for Internet Hosts - Communication Layers. RFC 2644, Changing the Default for Directed Broadcasts in Routers.
- RFC 8200, Internet Protocol, Version 6 (IPv6) Specification. RFC 4443, ICMPv6. RFC 9098, Operational Implications of IPv6 Packets with Extension Headers.
- RFC 4632, Classless Inter-domain Routing (CIDR). RFC 7608, IPv6 Prefix Length Recommendation for Forwarding. RFC 6890, Special-Purpose IP Address Registries.
- RFC 1624, Computation of the Internet Checksum via Incremental Update (corrects RFC 1141).
- RFC 6724, Default Address Selection for IPv6, updated by RFC 10076, Prioritizing Known-Local IPv6 ULAs Through Address Selection Policy. RFC 8028, First-Hop Router Selection by Hosts in a Multi-Prefix Network.
- RFC 2827 (BCP 38), Network Ingress Filtering. RFC 3704 and RFC 8704 (BCP 84), Ingress Filtering for Multihomed Networks and Enhanced Feasible-Path Unicast Reverse Path Forwarding.
- RFC 2991, Multipath Issues in Unicast and Multicast Next-Hop Selection. RFC 2992, Analysis of an Equal-Cost Multi-Path Algorithm. RFC 6437, IPv6 Flow Label Specification. RFC 6438, Using the IPv6 Flow Label for ECMP and Link Aggregation in Tunnels. RFC 7690, Close Encounters of the ICMP Type 2 Kind. RFC 8900, IP Fragmentation Considered Fragile. RFC 9262, section 5.1.7, for polarization.
- RFC 8950, Advertising IPv4 NLRI with an IPv6 Next Hop. RFC 4984, Report from the IAB Workshop on Routing and Addressing (2007, for history).

**Linux v7.4 documentation**
- `Documentation/networking/ip-sysctl.rst`, `fib_trie.rst`, `vrf.rst` and `nexthop-group-resilient.rst`.

**Linux v7.4 source**
- `net/ipv4/ip_input.c`, `ip_forward.c`, `route.c`, `fib_frontend.c`, `fib_semantics.c`, `fib_trie.c`, `fib_rules.c`, `nexthop.c`, `devinet.c`, `include/net/ip.h`, `include/net/ip_fib.h`.
- `net/ipv6/ip6_output.c`, `route.c`, `ip6_fib.c`, `addrconf.c`, `addrlabel.c`, `fib6_rules.c`, `include/net/ipv6.h`, `include/net/sock.h`.
- `net/core/flow_dissector.c`, `net/core/fib_rules.c`, `drivers/net/vrf.c`, `tools/testing/selftests/net/fcnal-test.sh`.

**Manual pages**
- `ip-route(8)`, `ip-rule(8)` and `ip-nexthop(8)` from iproute2 v7.4.0.

Statements about hardware routers (fast and slow path, TCAM) are general descriptions, not claims about one product.

## Self-check questions

1. A router has `198.51.100.0/24` with metric 10 and `198.51.100.0/25` with metric 900. Which route carries a packet to `198.51.100.200`, and which one to `198.51.100.20`?
2. Which IPv4 header fields does an ordinary router change, and why can it update the checksum without reading the whole header?
3. A policy rule sends marked traffic to table 100, which holds one route: `203.0.113.0/24`. Where does a marked packet to `192.0.2.55` go?
4. `net.ipv4.conf.all.rp_filter` is 2 and `net.ipv4.conf.eth0.rp_filter` is 1. Which mode applies on `eth0`?
5. Why is removing one of eight ECMP next hops worse under modulo-N than with a resilient table? Give both fractions.
6. You design a protocol with its own IP protocol number. What happens to its traffic between two busy IPv4 hosts in an ECMP fabric?
7. Why can the ICMP error for a server's packet arrive at a different server, and what should a protocol do about it?
8. Why did Linux stop caching IPv4 routes per destination, and what is the general lesson?

> [!success]- Answers
> 1. To `.200`: the `/24`, because the `/25` covers only `.0` to `.127`. To `.20`: the `/25`, because the longer prefix wins whatever its metric.
> 2. The TTL and the header checksum. The checksum is a ones' complement sum, so the effect of one changed 16-bit word can be added to the old value (RFC 1624).
> 3. Table 100 has no match, so the lookup goes on to the next rules and normally uses the `main` table. To prevent that, add an `unreachable default` to table 100.
> 4. Loose (2). The higher of the two values applies.
> 5. Modulo-N moves 7/8 of all flows. A resilient table moves only the flows that used the removed next hop, about 1/8, which is the minimum.
> 6. Routers such as Linux find no ports for it. The hash sees only addresses, so all of it takes a single path, however many connections it contains. Running over UDP or using the IPv6 flow label avoids this.
> 7. The error comes from a router in the middle, so its outer header differs from the flow's and hashes differently. A protocol should find its path MTU by probing from the endpoint and treat ICMP only as a hint.
> 8. Whoever sends packets controls how many entries a per-destination cache needs, so an attacker can force the worst case. State whose size a stranger controls needs a bound, or should not exist.

**Next:** [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]]
