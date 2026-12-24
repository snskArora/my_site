#networking #l4

# QUIC

> [!abstract] What you will learn
> - Why a new general-purpose transport was built on top of UDP, and which TCP problems it set out to remove.
> - What a QUIC packet looks like on the wire, which bits are promised to stay the same forever, and which are hidden on purpose.
> - How the transport and TLS 1.3 handshakes are merged, and why there are four kinds of keys but only three packet number spaces.
> - How streams, flow control, acknowledgements and loss detection work, and why packet numbers are never reused.
> - How a connection survives an address change, and how QUIC avoids becoming an attack tool while doing so.
> - The status in December 2026 of the extensions: datagrams, version 2, greasing, multipath and the open drafts.
> - Where real implementations differ from the RFCs, and what a protocol designer should copy or avoid.

## Summary

QUIC is a transport protocol: it does the job of TCP, plus the job of TLS (Transport Layer Security, the standard encryption layer), plus the stream multiplexing that HTTP/2 had to build for itself. It runs inside UDP datagrams, and most implementations live in user space, inside the application (Windows also ships one, MsQuic, in its kernel). The name is not an acronym (RFC 9000, section 1.2).

Five ideas carry the design:

1. **Merge the handshakes.** Transport setup and key exchange happen in the same round trip, so a new connection can send a request after one round-trip time (RTT) instead of two for TCP with TLS 1.3.
2. **Encrypt almost everything.** Acknowledgements, stream numbers, window updates and close signals are all inside the encryption. Devices on the path cannot read them, so they cannot come to depend on them.
3. **Separate "which packet" from "which data".** Packet numbers only count transmissions. Stream offsets say where data belongs. Lost data is sent again in a new packet with a new number.
4. **Order within a stream, not across streams.** A lost packet delays only the streams that had data in it.
5. **Name the connection, not the address.** A connection ID in each packet identifies the connection, so it can survive a new IP address or port.

The price is processor time (encryption per packet, acknowledgements in user space, a kernel UDP path with less offload help than TCP), a large specification, and new classes of denial-of-service bugs. QUIC also cannot run on networks that block UDP, so applications need a fallback.

| Document | Content | Status |
|---|---|---|
| RFC 8999 | Properties shared by every version of QUIC (the invariants) | Proposed Standard, updated by RFC 9368 |
| RFC 9000 | The version 1 transport | Proposed Standard |
| RFC 9001 | How TLS 1.3 secures QUIC | Proposed Standard |
| RFC 9002 | Loss detection and congestion control | Proposed Standard |
| RFC 9221 | Unreliable DATAGRAM frames | Proposed Standard |
| RFC 9287 | Greasing the QUIC bit | Proposed Standard |
| RFC 9368, RFC 9369 | Safe version negotiation, and QUIC version 2 | Proposed Standard |
| RFC 10069 | Multipath | Proposed Standard, November 2026 |
| RFC 9308, RFC 9312 | Advice for applications and for network operators | Informational |

Unless a different document is named, section numbers below refer to RFC 9000. HTTP/3, the main user of QUIC, is in [[36 - HTTP 2 and HTTP 3]].

## Why QUIC exists

Each QUIC feature answers a specific problem with TCP plus TLS. The TCP side is covered in [[23 - TCP Connections and State]] and [[24 - TCP Reliability and Flow Control]].

| Problem with TCP plus TLS | Cause | QUIC's answer |
|---|---|---|
| Two round trips before the first request (one for TCP, one for TLS 1.3) | Two layers, each with its own handshake | One combined handshake |
| One lost segment stalls every HTTP/2 stream | TCP delivers one ordered byte stream and knows nothing about streams above it | Streams are part of the transport |
| New TCP features take years to be usable | TCP lives in kernels, and middleboxes read and rewrite its header | User-space code over UDP, with an encrypted header |
| An address change kills the connection | The connection is identified by its addresses and ports | Connection IDs |
| It is unclear whether an acknowledgement (ACK) is for the original or the retransmission | A retransmission reuses the same sequence number | Every packet has a new number |
| Off-path or on-path devices can inject resets | The TCP header is not authenticated | Close signals are encrypted, with a secret token for the lost-state case |

**Why UDP and not a new IP protocol number?** UDP crosses address translators and firewalls that would drop an unknown protocol, and it can be used from ordinary application code. RFC 9308 (section 2) states both reasons. UDP is a substrate here, not a design choice about reliability: QUIC adds all of that itself. See [[22 - UDP and Datagram Transport]] and [[15 - NAT, Firewalls and Middleboxes]].

> [!warning] Plan for networks without UDP
> RFC 9308 (section 2) cites measurements from 2016 that found 3% to 5% of networks blocking all UDP. An application on QUIC must accept failure there or fall back to something else. For HTTP the fallback is TLS over TCP. The RFC also warns that a fallback must not silently weaken security.

QUIC began at Google. The 2017 SIGCOMM paper from Google (Langley and others, "The QUIC Transport Protocol: Design and Internet-Scale Deployment") estimated that 7% of internet traffic was already QUIC at that time. The IETF version differs a lot from Google's original: it uses TLS 1.3 rather than Google's own handshake, and has different packet formats.

## The invariants: what never changes

RFC 8999 lists the few facts that hold for **every** version of QUIC, including future ones. Everything else may change. This is a promise to two groups: endpoints, so they can negotiate versions, and network devices, so they know what they may safely read.

| Invariant | Rule |
|---|---|
| Header form | The top bit of the first byte is 1 for a long header, 0 for a short header |
| Long header | Then a 32-bit version, a one-byte length and the Destination Connection ID (0 to 255 bytes), a one-byte length and the Source Connection ID (0 to 255 bytes) |
| Short header | The Destination Connection ID follows the first byte directly, with no length field |
| Version 0 | A long header with version 0x00000000 is a Version Negotiation packet |

RFC 8999 Appendix A then lists things that look permanent but are **not** promised. Among them: that QUIC uses TLS, that packet numbers increase by one, that the second bit of the first byte is always 1, and that the first packets on a flow use the long header. Publishing the list of false assumptions is itself a design technique.

## Packets and headers

A UDP datagram carries one or more QUIC packets. A QUIC packet carries one or more frames (small typed units inside the packet, not to be confused with Ethernet frames). A frame never spans two packets (section 12.4).

### Variable-length integers

Most numbers in QUIC use one encoding, the *varint* (section 16). The top two bits of the first byte give the length, and the rest is the value in network byte order.

| Top two bits | Total bytes | Usable bits | Range |
|---|---|---|---|
| 00 | 1 | 6 | 0 to 63 |
| 01 | 2 | 14 | 0 to 16383 |
| 10 | 4 | 30 | 0 to 1073741823 |
| 11 | 8 | 62 | 0 to 4611686018427387903 |

This is why so many QUIC limits are 2^62-1. A value may use a longer encoding than needed, except for the Frame Type field, which must be as short as possible. The trade-offs of varints are discussed in [[38 - Serialization and Wire Formats]].

### Long header

Long headers are used while the connection is being set up. The layout below is an Initial packet in version 1 (section 17.2.2).

| Field | Bits | Meaning |
|---|---|---|
| Header Form | 1 | 1 for a long header |
| Fixed Bit | 1 | 1 in version 1. Also called the QUIC bit. It helps to tell QUIC apart from other protocols on the same port |
| Long Packet Type | 2 | 0 Initial, 1 0-RTT, 2 Handshake, 3 Retry |
| Reserved Bits | 2 | Must be 0 before protection. **Hidden** by header protection |
| Packet Number Length | 2 | Length of the packet number in bytes, minus one. **Hidden** |
| Version | 32 | 0x00000001 for version 1 |
| Destination Connection ID Length | 8 | 0 to 20 in version 1 |
| Destination Connection ID (DCID) | 0 to 160 | Chosen by the receiver of this packet, except in the client's first packets |
| Source Connection ID Length | 8 | 0 to 20 in version 1 |
| Source Connection ID (SCID) | 0 to 160 | The ID that the sender wants to receive |
| Token Length, Token | varint, variable | Only in Initial packets. Proof of address from an earlier exchange |
| Length | varint | Bytes that follow: packet number plus payload |
| Packet Number | 8 to 32 | **Hidden** |
| Payload | variable | Encrypted frames plus a 16-byte authentication tag |

