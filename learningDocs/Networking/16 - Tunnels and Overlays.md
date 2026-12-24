#networking #l3

# Tunnels and Overlays

> [!abstract] What you will learn
> - What a tunnel is in terms of headers: one packet carried as the payload of another, so that a whole network path looks like a single link.
> - The formats of IP-in-IP, GRE, VXLAN, Geneve, GUE, MPLS, segment routing, ESP and WireGuard, field by field, and why each one looks the way it does.
> - How to compute the overhead and the inner MTU of any encapsulation, including ESP padding and nested tunnels, and why a tunnel that ignores this turns into a black hole.
> - Which outer header fields must be derived from the inner header (ECN, DSCP, TTL, DF, flow entropy), what the RFCs require, and what breaks when an implementation gets it wrong.
> - Why almost every modern tunnel runs over UDP, what that buys at routers and NICs, and what it costs.
> - Where Linux v7.4 differs from the standards for VXLAN, Geneve, WireGuard, IPsec, IP-in-IP and SRv6.
> - What the IETF's own comparison of three overlay formats teaches someone designing a new header.

## Summary

A tunnel takes a complete packet or frame, puts new headers in front of it, sends the result across a network, and removes the new headers at the far end. The network in the middle sees only the outer headers. The packet inside sees only one hop. That is the whole idea, and it solves a surprising number of problems: carrying a protocol the middle network does not understand, giving tenants their own address space, steering packets along a chosen path, and hiding contents from observers.

The node that adds the headers is the encapsulator (or ingress), and the one that removes them is the decapsulator (or egress). The network that carries the outer packets is the underlay. The virtual network made of tunnels is the overlay.

The formats differ in how much they say. IP-in-IP adds only an IP header. GRE adds a small header that names the payload type. VXLAN and Geneve add a UDP header plus a 24-bit network identifier so that many tenants can share one underlay. MPLS replaces address lookup with short labels, and segment routing uses a list of labels or IPv6 addresses to spell out a path. ESP and WireGuard encrypt the inner packet.

Three costs come with every one of them. First, size: the extra headers reduce the largest packet the inside can send, and getting this wrong is the most common tunnel failure. Second, lost information: routers and network cards that used to look at the packet's own ports and marks now see only the outer header, so the tunnel must copy across what they need. Third, trust: most encapsulations have no authentication at all, so anyone who can send a packet to the egress can inject traffic into the inside network.

For a protocol designer the topic matters twice. You may build a tunnel. More likely, your protocol will be carried inside one without knowing it, and must survive a smaller path MTU, coarser load balancing and changed congestion signals.

This file builds on [[09 - IPv4]], [[10 - IPv6]] and [[11 - ICMP, Path MTU and Fragmentation]]. The fabric and EVPN control plane that usually drive VXLAN are in [[42 - Datacenter Networks]], container overlays are in [[44 - Container and Cloud Networking]], and cryptographic building blocks are in [[30 - Cryptography for Protocol Designers]].

For how operators use MPLS and these tunnels across a wide-area network, see [[17 - Carrier and WAN Networks]].

## Encapsulation as a tool

### The mental model: a path becomes a link

Normally each layer carries the layer above it. A tunnel breaks that order: an IP packet, or even an Ethernet frame, travels as the payload of another IP packet. From inside, the tunnel behaves like a link between the ingress and the egress. From outside, the two endpoints look like two ordinary hosts exchanging packets.

```mermaid
flowchart LR
  A["Host A"] --> I["Ingress: adds outer headers"]
  I --> R1["Underlay router"]
  R1 --> R2["Underlay router"]
  R2 --> E["Egress: removes outer headers"]
  E --> B["Host B"]
  I -. "inner packet sees one link" .-> E
```

An active Internet-Draft (draft-ietf-intarea-tunnels-16, December 2026, not a standard) argues that this model settles most design questions. If a tunnel is a link, then it has an MTU, it does not itself decrement the inner hop count, and its endpoints need the same counters and diagnostics as any interface.

### What tunnels are used for

| Purpose | What is hidden or changed | Typical format |
|---|---|---|
| Carry a protocol the middle does not support | The inner protocol number or address family | IP-in-IP, GRE, IPv6 in IPv4 |
| Give tenants separate address spaces | Inner addresses, which may overlap between tenants | VXLAN, Geneve |
| Stretch a layer 2 network over a routed one | The Ethernet segment | VXLAN, gretap |
| Choose the path instead of following the shortest one | The final destination, until the last segment | MPLS, SR-MPLS, SRv6 |
| Protect traffic on an untrusted path | Everything inside | ESP, WireGuard |
| Get through NATs and firewalls | An unusual protocol number, behind UDP | ESP in UDP, WireGuard |
| Keep a session while a host moves | The current location | Cellular user-plane tunnels ([[06 - Wi-Fi and Cellular Links]]) |

### The four questions every encapsulation answers

Read any tunnel header with these questions in mind:

1. **How does the receiver know this is a tunnel packet?** By IP protocol number, UDP destination port or EtherType.
2. **What is inside?** By an EtherType, an IP protocol number, a fixed assumption, or the contents.
3. **Which virtual network or session does it belong to?** By a key, a network identifier, a label or a receiver-chosen index.
4. **How can the header grow?** By optional fields, by options with lengths, or not at all.

| Format | Identified by | Payload type field | Context identifier | Extension mechanism |
|---|---|---|---|---|
| IP-in-IP | IP protocol 4 (IPv4 inside) or 41 (IPv6 inside) | None: the protocol number says it | None: the outer addresses only | None |
| GRE | IP protocol 47 | EtherType, 16 bits | Key, 32 bits, optional | Reserved flag bits; Key and Sequence Number returned this way |
| VXLAN | UDP port 4789 | None: always Ethernet | VNI, 24 bits | Reserved bits only |
| Geneve | UDP port 6081 | EtherType, 16 bits | VNI, 24 bits | TLV options, up to 252 bytes |
| MPLS | EtherType 0x8847 (unicast) | None: implied by the label | Label, 20 bits | More labels |
| ESP | IP protocol 50, or UDP port 4500 | Next Header, encrypted | SPI, 32 bits, chosen by the receiver | None: negotiated beforehand |
| WireGuard | A configured UDP port | None: IPv4 or IPv6 by the version nibble | Receiver index, 32 bits | None by design |

A TLV is a type-length-value element: a field that states its own kind and size.

## IP in IP

IP-in-IP is the smallest possible tunnel. RFC 2003 places a second IPv4 header in front of the packet, with protocol number 4. IPv6 inside IPv4 uses protocol 41 (RFC 4213), and RFC 2473 defines tunnels with IPv6 as the outer header.

RFC 2003 section 3.1 fixes how the outer header is built. The rules have been copied into most later tunnels:

| Outer IPv4 field | Rule in RFC 2003 | Why |
|---|---|---|
| Source and Destination Address | The two tunnel endpoints | The underlay routes on these |
| Time to Live | A value suitable for reaching the tunnel exit | The tunnel path length has nothing to do with the inner TTL |
| Don't Fragment | MUST be set if set inside; MAY be set otherwise | Path MTU discovery by the original sender must keep working |
| Type of Service | Copied from the inside (ECN rules since replaced, see below) | Queue treatment |
| Identification | As for any IPv4 packet | Needed only if the outer packet is fragmented |
| Options | Not copied in general | They were meant for the inner path |

The inner TTL is decremented once by the encapsulator if it is forwarding the packet, and not at all by the routers in between. That is why a tunnel shows up as a single hop in a traceroute.

RFC 2003 also warns about recursion. If the route to the tunnel's far end points into the tunnel, each packet is wrapped again and again. Section 3.2 says a router MUST NOT tunnel a packet whose source address is one of its own, or whose source is the tunnel destination. IPv6 tunnels can carry a Tunnel Encapsulation Limit option (RFC 2473 section 4.1.1) that states how many more levels are allowed.

**What it gives up.** There is no field for a tenant, no checksum over the payload, no ports for routers to hash and no room to grow. When the endpoints' addresses are all the context you need, that is a strength.

## GRE

