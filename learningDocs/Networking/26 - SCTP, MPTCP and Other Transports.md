#networking #l4

# SCTP, MPTCP and Other Transports

> [!abstract] What you will learn
> - Which problems in TCP and UDP led to SCTP, Multipath TCP and DCCP, and what each one changed.
> - How SCTP packets are built from chunks, how its cookie handshake avoids server state, and how streams and multi-homing work.
> - How Multipath TCP hides several TCP connections under one socket, and which design choices exist only to survive middleboxes.
> - What DCCP offered, and why a good design with no deployment path ended up removed from Linux.
> - Why RTP was specified as a pattern on top of UDP, and what that buys and costs.
> - How to decode SCTP and Multipath TCP bytes by hand and check the length, window and timer sums.
> - What this history says about where a new transport should sit if it must cross address translators and firewalls.

## Summary

TCP gives one ordered stream of bytes over one pair of addresses. UDP gives single messages and nothing else (see [[22 - UDP and Datagram Transport]]). Many applications want something in between: message boundaries, several independent streams, more than one network path, or congestion control without retransmission. This file covers the transports that tried to provide those things before QUIC.

| Transport | Current specification | Carried in | Main idea | Where it ended up |
|---|---|---|---|---|
| SCTP | RFC 9260 | IP protocol 132, or UDP, or DTLS | Messages, streams, several addresses per endpoint | Telecom signalling, and WebRTC data channels inside DTLS over UDP |
| Multipath TCP | RFC 8684 | TCP options | Several TCP connections behave as one | Linux since 5.6, Apple devices |
| DCCP | RFC 4340 | IP protocol 33, or UDP | Unreliable packets with congestion control | Removed from Linux after 6.15 |
| RTP | RFC 3550 | UDP, usually | Timing and source information for media | The standard media format of WebRTC and telephony |

The pattern in the last two columns is the lesson. Protocols that needed the network to learn a new IP protocol number stayed inside networks run by one operator. Protocols that looked like TCP or UDP reached the public internet. SCTP shows both outcomes: natively it is mostly confined, and wrapped in UDP it is part of the WebRTC standard for browsers.

Technical merit did not decide this. SCTP had multiplexed streams, message framing and a flood-resistant handshake in October 2000 (RFC 2960). QUIC later delivered several of the same ideas to the public internet by running over UDP and encrypting its headers. [[27 - QUIC]] covers that design, and [[15 - NAT, Firewalls and Middleboxes]] explains the devices that made it necessary.

## What TCP leaves unsolved

RFC 9260, section 1.1, lists the limits of TCP that motivated SCTP. They are still the standard list of reasons to want another transport:

- **Strict ordering.** TCP delivers every byte in order. If one segment is lost, everything behind it waits, even data that has nothing to do with the lost part. This is head-of-line blocking (see [[24 - TCP Reliability and Flow Control]]).
- **No message boundaries.** TCP carries bytes, so each application must add its own framing to mark where a message ends.
- **One address pair.** A TCP connection is tied to its four-tuple (two addresses and two ports). If an interface fails, the connection fails, even when the host has another working interface. A host with several usable addresses is called multi-homed.
- **Handshake flooding.** In plain TCP a server stores state when a SYN arrives, before it knows that the sender's address is real. SYN cookies came later as a workaround (see [[23 - TCP Connections and State]]).

There is a fifth gap, which RFC 4336 describes. Applications such as calls and games prefer fresh data to complete data, so they use UDP. UDP has no congestion control, and few applications implement it well.

SCTP answers the first four. Multipath TCP answers only the third and keeps everything else about TCP. DCCP answers only the fifth.

## SCTP

The Stream Control Transmission Protocol (SCTP) is a reliable, message-based transport that can use several streams and several addresses. It was designed to carry telephone network signalling over IP. That job needs small independent messages, fast recovery and survival of a failed link. RFC 9260 (June 2022) is the current specification. It replaced RFC 4960, which had replaced RFC 2960.

SCTP calls its connection an **association**, because it joins two sets of addresses and not just two addresses. Each side has one port number and one or more IP addresses.

### Packet format: a common header and chunks

An SCTP packet is a 12-byte common header followed by one or more chunks. A chunk is a typed, length-prefixed block that carries either control information or user data.

| Common header field | Bits | Meaning |
|---|---|---|
| Source Port Number | 16 | The sender's port |
| Destination Port Number | 16 | The receiver's port |
| Verification Tag | 32 | A random value chosen by the receiver of this packet during setup. A mismatch means the packet is dropped |
| Checksum | 32 | CRC32c over the whole SCTP packet, calculated with this field set to zero |

Every chunk starts with the same 4 bytes: Chunk Type (8 bits), Chunk Flags (8 bits) and Chunk Length (16 bits). The length includes these 4 bytes and excludes the final padding. Chunks are padded with zero bytes to a multiple of 4.

| Type | Chunk | Purpose |
|---|---|---|
| 0 | DATA | User data |
| 1, 2 | INIT, INIT ACK | First two steps of setup |
| 3 | SACK | Acknowledgement with gap reports |
| 4, 5 | HEARTBEAT, HEARTBEAT ACK | Test a path |
| 6 | ABORT | Close at once |
| 7, 8, 14 | SHUTDOWN, SHUTDOWN ACK, SHUTDOWN COMPLETE | Graceful close |
| 9 | ERROR | Report a problem |
| 10, 11 | COOKIE ECHO, COOKIE ACK | Last two steps of setup |

Three choices here are worth noticing:

- **The verification tag replaces the pseudo-header.** TCP and UDP include the IP addresses in their checksums to catch misdelivered packets. SCTP's checksum does not (RFC 9653, section 3). The random tag catches packets from old or unknown associations, and it makes blind injection hard for an attacker who cannot see the traffic (RFC 9260, section 1.5.6). It suits a protocol whose addresses may change.
- **The checksum is stronger.** CRC32c detects many errors that the 16-bit Internet checksum misses (see [[02 - Bits, Signals and the Physical Link]]). It costs more to compute, so RFC 9653 lets endpoints agree to send zero instead when a lower layer such as DTLS already protects the packet.
- **Unknown chunks carry their own handling rule.** The top two bits of the chunk type say what to do if the receiver does not know the type.

| Top two bits | What a receiver does with an unknown chunk type |
|---|---|
| 00 | Stop processing the packet |
| 01 | Stop processing the packet and report the chunk |
| 10 | Skip the chunk and continue |
| 11 | Skip the chunk, continue, and report it |

Parameters inside chunks use the same scheme (RFC 9260, sections 3.2 and 3.2.1). The designer of an extension decides how old implementations behave simply by choosing the number. For example, the parameter for the zero-checksum extension is 0x8001. Its top bits are `10`, so old receivers skip it silently.

### Setup: four messages and no server state

