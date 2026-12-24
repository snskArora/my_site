#networking #l3 #operations

# Carrier and WAN Networks

> [!abstract] What you will learn
> - The main parts of an operator network: access, aggregation, edge and core.
> - Why carriers forward on MPLS labels, and how LDP, RSVP-TE and segment routing each set up the paths.
> - How private-network services (L3VPN, pseudowires, EVPN) let many customers share one core.
> - What optical transport and carrier Ethernet hide from the IP layer.
> - How home access links work (PPPoE, IPoE, DSL, cable, fibre) and where they add delay and take away MTU.
> - Why satellite paths need different transport behaviour, and what performance-enhancing proxies do about it.
> - What all this means for a new end-to-end protocol: MTU, delay, loss, asymmetry and thinned ACKs.

## Summary

This is a short overview, so that you know what your packets cross between two hosts. A WAN (wide area network) is a network that spans cities, countries or oceans. Most WANs are built and sold by operators, also called carriers or service providers.

Some terms first. The MTU (maximum transmission unit) is the largest packet a link carries. The RTT (round-trip time) is the time for a packet to go and its answer to return. An ACK is an acknowledgement. BGP (Border Gateway Protocol) is the protocol that networks use to exchange routes.

Four ideas explain most of it:

1. **Many customers share few links.** Access networks gather traffic from many small lines. The core carries the sum.
2. **The edge knows the customers, the core does not.** Core routers forward on a label that names the exit router. This keeps their tables small.
3. **Layers are stacked, and mostly invisible.** An IP link between two routers may be one wavelength on a fibre, or a tunnel across somebody else's network. `traceroute` may show none of this.
4. **The first and last kilometres shape performance most often.** Shared upstream scheduling, small MTU, unequal rates and radio links are found there.

| Part of the path | What it adds | What an end-to-end protocol notices |
|---|---|---|
| PPPoE access | 8 bytes per packet | Path MTU of 1492 instead of 1500 |
| Cable or passive fibre access | Requests and time slots for upstream traffic | Jitter, and ACKs arriving in groups |
| Carrier NAT | Shared addresses and mapping timeouts | Idle flows die, see [[15 - NAT, Firewalls and Middleboxes]] |
| MPLS core | 4 bytes per label | Normally nothing, unless the MTU is wrong |
| Long-distance fibre | About 4.9 microseconds per kilometre, one way | A delay floor that no upgrade removes |
| Geostationary satellite | At least about 0.5 s per round trip | Slow start, handshakes and recovery all become slow |

## The shape of an operator network

```mermaid
flowchart LR
  H["Home or office router"] --> A["Access node<br/>(DSL, cable or fibre head-end)"]
  A --> G["Aggregation network<br/>(Ethernet)"]
  G --> B["Subscriber or provider edge<br/>(BNG or PE router)"]
  B --> P1["Core router (P)"]
  P1 --> P2["Core router (P)"]
  P2 --> E["Edge router at a<br/>point of presence"]
  E --> X["Other networks:<br/>peers, transit, customers"]
```

- **Access** connects one customer. The *access node* ends the line. For DSL it is a DSLAM (Digital Subscriber Line Access Multiplexer), and it is the first place where many lines are joined onto one network (RFC 6320, section 2.1).
- **Aggregation** collects many access nodes and carries their traffic to a router.
- **The edge** is where the operator applies per-customer rules: identity, addresses, rate limits and QoS (quality of service). For home users the device is a **BNG** (Broadband Network Gateway), which older documents call a BRAS or NAS. For business VPNs it is a **PE** (provider edge) router. The customer's own router is the **CE** (customer edge).
- **The core** moves aggregated traffic between edges. Its routers are called **P** (provider) routers.
- A **point of presence** (PoP) is a site where an operator places routers and connects to customers and other networks. The nearest PoP matters to you. If your traffic must travel to a distant one before it can leave the operator, the detour is part of every round trip.

How operators connect to each other, and who pays whom, is in [[14 - BGP and How the Internet Is Wired]]. An IGP (interior gateway protocol) such as IS-IS or OSPF finds paths inside one operator, see [[13 - Routing Inside a Network - OSPF, IS-IS and BFD]].

## MPLS: the carrier forwarding plane

MPLS (Multiprotocol Label Switching) puts one or more 4-byte labels in front of a packet. Routers forward on the top label only. The label layout, the entropy label and segment routing headers are in [[16 - Tunnels and Overlays]]. This section covers what carriers do with it.

A path through labels is an **LSP** (label switched path). The main question is who hands out the labels.

