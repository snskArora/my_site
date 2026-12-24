#networking #l2

# Switching, VLANs and Loop Prevention

> [!abstract] What you will learn
> - How a switch learns where hosts are without any host taking part, and what it does when it does not know.
> - What a VLAN tag is on the wire, what access, trunk and native VLAN mean, and how tags stack.
> - Why one loop at layer 2 can take down a whole segment, and how spanning tree removes loops by not using links.
> - Where the 30 to 50 second outages of classic spanning tree come from, and what RSTP changed to avoid them.
> - How link aggregation spreads flows over links, why it hashes instead of striping, and when reordering still happens.
> - How multicast snooping, table limits and flooding behave when they fail.
> - How the Linux bridge implements all of this, with defaults and limits checked in the source.
> - What the design of transparent bridging teaches someone who is designing a new protocol.

## Summary

A **switch** (the standards call it a **bridge**) joins several Ethernet links into one network. It forwards each frame by destination MAC address, and it learns where addresses live by reading the source address of the frames it receives. When it does not know a destination, it copies the frame to every other port. This is called **transparent bridging**, because hosts need no configuration and do not know the switch exists.

That transparency has a price. An Ethernet frame has no hop count (RFC 6325 section 1), so a frame caught in a loop is never discarded because of its age. Everything else in this file follows from that fact and from flooding:

| Problem | Mechanism | Cost |
|---|---|---|
| Hosts must be found without configuration | Learning, ageing and flooding | Unknown and broadcast frames reach everyone; state is only a guess |
| One flood domain is too large or too open | VLANs | 4 bytes per tag, 4094 usable VLANs, more configuration |
| Redundant links form loops | Spanning tree | Redundant links sit idle, and changes cost time |
| Idle links waste capacity | Link aggregation | One flow is limited to one link |
| Multicast is flooded like broadcast | IGMP and MLD snooping | The switch reads layer 3, and depends on periodic queries |

This file covers the switch. Frame layout and addresses are in [[03 - Ethernet Frames and MAC Addressing]], ARP and Neighbor Discovery in [[05 - ARP and Neighbor Discovery]], and large fabrics in [[34 - Datacenter Networks]].

## Transparent bridging

### Learn, look up, forward or flood

The switch keeps a **forwarding database** (FDB), also called the MAC address table. Each entry maps an address (and, with VLANs, a VLAN) to a port and records when it was last confirmed. For each received frame:

```mermaid
flowchart TD
    A["Frame arrives on port P"] --> B{"Port state and VLAN allow it?"}
    B -- "no" --> X["Drop"]
    B -- "yes" --> C["Learn: source MAC + VLAN is on P, refresh the timer"]
    C --> D{"Destination type?"}
    D -- "broadcast" --> F["Flood to all other ports in the VLAN"]
    D -- "multicast" --> M["Use the multicast table if snooping has one, else flood"]
    D -- "unicast" --> E{"In the FDB?"}
    E -- "no" --> F
    E -- "yes, on P" --> X
    E -- "yes, on Q" --> G["Send on Q only"]
```

Three rules are worth stating separately:

- **Learn from the source, forward by the destination.** Learning costs no extra packets. The data traffic is the control protocol.
- **Never send a frame back out of the port it came from.** The destination on that port has already seen it. Linux relaxes this only when a port has hairpin mode on (`should_deliver()` in `net/bridge/br_forward.c`).
- **When in doubt, flood.** A missing entry costs bandwidth but not correctness. A wrong entry is worse: the frame goes to the wrong port and is lost.

A **broadcast domain** is the set of ports a flooded frame reaches. Engineers often group the three flooded kinds as **BUM** traffic: broadcast, unknown unicast and multicast.

### Ageing and moving hosts

An entry that is not refreshed must expire, because the host may have moved or gone. RFC 4188 records that IEEE 802.1D-1998 recommends a default of 300 seconds (`dot1dTpAgingTime`). Linux uses the same value.

If a known address appears as the source on a different port, the switch moves the entry at once. The last frame wins. This is why a virtual machine that has migrated sends a gratuitous announcement: one frame from the new place corrects every switch it passes through. It is also why any host that can send a chosen source address can pull another host's traffic to itself, and why a loop makes entries jump between ports (**MAC flapping**).

> [!warning]
> Learning is unauthenticated. A MAC address is a claim, not an identity. A protocol that needs to know who sent a frame must prove it itself, see [[25 - Cryptography for Protocol Designers]].

### Unknown unicast flooding that never stops

Flooding is meant to be short, because the reply teaches the switch the address. It becomes permanent when the switch never sees frames *from* the destination. There are two common reasons:

- **One-way traffic.** A receiver that never sends (a log sink fed by a unidirectional protocol, for example) ages out after 300 seconds. From then on its whole stream is flooded.
- **Asymmetric paths.** Traffic to a host passes through switch S, but the replies take another path. S never refreshes the entry. If the sender's ARP cache outlives S's FDB entry, the sender keeps transmitting and S keeps flooding.

**Rule of thumb:** make every long-lived receiver send something more often than the FDB ageing time. The reason is the mechanism above. To test it, look for one host's unicast frames on a port where they do not belong.

### Table exhaustion

Hardware tables are finite. RFC 7348 section 3.3 describes the result for a top-of-rack switch: if the table overflows, the switch may stop learning until idle entries age out, which leads to significant flooding of unknown destinations. This happens by accident, when many virtual machines share one layer 2 network, and on purpose, when an attacker sends frames with many source addresses so that other hosts' traffic is flooded to them. The defence is to limit how many addresses a port may teach.

A Linux bridge has **no limit by default**: `fdb_max_learned` is 0, which disables the check (`ip-link(8)`). When a limit is set, a frame from a new source is still forwarded; only the learning is skipped (`fdb_create()` in `net/bridge/br_fdb.c`).

## VLANs

A **VLAN** (virtual local area network) splits one physical switched network into several separate broadcast domains. The FDB is consulted per VLAN, and a flooded frame stays within its VLAN. Traffic between VLANs must pass through a router.

### The 802.1Q tag

The tag is 4 bytes, inserted between the source MAC address and the original EtherType.