```mermaid
sequenceDiagram
    participant A as Host A (client)
    participant Z as Host Z (server)
    A->>Z: INIT (tag A, streams, addresses, initial TSN)
    Note over Z: Builds a signed cookie, stores nothing
    Z->>A: INIT ACK (tag Z, State Cookie)
    A->>Z: COOKIE ECHO (cookie), may carry DATA
    Note over Z: Checks the cookie, then creates the association
    Z->>A: COOKIE ACK, may carry DATA and SACK
```

The server puts everything it needs into the **State Cookie**, signs it with a message authentication code (MAC, a keyed check value that only the server can produce), sends it, and forgets it. RFC 9260, section 5.1, says the server MUST NOT allocate resources or keep state at this point. The association is created only when the cookie returns, which proves that the client can receive packets at its claimed address.

Four messages sound slower than TCP's three, but the client may put data in the same packet as COOKIE ECHO. The first user data therefore leaves after one round trip, as in ordinary TCP.

Compare this with TCP SYN cookies. TCP had to squeeze the server's state into a 32-bit sequence number, so connection options are easily lost. SCTP gave the cookie its own variable-length field, so nothing is lost. The cost is a larger INIT ACK. RFC 9260 asks implementations to keep it small, because a reply larger than the request can be abused for amplification (section 12.4).

A cookie has a limited life. The recommended Valid.Cookie.Life is 60 seconds.

### Streams: reliability separated from ordering

SCTP uses two kinds of sequence number, and this separation is its most influential idea:

- The **Transmission Sequence Number** (TSN, 32 bits) counts DATA chunks across the whole association. Acknowledgement, loss detection and congestion control use it.
- The **Stream Sequence Number** (SSN, 16 bits) counts messages inside one stream. Only delivery order uses it.

| DATA chunk field | Bits | Meaning |
|---|---|---|
| Type | 8 | 0 |
| Res | 4 | Reserved, sent as 0 |
| I | 1 | Asks the receiver to acknowledge without delay |
| U | 1 | Unordered message, so ignore the Stream Sequence Number |
| B, E | 1 each | First and last fragment of a message. Both are set for an unfragmented message |
| Length | 16 | 16 + user data length, without padding |
| TSN | 32 | Transmission Sequence Number |
| Stream Identifier | 16 | Which stream the message belongs to |
| Stream Sequence Number | 16 | Order inside that stream |
| Payload Protocol Identifier | 32 | A label for the application. SCTP does not interpret it |
| User Data | variable | The message or a fragment of it |

If a chunk on stream 1 is lost, the receiver still delivers messages on stream 2. A TCP receiver would hold everything.

Streams are one-way, and their number is agreed during setup. Each side states how many outbound streams it wants and how many inbound streams it accepts, and the smaller value wins (RFC 9260, section 5.1.1). The stream reconfiguration extension (RFC 6525) allows streams to be reset and added later.

Two limits remain:

1. **All streams share one congestion window and one receive window** (sections 7 and 7.2). A stream that the application does not read can use up the shared buffer and stop the others. QUIC added flow control per stream to fix this.
2. **A large message can block the sender.** All fragments of a message must have consecutive TSNs, so once a large message starts, nothing can be placed between its fragments. RFC 8260 explains that one number was doing three jobs, and adds the I-DATA chunk with a separate Fragment Sequence Number and Message Identifier. Large messages on different streams can then be interleaved.

The partial reliability extension (RFC 3758) lets a sender give up on old messages. It sends a FORWARD TSN chunk that tells the receiver to stop waiting for them.

### Acknowledgement and congestion control

The SACK chunk is always available and is not an option. It has a cumulative TSN, a receive window in bytes, a list of gap blocks and a list of duplicates. Its size is limited only by the packet, whereas TCP can fit at most a few SACK blocks into its option space.

Congestion control follows TCP's algorithms (RFC 9260, section 7), with one set of variables for each destination address, because each address may lead to a different path. Loss is detected after three reports that a TSN is missing, or by a timer. The recommended timer values are RTO.Initial 1 second, RTO.Min 1 second and RTO.Max 60 seconds (section 16). [[25 - Congestion Control]] covers the algorithms.

### Multi-homing: redundancy, not extra speed

Each side can list its IP addresses in INIT or INIT ACK. One destination address becomes the **primary path** and carries the data. The others are backups. RFC 9260 does not use several paths at once for new data, so multi-homing gives survival and not more bandwidth.

- Idle addresses are tested with HEARTBEAT chunks. The recommended HB.interval is 30 seconds, added to the retransmission timeout with some random jitter.
- Every timeout on an address raises its error counter. When the counter exceeds Path.Max.Retrans (5), the address is marked inactive and data moves to another one.
- A second counter covers the whole association. When it exceeds Association.Max.Retrans (10), the association closes.
- An address that the peer merely claimed is UNCONFIRMED. Before it may carry data, it must answer a HEARTBEAT that contains a 64-bit random nonce (section 5.4). Otherwise a host could direct a data stream at a victim's address. QUIC's path validation has the same purpose.

With the default values, failover is slow. The worked example below shows about 63 seconds. RFC 7829 therefore adds a **Potentially Failed** state: by default, new data leaves the path after the first timeout, while the old path keeps being tested.

The address list is fixed at setup unless both sides support dynamic address reconfiguration (RFC 5061), which adds and removes addresses in a running association. Those changes must be authenticated with the AUTH chunk (RFC 4895), since an unprotected "add this address" message would allow hijacking.

### Closing

SHUTDOWN, SHUTDOWN ACK and SHUTDOWN COMPLETE close an association gracefully. SCTP has no half-closed state. When one side shuts down, both sides stop accepting new data from their applications (section 9). Port TCP programs with care if they depend on closing one direction and continuing to read the other.

### Why native SCTP stayed inside private networks

RFC 6182, section 2.4, gives the reasons plainly while explaining the design of Multipath TCP. Middleboxes, "especially NATs", do not know SCTP and end up blocking it. Applications also have to choose SCTP actively, and because of the deployment problems very few do.

The details matter to a designer:

- **Port translation needs protocol knowledge.** A network address and port translator (NAPT) shares one public address among many hosts by rewriting ports. For SCTP it must know where the ports are, and changing them means the CRC32c must be corrected too. Linux recomputes it over the whole packet (`net/netfilter/nf_nat_proto.c`).
- **Addresses inside the payload break.** A multi-homed host lists its addresses in INIT. A translator that rewrites only the IP header leaves private addresses in the chunk.
- **Several paths may cross several translators.** Each would need consistent port mappings for the same association.

An IETF draft tried to define NAT support for SCTP. Its last version, draft-ietf-tsvwg-natsupp-23, is dated 25 October 2021. The IETF tracker shows it as expired and as a dead working group document (read 2026-12-24). It never became a standard.

Cloud networks show the same limit today. An AWS NAT gateway supports TCP, UDP and ICMP. Network Load Balancer listeners support TCP, TLS, UDP, TCP_UDP, QUIC and TCP_QUIC. SCTP is in neither list (AWS documentation, read 2026-12-24). Kubernetes has supported SCTP in Services as a stable feature since v1.20, if the network plugin supports it, but its documentation says that most cloud providers do not offer it for `type: LoadBalancer` (read 2026-12-24).

