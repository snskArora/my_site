#networking #l4

# UDP and Datagram Transport

> [!abstract] What you will learn
> - What the 8-byte UDP header carries, and what each field costs and buys.
> - How the checksum works byte by byte, why it covers IP addresses, and when it may be zero in IPv4 and IPv6.
> - How a host picks the receiving socket, and what "connecting" a UDP socket really does.
> - How large a datagram should be, and why the 65,507-byte maximum is not a usable size.
> - What UDP leaves to you, and the rules RFC 8085 sets for doing that work safely.
> - How UDP behaves with broadcast, multicast and anycast, and how unsafe protocols become traffic amplifiers.
> - Where Linux queues and drops received datagrams, and which counter records each drop.
> - What UDP's history (UDP-Lite, UDP Options, QUIC) teaches someone designing a new protocol.

## Summary

The User Datagram Protocol (UDP) adds two things to the Internet Protocol (IP): port numbers, so that many applications can share one address, and a checksum, so that damaged or misdelivered data is usually rejected. RFC 1122 calls it "almost a null protocol" (section 4.1.1). There is no handshake, no acknowledgement, no ordering, no flow control and no congestion control. Each send produces one message, and each message arrives whole, or not at all, possibly late, possibly twice.

That emptiness is why UDP matters to a protocol designer. New IP protocol numbers often fail to cross the internet, because many middleboxes (devices on the path that do more than forward packets, such as address translators and firewalls) understand only TCP and UDP. UDP is therefore the usual base for new transports, and [[24 - QUIC]] is the best-known example. The price is that everything UDP lacks becomes your responsibility. RFC 8085, the current best practice for UDP use, is effectively the list of obligations you take on.

| Property | UDP | Consequence for you |
|---|---|---|
| Setup | None | First message can carry data, but the sender's address is unproven |
| Unit | Message, boundaries kept | No stream parsing, but you must choose a size that fits the path |
| Loss, duplication, reordering | All possible, none reported | Add identifiers, timers and retransmission if you need them |
| Rate control | None | You must control your rate |
| Integrity | 16-bit checksum | Catches many accidents, stops no attacker |
| Privacy and authentication | None | Use DTLS, QUIC, IPsec or another reviewed design |

## The header

RFC 768 defines the whole protocol in three pages. All fields are 16 bits, in network byte order (most significant byte first).

```text
 0      7 8     15 16    23 24    31
+--------+--------+--------+--------+
|   Source Port   |Destination Port |
+--------+--------+--------+--------+
|     Length      |    Checksum     |
+--------+--------+--------+--------+
|          data bytes ...
```

| Field | Bits | Meaning |
|---|---|---|
| Source Port | 16 | Port a reply should go to. RFC 768 makes it optional, with zero meaning "not used". RFC 8085 section 5.1 now says a sender SHOULD NOT use zero |
| Destination Port | 16 | Selects the receiver, within the context of the destination address |
| Length | 16 | Header plus data in bytes, so the minimum is 8 |
| Checksum | 16 | One's complement checksum over a pseudo-header, the UDP header and the data |

In IP, UDP is protocol number 17.

### The Length field is redundant, and that turned out to be useful

IP already tells the receiver how long its payload is. TCP derives its data length from that. UDP carries its own Length anyway, and RFC 9868 section 4 notes that the real reason is unknown. When the two lengths agree, the field adds nothing. When the UDP Length is smaller, some bytes are left between the end of the UDP data and the end of the IP packet. RFC 9868 calls this the **surplus area**, and 45 years after RFC 768 it became UDP's only place for extensions (see "UDP Options" below).

## The checksum

### What it covers

The checksum is the Internet checksum explained in [[02 - Bits, Signals and the Physical Link]]: add the data as 16-bit words, fold any carry back into the low 16 bits, and take the complement. An odd-length message is padded with a zero byte for the calculation only. The padding is not sent.

Before the UDP header, both ends also add a **pseudo-header**: fields that belong to IP and are not transmitted a second time.

| Pseudo-header field | IPv4 (RFC 768) | IPv6 (RFC 8200, section 8.1) |
|---|---|---|
| Source address | 32 bits | 128 bits |
| Destination address | 32 bits | 128 bits |
| Zero padding | 8 bits | 24 bits |
| Protocol or Next Header | 8 bits (17) | 8 bits (17) |
| UDP length | 16 bits | 32 bits |
| Total | 12 bytes | 40 bytes |

The pseudo-header protects against misdelivery. If a router or a faulty memory chip changes the destination address, the packet reaches the wrong host, but the checksum there almost always fails. In IPv6 this matters more, because the IPv6 header has no checksum of its own.

The cost is a layering violation with long consequences. A network address translator (NAT) that rewrites an address or port must also repair the UDP checksum, even though it did not touch the data. See [[13 - NAT, Firewalls and Middleboxes]].

### Zero is a special value

A transmitted checksum of zero means "the sender did not compute one". If the calculation really yields zero, the sender transmits 0xFFFF instead, which is the same number in one's complement arithmetic.

| Situation | IPv4 | IPv6 |
|---|---|---|
| Sender omits the checksum | Allowed. Hosts MUST default to checksums on (RFC 1122, 4.1.3.4) | Not allowed by default. The checksum must be computed (RFC 8200, 8.1) |
| Receiver sees zero | Accepts it, and MAY offer an option to discard | Must discard, and should log the error |
| Receiver sees a wrong non-zero value | MUST silently discard | Discards |
| Exception | None needed | Tunnels may enable zero-checksum mode for specific ports (RFC 6935, RFC 6936) |

