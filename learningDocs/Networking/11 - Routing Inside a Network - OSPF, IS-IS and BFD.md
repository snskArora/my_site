#networking #l3

# Routing Inside a Network - OSPF, IS-IS and BFD

> [!abstract] What you will learn
> - Why routers inside one network share a map (link state) instead of rumours (distance vector), and what each choice costs.
> - How OSPF finds neighbours, synchronises a database, floods changes reliably and computes routes, down to the bytes.
> - How IS-IS solves the same problem with different layering and a more extensible encoding.
> - What convergence time is made of, and which parts a timer can and cannot improve.
> - Why correct routers still form short-lived forwarding loops, and how loop-free alternates and ordered updates help.
> - How BFD detects a dead path in under a second, how its timers are negotiated, and how it can hurt you.
> - How a computed route gets from a routing daemon into the Linux forwarding table.
> - What a designer of any distributed protocol can reuse from this work.

## Summary

An interior gateway protocol (IGP) is a protocol that routers under one administration use to tell each other which prefixes exist and how to reach them. Its product is a next hop for each prefix. Its real problem is agreement: every router forwards alone, so packets only arrive if independent decisions fit together.

There are two families. In a **distance-vector** protocol each router tells its neighbours its own best distances, and they add their cost and believe it. In a **link-state** protocol each router describes only its own links, floods that description unchanged to everyone, and every router runs the same shortest-path calculation on the same map. OSPF (Open Shortest Path First) and IS-IS (Intermediate System to Intermediate System) are the two link-state protocols in wide use.

Link state separates two problems: *copy a small database to all routers* and *compute paths from it*. The first is a reliable replication protocol with versions, ages, checksums and acknowledgements. The second is Dijkstra's algorithm. Most of the protocol text is about the first.

After a failure, traffic is lost or loops until enough routers have detected it, flooded it, recomputed and rewritten their forwarding tables. With default timers and a silent failure, detection dominates, which is why BFD (Bidirectional Forwarding Detection) exists: a tiny, protocol-independent liveness check. After detection is fixed, the remaining problem is that routers update at different moments, which produces micro-loops.

This file covers routing within one administration. Lookup and next-hop selection are in [[10 - IP Forwarding and Route Lookup]], routing between administrations is in [[12 - BGP and How the Internet Is Wired]], and why large fabrics often use BGP internally is in [[34 - Datacenter Networks]].

## Distance vector versus link state

### Distance vector: tell neighbours your answer

RIP version 2 (Routing Information Protocol, RFC 2453) is the smallest real example. A router sends its table every 30 seconds over UDP port 520. A route not refreshed for 180 seconds expires. The metric is normally a hop count, and 16 means unreachable.

The weakness is that a distance carries no provenance. If A says "I reach D at cost 3", B cannot tell whether A's path goes through B. When the real path disappears, routers can believe each other's stale answers and raise the metric one step per exchange. RFC 2453 section 3.4.2 calls this **counting to infinity**. It also explains why infinity is only 16: a small infinity ends the count sooner, but limits the network to 15 hops.

Fixes exist, with increasing cost:

| Mechanism | What it does | What it does not do |
| --- | --- | --- |
| Split horizon | Do not advertise a route back to the neighbour it came from | Does not stop loops of three or more routers |
| Poisoned reverse | Advertise it back, with metric infinity | Same limit, and bigger updates |
| Triggered updates | Send changes at once instead of waiting for the timer | Races with regular updates can still revive a bad route |
| Feasibility condition | Accept a neighbour only if its distance is lower than the best distance this router has had since a known reset point | May reject a valid loop-free path (starvation), so a recovery mechanism is needed |

The last row is the important one. EIGRP (Enhanced Interior Gateway Routing Protocol, RFC 7868, Informational) and Babel (RFC 8966, Proposed Standard) use it to avoid loops without a full map. They differ in recovery: EIGRP runs a coordinated computation with neighbours, while Babel adds a sequence number that only the origin can increase, and lets a starved router ask for a newer one (RFC 8966 sections 2.5 and 2.6). Distance vector is therefore not simply obsolete. It needs less state than a full map, and with a feasibility condition it can be loop-free per source.

### Link state: share the evidence

A link-state router says "I am R1, I have a link to R2 at cost 10 and I own 192.0.2.0/24". That statement is true or false independently of anybody's path choice. Everyone receives the same statements and draws their own conclusion.

| Property | Distance vector | Link state |
| --- | --- | --- |
| What is sent | Own computed distances | Own local links, unprocessed |
| To whom | Neighbours only | Everyone in the area, by flooding |
| State per router | Routes from neighbours | Whole topology of the area |
| Computation | Trivial, but distributed | Shortest-path tree, done locally |
| Propagation of bad news | Each router must recompute before passing on | Flood first, compute later |
| Loops | Possible while stale answers circulate, unless constrained | Possible while databases or forwarding tables differ |
| Policy | Easy to filter per neighbour | Hard: filtering inside an area breaks the shared map |

"Flood first, compute later" is the main convergence advantage. News travels at flooding speed and does not wait for each hop's route calculation.

> [!warning] A link-state protocol assumes consistency
> Every router must use the same map and compatible rules. RFC 10041 section 3.2 gives a clean example: if one router treats metric 65535 as unreachable and its neighbour treats it as merely expensive, they send packets back and forth. That loop lasts as long as the disagreement.

## OSPF

OSPFv2 routes IPv4 and is specified by RFC 2328 (Internet Standard 54), with updates. OSPFv3 is the IPv6 version, RFC 5340. This section describes OSPFv2 unless it says otherwise. RFC 9454 (2023) replaced the terms master and slave with **Leader** and **Follower**; the operation did not change.

### Where it sits

OSPF runs directly on IP as protocol number 89, not over TCP or UDP (RFC 2328 appendix A.1). It therefore builds its own reliability. On broadcast networks it uses two multicast addresses with TTL (time to live) 1:

| Address | Name | Who listens |
| --- | --- | --- |
| 224.0.0.5 | AllSPFRouters | Every OSPF router |
| 224.0.0.6 | AllDRouters | The Designated Router and its backup |

OSPF has no fragmentation of its own. The RFC recommends splitting large messages into several packets and avoiding IP fragmentation. For why, see [[09 - ICMP, Path MTU and Fragmentation]].

### The common header and five packet types

All OSPFv2 packets start with a 24-byte header.

| Field | Bits | Meaning |
| --- | --- | --- |
| Version # | 8 | 2 for OSPFv2 |
| Type | 8 | 1 to 5, see below |
| Packet length | 16 | Bytes, including this header |
| Router ID | 32 | Identity of the sender, unique in the routing domain |
| Area ID | 32 | Area this packet belongs to, 0.0.0.0 is the backbone |
| Checksum | 16 | Internet checksum over the packet, excluding the 64-bit authentication field |
| AuType | 16 | 0 none, 1 simple password, 2 cryptographic |
| Authentication | 64 | Use depends on AuType |

| Type | Name | Job |
| --- | --- | --- |
| 1 | Hello | Discover neighbours, prove two-way communication, elect a Designated Router |
| 2 | Database Description | List the headers of the items I hold |
| 3 | Link State Request | Ask for the items I lack |
| 4 | Link State Update | Carry full items, used for both answers and flooding |
| 5 | Link State Acknowledgment | Confirm receipt, item by item |

The Router ID is a 32-bit number that is often written like an IPv4 address but is only a name. Two routers with the same Router ID overwrite each other's database entries.

### Hello: discovery, agreement and liveness in one message

Hellos are sent every HelloInterval. If none arrives for RouterDeadInterval, the neighbour is declared down. RFC 2328 appendix C.3 gives sample values of 10 seconds for a LAN and four times the hello interval for the dead interval. FRRouting (an open-source routing suite for Linux, abbreviated FRR) uses 10 and 40 seconds by default.