SCTP is used where one operator controls the path. The IANA registry of payload protocol identifiers shows this: it lists M3UA (telephone signalling), Diameter, S1AP (4G) and NGAP (5G) among many others.

### The version that reached browsers

Two encapsulations put SCTP inside UDP:

| Approach | Specification | Layers | Main use |
|---|---|---|---|
| UDP encapsulation | RFC 6951 | IP, UDP (port 9899), SCTP | Crossing old NATs, and user-space implementations |
| DTLS encapsulation | RFC 8261 | IP, UDP, DTLS, SCTP | WebRTC data channels (RFC 8831) |

DTLS is Transport Layer Security adapted to datagrams (see [[31 - TLS 1.3, Certificates and DTLS]]). In WebRTC, the framework for real-time communication in browsers, SCTP supplies streams, fragmentation, congestion control and optional reliability. DTLS supplies encryption, and ICE (a procedure that finds a working path between two peers) handles NAT traversal. SCTP multi-homing is not used there. RFC 8831, section 5, says that SCTP behaves as if it ran on a single-homed host.

The original reason for SCTP, several addresses, was the part that did not fit the internet. Its streams and message model did fit, once somebody else's header was on the outside.

## Multipath TCP

Multipath TCP (MPTCP) spreads one TCP connection over several paths. RFC 8684 (March 2020) defines version 1, which does not interoperate with the experimental version 0 from RFC 6824.

Its goals were set by the experience with SCTP. RFC 8684, section 1.1, sets three compatibility rules:

1. **Network:** it must work through most existing middleboxes, so it must look like TCP on the wire. It must also assume that segments may be split, merged or stripped of options.
2. **Application:** existing programs that use the TCP socket interface must work without changes.
3. **Fallback:** if anything prevents it from working, the connection continues as ordinary TCP without help from the user.

### Subflows

An MPTCP connection is a set of **subflows**. Each subflow is a real TCP connection with its own handshake, sequence numbers and congestion window. The application sees one socket.

```mermaid
flowchart LR
    APP["Application: one socket"] --> M["MPTCP: data sequence numbers, scheduler"]
    M --> S1["Subflow 1: TCP over Wi-Fi"]
    M --> S2["Subflow 2: TCP over cellular"]
    S1 --> N1["NAT 1"] --> SRV["Server: one socket"]
    S2 --> N2["Carrier NAT"] --> SRV
```

All signalling uses one TCP option, kind 30, with a 4-bit subtype:

| Subtype | Name | Purpose |
|---|---|---|
| 0x0 | MP_CAPABLE | Start a multipath connection and exchange keys |
| 0x1 | MP_JOIN | Add a subflow to an existing connection |
| 0x2 | DSS | Map data to the connection, and acknowledge it |
| 0x3 | ADD_ADDR | Announce another address |
| 0x4 | REMOVE_ADDR | Withdraw an address |
| 0x5 | MP_PRIO | Change a subflow between normal and backup |
| 0x6 | MP_FAIL | Report a checksum failure and fall back |
| 0x7 | MP_FASTCLOSE | Reset the whole connection |
| 0x8 | MP_TCPRST | Give the reason for resetting one subflow |

### Starting a connection and adding a path

```mermaid
sequenceDiagram
    participant A1 as Client, address A1
    participant A2 as Client, address A2
    participant B as Server B
    A1->>B: SYN + MP_CAPABLE
    B->>A1: SYN/ACK + MP_CAPABLE (Key-B)
    A1->>B: ACK + MP_CAPABLE (Key-A, Key-B)
    A1->>B: Data + DSS
    B->>A1: ACK + DSS (Data ACK)
    A2->>B: SYN + MP_JOIN (Token-B, nonce R-A)
    B->>A2: SYN/ACK + MP_JOIN (HMAC-B, nonce R-B)
    A2->>B: ACK + MP_JOIN (HMAC-A)
    B->>A2: ACK
```

The two 64-bit keys do several jobs. The most significant 32 bits of the SHA-256 hash of a key form the **token** that names the connection in MP_JOIN. The least significant 64 bits form the **initial data sequence number**. The keys also authenticate new subflows through an HMAC, a keyed hash that proves knowledge of the keys without sending them again.

A new subflow is recognised by its token, not by its addresses or ports. That is what allows a second path to arrive from an address that the server has never seen, after a NAT has rewritten it.

> [!warning] The keys travel in clear text
> An attacker who sees the first handshake learns both keys. RFC 8684, section 5, describes the goal as "no worse" than regular TCP and calls the result a "medium" security solution. MPTCP does not encrypt or authenticate your data. Use TLS above it. See also "Where standards and implementations differ" for the checksum default in Linux.

### Two levels of sequence numbers

The obvious design would spread one TCP sequence space over several paths. Each path would then show gaps, and devices that expect continuous sequence numbers could drop the traffic. So MPTCP uses two levels:

- Each subflow has ordinary TCP sequence numbers with no gaps.
- The **data sequence number** (DSN, 64 bits) orders bytes across the whole connection.

The Data Sequence Signal (DSS) option connects them: "bytes starting at subflow position S, for length L, belong at data position D". It can also carry a Data ACK for the connection level.

| DSS part | Bytes | Meaning |
|---|---|---|
| Kind, Length, Subtype, flags | 4 | Flags say which parts follow and how long they are |
| Data ACK | 0, 4 or 8 | Next data sequence number expected |
| Data Sequence Number | 0, 4 or 8 | Position of this data in the connection |
| Subflow Sequence Number | 4 | Position in the subflow, relative to its SYN |
| Data-Level Length | 2 | Bytes covered by the mapping |
| Checksum | 0 or 2 | Detects changes to the payload, if negotiated |

The last three rows are present only when a mapping is sent.

### How each choice answers a middlebox

RFC 8684, section 6, lists middlebox behaviour next to the feature that survives it:

| What a middlebox does | What MPTCP does about it |
|---|---|
| Strips the option from the SYN or SYN/ACK | Falls back to ordinary TCP |
| Drops SYN packets that carry the option | Retries later without the option, by local policy |
| Rewrites addresses and ports (NAT) | Names addresses with an Address ID and finds the connection with a token |
| Blocks incoming connections | ADD_ADDR invites the peer to connect outwards |
| Rewrites initial sequence numbers | Subflow positions in mappings are relative |
| Splits or merges segments | A mapping covers a byte range, not a packet |
| Rejects gaps in sequence numbers | Each subflow is continuous, and lost data is always resent on its original subflow too |
| Changes the payload | The checksum fails. The subflow closes, or a single-path connection falls back to TCP |
| Shrinks the receive window | Uses the largest recent window for the connection and also obeys the window of each subflow |

RFC 8041, section 3.1, reports the experience with version 0. On one public server, 125 of about 184,000 MPTCP connections fell back to TCP. That sample contains only clients that chose to use MPTCP with one server, so do not read it as a general success rate.

