#networking #l2 #l3

# Constrained-Device Networking

> [!abstract] What you will learn
> - The vocabulary of small devices and networks: device classes, energy classes and power strategies.
> - Why listening, not sending, usually empties the battery, and how sleeping turns into latency.
> - How 6LoWPAN carries IPv6 over 127-byte frames, with a header decoded bit by bit.
> - Three ways to shrink headers (6LoWPAN, SCHC, ROHC), and what each one demands in return.
> - How RPL and Trickle keep a mesh routed while saying almost nothing when nothing changes.
> - What security costs in bytes: OSCORE, EDHOC and DTLS with connection IDs.
> - A full byte budget: one sensor reading as 61, 31 and 7 bytes, and the same reading encrypted.
> - What a designer of any protocol can learn from networks where every byte has a price.

## Summary

Most protocols in this series assume that a host has plenty of memory, is always listening, and pays almost nothing for one more byte. This file covers networks where none of that holds. A sensor may have 10 KiB of RAM, a battery that must last for years, and a radio that sends a few hundred bits per second.

Four costs shape every design here:

| Scarce thing | What it does to a protocol | Typical answer |
| --- | --- | --- |
| Bytes on the air | A 40-byte IPv6 header may be larger than the data, or fill most of a frame | Compress headers using knowledge that both ends share |
| Energy | The radio costs energy whenever it is on, including while it only waits | Sleep, and let the sleeping side start every exchange |
| Memory | One 1280-byte reassembly buffer is an eighth of a 10 KiB device | Avoid fragments, keep state small and bounded |
| Reachability | The peer is asleep most of the time | Long timers, store-and-forward by a parent or proxy, identifiers that outlive addresses |

The main layers of the IETF (Internet Engineering Task Force) stack for such devices look like this:

| Layer | Ordinary host | Constrained device |
| --- | --- | --- |
| Application | HTTP, JSON | CoAP, CBOR |
| Security | TLS 1.3 | OSCORE with EDHOC, or DTLS with connection IDs |
| Transport | TCP or QUIC | UDP |
| Network | IPv6, routing by OSPF or BGP | IPv6, routing by RPL when there is a mesh |
| Adaptation | None | 6LoWPAN or SCHC |
| Link | Ethernet, Wi-Fi | IEEE 802.15.4, Bluetooth LE, LoRaWAN, NB-IoT |

The central idea is worth stating at once: **header compression is not data compression. It is an agreement about what does not need to be said.** Every scheme below differs mainly in how that agreement is made, stored and repaired.

CoAP (Constrained Application Protocol) itself is in [[31 - RPC, Messaging and Real-Time Protocols]], and its design history is in [[39 - Protocol Case Studies]]. How radio links behave in general is in [[06 - Wi-Fi and Cellular Links]].

## Device and network classes

RFC 7228 supplies the shared terms. A **constrained node** lacks something that internet nodes normally take for granted, because of cost, size, weight or energy. A **constrained network** lacks link properties that are normally taken for granted: it has a low bit rate, high loss, small frames or limited reachability. A **constrained-node network** is one whose behaviour is shaped by having many constrained nodes in it. A constrained network may exist without constrained nodes.

Device classes (RFC 7228, section 3). KiB means 1024 bytes:

| Class | RAM | Flash | What it can do |
| --- | --- | --- | --- |
| C0 | Far below 10 KiB | Far below 100 KiB | Usually cannot talk to the internet securely by itself; needs a gateway |
| C1 | About 10 KiB | About 100 KiB | Cannot easily run HTTP over TLS, but can run a stack made for the purpose, such as CoAP over UDP |
| C2 | About 50 KiB | About 250 KiB | Can run mostly the same protocols as a server, and still gains from lean ones |

Energy limitation (section 4.2) and power strategy (section 4.3) are separate questions:

| Energy class | Limit | Example |
| --- | --- | --- |
| E0 | Energy for one event | A switch powered by the button press |
| E1 | Energy for a period | A battery that is recharged or replaced |
| E2 | Energy for the whole life | A battery that cannot be replaced |
| E9 | No direct limit | Mains power |

| Strategy | Behaviour | Protocol consequence |
| --- | --- | --- |
| P0, normally off | Sleeps for long periods and reattaches when needed | Make reattachment and handshakes cheap |
| P1, low power | Appears connected, perhaps with high latency | Tolerate slow answers; do not demand keepalives |
| P9, always on | Always connected | Ordinary design |

> [!info] A replacement is on its way
> The draft draft-ietf-iotops-7228bis-10 (July 2026) would obsolete RFC 7228. The IETF Datatracker showed it in the RFC Editor queue when read on 2026-12-24. It adds larger device classes, and classes for link MTU and bit rate. Until it is published it is a draft, so this file uses RFC 7228.

## Energy, duty cycling and latency

RFC 8352 (section 2) reproduces measurements from one old sensor platform, the Tmote Sky with the ContikiMAC scheme. The absolute values are dated. The ratios teach the lesson:

| Activity | Energy (microjoules) |
| --- | --- |
| Send one unicast frame to a receiver that is awake | 96 |
| Send one unicast frame, sender knows when the receiver wakes | 120 |
| Receive one unicast frame | 222 |
| Send one unicast frame, wake time unknown | 1,090 |
| Send one broadcast frame | 1,790 |
| Listen for 1 second | 63,000 |

Listening for one second costs as much as sending about 525 synchronised frames. So the radio must be off most of the time. This is **duty cycling**: the duty cycle is the percentage of time that something is on. Note also that a broadcast costs about 15 times a synchronised unicast, because the sender must keep going until every neighbour has woken up. Protocols that use multicast freely, as ordinary IPv6 Neighbor Discovery does, are expensive here.

RFC 8352 (section 3.1) names three techniques:

| Technique | How the two sides meet | Who pays |
| --- | --- | --- |
| Channel sampling | The receiver wakes briefly at regular times. The sender transmits a long preamble, or repeats the frame, until the receiver notices | The sender |
| Scheduled transmission | Both sides agree on times in advance. Bluetooth LE works this way | Both, through clock synchronisation |
| Listen after send | The device sleeps, then asks its parent "anything for me?" and listens for a short time | The parent, which must stay awake and buffer |