Generic Routing Encapsulation (GRE) adds a small header between the outer IP header and the payload, so one tunnel can carry any protocol that has an EtherType. RFC 2784 defines the 4-byte base header. RFC 2890 adds back the optional Key and Sequence Number from the older RFC 1701.

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|C| |K|S| Reserved0       | Ver |         Protocol Type         |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|      Checksum (optional)      |      Reserved1 (optional)     |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                         Key (optional)                        |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                  Sequence Number (optional)                   |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| Field | Bits | Meaning |
|---|---|---|
| C, K, S | 1 each | Checksum, Key and Sequence Number present. Each adds 4 bytes. |
| Ver | 3 | MUST be 0 |
| Protocol Type | 16 | EtherType of the payload: 0x0800 for IPv4, 0x86DD for IPv6, 0x6558 for an Ethernet frame |
| Checksum | 16 | Internet checksum over the GRE header and payload |
| Key | 32 | Identifies a traffic flow within the tunnel. It is an identifier, not a secret. |
| Sequence Number | 32 | Lets the receiver discard late packets, giving unreliable but in-order delivery |

RFC 7676 adds rules for IPv6. A GRE tunnel MUST be able to carry a 1280-byte IPv6 packet without fragmenting the payload, because that is the IPv6 minimum MTU. It also says the ingress SHOULD leave the checksum off, since inner checksums usually cover the same bytes.

The sequence number deserves caution. RFC 2890 says a packet that arrives behind the last one accepted SHOULD be discarded. On a path that reorders, that converts harmless reordering into loss.

GRE runs directly over IP and so has no ports. RFC 8086 fixes this with GRE-in-UDP (UDP port 4754, or 4755 with DTLS), for the load-balancing reason explained below.

## VXLAN

Virtual eXtensible Local Area Network (VXLAN) carries Ethernet frames inside UDP. It was created for virtualised data centres that ran out of VLANs: a VLAN ID has 12 bits, while the VXLAN Network Identifier (VNI) has 24, about 16.7 million. A tunnel endpoint is called a VTEP (VXLAN Tunnel End Point).

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|R|R|R|R|I|R|R|R|            Reserved                           |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                VXLAN Network Identifier (VNI) |   Reserved    |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

The header is 8 bytes. Only one flag is defined: the I bit, which MUST be 1 for a valid VNI. There is no payload type, so the payload is always an Ethernet frame, carried without its frame check sequence. There is no header length, so a parser that does not know an extension cannot skip it.

### Learning by flooding

RFC 7348 describes VXLAN as a learning bridge whose ports are remote VTEPs ([[04 - Switching, VLANs and Loop Prevention]]). A frame for a known MAC address goes by unicast to the VTEP that owns it. Broadcast, unknown-unicast and multicast frames go to an IP multicast group that all VTEPs of that VNI have joined. Each receiver learns "this inner source MAC lives behind that outer source IP".

```mermaid
sequenceDiagram
  participant A as "VM A"
  participant V1 as "VTEP 192.0.2.1"
  participant V2 as "VTEP 192.0.2.2"
  participant B as "VM B"
  A->>V1: "ARP request for B (broadcast)"
  V1->>V2: "Outer destination: multicast group of the VNI"
  Note over V2: "Learns: MAC A is behind 192.0.2.1"
  V2->>B: "ARP request"
  B->>V2: "ARP reply to MAC A (unicast)"
  V2->>V1: "Outer destination: 192.0.2.1"
  Note over V1: "Learns: MAC B is behind 192.0.2.2"
  V1->>A: "ARP reply"
  A->>B: "Data now flows VTEP to VTEP by unicast"
```

The RFC says other control planes are possible, such as a central directory. In practice large fabrics distribute the MAC-to-VTEP mapping with BGP EVPN (RFC 8365) instead of flooding, which [[42 - Datacenter Networks]] covers.

### Status of the VXLAN specification

RFC 7348 is Informational and came through the Independent stream: it documents a deployed protocol. A replacement is on its way. draft-ietf-nvo3-rfc7348bis-12 (22 October 2026) was in the RFC Editor queue when checked on 2026-12-24, so it is approved but not yet an RFC. It keeps the wire format, turns the first 16 bits into a flags field with an IANA registry, and asks VTEPs to count discarded fragments. Until it is published, RFC 7348 is the reference.

## Geneve

Generic Network Virtualization Encapsulation (Geneve, RFC 8926) is the IETF's standards-track overlay format. Its authors accepted that they could not predict what metadata control planes would need, so they standardised only the data format and left room for options.

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|Ver|  Opt Len  |O|C|    Rsvd.  |          Protocol Type        |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|        Virtual Network Identifier (VNI)       |    Reserved   |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
~                    Variable-Length Options                    ~
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| Field | Bits | Meaning |
|---|---|---|
| Ver | 2 | 0. An endpoint MUST drop an unknown version. |
| Opt Len | 6 | Length of the options in 4-byte units, so at most 63 x 4 = 252 bytes. The whole header is 8 to 260 bytes. |
| O | 1 | Control packet: for the endpoint itself, never forwarded |
| C | 1 | At least one option is critical |
| Protocol Type | 16 | EtherType of the payload; 0x6558 for Ethernet |
| VNI | 24 | Virtual network |

Each option has a 4-byte header: Option Class (16 bits, a namespace that IANA hands to vendors and projects), Type (8 bits), 3 reserved bits, and Length (5 bits, in 4-byte units, excluding the option header).

Three design details are worth noticing:

- **The critical bit.** The top bit of an option's Type means "drop the packet if you do not understand this option". The C bit in the base header summarises it, so a receiver without option support can decide from one bit. Everything not marked critical can be skipped.
- **Endpoints and transit devices have different rules.** Only endpoints create, change or remove options. A transit device may read them but MUST NOT modify them, and MUST NOT drop a packet because of the C bit or an unknown option.
- **Offload rules are in the specification.** When a network card splits one large packet into many, it MUST copy the whole Geneve header and all options, including unknown ones, onto each segment (section 4.6). An option therefore cannot mean "once per original packet" unless its definition says so.

RFC 8926 limits where Geneve belongs: a data centre run by one operator or a cooperating set, not the open internet. It has no congestion control of its own and MUST carry congestion-controlled traffic or run in a network managed to avoid congestion.

## GUE and plain UDP encapsulation

Generic UDP Encapsulation (GUE) is a 4-byte header plus flag-selected optional fields, on UDP port 6080. The payload is named by IP protocol number, so GUE can carry any IP protocol, including plain TCP. Variant 1 has a clever trick: the first two bits of the UDP payload are `01`, which are also the first two bits of both an IPv4 (`0100`) and an IPv6 (`0110`) header. An IP packet can therefore sit directly behind the UDP header with no GUE header at all.

GUE never became a standard. draft-ietf-intarea-gue-09 dates from October 2019 and has expired. Linux still implements the format, along with the simpler foo-over-UDP (FOU), where the UDP port alone decides what is inside. MPLS-in-UDP (RFC 7510, port 6635) uses the same port-means-payload idea, and the Linux `bareudp` device generalises it.

### Why UDP

UDP adds 8 bytes and seems to do nothing for a tunnel. It earns its place for three reasons.

- **Load balancing.** Routers spread flows over equal-cost paths by hashing addresses and ports. All packets between two tunnel endpoints share the same addresses, so without ports they share one path. The encapsulator puts a hash of the inner flow into the UDP source port. Every flow keeps one path and different flows use different paths.
- **Hardware support.** Network cards already know how to spread UDP by port, checksum it and segment through it.
- **Reachability.** NATs and firewalls pass UDP far more often than an unknown protocol number ([[15 - NAT, Firewalls and Middleboxes]]).

These goals conflict. A tunnel that uses the source port for entropy sends one inner conversation from many outer ports, and replies come back to the fixed port rather than to those ports. RFC 8085 section 5.1.1 says plainly that this use is expected to reduce the probability of getting through middleboxes. That is why VXLAN and Geneve vary the port inside a data centre, while ESP-in-UDP and WireGuard keep it fixed to cross a NAT.

RFC 8085 section 5.1.1 also gives the numbers: the port SHOULD be in 49152 to 65535, which leaves 14 bits of entropy, and a flow's port SHOULD NOT change more than once every thirty seconds.

### The UDP checksum question

Computing a checksum over the whole payload is expensive for a device that sees only headers. So tunnels want to send a zero checksum. In IPv4 that is always allowed. In IPv6 it is a special exception (RFC 6935 and RFC 6936), because the IPv6 header has no checksum and a corrupted destination address would go unnoticed. RFC 8085 section 3.4.1 requires that the checksum be on by default for IPv6, and that a receiver accept zero only on ports where this was specifically enabled.

The documents do not agree with each other here:

| Document | Outer IPv4 | Outer IPv6 |
|---|---|---|
| RFC 7348 (VXLAN) | SHOULD be zero | SHOULD be zero (same text for both) |
| draft-ietf-nvo3-rfc7348bis-12 | SHOULD be zero | SHOULD use zero-checksum mode, in managed networks |
| RFC 8926 (Geneve) | SHOULD be computed | MUST be computed by default |
| RFC 8085 (all UDP use) | SHOULD be computed | MUST be computed by default |

