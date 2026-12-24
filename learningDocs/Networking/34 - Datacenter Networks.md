#networking #l2 #l3

# Datacenter Networks

> [!abstract] What you will learn
> - Why large datacenters use leaf-spine (folded Clos) fabrics, and how to work out their size and oversubscription.
> - How equal-cost multipath spreads flows over a fabric, why large flows collide, and what the alternatives cost.
> - Why BGP became a common routing protocol inside the datacenter, and how AS numbers are reused to prevent bad paths.
> - How EVPN and VXLAN put layer 2 networks on top of a routed fabric.
> - How lossless Ethernet for RDMA works, and how it fails: spreading congestion, pause storms and deadlock.
> - What incast and microbursts are, and why ordinary congestion control reacts too late to both.
> - Which datacenter transports exist, what each changed, and which internet assumptions a protocol designer may drop inside a datacenter.

## Summary

A datacenter network connects thousands of servers over short, fast links that one organisation controls. Most of the traffic is **east-west**, meaning server to server, and never leaves the building. Three facts follow, and they shape everything in this file.

1. **Capacity comes from many parallel paths, not from big boxes.** The usual topology is the **leaf-spine** fabric, a folded form of the Clos network. Every leaf switch connects to every spine switch. Adding spines adds bandwidth. The price is that something must spread the traffic, and the usual answer, hashing each flow to one path, works badly when there are few large flows.
2. **Round trips are microseconds, so queues dominate delay.** Crossing the fabric takes a few microseconds. Waiting behind one megabyte of queued data on a 100 Gbit/s port takes 80. Datacenter transport design is mostly queue management.
3. **One operator controls both ends and the middle.** A datacenter can enable features that the internet cannot: congestion marks with an agreed threshold, priority queues, link-level pause, even telemetry in every packet. This makes new protocols possible. It also makes them unsafe to let out.

| Question | Usual answer in a large fabric | Main cost |
|---|---|---|
| Topology | Folded Clos (leaf-spine), 3 or 5 stages | Many cables, needs multipath |
| Routing | IP to the leaf, often eBGP only | Prefixes cannot be summarised freely |
| Load balancing | Hash per flow (ECMP) | Collisions between large flows |
| Layer 2 for tenants | VXLAN tunnels with EVPN as control plane | 50 bytes per packet, more state in leaves |
| Congestion signal | ECN marks at a low threshold | Must be kept apart from ordinary TCP |
| Loss for RDMA | Prevented by priority flow control | Congestion spreads backwards, deadlock is possible |

Queues and marking in general are in [[18 - Queues, Scheduling and QoS]], congestion control theory in [[22 - Congestion Control]], tunnels in [[14 - Tunnels and Overlays]], and container networking in [[35 - Container and Cloud Networking]].

The transports designed for these fabrics, beyond DCTCP, have their own file: [[46 - Datacenter Transports]].

## The fabric: leaf-spine and Clos

### Why the old tree ran out

The traditional design was a tree with three layers: access switches at the bottom, aggregation switches above them, and a pair of large core switches at the top. Each higher layer needed more ports and more capacity. RFC 7938 section 3.1 gives the problem: beyond some size, no device exists with enough ports for the top tier, and growth means replacing the biggest boxes.

Tree designs also often ran at layer 2, with spanning tree blocking the redundant links to avoid loops ([[04 - Switching, VLANs and Loop Prevention]]). Paid-for links sat idle, and one fault could affect the whole broadcast domain.

### The Clos idea

Charles Clos described multi-stage telephone switching networks in 1953. The insight is that a large non-blocking switch can be built from many small ones. Datacenters use a **folded** Clos: the input and output stages are the same physical switches.

```mermaid
flowchart TB
  S1["Spine 1"]
  S2["Spine 2"]
  S3["Spine 3"]
  S4["Spine 4"]
  L1["Leaf 1"]
  L2["Leaf 2"]
  L3["Leaf 3"]
  H1["Servers, rack 1"]
  H2["Servers, rack 2"]
  H3["Servers, rack 3"]
  S1 --- L1
  S1 --- L2
  S1 --- L3
  S2 --- L1
  S2 --- L2
  S2 --- L3
  S3 --- L1
  S3 --- L2
  S3 --- L3
  S4 --- L1
  S4 --- L2
  S4 --- L3
  L1 --- H1
  L2 --- H2
  L3 --- H3
```

This is a **3-stage** Clos, because a packet crosses three switches: leaf, spine, leaf. The leaf is usually the **top-of-rack** switch (ToR), the one the servers in a rack plug into. Properties that matter to a protocol:

- Any two servers in different racks are the same number of hops apart. Delay without queueing is nearly uniform.
- There are as many equal paths between two leaves as there are spines.
- **Going up there is a choice; coming down there is none.** A spine has exactly one path to each leaf (RFC 7938 section 3.2.2). All path selection happens on the way up.
- Losing one of 16 spines removes 1/16 of the capacity, not half.

A 3-stage fabric is limited by the port count of a spine. To grow further, add a stage. A **5-stage** Clos groups leaves and middle-tier switches into clusters (often called pods) and connects the clusters with another tier. RFC 7938 names the tiers from the top: Tier 1 is the spine, Tier 2 the middle, Tier 3 the ToR. It notes that more than 5 stages is very uncommon.

### How big can it get

If every switch has *k* ports of equal speed and nothing is oversubscribed, each leaf uses k/2 ports down and k/2 up:

| Ports per switch (k) | Servers, 3 stages: k²/2 | Servers, 5 stages: k³/4 |
|---|---|---|
| 32 | 512 | 8,192 |
| 64 | 2,048 | 65,536 |
| 128 | 8,192 | 524,288 |

Real designs differ, because server ports are usually slower than fabric ports and most operators accept some oversubscription. The shape of the growth is the lesson: one more tier multiplies the size by k/2, and adds two hops, more cables and more places to queue.

### Oversubscription

**Oversubscription** is the ratio of capacity towards the servers to capacity towards the fabric. For a leaf with N downlinks and M uplinks of equal speed, RFC 7938 section 3.2.2 gives N/M. The fabric is non-blocking when M is at least N.

A leaf with 48 server ports of 25 Gbit/s and 6 uplinks of 100 Gbit/s has 1200 Gbit/s down and 600 up, so it is 2:1 oversubscribed. If all 48 servers send to other racks at once, each gets 12.5 Gbit/s.

RFC 7938 section 3.2.3 says oversubscription is normally introduced at one layer only, the ToR. The reason is about software, not hardware: applications then deal with two bandwidth pools, inside the rack and outside it, instead of one per tier.