| Field | Bits | Meaning |
|---|---|---|
| TPID (tag protocol identifier) | 16 | `0x8100` for an 802.1Q customer tag. It sits where the EtherType would be, so equipment without VLAN support sees an unknown EtherType |
| PCP (priority code point) | 3 | Priority from 0 to 7, see [[18 - Queues, Scheduling and QoS]] |
| DEI (drop eligible indicator) | 1 | The frame may be dropped first under congestion. Formerly the CFI (canonical format indicator) bit |
| VID (VLAN identifier) | 12 | The VLAN number |

The last three fields together form the TCI (tag control information). Twelve bits give 4096 values. 0 and 4095 are reserved, which leaves 4094 (RFC 5517 section 1). VID 0 means "no VLAN, only a priority"; such a frame is called **priority-tagged**.

The tag makes the frame 4 bytes longer without reducing the payload. An untagged frame of 1518 bytes, including the FCS (frame check sequence), becomes 1522. Every device on the path must accept the longer frame.

### Access ports, trunks and the native VLAN

These are vendor terms for combinations of two settings: which VLANs a port carries, and whether frames leave it tagged.

| Port role | Carries | On ingress | On egress |
|---|---|---|---|
| Access | One VLAN | Untagged frames are placed in that VLAN | The tag is removed |
| Trunk | Many VLANs | The tag selects the VLAN; VLANs not allowed are dropped | The tag is kept |
| Native VLAN on a trunk | One VLAN of that trunk | Untagged frames are placed in it | Sent untagged |

The Linux bridge has no roles, only the underlying settings per port and VLAN. **PVID** (port VLAN identifier) is the VLAN given to untagged and priority-tagged frames on ingress. **untagged** means the tag is stripped on egress. An access port is one VLAN with `pvid untagged`. A trunk is a list of VLANs without those flags. A native VLAN is a trunk where one entry has both.

> [!warning]
> The native VLAN makes the meaning of a frame depend on configuration at each end of the link. If the two ends disagree, two VLANs are silently joined. If the native VLAN of a trunk is also used on access ports that accept tagged frames, a frame with two tags can lose its outer tag at the first switch and be read in the VLAN of the inner tag at the second. **Rule of thumb:** tag every VLAN on a trunk, or use an otherwise empty VLAN as the native one, and accept only untagged frames on access ports. To test it, capture on the trunk and check that no untagged data frames appear.

### Stacked tags (QinQ)

IEEE 802.1ad, known as Provider Bridges or QinQ, adds a second tag in front of the first. The outer one is the **service tag** (S-tag) and belongs to the carrier. The inner one is the **customer tag** (C-tag) and passes through unread (RFC 5556 section 2.5). The S-tag has its own TPID, `0x88A8`.

A Linux bridge matches one tag protocol at a time, `802.1Q` by default or `802.1ad`. When a frame carries the other kind of tag, the bridge treats it as untagged and adds its own tag in front (`__allowed_ingress()` in `net/bridge/br_vlan.c`). That is how a provider bridge should behave: the customer's tag is payload.

Stacking has a parsing cost. Each device has to decide how deep to look, and different answers create security gaps. CERT/CC note VU#855201 (published 2022) describes frames with VLAN 0 tags and LLC/SNAP (logical link control and subnetwork access protocol) headers in front of the IPv6 payload. Filters such as RA Guard, which blocks rogue IPv6 router advertisements, did not recognise the payload, but the end host did. The CVEs are CVE-2021-27853, CVE-2021-27854, CVE-2021-27861 and CVE-2021-27862.

### Isolation inside one VLAN