### Sleep becomes delay

If a device wakes every *T* seconds and a message arrives at a random moment, the wait is between 0 and *T*, and *T*/2 on average. RFC 8352 (section 3.2) points out the second effect: the delay is not just larger but *random*. It also forces the sender to buffer.

Two things follow for upper layers:

- **A retransmission timer that knows nothing about the sleep schedule will fire for no reason.** CoAP first waits a random 2 to 3 seconds for an acknowledgement (RFC 7252, section 4.8). If the peer wakes every 5 seconds, many first timeouts are false. Each false one adds traffic and buffered copies.
- **Uplink and downlink are different services.** A device can send when it likes. The network can reach it only when it listens. A LoRaWAN class A device, for example, listens only in two short windows, by default 1 and 2 seconds after its own transmission (RFC 8376, section 2.1.2). A command to such a device waits until the device next speaks.

### Legal duty cycles

There is a second, unrelated use of the term. Some radio bands limit how long a transmitter may be *on the air*. RFC 8376 (section 2.1.2) gives 1% as the lowest limit for LoRaWAN, in some bands. This limit is not about batteries. After 1 second of sending, the device must stay silent for 99 seconds. Bytes then turn directly into waiting time.

## The links in outline

| Link | Shape | Rate and frame size | IPv6 adaptation |
| --- | --- | --- | --- |
| IEEE 802.15.4 | Star or mesh, short range | Up to 250 kbit/s; 127-byte physical packet in the classic version | 6LoWPAN (RFC 4944, RFC 6282) |
| Bluetooth LE | Star around a central device | 27-byte default unit, 23 left after a 4-byte header | 6LoWPAN compression, fragments handled by Bluetooth (RFC 7668) |
| LoRaWAN | Star, long range, unlicensed bands | EU 868 MHz band: 250 bit/s with 59-byte frames, up to 50 kbit/s with 250-byte frames | SCHC (RFC 9011) |
| NB-IoT | Cellular | Tens of kbit/s | Ordinary IP, optionally ROHC; SCHC profile in RFC 9391 |

The figures come from RFC 4944, RFC 7668 and RFC 8376 (2018). LoRaWAN and NB-IoT belong to the family called **LPWAN** (Low-Power Wide Area Network): long range, very low rate, small devices.

**IEEE 802.15.4** gives each device a 64-bit extended address, and optionally a 16-bit short address that is valid only inside its own network. A network is called a PAN (Personal Area Network) and has a PAN identifier. There is no native multicast, so IPv6 multicast becomes link broadcast (RFC 4944, section 3). Later versions add **TSCH** (Time-Slotted Channel Hopping), in which time is cut into slots and every transmission has a slot and a channel. The IETF architecture that puts IPv6 on it is 6TiSCH (RFC 9030).

**Bluetooth LE** links are scheduled. The central device sets a connection interval between 7.5 ms and 4 s, and the peripheral may skip a number of these meetings (RFC 8352, section 3.6.2). RFC 7668 runs IPv6 over a Bluetooth channel. It requires the RFC 6282 header compression, and it does *not* use 6LoWPAN fragmentation, because the Bluetooth layer already splits and rejoins packets. The base document describes a star; RFC 9159 extends it to a mesh.

### Thread and Matter

These two names appear together, but they sit at different layers.

- **Thread** is a networking protocol for low-power devices. The Thread Group describes it as an open IPv6-based protocol built on the IEEE 802.15.4 radio. OpenThread, an open-source implementation, lists IPv6, 6LoWPAN, 802.15.4 with link security, Mesh Link Establishment and mesh routing, and says that it implements the Thread 1.4.0 specification. A *sleepy end device* keeps its radio off and polls its parent for messages. A *border router* connects the mesh to other networks.
- **Matter** is an application-layer standard for smart home devices from the Connectivity Standards Alliance. Its open-source project calls it a universal IPv6-based protocol, running over Thread and Wi-Fi among others. The project handbook lists version 1.6.0 (June 2026) as the latest.

All of these pages were read on 2026-12-24. The full specifications were not read for this file, so check them before you rely on any detail.

## 6LoWPAN: IPv6 over tiny frames

**6LoWPAN** (IPv6 over Low-Power Wireless Personal Area Networks) is an adaptation layer. It sits between the link and IPv6 and does two jobs: compress headers and split packets.

### Why a layer is needed

RFC 4944 (section 4) does the sum for the worst case:

```text
127   maximum physical packet
-25   maximum frame overhead
---
102
-21   link security, largest option
---
 81   left for everything above
-40   IPv6 header
- 8   UDP header
---
 33   left for the application
```

IPv6 requires every link to carry 1280-byte packets, so the layer must also fragment.

### Dispatch: the first byte says what follows

Each frame payload begins with a header type, encoded in a variable number of leading bits:

| First bits | Meaning | Source |
| --- | --- | --- |
| `00` | Not 6LoWPAN; discard | RFC 4944, section 5.1 |
| `01 000001` | Uncompressed IPv6 header follows | RFC 4944, section 5.1 |
| `011` | Compressed IPv6 header (LOWPAN_IPHC) | RFC 6282, section 5 |
| `10` | Mesh header, for forwarding below IP | RFC 4944, section 5.2 |
| `11 000` | First fragment | RFC 4944, section 5.3 |
| `11 100` | Later fragment | RFC 4944, section 5.3 |

The most common case, a compressed header, gets the shortest code and spends the remaining 5 bits of the byte on useful fields. The older compression formats in RFC 4944 (HC1 and HC2) are no longer recommended (RFC 6282, section 2).

### IPHC: compressing the IPv6 header

The base encoding is 16 bits (RFC 6282, section 3.1.1):

```text
  0   1   2   3   4   5   6   7   8   9  10  11  12  13  14  15
+---+---+---+---+---+---+---+---+---+---+---+---+---+---+---+---+
| 0 | 1 | 1 |  TF   |NH | HLIM  |CID|SAC|  SAM  | M |DAC|  DAM  |
+---+---+---+---+---+---+---+---+---+---+---+---+---+---+---+---+
```