> [!info] "Non-blocking" is a statement about totals
> A non-blocking fabric has enough capacity for any pattern that does not overload a server port, *if the traffic is spread perfectly*. Hashing does not spread perfectly, and nothing in the fabric helps when many servers send to one. Google's 2015 paper "Jupiter Rising" reported high congestion drops as utilisation approached 25%, and listed bursts, small switch buffers, intentional oversubscription and imperfect hashing among the causes.

### What a failure does

Losing a whole spine is the simple case: every leaf removes one next hop. Losing one leaf-to-spine link is less obvious. The spine has no other way to reach that leaf, so it withdraws the leaf's prefixes, and *all other leaves* must stop using that spine for that one destination. The fabric is now asymmetric.

Parallel links between the same two switches add a trap. If one of two fails, the route stays up on the other, but that path now has half the capacity while still receiving a full share of the flows. RFC 7938 section 3.2.4 describes this and suggests making parallel links fail together.

## Spreading traffic: ECMP at scale

### Per-flow hashing

**ECMP** (equal-cost multipath) means that a switch with several equally good next hops uses all of them. To keep the packets of one flow in order, the switch hashes header fields, normally the 5-tuple, and sends every packet of the flow the same way. [[10 - IP Forwarding and Route Lookup]] covers hash functions, polarisation and what happens when a next hop disappears.

The method has great strengths: no state per flow, no coordination, and order is preserved. It balances the *number of flows*, not the bytes. When flows are many and small, that is good enough. When flows are few and large, two of them often land on the same link while another link is idle.

### How bad are collisions

The table shows equal-size flows hashed at random onto 16 links. "Busiest link" is the average load on the most loaded link, compared with a perfect spread.

| Flows | Flows per link if perfect | Average on the busiest link | Busiest compared with perfect |
|---|---|---|---|
| 16 | 1 | 3.1 | 3.1 times |
| 160 | 10 | 16.0 | 1.6 times |
| 1,600 | 100 | 118 | 1.18 times |
| 16,000 | 1,000 | 1,057 | 1.06 times |

With 16 full-rate flows on 16 links, about 5.7 links are idle on average while three flows share the busiest one. Those three flows run at a third of their speed for their whole life, because the hash never changes. This holds in a "non-blocking" fabric. The method behind the numbers is in the worked examples.

The Hedera paper (Al-Fares and others, NSDI 2010) simulated 27,000 hosts exchanging data over a 3-stage fat tree. When each host sent to one destination at a time, collisions cost 60.8% of the bisection bandwidth on average. With 1,000 flows per host at once, the loss was 2.5%.

Machine-learning training is the modern hard case. Meta's SIGCOMM 2024 paper on RoCE for training reports low entropy as a central problem: for several common collective operations, a GPU had an average of only 4 queue pairs (RDMA connections) in use. Low **entropy** means that there are few distinct header values for the hash to work with.

### Alternatives and their price

| Method | Who decides | Unit moved | Cost |
|---|---|---|---|
| ECMP | Each switch, by hash | Flow | Collisions between large flows |
| More flows per transfer | Sender opens several connections | Flow | More state in the endpoint, still random |
| Flowlet switching | Switch, at a pause within a flow | Burst of packets | Needs state in the switch, and pauses in the traffic |
| Host-driven repathing | Sender changes a hashed field when it sees congestion | Flow, now and then | Some reordering, a random new path |
| Central traffic engineering | A controller that knows the demand | Flow | Needs demand in advance or fast measurement, reacts slowly to failures |
| Packet spraying | Sender or switch, for each packet | Packet | The receiver must accept packets in any order |

Some of these in practice:

- **More flows.** Meta split messages over several queue pairs and made its switches also hash the RoCE destination queue pair. It reports up to 40% improvement for one collective compared with plain ECMP.
- **Flowlets.** If a flow pauses for longer than the difference in delay between paths, the next burst can take another path without overtaking the previous one. CONGA (SIGCOMM 2014) combined flowlets with congestion feedback between leaves.
- **Host-driven repathing.** Linux implements PLB (Protective Load Balancing) in its DCTCP module; it is off by default. After several congested round trips it changes the socket's transmit hash, which changes the IPv6 flow label, which may change the path. The kernel documentation says it has no effect for IPv4 headers.
- **Spraying.** The AWS transport SRD (Scalable Reliable Datagram) spreads the packets of one transfer over many paths. An AWS article of 2021 says 64 at a time.

```properties
net.ipv4.tcp_plb_enabled = 1
net.ipv4.tcp_plb_rehash_rounds = 12
net.ipv4.tcp_plb_idle_rehash_rounds = 3
```

The last two values are the defaults. Rehashing when nothing is in flight (after 3 congested rounds) cannot reorder packets, so it is allowed much earlier than a forced rehash (after 12).

The key point for a designer: **the need for in-order delivery is what ties a flow to one path.** A transport that accepts packets in any order can use the whole fabric.

## Routed fabrics with BGP

### Why route to the leaf

Large fabrics now commonly run IP routing on every fabric link. Each rack has its own subnet, and layer 2 ends at the ToR. This removes spanning tree, uses all links, and confines broadcast and flooding faults to one rack (RFC 7938 sections 2.3 and 4.3). The cost is that an address belongs to a rack. A virtual machine that must keep its address when it moves needs an overlay, which is covered below.

### Why BGP

BGP was designed for routing between organisations, as [[12 - BGP and How the Internet Is Wired]] explains. RFC 7938 (Informational, 2016) argues for using external BGP as the *only* routing protocol in a large datacenter:

- It has a simpler state machine than link-state protocols, and it relies on TCP for reliable delivery instead of building its own (section 5.1).
- Each router announces only its best path. In a Clos with many equal paths, most failures are absorbed locally, while a link-state protocol floods every change through the whole area (sections 5.1 and 7.4).
- Policy is applied per hop, so traffic can be steered at any tier.

Link-state protocols also work and are widely used; see [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]].

### AS numbers as loop prevention

RFC 7938 section 5.2.1 gives a numbering scheme with private AS numbers:

| Tier | AS number |
|---|---|
| Tier 1 (spine) | One shared by all |
| Tier 2 (middle) | One shared by all devices in the same cluster |
| Tier 3 (ToR) | One per device |

A BGP router rejects a route whose AS path already contains its own number. In this scheme, a route that goes up to the spine, down to a cluster and up again reaches a spine that sees its own number and drops it. The basic loop check now also enforces "up, then down, never up again", without any filter. This is called **valley-free** routing. It also limits path hunting, in which BGP tries ever longer stale paths after a withdrawal.

Two adjustments are needed:

- **Multipath across AS numbers.** The same prefix may arrive from different neighbouring ASes with paths of equal length. Implementations need a setting, often called "multipath relax", to treat these as equal (section 6.2). In FRRouting it is `bgp bestpath as-path multipath-relax`.
- **Reused ToR numbers.** The original 2-byte private range has 1,023 numbers. If ToR numbers repeat in each cluster, a ToR must accept paths containing its own number ("allowas-in"). RFC 7938 notes that this widely available feature is not standardised. Four-byte AS numbers avoid the issue.