A Hello carries the parameters that both sides must agree on: network mask, HelloInterval, RouterDeadInterval, and an option bit that says whether the area accepts external routes. A mismatch stops the relationship from forming, on purpose. It also lists the Router IDs of neighbours heard recently. When I see my own ID in your Hello, I know the path works in both directions. That one list turns a one-way beacon into a two-way check.

### Building an adjacency

Being neighbours is not enough to exchange routes. An **adjacency** is a neighbour relationship over which databases are synchronised.

| State | Meaning |
| --- | --- |
| Down | Nothing heard recently |
| Attempt | Only on networks without multicast: actively trying a configured neighbour |
| Init | I hear you, but you have not listed me |
| 2-Way | We hear each other. The normal resting state between two ordinary routers on a LAN |
| ExStart | Agree who leads and pick the starting sequence number |
| Exchange | Send Database Description packets: headers only |
| Loading | Request the items that were missing or older |
| Full | Databases match. Only now is the link advertised |

The records being compared are link-state advertisements (LSAs), described below. DD means Database Description.

```mermaid
sequenceDiagram
    participant R1 as R1 (lower Router ID)
    participant R2 as R2 (higher Router ID, DR)
    R1->>R2: Hello, neighbours seen: none
    R2->>R1: Hello, neighbours seen: R1
    Note over R1: Two-way confirmed, ExStart
    R1->>R2: DD seq=x, Init, More, Leader
    R2->>R1: DD seq=y, Init, More, Leader
    Note over R1,R2: Higher Router ID wins, R2 leads with seq=y
    R1->>R2: DD seq=y, Follower, LSA headers
    R2->>R1: DD seq=y+1, Leader, LSA headers
    R1->>R2: DD seq=y+1, Follower
    Note over R1: Loading
    R1->>R2: Link State Request for missing LSAs
    R2->>R1: Link State Update with full LSAs
    R1->>R2: Link State Acknowledgment
    Note over R1,R2: Full
```

The database exchange is stop-and-wait: one packet in flight, the Follower echoes the Leader's sequence number, and only the Leader retransmits. That is simple but costs a round trip per packet. It sends 20-byte headers rather than full contents, so two databases that already agree cost little to compare.

**The MTU trap.** A Database Description packet carries the sender's interface MTU (maximum transmission unit, the largest IP packet the link carries). If it is larger than the receiver can accept, the receiver rejects the packet (RFC 2328 section 10.6). Hellos are small and keep working, so the pair stays in ExStart or Exchange. The check prevents an adjacency over a link that would silently drop large updates.

### Designated Router: reducing pairs on a shared link

On a LAN with *n* routers, a full mesh would need n(n-1)/2 adjacencies. OSPF elects a **Designated Router** (DR) and a **Backup Designated Router** (BDR). Every router becomes adjacent only to those two, which gives 2n-3 adjacencies. For 20 routers that is 37 instead of 190.

The DR also originates one description of the LAN as a graph node, so the map holds *n* links to one node instead of a link per pair.

Election uses Hello contents: highest Router Priority wins, then highest Router ID, and priority 0 means never eligible. It is **not pre-emptive**. A new router with a better priority accepts the existing DR (RFC 2328 section 7.3), because changing the DR replaces a node in everybody's graph. The BDR is already adjacent to everyone, so a DR failure needs no new synchronisation. The order in which routers started therefore affects who is DR, and this surprises operators.

On a link with exactly two routers, configure the network type as point-to-point. There is then no election and no extra graph node. RFC 5309 describes this use of a LAN.

### LSAs: the replicated records

The unit of replication is the **link-state advertisement** (LSA). Its 20-byte header is worth studying as a versioned-record design.

| Field | Bits | Meaning |
| --- | --- | --- |
| LS age | 16 | Seconds since origination, increased in storage and at each hop |
| Options | 8 | Capabilities |
| LS type | 8 | What kind of record |
| Link State ID | 32 | Which record of that type |
| Advertising Router | 32 | Who originated it |
| LS sequence number | 32 | Version, signed, starts at 0x80000001 |
| LS checksum | 16 | Fletcher checksum of the LSA, excluding LS age |
| length | 16 | Bytes, including this header |

Type, Link State ID and Advertising Router together are the **key**. Sequence number, checksum and age decide the **version**. Only the originator may write a record. Everyone else stores and forwards it unchanged, apart from the age.

| LS type | Name | Originated by | Scope | Says |
| --- | --- | --- | --- | --- |
| 1 | Router-LSA | Every router | Area | My links and their costs |
| 2 | Network-LSA | The DR | Area | The routers on this LAN |
| 3 | Summary-LSA (network) | Area border router | Area | A prefix in another area, with a cost |
| 4 | Summary-LSA (ASBR) | Area border router | Area | How far a router that injects external routes is |
| 5 | AS-external-LSA | AS boundary router (ASBR), which injects external routes | Whole domain except stub areas | A prefix learned from outside OSPF |

Other types were added later, for example type 7 for not-so-stubby areas (RFC 3101) and the opaque LSAs (RFC 5250), which carry data for extensions.

### Reliable flooding

When a router receives an LSA that is newer than its copy, it stores it, sends it out of the other relevant interfaces, and acknowledges it. It keeps the LSA on a retransmission list for each neighbour until that neighbour confirms it. Retransmission is at a fixed interval, RxmtInterval, with a sample value of 5 seconds.

Which copy is newer is decided by RFC 2328 section 13.1, in this order:

1. Higher sequence number wins.
2. If equal, higher checksum wins.
3. If equal, a copy with age MaxAge wins.
4. If equal and the ages differ by more than 15 minutes, the younger wins.
5. Otherwise they are the same.

Rule 2 looks strange. A larger checksum is not "newer" in any sense. It is a deterministic tie-break: if a router restarts and reuses a sequence number with different content, all routers still choose the same copy. Rule 3 makes deletion win over existence.

Receiving the same LSA back from a neighbour that still owes an acknowledgment counts as an **implied acknowledgment**, which saves a packet when both sides flood to each other at once.

The architectural constants are fixed by the RFC (appendix B):

| Constant | Value | Purpose |
| --- | --- | --- |
| LSRefreshTime | 30 minutes | Originator re-issues each LSA even if unchanged |
| MaxAge | 1 hour | Unrefreshed records are flushed |
| MinLSInterval | 5 seconds | Limit on how often one LSA can be re-issued |
| MinLSArrival | 1 second | Limit on how often a new instance is accepted |
| CheckAge | 5 minutes | Re-verify the stored checksum, catches memory corruption |
| MaxAgeDiff | 15 minutes | Maximum assumed age dispersion while flooding |

**Deletion** is done by re-flooding the record with age set to MaxAge. A router may do this early only to its own records. If a router dies, its records can stay up to an hour, but they do not attract transit paths, because the shortest-path calculation uses a link only if **both** ends report it (section 16.1, step 2b).

**Sequence numbers do not wrap silently.** The space is linear. When the maximum is reached, the record is first flushed everywhere and then restarted. At one update per 5 seconds, that takes about 680 years, so the awkward path exists but is rarely needed.

### Areas

Flooding and computation both grow with the size of the map. OSPF divides a domain into **areas**. Inside an area everyone has the full map. Between areas, an **area border router** (ABR) advertises only prefixes and costs.

All areas attach to area 0, the **backbone**, so inter-area routing is a hub and spoke. This is not only tidiness. Between areas OSPF exchanges distances, not topology, so it could have the distance-vector problem again. A star of areas has no cycle, so summaries cannot chase each other around a loop. The backbone must be contiguous; a **virtual link** can repair it logically through another area.

A **stub area** does not receive type 5 LSAs and uses a default route for external destinations. It trades path precision for a smaller database.

**Rule of thumb:** do not add areas only because a design guide gives a router count. Areas hide detail, and hidden detail means less optimal paths and weaker fast reroute. To test whether you need one, measure SPF run time, LSA count and flood volume first (see Debugging).

### From database to routes: SPF

Each router runs Dijkstra's shortest path first (SPF) algorithm with itself as the root:

