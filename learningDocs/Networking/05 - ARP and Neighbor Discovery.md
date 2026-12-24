#networking #l2 #l3

# ARP and Neighbor Discovery

> [!abstract] What you will learn
> - Why IP needs a separate lookup to find a MAC address, and when that lookup runs.
> - The ARP packet byte by byte, the receive algorithm that makes it work, and the special forms: probe, announcement, gratuitous ARP and proxy ARP.
> - The five IPv6 Neighbor Discovery messages, and what each flag and option decides.
> - Duplicate address detection for IPv6 and IPv4, and why silence is weak evidence.
> - The reachability state machine (INCOMPLETE, REACHABLE, STALE, DELAY, PROBE) with real timings on Linux.
> - How the Linux neighbour table is limited and cleaned, what changed in Linux v7.4, and how big subnets break it.
> - Why both protocols can be spoofed, which published defences exist, and what a protocol designer should copy or avoid.

## Summary

IP decides where a packet goes next: the **next hop**, which is an IP address on a directly attached link. Ethernet cannot deliver to an IP address. It needs a MAC address (the 48-bit hardware address in every Ethernet frame). Something must translate one into the other for each neighbour, a host or router on the same link.

- IPv4 uses **ARP**, the Address Resolution Protocol (RFC 826, 1982). A host broadcasts "who has 192.0.2.20?" and the owner answers with its MAC address. ARP sits beside IP, directly on Ethernet, with its own EtherType.
- IPv6 uses **Neighbor Discovery** (ND, RFC 4861). It does the same lookup with multicast instead of broadcast, and adds router discovery, redirects and an explicit check that the neighbour is still reachable. ND messages are ICMPv6 messages (the control protocol of IPv6) carried inside IPv6 packets.

Both store results in a cache. RFC 4861 calls it the Neighbor Cache. Linux uses one design for both families, called the neighbour table, and applies the ND reachability states to ARP entries too.

| Topic | ARP (IPv4) | Neighbor Discovery (IPv6) |
|---|---|---|
| Carried in | Ethernet frame, EtherType 0x0806 | ICMPv6 in IPv6, EtherType 0x86DD |
| Question sent to | Broadcast, every host | Solicited-node multicast group, normally one host |
| Finds routers and prefixes | No, that is DHCP or manual configuration | Yes, Router Advertisement |
| Checks that a neighbour still answers | Not in RFC 826; RFC 1122 only requires a way to flush old entries | Yes, Neighbor Unreachability Detection |
| Duplicate address check | RFC 5227, separate and optional in practice | RFC 4862, part of address configuration |
| Extensible | Fixed fields | Typed options, unknown ones ignored |
| Proof that the sender is on the link | It is not routable at all | Hop Limit must be 255 |
| Authentication | None | None by default; SEND exists but is rarely implemented |

The rest of the file explains these rows. For the frame itself see [[03 - Ethernet Frames and MAC Addressing]], for how broadcast and multicast spread see [[04 - Switching, VLANs and Loop Prevention]], and for how the next hop is chosen see [[10 - IP Forwarding and Route Lookup]].

## When address resolution runs

A sending host works in this order:

1. The route lookup gives an outgoing interface and a next hop. If the destination is on the link, the next hop is the destination itself. If not, it is a router.
2. The host looks up the next hop, on that interface, in the neighbour cache.
3. If there is a usable MAC address, it builds the frame and sends it.
4. If not, it holds the packet, asks the link, and sends the packet when the answer arrives.

Two consequences matter in practice. First, a host resolves the **router's** address, not the address of a remote server. A client on 192.0.2.0/24 that talks to 203.0.113.80 never sends ARP for 203.0.113.80. Second, the first packet to a new neighbour waits for at least one extra round trip on the link.

Some destinations need no question. An IPv4 broadcast maps to the Ethernet broadcast address, and multicast addresses map to a MAC address by a formula. RFC 4861 section 7.2 states that address resolution is never performed on multicast addresses.

What counts as on the link differs between the versions. In IPv4 the address and netmask decide. In IPv6 they do not: RFC 5942 section 4 says that configuring an address must not by itself make a prefix on-link. A prefix is on-link when a Router Advertisement says so (the L flag), when it is configured by hand, or when a Redirect says a destination is a neighbour. With no information, the packet goes to a router.

## ARP

### The packet

ARP was written to be independent of both the hardware and the protocol, so its header carries types and lengths for both. RFC 826 names the fields with the prefix `ar$`.

| Field | Bits | Meaning | Value for IPv4 on Ethernet |
|---|---|---|---|
| `ar$hrd` | 16 | Hardware address space | 1 (Ethernet) |
| `ar$pro` | 16 | Protocol address space, same numbers as EtherType | 0x0800 (IPv4) |
| `ar$hln` | 8 | Hardware address length in bytes | 6 |
| `ar$pln` | 8 | Protocol address length in bytes | 4 |
| `ar$op` | 16 | Operation | 1 request, 2 reply |
| `ar$sha` | 48 | Sender hardware address | MAC of the sender |
| `ar$spa` | 32 | Sender protocol address | IPv4 address of the sender |
| `ar$tha` | 48 | Target hardware address | Unknown in a request |
| `ar$tpa` | 32 | Target protocol address | IPv4 address being resolved |

The total is 8 bytes of fixed header plus 6 + 4 + 6 + 4 = 20 bytes of addresses, so 28 bytes. There is no checksum in ARP itself; the Ethernet FCS (the frame check sequence at the end of the frame) is the only protection against bit errors.

RFC 826 admits that the two length fields are redundant, because the types already imply them. They are there for consistency checks and so that a monitor can parse packets for protocols it does not know.

### The exchange

```mermaid
sequenceDiagram
    participant A as "Host A 192.0.2.10"
    participant L as "All hosts on the link"
    participant B as "Host B 192.0.2.20"
    Note over A: "No entry for 192.0.2.20, packet is held"
    A->>L: "Broadcast request: who has 192.0.2.20? I am 192.0.2.10 at MAC A"
    Note over B: "I am the target: store A's mapping, then answer"
    B->>A: "Unicast reply: 192.0.2.20 is at MAC B"
    Note over A: "Store B's mapping, send the held packet"
    A->>B: "IPv4 packet in a frame to MAC B"
    B->>A: "Answer, no ARP needed"
```

The last line is the clever part. The request already carried A's own mapping, so B can answer without asking back. RFC 826 gives the reason: if A wants to talk to B, then B will probably want to talk to A.

### The receive algorithm

RFC 826 processes a packet in this order, and the order is the design:

1. Check that the hardware and protocol types are ones I speak.
2. If the sender's protocol address is **already in my table**, overwrite its hardware address with the one in the packet.
3. If I am the target and step 2 found nothing, add the sender's mapping.
4. Only now look at the opcode. If it is a request and I am the target, turn the packet around and send a reply.