A spine configuration for FRRouting could look like this. It is a sketch, with policy and timers left out:

```text
router bgp 64500
 bgp bestpath as-path multipath-relax
 neighbor 192.0.2.1 remote-as external
 neighbor 192.0.2.3 remote-as external
 address-family ipv4 unicast
  maximum-paths 64
 exit-address-family
```

### Do not summarise

On the internet, summarising prefixes is good practice. In a plain Clos it creates black holes. Suppose a spine announces one summary covering all racks. When its only link to leaf 7 fails, the summary stays up, traffic for rack 7 still arrives, and the spine has no way to deliver it. RFC 7938 section 5.2.3 therefore requires server subnets to be announced without summarisation inside the fabric.

RIFT (Routing in Fat Trees, RFC 9692, 2025) solves this differently. It sends link-state information upwards and mostly just a default route downwards, so leaves hold little state. When a failure makes the default route wrong, it announces the affected prefixes separately, which it calls **disaggregation**. RFC 9815 (2025) goes another way and defines a link-state shortest-path calculation carried in BGP.

### Convergence

Most fabric links are point-to-point, so a failed link is usually noticed as loss of signal within milliseconds, and BGP can drop the session at once instead of waiting for the hold timer (section 7.1). For faults that keep the link up but stop forwarding, BFD is the usual addition.

Two details from RFC 7938 are worth knowing. First, all prefixes behind one ECMP group can share a single next-hop object in the forwarding table, so a spine failure needs one update instead of thousands (section 7.4). Second, a Tier 2 switch that has lost a specific route can bounce packets back up along its default route, creating a short loop. A static discard route covering the local server range prevents that (section 7.5).

## Overlays: EVPN and VXLAN

### The problem

Tenants and virtual machines often want one layer 2 network across racks, or address ranges that overlap with those of other tenants. The routed fabric offers neither. An **overlay** provides both by wrapping tenant frames in packets between switches or hosts. The fabric below, the **underlay**, sees only ordinary IP packets.

VXLAN is the common wrapper. It carries an Ethernet frame inside UDP, with a 24-bit network identifier, the **VNI**. The device that wraps and unwraps is the **VTEP** (VXLAN tunnel endpoint); EVPN documents say **NVE** (network virtualization edge). The format and the 50-byte cost are in [[14 - Tunnels and Overlays]].

The original VXLAN document (RFC 7348) learns which MAC address sits behind which VTEP by flooding and watching, as a switch does. This needs multicast in the underlay and floods often.

### EVPN in outline

**EVPN** (Ethernet VPN, RFC 7432, applied to VXLAN by RFC 8365) replaces that learning with BGP announcements. A leaf that sees a local host announces: "this MAC address, with this IP address, in this VNI, is behind me". It uses address family 25 and subsequent address family 70.

| Route type | Name | Purpose |
|---|---|---|
| 1 | Ethernet Auto-Discovery | Fast withdrawal and load sharing for hosts attached to several leaves |
| 2 | MAC/IP Advertisement | Where a MAC address, and optionally its IP address, lives |
| 3 | Inclusive Multicast Ethernet Tag | Which leaves want flooded traffic for a network |
| 4 | Ethernet Segment | Which leaves share a multihomed host, and who forwards floods to it |
| 5 | IP Prefix (RFC 9136) | A route to a whole subnet, without MAC addresses |

What this gives:

- **Less flooding.** The leaf knows remote MAC addresses in advance. It can also answer ARP requests itself when it knows the binding; RFC 7432 section 10 says it SHOULD.
- **Mobility.** When a host moves, the new leaf announces it with a higher sequence number, and the old leaf withdraws (RFC 7432 section 15).
- **Active-active attachment.** A server can connect to two leaves without a vendor-specific protocol between them.

> [!example] Following one MAC address
> A virtual machine boots behind leaf 1 and sends its first frame. Leaf 1 learns the MAC locally and sends a type 2 route to its BGP peers. Leaf 2, which has the same VNI, installs "this MAC is behind 192.0.2.11". When a host behind leaf 2 sends to that MAC, leaf 2 wraps the frame in VXLAN addressed to 192.0.2.11. The spines route it as ordinary UDP and never see the tenant's addresses.

### Routing between tenant subnets

When two hosts are in different subnets of one tenant, a leaf must also route. RFC 9135 describes two ways:

- **Asymmetric**: the ingress leaf routes *and* finds the final MAC address; the egress leaf only switches. Every leaf then needs every subnet, and ARP entries for all remote hosts.
- **Symmetric**: the ingress leaf routes into a per-tenant tunnel, and the egress leaf routes again. Each leaf keeps ARP entries only for its local hosts.

The trade is one extra lookup against much less state.

### What an overlay does to the fabric

- The outer header hides the inner flow. If the outer UDP source port did not change, all traffic between two leaves would follow one path. RFC 7348 section 5 recommends deriving it from a hash of the inner headers.
- The fabric's MTU must allow for the wrapper, so fabrics commonly run jumbo frames.
- Congestion marks set on the outer header must be copied inwards when the packet is unwrapped. See [[14 - Tunnels and Overlays]].

## Incast and microbursts

### Incast

**Incast** is many senders transmitting to one receiver at the same time. It is a natural result of how distributed programs work. A server asks 40 others for a piece of the answer, and all 40 reply together. Storage reads, search queries and data shuffles all do it.

The replies meet at one place: the output port of the receiver's leaf switch. The fabric can be perfectly balanced and this port still overflows, because the last link has only one path.

```mermaid
flowchart LR
  W1["Worker 1"] --> F["Fabric with spare capacity"]
  W2["Worker 2"] --> F
  W3["Worker 3 to 40"] --> F
  F --> Q["Queue at one leaf port"]
  Q --> A["Aggregator"]
```

Why ordinary TCP suffers badly:

1. Each sender transmits its initial window before any feedback exists. The burst is over before a congestion signal can come back.
2. The replies are short. When the last packets of a reply are dropped, no later packets follow to trigger fast retransmit. If nothing else rescues the flow, the sender waits for the retransmission timer. See [[21 - TCP Reliability and Flow Control]].
3. That timer has a floor chosen for the internet. RFC 6298 says 1 second. Linux uses 200 ms by default. The fabric's round trip is a thousand times shorter.
4. The program waits for *all* replies, so one timeout delays the whole request.

Vasudevan and others (SIGCOMM 2009) measured throughput falling by up to 90%, and fixed much of it with retransmission timers of microsecond resolution. The DCTCP paper (2010) shows a real event from a production cluster: all replies but one returned within about 13 ms, and the last one came after a 300 ms timeout.