The Length field allows **coalescing**: several QUIC packets in one UDP datagram (section 12.2). A server uses it to send its Initial and Handshake packets together.

| Packet type | Purpose | Protected with |
|---|---|---|
| Initial | First handshake messages | Keys that anyone who sees the client's first packet can compute |
| 0-RTT | Early application data from a returning client | Keys from an earlier session |
| Handshake | Rest of the handshake | Handshake keys from TLS |
| Retry | "Prove your address first" | A fixed, public key: an integrity check, not a secret |
| Version Negotiation | "I do not speak that version" | Nothing |

### Short header

After the handshake every packet uses the short header, called a 1-RTT packet (section 17.3.1).

| Field | Bits | Meaning |
|---|---|---|
| Header Form | 1 | 0 |
| Fixed Bit | 1 | 1 |
| Spin Bit | 1 | Optional signal that lets observers measure RTT |
| Reserved Bits | 2 | Must be 0 before protection. **Hidden** |
| Key Phase | 1 | Flips when the keys are updated. **Hidden** |
| Packet Number Length | 2 | Length minus one. **Hidden** |
| Destination Connection ID | 0 to 160 | No length field: the receiver chose it, so it knows the length |
| Packet Number | 8 to 32 | **Hidden** |
| Payload | variable | Encrypted frames plus the tag |

There is no version, no source connection ID and no length. Each was left out to save bytes in the packets that matter most. The cost is that a short-header packet must be the last one in its datagram, and that a device on the path cannot tell how long the connection ID is.

### Packet number truncation

The full packet number has up to 62 bits, but only the low 1 to 4 bytes are sent. The receiver picks the full number closest to the next one it expects (section 17.1). The sender must use enough bits to cover more than twice the distance between the packet and the largest one acknowledged.

> [!info] A corrected formula
> The sample code in RFC 9000 Appendix A.2 gave one byte too few when the distance was exactly 2^7, 2^15 or 2^23. Verified erratum 9281 (November 2026) changes it to `floor(min_bits / 8) + 1`. The normative rule in section 17.1 was right, and the receiver still decodes those cases correctly.

### Header protection

Encrypting the payload is not enough, because a visible packet number would let an observer link a connection across networks and would invite middleboxes to act on it. So QUIC hides it with a second, cheap step (RFC 9001, section 5.4):

1. Encrypt the payload with AEAD (authenticated encryption with associated data: encryption that also detects changes, including to a header that stays readable). The header is the associated data.
2. Take 16 bytes of the *ciphertext*, starting 4 bytes after the start of the packet number.
3. Run them through a cipher with a separate header protection key. The first 5 bytes of the result are the mask.
4. XOR the mask into the low bits of the first byte (4 bits in a long header, 5 in a short header) and into the packet number.

The ciphertext acts as the random input, so no extra bytes are sent. The receiver must do this in reverse before it can decrypt, because the packet number is needed for the nonce (the value that must never repeat under one key, explained in [[30 - Cryptography for Protocol Designers]]).

## Connection IDs

A connection ID is an opaque value that the **receiver** chooses and the sender copies into each packet (section 5.1). The receiver can therefore put whatever helps its own routing into it, such as an encrypted server number for a load balancer.

- During the handshake, each side announces its first ID in the Source Connection ID field.
- The client's very first DCID is random and at least 8 bytes long (section 7.2). It also seeds the Initial keys. The server replaces it with one of its own.
- More IDs arrive later in NEW_CONNECTION_ID frames. Each has a sequence number and a stateless reset token.
- Each side limits how many IDs it will store, with `active_connection_id_limit` (default and minimum 2).
- RETIRE_CONNECTION_ID says "I will not use this one again, send another". The Retire Prior To field lets the issuer demand it.

An endpoint must use a different ID on each network path, and IDs of one connection must not be linkable by an outsider (sections 5.1 and 9.5). Otherwise a stable ID would be a perfect tracking cookie at layer 4.

An ID can have zero length, which saves bytes. The endpoint must then find the connection from addresses and ports, so it loses the ability to handle peer address changes on a shared port. This suits clients that open a new socket for each connection.

> [!warning] Load balancers see only part of this
> New connection IDs are delivered inside encryption, so a device that learned the first ID will not recognise the next. RFC 9312 (section 4.2) says that using the connection ID as a key for per-flow state is not recommended. A balancer must either be able to decode every ID the server issues, or hash the 5-tuple and accept that migration breaks. See [[41 - Load Balancing and Proxies]].

## The handshake

### TLS inside, not underneath

QUIC does not run over TLS records. It takes TLS 1.3 handshake *messages* and carries them itself in CRYPTO frames. TLS returns keys. QUIC then uses those keys to protect its own packets (RFC 9001, section 3). RFC 9001 was written against RFC 8446; the current TLS 1.3 specification is RFC 9846. TLS itself is covered in [[31 - TLS 1.3, Certificates and DTLS]].

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: "Initial[0]: CRYPTO(ClientHello), padded to 1200 bytes or more"
    S->>C: "Initial[0]: CRYPTO(ServerHello), ACK[0]"
    S->>C: "Handshake[0]: CRYPTO(EncryptedExtensions, Certificate, CertificateVerify, Finished)"
    S->>C: "1-RTT[0]: STREAM (server may already send)"
    C->>S: "Initial[1]: ACK[0]"
    C->>S: "Handshake[0]: CRYPTO(Finished), ACK[0]"
    C->>S: "1-RTT[0]: STREAM(request), ACK[0]"
    S->>C: "Handshake[1]: ACK[0]"
    S->>C: "1-RTT[1]: HANDSHAKE_DONE, STREAM(response), ACK[0]"