The IPv6 exception exists because some tunnel endpoints are routers that cannot see the whole payload at line rate, and so cannot compute a checksum over it. RFC 6936 attaches conditions: the mode is enabled per port and never for a whole host, the default remains to discard, and corrupted headers must not cause the protocol to build up wrong state. A tunnel that carries something other than IP packets needs its own integrity check, unless the inner protocol was designed for a lower layer without one. See [[14 - Tunnels and Overlays]].

> [!warning] A zero IPv6 checksum may not survive the path
> A middlebox that validates or updates the checksum according to the older rule will drop these datagrams. RFC 8085 section 3.4.1 requires applications for the general internet to have a safe way to fall back to a real checksum when the path changes.

### How much protection it gives

The checksum is weak. Swapping two 16-bit words does not change the sum, and an attacker can simply recompute it. Yet it is not redundant with the Ethernet frame check, because corruption also happens inside routers and hosts, between the points where frame checks apply. RFC 6936 section 3.1 records reports from 2009 of UDP datagrams over IPv4 arriving with bad checksums at rates up to 1.39E-4 on some paths and close to zero on others.

**Documented:** RFC 8085 section 3.4 tells applications to add a stronger check, such as a cyclic redundancy check (CRC) or a cryptographic hash, where data integrity matters. A protocol that authenticates every packet with modern encryption already has one ([[25 - Cryptography for Protocol Designers]]).

## Ports and demultiplexing

Demultiplexing is choosing the right receiver for an arriving packet. A port has a meaning only together with an address and a protocol: UDP port 5000 and TCP port 5000 are unrelated.

RFC 6335 section 6 divides the port space.

| Range | Name | Assignment |
|---|---|---|
| 0-1023 | System (well-known) ports | By the Internet Assigned Numbers Authority (IANA) |
| 1024-49151 | User (registered) ports | By IANA |
| 49152-65535 | Dynamic (private, ephemeral) ports | Never assigned |

The operating system picks the source port when the application does not. **Documented:** RFC 8085 section 5.1 asks for a randomised source port, because an attacker who cannot see the traffic must guess it before a forged reply is accepted. A 16-bit port is a small secret, so treat it as one layer and not as authentication.

### How Linux finds the socket

A UDP socket may be bound to a specific address or to the wildcard address, and it may or may not have a fixed peer. Several sockets can match one datagram. Linux prefers the most specific match (`net/ipv4/udp.c`, `__udp4_lib_lookup` and `compute_score`).

1. A connected socket whose four values (both addresses, both ports) match.
2. A socket bound to the exact destination address and port. An eBPF program (code loaded into the kernel, see [[17 - Kernel Bypass and Programmable Data Planes]]) may override the choice at this point.
3. A socket bound to the wildcard address and that port.
4. If nothing matches, the kernel counts the datagram in `NoPorts` and sends an ICMP Port Unreachable message.

Within a level, being bound to the arrival interface raises the score. Sockets that share one address and port through `SO_REUSEPORT` form a group, and a hash of the four values normally selects one member. That spreads flows over processes while keeping each flow on one socket. See [[16 - Sockets and IO Models]].

### Connected UDP sockets

Calling `connect()` on a UDP socket sends nothing. The peer does not learn about it. It is a local operation with four effects:

- It fixes the default destination, so `send()` works without an address.
- It filters input: only datagrams from that peer address and port are delivered.
- It lets the kernel cache the route, and match arriving datagrams on all four values.
- On Linux, it lets ICMP errors reach the application. A Port Unreachable from the peer appears as `ECONNREFUSED` on a later call.

Clients that talk to one server should usually connect. A server with one unconnected socket can serve any number of peers and must sort them itself, by address or by an identifier in the message.

> [!warning] An unconnected Linux socket hides ICMP errors
> By default a server or client using only `sendto()` never learns that the peer port is closed. Set `IP_RECVERR` or connect the socket. The standard asks for more than Linux does by default. See the section "Where standards and implementations differ".

### Replying from the right address

A host with several addresses can receive a request on one and, if the application does not take care, answer from another. The client or a firewall on the path then discards the reply. RFC 1122 section 4.1.3.5 requires the stack to pass the destination address of a request up to the application, and says a reply should use it as the source. On Linux this means enabling `IP_PKTINFO` (or its IPv6 counterpart), reading the address from the control message, and passing it back on send.

## Messages and their sizes

One `send` makes one datagram, and one `recv` returns one datagram. Three details follow.

- **Truncation.** If the receive buffer passed to `recv` is too small, the rest of the datagram is discarded. Linux sets the `MSG_TRUNC` flag to say so.
- **Empty messages.** A datagram with zero data bytes is valid. A return value of 0 does not mean "the peer closed", as it does for TCP.
- **No partial delivery.** If IP splits a datagram into fragments and one is lost, the whole datagram is lost.

### Choosing a size

| Limit | IPv4 payload | IPv6 payload | Source of the limit |
|---|---|---|---|
| Absolute maximum | 65,507 bytes | 65,527 bytes | 16-bit length fields |
| 1500-byte path MTU | 1472 bytes | 1452 bytes | Common Ethernet MTU |
| 1280-byte path MTU | 1252 bytes | 1232 bytes | IPv6 minimum link MTU |
| 576-byte packet | 548 bytes | Not applicable | Conservative IPv4 sending default |