Step 2 runs on every host for every ARP packet it receives, even when the packet is for somebody else. When a host changes its MAC address, one broadcast repairs every cache that already held it. The same step is also why ARP can be poisoned: any packet that names an address can change its mapping, and nothing checks that anybody asked.

### Caches, timeouts and the waiting packet

RFC 826 leaves ageing "outside the scope". RFC 1122 closed the gap for hosts:

- Section 2.3.2.1: an implementation MUST have a way to flush out-of-date entries, and MUST prevent ARP flooding. The recommended maximum is one request per second per destination.
- Section 2.3.2.2: the link layer SHOULD keep at least one packet, the latest one, for each unresolved address. RFC 826 had assumed the packet would simply be thrown away and sent again by a higher layer. RFC 1122 explains the cost of that: the first packet of every exchange is lost, which inflates the first round-trip estimate of a TCP connection and hurts DNS over UDP.

### Probe, announcement and gratuitous ARP

These are ordinary ARP packets with special address fields.

| Form | Operation | Sender IP | Target IP | Purpose | Source |
|---|---|---|---|---|---|
| Normal request | 1 | Own address | Wanted address | Resolve | RFC 826 |
| ARP Probe | 1 | 0.0.0.0 | Address I hope to use | Ask if it is taken, without touching caches | RFC 5227 section 1.1 |
| ARP Announcement | 1 | Own address | Own address | State that I use it now, and refresh caches | RFC 5227 section 1.1 |
| Gratuitous ARP | 1 or 2 | Own address | Own address | Make others update an existing entry | RFC 5944 section 4.6 |

An ARP Announcement is a gratuitous ARP in request form. Failover systems depend on this packet: when an address moves to another machine, the new owner broadcasts one and neighbours replace the old MAC address. VRRP, the Virtual Router Redundancy Protocol, goes a step further. It moves a **virtual MAC address** together with the IP address (RFC 9568), so host caches stay correct and the gratuitous ARP mainly teaches the switches the new port.

Gratuitous ARP is sent once or a few times, as an unacknowledged broadcast. A neighbour that misses it keeps the old entry until its own checks find the problem.

> [!warning] Layer 2 failover does not work everywhere
> Moving an address with gratuitous ARP needs a link that carries broadcast. AWS states "We do not support broadcast in a VPC" (Amazon VPC User Guide, subnet CIDR blocks page, read 2026-12-24). In such networks an address moves through the provider's API. See [[35 - Container and Cloud Networking]].

### Detecting a duplicate IPv4 address

RFC 5227 defines Address Conflict Detection. A host sends 3 probes, waits, then sends 2 announcements 2 seconds apart. If any ARP packet arrives that names the probed address as sender, the address is taken. After that, detection continues passively: a packet with my IP address as sender and somebody else's MAC address is a conflict, and the host must either give up the address or defend it with a single announcement, at most once every 10 seconds.

The probe uses 0.0.0.0 as sender for a good reason. If the address is already in use, a probe with the real address would overwrite the rightful owner in every cache on the link.

### Proxy ARP

A router with proxy ARP answers requests for an address that lives behind it, giving its own MAC address. The asking host believes the target is on the link and sends its packets to the router, which forwards them (RFC 1027). The original use was hiding subnets from hosts that did not understand them.

It is still useful where hosts share a subnet but may not reach each other directly, such as private VLANs, where the router answers for the neighbours (`proxy_arp_pvlan` in Linux). The cost is that the host's picture of the link is false. Many IP addresses share one MAC address, and a wrong route on the proxy silently attracts traffic. RFC 1027 also gives a rule that is easy to forget: do not answer when the route to the target leaves through the interface the request came from, and do not let a default route count as knowing the target.

## IPv6 Neighbor Discovery

### Five messages

All five are ICMPv6 with code 0. RFC 4861 defines them in section 4, and the numbers match the IANA registry.

| Type | Message | Sent by | Usual destination | Answers the question |
|---|---|---|---|---|
| 133 | Router Solicitation (RS) | Host | All routers, `ff02::2` | Is there a router? |
| 134 | Router Advertisement (RA) | Router | All nodes, `ff02::1`, or the asking host | Who routes, which prefixes, which parameters? |
| 135 | Neighbor Solicitation (NS) | Any node | Solicited-node group, or the neighbour itself | What is your MAC address? Are you still there? |
| 136 | Neighbor Advertisement (NA) | Any node | The asker, or all nodes | This address is at this MAC address |
| 137 | Redirect | Router | The host that sent the packet | A better first hop exists for this destination |

A receiver must silently discard any of them if the IPv6 **Hop Limit is not 255**. Routers decrease that field on every packet they forward, so a value of 255 proves that no router forwarded the packet. This is a complete defence against remote senders, at the cost of one comparison. It does nothing against an attacker on the same link.

Nodes must also ignore RS, RA, NS, NA and Redirect messages that arrive in IPv6 fragments (RFC 6980 section 5), because fragmentation let forged messages slip past filters in switches.

### Solicited-node multicast

Broadcast interrupts every host. ND instead computes a multicast group from the address being resolved: the prefix `ff02::1:ff00:0/104` followed by the low 24 bits of the target address. Ethernet then maps the group to a MAC address: `33:33` followed by the last 32 bits of the group (RFC 2464 section 7).

```text
target address     2001:db8::5e:1014
low 24 bits        5e 10 14
multicast group    ff02::1:ff5e:1014
Ethernet address   33:33:ff:5e:10:14
```

Every node joins the group for each of its addresses. RFC 4861 section 3.1 notes that this spreads questions over 2^24, about 16 million, groups. Two hosts share a group only if the last 24 bits of their addresses match, and then the Target Address field settles who is meant. The network card of every other host can drop the frame without waking the CPU.

The saving is in the hosts. The frame still reaches every port of the VLAN unless switches track group membership (MLD snooping, see [[04 - Switching, VLANs and Loop Prevention]]).

### Neighbor Solicitation and Advertisement

| Message | Field | Bits | Meaning |
|---|---|---|---|
| Both | Type, Code, Checksum | 8, 8, 16 | ICMPv6 header; the checksum also covers the IPv6 addresses |
| NS | Reserved | 32 | Sent as zero, ignored on receipt |
| NA | R | 1 | Router flag: the sender is a router |
| NA | S | 1 | Solicited flag: this answers a unicast sender's solicitation |
| NA | O | 1 | Override flag: replace a different cached MAC address |
| NA | Reserved | 29 | Sent as zero, ignored on receipt |
| Both | Target Address | 128 | The address asked about, never multicast |
| Both | Options | multiples of 64 | Source link-layer address (type 1) in an NS, target link-layer address (type 2) in an NA |

A multicast NS must carry the sender's MAC address, for the same reason as in ARP: the target can answer at once. In an NS sent only to check reachability, it may be left out.