```

This follows Figure 5 of RFC 9000. The request leaves after one round trip. Because packets can be coalesced, the whole exchange can fit in as few as four datagrams.

Two different moments matter (RFC 9001, section 4.1):

- **Complete**: this endpoint has sent its Finished message and verified the peer's.
- **Confirmed**: both sides are known to have the final keys. The server confirms when it completes. The client confirms when it receives HANDSHAKE_DONE (or an ACK for one of its 1-RTT packets). Migration and key updates are allowed only after this point.

### Encryption levels and packet number spaces

| Level | Packet type | Packet number space | Keys are discarded when |
|---|---|---|---|
| Initial | Initial | Initial | The client first sends a Handshake packet; the server first processes one |
| 0-RTT | 0-RTT | Application data | Soon after 1-RTT keys are in use |
| Handshake | Handshake | Handshake | The handshake is confirmed |
| 1-RTT | Short header | Application data | Replaced by a key update |

A **packet number space** is a separate counter with separate acknowledgements (section 12.3). Why separate? A peer that lacks the keys for one level cannot acknowledge packets at that level. With one shared counter, those missing acknowledgements would look like loss and cause false retransmissions (RFC 9002, section 4.1). 0-RTT and 1-RTT share a space, so data sent early and data sent later use one loss recovery.

> [!info] Initial packets are obscured, not secret
> The Initial keys come from a public constant and the visible DCID. Any observer of the client's first packet can compute them, and can read the server name in the ClientHello unless Encrypted Client Hello is used. The purpose is narrower: attackers who cannot see the packet cannot forge a reply, and middleboxes that know only one version cannot read another, because each version has its own constant (RFC 9001, sections 5.2 and 7).

### Transport parameters

Each side declares its limits and options in a TLS extension, as a list of (identifier, length, value) entries (sections 7.4 and 18). They are declarations, not a negotiation: neither side needs the other's agreement. The handshake authenticates them.

| Parameter | ID | Meaning | Default if absent |
|---|---|---|---|
| `max_idle_timeout` | 0x01 | Close silently after this many milliseconds without activity. The smaller of the two values applies | Disabled |
| `max_udp_payload_size` | 0x03 | Largest UDP payload the endpoint will accept | 65527 |
| `initial_max_data` | 0x04 | Connection flow control limit | 0 |
| `initial_max_stream_data_*` | 0x05 to 0x07 | Stream flow control limits, by stream type | 0 |
| `initial_max_streams_*` | 0x08, 0x09 | How many streams the peer may open | 0 |
| `ack_delay_exponent` | 0x0a | Scaling of the ACK Delay field | 3 |
| `max_ack_delay` | 0x0b | Longest deliberate ACK delay, in milliseconds | 25 |
| `disable_active_migration` | 0x0c | Do not move to a new address on purpose | Migration allowed |
| `active_connection_id_limit` | 0x0e | Connection IDs the endpoint will store | 2 |

Unknown parameters must be ignored. That is how every extension starts: "I support X" is simply a parameter that old peers skip.

The parameters also repeat the connection IDs used in the handshake. If an attacker changed those IDs in the unprotected headers, the authenticated copies would not match and the connection would fail (section 7.3).

### 0-RTT

A client that has connected before can send application data in its first flight, using keys from a session ticket and the server's remembered limits.

- 0-RTT data can be **replayed**. An attacker can record the first flight and send it again, perhaps to another server in the same group. RFC 9846 (section 8) says clients must only send early data that they consider safe to be replayed, and each server instance must accept the same 0-RTT handshake at most once. That still leaves one replay per instance.
- 0-RTT keys do not have full forward secrecy (RFC 9846, appendix F.1.3).
- An application protocol must define a profile for 0-RTT, or not use it for application data (RFC 9001, section 5.6). HTTP has one in RFC 8470.
- If the server rejects 0-RTT, the client must reset the state of all streams (RFC 9001, section 4.6.2).

QUIC's own frames are safe to replay because they are idempotent (processing one twice has the same effect as once). Only application meaning is at risk.

### Key update

Either side can move to new 1-RTT keys by deriving them from the current secret and flipping the Key Phase bit (RFC 9001, section 6). No message is exchanged. The peer notices the flipped bit, switches, and answers with the new keys.

This is not optional for long connections. With AES-GCM the limit is 2^23 packets per key, or 2^28 for endpoints that never send packets larger than 2^11 bytes (RFC 9001, section 6.6 and appendix B.1.1). An endpoint must also count packets that fail authentication and close the connection at a limit, because QUIC drops forged packets and continues, whereas TLS over TCP closes the connection.

## Version negotiation

If a server receives a long header with a version it does not support, in a large enough datagram, it answers with a Version Negotiation packet listing the versions it accepts (section 6). It keeps no state.

That packet is not authenticated, so an attacker could forge one that lists only an old version. RFC 9000 left this open, and RFC 9368 completes it with two methods:

| Method | How it works | Cost |
|---|---|---|
| Incompatible | The server sends Version Negotiation and the client starts again with another version | One extra round trip |
| Compatible | The client lists other versions its first flight can be converted to. The server picks one and answers in it | None |

Both sides repeat their choices in the authenticated `version_information` transport parameter. A client that reacted to a Version Negotiation packet checks that it would have made the same choice from the authenticated list. If not, it closes the connection.

**QUIC version 2** (RFC 9369) is a deliberate exercise. Its features are the same as version 1. It changes the version number (0x6b3343cf), the packet type codes, the Initial salt and the key labels. Its purpose is to stop middleboxes from assuming that version 1 is the only version, and to test negotiation.

**Greasing** means sending meaningless values on purpose, so that nobody can depend on the usual ones. QUIC reserves versions of the form 0x?a?a?a?a and transport parameters numbered 31 * N + 27 for this. RFC 9287 lets an endpoint accept a random value in the fixed bit.

> [!warning] Greasing the QUIC bit conflicts with sharing a port
> RFC 9443 lets QUIC share one UDP port with STUN, DTLS and RTP by looking at the first byte, and that needs the fixed bit to be 1. It says endpoints that wish to demultiplex this way must not send the `grease_quic_bit` parameter.

## Frames

| Frame | Type | Allowed in | Purpose |
|---|---|---|---|
| PADDING | 0x00 | all | One zero byte to increase size |
| PING | 0x01 | all | Ask for an acknowledgement |
| ACK | 0x02, 0x03 | Initial, Handshake, 1-RTT | Ranges of packets received. 0x03 adds ECN counts |
| RESET_STREAM | 0x04 | 0-RTT, 1-RTT | Sender abandons a stream |
| STOP_SENDING | 0x05 | 0-RTT, 1-RTT | Receiver asks the sender to abandon a stream |
| CRYPTO | 0x06 | Initial, Handshake, 1-RTT | TLS handshake bytes |
| NEW_TOKEN | 0x07 | 1-RTT | Address token for a future connection |
| STREAM | 0x08 to 0x0f | 0-RTT, 1-RTT | Stream data |
| MAX_DATA, MAX_STREAM_DATA | 0x10, 0x11 | 0-RTT, 1-RTT | Raise a flow control limit |
| MAX_STREAMS | 0x12, 0x13 | 0-RTT, 1-RTT | Raise the number of streams allowed |
| DATA_BLOCKED, STREAM_DATA_BLOCKED, STREAMS_BLOCKED | 0x14 to 0x17 | 0-RTT, 1-RTT | "I would send, but your limit stops me" |
| NEW_CONNECTION_ID | 0x18 | 0-RTT, 1-RTT | Supply another connection ID |
| RETIRE_CONNECTION_ID | 0x19 | 1-RTT | Give one back |
| PATH_CHALLENGE | 0x1a | 0-RTT, 1-RTT | Test a path with 8 random bytes |
| PATH_RESPONSE | 0x1b | 1-RTT | Echo those bytes |
| CONNECTION_CLOSE | 0x1c, 0x1d | 0x1c all; 0x1d only 0-RTT, 1-RTT | Close with a transport error (0x1c) or an application error (0x1d) |
| HANDSHAKE_DONE | 0x1e | 1-RTT | Server confirms the handshake |

This table includes verified erratum 7365: Table 3 of RFC 9000 wrongly allowed RETIRE_CONNECTION_ID in 0-RTT.

An unknown **frame type** is a connection error, while an unknown **transport parameter** is ignored. The difference is deliberate. A frame has no general length field, so a receiver cannot skip one it does not know. New frames are therefore used only after the peer has announced support with a parameter.

A packet is **ack-eliciting** if it contains anything other than ACK, PADDING or CONNECTION_CLOSE. Only such packets oblige the peer to acknowledge promptly. Without the rule, two endpoints would acknowledge each other's acknowledgements forever.

## Streams and flow control

### Streams

A stream is an ordered sequence of bytes. Opening one costs nothing: the first frame with a new stream ID creates it. The two low bits of the ID give the type (section 2.1).

| Low bits | Opened by | Direction | IDs |
|---|---|---|---|
| 00 | Client | Both ways | 0, 4, 8, ... |
| 01 | Server | Both ways | 1, 5, 9, ... |
| 10 | Client | Client to server | 2, 6, 10, ... |
| 11 | Server | Server to client | 3, 7, 11, ... |

Each STREAM frame carries the stream ID, the byte offset and the data. FIN marks the end. RESET_STREAM ends it abruptly and carries the final size, so that both sides still agree on how much flow control credit was used (section 4.5).

QUIC has no message boundaries inside a stream. The common pattern is one message per stream, with FIN as the end marker. RFC 9308 (section 4) notes that resetting such a stream gives a form of partial reliability.

> [!info] What "no head-of-line blocking" means exactly
> Loss blocks every stream that had data **in the lost packet**, and data within one stream still waits for the gap to be filled. RFC 9000 (section 13) advises putting as few streams as is practical into each packet. All streams also share one congestion window, so a loss still slows the whole connection.

### Flow control

Flow control protects the receiver's memory. QUIC uses absolute limits: "you may send up to byte N", not "you may send N more bytes" (section 4). An old or duplicated update is harmless, because a limit can only grow.

There are three limits: bytes per stream, bytes for the connection, and the number of streams. The connection limit exists because the stream limits together may exceed the memory the receiver wants to commit.

A receiver should raise limits *before* the sender runs out. Waiting for a BLOCKED frame costs at least a round trip, and the sender need not send one, so a receiver must not wait for it (section 4.2). For full speed, the available credit must stay above the bandwidth-delay product (bandwidth times RTT, the amount of data in flight on a full path).

CRYPTO frames are not flow controlled, because the handshake must always make progress. Instead an endpoint must be able to buffer at least 4096 bytes received out of order, and may close the connection beyond its own limit (section 7.5).

## Acknowledgements, loss and congestion control

### The ACK frame

An ACK frame lists the largest packet received, how long the receiver held the acknowledgement, and then alternating ranges of received and missing packets (section 19.3). Compared with TCP:

| | TCP | QUIC |
|---|---|---|
| What is acknowledged | Bytes in the stream | Packets |
| Retransmission | Same sequence number | New packet number |
| Selective ranges | Usually three blocks when timestamps are used | As many as fit in the packet |
| May the receiver take back an acknowledgement? | Yes, for selective ones (RFC 2018) | Never |
| Is receiver delay reported? | No | Yes, in the ACK Delay field |
| Can the network read or change it? | Yes | No |

An endpoint must acknowledge ack-eliciting packets within `max_ack_delay`. It should send an ACK after at least two such packets, and at once when packets arrive out of order or carry a congestion mark (section 13.2).

### Detecting loss

RFC 9002 (section 6) declares a packet lost only when a *later* packet has been acknowledged, and one of these holds:

- **Packet threshold**: the acknowledged packet was sent at least 3 packets later.
- **Time threshold**: the packet was sent more than 9/8 of the larger of the smoothed and the latest RTT ago, with a minimum of 1 ms.

If nothing is acknowledged, the **probe timeout** (PTO) fires:

```text
PTO = smoothed_rtt + max(4 * rttvar, 1 ms) + max_ack_delay
```

A PTO does not mean loss. It makes the sender transmit one or two probe packets, so that some acknowledgement comes back and the normal rules can decide. The timer doubles each time. Before any RTT sample exists, the RTT should be assumed to be 333 ms, which gives a first timeout of about one second.

What is sent again is the *information*, not the packet (section 13.3). Lost stream data goes into a new STREAM frame. A lost MAX_DATA is replaced by the current limit. A lost PING or PADDING is not repaired at all. A lost PATH_RESPONSE is not repeated: the peer sends a new challenge.

### Congestion control

RFC 9002 (section 7) specifies a controller similar to NewReno. A sender may choose another one, such as CUBIC or BBR, if it follows the general rules in RFC 8085. The starting window should be 10 datagrams, limited to the larger of 14720 bytes or two datagrams. The minimum is 2 datagrams. Senders must pace or otherwise limit bursts. The algorithms are in [[25 - Congestion Control]].

**Persistent congestion** replaces TCP's retransmission timeout collapse. If every packet sent over a period longer than three PTO-like intervals is lost, the window falls to the minimum. It is measured by the send times of lost packets, not by counting timer events.

QUIC supports ECN (Explicit Congestion Notification, where routers mark packets instead of dropping them). The receiver reports counts of each mark in the ACK frame, and the sender checks that the counts make sense before it trusts them. If the check fails, it stops using ECN on that path (section 13.4).

## Address validation and amplification limits

A server that sends a large certificate to a forged source address would be an amplifier for attacks. QUIC's defences work together (section 8):

1. The client's datagrams that carry Initial packets must have a UDP payload of at least 1200 bytes. A server must discard smaller ones.
2. Until the client's address is validated, the server must not send more than **three times** the bytes it has received.
3. An address counts as validated when the peer proves that it received something: a packet protected with Handshake keys, a returned token, or use of a server-chosen connection ID with at least 64 bits of entropy.

Tokens come from two places:

| | Retry token | NEW_TOKEN token |
|---|---|---|
| Given | During this handshake, in a Retry packet | In an earlier connection |
| Cost | One extra round trip | None |
| Server state needed | None: the token holds the state, protected by the server's key | None |
| Reuse | Immediately, for this attempt only | Later; clients should use each only once so that connections cannot be linked |

A server under load can answer every new Initial with a Retry and hold no memory until the client returns. This is the same idea as TCP SYN cookies in [[23 - TCP Connections and State]], but without squeezing data into a sequence number.

> [!warning] Two traps in the three-times rule
> **Certificate size.** If the server's first flight is larger than three times what the client sent, the server must stop and wait, which adds a round trip. **Deadlock.** If the server is blocked by the limit and the client has nothing to send, both would wait forever. So the client must keep sending probes on its timer until it knows that its address is validated (section 8.1; RFC 9002, section 6.2.2.1).

## Path validation and connection migration

When a phone moves from Wi-Fi to cellular, its address changes. When a NAT (network address translator) drops an idle mapping, the port changes and the client does not even know. QUIC treats both as a packet from a new address on a known connection (section 9).

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C,S: "Handshake confirmed, spare connection IDs exchanged"
    C->>S: "New address, new DCID: PATH_CHALLENGE(x), padded"
    S->>C: "To the new address: PATH_RESPONSE(x), PATH_CHALLENGE(y)"
    C->>S: "PATH_RESPONSE(y)"
    C->>S: "Non-probing frame, such as STREAM: the connection has moved"
    S->>C: "Data to the new address, with a reset congestion window"
```