### Scheduling and head-of-line blocking

The **packet scheduler** decides which subflow carries the next data. The specification leaves this to the implementation. A poor choice hurts, because the application still receives one ordered byte stream. If a byte range goes to a slow path, data that arrives early on the fast path must wait for it. RFC 8041, section 2.2, reports cases with small receive windows where two paths performed worse than the best single path.

Linux v7.4 has one built-in scheduler, named `default`. For each active subflow it estimates how long the queued data will take to drain (queued bytes divided by the pacing rate) and picks the lowest. It uses backup subflows only if no other subflow is active (`mptcp_subflow_get_send` in `net/mptcp/protocol.c`).

The receive buffer must also grow. RFC 8684, section 3.3.4, gives a tight upper bound: the largest round-trip time of any path multiplied by the total bandwidth of all paths.

### Coupled congestion control

If each subflow ran independent congestion control, a connection with two subflows through one bottleneck would take about two shares. RFC 6356 (Experimental) defines **Linked Increases**, which couples the growth of the windows. Its goals are to do at least as well as the best single path, to take no more from any shared link than one TCP connection would, and to move traffic away from congested paths.

Only the increase is coupled. For each acknowledgement on subflow i, the window grows by the smaller of `alpha * bytes_acked * MSS_i / cwnd_total` and the normal TCP increase `bytes_acked * MSS_i / cwnd_i`. On loss, each subflow reacts as normal TCP does.

Upstream Linux does not contain this algorithm, as the table in the Debugging section records.

### Uses and limits

- **Handover.** A phone moves from Wi-Fi to cellular and keeps its connections. Apple documents that Siri sets up an MPTCP connection over Wi-Fi with a cellular fallback (support page published 18 August 2023).
- **Aggregation.** Two access links carry one transfer. Network operators also use converters that speak MPTCP on the access side and plain TCP to the server. RFC 8803 defines such a converter.
- **Short connections gain little.** Most of the data is gone before a second subflow is ready.
- **Layer 4 load balancers are a problem.** A second subflow has a different five-tuple, so a balancer may send it to another server that does not know the token (RFC 8041, section 3.12). Version 1 has a flag, "C", with which a server says that further subflows must not go to the same address and port. The server can then announce its own address with ADD_ADDR. See [[41 - Load Balancing and Proxies]].

QUIC took the same idea further with less compromise. RFC 10069 (November 2026) adds several simultaneous paths to QUIC, with a separate packet number space for each path. It needs no disguise, because QUIC encrypts its transport information.

## DCCP

The Datagram Congestion Control Protocol (DCCP, RFC 4340, March 2006) is a connection of unreliable packets with congestion control. RFC 4340 suggests thinking of it as "TCP minus bytestream semantics and reliability", or as UDP plus congestion control, handshakes and acknowledgements.

Its design contains good ideas:

- **Sequence numbers count packets, not bytes**, and every packet gets a new number, including acknowledgements. This allows loss of acknowledgements to be detected. QUIC also numbers packets instead of bytes.
- **Congestion control is negotiated.** A one-byte identifier (CCID) selects the algorithm. CCID 2 behaves like TCP. CCID 3 changes its rate more smoothly, which suits media.
- **Packet types are explicit.** There are ten types in a 4-bit field, so impossible flag combinations cannot be sent.
- **Service Codes** name the application separately from the port.
- **Partial checksums** let an application accept damaged payload, as UDP-Lite does.

The generic header is 16 bytes with 48-bit sequence numbers, or 12 bytes with 24-bit ones.

DCCP failed on deployment. It used a new IP protocol number, 33, so NATs had to be taught about it. RFC 5597 told them how, but RFC 6773 (2012) noted a large installed base of devices that did not support it, and added UDP encapsulation. By then, applications that needed congestion control over UDP had to build it themselves anyway, and those that did not want congestion control had no reason to move.

The end is visible in the Linux source. `net/Kconfig` includes DCCP in v6.15 and no longer does in v6.16. In v7.4 there is no DCCP socket code. Only the protocol number and a few references in netfilter and packet-classification code remain. The IETF still publishes in this area: RFC 9897 (January 2026) defines multipath DCCP, with 5G traffic steering between access networks as a target. That is again a network under one operator's control.

## RTP: a transport pattern on top of UDP

The Real-time Transport Protocol (RTP, RFC 3550) carries audio and video. Despite its name it does not work like the other transports here. It is a small header that applications put inside UDP, plus a companion protocol, RTCP (RTP Control Protocol), for reports.

| RTP field | Bits | Meaning |
|---|---|---|
| Version | 2 | 2 |
| Padding, Extension | 1 each | Extra bytes at the end, or an extension header |
| CSRC count | 4 | Number of contributing sources listed |
| Marker | 1 | Defined by the profile, for example the end of a frame |
| Payload type | 7 | Media format |
| Sequence number | 16 | Increases by one for each packet |
| Timestamp | 32 | Sampling time of the first byte, in media clock units |
| SSRC | 32 | Random identifier of the source |

Two ideas are worth copying:

- **Sequence and time are separate.** The sequence number reveals loss. The timestamp says when to play. With silence suppression, time jumps while the sequence number increases by one, so the receiver can tell silence from loss.
- **The framework is separate from the profile.** RFC 3550 leaves out what differs between applications, and profiles such as RFC 3551 fill it in.

RTP does not provide congestion control. RFC 3550, section 10, leaves it to each profile. Later work had to add safety: RFC 8083 defines circuit breakers, rules that tell a sender to stop when congestion is severe, and WebRTC endpoints must implement them (RFC 8834, section 7.1). RFC 8834 also says that this does not replace congestion control.

In WebRTC, RTP, DTLS and STUN share one UDP port. The receiver separates them by the value of the first byte, and RFC 9443 updated the ranges to make room for QUIC. A protocol that may share a port should therefore choose its first byte with care. [[37 - RPC, Messaging and Real-Time Protocols]] covers the application side.

## What decides deployment

| Requirement | SCTP (native) | SCTP over DTLS and UDP | MPTCP | DCCP (native) | RTP over UDP | QUIC |
|---|---|---|---|---|---|---|
| Works through ordinary NATs | No | Yes | Yes | No | Yes, with traversal help | Yes |
| Can ship inside an application | Rarely | Yes | No, needs the kernel | No | Yes | Yes |
| Works without application changes | No | No | Mostly | No | No | No |
| Falls back when blocked | No | Application decides | Automatic | No | Application decides | Application decides |
| Headers hidden from middleboxes | No | Yes | No | No | No | Mostly |

This table is a summary of the sections above, not a measurement. The first two rows separate the protocols that reached the public internet from the others. MPTCP is the exception to the second row, and it paid for that by accepting all of TCP's limits.

RFC 8085, section 3, states the general problem: protocols that use a new IP protocol number face middleboxes that support only TCP and UDP.

## Worked examples