The three NA flags fix problems that ARP cannot express:

- **S** separates "I am answering you" from "here is some news". Only a solicited advertisement proves that my packets reach the neighbour.
- **O** gives precedence. An owner sets it. A proxy, or a node answering for an anycast address (one address held by several nodes), leaves it clear, so the real owner wins even if its answer arrives later.
- **R** lets a host notice that its router has stopped being a router. If the flag goes from 1 to 0, the host must remove that router from its default router list.

The receive rules follow (RFC 4861 section 7.2.5, for an entry that already has a MAC address):

| O flag | MAC in the NA | S flag | Result |
|---|---|---|---|
| 0 | Different | any | If REACHABLE, change to STALE and keep the old MAC. Otherwise ignore. |
| 1 | Different | 1 | Store the new MAC, state REACHABLE |
| 1 | Different | 0 | Store the new MAC, state STALE |
| any | Same, or no option | 1 | State REACHABLE |
| any | Same, or no option | 0 | State unchanged |

If a host has no entry at all, it should discard the advertisement. Verified erratum 2709 to RFC 4861 corrects the state table in Appendix C so that a solicited NA without a MAC option also confirms reachability, as the main text says.

### Routers: solicitation, advertisement, parameters

A router multicasts an RA at random intervals. By default the maximum interval is 600 seconds (RFC 4861 section 6.2.1), and the interval is randomised so that routers do not fall into step. A new host does not want to wait, so it sends an RS, and the router answers after a random delay of up to 0.5 seconds. RFC 7559 made the host side robust: keep repeating the RS with exponential backoff, starting at 4 seconds and capped at 3600 seconds, until a router answers. The original rule gave up after 3 attempts.

| RA field or option | Bits | Tells the host |
|---|---|---|
| Cur Hop Limit | 8 | Hop Limit to use for sent packets; 0 means unspecified |
| M and O flags | 1 each | DHCPv6 has addresses, or other configuration |
| Router Lifetime | 16 | Seconds this router may be used as a default router; 0 means do not |
| Reachable Time | 32 | Milliseconds an entry stays REACHABLE; 0 means unspecified |
| Retrans Timer | 32 | Milliseconds between repeated solicitations; 0 means unspecified |
| Source link-layer address option | 64 | The router's MAC address, so no extra lookup is needed |
| Prefix Information option | 256 | A prefix, its lifetimes, and the L (on-link) and A (use for autoconfiguration) flags |
| MTU option | 64 | MTU that all nodes on the link should use |

So the network controls the neighbour timers of its hosts. Address autoconfiguration from the A flag belongs to [[08 - IPv6]].

### Redirect

A router that forwards a packet back out to the same link knows a better first hop exists. It sends a Redirect with a **Target Address** (the better hop) and a **Destination Address** (what it applies to). If the two are equal, the destination is itself a neighbour. The host accepts it only if it comes from the link-local address of the router it currently uses for that destination, among other checks (RFC 4861 section 8.1).

The Redirect can carry the MAC address of the target, so the host can switch without another lookup. A router MUST limit the rate of Redirects and MUST NOT change its own routing table when it receives one. The IPv4 version is an ICMP message, covered in [[09 - ICMP, Path MTU and Fragmentation]].

### Duplicate address detection

Before using a unicast address, an IPv6 node checks that nobody else has it (RFC 4862 section 5.4). The address is **tentative** during the check: the node may not send from it or accept normal packets for it.

```mermaid
sequenceDiagram
    participant N as "New node"
    participant G as "Solicited-node group"
    participant O as "Current owner, if any"
    Note over N: "Address is tentative"
    N->>G: "NS from :: for the address, with a nonce"
    alt "Address is in use"
        O-->>N: "NA to ff02::1, S=0: this address is mine"
        Note over N: "Duplicate: do not assign, log an error"
    else "Silence for Retrans Timer (1 second)"
        Note over N: "Address becomes usable"
    end
```

The source address `::` (unspecified) marks the NS as a check. It carries no MAC option, so nobody's cache changes. The owner cannot answer by unicast, because the asker has no address yet, so the NA goes to all nodes.

Later documents changed the procedure in two useful ways:

- **Enhanced DAD** (RFC 7527) adds a random nonce, a number used once. If a loop on the link returns the node's own NS, the nonce matches and the node knows it is hearing itself, not a rival.
- **Optimistic DAD** (RFC 4429) lets the node use the address during the check. It may not send anything that would overwrite an existing cache entry: O stays 0, and no NS is sent from the optimistic address.

DAD treats silence as success. If the question or the answer is lost, or the link is temporarily split, the duplicate is missed. RFC 4862 says openly that the method "is not completely reliable". RFC 9898 adds that lossy wireless multicast makes this worse in theory, while collisions of random addresses are extremely unlikely in practice.

### Telling routers in advance

The first packet returning from the internet to a new IPv6 address finds no entry in the first-hop router, which must stop and resolve it. RFC 9131 fixes this. A node that configures a new global address sends unsolicited NAs to the all-routers group, and routers SHOULD create a STALE entry from them. This changes the older rule, which told every node to discard an advertisement it had no entry for; hosts still do that.

## Reachability: the state machine

A cached MAC address answers "where", not "is it still there". IPv6 makes the second question part of the protocol: Neighbor Unreachability Detection (NUD, RFC 4861 section 7.3).

The important idea is **direction**. What the sender must know is that its packets reach the neighbour. Receiving something from the neighbour does not prove that. Two things do:

1. A solicited NA, because it answers a question that must have arrived.
2. Forward progress in a higher protocol. New TCP acknowledgements can only exist if recent data arrived, so the next hop works. RFC 4861 says this information SHOULD be used when it is available.

```mermaid
flowchart LR
    N["No entry"] -->|"packet to send: multicast NS"| I["INCOMPLETE"]
    I -->|"solicited answer"| R["REACHABLE"]
    I -->|"3 tries, no answer"| F["Failed: report unreachable"]
    R -->|"ReachableTime without confirmation"| S["STALE"]
    N -->|"MAC learned from a message I did not ask for"| S
    S -->|"packet sent"| D["DELAY"]
    D -->|"confirmed by upper layer"| R
    D -->|"5 seconds pass"| P["PROBE: unicast NS each second"]
    P -->|"solicited answer"| R
    P -->|"3 tries, no answer"| F
```

- **INCOMPLETE**: the question was sent, no answer yet. Packets wait in a small queue.
- **REACHABLE**: confirmed recently. ReachableTime is a random value between 0.5 and 1.5 times 30 seconds, so nodes do not probe in step.
- **STALE**: the MAC address is known but the confirmation is old. Nothing happens until a packet is sent, and that packet **is sent immediately** with the cached address. STALE is normal, not an error.
- **DELAY**: a packet was just sent on an old entry. Wait 5 seconds, because the TCP handshake that is probably under way will confirm the neighbour for free.
- **PROBE**: no hint came. Ask by unicast, up to 3 times, one second apart.

