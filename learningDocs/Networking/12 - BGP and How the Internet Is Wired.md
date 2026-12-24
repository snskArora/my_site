#networking #l3

# BGP and How the Internet Is Wired

> [!abstract] What you will learn
> - What an autonomous system is, and how transit, peering and internet exchange points join about 78,000 of them into one internet
> - How a BGP session starts, stays alive and dies, and how its messages look byte by byte
> - What each path attribute means, in what order routes are compared, and how operators bend that order with policy and communities
> - Why BGP hunts through worse paths before it gives up, and what sets the time that takes
> - How route leaks and hijacks work, what RPKI origin validation stops, and what it does not stop
> - How anycast is built from ordinary BGP, and why it is awkward for stateful protocols
> - What all of this looks like from the ends: asymmetric paths, silent path changes, and seconds-long holes in reachability

## Summary

The Border Gateway Protocol (BGP) is the protocol that networks use to tell each other which IP prefixes they can reach. The networks are called autonomous systems (ASes). BGP version 4, specified in RFC 4271 and many updates to it, is the only protocol in this role on the public internet.

BGP answers a different question from the protocols in [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]]. Inside one network, the routers trust each other and want the cheapest path. Between networks, each party has its own costs, contracts and secrets. So a BGP route is not "destination plus cost". It is a prefix plus a list of **path attributes**, including the list of ASes the route has passed through (the AS_PATH). Each network applies its own **policy** to those attributes, picks one best route per prefix, and tells its neighbours only what it chooses to tell them.

Five consequences matter to anyone who designs a protocol that runs over the internet:

- **Paths follow money and policy, not latency.** No base attribute carries delay, loss or bandwidth.
- **Forward and reverse paths are chosen separately,** by different networks, so they often differ.
- **Paths change without notice to the hosts.** A flow may see a new delay, a new path MTU (the largest packet the whole path can carry), reordering, or a hole of seconds to minutes.
- **An origin claim is not proof.** Anyone who speaks BGP can announce any prefix. Defences are added by operators and cover only part of the problem, so end-to-end authentication is not optional.
- **One address can be many machines.** Anycast uses BGP to send one address to the "nearest" of several sites, and nearest can change in the middle of a connection.

## Autonomous systems and AS numbers

An **autonomous system** is, in the classic definition, a set of routers under a single technical administration. RFC 4271 section 1.1 notes that a modern AS may use several interior protocols and metrics, and that what matters is that it *appears to other ASes* to have one coherent interior routing plan. Think of it as "one network with one routing policy towards the outside".

Each AS has an **AS number (ASN)**. It was 16 bits wide until RFC 6793 widened it to 32 bits.

| Range | Use | Source |
|---|---|---|
| 0 | Reserved. A route with AS 0 in its AS_PATH must not be originated or propagated | RFC 7607 |
| 23456 | AS_TRANS, the 16-bit stand-in for a 32-bit ASN when talking to an old speaker | RFC 6793 |
| 64496-64511 | Documentation (used in this file) | RFC 5398 |
| 64512-65534 | Private use, 1,023 numbers | RFC 6996 |
| 65535 | Reserved, last 16-bit number | RFC 7300 |
| 4200000000-4294967294 | Private use, 94,967,295 numbers | RFC 6996 |
| 4294967295 | Reserved, last 32-bit number | RFC 7300 |

For a sense of scale, Geoff Huston's yearly measurement for APNIC (the Asia-Pacific address registry) counted about 1,050,000 IPv4 prefixes, 241,800 IPv6 prefixes and 77,900 ASes announcing IPv4 at the end of 2025. About 66,500 of those ASes, or 85%, were stubs: they originate prefixes but do not appear to carry traffic for others. These are observations from one vantage point, not protocol constants.

## How ASes connect: transit, peering and exchanges

Two kinds of business relationship explain most of the internet's shape. BGP itself does not know about them. They exist only as policy.

- **Transit.** A customer AS pays a provider AS. The provider gives the customer routes to the whole internet and announces the customer's prefixes to everyone.
- **Peering** (also called lateral or settlement-free peering). Two ASes exchange traffic for *their own networks and their customers* only. Neither gives the other a path to the rest of the world.

RFC 9234 section 3.1 writes these down as rules for what each side may propagate, and calls them the Gao-Rexford model after the paper that studied it.

| Route learned from | May announce to a customer | May announce to a peer | May announce to a provider |
|---|---|---|---|
| Own network or a customer | Yes | Yes | Yes |
| A peer | Yes | **No** | **No** |
| A provider | Yes | **No** | **No** |

Read the table as economics: you carry traffic between two neighbours only if at least one of them pays you. A path that obeys these rules climbs from customer to provider, crosses at most one peering link, and then descends from provider to customer. Such paths are called **valley-free**.

```mermaid
flowchart TB
  T1["AS 64500<br/>transit provider"]
  T2["AS 64501<br/>transit provider"]
  C1["AS 64496<br/>content network"]
  C2["AS 64497<br/>access network"]
  C3["AS 64498<br/>multihomed customer"]
  T1 ---|"peering"| T2
  T1 -->|"provider to customer"| C1
  T2 -->|"provider to customer"| C2
  C1 -.-|"peering at an exchange"| C2
  T1 -->|"provider to customer"| C3
  T2 -->|"provider to customer"| C3
```

In this picture AS 64498 has two providers for resilience. It must not announce routes learned from AS 64500 to AS 64501. If it does, it offers itself as a free transit path between two much bigger networks. That mistake has a name, a **route leak**, and is covered below.

An **internet exchange point (IXP)** is a facility where many ASes meet, typically on a shared Ethernet segment (RFC 7947 section 1). One port gives access to many possible peers. To avoid a separate BGP session with every other member, an IXP usually runs a **route server**: a BGP speaker that passes routes between members but forwards no packets. RFC 7947 makes it transparent on purpose. It must leave NEXT_HOP unchanged and should not add its own ASN to the AS_PATH, so data flows directly between members across the switch and the route server never becomes a hop.

## The session: BGP over TCP

BGP is a conversation between two configured routers, called **peers** or **neighbours**. It runs over TCP port 179. RFC 4271 section 3 gives the reason: TCP already provides fragmentation, retransmission, acknowledgement and sequencing, so BGP does not have to. Compare OSPF, which runs directly on IP and must build its own reliable flooding.

This choice allows BGP's second basic property: it is **incremental**. After the initial exchange of routes, a peer sends only changes. There is no periodic refresh. A route stays valid until it is replaced, withdrawn, or the session ends. When the session ends, all routes learned over it are removed.

- An **external BGP (eBGP)** session joins two different ASes. The peers are usually one IP hop apart.
- An **internal BGP (iBGP)** session joins two routers in the same AS. The peers may be many hops apart, and the interior routing protocol provides reachability between them.

### Session states

RFC 4271 section 8.2.2 defines six states.

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Connect: "start, open TCP"
  Idle --> Active: "passive start, only listen"
  Connect --> OpenSent: "TCP up, send OPEN"
  Connect --> Idle: "TCP failed"
  Active --> OpenSent: "TCP up, send OPEN"
  Active --> Connect: "retry timer"
  OpenSent --> OpenConfirm: "good OPEN received, send KEEPALIVE"
  OpenConfirm --> Established: "KEEPALIVE received"
  Established --> Idle: "error, hold timer, or stop"