> [!info] Illustrative
> The packets below were built offline with Python and checked with scapy 2.8.0. The CRC32c code also reproduces the packet with a correct checksum of zero in RFC 9653, section 3. Nothing was sent on a network. Addresses are documentation addresses, and keys and tags are chosen for readability.

### Decoding an SCTP INIT

A client with addresses 192.0.2.10 and 198.51.100.10 starts an association from port 40000 to port 5000. These are the 48 bytes after the IP header:

```text
0000  9c 40 13 88 00 00 00 00 5d 0b 48 c2 01 00 00 24
0010  1a 2b 3c 4d 00 01 00 00 00 04 00 04 00 00 03 e8
0020  00 05 00 08 c0 00 02 0a 00 05 00 08 c6 33 64 0a
```

| Bytes | Field | Value |
|---|---|---|
| `9c 40` | Source port | 40000 |
| `13 88` | Destination port | 5000 |
| `00 00 00 00` | Verification Tag | 0, required for INIT |
| `5d 0b 48 c2` | CRC32c | Covers all 48 bytes with this field zero |
| `01 00 00 24` | Type, flags, length | INIT, 0, 36 bytes |
| `1a 2b 3c 4d` | Initiate Tag | The peer must put this value in every packet it sends |
| `00 01 00 00` | Receive window | 65,536 bytes |
| `00 04 00 04` | Streams | 4 outbound wanted, up to 4 inbound accepted |
| `00 00 03 e8` | Initial TSN | 1000 (use a random value in practice) |
| `00 05 00 08 c0 00 02 0a` | IPv4 Address parameter | Type 5, length 8, 192.0.2.10 |
| `00 05 00 08 c6 33 64 0a` | IPv4 Address parameter | 198.51.100.10 |

Length check: 4 (chunk header) + 16 (fixed fields) + 2 x 8 (parameters) = 36 = 0x24. With the 12-byte common header the total is 48.

The last two rows are the NAT problem in bytes. A translator would have to find and rewrite them, and then correct the checksum.

### One packet with an acknowledgement and two streams

Later the client sends one 80-byte packet with a SACK and two short messages on different streams:

```text
0000  9c 40 13 88 5e 6f 70 81 61 7c bf 72 03 00 00 18
0010  00 00 00 0c 00 00 12 34 00 02 00 00 00 02 00 03
0020  00 05 00 05 00 03 00 15 00 00 03 e8 00 01 00 00
0030  00 00 00 00 68 65 6c 6c 6f 00 00 00 00 03 00 12
0040  00 00 03 e9 00 02 00 00 00 00 00 00 68 69 00 00
```

- **SACK**, length 0x18 = 24. The cumulative TSN is 12 and the window is 0x1234 = 4660. There are two gap blocks and no duplicates. The blocks are offsets from the cumulative TSN: 2 to 3 means TSN 14 and 15, and 5 to 5 means TSN 17. So 13 and 16 are missing. This is the example from RFC 9260, section 3.3.4.
- **DATA**, flags 0x03 (B and E set, a complete message), length 0x15 = 21 = 16 + 5. TSN 1000, stream 1, sequence 0, payload `hello`, then 3 bytes of padding that the length does not count.
- **DATA**, length 0x12 = 18 = 16 + 2. TSN 1001, stream 2, sequence 0, payload `hi`, then 2 bytes of padding.

Total: 12 + 24 + (21 + 3) + (18 + 2) = 80 bytes.

Now suppose that these two messages had travelled in separate packets and the first was lost. The receiver sees TSN 1001 without TSN 1000. It reports the gap, but it delivers `hi` at once, because sequence 0 is the next message expected on stream 2. Reliability works on TSNs, and delivery works on streams.

**Space per packet.** With an MTU of 1500 bytes and IPv4 without options, one unfragmented message can hold 1500 - 20 (IP) - 12 (common header) - 16 (DATA header) = 1452 bytes. With UDP encapsulation it is 8 less, 1444.

### How long SCTP failover takes

Assume the primary path dies, the retransmission timeout is at its 1-second minimum, and each timeout doubles it. The path becomes inactive when the error counter exceeds Path.Max.Retrans = 5, which happens at the sixth timeout:

```text
1 + 2 + 4 + 8 + 16 + 32 = 63 seconds
```

This is a simplified sum. It assumes that something is always outstanding on the failed path, so that each timer starts as soon as the last one ends. Timed-out data is resent on another path earlier, but new data keeps going to the primary path until it is marked inactive.

With the Potentially Failed state (RFC 7829) and its recommended threshold of 0, new data leaves the path after the first timeout, about 1 second. Linux v7.4 enables this by default (`pf_enable = 1`, `pf_retrans = 0`).

### MPTCP keys, token and join

Take Key-A = `0102030405060708` and Key-B = `1112131415161718`:

```text
SHA-256(Key-A) = 66840dda 154e8a11 ... f5a101d3 d29d6f72
SHA-256(Key-B) = ccad45ac 0b2662a9 ... 535beea3 8e087c8e
```

- Token-B is the first 32 bits: `ccad45ac`.
- The client's initial data sequence number is the last 64 bits of the first line: `f5a101d3d29d6f72`. MP_CAPABLE occupies that position, so the first data byte is at `f5a101d3d29d6f73`.

The option in the first SYN is only 4 bytes: `1e 04 01 01`. That is kind 30, length 4, subtype 0 with version 1, and flag H (HMAC-SHA256). A sender that requires checksums also sets flag A, which gives `1e 04 01 81`.

The second path sends this option in its SYN, with nonce R-A = `a1a2a3a4`:

```text
1e 0c 10 01 cc ad 45 ac a1 a2 a3 a4
```

Kind 30, length 12, subtype 1 without the backup flag, Address ID 1, Token-B, nonce. With the server's nonce R-B = `b1b2b3b4`, the proofs are:

```text
HMAC-B = HMAC-SHA256(Key-B + Key-A, R-B + R-A), first  64 bits = 864b40428762fd06
HMAC-A = HMAC-SHA256(Key-A + Key-B, R-A + R-B), first 160 bits = 53037f2899475529844115fd07e665d23d3554fb
```

### Reading a DSS option

The client's second segment carries 1400 bytes on subflow 1, after a first segment of the same size:

```text
1e 16 20 0d 11 22 33 44 f5 a1 01 d3 d2 9d 74 eb 00 00 05 79 05 78
```

- `1e 16`: kind 30, length 22. `20`: subtype 2 (DSS).
- `0d` = binary 01101: the Data Sequence Number has 8 bytes, a mapping is present, and a Data ACK of 4 bytes is present.
- Data ACK `11223344`, then data sequence number `f5a101d3d29d74eb`. Check: 0x6f73 + 1400 (0x578) = 0x74eb.
- Subflow sequence number 0x579 = 1401, and length 0x578 = 1400. There is no checksum.

Length check: 4 + 4 + 8 + 4 + 2 = 22.

If subflow 1 now dies, the client sends the same 1400 bytes on subflow 2. The data sequence number stays the same and only the subflow sequence number differs. The receiver keeps whichever copy arrives first.

### The 40-byte option budget