The checking is lazy. An entry nobody uses costs nothing, and an entry in use is checked with unicast frames that disturb only one host.

RFC 7048 found the ending too hasty. Three unanswered probes in about three seconds can be a short network problem, and deleting the entry then turns many unicast checks into multicast ones. It allows an extra UNREACHABLE state in which the node keeps the entry, tries another router if there is one, and probes with exponential backoff.

## The Linux neighbour table

Linux keeps one table for IPv4 (`arp_cache`) and one for IPv6 (`ndisc_cache`), with the same code in `net/core/neighbour.c`. ARP entries go through the same states as ND entries, so Linux gives IPv4 the reachability check that RFC 826 never had, using unicast ARP requests as probes.

### States in `ip neigh`

| State | Standard or Linux | Meaning |
|---|---|---|
| INCOMPLETE, REACHABLE, STALE, DELAY, PROBE | RFC 4861 | As above |
| FAILED | Linux | Resolution or probing gave up; the next packet starts again |
| PERMANENT | Linux | Set by an administrator, never probed or collected |
| NOARP | Linux | No resolution needed, for example loopback or multicast |
| NONE | Linux | A new entry before its first use |

Entries can carry flags as well. `extern_learn` marks an entry installed by a control plane, such as an EVPN routing daemon, which the garbage collector leaves alone. `managed` asks the kernel to keep the entry resolved by refreshing it (ip-neighbour(8)).

### Timers and probe counts

These are the kernel defaults in v7.4, from the table definitions in `net/ipv4/arp.c` and `net/ipv6/ndisc.c`. The values in the block exist per interface; the `default` entry is the template for new interfaces.

```properties
net.ipv4.neigh.default.base_reachable_time_ms = 30000
net.ipv4.neigh.default.retrans_time_ms = 1000
net.ipv4.neigh.default.delay_first_probe_time = 5
net.ipv4.neigh.default.ucast_solicit = 3
net.ipv4.neigh.default.mcast_solicit = 3
net.ipv4.neigh.default.mcast_resolicit = 0
net.ipv4.neigh.default.gc_stale_time = 60
```

The names under `net.ipv6.neigh` are the same, and so are the defaults. For ARP, "mcast" means broadcast. Setting `mcast_resolicit` above 0 adds multicast or broadcast attempts after the unicast probes fail, before the entry is given up.

Packets for an unresolved neighbour wait in a per-neighbour queue limited by `unres_qlen_bytes`. Its default is meant to hold 256 packets of medium size (ip-sysctl.rst). When it is full, the oldest packet is dropped, as RFC 4861 recommends.

TCP confirms its next hop when acknowledgements make progress. A UDP application can do the same with the `MSG_CONFIRM` flag on `send`, but it should set it only after a real answer from the peer. A false confirmation hides a dead next hop.

### Garbage collection

| Setting | Default | Effect |
|---|---|---|
| `gc_thresh1` | 128 | Below this many entries, the periodic collector does nothing |
| `gc_thresh2` | 512 | Above this, creating an entry may trigger a forced collection, at most every 5 seconds |
| `gc_thresh3` | 1024 | Hard limit for entries that can be collected |
| `gc_stale_time` | 60 s | An entry unused for this long may be removed by the periodic collector |
| `gc_interval` | 30 s | Has no effect since v2.6.8; the periodic run follows `base_reachable_time` |

A forced collection removes only entries that nothing references and that are FAILED, NOARP, multicast, or not updated for 5 seconds. If it frees nothing and the table is at `gc_thresh3`, the new entry is refused. The kernel then logs `neighbor table overflow!` with the table name, and the packet is dropped with the reason `NEIGH_CREATEFAIL`. PERMANENT and `extern_learn` entries do not count toward the limit.

```properties
net.ipv4.neigh.default.gc_thresh1 = 128
net.ipv4.neigh.default.gc_thresh2 = 512
net.ipv4.neigh.default.gc_thresh3 = 1024
net.ipv6.neigh.default.gc_thresh3 = 1024
```

> [!warning] The scope of these limits changed in Linux v7.4
> In v7.4 every network namespace (a separate copy of the network stack, as used by a container) has **its own** ARP and ND tables and its own thresholds: `neigh_table_register()` in `net/core/neighbour.c` copies the table for each namespace. In the older sources checked (v6.12, v6.18, v7.0, v7.2 and v7.3) there is **one** table per family for the whole host, so the entries of all containers count against a single `gc_thresh3`.
>
> A new v7.4 namespace copies the current values from the initial namespace, unless `net.core.neigh_inherit_init_net` is 0. Raising the host value later does not change namespaces that already exist. Advice written for older kernels ("raise it on the host") is therefore incomplete on v7.4. Check with `uname -r` first.

### Which address answers: ARP flux

In Linux an IPv4 address belongs to the host, not to an interface. With `arp_ignore` at 0, the default, the kernel answers a request for any local address on whichever interface it arrives. A server with two interfaces on one subnet can answer for the same address with two MAC addresses, and traffic moves between the cards unpredictably. This is called ARP flux.

| Setting | Default | Useful values |
|---|---|---|
| `arp_ignore` | 0 | 1: answer only if the address is configured on the receiving interface |
| `arp_announce` | 0 | 2: always choose the best local source address for this target |
| `arp_filter` | 0 | 1: answer only if the route back to the asker uses this interface |
| `arp_notify` | 0 | 1: announce addresses when the interface comes up or its MAC changes |
| `arp_accept` | 0 | 1: also create entries from gratuitous ARP; 2: only for addresses in the interface's subnets |

Load balancers that use direct server return depend on the first two, because every server holds the same virtual address and must keep quiet about it. See [[33 - Load Balancing and Proxies]].

Note the limits of `arp_notify`. The kernel reacts to an interface event, not to a new address. Adding an address to an interface that is already up sends no gratuitous ARP, so failover software must send its own.

## Big subnets

Three separate costs grow with the size of a layer 2 domain.

**Broadcast load.** Every ARP request reaches every host and has to be processed by its CPU. ND moves that filtering into the network card, but routers and switches still carry the frames. Wireless links suffer most, because multicast there is sent at low rates and without acknowledgement ([[06 - Wi-Fi and Cellular Links]]).

**Table size.** A host that talks to more than about 1000 neighbours exceeds the Linux default. This happens on monitoring servers, on Kubernetes nodes in a flat pod network, and on routers for large subnets.

**Exhaustion from outside.** An IPv6 /64 has 2^64 addresses, almost all unused. A remote sender who sprays packets across the prefix makes the last router create an INCOMPLETE entry and send a multicast NS for each one. RFC 6583 reports that four simultaneous nmap sessions from a low-end computer were enough to make a router's ND process unusable in testing. An ordinary inventory scan can do the same by accident. The Hop Limit check does not help, because the attack uses normal data packets.