Geneve's position is the more recent considered one in an RFC. The reason to care is misdelivery: RFC 9638 section 6.2.2 notes that a single bit error in the VNI could deliver a packet to the wrong tenant.

## MPLS and segment routing

### MPLS

Multiprotocol Label Switching (MPLS) sits between layer 2 and layer 3. An ingress router classifies a packet once and pushes a short label. Each router after that looks up only the label in a table, swaps it for another and forwards. Nothing after the ingress needs to understand the inner packet. The routers are called label switching routers (LSRs).

Each label stack entry is 4 bytes (RFC 3032; the 3-bit field was renamed by RFC 5462):

| Field | Bits | Meaning |
|---|---|---|
| Label | 20 | The lookup key. Values 0 to 15 are reserved. |
| TC (Traffic Class) | 3 | Queue treatment and, per RFC 5129, ECN |
| S | 1 | 1 on the last entry (bottom of the stack) |
| TTL | 8 | Hop limit for the labelled path |

Labels stack. An outer label can take the packet to the far edge router, while an inner label tells that router which customer network it belongs to. There is no payload type field: the router that pops the last label must know what is underneath from the label's meaning (RFC 3032 section 2.2). This saves bytes and costs debuggability.

MPLS has the same load-balancing problem as other tunnels. Transit routers either guess at the payload or hash the labels. RFC 6790 adds an explicit answer: the ingress inserts reserved label 7 (the entropy label indicator) followed by a label whose only purpose is to be hashed.

### Segment routing

Classical MPLS traffic engineering keeps state for each path in every router along it. Segment routing (SR, RFC 8402) removes that state by source routing: the ingress writes the path into the packet as an ordered list of segments, and per-flow state exists only at the ingress. A segment can mean "take the shortest path to node X", "leave by this interface" or "hand to this service".

| | SR-MPLS (RFC 8660) | SRv6 (RFC 8754, RFC 8986) |
|---|---|---|
| A segment identifier (SID) is | An MPLS label | A 128-bit value, normally an IPv6 address |
| The list lives in | The label stack, top first | The Segment Routing Header, last segment first |
| Moving to the next segment | Pop the top label | Decrement Segments Left, set the destination address to the next entry |
| Cost per segment | 4 bytes | 16 bytes |
| Routers with no SR support | Must support MPLS | Forward it as ordinary IPv6 |

The Segment Routing Header (SRH) is IPv6 routing header type 4. It has 8 fixed bytes and then 16 bytes per entry. Three improvements exist for its size: with one segment and no options the SRH can be left out, a reduced SRH omits the first segment because it is already in the destination address (RFC 8754 section 4.1.1), and RFC 9800 packs compressed SIDs into the 128-bit entries. RFC 10094 (2026) clarified that list entries need not be literal IPv6 addresses, only values that can be mapped to one.

SRv6 depends on a closed domain. RFC 8754 section 5.1 requires that packets from outside addressed to a SID inside are dropped at the edge, because otherwise outsiders could steer packets by source routing. RFC 9602 reserved 5f00::/16 for SIDs, which makes such filters easier to write.

## IPsec

IPsec protects IP packets themselves. A security association (SA) is a one-way agreement on keys and algorithms, identified at the receiver by a Security Parameters Index (SPI). The Encapsulating Security Payload (ESP, RFC 4303) encrypts and authenticates. The older Authentication Header (AH, RFC 4302) only authenticates, and covers parts of the outer IP header, so it cannot pass a NAT that rewrites addresses.

### ESP on the wire

| Part | Bytes | Encrypted | Meaning |
|---|---|---|---|
| SPI | 4 | No | Which SA to use |
| Sequence Number | 4 | No | Replay protection. With extended numbers it counts in 64 bits but only the low 32 are sent. |
| Initialization vector (IV) | 8 for AES-GCM (RFC 4106) | No | Unique per packet |
| Payload | Variable | Yes | Whole IP packet, or transport segment |
| Padding | 0 to 255 | Yes | At least enough for 4-byte alignment |
| Pad Length | 1 | Yes | |
| Next Header | 1 | Yes | What the payload is |
| Integrity Check Value (ICV) | 16 for the usual AES-GCM | No | Authentication tag |

The payload type sits in the encrypted trailer, so an observer cannot tell TCP from UDP. ESP also has no version field. RFC 4303 section 2 says any incompatibility must be handled by signalling between the peers.

The IV repeats information the sequence number already carries. RFC 8750 therefore allows an implicit IV, which saves 8 bytes per packet.

### Transport and tunnel mode

| | Transport mode | Tunnel mode |
|---|---|---|
| What is protected | The payload of the original IP packet | The whole original packet |
| IP headers on the wire | The original one | A new outer one; the original is encrypted |
| Typical use | Host to host, or under another tunnel such as GRE | Gateway to gateway, or laptop to gateway |
| Extra bytes over IPv4 | ESP only | ESP plus 20 |

### Replay protection

An attacker can record a valid encrypted packet and send it again. The receiver keeps the highest authenticated sequence number and a bitmap of recent ones. A packet left of the window or already seen is dropped. RFC 4303 section 3.4.3 requires support for a window of 32 packets and says 64 SHOULD be the default, with larger windows on fast links.

The window interacts with quality of service. If the tunnel copies DSCP outward and a router delays low-priority packets behind high-priority ones, the delayed ones can fall out of the window. RFC 2983 section 4.1 recommends keeping each such tunnel to one ordered class, and using parallel tunnels when different classes are needed.

### IKEv2 in outline

The Internet Key Exchange version 2 (IKEv2, RFC 7296) sets up SAs. In the normal case four messages do everything:

```mermaid
sequenceDiagram
  participant I as "Initiator"
  participant R as "Responder"
  I->>R: "IKE_SA_INIT: algorithms, Diffie-Hellman value, nonce"
  R->>I: "IKE_SA_INIT: choice, Diffie-Hellman value, nonce"
  Note over I,R: "Everything after this is encrypted"
  I->>R: "IKE_AUTH: identity, proof, first Child SA proposal, traffic selectors"
  R->>I: "IKE_AUTH: identity, proof, accepted Child SA"
  Note over I,R: "ESP packets can flow"
```

Later CREATE_CHILD_SA exchanges add or rekey SAs, and INFORMATIONAL exchanges delete them, report errors and check that the peer is alive. RFC 9370 lets IKEv2 combine several key exchanges, which is the hook for post-quantum methods.

### Crossing NATs

A NAT cannot rewrite ports it cannot see, and ESP has none. RFC 3948 puts ESP behind a UDP header on port 4500, the same port IKE uses. The receiver tells them apart by the first 4 bytes: an ESP packet begins with its SPI, which may not be zero there, and an IKE message on that port begins with four zero bytes (the Non-ESP Marker). A single byte 0xFF is a keepalive that holds the NAT mapping open, sent after 20 idle seconds by default.

When UDP is blocked completely, RFC 9329 allows IKE and ESP inside TCP. Its section 9.1 discourages running TCP inside TCP: loss on the outer connection appears to the inner one as delay, both may retransmit, and performance can collapse.

## WireGuard

WireGuard has no RFC. Its authority is the project's protocol page and whitepaper (draft revision of June 2020), and the implementation in the Linux kernel. It does a similar job to ESP tunnel mode plus IKEv2, with far fewer choices.

- **One set of algorithms.** Curve25519, ChaCha20-Poly1305 and BLAKE2s, with a handshake from the Noise framework. The whitepaper calls it "cryptographically opinionated": there is no negotiation, and if a primitive breaks, all endpoints must update.
- **Identity is a public key.** Each peer has a list of allowed inner prefixes. The same list routes outgoing packets to a peer and filters incoming ones after decryption. The paper names this cryptokey routing.
- **One round trip.** Initiation, response, then data.
- **Silence.** It does not answer packets that fail authentication, so a scanner sees nothing.
- **Roaming.** The peer's address is simply the source of the last correctly authenticated packet.

The data message has a 16-byte header, followed by the encrypted packet and a 16-byte tag:

| Field | Bytes | Meaning |
|---|---|---|
| Type | 1 | 4 for data |
| Reserved | 3 | Zero. Makes the first word readable as one little-endian integer. |
| Receiver index | 4 | Chosen by the receiver, so lookup is direct |
| Counter | 8 | Nonce and replay counter in one |
| Encrypted packet | Variable | Inner packet padded with zeros to a multiple of 16, but not beyond the MTU |
| Tag | 16 | Poly1305 authentication tag |