| Method | How a path is made | State in core routers | Can it avoid the shortest path? |
|---|---|---|---|
| **LDP** (Label Distribution Protocol, RFC 5036) | Neighbours tell each other labels for the routes the IGP already has. Discovery uses UDP port 646, sessions use TCP port 646 | Per destination prefix | No, it follows the IGP |
| **RSVP-TE** (Resource Reservation Protocol, traffic engineering extensions, RFC 3209) | The ingress signals a path hop by hop, and can list the hops and reserve bandwidth | Per LSP, refreshed regularly | Yes |
| **Segment routing** (RFC 8402) | The ingress writes the path into the packet. The IGP advertises the segment identifiers | Per-flow state only at the ingress | Yes |

The table is also a small history of protocol state. RSVP uses **soft state**: an entry disappears unless it is refreshed (RFC 2205, section 2.3). The suggested refresh period is 30 seconds (section 3.7). This cleans up after failures without a special message, but the refresh work grows with the number of paths. Segment routing removes that state and pays with longer headers.

**Penultimate hop popping.** The last P router can remove the outer label before the PE sees the packet, so the PE does one lookup instead of two (RFC 3031, section 3.16). The PE asks for this by advertising label 3, "implicit null", which never appears on the wire (RFC 3032, section 2.1).

### Traffic engineering

Traffic engineering (TE) is the part of network engineering that evaluates and optimises the performance of running IP networks (RFC 9522, section 1.1). Shortest-path routing sends traffic to the best path even when that path is full and another is empty. TE places some traffic elsewhere on purpose.

TE paths also allow fast repair. In RSVP-TE fast reroute, backup paths are signalled *before* a failure, and the router next to the failure switches to them. The goal is repair in tens of milliseconds (RFC 4090, section 1). Your protocol sees a short burst of loss, and perhaps a new round-trip time.

### Services on top of the core

| Service | What the customer gets | How it works in one line |
|---|---|---|
| **L3VPN** (RFC 4364) | A private routed network; the operator takes part in routing | Each PE keeps a separate routing table per customer, called a VRF (virtual routing and forwarding table), and exchanges customer routes with other PEs in BGP |
| **Pseudowire**, also VPWS (RFC 4448, RFC 8077) | A virtual point-to-point Ethernet cable | Whole Ethernet frames are carried behind a label |
| **VPLS** (RFC 4761, RFC 4762) | A virtual Ethernet switch across sites | MAC addresses are learned from traffic, as in a bridge |
| **EVPN** (RFC 7432) | A virtual Ethernet switch, with better multihoming | PEs announce MAC addresses to each other in BGP (section 4) |

L3VPN shows the design most clearly. A packet carries two labels. The outer one means "take me to that PE". The inner one tells that PE which customer route to use. P routers look only at the outer label, so they need no customer routes at all (RFC 4364, sections 1.5 and 5).

Two customers may both use 10.0.0.0/8. The PE therefore puts an 8-byte **route distinguisher** in front of each IPv4 prefix, which makes it unique inside BGP (section 4.1). A separate attribute, the **route target**, says which VRFs should import the route (section 4.3.1). Uniqueness and policy are two different jobs, so they have two different fields.

> [!warning] "Private" does not mean encrypted
> An L3VPN separates customers by labels and routing policy. RFC 4364 (section 1.6) says plainly that the method does not encrypt data and cannot detect changes made on the way. Use end-to-end encryption on leased and private WAN links too.

EVPN inside a datacenter, over VXLAN, is in [[42 - Datacenter Networks]].

## Optical transport

Under the routers there is often an optical network with its own switching, monitoring and repair.

- **DWDM** (dense wavelength division multiplexing) sends many colours of light through one fibre. Each colour is a separate channel. ITU-T G.694.1 defines a common frequency grid anchored at 193.1 THz, with fixed spacings from 12.5 GHz to 100 GHz and wider, plus a flexible grid.
- **OTN** (Optical Transport Network, ITU-T G.709) is a digital wrapper for the signals put on those channels. It gives the operator framing, monitoring and forward error correction (FEC). In the classic OTUk frame, 256 of 4,080 columns are reserved for FEC. That is 6.7% on top of the other 3,824.

Three consequences reach higher layers:

- **Two "independent" IP links may share one fibre.** They then fail together. The IP topology cannot show this.
- **Repair may happen below you.** An optical switch to a longer route changes the delay with no routing event.
- **Noise is mostly repaired in the link.** FEC corrects most bit errors before IP sees them. On such paths, loss usually means a full queue, a failure or a policy. That is one reason why treating loss as congestion works on wired networks. On radio links it is weaker, see [[06 - Wi-Fi and Cellular Links]].