| Defence | Idea | Cost | Source |
|---|---|---|---|
| Route to the edge | Smaller layer 2 domains, or a routed link per host | Moving a host changes its address or needs a host route | RFC 7342 section 4 |
| /127 between routers | No unused addresses to resolve | Only for point-to-point links | RFC 6583 section 6.2 |
| Filter unused space | Drop packets to addresses never assigned | Needs stable addressing, not autoconfiguration | RFC 6583 section 6.1 |
| Prioritise in the implementation | Refreshing known neighbours comes before resolving unknown ones | Implementer's work, not the operator's | RFC 6583 section 7.1 |
| A prefix per host | The router keeps one route per host, no per-address entries | More prefixes to manage | RFC 9898, RFC 9663 |
| ARP and ND suppression | The local switch answers from a table filled by the control plane | A wrong table gives wrong answers | RFC 9161, `neigh_suppress` in bridge(8) |

The last line is common in datacenter overlays; see [[14 - Tunnels and Overlays]] and [[34 - Datacenter Networks]].

## Spoofing and published defences

Neither protocol lets a receiver check that the sender owns the address it claims. RFC 4861 section 11.1 says so directly. Anyone on the link can therefore:

- claim another host's address and receive its traffic (ARP poisoning, or a forged NA with the Override flag);
- claim to be the router, with a forged RA or Redirect;
- answer every DAD check and stop a host from getting an address;
- fill neighbour tables.

NUD does not catch this. An attacker that answers the probes politely looks perfectly reachable.

| Defence | Works by | Limits |
|---|---|---|
| Encrypt and authenticate above (TLS, IPsec, WireGuard) | Makes stolen traffic useless and tampering visible | Does not stop loss of service |
| Dynamic ARP Inspection (switch feature) | Compares ARP packets with addresses the switch saw DHCP assign | Vendor feature; static addresses need manual entries |
| RA-Guard (RFC 6105, RFC 7113) | Switch drops RAs from ports that should have no router | Early versions were bypassed with extension headers and fragments; no help inside tunnels |
| SAVI (RFC 7039, RFC 6620, RFC 7513) | Switch binds each source address to a port or similar anchor | Needs support close to the host |
| SEND (RFC 3971) | Signed ND messages, with addresses derived from public keys | RFC 8504 section 5.5 notes few implementations and very limited deployment |
| Isolation | Hosts cannot reach each other at layer 2 at all | Needs a router or proxy for local traffic |
| Static entries | PERMANENT entries ignore received packets | Manual work, breaks when hardware changes |

RFC 9099 section 2.3.6 says SEND "should not be relied upon", because widely deployed devices do not support it. In practice the switch enforces and the endpoints encrypt.

## Worked examples

### Example 1: an ARP request, byte by byte

> [!info] Illustrative
> The bytes were built offline with scapy 2.8.0 from documentation addresses. Nothing was captured or sent.

```text
0000  ff ff ff ff ff ff 02 00 5e 10 00 0a 08 06 00 01
0010  08 00 06 04 00 01 02 00 5e 10 00 0a c0 00 02 0a
0020  00 00 00 00 00 00 c0 00 02 14
```

| Offset | Bytes | Field | Value |
|---|---|---|---|
| 0x00 | `ff ff ff ff ff ff` | Ethernet destination | Broadcast |
| 0x06 | `02 00 5e 10 00 0a` | Ethernet source | Host A |
| 0x0c | `08 06` | EtherType | ARP |
| 0x0e | `00 01` | `ar$hrd` | Ethernet |
| 0x10 | `08 00` | `ar$pro` | IPv4 |
| 0x12 | `06` | `ar$hln` | 6 |
| 0x13 | `04` | `ar$pln` | 4 |
| 0x14 | `00 01` | `ar$op` | Request |
| 0x16 | `02 00 5e 10 00 0a` | `ar$sha` | Host A |
| 0x1c | `c0 00 02 0a` | `ar$spa` | 192.0.2.10 |
| 0x20 | `00 00 00 00 00 00` | `ar$tha` | Unknown |
| 0x26 | `c0 00 02 14` | `ar$tpa` | 192.0.2.20 |

Length: 14 bytes of Ethernet header + 28 bytes of ARP = 42 bytes. Ethernet needs at least 46 bytes of payload, so 46 - 28 = 18 bytes of padding follow. The frame is 14 + 46 + 4 (FCS) = 64 bytes. A capture on the sending host usually shows 42 bytes, because padding and FCS are added later.

The reply swaps the roles. Its first bytes are `02 00 5e 10 00 0a 02 00 5e 10 00 14 08 06`: unicast to A, from B. The operation is `00 02`.

### Example 2: a Neighbor Solicitation and its checksum

> [!info] Illustrative
> Built with scapy in the same way. The checksum was also calculated by hand, as shown.

Host A, `2001:db8::a`, resolves `2001:db8::5e:1014`.

```text
0000  33 33 ff 5e 10 14 02 00 5e 10 00 0a 86 dd 60 00
0010  00 00 00 20 3a ff 20 01 0d b8 00 00 00 00 00 00
0020  00 00 00 00 00 0a ff 02 00 00 00 00 00 00 00 00
0030  00 01 ff 5e 10 14 87 00 9d 24 00 00 00 00 20 01
0040  0d b8 00 00 00 00 00 00 00 00 00 5e 10 14 01 01
0050  02 00 5e 10 00 0a
```

- `33 33 ff 5e 10 14`: Ethernet multicast address made from the group `ff02::1:ff5e:1014`.
- `00 20`: IPv6 payload length 32 = 24 bytes of NS + 8 bytes of option.
- `3a`: Next Header 58, ICMPv6. `ff`: Hop Limit 255.
- `87 00 9d 24`: type 135, code 0, checksum.
- `01 01 02 00 5e 10 00 0a`: option type 1, length 1 (in units of 8 bytes), then A's MAC address.

The frame is 14 + 40 + 24 + 8 = 86 bytes without FCS, twice the 42 bytes of the ARP request.

The checksum is the 16-bit ones' complement sum over a pseudo-header (source, destination, length, next header) and the ICMPv6 message, with the checksum field set to 0. Zero words are left out below; all numbers are hexadecimal.

```text
source        2001 + 0db8 + 000a                    =  2dc3
destination   ff02 + 0001 + ff5e + 1014             = 20e75
length, next  0020 + 003a                           =    5a
pseudo-header                                       = 23c92

type, code    8700
target        2001 + 0db8 + 005e + 1014             =  3e2b
option        0101 + 0200 + 5e10 + 000a             =  611b
message       8700 + 3e2b + 611b                    = 12646

total         23c92 + 12646                         = 362d8
fold          62d8 + 3                              =  62db
complement    ffff - 62db                           =  9d24
```