Unlike the RFC formats, these integers are little-endian. The timers are fixed constants: a new handshake after 120 seconds, a hard limit of 180 seconds per key, a retry every 5 seconds, and a passive keepalive 10 seconds after receiving data with nothing to send back. When neither side has traffic, nothing is sent.

## Overhead and MTU arithmetic

The tunnel MTU is the largest inner packet that fits without fragmentation:

```text
tunnel MTU = underlay path MTU - all bytes added between the outer IP header (included) and the inner IP header (excluded)
```

Two traps are in that sentence. The outer Ethernet header does not count, because an MTU already excludes it. The inner Ethernet header does count, for tunnels that carry frames.

| Encapsulation, underlay path MTU 1500 | Added bytes | Largest inner IP packet |
|---|---|---|
| MPLS, one label, if the link payload is limited to 1500 | 4 | 1496 |
| IP-in-IP over IPv4 | 20 | 1480 |
| GRE over IPv4, no options | 20 + 4 = 24 | 1476 |
| GRE over IPv4 with key | 20 + 8 = 28 | 1472 |
| GUE variant 0 over IPv4, no extensions | 20 + 8 + 4 = 32 | 1468 |
| GRE carrying Ethernet (gretap), IPv4 | 20 + 4 + 14 = 38 | 1462 |
| IPv6 outer header only | 40 | 1460 |
| IPv6 outer header with encapsulation limit option (`ip6tnl` default in iproute2) | 40 + 8 = 48 | 1452 |
| VXLAN, or Geneve without options, over IPv4 | 20 + 8 + 8 + 14 = 50 | 1450 |
| ESP tunnel mode, AES-GCM with 16-byte ICV, IPv4 | 20 + 8 + 8 + 2 + 16 = 54, plus 0 to 3 padding | 1446 |
| WireGuard over IPv4 | 20 + 8 + 16 + 16 = 60 | 1440 |
| The same ESP in UDP, IPv4 | 62, plus 0 to 3 padding | 1438 |
| VXLAN over IPv6 | 40 + 8 + 8 + 14 = 70 | 1430 |
| WireGuard over IPv6 (Linux default assumes this) | 40 + 8 + 16 + 16 = 80 | 1420 |
| SRv6 encapsulation, 3 segments, full SRH | 40 + 8 + 48 = 96 | 1404 |

An inner VLAN tag adds 4 more. Geneve options add up to 252, and RFC 8926 section 4.4.1 says to assume the maximum option length when choosing the MTU, since options may differ per packet.

### What to do with a packet that does not fit

RFC 4459 lists the choices, and none is free:

| Choice | Works for | Cost |
|---|---|---|
| Make the underlay MTU larger | Networks you control | Needs every link; this is what VXLAN recommends |
| Drop it and tell the sender (ICMP) | Senders doing path MTU discovery | Fails silently if ICMP is filtered |
| Fragment the inner packet, then encapsulate each piece | IPv4 with DF clear only | The final destination reassembles |
| Fragment the outer packet | Anything | The egress must reassemble at line rate; one lost fragment loses the whole packet; IPv4 IDs wrap |

VXLAN goes further: VTEPs MUST NOT fragment VXLAN packets, and a receiving VTEP MAY discard fragments (RFC 7348 section 4.3). WireGuard goes the other way: the Linux implementation sends its outer IPv4 packets with DF clear, so they can be fragmented.

> [!warning] Linux VTEPs can fragment
> Linux leaves DF clear on VXLAN and Geneve packets over IPv4 unless told otherwise, so an oversized packet may be fragmented although RFC 7348 forbids a VTEP to do that, and the far VTEP may discard the pieces. See the differences table in Debugging.

### The ICMP problem

If a router inside the tunnel path drops a packet as too big, it reports to the outer source, which is the encapsulator and not the original sender. The encapsulator must remember the smaller tunnel MTU and apply it to later packets, sending its own ICMP message inward. RFC 2003 section 5 calls this soft state. It has to work this way because IPv4 routers are only obliged to quote 8 bytes beyond the IP header, which is too little to recover the inner sender. For a bridged VXLAN network there is a further difficulty: a layer 2 device has no natural way to send an ICMP message to a host. Linux works around this by building the ICMP reply itself when a VXLAN or Geneve device is a bridge port (`skb_tunnel_check_pmtu()` in `net/ipv4/ip_tunnel_core.c`). Its VXLAN driver also needs the quoted packet to include the UDP and VXLAN headers, 16 bytes, before it will match an ICMP error to a tunnel (`vxlan_err_lookup()`), so a router that quotes only 8 is not enough.

> [!warning] Do not rely on path MTU discovery through a tunnel
> **Rule of thumb:** set the inner MTU explicitly, and clamp the TCP maximum segment size where IPv4 and IPv6 TCP enter the tunnel. The reason is that discovery needs two ICMP steps to work, one in the underlay and one inside. Test it by sending the largest inner packet with DF set end to end, both ways. [[11 - ICMP, Path MTU and Fragmentation]] explains discovery and clamping.

## Inner and outer headers

### ECN

Explicit Congestion Notification (ECN) lets a router mark a packet instead of dropping it. The codepoints are Not-ECT (transport does not support ECN), ECT(0) and ECT(1) (supported), and CE (congestion experienced). If a router inside a tunnel marks the outer header and the egress throws that header away, the sender never hears about the congestion.

RFC 6040 sets the rules, and RFC 9601 confirms that they also apply when a shim such as GRE, VXLAN or Geneve sits between the two IP headers. The ingress copies the inner ECN field to the outer header (normal mode), or writes Not-ECT if the egress might not support ECN (compatibility mode). The egress combines the two:

| Inner arrives as | Outer Not-ECT | Outer ECT(0) | Outer ECT(1) | Outer CE |
|---|---|---|---|---|
| Not-ECT | Not-ECT | Not-ECT, suspicious | Not-ECT, suspicious | **Drop** |
| ECT(0) | ECT(0) | ECT(0) | ECT(1) | CE |
| ECT(1) | ECT(1) | ECT(1) | ECT(1) | CE |
| CE | CE | CE | CE, suspicious | CE |

The drop looks harsh but is the point. The network said "congestion", and the inner transport can only understand loss, so the egress delivers the message in the one form it understands.

RFC 9601 section 4 also states the safe default: if you do not know that the egress handles ECN, the ingress MUST be configured to zero the outer ECN field. It also forbids treating the old Type of Service byte as one 8-bit value, because copying DSCP that way copies ECN by accident.

### DSCP

The Differentiated Services Code Point (DSCP) selects a queue ([[21 - Queues, Scheduling and QoS]]). RFC 2983 describes two models. In the uniform model the DSCP is copied out at the ingress and back in at the egress, as if the tunnel were not there. In the pipe model the egress ignores the outer value, so marks changed by the underlay do not leak into the tenant's packet. RFC 8926 finds the pipe model a better fit for virtual networks.

For encrypted tunnels, copying DSCP outward reveals something about the contents. RFC 4301 copies it by default but allows a fixed value. WireGuard never copies it for data packets, and sends handshakes with AF41, for exactly this reason.

### TTL

Under the pipe approach of RFC 2003, the outer TTL is set independently and the tunnel is one hop. MPLS as first specified copies the TTL in and back out, so every router along the path is visible to traceroute. RFC 3443 describes both behaviours, and Linux chooses between them with a sysctl:

```properties
net.mpls.ip_ttl_propagate = 1
net.mpls.default_ttl = 255
```

### Entropy

Entropy here means the variety in header fields that lets routers separate flows. The table shows where each format puts it:

| Format | Where routers find entropy | If they do not look there |
|---|---|---|
| IP-in-IP, GRE | Nowhere in the outer IPv4 header; some devices parse the inner packet | All flows between two endpoints take one path |
| VXLAN, Geneve, GRE-in-UDP, MPLS-in-UDP | UDP source port | Not a problem: hashing ports is common |
| Any IPv6 outer header | Flow label (RFC 6438) | Falls back to addresses |
| MPLS | Entropy label, or guessing at the payload | One path per label stack |
| SRv6 | Flow label; the source MUST compute it from the inner packet for traffic crossing the domain (RFC 8754 section 5.5) | "Likely" one link per edge pair, says the RFC |
| ESP directly over IP | The SPI, if the router knows to read it (Linux does, where it hashes ports) | One path per pair; with the SPI, one per SA |
| ESP-in-UDP, WireGuard | Nothing by design; the ports are fixed | One path per peer pair |

Even with perfect entropy, one inner flow stays on one path, and one encrypted tunnel usually stays on one CPU core. RFC 9611 addresses the second limit by letting IKEv2 create several identical Child SAs, one per CPU or queue, because sharing a sequence number between CPUs is slow.