TCP options have at most 40 bytes per segment, and MPTCP shares that space:

| Segment | Other options | MPTCP option | Total |
|---|---|---|---|
| First SYN | MSS 4, SACK permitted 2, timestamps 10, window scale 3 = 19 | MP_CAPABLE 4 | 23 |
| Join SYN | 19 | MP_JOIN 12 | 31 |
| Join SYN/ACK | 19 | MP_JOIN 16 | 35 |
| Data, everything at full size | Timestamps with padding 12 | DSS 28 | 40, nothing left for SACK |
| Announce an IPv6 address and port | Timestamps with padding 12 | ADD_ADDR 30 | 42, does not fit |

The last row explains the Linux setting `net.mptcp.add_addr_v6_port_drop_ts`. It lets the stack leave the timestamp out of that one packet.

### Receive buffer for two paths

Wi-Fi offers 50 Mbit/s at 20 ms and cellular offers 20 Mbit/s at 100 ms:

- Wi-Fi alone: 50,000,000 x 0.020 / 8 = 125,000 bytes.
- MPTCP upper bound: (50,000,000 + 20,000,000) x 0.100 / 8 = 875,000 bytes.

A 40 percent gain in bandwidth can need seven times the buffer, because the fast path must not stall while the slow one catches up.

### Linked Increases in numbers

Subflow 1 has a window of 20 packets at 20 ms, and subflow 2 has 40 packets at 100 ms. The formula in RFC 6356, section 3, is `alpha = cwnd_total * max(cwnd_i / rtt_i^2) / (sum(cwnd_i / rtt_i))^2`:

```text
cwnd_total           = 60
max(cwnd_i / rtt^2)  = max(20 / 0.0004, 40 / 0.01) = max(50000, 4000) = 50000
sum(cwnd_i / rtt_i)  = 20 / 0.020 + 40 / 0.100 = 1000 + 400 = 1400
alpha                = 60 * 50000 / 1400^2 = 1.53
```

For each acknowledged packet, the coupled increase is 1.53 / 60 = 0.0255 packets. Normal TCP would add 1/20 = 0.05 on subflow 1 and 1/40 = 0.025 on subflow 2. The smaller value wins, so subflow 1 grows by 0.0255 and subflow 2 by 0.025.

For two identical subflows alpha is 0.5. Together they grow by about half a packet per round trip, where one TCP connection grows by one.

### Header cost of small media packets

A voice stream of 64 kbit/s with 20 ms per packet has 160 bytes of audio per packet. RTP adds 12 bytes, UDP 8 and IPv4 20. That is 200 bytes, 50 times per second, or 80 kbit/s. The headers add 25 percent. This is why RFC 4336 treated header size as a design issue for DCCP.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Decide the outer header first.** Use UDP or TCP if you must cross networks you do not control | UDP costs 8 bytes and a checksum. You also lose any help from devices that would understand your protocol | RFC 8085, section 3. SCTP and DCCP both received UDP encapsulations after native deployment failed (RFC 6951, RFC 6773) |
| **Plan for shipping without a kernel change** | User-space stacks cost more CPU per packet | RFC 6951, section 3.1, gives this as a main reason for UDP encapsulation. RFC 8831 runs SCTP above DTLS, which in practice puts the SCTP stack inside the application |
| **Separate reliability from ordering** | Two number spaces and more state | SCTP's TSN and SSN (RFC 9260, section 1.5.4), and MPTCP's two levels |
| **Give each number one job** | More header fields | SCTP's TSN did three jobs, and undoing that needed a new chunk type (RFC 8260, section 1.1) |
| **Make streams independent in flow control too** | More credit accounting | SCTP shares one receive window (RFC 9260, section 7.2). QUIC limits each stream as well (RFC 9000, section 4) |
| **Never put addresses in the payload if you can avoid it** | You need another way to name a path | SCTP's address lists fail behind NATs. RFC 6951, section 5.7, allows only wildcard addresses. MPTCP uses Address IDs, and RFC 8831, section 4, lists "must not encode local IP addresses" as a requirement |
| **Identify a connection with a token, not an address** | A lookup key that load balancers must understand | MPTCP needs the token to match new subflows, and RFC 8041, section 3.12, shows the load balancer problem |
| **Keep no state until the peer proves its address** | An extra message, and a larger reply that you must limit | SCTP's cookie (RFC 9260, section 5.1) |
| **Prove a new path before sending data to it** | One round trip on each path | SCTP's UNCONFIRMED state (section 5.4) and MPTCP's HMAC exchange (RFC 8684, section 3.2) |
| **Put the rule for unknown types into the type number** | Uses up code points | SCTP's top two bits. RFC 9653 relies on them for compatibility |
| **Fall back automatically, and test the fallback** | Complexity, and silent loss of the feature | RFC 8684, section 3.7 |
| **Make multipath optional and measure it** | A slow path can make the whole worse | RFC 8041, section 2.2 |
| **Give adopters a benefit on the first day** | Limits how radical the design can be | MPTCP helps unmodified applications. DCCP asked applications to accept congestion control for little direct gain. RFC 4336 has a section called "Selling Congestion Control to Reluctant Applications" |

> [!tip] Rule of thumb
> Before writing your packet format, write down what happens when a device on the path (a) rewrites the ports, (b) forgets the flow after a short silence, (c) drops anything it does not recognise, and (d) sends the second path to a different server. SCTP had no general answer to (a) and (c), and MPTCP struggles with (d). Test the answers with network namespaces and nftables rules that imitate each device.

[[50 - Protocol Design - Principles]] and [[51 - Protocol Design - Reliability, Performance and Security]] build on these points, and [[52 - Protocol Case Studies]] tells the deployment history of SCTP.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| SCTP INIT is resent and nothing comes back | A NAT, firewall or cloud network drops IP protocol 132 | Allow protocol 132 on a path you control, or use UDP encapsulation on both ends |
| SCTP works from one host behind a NAT and fails from several | The translator changes only addresses, so two hosts with the same ports collide | Use UDP encapsulation |
| Association works, but failover never does | The second address is unreachable, was never confirmed, or was not in INIT | Check the state of every remote address. Allow HEARTBEAT on both paths |
| Failover takes about a minute | Default Path.Max.Retrans and RTO.Min without a Potentially Failed state | Check `pf_enable` and `pf_retrans`, then tune the timers carefully |
| Both SCTP paths fail together | Both addresses use the same switch, router or uplink | Use separate physical paths and check the routes for each source address |
| One slow consumer stops all SCTP streams | The receive window is shared by all streams | Read all streams promptly, or use separate associations |
| Short messages wait behind a large one | Fragments of one message need consecutive TSNs | Split large messages in the application, or enable RFC 8260 on both sides |
| A new secondary SCTP path is dropped by a stateful firewall | The firewall never saw a handshake on that path | Use a firewall that accepts HEARTBEAT as the start of a flow. Linux conntrack has a state for it |
| `MPTCP` sockets work, but as plain TCP | The peer does not support it, or a middlebox strips the option | Capture the SYN on both sides and compare. Check the fallback counters |
| Only one MPTCP subflow appears | No endpoint is configured, limits are too low, or the source address has no route | Check `ip mptcp endpoint` and `ip mptcp limits`, and the routing for each source |
| MPTCP join gets a reset from a load balancer | The new five-tuple was sent to another server | Announce an address for each server, and refuse joins to the shared address |
| MPTCP is slower than one path | Very different delays with a small receive buffer | Mark the slow path as backup, or raise buffer limits |
| New MPTCP connections suddenly use TCP | Linux detected a black hole and disabled MPTCP for a period | Find the device that drops the option. See `blackhole_timeout` |