## Carrier Ethernet

Businesses often buy Ethernet, not IP, between sites. The industry body Mplify (formerly MEF) defines the service types in MEF 6.3 (2019). An **EVC** (Ethernet virtual connection) is the association between the customer ports.

| Type | Connection | Think of it as |
|---|---|---|
| **E-Line** | Point to point | A long cable |
| **E-LAN** | Multipoint to multipoint | A switch with ports in several cities |
| **E-Tree** | Rooted multipoint | One or more head offices (roots) and many branches (leaves). Leaves can reach only the roots |

Such a service looks like a cable but is a network. It often has a contracted rate below the port speed. Traffic above that rate may be dropped even though the port shows no congestion. The link light can also stay on while the far side is gone.

**Rule of thumb:** shape traffic to the contracted rate yourself, because your own queue delays a burst where the operator's policer drops it. Also run your own liveness check. Test both by sending just below and just above the contract, and by disabling the far port. Shaping and policing are compared in [[21 - Queues, Scheduling and QoS]].

## Broadband access

### PPPoE and IPoE

Operators need to know which customer a packet belongs to. There are two common ways.

**PPPoE** (PPP over Ethernet, RFC 2516) builds a session. PPP, the Point-to-Point Protocol, was made for dial-up lines, and it already had login, address assignment and liveness checks. PPPoE reuses all that over Ethernet. Discovery takes four messages, with EtherType `0x8863`:

```mermaid
sequenceDiagram
  participant H as "Home router"
  participant C as "Access concentrator (BNG)"
  H->>C: "PADI, broadcast: who offers service?"
  C->>H: "PADO: I do"
  H->>C: "PADR: I choose you"
  C->>H: "PADS: your session ID is 0x1a2b"
  Note over H,C: "Then PPP runs inside the session, EtherType 0x8864"
```

Every data packet then carries a 6-byte PPPoE header and a 2-byte PPP protocol number. In a 1500-byte Ethernet payload, 1492 bytes remain for IP. RFC 4638 lets both sides agree on more, using a tag called PPP-Max-Payload, when the Ethernet network below can carry larger frames.

**IPoE** (IP over Ethernet) has no session. The home router asks for an address with DHCP (Dynamic Host Configuration Protocol), and the operator recognises the customer by the line, VLAN or MAC address. It costs no extra bytes per packet at the IP layer, so the MTU can stay at 1500. DHCP is in [[34 - DHCP, NTP and PTP]].

### The physical access types

| Access | Medium | Shared with neighbours? | What it does to packets |
|---|---|---|---|
| **DSL** (digital subscriber line) | Telephone copper | The line itself is not | Rate falls with distance. Error correction is built into the modem, and it may add delay |
| **Cable**, using DOCSIS (Data-Over-Cable Service Interface Specification) | Coaxial cable | Yes | The modem must request permission to send upstream. RFC 8034 (section 4.2) gives about 4 to 8 ms of added upstream delay in typical conditions, effectively random within that range |
| **PON** (passive optical network) | Fibre with unpowered splitters | Yes | Everyone receives all downstream light. Upstream is divided into time slots assigned by the head-end |

For PON, the head-end is the **OLT** (optical line terminal) and the customer side is the **ONU** (optical network unit). XGS-PON (ITU-T G.9807.1, 2023) must support at least 64 customers per fibre tree. Because all ONUs receive the full downstream signal, the recommendation requires downstream unicast data to be encrypted. The OLT assigns upstream capacity according to demand, a process called DBA (dynamic bandwidth assignment).

The common pattern in cable and PON is that **downstream is a broadcast, and upstream is a scheduled turn**. A sender that produces small packets one at a time waits for a turn each time. Packets that wait together leave together.

## Satellite access

A **GEO** (geostationary) satellite stays above one point of the equator, at about 36,000 km. RFC 2488 (section 2) gives a one-way hop, ground to satellite to ground, of 239.6 ms at best and 279.0 ms at the edge of coverage. A request and its reply use two hops, so the round trip can be 558 ms before any queue or land network is added.

A **LEO** (low Earth orbit) satellite is at 2,000 km or less (RFC 9717, section 1.2). Delay is far lower, but the satellite moves. The user's terminal must change satellites again and again, and traffic may also pass between satellites over laser links. RFC 9717 (section 2.2) notes that, unlike on the ground, many of these link changes can be calculated in advance.

| | GEO | LEO |
|---|---|---|
| Round trip on the satellite part | About 480 to 560 ms | Starlink's operator reported a 33 ms US median at peak hours (2024 document), measured from the user's router to the internet |
| Main difficulty | Delay is large and steady | Delay steps up and down, with handovers |
| Loss | Depends on link design and weather | In one RIPE Atlas study of January 2022 to June 2024, most countries saw 1 to 4%, and some much more |