| Field | Bits | Meaning |
| --- | --- | --- |
| TF | 2 | How much of Traffic Class and Flow Label is sent: `00` 4 bytes, `01` 3 bytes, `10` 1 byte, `11` nothing (both are zero) |
| NH | 1 | 1 means that the next header is compressed too |
| HLIM | 2 | `00` Hop Limit sent; `01`, `10`, `11` mean 1, 64, 255 |
| CID | 1 | 1 means that an extra byte names the two contexts |
| SAC, DAC | 1 each | Source and destination address: 0 stateless, 1 uses a shared context |
| SAM, DAM | 2 each | For unicast: `01` 64 bits sent, `10` 16 bits sent, `11` nothing sent. `00` is a special case (the full address when stateless) |
| M | 1 | Destination is multicast |

Version is never sent. Payload Length is never sent either, because the link already knows the frame length. Three sources of knowledge do the rest:

1. **Common values.** Zero flow label, hop limit 64 and similar cost only a code.
2. **The layer below.** If the interface identifier was built from the link address, the receiver can rebuild it from the frame header.
3. **Shared context.** Up to 16 prefixes are known to the whole network and named by a 4-bit number. Routers distribute them in Router Advertisements with the 6LoWPAN Context Option (RFC 6775, section 4.2).

Contexts have a life cycle. The option has a C flag. When C is 0, a node must not *compress* with that context but should still *decompress* with it. A new context can therefore be announced everywhere before anyone uses it, and an old one can be retired safely. This two-phase change is worth copying in any protocol with shared state.

UDP is compressed by a one-byte code (NHC, next header compression): `11110`, then C for the checksum and two bits for the ports. The UDP length is never sent. Two ports from the range 0xf0b0 to 0xf0bf shrink to one byte in total. The checksum may be left out only if an upper layer authorises it and another integrity check protects the same data (section 4.3.2).

| Situation | IPv6 header | How |
| --- | --- | --- |
| Link-local, one hop, common values | 2 bytes | Both addresses come from the frame |
| Routed, 16-bit addresses with context 0 | 7 bytes | Encoding 2, hop limit 1, two 2-byte addresses |
| To an internet server, prefix known | 11 bytes | Encoding 2, context 1, 8-byte server identifier |
| Uncompressed | 41 bytes | Dispatch byte and 40-byte header |

The first two rows are stated in RFC 6282 section 3. The third is worked out below.

> [!warning] The flow label can undo your compression
> IPHC assumes that the flow label is normally zero. Linux generates flow labels by default, which adds 3 bytes to every compressed packet. See the table in `### Where standards and implementations differ`.

### Fragmentation, and why to avoid it

The first fragment carries a 4-byte header and later ones 5 bytes: an 11-bit `datagram_size`, a 16-bit `datagram_tag` and, from the second on, an 8-bit offset in units of 8 bytes. Size and offset refer to the *uncompressed* packet. The size is repeated in every fragment, so that the receiver can allocate the buffer even if fragments arrive out of order.

This was simple, and it had three costs:

- **No recovery.** One lost fragment loses the packet, and the buffer stays occupied until the timeout, at most 60 seconds (RFC 4944, section 5.3).
- **Few buffers.** RFC 8930 (section 4.2) says that typical nodes have memory for only 1 to 3 reassembly buffers of 1280 bytes. A fourth sender finds none free.
- **Delay at every hop.** In a routed mesh, each router reassembles the packet, routes it, and splits it again.

RFC 8930 lets a router forward fragments one by one, with a small table entry in place of a whole buffer. RFC 8931 adds selective recovery with a 32-bit bitmap, a congestion flag and a way to abort. It expects a managed, homogeneous network, and says that moving to it needs a flag day.

### Neighbor Discovery without multicast

Ordinary IPv6 Neighbor Discovery ([[05 - ARP and Neighbor Discovery]]) assumes that all nodes are awake and hear multicast. RFC 6775 reverses the direction. The host starts everything: it asks for a Router Advertisement when it needs one, then *registers* its address with the router for a lifetime that it chooses. The router keeps the entry while the host sleeps, up to about 45 days, and address resolution by multicast disappears for hosts. RFC 8505 extends the registration, among other things with a sequence counter for devices that move.

The pattern generalises: replace "ask everyone when needed" with "register once, with an expiry".

## SCHC: rules instead of headers

**SCHC** (Static Context Header Compression and fragmentation, RFC 8724) was made for LPWANs, where even an 11-byte header is too large. It uses one fact: such a device runs one or two known applications, so its traffic is predictable.

Both ends store the same set of **rules**. A rule lists every header field, with three key columns:

| Column | Question | Values |
| --- | --- | --- |
| Target Value | What do we expect? | A value or a list |
| Matching Operator | Does the packet fit? | `equal`, `ignore`, `MSB(x)`, `match-mapping` |
| Action | What do we send? | `not-sent`, `value-sent`, `mapping-sent` (an index), `LSB` (the last bits), `compute-*`, `DevIID`, `AppIID` |

The compressor finds a rule in which every field matches. It sends the rule number and the **residue**, which is whatever bits the actions left over. Fields are packed bit by bit. If no rule matches, the whole header is sent under a rule number reserved for that purpose.

```mermaid
flowchart LR
  A["Device: IPv6 + UDP + CoAP"] --> B["SCHC compressor, rule set of this device"]
  B -->|"RuleID + residue + payload"| C["LPWAN radio and gateway"]
  C --> D["SCHC decompressor, same rule set"]
  D --> E["Normal IPv6 packet to the server"]
```

Three properties set it apart:

- **It is static.** Contexts are not synchronised in-band, which saves traffic and means that a lost packet never damages the next one (section 7).
- **It is per device.** The network finds the rule set by the link address of the device, so rule numbers can be very short. On LoRaWAN the 8-bit rule number travels in the port field, which existed already (RFC 9011, section 5.1).
- **It crosses layers.** One rule can cover IPv6, UDP and CoAP together. RFC 8824 defines the CoAP part.

The price is provisioning. RFC 8724 leaves the way that rules reach both ends out of scope. RFC 9363 gives a YANG data model for them, so a management system can describe them. If the rule sets differ, the result is wrong.