On a Linux router, IPv4 forwarding uses only addresses for multipath by default. For UDP-based tunnels use policy 1. For IP-in-IP and GRE, policy 2 uses the inner addresses if present. The IPv6 family has a setting of the same name.

```properties
net.ipv4.fib_multipath_hash_policy = 1
net.ipv6.fib_multipath_hash_policy = 1
```

### Offloads

Fast TCP on Linux depends on handling large chunks: the stack passes down up to tens of kilobytes at once and the network card cuts it into packets ([[18 - The Linux Packet Path]]). With a tunnel, the card must cut the inner TCP stream and repeat all outer headers on each piece. That requires the card to understand the encapsulation.

Linux describes this with separate features: `tx-udp_tnl-segmentation`, a variant for a non-zero outer checksum, and equivalents for GRE and IP-in-IP. The kernel tracks only two levels of headers, outer and inner, so do not expect the same hardware help for a tunnel inside a tunnel. Its checksum documentation also describes a neat saving called local checksum offload: once the inner checksum is known to be correct, the sum over the inner packet is a known constant, so the outer checksum can be computed from headers alone.

An unusual port or header can switch all this off. A card that finds VXLAN by port 4789 will not recognise it elsewhere until the driver is told, and the kernel keeps a per-device table of such ports, shown by `ethtool --show-tunnels`.

## Security of tunnels

> [!danger] A 24-bit network identifier is not an access control
> IP-in-IP, GRE, VXLAN, Geneve and SRv6 (without its optional HMAC) carry no authentication. A packet that reaches the egress with plausible fields is unwrapped and delivered. RFC 9638 section 6.2.2 points out that any unprivileged application able to send UDP can forge VXLAN packets with any VNI. The published defences are to filter the tunnel ports and protocol numbers at the edge of the underlay, to accept packets only from known endpoints, and to run IPsec under the tunnel where the underlay is not trusted.

Tunnels also blind other controls. RFC 6169 section 2.1 describes how a firewall that does not parse the encapsulation inspects only the outer header, so policy meant for the inner packet is never applied. Apply policy again after decapsulation. On Linux the inner packet appears on the tunnel interface, so rules for that interface see it in clear form.

Encryption changes the picture but leaves size, timing and endpoints visible. ESP allows extra padding against traffic analysis, and RFC 9347 defines a mode of fixed-size ESP packets sent at a constant rate, each of which can carry partial, whole or multiple inner packets.

## Tunnels in Linux

A tunnel in Linux is usually a network device. Routing sends the inner packet to the device, its transmit function adds headers, and the result goes through a second route lookup for the outer destination.

```mermaid
flowchart TD
  A["Inner packet, first route lookup"] --> B["Tunnel device, for example vxlan0"]
  B --> C["Find the remote endpoint: configured, forwarding database or allowed IPs"]
  C --> D["Compute flow hash and source port, set outer ECN"]
  D --> E["Second route lookup for the outer destination"]
  E --> F["Check the size against the outer path MTU"]
  F --> G["Add outer headers, IP output, netfilter again"]
  G --> H["Queue and driver of the physical device"]
```

| Device type (`ip link add type ...`) | Notes for v7.4, from source and `ip-link(8)` |
|---|---|
| `ipip`, `gre`, `gretap`, `ip6tnl` | Point to point, or many remotes with external metadata. DF is set by default (`pmtudisc`) for `ipip` and `gre`. |
| `vxlan` | Learns remote MACs, which age out after 300 seconds. Default destination port 8472, not 4789. |
| `geneve` | Default port 6081. Options need external (metadata) mode; otherwise packets with critical options are dropped. |
| `wireguard` | Default MTU 1420 |
| `bareudp` | Payload type fixed per port |
| IPsec (`ip xfrm`) | A transformation applied by policy, not a device, unless an `xfrm` interface is used |

A VXLAN example with the choices written out:

```bash
ip link add vxlan100 type vxlan id 5001 dev eth0 local 192.0.2.1 remote 192.0.2.2 dstport 4789 df set
```

Naming the lower device (`dev eth0`) matters more than it seems. The driver derives the MTU from the lower device. Without one, the device keeps the Ethernet default of 1500, which is 50 bytes too many on a 1500-byte underlay.

Receiving SR-enabled packets and MPLS is off by default, for good reasons:

```properties
net.ipv6.conf.all.seg6_enabled = 0
net.mpls.platform_labels = 0
```

## Worked examples

### A VXLAN packet, byte by byte

> [!info] Illustrative
> Built offline with scapy 2.8.0 from documentation addresses. It was never sent. The frame check sequence is not shown.

The inner packet is a TCP segment with 4 bytes of data ("PING") from 198.51.100.10 to 198.51.100.20, marked ECT(0). The VNI is 5001.

```text
0000  02 00 00 00 01 02 02 00 00 00 01 01 08 00 45 02
0010  00 5e 00 00 40 00 40 11 b6 89 c0 00 02 01 c0 00
0020  02 02 c5 a1 12 b5 00 4a 00 00 08 00 00 00 00 13
0030  89 00 02 00 00 00 00 14 02 00 00 00 00 0a 08 00
0040  45 02 00 2c 12 34 40 00 40 06 d4 10 c6 33 64 0a
0050  c6 33 64 14 9c 40 01 bb 00 00 03 e8 00 00 07 d0
0060  50 18 01 f5 11 0a 00 00 50 49 4e 47
```

| Offset | Bytes | Decoded |
|---|---|---|
| 0x00 | 14 | Outer Ethernet header, EtherType 0x0800 |
| 0x0e | 20 | Outer IPv4. `45` is version 4 and 5 x 4 = 20 bytes. The second byte `02` is DSCP 0 with ECT(0), copied from inside. `40 00` means DF set. `11` is protocol 17, UDP. |
| 0x22 | 8 | Outer UDP. Source port 0xc5a1 = 50593 (the flow hash). Destination 0x12b5 = 4789. Length 0x004a = 74. Checksum zero. |
| 0x2a | 8 | VXLAN. Flags `08` is binary 0000 1000, the I bit. VNI 0x001389 = 5001. |
| 0x32 | 14 | Inner Ethernet header |
| 0x40 | 20 | Inner IPv4, total length 0x002c = 44 |
| 0x54 | 20 | Inner TCP |
| 0x68 | 4 | "PING" |

Check the lengths from the inside out. Inner IP is 20 + 20 + 4 = 44. Outer UDP is 8 + 8 + 14 + 44 = 74 = 0x4a. Outer IP is 20 + 74 = 94 = 0x5e. The frame is 14 + 94 = 108 bytes.

The outer IPv4 checksum, with its own field as zero:

```text
4502 + 005e + 0000 + 4000 + 4011 + 0000 + c000 + 0201 + c000 + 0202 = 24974
fold the carry: 4974 + 2 = 4976
complement:     ffff - 4976 = b689
```

This matches bytes `b6 89` in the dump.

### The same inner packet in GRE with a key

> [!info] Illustrative
> Built the same way. Only the outer IPv4 and GRE headers are shown.

```text
45 02 00 48 00 00 40 00 40 2f b6 81 c0 00 02 01 c0 00 02 02
20 00 08 00 00 00 00 2a
```

Protocol `2f` is 47, GRE. The first GRE byte `20` is binary 0010 0000: only the K bit (bit 2) is set. The protocol type is 0x0800 and the key is 0x2a = 42. The total length is 0x48 = 72 = 20 + 8 + 44. The VXLAN version of the same packet needs 94 bytes. The 22-byte difference is the UDP header (8) plus the inner Ethernet header (14); the GRE header with a key and the VXLAN header are both 8 bytes.

### A Geneve header with a critical option

> [!info] Illustrative
> Encoded by hand from RFC 8926. The option uses the experimental class range 0xFF00 to 0xFFFF.

```text
02 40 65 58  00 13 89 00  ff 00 80 01  00 01 00 02
```

- `02`: version 0 in the top two bits, Opt Len 2, so 2 x 4 = 8 bytes of options.
- `40`: O is 0, C is 1. A receiver without option support must drop this packet.
- `65 58`: an Ethernet frame follows. `00 13 89 00`: VNI 5001 and a reserved byte.
- `ff 00`: Option Class. `80`: Type with the critical bit set. `01`: 4 bytes of data follow.
- The payload begins at 8 + 8 = 16 bytes into the header. A device that knows no options still finds it from Opt Len alone.

### Two MPLS labels