A 2024 measurement study of Starlink (Mohan and others) found that the network reassigns paths every 15 seconds, at the same moments worldwide. Delay and throughput shift at these points. These figures describe one network at one time. The lesson lasts longer: **on a LEO path, the minimum round-trip time is not a constant**. A controller that remembers the lowest delay ever seen will misread the next path as congested.

### Performance-enhancing proxies

A **PEP** (performance-enhancing proxy) sits in the path and helps TCP over a difficult link. The common form splits the connection: it acknowledges data to the sender at once, then carries it across the satellite with its own settings (RFC 3135, section 2.4). RFC 8517 (section 3.5) says PEPs are most commonly used in satellite and cellular networks.

The gain is real, and so is the price:

- An ACK no longer proves that the receiver has the data. It proves only that the proxy has it (RFC 3135, section 4.1.3, covers why applications need their own end-to-end check).
- The connection's state now lives in the proxy. If the proxy fails, the connection dies, even when another path exists (section 4.1.2).
- It must read transport headers. With IPsec, which encrypts IP payloads, it generally cannot do its job (section 4.1.1.1). QUIC encrypts its ACKs too, so a classic PEP cannot help it. Your protocol must then be good at long delays by itself.

For such paths, RFC 9959 (Careful Resume, 2026) defines a standard way to start faster, by cautiously reusing what an earlier connection learned. It reports a satellite example in which a 5.3 MB transfer fell from 9 to 4 seconds (section 1.4). Details are in [[25 - Congestion Control]].

## SD-WAN

**SD-WAN** (software-defined WAN) is an overlay that carries IP packets over one or more underlying networks and chooses between them by policy. A branch office may have one MPLS line and two cheap internet lines. The SD-WAN box builds tunnels over all of them, usually with IPsec. It measures delay, loss and jitter, and puts each kind of traffic on a path that meets its policy (RFC 10090, section 1).

RFC 10090 (Informational, November 2026) describes how BGP can act as the control plane. It also notes that such functions may otherwise use proprietary mechanisms. **Rule of thumb:** treat an SD-WAN as a single-vendor system, because its control plane may be proprietary. Test it by joining a second vendor's edge device before you plan on it.

For your protocol, an SD-WAN means a smaller MTU, a path that can change in the middle of a flow, and classification by addresses, ports and other visible fields. If a device cannot classify your protocol, expect the default treatment.

## What this means for an end-to-end protocol

| Property | Cause in the carrier network | What a protocol should do |
|---|---|---|
| **MTU below 1500** | PPPoE, VPN and SD-WAN tunnels, wrongly sized MPLS links | Start small (1200 to 1280 bytes), then probe upward. Do not depend on ICMP. See [[11 - ICMP, Path MTU and Fragmentation]] |
| **Long delay** | Distance, distant PoPs, satellites | Save round trips in the handshake. Allow large windows |
| **Changing delay** | Fast reroute, optical repair, LEO handover, SD-WAN steering | Let the minimum RTT estimate expire. Do not treat one step as congestion |
| **Asymmetric rate** | Access products with a slow upstream | Budget the ACK traffic. Let the ACK rate be tuned |
| **Asymmetric path** | Routing policy in each direction | Do not assume that one-way delay is half of the RTT |
| **ACK thinning** | Devices that drop older ACKs from a slow upstream queue | Make every ACK carry the full state. Pace, and do not clock data from ACK arrivals |
| **Bunched arrivals** | Upstream turns in cable, PON and radio | Smooth RTT samples. Do not read one gap as loss |
| **Idle state loss** | Carrier NAT and firewalls | Keep alive or reconnect cheaply |

**ACK thinning** deserves a closer look. RFC 3449 (section 5.2.1) calls it ACK filtering. When a new ACK enters a slow upstream queue, a device removes older ACKs of the same connection that are still waiting. This works because TCP ACKs are cumulative, so the newest one replaces the others. The sender then gets fewer ACKs that each cover more data. If it answers each with an immediate burst, it can overflow the next queue. RFC 3449 therefore does not recommend ACK filtering alone for the general internet, only together with a way to limit the bursts.

An encrypted protocol cannot be thinned this way, because the device cannot recognise an ACK. That is good for predictable behaviour, but it means that the receiver itself must reduce its ACK rate on asymmetric paths. For QUIC, a proposed extension would let the sender ask for this: draft-ietf-quic-ack-frequency-14. It is a draft, not a standard, and the IETF Datatracker showed it as expired when read on 2026-12-24.