The answer has type `88`, flags `60 00 00 00` (R=0, S=1, O=1) and option type 2 with B's MAC address.

### Example 3: how long until a dead neighbour is noticed

> [!info] Illustrative
> Calculated from the v7.4 defaults and the timer code in `net/core/neighbour.c`, not measured.

**A neighbour that never existed.** Linux sends a request at 0 s, 1 s and 2 s. At 3 s the count is 3 = `mcast_solicit`, so the entry becomes FAILED and each waiting packet triggers an ICMP unreachable. That is why a connection to an unused address on the local subnet typically fails with "No route to host" after about 3 seconds, while an address behind a router may hang for much longer.

**A neighbour that dies while in use**, under steady traffic with no upper-layer confirmation:

| Step | Shortest | Longest |
|---|---|---|
| REACHABLE after the last confirmation (0.5 to 1.5 times 30 s) | 15 s | 45 s |
| DELAY | 5 s | 5 s |
| PROBE, 3 unicast probes | 3 s | 3 s |
| Total | 23 s | 53 s |

During this whole time the packets are sent to a dead MAC address and lost. If a routing protocol or BFD (a fast failure detection protocol) is available, do not wait for NUD: see [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]].

### Example 4: how few packets fill a table

> [!info] Illustrative
> Arithmetic from kernel constants, for sizing defences.

An unanswered entry stays INCOMPLETE for 3 seconds. A forced collection cannot remove it during that time: it is not FAILED, and it was updated less than 5 seconds ago. With a limit of 1024 entries:

1024 entries / 3 s = about 341 new addresses per second.

A steady stream of about 341 small packets per second to different unused addresses is enough to keep the default table full. At 84 bytes of link time each (a minimum 64-byte frame, plus 8 bytes of preamble and a 12-byte gap) that is 341 x 84 x 8 = about 229 kbit/s. The limit is state, not bandwidth.

### Example 5: how long an address check takes

> [!info] Illustrative
> Calculated from the constants in RFC 5227 section 1.1 and RFC 4862 with RFC 4861 section 10.

| Protocol | Steps | Total |
|---|---|---|
| IPv4, RFC 5227 | Random 0 to 1 s, then 3 probes with 2 gaps of 1 to 2 s, then a wait of 2 s | 0 + 2 + 2 = 4 s, up to 1 + 4 + 2 = 7 s |
| IPv6, RFC 4862 with 1 probe | Random 0 to 1 s, then 1 probe, then a wait of 1 s | 1 to 2 s |
| IPv6, optimistic | Address usable at once, check runs in parallel | 0 s |

This is start-up latency that users feel, for example when a phone joins a network. It explains why the optimistic form exists.

## Design lessons

**1. Put your own identity in the question.** An ARP request and a multicast NS carry the sender's mapping, so one exchange fills both caches. Trade-off: every question is now also a claim, and unverified claims change state in the receiver. ND limits the damage with a form that asks without claiming: source `::`, no MAC option. ARP had to add the same thing later as the probe with 0.0.0.0. Evidence: RFC 826 "Packet Reception", RFC 5227 section 1.2, RFC 4861 section 7.1.1. For your protocol: define from the start a message that asks without changing any state.

**2. Say which direction a liveness check proves.** Hearing from a peer proves the path from it to you. Only an answer to your own message proves the other direction. ND spends one bit (S) on this difference; ARP cannot express it. Trade-off: each side has to test for itself. Evidence: RFC 4861 section 7.3.1.

**3. Let real traffic confirm liveness, and probe only when it cannot.** The DELAY state waits 5 seconds because TCP will probably answer the question for free. Unused entries are never checked. Trade-off: a layer violation, since TCP informs the neighbour table, and slower failure detection (23 to 53 seconds in example 3). Evidence: RFC 4861 section 7.3.2. If you need detection in under a second, design an explicit mechanism and pay for it.

**4. Do not create state for strangers without a budget.** The router allocates an entry for each unknown destination before anything proves that it exists. The attacker pays one packet, the router pays memory, a timer and three multicasts. Evidence: RFC 6583, RFC 9898 section 2.3. Separate the budget for unverified state from verified state, so that a flood of new entries cannot push out working ones. The same mistake and its repair appear in TCP SYN handling ([[20 - TCP Connections and State]]).

**5. A cheap check that covers most attackers is worth having.** Hop Limit 255 needs no keys, no setup and one comparison, and it removes every off-link sender. RFC 5082 generalises the idea to other protocols between adjacent nodes. Trade-off: it says nothing about on-link attackers and must not be described as authentication.

**6. Security added later may never be deployed.** SEND solves address ownership on paper. It needs RSA signatures, keys in addresses and trust anchors for routers. More than a decade later RFC 9099 found no support in widely deployed devices. What did get deployed sits in the switch and needs no change in hosts. Evidence: RFC 8504 section 5.5, RFC 9099 section 2.3.6, RFC 6620 section 2.2. If your protocol needs authentication, make it part of version 1 and make it work without setup.

**7. Define who wins when claims conflict.** ARP says the latest packet wins, which is good for failover and good for attackers. ND adds the Override flag, so an owner beats a proxy regardless of arrival order. Linux ignores a conflicting ARP reply for one second after a change, so there the first one wins. Evidence: RFC 826, RFC 4861 section 7.2.4, `net/ipv4/arp.c`. Write the rule down; if you do not, each implementation will invent one.

**8. Silence is weak evidence.** DAD accepts an address because nobody objected. Loss, a split link or a sleeping owner all look like success, and a looped-back copy of the question looks like failure until a nonce tells them apart. Evidence: RFC 4862 section 5.4, RFC 7527. Where correctness matters, use a registrar that answers positively. IPv6 for low-power networks went this way with address registration (RFC 6775, RFC 8505).

**9. Randomise, back off, and do not stop too early.** ReachableTime is spread over 0.5 to 1.5 times its base, RA intervals are random, and the first RS is delayed, all so that thousands of nodes do not act together after a power failure. The fixed "three tries, one second apart" was later found wrong twice: too impatient for NUD (RFC 7048), and giving up too soon for router solicitation (RFC 7559). Exponential backoff with a cap replaced both.

**10. Leave a way to extend, with rules for the unknown.** ND options are type, length, value. Unknown types must be ignored, and length 0 makes the whole message invalid, which prevents an endless loop in the parser. Prefixes, DNS servers and nonces were all added without a new version. ARP has fixed fields and gained only new operation codes and new uses of existing fields. Trade-off: options also gave attackers more ways to hide a message, until RFC 6980 banned fragments. Evidence: RFC 4861 sections 4.6 and 9. See [[32 - Serialization and Wire Formats]].