One VLAN per customer uses up both VLAN numbers and IP subnets. **Private VLANs** (RFC 5517, an Informational description of Cisco's design) keep one subnet and restrict who may talk to whom:

| Port type | May talk to |
|---|---|
| Promiscuous (usually the router) | Every port |
| Community | Its own community and promiscuous ports |
| Isolated | Promiscuous ports only |

This works by pairing a primary VLAN with secondary VLANs, so the restriction survives a trunk between switches. The Linux bridge has a simpler flag, `isolated on`: an isolated port cannot send to another isolated port. The kernel keeps this in per-packet metadata, not in the frame, so it applies within one bridge only.

> [!warning]
> Isolation at layer 2 does not stop traffic that goes up to the router and comes back down. The router needs its own rule for that.

When 4094 segments are not enough, the usual answer is an overlay such as VXLAN, which has a 24-bit identifier. See [[14 - Tunnels and Overlays]].

## Loops and spanning tree

### Why a loop is fatal

Connect two switches with two cables and no protection. A broadcast enters switch A and goes out on both cables. Switch B receives each copy and floods it out of every other port, including the other cable. The copies return to A, and so on. Nothing removes them. Three things then happen together:

- **Broadcast storm.** Copies circulate at the speed of the hardware. With more than two parallel paths they multiply on every pass.
- **MAC flapping.** The same source address keeps arriving on different ports, so the FDB is wrong and unicast fails too.
- **Host overload.** Every host in the VLAN must process every broadcast. The failure therefore reaches machines that are nowhere near the loop.

An IP routing loop is much milder. TTL (time to live) limits each packet's life, and routers do not flood unknown destinations.

### STP: choose a tree, block the rest

The **Spanning Tree Protocol** (STP) makes switches agree on a set of links that reaches every switch and has no loops. Ports outside the tree are blocked. They still listen for control messages but carry no data. If a link in the tree fails, a blocked port can be opened.

Switches exchange **BPDUs** (bridge protocol data units), sent to the multicast address `01:80:C2:00:00:00`, which a switch running STP does not forward. The agreement takes three steps:

1. **Elect a root.** The bridge with the lowest bridge ID wins. The bridge ID is a 2-byte priority followed by a 6-byte MAC address. The default priority is 32768, so if nobody sets it, the lowest MAC address wins, which may well be the oldest switch in the building.
2. **Choose a root port on every other bridge.** This is the port with the cheapest path to the root. Each link has a **path cost**, lower for faster links.
3. **Choose a designated port on every link.** This is the port that forwards for that link. A port that is neither root nor designated is blocked.

Ties are broken in a fixed order: lowest root ID, then lowest path cost to the root, then lowest sending bridge ID, then lowest sending port ID, and last the receiver's own port ID (`br_should_become_root_port()` in `net/bridge/br_stp.c`). Because the order is total, all bridges that hold the same information reach the same answer without negotiating.

The classic configuration BPDU is 35 bytes (layout from `br_send_config_bpdu()` in `net/bridge/br_stp_bpdu.c`):

| Field | Bytes | Meaning |
|---|---|---|
| Protocol identifier | 2 | 0 |
| Version | 1 | 0 for STP, 2 for RSTP |
| BPDU type | 1 | `0x00` configuration, `0x80` topology change notification |
| Flags | 1 | Bit 0 topology change, bit 7 topology change acknowledgement |
| Root identifier | 8 | Priority and MAC address of the bridge believed to be root |
| Root path cost | 4 | The sender's cost to reach the root |
| Bridge identifier | 8 | The sender |
| Port identifier | 2 | The sending port |
| Message age | 2 | Age of this information since it left the root |
| Max age | 2 | When to discard it |
| Hello time | 2 | The root's sending interval |
| Forward delay | 2 | Time spent in each waiting state |

The four time fields are in units of 1/256 second. The root's timer values are carried in the message and used by everyone, so one bridge sets the timing for the whole network.

### What classic convergence costs

STP cannot tell whether every bridge has heard the news, so it waits. A port that should start forwarding first passes through **listening** (no learning, no data) and then **learning** (learning, no data), and spends one forward delay in each. The wait gives old information time to die before a new path opens.

| Timer | Default in Linux | Allowed in Linux | Purpose |
|---|---|---|---|
| Hello time | 2 s | 1 to 10 s | Interval between BPDUs |
| Max age | 20 s | 6 to 40 s | How long to believe the last BPDU |
| Forward delay | 15 s | 2 to 30 s | Time in listening, and again in learning |

This gives two typical outages:

- **The bridge sees its own link fail:** 2 x 15 = **30 seconds**. RFC 5556 section 2.3 gives the same figure for the original protocol.
- **The failure is further away and BPDUs just stop:** up to 20 + 2 x 15 = **50 seconds**.

A newly connected host also waits 30 seconds, which is long enough for some boot-time DHCP clients to give up.

A topology change also makes FDB entries wrong, because hosts are now reached through different ports. The bridge that notices sends a **topology change notification** (TCN) towards the root, and the root sets the topology change flag in its BPDUs. All bridges then age dynamic entries using the forward delay (15 s) instead of 300 s (RFC 4188, `dot1dStpForwardDelay`). The result is a burst of flooding across the network, so a single flapping port can cause regular flooding everywhere.

### RSTP: replace the timer with a handshake

The **Rapid Spanning Tree Protocol** (RSTP) began as 802.1w. According to the kernel's `bridge.rst`, IEEE 802.1D-2004 dropped the original STP in favour of RSTP, the content later moved into 802.1Q, and 802.1D was withdrawn in 2022. Today "spanning tree" should mean RSTP or MSTP.

RSTP builds the same tree. What it changes is how a port becomes safe to open. The description below follows Cisco's RSTP document (updated 2023-02-09) and the state machines in `mstpd`, an open source user-space implementation:

- **Three port states instead of five:** discarding, learning and forwarding.
- **Roles are separate from states.** Two new roles name the blocked ports. An **alternate** port already knows another path to the root and can take over at once if the root port fails. A **backup** port is a second connection to the same link.
- **Every bridge sends its own hello.** In STP, bridges mostly relayed what came from the root. In RSTP a BPDU is a keepalive between neighbours, and information expires after three missed hellos: 3 x 2 = 6 seconds, not 20.
- **Edge ports open at once.** An edge port faces a host. If it ever receives a BPDU, it stops being an edge port.
- **Proposal and agreement.** On a point-to-point link, a designated port asks the neighbour directly whether it may open.

```mermaid
sequenceDiagram
    participant A as "Switch A (closer to the root)"
    participant B as "Switch B"
    participant C as "Switch C (below B)"
    A->>B: "BPDU: proposal, my port is designated"
    Note over B: "Better root information. Block all non-edge designated ports."
    B->>A: "BPDU: agreement"
    Note over A: "Port goes to forwarding, no timer"
    B->>C: "BPDU: proposal"
    Note over C: "Same step, one hop further out"
    C->>B: "BPDU: agreement"
```

The blocked cut moves outward one hop at a time, and at every moment there is no loop. The time needed is a few message exchanges per hop. If no agreement arrives, because the neighbour is old or the link is shared, the port falls back to the timers. Correctness never depends on the fast path.

RSTP also changed topology changes. Only a non-edge port that starts forwarding counts as a change. The bridge that detects it informs everyone directly, and the receivers flush entries at once instead of ageing them.

RSTP is not always fast. RFC 5556 section 2.3 notes that losing the root can cause a brief count-to-infinity, in which old and new root information chase each other, and this can delay convergence by a few seconds.

### MSTP

One tree for all VLANs leaves the same links idle for everyone. The **Multiple Spanning Tree Protocol** (MSTP, from 802.1s) maps groups of VLANs to a small number of trees, so different VLANs can block different links. RFC 5556 gives the limit as 65 trees. It also states the drawbacks: more configuration, and each tree on its own still has all the defects of a spanning tree. All switches in a region must have the same VLAN-to-tree mapping, or they do not treat each other as members of one region.

### Guarding the edge

Any host can send BPDUs. Without protection, one that announces priority 0 may become root and redraw the network. The Linux names, from `bridge(8)` and `if_link.h`, are:

| Protection | Linux port option | Effect |
|---|---|---|
| BPDU guard | `guard on` | The port is disabled if a BPDU arrives |
| Root guard | `root_block on` | The port may not become the root port |
| Isolation | `isolated on` | No traffic to other isolated ports |
| Flood control | `flood off`, `mcast_flood off`, `bcast_flood off` | That kind of flooded frame is not sent to the port |

### The alternative: route instead

Spanning tree avoids loops by leaving links unused. The other approach is to compute shortest paths, and to put a hop count in the header so that short-lived loops are survivable. TRILL (Transparent Interconnection of Lots of Links, RFC 6325) did this at layer 2, with the IS-IS routing protocol and a 6-bit hop count. In most current datacenters the same idea appears as IP routing between switches, with layer 2 carried on top. See [[34 - Datacenter Networks]] and [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]].