1. Put the root in the tree at cost 0.
2. For each link of the node just added, compute the cost to the far end. Ignore the link if the far end does not list it back.
3. Among all candidates, move the one with the lowest cost into the tree. Remember the first hop used to reach it.
4. Repeat until no candidates remain.
5. Attach the stub networks (prefixes with no further routers) as leaves.

Equal costs keep all first hops, which gives equal-cost multipath (ECMP). The whole path is known, but only the first hop is used for forwarding. Correct delivery relies on the next router reaching the same conclusion.

Preference between route kinds comes before cost: intra-area, then inter-area, then external type 1, then external type 2 (RFC 2328 section 11). Type 1 external metrics add the internal cost to reach the exit. Type 2 metrics are treated as larger than any internal cost.

### Metrics

An OSPF interface cost is a 16-bit number greater than 0, for the outgoing direction. The two ends of a link can differ, so paths can be asymmetric. RFC 2328 does not define how to derive cost from bandwidth. FRR divides a reference bandwidth of 100 Mbit/s by the link speed, and never goes below 1. So 100 Mbit/s, 10 Gbit/s and 400 Gbit/s links all get cost 1 by default. Raise `auto-cost reference-bandwidth` identically on every router, or set costs by hand.

The metric is static. It does not react to load. If cost followed load, traffic would move, the load would move with it, and routes could oscillate. Flexible Algorithm (RFC 9350, updated by RFCs 9843 and 9917) lets routers compute several sets of paths with different constraints.

### OSPFv3 and what it corrected

RFC 5340 kept the algorithms and fixed structural mistakes:

- **Topology is separate from addresses.** Router-LSAs and network-LSAs describe only the graph. Prefixes moved to their own LSA types. A changed prefix no longer looks like a changed topology.
- **Flooding scope is encoded in the type field:** link-local, area or whole domain.
- **Unknown types are handled explicitly.** In OSPFv2 a router discards an LSA type it does not know (RFC 2328 section 13, step 2), so one old router can block a new feature. OSPFv3 has a bit in the type, the U-bit, that tells a router whether to flood what it does not understand.
- **Neighbours are identified by Router ID,** and packets use IPv6 link-local addresses.

It kept fixed-format records. RFC 8362 (2018) had to re-encode them as type-length-value (TLV) fields, because "OSPFv3 requires functional extension beyond what can readily be done with the fixed-format Link State Advertisement".

### Authentication

OSPFv2 authentication protects integrity between neighbours that share a key. It does not encrypt. RFC 2328 defined keyed MD5. RFC 5709 added HMAC-SHA algorithms (keyed hashes), with HMAC-SHA-256 mandatory for implementations of that RFC. RFC 7474 closed replay gaps and attacks that used the unprotected IP header. OSPFv3 has an authentication trailer, RFC 7166.

> [!warning] Hop-by-hop authentication does not prove who originated a record
> Any router that holds the key can inject false LSAs, and flooding will deliver them to the whole area. Authentication keeps outsiders out. It does not limit a compromised insider. Do not run an IGP on interfaces that face hosts or tenants: use a passive interface, which advertises the prefix but forms no neighbours.

## IS-IS compared with OSPF

IS-IS was designed for the OSI protocol suite and is specified by ISO/IEC 10589. RFC 1195 added IP. The core model is the same: hellos, adjacencies, a flooded database and SPF. The differences are instructive because they are different answers to the same questions.

| Question | OSPFv2 | IS-IS |
| --- | --- | --- |
| What carries it? | IP protocol 89 | Directly on the data link, beside IP rather than on top of it |
| Name of the flooded record | LSA, several types per router | LSP (link-state PDU, where PDU means protocol data unit), split into fragments when large |
| Record contents | Fixed fields per type | A sequence of TLVs |
| IPv6 | A new protocol version | New TLVs (RFC 5308) |
| Hierarchy | Areas around area 0, the border passes through a router | Level 1 inside an area, level 2 between areas |
| Shared LAN | DR and BDR, also a node in the graph | One designated router represents the LAN as a pseudonode |
| Age | Counts up to 1 hour | Counts down from a value the originator sets, nominally 1200 seconds |
| Default metric width | 16 bits per link | Originally 6 bits (0 to 63), now 24 bits per link and 32 bits per prefix (RFC 5305) |
| Finding missing records | Database exchange at start | Lists of what each side has (sequence number PDUs: complete, CSNP, or partial, PSNP) |

**Running beside IP.** IS-IS messages are link-layer frames, so a remote host cannot reach the protocol with a routed IP packet, and the protocol can carry any address family. The cost is that there is no IP fragmentation to fall back on, so record size must fit the smallest MTU in the domain. IS-IS can detect a mismatch by padding hello messages to full size: a neighbour that cannot receive them never comes up (RFC 3719 section 6). OSPF declares its MTU in a field instead. Padding tests the path. A field only tests the configuration.

**Point-to-point links.** RFC 5303 added a three-way handshake for such links, carried in a new option. The authors considered reserved header bits and rejected them: receivers are "supposed to ignore them", but untested mechanisms like this "have led to problems in the past in other protocols". New option codes had already been shown to work.

**Hierarchy.** A level 1 router knows its area and sends everything else towards the nearest level 2 router that says it is "attached". That is simple but can pick a poor exit. RFC 5302 allows level 2 prefixes to be leaked down, marked with an up/down bit so that they are not sent back up and looped.

**Multi-topology.** If IPv4 and IPv6 share one topology, a link that carries only one of them can black-hole the other. RFC 5120 lets each family have its own topology in the same protocol.

**Which should you pick?** With the same costs, both compute shortest paths. Choose on team knowledge, vendor support and features. **Rule of thumb:** with only IP on Linux routers and no history, OSPF needs less unfamiliar vocabulary; if you want one protocol for IPv4, IPv6 and many extensions, IS-IS fits more naturally. Test it by building both in a lab and checking that every feature you need exists in your implementation.

## Convergence and its parts

Convergence is the time from a change until traffic follows correct paths again. It is a sum:

```text
T = detect + originate + flood + SPF delay + SPF compute + install
```

| Part | What determines it | What helps |
| --- | --- | --- |
| Detect | Loss of signal: fast. Silent failure: dead interval | BFD, link-state events |
| Originate | LSA generation throttling, up to MinLSInterval if one was just issued | Fast first origination, back off later |
| Flood | Per-hop processing, queueing, pacing, retransmission after loss | Fewer hops, prioritised control traffic, faster flooding |
| SPF delay | Deliberate wait to batch several events | Adaptive back-off (RFC 8405) |
| SPF compute | Graph size and implementation | Measure it before tuning it |
| Install | Number of prefixes multiplied by time per prefix | Shared next-hop objects, precomputed backups |

The last row is easy to underestimate. SPF depends on the number of routers and links, while installation depends on the number of prefixes. If ten thousand routes share one next hop, updating one shared object is far less work than rewriting ten thousand entries. See nexthop objects in [[10 - IP Forwarding and Route Lookup]].

### Why wait before computing?

A router failure appears as many link failures, reported by different neighbours at slightly different times. Computing on the first report wastes work and produces an intermediate map. Waiting too long delays repair of the common case, one failed link. RFC 8405 resolves this with three states:

```mermaid
stateDiagram-v2
    [*] --> QUIET
    QUIET --> SHORT_WAIT: event, wait INITIAL
    SHORT_WAIT --> SHORT_WAIT: event, wait SHORT
    SHORT_WAIT --> LONG_WAIT: learn timer expires
    LONG_WAIT --> LONG_WAIT: event, wait LONG
    SHORT_WAIT --> QUIET: hold-down expires
    LONG_WAIT --> QUIET: hold-down expires
```

| Parameter | Default if the algorithm is on by default (RFC 8405 section 6) |
| --- | --- |
| INITIAL_SPF_DELAY | 50 ms |
| SHORT_SPF_DELAY | 200 ms |
| LONG_SPF_DELAY | 5000 ms |
| TIME_TO_LEARN_INTERVAL | 500 ms |
| HOLDDOWN_INTERVAL | 10000 ms |