## Debugging

### Commands

These are examples for Linux v7.4 and iproute2 v7.4.0.

```bash
# SCTP sockets, associations and internal details
ss -S -a -n -i
cat /proc/net/sctp/assocs
cat /proc/net/sctp/remaddr
cat /proc/net/sctp/snmp

# MPTCP connections, then the TCP subflows below them
ss -M -n -i
ss -t -n -i
ip mptcp endpoint show
ip mptcp limits show
ip mptcp monitor
nstat -a -s 'MPTcpExt*'

# Capture native SCTP, and SCTP over UDP on the registered port
tcpdump -n -i eth0 'ip proto 132 or ip6 proto 132'
tcpdump -n -i eth0 'udp port 9899'
```

DCCP cannot be tested on this kernel, because it has no DCCP sockets.

### Counters

| Counter | Meaning |
|---|---|
| `SctpChecksumErrors` | CRC32c failures. Suspect a device that changed ports without correcting the checksum |
| `SctpOutOfBlues` | Valid packets that match no association, for example after a restart |
| `SctpT1InitExpireds` | INIT timed out, so protocol 132 may be blocked |
| `SctpT3RtxExpireds` | Data timed out on a path |
| `MPTcpExtMPCapableFallbackSYNACK` | Our SYN had the option, but the SYN/ACK did not |
| `MPTcpExtMPCapableFallbackACK` | A server's handshake ended without the option in the third packet |
| `MPTcpExtMPJoinNoTokenFound` | A join arrived for an unknown connection. Typical behind a load balancer |
| `MPTcpExtMPJoinSynAckHMacFailure`, `MPTcpExtMPJoinAckHMacFailure` | A join failed authentication |
| `MPTcpExtDataCsumErr` | The payload was changed on the path (only with checksums enabled) |
| `MPTcpExtBlackhole` | Linux decided that a device drops MPTCP packets |
| `MPTcpExtSubflowStale` | The scheduler stopped using a subflow that made no progress |

### Settings to check

The values are the Linux v7.4 defaults.

```properties
net.sctp.rto_initial = 3000
net.sctp.rto_min = 1000
net.sctp.rto_max = 60000
net.sctp.path_max_retrans = 5
net.sctp.association_max_retrans = 10
net.sctp.hb_interval = 30000
net.sctp.pf_enable = 1
net.sctp.pf_retrans = 0
net.sctp.addip_enable = 0
net.sctp.auth_enable = 0
net.sctp.intl_enable = 0
net.sctp.udp_port = 0
net.sctp.encap_port = 0
net.mptcp.enabled = 1
net.mptcp.checksum_enabled = 0
net.mptcp.allow_join_initial_addr_port = 1
net.mptcp.syn_retrans_before_tcp_fallback = 2
net.mptcp.blackhole_timeout = 3600
net.mptcp.stale_loss_cnt = 4
net.mptcp.scheduler = default
```

- To use SCTP over UDP on Linux, set `udp_port` on both sides and `encap_port` on the client.
- `net.mptcp.enabled = 1` only allows MPTCP sockets. Applications must still ask for protocol number 262 (`IPPROTO_MPTCP`) when they create the socket. The kernel documentation names wrappers for programs that cannot be changed.
- The in-kernel path manager allows 2 extra subflows by default. Change this with `ip mptcp limits`.
- Linux conntrack keeps an established SCTP flow for 210 seconds without traffic. The kernel documentation gives the formula: 30 x 5 + 60 (heartbeat interval x path retransmissions + maximum timeout). It is a good model for choosing a middlebox timeout from the keepalive design of a protocol.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Initial SCTP timeout | RTO.Initial is recommended as 1 second (RFC 9260, section 16) | 3 seconds by default (`include/net/sctp/constants.h`), the value from older specifications | A lost INIT costs 3 seconds. Lower `net.sctp.rto_initial` if setup time matters |
| Initial SCTP congestion window | `min(4 * PMDCS, max(2 * PMDCS, 4404))` for IPv4, which is 4404 bytes at MTU 1500 (section 7.2.1) | `min(4 * MTU, max(2 * MTU, 4380))`, which is 4380 bytes (`net/sctp/associola.c`) | Almost no difference in practice, but it explains odd values in traces |
| Protocol Unreachable for SCTP | The ICMP message, once validated, must be treated like an abort (section 10, ICMP8) | Aborts only while waiting for INIT ACK. Other states ignore it (`net/sctp/sm_statetable.c`) | An established association ends by timeout and not at once |
| SCTP cookie authentication | The MAC in the State Cookie is mandatory (section 5.1.3) | HMAC-SHA256 by default, but `net.sctp.cookie_hmac_alg` accepts `none` | Never set `none` on a reachable server |
| ECN for SCTP | RFC 9260 removed the description of ECN and only reserves the chunk types (sections 1.7 and 3.2) | Implements ECN and enables it by default (`net.sctp.ecn_enable`) | Do not assume that other implementations support it |
| MPTCP checksum | Checksums should be required unless an administrator knows that no device changes the payload (RFC 8684, section 3.1) | Off by default (`net.mptcp.checksum_enabled = 0`) | A changed payload may not be detected by MPTCP |
| MPTCP congestion control | Windows need to be coupled for fairness at a shared bottleneck (RFC 8684, section 3.3.7). RFC 6356 gives one algorithm and is Experimental | Each subflow uses an ordinary TCP algorithm. The source has no coupled one (`net/mptcp`, `net/ipv4`) | Several subflows over one bottleneck can take more than one share |

> [!warning] Two settings that weaken protection
> Without the MPTCP checksum (the Linux default), a device that rewrites payload can lead to corrupt data being delivered (RFC 8684, section 3.3.1). TLS above MPTCP detects the change, but it breaks the connection. Setting `net.sctp.cookie_hmac_alg` to `none` (not the default) means that a server cannot detect a forged SCTP cookie. Both are in the table above, in "Where standards and implementations differ".

## Checklist