> [!info] Illustrative
> Computed from the RFC 3032 layout. The labels are invented: 16001 is node 1 in a segment routing label block that starts at 16000, and 24005 stands for a customer network.

An entry is `label << 12 | TC << 9 | S << 8 | TTL`.

```text
16001 = 0x03e81, TC 0, S 0, TTL 64  ->  03 e8 10 40
24005 = 0x05dc5, TC 0, S 1, TTL 64  ->  05 dc 51 40
```

### An SRv6 header across three segments

> [!info] Illustrative
> Computed from RFC 8754 section 4.1. S1, S2 and S3 are the segments in travel order.

The list is stored backwards: Segment List[0] = S3, [1] = S2, [2] = S1. Hdr Ext Len counts 8-byte units after the first 8 bytes: 3 x 16 / 8 = 6.

| Where | Destination address | Segments Left |
|---|---|---|
| Leaving the source | S1 | 2 |
| After node S1 | S2 | 1 |
| After node S2 | S3 | 0 |

With the reduced form S1 is left out of the list, so the header is 8 + 32 = 40 bytes instead of 56.

### ESP padding and the odd MTU

> [!info] Illustrative
> Calculated from RFC 4303 and RFC 4106 for tunnel mode over IPv4 with AES-GCM and a 16-byte ICV. The formula agrees with `xfrm_state_mtu()` in Linux v7.4.

Payload + padding + 2 trailer bytes must be a multiple of 4. The total is 20 + 8 + 8 + payload + padding + 2 + 16.

| Inner packet | Padding | Outer packet | Fits in 1500? |
|---|---|---|---|
| 84 (a default ping) | 2 | 140 | Yes |
| 1446 | 0 | 1500 | Yes, exactly |
| 1447 | 3 | 1504 | No |
| 1500 | 2 | 1556 | No |

One more inner byte costs four outer bytes. For IPv4 TCP without options, the largest segment is 1446 - 40 = 1406 bytes, or 1394 with the 12-byte timestamp option.

### An overlay inside a VPN

> [!info] Illustrative
> Arithmetic from the overhead table above.

VXLAN over a WireGuard link whose MTU is 1420: 1420 - 50 = 1370. If the VXLAN device kept 1450, inner packets between 1371 and 1450 bytes would not fit. With DF set on the VXLAN packets they are dropped; with DF clear they are fragmented, which costs speed and fails if the far side discards fragments. Small packets, and so pings and TCP handshakes, work either way, while bulk transfers stall. That pattern is the signature of an MTU fault.

### Why outer IPv4 fragments are dangerous at speed

> [!info] Illustrative
> Arithmetic only. The 30-second timeout is `IP_FRAG_TIME` in Linux v7.4.

The IPv4 Identification field has 16 bits, so it repeats after 65,536 packets between the same two endpoints. At 10 Gbit/s with 1500-byte packets:

```text
65,536 packets x 12,000 bits = 786,432,000 bits
786,432,000 / 10,000,000,000 = 0.079 seconds
```

An unfinished packet waits up to 30 seconds for its missing fragment. In that time the ID may repeat about 380 times, so a fragment can be joined to the wrong packet. A tunnel makes this worse than normal traffic, because all inner flows share one pair of outer addresses. RFC 4459 section 3.1 gives this as a reason to avoid outer fragmentation in IPv4.

### A congestion mark crossing the tunnel

> [!info] Illustrative
> Applies the RFC 6040 table to the VXLAN packet above. Checksums were computed with scapy.

1. The sender marks the packet ECT(0). The ingress copies that to the outer header.
2. A congested underlay switch changes the outer field from ECT(0) to CE.
3. The egress sees inner ECT(0) and outer CE. It sets the inner field to CE.
4. The inner byte changes from `02` to `03`, so the inner IPv4 checksum changes from 0xd410 to 0xd40f.
5. The receiving TCP reports the mark to the sender, which slows down. No packet was lost.

## Design lessons

**1. Say how long your header is.** The IETF compared Geneve, GUE and VXLAN-GPE and published the reasoning as RFC 9638. One stated weakness of VXLAN-GPE was the absence of a header length, which makes it hard to skip to the inner payload (section 7, item 3). The trade-off is a few bits in every packet. The evidence is that network cards and transit devices first need to find the payload, long before they need to understand your extensions (section 6.3).

**2. Choose extension fields by asking who will parse them.** Flags with fixed-size fields are quick to parse but force you to guess which extensions will matter. TLVs are flexible but expensive in hardware. RFC 9638 section 6.6 proposes a middle way: TLVs with restricted size and alignment, plus a control plane through which a receiver states which ones it accepts and in what order. RFC 8926 also forbids changing the length of a fixed-length option once defined, because implementations will have hard-coded it.

**3. Mark what may be ignored.** Geneve's critical bit lets a receiver separate "skip this" from "drop this" without knowing the option. The trade-off is that senders can now cause drops, so the bit is only safe when peers' abilities are known. RFC 9638 section 7, item 6 kept the bit for this reason. Decide also who may act on it: Geneve forbids transit devices from dropping on it.

**4. Reserved bits are only useful if receivers ignore them.** RFC 7348 says to ignore reserved bits on receipt. Linux drops such packets instead, and its source comment says this is more robust and a little safer for adding extensions. Each side has a point, but the effect is that a new VXLAN flag cannot be sent to an unprepared Linux peer. If you want to use bits later, exercise them from the first release ([[50 - Protocol Design - Principles]] covers greasing).

**5. Give the network something to hash.** Protocols that hid the flow had to be fixed afterwards: MPLS gained entropy labels (RFC 6790), GRE gained a UDP wrapper (RFC 8086) and MPLS gained one too (RFC 7510). Expose a flow identifier in a field that existing routers already read. The trade-off is privacy, since it tells observers how many flows exist, and NAT traversal, since varying the port hurts it. Choose per environment, as VXLAN and WireGuard did in opposite ways.

**6. Budget bytes at both ends of the size range.** VXLAN's 50 bytes are 3.4 % on top of a 1450-byte inner packet but 60 % on top of an 84-byte one. Small-packet workloads such as voice, acknowledgements and remote procedure calls pay most. The records of trimming show where waste hides: implicit IVs (RFC 8750) removed bytes that duplicated the sequence number, and compressed SIDs (RFC 9800) shortened repeated address prefixes.

**7. Treat MTU as part of the protocol.** Tunnels that leave MTU to the operator produce the failure everyone recognises. WireGuard's fixed 1420 default assumes the worst case of an IPv6 underlay and gives up 20 bytes over IPv4 in exchange for not depending on the address family. RFC 9347 goes further and carries pieces of inner packets in fixed-size outer ones, so the inner size no longer matters, at the price of reassembly. Decide which of these you want before you fix the header.

**8. Signals must cross the boundary, or be safely cut off.** RFC 6040 exists because earlier tunnel rules disagreed on ECN. Its method is worth copying: enumerate every inner and outer combination in one table, define the result of each, including the impossible ones, and give a safe default for unknown peers. RFC 9601 then had to repeat that the rule applies to shim headers, because the scope had been written ambiguously. State the scope precisely.

**9. Do not put a reliable transport under another one.** RFC 9329 section 9.1 documents the harm of TCP in TCP. A tunnel should normally be unreliable and leave recovery to the inner transport. RFC 8085 section 3.1.11 applies the same logic to congestion control: a tunnel that carries congestion-controlled IP traffic SHOULD NOT add its own, while one carrying anything else needs a control mechanism or a circuit breaker.

**10. Negotiation is a choice, not a duty.** IPsec negotiates algorithms, modes and lifetimes, and its algorithm requirements have to be revised in separate RFCs (RFC 8221, RFC 8247). WireGuard negotiates nothing. The trade-off is explicit in its paper: less complexity against the need to update every endpoint if a primitive fails. Fixed choices suit a protocol whose endpoints one party can upgrade. [[52 - Protocol Case Studies]] examines WireGuard further.

**11. Let the receiver pick the lookup key.** ESP's SPI and WireGuard's receiver index are both chosen by the receiver. The receiver can index a table directly and is not tied to the sender's address, which is what makes roaming simple. QUIC connection IDs use the same idea ([[27 - QUIC]]).