```

The diagram leaves out most error transitions; nearly all of them lead back to Idle. The name **Active** misleads many people. It means "listening for a TCP connection from the peer", not "working". Many implementations also move there after a failed connection attempt, so a session that alternates between Connect and Active simply has no TCP connection. Only **Established** carries routes.

Both sides may open a TCP connection at the same moment. RFC 4271 section 6.8 resolves this **collision** without another round trip: both compare BGP Identifiers and keep the connection started by the side with the higher value.

### Timers and liveness

BGP does not use TCP keepalives. Each side proposes a **Hold Time** in its OPEN message and both use the smaller value. If no KEEPALIVE or UPDATE arrives within that time, the session is dead. The value must be zero (which disables the check) or at least 3 seconds.

| Timer | RFC 4271 section 10 suggested default | Purpose |
|---|---|---|
| HoldTime | 90 s | Declare the peer dead |
| KeepaliveTime | One third of HoldTime | Prove we are alive |
| ConnectRetryTime | 120 s | Retry TCP |
| MinRouteAdvertisementInterval (MRAI) | 30 s for eBGP, 5 s for iBGP | Minimum gap between updates to a peer for the same destination |

Tens of seconds is slow. Links that signal loss of carrier are faster, and Bidirectional Forwarding Detection (BFD), a small dedicated hello protocol described in [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]], is the usual answer where they do not. RFC 5882 section 10.2 supports BFD for eBGP, but calls it generally unwise for iBGP when the interior protocol already uses it.

For almost two decades the design had a gap. The hold timer checks that the *peer* is still sending. It says nothing about whether the peer is still *reading*. A stuck peer can keep sending KEEPALIVEs while advertising a TCP receive window of zero. The local router then cannot deliver any withdrawal, and the stuck peer keeps forwarding on stale routes. RFC 9687 (2024) added a **SendHoldTimer** for this. If the local side cannot send any BGP message for that time, it must close the connection. The recommended default is the greater of 8 minutes or twice the hold time.

### Protecting the session

| Mechanism | What it stops | Notes |
|---|---|---|
| Access list on TCP port 179 | Traffic from addresses that are not configured peers | RFC 7454 section 4: SHOULD |
| Generalized TTL Security Mechanism (GTSM) | Spoofed packets from more than one hop away | The sender uses TTL 255, the receiver accepts only 255. Every router lowers the TTL, so a distant attacker cannot make it arrive as 255. RFC 5082 |
| TCP-AO, the TCP Authentication Option | Injected or altered segments and forged resets | RFC 5925. It replaces the older TCP MD5 option and allows a key change on a live connection. Linux implements both |

These protect the *connection*. They say nothing about whether the *routes* inside it are true. GTSM deserves a designer's attention: it gives a cheap, stateless "is this neighbour really adjacent?" check, using a field every router already changes.

## Messages

Every message starts with the same 19-byte header (RFC 4271 section 4.1).

| Field | Bits | Meaning |
|---|---|---|
| Marker | 128 | All ones. Kept for compatibility |
| Length | 16 | Whole message including header, 19 to 4096 |
| Type | 8 | 1 OPEN, 2 UPDATE, 3 NOTIFICATION, 4 KEEPALIVE, 5 ROUTE-REFRESH |

TCP delivers a byte stream without boundaries, so the Length field is what splits the stream into messages. The 4096-byte limit can be raised to 65,535 for all types except OPEN and KEEPALIVE if the receiver advertises the Extended Message capability (RFC 8654).

| Message | Carries | Sent when |
|---|---|---|
| OPEN | Version (4), ASN, Hold Time, BGP Identifier, optional parameters | Once, first |
| KEEPALIVE | Nothing, header only | To confirm an OPEN, then periodically |
| UPDATE | Withdrawn prefixes, path attributes, announced prefixes | Whenever a route changes |
| NOTIFICATION | Error code, subcode, data | Once, just before closing |
| ROUTE-REFRESH | An address family | To ask the peer to send its routes again, for example after a local policy change (RFC 2918) |

### Capabilities: how BGP grows

The original OPEN carried a version number and optional parameters, and an unknown parameter was an error that ended the session. That makes extension risky. RFC 5492 fixed it with one new optional parameter that holds a list of **capabilities**, each a code, a length and a value. The rules are short:

- A feature may be used only if both sides advertised it.
- An unknown capability **must be ignored** and must not end the session.
- If a very old peer rejects the parameter itself, reconnect without it.

IPv6 support, 32-bit ASNs, route refresh, graceful restart, extended messages, sending several paths for one prefix and BGP Roles all arrived this way. The version number has remained 4.

### UPDATE and NLRI

An UPDATE holds one set of path attributes and any number of prefixes that share them. The list of prefixes is called **Network Layer Reachability Information (NLRI)**. Each prefix is a one-byte length in bits followed by only as many bytes as that length needs, so a /24 costs 4 bytes and a default route costs 1.

There is no "update" operation. Announcing a prefix again over the same session **replaces** the earlier route, which is called an implicit withdrawal. An explicit withdrawal names only the prefix. An empty UPDATE (23 bytes for IPv4) is the **End-of-RIB** marker, meaning "that was my full initial table" (RFC 4724 section 2).

The base format carries only IPv4. Multiprotocol BGP (RFC 4760) moved everything else into two attributes, MP_REACH_NLRI and MP_UNREACH_NLRI. Each starts with an Address Family Identifier (AFI: 1 for IPv4, 2 for IPv6) and a Subsequent AFI (SAFI: 1 for unicast). The same container now carries many kinds of routes, including Ethernet VPN routes for overlays, covered in [[34 - Datacenter Networks]].

## Path attributes

Each attribute has a flags byte, a type code, a length and a value. The flags tell a router what to do with an attribute **it does not understand**. This is one of the best ideas in BGP.

| Flag bit | Name | Meaning when set |
|---|---|---|
| 0 (high) | Optional | Not every implementation is expected to know this attribute |
| 1 | Transitive | If you do not know it, pass it on anyway |
| 2 | Partial | Some router on the way passed it without understanding it, or it was added after the origin |
| 3 | Extended Length | The length field is 2 bytes instead of 1 |

An unknown *optional transitive* attribute is passed on with the Partial bit set. An unknown *optional non-transitive* attribute is quietly dropped.

| Type | Attribute | Class | Meaning |
|---|---|---|---|
| 1 | ORIGIN | Well-known mandatory | How the route entered BGP: 0 IGP, 1 EGP, 2 INCOMPLETE. Little more than a tie-breaker today |
| 2 | AS_PATH | Well-known mandatory | ASes the route has passed through, most recent first |
| 3 | NEXT_HOP | Well-known mandatory | IP address to forward towards |
| 4 | MULTI_EXIT_DISC (MED) | Optional non-transitive | Hint to a neighbouring AS about which of several links to use. Lower is better |
| 5 | LOCAL_PREF | Well-known, inside one AS | This AS's own preference. Higher is better. Never sent to a normal external peer |
| 6 | ATOMIC_AGGREGATE | Well-known discretionary | Some path detail was lost in aggregation |
| 7 | AGGREGATOR | Optional transitive | Who aggregated the route |
| 8 | COMMUNITIES | Optional transitive | 32-bit tags with agreed meanings |
| 9, 10 | ORIGINATOR_ID, CLUSTER_LIST | Optional non-transitive | Loop prevention for route reflectors |
| 14, 15 | MP_REACH_NLRI, MP_UNREACH_NLRI | Optional non-transitive | Routes for other address families |
| 32 | LARGE_COMMUNITY | Optional transitive | 96-bit tags that fit 32-bit ASNs |
| 35 | Only to Customer (OTC) | Optional transitive | Marks a route that may now go only downwards |

**AS_PATH does two jobs.** It prevents loops: a router that finds its own ASN in the path rejects the route. It is also a rough length metric. A router adds its ASN when it sends a route to an external peer, and leaves the path alone when it sends to an internal one. This gives BGP its classification: it is a **path-vector** protocol. A distance-vector protocol carries only a cost, so it cannot see that a neighbour's path leads back through itself. BGP carries the whole path, so it can.

**NEXT_HOP hides a dependency.** An external route usually keeps its NEXT_HOP when passed inside the AS over iBGP. So an internal router receives "reach this prefix through that border router's neighbour" and must resolve that address by a second, recursive lookup in the interior routes. If the address is not resolvable, the route is not eligible, although it is visible in the table.

**AS_SET is gone.** RFC 4271 allowed an unordered set of ASNs in a path for aggregated routes. It made the origin ambiguous. RFC 9774 (2025) now says that, unless configured otherwise, speakers must not send AS_SETs and must treat a received one as a withdrawal.

## Choosing one route: best-path selection

A BGP router keeps routes in three conceptual tables, each called a Routing Information Base (RIB):

```mermaid
flowchart LR
  A["Adj-RIB-In<br/>per neighbour, as received"] --> B["import policy"]
  B --> C["decision process"]
  C --> D["Loc-RIB<br/>one best route per prefix"]
  D --> E["export policy"]
  E --> F["Adj-RIB-Out<br/>per neighbour, to send"]
  D --> G["routing table, then FIB"]