## Worked examples

> [!info] Illustrative
> The frame in example 1 was built offline with scapy, using documentation addresses. The other examples are arithmetic from the cited formulas and from assumptions stated in each. Nothing was sent or measured.

### 1. A PPPoE frame, byte by byte

A UDP datagram with 6 bytes of data, from a home router:

```text
02 00 5e 00 00 01  02 00 5e 00 00 02  88 64      Ethernet header, 14 bytes
11 00 1a 2b 00 24                                PPPoE header, 6 bytes
00 21                                            PPP protocol, 2 bytes
45 00 00 22 00 01 00 00 40 11 14 86 c6 33 64 07 cb 00 71 09   IPv4, 20 bytes
9c 40 11 51 00 0e 08 49                          UDP, 8 bytes
48 45 4c 4c 4f 21                                "HELLO!", 6 bytes
```

| Bytes | Field | Value |
|---|---|---|
| `88 64` | EtherType | PPPoE session |
| `1` and `1` | Version and type, 4 bits each | Both must be 1 |
| `00` | Code | 0 for session data |
| `1a 2b` | Session ID | Chosen by the BNG |
| `00 24` | Length | 36 = 2 (PPP) + 34 (IP packet) |
| `00 21` | PPP protocol | IPv4 |

The length covers the PPP field but not the PPPoE header itself. The sizes that follow for a full packet:

```text
Ethernet payload            1500
- PPPoE 6, PPP 2              -8
IP MTU                      1492
TCP MSS over IPv4           1492 - 20 - 20 = 1452
TCP MSS over IPv6           1492 - 40 - 20 = 1432
WireGuard over IPv4 inside  1492 - 60      = 1432 (inner MTU)
WireGuard over IPv6 inside  1492 - 80      = 1412 (inner MTU)
```

The last line matters: Linux gives a WireGuard interface an MTU of 1420 by default. That fits the IPv4 case but not the IPv6 case on this line. The overhead figures are in [[11 - ICMP, Path MTU and Fragmentation]].

### 2. A packet across an L3VPN

A 1500-byte IP packet goes from site A to site B. The outer label 30017 leads to the exit PE. The inner label 24005 names the customer route. An entry is `label << 12 | TC << 9 | S << 8 | TTL`, with TTL 63 here.

```text
07 54 10 3f   label 30017 = 0x07541, TC 0, S 0, TTL 63
05 dc 51 3f   label 24005 = 0x05dc5, TC 0, S 1, TTL 63 (bottom of stack)
```

| Step | Labels on the packet | Payload size on the link |
|---|---|---|
| CE to ingress PE | None | 1500 |
| Ingress PE to P1 | 30017, 24005 | 1500 + 8 = 1508 |
| P1 to P2 (the top label is swapped) | New outer label, 24005 | 1508 |
| P2 to egress PE (outer label popped) | 24005 | 1504 |
| Egress PE to CE | None | 1500 |

So core links must carry at least 1508 bytes. If one is limited to 1500, RFC 3032 (section 3.4) tells the router to report a next-hop MTU of 1500 - 8 = 1492.

For an Ethernet pseudowire the sum is larger, because the frame header travels too: 1500 + 14 (Ethernet header) + 4 (control word) + 8 (two labels) = 1526 bytes, or 1530 with one VLAN tag inside. Carriers avoid the problem with a much larger MTU in the core.

### 3. What a geostationary path does to 1 MB

Assumptions: TCP with TLS 1.3, an initial window of 10 segments of 1,448 bytes, a window that doubles each round trip, no loss, and links so fast that only delay counts.

1 MB is 1,000,000 / 1,448 = 691 segments. After n rounds the server has sent 10 x (2^n - 1) segments: 10, 30, 70, 150, 310, 630, 1,270. So 7 rounds are needed.

The setup costs 1 RTT for TCP, 1 RTT for TLS and half an RTT for the request. The seventh round reaches the client 6.5 RTT after the first is sent. The total is 2.5 + 6.5 = 9 RTT.

| Path | RTT | Handshakes and request | Data | Total |
|---|---|---|---|---|
| Nearby server on fibre | 20 ms | 50 ms | 130 ms | 0.18 s |
| LEO satellite | 40 ms | 100 ms | 260 ms | 0.36 s |
| GEO satellite | 560 ms | 1,400 ms | 3,640 ms | 5.04 s |

No bandwidth upgrade changes this table. Only fewer round trips do.