The subtle point is in section 4: the state depends on *time since the first event*, not on *how many computations this router has run*. Routers receive events at slightly different times and would count differently. Time keeps them closer together. Being consistent matters more here than being individually fast, and section 7 warns that partial deployment, where a uniform algorithm was used before, makes micro-loops more frequent and longer.

### Flooding was the forgotten bottleneck

The base IS-IS specification had static flooding rates and no flow or congestion control. RFC 9681 (Experimental, 2024) works an example: a node with 1000 neighbours fails, giving at least 1000 updates; at 33 per second, sending them to one neighbour takes more than 30 seconds. It adds receiver-advertised parameters, flow control and congestion control to a protocol whose base specification was published in 1992.

Dense fabrics have the opposite trouble: too many copies. In a leaf-spine network each router receives an update from many neighbours, and duplicates delay useful ones. RFC 9667 (Experimental) floods over a sparse subset of links.

## Micro-loops

During convergence, some routers use the new map and others the old one. If their choices point at each other, packets loop. This is a **micro-loop**. It needs no bug.

Consider the topology used in RFC 8333. All costs are 1 except B-C, which is 5.

```text
   D ----1---- C
   |           |
   1           5
   |           |
   S ----1---- B
```

Before the failure, B reaches D through S at cost 2. When S-D fails, S must go through B at cost 7, and B must go through C at cost 6. If S installs its new route first, S sends to B while B still sends to S.

Consequences, from RFC 5715 section 2:

- **Congestion.** Each looping packet crosses the link many times, which can multiply traffic over the link by as much as 128, so traffic that had nothing to do with the failure suffers too.
- **Repair starvation.** Packets caught in a loop may never reach the router that has a working backup path.

S is adjacent to the failure, so it learns first and tends to update first, which is exactly the wrong order. Updating from the far end inwards avoids the loop. RFC 6976 describes a full ordered update, as a framework only. RFC 8333 standardises a small local version: on a single local link-down event, the router next to the failure computes its new route but delays installing it, so its neighbours go first. It says this should be done only for non-urgent changes or when a fast-reroute path is already protecting traffic, because otherwise the delay is simply more loss.

## Loop-free alternates in outline

Fast reroute means computing the backup before the failure. When the local link dies, the router switches at once and lets the protocol converge behind it. The goal in RFC 5286 is tens of milliseconds.

The simplest backup is another neighbour. It is safe only if it will not send the packet back to me. For router S, neighbour N and destination D, N is a **loop-free alternate** (LFA) if:

```text
distance(N, D) < distance(N, S) + distance(S, D)
```

In words: N's best path is strictly shorter than going back through S. All values come from the database S already has, by running SPF from each neighbour's point of view. No other router has to cooperate.

The limit is topology. Some rings and squares have no neighbour that satisfies it. Extensions increase coverage by sending the packet further before releasing it:

| Technique | Idea | Needs |
| --- | --- | --- |
| LFA (RFC 5286) | Hand to a safe neighbour | Nothing new |
| Remote LFA (RFC 7490) | Tunnel to a more distant safe node | A tunnel |
| TI-LFA, topology-independent LFA (RFC 9855) | Encode the expected post-convergence path as a list of segments | Segment routing |

Segment routing is introduced in [[14 - Tunnels and Overlays]]. An LFA computed for a link failure may loop if the whole neighbouring router has failed. Choosing node-protecting alternates, or only alternates closer to the destination than S, prevents that loop at the price of less coverage (RFC 5286 section 1.1).

## BFD: detecting failure fast

### Why a separate protocol

Many failures give no local signal. A switch between two routers keeps both links up while dropping traffic. OSPF would notice only after the dead interval. Shortening hellos in each routing protocol repeats the work and loads a complex process with a real-time duty. BFD (RFC 5880) does one thing: it tells its clients whether packets pass in both directions between two systems. Its format is small and fixed, so it can run in the forwarding plane. RFC 5882 section 4.4 requires protocols that want a session to the same remote system for the same data protocol to share one.

### Packet format

The mandatory part is 24 bytes.

| Field | Bits | Meaning |
| --- | --- | --- |
| Vers | 3 | 1 |
| Diag | 5 | Why the session last changed state |
| Sta | 2 | 0 AdminDown, 1 Down, 2 Init, 3 Up |
| P, F | 1 + 1 | Poll and Final: request and answer for a parameter change |
| C | 1 | Control Plane Independent: BFD survives a control-plane disruption |
| A | 1 | Authentication section present |
| D | 1 | Demand mode |
| M | 1 | Multipoint |
| Detect Mult | 8 | Missed-packet multiplier |
| Length | 8 | Bytes |
| My Discriminator | 32 | Sender's session number, non-zero |
| Your Discriminator | 32 | The number received from the peer, or 0 |
| Desired Min TX Interval | 32 | Fastest I want to send, in microseconds |
| Required Min RX Interval | 32 | Fastest I can receive, in microseconds |
| Required Min Echo RX Interval | 32 | Fastest I can receive echo packets, 0 means unsupported |

The **discriminators** are connection identifiers. Each side picks its own, and the peer returns it. After the first exchange, packets are matched by that number and not by address. [[24 - QUIC]] uses the same idea.

### Encapsulation

| Use | UDP destination port | TTL rule |
| --- | --- | --- |
| Single-hop control (RFC 5881) | 3784 | Send 255. Without authentication, discard anything not 255 |
| Echo (RFC 5881) | 3785 | Addressed so that the peer forwards it back |
| Multihop control (RFC 5883) | 4784 | The single-hop 255 check does not apply |
| Per-member link aggregation (RFC 7130) | 6784 | One session on every member link |

The TTL rule is the Generalized TTL Security Mechanism (GTSM, RFC 5082). Every router decrements the TTL, so a packet that arrives with 255 has not been routed. It is a proof of adjacency that costs one comparison.

### Session and timers

A session starts Down and comes up by a three-way handshake: Down, then Init when the peer is heard, then Up when the peer shows that it hears us. While not Up, a system must not ask to send faster than once per second. This limits the cost of talking to a neighbour that does not run BFD.

Each direction is negotiated independently, and the slower side decides:

```text
my transmit interval = max(my Desired Min TX, peer's Required Min RX)
my detection time    = peer's Detect Mult x max(my Required Min RX, peer's Desired Min TX)
```

Each interval is shortened by a random 0 to 25 percent, so that sessions do not synchronise. The jitter only shortens the interval, so it does not cause a false timeout.

Parameters can change while the session is Up through a Poll and Final exchange. The order matters: a sender that wants to go slower waits until the peer has confirmed, or the peer would time out (section 6.8.3).

**Echo mode** sends packets that the peer's forwarding path returns, so it tests that path. **Demand mode** stops periodic packets when another means shows the path is alive.

### How fast should it be?

**Documented:** RFC 5880 section 7 gives a 50 ms detection example that sends 60 packets per second, around 48 kbit/s per direction. The bandwidth is trivial. The danger is the processor: a router with many sessions can become CPU-bound, miss its deadlines and declare healthy links dead, which causes routing work, which makes it busier. The RFC says such collapses "have been seen repeatedly in other periodic Hello-based protocols". It requires a congestion control mechanism across multiple hops and recommends one even on single hops.

**Rule of thumb:** for BFD in a user-space daemon on Linux, start with 300 ms and a multiplier of 3, which are FRR's defaults. A process that is not scheduled for longer than the detection time causes a false failure. To test, load the CPUs of a lab router, watch the session-down counter, and lower the interval only while it stays at zero.

### What to do when BFD fails

RFC 5882 separates two meanings:

- **Down:** the path failed. The client should act as if its own timeout had expired, unless it has a better way to signal the loss.
- **AdminDown:** somebody turned BFD off. If the client has its own liveness check, nothing should happen. When removing BFD, enter AdminDown first and hold it for at least one detection time, or the peer will see a failure.