```

The last arrow leads to the forwarding information base (FIB), which moves the packets and is described in [[10 - IP Forwarding and Route Lookup]].

For each prefix, routes that have an unresolvable next hop or contain the local ASN are set aside. Then the comparison runs in order (RFC 4271 sections 9.1.1 and 9.1.2.2, with the changes in RFC 4456 section 9).

| Step | Prefer | What it really expresses |
|---|---|---|
| 1 | Highest degree of preference (LOCAL_PREF) | Business policy. Comes first and overrides everything below |
| 2 | Shortest AS_PATH | Fewer networks. Not lower latency |
| 3 | Lowest ORIGIN | Historic |
| 4 | Lowest MED, compared only between routes from the same neighbouring AS | The neighbour's wish |
| 5 | eBGP over iBGP | Leave the network here if you can |
| 6 | Lowest interior cost to NEXT_HOP | Leave the network at the closest exit |
| 7 | Lowest BGP Identifier (or ORIGINATOR_ID) | Arbitrary but stable |
| 8 | Shortest CLUSTER_LIST | Fewer reflections |
| 9 | Lowest peer address | Arbitrary, always decides |

Three points follow.

**Longest prefix match beats all of it.** The comparison is only between routes to the *same* prefix. A more specific prefix wins at forwarding time, whatever its attributes. This rule makes traffic engineering easy and hijacks effective.

**Steps 5 and 6 are called hot-potato routing.** The network hands the packet to the next network at the nearest exit, to spend less of its own capacity. When both sides do this, the two directions of one conversation cross between the networks at different places.

**Ties at step 7 can cause needless change.** If a new route wins only because of a lower identifier, moving traffic to it gains nothing. RFC 5004 lets a router keep its current external best route in that case.

Many implementations can also install several nearly equal routes for equal-cost multipath (ECMP) forwarding. Usually the routes must tie up to and including step 6 (RFC 7938 section 6.1). BGP still advertises only one of them, unless both sides negotiate ADD-PATH (RFC 7911), which adds a 4-byte path identifier to each prefix.

## Policy and communities

Policy is a filter-and-modify program that runs on routes at import and export. In practice almost all control comes from a few moves:

| Goal | Tool | Strength |
|---|---|---|
| Choose which exit *my outbound* traffic takes | LOCAL_PREF on import | Strong. It is my own decision |
| Influence which entrance *inbound* traffic takes | Longer AS_PATH (prepending my own ASN several times), MED, or a community the neighbour honours | Weak. Others decide |
| Force inbound traffic to one entrance | Announce a more specific prefix there | Strong, but grows everyone's routing table |
| Stop a route from spreading | Export filter, or NO_EXPORT | Depends on the neighbour honouring it |

The asymmetry in that table is fundamental: **you control where your packets leave, but can only suggest where they arrive.**

A **community** is a number attached to a route. The base form (RFC 1997) is 32 bits, by custom written as `ASN:value`. The meaning is private to the AS named in the first half, except for a few well-known values. Large communities (RFC 8092) use three 32-bit numbers, so a 32-bit ASN fits.

| Well-known community | Value | Effect |
|---|---|---|
| NO_EXPORT | 0xFFFFFF01 | Do not advertise outside this AS (or confederation, a group of ASes that acts as one) |
| NO_ADVERTISE | 0xFFFFFF02 | Do not advertise to any peer |
| NO_EXPORT_SUBCONFED | 0xFFFFFF03 | Do not advertise to any external peer, including members of the same confederation |
| GRACEFUL_SHUTDOWN | 0xFFFF0000 | Maintenance is coming, lower the preference of this route (RFC 8326) |
| BLACKHOLE | 0xFFFF029A | Please drop traffic to this prefix, used under attack (RFC 7999) |

Communities show what happens when an extension leaves local handling unstated. RFC 1997 did not say what a policy that "sets" communities should do with the ones already present. RFC 8642 documents that vendors chose differently and that these differences can no longer be fixed, only documented.

**No policy should mean no routes.** Originally many routers accepted and announced everything by default. RFC 8212 (2017) reversed that for eBGP. Without an explicit import policy, received routes are not eligible. Without an explicit export policy, nothing is announced.

## Inside the AS: iBGP and route reflectors

All border routers of an AS must agree on external routes. iBGP carries them. But inside one AS the AS_PATH does not change, so it cannot detect loops there. BGP therefore uses a blunt rule: **a route learned from one internal peer is not passed on to another internal peer.** For every router to hear everything, every pair needs a session. That is a full mesh of n(n-1)/2 sessions.

A **route reflector** (RFC 4456) relaxes the rule. Some of its internal peers are configured as *clients*:

| Best route learned from | Reflected to |
|---|---|
| A client | All clients and all non-clients |
| A non-client | Clients only |
| An external peer | Everyone, as normal |

Relaxing the rule brings loops back, so two attributes prevent them. ORIGINATOR_ID holds the identifier of the router that brought the route into the AS. CLUSTER_LIST records each reflector cluster passed, as AS_PATH does for ASes. Clients need no changes at all, which is why the scheme could be deployed gradually.

The price is **lost information**. The reflector forwards only *its own* best route. Clients may get an exit that is close to the reflector but far from them, and they may have no backup route in hand when the best one fails. RFC 9107 (compute the best route from the client's position) and ADD-PATH both exist to win that information back. The alternative to reflectors is to split the AS into a confederation of small ASes (RFC 5065).

## When things change: convergence and path hunting

**Convergence** is the time from a change until every router has settled again. For BGP it has four parts: detecting the failure, choosing again, telling neighbours, and updating the FIB. The third part is special, because every AS on the way repeats all four.

Good news spreads quickly: a new, better route is accepted at once by each AS. Bad news spreads slowly. When a prefix disappears, a router removes the best route and turns to the next one in its Adj-RIB-In. But that route may also lead to the dead destination, and its neighbour simply has not said so yet. The router advertises this doomed route, later learns it is gone, tries a longer one, and so on. This is **path hunting** (or path exploration). A worked example below shows it step by step.

The AS_PATH reveals loops, but it does not reveal **why** a route was withdrawn. No message says "the origin itself is down, discard every path that ends there". So each router must discover it by elimination.

The MRAI timer interacts with this. It limits how often a router may re-announce the same destination, so that several changes become one. That reduces message load, but each round of hunting can now cost up to one full interval.

> [!info] How long in practice
> The classic study by Labovitz and others (ACM SIGCOMM 2000) injected faults over two years and found that routers could need several minutes to reach a consistent view. Huston's APNIC measurement for 2025 reports a daily average, for an unstable prefix to become stable, in the range of roughly 20 to 50 seconds for IPv4. These are averages from particular observation points. The tail is longer.

What the data plane does in that time varies by router: some have a working alternative at once, some forward into a loop until the TTL runs out, and some have no route and drop. Several mechanisms shorten or hide the gap.

| Mechanism | Idea | Limit |
|---|---|---|
| BFD or link-down triggers | Detect faster | Does not speed up the rest of the internet |
| Graceful restart (RFC 4724, extended by RFC 8538) | The BGP process restarts while the forwarding table is kept, and peers keep the routes marked stale | Forwarding on stale state is wrong if the topology changed meanwhile |
| Graceful shutdown (RFC 8326) | Before maintenance, tag routes so everyone moves away while the old path still works | Planned events only |
| Route flap damping (RFC 2439, revised by RFC 7196) | Suppress prefixes that change too often | With older thresholds it also punished ordinary path hunting |

Policy can also leave BGP with **more than one stable outcome**. RFC 4264 calls these "BGP wedgies". After a failure and repair, the network may settle in the unintended state, with traffic on the backup link, and stay there until somebody resets a session by hand. Each router behaves correctly and the total is still wrong.

## Errors: from "reset everything" to "treat as withdraw"

RFC 4271 originally answered almost any malformed UPDATE by sending a NOTIFICATION and closing the session, which discards every route from that peer. Strict checking looked safe. Combined with transitive attributes it was not. A broken attribute could pass unharmed through many routers that did not understand it, then reset sessions far away at routers that did. The sessions that failed belonged to innocent parties, and after reconnecting they received the same UPDATE again.

RFC 7606 replaced this with a graded response:

| Response | Used when |
|---|---|
| Attribute discard | The attribute cannot affect route selection or installation |
| Treat as withdraw | The attribute matters, but the prefixes can still be parsed. Remove just those routes |
| Disable the address family | An error in one family's reachability attribute |
| Session reset | The message cannot be parsed reliably |

To make this possible, it also asks senders to put MP_REACH_NLRI or MP_UNREACH_NLRI **first** in the UPDATE, so that a receiver finds the prefixes before it meets the damage. Simply ignoring a bad UPDATE is not allowed, because the old route would then stay in place although the peer has replaced it.

## Leaks, hijacks and origin validation

BGP carries claims without proof. Two kinds of false or unwanted claim cause most trouble.

A **hijack** is the announcement of someone else's prefix. The strongest form announces a *more specific* prefix, because longest prefix match then attracts the traffic regardless of AS_PATH. The best documented case is from 24 February 2008. Pakistan Telecom, trying to block YouTube at home, originated a /24 inside YouTube's /22, and its provider passed it to the world. According to the RIPE NCC case study, the false route appeared at 18:47 UTC. YouTube countered with the same /24 at 20:07 and with two /25s at 20:18. The provider withdrew the false route at 21:01.

A **route leak** is the propagation of an announcement beyond its intended scope (RFC 7908). The path is real, but policy says this AS should not be on it. The typical case is a customer that passes routes from one provider to another. It spreads well because the second provider prefers routes from customers. The traffic then squeezes through a small network.

```mermaid
flowchart LR
  O["AS 64496<br/>origin"] -->|"announces to provider"| P1["AS 64500<br/>provider 1"]
  P1 -->|"normal, provider to customer"| C["AS 64498<br/>customer of both"]
  C -->|"LEAK, provider route sent to a provider"| P2["AS 64501<br/>provider 2"]
  P2 -->|"prefers its customer route and spreads it"| R["rest of the internet"]