The main rules:

- Only the **client** migrates, and only after the handshake is confirmed. The one exception is that a server may offer a preferred address during the handshake.
- A packet with only probing frames (PATH_CHALLENGE, PATH_RESPONSE, NEW_CONNECTION_ID, PADDING) tests a path. Any other frame moves the connection.
- The server follows only the highest-numbered non-probing packet, so a delayed packet from the old address does not move it back.
- The new address must be validated, and the three-times limit applies until it is. An ordinary ACK does not count, because a malicious peer could forge it without receiving anything at that address.
- Challenges and responses are padded to 1200 bytes, so that the path is proved able to carry QUIC packets.
- Congestion window and RTT estimate are reset on the new path. If only the port changed, the endpoint may keep them, because that is usually a NAT rebinding.
- A new connection ID is used in each direction so that observers cannot link the two paths. Both sides therefore need spare IDs *before* the move.

Migration is a switch from one path to another. Using several at once needs the multipath extension below.

## Ending a connection

| Way | Trigger | What the peer sees |
|---|---|---|
| Idle timeout | No activity for the smaller of the two advertised timeouts, and never less than three PTOs | Nothing. Both sides drop their state silently |
| Immediate close | An error or an application request | CONNECTION_CLOSE with a code and a reason |
| Stateless reset | A server restarted and has no state for this packet | A datagram whose last 16 bytes are a secret token |

After closing, an endpoint keeps a little state for about three PTOs, so that late packets do not trigger confusing replies. This plays the role of TIME-WAIT, but is measured in round trips rather than minutes.

> [!warning] The two sides may disagree about when the timeout expires
> quic-go does not go below 5 seconds even when the peer advertises less. With a short timeout, one side can go on sending to a connection that the other has already dropped. See "Where standards and implementations differ" under Debugging.

### Stateless reset

If a server loses its state it also loses the keys, so it cannot send an encrypted close. QUIC prepares for this in advance (section 10.3). With each connection ID, the issuer also gives the peer a 16-byte token, sent under encryption. A common way to compute it is a keyed hash of the connection ID, using a static key. After a restart, the server sees an unknown connection ID, computes the same token again and sends it at the end of a random-looking datagram.

The packet looks like an ordinary short-header packet to everybody else. The peer, which knows the token, ends the connection at once instead of waiting for a timeout. Each reset must be smaller than the packet that caused it, so that two confused servers cannot bounce resets forever.

