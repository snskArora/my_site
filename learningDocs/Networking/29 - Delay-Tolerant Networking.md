#networking #l4 #design

# Delay-Tolerant Networking

> [!abstract] What you will learn
> - Which assumptions inside TCP/IP fail when a round trip takes minutes, or when no complete path exists.
> - How store-carry-forward replaces the end-to-end connection, and what it demands from every node.
> - The Bundle Protocol version 7 format, decoded byte by byte.
> - Who is responsible for reliability when nobody can wait for an acknowledgement, and what happened to custody transfer.
> - How convergence layers (TCPCLv4, LTP, UDP) carry bundles, and how LTP sets timers without measuring a round trip.
> - How routing works over a timetable of contacts, with a worked example where waiting is faster than sending now.
> - How BPSec protects data at rest, and where it still leaves gaps.
> - What an ordinary protocol can borrow: self-contained messages, explicit lifetimes, late binding and long-lived idempotency.

## Summary

Most protocols in this series assume a live path. The sender transmits, the receiver answers soon, and silence means something is broken. **Delay-tolerant networking** (DTN) is the design for places where that is false: a rover behind a planet, a sensor visited by a boat once a week, a satellite that sees a ground station for a few minutes per orbit.

The answer is **store-carry-forward**. A message moves one hop, is kept in storage until the next hop becomes reachable, and moves again. Source and destination need never be connected at the same moment. The unit is a **bundle**: application data packed together with everything the network and the receiver need to handle it alone. The protocol is the **Bundle Protocol** (BP), now version 7, RFC 9171.

Six ideas carry the topic:

1. **Move the state from the ends into the message.** There is no session to consult, so each bundle names its source, destination, creation time and lifetime.
2. **Storage is part of the network.** A router queue holds packets for milliseconds. A DTN node may hold bundles for days, across restarts.
3. **Reliability is mostly hop by hop.** BP itself does not ensure delivery (RFC 9171, section 3.2). Reliable links below it and the application above it do.
4. **Time replaces feedback.** Routes come from a schedule of future contacts. Timers come from known distance, not from measured round trips.
5. **Names are bound to addresses late**, at each hop, because an address chosen at the source may be wrong on arrival.
6. **Security must travel with the data.** A secure channel protects one hop. The bundle also has to be safe while it sits in somebody's storage.

| Question | Ordinary internet transport | DTN |
|---|---|---|
| Does a complete path exist now? | Assumed | Not needed |
| Who keeps data until it is safe? | The sender | Whichever node holds the bundle |
| How is loss found? | Acknowledgements within a round trip | Per hop, plus lifetime expiry |
| How is a route chosen? | Current topology | Current and future contacts |
| When does the name become an address? | Once, at the source (DNS) | At every hop |
| Typical unit | Packet of about 1500 bytes | Bundle of any size |

> [!info] Status in one paragraph
> The architecture is RFC 4838 (2007, Informational). BPv6 was RFC 5050 (2007, Experimental). BPv7 is RFC 9171 (2022, Proposed Standard), updated by RFC 9713 and RFC 9758, and does not interoperate with RFC 5050. The space agencies' standards body, CCSDS (Consultative Committee for Space Data Systems), publishes its own related books. Linux v7.4 has no Bundle Protocol in the kernel: BP nodes are user-space programs.

## Which assumptions break

RFC 4838 (section 2) lists the assumptions built into the Internet architecture that do not hold in some environments. The important ones, with the mechanism that depends on each:

| Assumption | What relies on it | What happens without it |
|---|---|---|
| An end-to-end path exists for the whole session | TCP connections, TLS sessions, any request and reply | The connection never opens, or dies in each gap |
| Feedback is timely and stable | Retransmission timers, congestion control | The timer fires too early, or the sender learns about loss hours late |
| End-to-end loss is small | Retransmission from the source | Each repair crosses the whole path again |
| All nodes speak TCP/IP | Everything above it | Some links have no IP at all |
| Endpoint security is enough | TLS | Scarce links and storage are spent on unauthorised traffic before any endpoint sees it |
| One route is sufficient | Single best path forwarding | The best route may exist only later |

### Delay alone is enough to break TCP

You do not need a broken path. Distance does it. Using the light-time figures worked out below, one round trip to Mars takes at least 6 minutes.

Linux v7.4 retries a TCP SYN 6 times by default, and its documentation says the attempt finally fails after 131 seconds:

```properties
net.ipv4.tcp_syn_retries = 6
net.ipv4.tcp_syn_linear_timeouts = 4
```

A default Linux host therefore gives up on a connection to Mars before the first SYN could be answered. Raising the limit does not rescue the design. RFC 5325 (section 2.2) applied the TCP throughput equation to an 8-minute round trip: holding a steady 1 Mbit/s with 1500-byte packets needs a loss event rate of 4.68 * 10^(-10), which it calls unrealistic on deep-space links. Handshakes and slow start add more round trips on top.

### Delay and disruption are different problems

- **Delay** is distance. It is large but known: orbital mechanics gives it in advance.
- **Disruption** is absence of a path. It may be *scheduled* (a satellite pass), *predicted* from history, or *opportunistic* (a vehicle drives by). RFC 4838 (section 3.8.1) defines these types of contact, plus *persistent* and *on-demand* contacts.

A geostationary satellite path has delay but no disruption. Tuned transports handle it, see the satellite section of [[17 - Carrier and WAN Networks]]. A sensor in a valley has disruption but almost no delay. DTN pays off when there is disruption, or when delay is so large that interaction is pointless.

## Store-carry-forward

```mermaid
sequenceDiagram
  participant R as Rover
  participant O as Orbiter
  participant G as Ground station
  participant C as Control centre
  Note over R,O: Contact 1: orbiter overhead
  R->>O: bundle
  Note over O: Stored. No link to Earth yet
  Note over O: Carried along the orbit
  Note over O,G: Contact 2: Earth in view
  O->>G: same bundle, minutes of light time
  Note over G,C: Continuous internet path
  G->>C: same bundle, over TCP
```

Three terms, all from RFC 4838 (section 3.8):

- A **contact** is a period in which the link has capacity, and its capacity and delay can be treated as constant.
- The **volume** of a contact is capacity multiplied by duration. It is the number of bits you can move before the door closes.
- A bundle waits in storage for a contact. This is why storage must be *persistent*: RFC 4838 (section 3.1) expects stored bundles to survive system restarts.

"Carry" is meant literally. RFC 9171 (section 1) lists physical movement of the node as a way to move data. A bus with a disk is a valid link with high volume and terrible latency.

The price is a new scarce resource. Storage can fill, so it needs admission control and protection. RFC 4838 (sections 3.1 and 3.13) says this openly: long-term storage raises congestion and denial-of-service problems that a packet router does not have. How to make stored state survive a crash is the subject of [[49 - Durable State - Write-Ahead Logs and Crash Recovery]].