Another gap: OSPF can come up over a lossy link on which BFD cannot. Traffic is then dropped, and the missing BFD session does not trigger fast rerouting. Strict mode for OSPF (RFC 9355) and an IS-IS equivalent (RFC 6213) let both sides signal that the adjacency must wait for BFD.

BFD packets are also small, so BFD can be Up while full-size packets are dropped. RFC 9764 defines BFD in large packets to test a given size.

Let BFD inform the lowest protocol, for example OSPF, rather than OSPF and internal BGP together. Otherwise BGP sessions reset for a failure that OSPF would have healed (RFC 5882 section 4.4).

## Graceful restart and planned maintenance

Many routers separate the control plane, which computes routes, from the forwarding plane, which moves packets. Restarting the daemon need not stop forwarding. But neighbours that see the adjacency drop will route around the router, which causes needless convergence.

**Graceful restart** (OSPF: RFC 3623, IS-IS: RFC 8706) is an agreement to pretend. In OSPF, the restarting router floods a link-local grace-LSA with a grace period, which should not exceed 1800 seconds. Its neighbours act as **helpers**: they keep advertising the adjacency as full while it resynchronises. The restarting router keeps its old forwarding entries and installs nothing until it is finished.

The pretence is safe only while the network is stable, because the restarting router cannot react. Helpers therefore stop helping when a real topology change would have been flooded to it. The fallback is the safe one: if a neighbour does not support the mechanism, the result is an ordinary restart.

Graceful restart and BFD can conflict. If BFD shares fate with the process that restarts, the session fails too. The C bit tells the peer whether BFD is independent. If the bit is set in both directions, a BFD failure is real and the restart should be aborted. If not, the failure may only be the restart itself (RFC 5882 section 4.3).

For maintenance, it is better to move traffic away first. An OSPF router can advertise its transit links at the maximum metric (stub router advertisement, RFC 6987, as updated by RFC 10041). An IS-IS router sets the **overload bit**. Both mean "reach my own addresses, but avoid passing through me". The same tool is useful after boot, until BGP has loaded its routes.

## How routes get into the forwarding table

On Linux the kernel does not run OSPF. A user-space daemon does, and results are installed over netlink, the kernel's socket interface for configuration.

```mermaid
flowchart LR
    LSDB["Link-state database (ospfd)"] --> SPF["SPF"]
    SPF --> ORIB["OSPF routes"]
    ORIB --> Z["zebra: choose between protocols"]
    BGP["bgpd"] --> Z
    ST["static"] --> Z
    Z --> NL["netlink"]
    NL --> FIB["Kernel FIB"]
    FIB --> PKT["Packet forwarding"]
```

1. The protocol daemon computes its best routes.
2. FRR's `zebra` process compares candidates for the same prefix by **administrative distance**, a local preference between protocols whose metrics cannot be compared. FRR's defaults: connected 0, static 1, external BGP 20, OSPF 110, IS-IS 115, RIP 120, internal BGP 200.
3. The winner is written to the kernel forwarding information base (FIB), with a protocol tag. The kernel header defines 186 for BGP, 187 for IS-IS and 188 for OSPF.

The kernel does not interpret that tag. FRR also writes a fixed route metric of 20 for routes it installs, so the metric in `ip route` is **not** the OSPF cost. Ask the daemon for that.

**Link events in the kernel.** When an interface is administratively down, Linux marks its IPv4 next hops dead. When only carrier is lost, it marks them `linkdown` but, by default, still uses them. FRR's published settings change this:

```properties
net.ipv4.conf.all.forwarding = 1
net.ipv4.conf.all.ignore_routes_with_linkdown = 1
net.ipv6.conf.all.ignore_routes_with_linkdown = 1
```

With this, route lookup skips a next hop whose carrier is gone, before the routing daemon reacts. It does nothing for failures without carrier loss. That is BFD's job.

A minimal FRR configuration for a routed point-to-point link looks like this:

```text
bfd
 profile fabric
  detect-multiplier 3
  receive-interval 300
  transmit-interval 300
!
router ospf
 ospf router-id 192.0.2.1
!
interface eth1
 ip ospf area 0
 ip ospf network point-to-point
 ip ospf bfd
 ip ospf bfd profile fabric
!
```

## Worked examples

### Example 1: decode an OSPF Hello

> [!info] Illustrative
> Built offline with Python and checked by decoding it with scapy. The addresses are documentation addresses. No packet was sent.

R1 (Router ID 192.0.2.1, interface 198.51.100.1/24) sends a Hello on a LAN where 198.51.100.2 is the DR. The IP payload is:

```text
02 01 00 30  c0 00 02 01  00 00 00 00  24 2b 00 00
00 00 00 00  00 00 00 00  ff ff ff 00  00 0a 02 01
00 00 00 28  c6 33 64 02  c6 33 64 01  c0 00 02 02
```

| Bytes | Field | Value |
| --- | --- | --- |
| `02` | Version # | 2 |
| `01` | Type | Hello |
| `00 30` | Packet length | 48 |
| `c0 00 02 01` | Router ID | 192.0.2.1 |
| `00 00 00 00` | Area ID | 0.0.0.0, the backbone |
| `24 2b` | Checksum | 0x242b |
| `00 00` | AuType | None |
| 8 zero bytes | Authentication | Unused |
| `ff ff ff 00` | Network Mask | 255.255.255.0 |
| `00 0a` | HelloInterval | 10 seconds |
| `02` | Options | E-bit: the area accepts external LSAs |
| `01` | Rtr Pri | 1 |
| `00 00 00 28` | RouterDeadInterval | 40 seconds |
| `c6 33 64 02` | Designated Router | 198.51.100.2 |
| `c6 33 64 01` | Backup Designated Router | 198.51.100.1, the sender |
| `c0 00 02 02` | Neighbor | 192.0.2.2 has been heard |

Length: 24 header + 20 fixed Hello fields + 4 per neighbour x 1 = 48 bytes, which is 0x30. With a 20-byte IPv4 header the packet is 68 bytes.

Checksum: add all 16-bit words except the checksum and the 64-bit authentication field. The sum is 0x5dbcf. Fold the carry: 0xdbcf + 0x5 = 0xdbd4. Invert: 0xffff - 0xdbd4 = 0x242b. This matches.

The DR is named by its **interface address**, but the neighbour list uses **Router IDs**. OSPFv3 made this uniform.

### Example 2: decode a BFD packet and compute detection times

> [!info] Illustrative
> Built offline with Python and checked with scapy. No packet was sent.

Host A sends, in the UDP payload to port 3784:

```text
20 c0 03 18  00 00 00 11  00 00 00 22  00 04 93 e0  00 03 0d 40  00 00 00 00
```

- `20` = 001 00000: version 1, diagnostic 0.
- `c0` = 11 000000: state 3 (Up), all flags clear.
- `03`: Detect Mult 3. `18`: length 24.
- My Discriminator 0x11, Your Discriminator 0x22.
- `00 04 93 e0` = 300000 microseconds: A wants to send every 300 ms.
- `00 03 0d 40` = 200000 microseconds: A can receive every 200 ms.
- Echo interval 0: A does not support echo packets.

B advertises Desired Min TX 100 ms, Required Min RX 200 ms and Detect Mult 5.

| Direction | Interval | Detection time at the receiver |
| --- | --- | --- |
| A to B | max(300, 200) = 300 ms | A's multiplier 3 x 300 = 900 ms, measured by B |
| B to A | max(100, 200) = 200 ms | B's multiplier 5 x 200 = 1000 ms, measured by A |

With jitter, A sends every 225 to 300 ms, 262.5 ms on average, or about 3.8 packets per second. The IPv4 packet is 20 + 8 + 24 = 52 bytes, so the load is about 1.6 kbit/s at the IP layer.

### Example 3: SPF, a micro-loop and the LFA test

> [!info] Illustrative
> Topology from RFC 8333 figure 1. Distances were checked with a small Dijkstra program. The traffic rate is an assumption for the arithmetic.

SPF at B, before the failure:

| Step | Added to tree | Cost | First hop | Candidates left |
| --- | --- | --- | --- | --- |
| 1 | B | 0 | none | S at 1, C at 5 |
| 2 | S | 1 | S | D at 2 through S, C at 5 |
| 3 | D | 2 | S | C at 3 through S and D, replacing 5 |
| 4 | C | 3 | S | none |

B reaches even its direct neighbour C through S, because 1 + 1 + 1 is less than 5.

After link S-D fails:

| Router | Old route to D | New route to D |
| --- | --- | --- |
| S | D directly, cost 1 | through B, cost 1 + 5 + 1 = 7 |
| B | through S, cost 2 | through C, cost 5 + 1 = 6 |

If S updates first, S sends to B and B sends to S. Suppose a packet reaches S with TTL 60. S decrements it to 59 and sends it to B, B sends it back with 58, and so on until it is discarded. The packet crosses the link 59 times: 30 times from S to B and 29 times back. If 200 Mbit/s of traffic for D keeps arriving with that TTL and the loop lasts long enough to fill, S to B must carry 30 x 200 Mbit/s = 6 Gbit/s.

Could S have used B as a loop-free alternate? Test: distance(B, D) < distance(B, S) + distance(S, D) gives 2 < 1 + 1, which is false. B's best path goes back through S, so B is not safe. The same fact predicts both the missing alternate and the micro-loop.

Contrast RFC 5286 figure 1, where S-E costs 5, E-D costs 4, S-N costs 8 and N-D costs 3. The test for N is 3 < 8 + 9, which is true. If N-D costs 30 instead, N's best path to D is through S at 17, and 17 < 17 is false. Strict inequality matters: with a tie, N might still send packets back.

### Example 4: a failure timeline

> [!info] Illustrative
> The first table is the theoretical sequence in RFC 8333 table 1, shortened. The second applies default timers by arithmetic. Neither is a measurement.

Link B-C fails in RFC 8333 figure 2. Router C is next to the failure and has a precomputed backup. Router E is C's neighbour.

| Time | Event | Traffic from S to D |
| --- | --- | --- |
| t0 | Link fails | Lost |
| +20 ms | C detects it | Lost |
| +40 ms | C activates its backup path | Works |
| +87 ms | E receives the update from C | Works |
| +163 ms | C computes SPF | Works |
| +193 ms | E computes SPF | Works |
| +255 ms | C installs its new route and leaves the backup | Lost: micro-loop with E |
| +443 ms | E installs its new route | Works |

Fast reroute reduced the first outage to 40 ms. The loop then caused 443 - 255 = 188 ms more, over four times as long. If C had kept using its backup for another 200 ms, E would have updated first and the second outage would not have happened. That is what RFC 8333 does.

Now a silent failure with FRR defaults:

| Part | OSPF hellos only | With BFD at 300 ms x 3 |
| --- | --- | --- |
| Detect | 30 to 40 s: the 40 s timer restarted at the last Hello, up to 10 s before the failure | About 0.6 to 0.9 s, by the same reasoning |
| Everything else | Small beside detection, in a network like the one above | Now a visible part of the total |

### Example 5: two SPF back-off algorithms on the same events

> [!info] Illustrative
> Computed by simulating the RFC 8405 state machine and the logic of `ospf_spf_calculate_schedule()` in FRR 10.7.1, assuming the computation itself takes no time.

Events arrive at 0, 120, 250, 600 and 900 ms.

| Algorithm | SPF runs at | Runs |
| --- | --- | --- |
| RFC 8405 defaults | 50, 320 and 5600 ms | 3 |
| FRR `ospfd` defaults (delay 0, hold 50, maximum 5000) | 0, 120, 250, 600 and 900 ms | 5 |

RFC 8405, step by step: the first event starts a 50 ms wait and the 500 ms learn timer. The event at 120 starts a 200 ms wait, so SPF runs at 320 and covers the event at 250 as well. At 500 the learn timer expires. The event at 600 therefore waits 5000 ms, and the event at 900 is covered by the same run.

`ospfd` reacts immediately here because each gap is longer than its 50 ms hold time. Neither is wrong, but a network with both could hold different routes from 600 to 5600 ms. That is why the choice should be the same on all routers in an area.

### Example 6: counting to infinity

> [!info] Illustrative
> The example is from RFC 2453 section 3.4.2, which shows it to explain why split horizon and related rules are needed. A correct RIP implementation does not behave this way.

A, B and C form a triangle, B and C both connect to D, and D owns the target network. All costs are 1 except C-D, which is 10. Link B-D fails. Without protection rules, the tables after each exchange are:

| Router | Before | 1 | 2 | 3 | ... | near the end | final |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B | unreachable | C, 4 | C, 5 | C, 6 | ... | C, 11 | C, 12 |
| C | B, 3 | A, 4 | A, 5 | A, 6 | ... | A, 11 | D, 11 |
| A | B, 3 | C, 4 | C, 5 | C, 6 | ... | C, 11 | C, 12 |

The real answer, C directly to D at cost 11, was available to C the whole time. C ignored it because false routes looked cheaper. Rising from 4 to 11 takes seven more exchanges. At one update every 30 seconds that is about 210 seconds. In a link-state protocol, C would have learned that link B-D was gone and would not have considered these paths.

## Design lessons

**1. Replicate facts, not conclusions.**
- Decision: flood each router's own observations unchanged, and let everyone compute.
- Trade-off: more state and more computation on every node, and a requirement that all use the same rules.
- Evidence: counting to infinity in RFC 2453 section 3.4.2, against RFC 2328 section 2. A protocol that forwards derived state needs an extra guard, such as Babel's feasibility condition and sequence numbers.

**2. Give each record one writer, a key and a total order of versions.**
- Decision: only the originator changes a record, and ties are broken by a rule that all nodes evaluate identically, even an arbitrary one such as the larger checksum.
- Trade-off: a dead writer cannot clean up, so records also need expiry and readers need a cross-check. In OSPF that is the two-way link test.
- Evidence: RFC 2328 sections 13.1, 14 and 16.1.

**3. Define deletion and restart from the start.**
- Decision: a tombstone (age MaxAge) that beats a live copy, and an explicit procedure for a node that meets its own old records after a reboot.
- Trade-off: extra states and rules that are rarely used and hard to test.
- Evidence: RFC 2328 sections 12.1.6, 13.4 and 14.1.

**4. Combine explicit change messages with slow periodic refresh.**
- Decision: send changes at once and reliably, and also re-send everything every 30 minutes with a one-hour expiry.
- Trade-off: constant background load. A database of 1000 LSAs means about 0.56 refreshes per second. RFC 3719 section 2.1 reports that the IS-IS defaults caused a steady flow of updates in some networks.
- Evidence: RFC 2328 appendix B. Refresh and expiry limit how long an unforeseen error can survive, and CheckAge looks for corruption in memory.

**5. If a field must change on the way, keep it outside the integrity check, and know what you gave up.**
- Decision: exclude the age from the LSA checksum so that hops can change it without recomputation.
- Trade-off: the field is unprotected. RFC 5310 section 4 says the IS-IS remaining lifetime is not authenticated and that this "can be exploited by an attacker".
- Evidence: RFC 2328 section 12.1.7 and RFC 5310. [[25 - Cryptography for Protocol Designers]] covers the general problem.

**6. Make unknown things safe on day one, preferably with TLVs.**
- Decision: say what a node does with a type it does not understand, and encode that in the type itself if forwarding is involved.
- Trade-off: TLVs cost bytes and parsing time compared with fixed fields.
- Evidence: OSPFv2 drops unknown LSA types. OSPFv3 changed this because discarding failed when the DR supported fewer options than the other routers (RFC 5340 section 2.9). RFC 8362 later moved to TLVs. IS-IS added IPv6 with new TLVs. RFC 5303 chose a new option code over reserved bits.

**7. Changing the meaning of an existing value needs a capability check across everyone.**
- Decision: RFC 10041 gives metric 0xffff a new meaning only when all routers in the area advertise support.
- Trade-off: one old node disables the feature for everybody, and transitions can still loop briefly.
- Evidence: RFC 10041 section 3.2.