The path maximum transmission unit (path MTU) is the largest packet that crosses the whole path without being split. **Documented:** RFC 8085 section 3.2 says an application SHOULD NOT send datagrams that exceed it. If the application does no discovery, it should stay below the default sending size: 1280-byte packets in IPv6, and the smaller of 576 bytes and the first-hop MTU in IPv4.

QUIC takes a different position. RFC 9000 section 14 requires every path to carry at least 1200 bytes of UDP payload and says QUIC MUST NOT be used otherwise. It fails visibly on a small path, in exchange for a simple rule on all others.

To use larger datagrams, probe for them. Datagram packetization layer path MTU discovery (DPLPMTUD, RFC 8899) sends test packets of increasing size and waits for confirmation. It needs an acknowledgement, and UDP has none, so your protocol must supply it. See [[09 - ICMP, Path MTU and Fragmentation]].

> [!warning] The Linux default allows fragmentation
> With default settings, a datagram larger than the known path MTU is split by the sending host and no error is returned. Set `IP_MTU_DISCOVER` to `IP_PMTUDISC_DO` to get `EMSGSIZE` instead, or `IP_PMTUDISC_PROBE` if your protocol does its own probing.

## What UDP leaves to you

RFC 8085 first recommends not doing this work at all: use an existing transport if one fits. If none does, these are the main obligations. "SHOULD" and "MUST" are the RFC's own words.

| Topic | Rule | Section |
|---|---|---|
| Path assumptions | MUST NOT assume specific path characteristics | 3 |
| Rate control | SHOULD control the sending rate to a destination, over the total of all its sockets | 3.1 |
| Bulk transfer | SHOULD use TCP-like or TCP-friendly congestion control, within an order of magnitude of TCP's share | 3.1.2 |
| A few messages | SHOULD send no more than one datagram per round-trip time (RTT) on average | 3.1.3 |
| No return traffic | SHOULD NOT send more than one datagram every 3 seconds | 3.1.3 |
| Initial timer | SHOULD assume 1 second before the RTT is measured, and back off exponentially after loss | 3.1.1, 3.1.3 |
| RTT samples | MUST NOT come from ambiguous exchanges, such as a reply that could match either of two copies | 3.1.1 |
| Bursts | SHOULD have a mechanism to limit them (pacing) | 3.1.6 |
| Explicit congestion notification (ECN) | If used, MUST include negotiation, feedback and a reaction to marks | 3.1.7 |
| No congestion control | SHOULD have a circuit breaker that stops or sharply slows the flow under heavy congestion | 3.1.10 |
| Duplicates and delay | SHOULD tolerate packets delayed or duplicated for up to 2 minutes | 3.3 |
| Keepalives | SHOULD NOT be sent more often than every 15 seconds, and not used at all unless needed | 3.5 |
| ICMP | SHOULD validate messages and SHOULD NOT depend on receiving them | 5.2 |
| Security | SHOULD use an existing security protocol and not a new one | 6 |

Three points deserve more explanation.

**Congestion control applies to you.** Routers drop packets when queues fill. If your sender answers loss by retransmitting faster, it makes the overload worse. RFC 8085 requires a retransmission timer that expires to be treated as a sign of congestion. The algorithms are in [[22 - Congestion Control]].

**Loss can be local.** UDP has no flow control, so the sender cannot know whether the receiver keeps up. A datagram can cross the internet and then be dropped inside the receiving host, because the socket buffer is full. A protocol that carries more than occasional messages needs a way for the receiver to say how much it will accept ([[21 - TCP Reliability and Flow Control]]).

**Middleboxes keep state even though UDP does not.** A NAT or firewall creates an entry when it sees the first datagram and deletes it after silence. RFC 4787 (REQ-5) requires NATs to keep UDP mappings for at least 2 minutes, with an exception for well-known destination ports, but RFC 8085 reports that a significant fraction of deployed devices use less. A keepalive is only a hint, so a protocol also needs a way to recover when the mapping is gone.

> [!example] Controlled environments
> RFC 8085 section 3.6 relaxes some rules when the traffic stays inside one operator's network with managed capacity. The specification must then say how equivalent safety is achieved and how traffic is kept from escaping. The RFC warns that successful protocols tend to spread beyond the place they were designed for.

## Broadcast, multicast and anycast

TCP needs exactly one peer. UDP does not, which makes it the normal transport for one-to-many delivery.

**Broadcast** (IPv4 only) reaches every host on the link. A Linux application must first set `SO_BROADCAST`, or the send fails with `EACCES`. Every host on the link spends processing time on the packet, whether or not it is interested.

**Multicast** reaches hosts that joined a group. Joining is a request to the host's IP layer, which then signals routers using IGMP (IPv4) or MLD (IPv6). See [[07 - IPv4]] and [[08 - IPv6]]. For a protocol designer the main facts are:

- Multicast time to live (TTL, the hop budget) defaults to 1, so packets stay on the local network unless the application chooses otherwise (RFC 1112, section 6.1). The IPv6 socket API uses the same default (RFC 3493).
- The sender receives its own messages by default if it is a member of the group.
- In any-source multicast (ASM), receivers get data from anyone who sends to the group. In source-specific multicast (SSM, RFC 4607), receivers name the source as well. RFC 8815 deprecates ASM between domains, so support SSM from the start.
- One slow receiver must not set the pace for everyone, and thousands of acknowledgements would overwhelm the sender. RFC 8085 section 4.1 describes the two known answers: sparse feedback from receivers, or receivers that pick their own rate by joining more or fewer groups.
- Hosts send no ICMP errors in reply to a multicast or broadcast datagram (RFC 1122, section 3.2.2). Silence tells you nothing.