**11. Multicast is not free.** Solicited-node groups remove the CPU cost on hosts, but only MLD snooping removes the link cost, and on Wi-Fi multicast is slower and less reliable than unicast. RFC 9898 names multicast as one of three root causes of ND problems. If one node can keep the list, unicast to that node scales better.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `neighbor table overflow!` in the kernel log, random failures to new neighbours | More neighbours than `gc_thresh3` | Raise all three thresholds together, in the right namespace; look for scans; use smaller layer 2 domains |
| "No route to host" after about 3 seconds, entry FAILED | Host down, wrong VLAN, wrong netmask, or a filter drops ARP or ND | Capture on both ends; check VLAN, mask and firewall rules |
| Works for a while after failover to the old machine, then recovers | Gratuitous ARP lost or never sent | Send several announcements; use a virtual MAC address (VRRP) |
| Connection to one address alternates between good and broken | Two hosts use the same IPv4 address | Compare MAC addresses seen in ARP replies; enable conflict detection |
| IPv6 address shows `dadfailed` or `tentative` | Duplicate address, a loop on the link, or no carrier | Read the kernel log, which names the MAC address in use; remove the loop |
| IPv6 fails while IPv4 works, ND entries INCOMPLETE | ICMPv6 blocked, or multicast lost because of broken MLD snooping | Permit types 133 to 137 on the link; check the querier and snooping |
| Traffic arrives on the wrong interface of a server with two cards on one subnet | ARP flux | `arp_ignore` 1 and `arp_announce` 2, or separate subnets |
| Hosts get a wrong default router or prefix | Rogue RA, often a misconfigured laptop or virtual machine | RA-Guard on access ports |
| Hosts reach each other only through the router | IPv6 prefix sent without the L flag, or isolation in the switch | Check the RA; this may be intended |
| A proxy ARP router attracts traffic for unused addresses | Proxy ARP enabled too widely | Limit it to the needed interface or to single proxy entries |

## Debugging

Look at the table first, then at the wire.

```bash
ip -s neigh show dev eth0            # state, and used/confirmed/updated ages in seconds
ip neigh show nud failed             # only failed entries
ip -s -s neigh flush dev eth0        # delete learned entries and list them
ip neigh get 192.0.2.20 dev eth0     # look up one entry
ip ntable show dev eth0              # timers and probe counts in use
ip monitor neigh                     # changes as they happen
ip -6 addr show tentative            # addresses still in or stuck in DAD
lnstat -f arp_cache -c 1             # table counters
```

```bash
tcpdump -eni eth0 arp
tcpdump -eni eth0 'icmp6 and ip6[40] >= 133 and ip6[40] <= 137'
```

The `-e` option matters: it prints the Ethernet addresses, so you can compare the frame's source with the address claimed inside. The second filter reads the ICMPv6 type at byte 40, so it misses packets that carry extension headers.

How to read what you see:

- **Request leaves, no reply arrives**: look on the target. If the request never got there, the problem is in layer 2.
- **Reply arrives, entry stays INCOMPLETE**: the reply is for another VLAN, or it is filtered on the host.
- **Many entries in STALE**: normal for neighbours not used recently.
- **An entry that cycles through DELAY, PROBE and REACHABLE**: normal for one-way UDP traffic, which gives no confirmation.

Useful counters in `/proc/net/stat/arp_cache` and `/proc/net/stat/ndisc_cache` (values are hexadecimal, one line per CPU):

| Counter | Grows when |
|---|---|
| `res_failed` | Resolution or probing failed |
| `unresolved_discards` | A waiting packet was pushed out of the queue |
| `forced_gc_runs` | The table was above `gc_thresh2` or at `gc_thresh3` when an entry was created |
| `table_fulls` | An entry was refused at `gc_thresh3` |

Tools that show kernel drop reasons report `NEIGH_FAILED`, `NEIGH_QUEUEFULL` and `NEIGH_CREATEFAIL` for these cases, and `IPV6_NDISC_HOP_LIMIT` or `IPV6_NDISC_FRAG` for refused ND messages. See [[36 - Measuring and Debugging Networks]].

### Where standards and implementations differ

Checked against Linux v7.4.

| Topic | Standard | Implementation | What it means for you |
|---|---|---|---|
| IPv4 conflict detection | RFC 5227 section 2.1: a host implementing it MUST probe before using an address; section 2.4: it MUST react to conflicts | The kernel assigns an IPv4 address without probing (`net/ipv4/devinet.c`). It is left to user space. systemd-networkd checks only 169.254.0.0/16 addresses by default (`DuplicateAddressDetection=` in systemd.network(5)) | Duplicate static IPv4 addresses are not noticed. Turn the check on in your network manager |
| Conflicting ARP replies | RFC 826: the new hardware address replaces the old one | For 1 second after an entry changes (`locktime`), a different address is ignored unless the packet is a gratuitous ARP (`arp_process()` in `net/ipv4/arp.c`) | With two proxies, the first answer wins |
| Multicast MAC in an ARP reply | RFC 1812 section 3.3.2: a router MUST NOT believe a reply that gives a broadcast or multicast MAC address for another host | `net/ipv4/arp.c` has no such check | A Linux router accepts such replies. Filter them if you rely on the rule |
| Router learns from unsolicited NAs | RFC 9131 section 6.1.1: routers SHOULD create a STALE entry | Off by default: `accept_untracked_na` is 0 | Set it to 1 or 2 on Linux first-hop routers to get the benefit |
| Announcing a new IPv6 address | RFC 9131 section 6.1.2: up to 3 NAs, Override SHOULD NOT be set, sent to all routers | Off by default (`ndisc_notify` is 0). When on, it sends 1 NA after DAD with Override set, to all nodes (`addrconf_dad_completed()` in `net/ipv6/addrconf.c`) | A lost NA is not repeated, and a missed duplicate would overwrite the owner |
| End of probing | RFC 7048 section 3: a node that probes longer SHOULD back off, using an UNREACHABLE state | There is no such state; a fixed interval, then FAILED | Raise `ucast_solicit` or `mcast_resolicit` where short outages are common |
| Nonce in DAD | RFC 7527 section 4: "a nonce is used only once", so each probe should carry a new one | One nonce per address and DAD run, reused if `dad_transmits` is above 1 (`addrconf_dad_kick()`) | No effect with the default of 1 probe |
| Router solicitations | RFC 7559 section 2: repeat with backoff until a router answers | The code does this: the default is -1, unlimited (`include/net/addrconf.h`). The kernel's own ip-sysctl.rst still says 3 | Trust the code, and read the value on your system |

> [!warning] Two rows need attention
> No IPv4 conflict check by default can break connectivity without any error message. The missing check on multicast MAC addresses means the router rule in RFC 1812 is not enforced for you.

## Checklist