Remedies, roughly in order of how directly they treat the cause:

| Remedy | Mechanism | Limit |
|---|---|---|
| Spread the requests | The application adds small random delays or limits the number of workers | Raises the typical delay to improve the worst case |
| Smaller replies | Less data arrives at once | Application change |
| Receiver-driven transport | The receiver tells each sender when to send | The first round trip is still uncontrolled |
| Early marking (ECN, DCTCP) | Keeps the queue short, leaving room for the burst | Cannot stop the first burst, but tames the ones that follow |
| Lower minimum timeout | Shortens the pause after a loss | Treats the symptom; too low causes needless retransmissions |
| Larger or shared switch buffers | Absorb the burst | Cost, and more queueing delay for everyone |

There is a hard limit as well. If the bandwidth-delay product of the path is 166 full-size packets and 400 senders each keep one packet in flight, a queue exists permanently. No window-based algorithm with a minimum of one packet can remove it. It needs pacing below one packet per round trip, or a receiver that schedules senders.

### Microbursts

A **microburst** is a very short overload of a port, too short for normal monitoring to see. Zhang and others (IMC 2017) sampled racks at Facebook every few tens of microseconds. More than 70% of bursts lasted at most tens of microseconds.

The consequence is a familiar puzzle: a link graph shows 5% utilisation, and the same port drops packets. Both are true. A port that runs at full rate for 50 µs in every 10 ms averages 0.5%.

> [!tip] Rule of thumb: believe drop counters, not utilisation graphs
> An average over 30 seconds cannot show an event of 30 microseconds. Use counters that record the event itself: drops, ECN marks, pause frames and the peak queue depth, if the switch offers it. To test your monitoring, create a known short burst in a lab and check whether any graph shows it.

## Lossless Ethernet for RDMA

### Why anyone wants it

RDMA (remote direct memory access) lets a network card read and write another machine's memory without involving its CPU. RoCEv2 carries it over UDP; [[17 - Kernel Bypass and Programmable Data Planes]] describes the packets. The transport runs in the network card, and early cards had very simple loss recovery: after one lost packet they resent everything from that point (**go-back-N**), or even the whole message. RDMA had grown up on InfiniBand, whose links do not drop packets for lack of buffer. So the Ethernet was made to do the same.

### Priority flow control

**PFC** (priority flow control) is a per-hop stop signal. When an input queue on a switch passes a threshold, the switch sends a pause frame to the neighbour on that link. The frame names one or more of 8 priorities, and the neighbour stops sending those. Other priorities continue. The frame format is in [[03 - Ethernet Frames and MAC Addressing]].

After the switch decides to pause, data keeps arriving: whatever is on the cable, plus frames already started. The switch must reserve **headroom** for it, for every port and every lossless priority. Headroom grows with link speed and cable length. Microsoft's 2016 paper reports that with cables up to 300 m and switches with 9 or 12 MB of buffer, it could afford only two lossless classes out of eight.

PFC originally identified the priority by the VLAN tag. That does not work across a routed fabric, so the same paper introduced selecting it by DSCP, the class field in the IP header.

### How it goes wrong

**Congestion spreads backwards.** Pause stops a whole priority on a link, not the guilty flow. The paused switch fills up in turn and pauses *its* neighbours.

```mermaid
flowchart RL
  R["Slow receiver"] -->|"pause"| T4["Leaf 4"]
  T4 -->|"pause"| S["Spines"]
  S -->|"pause"| T1["Leaf 1"]
  T1 -->|"pause"| A["Sender to the slow receiver"]
  T1 -->|"pause"| V["Victim: sends elsewhere"]
```

The victim's traffic goes to an idle destination, yet it stops because it shares a priority and a link with the guilty flow. This is head-of-line blocking at the scale of a network. In the tests of the DCQCN paper (SIGCOMM 2015), a victim flow that could expect 20 Gbit/s got 10. When two more senders joined the incast elsewhere, it fell to 4.5, although their paths shared no link with it.

**Unfairness.** Pause acts per port. A flow alone on its input port gets as much as several flows together on another.

**Pause storms.** A single faulty network card can send pause frames without end. Microsoft saw this in production: the pauses moved from the ToR to the leaves, the spines and then other racks, and one broken server made many others unavailable. The remedy is a **watchdog** in cards and switches that stops honouring or sending pause after a set time.

**Deadlock.** If switches pause each other in a circle, no one can ever send. A Clos with up-then-down routing should have no such circle. The same paper describes how one appeared anyway. A server had died. The switch still had its ARP entry (4-hour timeout) but its MAC table entry had expired (5 minutes). The switch did what Ethernet switches do and flooded the packets to all ports, including upwards. That broke the up-down rule and closed the circle. Restarting all servers did not clear the deadlock. The fix was to drop lossless packets, instead of flooding them, when the MAC entry is missing.

> [!danger] Lossless is a property of the whole network
> PFC moves the damage of congestion from the flow that caused it to everyone upstream. One wrong setting, one broken card or one flooded packet can affect the entire fabric. If you run it, keep the number of lossless classes minimal, enable a pause watchdog everywhere, monitor pause duration, and use end-to-end congestion control so that PFC rarely triggers.

### Congestion control for RoCE

PFC is meant as the last resort. An end-to-end scheme should slow the senders first. **DCQCN** (2015) is the widely used one:

1. A switch marks packets with ECN when its queue grows.
2. The receiving card turns marks into a **CNP** (congestion notification packet) to the sender, at most one every 50 µs per flow in the published deployment.
3. The sending card lowers the rate of that flow, and later raises it in steps.

For this to work, the ECN threshold must be reached *before* the PFC threshold. That is awkward, because marking looks at output queues and PFC at input queues.

Tuning is the weak point. Meta (2024) reports that strict ECN thresholds reduced PFC but also reduced throughput. It eventually ran its 400 Gbit/s training fabrics *without* DCQCN, using PFC, deep-buffered spine switches and a receiver-driven limit in the communication library. The authors say this depends on their workload and may not apply elsewhere.

### Is lossless necessary?

The IRN paper (SIGCOMM 2018) asked this directly. It simulated a network card with two changes: selective retransmission instead of go-back-N, and a cap on data in flight of one bandwidth-delay product. It performed better than current RoCE cards and did not need PFC, at an estimated 3 to 10% more card resources.

The Ultra Ethernet specification (from an industry consortium; version 1.0.1 of 2025 was read for this file, and 1.0.2 and 1.0.3 followed in 2026, see [[46 - Datacenter Transports]]) follows that direction. Its transport is designed for best-effort networks, with loss recovery and out-of-order arrival built in, and it can also run on lossless ones. The document says many large lossless fabrics are hard to operate without triggering head-of-line blocking. It also defines optional link features: retransmission on the link itself, and credit-based flow control as an alternative to PFC.