## The architecture

BP is an **overlay**. It runs above whatever transport or link each region offers, and below the application.

```mermaid
flowchart LR
  subgraph N1["Source node"]
    A1["Application agent"] --> B1["Bundle Protocol Agent"]
    B1 --> C1["LTP adapter"]
  end
  subgraph N2["Relay node"]
    C2["LTP adapter"] --> B2["Bundle Protocol Agent<br/>and storage"]
    B2 --> C3["TCPCL adapter"]
  end
  subgraph N3["Destination node"]
    C4["TCPCL adapter"] --> B3["Bundle Protocol Agent"]
    B3 --> A3["Application agent"]
  end
  C1 -->|"radio link"| C2
  C3 -->|"internet"| C4
```

| Term (RFC 9171, section 3.1) | Meaning |
|---|---|
| **BPA** (Bundle Protocol Agent) | The part of a node that executes the protocol |
| **Application agent** | The user of the service. One part handles application data, another handles administrative records |
| **CLA** (convergence-layer adapter) | The driver that sends and receives whole bundles over one kind of network |
| **ADU** (application data unit) | What the application hands over |
| **Endpoint** | A set of zero or more nodes that share a name. A *singleton* endpoint has exactly one |
| **Registration** | A node's membership of an endpoint, either *active* (deliver now) or *passive* (hold until polled) |

A registration is worth a second look. It is like a `bind()` that outlives the program. RFC 4838 (section 4.1) explains why: the answer to a request may arrive after the process, or even the host's uptime, has ended.

### What a convergence layer must provide

The contract is short (RFC 9171, section 7.2): send a bundle to a reachable node, tell the BPA how that ended, and deliver received bundles. One further duty is easy to miss. End-to-end congestion control cannot work over very long round trips, so each convergence-layer protocol MUST provide rate limiting or congestion control itself.

## Names and late binding

An **EID** (endpoint identifier) is a URI. Two schemes are defined:

| | `dtn` | `ipn` |
|---|---|---|
| Example | `dtn://rover/telemetry` | `ipn:2.1` |
| Form | Text node name and text demultiplexer | Numbers: node, service, and an optional allocator in front |
| On the wire | Scheme code 1, then a text string | Scheme code 2, then an array of integers |
| Groups | Yes, if the demultiplexer starts with `~` | No, always one node |
| Null endpoint | `dtn:none` | `ipn:0.0` |

RFC 9758 (2025) restructured `ipn` names. A node number is now assigned by an **allocator**, so not all numbers must come from one registry. `ipn:977000.100.1` is service 1 on node 100 of allocator 977000. Node numbers 1 to 0x3FFF of the default allocator are for private use (section 9.2), much like private IPv4 addresses, and MUST NOT cross administrative domains (section 5.5).

**Late binding** means that a name is turned into a next hop or a lower-layer address again at each hop. RFC 4838 (section 3.3.2) contrasts it with DNS, where the source fixes the address before sending. The reason is a comparison of two times: if transit takes longer than the binding stays valid, a binding made at the source is wrong on arrival. RFC 9758 (section 7.5) forbids reading location or reachability into an `ipn` number.

> [!warning] An EID in a bundle is a claim, not a proof
> BP does not verify who created a bundle. RFC 9171 (section 4.2.5.1.1) says that verifying a signature over the primary block, using BPSec, is required for that purpose.

## Bundle Protocol version 7: the format

A bundle is a sequence of **blocks**. The first is the primary block, the last is the payload, and any extension blocks sit between them. Everything is encoded in **CBOR** (Concise Binary Object Representation, RFC 8949), a compact self-describing binary format explained in [[38 - Serialization and Wire Formats]].

```text
9f                      start of an array of unknown length
  [ primary block ]     exactly one, always first, block number 0
  [ extension block ]   zero or more
  [ payload block ]     exactly one, always last, block number 1
ff                      "break": end of the array
```

The open-ended array means that a relay can add a block without rewriting a count. RFC 9171 (section 4.1) otherwise requires deterministic CBOR encoding, so that every node hashes the same bytes.

### Primary block

| Field | Meaning |
|---|---|
| Version | 7 |
| Bundle processing control flags | Bit field, see below |
| CRC type | 0 none, 1 CRC-16 (X-25), 2 CRC-32C |
| Destination EID | Where to deliver |
| Source node ID | Who created it. The null endpoint makes it anonymous |
| Report-to EID | Where status reports go. It need not be the source |
| Creation timestamp | A pair: DTN time in milliseconds, and a sequence number |
| Lifetime | Milliseconds after creation at which the payload stops being useful |
| Fragment offset, total length | Present only in fragments |
| CRC | Present if the CRC type is not 0 |

The array has 8, 9, 10 or 11 items, depending on fragmentation and CRC (section 4.3.1). The block is **immutable** from creation to delivery. This was a change from RFC 5050 (appendix A), and it is what makes an end-to-end signature over it possible.

The primary block MUST carry a CRC unless a BPSec integrity block covers it. The CRC is calculated with its own value bytes set to zero. Verified erratum 8043 makes clear that the CBOR length byte in front of the value stays unchanged.

> [!warning] Not every node enforces this
> One implementation checked for this file accepts bundles without either protection by default, so a damaged destination or lifetime can go unnoticed. See "Where standards and implementations differ" in the debugging section.

Source node ID plus creation timestamp identify the bundle. Fragments also need offset and length. This identifier is what duplicate detection, status reports and reassembly all use.

| Flag | Meaning (section 4.2.3) |
|---|---|
| 0x000001 | This bundle is a fragment |
| 0x000002 | The payload is an administrative record |
| 0x000004 | Must not be fragmented |
| 0x000020 | The application is asked to acknowledge |
| 0x000040 | Put times in status reports |
| 0x004000, 0x010000, 0x020000, 0x040000 | Report reception, forwarding, delivery, deletion |

### All other blocks

Every other block has the same frame: type, block number, block flags, CRC type, data as a byte string, and an optional CRC (section 4.3.2). A node can therefore step over a type it has never seen. The sender decides what should happen in that case, per block:

| Block flag | If the node cannot process the block (section 4.2.4) |
|---|---|
| 0x01 | (Separate purpose) copy the block into every fragment |
| 0x02 | Send a status report |
| 0x04 | Delete the whole bundle |
| 0x10 | Remove only this block |
| none of 0x04, 0x10 | Keep the block and carry on |

This is a good answer to an old question in protocol design: what to do with an unknown extension. BP does not choose one rule. The extension's author chooses, and the choice travels with the data.

Three extension blocks come with the base protocol, and every implementation must be able to process them (section 4.4):