## Link aggregation

A **link aggregation group** (LAG, also called a bond, port channel or EtherChannel) makes several parallel links behave as one. Spanning tree sees a single link, so nothing is blocked. The current standard is IEEE 802.1AX; the older name 802.3ad survives in Linux.

### LACP

The **Link Aggregation Control Protocol** (LACP) lets both ends check that their links really end on the same partner. Each side sends LACPDUs to `01:80:C2:00:00:02`. In a LACPDU, a side describes itself (the **actor**) and repeats what it last heard about the other side (the **partner**). When each end sees itself correctly described by the other, the link works in both directions and both agree what it is part of.

The identity has two parts. The **system ID** (priority and MAC address) says which device this is. The **key** says which of its ports may be combined. Links with the same system IDs and keys at both ends can form one group.

| Item | Linux bonding (`bond_3ad.c`, `bonding.rst`) |
|---|---|
| Slow rate (default) | One LACPDU every 30 s, timeout 90 s |
| Fast rate | One LACPDU every 1 s, timeout 3 s |
| Local link failure | Found by `miimon` polling, not by LACP |

A static group has no such check. If one cable goes to the wrong switch, frames sent on it disappear.

> [!warning]
> With the slow rate, a link that is electrically up but no longer delivers frames can lose its share of the traffic for up to 90 seconds. Use the fast rate where both ends support it. RFC 7130 defines BFD (Bidirectional Forwarding Detection) sessions on each member link for faster detection.

### Hashing and reordering

Ethernet normally delivers frames of the same priority between two addresses in order and without duplicates (RFC 5556 section 3.1), and upper layers rely on that. Two links never have exactly the same delay, so alternating packets between them reorders flows. A LAG therefore hashes header fields and sends all packets with the same result over the same link.

This gives ordering without any per-flow state. RFC 7424 section 3 lists when it also gives good balance: many flows, each small compared with a link, and not too different in size. If this is not the case, one link is full while another is idle. A single flow never goes faster than one member link.

Linux offers these choices as `xmit_hash_policy` (from `bonding.rst`):

| Policy | Input | Note |
|---|---|---|
| `layer2` (default) | MAC addresses and EtherType | All traffic to one peer, or through one router, uses one link |
| `layer2+3` | MAC and IP addresses | Spreads over hosts behind a router |
| `layer3+4` | IP addresses and ports | Spreads connections between the same two hosts |
| `encap2+3`, `encap3+4` | Same, but may use inner headers of tunnels | For overlay traffic |
| `vlan+srcmac` | VLAN and source MAC | For virtual machines that each have a VLAN |

Each end chooses its own policy for what it sends, so the two directions of a connection often use different links.

> [!warning]
> `layer3+4` is not fully 802.3ad compliant, as `bonding.rst` says itself. Fragments carry no ports, so a flow that mixes fragmented and whole packets is split over two links and can be reordered. See the table in Debugging.

Reordering also happens when the group changes. Linux picks a link with `hash % count`. If `count` changes, most flows move, and packets already queued on the old link can be overtaken. RFC 2992 section 3 gives the fraction that moves with modulo selection as (N-1)/N, against 1/N for the best method it compares.

The round-robin mode (`balance-rr`) lets one flow use several links, at the cost of regular reordering. `bonding.rst` warns that TCP often reacts by retransmitting. How transports tolerate reordering is covered in [[21 - TCP Reliability and Flow Control]].

### Two switches acting as one (MLAG)

A LAG protects against a cable failure but not a switch failure, because all its links end on one device. **MLAG** (multi-chassis link aggregation; also MC-LAG or vPC) lets two switches present themselves as one LACP partner by sending the same system ID. The host runs ordinary LACP and does not notice.

NVIDIA's Cumulus Linux 5.19 documentation (read 2026-12-24) shows what the pair must solve between themselves:

- **Shared state.** Dynamic state is synchronised over a direct peer link.
- **No duplicates.** A frame that arrived over the peer link is not sent out of a port that both switches serve, because the other switch has already delivered it.
- **Peer failure or peer link failure?** From one side they look the same. A second path, the backup IP address, answers the question. If the peer is alive, the secondary shuts its shared ports down rather than have two switches act as one without coordination.

The coordination between the switches is vendor-specific, and that vendor requires the same model and software release on both. EVPN multihoming (RFC 7432) solves the same problem with a standard protocol. It has the same parts under other names: **split horizon** filtering stops a frame from returning to the link it came from (section 8.3), and an elected **designated forwarder** is the only one to deliver flooded frames (section 8.5).

## Multicast snooping

A switch floods multicast by default, since a multicast address never appears as a source and so is never learned. **Snooping** means the switch reads the membership messages that hosts send to routers: IGMP (Internet Group Management Protocol) for IPv4, and MLD (Multicast Listener Discovery) for IPv6. It then forwards a group only to ports with members and to ports with multicast routers. The protocols themselves are covered in [[07 - IPv4]] and [[08 - IPv6]].

There is no snooping standard. RFC 4541 is Informational and gives recommendations. The important ones:

| Traffic | RFC 4541 | Reason |
|---|---|---|
| Membership reports | Send only to router ports (2.1.1) | IGMPv1 and v2 hosts stay silent if they hear another host report the same group, and the switch would then miss them |
| `224.0.0.0/24`, not IGMP | Flood to all ports (2.1.2) | Many systems do not join these groups |
| Registered group | Member ports and router ports (2.1.2) | The purpose of snooping |
| Unregistered group | Router ports at least; may flood to all (2.1.2) | The RFC leaves the default open |
| `FF02::1` | Flood to all ports (3) | MLD reports are never sent for it |

The dependency people forget is the **querier**. Hosts report when asked. If no router or switch sends periodic queries, memberships expire and a switch that prunes strictly stops delivering. The typical symptom is multicast that works for a few minutes and then stops.

Linux handles this safely. It prunes only while it knows that a querier exists, and floods otherwise (`br_multicast_querier_exists()`). Snooping is on by default, but the bridge's own querier is off.

IPv6 makes this more serious. Neighbor Discovery uses multicast, so broken MLD snooping breaks address resolution and with it all IPv6 traffic, not just video streams.

## The Linux bridge