- [ ] `gc_thresh1`, `gc_thresh2` and `gc_thresh3` fit the real number of neighbours, per namespace on v7.4 and per host before it.
- [ ] `table_fulls` and `res_failed` are monitored, and the overflow log line raises an alert.
- [ ] IPv4 conflict detection is switched on where addresses are static.
- [ ] Failover software sends its own gratuitous ARP and unsolicited NA, more than once.
- [ ] Firewalls permit ICMPv6 types 133 to 137 on the local link.
- [ ] Access ports have RA-Guard, and ARP inspection where the switch offers it.
- [ ] Links between routers use /127, and unused IPv6 space is filtered at the edge.
- [ ] Servers with two interfaces in one subnet have `arp_ignore` and `arp_announce` set on purpose.
- [ ] Nothing important depends on the local link being trustworthy: traffic is authenticated above it.

## Try it yourself

Use two network namespaces joined by a veth pair (a virtual cable). No real network is needed.

1. **Watch the states.** Goal: see an entry pass through every state. Observe how a single one-way UDP packet and a TCP connection lead to different paths out of STALE.
2. **Measure failure detection.** Goal: compare your measurement with the 23 to 53 seconds of example 3. Observe which probes are unicast and which are broadcast.
3. **Create a duplicate address.** Goal: give both ends the same address, once with IPv4 and once with IPv6. Observe which family notices, and what the kernel log says.
4. **Fill a small table.** Goal: lower the thresholds inside a namespace and resolve many unused addresses. Observe the counters, and whether the namespace has its own thresholds on your kernel.

## Sources

Status and updates of every RFC were checked in the RFC index on 2026-12-24.

- RFC 826, An Ethernet Address Resolution Protocol (updated by RFC 5227 and RFC 5494).
- RFC 5227, IPv4 Address Conflict Detection.
- RFC 1027, Using ARP to Implement Transparent Subnet Gateways.
- RFC 1122, Requirements for Internet Hosts - Communication Layers, section 2.3.2.
- RFC 1812, Requirements for IP Version 4 Routers, section 3.3.2.
- RFC 5944, IP Mobility Support for IPv4, Revised, section 4.6 (definition of gratuitous ARP).
- RFC 4861, Neighbor Discovery for IP version 6, with verified erratum 2709.
- RFC 4862, IPv6 Stateless Address Autoconfiguration, section 5.4.
- RFC 2464, Transmission of IPv6 Packets over Ethernet Networks, section 7.
- RFC 5942, IPv6 Subnet Model.
- RFC 4429, Optimistic Duplicate Address Detection; RFC 7527, Enhanced Duplicate Address Detection.
- RFC 6980, Security Implications of IPv6 Fragmentation with IPv6 Neighbor Discovery.
- RFC 7048, Neighbor Unreachability Detection Is Too Impatient.
- RFC 7559, Packet-Loss Resiliency for Router Solicitations.
- RFC 9131, Gratuitous Neighbor Discovery.
- RFC 6583, Operational Neighbor Discovery Problems; RFC 9898, Neighbor Discovery Considerations in IPv6 Deployments.
- RFC 7342, Practices for Scaling ARP and Neighbor Discovery in Large Data Centers; RFC 9161, Operational Aspects of Proxy ARP/ND in EVPN; RFC 9663, Using DHCPv6 Prefix Delegation (DHCPv6-PD) to Allocate Unique IPv6 Prefixes per Client in Large Broadcast Networks.
- RFC 3971, SEcure Neighbor Discovery (SEND); RFC 6105 and RFC 7113, Router Advertisement Guard; RFC 7039, RFC 6620 and RFC 7513, Source Address Validation Improvement.
- RFC 8504, IPv6 Node Requirements; RFC 9099, Operational Security Considerations for IPv6 Networks.
- RFC 5082, The Generalized TTL Security Mechanism; RFC 9568, VRRP Version 3; RFC 6775 and RFC 8505, address registration for low-power networks.
- IANA registries "Address Resolution Protocol (ARP) Parameters" and "ICMPv6 Parameters", read 2026-12-24.
- Linux v7.4 `net/core/neighbour.c`, `net/ipv4/arp.c`, `net/ipv4/devinet.c`, `net/ipv6/ndisc.c`, `net/ipv6/addrconf.c`, `include/uapi/linux/neighbour.h`, `include/net/dropreason-core.h`, `Documentation/networking/ip-sysctl.rst`, `Documentation/admin-guide/sysctl/net.rst`. `net/core/neighbour.c` was also read at v6.12, v6.18, v7.0, v7.2 and v7.3 from the GitHub repository `torvalds/linux`.
- iproute2 v7.4.0 manual pages ip-neighbour(8), bridge(8) and lnstat(8); systemd.network(5) from systemd 257; send(2) from the Linux man-pages project.
- Juniper Junos OS documentation, "Understanding and Using Dynamic ARP Inspection (DAI)", read 2026-12-24.
- Amazon VPC User Guide, "Subnet CIDR blocks", read 2026-12-24.
- The IEEE 802 standards were not read. The minimum frame size (60 bytes without FCS, 64 with it) was checked in the kernel header `include/uapi/linux/if_ether.h`; the 8-byte preamble and 12-byte gap in example 4 are the usual Ethernet values, not checked against the IEEE text. See [[03 - Ethernet Frames and MAC Addressing]].

## Self-check questions

1. A laptop on 192.0.2.0/24 opens a page on 203.0.113.80. Whose MAC address does it resolve, and why?
2. Why does an ARP Probe use 0.0.0.0 as its sender address?
3. A host receives a Neighbor Advertisement with S=0, O=1 and a new MAC address for an entry that is REACHABLE. What are the new MAC address and state?
4. Why is a Router Advertisement not accepted as proof that the router is reachable?
5. An entry is STALE and an application sends a packet. Is the packet delayed? What happens next?
6. Why does checking Hop Limit 255 not protect a router against neighbour table exhaustion?
7. On a Linux v7.4 host you raise `gc_thresh3` in the initial namespace, but a running container still reports an overflow. Why?

> [!success]- Answers
> 1. The MAC address of its default router. The destination is not on the link, so the next hop is the router, and only the next hop is resolved.
> 2. Receivers update existing entries from the sender fields. A probe with the real address would replace the rightful owner's MAC address in their caches if the address is already in use.
> 3. The new MAC address is stored and the state becomes STALE. The Override flag permits the change, and without the Solicited flag the forward path is not proven.
> 4. It proves only that packets travel from the router to the host. The host needs to know that its own packets reach the router, and only an answer to its own message, or progress in a higher protocol, shows that.
> 5. No, it is sent at once with the cached MAC address. The entry moves to DELAY. If nothing confirms the neighbour within 5 seconds, it moves to PROBE and unicast solicitations start.
> 6. The check applies to ND messages. The attack uses ordinary data packets from anywhere, sent to unused addresses, and the router itself creates the entries and sends the solicitations.
> 7. In v7.4 each namespace has its own tables and thresholds, copied from the initial namespace when it is created. The running container keeps the values it started with, so change them inside its namespace.

**Next:** [[06 - Wi-Fi and Cellular Links]]