> [!warning] Linux may deliver groups your socket never joined
> With the default `IP_MULTICAST_ALL` value of 1, an IPv4 socket bound to the wildcard address and the right port receives every group that any process on the host has joined. Set it to 0, or bind to the group address, and always check the message itself.

**Anycast** gives several servers the same address and lets routing pick one. The packets look like unicast. Two consecutive datagrams may reach different servers, so RFC 7094 section 3.2 lists when anycast destinations are safe: the request fits in one packet, the transport is stateless, replies go to a unicast address, the server keeps no hard state between requests, and retries are idempotent (repeating one does no extra harm). The Domain Name System fits this description well ([[27 - DNS]]). Longer exchanges need routing by an identifier in the packet, as in [[33 - Load Balancing and Proxies]].

## Amplification and spoofed sources

A UDP server answers the source address in the packet, and nothing proves that address is genuine. An attacker can send small requests with the victim's address as the source. The server then sends its larger answers to the victim. The server is a **reflector**, and the ratio of response to request is the **amplification factor**.

The US Cybersecurity and Infrastructure Security Agency (CISA) lists factors in alert TA14-017A (last revised 2019-12-18, now marked archived), measured on UDP payload bytes.

| Protocol | Bandwidth amplification factor |
|---|---|
| SNMPv2 | 6.3 |
| DNS | 28 to 54 |
| NTP | 556.9 |
| Memcached | 10,000 to 51,000 |

None of these protocols was broken in the usual sense. Each let an unauthenticated stranger cause a large answer. The defences, in the order a designer should consider them:

1. **Limit bytes before the address is proven.** QUIC allows a server to send at most three times the bytes it has received from an unvalidated address (RFC 9000, section 8).
2. **Make the request at least as large as needed.** QUIC clients pad their first datagrams to 1200 bytes of payload.
3. **Prove the address cheaply.** Send a small token to the claimed address, keep no state, and continue only when it comes back. QUIC's Retry packet works this way.
4. **Limit response rates**, and do not expose services that do not need to be public.
5. **Filter spoofed packets at the network edge.** This is BCP 38 (RFC 2827). Only the attacker's own network can do it, so your protocol cannot rely on it.

The after-effect concerns every UDP designer. RFC 8085 section 6 notes that operators who have seen large UDP attacks may limit the rate of all UDP traffic, which hurts honest protocols too.

## Variants and extensions

### UDP-Lite

UDP-Lite (RFC 3828) targets media codecs that prefer a slightly damaged frame to a missing one. It replaces the Length field with **Checksum Coverage**: how many bytes, counted from the start of the header, the checksum protects. Zero means the entire packet. Values 1 to 7 are invalid, because the header must always be covered. The real length comes from IP.

It received its own IP protocol number, 136, and that limited its reach. RFC 8085 section 3.4.2 says that few middleboxes can interpret it. It also helps only if the link layer is willing to deliver damaged frames, and encryption with authentication removes the benefit, because one flipped bit fails the whole packet. Linux v7.4 no longer contains a UDP-Lite socket implementation.

### UDP Options

RFC 9868 (October 2025, Proposed Standard) is the only RFC that the RFC index lists as updating RFC 768. It places options in the surplus area, after the data, as type-length-value items. Old receivers use the UDP Length, deliver the data and ignore the rest.

| Element | Size | Purpose |
|---|---|---|
| Option Checksum (OCS) | 2 bytes, aligned to 2 | Detects errors and unrelated uses of the surplus area |
| Additional Payload Checksum (APC) | 6 bytes | CRC32c over the user data |
| Fragmentation (FRAG) | 10 or 12 bytes | Splits a datagram above IP, so every piece carries ports |
| Maximum Datagram Size (MDS) | 4 bytes | Hint about the size the receiver can take without IP fragmentation |
| Request and Response (REQ, RES) | 6 bytes each | Echo a token, used for path MTU probing (RFC 9869) |

Options come in two classes. **SAFE** options can be ignored without changing the meaning of the data. **UNSAFE** options, such as future encryption, change the data, so they may appear only inside FRAG, where an old receiver sees an empty datagram. This is a careful solution to a hard problem: adding features to a protocol with no version number and no negotiation.

As of v7.4, Linux does not process these options. Its receive path cuts the packet to the UDP Length and drops the surplus without a message.

## How Linux receives a datagram

The full host path is in [[15 - The Linux Packet Path]]. This is the UDP part (`net/ipv4/udp.c`, functions `udp_rcv` to `udp_recvmsg`).

```mermaid
flowchart TD
    A["IP layer hands over packet"] --> B{"Length valid?"}
    B -- "no" --> E1["Drop: InErrors"]
    B -- "yes" --> C["Trim to UDP Length"]
    C --> D{"Socket found?"}
    D -- "no" --> E2["Drop: NoPorts, ICMP Port Unreachable"]
    D -- "yes" --> F{"Socket filter accepts?"}
    F -- "no" --> E3["Drop: InErrors"]
    F -- "yes" --> G{"Room in receive buffer?"}
    G -- "no" --> E4["Drop: RcvbufErrors and InErrors"]
    G -- "yes" --> H["Queue and wake reader"]
    H --> I{"Checksum good?"}
    I -- "no" --> E5["Drop: InCsumErrors and InErrors"]
    I -- "yes" --> J["Copy to application: InDatagrams"]
```

The diagram is simplified: a wrong checksum can also be found earlier, for example by the network card or before a socket filter runs.

Three behaviours surprise people.