The kernel bridge is a full switch in software. It connects virtual machines and containers ([[35 - Container and Cloud Networking]]). With **switchdev**, the same configuration can be offloaded to switch hardware.

### The path of a frame

1. The port's driver delivers the frame to the bridge through a receive handler, `br_handle_frame()`, before the IP stack sees it.
2. Frames with an invalid source address are dropped. Frames to `01:80:C2:00:00:0X` are normally not forwarded.
3. The port state is checked. Disabled, listening and blocking ports drop the frame.
4. The bridge netfilter `prerouting` hook runs.
5. In `br_handle_frame_finish()`, the VLAN is determined and checked, the source is learned, and a port in the learning state stops here.
6. The destination is looked up, and the frame is sent to one port, to the multicast members, or flooded.
7. If the address belongs to the bridge itself, the frame goes up the stack as if received on `br0`. Broadcasts go both ways.
8. On egress, the VLAN is checked again, the tag is stripped if the VLAN is `untagged` on that port, and the frame joins the port's queue.

Learning comes after the VLAN check on purpose. A source comment says this is to avoid spoofing: a frame that is not allowed in must not change the table.

### Defaults to know

| Setting | Default | Consequence |
|---|---|---|
| `stp_state` | 0 (off) | No loop protection |
| `vlan_filtering` | 0 (off) | Tags are ignored in the forwarding decision |
| `vlan_default_pvid` | 1 | With filtering on, each new port joins VLAN 1 |
| `ageing_time` | 300 s | As recommended by 802.1D-1998 |
| `priority` | 32768 | The root is chosen by MAC address |
| `fdb_max_learned` | 0 (no limit) | Memory is the only limit |
| `mcast_snooping` | 1 (on) | Prunes only while a querier is known |
| `mcast_querier` | 0 (off) | The bridge sends no queries |
| Ports per bridge | At most 1023 | `BR_MAX_PORTS` is 1024, and port number 0 is reserved |
| MTU | Lowest MTU of the ports | Unless set by hand |

> [!warning]
> With STP off, a Linux bridge **forwards** BPDUs instead of consuming them. The source comment gives the reason: they must be forwarded to keep loop detection working for others. A physical switch with BPDU guard may then shut down the port that faces your host, because of a BPDU that merely passed through the bridge.

> [!warning]
> The kernel itself speaks only classic STP, so a bridge with `stp_state 1` brings back outages of 30 to 50 seconds even beside RSTP switches. See "Where standards and implementations differ" under Debugging.

For RSTP or MSTP, a user-space daemon has to run the protocol and set the port states. The kernel provides per-VLAN-group states (`mst_enabled`), and `ip-link(8)` states that no implementation of MSTP is provided.

Example of a VLAN-aware bridge with an access port and a trunk:

```bash
ip link add br0 type bridge vlan_filtering 1 vlan_default_pvid 0 stp_state 1
ip link set eth1 master br0
ip link set eth2 master br0
bridge vlan add dev eth1 vid 10 pvid untagged
bridge vlan add dev eth2 vid 10
bridge vlan add dev eth2 vid 20
```

### Bridged packets in iptables

The `br_netfilter` module passes bridged IP packets to iptables as if they were routed. `bridge.rst` calls it a legacy feature and recommends nftables. If the module is loaded, these default to 1:

```properties
net.bridge.bridge-nf-call-iptables = 1
net.bridge.bridge-nf-call-ip6tables = 1
net.bridge.bridge-nf-call-arptables = 1
```

Loading the module can therefore make a layer 2 path start to obey layer 3 firewall rules. See [[13 - NAT, Firewalls and Middleboxes]].

## Worked examples

### 1. Two hosts exchange their first frames

> [!info]
> Illustrative. Built by hand from the learning rules above. Host A is on port 1 of switch S1, host B on port 2 of S2, and the switches are joined by port 9 on each. All tables are empty.

| Step | Frame | S1 | S2 |
|---|---|---|---|
| 1 | A sends an ARP request (broadcast) | Learns A on 1, floods | Learns A on 9, floods; B receives it |
| 2 | B replies to A (unicast) | Learns B on 9, finds A, sends on port 1 only | Learns B on 2, finds A, sends on port 9 only |
| 3 | A sends data to B | Finds B on 9 | Finds B on 2 |

Two frames were enough to configure both switches, and no other host sees step 2 or step 3. If B stays silent for 300 seconds, both switches forget it, and A's next frame to B is flooded.

### 2. Decoding a VLAN tag

> [!info]
> Illustrative. Bytes built offline with scapy: an IPv4 packet in VLAN 100 with priority 5.

```text
02 00 00 00 00 02   destination MAC
02 00 00 00 00 01   source MAC
81 00               TPID: 802.1Q
a0 64               TCI
08 00               EtherType: IPv4
45 00 ...           IP header
```

TCI = `0xa064` = `1010 0000 0110 0100`. The first three bits, `101`, are PCP 5. The next bit, `0`, is the DEI. The last 12 bits, `0000 0110 0100`, are 64 + 32 + 4 = VLAN 100.

With a service tag for VLAN 200 in front, the bytes after the source address are `88 a8 00 c8 81 00 a0 64 08 00`.

| Frame with a 1500-byte payload | Arithmetic | Size with FCS |
|---|---|---|
| Untagged | 14 + 1500 + 4 | 1518 |
| One tag | 14 + 4 + 1500 + 4 | 1522 |
| Two tags | 14 + 8 + 1500 + 4 | 1526 |

### 3. Decoding a configuration BPDU

> [!info]
> Illustrative. Bytes built offline with scapy. A non-root bridge sends its view of the tree. Padding and FCS are left out.

```text
01 80 c2 00 00 00                 destination: bridge group address
02 00 00 00 00 0b                 source: the sending port
00 26                             802.3 length: 38
42 42 03                          LLC header: spanning tree
00 00  00  00                     protocol 0, version 0, type configuration
00                                flags: none
10 00 02 00 00 00 00 0a           root: priority 4096, MAC 02:00:00:00:00:0a
00 00 00 02                       root path cost: 2
80 00 02 00 00 00 00 0b           sender: priority 32768, MAC 02:00:00:00:00:0b
80 02                             port identifier
01 00  14 00  02 00  0f 00        message age, max age, hello, forward delay
```