**12. A sequence number is shared state.** ESP's single counter per SA gives cheap replay protection, but limits one SA to about one CPU. RFC 9611 reports, for its example implementation, aggregate throughput rising from 5 Gbit/s on one CPU to 40 to 60 Gbit/s on 25 to 30 CPUs when each has its own SA. If your protocol numbers packets, plan from the start for several independent number spaces.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Ping and TCP connect work, large transfers hang | Inner MTU too large, and ICMP lost somewhere | Set the tunnel MTU by the table above; clamp the TCP segment size; raise the underlay MTU if you own it |
| VXLAN device shows MTU 1500 on a 1500-byte underlay | Created without a lower device, so Linux could not derive the MTU | Add `dev`, or set the MTU explicitly |
| Tunnel configured on both sides, no traffic, no error | Different ports: Linux VXLAN default 8472 against 4789 elsewhere | Set `dstport 4789` |
| Packets arrive on the underlay but not on the tunnel device | VNI or key mismatch, non-zero reserved bits, or unknown critical option | Compare identifiers in a capture; check drop reasons |
| VXLAN over IPv6 is dropped by a Linux receiver | The sender uses a zero UDP checksum, which Linux rejects by default over IPv6 | Enable checksums at the sender, or `udp6zerocsumrx` in a managed network |
| One underlay link is full while its equals are idle | No entropy: IP-in-IP, GRE, encrypted tunnel, or routers hashing addresses only | Use a UDP-based format, flow labels or several tunnels; change the hash policy |
| Throughput far below line rate, one CPU core busy | No tunnel segmentation offload, nested tunnels, or one SA per core limit | Check offload features; avoid nesting; use per-CPU SAs |
| Kernel logs "Dead loop on virtual device", or the tunnel flaps | The route to the far endpoint goes through the tunnel itself | Pin a specific route for the endpoint outside the tunnel |
| Log line "non-ECT from ... with TOS=..." | The outer header carries ECN bits that the inner transport did not set | Find the device that rewrites the whole Type of Service byte |
| ESP drops rise under load, `XfrmInStateSeqError` counts | Reordering beyond the replay window | Larger window; one traffic class per SA |
| Tunnel dies after idle time, revives on outgoing traffic | NAT or firewall mapping expired | Keepalives shorter than the timeout |
| Silent data corruption with outer fragmentation | IPv4 ID wrap joined fragments of different packets | Stop outer fragmentation: set DF and fix the MTU |

## Debugging

Work from the outside in. First show that outer packets leave and arrive, then that they are accepted, then that the inner packet is delivered.

| Question | Where to look |
|---|---|
| What parameters does the device really have? | `ip -d link show dev vxlan100` prints the port, VNI, DF mode, checksum flags and MTU |
| Does the underlay carry the outer packets? | `tcpdump` on the physical device, with filters such as `udp port 4789`, `proto 47`, `proto 50` or `udp port 4500` |
| Is the inner packet delivered? | `tcpdump` on the tunnel device |
| Does VXLAN know where the MAC lives? | `bridge fdb show dev vxlan100` |
| Which path will the outer packet take? | `ip route get 192.0.2.2`, which also shows a cached path MTU |
| Why did the kernel drop it? | Interface error counters, and drop reasons such as `TUNNEL_INVALID_HDR`, `TUNNEL_NOT_FOUND` and `IP_TUNNEL_ECN` |
| What is IPsec doing? | `ip -s xfrm state`, `ip xfrm policy`, and `/proc/net/xfrm_stat` |
| Is WireGuard up? | `wg show`: look at the latest handshake time and transfer counts |
| Is the card helping? | `ethtool -k eth0` for the tunnel features, `ethtool --show-tunnels eth0` for known ports |

Captures of tunnels have two traps. Wireshark and tcpdump decode by port, so VXLAN on port 8472 may show as unknown data until you tell the tool. And with segmentation offload, a capture on the sender shows huge packets that never exist on the wire. [[46 - Measuring and Debugging Networks]] covers both.

To separate an MTU fault from a routing fault, send inner packets of increasing size with DF set. A sharp limit at the value from the overhead table points to MTU. Failure at every size does not.

### Where standards and implementations differ

Linux means v7.4 throughout.

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| VXLAN destination port | 4789 SHOULD be the default (RFC 7348 section 5) | Default 8472, kept for early adopters (`drivers/net/vxlan/vxlan_core.c`, `Documentation/networking/vxlan.rst`) | Always set `dstport`, or two vendors will not talk |
| VXLAN source port range | RECOMMENDED 49152 to 65535 (RFC 7348 section 5) | The host's local port range, unless `srcport` is given (`udp_flow_src_port()` in `include/net/udp.h`) | Firewall rules written for the RFC range may miss packets |
| VXLAN reserved bits | MUST be ignored on receipt (RFC 7348 section 5) | Non-zero bits cause a drop unless allowed with `reserved_bits` (`vxlan_rcv()`, which states the divergence) | Peers that use VXLAN extensions fail silently |
| Fragmenting VXLAN | VTEPs MUST NOT fragment (RFC 7348 section 4.3) | DF is clear by default over IPv4, so the IP layer may fragment oversized outer packets (`vxlan_xmit_one()`, `ip_fragment()` in `net/ipv4/ip_output.c`) | Loss at VTEPs that discard fragments. Use `df set` and a correct MTU. |
| VXLAN outer checksum | SHOULD be zero; a received zero MUST be accepted (RFC 7348 section 5) | Sent by default over IPv4 and IPv6; a zero checksum over IPv6 is rejected unless `udp6zerocsumrx` is set | Interoperability failure over IPv6. Linux here follows the general rule of RFC 8085 section 3.4.1. |
| Geneve checksum over IPv4 | SHOULD be generated (RFC 8926 section 3.3) | Off by default over IPv4, on over IPv6 (`drivers/net/geneve.c`) | Corrupted headers can go unnoticed. Use `udpcsum` if inner checks are not enough. |
| ECN at the WireGuard and IPsec egress | Not-ECT inside with CE outside MUST be dropped (RFC 6040 section 4.2) | Delivered unmarked. WireGuard ignores the result of the check (`drivers/net/wireguard/receive.c`); IPsec only sets CE when the inner packet supports ECN (`net/xfrm/xfrm_input.c`), which is the older rule of RFC 4301 | A congestion signal is lost for flows without ECN. VXLAN, Geneve, IP-in-IP and GRE do drop. |
| ECT(1) at the IPsec egress | Outer ECT(1) with inner ECT(0) becomes ECT(1) (RFC 6040 section 4.2) | IPsec keeps the inner value (`net/xfrm/xfrm_input.c`) | Matters only for schemes that change ECT(0) to ECT(1) on the path |
| Outer TTL of IP-in-IP and GRE | A value suited to reaching the tunnel exit (RFC 2003 section 3.1) | With no `ttl` set, copies the inner TTL (`ip_tunnel_xmit()` in `net/ipv4/ip_tunnel.c`) | Low-TTL packets can die inside the tunnel, and traceroute shows gaps. Set `ttl 64`. |
| GRE reserved bits 1 to 5 | Discard if any is set, unless RFC 1701 is implemented (RFC 2784 section 2.3). RFC 2890 later assigned bits 2 and 3 to Key and Sequence Number | `gre_parse_header()` in `net/ipv4/gre_demux.c` rejects only the Routing bit and a non-zero version. Bits 4 and 5 do not cause a discard there | Do not expect Linux to reject a GRE packet for setting those bits. See [[50 - Protocol Design - Principles]] for why reserved-bit handling matters |
| SRv6 flow label | The source MUST compute it from the inner packet for traffic crossing the domain (RFC 8754 section 5.5) | By default copied from inner IPv6, and zero for inner IPv4 or Ethernet (`Documentation/networking/seg6-sysctl.rst`) | IPv4 over SRv6 may use a single path. Set the sysctl below to 1. |

```properties
net.ipv6.seg6_flowlabel = 1
```

> [!warning] Ports and checksums can break connectivity
> The port, reserved-bit, fragmentation and IPv6 checksum rows above can each make a correctly configured tunnel between two vendors pass no traffic, or only small packets. Check these four first.

## Checklist

- [ ] The overhead is computed for this exact stack, including inner Ethernet, options, padding and nesting.
- [ ] The inner MTU is set explicitly and tested with full-size packets in both directions.
- [ ] The underlay MTU is raised where you control it, and ICMP "too big" messages pass where you do not.
- [ ] Destination port, checksum mode and DF behaviour are written in the configuration, not left to defaults.
- [ ] Flows between two endpoints spread over the underlay's equal paths, and you have measured it.
- [ ] ECN handling at the egress is known. If it is not, the ingress clears the outer ECN field.
- [ ] A DSCP model (uniform or pipe) has been chosen on purpose.
- [ ] The underlay edge drops tunnel ports, tunnel protocol numbers and SRv6 SIDs that arrive from outside.
- [ ] Unauthenticated tunnels never cross a network you do not trust without IPsec or an equivalent.
- [ ] Policy is applied to the inner packet after decapsulation.
- [ ] The route to the remote endpoint cannot resolve through the tunnel.
- [ ] Segmentation and checksum offload for this encapsulation have been confirmed on the actual network card.