**The buffer counts kernel memory, not payload.** Each queued packet is charged its `truesize`, meaning all the memory it occupies including metadata. Many small datagrams can fill a buffer that looks large. The kernel drops the new arrival when the charge would exceed the limit, unless the queue is empty.

**The buffer does not grow by itself.** TCP adjusts its receive buffer. A UDP socket keeps the size it started with (`net.core.rmem_default`) until the application sets `SO_RCVBUF`. The kernel doubles the requested value to allow for overhead, after capping the request at `net.core.rmem_max`.

**The checksum may be verified late.** If the network card has not already checked it, Linux can verify while copying to the application. For blocking sockets, `udp_poll()` verifies the first datagram before reporting it as readable. A non-blocking socket can still be reported readable and then return `EAGAIN`, so handle that case.

The relevant settings, with v7.4 defaults, are:

```properties
net.core.rmem_max = 4194304
net.ipv4.udp_rmem_min = 4096
net.ipv4.ip_local_port_range = 32768 60999
net.ipv4.udp_early_demux = 1
```

`net.core.rmem_default` is computed from kernel structure sizes, so it varies by build. It is 212,992 bytes on a 64-bit x86 host running Linux 6.12. `net.ipv4.udp_mem` limits the pages used by all UDP sockets together, and its default depends on installed memory. `net.ipv4.udp_wmem_min` still exists but has no effect, according to `ip-sysctl.rst`.

**Rule of thumb:** size the receive buffer for the longest time your reader may be away, multiplied by the peak arrival rate and the per-packet memory charge. The reason is that the buffer only has to cover pauses, since no buffer fixes a reader that is too slow on average. Test it by sending at peak rate while you pause the reader, and watch the socket's drop counter.

## Worked examples

### Example 1: decode a UDP datagram over IPv4

> [!info] Illustrative. Built offline with scapy from documentation addresses, never sent. The checksum was recomputed separately from the raw words.

A host at 192.0.2.10 sends the five bytes `PING!` from port 49200 to 198.51.100.20 port 5000.

```text
0000  45 00 00 21 12 34 40 00 40 11 3c 46 c0 00 02 0a
0010  c6 33 64 14 c0 30 13 88 00 0d 80 38 50 49 4e 47
0020  21
```

| Bytes | Field | Value |
|---|---|---|
| `45` | Version, header length | IPv4, 5 x 4 = 20 bytes |
| `00 21` | Total Length | 33 = 20 + 8 + 5 |
| `40` (offset 8) | Time to Live | 64 |
| `11` | Protocol | 17, UDP |
| `c0 00 02 0a` | Source address | 192.0.2.10 |
| `c6 33 64 14` | Destination address | 198.51.100.20 |
| `c0 30` | Source Port | 49200 |
| `13 88` | Destination Port | 5000 |
| `00 0d` | UDP Length | 13 = 8 + 5 |
| `80 38` | UDP Checksum | Verified below |
| `50 49 4e 47 21` | Data | `PING!` |

The checksum, with its own field set to zero and one zero byte of padding:

```text
Pseudo-header:  c000 + 020a + c633 + 6414 + 0011 + 000d
UDP header:     c030 + 1388 + 000d + 0000
Data:           5049 + 4e47 + 2100
Sum:            0x37fc4
Fold the carry: 0x7fc4 + 0x3 = 0x7fc7
Complement:     0xffff - 0x7fc7 = 0x8038
```

### Example 2: the same message over IPv6

> [!info] Illustrative. Same method, from 2001:db8::10 to 2001:db8:1::20.

The UDP header and data are identical except for the checksum. Only the pseudo-header changed.

```text
Addresses:      2001 + 0db8 + 0010 + 2001 + 0db8 + 0001 + 0020   (zero words left out)
Length, type:   0000 + 000d + 0000 + 0011
UDP and data:   c030 + 1388 + 000d + 0000 + 5049 + 4e47 + 2100
Sum:            0x1ef16
Fold the carry: 0xef16 + 0x1 = 0xef17
Complement:     0x10e8
```

This shows why a translator between IPv4 and IPv6 must rewrite the transport checksum.

### Example 3: a checksum that computes to zero, and one that misses an error

> [!info] Illustrative. Same addresses and ports as example 1, with different data.

With the six data bytes `50 49 4e 47 a1 36`, the folded sum is 0xffff and its complement is 0x0000. Sending zero would mean "no checksum", so the sender transmits 0xffff.

With the data `ABCD`, the checksum is 0xbb44. With `CDAB` it is also 0xbb44. Addition does not depend on order, so swapped 16-bit words go unnoticed.

### Example 4: the cost of a large datagram

> [!info] Illustrative arithmetic for an IPv4 path with a 1500-byte MTU and independent 1% packet loss.

An application sends 8192 bytes in one datagram. The IP payload is 8192 + 8 = 8200 bytes. Each full fragment carries 1500 - 20 = 1480 bytes.

- Fragments: five carry 5 x 1480 = 7400 bytes, and a sixth carries the remaining 800.
- Chance that all six arrive: 0.99^6 = 0.941.
- Datagram loss: about 5.9%, nearly six times the packet loss.

Only the first fragment contains the UDP ports, so a firewall or load balancer that needs them cannot classify the others. Six separate datagrams would each survive alone and could be retransmitted alone.

### Example 5: how long a receive buffer lasts

> [!info] Illustrative arithmetic. The 2304-byte memory charge per packet is an assumed value. The real one depends on the driver and packet size.