> [!warning] A wrong rule can produce a valid-looking packet
> With `ignore` plus `not-sent`, the receiver fills in the expected value whatever the real one was (RFC 8724, sections 7.4.3 and 12.1.3). If the UDP checksum is also recomputed at the far end, that checksum will match the wrong packet. Send the checksum, or protect the message end to end.

SCHC also defines fragmentation with three modes: no acknowledgement, always acknowledge, and acknowledge on error. The timers show how different this world is. For LoRaWAN uplinks, the recommended default for the retransmission and inactivity timers is **12 hours** (RFC 9011, section 5.6.2), against 60 seconds for IPv6 reassembly.

## ROHC: learning from the previous packet

**ROHC** (Robust Header Compression, framework in RFC 5795) solves an older problem: voice over cellular links, where a small voice sample sits behind 40 bytes or more of IP, UDP and RTP headers. It works on *flows*. The compressor first sends a full header. After that it sends only what changed, often just the last bits of a sequence number from which the other fields can be derived.

This gives very small headers for steady traffic: RFC 8376 (section 4.5) reports 2 to 7 bytes at the highest compression level, usually averaging 3 to 4. The hard part is loss. If the decompressor misses an update, its context is damaged and later packets fail too. An earlier scheme, CRTP, was found to double the number of lost packets (RFC 5795, section 3.2). ROHC therefore adds small checksums over the *original* header to verify each decompression, encodings that survive several losses in a row, and optional feedback to request a refresh.

| | 6LoWPAN IPHC | SCHC | ROHC |
| --- | --- | --- | --- |
| Shared knowledge | Common values, link header, up to 16 prefixes | Full rules per device | Learned from earlier packets of the flow |
| Set up by | Router Advertisements | Provisioning, out of scope | The first packets |
| State changes with each packet | No | No | Yes |
| Effect of one lost packet | That packet only | That packet only | Possibly later packets, until repair |
| First packet of a flow | Compressed | Compressed | Full header |
| Best for | A mesh of varied nodes | Few, predictable flows | Long steady flows, such as voice |

A sensor that sends one packet per hour never leaves the expensive start-up phase of a learned scheme. That is why LPWANs needed something else.

## RPL and Trickle: routing on a small budget

In a mesh, someone must route. OSPF ([[11 - Routing Inside a Network - OSPF, IS-IS and BFD]]) gives every router a full map and floods every change. On lossy radio, links change constantly, and small nodes cannot store the map.

**RPL** (Routing Protocol for Low-Power and Lossy Networks, RFC 6550) starts from the traffic pattern: most data flows to a border router. It builds a **DODAG** (Destination-Oriented Directed Acyclic Graph), which is a tree-like graph pointing at the root, in which a node may have several possible parents. Its messages are ICMPv6 type 155:

| Message | Direction | Purpose |
| --- | --- | --- |
| DIO | Down from the root, link by link | "Here is the graph, and here is my Rank" |
| DIS | From a node that wants to join | "Please send me a DIO" |
| DAO | Up | "This address can be reached through me" |

**Rank** is a 16-bit number that expresses a node's position. It must increase away from the root, which prevents loops. How Rank is computed from link measurements is left to an *objective function*, so the routing goal can change without changing the protocol.

Downward routes exist in two forms (section 3.3). In **storing** mode every router keeps a table. In **non-storing** mode only the root does, and it writes the whole path into each packet going down. This moves the cost from memory in every node to bytes in every downward packet. RFC 8138 compresses those routing headers.

Two ideas are useful far outside this field.

**Validate with data.** RPL does not chase every link change. Data packets carry the sender's Rank and a direction flag. If a packet meant to go up arrives from a node with a *lower* Rank, something is inconsistent. One such event is tolerated and marked; at the second the packet is dropped and the timer resets (section 11.2.2.2). Repair costs nothing until there is traffic that needs the route.

**Trickle** (RFC 6206) decides when to send control messages:

1. Take an interval *I*, starting near a minimum. Pick a random time in its second half.
2. While waiting, count neighbours that say the same as you would.
3. At the chosen time, send only if the count is below a constant *k*.
4. At the end, double *I*, up to a maximum.
5. If you hear something inconsistent, go back to the minimum.

In a stable network the traffic fades to almost nothing. In a dense network most nodes stay silent, because others have already spoken. After a change, news spreads at the fast rate. RPL's defaults run from 8 ms to about 2.3 hours, with *k* = 10 (RFC 6550, section 17).

> [!warning] Resets are a weak point
> RFC 6206 (section 8) warns that an attacker who can trigger resets makes nodes transmit more, which shortens their life. Authenticate whatever is allowed to reset the timer.

## Security at low byte cost

General cryptography is in [[25 - Cryptography for Protocol Designers]], and TLS and DTLS are in [[26 - TLS 1.3, Certificates and DTLS]]. The question here is what protection costs per message and per handshake.

### OSCORE: protect the object, not the channel

**OSCORE** (Object Security for Constrained RESTful Environments, RFC 8613) encrypts a CoAP message *inside* CoAP. The real method, path and payload go into the ciphertext. A normal CoAP header stays outside, with the generic code POST (section 4.2). A CoAP proxy can therefore still forward and retransmit the message without being able to read it. With DTLS, each proxy would end the security session and see everything.

It is small for three reasons:

- The nonce is not sent. Both sides build it from a stored value, the sender's identifier and a sequence number (section 5.2).
- Only the needed bytes of the sequence number are sent, from 1 to 5.
- A response normally sends neither. It is tied to the request, and may reuse the nonce of the request under a different key.

The default algorithm, AES-CCM-16-64-128, uses an 8-byte authentication tag rather than 16. This is a deliberate trade of forgery resistance for bytes.

> [!warning] The sequence number must survive a reboot
> If a device loses its counter in RAM and starts again at zero with the same key, it reuses nonces, which breaks the encryption. RFC 8613 section 7.5 forbids reuse of an old number and lists the ways to recover, such as careful use of flash memory or a new key exchange.

### EDHOC: a key exchange in about a hundred bytes

OSCORE needs a shared secret. **EDHOC** (Ephemeral Diffie-Hellman Over COSE, RFC 9528) creates one, with mutual authentication and forward secrecy, in three messages. COSE is the CBOR format for signed and encrypted objects.