- [ ] I know whether the path is under my control. If it is not, I do not depend on IP protocol 132 or 33.
- [ ] For SCTP multi-homing, the paths are physically separate, and firewalls allow HEARTBEAT on all of them.
- [ ] I have calculated the SCTP failover time from my timer settings and tested it.
- [ ] Dynamic SCTP address changes are used only together with authentication.
- [ ] Large and small SCTP messages do not share an association without interleaving, or the delay is acceptable.
- [ ] MPTCP traffic is protected by TLS or an equivalent.
- [ ] MPTCP was tested with a device that strips options, and fallback worked.
- [ ] Load balancers send every MPTCP subflow to the right server.
- [ ] Receive buffers are sized for the slowest path and the total bandwidth.
- [ ] Any media or custom protocol over UDP has congestion control, or at least a circuit breaker.
- [ ] For my own design, I have written answers for NAT, idle timeouts, unknown packet types and load balancers.

## Try it yourself

Use network namespaces on your own Linux machine.

1. **Streams against a byte stream.** Send small messages over one TCP connection, and then over one SCTP association with several streams. Add 2 percent loss with netem. Observe the slowest one percent of delivery times in each case.
2. **SCTP failover.** Connect two namespaces with two separate links and create a multi-homed association. Take the primary link down while data flows. Observe how long delivery stops, with `pf_enable` on and off.
3. **MPTCP and a hostile middlebox.** Put a third namespace between client and server and use an nftables rule to remove TCP option 30. Observe what the application notices, and which counters change.
4. **Unequal paths.** Build an MPTCP connection over a 5 ms path and a 200 ms path. Compare throughput with small and large receive buffers, and with the slow path marked as backup.

## Sources

Standards, checked in the RFC index for updates and replacements:

- RFC 9260, Stream Control Transmission Protocol. It obsoletes RFC 4960, which obsoleted RFC 2960.
- RFC 3257, SCTP Applicability Statement (NAT issues). RFC 3758, SCTP Partial Reliability Extension. RFC 4895, Authenticated Chunks for SCTP. RFC 5061, SCTP Dynamic Address Reconfiguration. RFC 6525, SCTP Stream Reconfiguration. RFC 7829, SCTP-PF: A Quick Failover Algorithm. RFC 8260, Stream Schedulers and User Message Interleaving for SCTP. RFC 9653, Zero Checksum for SCTP.
- RFC 6951, UDP Encapsulation of SCTP Packets. RFC 8261, DTLS Encapsulation of SCTP Packets. RFC 8831, WebRTC Data Channels.
- RFC 8684, TCP Extensions for Multipath Operation with Multiple Addresses. It obsoletes RFC 6824.
- RFC 6182, Architectural Guidelines for Multipath TCP Development. RFC 6356, Coupled Congestion Control for Multipath Transport Protocols (Experimental). RFC 8041, Use Cases and Operational Experience with Multipath TCP (2017, describes version 0). RFC 8803, 0-RTT TCP Convert Protocol (Experimental).
- RFC 4336, Problem Statement for DCCP. RFC 4340, Datagram Congestion Control Protocol. RFC 5597, NAT Behavioral Requirements for DCCP. RFC 6773, DCCP-UDP. RFC 9897, DCCP Extensions for Multipath Operation.
- RFC 3550, RTP: A Transport Protocol for Real-Time Applications. RFC 3551, RTP Profile for Audio and Video Conferences. RFC 8083, Circuit Breakers for Unicast RTP Sessions. RFC 8834, Media Transport and Use of RTP in WebRTC. RFC 9443, Multiplexing Scheme Updates for QUIC.
- RFC 8085, UDP Usage Guidelines. RFC 9000, QUIC. RFC 10069, Managing Multiple Paths for a QUIC Connection.

Internet-Draft (not a standard): draft-ietf-tsvwg-natsupp-23, 25 October 2021, expired. Status read on the IETF Datatracker, 2026-12-24.

Implementation:

- Linux v7.4 `Documentation/networking/ip-sysctl.rst`, `mptcp.rst`, `mptcp-sysctl.rst` and `nf_conntrack-sysctl.rst`.
- Linux v7.4 `net/sctp/`, `net/mptcp/`, `net/ipv4/`, `net/netfilter/nf_nat_proto.c`, `net/netfilter/nf_conntrack_proto_sctp.c` and `include/net/sctp/constants.h`.
- The GitHub repository `torvalds/linux` at tags v6.15 and v6.16, `net/Kconfig`, for the removal of DCCP.
- iproute2 v7.4.0, the `ss` and `ip-mptcp` manual pages and `misc/ss.c`.

Other pages, read 2026-12-24:

- IANA, Stream Control Transmission Protocol (SCTP) Parameters, last updated 2026-11-10.
- AWS, Amazon VPC User Guide, "NAT gateway basics", and Network Load Balancers, "Listeners for your Network Load Balancers".
- Kubernetes documentation, "Protocols for Services".
- mptcp.dev, home page and FAQ (Linux 5.6 and Apple as users).
- Apple Support, article 101905 on Multipath TCP, published 18 August 2023.

## Self-check questions

1. Why does SCTP need both a TSN and a Stream Sequence Number?
2. How can an SCTP server avoid storing anything after it receives INIT, and what does the returned cookie prove?
3. SCTP's checksum does not cover the IP addresses. What does that change for a NAT, and why is native SCTP behind a NAT still a problem?
4. Why does MPTCP not simply split one TCP sequence space over two paths?
5. A second MPTCP subflow arrives from an address that the server has never seen. How does the server know which connection it belongs to, and why does it trust it?
6. Adding a slow second path made an MPTCP download slower. Explain why, and name two remedies.
7. DCCP solved a real problem. Name two reasons why it was not adopted.
8. What does RTP gain from having both a sequence number and a timestamp?

> [!success]- Answers
> 1. The TSN covers reliability for the whole association: acknowledgement, loss detection and congestion control. The Stream Sequence Number covers delivery order inside one stream. Because they are separate, a gap in the TSNs does not stop delivery on streams that miss nothing.
> 2. It puts all the needed state into a cookie protected by a MAC and sends that to the client. A valid returned cookie proves that the server created it recently, and that the client can receive packets at the address it used.
> 3. Changing only an address leaves the checksum valid. The problems are elsewhere: sharing one address needs port translation, which changes bytes covered by the CRC32c, multi-homed hosts list addresses inside INIT, and most translators do not know protocol 132 at all.
> 4. Each path would then show gaps in its sequence numbers, and some middleboxes reject or misinterpret gaps. With two levels, every subflow looks like a complete TCP connection.
> 5. The SYN has an MP_JOIN option with a token, a hash of the server's key, that names the connection. Trust comes from the HMACs, which use both keys and fresh nonces. Only a host that knows the keys from the first handshake can calculate them.
> 6. The application receives one ordered stream, so data on the fast path waits for data on the slow path, and the shared receive window fills. Remedies are a larger receive buffer, marking the slow path as backup, or a scheduler that avoids it.
> 7. It used a new IP protocol number that NATs and firewalls did not support. It also needed changes in kernels and applications, while giving applications little direct benefit over UDP.
> 8. The sequence number shows lost and reordered packets. The timestamp shows when to play the media. Together they let a receiver tell silence, where time jumps but the sequence continues, from loss.

**Next:** [[27 - QUIC]]