## Datacenter transports

### DCTCP: use the amount of congestion

Ordinary TCP with ECN halves its window on any mark. If a switch marks early to keep queues short, halving wastes capacity. **DCTCP** (Data Center TCP, RFC 8257, Informational) reacts in proportion to the *fraction* of data that was marked:

```text
M     = bytes marked / bytes acknowledged     (over about one round trip)
alpha = alpha x (1 - g) + g x M               (g is often 1/16)
cwnd  = cwnd x (1 - alpha / 2)
```

If everything was marked, alpha tends to 1 and the window halves, as in TCP. If 10% was marked over many round trips, it shrinks by 5%.

The switch side is a simple threshold K on the queue. RFC 8257 section 3.1 quotes the guideline K > (RTT × C) / 7, where C is the link rate. The receiver must report exactly which data was marked, so DCTCP changes the meaning of the TCP ECE flag. It does not negotiate this change.

> [!warning] DCTCP must stay inside
> RFC 8257 section 1 says DCTCP MUST NOT be deployed over the public internet without additional measures. It takes capacity from ordinary TCP on the same queue (section 5), and it does not check that the peer also speaks DCTCP (section 6). In Linux, select it per destination with a route attribute (`ip route ... congctl dctcp`) rather than as the global default. If the peer does not negotiate ECN at all, Linux falls back to Reno.

L4S brings the same idea to the internet with a separate queue and its own ECN code point. See [[22 - Congestion Control]].

### Other designs

| Transport | Signal or control | Key decision | Status |
|---|---|---|---|
| DCTCP (2010) | Fraction of ECN marks | Keep TCP, change the reaction | In Linux, Windows and FreeBSD |
| DCQCN (2015) | ECN, turned into notifications | Rate control in the network card | Used with RoCE |
| TIMELY (2015) | Change in measured round-trip time | No switch support needed, but accurate timestamps | Published by Google |
| HPCC (2019) | Queue and rate data that each switch writes into the packet | Precise feedback for up to 42 bytes per packet over 5 hops | Published by Alibaba |
| Homa (2018) | Grants from the receiver, priority queues | Messages, not streams; short messages first | Research, not in the Linux v7.4 tree |
| SRD (AWS) | Not fully published | Many paths, no ordering in the transport | Used by EFA and ENA Express |
| Ultra Ethernet Transport (2025) | Sender-based (ECN and delay), optional receiver credit | Spraying, trimming, several ordering modes | Consortium specification |

**Homa** is the most radical. John Ousterhout's position paper "It's Time to Replace TCP in the Datacenter" lists five properties of TCP that he considers wrong there: byte streams, connections, fair bandwidth sharing, sender-driven congestion control, and in-order packet delivery. Homa sends the first round trip's worth of a message without permission. The receiver then grants the rest, preferring the message with the least left to send. It allows several senders at once, because some of them will not respond.

**Trimming** in Ultra Ethernet is an elegant middle way between dropping and pausing. A switch that has no room cuts off the payload, changes the DSCP and forwards the header. The receiver learns at once which packet was lost and can ask for it. No timer is involved.

**ENA Express** shows the ordering decision from the other side. It carries ordinary TCP and UDP over SRD between EC2 instances. According to the AWS documentation (read 2026-12-24), it raises the limit for a single flow from 5 to 25 Gbit/s, reorders packets on the receiving end, and needs a lower MTU to make room for its headers.

## What makes the datacenter different

| Property | Datacenter | Public internet | What it means for a protocol |
|---|---|---|---|
| Round trip | Microseconds; under 250 µs between racks in the 2010 DCTCP paper | Milliseconds to hundreds | Timers with millisecond floors are useless; the processing cost in hosts counts |
| Control | One operator owns hosts and switches | Thousands of independent networks | You can require ECN, priorities or new headers |
| Paths | Many, equal in length | Usually one visible, may change | Use several at once if you can accept reordering |
| Loss | Mostly from queue overflow; also bad links | Also radio, policers and middleboxes | Loss is a late signal; use earlier ones |
| Bottleneck | Often the last port before the receiver | Often the access link | The receiver knows best who should send |
| Buffers | Small compared with link speed | Often oversized | Bursts must be small or paced |
| Traffic | Synchronised by the application | Mostly independent users | Averages mislead; design for simultaneous arrival |
| MTU | Known, often jumbo | 1500 or less, and uncertain | Configure instead of probing, but verify |
| Middleboxes | Few and known | Many and unknown | New headers can work, but check hashing and offloads |
| Fairness | Set by the operator's policy | A shared obligation | You may favour short messages over equal shares |

Two properties do **not** change. Failures still happen, and at this scale some component is always broken. And trust is not automatic: a datacenter with many tenants needs authentication and encryption as much as the internet does ([[25 - Cryptography for Protocol Designers]]).

## Worked examples

> [!info] These examples are illustrative
> The addresses are documentation addresses. The arithmetic uses payload bytes and ignores header overhead where noted. The hash table was produced by a small offline simulation. No traffic was sent or captured.

### 1. A packet crosses an EVPN-VXLAN fabric

Host A (203.0.113.4, behind leaf 1) sends a TCP segment to host B (203.0.113.5, behind leaf 2). Both are in VNI 10100. Leaf 1 is VTEP 192.0.2.10 and leaf 2 is VTEP 192.0.2.11.

| Step | Device | What it does | What changes |
|---|---|---|---|
| 1 | Host A | Sends an Ethernet frame to B's MAC address | Nothing |
| 2 | Leaf 1 | Looks up B's MAC in the table for VNI 10100 and finds VTEP 192.0.2.11, learned from a type 2 route | Adds VXLAN, UDP and IP headers. The UDP source port is a hash of the inner headers |
| 3 | Leaf 1 | Routes the outer packet; four spines are equal, the hash picks spine 3 | Adds an outer Ethernet header towards spine 3 |
| 4 | Spine 3 | Longest prefix match on 192.0.2.11, one next hop | New outer Ethernet header, outer TTL minus 1 |
| 5 | Leaf 2 | Sees its own address and the VXLAN port, reads the VNI | Removes the outer headers |
| 6 | Leaf 2 | Looks up B's MAC in VNI 10100, sends to a local port | Nothing: the inner TTL is unchanged |

The inner frame arrives as it left. For the hosts the fabric is one Ethernet switch.

### 2. The route that made step 2 possible

This is the type 2 route in which leaf 2 announces host B, as it appears inside a BGP UPDATE. It was built by hand from RFC 7432 section 7.2, with the VNI placed as RFC 8365 section 5.1.3 describes.

```text
0000  02 25 00 01 c0 00 02 0b 27 74 00 00 00 00 00 00
0010  00 00 00 00 00 00 00 00 30 00 00 5e 00 53 05 20
0020  cb 00 71 05 00 27 74
```