The table gives example sizes. The EDHOC figures are in RFC 9528, section 1.2. The DTLS figures come from draft-ietf-iotops-security-protocol-comparison-09 (June 2025), an expired draft, and assume a connection ID and P-256 with ECDSA signatures.

| Handshake | Message 1 | Message 2 | Message 3 | Total bytes |
| --- | --- | --- | --- | --- |
| EDHOC, static Diffie-Hellman keys, short key identifier | 37 | 45 | 19 | 101 |
| EDHOC, signature keys, short key identifier | 37 | 102 | 77 | 216 |
| DTLS 1.3, raw public keys | 185 | 454 | 255 | 894 |

The savings come from choices any designer can make: refer to credentials by a short name instead of sending them; agree on the method in advance instead of negotiating it; authenticate by Diffie-Hellman instead of a 64-byte signature; allow one-byte identifiers.

These sizes depend on elliptic curves. RFC 9528 (section 9.4) says that the data sizes of current post-quantum algorithms would be a problem in many constrained systems.

### DTLS with connection IDs

DTLS normally finds a session by the peer's address and port. A device that sleeps for an hour often returns with a new port, because the NAT (network address translator) mapping expired. Without help, the server does not recognise it, and a new handshake is needed. RFC 9146 names sleeping devices as a reason for the **connection ID** in DTLS 1.2. DTLS 1.3 has it in the base protocol (RFC 9147, section 9).

The ID lets the server find the keys. It does not prove that the new address is genuine. RFC 9146 (section 6) allows the peer address to be replaced only if the record is authentic, is newer than all others, and there is a strategy to check that the new address works. RFC 9853 supplies such a check.

Overhead per record, derived from the formats, with an 8-byte tag:

| Protection | Sum | Bytes |
| --- | --- | --- |
| DTLS 1.2 | header 13 + explicit nonce 8 + tag 8 | 29 |
| DTLS 1.3, smallest header | flags 1 + sequence 1 + inner type 1 + tag 8 | 11 |
| DTLS 1.3 with a 1-byte connection ID | as above + 1 | 12 |
| OSCORE request, 1-byte identifier | worked out below | 14 |

So DTLS 1.3 is not larger per record than OSCORE. The difference is in the handshake and in what proxies can see.

## Worked examples

> [!info] Illustrative
> The packets were built offline with scapy and Python, with documentation addresses and an invented sensor. Nothing was sent or captured. The compressed forms were encoded by hand-written code that follows RFC 6282. OSCORE and SCHC results are length calculations, not captured bytes. Air times count only the listed bytes at the nominal bit rate. Real frames add preambles and link headers, so real times are longer.

### 1. One sensor reading, uncompressed

A sensor sends the value 22.5 to a server with a CoAP POST to the path `t`. The message is 13 bytes:

```text
51            version 1, Non-confirmable, token length 1
02            code 0.02 = POST
7d 34         message ID
71            token
b1 74         option 11 (Uri-Path), length 1: "t"
11 3c         option 12 (Content-Format), length 1: 60 = CBOR
ff            payload marker
f9 4d a0      CBOR half-precision float 22.5
```

With 8 bytes of UDP and 40 of IPv6, that is 61 bytes to carry 3 bytes of data:

```text
60 00 00 00 00 15 11 40                            version, length 21, UDP, hop limit 64
20 01 0d b8 00 0a 00 00 00 00 00 ff fe 00 00 01    source 2001:db8:a::ff:fe00:1
20 01 0d b8 00 01 00 00 00 00 00 00 00 00 00 10    destination 2001:db8:1::10
16 33 16 33 00 15 ee 88                            ports 5683 and 5683, length 21, checksum
51 02 7d 34 71 b1 74 11 3c ff f9 4d a0             CoAP
```

### 2. The same packet in 6LoWPAN