> [!warning] Do not build a reset oracle
> If several servers share the static key but not connection state, an attacker who gets a packet routed to the wrong server receives a valid token for a live connection. Servers that share a key must receive packets for a given connection ID consistently (section 21.11).

### Keeping a connection alive

NAT and firewall state for UDP often expires long before the idle timeout. Section 10.1.2 says packets every 30 seconds are needed to keep most middleboxes from losing state. RFC 9308 (section 3.2) advises not going below 30 seconds, and suggests that a client may do better to reconnect with 0-RTT than to send constant keep-alives.

## Datagram size

QUIC must not be used on a path that cannot carry a 1200-byte UDP payload, and its datagrams must not be fragmented by IP (section 14). Above 1200 bytes, an endpoint discovers the size by sending larger probe packets and watching for their acknowledgement. The method is DPLPMTUD (RFC 8899), described in [[11 - ICMP, Path MTU and Fragmentation]]. A lost probe is not treated as congestion.

An endpoint must ignore ICMP messages that claim a smaller size than QUIC's minimum. This is a real problem on Linux: CVE-2024-53259 in quic-go existed because the socket option `IP_PMTUDISC_DO` lets the kernel act on a forged ICMP message by itself. The published fix was to use `IP_PMTUDISC_PROBE`, which sets the Don't Fragment bit but ignores the kernel's stored path MTU.

## What the network can still see

Encryption hides most of the transport, but an observer can still see these (RFC 9312, sections 2 and 3):

- The UDP 5-tuple, datagram sizes and timing.
- The version and both connection IDs in long headers, and the DCID in short headers.
- The contents of Initial packets, including the server name if it is not encrypted.
- The spin bit, if both ends use it.

It cannot see acknowledgements, retransmissions, windows, streams or the end of the connection. Operators therefore lose tools that work on TCP. RFC 9312 recommends a NAT timeout of at least two minutes for QUIC, because there is no visible end-of-flow signal.

The **spin bit** is the one deliberate signal (section 17.4). The server copies the bit it last received, and the client inverts it. The bit thus flips once per RTT, and an observer can time the flips. It is optional, and even endpoints that support it must turn it off for a random share of connections (at least one in 16 at each end), so that opting out does not stand out.

## Extensions and their status

Status comes from the IANA QUIC registry (last updated 2026-12-22) and the IETF QUIC working group page, both read 2026-12-24.

| Extension | What it adds | Status |
|---|---|---|
| DATAGRAM (RFC 9221) | Unreliable messages inside a QUIC connection | Proposed Standard |
| Grease the QUIC bit (RFC 9287) | Random fixed bit | Proposed Standard |
| Compatible version negotiation (RFC 9368), version 2 (RFC 9369) | Version changes without an extra round trip | Proposed Standard |
| Multipath (RFC 10069) | Several paths at the same time | Proposed Standard, November 2026 |
| Reliable stream reset, `draft-ietf-quic-reliable-stream-reset-11` | Reset a stream but still deliver its first bytes | Draft, approved and in the RFC Editor queue. Frame 0x24 is registered |
| Load balancing, `draft-ietf-quic-load-balancers-22` | Standard ways to encode a server ID in a connection ID | Active draft |
| ACK frequency, `draft-ietf-quic-ack-frequency-14` | Sender asks for fewer or more ACKs | Expired draft, listed as having working group consensus |
| Extended key update, `draft-ietf-quic-extended-key-update-03` | Key update with a fresh key exchange | Active draft |
| Address discovery, `draft-ietf-quic-address-discovery-01` | Tells a peer its public address | Active draft |
| QMux, `draft-ietf-quic-qmux-02` | QUIC's stream interface over TLS and TCP, for networks without UDP | Active draft |
| qlog, `draft-ietf-quic-qlog-main-schema-16` and companions | A common log format for debugging | Active draft |

### DATAGRAM frames

Some data is useless if it is late: live audio, game positions, tunnelled IP packets. DATAGRAM frames (types 0x30 and 0x31) carry it without retransmission, but with the same encryption and congestion control as the streams.

- They are acknowledged, so the sender can learn about loss, but QUIC does not send them again.
- They have no flow control. A receiver that cannot keep up may drop them.
- They cannot be split, so the application must respect the current packet size.
- There is no channel number. An application that needs several flows adds its own, often as a leading varint.

### Multipath

RFC 10069 adds path IDs. Each path has its own packet number space, its own connection IDs and its own congestion control. Two details are worth study:

- **The nonce had to change.** Two paths would both send packet number 5 under the same key, which would repeat a nonce and break the encryption. The 32-bit path ID is therefore mixed into the nonce.
- **Scheduling is not specified.** The RFC says that no IETF document defines how to split traffic across paths, and warns that spreading one stream over paths with different delays gives the delay of the slowest.

Path validation, the three-times limit and client-only path creation stay as in RFC 9000. Compare Multipath TCP in [[26 - SCTP, MPTCP and Other Transports]].

## Implementations

QUIC is mostly delivered as libraries. Linux v7.4 has no QUIC protocol in its `net/` tree. The kernel's role is fast UDP input and output: segmentation offload (GSO), receive coalescing (GRO) and socket buffers, covered in [[19 - Sockets and IO Models]].

| Implementation | Language | Notes from its own repository |
|---|---|---|
| quic-go v0.67.0 | Go | Transport, HTTP/3, datagrams, version 2, qlog. Used by Caddy, Traefik and cloudflared |
| quiche 0.30.2 (Cloudflare) | Rust | Transport and HTTP/3; includes CUBIC, Reno and BBR code |
| MsQuic v2.6.5 (Microsoft) | C | Windows (also in the kernel) and Linux; CUBIC by default; datagrams, version 2 |
| Google quiche | C++ | Used by Chromium. Not the same project as Cloudflare's quiche (source: the archived QUIC working group wiki, not checked in code) |

QUIC has no standard programming interface. RFC 9000 (sections 2.4 and 5.3) lists operations that a library should offer, but not their names. Code written for one library does not move easily to another.

**Cost.** A 2023 study, "QUIC is not Quick Enough over Fast Internet" (Zhang and others, arXiv 2310.09423), measured up to 45.2% lower data rate than TCP, TLS and HTTP/2 on fast networks. It named receiver-side processing as the root cause: too many small packets handed to the application, and acknowledgements created in user space. The result describes the implementations and offloads tested, not a limit of the protocol. On slow, lossy or high-delay paths other effects dominate, so measure your own case.

## Worked examples

### Decode a real Initial packet

> [!info] How this was built
> The bytes are the server Initial from RFC 9001, appendix A.3. The keys, mask and plaintext below were recomputed offline with a short script (HKDF, AES and GCM), and the authentication tag verified. Nothing was captured from a network.

The datagram has 135 bytes and starts like this:

```text
cf 00000001 00 08 f067a5502a4262b5 00 4075 c0d9 5a48 2cd0991cd25b0aac406a5816b6394100 f37a...
```

| Bytes | Field | Decode |
|---|---|---|
| `cf` | First byte | 1100 1111. Long header, fixed bit set, type 00 (Initial). The low 4 bits are still masked |
| `00000001` | Version | 1 |
| `00` | DCID length | 0: the client asked for an empty ID |
| `08`, `f067a5502a4262b5` | SCID | 8 bytes, chosen by the server |
| `00` | Token length | 0. A server never sends a token |
| `4075` | Length | Varint: top bits 01 mean 2 bytes. 0x4075 - 0x4000 = 0x75 = 117 |
| `c0d9` | Packet number | Masked |

**Find the sample.** The packet number starts at byte 1 + 4 + 1 + 0 + 1 + 8 + 1 + 2 = 18. The sample starts 4 bytes later, at byte 22, so the two bytes `5a48` are skipped. The sample is `2cd0991cd25b0aac406a5816b6394100`.