- Buffer limit: 212,992 bytes.
- Datagrams that fit: 212,992 / 2304 = 92.
- At 100,000 datagrams per second, the buffer fills in 92 / 100,000 s = 0.92 ms.

A reader descheduled for one millisecond loses data at this rate. If the application requests 4 MiB, Linux stores 8,388,608 bytes. That holds about 3640 such datagrams, or 36 ms.

### Example 6: a request with a safe timer and a safe response

> [!info] Illustrative arithmetic for an invented request-response protocol that follows RFC 8085.

The client sends at t = 0 and doubles its timer from 1 second: retransmissions go out at 1, 3 and 7 seconds, and it gives up at 15 seconds. All four copies carry the same request identifier, so the server can recognise duplicates. The client takes an RTT sample only if the reply shows which copy it answers.

Now the amplification. A 40-byte request that triggers a 1200-byte response has a factor of 1200 / 40 = 30. An attacker with 100 Mbit/s of spoofed request payload would cause about 3 Gbit/s of response payload. With a limit of three times the received bytes, the server may send at most 120 bytes until the client returns a token. If the client pads its request to 400 bytes, the full 1200-byte answer fits in the limit.

### Example 7: a datagram with a UDP Option

> [!info] Illustrative. Built offline from the format in RFC 9868 by extending example 1 with an MDS option of 1472 (1500 - 20 - 8).

```text
0000  45 00 00 28 12 34 40 00 40 11 3c 3f c0 00 02 0a
0010  c6 33 64 14 c0 30 13 88 00 0d 80 38 50 49 4e 47
0020  21 00 f6 34 04 04 05 c0
```

- The IP Total Length is 40, so the IP payload is 20 bytes. The UDP Length still says 13. The surplus area is 20 - 13 = 7 bytes.
- The data ends at an odd offset (33), so one zero byte aligns the option checksum.
- `04 04 05 c0` is Kind 4, Length 4, value 1472.
- The option checksum adds the surplus words and the surplus length: 0x0404 + 0x05c0 + 0x0007 = 0x09cb. The complement is 0xf634.

The UDP checksum is unchanged at 0x8038. It would also be 0x8038 if a faulty middlebox computed it over all 20 bytes, because the option checksum cancels the extra bytes. RFC 9868 section 9 chose this deliberately, to get past such devices.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Build on UDP, not on a new IP protocol number**, if you need the public internet | Costs 8 bytes and some checksum work, and you inherit operators' distrust of UDP. In return, packets cross most NATs | RFC 8085 section 3 on middleboxes. UDP-Lite, protocol 136, has poor middlebox support (section 3.4.2) |
| **Put a version and an extension point in the first release** | A few bytes in every packet, forever | UDP has neither. RFC 9868 had to use a leftover length mismatch, put options in a trailer, and hide unsafe ones inside fragments |
| **Do not give a valid-looking value a second meaning** | A separate flag costs a bit | Checksum zero means "absent". RFC 1122 section 4.1.3.4 records a common implementation error here, and the value caused years of extra rules for IPv6 tunnels (RFC 6936) |
| **Decide which fields the network may change, and keep them out of your integrity check** | Leaving addresses out loses the check against misdelivery, so you need another binding, such as a connection identifier plus authentication | The pseudo-header forces NATs to edit transport checksums. RFC 9868 section 11.3 leaves the pseudo-header out of its payload CRC for this reason |
| **Prove the address before doing expensive or large work** | One more round trip, or padding in the first message | RFC 9000 section 8: three-times limit, 1200-byte first datagrams, stateless tokens. CISA's table shows the result of omitting this |
| **Use one port, and multiplex inside it** | Each message needs a type or stream field, and firewalls see less | RFC 7605 sections 7.2 and 7.5: multiplex in-band, and put versions in-band too. RFC 8085 section 5.1.2: many flows consume middlebox state and may behave differently |
| **Pick a minimum packet size and require it** | Paths below it are excluded | RFC 9000 section 14 requires 1200 bytes. The alternative is supporting 576-byte packets or relying on fragmentation |
| **Make every datagram usable alone** | Repeats some header information in each packet | RFC 8085 section 3.2 asks that pieces of a message can be received and retransmitted independently |
| **Treat silence as the normal failure signal** | Slower detection than an explicit error | RFC 8085 section 5.2: do not rely on ICMP. Multicast produces no errors at all |

The general lesson is about what a minimal protocol should keep. UDP survived because it offers only what nearly every application needs, port numbers and a basic check, and forces no policy. It hurt because it said nothing about the duties it passed upwards, so many applications ignored them. If your protocol leaves something out, say in the specification who must provide it.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Small requests work, large responses never arrive | Datagram exceeds the path MTU, and fragments or ICMP messages are dropped | Stay at or below 1232 bytes of payload, or probe with DPLPMTUD |
| Loss under load while the network looks clean | Receive buffer overflow, visible as `RcvbufErrors` | Read faster, batch reads, spread over `SO_REUSEPORT` sockets, raise `SO_RCVBUF` |
| Loss only during short bursts | Buffer too small for scheduling pauses, or the sender does not pace | Pace the sender and size the buffer for the longest pause |
| Client times out on a multihomed or virtual-IP server | Reply sent from a different source address | Use `IP_PKTINFO` and answer from the address that received the request |
| Client waits for a full timeout although the server is down | Socket is unconnected, so the ICMP error is not reported | Connect the socket or enable `IP_RECVERR` |
| Session dies after an idle period | NAT or firewall mapping expired | Reconnect logic first, then a keepalive no more often than every 15 seconds |
| Messages cut off at a constant size | Application buffer smaller than the datagram | Check `MSG_TRUNC` and enlarge the buffer |
| IPv6 tunnel passes no traffic, and `Udp6InCsumErrors` rises | Zero checksum sent to a port that does not allow it | Enable zero-checksum receive for that port on both ends, or send checksums |
| Receiver sees unknown multicast messages | `IP_MULTICAST_ALL` default on Linux | Disable it, or bind to the group address |
| Multicast works on one subnet only | Default TTL of 1, or no multicast routing | Set the TTL deliberately and confirm that the network routes multicast |
| Server causes huge outbound traffic to unknown hosts | Used as a reflector | Limit bytes before address validation, limit rates, restrict exposure |
| One process gets all traffic despite several workers | One peer or one tunnel means one hash result | Add source ports at the sender, or distribute inside the application |