- **Length:** 3 bytes of LLC + 35 bytes of BPDU = 38 = `0x26`. The value is below 1536, so it is a length and not an EtherType. The frame is 14 + 38 = 52 bytes, and padding brings it to the 60-byte minimum before the FCS.
- **Times:** `0x0100` = 256, and 256 / 256 = 1 s. `0x1400` = 5120, which is 20 s. `0x0200` is 2 s. `0x0f00` = 3840, which is 15 s.
- **Remaining life:** 20 - 1 = 19 s. If no new BPDU arrives, the receiver discards this one after 19 s. It then needs 2 x 15 = 30 s to open another port, so the outage is 49 s.

### 4. How fast a storm grows

> [!info]
> Illustrative arithmetic. Two switches are joined by three parallel 10 Gb/s links, without spanning tree or a LAG. The assumed time per pass is 5 microseconds.

One broadcast from a host leaves A on 3 links. B receives 3 copies and floods each to the 2 other links, so 6 copies return. After n passes in total there are 3 x 2^n copies. After 19 passes that is 3 x 524,288 = 1,572,864 copies, after 19 x 5 = 95 microseconds.

Growth ends when the links are full. A minimum-size frame takes 84 bytes on the wire (64 bytes, 8 of preamble and start delimiter, 12 of gap), so one 10 Gb/s link carries 10,000,000,000 / (84 x 8) = 14.88 million frames per second. Every host in the VLAN is offered up to its own link's share of that. No human, and no protocol that takes seconds, can react in time. Loops must be prevented, not cleaned up.

### 5. Which link does a connection take?

> [!info]
> Illustrative. Computed offline with the formula in `bond_main.c` for `layer3+4`, on a little-endian machine. Connections from 192.0.2.10 to 192.0.2.20, destination port 5432.

For source port 40000, the port bytes in memory are `9c 40 15 38`, read as `0x3815409c`. The kernel then combines the addresses, folds the upper bits down and drops the lowest bit:

```text
ports                         0x3815409c
XOR source XOR destination    0x2615409c
XOR (value >> 16)             0x26156689
XOR (value >> 8)              0x263373ef
value >> 1                    0x1319b9f7
```

| Source port | Final value | 2 links | 4 links | 3 links (one of 4 failed) |
|---|---|---|---|---|
| 40000 | `0x1319b9f7` | 1 | 3 | 2 |
| 40001 | `0x1319b977` | 1 | 3 | 0 |
| 40002 | `0x1319b8f6` | 0 | 2 | 0 |
| 40003 | `0x1319b876` | 0 | 2 | 1 |
| 40004 | `0x1319bbf5` | 1 | 1 | 2 |
| 40005 | `0x1319bb75` | 1 | 1 | 0 |

Of these six flows over four links, two use link 3, two use link 2, two use link 1 and none uses link 0. Small numbers of flows do not balance. When the group shrinks from four links to three, a calculation over 200,000 random source ports changed the link number for 75% of flows, which matches (N-1)/N = 3/4 from RFC 2992.

With the default `layer2` policy, and MAC addresses that end in `0a` and `14`, the hash is `0x0a XOR 0x14 XOR 0x0800` = 2078 for every one of these connections. All of them use the same link: link 0 of two, or link 2 of four.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Put a hop limit in anything that is forwarded** | A few bits and one decrement per hop, against a failure that cannot end by itself | Ethernet has none, and RFC 6325 section 1 calls that dangerous with temporary loops. TRILL added 6 bits |
| **Learn from data traffic if you can, but treat what you learn as a hint** | No control messages and no configuration, but silent or one-way peers are forgotten and false claims are accepted | Learning, ageing and flooding above |
| **Choose which way to fail when state is missing** | Flooding keeps traffic alive but spreads the load. Dropping contains it but breaks communication | Unknown unicast is flooded. Linux multicast snooping floods when no querier is known |
| **Replace waiting with an explicit agreement, and keep the timer as a fallback** | More message types and state, against seconds saved | STP waits 2 x 15 s. RSTP asks its neighbour, and uses timers only if there is no answer |
| **Tell "I have nothing better" apart from "I am standing by"** | One more role to define, but failover needs no recomputation | RSTP's alternate port |
| **Make tie-breaking total and deterministic** | Someone has to pick sensible defaults, otherwise an arbitrary node wins | The STP comparison order. By default the lowest MAC address becomes root |
| **Echo what you heard from the peer** | A larger message, but it detects one-way links and wrong cabling | LACP carries actor and partner information |
| **Version state that can move** | A sequence number and rules for wraparound, against "last frame wins" | EVPN MAC mobility (RFC 7432 section 15) adds a sequence number, and by default treats 5 moves within 180 s as a duplicate address |
| **Size identifiers for the largest user, not the first** | Header bytes, against a second encapsulation later | 12-bit VLAN IDs led to QinQ, private VLANs and VXLAN |
| **Do not give absence a meaning that depends on local configuration** | An always-present field costs bytes, but both ends read the frame the same way | Native VLAN mismatches |

Four more points for a protocol that will run over switched networks:

1. **Expose a stable flow identifier early in the header.** Every LAG and equal-cost path on the way hashes what it can parse. If your protocol shows only addresses, all traffic between two hosts shares one link. If the fields change within a flow, you get reordering. UDP ports work today, which is a strong argument for UDP as a substrate ([[38 - Protocol Design - Reliability, Performance and Security]]).
2. **Tolerate some reordering and rare duplicates.** RFC 5556 section 3.1 promises order and no duplicates only under normal operation, and exempts transients during reconfiguration. A link joining a LAG or a spanning tree change breaks the promise for a moment.
3. **Let both ends send.** A receiver that never transmits falls out of forwarding tables. A periodic acknowledgement or keepalive also keeps switches informed.
4. **Do not use broadcast for discovery if multicast will do, and do not rely on multicast unless you know who the querier is.** Broadcast interrupts every host. Multicast depends on snooping being correct in every switch.