```

### RPKI and route origin validation

The **Resource Public Key Infrastructure (RPKI)** ties address blocks to keys. Its certificates follow the chain by which addresses are allocated, from registry to holder (RFC 6480). The holder signs a **Route Origin Authorization (ROA)**, which says "this ASN may originate this prefix, up to this maximum length" (RFC 9582).

Routers do no cryptography for this. A separate validator downloads and checks all signed objects, then sends routers a plain list of *validated ROA payloads* (VRPs: prefix, maximum length, ASN) over a small protocol called RPKI-to-Router (RFC 8210). The router performs **route origin validation (ROV)** by comparing each route with that list (RFC 6811 section 2):

| State | Condition |
|---|---|
| **Valid** | Some VRP covers the prefix, its ASN equals the origin (the last ASN in the path), and the prefix is not longer than the maximum length |
| **Invalid** | At least one VRP covers the prefix, but none matches |
| **NotFound** | No VRP covers the prefix |

NotFound is what makes gradual deployment possible. An unsigned prefix keeps working, so nobody has to wait for everybody. The operator decides what to do with each state, and nothing may be dropped without explicit configuration (RFC 8481 section 5). The usual policy is to drop Invalid. RFC 10102, published in November 2026, states that more than half of the global table was covered by ROAs at the time of writing.

> [!warning] What ROV does not do
> It checks only the *origin*, and the AS_PATH is not signed. An attacker can append the correct origin to a forged path and get a Valid result (RFC 6811 section 6). It is worst when a ROA permits more-specific prefixes that nobody announces, because the forged one then has no competitor. RFC 9319 therefore recommends *minimal ROAs*: list exactly what you announce, and avoid the maximum-length shortcut. ROV also does not stop leaks, because a leaked route has the correct origin.

| Mechanism | Protects | Status in December 2026 |
|---|---|---|
| Prefix and AS_PATH filters from registry data | Origin and customer scope, per session | Operational practice, RFC 7454 (BCP 194) |
| ROV | Origin | Proposed Standard, widely deployed |
| BGP Roles and the OTC attribute | Leaks. Each side states its role in the OPEN, and routes are marked so that they can only go downwards | Proposed Standard, RFC 9234 |
| ASPA (Autonomous System Provider Authorization) | Leaks and many forged paths. An AS signs the list of its providers | Internet-Draft, draft-ietf-sidrops-aspa-verification-34, in IESG evaluation |
| BGPsec | The whole AS_PATH, one signature per hop | Proposed Standard since 2017, RFC 8205. It protects a path only while every AS on it takes part |

The last two rows contrast usefully. BGPsec gives the strongest guarantee, and gives an early adopter almost nothing until its neighbours adopt too. ROV and ASPA give weaker guarantees but help from the first participant.

## Anycast

**Anycast** means that the same prefix is announced from several places. To BGP this is just one prefix with several routes. Each network picks its best route as usual, so each client reaches one of the sites. The set of clients that reach a site is its **catchment**. There is no anycast flag and nothing in the packet reveals it.

On the public internet the unit is a whole announced prefix, not an address. RFC 7454 section 6.1.3 records the common practice that IPv4 prefixes longer than /24 and IPv6 prefixes longer than /48 are generally not accepted. So one anycast service address normally costs a full /24 or /48.

It gives fewer hops for many clients, automatic failover, and natural spreading of attack traffic. It also has sharp edges:

- **"Nearest" means nearest by BGP policy,** not by latency. RFC 9199 section 3.2 reports that good routing matters more than a high number of sites.
- **A route change moves live flows** to a site that has no state for them. RFC 7094 section 3.1 advises designers to assume that each packet might reach a different instance.
- **Withdrawing an overloaded site moves the load** to the next one, which may then fail as well (RFC 7094 section 4.4).
- **Path MTU discovery can break,** because an ICMP error about a server's packet is sent to the anycast address and may arrive at a different site (RFC 7094 section 3.2).

RFC 7094 lists when an anycast destination is safe: a self-contained request in one packet, a stateless transport, no hard server state, and retries that are idempotent (repeating them does no harm). Protocols that need more can use anycast only for first contact. QUIC has this built in: the server accepts on a shared address and offers a unicast *preferred address* during the handshake, and the client then moves to it (RFC 9000 section 9.6). [[33 - Load Balancing and Proxies]] covers how sites share flows internally.

## BGP inside the datacenter

Large datacenters use eBGP between switches as the *only* routing protocol, as described in RFC 7938. The motives differ from those on the internet: simple configuration, one protocol, limited spread of failures, and per-hop control. The typical scheme gives each top-of-rack switch its own private ASN, each cluster's middle tier one shared ASN, and the whole top tier one shared ASN.

The numbering is a trick. Because a switch rejects any path that contains its own ASN, sharing one ASN across a tier forbids "down and up again" paths. **Loop detection is reused to prevent path hunting.** The other adjustments remove internet-scale caution: sessions drop on link-down, the MRAI has to be considered, and multipath is allowed across different ASNs as long as path lengths are equal. [[34 - Datacenter Networks]] continues from here.

BGP also reaches down to servers. A host may run a BGP daemon to announce a service address or container prefixes to its switch, as described in [[35 - Container and Cloud Networking]].

## What internet paths look like from the ends

A transport or application protocol sees none of the above directly. It sees symptoms.

| What BGP does | What the endpoints see | What a protocol should do |
|---|---|---|
| Each direction is chosen by different ASes | Forward and reverse delay, loss and MTU differ | Do not take half the round-trip time as the one-way delay. Track each direction separately if it matters |
| Best path changes | A step in round-trip time, some reordering, a new bottleneck | Let timers and congestion state adapt. Do not treat a new minimum delay as permanent |
| New path has a smaller MTU | Large packets vanish while small ones pass | Keep probing. See [[09 - ICMP, Path MTU and Fragmentation]] |
| Convergence after failure | Total loss for seconds, sometimes minutes, or duplicates and TTL expiry from loops | Choose the give-up time on purpose. Back off, then recover quickly |
| A router briefly has no route | ICMP Destination Unreachable during a repair | Treat it as a hint. For TCP, codes 0, 1 and 5 are soft errors that must not abort the connection (RFC 9293 section 3.9.2.2) |
| ECMP inside each AS | Different flows take different paths at the same time | Keep one ordered flow on one 5-tuple. See [[10 - IP Forwarding and Route Lookup]] |
| Anycast catchment moves | The peer suddenly has no memory of the connection | Make state portable or recoverable, or move to unicast |
| Hijack or leak | Traffic crosses, or ends at, the wrong network | Authenticate the peer and encrypt. The network layer promises neither |

The host is not entirely powerless. If both ends have several addresses, they hold several paths whose failures are partly independent, and they can switch in a few round trips rather than wait for BGP. This is the reasoning behind connection migration and multipath in [[24 - QUIC]] and [[23 - SCTP, MPTCP and Other Transports]].

## Worked examples

> [!info] How these examples were built
> The byte dumps were assembled offline in Python and decoded again with scapy to check the lengths. Nothing was sent or captured. The path-hunting trace comes from a small offline model. All addresses and AS numbers are documentation values.

### Decode an OPEN

AS 64500 opens a session with BGP Identifier 192.0.2.1 and offers four capabilities.

```text
0000  ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff
0010  00 30 01 04 fb f4 00 5a c0 00 02 01 13 02 11 01
0020  04 00 01 00 01 02 00 09 01 03 41 04 00 00 fb f4
```

| Bytes | Field | Value |
|---|---|---|
| `ff` x 16 | Marker | All ones |
| `00 30` | Length | 48 |
| `01` | Type | OPEN |
| `04` | Version | 4 |
| `fb f4` | My Autonomous System | 0xfbf4 = 64500 |
| `00 5a` | Hold Time | 90 s |
| `c0 00 02 01` | BGP Identifier | 192.0.2.1 |
| `13` | Optional Parameters Length | 19 |
| `02 11` | Parameter type 2 (capabilities), length | 17 |
| `01 04 00 01 00 01` | Capability 1, multiprotocol | AFI 1, reserved, SAFI 1: IPv4 unicast |
| `02 00` | Capability 2 | Route refresh |
| `09 01 03` | Capability 9, BGP Role | 3 = Customer: "I am your customer" |
| `41 04 00 00 fb f4` | Capability 65, 4-byte ASN | 64500 |

Check the lengths. Capabilities: 6 + 2 + 3 + 6 = 17. Parameter: 2 + 17 = 19. Message: 19 (header) + 10 (fixed OPEN fields) + 19 = 48 = 0x30.

If the peer proposes 180 s, both use min(90, 180) = 90 s, and a KEEPALIVE goes out about every 30 s.

### Decode an UPDATE

The same router announces 203.0.113.0/24, which it learned from AS 64496, to an external peer.

```text
0000  ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff
0010  00 3a 02 00 00 00 1f 40 01 01 00 40 02 0a 02 02
0020  00 00 fb f4 00 00 fb f0 40 03 04 c0 00 02 01 c0
0030  08 04 fb f4 00 64 18 cb 00 71
```

| Bytes | Field | Value |
|---|---|---|
| `00 3a` `02` | Length, Type | 58, UPDATE |
| `00 00` | Withdrawn Routes Length | 0 |
| `00 1f` | Total Path Attribute Length | 31 |
| `40 01 01 00` | ORIGIN | Flags 0x40 (well-known, transitive), 1 byte, IGP |
| `40 02 0a` | AS_PATH header | 10 bytes follow |
| `02 02` | Segment | AS_SEQUENCE with 2 ASNs |
| `00 00 fb f4` `00 00 fb f0` | ASNs | 64500, 64496. The origin is the last one |
| `40 03 04 c0 00 02 01` | NEXT_HOP | 192.0.2.1 |
| `c0 08 04 fb f4 00 64` | COMMUNITIES | Flags 0xc0 (optional, transitive), 64500:100 |
| `18 cb 00 71` | NLRI | 0x18 = 24 bits, then 203.0.113 |

The attributes add up to 4 + 13 + 7 + 7 = 31 bytes. The NLRI has no length field. It is what remains: 58 - 23 - 0 - 31 = 4 bytes.

The ASNs take 4 bytes each only because both sides advertised capability 65. **The same attribute type has two encodings, and the correct one depends on what was said in the OPEN.** A capture that misses the OPEN cannot always be decoded with certainty.

Withdrawing the prefix later takes 27 bytes: 19 + 2 (withdrawn length = 4) + 4 (prefix) + 2 (attribute length = 0). No reason is given.

### Why packing matters

With those 31 bytes of attributes, one 4096-byte UPDATE has 4096 - 23 - 31 = 4042 bytes left for NLRI, which is room for 1,010 prefixes of 4 bytes.

Take 1,050,000 prefixes of 4 bytes:

- One prefix per UPDATE: 1,050,000 x 58 = 60.9 MB.
- Perfectly packed: 1,040 messages, about 4.3 MB.

Real tables fall between, because prefixes can share an UPDATE only if *all* their attributes are equal. Any attribute that varies per prefix destroys the packing.

### Compare five candidate routes

A router in AS 64500 has these routes to 203.0.113.0/24. All next hops are reachable.

| Route | LOCAL_PREF | AS_PATH | ORIGIN | MED | Learned by | Interior cost |
|---|---|---|---|---|---|---|
| A | 100 | 64501 64496 | IGP | 0 | eBGP | 0 |
| B | 200 | 64502 64503 64496 | IGP | 50 | iBGP | 30 |
| C | 200 | 64502 64505 64496 | IGP | 10 | iBGP | 40 |
| D | 200 | 64504 64503 64496 | IGP | 90 | iBGP | 20 |
| E | 200 | 64504 64503 64503 64496 | IGP | 0 | eBGP | 0 |

1. **LOCAL_PREF.** A is removed, although it has the shortest path. The operator prefers the others, perhaps because they are customer routes.
2. **AS_PATH length.** B, C and D have 3. E has 4 because of prepending, so it is removed.
3. **ORIGIN.** Equal.
4. **MED.** B and C both come from AS 64502, so they are compared: 10 beats 50, and B is removed. D comes from AS 64504, so its MED of 90 is not compared with anything.
5. **eBGP over iBGP.** Both are iBGP.
6. **Interior cost.** D (20) beats C (40). **D wins.**

D has the worst MED of all. That is correct: MED values from different neighbours have no common scale.

### MED breaks ordering

Three external routes tie on everything up to MED, and have equal interior cost.

| Route | Neighbour AS | MED | BGP Identifier |
|---|---|---|---|
| A | 64501 | 20 | 192.0.2.1 |
| B | 64502 | 0 | 192.0.2.2 |
| C | 64501 | 10 | 192.0.2.3 |

In pairs: A beats B (lower identifier), B beats C (lower identifier), and C beats A (lower MED, same neighbour). That is a circle, so no ordering exists.

RFC 4271 is still well defined, because it eliminates over the *whole set*. C removes A by MED, then B beats C. The answer is B. An implementation that walks a list in pairs and keeps the winner gets a different answer for each arrival order:

| Order of arrival | Steps | Result |
|---|---|---|
| B, C, A | B beats C, then A beats B | A |
| A, B, C | A beats B, then C beats A | C |
| C, A, B | C beats A, then B beats C | B |

This leaves out the "keep the current external route" rule to keep the example small.

### Path hunting, step by step

Four ASes (64501 to 64504, written 1 to 4) are all connected to each other and each is connected to origin O. All prefer the shortest path, then the lowest neighbour, and export everything to everyone. O withdraws its prefix. The model runs in synchronous rounds.

| Round | AS 1 uses | AS 2 uses | AS 3 uses | AS 4 uses | UPDATEs sent |
|---|---|---|---|---|---|
| Before | O | O | O | O | |
| 1 | 2 O | 1 O | 1 O | 1 O | 12 |
| 2 | none | 3 1 O | 1 2 O | 1 2 O | 12 |
| 3 | none | none | 4 1 2 O | 2 3 1 O | 9 |
| 4 | none | none | none | none | 6 |

Every path used after the first row is already dead. The model gives 4 rounds and 39 messages for 4 ASes. With 5 ASes it is 5 rounds and 76 messages, and with 6 it is 6 rounds and 130.

If the first round is immediate and each of the other three waits for a full MRAI of 30 s (with the standard jitter factor of 0.75 to 1.0), the hunt lasts 3 x 22.5 = 67.5 s up to 3 x 30 = 90 s.

The model is deliberately harsh. If the four were peers that follow the export table above, none would pass a peer's route to another peer, and the hunt would end after one step. **Restrictive policy speeds up convergence.**

### Validate routes against a ROA

One VRP exists: prefix 2001:db8::/32, maximum length 48, AS 64496.

| Route | AS_PATH | Covered? | Origin matches? | Length allowed? | State |
|---|---|---|---|---|---|
| 2001:db8::/32 | 64500 64496 | Yes | Yes | 32 <= 48 | Valid |
| 2001:db8::/32 | 64500 64511 | Yes | No | 32 <= 48 | Invalid |
| 2001:db8:5:1::/64 | 64500 64496 | Yes | Yes | 64 > 48 | Invalid |
| 203.0.113.0/24 | 64500 64511 | No | | | NotFound |
| 2001:db8:5::/48 | 64511 64496 | Yes | Yes | 48 <= 48 | **Valid, but may be forged** |

The last row shows the danger of a loose maximum length. AS 64511 invents a path that ends in the right origin. If AS 64496 announces only the /32, the forged /48 has no competitor and wins everywhere by longest prefix match. A ROA for exactly the /32 would make it Invalid.

### Failure detection time

A router dies silently behind an Ethernet switch, so the neighbour's link stays up.

| Method | Settings | Time to detect |
|---|---|---|
| Hold timer, RFC suggestion | 30 s / 90 s | 60 to 90 s, depending on when the last KEEPALIVE arrived |
| Hold timer, FRRouting traditional default | 60 s / 180 s | 120 to 180 s |
| BFD, illustrative | 300 ms x 3 | At most about 0.9 s |

This is only the first of the four parts of convergence.

## Design lessons

**1. Say what to do with the unknown, inside the message itself.** BGP's Optional and Transitive flags tell a router that has never heard of an attribute whether to drop it or carry it. AS4_PATH used this to move 32-bit ASNs through routers that knew only 16-bit ones (RFC 6793 section 3), with no flag day. *Trade-off:* data travels through parties that cannot check it. *Evidence:* RFC 7606 section 1 describes unknown malformed attributes being "tunneled" to distant routers, where they reset the wrong sessions.

**2. Scale the error response to the damage.** Closing the connection on any error is simple and looks safe, but it turns one bad item into a total loss, and it repeats when the same item returns. *Decision:* keep framing errors fatal and make content errors local. *Trade-off:* more parsing rules, and possible inconsistency inside the network, which RFC 7606 section 6 admits. *Design hint from the same RFC:* put the identifiers you need for recovery first.

**3. Negotiate features, not versions.** BGP has been version 4 throughout, while capabilities carried many extensions. Two rules make that work: use a feature only when both sides offer it, and ignore unknown ones (RFC 5492 section 3). *Trade-off:* capabilities are agreed per hop, while routes travel many hops. RFC 8654 section 4 shows the consequence: a route in a message above 4,096 bytes may be unreachable beyond a neighbour that lacks the extension.

**4. Test liveness in both directions.** A heartbeat from the peer proves that it can send. It does not prove that it can receive. BGP needed a new timer for this 18 years after RFC 4271 (RFC 9687 section 3). *Decision:* require evidence of progress on your own output, such as acknowledged data. *Trade-off:* a slow peer may be cut off, so the recommended limit is generous.

**5. Send incremental state, but plan for resynchronisation.** Sending only changes keeps steady-state cost low. It also makes any lost or ignored change permanent. BGP had to add route refresh, an End-of-RIB marker, and treat-as-withdraw in place of ignoring. *Decision:* if you send deltas, define from the start "send it all again", "that was everything", and what replaces what.

**6. Carrying the path prevents loops, but does not carry the cause.** AS_PATH removes counting to infinity. Hunting remains because a withdrawal does not say which element failed. *Decision:* when you withdraw or fail, consider saying why and at what point. *Trade-off:* a cause reveals internal topology and is a further claim that can be forged. *Evidence:* the trace above, and RFC 7938 section 5.1, which limits hunting by AS numbering instead.

**7. Rate limiting and convergence pull against each other.** MRAI merges changes and so saves messages, and it multiplies the time of each exploration round. *Decision:* let the first change pass at once and damp only repetition. RFC 7938 section 7.2 notes that initial withdrawals are commonly not affected by the timer.

**8. Avoid preferences that depend on which others are present.** RFC 4271 section 9.1 forbids the preference function from looking at other routes, and then MED does it anyway. The result is order-dependent choices, and with route reflectors even endless oscillation (RFC 5004 section 4 gives an example). *Decision:* keep every comparison a total order. If you need context, define it over the whole set.

**9. A secure default is worth breaking habits for.** Accept-and-announce-all was the easy start in the early internet and later amplified mistakes. RFC 8212 appendix A describes a two-release path for changing a default. *Trade-off:* existing users are surprised, as the RFC says directly. It is far cheaper to be strict in the first version.

**10. Security must reward the first adopter.** ROV has a NotFound state, so it can be deployed by one network at a time, and it does help that network. BGPsec signs everything but needs an unbroken chain of participants. *Decision:* define the state "this peer has not signed", choose its treatment on purpose, and ask what the first 1% of users gain.

**11. Do not put volatile local facts into widely copied state.** Some operators tagged routes with their local RPKI result as a community. Every change in the validator's view then became updates sent to the whole internet. RFC 10102 sections 4.3 and 4.4 describe the resulting floods and cite a 2024 study in which 8% to 10% of observed UPDATE messages carried such tags. *Decision:* before adding a field to shared state, ask how often it changes and who must hear each change.

**12. Expect the path to change, and own your recovery.** The network does not tell endpoints about a new path, and repair may take minutes. *Decision for transports:* separate connection identity from addresses, validate a new path before trusting it, and reset congestion and delay estimates when the path is really new (RFC 9000 section 9.4). **Rule of thumb:** make "how long do we keep trying" a documented parameter and test it with holes of 1, 30 and 180 seconds, because these roughly match a fast local repair, ordinary BGP convergence, and a hold timer expiry.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Session stays in Active or Connect | TCP 179 blocked, wrong peer address or source address, no route to the peer, or a mismatch in authentication or TTL security | Test reachability from the configured source address, then check filters, then keys and GTSM on both sides |
| Session resets just after OPEN | Wrong ASN, unacceptable hold time, or mismatched BGP Role | Read the NOTIFICATION code and subcode. It names the reason |
| Session comes up, then fails at each hold timer expiry while the first large table is sent | Path MTU black hole. OPEN and KEEPALIVE are small and pass. Full-size UPDATE segments are lost, and later KEEPALIVEs wait behind them in the TCP stream | Fix the MTU or the filtered ICMP. A lower TCP maximum segment size confirms the diagnosis |
| Session is Established, but no routes are accepted or sent | No explicit policy on an eBGP session (RFC 8212), or the address family was not negotiated | Configure import and export policy, and check capabilities |
| Route is in the BGP table but not in the FIB | NEXT_HOP cannot be resolved, often an external address on an iBGP route | Carry that subnet in the interior protocol, or have the border router announce itself as next hop |
| Some internal routers miss a route | Incomplete iBGP mesh, or a non-client treated as if it were a client | Complete the mesh or correct the reflector's client list |
| Traffic for your prefix disappears or detours | More-specific hijack or a route leak | Look at outside route collectors, contact the upstream networks, announce equally specific prefixes if possible. Have accurate ROAs in advance |
| Your own new prefix is unreachable from parts of the internet | A ROA makes it Invalid (wrong ASN, or longer than the maximum length), or it is longer than /24 or /48 | Update the ROA *before* the announcement, and announce an acceptable length |
| Session drops when a neighbour makes a mistake | Maximum-prefix limit was reached | It worked as intended. Fix the leak, then re-enable |
| After a repair, traffic stays on the backup path | BGP wedgie, a second stable state (RFC 4264) | Reset the backup session on purpose, and review the preference communities |
| Long flows to an anycast service reset while short ones work | Catchment changed, or packets of one flow reach different sites | Use anycast only for first contact, or share connection state between sites |
| Stale routes remain although the peer looks alive | Peer reads nothing (zero receive window) | Use software with a send hold timer, and watch the TCP send queue |

## Debugging

Work in the order in which a route travels. At each point, ask whether the route is present and what was changed.

1. **TCP.** Is there a connection on port 179? Is the send queue growing?
2. **Session.** Which state? What was the last NOTIFICATION, from which side?
3. **Capabilities.** Did both sides agree on the address family?
4. **Adj-RIB-In.** Did the neighbour send the route? With which attributes?
5. **Import policy and validation.** Was it filtered or changed?
6. **Decision.** Which route won, and at which step?
7. **Routing table and FIB.** Is it installed with the expected next hop?
8. **Adj-RIB-Out.** What is sent to each neighbour?
9. **The outside view.** What do other networks see? Your own router cannot tell you.

FRRouting (FRR) is an open-source routing suite for Linux. Examples for steps 1 to 8:

```bash
ss -tnoi '( sport = :179 or dport = :179 )'
vtysh -c 'show bgp ipv4 unicast summary'
vtysh -c 'show bgp ipv4 unicast neighbors 192.0.2.2'
vtysh -c 'show bgp ipv4 unicast 203.0.113.0/24'
vtysh -c 'show bgp ipv4 unicast neighbors 192.0.2.2 advertised-routes'
ip route show proto bgp
ip route get 203.0.113.10
```

Notes on reading them:

- In `ss` output, a large and constant Send-Q on an established BGP connection means that the peer is not reading or the path is losing large packets.
- The detailed view of one prefix lists all candidates and marks the best one.
- FRR shows `(Policy)` in place of a prefix count when RFC 8212 behaviour blocks a session.
- In a packet capture (`tcp port 179`), a NOTIFICATION is the most useful message. After RFC 4271, codes 7 (ROUTE-REFRESH error), 8 (send hold timer expired) and 9 (loss of link-state database synchronisation) were added.

For step 9, use public **looking glasses** (routers that answer read-only queries) and **route collectors** such as RIPE RIS and RouteViews. Compare several places. To study the reverse path, you need a traceroute *from* the far end, since a forward traceroute shows only one direction. See [[36 - Measuring and Debugging Networks]].

### Where standards and implementations differ

The implementation checked is FRR at tag `frr-10.7.1`.

| Topic | Standard | FRR | What it means |
|---|---|---|---|
| Policy required on eBGP | No explicit policy means no routes in or out (RFC 8212 section 3). An option to deviate is allowed | Required in the `traditional` profile, **off** in the `datacenter` profile (`bgpd/bgp_vty.c`) | With the datacenter profile, an eBGP session without filters accepts and announces everything |
| TCP connection attempt fails | Connect moves to Idle, unless the DelayOpenTimer is running (RFC 4271 section 8.2.2) | Connect moves to Active (`bgpd/bgp_fsm.c`) | An unreachable peer is shown as Active, not Idle |
| Hold time | 90 s suggested (RFC 4271 section 10) | 180 s, keepalive 60 s (`bgpd/bgpd.h`) | Slower detection, unless the peer proposes less |
| Connect retry | 120 s suggested | 30 s | Faster reconnection |
| MRAI | 30 s eBGP, 5 s iBGP suggested | 0 for both | Faster convergence, more messages |
| Send hold timer | Default should be the greater of 8 minutes or twice the *negotiated* hold time (RFC 9687 section 6) | Twice the *configured* hold time, checked when a message is queued (`bgpd/bgp_packet.c`) | With defaults, a stuck peer is dropped after about 6 minutes, not 8 |
| MED | Eliminate over the whole set (RFC 4271 section 9.1.2.2) | Pairwise unless `bgp deterministic-med` is set. It is off in the traditional profile | The best route can depend on the order of arrival |
| Order of decision steps | Preference first, then AS_PATH length | Local *weight* before LOCAL_PREF, and locally originated routes before AS_PATH length | Allowed as local policy, but the choice may differ from other vendors |
| Last tie-break | Lowest peer address (RFC 4271 section 9.1.2.2, step g) | The code prefers the lower address (`bgpd/bgp_route.c`), but the user guide says higher (`doc/user/bgp.rst`) | Trust the code and the RFC here |

> [!warning] Check your profile before you connect to another network
> Turning off the policy requirement is reasonable inside one datacenter. On a session with an outside network, it removes the protection against announcing your whole table by accident.

## Checklist

For anyone who runs BGP with another network:

- [ ] Every eBGP session has an explicit import and export policy. **Documented**, RFC 8212.
- [ ] Imports from customers are limited to their own prefixes, and there is a maximum-prefix limit. **Documented**, RFC 7454 sections 6 and 8.
- [ ] Routes from providers and peers are never exported to other providers or peers. **Documented**, RFC 9234 section 3.1. Use BGP Roles where both sides support them.
- [ ] ROAs exist for all announced prefixes and list exactly what is announced. **Documented**, RFC 9319 section 5.
- [ ] Invalid routes are dropped. **Rule of thumb**, common practice but a local decision under RFC 6811. Test it by logging the Invalid routes for a week before dropping them.
- [ ] TCP port 179 is filtered. GTSM is used on directly connected peers, and TCP-AO where it is available. **Documented**, RFC 7454 sections 4 and 5.
- [ ] Maintenance uses graceful shutdown. **Documented**, RFC 8326.

For anyone who designs a protocol that crosses the internet:

- [ ] It does not assume symmetric delay, stable delay, or one fixed path MTU.
- [ ] It survives a complete outage of a chosen, documented length.
- [ ] It treats ICMP unreachable messages as hints.
- [ ] It authenticates the peer end to end, because an address proves nothing.
- [ ] If servers may be anycast, the first exchange fits in one packet and needs no server state, or there is a handover to unicast.
- [ ] Unknown extensions have a defined treatment, carried in the message.
- [ ] A malformed item damages only itself, unless framing is lost.

## Try it yourself

1. **Watch a session form.** Goal: connect two network namespaces with a virtual Ethernet pair, run FRR in each with different private ASNs, and capture the session. Observe the order of messages, the capabilities offered, and what happens when only one side has a policy.
2. **See path hunting.** Goal: build four fully meshed ASes plus one origin, and withdraw the prefix. Observe the sequence of AS_PATHs in one router's log. Compare an advertisement interval of 0 with one of 10 seconds, and then add valley-free export filters.
3. **Beat a shorter path.** Goal: let two ASes announce the same prefix, then have one of them announce a more specific part. Observe which attributes stop mattering.
4. **Break a flow with anycast.** Goal: announce one address from two namespaces and move the route in the middle of a TCP transfer. Observe what the client sees, and how a request-response exchange over UDP differs.

## Sources

**Standards and other RFCs** (text and update status checked in the RFC index, December 2026)

- RFC 4271, A Border Gateway Protocol 4 (BGP-4), with verified errata. Updated by RFCs 4724, 6286, 6608, 6793, 7606, 7607, 7705, 8212, 8654, 9072, 9687 and 9774
- RFC 4456, BGP Route Reflection; RFC 5065, Autonomous System Confederations for BGP; RFC 9107, BGP Optimal Route Reflection; RFC 7911, Advertisement of Multiple Paths in BGP
- RFC 4760, Multiprotocol Extensions for BGP-4; RFC 5492, Capabilities Advertisement with BGP-4; RFC 6793, BGP Support for Four-Octet AS Number Space; RFC 8654, Extended Message Support for BGP
- RFC 2918, Route Refresh Capability for BGP-4; RFC 4724, Graceful Restart Mechanism for BGP; RFC 8538, Notification Message Support for BGP Graceful Restart; RFC 8326, Graceful BGP Session Shutdown
- RFC 7606, Revised Error Handling for BGP UPDATE Messages; RFC 9687, BGP-4 Send Hold Timer; RFC 5004, Avoid BGP Best Path Transitions from One External to Another
- RFC 1997, BGP Communities Attribute; RFC 8092, BGP Large Communities Attribute; RFC 8642, Policy Behavior for Well-Known BGP Communities; RFC 7999, BLACKHOLE Community
- RFC 8212, Default External BGP Route Propagation Behavior without Policies; RFC 9234, Route Leak Prevention and Detection Using Roles; RFC 7908, Problem Definition and Classification of BGP Route Leaks; RFC 9774, Deprecation of AS_SET and AS_CONFED_SET
- RFC 6480, An Infrastructure to Support Secure Internet Routing; RFC 6811, BGP Prefix Origin Validation, with clarifications in RFC 8481; RFC 8210, The RPKI to Router Protocol, Version 1; RFC 9582, A Profile for Route Origin Authorizations; RFC 9319, The Use of maxLength in the RPKI; RFC 8205, BGPsec Protocol Specification; RFC 10102, Guidance to Avoid Carrying RPKI Validation States in BGP Path Attributes
- RFC 5082, The Generalized TTL Security Mechanism; RFC 5925, The TCP Authentication Option; RFC 7454, BGP Operations and Security; RFC 5882, Generic Application of Bidirectional Forwarding Detection
- RFC 4264, BGP Wedgies; RFC 2439, BGP Route Flap Damping; RFC 7196, Making Route Flap Damping Usable
- RFC 7947, Internet Exchange BGP Route Server; RFC 7938, Use of BGP for Routing in Large-Scale Data Centers
- RFC 4786, Operation of Anycast Services; RFC 7094, Architectural Considerations of IP Anycast; RFC 9199, Considerations for Large Authoritative DNS Server Operators
- RFC 9293, Transmission Control Protocol; RFC 9000, QUIC
- RFC 5398, RFC 6996, RFC 7300 and RFC 7607 for reserved AS numbers

**Draft, not a standard:** draft-ietf-sidrops-aspa-verification-34, dated 17 December 2026.

**Registry:** IANA Border Gateway Protocol (BGP) Parameters, last updated 2026-12-22, read 2026-12-24.

**Implementations:** the GitHub repository `FRRouting/frr` at tag `frr-10.7.1`; Linux v7.4 `Documentation/networking/tcp_ao.rst` and `include/uapi/linux/rtnetlink.h`.

**Measurements and history:** Geoff Huston, "BGP in 2025" and "BGP updates in 2025", APNIC Blog, January 2026; Labovitz, Ahuja, Bose and Jahanian, "An Experimental Study of Delayed Internet Routing Convergence", ACM SIGCOMM 2000 (abstract); RIPE NCC, "YouTube Hijacking: A RIPE NCC RIS case study", March 2008. All read 2026-12-24.

## Self-check questions

1. Why does BGP carry a list of ASes when a simple cost would take less space?
2. A route has the shortest AS_PATH and still loses. Name two different reasons.
3. An iBGP router shows a route in its BGP table, but packets to that prefix follow the default route. What do you check first?
4. Why does the loss of a prefix take longer to converge than its first announcement?
5. A route is RPKI Valid. Name two ways in which traffic to it can still go to the wrong network.
6. What do the Optional and Transitive flags let the protocol do that a version number cannot?
7. Why can a peer that sends KEEPALIVEs on time still be harmful, and what detects it?
8. Your protocol keeps connection state on servers behind an anycast address. What event breaks it, and what are two remedies?

> [!success]- Answers
> 1. The list detects loops directly, because a router can see itself in the path. It also gives policy something to act on. A plain cost shows neither.
> 2. Another route has a higher LOCAL_PREF, which is compared first. Or a more specific prefix exists, which wins in forwarding before any attribute counts. An unresolvable next hop is a third reason.
> 3. Whether the NEXT_HOP can be resolved. External next hops are normally passed unchanged over iBGP, so the interior protocol must know that address.
> 4. A new best route is accepted at once. After a loss, each router tries its remaining routes, which may depend on the same dead origin, and must wait for each to be withdrawn. The advertisement interval can slow every round.
> 5. A forged path that ends in the correct origin, especially for a more specific prefix that a loose ROA allows. Or a route leak, where the origin is correct but the path is not intended.
> 6. They give a router instructions for a single unknown attribute: carry it or drop it. New features can then cross old routers. A version number only says that two neighbours differ.
> 7. It may not be reading. Withdrawals never reach it, and it forwards on stale routes. A send hold timer detects that nothing can be delivered to it.
> 8. A route change moves the client to another site that lacks the state. Remedies: hand over to a unicast address after first contact, share or encode the state so any site can continue, or allow a fast resume.

**Next:** [[13 - NAT, Firewalls and Middleboxes]]