## Try it yourself

1. **Find the edge.** Between two network namespaces joined by a virtual Ethernet pair, build a VXLAN tunnel. Goal: predict the largest inner packet by arithmetic, then confirm it to the byte. Observe what happens one byte above it with the DF setting unset and then set.
2. **Compare overhead.** Carry the same traffic through IP-in-IP, GRE and WireGuard between namespaces. Goal: account for every added byte in a capture and match it to the table in this file.
3. **Watch entropy.** Send many parallel flows through a GRE tunnel and through a VXLAN tunnel. Goal: list the distinct outer 5-tuples in each case, and explain what a router hashing on ports would do.
4. **Cause a loop.** In a disposable namespace, make the route to a tunnel's remote endpoint point into the tunnel. Goal: find the evidence the kernel leaves, in counters and in its log.

## Sources

RFCs, checked for status in the RFC index of December 2026:

- IP and GRE tunnels: RFC 2003 "IP Encapsulation within IP" (updated by RFC 3168 and RFC 6864); RFC 2473 "Generic Packet Tunneling in IPv6 Specification"; RFC 4213 "Basic Transition Mechanisms for IPv6 Hosts and Routers"; RFC 2784 "Generic Routing Encapsulation (GRE)"; RFC 2890 "Key and Sequence Number Extensions to GRE"; RFC 7676 "IPv6 Support for Generic Routing Encapsulation (GRE)"; RFC 8086 "GRE-in-UDP Encapsulation". RFC 1701 is cited as history only.
- Overlays: RFC 7348 "Virtual eXtensible Local Area Network (VXLAN)"; RFC 8926 "Geneve: Generic Network Virtualization Encapsulation"; RFC 9638 "Network Virtualization over Layer 3 (NVO3) Encapsulation Considerations"; RFC 8365 "A Network Virtualization Overlay Solution Using Ethernet VPN (EVPN)".
- MPLS and segment routing: RFC 3032 "MPLS Label Stack Encoding"; RFC 3443 "Time To Live (TTL) Processing in Multi-Protocol Label Switching (MPLS) Networks"; RFC 5129 "Explicit Congestion Marking in MPLS"; RFC 5462 (the EXP field renamed to Traffic Class); RFC 6790 "The Use of Entropy Labels in MPLS Forwarding"; RFC 7510 "Encapsulating MPLS in UDP"; RFC 8402 "Segment Routing Architecture"; RFC 8660 "Segment Routing with the MPLS Data Plane"; RFC 8754 "IPv6 Segment Routing Header (SRH)"; RFC 8986 "Segment Routing over IPv6 (SRv6) Network Programming"; RFC 9602 (the SID prefix); RFC 9800 "Compressed SRv6 Segment List Encoding"; RFC 10094 (clarification of SID list entries, updates RFC 8754).
- IPsec: RFC 4301 "Security Architecture for the Internet Protocol"; RFC 4302 "IP Authentication Header"; RFC 4303 "IP Encapsulating Security Payload (ESP)"; RFC 4106 (AES-GCM in ESP); RFC 8750 (implicit IV); RFC 3948 "UDP Encapsulation of IPsec ESP Packets"; RFC 7296 "Internet Key Exchange Protocol Version 2 (IKEv2)"; RFC 8221 and RFC 8247 (algorithm requirements); RFC 9329 "TCP Encapsulation of Internet Key Exchange Protocol (IKE) and IPsec Packets"; RFC 9347 (aggregation and fragmentation mode for ESP); RFC 9370 "Multiple Key Exchanges in the Internet Key Exchange Protocol Version 2 (IKEv2)"; RFC 9611 (per-resource Child SAs).
- Header interaction and guidance: RFC 6040 "Tunnelling of Explicit Congestion Notification"; RFC 9601 "Propagating Explicit Congestion Notification across IP Tunnel Headers Separated by a Shim"; RFC 2983 "Differentiated Services and Tunnels"; RFC 6438 "Using the IPv6 Flow Label for Equal Cost Multipath Routing and Link Aggregation in Tunnels"; RFC 6935 and RFC 6936 (zero UDP checksums in IPv6); RFC 8085 "UDP Usage Guidelines"; RFC 4459 "MTU and Fragmentation Issues with In-the-Network Tunneling"; RFC 6169 "Security Concerns with IP Tunneling".

Internet-Drafts, which are not standards: draft-ietf-nvo3-rfc7348bis-12 (22 October 2026, in the RFC Editor queue); draft-ietf-intarea-tunnels-16 (11 December 2026, active); draft-ietf-intarea-gue-09 (26 October 2019, expired). Status read from the IETF Datatracker, 2026-12-24.

Registries read 2026-12-24: IANA Protocol Numbers; IANA Service Name and Transport Protocol Port Number Registry; IANA Network Virtualization Overlay (NVO3) parameters.

WireGuard: "Protocol & Cryptography" on wireguard.com, read 2026-12-24; Jason A. Donenfeld, "WireGuard: Next Generation Kernel Network Tunnel", draft revision dated 1 June 2020 (an earlier version appeared at NDSS 2017).

Linux v7.4: `Documentation/networking/` (`vxlan.rst`, `bareudp.rst`, `segmentation-offloads.rst`, `checksum-offloads.rst`, `mpls-sysctl.rst`, `seg6-sysctl.rst`, `ip-sysctl.rst`, `xfrm/xfrm_proc.rst`); `drivers/net/vxlan/vxlan_core.c`; `drivers/net/geneve.c`; `drivers/net/wireguard/`; `net/ipv4/ip_tunnel.c`; `net/ipv4/ip_tunnel_core.c`; `net/ipv4/ip_output.c`; `net/ipv4/esp4.c`; `net/ipv6/ip6_tunnel.c`; `net/ipv6/udp.c`; `net/xfrm/xfrm_input.c`; `net/xfrm/xfrm_state.c`; `include/net/inet_ecn.h`; `include/net/udp.h`. iproute2 v7.4.0: `ip-link(8)`, `ip/iplink_vxlan.c`, `ip/link_ip6tnl.c`, `ip/link_iptnl.c`.

## Self-check questions

1. A tunnel carries Ethernet frames over IPv6 with an 8-byte UDP header and an 8-byte tunnel header. The underlay path MTU is 9000. What is the largest inner IP packet?
2. Why does the tunnel MTU calculation include the inner Ethernet header but not the outer one?
3. Forty TCP connections run between two servers through a GRE tunnel over IPv4. The fabric has four equal paths. How many are used by a router that hashes the outer addresses and ports, and what would VXLAN change?
4. The outer header arrives marked CE and the inner header is Not-ECT. What must the egress do, and why?
5. A Linux host and a hardware VTEP share a VNI and can reach each other, yet no overlay traffic passes. Name two default settings to check first.
6. Why does WireGuard keep its UDP source port fixed when VXLAN varies it deliberately?
7. A router inside the tunnel drops a packet as too big. Who receives the ICMP message, and what has to happen before the original sender learns about it?
8. What does Geneve's critical bit let a receiver do that VXLAN's reserved bits do not?

> [!success]- Answers
> 1. 9000 - (40 + 8 + 8 + 14) = 8930 bytes.
> 2. An MTU is the size of the payload a link carries, so the outer Ethernet header is already excluded. The inner Ethernet header is part of what the outer IP packet carries, so it uses up space.
> 3. One. The outer addresses are the same for all forty and GRE has no ports. VXLAN puts a hash of the inner flow in the UDP source port, so the flows spread over the paths (unevenly, since it is a hash).
> 4. Drop the packet (RFC 6040 section 4.2). The inner transport does not understand ECN, so loss is the only congestion signal it can react to.
> 5. The UDP destination port (Linux defaults to 8472, the standard is 4789), and over IPv6 the UDP checksum mode (Linux rejects zero checksums by default). A mismatch in reserved bits is a third candidate.
> 6. WireGuard must cross NATs and stateful firewalls, which track one port pair per conversation. VXLAN runs in a data centre without them and needs the port for load balancing.
> 7. The encapsulator, because its address is the outer source. It must record the smaller tunnel MTU and then, when a later inner packet is too large, send its own ICMP message to the original sender.
> 8. It tells a receiver that does not recognise an option whether the packet can still be processed safely or must be dropped. Reserved bits carry no such instruction, so a receiver can only ignore them, as the RFC says, or reject them, as Linux does.

**Next:** [[17 - Carrier and WAN Networks]]