**8. Separate liveness from the protocol that uses it.**
- Decision: one small liveness protocol with a fixed format, shared by many clients.
- Trade-off: another component that can fail alone. Its verdict may differ from what data traffic experiences, for example on packet size or on a different ECMP path.
- Evidence: RFC 5880 and RFC 5882 sections 4.2 and 4.4.

**9. Let the receiver limit the rate, negotiate each direction alone, and jitter.**
- Decision: interval = max(what I want to send, what you can receive), then shorten at random.
- Trade-off: two different detection times, and parameter changes that need a careful order.
- Evidence: RFC 5880 sections 6.8.2 to 6.8.7. IS-IS lacked receiver feedback for its flooding rate, and RFC 9681 had to add it three decades later.

**10. "Off on purpose" must differ from "broken".**
- Decision: separate AdminDown from Down, and announce planned shutdown.
- Trade-off: one more state, and the peer must trust the statement.
- Evidence: RFC 5882 sections 3.2 and 4.2, and the grace-LSA in RFC 3623.

**11. In a distributed system, order and consistency can matter more than speed.**
- Decision: use back-off based on shared time rather than local counts, and let the node nearest the failure update last.
- Trade-off: individual nodes are deliberately slower.
- Evidence: RFC 8405 section 4 and RFC 8333. In Example 4, faster installation at C caused the second outage.

**12. Precompute the reaction to the likely failure.**
- Decision: install a backup before it is needed, so the reaction is a local switch and not a distributed computation.
- Trade-off: coverage depends on topology, and a larger failure than planned can loop.
- Evidence: RFC 5286. For an end-to-end protocol the equivalent is keeping a second validated path ready.

**13. Test the property you need, not the configuration.**
- Decision: IS-IS can pad hellos to full size to prove that large messages pass. OSPF compares declared MTU values.
- Trade-off: padding costs bandwidth, so RFC 3719 recommends it only until the adjacency is up. A later MTU reduction can then go unnoticed.
- Evidence: RFC 3719 section 6, RFC 2328 section 10.6 and RFC 9764.

## Failure modes

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| No neighbour appears | Protocol 89 or multicast filtered, passive interface, wrong area, or Hello parameters differ | Capture Hellos on both sides and compare mask, intervals, area, options and authentication |
| Neighbour stuck in Init | Traffic passes in one direction only | Check filters and the return path. The neighbour is not hearing you |
| Stuck in ExStart or Exchange | MTU mismatch, or duplicate Router ID | Make the MTU equal. Do not hide it with `mtu-ignore` unless you know large packets pass |
| Resting in 2-Way on a LAN | Normal between two routers that are neither DR nor BDR | None |
| All fast links have the same cost | Reference bandwidth of 100 Mbit/s | Set the reference bandwidth everywhere, or set explicit costs |
| Routes flap, LSA sequence numbers climb quickly | Unstable link, or duplicate Router IDs overwriting each other | Find the originator of the changing LSA. Fix the link or the ID |
| Second failure within a few seconds converges slowly | MinLSInterval, 5 seconds, delays re-origination of the same LSA | Tune LSA throttling consistently and test under instability |
| Short burst of loss and TTL-exceeded messages after a change | Micro-loop | Same SPF timers everywhere, local convergence delay with fast reroute, or change the topology |
| BFD flaps, link is fine | Daemon not scheduled in time, control packets queued behind data, or intervals too short | Larger interval or multiplier, prioritise control traffic, BFD in the forwarding plane |
| BFD is Up but applications hang | Small packets pass and large ones do not, or another ECMP member is broken | Check the path MTU, run BFD per member link, consider RFC 9764 |
| Adjacency drops when BFD is removed | Session stopped without AdminDown | Shut BFD down administratively first |
| Traffic disappears after a router reboots | OSPF attracts transit traffic before BGP has loaded routes | Maximum metric or overload bit on startup |
| Traffic disappears after a daemon restart | Neighbours do not act as helpers, or the network changed during the restart | Enable helpers on neighbours, drain first |
| Route is in the daemon but not in the kernel | Another protocol has a lower administrative distance, unresolved next hop, or filter | Compare `show ip route` with `ip route` |

## Debugging

Work from the wire to the forwarding table. Each step assumes the one before it. The `show` commands are FRR's.

| Question | Command | Look for |
| --- | --- | --- |
| Do Hellos arrive? | `tcpdump -ni eth1 -v ip proto 89` | Both directions, same mask, intervals, area and options |
| What state are neighbours in? | `show ip ospf neighbor`, `show isis neighbor` | Full, or 2-Way between ordinary LAN routers |
| Does BFD agree? | `show bfd peers`, `tcpdump -ni eth1 -v udp port 3784` | Up, expected intervals, TTL 255 |
| Are databases equal? | `show ip ospf database`, `show isis database` | Same keys, sequence numbers and checksums on all routers in the area |
| Who is changing? | `show ip ospf database router`, repeated | A sequence number that keeps rising |
| How is SPF behaving? | `show ip ospf` | SPF timing and the current hold time multiplier |
| What did OSPF compute? | `show ip ospf route` | Cost and next hops |
| Which protocol won? | `show ip route 192.0.2.0/24` | Administrative distance and the selected route |
| What does the kernel have? | `ip route show proto ospf` | Next hops, `linkdown`, `dead` |
| What will one packet do? | `ip route get 192.0.2.10` | Chosen next hop and source address |
| What changed, and when? | `ip -ts monitor route link` | Order of link and route events |

Comparing databases is the most powerful step. In a healthy area, all routers hold the same area LSAs with the same sequence numbers. If they do, a wrong path is a cost or calculation question. If they do not, it is a flooding question. Capture technique is in [[36 - Measuring and Debugging Networks]].

### Where standards and implementations differ

"FRR" means version 10.7.1, checked in its documentation and source.

| Topic | What the standard says | What the implementation does | What it means for you |
| --- | --- | --- | --- |
| Path preference compatibility | RFC 2328 appendix C.1: RFC1583Compatibility is "enabled" by default, and should be identical on all routers | FRR makes it optional and says it should not normally be set (`doc/user/ospfd.rst`) | Mixed with a router that follows the RFC default, external route choice can differ and loop. Set it explicitly and equally |
| SPF delay | RFC 8405 section 6 gives default values to use if its algorithm is enabled by default | FRR `ospfd` uses its own linear hold time with 0, 50 and 5000 ms. FRR `isisd` offers RFC 8405 as `spf-delay-ietf`, only when configured | Allowed, but delays differ between implementations. Configure the same behaviour in the whole area |
| Stub router metric | RFC 10041 section 3.3: a router that supports the unreachable-link capability must advertise 0xfffe instead of 0xffff | FRR advertises 0xffff, as in RFC 6987. A search of `ospfd` found no support for the new capability | Consistent for now, because the new meaning needs support from every router in the area. Check again when upgrading |
| Graceful restart helper | RFC 3623 section 3.1 describes when a router enters helper mode | FRR disables helper support by default | A graceful restart becomes an ordinary restart unless neighbours are configured |
| BFD echo port | RFC 5881 section 4 says 3785, but its section 8 says 3875 | The IANA registry (read 2026-12-24) and FRR use 3785 | The number in section 8 appears to be a typing error. Use 3785 in filters |
| Sub-second hellos | RFC 2328 carries HelloInterval in whole seconds and requires both sides to match | FRR's `dead-interval minimal` advertises a HelloInterval of 0 and does not check the received one | An extension. Use it only where both ends support it, or use BFD |

## Checklist