| Offset | Bytes | Field | Value |
|---|---|---|---|
| 0x00 | `02` | Route type | 2, MAC/IP Advertisement |
| 0x01 | `25` | Length | 37 bytes follow |
| 0x02 | `00 01 c0 00 02 0b 27 74` | Route distinguisher | Type 1: 192.0.2.11, number 10100 |
| 0x0a | ten bytes of `00` | Ethernet segment identifier | 0: attached to one leaf only |
| 0x14 | `00 00 00 00` | Ethernet tag | 0: one VNI per MAC table |
| 0x18 | `30` | MAC address length | 48 **bits** |
| 0x19 | `00 00 5e 00 53 05` | MAC address | 00:00:5e:00:53:05 |
| 0x1f | `20` | IP address length | 32 **bits** |
| 0x20 | `cb 00 71 05` | IP address | 203.0.113.5 |
| 0x24 | `00 27 74` | MPLS Label1, used as VNI | 10100 |

```text
8 + 10 + 4 + 1 + 6 + 1 + 4 + 3 = 37 = 0x25
```

The VTEP address 192.0.2.11 is *not* taken from the route distinguisher, which only keeps routes unique. It comes from the BGP next hop. Note also that the outer length counts bytes and the inner lengths count bits, a mix that invites parser errors.

### 3. How the collision table was made

Each of F equal flows picks one of 16 links at random. This was repeated many times (100,000 for 16 and 160 flows, fewer for the larger cases), and the load of the busiest link averaged. The number of idle links with 16 flows can be checked by hand:

```text
chance that one link gets none of 16 flows = (15/16)^16 = 0.356
expected idle links                        = 16 x 0.356 = 5.7
chance that 16 flows use 16 different links = 16!/16^16 = about 1 in 900,000
```

### 4. Where the time goes

One 1500-byte packet crosses a 5-stage fabric at 100 Gbit/s: 6 links, 5 switches, 404 m of cable. Switch processing is assumed to be 500 ns each, and every switch is assumed to receive the whole frame before sending it.

```text
serialization  1538 bytes x 8 / 100 Gbit/s = 123 ns, x 6 links   =   738 ns
propagation    404 m x 5 ns                                      = 2,020 ns
switches       5 x 500 ns                                        = 2,500 ns
total without queueing                                           = about 5.3 us

one queue of 1 MB at 100 Gbit/s = 8,000,000 bits / 100 Gbit/s    =   80 us
```

One moderately full queue costs 15 times as much as the whole trip. This is why datacenter transports care about queue length first.

### 5. Incast in numbers

An aggregator with a 100 Gbit/s port asks 200 workers for 64 KiB each. Each worker starts with an initial window of 10 segments of 1,460 bytes. The switch can give this port 1 MB of buffer.

```text
first burst            200 x 14,600 bytes           = 2,920,000 bytes
time to send a window  14,600 x 8 / 100 Gbit/s      = 1.17 us (all workers together)
drained meanwhile      14,600 bytes
fits in the buffer     1,000,000 bytes
dropped                about 1,905,400 bytes        = about 1,305 segments
```

About two thirds of the first burst is lost before a single acknowledgement can return. Compare the ideal with one timeout:

```text
ideal time for all data   200 x 65,536 x 8 / 100 Gbit/s = 1.05 ms
one retransmission timeout at the Linux default floor   = 200 ms
```

With 40 workers the first burst is 584,000 bytes and fits. Incast has a cliff, not a slope.

### 6. DCTCP reacts to a mark

The window is 100 packets and alpha is 0.25. In the last round trip 20 of 100 packets were marked, and g is 1/16.

```text
M        = 20 / 100 = 0.2
alpha    = 0.25 x 15/16 + 0.2 x 1/16 = 0.2469
new cwnd = 100 x (1 - 0.2469 / 2)    = 87.7 packets
```

Classic TCP would have gone to 50. Linux does this in integers, scaling alpha by 1,024 (`net/ipv4/tcp_dctcp.c`): 256 - 16 + 12 = 252, and the cut is (100 × 252) >> 11 = 12, giving 88.

The marking threshold for a 100 Gbit/s port with a 20 µs round trip:

```text
bandwidth-delay product = 100 Gbit/s x 20 us / 8 = 250,000 bytes
K > 250,000 / 7                                  = about 35,700 bytes
```

### 7. Headroom for PFC

This is a lower bound for one port and one lossless priority at 100 Gbit/s with 100 m of cable and 9,216-byte frames.

```text
data on the cable, both ways   2 x 100 m x 5 ns = 1,000 ns  = 12,500 bytes
frame that delays our pause    one maximum frame            =  9,216 bytes
the pause frame itself         64 + 20 bytes on the wire    =     84 bytes
frame the neighbour has begun  one maximum frame            =  9,216 bytes
total, before reaction time                                 = 31,016 bytes
```

Add 12.5 bytes for every nanosecond the neighbour needs to react. For 64 ports and 2 lossless priorities this is already 128 × 31,016 = about 4 MB of buffer that normally sits empty. Double the link speed and the cable part doubles.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Decide early whether you need packet order.** Give each packet enough information to be placed on its own | Reassembly state at the receiver, in exchange for using every path and avoiding hash collisions | Hedera's 60.8% loss with single flows; SRD and Ultra Ethernet both drop the ordering requirement in the transport |
| **Expose entropy in a field that existing switches hash**, such as the UDP source port or the IPv6 flow label, and let the sender change it | Gives up a stable 5-tuple, which some tools and firewalls expect | RFC 7348 section 5; Linux PLB; Meta had to program its switches to hash an RDMA field |
| **Signal how much congestion, not just whether** | More precise feedback needs more bits, or a changed meaning of old bits | DCTCP's fraction (RFC 8257 section 3.3); HPCC spends up to 42 bytes per packet |
| **Let the receiver schedule when the last hop is the bottleneck** | One extra round trip for scheduled data, or a first burst without control | Homa's grants; optional receiver credit in Ultra Ethernet; Meta's receiver-driven limit |
| **Design the first round trip deliberately.** It is outside any control loop, and many datacenter messages fit in it | Sending little adds delay; sending much causes incast | Worked example 5; the DCTCP paper says that when one packet per flow already overflows the buffer, only a scheme that schedules traffic can help |
| **Recover from loss well instead of demanding a lossless network** | More logic in the endpoint, in exchange for a simple network with contained failures | PFC storms and deadlock (Microsoft 2016); IRN's estimate of 3 to 10% more card resources |
| **If you use backpressure, define its scope and its end.** Say which traffic stops, for how long, and what happens if the release never comes | Finer scope needs more state and buffers | A victim flow falling from 20 to 4.5 Gbit/s; pause watchdogs added after incidents |
| **Take timer floors from the measured path, not from a constant** | Low floors need precise clocks and protection against needless retransmission | RFC 6298's 1 second against microsecond round trips; the 2009 incast paper |
| **Negotiate anything that changes the meaning of a field** | A few bits and a rule for fallback | DCTCP redefines ECE without negotiation, so RFC 8257 section 4.1 must rely on configuration or guesses |
| **Reuse a mechanism you already have to enforce structure** | Elegant, but hidden: a later "harmless" change can remove the protection | One AS number per tier gives valley-free paths (RFC 7938 section 5.2.1) |
| **Write down the boundary of your protocol.** State what it assumes and how it behaves outside | Limits use, but prevents harm | RFC 8257 section 1 forbids unprotected use on the internet |