| Block | Type | Content | Purpose |
|---|---|---|---|
| Previous Node | 6 | EID of the last forwarder | Allows a bundle to be handed back |
| Bundle Age | 7 | Milliseconds since creation | Expiry without a correct clock |
| Hop Count | 10 | Limit (1 to 255) and count | Stops forwarding loops |

BPSec adds types 11 and 12 (RFC 9172, section 11.1). The IANA registry (read 2026-12-25) also lists types 13 to 15 for custody transfer, compressed status reporting and quality of service. They come from experimental CCSDS documents.

### Time without synchronised clocks

BP uses absolute time in two places: to identify a bundle and to expire it. The clock counts milliseconds since 2000-01-01 00:00:00 UTC, and leap seconds do not affect it (section 4.2.6).

A node without an accurate clock still takes part:

- It sets the creation time to **0**, meaning unknown, and uses a sequence counter that is recommended never to reset (section 4.2.7).
- It must then include exactly one **Bundle Age** block (section 4.4.2). Each node adds the time the bundle spent with it, plus the signal travel time. Every node needs to measure only an *interval*.
- Other nodes must take the age from this block, not from the creation time (section 5.5).

The counter creates a duty to persist. If it restarts at 0 after a reboot, new bundles have the same identity as old ones. The dangerous node is the one that does not know its clock is wrong. RFC 9171 (section 8) warns that it may show unexpected behaviour. A clock that runs an hour fast deletes every arriving bundle with a lifetime under an hour. Clock discipline is covered in [[34 - DHCP, NTP and PTP]].

### Fragmentation

A node may split a bundle whose transfer would not fit in a contact (section 5.8). Each fragment is a bundle itself, with the original source and timestamp plus an offset and a total length. Fragments can take different routes and can be split again.

- **Proactive** fragmentation cuts in advance because the contact volume is known.
- **Reactive** fragmentation happens after a contact ended too early. The receiver keeps the first part as a fragment, and the sender sends the rest later (RFC 4838, section 3.9). It needs a convergence layer that reports how much arrived.

> [!warning] Fragmentation and security do not combine well yet
> A security block MUST NOT be added to a fragment (RFC 9172, section 5.2). Worse, reassembly does not restore the original primary block, so security that depends on that block cannot be verified afterwards. Erratum 8377 to RFC 9171 records this gap, and it is held for a future update of the document. If you use BPSec, have the application create bundles that fit the contacts, and set the "must not be fragmented" flag. Support in implementations is also uneven, see the table in the debugging section.

## Reliability and custody

BPv7 does **not** ensure delivery (RFC 9171, section 3.2). There are three tools, at different places.

| Tool | Who retransmits | What it proves | Status |
|---|---|---|---|
| Reliable convergence layer | The previous node | The next node received the bytes | Standard (TCPCLv4), Experimental (LTP) |
| Custody transfer | The current custodian | Another node accepted responsibility | In BPv6, not in BPv7. New work is experimental or draft |
| End-to-end acknowledgement by the application | The source | The application has it | Up to the application |

### What custody was

In RFC 4838 (section 3.10), a **custodian** promises to keep a bundle until another custodian accepts it. The source can then free its storage soon after the first hop instead of after a full round trip. The RFC compares the step to a database commit. It is attractive when the source is a small device with little memory.

### Why it left the core

RFC 9171 gives no reasons for the move. The following is this file's own summary. Custody has hard edges. A custodian on a one-way link never hears the acceptance signal. A full custodian must break its promise or refuse new traffic. The retransmission timer needs an estimate of when the answer could arrive, which depends on contacts that the custodian may not know. Also, custody is not end-to-end reliability: a custodian can still fail.

RFC 9171 (appendix A) removed custody and pointed to a separate document on **bundle-in-bundle encapsulation** (BIBE). That is no longer where it lives. The current working-group draft, draft-ietf-dtn-bibe-02 (November 2026), is only a tunnel and says it has no acknowledgement or retransmission. Custody continues in an experimental CCSDS document (734.6-O-1, named in the IANA registry) and in an individual draft based on it, draft-flentge-dtn-bpv7-custody-transfer-01. That draft limits itself to small, well-managed networks and does not prescribe timers. Both drafts are work in progress.

> [!tip] The lesson from custody
> Handing responsibility to the next hop saves storage at the source. It does not remove the need for an end-to-end check. [[50 - Protocol Design - Principles]] covers the end-to-end argument, and this is a clear case of it.

### Status reports

A bundle can ask for a report when it is received, forwarded, delivered or deleted. RFC 9171 (section 5.1) calculates that a single bundle could cause 1 + 2(N-1) reports on a path of N nodes. For that reason, report generation MUST be disabled by default. A delivery report says only that the payload reached the application agent, not that the application processed it (section 5.7).

## Convergence layers

| | TCPCLv4 | LTP | UDP |
|---|---|---|---|
| Specification | RFC 9174, Proposed Standard | RFC 5326, Experimental. CCSDS 734.1-B-1 | RFC 7122, Experimental |
| Use | Internet and other continuous paths | Long-delay point-to-point radio links | Local or isolated networks |
| Reliability | From TCP, plus acknowledgement of each segment | Own retransmission, for the part you choose | None |
| Setup | TCP, contact header, TLS, session negotiation | None | None |
| Congestion control | TCP | None, rate control only | None. MUST be added for real traffic outside isolated networks |
| IANA port | TCP 4556 | UDP 1113 when run over UDP | UDP 4556 |

RFC 9171 (section 5.4) requires TCPCL to be implemented by any agent that must forward bundles over the Internet.

### TCPCLv4

TCP already gives a reliable stream, so why another layer of acknowledgement? Because a TCP ACK shows only that the peer's kernel has the bytes. The sending node wants to know when it may delete its stored copy. RFC 9174 (section 5.2.3) requires an `XFER_ACK` for each segment after it has been *fully processed*. The running total also tells the sender where to cut if the connection dies.

1. Both sides send a 6-byte **contact header**: the text `dtn!`, version 4, and a flag that says TLS is available.
2. If both sides set the flag, TLS starts.
3. Each side sends `SESS_INIT`: keepalive interval, largest segment and largest bundle it will take, and its node ID.
4. Bundles flow as `XFER_SEGMENT` messages. Segments of different bundles are never interleaved, so a large bundle blocks a small urgent one. Use a second session for that (section 3.2).
5. A receiver can stop a transfer with `XFER_REFUSE`, for example because it already has the bundle (code 0x01) or has no space (0x02).

> [!warning] TLS can be stripped
> The TLS flag is sent before any protection exists. An attacker on the path can clear it. RFC 9174 (section 7.4) recommends a policy that refuses sessions without TLS. Check what your implementation does by default, see the table in the debugging section.

### LTP: reliability when a round trip is an event

LTP (Licklider Transmission Protocol) runs over one long link. It is worth studying because each decision is the opposite of TCP's, for a reason.