**Remove header protection.** The server's Initial keys come from the client's first DCID, `8394c8f03e515708`, and the version 1 salt. AES of the sample with the header protection key starts with the mask `2ec0d8356a`.

```text
first byte:  0xcf XOR (0x2e AND 0x0f) = 0xcf XOR 0x0e = 0xc1
             low bits 0001: reserved 00, packet number length 01 -> 2 bytes
packet no.:  0xc0d9 XOR 0xc0d8 = 0x0001 -> packet number 1
```

**Build the nonce.** The IV is `0ac1493ca1905853b0bba03e`. XOR with packet number 1 gives `0ac1493ca1905853b0bba03f`.

**Check the lengths.** Length 117 = 2 (packet number) + 99 (frames) + 16 (tag). The whole packet is 18 + 117 = 135 bytes.

**Read the frames.** The 99 plaintext bytes begin `02 00 00 00 00 06 00 405a 02 000056 0303 ...`.

| Bytes | Meaning |
|---|---|
| `02 00 00 00 00` | ACK: largest acknowledged 0, delay 0, no more ranges, first range 0. It acknowledges packet 0 only |
| `06 00 405a` | CRYPTO: offset 0, length 0x5a = 90 |
| `02 000056` | TLS ServerHello, 0x56 = 86 bytes. 4 + 86 = 90 |

The total is 5 + 4 + 90 = 99 bytes. Everything here was readable with public information only, which shows what "Initial packets are not confidential" means.

### Decode an ACK frame

> [!info] Illustrative
> Constructed by hand from the rules in RFC 9000, section 19.3.

A receiver has packets 0 to 10, 14, 15, and 18 to 20. It held the acknowledgement for 5 ms, with the default exponent 3.

```text
02 14 4271 02 02 01 01 02 0a
```

| Bytes | Field | Arithmetic |
|---|---|---|
| `02` | Type | ACK without ECN counts |
| `14` | Largest Acknowledged | 20 |
| `4271` | ACK Delay | 0x271 = 625. 625 * 2^3 = 5000 microseconds |
| `02` | ACK Range Count | 2 more ranges |
| `02` | First ACK Range | 20 - 2 = 18, so 18 to 20 |
| `01` `01` | Gap, Length | Next largest = 18 - 1 - 2 = 15. 15 - 1 = 14, so 14 to 15 |
| `02` `0a` | Gap, Length | Next largest = 14 - 2 - 2 = 10. 10 - 10 = 0, so 0 to 10 |

Ten bytes describe 16 received packets and two gaps. The "minus 2" exists because two ranges always have at least one missing packet between them, so the encoding does not waste a value on an impossible case.

### Loss timers

> [!info] Illustrative
> Input values are invented. Formulas are from RFC 9002, sections 5.3, 6.1.2, 6.2.1 and 7.6.1, with verified erratum 7539 applied.

Start with smoothed_rtt = 50 ms, rttvar = 5 ms, min_rtt = 48 ms, max_ack_delay = 25 ms. A new sample of 70 ms arrives with an ACK Delay of 5 ms.

```text
adjusted_rtt  = 70 - 5                      = 65 ms
rttvar_sample = |50 - 65|                   = 15 ms
rttvar        = 3/4 * 5 + 1/4 * 15          = 7.5 ms
smoothed_rtt  = 7/8 * 50 + 1/8 * 65         = 51.875 ms

PTO           = 51.875 + 4 * 7.5 + 25       = 106.875 ms
second PTO    = 2 * 106.875                 = 213.75 ms
time threshold = 9/8 * max(51.875, 70)      = 78.75 ms
persistent congestion = 3 * 106.875         = 320.625 ms
```

The order matters: rttvar uses the *old* smoothed RTT. The text of section 5.3 printed the lines in the wrong order, which would give 7.03 ms here. The erratum fixes it.

Before any sample, smoothed_rtt = 333 ms and rttvar = 166.5 ms. The first Initial timeout is 333 + 4 * 166.5 = 999 ms, with no ACK delay added in that packet number space.

### Amplification budget and certificate size

> [!info] Illustrative
> Sizes of the server flight are invented. The key share sizes are from RFC 10024.

```text
client sends one datagram                      1200 bytes
server may send before validation  3 * 1200 =  3600 bytes

server flight of 3000 bytes: fits, 1 RTT
server flight of 5000 bytes: 3600 now, 1400 after the client's next packet -> 2 RTT
```

Post-quantum key exchange pushes the other way. With X25519MLKEM768 the client's key share alone is 1216 bytes, so the ClientHello no longer fits in one 1200-byte datagram. The client sends two, and the budget becomes 3 * 2400 = 7200 bytes. The server pays for it by having to collect a ClientHello from two packets before it can answer.

### Overhead of a data packet

> [!info] Illustrative
> IPv4 without options, path MTU 1500, 8-byte connection ID, 2-byte packet number, 1-byte stream ID, 4-byte offset, no Length field in the STREAM frame.

```text
1500 - 20 (IPv4) - 8 (UDP)                      = 1472 UDP payload
1472 - 1 (first byte) - 8 (DCID) - 2 (number)
     - 16 (tag)                                 = 1445 for frames
1445 - 1 (type) - 1 (stream ID) - 4 (offset)    = 1439 bytes of data
```

A TCP segment with timestamps carries 1500 - 20 - 32 = 1448 bytes, and TLS adds its overhead once per record rather than per packet. The size difference is small. The larger cost is one encryption operation and one authentication tag for every packet.

### Flow control and key lifetime limits

> [!info] Illustrative
> The window sizes are the defaults in quic-go v0.67.0, `internal/protocol/params.go`.

```text
max rate = window / RTT, for one stream at 100 ms RTT
512 KiB initial stream window: 524288 * 8 / 0.1  =  41.9 Mbit/s
6 MiB maximum stream window:   6291456 * 8 / 0.1 = 503 Mbit/s
```

One stream on this path cannot exceed about 500 Mbit/s with the defaults, whatever the link speed.

```text
AES-GCM general limit: 2^23 packets * 1200 bytes = 10.07 GB per key
at 10 Gbit/s: 10.07 * 8 / 10                     = about 8 seconds
```

A fast connection must therefore update keys often, unless it uses the higher limit for small packets.

## Design lessons

1. **Put the handshakes together.**
   - *Decision:* transport setup, key exchange, application protocol choice and parameter exchange share one round trip.
   - *Trade-off:* transport and security can no longer be replaced separately, and QUIC needs its own interface to the TLS library.
   - *Evidence:* RFC 9001, sections 3 and 4. RFC 9000 Figure 5 shows a request leaving after one round trip.

2. **Write down what will never change, and also what might.**
   - *Decision:* a separate short document fixes the few version-independent bits and lists false assumptions.
   - *Trade-off:* these fields can never be improved.
   - *Evidence:* RFC 8999, section 5 and appendix A.

3. **Hide what you do not want others to depend on.**
   - *Decision:* encrypt the control information and even the packet number. Expose one optional signal on purpose.
   - *Trade-off:* operators lose passive diagnosis, so the endpoints need logging of their own.
   - *Evidence:* RFC 9001, section 5.4; RFC 9312, section 3; and the spin bit in RFC 9000, section 17.4. RFC 9065 discusses both sides.

4. **Exercise every extension point, or lose it.**
   - *Decision:* reserved versions and parameters are sent at random, and a second version exists mainly to be different.
   - *Trade-off:* extra code with no direct benefit, and conflicts with anyone who already uses a "constant" bit.
   - *Evidence:* RFC 9287, RFC 9369 section 1, and the conflict recorded in RFC 9443. RFC 9170 gives the general argument.

5. **Never reuse an identifier for two transmissions.**
   - *Decision:* packet numbers count transmissions; stream offsets identify data.
   - *Trade-off:* two number systems, and the sender must remember which frames were in each packet.
   - *Evidence:* RFC 9002, section 4.2: this removes the retransmission ambiguity and "significantly simplifies loss detection". It also gives a unique nonce for free.