The broader lesson from comparing DCTCP with Homa: the designs that spread furthest changed the least. DCTCP kept TCP's packets and its API, and ships in Windows Server, Linux and FreeBSD. Homa's authors report much lower latency for short messages, but it is not API-compatible with TCP.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Some transfers run at half speed or a third while links are idle | Large flows collide on one ECMP path | Use more flows, better entropy, host repathing or a multipath transport |
| All VXLAN traffic between two leaves uses one spine | Outer UDP source port does not vary, or the switch hashes only addresses | Derive the source port from the inner flow; include ports in the hash |
| Requests take about 200 ms more, now and then | Tail loss from incast, then a retransmission timeout | Limit fan-in, spread requests, enable ECN with DCTCP, lower `rto_min` on internal routes |
| Drops on a port that averages 5% utilisation | Microbursts | Look at drop and mark counters; use ECN, pacing or shared buffers |
| Throughput collapses for servers that have nothing to do with a busy one | PFC spreads congestion | Find the source of the pauses; add end-to-end congestion control; separate priorities |
| One rack or the whole lossless class stops completely | Pause storm from a faulty card, or a deadlock | Pause watchdog, isolate the port, never flood lossless traffic |
| RoCE runs, but with retransmissions and low throughput | Traffic is in a class without PFC, or a switch rewrites the DSCP | Compare the DSCP, priority and PFC mapping at every hop |
| Ordinary TCP starves next to DCTCP | Both share a queue with a low marking threshold | Put them in separate queues (RFC 8257 section 5) |
| One rack is unreachable through one spine only | A summary route hides a failed link | Announce rack prefixes without summarisation |
| One spine-leaf pair is congested after a link fault | One of several parallel links failed, but the path still gets a full share | Make the bundle fail as a whole, or use weighted ECMP |
| Large packets fail across the overlay, small ones work | Underlay MTU too small for the added 50 bytes | Raise the underlay MTU; see [[09 - ICMP, Path MTU and Fragmentation]] |
| A MAC address keeps moving between two leaves | Duplicate address or a loop | Check EVPN duplicate detection and the sequence number in the type 2 routes |

## Debugging

### Work from the host towards the fabric

1. **Is it loss, delay or poor balance?** Timeouts and retransmissions suggest loss. A growing round trip without loss suggests a queue. Stable but uneven throughput between identical transfers suggests a hash collision.
2. **Does it follow the 5-tuple?** Repeat the test with different source ports. If some ports are always slow and others always fast, one path or link is at fault.
3. **Does it follow the receiver?** If all senders to one server suffer, look at that server's leaf port, and at whether the server itself sends pause frames.
4. **Is it periodic?** Synchronised jobs make bursts that averages hide.

### Useful commands and counters

| Question | Where to look |
|---|---|
| Timeouts and retransmissions | `nstat -az TcpExtTCPTimeouts TcpExtTCPLostRetransmit` |
| Are congestion marks arriving? | `nstat -az IpExtInCEPkts TcpExtTCPDeliveredCE` |
| Is DCTCP active on a connection? | `ss -ti` shows `dctcp:(ce_state:...,alpha:...)`, or `dctcp:fallback_mode` when the peer did not negotiate ECN |
| Is PLB changing paths? | `nstat -az TcpExtTCPPLBRehash` |
| Which priorities use PFC? | `dcb -s pfc show dev eth0` |
| How long were we stopped? | `ethtool -S eth0`. For the mlx5 driver, `rx_prio3_pause_duration` is the time in µs that priority 3 was paused |
| Are we the ones sending pauses? | mlx5: `tx_prio3_pause`. If it grows, the host or its card cannot keep up |
| RoCE congestion messages | mlx5 RDMA counters `np_ecn_marked_roce_packets`, `np_cnp_sent`, `rp_cnp_handled`, `out_of_sequence` |

Counter names other than those from `nstat` depend on the driver. General methods are in [[36 - Measuring and Debugging Networks]].

### Host settings that matter in a fabric

```properties
net.ipv4.tcp_ecn = 2
net.ipv4.tcp_rto_min_us = 200000
net.ipv4.fib_multipath_hash_policy = 0
```

These are the defaults. The first accepts ECN when a peer asks but does not ask itself. The second is the 200 ms timeout floor; the route attribute `rto_min` overrides it for selected destinations. The third makes a Linux router hash only the addresses for ECMP, so all connections between two hosts share one path. Value 1 includes the ports.

> [!tip] Rule of thumb: change behaviour per route, not globally
> A server usually talks both to the fabric and to the outside. Route attributes (`congctl`, `rto_min`, `features ecn`) let internal prefixes use datacenter settings while everything else keeps the safe defaults. Check with `ss -ti` on one internal and one external connection.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Minimum retransmission timeout | RFC 6298 section 2, rule 2.4: a computed value below 1 second SHOULD be rounded up to 1 second | Linux v7.4 uses 200 ms (`TCP_RTO_MIN` in `include/net/tcp.h`; `tcp_rto_min_us` in `ip-sysctl.rst`) and lets you lower it | Do not calculate incast stalls with 1 second on Linux. Both values are far above a datacenter round trip |
| Unit of the DCTCP fraction | RFC 8257 section 3.3: the fraction of **bytes** that met congestion | Linux v7.4 counts **packets** (`tp->delivered` and `tp->delivered_ce` in `net/ipv4/tcp_dctcp.c`) | The same for full-size segments. With mixed sizes, alpha is weighted differently. The byte values that `ss` shows are packet counts multiplied by the segment size |

FRRouting's datacenter profile also relaxes a BGP safety rule; [[12 - BGP and How the Internet Is Wired]] covers it.

## Checklist