LACP has one more idea worth borrowing. The **Marker protocol** lets a sender put a marker on a link and wait for the response before it moves a flow, which proves that the old link is empty and so prevents reordering. Linux answers markers but never sends them; a comment in `bond_3ad.c` says this was a decision. An optional feature that improves only a rare moment is often left out, so do not make correctness depend on one.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Whole VLAN unusable, very high broadcast rate, all port lights active | Loop with no spanning tree, or a device that drops BPDUs | Break the loop by removing a link, then enable RSTP and BPDU guard on host ports |
| `received packet on ... with own address as source address` in the kernel log | The bridge's own frame came back: a loop or a duplicate MAC address | Find the second path or the second owner |
| A MAC address keeps moving between two ports | Loop, duplicate address, or a bond without LACP on the switch side | Check cabling and the switch's LAG configuration |
| 30 s without network after plugging in a host | Classic STP on a host port | Mark it as an edge port (RSTP), or set `forward_delay` lower where no loop is possible |
| Regular bursts of unicast flooding | Repeated topology changes from a flapping port that is not an edge port | Find the port through the topology change counters and make it an edge port |
| One host's unicast traffic visible everywhere | FDB entry expired: silent receiver or asymmetric path | Make the host send, align ARP and FDB timeouts, or add a static entry |
| Flooding on a busy switch with many virtual machines | FDB full | Reduce the layer 2 domain or route; limit addresses per port |
| Large packets fail in one VLAN only | A device on the path does not accept 1522 or 1526 bytes | Raise the frame size on every switch in the path, or lower the MTU |
| One VLAN fails across a trunk | VLAN not allowed at one end, or native VLAN mismatch | Compare the VLAN lists at both ends |
| Bond has 4 links but uses 1 | `layer2` hashing through one router, or a single large flow | Use `layer3+4` or `layer2+3`; split the large flow |
| About 1/N of the flows fail over a bond | One member goes to the wrong place or silently drops, in a static group | Use LACP with the fast rate |
| Multicast stops after a few minutes | Snooping without a querier | Enable a querier on one device in the VLAN |
| Host uplink disabled by the physical switch | BPDU guard triggered by a BPDU that came through a Linux bridge with STP off | Filter BPDUs on the uplink |
| Bridged traffic suddenly follows iptables rules | `br_netfilter` was loaded | Use nftables bridge rules, or set the sysctls to 0 if nothing needs them |

## Debugging

Work from the port to the table to the protocol.

| Question | Command | What to look at |
|---|---|---|
| Port state, STP role data, timers | `ip -d link show dev eth1` | `state`, `designated_root`, `cost`, flags such as `guard` |
| Bridge settings | `ip -d link show dev br0` | `stp_state`, `vlan_filtering`, `ageing_time`, `topology_change` |
| Where is this MAC address? | `bridge fdb show br br0` | Port and VLAN; `-s` adds the time since use and update |
| Is it moving? | `bridge monitor fdb` | Repeated messages for the same address |
| VLANs per port | `bridge vlan show` | `PVID` and `Egress Untagged` |
| Multicast members and router ports | `bridge -d mdb show` | Missing groups or router ports |
| BPDU and TCN counters | `ip link xstats type bridge_slave stp dev eth1` | Transitions, received TCNs |
| Bond and LACP state | `cat /proc/net/bonding/bond0` | Same aggregator ID on all members; partner MAC not all zeros |
| Drops in the bridge | `skb:kfree_skb` tracepoint | `BRIDGE_INGRESS_STP_STATE`, `NO_TX_TARGET`, `MAC_IEEE_MAC_CONTROL` |

> [!tip]
> Many VLAN drops have no reason of their own. In `__allowed_ingress()` a frame in a VLAN that is not allowed is freed with plain `kfree_skb()`, so the tracepoint shows an unspecified reason. If frames disappear between a port and the bridge, check `bridge vlan show` first.

When you capture on a Linux port, the VLAN tag may have been removed by the NIC and kept in metadata. Use `tcpdump -e` to show it, and see [[36 - Measuring and Debugging Networks]].

### Where standards and implementations differ

The IEEE texts were not available for this file. The "standard" column quotes RFCs that restate the IEEE rule, or says where the statement comes from.

| Topic | What the standard says | What Linux v7.4 does | What it means for you |
|---|---|---|---|
| Spanning tree version | 802.1D-2004 replaced STP with RSTP (as stated in `Documentation/networking/bridge.rst`). RFC 4318 has `rstp` as the default version | The kernel implements only version 0 and drops BPDUs with another version number (`br_stp_rcv()`, `net/bridge/br_stp_bpdu.c`) | An RSTP neighbour falls back to classic STP and its timers on that link. If it does not send version 0 BPDUs, the kernel does not see it at all. Run a user-space daemon if you need RSTP |
| Path cost | RFC 4188 (`dot1dStpPortPathCost32`) and RFC 4318 allow 32-bit costs up to 200,000,000 | Maximum 65535. Automatic cost is 5 for 1 Gb/s, 2 for 10 Gb/s, and 1 for everything faster (`port_cost()`, `net/bridge/br_if.c`) | 25, 100 and 400 Gb/s look the same. Beside switches with 32-bit costs, a Linux path looks almost free. Set costs by hand |
| Bridge priority | 0 to 61440 in steps of 4096 on bridges with 802.1t or 802.1w (RFC 4188, `dot1dStpPriority`) | Any value from 0 to 65535 | Use multiples of 4096 |
| Ageing during a topology change | Forward delay (RFC 4188, `dot1dStpForwardDelay`) | Software entries: forward delay. The value given to switch hardware is twice that (`__br_set_topology_change()`, `net/bridge/br_stp.c`) | Offloaded entries can stay wrong for 30 s instead of 15 s |
| Membership reports | Should go to router ports only (RFC 4541 section 2.1.1) | Done for IGMPv1, IGMPv2 and MLDv1 reports while a querier is known. IGMPv3 and MLDv2 reports are not restricted (`br_multicast_ipv4_rcv()`, `br_multicast_ipv6_rcv()`) | Harmless for membership, because IGMPv3 has no report suppression, but hosts see more reports |
| Bond hash and ordering | A flow must stay in order (802.3ad section 43.2.4, as cited in `bonding.rst`) | `layer3+4` can split a flow that has both fragments and whole packets | Avoid it for protocols that fragment, or avoid fragmentation |
| Ageing time 0 (documentation against code) | No standard. `if_link.h` says "entry never ages (all permanent)" | `br_fdb_update()` returns before learning, with the comment "some users want to always flood" | 0 turns the bridge into a hub. It does not make entries permanent |