| TCP | LTP | Why |
|---|---|---|
| Handshake first | No handshake, no negotiation | A round trip may be longer than the contact |
| One stream in order | Many independent sessions in parallel, one block each | Waiting for one block must not leave the link idle |
| Two-way | One-way data | Spacecraft mostly send data home |
| All data reliable | Each block has a reliable **red** part, then an unreliable **green** part | Headers must arrive, some samples need not |
| Receiver acknowledges as data arrives | Sender marks **checkpoints**, and the receiver reports on them | Few acknowledgements on a thin return link |
| Timer from measured round trips | Timer calculated from known distance and schedule | The last round trip says nothing about the next |

The timer rule, from RFC 5325 (section 3.1.3):

```text
expected arrival = time the segment is radiated + 2 x one-way light time + 2 x N
N = margin for processing and queues, 2 seconds is suggested
```

The clock starts when the segment really leaves the antenna, not when it joins a queue. If the far side is known to be unable to transmit, the timer is **suspended** and later extended. LTP learns this from **link state cues**, which are signals from the system that points the antenna and holds the schedule.

LTP has no congestion control. RFC 5326 (section 1) says it is not appropriate for general use on the Internet, and over UDP it must only be used for development or in private local networks.

### UDP and newer work

RFC 7122 (section 3.2) discourages putting bundles directly in datagrams on IP networks: a bundle can be larger than any datagram, and nothing repairs loss. An update, draft-ietf-dtn-udpcl-05, adds segmentation, security and congestion signalling. Another draft, draft-ietf-dtn-btpu-05, targets one-way links and uses repetition instead of acknowledgements. The working group listing of 2026-12-25 also shows individual drafts for QUIC. All of these are drafts, not standards. Repair without a return path is the topic of [[28 - Forward Error Correction and Network Coding]].

## Routing over time

BP leaves route calculation out of scope (RFC 9171, section 1). The right method depends on what you know about future contacts.

| Knowledge | Method | Cost |
|---|---|---|
| Fixed neighbours | Static routes | None, but no reaction to change |
| Full timetable | Contact graph routing | Every node needs a correct contact plan |
| History of meetings | PRoPHET (RFC 6693, Experimental): forward to nodes more likely to meet the destination | Exchange of probabilities at each meeting |
| Nothing | Epidemic: copy to every node you meet. Spray and wait: limit the number of copies. dtn7-rs implements both | Storage and energy for copies |

### Contact graph routing

**SABR** (Schedule-Aware Bundle Routing, CCSDS 734.3-B-1, July 2019) standardises contact graph routing for space networks. Its argument (section 2.1) is simple. On the internet, news about a change travels much faster than changes happen. In space it can be the other way round, so a routing protocol would always deliver stale news. But the changes are *planned*. Give every node the plan in advance, and each can calculate routes alone.

The plan has two lists (section 2.3.1):

- **Contacts:** from node, to node, start, end, data rate.
- **Ranges:** the distance between two nodes in light seconds, for a period.

The unusual part is the graph. Its **vertices are contacts, not nodes**. An edge between two contacts means that the bundle waits in storage at the node they share. The best route is the one with the *earliest arrival*, found with a shortest-path search where the cost is time:

```text
start of sending on a contact = max(contact start, arrival over the previous contact)
arrival = start of sending + size / rate + light time + margin
```

A contact that ends before the bundle could arrive is not usable. Routes that arrive after the bundle expires are ignored, and so are routes with no volume left (section 3.2.6.9). Compare this with the link-state routing in [[13 - Routing Inside a Network - OSPF, IS-IS and BFD]], which has the same idea of a shared map, but a map of now.

What can go wrong follows from the method. A node knows its own queues, but not the queues further along the route, so a downstream contact may be full on arrival. SABR notes that this cannot be predicted accurately. It also does not define how the plan is distributed, only that it should be secured (sections 2.3.1 and B1). For critical bundles, it sends copies through all plausible neighbours (section 2.4.5).

## Security: BPSec

TLS protects a conversation between two live parties. A bundle has neither a conversation nor two live parties, and it lies in storage at nodes that may belong to someone else. **BPSec** (RFC 9172) therefore adds protection as extension blocks inside the bundle.

| | BIB (type 11) | BCB (type 12) |
|---|---|---|
| Name | Block Integrity Block | Block Confidentiality Block |
| Service | Integrity of plaintext blocks | Authenticated encryption of blocks, in place |
| May target | Primary, payload, extension blocks | Payload, extension blocks, a BIB. Never the primary block |
| Default algorithm (RFC 9173) | HMAC with SHA-2, SHA-384 by default | AES-GCM |

Design points worth copying:

- **Protection per block, not per bundle.** A relay must read the destination and update the hop count, but has no need to read the payload (RFC 9172, section 2.1).
- **Any node may add protection.** A gateway can encrypt traffic that enters a riskier region. The *security source* is recorded separately from the bundle source (section 2.2).
- **A fixed order.** Integrity is added before encryption, and encryption is removed first. The same operation cannot be applied twice to a block (sections 3.2 and 3.9).
- **Binding to the bundle.** The default integrity scope includes the primary block, so a signed block cannot be moved into another bundle (RFC 9173, section 3.2).

What BPSec does not do:

- **Hide who talks to whom.** The primary block stays readable. Tunnelling the bundle inside another one is the suggested remedy (RFC 9171, section 8).
- **Prove that a block is missing.** If an attacker removes an integrity block, no trace remains. The receiver needs a *policy* that says which protection must be present (RFC 9172, section 8.2.2).
- **Manage keys.** That is out of scope (section 6). An online handshake or a revocation check may be impossible, so keys are often placed in advance. The default contexts use symmetric keys for this reason. A context based on COSE, with public keys, is in IESG evaluation as draft-ietf-dtn-bpsec-cose-23.
- **Give forward secrecy.** The default contexts define no key exchange between the two ends. RFC 9172 (section 8.2.1) warns that bundles may persist for years, so an attacker has a long time to work on a captured one. [[30 - Cryptography for Protocol Designers]] explains the terms.
- **Prevent replay in general.** Lifetime helps, because an expired copy is dropped (section 8.2.4). Before that, the receiver must remember what it has seen (this file's own conclusion).

The same shift from channel security to object security appears on the web and in messaging, see [[32 - Application Security Objects and Group Keys]].

## Where it is used

| Place | What was reported | Source |
|---|---|---|
| PACE, a NASA Earth-observing satellite | First operational science mission to use DTN, carrying data such as battery status and orbit | NASA pages, read 2026-12-25 |
| International Space Station | Operational use by science payloads | NASA page, read 2026-12-25 |
| Laser relay demonstration | High-rate DTN sent images to the station through a relay in geosynchronous orbit | NASA page, read 2026-12-25 |
| McMurdo Station, Antarctica | One photo sent to the space station through several DTN nodes on 2017-11-20 | NASA page, read 2026-12-25 |
| Terrestrial networks | BPv7 runs over the Internet and in closed networks | RFC 9758, section 1 |

RFC 4838 (section 1) names further candidates: sensor networks with scheduled connectivity, wireless networks without stable paths, and underwater acoustic links.

**Rule of thumb: when to use it.** Use BP when at least two of these hold, and test the claim by writing down the contact timetable: no simultaneous path for a good part of the time, several hops with different link types, relays owned by more than one party. If there is one hop and one owner, a local queue with retry gives most of the benefit. If a path always exists, use a normal transport.

## Worked examples

### 1. A complete bundle, byte by byte

> [!info] Illustrative
> Built offline with a small CBOR encoder. The encoder was checked against the primary block in RFC 9173, appendix A.1.1.1, and the CRC-32C code against the standard check value 0xe3069283. Node numbers are from the private-use range.

Node 2 sends an 11-byte reading to service 2 on node 1. It was created at 2026-12-25 12:00:00 UTC and is useful for 24 hours. The bundle is 81 bytes.

```text
9f                                        bundle starts

89                                        primary block, array of 9 items
  07                                      version 7
  00                                      flags: none
  02                                      CRC type 2 (CRC-32C)
  82 02 82 01 02                          destination ipn:1.2
  82 02 82 02 00                          source node ipn:2.0
  82 02 82 02 00                          report-to ipn:2.0
  82 1b 00 00 00 c6 42 42 d2 00 00        created: 851515200000 ms, sequence 0
  1a 05 26 5c 00                          lifetime 86400000 ms
  44 2c 17 54 30                          CRC

85 0a 02 00 00 44 82 18 1e 00             hop count: type 10, block 2, limit 30, count 0
85 07 03 00 00 41 00                      bundle age: type 7, block 3, age 0 ms

86 01 01 00 02                            payload: type 1, block 1, flags 0, CRC-32C
  4b 74 65 6d 70 3d 2d 36 33 2e 32 43     11 bytes: "temp=-63.2C"
  44 fb 13 4b 2c                          CRC

ff                                        bundle ends
```

Reading one endpoint: `82` is an array of two items, `02` is the scheme code for `ipn`, `82` is again an array of two, then node `01` and service `02`.

The arithmetic:

```text
Creation time: 2000-01-01 to 2026-12-25 12:00 = 9855.5 days
               9855.5 x 86,400,000 ms = 851,515,200,000 = 0xc64242d200
Lifetime:      24 x 3600 x 1000 = 86,400,000 = 0x05265c00
Size:          1 + 40 + 10 + 7 + 22 + 1 = 81 bytes
Overhead:      81 - 11 = 70 bytes
```

The timestamp costs 9 bytes, since milliseconds since 2000 passed the 32-bit limit after 49.7 days. The 70 bytes are 86% of this small bundle, and almost nothing for a bundle of 1 MB. This is why DTN likes large units. For tiny messages, compare the techniques in [[08 - Constrained-Device Networking]].

### 2. The same bundle after one hop

> [!info] Illustrative
> Same encoder. The relay stores the bundle for 27 minutes 40.6 seconds, and the travel time to it was 183 seconds.

```text
hop count   85 0a 02 00 00 44 82 18 1e 01          count 0 -> 1
bundle age  85 07 03 00 00 45 1a 00 1c 21 90       age 0 -> 1,843,600 ms

storage 1,660,600 ms + travel 183,000 ms = 1,843,600 ms = 0x001c2190
```

The age block grew from 7 to 11 bytes. The primary block and payload did not change by a single bit, so their CRCs and any signature remain valid. Only the blocks that relays are supposed to change have changed.

### 3. Light time and what it does to TCP

> [!info] Illustrative
> Distances from the NASA planetary fact sheets for the Moon, Mars and Jupiter (read 2026-12-25). Speed of light 299,792.458 km/s. The last column is rate multiplied by round trip, at 2 Mbit/s.

| Path | Distance | One way | Round trip | Data in flight at 2 Mbit/s |
|---|---|---|---|---|
| Moon | 378,000 km | 1.26 s | 2.5 s | 0.63 MB |
| Mars, closest | 54.6 million km | 182 s | 364 s (6.1 min) | 91 MB |
| Mars, farthest | 401.4 million km | 1339 s | 2678 s (44.6 min) | 669 MB |
| Jupiter, closest | 588.5 million km | 1963 s | 3926 s (65.4 min) | 982 MB |

Now send 1 MB to Mars at its closest. Suppose TCP had endless patience, no loss, and an initial window of 10 segments of 1460 bytes that doubles in each round trip:

```text
Sent after round 1..7:  14.6, 43.8, 102.2, 219.0, 452.6, 919.8, 1854.2 KB
So 7 rounds are needed.
Time = 1 round trip (handshake) + 6 round trips + half a round trip
     = 7.5 x 364.3 s = 2732 s = 45.5 minutes

LTP or another protocol that sends at link rate at once:
Time = 182 s + 1 MB / 2 Mbit/s = 182 + 4 = 186 s = 3.1 minutes
```

TCP is slower by a factor of 14.7, and it was asking a question (how fast may I send?) whose answer the operator of a scheduled radio link already knows.

### 4. Waiting can be faster than sending

> [!info] Illustrative
> An invented contact plan, evaluated with the SABR rules (sections 2.4.3 and 3.2.6). Times are in seconds. Light time from orbit to Earth is 600 s, from the surface to orbit about 0. The light-time margin is left out.

A rover (R) creates a 50 MB bundle at time 900. Two orbiters (A and B) can relay it to Earth (E).

| Contact | From, to | Start | End | Rate |
|---|---|---|---|---|
| 1 | R, A | 1000 | 1600 | 250 kB/s |
| 2 | A, E | 5000 | 8000 | 100 kB/s |
| 3 | R, B | 3000 | 3300 | 250 kB/s |
| 4 | B, E | 3500 | 6500 | 200 kB/s |

SABR adds 3% for lower-layer overhead, so the bundle counts as 51.5 MB.

```text
Through A:  sent 1000 to 1206, waits in A until 5000
            51.5 MB / 100 kB/s = 515 s, so sent 5000 to 5515
            arrives 5515 + 600 = 6115

Through B:  waits at the rover until 3000, sent 3000 to 3206
            (contact 3 has 300 s x 250 kB/s = 75 MB of volume: enough)
            waits in B until 3500, 51.5 MB / 200 kB/s = 257.5 s
            arrives 3757.5 + 600 = 4357.5
```

The rover should let the first orbiter pass and use the second one. The bundle arrives 1757.5 s earlier. A greedy "send at the first chance" rule gets this wrong.

Two follow-ups:

- With a lifetime of 4000 s, the bundle expires at 4900. Route A is then not merely slower but useless.
- If contact 3 fails, contact 1 is already gone. Planning gives speed and takes away slack. For a bundle that must arrive, send both copies and accept a duplicate.

### 5. Fitting data into a contact

> [!info] Illustrative
> Contact of 8 minutes at 2 Mbit/s. Header sizes come from the encoder of example 1, with only a primary and a payload block.

```text
Volume = 480 s x 2,000,000 bit/s / 8 = 120 MB
Bundle = 130 MB of payload, counted with 3% overhead = 133.9 MB. It does not fit.

Largest payload that fits: 120 / 1.03 = 116.5 MB
Cut at 116,000,000 bytes:
  fragment A: offset 0,           116,000,000 bytes, 63 bytes of bundle headers
  fragment B: offset 116,000,000,  14,000,000 bytes, 67 bytes of bundle headers
  original:                       130,000,000 bytes, 57 bytes of bundle headers
```

The 73 extra bytes do not matter. The delay does: the data unit is complete only when fragment B arrives, perhaps one orbit later. If the application had created 13 bundles of 10 MB, then 11 of them would be usable after the first pass. SABR's own rule for the cut is discussed in the debugging section.

### 6. An LTP segment and its timer

> [!info] Illustrative
> Header assembled by hand from RFC 5326, sections 3.1 and 3.2. The integer code was checked against the RFC's own example (0xABC becomes 95 3c).

LTP numbers use **SDNV** (self-delimiting numeric values): 7 bits per byte, most significant group first, with the top bit set on all bytes except the last. One segment holds a whole block of 1000 bytes:

```text
03        version 0, type 3: red data, checkpoint, end of red part, end of block
02        session originator: engine 2
c6 28     session number 9000
00        no extensions
01        client service 1 = Bundle Protocol
00        offset 0
87 68     length 1000        (7 x 128 + 104)
a7 08     checkpoint serial number 5000
00        report serial number 0: not an answer to a report
...       1000 bytes of data
```

That is 12 bytes of header. The timer, with a light time of 183 s (rounded up) and N = 2:

```text
12:00:00  segment radiated
12:06:10  report expected: 2 x 183 + 2 x 2 = 370 s

12:01:00  cue: the far side stops transmitting
          its report would be ready at 12:00:00 + 183 + 2 = 12:03:05, so suspend the timer
12:31:00  cue: the far side transmits again
          extra delay = 12:31:00 - 12:03:05 = 27 min 55 s
12:34:05  new expected time: 12:06:10 + 27:55
```

Check: the report leaves at 12:31:00 and needs 183 + 2 s, which gives 12:34:05. A fixed timer would have resent the checkpoint every 6 minutes into a closed door.

**How many rounds?** Assume a block of 1000 segments and 1% independent loss. The chance that no segment is lost is 0.99^1000, or about 0.004%, so at least one repair is nearly certain. After one repair, the chance of being complete is 0.9999^1000 = 90.5%. After two, it is 99.9%. Each repair costs a full round trip, at least 364 s to Mars. Adding redundancy in advance is often the better trade.

### 7. What reliability and security cost in bytes

> [!info] Illustrative
> TCPCLv4 sizes added up from the message layouts in RFC 9174, sections 5.2.2 and 5.2.3. The integrity block is the one printed in RFC 9173, appendix A.1.3.3.

```text
1,000,000-byte bundle over TCPCLv4 in segments of 65,536 bytes: 16 segments
  first segment header: 1 + 1 + 8 + 4 + 8 = 22 bytes
  other headers:        1 + 1 + 8 + 8 = 18 bytes, x 15 = 270
  total: 292 bytes forward (0.03%), and 16 x 18 = 288 bytes of XFER_ACK back

BPSec integrity block with HMAC-SHA-512: 93 bytes, of which 64 are the HMAC
```

For the bundle in example 1, that integrity block would be larger than the whole bundle (81 bytes).

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Make the message self-contained.** Put into it all metadata needed to use it | Repeated bytes in every message, against no dependence on a session | RFC 9171 (section 3.1) describes a bundle this way. Example 1: 70 bytes |
| **State a lifetime in every message** | The sender must know how long the data is useful, but every node can then clean up without asking | RFC 9171 (sections 4.3.1, 5.5) |
| **Let the lifetime bound your duplicate memory** | Longer lifetimes tolerate longer outages and need more state | RFC 9172 (section 8.2.4) uses lifetime against replay |
| **Bind names late** | A lookup at each hop, against stale addresses | RFC 4838 (section 3.3.2), RFC 9758 (section 7.5) |
| **Split immutable from mutable fields** | Slightly more framing, against end-to-end integrity with relays that still work | RFC 9171 made the primary block immutable (appendix A) |
| **Let the sender say how to treat an unknown extension** | A flag field per block, against one global rule that fits nobody | RFC 9171 (section 4.2.4) |
| **Calculate a timer when you know the delay** | You need an information source for distance and schedule | RFC 5325 (section 3.1.3). A late timer costs seconds, an early one costs scarce bandwidth |
| **Assert parameters instead of negotiating them** | No adaptation, against at least one round trip saved | RFC 5325 (section 3.1): LTP sessions are not negotiated |
| **Acknowledge when the data is processed, not when it arrives** | One more message, against deleting the only copy too soon | RFC 9174 (section 5.2.3) |
| **Send an age as well as a timestamp** | Each hop must update it, but nobody needs a correct clock | RFC 9171 (section 4.4.2) |
| **Turn diagnostics off by default if they multiply** | Less visibility, against amplification | RFC 9171 (section 5.1) |

### Borrowing for an ordinary protocol

Many normal systems are small DTNs: a phone in a tunnel, a laptop that sleeps, a factory with a weak uplink, a message queue between regions. These ideas transfer directly.

- **Separate the operation from the connection.** Give each operation an identifier that survives reconnects and restarts. BP uses source plus creation time plus sequence number. A retry then has the same identity, and the receiver can drop the duplicate.
- **Size the duplicate table from the lifetime.** **Rule of thumb:** entries = message rate multiplied by longest lifetime. At 10 messages per second, 24 hours and 32 bytes per entry, that is 10 x 86,400 x 32 = 27.6 MB. Test it by replaying a message just before it expires. Reject messages that ask for a longer lifetime than you can remember.
- **Accept that the answer may outlive the requester.** Store pending requests durably, and let the reply reach a new process (RFC 4838, section 4.1).
- **Reduce round trips first.** RFC 4838 (section 2) tells applications to minimise round-trip exchanges, to cope with restarts while transactions are pending, and to tell the network how long data is useful. This is good advice at 50 ms too.
- **Suspend timers when you know the peer cannot answer.** If a device announces that it will sleep for 10 minutes, retrying is waste. LTP's link state cue is this idea. Sleeping devices are covered in [[08 - Constrained-Device Networking]].

And one thing not to borrow: BP leaves congestion control to each hop because it has no other choice. On a connected path, end-to-end control works better, see [[25 - Congestion Control]].

### What experience corrected

BPv7 is a second attempt, and appendix A of RFC 9171 is a list of regrets. The primary block became immutable. Checksums were added. The special integer format (SDNV) gave way to CBOR. The quality-of-service marking and custody left the core. Seconds became milliseconds. The direction is clear: a smaller fixed core, more in optional blocks, and a common encoding. What remains hard after nearly two decades is fragmentation, reliability above one hop, key management and distribution of contact plans.

## Failure modes

This table is this file's own summary, derived from the rules cited in the sections above. Treat each row as a **rule of thumb** to test on your own implementation.

| Symptom | Likely cause | Fix |
|---|---|---|
| Bundles vanish right after arrival, reason "Lifetime expired" | The receiver's clock is fast, or the sender's is slow | Fix the clock, or use creation time 0 with a Bundle Age block |
| New bundles are dropped as duplicates after a reboot | A node without a clock restarted its sequence counter at 0 | Persist the counter. Skip ahead by a safe amount after a crash |
| Storage fills although links work | Bundles with long lifetimes for unreachable destinations, or fragments whose other parts never come | Apply a local lifetime override (RFC 9171, section 4.3.1) and quotas per source |
| A partial data unit is never delivered | One fragment was lost or expired | Use smaller application units. Retransmit from the source |
| Signature check fails only for large bundles | The bundle was fragmented and reassembled | Set "must not be fragmented", see the warning above |
| A new node's bundles are rejected as malformed by old nodes | Three-element `ipn` encoding (RFC 9758) | Configure the two-element encoding for old peers (section 7.2). Relays cannot convert it |
| Bundles bounce between two nodes | Contact plans differ | Add a Hop Count block. Distribute plans with a version number |
| Bundle sits at a relay long after its contact | The contact was full or started late, and no new route was calculated | Recalculate after each missed contact. Send critical bundles on two routes |
| A flood of small bundles after enabling reports | Status reports for each hop | Request only delivery and deletion reports |
| Constant checkpoint retransmission in LTP | Light time configured too low, or the schedule of the far side not known | Correct the light time. Feed link state cues to the timer |
| Small urgent bundle waits behind a huge one | TCPCL sends one bundle at a time in each direction | Open a second session, or keep bundles small |

## Debugging

**Rule of thumb** (this file's own method): ask four questions, in this order: *Where is the bundle? Is it still alive? What is it waiting for? Is that contact real?* An end-to-end ping tells you nothing here, because there may be no end-to-end moment.

1. **Where:** query the store of each node for the bundle identity (source, creation time, sequence). If you must use status reports, ask only for delivery and deletion.
2. **Alive:** compare age and lifetime with the *local* clock of that node.
3. **Waiting:** list the routes and queues for the destination. A bundle with no candidate route is held or deleted, depending on policy.
4. **Contact:** compare the contact plan with what the radio or network really did.

Reason codes in deletion reports name the cause. RFC 9171 (section 6.1.1) defines, among others, 1 lifetime expired, 4 depleted storage, 6 no known route, 7 no timely contact with the next node, 8 block unintelligible, 9 hop limit exceeded and 11 block unsupported. RFC 9172 (section 11.2) adds 12 to 16 for security failures.

For a laboratory setup, `tc netem` can delay and drop packets, see [[46 - Measuring and Debugging Networks]]. It cannot easily model a contact timetable. Some DTN implementations ship their own delay simulators for this purpose, for example `module/udp_delay_sim` in NASA's HDTN. Management of such networks also has to work without live queries: RFC 9675 describes an architecture in which devices act on local rules and report when they can.

### Where standards and implementations differ

Checked in dtn7-rs v0.22.0 with its library bp7-rs v0.12.2, and in HDTN v3.0.0. These are examples, not a survey.

| Topic | Standard | Implementation or other document | What it means for you |
|---|---|---|---|
| Primary block without CRC or integrity block | Not allowed (RFC 9171, section 4.3.1) | dtn7-rs accepts it unless `strict-validation` is set. The default is off, for older peers (`core/dtn7/src/core/processing.rs`) | Corruption of the destination or lifetime goes unnoticed. Turn strict mode on |
| TLS in TCPCLv4 | Mandatory to implement, recommended to require (RFC 9174, sections 7.11 and 4.3) | dtn7-rs defines the TLS flag, but its TCP adapter contains no TLS code (`core/dtn7/src/cla/tcp`). In HDTN, `tryUseTls` and `tlsIsRequired` default to false (`common/config/src/OutductsConfig.cpp`) | Do not assume an encrypted hop. Configure it, or use another protected tunnel |
| Fragmentation | Any node may fragment unless forbidden, and the destination must reassemble (RFC 9171, sections 5.7 to 5.9) | HDTN lists fragmentation as not supported (`KnownIssues.md`). In dtn7-rs no reassembly code was found | Set "must not be fragmented" and choose bundle sizes to fit |
| `ipn` names with an allocator | Three-element encoding is recommended for names with a non-default allocator (RFC 9758, section 6.1.2 and appendix B.2) | bp7-rs marks RFC 9758 as to do and stores two numbers (`src/eid.rs`). HDTN's decoder expects two (`common/util/src/CborUint.cpp`) | Use the two-element encoding in mixed networks |
| Unknown block, reported reason | Code 11, "Block unsupported" (RFC 9171, section 5.6) | dtn7-rs reports code 8, "Block unintelligible" (`processing.rs`) | Code 8 may mean a missing feature, not corruption |
| Refusing a bundle already held | "Completed" (0x01) exists for this case (RFC 9174, table 6) | dtn7-rs answers "Not Acceptable" (0x04) (`cla/tcp/mod.rs`) | A sender may count a success as a failure |
| Which EID can be a node ID | RFC 9171 (section 4.2.5.1.2): only with service number 0. Section 4.2.5.2 of the same RFC: any singleton EID | RFC 9758 (section 5.3): any `ipn` EID of the node. This is the newer document | Compare the node part, not the whole string |
| Highest `ipn` numbers | RFC 9758 prints 2^(32-1) | Verified erratum 8610: 2^32-1 is meant | Use 4294967295 |
| Where to cut a bundle | SABR (section 3.2.8.2): the first S payload bytes, where S is the route volume limit | The same document counts headers and 3% overhead against that limit (section 2.4.3) | A cut at exactly S would not fit. Leave room, as in example 5 |

> [!warning] Encryption that depends on the clock
> AES-GCM fails badly if an initialisation vector is used twice with the same key, and RFC 9173 (section 4.3.1) forbids it. HDTN builds the vector from system time, and its `KnownIssues.md` warns that changing the system time while it runs may cause security issues. In a DTN, clocks get corrected after long silence, so this case is normal. Prefer a durable counter for nonces, see [[49 - Durable State - Write-Ahead Logs and Crash Recovery]].

## Checklist

- [ ] The contact timetable is written down, with rate and volume for each contact.
- [ ] Storage at each relay covers the largest expected inflow between two outgoing contacts, plus one missed contact.
- [ ] Every message has an identity that survives a restart, and a lifetime that somebody chose on purpose.
- [ ] The duplicate table covers the longest accepted lifetime.
- [ ] Nodes with uncertain clocks use creation time 0, a Bundle Age block and a persistent counter.
- [ ] Bundles fit into a contact, and fragmentation is off where BPSec is used.
- [ ] A Hop Count block is present.
- [ ] TLS is required on TCPCL sessions, not merely tried.
- [ ] The receiver has a policy that lists which security blocks must be present.
- [ ] Nonces cannot repeat after a clock change or crash.
- [ ] Status reports are off, or limited to delivery and deletion.
- [ ] The application confirms important data end to end.
- [ ] LTP runs only on dedicated links or private networks.

## Try it yourself

1. **Watch a clock destroy data.** Run two nodes of an open-source BPv7 implementation on one machine. Send bundles with a short lifetime while one node believes in a different time. Goal: find which node deletes the bundle, and what changes with a creation time of 0.
2. **Build a timetable.** Connect three network namespaces in a line, and make the two links available only at different times. Goal: deliver one message although the ends are never connected at the same moment, and measure how much storage the middle node needs.
3. **See TCP give up.** Between two namespaces, add a delay of 100 seconds in each direction. Goal: observe how many SYNs are sent, and when `connect()` fails.
4. **Decode by hand.** Take the bundle from RFC 9173, appendix A.1.1.3, and name each byte. Goal: decide whether the bundle obeys every rule in RFC 9171, section 4.4.2, then compare your finding with verified erratum 9291.

## Sources

Standards and RFCs, read in the RFC series text (status checked in the RFC index):

- RFC 9171, Bundle Protocol Version 7, updated by RFC 9713 and RFC 9758. Errata 8043 and 8377 read on rfc-editor.org on 2026-12-25.
- RFC 9172, Bundle Protocol Security (BPSec), and RFC 9173, Default Security Contexts for BPSec (sections 1 to 4 and appendix A.1; erratum 9291).
- RFC 9174, Delay-Tolerant Networking TCP Convergence-Layer Protocol Version 4.
- RFC 9713, Bundle Protocol Version 7 Administrative Record Types Registry.
- RFC 9758, Updates to the 'ipn' URI Scheme, with erratum 8610.
- RFC 4838, Delay-Tolerant Networking Architecture (Informational).
- RFC 5325, Licklider Transmission Protocol - Motivation, RFC 5326, Licklider Transmission Protocol - Specification (Experimental), and RFC 7116 for the LTP client service number.
- RFC 7122, Datagram Convergence Layers for the DTN Bundle Protocol and LTP (Experimental).
- RFC 6693, Probabilistic Routing Protocol for Intermittently Connected Networks (Experimental): abstract only.
- RFC 9675, Delay-Tolerant Networking Management Architecture (Informational): introduction only.
- RFC 5050, Bundle Protocol Specification (Experimental): history only, through RFC 9171 appendix A.
- RFC 8949, Concise Binary Object Representation (CBOR).

CCSDS:

- CCSDS 734.3-B-1, Schedule-Aware Bundle Routing, July 2019: sections 1 to 3 and annexes A and B read.
- CCSDS 734.1-B-1, Licklider Transmission Protocol (LTP) for CCSDS, May 2015: title page only.
- CCSDS 734.6-O-1 (custody, compressed reporting) and 734.4-O-1 (quality of service) were not read. They are named here only because the IANA registry cites them.

Internet-Drafts (work in progress, not standards), read 2026-12-25: draft-ietf-dtn-bibe-02, draft-ietf-dtn-udpcl-05, draft-ietf-dtn-btpu-05, draft-ietf-dtn-bpsec-cose-23 (the last three: abstracts and selected sections), draft-flentge-dtn-bpv7-custody-transfer-01. Status from the IETF DTN working group document list.

Registries and official pages, read 2026-12-25: IANA "Bundle Protocol" registry (last updated 2026-09-15). NASA planetary fact sheets for the Moon, Mars and Jupiter. NASA pages "Delay/Disruption Tolerant Networking", "DTN Resources for Mission Developers" and "NASA's Near Space Network Enables PACE Climate Mission to 'Phone Home'".

Source code:

- The GitHub repository `dtn7/dtn7-rs` at tag v0.22.0 and `dtn7/bp7-rs` at tag v0.12.2.
- The GitHub repository `nasa/HDTN` at tag v3.0.0.
- Linux v7.4 `Documentation/networking/ip-sysctl.rst`.

## Self-check questions

1. A path has a constant 600 ms round trip and is never interrupted. Is DTN the right tool?
2. Why does BPv7 make the primary block immutable, and where do changing values go instead?
3. A node has no reliable clock. How can its bundles still expire correctly?
4. Why does TCPCLv4 acknowledge segments although TCP already acknowledges bytes?
5. In contact graph routing, what are the vertices, and what does an edge represent?
6. Why does LTP not estimate its timer from earlier round trips?
7. An attacker removes a BIB from a bundle. How does the receiver notice?
8. Your API accepts retries for up to 7 days at 50 requests per second, and stores 40 bytes for each request identifier. How large is the duplicate table?

> [!success]- Answers
> 1. No. There is delay but no disruption, and 600 ms is within what tuned transports handle. DTN would add storage and a second layer of headers without solving a problem you have.
> 2. So that a CRC or signature made by the source stays valid along the whole path. Changing values, such as hop count and age, go into extension blocks.
> 3. It sets creation time 0 and adds a Bundle Age block. Each node adds the time the bundle spent there and in transit, so only intervals are measured. The sequence counter must never go back.
> 4. A TCP ACK shows only that the peer's kernel has the bytes. An `XFER_ACK` is sent after the receiving agent has fully processed the segment. That tells the sender what it no longer needs to resend, and where to cut if the session breaks.
> 5. Vertices are contacts, that is, periods in which one node can send to another. An edge represents storage at the node where one contact ends and the next begins.
> 6. The next round trip can differ by orders of magnitude because a contact may close in between. Light time and the schedule are known, so calculating is more accurate than measuring.
> 7. Not from the bundle itself, as no trace remains. Only a local policy that demands a BIB on that block reveals the removal.
> 8. 7 x 86,400 x 50 = 30,240,000 entries. Multiplied by 40 bytes, that is about 1.21 GB. Shorten the retry window, or expire entries earlier and reject older requests.

**Next:** [[30 - Cryptography for Protocol Designers]]