The window matters as well. RFC 2488 (section 4.2) shows that a 65,535-byte window over 560 ms gives at most 117,027 bytes per second, about 0.94 Mbit/s. Filling a 100 Mbit/s GEO link needs 100,000,000 x 0.56 / 8 = 7 MB in flight. A protocol with a small fixed window cannot use such a path.

### 4. How much upstream do ACKs need?

Assumptions: 500 Mbit/s down, 20 Mbit/s up, 1500-byte data packets, and 52-byte ACK packets (IPv4, TCP and timestamps). Link-layer overhead is ignored.

```text
Data packets per second   500,000,000 / (1500 x 8)   = 41,667
ACKs, one per 2 packets                               20,833 per second
ACK traffic               20,833 x 52 x 8            = 8.67 Mbit/s
Share of the upstream     8.67 / 20                  = 43%
With one ACK per 10       4,167 x 52 x 8             = 1.73 Mbit/s, 9%
```

A download alone uses almost half of the upstream. Start an upload, and ACKs wait in the same queue as the upload's data. This is why devices are tempted to thin ACKs, and why an ACK rate that the endpoints can tune is worth having.

## Design lessons

1. **Put customer state at the edge and keep the core simple.**
   - *Trade-off:* edge devices become complex, and packets carry extra bytes. In return, the core does not grow with the number of customers.
   - *Evidence:* RFC 4364 (section 1.5) keeps VPN routes out of P routers. Segment routing goes further and keeps per-flow state only at the ingress (RFC 8402, abstract).
2. **Choose where path state lives: in routers or in packets.**
   - *Trade-off:* state in routers costs memory and refresh messages. State in packets costs bytes in every packet.
   - *Evidence:* RSVP refreshes its state, by default every 30 seconds (RFC 2205, section 3.7). Segment routing pays 4 bytes per MPLS segment.
3. **Use separate fields for "make it unique" and "who may use it".**
   - *Trade-off:* one more field to configure. In return, policy can change without renaming anything.
   - *Evidence:* the route distinguisher and the route target in RFC 4364 (sections 4.1 and 4.3.1).
4. **Make the payload type visible, or forbid guessing.**
   - *Trade-off:* a few bytes per packet, against wrong guesses by devices in the path.
   - *Evidence:* MPLS has no payload type field, so routers look at the first 4 bits after the labels and guess IP if they see 4 or 6. Ethernet frames inside pseudowires can begin with those values by accident, and then get reordered. RFC 8469 recommends a 4-byte control word to stop this.
5. **Count round trips before you count bytes.**
   - *Trade-off:* fewer round trips means sending with less knowledge of the path or of the peer, which brings replay and congestion risks.
   - *Evidence:* worked example 3. RFC 9959 shows a controlled way to take that risk, with checks before and after the jump.
6. **Make every acknowledgement complete, and let its rate be tuned.**
   - *Trade-off:* a full-state ACK is larger, and sparse ACKs slow down loss detection.
   - *Evidence:* ACK filtering is safe for plain cumulative ACKs, and needs care when ACKs carry other signals such as SACK or ECN (RFC 3449, section 5.2.1).
7. **Decide whether the network may help, and say so on the wire.**
   - *Trade-off:* visible headers allow proxies that speed up hard links. They also allow proxies that break end-to-end meaning and block change.
   - *Evidence:* RFC 3135 (section 4.1) lists the end-to-end properties that PEPs weaken. QUIC chose encryption. See [[50 - Protocol Design - Principles]].
8. **Treat path properties as values with an expiry date.**
   - *Trade-off:* re-measuring costs some throughput or probe packets.
   - *Evidence:* scheduled link changes in satellite networks (RFC 9717, section 2.2), and path steering in SD-WAN (RFC 10090, section 1).

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Small transfers work, large ones hang, only on some home lines | PPPoE leaves 1492 bytes, and ICMP "too big" messages are lost | Clamp the TCP MSS (maximum segment size) on the home router. In your own protocol, probe the MTU |
| Large packets vanish inside a private WAN | A core link too small for the labels | Raise the core MTU to payload plus all labels. Test with full-size packets that must not be fragmented |
| Throughput stops at about 1 Mbit/s on a satellite path | Window limited to 64 KB | Enable window scaling and larger buffers |
| Downloads slow down whenever an upload runs | ACKs wait behind upload data in the upstream queue | Fair queueing and queue management on the home router. Send fewer ACKs |
| Leased Ethernet line loses packets well below port speed | The operator polices to the contracted rate | Shape to that rate on your side |
| Link is up, but the far site is unreachable | The virtual cable failed in the middle | Run BFD or your own liveness check end to end |
| Backup line fails at the same time as the main line | Both share a fibre, a duct or a building | Ask the operator for the physical routes. Test failover |
| A VPN over a satellite link is much slower than plain TCP | Encryption prevents the proxy from helping | Use a transport tuned for long delay inside the tunnel |
| Delay steps every few seconds on a LEO link | Paths are reassigned | Use delay estimates that expire. Do not alarm on single steps |