6. **Retransmit state, not packets.**
   - *Decision:* each frame type has its own repair rule, and frames are idempotent.
   - *Trade-off:* every new frame must define what happens when it is lost, repeated or late.
   - *Evidence:* RFC 9000, sections 12.4 and 13.3.

7. **Limit what you send until the address is proved, and make the limit a ratio.**
   - *Decision:* three times the received bytes, with padded client packets.
   - *Trade-off:* large certificates cost a round trip, and a special timer is needed to avoid deadlock.
   - *Evidence:* RFC 9000, section 8.1; RFC 9002, section 6.2.2.1.

8. **Every frame that demands a reply needs a bound.**
   - *Decision to make:* for each message that makes the peer store or send something, state how much may be outstanding.
   - *Trade-off:* a limit can also break honest but unusual peers.
   - *Evidence:* the specification left several of these to implementers, and the same mistake appeared in independent code. An attacker who makes the victim's congestion window collapse can stop the replies from leaving, so they pile up in memory. Published cases are CVE-2023-49295 (quic-go, path responses), CVE-2024-22189 (quic-go, retired connection IDs), CVE-2023-6193 (quiche, path validation) and CVE-2024-1765 (quiche, CRYPTO frames).

9. **Do not trust feedback that you cannot check.**
   - *Decision:* a sender may skip a packet number. A peer that acknowledges the missing number is lying.
   - *Trade-off:* the check is optional in the RFC, so it can be forgotten.
   - *Evidence:* RFC 9000, section 21.4. CVE-2025-4820 is this attack against quiche: false acknowledgements made the sender exceed what the path could carry.

10. **Separate identity from location, and plan for the privacy cost.**
    - *Decision:* receiver-chosen connection IDs, many per connection, changed on each path.
    - *Trade-off:* load balancers must cooperate with servers, and a whole set of frames exists only to manage IDs.
    - *Evidence:* RFC 9000, sections 5.1 and 9.5. The load balancing draft reached version 22 without yet being an RFC.

11. **Check nonce uniqueness again whenever you extend.**
    - *Decision:* multipath puts the path ID into the nonce.
    - *Trade-off:* cipher suites with nonces shorter than 12 bytes cannot be used with it.
    - *Evidence:* RFC 10069, sections 2.1 and 2.4.

12. **User space gives speed of change, not speed of packets.**
    - *Decision:* ship the transport with the application.
    - *Trade-off:* each acknowledgement and packet crosses the kernel boundary, and gets less help from offloads than TCP does.
    - *Evidence:* RFC 9308, section 2, for the benefit; the 2023 study cited above for the cost.

How these choices apply to a protocol of your own is continued in [[50 - Protocol Design - Principles]] and [[51 - Protocol Design - Reliability, Performance and Security]]. The history is in [[52 - Protocol Case Studies]].

**Rule of thumb: consider building on QUIC before building beside it.** If you need encryption, congestion control, multiplexing or migration, an application protocol over QUIC streams and DATAGRAM frames inherits them. To test the idea, write down which QUIC mechanism you would have to *remove* to meet your goal. If the list is empty, you probably need an application protocol and not a transport.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| QUIC never connects, TCP to the same host works | UDP port 443 is blocked, or a security group or firewall allows only TCP | Allow UDP on that port. Keep a TCP fallback |
| Handshake takes an extra round trip | The server flight exceeds the three-times limit, or a Retry or HelloRetryRequest was sent | Shorten the certificate chain, use tokens from NEW_TOKEN, align the key exchange groups |
| Handshake fails only on some paths | The path cannot carry 1200-byte UDP payloads, often inside tunnels | Raise the tunnel MTU or shorten the encapsulation. See [[16 - Tunnels and Overlays]] |
| Handshake fails with error 0x0178 | No common application protocol in ALPN | Configure the same ALPN name on both sides |
| Connections stall after an idle period | A NAT or firewall dropped its UDP state | Raise the timeout on the device. Send keep-alives, but not more often than every 30 seconds without a reason |
| Connections break when clients change networks | The load balancer hashes the 5-tuple and sends the packet to another server | Use routable connection IDs, or send `disable_active_migration` |
| Live connections get reset during a rollout | Packets reach a server that shares the reset key but not the state | Route by connection ID. Do not share the key across servers that cannot reach each other's connections |
| Good link, low throughput on one stream | The flow control window is below the bandwidth-delay product | Raise the stream and connection windows |
| Packet loss reported by QUIC, none on the network | The UDP socket receive buffer overflows on the host | Raise the buffer, read in batches, enable GRO |
| High processor use at high rates | One system call per packet, no GSO, too many ACKs | Use a library with GSO and GRO. See [[19 - Sockets and IO Models]] |
| Memory grows with few connections | Unbounded queues of control frames | Update the library. See the CVE list in Design lessons |
| Duplicate side effects after a reconnect | A replayed or retried 0-RTT request | Allow 0-RTT only for operations that are safe to repeat |

## Debugging

**Start outside the encryption.** Confirm that UDP leaves and returns, on both hosts:

```bash
tcpdump -ni any 'udp port 443' -c 20
ss -uanpm 'sport = :443 or dport = :443'
nstat -az UdpInErrors UdpRcvbufErrors UdpSndbufErrors
```

A rising `UdpRcvbufErrors` means that datagrams reached the host and were dropped at the socket. QUIC sees that as network loss. An application can ask for a larger buffer only up to a system limit:

```properties
# example value, choose your own from the bandwidth-delay product
net.core.rmem_max = 7500000
net.core.wmem_max = 7500000
```

**Look inside with keys.** Wireshark decodes Initial packets without help, because their keys are public. For anything else it needs the TLS secrets, which many libraries can write in the SSLKEYLOGFILE format (RFC 9850). Treat that file as a password for the captured traffic.

**Prefer qlog.** A capture shows packets, but not why the sender waited. qlog is a structured log written by the endpoint itself, with packets, frames, RTT, congestion window and loss decisions. The format is still an Internet-Draft, so match the viewer to the version. For example, quic-go's example tracer writes files to the directory named in the `QLOGDIR` environment variable. Its README warns that the original qvis viewer cannot open files in the current format, and recommends qvis-react.

| Question | Where to look |
|---|---|
| Did the client's packet arrive? | `tcpdump` on the server, long header with version 1 |
| Is the server blocked by the amplification limit? | qlog: server stops after about three times the received bytes |
| Congestion or flow control? | qlog: congestion window against bytes in flight, then BLOCKED frames |
| Why did it close? | The code in CONNECTION_CLOSE. Codes 0x0100 to 0x01ff are TLS alerts: subtract 0x0100 |
| Did it migrate? | qlog: PATH_CHALLENGE and PATH_RESPONSE, and new connection IDs |

General method and tools are in [[46 - Measuring and Debugging Networks]].

### Where standards and implementations differ

The code was read at the tags given above. Constants can be changed by configuration, so treat this as "the default in the source", not as a judgement.

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Initial RTT | Should be 333 ms when nothing better is known (RFC 9002, section 6.2.2) | quic-go uses 100 ms, and a first PTO of 200 ms (`internal/utils/rtt_stats.go`). quiche and MsQuic use 333 ms | Faster recovery of a lost first packet, but needless retransmission on paths slower than 200 ms |
| Initial congestion window | Should be 10 datagrams, limited to the larger of 14720 bytes or two datagrams (RFC 9002, section 7.2) | quic-go starts with 32 datagrams (`internal/congestion/reno_sender.go`). MsQuic and quiche use 10 | Faster start, larger first burst. Benchmarks of short transfers are not comparable between libraries |
| Window after loss | The NewReno controller of RFC 9002 must halve its threshold (section 7.3.2); other controllers are allowed | quic-go's `renoSender` multiplies by 0.7 | It is not the RFC controller, although its name suggests it |
| Persistent congestion | Judged by the time span of lost packets, explicitly not by consecutive PTOs (RFC 9002, section 7.6) | MsQuic uses a count of more than 2 probes (`src/core/loss_detection.c`). In quic-go a comment says detection is not there yet (`internal/congestion/hybrid_slow_start.go`) | Behaviour in a long outage differs between libraries. Test it |
| Idle timeout | The smaller of the two advertised values applies (RFC 9000, section 10.1) | quic-go treats a peer value below 5 seconds as 5 seconds (`connection.go`) | The peer may already have closed while this side still sends |
| Spin bit | Optional, but if used it must be disabled on at least 1 in 16 paths or connection IDs. When disabled, a random value is recommended (RFC 9000, section 17.4) | quic-go and quiche always send 0. MsQuic spins, and no code was found in `src/core` that disables it at random | Do not rely on the spin bit for monitoring |
| Text of RFC 9000 and RFC 9002 | Table 3 of RFC 9000 allows RETIRE_CONNECTION_ID in 0-RTT and counts CONNECTION_CLOSE as in flight. Section 5.3 of RFC 9002 updates smoothed_rtt first | Verified errata 7365, 8240 and 7539 correct these | Read the errata together with the RFC when implementing |