## Debugging

Start at the receiver, because UDP senders learn almost nothing.

| Question | Look at |
|---|---|
| Is anything listening? | `ss -lun` for unconnected sockets, `ss -un` for connected ones |
| Which socket drops? | `ss -uanm`: in `skmem`, `r` is memory in use, `rb` is the limit and `d` is the drop count |
| Why does the host drop? | `nstat -az 'Udp*'`, compared over an interval |
| Where in the kernel? | The `skb:kfree_skb` tracepoint and its drop reason |
| Can the application see its own drops? | Socket option `SO_RXQ_OVFL`, which attaches a drop count to received messages |
| Did it reach the host? | A capture at the receiver, compared with one at the sender ([[36 - Measuring and Debugging Networks]]) |

| Counter | Kernel drop reason | Meaning |
|---|---|---|
| `UdpInDatagrams` | None | Delivered to applications |
| `UdpNoPorts` | `NO_SOCKET` | No matching socket |
| `UdpRcvbufErrors` | `SOCKET_RCVBUFF` | Socket buffer full. Also counted in `UdpInErrors` |
| `UdpMemErrors` | `PROTO_MEM` | Memory limit for all UDP sockets reached. Also counted in `UdpInErrors` |
| `UdpInCsumErrors` | `UDP_CSUM` | Bad checksum. Also counted in `UdpInErrors` |
| `UdpInErrors` | Several | Total of receive errors. Subtract the specific counters to see the rest |
| `UdpSndbufErrors` | None | Local send failed for lack of buffer space |
| `UdpIgnoredMulti` | None | Multicast or broadcast that no socket wanted |

IPv6 has its own set with the prefix `Udp6`.

> [!tip] Bad checksums in a capture taken on the sender
> Outgoing packets often show a wrong checksum because the network card fills it in after the capture point. Judge checksums at the receiver.

Linux limits the rate at which it sends Port Unreachable messages, so a missing one does not prove that a port is open.

### Where standards and implementations differ

| Topic | What the standard says | What Linux v7.4 does | What it means for you |
|---|---|---|---|
| ICMP errors | UDP MUST pass all ICMP error messages it receives to the application (RFC 1122, 4.1.3.3) | `udp_err()` in `net/ipv4/udp.c` reports errors only on a connected socket, and only hard ones, unless `IP_RECVERR` is set. The udp(7) manual page (6.9.1) says fatal errors are passed even when the socket is not connected, which the code does not do | Enable `IP_RECVERR` if you need errors. Do not rely on the manual page here |
| Oversized datagrams | An application SHOULD NOT send datagrams that exceed the path MTU (RFC 8085, 3.2) | The default mode, `IP_PMTUDISC_WANT`, fragments locally and returns no error (ip(7), and `ip_sk_ignore_df()` in `include/net/ip.h`) | The kernel will not warn you. Set `IP_PMTUDISC_DO` or `IP_PMTUDISC_PROBE` |
| Dynamic port range | 49152-65535 (RFC 6335, section 6) | `ip_local_port_range` defaults to 32768-60999 (`ip-sysctl.rst`) | Automatic source ports can collide with registered ports. Do not identify client ports by the IANA range |
| Multicast filtering | The IGMPv3 service interface filters on what each socket joined. Under the older one, any socket could receive (RFC 9776) | `IP_MULTICAST_ALL` defaults to 1, which keeps the older behaviour for sockets that did not join (`ip_mc_sf_allow()` in `net/ipv4/igmp.c`) | Unexpected messages can reach your parser. Disable the option |
| UDP Options | Bytes after the UDP Length are options, and supporting endpoints process them (RFC 9868) | `udp_rcv()` trims the packet to the UDP Length. No option processing was found in the source | Sending SAFE options does no harm, but no Linux v7.4 socket will read or answer them |
| UDP-Lite | Standards-track protocol 136 (RFC 3828) | The socket implementation is gone, and its option numbers are marked deprecated in `include/uapi/linux/udp.h`. `Documentation/networking/udplite.rst` still describes it | Do not design for UDP-Lite, and do not trust that documentation page |

## Checklist

- [ ] An existing transport was considered first, and the reason for rejecting it is written down.
- [ ] Every packet carries a version or can be told apart from future versions.
- [ ] Payload size stays at or below 1232 bytes unless larger sizes are probed.
- [ ] Fragmentation is disabled on the socket, and `EMSGSIZE` is handled.
- [ ] Total sending rate per destination is controlled, across all sockets, and bursts are paced.
- [ ] Timers start at 1 second, back off exponentially and avoid ambiguous RTT samples.
- [ ] Duplicate, delayed and reordered datagrams are harmless for at least 2 minutes.
- [ ] A server sends limited bytes to an address that has not been validated.
- [ ] Messages are authenticated and encrypted with a reviewed protocol.
- [ ] Replies leave from the address that received the request.
- [ ] The receive buffer is sized for the longest reader pause, and drops are monitored.
- [ ] Loss of a NAT mapping leads to recovery and not to a dead session.
- [ ] The protocol works when no ICMP message ever arrives.