- [ ] Every Router ID is set explicitly and is unique.
- [ ] Links between two routers use the point-to-point network type.
- [ ] MTU is equal on both ends of every link, and checked with full-size packets.
- [ ] Interface costs come from one agreed scheme that distinguishes your fastest links.
- [ ] Interfaces facing hosts are passive, and authentication is enabled on the rest.
- [ ] SPF, LSA and compatibility settings are the same on all routers in an area.
- [ ] BFD intervals were tested on routers under CPU load, not only when idle.
- [ ] Control traffic is prioritised over data in queues.
- [ ] A drain procedure exists (maximum metric or overload bit), and is also used at boot.
- [ ] Graceful restart was tested with helpers enabled, together with BFD.
- [ ] You know the detection time for a silent failure, not only for a pulled cable.
- [ ] Areas exist for a measured reason.

## Try it yourself

1. Build the four-router square from Example 3 with network namespaces and FRR. Predict every route to D before looking, then remove the S-D link. Goal: match your hand-computed SPF with the routing tables. Observe the TTL-exceeded messages, if any, during the change.
2. Set different MTU values on the two ends of one link. Goal: recognise the failure from the neighbour state alone. Observe which packets still pass in both directions.
3. Block traffic on a link without taking the interface down, first with OSPF alone and then with BFD. Goal: measure both detection times and compare them with your calculation.
4. Put a heavy CPU load on one router while lowering the BFD interval step by step. Goal: find where false failures start on your machine, and decide what margin you would use.

## Sources

**OSPF:** RFC 2328 OSPF Version 2 (updated by RFCs 5709, 6549, 6845, 6860, 7474, 8042, 9355 and 9454); RFC 3101 The OSPF Not-So-Stubby Area (NSSA) Option; RFC 3623 Graceful OSPF Restart; RFC 5250 The OSPF Opaque LSA Option; RFC 5309 Point-to-Point Operation over LAN in Link State Routing Protocols; RFC 5340 OSPF for IPv6; RFC 5709 OSPFv2 HMAC-SHA Cryptographic Authentication; RFC 6987 OSPF Stub Router Advertisement; RFC 7166 Supporting Authentication Trailer for OSPFv3; RFC 7474 Security Extension for OSPFv2 When Using Manual Key Management; RFC 8362 OSPFv3 Link State Advertisement (LSA) Extensibility; RFC 9355 OSPF Bidirectional Forwarding Detection (BFD) Strict-Mode; RFC 9454 Update to OSPF Terminology; RFC 10041 Advertising Unreachable Links in OSPF.

**IS-IS:** RFC 1195 Use of OSI IS-IS for routing in TCP/IP and dual environments; RFC 3719 Recommendations for Interoperable Networks using Intermediate System to Intermediate System (IS-IS); RFC 5120 M-ISIS: Multi Topology (MT) Routing in Intermediate System to Intermediate Systems (IS-ISs); RFC 5302 Domain-Wide Prefix Distribution with Two-Level IS-IS; RFC 5303 Three-Way Handshake for IS-IS Point-to-Point Adjacencies; RFC 5305 IS-IS Extensions for Traffic Engineering; RFC 5308 Routing IPv6 with IS-IS; RFC 5310 IS-IS Generic Cryptographic Authentication; RFC 6213 IS-IS BFD-Enabled TLV; RFC 8706 Restart Signaling for IS-IS; RFC 9681 IS-IS Fast Flooding (Experimental). ISO/IEC 10589, the base IS-IS standard, was not read. Statements about it rely on the RFCs above, which quote or restate it.

**Convergence and repair:** RFC 5286 Basic Specification for IP Fast Reroute: Loop-Free Alternates (updated by RFC 8518); RFC 5715 A Framework for Loop-Free Convergence; RFC 6976 Framework for Loop-Free Convergence Using the Ordered Forwarding Information Base (oFIB) Approach; RFC 7490 Remote Loop-Free Alternate (LFA) Fast Reroute (FRR); RFC 8333 Micro-loop Prevention by Introducing a Local Convergence Delay; RFC 8405 Shortest Path First (SPF) Back-Off Delay Algorithm for Link-State IGPs; RFC 9350 IGP Flexible Algorithm; RFC 9667 Dynamic Flooding on Dense Graphs (Experimental); RFC 9843 IGP Flexible Algorithms: Bandwidth, Delay, Metrics, and Constraints; RFC 9855 Topology Independent Fast Reroute Using Segment Routing; RFC 9917 IGP Flexible Algorithms Reverse Affinity Constraint.

**BFD:** RFC 5082 The Generalized TTL Security Mechanism (GTSM); RFC 5880 Bidirectional Forwarding Detection (BFD) (updated by RFCs 7419, 7880, 8562 and 9747); RFC 5881 BFD for IPv4 and IPv6 (Single Hop); RFC 5882 Generic Application of BFD; RFC 5883 BFD for Multihop Paths; RFC 7130 BFD on Link Aggregation Group (LAG) Interfaces; RFC 9764 BFD Encapsulated in Large Packets. IANA Service Name and Transport Protocol Port Number Registry, read 2026-12-24.

**Distance vector:** RFC 2453 RIP Version 2; RFC 7868 Cisco's Enhanced Interior Gateway Routing Protocol (EIGRP) (Informational); RFC 8966 The Babel Routing Protocol.

**Implementations:** the GitHub repository `FRRouting/frr` at tag `frr-10.7.1`: `doc/user/ospfd.rst`, `isisd.rst`, `bfd.rst`, `zebra.rst` and `Useful_Sysctl_Settings.md`; `lib/libospf.h`, `lib/frrdistance.h`, `ospfd/ospf_spf.c`, `ospfd/ospf_lsa.c`, `ospfd/ospf_gr_helper.c`, `yang/frr-isisd.yang`, `bfdd/bfd.h`, `bfdd/bfd.c`, `zebra/rt.h` and `zebra/rt_netlink.c`. Linux v7.4 `include/uapi/linux/rtnetlink.h`, `net/ipv4/fib_semantics.c`, `net/ipv4/fib_frontend.c` and `Documentation/networking/ip-sysctl.rst`.

## Self-check questions

1. Why can a link-state router detect that a path is gone when a simple distance-vector router cannot?
2. Two copies of an LSA have the same sequence number but different checksums. Which one wins, and why is that rule acceptable?
3. An OSPF neighbour stays in ExStart while Hellos work. What is the most likely cause, and why does the protocol behave this way?
4. A router dies without flushing its LSAs. Why does transit traffic not keep flowing towards it for an hour?
5. A sends BFD with Desired Min TX 50 ms and multiplier 3. B's Required Min RX is 100 ms. When does B declare A down?
6. Why is it useful for the router next to a failure to install its new route last, and when is that a bad idea?
7. In the square of Example 3, the B-C cost changes from 5 to 1. Is B now a loop-free alternate for S towards D?
8. Why must a daemon that stops running BFD signal AdminDown first?

> [!success]- Answers
> 1. It sees the original facts. When the failed link is withdrawn, every path using it disappears from the calculation. A distance-vector router only sees a neighbour's distance and cannot tell whether that distance depends on the failed link or on itself.
> 2. The copy with the larger checksum. It is arbitrary, but every router applies the same rule, so all choose the same copy. If the winner is not what the originator currently holds, the originator issues a newer instance.
> 3. An MTU mismatch. Hellos are small. The Database Description packet declares the sender's MTU and is rejected if it is larger than the receiver can accept. The check prevents an adjacency over a link that cannot carry large updates.
> 4. SPF uses a link only if both ends report it. The neighbours detect the failure and re-issue their own LSAs without the link, so the dead router's stale claims are ignored.
> 5. The interval is max(50, 100) = 100 ms. B's detection time is 3 x 100 = 300 ms after the last packet it received.
> 6. Its neighbours may still be sending traffic back through it, so if it moves first, a loop forms. Letting them update first removes it. It is a bad idea when no fast-reroute path protects the traffic, because the delay then only extends the outage.
> 7. B now has two equal paths to D, through S and through C, each with cost 2. The test is 2 < 1 + 1, which is still false. B might send some traffic back to S, so it does not qualify.
> 8. The peer cannot distinguish silence from a failure. Without AdminDown, held for at least one detection time, it declares the path down and the routing protocol reacts to a failure that did not happen.

**Next:** [[12 - BGP and How the Internet Is Wired]]