## Checklist

- [ ] UDP is allowed on the whole path, in both directions, and a TCP fallback is tested.
- [ ] Every path, including tunnels, carries a 1200-byte UDP payload unfragmented.
- [ ] The server's certificate chain fits in the three-times budget.
- [ ] 0-RTT is off, or limited to operations that are safe to repeat.
- [ ] The load balancer handles changed addresses and new connection IDs, or migration is disabled.
- [ ] Stateless reset keys are shared only where routing by connection ID is consistent.
- [ ] Retry can be switched on under attack, and all servers can validate each other's tokens.
- [ ] Flow control windows cover the bandwidth-delay product.
- [ ] Socket buffers are sized, and `UdpRcvbufErrors` is monitored.
- [ ] The idle timeout and keep-alive interval match the NAT timeouts on the path.
- [ ] qlog or an equivalent can be turned on for one connection in production.
- [ ] The library is current, and its security advisories are followed.

## Try it yourself

- **Find the minimum MTU.** Goal: run any QUIC client and server between two network namespaces and lower the link MTU step by step. Observe the size at which the handshake stops working, and compare it with the 1200-byte rule for IPv4 and IPv6.
- **Move a live connection.** Goal: start a long download, then change the client's source port or address in the middle. Observe whether it survives, which frames appear in qlog and what happens to the congestion window.
- **Compare loss behaviour.** Goal: add loss with `netem` and fetch several objects at once over HTTP/2 and over HTTP/3. Observe how many objects are delayed by each lost packet.
- **Exceed the amplification limit.** Goal: give a local server a very long certificate chain. Observe where the server stops sending, and which client packet releases it.

## Sources

Standards (errata pages for RFC 8999, 9000, 9001, 9002, 9221, 9368, 9369 and 10069 read 2026-12-24):

- RFC 8999, Version-Independent Properties of QUIC (updated by RFC 9368).
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport. Verified errata 7365, 8240 and 9281 are used in this file.
- RFC 9001, Using TLS to Secure QUIC.
- RFC 9002, QUIC Loss Detection and Congestion Control. Verified erratum 7539 is used in this file.
- RFC 9221, An Unreliable Datagram Extension to QUIC.
- RFC 9287, Greasing the QUIC Bit.
- RFC 9308, Applicability of the QUIC Transport Protocol, and RFC 9312, Manageability of the QUIC Transport Protocol.
- RFC 9368, Compatible Version Negotiation for QUIC, and RFC 9369, QUIC Version 2.
- RFC 9443, Multiplexing Scheme Updates for QUIC.
- RFC 10069, Managing Multiple Paths for a QUIC Connection.
- RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3 (obsoletes RFC 8446), section 8 and appendix F.1.3.
- RFC 10024, Post-Quantum Traditional (PQ/T) Hybrid Key Agreement Mechanisms for TLS 1.3.
- RFC 2018, TCP Selective Acknowledgment Options; RFC 8085, UDP Usage Guidelines; RFC 8470, Using Early Data in HTTP; RFC 8899, Packetization Layer Path MTU Discovery for Datagram Transports; RFC 9065, Considerations around Transport Header Confidentiality, Network Operations, and the Evolution of Internet Transport Protocols; RFC 9170, Long-Term Viability of Protocol Extension Mechanisms; RFC 9850, The SSLKEYLOGFILE Format for TLS.

Registries and drafts (read 2026-12-24; drafts are not standards):

- IANA, QUIC registries, last updated 2026-12-22.
- IETF Datatracker, QUIC working group documents page, and the drafts named in the extensions table.

Implementations and advisories (read 2026-12-24):

- The GitHub repository `quic-go/quic-go` at tag v0.67.0: `README.md`, `connection.go`, `internal/protocol/params.go`, `internal/utils/rtt_stats.go`, `internal/congestion/`, `internal/wire/short_header.go`, `qlog/qlog_dir.go`.
- The GitHub repository `cloudflare/quiche` at tag 0.30.2: `quiche/src/lib.rs`, `quiche/src/packet.rs`, `quiche/src/recovery/`.
- The GitHub repository `microsoft/msquic` at tag v2.6.5: `README.md`, `docs/Platforms.md`, `src/core/quicdef.h`, `src/core/loss_detection.c`, `src/core/connection.c`.
- The QUIC working group wiki of `quicwg/base-drafts`, page Implementations, archived 2025-06-09.
- Linux v7.4 `net/` (checked for a QUIC protocol; none found).
- GitHub security advisories of quic-go (CVE-2023-49295, CVE-2024-22189, CVE-2024-53259) and quiche (CVE-2023-6193, CVE-2024-1765, CVE-2025-4820).

Papers, for history and measurements only (abstracts read):

- A. Langley and others, "The QUIC Transport Protocol: Design and Internet-Scale Deployment", SIGCOMM 2017.
- X. Zhang and others, "QUIC is not Quick Enough over Fast Internet", arXiv 2310.09423, 2023.

## Self-check questions

1. Why does QUIC need three packet number spaces, and why do 0-RTT and 1-RTT share one?
2. Initial packets are encrypted. Why are they still not confidential, and what does the encryption achieve?
3. A packet that carried a STREAM frame and a MAX_DATA frame is lost. What exactly is sent again?
4. Why must a receiver ignore an unknown transport parameter, but treat an unknown frame type as an error?
5. A server's first flight is 5000 bytes and the client sent one 1200-byte datagram. What happens?
6. Why is an acknowledgement not enough to validate a new path?
7. How can a server that has lost all its state still end a connection securely?
8. Why did multipath have to change how the nonce is built?

> [!success]- Answers
> 1. Each level has its own keys, and a peer without those keys cannot acknowledge. Separate spaces keep missing acknowledgements at one level from looking like loss at another. 0-RTT and 1-RTT share a space to keep loss recovery of application data simple.
> 2. The keys come from a public salt and the visible connection ID. The encryption stops attackers who cannot see the packet from forging replies, and stops middleboxes from reading versions they do not know.
> 3. Not the packet. The stream bytes go into a new STREAM frame, and the *current* flow control limit goes into a new MAX_DATA frame, both in packets with new numbers.
> 4. A parameter has a length, so it can be skipped, and ignoring it simply means that the feature is off. A frame has no general length, so the receiver cannot find the next one. The sender must know in advance that the peer supports it.
> 5. The server may send 3600 bytes and must then wait. The client's next packet raises the budget or validates the address. The handshake costs an extra round trip.
> 6. A malicious peer can send an acknowledgement without having received anything at the claimed address. PATH_CHALLENGE carries unpredictable data, so only someone who received it can answer.
> 7. It gave the peer a secret token for each connection ID, under encryption, computed from the ID and a static key. After a restart it computes the token again from the ID in the incoming packet and sends it in a stateless reset.
> 8. All paths use the same key, and each path counts packets from 0. The packet number alone would repeat, and so would the nonce. Adding the path ID keeps it unique.

**Next:** [[28 - Forward Error Correction and Network Coding]]