The network has context 0 = `2001:db8:a::/64` (its own prefix) and context 1 = `2001:db8:1::/64` (the server's). The sensor's 802.15.4 short address is 0x0001, so its interface identifier `0000:00ff:fe00:0001` follows from the frame.

```text
7e f5         IPHC encoding
01            contexts: source 0, destination 1
00 00 00 00 00 00 00 10    last 64 bits of the destination
f0            UDP, checksum sent, both ports sent
16 33 16 33   ports
ee 88         checksum
51 02 ...     CoAP, 13 bytes, unchanged
```

Decode the two encoding bytes:

```text
7e = 011 11 1 10     prefix 011, TF 11, NH 1, HLIM 10
     TF 11   traffic class and flow label are zero
     NH 1    next header compressed
     HLIM 10 hop limit 64
f5 = 1 1 11 0 1 01   CID 1, SAC 1, SAM 11, M 0, DAC 1, DAM 01
     SAC 1, SAM 11   source from context and frame: 0 bytes
     DAC 1, DAM 01   destination prefix from context, 8 bytes sent
```

IPv6 takes 2 + 1 + 8 = 11 bytes and UDP takes 1 + 4 + 2 = 7. The 48 bytes became 18, and the packet is 18 + 13 = 31 bytes. If the network used a 128-bit context for that one server, the 8 bytes would go too, and the headers would take 10.

### 3. The same packet with SCHC

Suppose a rule was provisioned for exactly this flow. Everything constant is `not-sent`: addresses, ports, CoAP type and code, path and content format. The lengths are computed. What remains:

| Item | Bits |
| --- | --- |
| Rule number | 8 |
| Message ID, last 4 bits | 4 |
| Token, last 3 bits | 3 |
| UDP checksum, sent for safety | 16 |
| Payload | 24 |
| Sum | 55, padded to 56 = **7 bytes** |

The payload marker is not needed, since the rule says where the header ends. Notice what the rule imposes on the application: the message ID may use only 16 values, and the token only 8. CoAP requires a sender not to reuse a message ID with the same peer within EXCHANGE_LIFETIME, 247 seconds by default. So this rule limits the device to 16 messages in 247 seconds. **Compression choices become protocol limits.**

### 4. The whole budget, with and without OSCORE

With OSCORE, the CoAP message grows from 13 to 27 bytes:

```text
outer   header 4 + token 1                                   5
        OSCORE option: header 1 + flags 1 + sequence 1 + id 1    4
        payload marker                                       1
inner   code 1 + path 2 + format 2 + marker 1 + data 3       9   (encrypted)
tag                                                          8
                                                            --
                                                            27
```

The added cost is 14 bytes: 8 for the tag, 4 for the option, and 2 because a code and a marker now appear both inside and outside.

For SCHC over OSCORE, one rule compresses the inner message *before* encryption and another compresses the outer one after it (RFC 8824, section 7.2). The inner part is 1 byte of rule number and 3 of data, plus the 8-byte tag: 12 bytes. The outer part is rule number 8 bits, message ID 4, token 3, sequence number 4 and checksum 16: 35 bits. In total 35 + 96 = 131 bits, or 17 bytes.

| One reading of 3 bytes | IPv6 + UDP | CoAP and security | Total | Time at 250 bit/s | Shortest period at 1% duty cycle |
| --- | --- | --- | --- | --- | --- |
| Uncompressed | 48 | 13 | 61 | 1.95 s | 195 s |
| 6LoWPAN | 18 | 13 | 31 | 0.99 s | 99 s |
| SCHC | All headers become 4 bytes | | 7 | 0.22 s | 22 s |
| Uncompressed, OSCORE | 48 | 27 | 75 | 2.40 s | 240 s |
| 6LoWPAN, OSCORE | 18 | 27 | 45 | 1.44 s | 144 s |
| SCHC, OSCORE | All headers and the tag become 14 bytes | | 17 | 0.54 s | 54 s |

The time columns use one slow link for every row, only to compare the schemes. 6LoWPAN is normally used on 802.15.4 at up to 250 kbit/s, not on LoRaWAN. The 75-byte form would not even fit into the 59-byte frame of that LoRaWAN data rate.

In the last row 8 of 17 bytes are the authentication tag. Once headers are gone, **security is the largest part of the packet**, and it cannot be compressed, because ciphertext looks random.

### 5. What fits into one 802.15.4 frame

Take short addresses, one PAN identifier, link security with a 1-byte key index, and a 4-byte tag:

```text
frame control 2 + sequence 1 + PAN 2 + destination 2 + source 2 =  9
security header: control 1 + counter 4 + key index 1            =  6
link tag                                                        =  4
frame check sequence                                            =  2
                                                                  --
                                                                  21
127 - 21 = 106 bytes for 6LoWPAN
```

The 45-byte compressed OSCORE message fits with 61 bytes to spare.

### 6. What a full-size packet costs

Send one 1280-byte IPv6 UDP packet with 106 bytes of room per frame and the 18-byte compressed headers from example 2.

- First fragment: 106 - 4 = 102 bytes, of which 18 are compressed headers that stand for 48. It covers 102 - 18 + 48 = 132 bytes of the original, rounded down to a multiple of 8: **128**.
- Later fragments: 106 - 5 = 101, rounded down to **96**.
- (1280 - 128) / 96 = 12, so there are **13 frames**.

If 1% of frames are still lost after link retries, the packet survives one hop with probability 0.99^13 = 0.878. Over 4 hops that is 0.99^52 = 0.593. Four packets in ten are lost, although each frame has a 99% chance. This is why RFC 8931 added recovery of single fragments, and why constrained applications keep messages inside one frame.

### 7. A handshake under a duty cycle

Count only what the device itself sends, as client, at 250 bit/s with a 1% limit:

| Handshake | Device sends | On the air | Time needed under the limit |
| --- | --- | --- | --- |
| DTLS 1.3, raw public keys | 185 + 255 = 440 bytes | 14.1 s | 1,408 s, about 23 minutes |
| EDHOC, static keys | 37 + 19 = 56 bytes | 1.8 s | 179 s, about 3 minutes |

Lower-layer headers would add to both.

### 8. Listening against sending

Use the figures from RFC 8352 and an assumed battery of 10,000 J.

- Radio always listening: 10,000 / 0.063 = 158,730 s, or **1.8 days**.
- Listening 1% of the time: **184 days**.
- Sending one synchronised frame every minute costs 120 microjoules x 1,440 = 0.17 J per day. Listening all day costs 5,443 J.

The sending is almost free. The *waiting* is what must be designed away.

## Design lessons

1. **Find out which resource is scarce, and count in that unit.**
   - *Trade-off:* a design that saves bytes may cost memory or computing time.
   - *Evidence:* ROHC saves the most on steady flows but needs state per flow. RPL's non-storing mode saves memory and spends bytes (RFC 6550, section 3.3).
2. **Design the header so that it can be compressed.** Make fields constant, derivable, or slowly counting. Avoid random values where they are not needed.
   - *Trade-off:* random identifiers protect privacy and resist guessing. RFC 8065 explains why interface identifiers should not simply be the link address, and that costs bytes.
   - *Evidence:* a non-zero flow label alone adds 3 bytes in IPHC (RFC 6282, section 3.1.1).
3. **Never send what the layer below already knows.**
   - *Trade-off:* you now depend on that layer. A relay that changes link addresses changes the meaning of your packet.
   - *Evidence:* IPHC omits both lengths always, and addresses only when they match the frame (RFC 6282, section 3.2.2).
4. **Choose static context for rare packets and learned context for steady flows.**
   - *Trade-off:* static context needs provisioning; learned context needs repair after loss.
   - *Evidence:* RFC 8724 section 7 gives saved synchronisation traffic as its reason. RFC 5795 section 3.2 reports that CRTP doubled the packet loss.
5. **Change shared state in two phases.** Teach every receiver first, and only then let senders use it.
   - *Trade-off:* changes take longer.
   - *Evidence:* the C flag and the 300-second MIN_CONTEXT_CHANGE_DELAY in RFC 6775 (sections 4.2 and 9).
6. **Let the sleeping side start every exchange, and give every registration an expiry.**
   - *Trade-off:* the server cannot push at once, and someone awake must hold state.
   - *Evidence:* host-initiated registration in RFC 6775; the receive windows of LoRaWAN class A (RFC 8376).
7. **Derive timers from the link, and make them configurable.**
   - *Trade-off:* there is no single default to publish.
   - *Evidence:* RFC 6206 section 5 wants the minimum interval expressed as a multiple of the link latency. SCHC over LoRaWAN uses 12 hours.
8. **Be silent when nothing changes, and loud for a moment when it does.** Trickle gives you this with one timer and one counter.
   - *Trade-off:* a node that missed the news may wait up to the maximum interval, and resets must be authenticated.
   - *Evidence:* RFC 6206, sections 3 and 8.
9. **Budget security first.** The tag is a fixed cost that nothing removes.
   - *Trade-off:* a shorter tag saves bytes and weakens each message. Use only lengths that an analysed algorithm defines.
   - *Evidence:* 8 of 17 bytes in example 4; the 8-byte tag in the OSCORE default (RFC 8613, section 3.2).
10. **Name the peer, not its address.**
    - *Trade-off:* a constant visible name can be tracked. RFC 9146 section 8 therefore steers deployments that care about this to DTLS 1.3, where the ID can be changed.
    - *Evidence:* sleeping devices behind a NAT are the stated reason for RFC 9146 (section 1).
11. **Keep a message inside one frame, and recover pieces if you cannot.**
    - *Trade-off:* the application must split its data.
    - *Evidence:* 41% packet loss from 1% frame loss in example 6; RFC 8931, section 1.

## Failure modes

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Small packets arrive, larger ones never do | A fragment is lost, or the reassembler has no free buffer | Keep messages within one frame; use CoAP block-wise transfer |
| Battery lasts days instead of years | Radio stays in receive mode; keepalives; Trickle resets again and again | Measure radio-on time; lengthen intervals; find the source of the resets |
| Duplicate commands to a sleepy device | Sender's timeout is shorter than the wake interval | Raise the timeout above the interval; make commands idempotent |
| Packets are decoded with a wrong address | Contexts or rules differ between the two ends | Version the rule sets; change them in two phases; send the checksum |
| Device is refused after a reboot | Its OSCORE sequence number was lost, so requests look like replays | Store the counter as RFC 8613 appendix B.1 describes, or run a new key exchange |
| Session dies after each long sleep | The NAT mapping expired | DTLS connection IDs, or OSCORE, which does not identify the peer by address |
| Compressed packets are larger than calculated | Flow label, unusual hop limit or missing context | Inspect the IPHC bits; set the flow label to zero |
| Mesh is quiet for a long time, then a new node cannot join quickly | Trickle interval is at its maximum | Let the new node send a DIS, which resets the timer |
| Downward traffic fails in a mesh, upward works | Missing DAO, or a stale route | Check the mode of operation and the DAO state at the root |

## Debugging

Work from the bottom up, and always ask first whether the peer is awake.

1. **Capture on the radio channel**, with a separate sniffer that is always on. A capture on the device misses frames that it slept through.
2. **Look at the first byte** of the frame payload. `0x60` to `0x7f` is IPHC, `0xc0` to `0xc7` a first fragment, `0xe0` to `0xe7` a later one, `0x41` uncompressed IPv6.
3. **Check contexts.** If the decoder shows a wrong prefix, it does not know your contexts. Give the analyser the same prefixes that the network uses.
4. **Compare sizes with a budget** like the one in example 4. One unexpected byte usually has a name: a context byte, a hop limit, or three bytes of flow label.
5. **Count radio-on time**, not only packets.

On a Linux border router, a 6LoWPAN interface is separate from the radio interface beneath it. If the kernel was built with 6LoWPAN debugfs support, the context table appears in a directory `6lowpan` under the debugfs mount (`net/6lowpan/debugfs.c`). Useful settings:

```properties
# 0 disables automatic flow labels, so that IPHC can omit the field
net.ipv6.auto_flowlabels = 0
# memory limit in bytes for 6LoWPAN reassembly (4 MiB is the default)
net.ieee802154.6lowpan.6lowpanfrag_high_thresh = 4194304
```

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
| --- | --- | --- | --- |
| UDP checksum left out | RFC 6282 section 4.3.2 defines it, and section 2 requires compliant nodes to process received packets that use the format | Linux v7.4 always sends the checksum, and rejects packets without it (`net/6lowpan/nhc_udp.c`: "checksum elided currently not supported") | Do not enable the option on devices that talk to a Linux border router |
| Compressed extension headers | RFC 6282 section 4.2 defines codes for them | Linux v7.4 registers the codes without handlers, and drops such packets with a "not implemented" warning (`net/6lowpan/nhc.c`, `nhc_hop.c`, `nhc_routing.c`) | A sender that compresses hop-by-hop or routing headers will not reach a Linux node |
| Flow label | RFC 6282 section 3 assumes that zero is the common case | Linux v7.4 creates flow labels by default (`net.ipv6.auto_flowlabels` is 1, `Documentation/networking/ip-sysctl.rst`) | 3 more bytes per packet from Linux senders, unless you turn it off |
| Trickle minimum interval | RFC 6206 section 5: the default SHOULD be stated in terms of the worst-case link latency | RFC 6550 section 17, another standard, gives a fixed 8 ms | One full 802.15.4 frame takes about 4 ms at 250 kbit/s, without any duty cycling. Set the value for your link |
| RPL | RFC 6550 defines the full protocol | The Linux v7.4 kernel handles RPL source routing headers (`net/ipv6/rpl.c`, `rpl_iptunnel.c`), with acceptance off by default, but does not build the graph | A Linux root needs a routing daemon in user space |

## Checklist

- [ ] The device class, energy class and power strategy are written down (RFC 7228 terms).
- [ ] There is a byte budget for the most common message, layer by layer, including security.
- [ ] The most common message fits into one link frame.
- [ ] Every header field is constant, derivable, or justified.
- [ ] Shared context has a version, a way to change it, and defined behaviour when it is missing.
- [ ] Timers are derived from the wake interval and the link rate.
- [ ] No feature depends on multicast or on reaching a sleeping device at once.
- [ ] Sequence numbers for encryption survive a power loss.
- [ ] The peer is found by an identifier, not by address and port.
- [ ] Control traffic fades out when nothing changes, and its triggers are authenticated.
- [ ] Reassembly buffers are limited, and it is defined what happens when they are full.

## Try it yourself

1. **Compress by hand.** Take the 61-byte packet from example 1 and change the hop limit to 63 and the flow label to 0x12345. Goal: write down the new IPHC bytes and the new length. Observe which change costs more.
2. **A virtual radio.** The Linux kernel includes a simulated 802.15.4 driver, `mac802154_hwsim`. In a virtual machine, put two simulated radios into separate network namespaces with a 6LoWPAN interface on each. Goal: ping with small and large packets and capture on the radio interfaces. Observe the first byte of each frame and the point at which fragments appear.
3. **Trickle in a simulation.** Write a small program with 50 nodes that all hear each other. Goal: plot messages per minute while nothing changes, then change one node's version. Observe the effect of *k* and of the minimum interval.

## Sources

The IEEE 802.15.4 text, the Bluetooth Core specification, and the LoRaWAN, Thread and Matter specifications were not read. Facts about them come from the RFCs, the kernel source and the project pages named here.

**Terms, links and energy**
- RFC 7228, Terminology for Constrained-Node Networks; draft-ietf-iotops-7228bis-10 (Internet-Draft, July 2026, status read 2026-12-24).
- RFC 8352, Energy-Efficient Features of Internet of Things Protocols.
- RFC 8376, Low-Power Wide Area Network (LPWAN) Overview.
- RFC 9030, An Architecture for IPv6 over the Time-Slotted Channel Hopping Mode of IEEE 802.15.4 (6TiSCH).
- RFC 7668, IPv6 over BLUETOOTH(R) Low Energy; RFC 9159, IPv6 Mesh over BLUETOOTH(R) Low Energy Using the Internet Protocol Support Profile (IPSP).

**Adaptation and compression**
- RFC 4944, Transmission of IPv6 Packets over IEEE 802.15.4 Networks; RFC 6282, Compression Format for IPv6 Datagrams over IEEE 802.15.4-Based Networks.
- RFC 6775, Neighbor Discovery Optimization for 6LoWPANs; RFC 8505, Registration Extensions for 6LoWPAN Neighbor Discovery.
- RFC 8065, Privacy Considerations for IPv6 Adaptation-Layer Mechanisms.
- RFC 8930, On Forwarding 6LoWPAN Fragments over a Multi-Hop IPv6 Network; RFC 8931, 6LoWPAN Selective Fragment Recovery.
- RFC 8724, SCHC: Generic Framework for Static Context Header Compression and Fragmentation (updated by RFC 9441); RFC 8824, SCHC for CoAP; RFC 9011, SCHC over LoRaWAN; RFC 9363, A YANG Data Model for SCHC; RFC 9391, SCHC over Narrowband Internet of Things.
- RFC 5795, The RObust Header Compression (ROHC) Framework.

**Routing**
- RFC 6550, RPL: IPv6 Routing Protocol for Low-Power and Lossy Networks; RFC 6206, The Trickle Algorithm; RFC 8138, 6LoWPAN Routing Header.

**Application and security**
- RFC 7252, The Constrained Application Protocol (CoAP).
- RFC 8613, Object Security for Constrained RESTful Environments (OSCORE); RFC 9528, Ephemeral Diffie-Hellman Over COSE (EDHOC).
- RFC 6655, AES-CCM Cipher Suites for Transport Layer Security (TLS); RFC 9146, Connection Identifier for DTLS 1.2; RFC 9147, DTLS 1.3; RFC 9853, Return Routability Check for DTLS 1.2 and 1.3.
- draft-ietf-iotops-security-protocol-comparison-09, Comparison of CoAP Security Protocols (Internet-Draft, June 2025, expired).

**Implementation and project pages**
- Linux v7.4: `net/6lowpan/`, `net/ieee802154/`, `net/ipv6/rpl.c`, `net/ipv6/addrconf.c`, `include/net/ipv6.h`, `Documentation/networking/ip-sysctl.rst`.
- Thread Group, "What is Thread" overview; OpenThread node roles guide; the README files of the GitHub repositories `openthread/openthread` and `project-chip/connectedhomeip`; the Matter handbook specification page. All read 2026-12-24.

## Self-check questions

1. Why can a device with a radio duty cycle of 1% have a much longer battery life even if it sends exactly the same data?
2. In the IPHC bytes `7e f5`, which bits say that no source address is sent, and where does the receiver get it?
3. Why does a lost packet damage later packets in ROHC but not in SCHC?
4. A SCHC rule sends only the last 4 bits of the CoAP message ID. What new limit does the application now have?
5. What does Trickle do when all neighbours agree, and what makes it speed up again?
6. Why can a CoAP proxy forward an OSCORE message, although it cannot read it?
7. A 1280-byte packet becomes 13 frames. Why is its loss rate far above the frame loss rate, and which RFC addresses this?
8. Why does compressing headers further help less and less once messages are encrypted?

> [!success]- Answers
> 1. Listening costs far more than sending. In the RFC 8352 figures, one second of listening equals about 525 synchronised frames. Turning the radio off removes the largest cost.
> 2. SAC = 1 and SAM = 11 in the second byte. The prefix comes from context 0, named in the context byte, and the interface identifier from the 802.15.4 source address of the frame.
> 3. ROHC decodes each header with the help of earlier ones, so a missed update leaves a wrong context until it is repaired. SCHC rules never change with the traffic, so each packet stands alone.
> 4. Only 16 message IDs are available. They must not be reused with the same peer within EXCHANGE_LIFETIME, so at most 16 messages may be sent in 247 seconds.
> 5. It doubles the interval up to a maximum and suppresses its own message if it has heard at least *k* consistent ones. An inconsistent message, or an event that the protocol defines, resets the interval to the minimum.
> 6. OSCORE leaves an ordinary CoAP header with message ID, token and a generic code outside. Only the real code, the protected options and the payload are encrypted.
> 7. All 13 frames must arrive, on every hop. With 1% frame loss, 12% of packets are lost per hop. RFC 8931 lets the receiver report which fragments arrived, so that only the missing ones are sent again.
> 8. The authentication tag and the ciphertext cannot be compressed. In example 4 the tag alone is 8 of 17 bytes.

**Next:** [[46 - Datacenter Transports]]