## Debugging

You can rarely see inside a carrier network. Work from the ends:

1. **Find the path MTU.** `ping -M do -s 1464 192.0.2.10` sends a 1492-byte IPv4 packet (1464 + 8 ICMP + 20 IP) that may not be fragmented. If it passes and `-s 1472` (1500 bytes) does not, suspect PPPoE.
2. **Look at delay as a time series**, not as an average. Regular steps suggest scheduled path changes. A rise only under load suggests a queue.
3. **Test each direction separately.** Upstream and downstream are different systems on most access lines.
4. **Read `traceroute` with care.** MPLS hops can be hidden. Routers that support RFC 4950 attach the label stack to their ICMP replies, and `traceroute -e` prints it. A large jump in delay between two hops may be a long tunnel, not a slow router.
5. **Compare UDP and TCP.** If TCP is much faster on a satellite path, a proxy is probably helping it.

On a Linux router that forwards MPLS:

```bash
ip -f mpls route show
ip stats show dev eth0 group afstats subgroup mpls
```

The relevant settings, with their documented defaults (Linux v7.4 `Documentation/networking/mpls-sysctl.rst`):

```properties
net.mpls.platform_labels = 0
net.mpls.ip_ttl_propagate = 1
net.mpls.default_ttl = 255
```

With `platform_labels` at 0, the kernel recognises no labels at all. With `ip_ttl_propagate` at 0, the MPLS network appears as one hop to transit traffic. Input must also be enabled on each interface.

> [!warning] A Linux label switch can create a silent MTU black hole
> Linux drops an oversized labelled packet without telling the sender. See the first row of the table below.

### Where standards and implementations differ