## Checklist

- [ ] Every layer 2 network with redundant links runs RSTP or MSTP, or has no loops by design.
- [ ] The root bridge and its backup are chosen by priority, not by MAC address.
- [ ] Host ports are edge ports with BPDU guard.
- [ ] Trunks list their VLANs explicitly and carry no user traffic untagged.
- [ ] Every device on a tagged path accepts the extra 4 or 8 bytes.
- [ ] Bonds use LACP, both ends agree on the rate, and the hash policy matches the traffic.
- [ ] No single flow needs more than one member link.
- [ ] Each VLAN with multicast has exactly one intended querier, and IPv6 works with snooping on.
- [ ] The number of MAC addresses per switch is known and well below the table size.
- [ ] Linux bridges connected to a physical network have a deliberate STP and BPDU setting.
- [ ] Layer 2 domains are as small as the applications allow.

## Try it yourself

1. **Watch learning and flooding.** Connect three network namespaces to one bridge. Observe which frames between the first two are visible in the third, before and after the bridge has learned both addresses, and again after a short ageing time has passed.
2. **Measure classic convergence.** Build a ring of three bridges in namespaces with kernel STP, and run a steady ping across it. Take down the active link and compare the outage with the timer arithmetic in this file. Then repeat with a lower forward delay.
3. **See the hash choose.** Create a bond of two veth pairs in a mode that uses the transmit hash, and open many connections with different source ports. Compare the counters per member for `layer2` and `layer3+4`.
4. **Break a VLAN on purpose.** Give the two ends of a trunk different PVIDs and find out which hosts can now talk to each other, and which command shows it most clearly.

## Sources

**RFCs**

- RFC 2992, Analysis of an Equal-Cost Multi-Path Algorithm (Informational)
- RFC 4188, Definitions of Managed Objects for Bridges
- RFC 4318, Definitions of Managed Objects for Bridges with Rapid Spanning Tree Protocol
- RFC 4541, Considerations for IGMP and MLD Snooping Switches (Informational)
- RFC 5517, Cisco Systems' Private VLANs (Informational)
- RFC 5556, TRILL: Problem and Applicability Statement (Informational)
- RFC 6325, Routing Bridges (RBridges): Base Protocol Specification
- RFC 7130, Bidirectional Forwarding Detection (BFD) on Link Aggregation Group (LAG) Interfaces
- RFC 7348, Virtual eXtensible Local Area Network (VXLAN) (Informational)
- RFC 7424, Mechanisms for Optimizing LAG and ECMP Component Link Utilization in Networks (Informational)
- RFC 7432, BGP MPLS-Based Ethernet VPN

**IEEE standards.** The texts of IEEE 802.1Q, 802.1D, 802.1ad and 802.1AX were not read for this file. Statements about them come from the RFCs above, the kernel documentation and source, and the vendor pages below.

**Linux and tools**

- Linux v7.4 `Documentation/networking/bridge.rst`, `bonding.rst`, `switchdev.rst` and `ip-sysctl.rst`
- Linux v7.4 `net/bridge/` (`br_input.c`, `br_forward.c`, `br_fdb.c`, `br_vlan.c`, `br_stp.c`, `br_stp_bpdu.c`, `br_if.c`, `br_multicast.c`), `drivers/net/bonding/` (`bond_main.c`, `bond_3ad.c`), `include/uapi/linux/if_link.h` and `if_ether.h`
- iproute2 v7.4.0, manual pages `ip-link(8)` and `bridge(8)`
- The GitHub repository `mstpd/mstpd` at tag 0.2.0, `mstp.c`

**Other pages**

- Cisco, "Understand Rapid Spanning Tree Protocol (802.1w)", document 24062, updated 2023-02-09, read 2026-12-24
- NVIDIA, Cumulus Linux 5.19, "Multi-Chassis Link Aggregation - MLAG", read 2026-12-24
- CERT/CC, VU#855201, "L2 network security controls can be bypassed using VLAN 0 stacking and/or 802.3 headers", published 2022-09-27, read 2026-12-24

## Self-check questions

1. A switch receives a unicast frame whose destination is not in its table. What does it do, and what makes this stop?
2. Why does a loop at layer 2 do more damage than a routing loop at layer 3?
3. Where do the 30 seconds and the 50 seconds of classic STP come from?
4. Why can RSTP open a port without waiting, and what happens if the neighbour does not answer?
5. A bond of four 10 Gb/s links carries one backup connection. How fast can it go, and why does the bond not spread its packets?
6. A bridge has snooping on, and multicast stops working after a few minutes. What is missing? Why does the same fault look different on a Linux bridge?
7. What is the difference between `pvid` and `untagged` on a Linux bridge port?
8. Why does a protocol whose receiver never sends anything cause trouble in a switched network?

> [!success]- Answers
> 1. It floods the frame to all other ports in the VLAN. Flooding stops when the destination sends a frame that passes through the switch, because its address is then learned.
> 2. Ethernet frames have no hop count, so nothing removes them, and switches copy broadcast and unknown frames to several ports, so they can multiply. IP packets are limited by TTL and are not flooded.
> 3. 30 seconds is the forward delay of 15 s, once in listening and once in learning. 50 seconds adds up to 20 s of max age, needed when the failure is only noticed because BPDUs stop.
> 4. The neighbour first blocks its own non-edge designated ports and then agrees, so no loop can exist when the port opens. Without an agreement the port falls back to the timers.
> 5. At most 10 Gb/s. The bond hashes header fields, and all packets of one flow have the same hash. Spreading them would reorder the flow.
> 6. A querier. Hosts report membership when queried, so without queries the entries expire and a strict switch stops forwarding. Linux floods when it knows of no querier, so delivery continues, but without the benefit of snooping.
> 7. `pvid` acts on ingress: it names the VLAN for untagged and priority-tagged frames. `untagged` acts on egress: the tag is removed when a frame of that VLAN leaves the port.
> 8. Its address ages out of the forwarding tables, by default after 300 s, and all traffic to it is then flooded to every port in the VLAN.

**Next:** [[05 - ARP and Neighbor Discovery]]