- [ ] I know the oversubscription ratio at every tier, and where it is intentional.
- [ ] I know how many equal paths exist between two racks and which header fields the switches hash.
- [ ] Tunnelled and RDMA traffic carries enough entropy in fields that the switches hash.
- [ ] Rack prefixes are announced without summarisation inside the fabric.
- [ ] Parallel links between two switches fail together or are weighted.
- [ ] The underlay MTU covers the overlay's overhead.
- [ ] Drops, ECN marks and pause duration are monitored, not only utilisation.
- [ ] If PFC is used: few lossless classes, a watchdog on every port, no flooding of lossless traffic, and ECN marks before PFC pauses.
- [ ] DCTCP or any other datacenter-only transport is limited to internal routes and has its own queue.
- [ ] My own protocol states what it assumes about the network and what it does when that is not true.
- [ ] My own protocol has an answer for 200 senders starting at once.

## Try it yourself

1. **See a hash collision.** Goal: build two network namespaces joined by a router namespace with four equal paths, and send eight parallel flows. Observe how many paths are used, and what changes between `fib_multipath_hash_policy` 0 and 1.
2. **Watch DCTCP's alpha.** Goal: run a transfer with DCTCP through a rate-limited virtual link whose qdisc marks ECN above a low threshold. Observe `alpha` in `ss -ti` as you change the threshold, and compare queue delay with CUBIC.
3. **Make incast happen.** Goal: let many senders reply at once to one receiver through a small queue. Find the number of senders at which completion time jumps, and observe `TcpExtTCPTimeouts` at that point.

## Sources

Read 2026-12-24.

- **Fabric and routing:** RFC 7938 "Use of BGP for Routing in Large-Scale Data Centers" (Informational); RFC 4271 "A Border Gateway Protocol 4 (BGP-4)"; RFC 9692 "RIFT: Routing in Fat Trees"; RFC 9815 "BGP Link State (BGP-LS) Shortest Path First (SPF) Routing". FRRouting documentation, BGP chapter (docs.frrouting.org).
- **Overlays:** RFC 7348 "Virtual eXtensible Local Area Network (VXLAN)"; RFC 7432 "BGP MPLS-Based Ethernet VPN"; RFC 8365 "A Network Virtualization Overlay Solution Using Ethernet VPN (EVPN)"; RFC 9135 "Integrated Routing and Bridging in Ethernet VPN (EVPN)"; RFC 9136 "IP Prefix Advertisement in Ethernet VPN (EVPN)".
- **Transport:** RFC 8257 "Data Center TCP (DCTCP)" (Informational); RFC 6298 "Computing TCP's Retransmission Timer"; RFC 3168 "The Addition of Explicit Congestion Notification (ECN) to IP".
- **Linux v7.4:** `net/ipv4/tcp_dctcp.c`, `net/ipv4/tcp_plb.c`, `net/ipv4/route.c`, `net/ipv4/proc.c`, `include/net/tcp.h`, `include/net/sock.h`, `drivers/infiniband/hw/mlx5/counters.c`, `Documentation/networking/ip-sysctl.rst`, `Documentation/networking/dctcp.rst`, `Documentation/networking/device_drivers/ethernet/mellanox/mlx5/counters.rst`. iproute2 v7.4.0: `misc/ss.c`, `man/man8/dcb-pfc.8`, `man/man8/ip-route.8.in`.
- **Papers, used for measurements and history:** Al-Fares and others, "Hedera", NSDI 2010; Alizadeh and others, "Data Center TCP (DCTCP)", SIGCOMM 2010, and "CONGA", SIGCOMM 2014; Vasudevan and others, "Safe and Effective Fine-grained TCP Retransmissions for Datacenter Communication", SIGCOMM 2009; Singh and others, "Jupiter Rising", SIGCOMM 2015; Zhu and others, "Congestion Control for Large-Scale RDMA Deployments" (DCQCN), SIGCOMM 2015; Mittal and others, "TIMELY", SIGCOMM 2015, and "Revisiting Network Support for RDMA" (IRN), SIGCOMM 2018; Guo and others, "RDMA over Commodity Ethernet at Scale", SIGCOMM 2016; Montazeri and others, "Homa", SIGCOMM 2018; Li and others, "HPCC", SIGCOMM 2019; Ousterhout, "It's Time to Replace TCP in the Datacenter", arXiv 2210.00714; Gangidi and others, "RDMA over Ethernet for Distributed AI Training at Meta Scale", SIGCOMM 2024. Zhang and others, "High-Resolution Measurement of Data Center Microbursts", IMC 2017: only the abstract was read.
- **Specifications and vendor pages:** Ultra Ethernet Specification 1.0.1 (ultraethernet.org), sections 1.5, 3.2, 3.6, 5.1 and 5.2 (1.0.2 of January 2026 and 1.0.3 of July 2026 are newer and were not read for this file); AWS EC2 User Guide, ENA Express; AWS HPC Blog, "In the search for performance, there's more than one way to build a network", 2021-06-22.
- **Not read:** the IEEE 802.1 text for PFC and the InfiniBand Trade Association's RoCEv2 specification. PFC and RoCE behaviour here comes from the papers above, Linux and iproute2. Clos's 1953 paper is cited through RFC 7938.

## Self-check questions

1. A leaf has 32 server ports of 100 Gbit/s and 8 uplinks of 400 Gbit/s. What is the oversubscription ratio?
2. Why can a "non-blocking" fabric still slow down two flows whose source and destination servers are all different?
3. How does giving all spines the same AS number prevent a route from going up, down and up again?
4. Why is it dangerous for a spine to announce a summary route, when a border router on the internet does it safely?
5. Two flows share no switch port that is overloaded, yet one slows down because of the other's incast. Which mechanism explains this?
6. Why does DCTCP need a receiver that behaves differently from a standard ECN receiver?
7. Why does a very good congestion control algorithm not prevent loss when 200 servers answer one request at once?
8. Which single property of TCP most limits its use of a multipath fabric, and what does a transport need in order to drop it?

> [!success]- Answers
> 1. 3,200 Gbit/s down and 3,200 up: 1:1, not oversubscribed.
> 2. Non-blocking assumes a perfect spread. ECMP hashes each flow to one path, and both flows can be hashed to the same uplink while others are idle.
> 3. The route already carries the spine AS number when it comes back up. Every spine finds its own number in the path and rejects the route.
> 4. A spine has only one path to each leaf. If that link fails, the summary still attracts traffic that the spine cannot deliver. A border router normally has other ways to reach the parts of its summary.
> 5. Priority flow control. The overloaded port causes pauses that travel upstream and stop every flow of that priority on the paused links.
> 6. A standard receiver keeps setting ECE until the sender confirms, which says only that congestion happened. DCTCP needs to know which part of the data was marked, so its receiver reports each change of the mark.
> 7. The first window is sent before any feedback can return. The burst is over within one round trip, so the algorithm can only react afterwards.
> 8. In-order delivery, which ties a flow to one path. To drop it, each packet must say where its data belongs, the receiver must hold or place data that arrives early, and loss detection must not treat reordering as loss.

**Next:** [[35 - Container and Cloud Networking]]