Linux means v7.4.

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Labelled packet too big for the next link | For IPv4 with DF (Don't Fragment) set, and for IPv6 packets larger than 1280 bytes, the router must create an ICMP "too big" message and send it if possible (RFC 3032, sections 3.4 and 3.5) | `mpls_forward()` in `net/mpls/af_mpls.c` drops the packet and counts a transmit error. It creates no ICMP message | Path MTU discovery fails across a Linux label switch. Give MPLS links a large enough MTU, and watch the MPLS error counters |
| Dropping ACKs that carry SACK | An ACK filter should avoid deleting them (RFC 3449, section 5.2.1) | The optional ACK filter of the CAKE queue discipline may drop one, if a newer ACK in the queue covers the same ranges (`cake_ack_filter()` in `net/sched/sch_cake.c`) | No recovery information is meant to be lost, but the sender sees fewer ACKs. The filter must be switched on explicitly |

## Checklist

- [ ] The protocol works on a path MTU of 1280 bytes, and finds larger sizes by probing.
- [ ] It does not depend on receiving ICMP messages.
- [ ] Setup takes as few round trips as security allows, and the cost at 600 ms RTT has been calculated.
- [ ] Windows and buffers can grow to several megabytes.
- [ ] Losing any single ACK, or most of them, does no lasting harm.
- [ ] The ACK rate can be reduced on asymmetric paths.
- [ ] Sending is paced, so that a late ACK does not release a burst.
- [ ] The minimum RTT estimate expires, and a step in RTT does not stall the flow.
- [ ] Traffic is encrypted end to end, on private WAN links too.
- [ ] Liveness is checked end to end, not inferred from link state.
- [ ] Tests include emulated GEO delay, LEO-style delay steps and a slow upstream.

## Try it yourself

1. Connect two network namespaces through a third one, and lower the MTU of one middle link to 1492. Goal: see which packet sizes get through, and what changes if the middle namespace is not allowed to send ICMP errors.
2. Use `netem` to add 280 ms of delay in each direction, then transfer 100 KB, 1 MB and 100 MB. Goal: observe how the average rate depends on the transfer size, and compare your 1 MB result with worked example 3.
3. Limit one direction to 1/25 of the other, and run a download with and without a parallel upload. Goal: observe how the spacing of the ACKs changes the download.

## Sources

**RFCs** (status checked in the RFC index)

- MPLS: RFC 3031, MPLS Architecture. RFC 3032, MPLS Label Stack Encoding. RFC 5036, LDP Specification. RFC 3209, RSVP-TE. RFC 2205, RSVP Version 1. RFC 4090, Fast Reroute Extensions to RSVP-TE. RFC 8402, Segment Routing Architecture. RFC 4950, ICMP Extensions for MPLS. RFC 9522, Overview and Principles of Internet Traffic Engineering.
- Services: RFC 4364, BGP/MPLS IP VPNs. RFC 4448, Ethernet over MPLS, updated by RFC 8469, Recommendation to Use the Ethernet Control Word. RFC 8077, Pseudowire Setup and Maintenance Using LDP. RFC 4761 and RFC 4762, VPLS using BGP and using LDP signalling. RFC 7432, BGP MPLS-Based Ethernet VPN. RFC 10090, BGP Usage for SD-WAN Overlay Networks (Informational).
- Access: RFC 2516, PPPoE (Informational). RFC 4638, PPPoE MTU greater than 1492 (Informational). RFC 6320, Access Node Control Protocol. RFC 8034, PIE for DOCSIS Cable Modems (Informational).
- Satellite and asymmetric paths: RFC 2488, Enhancing TCP Over Satellite Channels. RFC 3135, Performance Enhancing Proxies (Informational). RFC 3449, TCP Performance Implications of Network Path Asymmetry. RFC 8517, Inventory of Transport-Centric Functions Provided by Middleboxes (Informational). RFC 9717, A Routing Architecture for Satellite Networks (Informational; it states that it is the author's view, not IETF consensus). RFC 9959, Careful Resume.
- Draft, not a standard: draft-ietf-quic-ack-frequency-14, status read on the IETF Datatracker on 2026-12-24.

**Other specifications**, downloaded on 2026-12-24 and read only in the parts used here

- ITU-T G.694.1 (10/2020), DWDM frequency grid. ITU-T G.709/Y.1331 (06/2020), base text only; later amendments were not read. ITU-T G.9807.1 (02/2023), XGS-PON.
- MEF 6.3 (November 2019), Subscriber Ethernet Services Definitions, published by Mplify.
- The DOCSIS and DSL specifications were not read. Statements about cable rest on RFC 8034. The DSL row is general background.

**Measurements**, which are the authors' own and describe their time period

- N. Mohan and others, "A Multifaceted Look at Starlink Performance", ACM Web Conference, May 2024.
- R. Richter, V. Ververis and V. Bajpai, "Breaking Through the Clouds: Performance Insights into Starlink's Latency and Packet Loss", IFIP Networking, May 2025.
- Starlink, "Improving Starlink's Latency", operator document from 2024, read 2026-12-24.

**Code and manuals**

- Linux v7.4: `net/mpls/af_mpls.c`, `net/sched/sch_cake.c`, `Documentation/networking/mpls-sysctl.rst`.
- iproute2 v7.4.0: `man/man8/ip-stats.8`, `man/man8/tc-cake.8`. The `traceroute` and `ping` manual pages.

## Self-check questions

1. Why can a core router in an L3VPN network forward a customer's packet without knowing any customer route?
2. What does segment routing remove compared with RSVP-TE, and what does it add?
3. Why is the IP MTU 1492 on a PPPoE line, and what is the TCP MSS over IPv6?
4. A new protocol needs 4 round trips before the first data byte arrives. What does that cost on a GEO path?
5. Why does ACK filtering work for TCP but not for QUIC?
6. What two end-to-end properties does a split-connection PEP weaken?
7. A leased Ethernet line shows no errors and stays up, yet loses packets at 30% load. What would you check first?
8. Why is "lowest RTT ever seen" a poor estimate on a LEO path?

> [!success]- Answers
> 1. It forwards on the outer label, which names the exit PE. Only the PEs hold customer routes, and the inner label is read only at the exit.
> 2. It removes per-path state and its refresh messages from core routers. It adds the path description to every packet, 4 bytes per segment in the MPLS form.
> 3. The PPPoE header takes 6 bytes and the PPP protocol field 2, so 1500 - 8 = 1492. The MSS is 1492 - 40 - 20 = 1432.
> 4. About 4 x 560 ms = 2.2 seconds before any useful data, on every new connection.
> 5. TCP ACKs are cumulative and readable, so a device can see that a newer one replaces an older one. QUIC encrypts its ACKs, so a device cannot tell which packets carry them.
> 6. Reliability, because an ACK may come from the proxy and not from the receiver. And fate sharing, because the connection dies with the proxy even if another path exists.
> 7. The contracted rate. The operator probably polices below the port speed. Bursts can exceed the contract even when the average does not. Shape to the contracted rate and test again.
> 8. Satellites and paths change, so the true minimum changes too. An old, lower value makes a normal new path look congested.

**Next:** [[18 - The Linux Packet Path]]