## Try it yourself

- **Watch a buffer overflow.** Goal: make a receiver lose datagrams on loopback without any network loss. Observe the `skmem` fields, `UdpRcvbufErrors` and the difference between sent and received message counts.
- **Compare connected and unconnected clients.** Goal: send to a closed UDP port on loopback in both styles. Observe which client gets an error, and on which call.
- **Find the fragmentation boundary.** Goal: in two network namespaces joined by a virtual link, send datagrams just below and just above the MTU, with different `IP_MTU_DISCOVER` settings. Observe the packets on the link and the return values.
- **Verify a checksum by hand.** Goal: capture one small datagram between those namespaces, with checksum offload disabled, and reproduce its checksum on paper.

## Sources

Standards (errata pages for RFC 768, 1122, 3828, 6936, 7605, 8085, 9868 and 9869 read 2026-12-24):

- RFC 768, User Datagram Protocol (updated by RFC 9868).
- RFC 1122, Requirements for Internet Hosts - Communication Layers, sections 3.2.2, 3.3 and 4.1.
- RFC 1112, Host Extensions for IP Multicasting.
- RFC 2827, Network Ingress Filtering (BCP 38).
- RFC 3493, Basic Socket Interface Extensions for IPv6.
- RFC 3828, The Lightweight User Datagram Protocol (UDP-Lite).
- RFC 4607, Source-Specific Multicast for IP.
- RFC 4787, Network Address Translation (NAT) Behavioral Requirements for Unicast UDP.
- RFC 6335, Internet Assigned Numbers Authority (IANA) Procedures for the Management of the Service Name and Transport Protocol Port Number Registry.
- RFC 6935, IPv6 and UDP Checksums for Tunneled Packets.
- RFC 6936, Applicability Statement for the Use of IPv6 UDP Datagrams with Zero Checksums.
- RFC 7094, Architectural Considerations of IP Anycast.
- RFC 7605, Recommendations on Using Assigned Transport Port Numbers.
- RFC 8085, UDP Usage Guidelines (obsoletes RFC 5405, updated by RFC 8899).
- RFC 8200, Internet Protocol, Version 6 (IPv6) Specification.
- RFC 8815, Deprecating Any-Source Multicast (ASM) for Interdomain Multicast.
- RFC 8899, Packetization Layer Path MTU Discovery for Datagram Transports.
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport, sections 8 and 14.
- RFC 9776, Internet Group Management Protocol, Version 3.
- RFC 9868, Transport Options for UDP, and RFC 9869, DPLPMTUD for UDP Options.

Implementation and other pages:

- Linux v7.4 `net/ipv4/udp.c`, `net/ipv6/udp.c`, `net/ipv4/igmp.c`, `net/ipv4/ip_output.c`, `net/core/sock.c`, `include/net/ip.h`, `include/uapi/linux/udp.h`.
- Linux v7.4 `Documentation/networking/ip-sysctl.rst`, `Documentation/networking/udplite.rst` and `Documentation/admin-guide/sysctl/net.rst`.
- iproute2 v7.4.0 `misc/ss.c`.
- Linux man-pages 6.9.1, udp(7) and ip(7).
- CISA alert TA14-017A, UDP-Based Amplification Attacks, last revised 2019-12-18, read 2026-12-24.

## Self-check questions

1. Which IP fields does the UDP checksum cover, and what does that force a NAT to do?
2. Why does a sender transmit 0xFFFF when the checksum computes to zero?
3. What changes on the wire when an application calls `connect()` on a UDP socket?
4. Why is a 1232-byte payload a common safe size?
5. A receiver shows rising `UdpInErrors` and `UdpRcvbufErrors` by the same amount. What is happening, and what is not?
6. Your protocol answers a 50-byte request with 2000 bytes. What is the risk, and name two ways to reduce it.
7. How can RFC 9868 add options to UDP without breaking old receivers?
8. Why did a separate IP protocol number hurt UDP-Lite?

> [!success]- Answers
> 1. The source and destination addresses and the protocol number, through the pseudo-header, plus the UDP length. A NAT that changes an address or port must update the checksum too.
> 2. Because a transmitted zero means that no checksum was computed. 0xFFFF is the same value in one's complement arithmetic.
> 3. Nothing. It only sets the default peer, filters input, allows route caching and enables error reporting locally.
> 4. IPv6 guarantees a link MTU of 1280 bytes. Subtracting 40 bytes of IPv6 header and 8 bytes of UDP header leaves 1232.
> 5. The socket's receive buffer is full because the reader does not keep up. The datagrams reached the host, so this is not network loss. The checksums are not the cause.
> 6. It can be used as a reflector with a factor of 40. Limit bytes sent before the address is validated, pad requests, require a returned token, or limit rates.
> 7. Options sit after the end given by the UDP Length and before the end of the IP packet. Old receivers deliver only the bytes within the UDP Length. Options that change the data are hidden inside the fragmentation option, so old receivers see an empty datagram.
> 8. Few middleboxes can interpret protocol 136, so it could not be relied on across the internet, however similar it was to UDP.

**Next:** [[20 - TCP Connections and State]]
